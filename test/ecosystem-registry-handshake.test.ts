import test from "node:test";
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { appendFileSync, existsSync, mkdtempSync, readFileSync, readdirSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import {
	addClaim,
	compactRegistry,
	endSession,
	heartbeatSession,
	loadRegistryState,
	registerSession,
	releaseAllSessionClaims,
	releaseClaim,
} from "../src/ecosystem/registry.js";
import { buildMachineAudit, buildMachineCheck } from "../src/ecosystem/handshake.js";
import { computeRelativeThresholds } from "../src/ecosystem/roles.js";
import { handleStatus } from "../src/mcp-handlers.js";
import type {
	CpuInfo,
	HardwareProfile,
	LiveSnapshot,
	OsAdapter,
	ProcessIdentity,
	VolumeInfo,
} from "../src/ecosystem/types.js";

const GiB = 1024 ** 3;
const REGISTRY_MODULE = new URL("../src/ecosystem/registry.js", import.meta.url).href;

function makeHome(prefix = "idu-ecosystem-s2-"): string {
	return mkdtempSync(join(tmpdir(), prefix));
}

function cleanup(home: string): void {
	try {
		rmSync(home, { recursive: true, force: true });
	} catch {
		/* a leftover temp directory is a nuisance, not a failure */
	}
}

const testCpu: CpuInfo = {
	vendor: "other",
	model: "Test CPU",
	physicalCores: 4,
	logicalCores: 8,
	temperatureC: null,
	temperatureReason: "not probed",
};

function makeVolume(overrides: Partial<VolumeInfo> = {}): VolumeInfo {
	return {
		id: "C:",
		mount: "/",
		label: "Test",
		filesystem: "ext4",
		totalBytes: 100 * GiB,
		freeBytes: 50 * GiB,
		isSystem: true,
		isRemovable: false,
		isNetwork: false,
		mediaType: "ssd",
		mediaTypeReason: null,
		busType: "sata",
		...overrides,
	};
}

function makeLive(overrides: Partial<LiveSnapshot> = {}): LiveSnapshot {
	return {
		schemaVersion: 1,
		capturedAt: new Date().toISOString(),
		bootId: "boot-test",
		memory: {
			totalBytes: 16 * GiB,
			availableBytes: 8 * GiB,
			usedPercent: 50,
		},
		cpuLoadPct: 12,
		gpus: [],
		volumes: [],
		...overrides,
	};
}

function makeProfile(volumes: VolumeInfo[], live: LiveSnapshot): HardwareProfile {
	return {
		schemaVersion: 1,
		capturedAt: live.capturedAt,
		platform: "linux",
		arch: "x64",
		bootId: live.bootId,
		cpu: testCpu,
		memory: live.memory,
		gpus: [],
		volumes,
		volumeRoles: { primaryOs: "C:", fastScratch: "C:", coldVault: "C:" },
		thresholds: computeRelativeThresholds(),
	};
}

function fakeAdapter(parts: {
	live?: LiveSnapshot;
	profile?: HardwareProfile;
	inspect?: (pid: number) => Promise<ProcessIdentity | null>;
}): OsAdapter {
	return {
		platform: "linux",
		async probeStatic() {
			if (!parts.profile) throw new Error("static probe unavailable");
			return {
				bootId: parts.profile.bootId,
				arch: parts.profile.arch,
				cpu: parts.profile.cpu,
				memory: parts.profile.memory,
				gpus: parts.profile.gpus,
				volumes: parts.profile.volumes,
			};
		},
		async probeLive() {
			if (!parts.live) throw new Error("live probe unavailable");
			return parts.live;
		},
		inspectProcess(pid: number) {
			return parts.inspect ? parts.inspect(pid) : Promise.resolve(null);
		},
	};
}

function failingAdapter(): OsAdapter {
	return {
		platform: "linux",
		async probeStatic() {
			throw new Error("static probe failed");
		},
		async probeLive() {
			throw new Error("live probe failed");
		},
		async inspectProcess() {
			throw new Error("process probe failed");
		},
	};
}

function spawnAppender(home: string, worker: number, count: number): Promise<void> {
	const code = `
import { addClaim, registerSession } from ${JSON.stringify(REGISTRY_MODULE)};
const worker = ${worker};
for (let i = 0; i < ${count}; i++) {
	const sessionId = "concurrent-" + worker + "-" + i;
	registerSession({
		sessionId,
		harness: "test",
		projectPath: "/workspace/project-" + worker,
	});
	addClaim({
		sessionId,
		kind: "artifact",
		purpose: "concurrent claim " + i,
		path: "/tmp/artifact-" + worker + "-" + i,
	});
}
`;
	return new Promise((resolve, reject) => {
		const child = spawn(process.execPath, ["--input-type=module", "-e", code], {
			env: { ...process.env, IDU_HOME: home },
			stdio: ["ignore", "ignore", "pipe"],
		});
		let stderr = "";
		child.stderr?.on("data", (chunk) => {
			stderr += String(chunk);
		});
		child.on("error", reject);
		child.on("close", (code) => {
			if (code === 0) resolve();
			else reject(new Error(`appender ${worker} exited with ${code}: ${stderr}`));
		});
	});
}

// --- Append-only registry ---

test("registry roundtrip registers, heartbeats, ends, claims and releases", () => {
	const home = makeHome();
	try {
		const startedAt = "2026-01-01T00:00:00.000Z";
		const registered = registerSession(
			{
				sessionId: "sess-a",
				harness: "opencode",
				model: "test-model",
				projectPath: "/work/a",
				parentSessionId: "parent-1",
				osUser: "tester",
				ttlMs: 60_000,
			},
			{ iduHome: home, now: () => Date.parse(startedAt) },
		);
		assert.equal(registered.startedAt, startedAt);
		assert.equal(registered.sessionId, "sess-a");

		const heartbeat = heartbeatSession("sess-a", {
			iduHome: home,
			now: () => Date.parse("2026-01-01T00:00:30.000Z"),
		});
		assert.equal(heartbeat?.lastHeartbeatAt, "2026-01-01T00:00:30.000Z");

		const claim = addClaim(
			{
				sessionId: "sess-a",
				kind: "process",
				purpose: "idu-worker:test",
				ttlMs: 60_000,
			},
			{ iduHome: home, now: () => Date.parse("2026-01-01T00:00:31.000Z") },
		);
		assert.equal(claim.sessionId, "sess-a");
		assert.equal(claim.kind, "process");

		const state = loadRegistryState({ iduHome: home });
		assert.equal(state.sessions.size, 1);
		assert.equal(state.claims.size, 1);

		const released = releaseClaim(claim.claimId, "sess-a", {
			iduHome: home,
			now: () => Date.parse("2026-01-01T00:00:40.000Z"),
		});
		assert.equal(released.ok, true);

		const ended = endSession("sess-a", {
			iduHome: home,
			now: () => Date.parse("2026-01-01T00:01:00.000Z"),
		});
		assert.equal(ended?.endedAt, "2026-01-01T00:01:00.000Z");

		const finalState = loadRegistryState({ iduHome: home });
		assert.equal(finalState.sessions.get("sess-a")?.endedAt, "2026-01-01T00:01:00.000Z");
		assert.equal(finalState.claims.get(claim.claimId)?.releasedAt, "2026-01-01T00:00:40.000Z");
	} finally {
		cleanup(home);
	}
});

test("concurrent multi-process appends never lose a session or claim", async () => {
	const home = makeHome();
	try {
		const workers = 4;
		const perWorker = 8;
		await Promise.all(
			Array.from({ length: workers }, (_, index) => spawnAppender(home, index, perWorker)),
		);

		const state = loadRegistryState({ iduHome: home });
		assert.equal(state.sessions.size, workers * perWorker);
		assert.equal(state.claims.size, workers * perWorker);

		const rawSessions = readFileSync(join(home, "ecosystem", "sessions.jsonl"), "utf8");
		const rawClaims = readFileSync(join(home, "ecosystem", "claims.jsonl"), "utf8");
		assert.equal(
			rawSessions.split("\n").filter((line) => line.trim().length > 0).length,
			workers * perWorker,
		);
		assert.equal(
			rawClaims.split("\n").filter((line) => line.trim().length > 0).length,
			workers * perWorker,
		);
	} finally {
		cleanup(home);
	}
});

test("a torn trailing JSONL line costs at most one entry", () => {
	const home = makeHome();
	try {
		for (let i = 0; i < 3; i++) {
			registerSession(
				{ sessionId: `torn-${i}`, harness: "test", projectPath: "/work/torn" },
				{ iduHome: home },
			);
			addClaim(
				{ sessionId: `torn-${i}`, kind: "artifact", purpose: "torn claim" },
				{ iduHome: home },
			);
		}

		appendFileSync(join(home, "ecosystem", "sessions.jsonl"), '{"sessionId":"torn-extra"', "utf8");
		appendFileSync(join(home, "ecosystem", "claims.jsonl"), '{"claimId":"torn-extra"', "utf8");

		const state = loadRegistryState({ iduHome: home });
		assert.equal(state.sessions.size, 3);
		assert.equal(state.claims.size, 3);
	} finally {
		cleanup(home);
	}
});

test("a session cannot release another session's claim", () => {
	const home = makeHome();
	try {
		registerSession(
			{ sessionId: "owner", harness: "test", projectPath: "/work/owner" },
			{ iduHome: home },
		);
		registerSession(
			{ sessionId: "intruder", harness: "test", projectPath: "/work/intruder" },
			{ iduHome: home },
		);
		const claim = addClaim(
			{ sessionId: "owner", kind: "port", purpose: "owned port", port: 4321 },
			{ iduHome: home },
		);

		const denied = releaseClaim(claim.claimId, "intruder", { iduHome: home });
		assert.deepEqual(denied, { ok: false, reason: "not_owner" });
		assert.equal(loadRegistryState({ iduHome: home }).claims.get(claim.claimId)?.releasedAt, undefined);

		const allowed = releaseClaim(claim.claimId, "owner", { iduHome: home });
		assert.equal(allowed.ok, true);

		const unknown = releaseClaim("does-not-exist", "owner", { iduHome: home });
		assert.deepEqual(unknown, { ok: false, reason: "not_found" });
	} finally {
		cleanup(home);
	}
});

test("atomic compaction drops expired entries but preserves active sessions and unreleased claims", () => {
	const home = makeHome();
	try {
		const oldMs = Date.parse("2026-01-01T00:00:00.000Z");
		const nowMs = Date.parse("2026-02-01T00:00:00.000Z");
		const retentionMs = 7 * 24 * 60 * 60 * 1000;

		registerSession(
			{ sessionId: "ended-old", harness: "test", projectPath: "/work/old" },
			{ iduHome: home, now: () => oldMs },
		);
		endSession("ended-old", { iduHome: home, now: () => oldMs + 60_000 });

		const releasedOld = addClaim(
			{ sessionId: "ended-old", kind: "artifact", purpose: "old artifact" },
			{ iduHome: home, now: () => oldMs },
		);
		releaseClaim(releasedOld.claimId, "ended-old", {
			iduHome: home,
			now: () => oldMs + 120_000,
		});

		registerSession(
			{ sessionId: "active", harness: "test", projectPath: "/work/active" },
			{ iduHome: home, now: () => oldMs },
		);
		heartbeatSession("active", { iduHome: home, now: () => nowMs });

		const activeClaim = addClaim(
			{ sessionId: "active", kind: "process", purpose: "active process" },
			{ iduHome: home, now: () => oldMs },
		);

		const result = compactRegistry({ iduHome: home, now: () => nowMs, retentionMs });
		assert.equal(result.compacted, true);
		assert.equal(result.droppedSessions, 1);
		assert.equal(result.droppedClaims, 1);

		const state = loadRegistryState({ iduHome: home });
		assert.deepEqual([...state.sessions.keys()], ["active"]);
		assert.deepEqual([...state.claims.keys()], [activeClaim.claimId]);
		assert.equal(existsSync(join(home, "ecosystem", "compact.lock")), false);

		const leftovers = readdirSync(join(home, "ecosystem")).filter((name) => name.endsWith(".tmp"));
		assert.deepEqual(leftovers, []);
	} finally {
		cleanup(home);
	}
});

// --- Machine handshake ---

test("buildMachineCheck auto-registers, reports other active sessions across projects, and warns on disk alerts", async () => {
	const home = makeHome();
	try {
		const nowMs = Date.parse("2026-03-01T12:00:00.000Z");
		const live = makeLive({
			capturedAt: new Date(nowMs).toISOString(),
			memory: { totalBytes: 16 * GiB, availableBytes: 2 * GiB, usedPercent: 87.5 },
		});
		const volume = makeVolume({ id: "C:", mount: "C:\\", totalBytes: 100 * GiB, freeBytes: 5 * GiB });
		const profile = makeProfile([volume], live);
		const adapter = fakeAdapter({ live, profile });

		registerSession(
			{ sessionId: "other-live", harness: "opencode", projectPath: "/work/other-project" },
			{ iduHome: home, now: () => nowMs },
		);
		registerSession(
			{ sessionId: "other-ended", harness: "codex", projectPath: "/work/ended-project" },
			{ iduHome: home, now: () => nowMs },
		);
		endSession("other-ended", { iduHome: home, now: () => nowMs });

		const check = await buildMachineCheck({
			sessionId: "self-mcp",
			harness: "mcp",
			projectPath: "/work/self-project",
			iduHome: home,
			adapter,
			now: () => nowMs,
		});

		assert.equal(check.activeOtherSessions, 1);
		assert.deepEqual(check.activeOtherSessionIds, ["other-live"]);
		assert.equal(check.unreleasedClaimsCount, 0);
		assert.equal(check.ramUsedPct, 87.5);
		assert.equal(check.ramFreePct, 12.5);
		assert.equal(check.diskAlerts.length, 1);
		assert.equal(check.diskAlerts[0]?.volumeId, "C:");
		assert.ok(check.warnings.some((warning) => warning.toLowerCase().includes("disk")));
		assert.equal(check.health, "warn");
		assert.equal(check.capturedAt, new Date(nowMs).toISOString());

		const state = loadRegistryState({ iduHome: home });
		assert.ok(state.sessions.has("self-mcp"));
		assert.equal(state.sessions.get("self-mcp")?.projectPath, "/work/self-project");
	} finally {
		cleanup(home);
	}
});

test("buildMachineCheck degrades gracefully when the hardware adapter fails", async () => {
	const home = makeHome();
	try {
		const check = await buildMachineCheck({
			sessionId: "self-degraded",
			harness: "mcp",
			projectPath: "/work/degraded",
			iduHome: home,
			adapter: failingAdapter(),
			probe: "auto",
		});

		assert.equal(check.health, "warn");
		assert.equal(check.ramUsedPct, 0);
		assert.equal(check.ramFreePct, 100);
		assert.ok(check.warnings.length > 0);
		assert.ok(check.warnings.some((warning) => warning.toLowerCase().includes("probe")));
	} finally {
		cleanup(home);
	}
});

test("buildMachineAudit releases claims and reports clean versus zombie processes", async () => {
	const cleanHome = makeHome();
	const zombieHome = makeHome();
	try {
		const nowMs = Date.parse("2026-04-01T00:00:00.000Z");
		const live = makeLive({
			capturedAt: new Date(nowMs).toISOString(),
			memory: { totalBytes: 16 * GiB, availableBytes: 8 * GiB, usedPercent: 50 },
		});
		const profile = makeProfile([makeVolume()], live);

		registerSession(
			{ sessionId: "audit-clean", harness: "test", projectPath: "/work/clean" },
			{ iduHome: cleanHome, now: () => nowMs },
		);
		const deadIdentity: ProcessIdentity = {
			bootId: "boot-test",
			pid: 987_654,
			startTime: "2026-04-01T00:00:00.000Z",
			exePath: "/usr/bin/node",
		};
		addClaim(
			{
				sessionId: "audit-clean",
				kind: "process",
				purpose: "dead process",
				identity: deadIdentity,
			},
			{ iduHome: cleanHome, now: () => nowMs },
		);
		addClaim(
			{ sessionId: "audit-clean", kind: "artifact", purpose: "temporary render", path: "/tmp/a" },
			{ iduHome: cleanHome, now: () => nowMs },
		);

		const cleanAudit = await buildMachineAudit({
			sessionId: "audit-clean",
			iduHome: cleanHome,
			adapter: fakeAdapter({ live, profile, inspect: async () => null }),
			now: () => nowMs,
		});
		assert.equal(cleanAudit.releasedClaimsCount, 2);
		assert.equal(cleanAudit.zombieProcessesCount, 0);
		assert.equal(cleanAudit.clean, true);
		assert.equal(cleanAudit.ramUsedPct, 50);

		registerSession(
			{ sessionId: "audit-zombie", harness: "test", projectPath: "/work/zombie" },
			{ iduHome: zombieHome, now: () => nowMs },
		);
		const liveIdentity: ProcessIdentity = {
			bootId: "boot-test",
			pid: process.pid,
			startTime: "2026-04-01T00:00:00.000Z",
			exePath: process.execPath,
		};
		const zombieClaim = addClaim(
			{
				sessionId: "audit-zombie",
				kind: "process",
				purpose: "worker still alive",
				identity: liveIdentity,
			},
			{ iduHome: zombieHome, now: () => nowMs },
		);

		const zombieAudit = await buildMachineAudit({
			sessionId: "audit-zombie",
			iduHome: zombieHome,
			adapter: fakeAdapter({ live, profile, inspect: async () => liveIdentity }),
			now: () => nowMs,
		});
		assert.equal(zombieAudit.releasedClaimsCount, 1);
		assert.equal(zombieAudit.zombieProcessesCount, 1);
		assert.equal(zombieAudit.clean, false);
		assert.ok(zombieAudit.warnings.some((warning) => warning.toLowerCase().includes("zombie")));
		assert.equal(
			loadRegistryState({ iduHome: zombieHome }).claims.get(zombieClaim.claimId)?.releasedAt !== undefined,
			true,
		);
	} finally {
		cleanup(cleanHome);
		cleanup(zombieHome);
	}
});

test("handleStatus attaches a cheap machineCheck and honors IDU_SKIP_MACHINE_HANDSHAKE", async () => {
	const home = makeHome();
	const previousHome = process.env.IDU_HOME;
	const previousSkip = process.env.IDU_SKIP_MACHINE_HANDSHAKE;
	try {
		process.env.IDU_HOME = home;
		delete process.env.IDU_SKIP_MACHINE_HANDSHAKE;

		const attached = (await handleStatus({ project_path: process.cwd() })) as {
			content: Array<{ text: string }>;
		};
		const attachedPayload = JSON.parse(attached.content[0]!.text) as {
			machineCheck?: { capturedAt?: string; health?: string };
		};
		assert.ok(attachedPayload.machineCheck);
		assert.equal(typeof attachedPayload.machineCheck?.capturedAt, "string");

		process.env.IDU_SKIP_MACHINE_HANDSHAKE = "1";
		const skipped = (await handleStatus({ project_path: process.cwd() })) as {
			content: Array<{ text: string }>;
		};
		const skippedPayload = JSON.parse(skipped.content[0]!.text) as { machineCheck?: unknown };
		assert.equal(skippedPayload.machineCheck, undefined);
	} finally {
		if (previousHome === undefined) delete process.env.IDU_HOME;
		else process.env.IDU_HOME = previousHome;
		if (previousSkip === undefined) delete process.env.IDU_SKIP_MACHINE_HANDSHAKE;
		else process.env.IDU_SKIP_MACHINE_HANDSHAKE = previousSkip;
		cleanup(home);
	}
});
