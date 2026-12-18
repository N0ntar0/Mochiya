/**
 * 起動可能ライターの DB 内フェンス付きリース（AO-016 R7）。
 *
 * 1 つの SQLite DB に対して「外部プロセスを起動できる（launch-capable）サービス」は同時に 1 つだけにする。リースは**DB ファイル自身の
 * 1 行**（`writer_lease`）で表す。ロックファイルのようにパスで識別しないので、シンボリックリンクなど同じ DB を指す別名はすべて同じ
 * リースを見る（R7-2）。**ハードリンクだけは別の WAL になり行で排他できない**ので、DB 本体・`-wal`・`-shm` の `nlink > 1` を
 * ファイルシステム側で拒否する（R8-1、`db-file-guard.ts`）。
 *
 * - 取得は `BEGIN IMMEDIATE` の中で行う。行が無ければ `epoch = 1` で作る。行があり、その所有者が**この**ホストで存在しないと
 *   証明できる（`process.kill(pid, 0)` が `ESRCH`）ときだけ、新しい所有者トークンと `epoch = epoch + 1` で引き継ぐ。それ以外
 *   （生きている・別ホスト・判定不能）は取得失敗（fail-closed）。`EPERM`（存在するが権限がない）は生存扱い。
 * - **フェンス**: ライター（リースを取得した `SqliteStorage`）は、書込みトランザクションごとに最初の書込みの前に、同じトランザクション内で
 *   `owner_token = 自分 AND epoch = 自分の epoch` を確認する（`SqliteStorage` が一括で行う）。引き継ぎは epoch を進めるので、
 *   古い所有者の以降の書込みはすべて `WriterLeaseLostError` で巻き戻される（部分書込みなし）。
 * - 解放は `close()` で、自分のトークンのときだけ行を削除する。
 * - ホスト名は個人情報になり得るので、ハッシュ（先頭 16 桁）だけを保存する。
 */
import { createHash, randomBytes } from 'node:crypto';
import { hostname as osHostname } from 'node:os';
import type { DatabaseSync } from 'node:sqlite';

/** リースの取得に失敗した理由（診断用の固定語彙。入力値を含めない）。 */
export type WriterLeaseDenial = 'held-by-live-process' | 'held-by-other-host' | 'record-unreadable' | 'io-error' | 'db-hardlinked';

/** リースを保持しない（取得できなかった）ストレージで書込みを試みた。固定の拒否コード。 */
export const WRITER_LEASE_HELD_CODE = 'writer-lease-held';

/** リースを失った（引き継がれた・行が消された）ストレージで書込みを試みた。固定の拒否コード。 */
export const WRITER_LEASE_LOST_CODE = 'writer-lease-lost';

/** リースを保持しないストレージへの書込み（何も書かない）。メッセージに入力値を含めない。 */
export class WriterLeaseNotHeldError extends Error {
  readonly code = WRITER_LEASE_HELD_CODE;

  constructor() {
    super(WRITER_LEASE_HELD_CODE);
    this.name = 'WriterLeaseNotHeldError';
  }
}

/** フェンスの確認に失敗した（リースを失った）書込み。トランザクションは巻き戻され、何も書かれない。 */
export class WriterLeaseLostError extends Error {
  readonly code = WRITER_LEASE_LOST_CODE;

  constructor() {
    super(WRITER_LEASE_LOST_CODE);
    this.name = 'WriterLeaseLostError';
  }
}

export interface WriterLeaseOptions {
  /** 記録する pid（既定 `process.pid`）。テスト用。 */
  pid?: number;
  /** ホスト名（既定 `os.hostname()`）。保存するのはハッシュだけ。テスト用。 */
  hostname?: string;
  /** pid の生存確認（既定は `process.kill(pid, 0)`。`ESRCH` だけを不在とみなす）。テスト用。 */
  isProcessAlive?: (pid: number) => boolean;
  now?: () => Date;
}

/** リースの状態。`not-required`: リースを要求していない（`:memory:`・従来の非ライブ構成）。 */
export type WriterLeaseState =
  | { status: 'held'; epoch: number }
  | { status: 'not-required' }
  | { status: 'not-held'; denial: WriterLeaseDenial };

/** `:memory:`・空のパスはファイルが無いので、リースの対象外。 */
export function dbNeedsWriterLease(dbPath: string): boolean {
  return dbPath !== '' && dbPath !== ':memory:';
}

/** pid が存在するか。不在と証明できる（`ESRCH`）ときだけ false。不正な pid は証明できないので生存扱い（`kill(0)` は使わない）。 */
export function isProcessAlive(pid: number): boolean {
  if (!Number.isInteger(pid) || pid <= 0) return true;
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return (error as NodeJS.ErrnoException).code !== 'ESRCH';
  }
}

/** ホスト名の識別子（SHA-256 の先頭 16 桁）。ホスト名そのものは DB に残さない。 */
export function hostIdentity(hostname: string): string {
  return createHash('sha256').update(hostname).digest('hex').slice(0, 16);
}

/**
 * リースを取得する。**呼び出し側が `BEGIN IMMEDIATE` の中で呼ぶ**（判定と書込みの間に他者が割り込まない）。
 * 取得できないときは何も書かない。`writer_lease` テーブルが無ければ（新しい DB・旧スキーマ）保持者はいないので取得できる
 * （行の書込みは、スキーマ作成の後に `writeLease` で行う）。
 */
export function decideLease(
  db: DatabaseSync,
  options: WriterLeaseOptions,
): { ok: true; epoch: number } | { ok: false; denial: WriterLeaseDenial } {
  const alive = options.isProcessAlive ?? isProcessAlive;
  const host = hostIdentity(options.hostname ?? osHostname());
  const hasTable = db.prepare("SELECT 1 AS found FROM sqlite_master WHERE type = 'table' AND name = 'writer_lease'").get() !== undefined;
  if (!hasTable) return { ok: true, epoch: 1 };
  const row = db.prepare('SELECT owner_token, epoch, pid, host_hash FROM writer_lease WHERE id = 1').get();
  if (row === undefined) return { ok: true, epoch: 1 };
  if (
    typeof row.owner_token !== 'string' ||
    typeof row.epoch !== 'number' ||
    !Number.isInteger(row.epoch) ||
    typeof row.pid !== 'number' ||
    typeof row.host_hash !== 'string'
  ) {
    return { ok: false, denial: 'record-unreadable' };
  }
  if (row.host_hash !== host) return { ok: false, denial: 'held-by-other-host' };
  if (alive(row.pid)) return { ok: false, denial: 'held-by-live-process' };
  return { ok: true, epoch: row.epoch + 1 };
}

/** 決定したリースを書く（行が無ければ作り、引き継ぎなら所有者・epoch を置き換える）。`BEGIN IMMEDIATE` の中で `decideLease` の直後に呼ぶ。 */
export function writeLease(db: DatabaseSync, epoch: number, options: WriterLeaseOptions): string {
  const token = randomBytes(16).toString('hex');
  const pid = options.pid ?? process.pid;
  const host = hostIdentity(options.hostname ?? osHostname());
  const at = (options.now ?? (() => new Date()))().toISOString();
  db.prepare(
    `INSERT INTO writer_lease (id, owner_token, epoch, pid, host_hash, acquired_at) VALUES (1, ?, ?, ?, ?, ?)
     ON CONFLICT(id) DO UPDATE SET owner_token = excluded.owner_token, epoch = excluded.epoch, pid = excluded.pid,
       host_hash = excluded.host_hash, acquired_at = excluded.acquired_at`,
  ).run(token, epoch, pid, host, at);
  return token;
}

/** いまの行が自分（トークンと epoch の両方）のものか。フェンスと `isHeld` が使う。 */
export function leaseMatches(db: DatabaseSync, token: string, epoch: number): boolean {
  return db.prepare('SELECT 1 AS found FROM writer_lease WHERE id = 1 AND owner_token = ? AND epoch = ?').get(token, epoch) !== undefined;
}

/** 自分のトークンのときだけ行を削除する（冪等）。 */
export function deleteLease(db: DatabaseSync, token: string): void {
  db.prepare('DELETE FROM writer_lease WHERE id = 1 AND owner_token = ?').run(token);
}
