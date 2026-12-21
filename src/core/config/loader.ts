/**
 * 設定ローダーと階層マージ（global → project → run）。
 *
 * 下位層（project / run）は上位層より「厳しくする」方向にしか上書きできない。
 * 緩和（課金の許可・再委譲・並列上限・安全バッファ・圧力バンド・権限の許可・独立レビュー対象の削減）は
 * `PolicyViolationError` で拒否する（AO-001 MUST-1/2/4/6、AO-005 §12、AO-004 §7.5）。
 */
import { readFileSync } from 'node:fs';
import { parse as parseYaml } from 'yaml';
import { z } from 'zod';
import {
  MIN_EFFORT_COMPLEXITY_KEYS,
  ModelsConfigSchema,
  PolicyConfigBaseSchema,
  PolicyConfigSchema,
  REASONING_EFFORT_ORDER,
  TaskPacketTemplateSchema,
} from '../contracts/schemas.ts';
import type { ModelsConfig, PolicyConfig, ReasoningEffort, TaskPacketTemplate } from '../contracts/schemas.ts';
import { maxReviewRounds } from '../review/convergence.ts';
import { parseConfig } from './config-error.ts';

/** 型を再帰的に任意項目にする（配列は丸ごと置換するため再帰しない）。 */
type DeepPartial<T> = T extends readonly unknown[]
  ? T
  : T extends object
    ? { [K in keyof T]?: DeepPartial<T[K]> }
    : T;

/**
 * 下位層の上書き。緩和の試み（例: `allowNestedDelegation: true`）を型で表現できるよう、
 * 安全項目は `PolicyConfig` より広い型にしてある。実際の可否は `mergePolicies` が検査する。
 */
export type PartialPolicyOverride = Omit<DeepPartial<PolicyConfig>, 'allowNestedDelegation'> & {
  allowNestedDelegation?: boolean;
};

/** 下位層が安全下限を緩めようとしたときに送出する。 */
export class PolicyViolationError extends Error {
  readonly violations: readonly string[];

  constructor(violations: readonly string[]) {
    super(`Policy override relaxes non-relaxable safety floors:\n- ${violations.join('\n- ')}`);
    this.name = 'PolicyViolationError';
    this.violations = violations;
  }
}

// ---------------------------------------------------------------------------
// ファイル読み込み
// ---------------------------------------------------------------------------

/** YAML ファイルを読み込んで未検証の値として返す。構文エラーは例外にする。 */
export function loadYamlFile(filePath: string): unknown {
  return parseYaml(readFileSync(filePath, 'utf8'));
}

export function loadPolicyConfig(filePath: string): PolicyConfig {
  return parseConfig(PolicyConfigSchema, loadYamlFile(filePath));
}

export function loadModelsConfig(filePath: string): ModelsConfig {
  return parseConfig(ModelsConfigSchema, loadYamlFile(filePath));
}

export function loadTaskPacketTemplate(filePath: string): TaskPacketTemplate {
  return parseConfig(TaskPacketTemplateSchema, loadYamlFile(filePath));
}

// ---------------------------------------------------------------------------
// 階層マージ
// ---------------------------------------------------------------------------

/**
 * Zod 3 の `deepPartial()` 相当（Zod 4 で削除）。object のフィールドを再帰的に任意項目にする。
 * 厳格さ（`strict` / `catchall`）は保つ。配列の要素は object なら任意項目化する。
 * record・union などそれ以外の形はそのまま使う（Zod 3 の `deepPartial` と同じ）。
 */
function deepPartial(schema: z.ZodType): z.ZodType {
  if (schema instanceof z.ZodObject) {
    const shape: Record<string, z.ZodType> = {};
    for (const [key, field] of Object.entries(schema.shape as Record<string, z.ZodType>)) {
      shape[key] = deepPartial(field).optional();
    }
    const object = z.object(shape);
    const catchall = schema.def.catchall;
    return catchall === undefined ? object : object.catchall(catchall);
  }
  if (schema instanceof z.ZodArray) {
    const original = schema.element as z.ZodType;
    const element = deepPartial(original);
    if (element === original) return schema;
    const checks = (schema.def.checks ?? []) as unknown as Array<z.core.$ZodCheck<unknown[]>>;
    return z.array(element).check(...checks);
  }
  if (schema instanceof z.ZodOptional) return deepPartial(schema.unwrap() as z.ZodType).optional();
  if (schema instanceof z.ZodNullable) return deepPartial(schema.unwrap() as z.ZodType).nullable();
  return schema;
}

const PolicyOverrideSchema = deepPartial(PolicyConfigBaseSchema);

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function readPath(source: unknown, path: readonly string[]): unknown {
  let current: unknown = source;
  for (const key of path) {
    if (!isPlainObject(current)) return undefined;
    current = current[key];
  }
  return current;
}

/** オブジェクトは再帰的にマージし、配列とプリミティブは上書き値で置換する。 */
function deepMerge(base: unknown, override: unknown): unknown {
  if (override === undefined) return base;
  if (!isPlainObject(base) || !isPlainObject(override)) return override;
  const result: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(base)) {
    Object.defineProperty(result, key, { value, enumerable: true, writable: true, configurable: true });
  }
  for (const [key, value] of Object.entries(override)) {
    Object.defineProperty(result, key, {
      value: deepMerge(base[key], value),
      enumerable: true,
      writable: true,
      configurable: true,
    });
  }
  return result;
}

/**
 * `current`（ここまでにマージ済みの方針）に対し、`override` が緩和を試みていないか検査する。
 * 型の不正はここでは扱わず、後段のスキーマ検証に任せる（数値でない値は無視する）。
 */
function findRelaxations(current: PolicyConfig, override: unknown): string[] {
  const violations: string[] = [];
  const num = (path: readonly string[]): number | undefined => {
    const v = readPath(override, path);
    return typeof v === 'number' ? v : undefined;
  };

  if (readPath(override, ['allowPaidApi']) === true && current.allowPaidApi === false) {
    violations.push('allowPaidApi: false -> true is forbidden');
  }

  const nested = readPath(override, ['allowNestedDelegation']);
  if (nested !== undefined && nested !== false) {
    violations.push('allowNestedDelegation: must remain false');
  }

  const children = num(['maxChildConcurrency']);
  if (children !== undefined && children > Math.min(current.maxChildConcurrency, 3)) {
    violations.push(`maxChildConcurrency: ${children} exceeds ${Math.min(current.maxChildConcurrency, 3)}`);
  }
  const modeChildren = num(['modePolicy', 'maxChildConcurrency']);
  if (modeChildren !== undefined && modeChildren > Math.min(current.modePolicy.maxChildConcurrency, 3)) {
    violations.push(
      `modePolicy.maxChildConcurrency: ${modeChildren} exceeds ${Math.min(current.modePolicy.maxChildConcurrency, 3)}`,
    );
  }

  // 最低推論強度は品質下限なので、下位層は引き上げる方向にしか変えられない
  for (const key of MIN_EFFORT_COMPLEXITY_KEYS) {
    const value = readPath(override, ['modePolicy', 'minEffortByComplexity', key]);
    const currentLevel = current.modePolicy.minEffortByComplexity?.[key];
    if (typeof value !== 'string' || currentLevel === undefined) continue;
    const next = REASONING_EFFORT_ORDER.indexOf(value as ReasoningEffort);
    if (next !== -1 && next < REASONING_EFFORT_ORDER.indexOf(currentLevel)) {
      violations.push(`modePolicy.minEffortByComplexity.${key}: ${value} is below ${currentLevel}`);
    }
  }

  const buffer = num(['quota', 'safetyBufferPercent']);
  if (buffer !== undefined && buffer < current.quota.safetyBufferPercent) {
    violations.push(`quota.safetyBufferPercent: ${buffer} is below ${current.quota.safetyBufferPercent}`);
  }

  const maxAge = num(['quota', 'maxAgeSeconds']);
  if (maxAge !== undefined && maxAge > current.quota.maxAgeSeconds) {
    violations.push(`quota.maxAgeSeconds: ${maxAge} exceeds ${current.quota.maxAgeSeconds}`);
  }

  for (const band of ['normal', 'conserve', 'preserve'] as const) {
    const value = num(['quota', 'pressureBands', band]);
    if (value !== undefined && value < current.quota.pressureBands[band]) {
      violations.push(`quota.pressureBands.${band}: ${value} is below ${current.quota.pressureBands[band]}`);
    }
  }

  for (const flag of ['allowPush', 'allowDeploy', 'allowDestructive'] as const) {
    if (readPath(override, ['permissions', flag]) === true && current.permissions[flag] === false) {
      violations.push(`permissions.${flag}: false -> true is forbidden`);
    }
  }

  const reviewRounds = num(['review', 'maxRounds']);
  if (reviewRounds !== undefined && reviewRounds > maxReviewRounds(current)) {
    violations.push(`review.maxRounds: ${reviewRounds} exceeds ${maxReviewRounds(current)}`);
  }

  const independentFor = readPath(override, ['review', 'independentFor']);
  if (Array.isArray(independentFor)) {
    for (const level of current.review.independentFor) {
      if (!independentFor.includes(level)) {
        violations.push(`review.independentFor: cannot remove '${level}'`);
      }
    }
  }

  return violations;
}

/**
 * 方針を `base → overrides[0] → overrides[1] …` の順に合成する。
 * 各層は、その時点までの合成結果より厳しい方向にしか変えられない。緩和は `PolicyViolationError`、
 * 形式の不正・未知キーは `ConfigValidationError`（`ZodError` のサブクラス。パスは安全化済み）になる。結果は必ず `PolicyConfigSchema` で再検証する。
 */
export function mergePolicies(base: PolicyConfig, ...overrides: PartialPolicyOverride[]): PolicyConfig {
  let current = parseConfig(PolicyConfigSchema, base);
  for (const override of overrides) {
    const violations = findRelaxations(current, override);
    if (violations.length > 0) throw new PolicyViolationError(violations);
    const checked = parseConfig(PolicyOverrideSchema, override);
    current = parseConfig(PolicyConfigSchema, deepMerge(current, checked));
  }
  return current;
}
