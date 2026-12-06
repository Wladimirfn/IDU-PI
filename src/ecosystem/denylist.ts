import type { SupportedPlatform } from "./types.js";

/**
 * Versioned protected-process denylist.
 *
 * The list is data, not behavior: bumping it changes which live processes the
 * classifier refuses to touch. Matching is by executable basename or path,
 * never by window title, so a process cannot protect itself by naming its
 * window after a critical OS component.
 */
export const DENYLIST_VERSION = 1;

export interface PlatformProtectedProcesses {
	/** Kernel, session, and shell processes that must never be terminated. */
	critical: readonly string[];
	/** Endpoint-security agents whose termination would disable protection. */
	securitySoftware: readonly string[];
}

export const PROTECTED_PROCESSES: Record<SupportedPlatform, PlatformProtectedProcesses> = {
	win32: {
		critical: [
			// Windows 0xEF critical set.
			"csrss",
			"wininit",
			"winlogon",
			"smss",
			"services",
			"logonui",
			// Session, identity, shell, and service hosts.
			"lsass",
			"dwm",
			"explorer",
			"svchost",
			"system",
			"registry",
			// Defender's primary service is also a critical session process.
			"msmpeng",
		],
		securitySoftware: [
			"msseces",
			"nissrv",
			"securityhealthservice",
			"mpdefendercoreservice",
			"avastui",
			"avastsvc",
			"avgui",
			"avgsvc",
			"avp",
			"kavfs",
			"ekrn",
			"egui",
			"ccsvchst",
			"bdagent",
			"vsserv",
			"mbam",
			"mbamservice",
			"csagent",
			"csfalconservice",
			"sentinelagent",
			"cylancesvc",
			"trapyard",
			"cbdefense",
			"cbsensor",
		],
	},
	darwin: {
		critical: ["launchd", "windowserver", "kernel_task", "loginwindow", "finder"],
		securitySoftware: [
			"xprotect",
			"xprotectremediator",
			"mrt",
			"falconctl",
			"falcond",
			"sentinelone",
			"cbagentd",
			"cbdaemon",
			"ossec-agentd",
			"clamd",
		],
	},
	linux: {
		critical: ["init", "systemd", "kthreadd", "dbus-daemon", "sshd"],
		securitySoftware: [
			"falconctl",
			"falcond",
			"sentinelone",
			"cbagentd",
			"cbdaemon",
			"ossec-agentd",
			"clamd",
			"freshclam",
		],
	},
};

/**
 * Shared browser runtimes are executed on behalf of another application. A
 * human never owns them directly, so terminating one to reclaim resources
 * breaks every embedding app at once.
 */
export const SHARED_RUNTIME_PROCESSES: readonly string[] = ["msedgewebview2", "webview2"];

export interface ProtectedProcessInput {
	pid?: number;
	name?: string;
	exePath?: string;
	commandLine?: string;
	osUser?: string | null;
}

export interface ProtectedProcessCheckOptions {
	platform: SupportedPlatform;
	currentUser: string | null;
	callerTreePids?: Iterable<number>;
}

export interface ProtectedProcessResult {
	protected: boolean;
	reason?: string;
}

/** Lowercase executable key with any Windows executable suffix removed. */
function executableKey(raw: string): string {
	const trimmed = raw.trim().replace(/^"+|"+$/g, "");
	if (!trimmed) return "";
	const lastSlash = Math.max(trimmed.lastIndexOf("/"), trimmed.lastIndexOf("\\"));
	const base = lastSlash === -1 ? trimmed : trimmed.slice(lastSlash + 1);
	return base.toLowerCase().replace(/\.(?:exe|com|bat|cmd|ps1)$/i, "");
}

function executableKeys(proc: ProtectedProcessInput): Set<string> {
	const keys = new Set<string>();
	const push = (value: string | undefined): void => {
		if (!value) return;
		const key = executableKey(value);
		if (key) keys.add(key);
	};
	push(proc.name);
	push(proc.exePath);
	return keys;
}

/** Strips an optional domain or machine prefix from an OS user name. */
function normalizeOsUser(raw: string | null | undefined): string | null {
	if (!raw) return null;
	const trimmed = raw.trim();
	if (!trimmed) return null;
	const parts = trimmed.split(/[\\/]/);
	return (parts[parts.length - 1] ?? trimmed).toLowerCase();
}

function isCallerTreeProcess(proc: ProtectedProcessInput, callerTreePids: Iterable<number> | undefined): boolean {
	if (typeof proc.pid !== "number" || !Number.isInteger(proc.pid)) return false;
	if (!callerTreePids) return false;
	for (const pid of callerTreePids) {
		if (pid === proc.pid) return true;
	}
	return false;
}

/**
 * An idu-pi MCP server belongs to the orchestrator itself. Killing it would
 * sever the harness mid-turn, so it is protected even when no registry claim
 * exists yet.
 */
function isIduPiMcpServer(proc: ProtectedProcessInput): boolean {
	const name = executableKey(proc.name ?? "");
	if (name === "idu-pi-mcp" || name === "idu-pi-mcp-server") return true;
	const commandLine = (proc.commandLine ?? "").toLowerCase().replace(/\\/g, "/");
	if (!commandLine.includes("mcp-server.js")) return false;
	return commandLine.includes("dist/src/") || commandLine.includes("idu-pi") || commandLine.includes("idu-cross-cli");
}

/**
 * Returns whether a live process is protected from ecosystem reclamation.
 *
 * Precedence inside this tier is deliberate: the caller's own tree and the
 * orchestrator's MCP server are protected before OS lists, because both are
 * adjacent to the human's active work even on an unusual OS.
 */
export function isProtectedProcess(
	proc: ProtectedProcessInput,
	options: ProtectedProcessCheckOptions,
): ProtectedProcessResult {
	if (isCallerTreeProcess(proc, options.callerTreePids)) {
		return { protected: true, reason: "Process belongs to the caller's own process tree" };
	}

	if (isIduPiMcpServer(proc)) {
		return { protected: true, reason: "Active idu-pi MCP server" };
	}

	const denylist = PROTECTED_PROCESSES[options.platform];
	const keys = executableKeys(proc);
	for (const key of keys) {
		if (denylist.critical.includes(key)) {
			return { protected: true, reason: `Protected OS process (${key})` };
		}
	}

	for (const key of keys) {
		if (SHARED_RUNTIME_PROCESSES.includes(key)) {
			return {
				protected: true,
				reason: `Shared runtime process (${key}); never terminated by idu-pi`,
			};
		}
	}

	for (const key of keys) {
		if (denylist.securitySoftware.includes(key)) {
			return {
				protected: true,
				reason: `Security software (${key}); never terminated by idu-pi`,
			};
		}
	}

	const processUser = normalizeOsUser(proc.osUser);
	const currentUser = normalizeOsUser(options.currentUser);
	if (processUser && currentUser && processUser !== currentUser) {
		return {
			protected: true,
			reason: `Process belongs to another OS user (${proc.osUser})`,
		};
	}

	return { protected: false };
}
