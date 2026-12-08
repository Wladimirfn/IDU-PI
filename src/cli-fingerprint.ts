import { createHash } from "node:crypto";
import { execFileSync } from "node:child_process";
import { closeSync, existsSync, openSync, readFileSync, readSync, statSync } from "node:fs";
import { delimiter, dirname, extname, isAbsolute, join, resolve } from "node:path";
import type { CliBinaryFingerprint } from "./types.js";

const FINGERPRINT_CACHE = new Map<string, CliBinaryFingerprint>();
const MAX_CACHE_ENTRIES = 128;
const STREAM_CHUNK_BYTES = 64 * 1024;
const DEFAULT_VERSION_TIMEOUT_MS = 2_000;

export function computeBriefHash(task: string | undefined): string | undefined {
	if (!task || !task.trim()) return undefined;
	const normalized = task.trim().replace(/\s+/g, " ");
	return createHash("sha256").update(normalized).digest("hex").slice(0, 16);
}

function isNodeBinary(command: string): boolean {
	const base = command.replace(/\\/g, "/").split("/").pop()?.toLowerCase() ?? "";
	return base === "node" || base === "node.exe";
}

function isJsEntrypoint(arg: string | undefined): boolean {
	if (!arg || arg.startsWith("-")) return false;
	const ext = extname(arg).toLowerCase();
	return ext === ".js" || ext === ".mjs" || ext === ".cjs";
}

function resolveExecutablePath(command: string, pathEnv: string | undefined = process.env.PATH): string | undefined {
	if (!command || !command.trim()) return undefined;
	const trimmed = command.trim();
	if (isAbsolute(trimmed) || trimmed.includes("/") || trimmed.includes("\\")) {
		const abs = resolve(trimmed);
		return existsSync(abs) ? abs : undefined;
	}
	if (!pathEnv) return undefined;
	const exts =
		process.platform === "win32"
			? ["", ".exe", ".cmd", ".bat", ".com"]
			: [""];
	for (const dir of pathEnv.split(delimiter)) {
		if (!dir) continue;
		for (const ext of exts) {
			const candidate = join(dir, ext && !trimmed.toLowerCase().endsWith(ext) ? `${trimmed}${ext}` : trimmed);
			if (existsSync(candidate)) return resolve(candidate);
		}
	}
	return undefined;
}

function resolveTargetArtifactPath(command: string, args: string[] = []): string | undefined {
	if (isNodeBinary(command)) {
		const scriptArg = args.find((a) => isJsEntrypoint(a) && existsSync(a));
		if (scriptArg) return resolve(scriptArg);
	}
	return resolveExecutablePath(command);
}

function hashFileStreaming(filePath: string): string | undefined {
	let fd: number | null = null;
	try {
		fd = openSync(filePath, "r");
		const hash = createHash("sha256");
		const buf = Buffer.allocUnsafe(STREAM_CHUNK_BYTES);
		let bytesRead = 0;
		while ((bytesRead = readSync(fd, buf, 0, STREAM_CHUNK_BYTES, null)) > 0) {
			hash.update(bytesRead === STREAM_CHUNK_BYTES ? buf : buf.subarray(0, bytesRead));
		}
		return hash.digest("hex");
	} catch {
		return undefined;
	} finally {
		if (fd !== null) {
			try {
				closeSync(fd);
			} catch {
				// ignore
			}
		}
	}
}

function readNearestPackageVersion(scriptPath: string): string | undefined {
	let dir = dirname(scriptPath);
	for (let depth = 0; depth < 4; depth++) {
		const pkgPath = join(dir, "package.json");
		if (existsSync(pkgPath)) {
			try {
				const pkg = JSON.parse(readFileSync(pkgPath, "utf8")) as { version?: unknown };
				if (typeof pkg.version === "string" && pkg.version.trim()) {
					return pkg.version.trim().slice(0, 80);
				}
			} catch {
				// keep walking up
			}
		}
		const parent = dirname(dir);
		if (parent === dir) break;
		dir = parent;
	}
	return undefined;
}

function parseVersionOutput(raw: string): string | undefined {
	const firstLine = raw
		.split(/\r?\n/)
		.map((l) => l.trim())
		.find((l) => l.length > 0);
	if (!firstLine) return undefined;
	return firstLine.slice(0, 80);
}

function probeBinaryVersion(command: string, args: string[], timeoutMs: number): string | undefined {
	try {
		const probeArgs = isNodeBinary(command) && isJsEntrypoint(args[0]) ? [args[0], "--version"] : ["--version"];
		const out = execFileSync(command, probeArgs, {
			encoding: "utf8",
			timeout: timeoutMs,
			stdio: ["ignore", "pipe", "pipe"],
			windowsHide: true,
		});
		return parseVersionOutput(out);
	} catch {
		return undefined;
	}
}

export function clearCliFingerprintCache(): void {
	FINGERPRINT_CACHE.clear();
}

/**
 * Captures the CLI executable path, SHA-256, and version per run.
 * Results are cached strictly by `(targetPath, mtimeMs, size)`, so normal runs
 * pay <1 ms while any silent mid-session CLI auto-update immediately misses the
 * cache and produces a fresh fingerprint.
 */
export function captureCliFingerprint(
	command: string,
	args: string[] = [],
	opts?: { timeoutMs?: number; skipVersionProbe?: boolean },
): CliBinaryFingerprint {
	try {
		const targetPath = resolveTargetArtifactPath(command, args);
		if (!targetPath) return {};

		const st = statSync(targetPath);
		const cacheKey = `${targetPath}|${st.mtimeMs}|${st.size}`;
		const cached = FINGERPRINT_CACHE.get(cacheKey);
		if (cached) return { ...cached };

		const cliBinarySha256 = hashFileStreaming(targetPath);
		let cliVersion: string | undefined;
		if (isJsEntrypoint(targetPath)) {
			cliVersion = readNearestPackageVersion(targetPath);
		}
		if (!cliVersion && !opts?.skipVersionProbe) {
			cliVersion = probeBinaryVersion(command, args, opts?.timeoutMs ?? DEFAULT_VERSION_TIMEOUT_MS);
		}

		const result: CliBinaryFingerprint = {
			cliBinaryPath: targetPath,
			...(cliBinarySha256 ? { cliBinarySha256 } : {}),
			...(cliVersion ? { cliVersion } : {}),
		};

		if (FINGERPRINT_CACHE.size >= MAX_CACHE_ENTRIES) {
			const oldestKey = FINGERPRINT_CACHE.keys().next().value;
			if (oldestKey) FINGERPRINT_CACHE.delete(oldestKey);
		}
		FINGERPRINT_CACHE.set(cacheKey, result);
		return { ...result };
	} catch {
		return {};
	}
}
