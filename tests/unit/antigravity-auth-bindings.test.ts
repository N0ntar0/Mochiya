/**
 * AO-024 単体テスト: Antigravity の認証方式確認（`agy login --status`）とモデル ID による使用量プールの対応付け。
 *
 * - `parseAntigravityAuthType`: 出力全体に対する fail-closed の許可リスト（表駆動）。成功形式の 1 行だけがサブスク方式。
 * - `detectAntigravityAuthType`: 終了コード・タイムアウト・切り詰め・例外はすべて未確認。アカウント識別子を返さない。
 * - `resolvePoolId` / `ModelsConfigSchema`: `bindings[].match.modelIds` の解決規則と設定検証。`modelIds` なしの挙動は不変。
 * - `createLiveContext`: 実機形式の匿名 fixture で課金が subscription-verified になり、モデルごとのルートが正しいプールへ結び付く。
 *
 * 実 CLI・ネットワーク・契約使用量は使わない（モックの ProcessRunner / BinaryResolver・匿名 fixture のみ）。
 * 実行: node --test tests/unit/antigravity-auth-bindings.test.ts
 */
import assert from 'node:assert/strict';
import { dirname, join, resolve } from 'node:path';
import { describe, it } from 'node:test';
import { fileURLToPath } from 'node:url';
import { parse as parseYaml, stringify as stringifyYaml } from 'yaml';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { detectAntigravityAuthType, parseAntigravityAuthType } from '../../src/adapters/antigravity/auth-status.ts';
import { classifyAntigravityBilling } from '../../src/adapters/antigravity/quota-source.ts';
import { createLiveContext } from '../../src/cli/live-runtime.ts';
import type { LiveContext } from '../../src/cli/live-runtime.ts';
import { offlineCatalog } from '../../src/cli/index.ts';
import { loadModelsConfig, loadPolicyConfig } from '../../src/core/config/loader.ts';
import type { BinaryResolver, ProcessRunOptions, ProcessRunResult, ProcessRunner } from '../../src/core/contracts/ports.ts';
import { ModelsConfigSchema } from '../../src/core/contracts/schemas.ts';
import type { ModelsConfig, PolicyConfig } from '../../src/core/contracts/schemas.ts';
import { resolvePoolId } from '../../src/core/quota/pool-binding.ts';
import type { RouterRoute } from '../../src/core/router/router.ts';
import { createLaunchTokenIssuer } from '../../src/mcp/service.ts';

const repoRoot = resolve(dirname(fileURLToPath(import.meta.url)), '..', '..');
const policy: PolicyConfig = loadPolicyConfig(join(repoRoot, 'config', 'policies.yaml'));
const T0 = new Date('2026-12-19T00:00:00.000Z');

/** 実機の成功行に現れるアカウント識別子の代わりの匿名マーカー（出力のどこにも出てはならない）。 */
const ACCOUNT = 'synthetic.agy.account@example.invalid';
const SUCCESS_LINE = `Signed in as ${ACCOUNT} (Google OAuth).`;

// ---------------------------------------------------------------------------
// 認証方式の判定（表駆動）
// ---------------------------------------------------------------------------

describe('AO-024: parseAntigravityAuthType は出力全体の許可リストで、成功形式の 1 行だけをサブスク方式とみなす', () => {
  const accepted: Array<[string, string, string]> = [
    ['実機の成功形式（stdout 1 行・stderr 空）', SUCCESS_LINE, ''],
    ['末尾の改行', `${SUCCESS_LINE}\n`, ''],
    ['CRLF', `${SUCCESS_LINE}\r\n`, ''],
    ['前後の空白・空行', `\n  ${SUCCESS_LINE}  \r\n\r\n`, ''],
    ['stderr が空白・改行だけ', SUCCESS_LINE, ' \r\n'],
  ];
  for (const [label, stdout, stderr] of accepted) {
    it(`許可: ${label} → oauth-personal`, () => {
      assert.equal(parseAntigravityAuthType(stdout, stderr), 'oauth-personal');
    });
  }

  const rejected: Array<[string, string, string]> = [
    ['空出力', '', ''],
    ['空白のみ', ' \r\n\n', ''],
    ['否定（未ログイン）', 'Not signed in', ''],
    ['否定 + 成功形式の併記', `Not signed in\n${SUCCESS_LINE}`, ''],
    ['否定の付記', `Not signed in. ${SUCCESS_LINE}`, ''],
    ['API キー表記', `Signed in as ${ACCOUNT} (API key).`, ''],
    ['API キーでのログイン', 'Using Gemini API key from GEMINI_API_KEY', ''],
    ['API キー表記と OAuth の併記', `Signed in as ${ACCOUNT} (API key, Google OAuth).`, ''],
    ['別プロバイダーの括弧（Vertex AI）', `Signed in as ${ACCOUNT} (Vertex AI).`, ''],
    ['別プロバイダーの括弧が OAuth の前', `Signed in as ${ACCOUNT} (Vertex AI) (Google OAuth).`, ''],
    ['アカウントに括弧付きの付記', `Signed in as ${ACCOUNT} (Vertex AI)(Google OAuth).`, ''],
    ['OAuth の括弧が重複', `Signed in as ${ACCOUNT} (Google OAuth) (Google OAuth).`, ''],
    ['ピリオドなし', `Signed in as ${ACCOUNT} (Google OAuth)`, ''],
    ['接尾辞（付記）', `${SUCCESS_LINE} (revoked)`, ''],
    ['接尾辞（文）', `${SUCCESS_LINE} Token expired.`, ''],
    ['接頭辞', `Warning: ${SUCCESS_LINE}`, ''],
    ['アカウントが空', 'Signed in as  (Google OAuth).', ''],
    ['アカウントなし', 'Signed in as (Google OAuth).', ''],
    ['アカウントが空白を含む', 'Signed in as two words (Google OAuth).', ''],
    ['大文字小文字違い', `signed in as ${ACCOUNT} (Google OAuth).`, ''],
    ['括弧内の大文字小文字違い', `Signed in as ${ACCOUNT} (google oauth).`, ''],
    ['未知の認証方式', `Signed in as ${ACCOUNT} (Service Account).`, ''],
    ['成功行が 2 行', `${SUCCESS_LINE}\n${SUCCESS_LINE}`, ''],
    ['成功行 + 追加行', `${SUCCESS_LINE}\nPlan: example`, ''],
    ['追加行 + 成功行', `Update available\n${SUCCESS_LINE}`, ''],
    ['stdout が成功行・stderr に出力', SUCCESS_LINE, 'warning: something'],
    ['stderr に成功行（stdout 空）', '', SUCCESS_LINE],
    ['stdout と stderr の両方に成功行', SUCCESS_LINE, SUCCESS_LINE],
    ['制御文字（ANSI）の混入', `\u001b[32m${SUCCESS_LINE}\u001b[0m`, ''],
    ['アカウントに制御文字', `Signed in as ab\u0007cd (Google OAuth).`, ''],
    ['ヘルプ文', 'Usage: agy login [--status]', ''],
    // R1-3: アカウント部分はメールアドレスの形に限る（識別子ではない 1 語は拒否）
    ['アカウントが API_KEY（メールアドレスではない 1 語）', 'Signed in as API_KEY (Google OAuth).', ''],
    ['アカウントが vertex-ai（メールアドレスではない 1 語）', 'Signed in as vertex-ai (Google OAuth).', ''],
    ['アカウントが x[revoked]（メールアドレスではない 1 語）', 'Signed in as x[revoked] (Google OAuth).', ''],
    ['@ の後にドメインがない', 'Signed in as user@ (Google OAuth).', ''],
    ['ドメインにドットがない', 'Signed in as user@localhost (Google OAuth).', ''],
    ['ローカル部がない', 'Signed in as @example.invalid (Google OAuth).', ''],
    ['@ が複数', 'Signed in as a@b@example.invalid (Google OAuth).', ''],
    ['ドメインが非 ASCII', 'Signed in as user@exämple.invalid (Google OAuth).', ''],
  ];
  for (const [label, stdout, stderr] of rejected) {
    it(`拒否: ${label} → null（unknown）`, () => {
      assert.equal(parseAntigravityAuthType(stdout, stderr), null);
    });
  }

  it('戻り値にアカウント識別子を含めない（認証方式の固定値だけ）', () => {
    const value = parseAntigravityAuthType(SUCCESS_LINE, '');
    assert.equal(value, 'oauth-personal');
    assert.ok(!String(value).includes(ACCOUNT));
  });

  it('許可した認証方式は課金判定器が subscription-verified とみなす値と一致する（API キー環境があれば paid-api に倒れる）', () => {
    const base = { usageSucceeded: true, groupReported: true, billingAttested: true, observedAt: T0.toISOString() };
    const authType = parseAntigravityAuthType(SUCCESS_LINE, '');
    assert.equal(classifyAntigravityBilling({ ...base, authType, env: {} }).class, 'subscription-verified');
    assert.equal(classifyAntigravityBilling({ ...base, authType, env: { GEMINI_API_KEY: 'x' } }).class, 'paid-api');
    assert.equal(classifyAntigravityBilling({ ...base, authType: null, env: {} }).class, 'unknown');
  });
});

describe('AO-024 R1-2: subscription-verified には OAuth・グループ報告に加えて利用者本人の課金申告が必須', () => {
  const base = { usageSucceeded: true, groupReported: true, authType: 'oauth-personal', env: {}, observedAt: T0.toISOString() };

  it('申告なし（未指定・false）は OAuth + グループ報告でも unknown（固定の根拠コード billing-attestation-missing）', () => {
    for (const input of [base, { ...base, billingAttested: false }]) {
      const evidence = classifyAntigravityBilling(input);
      assert.equal(evidence.class, 'unknown');
      assert.deepEqual(evidence.evidence, ['billing-attestation-missing']);
    }
  });

  it('申告あり + OAuth + グループ報告 + API キー環境なしのときだけ subscription-verified', () => {
    const evidence = classifyAntigravityBilling({ ...base, billingAttested: true });
    assert.equal(evidence.class, 'subscription-verified');
    assert.ok(evidence.evidence.includes('billing-attested'));
  });

  it('申告があっても他の条件が欠ければ従来どおり（申告は課金区分を引き上げる唯一の根拠ではない）', () => {
    const attested = { ...base, billingAttested: true };
    assert.equal(classifyAntigravityBilling({ ...attested, authType: null }).class, 'unknown');
    assert.equal(classifyAntigravityBilling({ ...attested, authType: 'cloud-shell' }).class, 'unknown');
    assert.equal(classifyAntigravityBilling({ ...attested, usageSucceeded: false }).class, 'unknown');
    assert.equal(classifyAntigravityBilling({ ...attested, groupReported: false }).class, 'unknown');
    assert.equal(classifyAntigravityBilling({ ...attested, authType: 'gemini-api-key' }).class, 'paid-api');
    assert.equal(classifyAntigravityBilling({ ...attested, env: { GEMINI_API_KEY: 'x' } }).class, 'paid-api');
  });
});

describe('AO-024: detectAntigravityAuthType（0 トークン・注入された ProcessRunner）', () => {
  function runnerOf(reply: Partial<ProcessRunResult> | Error): { runner: ProcessRunner; calls: Array<{ command: string; args: readonly string[]; options: ProcessRunOptions | undefined }> } {
    const calls: Array<{ command: string; args: readonly string[]; options: ProcessRunOptions | undefined }> = [];
    const runner: ProcessRunner = {
      async run(command, args, options) {
        calls.push({ command, args, options });
        if (reply instanceof Error) throw reply;
        return { exitCode: 0, signal: null, stdout: '', stderr: '', timedOut: false, truncated: false, durationMs: 1, ...reply };
      },
    };
    return { runner, calls };
  }

  it('成功: `agy login --status` を実行し、認証方式だけを返す（環境変数・出力上限・タイムアウトを渡す）', async () => {
    const { runner, calls } = runnerOf({ stdout: `${SUCCESS_LINE}\n` });
    const env = { SOME_VAR: 'v' };
    assert.equal(await detectAntigravityAuthType(runner, '/opt/bin/agy', env), 'oauth-personal');
    assert.equal(calls.length, 1);
    assert.equal(calls[0]?.command, '/opt/bin/agy');
    assert.deepEqual(calls[0]?.args, ['login', '--status']);
    assert.deepEqual(calls[0]?.options?.env, env);
    assert.ok((calls[0]?.options?.timeoutMs ?? 0) > 0 && (calls[0]?.options?.maxOutputBytes ?? 0) > 0);
  });

  const failures: Array<[string, Partial<ProcessRunResult> | Error]> = [
    ['終了コード 1（未ログイン）で stdout が成功形式', { exitCode: 1, stdout: SUCCESS_LINE }],
    ['終了コード 2', { exitCode: 2, stdout: SUCCESS_LINE }],
    ['終了コードなし（シグナル終了）', { exitCode: null, signal: 'SIGKILL', stdout: SUCCESS_LINE }],
    ['タイムアウト', { timedOut: true, stdout: SUCCESS_LINE }],
    ['出力の切り詰め', { truncated: true, stdout: SUCCESS_LINE }],
    ['stderr に出力', { stdout: SUCCESS_LINE, stderr: 'warning' }],
    ['起動失敗（例外）', Object.assign(new Error(`spawn failed ${ACCOUNT}`), { code: 'ENOENT' })],
  ];
  for (const [label, reply] of failures) {
    it(`未確認（null）: ${label}`, async () => {
      assert.equal(await detectAntigravityAuthType(runnerOf(reply).runner, 'agy', undefined), null);
    });
  }

  it('env を渡さなければ options に env を含めない', async () => {
    const { runner, calls } = runnerOf({ stdout: SUCCESS_LINE });
    await detectAntigravityAuthType(runner, 'agy', undefined);
    assert.equal(calls[0]?.options !== undefined && 'env' in calls[0].options, false);
  });
});

// ---------------------------------------------------------------------------
// bindings[].match.modelIds
// ---------------------------------------------------------------------------

function modelsWith(bindings: ModelsConfig['bindings'], profileIds: string[] = []): ModelsConfig {
  return {
    pools: [
      { id: 'pool-gem', requiredWindowIds: ['five_hour', 'weekly'] },
      { id: 'pool-3p', requiredWindowIds: ['five_hour', 'weekly'] },
      { id: 'pool-other', requiredWindowIds: ['session', 'weekly_all'] },
    ],
    bindings,
    scopeAliases: [],
    routes: { defaults: { allowedInvocations: ['interactive'] } },
    profiles: profileIds.map((modelId) => ({ providerInstanceId: 'provider-g', modelId, tier: 3, capabilities: [], suitabilityPriors: {} })),
    estimatePriors: { byImplementationLoad: { '1': { session: [0.5, 1, 2], weekly: [0.1, 0.2, 0.5] } } },
    preferences: { prefer: [] },
  };
}

describe('AO-024: resolvePoolId（ルート → 使用量プール）', () => {
  const scoped = modelsWith([
    { match: { providerInstanceId: 'provider-g', quotaGroup: 'Group Alpha', modelIds: ['model-g1', 'model-g1b'] }, accountPoolId: 'pool-gem' },
    { match: { providerInstanceId: 'provider-g', quotaGroup: 'Group Beta', modelIds: ['model-g2'] }, accountPoolId: 'pool-3p' },
    { match: { providerInstanceId: 'provider-x' }, accountPoolId: 'pool-other' },
  ]);

  it('複数の quotaGroup があるとき、モデル ID を modelIds に含む binding のプールを使う', () => {
    assert.equal(resolvePoolId(scoped, 'provider-g', 'model-g1'), 'pool-gem');
    assert.equal(resolvePoolId(scoped, 'provider-g', 'model-g1b'), 'pool-gem');
    assert.equal(resolvePoolId(scoped, 'provider-g', 'model-g2'), 'pool-3p');
  });

  it('どの modelIds にも無いモデル・別プロバイダーの binding のモデルは結び付けない（null）', () => {
    assert.equal(resolvePoolId(scoped, 'provider-g', 'model-unlisted'), null);
    assert.equal(resolvePoolId(scoped, 'provider-g', 'model-x'), null);
    assert.equal(resolvePoolId(scoped, 'provider-none', 'model-g1'), null);
  });

  it('modelIds を持つ binding が 1 件だけでも、載っていないモデルは結び付けない（従来の「1 件なら全モデル」を広げない）', () => {
    const one = modelsWith([{ match: { providerInstanceId: 'provider-g', quotaGroup: 'Group Alpha', modelIds: ['model-g1'] }, accountPoolId: 'pool-gem' }]);
    assert.equal(resolvePoolId(one, 'provider-g', 'model-g1'), 'pool-gem');
    assert.equal(resolvePoolId(one, 'provider-g', 'model-g2'), null);
  });

  it('modelIds を持たない quotaGroup 付きの binding が混在しても、載っていないモデルをその binding へ暗黙に結び付けない', () => {
    const mixed = modelsWith([
      { match: { providerInstanceId: 'provider-g', quotaGroup: 'Group Alpha', modelIds: ['model-g1'] }, accountPoolId: 'pool-gem' },
      { match: { providerInstanceId: 'provider-g', quotaGroup: 'Group Beta' }, accountPoolId: 'pool-3p' },
    ]);
    assert.equal(resolvePoolId(mixed, 'provider-g', 'model-g1'), 'pool-gem');
    assert.equal(resolvePoolId(mixed, 'provider-g', 'model-g2'), null);
  });

  it('quotaGroup も modelIds も無い binding が 1 件だけあるときは、載っていないモデルの既定になる。2 件なら曖昧で null', () => {
    const base: ModelsConfig['bindings'][number] = { match: { providerInstanceId: 'provider-g', quotaGroup: 'Group Alpha', modelIds: ['model-g1'] }, accountPoolId: 'pool-gem' };
    const withDefault = modelsWith([base, { match: { providerInstanceId: 'provider-g' }, accountPoolId: 'pool-other' }]);
    assert.equal(resolvePoolId(withDefault, 'provider-g', 'model-g1'), 'pool-gem');
    assert.equal(resolvePoolId(withDefault, 'provider-g', 'model-g9'), 'pool-other');
    const twoDefaults = modelsWith([base, { match: { providerInstanceId: 'provider-g' }, accountPoolId: 'pool-other' }, { match: { providerInstanceId: 'provider-g' }, accountPoolId: 'pool-3p' }]);
    assert.equal(resolvePoolId(twoDefaults, 'provider-g', 'model-g9'), null);
  });

  it('スキーマを経由しない設定で同じモデル ID が複数の binding に載っていても、先頭を採らず曖昧として null（fail-closed）', () => {
    const duplicated = modelsWith([
      { match: { providerInstanceId: 'provider-g', quotaGroup: 'Group Alpha', modelIds: ['model-g1'] }, accountPoolId: 'pool-gem' },
      { match: { providerInstanceId: 'provider-g', quotaGroup: 'Group Beta', modelIds: ['model-g1'] }, accountPoolId: 'pool-3p' },
    ]);
    assert.equal(resolvePoolId(duplicated, 'provider-g', 'model-g1'), null);
  });

  it('modelIds のない従来の設定の挙動は不変: binding 1 件ならどのモデルでもそのプール、2 件以上は曖昧で null', () => {
    const single = modelsWith([{ match: { providerInstanceId: 'provider-g' }, accountPoolId: 'pool-gem' }]);
    assert.equal(resolvePoolId(single, 'provider-g', 'any-model'), 'pool-gem');
    const singleGroup = modelsWith([{ match: { providerInstanceId: 'provider-g', quotaGroup: 'Group Alpha' }, accountPoolId: 'pool-gem' }]);
    assert.equal(resolvePoolId(singleGroup, 'provider-g', 'any-model'), 'pool-gem');
    const twoGroups = modelsWith([
      { match: { providerInstanceId: 'provider-g', quotaGroup: 'Group Alpha' }, accountPoolId: 'pool-gem' },
      { match: { providerInstanceId: 'provider-g', quotaGroup: 'Group Beta' }, accountPoolId: 'pool-3p' },
    ]);
    assert.equal(resolvePoolId(twoGroups, 'provider-g', 'model-g1'), null);
    const twoPlain = modelsWith([
      { match: { providerInstanceId: 'provider-g' }, accountPoolId: 'pool-gem' },
      { match: { providerInstanceId: 'provider-g', quotaGroup: 'Group Beta' }, accountPoolId: 'pool-3p' },
    ]);
    assert.equal(resolvePoolId(twoPlain, 'provider-g', 'model-g1'), null);
  });
});

describe('AO-024: ModelsConfigSchema の bindings[].match.modelIds 検証', () => {
  const binding = (quotaGroup: string, accountPoolId: string, modelIds?: unknown, providerInstanceId = 'provider-g'): unknown => ({
    match: { providerInstanceId, quotaGroup, ...(modelIds === undefined ? {} : { modelIds }) },
    accountPoolId,
  });
  const parse = (bindings: unknown[]) => ModelsConfigSchema.safeParse({ ...modelsWith([]), bindings });

  it('modelIds は任意。非空文字列の非空配列なら受け付ける', () => {
    assert.equal(parse([binding('Group Alpha', 'pool-gem', ['model-g1']), binding('Group Beta', 'pool-3p')]).success, true);
    assert.equal(parse([binding('Group Alpha', 'pool-gem', ['model-g1']), binding('Group Beta', 'pool-3p', ['model-g2'])]).success, true);
  });

  it('空配列・空文字列・文字列以外・重複キー外のフィールドは拒否する', () => {
    assert.equal(parse([binding('Group Alpha', 'pool-gem', [])]).success, false);
    assert.equal(parse([binding('Group Alpha', 'pool-gem', [''])]).success, false);
    assert.equal(parse([binding('Group Alpha', 'pool-gem', [1])]).success, false);
    assert.equal(parse([binding('Group Alpha', 'pool-gem', 'model-g1')]).success, false);
    assert.equal(parse([{ match: { providerInstanceId: 'provider-g', unknownKey: 1 }, accountPoolId: 'pool-gem' }]).success, false);
  });

  it('同じプロバイダーのモデル ID が複数の binding に載っていれば設定エラー（プールが一意に決まらない）', () => {
    const dup = parse([binding('Group Alpha', 'pool-gem', ['model-g1', 'model-g2']), binding('Group Beta', 'pool-3p', ['model-g2'])]);
    assert.equal(dup.success, false);
    if (!dup.success) {
      assert.ok(dup.error.issues.some((i) => i.path.join('.') === 'bindings.1.match.modelIds'), JSON.stringify(dup.error.issues));
    }
  });

  it('別プロバイダーなら同じモデル ID でも許す。同じ binding 内の重複は 1 件として扱う', () => {
    assert.equal(parse([binding('Group Alpha', 'pool-gem', ['model-g1'], 'provider-g'), binding('Group Alpha', 'pool-other', ['model-g1'], 'provider-h')]).success, true);
    assert.equal(parse([binding('Group Alpha', 'pool-gem', ['model-g1', 'model-g1'])]).success, true);
  });
});

describe('AO-024 R1-1: 同じプロバイダーで quotaGroup と accountPoolId は 1 対 1（プール共有は設定エラー）', () => {
  const binding = (quotaGroup: string, accountPoolId: string, modelIds: string[], providerInstanceId = 'provider-g'): ModelsConfig['bindings'][number] => ({
    match: { providerInstanceId, quotaGroup, modelIds },
    accountPoolId,
  });
  const parse = (bindings: ModelsConfig['bindings']) => ModelsConfigSchema.safeParse(modelsWith(bindings));

  it('異なる quotaGroup が同じ accountPoolId を共有すると、パスと固定メッセージ付きで拒否する', () => {
    const shared = parse([binding('Group-A', 'pool-gem', ['model-a']), binding('Group-B', 'pool-gem', ['model-b'])]);
    assert.equal(shared.success, false);
    if (!shared.success) {
      const issue = shared.error.issues.find((i) => i.path.join('.') === 'bindings.1.accountPoolId');
      assert.ok(issue, JSON.stringify(shared.error.issues));
      assert.match(issue.message, /is shared by different quotaGroups/);
    }
  });

  it('同じ quotaGroup が別々の accountPoolId へ結び付く設定も拒否する（取得対象とモデルの結び付き先がずれる）', () => {
    const split = parse([binding('Group-A', 'pool-gem', ['model-a']), binding('Group-A', 'pool-3p', ['model-b'])]);
    assert.equal(split.success, false);
    if (!split.success) assert.ok(split.error.issues.some((i) => i.path.join('.') === 'bindings.1.accountPoolId' && /more than one accountPoolId/.test(i.message)));
  });

  it('R2-1: 同じプロバイダー・同じプールで quotaGroup のある binding と無い binding（モデル明示・既定のどちらも）の混在を拒否する', () => {
    const grouped = { match: { providerInstanceId: 'provider-g', quotaGroup: 'Group-A', modelIds: ['model-a'] }, accountPoolId: 'pool-gem', billingAttestation: 'subscription-no-overflow' as const };
    for (const ungrouped of [
      { match: { providerInstanceId: 'provider-g', modelIds: ['model-b'] }, accountPoolId: 'pool-gem' },
      { match: { providerInstanceId: 'provider-g' }, accountPoolId: 'pool-gem' },
    ]) {
      for (const bindings of [[grouped, ungrouped], [ungrouped, grouped]]) {
        const result = parse(bindings as ModelsConfig['bindings']);
        assert.equal(result.success, false, JSON.stringify(bindings));
        if (!result.success) assert.ok(result.error.issues.some((i) => i.path.join('.') === 'bindings.1.accountPoolId' && /mixes bindings with and without match\.quotaGroup/.test(i.message)), JSON.stringify(result.error.issues));
      }
    }
    // 別プールなら、グループのある binding と無い binding が同じプロバイダーにあってもよい
    assert.equal(parse([grouped, { match: { providerInstanceId: 'provider-g', modelIds: ['model-b'] }, accountPoolId: 'pool-3p' }] as ModelsConfig['bindings']).success, true);
  });

  it('グループごとに別プール・同じグループの重複記述（同じ組）・別プロバイダーの同名プールは受け付ける', () => {
    assert.equal(parse([binding('Group-A', 'pool-gem', ['model-a']), binding('Group-B', 'pool-3p', ['model-b'])]).success, true);
    assert.equal(parse([binding('Group-A', 'pool-gem', ['model-a']), binding('Group-A', 'pool-gem', ['model-a2'])]).success, true);
    assert.equal(parse([binding('Group-A', 'pool-gem', ['model-a']), binding('Group-B', 'pool-gem', ['model-b'], 'provider-h')]).success, true);
  });

  it('シナリオ: 設定を拒否するため、Group-A だけが使用量を報告する状況で model-b が Group-A のプールで選択される経路には到達しない', async () => {
    const shared = modelsWith([binding('Group Alpha', 'pool-gem', [GEMINI_MODEL]), binding('Group Beta', 'pool-gem', [THIRD_PARTY_MODEL])], [GEMINI_MODEL, THIRD_PARTY_MODEL]);
    // スキーマ（設定読込・check:config・doctor が通る関門）が拒否する
    assert.equal(ModelsConfigSchema.safeParse(shared).success, false);
    const dir = mkdtempSync(join(tmpdir(), 'agy-r11-'));
    try {
      const modelsPath = join(dir, 'models.yaml');
      writeFileSync(modelsPath, stringifyYaml(shared));
      assert.throws(() => loadModelsConfig(modelsPath));
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe('AO-024 R1-2: bindings[].billingAttestation の検証', () => {
  const attested = (quotaGroup: string | undefined, value: unknown): unknown => ({
    match: { providerInstanceId: 'provider-g', ...(quotaGroup === undefined ? {} : { quotaGroup }) },
    accountPoolId: 'pool-gem',
    billingAttestation: value,
  });
  const parse = (bindings: unknown[]) => ModelsConfigSchema.safeParse({ ...modelsWith([]), bindings });

  it('subscription-no-overflow だけを受け付ける（任意。省略が既定）', () => {
    assert.equal(parse([attested('Group Alpha', 'subscription-no-overflow')]).success, true);
    assert.equal(parse([attested('Group Alpha', undefined)]).success, true);
    for (const bad of ['', true, 'yes', 'Subscription-No-Overflow', 'paid']) assert.equal(parse([attested('Group Alpha', bad)]).success, false, String(bad));
  });

  it('quotaGroup を持たない binding（Antigravity ではない）への申告は設定エラー', () => {
    const res = parse([attested(undefined, 'subscription-no-overflow')]);
    assert.equal(res.success, false);
    if (!res.success) assert.ok(res.error.issues.some((i) => i.path.join('.') === 'bindings.0.billingAttestation'));
  });
});

describe('AO-024: config/models.example.yaml は modelIds で Antigravity のモデルをグループへ結び付ける匿名テンプレート', () => {
  const example = ModelsConfigSchema.parse(parseYaml(readFileSync(join(repoRoot, 'config', 'models.example.yaml'), 'utf8')));

  it('Antigravity の 2 グループの binding はどちらも modelIds を持ち、プロファイルのモデルがそれぞれ別プールへ結び付く', () => {
    const agy = example.bindings.filter((b) => b.match.providerInstanceId === 'antigravity');
    assert.equal(agy.length, 2);
    assert.ok(agy.every((b) => b.match.quotaGroup !== undefined && (b.match.modelIds?.length ?? 0) > 0));
    const profiles = example.profiles.filter((p) => p.providerInstanceId === 'antigravity');
    assert.ok(profiles.length >= 2);
    const pools = profiles.map((p) => resolvePoolId(example, 'antigravity', p.modelId));
    assert.ok(pools.every((p) => p !== null), JSON.stringify(pools));
    assert.equal(new Set(pools).size, 2);
  });

  it('課金申告（billingAttestation）は公開テンプレートでは有効にしない（コメントアウト。エージェントが代わりに申告しない）', () => {
    assert.ok(example.bindings.every((b) => b.billingAttestation === undefined));
    const raw = readFileSync(join(repoRoot, 'config', 'models.example.yaml'), 'utf8');
    assert.ok(/^\s*# billingAttestation: subscription-no-overflow/m.test(raw), 'コメントアウトした例を載せる');
    assert.ok(!/^\s*billingAttestation:/m.test(raw));
  });

  it('モデル ID・契約名はすべて置換用のプレースホルダー（山括弧）', () => {
    for (const b of example.bindings) for (const id of b.match.modelIds ?? []) assert.match(id, /^<[^<>]+>$/);
  });
});

// ---------------------------------------------------------------------------
// ライブ構成（createLiveContext）
// ---------------------------------------------------------------------------

const PROVIDER = 'provider-g';
const GEMINI_MODEL = 'model-g1';
const THIRD_PARTY_MODEL = 'model-g2';
const UNLISTED_MODEL = 'model-g3';

const LIVE_MODELS: ModelsConfig = {
  ...modelsWith(
    [
      { match: { providerInstanceId: PROVIDER, quotaGroup: 'Group Alpha', modelIds: [GEMINI_MODEL] }, accountPoolId: 'pool-gem', billingAttestation: 'subscription-no-overflow' },
      { match: { providerInstanceId: PROVIDER, quotaGroup: 'Group Beta', modelIds: [THIRD_PARTY_MODEL] }, accountPoolId: 'pool-3p', billingAttestation: 'subscription-no-overflow' },
    ],
    [GEMINI_MODEL, THIRD_PARTY_MODEL, UNLISTED_MODEL],
  ),
};

function agyUsage(): string {
  const buckets = (fraction: number) => [
    { id: 'weekly-bucket', window: 'weekly', remaining_fraction: fraction, reset_time: '2026-12-24T19:33:01Z' },
    { id: 'five-hour-bucket', window: '5h', remaining_fraction: fraction, reset_time: '2026-12-19T03:00:00Z' },
  ];
  return JSON.stringify({
    status: 'SUCCESS',
    command: {
      name: 'usage',
      data: {
        groups: [
          { name: 'Group Alpha', description: 'synthetic', buckets: buckets(0.9) },
          { name: 'Group Beta', description: 'synthetic', buckets: buckets(0.8) },
        ],
      },
    },
  });
}

interface AgyBehavior {
  login?: Partial<ProcessRunResult>;
  usageFails?: boolean;
}

function makeLive(b: AgyBehavior = {}, opts: { authTypes?: Record<string, string>; env?: Record<string, string | undefined>; models?: ModelsConfig } = {}) {
  let t = T0.getTime();
  const calls: Array<{ command: string; args: readonly string[] }> = [];
  const runner: ProcessRunner = {
    async run(command, args) {
      calls.push({ command, args });
      const base = { exitCode: 0, signal: null, stdout: '', stderr: '', timedOut: false, truncated: false, durationMs: 1 };
      if (command.endsWith('/agy') && args[0] === 'login') return { ...base, ...(b.login ?? { stdout: `${SUCCESS_LINE}\n` }) };
      if (command.endsWith('/agy') && args[0] === 'usage') return b.usageFails === true ? { ...base, exitCode: 1 } : { ...base, stdout: agyUsage() };
      return { ...base, exitCode: 1, stderr: `unsupported ${ACCOUNT}` };
    },
  };
  const resolver: BinaryResolver = { resolve: (name) => (name === 'agy' ? '/opt/bin/agy' : null) };
  const pair = createLaunchTokenIssuer();
  const ctx: LiveContext = createLiveContext({
    repoRoot,
    policy,
    models: opts.models ?? LIVE_MODELS,
    offlineCatalog,
    runner,
    resolver,
    env: opts.env ?? {},
    now: () => new Date(t),
    providerKinds: { [PROVIDER]: 'antigravity' },
    driverKinds: { antigravity: 'antigravity' },
    ...(opts.authTypes === undefined ? {} : { authTypes: opts.authTypes }),
    launchTokenVerifier: pair.verifier,
  });
  const submit = (): void => {
    const raw = {
      providers: [
        {
          providerInstanceId: PROVIDER,
          driverKind: 'antigravity',
          displayName: 'G',
          models: [GEMINI_MODEL, THIRD_PARTY_MODEL, UNLISTED_MODEL].map((id) => ({ id, options: [{ id: 'effort', values: ['low', 'medium', 'high'] }] })),
          runtimeModes: ['full-access'],
          canRunChildTask: true,
          canRunCrossProviderChildTask: true,
          constraints: [],
        },
      ],
    };
    const res = ctx.catalogSubmission.submit({ capabilities: raw, capturedAt: new Date(t).toISOString() }) as { ok: boolean };
    assert.equal(res.ok, true, JSON.stringify(res));
  };
  return { ctx, calls, submit, advance: (s: number) => void (t += s * 1000) };
}

const routeOf = (routes: RouterRoute[], modelId: string): RouterRoute => {
  const r = routes.find((x) => x.modelId === modelId && x.reasoningEffort === 'low');
  assert.ok(r, `route for ${modelId}`);
  return r;
};

describe('AO-024: createLiveContext — agy login --status と modelIds による Antigravity の自動委譲経路', () => {
  it('実機形式の fixture: 課金が subscription-verified になり、modelIds に載るモデルのルートが正しいプールへ結び付く（載っていないモデルは pool-unbound）', async () => {
    const { ctx, calls, submit } = makeLive();
    submit();
    const catalog = await ctx.catalogProvider.getCatalog();

    const gem = routeOf(catalog.routes, GEMINI_MODEL);
    const third = routeOf(catalog.routes, THIRD_PARTY_MODEL);
    const unlisted = routeOf(catalog.routes, UNLISTED_MODEL);
    assert.equal(gem.usagePool.accountPoolId, 'pool-gem');
    assert.equal(third.usagePool.accountPoolId, 'pool-3p');
    assert.equal(unlisted.usagePool.accountPoolId, null);
    assert.equal(gem.billing.class, 'subscription-verified');
    assert.equal(third.billing.class, 'subscription-verified');
    assert.equal(unlisted.billing.class, 'unknown');
    assert.ok(gem.availability.authenticated && third.availability.authenticated);

    assert.deepEqual(
      calls.map((c) => [c.command, ...c.args].join(' ')).sort(),
      ['/opt/bin/agy login --status', '/opt/bin/agy usage --json'],
    );
    // 起動直前の使用量再取得はルートのプールを担うソースだけ（pool-unbound のモデルには無い）
    const gemSources = ctx.launchQuotaSources({ providerInstanceId: PROVIDER, modelId: GEMINI_MODEL, reasoningEffort: 'low' }) as unknown as Array<{ poolIds: readonly string[] }>;
    assert.ok(gemSources.length > 0 && gemSources.every((s) => s.poolIds.includes('pool-gem')));
    assert.deepEqual(ctx.launchQuotaSources({ providerInstanceId: PROVIDER, modelId: UNLISTED_MODEL, reasoningEffort: 'low' }), []);
  });

  it('R1-2: 申告（billingAttestation）が無い binding のプールは OAuth + 使用量報告でも unknown で、ルートは作られない（自動委譲しない）', async () => {
    const unattested: ModelsConfig = { ...LIVE_MODELS, bindings: LIVE_MODELS.bindings.map(({ billingAttestation: _omitted, ...rest }) => rest) };
    const { ctx, submit } = makeLive({}, { models: unattested });
    submit();
    assert.deepEqual((await ctx.catalogProvider.getCatalog()).routes, []);
    const diagnostics = await ctx.diagnose();
    const entry = diagnostics.billingEvidence.find((e) => e.routeId === PROVIDER);
    assert.equal(entry?.billing.class, 'unknown');
    assert.ok(entry?.billing.evidence.includes('billing-attestation-missing'), JSON.stringify(entry));
    assert.ok(!JSON.stringify(diagnostics).includes(ACCOUNT));
  });

  it('R1-2: 申告が一部のグループだけなら、そのプロバイダーは保守的に自動委譲しない（プロバイダー単位の課金判定）', async () => {
    const partial: ModelsConfig = {
      ...LIVE_MODELS,
      bindings: LIVE_MODELS.bindings.map(({ billingAttestation, ...rest }, i) => (i === 0 ? { ...rest, ...(billingAttestation === undefined ? {} : { billingAttestation }) } : rest)),
    };
    const { ctx, submit } = makeLive({}, { models: partial });
    submit();
    assert.deepEqual((await ctx.catalogProvider.getCatalog()).routes, []);
  });

  const failingLogins: Array<[string, Partial<ProcessRunResult>]> = [
    ['未ログイン（終了コード 1）', { exitCode: 1, stdout: 'Not signed in' }],
    ['否定', { stdout: 'Not signed in' }],
    ['API キー表記', { stdout: `Signed in as ${ACCOUNT} (API key).` }],
    ['付記', { stdout: `${SUCCESS_LINE} (revoked)` }],
    ['複数行', { stdout: `${SUCCESS_LINE}\nextra` }],
    ['stderr に出力', { stdout: SUCCESS_LINE, stderr: 'warn' }],
    ['空出力', { stdout: '' }],
  ];
  for (const [label, login] of failingLogins) {
    it(`認証方式を確認できなければ subscription-verified にならず、ルートは作られない（自動委譲しない）: ${label}`, async () => {
      const { ctx, submit } = makeLive({ login });
      submit();
      const catalog = await ctx.catalogProvider.getCatalog();
      assert.deepEqual(catalog.routes, []);
    });
  }

  it('API キー環境（GEMINI_API_KEY）があれば、OAuth 表記でも paid-api に倒れてルートは作られない', async () => {
    const { ctx, submit } = makeLive({}, { env: { GEMINI_API_KEY: 'synthetic' } });
    submit();
    assert.deepEqual((await ctx.catalogProvider.getCatalog()).routes, []);
  });

  it('使用量の取得に失敗したときは、認証方式が OAuth でも subscription-verified にならない', async () => {
    const { ctx, submit } = makeLive({ usageFails: true });
    submit();
    assert.deepEqual((await ctx.catalogProvider.getCatalog()).routes, []);
  });

  it('authTypes の明示指定があるインスタンスは login --status を実行せず、その値を使う', async () => {
    const { ctx, calls, submit } = makeLive({ login: { exitCode: 1, stdout: 'Not signed in' } }, { authTypes: { [PROVIDER]: 'oauth-personal' } });
    submit();
    const catalog = await ctx.catalogProvider.getCatalog();
    assert.equal(routeOf(catalog.routes, GEMINI_MODEL).billing.class, 'subscription-verified');
    assert.ok(calls.every((c) => c.args[0] !== 'login'));
  });

  it('他のプローブと同じく最小再取得間隔内ではキャッシュを使い、login --status を再実行しない。間隔後は再確認する', async () => {
    const { ctx, calls, submit, advance } = makeLive();
    submit();
    await ctx.catalogProvider.getCatalog();
    advance(policy.quota.minRefetchIntervalSeconds - 1);
    await ctx.catalogProvider.getCatalog();
    assert.equal(calls.filter((c) => c.args[0] === 'login').length, 1);
    advance(2);
    await ctx.catalogProvider.getCatalog();
    assert.equal(calls.filter((c) => c.args[0] === 'login').length, 2);
  });

  it('アカウント識別子は診断（doctor 用の入力）にも現れない', async () => {
    const { ctx, submit } = makeLive();
    submit();
    const diagnostics = await ctx.diagnose();
    assert.ok(!JSON.stringify(diagnostics).includes(ACCOUNT));
    assert.deepEqual(
      diagnostics.billingEvidence.map((e) => [e.routeId, e.billing.class]),
      [[PROVIDER, 'subscription-verified']],
    );
  });

  it('modelIds のない従来の設定（quotaGroup が 2 つ）は変わらず pool-unbound のまま（課金は確認できても自動委譲しない）', async () => {
    const legacy: ModelsConfig = {
      ...LIVE_MODELS,
      bindings: LIVE_MODELS.bindings.map((b) => ({ ...b, match: { providerInstanceId: b.match.providerInstanceId, ...(b.match.quotaGroup === undefined ? {} : { quotaGroup: b.match.quotaGroup }) } })),
    };
    const pair = createLaunchTokenIssuer();
    const runner: ProcessRunner = {
      async run(command, args) {
        const base = { exitCode: 0, signal: null, stdout: '', stderr: '', timedOut: false, truncated: false, durationMs: 1 };
        return args[0] === 'login' ? { ...base, stdout: SUCCESS_LINE } : { ...base, stdout: agyUsage() };
      },
    };
    const ctx = createLiveContext({
      repoRoot,
      policy,
      models: legacy,
      offlineCatalog,
      runner,
      resolver: { resolve: (name) => (name === 'agy' ? '/opt/bin/agy' : null) },
      env: {},
      now: () => T0,
      providerKinds: { [PROVIDER]: 'antigravity' },
      driverKinds: { antigravity: 'antigravity' },
      launchTokenVerifier: pair.verifier,
    });
    const raw = {
      providers: [
        { providerInstanceId: PROVIDER, driverKind: 'antigravity', displayName: 'G', models: [{ id: GEMINI_MODEL, options: [{ id: 'effort', values: ['low'] }] }], canRunChildTask: true, canRunCrossProviderChildTask: true, constraints: [] },
      ],
    };
    assert.equal((ctx.catalogSubmission.submit({ capabilities: raw, capturedAt: T0.toISOString() }) as { ok: boolean }).ok, true);
    const catalog = await ctx.catalogProvider.getCatalog();
    const route = routeOf(catalog.routes, GEMINI_MODEL);
    assert.equal(route.usagePool.accountPoolId, null);
    assert.equal(route.billing.class, 'unknown');
  });
});
