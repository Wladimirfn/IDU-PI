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
					startedAt: old,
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

		// Even when the injected liveness probe reports every PID dead, the
		// session status must keep the run protected.
		const report = await runHousekeeping({
			mode: "apply",
			iduHome: home,
			isPidAlive: () => false,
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

		writeFileSync(
			sessionsPath,
			[
				{ type: "session", sessionId: "s-active", status: "running", updatedAt: new Date(nowMs).toISOString() },
				{ type: "session", sessionId: "s-ended-old", status: "ended", endedAt: new Date(nowMs - 30 * DAY_MS).toISOString() },
				{ type: "session", sessionId: "s-ended-recent", status: "ended", endedAt: new Date(nowMs - DAY_MS).toISOString() },
			]
				.map((line) => JSON.stringify(line))
				.join("\n") + "\n",
			"utf8",
		);

		writeFileSync(
			claimsPath,
			[
				{ type: "claim", claimId: "c-open", released: false, createdAt: new Date(nowMs - DAY_MS).toISOString() },
				{
					type: "claim",
					claimId: "c-open-expired",
					released: false,
					expiresAt: new Date(nowMs - 30 * DAY_MS).toISOString(),
				},
				{ type: "claim", claimId: "c-released-old", released: true, releasedAt: new Date(nowMs - 30 * DAY_MS).toISOString() },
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
