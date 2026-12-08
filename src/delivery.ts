/**
 * Delivery of finished artifacts to IDUPI "Entregas" (#676): the IDUPI server
 * on the PC registers a file and the owner's phone receives it.
 *
 * Contract: `POST <baseUrl>/api/v1/deliveries` with `Authorization: Bearer
 * <token>` and `{ path, name }` answers 201 `{ id, name, kind, mimeType, size,
 * sha256, createdAt }`. The token never reaches output, logs or the pending
 * queue; reports carry the file name, never its directory.
 */
import { appendFileSync, existsSync, mkdirSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { basename, dirname, isAbsolute, join, resolve } from "node:path";
import { getIduConfigPath, getIduHome } from "./config-defaults.js";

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

function queuePending(deps: DeliveryDeps, path: string, name: string, reason: string): void {
	mkdirSync(dirname(deps.pendingPath), { recursive: true });
	appendFileSync(deps.pendingPath, `${JSON.stringify({ destination: "idupi", path, name, reason, queuedAt: deps.now().toISOString() })}\n`, "utf8");
}

export interface PendingDelivery {
	destination: "idupi";
	path: string;
	name: string;
	reason: string;
	queuedAt: string;
}

export function readPendingDeliveries(pendingPath: string): PendingDelivery[] {
	if (!existsSync(pendingPath)) return [];
	return readFileSync(pendingPath, "utf8")
		.split(/\r?\n/)
		.filter(Boolean)
		.flatMap((line) => {
			try {
				return [JSON.parse(line) as PendingDelivery];
			} catch {
				return [];
			}
		});
}

export function writePendingDeliveries(pendingPath: string, entries: PendingDelivery[]): void {
	mkdirSync(dirname(pendingPath), { recursive: true });
	writeFileSync(pendingPath, entries.map((e) => `${JSON.stringify(e)}\n`).join(""), "utf8");
}

export interface DeliverOptions {
	name?: string;
	projectRoot?: string;
	/** Manual `idu-pi deliver`: sends even when the destination is not enabled in config. */
	force?: boolean;
	/** Queue a pending entry when IDUPI is unreachable (default true). */
	queue?: boolean;
	configPath?: string;
}

/** Sends one file to IDUPI. Never throws: every outcome is a DeliveryResult. */
export async function deliverToIdupi(filePath: string, deps: DeliveryDeps = defaultDeliveryDeps(), options: DeliverOptions = {}): Promise<DeliveryResult> {
	const path = isAbsolute(filePath) ? filePath : resolve(filePath);
	const name = options.name?.trim() || basename(path);
	const base: DeliveryResult = { destination: "idupi", status: "failed", name, reason: "" };
	const config = resolveIdupiConfig(deps, options.projectRoot, options.configPath);
	if (!config.enabled && !options.force) {
		return { ...base, status: "skipped", reason: "the idupi destination is off (delivery.idupi.enabled in ~/.idu/config.json or <project>/.idu/delivery.json)" };
	}
	if (!deps.isFile(path)) return { ...base, reason: `file not found: ${name}` };
	const token = resolveToken(config, deps);
	if (!token) return { ...base, reason: "no IDUPI token: set IDUPI_TOKEN or delivery.idupi.tokenFile" };

	let res: Response;
	try {
		res = await deps.fetch(`${config.baseUrl}/api/v1/deliveries`, {
			method: "POST",
			headers: { Authorization: `Bearer ${token}`, "Content-Type": "application/json" },
			body: JSON.stringify({ path, name }),
			signal: AbortSignal.timeout(30_000),
		});
	} catch {
		const reason = `IDUPI is not answering at ${config.baseUrl}; the delivery is pending (idu-pi deliver --retry)`;
		if (options.queue !== false) queuePending(deps, path, name, reason);
		return { ...base, status: "pending", reason };
	}
	if (res.status === 401 || res.status === 403) return { ...base, reason: "IDUPI rejected the token (HTTP 401): check IDUPI_TOKEN or the token file" };
	if (res.status === 400) {
		let detail = "invalid file";
		try {
			const body = (await res.json()) as { error?: string; message?: string };
			detail = body.error || body.message || detail;
		} catch {
			// keep the generic detail
		}
		return { ...base, reason: `IDUPI refused the file: ${detail.split(/[\\/]/).pop()}` };
	}
	if (res.status >= 500) {
		const reason = `IDUPI answered HTTP ${res.status}; the delivery is pending (idu-pi deliver --retry)`;
		if (options.queue !== false) queuePending(deps, path, name, reason);
		return { ...base, status: "pending", reason };
	}
	if (res.status !== 201 && res.status !== 200) return { ...base, reason: `IDUPI answered HTTP ${res.status}` };
	let entry: { id?: unknown; name?: unknown; kind?: unknown } = {};
	try {
		entry = (await res.json()) as typeof entry;
	} catch {
		// a 201 without a body is still a delivery
	}
	return {
		...base,
		status: "delivered",
		id: typeof entry.id === "string" || typeof entry.id === "number" ? String(entry.id) : undefined,
		kind: typeof entry.kind === "string" ? entry.kind : undefined,
		name: typeof entry.name === "string" && entry.name ? entry.name : name,
		reason: "delivered to IDUPI Entregas",
	};
}

/** Re-sends every pending delivery; keeps the ones that are still pending. */
export async function retryPendingDeliveries(deps: DeliveryDeps = defaultDeliveryDeps(), options: Pick<DeliverOptions, "configPath"> = {}): Promise<DeliveryResult[]> {
	const pending = readPendingDeliveries(deps.pendingPath);
	const results: DeliveryResult[] = [];
	const still: PendingDelivery[] = [];
	for (const entry of pending) {
		const result = await deliverToIdupi(entry.path, deps, { name: entry.name, force: true, queue: false, configPath: options.configPath });
		results.push(result);
		if (result.status === "pending") still.push(entry);
	}
	writePendingDeliveries(deps.pendingPath, still);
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
