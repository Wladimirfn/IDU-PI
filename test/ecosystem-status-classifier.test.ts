import test from "node:test";
import assert from "node:assert/strict";
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { DEFAULT_CONFIG } from "../src/config-defaults.js";
import { isProtectedProcess } from "../src/ecosystem/denylist.js";
import {
	parseDarwinPsAndLsof,
	parseLinuxPsAndSs,
	parseWindowsProcessesAndPorts,
} from "../src/ecosystem/parsers.js";
import {
	createPiLensInstanceProvider,
	discoverHarnessExecutables,
	type ExternalClaimProvider,
} from "../src/ecosystem/providers.js";
import { addClaim, registerSession } from "../src/ecosystem/registry.js";
import {
	buildMachineStatusSnapshot,
	classifyProcess,
	collectProcessTreePids,
	type ClassificationContext,
} from "../src/ecosystem/status.js";
import type {
	EcosystemClaimRecord,
	EcosystemSessionRecord,
	HardwareProfile,
	LiveProcessInfo,
	LiveSnapshot,
	ListeningPortInfo,
	OsAdapter,
	ProcessIdentity,
	SupportedPlatform,
} from "../src/ecosystem/types.js";

const BOOT_ID = "boot-2026-12-06T08:00:00Z";
const NOW_ISO = "2026-12-06T12:00:00.000Z";
const NOW_MS = Date.parse(NOW_ISO);
const GiB = 1024 ** 3;
const MiB = 1024 ** 2;

function baseProcess(overrides: Partial<LiveProcessInfo> = {}): LiveProcessInfo {
	return {
		pid: 1000,
		ppid: 1,
		bootId: BOOT_ID,
		startTime: "2026-12-06T09:00:00.000Z",
		exePath: "C:\\Windows\\System32\\notepad.exe",
		name: "notepad.exe",
		commandLine: "notepad.exe",
		rssBytes: 120 * MiB,
		cpuPct: 1.5,
		osUser: "tester",
		hasWindow: true,
		...overrides,
	};
}

function baseContext(overrides: Partial<ClassificationContext> = {}): ClassificationContext {
	return {
		platform: "win32",
		currentBootId: BOOT_ID,
		currentUser: "tester",
		nowMs: NOW_MS,
		callerTreePids: [],
		sessions: new Map<string, EcosystemSessionRecord>(),
		claims: [],
		observedIdentities: new Map<number, ProcessIdentity | null>(),
		externalClaims: [],
		harnessExecutables: discoverHarnessExecutables({ config: DEFAULT_CONFIG, profiles: {} }),
		listeningPorts: [],
		processTable: new Map<number, LiveProcessInfo>(),
		...overrides,
	};
}

function baseIdentity(pid: number, overrides: Partial<ProcessIdentity> = {}): ProcessIdentity {
	return {
		bootId: BOOT_ID,
		pid,
		startTime: "2026-12-06T09:00:00.000Z",
		exePath: "C:\\Tools\\claimed.exe",
		...overrides,
	};
}

function baseSession(lastHeartbeatAt: string, ttlMs = 15 * 60 * 1000): EcosystemSessionRecord {
	return {
		sessionId: "session-1",
		harness: "test",
		projectPath: "C:\\work\\demo",
		osUser: "tester",
		startedAt: "2026-12-06T08:01:00.000Z",
		lastHeartbeatAt,
		ttlMs,
	};
}

function baseClaim(identity: ProcessIdentity, overrides: Partial<EcosystemClaimRecord> = {}): EcosystemClaimRecord {
	return {
		claimId: `claim-${identity.pid}`,
		sessionId: "session-1",
		kind: "process",
		purpose: "test fixture",
		createdAt: "2026-12-06T09:00:00.000Z",
		ttlMs: 24 * 60 * 60 * 1000,
		identity,
		...overrides,
	};
}

// --- Tier 1: protected -------------------------------------------------------

test("isProtectedProcess matches executable basenames and ignores window titles", () => {
	const csrss = isProtectedProcess(
		{ pid: 400, name: "csrss.exe", exePath: "C:\\Windows\\System32\\csrss.exe" },
		{ platform: "win32", currentUser: "tester" },
	);
	assert.equal(csrss.protected, true);

	const disguisedAsSystemWindow = {
		pid: 401,
		name: "notepad.exe",
		exePath: "C:\\Windows\\System32\\notepad.exe",
		windowTitle: "csrss.exe",
	};
	const notProtected = isProtectedProcess(disguisedAsSystemWindow, {
		platform: "win32",
		currentUser: "tester",
	});
	assert.equal(notProtected.protected, false);
});

test("classifyProcess: OS denylist wins first", () => {
	const result = classifyProcess(
		baseProcess({
			pid: 4,
			name: "csrss.exe",
			exePath: "C:\\Windows\\System32\\csrss.exe",
			osUser: "NT AUTHORITY\\SYSTEM",
		}),
		baseContext(),
	);
	assert.equal(result.category, "protected");
	assert.match(result.reason, /csrss/i);
});

test("classifyProcess: shared-runtime WebView2 is protected, never killed", () => {
	const result = classifyProcess(
		baseProcess({
			pid: 777,
			name: "msedgewebview2.exe",
			exePath:
				"C:\\Program Files (x86)\\Microsoft\\EdgeWebView\\Application\\120.0\\msedgewebview2.exe",
		}),
		baseContext(),
	);
	assert.equal(result.category, "protected");
	assert.match(result.reason, /shared runtime/i);
});

test("classifyProcess: another OS user and the caller tree are protected", () => {
	const otherUser = classifyProcess(
		baseProcess({ pid: 501, osUser: "DOMAIN\\other" }),
		baseContext({ currentUser: "tester" }),
	);
	assert.equal(otherUser.category, "protected");
	assert.match(otherUser.reason, /another OS user/i);

	const callerTree = classifyProcess(
		baseProcess({ pid: 42, name: "node.exe", exePath: "C:\\Program Files\\nodejs\\node.exe" }),
		baseContext({ callerTreePids: [42] }),
	);
	assert.equal(callerTree.category, "protected");
	assert.match(callerTree.reason, /caller/i);
});

test("classifyProcess: an active idu-pi MCP server is protected", () => {
	const result = classifyProcess(
		baseProcess({
			pid: 8080,
			name: "node.exe",
			exePath: "C:\\Program Files\\nodejs\\node.exe",
			commandLine: "node C:\\repo\\dist\\src\\mcp-server.js --stdio",
		}),
		baseContext(),
	);
	assert.equal(result.category, "protected");
	assert.match(result.reason, /MCP/i);
});

// --- Tiers 2 and 3: owned-live / owned-residual ------------------------------

test("classifyProcess: owned-live requires a matching identity and a fresh heartbeat", () => {
	const identity = baseIdentity(400);
	const result = classifyProcess(
		baseProcess({
			pid: 400,
			startTime: identity.startTime,
			exePath: identity.exePath,
			name: "claimed.exe",
		}),
		baseContext({
			sessions: new Map([["session-1", baseSession("2026-12-06T11:59:00.000Z")]]),
			claims: [baseClaim(identity)],
			observedIdentities: new Map([[400, identity]]),
		}),
	);
	assert.equal(result.category, "owned-live");
	assert.equal(result.isResidual, false);
	assert.equal(result.liveness, "alive");
	assert.equal(result.claimId, "claim-400");
});

test("classifyProcess: alive-stale-heartbeat stays owned-live and is not residual", () => {
	const identity = baseIdentity(401);
	const result = classifyProcess(
		baseProcess({
			pid: 401,
			startTime: identity.startTime,
			exePath: identity.exePath,
			name: "claimed.exe",
		}),
		baseContext({
			// Four hours without a heartbeat: the identity is still alive after sleep.
			sessions: new Map([["session-1", baseSession("2026-12-06T08:00:00.000Z")]]),
			claims: [baseClaim(identity)],
			observedIdentities: new Map([[401, identity]]),
		}),
	);
	assert.equal(result.category, "owned-live");
	assert.equal(result.liveness, "alive-stale-heartbeat");
	assert.equal(result.isResidual, false);
});

test("classifyProcess: a recycled PID never marks the live process owned-residual", () => {
	const scenarios = [
		{
			label: "pid-reused",
			claimed: baseIdentity(500, {
				startTime: "2026-12-06T09:05:00.000Z",
				exePath: "C:\\Tools\\old.exe",
			}),
			observed: baseIdentity(500, {
				startTime: "2026-12-06T11:00:00.000Z",
				exePath: "C:\\Tools\\old.exe",
			}),
		},
		{
			label: "exe-mismatch",
			claimed: baseIdentity(500, {
				startTime: "2026-12-06T09:05:00.000Z",
				exePath: "C:\\Tools\\old.exe",
			}),
			observed: baseIdentity(500, {
				startTime: "2026-12-06T09:05:00.000Z",
				exePath: "C:\\Tools\\replacement.exe",
			}),
		},
		{
			label: "previous-boot",
			claimed: baseIdentity(500, {
				bootId: "boot-previous",
				startTime: "2026-12-06T09:05:00.000Z",
				exePath: "C:\\Tools\\old.exe",
			}),
			observed: baseIdentity(500, {
				startTime: "2026-12-06T09:05:00.000Z",
				exePath: "C:\\Tools\\old.exe",
			}),
		},
	];

	for (const scenario of scenarios) {
		const live = baseProcess({
			pid: 500,
			startTime: scenario.observed.startTime,
			exePath: scenario.observed.exePath,
			name: "replacement.exe",
			commandLine: "replacement.exe",
			hasWindow: false,
		});
		const result = classifyProcess(
			live,
			baseContext({
				sessions: new Map([["session-1", baseSession("2026-12-06T11:59:00.000Z")]]),
				claims: [baseClaim(scenario.claimed)],
				observedIdentities: new Map([[500, scenario.observed]]),
			}),
		);
		assert.notEqual(
			result.category,
			"owned-residual",
			`${scenario.label}: an innocent live process must never become a residual reap target`,
		);
		assert.equal(result.isResidual, false, `${scenario.label}: residual flag must stay false`);
		assert.equal(result.category, "third-party");
	}
});

// --- Tier 4: ecosystem-service ----------------------------------------------

test("classifyProcess: known service by port and by executable", () => {
	const byPort = classifyProcess(
		baseProcess({
			pid: 300,
			name: "node.exe",
			exePath: "C:\\Program Files\\nodejs\\node.exe",
			commandLine: "node server.js",
			osUser: "tester",
		}),
		baseContext({
			listeningPorts: [{ port: 17493, pid: 300, protocol: "tcp", address: "127.0.0.1" }],
		}),
	);
	assert.equal(byPort.category, "ecosystem-service");
	assert.equal(byPort.service, "voicebox");

	const byExecutable = classifyProcess(
		baseProcess({
			pid: 301,
			name: "blender.exe",
			exePath: "C:\\Program Files\\Blender Foundation\\Blender 4.5\\blender.exe",
			commandLine: "blender.exe",
		}),
		baseContext(),
	);
	assert.equal(byExecutable.category, "ecosystem-service");
	assert.equal(byExecutable.service, "blender");
});

test("classifyProcess: an external provider claim is an ecosystem-service", () => {
	const result = classifyProcess(
		baseProcess({ pid: 900, name: "external-engine.exe", exePath: "C:\\Tools\\external-engine.exe" }),
		baseContext({
			externalClaims: [
				{
					provider: "pi-lens",
					name: "external-engine",
					kind: "process",
					pid: 900,
				},
			],
		}),
	);
	assert.equal(result.category, "ecosystem-service");
	assert.equal(result.externalProvider, "pi-lens");
});

// --- Tier 5: unclaimed-agent -------------------------------------------------

test("classifyProcess: harness executable and its descendants are unclaimed agents", () => {
	const direct = classifyProcess(
		baseProcess({
			pid: 700,
			name: "opencode.exe",
			exePath: "C:\\Users\\tester\\AppData\\Local\\Programs\\opencode\\opencode.exe",
			commandLine: "opencode.exe run",
		}),
		baseContext(),
	);
	assert.equal(direct.category, "unclaimed-agent");
	assert.equal(direct.harness, "opencode");

	const parent = baseProcess({
		pid: 800,
		ppid: 1,
		name: "opencode.exe",
		exePath: "C:\\Users\\tester\\AppData\\Local\\Programs\\opencode\\opencode.exe",
		commandLine: "opencode.exe run",
		hasWindow: false,
	});
	const child = baseProcess({
		pid: 801,
		ppid: 800,
		name: "node.exe",
		exePath: "C:\\Program Files\\nodejs\\node.exe",
		commandLine: "node agent-worker.js",
		hasWindow: false,
	});
	const inherited = classifyProcess(
		child,
		baseContext({
			processTable: new Map([
				[800, parent],
				[801, child],
			]),
		}),
	);
	assert.equal(inherited.category, "unclaimed-agent");
	assert.equal(inherited.harness, "opencode");
});

test("classifyProcess: command-line words never turn an editor or shell into an agent", () => {
	const editor = baseProcess({
		pid: 900,
		name: "Code.exe",
		exePath: "C:\\Users\\tester\\AppData\\Local\\Programs\\Microsoft VS Code\\Code.exe",
		commandLine:
			'"C:\\Users\\tester\\AppData\\Local\\Programs\\Microsoft VS Code\\Code.exe" C:\\Users\\dev\\IDU-PI --project pi',
		hasWindow: false,
	});
	const editorResult = classifyProcess(editor, baseContext());
	assert.notEqual(editorResult.category, "unclaimed-agent");
	assert.equal(editorResult.category, "third-party");

	const child = baseProcess({
		pid: 901,
		ppid: 900,
		name: "node.exe",
		exePath: "C:\\Program Files\\nodejs\\node.exe",
		commandLine: "node server.js",
		hasWindow: false,
	});
	const childResult = classifyProcess(
		child,
		baseContext({
			processTable: new Map([
				[900, editor],
				[901, child],
			]),
		}),
	);
	assert.notEqual(
		childResult.category,
		"unclaimed-agent",
		"a child must not inherit a harness its parent is not",
	);
	assert.equal(childResult.category, "third-party");

	const shell = baseProcess({
		pid: 902,
		name: "cmd.exe",
		exePath: "C:\\Windows\\System32\\cmd.exe",
		commandLine: "cmd.exe /c echo C:\\Users\\dev\\IDU-PI --project pi",
		hasWindow: false,
	});
	assert.notEqual(classifyProcess(shell, baseContext()).category, "unclaimed-agent");

	const scriptWithPiFolder = baseProcess({
		pid: 903,
		name: "node.exe",
		exePath: "C:\\Program Files\\nodejs\\node.exe",
		commandLine: "node C:\\Users\\dev\\IDU-PI\\server.js",
		hasWindow: false,
	});
	assert.notEqual(
		classifyProcess(scriptWithPiFolder, baseContext()).category,
		"unclaimed-agent",
	);
});

test("classifyProcess: real harness wrappers still classify as unclaimed agents", () => {
	const nodeHarness = baseProcess({
		pid: 910,
		name: "node.exe",
		exePath: "C:\\Program Files\\nodejs\\node.exe",
		commandLine:
			'"C:\\Program Files\\nodejs\\node.exe" "C:\\Users\\tester\\AppData\\Local\\Programs\\opencode\\bin\\opencode.js" run',
		hasWindow: false,
	});
	const nodeResult = classifyProcess(nodeHarness, baseContext());
	assert.equal(nodeResult.category, "unclaimed-agent");
	assert.equal(nodeResult.harness, "opencode");

	const directClaude = baseProcess({
		pid: 911,
		name: "claude.exe",
		exePath: "C:\\Users\\tester\\AppData\\Local\\Programs\\claude\\claude.exe",
		commandLine: "claude.exe --print",
		hasWindow: false,
	});
	assert.equal(classifyProcess(directClaude, baseContext()).category, "unclaimed-agent");

	const claudeModule = baseProcess({
		pid: 912,
		name: "node.exe",
		exePath: "C:\\Program Files\\nodejs\\node.exe",
		commandLine:
			'node "C:\\Users\\tester\\AppData\\Roaming\\npm\\node_modules\\@anthropic-ai\\claude-code\\cli.js"',
		hasWindow: false,
	});
	const claudeResult = classifyProcess(claudeModule, baseContext());
	assert.equal(claudeResult.category, "unclaimed-agent");
	assert.equal(claudeResult.harness, "claude");

	const cmdWrapper = baseProcess({
		pid: 913,
		name: "cmd.exe",
		exePath: "C:\\Windows\\System32\\cmd.exe",
		commandLine: 'cmd.exe /c codex exec --json "task"',
		hasWindow: false,
	});
	const cmdResult = classifyProcess(cmdWrapper, baseContext());
	assert.equal(cmdResult.category, "unclaimed-agent");
	assert.equal(cmdResult.harness, "codex");
});

// --- Tier 6: user-active-heavy ----------------------------------------------

test("classifyProcess: a foreground heavy app yields priority to the human", () => {
	const result = classifyProcess(
		baseProcess({
			pid: 600,
			name: "obs64.exe",
			exePath: "C:\\Program Files\\obs-studio\\bin\\64bit\\obs64.exe",
			commandLine: "obs64.exe",
			rssBytes: 6 * GiB,
			cpuPct: 12,
			hasWindow: true,
		}),
		baseContext(),
	);
	assert.equal(result.category, "user-active-heavy");
	assert.equal(result.isResidual, false);
});

// --- Tier 7: suspicious-anomaly ---------------------------------------------

test("classifyProcess: a hidden temp executable with heavy load is advisory-only suspicious", () => {
	const result = classifyProcess(
		baseProcess({
			pid: 700,
			name: "helper.exe",
			exePath: "C:\\Users\\tester\\AppData\\Local\\Temp\\helper.exe",
			commandLine: "helper.exe --silent",
			rssBytes: 2 * GiB,
			cpuPct: 35,
			hasWindow: false,
		}),
		baseContext(),
	);
	assert.equal(result.category, "suspicious-anomaly");
	assert.match(result.reason, /advisory/i);
});

// --- Tier 8: third-party -----------------------------------------------------

test("classifyProcess: every other user-scope process is third-party", () => {
	const result = classifyProcess(
		baseProcess({
			pid: 1100,
			name: "notepad.exe",
			exePath: "C:\\Windows\\System32\\notepad.exe",
			rssBytes: 90 * MiB,
			hasWindow: true,
		}),
		baseContext(),
	);
	assert.equal(result.category, "third-party");
});

// --- Pure OS parsers ---------------------------------------------------------

test("parseWindowsProcessesAndPorts parses one batched CIM + window + listener payload", () => {
	const payload = JSON.stringify({
		bootTime: BOOT_ID,
		logicalProcessors: 16,
		processes: [
			{
				pid: 4,
				ppid: 0,
				created: "2026-12-06T08:00:05.000Z",
				exePath: "C:\\Windows\\System32\\csrss.exe",
				name: "csrss.exe",
				commandLine: "",
				rssBytes: 2 * MiB,
				cpuPct: 0.1,
				osUser: "NT AUTHORITY\\SYSTEM",
				hasWindow: false,
			},
			{
				pid: 300,
				ppid: 4,
				created: "2026-12-06T08:01:00.000Z",
				exePath: "C:\\Program Files\\nodejs\\node.exe",
				name: "node.exe",
				commandLine: "node voicebox-server.js",
				rssBytes: 250 * MiB,
				cpuPct: 2.4,
				osUser: "HOST\\tester",
				hasWindow: true,
			},
		],
		listeners: [{ port: 17493, pid: 300, protocol: "tcp", address: "127.0.0.1" }],
	});

	const parsed = parseWindowsProcessesAndPorts(payload);
	assert.equal(parsed.bootId, BOOT_ID);
	assert.equal(parsed.processes.length, 2);
	assert.equal(parsed.processes[0]?.name, "csrss.exe");
	assert.equal(parsed.processes[0]?.hasWindow, false);
	assert.equal(parsed.processes[1]?.cpuPct, 2.4);
	assert.equal(parsed.processes[1]?.hasWindow, true);
	assert.deepEqual(parsed.ports, [
		{ port: 17493, pid: 300, protocol: "tcp", address: "127.0.0.1" },
	]);
});

test("parseLinuxPsAndSs parses ps rows and ss listeners", () => {
	const psText = [
		"  100     1 Sun Dec  6 10:00:00 2026  20480  1.5 tester   node /usr/bin/node server.js",
		"  101   100 Sun Dec  6 10:01:00 2026   4096  0.2 tester   bash bash -lc npm test",
	].join("\n");
	const ssText = [
		'LISTEN 0      4096   127.0.0.1:17493      0.0.0.0:*    users:(("node",pid=100,fd=21))',
	].join("\n");

	const parsed = parseLinuxPsAndSs(psText, ssText, BOOT_ID);
	assert.equal(parsed.processes.length, 2);
	assert.equal(parsed.processes[0]?.pid, 100);
	assert.equal(parsed.processes[0]?.ppid, 1);
	assert.equal(parsed.processes[0]?.name, "node");
	assert.equal(parsed.processes[0]?.osUser, "tester");
	assert.equal(parsed.processes[0]?.rssBytes, 20480 * 1024);
	assert.equal(parsed.processes[0]?.cpuPct, 1.5);
	assert.equal(parsed.processes[0]?.startTime, "Sun Dec  6 10:00:00 2026");
	assert.equal(parsed.processes[0]?.bootId, BOOT_ID);
	assert.deepEqual(parsed.ports, [
		{ port: 17493, pid: 100, protocol: "tcp", address: "127.0.0.1" },
	]);
});

test("parseDarwinPsAndLsof parses ps rows and lsof listeners", () => {
	const psText = [
		"  100     1 Sun Dec  6 10:00:00 2026  20480  1.5 tester   node /usr/local/bin/node server.js",
	].join("\n");
	const lsofText = [
		"COMMAND   PID USER   FD   TYPE             DEVICE SIZE/OFF NODE NAME",
		"node    100 tester   21u  IPv4 0x123456789      0t0  TCP 127.0.0.1:17493 (LISTEN)",
		"node    100 tester   22u  IPv6 0x987654321      0t0  TCP [::1]:5180 (LISTEN)",
	].join("\n");

	const parsed = parseDarwinPsAndLsof(psText, lsofText, BOOT_ID);
	assert.equal(parsed.processes.length, 1);
	assert.equal(parsed.processes[0]?.name, "node");
	assert.equal(parsed.ports.length, 2);
	assert.deepEqual(parsed.ports[0], {
		port: 17493,
		pid: 100,
		protocol: "tcp",
		address: "127.0.0.1",
	});
	assert.deepEqual(parsed.ports[1], {
		port: 5180,
		pid: 100,
		protocol: "tcp",
		address: "[::1]",
	});
});

test("parseWindowsProcessesAndPorts also accepts raw CIM PascalCase fields", () => {
	const payload = JSON.stringify({
		BootTime: BOOT_ID,
		LogicalProcessors: 8,
		Processes: [
			{
				ProcessId: 321,
				ParentProcessId: 4,
				CreationDate: "2026-12-06T08:02:00.000Z",
				ExecutablePath: "C:\\Windows\\explorer.exe",
				Name: "explorer.exe",
				CommandLine: "explorer.exe",
				WorkingSetSize: 80 * MiB,
				MainWindowHandle: 131072,
				UserName: "HOST\\tester",
			},
		],
		Listeners: [{ LocalPort: 5180, OwningProcess: 321, LocalAddress: "0.0.0.0" }],
	});

	const parsed = parseWindowsProcessesAndPorts(payload);
	assert.equal(parsed.bootId, BOOT_ID);
	assert.equal(parsed.processes[0]?.pid, 321);
	assert.equal(parsed.processes[0]?.ppid, 4);
	assert.equal(parsed.processes[0]?.hasWindow, true);
	assert.equal(parsed.processes[0]?.osUser, "HOST\\tester");
	assert.deepEqual(parsed.ports, [
		{ port: 5180, pid: 321, protocol: "tcp", address: "0.0.0.0" },
	]);
});

test("parseWindowsProcessesAndPorts recovers a PowerShell payload with a raw control character", () => {
	// PowerShell 5.1 ConvertTo-Json leaves U+001A unescaped inside a string.
	const control = String.fromCharCode(26);
	const payload = `{"bootTime":"${BOOT_ID}","processes":[{"pid":77,"ppid":1,"exePath":"C:\\\\bad.exe","name":"bad.exe","commandLine":"prefix${control}suffix","rssBytes":1024,"hasWindow":false}],"listeners":[]}`;

	const parsed = parseWindowsProcessesAndPorts(payload);
	assert.equal(parsed.processes.length, 1);
	assert.equal(parsed.processes[0]?.commandLine, `prefix${control}suffix`);
	assert.equal(parsed.processes[0]?.hasWindow, false);
});

test("collectProcessTreePids includes ancestors and descendants of the caller", () => {
	const root = baseProcess({ pid: 40, ppid: 30 });
	const parent = baseProcess({ pid: 30, ppid: 10 });
	const grandparent = baseProcess({ pid: 10, ppid: 1 });
	const child = baseProcess({ pid: 41, ppid: 40 });
	const grandchild = baseProcess({ pid: 42, ppid: 41 });
	const unrelated = baseProcess({ pid: 90, ppid: 1 });
	const tree = collectProcessTreePids([root, parent, grandparent, child, grandchild, unrelated], 40);
	assert.deepEqual([...tree].sort((a, b) => a - b), [10, 30, 40, 41, 42]);
});

test("parsers degrade to empty snapshots on malformed input", () => {
	assert.deepEqual(parseWindowsProcessesAndPorts("not json"), {
		bootId: "unknown",
		processes: [],
		ports: [],
	});
	assert.deepEqual(parseLinuxPsAndSs("", "", BOOT_ID), {
		bootId: BOOT_ID,
		processes: [],
		ports: [],
	});
	assert.deepEqual(parseDarwinPsAndLsof("", "", BOOT_ID), {
		bootId: BOOT_ID,
		processes: [],
		ports: [],
	});
});

// --- Pluggable external claims ----------------------------------------------

test("pi-lens provider activates only when the file exists and degrades on garbage", () => {
	const home = mkdtempSync(join(tmpdir(), "idu-pi-lens-"));
	try {
		const filePath = join(home, ".pi-lens", "instances.json");
		const absent = createPiLensInstanceProvider({ homeDir: home });
		assert.equal(absent.detect(), false);
		assert.deepEqual(absent.readClaims(), []);

		mkdirSync(join(home, ".pi-lens"), { recursive: true });
		writeFileSync(
			filePath,
			JSON.stringify({
				instances: [
					{ pid: 4242, port: 17493, name: "voicebox", harness: "pi" },
					{ pid: 4243, port: 5180, label: "lofi-live" },
				],
			}),
			"utf8",
		);
		const present = createPiLensInstanceProvider({ homeDir: home });
		assert.equal(present.detect(), true);
		const claims = present.readClaims();
		assert.equal(claims.length, 2);
		assert.equal(claims[0]?.provider, "pi-lens");
		assert.equal(claims[0]?.pid, 4242);
		assert.equal(claims[1]?.port, 5180);

		writeFileSync(filePath, "{ this is not json", "utf8");
		const corrupt = createPiLensInstanceProvider({ homeDir: home });
		assert.equal(corrupt.detect(), true);
		assert.deepEqual(corrupt.readClaims(), []);
	} finally {
		rmSync(home, { recursive: true, force: true });
	}
});

// --- Shared snapshot ---------------------------------------------------------

function fakeAdapter(input: {
	processes: LiveProcessInfo[];
	ports: ListeningPortInfo[];
	identities: Map<number, ProcessIdentity | null>;
}): OsAdapter {
	const platform: SupportedPlatform = "win32";
	const memory = {
		totalBytes: 32 * GiB,
		availableBytes: 16 * GiB,
		usedPercent: 50,
	};
	return {
		platform,
		async probeStatic() {
			return {
				bootId: BOOT_ID,
				arch: "x64",
				cpu: {
					vendor: "amd",
					model: "Test CPU",
					physicalCores: 8,
					logicalCores: 16,
					temperatureC: null,
					temperatureReason: "test fixture",
				},
				memory,
				gpus: [],
				volumes: [],
			};
		},
		async probeLive(): Promise<LiveSnapshot> {
			return {
				schemaVersion: 1,
				capturedAt: NOW_ISO,
				bootId: BOOT_ID,
				memory,
				cpuLoadPct: 10,
				gpus: [],
				volumes: [],
			};
		},
		async inspectProcess(pid: number) {
			return input.identities.get(pid) ?? null;
		},
		async listProcesses() {
			return input.processes;
		},
		async listListeningPorts() {
			return input.ports;
		},
	};
}

test("buildMachineStatusSnapshot merges a fake adapter, registry, and external providers", async () => {
	const iduHome = mkdtempSync(join(tmpdir(), "idu-pi-status-"));
	try {
		const claimedIdentity = baseIdentity(400);
		const staleClaimIdentity = baseIdentity(500, {
			startTime: "2026-12-06T09:05:00.000Z",
			exePath: "C:\\Tools\\stale.exe",
		});
		registerSession(
			{
				sessionId: "session-1",
				harness: "test",
				projectPath: "C:\\work\\demo",
				rootIdentity: claimedIdentity,
			},
			{ iduHome, now: () => NOW_MS },
		);
		addClaim(
			{
				sessionId: "session-1",
				kind: "process",
				purpose: "live owned process",
				identity: claimedIdentity,
			},
			{ iduHome, now: () => NOW_MS },
		);
		addClaim(
			{
				sessionId: "session-1",
				kind: "process",
				purpose: "recycled pid",
				identity: staleClaimIdentity,
			},
			{ iduHome, now: () => NOW_MS },
		);

		const processes: LiveProcessInfo[] = [
			baseProcess({
				pid: 4,
				name: "csrss.exe",
				exePath: "C:\\Windows\\System32\\csrss.exe",
				osUser: "NT AUTHORITY\\SYSTEM",
				hasWindow: false,
			}),
			baseProcess({
				pid: 400,
				startTime: claimedIdentity.startTime,
				exePath: claimedIdentity.exePath,
				name: "claimed.exe",
				commandLine: "claimed.exe",
				hasWindow: false,
			}),
			baseProcess({
				pid: 500,
				startTime: "2026-12-06T11:00:00.000Z",
				exePath: staleClaimIdentity.exePath,
				name: "stale.exe",
				commandLine: "stale.exe",
				hasWindow: false,
			}),
			baseProcess({
				pid: 300,
				name: "node.exe",
				exePath: "C:\\Program Files\\nodejs\\node.exe",
				commandLine: "node voicebox-server.js",
				hasWindow: false,
			}),
			baseProcess({
				pid: 700,
				name: "opencode.exe",
				exePath: "C:\\Users\\tester\\AppData\\Local\\Programs\\opencode\\opencode.exe",
				commandLine: "opencode.exe run",
				hasWindow: false,
			}),
			baseProcess({
				pid: 600,
				name: "obs64.exe",
				exePath: "C:\\Program Files\\obs-studio\\bin\\64bit\\obs64.exe",
				commandLine: "obs64.exe",
				rssBytes: 6 * GiB,
				hasWindow: true,
			}),
			baseProcess({
				pid: 750,
				name: "helper.exe",
				exePath: "C:\\Users\\tester\\AppData\\Local\\Temp\\helper.exe",
				commandLine: "helper.exe --silent",
				rssBytes: 2 * GiB,
				hasWindow: false,
			}),
			baseProcess({
				pid: 1100,
				name: "notepad.exe",
				exePath: "C:\\Windows\\System32\\notepad.exe",
				commandLine: "notepad.exe",
				hasWindow: true,
			}),
			baseProcess({
				pid: 900,
				name: "external-engine.exe",
				exePath: "C:\\Tools\\external-engine.exe",
				commandLine: "external-engine.exe",
				hasWindow: false,
			}),
		];
		const externalProvider: ExternalClaimProvider = {
			name: "test-provider",
			detect: () => true,
			readClaims: () => [
				{
					provider: "test-provider",
					name: "external-engine",
					kind: "process",
					pid: 900,
				},
			],
		};

		const snapshot = await buildMachineStatusSnapshot({
			iduHome,
			now: () => NOW_MS,
			currentUser: "tester",
			adapter: fakeAdapter({
				processes,
				ports: [{ port: 17493, pid: 300, protocol: "tcp", address: "127.0.0.1" }],
				identities: new Map([
					[400, claimedIdentity],
					[
						500,
						baseIdentity(500, {
							startTime: "2026-12-06T11:00:00.000Z",
							exePath: staleClaimIdentity.exePath,
						}),
					],
				]),
			}),
			providers: [externalProvider],
		});

		assert.equal(snapshot.schemaVersion, 1);
		assert.equal(snapshot.platform, "win32");
		assert.equal(snapshot.bootId, BOOT_ID);
		assert.equal(snapshot.hardware?.cpu.model, "Test CPU");
		assert.equal(snapshot.live?.memory.usedPercent, 50);
		assert.equal(snapshot.activeSessions.length, 1);
		assert.equal(snapshot.unreleasedClaimsCount, 2);
		assert.equal(snapshot.processes.length, 9);

		assert.equal(snapshot.counts.protected, 1);
		assert.equal(snapshot.counts["owned-live"], 1);
		assert.equal(snapshot.counts["owned-residual"], 0);
		assert.equal(snapshot.counts["ecosystem-service"], 2);
		assert.equal(snapshot.counts["unclaimed-agent"], 1);
		assert.equal(snapshot.counts["user-active-heavy"], 1);
		assert.equal(snapshot.counts["suspicious-anomaly"], 1);
		assert.equal(snapshot.counts["third-party"], 2);

		assert.equal(snapshot.residuals.length, 0);
		assert.equal(
			snapshot.processes.find((proc) => proc.pid === 500)?.category,
			"third-party",
			"the process that recycled a dead claim's PID must fall through to normal classification",
		);
		assert.equal(snapshot.residualClaims.length, 1);
		assert.equal(snapshot.residualClaims[0]?.pid, 500);
		assert.equal(snapshot.residualClaims[0]?.liveness, "pid-reused");
		assert.equal(snapshot.flags.userActiveHeavy[0]?.pid, 600);
		assert.equal(snapshot.flags.suspiciousAnomalies[0]?.pid, 750);
		assert.equal(snapshot.externalClaims.length, 1);
		assert.equal(
			snapshot.processes.find((proc) => proc.pid === 900)?.externalProvider,
			"test-provider",
		);
		assert.deepEqual(snapshot.listeningPorts, [
			{ port: 17493, pid: 300, protocol: "tcp", address: "127.0.0.1" },
		]);

		// Paths must resolve from the injected iduHome, never an import-time constant.
		assert.equal(existsSync(join(iduHome, "ecosystem", "hardware_profile.json")), true);
		assert.equal(existsSync(join(iduHome, "ecosystem", "sessions.jsonl")), true);
	} finally {
		rmSync(iduHome, { recursive: true, force: true });
	}
});

test("buildMachineStatusSnapshot keeps a recycled-PID claim residual without binding it to the live process", async () => {
	const iduHome = mkdtempSync(join(tmpdir(), "idu-pi-residual-claim-"));
	try {
		const claimed = baseIdentity(500, {
			startTime: "2026-12-06T09:05:00.000Z",
			exePath: "C:\\Tools\\dead-incarnation.exe",
		});
		const observed = baseIdentity(500, {
			startTime: "2026-12-06T11:00:00.000Z",
			exePath: "C:\\Tools\\dead-incarnation.exe",
		});
		registerSession(
			{ sessionId: "session-1", harness: "test", projectPath: "C:\\work\\demo" },
			{ iduHome, now: () => NOW_MS },
		);
		const claim = addClaim(
			{
				sessionId: "session-1",
				kind: "process",
				purpose: "dead incarnation",
				identity: claimed,
			},
			{ iduHome, now: () => NOW_MS },
		);

		const live = baseProcess({
			pid: 500,
			startTime: observed.startTime,
			exePath: observed.exePath,
			name: "dead-incarnation.exe",
			commandLine: "dead-incarnation.exe",
			hasWindow: false,
		});
		const snapshot = await buildMachineStatusSnapshot({
			iduHome,
			now: () => NOW_MS,
			currentUser: "tester",
			adapter: fakeAdapter({
				processes: [live],
				ports: [],
				identities: new Map([[500, observed]]),
			}),
			providers: [],
		});

		const classified = snapshot.processes.find((proc) => proc.pid === 500);
		assert.ok(classified);
		assert.notEqual(classified.category, "owned-residual");
		assert.equal(classified.isResidual, false);
		assert.equal(snapshot.counts["owned-residual"], 0);
		assert.equal(snapshot.residuals.length, 0);
		assert.equal(snapshot.residualClaims.length, 1);
		assert.equal(snapshot.residualClaims[0]?.claimId, claim.claimId);
		assert.equal(snapshot.residualClaims[0]?.liveness, "pid-reused");
	} finally {
		rmSync(iduHome, { recursive: true, force: true });
	}
});
