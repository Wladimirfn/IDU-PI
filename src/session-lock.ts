import { createHash, randomUUID } from "node:crypto";
import {
	linkSync,
	readFileSync,
	renameSync,
	unlinkSync,
	writeFileSync,
} from "node:fs";
import { join, resolve } from "node:path";
import { ensureIduDirectories, IDU_LOCKS_DIR } from "./config.js";
import { errorCode } from "./errors.js";
import { withHomeLock } from "./home-lock.js";

export interface SessionLockHandle {
	lockPath: string;
	token: string;
	updatePid?: (newPid: number) => void;
	release: () => void;
}

/**
 * Remove a stale session lock without racing another reclaimer.
 *
 * Deleting the file directly is check-then-act: two processes can both decide
 * the lock is stale, and the second deletes the fresh lock the first just
 * wrote. rename() is atomic on the same volume, so only one process can move
 * the file. Whoever decides that the lock is stale must do it inside the home
 * lock: a decision taken before another process replaced the file would move
 * that new lock instead.
 */
export function reclaimStaleLock(lockPath: string): boolean {
	const quarantine = `${lockPath}.stale-${process.pid}-${randomUUID().slice(0, 8)}`;
	try {
		renameSync(lockPath, quarantine);
	} catch {
		return false;
	}
	try {
		unlinkSync(quarantine);
	} catch {
		// best effort: a leftover quarantine file is inert
	}
	return true;
}

/**
 * Gives the session to one process, or throws.
 *
 * A free session is taken at once. Looking at the lock of somebody else,
 * removing an abandoned one and writing the new one happen in one turn: without
 * it, two processes that saw the same abandoned lock both took the session. A
 * process that cannot get its turn is refused, never let in.
 */
export function acquireSessionLock(sessionId: string, cwd: string, currentPid: number): SessionLockHandle {
	ensureIduDirectories();
	const cwdHash = createHash("sha256").update(resolve(cwd)).digest("hex").slice(0, 8);
	const safeName = sessionId.replace(/[^a-zA-Z0-9_-]/g, "_");
	const lockPath = join(IDU_LOCKS_DIR, `sess_${cwdHash}_${safeName}.lock`);
	const ownerPids = new Set<number>([currentPid]);

	const lockToken = randomUUID();
	const lockBody = (pid: number): string =>
		JSON.stringify({ pid, cwd: resolve(cwd), time: new Date().toISOString(), token: lockToken });

	if (!createLock(lockPath, lockBody(currentPid))) {
		withHomeLock(() => {
			const owner = readOwner(lockPath);
			if (owner !== "free") {
				if (owner !== "damaged" && isAlive(owner)) throw inUse(sessionId, owner);
				reclaimStaleLock(lockPath);
			}
			// Somebody may take the free session first, without waiting for a turn.
			if (!createLock(lockPath, lockBody(currentPid))) throw inUse(sessionId, readOwner(lockPath));
		});
	}

	return {
		lockPath,
		token: lockToken,
		updatePid: (newPid: number) => {
			ownerPids.add(newPid);
			try {
				// Replace by rename instead of truncate-then-write: a concurrent
				// reader must never see a half-written lock and call it corrupt.
				const tmpPath = `${lockPath}.tmp-${process.pid}-${randomUUID().slice(0, 8)}`;
				writeFileSync(tmpPath, lockBody(newPid), "utf8");
				renameSync(tmpPath, lockPath);
			} catch {
				// best effort
			}
		},
		release: () => {
			// Nobody replaces the lock of a live owner, so a lock that is ours now
			// is still ours one line later. Any other is left where it is.
			try {
				const data = JSON.parse(readFileSync(lockPath, "utf8"));
				if (data.token === lockToken || (typeof data.pid === "number" && ownerPids.has(data.pid))) unlinkSync(lockPath);
			} catch {
				// nothing to release
			}
		},
	};
}

/** Writes the lock if there is none. It appears with its text already in it, so no reader takes it for a damaged one. */
function createLock(lockPath: string, body: string): boolean {
	const tmpPath = `${lockPath}.tmp-${process.pid}-${randomUUID().slice(0, 8)}`;
	writeFileSync(tmpPath, body, "utf8");
	try {
		linkSync(tmpPath, lockPath);
		return true;
	} catch (err) {
		if (errorCode(err) === "EEXIST") return false;
	} finally {
		try {
			unlinkSync(tmpPath);
		} catch {
			// a leftover copy is inert
		}
	}
	// A disk without hard links: readers look inside the turn, so writing inside it hides the half-written file.
	return withHomeLock(() => {
		try {
			writeFileSync(lockPath, body, { encoding: "utf8", flag: "wx" });
			return true;
		} catch (err) {
			if (errorCode(err) === "EEXIST") return false;
			throw err;
		}
	});
}

function readOwner(lockPath: string): number | "free" | "damaged" | "unknown" {
	let text: string;
	try {
		text = readFileSync(lockPath, "utf8");
	} catch (err) {
		// Windows refuses to read a file that is being replaced: that one has an owner.
		return errorCode(err) === "ENOENT" ? "free" : "unknown";
	}
	try {
		const { pid } = JSON.parse(text) as { pid?: unknown };
		return typeof pid === "number" && pid > 0 ? pid : "damaged";
	} catch {
		return "damaged";
	}
}

function isAlive(owner: number | "unknown"): boolean {
	if (owner === "unknown") return true;
	try {
		process.kill(owner, 0);
		return true;
	} catch (err) {
		// On Windows EPERM means a live process with other permissions. Only ESRCH means dead.
		return errorCode(err) !== "ESRCH";
	}
}

function inUse(sessionId: string, owner: number | string): Error {
	return new Error(`Session "${sessionId}" is currently in use by active process (PID ${owner}). Use fork=true to branch or wait for completion.`);
}
