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
- L3 T1-T3 done: b0d1d43. Copy of this repo: 469 files, `.npmrc` left out, keys masked in 9 files, no mounts, internal network.
- L4 Attack 1 (DeepSeek free, 12 min, 56 commands) ended without a report: it asked for a web search nobody could approve. Those tools are now denied (7ee8f55). Its one lead, `--profile __proto__` crashing, was reproduced and fixed (b2658af).
- L5 Attacks 2 and 3 (Muse Ember free) returned zero tokens. Cause unknown: the same model answered a short prompt and the attacker prompt in between. Attack 2 was reported as completed with its own prompt as the result; fixed in b2658af, and attack 3 was reported as failed.
- L6 The three free models that do not train on prompts are at their free usage limit, so no attack has delivered a full report yet. T4 stays open.
- L7 Independent verification of b0d1d43 (`work-2`, paid, not Claude): 5 of 6 items pass. Blocker: a key in a UTF-16 file, or in any file with an early zero byte, travelled unmasked; some key file names were missed. This repo was not affected: its 11 binary files hold no key. Fixed: UTF-16 is masked, other binary files with a key stay home, files over 5 MB stay home, more names.
- L8 Advisories fixed in the same batch: naming a fleet, `IDU_FLEET` or a subfolder no longer unpins a `critico` project; nested projects and submodules left out are reported. Accepted: links are recreated as links inside the disposable container; `.key` files that are not keys stay home and are reported; a child session only records its parent and carries no context.
- L9 Recheck of be99a57 by the same verifier: blocker FIXED, pin FIXED, `resolveEffectiveFleet` equal to the base in 7 of 7 cases. Two leftovers, closed afterwards with tests and not reviewed again: `.yarnrc.yml` stays home (its token was not masked), and a repository nested inside a `critico` project is refused too.
- L10 The free limits stopped every attack, so the user authorized the lab to use the Command Code credential. Only its own key enters, through stdin, only with `--repo .`, and only into the agent container; the streamed output is masked by exact match. Found live: Node ignores `HTTPS_PROXY` without `NODE_USE_ENV_PROXY=1`, and `cmdc -p` stops at 100 turns by default. In the first working run the key was in neither the log nor `docker inspect`.
- L11 First complete attack (run IDU-20261210210336-explore-2-27jb, Command Code, DeepSeek V4.1 Flash, 18 min, 12 findings). Reproduced on Windows: a project `.idu/profiles.json` can name a program of the repo as the CLI, and delegating there runs it; a repo `.env` picks the arbitration server that receives the key; `core.fsmonitor` of a repo runs during `preflight`; a profile name with `..` moves the run files out of their folders; `wait --follow` prints the file a session names; `corpus capture` reads outside the sessions folder; glob backtracking (7 globs 1.9 s); two key shapes are not masked; `--profile` without a value crashes. Not reproduced on Windows: lost concurrent slots and bindings (6 of 6, 30 of 30). Not checked: lost deliveries, symlinks. The full report is in the run log.
