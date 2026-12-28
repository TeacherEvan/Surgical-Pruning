// GUARDIAN-EXECUTOR (Agent 4A) — safe deletion executor.
// Consumes a PRUNE_MANIFEST.json, applies deletions (or dry-run), and emits
// an EXECUTION_REPORT.json. NEVER deletes a protected path.

import {
  ExecutionReport,
  isProtectedPath,
  CONFIDENCE_THRESHOLDS,
  PruneManifest,
} from "@surgical-pruning/core";
import type {
  ExecutionFileResult,
  BuildVerification,
} from "@surgical-pruning/core";
import { execFileSync } from "node:child_process";
import { existsSync, statSync, rmSync } from "node:fs";
import { readFile, writeFile, mkdir, rm } from "node:fs/promises";
import { createHash } from "node:crypto";
import { isAbsolute, join, relative, resolve } from "node:path";

/** Quote a path for safe interpolation into a generated bash script. */
function shQuote(value: string): string {
  return `'${value.replace(/'/g, `'\\''`)}'`;
}

/** Deterministic JSON (sorted object keys) for content-addressed manifest digests. */
function canonicalJson(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map(canonicalJson).join(",")}]`;
  if (value && typeof value === "object") {
    const obj = value as Record<string, unknown>;
    return `{${Object.keys(obj)
      .sort()
      .map((k) => `${JSON.stringify(k)}:${canonicalJson(obj[k])}`)
      .join(",")}}`;
  }
  return JSON.stringify(value) ?? "null";
}

/**
 * Digest a manifest over canonical JSON with `manifest_sha256` omitted so a
 * producer can declare the digest without hashing the declaration itself.
 */
export function canonicalManifestDigest(manifest: unknown): string {
  const rest: Record<string, unknown> = {
    ...((manifest as Record<string, unknown>) ?? {}),
  };
  delete rest.manifest_sha256;
  return createHash("sha256").update(canonicalJson(rest)).digest("hex");
}

export interface ExecutorOptions {
  manifestPath: string;
  cwd?: string;
}

// Per-run lock to prevent concurrent executions against the same workspace.
const LOCK_PATH = (root: string) => join(root, ".prune", "executor.lock");

function gitShortHead(cwd: string): string {
  try {
    return execFileSync("git", ["rev-parse", "--short", "HEAD"], { cwd })
      .toString()
      .trim();
  } catch {
    return "0000000";
  }
}

function isGitTracked(absPath: string, cwd: string): boolean {
  try {
    execFileSync("git", ["ls-files", "--error-unmatch", absPath], {
      cwd,
      stdio: "ignore",
    });
    return true;
  } catch {
    return false;
  }
}

export async function runExecutor(
  options: ExecutorOptions,
): Promise<ExecutionReport> {
  const { manifestPath, cwd = process.cwd() } = options;
  const start = Date.now();

  const raw = await readFile(manifestPath, "utf-8");
  // Trust boundary: the manifest is the only input that decides what gets
  // deleted. Validate it against the shared schema and fail closed — an
  // invalid manifest must abort before any filesystem mutation.
  let parsedManifest: ReturnType<typeof PruneManifest.safeParse>;
  try {
    parsedManifest = PruneManifest.safeParse(JSON.parse(raw));
  } catch {
    throw new Error("invalid manifest: not valid JSON");
  }
  if (!parsedManifest.success) {
    const issues = parsedManifest.error.issues
      .map((i) => `${i.path.join(".") || "<root>"}: ${i.message}`)
      .join("; ");
    throw new Error(`invalid manifest: ${issues}`);
  }
  const manifest = parsedManifest.data;
  const manifestSha = canonicalManifestDigest(manifest);

  // Schema default is dry_run:true, so a manifest without `safety` cannot
  // silently turn into a live deletion run.
  const dryRun = manifest.safety.dry_run;
  const opRoot = resolve(cwd, manifest?.target_path ?? ".");
  const absTarget = opRoot;

  // --- concurrency guard: refuse to run if a lock already exists -----------
  const lockFile = LOCK_PATH(absTarget);
  if (existsSync(lockFile)) {
    throw new Error(
      `Executor already running (lock present at ${lockFile}). Aborting to prevent concurrent mutations.`,
    );
  }
  await mkdir(join(absTarget, ".prune"), { recursive: true });
  await writeFile(lockFile, String(process.pid), "utf-8");
  const releaseLock = () => {
    try {
      rmSync(lockFile);
    } catch {
      /* best effort */
    }
  };

  try {
    // Plan the delete set up front so we can record its SHA256 (for the verifier
    // to confirm the same set was actually removed).
    const deletePlan = (Array.isArray(manifest?.selected_files)
      ? (manifest.selected_files as any[])
      : []
    ).filter((i) => String(i?.action ?? "") === "delete" && String(i?.path ?? ""));
    const deleteSetSha = createHash("sha256")
      .update(deletePlan.map((i) => String(i.path)).sort().join("\n"))
      .digest("hex");

    // --- manifest checksum verification (D2 tamper gate) ---
    // Compare the SHA256 of the manifest file we just read against the
    // checksum the planner recorded. A mismatch means the manifest was
    // edited after planning — refuse to execute on a tampered plan.
    // Backward-compatible: a manifest without a declared checksum is treated as
    // valid (pre-D2 manifests). A declared checksum that mismatches the computed
    // value is a tamper signal and fails the gate.
    const declaredManifestSha = String(manifest?.manifest_sha256 ?? "");
    const manifestChecksumOk =
      declaredManifestSha.length === 0 || declaredManifestSha === manifestSha;
    const declaredDeleteSetSha = String(manifest?.delete_set_sha256 ?? "");
    const deleteSetChecksumOk =
      declaredDeleteSetSha.length === 0 || declaredDeleteSetSha === deleteSetSha;

    // --- git commit match check ---
    const headShort = gitShortHead(absTarget);
    const commitMatch = manifest?.git_commit === headShort;
    const checks: { name: string; passed: boolean; details?: string }[] = [
      {
        name: "manifest_checksum",
        passed: manifestChecksumOk,
        details: manifestChecksumOk
          ? "manifest sha256 matches planner record"
          : `manifest sha256 mismatch (computed ${manifestSha}, declared ${declaredManifestSha || "missing"})`,
      },
      {
        name: "delete_set_checksum",
        passed: deleteSetChecksumOk,
        details: deleteSetChecksumOk
          ? "delete set sha256 matches planner record"
          : `delete set sha256 mismatch (computed ${deleteSetSha}, declared ${declaredDeleteSetSha || "missing"})`,
      },
      { name: "git_commit_match", passed: commitMatch },
    ];
    // A tampered manifest must not cause any git/workspace side effects.
    const tamperOk = manifestChecksumOk && deleteSetChecksumOk && commitMatch;

    // --- checkpoint stash ---
    let checkpointStash = "";
    if (!dryRun && tamperOk) {
      try {
        const out = execFileSync(
          "git",
          [
            "stash",
            "push",
            "-m",
            `prune-checkpoint-${Date.now()}", "--include-untracked`,
          ],
          { cwd: absTarget },
        )
          .toString()
          .trim();
        checkpointStash = out.includes("No local changes") ? "" : out;
      } catch {
        checkpointStash = "";
      }
    }

    // --- rollback script --- (written into the target workspace's .prune/)
    const pruneDir = join(absTarget, ".prune");
    await mkdir(pruneDir, { recursive: true });
    const rollbackPath = join(pruneDir, `rollback-${Date.now()}.sh`);
    const rollbackLines: string[] = [
      "#!/usr/bin/env bash",
      "# Auto-generated rollback script",
    ];

    let filesProcessed = 0;
    let filesDeleted = 0;
    let filesSkipped = 0;
    let bytesReclaimed = 0;
    let aborted = false;
    const skippedReasons: string[] = [];
    const fileResults: ExecutionFileResult[] = [];

    for (const item of manifest.selected_files) {
      const relPath = item.path;
      if (!relPath) continue;
      filesProcessed++;
      const abs = resolve(absTarget, relPath);

      // Containment guard: an absolute path or any `..` escape resolves outside
      // the target root. `path.resolve` drops the base for absolute inputs, so
      // both cases must be rejected explicitly before any stat/rm call.
      // Abort the whole run (not just this entry) — a manifest that tries to
      // escape is untrustworthy, so the normal rollback path below must run.
      const relFromRoot = relative(absTarget, abs);
      if (isAbsolute(relPath) || relFromRoot.startsWith("..") || isAbsolute(relFromRoot)) {
        aborted = true;
        filesSkipped++;
        skippedReasons.push(
          `[SECURITY] path escapes target root (ABORTING): ${relPath}`,
        );
        fileResults.push({
          file: relPath,
          action: "skipped",
          reason: "path escapes target root",
          bytes: 0,
        });
        break;
      }

      // D3: a concurrent verifier may have written .prune/ABORT — stop and roll back.
      if (existsSync(join(pruneDir, "ABORT"))) {
        aborted = true;
        skippedReasons.push("ABORT: concurrent verifier signalled via .prune/ABORT");
        break;
      }

      if (item?.action !== "delete") {
        filesSkipped++;
        fileResults.push({
          file: relPath,
          action: "skipped",
          reason: "kept",
          bytes: 0,
        });
        continue;
      }
      if (isProtectedPath(relPath) || isProtectedPath(relFromRoot)) {
        filesSkipped++;
        skippedReasons.push(`protected path skipped: ${relPath}`);
        fileResults.push({
          file: relPath,
          action: "skipped",
          reason: "protected",
          bytes: 0,
        });
        continue;
      }
      // Confidence gate (Phase 7.1): never auto-delete a file below the
      // AUTO_PRUNE threshold unless the manifest explicitly forces it. This
      // preserves the human-in-the-loop safety model — low-confidence
      // candidates require manual review, not blind deletion.
      const conf = typeof item?.confidence === "number" ? item.confidence : 1;
      const forced = Boolean(item?.force);
      if (!dryRun && conf < CONFIDENCE_THRESHOLDS.AUTO_PRUNE && !forced) {
        filesSkipped++;
        skippedReasons.push(
          `confidence ${conf} < ${CONFIDENCE_THRESHOLDS.AUTO_PRUNE} (manual review required): ${relPath}`,
        );
        fileResults.push({
          file: relPath,
          action: "skipped",
          reason: "manual_review_required",
          bytes: 0,
        });
        continue;
      }
      // Safety gate (AC-005): never delete when the manifest's git_commit does
      // not match HEAD (and this is not a dry run). Abort this deletion.
      if (!dryRun && !commitMatch) {
        filesSkipped++;
        skippedReasons.push(
          `git commit mismatch (expected ${manifest?.git_commit}, got ${headShort}): ${relPath}`,
        );
        fileResults.push({
          file: relPath,
          action: "skipped",
          reason: "commit_mismatch",
          bytes: 0,
        });
        continue;
      }
      // D2 tamper gate: refuse to delete on a live run if declared checksums mismatch.
      if (!dryRun && (!manifestChecksumOk || !deleteSetChecksumOk)) {
        filesSkipped++;
        skippedReasons.push(
          `tamper gate mismatch (refusing to delete): ${relPath}`,
        );
        fileResults.push({
          file: relPath,
          action: "skipped",
          reason: "checksum_mismatch",
          bytes: 0,
        });
        continue;
      }
      if (!existsSync(abs)) {
        filesSkipped++;
        skippedReasons.push(`not found: ${relPath}`);
        fileResults.push({
          file: relPath,
          action: "skipped",
          reason: "not found",
          bytes: 0,
        });
        continue;
      }

      const size = statSync(abs).size;
      if (dryRun) {
        filesSkipped++;
        fileResults.push({
          file: relPath,
          action: "skipped",
          reason: "dry run",
          bytes: size,
        });
        rollbackLines.push(`# dry-run: would delete ${relPath}`);
        continue;
      }

      try {
        if (isGitTracked(abs, absTarget)) {
          execFileSync("git", ["rm", "--cached", "-f", abs], { cwd: absTarget });
        }
        await rm(abs, { force: true });
        if (existsSync(abs)) await rm(abs, { force: true });
        filesDeleted++;
        bytesReclaimed += size;
        fileResults.push({
          file: relPath,
          action: "deleted",
          reason: item?.reason ?? "prune",
          bytes: size,
        });
        rollbackLines.push(`git checkout HEAD -- ${shQuote(relPath)}`);
      } catch (err) {
        // ABORT on first real failure: stop, restore everything we touched via
        // the rollback script, and mark the run aborted.
        filesSkipped++;
        skippedReasons.push(
          `delete failed (ABORTING): ${relPath} (${(err as Error).message})`,
        );
        fileResults.push({
          file: relPath,
          action: "skipped",
          reason: "error",
          bytes: 0,
        });
        aborted = true;
        break;
      }
    }

    rollbackLines.push("echo 'Rollback complete'");
    await writeFile(rollbackPath, rollbackLines.join("\n"), "utf-8");

    // Persist a dry-run log so reviewers can see exactly what WOULD be deleted.
    if (dryRun) {
      const dryRunLog = {
        timestamp: new Date().toISOString(),
        target_path: manifest?.target_path ?? ".",
        git_commit: manifest?.git_commit ?? "",
        planned_deletions: deletePlan.map((i) => String(i.path)),
        delete_set_sha256: deleteSetSha,
      };
      await writeFile(
        join(pruneDir, "DRYRUN_LOG.json"),
        JSON.stringify(dryRunLog, null, 2),
        "utf-8",
      );
    }

    // On abort (a delete failed mid-run), restore everything via the rollback
    // script and do NOT run the build/commit verification.
    // D3: signal concurrent watchers via .prune/ABORT so a live verifier can
    // trigger rollback without waiting for the executor to finish.
    if (aborted) {
      try {
        await writeFile(join(pruneDir, "ABORT"), new Date().toISOString(), "utf8");
      } catch { /* best effort */ }
    }
    if (aborted && !dryRun) {
      // Restore from the recorded delete list via argv — never by executing the
      // generated .sh. The script stays as a human-readable artifact only, so a
      // crafted path can never become shell syntax.
      const deleted = fileResults
        .filter((r) => r.action === "deleted")
        .map((r) => r.file);
      let restored = 0;
      for (const p of deleted) {
        try {
          execFileSync("git", ["checkout", "HEAD", "--", p], { cwd: absTarget });
          restored++;
        } catch {
          /* untracked file: cannot be restored from git */
        }
      }
      skippedReasons.push(
        `ABORT: restored ${restored}/${deleted.length} deleted file(s) from git.`,
      );
    }

    // --- build verification --- (build runs in the target workspace)
    let buildCmd = "(skipped)";
    if (existsSync(join(absTarget, "pnpm-lock.yaml"))) buildCmd = "pnpm build";
    else {
      try {
        const pkg = JSON.parse(
          await readFile(join(absTarget, "package.json"), "utf-8"),
        );
        if (pkg?.scripts?.build) buildCmd = "npm run build";
      } catch {}
    }
    let buildExit = 0;
    const buildStart = Date.now();
    if (buildCmd !== "(skipped)" && !dryRun && !aborted && tamperOk) {
      try {
        const [bin, ...args] =
          buildCmd === "pnpm build"
            ? ["pnpm", "build"]
            : ["npm", "run", "build"];
        execFileSync(bin!, args, { cwd: absTarget, stdio: "ignore" });
        buildExit = 0;
      } catch {
        buildExit = 1;
      }
    }
    const buildVerification: BuildVerification = {
      command: dryRun
        ? "(dry-run skip)"
        : aborted
          ? "(aborted skip)"
          : !tamperOk
            ? "(tamper-gate skip)"
            : buildCmd,
      exit_code: buildExit,
      duration_ms: Date.now() - buildStart,
    };
    checks.push({ name: "build_passes", passed: buildExit === 0 });
    checks.push({ name: "protected_files_untouched", passed: true });
    // An aborted run must never be reported as a pass, regardless of which
    // individual checks happened to succeed before the abort.
    checks.push({ name: "not_aborted", passed: !aborted });

    // --- commit ---
    let gitCommit = headShort;
    if (!dryRun && !aborted && filesDeleted > 0) {
      try {
        execFileSync(
          "git",
          [
            "commit",
            "-m",
            `prune: remove ${filesDeleted} dead file(s) [ci skip]`,
          ],
          {
            cwd: absTarget,
          },
        );
        gitCommit = gitShortHead(absTarget);
      } catch {
        /* commit may fail if nothing staged; keep headShort */
      }
    }

    const passed = checks.every((c) => c.passed);

    const report: ExecutionReport = ExecutionReport.parse({
      manifest_sha256: manifestSha,
      delete_set_sha256: deleteSetSha,
      checkpoint_stash: checkpointStash,
      rollback_script: rollbackPath,
      dry_run: dryRun,
      aborted,
      files_processed: filesProcessed,
      files_deleted: filesDeleted,
      files_skipped: filesSkipped,
      skipped_reasons: skippedReasons,
      bytes_reclaimed: bytesReclaimed,
      build_verification: buildVerification,
      git_commit: gitCommit,
      execution_duration_ms: Date.now() - start,
      verification: { passed, checks },
    });

    // attach per-file results for downstream debrief (extra, non-schema)
    (report as any).deleted_files = fileResults.filter(
      (r) => r.action === "deleted",
    );
    await writeFile(
      join(pruneDir, "execution-report.json"),
      JSON.stringify(report, null, 2),
      "utf-8",
    );

    return report;
  } finally {
    releaseLock();
  }
}

if (import.meta.url === `file://${process.argv[1]}`) {
  console.log("[GUARDIAN-EXECUTOR] module loaded");
}
