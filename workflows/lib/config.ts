/**
 * Controller 呼び出しの設定（検証・既定値）。
 *
 * T3 の常駐サービスはシェルの環境変数を引き継がないことがあるため、Controller CLI のパスなどは環境変数ではなく
 * T3 の `store`（`mochiya/config`）から受け取る。ここでは値の検証だけを行う純粋関数を提供する（I/O なし）。
 * エラーは `<項目>:<コード>` の固定文言だけで、入力値は含めない。
 */
import { isAbsolute } from 'node:path';

/** 1 回の Workflow 実行で扱うタスク数の上限（Mochiya の同時子数の絶対上限 3 と同じ。実際の同時実行は Controller の永続スロットが決める）。 */
export const MAX_TASKS_PER_RUN = 3;

export interface ControllerConfig {
  /** Node 実行ファイルの絶対パス（`PATH` 解決に頼らない）。 */
  nodePath: string;
  /** Mochiya CLI のエントリ（`src/cli/index.ts` など）の絶対パス。 */
  cliPath: string;
  repoDir: string | null;
  modelsPath: string | null;
  policyPath: string | null;
  /**
   * 永続スロット・予約・Run を持つ SQLite ファイルの絶対パス（必須）。Controller は呼び出しごとに別プロセスなので、
   * 省略時の `:memory:` ではスロットが呼び出しをまたいで保持されない。
   */
  dbPath: string;
  catalogPath: string | null;
  /** `--live`（明示 opt-in）を Controller へ渡すか。既定は false（何も起動しない）。 */
  live: boolean;
  /** 生成した入力ファイルを一時的に置く絶対パスのディレクトリ。 */
  workDir: string;
  /** Controller 1 回の呼び出しのタイムアウト（ミリ秒）。ACP ファンアウト失敗時の長時間ハング対策（上流 #48702）。 */
  stepTimeoutMs: number;
  /** 起動（dispatch）ステップを同時に走らせる上限。入口の並列度であり、実際のスロットは Controller が持つ。 */
  maxParallelDispatch: number;
  /** 承認（`ask`）の待ち時間。 */
  approvalTimeout: string;
  /** 完了報告（`ask`）の待ち時間。期限切れでもスロットは解放しない（実行終了を確認できないため）。 */
  completionTimeout: string;
}

export type ConfigParseResult = { ok: true; config: ControllerConfig } | { ok: false; errors: string[] };

const DURATION_PATTERN = /^[1-9][0-9]{0,3} (second|minute|hour|day)s?$/;
const CONTROL_CHARS = /[\u0000-\u001f\u007f]/;

/** 引数として安全な値か（空でない・制御文字なし・`-` 始まりでない・長すぎない）。フラグ値の取り違えと注入を防ぐ。 */
export function isSafeArgValue(value: unknown): value is string {
  return typeof value === 'string' && value.length >= 1 && value.length <= 1024 && !CONTROL_CHARS.test(value) && !value.startsWith('-');
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

const ALLOWED_KEYS = new Set([
  'nodePath',
  'cliPath',
  'repoDir',
  'modelsPath',
  'policyPath',
  'dbPath',
  'catalogPath',
  'live',
  'workDir',
  'stepTimeoutMs',
  'maxParallelDispatch',
  'approvalTimeout',
  'completionTimeout',
]);

/**
 * `store` の設定値を検証して `ControllerConfig` にする。未知のキー・相対パス・範囲外の数値は拒否する（黙って補正しない）。
 */
export function parseControllerConfig(raw: unknown): ConfigParseResult {
  if (!isRecord(raw)) return { ok: false, errors: ['config:not-an-object'] };
  const errors: string[] = [];
  for (const key of Object.keys(raw)) if (!ALLOWED_KEYS.has(key)) errors.push(`${key}:unknown-key`);

  const requiredPath = (key: string): string => {
    const value = raw[key];
    if (!isSafeArgValue(value)) {
      errors.push(`${key}:missing-or-unsafe`);
      return '';
    }
    if (!isAbsolute(value)) errors.push(`${key}:not-absolute`);
    return value;
  };
  const optionalPath = (key: string): string | null => {
    const value = raw[key];
    if (value === undefined || value === null) return null;
    if (!isSafeArgValue(value)) {
      errors.push(`${key}:unsafe`);
      return null;
    }
    if (!isAbsolute(value)) errors.push(`${key}:not-absolute`);
    return value;
  };
  const integer = (key: string, fallback: number, min: number, max: number): number => {
    const value = raw[key];
    if (value === undefined) return fallback;
    if (typeof value !== 'number' || !Number.isInteger(value) || value < min || value > max) {
      errors.push(`${key}:out-of-range`);
      return fallback;
    }
    return value;
  };
  const duration = (key: string, fallback: string): string => {
    const value = raw[key];
    if (value === undefined) return fallback;
    if (typeof value !== 'string' || !DURATION_PATTERN.test(value)) {
      errors.push(`${key}:invalid-duration`);
      return fallback;
    }
    return value;
  };

  const nodePath = requiredPath('nodePath');
  const cliPath = requiredPath('cliPath');
  const workDir = requiredPath('workDir');
  const dbPath = requiredPath('dbPath');
  const repoDir = optionalPath('repoDir');
  const modelsPath = optionalPath('modelsPath');
  const policyPath = optionalPath('policyPath');
  const catalogPath = optionalPath('catalogPath');
  let live = false;
  if (raw.live !== undefined) {
    if (typeof raw.live === 'boolean') live = raw.live;
    else errors.push('live:not-boolean');
  }
  const stepTimeoutMs = integer('stepTimeoutMs', 120_000, 1_000, 600_000);
  const maxParallelDispatch = integer('maxParallelDispatch', 2, 1, MAX_TASKS_PER_RUN);
  const approvalTimeout = duration('approvalTimeout', '1 day');
  const completionTimeout = duration('completionTimeout', '7 days');
  if (catalogPath !== null && !live) errors.push('catalogPath:requires-live');

  if (errors.length > 0) return { ok: false, errors };
  return {
    ok: true,
    config: { nodePath, cliPath, repoDir, modelsPath, policyPath, dbPath, catalogPath, live, workDir, stepTimeoutMs, maxParallelDispatch, approvalTimeout, completionTimeout },
  };
}
