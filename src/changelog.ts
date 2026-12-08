import { spawnSync } from "node:child_process";

export interface ChangelogEntry {
	hash: string;
	date: string;
	subject: string;
}

export interface Changelog {
	repoDir: string;
	/** The ref the range starts after, or null when no `v*` tag exists and only recent commits are listed. */
	since: string | null;
	entries: ChangelogEntry[];
}

export interface ChangelogOptions {
	repoDir: string;
	/** Any git ref; defaults to the latest `v*` tag reachable from HEAD. */
	since?: string;
	/** Maximum entries; defaults to 20 when there is no `since` ref. */
	limit?: number;
}

const DEFAULT_RECENT = 20;

/** Read-only: lists non-merge commits in `since..HEAD` of a local checkout, newest first. */
export function readChangelog(options: ChangelogOptions): Changelog {
	const { repoDir } = options;
	const git = (...args: string[]) => spawnSync("git", ["-C", repoDir, ...args], { encoding: "utf8" });

	if (git("rev-parse", "--is-inside-work-tree").status !== 0) {
		throw new Error(`changelog: ${repoDir} no es un checkout git; no hay historial que leer.`);
	}
	let since: string | null = options.since ?? null;
	if (since) {
		if (git("rev-parse", "--verify", "--quiet", `${since}^{commit}`).status !== 0) {
			throw new Error(`changelog: no encontré la referencia "${since}" en ${repoDir}.`);
		}
	} else {
		const tag = git("describe", "--tags", "--abbrev=0", "--match", "v*");
		if (tag.status === 0 && tag.stdout.trim()) since = tag.stdout.trim();
	}
	const limit = options.limit ?? (since ? undefined : DEFAULT_RECENT);
	const args = ["log", "--no-merges", "--format=%h%x09%cs%x09%s"];
	if (limit !== undefined) args.push(`-n${limit}`);
	args.push(since ? `${since}..HEAD` : "HEAD");
	const res = git(...args);
	if (res.status !== 0) throw new Error(`changelog: git log falló en ${repoDir}: ${res.stderr.trim()}`);
	const entries = res.stdout
		.split("\n")
		.filter((line) => line.trim())
		.map((line) => {
			const [hash, date, ...rest] = line.split("\t");
			return { hash, date, subject: rest.join("\t") };
		});
	return { repoDir, since, entries };
}
