/**
 * AO-016 R7 単体テスト: 起動可能ライターの DB 内フェンス付きリース（`src/storage/writer-lease.ts` / `SqliteStorage`）。
 *
 * 取得（新規 epoch 1）・引き継ぎ（pid 不在を証明できるときだけ epoch を進める）・fail-closed（生きている pid / 別ホスト）・
 * 解放（自分のトークンのときだけ行を削除）・フェンス（引き継がれた / 行が消されたストレージの書込みは、トランザクション全体が
 * 巻き戻り、何も書かれない）・取得できなかったストレージが DB を一切書かないこと。
 * 実プロセスは起動しない（pid の生存確認は注入、または終了済みの自プロセスの子の pid だけを使う）。
 * 実行: node --test tests/unit/writer-lease.test.ts
 */
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync, symlinkSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { after, describe, it } from 'node:test';
import type { RunRecord } from '../../src/core/contracts/schemas.ts';
import { SqliteStorage, WriterLeaseLostError, WriterLeaseNotHeldError, hostIdentity, isProcessAlive } from '../../src/storage/index.ts';
import type { WriterLeaseOptions } from '../../src/storage/index.ts';

const tempRoot = mkdtempSync(join(tmpdir(), 'mochiya ao016 r7 unit '));
after(() => rmSync(tempRoot, { recursive: true, force: true }));
let seq = 0;
const dbPathOf = (): string => join(tempRoot, `db ${(seq += 1)}.sqlite`);

const NOW = '2026-12-18T00:00:00.000Z';
const run = (runId: string): RunRecord => ({
  runId,
  status: 'RECEIVED',
  modifier: 'default',
  mode: null,
  policyVersion: 1,
  catalogVersion: null,
  replanCount: 0,
  summary: null,
  createdAt: NOW,
  updatedAt: NOW,
});

const DEAD: WriterLeaseOptions = { isProcessAlive: () => false };

function leaseRow(dbPath: string): Record<string, unknown> | undefined {
  const raw = new DatabaseSync(dbPath, { readOnly: true });
  try {
    const row = raw.prepare('SELECT * FROM writer_lease').get();
    return row === undefined ? undefined : { ...row };
  } finally {
    raw.close();
  }
}

function leaseCount(dbPath: string): number {
  const raw = new DatabaseSync(dbPath, { readOnly: true });
  try {
    return Number(raw.prepare('SELECT COUNT(*) AS n FROM writer_lease').get()?.n);
  } finally {
    raw.close();
  }
}

function runIds(dbPath: string): string[] {
  const raw = new DatabaseSync(dbPath, { readOnly: true });
  try {
    return raw
      .prepare('SELECT run_id FROM runs ORDER BY run_id')
      .all()
      .map((r) => String(r.run_id));
  } finally {
    raw.close();
  }
}

describe('writer lease: DB 内の 1 行（epoch 1）として取得・解放する', () => {
  it('行は id / owner_token / epoch / pid / host_hash / acquired_at だけ。ホスト名そのものは保存しない（ハッシュのみ）', () => {
    const dbPath = dbPathOf();
    const a = new SqliteStorage({ dbPath, writerLease: { pid: 777, hostname: 'host-x', now: () => new Date('2026-12-18T01:02:03.000Z') } });
    assert.deepEqual(a.writerLease, { status: 'held', epoch: 1 });
    const row = leaseRow(dbPath);
    assert.ok(row !== undefined);
    assert.deepEqual(Object.keys(row).sort(), ['acquired_at', 'epoch', 'host_hash', 'id', 'owner_token', 'pid']);
    assert.deepEqual([row.id, row.epoch, row.pid, row.acquired_at], [1, 1, 777, '2026-12-18T01:02:03.000Z']);
    assert.equal(row.host_hash, hostIdentity('host-x'));
    assert.notEqual(row.host_hash, 'host-x');
    assert.match(String(row.owner_token), /^[0-9a-f]{32}$/);
    assert.equal(a.holdsWriterLease(), true);
    a.close();
  });

  it('保持中の 2 回目の取得は held-by-live-process で拒否（同じプロセスでも別のストレージとして排他）。close で行が消え、次は取得できる。close は冪等', () => {
    const dbPath = dbPathOf();
    const a = new SqliteStorage({ dbPath, writerLease: {} });
    const b = new SqliteStorage({ dbPath, writerLease: {} });
    assert.deepEqual(a.writerLease, { status: 'held', epoch: 1 });
    assert.deepEqual(b.writerLease, { status: 'not-held', denial: 'held-by-live-process' });
    assert.equal(b.holdsWriterLease(), false);
    b.close();
    assert.equal(leaseCount(dbPath), 1, '取得できなかったストレージの close は保持者の行を消さない');
    a.close();
    a.close();
    assert.equal(leaseCount(dbPath), 0);
    const c = new SqliteStorage({ dbPath, writerLease: {} });
    assert.deepEqual(c.writerLease, { status: 'held', epoch: 1 });
    c.close();
  });

  it(':memory: と、リースを要求しない（従来の）ストレージは not-required（フェンスなしで書ける）。DB に行を作らない', () => {
    const memory = new SqliteStorage({ dbPath: ':memory:', writerLease: {} });
    assert.deepEqual(memory.writerLease, { status: 'not-required' });
    memory.runs.insert(run('run-mem'));
    memory.close();
    const dbPath = dbPathOf();
    const plain = new SqliteStorage({ dbPath });
    assert.deepEqual(plain.writerLease, { status: 'not-required' });
    plain.runs.insert(run('run-plain'));
    assert.equal(plain.holdsWriterLease(), true);
    plain.close();
    assert.equal(leaseCount(dbPath), 0);
  });
});

describe('writer lease: 引き継ぎは pid の不在を証明できるときだけ（epoch を進める）', () => {
  it('所有者の pid がこのホストで存在しなければ引き継ぎ、epoch を 1 進めて新しいトークンにする。古い所有者は保持していない', () => {
    const dbPath = dbPathOf();
    const old = new SqliteStorage({ dbPath, writerLease: { pid: 4242 } });
    const before = leaseRow(dbPath);
    const taker = new SqliteStorage({ dbPath, writerLease: DEAD });
    assert.deepEqual(taker.writerLease, { status: 'held', epoch: 2 });
    const after = leaseRow(dbPath);
    assert.equal(after?.epoch, 2);
    assert.notEqual(after?.owner_token, before?.owner_token);
    assert.equal(old.holdsWriterLease(), false);
    assert.equal(taker.holdsWriterLease(), true);
    old.close(); // 引き継がれた古い所有者の close は、新しい所有者の行を消さない
    assert.equal(leaseCount(dbPath), 1);
    assert.equal(taker.holdsWriterLease(), true);
    taker.close();
  });

  it('引き継ぎを繰り返すたびに epoch は単調に増える', () => {
    const dbPath = dbPathOf();
    const nodes = [new SqliteStorage({ dbPath, writerLease: {} })];
    for (let i = 0; i < 3; i += 1) nodes.push(new SqliteStorage({ dbPath, writerLease: DEAD }));
    assert.deepEqual(
      nodes.map((n) => (n.writerLease.status === 'held' ? n.writerLease.epoch : -1)),
      [1, 2, 3, 4],
    );
    assert.deepEqual(
      nodes.map((n) => n.holdsWriterLease()),
      [false, false, false, true],
    );
    for (const n of nodes) n.close();
  });

  it('別ホストの記録は、pid が不在に見えても引き継がない（held-by-other-host）', () => {
    const dbPath = dbPathOf();
    const other = new SqliteStorage({ dbPath, writerLease: { hostname: 'host-a' } });
    const b = new SqliteStorage({ dbPath, writerLease: { hostname: 'host-b', isProcessAlive: () => false } });
    assert.deepEqual(b.writerLease, { status: 'not-held', denial: 'held-by-other-host' });
    assert.equal(leaseRow(dbPath)?.epoch, 1);
    b.close();
    other.close();
  });

  it('生きている pid（自プロセス）・判定不能な pid は引き継がない', () => {
    const dbPath = dbPathOf();
    const a = new SqliteStorage({ dbPath, writerLease: {} });
    const b = new SqliteStorage({ dbPath, writerLease: {} });
    assert.equal(b.writerLease.status, 'not-held');
    b.close();
    a.close();
    for (const bad of [0, -1, 1.5, Number.NaN]) assert.equal(isProcessAlive(bad), true, `${bad} は不在を証明できない`);
  });

  it('終了済みの実プロセスの pid は、既定の判定（process.kill(pid, 0) の ESRCH）で不在とみなされ、引き継げる', () => {
    const child = spawnSync(process.execPath, ['-e', '0']);
    assert.equal(child.status, 0);
    const deadPid = child.pid;
    assert.ok(typeof deadPid === 'number' && deadPid > 0);
    assert.equal(isProcessAlive(process.pid), true);
    assert.equal(isProcessAlive(deadPid), false);
    const dbPath = dbPathOf();
    const old = new SqliteStorage({ dbPath, writerLease: { pid: deadPid } });
    const taker = new SqliteStorage({ dbPath, writerLease: {} });
    assert.deepEqual(taker.writerLease, { status: 'held', epoch: 2 });
    old.close();
    taker.close();
  });
});

describe('writer lease: フェンス（引き継がれた・行が消された所有者の書込みは何も書かれない）', () => {
  it('引き継がれた所有者の書込みは WriterLeaseLostError。単独の書込みも、複数の書込みを含むトランザクションも、何も残らない', () => {
    const dbPath = dbPathOf();
    const old = new SqliteStorage({ dbPath, writerLease: {} });
    old.runs.insert(run('run-before'));
    const taker = new SqliteStorage({ dbPath, writerLease: DEAD });
    assert.throws(() => old.runs.insert(run('run-lost-1')), WriterLeaseLostError);
    assert.throws(
      () =>
        old.transaction(() => {
          old.runs.insert(run('run-lost-2'));
          old.runs.insert(run('run-lost-3'));
        }),
      WriterLeaseLostError,
    );
    assert.deepEqual(runIds(dbPath), ['run-before']);
    // 新しい所有者は書ける
    taker.runs.insert(run('run-taker'));
    assert.deepEqual(runIds(dbPath), ['run-before', 'run-taker']);
    old.close();
    taker.close();
  });

  it('外側のトランザクションは書込みロックを持つので、その途中で他の接続はリースを変えられず、完結する。引き継がれた後の次の書込みは失敗する', () => {
    const dbPath = dbPathOf();
    const old = new SqliteStorage({ dbPath, writerLease: {} });
    // 外側のトランザクションは `BEGIN IMMEDIATE` で書込みロックを持つので、別の接続はその間リースを変えられない
    old.transaction(() => {
      old.runs.insert(run('run-in-tx-1'));
      const raw = new DatabaseSync(dbPath, { timeout: 100 });
      try {
        assert.throws(() => raw.exec('BEGIN IMMEDIATE'), /locked/);
      } finally {
        raw.close();
      }
      old.runs.insert(run('run-in-tx-2'));
    });
    assert.deepEqual(runIds(dbPath), ['run-in-tx-1', 'run-in-tx-2']);
    const taker = new SqliteStorage({ dbPath, writerLease: DEAD });
    assert.throws(() => old.runs.insert(run('run-after')), WriterLeaseLostError);
    taker.close();
    old.close();
  });

  it('リースの行が消された所有者も、以降の書込みは WriterLeaseLostError（fail-closed）。保持していない扱いになる', () => {
    const dbPath = dbPathOf();
    const a = new SqliteStorage({ dbPath, writerLease: {} });
    const raw = new DatabaseSync(dbPath);
    raw.exec('DELETE FROM writer_lease');
    raw.close();
    assert.equal(a.holdsWriterLease(), false);
    assert.throws(() => a.runs.insert(run('run-x')), WriterLeaseLostError);
    assert.deepEqual(runIds(dbPath), []);
    a.close();
  });

  it('取得できなかったストレージは DB を一切書かない（書込みは WriterLeaseNotHeldError・コンストラクタも書かない）', () => {
    const dbPath = dbPathOf();
    const holder = new SqliteStorage({ dbPath, writerLease: {} });
    holder.runs.insert(run('run-holder'));
    const before = JSON.stringify(leaseRow(dbPath));
    const loser = new SqliteStorage({ dbPath, writerLease: {} });
    assert.equal(loser.writerLease.status, 'not-held');
    assert.throws(() => loser.runs.insert(run('run-loser')), WriterLeaseNotHeldError);
    assert.throws(() => loser.transaction(() => loser.runs.insert(run('run-loser-2'))), WriterLeaseNotHeldError);
    assert.deepEqual(
      loser.runs.list().map((r) => r.runId),
      ['run-holder'],
      '読み取りは動く',
    );
    loser.close();
    assert.deepEqual(runIds(dbPath), ['run-holder']);
    assert.equal(JSON.stringify(leaseRow(dbPath)), before);
    holder.close();
  });

  it('新しい DB でも、勝者の取得は 1 つのトランザクションでスキーマ移行とリース行を一緒に書くので、負けた側は書かずに完成したスキーマを読める', () => {
    const dbPath = dbPathOf();
    const winner = new SqliteStorage({ dbPath, writerLease: {} });
    const loser = new SqliteStorage({ dbPath, writerLease: {} });
    assert.equal(winner.writerLease.status, 'held');
    assert.equal(loser.writerLease.status, 'not-held');
    // 勝者が一括で適用したスキーマを、負けた側もそのまま読める
    assert.deepEqual(loser.runs.list(), []);
    loser.close();
    winner.close();
  });

  it('保存するすべての書込みが 1 か所（#run）を通る: sqlite-storage.ts の `.run(` は #run の 1 回、直接の exec はトランザクション制御・PRAGMA・スキーマ移行のみ', () => {
    const source = readFileSync(new URL('../../src/storage/sqlite-storage.ts', import.meta.url), 'utf8');
    const runCalls = source.match(/this\.#db\s*\.prepare\([^)]*\)\s*\.run\(/g) ?? [];
    assert.equal(runCalls.length, 1, `書込みの文は #run だけを通る: ${JSON.stringify(runCalls)}`);
    const execs = [...source.matchAll(/this\.#db\.exec\(([^;]*)\);/g)].map((m) => String(m[1]).trim());
    const allowed = [/^'PRAGMA /, /^`SAVEPOINT /, /^`RELEASE SAVEPOINT /, /^`ROLLBACK TO SAVEPOINT /, /^'COMMIT'/, /^'ROLLBACK'/, /^this\.#lease\.status/, /^'CREATE TABLE IF NOT EXISTS schema_migrations/, /^migration\.sql/];
    for (const e of execs) assert.ok(allowed.some((re) => re.test(e)), `想定外の直接 exec: ${e}`);
  });
});

describe('writer lease: シンボリックリンクの別名も同じリース（R7-2）', () => {
  it('実パスで開いたライターがいれば、シンボリックリンク経由で同じ DB を開いたストレージは取得できない（別名ごとの別ロックにならない）', () => {
    const dbPath = dbPathOf();
    const alias = `${dbPath}.alias`;
    const real = new SqliteStorage({ dbPath, writerLease: {} });
    symlinkSync(dbPath, alias);
    const viaAlias = new SqliteStorage({ dbPath: alias, writerLease: {} });
    assert.deepEqual(real.writerLease, { status: 'held', epoch: 1 });
    assert.deepEqual(viaAlias.writerLease, { status: 'not-held', denial: 'held-by-live-process' });
    assert.throws(() => viaAlias.runs.insert(run('run-alias')), WriterLeaseNotHeldError);
    viaAlias.close();
    real.close();
  });
});
