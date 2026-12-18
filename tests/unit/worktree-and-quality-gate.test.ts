/**
 * AO-010 Wave 1A: 隔離 worktree 統合（RG-HIGH-7 必須ゲート）・品質ゲート・再委譲事後監査の単体テスト
 *
 * - 実 Git の隔離一時リポジトリ（空白入りパス）で、rename / copy 迂回・レビュー済み SHA 固定・保護ブランチ・
 *   dirty worktree 保全・並列 worktree の決定的統合・lockfile / 同一ファイル衝突・Mode D 自動抑止を検証する。
 * - 実 LLM・プロバイダー認証は使わない。一時リポジトリは `after()` で必ず削除する。
 * 実行: node --test tests/unit/worktree-and-quality-gate.test.ts
 */
import assert from 'node:assert/strict';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { after, describe, it } from 'node:test';
import { fileURLToPath } from 'node:url';
import { SafeProcessRunner } from '../../src/adapters/platform/process-runner.ts';
import type { ProcessRunner } from '../../src/core/contracts/ports.ts';
import { loadPolicyConfig } from '../../src/core/config/loader.ts';
import type { ApprovalRecord } from '../../src/core/contracts/schemas.ts';
import { ControllerCore } from '../../src/core/controller.ts';
import { auditChildDelegation, assessReviewIndependence, evaluateQualityGate, selectLatestApproval } from '../../src/core/quality-gate/gate.ts';
import type { ModelIdentity, QualityCheckResult, QualityGateInput } from '../../src/core/quality-gate/gate.ts';
import {
  canonicalizePath,
  checkWorktreeEligibility,
  classifyGitPath,
  cleanupWorktree,
  createIsolatedWorktree,
  evaluateDiffEntries,
  inspectWorktreeDiff,
  integrateSequentially,
  isSafeRefName,
  isSameOrInsidePath,
  DEFAULT_PROTECTED_BRANCHES,
  matchesProtectedBranch,
  NameStatusParseError,
  parseNameStatusZ,
} from '../../src/core/worktree/integrator.ts';
import type { DiffScope, IntegrationUnit } from '../../src/core/worktree/integrator.ts';
import { SqliteStorage } from '../../src/storage/index.ts';

const repoRoot = resolve(dirname(fileURLToPath(import.meta.url)), '..', '..');
const NOW = '2026-12-18T00:00:00.000Z';
const runner = new SafeProcessRunner();
const ctx = { runner };

/** 空白入りの一時ルート。全テストの成果物はここに作り、`after()` で削除する。 */
const root = mkdtempSync(join(tmpdir(), 'mochiya wt gate '));
after(() => rmSync(root, { recursive: true, force: true }));

// ---------------------------------------------------------------------------
// 実 Git ヘルパー（テスト用の一時リポジトリだけを操作する）
// ---------------------------------------------------------------------------

const GIT_IDENTITY = ['-c', 'user.name=Mochiya Test', '-c', 'user.email=test@example.invalid', '-c', 'commit.gpgsign=false'];

async function g(cwd: string, ...args: string[]): Promise<string> {
  const r = await runner.run('git', [...GIT_IDENTITY, ...args], { cwd, timeoutMs: 30_000 });
  assert.equal(r.exitCode, 0, `git ${args.join(' ')} failed (exit ${r.exitCode})`);
  return r.stdout.trim();
}

function write(dir: string, rel: string, content: string): void {
  const full = join(dir, rel);
  mkdirSync(dirname(full), { recursive: true });
  writeFileSync(full, content);
}

/** 内容が十分に長い（rename / copy の類似度検出に耐える）テキスト。 */
function body(tag: string): string {
  return Array.from({ length: 40 }, (_, i) => `// ${tag} line ${i}: the quick brown fox jumps over the lazy dog`).join('\n') + '\n';
}

async function commitAll(dir: string, message: string): Promise<string> {
  await g(dir, 'add', '-A');
  await g(dir, 'commit', '-q', '-m', message);
  return g(dir, 'rev-parse', 'HEAD');
}

let sequence = 0;

interface Fixture {
  /** テストごとの作業ルート（空白入り）。 */
  dir: string;
  repo: string;
  base: string;
}

async function makeRepo(): Promise<Fixture> {
  sequence += 1;
  const dir = join(root, `case ${sequence}`);
  const repo = join(dir, 'base repo');
  mkdirSync(repo, { recursive: true });
  await g(repo, 'init', '-q', '-b', 'main');
  // R1-13: integrateSequentially が内部で実行する `git commit` はグローバル設定に依存しないよう、ローカル設定を持たせる
  await g(repo, 'config', 'user.name', 'Mochiya Test');
  await g(repo, 'config', 'user.email', 'test@example.invalid');
  await g(repo, 'config', 'commit.gpgsign', 'false');
  write(repo, 'contracts/api.ts', body('contract'));
  write(repo, 'secrets/config.ts', body('secret-config'));
  write(repo, 'app/index.ts', body('app-index'));
  write(repo, 'app/shared.ts', body('app-shared'));
  write(repo, 'docs/readme.md', body('docs-readme'));
  write(repo, 'pnpm-lock.yaml', body('lock'));
  write(repo, 'web/pnpm-lock.yaml', body('web-lock'));
  write(repo, 'package.json', '{"name":"fixture"}\n');
  return { dir, repo, base: await commitAll(repo, 'initial') };
}

/** ベースから隔離 worktree を作る。 */
async function makeWorktree(fx: Fixture, name: string): Promise<{ branch: string; dir: string }> {
  const dir = join(fx.dir, `wt ${name}`);
  const branch = `task/${name}`;
  const created = await createIsolatedWorktree({ ...ctx, repoDir: fx.repo, worktreeDir: dir, branch, baseCommit: fx.base });
  assert.equal(created.ok, true, JSON.stringify(created));
  return { branch, dir };
}

const SCOPE: DiffScope = { allowedPaths: ['app', 'lib', 'pnpm-lock.yaml'], readOnlyPaths: ['contracts'], excludedPaths: ['secrets'] };

function unit(id: string, branch: string, sha: string, base: string, over: Partial<IntegrationUnit> = {}): IntegrationUnit {
  return { unitId: id, status: 'completed', branch, baseCommit: base, reviewedCommitSha: sha, scope: SCOPE, ...over };
}

async function integrationBranch(fx: Fixture, name = 'integration/run-1', startPoint = 'HEAD'): Promise<string> {
  await g(fx.repo, 'branch', name, startPoint);
  return name;
}

function gitSubcommand(args: readonly string[]): string | undefined {
  return args[0] === '--no-replace-objects' ? args[1] : args[0];
}

/** 非チェックアウト統合ブランチのツリー内にファイルが存在するかを検証する（`-z` で非 ASCII パスのクォートを無効化）。 */
async function branchHasPath(repoDir: string, branch: string, relPath: string): Promise<boolean> {
  const out = await g(repoDir, 'ls-tree', '-r', '--name-only', '-z', branch, '--', relPath);
  return out.split('\0').includes(relPath);
}

// ---------------------------------------------------------------------------
// 純粋関数
// ---------------------------------------------------------------------------

describe('parseNameStatusZ / 安全性ヘルパー', () => {
  it('NUL 区切りの空白・改行・非 ASCII パスと R / C の両端を厳密にパースする', () => {
    const out = [
      'M',
      'a b/my file.ts',
      'A',
      'app/日本語 ファイル.ts',
      'R087',
      'contracts/api.ts',
      'app/new name.ts',
      'C100',
      'secrets/config.ts',
      'app/line\nbreak.ts',
      'D',
      'gone.txt',
      '',
    ].join('\0');
    const entries = parseNameStatusZ(out);
    assert.equal(entries.length, 5);
    assert.deepEqual(entries[0], { status: 'M', score: null, oldPath: null, newPath: 'a b/my file.ts' });
    assert.equal(entries[1]?.newPath, 'app/日本語 ファイル.ts');
    assert.deepEqual(entries[2], { status: 'R', score: 87, oldPath: 'contracts/api.ts', newPath: 'app/new name.ts' });
    assert.deepEqual(entries[3], { status: 'C', score: 100, oldPath: 'secrets/config.ts', newPath: 'app/line\nbreak.ts' });
    assert.equal(entries[4]?.status, 'D');
    assert.deepEqual(parseNameStatusZ(''), []);
  });

  it('不正・途中で切れた出力は拒否する', () => {
    assert.throws(() => parseNameStatusZ('Z\0a\0'), NameStatusParseError);
    assert.throws(() => parseNameStatusZ('R100\0only-old\0'), NameStatusParseError);
    assert.throws(() => parseNameStatusZ('M\0\0'), NameStatusParseError);
  });

  it('R1-4: Git パスの `\\` は `/` へ読み替えず曖昧として拒否する（全 OS で動く純粋関数テスト）', () => {
    // parseNameStatusZ は Git の実パスをそのまま保持する
    assert.equal(parseNameStatusZ(['A', 'ok\\outside.ts', ''].join('\0'))[0]?.newPath, 'ok\\outside.ts');

    assert.deepEqual(classifyGitPath('ok/inner.ts'), { ok: true, path: 'ok/inner.ts' });
    assert.deepEqual(classifyGitPath('ok\\outside.ts'), { ok: false, code: 'AMBIGUOUS_PATH' });
    assert.deepEqual(classifyGitPath('..\\escape'), { ok: false, code: 'AMBIGUOUS_PATH' });
    assert.deepEqual(classifyGitPath(' padded'), { ok: false, code: 'INVALID_PATH' });
    assert.deepEqual(classifyGitPath('/abs'), { ok: false, code: 'INVALID_PATH' });

    const scope: DiffScope = { allowedPaths: ['ok'], readOnlyPaths: [], excludedPaths: [] };
    // allowedPaths: ['ok'] に対し、`ok\outside`（POSIX の実ファイル名）は `ok/outside` 扱いにならず拒否される
    const bs = evaluateDiffEntries([{ status: 'A', score: null, oldPath: null, newPath: 'ok\\outside' }], scope);
    assert.deepEqual(bs.violations.map((v) => v.code), ['AMBIGUOUS_PATH']);
    // R / C のどちらの端にあっても拒否する
    const rename = evaluateDiffEntries([{ status: 'R', score: 100, oldPath: 'ok/a', newPath: 'ok\\b' }], scope);
    assert.deepEqual(rename.violations.map((v) => `${v.code}:${v.path}`), ['AMBIGUOUS_PATH:ok\\b']);
    const copy = evaluateDiffEntries([{ status: 'C', score: 100, oldPath: 'ok\\a', newPath: 'ok/b' }], scope);
    assert.deepEqual(copy.violations.map((v) => v.code), ['AMBIGUOUS_PATH']);
    // 入力側（スコープ）の `\` は従来どおり正規化され、Git パスの検証とは別経路
    const winScope = evaluateDiffEntries([{ status: 'A', score: null, oldPath: null, newPath: 'ok/x' }], { ...scope, allowedPaths: ['ok\\'] });
    assert.deepEqual(winScope.violations, []);
  });

  it('R1-1: C（コピー）は両端を allowedPaths / readOnlyPaths / excludedPaths に照合する（全 OS で動く純粋関数テスト）', () => {
    const scope: DiffScope = { allowedPaths: ['ok'], readOnlyPaths: ['ro'], excludedPaths: ['ex'] };
    const copy = (oldPath: string, newPath: string) => evaluateDiffEntries([{ status: 'C', score: 100, oldPath, newPath }], scope);
    assert.deepEqual(copy('ok/a', 'ok/copy').violations, []);
    assert.deepEqual(copy('outside/a', 'ok/copy').violations.map((v) => `${v.code}:${v.path}`), ['OUTSIDE_ALLOWED_PATHS:outside/a']);
    const fromRo = copy('ro/a', 'ok/copy').violations.map((v) => v.code);
    assert.equal(fromRo[0], 'MODIFIED_READ_ONLY_PATH');
    const fromEx = copy('ex/a', 'ok/copy').violations.map((v) => v.code);
    assert.equal(fromEx[0], 'TOUCHED_EXCLUDED_PATH');
    assert.deepEqual(copy('ok/a', 'outside/copy').violations.map((v) => `${v.code}:${v.path}`), ['OUTSIDE_ALLOWED_PATHS:outside/copy']);
  });

  it('R2-4: allowedPaths は大文字小文字を厳密に区別する（APP/new.ts は allowedPaths: [app] 外。全 OS で動く純粋関数テスト）', () => {
    const scope: DiffScope = { allowedPaths: ['app'], readOnlyPaths: [], excludedPaths: [] };
    const upper = evaluateDiffEntries([{ status: 'A', score: null, oldPath: null, newPath: 'APP/new.ts' }], scope);
    assert.deepEqual(upper.violations.map((v) => `${v.code}:${v.path}`), ['OUTSIDE_ALLOWED_PATHS:APP/new.ts']);
    const lower = evaluateDiffEntries([{ status: 'A', score: null, oldPath: null, newPath: 'app/new.ts' }], scope);
    assert.deepEqual(lower.violations, []);
  });

  it('R1-3: 既定の保護ブランチに production を含む', () => {
    assert.equal(matchesProtectedBranch('production', DEFAULT_PROTECTED_BRANCHES), true);
  });

  it('ref 名の先頭 `-` や `..`・制御文字を拒否し、保護ブランチは大文字小文字不問・ワイルドカード対応', () => {
    for (const bad of ['', '-x', '--upload-pack=x', 'a..b', 'a//b', 'a b', 'a.lock', 'a/', 'x@{1}', 'a\nb', '/abs']) {
      assert.equal(isSafeRefName(bad), false, bad);
    }
    for (const good of ['feat/ao-010', 'integration/run-1', 'task_1.2']) assert.equal(isSafeRefName(good), true, good);
    const protectedList = ['main', 'master', 'release/*'];
    assert.equal(matchesProtectedBranch('Main', protectedList), true);
    assert.equal(matchesProtectedBranch('release/1.0', protectedList), true);
    assert.equal(matchesProtectedBranch('release/1.0/rc', protectedList), true);
    assert.equal(matchesProtectedBranch('integration/run-1', protectedList), false);
    assert.equal(matchesProtectedBranch('mainline', protectedList), false);
  });
});

// ---------------------------------------------------------------------------
// Mode D 事前資格検査
// ---------------------------------------------------------------------------

describe('checkWorktreeEligibility（Mode D 自動抑止）', () => {
  it('未初期化ディレクトリ・初回コミットなしは GIT_NOT_INITIALIZED', async () => {
    const empty = join(root, 'not a repo');
    mkdirSync(empty, { recursive: true });
    const a = await checkWorktreeEligibility({ ...ctx, repoDir: empty });
    assert.equal(a.eligible, false);
    assert.deepEqual(a.suppressions.map((s) => s.code), ['GIT_NOT_INITIALIZED']);

    const init = join(root, 'init only');
    mkdirSync(init, { recursive: true });
    await g(init, 'init', '-q', '-b', 'main');
    const b = await checkWorktreeEligibility({ ...ctx, repoDir: init });
    assert.equal(b.eligible, false);
    assert.equal(b.suppressions[0]?.code, 'GIT_NOT_INITIALIZED');
    assert.equal(b.environment.hasInitialCommit, false);

    const missing = await checkWorktreeEligibility({ ...ctx, repoDir: join(root, 'does not exist') });
    assert.equal(missing.suppressions[0]?.code, 'GIT_NOT_INITIALIZED');
  });

  it('クリーンなら適格。未追跡・変更・進行中操作は DIRTY_BASE_REPO', async () => {
    const fx = await makeRepo();
    const clean = await checkWorktreeEligibility({ ...ctx, repoDir: fx.repo });
    assert.equal(clean.eligible, true);
    assert.equal(clean.environment.baseCommit, fx.base);

    write(fx.repo, 'untracked.txt', 'x');
    const untracked = await checkWorktreeEligibility({ ...ctx, repoDir: fx.repo });
    assert.equal(untracked.eligible, false);
    assert.equal(untracked.suppressions[0]?.code, 'DIRTY_BASE_REPO');
    assert.deepEqual(untracked.environment.dirtyPaths, ['untracked.txt']);
    rmSync(join(fx.repo, 'untracked.txt'));

    write(fx.repo, 'app/index.ts', 'changed\n');
    assert.equal((await checkWorktreeEligibility({ ...ctx, repoDir: fx.repo })).suppressions[0]?.code, 'DIRTY_BASE_REPO');
    await g(fx.repo, 'checkout', '-q', '--', 'app/index.ts');

    writeFileSync(join(fx.repo, '.git', 'BISECT_LOG'), '');
    const inProgress = await checkWorktreeEligibility({ ...ctx, repoDir: fx.repo });
    assert.equal(inProgress.eligible, false);
    assert.equal(inProgress.environment.inProgressOperation, 'bisect');
    assert.equal(inProgress.suppressions[0]?.code, 'DIRTY_BASE_REPO');
  });

  it('単位間の所有パス重複・共有 lockfile・共有契約を抑止する（別々の lockfile は独立）', async () => {
    const fx = await makeRepo();
    const run = (units: Array<{ unitId: string; allowedPaths: string[] }>, sharedContractPaths?: string[]) =>
      checkWorktreeEligibility({ ...ctx, repoDir: fx.repo, units, ...(sharedContractPaths === undefined ? {} : { sharedContractPaths }) });

    const disjoint = await run([
      { unitId: 'a', allowedPaths: ['app/index.ts'] },
      { unitId: 'b', allowedPaths: ['lib'] },
    ]);
    assert.equal(disjoint.eligible, true);

    const overlap = await run([
      { unitId: 'a', allowedPaths: ['app'] },
      { unitId: 'b', allowedPaths: ['app/shared.ts'] },
    ]);
    assert.ok(overlap.suppressions.some((s) => s.code === 'OVERLAPPING_OWNERSHIP'));

    const lock = await run([
      { unitId: 'a', allowedPaths: ['pnpm-lock.yaml', 'app/index.ts'] },
      { unitId: 'b', allowedPaths: ['pnpm-lock.yaml', 'lib'] },
    ]);
    assert.ok(lock.suppressions.some((s) => s.code === 'SHARED_LOCKFILE_EDIT'));

    const differentLocks = await run([
      { unitId: 'a', allowedPaths: ['pnpm-lock.yaml'] },
      { unitId: 'b', allowedPaths: ['web/pnpm-lock.yaml'] },
    ]);
    assert.equal(differentLocks.suppressions.some((s) => s.code === 'SHARED_LOCKFILE_EDIT'), false);

    const webDir = await run([
      { unitId: 'a', allowedPaths: ['web'] },
      { unitId: 'b', allowedPaths: ['web/pnpm-lock.yaml'] },
    ]);
    assert.ok(webDir.suppressions.some((s) => s.code === 'SHARED_LOCKFILE_EDIT'));

    const contract = await run(
      [
        { unitId: 'a', allowedPaths: ['app/a.ts', 'contracts/x.ts'] },
        { unitId: 'b', allowedPaths: ['app/b.ts', 'contracts/y.ts'] },
      ],
      ['contracts'],
    );
    assert.deepEqual(contract.suppressions.map((s) => s.code), ['SHARED_CONTRACT_EDIT']);
    assert.equal(contract.eligible, false);
  });
});

// ---------------------------------------------------------------------------
// 隔離 worktree の作成
// ---------------------------------------------------------------------------

describe('createIsolatedWorktree', () => {
  it('ベースコミットから専用ブランチの worktree を作り、絶対パスを返さない', async () => {
    const fx = await makeRepo();
    const dir = join(fx.dir, 'wt ok');
    const res = await createIsolatedWorktree({ ...ctx, repoDir: fx.repo, worktreeDir: dir, branch: 'task/ok', baseCommit: fx.base.slice(0, 10) });
    assert.equal(res.ok, true);
    if (!res.ok) return;
    assert.equal(res.baseCommit, fx.base);
    assert.equal(res.workspaceRef, 'wt ok');
    assert.ok(!JSON.stringify(res).includes(root));
    assert.equal(await g(dir, 'rev-parse', 'HEAD'), fx.base);
    assert.equal(await g(dir, 'rev-parse', '--abbrev-ref', 'HEAD'), 'task/ok');
  });

  it('不正な ref・コミット・パス・既存ブランチ・汚れたベースを拒否する', async () => {
    const fx = await makeRepo();
    const make = (over: Record<string, string>) =>
      createIsolatedWorktree({ ...ctx, repoDir: fx.repo, worktreeDir: join(fx.dir, 'wt x'), branch: 'task/x', baseCommit: fx.base, ...over });

    for (const branch of ['--detach', '-b', 'a..b', 'x y']) {
      const r = await make({ branch });
      assert.equal(r.ok === false && r.code, 'INVALID_REF', branch);
    }
    for (const baseCommit of ['--help', 'HEAD', 'zzzzzzz', 'deadbeefdeadbeef']) {
      const r = await make({ baseCommit });
      assert.equal(r.ok === false && r.code, 'INVALID_BASE_COMMIT', baseCommit);
    }
    assert.equal((await make({ worktreeDir: 'relative/dir' })).ok, false);
    const inside = await make({ worktreeDir: join(fx.repo, 'nested') });
    assert.equal(inside.ok === false && inside.code, 'INVALID_PATH');

    await g(fx.repo, 'branch', 'task/exists');
    assert.equal((await make({ branch: 'task/exists' }) as { code: string }).code, 'BRANCH_EXISTS');

    write(fx.repo, 'dirty.txt', 'x');
    assert.equal((await make({}) as { code: string }).code, 'DIRTY_BASE_REPO');
    assert.equal(existsSync(join(fx.dir, 'wt x')), false);
  });

  it('R2-3: 既存パスと未作成パスを同じ実パス基準で比較する（canonicalizePath / isSameOrInsidePath）', async () => {
    const fx = await makeRepo();
    // 未作成の子パスでも、存在する最も近い祖先の実パスに未作成セグメントを連結する
    const real = realpathSync.native(fx.repo);
    assert.equal(canonicalizePath(join(fx.repo, 'not', 'yet', 'here')), join(real, 'not', 'yet', 'here'));
    assert.equal(canonicalizePath(fx.repo), real);

    assert.equal(isSameOrInsidePath(fx.repo, fx.repo), true);
    assert.equal(isSameOrInsidePath(fx.repo, join(fx.repo, 'nested', 'deeper')), true);
    assert.equal(isSameOrInsidePath(fx.repo, join(fx.dir, 'base repo sibling')), false, '接頭辞が同じだけの兄弟ディレクトリは配下ではない');
    assert.equal(isSameOrInsidePath(fx.repo, join(fx.dir, 'elsewhere')), false);
  });

  it('R2-3: ベースリポジトリ配下（サブディレクトリを repoDir にした場合を含む）への worktree 作成を、全 OS で INVALID_PATH として拒否する', async () => {
    const fx = await makeRepo();
    const make = (repoDir: string, worktreeDir: string) =>
      createIsolatedWorktree({ ...ctx, repoDir, worktreeDir, branch: 'task/inside', baseCommit: fx.base });

    const inside = await make(fx.repo, join(fx.repo, 'nested'));
    assert.equal(inside.ok === false && inside.code, 'INVALID_PATH');
    assert.equal(existsSync(join(fx.repo, 'nested')), false);

    // repoDir がサブディレクトリでも、確定したリポジトリルート配下（兄弟サブディレクトリ）への作成は拒否する
    const viaSubdir = await make(join(fx.repo, 'app'), join(fx.repo, 'other', 'nested'));
    assert.equal(viaSubdir.ok === false && viaSubdir.code, 'INVALID_PATH');
    assert.equal(existsSync(join(fx.repo, 'other')), false);
  });

  it('R2-3: ベースリポジトリを指す symlink 経由の worktreeDir も INVALID_PATH で拒否し、ディレクトリを作らない（POSIX）', async (t) => {
    const fx = await makeRepo();
    const link = join(fx.dir, 'repo-link');
    try {
      symlinkSync(fx.repo, link, 'dir');
    } catch {
      t.skip('symlink を作成できない環境');
      return;
    }
    const res = await createIsolatedWorktree({ ...ctx, repoDir: fx.repo, worktreeDir: join(link, 'nested'), branch: 'task/via-link', baseCommit: fx.base });
    assert.equal(res.ok === false && res.code, 'INVALID_PATH');
    assert.equal(existsSync(join(fx.repo, 'nested')), false);
    assert.equal(await g(fx.repo, 'branch', '--list', 'task/via-link'), '', 'ブランチも作られない');
    assert.equal(isSameOrInsidePath(fx.repo, join(link, 'nested')), true);
    assert.equal(isSameOrInsidePath(link, join(fx.repo, 'nested')), true);

    // repoDir 側が symlink でも、実パス上の配下は拒否される
    const viaLinkRepo = await createIsolatedWorktree({ ...ctx, repoDir: link, worktreeDir: join(fx.repo, 'nested'), branch: 'task/via-link2', baseCommit: fx.base });
    assert.equal(viaLinkRepo.ok === false && viaLinkRepo.code, 'INVALID_PATH');
    assert.equal(existsSync(join(fx.repo, 'nested')), false);

    // R3-2: symlink + 親参照 `..`（alias -> repo/app のとき alias/../nested は OS 上 repo/nested）も隔離違反として拒否する
    const appAlias = join(fx.dir, 'app-alias');
    symlinkSync(join(fx.repo, 'app'), appAlias, 'dir');
    const traversalViaAlias = `${appAlias}${process.platform === 'win32' ? '\\..\\nested-r3' : '/../nested-r3'}`;
    assert.equal(isSameOrInsidePath(fx.repo, traversalViaAlias), true);
    const r32 = await createIsolatedWorktree({ ...ctx, repoDir: fx.repo, worktreeDir: traversalViaAlias, branch: 'task/r3-2', baseCommit: fx.base });
    assert.equal(r32.ok === false && r32.code, 'INVALID_PATH');
    assert.equal(existsSync(join(fx.repo, 'nested-r3')), false);
    assert.equal(await g(fx.repo, 'branch', '--list', 'task/r3-2'), '', 'ブランチも作られない');

    // R4-2: POSIX でファイル名にバックスラッシュを含む symlink（other\literal → base repo）も隔離違反として拒否する
    if (process.platform !== 'win32') {
      const backslashLink = join(fx.dir, 'other\\literal');
      symlinkSync(fx.repo, backslashLink, 'dir');
      const targetViaBackslashLink = join(backslashLink, 'nested-r4');
      assert.equal(isSameOrInsidePath(fx.repo, targetViaBackslashLink), true);
      const r42 = await createIsolatedWorktree({
        ...ctx,
        repoDir: fx.repo,
        worktreeDir: targetViaBackslashLink,
        branch: 'task/r4-2',
        baseCommit: fx.base,
      });
      assert.equal(r42.ok === false && r42.code, 'INVALID_PATH');
      assert.equal(existsSync(join(fx.repo, 'nested-r4')), false);
      assert.equal(await g(fx.repo, 'branch', '--list', 'task/r4-2'), '', 'ブランチも作られない');
    }
  });

  it('未初期化ディレクトリは GIT_NOT_INITIALIZED', async () => {
    const empty = join(root, 'empty for worktree');
    mkdirSync(empty, { recursive: true });
    const r = await createIsolatedWorktree({ ...ctx, repoDir: empty, worktreeDir: join(root, 'wt nowhere'), branch: 'task/a', baseCommit: 'abcdef1' });
    assert.equal(r.ok === false && r.code, 'GIT_NOT_INITIALIZED');
  });
});

// ---------------------------------------------------------------------------
// RG-HIGH-7: 差分検証（rename / copy 迂回）
// ---------------------------------------------------------------------------

describe('RG-HIGH-7 差分検証', () => {
  it('ベクタ1: readOnlyPaths → allowedPaths への git mv（rename）を MODIFIED_READ_ONLY_PATH で拒否する', async () => {
    const fx = await makeRepo();
    const wt = await makeWorktree(fx, 'rename');
    await g(wt.dir, 'mv', 'contracts/api.ts', 'app/api.ts');
    const sha = await commitAll(wt.dir, 'rename contract into app');
    const report = await inspectWorktreeDiff({ ...ctx, repoDir: fx.repo, baseCommit: fx.base, reviewedCommitSha: sha, scope: SCOPE });
    assert.equal(report.ok, false);
    assert.equal(report.entries[0]?.status, 'R');
    const v = report.violations.find((x) => x.code === 'MODIFIED_READ_ONLY_PATH');
    assert.ok(v, JSON.stringify(report.violations));
    assert.equal(v.path, 'contracts/api.ts');
    assert.equal(v.counterpartPath, 'app/api.ts');
    assert.ok(report.touchedPaths.includes('contracts/api.ts') && report.touchedPaths.includes('app/api.ts'));
  });

  it('ベクタ2: excludedPaths → allowedPaths への copy を -C --find-copies-harder で TOUCHED_EXCLUDED_PATH 拒否する', async () => {
    const fx = await makeRepo();
    const wt = await makeWorktree(fx, 'copy');
    writeFileSync(join(wt.dir, 'app/config.ts'), readFileSync(join(fx.repo, 'secrets/config.ts')));
    const sha = await commitAll(wt.dir, 'copy secret config');
    const report = await inspectWorktreeDiff({ ...ctx, repoDir: fx.repo, baseCommit: fx.base, reviewedCommitSha: sha, scope: SCOPE });
    assert.equal(report.entries[0]?.status, 'C');
    assert.equal(report.entries[0]?.oldPath, 'secrets/config.ts');
    assert.ok(report.violations.some((x) => x.code === 'TOUCHED_EXCLUDED_PATH' && x.path === 'secrets/config.ts'), JSON.stringify(report.violations));
    assert.equal(report.ok, false);
  });

  it('R1-1: 許可範囲内のコピー元（app → app）は許可し、allowedPaths 外からのコピー（docs → app）と範囲外への新規書込みは拒否する', async () => {
    const fx = await makeRepo();
    const wt = await makeWorktree(fx, 'scope');
    writeFileSync(join(wt.dir, 'app/copy.ts'), readFileSync(join(fx.repo, 'app/index.ts')));
    const okSha = await commitAll(wt.dir, 'copy within app');
    const okReport = await inspectWorktreeDiff({ ...ctx, repoDir: fx.repo, baseCommit: fx.base, reviewedCommitSha: okSha, scope: SCOPE });
    assert.equal(okReport.entries[0]?.status, 'C');
    assert.equal(okReport.entries[0]?.oldPath, 'app/index.ts');
    assert.equal(okReport.ok, true, JSON.stringify(okReport.violations));

    // R1-1 独自再現: allowedPaths 外（docs）→ allowedPaths 内（app）へのコピーは、コピー元側が OUTSIDE_ALLOWED_PATHS で拒否される
    writeFileSync(join(wt.dir, 'app/readme.md'), readFileSync(join(fx.repo, 'docs/readme.md')));
    const outsideSha = await commitAll(wt.dir, 'copy docs into app');
    const outside = await inspectWorktreeDiff({ ...ctx, repoDir: fx.repo, baseCommit: okSha, reviewedCommitSha: outsideSha, scope: SCOPE });
    assert.equal(outside.entries[0]?.status, 'C');
    assert.equal(outside.entries[0]?.oldPath, 'docs/readme.md');
    assert.equal(outside.ok, false);
    assert.deepEqual(outside.violations.map((x) => `${x.code}:${x.path}`), ['OUTSIDE_ALLOWED_PATHS:docs/readme.md']);

    // 大文字小文字を区別しない FS（macOS / Windows）では `APP/new.ts` が `app/new.ts` になるため、実 Git では `other/` だけを検証する
    // （`APP/new.ts` の厳密判定は上の純粋関数テストで全 OS 検証する）。
    write(wt.dir, 'other/new.ts', body('other'));
    const badSha = await commitAll(wt.dir, 'outside');
    const bad = await inspectWorktreeDiff({ ...ctx, repoDir: fx.repo, baseCommit: outsideSha, reviewedCommitSha: badSha, scope: SCOPE });
    assert.deepEqual(bad.violations.map((x) => `${x.code}:${x.path}`), ['OUTSIDE_ALLOWED_PATHS:other/new.ts']);
  });

  it('R1-1: integrateSequentially も allowedPaths 外からのコピー（outside → ok/copy）を SCOPE_VIOLATION で拒否する', async () => {
    const fx = await makeRepo();
    const wt = await makeWorktree(fx, 'copy-outside');
    writeFileSync(join(wt.dir, 'app/copy.md'), readFileSync(join(fx.repo, 'docs/readme.md')));
    const sha = await commitAll(wt.dir, 'copy docs into app');
    const targetBranch = await integrationBranch(fx);
    const head = await g(fx.repo, 'rev-parse', targetBranch);
    const res = await integrateSequentially({ ...ctx, repoDir: fx.repo, targetBranch, units: [unit('a', wt.branch, sha, fx.base)] });
    assert.equal(res.ok, false);
    assert.equal(res.rejections[0]?.code, 'SCOPE_VIOLATION');
    assert.ok(res.rejections[0]?.detail.includes('OUTSIDE_ALLOWED_PATHS:docs/readme.md'), res.rejections[0]?.detail);
    assert.equal(await g(fx.repo, 'rev-parse', targetBranch), head);
  });

  it('R1-4: POSIX の実ファイル名 `app\\outside.ts`（バックスラッシュ入り）は allowedPaths: [app] をすり抜けず拒否する', async () => {
    const scope: DiffScope = { allowedPaths: ['app'], readOnlyPaths: [], excludedPaths: [] };
    // 全 OS: Git が報告するパスとして与えたときの拒否（Windows ではファイル名に `\` を作れないため純粋関数で検証する）
    const pure = evaluateDiffEntries([{ status: 'A', score: null, oldPath: null, newPath: 'app\\outside.ts' }], scope);
    assert.deepEqual(pure.violations.map((x) => x.code), ['AMBIGUOUS_PATH']);
    if (process.platform === 'win32') return;

    const fx = await makeRepo();
    const wt = await makeWorktree(fx, 'backslash');
    write(wt.dir, 'app\\outside.ts', body('backslash'));
    const sha = await commitAll(wt.dir, 'backslash file');
    const report = await inspectWorktreeDiff({ ...ctx, repoDir: fx.repo, baseCommit: fx.base, reviewedCommitSha: sha, scope });
    assert.equal(report.ok, false);
    assert.deepEqual(report.violations.map((x) => x.code), ['AMBIGUOUS_PATH']);
    assert.equal(report.entries[0]?.newPath, 'app\\outside.ts');

    const targetBranch = await integrationBranch(fx);
    const head = await g(fx.repo, 'rev-parse', targetBranch);
    const res = await integrateSequentially({ ...ctx, repoDir: fx.repo, targetBranch, units: [unit('a', wt.branch, sha, fx.base, { scope })] });
    assert.equal(res.ok, false);
    assert.equal(res.rejections[0]?.code, 'SCOPE_VIOLATION');
    assert.equal(await g(fx.repo, 'rev-parse', targetBranch), head);
  });

  it('readOnly / excluded の削除・変更も拒否し、共有 lockfile の変更を抽出する', async () => {
    const fx = await makeRepo();
    const wt = await makeWorktree(fx, 'modify');
    rmSync(join(wt.dir, 'contracts/api.ts'));
    write(wt.dir, 'secrets/config.ts', 'tampered\n');
    write(wt.dir, 'pnpm-lock.yaml', body('lock-changed'));
    write(wt.dir, 'app/index.ts', `${body('app-index')}// edit\n`);
    const sha = await commitAll(wt.dir, 'mixed');
    const report = await inspectWorktreeDiff({ ...ctx, repoDir: fx.repo, baseCommit: fx.base, reviewedCommitSha: sha, scope: SCOPE });
    const codes = report.violations.map((x) => x.code);
    assert.ok(codes.includes('MODIFIED_READ_ONLY_PATH'));
    assert.ok(codes.includes('TOUCHED_EXCLUDED_PATH'));
    assert.ok(codes.includes('OUTSIDE_ALLOWED_PATHS'));
    assert.deepEqual(report.lockfileChanges, ['pnpm-lock.yaml']);
  });

  it('不正な SHA・存在しないコミットはエラーとして扱う（git へ渡さない / 成功扱いにしない）', async () => {
    const fx = await makeRepo();
    const base = { ...ctx, repoDir: fx.repo, scope: SCOPE };
    const a = await inspectWorktreeDiff({ ...base, baseCommit: fx.base, reviewedCommitSha: '--output=/tmp/x' });
    assert.equal(a.error?.code, 'INVALID_REVIEWED_SHA');
    const b = await inspectWorktreeDiff({ ...base, baseCommit: '--help', reviewedCommitSha: fx.base });
    assert.equal(b.error?.code, 'INVALID_BASE_COMMIT');
    const c = await inspectWorktreeDiff({ ...base, baseCommit: fx.base, reviewedCommitSha: 'f'.repeat(40) });
    assert.equal(c.error?.code, 'GIT_COMMAND_FAILED');
    assert.equal(c.ok, false);
    assert.ok(!JSON.stringify(c).includes(root));
  });
});

// ---------------------------------------------------------------------------
// RG-HIGH-7: 順次統合
// ---------------------------------------------------------------------------

describe('RG-HIGH-7 integrateSequentially', () => {
  it('ベクタ6: 空白・非 ASCII を含む 2 並列 worktree を非チェックアウト専用統合ブランチへ決定的順序で --no-ff 統合する', async () => {
    const fx = await makeRepo();
    const a = await makeWorktree(fx, 'a');
    const b = await makeWorktree(fx, 'b');
    write(a.dir, 'app/my file.ts', body('spaced'));
    write(a.dir, 'app/日本語 ファイル.ts', body('non-ascii'));
    write(a.dir, 'pnpm-lock.yaml', body('lock-a'));
    const shaA = await commitAll(a.dir, 'unit a');
    write(b.dir, 'lib/b b.ts', body('lib-b'));
    const shaB = await commitAll(b.dir, 'unit b');
    const targetBranch = await integrationBranch(fx);

    // 入力順を逆にしても unitId 昇順（a → b）で統合される
    const res = await integrateSequentially({
      ...ctx,
      repoDir: fx.repo,
      targetBranch,
      units: [unit('unit-b', b.branch, shaB, fx.base), unit('unit-a', a.branch, shaA, fx.base)],
    });
    assert.equal(res.ok, true, JSON.stringify(res.rejections));
    assert.equal(res.integrationBranch, 'integration/run-1');
    assert.deepEqual(res.integrated, ['unit-a', 'unit-b']);
    assert.deepEqual(res.lockfileChanges, [{ unitId: 'unit-a', paths: ['pnpm-lock.yaml'] }]);
    assert.equal(res.headBefore, fx.base);
    assert.equal(res.headAfter, await g(fx.repo, 'rev-parse', targetBranch));

    const merges = (await g(fx.repo, 'log', targetBranch, '--merges', '--reverse', '--format=%P')).split('\n');
    assert.equal(merges.length, 2);
    assert.ok(merges[0]?.includes(shaA));
    assert.ok(merges[1]?.includes(shaB));
    assert.equal(await branchHasPath(fx.repo, targetBranch, 'app/my file.ts'), true);
    assert.equal(await branchHasPath(fx.repo, targetBranch, 'app/日本語 ファイル.ts'), true);
    assert.equal(await branchHasPath(fx.repo, targetBranch, 'lib/b b.ts'), true);
    assert.equal(existsSync(join(fx.repo, 'app/my file.ts')), false, 'ベース作業ツリーには一切触れない');
    assert.equal(await g(fx.repo, 'status', '--porcelain'), '');
    assert.equal(await g(fx.repo, 'rev-parse', 'main'), fx.base, 'main は一切動かさない');
  });

  it('ベクタ3: レビュー後にブランチ HEAD が進んでいたら HEAD_MOVED_PAST_REVIEWED_SHA で拒否し、何も統合しない', async () => {
    const fx = await makeRepo();
    const a = await makeWorktree(fx, 'moved');
    const ok = await makeWorktree(fx, 'fine');
    write(a.dir, 'app/one.ts', body('one'));
    const reviewed = await commitAll(a.dir, 'reviewed');
    write(a.dir, 'contracts/api.ts', 'sneaky post-review change\n');
    await commitAll(a.dir, 'after review');
    write(ok.dir, 'lib/fine.ts', body('fine'));
    const okSha = await commitAll(ok.dir, 'fine');
    const targetBranch = await integrationBranch(fx);
    const before = await g(fx.repo, 'rev-parse', targetBranch);

    const res = await integrateSequentially({
      ...ctx,
      repoDir: fx.repo,
      targetBranch,
      units: [unit('a', a.branch, reviewed, fx.base), unit('b', ok.branch, okSha, fx.base)],
    });
    assert.equal(res.ok, false);
    assert.deepEqual(res.rejections.map((r) => `${r.code}:${r.unitId}`), ['HEAD_MOVED_PAST_REVIEWED_SHA:a']);
    assert.deepEqual(res.integrated, []);
    assert.equal(await g(fx.repo, 'rev-parse', targetBranch), before, '1 コミットも統合しない');
  });

  it('ベクタ4 / R1-3: 保護ブランチ（main / release/1.0 / production / 追加指定）・シンボリック ref・チェックアウト中ブランチを拒否し、既定保護は解除できない', async () => {
    const fx = await makeRepo();
    const a = await makeWorktree(fx, 'prot');
    write(a.dir, 'app/p.ts', body('p'));
    const sha = await commitAll(a.dir, 'p');
    const units = [unit('a', a.branch, sha, fx.base)];

    const onMain = await integrateSequentially({ ...ctx, repoDir: fx.repo, targetBranch: 'main', units });
    assert.equal(onMain.ok, false);
    assert.equal(onMain.rejections[0]?.code, 'PROTECTED_BRANCH_BLOCKED');
    assert.equal(await g(fx.repo, 'rev-parse', 'main'), fx.base);

    await g(fx.repo, 'branch', 'release/1.0');
    const onRelease = await integrateSequentially({ ...ctx, repoDir: fx.repo, targetBranch: 'release/1.0', units });
    assert.equal(onRelease.rejections[0]?.code, 'PROTECTED_BRANCH_BLOCKED');

    // R1-3: protectedBranches は追加のみ。既定保護（main / release/* / production）は呼出し側から解除できない
    const releaseOverride = await integrateSequentially({ ...ctx, repoDir: fx.repo, targetBranch: 'release/1.0', units, protectedBranches: ['trunk'] });
    assert.equal(releaseOverride.rejections[0]?.code, 'PROTECTED_BRANCH_BLOCKED');
    const mainOverride = await integrateSequentially({ ...ctx, repoDir: fx.repo, targetBranch: 'main', units, protectedBranches: ['prod'] });
    assert.equal(mainOverride.rejections[0]?.code, 'PROTECTED_BRANCH_BLOCKED');
    await g(fx.repo, 'branch', 'production');
    const production = await integrateSequentially({ ...ctx, repoDir: fx.repo, targetBranch: 'production', units, protectedBranches: [] });
    assert.equal(production.rejections[0]?.code, 'PROTECTED_BRANCH_BLOCKED');

    // 追加指定したブランチ（prod）も保護される
    await g(fx.repo, 'branch', 'prod');
    const prodExtra = await integrateSequentially({ ...ctx, repoDir: fx.repo, targetBranch: 'prod', units, protectedBranches: ['prod'] });
    assert.equal(prodExtra.rejections[0]?.code, 'PROTECTED_BRANCH_BLOCKED');

    // シンボリック ref（refs/heads/integration/alias -> refs/heads/main）は INVALID_REF で拒否
    await g(fx.repo, 'symbolic-ref', 'refs/heads/integration/alias', 'refs/heads/main');
    const symRef = await integrateSequentially({ ...ctx, repoDir: fx.repo, targetBranch: 'integration/alias', units });
    assert.equal(symRef.ok, false);
    assert.equal(symRef.rejections[0]?.code, 'INVALID_REF');

    // 存在しない targetBranch は BRANCH_NOT_FOUND
    const missing = await integrateSequentially({ ...ctx, repoDir: fx.repo, targetBranch: 'integration/does-not-exist', units });
    assert.equal(missing.ok, false);
    assert.equal(missing.rejections[0]?.code, 'BRANCH_NOT_FOUND');

    // 不正 ref 名の targetBranch は INVALID_REF
    const badName = await integrateSequentially({ ...ctx, repoDir: fx.repo, targetBranch: '--evil', units });
    assert.equal(badName.ok, false);
    assert.equal(badName.rejections[0]?.code, 'INVALID_REF');

    // メイン worktree にチェックアウト中の専用ブランチは TARGET_BRANCH_CHECKED_OUT で拒否
    await g(fx.repo, 'checkout', '-q', '-b', 'integration/checked-main');
    const checkedMain = await integrateSequentially({ ...ctx, repoDir: fx.repo, targetBranch: 'integration/checked-main', units });
    assert.equal(checkedMain.ok, false);
    assert.equal(checkedMain.rejections[0]?.code, 'TARGET_BRANCH_CHECKED_OUT');
    await g(fx.repo, 'checkout', '-q', 'main');

    // 連結 worktree にチェックアウト中のブランチも TARGET_BRANCH_CHECKED_OUT で拒否
    const checkedLinked = await integrateSequentially({ ...ctx, repoDir: fx.repo, targetBranch: a.branch, units });
    assert.equal(checkedLinked.ok, false);
    assert.equal(checkedLinked.rejections[0]?.code, 'TARGET_BRANCH_CHECKED_OUT');

    // 非チェックアウトかつ保護対象外の専用ブランチなら（追加リストがあっても）統合できる
    const freeBranch = await integrationBranch(fx, 'integration/free');
    const free = await integrateSequentially({ ...ctx, repoDir: fx.repo, targetBranch: freeBranch, units, protectedBranches: ['trunk'] });
    assert.equal(free.ok, true, JSON.stringify(free.rejections));
    assert.equal(await g(fx.repo, 'rev-parse', 'main'), fx.base);
  });

  it('ベクタ7: 共有 lockfile の並列変更・同一ファイル衝突を統合前に拒否する', async () => {
    const fx = await makeRepo();
    const a = await makeWorktree(fx, 'lock-a');
    const b = await makeWorktree(fx, 'lock-b');
    write(a.dir, 'pnpm-lock.yaml', body('lock-a'));
    write(b.dir, 'pnpm-lock.yaml', body('lock-b'));
    const shaA = await commitAll(a.dir, 'a');
    const shaB = await commitAll(b.dir, 'b');
    const targetBranch = await integrationBranch(fx);
    const lock = await integrateSequentially({
      ...ctx,
      repoDir: fx.repo,
      targetBranch,
      units: [unit('a', a.branch, shaA, fx.base), unit('b', b.branch, shaB, fx.base)],
    });
    assert.equal(lock.ok, false);
    assert.deepEqual(lock.rejections.map((r) => r.code), ['SHARED_LOCKFILE_CONFLICT']);
    assert.equal(await g(fx.repo, 'rev-parse', targetBranch), fx.base);

    const c = await makeWorktree(fx, 'same-c');
    const d = await makeWorktree(fx, 'same-d');
    write(c.dir, 'app/shared.ts', `${body('app-shared')}// c\n`);
    write(d.dir, 'APP/Shared.ts', body('d'));
    write(d.dir, 'app/shared.ts', `// d\n${body('app-shared')}`);
    const shaC = await commitAll(c.dir, 'c');
    const shaD = await commitAll(d.dir, 'd');
    const same = await integrateSequentially({
      ...ctx,
      repoDir: fx.repo,
      targetBranch,
      units: [
        unit('c', c.branch, shaC, fx.base),
        unit('d', d.branch, shaD, fx.base, { scope: { ...SCOPE, allowedPaths: ['app', 'APP'] } }),
      ],
    });
    assert.equal(same.ok, false);
    assert.ok(same.rejections.some((r) => r.code === 'SAME_FILE_CONFLICT'), JSON.stringify(same.rejections));
    assert.equal(await g(fx.repo, 'rev-parse', targetBranch), fx.base);
  });

  it('失敗した子タスク・不正入力・重複単位・スコープ違反を拒否し、1 コミットも統合しない', async () => {
    const fx = await makeRepo();
    const good = await makeWorktree(fx, 'good');
    const bad = await makeWorktree(fx, 'bad');
    write(good.dir, 'app/good.ts', body('good'));
    const goodSha = await commitAll(good.dir, 'good');
    write(bad.dir, 'secrets/leak.ts', body('leak'));
    const badSha = await commitAll(bad.dir, 'bad');
    const targetBranch = await integrationBranch(fx);
    const goodUnit = unit('a-good', good.branch, goodSha, fx.base);
    const head = await g(fx.repo, 'rev-parse', targetBranch);

    const failed = await integrateSequentially({ ...ctx, repoDir: fx.repo, targetBranch, units: [{ ...goodUnit, status: 'failed' }] });
    assert.equal(failed.rejections[0]?.code, 'CHILD_TASK_FAILED');

    const violation = await integrateSequentially({ ...ctx, repoDir: fx.repo, targetBranch, units: [goodUnit, unit('b-bad', bad.branch, badSha, fx.base)] });
    assert.equal(violation.ok, false);
    assert.deepEqual(violation.rejections.map((r) => `${r.code}:${r.unitId}`), ['SCOPE_VIOLATION:b-bad']);
    assert.equal(await g(fx.repo, 'rev-parse', targetBranch), head, 'a-good も統合されない');

    const invalid = await integrateSequentially({
      ...ctx,
      repoDir: fx.repo,
      targetBranch,
      units: [
        { ...goodUnit, unitId: 'x1', reviewedCommitSha: goodSha.slice(0, 12) },
        { ...goodUnit, unitId: 'x2', branch: '--upload-pack=evil' },
        { ...goodUnit, unitId: 'x3', branch: 'task/does-not-exist' },
        { ...goodUnit, unitId: 'x4', baseCommit: '--help' },
      ],
    });
    assert.deepEqual(
      invalid.rejections.map((r) => r.code),
      ['INVALID_REVIEWED_SHA', 'INVALID_REF', 'BRANCH_NOT_FOUND', 'INVALID_BASE_COMMIT'],
    );

    const dup = await integrateSequentially({ ...ctx, repoDir: fx.repo, targetBranch, units: [goodUnit, goodUnit] });
    assert.ok(dup.rejections.some((r) => r.code === 'DUPLICATE_UNIT'));
    assert.equal((await integrateSequentially({ ...ctx, repoDir: fx.repo, targetBranch, units: [] })).rejections[0]?.code, 'NO_UNITS');
  });

  it('R1-2: 統合先側の rename（app/index.ts → contracts/moved.ts）で子の編集が readOnlyPaths へ着地するマージ結果を SCOPE_VIOLATION で拒否し、統合先を無傷に保つ', async () => {
    const fx = await makeRepo();
    const child = await makeWorktree(fx, 'rename-target');
    write(child.dir, 'app/index.ts', `${body('app-index')}// child edit\n`);
    const sha = await commitAll(child.dir, 'child edits app/index.ts');

    // 統合先ブランチ側で app/index.ts を readOnlyPaths（contracts）へ移動し、main へ戻して非チェックアウトにする
    const targetBranch = 'integration/run-1';
    await g(fx.repo, 'checkout', '-q', '-b', targetBranch);
    await g(fx.repo, 'mv', 'app/index.ts', 'contracts/moved.ts');
    const head = await commitAll(fx.repo, 'integration moves index into contracts');
    const movedLf = (await g(fx.repo, 'show', `${targetBranch}:contracts/moved.ts`)).replace(/\r\n/g, '\n');
    await g(fx.repo, 'checkout', '-q', 'main');

    // 子の base..reviewed 差分だけを見れば app/index.ts の変更に過ぎず、スコープ内に見える
    const childOnly = await inspectWorktreeDiff({ ...ctx, repoDir: fx.repo, baseCommit: fx.base, reviewedCommitSha: sha, scope: SCOPE });
    assert.equal(childOnly.ok, true, JSON.stringify(childOnly.violations));

    const res = await integrateSequentially({ ...ctx, repoDir: fx.repo, targetBranch, units: [unit('a', child.branch, sha, fx.base)] });
    assert.equal(res.ok, false);
    assert.equal(res.rejections[0]?.code, 'SCOPE_VIOLATION');
    assert.ok(res.rejections[0]?.detail.includes('MODIFIED_READ_ONLY_PATH:contracts/moved.ts'), res.rejections[0]?.detail);
    assert.deepEqual(res.integrated, []);
    assert.equal(res.headAfter, head);
    assert.equal(await g(fx.repo, 'rev-parse', targetBranch), head, '統合先 ref は元のまま');
    assert.equal((await g(fx.repo, 'show', `${targetBranch}:contracts/moved.ts`)).replace(/\r\n/g, '\n'), movedLf, 'contracts/moved.ts は無傷');
    assert.equal(await g(fx.repo, 'status', '--porcelain'), '', '作業ツリー・インデックスはクリーン');
  });

  it('R2-1: diff.relative=true + サブディレクトリ repoDir でも、ディレクトリ外・readOnly の変更を inspectWorktreeDiff / integrateSequentially が検知して拒否する', async () => {
    const fx = await makeRepo();
    await g(fx.repo, 'config', 'diff.relative', 'true');
    const wt = await makeWorktree(fx, 'relative');
    write(wt.dir, 'other/outside.ts', body('outside'));
    write(wt.dir, 'contracts/api.ts', 'tampered contract\n');
    const sha = await commitAll(wt.dir, 'outside and contract');
    const sub = join(fx.repo, 'app');

    // 前提: 回帰の再現条件。サブディレクトリ実行 + diff.relative=true では素の git diff から範囲外の変更が消える
    const naive = await g(sub, 'diff', '--name-only', `${fx.base}..${sha}`, '--');
    assert.equal(naive, '', 'diff.relative により app/ 外の変更が見えなくなる（これが迂回経路）');

    const report = await inspectWorktreeDiff({ ...ctx, repoDir: sub, baseCommit: fx.base, reviewedCommitSha: sha, scope: SCOPE });
    assert.equal(report.error, null);
    assert.equal(report.ok, false);
    assert.deepEqual(
      report.violations.map((v) => `${v.code}:${v.path}`).sort(),
      ['MODIFIED_READ_ONLY_PATH:contracts/api.ts', 'OUTSIDE_ALLOWED_PATHS:contracts/api.ts', 'OUTSIDE_ALLOWED_PATHS:other/outside.ts'],
    );
    assert.ok(report.touchedPaths.includes('other/outside.ts'));
    assert.ok(!JSON.stringify(report).includes(root), '絶対パスを返さない');

    const targetBranch = await integrationBranch(fx);
    const head = await g(fx.repo, 'rev-parse', targetBranch);
    const res = await integrateSequentially({ ...ctx, repoDir: sub, targetBranch, units: [unit('a', wt.branch, sha, fx.base)] });
    assert.equal(res.ok, false);
    assert.equal(res.rejections[0]?.code, 'SCOPE_VIOLATION');
    assert.deepEqual(res.integrated, []);
    assert.equal(await g(fx.repo, 'rev-parse', targetBranch), head, 'コミットされない');
    assert.equal(await g(fx.repo, 'status', '--porcelain'), '');
    assert.ok(!JSON.stringify(res).includes(root), '絶対パスを返さない');
  });

  it('R2-1: サブディレクトリ repoDir でもスコープ内の変更は統合でき、マージ結果検査もルートで実行される', async () => {
    const fx = await makeRepo();
    await g(fx.repo, 'config', 'diff.relative', 'true');
    const wt = await makeWorktree(fx, 'relative-ok');
    write(wt.dir, 'app/ok.ts', body('ok'));
    const sha = await commitAll(wt.dir, 'ok');
    const targetBranch = await integrationBranch(fx);
    const res = await integrateSequentially({ ...ctx, repoDir: join(fx.repo, 'app'), targetBranch, units: [unit('a', wt.branch, sha, fx.base)] });
    assert.equal(res.ok, true, JSON.stringify(res.rejections));
    assert.deepEqual(res.integrated, ['a']);
    assert.equal(await branchHasPath(fx.repo, targetBranch, 'app/ok.ts'), true);
    assert.equal(await g(fx.repo, 'status', '--porcelain'), '');

    const cleaned = await cleanupWorktree({ ...ctx, repoDir: join(fx.repo, 'app'), worktreeDir: wt.dir });
    assert.equal(cleaned.removed, true, JSON.stringify(cleaned));
  });

  it('R2-2: 統合先がレビュー済み SHA を既に含む（Already up to date）場合は新たなコミットを作らず統合済みとし、merge-base 異常は GIT_COMMAND_FAILED で失敗する', async () => {
    const fx = await makeRepo();
    const wt = await makeWorktree(fx, 'already');
    write(wt.dir, 'app/already.ts', body('already'));
    const sha = await commitAll(wt.dir, 'already');
    const targetBranch = await integrationBranch(fx, 'integration/already', sha);

    const res = await integrateSequentially({ ...ctx, repoDir: fx.repo, targetBranch, units: [unit('a', wt.branch, sha, fx.base)] });
    assert.equal(res.ok, true, JSON.stringify(res.rejections));
    assert.deepEqual(res.integrated, ['a']);
    assert.equal(res.headAfter, sha, '新たなコミットは作らない');

    // merge-base --is-ancestor が 0/1 以外の異常終了コード（128）を返した場合は既統合扱いせず GIT_COMMAND_FAILED
    let mergeBaseCalls = 0;
    const flaky: ProcessRunner = {
      async run(command, args, options) {
        if (gitSubcommand(args) === 'merge-base' && args.includes('--is-ancestor')) {
          mergeBaseCalls += 1;
          // validateUnit の 2 回は通して、統合ループ内の既統合確認（3 回目）で 128 を返す
          if (mergeBaseCalls === 3) {
            return { exitCode: 128, signal: null, stdout: '', stderr: 'injected', timedOut: false, truncated: false, durationMs: 0 };
          }
        }
        return runner.run(command, args, options);
      },
    };
    const failed = await integrateSequentially({ runner: flaky, repoDir: fx.repo, targetBranch, units: [unit('a', wt.branch, sha, fx.base)] });
    assert.equal(failed.ok, false);
    assert.equal(failed.rejections[0]?.code, 'GIT_COMMAND_FAILED');
    assert.deepEqual(failed.integrated, []);
    assert.ok(!JSON.stringify(failed).includes(root));
  });

  it('R1-13: グローバル Git 設定の無い空の HOME でも integrateSequentially（内部の commit-tree）が成功する', async () => {
    const fx = await makeRepo();
    const a = await makeWorktree(fx, 'nohome');
    write(a.dir, 'app/nohome.ts', body('nohome'));
    const sha = await commitAll(a.dir, 'nohome');
    const targetBranch = await integrationBranch(fx);

    const emptyHome = join(fx.dir, 'empty home');
    mkdirSync(emptyHome, { recursive: true });
    const baseEnv: Record<string, string | undefined> = {
      PATH: process.env.PATH,
      SYSTEMROOT: process.env.SYSTEMROOT,
      HOME: emptyHome,
      USERPROFILE: emptyHome,
      XDG_CONFIG_HOME: join(emptyHome, '.config'),
      GIT_CONFIG_GLOBAL: join(emptyHome, 'no-such-gitconfig'),
      GIT_CONFIG_NOSYSTEM: '1',
    };
    const isolated = new SafeProcessRunner({ baseEnv, envAllowlist: Object.keys(baseEnv) });
    // 前提: この環境ではグローバル設定から identity が引けない（ローカル設定は makeRepo が書いたもの）
    const globalName = await isolated.run('git', ['config', '--global', '--get', 'user.name'], { cwd: emptyHome, timeoutMs: 30_000 });
    assert.notEqual(globalName.exitCode, 0);

    const res = await integrateSequentially({ runner: isolated, repoDir: fx.repo, targetBranch, units: [unit('a', a.branch, sha, fx.base)] });
    assert.equal(res.ok, true, JSON.stringify(res.rejections));
    assert.deepEqual(res.integrated, ['a']);
    assert.equal(await g(fx.repo, 'log', targetBranch, '-1', '--format=%an'), 'Mochiya Test');
    assert.equal(await g(fx.repo, 'status', '--porcelain'), '');
  });

  it('ベースの子孫でないコミットは BASE_NOT_ANCESTOR で拒否する', async () => {
    const fx = await makeRepo();
    const a = await makeWorktree(fx, 'anc');
    write(a.dir, 'app/x.ts', body('x'));
    const sha = await commitAll(a.dir, 'x');
    write(fx.repo, 'docs/more.md', body('more'));
    const newer = await commitAll(fx.repo, 'main moves on');
    const targetBranch = await integrationBranch(fx);
    const res = await integrateSequentially({ ...ctx, repoDir: fx.repo, targetBranch, units: [unit('a', a.branch, sha, newer)] });
    assert.equal(res.rejections[0]?.code, 'BASE_NOT_ANCESTOR');
  });

  it('R3-1: diff.ignoreSubmodules=all でも gitlink（160000）追加を inspectWorktreeDiff / integrateSequentially が検知・拒否する', async () => {
    const fx = await makeRepo();
    await g(fx.repo, 'config', 'diff.ignoreSubmodules', 'all');
    const wt = await makeWorktree(fx, 'gitlink');
    // readOnlyPaths（contracts）配下に gitlink（mode 160000）を追加する
    await g(wt.dir, 'update-index', '--add', '--cacheinfo', `160000,${fx.base},contracts/sub`);
    await g(wt.dir, 'commit', '-q', '-m', 'add gitlink under contracts');
    const sha = await g(wt.dir, 'rev-parse', 'HEAD');

    // 前提: 素の git diff は diff.ignoreSubmodules=all により空になり得る
    assert.equal(await g(fx.repo, 'diff', '--name-only', `${fx.base}..${sha}`, '--'), '');

    const report = await inspectWorktreeDiff({ ...ctx, repoDir: fx.repo, baseCommit: fx.base, reviewedCommitSha: sha, scope: SCOPE });
    assert.equal(report.ok, false);
    assert.ok(report.violations.some((v) => v.code === 'MODIFIED_READ_ONLY_PATH' && v.path === 'contracts/sub'), JSON.stringify(report.violations));

    const targetBranch = await integrationBranch(fx);
    const head = await g(fx.repo, 'rev-parse', targetBranch);
    const res = await integrateSequentially({ ...ctx, repoDir: fx.repo, targetBranch, units: [unit('a', wt.branch, sha, fx.base)] });
    assert.equal(res.ok, false);
    assert.equal(res.rejections[0]?.code, 'SCOPE_VIOLATION');
    assert.equal(await g(fx.repo, 'rev-parse', targetBranch), head);
    assert.equal(await g(fx.repo, 'ls-tree', targetBranch, 'contracts/sub'), '', 'gitlink は混入していない');
  });

  it('R4-1〜R9-3 根本解消: オブジェクトストア統合は利用者の作業ツリー編集・ステージ済み変更・ignore ファイル・ブランチ切替を一切変更・上書き・混入させない', async () => {
    const fx = await makeRepo();
    const wt = await makeWorktree(fx, 'pure-obj');
    write(wt.dir, 'app/index.ts', `${body('app-index')}// reviewed child edit\n`);
    write(wt.dir, 'app/new-a.ts', body('reviewed-new-a'));
    write(wt.dir, 'app/new-b.ts', body('reviewed-new-b'));
    const sha = await commitAll(wt.dir, 'child modifies index and adds a & b');
    const targetBranch = await integrationBranch(fx);
    const mainBefore = await g(fx.repo, 'rev-parse', 'main');

    // 利用者が main チェックアウト上で以下をすべて同時保持している状態を作る:
    // (1) 同じ追跡ファイル app/index.ts の未コミット編集 (R9-1)
    // (2) 許可範囲内 app/shared.ts のステージ済み編集 + 新規ファイル docs/user-new.md のステージ済み追加 (R5-1 / R6-1 / R6-2)
    // (3) .git/info/exclude で無視された app/new-a.ts と、.gitignore で無視された app/new-b.ts (R7-2 / R8-1 / R9-3)
    const userTrackedEdit = `${body('app-index')}// precious uncommitted tracked edit\n`;
    const userStagedEdit = `${body('app-shared')}// UNREVIEWED STAGED EDIT\n`;
    const userNewStaged = '// staged brand new user file\n';
    const userIgnoredA = '// precious ignored file via info/exclude\n';
    const userIgnoredB = '// precious ignored file via .gitignore\n';
    const excludeFile = join(fx.repo, '.git', 'info', 'exclude');
    writeFileSync(excludeFile, `${readFileSync(excludeFile, 'utf8')}\napp/new-a.ts\n`);
    write(fx.repo, '.gitignore', 'app/new-b.ts\n');
    write(fx.repo, 'app/index.ts', userTrackedEdit);
    write(fx.repo, 'app/shared.ts', userStagedEdit);
    write(fx.repo, 'docs/user-new.md', userNewStaged);
    write(fx.repo, 'app/new-a.ts', userIgnoredA);
    write(fx.repo, 'app/new-b.ts', userIgnoredB);
    await g(fx.repo, 'add', 'app/shared.ts', 'docs/user-new.md');
    const statusBefore = await g(fx.repo, 'status', '--porcelain=v1');

    const res = await integrateSequentially({ ...ctx, repoDir: fx.repo, targetBranch, units: [unit('a', wt.branch, sha, fx.base)] });
    assert.equal(res.ok, true, JSON.stringify(res.rejections));
    assert.deepEqual(res.integrated, ['a']);

    // 1. main・HEAD・index・作業ツリー・ignore ファイルは 1 バイトも変化していない
    assert.equal(await g(fx.repo, 'rev-parse', 'main'), mainBefore, 'main は不変');
    assert.equal(await g(fx.repo, 'symbolic-ref', '--short', 'HEAD'), 'main', 'HEAD は main のまま');
    assert.equal(await g(fx.repo, 'status', '--porcelain=v1'), statusBefore, 'index と作業ツリーの状態は完全一致');
    assert.equal(readFileSync(join(fx.repo, 'app/index.ts'), 'utf8').replace(/\r\n/g, '\n'), userTrackedEdit);
    assert.equal(readFileSync(join(fx.repo, 'app/shared.ts'), 'utf8').replace(/\r\n/g, '\n'), userStagedEdit);
    assert.equal(readFileSync(join(fx.repo, 'docs/user-new.md'), 'utf8').replace(/\r\n/g, '\n'), userNewStaged);
    assert.equal(readFileSync(join(fx.repo, 'app/new-a.ts'), 'utf8').replace(/\r\n/g, '\n'), userIgnoredA);
    assert.equal(readFileSync(join(fx.repo, 'app/new-b.ts'), 'utf8').replace(/\r\n/g, '\n'), userIgnoredB);

    // 2. 統合ブランチにはレビュー済み変更だけが正確に反映され、未レビューのステージ変更は一切混入しない
    const committedFiles = (await g(fx.repo, 'diff', '--name-only', `${fx.base}..${targetBranch}`)).split(/\r?\n/).filter(Boolean).sort();
    assert.deepEqual(committedFiles, ['app/index.ts', 'app/new-a.ts', 'app/new-b.ts']);
  });

  it('R9-4: ファイル削除（D）・通常改名（R）・大文字小文字のみの改名（case-only rename）をすべて正しく統合できる', async () => {
    const fx = await makeRepo();
    // 1. 通常削除（D）と通常改名（R）
    const wt1 = await makeWorktree(fx, 'del-ren');
    await g(wt1.dir, 'rm', '-q', 'app/shared.ts');
    await g(wt1.dir, 'mv', 'app/index.ts', 'app/renamed-index.ts');
    const sha1 = await commitAll(wt1.dir, 'delete shared and rename index');
    const targetBranch = await integrationBranch(fx);

    const res1 = await integrateSequentially({ ...ctx, repoDir: fx.repo, targetBranch, units: [unit('u1', wt1.branch, sha1, fx.base)] });
    assert.equal(res1.ok, true, JSON.stringify(res1.rejections));
    assert.equal(await branchHasPath(fx.repo, targetBranch, 'app/shared.ts'), false, '削除ファイルが統合ツリーから消えている');
    assert.equal(await branchHasPath(fx.repo, targetBranch, 'app/index.ts'), false, '改名元が統合ツリーから消えている');
    assert.equal(await branchHasPath(fx.repo, targetBranch, 'app/renamed-index.ts'), true, '改名先が統合ツリーに存在する');

    // 2. 大文字小文字のみの改名（case-only rename: app/renamed-index.ts -> app/Renamed-Index.ts）
    const base2 = res1.headAfter!;
    const wt2Dir = join(fx.dir, 'wt case-ren');
    const created2 = await createIsolatedWorktree({ ...ctx, repoDir: fx.repo, worktreeDir: wt2Dir, branch: 'task/case-ren', baseCommit: base2 });
    assert.equal(created2.ok, true, JSON.stringify(created2));
    // macOS / Windows の大文字小文字非区別 FS でも確実に case-only rename できるよう -f を付けて git mv する
    await g(wt2Dir, 'mv', '-f', 'app/renamed-index.ts', 'app/Renamed-Index.ts');
    const sha2 = await commitAll(wt2Dir, 'case-only rename');

    const res2 = await integrateSequentially({ ...ctx, repoDir: fx.repo, targetBranch, units: [unit('u2', 'task/case-ren', sha2, base2)] });
    assert.equal(res2.ok, true, JSON.stringify(res2.rejections));
    assert.equal(await branchHasPath(fx.repo, targetBranch, 'app/renamed-index.ts'), false, '旧大文字小文字パスが残らない');
    assert.equal(await branchHasPath(fx.repo, targetBranch, 'app/Renamed-Index.ts'), true, '新大文字小文字パスが統合ツリーに存在する');
  });

  it('R7-1 / R8-2 / R8-3 / R10-1 / R11-1 / R11-2: 排他リースで統合中の並行 git switch を遮断して index 不整合を防ぎ、更新後検証異常時は自動巻き戻しせず要手動確認を報告する', async () => {
    // 経路 1: 排他リース取得直前（worktree add --no-checkout 直前）に git switch <targetBranch>
    // → Git がリース取得を拒否し TARGET_BRANCH_CHECKED_OUT、0 更新・index クリーン
    const fx1 = await makeRepo();
    const wt1 = await makeWorktree(fx1, 'r111-pre-lease');
    write(wt1.dir, 'app/new-pre.ts', body('new-pre'));
    const sha1 = await commitAll(wt1.dir, 'add pre');
    const targetBranch1 = await integrationBranch(fx1);
    const tipBefore1 = await g(fx1.repo, 'rev-parse', targetBranch1);
    let switched1 = false;
    const preLeaseRunner: ProcessRunner = {
      async run(command, args, opts) {
        if (!switched1 && gitSubcommand(args) === 'worktree' && args.includes('add') && args.includes('--no-checkout')) {
          switched1 = true;
          await g(fx1.repo, 'switch', '-q', targetBranch1);
        }
        return runner.run(command, args, opts);
      },
    };
    const res1 = await integrateSequentially({ runner: preLeaseRunner, repoDir: fx1.repo, targetBranch: targetBranch1, units: [unit('a', wt1.branch, sha1, fx1.base)] });
    assert.equal(switched1, true);
    assert.equal(res1.ok, false);
    assert.deepEqual(res1.rejections.map((r) => r.code), ['TARGET_BRANCH_CHECKED_OUT']);
    assert.equal(await g(fx1.repo, 'rev-parse', targetBranch1), tipBefore1);
    assert.equal(await g(fx1.repo, 'rev-parse', 'HEAD'), tipBefore1);
    assert.equal(await g(fx1.repo, 'status', '--porcelain'), '');

    // 経路 2 (R11-1 核心): 排他リース保持中（update-ref 直前および更新直後）に並行 `git switch <targetBranch>` を試行
    // → 排他リース worktree により Git 自身が switch を即座に拒否し、index 汚染ゼロのまま統合が完了・リース解放される
    const fx2 = await makeRepo();
    const wt2 = await makeWorktree(fx2, 'r111-during-lease');
    await g(wt2.dir, 'rm', '-q', 'app/shared.ts');
    await g(wt2.dir, 'mv', 'app/index.ts', 'app/renamed.ts');
    write(wt2.dir, 'app/new-r111.ts', body('new-r111'));
    const sha2 = await commitAll(wt2.dir, 'delete rename and add');
    const targetBranch2 = await integrationBranch(fx2);
    let switchBeforeUpdateExit: number | null = null;
    let switchAfterUpdateExit: number | null = null;
    const raceDuringLeaseRunner: ProcessRunner = {
      async run(command, args, opts) {
        if (switchBeforeUpdateExit === null && gitSubcommand(args) === 'update-ref') {
          const sw = await runner.run('git', ['switch', '-q', targetBranch2], { cwd: fx2.repo, timeoutMs: 10_000 });
          switchBeforeUpdateExit = sw.exitCode;
        }
        const out = await runner.run(command, args, opts);
        if (switchAfterUpdateExit === null && gitSubcommand(args) === 'update-ref' && out.exitCode === 0) {
          const sw = await runner.run('git', ['switch', '-q', targetBranch2], { cwd: fx2.repo, timeoutMs: 10_000 });
          switchAfterUpdateExit = sw.exitCode;
        }
        return out;
      },
    };
    const res2 = await integrateSequentially({ runner: raceDuringLeaseRunner, repoDir: fx2.repo, targetBranch: targetBranch2, units: [unit('a', wt2.branch, sha2, fx2.base)] });
    assert.notEqual(switchBeforeUpdateExit, 0, 'update-ref 直前の並行 git switch は排他リースで拒否される');
    assert.notEqual(switchAfterUpdateExit, 0, 'update-ref 直後の並行 git switch も排他リースで拒否される');
    assert.equal(res2.ok, true, JSON.stringify(res2.rejections));
    assert.equal(await g(fx2.repo, 'symbolic-ref', '--short', 'HEAD'), 'main', '利用者の HEAD は main のまま');
    assert.equal(await g(fx2.repo, 'status', '--porcelain'), '', '利用者の index・作業ツリーは無傷');
    assert.equal(await g(fx2.repo, 'diff', '--cached', '--name-status'), '', 'staged deletion 等の index 汚染なし');
    // 統合完了後は排他リースが解放されており、利用者が普通に targetBranch へ switch できる
    await g(fx2.repo, 'switch', '-q', targetBranch2);
    assert.equal(await g(fx2.repo, 'rev-parse', 'HEAD'), res2.headAfter);
    assert.equal(await g(fx2.repo, 'status', '--porcelain'), '');

    // 経路 3 (R11-2 核心): update-ref 成功後の rev-parse 検証が失敗した場合、
    // 競合を招く逆方向 update-ref ロールバックを一切実行せず、要手動確認と MERGE_ABORT_FAILED を明示報告する
    const fx3 = await makeRepo();
    const wt3 = await makeWorktree(fx3, 'r112-no-autorollback');
    write(wt3.dir, 'app/new-r112.ts', body('new-r112'));
    const sha3 = await commitAll(wt3.dir, 'add r112');
    const targetBranch3 = await integrationBranch(fx3);
    let updateRefCalls = 0;
    let verifyFailedOnce = false;
    const noRollbackRunner: ProcessRunner = {
      async run(command, args, opts) {
        if (updateRefCalls === 1 && !verifyFailedOnce && gitSubcommand(args) === 'rev-parse' && args.includes(`refs/heads/${targetBranch3}^{commit}`)) {
          verifyFailedOnce = true;
          return { exitCode: 128, signal: null, stdout: '', stderr: 'injected verify failure', timedOut: false, truncated: false, durationMs: 0 };
        }
        const out = await runner.run(command, args, opts);
        if (gitSubcommand(args) === 'update-ref') updateRefCalls += 1;
        return out;
      },
    };
    const res3 = await integrateSequentially({ runner: noRollbackRunner, repoDir: fx3.repo, targetBranch: targetBranch3, units: [unit('a', wt3.branch, sha3, fx3.base)] });
    assert.equal(verifyFailedOnce, true);
    assert.equal(updateRefCalls, 1, '逆方向 update-ref による自動巻き戻しは一切実行しない');
    assert.equal(res3.ok, false);
    assert.deepEqual(res3.rejections.map((r) => r.code), ['GIT_COMMAND_FAILED', 'MERGE_ABORT_FAILED']);
    assert.match(res3.rejections[0]?.detail ?? '', /manual verification required/);
    assert.doesNotMatch(res3.rejections[0]?.detail ?? '', /rolled back cleanly/);
    assert.equal(res3.headAfter, await g(fx3.repo, 'rev-parse', targetBranch3), 'headAfter は実 ref SHA と一致');
  });

  it('R10-2: git replace による置換参照が存在しても --no-replace-objects で元のレビュー済み SHA 実体を検査・統合する', async () => {
    const fx = await makeRepo();
    const wtA = await makeWorktree(fx, 'replace-a');
    write(wtA.dir, 'app/reviewed.ts', '// reviewed content\n');
    const shaA = await commitAll(wtA.dir, 'reviewed commit A');

    // 同じ親（fx.base）から未レビュー内容＋readOnly 改ざんを含むコミット B を作り、git replace A B を設定する
    const wtB = await makeWorktree(fx, 'replace-b');
    write(wtB.dir, 'app/reviewed.ts', '// UNREVIEWED TAMPERED CONTENT\n');
    const shaB = await commitAll(wtB.dir, 'unreviewed commit B');
    await g(fx.repo, 'replace', shaA, shaB);

    // 前提: --no-replace-objects 無しの素の git show は置換先 B の内容を返す（これが迂回経路）
    assert.equal((await g(fx.repo, 'show', `${shaA}:app/reviewed.ts`)).replace(/\r\n/g, '\n'), '// UNREVIEWED TAMPERED CONTENT');
    assert.equal((await g(fx.repo, '--no-replace-objects', 'show', `${shaA}:app/reviewed.ts`)).replace(/\r\n/g, '\n'), '// reviewed content');

    const targetBranch = await integrationBranch(fx);
    const res = await integrateSequentially({ ...ctx, repoDir: fx.repo, targetBranch, units: [unit('a', wtA.branch, shaA, fx.base)] });
    assert.equal(res.ok, true, JSON.stringify(res.rejections));
    assert.equal(
      (await g(fx.repo, '--no-replace-objects', 'show', `${targetBranch}:app/reviewed.ts`)).replace(/\r\n/g, '\n'),
      '// reviewed content',
      '統合結果は必ず元のレビュー済みコミット A の内容になる（置換先 B は混入しない）',
    );

    // 逆に、A 自身が readOnlyPaths を改ざんしており、無害な B へ git replace して隠蔽しようとしても、実体 A の違反を検出して拒否する
    const wtEvil = await makeWorktree(fx, 'replace-evil');
    write(wtEvil.dir, 'contracts/api.ts', '// tampered readOnly\n');
    const shaEvil = await commitAll(wtEvil.dir, 'evil commit');
    await g(fx.repo, 'replace', shaEvil, shaA);
    const report = await inspectWorktreeDiff({ ...ctx, repoDir: fx.repo, baseCommit: fx.base, reviewedCommitSha: shaEvil, scope: SCOPE });
    assert.equal(report.ok, false);
    assert.ok(report.violations.some((v) => v.code === 'MODIFIED_READ_ONLY_PATH' && v.path === 'contracts/api.ts'));
  });

  it('R7-3: branch.<integration>.mergeOptions=--squash が設定されていても squash にならず、2 親の --no-ff コミットへ正確に更新される', async () => {
    const fx = await makeRepo();
    const wt = await makeWorktree(fx, 'r73-squash');
    write(wt.dir, 'app/new-r73.ts', body('new-r73'));
    const sha = await commitAll(wt.dir, 'add app/new-r73.ts');
    const targetBranch = await integrationBranch(fx);
    const headBefore = await g(fx.repo, 'rev-parse', targetBranch);
    await g(fx.repo, 'config', 'branch.integration/run-1.mergeOptions', '--squash');

    const res = await integrateSequentially({ ...ctx, repoDir: fx.repo, targetBranch, units: [unit('a', wt.branch, sha, fx.base)] });
    assert.equal(res.ok, true, JSON.stringify(res.rejections));
    assert.deepEqual(res.integrated, ['a']);
    assert.notEqual(res.headAfter, headBefore);
    assert.equal(await g(fx.repo, 'rev-parse', `refs/heads/${targetBranch}`), res.headAfter);
    const parents = (await g(fx.repo, 'log', targetBranch, '-1', '--format=%P')).split(' ');
    assert.deepEqual(parents, [headBefore, sha], '2 親の --no-ff マージコミット');
    assert.equal(await g(fx.repo, 'status', '--porcelain'), '', 'ベース作業ツリーにステージ残留なし');
  });

  it('マージ衝突時はベース作業ツリーを一切汚さず MERGE_CONFLICT を返す', async () => {
    const fx = await makeRepo();
    const a = await makeWorktree(fx, 'dup-file');
    const b = await makeWorktree(fx, 'dup-dir');
    write(a.dir, 'app/dup', body('file'));
    write(b.dir, 'app/dup/inner.txt', body('dir'));
    const shaA = await commitAll(a.dir, 'file');
    const shaB = await commitAll(b.dir, 'dir');
    const targetBranch = await integrationBranch(fx);
    const res = await integrateSequentially({
      ...ctx,
      repoDir: fx.repo,
      targetBranch,
      units: [unit('a', a.branch, shaA, fx.base), unit('b', b.branch, shaB, fx.base)],
    });
    assert.equal(res.ok, false);
    assert.equal(res.rejections[0]?.code, 'MERGE_CONFLICT');
    assert.equal(res.rejections[0]?.unitId, 'b');
    assert.deepEqual(res.integrated, ['a']);
    assert.equal(await g(fx.repo, 'status', '--porcelain'), '', 'ベースはクリーン');
    assert.equal(existsSync(join(fx.repo, '.git', 'MERGE_HEAD')), false);
    assert.ok(!JSON.stringify(res).includes(root));
  });

  it('baseCommit が統合先 HEAD の祖先でない（別系統ブランチの commit）ときは BASE_NOT_ANCESTOR で拒否する', async () => {
    const fx = await makeRepo();
    const targetBranch = await integrationBranch(fx);
    const integrationHead = await g(fx.repo, 'rev-parse', targetBranch);
    // main から分岐した別系統コミットを baseCommit に指定する（統合ブランチ HEAD の祖先ではない）
    const orphan = await makeWorktree(fx, 'orphan-base');
    write(orphan.dir, 'app/unrelated.ts', body('unrelated'));
    const unrelatedBase = await commitAll(orphan.dir, 'unrelated base');
    write(orphan.dir, 'app/child.ts', body('child'));
    const childSha = await commitAll(orphan.dir, 'child change');

    const res = await integrateSequentially({
      ...ctx,
      repoDir: fx.repo,
      targetBranch,
      units: [unit('orphan', orphan.branch, childSha, unrelatedBase, { scope: { allowedPaths: ['app/child.ts'], readOnlyPaths: [], excludedPaths: [] } })],
    });
    assert.equal(res.ok, false);
    assert.equal(res.rejections[0]?.code, 'BASE_NOT_ANCESTOR');
    assert.deepEqual(res.integrated, []);
    assert.equal(await g(fx.repo, 'rev-parse', targetBranch), integrationHead);
  });
});

// ---------------------------------------------------------------------------
// RG-HIGH-7: worktree の片付け
// ---------------------------------------------------------------------------

describe('cleanupWorktree', () => {
  it('ベクタ5: dirty な worktree（変更・未追跡）は削除せず保全し、クリーンになれば除去する', async () => {
    const fx = await makeRepo();
    const w = await makeWorktree(fx, 'dirty');
    write(w.dir, 'app/index.ts', 'modified but uncommitted\n');
    write(w.dir, 'notes/untracked.txt', 'precious');

    const kept = await cleanupWorktree({ ...ctx, repoDir: fx.repo, worktreeDir: w.dir });
    assert.equal(kept.removed, false);
    assert.equal(kept.preservedDirty, true);
    assert.equal(kept.dirtyCount, 2);
    assert.equal(readFileSync(join(w.dir, 'notes/untracked.txt'), 'utf8'), 'precious');
    assert.equal(readFileSync(join(w.dir, 'app/index.ts'), 'utf8'), 'modified but uncommitted\n');
    assert.ok(!JSON.stringify(kept).includes(root));

    await g(w.dir, 'checkout', '-q', '--', 'app/index.ts');
    rmSync(join(w.dir, 'notes'), { recursive: true });
    const removed = await cleanupWorktree({ ...ctx, repoDir: fx.repo, worktreeDir: w.dir });
    assert.equal(removed.removed, true);
    assert.equal(removed.preservedDirty, false);
    assert.equal(existsSync(w.dir), false);
  });

  it('R10-3: .gitignore と .git/info/exclude による ignore ファイルが存在する連結 worktree も削除せず保全し、除去後に片付けられる', async () => {
    for (const kind of ['gitignore', 'info-exclude'] as const) {
      const fx = await makeRepo();
      if (kind === 'gitignore') {
        write(fx.repo, '.gitignore', 'ignored.local\nbuild-cache/\n*.secret.tmp\n');
        fx.base = await commitAll(fx.repo, 'add gitignore');
      } else {
        const excludeFile = join(fx.repo, '.git', 'info', 'exclude');
        writeFileSync(excludeFile, `${readFileSync(excludeFile, 'utf8')}\nignored.local\nbuild-cache/\n*.secret.tmp\n`);
      }

      const w = await makeWorktree(fx, `ignored-${kind}`);
      write(w.dir, 'ignored.local', 'precious-ignored');
      write(w.dir, 'build-cache/out.bin', 'cached-artifact');
      write(w.dir, 'app/nested.secret.tmp', 'nested-ignored');

      const kept = await cleanupWorktree({ ...ctx, repoDir: fx.repo, worktreeDir: w.dir });
      assert.equal(kept.removed, false, kind);
      assert.equal(kept.preservedDirty, true, kind);
      assert.ok(kept.dirtyCount >= 3, `${kind}: dirtyCount=${kept.dirtyCount}`);
      assert.equal(readFileSync(join(w.dir, 'ignored.local'), 'utf8'), 'precious-ignored', kind);
      assert.equal(readFileSync(join(w.dir, 'build-cache/out.bin'), 'utf8'), 'cached-artifact', kind);
      assert.equal(readFileSync(join(w.dir, 'app/nested.secret.tmp'), 'utf8'), 'nested-ignored', kind);

      rmSync(join(w.dir, 'ignored.local'));
      rmSync(join(w.dir, 'build-cache'), { recursive: true });
      rmSync(join(w.dir, 'app/nested.secret.tmp'));
      const removed = await cleanupWorktree({ ...ctx, repoDir: fx.repo, worktreeDir: w.dir });
      assert.equal(removed.removed, true, `${kind}: ${JSON.stringify(removed)}`);
      assert.equal(removed.preservedDirty, false, kind);
      assert.equal(existsSync(w.dir), false, kind);
    }
  });

  it('R11-3: --assume-unchanged と --skip-worktree の index 省略フラグが設定された worktree は削除せず保全する', async () => {
    for (const flag of ['--assume-unchanged', '--skip-worktree'] as const) {
      const clearFlag = flag === '--assume-unchanged' ? '--no-assume-unchanged' : '--no-skip-worktree';
      const fx = await makeRepo();
      const w = await makeWorktree(fx, `flag-${flag.slice(2)}`);
      await g(w.dir, 'update-index', flag, 'app/index.ts');
      const precious = '// precious edit hidden behind index flag\n';
      write(w.dir, 'app/index.ts', precious);
      // 前提: 通常の git status は空になる（これが迂回経路）
      assert.equal(await g(w.dir, 'status', '--porcelain=v1'), '', flag);

      const kept = await cleanupWorktree({ ...ctx, repoDir: fx.repo, worktreeDir: w.dir });
      assert.equal(kept.removed, false, flag);
      assert.equal(kept.preservedDirty, true, flag);
      assert.ok(kept.dirtyCount >= 1, flag);
      assert.equal(readFileSync(join(w.dir, 'app/index.ts'), 'utf8').replace(/\r\n/g, '\n'), precious, `${flag}: 変更済みファイルが保全されている`);

      await g(w.dir, 'update-index', clearFlag, 'app/index.ts');
      await g(w.dir, 'checkout', '-q', '--', 'app/index.ts');
      const removed = await cleanupWorktree({ ...ctx, repoDir: fx.repo, worktreeDir: w.dir });
      assert.equal(removed.removed, true, `${flag}: ${JSON.stringify(removed)}`);
      assert.equal(existsSync(w.dir), false, flag);
    }
  });

  it('R11-4: 書込み主体稼働中（writerActive）および初回 status 後・退避直前に作成された ignore ファイルを削除せず元パスへ保全する', async () => {
    const fx = await makeRepo();
    write(fx.repo, '.gitignore', '*.local\n');
    fx.base = await commitAll(fx.repo, 'ignore *.local');
    const w = await makeWorktree(fx, 'race-ignored');

    // 1. writerActive=true ならクリーンでも即座に保全
    const active = await cleanupWorktree({ ...ctx, repoDir: fx.repo, worktreeDir: w.dir, writerActive: true });
    assert.equal(active.removed, false);
    assert.equal(active.preservedDirty, true);
    assert.equal(existsSync(w.dir), true);

    // 2. 初回 status 通過後・worktree move 直前に x.local が作成されても、退避先再検査で検知して元パスへ復元・保全する
    let injected = false;
    const raceRunner: ProcessRunner = {
      async run(command, args, opts) {
        if (!injected && gitSubcommand(args) === 'worktree' && args.includes('move')) {
          injected = true;
          write(w.dir, 'x.local', 'precious-race-file');
        }
        return runner.run(command, args, opts);
      },
    };
    const kept = await cleanupWorktree({ runner: raceRunner, repoDir: fx.repo, worktreeDir: w.dir });
    assert.equal(injected, true);
    assert.equal(kept.removed, false);
    assert.equal(kept.preservedDirty, true);
    assert.ok(kept.dirtyCount >= 1);
    assert.equal(readFileSync(join(w.dir, 'x.local'), 'utf8'), 'precious-race-file', '検査後に作成された ignore ファイルが元パスに保全されている');

    // 3. x.local を消せば安全に片付けられる
    rmSync(join(w.dir, 'x.local'));
    const removed = await cleanupWorktree({ ...ctx, repoDir: fx.repo, worktreeDir: w.dir });
    assert.equal(removed.removed, true, JSON.stringify(removed));
    assert.equal(existsSync(w.dir), false);
  });

  it('ベースリポジトリ・未登録パス・相対パスは対象にしない', async () => {
    const fx = await makeRepo();
    const stray = join(fx.dir, 'stray dir');
    mkdirSync(stray);
    assert.equal((await cleanupWorktree({ ...ctx, repoDir: fx.repo, worktreeDir: fx.repo })).code, 'NOT_A_WORKTREE');
    assert.equal((await cleanupWorktree({ ...ctx, repoDir: fx.repo, worktreeDir: stray })).code, 'NOT_A_WORKTREE');
    assert.equal((await cleanupWorktree({ ...ctx, repoDir: fx.repo, worktreeDir: 'rel/path' })).code, 'INVALID_PATH');
    assert.ok(existsSync(fx.repo) && existsSync(stray));
  });
});

// ---------------------------------------------------------------------------
// 品質ゲート
// ---------------------------------------------------------------------------

const IMPL: ModelIdentity = { modelId: 'impl-model', modelFamilyKey: 'family-x', threadId: 'thread-impl' };
const DESIGNER: ModelIdentity = { modelId: 'design-model', modelFamilyKey: 'family-d', threadId: 'thread-design' };
const INDEPENDENT = { reviewer: { modelId: 'review-model', modelFamilyKey: 'family-r', threadId: 'thread-review' }, completed: true } as const;

const pass = (name: string, category: QualityCheckResult['category']): QualityCheckResult => ({ name, category, result: 'pass' });
const LOW_CHECKS = [pass('git diff', 'diff'), pass('tsc', 'typecheck')];
const NORMAL_CHECKS = [...LOW_CHECKS, pass('unit', 'unit')];
const HIGH_CHECKS = [...NORMAL_CHECKS, pass('integration', 'integration')];

function gate(over: Partial<QualityGateInput> & Pick<QualityGateInput, 'risk' | 'checks'>) {
  return evaluateQualityGate({ implementerModels: [IMPL], ...over });
}

function approval(gate: ApprovalRecord['gate'], status: ApprovalRecord['status'], at = NOW): ApprovalRecord {
  return { approvalId: `${gate}-${status}-${at}`, runId: 'run-1', gate, status, requestedAt: NOW, decidedAt: status === 'pending' ? null : at, note: null };
}

describe('evaluateQualityGate', () => {
  it('low: diff と typecheck/lint が揃えば合格。欠落は不合格', () => {
    assert.equal(gate({ risk: 'low', checks: LOW_CHECKS }).passed, true);
    assert.equal(gate({ risk: 'low', checks: [pass('git diff', 'diff'), pass('eslint', 'lint')] }).passed, true);
    const missing = gate({ risk: 'low', checks: [pass('git diff', 'diff')] });
    assert.equal(missing.passed, false);
    assert.deepEqual(missing.missingCategories, ['typecheck|lint']);
    assert.equal(gate({ risk: 'low', checks: [] }).passed, false);
  });

  it('not-run を PASS 扱いにしない（必須はもちろん、カテゴリを満たす pass が無い場合も）', () => {
    const r = gate({ risk: 'normal', checks: [...LOW_CHECKS, { name: 'unit', category: 'unit', result: 'not-run' }] });
    assert.equal(r.passed, false);
    assert.deepEqual(r.notRun, ['unit']);
    assert.ok(r.failures.some((f) => f.code === 'CHECK_NOT_RUN'));
    assert.ok(r.failures.some((f) => f.code === 'MISSING_REQUIRED_CATEGORY'));
    // 他のチェックが pass でも、必須の not-run が 1 つあれば不合格
    const extra = gate({ risk: 'low', checks: [...LOW_CHECKS, { name: 'lint', category: 'lint', result: 'not-run' }] });
    assert.equal(extra.passed, false);
    // 必須でないものは助言として報告するだけ
    const optional = gate({ risk: 'low', checks: [...LOW_CHECKS, { name: 'lint', category: 'lint', result: 'not-run', required: false }] });
    assert.equal(optional.passed, true);
    assert.deepEqual(optional.advisory, ['lint:not-run']);
  });

  it('基準コミットの既存失敗を新規失敗と切り分けて報告する（新規失敗は不合格）', () => {
    const base = [...NORMAL_CHECKS, { name: 'legacy-suite', category: 'unit' as const, result: 'fail' as const }];
    const onlyBaseline = gate({ risk: 'normal', checks: base, baselineFailures: ['legacy-suite'] });
    assert.equal(onlyBaseline.passed, true);
    assert.deepEqual(onlyBaseline.baselineFailures, ['legacy-suite']);
    assert.deepEqual(onlyBaseline.requiredBaselineFailures, ['legacy-suite'], '必須チェックの既存失敗を隠さない');
    assert.deepEqual(onlyBaseline.newFailures, []);

    const regression = gate({
      risk: 'normal',
      checks: [...base, { name: 'new-suite', category: 'unit', result: 'fail' }],
      baselineFailures: ['legacy-suite'],
    });
    assert.equal(regression.passed, false);
    assert.deepEqual(regression.newFailures, ['new-suite']);
    assert.deepEqual(regression.baselineFailures, ['legacy-suite']);

    // 既存失敗の check が未実行のときは既存失敗として免責しない
    const baselineNotRun = gate({
      risk: 'low',
      checks: [...LOW_CHECKS, { name: 'legacy-suite', category: 'other', result: 'not-run' }],
      baselineFailures: ['legacy-suite'],
    });
    assert.equal(baselineNotRun.passed, false);
  });

  it('normal は関連テスト（unit）を要求し、high は統合テストと独立レビューを要求する', () => {
    assert.equal(gate({ risk: 'normal', checks: LOW_CHECKS }).passed, false);
    assert.equal(gate({ risk: 'normal', checks: NORMAL_CHECKS }).passed, true);

    assert.equal(gate({ risk: 'high', checks: NORMAL_CHECKS, review: INDEPENDENT }).passed, false);
    const unreviewed = gate({ risk: 'high', checks: HIGH_CHECKS });
    assert.equal(unreviewed.passed, false);
    assert.equal(unreviewed.reviewIndependence, 'unreviewed');
    assert.ok(unreviewed.failures.some((f) => f.code === 'REVIEW_REQUIRED'));
    const ok = gate({ risk: 'high', checks: HIGH_CHECKS, review: INDEPENDENT, approvals: [approval('G-RESULT', 'approved')] });
    assert.equal(ok.passed, true);
    assert.equal(ok.reviewIndependence, 'independent');
    const incomplete = gate({ risk: 'high', checks: HIGH_CHECKS, review: { ...INDEPENDENT, completed: false } });
    assert.equal(incomplete.reviewIndependence, 'unreviewed');
    assert.equal(incomplete.passed, false);
  });

  it('同一 modelId・同一 modelFamilyKey・同一スレッドのレビュアーは非独立で拒否する（designer も関与者）', () => {
    const sameModel = gate({ risk: 'high', checks: HIGH_CHECKS, review: { reviewer: { modelId: 'IMPL-model' }, completed: true } });
    assert.equal(sameModel.reviewIndependence, 'non-independent');
    assert.equal(sameModel.passed, false);
    assert.ok(sameModel.failures.some((f) => f.code === 'REVIEW_NOT_INDEPENDENT'));

    const sameFamily = gate({ risk: 'critical', checks: HIGH_CHECKS, review: { reviewer: { modelId: 'other', modelFamilyKey: 'family-x' }, completed: true }, approvals: [approval('G-RESULT', 'approved')] });
    assert.equal(sameFamily.reviewIndependence, 'non-independent');
    assert.equal(sameFamily.passed, false);

    const sameThread = gate({ risk: 'high', checks: HIGH_CHECKS, review: { reviewer: { modelId: 'other', threadId: 'thread-impl' }, completed: true } });
    assert.equal(sameThread.reviewIndependence, 'non-independent');

    const designerOverlap = gate({
      risk: 'high',
      checks: HIGH_CHECKS,
      designerModels: [DESIGNER],
      review: { reviewer: { modelId: 'design-model' }, completed: true },
    });
    assert.equal(designerOverlap.reviewIndependence, 'non-independent');

    // modelFamilyKey が片側だけなら比較しない。関与者が不明（空）のときは独立と認めない
    assert.equal(assessReviewIndependence([{ modelId: 'a' }], [], { reviewer: { modelId: 'b', modelFamilyKey: 'k' }, completed: true }), 'independent');
    assert.equal(assessReviewIndependence([], [], INDEPENDENT), 'non-independent');
    assert.equal(assessReviewIndependence([IMPL], [], null), 'unreviewed');
  });

  it('レビューに未解決の重大指摘があれば不合格', () => {
    const r = gate({ risk: 'high', checks: HIGH_CHECKS, review: { ...INDEPENDENT, blockingFindings: 1 } });
    assert.equal(r.passed, false);
    assert.ok(r.failures.some((f) => f.code === 'REVIEW_BLOCKING_FINDINGS'));
  });

  it('critical は必須承認ゲート（既定 G-PLAN + G-RESULT）の approved を要求する。最新の判断が優先される', () => {
    const base = { risk: 'critical' as const, checks: HIGH_CHECKS, review: INDEPENDENT };
    const both = [approval('G-PLAN', 'approved'), approval('G-RESULT', 'approved')];
    const none = gate(base);
    assert.equal(none.passed, false);
    assert.deepEqual(none.approvals, { required: ['G-PLAN', 'G-RESULT'], missing: ['G-PLAN', 'G-RESULT'] });
    assert.ok(none.failures.some((f) => f.code === 'APPROVAL_MISSING'));

    assert.equal(gate({ ...base, approvals: [approval('G-PLAN', 'approved'), approval('G-RESULT', 'pending')] }).passed, false);
    assert.equal(gate({ ...base, approvals: [approval('G-PLAN', 'approved')] }).passed, false);
    const rejected = gate({ ...base, approvals: [approval('G-PLAN', 'approved'), approval('G-RESULT', 'rejected')] });
    assert.ok(rejected.failures.some((f) => f.code === 'APPROVAL_REJECTED'));
    assert.equal(gate({ ...base, approvals: both }).passed, true);
    // 却下の後に承認が出ていれば最新（承認）を採用する
    assert.equal(
      gate({ ...base, approvals: [approval('G-PLAN', 'approved'), approval('G-RESULT', 'rejected', '2026-12-18T00:00:00.000Z'), approval('G-RESULT', 'approved', '2026-12-18T01:00:00.000Z')] }).passed,
      true,
    );
    // 追加の必須ゲート
    const two = gate({ ...base, requiredApprovalGates: ['G-RESULT', 'G-OPERATE'], approvals: both });
    assert.deepEqual(two.approvals.missing, ['G-OPERATE']);
    assert.equal(two.passed, false);

    // critical では requiredApprovalGates: [] を渡しても G-PLAN / G-RESULT は緩和されない
    const emptyGates = gate({ ...base, requiredApprovalGates: [] });
    assert.equal(emptyGates.passed, false);
    assert.deepEqual(emptyGates.approvals, { required: ['G-PLAN', 'G-RESULT'], missing: ['G-PLAN', 'G-RESULT'] });

    // 古い approved より新しい pending（再承認要求）が優先され、タイムゾーン付き ISO でも時刻順比較する
    const reRequested = gate({
      ...base,
      approvals: [
        approval('G-PLAN', 'approved'),
        { approvalId: 'g-old', runId: 'run-1', gate: 'G-RESULT', status: 'approved', requestedAt: '2026-12-18T09:00:00+09:00', decidedAt: '2026-12-18T09:05:00+09:00', note: null },
        { approvalId: 'g-new', runId: 'run-1', gate: 'G-RESULT', status: 'pending', requestedAt: '2026-12-18T00:10:00.000Z', decidedAt: null, note: null },
      ],
    });
    assert.equal(reRequested.passed, false);
    assert.deepEqual(reRequested.approvals.missing, ['G-RESULT']);
    assert.ok(reRequested.failures.some((f) => f.code === 'APPROVAL_MISSING'));
  });

  it('R1-5: high は G-RESULT、critical は G-PLAN + G-RESULT を既定で要求し、requiredApprovalGates: [] でも緩和できない（AO-004 I9）', () => {
    // low / normal は既定では承認不要。明示指定があればそれを要求する
    assert.deepEqual(gate({ risk: 'low', checks: LOW_CHECKS }).approvals, { required: [], missing: [] });
    assert.deepEqual(gate({ risk: 'normal', checks: NORMAL_CHECKS }).approvals, { required: [], missing: [] });
    const explicit = gate({ risk: 'normal', checks: NORMAL_CHECKS, requiredApprovalGates: ['G-OPERATE'] });
    assert.equal(explicit.passed, false);
    assert.deepEqual(explicit.approvals, { required: ['G-OPERATE'], missing: ['G-OPERATE'] });

    const high = { risk: 'high' as const, checks: HIGH_CHECKS, review: INDEPENDENT };
    for (const requiredApprovalGates of [undefined, []] as const) {
      const extra = requiredApprovalGates === undefined ? {} : { requiredApprovalGates };
      const none = gate({ ...high, ...extra });
      assert.equal(none.passed, false, '承認ゼロの high は不合格');
      assert.deepEqual(none.approvals, { required: ['G-RESULT'], missing: ['G-RESULT'] });
      assert.equal(gate({ ...high, ...extra, approvals: [approval('G-RESULT', 'approved')] }).passed, true);
    }
    // 追加指定との和集合
    const union = gate({ ...high, requiredApprovalGates: ['G-OPERATE'], approvals: [approval('G-RESULT', 'approved')] });
    assert.deepEqual(union.approvals, { required: ['G-RESULT', 'G-OPERATE'], missing: ['G-OPERATE'] });

    const critical = { risk: 'critical' as const, checks: HIGH_CHECKS, review: INDEPENDENT, requiredApprovalGates: [] as const };
    const onlyResult = gate({ ...critical, approvals: [approval('G-RESULT', 'approved')] });
    assert.equal(onlyResult.passed, false, 'G-RESULT だけでは critical は不合格');
    assert.deepEqual(onlyResult.approvals.missing, ['G-PLAN']);
    assert.equal(gate({ ...critical, approvals: [approval('G-PLAN', 'approved'), approval('G-RESULT', 'approved')] }).passed, true);
  });

  it('R1-8: 実装者情報が空（implementerModels: []）なら、設計者が判明していても独立レビューを認めない', () => {
    const review = { reviewer: { modelId: 'another-model' }, completed: true } as const;
    assert.equal(assessReviewIndependence([], [DESIGNER], review), 'non-independent');
    const res = evaluateQualityGate({
      risk: 'high',
      checks: HIGH_CHECKS,
      implementerModels: [],
      designerModels: [DESIGNER],
      review,
      approvals: [approval('G-RESULT', 'approved')],
    });
    assert.equal(res.reviewIndependence, 'non-independent');
    assert.equal(res.passed, false);
    assert.ok(res.failures.some((f) => f.code === 'REVIEW_NOT_INDEPENDENT'));
    // 実装者が判明していれば（別モデルなので）独立と認める
    assert.equal(assessReviewIndependence([IMPL], [DESIGNER], review), 'independent');
    // 未実施は従来どおり unreviewed
    assert.equal(assessReviewIndependence([], [DESIGNER], null), 'unreviewed');
  });

  it('UI 変更は ui 検証の pass を要求する（欠落・not-run・fail は UI_VERIFICATION_MISSING）', () => {
    assert.equal(gate({ risk: 'low', checks: LOW_CHECKS, hasUiChange: true }).failures[0]?.code, 'UI_VERIFICATION_MISSING');
    const notRun = gate({ risk: 'low', checks: [...LOW_CHECKS, { name: 'browser', category: 'ui', result: 'not-run' }], hasUiChange: true });
    assert.equal(notRun.passed, false);
    assert.ok(notRun.failures.some((f) => f.code === 'UI_VERIFICATION_MISSING'));
    const failed = gate({ risk: 'low', checks: [...LOW_CHECKS, { name: 'browser', category: 'ui', result: 'fail' }], hasUiChange: true });
    assert.equal(failed.passed, false);
    assert.equal(gate({ risk: 'low', checks: [...LOW_CHECKS, pass('browser', 'ui')], hasUiChange: true }).passed, true);
    assert.equal(gate({ risk: 'low', checks: LOW_CHECKS, hasUiChange: false }).passed, true);
  });
});

// ---------------------------------------------------------------------------
// 承認の最新判定（R1-11）
// ---------------------------------------------------------------------------

describe('selectLatestApproval', () => {
  const rec = (approvalId: string, status: ApprovalRecord['status'], requestedAt: string, decidedAt: string | null, gateId: ApprovalRecord['gate'] = 'G-RESULT'): ApprovalRecord => ({
    approvalId,
    runId: 'run-1',
    gate: gateId,
    status,
    requestedAt,
    decidedAt,
    note: null,
  });
  const permutations = <T>(items: readonly T[]): T[][] =>
    items.length <= 1 ? [[...items]] : items.flatMap((item, i) => permutations([...items.slice(0, i), ...items.slice(i + 1)]).map((rest) => [item, ...rest]));

  it('対象ゲートの記録が無ければ null。他ゲートの記録は無視する', () => {
    assert.equal(selectLatestApproval([], 'G-RESULT'), null);
    assert.equal(selectLatestApproval([rec('a', 'approved', '2026-12-18T00:00:00Z', '2026-12-18T00:01:00Z', 'G-PLAN')], 'G-RESULT'), null);
  });

  it('遅延承認（古い requestedAt への新しい decidedAt）は新しい pending 要求を上書きしない。入力順を変えても同一結果', () => {
    const oldApproved = rec('old', 'approved', '2026-12-18T00:00:00.000Z', '2026-12-18T05:00:00.000Z');
    const newPending = rec('new', 'pending', '2026-12-18T01:00:00.000Z', null);
    for (const order of permutations([oldApproved, newPending])) {
      assert.equal(selectLatestApproval(order, 'G-RESULT')?.approvalId, 'new');
      const res = evaluateQualityGate({
        risk: 'high',
        checks: HIGH_CHECKS,
        implementerModels: [IMPL],
        review: INDEPENDENT,
        approvals: order,
      });
      assert.equal(res.passed, false);
      assert.deepEqual(res.approvals.missing, ['G-RESULT']);
    }
  });

  it('タイムゾーン表記（+09:00 と Z）の差を吸収して時刻順に比較する', () => {
    // 09:00+09:00 == 00:00Z。+09:00 の方が実時刻では古い（00:00Z < 00:10Z）
    const a = rec('a', 'approved', '2026-12-18T09:00:00+09:00', '2026-12-18T09:05:00+09:00');
    const b = rec('b', 'pending', '2026-12-18T00:10:00.000Z', null);
    for (const order of permutations([a, b])) assert.equal(selectLatestApproval(order, 'G-RESULT')?.approvalId, 'b');
  });

  it('同時刻の requestedAt（+09:00 と Z）は decidedAt、さらに同時刻なら approvalId で決定的に決まる', () => {
    const rejected = rec('r', 'rejected', '2026-12-18T09:00:00+09:00', '2026-12-18T09:01:00+09:00');
    const approved = rec('a', 'approved', '2026-12-18T00:00:00.000Z', '2026-12-18T00:02:00.000Z');
    const pending = rec('p', 'pending', '2026-12-18T00:00:00.000Z', null);
    for (const order of permutations([rejected, approved, pending])) assert.equal(selectLatestApproval(order, 'G-RESULT')?.approvalId, 'a');

    // decidedAt も同時刻（+09:00 と Z）なら approvalId の大きい方
    const x = rec('id-x', 'rejected', '2026-12-18T09:00:00+09:00', '2026-12-18T09:03:00+09:00');
    const y = rec('id-y', 'approved', '2026-12-18T00:00:00.000Z', '2026-12-18T00:03:00.000Z');
    for (const order of permutations([x, y])) assert.equal(selectLatestApproval(order, 'G-RESULT')?.approvalId, 'id-y');
  });

  it('時刻が不正なときだけ文字列比較にフォールバックする（入力順に依存しない）', () => {
    const a = rec('a', 'approved', 'not-a-date-1', 'not-a-date-2');
    const b = rec('b', 'pending', 'not-a-date-3', null);
    for (const order of permutations([a, b])) assert.equal(selectLatestApproval(order, 'G-RESULT')?.approvalId, 'b');
  });
});

// ---------------------------------------------------------------------------
// 再委譲の事後監査
// ---------------------------------------------------------------------------

describe('auditChildDelegation', () => {
  const base = { runId: 'run-x', taskId: 'task-x', attemptId: 'attempt-x', childThreadId: 'thread-child' };

  it('禁止ツール（大小文字不問・名前空間付き）を検知し、正常な活動は検知しない', () => {
    const detect = (name: string, kind: 'tool_call' | 'subagent' | 'event' = 'tool_call') =>
      auditChildDelegation({ ...base, events: [{ kind, name }] }).violated;
    for (const name of [
      'delegate_task',
      'mcp__t3-code__delegate_task',
      'DELEGATE_TASK',
      't3_thread_launch',
      'mcp__t3-code__t3_thread_launch',
      'mcp__t3-code__create_threads',
      'Agent',
      'agent',
      'spawn_agent',
      'invoke_subagent',
      'task_delegate',
      'functions.spawn_agent',
    ]) {
      assert.equal(detect(name), true, name);
    }
    assert.equal(detect('whatever', 'subagent'), true);
    for (const name of ['Read', 'Bash', 'user-agent-parser', 'mcp__t3-code__report_result', 'delegate_taskforce', 'agent_notes']) {
      assert.equal(detect(name), false, name);
    }
    const clean = auditChildDelegation({ ...base, events: [{ kind: 'tool_call', name: 'Read' }, { kind: 'event', name: 'turn.completed' }] });
    assert.deepEqual(clean, {
      violated: false,
      violations: [],
      action: 'none',
      checkpointId: null,
      approvalId: null,
      runPaused: false,
      alreadyRecorded: false,
    });
  });

  it('違反を重複排除・伏せ字化して報告し、controller / storage が無ければ永続化しない', () => {
    const res = auditChildDelegation({
      ...base,
      events: [
        { kind: 'tool_call', name: 'delegate_task' },
        { kind: 'tool_call', name: 'delegate_task' },
        { kind: 'subagent', name: 'helper token=SECRETVALUE123456' },
      ],
    });
    assert.equal(res.violated, true);
    assert.equal(res.action, 'halt_and_require_approval');
    assert.equal(res.violations.length, 2);
    assert.ok(!JSON.stringify(res).includes('SECRETVALUE123456'));
    assert.equal(res.checkpointId, null);
  });

  it('controller 経由でチェックポイント（伏せ字化済み）・Run の PAUSED・G-OPERATE 承認要求を記録し、二重記録しない', () => {
    const storage = new SqliteStorage({ dbPath: ':memory:' });
    try {
      const policy = loadPolicyConfig(join(repoRoot, 'config', 'policies.yaml'));
      const controller = new ControllerCore({ storage, policy, now: () => new Date(NOW) });
      const run = controller.createRun({ modifier: 'default' });
      for (const next of ['ANALYZED', 'PLANNED', 'RESERVED', 'RUNNING'] as const) controller.transitionRun(run.runId, next);
      const task = controller.createTask({ runId: run.runId, objective: 'child work' });
      const input = {
        runId: run.runId,
        taskId: task.taskId,
        attemptId: 'attempt-1',
        childThreadId: 'thread-child',
        controller,
        storage,
        events: [
          { kind: 'tool_call' as const, name: 'mcp__t3-code__delegate_task' },
          { kind: 'subagent' as const, name: 'sub token=SECRETVALUE123456' },
        ],
      };

      const res = auditChildDelegation(input);
      assert.equal(res.violated, true);
      assert.equal(res.runPaused, true);
      assert.equal(storage.runs.get(run.runId)?.status, 'PAUSED');
      const checkpoints = storage.checkpoints.listByRun(run.runId).filter((c) => c.reason === 'unauthorized-child-delegation');
      assert.equal(checkpoints.length, 1);
      assert.equal(checkpoints[0]?.taskId, task.taskId);
      assert.ok(!checkpoints[0]?.summary.includes('SECRETVALUE123456'));
      const approvals = storage.approvals.listByRun(run.runId);
      assert.equal(approvals.length, 1);
      assert.equal(approvals[0]?.gate, 'G-OPERATE');
      assert.equal(approvals[0]?.status, 'pending');
      assert.equal(res.approvalId, approvals[0]?.approvalId);

      const again = auditChildDelegation(input);
      assert.equal(again.alreadyRecorded, true);
      assert.equal(storage.approvals.listByRun(run.runId).length, 1);
      assert.equal(storage.checkpoints.listByRun(run.runId).filter((c) => c.reason === 'unauthorized-child-delegation').length, 1);
    } finally {
      storage.close();
    }
  });

  it('終端の Run は PAUSED にせず（遷移不可）、承認要求とチェックポイントだけを残す。storage のみでも記録できる', () => {
    const storage = new SqliteStorage({ dbPath: ':memory:' });
    try {
      const policy = loadPolicyConfig(join(repoRoot, 'config', 'policies.yaml'));
      const controller = new ControllerCore({ storage, policy, now: () => new Date(NOW) });
      const done = controller.createRun({ modifier: 'default' });
      controller.transitionRun(done.runId, 'CANCELLED');
      const res = auditChildDelegation({ ...base, runId: done.runId, controller, storage, events: [{ kind: 'tool_call', name: 'Agent' }] });
      assert.equal(res.violated, true);
      assert.equal(res.runPaused, false);
      assert.equal(storage.runs.get(done.runId)?.status, 'CANCELLED');
      assert.equal(storage.approvals.listByRun(done.runId)[0]?.gate, 'G-OPERATE');

      const solo = controller.createRun({ modifier: 'default' });
      controller.transitionRun(solo.runId, 'ANALYZED');
      const res2 = auditChildDelegation({ ...base, runId: solo.runId, storage, now: () => new Date(NOW), events: [{ kind: 'tool_call', name: 'spawn_agent' }] });
      assert.equal(res2.runPaused, true);
      assert.equal(storage.runs.get(solo.runId)?.status, 'PAUSED');
      assert.equal(storage.checkpoints.listByRun(solo.runId)[0]?.reason, 'unauthorized-child-delegation');
      assert.equal(storage.approvals.listByRun(solo.runId)[0]?.gate, 'G-OPERATE');
    } finally {
      storage.close();
    }
  });
});
