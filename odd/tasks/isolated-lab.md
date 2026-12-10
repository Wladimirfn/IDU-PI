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
- S9 "asegurarnos que tenga lo necesario para funcionar o que el agente siempre le de las herramientas": the lab prepares the tools and dependencies a project uses, says what is missing, and can run again with more tools.

Out of scope (assumption): paid models in the lab (they need a credential; stage 3), languages other than Node and Python, and bringing files back from the lab.

## Tasks

- T1 S2-S5 `src/lab.ts` and `src/lab-runner.ts`, with tests. Route: inline. Status: done.
- T2 S1,S5-S7 `delegate()`, tier routing, runner cleanup, CLI and MCP `repo`, `idu-pi lab`. Route: inline. Status: done.
- T3 S8 README, help, protocol skill. Route: inline. Status: done.
- T4 Real end-to-end run, then independent verification (Risk: item 2, sandbox; item 5, Docker). Route: idu_delegate, non-Claude slot. Status: done (fa0945e).

## Log

- L1 (2026-12-10) User, approving the trial's design: "me muestras la paguina de Hy4  y si constramos la etapa 2". Earlier requests are quoted in `auto-tiers.md` L2 and L3.
- L2 Trial with jonschlinkert/is-number: free `opencode/` models answer without a credential; a container on a normal bridge reaches the PC's port 445, so the agent needs an internal network plus an allowlist proxy; when the proxy died, opencode retried without end.
- L3 (2026-12-10) Real runs: is-number 111 pass (2 min 13 s, image build included); markupsafe 39 pass with pytest (56 s). From the code container of a live lab: no agent port open in 1-65535; internet, PC ports 445 and 5432, the Docker hosts' addresses and the proxy all blocked. Killing the lab process left nothing; killing its launcher too left 2 containers that `idu-pi lab clean` removed. The user's containers kept running.
- L4 (2026-12-10) Independent verification of 80fb950 (audit-5, run IDU-20261210122050-audit-5-wn0g): S1, S2, S4, S5, S6, S8 pass. Two blockers reproduced: (1) S3, pip ran the repo's `setup.py` while the download exit was open and it reached PyPI; (2) S7, `status` and the `worker_completed` notification carried result text without the notice.
- L5 Fix batch. While the exit is open nothing from the repo runs: Python requirements are read statically, only plain names pass and only wheels are fetched; the repo's own build runs offline after the exit is proven closed. Also found here: a repo's `.npmrc` can set `git=<program>` and npm runs it for a git dependency even with `--ignore-scripts` (reproduced), so that file is set aside during the download. The notice now lives on the run record. Also fixed: the download could start before its proxy listened (seen in a real run). Image moved to `node:24-slim`, 4.5 GB to 1.45 GB.
- L6 Evidence: a hostile repo combining `.npmrc` git, npm scripts, `setup.py`, `-e .`, `./sub` and a `file://` requirement ran nothing with the exit open. Real labs: is-number 111 pass, markupsafe 79 pass, records reports that `docopt` is missing. Known limit: Python packages published only as source are not installed.
- L7 (2026-12-10) Limited recheck of fa0945e (audit-5, run IDU-20261210124825-audit-5-15oy): pass on all four items, no blocker reproduced, nothing left in Docker but the image. Suite: 691 pass, 0 fail, 1 skipped. Pending: the user's decision on PR and merge.
- L8 (2026-12-10) User: "descarga y prueba este proyecto https://github.com/stablyai/orca.git". The first lab could not install it: the repo uses pnpm and the lab only ran npm. Fix: a reader takes the plain `name@version` entries for this machine from `pnpm-lock.yaml`, `pnpm store add` fetches them from an empty folder, and `pnpm install --offline` runs after the exit is closed. `pnpm fetch` was rejected: it fails on a lock file whose settings are missing, and Orca's own settings load a program (`pnpmfile: config/pnpmfile.cjs`). A hostile pnpm repo ran nothing with the exit open.
- L9 (2026-12-10) A lab on Orca hung because pnpm tried to reinstall from the internet before each script. Commands in the code container are now offline by default. Unattended rerun (IDU-20261210143906-explore-1-sbix): workspace build plus 205 test files, 1304 tests pass, 0 fail, in 4 min 8 s; nothing left in Docker. Suite: 692 pass, 0 fail, 1 skipped. Pending: the user's decision on PR and merge of `fix/lab-pnpm`.
- L10 (2026-12-10) User: "abre pr del arreglo devemos asegurarnos que tenga lo necesario para funcionar o que el agente siempre le de las herramientas". Added S9: the lab brings what the project needs. It detects Go and Rust by file name and adds them; covers pnpm, yarn, bun, native npm modules, source-only Python packages, Poetry, submodules and projects in subfolders; tells the agent what is installed and what failed; and takes extra Debian packages through `tools`, which the agent asks for with `MISSING TOOLS:`.
- L11 Real runs: cobra (Go) 429 pass; ripgrep (Rust) 1389; records 31, which failed before for a source-only package; express 1290; node.bcrypt.js compiled offline, 75; tomlkit 1516, submodule included. Attack on the new download step found a regression of this change: a lost backslash left `.npmrc` in place and npm ran the repo's program. Fixed, made to fail closed, and pinned with a test that runs the script. The repeated attack (npm, cargo config, build.rs, rust-toolchain, go.mod toolchain and tool, setup.py) ran nothing.
- L12 (2026-12-10) Verification of 6ef8e94: audit-5 stopped at the weekly quota of OpenCode Go; audit-3 ended in a malformed tool call before reporting, but its probes reproduced one failure: a submodule address with a line break put text chosen by the repo in the notes the agent reads. Fix: notes leave through their own channel and everything tools print is dropped; pinned by the test that runs the script. Recheck pending.
