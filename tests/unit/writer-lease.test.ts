/**
 * AO-016 R6 単体テスト: 起動可能ライターのリース（`src/storage/writer-lease.ts`）。
 *
 * 排他作成・解放・古いリースの引き継ぎ（pid 不在を証明できるときだけ）・fail-closed（生きている pid / 別ホスト / 壊れた記録）・
 * 保持の確認（`isHeld`）。実プロセスは起動しない（pid の生存確認は注入、または終了済みの自プロセスの子の pid だけを使う）。
 * 実行: node --test tests/unit/writer-lease.test.ts
 */
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { existsSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { hostname, tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, describe, it } from 'node:test';
import { WRITER_LEASE_SUFFIX, acquireWriterLease, dbNeedsWriterLease, isProcessAlive, writerLeasePath } from '../../src/storage/writer-lease.ts';

const tempRoot = mkdtempSync(join(tmpdir(), 'mochiya ao016 r6 unit '));
after(() => rmSync(tempRoot, { recursive: true, force: true }));
let seq = 0;
const dbPathOf = (): string => join(tempRoot, `db ${(seq += 1)}.sqlite`);

const record = (over: Record<string, unknown> = {}): string =>
  JSON.stringify({ version: 1, token: 'stale-token', pid: 4242, hostname: hostname(), startedAt: '2026-12-18T00:00:00.000Z', ...over });

describe('writer lease: 排他取得と解放', () => {
  it('ロックファイルは DB の隣（<db>.writer.lock）に作り、中身は version / token / pid / hostname / startedAt だけ', () => {
    const dbPath = dbPathOf();
    const a = acquireWriterLease(dbPath, { pid: 777, hostname: 'host-x', now: () => new Date('2026-12-18T01:02:03.000Z') });
    assert.ok(a.ok);
    assert.equal(a.lease.path, `${dbPath}${WRITER_LEASE_SUFFIX}`);
    assert.equal(writerLeasePath(dbPath), a.lease.path);
    const body = JSON.parse(readFileSync(a.lease.path, 'utf8')) as Record<string, unknown>;
    assert.deepEqual(Object.keys(body).sort(), ['hostname', 'pid', 'startedAt', 'token', 'version']);
    assert.deepEqual([body.version, body.pid, body.hostname, body.startedAt], [1, 777, 'host-x', '2026-12-18T01:02:03.000Z']);
    assert.match(String(body.token), /^[0-9a-f]{32}$/);
    a.lease.release();
  });

  it('保持中の 2 回目の取得は held-by-live-process で拒否（同じプロセスでも別リースとして排他）。release 後は取得できる。release は冪等', () => {
    const dbPath = dbPathOf();
    const a = acquireWriterLease(dbPath);
    assert.ok(a.ok);
    assert.equal(a.lease.isHeld(), true);
    const b = acquireWriterLease(dbPath);
    assert.deepEqual(b.ok ? null : b.denial, 'held-by-live-process');
    assert.equal(a.lease.isHeld(), true, '拒否された取得は保持者に影響しない');
    a.lease.release();
    a.lease.release();
    assert.equal(a.lease.isHeld(), false);
    assert.equal(existsSync(writerLeasePath(dbPath)), false);
    const c = acquireWriterLease(dbPath);
    assert.ok(c.ok);
    c.lease.release();
  });

  it('release は自分のトークンのときだけロックファイルを削除する（奪われたリースの release が新しい保持者のファイルを消さない）', () => {
    const dbPath = dbPathOf();
    const a = acquireWriterLease(dbPath);
    assert.ok(a.ok);
    writeFileSync(a.lease.path, record({ token: 'someone-else', pid: process.pid }));
    assert.equal(a.lease.isHeld(), false, 'トークンが違う: 保持していない');
    a.lease.release();
    assert.equal(existsSync(a.lease.path), true, '他者のリースは消さない');
  });

  it('保持の確認は、ファイルが消された・壊れた場合も false（fail-closed）', () => {
    const dbPath = dbPathOf();
    const a = acquireWriterLease(dbPath);
    assert.ok(a.ok);
    rmSync(a.lease.path);
    assert.equal(a.lease.isHeld(), false);
    const b = acquireWriterLease(dbPath);
    assert.ok(b.ok);
    writeFileSync(b.lease.path, '{not json');
    assert.equal(b.lease.isHeld(), false);
    rmSync(b.lease.path);
  });

  it(':memory: と空パスはリース不要', () => {
    assert.equal(dbNeedsWriterLease(':memory:'), false);
    assert.equal(dbNeedsWriterLease(''), false);
    assert.equal(dbNeedsWriterLease('/some/state.sqlite'), true);
  });
});

describe('writer lease: 古いリースの引き継ぎは pid 不在を証明できるときだけ', () => {
  it('同じホストで pid が存在しない（ESRCH 相当）記録は引き継ぎ、古いファイルは残らない', () => {
    const dbPath = dbPathOf();
    writeFileSync(writerLeasePath(dbPath), record());
    const a = acquireWriterLease(dbPath, { isProcessAlive: (pid) => pid !== 4242 });
    assert.ok(a.ok, JSON.stringify(a));
    assert.equal(a.lease.isHeld(), true);
    assert.notEqual(JSON.parse(readFileSync(a.lease.path, 'utf8')).token, 'stale-token');
    assert.deepEqual(readdirSync(tempRoot).filter((f) => f.includes('.stale-')), [], '墓場のファイルを残さない');
    a.lease.release();
  });

  it('pid が生きている記録は引き継がない（held-by-live-process）。ファイルは変わらない', () => {
    const dbPath = dbPathOf();
    writeFileSync(writerLeasePath(dbPath), record());
    const a = acquireWriterLease(dbPath, { isProcessAlive: () => true });
    assert.deepEqual(a.ok ? null : a.denial, 'held-by-live-process');
    assert.equal(JSON.parse(readFileSync(writerLeasePath(dbPath), 'utf8')).token, 'stale-token');
  });

  it('別ホストの記録は、pid が存在しなくても引き継がない（held-by-other-host: 証明できない）', () => {
    const dbPath = dbPathOf();
    writeFileSync(writerLeasePath(dbPath), record({ hostname: 'another-host' }));
    const a = acquireWriterLease(dbPath, { isProcessAlive: () => false });
    assert.deepEqual(a.ok ? null : a.denial, 'held-by-other-host');
    assert.equal(JSON.parse(readFileSync(writerLeasePath(dbPath), 'utf8')).token, 'stale-token');
  });

  it('壊れた・空・未知形式の記録は引き継がない（record-unreadable）', () => {
    for (const body of ['', '{not json', JSON.stringify({ version: 2, token: 'x' }), JSON.stringify({ version: 1, token: 'x', pid: 'nope', hostname: 'h', startedAt: 'now' })]) {
      const dbPath = dbPathOf();
      writeFileSync(writerLeasePath(dbPath), body);
      const a = acquireWriterLease(dbPath, { isProcessAlive: () => false });
      assert.deepEqual(a.ok ? null : a.denial, 'record-unreadable', `body=${body}`);
      assert.equal(readFileSync(writerLeasePath(dbPath), 'utf8'), body);
    }
  });

  it('既定の生存確認: 自プロセスは生存、終了済みの子プロセスの pid は引き継ぎ可能、不正な pid は生存扱い（証明できない）', () => {
    assert.equal(isProcessAlive(process.pid), true);
    for (const bad of [0, -1, 1.5, Number.NaN]) assert.equal(isProcessAlive(bad), true, `pid=${bad}`);
    const child = spawnSync(process.execPath, ['-e', 'process.exit(0)']);
    assert.ok(child.pid !== undefined && child.pid > 0);
    assert.equal(isProcessAlive(child.pid), false, '終了済みの子の pid は存在しない');

    const dbPath = dbPathOf();
    writeFileSync(writerLeasePath(dbPath), record({ pid: child.pid }));
    const a = acquireWriterLease(dbPath);
    assert.ok(a.ok, JSON.stringify(a));
    a.lease.release();
  });

  it('自プロセスの pid の記録は（別リースでも）生きているので引き継がない', () => {
    const dbPath = dbPathOf();
    writeFileSync(writerLeasePath(dbPath), record({ pid: process.pid }));
    const a = acquireWriterLease(dbPath);
    assert.deepEqual(a.ok ? null : a.denial, 'held-by-live-process');
  });

  it('引き継ぎの途中で別の（生きた）リースが作られていた場合は、それを壊さず元に戻して取得失敗（contended）にする', () => {
    const dbPath = dbPathOf();
    const path = writerLeasePath(dbPath);
    writeFileSync(path, record());
    let swapped = false;
    // 生存確認の中（引き継ぎ判断の直後）で、並行する別プロセスが引き継ぎを終えて新しいリースを作った状況を作る
    const a = acquireWriterLease(dbPath, {
      isProcessAlive: (pid) => {
        if (!swapped && pid === 4242) {
          swapped = true;
          writeFileSync(path, record({ token: 'fresh-holder', pid: process.pid }));
        }
        return false;
      },
    });
    assert.deepEqual(a.ok ? null : a.denial, 'contended');
    assert.equal(JSON.parse(readFileSync(path, 'utf8')).token, 'fresh-holder', '新しい保持者のリースは残る');
    assert.deepEqual(readdirSync(tempRoot).filter((f) => f.includes('.stale-')), []);
  });
});
