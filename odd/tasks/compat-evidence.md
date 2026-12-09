# Evidence-based harness compatibility
Objective: decide harness x model compatibility from cached real pings, with the static rules only as a fallback. Branch: `feat/compat-evidence`. Delivery: ask-on-risk. Runner: `npm test` (tsc + `node scripts/run-tests-isolated.mjs`).

## Specs
- S1 Ping. `pingHarnessModel` sends one real turn (`CANARY_MINIMAL_PROMPT`, "Reply with OK") to a harness with a model, using the same argv a read-only worker gets (`formatProfileFieldsForHarness` + `buildWorkerArgs`) and the worker env (`IDU_WORKER=true`, no delegation, Engram read-only). It passes when exit code is 0 and `extractSummaryOutcome` reports no protocol error, no anomaly and non-empty output, the same rule as the version canary. Timeout 45 s, process tree killed on timeout. Failures carry the reason and `errorClass` when known. No credential is read, copied, stored or printed.
- S2 Cache. Results live in `<IDU_HOME>/cache/harness-pings.json` (`{version:1, entries:{"<harness>|<provider/model>": {ok, reason?, errorClass?, checkedAt, durationMs}}}`), written atomically. A passing ping is trusted 24 h, a failing one 15 min, so a transient failure heals quickly. A corrupt or foreign file is ignored, never fatal.
- S3 Decision. `checkHarnessModelCompatibility` uses fresh evidence first: a fresh pass makes the pair compatible even if the static rules say no; a fresh failure makes it incompatible with the ping's reason. Without evidence the static rules decide as today. Every result says where it came from (`evidence: "ping" | "rules"`, plus `checkedAt` for pings). A rules-only rejection is labeled "sin verificar" with the hint to run `idu-pi fleet ping --model <m>`, instead of a flat INCOMPATIBLE.
- S4 Command. `idu-pi fleet ping --model <m> [--harnesses a,b] [--refresh] [--json]` pings every available harness (or the listed ones) concurrently, reuses fresh cache entries unless `--refresh`, and prints one line per harness: result, source, age, reason. Pings run only on this command and inside `fleet test-model`; nothing pings on its own (user: "dejalo manual").
- S5 test-model. `fleet test-model` pings an available harness that the static rules reject before excluding it, and tests it when the ping passes.
- S6 Readers. The TUI terminal picker, `fleet set-agent` and the optimizer report read the cache only (no pings) and show the source; help text and README document `fleet ping`.

## Tasks
- T1 S1-S2 ping + cache module with tests. Route: inline. Status: pending.
- T2 S3 compatibility decision reads evidence, with tests for pass-overrides-rules, fail-overrides-rules, no-evidence fallback. Route: inline. Status: pending.
- T3 S4-S6 `fleet ping`, test-model ping-before-exclude, TUI/set-agent labels, README and help. Route: inline. Status: pending.
- T4 Independent verifier (Risk: item 3, shared compatibility decision consumed by set-agent, TUI, test-model). Route: idu_delegate audit. Status: pending.

## Log
- L1 (user, earlier): "esto Tenías razón: el proveedor Command Code pasa con varios mas ejemplo con provedores que estan activos en pi o mcode o cmdc"
- L2 (user, 2026-12-09): "el 4 perfecto lo aplicamos." Accepted design: cached real pings, 24 h pass / 15 min fail TTL, rules as fallback, "sin verificar" label.
- L3 (user, 2026-12-09): "dejalo manual por que luego tendre un script modelestadno cada x tiempo es mejor manual nomas como esta siento que es mas problematico dejar que sea solo"
- L4: Map from explore-1: decision in src/fleets.ts:1086-1205; the remaining false INCOMPATIBLE comes from the "model not declared in opencode.jsonc / pi models.json" branch (fleets.ts:914-922, 969-974). Probe template: process-manager.ts:510-560 (version canary).
