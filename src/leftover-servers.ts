import { setTimeout as delay } from "node:timers/promises";
import { createNativeOsAdapter } from "./ecosystem/adapters/index.js";
import type { LiveProcessInfo } from "./ecosystem/types.js";
import { killProcessTree } from "./process-utils.js";

/** A language server talks only to the program that opened it, so without that program it is useless. */
const LANGUAGE_SERVER_RE = /(?:^|[\s"])(?:--)?(?:lsp|stdio)(?=$|[\s"])|language-server|langserver/i;
/** A healthy server closes by itself when its owner ends. */
const GRACE_MS = 2_000;

/**
 * Language servers that started during a worker's life and whose owner is gone.
 * The worker is not always the direct owner: some servers start through a small
 * launcher, which is all the worker's CLI closes. Any other program stays: it may
 * be shared, or left open on purpose.
 */
export function leftoverServers(processes: LiveProcessInfo[], from: number, to: number): LiveProcessInfo[] {
	const startOf = new Map(processes.map((p) => [p.pid, Date.parse(p.startTime)]));
	return processes.filter((p) => {
		const started = Date.parse(p.startTime);
		if (!(started >= from && started <= to) || !LANGUAGE_SERVER_RE.test(p.commandLine)) return false;
		const owner = startOf.get(p.ppid);
		// An "owner" younger than the server only got the number of the one that ended.
		return owner === undefined || owner > started;
	});
}

/**
 * Closes them and returns their names. Windows only: elsewhere a process whose
 * owner ended is given a new one, so it does not show.
 */
export async function closeLeftoverServers(from: number, to: number): Promise<string[]> {
	if (process.platform !== "win32") return [];
	await delay(GRACE_MS);
	const left = leftoverServers((await createNativeOsAdapter().listProcesses?.()) ?? [], from, to);
	for (const server of left) killProcessTree(server.pid);
	return left.map((server) => server.name);
}
