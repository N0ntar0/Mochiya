/**
 * Zod 3.25 → 4.6 移行の互換性回帰テスト（独立レビュー R1-1 / R1-2 / R1-3）
 *
 * - R1-1: `safeIssuePath` は、辿れない候補（`map` など）が 1 つでもある位置以降を fail closed で `<key>` にする。
 * - R1-2: Zod 4 の `z.record` は自身の `__proto__` キーを黙って落とす。設定・上書き層では Zod 3 と同じく拒否する。
 * - R1-3: Zod 4 の `datetime({ offset: true })` が拒否する形（`+0900`・秒なし・範囲外オフセット）を、Zod 3 と同じく受理する。
 *
 * 実行: node --test tests/unit/zod4-migration-compat.test.ts
 */
import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, readdirSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { after, describe, it } from 'node:test';
import { fileURLToPath } from 'node:url';
import { z } from 'zod';
import { safeIssuePath } from '../../src/core/config/issue-path.ts';
import { loadModelsConfig, loadPolicyConfig, mergePolicies } from '../../src/core/config/loader.ts';
import type { PartialPolicyOverride } from '../../src/core/config/loader.ts';
import { isoDatetimeWithOffset } from '../../src/core/contracts/iso-datetime.ts';
import { ModelsConfigSchema, PolicyConfigSchema, PoolSnapshotSchema, SuitabilityPriorsSchema } from '../../src/core/contracts/schemas.ts';
import type { PoolSnapshot } from '../../src/core/contracts/schemas.ts';
import { ClaudeQuotaSource } from '../../src/adapters/claude/quota-source.ts';
import { AntigravityQuotaSource } from '../../src/adapters/antigravity/quota-source.ts';
import { parseCapabilitiesSnapshot } from '../../src/adapters/t3/capabilities-snapshot.ts';
import type { ProcessRunResult, ProcessRunner } from '../../src/core/contracts/ports.ts';

const repoRoot = resolve(dirname(fileURLToPath(import.meta.url)), '..', '..');
const tempRoot = mkdtempSync(join(tmpdir(), 'mochiya zod4 compat '));
after(() => rmSync(tempRoot, { recursive: true, force: true }));

/** 自身のプロパティとして `__proto__` を持つオブジェクト（JSON.parse と同じ結果）。 */
function withOwnProto(value: unknown, rest: Record<string, unknown> = {}): Record<string, unknown> {
  const obj: Record<string, unknown> = { ...rest };
  Object.defineProperty(obj, '__proto__', { value, enumerable: true, writable: true, configurable: true });
  return obj;
}

// ---------------------------------------------------------------------------
// R1-1: safeIssuePath
// ---------------------------------------------------------------------------

describe('R1-1: safeIssuePath は辿れない候補があれば、その位置以降を <key> にする（fail closed）', () => {
  const mixed = z.union([z.map(z.string(), z.number().min(1)), z.object({ modelId: z.string() })]);

  it('map を含む union: 固定名（modelId）と同名の Map のキーを出さない（実際の Zod エラー）', () => {
    const parsed = mixed.safeParse(new Map([['modelId', 0]]));
    assert.ok(!parsed.success);
    const paths = parsed.error.issues.flatMap((issue) => {
      const nested = issue.code === 'invalid_union' ? issue.errors.flat() : [issue];
      return nested.map((i) => i.path);
    });
    assert.ok(paths.some((p) => p[0] === 'modelId'), `Map の issue パスに modelId が含まれる前提: ${JSON.stringify(paths)}`);
    for (const path of paths) assert.equal(safeIssuePath(path, mixed), path.map(() => '<key>').join('.'));
    assert.equal(safeIssuePath(['modelId'], mixed), '<key>');
  });

  it('map の値の下（ネストした固定名・添字）も全て伏せる', () => {
    const schema = z.object({ cfg: mixed });
    assert.equal(safeIssuePath(['cfg', 'modelId'], schema), 'cfg.<key>');
    assert.equal(safeIssuePath(['cfg', 'modelId', 'x', 0], schema), 'cfg.<key>.<key>.<key>');
    // map に含まれない普通の object の固定名は、これまで通り出す
    assert.equal(safeIssuePath(['cfg'], schema), 'cfg');
  });

  it('map 単体・map と他の形の intersection・pipe の入力側が map でも伏せる', () => {
    assert.equal(safeIssuePath(['a'], z.map(z.string(), z.number())), '<key>');
    const root = z.object({ a: z.string() });
    assert.equal(safeIssuePath(['a'], z.intersection(root, z.map(z.string(), z.string()))), '<key>');
    assert.equal(safeIssuePath(['a'], z.map(z.string(), z.string()).pipe(root as never)), '<key>');
  });

  it('辿れない種別（custom / 不明）が候補に混ざっても固定名を出さない', () => {
    const custom = z.union([z.custom<object>(() => true), z.object({ modelId: z.string() })]);
    assert.equal(safeIssuePath(['modelId'], custom), '<key>');
    const orphan = { _zod: { def: { type: 'zzFutureType' } } };
    assert.equal(safeIssuePath(['modelId'], [orphan, z.object({ modelId: z.string() })]), '<key>');
    assert.equal(safeIssuePath(['modelId'], [{}, z.object({ modelId: z.string() })]), '<key>');
  });

  it('葉（string / number / literal など）や any / unknown は候補に混ざっても可視性を変えない', () => {
    const schema = z.union([z.string(), z.literal(1), z.unknown(), z.object({ modelId: z.string() })]);
    assert.equal(safeIssuePath(['modelId'], schema), 'modelId');
    const gate = z.unknown().pipe(z.object({ modelId: z.string() }));
    assert.equal(safeIssuePath(['modelId'], gate), 'modelId');
  });

  it('数値のキー（Map の 123456・record の数字に見えるキー）は添字ではないので出さない', () => {
    assert.equal(safeIssuePath([123456], mixed), '<key>');
    assert.equal(safeIssuePath([123456], z.map(z.number(), z.string())), '<key>');
    const real = z.map(z.number(), z.string().min(5)).safeParse(new Map([[123456, 'x']]));
    assert.ok(!real.success);
    assert.equal(safeIssuePath(real.error.issues[0]?.path ?? [], z.map(z.number(), z.string().min(5))), '<key>');

    // record の値の下では、数字に見えるキーも <key>（Zod が文字列で出しても数値で出しても）
    const rec = z.record(z.string(), z.object({ modelId: z.string() }));
    assert.equal(safeIssuePath(['123456', 'modelId'], rec), '<key>.modelId');
    assert.equal(safeIssuePath([123456, 'modelId'], rec), '<key>.<key>');
    const parsed = rec.safeParse({ '123456': { modelId: 1 } });
    assert.ok(!parsed.success);
    assert.equal(safeIssuePath(parsed.error.issues[0]?.path ?? [], rec), '<key>.modelId');
    // object / 未知キーの下の数値も添字として出さない
    assert.equal(safeIssuePath([7], z.object({ a: z.string() })), '<key>');
    assert.equal(safeIssuePath(['a', 7], z.object({ a: z.object({ b: z.string() }) })), 'a.<key>');
  });

  it('添字: 全ての候補が array / tuple（範囲内）/ set の添字と確認できたときだけ出す', () => {
    assert.equal(safeIssuePath(['items', 3, 'modelId'], z.object({ items: z.array(z.object({ modelId: z.string() })) })), 'items.3.modelId');
    assert.equal(safeIssuePath(['t', 1], z.object({ t: z.tuple([z.string(), z.string()]) })), 't.1');
    assert.equal(safeIssuePath(['t', 5], z.object({ t: z.tuple([z.string(), z.string()]) })), 't.<key>');
    assert.equal(safeIssuePath(['t', 5], z.object({ t: z.tuple([z.string()]).rest(z.string()) })), 't.5');
    assert.equal(safeIssuePath(['s', 0], z.object({ s: z.set(z.string()) })), 's.0');
    // array と object の union は、object 側が添字を確認できないので伏せる
    assert.equal(safeIssuePath([0], z.union([z.array(z.string()), z.object({ a: z.string() })])), '<key>');
    // 以降も全て伏せる
    assert.equal(safeIssuePath([0, 'a', 1], z.union([z.array(z.object({ a: z.array(z.string()) })), z.object({ a: z.string() })])), '<key>.<key>.<key>');
  });

  it('スキーマ無しの要約は、これまで通り数値の添字だけを出す', () => {
    assert.equal(safeIssuePath(['a', 3, 'b']), '<key>.3.<key>');
  });
});

// ---------------------------------------------------------------------------
// R1-2: 自身の `__proto__` キー
// ---------------------------------------------------------------------------

describe('R1-2: record は自身の __proto__ キーを拒否する（Zod 4 の黙った無視を塞ぐ）', () => {
  const WEIGHTS = { suitability: 0.2, quotaOpportunity: 0.2, consumptionEfficiency: 0.2, latencyScore: 0.2, contextContinuity: 0.2 };
  const basePolicy = loadPolicyConfig(join(repoRoot, 'config', 'policies.yaml'));

  it('前提: テストの入力は本当に自身の __proto__ を持つ（JSON.parse でも defineProperty でも）', () => {
    assert.ok(Object.hasOwn(JSON.parse('{"__proto__":"bad"}') as object, '__proto__'));
    assert.ok(Object.hasOwn(withOwnProto('bad'), '__proto__'));
  });

  it('mergePolicies の上書き層: routing.weightPresets の __proto__ を拒否する', () => {
    for (const value of ['bad', WEIGHTS]) {
      const override = { routing: { weightPresets: withOwnProto(value) } } as unknown as PartialPolicyOverride;
      assert.throws(() => mergePolicies(basePolicy, override), z.ZodError, JSON.stringify(value));
    }
    const parsed = JSON.parse('{"routing":{"weightPresets":{"__proto__":"bad"}}}') as PartialPolicyOverride;
    assert.throws(() => mergePolicies(basePolicy, parsed), z.ZodError);
    // 通常のキーは今まで通り上書きできる
    const merged = mergePolicies(basePolicy, { routing: { weightPresets: { custom: WEIGHTS } } } as unknown as PartialPolicyOverride);
    assert.deepEqual(merged.routing.weightPresets['custom'], WEIGHTS);
  });

  it('PolicyConfigSchema（ベース層）: routing.weightPresets の __proto__ を拒否する', () => {
    const raw = structuredClone(basePolicy) as unknown as { routing: { weightPresets: Record<string, unknown> } };
    assert.ok(PolicyConfigSchema.safeParse(raw).success);
    raw.routing.weightPresets = withOwnProto(WEIGHTS, raw.routing.weightPresets);
    const result = PolicyConfigSchema.safeParse(raw);
    assert.equal(result.success, false);
  });

  it('SuitabilityPriorsSchema: 自身の __proto__ を拒否し、通常のキーは通る', () => {
    assert.equal(SuitabilityPriorsSchema.safeParse(withOwnProto('bad')).success, false);
    assert.equal(SuitabilityPriorsSchema.safeParse(withOwnProto(50)).success, false);
    assert.equal(SuitabilityPriorsSchema.safeParse(JSON.parse('{"__proto__":"bad"}')).success, false);
    assert.equal(SuitabilityPriorsSchema.safeParse(withOwnProto(50, { feature: 70 })).success, false);
    assert.equal(SuitabilityPriorsSchema.safeParse({ feature: 70, bugfix: 60 }).success, true);
    // 継承された __proto__（通常のオブジェクト）は対象外
    assert.equal(SuitabilityPriorsSchema.safeParse(Object.create({ feature: 1 })).success, true);
  });

  it('issue パスは <key> になり、__proto__ のキー名自体を診断に出さない', () => {
    const result = SuitabilityPriorsSchema.safeParse(withOwnProto('bad'));
    assert.ok(!result.success);
    for (const issue of result.error.issues) assert.equal(safeIssuePath(issue.path, SuitabilityPriorsSchema), '<key>');
  });

  it('YAML 設定の読込経路: policies.yaml / models.example.yaml の record に __proto__ があれば拒否する', () => {
    const policiesText = readFileSync(join(repoRoot, 'config', 'policies.yaml'), 'utf8');
    const modelsText = readFileSync(join(repoRoot, 'config', 'models.example.yaml'), 'utf8');
    const write = (name: string, text: string): string => {
      const file = join(tempRoot, name);
      writeFileSync(file, text);
      return file;
    };

    assert.ok(loadPolicyConfig(write('ok-policies.yaml', policiesText)));
    assert.ok(loadModelsConfig(write('ok-models.yaml', modelsText)));

    const anchor = '  weightPresets:';
    assert.ok(policiesText.includes(anchor));
    for (const value of ['bad', `{ suitability: 0.2, quotaOpportunity: 0.2, consumptionEfficiency: 0.2, latencyScore: 0.2, contextContinuity: 0.2 }`]) {
      const poisoned = policiesText.replace(anchor, `${anchor}\n    __proto__: ${value}`);
      assert.throws(() => loadPolicyConfig(write('bad-policies.yaml', poisoned)), z.ZodError, value);
    }

    const priors = 'suitabilityPriors: { feature: 70, bugfix: 70, refactor: 65 }';
    assert.ok(modelsText.includes(priors));
    assert.throws(
      () => loadModelsConfig(write('bad-models-priors.yaml', modelsText.replace(priors, 'suitabilityPriors: { __proto__: 50, feature: 70 }'))),
      z.ZodError,
    );
    const loadAnchor = '  byImplementationLoad:';
    assert.ok(modelsText.includes(loadAnchor));
    assert.throws(
      () => loadModelsConfig(write('bad-models-load.yaml', modelsText.replace(loadAnchor, `${loadAnchor}\n    __proto__: { session: [1, 2, 3], weekly: [1, 2, 3] }`))),
      z.ZodError,
    );
  });

  it('ModelsConfigSchema.estimatePriors.byImplementationLoad の __proto__ を拒否する（Zod 3 のキー正規表現と同じ）', () => {
    const models = structuredClone(loadModelsConfig(join(repoRoot, 'config', 'models.example.yaml'))) as unknown as {
      estimatePriors: { byImplementationLoad: Record<string, unknown> };
    };
    const triple = { session: [1, 2, 3], weekly: [1, 2, 3] };
    models.estimatePriors.byImplementationLoad = withOwnProto(triple, models.estimatePriors.byImplementationLoad);
    assert.equal(ModelsConfigSchema.safeParse(models).success, false);
  });
});

// ---------------------------------------------------------------------------
// R1-3: ISO 日時の受理（Zod 3 互換）
// ---------------------------------------------------------------------------

/**
 * Zod 3.25.76 の `z.string().datetime({ offset: true })` を実際に呼んで得た受理（true）・拒否（false）。
 * 比較は使い捨ての scratch ディレクトリ（リポジトリ外）で `npm i zod@3.25.76` して行った。
 */
const ZOD3_MATRIX: ReadonlyArray<readonly [string, boolean, string]> = [
  ['2025-01-01T00:00:00Z', true, 'Z'],
  ['2025-01-01T00:00:00+09:00', true, '+HH:mm'],
  ['2025-01-01T00:00:00-09:30', true, '-HH:mm'],
  ['2025-01-01T00:00:00+0900', true, '+HHmm（コロン無し）'],
  ['2025-01-01T00:00:00.123+0900', true, '小数秒 + +HHmm'],
  ['2025-01-01T00:00:00+09', false, '+HH のみ'],
  ['2025-01-01T00:00:00.123Z', true, '小数秒（ミリ秒）'],
  ['2025-01-01T00:00:00.1234567Z', true, '小数秒（7 桁）'],
  ['2025-01-01T00:00Z', true, '秒なし Z'],
  ['2025-01-01T00:00+09:00', true, '秒なし +HH:mm'],
  ['2025-01-01T00:00:00+24:00', true, 'オフセット +24:00（範囲外だが Zod 3 は受理）'],
  ['2025-01-01T00:00:00+09:60', true, 'オフセット分 60（範囲外だが Zod 3 は受理）'],
  ['2025-01-01T00:00:00+2400', true, '+2400'],
  ['2025-01-01T00:00:00+9959', true, '+9959'],
  ['2025-01-01T00:00:00-00:00', true, '-00:00'],
  ['2025-01-01T00:00:00z', false, '小文字 z'],
  ['2025-01-01T00:00:00', false, 'オフセット無し'],
  ['2025-01-01T00:00:00.5', false, '小数秒のみ・オフセット無し'],
  ['2025-01-01 00:00:00Z', false, '空白区切り'],
  ['2025-01-01T00:00:00 +09:00', false, 'オフセット前の空白'],
  ['2025-01-01T24:00:00Z', false, '24 時'],
  ['2025-01-01T00:00:60Z', false, '60 秒'],
  ['2025-02-30T00:00:00Z', false, '存在しない日付'],
  ['2023-02-29T00:00:00Z', false, '平年の 2/29'],
  ['2024-02-29T00:00:00Z', true, 'うるう年の 2/29'],
  ['2025-01-01', false, '日付のみ'],
  ['2025-01-01T00:00:00+9:00', false, '+H:mm'],
  ['2025-01-01T00:00:00+0900Z', false, 'Z とオフセットの併記'],
  ['2025-01-01T00:00:00.Z', false, '小数点だけ'],
  ['2025-01-01T00:00:00Z\n', false, '末尾の改行'],
  ['+2025-01-01T00:00:00Z', false, '先頭の符号'],
];

describe('R1-3: isoDatetimeWithOffset は Zod 3.25.76 の datetime({ offset: true }) と同じ文字列を受理する', () => {
  const schema = isoDatetimeWithOffset();
  for (const [value, accepted, label] of ZOD3_MATRIX) {
    it(`${accepted ? '受理' : '拒否'}: ${label}（${JSON.stringify(value)}）`, () => {
      assert.equal(schema.safeParse(value).success, accepted);
    });
  }

  it('文字列以外は拒否する', () => {
    for (const value of [null, undefined, 0, new Date(), {}]) assert.equal(schema.safeParse(value).success, false);
  });
});

describe('R1-3: 日時を使う全ての箇所（契約・Claude / Antigravity アダプター・capabilities snapshot）が互換の形を受理する', () => {
  const COLONLESS = '2026-12-18T12:00:00+0900';
  const COLONLESS_UTC = '2026-12-18T03:00:00.000Z';
  const NOW = new Date('2026-12-18T00:00:00.000Z');

  function runnerOf(stdout: string): ProcessRunner {
    const reply: ProcessRunResult = { exitCode: 0, signal: null, stdout, stderr: '', timedOut: false, truncated: false, durationMs: 1 };
    return { run: async () => reply };
  }

  async function antigravity(resetTime: string): Promise<PoolSnapshot> {
    const stdout = JSON.stringify({
      status: 'SUCCESS',
      usage: { total_tokens: 0 },
      command: {
        name: 'usage',
        data: { description: 'synthetic', groups: [{ description: 'synthetic', name: 'Group Alpha', buckets: [{ id: 'a-weekly', window: 'weekly', remaining_fraction: 0.5 }, { id: 'a-5h', window: '5h', remaining_fraction: 0.5, reset_time: resetTime }] }] },
      },
    });
    const source = new AntigravityQuotaSource({ runner: runnerOf(stdout), groups: [{ groupName: 'Group Alpha', poolId: 'pool_alpha', billingAttested: true }], now: () => NOW, env: {} });
    const snapshots = await source.fetchSnapshots();
    assert.equal(snapshots.length, 1);
    return snapshots[0] as PoolSnapshot;
  }

  async function claude(resetsAt: string): Promise<PoolSnapshot> {
    const limits = [
      { kind: 'session', group: 'session', percent: 2, resets_at: resetsAt, scope: null },
      { kind: 'weekly_all', group: 'weekly', percent: 11, resets_at: '2026-12-19T22:00:00+00:00', scope: null },
    ];
    const event = {
      type: 'assistant',
      message: { model: '<synthetic>', usage: { input_tokens: 0, output_tokens: 0 } },
      usage_report: { session: { total_cost_usd: 0 }, rate_limits: { limits, extra_usage: { is_enabled: false } } },
    };
    const source = new ClaudeQuotaSource({ runner: runnerOf(`${JSON.stringify(event)}\n`), poolId: 'pool_claude', now: () => NOW, env: {} });
    const snapshots = await source.fetchSnapshots();
    assert.equal(snapshots.length, 1);
    return snapshots[0] as PoolSnapshot;
  }

  it('Antigravity の reset_time（+HHmm / 秒なし）を受理し、UTC へ正規化する', async () => {
    const snapshot = await antigravity(COLONLESS);
    assert.equal(snapshot.schemaStatus, 'ok', JSON.stringify(snapshot.errors));
    assert.equal(snapshot.windows.find((w) => w.windowId === 'five_hour')?.resetsAt, COLONLESS_UTC);
    const noSeconds = await antigravity('2026-12-18T12:00+09:00');
    assert.equal(noSeconds.schemaStatus, 'ok', JSON.stringify(noSeconds.errors));
    assert.equal(noSeconds.windows.find((w) => w.windowId === 'five_hour')?.resetsAt, COLONLESS_UTC);
    assert.equal((await antigravity('2026-12-18T12:00:00')).schemaStatus, 'invalid');
  });

  it('Claude の resets_at（+HHmm / 秒なし）を受理し、UTC へ正規化する', async () => {
    const snapshot = await claude(COLONLESS);
    assert.equal(snapshot.schemaStatus, 'ok', JSON.stringify(snapshot.errors));
    assert.equal(snapshot.windows.find((w) => w.windowId === 'session')?.resetsAt, COLONLESS_UTC);
    const noSeconds = await claude('2026-12-18T12:00+09:00');
    assert.equal(noSeconds.schemaStatus, 'ok', JSON.stringify(noSeconds.errors));
    assert.equal((await claude('2026-12-18T12:00:00')).schemaStatus, 'invalid');
  });

  it('契約スキーマ（PoolSnapshot.observedAt）は +HHmm を受理し、オフセット無しは拒否する', async () => {
    const base = await antigravity('2026-12-18T00:33:01Z');
    assert.equal(PoolSnapshotSchema.safeParse(base).success, true);
    assert.equal(PoolSnapshotSchema.safeParse({ ...base, observedAt: COLONLESS }).success, true);
    assert.equal(PoolSnapshotSchema.safeParse({ ...base, observedAt: '2026-12-18T12:00+0900' }).success, true);
    assert.equal(PoolSnapshotSchema.safeParse({ ...base, observedAt: '2026-12-18T12:00:00' }).success, false);
  });

  it('capabilities snapshot の capturedAt は +HHmm を受理する（形式エラーにしない）', () => {
    const reason = (capturedAt: string): string | undefined => {
      const parsed = parseCapabilitiesSnapshot({}, capturedAt, NOW);
      return parsed.ok ? undefined : parsed.reason;
    };
    assert.equal(reason('2026-12-17T09:00:00+0900'), 'capabilities-invalid');
    assert.equal(reason('2026-12-17T09:00+09:00'), 'capabilities-invalid');
    assert.equal(reason('2026-12-17T09:00:00'), 'captured-at-invalid');
  });

  it('src/ に Zod 4 の厳格な datetime() が残っていない（全て isoDatetimeWithOffset() を使う）', () => {
    const offenders: string[] = [];
    const walk = (dir: string): void => {
      for (const name of readdirSync(dir)) {
        const full = join(dir, name);
        if (statSync(full).isDirectory()) walk(full);
        else if (name.endsWith('.ts') && name !== 'iso-datetime.ts' && /\.datetime\(|z\.iso\.datetime\(/.test(readFileSync(full, 'utf8'))) offenders.push(full);
      }
    };
    walk(join(repoRoot, 'src'));
    assert.deepEqual(offenders, []);
  });
});

// ---------------------------------------------------------------------------
// 意図した互換性の変更: `.int()` は安全な整数（±(2^53 − 1)）だけを受理する
// ---------------------------------------------------------------------------

describe('Zod 4 の z.number().int() は安全な整数に限る（意図した変更。Zod 3 は 2^53 以上も受理した）', () => {
  it('2^53 − 1 までは受理し、2^53 以上・小数・Infinity は拒否する', () => {
    // 本リポジトリの整数項目（カウンタ・エポック・バージョン・分/秒・サンプル数・スロット番号・exit コード）は
    // いずれも 2^53 に届かない。2^53 以上の数値は JS の number では整数として正確に表せない。
    const schema = z.number().int().min(0);
    assert.equal(schema.safeParse(Number.MAX_SAFE_INTEGER).success, true);
    for (const value of [2 ** 53, 2 ** 60, 1e300, 1.5, Number.POSITIVE_INFINITY]) assert.equal(schema.safeParse(value).success, false, String(value));
  });
});
