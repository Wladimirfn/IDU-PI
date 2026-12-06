import test from "node:test";
import assert from "node:assert/strict";
import {
	existsSync,
	mkdirSync,
	mkdtempSync,
	readFileSync,
	rmSync,
	statSync,
	utimesSync,
	writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import {
	classifyProfileBackup,
	runHousekeeping,
} from "../src/ecosystem/housekeeping.js";
import {
	addClaim,
	loadRegistryState,
	releaseClaim,
} from "../src/ecosystem/registry.js";

const DAY_MS = 24 * 60 * 60 * 1000;
const HOUR_MS = 60 * 60 * 1000;

function makeHome(): string {
	const home = mkdtempSync(join(tmpdir(), "idu-housekeeping-"));
	for (const dir of ["sessions", "logs", "runtime", "locks", "ecosystem"]) {
		mkdirSync(join(home, dir), { recursive: true });
	}
	return home;
}

function iso(msAgo: number): string {
	return new Date(Date.now() - msAgo).toISOString();
}

function writeAged(path: string, content: string, ageMs: number): void {
	writeFileSync(path, content, "utf8");
	const stamp = new Date(Date.now() - ageMs);
	utimesSync(path, stamp, stamp);
}

function writeSession(home: string, runId: string, record: Record<string, unknown>): string {
	const path = join(home, "sessions", `${runId}.json`);
	writeFileSync(path, JSON.stringify(record, null, 2), "utf8");
	return path;
}

function baseRecord(runId: string, home: string, extra: Record<string, unknown>): Record<string, unknown> {
	return {
		runId,
		sessionId: "session-test",
		request: { task: "", profile: "", workingDir: home },
		profile: { harness: "pi" },
		command: "node",
		args: [],
		exitCode: 0,
		logPath: join(home, "logs", `${runId}.log`),
		...extra,
	};
}

function readJsonl(path: string): Array<Record<string, unknown>> {
	return readFileSync(path, "utf8")
		.split(/\r?\n/)
		.filter((line) => line.trim().length > 0)
		.map((line) => JSON.parse(line) as Record<string, unknown>);
}

test("running and pending runs are never pruned: logs, runtime files and locks stay intact", async () => {
	const home = makeHome();
	try {
		const old = iso(30 * DAY_MS);
		const recent = iso(1 * HOUR_MS);
		const runs: Array<[string, string, number]> = [
			["run-running", "running", 11111],
			["run-pending", "pending", 22222],
		];

		for (const [runId, status, pid] of runs) {
			writeSession(
				home,
				runId,
				baseRecord(runId, home, {
					status,
					pid,
					startedAt: recent,
					completedAt: undefined,
				}),
			);
			writeAged(join(home, "logs", `${runId}.log`), "still swirling\n".repeat(200), 30 * DAY_MS);
			writeAged(join(home, "runtime", `${runId}.pid`), String(pid), 30 * DAY_MS);
			writeAged(join(home, "runtime", `${runId}.spec.json`), "{}", 30 * DAY_MS);
			writeAged(
				join(home, "locks", `sess_abc_${runId}.lock`),
				JSON.stringify({ pid, cwd: home, time: old, token: "t" }),
				30 * DAY_MS,
			);
		}

		// Genuinely active runs (recent start + live PID) must stay protected
		// even though their resources are old.
		const livePids = new Set([11111, 22222]);
		const report = await runHousekeeping({
			mode: "apply",
			iduHome: home,
			isPidAlive: (pid) => livePids.has(pid),
			policy: { keepRecentRuns: 0 },
		});

		for (const [runId] of runs) {
			assert.equal(existsSync(join(home, "logs", `${runId}.log`)), true, `${runId} log must survive`);
			assert.equal(existsSync(join(home, "runtime", `${runId}.pid`)), true, `${runId} pid must survive`);
			assert.equal(
				existsSync(join(home, "locks", `sess_abc_${runId}.lock`)),
				true,
				`${runId} lock must survive`,
			);
		}

		assert.ok(report.skippedActive >= runs.length, "active runs are reported as skipped");
		assert.equal(report.logsPruned, 0);
		assert.equal(report.runtimeFilesPruned, 0);
		assert.equal(report.locksReclaimed, 0);
	} finally {
		rmSync(home, { recursive: true, force: true });
	}
});

test("a completed old run without resultSummary gets its summary persisted before its log is deleted", async () => {
	const home = makeHome();
	try {
		const sessionPath = writeSession(
			home,
			"run-old-summary",
			baseRecord("run-old-summary", home, {
				status: "completed",
				startedAt: iso(31 * DAY_MS),
				completedAt: iso(30 * DAY_MS),
			}),
		);
		const logPath = join(home, "logs", "run-old-summary.log");
		writeAged(
			logPath,
			[
				"=== IDU RUN START: run-old-summary ===",
				`Time: ${iso(30 * DAY_MS)}`,
				"===========================================",
				"",
				"Implemented the retention policy.",
				"All checks passed.",
				"=== PROCESS CLOSED WITH CODE 0 ===",
				"",
			].join("\n"),
			30 * DAY_MS,
		);

		const report = await runHousekeeping({
			mode: "apply",
			iduHome: home,
			policy: { keepRecentRuns: 0 },
		});

		assert.equal(existsSync(logPath), false, "the raw log is deleted after summarising");
		const updated = JSON.parse(readFileSync(sessionPath, "utf8")) as Record<string, unknown>;
		assert.equal(typeof updated.resultSummary, "string");
		assert.match(String(updated.resultSummary), /Implemented the retention policy/);
		assert.equal(report.summariesPreserved, 1);
		assert.ok(report.logsPruned >= 1);
	} finally {
		rmSync(home, { recursive: true, force: true });
	}
});

test("classifies profile backups without ever confusing manual names for timestamped ones", () => {
	assert.equal(classifyProfileBackup("profiles.json"), "primary");
	assert.equal(classifyProfileBackup("profiles.json.bak-1699999999999"), "timestamped");
	assert.equal(classifyProfileBackup("profiles.bak-3"), "timestamped");
	assert.equal(classifyProfileBackup("profiles.backup-20260101-120000.json"), "timestamped");
	assert.equal(classifyProfileBackup("profiles.json.bak-20260101"), "timestamped");
	assert.equal(classifyProfileBackup("profiles.json.bak-antes-de-cambio"), "manual");
	assert.equal(classifyProfileBackup("profiles.json.bak-pre-migration"), "manual");
	assert.equal(classifyProfileBackup("profiles.json.bak-idu"), "manual");
});

test("prunes only auto-timestamped backups and always preserves profiles.json and manual backups", async () => {
	const home = makeHome();
	try {
		writeFileSync(join(home, "profiles.json"), "{}", "utf8");
		for (let n = 1; n <= 8; n++) {
			writeFileSync(join(home, "profiles.json.bak-" + n), "{}", "utf8");
		}
		const manual = [
			"profiles.json.bak-antes-de-cambio",
			"profiles.json.bak-pre-migration",
			"profiles.json.bak-idu",
		];
		for (const name of manual) {
			writeFileSync(join(home, name), "{}", "utf8");
		}

		const report = await runHousekeeping({
			mode: "apply",
			iduHome: home,
			policy: { keepTimestampedProfileBackups: 5 },
		});

		assert.equal(existsSync(join(home, "profiles.json")), true, "the primary profile file is never touched");
		for (let n = 1; n <= 3; n++) {
			assert.equal(
				existsSync(join(home, "profiles.json.bak-" + n)),
				false,
				`oldest timestamped backup ${n} is pruned`,
			);
		}
		for (let n = 4; n <= 8; n++) {
			assert.equal(
				existsSync(join(home, "profiles.json.bak-" + n)),
				true,
				`newest timestamped backup ${n} is kept`,
			);
		}
		for (const name of manual) {
			assert.equal(existsSync(join(home, name)), true, `manual backup ${name} is always kept`);
		}
		assert.equal(report.profileBackupsPruned, 3);
		assert.equal(report.namedBackupsKept, manual.length);
	} finally {
		rmSync(home, { recursive: true, force: true });
	}
});

test("reclaims stale locks with a dead owner and skips live or recent locks", async () => {
	const home = makeHome();
	try {
		const nowMs = Date.now();
		const old = new Date(nowMs - 2 * HOUR_MS).toISOString();
		const deadOld = join(home, "locks", "dead-old.lock");
		const deadRecent = join(home, "locks", "dead-recent.lock");
		const liveOld = join(home, "locks", "live-old.lock");

		writeAged(deadOld, JSON.stringify({ pid: 999999, time: old }), 2 * HOUR_MS);
		writeAged(deadRecent, JSON.stringify({ pid: 999998, time: new Date(nowMs).toISOString() }), 0);
		writeAged(liveOld, JSON.stringify({ pid: 4242, time: old }), 2 * HOUR_MS);

		const report = await runHousekeeping({
			mode: "apply",
			iduHome: home,
			now: () => nowMs,
			isPidAlive: (pid) => pid === 4242,
		});

		assert.equal(existsSync(deadOld), false, "an old lock with a dead owner is reclaimed");
		assert.equal(existsSync(deadRecent), true, "a recent lock is never reclaimed even if the PID looks dead");
		assert.equal(existsSync(liveOld), true, "a lock whose owner is alive is never reclaimed");
		assert.equal(report.locksReclaimed, 1);
	} finally {
		rmSync(home, { recursive: true, force: true });
	}
});

test("atomic JSONL compaction keeps active sessions and unreleased claims while dropping expired history", async () => {
	const home = makeHome();
	try {
		const nowMs = Date.now();
		const sessionsPath = join(home, "ecosystem", "sessions.jsonl");
		const claimsPath = join(home, "ecosystem", "claims.jsonl");

		// Valid registry-schema records: housekeeping now delegates compaction
		// to compactRegistry(), which replays by sessionId/claimId.
		writeFileSync(
			sessionsPath,
			[
				{
					sessionId: "s-active",
					harness: "test",
					startedAt: new Date(nowMs - DAY_MS).toISOString(),
					lastHeartbeatAt: new Date(nowMs).toISOString(),
					ttlMs: 900_000,
					status: "running",
				},
				{
					sessionId: "s-ended-old",
					harness: "test",
					startedAt: new Date(nowMs - 31 * DAY_MS).toISOString(),
					lastHeartbeatAt: new Date(nowMs - 30 * DAY_MS).toISOString(),
					endedAt: new Date(nowMs - 30 * DAY_MS).toISOString(),
					ttlMs: 900_000,
				},
				{
					sessionId: "s-ended-recent",
					harness: "test",
					startedAt: new Date(nowMs - 2 * DAY_MS).toISOString(),
					lastHeartbeatAt: new Date(nowMs - DAY_MS).toISOString(),
					endedAt: new Date(nowMs - DAY_MS).toISOString(),
					ttlMs: 900_000,
				},
			]
				.map((line) => JSON.stringify(line))
				.join("\n") + "\n",
			"utf8",
		);

		writeFileSync(
			claimsPath,
			[
				{
					claimId: "c-open",
					sessionId: "s-active",
					kind: "port",
					purpose: "test",
					createdAt: new Date(nowMs - DAY_MS).toISOString(),
					ttlMs: 0,
				},
				{
					claimId: "c-open-expired",
					sessionId: "s-active",
					kind: "artifact",
					purpose: "test",
					createdAt: new Date(nowMs - 30 * DAY_MS).toISOString(),
					ttlMs: 0,
				},
				{
					claimId: "c-released-old",
					sessionId: "s-active",
					kind: "artifact",
					purpose: "test",
					createdAt: new Date(nowMs - 31 * DAY_MS).toISOString(),
					releasedAt: new Date(nowMs - 30 * DAY_MS).toISOString(),
					ttlMs: 0,
				},
			]
				.map((line) => JSON.stringify(line))
				.join("\n") + "\n",
			"utf8",
		);

		const report = await runHousekeeping({
			mode: "apply",
			iduHome: home,
			now: () => nowMs,
			policy: { jsonlMaxBytes: 1 },
		});

		const sessionIds = readJsonl(sessionsPath).map((record) => record.sessionId);
		assert.deepEqual(sessionIds.sort(), ["s-active", "s-ended-recent"]);
		assert.equal(sessionIds.includes("s-ended-old"), false);

		const claimIds = readJsonl(claimsPath).map((record) => record.claimId);
		assert.deepEqual(claimIds.sort(), ["c-open", "c-open-expired"]);
		assert.equal(claimIds.includes("c-released-old"), false);

		assert.equal(report.jsonlCompacted, 2);
	} finally {
		rmSync(home, { recursive: true, force: true });
	}
});

test("dry-run on a never-applied machine deletes nothing, reports accurate bytes, and only apply persists state", async () => {
	const home = makeHome();
	try {
		const sessionPath = writeSession(
			home,
			"run-dry",
			baseRecord("run-dry", home, {
				status: "completed",
				startedAt: iso(31 * DAY_MS),
				completedAt: iso(30 * DAY_MS),
			}),
		);
		const logPath = join(home, "logs", "run-dry.log");
		writeAged(logPath, "x".repeat(2048) + "\nfinal clean summary\n", 30 * DAY_MS);
		const logSize = statSync(logPath).size;

		const backupPath = join(home, "profiles.json.bak-777");
		writeFileSync(backupPath, "{}", "utf8");
		const backupSize = statSync(backupPath).size;

		const lockPath = join(home, "locks", "dead.lock");
		writeAged(
			lockPath,
			JSON.stringify({ pid: 999999, time: new Date(Date.now() - 2 * HOUR_MS).toISOString() }),
			2 * HOUR_MS,
		);
		const lockSize = statSync(lockPath).size;

		const statePath = join(home, "ecosystem", "housekeeping-state.json");
		const policy = { keepRecentRuns: 0, keepTimestampedProfileBackups: 0 };
		const isPidAlive = () => false;

		const first = await runHousekeeping({ mode: "auto", iduHome: home, policy, isPidAlive });
		assert.equal(first.mode, "dry-run", "a never-applied machine defaults to dry-run");
		assert.equal(existsSync(logPath), true);
		assert.equal(existsSync(backupPath), true);
		assert.equal(existsSync(lockPath), true);
		assert.equal(existsSync(statePath), false, "dry-run must not persist apply state");

		const untouchedSession = JSON.parse(readFileSync(sessionPath, "utf8")) as Record<string, unknown>;
		assert.equal(untouchedSession.resultSummary, undefined, "dry-run must not rewrite the session JSON");

		assert.equal(first.logsPruned, 1);
		assert.equal(first.profileBackupsPruned, 1);
		assert.equal(first.locksReclaimed, 1);
		assert.equal(first.reclaimedBytes, logSize + backupSize + lockSize, "dry-run reports exact reclaimable bytes");

		const second = await runHousekeeping({ mode: "auto", iduHome: home, policy, isPidAlive });
		assert.equal(second.mode, "dry-run", "still never applied, so auto remains dry-run");

		const applied = await runHousekeeping({ mode: "apply", iduHome: home, policy, isPidAlive });
		assert.equal(applied.mode, "apply");
		assert.equal(existsSync(logPath), false);
		assert.equal(existsSync(backupPath), false);
		assert.equal(existsSync(lockPath), false);
		assert.equal(existsSync(statePath), true);

		const state = JSON.parse(readFileSync(statePath, "utf8")) as Record<string, unknown>;
		assert.equal(state.hasAppliedOnce, true);

		const afterApply = await runHousekeeping({ mode: "auto", iduHome: home, policy, isPidAlive });
		assert.equal(afterApply.mode, "apply", "once applied, auto runs apply for real");
	} finally {
		rmSync(home, { recursive: true, force: true });
	}
});

test("JSONL compaction replays last-wins and never resurrects released claims", async () => {
	const home = makeHome();
	try {
		const nowMs = Date.now();
		const oldNow = () => nowMs - 30 * DAY_MS;
		const first = addClaim(
			{ sessionId: "session-1", kind: "artifact", purpose: "first" },
			{ iduHome: home, now: oldNow },
		);
		const second = addClaim(
			{ sessionId: "session-1", kind: "artifact", purpose: "second" },
			{ iduHome: home, now: oldNow },
		);
		assert.equal(releaseClaim(first.claimId, "session-1", { iduHome: home, now: oldNow }).ok, true);
		assert.equal(releaseClaim(second.claimId, "session-1", { iduHome: home, now: oldNow }).ok, true);

		const claimsPath = join(home, "ecosystem", "claims.jsonl");
		assert.equal(
			readJsonl(claimsPath).length,
			4,
			"the log holds two open and two released lines before compaction",
		);

		const report = await runHousekeeping({
			mode: "apply",
			iduHome: home,
			now: () => nowMs,
			policy: { jsonlMaxBytes: 0 },
		});

		const state = loadRegistryState({ iduHome: home, now: () => nowMs });
		const unreleased = [...state.claims.values()].filter((claim) => !claim.releasedAt);
		assert.equal(unreleased.length, 0, "a released claim must never be resurrected");
		assert.equal(state.claims.size, 0, "past-retention released claims are dropped entirely");
		assert.equal(report.jsonlCompacted, 1);
	} finally {
		rmSync(home, { recursive: true, force: true });
	}
});

test("a completed run with a recycled live PID is pruned, never counted as active", async () => {
	const home = makeHome();
	try {
		const nowMs = Date.now();
		const runId = "run-completed-recycled";
		writeSession(
			home,
			runId,
			baseRecord(runId, home, {
				status: "completed",
				startedAt: new Date(nowMs - 31 * DAY_MS).toISOString(),
				completedAt: new Date(nowMs - 30 * DAY_MS).toISOString(),
				runnerPid: 424242,
			}),
		);
		const logPath = join(home, "logs", `${runId}.log`);
		writeAged(logPath, "finished run body\n", 30 * DAY_MS);

		const report = await runHousekeeping({
			mode: "apply",
			iduHome: home,
			now: () => nowMs,
			// The PID happens to be alive again: it is a recycled PID, not this run.
			isPidAlive: (pid) => pid === 424242,
			policy: { keepRecentRuns: 0 },
		});

		assert.equal(existsSync(logPath), false, "the completed run log must be pruned");
		assert.equal(report.skippedActive, 0, "a recycled PID must not count as an active run");
		assert.ok(report.logsPruned >= 1);
	} finally {
		rmSync(home, { recursive: true, force: true });
	}
});

test("a genuinely active recent running run is still skipped and untouched", async () => {
	const home = makeHome();
	try {
		const nowMs = Date.now();
		const runId = "run-active-recent";
		writeSession(
			home,
			runId,
			baseRecord(runId, home, {
				status: "running",
				pid: 5150,
				startedAt: new Date(nowMs - 1 * HOUR_MS).toISOString(),
				completedAt: undefined,
			}),
		);
		const logPath = join(home, "logs", `${runId}.log`);
		writeFileSync(logPath, "worker is still running\n", "utf8");

		const report = await runHousekeeping({
			mode: "apply",
			iduHome: home,
			now: () => nowMs,
			isPidAlive: (pid) => pid === 5150,
			policy: { maxLogAgeDays: 0, keepRecentRuns: 0 },
		});

		assert.equal(existsSync(logPath), true, "an active run's log is never pruned");
		assert.equal(report.skippedActive, 1);
		assert.equal(report.logsPruned, 0);
	} finally {
		rmSync(home, { recursive: true, force: true });
	}
});

test("crashed 48-hour-old running runs with a dead PID or closed log are eligible for pruning", async () => {
	const home = makeHome();
	try {
		const nowMs = Date.now();
		const cases = [
			{ runId: "run-crashed-dead", pid: 6001, alive: false, closedMarker: false },
			{ runId: "run-crashed-closed", pid: 6002, alive: true, closedMarker: true },
		];
		for (const entry of cases) {
			writeSession(
				home,
				entry.runId,
				baseRecord(entry.runId, home, {
					status: "running",
					pid: entry.pid,
					startedAt: new Date(nowMs - 48 * HOUR_MS).toISOString(),
					completedAt: undefined,
				}),
			);
			const body = entry.closedMarker
				? "started\n=== PROCESS CLOSED WITH CODE 1 ===\n"
				: "started, then the process vanished\n";
			writeFileSync(join(home, "logs", `${entry.runId}.log`), body, "utf8");
		}

		const report = await runHousekeeping({
			mode: "apply",
			iduHome: home,
			now: () => nowMs,
			isPidAlive: (pid) => pid === 6002,
			policy: { maxLogAgeDays: 1, keepRecentRuns: 0 },
		});

		for (const entry of cases) {
			assert.equal(
				existsSync(join(home, "logs", `${entry.runId}.log`)),
				false,
				`${entry.runId} is a crashed run and must be prunable`,
			);
		}
		assert.equal(report.skippedActive, 0, "crashed declared runs are not active");
		assert.ok(report.logsPruned >= cases.length);
	} finally {
		rmSync(home, { recursive: true, force: true });
	}
});
