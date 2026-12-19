/**
 * 設定ファイルの検証エラーは、直す項目（固定のフィールド名）を示し、利用者のキー名・値は出さない。
 *
 * 設定ローダー（`loadPolicyConfig` / `loadModelsConfig` / `loadTaskPacketTemplate` / `mergePolicies`）は、検証に使ったルートスキーマで
 * issue のパスを安全化した `ConfigValidationError`（`ZodError` のサブクラス）を投げる。CLI の最上位（`summarizeError`）・`doctor` の config チェック・
 * `scripts/validate-config.ts`・`run --task` の設定読込エラーは、そのパスをそのまま表示する。
 *
 * - 固定のフィールド名（`quota.safetyBufferPercent` / `profiles.0.tier` 等）と数値の添字は表示する。
 * - `z.record` のキー・looseObject の未知キーは `<key>`、設定値・`superRefine` の message（利用者の ID を埋め込みうる）は出さない。
 * - 利用者が決める文字列は、他のどこにも現れない目印（`MARKER`）で置き換えて、出力のどこにも現れないことを確かめる。
 *
 * 実 LLM・実エージェント CLI・実ホームには触れない（一時ディレクトリだけ）。
 * 実行: node --test tests/integration/config-error-field-names.test.ts
 */
import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { copyFileSync, cpSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { after, describe, it } from 'node:test';
import { fileURLToPath } from 'node:url';
import { parse as parseYaml, stringify as stringifyYaml } from 'yaml';
import { z } from 'zod';
import { formatDoctorReport, runDoctor } from '../../src/cli/doctor.ts';
import { runCli } from '../../src/cli/index.ts';
import type { CliWriter } from '../../src/cli/index.ts';
import { ConfigValidationError, safeConfigIssuesOf } from '../../src/core/config/config-error.ts';
import { loadModelsConfig, loadPolicyConfig, loadTaskPacketTemplate, mergePolicies } from '../../src/core/config/loader.ts';
import type { PartialPolicyOverride } from '../../src/core/config/loader.ts';
import type { BinaryResolver } from '../../src/core/contracts/ports.ts';
import { SuitabilityPriorsSchema } from '../../src/core/contracts/schemas.ts';
import { redactValue, summarizeError } from '../../src/core/redaction/redact.ts';

const repoRoot = resolve(dirname(fileURLToPath(import.meta.url)), '..', '..');
const tempRoot = mkdtempSync(join(tmpdir(), 'mochiya config field names '));
after(() => rmSync(tempRoot, { recursive: true, force: true }));
let seq = 0;
function tempDir(label: string): string {
  seq += 1;
  const dir = join(tempRoot, `${label} ${seq}`);
  mkdirSync(dir, { recursive: true });
  return dir;
}

/** 利用者が決めるキー・値の代わりに使う、他のどこにも現れない目印。 */
const MARKER = 'zzConfigMarker';
/** 固定フィールド名と同名の record キー。固定名と区別できず、利用者のキーとして伏せる。 */
const COLLIDING = 'quality';

type Doc = Record<string, any>;

const readYaml = (rel: string): Doc => parseYaml(readFileSync(join(repoRoot, rel), 'utf8')) as Doc;

/** 一時ディレクトリへ YAML を書き、そのパスを返す。 */
function writeYaml(dir: string, name: string, doc: Doc): string {
  const file = join(dir, name);
  writeFileSync(file, stringifyYaml(doc));
  return file;
}

// --- 不正な設定のフィクスチャ（固定フィールドの不正 / record のキー配下の不正） ---

/** 固定フィールド `quota.safetyBufferPercent` の型が不正。 */
function policiesFixedField(): Doc {
  const doc = readYaml('config/policies.yaml');
  doc.quota.safetyBufferPercent = `${MARKER}Value`;
  return doc;
}

/** `routing.weightPresets` の利用者キー配下のエントリが不正（値の目印・固定名と同名のキーも使う）。 */
function policiesRecordKey(): Doc {
  const doc = readYaml('config/policies.yaml');
  const bad = { suitability: -1, quotaOpportunity: 0.2, consumptionEfficiency: 0.2, latencyScore: 0.2, contextContinuity: `${MARKER}Value` };
  doc.routing.weightPresets[`${MARKER}Preset`] = bad;
  doc.routing.weightPresets[COLLIDING] = bad;
  return doc;
}

/** 固定フィールド `profiles[0].tier` が不正。 */
function modelsFixedField(): Doc {
  const doc = readYaml('config/models.example.yaml');
  doc.profiles[0].tier = `${MARKER}Value`;
  return doc;
}

/** `suitabilityPriors` の利用者キーが TaskKind でない（custom issue）。 */
function modelsRecordKey(): Doc {
  const doc = readYaml('config/models.example.yaml');
  doc.profiles[0].suitabilityPriors = { [`${MARKER}Kind`]: 1, [COLLIDING]: 2 };
  return doc;
}

/** `superRefine` の custom issue（message に利用者のプール ID を埋め込む）。 */
function modelsCustomWithUserId(): Doc {
  const doc = readYaml('config/models.example.yaml');
  doc.bindings[0].accountPoolId = `${MARKER}Pool`;
  return doc;
}

/** 固定フィールドの不正と、未知キー（strict: キー名は出さない）。 */
function templateFixedField(): Doc {
  const doc = readYaml('config/task-packet.template.yaml');
  doc.acceptanceCriteria = [];
  doc.permissions.delegate = true;
  doc[`${MARKER}Extra`] = `${MARKER}Value`;
  return doc;
}

/** `ConfigValidationError` が投げられることを確かめて返す。 */
function rejected(load: () => unknown): ConfigValidationError {
  try {
    load();
  } catch (error) {
    assert.ok(error instanceof ConfigValidationError, `expected ConfigValidationError, got ${String(error)}`);
    return error;
  }
  return assert.fail('config must be rejected');
}

/** エラーが外へ出しうる全ての表現に、目印が含まれないこと。 */
function assertNoMarker(error: ConfigValidationError): void {
  const surfaces = [
    error.message,
    String(error),
    String(error.stack),
    JSON.stringify(summarizeError(error)),
    JSON.stringify(redactValue(error)),
    JSON.stringify(redactValue({ nested: { error }, list: [error] })),
    JSON.stringify(error.safeIssues),
  ];
  for (const surface of surfaces) assert.ok(!surface.includes(MARKER), surface);
}

class Capture implements CliWriter {
  text = '';
  write(chunk: string): boolean {
    this.text += chunk;
    return true;
  }
}

const fixed = (path: string | null): BinaryResolver => ({ resolve: () => path });
const NOW = new Date('2026-12-19T03:15:00.000Z');

describe('ローダーが投げる ConfigValidationError（ZodError 互換）', () => {
  const dir = tempDir('loaders');

  it('policies: 固定フィールドの不正はフィールド名とコードを示す', () => {
    const error = rejected(() => loadPolicyConfig(writeYaml(dir, 'p-fixed.yaml', policiesFixedField())));
    assert.deepEqual(error.safeIssues, [{ path: 'quota.safetyBufferPercent', code: 'invalid_type' }]);
    assert.equal(error.message, 'schema validation failed (quota.safetyBufferPercent:invalid_type)');
    assert.deepEqual(summarizeError(error), { name: 'ConfigValidationError', message: error.message });
    assertNoMarker(error);
  });

  it('policies: record キー配下の不正は <key>（キー名・固定名と同名のキー・値は出ない）', () => {
    const error = rejected(() => loadPolicyConfig(writeYaml(dir, 'p-record.yaml', policiesRecordKey())));
    const paths = error.safeIssues.map((i) => `${i.path}:${i.code}`);
    assert.deepEqual(paths, ['routing.weightPresets.<key>.suitability:too_small', 'routing.weightPresets.<key>.contextContinuity:invalid_type', 'routing.weightPresets.<key>.suitability:too_small', 'routing.weightPresets.<key>.contextContinuity:invalid_type']);
    assert.ok(!error.message.includes(`weightPresets.${COLLIDING}`), error.message);
    assertNoMarker(error);
  });

  it('models: 固定フィールドの不正はフィールド名・添字・コードを示す', () => {
    const error = rejected(() => loadModelsConfig(writeYaml(dir, 'm-fixed.yaml', modelsFixedField())));
    assert.deepEqual(
      error.safeIssues.map((i) => i.path),
      ['profiles.0.tier'],
    );
    assertNoMarker(error);
  });

  it('models: suitabilityPriors の利用者キー（custom）は <key>、custom の message は出ない', () => {
    const error = rejected(() => loadModelsConfig(writeYaml(dir, 'm-record.yaml', modelsRecordKey())));
    assert.deepEqual(error.safeIssues, [
      { path: 'profiles.0.suitabilityPriors.<key>', code: 'custom' },
      { path: 'profiles.0.suitabilityPriors.<key>', code: 'custom' },
    ]);
    assert.ok(!error.message.includes('must be a TaskKind'), error.message);
    assert.ok(!error.message.includes(`suitabilityPriors.${COLLIDING}`), error.message);
    assertNoMarker(error);
  });

  it('models: 利用者の ID を埋め込む superRefine の message は隠し、パスとコードだけを示す', () => {
    const error = rejected(() => loadModelsConfig(writeYaml(dir, 'm-custom.yaml', modelsCustomWithUserId())));
    assert.deepEqual(error.safeIssues, [{ path: 'bindings.0.accountPoolId', code: 'custom' }]);
    // 生の issue の message は利用者の ID を含む。出力境界へは通さない
    assert.ok(error.issues.some((i) => i.message.includes(MARKER)), 'fixture: custom message に ID が入る');
    assertNoMarker(error);
  });

  it('task-packet template: 固定フィールド・入れ子の固定フィールドを示し、未知キー名と値は出ない', () => {
    const error = rejected(() => loadTaskPacketTemplate(writeYaml(dir, 't-fixed.yaml', templateFixedField())));
    const paths = error.safeIssues.map((i) => `${i.path}:${i.code}`).sort();
    assert.deepEqual(paths, ['(root):unrecognized_keys', 'acceptanceCriteria:too_small', 'permissions.delegate:invalid_value']);
    assertNoMarker(error);
  });

  it('mergePolicies（下位層の上書き）も、検証エラーは安全化したパスを持つ', () => {
    const base = loadPolicyConfig(join(repoRoot, 'config', 'policies.yaml'));
    const override = { routing: { weightPresets: { [`${MARKER}Preset`]: { suitability: 1 } } } } as unknown as PartialPolicyOverride;
    const error = rejected(() => mergePolicies(base, override));
    assert.ok(error.safeIssues.length > 0);
    assert.ok(error.safeIssues.every((i) => i.path.startsWith('routing.weightPresets.<key>')), JSON.stringify(error.safeIssues));
    assertNoMarker(error);
    const unknown = rejected(() => mergePolicies(base, { [`${MARKER}Unknown`]: 1 } as unknown as PartialPolicyOverride));
    assert.deepEqual(unknown.safeIssues, [{ path: '(root)', code: 'unrecognized_keys' }]);
    assertNoMarker(unknown);
  });

  it('既存の ZodError 前提（instanceof ZodError / Error・生の issues）は変わらない', () => {
    const error = rejected(() => loadModelsConfig(writeYaml(dir, 'm-compat.yaml', modelsRecordKey())));
    assert.ok(error instanceof z.ZodError);
    assert.ok(error instanceof Error);
    assert.ok(error.issues.some((i) => i.path.join('.') === `profiles.0.suitabilityPriors.${MARKER}Kind`));
    assert.equal(error.name, 'ConfigValidationError');
    assert.ok(Object.keys(error).every((key) => key !== 'message'), 'message は列挙されない');
  });

  it('PolicyViolationError（緩和の拒否）は従来どおり ZodError ではない', () => {
    const base = loadPolicyConfig(join(repoRoot, 'config', 'policies.yaml'));
    try {
      mergePolicies(base, { allowPaidApi: true });
      assert.fail('relaxation must be rejected');
    } catch (error) {
      assert.ok(!(error instanceof z.ZodError));
      assert.equal((error as Error).name, 'PolicyViolationError');
      assert.equal(safeConfigIssuesOf(error), undefined);
    }
  });

  it('構文エラー・読めないファイルは ConfigValidationError にしない', () => {
    assert.throws(() => loadPolicyConfig(join(dir, 'missing.yaml')), (e: unknown) => !(e instanceof ConfigValidationError));
  });
});

describe('summarizeError / redactValue は ConfigValidationError の目印だけを信用する', () => {
  it('名前・issues・safeIssues を真似ただけのエラーは、安全化済みとして扱わない', () => {
    const fake = Object.assign(new Error(`password=${MARKER}`), {
      name: 'ConfigValidationError',
      safeIssues: [{ path: 'forged.field', code: 'custom' }],
      issues: [{ path: ['forged', MARKER], code: 'custom' }],
    });
    const summary = summarizeError(fake);
    assert.ok(!summary.message.includes('forged.field'), summary.message);
    assert.ok(!summary.message.includes(MARKER), summary.message);
  });

  it('message を上書きされても、要約は安全化済みの issue 一覧から作る（message を信用しない）', () => {
    const error = rejected(() => loadModelsConfig(writeYaml(tempDir('tamper'), 'm.yaml', modelsRecordKey())));
    Object.defineProperty(error, 'message', { value: `leaked ${MARKER}`, configurable: true });
    const summary = summarizeError(error);
    assert.ok(!summary.message.includes(MARKER), summary.message);
    assert.equal(summary.message, 'schema validation failed (profiles.0.suitabilityPriors.<key>:custom, profiles.0.suitabilityPriors.<key>:custom)');
    assert.ok(!JSON.stringify(redactValue({ error })).includes(MARKER));
  });

  it('ルートスキーマの無い一般の ZodError は、従来どおり数値の添字以外を全て <key> にする', () => {
    try {
      SuitabilityPriorsSchema.parse({ [MARKER]: 1 });
      assert.fail('must throw');
    } catch (error) {
      assert.ok(error instanceof z.ZodError);
      assert.equal(safeConfigIssuesOf(error), undefined);
      assert.deepEqual(summarizeError(error), { name: 'ZodError', message: 'schema validation failed (<key>:custom)' });
    }
  });

  it('issue が 8 件を超えるときは件数だけを添える', () => {
    const doc = readYaml('config/models.example.yaml');
    doc.profiles[0].suitabilityPriors = Object.fromEntries(Array.from({ length: 12 }, (_, i) => [`${MARKER}${i}`, 1]));
    const error = rejected(() => loadModelsConfig(writeYaml(tempDir('many'), 'm.yaml', doc)));
    assert.equal(error.safeIssues.length, 12);
    assert.match(error.message, /^schema validation failed \((profiles\.0\.suitabilityPriors\.<key>:custom, ){8}\+4 more\)$/);
  });
});

describe('doctor の config チェック', () => {
  /** `config/` を複製した一時リポジトリ（Skill 配置は不要。config チェックだけを見る）。 */
  function makeRepo(label: string): string {
    const dir = tempDir(`doctor ${label}`);
    cpSync(join(repoRoot, 'config'), join(dir, 'config'), { recursive: true });
    return dir;
  }
  /** config チェックが fail で、出力全体に目印が無いことを確かめたうえで、`prefix` で始まる詳細行を返す。 */
  const detail = (repo: string, prefix: string): string => {
    const report = runDoctor({ repoRoot: repo, binaryResolver: fixed(null), now: () => NOW });
    const config = report.checks.find((c) => c.id === 'config');
    assert.equal(config?.status, 'fail');
    assert.ok(!formatDoctorReport(report).includes(MARKER) && !JSON.stringify(report).includes(MARKER), 'doctor の出力に目印が出ない');
    return config?.details.find((d) => d.startsWith(prefix)) ?? '';
  };

  it('policies: 固定フィールド名が出る / record キー配下は <key>', () => {
    const fixedRepo = makeRepo('p-fixed');
    writeYaml(join(fixedRepo, 'config'), 'policies.yaml', policiesFixedField());
    assert.match(detail(fixedRepo, 'policies: invalid'), /^policies: invalid \(config\/policies\.yaml\) schema: quota\.safetyBufferPercent:invalid_type$/);

    const recordRepo = makeRepo('p-record');
    writeYaml(join(recordRepo, 'config'), 'policies.yaml', policiesRecordKey());
    const line = detail(recordRepo, 'policies: invalid');
    assert.match(line, /schema: routing\.weightPresets\.<key>\.suitability:too_small/);
    assert.ok(!line.includes(`weightPresets.${COLLIDING}`), line);
  });

  it('models: 固定フィールド名が出る / record キー配下は <key>', () => {
    const fixedRepo = makeRepo('m-fixed');
    writeYaml(join(fixedRepo, 'config'), 'models.example.yaml', modelsFixedField());
    assert.match(detail(fixedRepo, 'models: invalid'), /schema: profiles\.0\.tier:/);

    const recordRepo = makeRepo('m-record');
    writeYaml(join(recordRepo, 'config'), 'models.example.yaml', modelsRecordKey());
    assert.match(detail(recordRepo, 'models: invalid'), /schema: profiles\.0\.suitabilityPriors\.<key>:custom, profiles\.0\.suitabilityPriors\.<key>:custom$/);
  });

  it('task-packet template: 固定フィールド名が出て、未知キー名は出ない', () => {
    const repo = makeRepo('t-fixed');
    writeYaml(join(repo, 'config'), 'task-packet.template.yaml', templateFixedField());
    const line = detail(repo, 'task-packet template: invalid');
    assert.match(line, /acceptanceCriteria:too_small/);
    assert.match(line, /permissions\.delegate:invalid_value/);
    assert.match(line, /\(root\):unrecognized_keys/);
  });

  it('CLI の doctor --json の全体にも目印は出ない', async () => {
    const repo = makeRepo('cli-json');
    writeYaml(join(repo, 'config'), 'models.example.yaml', modelsRecordKey());
    const out = new Capture();
    await runCli(['doctor', '--json', '--repo', repo], { stdout: out, stderr: new Capture(), binaryResolver: fixed(null), now: () => NOW });
    assert.ok(out.text.includes('profiles.0.suitabilityPriors.<key>:custom'), out.text);
    assert.ok(!out.text.includes(MARKER), out.text);
  });
});

describe('scripts/validate-config.ts（npm run check:config）', () => {
  /** `scripts/` + `src/`（リンク）+ 設定を持つ一時リポジトリ。 */
  function makeRepo(): string {
    const dir = tempDir('validate-config');
    mkdirSync(join(dir, 'scripts'));
    copyFileSync(join(repoRoot, 'scripts', 'validate-config.ts'), join(dir, 'scripts', 'validate-config.ts'));
    copyFileSync(join(repoRoot, 'package.json'), join(dir, 'package.json'));
    symlinkSync(join(repoRoot, 'src'), join(dir, 'src'), 'dir');
    symlinkSync(join(repoRoot, 'node_modules'), join(dir, 'node_modules'), 'dir');
    cpSync(join(repoRoot, 'config'), join(dir, 'config'), { recursive: true });
    return dir;
  }
  const run = (dir: string): { status: number | null; stderr: string; stdout: string } =>
    spawnSync(process.execPath, [join(dir, 'scripts', 'validate-config.ts')], { cwd: dir, encoding: 'utf8' });

  it('固定フィールド名（policies / models / template）がコード付きで出る', () => {
    const dir = makeRepo();
    writeYaml(join(dir, 'config'), 'policies.yaml', policiesFixedField());
    writeYaml(join(dir, 'config'), 'models.example.yaml', modelsFixedField());
    writeYaml(join(dir, 'config'), 'task-packet.template.yaml', templateFixedField());
    const result = run(dir);
    assert.equal(result.status, 1, result.stderr);
    assert.match(result.stderr, /FAIL config\/policies\.yaml\n  - quota\.safetyBufferPercent: invalid_type/);
    assert.match(result.stderr, /FAIL config\/models\.example\.yaml\n  - profiles\.0\.tier: /);
    assert.match(result.stderr, /FAIL config\/task-packet\.template\.yaml/);
    assert.match(result.stderr, /  - acceptanceCriteria: too_small/);
    assert.match(result.stderr, /  - permissions\.delegate: invalid_value/);
    assert.match(result.stderr, /  - \(root\): unrecognized_keys/);
    assert.match(result.stderr, /config validation failed: 3\/3 file\(s\)/);
    assert.ok(!(result.stderr + result.stdout).includes(MARKER), result.stderr);
  });

  it('record キー配下は <key>。キー名・固定名と同名のキー・値・custom の message は出ない', () => {
    const dir = makeRepo();
    writeYaml(join(dir, 'config'), 'policies.yaml', policiesRecordKey());
    writeYaml(join(dir, 'config'), 'models.example.yaml', modelsRecordKey());
    const result = run(dir);
    assert.equal(result.status, 1, result.stderr);
    assert.match(result.stderr, /  - routing\.weightPresets\.<key>\.suitability: too_small/);
    assert.match(result.stderr, /  - profiles\.0\.suitabilityPriors\.<key>: custom/);
    assert.ok(!result.stderr.includes(`weightPresets.${COLLIDING}`) && !result.stderr.includes(`suitabilityPriors.${COLLIDING}`), result.stderr);
    assert.ok(!result.stderr.includes('must be a TaskKind'), result.stderr);
    assert.ok(!(result.stderr + result.stdout).includes(MARKER), result.stderr);
  });

  it('正常な設定は PASS のまま', () => {
    const result = run(makeRepo());
    assert.equal(result.status, 0, result.stderr);
    assert.match(result.stdout, /config validation passed: 3\/3 file\(s\)/);
  });
});

describe('CLI（plan / run / mcp 起動）の設定読込エラー', () => {
  const dir = tempDir('cli');
  const goodModels = writeYaml(dir, 'models.yaml', readYaml('config/models.example.yaml'));
  const goodPolicy = join(repoRoot, 'config', 'policies.yaml');
  const git = (cwd: string, ...args: string[]): void => {
    execFileSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@example.invalid', ...args], { cwd, stdio: 'ignore' });
  };
  /** 最小の Git リポジトリ（`run --task` が作業ツリーの状態を読む）。 */
  function makeTarget(): string {
    const root = tempDir('target');
    git(root, 'init', '-q');
    mkdirSync(join(root, 'src'), { recursive: true });
    writeFileSync(join(root, 'src', 'a.ts'), 'export const a = 1;\n');
    git(root, 'add', '-A');
    git(root, 'commit', '-q', '-m', 'init');
    return root;
  }
  const writeTask = (over: Doc = {}): string => {
    const file = join(tempDir('task'), 'task.yaml');
    writeFileSync(
      file,
      stringifyYaml({ objective: 'Add a helper', kind: 'feature', allowedPaths: ['src'], acceptanceCriteria: ['tests pass'], risk: 'normal', complexity: 1, implementationLoad: 1, ...over }),
    );
    return file;
  };
  async function cli(argv: string[]): Promise<{ code: number; out: string; err: string }> {
    const out = new Capture();
    const err = new Capture();
    const code = await runCli(argv, { stdout: out, stderr: err, now: () => NOW });
    return { code, out: out.text, err: err.text };
  }

  it('run --task: policy / models の検証エラーは、直す項目を示して終了コード 2（値・キー名は出さない）', async () => {
    const root = makeTarget();
    const task = writeTask();
    const badPolicy = writeYaml(dir, 'policies-fixed.yaml', policiesFixedField());
    const a = await cli(['run', '--task', task, '--repo', root, '--policy', badPolicy, '--models', goodModels]);
    assert.equal(a.code, 2, a.err);
    assert.match(a.err, /the policy or models config could not be loaded \(check --policy \/ --models\): policies: quota\.safetyBufferPercent:invalid_type\n$/);

    const badRecord = writeYaml(dir, 'models-record.yaml', modelsRecordKey());
    const b = await cli(['run', '--task', task, '--repo', root, '--policy', goodPolicy, '--models', badRecord]);
    assert.equal(b.code, 2, b.err);
    assert.match(b.err, /: models: profiles\.0\.suitabilityPriors\.<key>:custom, profiles\.0\.suitabilityPriors\.<key>:custom\n$/);

    for (const result of [a, b]) assert.ok(!(result.out + result.err).includes(MARKER) && !(result.out + result.err).includes(`suitabilityPriors.${COLLIDING}`), result.err);
  });

  it('run --task: 読めない設定は従来どおりの固定文言（項目なし）', async () => {
    const r = await cli(['run', '--task', writeTask(), '--repo', makeTarget(), '--policy', join(dir, 'missing.yaml'), '--models', goodModels]);
    assert.equal(r.code, 2);
    assert.equal(r.err, 'mochiya: the policy or models config could not be loaded (check --policy / --models)\n');
  });

  it('plan --dry-run --input / mcp: 最上位の summarizeError が、ローダーの安全化したパスを出す（終了コードは 1 のまま）', async () => {
    const input = join(dir, 'input.yaml');
    writeFileSync(input, 'plan: {}\n');
    for (const [policy, models, expected] of [
      [writeYaml(dir, 'policies-fixed2.yaml', policiesFixedField()), goodModels, /^mochiya: ConfigValidationError: schema validation failed \(quota\.safetyBufferPercent:invalid_type\)\n$/],
      [writeYaml(dir, 'policies-record2.yaml', policiesRecordKey()), goodModels, /\(routing\.weightPresets\.<key>\.suitability:too_small, routing\.weightPresets\.<key>\.contextContinuity:invalid_type, /],
      [goodPolicy, writeYaml(dir, 'models-record2.yaml', modelsRecordKey()), /\(profiles\.0\.suitabilityPriors\.<key>:custom, profiles\.0\.suitabilityPriors\.<key>:custom\)\n$/],
      [goodPolicy, writeYaml(dir, 'models-custom2.yaml', modelsCustomWithUserId()), /\(bindings\.0\.accountPoolId:custom\)\n$/],
    ] as const) {
      for (const argv of [
        ['plan', '--dry-run', '--input', input, '--policy', policy, '--models', models, '--db', ':memory:'],
        ['mcp', '--policy', policy, '--models', models, '--db', ':memory:'],
      ]) {
        const r = await cli(argv);
        assert.equal(r.code, 1, `${argv[0]}: ${r.err}`);
        assert.match(r.err, expected, argv[0]);
        assert.ok(!(r.out + r.err).includes(MARKER), r.err);
        assert.ok(!r.err.includes(`<key>.<key>`), '固定のフィールド名まで <key> に潰れていない');
      }
    }
  });

  it('タスク入力: 不正な固定フィールドは項目名を示し、未知キー名・値は出ない', async () => {
    const root = makeTarget();
    const bad = writeTask({
      acceptanceCriteria: [],
      [`${MARKER}Extra`]: `${MARKER}Value`,
      estimatedDemand: [{ poolId: `${MARKER}Pool`, low: 50, high: 10 }],
    });
    const r = await cli(['run', '--task', bad, '--repo', root, '--policy', goodPolicy, '--models', goodModels]);
    assert.equal(r.code, 2, r.err);
    assert.match(r.err, /task file is invalid: /);
    assert.match(r.err, /acceptanceCriteria:too_small/);
    assert.match(r.err, /\(root\):unrecognized_keys/);
    assert.match(r.err, /estimatedDemand\.0:require low <= high/);
    assert.ok(!(r.out + r.err).includes(MARKER), r.err);
  });
});

describe('ConfigValidationError の独立レビュー R1-1 / R1-2', () => {
  it('R1-1: サブクラスで instanceof を判定しても、基底クラスのインスタンスは真にならない', () => {
    class DerivedConfigValidationError extends ConfigValidationError {}
    const error = z.object({ a: z.string() }).safeParse({ a: 1 }).error;
    assert.ok(error);
    const base = new ConfigValidationError(error, z.object({ a: z.string() }));
    const derived = new DerivedConfigValidationError(error, z.object({ a: z.string() }));
    assert.equal(base instanceof DerivedConfigValidationError, false);
    assert.equal(derived instanceof DerivedConfigValidationError, true);
    assert.equal(derived instanceof ConfigValidationError, true);
    assert.equal(base instanceof ConfigValidationError, true);
  });

  it('R1-2: プログラムで作った ZodError の未知の code は表示せず unknown にする', () => {
    const marker = 'MARKER-CODE-7f3a';
    const forged = new z.ZodError([{ code: marker, path: ['a'], message: 'x', input: undefined } as unknown as z.core.$ZodIssue]);
    const error = new ConfigValidationError(forged, z.object({ a: z.string() }));
    assert.deepEqual(error.safeIssues, [{ path: 'a', code: 'unknown' }]);
    assert.ok(!JSON.stringify(summarizeError(error)).includes(marker));
    assert.ok(!String(error).includes(marker));
  });
});
