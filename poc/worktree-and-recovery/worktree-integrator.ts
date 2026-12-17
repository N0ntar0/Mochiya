import { execFileSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";

export interface WorktreeTaskSpec {
  taskId: string;
  branch: string;
  allowedPaths: string[];
  readOnlyPaths?: string[];
}

export interface IntegrationResult {
  ok: boolean;
  reason?: string;
  mergedTasks: string[];
  conflicts?: string[];
  scopeViolations?: Array<{ taskId: string; file: string; reason: string }>;
}

const SHARED_LOCKFILES = new Set([
  "package-lock.json",
  "pnpm-lock.yaml",
  "yarn.lock",
  "bun.lockb",
  "Cargo.lock",
]);

function git(cwd: string, args: string[]): string {
  return execFileSync("git", args, {
    cwd,
    encoding: "utf8",
    stdio: ["ignore", "pipe", "pipe"],
  }).trim();
}

export function normalizeRelPath(p: string): string {
  return p.replaceAll("\\", "/").replace(/^\.\//, "");
}

export function hasUncommittedChanges(repoDir: string): boolean {
  const status = git(repoDir, ["status", "--porcelain"]);
  return status.length > 0;
}

export function createIsolatedWorktree(
  repoDir: string,
  worktreeDir: string,
  branch: string,
  baseCommit: string,
): { worktreeDir: string; branch: string; baseCommit: string } {
  if (hasUncommittedChanges(repoDir)) {
    throw new Error("UNCOMMITTED_CHANGES_IN_BASE_REPO");
  }
  git(repoDir, ["worktree", "add", "-b", branch, worktreeDir, baseCommit]);
  return { worktreeDir, branch, baseCommit };
}

export function removeWorktree(repoDir: string, worktreeDir: string, branch?: string): void {
  if (fs.existsSync(worktreeDir)) {
    git(repoDir, ["worktree", "remove", "--force", worktreeDir]);
  }
  if (branch) {
    try {
      git(repoDir, ["branch", "-D", branch]);
    } catch {
      // Ignore if branch was never created or already deleted
    }
  }
}

export function getChangedFiles(repoDir: string, baseCommit: string, branch: string): string[] {
  const out = git(repoDir, ["diff", "--name-only", `${baseCommit}..${branch}`]);
  if (!out) return [];
  return out
    .split(/\r?\n/)
    .map((line) => normalizeRelPath(line.trim()))
    .filter(Boolean);
}

export function detectPlanOverlap(
  tasks: Array<{ taskId: string; files: string[] }>,
): { overlaps: Array<{ file: string; tasks: string[] }>; sharedLockfiles: Array<{ file: string; tasks: string[] }> } {
  const byFile = new Map<string, string[]>();
  for (const t of tasks) {
    for (const f of t.files.map(normalizeRelPath)) {
      const list = byFile.get(f) ?? [];
      list.push(t.taskId);
      byFile.set(f, list);
    }
  }
  const overlaps: Array<{ file: string; tasks: string[] }> = [];
  const sharedLockfiles: Array<{ file: string; tasks: string[] }> = [];
  for (const [file, taskIds] of byFile.entries()) {
    if (taskIds.length > 1) {
      overlaps.push({ file, tasks: taskIds });
      if (SHARED_LOCKFILES.has(path.posix.basename(file))) {
        sharedLockfiles.push({ file, tasks: taskIds });
      }
    }
  }
  return { overlaps, sharedLockfiles };
}

export function validateScope(
  task: WorktreeTaskSpec,
  changedFiles: string[],
): Array<{ taskId: string; file: string; reason: string }> {
  const violations: Array<{ taskId: string; file: string; reason: string }> = [];
  const allowed = task.allowedPaths.map(normalizeRelPath);
  const readOnly = (task.readOnlyPaths ?? []).map(normalizeRelPath);

  for (const rawFile of changedFiles) {
    const file = normalizeRelPath(rawFile);
    if (readOnly.some((ro) => file === ro || file.startsWith(`${ro}/`))) {
      violations.push({ taskId: task.taskId, file, reason: "MODIFIED_READ_ONLY_PATH" });
      continue;
    }
    const isAllowed = allowed.some((ap) => file === ap || file.startsWith(`${ap}/`));
    if (!isAllowed) {
      violations.push({ taskId: task.taskId, file, reason: "OUTSIDE_ALLOWED_PATHS" });
    }
  }
  return violations;
}

export function integrateSequentially(
  repoDir: string,
  baseCommit: string,
  tasks: Array<WorktreeTaskSpec & { status: "completed" | "failed" }>,
): IntegrationResult {
  if (hasUncommittedChanges(repoDir)) {
    return { ok: false, reason: "UNCOMMITTED_CHANGES_IN_INTEGRATION_REPO", mergedTasks: [] };
  }

  const failed = tasks.filter((t) => t.status !== "completed");
  if (failed.length > 0) {
    return {
      ok: false,
      reason: `CHILD_TASK_FAILED:${failed.map((f) => f.taskId).join(",")}`,
      mergedTasks: [],
    };
  }

  const changedPerTask: Array<{ taskId: string; files: string[] }> = [];
  const scopeViolations: Array<{ taskId: string; file: string; reason: string }> = [];

  for (const task of tasks) {
    const files = getChangedFiles(repoDir, baseCommit, task.branch);
    changedPerTask.push({ taskId: task.taskId, files });
    scopeViolations.push(...validateScope(task, files));
  }

  if (scopeViolations.length > 0) {
    return {
      ok: false,
      reason: "SCOPE_VIOLATION",
      mergedTasks: [],
      scopeViolations,
    };
  }

  const { overlaps, sharedLockfiles } = detectPlanOverlap(changedPerTask);
  if (sharedLockfiles.length > 0) {
    return {
      ok: false,
      reason: "SHARED_LOCKFILE_CONFLICT",
      mergedTasks: [],
      conflicts: sharedLockfiles.map((s) => s.file),
    };
  }
  if (overlaps.length > 0) {
    return {
      ok: false,
      reason: "FILE_OVERLAP_CONFLICT",
      mergedTasks: [],
      conflicts: overlaps.map((o) => o.file),
    };
  }

  const mergedTasks: string[] = [];
  for (const task of tasks) {
    try {
      git(repoDir, ["merge", "--no-ff", "--no-edit", task.branch]);
      mergedTasks.push(task.taskId);
    } catch {
      try {
        git(repoDir, ["merge", "--abort"]);
      } catch {
        // ignore
      }
      return {
        ok: false,
        reason: `GIT_MERGE_CONFLICT:${task.taskId}`,
        mergedTasks,
      };
    }
  }

  return { ok: true, mergedTasks };
}
