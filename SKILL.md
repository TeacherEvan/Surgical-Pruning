---
name: surgical-pruning
description: "Use when pruning dead code with a reviewable handoff."
version: 1.0.0
author: "TeacherEvan, Hermes Agent"
license: MIT
platforms: [linux, macos, windows]
metadata:
  hermes:
    category: software-development
    tags: [pruning, dead-code, monorepo, multi-agent, refactoring, codebase-hygiene]
    related_skills: [surgical-audit, surgical-implementation, surgical-orchestration]
---

# Surgical Pruning

A multi-agent CLI toolkit that scans a codebase, proposes confidence-scored dead-code
removals, and produces a reviewable handoff manifest before anything is deleted.
This skill **wraps the monorepo in this repository**; the packages are the product,
this file is the agent-facing contract.

## When to Use

- The user wants dead code, unused exports, or orphaned files removed with a review trail.
- The user wants a before/after report on codebase hygiene, or wants over-engineered areas identified.
- You are in the pruning phase of a `surgical-implementation` run and need a manifest a human can approve.

**Don't use for:** a single-file cleanup with an obvious diff, or any deletion the user has not
agreed to review. This toolkit always plans before it deletes.

## Prerequisites

- Node 20+, `pnpm` 9+, `git` on PATH.
- The target must be a git repository — the executor refuses to run without a commit to compare against.
- Install once: `pnpm install` at the repo root.

## How to Run

Plan only (default, writes `.prune/PRUNE_MANIFEST.json` + an HTML plan):

```bash
pnpm --filter @surgical-pruning/cli start -- <target-path> --prompt "remove dead code" --cwd <target-path>
```

Apply an approved plan (executor + verifier):

```bash
pnpm --filter @surgical-pruning/cli start -- <target-path> --execute --cwd <target-path>
```

## Safety Model (enforced in code, not prose)

1. **Dry run is the schema default.** A manifest with no `safety` block parses as `dry_run: true` (`packages/core/src/schemas.ts`).
2. **The manifest is validated before any mutation.** `runExecutor` calls `PruneManifest.parse` and aborts on an invalid manifest (`packages/executor/src/index.ts`).
3. **Paths cannot escape the target root.** Absolute paths and `..` traversals abort the run before any `rm`.
4. **Protected paths are re-checked at delete time** against `PROTECTED_PATHS` (`*.pem`, `.env`, `node_modules/`, lockfiles, …).
5. **Below-threshold files are never auto-deleted** (`CONFIDENCE_THRESHOLDS.AUTO_PRUNE`).
6. **Rollback restores from git argv, not from a shell script.** The `rollback-*.sh` in `.prune/` is a human-readable artifact; it is never executed, so a crafted path cannot become shell syntax.

## Pitfalls

- `--execute` with no `--dry-run` still needs a manifest whose `git_commit` matches HEAD; a stale plan aborts by design.
- The executor writes `.prune/executor.lock`; delete it only after confirming no executor is running.
- `dist/` is generated. Run `pnpm build` after editing `packages/*/src` — the CLI resolves workspace packages through their built output.
- Protected-path matching is basename/glob based. A file renamed to something innocuous is not protected.
- The planner's HTML plan posts `PRUNE_TRIGGER` to its parent frame; only open it in a window you control.

## Verification

```bash
pnpm run typecheck        # 20/20 tasks must pass
pnpm run test             # all package suites must be green
```

The trust boundary has its own suite — `packages/executor/tests/containment.test.ts` — which asserts
that `..` and absolute paths abort without deleting, and that a crafted path never executes during rollback.
