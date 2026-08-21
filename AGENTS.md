# Project agent memory

This file is the project's committed home for project-intrinsic agent knowledge: build, test, release, architecture, and sharp-edge notes that should travel with the code.

## Toolchain

Bun-only monorepo (`packageManager: bun@…` in `package.json`; `bun.lock` is the sole lockfile, and
there is no `pnpm-lock.yaml`/`package-lock.json` despite `pnpm-workspace.yaml` listing the workspaces).
Install with `bun install --frozen-lockfile`; if `bun` is not on PATH, `npx bun@<pinned version> install`
works and leaves the repo clean. Installing rewrites `apps/email/*/bun.lock` — revert that churn before
committing.

Per-package scripts are the source of truth (`turbo run test` / `turbo run lint` at the root):
`lint` is `tsc --noEmit`, `test` is `vitest run`. A single suite: `cd apps/api && npx vitest run <path>`.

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

## Health probes

Three distinct surfaces, deliberately not interchangeable — see
`apps/api/src/modules/health/` and `apps/web/content/docs/api/health.mdx`:

- `GET /api/health` — liveness. A constant 200; drives *restart* policy (both compose files' container
  healthcheck). Must stay dependency-free: failing it on an outage makes an orchestrator restart a
  healthy process.
- `GET /api/health/ready` — readiness. Probes Postgres always and Redis only when `REDIS_REQUIRED`;
  drives *load-balancer pool membership*. Public, so its 503 body names the failing dependency and
  never echoes driver errors.
- `GET /api/system/health` — deep rollup for `openship doctor`; internal-token-gated, carries the
  detailed diagnosis.

## Maintaining this file

Keep this file for knowledge useful to almost every future agent session in this project.
Do not repeat what the codebase already shows; point to the authoritative file or command instead.
Prefer rewriting or pruning existing entries over appending new ones.
When updating this file, preserve this bar for all agents and keep entries concise.
