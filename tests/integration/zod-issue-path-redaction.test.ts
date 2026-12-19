/**
 * Issue #47 回帰テスト: Zod issue パスに利用者のキー（z.record のキー・未知キー）を出さない。
 *
 * AO-014 で doctor の config チェックと `config migrate` に入れた `safeIssuePath()` を、他の出力・保存経路にも広げた。
 * - 永続化境界（`SqliteStorage` の Zod 検証）: 例外メッセージ・永続化テーブルにキーが残らない
 * - `scripts/validate-config.ts`: 標準エラー出力にキー名・Zod メッセージ（未知キー名や設定値を含みうる）が出ない
 * - `summarizeError`: `loadModelsConfig` などが投げる `ZodError` の `message`（issue 一覧の JSON）をそのまま出さない
 * - インストール台帳の検証理由
 * - `safeIssuePath` のスキーマ対応（array / record / union / 包み等の形ごと）と、`redactValue` の入れ子 Error
 * 各ケースは、固定フィールド名と同名のキー（例: `modelId`）も使う。
 *
 * MCP ツール引数 / 実行時パケット検証は `mcp-and-cli.test.ts`、controller の検証は `controller-core.test.ts`、
 * Codex の応答検証は `tests/unit/quota-adapters.test.ts` にある。
 * 実 LLM・実エージェント CLI・実ホームには触れない（一時ディレクトリだけ）。
 * 実行: node --test tests/integration/zod-issue-path-redaction.test.ts
 */
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { copyFileSync, cpSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { after, describe, it } from 'node:test';
import { fileURLToPath } from 'node:url';
import { z } from 'zod';
import { readManifest } from '../../scripts/lib/install-manifest.ts';
import { safeIssuePath } from '../../src/core/config/issue-path.ts';
import { loadModelsConfig } from '../../src/core/config/loader.ts';
import { SuitabilityPriorsSchema } from '../../src/core/contracts/schemas.ts';
import type { DecisionRecord } from '../../src/core/contracts/schemas.ts';
import { redactValue, sanitizeWhitelistedRecord, summarizeError } from '../../src/core/redaction/redact.ts';
import { SqliteStorage, StorageValidationError } from '../../src/storage/index.ts';

const repoRoot = resolve(dirname(fileURLToPath(import.meta.url)), '..', '..');
const tempRoot = mkdtempSync(join(tmpdir(), 'mochiya issue47 '));
after(() => rmSync(tempRoot, { recursive: true, force: true }));
let seq = 0;
function tempDir(label: string): string {
  seq += 1;
  const dir = join(tempRoot, `${label} ${seq}`);
  mkdirSync(dir, { recursive: true });
  return dir;
}

/** 利用者が決めるキーの代わりに使う、他のどこにも現れない目印。 */
const SENTINEL = 'zzIssue47SentinelKey';
/** 固定フィールド名（`modelId`）と同名のキー。record の直後なので利用者キーとして伏せる。 */
const COLLIDING = 'modelId';

const decision = (overrides: Partial<DecisionRecord>): DecisionRecord => ({
  decisionId: 'decision-issue47',
  runId: 'run-issue47',
  taskId: 'task-issue47',
  attemptId: null,
  decidedAt: '2026-12-19T03:15:00.000Z',
  policyVersion: 1,
  catalogVersion: 'catalog-1',
  weightPreset: 'balanced',
  snapshotIds: [],
  planEpochs: {},
  requested: { routeId: null, source: 'router' },
  selected: null,
  executed: 'pending',
  billingPath: { class: 'unknown', verification: 'unverified', evidence: [] },
  candidates: [],
  exclusions: [],
  outcome: 'paused',
  summary: 'issue 47',
  ...overrides,
});

describe('永続化境界（SqliteStorage）の Zod 検証エラーに record のキーを出さない', () => {
  const dbPath = join(tempDir('db'), 'state.sqlite');
  const storage = new SqliteStorage({ dbPath });
  after(() => storage.close());

  const rejected = (record: DecisionRecord): string => {
    try {
      storage.decisions.insert(record);
    } catch (error) {
      assert.ok(error instanceof StorageValidationError, String(error));
      return error.message;
    }
    return assert.fail('invalid decision must be rejected');
  };

  it('planEpochs のキー（任意名・固定フィールド名と同名）は <key> になる', () => {
    const message = rejected(decision({ planEpochs: { [SENTINEL]: -1, [COLLIDING]: -1 } }));
    assert.ok(!message.includes(SENTINEL), message);
    assert.ok(!message.includes(`planEpochs.${COLLIDING}`), message);
    assert.match(message, /^invalid decision \(planEpochs\.<key>:too_small, planEpochs\.<key>:too_small\)$/);
  });

  it('入れ子の record（candidates[].components）のキーも <key> になり、添字と固定フィールド名は残る', () => {
    const message = rejected(decision({ candidates: [{ planId: 'plan-a', score: 1, components: { [SENTINEL]: Number.POSITIVE_INFINITY, [COLLIDING]: Number.NaN } }] }));
    assert.ok(!message.includes(SENTINEL), message);
    assert.ok(!message.includes(`components.${COLLIDING}`), message);
    assert.match(message, /candidates\.0\.components\.<key>:/);
  });

  it('検証に失敗した値は保存されず、永続化テーブルにもキーが残らない', () => {
    assert.deepEqual(storage.decisions.listByRun('run-issue47'), []);
    assert.ok(!JSON.stringify(storage.inspectPersistedTablesForTest()).includes(SENTINEL));
  });
});

describe('scripts/validate-config.ts は標準エラー出力にキー名と Zod メッセージを出さない', () => {
  /** `scripts/` + `src/`（リンク）+ 設定を持つ一時リポジトリ。`models.example.yaml` だけ不正なキーに差し替える。 */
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

  it('suitabilityPriors の任意キー・固定フィールド名と同名のキーは <key>、未知キー名を含む Zod メッセージも出さない', () => {
    const dir = makeRepo();
    const modelsPath = join(dir, 'config', 'models.example.yaml');
    const original = readFileSync(modelsPath, 'utf8');
    const target = 'suitabilityPriors: { feature: 70, bugfix: 70, refactor: 65 }';
    assert.ok(original.includes(target), 'fixture drifted');
    writeFileSync(modelsPath, original.replace(target, `suitabilityPriors: { feature: 70, ${SENTINEL}: 1, ${COLLIDING}: 2 }\n    ${SENTINEL}Extra: true`));
    const result = spawnSync(process.execPath, [join(dir, 'scripts', 'validate-config.ts')], { cwd: dir, encoding: 'utf8' });
    assert.equal(result.status, 1, result.stderr);
    assert.ok(!result.stderr.includes(SENTINEL), result.stderr);
    assert.ok(!result.stdout.includes(SENTINEL), result.stdout);
    assert.ok(!result.stderr.includes(`suitabilityPriors.${COLLIDING}`), result.stderr);
    assert.match(result.stderr, /profiles\.0\.suitabilityPriors\.<key>: custom/);
    assert.match(result.stderr, /profiles\.0: unrecognized_keys/);
    assert.ok(!result.stderr.includes('Unrecognized key'), 'Zod の message（未知キー名を含む）は出さない');
    assert.ok(!result.stderr.includes('must be a TaskKind'), 'custom の message（設定値を含みうる）は出さない');
  });

  it('正常な設定は PASS のまま', () => {
    const result = spawnSync(process.execPath, [join(makeRepo(), 'scripts', 'validate-config.ts')], { encoding: 'utf8' });
    assert.equal(result.status, 0, result.stderr);
    assert.match(result.stdout, /config validation passed/);
  });
});

describe('summarizeError は ZodError の message（issue 一覧の JSON）を出さない', () => {
  it('loadModelsConfig が投げる ZodError からも、record のキーを出さない', () => {
    const dir = tempDir('summarize');
    const file = join(dir, 'models.yaml');
    const original = readFileSync(join(repoRoot, 'config', 'models.example.yaml'), 'utf8');
    writeFileSync(file, original.replace('suitabilityPriors: { feature: 70, bugfix: 70, refactor: 65 }', `suitabilityPriors: { ${SENTINEL}: 1, ${COLLIDING}: 2 }`));
    let thrown: unknown;
    try {
      loadModelsConfig(file);
    } catch (error) {
      thrown = error;
    }
    assert.ok(thrown instanceof z.ZodError, 'fixture must fail schema validation');
    assert.ok(thrown.issues.some((i) => i.path.includes(SENTINEL)), '生の issues（ZodError 互換）にはキーが残る。出力境界でだけ伏せる');
    assert.ok(!thrown.message.includes(SENTINEL), 'ConfigValidationError.message は安全な要約に差し替わっている');
    const summary = summarizeError(thrown);
    assert.equal(summary.name, 'ConfigValidationError');
    assert.ok(!summary.message.includes(SENTINEL), summary.message);
    assert.ok(!summary.message.includes(`suitabilityPriors.${COLLIDING}`), summary.message);
    // ローダーがルートスキーマで安全化している。固定フィールド名（profiles / suitabilityPriors）と添字は残り、record のキーだけ <key>
    assert.match(summary.message, /^schema validation failed \(profiles\.0\.suitabilityPriors\.<key>:custom, profiles\.0\.suitabilityPriors\.<key>:custom\)$/);
  });

  it('ルートスキーマの無い一般の ZodError は、従来どおり数値の添字以外を全て <key> にする', () => {
    const parsed = SuitabilityPriorsSchema.safeParse({ [SENTINEL]: 1 });
    assert.ok(!parsed.success);
    const summary = summarizeError(Object.assign(new Error('x'), { name: 'ZodError', issues: parsed.error.issues }));
    assert.ok(!summary.message.includes(SENTINEL), summary.message);
    assert.match(summary.message, /^schema validation failed \(<key>:custom\)$/);
  });

  it('ZodError 以外のエラーは従来どおり（name と伏せ字化した message）', () => {
    assert.deepEqual(summarizeError(new TypeError('boom')), { name: 'TypeError', message: 'boom' });
    assert.deepEqual(summarizeError('plain'), { name: 'NonError', message: 'plain' });
  });
});

describe('インストール台帳の検証理由に未知キー・record のキーを出さない', () => {
  it('台帳の不正な形は パス:コード だけを理由にする', () => {
    const root = tempDir('manifest');
    mkdirSync(join(root, '.mochiya'));
    writeFileSync(join(root, '.mochiya', 'install-manifest.json'), JSON.stringify({ [SENTINEL]: 1, entries: [{ [COLLIDING]: 'x' }] }));
    const read = readManifest(root);
    assert.equal(read.state, 'invalid');
    const reason = read.state === 'invalid' ? read.reason : '';
    assert.match(reason, /^manifest schema: /);
    assert.ok(!reason.includes(SENTINEL), reason);
  });
});

describe('safeIssuePath: ルートスキーマを辿って、利用者のキーだけを <key> にする', () => {
  const Local = z.object({ outer: z.record(z.string(), z.object({ inner: z.number() })), plain: z.object({ leaf: z.string() }) });

  it('ルートスキーマが無ければ、数値の添字以外は全て <key>（取りこぼしは出さない側）', () => {
    assert.equal(safeIssuePath(['outer', SENTINEL, 'inner']), '<key>.<key>.<key>');
    assert.equal(safeIssuePath(['list', 2, 'leaf']), '<key>.2.<key>');
    assert.equal(safeIssuePath([]), '(root)');
  });

  it('渡すと固定フィールド名と添字は残し、record のキーは（固定名と同名でも）<key>', () => {
    assert.equal(safeIssuePath(['outer', SENTINEL, 'inner'], Local), 'outer.<key>.inner');
    assert.equal(safeIssuePath(['outer', 'inner', 'inner'], Local), 'outer.<key>.inner');
    assert.equal(safeIssuePath(['plain', 'leaf'], Local), 'plain.leaf');
    assert.equal(safeIssuePath(['plain', SENTINEL], Local), 'plain.<key>');
    assert.equal(safeIssuePath([], Local), '(root)');
  });

  it('R2: array(record(...)) の中の record キーは、固定フィールド名と同名でも <key>', () => {
    const Outer = z.object({ outer: z.array(z.record(z.string(), z.number())) });
    assert.equal(safeIssuePath(['outer', 0, COLLIDING], Outer), 'outer.0.<key>');
    assert.equal(safeIssuePath(['outer', 3, SENTINEL], Outer), 'outer.3.<key>');
    // 実際の Zod が出すパスでも確かめる
    const parsed = Outer.safeParse({ outer: [{ [COLLIDING]: 'x', [SENTINEL]: 'y' }] });
    assert.ok(!parsed.success);
    const paths = parsed.error.issues.map((i) => safeIssuePath(i.path, Outer));
    assert.deepEqual(paths, ['outer.0.<key>', 'outer.0.<key>']);
  });

  it('R2: ルート自体が record のスキーマ（SuitabilityPriorsSchema）でも、キーは <key>', () => {
    const parsed = SuitabilityPriorsSchema.safeParse({ [COLLIDING]: 2, [SENTINEL]: 2 });
    assert.ok(!parsed.success);
    assert.ok(parsed.error.issues.some((i) => i.path.includes(COLLIDING)), 'fixture: パスに固定名と同名のキーが入る');
    const paths = parsed.error.issues.map((i) => safeIssuePath(i.path, SuitabilityPriorsSchema));
    assert.ok(paths.every((p) => p === '<key>'), paths.join('|'));
    assert.ok(!JSON.stringify(summarizeError(parsed.error)).includes(SENTINEL));
    assert.ok(!JSON.stringify(summarizeError(parsed.error)).includes(COLLIDING));
  });

  it('R2: optional / nullable / default / effects / lazy / pipeline / branded / readonly の包みを外して辿る', () => {
    const Inner = z.record(z.string(), z.object({ modelId: z.number() }));
    type Node = { child?: Node | undefined };
    const Wrapped = z.object({
      opt: Inner.optional(),
      nul: Inner.nullable(),
      def: Inner.default({}),
      eff: Inner.refine(() => true),
      lazy: z.lazy(() => Inner),
      pipe: z.pipe(Inner, z.record(z.string(), z.object({ modelId: z.number() }))),
      brand: Inner.brand<'b'>(),
      ro: Inner.readonly(),
      catchy: Inner.catch({}),
    });
    for (const field of ['opt', 'nul', 'def', 'eff', 'lazy', 'pipe', 'brand', 'ro', 'catchy']) {
      assert.equal(safeIssuePath([field, COLLIDING, 'modelId'], Wrapped), `${field}.<key>.modelId`, field);
    }
    const Recursive: z.ZodType<Node> = z.lazy(() => z.object({ child: Recursive.optional() }));
    assert.equal(safeIssuePath(['child', 'child', SENTINEL], Recursive), 'child.child.<key>');
  });

  it('R2: tuple / set は添字を残し、catchall / passthrough の未知キーは <key>', () => {
    const Shape = z.object({
      pair: z.tuple([z.object({ a: z.number() }), z.record(z.string(), z.number())]),
      tags: z.set(z.object({ t: z.number() })),
      extra: z.object({ known: z.number() }).catchall(z.object({ known: z.number() })),
      open: z.object({ known: z.number() }).passthrough(),
    });
    assert.equal(safeIssuePath(['pair', 0, 'a'], Shape), 'pair.0.a');
    assert.equal(safeIssuePath(['pair', 1, 'a'], Shape), 'pair.1.<key>');
    assert.equal(safeIssuePath(['tags', 1, 't'], Shape), 'tags.1.t');
    assert.equal(safeIssuePath(['extra', SENTINEL, 'known'], Shape), 'extra.<key>.known');
    assert.equal(safeIssuePath(['extra', 'known'], Shape), 'extra.known');
    assert.equal(safeIssuePath(['open', SENTINEL], Shape), 'open.<key>');
  });

  it('R2: union / discriminatedUnion は選択肢を全て候補にし、一つでも利用者キーなら <key>', () => {
    const Union = z.object({
      u: z.union([z.object({ modelId: z.number() }), z.record(z.string(), z.number())]),
      v: z.union([z.object({ modelId: z.number() }), z.object({ other: z.number() })]),
      d: z.discriminatedUnion('kind', [z.object({ kind: z.literal('a'), aField: z.number() }), z.object({ kind: z.literal('b'), bField: z.number() })]),
    });
    assert.equal(safeIssuePath(['u', 'modelId'], Union), 'u.<key>', 'record の選択肢があれば固定名と同名でも伏せる');
    assert.equal(safeIssuePath(['v', 'modelId'], Union), 'v.modelId');
    assert.equal(safeIssuePath(['v', SENTINEL], Union), 'v.<key>');
    assert.equal(safeIssuePath(['d', 'aField'], Union), 'd.aField');
    assert.equal(safeIssuePath(['d', 'bField'], Union), 'd.bField');
    assert.equal(safeIssuePath(['d', SENTINEL], Union), 'd.<key>');
  });

  it('Zod 4: looseObject / strictObject / prefault / nonoptional / transform（pipe）と、record のキー検証（invalid_key）の実際の issue パス', () => {
    const Shape = z.object({
      rec: z.record(z.string().regex(/^[1-5]$/), z.number()),
      loose: z.looseObject({ known: z.number() }),
      strict: z.strictObject({ a: z.number() }),
      non: z.object({ modelId: z.number() }).nonoptional(),
      pre: z.object({ modelId: z.number() }).prefault({ modelId: 1 }),
      tr: z.record(z.string(), z.number()).transform((value) => value),
    });
    assert.equal(safeIssuePath(['loose', SENTINEL], Shape), 'loose.<key>');
    assert.equal(safeIssuePath(['loose', 'known'], Shape), 'loose.known');
    assert.equal(safeIssuePath(['strict', SENTINEL], Shape), 'strict.<key>');
    assert.equal(safeIssuePath(['strict', 'a'], Shape), 'strict.a');
    assert.equal(safeIssuePath(['non', 'modelId'], Shape), 'non.modelId');
    assert.equal(safeIssuePath(['pre', 'modelId'], Shape), 'pre.modelId');
    assert.equal(safeIssuePath(['tr', SENTINEL], Shape), 'tr.<key>');
    // 実際の Zod が出す issue（record のキーが検証に落ちると `invalid_key`、パスにキーが入る）
    const parsed = Shape.safeParse({ rec: { [SENTINEL]: 1 }, loose: { known: 1 }, strict: { a: 1 }, non: { modelId: 1 }, pre: {}, tr: { [SENTINEL]: 'x' } });
    assert.ok(!parsed.success);
    assert.ok(parsed.error.issues.some((i) => i.code === 'invalid_key' && i.path.includes(SENTINEL)), 'fixture: invalid_key のパスにキーが入る');
    for (const issue of parsed.error.issues) assert.ok(!safeIssuePath(issue.path, Shape).includes(SENTINEL), issue.code);
    assert.ok(!JSON.stringify(summarizeError(parsed.error)).includes(SENTINEL));
  });

  it('Zod 4: union の別の選択肢が looseObject / catchall なら、固定フィールド名と同名でも <key>。strictObject なら残す。配列・tuple・set に文字列の要素は <key>', () => {
    const Shape = z.object({
      loose: z.union([z.object({ modelId: z.number() }), z.looseObject({ known: z.number() })]),
      catch: z.union([z.object({ modelId: z.number() }), z.object({ known: z.number() }).catchall(z.number())]),
      strict: z.union([z.object({ modelId: z.number() }), z.strictObject({ known: z.number() })]),
      list: z.array(z.object({ modelId: z.number() })),
      pair: z.tuple([z.object({ modelId: z.number() })]),
      tags: z.set(z.object({ modelId: z.number() })),
    });
    assert.equal(safeIssuePath(['loose', 'modelId'], Shape), 'loose.<key>');
    assert.equal(safeIssuePath(['catch', 'modelId'], Shape), 'catch.<key>');
    assert.equal(safeIssuePath(['strict', 'modelId'], Shape), 'strict.modelId');
    assert.equal(safeIssuePath(['list', 'modelId'], Shape), 'list.<key>');
    assert.equal(safeIssuePath(['pair', 'modelId'], Shape), 'pair.<key>');
    assert.equal(safeIssuePath(['tags', 'modelId'], Shape), 'tags.<key>');
  });

  it('Zod 4: 想定外の種別（map・未知の def.type・def の無い値）は辿れないので、以降の文字列要素を <key> にする', () => {
    const WithMap = z.object({ m: z.map(z.string(), z.object({ modelId: z.number() })) });
    assert.equal(safeIssuePath(['m', SENTINEL, 'modelId'], WithMap), 'm.<key>.<key>');
    const unknown = { _zod: { def: { type: 'zzUnknownNode' } } };
    assert.equal(safeIssuePath(['a', 'b'], unknown), '<key>.<key>');
    assert.equal(safeIssuePath(['a', 'b'], {}), '<key>.<key>');
    assert.equal(safeIssuePath(['a', 'b'], z.object({ a: z.object({ b: z.number() }) })), 'a.b');
    assert.equal(safeIssuePath(['a', 'b'], z.object({ a: {} as unknown as z.ZodType })), 'a.<key>');
    assert.equal(safeIssuePath([Symbol('s'), 'a'], z.object({ a: z.number() })), '<key>.<key>');
  });

  it('複数のルートスキーマを渡すと全て候補にする', () => {
    assert.equal(safeIssuePath(['plain', 'leaf'], [Local, z.object({ other: z.string() })]), 'plain.leaf');
    assert.equal(safeIssuePath(['other'], [Local, z.object({ other: z.string() })]), 'other');
    assert.equal(safeIssuePath(['other'], [Local]), '<key>');
  });
});

describe('R1: redactValue / sanitizeWhitelistedRecord は入れ子の Error（ZodError）の message を素通りさせない', () => {
  const zodError = () => {
    const parsed = SuitabilityPriorsSchema.safeParse({ [SENTINEL]: 2 });
    assert.ok(!parsed.success);
    assert.ok(parsed.error.message.includes(SENTINEL), 'fixture: ZodError.message にはキーが含まれる');
    return parsed.error;
  };

  it('redactValue({ error: ZodError }) の JSON にキーが出ない（name と固定形式の message）', () => {
    const redacted = redactValue({ error: zodError(), list: [zodError()] });
    assert.ok(!JSON.stringify(redacted).includes(SENTINEL), JSON.stringify(redacted));
    assert.deepEqual((redacted as { error: unknown }).error, { name: 'ZodError', message: 'schema validation failed (<key>:custom)' });
  });

  it('通常の Error は従来どおり name と伏せ字化した message だけ', () => {
    assert.deepEqual(redactValue({ error: new TypeError('boom') }), { error: { name: 'TypeError', message: 'boom' } });
  });

  it('sanitizeWhitelistedRecord が許可したキーの値に ZodError があっても、キーが出ない', () => {
    const out = sanitizeWhitelistedRecord({ error: zodError(), note: 'ok', dropped: 'x' }, ['error', 'note']);
    assert.ok(!JSON.stringify(out).includes(SENTINEL), JSON.stringify(out));
    assert.equal(out.note, 'ok');
  });
});

describe('R4: summarizeError は ZodError と名乗るだけのエラーを信用せず、issue の形まで検証する', () => {
  it('issues の要素が不正な形なら例外を投げず、message も使わず固定の文言にする', () => {
    const SECRET_TEXT = `${SENTINEL}=secret-message`;
    const fakes = [
      Object.assign(new Error(SECRET_TEXT), { name: 'ZodError', issues: [{}] }),
      Object.assign(new Error(SECRET_TEXT), { name: 'ZodError', issues: [null] }),
      Object.assign(new Error(SECRET_TEXT), { name: 'ZodError', issues: [{ path: 'a.b', code: 'custom' }] }),
      Object.assign(new Error(SECRET_TEXT), { name: 'ZodError', issues: [{ path: [{}], code: 'custom' }] }),
      Object.assign(new Error(SECRET_TEXT), { name: 'ZodError', issues: [{ path: ['a'], code: 1 }] }),
      Object.assign(new Error(SECRET_TEXT), { name: 'ZodError', issues: 'nope' }),
      Object.assign(new Error(SECRET_TEXT), { name: 'ZodError' }),
    ];
    for (const fake of fakes) {
      assert.deepEqual(summarizeError(fake), { name: 'ZodError', message: 'schema validation failed' });
      assert.ok(!JSON.stringify(redactValue({ fake })).includes(SENTINEL));
    }
  });

  it('形が正しい issue だけなら、通常どおり パス:コード の一覧にする', () => {
    const real = Object.assign(new Error(SENTINEL), { name: 'ZodError', issues: [{ path: ['a', 0, SENTINEL], code: 'custom' }] });
    assert.deepEqual(summarizeError(real), { name: 'ZodError', message: 'schema validation failed (<key>.0.<key>:custom)' });
  });
});

describe('Issue #47 R2: 探索上限・偽の issue コード', () => {
  it('R2-1: union の候補数上限で打ち切ったら、固定フィールド名と同名でも <key> にする', () => {
    const obj = z.object({ modelId: z.number() });
    const rec = z.record(z.string(), z.string().min(2));
    const schema = z.union([...Array<typeof obj>(63).fill(obj), rec] as unknown as [z.ZodTypeAny, z.ZodTypeAny, ...z.ZodTypeAny[]]);
    const result = schema.safeParse({ modelId: 'x' });
    assert.equal(result.success, false);
    for (const issue of result.error!.issues) assert.equal(safeIssuePath(issue.path, schema).includes('modelId'), false);
  });

  it('R2-1: 包みの深さ上限で打ち切ったら、以降の要素を <key> にする', () => {
    let deep: z.ZodTypeAny = z.record(z.string(), z.string().min(2));
    for (let i = 0; i < 33; i++) deep = deep.optional();
    const schema = z.union([z.object({ modelId: z.number() }), deep]);
    const result = schema.safeParse({ modelId: 'x' });
    assert.equal(result.success, false);
    for (const issue of result.error!.issues) assert.equal(safeIssuePath(issue.path, schema).includes('modelId'), false);
    assert.equal(safeIssuePath(['modelId', 'entries'], schema), '<key>.<key>');
  });

  it('Zod 4 の issue コード（invalid_key / invalid_value / invalid_format ほか）は偽物扱いせず パス:コード にする。Zod 3 の旧コードは固定文言', () => {
    for (const code of ['invalid_type', 'too_big', 'too_small', 'invalid_format', 'not_multiple_of', 'unrecognized_keys', 'invalid_union', 'invalid_key', 'invalid_element', 'invalid_value', 'custom']) {
      const real = Object.assign(new Error('ignored'), { name: 'ZodError', issues: [{ path: ['a'], code }] });
      assert.equal(summarizeError(real).message, `schema validation failed (<key>:${code})`, code);
    }
    for (const code of ['invalid_enum_value', 'invalid_literal', 'invalid_string', 'invalid_union_discriminator', 'invalid_date', 'invalid_arguments', 'invalid_return_type', 'unrecognized_key']) {
      const stale = Object.assign(new Error('ignored'), { name: 'ZodError', issues: [{ path: ['a'], code }] });
      assert.deepEqual(summarizeError(stale), { name: 'ZodError', message: 'schema validation failed' }, code);
    }
    const parsed = z.object({ k: z.enum(['a']), f: z.string().email() }).safeParse({ k: 'zz', f: 'x' });
    assert.ok(!parsed.success);
    assert.equal(summarizeError(parsed.error).message, 'schema validation failed (<key>:invalid_value, <key>:invalid_format)');
  });

  it('R2-2: Zod に無い code を名乗る偽の ZodError は固定文言にする', () => {
    const fake = Object.assign(new Error('ignored'), { name: 'ZodError', issues: [{ path: ['marker'], code: 'zzIssue47Marker' }] });
    assert.deepEqual(summarizeError(fake), { name: 'ZodError', message: 'schema validation failed' });
    const real = Object.assign(new Error('ignored'), { name: 'ZodError', issues: [{ path: ['a'], code: 'custom' }] });
    assert.equal(summarizeError(real).message, 'schema validation failed (<key>:custom)');
  });
});
