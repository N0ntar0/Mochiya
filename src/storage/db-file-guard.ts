/**
 * DB ファイルの別名（ハードリンク）検査（AO-016 R8-1）。
 *
 * 起動可能ライターのリースは DB ファイル自身の 1 行（`writer_lease`）で表すが、同じ DB 本体を**ハードリンク**経由で開く別のプロセスは、
 * パスが違うので `-wal` / `-shm` も別になり（SQLite の WAL は DB のパスから決まる）、それぞれが自分の WAL にリース行を書いて
 * 双方がライターになれてしまう（実機で 2 プロセスの二重ライターを再現）。シンボリックリンクは SQLite が実パスへ解決するので
 * 同じ WAL を共有し、リース行で排他できる。ハードリンクだけは DB 内の行では防げないので、**ファイルシステム側で拒否**する。
 *
 * - リース対象のファイル DB は、本体・`-wal`・`-shm`（存在するもの）の `nlink` がすべて 1 のときだけライターになれる。
 * - 取得時に本体の `(dev, ino)` を記録し、以降の確認（書込みごとのフェンス・外部起動直前の同期ガード）で、`nlink > 1` になった・
 *   入れ替えられた・stat できない場合は保持していないものとして扱う（fail-closed）。
 * - Node の `node:sqlite` は開いた接続の fd を公開しないため、fstat ではなくパスの stat で確認する（同期・1 回あたり最大 3 stat）。
 */
import { statSync } from 'node:fs';
import type { BigIntStats } from 'node:fs';

/** DB 本体の同一性（取得時に記録する）。 */
export interface DbFileIdentity {
  dev: bigint;
  ino: bigint;
}

/** 検査の失敗理由。`hardlinked`: `nlink > 1`。`replaced`: 取得時と別のファイル（入れ替え・削除）。`unreadable`: stat できない。 */
export type DbFileDenial = 'hardlinked' | 'replaced' | 'unreadable';

export type DbFileCheck = { ok: true; identity: DbFileIdentity | null } | { ok: false; reason: DbFileDenial };

const SIDECAR_SUFFIXES = ['-wal', '-shm'] as const;

function statOrNull(path: string): BigIntStats | null | 'error' {
  try {
    return statSync(path, { bigint: true });
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === 'ENOENT' ? null : 'error';
  }
}

/**
 * DB 本体と `-wal` / `-shm` のハードリンクを検査する。`expected` が null（取得前）なら、本体が無くてもよい（新しい DB）。
 * `expected` があれば、本体が同じ `(dev, ino)` のままであることも確認する。
 */
export function checkDbFiles(dbPath: string, expected: DbFileIdentity | null): DbFileCheck {
  const main = statOrNull(dbPath);
  if (main === 'error') return { ok: false, reason: 'unreadable' };
  if (main === null) return expected === null ? { ok: true, identity: null } : { ok: false, reason: 'replaced' };
  if (main.nlink > 1n) return { ok: false, reason: 'hardlinked' };
  if (expected !== null && (main.dev !== expected.dev || main.ino !== expected.ino)) return { ok: false, reason: 'replaced' };
  for (const suffix of SIDECAR_SUFFIXES) {
    const sidecar = statOrNull(`${dbPath}${suffix}`);
    if (sidecar === 'error') return { ok: false, reason: 'unreadable' };
    if (sidecar !== null && sidecar.nlink > 1n) return { ok: false, reason: 'hardlinked' };
  }
  return { ok: true, identity: { dev: main.dev, ino: main.ino } };
}
