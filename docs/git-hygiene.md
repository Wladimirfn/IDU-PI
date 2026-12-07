# Git hygiene for Idu-pi

Idu-pi separates source/templates from runtime state. Use this guide before committing new files.

## Versionable source

Commit these files when they change intentionally:

- `src/**` — TypeScript source.
- `test/**` — tests.
- `docs/**` and `README.md` — documentation.
- `package.json`, `pnpm-lock.yaml`, `tsconfig.json` — project metadata/tooling.
- `scripts/**` — repository tooling (protocol drift guard, repo-root leak guard, leak-guarded test runner, installers).
- `config/default-*.json` — legacy static templates kept for reference only (NOT read by `src/` at runtime).
- `skills-bundle/**` — canonical skill sources, mirrored byte-identical into `.pi/skills/` and `.agents/skills/`.
- `.agents/skills/**` — base skills shipped with this repo.
- `.idu/config/**` — non-runtime governance reference docs (runtime repo-local overrides only read `.idu/profiles.json` and `.idu/fleet`; global state lives under `~/.idu/`).

## Runtime or generated state: do not commit

These are ignored and should stay local/generated:

- `.env`, `.env.*` except `.env.example`.
- `dist/`, `.pi-lens/`, build/test output and caches (`.ruff_cache/`, `*.tsbuildinfo`, `*.cache`).
- `data/`, `reports/`, `logs/`, `artifacts/`, `tmp/`, `outputMode/`, `async/`, `subagent-artifacts/`, `.pi-subagents/`.
- `.codegraph/` index, `.commandcode/`, `.atl/` skill registry.
- `openspec/` and `.mcp/config.local.json` when used as local runtime/tooling state in this repo.
- Database files: `*.db`, `*.sqlite`, `*.sqlite3`.
- SDD output logs: `sdd-*-output.md`, and the generated code context `context.md`.
- `plan.md` and `.agent-notes/`.

## Project-local config

In the Idu-pi repo, bootstrap-generated project config is ignored:

- `config/project-core.json`
- `config/project-constitution.json`
- `config/project-blueprint.json`
- `config/project-flows.json`

The repo keeps only versionable templates:

- `config/default-core.json`
- `config/default-constitution.json`
- `config/default-blueprint.json`
- `config/default-flows.json`

For external projects, the team decides whether `config/project-core.json` and `config/project-constitution.json` are project truth and should be committed. If committed, Project Core still becomes authoritative only after human confirmation.

## Review commands

Before committing hygiene-sensitive changes:

```bash
git status --ignored
git ls-files
```

Check whether a path is ignored:

```bash
git check-ignore -v reports/test.json
git check-ignore -v .env
git check-ignore -v config/project-core.json
```

For tracked files that may match ignore rules, use `--no-index` to inspect ignore rules independent of tracking:

```bash
git check-ignore -v --no-index .pi/skills/jq/SKILL.md
git check-ignore -v --no-index .pi/settings.json
git check-ignore -v .atl/skill-registry.md
```

Expected behavior in this repo:

```text
.pi/skills/jq/SKILL.md            -> not ignored
.pi/settings.json                  -> ignored (Pi runtime state)
.atl/skill-registry.md             -> ignored (machine-local registry)
config/default-core.json           -> not ignored
config/project-core.json           -> ignored
reports/test.json                  -> ignored
.env                               -> ignored
```

## GitHub PR governance

All changes for `main` must go through a policy-compliant PR:

1. Create or select a GitHub issue for the work.
2. Add `status:approved` to the issue before opening the PR.
3. Use a branch name matching:

   ```text
   ^(feat|fix|chore|docs|style|refactor|perf|test|build|ci|revert)/[a-z0-9._-]+$
   ```

4. Open the PR with `Closes #N`, `Fixes #N`, or `Resolves #N` in the body.
5. Apply exactly one `type:*` label to the PR.
6. Wait for required checks:
   - `Validate PR policy`
   - `Build and diff check`

`main` is protected against force-push and deletion. Required checks run with strict branch status checks enabled.

### CI test gate

`Build and diff check` runs on GitHub Actions and must include:

```bash
corepack pnpm install --frozen-lockfile
corepack pnpm build
corepack pnpm test
git diff --check
```

The test suite must be hermetic: it cannot depend on a developer-local `.env`, Windows-only paths, or repo-local mutable state. Tests that need project config must create temporary state roots and inject explicit test env values. There is no database dependency: the harness keeps all state under `~/.idu`.

A useful local reproduction for CI portability is:

```bash
corepack pnpm test
```

The harness reads no user-configurable environment variables: everything comes from `~/.idu/config.json` and `~/.idu/profiles.json`. If a test fails only on a developer machine, the likely cause is a local `~/.idu` state file, an absolute user path, or shared generated files under the repo. Run `pnpm run test:repo-hygiene` to detect state leaking into the repo root.

### Failure recovery

- Missing or wrong PR issue: update the PR body with `Closes #N` and approve the issue with `status:approved`.
- Wrong branch name: create a compliant branch and push the same commits; do not force-push protected branches.
- Missing or multiple `type:*` labels: keep exactly one PR `type:*` label.
- CI-only test failures: reproduce with the env-unset command above, fix the test fixture or code path, then restore `corepack pnpm test` in CI. Do not hide non-hermetic tests by weakening the required check.
- Whitespace failures: run `git diff --check`, fix trailing whitespace/conflict markers, and restage explicit paths.

## Staging rule

Do not use `git add .`. Stage explicit paths, for example:

```bash
git add .gitignore docs/git-hygiene.md
```
