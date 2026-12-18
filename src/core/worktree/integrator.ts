/**
 * 隔離 worktree の作成・差分検証・順次統合・片付け（AO-010 Phase 3 Wave 1A / RG-HIGH-7 必須ゲート）。
 *
 * 設計方針:
 * - `ProcessRunner` ポートだけに依存する（`shell: false` 相当の引数配列で `git` を直接起動）。
 *   `node:sqlite` や `src/adapters/` には依存しない。
 * - ユーザー・子由来の ref / ブランチ名 / パスは、先頭 `-` を許さない安全文字チェックと `--` 分離で
 *   オプション注入を防ぐ。コミット ID は 16 進のみ許可する。
 * - 統合は「全単位を事前検証 → 1 件でも違反があれば 1 コミットも統合しない → 決定的順序で `--no-ff` マージ」。
 *   レビュー済み SHA（`reviewedCommitSha`）に固定し、レビュー後にブランチが進んでいたら拒否する。
 * - `main` 等の保護ブランチへの直接統合・force push・自動 push は行わない（push 自体を実装しない）。
 * - dirty な worktree は `--force` で壊さず、保全して報告する。
 * - 返却値・詳細文字列に生 stderr・実機絶対パス・秘密値を含めない（終了コードと固定文言のみ。名前は `redactText`）。
 */
import { createHash } from 'node:crypto';
import { closeSync, existsSync, linkSync, lstatSync, mkdirSync, mkdtempSync, openSync, readdirSync, readFileSync, readlinkSync, realpathSync, renameSync, rmdirSync, rmSync, symlinkSync, unlinkSync, writeFileSync, writeSync } from 'node:fs';
import { basename, dirname, isAbsolute, join, parse, resolve, sep } from 'node:path';
import type { ProcessRunner } from '../contracts/ports.ts';
import { isPathWithin, isPathWithinInsensitive, normalizeRepoRelPath, pathsOverlap } from '../contracts/schemas.ts';
import type { SuppressionCode } from '../contracts/schemas.ts';
import { redactText } from '../redaction/redact.ts';

// ---------------------------------------------------------------------------
// 定数
// ---------------------------------------------------------------------------

/** 並列変更を許さない共有 lockfile のファイル名（小文字比較）。 */
export const SHARED_LOCKFILE_NAMES: readonly string[] = [
  'package-lock.json',
  'pnpm-lock.yaml',
  'yarn.lock',
  'bun.lock',
  'bun.lockb',
  'Cargo.lock',
  'go.sum',
  'poetry.lock',
  'composer.lock',
  'Gemfile.lock',
  'uv.lock',
];

const LOCKFILE_NAME_SET: ReadonlySet<string> = new Set(SHARED_LOCKFILE_NAMES.map((n) => n.toLowerCase()));

/**
 * 直接統合を拒否する既定の保護ブランチ。`*` は任意文字列（`/` を含む）に一致する。
 * 呼出し側の `protectedBranches` は追加のみで、この既定保護を解除できない。
 */
export const DEFAULT_PROTECTED_BRANCHES: readonly string[] = ['main', 'master', 'release/*', 'production'];

const DEFAULT_GIT_TIMEOUT_MS = 60_000;
const DEFAULT_GIT_MAX_OUTPUT_BYTES = 16 * 1024 * 1024;
const MAX_DIRTY_PATHS_REPORTED = 20;

/** `git` の実行コンテキスト。`runner` はシェルを介さず引数配列をそのまま渡す実装であること。 */
export interface GitContext {
  runner: ProcessRunner;
  /** 既定は `git`（PATH 解決）。 */
  gitCommand?: string;
  timeoutMs?: number;
}

// ---------------------------------------------------------------------------
// 低レベル: git 実行・入力検証
// ---------------------------------------------------------------------------

interface GitOutcome {
  /** 終了コード 0・タイムアウト無し・出力切り捨て無しのときだけ true（切り捨てた差分は信用しない）。 */
  ok: boolean;
  exitCode: number | null;
  stdout: string;
}

async function git(ctx: GitContext, cwd: string, args: readonly string[]): Promise<GitOutcome> {
  try {
    // R10-2: `--no-replace-objects` を全 Git 呼出しへ強制し、`git replace` によるレビュー済み SHA 固定の迂回を遮断する。
    const result = await ctx.runner.run(ctx.gitCommand ?? 'git', ['--no-replace-objects', ...args], {
      cwd,
      timeoutMs: ctx.timeoutMs ?? DEFAULT_GIT_TIMEOUT_MS,
      maxOutputBytes: DEFAULT_GIT_MAX_OUTPUT_BYTES,
    });
    return { ok: result.exitCode === 0 && !result.timedOut && !result.truncated, exitCode: result.exitCode, stdout: result.stdout };
  } catch {
    // 起動失敗（ENOENT・不正引数等）。例外の内容（パス・引数を含み得る）は破棄する。
    return { ok: false, exitCode: null, stdout: '' };
  }
}

function gitFailureDetail(operation: string, outcome: GitOutcome): string {
  return `git ${operation} failed (exit ${outcome.exitCode === null ? 'n/a' : outcome.exitCode})`;
}

const SAFE_REF = /^[A-Za-z0-9_][A-Za-z0-9._/+-]*$/;

/** ブランチ名・ref 名として安全か（先頭 `-` 不可・制御文字や `@{` 等を含まない・`..` / `//` / `.lock` 末尾を拒否）。 */
export function isSafeRefName(name: string): boolean {
  if (name.length === 0 || name.length > 200) return false;
  if (!SAFE_REF.test(name)) return false;
  if (name.includes('..') || name.includes('//') || name.includes('/.')) return false;
  return !(name.endsWith('/') || name.endsWith('.') || name.endsWith('.lock'));
}

const HEX_COMMIT = /^[0-9a-f]{7,64}$/;
const FULL_SHA = /^(?:[0-9a-f]{40}|[0-9a-f]{64})$/;

/** 16 進のコミット ID（短縮可、7–64 桁、小文字）。 */
export function isHexCommitId(value: string): boolean {
  return HEX_COMMIT.test(value);
}

/** 完全な SHA-1（40 桁）または SHA-256（64 桁）の小文字 16 進。 */
export function isFullCommitSha(value: string): boolean {
  return FULL_SHA.test(value);
}

/** パスが共有 lockfile を指すか（ファイル名の大文字小文字は区別しない）。 */
export function isSharedLockfilePath(path: string): boolean {
  const name = path.split('/').pop() ?? path;
  return LOCKFILE_NAME_SET.has(name.toLowerCase());
}

function pathKey(path: string): string {
  return path.normalize('NFC').toLowerCase();
}

function escapeRegExp(text: string): string {
  return text.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

/** ブランチが保護対象に一致するか（大文字小文字不問。`*` はワイルドカード）。 */
export function matchesProtectedBranch(branch: string, patterns: readonly string[]): boolean {
  const target = branch.toLowerCase();
  return patterns.some((pattern) => {
    const lowered = pattern.toLowerCase();
    if (!lowered.includes('*')) return target === lowered;
    const regex = new RegExp(`^${lowered.split('*').map(escapeRegExp).join('.*')}$`);
    return regex.test(target);
  });
}

// ---------------------------------------------------------------------------
// ベースリポジトリの状態検査
// ---------------------------------------------------------------------------

export type InProgressOperation = 'merge' | 'rebase' | 'cherry-pick' | 'revert' | 'bisect';

const IN_PROGRESS_MARKERS: ReadonlyArray<readonly [string, InProgressOperation]> = [
  ['MERGE_HEAD', 'merge'],
  ['REBASE_HEAD', 'rebase'],
  ['rebase-merge', 'rebase'],
  ['rebase-apply', 'rebase'],
  ['CHERRY_PICK_HEAD', 'cherry-pick'],
  ['REVERT_HEAD', 'revert'],
  ['BISECT_LOG', 'bisect'],
];

/** 進行中操作の検出結果。`ok: false`（Git ディレクトリを解決できない）を「進行中なし」と取り違えない。 */
type InProgressDetection = { ok: true; op: InProgressOperation | null } | { ok: false; detail: string };

interface BaseRepoState {
  isGitRepo: boolean;
  /**
   * `git rev-parse --show-toplevel` で確定したリポジトリルート（実機絶対パスなので返却値・エラーへは出さない）。
   * `repoDir` がサブディレクトリでも、以降の差分取得・マージ・状態検査はすべてこのルートで実行する。
   */
  root: string | null;
  headSha: string | null;
  /** `git status --porcelain=v1` の非空行（取得失敗時は安全側に 1 件の擬似行）。 */
  dirtyLines: string[];
  inProgress: InProgressDetection;
}

type RepoRootResult = { ok: true; root: string } | { ok: false; detail: string };

/** リポジトリのトップレベルを解決する。絶対パスは呼出し側の内部利用に留め、`detail` には含めない。 */
async function resolveRepoRoot(ctx: GitContext, cwd: string): Promise<RepoRootResult> {
  const top = await git(ctx, cwd, ['rev-parse', '--show-toplevel']);
  const root = top.stdout.replace(/\r?\n$/, '');
  if (!top.ok || root === '') return { ok: false, detail: gitFailureDetail('rev-parse --show-toplevel', top) };
  return { ok: true, root };
}

async function inspectBaseRepo(ctx: GitContext, repoDir: string): Promise<BaseRepoState> {
  const notRepo: BaseRepoState = { isGitRepo: false, root: null, headSha: null, dirtyLines: [], inProgress: { ok: true, op: null } };
  const inside = await git(ctx, repoDir, ['rev-parse', '--is-inside-work-tree']);
  if (!inside.ok || inside.stdout.trim() !== 'true') return notRepo;
  const top = await resolveRepoRoot(ctx, repoDir);
  if (!top.ok) return notRepo;
  const root = top.root;
  const head = await git(ctx, root, ['rev-parse', '--verify', '--quiet', 'HEAD^{commit}']);
  const headSha = head.ok && isFullCommitSha(head.stdout.trim()) ? head.stdout.trim() : null;
  const status = await git(ctx, root, ['status', '--porcelain=v1', '--untracked-files=all', '--ignore-submodules=none']);
  // 状態が取れないときは「汚れている」とみなす（不明を安全側に倒す）。
  const dirtyLines = status.ok ? status.stdout.split(/\r?\n/).filter((line) => line.length > 0) : ['?? (status unavailable)'];
  return { isGitRepo: true, root, headSha, dirtyLines, inProgress: await detectInProgress(ctx, root) };
}

/** 進行中の Git 操作を検出する。Git ディレクトリを解決できない場合は `ok: false`（呼出し側は失敗として扱うこと）。 */
async function detectInProgress(ctx: GitContext, cwd: string): Promise<InProgressDetection> {
  const gitDir = await git(ctx, cwd, ['rev-parse', '--absolute-git-dir']);
  const dir = gitDir.stdout.replace(/\r?\n$/, '');
  if (!gitDir.ok || dir === '') return { ok: false, detail: gitFailureDetail('rev-parse --absolute-git-dir', gitDir) };
  for (const [marker, operation] of IN_PROGRESS_MARKERS) {
    if (existsSync(join(dir, marker))) return { ok: true, op: operation };
  }
  return { ok: true, op: null };
}

/** 進行中操作が検出できて、かつ存在するときだけその種別を返す（検出失敗は null ではなく呼出し側で別途扱う）。 */
function inProgressOp(detected: InProgressDetection): InProgressOperation | null {
  return detected.ok ? detected.op : null;
}

function dirtyPathsOf(lines: readonly string[]): string[] {
  return lines.slice(0, MAX_DIRTY_PATHS_REPORTED).map((line) => redactText(line.slice(3)));
}

// ---------------------------------------------------------------------------
// Mode D 事前資格検査
// ---------------------------------------------------------------------------

export interface EligibilityUnit {
  unitId: string;
  /** 書込みを許可するパス（`TaskPacket.allowedPaths` / `ExecutionUnit.ownedPaths`）。 */
  allowedPaths: readonly string[];
}

export interface WorktreeSuppression {
  code: SuppressionCode;
  detail: string;
}

export interface WorktreeEligibilityInput extends GitContext {
  repoDir: string;
  /** 並列に動かす書込み単位。重複判定に使う（1 件以下なら重複判定はしない）。 */
  units?: readonly EligibilityUnit[];
  /** 共有契約（共有型・API 契約等）とみなすパス。呼出し側の設定値（コアには埋め込まない）。 */
  sharedContractPaths?: readonly string[];
}

export interface WorktreeEligibilityResult {
  eligible: boolean;
  suppressions: WorktreeSuppression[];
  environment: {
    isGitRepo: boolean;
    hasInitialCommit: boolean;
    baseCommit: string | null;
    dirty: boolean;
    dirtyPaths: string[];
    inProgressOperation: InProgressOperation | null;
  };
}

/**
 * Mode D（並列 worktree）の事前資格を検査する。抑止コードが 1 つでもあれば `eligible: false`（自動抑止・免除不可）。
 * 読み取り専用の git コマンドだけを実行し、ベースリポジトリを一切変更しない。
 */
export async function checkWorktreeEligibility(input: WorktreeEligibilityInput): Promise<WorktreeEligibilityResult> {
  const state = await inspectBaseRepo(input, input.repoDir);
  const suppressions: WorktreeSuppression[] = [];
  const environment: WorktreeEligibilityResult['environment'] = {
    isGitRepo: state.isGitRepo,
    hasInitialCommit: state.headSha !== null,
    baseCommit: state.headSha,
    dirty: state.dirtyLines.length > 0,
    dirtyPaths: dirtyPathsOf(state.dirtyLines),
    inProgressOperation: inProgressOp(state.inProgress),
  };

  if (!state.isGitRepo) {
    suppressions.push({ code: 'GIT_NOT_INITIALIZED', detail: 'not inside a git work tree' });
  } else if (state.headSha === null) {
    suppressions.push({ code: 'GIT_NOT_INITIALIZED', detail: 'repository has no initial commit' });
  } else {
    if (state.dirtyLines.length > 0) {
      suppressions.push({ code: 'DIRTY_BASE_REPO', detail: `${state.dirtyLines.length} uncommitted or untracked change(s) in the base repository` });
    }
    if (!state.inProgress.ok) {
      suppressions.push({ code: 'WORKTREE_UNAVAILABLE', detail: state.inProgress.detail });
    } else if (state.inProgress.op !== null) {
      suppressions.push({ code: 'DIRTY_BASE_REPO', detail: `a ${state.inProgress.op} operation is in progress in the base repository` });
    }
    const units = input.units ?? [];
    if (units.length >= 2 && state.root !== null) {
      suppressions.push(...(await detectOwnershipSuppressions(input, state.root, units, input.sharedContractPaths ?? [])));
    }
  }

  return { eligible: suppressions.length === 0, suppressions, environment };
}

async function listTrackedLockfiles(ctx: GitContext, repoDir: string): Promise<string[]> {
  const specs = SHARED_LOCKFILE_NAMES.map((name) => `:(glob)**/${name}`);
  const listed = await git(ctx, repoDir, ['ls-files', '-z', '--', ...specs]);
  if (!listed.ok) return [];
  return listed.stdout.split('\0').filter((p) => p.length > 0);
}

async function detectOwnershipSuppressions(
  ctx: GitContext,
  repoDir: string,
  units: readonly EligibilityUnit[],
  sharedContractPaths: readonly string[],
): Promise<WorktreeSuppression[]> {
  const out: WorktreeSuppression[] = [];

  let overlapping = false;
  for (let i = 0; i < units.length && !overlapping; i += 1) {
    for (let j = i + 1; j < units.length && !overlapping; j += 1) {
      const a = units[i];
      const b = units[j];
      if (a === undefined || b === undefined) continue;
      overlapping = a.allowedPaths.some((pa) => b.allowedPaths.some((pb) => pathsOverlap(pa, pb)));
    }
  }
  if (overlapping) out.push({ code: 'OVERLAPPING_OWNERSHIP', detail: 'allowedPaths overlap between parallel units' });

  // 同じ lockfile を変更し得る単位が 2 つ以上あるか（別々の lockfile は独立なので抑止しない）
  const tracked = await listTrackedLockfiles(ctx, repoDir);
  const candidates = new Map<string, string>();
  for (const lock of tracked) candidates.set(pathKey(lock), lock);
  for (const unit of units) {
    for (const allowed of unit.allowedPaths) {
      const normalized = normalizeRepoRelPath(allowed);
      if (normalized !== null && isSharedLockfilePath(normalized)) candidates.set(pathKey(normalized), normalized);
    }
  }
  const sharedLockfile = [...candidates.values()].some(
    (lock) => units.filter((u) => u.allowedPaths.some((allowed) => isPathWithinInsensitive(lock, allowed))).length >= 2,
  );
  if (sharedLockfile) out.push({ code: 'SHARED_LOCKFILE_EDIT', detail: 'multiple parallel units may edit the same shared lockfile' });

  if (sharedContractPaths.length > 0) {
    const contractUnits = units.filter((u) => u.allowedPaths.some((allowed) => sharedContractPaths.some((contract) => pathsOverlap(allowed, contract))));
    if (contractUnits.length >= 2) out.push({ code: 'SHARED_CONTRACT_EDIT', detail: 'multiple parallel units may edit a shared contract path' });
  }
  return out;
}

// ---------------------------------------------------------------------------
// 隔離 worktree の作成
// ---------------------------------------------------------------------------

export type WorktreeRejectionCode =
  | 'GIT_NOT_INITIALIZED'
  | 'DIRTY_BASE_REPO'
  | 'INVALID_REF'
  | 'INVALID_PATH'
  | 'INVALID_BASE_COMMIT'
  | 'BRANCH_EXISTS'
  | 'GIT_COMMAND_FAILED';

export interface CreateIsolatedWorktreeInput extends GitContext {
  repoDir: string;
  /** 作成先（絶対パス・ベースリポジトリの外）。 */
  worktreeDir: string;
  branch: string;
  baseCommit: string;
}

export type CreateIsolatedWorktreeResult =
  | {
      ok: true;
      branch: string;
      /** 完全な SHA に解決したベースコミット。 */
      baseCommit: string;
      /** 絶対パスを含まない論理参照（ディレクトリ名）。 */
      workspaceRef: string;
    }
  | { ok: false; code: WorktreeRejectionCode; detail: string };

function reject(code: WorktreeRejectionCode, detail: string): { ok: false; code: WorktreeRejectionCode; detail: string } {
  return { ok: false, code, detail };
}

/** OS ごとのパス区切り（POSIX では `\` はファイル名文字であり区切り文字ではない: R4-2）。 */
const PATH_SPLIT_RE = process.platform === 'win32' ? /[\\/]+/ : /\/+/;

/** パス文字列に未解決の親参照セグメント（`..`）が含まれるか（symlink と組合せた隔離迂回を入口で遮断する）。 */
function hasParentTraversal(targetPath: string): boolean {
  return targetPath.split(PATH_SPLIT_RE).includes('..');
}

/**
 * パスを実パスへ正規化する。ルートからセグメント単位で存在するプレフィックスに `realpathSync.native` を適用しながら
 * 進み、symlink を解決した上で `..` を評価することで、OS / Git が実際に操作するパスと一致させる（R2-3・R3-2・R4-2）。
 */
export function canonicalizePath(targetPath: string): string {
  const abs = isAbsolute(targetPath) ? targetPath : join(process.cwd(), targetPath);
  const parsedRoot = parse(abs).root;
  const rest = abs.slice(parsedRoot.length);
  const rawSegments = rest.split(PATH_SPLIT_RE).filter((s) => s.length > 0 && s !== '.');
  let current = parsedRoot;
  try {
    current = realpathSync.native(current);
  } catch {
    // 存在しないドライブ等ではそのまま進める
  }
  for (let i = 0; i < rawSegments.length; i += 1) {
    const seg = rawSegments[i]!;
    if (seg === '..') {
      current = dirname(current);
      continue;
    }
    const candidate = join(current, seg);
    try {
      current = realpathSync.native(candidate);
    } catch {
      const remaining: string[] = [seg];
      for (let j = i + 1; j < rawSegments.length; j += 1) {
        const next = rawSegments[j]!;
        if (next === '..') {
          if (remaining.length > 0) remaining.pop();
          else current = dirname(current);
        } else {
          remaining.push(next);
        }
      }
      return remaining.length === 0 ? current : join(current, ...remaining);
    }
  }
  return current;
}

/** 比較用のキー。Windows ではドライブレター・大文字小文字・`\\?\` 接頭辞を正規化する。 */
function comparableKey(path: string): string {
  const canon = canonicalizePath(path);
  return process.platform === 'win32' ? canon.replace(/^\\\\\?\\/, '').toLowerCase() : canon;
}

/** `childPath` が `parentPath` の配下（同一含む）か（両辺に `canonicalizePath` を適用して比較）。 */
export function isSameOrInsidePath(parentPath: string, childPath: string): boolean {
  const np = comparableKey(parentPath);
  const nc = comparableKey(childPath);
  return nc === np || nc.startsWith(np.endsWith(sep) ? np : `${np}${sep}`);
}

/**
 * ベースコミットから隔離 worktree（専用ブランチ）を作る。ベースリポジトリが汚れている・進行中操作がある・
 * ブランチ名やパスが不正・ベースコミットが存在しない場合は何も作らずに拒否する。
 */
export async function createIsolatedWorktree(input: CreateIsolatedWorktreeInput): Promise<CreateIsolatedWorktreeResult> {
  const { repoDir, worktreeDir, branch, baseCommit } = input;
  if (!isSafeRefName(branch)) return reject('INVALID_REF', 'branch name is not a safe ref name');
  if (!isHexCommitId(baseCommit)) return reject('INVALID_BASE_COMMIT', 'baseCommit must be a lowercase hex commit id');
  if (!isAbsolute(worktreeDir) || worktreeDir.includes('\0') || worktreeDir.startsWith('-') || hasParentTraversal(worktreeDir)) {
    return reject('INVALID_PATH', 'worktreeDir must be an absolute path without parent traversal segments');
  }
  if (isSameOrInsidePath(repoDir, worktreeDir)) return reject('INVALID_PATH', 'worktreeDir must be outside the base repository');

  const state = await inspectBaseRepo(input, repoDir);
  if (!state.isGitRepo || state.root === null || state.headSha === null) return reject('GIT_NOT_INITIALIZED', 'base repository is not initialized');
  // `repoDir` がサブディレクトリでも、リポジトリルート配下への作成は拒否する。
  if (isSameOrInsidePath(state.root, worktreeDir)) return reject('INVALID_PATH', 'worktreeDir must be outside the base repository');
  if (state.dirtyLines.length > 0) return reject('DIRTY_BASE_REPO', `${state.dirtyLines.length} uncommitted or untracked change(s) in the base repository`);
  if (!state.inProgress.ok) return reject('GIT_COMMAND_FAILED', state.inProgress.detail);
  if (state.inProgress.op !== null) return reject('DIRTY_BASE_REPO', `a ${state.inProgress.op} operation is in progress in the base repository`);
  const root = state.root;

  const resolved = await git(input, root, ['rev-parse', '--verify', '--quiet', `${baseCommit}^{commit}`]);
  const fullBase = resolved.stdout.trim();
  if (!resolved.ok || !isFullCommitSha(fullBase)) return reject('INVALID_BASE_COMMIT', 'baseCommit does not exist in the repository');

  const format = await git(input, root, ['check-ref-format', `refs/heads/${branch}`]);
  if (!format.ok) return reject('INVALID_REF', 'branch name is rejected by git check-ref-format');
  const existing = await git(input, root, ['show-ref', '--verify', '--quiet', `refs/heads/${branch}`]);
  if (existing.ok) return reject('BRANCH_EXISTS', 'branch already exists');

  const added = await git(input, root, ['worktree', 'add', '-b', branch, '--', worktreeDir, fullBase]);
  if (!added.ok) return reject('GIT_COMMAND_FAILED', gitFailureDetail('worktree add', added));
  return { ok: true, branch, baseCommit: fullBase, workspaceRef: basename(worktreeDir) };
}

// ---------------------------------------------------------------------------
// 差分検証（RG-HIGH-7 核心）
// ---------------------------------------------------------------------------

export type NameStatusLetter = 'A' | 'C' | 'D' | 'M' | 'R' | 'T' | 'U' | 'X' | 'B';

export interface NameStatusEntry {
  status: NameStatusLetter;
  /** `R` / `C` の類似度（0–100）。それ以外は null。 */
  score: number | null;
  /** `R`（改名元）/ `C`（コピー元）のパス。それ以外は null。 */
  oldPath: string | null;
  /** 変更後のパス。`D` では削除されたパス。 */
  newPath: string;
}

export class NameStatusParseError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'NameStatusParseError';
  }
}

const NAME_STATUS_TOKEN = /^([ACDMRTUXB])(\d{0,3})$/;

/**
 * `git diff --name-status -z` の出力を NUL 区切りで厳密にパースする（空白・改行・非 ASCII のパスに対応）。
 * 形式が不正（状態不明・パス欠落・空パス）なら `NameStatusParseError` を投げる。
 */
export function parseNameStatusZ(stdout: string): NameStatusEntry[] {
  const tokens = stdout.split('\0');
  if (tokens[tokens.length - 1] === '') tokens.pop();
  const entries: NameStatusEntry[] = [];
  let index = 0;
  while (index < tokens.length) {
    const statusToken = tokens[index] ?? '';
    index += 1;
    const match = NAME_STATUS_TOKEN.exec(statusToken);
    if (match === null) throw new NameStatusParseError('unrecognized name-status record');
    const status = match[1] as NameStatusLetter;
    const hasPair = status === 'R' || status === 'C';
    const paths = tokens.slice(index, index + (hasPair ? 2 : 1));
    index += paths.length;
    if (paths.length !== (hasPair ? 2 : 1) || paths.some((p) => p === '')) throw new NameStatusParseError('truncated name-status record');
    const score = match[2] === '' ? null : Number(match[2]);
    entries.push(
      hasPair
        ? { status, score, oldPath: paths[0] as string, newPath: paths[1] as string }
        : { status, score, oldPath: null, newPath: paths[0] as string },
    );
  }
  return entries;
}

export interface DiffScope {
  allowedPaths: readonly string[];
  readOnlyPaths: readonly string[];
  excludedPaths: readonly string[];
}

export type DiffViolationCode =
  | 'MODIFIED_READ_ONLY_PATH'
  | 'TOUCHED_EXCLUDED_PATH'
  | 'OUTSIDE_ALLOWED_PATHS'
  | 'INVALID_PATH'
  /** Git のパス名に `\` を含む（POSIX の実ファイル名か Windows 区切りか曖昧で、スコープ照合を迂回し得る）。 */
  | 'AMBIGUOUS_PATH';

export interface DiffViolation {
  code: DiffViolationCode;
  status: NameStatusLetter;
  /** 違反の原因になったパス（伏せ字化済み）。 */
  path: string;
  /** `R` / `C` のもう一方の端（伏せ字化済み）。 */
  counterpartPath: string | null;
}

export type DiffErrorCode = 'INVALID_BASE_COMMIT' | 'INVALID_REVIEWED_SHA' | 'GIT_COMMAND_FAILED' | 'DIFF_PARSE_ERROR';

export interface WorktreeDiffReport {
  /** エラーも違反も無いときだけ true。 */
  ok: boolean;
  entries: NameStatusEntry[];
  /** 変更に関与した正規化済みパス（`R` / `C` は両端、重複なし）。 */
  touchedPaths: string[];
  /** 共有 lockfile に触れたパス。 */
  lockfileChanges: string[];
  violations: DiffViolation[];
  error: { code: DiffErrorCode; detail: string } | null;
}

export interface InspectWorktreeDiffInput extends GitContext {
  repoDir: string;
  baseCommit: string;
  /** レビュー済みの完全 SHA。ブランチ名ではなく SHA に固定して検査する。 */
  reviewedCommitSha: string;
  scope: DiffScope;
}

function failedReport(code: DiffErrorCode, detail: string): WorktreeDiffReport {
  return { ok: false, entries: [], touchedPaths: [], lockfileChanges: [], violations: [], error: { code, detail } };
}

/**
 * Git の `-z` 出力に含まれる 1 パスを検証・正規化する（入力側スコープの正規化とは別経路）。
 * Git のパス区切りは OS を問わず `/` であり、`\` は POSIX では通常のファイル名文字である。
 * `\` を `/` へ読み替えると `ok\outside` が `ok/outside` に化けて許可範囲をすり抜けるため、`\` を含むパスは
 * 曖昧として拒否する。前後空白・不正パスは `INVALID_PATH`。
 */
export function classifyGitPath(raw: string): { ok: true; path: string } | { ok: false; code: 'AMBIGUOUS_PATH' | 'INVALID_PATH' } {
  if (raw.includes('\\')) return { ok: false, code: 'AMBIGUOUS_PATH' };
  const normalized = raw === raw.trim() ? normalizeRepoRelPath(raw) : null;
  return normalized === null ? { ok: false, code: 'INVALID_PATH' } : { ok: true, path: normalized };
}

export interface DiffEvaluation {
  violations: DiffViolation[];
  /** 変更に関与した正規化済みパス（`R` / `C` は両端、重複なし）。 */
  touchedPaths: string[];
  lockfileChanges: string[];
}

/**
 * パース済みの name-status エントリをスコープに照合する（純粋関数）。
 * `R` / `C` はともに両端を `allowedPaths` / `readOnlyPaths` / `excludedPaths` に照合する（コピー元の範囲外参照も拒否）。
 * 許可範囲（`allowedPaths`）は大文字小文字を厳密に区別し、`readOnlyPaths` / `excludedPaths` は大文字小文字不問で判定する。
 */
export function evaluateDiffEntries(entries: readonly NameStatusEntry[], scope: DiffScope): DiffEvaluation {
  const violations: DiffViolation[] = [];
  const touched = new Map<string, string>();
  const lockfiles = new Set<string>();

  for (const entry of entries) {
    const rawEnds = entry.oldPath === null ? [entry.newPath] : [entry.oldPath, entry.newPath];
    const normalizedEnds: string[] = [];
    let invalid = false;
    for (const raw of rawEnds) {
      const classified = classifyGitPath(raw);
      if (!classified.ok) {
        invalid = true;
        violations.push({
          code: classified.code,
          status: entry.status,
          path: redactText(raw),
          counterpartPath: rawEnds.length === 2 ? redactText(raw === rawEnds[0] ? (rawEnds[1] as string) : (rawEnds[0] as string)) : null,
        });
      } else {
        normalizedEnds.push(classified.path);
        touched.set(pathKey(classified.path), classified.path);
        if (isSharedLockfilePath(classified.path)) lockfiles.add(classified.path);
      }
    }
    if (invalid) continue;

    const [first, second] = normalizedEnds;
    const oldNorm = entry.oldPath === null ? null : (first as string);
    const newNorm = entry.oldPath === null ? (first as string) : (second as string);

    const pushViolation = (code: DiffViolationCode, path: string): void => {
      const counterpart = path === newNorm ? oldNorm : newNorm;
      violations.push({ code, status: entry.status, path: redactText(path), counterpartPath: oldNorm === null || counterpart === null ? null : redactText(counterpart) });
    };

    // 両端（`R` の旧パス・`C` のコピー元を含む）をすべて照合する
    for (const path of normalizedEnds) {
      if (scope.readOnlyPaths.some((ro) => isPathWithinInsensitive(path, ro))) pushViolation('MODIFIED_READ_ONLY_PATH', path);
      if (scope.excludedPaths.some((ex) => isPathWithinInsensitive(path, ex))) pushViolation('TOUCHED_EXCLUDED_PATH', path);
      if (!scope.allowedPaths.some((allowed) => isPathWithin(path, allowed))) pushViolation('OUTSIDE_ALLOWED_PATHS', path);
    }
  }

  return { violations, touchedPaths: [...touched.values()], lockfileChanges: [...lockfiles] };
}

/**
 * `git diff --name-status -z` の共通オプション。大量の変更でも rename / copy 検出を打ち切らせない（打ち切りは迂回経路になる）。
 * `--no-relative` は `diff.relative=true` 設定＋サブディレクトリ実行で、ディレクトリ外の変更が出力から消えるのを防ぐ。
 */
const NAME_STATUS_DIFF_FLAGS: readonly string[] = [
  '--no-ext-diff',
  '--name-status',
  '-z',
  '-M',
  '-C',
  '--find-copies-harder',
  '-l0',
  '--no-relative',
  '--ignore-submodules=none',
];

/**
 * `baseCommit..reviewedCommitSha` の差分を検査する。
 * rename / copy は両端のパスを検証し、`readOnlyPaths` / `excludedPaths` → `allowedPaths` への迂回と、
 * `allowedPaths` 外からのコピーを遮断する。
 */
export async function inspectWorktreeDiff(input: InspectWorktreeDiffInput): Promise<WorktreeDiffReport> {
  const { repoDir, baseCommit, reviewedCommitSha, scope } = input;
  if (!isHexCommitId(baseCommit)) return failedReport('INVALID_BASE_COMMIT', 'baseCommit must be a lowercase hex commit id');
  if (!isFullCommitSha(reviewedCommitSha)) return failedReport('INVALID_REVIEWED_SHA', 'reviewedCommitSha must be a full 40/64-digit hex SHA');

  const top = await resolveRepoRoot(input, repoDir);
  if (!top.ok) return failedReport('GIT_COMMAND_FAILED', top.detail);

  const diff = await git(input, top.root, ['diff', ...NAME_STATUS_DIFF_FLAGS, `${baseCommit}..${reviewedCommitSha}`, '--']);
  if (!diff.ok) return failedReport('GIT_COMMAND_FAILED', gitFailureDetail('diff', diff));

  let entries: NameStatusEntry[];
  try {
    entries = parseNameStatusZ(diff.stdout);
  } catch {
    return failedReport('DIFF_PARSE_ERROR', 'git diff output could not be parsed');
  }

  const evaluation = evaluateDiffEntries(entries, scope);
  return {
    ok: evaluation.violations.length === 0,
    entries,
    touchedPaths: evaluation.touchedPaths,
    lockfileChanges: evaluation.lockfileChanges,
    violations: evaluation.violations,
    error: null,
  };
}

// ---------------------------------------------------------------------------
// 順次統合（RG-HIGH-7 核心）
// ---------------------------------------------------------------------------

export type ChildTaskStatus = 'completed' | 'failed' | 'cancelled' | 'running' | 'unknown';

export interface IntegrationUnit {
  unitId: string;
  status: ChildTaskStatus;
  branch: string;
  baseCommit: string;
  /** レビューした時点の完全 SHA。統合はこの SHA に固定する。 */
  reviewedCommitSha: string;
  scope: DiffScope;
}

export type IntegrationRejectionCode =
  | 'NO_UNITS'
  | 'DUPLICATE_UNIT'
  | 'GIT_NOT_INITIALIZED'
  | 'DETACHED_HEAD'
  | 'PROTECTED_BRANCH_BLOCKED'
  | 'TARGET_BRANCH_CHECKED_OUT'
  | 'BRANCH_EXISTS'
  | 'DIRTY_BASE_REPO'
  | 'CHILD_TASK_FAILED'
  | 'INVALID_REF'
  | 'INVALID_REVIEWED_SHA'
  | 'INVALID_BASE_COMMIT'
  | 'BRANCH_NOT_FOUND'
  | 'HEAD_MOVED_PAST_REVIEWED_SHA'
  | 'BASE_NOT_ANCESTOR'
  | 'SCOPE_VIOLATION'
  | 'DIFF_FAILED'
  | 'SHARED_LOCKFILE_CONFLICT'
  | 'SAME_FILE_CONFLICT'
  | 'MERGE_CONFLICT'
  | 'MERGE_ABORT_FAILED'
  | 'GIT_COMMAND_FAILED';

export interface IntegrationRejection {
  code: IntegrationRejectionCode;
  unitId: string | null;
  detail: string;
}

/** 統合結果を公開する Mochiya 専用 ref 名前空間（`refs/heads/*` や `HEAD` / `git switch --orphan` と構造的に非干渉: R13-1）。 */
export const INTEGRATION_REF_PREFIX = 'refs/mochiya/integrations/';

export interface IntegrateSequentiallyInput extends GitContext {
  repoDir: string;
  /**
   * 統合の起点となる基準コミット SHA（16 進、短縮可）。
   * 既存ブランチを直接書き換えないため、このコミットを起点にオブジェクトストア上で全単位を順次統合する。
   */
  baseCommit: string;
  /**
   * 実行ごとに新規作成する専用統合名（例: `integration/run-1`）。
   * 通常ブランチ（`refs/heads/*`）への直接公開による並行 `git switch` / `git switch --orphan`（`post-index-change` フック含む）
   * との競合を構造的に排除するため、`refs/mochiya/integrations/<targetBranch>` 名前空間へゼロ OID CAS `update-ref` で
   * 一度だけ原子的に公開する（R12-1 / R13-1）。
   */
  targetBranch: string;
  units: readonly IntegrationUnit[];
  /** 追加で保護するブランチ。`DEFAULT_PROTECTED_BRANCHES`（`main` / `master` / `release/*` / `production`）との和集合で評価し、既定は解除できない。 */
  protectedBranches?: readonly string[];
}

export interface IntegrateSequentiallyResult {
  ok: boolean;
  /** 統合先名（保護ブランチ拒否・検出不能なら null）。 */
  integrationBranch: string | null;
  /** 実際に公開した専用 ref（`refs/mochiya/integrations/<targetBranch>`。未公開・拒否時は null）。 */
  integrationRef: string | null;
  /** 統合済みの単位 ID（統合した順）。 */
  integrated: string[];
  headBefore: string | null;
  headAfter: string | null;
  /** 共有 lockfile を変更した単位とそのパス（統合は許可された単位のみ。報告用）。 */
  lockfileChanges: Array<{ unitId: string; paths: string[] }>;
  rejections: IntegrationRejection[];
}

function rejected(
  rejections: IntegrationRejection[],
  extra: Partial<IntegrateSequentiallyResult> = {},
): IntegrateSequentiallyResult {
  return { ok: false, integrationBranch: null, integrationRef: null, integrated: [], headBefore: null, headAfter: null, lockfileChanges: [], rejections, ...extra };
}

interface ValidatedUnit {
  unit: IntegrationUnit;
  report: WorktreeDiffReport;
}

/**
 * 指定 ref（`refs/heads/...`）をチェックアウトしている全 worktree パス（`comparableKey` 化済み）を返す。
 * `worktree list --porcelain -z` の NUL 区切り出力を直接パースするため、パス中の改行・CRLF の影響を受けない。
 */
async function listRefCheckoutKeys(
  ctx: GitContext,
  repoDir: string,
  targetRef: string,
): Promise<{ ok: true; keys: string[] } | { ok: false; detail: string }> {
  const listed = await git(ctx, repoDir, ['worktree', 'list', '--porcelain', '-z']);
  if (!listed.ok) return { ok: false, detail: gitFailureDetail('worktree list', listed) };
  const needle = `branch ${targetRef}`;
  const caseInsensitive = process.platform === 'win32' || process.platform === 'darwin';
  const needleLower = needle.toLowerCase();
  const keys: string[] = [];
  let currentWorktree: string | null = null;
  for (const record of listed.stdout.split('\0')) {
    if (record === '') {
      currentWorktree = null;
      continue;
    }
    if (record.startsWith('worktree ')) {
      currentWorktree = record.slice('worktree '.length);
      continue;
    }
    const matched = caseInsensitive ? record.toLowerCase() === needleLower : record === needle;
    if (matched && currentWorktree !== null) {
      keys.push(comparableKey(currentWorktree));
    }
  }
  return { ok: true, keys };
}

/** 指定 ref（`refs/heads/...`）がいずれかの worktree（メイン含む・unborn orphan ブランチ含む）にチェックアウトされているか検査する。 */
async function isRefCheckedOut(
  ctx: GitContext,
  repoDir: string,
  targetRef: string,
): Promise<{ ok: true; checkedOut: boolean } | { ok: false; detail: string }> {
  const listed = await listRefCheckoutKeys(ctx, repoDir, targetRef);
  if (!listed.ok) return listed;
  return { ok: true, checkedOut: listed.keys.length > 0 };
}

/** 指定 ref がシンボリック ref でないことを確認する（`refs/heads/alias -> refs/heads/main` のような迂回を遮断）。 */
async function checkNotSymbolicRef(
  ctx: GitContext,
  repoDir: string,
  targetRef: string,
): Promise<{ ok: true } | { ok: false; code: 'INVALID_REF' | 'GIT_COMMAND_FAILED'; detail: string }> {
  const sym = await git(ctx, repoDir, ['symbolic-ref', '--quiet', targetRef]);
  if (sym.ok) return { ok: false, code: 'INVALID_REF', detail: 'targetBranch must not be a symbolic ref' };
  if (sym.exitCode !== 1) return { ok: false, code: 'GIT_COMMAND_FAILED', detail: gitFailureDetail('symbolic-ref', sym) };
  return { ok: true };
}

/**
 * 隔離 worktree のブランチを、`baseCommit` を起点に決定的順序（`unitId` 昇順）でオブジェクトストア上のみで
 * `--no-ff` 統合し、全単位が検証に通った後に未存在の専用統合ブランチ（`targetBranch`）をゼロ OID の
 * 原子的 create-only `update-ref` で一度だけ公開する。
 *
 * 既存ブランチ・作業ツリー・`.git/index`・`HEAD`・保護ブランチを一切変更しないため、並行 `git switch`
 * （`post-index-change` フック停止含む）による index 汚染・利用者編集の上書きが構造的に発生しない（RG-HIGH-7 / R12-1）。
 */
export async function integrateSequentially(input: IntegrateSequentiallyInput): Promise<IntegrateSequentiallyResult> {
  if (input.units.length === 0) return rejected([{ code: 'NO_UNITS', unitId: null, detail: 'no units to integrate' }]);

  const integrationBranch = input.targetBranch;
  if (!isSafeRefName(integrationBranch)) {
    return rejected([{ code: 'INVALID_REF', unitId: null, detail: 'targetBranch is not a safe ref name' }]);
  }
  const protectedBranches = [...DEFAULT_PROTECTED_BRANCHES, ...(input.protectedBranches ?? [])];
  if (matchesProtectedBranch(integrationBranch, protectedBranches)) {
    return rejected(
      [{ code: 'PROTECTED_BRANCH_BLOCKED', unitId: null, detail: `refusing to integrate directly into protected branch ${redactText(integrationBranch)}` }],
      { integrationBranch },
    );
  }
  if (!isHexCommitId(input.baseCommit)) {
    return rejected([{ code: 'INVALID_BASE_COMMIT', unitId: null, detail: 'baseCommit must be a lowercase hex commit id' }], { integrationBranch });
  }

  // R2-1: `repoDir` がサブディレクトリでも、以降の git 実行はすべて確定したリポジトリルートで行う。
  const top = await resolveRepoRoot(input, input.repoDir);
  if (!top.ok) {
    return rejected([{ code: 'GIT_NOT_INITIALIZED', unitId: null, detail: 'base repository is not initialized' }], { integrationBranch });
  }
  const repoDir = top.root;

  const targetRef = `${INTEGRATION_REF_PREFIX}${integrationBranch}`;
  const format = await git(input, repoDir, ['check-ref-format', targetRef]);
  if (!format.ok) {
    return rejected([{ code: 'INVALID_REF', unitId: null, detail: 'targetBranch is rejected by git check-ref-format' }], { integrationBranch });
  }
  const initialSym = await checkNotSymbolicRef(input, repoDir, targetRef);
  if (!initialSym.ok) {
    return rejected([{ code: initialSym.code, unitId: null, detail: initialSym.detail }], { integrationBranch });
  }
  // R12-1 / R13-1: 未存在の専用 ref（`refs/mochiya/integrations/<targetBranch>`）のみを受け入れる。
  // `refs/heads/*` には一切書き込まないため、`git switch` / `git switch --orphan`（`post-index-change` フック含む）と
  // 構造的に競合しない。
  const existingShow = await git(input, repoDir, ['show-ref', '--verify', '--quiet', targetRef]);
  const existingRev = await git(input, repoDir, ['rev-parse', '--verify', '--quiet', targetRef]);
  if (existingShow.ok || existingRev.ok) {
    return rejected(
      [{ code: 'BRANCH_EXISTS', unitId: null, detail: `integration ref for ${redactText(integrationBranch)} already exists; use a fresh targetBranch per run` }],
      { integrationBranch },
    );
  }
  const initialChecked = await isRefCheckedOut(input, repoDir, targetRef);
  if (!initialChecked.ok) {
    return rejected([{ code: 'GIT_COMMAND_FAILED', unitId: null, detail: initialChecked.detail }], { integrationBranch });
  }
  if (initialChecked.checkedOut) {
    return rejected(
      [{ code: 'TARGET_BRANCH_CHECKED_OUT', unitId: null, detail: `integration ref for ${redactText(integrationBranch)} is checked out in a worktree` }],
      { integrationBranch },
    );
  }

  const baseResolved = await git(input, repoDir, ['rev-parse', '--verify', '--quiet', `${input.baseCommit}^{commit}`]);
  const headBefore = baseResolved.stdout.trim();
  if (!baseResolved.ok || !isFullCommitSha(headBefore)) {
    return rejected([{ code: 'INVALID_BASE_COMMIT', unitId: null, detail: 'baseCommit does not exist in the repository' }], { integrationBranch });
  }

  // --- 単位の事前検証（統合前にすべて。1 件でも違反があれば 1 コミットも統合しない） ---
  const units = [...input.units].sort((a, b) => (a.unitId < b.unitId ? -1 : a.unitId > b.unitId ? 1 : 0));
  const rejections: IntegrationRejection[] = [];
  const validated: ValidatedUnit[] = [];
  const seen = new Set<string>();

  for (const unit of units) {
    if (seen.has(unit.unitId)) {
      rejections.push({ code: 'DUPLICATE_UNIT', unitId: redactText(unit.unitId), detail: 'duplicate unitId' });
      continue;
    }
    seen.add(unit.unitId);
    const report = await validateUnit({ ...input, repoDir }, unit, headBefore, rejections);
    if (report !== null) validated.push({ unit, report });
  }

  if (rejections.length === 0) rejections.push(...detectCrossUnitConflicts(validated));
  if (rejections.length > 0) return rejected(rejections, { integrationBranch, headBefore });

  const lockfileChanges = validated
    .filter((v) => v.report.lockfileChanges.length > 0)
    .map((v) => ({ unitId: v.unit.unitId, paths: v.report.lockfileChanges }));

  // --- 順次統合（オブジェクトストア完結: merge-tree → diff → commit-tree。ref 書込みは末尾の原子的 1 回のみ） ---
  let currentHead = headBefore;
  const integrated: string[] = [];
  for (const { unit } of validated) {
    const unitId = redactText(unit.unitId);
    const failObj = (failures: IntegrationRejection[]): IntegrateSequentiallyResult =>
      rejected(failures, { integrationBranch, integrated: [], headBefore, headAfter: null, lockfileChanges });

    // 1. 既統合（Already up to date）確認
    const already = await git(input, repoDir, ['merge-base', '--is-ancestor', unit.reviewedCommitSha, currentHead]);
    if (already.ok) {
      integrated.push(unitId);
      continue;
    }
    if (already.exitCode !== 1) {
      return failObj([{ code: 'GIT_COMMAND_FAILED', unitId, detail: gitFailureDetail('merge-base --is-ancestor', already) }]);
    }

    // 2. 作業ツリー・index に一切触れずオブジェクトストア上で 3-way マージツリーを計算
    const mergedTree = await git(input, repoDir, ['merge-tree', '--write-tree', '--no-messages', currentHead, unit.reviewedCommitSha]);
    if (!mergedTree.ok) {
      const conflict = mergedTree.exitCode === 1;
      return failObj([{ code: conflict ? 'MERGE_CONFLICT' : 'GIT_COMMAND_FAILED', unitId, detail: gitFailureDetail('merge-tree', mergedTree) }]);
    }
    const treeSha = mergedTree.stdout.split(/\r?\n/)[0]?.trim() ?? '';
    if (!isFullCommitSha(treeSha)) {
      return failObj([{ code: 'GIT_COMMAND_FAILED', unitId, detail: 'merge-tree did not produce a valid tree SHA' }]);
    }

    // 3. R1-2 / R3-1 / R6-2: 統合直前コミットと不変マージツリーの差分へスコープ検証を適用
    const result = await git(input, repoDir, ['diff', ...NAME_STATUS_DIFF_FLAGS, currentHead, treeSha, '--']);
    if (!result.ok) return failObj([{ code: 'DIFF_FAILED', unitId, detail: gitFailureDetail('diff', result) }]);
    let resultEntries: NameStatusEntry[];
    try {
      resultEntries = parseNameStatusZ(result.stdout);
    } catch {
      return failObj([{ code: 'DIFF_FAILED', unitId, detail: 'merge result diff could not be parsed' }]);
    }
    const resultEvaluation = evaluateDiffEntries(resultEntries, unit.scope);
    if (resultEvaluation.violations.length > 0) {
      const summary = resultEvaluation.violations
        .slice(0, 5)
        .map((v) => `${v.code}:${v.path}`)
        .join(', ');
      return failObj([{ code: 'SCOPE_VIOLATION', unitId, detail: redactText(`merge result has ${resultEvaluation.violations.length} scope violation(s): ${summary}`) }]);
    }

    // 4. 検証済みの不変マージツリーだけから --no-ff マージコミットを構築（利用者の index は一切参照しない）
    const safeUnitLabel = unitId.replace(/[\r\n]+/g, ' ');
    const commitMsg = `Merge unit ${safeUnitLabel} (${unit.reviewedCommitSha.slice(0, 12)})`;
    const created = await git(input, repoDir, ['commit-tree', treeSha, '-p', currentHead, '-p', unit.reviewedCommitSha, '-m', commitMsg]);
    if (!created.ok) return failObj([{ code: 'GIT_COMMAND_FAILED', unitId, detail: gitFailureDetail('commit-tree', created) }]);
    const mergeCommitSha = created.stdout.trim();
    if (!isFullCommitSha(mergeCommitSha)) {
      return failObj([{ code: 'GIT_COMMAND_FAILED', unitId, detail: 'commit-tree did not produce a valid commit SHA' }]);
    }

    currentHead = mergeCommitSha;
    integrated.push(unitId);
  }

  // --- 公開（R12-1）: 未存在 ref をゼロ OID の原子的 create-only `update-ref` で一度だけ作成 ---
  const preChecked = await isRefCheckedOut(input, repoDir, targetRef);
  if (!preChecked.ok) {
    return rejected([{ code: 'GIT_COMMAND_FAILED', unitId: null, detail: preChecked.detail }], { integrationBranch, integrated: [], headBefore, headAfter: null, lockfileChanges });
  }
  if (preChecked.checkedOut) {
    return rejected(
      [{ code: 'TARGET_BRANCH_CHECKED_OUT', unitId: null, detail: `targetBranch ${redactText(integrationBranch)} became checked out before publication` }],
      { integrationBranch, integrated: [], headBefore, headAfter: null, lockfileChanges },
    );
  }

  const zeroOid = '0'.repeat(headBefore.length);
  const published = await git(input, repoDir, ['update-ref', '--no-deref', targetRef, currentHead, zeroOid]);
  if (!published.ok) {
    const raced = await git(input, repoDir, ['show-ref', '--verify', '--quiet', targetRef]);
    const code: IntegrationRejectionCode = raced.ok ? 'BRANCH_EXISTS' : 'GIT_COMMAND_FAILED';
    return rejected(
      [{ code, unitId: null, detail: raced.ok ? `targetBranch ${redactText(integrationBranch)} was created concurrently before publication` : gitFailureDetail('update-ref', published) }],
      { integrationBranch, integrated: [], headBefore, headAfter: null, lockfileChanges },
    );
  }

  // R11-2: 公開後の ref 一致と非チェックアウト状態（並行 `switch --orphan` 含む）を検証。異常時も自動ロールバックは行わず実測 SHA と要手動確認を明示する。
  const refAfter = await git(input, repoDir, ['rev-parse', '--verify', '--quiet', `${targetRef}^{commit}`]);
  const postChecked = await isRefCheckedOut(input, repoDir, targetRef);
  const actualAfter = refAfter.ok && isFullCommitSha(refAfter.stdout.trim()) ? refAfter.stdout.trim() : null;
  const orphanRaced = postChecked.ok && postChecked.checkedOut;
  if (actualAfter !== currentHead || !postChecked.ok || orphanRaced) {
    const primaryCode: IntegrationRejectionCode = orphanRaced ? 'TARGET_BRANCH_CHECKED_OUT' : 'GIT_COMMAND_FAILED';
    return rejected(
      [
        {
          code: primaryCode,
          unitId: null,
          detail: orphanRaced
            ? 'targetBranch became checked out concurrently around publication; automatic rollback disabled (manual verification required)'
            : 'post-publication verification of targetBranch failed; automatic rollback disabled (manual verification required)',
        },
        {
          code: 'MERGE_ABORT_FAILED',
          unitId: null,
          detail: 'automatic ref rollback is disabled after publication; inspect targetBranch ref manually',
        },
      ],
      { integrationBranch, integrated: [], headBefore, headAfter: actualAfter, lockfileChanges },
    );
  }

  return {
    ok: true,
    integrationBranch,
    integrationRef: targetRef,
    integrated,
    headBefore,
    headAfter: currentHead,
    lockfileChanges,
    rejections: [],
  };
}

/** 単位 1 件を検証し、拒否理由を `rejections` へ追加する。検査に通れば差分レポートを返す。 */
async function validateUnit(
  ctx: GitContext & { repoDir: string },
  unit: IntegrationUnit,
  integrationHeadSha: string,
  rejections: IntegrationRejection[],
): Promise<WorktreeDiffReport | null> {
  const unitId = redactText(unit.unitId);
  const add = (code: IntegrationRejectionCode, detail: string): null => {
    rejections.push({ code, unitId, detail });
    return null;
  };

  if (unit.status !== 'completed') return add('CHILD_TASK_FAILED', `child task status is ${unit.status}, not completed`);
  if (!isSafeRefName(unit.branch)) return add('INVALID_REF', 'branch name is not a safe ref name');
  if (!isFullCommitSha(unit.reviewedCommitSha)) return add('INVALID_REVIEWED_SHA', 'reviewedCommitSha must be a full 40/64-digit hex SHA');
  if (!isHexCommitId(unit.baseCommit)) return add('INVALID_BASE_COMMIT', 'baseCommit must be a lowercase hex commit id');

  const tip = await git(ctx, ctx.repoDir, ['rev-parse', '--verify', '--quiet', `refs/heads/${unit.branch}^{commit}`]);
  if (!tip.ok) return add('BRANCH_NOT_FOUND', 'unit branch does not exist');
  if (tip.stdout.trim() !== unit.reviewedCommitSha) {
    return add('HEAD_MOVED_PAST_REVIEWED_SHA', 'branch head differs from the reviewed commit SHA; re-review required');
  }

  const base = await git(ctx, ctx.repoDir, ['rev-parse', '--verify', '--quiet', `${unit.baseCommit}^{commit}`]);
  if (!base.ok) return add('INVALID_BASE_COMMIT', 'baseCommit does not exist in the repository');
  const baseSha = base.stdout.trim();
  const ancestor = await git(ctx, ctx.repoDir, ['merge-base', '--is-ancestor', baseSha, unit.reviewedCommitSha]);
  if (!ancestor.ok) return add('BASE_NOT_ANCESTOR', 'reviewed commit does not descend from baseCommit');
  // 統合先ブランチが baseCommit を含まない場合は、差分検査に現れない変更が混入し得るため拒否する。
  const baseOnIntegration = await git(ctx, ctx.repoDir, ['merge-base', '--is-ancestor', baseSha, integrationHeadSha]);
  if (!baseOnIntegration.ok) return add('BASE_NOT_ANCESTOR', 'baseCommit is not an ancestor of the integration branch HEAD');

  const report = await inspectWorktreeDiff({ ...ctx, baseCommit: unit.baseCommit, reviewedCommitSha: unit.reviewedCommitSha, scope: unit.scope });
  if (report.error !== null) return add('DIFF_FAILED', `${report.error.code}: ${report.error.detail}`);
  if (report.violations.length > 0) {
    const summary = report.violations
      .slice(0, 5)
      .map((v) => `${v.code}:${v.path}`)
      .join(', ');
    return add('SCOPE_VIOLATION', `${report.violations.length} scope violation(s): ${summary}`);
  }
  return report;
}

/** 単位間で同一ファイル・共有 lockfile を変更していないか検査する（統合前に拒否する）。 */
function detectCrossUnitConflicts(validated: readonly ValidatedUnit[]): IntegrationRejection[] {
  const owners = new Map<string, { path: string; unitIds: string[] }>();
  for (const { unit, report } of validated) {
    for (const path of report.touchedPaths) {
      const key = pathKey(path);
      const entry = owners.get(key) ?? { path, unitIds: [] };
      entry.unitIds.push(unit.unitId);
      owners.set(key, entry);
    }
  }
  const conflicts: IntegrationRejection[] = [];
  for (const { path, unitIds } of owners.values()) {
    if (unitIds.length < 2) continue;
    conflicts.push({
      code: isSharedLockfilePath(path) ? 'SHARED_LOCKFILE_CONFLICT' : 'SAME_FILE_CONFLICT',
      unitId: null,
      detail: `${redactText(path)} is changed by ${unitIds.length} units: ${unitIds.map((id) => redactText(id)).join(', ')}`,
    });
  }
  return conflicts;
}

// ---------------------------------------------------------------------------
// worktree の片付け（dirty は非破壊保全）
// ---------------------------------------------------------------------------

export type CleanupCode = 'NOT_A_WORKTREE' | 'WORKTREE_MISSING' | 'INVALID_PATH' | 'WRITER_NOT_CONFIRMED_STOPPED' | 'RESTORE_CONFLICT' | 'GIT_COMMAND_FAILED';

export interface CleanupWorktreeInput extends GitContext {
  repoDir: string;
  worktreeDir: string;
  /**
   * 書込み主体（子プロセスおよびその子孫）の終了・排他が確認できたときのみ `true` を渡す（R12-2 fail-closed）。
   * 省略または `false` の場合は未確認とみなし、ディレクトリを一切変更せず保全する。
   */
  writerStopped?: boolean;
}

export interface CleanupWorktreeResult {
  removed: boolean;
  /** 未コミット変更・未追跡ファイルがあるため削除せずに保全した。 */
  preservedDirty: boolean;
  dirtyCount: number;
  code: CleanupCode | null;
  detail: string | null;
}

function cleanupResult(partial: Partial<CleanupWorktreeResult>): CleanupWorktreeResult {
  return { removed: false, preservedDirty: false, dirtyCount: 0, code: null, detail: null, ...partial };
}

type WorktreeCleanliness =
  | { ok: true; clean: true }
  | { ok: true; clean: false; dirtyCount: number; detail: string }
  | { ok: false; detail: string };

/**
 * worktree 内のローカル変更・未追跡・ignore ファイル・index 省略フラグ（`--assume-unchanged` / `--skip-worktree`）・
 * 進行中 Git 操作を網羅検査する（R10-3 / R11-3）。
 */
async function inspectWorktreeCleanliness(ctx: GitContext, dir: string): Promise<WorktreeCleanliness> {
  // R10-3: `--ignored=matching` で `.gitignore` / `.git/info/exclude` 対象のローカルファイルも検出する
  const status = await git(ctx, dir, [
    'status',
    '--porcelain=v1',
    '--untracked-files=all',
    '--ignored=matching',
    '--ignore-submodules=none',
  ]);
  if (!status.ok) return { ok: false, detail: gitFailureDetail('status', status) };
  const statusCount = status.stdout.split(/\r?\n/).filter((line) => line.length > 0).length;

  // R11-3: `ls-files -v -z` で `--assume-unchanged`（小文字タグ）や `--skip-worktree`（`S`）等の index 省略フラグを検出する
  const lsFiles = await git(ctx, dir, ['ls-files', '-v', '-z']);
  if (!lsFiles.ok) return { ok: false, detail: gitFailureDetail('ls-files -v', lsFiles) };
  const flaggedCount = lsFiles.stdout
    .split('\0')
    .filter((entry) => entry.length > 0 && entry[0] !== 'H').length;

  const detected = await detectInProgress(ctx, dir);
  if (!detected.ok) return { ok: false, detail: detected.detail };
  const inProgress = detected.op;

  if (statusCount > 0 || flaggedCount > 0 || inProgress !== null) {
    const dirtyCount = Math.max(statusCount + flaggedCount, inProgress !== null ? 1 : 0);
    const detail =
      inProgress !== null
        ? `in-progress ${inProgress} operation preserved; worktree not removed`
        : flaggedCount > 0
          ? `${flaggedCount} index-flagged (assume-unchanged/skip-worktree) and ${statusCount} modified/untracked/ignored entry(ies) preserved; worktree not removed`
          : `${statusCount} uncommitted, untracked, or ignored change(s) preserved; worktree not removed`;
    return { ok: true, clean: false, dirtyCount, detail };
  }
  return { ok: true, clean: true };
}

/**
 * Linux の `/proc` を走査し、対象ディレクトリ配下へのオープン FD または cwd を保持しているプロセス（自プロセス含む）が
 * 存在するか検査する（R14-3: 開いたままの `r+` FD や cwd 保持プロセスによる遅延書込みを事前・削除直前の両方で遮断）。
 */
function hasOpenHandleInDirs(targetDirs: readonly string[]): boolean {
  if (process.platform !== 'linux' || !existsSync('/proc')) return false;
  const prefixes = targetDirs.map((d) => {
    const canon = canonicalizePath(d);
    return canon.endsWith('/') ? canon.slice(0, -1) : canon;
  });
  const matchesTarget = (rawTarget: string): boolean => {
    const cleaned = rawTarget.replace(/ \(deleted\)$/, '');
    return prefixes.some((p) => cleaned === p || cleaned.startsWith(`${p}/`));
  };
  let pids: string[];
  try {
    pids = readdirSync('/proc');
  } catch {
    return false;
  }
  for (const pid of pids) {
    if (!/^\d+$/.test(pid)) continue;
    try {
      const cwdTarget = readlinkSync(`/proc/${pid}/cwd`);
      if (matchesTarget(cwdTarget)) return true;
    } catch {
      // 他ユーザー・終了済みプロセスは無視
    }
    let fds: string[];
    try {
      fds = readdirSync(`/proc/${pid}/fd`);
    } catch {
      continue;
    }
    for (const fd of fds) {
      try {
        const fdTarget = readlinkSync(`/proc/${pid}/fd/${fd}`);
        if (matchesTarget(fdTarget)) return true;
      } catch {
        // 既に閉じられた FD は無視
      }
    }
  }
  return false;
}

/**
 * 隔離 worktree を片付ける。
 * 1. fail-closed（R12-2）: `writerStopped: true` が明示されない限り削除せず保全する。
 * 2. オープン FD / cwd 検出（R14-3）: Linux `/proc` 等で開いたままの FD や cwd を保持するプロセスを検知したら保全する。
 * 3. 未コミット変更・未追跡・ignore ファイル・index 省略フラグ・進行中操作が 1 つでもあれば保全する（R10-3 / R11-3）。
 * 4. `git worktree move` で隔離パスへ退避して再検査した後、不変の `HEAD` ツリー（`ls-tree -r -z <headSha>`）を基準に
 *    追跡ファイルを 1 件ずつ秘密 vault へ `renameSync` して内容・ファイル種別・実行権限を照合（`.gitattributes` は末尾: R14-1/R14-4/R14-5）。
 * 5. OS カーネルの非再帰 `rmdir(2)` で空削除を確認し、さらに index 差分・最終同期ハッシュ・オープン FD を再確認した上で初めて削除する。
 *    復元先と競合した未照合ファイルは絶対に `unlinkSync` せず vault 側も保全して `RESTORE_CONFLICT` を報告する（R14-2）。
 */
export async function cleanupWorktree(input: CleanupWorktreeInput): Promise<CleanupWorktreeResult> {
  const { repoDir, worktreeDir } = input;
  if (!isAbsolute(worktreeDir) || worktreeDir.includes('\0') || hasParentTraversal(worktreeDir)) {
    return cleanupResult({ code: 'INVALID_PATH', detail: 'worktreeDir must be an absolute path without parent traversal segments' });
  }

  // R2-1: サブディレクトリが渡されてもリポジトリルートで実行する
  const top = await resolveRepoRoot(input, repoDir);
  if (!top.ok) return cleanupResult({ code: 'GIT_COMMAND_FAILED', detail: top.detail });
  const root = top.root;

  // 登録済みの「追加」worktree（先頭のメイン worktree は除く）であることを確認する（NUL 区切りで改行・CRLF 安全）
  const listed = await git(input, root, ['worktree', 'list', '--porcelain', '-z']);
  if (!listed.ok) return cleanupResult({ code: 'GIT_COMMAND_FAILED', detail: gitFailureDetail('worktree list', listed) });
  const registered = listed.stdout
    .split('\0')
    .filter((record) => record.startsWith('worktree '))
    .map((record) => comparableKey(record.slice('worktree '.length)));
  const target = comparableKey(worktreeDir);
  if (!registered.slice(1).includes(target)) return cleanupResult({ code: 'NOT_A_WORKTREE', detail: 'path is not a linked worktree of the repository' });
  if (!existsSync(worktreeDir)) return cleanupResult({ code: 'WORKTREE_MISSING', detail: 'worktree directory no longer exists' });

  // R12-2 (fail-closed): 書込み主体とその子孫の停止が明示確認されていない worktree は削除せず保全する
  if (input.writerStopped !== true) {
    return cleanupResult({
      preservedDirty: true,
      dirtyCount: 1,
      code: 'WRITER_NOT_CONFIRMED_STOPPED',
      detail: 'writer termination is not confirmed (pass writerStopped: true only after confirming child and descendants exited); worktree preserved',
    });
  }

  // R14-3: 開いたままの FD または cwd が対象 worktree に残っている場合は排他未確立として即座に保全する
  const canonicalWorktree = canonicalizePath(worktreeDir);
  if (hasOpenHandleInDirs([canonicalWorktree])) {
    return cleanupResult({
      preservedDirty: true,
      dirtyCount: 1,
      code: 'WRITER_NOT_CONFIRMED_STOPPED',
      detail: 'open file descriptor or active working directory detected inside worktree; preserved without removal',
    });
  }

  const initial = await inspectWorktreeCleanliness(input, worktreeDir);
  if (!initial.ok) return cleanupResult({ code: 'GIT_COMMAND_FAILED', detail: initial.detail });
  if (!initial.clean) {
    return cleanupResult({ preservedDirty: true, dirtyCount: initial.dirtyCount, detail: initial.detail });
  }

  // R11-4 / R12-2: 同一ファイルシステム上の隔離ディレクトリへ `git worktree move` で退避してから再検査する。
  let stagingParent: string;
  try {
    stagingParent = mkdtempSync(join(dirname(canonicalWorktree), '.mochiya-cleanup-'));
  } catch {
    return cleanupResult({ code: 'GIT_COMMAND_FAILED', detail: 'failed to create cleanup staging directory; worktree preserved' });
  }
  const stagingDir = join(stagingParent, 'wt');

  const cleanupEmptyStagingParent = (): void => {
    try {
      rmdirSync(stagingParent);
    } catch {
      // 空でない場合は破壊削除しない
    }
  };

  const moved = await git(input, root, ['worktree', 'move', '--', canonicalWorktree, stagingDir]);
  if (!moved.ok) {
    cleanupEmptyStagingParent();
    return cleanupResult({ code: 'GIT_COMMAND_FAILED', detail: gitFailureDetail('worktree move', moved) });
  }

  const restoreStagedWorktree = async (
    reason: { preservedDirty: boolean; dirtyCount: number; code: CleanupCode | null; detail: string },
  ): Promise<CleanupWorktreeResult> => {
    const restored = await git(input, root, ['worktree', 'move', '--', stagingDir, canonicalWorktree]);
    cleanupEmptyStagingParent();
    if (!restored.ok) {
      return cleanupResult({
        preservedDirty: reason.preservedDirty,
        dirtyCount: reason.dirtyCount,
        code: reason.code ?? 'GIT_COMMAND_FAILED',
        detail: 'worktree could not be restored to original path; preserved in staging directory without deletion',
      });
    }
    return cleanupResult(reason);
  };

  const postMove = await inspectWorktreeCleanliness(input, stagingDir);
  if (!postMove.ok) {
    return restoreStagedWorktree({ preservedDirty: false, dirtyCount: 0, code: 'GIT_COMMAND_FAILED', detail: postMove.detail });
  }
  if (!postMove.clean) {
    return restoreStagedWorktree({ preservedDirty: true, dirtyCount: postMove.dirtyCount, code: null, detail: postMove.detail });
  }

  // 連結 worktree の `.git` ポインタと共通 gitdir を事前に検証し、対象 worktree のメタデータだけを安全に特定する
  const commonRes = await git(input, root, ['rev-parse', '--git-common-dir']);
  const rawCommon = commonRes.stdout.replace(/\r?\n$/, '');
  if (!commonRes.ok || rawCommon === '') {
    return restoreStagedWorktree({ preservedDirty: false, dirtyCount: 0, code: 'GIT_COMMAND_FAILED', detail: gitFailureDetail('rev-parse --git-common-dir', commonRes) });
  }
  const commonGitDir = canonicalizePath(resolve(root, rawCommon));
  const commonWorktreesDir = canonicalizePath(join(commonGitDir, 'worktrees'));

  const dotGitPath = join(stagingDir, '.git');
  let dotGitRaw: string;
  try {
    dotGitRaw = readFileSync(dotGitPath, 'utf8');
  } catch {
    return restoreStagedWorktree({ preservedDirty: false, dirtyCount: 0, code: 'GIT_COMMAND_FAILED', detail: 'failed to read linked worktree .git pointer; preserved' });
  }
  const gitDirMatch = /^gitdir:\s*(.+?)\r?$/m.exec(dotGitRaw);
  if (gitDirMatch === null || gitDirMatch[1] === undefined) {
    return restoreStagedWorktree({ preservedDirty: false, dirtyCount: 0, code: 'GIT_COMMAND_FAILED', detail: 'invalid linked worktree .git pointer; preserved' });
  }
  const linkedGitDir = canonicalizePath(resolve(stagingDir, gitDirMatch[1].trim()));
  if (!isSameOrInsidePath(commonWorktreesDir, linkedGitDir) || comparableKey(linkedGitDir) === comparableKey(commonWorktreesDir)) {
    return restoreStagedWorktree({ preservedDirty: false, dirtyCount: 0, code: 'GIT_COMMAND_FAILED', detail: 'linked worktree gitdir is outside repository worktrees directory; preserved' });
  }

  // R16-2: 退避直後に Git の worktree lock（`<linkedGitDir>/locked`）を排他取得（O_CREAT|O_EXCL）する。
  // 既に外部ロックがあれば即座に保全し、取得後は削除完了まで保持して並行 `git worktree lock` を遮断する。
  const worktreeLockPath = join(linkedGitDir, 'locked');
  const worktreeLockToken = `mochiya-cleanup-${process.pid}-${Date.now()}-${Math.random().toString(36).slice(2)}\n`;
  let acquiredWorktreeLock = false;
  try {
    const wtLockFd = openSync(worktreeLockPath, 'wx');
    try {
      writeSync(wtLockFd, worktreeLockToken, undefined, 'utf8');
    } finally {
      closeSync(wtLockFd);
    }
    acquiredWorktreeLock = true;
  } catch {
    return restoreStagedWorktree({
      preservedDirty: true,
      dirtyCount: 1,
      code: null,
      detail: 'worktree is externally locked during cleanup; preserved without removal',
    });
  }

  const releaseWorktreeLockIfOwned = (): boolean => {
    if (!acquiredWorktreeLock) return true;
    acquiredWorktreeLock = false;
    // R17-1 / R18-1: 読取りと unlink の競合窓を排除するため、先に同一ディレクトリ内の別名へ原子的に rename して隔離してから
    // 所有トークンを照合する。読取り不能（chmod 000 等）を含む非一致時は外部ロック扱いとして必ず `linkSync` で元の `locked` へ復元する。
    const isolatedLockPath = join(linkedGitDir, `.mochiya-lock-release-${process.pid}-${Date.now()}-${Math.random().toString(36).slice(2)}`);
    try {
      renameSync(worktreeLockPath, isolatedLockPath);
    } catch {
      return true;
    }
    let owned = false;
    try {
      const st = lstatSync(isolatedLockPath);
      owned = st.isFile() && readFileSync(isolatedLockPath, 'utf8') === worktreeLockToken;
    } catch {
      owned = false;
    }
    if (owned) {
      try {
        unlinkSync(isolatedLockPath);
      } catch {
        // 既に削除済みなら無視
      }
      return true;
    }
    try {
      linkSync(isolatedLockPath, worktreeLockPath);
      unlinkSync(isolatedLockPath);
      return true;
    } catch {
      // 既に別の外部ロックが存在する等で復元できない場合は isolatedLockPath を破壊削除せず残し、呼出元へ明示する
      return false;
    }
  };

  const restoreWithLockRelease = async (
    reason: { preservedDirty: boolean; dirtyCount: number; code: CleanupCode | null; detail: string },
  ): Promise<CleanupWorktreeResult> => {
    const lockRestoredOk = releaseWorktreeLockIfOwned();
    if (!lockRestoredOk) {
      return restoreStagedWorktree({
        ...reason,
        preservedDirty: true,
        dirtyCount: Math.max(reason.dirtyCount, 1),
        code: 'RESTORE_CONFLICT',
        detail: `${reason.detail}; external worktree lock could not be restored to locked path and was preserved in isolated file`,
      });
    }
    return restoreStagedWorktree(reason);
  };

  // R14-1: 可変の index（`ls-files`）ではなく、不変のコミット済み `HEAD` ツリー（`ls-tree -r -z <headSha>`）を照合基準に固定する
  const headRes = await git(input, stagingDir, ['rev-parse', '--verify', '--quiet', 'HEAD^{commit}']);
  const headSha = headRes.stdout.trim();
  if (!headRes.ok || !isFullCommitSha(headSha)) {
    return restoreWithLockRelease({ preservedDirty: true, dirtyCount: 1, code: null, detail: 'worktree HEAD commit could not be resolved; preserved without removal' });
  }

  // R14-4: POSIX で `core.fileMode` が有効な場合は実行権限（100644 vs 100755）も厳密照合する
  const fileModeRes = await git(input, stagingDir, ['config', '--bool', '--get', 'core.fileMode']);
  const enforceExecMode = process.platform !== 'win32' && (!fileModeRes.ok || fileModeRes.stdout.trim() !== 'false');

  const treeRes = await git(input, stagingDir, ['ls-tree', '-r', '-z', headSha]);
  if (!treeRes.ok) {
    return restoreWithLockRelease({ preservedDirty: false, dirtyCount: 0, code: 'GIT_COMMAND_FAILED', detail: gitFailureDetail('ls-tree', treeRes) });
  }
  interface TrackedFileEntry {
    mode: string;
    expectedSha: string;
    relPath: string;
    fullPath: string;
  }
  const trackedEntries: TrackedFileEntry[] = [];
  const parentDirs = new Set<string>();
  const stagingCanon = canonicalizePath(stagingDir);
  for (const record of treeRes.stdout.split('\0')) {
    if (record.length === 0) continue;
    const tabIdx = record.indexOf('\t');
    if (tabIdx <= 0) {
      return restoreWithLockRelease({ preservedDirty: true, dirtyCount: 1, code: null, detail: 'unparseable ls-tree record; preserved without removal' });
    }
    const meta = record.slice(0, tabIdx).split(' ');
    const rel = record.slice(tabIdx + 1);
    const mode = meta[0] ?? '';
    const objType = meta[1] ?? '';
    const expectedSha = meta[2] ?? '';
    if (objType !== 'blob' || !isFullCommitSha(expectedSha) || (mode !== '100644' && mode !== '100755' && mode !== '120000')) {
      return restoreWithLockRelease({ preservedDirty: true, dirtyCount: 1, code: null, detail: 'unsupported entry in worktree HEAD tree; preserved without removal' });
    }
    const classified = classifyGitPath(rel);
    if (!classified.ok) {
      return restoreWithLockRelease({ preservedDirty: true, dirtyCount: 1, code: null, detail: 'ambiguous tracked path in worktree; preserved without removal' });
    }
    const fullPath = resolve(stagingCanon, classified.path);
    if (!isSameOrInsidePath(stagingCanon, fullPath) || comparableKey(fullPath) === comparableKey(stagingCanon)) {
      return restoreWithLockRelease({ preservedDirty: true, dirtyCount: 1, code: null, detail: 'tracked path escaped staging worktree; preserved without removal' });
    }
    trackedEntries.push({ mode, expectedSha, relPath: classified.path, fullPath });
    let cur = dirname(fullPath);
    while (comparableKey(cur) !== comparableKey(stagingCanon) && isSameOrInsidePath(stagingCanon, cur)) {
      parentDirs.add(cur);
      cur = dirname(cur);
    }
  }

  // R14-5: `.gitattributes` を先に退避すると `git hash-object --path` が CRLF 属性を見失うため、
  // `.gitattributes` は必ず末尾（深いパス→ルートの順）で処理する
  trackedEntries.sort((a, b) => {
    const aAttr = basename(a.relPath).toLowerCase() === '.gitattributes' ? 1 : 0;
    const bAttr = basename(b.relPath).toLowerCase() === '.gitattributes' ? 1 : 0;
    if (aAttr !== bAttr) return aAttr - bAttr;
    if (aAttr === 1) return b.relPath.split('/').length - a.relPath.split('/').length;
    return 0;
  });

  // R12-2 / R13-2 / R14-1〜R16-2:
  // 1. 不変 `HEAD` ツリーの全ファイルを 1 件ずつ秘密 vault へ `renameSync` して種別・実行権限・Git blob SHA を照合。
  // 2. `index.lock` / `HEAD.lock` / `locked` を排他保持し、非再帰 `rmdir(2)` と最終同期再検証後にのみ削除。
  // 3. 復元時は `renameSync` による上書きを全面廃止し、原子的な上書き禁止操作（`linkSync` / `symlinkSync`）のみを使用。
  //    既存パスと競合（`EEXIST`）した場合は vault 側コピーも絶対に削除せず保持して `RESTORE_CONFLICT` を報告（R16-1）。
  let vaultDir: string;
  try {
    vaultDir = mkdtempSync(join(stagingParent, '.vault-'));
  } catch {
    return restoreWithLockRelease({ preservedDirty: false, dirtyCount: 0, code: 'GIT_COMMAND_FAILED', detail: 'failed to create file verification vault; preserved' });
  }
  const vaultCanon = canonicalizePath(vaultDir);

  interface VaultedFile {
    entry: TrackedFileEntry;
    fullPath: string;
    vaultPath: string;
    verified: boolean;
    rawDigest: string | null;
    statMode: number | null;
  }
  const movedToVault: VaultedFile[] = [];

  const computeBlobSha = (buf: Buffer, shaLen: number): string => {
    const algo = shaLen === 64 ? 'sha256' : 'sha1';
    const header = Buffer.from(`blob ${buf.length}\0`, 'utf8');
    return createHash(algo).update(header).update(buf).digest('hex');
  };

  const computeRawDigest = (buf: Buffer): string => createHash('sha256').update(buf).digest('hex');

  const verifyVaultFile = async (
    entry: TrackedFileEntry,
    vaultPath: string,
  ): Promise<{ matched: true; rawDigest: string; statMode: number } | { matched: false }> => {
    try {
      const st = lstatSync(vaultPath);
      if (entry.mode === '120000') {
        if (!st.isSymbolicLink()) return { matched: false };
        // R17-2: 非 UTF-8 リンク先バイト列を損なわないよう Buffer で生のリンク先を取得する
        const targetBuf = readlinkSync(vaultPath, { encoding: 'buffer' });
        if (computeBlobSha(targetBuf, entry.expectedSha.length) !== entry.expectedSha) return { matched: false };
        return { matched: true, rawDigest: computeRawDigest(targetBuf), statMode: st.mode };
      }
      if (!st.isFile()) return { matched: false };
      if (enforceExecMode) {
        const isExec = (st.mode & 0o100) !== 0;
        if ((entry.mode === '100755') !== isExec) return { matched: false };
      }
      const raw = readFileSync(vaultPath);
      const rawDigest = computeRawDigest(raw);
      if (computeBlobSha(raw, entry.expectedSha.length) === entry.expectedSha) {
        return { matched: true, rawDigest, statMode: st.mode };
      }
      // core.autocrlf / `.gitattributes` 適用時の正規化一致を `git hash-object --path` で確認
      const hashed = await git(input, stagingDir, ['hash-object', `--path=${entry.relPath}`, '--', vaultPath]);
      if (hashed.ok && hashed.stdout.trim() === entry.expectedSha) {
        return { matched: true, rawDigest, statMode: st.mode };
      }
      return { matched: false };
    } catch {
      return { matched: false };
    }
  };

  const reverifyVaultSynchronously = (): boolean => {
    for (const item of movedToVault) {
      if (!item.verified || item.rawDigest === null || item.statMode === null) return false;
      try {
        const st = lstatSync(item.vaultPath);
        if (st.mode !== item.statMode) return false;
        // R17-2: 最終再検証も Buffer で生バイト列を比較する
        const buf = item.entry.mode === '120000' ? readlinkSync(item.vaultPath, { encoding: 'buffer' }) : readFileSync(item.vaultPath);
        if (computeRawDigest(buf) !== item.rawDigest) return false;
      } catch {
        return false;
      }
    }
    return true;
  };

  const indexLockPath = join(linkedGitDir, 'index.lock');
  const headLockPath = join(linkedGitDir, 'HEAD.lock');
  let acquiredIndexLock = false;
  let acquiredHeadLock = false;

  const releaseGitLocks = (): boolean => {
    if (acquiredIndexLock) {
      acquiredIndexLock = false;
      try {
        unlinkSync(indexLockPath);
      } catch {
        // 既に削除済みなら無視
      }
    }
    if (acquiredHeadLock) {
      acquiredHeadLock = false;
      try {
        unlinkSync(headLockPath);
      } catch {
        // 既に削除済みなら無視
      }
    }
    return releaseWorktreeLockIfOwned();
  };

  /**
   * R16-1: 復元先への上書き（POSIX rename 競合）を OS カーネルレベルで禁止する原子的復元。
   * - 通常ファイル: `linkSync(vaultPath, fullPath)` は `fullPath` が存在すれば `EEXIST` で原子的に失敗する。
   *   成功後のみ `vaultPath` の重複ハードリンクを解除する。
   * - シンボリックリンク: `symlinkSync(target, fullPath)` も `EEXIST` で原子的に失敗する。
   * - いずれも失敗時は `vaultPath` を絶対に削除せず `false` を返し、`RESTORE_CONFLICT` として双方を保全する。
   */
  const restoreFileAtomicallyNoOverwrite = (vaultPath: string, fullPath: string): boolean => {
    try {
      const st = lstatSync(vaultPath);
      if (st.isSymbolicLink()) {
        // R17-2: 非 UTF-8 リンク先バイト列をそのまま復元する
        const linkTarget = readlinkSync(vaultPath, { encoding: 'buffer' });
        symlinkSync(linkTarget, fullPath);
        unlinkSync(vaultPath);
        return true;
      }
      if (st.isFile()) {
        linkSync(vaultPath, fullPath);
        unlinkSync(vaultPath);
        return true;
      }
      return false;
    } catch {
      return false;
    }
  };

  const restoreVaultAndWorktree = async (detail: string): Promise<CleanupWorktreeResult> => {
    const lockRestoredOk = releaseGitLocks();
    let hadRestoreConflict = !lockRestoredOk;
    try {
      if (!existsSync(stagingDir)) mkdirSync(stagingDir, { recursive: true });
      if (!existsSync(dotGitPath)) writeFileSync(dotGitPath, dotGitRaw, 'utf8');
      for (const item of movedToVault) {
        try {
          mkdirSync(dirname(item.fullPath), { recursive: true });
          if (!restoreFileAtomicallyNoOverwrite(item.vaultPath, item.fullPath)) {
            // R14-2 / R15-1 / R16-1: 既存ファイル競合（EEXIST）や安全復元不能時は vault 側も絶対に削除しない
            hadRestoreConflict = true;
          }
        } catch {
          hadRestoreConflict = true;
        }
      }
      if (!hadRestoreConflict) {
        try {
          rmdirSync(vaultDir);
        } catch {
          // 空でない場合は破壊削除しない
        }
      }
    } catch {
      hadRestoreConflict = true;
    }
    return restoreStagedWorktree({
      preservedDirty: true,
      dirtyCount: 1,
      code: hadRestoreConflict ? 'RESTORE_CONFLICT' : null,
      detail: hadRestoreConflict
        ? `${detail}; restore conflict detected so both current file and vaulted copy were preserved without deletion`
        : detail,
    });
  };

  for (let i = 0; i < trackedEntries.length; i += 1) {
    const entry = trackedEntries[i]!;
    const vaultPath = join(vaultDir, `f-${i}`);
    try {
      renameSync(entry.fullPath, vaultPath);
    } catch {
      return restoreVaultAndWorktree('tracked file changed or became inaccessible during cleanup; preserved without deletion');
    }
    const record: VaultedFile = { entry, fullPath: entry.fullPath, vaultPath, verified: false, rawDigest: null, statMode: null };
    movedToVault.push(record);
    const check = await verifyVaultFile(entry, vaultPath);
    if (!check.matched) {
      return restoreVaultAndWorktree('late modification or mode change to tracked file detected after isolation; preserved without deletion');
    }
    record.verified = true;
    record.rawDigest = check.rawDigest;
    record.statMode = check.statMode;
  }

  // R15-2: Git の `index.lock` / `HEAD.lock` を排他取得（O_CREAT|O_EXCL）して最終検査し、管理ディレクトリ削除まで保持する。
  // これにより最終検査後の `git add` / `git update-index --cacheinfo` / `git commit` によるステージ変更混入を構造的に遮断する。
  try {
    const idxFd = openSync(indexLockPath, 'wx');
    closeSync(idxFd);
    acquiredIndexLock = true;
    const hdFd = openSync(headLockPath, 'wx');
    closeSync(hdFd);
    acquiredHeadLock = true;
  } catch {
    return restoreVaultAndWorktree('failed to acquire exclusive Git index/HEAD lock during cleanup; preserved without deletion');
  }

  const headLockedRes = await git(input, root, ['--git-dir', linkedGitDir, 'rev-parse', '--verify', '--quiet', 'HEAD^{commit}']);
  if (!headLockedRes.ok || headLockedRes.stdout.trim() !== headSha) {
    return restoreVaultAndWorktree('worktree HEAD changed before exclusive lock was established; preserved without deletion');
  }

  // R14-1 / R15-2: 排他ロック保持下で不変 `HEAD` に対するステージ済み変更・index 省略フラグが無いことを最終確認
  const indexDiff = await git(input, root, ['--git-dir', linkedGitDir, 'diff-index', '--cached', '--quiet', headSha, '--']);
  if (!indexDiff.ok) {
    return restoreVaultAndWorktree('staged index changes detected against HEAD during cleanup; preserved without deletion');
  }
  const lockedFlags = await git(input, root, ['--git-dir', linkedGitDir, 'ls-files', '-v', '-z']);
  if (
    !lockedFlags.ok ||
    lockedFlags.stdout.split('\0').some((entry) => entry.length > 0 && entry[0] !== 'H')
  ) {
    return restoreVaultAndWorktree('index skip/assume-unchanged flags detected under exclusive lock; preserved without deletion');
  }

  let lockedIndexDigest: string | null = null;
  let lockedHeadDigest: string | null = null;
  const indexFilePath = join(linkedGitDir, 'index');
  const headFilePath = join(linkedGitDir, 'HEAD');
  try {
    if (existsSync(indexFilePath)) lockedIndexDigest = computeRawDigest(readFileSync(indexFilePath));
    lockedHeadDigest = computeRawDigest(readFileSync(headFilePath));
  } catch {
    return restoreVaultAndWorktree('failed to snapshot locked index/HEAD state; preserved without deletion');
  }

  try {
    // 深いディレクトリから順に非再帰 rmdir。1 つでも未知ファイル（late.local 等）が残っていれば ENOTEMPTY で例外となる。
    const sortedDirs = [...parentDirs].sort((a, b) => b.length - a.length);
    for (const dir of sortedDirs) {
      try {
        rmdirSync(dir);
      } catch (err) {
        if ((err as NodeJS.ErrnoException).code !== 'ENOENT') throw err;
      }
    }
    unlinkSync(dotGitPath);
    rmdirSync(stagingDir);
  } catch {
    return restoreVaultAndWorktree('late untracked or ignored file appeared during cleanup; preserved without deletion');
  }

  // R14-3 / R15-2 / R16-2 / R17-1:
  // 所有トークン確認と管理ディレクトリ削除の競合窓を完全に排除するため、先に `<linkedGitDir>` を同一 FS 上の
  // 隔離ディレクトリへ `renameSync` で原子的に切り離してから、隔離先で `locked` 所有権・`index`/`HEAD` ダイジェスト・
  // vault 同期ハッシュ・オープン FD を一括検証する。1 つでも不一致があれば `<linkedGitDir>` を元へ戻して保全する。
  let gitQuarantineParent: string;
  try {
    gitQuarantineParent = mkdtempSync(join(commonGitDir, '.mochiya-wt-quarantine-'));
  } catch {
    return restoreVaultAndWorktree('failed to create gitdir quarantine directory; preserved without deletion');
  }
  const quarantinedGitDir = join(gitQuarantineParent, 'gitdir');
  const cleanupEmptyGitQuarantineParent = (): void => {
    try {
      rmdirSync(gitQuarantineParent);
    } catch {
      // 空でない場合は破壊削除しない
    }
  };

  try {
    renameSync(linkedGitDir, quarantinedGitDir);
  } catch {
    cleanupEmptyGitQuarantineParent();
    return restoreVaultAndWorktree('failed to atomically isolate linked worktree gitdir; preserved without deletion');
  }

  let gitMetaUnchanged = true;
  try {
    const qIdxPath = join(quarantinedGitDir, 'index');
    const qHeadPath = join(quarantinedGitDir, 'HEAD');
    const qLockPath = join(quarantinedGitDir, 'locked');
    const curIdx = existsSync(qIdxPath) ? computeRawDigest(readFileSync(qIdxPath)) : null;
    const curHead = computeRawDigest(readFileSync(qHeadPath));
    const qLockSt = lstatSync(qLockPath);
    const curLock = qLockSt.isFile() ? readFileSync(qLockPath, 'utf8') : null;
    gitMetaUnchanged = curIdx === lockedIndexDigest && curHead === lockedHeadDigest && curLock === worktreeLockToken;
  } catch {
    gitMetaUnchanged = false;
  }

  if (
    hasOpenHandleInDirs([stagingCanon, vaultCanon, quarantinedGitDir]) ||
    !reverifyVaultSynchronously() ||
    !gitMetaUnchanged
  ) {
    // 外部ロック差し替え・遅延変更・オープン FD 検知: 隔離した管理ディレクトリを元位置へ戻してから安全復元する
    let restoredGitDir = false;
    try {
      if (!existsSync(linkedGitDir)) {
        renameSync(quarantinedGitDir, linkedGitDir);
        restoredGitDir = true;
      }
    } catch {
      restoredGitDir = false;
    }
    cleanupEmptyGitQuarantineParent();
    if (!restoredGitDir) {
      // 管理ディレクトリを元位置へ戻せなかった場合は外部ロック保護のため削除せずそのまま保全する
      acquiredIndexLock = false;
      acquiredHeadLock = false;
      acquiredWorktreeLock = false;
    }
    return restoreVaultAndWorktree('open handle, external lock replacement, or late modification detected after atomic gitdir isolation; preserved without deletion');
  }

  // ここまで到達した時点で `<linkedGitDir>` は既に `.git/worktrees/` から原子的に切り離された上で、
  // 全追跡ファイルの種別・権限・blob 一致、排他ロック所有権、index/HEAD 無変更、オープン FD 無し、
  // および OS カーネルの空ディレクトリ除去がすべて完了している。
  for (const { vaultPath } of movedToVault) {
    try {
      unlinkSync(vaultPath);
    } catch {
      // 既に削除済みなら無視
    }
  }
  try {
    rmdirSync(vaultDir);
  } catch {
    // 空でない場合は破壊削除しない
  }
  try {
    rmSync(quarantinedGitDir, { recursive: true, force: true });
    acquiredIndexLock = false;
    acquiredHeadLock = false;
    acquiredWorktreeLock = false;
  } catch {
    // 隔離先削除失敗時も worktree 本体は削除済み
  }
  cleanupEmptyGitQuarantineParent();
  cleanupEmptyStagingParent();
  return cleanupResult({ removed: true });
}
