/**
 * タスクファイルから `plan` を組み立てるための、Git からの実行環境の読み取り（AO-019）。
 *
 * `plan_task` の `environment`（`ExecutionEnvironment`）を、手で書かずに作業ツリーの実状態から作る。読み取りだけを行い、
 * リポジトリを変更しない（`--no-optional-locks` でインデックスの更新も避ける）。
 *
 * **安全側の既定**: 状態を読めなかったものは「問題なし」とみなさない。
 * - `git status` が失敗・出力切り捨てなら `dirty: true` / `dirtyPaths: []`（変更パス不明は、書込み範囲との重なりを除外できない
 *   として扱われる）。
 * - リポジトリでない・初回コミットが無い場合は `baseCommit: null` / `worktreeAvailable: false`。
 *
 * 絶対パス・Git の生出力は返さない（`dirtyPaths` はリポジトリ相対パスのみ）。
 */
import { existsSync } from 'node:fs';
import { resolve } from 'node:path';
import type { ProcessRunner } from '../core/contracts/ports.ts';
import type { ExecutionEnvironment } from '../core/contracts/schemas.ts';

const GIT_TIMEOUT_MS = 15_000;
const GIT_MAX_OUTPUT_BYTES = 4 * 1024 * 1024;
/** 基準コミットの短縮 ID の桁数。Git が曖昧さを避けて自動で延ばすため、これ以上になり得る。 */
const BASE_COMMIT_ABBREV = 12;
const COMMIT_ID = /^[0-9a-f]{7,40}$/;

/** `ExecutionEnvironment` のうち、Git から読み取る部分。 */
export type GitEnvironment = Pick<
  ExecutionEnvironment,
  'isGitRepo' | 'hasInitialCommit' | 'baseCommit' | 'dirty' | 'dirtyPaths' | 'inProgressOperation' | 'worktreeAvailable'
>;

interface GitOutcome {
  /** 終了コード 0・タイムアウトなし・出力切り捨てなしのときだけ true。 */
  ok: boolean;
  stdout: string;
}

async function git(runner: ProcessRunner, cwd: string, args: readonly string[]): Promise<GitOutcome> {
  try {
    // `core.fsmonitor=false`: リポジトリ側の設定で任意コマンドが走るのを避ける。`--no-replace-objects`: `git replace` による HEAD の差し替えを無視する。
    const result = await runner.run('git', ['--no-optional-locks', '--no-replace-objects', '-c', 'core.fsmonitor=false', ...args], {
      cwd,
      timeoutMs: GIT_TIMEOUT_MS,
      maxOutputBytes: GIT_MAX_OUTPUT_BYTES,
    });
    return { ok: result.exitCode === 0 && !result.timedOut && !result.truncated, stdout: result.stdout };
  } catch {
    // 起動失敗（git 未導入など）。例外の内容（パスを含み得る）は破棄する。
    return { ok: false, stdout: '' };
  }
}

/**
 * `git status --porcelain=v1 -z` の出力から、変更のあるパスを取り出す。
 * エントリは `XY <path>\0`。リネーム・コピー（X か Y が `R` / `C`）は直後に元のパスが続くので、両方を含める。
 */
export function parsePorcelainPaths(output: string): string[] {
  const parts = output.split('\0');
  const paths: string[] = [];
  for (let i = 0; i < parts.length; i += 1) {
    const entry = parts[i] as string;
    if (entry.length < 4) continue;
    paths.push(entry.slice(3));
    if (entry[0] === 'R' || entry[0] === 'C' || entry[1] === 'R' || entry[1] === 'C') {
      i += 1;
      const from = parts[i];
      if (from !== undefined && from !== '') paths.push(from);
    }
  }
  return paths;
}

/**
 * merge / rebase / cherry-pick の進行中かを、Git ディレクトリ内の標準の目印から判定する。判定できなかった場合は `'unknown'`
 * （「進行中の操作なし」と区別する。呼出し側は汚れているものとして扱う。R1-3）。
 */
async function detectInProgressOperation(runner: ProcessRunner, repoRoot: string): Promise<GitEnvironment['inProgressOperation'] | 'unknown'> {
  const names = ['rebase-merge', 'rebase-apply', 'MERGE_HEAD', 'CHERRY_PICK_HEAD'] as const;
  const result = await git(runner, repoRoot, ['rev-parse', ...names.flatMap((name) => ['--git-path', name])]);
  if (!result.ok) return 'unknown';
  const lines = result.stdout.split('\n').map((line) => line.replace(/\r$/, ''));
  if (names.some((_, i) => lines[i] === undefined || lines[i] === '')) return 'unknown';
  const present = (name: (typeof names)[number]): boolean => {
    const line = lines[names.indexOf(name)];
    return line !== undefined && line !== '' && existsSync(resolve(repoRoot, line));
  };
  if (present('rebase-merge') || present('rebase-apply')) return 'rebase';
  if (present('MERGE_HEAD')) return 'merge';
  if (present('CHERRY_PICK_HEAD')) return 'cherry-pick';
  return null;
}

/** リポジトリ（`repoRoot`）の Git 状態を読み取る。読み取りのみ。 */
export async function readGitEnvironment(runner: ProcessRunner, repoRoot: string): Promise<GitEnvironment> {
  const inside = await git(runner, repoRoot, ['rev-parse', '--is-inside-work-tree']);
  if (!inside.ok || inside.stdout.trim() !== 'true') {
    return { isGitRepo: false, hasInitialCommit: false, baseCommit: null, dirty: false, dirtyPaths: [], inProgressOperation: null, worktreeAvailable: false };
  }

  // 完全な SHA（40 桁以上の 16 進）は CLI の出力で長い 16 進として伏せ字にされ、`task show` の出力を再利用できなくなるため、
  // 一意な短縮 ID を使う（`plan_task` / `dispatch_task` / worktree 作成のどれも 7–40 桁の 16 進を受け付け、Git で完全な SHA に解決する）
  const head = await git(runner, repoRoot, ['rev-parse', '--verify', '--quiet', `--short=${BASE_COMMIT_ABBREV}`, 'HEAD^{commit}']);
  const sha = head.stdout.trim();
  const baseCommit = head.ok && COMMIT_ID.test(sha) ? sha : null;

  // ユーザーの Git 設定（`status.showUntrackedFiles=no`・サブモジュールの無視など）で変更を見落とさないよう明示する（R1-2）
  const status = await git(runner, repoRoot, ['status', '--porcelain=v1', '-z', '--untracked-files=normal', '--ignore-submodules=none']);
  const dirtyPaths = status.ok ? parsePorcelainPaths(status.stdout) : [];
  // 読み取れなかったときは汚れているとみなす（変更パス不明のまま、書込み範囲との重なりを除外できないものとして扱われる）
  const detected = await detectInProgressOperation(runner, repoRoot);
  const inProgressOperation = detected === 'unknown' ? null : detected;
  // 進行中の操作を判定できなかったときも、汚れているものとして扱う（クリーンと表示しない。R1-3）
  const dirty = status.ok && detected !== 'unknown' ? dirtyPaths.length > 0 : true;
  const worktrees = baseCommit === null ? null : await git(runner, repoRoot, ['worktree', 'list', '--porcelain']);

  return {
    isGitRepo: true,
    hasInitialCommit: baseCommit !== null,
    baseCommit,
    dirty,
    // 進行中の操作を判定できないときは、変更パスを列挙しない（一部だけを示すと、書込み範囲との重なりを否定できてしまう。R2-1）
    dirtyPaths: detected === 'unknown' ? [] : dirtyPaths,
    inProgressOperation,
    worktreeAvailable: worktrees?.ok === true,
  };
}
