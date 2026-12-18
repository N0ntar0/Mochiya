/**
 * AO-019 統合テスト: Git からの実行環境の読み取り（`src/cli/task-environment.ts`）。
 *
 * 一時ディレクトリの本物の Git リポジトリ（ネットワーク・認証・LLM は使わない）で、クリーン / 変更あり / 未追跡 / リネーム /
 * 初回コミットなし / Git でない / merge・rebase・cherry-pick 進行中を検証する。Git が読めないときは安全側（dirty）に倒れる。
 * 実行: node --test tests/integration/task-environment.test.ts
 */
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { after, describe, it } from 'node:test';
import { SafeProcessRunner } from '../../src/adapters/platform/process-runner.ts';
import { readGitEnvironment } from '../../src/cli/task-environment.ts';
import type { ProcessRunResult, ProcessRunner } from '../../src/core/contracts/ports.ts';

const tempRoot = mkdtempSync(join(tmpdir(), 'mochiya ao019 env '));
after(() => rmSync(tempRoot, { recursive: true, force: true }));

let dirSeq = 0;
function tempDir(label: string): string {
  dirSeq += 1;
  const dir = join(tempRoot, `${label} ${dirSeq} with space`);
  mkdirSync(dir, { recursive: true });
  return dir;
}

function git(cwd: string, ...args: string[]): string {
  return execFileSync('git', ['-c', 'user.name=Synthetic', '-c', 'user.email=synthetic@example.invalid', '-c', 'commit.gpgsign=false', ...args], {
    cwd,
    encoding: 'utf8',
    stdio: ['ignore', 'pipe', 'pipe'],
  });
}

function put(root: string, rel: string, text: string): void {
  const file = join(root, rel);
  mkdirSync(dirname(file), { recursive: true });
  writeFileSync(file, text);
}

/** 初回コミット済みのリポジトリ（`src/a.ts` と `docs/readme.md` を含む）。 */
function makeRepo(label = 'repo'): { root: string; head: string } {
  const root = tempDir(label);
  git(root, 'init', '-q');
  put(root, 'src/a.ts', 'export const a = 1;\n');
  put(root, 'docs/readme.md', '# docs\n');
  git(root, 'add', '-A');
  git(root, 'commit', '-q', '-m', 'init');
  return { root, head: git(root, 'rev-parse', 'HEAD').trim() };
}

const runner = new SafeProcessRunner();

describe('readGitEnvironment', () => {
  it('クリーンなリポジトリ: 基準コミットは HEAD の短縮 ID（12 桁以上）、dirty なし、worktree 利用可', async () => {
    const { root, head } = makeRepo();
    const env = await readGitEnvironment(runner, root);
    assert.ok(env.baseCommit !== null && env.baseCommit.length >= 12 && head.startsWith(env.baseCommit), `baseCommit=${String(env.baseCommit)}`);
    assert.deepEqual(env, { isGitRepo: true, hasInitialCommit: true, baseCommit: env.baseCommit, dirty: false, dirtyPaths: [], inProgressOperation: null, worktreeAvailable: true });
  });

  it('変更・ステージ済み・未追跡のパスを dirtyPaths に含める（未追跡ディレクトリは 1 件にまとまる）', async () => {
    const { root } = makeRepo();
    put(root, 'src/a.ts', 'export const a = 2;\n');
    put(root, 'src/staged.ts', 'x\n');
    git(root, 'add', 'src/staged.ts');
    put(root, 'notes/todo.md', 'todo\n');
    const env = await readGitEnvironment(runner, root);
    assert.equal(env.dirty, true);
    assert.deepEqual([...env.dirtyPaths].sort(), ['notes/', 'src/a.ts', 'src/staged.ts']);
  });

  it('リネームは新旧両方のパスを含める', async () => {
    const { root } = makeRepo();
    git(root, 'mv', 'docs/readme.md', 'docs/guide.md');
    const env = await readGitEnvironment(runner, root);
    assert.equal(env.dirty, true);
    assert.deepEqual([...env.dirtyPaths].sort(), ['docs/guide.md', 'docs/readme.md']);
  });

  it('空白・日本語を含むパスも読める', async () => {
    const { root } = makeRepo();
    put(root, 'docs/メモ 1.md', 'x\n');
    const env = await readGitEnvironment(runner, root);
    assert.deepEqual(env.dirtyPaths, ['docs/メモ 1.md']);
  });

  it('.gitignore された変更は dirty にしない', async () => {
    const { root } = makeRepo();
    put(root, '.gitignore', '.mochiya/\n');
    git(root, 'add', '.gitignore');
    git(root, 'commit', '-q', '-m', 'ignore');
    put(root, '.mochiya/task.yaml', 'x: 1\n');
    assert.equal((await readGitEnvironment(runner, root)).dirty, false);
  });

  it('初回コミットがないリポジトリ: 基準コミットなし・worktree 利用不可', async () => {
    const root = tempDir('empty repo');
    git(root, 'init', '-q');
    const env = await readGitEnvironment(runner, root);
    assert.equal(env.isGitRepo, true);
    assert.equal(env.hasInitialCommit, false);
    assert.equal(env.baseCommit, null);
    assert.equal(env.worktreeAvailable, false);
  });

  it('Git リポジトリでないディレクトリ', async () => {
    const root = tempDir('not a repo');
    const env = await readGitEnvironment(runner, root);
    assert.deepEqual(env, { isGitRepo: false, hasInitialCommit: false, baseCommit: null, dirty: false, dirtyPaths: [], inProgressOperation: null, worktreeAvailable: false });
  });

  it('merge / cherry-pick / rebase の進行中を検出する', async () => {
    const merge = makeRepo('merge');
    writeFileSync(join(merge.root, '.git', 'MERGE_HEAD'), `${merge.head}\n`);
    assert.equal((await readGitEnvironment(runner, merge.root)).inProgressOperation, 'merge');

    const pick = makeRepo('pick');
    writeFileSync(join(pick.root, '.git', 'CHERRY_PICK_HEAD'), `${pick.head}\n`);
    assert.equal((await readGitEnvironment(runner, pick.root)).inProgressOperation, 'cherry-pick');

    const rebase = makeRepo('rebase');
    mkdirSync(join(rebase.root, '.git', 'rebase-merge'));
    assert.equal((await readGitEnvironment(runner, rebase.root)).inProgressOperation, 'rebase');
  });

  it('リンクされた worktree（`git worktree add` の作業ツリー）でも読める', async () => {
    const { root, head } = makeRepo('main tree');
    const linked = join(tempDir('linked parent'), 'linked');
    git(root, 'worktree', 'add', '-q', '-b', 'side', linked);
    const env = await readGitEnvironment(runner, linked);
    assert.ok(env.baseCommit !== null && head.startsWith(env.baseCommit));
    assert.equal(env.dirty, false);
  });

  it('git status が失敗したときは dirty とみなす（変更パス不明。問題なしにしない）', async () => {
    const { root, head } = makeRepo();
    const failing: ProcessRunner = {
      async run(command, args, options) {
        if (args.includes('status')) return { exitCode: 128, signal: null, stdout: '', stderr: 'fatal', timedOut: false, truncated: false, durationMs: 0 } satisfies ProcessRunResult;
        return runner.run(command, args, options);
      },
    };
    const env = await readGitEnvironment(failing, root);
    assert.ok(env.baseCommit !== null && head.startsWith(env.baseCommit));
    assert.equal(env.dirty, true);
    assert.deepEqual(env.dirtyPaths, []);
  });

  it('R1-2: ユーザーの Git 設定で未追跡ファイルを隠していても（status.showUntrackedFiles=no）、未追跡ファイルを dirty として検出する', async () => {
    const { root } = makeRepo();
    git(root, 'config', 'status.showUntrackedFiles', 'no');
    put(root, 'untracked only.txt', 'x');
    const env = await readGitEnvironment(runner, root);
    assert.equal(env.dirty, true);
    assert.deepEqual(env.dirtyPaths, ['untracked only.txt']);
  });

  it('R1-3: 進行中の操作を判定できない（rev-parse --git-path の失敗・出力不足）ときは、クリーンと表示せず dirty とみなす', async () => {
    for (const mode of ['fail', 'short'] as const) {
      const { root } = makeRepo(`op-${mode}`);
      // 既知の変更があっても、判定できないときは一部の変更パスだけを示さない（R2-1）
      put(root, 'docs/foo.md', 'changed');
      const broken: ProcessRunner = {
        async run(command, args, options) {
          if (args.includes('--git-path')) {
            return { exitCode: mode === 'fail' ? 128 : 0, signal: null, stdout: mode === 'fail' ? '' : '.git/rebase-merge\n', stderr: '', timedOut: false, truncated: false, durationMs: 0 } satisfies ProcessRunResult;
          }
          return runner.run(command, args, options);
        },
      };
      const env = await readGitEnvironment(broken, root);
      assert.equal(env.dirty, true, mode);
      assert.deepEqual(env.dirtyPaths, [], mode);
      assert.equal(env.inProgressOperation, null, mode);
    }
  });

  it('git status の出力が切り捨てられたときも dirty とみなす', async () => {
    const { root } = makeRepo();
    const truncating: ProcessRunner = {
      async run(command, args, options) {
        const result = await runner.run(command, args, options);
        return args.includes('status') ? { ...result, truncated: true } : result;
      },
    };
    const env = await readGitEnvironment(truncating, root);
    assert.equal(env.dirty, true);
    assert.deepEqual(env.dirtyPaths, []);
  });

  it('git が起動できないときは Git リポジトリでないものとして扱い、例外にしない', async () => {
    const root = tempDir('no git binary');
    const broken: ProcessRunner = { run: () => Promise.reject(new Error('spawn git ENOENT /private/path')) };
    const env = await readGitEnvironment(broken, root);
    assert.equal(env.isGitRepo, false);
    assert.equal(env.baseCommit, null);
  });

  it('読み取りだけでリポジトリの状態を変えない', async () => {
    const { root } = makeRepo();
    put(root, 'src/a.ts', 'export const a = 3;\n');
    const before = git(root, 'status', '--porcelain=v1');
    await readGitEnvironment(runner, root);
    assert.equal(git(root, 'status', '--porcelain=v1'), before);
  });
});
