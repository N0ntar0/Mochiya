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
import { closeSync, existsSync, lstatSync, openSync, realpathSync, rmSync } from 'node:fs';
import { basename, dirname, isAbsolute, join, parse, sep } from 'node:path';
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
    const result = await ctx.runner.run(ctx.gitCommand ?? 'git', args, {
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

export interface IntegrateSequentiallyInput extends GitContext {
  repoDir: string;
  units: readonly IntegrationUnit[];
  /** 追加で保護するブランチ。`DEFAULT_PROTECTED_BRANCHES`（`main` / `master` / `release/*` / `production`）との和集合で評価し、既定は解除できない。 */
  protectedBranches?: readonly string[];
}

export interface IntegrateSequentiallyResult {
  ok: boolean;
  /** 統合先ブランチ（保護ブランチ拒否・検出不能なら null）。 */
  integrationBranch: string | null;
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
  return { ok: false, integrationBranch: null, integrated: [], headBefore: null, headAfter: null, lockfileChanges: [], rejections, ...extra };
}

interface ValidatedUnit {
  unit: IntegrationUnit;
  report: WorktreeDiffReport;
}

/**
 * 隔離 worktree のブランチを、専用の統合ブランチへ決定的順序（`unitId` の昇順）で `--no-ff` 統合する。
 *
 * 事前検証（1 件でも失敗すれば 1 コミットも統合しない）:
 * - 現在のブランチが保護ブランチ・detached HEAD でない / ベースリポジトリが汚れていない
 * - 各単位が `completed`、レビュー済み SHA が完全 SHA で、ブランチ先頭と完全一致、ベースの子孫
 * - 差分がスコープ内（rename / copy の両端検証）、単位間で同一ファイル・共有 lockfile が衝突しない
 *
 * 各単位は `git merge --no-commit --no-ff` で統合先 HEAD へ実際にマージし、ステージ済みのマージ結果にもスコープ
 * （`R` / `C` は両端）を適用してから `git commit` で確定する。衝突・スコープ違反時は `git merge --abort` で
 * ベースを元に戻し、以降は統合しない。push・force は行わない。
 */
export async function integrateSequentially(input: IntegrateSequentiallyInput): Promise<IntegrateSequentiallyResult> {
  if (input.units.length === 0) return rejected([{ code: 'NO_UNITS', unitId: null, detail: 'no units to integrate' }]);

  // --- 統合先ブランチ（保護ブランチへの直接統合を禁止） ---
  const state = await inspectBaseRepo(input, input.repoDir);
  if (!state.isGitRepo || state.root === null || state.headSha === null) {
    return rejected([{ code: 'GIT_NOT_INITIALIZED', unitId: null, detail: 'base repository is not initialized' }]);
  }
  // R2-1: `repoDir` がサブディレクトリでも、以降の git 実行はすべて確定したリポジトリルートで行う。
  const repoDir = state.root;
  const symbolic = await git(input, repoDir, ['symbolic-ref', '-q', 'HEAD']);
  const headRef = symbolic.stdout.trim();
  if (!symbolic.ok || !headRef.startsWith('refs/heads/')) {
    return rejected([{ code: 'DETACHED_HEAD', unitId: null, detail: 'HEAD is detached; refusing to integrate' }], { headBefore: state.headSha });
  }
  const integrationBranch = headRef.slice('refs/heads/'.length);
  const protectedBranches = [...DEFAULT_PROTECTED_BRANCHES, ...(input.protectedBranches ?? [])];
  if (matchesProtectedBranch(integrationBranch, protectedBranches)) {
    return rejected(
      [{ code: 'PROTECTED_BRANCH_BLOCKED', unitId: null, detail: `refusing to integrate directly into protected branch ${redactText(integrationBranch)}` }],
      { integrationBranch, headBefore: state.headSha },
    );
  }
  if (!state.inProgress.ok) {
    return rejected([{ code: 'GIT_COMMAND_FAILED', unitId: null, detail: state.inProgress.detail }], { integrationBranch, headBefore: state.headSha });
  }
  if (state.dirtyLines.length > 0 || state.inProgress.op !== null) {
    const detail =
      state.inProgress.op === null
        ? `${state.dirtyLines.length} uncommitted or untracked change(s) in the base repository`
        : `a ${state.inProgress.op} operation is in progress in the base repository`;
    return rejected([{ code: 'DIRTY_BASE_REPO', unitId: null, detail }], { integrationBranch, headBefore: state.headSha });
  }

  // --- 単位の事前検証（統合前にすべて） ---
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
    const report = await validateUnit({ ...input, repoDir }, unit, state.headSha, rejections);
    if (report !== null) validated.push({ unit, report });
  }

  if (rejections.length === 0) rejections.push(...detectCrossUnitConflicts(validated));
  if (rejections.length > 0) return rejected(rejections, { integrationBranch, headBefore: state.headSha });

  const lockfileChanges = validated
    .filter((v) => v.report.lockfileChanges.length > 0)
    .map((v) => ({ unitId: v.unit.unitId, paths: v.report.lockfileChanges }));

  // --- 順次統合（隔離マージツリー上でマージ・スコープ検証・コミット構築を完結させ、利用者の index を共有しない: R6-1・R6-2） ---
  let currentHead = state.headSha;
  const integrated: string[] = [];
  for (const { unit } of validated) {
    const unitId = redactText(unit.unitId);
    const fail = async (failures: IntegrationRejection[]): Promise<IntegrateSequentiallyResult> => {
      const after = await inspectBaseRepo(input, repoDir);
      return rejected(failures, { integrationBranch, integrated, headBefore: state.headSha, headAfter: after.headSha, lockfileChanges });
    };

    // 1. 既統合（Already up to date）確認: レビュー済み SHA が既に currentHead の祖先なら新規コミット不要
    const already = await git(input, repoDir, ['merge-base', '--is-ancestor', unit.reviewedCommitSha, currentHead]);
    if (already.ok) {
      integrated.push(unitId);
      continue;
    }
    if (already.exitCode !== 1) {
      return fail([{ code: 'GIT_COMMAND_FAILED', unitId, detail: gitFailureDetail('merge-base --is-ancestor', already) }]);
    }

    // 2. 作業ツリー・インデックスに一切触れずに、オブジェクトストア上で 3-way マージツリーを計算する
    const mergedTree = await git(input, repoDir, ['merge-tree', '--write-tree', '--no-messages', currentHead, unit.reviewedCommitSha]);
    if (!mergedTree.ok) {
      const conflict = mergedTree.exitCode === 1;
      return fail([{ code: conflict ? 'MERGE_CONFLICT' : 'GIT_COMMAND_FAILED', unitId, detail: gitFailureDetail('merge-tree', mergedTree) }]);
    }
    const treeSha = mergedTree.stdout.split(/\r?\n/)[0]?.trim() ?? '';
    if (!isFullCommitSha(treeSha)) {
      return fail([{ code: 'GIT_COMMAND_FAILED', unitId, detail: 'merge-tree did not produce a valid tree SHA' }]);
    }

    // 3. R1-2 / R3-1 / R6-2: 統合直前 HEAD と不変の隔離マージツリーの差分へスコープ検証を適用する
    // （利用者の index を一切共有しないため、並行ステージされた未レビュー変更が検査やコミットに混入しない）
    const result = await git(input, repoDir, ['diff', ...NAME_STATUS_DIFF_FLAGS, currentHead, treeSha, '--']);
    if (!result.ok) return fail([{ code: 'DIFF_FAILED', unitId, detail: gitFailureDetail('diff', result) }]);
    let resultEntries: NameStatusEntry[];
    try {
      resultEntries = parseNameStatusZ(result.stdout);
    } catch {
      return fail([{ code: 'DIFF_FAILED', unitId, detail: 'merge result diff could not be parsed' }]);
    }
    const resultEvaluation = evaluateDiffEntries(resultEntries, unit.scope);
    if (resultEvaluation.violations.length > 0) {
      const summary = resultEvaluation.violations
        .slice(0, 5)
        .map((v) => `${v.code}:${v.path}`)
        .join(', ');
      return fail([{ code: 'SCOPE_VIOLATION', unitId, detail: redactText(`merge result has ${resultEvaluation.violations.length} scope violation(s): ${summary}`) }]);
    }

    // 4. 検証済みの不変マージツリーだけから --no-ff マージコミットを構築する（利用者の index は参照しない: R6-2）
    const safeUnitLabel = unitId.replace(/[\r\n]+/g, ' ');
    const commitMsg = `Merge unit ${safeUnitLabel} (${unit.reviewedCommitSha.slice(0, 12)})`;
    const created = await git(input, repoDir, ['commit-tree', treeSha, '-p', currentHead, '-p', unit.reviewedCommitSha, '-m', commitMsg]);
    if (!created.ok) return fail([{ code: 'GIT_COMMAND_FAILED', unitId, detail: gitFailureDetail('commit-tree', created) }]);
    const mergeCommitSha = created.stdout.trim();
    if (!isFullCommitSha(mergeCommitSha)) {
      return fail([{ code: 'GIT_COMMAND_FAILED', unitId, detail: 'commit-tree did not produce a valid commit SHA' }]);
    }

    // 5. HEAD.lock（O_CREAT|O_EXCL）を取得し、反映完了まで `git switch main` 等のブランチ切替を OS/Git レベルで遮断する（R7-1・R8-2）
    const headPathRes = await git(input, repoDir, ['rev-parse', '--path-format=absolute', '--git-path', 'HEAD']);
    const headFilePath = headPathRes.stdout.replace(/\r?\n$/, '');
    if (!headPathRes.ok || headFilePath === '') {
      return fail([{ code: 'GIT_COMMAND_FAILED', unitId, detail: gitFailureDetail('rev-parse --git-path HEAD', headPathRes) }]);
    }
    const headLockPath = `${headFilePath}.lock`;
    let headLockAcquired = false;
    const releaseHeadLock = (): void => {
      if (!headLockAcquired) return;
      headLockAcquired = false;
      try {
        rmSync(headLockPath, { force: true });
      } catch {
        // 既に削除済みなら無視
      }
    };
    try {
      const fd = openSync(headLockPath, 'wx');
      closeSync(fd);
      headLockAcquired = true;
    } catch {
      return fail([{ code: 'GIT_COMMAND_FAILED', unitId, detail: 'HEAD is locked by another git operation' }]);
    }

    try {
      // HEAD.lock 保持下でブランチ・HEAD・クリーン状態・進行中操作・ignored/未追跡衝突を再検証（R2-2・R4-1・R5-1・R6-1・R7-1・R7-2）
      const preApply = await inspectBaseRepo(input, repoDir);
      const preBranch = await git(input, repoDir, ['symbolic-ref', '--quiet', '--short', 'HEAD']);
      if (!preApply.isGitRepo || !preApply.inProgress.ok || preApply.headSha !== currentHead || !preBranch.ok || preBranch.stdout.trim() !== integrationBranch) {
        const switched = preBranch.ok ? preBranch.stdout.trim() : null;
        const code: IntegrationRejectionCode =
          switched !== null && matchesProtectedBranch(switched, protectedBranches) ? 'PROTECTED_BRANCH_BLOCKED' : 'GIT_COMMAND_FAILED';
        return fail([{ code, unitId, detail: 'base repository state changed or became unreadable before applying merge' }]);
      }
      if (preApply.dirtyLines.length > 0 || preApply.inProgress.op !== null) {
        return fail([{ code: 'DIRTY_BASE_REPO', unitId, detail: 'base repository became dirty before applying merge; concurrent edits preserved' }]);
      }
      const preCollision = await detectUntrackedOrIgnoredCollision(input, repoDir, resultEntries);
      if (!preCollision.ok) return fail([{ code: 'GIT_COMMAND_FAILED', unitId, detail: preCollision.detail }]);
      if (preCollision.collidedPath !== null) {
        return fail([
          {
            code: 'GIT_COMMAND_FAILED',
            unitId,
            detail: `untracked or ignored file would be overwritten: ${preCollision.collidedPath}`,
          },
        ]);
      }

      // ドライラン（ファイル・index ともに非変更）で未コミット衝突・未追跡衝突を事前確認
      const drySync = await git(input, repoDir, ['read-tree', '-n', '-u', '-m', currentHead, mergeCommitSha]);
      if (!drySync.ok) {
        return fail([{ code: 'GIT_COMMAND_FAILED', unitId, detail: gitFailureDetail('read-tree --dry-run', drySync) }]);
      }

      // 6. R8-1: インデックスだけ先に 2-way 更新（作業ツリー非変更・無関係なステージ編集は保全）し、
      // 新規追加ファイルは `git checkout-index`（--force なし = O_EXCL）で 1 件ずつ作成することで、
      // 最終検査と書込みの間の割り込みで作成された ignore ファイル（.git/info/exclude / .gitignore）も原子的に保全する。
      const indexUpdated = await git(input, repoDir, ['read-tree', '-m', currentHead, mergeCommitSha]);
      if (!indexUpdated.ok) {
        return fail([{ code: 'GIT_COMMAND_FAILED', unitId, detail: gitFailureDetail('read-tree -m', indexUpdated) }]);
      }

      const addedPaths: string[] = [];
      const modifiedPaths: string[] = [];
      const deletedPaths: string[] = [];
      for (const e of resultEntries) {
        if (e.status === 'A' || e.status === 'C') {
          addedPaths.push(e.newPath);
        } else if (e.status === 'R') {
          if (e.oldPath !== null && e.oldPath.toLowerCase() === e.newPath.toLowerCase()) {
            modifiedPaths.push(e.newPath);
          } else {
            addedPaths.push(e.newPath);
            if (e.oldPath !== null) deletedPaths.push(e.oldPath);
          }
        } else if (e.status === 'D') {
          deletedPaths.push(e.newPath);
        } else {
          modifiedPaths.push(e.newPath);
        }
      }

      const createdByUs: string[] = [];
      const rollbackIndexAndWorktree = async (restoreTracked: boolean): Promise<boolean> => {
        for (const p of createdByUs) {
          try {
            rmSync(join(repoDir, p), { force: true });
          } catch {
            // 後続の状態確認で検知する
          }
        }
        // 新規追加パスは currentHead には存在しないため、作業ツリー（利用者の ignore ファイル等）に触れずに index からのみ除去する
        if (addedPaths.length > 0) {
          const rmIdx = await git(input, repoDir, ['rm', '--cached', '-f', '-q', '--ignore-unmatch', '--', ...addedPaths]);
          if (!rmIdx.ok) return false;
        }
        const trackedToRevert = [...new Set([...modifiedPaths, ...deletedPaths])];
        if (trackedToRevert.length > 0) {
          const revertedIdx = await git(input, repoDir, ['read-tree', '-m', mergeCommitSha, currentHead]);
          if (!revertedIdx.ok) return false;
          if (restoreTracked) {
            const restored = await git(input, repoDir, ['checkout-index', '-f', '--', ...trackedToRevert]);
            if (!restored.ok) return false;
          }
        }
        return true;
      };

      // 6a. 新規追加先を O_EXCL（--force なし）で原子的に作成（既存・ignore ファイルは決して上書きしない: R8-1）
      for (const p of addedPaths) {
        const co = await git(input, repoDir, ['checkout-index', '--', p]);
        if (!co.ok) {
          const rolledBack = await rollbackIndexAndWorktree(false);
          const failures: IntegrationRejection[] = [
            { code: 'GIT_COMMAND_FAILED', unitId, detail: `file already exists or checkout-index failed for ${redactText(p)}` },
          ];
          if (!rolledBack) {
            failures.push({ code: 'MERGE_ABORT_FAILED', unitId, detail: 'index rollback after checkout-index failure did not complete' });
          }
          return fail(failures);
        }
        createdByUs.push(p);
      }

      // 6b. 既存追跡ファイルの変更・削除を反映する前に、作業ツリーが currentHead と一致（並行未ステージ編集ゼロ）しているか再確認
      const trackedTargets = [...new Set([...modifiedPaths, ...deletedPaths])];
      if (trackedTargets.length > 0) {
        const wtDiff = await git(input, repoDir, ['diff', '--name-only', '--no-relative', '--ignore-submodules=none', currentHead, '--', ...trackedTargets]);
        if (!wtDiff.ok || wtDiff.stdout.trim() !== '') {
          const rolledBack = await rollbackIndexAndWorktree(false);
          const failures: IntegrationRejection[] = [
            {
              code: 'GIT_COMMAND_FAILED',
              unitId,
              detail: 'tracked target file was modified concurrently before worktree update; user edit preserved',
            },
          ];
          if (!rolledBack) {
            failures.push({ code: 'MERGE_ABORT_FAILED', unitId, detail: 'index rollback after concurrent edit did not complete' });
          }
          return fail(failures);
        }
      }

      // 6c. 変更対象（既存追跡ファイル）の書出し・削除対象の除去
      if (modifiedPaths.length > 0) {
        const coMod = await git(input, repoDir, ['checkout-index', '-f', '--', ...modifiedPaths]);
        if (!coMod.ok) {
          const rolledBack = await rollbackIndexAndWorktree(true);
          const failures: IntegrationRejection[] = [{ code: 'GIT_COMMAND_FAILED', unitId, detail: gitFailureDetail('checkout-index -f', coMod) }];
          if (!rolledBack) failures.push({ code: 'MERGE_ABORT_FAILED', unitId, detail: 'worktree rollback did not complete' });
          return fail(failures);
        }
      }
      for (const p of deletedPaths) {
        try {
          rmSync(join(repoDir, p), { force: true });
        } catch {
          const rolledBack = await rollbackIndexAndWorktree(true);
          const failures: IntegrationRejection[] = [{ code: 'GIT_COMMAND_FAILED', unitId, detail: `failed to remove deleted path ${redactText(p)}` }];
          if (!rolledBack) failures.push({ code: 'MERGE_ABORT_FAILED', unitId, detail: 'worktree rollback did not complete' });
          return fail(failures);
        }
      }

      // 7. R7-1・R7-3・R8-3: 作業ツリー・インデックス反映完了後に HEAD.lock を解放し、
      // 統合先 ref（refs/heads/<integrationBranch>）を旧 SHA 照合付きで原子的に更新する。
      // （Git 仕様上、チェックアウト中のブランチへの update-ref 自身が HEAD.lock を取得するため解放が必要）
      releaseHeadLock();
      const targetRef = `refs/heads/${integrationBranch}`;
      const updated = await git(input, repoDir, ['update-ref', '--no-deref', targetRef, mergeCommitSha, currentHead]);
      if (!updated.ok) {
        const wtRolledBack = await rollbackIndexAndWorktree(true);
        const refCheck = await git(input, repoDir, ['rev-parse', '--verify', '--quiet', `${targetRef}^{commit}`]);
        const refStillOriginal = refCheck.ok && refCheck.stdout.trim() === currentHead;
        const failures: IntegrationRejection[] = [{ code: 'GIT_COMMAND_FAILED', unitId, detail: gitFailureDetail('update-ref', updated) }];
        if (!wtRolledBack || !refStillOriginal) {
          failures.push({ code: 'MERGE_ABORT_FAILED', unitId, detail: 'rollback after update-ref failure did not restore repository state' });
        }
        return fail(failures);
      }

      // R7-3・R8-2・R8-3: 対象 ref・HEAD・現在ブランチのすべてが構築済みコミット SHA と一致することを成功判定前に検証
      const refAfter = await git(input, repoDir, ['rev-parse', '--verify', '--quiet', `${targetRef}^{commit}`]);
      const headAfter = await git(input, repoDir, ['rev-parse', '--verify', '--quiet', 'HEAD^{commit}']);
      const branchAfter = await git(input, repoDir, ['symbolic-ref', '--quiet', '--short', 'HEAD']);
      if (
        !refAfter.ok ||
        refAfter.stdout.trim() !== mergeCommitSha ||
        !headAfter.ok ||
        headAfter.stdout.trim() !== mergeCommitSha ||
        !branchAfter.ok ||
        branchAfter.stdout.trim() !== integrationBranch
      ) {
        const switched = branchAfter.ok ? branchAfter.stdout.trim() : null;
        const refRb = await git(input, repoDir, ['update-ref', '--no-deref', targetRef, currentHead, mergeCommitSha]);
        const wtRb = await rollbackIndexAndWorktree(true);
        const refVerify = await git(input, repoDir, ['rev-parse', '--verify', '--quiet', `${targetRef}^{commit}`]);
        const rollbackVerified = refRb.ok && wtRb && refVerify.ok && refVerify.stdout.trim() === currentHead;
        const primaryCode: IntegrationRejectionCode =
          switched !== null && matchesProtectedBranch(switched, protectedBranches) ? 'PROTECTED_BRANCH_BLOCKED' : 'GIT_COMMAND_FAILED';
        const failures: IntegrationRejection[] = [
          {
            code: primaryCode,
            unitId,
            detail: rollbackVerified
              ? 'integration ref or HEAD mismatch after apply; rolled back cleanly'
              : 'integration ref or HEAD mismatch after apply; rollback incomplete',
          },
        ];
        if (!rollbackVerified) {
          failures.push({ code: 'MERGE_ABORT_FAILED', unitId, detail: 'ref rollback failed or target ref was not restored to previous SHA' });
        }
        return fail(failures);
      }

      currentHead = mergeCommitSha;
      integrated.push(unitId);
    } finally {
      releaseHeadLock();
    }
  }

  const final = await git(input, repoDir, ['rev-parse', '--verify', '--quiet', 'HEAD^{commit}']);
  return {
    ok: true,
    integrationBranch,
    integrated,
    headBefore: state.headSha,
    headAfter: final.ok ? final.stdout.trim() : null,
    lockfileChanges,
    rejections: [],
  };
}

/**
 * 変更対象パスと作業ツリー上の未追跡・ignore 対象ファイル（`.gitignore` / `.git/info/exclude` 等）の衝突を検知する（R7-2）。
 * `git ls-files --others -z -- <paths>` により巨大 ignore ディレクトリ（`node_modules/` 等）全体を走査せず高速に検査する。
 */
async function detectUntrackedOrIgnoredCollision(
  ctx: GitContext,
  repoDir: string,
  entries: readonly NameStatusEntry[],
): Promise<{ ok: true; collidedPath: string | null } | { ok: false; detail: string }> {
  const targets = new Set<string>();
  const addedPaths = new Set<string>();
  const ancestorPrefixes = new Set<string>();

  for (const e of entries) {
    targets.add(e.newPath);
    if (e.oldPath !== null) targets.add(e.oldPath);
    if (e.status === 'A' || e.status === 'C' || (e.status === 'R' && e.oldPath?.toLowerCase() !== e.newPath.toLowerCase())) {
      addedPaths.add(e.newPath);
    }
    const parts = e.newPath.split('/');
    for (let i = 1; i < parts.length; i += 1) {
      ancestorPrefixes.add(parts.slice(0, i).join('/'));
    }
  }
  if (targets.size === 0) return { ok: true, collidedPath: null };

  // 1. 親ディレクトリ位置に既存の通常ファイル・symlink がある（file-vs-dir 衝突）
  for (const prefix of ancestorPrefixes) {
    try {
      const st = lstatSync(join(repoDir, prefix));
      if (!st.isDirectory()) return { ok: true, collidedPath: redactText(prefix) };
    } catch {
      // 存在しないディレクトリは正常
    }
  }

  // 2. 新規追加先（A / C / R の newPath）に未追跡・ignore ファイルが既に存在するか（大文字小文字非区別 FS を含む）
  for (const added of addedPaths) {
    try {
      lstatSync(join(repoDir, added));
      return { ok: true, collidedPath: redactText(added) };
    } catch {
      // 存在しないのが正常
    }
  }

  // 3. Git の ls-files --others（未追跡 + ignore 両方）で対象パスおよびその配下の衝突を検知
  const listed = await git(ctx, repoDir, ['ls-files', '--others', '-z', '--', ...targets]);
  if (!listed.ok) return { ok: false, detail: gitFailureDetail('ls-files --others', listed) };
  const others = listed.stdout.split('\0').filter((s) => s.length > 0);
  if (others.length > 0) return { ok: true, collidedPath: redactText(others[0]!) };
  return { ok: true, collidedPath: null };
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

export type CleanupCode = 'NOT_A_WORKTREE' | 'WORKTREE_MISSING' | 'INVALID_PATH' | 'GIT_COMMAND_FAILED';

export interface CleanupWorktreeInput extends GitContext {
  repoDir: string;
  worktreeDir: string;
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

/**
 * 隔離 worktree を片付ける。未コミット変更・未追跡ファイルが 1 件でもあれば `--force` や破壊的削除をせず保全する。
 * クリーンな worktree だけを `git worktree remove`（`--force` なし）で外す。ベースリポジトリ自体は対象にしない。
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

  // 登録済みの「追加」worktree（先頭のメイン worktree は除く）であることを確認する（CRLF 安全）
  const listed = await git(input, root, ['worktree', 'list', '--porcelain']);
  if (!listed.ok) return cleanupResult({ code: 'GIT_COMMAND_FAILED', detail: gitFailureDetail('worktree list', listed) });
  const registered = listed.stdout
    .split(/\r?\n/)
    .filter((line) => line.startsWith('worktree '))
    .map((line) => comparableKey(line.slice('worktree '.length)));
  const target = comparableKey(worktreeDir);
  if (!registered.slice(1).includes(target)) return cleanupResult({ code: 'NOT_A_WORKTREE', detail: 'path is not a linked worktree of the repository' });
  if (!existsSync(worktreeDir)) return cleanupResult({ code: 'WORKTREE_MISSING', detail: 'worktree directory no longer exists' });

  const status = await git(input, worktreeDir, ['status', '--porcelain=v1', '--untracked-files=all', '--ignore-submodules=none']);
  if (!status.ok) return cleanupResult({ code: 'GIT_COMMAND_FAILED', detail: gitFailureDetail('status', status) });
  const dirtyCount = status.stdout.split(/\r?\n/).filter((line) => line.length > 0).length;
  const detected = await detectInProgress(input, worktreeDir);
  if (!detected.ok) return cleanupResult({ code: 'GIT_COMMAND_FAILED', detail: detected.detail });
  const inProgress = detected.op;
  if (dirtyCount > 0 || inProgress !== null) {
    return cleanupResult({
      preservedDirty: true,
      dirtyCount: Math.max(dirtyCount, inProgress !== null ? 1 : 0),
      detail:
        inProgress !== null
          ? `in-progress ${inProgress} operation preserved; worktree not removed`
          : `${dirtyCount} uncommitted or untracked change(s) preserved; worktree not removed`,
    });
  }

  const removed = await git(input, root, ['worktree', 'remove', '--', worktreeDir]);
  if (!removed.ok) return cleanupResult({ code: 'GIT_COMMAND_FAILED', detail: gitFailureDetail('worktree remove', removed) });
  return cleanupResult({ removed: true });
}
