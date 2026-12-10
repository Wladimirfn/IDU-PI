/**
 * Copies the user's project into the lab for the attacker agent.
 *
 * Only what git tracks or would track travels, so ignored files stay home. A
 * free model will read the copy: files that hold keys or data are left out and
 * secrets inside the rest are masked. The project folder is only read.
 */
import { safeGitEnv } from "./git-safe.js";
import { spawnSync } from "node:child_process";
import { lstatSync, readFileSync, readlinkSync, realpathSync } from "node:fs";
import { basename, dirname, join, resolve, sep } from "node:path";
import { redactSecretsInText } from "./security-scan.js";

/** Files whose purpose is to hold a key, whatever their content looks like. */
const KEY_FILE_RE = /^(?:\.env(?:rc|\..+)?|.*\.(?:env|pem|der|key|p8|pfx|p12|jwks?|jks|keystore|kdbx|ppk|asc|gpg|ovpn|mobileprovision|tfvars)|kubeconfig|id_(?:rsa|dsa|ecdsa|ed25519)(?:\..+)?|\.netrc|\.npmrc|\.yarnrc(?:\.yml)?|\.pypirc|\.git-credentials|\.htpasswd|auth\.json)$/i;
/** `credentials.ts` is source code; `credentials.json` is somebody's key. */
const SECRET_NAME_RE = /credential|(?:^|[-_.])creds?(?:[-_.]|$)|secret|passw(?:or)?d|service[-_]?account|api[-_]?keys?/i;
const SOURCE_RE = /\.(?:[cm]?[jt]sx?|py|go|rs|java|kt|cs|php|rb|swift|c|cc|cpp|h|hpp|vue|svelte|sh|ps1|md|html|css|sql)$/i;
/** The content of these is the user's data, not the project. */
const DATABASE_RE = /\.(?:db|sqlite3?|mdb|accdb|dump|bak|tfstate)(?:-(?:wal|shm|journal))?$/i;
const SAMPLE_RE = /\.(?:example|sample|template|dist)(?:\.(?:json|ya?ml|toml|ini|txt))?$/i;
/** A larger file cannot be searched for secrets in reasonable time, so it stays out. */
const MAX_BYTES = 5_000_000;

/** Why a file may not leave the PC, judged by its name, or null. */
export function heldBack(path: string): "key" | "data" | null {
	const name = basename(path);
	if (SAMPLE_RE.test(name)) return null;
	if (KEY_FILE_RE.test(name) || (SECRET_NAME_RE.test(name) && !SOURCE_RE.test(name))) return "key";
	return DATABASE_RE.test(name) ? "data" : null;
}

function git(root: string, args: string[]): string | null {
	const run = spawnSync("git", ["-C", root, ...args], { env: safeGitEnv(root), encoding: "utf8", maxBuffer: 256 * 1024 * 1024, windowsHide: true });
	return run.status === 0 ? run.stdout : null;
}

/**
 * The file without its secrets, the same bytes when it has none, or null when
 * it has one that cannot be masked without breaking the file.
 */
function withoutSecrets(data: Buffer): Buffer | null {
	const mask = (text: string, encode: (clean: string) => Buffer): Buffer => {
		const clean = redactSecretsInText(text);
		return clean === text ? data : encode(clean);
	};
	if (data.length % 2 === 0) {
		// Windows tools write UTF-16, where every other byte of a key is zero.
		if (data[0] === 0xff && data[1] === 0xfe) return mask(data.toString("utf16le"), (clean) => Buffer.from(clean, "utf16le"));
		if (data[0] === 0xfe && data[1] === 0xff) return mask(Buffer.from(data).swap16().toString("utf16le"), (clean) => Buffer.from(clean, "utf16le").swap16());
	}
	if (!data.includes(0)) return mask(data.toString("utf8"), (clean) => Buffer.from(clean));
	const raw = data.toString("latin1");
	const hidden = [raw, raw.replaceAll("\0", "")].some((text) => redactSecretsInText(text) !== text);
	return hidden ? null : data;
}

/** The folder to copy; throws when git cannot tell which of its files belong to a project. */
export function parseLabProject(workingDir: string): string {
	const root = resolve(workingDir);
	if (git(root, ["rev-parse", "--is-inside-work-tree"])?.trim() !== "true") {
		throw new Error(`"${root}" no es un proyecto con git. El laboratorio copia solo lo que git conoce, para no llevarse archivos privados.`);
	}
	return root;
}

export interface ProjectFile {
	path: string;
	/** Set on a symbolic link: where it points. */
	link?: string;
	executable?: boolean;
	data?: Buffer;
}

export interface ProjectCopy {
	files: Generator<ProjectFile>;
	/** Files that stayed home. Complete only after `files` ends, like the other lists. */
	left: string[];
	/** Other projects inside this one, and folders that lead out of it. */
	outside: string[];
	masked: string[];
}

export function readProject(root: string): ProjectCopy {
	const listed = git(root, ["ls-files", "-z", "--cached", "--others", "--exclude-standard"]);
	const staged = git(root, ["ls-files", "-z", "--stage"]);
	if (listed === null || staged === null) throw new Error(`No pude leer la lista de archivos de git en "${root}".`);
	const executable = new Set(staged.split("\0").filter((line) => line.startsWith("100755 ")).map((line) => line.slice(line.indexOf("\t") + 1)));
	const home = realpathSync(root);
	const left: string[] = [];
	const masked: string[] = [];
	const outside: string[] = [];

	function* files(): Generator<ProjectFile> {
		for (const path of new Set(listed!.split("\0").filter(Boolean))) {
			const full = join(root, path);
			let stat;
			try {
				stat = lstatSync(full);
				// A folder that is itself a link could lead out of the project.
				const folder = realpathSync(dirname(full));
				if (folder !== home && !folder.startsWith(home + sep)) {
					outside.push(path);
					continue;
				}
			} catch {
				continue; // Deleted but not committed.
			}
			if (stat.isSymbolicLink()) {
				yield { path, link: readlinkSync(full) };
				continue;
			}
			if (!stat.isFile()) {
				outside.push(path);
				continue;
			}
			if (heldBack(path) || stat.size > MAX_BYTES) {
				left.push(path);
				continue;
			}
			let data: Buffer;
			try {
				data = readFileSync(full);
			} catch {
				left.push(path);
				continue;
			}
			const clean = withoutSecrets(data);
			if (!clean) {
				left.push(path);
				continue;
			}
			if (clean !== data) masked.push(path);
			yield { path, executable: executable.has(path), data: clean };
		}
	}
	return { files: files(), left, masked, outside };
}

/** One JSON line per file, the format RECEIVE_SCRIPT reads. */
export function* encodeProject(files: Iterable<ProjectFile>): Generator<string> {
	for (const { path, link, executable, data } of files) {
		yield `${JSON.stringify({ path, ...(link !== undefined ? { link } : { x: Boolean(executable), data: data!.toString("base64") }) })}\n`;
	}
}

/**
 * Writes the copy inside the container and commits it, because many projects
 * read their own git history. Nothing of the project runs: no hook, no filter.
 */
export const RECEIVE_SCRIPT = `const fs=require("fs"),p=require("path"),{execFileSync}=require("child_process");
const root=process.argv[1]||"/work";const links=[];
const at=(f)=>{const t=p.resolve(root,f);if(!t.startsWith(root+"/"))throw new Error("bad path");fs.mkdirSync(p.dirname(t),{recursive:true});return t};
require("readline").createInterface({input:process.stdin}).on("line",(l)=>{const f=JSON.parse(l);
if(f.link!==undefined)links.push(f);else fs.writeFileSync(at(f.path),Buffer.from(f.data,"base64"),{mode:f.x?0o755:0o644})})
.on("close",()=>{for(const f of links)fs.symlinkSync(f.link,at(f.path));
const git=(...a)=>execFileSync("git",["-C",root,"-c","core.hooksPath=/dev/null","-c","core.autocrlf=false","-c","user.name=lab","-c","user.email=lab@localhost",...a],{stdio:"ignore"});
git("init","-q");git("add","-A","-f");git("commit","-q","--allow-empty","-m","Copy of the project");console.log("received")});`;
