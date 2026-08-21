import { existsSync, readFileSync, readdirSync } from "node:fs";
import { join, resolve } from "node:path";

import { describe, expect, it } from "vitest";

// `bun run lint` at the repo root fans out through turbo to every workspace, but
// CI only ever typechecks apps/api and apps/dashboard directly - the root lint
// command itself is never exercised there. Four workspace lint scripts rotted
// unnoticed behind that gap and blocked every commit that ran the pre-commit
// hook:
//
//   - apps/web + apps/dashboard ran `next lint`, removed in Next 16.
//   - apps/email delegated to server, which had no `lint` script at all, so
//     `bun run lint` fell through to whatever `lint` sat on $PATH (on a machine
//     with the Android SDK installed: the Android linter).
//   - apps/email/client's eslint.config.ts re-exported `@zero/eslint-config`,
//     a package that has never existed in this repo.
//
// These live in packages/core because the wiring they guard is repo-wide rather
// than owned by any one app, and core is the shared workspace that runs vitest.

const REPO_ROOT = resolve(__dirname, "../../..");

type Manifest = {
  name?: string;
  scripts?: Record<string, string>;
  dependencies?: Record<string, string>;
  devDependencies?: Record<string, string>;
};

function readManifest(dir: string): Manifest | null {
  const file = join(dir, "package.json");
  if (!existsSync(file)) return null;
  return JSON.parse(readFileSync(file, "utf8")) as Manifest;
}

function workspaceDirs(): string[] {
  return ["apps", "packages"].flatMap((group) => {
    const groupDir = join(REPO_ROOT, group);
    if (!existsSync(groupDir)) return [];
    return readdirSync(groupDir, { withFileTypes: true })
      .filter((entry) => entry.isDirectory())
      .map((entry) => join(groupDir, entry.name))
      .filter((dir) => existsSync(join(dir, "package.json")));
  });
}

const workspaces = workspaceDirs().map((dir) => ({ dir, manifest: readManifest(dir)! }));

describe("workspace lint scripts", () => {
  it("finds every workspace", () => {
    expect(workspaces.length).toBeGreaterThan(0);
  });

  it("no workspace invokes `next lint`, removed in Next 16", () => {
    const offenders = workspaces
      .filter(({ manifest }) => /\bnext\s+lint\b/.test(manifest.scripts?.lint ?? ""))
      .map(({ manifest }) => manifest.name);

    expect(offenders).toEqual([]);
  });

  // A missing script is the dangerous case: `bun run <name>` silently falls back
  // to a $PATH executable of the same name instead of failing loudly the way npm
  // would.
  it("every `cd <dir> && bun run <script>` delegation targets a script that exists", () => {
    const broken: string[] = [];

    for (const { dir, manifest } of workspaces) {
      for (const [scriptName, body] of Object.entries(manifest.scripts ?? {})) {
        const delegations = body.matchAll(/cd\s+([\w./-]+)\s*&&\s*bun\s+run\s+([\w:-]+)/g);

        for (const [, targetDir, targetScript] of delegations) {
          const target = readManifest(join(dir, targetDir));
          if (!target) {
            broken.push(`${manifest.name}#${scriptName} -> missing package at ${targetDir}`);
            continue;
          }
          if (!target.scripts?.[targetScript]) {
            broken.push(
              `${manifest.name}#${scriptName} -> ${targetDir} has no "${targetScript}" script`,
            );
          }
        }
      }
    }

    expect(broken).toEqual([]);
  });

  it("every eslint flat config imports only declared dependencies", () => {
    const broken: string[] = [];

    // apps/email keeps its client and server as nested installs rather than root
    // workspaces, so walk one level below each workspace too.
    const candidates = workspaces.flatMap(({ dir }) => [
      dir,
      ...readdirSync(dir, { withFileTypes: true })
        .filter((entry) => entry.isDirectory() && entry.name !== "node_modules")
        .map((entry) => join(dir, entry.name)),
    ]);

    for (const dir of candidates) {
      const config = ["eslint.config.ts", "eslint.config.js", "eslint.config.mjs"]
        .map((name) => join(dir, name))
        .find((file) => existsSync(file));
      if (!config) continue;

      const manifest = readManifest(dir);
      const declared = new Set([
        ...Object.keys(manifest?.dependencies ?? {}),
        ...Object.keys(manifest?.devDependencies ?? {}),
      ]);

      const source = readFileSync(config, "utf8");
      for (const [, specifier] of source.matchAll(/^\s*import\s[^'"]*['"]([^'"]+)['"]/gm)) {
        if (specifier.startsWith(".") || specifier.startsWith("node:")) continue;

        const pkg = specifier.startsWith("@")
          ? specifier.split("/").slice(0, 2).join("/")
          : specifier.split("/")[0];

        if (!declared.has(pkg)) {
          broken.push(`${config.replace(`${REPO_ROOT}/`, "")} imports undeclared "${pkg}"`);
        }
      }
    }

    expect(broken).toEqual([]);
  });
});
