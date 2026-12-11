/**
 * Delivery of finished artifacts to IDUPI "Entregas" (#676): the IDUPI server
 * on the PC registers a file and the owner's phone receives it.
 *
 * Contract: `POST <baseUrl>/api/v1/deliveries` with `Authorization: Bearer
 * <token>` and `{ path, name }` answers 201 `{ id, name, kind, mimeType, size,
 * sha256, createdAt }`. The token never reaches output, logs or the pending
 * queue; reports carry the file name, never its directory.
 */
import { randomUUID } from "node:crypto";
import { existsSync, readFileSync, statSync } from "node:fs";
import { basename, dirname, isAbsolute, join, resolve } from "node:path";
import { getIduConfigPath, getIduHome } from "./config-defaults.js";
import { withHomeLock } from "./home-lock.js";
import { writeTextAtomic } from "./json-file.js";

export const DEFAULT_IDUPI_PORT = 8788;

export interface IdupiDestinationConfig {
	enabled: boolean;
	baseUrl: string;
	tokenFile: string | null;
}

export interface DeliveryResult {
	destination: "idupi";
	/** delivered: on the phone; pending: queued for a retry; failed: will not succeed by retrying; skipped: destination off. */
	status: "delivered" | "pending" | "failed" | "skipped";
	/** File name only: reports never carry the directory. */
	name: string;
	id?: string;
	kind?: string;
	reason: string;
}

export interface DeliveryDeps {
	fetch: typeof fetch;
	env: NodeJS.ProcessEnv;
	readText(path: string): string | null;
	isFile(path: string): boolean;
	pendingPath: string;
	now(): Date;
}

export function defaultDeliveryDeps(): DeliveryDeps {
	return {
		fetch: globalThis.fetch,
		env: process.env,
		readText: (path) => {
			try {
				return readFileSync(path, "utf8");
			} catch {
				return null;
			}
		},
		isFile: (path) => {
			try {
				return statSync(path).isFile();
			} catch {
				return false;
			}
		},
		pendingPath: join(getIduHome(), "deliveries-pending.jsonl"),
		now: () => new Date(),
	};
}

/**
 * Destination config: `~/.idu/config.json` -> `delivery.idupi` (the global or fleet default),
 * overridden per project by `<project>/.idu/delivery.json` -> `idupi.enabled`.
 * Off unless one of them turns it on.
 */
export function resolveIdupiConfig(
	deps: Pick<DeliveryDeps, "env" | "readText">,
	projectRoot?: string,
	configPath: string = getIduConfigPath(),
): IdupiDestinationConfig {
	const parse = (text: string | null): Record<string, unknown> => {
		if (!text) return {};
		try {
			const value = JSON.parse(text) as unknown;
			return value && typeof value === "object" ? (value as Record<string, unknown>) : {};
		} catch {
			return {};
		}
	};
	const global = ((parse(deps.readText(configPath)).delivery as Record<string, unknown> | undefined)?.idupi ?? {}) as Partial<IdupiDestinationConfig>;
	const project = projectRoot
		? ((parse(deps.readText(join(projectRoot, ".idu", "delivery.json"))).idupi ?? {}) as Partial<IdupiDestinationConfig>)
		: {};
	const port = Number(deps.env.IDUPI_PORT) || DEFAULT_IDUPI_PORT;
	return {
		enabled: (project.enabled ?? global.enabled) === true,
		baseUrl: (typeof global.baseUrl === "string" && global.baseUrl ? global.baseUrl : `http://127.0.0.1:${port}`).replace(/\/+$/, ""),
		tokenFile: typeof global.tokenFile === "string" && global.tokenFile ? global.tokenFile : null,
	};
}

/** Same order as `idupi-push`: `IDUPI_TOKEN`, then the token file. */
function resolveToken(config: IdupiDestinationConfig, deps: Pick<DeliveryDeps, "env" | "readText">): string | null {
	const fromEnv = deps.env.IDUPI_TOKEN?.trim();
	if (fromEnv) return fromEnv;
	if (!config.tokenFile) return null;
	return deps.readText(config.tokenFile)?.trim() || null;
}

export interface PendingDelivery {
	destination: "idupi";
	/** Absolute path, kept only in the local queue file so --retry can resend it; never printed. */
	path: string;
	name: string;
	reason: string;
	queuedAt: string;
	/** Tells this entry from a later one for the same file. Entries of older versions have none. */
	key?: string;
}

function isPendingDelivery(value: unknown): value is PendingDelivery {
	const v = value as Partial<PendingDelivery> | null;
	return Boolean(v) && typeof v === "object" && typeof v?.path === "string" && v.path.length > 0 && typeof v.name === "string";
}

interface QueueFile {
	entries: PendingDelivery[];
	/** Lines that did not parse as an entry; kept verbatim so a rewrite never destroys them. */
	unreadable: string[];
}

function readQueue(pendingPath: string): QueueFile {
	if (!existsSync(pendingPath)) return { entries: [], unreadable: [] };
	const queue: QueueFile = { entries: [], unreadable: [] };
	for (const line of readFileSync(pendingPath, "utf8").split(/\r?\n/).filter(Boolean)) {
		try {
			const parsed = JSON.parse(line) as unknown;
			if (isPendingDelivery(parsed)) queue.entries.push(parsed);
			else queue.unreadable.push(line);
		} catch {
			queue.unreadable.push(line);
		}
	}
	return queue;
}

function writeQueue(pendingPath: string, queue: QueueFile): void {
	const lines = [...queue.unreadable, ...queue.entries.map((e) => JSON.stringify(e))];
	writeTextAtomic(pendingPath, lines.map((l) => `${l}\n`).join(""));
}

export function readPendingDeliveries(pendingPath: string): PendingDelivery[] {
	try {
		return readQueue(pendingPath).entries;
	} catch {
		return [];
	}
}

/** One pending entry per artifact: a second outage for the same file replaces the first entry. */
function queuePending(deps: DeliveryDeps, path: string, name: string, reason: string): boolean {
	try {
		withHomeLock(() => {
			const queue = readQueue(deps.pendingPath);
			queue.entries = queue.entries.filter((e) => e.path !== path);
			queue.entries.push({ destination: "idupi", path, name, reason, queuedAt: deps.now().toISOString(), key: randomUUID() });
			writeQueue(deps.pendingPath, queue);
		}, dirname(deps.pendingPath));
		return true;
	} catch {
		return false;
	}
}

/** Removes the token and the artifact's directory from any text that may be printed. */
function redact(text: string, token: string | null, path: string): string {
	let out = text;
	if (token) out = out.split(token).join("<token>");
	for (const dir of [dirname(path), dirname(path).replace(/\\/g, "/")]) if (dir.length > 1) out = out.split(dir).join("<dir>");
	return out;
}

/** Server-supplied fields are shown only when they are short plain tokens or a bare file name. */
const SAFE_ID = /^[\w.:-]{1,80}$/;
const safeName = (value: unknown, fallback: string): string => {
	if (typeof value !== "string" || !value.trim()) return fallback;
	const bare = basename(value.replace(/\\/g, "/"));
	return bare.length <= 200 ? bare : fallback;
};

export interface DeliverOptions {
	name?: string;
	projectRoot?: string;
	/** Manual `idu-pi deliver`: sends even when the destination is not enabled in config. */
	force?: boolean;
	/** Queue a pending entry when IDUPI is unreachable (default true). */
	queue?: boolean;
	configPath?: string;
	/** Seconds to wait for IDUPI (default 10). */
	timeoutSeconds?: number;
}

/** Sends one file to IDUPI. Never throws: every outcome is a DeliveryResult with redacted text. */
export async function deliverToIdupi(filePath: string, deps: DeliveryDeps = defaultDeliveryDeps(), options: DeliverOptions = {}): Promise<DeliveryResult> {
	const path = isAbsolute(filePath) ? filePath : resolve(filePath);
	const name = basename((options.name?.trim() || basename(path)).replace(/\\/g, "/"));
	let token: string | null = null;
	try {
		const result = await attemptDelivery(path, name, deps, options, (t) => {
			token = t;
		});
		// A server-supplied field that carries the token or the directory is dropped, not shown redacted.
		const clean = (value: string | undefined) => (value !== undefined && redact(value, token, path) === value ? value : undefined);
		return {
			...result,
			id: clean(result.id),
			kind: clean(result.kind),
			name: redact(result.name, token, path),
			reason: redact(result.reason, token, path),
		};
	} catch (err) {
		const message = err instanceof Error ? err.message : String(err);
		return { destination: "idupi", status: "failed", name, reason: redact(`delivery error: ${message}`, token, path) };
	}
}

async function attemptDelivery(
	path: string,
	name: string,
	deps: DeliveryDeps,
	options: DeliverOptions,
	onToken: (token: string) => void,
): Promise<DeliveryResult> {
	const base: DeliveryResult = { destination: "idupi", status: "failed", name, reason: "" };
	const config = resolveIdupiConfig(deps, options.projectRoot, options.configPath);
	if (!config.enabled && !options.force) {
		return { ...base, status: "skipped", reason: "the idupi destination is off (delivery.idupi.enabled in ~/.idu/config.json or <project>/.idu/delivery.json)" };
	}
	if (!deps.isFile(path)) return { ...base, reason: `file not found: ${name}` };
	const token = resolveToken(config, deps);
	if (!token) return { ...base, reason: "no IDUPI token: set IDUPI_TOKEN or delivery.idupi.tokenFile" };
	onToken(token);

	const pending = (reason: string): DeliveryResult => {
		const queued = options.queue === false || queuePending(deps, path, name, reason);
		return { ...base, status: "pending", reason: queued ? reason : `${reason}; could not write the pending queue (${deps.pendingPath})` };
	};
	let res: Response;
	try {
		res = await deps.fetch(`${config.baseUrl}/api/v1/deliveries`, {
			method: "POST",
			headers: { Authorization: `Bearer ${token}`, "Content-Type": "application/json" },
			body: JSON.stringify({ path, name }),
			signal: AbortSignal.timeout((options.timeoutSeconds ?? 10) * 1000),
		});
	} catch {
		return pending(`IDUPI is not answering at ${config.baseUrl}; the delivery is pending (idu-pi deliver --retry)`);
	}
	if (res.status === 401 || res.status === 403) return { ...base, reason: `IDUPI rejected the token (HTTP ${res.status}): check IDUPI_TOKEN or the token file` };
	// The server's error text is not echoed: it may reflect paths or credentials.
	if (res.status === 400) return { ...base, reason: "IDUPI refused the file (HTTP 400): it must be a regular file of at most 4 GiB" };
	if (res.status >= 500) return pending(`IDUPI answered HTTP ${res.status}; the delivery is pending (idu-pi deliver --retry)`);
	if (res.status !== 201 && res.status !== 200) return { ...base, reason: `IDUPI answered HTTP ${res.status}` };
	let entry: { id?: unknown; name?: unknown; kind?: unknown } = {};
	try {
		const body = (await res.json()) as unknown;
		if (body && typeof body === "object") entry = body as typeof entry;
	} catch {
		// a 201 without a body is still a delivery
	}
	const id = typeof entry.id === "string" || typeof entry.id === "number" ? String(entry.id) : "";
	const kind = typeof entry.kind === "string" ? entry.kind : "";
	return {
		...base,
		status: "delivered",
		id: SAFE_ID.test(id) ? id : undefined,
		kind: SAFE_ID.test(kind) ? kind : undefined,
		name: safeName(entry.name, name),
		reason: "delivered to IDUPI Entregas",
	};
}

/**
 * Re-sends every pending delivery. An entry leaves the queue only when it was
 * delivered or its file no longer exists; a rejected token or an outage keeps it.
 */
export async function retryPendingDeliveries(deps: DeliveryDeps = defaultDeliveryDeps(), options: Pick<DeliverOptions, "configPath"> = {}): Promise<DeliveryResult[]> {
	const queue = readQueue(deps.pendingPath);
	const results: DeliveryResult[] = [];
	/** What became of each entry sent: its new reason, or null when it leaves the queue. */
	const outcome = new Map<string, string | null>();
	const id = (entry: PendingDelivery): string => entry.key ?? JSON.stringify([entry.path, entry.queuedAt]);
	const seen = new Set<string>();
	for (const entry of queue.entries) {
		if (seen.has(entry.path)) {
			// A second entry for a file that is being sent already.
			if (!outcome.has(id(entry))) outcome.set(id(entry), null);
			continue;
		}
		seen.add(entry.path);
		const result = await deliverToIdupi(entry.path, deps, { name: entry.name, force: true, queue: false, configPath: options.configPath });
		results.push(result);
		const gone = result.status === "failed" && !deps.isFile(entry.path);
		outcome.set(id(entry), result.status === "delivered" || gone ? null : result.reason);
	}
	if (outcome.size === 0) return results;
	// Read again: sending takes time, and other deliveries may have been queued meanwhile.
	withHomeLock(() => {
		const now = readQueue(deps.pendingPath);
		const entries = now.entries.flatMap((entry) => {
			const reason = outcome.get(id(entry));
			return reason === null ? [] : [reason === undefined ? entry : { ...entry, reason }];
		});
		writeQueue(deps.pendingPath, { ...now, entries });
	}, dirname(deps.pendingPath));
	return results;
}

/**
 * A video render is a deliverable only when it was a full render whose style, audit,
 * audio and motion gates all ran and passed. Partial and --no-validate renders exit
 * before this point; any skip flag or --no-deliver means it is a draft.
 */
export function isDeliverableRender(args: readonly string[], motionGate: number): boolean {
	if (motionGate !== 0) return false;
	return !["--skip-style-gate", "--skip-audio-gate", "--no-validate", "--end", "--no-deliver"].some((flag) => args.includes(flag));
}

export function formatDelivery(r: DeliveryResult): string {
	const label = { delivered: "delivered", pending: "PENDING", failed: "FAILED", skipped: "skipped" }[r.status];
	return `idupi: ${label} ${r.name}${r.id ? ` (id ${r.id}${r.kind ? `, ${r.kind}` : ""})` : ""} — ${r.reason}`;
}
