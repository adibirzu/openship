import { spawnSync } from "node:child_process";
import { existsSync, readFileSync, readdirSync } from "node:fs";
import { join, resolve } from "node:path";

import { describe, expect, it } from "vitest";

// `bun run lint` at the repo root fans out through turbo to every workspace, but
// CI only ever typechecks apps/api and apps/dashboard directly - the root lint
// command itself is never exercised there. Four workspace lint scripts rotted
// unnoticed behind that gap and broke every commit gate that did run root lint
// (this repo ships no pre-commit hook of its own - see .githooks):
//
//   - apps/web + apps/dashboard ran `next lint`, removed in Next 16.
//   - apps/email delegated to server, which had no `lint` script at all, so
//     `bun run lint` fell through to whatever `lint` sat on $PATH (on a machine
//     with the Android SDK installed: the Android linter).
//   - apps/email/client's eslint.config.ts re-exported `@zero/eslint-config`,
//     a package that has never existed in this repo, so `eslint .` aborted
//     before linting a single file.
//
// These live in packages/core because the wiring they guard is repo-wide rather
// than owned by any one app, and core is the shared workspace that runs vitest.

const REPO_ROOT = resolve(__dirname, "../../..");

const ESLINT_TIMEOUT_MS = 120_000;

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

function childDirs(dir: string): string[] {
  return readdirSync(dir, { withFileTypes: true })
    .filter((entry) => entry.isDirectory() && entry.name !== "node_modules")
    .map((entry) => join(dir, entry.name));
}

// The root manifest is scanned alongside the workspaces because it carries five
// `bun run --cwd <dir> <script>` delegations of its own.
function workspaceDirs(): string[] {
  const groups = ["apps", "packages"].flatMap((group) => {
    const groupDir = join(REPO_ROOT, group);
    if (!existsSync(groupDir)) return [];
    return childDirs(groupDir).filter((dir) => existsSync(join(dir, "package.json")));
  });

  return [REPO_ROOT, ...groups];
}

const workspaces = workspaceDirs().map((dir) => ({ dir, manifest: readManifest(dir)! }));

// Both shapes of cross-package delegation used in this repo.
const DELEGATION_PATTERNS = [
  /cd\s+([\w./-]+)\s*&&\s*bun\s+run\s+([\w:-]+)/g,
  /bun\s+run\s+--cwd\s+([\w./-]+)\s+([\w:-]+)/g,
];

// apps/email keeps its client and server as nested installs rather than root
// workspaces, so walk one level below each workspace too.
function eslintConfigDirs(): { label: string; dir: string; config: string }[] {
  const candidates = workspaces.flatMap(({ dir }) => [dir, ...childDirs(dir)]);

  return candidates.flatMap((dir) => {
    const config = [
      "eslint.config.ts",
      "eslint.config.js",
      "eslint.config.mjs",
      "eslint.config.cjs",
    ]
      .map((name) => join(dir, name))
      .find((file) => existsSync(file));
    return config ? [{ label: relative(config), dir, config }] : [];
  });
}

function relative(path: string): string {
  return path.replace(`${REPO_ROOT}/`, "");
}

function runEslint(dir: string, args: string[], input?: string) {
  const result = spawnSync(localEslintBin(dir), args, {
    cwd: dir,
    encoding: "utf8",
    input,
    timeout: ESLINT_TIMEOUT_MS,
  });

  // spawnSync blocks the event loop, so vitest's per-test timeout can never fire
  // while eslint runs; the child needs its own. A spawn failure or that timeout
  // leaves status/stdout/stderr null, which would otherwise slip past the
  // assertions below as an empty result.
  expect(
    result.error,
    `eslint did not run in ${relative(dir)}: ${result.error?.message ?? ""}`,
  ).toBeUndefined();

  return result;
}

function localEslintBin(dir: string): string {
  const bin = join(dir, "node_modules", ".bin", "eslint");
  if (!existsSync(bin)) {
    throw new Error(
      `${relative(dir)} has an eslint config but no local eslint binary. ` +
        `Run \`bun install\` at the repo root - it runs apps/email's postinstall, which installs ` +
        `the nested server and client dependencies these lint scripts need.`,
    );
  }
  return bin;
}

describe("workspace lint scripts", () => {
  it("finds every workspace", () => {
    expect(workspaces.length).toBeGreaterThan(0);
  });

  // Declaration-level check only: it reads each manifest's `lint` string and
  // executes nothing. It does not catch a workspace that routes lint through an
  // indirection (`"lint": "bun run lint:next"` alongside `"lint:next": "next
  // lint"`), and it does not catch a workspace that drops its `lint` key
  // altogether - either still passes here while root `bun run lint` breaks or
  // silently stops covering that workspace. The eslint tests below are the ones
  // that actually execute their subject.
  it("no workspace invokes `next lint`, removed in Next 16", () => {
    const offenders = workspaces
      .filter(({ manifest }) => /\bnext\s+lint\b/.test(manifest.scripts?.lint ?? ""))
      .map(({ manifest }) => manifest.name);

    expect(offenders).toEqual([]);
  });

  // A missing script is the dangerous case: `bun run <name>` silently falls back
  // to a $PATH executable of the same name instead of failing loudly the way npm
  // would.
  it("every cross-package `bun run` delegation targets a script that exists", () => {
    const broken: string[] = [];

    for (const { dir, manifest } of workspaces) {
      for (const [scriptName, body] of Object.entries(manifest.scripts ?? {})) {
        for (const pattern of DELEGATION_PATTERNS) {
          for (const [, targetDir, targetScript] of body.matchAll(pattern)) {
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
    }

    expect(broken).toEqual([]);
  });

  const configs = eslintConfigDirs();

  it("finds every eslint flat config", () => {
    expect(configs.length).toBeGreaterThan(0);
  });

  // Loading the config through eslint itself is the only thing that proves
  // `eslint .` gets far enough to lint anything: a config importing a package
  // that does not exist resolves fine as text and dies at load time.
  it.each(configs)(
    "eslint resolves $label",
    ({ dir, config }) => {
      const result = runEslint(dir, ["--print-config", config]);

      expect(result.status, `eslint could not load ${relative(config)}:\n${result.stderr}`).toBe(0);
      expect(JSON.parse(result.stdout)).toBeTypeOf("object");
    },
    ESLINT_TIMEOUT_MS,
  );

  // The client config was rewritten from the missing `@zero/eslint-config` onto
  // eslint-plugin-react-hooks + typescript-eslint. Linting a TSX source that
  // calls a hook conditionally proves the whole chain works: the TS parser reads
  // the annotations, and the hooks rule is actually enabled rather than merely
  // registered.
  it(
    "apps/email/client lints TSX sources and enforces React hook order",
    () => {
      const dir = join(REPO_ROOT, "apps/email/client");
      const source = [
        'import { useEffect } from "react";',
        "export function Probe({ enabled }: { enabled: boolean }) {",
        "  if (enabled) {",
        "    useEffect(() => {}, []);",
        "  }",
        "  return null;",
        "}",
        "",
      ].join("\n");

      const result = runEslint(
        dir,
        ["--stdin", "--stdin-filename", "app/hook-order-probe.tsx", "--format", "json"],
        source,
      );

      expect(result.stdout, `eslint produced no report:\n${result.stderr}`).not.toBe("");

      const [report] = JSON.parse(result.stdout) as {
        fatalErrorCount: number;
        messages: { ruleId: string | null }[];
      }[];

      expect(
        report.fatalErrorCount,
        `eslint could not parse the TSX probe:\n${result.stdout}`,
      ).toBe(0);
      expect(report.messages.map((message) => message.ruleId)).toContain(
        "react-hooks/rules-of-hooks",
      );
    },
    ESLINT_TIMEOUT_MS,
  );
});
