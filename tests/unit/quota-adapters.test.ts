/**
 * AO-008 Wave 1A: 0 トークン `QuotaSource` アダプター（Antigravity / Codex / Claude）の単体テスト
 *
 * すべてモックの `ProcessRunner` と合成 fixture で検証する（実 CLI・実認証・実トークン・実パスは使わない）。
 * 観点: 正規化の正確さ、失敗時の invalid 縮退（既存窓を消さない契約）、範囲外値の拒否（クランプ・補間なし）、
 * 課金判定の安全側分類、stderr・例外メッセージの秘密値が `errors` に残らないこと。
 *
 * 実行: node --test tests/unit/quota-adapters.test.ts
 */
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { describe, it } from 'node:test';
import type { ProcessRunOptions, ProcessRunResult, ProcessRunner } from '../../src/core/contracts/ports.ts';
import { BillingEvidenceSchema, PoolSnapshotSchema } from '../../src/core/contracts/schemas.ts';
import type { PoolSnapshot } from '../../src/core/contracts/schemas.ts';
import { redactText } from '../../src/core/redaction/redact.ts';
import * as adapters from '../../src/adapters/index.ts';
import { AntigravityQuotaSource, classifyAntigravityBilling } from '../../src/adapters/antigravity/quota-source.ts';
import { CodexQuotaSource, classifyCodexBilling, createRateLimitsResponseDetector, hashWindowIdentity } from '../../src/adapters/codex/quota-source.ts';
import {
  ClaudeQuotaSource,
  classifyClaudeBilling,
  parseClaudeRateLimitEvent,
} from '../../src/adapters/claude/quota-source.ts';

// ---------------------------------------------------------------------------
// 共通ヘルパー
// ---------------------------------------------------------------------------

const NOW = new Date('2026-12-18T00:00:00.000Z');
const OBSERVED_AT = NOW.toISOString();
const now = (): Date => NOW;

/** 合成の秘密値（実在しない）。errors / スナップショットへ残留しないことを検証する。 */
const FAKE_BEARER = 'FAKEbearer0123456789abcdefSYNTHETIC';
const FAKE_PATH = '/home/synthetic-user/.synthetic-cli/credentials.json';
const FAKE_EMAIL = 'synthetic.user@example.invalid';
const LEAKY_STDERR = `Authorization: Bearer ${FAKE_BEARER}\nfailed to read ${FAKE_PATH} for ${FAKE_EMAIL}\n`;

interface Call {
  command: string;
  args: readonly string[];
  options: ProcessRunOptions | undefined;
}

type Reply = Partial<ProcessRunResult> | Error;

function result(overrides: Partial<ProcessRunResult>): ProcessRunResult {
  return { exitCode: 0, signal: null, stdout: '', stderr: '', timedOut: false, truncated: false, durationMs: 1, ...overrides };
}

/** 呼び出し順に応答を返すモック。応答が尽きたら例外にして、想定外の追加呼び出しを検出する。 */
function scriptedRunner(...replies: Reply[]): { runner: ProcessRunner; calls: Call[] } {
  const calls: Call[] = [];
  const runner: ProcessRunner = {
    async run(command, args, options) {
      calls.push({ command, args, options });
      const reply = replies[calls.length - 1];
      if (reply === undefined) throw new Error('unexpected extra process call');
      if (reply instanceof Error) throw reply;
      return result(reply);
    },
  };
  return { runner, calls };
}

function stdoutOf(value: unknown): Reply {
  return { stdout: JSON.stringify(value) };
}

/** 全アダプター共通の invalid 契約: windows 空・partial・スキーマ適合・errors は伏せ字化済み。 */
function assertInvalid(snapshot: PoolSnapshot): void {
  assert.equal(snapshot.schemaStatus, 'invalid');
  assert.deepEqual(snapshot.windows, []);
  assert.equal(snapshot.completeness, 'partial');
  assert.ok(snapshot.errors.length > 0, 'invalid snapshots must explain why');
  assert.ok(PoolSnapshotSchema.safeParse(snapshot).success);
  assert.ok(snapshot.errors.every((e) => redactText(e) === e), 'errors must already be redacted');
}

function assertValid(snapshot: PoolSnapshot): void {
  assert.equal(snapshot.schemaStatus, 'ok');
  assert.ok(PoolSnapshotSchema.safeParse(snapshot).success);
}

function assertNoLeak(snapshots: readonly PoolSnapshot[]): void {
  const text = JSON.stringify(snapshots);
  for (const secret of [FAKE_BEARER, FAKE_PATH, FAKE_EMAIL, 'Authorization', '/home/']) {
    assert.ok(!text.includes(secret), `leaked ${secret}`);
  }
}

function windowOf(snapshot: PoolSnapshot, windowId: string) {
  const found = snapshot.windows.find((w) => w.windowId === windowId);
  assert.ok(found, `window ${windowId} not found`);
  return found;
}

function only(snapshots: readonly PoolSnapshot[]): PoolSnapshot {
  assert.equal(snapshots.length, 1);
  const first = snapshots[0];
  assert.ok(first);
  return first;
}

/** 失敗系を網羅するための共通ケース（アダプターごとに runner を差し替えて使う）。 */
const COMMON_FAILURES: ReadonlyArray<{ name: string; reply: Reply }> = [
  { name: '非ゼロ exit（stderr に秘密値）', reply: { exitCode: 1, stderr: LEAKY_STDERR } },
  { name: 'exit コードなし（シグナル終了）', reply: { exitCode: null, signal: 'SIGKILL', stderr: LEAKY_STDERR } },
  { name: 'タイムアウト', reply: { exitCode: null, timedOut: true, stderr: LEAKY_STDERR } },
  { name: '出力切り捨て', reply: { truncated: true, stdout: '{"partial":', stderr: LEAKY_STDERR } },
  { name: '起動失敗（秘密値入りメッセージの例外）', reply: Object.assign(new Error(`spawn failed ${FAKE_PATH} ${FAKE_BEARER}`), { code: 'ENOENT' }) },
  { name: '空出力', reply: { stdout: '', stderr: LEAKY_STDERR } },
  { name: '壊れた JSON', reply: { stdout: `{"command": ${FAKE_BEARER} <<<`, stderr: LEAKY_STDERR } },
];

// ---------------------------------------------------------------------------
// Antigravity
// ---------------------------------------------------------------------------

interface AgyBucketFixture {
  window: string;
  remaining_fraction: unknown;
  reset_time?: string;
}

function agyFixture(groups: ReadonlyArray<{ name: string; buckets: AgyBucketFixture[] }>, extra: Record<string, unknown> = {}) {
  return {
    status: 'SUCCESS',
    usage: { total_tokens: 0 },
    command: { name: 'usage', data: { description: 'synthetic', groups: groups.map((g) => ({ description: 'synthetic', ...g })) } },
    ...extra,
  };
}

const GROUP_ALPHA = {
  name: 'Group Alpha',
  buckets: [
    { id: 'a-weekly', window: 'weekly', remaining_fraction: 0.9875, reset_time: '2026-12-24T19:33:01Z' },
    { id: 'a-5h', window: '5h', remaining_fraction: 0.95, reset_time: '2026-12-18T00:33:01Z' },
  ],
};
const GROUP_BETA = {
  name: 'Group Beta',
  buckets: [
    { id: 'b-weekly', window: 'weekly', remaining_fraction: 1 },
    { id: 'b-5h', window: '5h', remaining_fraction: 1 },
  ],
};
const AGY_BINDINGS = [
  { groupName: 'Group Alpha', poolId: 'pool_alpha', billingAttested: true },
  { groupName: 'Group Beta', poolId: 'pool_beta', billingAttested: true },
] as const;

function agySource(runner: ProcessRunner, overrides: Partial<ConstructorParameters<typeof AntigravityQuotaSource>[0]> = {}) {
  return new AntigravityQuotaSource({ runner, groups: AGY_BINDINGS, now, env: {}, ...overrides });
}

describe('R2-2 監査: Antigravity の応答由来の文字列（グループ名・バケット ID・窓ラベル・説明）は永続化対象のスナップショットへ載らない', () => {
  const MARK = 'agyExternalMarker74abcdef';

  it('未知のグループ・未知の窓ラベル・形の崩れたバケットでも、スナップショット全体（窓 ID・errors）にマーカーを含めない', async () => {
    const unknownWindow = { name: 'Group Alpha', buckets: [{ id: MARK, window: MARK, remaining_fraction: 0.5, description: MARK }] };
    const broken = { name: 'Group Beta', buckets: [{ id: MARK, window: '5h', remaining_fraction: MARK }] };
    for (const groups of [[unknownWindow, broken], [{ name: MARK, buckets: [] }], [GROUP_ALPHA, { name: MARK, buckets: [{ window: MARK, remaining_fraction: 'nope' }] }]]) {
      const { runner } = scriptedRunner(stdoutOf(agyFixture(groups, { [MARK]: MARK })));
      const snapshots = await agySource(runner).fetchSnapshots();
      assert.ok(!JSON.stringify(snapshots).includes(MARK), JSON.stringify(snapshots.map((s) => s.errors)));
    }
  });
});

describe('AntigravityQuotaSource', () => {
  it('2 グループを独立した PoolSnapshot へ正規化する（fraction×100・window 対応・resetsAt）', async () => {
    const { runner, calls } = scriptedRunner(stdoutOf(agyFixture([GROUP_ALPHA, GROUP_BETA])));
    const snapshots = await agySource(runner).fetchSnapshots();

    assert.equal(calls.length, 1);
    assert.equal(calls[0]?.command, 'agy');
    assert.deepEqual(calls[0]?.args, ['usage', '--json']);
    assert.equal(snapshots.length, 2);
    for (const s of snapshots) {
      assertValid(s);
      assert.equal(s.source, 'agy-usage');
      assert.equal(s.completeness, 'full');
      assert.equal(s.observedAt, OBSERVED_AT);
      assert.equal(s.windows.length, 2);
    }

    const [alpha, beta] = snapshots as [PoolSnapshot, PoolSnapshot];
    assert.equal(alpha.poolId, 'pool_alpha');
    assert.equal(beta.poolId, 'pool_beta');

    const session = windowOf(alpha, 'five_hour');
    assert.equal(session.kind, 'session');
    assert.equal(session.scope, 'account');
    assert.equal(session.remainingPercent, 95);
    assert.equal(session.resetsAt, '2026-12-18T00:33:01.000Z');
    assert.equal(session.durationMinutes, 300);
    assert.equal(session.confidence, 'verified');
    assert.equal(session.required, true);
    assert.equal(session.poolId, 'pool_alpha');
    const weekly = windowOf(alpha, 'weekly');
    assert.equal(weekly.kind, 'weekly');
    assert.equal(weekly.remainingPercent, 98.75);
    assert.equal(weekly.durationMinutes, 10080);

    // 未使用グループは「観測された 100%」で resetsAt は null（推定ではない）。
    assert.equal(windowOf(beta, 'five_hour').remainingPercent, 100);
    assert.equal(windowOf(beta, 'five_hour').resetsAt, null);
    assert.equal(windowOf(beta, 'weekly').remainingPercent, 100);
    assert.notEqual(alpha.snapshotId, beta.snapshotId);
  });

  it('コマンドパス・引数・タイムアウトは設定でき、環境変数は指定時のみ子へ渡す', async () => {
    const { runner, calls } = scriptedRunner(stdoutOf(agyFixture([GROUP_ALPHA])));
    await agySource(runner, {
      groups: [AGY_BINDINGS[0]],
      command: 'custom-agy',
      args: ['usage', '--json', '--quiet'],
      timeoutMs: 1234,
      env: { SYNTHETIC_FLAG: '1' },
    }).fetchSnapshots();
    assert.equal(calls[0]?.command, 'custom-agy');
    assert.deepEqual(calls[0]?.args, ['usage', '--json', '--quiet']);
    assert.equal(calls[0]?.options?.timeoutMs, 1234);
    assert.deepEqual(calls[0]?.options?.env, { SYNTHETIC_FLAG: '1' });
  });

  it('未マップのグループは無視し、設定外のプールを返さない', async () => {
    const extra = { name: 'Group Gamma', buckets: [{ window: '5h', remaining_fraction: 0.1 }] };
    const { runner } = scriptedRunner(stdoutOf(agyFixture([GROUP_ALPHA, extra, GROUP_BETA])));
    const snapshots = await agySource(runner).fetchSnapshots();
    assert.deepEqual(snapshots.map((s) => s.poolId), ['pool_alpha', 'pool_beta']);
  });

  it('設定したグループが応答に無ければ、そのプールだけ invalid（他のプールは影響しない）', async () => {
    const { runner } = scriptedRunner(stdoutOf(agyFixture([GROUP_ALPHA])));
    const [alpha, beta] = (await agySource(runner).fetchSnapshots()) as [PoolSnapshot, PoolSnapshot];
    assertValid(alpha);
    assertInvalid(beta);
    assert.equal(beta.poolId, 'pool_beta');
  });

  it('範囲外・型不正の remaining_fraction はそのグループだけ invalid にし、クランプしない', async () => {
    for (const bad of [1.05, -0.05, '0.5', null, Number.MAX_VALUE]) {
      const broken = { name: 'Group Beta', buckets: [{ window: '5h', remaining_fraction: bad }, { window: 'weekly', remaining_fraction: 0.5 }] };
      const { runner } = scriptedRunner(stdoutOf(agyFixture([GROUP_ALPHA, broken])));
      const [alpha, beta] = (await agySource(runner).fetchSnapshots()) as [PoolSnapshot, PoolSnapshot];
      assertValid(alpha);
      assertInvalid(beta);
    }
  });

  it('未知の window ラベル・重複・必須窓の欠損は invalid（窓を推測しない）', async () => {
    const variants: Array<AgyBucketFixture[]> = [
      [{ window: '5h', remaining_fraction: 0.5 }, { window: 'monthly', remaining_fraction: 0.5 }],
      [{ window: '5h', remaining_fraction: 0.5 }, { window: '5h', remaining_fraction: 0.4 }, { window: 'weekly', remaining_fraction: 0.5 }],
      [{ window: '5h', remaining_fraction: 0.5 }],
      [{ window: 'weekly', remaining_fraction: 0.5 }],
      [],
    ];
    for (const buckets of variants) {
      const { runner } = scriptedRunner(stdoutOf(agyFixture([{ name: 'Group Alpha', buckets }])));
      const snapshots = await agySource(runner, { groups: [AGY_BINDINGS[0]] }).fetchSnapshots();
      assertInvalid(only(snapshots));
    }
  });

  it('未文書化スキーマの変更（groups が配列でない・command 欠落・status 失敗）は全プール invalid', async () => {
    const shapes: unknown[] = [
      { status: 'SUCCESS', command: { data: { groups: 'nope' } } },
      { status: 'SUCCESS' },
      { status: 'FAILED', command: { data: { groups: [GROUP_ALPHA] } } },
      [],
      null,
    ];
    for (const shape of shapes) {
      const { runner } = scriptedRunner(stdoutOf(shape));
      const snapshots = await agySource(runner).fetchSnapshots();
      assert.equal(snapshots.length, 2);
      snapshots.forEach(assertInvalid);
    }
  });

  for (const failure of COMMON_FAILURES) {
    it(`取得失敗: ${failure.name} → 全プール invalid・秘密値が errors に残らない`, async () => {
      const { runner } = scriptedRunner(failure.reply);
      const snapshots = await agySource(runner).fetchSnapshots();
      assert.equal(snapshots.length, 2);
      snapshots.forEach(assertInvalid);
      assertNoLeak(snapshots);
    });
  }

  it('課金判定: 成功＋グループ確認で subscription-verified、環境変数の API キーなら paid-api', async () => {
    const ok = agySource(scriptedRunner(stdoutOf(agyFixture([GROUP_ALPHA, GROUP_BETA]))).runner, { authType: 'oauth-personal' });
    await ok.fetchSnapshots();
    const evidence = ok.getBillingEvidence('pool_alpha');
    assert.equal(evidence?.class, 'subscription-verified');
    assert.ok(evidence?.evidence.includes('auth-type:oauth-personal'));
    assert.equal(evidence?.verifiedAt, OBSERVED_AT);
    assert.ok(BillingEvidenceSchema.safeParse(evidence).success, '共通契約 BillingEvidence を満たす');
    assert.equal(ok.getBillingEvidence('pool_unknown'), null);

    const paid = agySource(scriptedRunner(stdoutOf(agyFixture([GROUP_ALPHA, GROUP_BETA]))).runner, { authType: 'oauth-personal', env: { GEMINI_API_KEY: 'synthetic' } });
    await paid.fetchSnapshots();
    assert.equal(paid.getBillingEvidence('pool_alpha')?.class, 'paid-api');
    assert.ok(!JSON.stringify(paid.getBillingEvidence('pool_alpha')).includes('synthetic'), '値は根拠ラベルに含めない');

    const failed = agySource(scriptedRunner({ exitCode: 1 }).runner);
    await failed.fetchSnapshots();
    assert.equal(failed.getBillingEvidence('pool_alpha')?.class, 'unknown');
  });

  it('R1-2: グループごとの申告（billingAttested）が無ければ、OAuth + グループ報告でもそのプールは unknown（申告はグループ単位で、他グループへ広がらない）', async () => {
    const groups = [
      { groupName: 'Group Alpha', poolId: 'pool_alpha', billingAttested: true },
      { groupName: 'Group Beta', poolId: 'pool_beta' },
    ];
    const source = agySource(scriptedRunner(stdoutOf(agyFixture([GROUP_ALPHA, GROUP_BETA]))).runner, { authType: 'oauth-personal', groups });
    await source.fetchSnapshots();
    assert.equal(source.getBillingEvidence('pool_alpha')?.class, 'subscription-verified');
    const beta = source.getBillingEvidence('pool_beta');
    assert.equal(beta?.class, 'unknown');
    assert.deepEqual(beta?.evidence, ['billing-attestation-missing']);
    assert.ok(BillingEvidenceSchema.safeParse(beta).success);
  });

  it('classifyAntigravityBilling: API キー・Vertex・未確認は安全側に分類する', () => {
    const base = { usageSucceeded: true, groupReported: true, billingAttested: true, authType: 'oauth-personal', env: {}, observedAt: OBSERVED_AT };
    assert.equal(classifyAntigravityBilling(base).class, 'subscription-verified');
    assert.ok(BillingEvidenceSchema.safeParse(classifyAntigravityBilling(base)).success);
    // 認証方式が未確認（証拠の欠落）では subscription-verified にしない。
    assert.equal(classifyAntigravityBilling({ ...base, authType: null }).class, 'unknown');
    assert.equal(classifyAntigravityBilling({ ...base, authType: '  ' }).class, 'unknown');
    assert.equal(classifyAntigravityBilling({ ...base, authType: undefined }).class, 'unknown');
    assert.equal(classifyAntigravityBilling({ ...base, authType: 'gemini-api-key' }).class, 'paid-api');
    assert.equal(classifyAntigravityBilling({ ...base, authType: 'VERTEX-AI' }).class, 'paid-api');
    assert.equal(classifyAntigravityBilling({ ...base, authType: 'cloud-shell' }).class, 'unknown');
    assert.equal(classifyAntigravityBilling({ ...base, env: { GOOGLE_GENAI_USE_VERTEXAI: 'true' } }).class, 'paid-api');
    assert.equal(classifyAntigravityBilling({ ...base, env: { GEMINI_API_KEY: '' } }).class, 'subscription-verified', '空文字は未設定扱い');
    assert.equal(classifyAntigravityBilling({ ...base, env: { GEMINI_API_KEY: '' }, authType: 'gemini-api-key' }).class, 'paid-api');
    assert.equal(classifyAntigravityBilling({ ...base, env: { CUSTOM_KEY: 'x' }, apiKeyEnvNames: ['CUSTOM_KEY'] }).class, 'paid-api');
    assert.equal(classifyAntigravityBilling({ ...base, usageSucceeded: false }).class, 'unknown');
    assert.equal(classifyAntigravityBilling({ ...base, groupReported: false }).class, 'unknown');
    // 矛盾（oauth-personal ＋ API キー環境変数）は API キー側（より制限の強い経路）に倒し、verified にしない。
    for (const name of ['GOOGLE_API_KEY', 'GEMINI_API_KEY', 'GOOGLE_GENAI_USE_VERTEXAI']) {
      const contradictory = classifyAntigravityBilling({ ...base, authType: 'oauth-personal', env: { [name]: 'x' } });
      assert.equal(contradictory.class, 'paid-api');
      assert.ok(!JSON.stringify(contradictory).includes('"x"'));
    }
  });

  it('設定の重複・空文字はコンストラクタで拒否する', () => {
    const { runner } = scriptedRunner();
    assert.throws(() => new AntigravityQuotaSource({ runner, groups: [{ groupName: 'A', poolId: 'p' }, { groupName: 'A', poolId: 'q' }] }), TypeError);
    assert.throws(() => new AntigravityQuotaSource({ runner, groups: [{ groupName: 'A', poolId: 'p' }, { groupName: 'B', poolId: 'p' }] }), TypeError);
    assert.throws(() => new AntigravityQuotaSource({ runner, groups: [{ groupName: '', poolId: 'p' }] }), TypeError);
  });
});

// ---------------------------------------------------------------------------
// Codex
// ---------------------------------------------------------------------------

const EPOCH_PRIMARY = 1797551028;
const EPOCH_SECONDARY = 1798069529;

function codexLimit(overrides: Record<string, unknown> = {}) {
  return {
    limitId: 'main_limit',
    limitName: null,
    primary: { usedPercent: 32, windowDurationMins: 300, resetsAt: EPOCH_PRIMARY },
    secondary: { usedPercent: 7, windowDurationMins: 10080, resetsAt: EPOCH_SECONDARY },
    credits: { hasCredits: false, unlimited: false, balance: '0' },
    planType: 'plus',
    ...overrides,
  };
}

function codexReadResult(limit: Record<string, unknown> = codexLimit(), extra: Record<string, unknown> = {}) {
  return { ordinaryUsageAllowed: true, rateLimits: limit, rateLimitsByLimitId: { main_limit: limit }, ...extra };
}

/** app-server の標準出力: initialize 応答・通知・ログ行・read 応答が混在する JSONL。 */
function codexStdout(readResult: unknown, opts: { initOk?: boolean; readError?: unknown } = {}): string {
  const lines: string[] = [
    opts.initOk === false ? JSON.stringify({ id: 1, error: { code: -32600, message: `bad ${FAKE_BEARER}` } }) : JSON.stringify({ id: 1, result: { userAgent: 'synthetic/0.0.0' } }),
    'synthetic log line that is not JSON',
    JSON.stringify({ method: 'account/updated', params: {} }),
    opts.readError === undefined ? JSON.stringify({ id: 2, result: readResult }) : JSON.stringify({ id: 2, error: opts.readError }),
  ];
  return lines.join('\n') + '\n';
}

/**
 * 実機（2026-12-18 計測）と同じ形の匿名 fixture。現スキーマにない項目（`individualLimit` / `spendControlReached` /
 * `rateLimitReachedType` / `rateLimitResetCredits` / `accountId` 等）を含む。値はすべてプレースホルダー。
 * `marker` を渡すと、外部由来の自由文字列項目（accountId・クレジットの id / title / description・limitName・normalModelSlug）へ入れる。
 */
function realCodexReadResult(marker = 'placeholder'): Record<string, unknown> {
  const limit = {
    limitId: 'placeholder_limit',
    limitName: marker === 'placeholder' ? null : `name-${marker}`,
    normalModelSlug: marker === 'placeholder' ? null : `slug-${marker}`,
    primary: { usedPercent: 49, windowDurationMins: 300, resetsAt: EPOCH_PRIMARY },
    secondary: { usedPercent: 47, windowDurationMins: 10080, resetsAt: EPOCH_SECONDARY },
    credits: { hasCredits: false, unlimited: false, balance: '0' },
    individualLimit: null,
    spendControlReached: false,
    planType: 'plus',
    rateLimitReachedType: null,
  };
  return {
    ordinaryUsageAllowed: true,
    rateLimits: limit,
    rateLimitsByLimitId: { placeholder_limit: limit },
    rateLimitResetCredits: {
      availableCount: 1,
      credits: [
        { id: `credit-${marker}`, resetType: 'placeholder', status: 'available', grantedAt: 1797000000, expiresAt: 1799000000, title: `title-${marker}`, description: `description-${marker}` },
      ],
    },
    accountId: `account-${marker}`,
    rateLimitUpsell: null,
  };
}

interface AppServerLikeOptions {
  /** 応答（`id: 2`）を返さない（標準入力を開けたままでも返らない異常系）。 */
  neverRespond?: boolean;
  readResult?: unknown;
}

/**
 * 実機の `codex app-server` の挙動を再現するランナー（実プロセスは起動しない）。
 * - `closeStdinWhen` が無い（= `input` の直後に標準入力を閉じる）呼び出しは、`id: 2` の応答を返す前に終了する（`id: 1` の応答のみ）。
 * - `closeStdinWhen` がある呼び出しは、`id: 1` の応答・通知・分割された `id: 2` の応答・末尾の通知の順に出力し、判定が `true` を返した
 *   時点で標準入力が閉じたとみなして終了コード 0 で終わる。判定が `true` にならなければ（応答なし）タイムアウトとして返す。
 */
function appServerLikeRunner(opts: AppServerLikeOptions = {}): {
  runner: ProcessRunner;
  calls: Call[];
  /** 標準入力を閉じた時点で取り込み済みだった標準出力（`closeStdinWhen` が `true` を返した時点。早期終了・未到達は null）。 */
  closedAt: Array<string | null>;
} {
  const calls: Call[] = [];
  const closedAt: Array<string | null> = [];
  const readResult = opts.readResult ?? realCodexReadResult();
  const initLine = JSON.stringify({ id: 1, result: { userAgent: 'synthetic/0.0.0', codexHome: '/synthetic/codex-home', platformFamily: 'placeholder', platformOs: 'placeholder' } });
  const notification = JSON.stringify({ method: 'account/updated', params: { authMode: 'placeholder', planType: 'placeholder', reason: 'placeholder' }, emittedAtMs: 1797000000000 });
  const responseLine = JSON.stringify({ id: 2, result: readResult });
  const half = Math.floor(responseLine.length / 2);
  const runner: ProcessRunner = {
    async run(command, args, options) {
      calls.push({ command, args, options });
      const closeWhen = options?.closeStdinWhen;
      if (closeWhen === undefined) {
        closedAt.push(null);
        return result({ stdout: `${initLine}\n${notification}\n` }); // 応答前に終了する
      }
      const chunks = opts.neverRespond === true
        ? [`${initLine}\n${notification}\n`]
        : [`${initLine}\n${notification}\n`, `${notification}\n${responseLine.slice(0, half)}`, `${responseLine.slice(half)}\n`, `${notification}\n`];
      let stdout = '';
      for (const [index, chunk] of chunks.entries()) {
        stdout += chunk;
        if (closeWhen(stdout)) {
          closedAt.push(stdout);
          return result({ stdout: stdout + chunks.slice(index + 1).join('') }); // EOF を受けて、残りの通知を出して終了コード 0
        }
      }
      closedAt.push(null);
      return result({ stdout, exitCode: null, signal: 'SIGKILL', timedOut: true }); // 標準入力を開けたまま応答が来ない
    },
  };
  return { runner, calls, closedAt };
}

function codexSource(runner: ProcessRunner, overrides: Partial<ConstructorParameters<typeof CodexQuotaSource>[0]> = {}) {
  return new CodexQuotaSource({ runner, poolId: 'pool_codex', now, env: {}, authMethod: 'chatgpt', ...overrides });
}

describe('CodexQuotaSource', () => {
  it('zod 4 移行 R2-1: rateLimitsByLimitId に自身の __proto__ を持つ応答は invalid で、課金は subscription-verified にならない', async () => {
    const readResult = codexReadResult();
    const byLimitId = JSON.parse('{"__proto__":null}') as Record<string, unknown>;
    byLimitId.main_limit = codexLimit();
    const { runner } = scriptedRunner({ stdout: codexStdout({ ...readResult, rateLimitsByLimitId: byLimitId }) });
    const source = codexSource(runner);
    const snapshot = only(await source.fetchSnapshots());
    assert.equal(snapshot.schemaStatus, 'invalid');
    assertInvalid(snapshot);
    assert.notEqual(source.getBillingEvidence()?.class, 'subscription-verified');
  });

  it('primary / secondary を 100 - usedPercent へ換算し、planType と resetsAt（epoch 秒 → ISO）を記録する', async () => {
    const { runner, calls } = scriptedRunner({ stdout: codexStdout(codexReadResult()) });
    const source = codexSource(runner);
    const snapshot = only(await source.fetchSnapshots());

    assertValid(snapshot);
    assert.equal(snapshot.poolId, 'pool_codex');
    assert.equal(snapshot.source, 'codex-app-server');
    assert.equal(snapshot.completeness, 'full');
    assert.equal(snapshot.observedPlanIdentity, 'plus');
    assert.equal(snapshot.windows.length, 2);

    const primary = windowOf(snapshot, 'primary');
    assert.equal(primary.kind, 'session');
    assert.equal(primary.scope, 'account');
    assert.equal(primary.remainingPercent, 68);
    assert.equal(primary.resetsAt, new Date(EPOCH_PRIMARY * 1000).toISOString());
    assert.equal(primary.durationMinutes, 300);
    assert.equal(primary.confidence, 'verified');
    assert.equal(primary.required, true);
    const secondary = windowOf(snapshot, 'secondary');
    assert.equal(secondary.kind, 'weekly');
    assert.equal(secondary.remainingPercent, 93);
    assert.equal(secondary.resetsAt, new Date(EPOCH_SECONDARY * 1000).toISOString());
    assert.equal(secondary.durationMinutes, 10080);

    assert.equal(source.getBillingEvidence()?.class, 'subscription-verified');
    assert.ok(BillingEvidenceSchema.safeParse(source.getBillingEvidence()).success, '共通契約 BillingEvidence を満たす');
    assert.equal(source.getBillingEvidence()?.verifiedAt, OBSERVED_AT);
    assert.equal(calls.length, 1);
    assert.equal(calls[0]?.command, 'codex');
    assert.deepEqual(calls[0]?.args, ['app-server']);
  });

  it('1 回の run で initialize → initialized → account/rateLimits/read を stdin へ送る', async () => {
    const { runner, calls } = scriptedRunner({ stdout: codexStdout(codexReadResult()) });
    await codexSource(runner, { command: 'custom-codex', args: ['app-server', '--stdio'] }).fetchSnapshots();
    assert.equal(calls[0]?.command, 'custom-codex');
    assert.deepEqual(calls[0]?.args, ['app-server', '--stdio']);
    const input = calls[0]?.options?.input ?? '';
    assert.ok(input.endsWith('\n'));
    const messages = input.trim().split('\n').map((line) => JSON.parse(line) as { method: string; id?: number });
    assert.deepEqual(messages.map((m) => m.method), ['initialize', 'initialized', 'account/rateLimits/read']);
    assert.equal(messages[0]?.id, 1);
    assert.equal(messages[1]?.id, undefined, 'initialized は通知（id なし）');
    assert.equal(messages[2]?.id, 2);
  });

  describe('AO-017: 応答（id 一致）を受け取るまで標準入力を閉じない（実機の app-server は早期 EOF で応答前に終了する）', () => {
    it('対照（モックの再現性）: closeStdinWhen を渡さず input 直後に閉じると、応答を返す前に終了し rate limits response not found になる', async () => {
      const early: ProcessRunner = {
        run: (command, args, options) => appServerLikeRunner().runner.run(command, args, { ...options, closeStdinWhen: undefined }),
      };
      const snapshot = only(await codexSource(early).fetchSnapshots());
      assertInvalid(snapshot);
      assert.deepEqual(snapshot.errors, ['rate limits response not found']);
    });

    it('実機形式の応答（追加項目つき）で fresh（schemaStatus ok・full）になり、課金が subscription-verified になる', async () => {
      const { runner, calls, closedAt } = appServerLikeRunner();
      const source = codexSource(runner);
      const snapshot = only(await source.fetchSnapshots());
      assertValid(snapshot);
      assert.equal(snapshot.completeness, 'full');
      assert.equal(snapshot.observedPlanIdentity, 'plus');
      assert.equal(windowOf(snapshot, 'primary').remainingPercent, 51);
      assert.equal(windowOf(snapshot, 'secondary').remainingPercent, 53);
      assert.equal(snapshot.windows.length, 2, '主枠と同じキーの rateLimitsByLimitId は二重計上しない');
      assert.equal(source.getBillingEvidence()?.class, 'subscription-verified');
      assert.equal(calls.length, 1);
      assert.equal(typeof calls[0]?.options?.closeStdinWhen, 'function');
      const closed = closedAt[0] ?? '';
      assert.ok(closed.includes('"id":2'), '標準入力を閉じたのは id: 2 の応答を受け取った後');
    });

    it('標準入力を閉じるのは id が一致する応答（result / error）を受け取ってからだけ（通知・id: 1・途中の行・別 id・入れ子の id では閉じない）', async () => {
      const { runner, calls } = appServerLikeRunner();
      await codexSource(runner).fetchSnapshots();
      assert.ok(calls[0]?.options?.closeStdinWhen, 'アダプターは closeStdinWhen を渡す');
      // 判定は「伸びていく標準出力」を前提に読んだ位置を覚えるので、無関係な文字列ごとに新しい判定を作る
      const closeWhen = (stdout: string): boolean => createRateLimitsResponseDetector()(stdout);
      const init = JSON.stringify({ id: 1, result: {} });
      const response = JSON.stringify({ id: 2, result: { rateLimits: {} } });
      assert.equal(closeWhen(''), false);
      assert.equal(closeWhen(`${init}\n`), false, 'initialize の応答だけ');
      assert.equal(closeWhen(`${init}\n${JSON.stringify({ method: 'account/updated', params: { id: 2, result: {} } })}\n`), false, '通知（入れ子の id は無関係）');
      assert.equal(closeWhen(`${init}\n${response.slice(0, 20)}`), false, '応答が途中まで');
      assert.equal(closeWhen(`${JSON.stringify({ id: 3, result: {} })}\n`), false, '別 id');
      assert.equal(closeWhen(`${JSON.stringify({ id: '2', result: {} })}\n`), false, '文字列の id');
      assert.equal(closeWhen(`${JSON.stringify({ id: 2 })}\n`), false, 'result も error もない');
      assert.equal(closeWhen('log line {"id":2,"result":{}}\n'), false, 'JSON でない行');
      assert.equal(closeWhen(`${init}\n${response}`), true, '改行なしでも完全な 1 行なら応答');
      assert.equal(closeWhen(`${init}\r\n${response}\r\n`), true, 'CRLF');
      assert.equal(closeWhen(`${init}\n${JSON.stringify({ id: 2, error: { code: -32000 } })}\n`), true, 'エラー応答でも閉じる（待ち続けない）');
    });

    it('R1-2: 伸びていく標準出力に対し、判定済みの行は読み直さず、新しい行・未完の行だけで正しく判定する', () => {
      const detect = createRateLimitsResponseDetector();
      const init = `${JSON.stringify({ id: 1, result: {} })}\n`;
      const note = `${JSON.stringify({ method: 'account/updated', params: { id: 2, result: {} } })}\n`;
      const response = JSON.stringify({ id: 2, result: { rateLimits: {} } });
      let out = init;
      assert.equal(detect(out), false);
      out += note;
      assert.equal(detect(out), false);
      out += response.slice(0, 15);
      assert.equal(detect(out), false, '未完の行');
      out += response.slice(15);
      assert.equal(detect(out), true, '改行前でも完全な行なら応答');
      assert.equal(detect(`${out}\n`), true, '改行が付いても応答');
    });

    it('応答が来ない（標準入力を開けたままでもタイムアウト）なら invalid / process timed out。課金は unknown', async () => {
      const { runner } = appServerLikeRunner({ neverRespond: true });
      const source = codexSource(runner);
      const snapshot = only(await source.fetchSnapshots());
      assertInvalid(snapshot);
      assert.deepEqual(snapshot.errors, ['process timed out']);
      assert.equal(source.getBillingEvidence()?.class, 'unknown');
    });

    it('timeoutMs・maxOutputBytes は従来どおりランナーへ渡す', async () => {
      const { runner, calls } = appServerLikeRunner();
      await codexSource(runner, { timeoutMs: 1234, maxOutputBytes: 4321 }).fetchSnapshots();
      assert.equal(calls[0]?.options?.timeoutMs, 1234);
      assert.equal(calls[0]?.options?.maxOutputBytes, 4321);
    });

    it('出力上限超過（truncated）は従来どおり invalid', async () => {
      const { runner } = scriptedRunner({ stdout: codexStdout(codexReadResult()), truncated: true });
      assert.deepEqual(only(await codexSource(runner).fetchSnapshots()).errors, ['process output truncated']);
    });

    it('外部由来の新項目（accountId・クレジットの id / title / description・limitName・normalModelSlug）は snapshot・課金根拠・errors に残らない', async () => {
      const MARK = 'ZmarkerAO017secret';
      const { runner } = appServerLikeRunner({ readResult: realCodexReadResult(MARK) });
      const source = codexSource(runner);
      const snapshots = await source.fetchSnapshots();
      assertValid(only(snapshots));
      const text = JSON.stringify([snapshots, source.getBillingEvidence()]);
      assert.ok(!text.includes(MARK), '外部由来の新項目が応答へ漏れている');
      for (const field of ['accountId', 'rateLimitResetCredits', 'limitName', 'normalModelSlug', 'title', 'description', 'userAgent', 'codexHome']) {
        assert.ok(!text.includes(field), `${field} が応答へ漏れている`);
      }
      // 新項目が不正な形でスキーマ検証が失敗しても、errors に値は載らない（パスとコードだけ）
      const broken = realCodexReadResult(MARK);
      (broken.rateLimits as Record<string, unknown>).primary = `bad-${MARK}`;
      const failed = only(await codexSource(appServerLikeRunner({ readResult: broken }).runner).fetchSnapshots());
      assertInvalid(failed);
      assert.ok(!JSON.stringify(failed).includes(MARK));
    });
  });

  it('primary: null は「不明」の窓（remaining null / confidence unknown）で、100% にも 0% にもしない', async () => {
    const limit = codexLimit({ primary: null });
    const { runner } = scriptedRunner({ stdout: codexStdout(codexReadResult(limit)) });
    const snapshot = only(await codexSource(runner).fetchSnapshots());
    assertValid(snapshot);
    const primary = windowOf(snapshot, 'primary');
    assert.equal(primary.remainingPercent, null);
    assert.equal(primary.confidence, 'unknown');
    assert.equal(primary.resetsAt, null);
    assert.equal(primary.required, true);
    assert.equal(windowOf(snapshot, 'secondary').remainingPercent, 93);
  });

  it('usedPercent 0 は「枯渇なし」、100 は残量 0（0 は不明ではない）', async () => {
    const limit = codexLimit({
      primary: { usedPercent: 0, windowDurationMins: 300, resetsAt: EPOCH_PRIMARY },
      secondary: { usedPercent: 100, windowDurationMins: 10080, resetsAt: EPOCH_SECONDARY },
    });
    const { runner } = scriptedRunner({ stdout: codexStdout(codexReadResult(limit)) });
    const snapshot = only(await codexSource(runner).fetchSnapshots());
    assert.equal(windowOf(snapshot, 'primary').remainingPercent, 100);
    assert.equal(windowOf(snapshot, 'secondary').remainingPercent, 0);
    assert.equal(windowOf(snapshot, 'secondary').confidence, 'verified');
  });

  it('windowDurationMins が想定外でも窓を作り、kind は other（スロット名は維持）', async () => {
    const limit = codexLimit({ primary: { usedPercent: 10, windowDurationMins: 60, resetsAt: EPOCH_PRIMARY } });
    const { runner } = scriptedRunner({ stdout: codexStdout(codexReadResult(limit)) });
    const snapshot = only(await codexSource(runner).fetchSnapshots());
    assert.equal(windowOf(snapshot, 'primary').kind, 'other');
    assert.equal(windowOf(snapshot, 'primary').durationMinutes, 60);
  });

  it('rateLimitsByLimitId の追加枠は scope: model（設定の対応モデル付き）。主枠は二重計上しない', async () => {
    const extra = codexLimit({
      limitId: 'extra_limit',
      primary: { usedPercent: 40, windowDurationMins: 300, resetsAt: EPOCH_PRIMARY },
      secondary: null,
    });
    const main = codexLimit();
    const { runner } = scriptedRunner({
      stdout: codexStdout({ ordinaryUsageAllowed: true, rateLimits: main, rateLimitsByLimitId: { main_limit: main, extra_limit: extra } }),
    });
    const snapshot = only(await codexSource(runner, { limitModelIds: { extra_limit: ['model-x'] } }).fetchSnapshots());
    assertValid(snapshot);
    assert.equal(snapshot.windows.length, 3, 'primary, secondary, 追加枠の primary（null の追加枠 secondary は作らない）');
    // 応答由来の limitId は不可逆ハッシュへ写す（AO-016 R2-2）。設定（limitModelIds）は生の limitId で引く
    const scoped = windowOf(snapshot, hashWindowIdentity('extra_limit:primary'));
    assert.equal(scoped.scope, 'model');
    assert.equal(scoped.remainingPercent, 60);
    assert.deepEqual(scoped.appliesToModels, ['model-x']);
    assert.equal(scoped.required, false);
  });

  it('対応付けのない追加枠は appliesToModels を付けない（全モデルへ保守適用）', async () => {
    const extra = codexLimit({ limitId: 'extra_limit', secondary: null });
    const main = codexLimit();
    const { runner } = scriptedRunner({
      stdout: codexStdout({ ordinaryUsageAllowed: true, rateLimits: main, rateLimitsByLimitId: { main_limit: main, extra_limit: extra } }),
    });
    const snapshot = only(await codexSource(runner).fetchSnapshots());
    assert.equal(windowOf(snapshot, hashWindowIdentity('extra_limit:primary')).appliesToModels, undefined);
  });

  it('範囲外・型不正の usedPercent はスナップショット全体を invalid にする（クランプしない）', async () => {
    for (const bad of [105, -5, 100.0001, '12', null, true, {}]) {
      const limit = codexLimit({ primary: { usedPercent: bad, windowDurationMins: 300, resetsAt: EPOCH_PRIMARY } });
      const { runner } = scriptedRunner({ stdout: codexStdout(codexReadResult(limit)) });
      const source = codexSource(runner);
      assertInvalid(only(await source.fetchSnapshots()));
      assert.equal(source.getBillingEvidence()?.class, 'unknown', '検証できない応答は課金根拠にしない');
    }
  });

  it('必須フィールド欠損・未文書化スキーマ変更は invalid', async () => {
    const results: unknown[] = [
      {},
      { rateLimits: {} },
      { rateLimits: { primary: { usedPercent: 10 } } }, // secondary キーなし
      { rateLimits: codexLimit({ secondary: undefined }) },
      { rateLimits: 'nope' },
      codexReadResult(codexLimit({ primary: { windowDurationMins: 300, resetsAt: EPOCH_PRIMARY } })), // usedPercent なし
      codexReadResult(codexLimit({ primary: { usedPercent: 10, resetsAt: -1 } })),
      null,
    ];
    for (const readResult of results) {
      const { runner } = scriptedRunner({ stdout: codexStdout(readResult) });
      assertInvalid(only(await codexSource(runner).fetchSnapshots()));
    }
  });

  it('R2-2: 応答由来の追加 limitId（英数字だけの秘密値様のキーを含む）は窓 ID・errors のどちらにも生で残らない。ハッシュは安定で、設定の対応モデルは引ける', async () => {
    const KEY = 'planMarkerSecret74';
    const extra = codexLimit({ limitId: KEY, primary: { usedPercent: 40, windowDurationMins: 300, resetsAt: EPOCH_PRIMARY }, secondary: null });
    const main = codexLimit();
    const stdout = codexStdout({ ordinaryUsageAllowed: true, rateLimits: main, rateLimitsByLimitId: { main_limit: main, [KEY]: extra } });
    const first = only(await codexSource(scriptedRunner({ stdout }).runner, { limitModelIds: { [KEY]: ['model-x'] } }).fetchSnapshots());
    const second = only(await codexSource(scriptedRunner({ stdout }).runner).fetchSnapshots());
    assertValid(first);
    assert.ok(!JSON.stringify([first, second]).includes(KEY), '生のキーが窓 ID に残っている');
    const id = hashWindowIdentity(`${KEY}:primary`);
    assert.match(id, /^win_[0-9a-f]{32}$/);
    assert.deepEqual(windowOf(first, id).appliesToModels, ['model-x'], '設定（生の limitId）で対応モデルを引ける');
    assert.ok(second.windows.some((w) => w.windowId === id), '同じ入力は同じ窓 ID（呼出しをまたいで安定）');
    assert.notEqual(hashWindowIdentity(`${KEY}:secondary`), id, '枠ごとに別の窓 ID');
    assert.notEqual(hashWindowIdentity('otherKey:primary'), id, '値ごとに別の窓 ID');
  });

  it('R2-2: 追加 limitId を含むスキーマ違反の errors にも応答由来のキーを載せない（パス要素は固定フィールド名だけ）', async () => {
    const KEY = 'planMarkerSecret75';
    const main = codexLimit();
    const stdout = codexStdout({ ordinaryUsageAllowed: true, rateLimits: main, rateLimitsByLimitId: { main_limit: main, [KEY]: { primary: 'nope', secondary: null } } });
    const snapshot = only(await codexSource(scriptedRunner({ stdout }).runner).fetchSnapshots());
    assertInvalid(snapshot);
    assert.ok(snapshot.errors.some((e) => e.startsWith('unexpected response shape')), snapshot.errors.join('|'));
    assert.ok(!JSON.stringify(snapshot).includes(KEY), snapshot.errors.join('|'));
    assert.match(snapshot.errors.join('|'), /rateLimitsByLimitId\.<key>\.primary/);
  });

  it('Issue #47: 固定フィールド名と同名の応答キー（primary / limitId）もパスでは <key> に伏せる（errors は永続化される）', async () => {
    const main = codexLimit();
    for (const collision of ['primary', 'limitId', 'rateLimits']) {
      const stdout = codexStdout({ ordinaryUsageAllowed: true, rateLimits: main, rateLimitsByLimitId: { main_limit: main, [collision]: { primary: 'nope', secondary: null } } });
      const snapshot = only(await codexSource(scriptedRunner({ stdout }).runner).fetchSnapshots());
      assertInvalid(snapshot);
      const errors = snapshot.errors.join('|');
      assert.match(errors, /rateLimitsByLimitId\.<key>\.primary/, errors);
      assert.ok(!errors.includes(`rateLimitsByLimitId.${collision}.`), errors);
    }
  });

  it('危険な limitId（記号・長すぎる値）を窓 ID に採用せず invalid にする', async () => {
    for (const id of ['bad id with spaces', 'x'.repeat(65), 'a/b', `tok=${FAKE_BEARER}!`]) {
      const main = codexLimit();
      const { runner } = scriptedRunner({
        stdout: codexStdout({ ordinaryUsageAllowed: true, rateLimits: main, rateLimitsByLimitId: { main_limit: main, [id]: codexLimit({ limitId: id }) } }),
      });
      const snapshots = await codexSource(runner).fetchSnapshots();
      assertInvalid(only(snapshots));
      assertNoLeak(snapshots);
    }
  });

  it('JSON-RPC エラー応答・initialize 失敗・応答欠落は invalid（エラーメッセージ本文は載せない）', async () => {
    const cases: string[] = [
      codexStdout(null, { readError: { code: -32000, message: `denied ${FAKE_BEARER} ${FAKE_PATH}` } }),
      codexStdout(codexReadResult(), { initOk: false }),
      JSON.stringify({ id: 1, result: {} }) + '\n', // read 応答なし
      'only log lines\nnot json at all\n',
    ];
    for (const stdout of cases) {
      const { runner } = scriptedRunner({ stdout });
      const snapshots = await codexSource(runner).fetchSnapshots();
      assertInvalid(only(snapshots));
      assertNoLeak(snapshots);
    }
    const { runner } = scriptedRunner({ stdout: cases[0] as string });
    assert.match(only(await codexSource(runner).fetchSnapshots()).errors[0] ?? '', /code -32000/);
  });

  for (const failure of COMMON_FAILURES) {
    it(`取得失敗: ${failure.name} → invalid・秘密値が errors に残らない`, async () => {
      const { runner } = scriptedRunner(failure.reply);
      const source = codexSource(runner);
      const snapshots = await source.fetchSnapshots();
      assertInvalid(only(snapshots));
      assertNoLeak(snapshots);
      assert.equal(source.getBillingEvidence()?.class, 'unknown');
    });
  }

  it('課金判定: API キー環境変数なら paid-api（ソース経由）', async () => {
    const { runner } = scriptedRunner({ stdout: codexStdout(codexReadResult()) });
    const source = codexSource(runner, { env: { OPENAI_API_KEY: 'synthetic' } });
    await source.fetchSnapshots();
    assert.equal(source.getBillingEvidence()?.class, 'paid-api');
    assert.ok(!JSON.stringify(source.getBillingEvidence()).includes('synthetic'));
  });

  it('課金判定: ログイン方式が未設定・未知なら subscription-verified にしない（ordinaryUsageAllowed + 残高 0 だけでは不十分）', async () => {
    for (const authMethod of [undefined, null, '', 'sso-new-method']) {
      const { runner } = scriptedRunner({ stdout: codexStdout(codexReadResult()) });
      const source = codexSource(runner, { authMethod: authMethod as string | null | undefined });
      assertValid(only(await source.fetchSnapshots()));
      assert.equal(source.getBillingEvidence()?.class, 'unknown', String(authMethod));
    }
    const { runner } = scriptedRunner({ stdout: codexStdout(codexReadResult()) });
    const custom = codexSource(runner, { authMethod: 'custom-sso', subscriptionAuthMethods: ['custom-sso'] });
    await custom.fetchSnapshots();
    assert.equal(custom.getBillingEvidence()?.class, 'subscription-verified');
  });

  it('classifyCodexBilling: subscription / paid-api / unknown を安全側に分類する', () => {
    const base = {
      parsed: true,
      authMethod: 'chatgpt',
      ordinaryUsageAllowed: true,
      credits: { hasCredits: false, unlimited: false, balance: '0' },
      planType: 'plus',
      env: {},
      observedAt: OBSERVED_AT,
    };
    assert.equal(classifyCodexBilling(base).class, 'subscription-verified');
    assert.ok(BillingEvidenceSchema.safeParse(classifyCodexBilling(base)).success);
    assert.equal(classifyCodexBilling({ ...base, authMethod: 'ChatGPT' }).class, 'subscription-verified');
    assert.equal(classifyCodexBilling({ ...base, authMethod: 'oauth' }).class, 'subscription-verified');
    assert.equal(classifyCodexBilling({ ...base, credits: { hasCredits: null, balance: '0.00' } }).class, 'subscription-verified');
    assert.equal(classifyCodexBilling({ ...base, credits: { hasCredits: false, balance: null } }).class, 'subscription-verified');

    // paid-api: API キー環境・利用可能なクレジット（従量課金経路）
    assert.equal(classifyCodexBilling({ ...base, env: { OPENAI_API_KEY: 'x' } }).class, 'paid-api');
    assert.equal(classifyCodexBilling({ ...base, env: { CODEX_API_KEY: 'x' } }).class, 'paid-api');
    assert.equal(classifyCodexBilling({ ...base, credits: { hasCredits: true, balance: '12.5' } }).class, 'paid-api');
    assert.equal(classifyCodexBilling({ ...base, credits: { hasCredits: false, balance: '3' } }).class, 'unknown', 'hasCredits と balance が矛盾');
    assert.equal(classifyCodexBilling({ ...base, credits: { unlimited: true, balance: '0' } }).class, 'unknown', '無制限と残高ゼロが矛盾');
    assert.equal(classifyCodexBilling({ ...base, credits: { unlimited: true } }).class, 'paid-api');
    assert.equal(classifyCodexBilling({ ...base, ordinaryUsageAllowed: false, credits: { hasCredits: true, balance: '5' } }).class, 'paid-api');

    // 課金元（ログイン方式）の確認: 未確認は unknown、API キー系のログイン方式は paid-api
    assert.equal(classifyCodexBilling({ ...base, authMethod: null }).class, 'unknown');
    assert.equal(classifyCodexBilling({ ...base, authMethod: '' }).class, 'unknown');
    assert.equal(classifyCodexBilling({ ...base, authMethod: undefined }).class, 'unknown');
    assert.equal(classifyCodexBilling({ ...base, authMethod: 'mystery' }).class, 'unknown');
    assert.equal(classifyCodexBilling({ ...base, authMethod: 'apikey' }).class, 'paid-api');
    assert.equal(classifyCodexBilling({ ...base, authMethod: 'api_key' }).class, 'paid-api');
    assert.equal(classifyCodexBilling({ ...base, authMethod: 'chatgpt', env: { OPENAI_API_KEY: 'x' } }).class, 'paid-api');

    // unknown: 確認できない・検証できていない
    assert.equal(classifyCodexBilling({ ...base, parsed: false }).class, 'unknown');
    assert.equal(classifyCodexBilling({ ...base, planType: null }).class, 'unknown');
    assert.equal(classifyCodexBilling({ ...base, planType: '' }).class, 'unknown');
    assert.equal(classifyCodexBilling({ ...base, credits: null }).class, 'unknown');
    assert.equal(classifyCodexBilling({ ...base, credits: { balance: 'abc' } }).class, 'unknown');
    assert.equal(classifyCodexBilling({ ...base, credits: {} }).class, 'unknown');
    assert.equal(classifyCodexBilling({ ...base, ordinaryUsageAllowed: false }).class, 'unknown');
    assert.equal(classifyCodexBilling({ ...base, ordinaryUsageAllowed: null }).class, 'unknown');
  });

  it('planType が識別子として不適切なら observedPlanIdentity は null（値は載せない）', async () => {
    const limit = codexLimit({ planType: `weird plan ${FAKE_EMAIL}` });
    const { runner } = scriptedRunner({ stdout: codexStdout(codexReadResult(limit)) });
    const snapshots = await codexSource(runner).fetchSnapshots();
    assert.equal(only(snapshots).observedPlanIdentity, null);
    assertNoLeak(snapshots);
  });

  it('poolId が空ならコンストラクタで拒否する', () => {
    assert.throws(() => new CodexQuotaSource({ runner: scriptedRunner().runner, poolId: '' }), TypeError);
  });
});

// ---------------------------------------------------------------------------
// Claude
// ---------------------------------------------------------------------------

const SCOPED_LABEL = 'Synthetic-Scoped';

/** 外部表示名の不可逆ハッシュ `windowId`（実装と同一の定義: SHA-256 先頭 16 桁）。 */
function hashedScopeId(label: string): string {
  return `weekly_scoped:h${createHash('sha256').update(label).digest('hex').slice(0, 16)}`;
}

function usageLimits(overrides: { session?: number; weeklyAll?: number; scoped?: number | null } = {}) {
  const limits: Array<Record<string, unknown>> = [
    { kind: 'session', group: 'session', percent: overrides.session ?? 2, resets_at: '2026-12-18T03:00:00+00:00', scope: null },
    { kind: 'weekly_all', group: 'weekly', percent: overrides.weeklyAll ?? 11, resets_at: '2026-12-19T22:00:00+00:00', scope: null },
  ];
  if (overrides.scoped !== null) {
    limits.push({
      kind: 'weekly_scoped',
      group: 'weekly',
      percent: overrides.scoped ?? 0,
      resets_at: '2026-12-19T22:00:00+00:00',
      scope: { model: { display_name: SCOPED_LABEL }, surface: null },
    });
  }
  return limits;
}

function usageEvent(limits: unknown[]) {
  return {
    type: 'assistant',
    message: { model: '<synthetic>', usage: { input_tokens: 0, output_tokens: 0 } },
    usage_report: { session: { total_cost_usd: 0 }, rate_limits: { limits, extra_usage: { is_enabled: false } } },
  };
}

function streamJson(...events: unknown[]): string {
  return events.map((e) => JSON.stringify(e)).join('\n') + '\n';
}

const INIT_NONE = { type: 'system', subtype: 'init', apiKeySource: 'none', model: '<synthetic>' };

const AUTH_STATUS_OK = { loggedIn: true, authMethod: 'claude.ai', subscriptionType: 'max', email: FAKE_EMAIL, orgName: 'Synthetic Org' };

function claudeSource(runner: ProcessRunner, overrides: Partial<ConstructorParameters<typeof ClaudeQuotaSource>[0]> = {}) {
  return new ClaudeQuotaSource({ runner, poolId: 'pool_claude', now, env: {}, ...overrides });
}

const TEXT_USAGE = [
  '  Current session: 5% used (resets 2026-12-18T03:00:00Z)',
  '  Current week (all models): 12.5% used (resets 2026-12-19T22:00:00+00:00)',
  `  Current week (${SCOPED_LABEL}): 0% used`,
  '',
].join('\n');

describe('ClaudeQuotaSource /usage 解析', () => {
  it('stream-json の usage_report から account 窓＋モデル固有窓を正規化する（used → remaining）', async () => {
    const { runner, calls } = scriptedRunner({ stdout: streamJson(INIT_NONE, usageEvent(usageLimits())) });
    const snapshot = only(await claudeSource(runner, { scopeAliases: { [SCOPED_LABEL]: ['model-x'] } }).fetchSnapshots());

    assertValid(snapshot);
    assert.equal(snapshot.source, 'claude-usage-cmd');
    assert.equal(snapshot.completeness, 'full');
    assert.equal(snapshot.windows.length, 3);
    assert.equal(calls.length, 1);
    assert.equal(calls[0]?.command, 'claude');
    assert.ok(calls[0]?.args.includes('/usage'));

    const session = windowOf(snapshot, 'session');
    assert.equal(session.kind, 'session');
    assert.equal(session.scope, 'account');
    assert.equal(session.remainingPercent, 98);
    assert.equal(session.resetsAt, '2026-12-18T03:00:00.000Z');
    assert.equal(session.durationMinutes, 300);
    assert.equal(session.required, true);
    assert.equal(session.confidence, 'verified');
    const weekly = windowOf(snapshot, 'weekly_all');
    assert.equal(weekly.kind, 'weekly');
    assert.equal(weekly.scope, 'account');
    assert.equal(weekly.remainingPercent, 89);
    assert.equal(weekly.required, true);

    const scoped = windowOf(snapshot, 'weekly_scoped:synthetic-scoped');
    assert.equal(scoped.scope, 'model');
    assert.equal(scoped.remainingPercent, 100);
    assert.deepEqual(scoped.appliesToModels, ['model-x']);
    assert.equal(scoped.required, false);
  });

  it('scopeAliases に無いモデル固有窓は appliesToModels なし（全モデルへ保守適用）', async () => {
    const { runner } = scriptedRunner({ stdout: streamJson(usageEvent(usageLimits())) });
    const snapshot = only(await claudeSource(runner).fetchSnapshots());
    assert.equal(windowOf(snapshot, hashedScopeId(SCOPED_LABEL)).appliesToModels, undefined);
  });

  it('scopeAliases の表示名は大文字小文字を区別しない', async () => {
    const { runner } = scriptedRunner({ stdout: streamJson(usageEvent(usageLimits())) });
    const snapshot = only(await claudeSource(runner, { scopeAliases: { [SCOPED_LABEL.toUpperCase()]: ['model-y'] } }).fetchSnapshots());
    assert.deepEqual(windowOf(snapshot, 'weekly_scoped:synthetic-scoped').appliesToModels, ['model-y']);
  });

  it('モデル固有窓が複数あっても windowId が衝突しない。aliases 未登録・安全でない表示名は不可逆ハッシュ', async () => {
    const limits = [
      ...usageLimits(),
      { kind: 'weekly_scoped', percent: 10, resets_at: null, scope: { model: { display_name: 'Model One' } } },
      { kind: 'weekly_scoped', percent: 20, resets_at: null, scope: { model: { display_name: '日本語モデル' } } },
      { kind: 'weekly_scoped', percent: 30, resets_at: null, scope: { model: { display_name: 'Safe_Id' } } },
    ];
    const { runner } = scriptedRunner({ stdout: streamJson(usageEvent(limits)) });
    const snapshot = only(await claudeSource(runner, { scopeAliases: { safe_id: ['m1'], 'Model One': ['m2'] } }).fetchSnapshots());
    assertValid(snapshot);
    const ids = snapshot.windows.map((w) => w.windowId);
    assert.equal(new Set(ids).size, 6);
    assert.ok(ids.includes('weekly_scoped:safe_id'), 'aliases に明示登録された安全な固定識別子だけが小文字でそのまま使われる');
    assert.deepEqual(windowOf(snapshot, 'weekly_scoped:safe_id').appliesToModels, ['m1']);
    assert.ok(ids.includes(hashedScopeId('Model One')), '空白を含む表示名は aliases 登録済みでもハッシュ');
    assert.deepEqual(windowOf(snapshot, hashedScopeId('Model One')).appliesToModels, ['m2']);
    assert.ok(ids.includes(hashedScopeId('日本語モデル')));
    assert.ok(ids.includes(hashedScopeId(SCOPED_LABEL)), 'aliases 未登録の安全な表示名もハッシュ');
    assert.equal(ids.filter((id) => /^weekly_scoped:h[0-9a-f]{16}$/.test(id)).length, 3);
  });

  it('H1: 秘密値入りの外部 display_name を windowId へ残さない（不可逆ハッシュに置換）', async () => {
    const secrets = [
      'Authorization: Bearer synthDisplaySecret999',
      'Bearer synthDisplaySecret999',
      'token=synthDisplaySecret999',
      'synthDisplaySecret999',
      'sk-synthDisplaySecret999-abcdefghijklmnop',
      'x'.repeat(33),
      '',
    ].filter((label) => label !== '');
    for (const [label, registered] of secrets.flatMap((l) => [[l, false], [l, true]] as const)) {
      // aliases 未登録は常にハッシュ。登録済みでも安全な固定識別子と証明できなければハッシュにする
      // （安全な識別子そのものを利用者が明示登録した場合だけ slug を使うため、単語 1 つの値は登録ケースから除く）。
      if (registered && /^[A-Za-z0-9_-]{1,32}$/.test(label)) continue;
      const limits = [...usageLimits({ scoped: null }), { kind: 'weekly_scoped', percent: 10, resets_at: null, scope: { model: { display_name: label } } }];
      const { runner } = scriptedRunner({ stdout: streamJson(usageEvent(limits)) });
      const snapshots = await claudeSource(runner, registered ? { scopeAliases: { [label]: ['model-x'] } } : {}).fetchSnapshots();
      const snapshot = only(snapshots);
      assertValid(snapshot);
      const scoped = snapshot.windows.filter((w) => w.scope === 'model');
      assert.equal(scoped.length, 1);
      assert.match(scoped[0]?.windowId ?? '', /^weekly_scoped:h[0-9a-f]{16}$/);
      const text = JSON.stringify(snapshots).toLowerCase();
      assert.ok(!text.includes('synthdisplaysecret999'), `leaked in ${label}`);
      assert.ok(!text.includes('bearer'), `leaked bearer in ${label}`);
    }
  });

  it('H1: テキスト出力のモデル別表示名も同様にハッシュ（秘密値入り・aliases 未登録の安全な名前を含む）', async () => {
    const stdout = [
      'Current session: 5% used',
      'Current week (all models): 10% used',
      'Current week (token=synthDisplaySecret999): 3% used',
      'Current week (Plain-Name): 4% used',
      '',
    ].join('\n');
    const snapshots = await claudeSource(scriptedRunner({ stdout }).runner).fetchSnapshots();
    const snapshot = only(snapshots);
    assertValid(snapshot);
    assert.ok(!JSON.stringify(snapshots).includes('synthDisplaySecret999'));
    assert.ok(snapshot.windows.some((w) => w.windowId === hashedScopeId('Plain-Name')));
  });

  it('H6: scopeAliases の空配列・空文字のみは appliesToModels を付けない（全モデルへ保守適用）', async () => {
    for (const models of [[], [''], ['  ', '']]) {
      const { runner } = scriptedRunner({ stdout: streamJson(usageEvent(usageLimits())) });
      const snapshot = only(await claudeSource(runner, { scopeAliases: { [SCOPED_LABEL]: models } }).fetchSnapshots());
      assertValid(snapshot);
      const scoped = windowOf(snapshot, 'weekly_scoped:synthetic-scoped');
      assert.equal(scoped.scope, 'model');
      assert.equal(scoped.appliesToModels, undefined, JSON.stringify(models));
      assert.ok(!('appliesToModels' in scoped));
    }
    // 空文字を除いた有効なモデルだけが残る。
    const { runner } = scriptedRunner({ stdout: streamJson(usageEvent(usageLimits())) });
    const snapshot = only(await claudeSource(runner, { scopeAliases: { [SCOPED_LABEL]: ['', 'model-x'] } }).fetchSnapshots());
    assert.deepEqual(windowOf(snapshot, 'weekly_scoped:synthetic-scoped').appliesToModels, ['model-x']);
  });

  it('単一 JSON ドキュメント・イベント配列・キー形式（5h / weekly の used）にも対応する', async () => {
    const limits = usageLimits({ scoped: null });
    const docs: string[] = [
      JSON.stringify(usageEvent(limits)),
      JSON.stringify([INIT_NONE, usageEvent(limits)]),
      JSON.stringify({ rate_limits: { limits } }),
      JSON.stringify({ limits }),
    ];
    for (const stdout of docs) {
      const { runner } = scriptedRunner({ stdout });
      const snapshot = only(await claudeSource(runner).fetchSnapshots());
      assertValid(snapshot);
      assert.equal(windowOf(snapshot, 'session').remainingPercent, 98);
      assert.equal(windowOf(snapshot, 'weekly_all').remainingPercent, 89);
    }

    const keyed = JSON.stringify({ '5h': { used: 30, resets_at: '2026-12-18T03:00:00Z' }, weekly: { used: 40 } });
    const { runner } = scriptedRunner({ stdout: keyed });
    const snapshot = only(await claudeSource(runner).fetchSnapshots());
    assertValid(snapshot);
    assert.equal(windowOf(snapshot, 'session').remainingPercent, 70);
    assert.equal(windowOf(snapshot, 'session').resetsAt, '2026-12-18T03:00:00.000Z');
    assert.equal(windowOf(snapshot, 'weekly_all').remainingPercent, 60);
    assert.equal(windowOf(snapshot, 'weekly_all').resetsAt, null);
  });

  it('同一内容の usage_report が重複していても受理し、内容が食い違えば invalid', async () => {
    const same = streamJson(usageEvent(usageLimits()), usageEvent(usageLimits()));
    assertValid(only(await claudeSource(scriptedRunner({ stdout: same }).runner).fetchSnapshots()));

    const differing = streamJson(usageEvent(usageLimits({ session: 2 })), usageEvent(usageLimits({ session: 3 })));
    assertInvalid(only(await claudeSource(scriptedRunner({ stdout: differing }).runner).fetchSnapshots()));
  });

  it('テキスト出力（Current session / Current week (all models) / モデル別）に対応する', async () => {
    const { runner } = scriptedRunner({ stdout: TEXT_USAGE });
    const snapshot = only(await claudeSource(runner, { scopeAliases: { [SCOPED_LABEL]: ['model-x'] } }).fetchSnapshots());
    assertValid(snapshot);
    assert.equal(windowOf(snapshot, 'session').remainingPercent, 95);
    assert.equal(windowOf(snapshot, 'session').resetsAt, '2026-12-18T03:00:00.000Z');
    assert.equal(windowOf(snapshot, 'weekly_all').remainingPercent, 87.5);
    assert.equal(windowOf(snapshot, 'weekly_all').resetsAt, '2026-12-19T22:00:00.000Z');
    const scoped = windowOf(snapshot, 'weekly_scoped:synthetic-scoped');
    assert.equal(scoped.remainingPercent, 100);
    assert.equal(scoped.resetsAt, null, '機械可読なリセット時刻が無ければ null（推測しない）');
    assert.deepEqual(scoped.appliesToModels, ['model-x']);
  });

  it('テキスト出力: ANSI 装飾・罫線付きの行も読める。0% は観測された使用ゼロ', async () => {
    const stdout = ['\u001b[1mUsage\u001b[0m', '│ Current session: 0% used', '│ Current week (all models): 100% used', ''].join('\n');
    const snapshot = only(await claudeSource(scriptedRunner({ stdout }).runner).fetchSnapshots());
    assertValid(snapshot);
    assert.equal(windowOf(snapshot, 'session').remainingPercent, 100);
    assert.equal(windowOf(snapshot, 'weekly_all').remainingPercent, 0);
  });

  it('範囲外の使用率（JSON: 105 / -5 / 非有限・文字列, テキスト: 105 / -5 / NaN）はクランプせず invalid', async () => {
    const badPercents: unknown[] = [105, -5, 100.01, '50', null, Number.POSITIVE_INFINITY];
    for (const bad of badPercents) {
      const limits = usageLimits({ scoped: null });
      limits[0] = { ...limits[0], percent: bad };
      // JSON.stringify は Infinity を null にするため、非有限は null と同じ経路でも拒否されることを確認する。
      const { runner } = scriptedRunner({ stdout: streamJson(usageEvent(limits)) });
      assertInvalid(only(await claudeSource(runner).fetchSnapshots()));
    }
    for (const bad of ['105% used', '-5% used', 'NaN% used', 'Infinity% used', '1e2% used', '% used', 'many% used']) {
      const stdout = `Current session: ${bad}\nCurrent week (all models): 10% used\n`;
      assertInvalid(only(await claudeSource(scriptedRunner({ stdout }).runner).fetchSnapshots()));
    }
  });

  it('未文書化フォーマットの破壊・必須窓の欠損は即座に invalid（既存窓を消さない契約）', async () => {
    const withoutSession = usageLimits({ scoped: null }).slice(1);
    const withoutWeeklyAll = [usageLimits({ scoped: null })[0]];
    const onlyScoped = [usageLimits()[2]];
    const brokenCases: Array<{ name: string; stdout: string }> = [
      { name: 'session 欠損', stdout: streamJson(usageEvent(withoutSession)) },
      { name: 'weekly_all 欠損', stdout: streamJson(usageEvent(withoutWeeklyAll)) },
      { name: 'scoped のみ報告', stdout: streamJson(usageEvent(onlyScoped)) },
      { name: 'limits が空', stdout: streamJson(usageEvent([])) },
      { name: '未知の kind', stdout: streamJson(usageEvent([...usageLimits({ scoped: null }), { kind: 'monthly_x', percent: 1, resets_at: null, scope: null }])) },
      { name: 'scoped にモデルなし', stdout: streamJson(usageEvent([...usageLimits({ scoped: null }), { kind: 'weekly_scoped', percent: 1, resets_at: null, scope: null }])) },
      { name: 'percent 欠損', stdout: streamJson(usageEvent([{ kind: 'session', resets_at: null }, ...usageLimits({ scoped: null }).slice(1)])) },
      { name: 'resets_at が日時でない', stdout: streamJson(usageEvent([{ kind: 'session', percent: 1, resets_at: 'tomorrow' }, ...usageLimits({ scoped: null }).slice(1)])) },
      { name: 'session 重複', stdout: streamJson(usageEvent([...usageLimits({ scoped: null }), ...usageLimits({ scoped: null })])) },
      { name: 'scoped 表示名の重複', stdout: streamJson(usageEvent([...usageLimits(), ...usageLimits().slice(2)])) },
      { name: 'limits が配列でない', stdout: streamJson({ usage_report: { rate_limits: { limits: 'x' } } }) },
      { name: 'レポートのない JSON', stdout: streamJson(INIT_NONE, { type: 'result', subtype: 'success', result: 'ok' }) },
      { name: 'キー形式で weekly 欠損', stdout: JSON.stringify({ '5h': { used: 10 } }) },
      { name: 'テキストで weekly 行なし', stdout: 'Current session: 5% used\n' },
      { name: 'テキストで session 行なし', stdout: 'Current week (all models): 5% used\n' },
      { name: 'テキスト書式の破壊', stdout: 'Current session: lots used\nCurrent week (all models): 5% used\n' },
      { name: 'テキストで週次の括弧なし', stdout: 'Current session: 5% used\nCurrent week: 5% used\n' },
      { name: 'テキストで session 重複', stdout: 'Current session: 5% used\nCurrent session: 6% used\nCurrent week (all models): 5% used\n' },
      { name: '無関係なテキスト', stdout: 'Unknown command: /usage\n' },
    ];
    for (const { name, stdout } of brokenCases) {
      const snapshot = only(await claudeSource(scriptedRunner({ stdout }).runner).fetchSnapshots());
      assert.equal(snapshot.schemaStatus, 'invalid', name);
      assertInvalid(snapshot);
    }
  });

  for (const failure of COMMON_FAILURES) {
    it(`取得失敗: ${failure.name} → invalid・秘密値が errors に残らない`, async () => {
      const { runner } = scriptedRunner(failure.reply);
      const snapshots = await claudeSource(runner).fetchSnapshots();
      assertInvalid(only(snapshots));
      assertNoLeak(snapshots);
    });
  }

  it('使用量の出力に紛れた秘密値風の文字列は errors / 窓に載らない', async () => {
    const stdout = `Current session: lots used ${FAKE_BEARER}\nAuthorization: Bearer ${FAKE_BEARER}\n`;
    const snapshots = await claudeSource(scriptedRunner({ stdout, stderr: LEAKY_STDERR }).runner).fetchSnapshots();
    assertInvalid(only(snapshots));
    assertNoLeak(snapshots);
  });
});

describe('ClaudeQuotaSource auth status・課金判定', () => {
  it('checkAuthStatus: 2 回目の run で auth status --json を実行し、subscription-verified と planIdentity を得る', async () => {
    const { runner, calls } = scriptedRunner(
      { stdout: streamJson(INIT_NONE, usageEvent(usageLimits())) },
      stdoutOf(AUTH_STATUS_OK),
    );
    const source = claudeSource(runner, { checkAuthStatus: true });
    const snapshots = await source.fetchSnapshots();
    const snapshot = only(snapshots);

    assert.equal(calls.length, 2);
    assert.deepEqual(calls[1]?.args, ['auth', 'status', '--json']);
    assertValid(snapshot);
    assert.equal(snapshot.observedPlanIdentity, 'max');
    assert.deepEqual(snapshot.errors, []);
    assertNoLeak(snapshots); // email / orgName は保持しない
    assert.ok(!JSON.stringify(snapshot).includes('Synthetic Org'));

    const billing = source.getBillingEvidence();
    assert.equal(billing?.class, 'subscription-verified');
    assert.ok(billing?.evidence.includes('api-key-source-none'));
    assert.equal(billing?.verifiedAt, OBSERVED_AT);
    assert.ok(BillingEvidenceSchema.safeParse(billing).success, '共通契約 BillingEvidence を満たす');
  });

  it('既定では auth status を実行しない（課金は unknown のまま）', async () => {
    const { runner, calls } = scriptedRunner({ stdout: streamJson(INIT_NONE, usageEvent(usageLimits())) });
    const source = claudeSource(runner);
    const snapshot = only(await source.fetchSnapshots());
    assert.equal(calls.length, 1);
    assert.equal(snapshot.observedPlanIdentity, null);
    assert.equal(source.getBillingEvidence()?.class, 'unknown');
  });

  it('auth status の失敗は残量の取得結果を壊さず、課金だけ unknown（失敗理由は errors に記録）', async () => {
    const failures: Reply[] = [
      { exitCode: 1, stderr: LEAKY_STDERR },
      { stdout: 'not json' },
      stdoutOf({ loggedIn: 'yes' }),
      new Error(`spawn ${FAKE_PATH}`),
    ];
    for (const authReply of failures) {
      const { runner } = scriptedRunner({ stdout: streamJson(INIT_NONE, usageEvent(usageLimits())) }, authReply);
      const source = claudeSource(runner, { checkAuthStatus: true });
      const snapshots = await source.fetchSnapshots();
      const snapshot = only(snapshots);
      assertValid(snapshot);
      assert.equal(snapshot.windows.length, 3);
      assert.equal(snapshot.observedPlanIdentity, null);
      assert.ok(snapshot.errors.length > 0);
      assertNoLeak(snapshots);
      assert.equal(source.getBillingEvidence()?.class, 'unknown');
    }
  });

  it('API キー環境変数 / init の apiKeySource が none 以外なら paid-api', async () => {
    const env = scriptedRunner({ stdout: streamJson(INIT_NONE, usageEvent(usageLimits())) }, stdoutOf(AUTH_STATUS_OK));
    const viaEnv = claudeSource(env.runner, { checkAuthStatus: true, env: { ANTHROPIC_API_KEY: 'synthetic' } });
    await viaEnv.fetchSnapshots();
    assert.equal(viaEnv.getBillingEvidence()?.class, 'paid-api');
    assert.ok(!JSON.stringify(viaEnv.getBillingEvidence()).includes('synthetic'));

    const init = { ...INIT_NONE, apiKeySource: 'ANTHROPIC_API_KEY' };
    const src = scriptedRunner({ stdout: streamJson(init, usageEvent(usageLimits())) }, stdoutOf(AUTH_STATUS_OK));
    const viaInit = claudeSource(src.runner, { checkAuthStatus: true });
    await viaInit.fetchSnapshots();
    assert.equal(viaInit.getBillingEvidence()?.class, 'paid-api');
  });

  it('H2: init の apiKeySource 未観測（テキスト出力等）は subscription-verified にしない', async () => {
    const { runner } = scriptedRunner({ stdout: TEXT_USAGE }, stdoutOf(AUTH_STATUS_OK));
    const source = claudeSource(runner, { checkAuthStatus: true });
    assertValid(only(await source.fetchSnapshots()));
    assert.equal(source.getBillingEvidence()?.class, 'unknown');
    assert.ok(source.getBillingEvidence()?.evidence.includes('api-key-source-not-observed'));
  });

  it('H2: init に none と API キー系が混在したら paid-api（none で上書きしない）', async () => {
    for (const events of [
      [INIT_NONE, { ...INIT_NONE, apiKeySource: 'env' }],
      [{ ...INIT_NONE, apiKeySource: 'env' }, INIT_NONE],
    ]) {
      const { runner } = scriptedRunner({ stdout: streamJson(...events, usageEvent(usageLimits())) }, stdoutOf(AUTH_STATUS_OK));
      const source = claudeSource(runner, { checkAuthStatus: true });
      assertValid(only(await source.fetchSnapshots()));
      assert.equal(source.getBillingEvidence()?.class, 'paid-api');
    }
  });

  it('H2: /usage の数値異常（invalid）でも API キー証拠を失わず、サブスク確認にもならない', async () => {
    const badLimits = usageLimits({ scoped: null });
    badLimits[0] = { ...badLimits[0], percent: 105 };

    // API キー系の init 証拠 + 数値異常 → paid-api を保持。
    const keyed = scriptedRunner({ stdout: streamJson({ ...INIT_NONE, apiKeySource: 'ANTHROPIC_API_KEY' }, usageEvent(badLimits)) }, stdoutOf(AUTH_STATUS_OK));
    const keyedSource = claudeSource(keyed.runner, { checkAuthStatus: true });
    assertInvalid(only(await keyedSource.fetchSnapshots()));
    assert.equal(keyedSource.getBillingEvidence()?.class, 'paid-api');

    // none + 矛盾する API キー証拠 + 数値異常 → paid-api。
    const mixed = scriptedRunner({ stdout: streamJson(INIT_NONE, { ...INIT_NONE, apiKeySource: 'config' }, usageEvent(badLimits)) }, stdoutOf(AUTH_STATUS_OK));
    const mixedSource = claudeSource(mixed.runner, { checkAuthStatus: true });
    assertInvalid(only(await mixedSource.fetchSnapshots()));
    assert.equal(mixedSource.getBillingEvidence()?.class, 'paid-api');

    // 証拠がサブスクのみ + 数値異常 → verified にしない（unknown）。
    const clean = scriptedRunner({ stdout: streamJson(INIT_NONE, usageEvent(badLimits)) }, stdoutOf(AUTH_STATUS_OK));
    const cleanSource = claudeSource(clean.runner, { checkAuthStatus: true });
    assertInvalid(only(await cleanSource.fetchSnapshots()));
    assert.equal(cleanSource.getBillingEvidence()?.class, 'unknown');

    // 環境変数の API キー + 数値異常 → paid-api。
    const envRun = scriptedRunner({ stdout: streamJson(INIT_NONE, usageEvent(badLimits)) }, stdoutOf(AUTH_STATUS_OK));
    const envSource = claudeSource(envRun.runner, { checkAuthStatus: true, env: { ANTHROPIC_API_KEY: 'synthetic' } });
    assertInvalid(only(await envSource.fetchSnapshots()));
    assert.equal(envSource.getBillingEvidence()?.class, 'paid-api');
  });

  it('H2: 使用量レポートの形式崩れ（レポートなし）でも init の API キー証拠は paid-api として残る', async () => {
    const { runner } = scriptedRunner({ stdout: streamJson({ ...INIT_NONE, apiKeySource: 'env' }, { type: 'result', subtype: 'success' }) });
    const source = claudeSource(runner);
    assertInvalid(only(await source.fetchSnapshots()));
    assert.equal(source.getBillingEvidence()?.class, 'paid-api');
  });

  it('classifyClaudeBilling: subscription / paid-api / unknown を安全側に分類する', () => {
    const base = { authStatus: { loggedIn: true, authMethod: 'claude.ai', subscriptionType: 'max' }, initApiKeySource: 'none', env: {}, observedAt: OBSERVED_AT };
    assert.equal(classifyClaudeBilling(base).class, 'subscription-verified');
    assert.ok(BillingEvidenceSchema.safeParse(classifyClaudeBilling(base)).success);
    // 既定は requireApiKeySourceNone: true。apiKeySource 未観測は subscription-verified にしない。
    assert.equal(classifyClaudeBilling({ ...base, initApiKeySource: null }).class, 'unknown');
    assert.deepEqual(classifyClaudeBilling({ ...base, initApiKeySource: null }).evidence, ['api-key-source-not-observed']);
    assert.equal(classifyClaudeBilling({ ...base, initApiKeySource: undefined }).class, 'unknown');
    assert.equal(classifyClaudeBilling({ ...base, initApiKeySource: null, initApiKeySources: [] }).class, 'unknown');
    // 明示的な緩和（false）でのみ未観測を許容する。
    const relaxed = classifyClaudeBilling({ ...base, initApiKeySource: null, requireApiKeySourceNone: false });
    assert.equal(relaxed.class, 'subscription-verified');
    assert.ok(relaxed.evidence.includes('api-key-source-not-observed'));
    // none と API キー系の混在（矛盾）・API キー系のみは paid-api。none を後勝ちにして verified にしない。
    for (const sources of [['none', 'ANTHROPIC_API_KEY'], ['ANTHROPIC_API_KEY', 'none'], ['env'], ['config', 'none', 'none'], ['unrecognized']]) {
      for (const requireApiKeySourceNone of [true, false]) {
        const evidence = classifyClaudeBilling({ ...base, initApiKeySource: null, initApiKeySources: sources, requireApiKeySourceNone });
        assert.equal(evidence.class, 'paid-api', JSON.stringify(sources));
      }
    }
    assert.ok(classifyClaudeBilling({ ...base, initApiKeySource: null, initApiKeySources: ['none', 'env'] }).evidence.includes('api-key-source-contradictory'));
    assert.equal(classifyClaudeBilling({ ...base, initApiKeySource: null, initApiKeySources: ['none', 'none'] }).class, 'subscription-verified');
    assert.equal(classifyClaudeBilling({ ...base, authStatus: { ...base.authStatus, authMethod: 'CLAUDE.AI' } }).class, 'subscription-verified');

    // paid-api
    assert.equal(classifyClaudeBilling({ ...base, env: { ANTHROPIC_API_KEY: 'x' } }).class, 'paid-api');
    assert.equal(classifyClaudeBilling({ ...base, env: { CLAUDE_CODE_USE_BEDROCK: '1' } }).class, 'paid-api');
    assert.equal(classifyClaudeBilling({ ...base, initApiKeySource: 'ANTHROPIC_API_KEY' }).class, 'paid-api');
    assert.equal(classifyClaudeBilling({ ...base, authStatus: { ...base.authStatus, authMethod: 'api_key' } }).class, 'paid-api');
    assert.equal(classifyClaudeBilling({ ...base, authStatus: { ...base.authStatus, authMethod: 'console' } }).class, 'paid-api');
    assert.equal(classifyClaudeBilling({ ...base, authStatus: null, env: { ANTHROPIC_API_KEY: 'x' } }).class, 'paid-api');

    // unknown
    assert.equal(classifyClaudeBilling({ ...base, authStatus: null }).class, 'unknown');
    assert.equal(classifyClaudeBilling({ ...base, authStatus: { ...base.authStatus, loggedIn: false } }).class, 'unknown');
    assert.equal(classifyClaudeBilling({ ...base, authStatus: { ...base.authStatus, loggedIn: null } }).class, 'unknown');
    assert.equal(classifyClaudeBilling({ ...base, authStatus: { ...base.authStatus, authMethod: null } }).class, 'unknown');
    assert.equal(classifyClaudeBilling({ ...base, authStatus: { ...base.authStatus, authMethod: 'sso-new-method' } }).class, 'unknown');
    assert.equal(classifyClaudeBilling({ ...base, authStatus: { ...base.authStatus, subscriptionType: '' } }).class, 'unknown');
    assert.equal(classifyClaudeBilling({ ...base, authStatus: { ...base.authStatus, subscriptionType: null } }).class, 'unknown');
    assert.equal(classifyClaudeBilling({ ...base, requireApiKeySourceNone: true }).class, 'subscription-verified');
    assert.equal(
      classifyClaudeBilling({ ...base, authStatus: { ...base.authStatus, authMethod: 'custom-sso' }, subscriptionAuthMethods: ['custom-sso'] }).class,
      'subscription-verified',
    );
  });

  it('usage が失敗した場合も API キー環境は paid-api、それ以外は unknown', async () => {
    const paid = claudeSource(scriptedRunner({ exitCode: 1 }).runner, { env: { ANTHROPIC_API_KEY: 'synthetic' } });
    await paid.fetchSnapshots();
    assert.equal(paid.getBillingEvidence()?.class, 'paid-api');
    const plain = claudeSource(scriptedRunner({ exitCode: 1 }).runner);
    await plain.fetchSnapshots();
    assert.equal(plain.getBillingEvidence()?.class, 'unknown');
  });

  it('poolId が空ならコンストラクタで拒否する', () => {
    assert.throws(() => new ClaudeQuotaSource({ runner: scriptedRunner().runner, poolId: '' }), TypeError);
  });
});

describe('Issue #47 R3: Claude / Antigravity のスキーマ違反 errors も safeIssuePath（ルートスキーマ付き）でパスを要約する', () => {
  it('Claude の rate_limit_event: ルート不正は (root)、入れ子は固定フィールド名と添字だけ', () => {
    const root = parseClaudeRateLimitEvent('not an object', { poolId: 'pool_claude', now });
    assertInvalid(root);
    assert.deepEqual(root.errors, ['unexpected rate limit event shape ((root):invalid_type)']);
    const nested = parseClaudeRateLimitEvent(
      { type: 'rate_limit_event', rate_limit_info: { unifiedWindows: { five_hour: { utilization: 'x' }, [FAKE_EMAIL]: 1 } } },
      { poolId: 'pool_claude', now },
    );
    assertInvalid(nested);
    assert.deepEqual(nested.errors, ['unexpected rate limit event shape (rate_limit_info.unifiedWindows.five_hour.utilization:invalid_type)']);
  });

  it('Claude の /usage: 配列内の不正は limits.<添字>.<固定名>', async () => {
    const { runner } = scriptedRunner({ stdout: streamJson(usageEvent([{ kind: 'session', percent: 'x' }])) });
    const snapshot = only(await claudeSource(runner).fetchSnapshots());
    assertInvalid(snapshot);
    assert.deepEqual(snapshot.errors, ['unexpected usage report shape (limits.0.percent:invalid_type)']);
  });

  it('Antigravity の応答: ルート不正は (root)、入れ子は固定フィールド名だけ', async () => {
    const root = (await agySource(scriptedRunner(stdoutOf('x')).runner).fetchSnapshots())[0] as PoolSnapshot;
    assertInvalid(root);
    assert.ok(root.errors.includes('unexpected response shape ((root):invalid_type)'), root.errors.join('|'));
    const nested = (await agySource(scriptedRunner(stdoutOf({ command: { data: { groups: 'x' } } })).runner).fetchSnapshots())[0] as PoolSnapshot;
    assertInvalid(nested);
    assert.ok(nested.errors.includes('unexpected response shape (command.data.groups:invalid_type)'), nested.errors.join('|'));
  });
});

describe('parseClaudeRateLimitEvent', () => {
  function rateLimitEvent(unifiedWindows: Record<string, unknown>, extra: Record<string, unknown> = {}) {
    return {
      type: 'rate_limit_event',
      rate_limit_info: {
        status: 'allowed',
        resetsAt: 1797549600,
        rateLimitType: 'five_hour',
        overageStatus: 'rejected',
        isUsingOverage: false,
        unifiedWindows,
        ...extra,
      },
      uuid: 'synthetic-uuid',
    };
  }
  const options = { poolId: 'pool_claude', now };

  it('five_hour / seven_day（utilization 0–1）を session / weekly_all の partial スナップショットにする', () => {
    const snapshot = parseClaudeRateLimitEvent(
      rateLimitEvent({
        five_hour: { utilization: 0.02, resetsAt: 1797549600, status: 'allowed' },
        seven_day: { utilization: 0.1, resetsAt: 1797631200, status: 'allowed' },
      }),
      { ...options, observedPlanIdentity: 'max' },
    );
    assertValid(snapshot);
    assert.equal(snapshot.completeness, 'partial', 'weekly_scoped 等を消さないため partial を明示');
    assert.equal(snapshot.source, 'claude-rate-limit-event');
    assert.equal(snapshot.poolId, 'pool_claude');
    assert.equal(snapshot.observedPlanIdentity, 'max');
    assert.deepEqual(snapshot.windows.map((w) => w.windowId).sort(), ['session', 'weekly_all']);
    const session = windowOf(snapshot, 'session');
    assert.equal(session.remainingPercent, 98);
    assert.equal(session.resetsAt, new Date(1797549600 * 1000).toISOString());
    assert.equal(session.source, 'claude-rate-limit-event');
    assert.equal(session.scope, 'account');
    assert.equal(windowOf(snapshot, 'weekly_all').remainingPercent, 90);
    assert.ok(snapshot.windows.every((w) => w.scope === 'account'), 'モデル固有窓は生成しない');
  });

  it('報告された窓だけを含める（未報告の窓を補完しない）', () => {
    const snapshot = parseClaudeRateLimitEvent(rateLimitEvent({ five_hour: { utilization: 0.5 } }), options);
    assertValid(snapshot);
    assert.equal(snapshot.completeness, 'partial');
    assert.deepEqual(snapshot.windows.map((w) => w.windowId), ['session']);
    assert.equal(windowOf(snapshot, 'session').resetsAt, null);
  });

  it('浮動小数点の誤差を丸める（0.07 → 残量 93、境界 0 / 1 はそのまま）', () => {
    const snapshot = parseClaudeRateLimitEvent(
      rateLimitEvent({ five_hour: { utilization: 0.07 }, seven_day: { utilization: 1 } }),
      options,
    );
    assert.equal(windowOf(snapshot, 'session').remainingPercent, 93);
    assert.equal(windowOf(snapshot, 'weekly_all').remainingPercent, 0);
    const zero = parseClaudeRateLimitEvent(rateLimitEvent({ five_hour: { utilization: 0 } }), options);
    assert.equal(windowOf(zero, 'session').remainingPercent, 100);
  });

  it('範囲外・非有限・型不正の utilization は invalid（クランプしない）', () => {
    for (const bad of [1.5, -0.1, 2, '0.5', null, Number.NaN, Number.POSITIVE_INFINITY, undefined]) {
      const snapshot = parseClaudeRateLimitEvent(rateLimitEvent({ five_hour: { utilization: bad } }), options);
      assertInvalid(snapshot);
    }
    // 片方が正常でも、もう片方が壊れていればスナップショット全体を invalid にする。
    assertInvalid(parseClaudeRateLimitEvent(rateLimitEvent({ five_hour: { utilization: 0.1 }, seven_day: { utilization: 3 } }), options));
  });

  it('形式違い（type 違い・窓なし・オブジェクト以外・resetsAt 不正）は invalid で、例外を投げない', () => {
    const inputs: unknown[] = [
      null,
      undefined,
      'rate_limit_event',
      42,
      [],
      {},
      { type: 'system' },
      { type: 'rate_limit_event' },
      { type: 'rate_limit_event', rate_limit_info: {} },
      rateLimitEvent({}),
      rateLimitEvent({ unknown_window: { utilization: 0.1 } }),
      rateLimitEvent({ five_hour: { utilization: 0.1, resetsAt: -1 } }),
      rateLimitEvent({ five_hour: { utilization: 0.1, resetsAt: Number.NaN } }),
      rateLimitEvent({ five_hour: { utilization: 0.1, resetsAt: 1e20 } }),
    ];
    for (const input of inputs) {
      assertInvalid(parseClaudeRateLimitEvent(input, options));
    }
  });

  it('不適切な observedPlanIdentity は載せない', () => {
    const snapshot = parseClaudeRateLimitEvent(rateLimitEvent({ five_hour: { utilization: 0.1 } }), {
      ...options,
      observedPlanIdentity: `plan ${FAKE_EMAIL}`,
    });
    assert.equal(snapshot.observedPlanIdentity, null);
    assertNoLeak([snapshot]);
  });

  it('planEpoch を窓とスナップショットへ反映する', () => {
    const snapshot = parseClaudeRateLimitEvent(rateLimitEvent({ five_hour: { utilization: 0.1 } }), { ...options, planEpoch: 3 });
    assert.equal(snapshot.planEpoch, 3);
    assert.ok(snapshot.windows.every((w) => w.planEpoch === 3));
  });
});

// ---------------------------------------------------------------------------
// 公開口（barrel）
// ---------------------------------------------------------------------------

describe('adapters index', () => {
  it('3 つのアダプターと課金判定ヘルパーを再公開する', () => {
    for (const name of [
      'AntigravityQuotaSource',
      'classifyAntigravityBilling',
      'CodexQuotaSource',
      'classifyCodexBilling',
      'ClaudeQuotaSource',
      'classifyClaudeBilling',
      'parseClaudeRateLimitEvent',
    ]) {
      assert.equal(typeof (adapters as Record<string, unknown>)[name], 'function', name);
    }
  });

  it('sourceId は経路ごとに固定で、スナップショットの source と一致する', async () => {
    const { runner } = scriptedRunner(stdoutOf(agyFixture([GROUP_ALPHA])));
    const agy = agySource(runner, { groups: [AGY_BINDINGS[0]] });
    assert.equal(agy.sourceId, 'agy-usage');
    assert.equal(only(await agy.fetchSnapshots()).source, agy.sourceId);

    const codex = codexSource(scriptedRunner({ stdout: codexStdout(codexReadResult()) }).runner);
    assert.equal(codex.sourceId, 'codex-app-server');
    assert.equal(only(await codex.fetchSnapshots()).source, codex.sourceId);

    const claude = claudeSource(scriptedRunner({ stdout: TEXT_USAGE }).runner);
    assert.equal(claude.sourceId, 'claude-usage-cmd');
    assert.equal(only(await claude.fetchSnapshots()).source, claude.sourceId);
  });
});
