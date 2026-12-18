/**
 * Mochiya インストーラーの中核（AO-014）。`scripts/install.ts` から使う。
 *
 * - 単一正本 `skills/mochiya/` を `<root>/.agents/skills/mochiya/` と `<root>/.claude/skills/mochiya/` へ複製する
 *   （シンボリックリンクは使わず通常ファイルとして複製。`scripts/sync-skills.ts` と同じ規則）。プロジェクト内配置では
 *   さらに `<root>/.mochiya/models.yaml`（`config/models.example.yaml` の複製）を、存在しない場合だけ作る。
 * - 既存の別内容のファイルは、差分サマリを示して `yes`（`--yes`）が無ければ上書きせずスキップする。上書きするときは
 *   必ず先に `<file>.bak-<timestamp>` へ退避する。例外: インストーラー自身が書いた内容のまま（台帳の SHA-256 と一致）の
 *   ファイルを新版へ更新するときは、利用者のデータが失われないため退避しない（退避ファイルが Skill ディレクトリに
 *   溜まって doctor の同期検査が「余分なファイル」と報告するのを防ぐ）。
 * - `.mochiya/models.yaml` は利用者の個人設定なので、存在すれば `yes` でも上書きしない。
 * - 台帳 `.mochiya/install-manifest.json` にインストーラーが作ったファイル（SHA-256）とディレクトリを記録し、
 *   アンインストールは台帳にあり内容が変わっていないものだけを削除する。変更済みのファイルは残して報告する。
 * - すべての書込みは `targetRoot` の下だけ。`targetRoot` は呼び出し側が渡す（グローバル導入でもこのモジュールは
 *   ホームを自分では解決しない）。パスは `node:path` で組み立て、シェルは使わない。空白を含むパス・CRLF のファイルでも
 *   バイト単位で複製・比較する。`dryRun` では何も書かない。
 */
import { lstatSync, mkdirSync, readFileSync, readdirSync, rmSync, rmdirSync } from 'node:fs';
import type { Stats } from 'node:fs';
import { join, relative, sep } from 'node:path';
import { backupFile, writeFileAtomic } from '../../src/core/config/migrate.ts';
import {
  MANIFEST_REL,
  MANIFEST_VERSION,
  MODELS_REL,
  SKILL_TARGET_DIRS,
  entryState,
  isOwnedDirPath,
  readManifest,
  sha256Hex,
  symlinkOnPath,
  toNativePath,
} from './install-manifest.ts';
import type { InstallManifest, InstallScope, ManifestEntry } from './install-manifest.ts';

/** 利用者へそのまま見せてよい、固定文言のエラー（値・絶対パスを含めない）。 */
export class InstallError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'InstallError';
  }
}

export interface InstallerOptions {
  /** Mochiya リポジトリのルート（`skills/mochiya/` と `config/` の正本がある場所）。 */
  mochiyaRoot: string;
  /** 配置先のルート（プロジェクトのディレクトリ、またはグローバル導入のホーム）。存在するディレクトリであること。 */
  targetRoot: string;
  scope: InstallScope;
  /** 利用者の明示確認。別内容の既存ファイルの上書き（退避付き）を許す。 */
  yes: boolean;
  /** `true` なら何も書かず、計画だけを返す。 */
  dryRun: boolean;
  now?: () => Date;
}

export interface DiffSummary {
  existingBytes: number;
  incomingBytes: number;
  /** 取り込む内容にだけある行数（行の多重集合差）。 */
  addedLines: number;
  /** 既存の内容にだけある行数。 */
  removedLines: number;
  /** 改行コードの違いだけ（CRLF ⇔ LF）。 */
  lineEndingOnly: boolean;
}

export type InstallActionKind = 'create' | 'update' | 'overwrite' | 'unchanged' | 'conflict' | 'keep' | 'remove-stale' | 'keep-stale';

export interface InstallAction {
  kind: InstallActionKind;
  /** 配置先ルートからの `/` 区切りの相対パス。 */
  path: string;
  /** `conflict` / `overwrite` の差分サマリ。 */
  diff?: DiffSummary;
  /** `overwrite` で退避したファイル名（ディレクトリを含まない）。 */
  backup?: string;
}

export interface InstallResult {
  scope: InstallScope;
  dryRun: boolean;
  actions: InstallAction[];
  /** 確認が無くスキップした別内容の既存ファイル数（`--yes` で上書きできる）。 */
  conflicts: number;
  manifestWritten: boolean;
}

export type UninstallActionKind = 'remove' | 'keep-modified' | 'keep-unsafe' | 'already-absent' | 'remove-dir' | 'keep-dir' | 'remove-manifest';

export interface UninstallAction {
  kind: UninstallActionKind;
  path: string;
}

export interface UninstallResult {
  scope: InstallScope;
  dryRun: boolean;
  /** `false` ならマニフェストが無い（何も入っていない・既に削除済み）。 */
  installed: boolean;
  actions: UninstallAction[];
  /** 変更済み・安全でないため残したファイル数。 */
  kept: number;
}

export interface StatusResult {
  scope: InstallScope;
  manifest: 'absent' | 'invalid' | 'ok';
  reason?: string;
  entries: Array<{ path: string; state: 'ok' | 'modified' | 'missing' | 'unsafe' }>;
  /** 正本と内容が違う・欠けている配置ファイル（再インストールで更新される）。 */
  outdated: string[];
  /** マニフェストが正常で、全ファイルが変更なし・最新である。 */
  ok: boolean;
}

// ---------------------------------------------------------------------------
// 正本の読み込み
// ---------------------------------------------------------------------------

interface DesiredFile {
  path: string;
  bytes: Buffer;
  sha256: string;
  role: ManifestEntry['role'];
}

const ignoredName = (name: string): boolean => name.endsWith(':Zone.Identifier');

/** 正本ディレクトリの通常ファイルを `/` 区切りの相対パスで昇順に列挙する（リンクは `sync-skills.ts` と同様に拒否）。 */
function listSourceFiles(dir: string): string[] {
  const out: string[] = [];
  const walk = (current: string): void => {
    for (const entry of readdirSync(current, { withFileTypes: true })) {
      if (ignoredName(entry.name)) continue;
      const full = join(current, entry.name);
      if (entry.isSymbolicLink()) throw new InstallError('正本にシンボリックリンクが含まれています（複製できません）');
      if (entry.isDirectory()) walk(full);
      else if (entry.isFile()) {
        if (lstatSync(full).nlink > 1) throw new InstallError('正本にハードリンクが含まれています（複製できません）');
        out.push(relative(dir, full).split(sep).join('/'));
      }
    }
  };
  walk(dir);
  return out.sort();
}

function readMochiyaVersion(mochiyaRoot: string): string {
  try {
    const pkg = JSON.parse(readFileSync(join(mochiyaRoot, 'package.json'), 'utf8')) as { version?: unknown };
    return typeof pkg.version === 'string' && pkg.version.length > 0 ? pkg.version.slice(0, 64) : 'unknown';
  } catch {
    return 'unknown';
  }
}

function desiredFiles(opts: InstallerOptions): DesiredFile[] {
  const sourceDir = join(opts.mochiyaRoot, 'skills', 'mochiya');
  let isDir = false;
  try {
    isDir = lstatSync(sourceDir).isDirectory();
  } catch {
    isDir = false;
  }
  if (!isDir) throw new InstallError('正本 skills/mochiya/ が見つかりません');
  const files = listSourceFiles(sourceDir);
  if (!files.includes('SKILL.md')) throw new InstallError('正本に skills/mochiya/SKILL.md がありません');
  const out: DesiredFile[] = [];
  for (const target of SKILL_TARGET_DIRS) {
    for (const file of files) {
      const bytes = readFileSync(join(sourceDir, ...file.split('/')));
      out.push({ path: `${target}/${file}`, bytes, sha256: sha256Hex(bytes), role: 'skill' });
    }
  }
  if (opts.scope === 'project') {
    let bytes: Buffer;
    try {
      bytes = readFileSync(join(opts.mochiyaRoot, 'config', 'models.example.yaml'));
    } catch {
      throw new InstallError('設定テンプレート config/models.example.yaml が見つかりません');
    }
    out.push({ path: MODELS_REL, bytes, sha256: sha256Hex(bytes), role: 'config' });
  }
  return out;
}

// ---------------------------------------------------------------------------
// 差分サマリ
// ---------------------------------------------------------------------------

function splitLines(bytes: Buffer): string[] {
  return bytes.toString('utf8').split(/\r?\n/);
}

/** 行単位の多重集合差による、安価な差分サマリ（大きなファイルでも線形時間）。 */
export function summarizeDiff(existing: Buffer, incoming: Buffer): DiffSummary {
  const a = splitLines(existing);
  const b = splitLines(incoming);
  const count = new Map<string, number>();
  for (const line of a) count.set(line, (count.get(line) ?? 0) + 1);
  let added = 0;
  for (const line of b) {
    const n = count.get(line) ?? 0;
    if (n > 0) count.set(line, n - 1);
    else added += 1;
  }
  let removed = 0;
  for (const n of count.values()) removed += n;
  return {
    existingBytes: existing.length,
    incomingBytes: incoming.length,
    addedLines: added,
    removedLines: removed,
    lineEndingOnly: a.length === b.length && a.every((line, i) => line === b[i]),
  };
}

// ---------------------------------------------------------------------------
// 共通
// ---------------------------------------------------------------------------

function assertRoot(root: string): void {
  let ok = false;
  try {
    ok = lstatSync(root).isDirectory();
  } catch {
    ok = false;
  }
  if (!ok) throw new InstallError('配置先のディレクトリが存在しません');
}

function loadPrevious(opts: InstallerOptions): InstallManifest | null {
  const read = readManifest(opts.targetRoot);
  if (read.state === 'absent') return null;
  if (read.state === 'invalid') {
    throw new InstallError(`既存のインストール台帳 ${MANIFEST_REL} が不正です（${read.reason}）。内容を確認し、不要なら削除してから再実行してください`);
  }
  if (read.manifest.scope !== opts.scope) {
    throw new InstallError(`既存のインストール台帳は別の範囲（${read.manifest.scope}）のものです。--${read.manifest.scope === 'global' ? 'global' : 'project'} を指定してください`);
  }
  return read.manifest;
}

function lstatOrNull(path: string): Stats | null {
  try {
    return lstatSync(path);
  } catch {
    return null;
  }
}

/** 台帳に載せるディレクトリを作る（無かったものだけを `created` へ記録する）。 */
function ensureDir(root: string, rel: string, created: Set<string>): void {
  const parts = rel.split('/');
  for (let i = 1; i <= parts.length; i += 1) {
    const sub = parts.slice(0, i).join('/');
    const native = toNativePath(root, sub);
    if (lstatOrNull(native) === null) {
      mkdirSync(native);
      if (isOwnedDirPath(sub)) created.add(sub);
    }
  }
}

// ---------------------------------------------------------------------------
// install
// ---------------------------------------------------------------------------

interface PlannedWrite extends InstallAction {
  desired?: DesiredFile;
  owned: boolean;
}

function planInstall(opts: InstallerOptions, prev: InstallManifest | null): PlannedWrite[] {
  const prevByPath = new Map((prev?.entries ?? []).map((e) => [e.path, e] as const));
  const desired = desiredFiles(opts);
  const plan: PlannedWrite[] = [];
  for (const file of desired) {
    const link = symlinkOnPath(opts.targetRoot, file.path);
    if (link !== null) throw new InstallError(`配置先の経路にシンボリックリンクがあります: ${link}`);
    const owned = prevByPath.has(file.path);
    const dest = toNativePath(opts.targetRoot, file.path);
    const st = lstatOrNull(dest);
    if (st === null) {
      plan.push({ kind: 'create', path: file.path, desired: file, owned });
      continue;
    }
    if (!st.isFile()) throw new InstallError(`配置先が通常ファイルではありません: ${file.path}`);
    const existing = readFileSync(dest);
    if (file.role === 'config') {
      // 個人設定。存在すれば内容に関わらず上書きしない
      plan.push({ kind: 'keep', path: file.path, desired: file, owned });
    } else if (existing.equals(file.bytes)) {
      plan.push({ kind: 'unchanged', path: file.path, desired: file, owned });
    } else if (prevByPath.get(file.path)?.sha256 === sha256Hex(existing)) {
      plan.push({ kind: 'update', path: file.path, desired: file, owned });
    } else {
      plan.push({ kind: opts.yes ? 'overwrite' : 'conflict', path: file.path, desired: file, owned, diff: summarizeDiff(existing, file.bytes) });
    }
  }
  // 正本から無くなったファイル（以前のインストールが作ったもの）
  const wanted = new Set(desired.map((d) => d.path));
  for (const entry of prev?.entries ?? []) {
    if (wanted.has(entry.path)) continue;
    const state = entryState(opts.targetRoot, entry);
    if (state === 'missing') continue;
    plan.push({ kind: state === 'ok' ? 'remove-stale' : 'keep-stale', path: entry.path, owned: true });
  }
  return plan;
}

const publicAction = ({ kind, path, diff, backup }: PlannedWrite): InstallAction => ({
  kind,
  path,
  ...(diff === undefined ? {} : { diff }),
  ...(backup === undefined ? {} : { backup }),
});

/** インストールする（`dryRun` なら計画だけ）。冪等。 */
export function install(opts: InstallerOptions): InstallResult {
  assertRoot(opts.targetRoot);
  const prev = loadPrevious(opts);
  const plan = planInstall(opts, prev);
  const conflicts = plan.filter((p) => p.kind === 'conflict').length;
  if (opts.dryRun) {
    return { scope: opts.scope, dryRun: true, actions: plan.map(publicAction), conflicts, manifestWritten: false };
  }

  const now = (opts.now ?? (() => new Date()))();
  const entries = new Map<string, ManifestEntry>((prev?.entries ?? []).map((e) => [e.path, e] as const));
  const created = new Set(prev?.directories ?? []);
  let manifestWritten = false;
  const writeManifest = (): void => {
    if (entries.size === 0 && prev === null) return;
    const directories = [...created].filter((d) => lstatOrNull(toNativePath(opts.targetRoot, d)) !== null).sort();
    const manifest: InstallManifest = {
      manifestVersion: MANIFEST_VERSION,
      mochiyaVersion: readMochiyaVersion(opts.mochiyaRoot),
      scope: opts.scope,
      createdAt: prev?.createdAt ?? now.toISOString(),
      updatedAt: now.toISOString(),
      entries: [...entries.values()].sort((a, b) => a.path.localeCompare(b.path)),
      directories,
    };
    ensureDir(opts.targetRoot, '.mochiya', created);
    manifest.directories = [...created].filter((d) => lstatOrNull(toNativePath(opts.targetRoot, d)) !== null).sort();
    writeFileAtomic(toNativePath(opts.targetRoot, MANIFEST_REL), `${JSON.stringify(manifest, null, 2)}\n`);
    manifestWritten = true;
  };

  try {
    for (const item of plan) {
      const dest = toNativePath(opts.targetRoot, item.path);
      const file = item.desired;
      switch (item.kind) {
        case 'create':
        case 'update':
        case 'overwrite': {
          if (file === undefined) break;
          if (item.kind === 'overwrite') item.backup = backupFile(dest, now);
          ensureDir(opts.targetRoot, item.path.slice(0, item.path.lastIndexOf('/')), created);
          writeFileAtomic(dest, file.bytes);
          entries.set(item.path, { path: item.path, sha256: file.sha256, role: file.role });
          break;
        }
        case 'unchanged':
          // インストーラーが以前作ったものだけ台帳に残す（元からあった同一ファイルは所有しない）
          if (file !== undefined && item.owned) entries.set(item.path, { path: item.path, sha256: file.sha256, role: file.role });
          break;
        case 'remove-stale':
          rmSync(dest);
          entries.delete(item.path);
          break;
        case 'keep-stale':
          entries.delete(item.path);
          break;
        default:
          break; // conflict / keep: 何もしない（台帳は以前の記録のまま）
      }
    }
  } finally {
    writeManifest();
  }
  return { scope: opts.scope, dryRun: false, actions: plan.map(publicAction), conflicts, manifestWritten };
}

// ---------------------------------------------------------------------------
// uninstall
// ---------------------------------------------------------------------------

/** アンインストールする（`dryRun` なら計画だけ）。台帳にあり内容が変わっていないファイルだけを削除する。 */
export function uninstall(opts: Pick<InstallerOptions, 'targetRoot' | 'scope' | 'dryRun'>): UninstallResult {
  assertRoot(opts.targetRoot);
  const read = readManifest(opts.targetRoot);
  if (read.state === 'absent') return { scope: opts.scope, dryRun: opts.dryRun, installed: false, actions: [], kept: 0 };
  if (read.state === 'invalid') throw new InstallError(`インストール台帳 ${MANIFEST_REL} が不正です（${read.reason}）。何も削除していません`);
  if (read.manifest.scope !== opts.scope) {
    throw new InstallError(`インストール台帳は別の範囲（${read.manifest.scope}）のものです。--${read.manifest.scope === 'global' ? 'global' : 'project'} を指定してください`);
  }
  const manifest = read.manifest;

  const actions: UninstallAction[] = [];
  const removed = new Set<string>();
  for (const entry of manifest.entries) {
    const state = entryState(opts.targetRoot, entry);
    if (state === 'ok') {
      actions.push({ kind: 'remove', path: entry.path });
      removed.add(entry.path);
    } else if (state === 'modified') actions.push({ kind: 'keep-modified', path: entry.path });
    else if (state === 'unsafe') actions.push({ kind: 'keep-unsafe', path: entry.path });
    else actions.push({ kind: 'already-absent', path: entry.path });
  }
  actions.push({ kind: 'remove-manifest', path: MANIFEST_REL });
  removed.add(MANIFEST_REL);

  // 台帳に記録した（インストーラーが作った）ディレクトリのうち、空になるものだけを深い順に消す
  const dirs = [...manifest.directories].sort((a, b) => b.split('/').length - a.split('/').length);
  for (const dir of dirs) {
    const native = toNativePath(opts.targetRoot, dir);
    const st = lstatOrNull(native);
    if (st === null) continue;
    if (!st.isDirectory() || symlinkOnPath(opts.targetRoot, dir) !== null) {
      actions.push({ kind: 'keep-dir', path: dir });
      continue;
    }
    const empty = readdirSync(native).every((name) => removed.has(`${dir}/${name}`));
    if (empty) {
      actions.push({ kind: 'remove-dir', path: dir });
      removed.add(dir);
    } else actions.push({ kind: 'keep-dir', path: dir });
  }
  const kept = actions.filter((a) => a.kind === 'keep-modified' || a.kind === 'keep-unsafe').length;
  if (opts.dryRun) return { scope: opts.scope, dryRun: true, installed: true, actions, kept };

  for (const action of actions) {
    const native = toNativePath(opts.targetRoot, action.path);
    if (action.kind === 'remove' || action.kind === 'remove-manifest') rmSync(native, { force: true });
    else if (action.kind === 'remove-dir') {
      try {
        rmdirSync(native);
      } catch {
        action.kind = 'keep-dir'; // 実行中に別のファイルが増えた
      }
    }
  }
  return { scope: opts.scope, dryRun: false, installed: true, actions, kept };
}

// ---------------------------------------------------------------------------
// status
// ---------------------------------------------------------------------------

/** 読み取り専用の状態確認。 */
export function status(opts: Pick<InstallerOptions, 'mochiyaRoot' | 'targetRoot' | 'scope'>): StatusResult {
  assertRoot(opts.targetRoot);
  const read = readManifest(opts.targetRoot);
  if (read.state === 'absent') return { scope: opts.scope, manifest: 'absent', entries: [], outdated: [], ok: false };
  if (read.state === 'invalid') return { scope: opts.scope, manifest: 'invalid', reason: read.reason, entries: [], outdated: [], ok: false };
  const entries = read.manifest.entries.map((e) => ({ path: e.path, state: entryState(opts.targetRoot, e) }));
  const outdated: string[] = [];
  for (const file of desiredFiles({ ...opts, yes: false, dryRun: true })) {
    if (file.role !== 'skill') continue;
    const dest = toNativePath(opts.targetRoot, file.path);
    const st = lstatOrNull(dest);
    if (st === null || !st.isFile() || !readFileSync(dest).equals(file.bytes)) outdated.push(file.path);
  }
  return {
    scope: opts.scope,
    manifest: 'ok',
    entries,
    outdated,
    ok: entries.every((e) => e.state === 'ok') && outdated.length === 0 && read.manifest.scope === opts.scope,
  };
}
