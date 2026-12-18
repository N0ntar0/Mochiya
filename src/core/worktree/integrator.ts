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
import { existsSync, mkdtempSync, readdirSync, realpathSync, rmdirSync } from 'node:fs';
import { tmpdir } from 'node:os';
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
  /**
   * 統合先の非チェックアウト専用ブランチ名（例: `integration/run-1`）。
   * 利用者の checkout・index・保護ブランチを一切巻き込まないよう、どの worktree にもチェックアウトされていない
   * 専用統合ブランチのみを受け入れ、マージ計算・差分検証・コミット構築・原子的 ref 更新をオブジェクトストア上で完結させる。
   */
  targetBranch: string;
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

/** 指定 ref（`refs/heads/...`）がいずれかの worktree（メイン含む）にチェックアウトされているか検査する。 */
async function isRefCheckedOut(
  ctx: GitContext,
  repoDir: string,
  targetRef: string,
): Promise<{ ok: true; checkedOut: boolean } | { ok: false; detail: string }> {
  const listed = await listRefCheckoutKeys(ctx, repoDir, targetRef);
  if (!listed.ok) return listed;
  return { ok: true, checkedOut: listed.keys.length > 0 };
}

/** 指定 ref が我々の排他リース worktree のみにチェックアウトされているか検査する（R11-1）。 */
async function isRefHeldExclusivelyByLease(
  ctx: GitContext,
  repoDir: string,
  targetRef: string,
  leaseKey: string,
): Promise<{ ok: true; exclusive: boolean; otherCheckedOut: boolean } | { ok: false; detail: string }> {
  const listed = await listRefCheckoutKeys(ctx, repoDir, targetRef);
  if (!listed.ok) return listed;
  const otherCheckedOut = listed.keys.some((k) => k !== leaseKey);
  const exclusive = listed.keys.length === 1 && listed.keys[0] === leaseKey;
  return { ok: true, exclusive, otherCheckedOut };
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
 * 隔離 worktree のブランチを、非チェックアウトの専用統合ブランチ（`targetBranch`）へ決定的順序（`unitId` 昇順）で
 * `--no-ff` 統合する。作業ツリー・`.git/index`・`HEAD` を一切変更せずオブジェクトストアと原子的 `update-ref` のみで
 * 完結するため、利用者の並行編集・ignore ファイル・保護ブランチ切替を一切巻き込まない（RG-HIGH-7 / R6〜R9 根本解消）。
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

  // R2-1: `repoDir` がサブディレクトリでも、以降の git 実行はすべて確定したリポジトリルートで行う。
  const top = await resolveRepoRoot(input, input.repoDir);
  if (!top.ok) {
    return rejected([{ code: 'GIT_NOT_INITIALIZED', unitId: null, detail: 'base repository is not initialized' }], { integrationBranch });
  }
  const repoDir = top.root;

  const targetRef = `refs/heads/${integrationBranch}`;
  const initialSym = await checkNotSymbolicRef(input, repoDir, targetRef);
  if (!initialSym.ok) {
    return rejected([{ code: initialSym.code, unitId: null, detail: initialSym.detail }], { integrationBranch });
  }
  const targetTip = await git(input, repoDir, ['rev-parse', '--verify', '--quiet', `${targetRef}^{commit}`]);
  const headBefore = targetTip.stdout.trim();
  if (!targetTip.ok || !isFullCommitSha(headBefore)) {
    return rejected([{ code: 'BRANCH_NOT_FOUND', unitId: null, detail: 'targetBranch does not exist in the repository' }], { integrationBranch });
  }

  // 非チェックアウト制約: どの worktree にもチェックアウトされていない専用統合ブランチだけを受け入れる
  const initialChecked = await isRefCheckedOut(input, repoDir, targetRef);
  if (!initialChecked.ok) {
    return rejected([{ code: 'GIT_COMMAND_FAILED', unitId: null, detail: initialChecked.detail }], { integrationBranch, headBefore });
  }
  if (initialChecked.checkedOut) {
    return rejected(
      [
        {
          code: 'TARGET_BRANCH_CHECKED_OUT',
          unitId: null,
          detail: `targetBranch ${redactText(integrationBranch)} is currently checked out in a worktree; use an un-checked-out integration branch`,
        },
      ],
      { integrationBranch, headBefore },
    );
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

  // --- 排他リース取得（R11-1）: `--no-checkout` の一時 worktree で `targetBranch` を Git レベルで排他確保 ---
  // これにより統合中の並行 `git switch <targetBranch>` は Git の `die_if_checked_out()` が index/作業ツリー変更前に即座に拒否する。
  let leaseParent: string;
  try {
    leaseParent = mkdtempSync(join(tmpdir(), 'mochiya-wt-lease-'));
  } catch {
    return rejected([{ code: 'GIT_COMMAND_FAILED', unitId: null, detail: 'failed to create temporary lease directory' }], {
      integrationBranch,
      headBefore,
      lockfileChanges,
    });
  }
  const leaseDir = join(leaseParent, 'lease');
  let leaseAcquired = false;

  const releaseLease = async (): Promise<void> => {
    if (leaseAcquired) {
      leaseAcquired = false;
      try {
        // リース用 worktree は `--no-checkout` で作った `.git` のみの専用ディレクトリであることを確認してから解除する
        const entries = existsSync(leaseDir) ? readdirSync(leaseDir) : [];
        if (entries.every((e) => e === '.git')) {
          await git(input, repoDir, ['worktree', 'remove', '--force', '--', leaseDir]);
        }
      } catch {
        // 解除失敗時はディレクトリを破壊せず放置する
      }
    }
    try {
      rmdirSync(leaseParent);
    } catch {
      // 空でない場合は破壊削除しない
    }
  };

  try {
    const leased = await git(input, repoDir, ['worktree', 'add', '--no-checkout', '--', leaseDir, integrationBranch]);
    if (!leased.ok) {
      const checked = await isRefCheckedOut(input, repoDir, targetRef);
      if (checked.ok && checked.checkedOut) {
        return rejected(
          [
            {
              code: 'TARGET_BRANCH_CHECKED_OUT',
              unitId: null,
              detail: `targetBranch ${redactText(integrationBranch)} became checked out before exclusive lease acquisition`,
            },
          ],
          { integrationBranch, headBefore, lockfileChanges },
        );
      }
      return rejected([{ code: 'GIT_COMMAND_FAILED', unitId: null, detail: gitFailureDetail('worktree add --no-checkout', leased) }], {
        integrationBranch,
        headBefore,
        lockfileChanges,
      });
    }
    leaseAcquired = true;
    const leaseKey = comparableKey(leaseDir);

    const leaseCheck = await isRefHeldExclusivelyByLease(input, repoDir, targetRef, leaseKey);
    if (!leaseCheck.ok) {
      return rejected([{ code: 'GIT_COMMAND_FAILED', unitId: null, detail: leaseCheck.detail }], { integrationBranch, headBefore, lockfileChanges });
    }
    if (!leaseCheck.exclusive) {
      return rejected(
        [
          {
            code: leaseCheck.otherCheckedOut ? 'TARGET_BRANCH_CHECKED_OUT' : 'GIT_COMMAND_FAILED',
            unitId: null,
            detail: leaseCheck.otherCheckedOut
              ? `targetBranch ${redactText(integrationBranch)} is checked out in another worktree`
              : 'exclusive worktree lease did not attach to targetBranch',
          },
        ],
        { integrationBranch, headBefore, lockfileChanges },
      );
    }

    // リース取得前に並行更新が無かったことを確認
    const tipAfterLease = await git(input, repoDir, ['rev-parse', '--verify', '--quiet', `${targetRef}^{commit}`]);
    if (!tipAfterLease.ok || tipAfterLease.stdout.trim() !== headBefore) {
      return rejected(
        [{ code: 'GIT_COMMAND_FAILED', unitId: null, detail: 'targetBranch changed concurrently before exclusive lease was established' }],
        { integrationBranch, headBefore, headAfter: tipAfterLease.ok && isFullCommitSha(tipAfterLease.stdout.trim()) ? tipAfterLease.stdout.trim() : null, lockfileChanges },
      );
    }

    // --- 順次統合（オブジェクトストア完結: merge-tree → diff → commit-tree → 原子的 update-ref） ---
    let currentHead = headBefore;
    const integrated: string[] = [];
    for (const { unit } of validated) {
      const unitId = redactText(unit.unitId);
      const fail = async (failures: IntegrationRejection[]): Promise<IntegrateSequentiallyResult> => {
        const tipNow = await git(input, repoDir, ['rev-parse', '--verify', '--quiet', `${targetRef}^{commit}`]);
        const headAfter = tipNow.ok && isFullCommitSha(tipNow.stdout.trim()) ? tipNow.stdout.trim() : null;
        return rejected(failures, { integrationBranch, integrated, headBefore, headAfter, lockfileChanges });
      };

      // 1. 既統合（Already up to date）確認
      const already = await git(input, repoDir, ['merge-base', '--is-ancestor', unit.reviewedCommitSha, currentHead]);
      if (already.ok) {
        integrated.push(unitId);
        continue;
      }
      if (already.exitCode !== 1) {
        return fail([{ code: 'GIT_COMMAND_FAILED', unitId, detail: gitFailureDetail('merge-base --is-ancestor', already) }]);
      }

      // 2. 作業ツリー・index に一切触れずオブジェクトストア上で 3-way マージツリーを計算
      const mergedTree = await git(input, repoDir, ['merge-tree', '--write-tree', '--no-messages', currentHead, unit.reviewedCommitSha]);
      if (!mergedTree.ok) {
        const conflict = mergedTree.exitCode === 1;
        return fail([{ code: conflict ? 'MERGE_CONFLICT' : 'GIT_COMMAND_FAILED', unitId, detail: gitFailureDetail('merge-tree', mergedTree) }]);
      }
      const treeSha = mergedTree.stdout.split(/\r?\n/)[0]?.trim() ?? '';
      if (!isFullCommitSha(treeSha)) {
        return fail([{ code: 'GIT_COMMAND_FAILED', unitId, detail: 'merge-tree did not produce a valid tree SHA' }]);
      }

      // 3. R1-2 / R3-1 / R6-2: 統合直前コミットと不変マージツリーの差分へスコープ検証を適用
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

      // 4. 検証済みの不変マージツリーだけから --no-ff マージコミットを構築（利用者の index は一切参照しない）
      const safeUnitLabel = unitId.replace(/[\r\n]+/g, ' ');
      const commitMsg = `Merge unit ${safeUnitLabel} (${unit.reviewedCommitSha.slice(0, 12)})`;
      const created = await git(input, repoDir, ['commit-tree', treeSha, '-p', currentHead, '-p', unit.reviewedCommitSha, '-m', commitMsg]);
      if (!created.ok) return fail([{ code: 'GIT_COMMAND_FAILED', unitId, detail: gitFailureDetail('commit-tree', created) }]);
      const mergeCommitSha = created.stdout.trim();
      if (!isFullCommitSha(mergeCommitSha)) {
        return fail([{ code: 'GIT_COMMAND_FAILED', unitId, detail: 'commit-tree did not produce a valid commit SHA' }]);
      }

      // 5. ref 更新直前にシンボリック ref でないこと・排他リースが維持されていることを再確認
      const preSym = await checkNotSymbolicRef(input, repoDir, targetRef);
      if (!preSym.ok) return fail([{ code: preSym.code, unitId, detail: preSym.detail }]);
      const preLease = await isRefHeldExclusivelyByLease(input, repoDir, targetRef, leaseKey);
      if (!preLease.ok) return fail([{ code: 'GIT_COMMAND_FAILED', unitId, detail: preLease.detail }]);
      if (!preLease.exclusive) {
        return fail([
          {
            code: preLease.otherCheckedOut ? 'TARGET_BRANCH_CHECKED_OUT' : 'GIT_COMMAND_FAILED',
            unitId,
            detail: preLease.otherCheckedOut
              ? `targetBranch ${redactText(integrationBranch)} became checked out in another worktree before ref update`
              : 'exclusive worktree lease on targetBranch was lost before ref update',
          },
        ]);
      }

      // 6. R7-1 / R7-3 / R11-1: 排他リース保持下で `refs/heads/<targetBranch>` のみを旧 SHA 照合付きで原子的に更新
      const updated = await git(input, repoDir, ['update-ref', '--no-deref', targetRef, mergeCommitSha, currentHead]);
      if (!updated.ok) {
        return fail([{ code: 'GIT_COMMAND_FAILED', unitId, detail: gitFailureDetail('update-ref', updated) }]);
      }

      // 7. R10-1 / R11-2: 更新後の対象 ref 一致と排他リース維持を再検証。
      // 競合を招く自動逆方向 update-ref ロールバックは廃止し、検証不一致・異常時は実測 `headAfter` と要手動確認を明示報告する。
      const refAfter = await git(input, repoDir, ['rev-parse', '--verify', '--quiet', `${targetRef}^{commit}`]);
      const postLease = await isRefHeldExclusivelyByLease(input, repoDir, targetRef, leaseKey);
      const refMatched = refAfter.ok && refAfter.stdout.trim() === mergeCommitSha;
      const leaseIntact = postLease.ok && postLease.exclusive;
      if (!refMatched || !leaseIntact) {
        const otherCheckedOut = postLease.ok && postLease.otherCheckedOut;
        const primaryCode: IntegrationRejectionCode = otherCheckedOut ? 'TARGET_BRANCH_CHECKED_OUT' : 'GIT_COMMAND_FAILED';
        return fail([
          {
            code: primaryCode,
            unitId,
            detail: otherCheckedOut
              ? 'targetBranch became checked out in another worktree after update-ref; automatic rollback disabled (manual verification required)'
              : 'post-update verification of targetBranch failed; automatic rollback disabled to avoid ref/index races (manual verification required)',
          },
          {
            code: 'MERGE_ABORT_FAILED',
            unitId,
            detail: 'automatic ref rollback is disabled after update-ref; inspect targetBranch ref and worktree state manually',
          },
        ]);
      }

      currentHead = mergeCommitSha;
      integrated.push(unitId);
    }

    return {
      ok: true,
      integrationBranch,
      integrated,
      headBefore,
      headAfter: currentHead,
      lockfileChanges,
      rejections: [],
    };
  } finally {
    await releaseLease();
  }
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
  /** 書込み主体（子タスク等）がまだ稼働中・停止未確認なら true（安全側で削除せず保全する: R11-4）。 */
  writerActive?: boolean;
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
 * 隔離 worktree を片付ける。未コミット変更・未追跡ファイル・ignore ファイル・index 省略フラグ・進行中操作・
 * 稼働中の書込み主体が 1 つでもあれば `--force` や破壊的削除をせず保全する。
 * さらに、削除前に同一ファイルシステム上の隔離パスへ `git worktree move` で原子的に退避した上で再検査（R11-4）し、
 * 検査直後に作成されたファイルがあれば元のパスへ復元して保全する。ベースリポジトリ自体は対象にしない。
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

  // R11-4: 書込み主体の停止・排他が確認できない worktree は即座に保全する
  if (input.writerActive === true) {
    return cleanupResult({
      preservedDirty: true,
      dirtyCount: 1,
      detail: 'writer is still active; worktree preserved without removal',
    });
  }

  const initial = await inspectWorktreeCleanliness(input, worktreeDir);
  if (!initial.ok) return cleanupResult({ code: 'GIT_COMMAND_FAILED', detail: initial.detail });
  if (!initial.clean) {
    return cleanupResult({ preservedDirty: true, dirtyCount: initial.dirtyCount, detail: initial.detail });
  }

  // R11-4: 同一ファイルシステム上の隔離ディレクトリへ `git worktree move` で退避してから再検査する。
  // これにより退避直前に作成された ignore / 未追跡ファイルは退避先で確実に検知され、元パスへ無傷復元される。
  const canonicalWorktree = canonicalizePath(worktreeDir);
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

  const postMove = await inspectWorktreeCleanliness(input, stagingDir);
  if (!postMove.ok || !postMove.clean) {
    const restored = await git(input, root, ['worktree', 'move', '--', stagingDir, canonicalWorktree]);
    cleanupEmptyStagingParent();
    if (!restored.ok) {
      return cleanupResult({
        preservedDirty: !postMove.ok ? false : true,
        dirtyCount: postMove.ok ? postMove.dirtyCount : 0,
        code: 'GIT_COMMAND_FAILED',
        detail: 'worktree became dirty or unverifiable during cleanup and restore failed; preserved in staging directory without deletion',
      });
    }
    if (!postMove.ok) return cleanupResult({ code: 'GIT_COMMAND_FAILED', detail: postMove.detail });
    return cleanupResult({ preservedDirty: true, dirtyCount: postMove.dirtyCount, detail: postMove.detail });
  }

  const removed = await git(input, root, ['worktree', 'remove', '--', stagingDir]);
  if (!removed.ok) {
    // 削除失敗時は元パスへ戻して保全する
    await git(input, root, ['worktree', 'move', '--', stagingDir, canonicalWorktree]);
    cleanupEmptyStagingParent();
    return cleanupResult({ code: 'GIT_COMMAND_FAILED', detail: gitFailureDetail('worktree remove', removed) });
  }
  cleanupEmptyStagingParent();
  return cleanupResult({ removed: true });
}
