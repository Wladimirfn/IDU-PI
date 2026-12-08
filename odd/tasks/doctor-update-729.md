# doctor-update-729 — unified doctor and update across the toolchain (#729)

Objective: one command reports what is installed, where, which version and whether an update exists; one command applies the right update mechanism per source and verifies it.
Branch: `feat/doctor-update-729`. Delivery: single PR closing #729. Test runner: `node scripts/run-tests-isolated.mjs` (node:test, compiled by tsc).

## Specs

- S1 (issue proposal 1): "`idu-pi doctor [--json]`: tabla por herramienta con `path`, `version`, `source` (go module / npm / repo local) y `updateAvailable`."
- S2 (AC): "`idu-pi doctor --json` devuelve una entrada por herramienta con `path`, `version`, `source`, `latest` y `needsRestart`."
- S3 (AC): "En Windows, `doctor` detecta el `engram.exe` instalado fuera de GOPATH y **no** sugiere un `go install` que generaría un duplicado."
- S4 (proposal 2): "`idu-pi update [--all | --idupi | --gentle-ai | --engram]`: aplica el mecanismo correcto para cada fuente y valida la versión resultante."
- S5 (AC): "`idu-pi update` sobre un repo local limpio hace fast-forward + build y verifica la versión después."
- S6 (proposal 3): "Exponer las acciones humanas pendientes (`needsRestart`) como estado explícito en vez de texto suelto."
- S7 (AC): "`--version` (o `-V`) imprime la versión y sale con código 0 en `idu-pi` e `idupi`." Already shipped in #736.
- S8 (from #731 proposal 3, deferred to this issue): "En `idu-pi update`, mostrar un resumen de cambios entre la versión instalada y la nueva."

Assumptions (marked): Go tools are updated with `go install <module from go version -m>@latest`, with `GOBIN` set to the directory of the binary that actually runs, so nothing is duplicated. `latest` for Go tools comes from the GitHub releases API of the module's repository; doctor stays read-only (`git ls-remote`, no fetch).

## Tasks

| ID | Specs | Route | Status | Evidence |
| --- | --- | --- | --- | --- |
| T1 | S1-S3, S6 | inline | done | src/doctor.ts; test/doctor-update.test.ts (4 doctor cases + CLI) |
| T2 | S4-S6, S8 | inline | done | src/update.ts; real temp git repos for ff + build + verify, fake Go installs |
| T3 | S1-S8 docs/help | inline | done | README, CLI help |

## Log

- L1 (2026-12-08, issue #729 body, verbatim in GitHub): unified doctor and update across heterogeneous toolchain.
- L2 (2026-12-08, user): "si vamos y cerramos cada pr" / "si" to labeling and merging each PR.
- L3: risk item 5 (installers/update): independent verification before merge.
- L4: full suite 532/532, CI gates pass locally. Smoke on this machine: doctor shows gentle-ai 5.1.0 -> 5.2.0 available and engram outside GOPATH with the GOBIN update; `update --engram --dry-run` plans `GOBIN=<engram dir> go install ...@latest`.
- L5: RED not observed separately: tests and code were written in the same pass (new module, no prior behavior).
- L6: independent audit (audit-5, opencode kimi-k3.1-pro) verdict partial: nested git root accepted, untracked files ignored by the dirty guard, Windows .cmd shims not spawnable, Go --version exit status ignored, no change summary for Go tools. All fixed with regression tests (13/13); suite 535 pass / 0 fail. gentle-pi `latest` stays null by design (linked from its own checkout).
