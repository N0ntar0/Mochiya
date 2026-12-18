/**
 * 設定ファイルの版検出・移行・後方互換チェック（AO-014）。
 *
 * - 対象は `models.yaml`（`schemaVersion`、任意）と `policies.yaml`（`policyVersion`、必須）。版が無いファイルには現行版を書き足す。
 * - 既知の改名（例: `suitabilityPriors` の `docs` → `documentation`、`chore` → `ops`）だけを機械的に直す。
 *   未知のキー・衝突・新しすぎる版は「未解決」として報告するだけで、推測して書き換えない。
 * - 既定は dry-run（何も書かない）。`write: true` のときだけ、元ファイルを `<file>.bak-<timestamp>` へ退避してから
 *   一時ファイル + rename で原子的に書き換える。書き換えは YAML の再出力ではなく、構文木の位置情報に基づく最小限の
 *   テキスト置換（キー名の置換・版の 1 行追加）なので、コメント・空行・インデント・フロー記法・改行コード（CRLF）を保つ。
 * - 報告には設定値を含めない（パス・規則名・Zod の issue コードだけ）。秘密値を設定に書いてしまった場合も出力へ漏らさない。
 * - ホーム配下には触れない。対象ファイルは呼び出し側が明示したものだけ。
 */
import { chmodSync, copyFileSync, constants, existsSync, lstatSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { basename } from 'node:path';
import { parseDocument, isMap, isScalar, isSeq } from 'yaml';
import type { YAMLMap } from 'yaml';
import { safeIssuePath } from './issue-path.ts';
import {
  CURRENT_POLICY_VERSION,
  MODELS_SCHEMA_VERSION,
  ModelsConfigSchema,
  PolicyConfigBaseSchema,
  PolicyConfigSchema,
  TaskKindSchema,
} from '../contracts/schemas.ts';

export type MigratableConfigKind = 'models' | 'policy';

/** `suitabilityPriors` の既知の旧キー → 現行の `TaskKind`。ここに無い未知キーは推測せず報告する。 */
export const SUITABILITY_PRIOR_RENAMES: Readonly<Record<string, string>> = Object.freeze({
  docs: 'documentation',
  chore: 'ops',
});

/** 移行ツールが 1 件適用する（または適用できる）変更。値は含めない。 */
export interface MigrationChange {
  rule: 'add-schema-version' | 'add-policy-version' | 'rename-suitability-prior';
  /** 設定内のパス（例: `profiles.2.suitabilityPriors.docs`）。 */
  path: string;
  detail: string;
}

/** 機械的に直せない項目。`blocking` は移行そのものを止める（書込みもしない）。 */
export interface MigrationFinding {
  rule: 'invalid-yaml' | 'root-not-mapping' | 'newer-version' | 'invalid-version' | 'unknown-key' | 'unknown-task-kind' | 'rename-conflict';
  path: string;
  detail: string;
  blocking: boolean;
}

export interface MigrationReport {
  kind: MigratableConfigKind;
  /** ファイルに書かれていた版。無い・不正なら `null`。 */
  fromVersion: number | null;
  /** 移行後の版（現行版）。 */
  toVersion: number;
  versionSource: 'explicit' | 'absent' | 'invalid';
  changes: MigrationChange[];
  unresolved: MigrationFinding[];
  /** 移行後の内容が現行スキーマで読めるか。 */
  valid: boolean;
  /** スキーマ検証の issue（`path:code`。値は含めない）。 */
  issues: string[];
  /** 適用できる変更がある（= 移行すると中身が変わる）。 */
  needsMigration: boolean;
  /** 未解決が無く、移行後に読める。 */
  ok: boolean;
  /** 移行後の全文（変更が無ければ入力と同じ）。報告の JSON には含めない。 */
  output: string;
}

const CURRENT_VERSION: Record<MigratableConfigKind, number> = {
  models: MODELS_SCHEMA_VERSION,
  policy: CURRENT_POLICY_VERSION,
};
const VERSION_KEY: Record<MigratableConfigKind, 'schemaVersion' | 'policyVersion'> = {
  models: 'schemaVersion',
  policy: 'policyVersion',
};

function knownTopLevelKeys(kind: MigratableConfigKind): ReadonlySet<string> {
  return new Set(Object.keys(kind === 'models' ? ModelsConfigSchema.innerType().shape : PolicyConfigBaseSchema.shape));
}

/** YAML のマッピングから、文字列キーのペアを返す（キーがスカラーでないものは対象外）。 */
function stringKeyedPairs(map: YAMLMap): Array<{ key: string; pair: YAMLMap['items'][number] }> {
  const out: Array<{ key: string; pair: YAMLMap['items'][number] }> = [];
  for (const pair of map.items) {
    if (isScalar(pair.key) && typeof pair.key.value === 'string') out.push({ key: pair.key.value, pair });
  }
  return out;
}

function detectVersion(
  root: YAMLMap,
  kind: MigratableConfigKind,
): { fromVersion: number | null; source: MigrationReport['versionSource']; finding: MigrationFinding | null } {
  const key = VERSION_KEY[kind];
  const node = root.get(key, true);
  if (node === undefined) return { fromVersion: null, source: 'absent', finding: null };
  const value = isScalar(node) ? node.value : undefined;
  if (typeof value !== 'number' || !Number.isInteger(value) || value < 1) {
    return {
      fromVersion: null,
      source: 'invalid',
      finding: { rule: 'invalid-version', path: key, detail: `${key} must be a positive integer`, blocking: true },
    };
  }
  if (value > CURRENT_VERSION[kind]) {
    return {
      fromVersion: value,
      source: 'explicit',
      finding: {
        rule: 'newer-version',
        path: key,
        detail: `${key} ${value} is newer than the supported version ${CURRENT_VERSION[kind]} (upgrade Mochiya; nothing was changed)`,
        blocking: true,
      },
    };
  }
  return { fromVersion: value, source: 'explicit', finding: null };
}

/** テキストの置換 1 件（構文木の位置情報から作る。`start` 〜 `end` を `text` に置き換える）。 */
interface TextEdit {
  start: number;
  end: number;
  text: string;
}

/**
 * 版を最初のキーの直前へ追加する編集を作る。最初のキーに隣接するコメント行（空行を挟まない）の前へ入れるので、
 * ファイル先頭の説明コメントや、最初のキーの見出しコメントを分断しない。
 */
function versionInsertion(text: string, root: YAMLMap, kind: MigratableConfigKind): TextEdit | null {
  const first = root.items[0];
  const keyStart = first !== undefined && isScalar(first.key) ? first.key.range?.[0] : undefined;
  if (keyStart === undefined) return null;
  // ルートのマッピング全体が字下げされていても、最初のキーと同じ字下げで挿入する（桁 0 に入れると構文エラーになる）
  const indent = text.slice(text.lastIndexOf('\n', keyStart - 1) + 1).match(/^ */)?.[0] ?? '';
  let lineStart = text.lastIndexOf('\n', keyStart - 1) + 1;
  while (lineStart > 0) {
    const prevStart = text.lastIndexOf('\n', lineStart - 2) + 1;
    if (!/^\s*#/.test(text.slice(prevStart, lineStart))) break;
    lineStart = prevStart;
  }
  if (lineStart === 0 && text.charCodeAt(0) === 0xfeff) lineStart = 1; // BOM の前へ入れない（キー名の一部になってしまう）
  const eol = text.includes('\r\n') ? '\r\n' : '\n';
  return { start: lineStart, end: lineStart, text: `${indent}${VERSION_KEY[kind]}: ${CURRENT_VERSION[kind]}${eol}` };
}

function collectModelsRenames(text: string, root: YAMLMap, changes: MigrationChange[], unresolved: MigrationFinding[], edits: TextEdit[]): void {
  const profiles = root.get('profiles', true);
  if (!isSeq(profiles)) return;
  profiles.items.forEach((profile, index) => {
    if (!isMap(profile)) return;
    const priors = profile.get('suitabilityPriors', true);
    if (!isMap(priors)) return;
    const base = `profiles.${index}.suitabilityPriors`;
    const present = new Set(stringKeyedPairs(priors).map((p) => p.key));
    for (const { key, pair } of stringKeyedPairs(priors)) {
      const renamed = Object.hasOwn(SUITABILITY_PRIOR_RENAMES, key) ? SUITABILITY_PRIOR_RENAMES[key] : undefined;
      if (renamed !== undefined) {
        if (present.has(renamed)) {
          unresolved.push({
            rule: 'rename-conflict',
            path: `${base}.${key}`,
            detail: `both '${key}' and '${renamed}' are present; merge them by hand`,
            blocking: false,
          });
        } else if (isScalar(pair.key) && pair.key.range != null) {
          const [start, end] = pair.key.range;
          const quote = /^["']/.test(text.slice(start, end)) ? text.charAt(start) : '';
          edits.push({ start, end, text: `${quote}${renamed}${quote}` });
          changes.push({ rule: 'rename-suitability-prior', path: `${base}.${key}`, detail: `rename key '${key}' -> '${renamed}'` });
        }
        continue;
      }
      if (!TaskKindSchema.safeParse(key).success) {
        unresolved.push({
          rule: 'unknown-task-kind',
          path: `${base}.${key}`,
          detail: `'${key}' is not a TaskKind (${TaskKindSchema.options.join(' | ')}); not guessed`,
          blocking: false,
        });
      }
    }
  });
}

function issuesOf(error: { issues: ReadonlyArray<{ path: ReadonlyArray<string | number>; code: string }> }, schema: object): string[] {
  return error.issues.map((i) => `${safeIssuePath(i.path, schema)}:${i.code}`);
}

function failed(kind: MigratableConfigKind, finding: MigrationFinding, text: string): MigrationReport {
  return {
    kind,
    fromVersion: null,
    toVersion: CURRENT_VERSION[kind],
    versionSource: 'invalid',
    changes: [],
    unresolved: [finding],
    valid: false,
    issues: [],
    needsMigration: false,
    ok: false,
    output: text,
  };
}

/**
 * 設定の全文を解析し、移行後の全文と報告を返す（副作用なし）。
 * 構文エラー・ルートがマッピングでない・版が新しすぎる／不正なものは `blocking` の未解決として返し、本文は変更しない。
 */
export function migrateConfigText(kind: MigratableConfigKind, text: string): MigrationReport {
  const doc = parseDocument(text, { prettyErrors: false });
  if (doc.errors.length > 0) {
    return failed(kind, { rule: 'invalid-yaml', path: '(root)', detail: `YAML syntax error (${doc.errors[0]?.code ?? 'unknown'})`, blocking: true }, text);
  }
  const root = doc.contents;
  if (!isMap(root)) {
    return failed(kind, { rule: 'root-not-mapping', path: '(root)', detail: 'the top level must be a mapping', blocking: true }, text);
  }

  if (root.flow === true) {
    return failed(kind, { rule: 'root-not-mapping', path: '(root)', detail: 'a flow-style ({ ... }) top level is not supported; use a block mapping', blocking: true }, text);
  }

  const changes: MigrationChange[] = [];
  const unresolved: MigrationFinding[] = [];
  const edits: TextEdit[] = [];
  const version = detectVersion(root, kind);
  if (version.finding !== null) unresolved.push(version.finding);
  const blocked = version.finding?.blocking === true;

  if (!blocked) {
    const known = knownTopLevelKeys(kind);
    for (const { key } of stringKeyedPairs(root)) {
      if (!known.has(key)) {
        unresolved.push({ rule: 'unknown-key', path: key, detail: `unknown top-level key '${key}'; not guessed`, blocking: false });
      }
    }
    const insertion = version.source === 'absent' ? versionInsertion(text, root, kind) : null;
    if (insertion !== null) {
      edits.push(insertion);
      changes.push({
        rule: kind === 'models' ? 'add-schema-version' : 'add-policy-version',
        path: VERSION_KEY[kind],
        detail: `add ${VERSION_KEY[kind]}: ${CURRENT_VERSION[kind]}`,
      });
    }
    if (kind === 'models') collectModelsRenames(text, root, changes, unresolved, edits);
  }

  // 後ろの編集から適用して、前の編集の位置をずらさない
  let output = text;
  for (const edit of [...edits].sort((a, b) => b.start - a.start)) {
    output = `${output.slice(0, edit.start)}${edit.text}${output.slice(edit.end)}`;
  }

  // 移行後の内容で検証する（ブロック時は元の内容で検証し、読めないことを示す）。
  // 位置情報に基づくテキスト編集の結果が YAML として壊れていたら、書き込めないよう blocking にする
  const outDoc = blocked ? null : parseDocument(output, { prettyErrors: false });
  if (outDoc !== null && outDoc.errors.length > 0) {
    unresolved.push({
      rule: 'invalid-yaml',
      path: '(root)',
      detail: `the migrated text is not valid YAML (${outDoc.errors[0]?.code ?? 'unknown'}); nothing is written`,
      blocking: true,
    });
    output = text;
  }
  const parsed = blocked || outDoc === null || outDoc.errors.length > 0 ? null : outDoc.toJS();
  const result = blocked || (outDoc?.errors.length ?? 0) > 0
    ? { valid: false, issues: [] as string[] }
    : (() => {
        const schema = kind === 'models' ? ModelsConfigSchema : PolicyConfigSchema;
        const r = schema.safeParse(parsed);
        return r.success ? { valid: true, issues: [] as string[] } : { valid: false, issues: issuesOf(r.error, schema) };
      })();

  return {
    kind,
    fromVersion: version.fromVersion,
    toVersion: CURRENT_VERSION[kind],
    versionSource: version.source,
    changes,
    unresolved,
    valid: result.valid,
    issues: result.issues,
    needsMigration: changes.length > 0,
    ok: unresolved.length === 0 && result.valid,
    output,
  };
}

// ---------------------------------------------------------------------------
// ファイル書込み（バックアップ + 原子的置換）
// ---------------------------------------------------------------------------

/** `20261219T031500Z` 形式（コロンを含まないので Windows のファイル名にも使える）。 */
export function backupTimestamp(now: Date): string {
  return now.toISOString().replace(/\.\d+Z$/, 'Z').replace(/[-:]/g, '');
}

/**
 * `<file>.bak-<timestamp>` へコピーして退避する（同名があれば `-1`, `-2` … を付け、既存の退避を上書きしない）。
 * 返り値は退避先の相対名（ファイル名部分のみ）。
 */
export function backupFile(file: string, now: Date): string {
  const base = `${file}.bak-${backupTimestamp(now)}`;
  for (let n = 0; ; n += 1) {
    const dest = n === 0 ? base : `${base}-${n}`;
    try {
      copyFileSync(file, dest, constants.COPYFILE_EXCL);
      return basename(dest);
    } catch (error) {
      if ((error as { code?: string }).code !== 'EEXIST') throw error;
    }
  }
}

/** 設定の書込み先が通常ファイルではない（シンボリックリンク・ディレクトリ等）。何も書かずに中断する。 */
export class NotRegularFileError extends Error {
  readonly code = 'ENOTREGULAR';
  constructor() {
    super('the target is not a regular file (symbolic link or special file); nothing was written');
    this.name = 'NotRegularFileError';
  }
}

/**
 * 書込み先の現在のパーミッション。存在しなければ `null`。通常ファイル以外（リンク含む）は `NotRegularFileError`、
 * ENOENT 以外の `lstat` 失敗はそのまま投げる（リンクを 0644 の通常ファイルで置き換えたり、状態不明のまま書いたりしない）。
 */
function regularFileMode(file: string): number | null {
  let st;
  try {
    st = lstatSync(file);
  } catch (error) {
    if ((error as { code?: string }).code === 'ENOENT') return null;
    throw error;
  }
  if (!st.isFile()) throw new NotRegularFileError();
  return st.mode & 0o7777;
}

/**
 * 一時ファイルへ書いてから rename する（途中で落ちても元ファイルを壊さない。ハードリンクも共有 inode を書き換えない）。
 * 既存ファイルを置き換えるときは、一時ファイルを 0600 で作り、元のパーミッションへ合わせてから rename する
 * （0600 の個人設定が 0644 に広がらない）。新規ファイルは通常の既定（umask 適用）。
 */
export function writeFileAtomic(file: string, data: string | Uint8Array): void {
  const temp = `${file}.tmp-${process.pid}-${Math.random().toString(36).slice(2, 8)}`;
  try {
    // 既存の置換先が通常ファイルでなければ（シンボリックリンク等）、置き換えない。ENOENT 以外の stat 失敗は中断する
    const originalMode = regularFileMode(file);
    if (originalMode === null) writeFileSync(temp, data, { flag: 'wx' });
    else {
      writeFileSync(temp, data, { flag: 'wx', mode: 0o600 });
      if (process.platform !== 'win32') chmodSync(temp, originalMode);
    }
    renameSync(temp, file);
  } catch (error) {
    if (existsSync(temp)) rmSync(temp, { force: true });
    throw error;
  }
}

export interface MigrateFileOptions {
  /** `true` のときだけ書き込む（既定は dry-run）。 */
  write?: boolean;
  now?: () => Date;
}

export interface MigrateFileResult extends MigrationReport {
  written: boolean;
  /** 退避ファイル名（`<名>.bak-<timestamp>`。書き込んだときだけ）。 */
  backup: string | null;
}

/**
 * 設定ファイルを移行する。`write` が偽なら読み取りのみ。変更があり、ブロックする未解決が無いときだけ、
 * 先にバックアップを取ってから原子的に書き換える。未解決（未知キー等）が残っていても、確定している変更は適用する。
 */
export function migrateConfigFile(kind: MigratableConfigKind, file: string, options: MigrateFileOptions = {}): MigrateFileResult {
  // 書込みを求められたときは、読む前（バックアップ・書込みより前）に、リンク・通常ファイル以外を拒否する
  if (options.write === true) regularFileMode(file);
  const report = migrateConfigText(kind, readFileSync(file, 'utf8'));
  const blocking = report.unresolved.some((u) => u.blocking);
  if (options.write !== true || !report.needsMigration || blocking) return { ...report, written: false, backup: null };
  const backup = backupFile(file, (options.now ?? (() => new Date()))());
  writeFileAtomic(file, report.output);
  return { ...report, written: true, backup };
}

/** 報告から全文（`output`）を除いた、表示・JSON 出力用の形。 */
export function summarizeMigration(result: MigrateFileResult | MigrationReport): Omit<MigrationReport, 'output'> & { written?: boolean; backup?: string | null } {
  const { output: _output, ...rest } = result;
  return rest;
}
