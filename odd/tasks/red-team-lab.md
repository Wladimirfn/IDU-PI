# Attacker agent in the lab

Objective: a free model attacks a disposable copy of the user's project, offline, and reports what it broke with proof. Stage 3 of 3 (1: `auto-tiers.md`, 2: `isolated-lab.md`).
Branch: `feat/red-team-lab`. Delivery: ask-on-risk. Tests: `node scripts/run-tests-isolated.mjs` after `npx tsc -p tsconfig.json`.

## Specs

- S1 "tengamos un hacker de agente que lo envie a romper el proyecto"; "luego el orquetador deja limpio doker". `--repo .` (MCP `repo: "."`) sends the agent against a copy of the current project in the same lab; everything is removed at the end.
- S2 "usa modelos gratis" (2026-12-10) replaces "eso no sera un libre". The project is still the user's ("es obvio que no puede llegar a libre si ya es un proyecto o compromete los datos del usuario"), so only free models that do not train on prompts may see it; a project pinned to `critico` is refused.
- S3 The copy holds the git-tracked files plus uncommitted and new ones; nothing git ignores. Files that hold keys or databases stay out, and secrets found inside other files are masked. The result says what was left out or masked. Nothing is mounted and the user's folder is never written.
- S4 Same isolation as stage 2: nothing from the project runs while the download exit is open, and its code and the agent live in separate containers.
- S5 The agent reports only what it proved: severity, file and line, the exact command, the observed output and a suggested fix.
- S6 "lo que no comparto es límites de memoria y tiempo": no caps.
- S7 README, help and the protocol skill describe it.

## Tasks

- T1 S3 `src/lab-project.ts`: file selection, masking and transfer, with tests. Route: inline.
- T2 S1,S2,S4,S5 lab, routing, dispatch and session record, with tests. Route: inline.
- T3 S7 docs and the `libre` audit slots on free models. Route: inline.
- T4 Real run against this repo, then independent verification (Risk: item 2, the user's code reaches a free model). Route: idu_delegate, non-Claude slot.

## Log

- L1 (2026-12-10) User: "abre e pr y merga y usa modelos gratis", answering that the attacker needed a paid OpenCode model and OpenCode Go was at its weekly limit.
- L2 Free models need no key, so the key gateway designed earlier is not built. The dedicated key stays unused.
