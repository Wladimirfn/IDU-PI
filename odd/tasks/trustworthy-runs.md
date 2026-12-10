# Runs an orchestrator can trust

Objective: a result says what really happened, a slot that cannot work is caught before the run, and a new agent can start without learning the fleet.
Branch: `feat/trustworthy-runs`, on top of `feat/red-team-lab`. Delivery: ask-on-risk. Tests: `node scripts/run-tests-isolated.mjs` after `npx tsc -p tsconfig.json`.

## Specs

- S1 "A veces no decía la verdad sobre un resultado. Dio por "completada" una respuesta vacía. [...] es el tipo de error que más me preocupa, porque yo decido según ese estado". A run that ended without a final message, or whose answer was cut by the model's length limit, says so in its result.
- S2 "Se entera tarde de los problemas. Por ejemplo, acepté un nivel de esfuerzo que el modelo gratis no admite y solo lo supe cuando falló la ejecución". Setting a slot and starting a run both ask OpenCode's local server which efforts the model accepts, use the nearest one and say so. No model is called.
- S3 "Es mucho para aprender. Hay muchos agentes, flotas, niveles y reglas. A un agente nuevo le costaría empezar". A role name is enough to delegate, and the guide opens with the few lines that cover ordinary use.
- S4 Out of scope: provider limits ("el primero depende de mi saldo").
- S5 No new role, slot or fleet is created.

## Tasks

- T1 S1 incomplete endings in `src/summary.ts`, record, result, with tests. Route: inline.
- T2 S2 effort in the ping and its cache key, set-agent and dispatch, with tests. Route: inline.
- T3 S3 role names as `profile`, short start in the protocol skill and README, with tests. Route: inline.

## Log

- L1 (2026-12-10) User: "perfecto estaria super seguir por ahi resolver los 3 puntos - A veces no decía la verdad sobre un resultado. Dio por "completada" una respuesta vacía. Ya está corregido, pero es el tipo de error que más me preocupa, porque yo decido según ese estado. - Se entera tarde de los problemas. Por ejemplo, acepté un nivel de esfuerzo que el modelo gratis no admite y solo lo supe cuando falló la ejecución. - Es mucho para aprender. Hay muchos agentes, flotas, niveles y reglas. A un agente nuevo le costaría empezar. el primero depende de mi saldo"
- L2 Evidence for S1: of 352 past `completed` runs with a log, 2 were empty (fixed in b2658af), 3 would fail today for leaked tool calls, and 7 OpenCode runs ended on a tool call with no final message. Some of those 7 had finished the work, others returned a note such as "Let me implement, starting with", so the ending is a warning, not a failure.
- L3 Evidence for S2: `~/.cache/opencode/models.json`, where idu-pi reads the efforts of a model, has not changed since 2026-09-22, so newer models have no known levels. Five logged failures say `Variant unavailable`.
- L4 T1 done: 1aea5ca. Replayed over the 352 past runs it marks the 7 of L2 and no other.
- L5 T2 done: 3580595. `opencode api GET /api/model` lists 650 models with their efforts in under a second and explains the five failures of L3. S2 was reworded from refusing to adjusting, as idu-pi already does for Command Code, and because model tests are manual by the user's decision. No current slot has an effort its model lacks.
- L6 T3: a bare role runs on its first slot; `set-agent` still needs the exact name. The protocol skill opens with "Start here".
- L7 A model that had never seen idu-pi (`audit` role, Gemini) read only "Start here" (238 words, the whole guide has over 3000) and wrote the right call. It named gaps: where `run_id` comes from, how to resume, whether a `fallback` needs another run. All closed. A refusal now prints its message without a stack trace.
- L8 Independent verification of 0eea8b4 (`work-2`): role names pass. Blocker: events quoted in the task were read as the worker's, because the log header carries the prompt; a quoted error could already turn a finished run into a failed one before this branch. Also `minimal` was missing and `off` (OpenCode's `none`) became `low`, and `video audit` / `web audit` refused a role. All fixed with tests; the replay still marks the same 7 runs. Known limit: an unfinished Codex or Command Code run is not marked, because no log of one was available to learn its shape.
- L9 Found while cleaning up: asking OpenCode about a project folder made its background server open that folder and start the user's MCP servers for it, and they stayed (5 direct children each). The question now uses a folder of idu-pi's own, waits until the list stops growing (0, 631, 650 models), closes the folder, and never turns on a server that is off. Measured on the real server: 20 children before and after. About 7 s, once a day.
- L10 Recheck of f7a3079 (`work-2`): quoted events FIXED, efforts FIXED, roles in the audits work. Left as it was before this branch: `web audit` does not say that an unknown profile does not exist. aeead74 (L9) came after that recheck and has its own tests and the measurement on the real server, but no independent review.
