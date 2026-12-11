import { mkdirSync, realpathSync } from "node:fs";
import { join } from "node:path";
import type { DatabaseSync } from "node:sqlite";
import { getIduHome } from "./config-defaults.js";
import { errorMessage } from "./errors.js";

const WAIT_MS = 30_000;
const held = new Set<string>();

/**
 * Runs `save` while no other process saves in this idu-pi home. Whoever reads a
 * file, changes it and writes it whole does the three steps in here: otherwise
 * two processes read the same file and the last one erases the other's change.
 *
 * The lock is an SQLite write transaction that writes nothing. The system
 * releases it when its process ends, however it ends, so no abandoned lock has
 * to be recognized and removed. `save` is synchronous: never wait for a network
 * or a person in here.
 */
export function withHomeLock<T>(save: () => T, iduHome: string = getIduHome()): T {
	return run(save, iduHome, true);
}

/** `withHomeLock` for notes idu-pi takes while it works: if the lock fails it saves anyway, rather than stop the work. */
export function withHomeLockIfPossible<T>(save: () => T, iduHome: string = getIduHome()): T {
	return run(save, iduHome, false);
}

function run<T>(save: () => T, iduHome: string, required: boolean): T {
	let taken: { dir: string; db: DatabaseSync } | undefined;
	try {
		taken = lock(join(iduHome, "locks"));
	} catch (err) {
		if (required) throw err;
	}
	try {
		return save();
	} finally {
		if (taken) {
			held.delete(taken.dir);
			taken.db.close();
		}
	}
}

/** Nothing when this process already holds the lock of that home. */
function lock(locksDir: string): { dir: string; db: DatabaseSync } | undefined {
	// Not named `.lock`: housekeeping removes those, and this one is never left over.
	const path = join(locksDir, "saves.sqlite");
	let db: DatabaseSync | undefined;
	try {
		mkdirSync(locksDir, { recursive: true });
		// One name per folder, however the caller wrote it: waiting for oneself would never end.
		const dir = realpathSync.native(locksDir);
		if (held.has(dir)) return undefined;
		db = new (loadSqlite())(path, { timeout: WAIT_MS });
		db.exec("BEGIN IMMEDIATE");
		held.add(dir);
		return { dir, db };
	} catch (err) {
		db?.close();
		if ((err as { errcode?: number }).errcode === 5) {
			throw new Error(`No guardé nada: otro proceso de idu-pi lleva ${WAIT_MS / 1000} segundos guardando. Vuelve a intentarlo.`);
		}
		throw new Error(`No guardé nada: no pude usar ${path} (${errorMessage(err)}). Bórralo, o revisa los permisos de la carpeta, y vuelve a intentarlo.`);
	}
}

/** Loaded on first use, and without the "experimental" warning that Node 24 prints for it. */
function loadSqlite(): typeof DatabaseSync {
	const warn = process.emitWarning;
	process.emitWarning = () => {};
	try {
		return process.getBuiltinModule("node:sqlite").DatabaseSync;
	} finally {
		process.emitWarning = warn;
	}
}
