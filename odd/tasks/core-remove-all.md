# core remove --target all
Objective: let users uninstall the idu-pi fleet block from every CLI in one command. Branch: current worktree branch, no commits. Runner: node:test (`node scripts/run-tests-isolated.mjs`).

## Specs
- S1: `idu-pi core remove --target all [--dry-run] [--no-backup] [--json]` removes the `<!-- idu-pi:fleet -->` block from every file in `CORE_TARGETS` that carries it.
- S2: Add exported `removeFleetCoreBlockEverywhere(homeDir = homedir(), options: { dryRun?: boolean; backup?: boolean; now?: () => number } = {})` in `src/core-protocol.ts`, returning `CoreTargetRemoveResult[]` where `CoreTargetRemoveResult = { target: string; targetPath: string; action: "removed" | "skipped"; backupPath: string | null }`. It must reuse `removeFleetCoreBlock` and `resolveCoreTargetPath`, and de-duplicate shared paths exactly like `installFleetCoreBlockEverywhere` does (first alias in `CORE_TARGETS` order wins; later aliases of the same path are not listed).
- S3: A missing file, or a file without the block, is `"skipped"`: never created, never written, no backup, and its directory is never created.
- S4: `--dry-run` writes nothing and creates no backup, but reports `"removed"` for files that would change.
- S5: Text output: one line per result in the same format as `core install --target all` (`[dry-run] ` prefix, target padded to 12, action padded to 9, path, optional ` (backup: <path>)`). `--json` prints the result array.
- S6: `--target installed` stays install-only. The error for other subcommands must say that `--target all` works with `core install`, `core status` and `core remove`.
- S7: Update the usage/help text in `src/cli.ts` and the README section "### Bloque core del orquestador" to document `idu-pi core remove --target all`.
- S8: Tests go in `test/lightweight-core.test.ts`, using a temporary fake home passed as `homeDir`. They cover S2-S4: removal with backup, alias de-duplication, skipped files untouched, dry-run.

## Log
- L1 (user): "si podemos hacer ese ajuste pero deberia ver de forma aislada unas pruebas a los worker ejemplo si se pirden o no si hacen bien el trabajo"
