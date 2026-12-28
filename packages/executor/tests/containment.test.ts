import { describe, it, expect, beforeEach, afterEach } from "vitest";
import { runExecutor } from "../src/index.js";
import { execSync } from "node:child_process";
import { existsSync } from "node:fs";
import { writeFile, mkdir, rm, readFile } from "node:fs/promises";
import { basename, join } from "node:path";
import { tmpdir } from "node:os";

/**
 * Regression tests for the executor's trust boundary.
 *
 * Each case fails on the pre-fix code:
 *  - `..` / absolute paths resolved outside the target root and were deleted.
 *  - rollback interpolated an untrusted path into a shell script and ran it.
 */

let tmp: string;
let outsideDir: string;

async function makeTempGitRepo(): Promise<string> {
  const dir = join(
    tmpdir(),
    `sp-contain-${Date.now()}-${Math.random().toString(36).slice(2)}`,
  );
  await mkdir(dir, { recursive: true });
  execSync("git init -q", { cwd: dir });
  execSync("git config user.email t@t.com", { cwd: dir });
  execSync("git config user.name tester", { cwd: dir });
  return dir;
}

function manifestFor(entries: Array<{ path: string; action?: "delete" | "keep" }>, dryRun: boolean) {
  return {
    timestamp: new Date().toISOString(),
    target_path: tmp,
    git_commit: execSync("git rev-parse --short HEAD", { cwd: tmp })
      .toString()
      .trim(),
    selected_files: entries.map((e) => ({
      path: e.path,
      action: e.action ?? "delete",
      confidence: 0.99,
      reason: "test",
    })),
    protected_skipped: [],
    estimated_reclamation: { bytes: 0, files: 0, ci_seconds: 0 },
    safety: { dry_run: dryRun, stash_created: false, rollback_script: "" },
  };
}

async function run(manifest: unknown) {
  const manifestPath = join(tmp, "prune-manifest.json");
  await writeFile(manifestPath, JSON.stringify(manifest), "utf-8");
  return runExecutor({ manifestPath, cwd: tmp });
}

beforeEach(async () => {
  tmp = await makeTempGitRepo();
  outsideDir = join(
    tmpdir(),
    `sp-outside-${Date.now()}-${Math.random().toString(36).slice(2)}`,
  );
  await mkdir(outsideDir, { recursive: true });
});

afterEach(async () => {
  await rm(tmp, { recursive: true, force: true });
  await rm(outsideDir, { recursive: true, force: true });
});

describe("executor containment guard (P0)", () => {
  it("refuses a `..` path and leaves the outside file intact", async () => {
    const outside = join(outsideDir, "survivor.txt");
    await writeFile(outside, "must survive", "utf-8");

    await writeFile(join(tmp, "dead.ts"), "export const x = 1;", "utf-8");
    execSync("git add -A && git commit -qm init", { cwd: tmp });

    const report = await run(
      manifestFor(
        [
          // Escape attempt first: nothing may be deleted before the abort.
          { path: `../${basename(outsideDir)}/${basename(outside)}` },
          { path: "dead.ts" },
        ],
        false,
      ),
    );

    expect(existsSync(outside)).toBe(true);
    expect(await readFile(outside, "utf-8")).toBe("must survive");
    expect(report.aborted).toBe(true);
    expect(report.verification.passed).toBe(false);
    expect(report.files_deleted).toBe(0);
    expect(report.skipped_reasons.join(" ")).toContain("escapes target root");
  });

  it("refuses an absolute path outside the target root", async () => {
    const outside = join(outsideDir, "absolute-target.txt");
    await writeFile(outside, "keep me", "utf-8");

    await writeFile(join(tmp, "dead.ts"), "export const x = 1;", "utf-8");
    execSync("git add -A && git commit -qm init", { cwd: tmp });

    const report = await run(manifestFor([{ path: outside }], false));

    expect(existsSync(outside)).toBe(true);
    expect(report.aborted).toBe(true);
    expect(report.files_deleted).toBe(0);
  });

  it("aborts instead of running a crafted path from the rollback artifact", async () => {
    // Filename is legal on Linux and would become shell syntax if the
    // generated rollback script were executed.
    const evil = "x; touch pwned";
    await writeFile(join(tmp, evil), "dead", "utf-8");
    await mkdir(join(tmp, "subdir"), { recursive: true });
    execSync("git add -A && git commit -qm init", { cwd: tmp });

    const report = await run(
      manifestFor([{ path: evil }, { path: "subdir" }], false),
    );

    expect(existsSync(join(tmp, "pwned"))).toBe(false);
    expect(report.aborted).toBe(true);
    expect(report.verification.passed).toBe(false);
  });

  it("defaults a manifest with no `safety` block to a dry run", async () => {
    await writeFile(join(tmp, "dead.ts"), "export const x = 1;", "utf-8");
    execSync("git add -A && git commit -qm init", { cwd: tmp });

    const manifest: Record<string, unknown> = manifestFor([{ path: "dead.ts" }], true);
    delete manifest.safety;

    const report = await run(manifest);

    expect(report.dry_run).toBe(true);
    expect(report.files_deleted).toBe(0);
    expect(existsSync(join(tmp, "dead.ts"))).toBe(true);
  });

  it("blocks nested directory-prefix and traversal-normalized protected paths", async () => {
    await mkdir(join(tmp, "secrets"), { recursive: true });
    await mkdir(join(tmp, ".ssh"), { recursive: true });
    await mkdir(join(tmp, "tests"), { recursive: true });
    await mkdir(join(tmp, "sub"), { recursive: true });
    await writeFile(join(tmp, "secrets", "creds.json"), "{}", "utf-8");
    await writeFile(join(tmp, ".ssh", "id_rsa"), "KEY", "utf-8");
    await writeFile(join(tmp, "tests", "helper.ts"), "export {};", "utf-8");
    await writeFile(join(tmp, ".env"), "SECRET=1", "utf-8");
    execSync("git add -A && git commit -qm init", { cwd: tmp });

    const report = await run(
      manifestFor(
        [
          { path: "secrets/creds.json" },
          { path: ".ssh/id_rsa" },
          { path: "tests/helper.ts" },
          { path: "sub/../.env" },
        ],
        false,
      ),
    );

    expect(report.files_deleted).toBe(0);
    expect(existsSync(join(tmp, "secrets", "creds.json"))).toBe(true);
    expect(existsSync(join(tmp, ".ssh", "id_rsa"))).toBe(true);
    expect(existsSync(join(tmp, "tests", "helper.ts"))).toBe(true);
    expect(existsSync(join(tmp, ".env"))).toBe(true);
    expect(report.skipped_reasons.filter((r) => /protected/i.test(r)).length).toBe(4);
  });
});
