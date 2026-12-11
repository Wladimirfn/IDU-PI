import { mkdirSync } from "node:fs";
import { join, resolve } from "node:path";
import type { DatabaseSync } from "node:sqlite";
import { getIduHome } from "./config-defaults.js";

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
	const dir = resolve(iduHome, "locks");
	if (held.has(dir)) return save();
	let db: DatabaseSync | undefined;
	try {
		db = lock(dir);
		held.add(dir);
	} catch (err) {
		if (required) throw err;
	}
	try {
		return save();
	} finally {
		if (db) held.delete(dir);
		db?.close();
	}
}

function lock(dir: string): DatabaseSync {
	mkdirSync(dir, { recursive: true });
	// Not named `.lock`: housekeeping removes those, and this one is never left over.
	const path = join(dir, "saves.sqlite");
	const db = new (loadSqlite())(path, { timeout: WAIT_MS });
	try {
		db.exec("BEGIN IMMEDIATE");
		return db;
	} catch (err) {
		db.close();
		if ((err as { errcode?: number }).errcode !== 5) throw err;
		throw new Error(`Otro proceso de idu-pi lleva ${WAIT_MS / 1000} segundos guardando y no terminó, así que no guardé nada. Vuelve a intentarlo.`);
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
