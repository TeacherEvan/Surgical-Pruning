import { describe, it, expect } from "vitest";
import {
  mkdtempSync,
  mkdirSync,
  writeFileSync,
  rmSync,
  existsSync,
  readFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { execSync } from "node:child_process";
import { runReviewer, detectMonorepo } from "../src/index.js";
import { HandoffReviewer } from "@surgical-pruning/core";

describe("reviewer/detectMonorepo", () => {
  it("is false for a plain npm repo (must not trigger on any package manager)", () => {
    const dir = mkdtempSync(join(tmpdir(), "sp-mono-"));
    writeFileSync(join(dir, "package.json"), JSON.stringify({ name: "x" }));
    writeFileSync(join(dir, "index.js"), "module.exports = 1;\n");
    expect(detectMonorepo(dir)).toBe(false);
    rmSync(dir, { recursive: true, force: true } as any);
  });

  it("is true for a pnpm workspace", () => {
    const dir = mkdtempSync(join(tmpdir(), "sp-mono-"));
    writeFileSync(
      join(dir, "pnpm-workspace.yaml"),
      "packages:\n  - 'packages/*'\n",
    );
    expect(detectMonorepo(dir)).toBe(true);
    rmSync(dir, { recursive: true, force: true } as any);
  });

  it("is true for an npm/yarn workspaces package.json", () => {
    const dir = mkdtempSync(join(tmpdir(), "sp-mono-"));
    writeFileSync(
      join(dir, "package.json"),
      JSON.stringify({ name: "x", workspaces: ["packages/*"] }),
    );
    expect(detectMonorepo(dir)).toBe(true);
    rmSync(dir, { recursive: true, force: true } as any);
  });

  it("is true for a lerna monorepo", () => {
    const dir = mkdtempSync(join(tmpdir(), "sp-mono-"));
    writeFileSync(join(dir, "lerna.json"), JSON.stringify({ version: "0.0.0" }));
    expect(detectMonorepo(dir)).toBe(true);
    rmSync(dir, { recursive: true, force: true } as any);
  });
});

describe("reviewer/runReviewer", () => {
  const dir = mkdtempSync(join(tmpdir(), "sp-rev-"));
  writeFileSync(join(dir, "mod.ts"), "export const x = 1;\n");
  execSync(
    "git init -q && git config user.email t@t && git config user.name t && git add -A && git commit -qm init",
    { cwd: dir },
  );

  it("produces a valid handoff-reviewer.json", async () => {
    await runReviewer({
      targetPath: ".",
      userPrompt: "aggressive dead-code tuning",
      cwd: dir,
    });
    const out = join(dir, ".prune", "handoff-reviewer.json");
    expect(existsSync(out)).toBe(true);
    const parsed = HandoffReviewer.safeParse(
      JSON.parse(readFileSync(out, "utf-8")),
    );
    expect(parsed.success).toBe(true);
    if (parsed.success) {
      expect(parsed.data.file_inventory.length).toBeGreaterThan(0);
    }
  });

  it("scans a relative targetPath without double-resolving it", async () => {
    const parentDir = mkdtempSync(join(tmpdir(), "sp-rev-rel-"));
    const subDir = join(parentDir, "subproj");
    mkdirSync(subDir, { recursive: true });
    writeFileSync(join(subDir, "mod.ts"), "export const y = 2;\n");
    execSync(
      "git init -q && git config user.email t@t && git config user.name t && git add -A && git commit -qm init",
      { cwd: subDir },
    );
    try {
      const handoff = await runReviewer({
        targetPath: "subproj",
        userPrompt: "prune",
        cwd: parentDir,
      });
      expect(handoff.file_inventory.length).toBeGreaterThan(0);
      expect(existsSync(join(subDir, ".prune", "handoff-reviewer.json"))).toBe(
        true,
      );
    } finally {
      rmSync(parentDir, { recursive: true, force: true });
    }
  });

  it("cleanup removes the temp dir", () => {
    rmSync(dir, { recursive: true, force: true } as any);
    expect(existsSync(dir)).toBe(false);
  });
});
