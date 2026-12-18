/**
 * インストール・マニフェスト（AO-014）。インストーラーが作ったファイル・ディレクトリの台帳。
 *
 * - `.mochiya/install-manifest.json` に、インストーラーが「作った（または上書きした）」ファイルの相対パスと SHA-256、
 *   作ったディレクトリを記録する。アンインストールはこの台帳にあって内容が変わっていないものだけを削除する。
 * - 台帳はデータとして信用しない。パスは配置先の許可リスト（Skill 配置先 2 か所・`.mochiya/models.yaml`）に限定し、
 *   `..`・絶対パス・バックスラッシュ・ドライブ指定・空要素を拒否する（改ざんされた台帳で任意のファイルが消えない）。
 *   ただしこの許可リストは「形」の検査にすぎない。退避なしの削除は、インストーラー自身が配布するファイル一覧
 *   （`installer.ts` の信頼する配布リスト）に含まれ、かつ現在の内容が今回の正本から作る配布内容と SHA-256 まで一致するものに限る
 *   （台帳のパス・ハッシュは単独の根拠にしない）。上書きは必ず退避する。
 * - `scripts/` と `src/cli/doctor.ts` が共有するため、`node:` 組み込み・`zod`・`issue-path.ts`（issue パスの伏せ字化）だけに依存する。ホーム配下には触れない。
 */
import { createHash } from 'node:crypto';
import { lstatSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { z } from 'zod';
import { safeIssuePath } from '../../src/core/config/issue-path.ts';

export const MANIFEST_VERSION = 1;
export const MANIFEST_REL = '.mochiya/install-manifest.json';
export const MODELS_REL = '.mochiya/models.yaml';
/** Skill の配置先（プロジェクト／ホームからの相対。`/` 区切り）。 */
export const SKILL_TARGET_DIRS = ['.agents/skills/mochiya', '.claude/skills/mochiya'] as const;
/** マニフェストに載せてよい「作成したディレクトリ」のうち、Skill 配置先の祖先と `.mochiya`。 */
const OWNED_PARENT_DIRS: readonly string[] = ['.agents', '.agents/skills', '.claude', '.claude/skills', '.mochiya'];
const MAX_MANIFEST_BYTES = 1024 * 1024;

export type InstallScope = 'project' | 'global';

/** `/` 区切りの相対パスとして安全か（`..`・絶対・バックスラッシュ・ドライブ指定・空要素・NUL を拒否）。 */
export function isSafeRelPath(rel: string): boolean {
  if (rel === '' || rel.includes('\\') || rel.includes('\0') || rel.startsWith('/')) return false;
  return rel.split('/').every((seg) => seg !== '' && seg !== '.' && seg !== '..' && !/^[A-Za-z]:/.test(seg));
}

/** 台帳に載せてよいファイルか（許可リスト）。 */
export function isOwnedFilePath(scope: InstallScope, rel: string): boolean {
  if (!isSafeRelPath(rel)) return false;
  if (scope === 'project' && rel === MODELS_REL) return true;
  return SKILL_TARGET_DIRS.some((dir) => rel.startsWith(`${dir}/`));
}

/** 台帳に載せてよいディレクトリか（許可リスト）。 */
export function isOwnedDirPath(rel: string): boolean {
  if (!isSafeRelPath(rel)) return false;
  return OWNED_PARENT_DIRS.includes(rel) || SKILL_TARGET_DIRS.some((dir) => rel === dir || rel.startsWith(`${dir}/`));
}

export function sha256Hex(bytes: Uint8Array): string {
  return createHash('sha256').update(bytes).digest('hex');
}

/** `/` 区切りの相対パスを、ルートからの OS のパスへ（Windows の `\` も含め `node:path` で結合する）。 */
export function toNativePath(root: string, rel: string): string {
  return join(root, ...rel.split('/'));
}

const EntrySchema = z.object({ path: z.string(), sha256: z.string().regex(/^[0-9a-f]{64}$/), role: z.enum(['skill', 'config']) }).strict();

export const InstallManifestSchema = z
  .object({
    manifestVersion: z.literal(MANIFEST_VERSION),
    mochiyaVersion: z.string().min(1).max(64),
    scope: z.enum(['project', 'global']),
    createdAt: z.string().min(1).max(40),
    updatedAt: z.string().min(1).max(40),
    entries: z.array(EntrySchema),
    directories: z.array(z.string()),
  })
  .strict()
  .superRefine((m, ctx) => {
    const seen = new Set<string>();
    m.entries.forEach((e, i) => {
      if (!isOwnedFilePath(m.scope, e.path)) {
        ctx.addIssue({ code: z.ZodIssueCode.custom, path: ['entries', i, 'path'], message: 'path is outside the installer-owned allow-list' });
      }
      if (seen.has(e.path)) ctx.addIssue({ code: z.ZodIssueCode.custom, path: ['entries', i, 'path'], message: 'duplicate path' });
      seen.add(e.path);
    });
    m.directories.forEach((d, i) => {
      if (!isOwnedDirPath(d)) ctx.addIssue({ code: z.ZodIssueCode.custom, path: ['directories', i], message: 'directory is outside the installer-owned allow-list' });
    });
  });
export type InstallManifest = z.infer<typeof InstallManifestSchema>;
export type ManifestEntry = InstallManifest['entries'][number];

export type ManifestRead =
  | { state: 'absent' }
  | { state: 'invalid'; reason: string }
  | { state: 'ok'; manifest: InstallManifest };

/** ルートからの相対パスの途中（ルート自身は除く）にシンボリックリンクがあれば、その相対パスを返す。 */
export function symlinkOnPath(root: string, rel: string): string | null {
  const parts = rel.split('/');
  for (let i = 1; i <= parts.length; i += 1) {
    const sub = parts.slice(0, i).join('/');
    try {
      if (lstatSync(toNativePath(root, sub)).isSymbolicLink()) return sub;
    } catch {
      return null; // 以降は存在しない
    }
  }
  return null;
}

/** マニフェストを読む。無い → absent、壊れている・許可リスト外・シンボリックリンク → invalid（内容は報告に含めない）。 */
export function readManifest(root: string): ManifestRead {
  const file = toNativePath(root, MANIFEST_REL);
  // 親（`.mochiya`）がリンクなら、先に拒否する（リンク先に台帳が無くても「未導入」とは扱わない）
  if (symlinkOnPath(root, MANIFEST_REL) !== null) return { state: 'invalid', reason: 'manifest path is a link or not a regular file' };
  let st;
  try {
    st = lstatSync(file);
  } catch {
    return { state: 'absent' };
  }
  if (!st.isFile()) return { state: 'invalid', reason: 'manifest path is a link or not a regular file' };
  if (st.size > MAX_MANIFEST_BYTES) return { state: 'invalid', reason: 'manifest is too large' };
  let raw: unknown;
  try {
    raw = JSON.parse(readFileSync(file, 'utf8'));
  } catch {
    return { state: 'invalid', reason: 'manifest is not valid JSON' };
  }
  const parsed = InstallManifestSchema.safeParse(raw);
  if (!parsed.success) {
    return { state: 'invalid', reason: `manifest schema: ${parsed.error.issues.slice(0, 4).map((i) => `${safeIssuePath(i.path, InstallManifestSchema)}:${i.code}`).join(', ')}` };
  }
  return { state: 'ok', manifest: parsed.data };
}

export type EntryState = 'ok' | 'modified' | 'missing' | 'unsafe';

/** 台帳の 1 件の現状。`unsafe` はシンボリックリンク・通常ファイル以外（触らない）。 */
export function entryState(root: string, entry: ManifestEntry): EntryState {
  if (symlinkOnPath(root, entry.path) !== null) return 'unsafe';
  const file = toNativePath(root, entry.path);
  let st;
  try {
    st = lstatSync(file);
  } catch {
    return 'missing';
  }
  if (!st.isFile()) return 'unsafe';
  return sha256Hex(readFileSync(file)) === entry.sha256 ? 'ok' : 'modified';
}
