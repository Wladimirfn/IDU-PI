# Quota-aware dispatch

Objective: check an account before delegating and move the run to another slot of the same role and data tier when that account is exhausted.
Branch: `feat/quota-aware-dispatch`. Delivery: ask-on-risk. Tests: `node scripts/run-tests-isolated.mjs` after `npx tsc -p tsconfig.json`.

## Specs

- S1 Agreed proposal: "revisar la cuota antes de delegar y pasar solo a otro proveedor del mismo nivel de datos". Automatic, no questions. The result says which slot it left, which one it took and why.
- S2 Candidates: same fleet, same role, same permissions, a model the run's tier allows. A run on a paid model never moves to a free one ("es obvio que no puede llegar a libre si ya es un proyecto o compromete los datos del usuario"). It never moves to the Claude harness: that plan is the orchestrator's own (user's cost rule).
- S3 An exhausted or blocked account is left whenever another slot can take the run. Without one, dispatch refuses before spending anything and says when the account resets.
- S4 An account with 5% or less left is also avoided, but if nobody else can take the run it goes ahead (assumption: runs died halfway on nearly empty plans).
- S5 Checking must not spend quota: only the sources that answer over HTTP (Command Code, Codex) are read live, cached ten minutes. Claude and Antigravity need a model call, so only their last reading is used; a low reading stays true until its window resets.
- S6 An account is the provider that bills it: OpenCode Go, OpenCode's free models and Command Code behind Pi are told apart or joined accordingly. A weekly or monthly limit is remembered for 6 hours, not 15 minutes.
- S7 A resumed, forked or child session never changes slot, the lab is not affected, and `--no-rules` turns all this off. A failed check never stops a delegation.
- S8 README, help and the protocol skill describe it.

## Tasks

- T1 S6 account keys and breaker duration in `src/remediations.ts`, with tests. Route: inline.
- T2 S1-S5 `src/slot-availability.ts` with tests. Route: inline.
- T3 S1,S3,S7 `delegate()`, run record and result, with an end-to-end test. Route: inline.
- T4 S8 docs. Route: inline.
- T5 Independent verification (Risk: item 2, the model that sees the data changes by itself; item 3, shared delegate). Route: idu_delegate, non-Claude slot.

## Log

- L1 (2026-12-10) User, to "¿Mergeo el #772 y sigo en ese orden?" (quota check first, then the attacker agent): "si hazlo porfavor"
- L2 Evidence: OpenCode Go reached its weekly limit during an audit at 15:32 UTC. Its breaker lasted 15 minutes, so at 16:00 another session paid for the same failure. The breaker key was `opencode:default`, which also blocks OpenCode's free models, a different account.
- L3 T1-T4 done. Suite: 702 pass, 0 fail, 2 skipped. Real accounts: the first run on `audit-5` hit the weekly limit and recorded it for 6 hours; the second moved `audit-5 → audit-1` by itself and completed.
- L4 Verification of dea547e (work-2): data safety, dispatch, breaker time and existing behaviour PASS. Two blockers, fixed: a provider used through OpenCode shared the account of another CLI's subscription; a damaged cache with non-numeric values could block or move a run. Also fixed from its advisories: one unreadable slot cancelled the change for the whole fleet. Kept on purpose: `commandcode/x` through OpenCode is Command Code's plan (S6). Recheck limited to these pending.
- L5 Recheck of 7166fca (work-2): both blockers FIXED, unreadable slots are skipped, data safety without regressions. Suite: 703 pass, 0 fail, 2 skipped. Accepted residual: a hand-edited cache whose windows are a list is still read. T1-T5 done; PR pending the user's approval.
