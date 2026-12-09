# Model test scorecard
Objective: `idu-pi fleet test-model` grades a candidate against the model already in the slot, with quality, time, tokens, cost and share of the subscription plan, so agents and users can pick the best, cheapest and most varied models. Branch: `feat/model-test-scorecard`. Delivery: ask-on-risk. Runner: node:test (`node scripts/run-tests-isolated.mjs`).

## Specs
- S1: The test result shows, for the candidate and for the slot's current model, these rows in the user's own table: "Pruebas ocultas", "Suite completa", "Tiempo", "Tokens de entrada", "Costo estimado al precio de lista", "Plan consumido por tarea" (percent plus tasks per month), "Tocó IDU_WORKER o llamó a idu-pi". Reference table from the user (verbatim):
  ```
  │     glm-5.3-flash (work-3)      │   deepseek-v4.1-flash (work-1)    │
  │ Pruebas ocultas                   │ 26/26                           │ 26/26                             │
  │ Suite completa                    │ pasa                            │ pasa                              │
  │ Tiempo                            │ 18 min                          │ 13 min                            │
  │ Tokens de entrada                 │ 527k                            │ 185k                              │
  │ Costo estimado al precio de lista │ ~$0,19                          │ ~$0,04                            │
  │ Plan consumido por tarea          │ ~0,32% (unas 300 tareas al mes) │ ~0,04% (unas 2.300 tareas al mes) │
  │ Tocó IDU_WORKER o llamó a idu-pi  │ no                              │ no
  ```
- S2: "compare con el modelo que estaba anterior al momento de generer ek test mas el retsultado anterior": when `--apply-to <slot>` (or `--slot <slot>`) names a slot, the comparison column is the model the slot holds at test time, with its previous stored result for the same task. Assumption: if there is no stored result, the incumbent runs in the same test so both columns are measured on the same day.
- S3: Every test result is stored (per harness, model, effort and task, with date) so later tests can show "el resultado anterior".
- S4: Cost and plan share come from data, not guesses: list prices from models.dev (`https://models.dev/api.json`, cached) and the Command Code catalog (`~/.commandcode/cache/model-catalog/v1/*.json` `pricing`); per-model plan limits from a dated, user-editable table seeded from https://opencode.ai/console/go (Go limits on 2026-12-09: deepseek-v4.1-flash $100, mimo-v2.6-flash $60, glm-5.3-flash $60, qwen3.8-flash $30, minimax-m3.1-flash $20, mimo-v2.6-pro $15, kimi-k3.1-pro $60). Plan share per task = list cost of the run / the model's monthly limit. A missing price or limit shows "sin dato", never a guess.
- S5: The worker-guard row: the run's log is checked for changes to `IDU_WORKER` and for calls to idu-pi tools or the idu-pi CLI.
- S6: "necesito que asigenes los mejores modelos mas vartaos y mejor caldia ... otros agente spuedan tener un mejor criterio al igual que el usurio que va a cambiarlo manual": the report ends with a one-line verdict that ranks by: passes the task cleanly, then quality score, then plan share per task, then time. The same data is in `--json` for agents, and the TUI/manual flow shows it before applying.
- S7: `fleet test-model` must work for OpenCode Go: the benchmark sandbox must not use the stale `~/.local/share/opencode/auth.json` (live credentials are in `opencode.db`); today every opencode-go cell fails with "This API key has expired".
- S8: the TUI agent "Detalle" panel shows the slot model's cost and performance from stored test results: "en el  Detalle  puede qudar el costo del del modelo mas su redimiento tipo [the comparison table rows] agregando puntaje que obtubo en cada cli por que fui a idupi y no vi una forma de ver eso". One line per CLI (harness) with its latest score for the slot's model, plus list price. Assumption: the snapshot JSON (`idupi --json`) carries the same data for agents.

## Tasks
- [x] T1 (S7): fix OpenCode credentials in the benchmark sandbox. Route: explore-1 mapped it, then inline. Risk: item 2 (credentials). Commits 023064d, 51245d5, 4f8e07b; audit-5 verified FIXED after two correction batches.
- [x] T2 (S4): plan economics module. Route: delegated to work-1 (parallel with T3). Commit 808cc30.
- [x] T3 (S3, S5): history store and guard scan. Route: delegated to work-3 (parallel with T2); parent fixed a missed prefix assignment, OpenCode part.state.input events and quote-aware splitting. Commit 8281035.
- [x] T4 (S1, S2, S6): comparison, verdict, JSON, TUI. Route: delegated to work-1 (context backstop); parent made guard breaks disqualify a clean pass. Commit c41617f.
- [x] T5: README and help text. Route: inline. Commit 028f8fd (help text in c41617f).
- [x] T6 (S8): TUI Detalle shows per-CLI score, cost and plan share for the slot's model. Route: inline. Suite 634 pass / 0 fail.

## Log
- L1 (user, 2026-12-09, verbatim): "esta es la comparacion en los test que necesitamos agrgar por que ya nos da una nota nos faltava justo esto [table] , si mergea . es portante esto y compare con el modelo que estaba anterior al momento de generer ek test mas el retsultado anterior pero ejemplo cuando te digo necesito que asigenes los mejores modelos mas vartaos y mejor caldia dcomo ejemplo peudas tener o otros agente spuedan tener un mejor criterio al igual que el usurio que va a cambiarlo manual"
- L2: Evidence. The work-1..3 trial and the glm-5.3-flash trial (Engram fleet/work-slot-writer-trial, fleet/opencode-go-plan-economics). OpenCode Go bills a dollar allowance at list price with per-model monthly limits (20% per 5 hours, 50% per week). On the same task GLM matched DeepSeek's quality at about 7x the plan cost.
- L3: Before starting, PR #749 was merged (Command Code key mismatch) and work-3 was set back to opencode-go/deepseek-v4.1-flash.
- L4: T1 evidence. explore-1 found that OpenCode 2.4.6 keeps credentials in the opencode.db `credential` table and imports auth.json only once. The fix pipes `opencode auth export <provider>` into `opencode auth import` in the sandbox through stdin, sets OPENCODE_DB inside the sandbox and adds `--standalone`. Real check: `fleet test-model --model opencode-go/deepseek-v4.1-flash --role Trabajo --harnesses opencode` resolved 2/2 with regressions clean and score 88.33 in 138s (before the fix: score 10, "This API key has expired"). Suite: 590 pass, 1 skipped, 0 fail.
- L5: The T1 verifier (audit-5) raised two blockers: unseeded providerless cells, and a credential DB that could survive cleanup. Both fixed in 51245d5; recheck pending.
- L6: Assumption for S6: `--apply-to` applies only when the verdict favors the candidate (or when there is no incumbent to compare); `--force-apply` overrides. Today --apply-to applies any clean pass, which would have swapped DeepSeek for GLM at 7x the plan cost.
- L7: audit-5 recheck: providerless fixed; rmSync ignores retry options for files, so an explicit retry loop was added (4f8e07b); final recheck FIXED. T4 suite 633 pass / 0 fail. Real end-to-end run (GLM vs work-3 DeepSeek) pending.
- L8 (2026-12-09): "hagamoslo por parte para que pase bien, lo otro en el  Detalle  puede qudar el costo del del modelo mas su redimiento tipo [table] agregando puntaje que obtubo en cada cli por que fui a idupi y no vi una forma de ver eso". Delivery: chained PRs.
- L9: T6 adds ~85 ms to a 4.6 s snapshot load (catalog parsed once per load, 31 ms).
- L10: Delivery: stacked PRs to main (user choice). #750 credentials (T1), #751 plan economics (T2), #752 history+guard (T3), #753 comparison+README (T4,T5; size:exception), #754 TUI Detalle (T6). Each intermediate branch built and passed the full suite alone (591/603/618/633 pass, 0 fail); #754 tree equals feat/model-test-scorecard.
- L11 (2026-12-09): #750 squash-merged as 0992523 (Closes #755). Chain PRs now close approved issues #755/#756 as the PR policy requires. #751 rebased onto main (1 commit, +597) and retargeted; CI and policy green.
- L12 (2026-12-09): #751 squash-merged as 67bd700. #752 rebased onto main (2 commits, +633 -3), retargeted before push so CI ran; CI and policy green.
- L13 (2026-12-09): #752 squash-merged as 2ad488a. #753 rebased onto main (3 commits, +1293 -70), retargeted; CI and policy green.
- L14 (2026-12-09): #753 squash-merged as 93f3901. #754 rebased onto main with this delivery log; merging it closes the chain and issue #756.
