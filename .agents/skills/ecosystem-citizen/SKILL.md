---
name: ecosystem-citizen
description: |
  Universal machine-ecosystem discipline for every agent, worker and CLI that
  spawns processes, binds ports, downloads data, or leaves artifacts behind.
  Triggers: "spawn a server", "download a model", "run a build", "claim a port",
  "clean up my processes", "machine status", "machine reap", "who is using this
  port", or any long-running local work. Teaches the check-in/check-out
  handshake, claim leases, volume roles, hardlink-safe package stores, yielding
  to the human, and the strict three-tier memory hygiene that keeps raw PIDs out
  of durable memory.
category: development
risk: safe
source: project
date_added: "2026-12-06"
---

# Ecosystem Citizen

> **Audience**: every agent that runs on a shared machine, and every worker
> delegated to one.
> **Rule**: you are a guest. Own what you start, release what you own, and never
> make the machine unreadable for the next agent or the human in front of it.

## 1. Automatic handshake (check-in / check-out)

The machine ecosystem already exists before you arrive and must stay healthy
after you leave.

- **Check in** at the start of substantial local work: run the status tool once
  (`idu_machine_inspect(action: "status")`, or `idu-pi machine status`) so the machine knows which
  session is active and what it owns.
- **Check out** when the work ends: release every claim you opened
  (`idu_machine_lease` with `action: "release"` and no `claim_id`, or
  `idu-pi machine release --session <id> --all`).
- A handshake piggybacks on `idu_project(action: "status" | "preflight")`; do not skip it to
  "save tokens". It is two cheap registry appends.

## 2. Claim before you spawn, download, bind, or write

Ownership is not inferred. It is declared.

| Before you... | Claim this | Why |
|---|---|---|
| Spawn a server or long-lived process | `kind: "process"` with `pid` | If the session dies, the process is a known residual, not a mystery |
| Bind a port (dev server, MCP, preview) | `kind: "port"` with `port` | Two agents must never fight over the same port silently |
| Download a model, dataset, or archive | `kind: "artifact"` with `path` | Large files are left over; the claim makes cleanup decideable |
| Generate build output worth keeping | `kind: "artifact"` with `regenerable: true` | Marks it as cheap to delete, expensive to rebuild |
| Run a build daemon (Gradle, Nx, etc.) | `kind: "process"` with `stop_hint` | A whitelisted stop hint lets a safe reap shut it down gracefully |

When the work is done, release the claim. An unreleased claim is the machine
equivalent of leaving a suitcase in the hallway.

## 3. Respect volume roles

The hardware profile assigns every volume a role. Use the role, never a hardcoded
drive letter:

- **`primary_os`**: the OS volume. Never fill it with scratch data.
- **`fast_scratch`**: high-speed temporary space. Put scratch dirs, model caches
  for experiments, and intermediate renders here. Treat everything on it as
  regenerable.
- **`cold_vault`**: durable, slower storage. Put final artifacts, long-term
  datasets, and archives here. Never use it as scratch.

Read the roles from `idu_machine_inspect(action: "status")` (`hardware.volumeRoles`) or
`idu-pi machine probe`. If a role is unassigned, ask; do not guess.

## 4. Hardlink safety for package stores

`pnpm` and `uv` hardlink package files from their stores into projects. Copying
a project across volumes, or moving the store to another volume, silently breaks
those links and duplicates gigabytes.

- Keep the package store on the **same volume** as the projects it serves.
- Never copy a project directory between volumes while a store-managed
  `node_modules`/`.venv` exists; reinstall instead.
- Never run `pnpm store prune`, `pnpm store path --force`, or a `uv` cache move
  as part of "cleanup" unless the human asked for it.
- Prefer a fresh install over a cross-volume copy whenever a build misbehaves
  after a move.

## 5. Yield to the human

The classifier marks foreground applications that are using significant
resources as `user-active-heavy`. That is a hard stop for reclamation:

- Never plan, request, or apply a reap against `user-active-heavy`.
- If the machine is under memory pressure and a human application is the cause,
  report it and continue; do not "fix" it by killing their editor or game.
- Do the same for `protected`, `ecosystem-service`, live `owned-live` claims, and
  other users' processes. None of them are yours.

## 6. Three-tier memory hygiene

Write the right fact at the right tier. This is the difference between memory
that helps a future session and memory that poisons it.

| Tier | Location | Put here | Never put here |
|---|---|---|---|
| **1. Machine state** | `~/.idu/ecosystem/` (owned by idu-pi) | Registry, probe caches, reap plans. Read-only for you | Hand edits, agent notes |
| **2. Decision ledger** | `~/.idu/decisions.jsonl` | Durable decisions, their rationale, and reap audits | Logs, dumps, transient state |
| **3. Curated memory** | Engram, topic prefix `ecosystem/*` | Stable, reusable conclusions: volume roles, known services, recurring pitfalls | Raw process tables, one-off debugging output |

**Never** write raw PIDs, `ps`/`tasklist` dumps, full command lines, environment
variables, or secrets into Engram or the decision ledger. PIDs are recycled; a
stored PID is wrong information that looks authoritative. Store the *conclusion*
("voicebox listens on 17493 and is owned by the human's session") instead.

## 7. Reclamation is two-phase, always

- `machine reap --plan` returns an expiring token with candidates. It kills
  nothing.
- `machine reap --apply <token>` revalidates every target against live identity
  and classification, then walks the ladder: whitelisted stop hint, graceful
  stop, force tree kill.
- Non-residual scopes (`unclaimed`, `third-party`, `anomaly`) require explicit
  per-target `--include` IDs. Never widen a plan by default.
- If a plan is expired, unknown, or minted by another session, re-plan. Never
  hand-edit the plan file or reuse a token.

## 8. Quick reference

```bash
idu-pi machine status [--json] [--fresh]
idu-pi machine claim --session <id> --kind <process|port|artifact> --purpose <text>
idu-pi machine heartbeat --session <id>
idu-pi machine release --session <id> [--claim-id <id> | --all]
idu-pi machine reap --plan [--scope <residual|unclaimed|third-party|anomaly>]
idu-pi machine reap --apply <token> [--include <id1,id2>]
```

MCP equivalents: `idu_machine_inspect` (`status`, `reap_plan`, `disk_map`,
`disk_query`, `startup_audit`), `idu_machine_lease` (`register`, `claim`,
`heartbeat`, `release`), and `idu_machine_reap` (`apply`, `disk_apply`).
`idu_machine_inspect(action: "reap_plan")` is read-only and safe to call at any
time; `idu_machine_reap` is the only destructive tool in the surface and must
follow the rules above.
