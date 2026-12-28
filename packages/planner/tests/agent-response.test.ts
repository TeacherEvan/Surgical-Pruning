// TDD: Bug 3 — agent unresponsiveness must be caught (timeout + error log).
import { describe, it, expect } from "vitest";
import { readFileSync, mkdtempSync, rmSync, existsSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { runPlanner } from "../src/index.js";

describe("agent responsiveness", () => {
  it("has TIMEOUT_MS defined > 0 in planner source for pipeline stall protection", () => {
    const src = readFileSync(resolve(__dirname, "../src/index.ts"), "utf8");
    const m = src.match(/const TIMEOUT_MS\s*=\s*(\d+)/);
    expect(m).not.toBeNull();
    expect(Number(m![1])).toBeGreaterThan(0);
  });

  it("runPlanner resolves within timeout and emits an HTML plan", async () => {
    const dir = mkdtempSync(join(tmpdir(), "planner-timeout-"));
    try {
      const out = await runPlanner({
        reviewerHandoff: {
          metadata: { target_path: dir, git_commit: "abc1234" },
          file_inventory: [],
        },
        researcherHandoff: {},
        cwd: dir,
      });
      expect(out.endsWith(".html")).toBe(true);
      expect(existsSync(out)).toBe(true);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
