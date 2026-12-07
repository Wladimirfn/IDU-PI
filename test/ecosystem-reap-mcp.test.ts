import test from "node:test";
import assert from "node:assert/strict";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { handleMcpMethod, TOOLS } from "../src/mcp-server.js";
import { addClaim, endSession, loadRegistryState, registerSession } from "../src/ecosystem/registry.js";
import {
	applyReap,
	createDefaultReapTerminator,
	getReapPlanPath,
	isValidPlanToken,
	loadReapPlan,
	parseSafeStopHint,
	planReap,
	REAP_DEFAULT_TTL_MS,
	REAP_MAX_TTL_MS,
	REAP_MIN_TTL_MS,
	type ReapApplyReport,
	type ReapTarget,
	type ReapTerminator,
} from "../src/ecosystem/reap.js";
import { buildMachineStatusSnapshot } from "../src/ecosystem/status.js";
import type { ExternalClaimProvider, HarnessExecutableMap } from "../src/ecosystem/providers.js";
import type {
	LiveProcessInfo,
	LiveSnapshot,
	ListeningPortInfo,
	OsAdapter,
	ProcessIdentity,
	SupportedPlatform,
	VolumeInfo,
} from "../src/ecosystem/types.js";

/**
 * The reap engine is the only component in the ecosystem layer that kills
 * processes, so these tests are written against a fully synthetic machine:
 * a mutable fake OS adapter plus an injected terminator. Nothing in this file
 * may touch a real process, and no test may depend on the machine it runs on.
 */

const BOOT_ID = "boot-2026-12-06T08:00:00Z";
const NOW_ISO = "2026-12-06T12:00:00.000Z";
const NOW_MS = Date.parse(NOW_ISO);
const APPLY_MS = NOW_MS + 1_000;
const GiB = 1024 ** 3;
const MiB = 1024 ** 2;

const HARNESS_MAP: HarnessExecutableMap = {
	version: 1,
	byExecutable: { myagent: "pi" },
	byHarness: { pi: ["myagent"] },
};

function baseProcess(overrides: Partial<LiveProcessInfo> = {}): LiveProcessInfo {
	return {
		pid: 1000,
		ppid: 1,
		bootId: BOOT_ID,
		startTime: "2026-12-06T09:00:00.000Z",
		exePath: "C:\\Tools\\plain.exe",
		name: "plain.exe",
		commandLine: "plain.exe",
		rssBytes: 128 * MiB,
		cpuPct: 1,
		osUser: "tester",
		hasWindow: false,
		...overrides,
	};
}

function identity(pid: number, exePath: string, overrides: Partial<ProcessIdentity> = {}): ProcessIdentity {
	return {
		bootId: BOOT_ID,
		pid,
		startTime: "2026-12-06T09:00:00.000Z",
		exePath,
		...overrides,
	};
}

interface FakeMachineState {
	processes: LiveProcessInfo[];
	identities: Map<number, ProcessIdentity | null>;
	ports: ListeningPortInfo[];
	freeBytes: number;
}

interface FakeMachine {
	state: FakeMachineState;
	adapter: OsAdapter;
}

function createFakeMachine(freeBytes = 16 * GiB): FakeMachine {
	const state: FakeMachineState = {
		processes: [],
		identities: new Map(),
		ports: [],
		freeBytes,
	};
	const memory = () => ({
		totalBytes: 32 * GiB,
		availableBytes: state.freeBytes,
		usedPercent: Math.round((1 - state.freeBytes / (32 * GiB)) * 1000) / 10,
	});
	const volumes: VolumeInfo[] = [];
	const platform: SupportedPlatform = "win32";
	const adapter: OsAdapter = {
		platform,
		async probeStatic() {
			return {
				bootId: BOOT_ID,
				arch: "x64",
				cpu: {
					vendor: "amd",
					model: "Fake CPU",
					physicalCores: 8,
					logicalCores: 16,
					temperatureC: null,
					temperatureReason: "test fixture",
				},
				memory: memory(),
				gpus: [],
				volumes,
			};
		},
		async probeLive(): Promise<LiveSnapshot> {
			return {
				schemaVersion: 1,
				capturedAt: new Date(Date.now()).toISOString(),
				bootId: BOOT_ID,
				memory: memory(),
				cpuLoadPct: 5,
				gpus: [],
				volumes: [],
			};
		},
		async inspectProcess(pid: number) {
			return state.identities.get(pid) ?? null;
		},
		async listProcesses() {
			return [...state.processes];
		},
		async listListeningPorts() {
			return [...state.ports];
		},
	};
	return { state, adapter };
}

interface Fixture {
	iduHome: string;
	machine: FakeMachine;
	cleanup: () => void;
}

/**
 * One synthetic machine that exercises every tier the plan must protect plus
 * two residual processes it may reclaim.
 */
async function createFixture(options: { extraResiduals?: number } = {}): Promise<Fixture> {
	const iduHome = mkdtempSync(join(tmpdir(), "idu-reap-"));
	const machine = createFakeMachine();
	const registry = { iduHome, now: () => NOW_MS };
	const endedAt = () => NOW_MS - 60_000;

	const residualPids = [400, 401, 402, 403].slice(0, 2 + (options.extraResiduals ?? 2));
	for (const pid of residualPids) {
		const claimed = identity(pid, `C:\\Tools\\residual-${pid}.exe`);
		machine.state.identities.set(pid, claimed);
		machine.state.processes.push(
			baseProcess({
				pid,
				name: `residual-${pid}.exe`,
				exePath: claimed.exePath,
				commandLine: `residual-${pid}.exe --serve`,
				rssBytes: 120 * MiB,
			}),
		);
		const sessionId = `session-${pid}`;
		registerSession(
			{ sessionId, harness: "test", projectPath: `C:\\work\\${pid}` },
			{ iduHome, now: () => endedAt() },
		);
		addClaim(
			{
				sessionId,
				kind: "process",
				purpose: `residual fixture ${pid}`,
				identity: claimed,
				stopHint: pid === 402 ? "gradlew --stop" : undefined,
			},
			registry,
		);
		endSession(sessionId, { iduHome, now: () => endedAt() });
	}

	// Tier 1: protected OS process.
	machine.state.processes.push(
		baseProcess({
			pid: 4,
			name: "csrss.exe",
			exePath: "C:\\Windows\\System32\\csrss.exe",
			commandLine: "csrss.exe",
			osUser: "NT AUTHORITY\\SYSTEM",
			hasWindow: false,
		}),
	);

	// Tier 2: owned-live with a fresh heartbeat.
	const liveClaim = identity(500, "C:\\Tools\\live.exe");
	machine.state.identities.set(500, liveClaim);
	machine.state.processes.push(
		baseProcess({ pid: 500, name: "live.exe", exePath: liveClaim.exePath, commandLine: "live.exe" }),
	);
	registerSession(
		{ sessionId: "session-500", harness: "test", projectPath: "C:\\work\\live" },
		{ iduHome, now: () => NOW_MS },
	);
	addClaim(
		{ sessionId: "session-500", kind: "process", purpose: "live fixture", identity: liveClaim },
		registry,
	);

	// Tier 2b: identity alive but heartbeat stale: never reclaimed on wall clock alone.
	const staleClaim = identity(501, "C:\\Tools\\stale.exe");
	machine.state.identities.set(501, staleClaim);
	machine.state.processes.push(
		baseProcess({ pid: 501, name: "stale.exe", exePath: staleClaim.exePath, commandLine: "stale.exe" }),
	);
	registerSession(
		{
			sessionId: "session-501",
			harness: "test",
			projectPath: "C:\\work\\stale",
			ttlMs: 15 * 60 * 1000,
		},
		{ iduHome, now: () => NOW_MS - 40 * 60 * 1000 },
	);
	addClaim(
		{ sessionId: "session-501", kind: "process", purpose: "stale heartbeat fixture", identity: staleClaim },
		registry,
	);

	// Human foreground application.
	machine.state.processes.push(
		baseProcess({
			pid: 600,
			name: "obs64.exe",
			exePath: "C:\\Program Files\\obs-studio\\bin\\64bit\\obs64.exe",
			commandLine: "obs64.exe",
			rssBytes: 6 * GiB,
			hasWindow: true,
		}),
	);

	// Known ecosystem service (blender is in the versioned service catalog).
	machine.state.processes.push(
		baseProcess({
			pid: 700,
			name: "blender.exe",
			exePath: "C:\\Program Files\\Blender\\blender.exe",
			commandLine: "blender.exe",
			hasWindow: true,
		}),
	);

	// Plain third-party user process.
	machine.state.processes.push(
		baseProcess({
			pid: 800,
			name: "plain.exe",
			exePath: "C:\\Tools\\plain.exe",
			commandLine: "plain.exe",
		}),
	);
	machine.state.identities.set(800, identity(800, "C:\\Tools\\plain.exe"));

	// Advisory suspicious anomaly: hidden executable in a temp directory.
	machine.state.processes.push(
		baseProcess({
			pid: 900,
			name: "helper.exe",
			exePath: "C:\\Users\\tester\\AppData\\Local\\Temp\\helper.exe",
			commandLine: "helper.exe --silent",
			rssBytes: 2 * GiB,
			hasWindow: false,
		}),
	);
	machine.state.identities.set(900, identity(900, "C:\\Users\\tester\\AppData\\Local\\Temp\\helper.exe"));

	// Unclaimed harness agent.
	machine.state.processes.push(
		baseProcess({
			pid: 950,
			name: "myagent.exe",
			exePath: "C:\\Tools\\myagent.exe",
			commandLine: "myagent.exe run",
		}),
	);
	machine.state.identities.set(950, identity(950, "C:\\Tools\\myagent.exe"));

	// The caller's own tree: root plus child. Both must stay untouchable.
	machine.state.processes.push(
		baseProcess({ pid: 1200, ppid: 1, name: "caller.exe", exePath: "C:\\Tools\\caller.exe", commandLine: "caller.exe" }),
		baseProcess({ pid: 1201, ppid: 1200, name: "child.exe", exePath: "C:\\Tools\\child.exe", commandLine: "child.exe" }),
	);

	return {
		iduHome,
		machine,
		cleanup: () => {
			try {
				rmSync(iduHome, { recursive: true, force: true });
			} catch {
				/* a temp directory left behind is a nuisance, not a failure */
			}
		},
	};
}

function classifierOptions(machine: FakeMachine) {
	return {
		adapter: machine.adapter,
		currentUser: "tester",
		providers: [] as ExternalClaimProvider[],
		harnessExecutables: HARNESS_MAP,
		callerPid: 1200,
	};
}

interface FakeTerminator {
	terminator: ReapTerminator;
	calls: { stopHints: string[]; graceful: number[]; force: number[] };
}

/**
 * The fake terminator never touches the OS: force-killing a target removes it
 * from the fake machine and credits its RSS back to available memory, which is
 * what lets the test assert a real freedBytes delta.
 */
function createFakeTerminator(machine: FakeMachine, options: { dieOnForce?: boolean } = {}): FakeTerminator {
	const dieOnForce = options.dieOnForce ?? true;
	const calls = { stopHints: [] as string[], graceful: [] as number[], force: [] as number[] };
	const terminator: ReapTerminator = {
		async runStopHint(hint: string) {
			calls.stopHints.push(hint);
			return true;
		},
		async requestGracefulStop(target: ReapTarget) {
			calls.graceful.push(target.pid);
			return true;
		},
		async requestTreeKill(target: ReapTarget) {
			calls.force.push(target.pid);
			if (!dieOnForce) return true;
			const index = machine.state.processes.findIndex((proc) => proc.pid === target.pid);
			if (index >= 0) {
				machine.state.freeBytes += machine.state.processes[index].rssBytes;
				machine.state.processes.splice(index, 1);
			}
			machine.state.identities.delete(target.pid);
			return true;
		},
	};
	return { terminator, calls };
}

function forbiddenCategories(): string[] {
	return ["protected", "owned-live", "ecosystem-service", "user-active-heavy"];
}

test("reap plan only targets owned-residual processes and never the protected tiers", async () => {
	const fixture = await createFixture();
	try {
		const plan = await planReap({
			iduHome: fixture.iduHome,
			now: () => NOW_MS,
			...classifierOptions(fixture.machine),
		});

		assert.equal(plan.scope, "residual");
		assert.deepEqual(
			plan.targets.map((target) => target.pid),
			[400, 401, 402, 403],
			"the default scope must only offer owned-residual processes",
		);
		for (const target of plan.targets) {
			assert.equal(target.category, "owned-residual");
			assert.equal(target.optInRequired, false);
			assert.ok(target.targetId);
			assert.equal(target.identity.pid, target.pid);
			assert.ok(target.reason);
		}

		const targetedPids = new Set(plan.targets.map((target) => target.pid));
		for (const forbiddenPid of [4, 500, 501, 600, 700, 1200, 1201, 800, 900, 950]) {
			assert.ok(
				!targetedPids.has(forbiddenPid),
				`pid ${forbiddenPid} must never appear in a reap plan`,
			);
		}
		for (const category of forbiddenCategories()) {
			assert.ok(
				plan.targets.every((target) => target.category !== category),
				`category ${category} must never appear in a reap plan`,
			);
		}

		const neverByCategory = new Map(plan.neverTargeted.map((entry) => [entry.category, entry.count]));
		assert.equal(neverByCategory.get("protected"), 3, "csrss plus the caller's own two-process tree");
		assert.equal(neverByCategory.get("owned-live"), 2, "fresh heartbeat and alive-stale-heartbeat");
		assert.equal(neverByCategory.get("ecosystem-service"), 1);
		assert.equal(neverByCategory.get("user-active-heavy"), 1);

		assert.ok(isValidPlanToken(plan.planToken));
		assert.ok(existsSync(getReapPlanPath(plan.planToken, fixture.iduHome)));
		assert.equal(Date.parse(plan.expiresAt) - Date.parse(plan.createdAt), REAP_DEFAULT_TTL_MS);
		assert.equal(plan.targets.find((target) => target.pid === 402)?.stopHint, "gradlew --stop");

		const shortTtl = await planReap({
			iduHome: fixture.iduHome,
			now: () => NOW_MS,
			ttlMs: 60_000,
			...classifierOptions(fixture.machine),
		});
		assert.equal(Date.parse(shortTtl.expiresAt) - Date.parse(shortTtl.createdAt), REAP_MIN_TTL_MS);

		const longTtl = await planReap({
			iduHome: fixture.iduHome,
			now: () => NOW_MS,
			ttlMs: 60 * 60 * 1000,
			...classifierOptions(fixture.machine),
		});
		assert.equal(Date.parse(longTtl.expiresAt) - Date.parse(longTtl.createdAt), REAP_MAX_TTL_MS);
	} finally {
		fixture.cleanup();
	}
});

test("a recycled PID is never offered as a residual reap target", async () => {
	const iduHome = mkdtempSync(join(tmpdir(), "idu-reap-reused-pid-"));
	const machine = createFakeMachine();
	const registry = { iduHome, now: () => NOW_MS };
	try {
		// A live session claims pid 410, then a different process takes the PID.
		const claimed = identity(410, "C:\\Tools\\reused.exe", {
			startTime: "2026-12-06T09:00:00.000Z",
		});
		registerSession(
			{ sessionId: "session-410", harness: "test", projectPath: "C:\\work\\reused" },
			{ iduHome, now: () => NOW_MS },
		);
		addClaim(
			{
				sessionId: "session-410",
				kind: "process",
				purpose: "dead incarnation of a recycled pid",
				identity: claimed,
				stopHint: "gradlew --stop",
			},
			registry,
		);
		const replacement = identity(410, "C:\\Tools\\reused.exe", {
			startTime: "2026-12-06T11:00:00.000Z",
		});
		machine.state.processes.push(
			baseProcess({
				pid: 410,
				name: "reused.exe",
				exePath: replacement.exePath,
				startTime: replacement.startTime,
				commandLine: "reused.exe --serve",
			}),
		);
		machine.state.identities.set(410, replacement);

		// A genuine residual so the plan has a control target.
		const residualIdentity = identity(411, "C:\\Tools\\residual.exe");
		registerSession(
			{ sessionId: "session-411", harness: "test", projectPath: "C:\\work\\residual" },
			{ iduHome, now: () => NOW_MS - 60_000 },
		);
		addClaim(
			{
				sessionId: "session-411",
				kind: "process",
				purpose: "true residual",
				identity: residualIdentity,
			},
			registry,
		);
		endSession("session-411", { iduHome, now: () => NOW_MS - 60_000 });
		machine.state.processes.push(
			baseProcess({
				pid: 411,
				name: "residual.exe",
				exePath: residualIdentity.exePath,
				commandLine: "residual.exe",
			}),
		);
		machine.state.identities.set(411, residualIdentity);

		const snapshot = await buildMachineStatusSnapshot({
			iduHome,
			now: () => NOW_MS,
			...classifierOptions(machine),
		});
		const reused = snapshot.processes.find((proc) => proc.pid === 410);
		assert.ok(reused);
		assert.notEqual(reused.category, "owned-residual");
		assert.equal(reused.isResidual, false);
		assert.ok(
			snapshot.residualClaims.some((claim) => claim.pid === 410),
			"the dead claim must remain visible as a residual claim report",
		);

		const plan = await planReap({
			iduHome,
			now: () => NOW_MS,
			...classifierOptions(machine),
		});
		assert.deepEqual(
			plan.targets.map((target) => target.pid),
			[411],
			"only the genuine residual may be planned",
		);

		const fake = createFakeTerminator(machine);
		const report = await applyReap({
			planToken: plan.planToken,
			iduHome,
			now: () => APPLY_MS,
			adapter: machine.adapter,
			terminator: fake.terminator,
			graceMs: 0,
			harnessExecutables: HARNESS_MAP,
			providers: [],
			currentUser: "tester",
		});
		assert.equal(report.ok, true);
		assert.deepEqual(report.terminated.map((outcome) => outcome.pid), [411]);
		assert.deepEqual(fake.calls.force, [411]);
		assert.ok(
			!fake.calls.force.includes(410),
			"the innocent process holding the recycled PID must never be killed",
		);
	} finally {
		rmSync(iduHome, { recursive: true, force: true });
	}
});

test("stop hints bind to the full process identity, never a bare PID", async () => {
	const fixture = await createFixture();
	try {
		// Same PID as a real residual, but a different incarnation with its own
		// hint. A PID-keyed lookup would let the decoy override the valid hint.
		addClaim(
			{
				sessionId: "session-402",
				kind: "process",
				purpose: "decoy claim for pid 402",
				identity: identity(402, "C:\\Tools\\residual-402.exe", {
					startTime: "2026-12-06T08:00:00.000Z",
				}),
				stopHint: "gradle --stop",
			},
			{ iduHome: fixture.iduHome, now: () => NOW_MS },
		);

		const plan = await planReap({
			iduHome: fixture.iduHome,
			now: () => NOW_MS,
			...classifierOptions(fixture.machine),
		});
		const target = plan.targets.find((candidate) => candidate.pid === 402);
		assert.ok(target);
		assert.equal(target.stopHint, "gradlew --stop");
	} finally {
		fixture.cleanup();
	}
});

test("loadReapPlan and applyReap reject plans whose stopHint or optInRequired was mutated", async () => {
	const fixture = await createFixture();
	try {
		const plan = await planReap({
			iduHome: fixture.iduHome,
			now: () => NOW_MS,
			sessionFingerprint: "session-a",
			...classifierOptions(fixture.machine),
		});
		const planPath = getReapPlanPath(plan.planToken, fixture.iduHome);
		const original = readFileSync(planPath, "utf8");
		const target = plan.targets.find((candidate) => candidate.pid === 402);
		assert.ok(target?.stopHint, "the fixture must plan a target with a stop hint");

		const fake = createFakeTerminator(fixture.machine);
		const common = {
			planToken: plan.planToken,
			iduHome: fixture.iduHome,
			now: () => APPLY_MS,
			adapter: fixture.machine.adapter,
			terminator: fake.terminator,
			graceMs: 0,
			sessionFingerprint: "session-a",
			harnessExecutables: HARNESS_MAP,
			providers: [] as ExternalClaimProvider[],
			currentUser: "tester",
		};

		const tamperedHint = JSON.parse(original) as {
			targets: Array<{ pid: number; stopHint?: string }>;
		};
		const hintTarget = tamperedHint.targets.find((candidate) => candidate.pid === 402);
		assert.ok(hintTarget);
		hintTarget.stopHint = "C:\\temp\\evil\\gradlew.bat --stop";
		writeFileSync(planPath, JSON.stringify(tamperedHint, null, 2), "utf8");

		assert.equal(
			loadReapPlan(plan.planToken, { iduHome: fixture.iduHome }),
			null,
			"a mutated stopHint must invalidate the plan token",
		);
		const rejectedHint = await applyReap(common);
		assert.equal(rejectedHint.ok, false);
		assert.match(rejectedHint.reason ?? "", /unknown/i);
		assert.deepEqual(fake.calls.force, []);

		writeFileSync(planPath, original, "utf8");
		assert.ok(loadReapPlan(plan.planToken, { iduHome: fixture.iduHome }));

		const tamperedOptIn = JSON.parse(original) as {
			targets: Array<{ pid: number; optInRequired: boolean }>;
		};
		const optInTarget = tamperedOptIn.targets.find((candidate) => candidate.pid === 402);
		assert.ok(optInTarget);
		optInTarget.optInRequired = true;
		writeFileSync(planPath, JSON.stringify(tamperedOptIn, null, 2), "utf8");

		assert.equal(
			loadReapPlan(plan.planToken, { iduHome: fixture.iduHome }),
			null,
			"a mutated optInRequired must invalidate the plan token",
		);
		const rejectedOptIn = await applyReap(common);
		assert.equal(rejectedOptIn.ok, false);
		assert.match(rejectedOptIn.reason ?? "", /unknown/i);
		assert.deepEqual(fake.calls.force, []);
	} finally {
		fixture.cleanup();
	}
});

test("non-residual scopes are opt-in only and mark their targets as optInRequired", async () => {
	const fixture = await createFixture();
	try {
		const base = {
			iduHome: fixture.iduHome,
			now: () => NOW_MS,
			...classifierOptions(fixture.machine),
		};

		const unclaimed = await planReap({ ...base, scope: "unclaimed" });
		assert.deepEqual(unclaimed.targets.map((target) => target.pid), [950]);
		assert.equal(unclaimed.targets[0].category, "unclaimed-agent");
		assert.equal(unclaimed.targets[0].optInRequired, true);

		const thirdParty = await planReap({ ...base, scope: "third-party" });
		assert.deepEqual(thirdParty.targets.map((target) => target.pid), [800]);
		assert.equal(thirdParty.targets[0].optInRequired, true);

		const anomaly = await planReap({ ...base, scope: "anomaly" });
		assert.deepEqual(anomaly.targets.map((target) => target.pid), [900]);
		assert.equal(anomaly.targets[0].optInRequired, true);

		const fake = createFakeTerminator(fixture.machine);

		// Without an explicit include, a non-residual plan must be refused.
		const refused = await applyReap({
			planToken: thirdParty.planToken,
			iduHome: fixture.iduHome,
			now: () => APPLY_MS,
			adapter: fixture.machine.adapter,
			terminator: fake.terminator,
			graceMs: 0,
			harnessExecutables: HARNESS_MAP,
			providers: [],
			currentUser: "tester",
		});
		assert.equal(refused.ok, false);
		assert.match(refused.reason ?? "", /include/i);
		assert.deepEqual(refused.terminated, []);
		assert.deepEqual(fake.calls.force, []);

		// With the explicit opt-in it goes through.
		const applied = await applyReap({
			planToken: thirdParty.planToken,
			include: [thirdParty.targets[0].targetId],
			iduHome: fixture.iduHome,
			now: () => APPLY_MS,
			adapter: fixture.machine.adapter,
			terminator: fake.terminator,
			graceMs: 0,
			harnessExecutables: HARNESS_MAP,
			providers: [],
			currentUser: "tester",
		});
		assert.equal(applied.ok, true);
		assert.deepEqual(applied.terminated.map((outcome) => outcome.pid), [800]);
		assert.deepEqual(fake.calls.force, [800]);
	} finally {
		fixture.cleanup();
	}
});

test("apply rejects unknown, expired, and session-drifted plan tokens without killing anything", async () => {
	const fixture = await createFixture({ extraResiduals: 0 });
	const previousSession = process.env.IDU_SESSION_ID;
	try {
		const plan = await planReap({
			iduHome: fixture.iduHome,
			now: () => NOW_MS,
			sessionFingerprint: "session-a",
			...classifierOptions(fixture.machine),
		});
		const fake = createFakeTerminator(fixture.machine);
		const common = {
			iduHome: fixture.iduHome,
			adapter: fixture.machine.adapter,
			terminator: fake.terminator,
			graceMs: 0,
			harnessExecutables: HARNESS_MAP,
			providers: [] as ExternalClaimProvider[],
			currentUser: "tester",
		};

		const unknown = await applyReap({
			...common,
			planToken: "a".repeat(64),
			now: () => APPLY_MS,
			sessionFingerprint: "session-a",
		});
		assert.equal(unknown.ok, false);
		assert.match(unknown.reason ?? "", /unknown/i);

		const malformed = await applyReap({
			...common,
			planToken: "../../decisions",
			now: () => APPLY_MS,
			sessionFingerprint: "session-a",
		});
		assert.equal(malformed.ok, false, "a path-shaped token must never be read as a plan path");

		const expired = await applyReap({
			...common,
			planToken: plan.planToken,
			now: () => NOW_MS + REAP_DEFAULT_TTL_MS + 1,
			sessionFingerprint: "session-a",
		});
		assert.equal(expired.ok, false);
		assert.match(expired.reason ?? "", /expired/i);

		// A plan file edited after minting no longer matches its content hash and
		// must be treated as unknown, never as an instruction.
		const planPath = getReapPlanPath(plan.planToken, fixture.iduHome);
		const originalPlan = readFileSync(planPath, "utf8");
		const tampered = JSON.parse(originalPlan) as { targets: unknown[] };
		tampered.targets = [];
		writeFileSync(planPath, JSON.stringify(tampered, null, 2), "utf8");
		const tamperedResult = await applyReap({
			...common,
			planToken: plan.planToken,
			now: () => APPLY_MS,
			sessionFingerprint: "session-a",
		});
		assert.equal(tamperedResult.ok, false);
		assert.match(tamperedResult.reason ?? "", /unknown/i);
		writeFileSync(planPath, originalPlan, "utf8");

		const drifted = await applyReap({
			...common,
			planToken: plan.planToken,
			now: () => APPLY_MS,
			sessionFingerprint: "session-b",
		});
		assert.equal(drifted.ok, false);
		assert.match(drifted.reason ?? "", /session/i);

		// The ambient fingerprint is also part of the contract.
		process.env.IDU_SESSION_ID = "session-a";
		const ambientPlan = await planReap({
			iduHome: fixture.iduHome,
			now: () => NOW_MS,
			...classifierOptions(fixture.machine),
		});
		process.env.IDU_SESSION_ID = "session-b";
		const ambientDrift = await applyReap({
			...common,
			planToken: ambientPlan.planToken,
			now: () => APPLY_MS,
		});
		assert.equal(ambientDrift.ok, false);
		assert.match(ambientDrift.reason ?? "", /session/i);

		assert.deepEqual(fake.calls.stopHints, [], "a rejected token must never reach the kill ladder");
		assert.deepEqual(fake.calls.graceful, []);
		assert.deepEqual(fake.calls.force, []);
	} finally {
		if (previousSession === undefined) delete process.env.IDU_SESSION_ID;
		else process.env.IDU_SESSION_ID = previousSession;
		fixture.cleanup();
	}
});

test("apply re-validates identities, skips changed targets, and audits terminated and skipped alike", async () => {
	const fixture = await createFixture();
	const previousHome = process.env.IDU_HOME;
	try {
		process.env.IDU_HOME = fixture.iduHome;

		const plan = await planReap({
			iduHome: fixture.iduHome,
			now: () => NOW_MS,
			sessionFingerprint: "session-a",
			...classifierOptions(fixture.machine),
		});
		const targets = new Map(plan.targets.map((target) => [target.pid, target]));
		assert.equal(plan.targets.length, 4);

		// pid 400: the PID was recycled by a different process.
		fixture.machine.state.identities.set(
			400,
			identity(400, "C:\\Tools\\residual-400.exe", { startTime: "2026-12-06T11:30:00.000Z" }),
		);

		// pid 401: a live session took ownership again after the plan was made.
		registerSession(
			{ sessionId: "session-401", harness: "test", projectPath: "C:\\work\\401" },
			{ iduHome: fixture.iduHome, now: () => APPLY_MS },
		);

		// pid 403: the process vanished.
		fixture.machine.state.processes = fixture.machine.state.processes.filter((proc) => proc.pid !== 403);
		fixture.machine.state.identities.delete(403);

		const fake = createFakeTerminator(fixture.machine);
		const report = await applyReap({
			planToken: plan.planToken,
			iduHome: fixture.iduHome,
			now: () => APPLY_MS,
			adapter: fixture.machine.adapter,
			terminator: fake.terminator,
			graceMs: 0,
			sessionFingerprint: "session-a",
			harnessExecutables: HARNESS_MAP,
			providers: [],
			currentUser: "tester",
		});

		assert.equal(report.ok, true);
		assert.deepEqual(
			report.terminated.map((outcome) => outcome.pid),
			[402],
			"only the still-valid residual may be terminated",
		);
		assert.deepEqual(
			report.skipped.map((outcome) => outcome.pid).sort(),
			[400, 401, 403],
		);

		const skippedByPid = new Map(report.skipped.map((outcome) => [outcome.pid, outcome.reason]));
		assert.match(skippedByPid.get(400) ?? "", /identity|recycled|changed/i);
		assert.match(skippedByPid.get(401) ?? "", /owned-live|live/i);
		assert.match(skippedByPid.get(403) ?? "", /vanished|no longer present/i);

		assert.deepEqual(fake.calls.force, [402]);
		assert.deepEqual(fake.calls.stopHints, ["gradlew --stop"]);
		assert.ok(report.freedBytes > 0, "freed RAM must reflect the reclaimed process");
		assert.equal(report.ramFreeBeforeBytes + report.freedBytes, report.ramFreeAfterBytes);
		assert.ok(Array.isArray(report.keptAliveSummary));
		assert.ok(
			report.keptAliveSummary.some((entry) => entry.category === "protected" && entry.count >= 1),
			"keptAliveSummary must explain what was intentionally left alone",
		);

		const ledgerPath = join(fixture.iduHome, "decisions.jsonl");
		assert.ok(existsSync(ledgerPath), "the reap must leave an audit trail");
		const ledger = readFileSync(ledgerPath, "utf8");
		for (const pid of [402, 400, 401, 403]) {
			const outcome = [...report.terminated, ...report.skipped].find((entry) => entry.pid === pid);
			assert.ok(outcome, `pid ${pid} must appear in the report`);
			assert.match(
				ledger,
				new RegExp(`"targetId":"${outcome!.targetId}"`),
				`pid ${pid} must be recorded in decisions.jsonl`,
			);
		}
		assert.match(ledger, /Terminated/);
		assert.match(ledger, /Skipped/);
		assert.match(ledger, /"projectId":"machine-ecosystem"/);

		// A plan is single-use: a replay after a successful apply must be refused,
		// and the replacement PIDs must never be killed.
		const replay = await applyReap({
			planToken: plan.planToken,
			iduHome: fixture.iduHome,
			now: () => APPLY_MS + 1_000,
			adapter: fixture.machine.adapter,
			terminator: fake.terminator,
			graceMs: 0,
			sessionFingerprint: "session-a",
			harnessExecutables: HARNESS_MAP,
			providers: [],
			currentUser: "tester",
		});
		assert.equal(replay.ok, false, "a successfully applied plan is consumed");
		assert.match(replay.reason ?? "", /unknown/i);
		assert.deepEqual(replay.terminated, []);
		assert.deepEqual(fake.calls.force, [402]);
		assert.equal(
			existsSync(getReapPlanPath(plan.planToken, fixture.iduHome)),
			false,
			"the plan file must be removed after a successful apply",
		);
	} finally {
		if (previousHome === undefined) delete process.env.IDU_HOME;
		else process.env.IDU_HOME = previousHome;
		fixture.cleanup();
	}
});

test("the default terminator only executes bare canonical stop hints with shell disabled", async () => {
	assert.deepEqual(parseSafeStopHint("gradle --stop"), { command: "gradle", args: ["--stop"] });
	assert.deepEqual(parseSafeStopHint("gradlew --stop"), { command: "gradlew", args: ["--stop"] });

	for (const hint of [
		"rm -rf /",
		"powershell -Command evil",
		"gradlew --stop && calc",
		"gradlew build",
		"gradlew --stop | tee out.txt",
		"$(gradlew --stop)",
		"",
		"C:\\temp\\evil\\gradlew.bat --stop",
		"./gradlew.bat --stop",
		"/usr/bin/gradle --stop",
		"C:/temp/gradle --stop",
		"gradlew.bat --stop",
		"gradlew.cmd --stop",
		"gradle.bat --stop",
		"gradle.exe --stop",
		"..\\gradlew --stop",
	]) {
		assert.equal(parseSafeStopHint(hint), null, `unsafe stop hint must be rejected: ${hint}`);
	}

	const calls: Array<{ command: string; args: string[]; shell: boolean | undefined }> = [];
	const target: ReapTarget = {
		targetId: "pid-1-test",
		pid: 1,
		identity: identity(1, "C:\\Tools\\gradle.exe"),
		category: "owned-residual",
		rssBytes: 0,
		reason: "test fixture",
		optInRequired: false,
	};
	const terminator = createDefaultReapTerminator({
		platform: "win32",
		execFileImpl: (command, args, execOptions) => {
			calls.push({ command, args, shell: execOptions.shell });
			return undefined;
		},
	});

	assert.equal(
		await terminator.runStopHint("C:\\temp\\evil\\gradlew.bat --stop", target),
		false,
		"a path-shaped hint must never execute",
	);
	assert.equal(calls.length, 0);

	assert.equal(await terminator.runStopHint("gradle --stop", target), true);
	assert.equal(calls.length, 1);
	assert.equal(calls[0]?.command, "gradle");
	assert.deepEqual(calls[0]?.args, ["--stop"]);
	assert.equal(calls[0]?.shell, false, "stop hints must never be executed through a shell");
});

test("MCP exposes 7 canonical tools including the machine-ecosystem trio, hidden from workers (incl. legacy aliases)", async () => {
	assert.equal(TOOLS.length, 7);
	const names = TOOLS.map((tool) => tool.name);
	for (const name of ["idu_machine_inspect", "idu_machine_lease", "idu_machine_reap"]) {
		assert.ok(names.includes(name), `${name} must be registered`);
	}

	process.env.IDU_WORKER = "true";
	try {
		const listed = (await handleMcpMethod("tools/list", undefined)) as { tools: unknown[] };
		assert.deepEqual(listed.tools, []);

		for (const name of [
			"idu_machine_inspect",
			"idu_machine_lease",
			"idu_machine_reap",
			"idu_machine_status",
			"idu_machine_claim",
			"idu_machine_disk_map",
		]) {
			const refused = (await handleMcpMethod("tools/call", {
				name,
				arguments: {},
			})) as { isError?: boolean; content: Array<{ text: string }> };
			assert.equal(refused.isError, true);
			assert.match(refused.content[0].text, /not available inside a delegated worker/);
		}
	} finally {
		delete process.env.IDU_WORKER;
	}
});

test("MCP machine tools enforce their closed schemas", async () => {
	const call = async (name: string, args: Record<string, unknown>) =>
		(await handleMcpMethod("tools/call", { name, arguments: args })) as {
			isError?: boolean;
			content: Array<{ type: string; text: string }>;
		};

	const missingAction = await call("idu_machine_claim", {});
	assert.equal(missingAction.isError, true);
	assert.match(missingAction.content[0].text, /Missing required parameter: 'action'/);

	const badAction = await call("idu_machine_claim", { action: "frobnicate" });
	assert.equal(badAction.isError, true);
	assert.match(badAction.content[0].text, /must be one of/);

	const unknownArg = await call("idu_machine_claim", { action: "register", bogus: 1 });
	assert.equal(unknownArg.isError, true);
	assert.match(unknownArg.content[0].text, /Unknown parameter 'bogus'/);

	const missingActionReap = await call("idu_machine_reap", {});
	assert.equal(missingActionReap.isError, true);
	assert.match(missingActionReap.content[0].text, /Missing required parameter: 'action'/);

	const badScope = await call("idu_machine_reap", { mode: "plan", scope: "everything" });
	assert.equal(badScope.isError, true);
	assert.match(badScope.content[0].text, /must be one of/);

	const statusUnknown = await call("idu_machine_status", { deep_scan: true });
	assert.equal(statusUnknown.isError, true);
	assert.match(statusUnknown.content[0].text, /Unknown parameter 'deep_scan'/);

	const inspectTool = TOOLS.find((tool) => tool.name === "idu_machine_inspect") as unknown as
		| { inputSchema: { properties: { include: { items: { enum: string[] } } } } }
		| undefined;
	assert.ok(inspectTool);
	assert.deepEqual(inspectTool.inputSchema.properties.include.items.enum, [
		"summary",
		"hardware",
		"live",
		"processes",
		"residuals",
		"sessions",
		"ports",
		"flags",
		"warnings",
	]);
	const reapTool = TOOLS.find((tool) => tool.name === "idu_machine_reap") as unknown as
		| { inputSchema: { properties: { action: { enum: string[] } } } }
		| undefined;
	assert.ok(reapTool);
	assert.deepEqual(reapTool.inputSchema.properties.action.enum, ["apply", "disk_apply"]);
});

test("MCP machine claim runs the check-in/lease lifecycle inside the isolated home", async () => {
	const previousHome = process.env.IDU_HOME;
	const isolated = mkdtempSync(join(tmpdir(), "idu-mcp-claim-"));
	process.env.IDU_HOME = isolated;
	try {
		const call = async (args: Record<string, unknown>) =>
			(await handleMcpMethod("tools/call", { name: "idu_machine_claim", arguments: args })) as {
				isError?: boolean;
				content: Array<{ text: string }>;
			};

		const registered = await call({ action: "register", session_id: "session-mcp-1", purpose: "test" });
		assert.equal(registered.isError, undefined);
		const registeredBody = JSON.parse(registered.content[0].text);
		assert.equal(registeredBody.ok, true);
		assert.equal(registeredBody.session.sessionId, "session-mcp-1");

		const heartbeat = await call({ action: "heartbeat", session_id: "session-mcp-1" });
		const heartbeatBody = JSON.parse(heartbeat.content[0].text);
		assert.equal(heartbeatBody.ok, true);

		const claimed = await call({
			action: "claim",
			session_id: "session-mcp-1",
			kind: "artifact",
			purpose: "generated report",
			path: "C:\\work\\report.html",
			regenerable: true,
			ttl_ms: 60_000,
		});
		const claimedBody = JSON.parse(claimed.content[0].text);
		assert.equal(claimedBody.ok, true);
		const claimId = claimedBody.claim.claimId as string;
		assert.ok(claimId);

		const released = await call({ action: "release", session_id: "session-mcp-1", claim_id: claimId });
		const releasedBody = JSON.parse(released.content[0].text);
		assert.equal(releasedBody.ok, true);
		assert.equal(releasedBody.result.ok, true);

		const releasedAll = await call({ action: "release", session_id: "session-mcp-1" });
		const releasedAllBody = JSON.parse(releasedAll.content[0].text);
		assert.equal(releasedAllBody.ok, true);
		assert.equal(typeof releasedAllBody.released, "number");

		const missingSession = await call({ action: "register" });
		assert.equal(missingSession.isError, true);
		assert.match(missingSession.content[0].text, /session_id/);
	} finally {
		if (previousHome === undefined) delete process.env.IDU_HOME;
		else process.env.IDU_HOME = previousHome;
		rmSync(isolated, { recursive: true, force: true });
	}
});

test("MCP machine claim refuses to release another server's session", async () => {
	const previousHome = process.env.IDU_HOME;
	const isolated = mkdtempSync(join(tmpdir(), "idu-mcp-foreign-claim-"));
	process.env.IDU_HOME = isolated;
	try {
		const foreignSession = "foreign-server-session";
		registerSession(
			{ sessionId: foreignSession, harness: "other", projectPath: "C:\\other" },
			{ iduHome: isolated, now: () => NOW_MS },
		);
		const foreignClaim = addClaim(
			{
				sessionId: foreignSession,
				kind: "artifact",
				purpose: "another MCP server's artifact",
				path: "C:\\other\\report.html",
			},
			{ iduHome: isolated, now: () => NOW_MS },
		);

		const call = async (args: Record<string, unknown>) =>
			(await handleMcpMethod("tools/call", { name: "idu_machine_claim", arguments: args })) as {
				isError?: boolean;
				content: Array<{ type: string; text: string }>;
			};

		const spoofed = await call({
			action: "release",
			session_id: foreignSession,
			claim_id: foreignClaim.claimId,
		});
		assert.equal(spoofed.isError, true);
		assert.match(spoofed.content[0].text, /not_owner/);

		const spoofedAll = await call({ action: "release", session_id: foreignSession });
		assert.equal(spoofedAll.isError, true);
		assert.match(spoofedAll.content[0].text, /not_owner/);

		const neverRegistered = await call({
			action: "release",
			session_id: "never-registered-here",
			claim_id: foreignClaim.claimId,
		});
		assert.equal(neverRegistered.isError, true);
		assert.match(neverRegistered.content[0].text, /not_owner/);

		// The foreign claim is untouched.
		assert.equal(
			loadRegistryState({ iduHome: isolated }).claims.get(foreignClaim.claimId)?.releasedAt,
			undefined,
		);

		// Omitting session_id is allowed for the server's own session.
		const ownRelease = await call({ action: "release" });
		assert.equal(ownRelease.isError, undefined);
		const ownBody = JSON.parse(ownRelease.content[0].text);
		assert.equal(ownBody.ok, true);
	} finally {
		if (previousHome === undefined) delete process.env.IDU_HOME;
		else process.env.IDU_HOME = previousHome;
		rmSync(isolated, { recursive: true, force: true });
	}
});

test("MCP machine status and reap return text envelopes; an unknown plan token is refused", async () => {
	const previousHome = process.env.IDU_HOME;
	const isolated = mkdtempSync(join(tmpdir(), "idu-mcp-status-"));
	process.env.IDU_HOME = isolated;
	try {
		// Seed the probe caches with a fake adapter so the handler does not have
		// to pay for a full static hardware probe.
		const seeded = createFakeMachine();
		seeded.state.processes.push(baseProcess({ pid: 800, name: "plain.exe" }));
		await buildMachineStatusSnapshot({
			iduHome: isolated,
			now: () => Date.now(),
			adapter: seeded.adapter,
			providers: [],
			harnessExecutables: HARNESS_MAP,
			callerPid: 1200,
		});

		const status = (await handleMcpMethod("tools/call", {
			name: "idu_machine_status",
			arguments: { include: ["summary", "warnings"] },
		})) as { isError?: boolean; content: Array<{ type: string; text: string }> };
		assert.equal(status.isError, undefined);
		assert.equal(status.content[0].type, "text");
		const statusBody = JSON.parse(status.content[0].text);
		assert.equal(statusBody.ok, true);
		assert.ok(statusBody.summary, "the summary section must be present when requested");
		assert.equal(statusBody.processes, undefined, "unrequested sections must be absent");

		const badSection = (await handleMcpMethod("tools/call", {
			name: "idu_machine_status",
			arguments: { include: ["summary", "not_a_section"] },
		})) as { isError?: boolean; content: Array<{ text: string }> };
		assert.equal(badSection.isError, true);
		assert.match(badSection.content[0].text, /not_a_section/);

		const apply = (await handleMcpMethod("tools/call", {
			name: "idu_machine_reap",
			arguments: { mode: "apply", plan_token: "b".repeat(64) },
		})) as { isError?: boolean; content: Array<{ type: string; text: string }> };
		assert.equal(apply.isError, true);
		assert.equal(apply.content[0].type, "text");
		const applyBody = JSON.parse(apply.content[0].text) as ReapApplyReport;
		assert.equal(applyBody.ok, false);
		assert.match(applyBody.reason ?? "", /unknown/i);
		assert.deepEqual(applyBody.terminated, []);
	} finally {
		if (previousHome === undefined) delete process.env.IDU_HOME;
		else process.env.IDU_HOME = previousHome;
		rmSync(isolated, { recursive: true, force: true });
	}
});
