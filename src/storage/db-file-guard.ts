/**
 * DB ファイルの別名（ハードリンク）・入れ替え検査（AO-016 R8-1 / R9-1 / R9-2）。
 *
 * 起動可能ライターのリースは DB ファイル自身の 1 行（`writer_lease`）で表すが、同じ DB 本体を**ハードリンク**経由で開く別のプロセスは、
 * パスが違うので `-wal` / `-shm` も別になり（SQLite の WAL は DB のパスから決まる）、それぞれが自分の WAL にリース行を書いて
 * 双方がライターになれてしまう（実機で 2 プロセスの二重ライターを再現）。ハードリンクは DB 内の行では防げないので、
 * **ファイルシステム側で拒否**する。
 *
 * - リース対象のファイル DB は、本体・`-wal`・`-shm`（存在するもの）の `nlink` がすべて 1 のときだけライターになれる。
 * - 取得時に本体の `(dev, ino)` を記録し、以降の確認（書込みごとのフェンス・外部起動直前の同期ガード）で、`nlink > 1` になった・
 *   入れ替えられた・stat できない場合は保持していないものとして扱う（fail-closed）。
 * - R9-1: `-wal` / `-shm` も、一度観測したら `(dev, ino)` を固定する。接続を開いている間、SQLite はこれらを削除しない（最後の
 *   接続を閉じるときだけ消す）ので、固定後に消えた・別のファイルになった場合は、外部で入れ替えられた（別のプロセスが新しい WAL で
 *   ライターになれる状態）とみなして拒否する。
 * - R9-2: 呼出し側は、シンボリックリンクを解決した**実パス**（`resolveDbRealPath`）を渡し、SQLite もその実パスで開く。別名に
 *   `-wal` を付けたパスを検査して、SQLite が実際に使う実体側のサイドカーを見落とすことを防ぐ。
 * - Node の `node:sqlite` は開いた接続の fd を公開しないため、fstat ではなくパスの stat で確認する（同期・1 回あたり最大 3 stat）。
 */
import { lstatSync, realpathSync, statSync } from 'node:fs';
import type { BigIntStats } from 'node:fs';
import { basename, dirname, join, resolve } from 'node:path';

/** 1 ファイルの同一性。 */
export interface FileIdentity {
  dev: bigint;
  ino: bigint;
}

/** DB 本体と、観測済みのサイドカーの同一性（取得時に記録し、観測のたびにサイドカーを追加で固定する）。 */
export interface DbFileIdentity extends FileIdentity {
  sidecars: Partial<Record<SidecarSuffix, FileIdentity>>;
}

/** 検査の失敗理由。`hardlinked`: `nlink > 1`。`replaced`: 取得時と別のファイル（入れ替え・削除）。`unreadable`: stat できない。 */
export type DbFileDenial = 'hardlinked' | 'replaced' | 'unreadable';

export type DbFileCheck = { ok: true; identity: DbFileIdentity | null } | { ok: false; reason: DbFileDenial };

const SIDECAR_SUFFIXES = ['-wal', '-shm'] as const;
type SidecarSuffix = (typeof SIDECAR_SUFFIXES)[number];

function statOrNull(path: string): BigIntStats | null | 'error' {
  try {
    return statSync(path, { bigint: true });
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === 'ENOENT' ? null : 'error';
  }
}

function isSymbolicLink(path: string): boolean {
  try {
    return lstatSync(path).isSymbolicLink();
  } catch {
    return false;
  }
}

/** `resolveDbRealPath` の結果。`unresolvedSymlink` が true なら、そのパスではリースを取らない（R10-1 / R11-1）。 */
export interface ResolvedDbPath {
  path: string;
  /** 実パスに解決できず、かつ最後の要素がシンボリックリンクだった（リンク先が未作成など）。 */
  unresolvedSymlink: boolean;
}

/**
 * DB のパスからシンボリックリンクを解決した実パスを返す（R9-2）。DB 本体がまだ無ければ、親ディレクトリの実パスとファイル名から作る。
 * 解決できない場合（親ディレクトリも無い等）は絶対パスをそのまま返し、以降の検査・SQLite の open に任せる。
 *
 * 実パスに解決できなかったのに最後の要素がシンボリックリンクなら（リンク先が未作成の dangling など）、`unresolvedSymlink: true` を返す。
 * 判定は**解決に失敗したこの時点の 1 回**で確定させる（R11-1）。後から dangling かを調べ直すと、その間に別のプロセスがリンク先を
 * 作った場合に判定が変わり、監視対象が別名のまま固定されて実体側のサイドカーを見落とすため。リンク先の状態にかかわらず拒否する。
 */
export function resolveDbRealPath(dbPath: string): ResolvedDbPath {
  const absolute = resolve(dbPath);
  try {
    return { path: realpathSync(absolute), unresolvedSymlink: false };
  } catch {
    if (isSymbolicLink(absolute)) return { path: absolute, unresolvedSymlink: true };
    try {
      return { path: join(realpathSync(dirname(absolute)), basename(absolute)), unresolvedSymlink: false };
    } catch {
      return { path: absolute, unresolvedSymlink: false };
    }
  }
}

/**
 * DB 本体と `-wal` / `-shm` のハードリンク・入れ替えを検査する。`expected` が null（取得前）なら、本体が無くてもよい（新しい DB）。
 * `expected` があれば、本体が同じ `(dev, ino)` のままで、固定済みのサイドカーが消えず同じファイルのままであることも確認する。
 * 成功時に返す `identity` は、今回初めて観測したサイドカーを追加で固定したもの（呼出し側が保持し直す）。
 */
export function checkDbFiles(dbPath: string, expected: DbFileIdentity | null): DbFileCheck {
  const main = statOrNull(dbPath);
  if (main === 'error') return { ok: false, reason: 'unreadable' };
  if (main === null) {
    // R10-1: リンク先がまだ無いシンボリックリンク（dangling）は、SQLite がリンク先に新しい DB を作る一方で検査は別名側を見続けるので拒否する
    if (isSymbolicLink(dbPath)) return { ok: false, reason: 'unreadable' };
    return expected === null ? { ok: true, identity: null } : { ok: false, reason: 'replaced' };
  }
  if (main.nlink > 1n) return { ok: false, reason: 'hardlinked' };
  if (expected !== null && (main.dev !== expected.dev || main.ino !== expected.ino)) return { ok: false, reason: 'replaced' };
  const sidecars: Partial<Record<SidecarSuffix, FileIdentity>> = { ...(expected?.sidecars ?? {}) };
  for (const suffix of SIDECAR_SUFFIXES) {
    const sidecar = statOrNull(`${dbPath}${suffix}`);
    if (sidecar === 'error') return { ok: false, reason: 'unreadable' };
    const pinned = expected?.sidecars[suffix];
    if (sidecar === null) {
      if (pinned !== undefined) return { ok: false, reason: 'replaced' };
      continue;
    }
    if (sidecar.nlink > 1n) return { ok: false, reason: 'hardlinked' };
    if (pinned !== undefined && (sidecar.dev !== pinned.dev || sidecar.ino !== pinned.ino)) return { ok: false, reason: 'replaced' };
    sidecars[suffix] = { dev: sidecar.dev, ino: sidecar.ino };
  }
  return { ok: true, identity: { dev: main.dev, ino: main.ino, sidecars } };
}
