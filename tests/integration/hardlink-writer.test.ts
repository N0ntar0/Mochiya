/**
 * AO-016 R8-1 回帰テスト（結合）: 同じ DB 本体をハードリンク経由で開く**別プロセス**は、二重ライターにならない。
 *
 * 別プロセスが DB 本体を実パスとハードリンクで開くと、それぞれが自分の WAL（パスから決まる）にリース行を書いて双方が
 * `{ status: 'held', epoch: 1 }` になり、同じタスク・同じ冪等キーを両方が起動できた（R7 の同一プロセスのテストでは再現しない）。
 * 修正後は、リース対象のファイル DB は本体・`-wal`・`-shm` の `nlink > 1` を拒否する（取得時と外部起動直前の同期ガード）。
 *
 * - 本物の子プロセス 2 つ（`tests/helpers/lease-child.ts`）が、同じタスク・同じ冪等キーを同時に plan / dispatch する。
 * - ハードリンクを作れない OS / ファイルシステムでは `not-run`（理由つき）。
 * 実 LLM・実 CLI・認証は使わない（モックのランナー・匿名 fixture・一時ディレクトリのみ）。
 * 実行: node --test tests/integration/hardlink-writer.test.ts
 */
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import type { ChildProcessWithoutNullStreams } from 'node:child_process';
import { existsSync, linkSync, mkdirSync, mkdtempSync, readFileSync, renameSync, rmSync, statSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { after, describe, it } from 'node:test';
import type { TestContext } from 'node:test';
import { fileURLToPath } from 'node:url';
import fs from 'node:fs';
import { syncBuiltinESMExports } from 'node:module';
import { PassThrough } from 'node:stream';
import { DB_HARDLINKED_MESSAGE, runCli } from '../../src/cli/index.ts';
import { createLiveRuntime } from '../../src/cli/live-runtime.ts';
import type { ProcessRunner } from '../../src/core/contracts/ports.ts';
import { SqliteStorage } from '../../src/storage/index.ts';

const here = dirname(fileURLToPath(import.meta.url));
const helper = resolve(here, '..', 'helpers', 'lease-child.ts');
const tempRoot = mkdtempSync(join(tmpdir(), 'mochiya ao016 r8 hardlink '));
const spawned: ChildProcessWithoutNullStreams[] = [];
after(() => {
  // 失敗したテストが子を残しても、テストランナーが終わるようにする
  for (const proc of spawned) proc.kill('SIGKILL');
  rmSync(tempRoot, { recursive: true, force: true });
});

let seq = 0;
function tempDir(label: string): string {
  seq += 1;
  const dir = join(tempRoot, `${label} ${seq} with space`);
  mkdirSync(dir, { recursive: true });
  return dir;
}

type Event = Record<string, unknown>;

/** 子プロセス 1 つ。`opened` / `done` の JSON 行を待てる。 */
class Child {
  readonly #proc: ChildProcessWithoutNullStreams;
  readonly #events: Event[] = [];
  readonly #waiters: Array<() => void> = [];
  readonly #exit: Promise<number | null>;
  #buffer = '';

  constructor(dbPath: string, launchLog: string) {
    this.#proc = spawn(process.execPath, [helper, dbPath, launchLog], { stdio: ['pipe', 'pipe', 'pipe'] });
    spawned.push(this.#proc);
    this.#proc.stdout.setEncoding('utf8');
    this.#proc.stdout.on('data', (chunk: string) => {
      this.#buffer += chunk;
      for (let nl = this.#buffer.indexOf('\n'); nl >= 0; nl = this.#buffer.indexOf('\n')) {
        const line = this.#buffer.slice(0, nl);
        this.#buffer = this.#buffer.slice(nl + 1);
        if (line.trim() !== '') this.#events.push(JSON.parse(line) as Event);
      }
      for (const w of this.#waiters.splice(0)) w();
    });
    this.#proc.stderr.resume();
    this.#exit = new Promise((r) => this.#proc.on('exit', (code) => r(code)));
  }

  async event(name: string): Promise<Event> {
    for (;;) {
      const found = this.#events.find((e) => e.event === name);
      if (found !== undefined) return found;
      await Promise.race([
        new Promise<void>((r) => this.#waiters.push(r)),
        this.#exit.then(() => {
          throw new Error(`child exited before "${name}" (events: ${JSON.stringify(this.#events)})`);
        }),
      ]);
    }
  }

  go(): void {
    this.#proc.stdin.write('go\n');
  }

  async finish(): Promise<void> {
    this.#proc.stdin.end();
    await this.#exit;
  }
}

function launchCount(launchLog: string): number {
  return readFileSync(launchLog, 'utf8').split('\n').filter((l) => l !== '').length;
}

/** ハードリンクを作る。作れない環境では `not-run`（テストを skip して null）。 */
function hardlinkOrSkip(t: TestContext, target: string, alias: string): boolean {
  try {
    linkSync(target, alias);
    return true;
  } catch (error) {
    t.skip(`not-run: hard links cannot be created on this platform/filesystem (${(error as NodeJS.ErrnoException).code ?? 'unknown'})`);
    return false;
  }
}

/** 本体の DB ファイルを作っておく（ハードリンクの元）。ライターにならずに空の SQLite ファイルを置く。 */
function seedDbFile(dbPath: string): void {
  const storage = new SqliteStorage({ dbPath, writerLease: {} });
  storage.close();
}

describe('R8-1: ハードリンク経由で同じ DB 本体を開く別プロセスは、二重ライターにならない（二重起動 0）', () => {
  it('R8-1 再現（実パス + ハードリンクを 2 つの別プロセスが同時に開く）: 起動は 0 または 1 回。ライターが 2 つにならず、ハードリンク側は db-hardlinked で拒否される', async (t) => {
    const dir = tempDir('both-start');
    const dbPath = join(dir, 'state db.sqlite');
    const launchLog = join(dir, 'launches.log');
    writeFileSync(launchLog, '');
    seedDbFile(dbPath);
    const alias = join(dir, 'alias db.sqlite');
    if (!hardlinkOrSkip(t, dbPath, alias)) return;

    const a = new Child(dbPath, launchLog);
    const b = new Child(alias, launchLog);
    const [openedA, openedB] = await Promise.all([a.event('opened'), b.event('opened')]);
    const heldCount = [openedA, openedB].filter((e) => (e.lease as { status: string }).status === 'held').length;
    assert.ok(heldCount <= 1, `二重ライター: ${JSON.stringify([openedA, openedB])}`);
    for (const opened of [openedA, openedB]) {
      const lease = opened.lease as { status: string; denial?: string };
      if (lease.status !== 'held') assert.equal(lease.denial, 'db-hardlinked');
    }
    a.go();
    b.go();
    const [doneA, doneB] = await Promise.all([a.event('done'), b.event('done')]);
    await Promise.all([a.finish(), b.finish()]);
    assert.ok(launchCount(launchLog) <= 1, `同じタスク・冪等キーの二重起動: ${JSON.stringify([doneA, doneB])}`);
    assert.equal([doneA, doneB].filter((d) => d.launched === true).length, launchCount(launchLog));
  });

  it('先に起動したライター A（nlink 1）が、その後にハードリンクが作られ B がその別名で開いた場合も、B は拒否され、A は外部起動の直前の確認で拒否する（起動 0）', async (t) => {
    const dir = tempDir('late-link');
    const dbPath = join(dir, 'state db.sqlite');
    const launchLog = join(dir, 'launches.log');
    writeFileSync(launchLog, '');
    seedDbFile(dbPath);

    const a = new Child(dbPath, launchLog);
    const openedA = await a.event('opened');
    assert.equal((openedA.lease as { status: string }).status, 'held', '前提: 別名がまだ無いので A はライター');

    const alias = join(dir, 'alias db.sqlite');
    if (!hardlinkOrSkip(t, dbPath, alias)) {
      a.go();
      await a.event('done');
      await a.finish();
      return;
    }
    const b = new Child(alias, launchLog);
    const openedB = await b.event('opened');
    assert.deepEqual(openedB.lease, { status: 'not-held', denial: 'db-hardlinked' });

    a.go();
    b.go();
    const [doneA, doneB] = await Promise.all([a.event('done'), b.event('done')]);
    await Promise.all([a.finish(), b.finish()]);
    assert.equal(launchCount(launchLog), 0, `ハードリンクが作られた後は、どちらも起動しない: ${JSON.stringify([doneA, doneB])}`);
    assert.equal(doneA.launched, false);
    assert.equal(doneB.launched, false);
  });

  it('対照: ハードリンクが無ければ、同時に動く 2 つのプロセスのうち起動するのは 1 つだけ（もう一方は live なライターのリースで拒否される）', async () => {
    const dir = tempDir('control');
    const dbPath = join(dir, 'state db.sqlite');
    const launchLog = join(dir, 'launches.log');
    writeFileSync(launchLog, '');
    seedDbFile(dbPath);
    const a = new Child(dbPath, launchLog);
    const openedA = await a.event('opened');
    assert.equal((openedA.lease as { status: string }).status, 'held');
    const b = new Child(dbPath, launchLog);
    const openedB = await b.event('opened');
    assert.deepEqual(openedB.lease, { status: 'not-held', denial: 'held-by-live-process' });
    a.go();
    b.go();
    const [doneA, doneB] = await Promise.all([a.event('done'), b.event('done')]);
    await Promise.all([a.finish(), b.finish()]);
    assert.equal(launchCount(launchLog), 1);
    assert.equal(doneA.launched, true);
    assert.equal(doneB.launched, false);
  });

  it('取得の拒否は DB を一切書かない（db-hardlinked: 本体のバイト列・サイズが変わらない）', (t) => {
    const dir = tempDir('no-write');
    const dbPath = join(dir, 'state db.sqlite');
    seedDbFile(dbPath);
    const alias = join(dir, 'alias db.sqlite');
    if (!hardlinkOrSkip(t, dbPath, alias)) return;
    const before = readFileSync(dbPath);
    const storage = new SqliteStorage({ dbPath: alias, writerLease: {} });
    assert.deepEqual(storage.writerLease, { status: 'not-held', denial: 'db-hardlinked' });
    assert.throws(() => storage.runs.insert({ runId: 'r1', status: 'RECEIVED', modifier: 'default', mode: null, policyVersion: 1, catalogVersion: null, replanCount: 0, summary: null, createdAt: '2026-12-18T00:00:00.000Z', updatedAt: '2026-12-18T00:00:00.000Z' }), (e: Error) => (e as { code?: string }).code === 'writer-lease-held');
    storage.close();
    assert.equal(statSync(dbPath).size, before.length);
    assert.deepEqual(readFileSync(dbPath), before, 'DB 本体は 1 バイトも変わらない');
  });

  it('-wal / -shm がハードリンクされていても取得を拒否する（サイドカーの nlink > 1）', (t) => {
    const dir = tempDir('sidecar');
    const dbPath = join(dir, 'state db.sqlite');
    seedDbFile(dbPath);
    // WAL を残して閉じるため、生の接続は開いたままにしてサイドカーを作る
    const first = new SqliteStorage({ dbPath, writerLease: {} });
    first.runs.insert({ runId: 'r0', status: 'RECEIVED', modifier: 'default', mode: null, policyVersion: 1, catalogVersion: null, replanCount: 0, summary: null, createdAt: '2026-12-18T00:00:00.000Z', updatedAt: '2026-12-18T00:00:00.000Z' });
    const walAlias = join(dir, 'wal alias');
    if (!hardlinkOrSkip(t, `${dbPath}-wal`, walAlias)) {
      first.close();
      return;
    }
    // A は取得済みだが、サイドカーがハードリンクされたので以降は保持していない扱い（外部起動直前のガードが拒否）
    assert.equal(first.holdsWriterLease(), false);
    // 新しく開くストレージも、DB を書く前に取得を拒否する
    const second = new SqliteStorage({ dbPath, writerLease: { isProcessAlive: () => false } });
    assert.deepEqual(second.writerLease, { status: 'not-held', denial: 'db-hardlinked' });
    second.close();
    first.close();
  });

  it('取得後にハードリンクが作られたライターは、保持していない扱いになり（holdsWriterLease=false）、以降の書込みも拒否される', (t) => {
    const dir = tempDir('after-acquire');
    const dbPath = join(dir, 'state db.sqlite');
    const storage = new SqliteStorage({ dbPath, writerLease: {} });
    assert.equal(storage.holdsWriterLease(), true);
    const alias = join(dir, 'alias db.sqlite');
    if (!hardlinkOrSkip(t, dbPath, alias)) {
      storage.close();
      return;
    }
    assert.equal(storage.holdsWriterLease(), false);
    assert.throws(
      () => storage.runs.insert({ runId: 'r1', status: 'RECEIVED', modifier: 'default', mode: null, policyVersion: 1, catalogVersion: null, replanCount: 0, summary: null, createdAt: '2026-12-18T00:00:00.000Z', updatedAt: '2026-12-18T00:00:00.000Z' }),
      (e: Error) => (e as { code?: string }).code === 'writer-lease-lost',
    );
    storage.close();
  });

  it('CLI: ハードリンクされた DB で mochiya mcp --live を起動すると、stderr にハードリンク専用の日本語の案内を出し、読み取り専用で続行する（writerLease は not-held / db-hardlinked）', async (t) => {
    const dir = tempDir('cli');
    const dbPath = join(dir, 'state db.sqlite');
    seedDbFile(dbPath);
    const alias = join(dir, 'alias db.sqlite');
    if (!hardlinkOrSkip(t, dbPath, alias)) return;
    const root = resolve(here, '..', '..');
    const noProcesses = { run: () => Promise.reject(new Error('no external process may run in this test')) } as unknown as ProcessRunner;
    const stderr: string[] = [];
    const input = new PassThrough();
    input.end('');
    const code = await runCli(['mcp', '--live', '--db', alias, '--repo', root], {
      stderr: { write: (c) => stderr.push(c) },
      stdout: { write: () => true },
      cwd: root,
      createLiveRuntime: (o) => createLiveRuntime({ ...o, runner: noProcesses }),
      mcpInput: input,
      mcpOutput: new PassThrough(),
    });
    assert.equal(code, 0);
    const text = stderr.join('');
    assert.ok(text.includes(DB_HARDLINKED_MESSAGE), text);
    assert.match(text, /db-hardlinked/);
    assert.match(text, /ハードリンクを解除/);
  });
});

/** シンボリックリンクを作る。作れない環境（Windows の権限不足等）では `not-run`（テストを skip して false）。 */
function symlinkOrSkip(t: TestContext, target: string, alias: string): boolean {
  try {
    symlinkSync(target, alias, 'file');
    return true;
  } catch (error) {
    t.skip(`not-run: symbolic links cannot be created on this platform/filesystem (${(error as NodeJS.ErrnoException).code ?? 'unknown'})`);
    return false;
  }
}

/**
 * 使用中のファイルを rename する。Windows では SQLite が FILE_SHARE_DELETE なしで開くため OS が拒否し得る（R10-2）。
 * その場合は入れ替え自体が起きない（= この経路の二重ライターも起きない）ので `not-run`（理由つき）にする。
 */
function renameOrSkip(t: TestContext, from: string, to: string): boolean {
  try {
    renameSync(from, to);
    return true;
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code ?? 'unknown';
    if (process.platform === 'win32' && (code === 'EBUSY' || code === 'EPERM' || code === 'EACCES')) {
      t.skip(`not-run: the OS refuses to rename an in-use SQLite sidecar on this platform (${code}); the swap cannot happen here`);
      return false;
    }
    throw error;
  }
}

describe('R9-1: ライターが開いている間に -wal / -shm を外部で入れ替えても、二重ライター・二重起動にならない', () => {
  it('R9-1 再現（A がライターのまま -wal / -shm を rename し、B が同じパスで開く）: 起動は 0 または 1 回。A は入れ替えを検出してライターでなくなる', async (t) => {
    const dir = tempDir('sidecar-swap');
    const dbPath = join(dir, 'state db.sqlite');
    const launchLog = join(dir, 'launches.log');
    writeFileSync(launchLog, '');
    seedDbFile(dbPath);

    const a = new Child(dbPath, launchLog);
    const openedA = await a.event('opened');
    assert.equal((openedA.lease as { status: string }).status, 'held', '前提: A がライター');
    let swapped = 0;
    for (const suffix of ['-wal', '-shm']) {
      if (existsSync(`${dbPath}${suffix}`)) {
        if (!renameOrSkip(t, `${dbPath}${suffix}`, `${dbPath}${suffix}.bak`)) {
          a.go();
          await a.event('done');
          await a.finish();
          return;
        }
        swapped += 1;
      }
    }
    assert.ok(swapped > 0, '前提: WAL モードのサイドカーが存在する');

    const b = new Child(dbPath, launchLog);
    await b.event('opened');
    a.go();
    b.go();
    const [doneA, doneB] = await Promise.all([a.event('done'), b.event('done')]);
    await Promise.all([a.finish(), b.finish()]);
    assert.ok(launchCount(launchLog) <= 1, `同じタスク・冪等キーの二重起動: ${JSON.stringify([doneA, doneB])}`);
    assert.equal(doneA.launched, false, 'サイドカーを入れ替えられた A は起動しない');
  });

  it('固定済みのサイドカーが消えた・別のファイルになったら holdsWriterLease() は false になり、書込みもフェンスで拒否される', (t) => {
    const dir = tempDir('sidecar-pin');
    const dbPath = join(dir, 'state db.sqlite');
    const storage = new SqliteStorage({ dbPath, writerLease: {} });
    try {
      assert.equal(storage.writerLease.status, 'held');
      assert.equal(storage.holdsWriterLease(), true);
      const wal = `${dbPath}-wal`;
      assert.ok(existsSync(wal), '前提: WAL が存在する');
      if (!renameOrSkip(t, wal, `${wal}.bak`)) return;
      writeFileSync(wal, '');
      assert.equal(storage.holdsWriterLease(), false);
    } finally {
      storage.close();
    }
  });
});

describe('R9-2: シンボリックリンクの別名で開いても、SQLite が実際に使う実体側の -wal / -shm を検査する', () => {
  it('R9-2 再現（取得前）: 実体の -wal がハードリンクされていれば、別名から開いても db-hardlinked で拒否される', (t) => {
    const dir = tempDir('symlink-pre');
    const realPath = join(dir, 'real db.sqlite');
    const holder = new SqliteStorage({ dbPath: realPath }); // 非リースで WAL モードのまま開いておく（-wal を存在させる）
    try {
      const alias = join(dir, 'alias db.sqlite');
      if (!symlinkOrSkip(t, realPath, alias)) return;
      if (!existsSync(`${realPath}-wal`)) {
        t.skip('not-run: WAL sidecar was not materialized on this platform');
        return;
      }
      if (!hardlinkOrSkip(t, `${realPath}-wal`, join(dir, 'wal link'))) return;
      const viaReal = new SqliteStorage({ dbPath: realPath, writerLease: {} });
      const viaAlias = new SqliteStorage({ dbPath: alias, writerLease: {} });
      try {
        assert.deepEqual(viaReal.writerLease, { status: 'not-held', denial: 'db-hardlinked' });
        assert.deepEqual(viaAlias.writerLease, { status: 'not-held', denial: 'db-hardlinked' });
      } finally {
        viaReal.close();
        viaAlias.close();
      }
    } finally {
      holder.close();
    }
  });

  it('R9-2 再現（取得後）: 別名から取得したライターも、実体の -wal が後からハードリンクされたら holdsWriterLease() は false', (t) => {
    const dir = tempDir('symlink-post');
    const realPath = join(dir, 'real db.sqlite');
    seedDbFile(realPath);
    const alias = join(dir, 'alias db.sqlite');
    if (!symlinkOrSkip(t, realPath, alias)) return;
    const storage = new SqliteStorage({ dbPath: alias, writerLease: {} });
    try {
      assert.equal(storage.writerLease.status, 'held');
      assert.ok(existsSync(`${realPath}-wal`), 'SQLite は実体側のサイドカーを使う');
      assert.ok(!existsSync(`${alias}-wal`), '別名側のサイドカーは作られない');
      if (!hardlinkOrSkip(t, `${realPath}-wal`, join(dir, 'wal link'))) return;
      assert.equal(storage.holdsWriterLease(), false);
    } finally {
      storage.close();
    }
  });
});

describe('R10-1: リンク先がまだ無いシンボリックリンク（dangling）から開いたら、書込み権を取らない', () => {
  it('R10-1 再現: alias → 未作成の DB を指すシンボリックリンクでは not-held（io-error）で、holdsWriterLease() も false', (t) => {
    const dir = tempDir('dangling');
    mkdirSync(join(dir, 'real'), { recursive: true });
    const target = join(dir, 'real', 'new db.sqlite');
    const alias = join(dir, 'alias db.sqlite');
    if (!symlinkOrSkip(t, target, alias)) return;
    const storage = new SqliteStorage({ dbPath: alias, writerLease: {} });
    try {
      assert.deepEqual(storage.writerLease, { status: 'not-held', denial: 'io-error' });
      assert.equal(storage.holdsWriterLease(), false);
    } finally {
      storage.close();
    }
  });

  it('対照: 既存の DB を指すシンボリックリンクなら、実パスに解決して書込み権を取れる', (t) => {
    const dir = tempDir('symlink-existing');
    const realPath = join(dir, 'real db.sqlite');
    seedDbFile(realPath);
    const alias = join(dir, 'alias db.sqlite');
    if (!symlinkOrSkip(t, realPath, alias)) return;
    const storage = new SqliteStorage({ dbPath: alias, writerLease: {} });
    try {
      assert.equal(storage.writerLease.status, 'held');
    } finally {
      storage.close();
    }
  });
});

describe('R11-1: 実パスの解決に失敗した直後に別のプロセスがリンク先を作っても、別名から書込み権を取らない', () => {
  it('R11-1 再現（realpath が ENOENT を返した直後にリンク先の DB が作られる競合を固定）: not-held（io-error）で、実体側を開いたライターと二重にならない', (t) => {
    const dir = tempDir('dangling-race');
    mkdirSync(join(dir, 'real'), { recursive: true });
    const target = join(dir, 'real', 'new db.sqlite');
    const alias = join(dir, 'alias db.sqlite');
    if (!symlinkOrSkip(t, target, alias)) return;

    const original = fs.realpathSync;
    let raced = false;
    // 別名の解決が失敗した「直後」に、別のプロセスがリンク先を初期化したのと同じ状態を作る
    const patched = ((path: fs.PathLike, options?: fs.EncodingOption) => {
      try {
        return original(path, options);
      } catch (error) {
        if (!raced && String(path) === alias) {
          raced = true;
          seedDbFile(target);
        }
        throw error;
      }
    }) as typeof fs.realpathSync;
    fs.realpathSync = Object.assign(patched, { native: original.native });
    syncBuiltinESMExports();
    let viaAlias: SqliteStorage | null = null;
    try {
      viaAlias = new SqliteStorage({ dbPath: alias, writerLease: {} });
    } finally {
      fs.realpathSync = original;
      syncBuiltinESMExports();
    }
    try {
      assert.equal(raced, true, '前提: 解決失敗の直後にリンク先が作られた');
      assert.deepEqual(viaAlias.writerLease, { status: 'not-held', denial: 'io-error' });
      assert.equal(viaAlias.holdsWriterLease(), false);
      const viaReal = new SqliteStorage({ dbPath: target, writerLease: {} });
      try {
        assert.equal(viaReal.writerLease.status, 'held', '実体のパスから開いたライターだけが書込み権を持つ');
      } finally {
        viaReal.close();
      }
    } finally {
      viaAlias.close();
    }
  });
});
