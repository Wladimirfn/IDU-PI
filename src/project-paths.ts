import { existsSync, lstatSync, readdirSync, realpathSync } from "node:fs";
import { isAbsolute, join, relative, resolve, sep } from "node:path";

const outside = (from: string, to: string): boolean => {
	const path = relative(from, to);
	return path === ".." || path.startsWith(`..${sep}`) || isAbsolute(path);
};

/**
 * Refuses a path that a link takes out of the project. A repository can bring
 * such links, so writing to `<project>/audit/x` could overwrite any file of the user.
 */
export function assertStaysInside(projectDir: string, target: string): void {
	// A project that does not exist yet has no links in it.
	if (!existsSync(projectDir)) return;
	const root = realpathSync(projectDir);
	let at = root;
	for (const part of relative(resolve(projectDir), resolve(target)).split(sep)) {
		at = join(at, part);
		const stat = lstatSync(at, { throwIfNoEntry: false });
		if (!stat) break;
		if (stat.isSymbolicLink()) {
			let real: string | null = null;
			try {
				real = realpathSync(at);
			} catch {
				// a link to something that does not exist: writing would create it there
			}
			if (real === null || outside(root, real)) {
				throw new Error(`No escribo en ${target}: ${at} es un enlace que lleva fuera del proyecto. Bórralo si no lo pusiste tú.`);
			}
			at = real;
		}
	}
	if (outside(root, at)) throw new Error(`No escribo en ${target}: está fuera del proyecto.`);
}

/** `assertStaysInside` for a folder where another program writes: checks the folder and what it already holds. */
export function assertFolderStaysInside(projectDir: string, folder: string): void {
	assertStaysInside(projectDir, folder);
	if (!existsSync(folder)) return;
	for (const name of readdirSync(folder)) assertStaysInside(projectDir, join(folder, name));
}
