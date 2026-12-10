# Runs an orchestrator can trust

Objective: a result says what really happened, a slot that cannot work is caught before the run, and a new agent can start without learning the fleet.
Branch: `feat/trustworthy-runs`, on top of `feat/red-team-lab`. Delivery: ask-on-risk. Tests: `node scripts/run-tests-isolated.mjs` after `npx tsc -p tsconfig.json`.

## Specs

- S1 "A veces no decía la verdad sobre un resultado. Dio por "completada" una respuesta vacía. [...] es el tipo de error que más me preocupa, porque yo decido según ese estado". A run that ended without a final message, or whose answer was cut by the model's length limit, says so in its result.
- S2 "Se entera tarde de los problemas. Por ejemplo, acepté un nivel de esfuerzo que el modelo gratis no admite y solo lo supe cuando falló la ejecución". Setting a slot tries the model with the effort the slot will use, and a known refusal stops a run before it starts and names the fix.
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
