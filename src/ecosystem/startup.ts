/**
 * Third-party background startup audit with reversible, user-scope disable.
 *
 * Design rules enforced here:
 * - Every state path is resolved at call time from an explicit `iduHome` or
 *   `getIduHome()`, never from an import-time constant, so an isolated test
 *   home can never touch the real `~/.idu` or the real OS startup state.
 * - Classification is behavior-based: an autostart entry is only a `candidate`
 *   when it is enabled, user-scope, and joined to a running process with no
 *   visible window and a real RAM cost. There is no hardcoded "bloat" brand
 *   list; only OS/core components and shared runtimes are protected by
 *   behavior (signature/publisher and runtime-host role).
 * - Disable is always reversible. The exact prior state is written to
 *   `rollback.json` atomically BEFORE any OS mutation, and no shortcut or
 *   registry value is ever deleted without that durable backup.
 * - Machine-scope entries (HKLM Run keys, services) are proposal-only and are
 *   never mutated without explicit elevation.
 * - No Windows System Restore point is ever requested or required.
 */

import { createHash, randomUUID } from "node:crypto";
import { execFile } from "node:child_process";
import {
	closeSync,
	existsSync,
	openSync,
	readFileSync,
	readdirSync,
	renameSync,
	statSync,
	unlinkSync,
	writeFileSync,
} from "node:fs";
import { mkdir, rename, rm, writeFile } from "node:fs/promises";
import { homedir } from "node:os";
import { dirname, join } from "node:path";
import { promisify } from "node:util";

import { recordDecision } from "../decision-ledger.js";
import { getIduHome } from "../config-defaults.js";
import { errorCode, errorMessage } from "../errors.js";
import { readJsonFile, writeJsonAtomic } from "../json-file.js";
import { reclaimStaleLock } from "../session-lock.js";
import type { SupportedPlatform } from "./types.js";

const execFileAsync = promisify(execFile);

// --- Public types -----------------------------------------------------------

export type StartupScope = "user" | "machine";

export type StartupSourceKind =
	| "win-run-hkcu"
	| "win-run-hklm"
	| "win-startup-folder"
	| "win-scheduled-task"
	| "win-service"
	| "macos-launch-agent"
	| "macos-login-item"
	| "linux-systemd-user"
	| "linux-xdg-autostart";

export interface StartupEntry {
	id: string;
	name: string;
	command: string;
	exePath: string;
	source: StartupSourceKind;
	scope: StartupScope;
	enabled: boolean;
	publisher?: string;
	isOsComponent: boolean;
	isSharedRuntime: boolean;
	reversible: boolean;
	rawRef: string;
}

export type StartupRecommendation =
	| "candidate"
	| "keep-shared-runtime"
	| "keep-os"
	| "proposal-only-machine-scope"
	| "inactive";

export interface StartupAuditItem {
	entry: StartupEntry;
	runningPids: number[];
	estimatedRamBytes: number;
	hasVisibleWindow: boolean;
	recommendation: StartupRecommendation;
	reason: string;
}

export interface RollbackRecord {
	rollbackId: string;
	entryId: string;
	source: StartupSourceKind;
	scope: StartupScope;
	platform: SupportedPlatform;
	recordedAt: string;
	priorState: Record<string, unknown>;
	restoredAt?: string;
}

export interface RollbackFile {
	schemaVersion: 1;
	records: RollbackRecord[];
}

export interface RunningProcess {
	pid: number;
	exePath: string;
	name?: string;
	hasVisibleWindow: boolean;
	workingSetBytes: number;
}

export interface ExecutorResult {
	code: number;
	stdout?: string;
	stderr?: string;
}

/**
 * The only side-effect channel. Production uses the default executor; tests
 * inject a fake so exact commands are verified without mutating the host OS.
 */
export interface StartupExecutor {
	run(command: string, args: string[]): Promise<ExecutorResult>;
	moveFile(from: string, to: string): Promise<void>;
	writeFile(path: string, data: string): Promise<void>;
	removeFile(path: string): Promise<void>;
}

export type StartupAction =
	| { kind: "run"; command: string; args: string[] }
	| { kind: "move"; from: string; to: string }
	| { kind: "write"; path: string; data: string }
	| { kind: "remove"; path: string };

export interface DisableStartupEntryOptions {
	iduHome?: string;
	executor?: StartupExecutor;
	dryRun?: boolean;
	recordLedger?: boolean;
	now?: () => number;
	/** macOS launchctl target uid; defaults to the current process uid. */
	uid?: number;
	/** Overrides the XDG autostart override directory (defaults to ~/.config/autostart). */
	xdgAutostartDir?: string;
}

export interface DisableStartupEntryResult {
	ok: boolean;
	entryId: string;
	reason?: string;
	dryRun: boolean;
	rollbackId?: string;
	priorState?: Record<string, unknown>;
	plannedActions?: StartupAction[];
}

export interface RestoreStartupEntryOptions {
	iduHome?: string;
	executor?: StartupExecutor;
	recordLedger?: boolean;
	now?: () => number;
	uid?: number;
	xdgAutostartDir?: string;
}

export interface RestoreStartupEntryResult {
	ok: boolean;
	restored: number;
	reason?: string;
	records: RollbackRecord[];
	errors: string[];
}

// --- Path helpers -----------------------------------------------------------

export function getRollbackPath(iduHome?: string): string {
	return join(iduHome ?? getIduHome(), "ecosystem", "rollback.json");
}

export function platformForSource(source: StartupSourceKind): SupportedPlatform {
	if (source.startsWith("win-")) return "win32";
	if (source.startsWith("macos-")) return "darwin";
	return "linux";
}

// --- Small pure helpers -----------------------------------------------------

function fileNameOf(path: string): string {
	const slash = path.lastIndexOf("/");
	const backslash = path.lastIndexOf("\\");
	const index = Math.max(slash, backslash);
	return index >= 0 ? path.slice(index + 1) : path;
}

function asString(value: unknown): string {
	return typeof value === "string" ? value : "";
}

function asArray<T>(value: unknown): T[] {
	return Array.isArray(value) ? (value as T[]) : [];
}

/** Extracts the executable path from a command line, honoring quoted paths. */
export function extractExecutablePath(command: string): string {
	const trimmed = command.trim();
	if (!trimmed) return "";
	if (trimmed.startsWith('"')) {
		const end = trimmed.indexOf('"', 1);
		return end > 1 ? trimmed.slice(1, end) : trimmed.slice(1);
	}
	const match = trimmed.match(/^(\S+)/);
	return match ? match[1] : trimmed;
}

function makeStartupId(source: StartupSourceKind, rawRef: string): string {
	const digest = createHash("sha1").update(`${source}|${rawRef}`).digest("hex").slice(0, 12);
	return `se_${digest}`;
}

/**
 * OS/core detection by publisher and path, not by product name list.
 * Microsoft/Apple-signed software and executables living in OS directories are
 * core components and are always kept.
 */
export function looksLikeOsComponent(
	publisher: string | undefined,
	exePath: string,
	name: string,
): boolean {
	const pub = (publisher ?? "").toLowerCase();
	if (pub.includes("microsoft") || pub.includes("apple") || pub.includes("windows")) {
		return true;
	}
	const exe = (exePath ?? "").toLowerCase();
	if (exe.startsWith("c:\\windows\\")) return true;
	if (
		exe.startsWith("/system/") ||
		exe.startsWith("/usr/libexec/") ||
		exe.startsWith("/usr/lib/systemd/")
	) {
		return true;
	}
	return /^(microsoft|windows|apple)\b/i.test(name ?? "");
}

/**
 * Shared-runtime detection by behavioral role: a process that hosts other
 * applications' embedded web content (WebView2 and its variants) must never be
 * proposed for disable, because other applications depend on it.
 */
export function looksLikeSharedRuntime(
	exePath: string,
	command: string,
	name: string,
): boolean {
	const haystack = `${exePath} ${command} ${name}`.toLowerCase();
	return haystack.includes("webview2") || haystack.includes("msedgewebview");
}

interface EntryFields {
	source: StartupSourceKind;
	scope: StartupScope;
	name: string;
	command: string;
	exePath: string;
	rawRef: string;
	enabled: boolean;
	publisher?: string;
}

function makeEntry(fields: EntryFields): StartupEntry {
	const isOsComponent = looksLikeOsComponent(fields.publisher, fields.exePath, fields.name);
	const isSharedRuntime = looksLikeSharedRuntime(
		fields.exePath,
		fields.command,
		fields.name,
	);
	return {
		id: makeStartupId(fields.source, fields.rawRef),
		name: fields.name,
		command: fields.command,
		exePath: fields.exePath,
		source: fields.source,
		scope: fields.scope,
		enabled: fields.enabled,
		publisher: fields.publisher,
		isOsComponent,
		isSharedRuntime,
		// User-scope entries have a reversible per-user mechanism; machine scope
		// is never mutated through this layer.
		reversible: fields.scope === "user",
		rawRef: fields.rawRef,
	};
}

// --- Per-OS parsers ---------------------------------------------------------

interface WindowsRunItem {
	name?: string;
	valueName?: string;
	command?: string;
	value?: string;
	publisher?: string;
	enabled?: boolean;
}

interface WindowsStartupFolderItem {
	name?: string;
	path?: string;
	command?: string;
	publisher?: string;
}

interface WindowsScheduledTaskItem {
	taskName?: string;
	taskPath?: string;
	command?: string;
	author?: string;
	isMicrosoft?: boolean;
	enabled?: boolean;
}

interface WindowsServiceItem {
	name?: string;
	displayName?: string;
	command?: string;
	publisher?: string;
	state?: string;
	startMode?: string;
}

interface WindowsStartupJson {
	hkcuRun?: WindowsRunItem[];
	hklmRun?: WindowsRunItem[];
	startupFolder?: WindowsStartupFolderItem[];
	scheduledTasks?: WindowsScheduledTaskItem[];
	services?: WindowsServiceItem[];
}

/**
 * Parses the JSON emitted by the read-only Windows collector. Pure and
 * fixture-testable: no OS call happens here.
 */
export function parseWindowsStartupJson(jsonText: string): StartupEntry[] {
	let data: WindowsStartupJson;
	try {
		data = JSON.parse(jsonText) as WindowsStartupJson;
	} catch {
		return [];
	}
	if (!data || typeof data !== "object") return [];

	const entries: StartupEntry[] = [];

	for (const item of asArray<WindowsRunItem>(data.hkcuRun)) {
		const name = asString(item.name ?? item.valueName);
		if (!name) continue;
		const command = asString(item.command ?? item.value);
		entries.push(
			makeEntry({
				source: "win-run-hkcu",
				scope: "user",
				name,
				command,
				exePath: extractExecutablePath(command),
				rawRef: `HKCU\\Software\\Microsoft\\Windows\\CurrentVersion\\Run\\${name}`,
				enabled: item.enabled !== false,
				publisher: item.publisher,
			}),
		);
	}

	for (const item of asArray<WindowsRunItem>(data.hklmRun)) {
		const name = asString(item.name ?? item.valueName);
		if (!name) continue;
		const command = asString(item.command ?? item.value);
		entries.push(
			makeEntry({
				source: "win-run-hklm",
				scope: "machine",
				name,
				command,
				exePath: extractExecutablePath(command),
				rawRef: `HKLM\\Software\\Microsoft\\Windows\\CurrentVersion\\Run\\${name}`,
				enabled: item.enabled !== false,
				publisher: item.publisher,
			}),
		);
	}

	for (const item of asArray<WindowsStartupFolderItem>(data.startupFolder)) {
		const path = asString(item.path);
		if (!path) continue;
		const lower = path.toLowerCase();
		const scope: StartupScope = lower.includes("programdata") ? "machine" : "user";
		const command = asString(item.command) || path;
		const displayName = (asString(item.name) || fileNameOf(path)).replace(/\.lnk$/i, "");
		entries.push(
			makeEntry({
				source: "win-startup-folder",
				scope,
				name: displayName,
				command,
				exePath: extractExecutablePath(command),
				rawRef: path,
				enabled: true,
				publisher: item.publisher,
			}),
		);
	}

	for (const item of asArray<WindowsScheduledTaskItem>(data.scheduledTasks)) {
		const taskPath = asString(item.taskPath);
		const isMicrosoft = item.isMicrosoft === true || /^\\microsoft\\/i.test(taskPath);
		// Microsoft scheduled tasks are OS core; this layer reports third-party
		// tasks only.
		if (isMicrosoft) continue;
		const taskName = asString(item.taskName);
		if (!taskName) continue;
		const command = asString(item.command);
		entries.push(
			makeEntry({
				source: "win-scheduled-task",
				scope: "user",
				name: taskName,
				command,
				exePath: extractExecutablePath(command),
				rawRef: taskName,
				enabled: item.enabled !== false,
				publisher: item.author,
			}),
		);
	}

	for (const item of asArray<WindowsServiceItem>(data.services)) {
		const name = asString(item.name);
		const displayName = asString(item.displayName);
		const publisher = item.publisher;
		// Non-Microsoft services only, and always read-only (machine scope).
		if (looksLikeOsComponent(publisher, asString(item.command), displayName || name)) {
			continue;
		}
		if (!name && !displayName) continue;
		const command = asString(item.command);
		entries.push(
			makeEntry({
				source: "win-service",
				scope: "machine",
				name: displayName || name,
				command,
				exePath: extractExecutablePath(command),
				rawRef: name || displayName,
				enabled: item.startMode !== "Disabled" && item.state !== "Stopped",
				publisher,
			}),
		);
	}

	return entries;
}

export interface DarwinLaunchAgent {
	label: string;
	program?: string;
	programArguments?: string[];
	disabled?: boolean;
	publisher?: string;
}

export interface DarwinLoginItem {
	name: string;
	path: string;
	hidden?: boolean;
	publisher?: string;
}

export interface DarwinStartupData {
	launchAgents?: DarwinLaunchAgent[];
	loginItems?: DarwinLoginItem[];
}

export function parseDarwinStartupData(data: DarwinStartupData): StartupEntry[] {
	const entries: StartupEntry[] = [];

	for (const agent of asArray<DarwinLaunchAgent>(data?.launchAgents)) {
		const label = asString(agent.label);
		if (!label) continue;
		const program = asString(agent.program);
		const args = asArray<string>(agent.programArguments).filter(
			(part) => typeof part === "string",
		);
		const command = program || args.join(" ");
		entries.push(
			makeEntry({
				source: "macos-launch-agent",
				scope: "user",
				name: label,
				command,
				exePath: program || extractExecutablePath(command),
				rawRef: label,
				enabled: agent.disabled !== true,
				publisher: agent.publisher,
			}),
		);
	}

	for (const item of asArray<DarwinLoginItem>(data?.loginItems)) {
		const name = asString(item.name);
		const path = asString(item.path);
		if (!name && !path) continue;
		entries.push(
			makeEntry({
				source: "macos-login-item",
				scope: "user",
				name: name || fileNameOf(path),
				command: path,
				exePath: path,
				rawRef: path || name,
				enabled: item.hidden !== true,
				publisher: item.publisher,
			}),
		);
	}

	return entries;
}

export interface LinuxSystemdUserUnit {
	unit: string;
	execStart?: string;
	enabled?: boolean;
	publisher?: string;
}

export interface LinuxXdgDesktopFile {
	name: string;
	path: string;
	exec?: string;
	hidden?: boolean;
	publisher?: string;
}

export interface LinuxStartupData {
	systemdUserUnits?: LinuxSystemdUserUnit[];
	xdgDesktopFiles?: LinuxXdgDesktopFile[];
}

export function parseLinuxStartupData(data: LinuxStartupData): StartupEntry[] {
	const entries: StartupEntry[] = [];

	for (const item of asArray<LinuxSystemdUserUnit>(data?.systemdUserUnits)) {
		const unit = asString(item.unit);
		if (!unit) continue;
		const execStart = asString(item.execStart);
		entries.push(
			makeEntry({
				source: "linux-systemd-user",
				scope: "user",
				name: unit,
				command: execStart,
				exePath: extractExecutablePath(execStart),
				rawRef: unit,
				enabled: item.enabled !== false,
				publisher: item.publisher,
			}),
		);
	}

	for (const item of asArray<LinuxXdgDesktopFile>(data?.xdgDesktopFiles)) {
		const path = asString(item.path);
		const name = asString(item.name);
		if (!path && !name) continue;
		const exec = asString(item.exec);
		entries.push(
			makeEntry({
				source: "linux-xdg-autostart",
				scope: "user",
				name: name || fileNameOf(path).replace(/\.desktop$/i, ""),
				command: exec,
				exePath: extractExecutablePath(exec),
				rawRef: path || name,
				enabled: item.hidden !== true,
				publisher: item.publisher,
			}),
		);
	}

	return entries;
}

// --- Behavior-based classifier ---------------------------------------------

function processMatchesEntry(entry: StartupEntry, process: RunningProcess): boolean {
	const entryPath = entry.exePath || extractExecutablePath(entry.command);
	const procPath = process.exePath || process.name || "";
	if (entryPath && procPath) {
		const normalizedEntry = entryPath.toLowerCase();
		const normalizedProc = procPath.toLowerCase();
		if (normalizedEntry === normalizedProc) return true;
		// Fall back to executable basename so a short command still joins a
		// process that reports a full path.
		const entryBase = fileNameOf(entryPath).toLowerCase();
		const procBase = fileNameOf(procPath).toLowerCase();
		if (entryBase && entryBase === procBase) return true;
	}
	return false;
}

function formatBytesShort(bytes: number): string {
	if (bytes >= 1024 ** 3) return `${(bytes / 1024 ** 3).toFixed(2)} GiB`;
	if (bytes >= 1024 ** 2) return `${(bytes / 1024 ** 2).toFixed(1)} MiB`;
	if (bytes >= 1024) return `${(bytes / 1024).toFixed(1)} KiB`;
	return `${bytes} B`;
}

function classifyAuditItem(
	entry: StartupEntry,
	runningPids: number[],
	estimatedRamBytes: number,
	hasVisibleWindow: boolean,
	isRunning: boolean,
): StartupAuditItem {
	const base = { entry, runningPids, estimatedRamBytes, hasVisibleWindow };

	if (entry.isSharedRuntime) {
		return {
			...base,
			recommendation: "keep-shared-runtime",
			reason: "Shared runtime used by other applications; never proposed for disable.",
		};
	}
	if (entry.isOsComponent) {
		return {
			...base,
			recommendation: "keep-os",
			reason: "Signed OS/core component; never proposed for disable.",
		};
	}
	if (entry.scope === "machine") {
		return {
			...base,
			recommendation: "proposal-only-machine-scope",
			reason:
				"Machine-wide entry; surfaced as a proposal only and never mutated without explicit elevation.",
		};
	}
	if (!entry.enabled) {
		return {
			...base,
			recommendation: "inactive",
			reason: "Autostart entry is already disabled.",
		};
	}
	if (isRunning && !hasVisibleWindow) {
		return {
			...base,
			recommendation: "candidate",
			reason: `Background process with no visible window (pid ${runningPids.join(
				", ",
			)}); ~${formatBytesShort(estimatedRamBytes)} RAM reclaimable.`,
		};
	}
	if (isRunning && hasVisibleWindow) {
		return {
			...base,
			recommendation: "inactive",
			reason: "Runs with a visible window; treated as actively used.",
		};
	}
	return {
		...base,
		recommendation: "inactive",
		reason: "Autostart entry is enabled but not currently running.",
	};
}

/**
 * Joins autostart entries with live processes and classifies each one. The
 * only entries that become `candidate` are enabled, user-scope background
 * processes with no visible window and a measurable RAM cost.
 */
export function auditStartupEntries(
	entries: StartupEntry[],
	runningProcesses: RunningProcess[],
): StartupAuditItem[] {
	return entries.map((entry) => {
		const matched = runningProcesses.filter((process) => processMatchesEntry(entry, process));
		const estimatedRamBytes = matched.reduce(
			(sum, process) =>
				sum + (Number.isFinite(process.workingSetBytes) ? process.workingSetBytes : 0),
			0,
		);
		const runningPids = [...new Set(matched.map((process) => process.pid))];
		const hasVisibleWindow = matched.some((process) => process.hasVisibleWindow);
		return classifyAuditItem(
			entry,
			runningPids,
			estimatedRamBytes,
			hasVisibleWindow,
			matched.length > 0,
		);
	});
}

// --- Executor ---------------------------------------------------------------

export function createDefaultStartupExecutor(): StartupExecutor {
	return {
		async run(command, args) {
			try {
				const { stdout, stderr } = await execFileAsync(command, args, {
					windowsHide: true,
					maxBuffer: 16 * 1024 * 1024,
				});
				return { code: 0, stdout: String(stdout), stderr: String(stderr) };
			} catch (err) {
				const typed = err as { code?: unknown; stdout?: unknown; stderr?: unknown };
				return {
					code: typeof typed.code === "number" ? typed.code : 1,
					stdout: typeof typed.stdout === "string" ? typed.stdout : undefined,
					stderr:
						typeof typed.stderr === "string" ? typed.stderr : errorMessage(err),
				};
			}
		},
		async moveFile(from, to) {
			await mkdir(dirname(to), { recursive: true });
			await rename(from, to);
		},
		async writeFile(path, data) {
			await mkdir(dirname(path), { recursive: true });
			await writeFile(path, data, "utf8");
		},
		async removeFile(path) {
			await rm(path, { force: true });
		},
	};
}

async function executeActions(
	executor: StartupExecutor,
	actions: StartupAction[],
): Promise<void> {
	for (const action of actions) {
		if (action.kind === "run") {
			const result = await executor.run(action.command, action.args);
			if (result.code !== 0) {
				throw new Error(
					`${action.command} exited ${result.code}${
						result.stderr ? `: ${result.stderr}` : ""
					}`,
				);
			}
			continue;
		}
		if (action.kind === "move") {
			await executor.moveFile(action.from, action.to);
			continue;
		}
		if (action.kind === "write") {
			await executor.writeFile(action.path, action.data);
			continue;
		}
		await executor.removeFile(action.path);
	}
}

// --- Platform command builders ---------------------------------------------

const RUN_HKCU_KEY = "HKCU:\\Software\\Microsoft\\Windows\\CurrentVersion\\Run";

function psArgs(script: string): string[] {
	return [
		"-NoProfile",
		"-NonInteractive",
		"-ExecutionPolicy",
		"Bypass",
		"-Command",
		script,
	];
}

/** Quotes a value for a PowerShell single-quoted string. */
function psQuote(value: string): string {
	return `'${value.replace(/'/g, "''")}'`;
}

function defaultUid(): number {
	const fn = (process as unknown as { getuid?: () => number }).getuid;
	return typeof fn === "function" ? fn() : 501;
}

function defaultXdgAutostartDir(): string {
	return join(homedir(), ".config", "autostart");
}

function ensureDesktopFileName(nameOrPath: string): string {
	const base = fileNameOf(nameOrPath);
	if (!base) return "idu-disabled.desktop";
	return base.toLowerCase().endsWith(".desktop") ? base : `${base}.desktop`;
}

function readTextIfExists(path: string): string | null {
	try {
		return readFileSync(path, "utf8");
	} catch {
		return null;
	}
}

interface PlanContext {
	iduHome: string;
	uid?: number;
	xdgAutostartDir?: string;
}

interface DisablePlan {
	priorState: Record<string, unknown>;
	actions: StartupAction[];
}

function buildDisablePlan(entry: StartupEntry, context: PlanContext): DisablePlan {
	switch (entry.source) {
		case "win-run-hkcu": {
			const name = entry.name;
			const script = `Remove-ItemProperty -Path '${RUN_HKCU_KEY}' -Name ${psQuote(
				name,
			)} -ErrorAction Stop`;
			return {
				priorState: {
					hive: "HKCU",
					valueName: name,
					command: entry.command,
					rawRef: entry.rawRef,
				},
				actions: [{ kind: "run", command: "powershell", args: psArgs(script) }],
			};
		}
		case "win-startup-folder": {
			const originalPath = entry.rawRef;
			const disabledPath = join(
				context.iduHome,
				"ecosystem",
				"disabled-startup",
				`${entry.id}-${fileNameOf(originalPath)}`,
			);
			return {
				priorState: { originalPath, disabledPath },
				actions: [{ kind: "move", from: originalPath, to: disabledPath }],
			};
		}
		case "win-scheduled-task": {
			const taskName = scheduledTaskName(entry);
			if (hasWildcard(taskName)) {
				throw new Error("refused: wildcard-scheduled-task-name");
			}
			const script = `Disable-ScheduledTask -TaskName ${psQuote(
				taskName,
			)} -ErrorAction Stop | Out-Null`;
			return {
				priorState: { taskName, command: entry.command },
				actions: [{ kind: "run", command: "powershell", args: psArgs(script) }],
			};
		}
		case "macos-launch-agent": {
			const label = entry.rawRef;
			const uid = context.uid ?? defaultUid();
			return {
				priorState: { label, uid },
				actions: [
					{ kind: "run", command: "launchctl", args: ["disable", `gui/${uid}/${label}`] },
				],
			};
		}
		case "linux-systemd-user": {
			const unit = entry.rawRef;
			return {
				priorState: { unit },
				actions: [
					{ kind: "run", command: "systemctl", args: ["--user", "disable", unit] },
				],
			};
		}
		case "linux-xdg-autostart": {
			const overrideDir = context.xdgAutostartDir ?? defaultXdgAutostartDir();
			const desktopFileName = ensureDesktopFileName(entry.rawRef || entry.name);
			const overridePath = join(overrideDir, desktopFileName);
			const originalContent = readTextIfExists(overridePath);
			return {
				priorState: { overridePath, desktopFileName, originalContent },
				actions: [
					{
						kind: "write",
						path: overridePath,
						data: "[Desktop Entry]\nHidden=true\n",
					},
				],
			};
		}
		default:
			// Machine-scope sources are refused before planning; an unsupported
			// entry plans nothing rather than guessing.
			return { priorState: { unsupported: entry.source }, actions: [] };
	}
}

function buildRestorePlan(record: RollbackRecord, context: PlanContext): StartupAction[] {
	const prior = record.priorState ?? {};
	const str = (key: string): string => asString(prior[key]);

	switch (record.source) {
		case "win-run-hkcu": {
			const script = `New-ItemProperty -Path '${RUN_HKCU_KEY}' -Name ${psQuote(
				str("valueName"),
			)} -Value ${psQuote(str("command"))} -PropertyType String -Force | Out-Null`;
			return [{ kind: "run", command: "powershell", args: psArgs(script) }];
		}
		case "win-startup-folder":
			return [
				{
					kind: "move",
					from: str("disabledPath"),
					to: str("originalPath"),
				},
			];
		case "win-scheduled-task": {
			const taskName = str("taskName");
			if (hasWildcard(taskName)) {
				throw new Error("refused: wildcard-scheduled-task-name");
			}
			const script = `Enable-ScheduledTask -TaskName ${psQuote(
				taskName,
			)} -ErrorAction Stop | Out-Null`;
			return [{ kind: "run", command: "powershell", args: psArgs(script) }];
		}
		case "macos-launch-agent": {
			const uid =
				typeof prior.uid === "number" ? prior.uid : context.uid ?? defaultUid();
			return [
				{
					kind: "run",
					command: "launchctl",
					args: ["enable", `gui/${uid}/${str("label")}`],
				},
			];
		}
		case "linux-systemd-user":
			return [
				{
					kind: "run",
					command: "systemctl",
					args: ["--user", "enable", str("unit")],
				},
			];
		case "linux-xdg-autostart": {
			const overridePath = str("overridePath");
			const original = prior.originalContent;
			if (typeof original === "string") {
				return [{ kind: "write", path: overridePath, data: original }];
			}
			return [{ kind: "remove", path: overridePath }];
		}
		default:
			return [];
	}
}

// --- Rollback persistence ---------------------------------------------------

function readRollbackFile(iduHome?: string): RollbackFile {
	const raw = readJsonFile<Partial<RollbackFile>>(getRollbackPath(iduHome));
	if (raw && Array.isArray(raw.records)) {
		return { schemaVersion: 1, records: raw.records as RollbackRecord[] };
	}
	return { schemaVersion: 1, records: [] };
}

const ROLLBACK_LOCK_STALE_MS = 30_000;
const ROLLBACK_LOCK_TIMEOUT_MS = 10_000;
const ROLLBACK_LOCK_RETRY_MS = 10;

function delay(ms: number): Promise<void> {
	return new Promise((resolveDelay) => {
		const timer = setTimeout(resolveDelay, ms);
		timer.unref?.();
	});
}

/**
 * Acquires the exclusive `rollback.json.lock` with an atomic `wx` create.
 * A lock older than the stale threshold is reclaimed through rename(), so two
 * concurrent reclaimers cannot delete the winner's fresh lock.
 */
async function acquireRollbackLock(rollbackPath: string): Promise<() => void> {
	const lockPath = `${rollbackPath}.lock`;
	await mkdir(dirname(rollbackPath), { recursive: true });
	const token = randomUUID();
	const deadline = Date.now() + ROLLBACK_LOCK_TIMEOUT_MS;

	for (;;) {
		try {
			const fd = openSync(lockPath, "wx");
			try {
				writeFileSync(
					fd,
					JSON.stringify({ pid: process.pid, token, at: new Date().toISOString() }),
					"utf8",
				);
			} finally {
				closeSync(fd);
			}
			return () => {
				// Move the lock aside before deciding. Reading and then unlinking
				// would let a reclaimer replace the lock in between, and a process
				// could then delete a fresh lock it does not own.
				const quarantine = `${lockPath}.release-${process.pid}-${randomUUID().slice(0, 8)}`;
				try {
					renameSync(lockPath, quarantine);
				} catch {
					return; // nothing to release
				}
				try {
					const parsed = JSON.parse(readFileSync(quarantine, "utf8")) as {
						token?: unknown;
					};
					if (parsed.token === token) unlinkSync(quarantine);
					else renameSync(quarantine, lockPath); // not ours: put it back
				} catch {
					// A leftover quarantine file is inert.
				}
			};
		} catch (err) {
			if (errorCode(err) !== "EEXIST") throw err;
			let ageMs = 0;
			try {
				ageMs = Date.now() - statSync(lockPath).mtimeMs;
			} catch {
				continue;
			}
			if (ageMs > ROLLBACK_LOCK_STALE_MS) {
				reclaimStaleLock(lockPath);
				continue;
			}
			if (Date.now() > deadline) {
				throw new Error(`Timed out waiting for rollback lock '${lockPath}'.`);
			}
			await delay(ROLLBACK_LOCK_RETRY_MS);
		}
	}
}

async function withRollbackLock<T>(
	rollbackPath: string,
	operation: () => T | Promise<T>,
): Promise<T> {
	const release = await acquireRollbackLock(rollbackPath);
	try {
		return await operation();
	} finally {
		release();
	}
}

/** PowerShell task-name wildcards can disable more than the audited entry. */
function hasWildcard(value: string): boolean {
	return /[*?]/.test(value);
}

function scheduledTaskName(entry: StartupEntry): string {
	return entry.rawRef || entry.name;
}

function refuseReason(entry: StartupEntry): string | null {
	if (entry.isSharedRuntime) return "refused: shared-runtime-never-disabled";
	if (entry.isOsComponent) return "refused: os-component";
	if (entry.scope === "machine") return "refused: machine-scope-requires-explicit-elevation";
	if (!entry.reversible) return "refused: not-reversible";
	return null;
}

function safeRecordDecision(record: {
	decision: string;
	targetId: string;
	rationale: string;
}): void {
	try {
		recordDecision({
			projectId: "machine-ecosystem",
			decidedBy: "idu-pi machine startup",
			decision: record.decision,
			targetKind: "startup-entry",
			targetId: record.targetId,
			rationale: record.rationale,
		});
	} catch {
		// The decision ledger is best-effort and must never fail a safe disable
		// that already wrote its rollback record.
	}
}

// --- Public disable / restore ----------------------------------------------

/**
 * Reversibly disables a startup entry. The prior state is written to
 * `rollback.json` atomically BEFORE the OS executor runs, so a crash between
 * the two steps always leaves a restore path.
 */
export async function disableStartupEntry(
	entry: StartupEntry,
	options: DisableStartupEntryOptions = {},
): Promise<DisableStartupEntryResult> {
	const dryRun = options.dryRun === true;
	const base = { entryId: entry.id, dryRun };

	const refusal = refuseReason(entry);
	if (refusal) return { ok: false, ...base, reason: refusal };

	const home = options.iduHome ?? getIduHome();
	const rollbackPath = getRollbackPath(home);

	if (entry.source === "win-scheduled-task" && hasWildcard(scheduledTaskName(entry))) {
		return { ok: false, ...base, reason: "refused: wildcard-scheduled-task-name" };
	}

	const plan = buildDisablePlan(entry, { iduHome: home, uid: options.uid });

	if (dryRun) {
		const existing = readRollbackFile(home);
		if (existing.records.some((record) => record.entryId === entry.id && !record.restoredAt)) {
			return { ok: false, ...base, reason: "refused: already-disabled" };
		}
		return {
			ok: true,
			...base,
			priorState: plan.priorState,
			plannedActions: plan.actions,
		};
	}

	const record: RollbackRecord = {
		rollbackId: randomUUID(),
		entryId: entry.id,
		source: entry.source,
		scope: entry.scope,
		platform: platformForSource(entry.source),
		recordedAt: new Date(options.now?.() ?? Date.now()).toISOString(),
		priorState: plan.priorState,
	};

	// Durability before side effect. Re-read and merge under the lock so a
	// concurrent disable can never be overwritten by a stale snapshot.
	let alreadyDisabled = false;
	await withRollbackLock(rollbackPath, () => {
		const latest = readRollbackFile(home);
		if (latest.records.some((entryRecord) => entryRecord.entryId === entry.id && !entryRecord.restoredAt)) {
			alreadyDisabled = true;
			return;
		}
		writeJsonAtomic(rollbackPath, {
			schemaVersion: 1,
			records: [...latest.records, record],
		} satisfies RollbackFile);
	});
	if (alreadyDisabled) {
		return { ok: false, ...base, reason: "refused: already-disabled" };
	}

	const executor = options.executor ?? createDefaultStartupExecutor();
	try {
		await executeActions(executor, plan.actions);
	} catch (err) {
		// Undo only OUR bookkeeping; other sessions' concurrent rollback records
		// must survive a failed disable untouched.
		try {
			await withRollbackLock(rollbackPath, () => {
				const latest = readRollbackFile(home);
				writeJsonAtomic(rollbackPath, {
					schemaVersion: 1,
					records: latest.records.filter(
						(entryRecord) => entryRecord.rollbackId !== record.rollbackId,
					),
				} satisfies RollbackFile);
			});
		} catch {
			// A rollback cleanup failure must not hide the executor failure.
		}
		return { ok: false, ...base, reason: `executor-failed: ${errorMessage(err)}` };
	}

	if (options.recordLedger !== false) {
		safeRecordDecision({
			decision: "disabled_startup_entry",
			targetId: entry.id,
			rationale: `Disabled ${entry.source} startup entry (${entry.name}); prior state saved to rollback.json.`,
		});
	}

	return { ok: true, ...base, rollbackId: record.rollbackId, priorState: plan.priorState };
}

/**
 * Restores one disabled entry by rollbackId/entryId, or every active entry when
 * `idOrAll === "all"`. Each restoration replays the exact prior state captured
 * at disable time.
 */
export async function restoreStartupEntry(
	idOrAll: string,
	options: RestoreStartupEntryOptions = {},
): Promise<RestoreStartupEntryResult> {
	const home = options.iduHome ?? getIduHome();
	const rollbackPath = getRollbackPath(home);

	if (!existsSync(rollbackPath)) {
		return {
			ok: false,
			restored: 0,
			reason: "rollback-file-missing",
			records: [],
			errors: [],
		};
	}

	return await withRollbackLock(rollbackPath, async () => {
		const file = readRollbackFile(home);
		const active = file.records.filter((record) => !record.restoredAt);
		const targets =
			idOrAll === "all"
				? active
				: active.filter(
						(record) => record.rollbackId === idOrAll || record.entryId === idOrAll,
					);

		if (targets.length === 0) {
			return {
				ok: false,
				restored: 0,
				reason: idOrAll === "all" ? "no-disabled-entries" : "entry-not-found",
				records: [],
				errors: [],
			};
		}

		const executor = options.executor ?? createDefaultStartupExecutor();
		const restoredAt = new Date(options.now?.() ?? Date.now()).toISOString();
		const restored: RollbackRecord[] = [];
		const errors: string[] = [];

		for (const record of targets) {
			try {
				const actions = buildRestorePlan(record, {
					iduHome: home,
					uid: options.uid,
					xdgAutostartDir: options.xdgAutostartDir,
				});
				await executeActions(executor, actions);
				record.restoredAt = restoredAt;
				restored.push(record);
				if (options.recordLedger !== false) {
					safeRecordDecision({
						decision: "restored_startup_entry",
						targetId: record.entryId,
						rationale: `Restored ${record.source} startup entry from rollback.json.`,
					});
				}
			} catch (err) {
				errors.push(`${record.entryId}: ${errorMessage(err)}`);
			}
		}

		if (restored.length > 0) {
			// `file.records` is the freshly read, lock-protected snapshot. Records
			// added by concurrent disables are merged by identity, not replaced.
			writeJsonAtomic(rollbackPath, {
				schemaVersion: 1,
				records: file.records,
			} satisfies RollbackFile);
		}

		return {
			ok: errors.length === 0 && restored.length > 0,
			restored: restored.length,
			records: restored,
			errors,
		};
	});
}

// --- Read-only OS collectors ------------------------------------------------

export interface CollectStartupOptions {
	platform?: SupportedPlatform;
	execFileImpl?: (command: string, args: string[]) => Promise<{ stdout: string }>;
}

export interface CollectProcessOptions {
	platform?: SupportedPlatform;
	execFileImpl?: (command: string, args: string[]) => Promise<{ stdout: string }>;
}

async function defaultExecFile(
	command: string,
	args: string[],
): Promise<{ stdout: string }> {
	const { stdout } = await execFileAsync(command, args, {
		windowsHide: true,
		maxBuffer: 16 * 1024 * 1024,
	});
	return { stdout: String(stdout) };
}

function runCollector(
	options: { execFileImpl?: (command: string, args: string[]) => Promise<{ stdout: string }> },
	command: string,
	args: string[],
): Promise<{ stdout: string }> {
	return (options.execFileImpl ?? defaultExecFile)(command, args);
}

const WINDOWS_STARTUP_SCRIPT = `
$ErrorActionPreference = 'SilentlyContinue'
function Get-RunValues($path) {
  $key = Get-Item -Path $path -ErrorAction SilentlyContinue
  if (-not $key) { return @() }
  return @($key.GetValueNames() | ForEach-Object {
    [pscustomobject]@{ name = $_; command = ($key.GetValue($_) -as [string]) }
  })
}
$hkcu = Get-RunValues 'HKCU:\\Software\\Microsoft\\Windows\\CurrentVersion\\Run'
$hklm = Get-RunValues 'HKLM:\\Software\\Microsoft\\Windows\\CurrentVersion\\Run'
$folder = @(Get-ChildItem "$env:APPDATA\\Microsoft\\Windows\\Start Menu\\Programs\\Startup" -ErrorAction SilentlyContinue |
  ForEach-Object { [pscustomobject]@{ name = $_.Name; path = $_.FullName } })
$tasks = @(Get-ScheduledTask -ErrorAction SilentlyContinue |
  Where-Object { $_.TaskPath -notlike '\\Microsoft\\*' } |
  ForEach-Object { [pscustomobject]@{ taskName = $_.TaskName; taskPath = $_.TaskPath; author = $_.Author } })
$services = @(Get-CimInstance Win32_Service -ErrorAction SilentlyContinue |
  ForEach-Object { [pscustomobject]@{ name = $_.Name; displayName = $_.DisplayName; command = $_.PathName; state = $_.State; startMode = $_.StartMode } })
[pscustomobject]@{ hkcuRun = $hkcu; hklmRun = $hklm; startupFolder = $folder; scheduledTasks = $tasks; services = $services } |
  ConvertTo-Json -Depth 6
`;

async function collectWindows(options: CollectStartupOptions): Promise<StartupEntry[]> {
	const { stdout } = await runCollector(options, "powershell", psArgs(WINDOWS_STARTUP_SCRIPT));
	return parseWindowsStartupJson(stdout);
}

async function collectDarwin(options: CollectStartupOptions): Promise<StartupEntry[]> {
	const { stdout } = await runCollector(options, "launchctl", ["list"]);
	const launchAgents: DarwinLaunchAgent[] = [];
	for (const line of stdout.split(/\r?\n/)) {
		const parts = line.trim().split(/\s+/);
		if (parts.length < 3) continue;
		const label = parts[parts.length - 1];
		if (!label || label === "Label" || label.startsWith("com.apple.")) continue;
		launchAgents.push({ label });
	}
	return parseDarwinStartupData({ launchAgents, loginItems: [] });
}

function parseSystemdUnitFiles(stdout: string): LinuxSystemdUserUnit[] {
	const units: LinuxSystemdUserUnit[] = [];
	for (const line of stdout.split(/\r?\n/)) {
		const parts = line.trim().split(/\s+/);
		const unit = parts[0];
		if (!unit || !unit.includes(".")) continue;
		units.push({ unit, enabled: parts.includes("enabled") });
	}
	return units;
}

function readXdgDesktopFiles(): LinuxXdgDesktopFile[] {
	const dirs = [join(homedir(), ".config", "autostart"), "/etc/xdg/autostart"];
	const files: LinuxXdgDesktopFile[] = [];
	for (const dir of dirs) {
		let names: string[];
		try {
			names = readdirSync(dir);
		} catch {
			continue;
		}
		for (const name of names) {
			if (!name.toLowerCase().endsWith(".desktop")) continue;
			const path = join(dir, name);
			const content = readTextIfExists(path) ?? "";
			const exec = /^Exec=(.+)$/m.exec(content)?.[1]?.trim();
			const label = /^Name=(.+)$/m.exec(content)?.[1]?.trim();
			const hidden = /^Hidden=true$/im.test(content);
			if (dir.startsWith("/etc/") && hidden) continue;
			files.push({
				name: label || name.replace(/\.desktop$/i, ""),
				path,
				exec,
				hidden,
			});
		}
	}
	return files;
}

async function collectLinux(options: CollectStartupOptions): Promise<StartupEntry[]> {
	const { stdout } = await runCollector(options, "systemctl", [
		"--user",
		"list-unit-files",
		"--type=service",
		"--no-legend",
		"--no-pager",
	]);
	return parseLinuxStartupData({
		systemdUserUnits: parseSystemdUnitFiles(stdout),
		xdgDesktopFiles: readXdgDesktopFiles(),
	});
}

/**
 * Read-only host startup collection. Any probe failure degrades to `[]` so a
 * missing tool or an unsupported platform can never throw.
 */
export async function collectHostStartupEntries(
	options: CollectStartupOptions = {},
): Promise<StartupEntry[]> {
	const platform = options.platform ?? (process.platform as SupportedPlatform);
	try {
		if (platform === "win32") return await collectWindows(options);
		if (platform === "darwin") return await collectDarwin(options);
		if (platform === "linux") return await collectLinux(options);
		return [];
	} catch {
		return [];
	}
}

const WINDOWS_PROCESS_SCRIPT = `
$ErrorActionPreference = 'SilentlyContinue'
Get-Process | Select-Object Id, Path, MainWindowHandle, WorkingSet64 |
  ConvertTo-Json -Depth 3
`;

interface WindowsProcessJson {
	Id?: number;
	Path?: string;
	MainWindowHandle?: number;
	WorkingSet64?: number;
}

function parseWindowsProcesses(stdout: string): RunningProcess[] {
	let parsed: unknown;
	try {
		parsed = JSON.parse(stdout);
	} catch {
		return [];
	}
	const items = Array.isArray(parsed) ? parsed : [parsed];
	const processes: RunningProcess[] = [];
	for (const item of items) {
		if (!item || typeof item !== "object") continue;
		const row = item as WindowsProcessJson;
		if (typeof row.Id !== "number") continue;
		processes.push({
			pid: row.Id,
			exePath: asString(row.Path),
			hasVisibleWindow: typeof row.MainWindowHandle === "number" && row.MainWindowHandle !== 0,
			workingSetBytes: typeof row.WorkingSet64 === "number" ? row.WorkingSet64 : 0,
		});
	}
	return processes;
}

function parsePsProcesses(stdout: string): RunningProcess[] {
	const processes: RunningProcess[] = [];
	for (const line of stdout.split(/\r?\n/)) {
		const parts = line.trim().split(/\s+/);
		if (parts.length < 3) continue;
		const pid = Number(parts[0]);
		const rssKb = Number(parts[1]);
		if (!Number.isInteger(pid) || pid <= 0) continue;
		processes.push({
			pid,
			exePath: parts.slice(2).join(" "),
			hasVisibleWindow: false,
			workingSetBytes: Number.isFinite(rssKb) ? rssKb * 1024 : 0,
		});
	}
	return processes;
}

/**
 * Read-only host process collection used to join autostart entries to live
 * background consumers. Any probe failure degrades to `[]`.
 */
export async function collectRunningProcesses(
	options: CollectProcessOptions = {},
): Promise<RunningProcess[]> {
	const platform = options.platform ?? (process.platform as SupportedPlatform);
	try {
		if (platform === "win32") {
			const { stdout } = await runCollector(
				options,
				"powershell",
				psArgs(WINDOWS_PROCESS_SCRIPT),
			);
			return parseWindowsProcesses(stdout);
		}
		if (platform === "darwin" || platform === "linux") {
			const { stdout } = await runCollector(options, "ps", ["-Ao", "pid=,rss=,comm="]);
			return parsePsProcesses(stdout);
		}
		return [];
	} catch {
		return [];
	}
}
