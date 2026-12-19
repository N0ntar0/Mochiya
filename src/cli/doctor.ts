/**
 * `mochiya doctor`（AO-009）: ローカル導入状態の診断。
 *
 * - すべての入力（リポジトリルート・OS・バイナリ解決・ライブカタログ・課金根拠・使用量観測・設定パス）を注入できる。
 *   Linux / Windows ネイティブ / macOS の 3 OS と空白を含むパスで動作し、WSL2 を前提にしない。
 * - 実 LLM・プロバイダー認証・ホーム配下のグローバル設定（`~/.claude` 等）には触れない。読むのはリポジトリ内の設定と
 *   Skill 配置だけで、何も書き込まない。
 * - 出力は伏せ字化し、実機の絶対パス（ホームディレクトリ等）を含めない（パスはリポジトリ相対またはファイル名のみ）。
 * - AO-014 の拡張: `system`（OS・アーキテクチャ・Node 版と `engines`）・`binaries`（t3 / claude / codex / agy の解決だけ。起動しない）・
 *   `configVersion`（`schemaVersion` / `policyVersion` と移行の要否）・`install`（インストール台帳の状態）を追加する。
 *   既存のチェックの ID・出力は変えない。診断対象のプロジェクトに `config/` や `skills/mochiya/` が無いとき（`scripts/install.ts` で
 *   導入したプロジェクト）は、Mochiya 本体（`toolRoot`）の同梱版を基準にする。
 */
import { existsSync, lstatSync, readFileSync, readdirSync } from 'node:fs';
import { arch as osArch } from 'node:os';
import { dirname, isAbsolute, join, posix, relative, resolve, sep, win32 } from 'node:path';
import { fileURLToPath } from 'node:url';
import { ZodError } from 'zod';
import { entryState, readManifest } from '../../scripts/lib/install-manifest.ts';
import { PlatformBinaryResolver } from '../adapters/platform/binary-resolver.ts';
import type { BinaryResolver } from '../core/contracts/ports.ts';
import { BillingEvidenceSchema } from '../core/contracts/schemas.ts';
import type { ModelsConfig, PolicyConfig } from '../core/contracts/schemas.ts';
import { loadModelsConfig, loadPolicyConfig, loadTaskPacketTemplate } from '../core/config/loader.ts';
import { formatSafeConfigIssues, safeConfigIssuesOf } from '../core/config/config-error.ts';
import { safeIssuePath } from '../core/config/issue-path.ts';
import { migrateConfigText } from '../core/config/migrate.ts';
import type { MigratableConfigKind } from '../core/config/migrate.ts';
import { resolvePoolId } from '../core/quota/pool-binding.ts';
import { billingRejectReason } from '../core/quota/reservation.ts';
import { redactText, redactValue } from '../core/redaction/redact.ts';
import { detectDuplicatePoolRisk } from '../core/router/router.ts';
import type { PoolObservation } from '../core/router/router.ts';

export type DoctorStatus = 'ok' | 'warn' | 'fail' | 'skip';
export type DoctorCheckId =
  | 'system'
  | 'binary'
  | 'binaries'
  | 'config'
  | 'configVersion'
  | 'skills'
  | 'install'
  | 'billing'
  | 'catalog'
  | 'duplicatePools'
  | 'liveCatalog'
  | 'liveQuota';

export interface DoctorCheck {
  id: DoctorCheckId;
  status: DoctorStatus;
  summary: string;
  details: string[];
}

export interface DoctorReport {
  ok: boolean;
  platform: string;
  checks: DoctorCheck[];
  counts: Record<DoctorStatus, number>;
}

/** ライブカタログの最小形（T3 アダプター等から渡す）。 */
export interface DoctorCatalog {
  catalogVersion: string;
  models: ReadonlyArray<{ providerInstanceId: string; modelId: string }>;
}

/**
 * `--live` の診断入力（AO-016）。値はすべて呼び出し側が正規化済みの区分・固定の理由コードだけで、
 * コマンドの生出力・個人識別子を含まない。
 */
export interface DoctorLiveInput {
  /** 提出済みスナップショットの状態。 */
  catalog:
    | { status: 'fresh'; capturedAt: string; ageSeconds: number; providerCount: number; enabledProviderCount: number }
    | { status: 'stale' | 'missing'; reason: string };
  /** プールごとの使用量の鮮度（`fresh` = 鮮度内の検証済みスナップショットあり）。 */
  quota: ReadonlyArray<{ poolId: string; status: 'fresh' | 'unknown'; reason: string }>;
}

export interface DoctorOptions {
  repoRoot: string;
  platform?: NodeJS.Platform;
  binaryResolver?: BinaryResolver;
  /** バイナリ解決に渡す環境変数（既定 `process.env`）。 */
  env?: Record<string, string | undefined>;
  binaryName?: string;
  /** ライブカタログ。未指定・null は「取得できない」として警告する。 */
  catalog?: DoctorCatalog | null;
  /** ルート別の課金根拠（共通契約 `BillingEvidence`）。未指定・null は未確認として警告する。 */
  billingEvidence?: ReadonlyArray<{ routeId: string; billing: unknown }> | null;
  /** 重複プール検査用の観測。未指定ならスキップ。 */
  quotaSnapshots?: readonly PoolObservation[] | null;
  /** `--live` の診断入力。指定時だけ `liveCatalog` / `liveQuota` を追加する（未指定の出力は変わらない）。 */
  live?: DoctorLiveInput | null;
  policyConfigPath?: string;
  modelsConfigPath?: string;
  templateConfigPath?: string;
  now?: () => Date;
  /** `system` チェックの CPU アーキテクチャ（既定 `os.arch()`）。 */
  arch?: string;
  /** `system` チェックの Node 版（`v24.0.0` 形式。既定 `process.version`）。 */
  nodeVersion?: string;
  /** `system` チェックで照合する Node の `engines` 範囲（既定は Mochiya 本体の `package.json`）。 */
  enginesRange?: string;
  /** Mochiya 本体のルート（`config/` と `skills/mochiya/` の同梱版がある場所。既定はこのファイルの 2 つ上）。 */
  toolRoot?: string;
  /** `binaries` チェックで解決する実行ファイル名（既定: t3 / claude / codex / agy）。 */
  binaryNames?: readonly string[];
}

const SKILL_SOURCE = ['skills', 'mochiya'];
const TOOL_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..', '..');
/** `package.json` を読めないときの `engines.node`（AGENTS.md / package.json と同じ）。 */
const DEFAULT_NODE_ENGINES = '>=24.0.0 <25.0.0';
/** `binaries` で解決する実行ファイル（解決のみ。起動しない）。 */
const DEFAULT_BINARY_NAMES: readonly string[] = ['t3', 'claude', 'codex', 'agy'];
const SKILL_TARGETS = [
  ['.agents', 'skills', 'mochiya'],
  ['.claude', 'skills', 'mochiya'],
];

// ---------------------------------------------------------------------------
// バイナリ解決（PATH 走査。シェルを介さない）
// ---------------------------------------------------------------------------

/**
 * `PATH`（Windows は `PATHEXT` も）を走査する解決器。`PlatformBinaryResolver` に委譲して
 * OS ごとの区切り・拡張子規則・相対パス拒否を共通化する（WSL2 や特定インストール先を前提にしない）。
 */
export function createPathBinaryResolver(platform: NodeJS.Platform = process.platform): BinaryResolver {
  return new PlatformBinaryResolver({
    deps: { platform, isWsl: false },
    extraSearchDirs: () => [],
  });
}

// ---------------------------------------------------------------------------
// 補助
// ---------------------------------------------------------------------------

/** 表示用のパス。リポジトリ内なら `/` 区切りの相対パス、外ならファイル名だけ（絶対パスを出さない）。 */
function displayPath(repoRoot: string, target: string): string {
  const rel = relative(repoRoot, target);
  if (rel === '') return '.';
  if (rel.startsWith('..') || isAbsolute(rel)) return `<outside-repo>/${target.split(/[\\/]/).at(-1) ?? 'file'}`;
  return rel.split(sep).join('/');
}

function describeError(error: unknown): string {
  // 設定ローダーの検証エラーは、ルートスキーマで安全化済みの `パス:コード`（固定のフィールド名は残り、利用者のキーは `<key>`）を持つ
  const safeIssues = safeConfigIssuesOf(error);
  if (safeIssues !== undefined) return `schema: ${formatSafeConfigIssues(safeIssues)}`;
  if (error instanceof ZodError) {
    // ルートスキーマの分からない ZodError は、利用者のキー名を含みうるので数値の添字以外を全て `<key>` にする
    return `schema: ${error.issues.slice(0, 8).map((i) => `${safeIssuePath(i.path)}:${i.code}`).join(', ')}`;
  }
  if (error instanceof Error) {
    const code = (error as { code?: unknown }).code;
    return typeof code === 'string' ? `${error.name}:${code}` : error.name;
  }
  return 'error';
}

function check(id: DoctorCheckId, status: DoctorStatus, summary: string, details: string[] = []): DoctorCheck {
  return { id, status, summary, details };
}

/** Skill 配置の通常ファイルを列挙する（シンボリックリンク・ハードリンクは `scripts/sync-skills.ts` と同様に拒否）。 */
function listSkillFiles(dir: string, repoRoot: string): string[] {
  const out: string[] = [];
  const walk = (current: string): void => {
    for (const entry of readdirSync(current, { withFileTypes: true })) {
      if (entry.name.endsWith(':Zone.Identifier')) continue;
      const full = join(current, entry.name);
      if (entry.isSymbolicLink()) throw new Error(`symlink: ${displayPath(repoRoot, full)}`);
      if (entry.isDirectory()) walk(full);
      else if (entry.isFile()) {
        const st = lstatSync(full);
        if (st.nlink > 1) throw new Error(`hardlink: ${displayPath(repoRoot, full)}`);
        out.push(relative(dir, full).split(sep).join('/'));
      }
    }
  };
  walk(dir);
  return out.sort();
}

/** シンボリックリンク（壊れたものを含む）を辿らずに、パスが存在するか。 */
function lexists(path: string): boolean {
  try {
    lstatSync(path);
    return true;
  } catch {
    return false;
  }
}

/** 経路の途中にシンボリックリンクがないこと。 */
function linkOnPath(repoRoot: string, rel: readonly string[]): string | null {
  let current = repoRoot;
  for (const part of rel) {
    current = join(current, part);
    if (existsSync(current) && lstatSync(current).isSymbolicLink()) return displayPath(repoRoot, current);
  }
  return null;
}

// ---------------------------------------------------------------------------
// 各チェック
// ---------------------------------------------------------------------------

function checkBinary(options: DoctorOptions, platform: NodeJS.Platform): DoctorCheck {
  const name = options.binaryName ?? 't3';
  const resolver =
    options.binaryResolver ??
    new PlatformBinaryResolver({
      deps: {
        platform,
        ...(options.env === undefined ? {} : { env: options.env }),
      },
    });
  let resolved: string | null;
  try {
    resolved = resolver.resolve(name, options.env ?? process.env);
  } catch (error) {
    return check('binary', 'fail', `${name}: resolver error (${describeError(error)})`);
  }
  if (resolved === null) {
    return check('binary', 'warn', `${name}: not found on PATH`, [
      'Mochiya の plan / doctor / MCP サーバーは動作するが、T3 経由の管理実行には T3 CLI が必要です。',
      `platform=${platform}${platform === 'win32' ? ' (PATHEXT を考慮して検索)' : ''}; WSL2 は必須ではありません。`,
    ]);
  }
  // 実機の絶対パスは出さず、解決されたファイル名だけを示す
  const base = (platform === 'win32' ? win32 : posix).basename(resolved);
  return check('binary', 'ok', `${name}: found (${base})`, [`platform=${platform}`]);
}

interface LoadedConfig {
  policy: PolicyConfig | null;
  models: ModelsConfig | null;
}

interface ConfigPaths {
  policyPath: string;
  modelsPath: string;
  templatePath: string;
}

/**
 * 設定ファイルの解決。明示指定が最優先で、無ければ `<repo>/config/` の匿名テンプレート。診断対象のプロジェクトに
 * `config/` が無い（インストーラーで導入したプロジェクト）ときは、Mochiya 本体の同梱版へフォールバックする。
 */
function resolveConfigPaths(options: DoctorOptions, repoRoot: string, toolRoot: string): ConfigPaths {
  const pick = (explicit: string | undefined, file: string): string => {
    if (explicit !== undefined) return resolve(repoRoot, explicit);
    const local = resolve(repoRoot, 'config', file);
    return existsSync(local) ? local : resolve(toolRoot, 'config', file);
  };
  return {
    policyPath: pick(options.policyConfigPath, 'policies.yaml'),
    modelsPath: pick(options.modelsConfigPath, 'models.example.yaml'),
    templatePath: pick(options.templateConfigPath, 'task-packet.template.yaml'),
  };
}

function checkConfig(paths: ConfigPaths, repoRoot: string): { check: DoctorCheck; loaded: LoadedConfig } {
  const { policyPath, modelsPath, templatePath } = paths;
  const details: string[] = [];
  let failed = false;
  const attempt = <T>(label: string, path: string, load: (p: string) => T): T | null => {
    try {
      const value = load(path);
      details.push(`${label}: ok (${displayPath(repoRoot, path)})`);
      return value;
    } catch (error) {
      failed = true;
      details.push(`${label}: invalid (${displayPath(repoRoot, path)}) ${describeError(error)}`);
      return null;
    }
  };
  const policy = attempt('policies', policyPath, loadPolicyConfig);
  const models = attempt('models', modelsPath, loadModelsConfig);
  attempt('task-packet template', templatePath, loadTaskPacketTemplate);
  return {
    check: check('config', failed ? 'fail' : 'ok', failed ? 'configuration has errors' : 'policies / models / task-packet template are valid', details),
    loaded: { policy, models },
  };
}

function checkSkills(repoRoot: string, toolRoot: string): DoctorCheck {
  // 正本は対象リポジトリの `skills/mochiya/`。無ければ（導入済みプロジェクト）Mochiya 本体の同梱版と比較する
  const bundled = !lexists(join(repoRoot, ...SKILL_SOURCE));
  const sourceRoot = bundled ? toolRoot : repoRoot;
  const sourceLink = linkOnPath(sourceRoot, SKILL_SOURCE);
  if (sourceLink !== null) return check('skills', 'fail', 'skill source path contains a symlink', [sourceLink]);
  const source = join(sourceRoot, ...SKILL_SOURCE);
  if (!existsSync(source) || !lstatSync(source).isDirectory()) return check('skills', 'fail', 'skill source skills/mochiya/ not found');
  let sourceFiles: string[];
  try {
    sourceFiles = listSkillFiles(source, repoRoot);
  } catch (error) {
    return check('skills', 'fail', 'skill source contains links', [error instanceof Error ? error.message : 'error']);
  }
  if (!sourceFiles.includes('SKILL.md')) return check('skills', 'fail', 'skills/mochiya/SKILL.md is missing');
  const details: string[] = [];
  let drift = false;
  for (const rel of SKILL_TARGETS) {
    const label = rel.join('/');
    const link = linkOnPath(repoRoot, rel);
    if (link !== null) {
      drift = true;
      details.push(`${label}: symlink on path (${link})`);
      continue;
    }
    const target = join(repoRoot, ...rel);
    let targetFiles: string[] = [];
    if (existsSync(target)) {
      try {
        targetFiles = listSkillFiles(target, repoRoot);
      } catch (error) {
        drift = true;
        details.push(`${label}: ${error instanceof Error ? error.message : 'link error'}`);
        continue;
      }
    }
    const targetSet = new Set(targetFiles);
    const sourceSet = new Set(sourceFiles);
    const missing = sourceFiles.filter((f) => !targetSet.has(f));
    const extra = targetFiles.filter((f) => !sourceSet.has(f));
    const differing = sourceFiles.filter((f) => targetSet.has(f) && !readFileSync(join(source, f)).equals(readFileSync(join(target, f))));
    if (missing.length + extra.length + differing.length === 0) {
      details.push(`${label}: in sync (${sourceFiles.length} files)`);
      continue;
    }
    drift = true;
    details.push(`${label}: drift missing=[${missing.join(', ')}] differing=[${differing.join(', ')}] extra=[${extra.join(', ')}]`);
  }
  const fix = bundled ? 'run: node scripts/install.ts install --project <dir>' : 'run: node scripts/sync-skills.ts';
  if (bundled) details.push('source: skills/mochiya/ bundled with Mochiya (this project has no skills/mochiya/)');
  return check('skills', drift ? 'fail' : 'ok', drift ? `skill copies drift from skills/mochiya/ (${fix})` : 'skill copies are byte-identical', details);
}

/** Antigravity の課金申告が無いことを示す固定の根拠コード（`classifyAntigravityBilling` が付ける）。 */
const BILLING_ATTESTATION_MISSING = 'billing-attestation-missing';
/** 申告が無い経路の案内（固定文言。アカウント識別子・設定値は含めない）。 */
const BILLING_ATTESTATION_GUIDANCE =
  'Google OAuth のログインは Pay As You Go / AI credits の消費と両立し得るため、自動委譲には models.yaml の該当 binding に `billingAttestation: subscription-no-overflow`（上限超過時に AI credits / Pay As You Go を消費しない設定であることをご自身で確認した申告）が必要です。docs/manual/live-runtime-guide.md を参照してください。';

function checkBilling(options: DoctorOptions, policy: PolicyConfig | null, now: Date): DoctorCheck {
  const entries = options.billingEvidence ?? null;
  if (entries === null || entries.length === 0) {
    return check('billing', 'warn', 'billing evidence unverified (none provided)', ['課金区分が確認できない経路は unknown として常に除外されます（自動委譲しません）。']);
  }
  const rules = policy ?? { allowPaidApi: false, quota: { maxAgeSeconds: 300 } };
  const details: string[] = [];
  let warn = false;
  for (const e of entries) {
    const reason = billingRejectReason(e.billing, rules, now);
    const parsed = BillingEvidenceSchema.safeParse(e.billing);
    const cls = parsed.success ? parsed.data.class : 'invalid';
    if (reason === 'billing-unknown') {
      warn = true;
      details.push(`${e.routeId}: UNKNOWN billing — excluded from routing`);
      if (parsed.success && parsed.data.evidence.includes(BILLING_ATTESTATION_MISSING)) {
        details.push(`${e.routeId}: ${BILLING_ATTESTATION_GUIDANCE}`);
      }
    } else if (reason === 'billing-paid-api-not-allowed') {
      warn = true;
      details.push(`${e.routeId}: PAID-API — not allowed by policy (allowPaidApi=false or no budget cap)`);
    } else if (reason !== null) {
      warn = true;
      details.push(`${e.routeId}: ${reason}`);
    } else if (cls === 'paid-api') {
      warn = true;
      details.push(`${e.routeId}: PAID-API in use (allowed with budget cap) — additional charges may apply`);
    } else {
      details.push(`${e.routeId}: ${cls}`);
    }
  }
  return check('billing', warn ? 'warn' : 'ok', warn ? 'some routes have unknown / paid-api / unverified billing' : 'all routes have verified subscription billing', details);
}

function checkCatalog(options: DoctorOptions, models: ModelsConfig | null): DoctorCheck {
  if (models === null) return check('catalog', 'skip', 'models config unavailable');
  const catalog = options.catalog ?? null;
  const details: string[] = [];
  const bound = new Set(models.bindings.map((b) => b.match.providerInstanceId));
  for (const p of models.profiles) {
    if (!bound.has(p.providerInstanceId)) details.push(`pool-unbound: ${p.providerInstanceId} has no usage pool binding`);
    // 結び付けはあるが、モデルから使用量プールを 1 つに決められない（複数の quotaGroup で modelIds が無い等）ルートも自動委譲されない
    else if (resolvePoolId(models, p.providerInstanceId, p.modelId) === null) {
      details.push(`pool-unbound: ${p.providerInstanceId}/${p.modelId} maps to no single usage pool (list the model in bindings[].match.modelIds)`);
    }
  }
  if (catalog === null) {
    return check('catalog', 'warn', 'live catalog unavailable (all routes are treated as catalog-missing)', details);
  }
  const live = new Set(catalog.models.map((m) => `${m.providerInstanceId}\u0000${m.modelId}`));
  for (const p of models.profiles) {
    if (/^<[^<>]+>$/.test(p.modelId)) details.push(`placeholder: ${p.providerInstanceId}/${p.modelId} is a template placeholder`);
    else if (!live.has(`${p.providerInstanceId}\u0000${p.modelId}`)) details.push(`model-not-in-live-catalog: ${p.providerInstanceId}/${p.modelId}`);
  }
  return check(
    'catalog',
    details.length > 0 ? 'warn' : 'ok',
    details.length > 0 ? `profiles do not fully match live catalog ${catalog.catalogVersion}` : `profiles match live catalog ${catalog.catalogVersion}`,
    details,
  );
}

function checkDuplicatePools(options: DoctorOptions): DoctorCheck {
  const observations = options.quotaSnapshots ?? null;
  if (observations === null) return check('duplicatePools', 'skip', 'no quota observations provided');
  const warnings = detectDuplicatePoolRisk(observations);
  if (warnings.length === 0) return check('duplicatePools', 'ok', 'no duplicate pool risk detected');
  return check(
    'duplicatePools',
    'warn',
    `${warnings.length} possible duplicate pool(s): the same account may be counted twice`,
    warnings.map((w) => w.message),
  );
}

function checkLiveCatalog(live: DoctorLiveInput): DoctorCheck {
  const c = live.catalog;
  if (c.status === 'fresh') {
    return check('liveCatalog', 'ok', `live catalog snapshot is fresh (captured ${c.capturedAt}, age ${c.ageSeconds}s)`, [
      `providers=${c.providerCount} enabled=${c.enabledProviderCount}`,
    ]);
  }
  return check('liveCatalog', 'warn', `live catalog snapshot ${c.status} (all routes are treated as catalog-missing)`, [
    `reason: ${c.reason}`,
    'T3 の orchestrator_capabilities の出力を submit_catalog_snapshot（MCP）または --catalog <file> で渡してください。',
  ]);
}

function checkLiveQuota(live: DoctorLiveInput): DoctorCheck {
  if (live.quota.length === 0) return check('liveQuota', 'skip', 'no usage pools configured');
  const unknown = live.quota.filter((q) => q.status !== 'fresh');
  return check(
    'liveQuota',
    unknown.length > 0 ? 'warn' : 'ok',
    unknown.length > 0 ? `${unknown.length} usage pool(s) have unknown or stale quota (excluded from auto-dispatch)` : 'all usage pools have fresh quota observations',
    live.quota.map((q) => `${q.poolId}: ${q.status} (${q.reason})`),
  );
}


// ---------------------------------------------------------------------------
// AO-014 拡張チェック（system / binaries / configVersion / install）
// ---------------------------------------------------------------------------

/** `>=24.0.0 <25.0.0` のような比較子の並び（空白区切り・AND）だけを評価する。解釈できなければ `null`。 */
export function satisfiesNodeRange(version: string, range: string): boolean | null {
  const parse = (v: string): [number, number, number] | null => {
    const m = /^v?(\d+)\.(\d+)\.(\d+)/.exec(v);
    return m === null ? null : [Number(m[1]), Number(m[2]), Number(m[3])];
  };
  const actual = parse(version);
  if (actual === null) return null;
  const compare = (a: [number, number, number], b: [number, number, number]): number => a[0] - b[0] || a[1] - b[1] || a[2] - b[2];
  const comparators = range.trim().split(/\s+/).filter((c) => c !== '');
  if (comparators.length === 0) return null;
  for (const comparator of comparators) {
    const m = /^(>=|<=|>|<|=)?(\d+\.\d+\.\d+)$/.exec(comparator);
    const bound = m === null ? null : parse(m[2] as string);
    if (m === null || bound === null) return null;
    const c = compare(actual, bound);
    const op = m[1] ?? '=';
    const ok = op === '>=' ? c >= 0 : op === '<=' ? c <= 0 : op === '>' ? c > 0 : op === '<' ? c < 0 : c === 0;
    if (!ok) return false;
  }
  return true;
}

function readEnginesRange(toolRoot: string): string {
  try {
    const pkg = JSON.parse(readFileSync(join(toolRoot, 'package.json'), 'utf8')) as { engines?: { node?: unknown } };
    return typeof pkg.engines?.node === 'string' ? pkg.engines.node : DEFAULT_NODE_ENGINES;
  } catch {
    return DEFAULT_NODE_ENGINES;
  }
}

function checkSystem(options: DoctorOptions, platform: NodeJS.Platform, toolRoot: string): DoctorCheck {
  const arch = options.arch ?? osArch();
  const nodeVersion = options.nodeVersion ?? process.version;
  const range = options.enginesRange ?? readEnginesRange(toolRoot);
  const satisfied = satisfiesNodeRange(nodeVersion, range);
  const summary = `os=${platform} arch=${arch} node=${nodeVersion}`;
  const details = [`WSL2 は必須ではありません（Linux / Windows ネイティブ / macOS で動作）。`];
  if (satisfied === null) {
    details.push(`engines.node "${range}": not evaluated (unrecognized range or version)`);
    return check('system', 'warn', summary, details);
  }
  details.push(`engines.node "${range}": ${satisfied ? 'satisfied' : 'NOT satisfied'}`);
  return check('system', satisfied ? 'ok' : 'warn', satisfied ? summary : `${summary} (outside supported range ${range})`, details);
}

/** t3 / claude / codex / agy の解決結果だけを示す（起動しない・絶対パスを出さない）。 */
function checkBinaries(options: DoctorOptions, platform: NodeJS.Platform): DoctorCheck {
  const names = options.binaryNames ?? DEFAULT_BINARY_NAMES;
  const resolver =
    options.binaryResolver ??
    new PlatformBinaryResolver({
      deps: {
        platform,
        ...(options.env === undefined ? {} : { env: options.env }),
      },
    });
  const base = (platform === 'win32' ? win32 : posix).basename;
  const details: string[] = [];
  const found = new Set<string>();
  for (const name of names) {
    try {
      const resolved = resolver.resolve(name, options.env ?? process.env);
      if (resolved === null) details.push(`${name}: not found`);
      else {
        found.add(name);
        details.push(`${name}: found (${base(resolved)})`);
      }
    } catch (error) {
      details.push(`${name}: resolver error (${describeError(error)})`);
    }
  }
  details.push('解決のみで、実行はしません。契約していないエージェントの CLI が無いことは問題ではありません。');
  const agents = names.filter((n) => n !== 't3');
  const ok = (!names.includes('t3') || found.has('t3')) && (agents.length === 0 || agents.some((n) => found.has(n)));
  return check('binaries', ok ? 'ok' : 'warn', `${found.size}/${names.length} found (${names.map((n) => `${n}=${found.has(n) ? 'yes' : 'no'}`).join(' ')})`, details);
}

/** `schemaVersion` / `policyVersion` と移行の要否（読み取りのみ。移行は `mochiya config migrate`）。 */
function checkConfigVersion(paths: ConfigPaths, repoRoot: string): DoctorCheck {
  const targets: Array<{ kind: MigratableConfigKind; path: string; label: string }> = [
    { kind: 'policy', path: paths.policyPath, label: 'policies' },
    { kind: 'models', path: paths.modelsPath, label: 'models' },
  ];
  const details: string[] = [];
  let status: DoctorStatus = 'ok';
  const raise = (next: DoctorStatus): void => {
    const rank: Record<DoctorStatus, number> = { skip: 0, ok: 1, warn: 2, fail: 3 };
    if (rank[next] > rank[status]) status = next;
  };
  for (const t of targets) {
    let report;
    try {
      report = migrateConfigText(t.kind, readFileSync(t.path, 'utf8'));
    } catch {
      continue; // 読めないファイルは config チェックが報告する
    }
    const key = t.kind === 'models' ? 'schemaVersion' : 'policyVersion';
    const shown = report.fromVersion === null ? (report.versionSource === 'invalid' ? 'invalid' : 'absent (treated as current)') : String(report.fromVersion);
    details.push(`${t.label}: ${key} ${shown}, supported ${report.toVersion} (${displayPath(repoRoot, t.path)})`);
    // 未知のキー名は利用者（または共有された設定）が決めた文字列なので、出力へは載せず規則名と件数だけを示す
    const keyed = new Map<string, number>();
    for (const u of report.unresolved) {
      if (u.rule === 'unknown-key' || u.rule === 'unknown-task-kind') keyed.set(u.rule, (keyed.get(u.rule) ?? 0) + 1);
      else details.push(`${t.label}: ${u.rule} ${u.path}`);
      raise(u.blocking ? 'fail' : 'warn');
    }
    for (const [rule, count] of keyed) details.push(`${t.label}: ${rule} x${count} (key names not shown; see config migrate)`);
    // models の schemaVersion 追加は任意（省略でも読める）。それ以外の変更は移行が必要
    const needed = report.changes.filter((c) => c.rule !== 'add-schema-version');
    if (needed.length > 0) {
      for (const c of needed) details.push(`${t.label}: migration available ${c.rule} ${c.path}`);
      details.push(`${t.label}: run: node src/cli/index.ts config migrate --${t.kind === 'models' ? 'models' : 'policy'} <file> [--write]`);
      raise('warn');
    }
  }
  if (details.length === 0) return check('configVersion', 'skip', 'no configuration files to inspect');
  const summary =
    status === 'ok' ? 'config versions are supported; no migration needed' : status === 'fail' ? 'a configuration version is not supported' : 'configuration needs migration or has unresolved items';
  return check('configVersion', status, summary, details);
}

/** インストール台帳（`.mochiya/install-manifest.json`）の状態。台帳が無ければ未使用として skip。 */
function checkInstall(repoRoot: string): DoctorCheck {
  const read = readManifest(repoRoot);
  if (read.state === 'absent') return check('install', 'skip', 'no install manifest (project-local install not used)');
  if (read.state === 'invalid') return check('install', 'fail', 'install manifest is invalid', [read.reason]);
  const states = read.manifest.entries.map((e) => ({ path: e.path, state: entryState(repoRoot, e) }));
  const count = (s: string): number => states.filter((e) => e.state === s).length;
  // 台帳の文字列はデータとして信用しない（版は semver 風の形だけ表示し、それ以外は invalid）
  const version = /^\d{1,6}\.\d{1,6}\.\d{1,6}(?:-[0-9A-Za-z.-]{1,32})?(?:\+[0-9A-Za-z.-]{1,32})?$/.test(read.manifest.mochiyaVersion) || read.manifest.mochiyaVersion === 'unknown' ? read.manifest.mochiyaVersion : 'invalid';
  const details = [
    `scope=${read.manifest.scope} mochiya=${version} files=${states.length}`,
    `ok=${count('ok')} modified=${count('modified')} missing=${count('missing')} unsafe=${count('unsafe')}`,
    ...states.filter((e) => e.state !== 'ok').slice(0, 10).map((e) => `${e.state}: ${e.path}`),
  ];
  const clean = states.every((e) => e.state === 'ok');
  return check('install', clean ? 'ok' : 'warn', clean ? `installed files match the manifest (${states.length} files)` : 'installed files differ from the manifest', details);
}

// ---------------------------------------------------------------------------
// 実行
// ---------------------------------------------------------------------------

/** 診断を実行する。外部プロセス・ネットワーク・グローバル設定には触れない。 */
export function runDoctor(options: DoctorOptions): DoctorReport {
  const platform = options.platform ?? process.platform;
  const repoRoot = resolve(options.repoRoot);
  const now = (options.now ?? (() => new Date()))();
  const toolRoot = resolve(options.toolRoot ?? TOOL_ROOT);
  const configPaths = resolveConfigPaths(options, repoRoot, toolRoot);
  const config = checkConfig(configPaths, repoRoot);
  const checks: DoctorCheck[] = [
    checkSystem(options, platform, toolRoot),
    checkBinary(options, platform),
    checkBinaries(options, platform),
    config.check,
    checkConfigVersion(configPaths, repoRoot),
    checkSkills(repoRoot, toolRoot),
    checkInstall(repoRoot),
    checkBilling(options, config.loaded.policy, now),
    checkCatalog(options, config.loaded.models),
    checkDuplicatePools(options),
    ...(options.live == null ? [] : [checkLiveCatalog(options.live), checkLiveQuota(options.live)]),
  ];
  const counts: Record<DoctorStatus, number> = { ok: 0, warn: 0, fail: 0, skip: 0 };
  for (const c of checks) counts[c.status] += 1;
  // 出力境界: 伏せ字化（秘密値・ホームディレクトリ等の実機パス）
  return redactValue({ ok: counts.fail === 0, platform, checks, counts }) as DoctorReport;
}

const MARK: Record<DoctorStatus, string> = { ok: 'OK  ', warn: 'WARN', fail: 'FAIL', skip: 'SKIP' };

/** 人が読む形式。 */
export function formatDoctorReport(report: DoctorReport): string {
  const lines = [`mochiya doctor (platform=${report.platform})`];
  for (const c of report.checks) {
    lines.push(`[${MARK[c.status]}] ${c.id}: ${c.summary}`);
    for (const d of c.details) lines.push(`        - ${d}`);
  }
  lines.push(`result: ${report.ok ? 'OK' : 'FAIL'} (ok=${report.counts.ok} warn=${report.counts.warn} fail=${report.counts.fail} skip=${report.counts.skip})`);
  return `${redactText(lines.join('\n'))}\n`;
}
