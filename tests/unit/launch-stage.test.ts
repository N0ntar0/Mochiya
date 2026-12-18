/**
 * AO-016 R8-2 単体テスト: 外部起動の段階マーカー（`SqliteStorage.recordIntentStage` / `markLaunchStarted` / `classifyIntentLaunchStage`）。
 *
 * 分類表（`src/storage/launch-stage.ts`）の各行・マーカーのフェンス・冪等・意図の状態による拒否を、実 SQLite の一時ファイルで確認する。
 * 実プロセス・実 CLI は使わない（pid の生存確認は注入）。
 * 実行: node --test tests/unit/launch-stage.test.ts
 */
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { after, describe, it } from 'node:test';
import { SqliteStorage, IntentNotLaunchableError, WriterLeaseLostError, hasLaunchStageSupport } from '../../src/storage/index.ts';
import type { WriterLeaseOptions } from '../../src/storage/index.ts';

const tempRoot = mkdtempSync(join(tmpdir(), 'mochiya ao016 r8 stage '));
after(() => rmSync(tempRoot, { recursive: true, force: true }));
let seq = 0;
const dbPathOf = (): string => join(tempRoot, `db ${(seq += 1)}.sqlite`);

const NOW = '2026-12-18T00:00:00.000Z';
const DEAD: WriterLeaseOptions = { isProcessAlive: () => false };

/** run / task / attempt / `INTENT_RECORDED` の意図を 1 組入れる（ライターとして書く）。 */
function seedIntent(storage: SqliteStorage, n = 1): string {
  const runId = `run-${n}`;
  const taskId = `task-${n}`;
  storage.runs.insert({ runId, status: 'RECEIVED', modifier: 'default', mode: null, policyVersion: 1, catalogVersion: null, replanCount: 0, summary: null, createdAt: NOW, updatedAt: NOW });
  storage.tasks.insert({ taskId, runId, unitId: 'u1', objective: 'o', status: 'PENDING', createdAt: NOW, updatedAt: NOW });
  storage.attempts.insert({
    attemptId: `attempt-${n}`,
    runId,
    taskId,
    ordinal: 1,
    routeId: 'route-a',
    status: 'PLANNED',
    reservationStatus: null,
    failureKind: null,
    internalRetryCount: 0,
    startedAt: null,
    endedAt: null,
  });
  storage.dispatchIntents.insert({
    intentId: `intent-${n}`,
    idempotencyKeyHash: `idk_${String(n).padStart(32, '0')}`,
    runId,
    taskId,
    attemptId: `attempt-${n}`,
    routeId: 'route-a',
    status: 'INTENT_RECORDED',
    externalRunId: null,
    createdAt: NOW,
    updatedAt: NOW,
  });
  return `intent-${n}`;
}

function stage(dbPath: string, intentId: string): Record<string, unknown> | undefined {
  const raw = new DatabaseSync(dbPath, { readOnly: true });
  try {
    const row = raw.prepare('SELECT * FROM dispatch_launch_stages WHERE intent_id = ?').get(intentId);
    return row === undefined ? undefined : { ...row };
  } finally {
    raw.close();
  }
}

describe('段階マーカー: 記録・起動開始マーカー', () => {
  it('SqliteStorage は段階マーカーを扱える。記録は epoch・writer_ref（トークンのハッシュ 16 桁）・時刻だけで、マーカーは未設定から始まる', () => {
    const dbPath = dbPathOf();
    const s = new SqliteStorage({ dbPath, writerLease: {} });
    assert.equal(hasLaunchStageSupport(s), true);
    assert.equal(hasLaunchStageSupport({}), false);
    const intentId = seedIntent(s);
    s.recordIntentStage(intentId, NOW);
    const row = stage(dbPath, intentId);
    assert.deepEqual(Object.keys(row ?? {}).sort(), ['intent_id', 'launch_started_at', 'recorded_at', 'writer_epoch', 'writer_ref']);
    assert.equal(row?.writer_epoch, 1);
    assert.match(String(row?.writer_ref), /^[0-9a-f]{16}$/);
    assert.equal(row?.launch_started_at, null);
    s.close();
  });

  it('markLaunchStarted は冪等（2 回目は最初の時刻を保つ）。意図が INTENT_RECORDED でなくなったら IntentNotLaunchableError で書かない。段階の記録が無くても同様', () => {
    const dbPath = dbPathOf();
    const s = new SqliteStorage({ dbPath, writerLease: {} });
    const intentId = seedIntent(s, 1);
    s.recordIntentStage(intentId, NOW);
    s.markLaunchStarted(intentId, '2026-12-18T00:00:01.000Z');
    s.markLaunchStarted(intentId, '2026-12-18T00:00:09.000Z');
    assert.equal(stage(dbPath, intentId)?.launch_started_at, '2026-12-18T00:00:01.000Z');

    const cancelled = seedIntent(s, 2);
    s.recordIntentStage(cancelled, NOW);
    s.dispatchIntents.updateStatus(cancelled, 'CANCELLED', NOW);
    assert.throws(() => s.markLaunchStarted(cancelled, NOW), (e: Error) => e instanceof IntentNotLaunchableError);
    assert.equal(stage(dbPath, cancelled)?.launch_started_at, null, '取消された意図にマーカーを付けない');

    const noStage = seedIntent(s, 3);
    assert.throws(() => s.markLaunchStarted(noStage, NOW), (e: Error) => e instanceof IntentNotLaunchableError);
    s.close();
  });

  it('フェンス: 引き継がれた旧ライターの recordIntentStage / markLaunchStarted は WriterLeaseLostError で何も書かない（意図が取消されていても、まず喪失で拒否する）', () => {
    const dbPath = dbPathOf();
    const s1 = new SqliteStorage({ dbPath, writerLease: {} });
    const intentId = seedIntent(s1);
    s1.recordIntentStage(intentId, NOW);
    const s2 = new SqliteStorage({ dbPath, writerLease: DEAD });
    assert.equal(s2.writerLease.status, 'held');
    assert.throws(() => s1.markLaunchStarted(intentId, NOW), (e: Error) => e instanceof WriterLeaseLostError);
    assert.equal(stage(dbPath, intentId)?.launch_started_at, null);
    s2.dispatchIntents.updateStatus(intentId, 'CANCELLED', NOW);
    assert.throws(() => s1.markLaunchStarted(intentId, NOW), (e: Error) => e instanceof WriterLeaseLostError, '取消済みでも喪失が先に検出される');
    s1.close();
    s2.close();
  });
});

describe('classifyIntentLaunchStage: 分類表の各行', () => {
  it('段階の記録が無い（旧スキーマ・Controller 直経路）→ unknown', () => {
    const s = new SqliteStorage({ dbPath: dbPathOf(), writerLease: {} });
    const intentId = seedIntent(s);
    assert.equal(s.classifyIntentLaunchStage(intentId), 'unknown');
    s.close();
  });

  it('記録したのが自分（同じライター）でマーカー無し → unknown（未起動と断定しない）', () => {
    const s = new SqliteStorage({ dbPath: dbPathOf(), writerLease: {} });
    const intentId = seedIntent(s);
    s.recordIntentStage(intentId, NOW);
    assert.equal(s.classifyIntentLaunchStage(intentId), 'unknown');
    s.close();
  });

  it('マーカーあり → 誰が見ても launch-started（引き継ぎ後の新ライターも、旧ライターも）', () => {
    const dbPath = dbPathOf();
    const s1 = new SqliteStorage({ dbPath, writerLease: {} });
    const intentId = seedIntent(s1);
    s1.recordIntentStage(intentId, NOW);
    s1.markLaunchStarted(intentId, NOW);
    const s2 = new SqliteStorage({ dbPath, writerLease: DEAD });
    assert.equal(s2.classifyIntentLaunchStage(intentId), 'launch-started');
    assert.equal(s1.classifyIntentLaunchStage(intentId), 'launch-started');
    s1.close();
    s2.close();
  });

  it('別のライターが記録・マーカー無し → いまのライター（リース保持）だけが prior-writer-no-launch と証明できる。旧ライター（リース喪失）は unknown', () => {
    const dbPath = dbPathOf();
    const s1 = new SqliteStorage({ dbPath, writerLease: {} });
    const intentId = seedIntent(s1);
    s1.recordIntentStage(intentId, NOW);
    const s2 = new SqliteStorage({ dbPath, writerLease: DEAD });
    assert.equal(s2.classifyIntentLaunchStage(intentId), 'prior-writer-no-launch');
    assert.equal(s1.classifyIntentLaunchStage(intentId), 'unknown', 'リースを失った旧ライターは断定できない');
    s1.close();
    s2.close();
  });

  it('旧ライターが正常終了（close でリース行が消え、次の epoch が 1 に戻る）しても、トークンのハッシュが違うので別のライターと分かる', () => {
    const dbPath = dbPathOf();
    const s1 = new SqliteStorage({ dbPath, writerLease: {} });
    const intentId = seedIntent(s1);
    s1.recordIntentStage(intentId, NOW);
    s1.close();
    const s2 = new SqliteStorage({ dbPath, writerLease: {} });
    assert.deepEqual(s2.writerLease, { status: 'held', epoch: 1 }, '前提: epoch は 1 に戻る');
    assert.equal(s2.classifyIntentLaunchStage(intentId), 'prior-writer-no-launch');
    s2.close();
  });

  it('リースなしのストレージが記録した意図（epoch 0）は、記録したライターが生きていてもフェンスされないので unknown', () => {
    const dbPath = dbPathOf();
    const plain = new SqliteStorage({ dbPath });
    const intentId = seedIntent(plain);
    plain.recordIntentStage(intentId, NOW);
    assert.equal(stage(dbPath, intentId)?.writer_epoch, 0);
    plain.close();
    const s = new SqliteStorage({ dbPath, writerLease: {} });
    assert.equal(s.classifyIntentLaunchStage(intentId), 'unknown');
    s.close();
  });

  it('リースを取れなかった（読み取り専用の）ストレージは常に unknown', () => {
    const dbPath = dbPathOf();
    const holder = new SqliteStorage({ dbPath, writerLease: {} });
    const intentId = seedIntent(holder);
    holder.recordIntentStage(intentId, NOW);
    const reader = new SqliteStorage({ dbPath, writerLease: {} });
    assert.equal(reader.writerLease.status, 'not-held');
    assert.equal(reader.classifyIntentLaunchStage(intentId), 'unknown');
    reader.close();
    holder.close();
  });
});
