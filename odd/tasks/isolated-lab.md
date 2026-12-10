# Isolated lab for downloaded repos (stage 2 of data tiers)

Objective: a `libre` model downloads a public repo, runs it and reports, inside Docker containers that cannot reach the user's PC, network or credentials, and that disappear when the task ends.
Branch: `feat/isolated-lab`. Delivery: ask-on-risk. Tests: `node scripts/run-tests-isolated.mjs` after `npx tsc -p tsconfig.json`.

## Specs

- S1 "dice descargare x proyecto, toma a un modelo del perfil libre lo abre en un contenedor de doquer con el git descargado lo hace correr y espera el resultado". Entry points: `idu_delegate` `repo` and `idu-pi delegate "<task>" --repo <url>`.
- S2 "el agente y el código descargado van separados": two containers. The agent container holds no credential, no host mount and no Docker socket.
- S3 The downloaded code never runs with a way out: no internet, no user PC, no local network. While downloading, only the repo host and the npm and PyPI registries are reachable. The agent reaches only the model server.
- S4 "luego el orquetador deja limpio doker": everything the run created is removed when it ends, also on failure or when the run is killed; leftovers of dead runs are removed by the next lab or `idu-pi lab clean`. The user's own containers are never touched.
- S5 "lo que no comparto es límites de memoria y tiempo": no memory, idle or time cap. If a container the run depends on dies, the run fails at once with a clear message instead of retrying forever.
- S6 `libre` outside the lab stays refused. A task text holding a secret, context files, or a session are refused with `repo`.
- S7 What comes back is marked as untrusted text, because a hostile repo can write instructions for the orchestrator.
- S8 README, help and the protocol skill say when to use it.

Out of scope (assumption): paid models in the lab (they need a credential; stage 3), languages other than Node and Python, and bringing files back from the lab.

## Tasks

- T1 S2-S5 `src/lab.ts` and `src/lab-runner.ts`, with tests. Route: inline. Status: done.
- T2 S1,S5-S7 `delegate()`, tier routing, runner cleanup, CLI and MCP `repo`, `idu-pi lab`. Route: inline. Status: done.
- T3 S8 README, help, protocol skill. Route: inline. Status: done.
- T4 Real end-to-end run, then independent verification (Risk: item 2, sandbox; item 5, Docker). Route: idu_delegate, non-Claude slot. Status: pending.

## Log

- L1 (2026-12-10) User, approving the trial's design: "me muestras la paguina de Hy4  y si constramos la etapa 2". Earlier requests are quoted in `auto-tiers.md` L2 and L3.
- L2 Trial with jonschlinkert/is-number: free `opencode/` models answer without a credential; a container on a normal bridge reaches the PC's port 445, so the agent needs an internal network plus an allowlist proxy; when the proxy died, opencode retried without end.
- L3 (2026-12-10) Real runs: is-number 111 pass (2 min 13 s, image build included); markupsafe 39 pass with pytest (56 s). From the code container of a live lab: no agent port open in 1-65535; internet, PC ports 445 and 5432, the Docker hosts' addresses and the proxy all blocked. Killing the lab process left nothing; killing its launcher too left 2 containers that `idu-pi lab clean` removed. The user's containers kept running.
