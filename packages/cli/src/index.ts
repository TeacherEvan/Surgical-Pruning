#!/usr/bin/env node
import { HandoffReviewer, HandoffResearcher } from "@surgical-pruning/core";
import { runReviewer } from "@surgical-pruning/reviewer";
import { runResearcher } from "@surgical-pruning/researcher";
import { runPlanner } from "@surgical-pruning/planner";
import { runExecutor } from "@surgical-pruning/executor";
import { runVerifier, watchExecution } from "@surgical-pruning/verifier";
import { runDebriefer } from "@surgical-pruning/debriefer";
import { runAuditor } from "@surgical-pruning/auditor";
import { runResearcherV2 } from "@surgical-pruning/researcher-v2";
import { mkdir } from "node:fs/promises";
import { existsSync, realpathSync } from "node:fs";
import { join, resolve } from "node:path";
import { pathToFileURL } from "node:url";

export interface ParsedCLIArgs {
  targetPath?: string;
  userPrompt: string;
  dryRun: boolean;
  execute: boolean;
  cwd: string;
  help: boolean;
}

export function parseCLIArgs(
  argv: string[],
  defaultCwd = process.cwd(),
): ParsedCLIArgs {
  const result: ParsedCLIArgs = {
    userPrompt: "",
    dryRun: false,
    execute: false,
    cwd: defaultCwd,
    help: false,
  };

  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === undefined || arg === "--") continue;
    if (arg === "-h" || arg === "--help") {
      result.help = true;
    } else if (arg === "--dry-run") {
      result.dryRun = true;
    } else if (arg === "--execute") {
      result.execute = true;
    } else if (arg === "-p" || arg === "--prompt") {
      const next = argv[i + 1];
      if (next !== undefined) {
        result.userPrompt = next;
        i++;
      }
    } else if (arg === "--cwd") {
      const next = argv[i + 1];
      if (next !== undefined) {
        result.cwd = next;
        i++;
      }
    } else if (!arg.startsWith("-") && result.targetPath === undefined) {
      result.targetPath = arg;
    }
  }

  return result;
}

function isCliEntrypoint(): boolean {
  const entry = process.argv[1];
  if (!entry) return false;
  try {
    return import.meta.url === pathToFileURL(realpathSync(entry)).href;
  } catch {
    return import.meta.url === pathToFileURL(resolve(entry)).href;
  }
}

export interface CLIOptions {
  targetPath: string;
  userPrompt?: string;
  dryRun?: boolean;
  /** When true, systematically run Agents 4A/4B against the persisted plan. OFF by default — preserves the human-in-the-loop safety model. */
  execute?: boolean;
  outputDir?: string;
  cwd?: string;
}

export async function runCLI(options: CLIOptions): Promise<void> {
  const {
    targetPath,
    userPrompt = "",
    dryRun = false,
    execute = false,
    cwd = process.cwd(),
  } = options;
  // INVARIANT: every artifact (`.prune/*`, HTML plan, git commit) is written
  // into the TARGET workspace, never into the directory the CLI was launched
  // from. When the CLI runs from a different cwd (e.g. an agent's own dir or
  // the Surgical-Pruning repo itself), using `process.cwd()` as the output
  // root scattered results into the wrong repo and recorded the wrong git
  // commit — the root cause of cross-agent chaos. `sink` is the resolved
  // target and is threaded to every agent as its `cwd`.
  const absTarget = resolve(cwd, targetPath);
  const sink = absTarget;

  console.log(
    "╔═══════════════════════════════════════════════════════════════════════════╗",
  );
  console.log(
    "║                    SURGICAL PRUNING — Multi-Agent                          ║",
  );
  console.log(
    "║                     Surgical, Auditable Codebase Pruning                   ║",
  );
  console.log(
    "╚═══════════════════════════════════════════════════════════════════════════╝",
  );
  console.log("");
  console.log(`Target: ${absTarget}`);
  console.log(`Prompt: ${userPrompt || "(none)"}`);
  console.log(`Dry Run: ${dryRun ? "YES" : "NO"}`);
  console.log(
    `Execute deletions (Agent 4A/4B): ${execute ? "YES (explicit)" : "NO (plan only)"}`,
  );
  console.log("");

  // Ensure .prune directory exists (in the TARGET workspace, not launch cwd)
  const pruneDir = join(sink, ".prune");
  await mkdir(pruneDir, { recursive: true });

  // ============================================================================
  // PHASE 1: AGENT 1 — PRUNE-REVIEWER
  // ============================================================================
  console.log(
    "┌─────────────────────────────────────────────────────────────────────────────┐",
  );
  console.log(
    "│ AGENT 1: PRUNE-REVIEWER — System Cartographer                              │",
  );
  console.log(
    "└─────────────────────────────────────────────────────────────────────────────┘",
  );

  const reviewerHandoff: HandoffReviewer = await runReviewer({
    targetPath: absTarget,
    userPrompt,
    cwd: sink,
  });

  // ============================================================================
  // PHASE 2: AGENT 2 — PRUNE-RESEARCHER
  // ============================================================================
  console.log("");
  console.log(
    "┌─────────────────────────────────────────────────────────────────────────────┐",
  );
  console.log(
    "│ AGENT 2: PRUNE-RESEARCHER — Practice Investigator                          │",
  );
  console.log(
    "└─────────────────────────────────────────────────────────────────────────────┘",
  );

  const researcherHandoff: HandoffResearcher = await runResearcher({
    targetPath: absTarget,
    userPrompt,
    reviewerHandoff,
    cwd: sink,
  });

  // ============================================================================
  // PHASE 3: AGENT 3 — PRUNING-PLANNER
  // ============================================================================
  console.log("");
  console.log(
    "┌─────────────────────────────────────────────────────────────────────────────┐",
  );
  console.log(
    "│ AGENT 3: PRUNING-PLANNER — Interactive HTML Generator                      │",
  );
  console.log(
    "└─────────────────────────────────────────────────────────────────────────────┘",
  );

  const plannerOutput = await runPlanner({
    reviewerHandoff,
    researcherHandoff,
    cwd: sink,
    // Without --execute the plan is dry-run by default. --dry-run additionally
    // forces a no-deletion pass: even with --execute the executor will simulate
    // (safety.dry_run=true) rather than write deletions.
    dryRun: dryRun || !execute,
  });

  console.log(`Planner output: ${plannerOutput}`);
  console.log("");

  // ============================================================================
  // PHASE 4: AGENTS 4A/4B — EXECUTION GUARDIANS
  // ============================================================================
  // The Planner now persists PRUNE_MANIFEST.json to .prune/ as a side artifact.
  // Real deletions require the explicit --execute flag (default OFF), preserving
  // the human-in-the-loop safety model: the unattended CLI never deletes without
  // an opt-in. Without --execute the pipeline stops after planning.
  const manifestPath = join(sink, ".prune", "PRUNE_MANIFEST.json");
  if (execute && existsSync(manifestPath)) {
    console.log(
      "┌─────────────────────────────────────────────────────────────────────────────┐",
    );
    console.log(
      "│ AGENTS 4A/4B: GUARDIAN-EXECUTOR + GUARDIAN-VERIFIER                          │",
    );
    console.log(
      "└─────────────────────────────────────────────────────────────────────────────┘",
    );
    const execLogPath = join(sink, ".prune", "execution-report.json");
    const pruneDir = join(sink, ".prune");
    // D3: start a concurrent watcher BEFORE the executor runs so it can
    // signal ABORT mid-flight if a guardrail is violated.
    const stopWatcher = await watchExecution({
      executionLogPath: execLogPath,
      pruneDir,
      timeoutMs: 600000,
      onAbort: (reason) => console.log(`[WATCHER] ${reason}`),
    });
    try {
    const executionReport = await runExecutor({ manifestPath, cwd: sink });
    console.log(
      `Executor: ${executionReport.files_deleted} deleted, ${executionReport.files_skipped} skipped, ${executionReport.bytes_reclaimed} bytes reclaimed.`,
    );
    const verification = await runVerifier({
      manifestPath,
      executionLogPath: execLogPath,
      cwd: sink,
    });
    console.log(
      `Verifier: ${verification.passed ? "PASSED" : "FAILED"} (${verification.violations.length} violations)`,
    );
    } finally {
      stopWatcher();
    }
    console.log("");
  } else {
    if (!existsSync(manifestPath)) {
      console.log("⚠ Skipping Agents 4A/4B — no PRUNE_MANIFEST.json present.");
    } else {
      console.log("⚠ Skipping Agents 4A/4B execution — --execute not set.");
      console.log(
        "  The plan is persisted at .prune/PRUNE_MANIFEST.json (dry-run marker).",
      );
      console.log(
        "  Re-run with --execute to apply deletions through the guardian-executor.",
      );
    }
    console.log("");
  }

  // ============================================================================
  // PHASE 5/6/7: POST-EXECUTION AGENTS
  // ============================================================================
  const reviewerHandoffPath = join(sink, ".prune", "handoff-reviewer.json");
  const execReportPath = join(sink, ".prune", "execution-report.json");
  const auditReportPath = join(sink, ".prune", "audit-report.json");
  const researcherHandoffPath = join(sink, ".prune", "handoff-researcher.json");

  console.log(
    "┌─────────────────────────────────────────────────────────────────────────────┐",
  );
  console.log(
    "│ AGENTS 5/6/7: DEBRIEFER · CODEBASE-AUDITOR · RESEARCHER v2                   │",
  );
  console.log(
    "└─────────────────────────────────────────────────────────────────────────────┘",
  );

  if (existsSync(execReportPath) && existsSync(reviewerHandoffPath)) {
    await runDebriefer({
      executionReportPath: execReportPath,
      reviewerHandoffPath,
      cwd: sink,
    });
    console.log(`Debriefer: wrote ${join(sink, ".prune", "DEBRIEF.md")}`);
  } else {
    console.log("Debriefer: skipped (no execution report yet).");
  }

  if (existsSync(reviewerHandoffPath)) {
    const audit = await runAuditor({
      targetPath: absTarget,
      reviewerHandoffPath,
      cwd: sink,
    });
    console.log(
      `Auditor: ${audit.architectural_smells.length} smells, ${audit.dependency_health.orphans.length} orphans.`,
    );
  } else {
    console.log("Auditor: skipped (no reviewer handoff yet).");
  }

  if (existsSync(auditReportPath) && existsSync(researcherHandoffPath)) {
    const suggestions = await runResearcherV2({
      auditReportPath,
      researcherHandoffPath,
      cwd: sink,
    });
    console.log(
      `Researcher v2: ${suggestions.suggestions.length} suggestions.`,
    );
  } else {
    console.log("Researcher v2: skipped (no audit report yet).");
  }

  console.log("");
  console.log(
    "════════════════════════════════════════════════════════════════",
  );
  console.log("PIPELINE STATUS — ALL 7 AGENTS IMPLEMENTED");
  console.log("  ✅ PRUNE-REVIEWER  (Agent 1): implemented & run");
  console.log("  ✅ PRUNE-RESEARCHER (Agent 2): implemented & run");
  console.log(
    "  ✅ PRUNING-PLANNER (Agent 3): implemented & run (HTML generated)",
  );
  console.log(
    "  ✅ GUARDIAN-EXECUTOR (Agent 4A): implemented (runs if manifest present)",
  );
  console.log(
    "  ✅ GUARDIAN-VERIFIER (Agent 4B): implemented (runs if manifest present)",
  );
  console.log("  ✅ DEBRIEFER (Agent 5): implemented");
  console.log("  ✅ CODEBASE-AUDITOR (Agent 6): implemented");
  console.log("  ✅ RESEARCHER v2 (Agent 7): implemented");
  console.log(
    "════════════════════════════════════════════════════════════════",
  );
}

// CLI entry point
if (isCliEntrypoint()) {
  const parsed = parseCLIArgs(process.argv.slice(2));

  if (parsed.help || (!parsed.targetPath && process.argv.slice(2).every((a) => a === "--"))) {
    console.log(`
Surgical Pruning CLI — Multi-Agent Codebase Pruning

Usage: surgical-pruning <target-path> [options]

Options:
  -p, --prompt <text>     User prompt describing pruning intent
  --dry-run               Force a no-deletion pass: plans, and (with --execute)
                           simulates deletions without writing them
  --execute               Run Agents 4A/4B (guardian-executor + verifier) on
                          the persisted PRUNE_MANIFEST.json. OFF by default.
  --cwd <dir>             Override the working directory used for git operations
  -h, --help              Show this help

Examples:
  surgical-pruning ./my-project --prompt "Remove dead code aggressively"
  surgical-pruning ./my-project --prompt "Clean up unused exports" --execute
`);
    process.exit(0);
  }

  const { targetPath, userPrompt, dryRun, execute, cwd } = parsed;

  if (!targetPath) {
    console.error("Error: target-path is required");
    process.exit(1);
  }

  await runCLI({ targetPath, userPrompt, dryRun, execute, cwd })
    .then(() =>
      console.log(
        "\n✅ Pipeline complete — all 7 agents implemented and executed (where applicable).",
      ),
    )
    .catch((err) => {
      console.error("\n❌ Pipeline failed:", err);
      process.exit(1);
    });
}
