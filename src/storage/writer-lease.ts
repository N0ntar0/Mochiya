/**
 * 起動可能ライターのリース（AO-016 R6）。
 *
 * 1 つの SQLite DB に対して「外部プロセスを起動できる（launch-capable）サービス」は同時に 1 つだけにする。サービス内の
 * `RunOperationGate`（R5）はプロセス内の直列化なので、同じ DB を開く別プロセス・別接続のサービスとは協調できない
 * （予約・起動クレーム・取消・再起動照合が互いの途中状態を観測する: R6-1 / R6-2 / R6-4）。これを DB 単位の排他リースで塞ぐ。
 *
 * - 実体は DB の隣のロックファイル（`<dbPath>.writer.lock`）。`O_CREAT|O_EXCL`（`openSync(path, 'wx')`）で作る排他作成なので、
 *   Linux / macOS / Windows ネイティブで同じ意味になる（OS 固有のロック API・ネイティブ依存を使わない）。
 * - 中身は `{ version, token, pid, hostname, startedAt }`（JSON。秘密値は含まない）。保持している間はサービスの生存期間中
 *   ファイルを残し、`release()` で（自分のトークンのときだけ）削除する。
 * - 古いリースの引き継ぎは「記録された pid が**この**ホストで存在しないと証明できる」ときだけ（`process.kill(pid, 0)` が
 *   `ESRCH`）。pid が生きている・別ホストの記録・読めない / 壊れた記録・判定不能はすべて fail-closed（取得失敗）。
 *   `EPERM`（存在するが権限がない）は生存扱い。pid の再利用で生きていると誤判定する側には倒れるが、危険側（二重ライター）には倒れない。
 * - 引き継ぎは「古いファイルを一意名へ rename → 中身が読んだ記録と同じことを確認 → 削除 → `wx` で改めて排他作成」の順で、
 *   複数のプロセスが同時に引き継ぎを試みても、新しい（生きている）リースを消さない。別の（生きた）リースを誤って動かしたと分かれば
 *   リンクで元に戻し、取得失敗にする。
 * - 保持者は `isHeld()` で、いまもファイルに自分のトークンが残っているか（削除・奪取されていないか）を同期で確認できる。
 *   確認できなければ保持していないものとして扱う（fail-closed）。
 */
import { randomBytes } from 'node:crypto';
import { closeSync, fsyncSync, linkSync, openSync, readFileSync, renameSync, unlinkSync, writeSync } from 'node:fs';
import { hostname as osHostname } from 'node:os';

/** ロックファイルの接尾辞（DB パスの隣に作る）。 */
export const WRITER_LEASE_SUFFIX = '.writer.lock';

/** リースの取得に失敗した理由（診断用の固定語彙。入力値を含めない）。 */
export type WriterLeaseDenial = 'held-by-live-process' | 'held-by-other-host' | 'record-unreadable' | 'contended' | 'io-error';

export interface WriterLease {
  /** ロックファイルのパス。 */
  readonly path: string;
  /** いまもこのリースを保持しているか（ファイルに自分のトークンが残っている）。読めなければ false。同期。 */
  isHeld(): boolean;
  /** 保持していれば（自分のトークンのときだけ）ロックファイルを削除する。冪等。 */
  release(): void;
}

export type WriterLeaseAcquisition = { ok: true; lease: WriterLease } | { ok: false; denial: WriterLeaseDenial; path: string };

export interface WriterLeaseOptions {
  /** 記録する pid（既定 `process.pid`）。テスト用。 */
  pid?: number;
  /** 記録するホスト名（既定 `os.hostname()`）。テスト用。 */
  hostname?: string;
  /** pid の生存確認（既定は `process.kill(pid, 0)`。`ESRCH` だけを不在とみなす）。テスト用。 */
  isProcessAlive?: (pid: number) => boolean;
  now?: () => Date;
}

interface LeaseRecord {
  version: 1;
  token: string;
  pid: number;
  hostname: string;
  startedAt: string;
}

/** DB パスに対応するロックファイルのパス。 */
export function writerLeasePath(dbPath: string): string {
  return `${dbPath}${WRITER_LEASE_SUFFIX}`;
}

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

function sleepSync(ms: number): void {
  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
}

function errorCode(error: unknown): string | undefined {
  return (error as NodeJS.ErrnoException | null)?.code;
}

function parseRecord(text: string): LeaseRecord | null {
  let value: unknown;
  try {
    value = JSON.parse(text);
  } catch {
    return null;
  }
  if (typeof value !== 'object' || value === null) return null;
  const r = value as Record<string, unknown>;
  if (r.version !== 1 || typeof r.token !== 'string' || typeof r.pid !== 'number' || typeof r.hostname !== 'string' || typeof r.startedAt !== 'string') return null;
  return { version: 1, token: r.token, pid: r.pid, hostname: r.hostname, startedAt: r.startedAt };
}

type ReadResult = { kind: 'record'; record: LeaseRecord } | { kind: 'missing' } | { kind: 'unreadable' };

/**
 * ロックファイルを読む。作成直後（排他作成と書込みの間）の空・途中のファイルを誤って壊れた記録とみなさないよう、
 * 読めないときは短く待って数回だけ読み直す。それでも読めなければ `unreadable`（fail-closed）。
 */
function readRecord(path: string): ReadResult {
  for (let attempt = 0; attempt < 6; attempt += 1) {
    try {
      const record = parseRecord(readFileSync(path, 'utf8'));
      if (record !== null) return { kind: 'record', record };
    } catch (error) {
      if (errorCode(error) === 'ENOENT') return { kind: 'missing' };
      return { kind: 'unreadable' };
    }
    sleepSync(20);
  }
  return { kind: 'unreadable' };
}

class FileWriterLease implements WriterLease {
  readonly path: string;
  readonly #token: string;
  #released = false;

  constructor(path: string, token: string) {
    this.path = path;
    this.#token = token;
  }

  isHeld(): boolean {
    if (this.#released) return false;
    try {
      return parseRecord(readFileSync(this.path, 'utf8'))?.token === this.#token;
    } catch {
      return false;
    }
  }

  release(): void {
    if (this.#released) return;
    const mine = this.isHeld();
    this.#released = true;
    if (!mine) return;
    try {
      unlinkSync(this.path);
    } catch {
      // すでに無い・消せない場合は、古いリースとして次の起動が（pid 不在を証明して）引き継ぐ
    }
  }
}

/**
 * DB の起動可能ライターのリースを取得する。取得できなければ（他に保持者がいる・判定不能）`ok: false`（例外にしない）。
 * 呼び出し側は、取得できなかったサービスを launch-capable にしない（状態変更ツールを拒否する）。
 */
export function acquireWriterLease(dbPath: string, options: WriterLeaseOptions = {}): WriterLeaseAcquisition {
  const path = writerLeasePath(dbPath);
  const pid = options.pid ?? process.pid;
  const host = options.hostname ?? osHostname();
  const alive = options.isProcessAlive ?? isProcessAlive;
  const now = options.now ?? (() => new Date());
  const token = randomBytes(16).toString('hex');
  const record: LeaseRecord = { version: 1, token, pid, hostname: host, startedAt: now().toISOString() };
  const denied = (denial: WriterLeaseDenial): WriterLeaseAcquisition => ({ ok: false, denial, path });

  // 作成（排他）→ 既存の保持者の判定 → 引き継ぎ → 再作成、を数回まで。無限に引き継ぎ合戦をしない。
  for (let round = 0; round < 3; round += 1) {
    try {
      const fd = openSync(path, 'wx');
      try {
        writeSync(fd, JSON.stringify(record));
        fsyncSync(fd);
      } finally {
        closeSync(fd);
      }
      return { ok: true, lease: new FileWriterLease(path, token) };
    } catch (error) {
      if (errorCode(error) !== 'EEXIST') return denied('io-error');
    }

    const existing = readRecord(path);
    if (existing.kind === 'missing') continue; // 直前に消えた: 作り直す
    if (existing.kind === 'unreadable') return denied('record-unreadable');
    const stale = existing.record;
    if (stale.hostname !== host) return denied('held-by-other-host');
    if (alive(stale.pid)) return denied('held-by-live-process');

    // この記録の pid はこのホストで存在しない（引き継ぎ可能）。一意名へ rename して古い記録そのものであることを確認する。
    const graveyard = `${path}.stale-${randomBytes(6).toString('hex')}`;
    try {
      renameSync(path, graveyard);
    } catch (error) {
      if (errorCode(error) === 'ENOENT') continue;
      return denied('io-error');
    }
    const moved = readRecord(graveyard);
    if (moved.kind === 'record' && moved.record.token === stale.token) {
      try {
        unlinkSync(graveyard);
      } catch {
        // 墓場のファイルが残っても害はない（リースの判定には使わない）
      }
      continue;
    }
    // 読んだ記録と違うファイルを動かしてしまった（並行する別の引き継ぎで新しいリースが作られていた）。元に戻して取得失敗にする。
    try {
      linkSync(graveyard, path);
    } catch {
      // 戻せなければ（すでに別のリースがある）そのまま。動かされた保持者は isHeld() で気づいて書込みを止める
    }
    try {
      unlinkSync(graveyard);
    } catch {
      // 同上
    }
    return denied('contended');
  }
  return denied('contended');
}
