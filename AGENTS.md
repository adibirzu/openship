# Project agent memory

This file is the project's committed home for project-intrinsic agent knowledge: build, test, release, architecture, and sharp-edge notes that should travel with the code.

- Add durable project-specific notes here as they are discovered through real work.

## Lint

`bun run lint` (root) fans out through turbo to every workspace; most workspaces
define `lint` as `tsc --noEmit`. CI (`.github/workflows/ci.yml`) does **not** run
it — it typechecks only `apps/api` and `apps/dashboard` directly, so workspace
lint scripts can rot without CI noticing. `packages/core/test/workspace-lint-scripts.test.ts`
guards part of that gap: it runs eslint against every flat config, but only reads
manifest strings for the rest, so it does not prove any workspace's lint script
actually runs. Run root lint before assuming a lint script works.

Two sharp edges it guards:

- `bun run <script>` falls back to a `$PATH` executable of the same name when the
  script is undefined, instead of failing the way `npm run` does. A missing
  `lint` script therefore runs some unrelated binary rather than erroring.
- `apps/email` is an orchestrator: `server/` and `client/` are nested independent
  bun installs (see its `postinstall`), not root workspaces.

## Maintaining this file

Keep this file for knowledge useful to almost every future agent session in this project.
Do not repeat what the codebase already shows; point to the authoritative file or command instead.
Prefer rewriting or pruning existing entries over appending new ones.
When updating this file, preserve this bar for all agents and keep entries concise.
