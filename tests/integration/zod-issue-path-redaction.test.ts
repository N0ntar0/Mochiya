/**
 * Issue #47 回帰テスト: Zod issue パスに利用者のキー（z.record のキー・未知キー）を出さない。
 *
 * AO-014 で doctor の config チェックと `config migrate` に入れた `safeIssuePath()` を、他の出力・保存経路にも広げた。
 * - 永続化境界（`SqliteStorage` の Zod 検証）: 例外メッセージ・永続化テーブルにキーが残らない
 * - `scripts/validate-config.ts`: 標準エラー出力にキー名・Zod メッセージ（未知キー名や設定値を含みうる）が出ない
 * - `summarizeError`: `loadModelsConfig` などが投げる `ZodError` の `message`（issue 一覧の JSON）をそのまま出さない
 * - インストール台帳の検証理由
 * - `safeIssuePath` の `extraSchemas`（アダプタのローカルスキーマ用）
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
import type { DecisionRecord } from '../../src/core/contracts/schemas.ts';
import { summarizeError } from '../../src/core/redaction/redact.ts';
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
    assert.ok(thrown.message.includes(SENTINEL), 'ZodError.message 自体にはキーが含まれる（これが素通りしないことを確認する）');
    const summary = summarizeError(thrown);
    assert.equal(summary.name, 'ZodError');
    assert.ok(!summary.message.includes(SENTINEL), summary.message);
    assert.ok(!summary.message.includes(`suitabilityPriors.${COLLIDING}`), summary.message);
    assert.match(summary.message, /^schema validation failed \(profiles\.0\.suitabilityPriors\.<key>:custom, profiles\.0\.suitabilityPriors\.<key>:custom\)$/);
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

describe('safeIssuePath: extraSchemas（contracts/schemas.ts 外のローカルスキーマ）', () => {
  const Local = z.object({ outer: z.record(z.object({ inner: z.number() })), plain: z.object({ leaf: z.string() }) });

  it('渡さなければローカルのフィールド名は <key>（取りこぼしは出さない側）', () => {
    assert.equal(safeIssuePath(['outer', SENTINEL, 'inner']), '<key>.<key>.<key>');
  });

  it('渡すと固定フィールド名と添字は残し、record のキーは（固定名と同名でも）<key>', () => {
    assert.equal(safeIssuePath(['outer', SENTINEL, 'inner'], [Local]), 'outer.<key>.inner');
    assert.equal(safeIssuePath(['outer', 'inner', 'inner'], [Local]), 'outer.<key>.inner');
    assert.equal(safeIssuePath(['plain', 'leaf'], [Local]), 'plain.leaf');
    assert.equal(safeIssuePath(['plain', SENTINEL], [Local]), 'plain.<key>');
    assert.equal(safeIssuePath([], [Local]), '(root)');
  });
});
