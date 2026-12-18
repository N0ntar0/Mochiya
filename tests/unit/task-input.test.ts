/**
 * AO-019 単体テスト: タスクファイル → 整合した plan / packet の組み立て（`src/cli/task-input.ts`）と、Git 状態のパース。
 *
 * - 共通値（目的・taskId・基準コミット・パス境界）が計画とパケットで必ず一致する（単一の出所）
 * - 呼び出しごとに taskId / 冪等キーが新しく採番される（同じタスクファイルを何度使っても衝突しない）
 * - 見積り省略時は数値を作らず「不明」を明示する・宣言したプールはモデル設定で検証する
 * - タスクファイルの検証エラーは固定文言で、入力値（秘密値を含む）を表示しない
 *
 * 実 LLM・実 CLI・ネットワークは使わない。値はすべて匿名の合成値。
 * 実行: node --test tests/unit/task-input.test.ts
 */
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { describe, it } from 'node:test';
import { fileURLToPath } from 'node:url';
import { parse as parseYaml } from 'yaml';
import { parsePorcelainPaths } from '../../src/cli/task-environment.ts';
import { TaskInputError, buildRunInput, generateTaskId, parseTaskFile } from '../../src/cli/task-input.ts';
import type { BuildRunInputOptions } from '../../src/cli/task-input.ts';
import { TaskAnalysisSchema, TaskPacketSchema } from '../../src/core/contracts/schemas.ts';
import type { ExecutionEnvironment } from '../../src/core/contracts/schemas.ts';

const repoRoot = resolve(dirname(fileURLToPath(import.meta.url)), '..', '..');
const NOW = new Date('2026-12-18T00:00:00.000Z');
const BASE = 'a'.repeat(40);

function environment(over: Partial<ExecutionEnvironment> = {}): ExecutionEnvironment {
  return {
    isGitRepo: true,
    hasInitialCommit: true,
    baseCommit: BASE,
    dirty: false,
    dirtyPaths: [],
    inProgressOperation: null,
    worktreeAvailable: true,
    freeChildSlots: 2,
    maxChildConcurrency: 2,
    observedAt: NOW.toISOString(),
    ...over,
  };
}

function options(over: Partial<BuildRunInputOptions> = {}): BuildRunInputOptions {
  return { environment: environment(), poolIds: ['pool-a', 'pool-b'], now: NOW, ...over };
}

/** 必須項目だけの最小のタスクファイル。 */
function minimalTask(over: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    objective: 'Add a small helper function',
    kind: 'feature',
    allowedPaths: ['src/example'],
    acceptanceCriteria: ['tests pass'],
    risk: 'normal',
    complexity: 1,
    implementationLoad: 1,
    ...over,
  };
}

function rejection(raw: unknown): string {
  try {
    parseTaskFile(raw);
  } catch (error) {
    assert.ok(error instanceof TaskInputError, `expected TaskInputError, got ${String(error)}`);
    return error.message;
  }
  assert.fail('expected the task file to be rejected');
}

describe('タスクファイルの検証', () => {
  it('必須項目だけの最小入力を受け付ける', () => {
    const task = parseTaskFile(minimalTask());
    assert.equal(task.objective, 'Add a small helper function');
  });

  it('スコア・リスクは数値/文字列でもオブジェクトでも書ける', () => {
    const task = parseTaskFile(
      minimalTask({
        risk: { level: 'high', floorReasons: ['touches auth'] },
        complexity: { score: 4, rationale: 'many moving parts', confidence: 'low' },
        implementationLoad: 3,
      }),
    );
    const { plan } = buildRunInput(task, options());
    assert.deepEqual(plan.analysis.risk, { level: 'high', floorReasons: ['touches auth'] });
    assert.deepEqual(plan.analysis.complexity, { score: 4, rationale: 'many moving parts', confidence: 'low' });
    assert.equal(plan.analysis.implementationLoad.score, 3);
  });

  const invalidCases: Array<[string, Record<string, unknown>, RegExp]> = [
    ['未知のキー', { unexpected: 1 }, /unrecognized_keys/],
    ['受入条件が空', { acceptanceCriteria: [] }, /acceptanceCriteria:too_small/],
    ['allowedPaths が空', { allowedPaths: [] }, /allowedPaths:too_small/],
    ['リポジトリ外へ出るパス', { allowedPaths: ['../outside'] }, /allowedPaths\.0:must be a repo-relative path/],
    ['絶対パス', { allowedPaths: ['/etc'] }, /allowedPaths\.0:must be a repo-relative path/],
    ['allowedPaths と readOnlyPaths の重なり', { readOnlyPaths: ['src'] }, /allowedPaths\.0:allowedPaths overlaps readOnlyPaths/],
    ['allowedPaths と excludedPaths の重なり', { excludedPaths: ['src/example/private'], allowedPaths: ['src/example/private/a'] }, /overlaps excludedPaths/],
    ['modifier plan は書込みタスクでは使えない', { modifier: 'plan' }, /modifier:invalid_enum_value/],
    ['modifier review は書込みタスクでは使えない', { modifier: 'review' }, /modifier:invalid_enum_value/],
    ['スコアの範囲外', { complexity: 9 }, /complexity:invalid_union/],
    ['見積りの low > high', { estimatedDemand: [{ poolId: 'pool-a', low: 5, high: 1 }] }, /require low <= high/],
  ];
  for (const [label, over, pattern] of invalidCases) {
    it(`不正な入力を固定文言で拒否する: ${label}`, () => {
      assert.match(rejection(minimalTask(over)), pattern);
    });
  }

  it('ルートがオブジェクトでなければ拒否する', () => {
    assert.match(rejection(['x']), /^task file is invalid: \(root\):invalid_type$/);
    assert.match(rejection(null), /^task file is invalid: \(root\):invalid_type$/);
  });

  it('エラー文言に入力値を含めない（値の誤り・未知キーでも）', () => {
    const marker = 'VALUEMARKER0123456789abcdef';
    for (const raw of [minimalTask({ kind: marker }), minimalTask({ [marker]: 1 }), minimalTask({ allowedPaths: [`../${marker}`] }), minimalTask({ modifier: marker })]) {
      assert.ok(!rejection(raw).includes(marker), 'error must not echo input values');
    }
  });

  it('Issue #47: パスは safeIssuePath 経由。タスクファイル固有のフィールド名は残り、未知キー・固定名と同名のキーは出さない', () => {
    assert.match(rejection(minimalTask({ refreshQuota: 'yes' })), /(^|[ ,])refreshQuota:invalid_type/);
    const marker = 'zzIssue47SentinelKey';
    for (const raw of [minimalTask({ [marker]: 1, objective: 1 }), minimalTask({ risk: { [marker]: 1, level: 'bogus' } })]) {
      assert.ok(!rejection(raw).includes(marker), rejection(raw));
    }
  });

  it('秘密値らしい文字列を含むタスクは、値を出さずに拒否する', () => {
    const secret = 'sk-ant-api03-SYNTHETICTOKEN0123456789abcdef';
    const message = rejection(minimalTask({ constraints: [`use ${secret} for the call`] }));
    assert.equal(message, 'task file contains a secret-like value');
    assert.ok(!message.includes(secret));
  });
});

describe('plan / packet の組み立て', () => {
  it('目的・taskId・基準コミット・パス境界が計画とパケットで一致する（単一の出所）', () => {
    const task = parseTaskFile(
      minimalTask({
        allowedPaths: ['src/example', 'tests/example', './src/example'],
        readOnlyPaths: ['docs'],
        excludedPaths: ['secrets'],
        constraints: ['no new dependencies'],
        requiredChecks: ['npm test'],
      }),
    );
    const { plan, packet } = buildRunInput(task, options());
    assert.equal(packet.objective, plan.analysis.objective);
    assert.equal(packet.taskId, plan.analysis.taskId);
    assert.equal(packet.baseCommit, plan.environment.baseCommit);
    assert.equal(packet.baseCommit, BASE);
    assert.deepEqual(packet.allowedPaths, plan.analysis.scope.allowedPaths);
    assert.deepEqual(packet.readOnlyPaths, plan.analysis.scope.readOnlyPaths);
    assert.deepEqual(packet.excludedPaths, plan.analysis.scope.excludedPaths);
    assert.deepEqual(packet.acceptanceCriteria, plan.analysis.acceptanceCriteria);
    // 正規化（`./` の除去・重複の除去）
    assert.deepEqual(packet.allowedPaths, ['src/example', 'tests/example']);
    assert.deepEqual(packet.constraints, ['no new dependencies']);
    assert.deepEqual(packet.requiredChecks, ['npm test']);
  });

  it('パケットは再委譲・デプロイ・push を許可せず、引き継ぎは空', () => {
    const { packet } = buildRunInput(parseTaskFile(minimalTask()), options());
    assert.deepEqual(packet.permissions, { delegate: false, deploy: false, push: false });
    assert.deepEqual(packet.handoff, { decisions: [], changedFiles: [], testResults: [], unresolved: [] });
  });

  it('生成した値は既存のスキーマ（TaskAnalysis / TaskPacket）を通る', () => {
    const { plan, packet } = buildRunInput(parseTaskFile(minimalTask({ specRef: 'Issue #28' })), options());
    assert.ok(TaskAnalysisSchema.safeParse(plan.analysis).success);
    assert.ok(TaskPacketSchema.safeParse(packet).success);
    assert.equal(plan.analysis.specRef, 'Issue #28');
    assert.equal(packet.specRef, 'Issue #28');
  });

  it('Git 未初期化（基準コミットなし）でも、計画とパケットの baseCommit は一致して null になる', () => {
    const env = environment({ isGitRepo: false, hasInitialCommit: false, baseCommit: null, worktreeAvailable: false });
    const { plan, packet } = buildRunInput(parseTaskFile(minimalTask()), options({ environment: env }));
    assert.equal(plan.environment.baseCommit, null);
    assert.equal(packet.baseCommit, null);
  });

  it('呼び出しごとに taskId と冪等キーが新しく採番される（同じタスクファイルでも衝突しない）', () => {
    const task = parseTaskFile(minimalTask());
    const ids = new Set<string>();
    const keys = new Set<string>();
    for (let i = 0; i < 50; i += 1) {
      const built = buildRunInput(task, options());
      ids.add(built.plan.analysis.taskId);
      keys.add(built.idempotencyKey);
    }
    assert.equal(ids.size, 50);
    assert.equal(keys.size, 50);
  });

  it('見積りを省略すると、数値を作らずモデル設定の全プールを「不明」として明示する', () => {
    const { plan } = buildRunInput(parseTaskFile(minimalTask()), options());
    const demand = plan.analysis.estimatedDemand;
    assert.deepEqual(demand.entries.map((e) => e.poolId), ['pool-a', 'pool-b']);
    for (const entry of demand.entries) {
      assert.equal(entry.unit, 'unknown');
      assert.equal(entry.basis, 'unknown');
      assert.equal(entry.low, undefined);
      assert.equal(entry.high, undefined);
    }
    assert.deepEqual(demand.totalUpperByPool, { 'pool-a': null, 'pool-b': null });
  });

  it('見積りの省略でモデル設定にプールが無ければ拒否する', () => {
    assert.throws(() => buildRunInput(parseTaskFile(minimalTask()), options({ poolIds: [] })), /defines no usage pools/);
  });

  it('宣言した見積りは親の分析消費として記録し、プール別の上側の合計を計算する', () => {
    const task = parseTaskFile(
      minimalTask({
        estimatedDemand: [
          { poolId: 'pool-a', low: 1, high: 3 },
          { poolId: 'pool-a', low: 0.5, high: 1.5, uncertainty: 'low' },
        ],
        estimatedWallClockMinutes: { low: 5, high: 20 },
      }),
    );
    const { plan } = buildRunInput(task, options());
    const demand = plan.analysis.estimatedDemand;
    assert.equal(demand.entries.length, 2);
    assert.ok(demand.entries.every((e) => e.role === 'parent-analysis' && e.unit === 'window-percent' && e.basis === 'heuristic'));
    assert.equal(demand.entries[0]?.uncertainty, 'medium');
    assert.equal(demand.entries[1]?.uncertainty, 'low');
    assert.deepEqual(demand.totalUpperByPool, { 'pool-a': 4.5 });
    assert.deepEqual(demand.estimatedWallClockMinutes, { low: 5, high: 20 });
  });

  it('モデル設定に無いプール ID の見積りは固定文言で拒否する', () => {
    const task = parseTaskFile(minimalTask({ estimatedDemand: [{ poolId: 'pool-typo', low: 1, high: 2 }] }));
    assert.throws(() => buildRunInput(task, options()), /estimatedDemand\.0\.poolId:unknown-pool/);
  });

  it('modifier は計画の引数へそのまま渡り、省略時は含めない', () => {
    const plain = buildRunInput(parseTaskFile(minimalTask()), options()).plan;
    assert.equal('modifier' in plain, false);
    const withModifier = buildRunInput(parseTaskFile(minimalTask({ modifier: 'economy' })), options()).plan;
    assert.equal(withModifier.modifier, 'economy');
  });

  it('refreshQuota を省略すると true になる（AO-021）', () => {
    const plan = buildRunInput(parseTaskFile(minimalTask()), options()).plan;
    assert.equal(plan.refreshQuota, true);
  });

  it('refreshQuota: true はそのまま true', () => {
    const plan = buildRunInput(parseTaskFile(minimalTask({ refreshQuota: true })), options()).plan;
    assert.equal(plan.refreshQuota, true);
  });

  it('refreshQuota: false は明示したとおり false のまま', () => {
    const plan = buildRunInput(parseTaskFile(minimalTask({ refreshQuota: false })), options()).plan;
    assert.equal(plan.refreshQuota, false);
  });

  it('repo は論理名（省略時は固定の論理名）で、絶対パスを入れない', () => {
    assert.equal(buildRunInput(parseTaskFile(minimalTask()), options()).plan.analysis.scope.repo, 'local-repo');
    assert.equal(buildRunInput(parseTaskFile(minimalTask({ repo: 'sample-repo' })), options()).plan.analysis.scope.repo, 'sample-repo');
  });
});

describe('taskId の採番', () => {
  const fixed = (): string => 'deadbeef';

  it('英数字のスラッグ + 時刻 + 乱数', () => {
    assert.equal(generateTaskId('Add a small helper function!', NOW, fixed), 'add-a-small-helper-function-20261218000000-deadbeef');
  });

  it('英数字を含まない目的（日本語など）は task にフォールバックする', () => {
    assert.equal(generateTaskId('小さな関数を追加する', NOW, fixed), 'task-20261218000000-deadbeef');
  });

  it('長い目的はスラッグを切り詰める', () => {
    const id = generateTaskId('x'.repeat(300), NOW, fixed);
    assert.ok(id.length <= 80, id);
    assert.match(id, /^x+-20261218000000-deadbeef$/);
  });

  it('永続化される識別子の許可文字を満たす', () => {
    for (const objective of ['Fix: a/b\\c "quote" $(cmd)', '  leading and trailing  ', '../../etc/passwd', 'ünïcödé text']) {
      assert.match(generateTaskId(objective, NOW), /^[A-Za-z0-9][A-Za-z0-9._:-]*$/);
    }
  });
});

describe('git status --porcelain=v1 -z のパース', () => {
  it('変更・未追跡・削除のパスを取り出す', () => {
    assert.deepEqual(parsePorcelainPaths(' M src/a.ts\0?? notes/\0 D old.txt\0A  new file.txt\0'), ['src/a.ts', 'notes/', 'old.txt', 'new file.txt']);
  });

  it('リネーム・コピーは新旧両方のパスを含める', () => {
    assert.deepEqual(parsePorcelainPaths('R  new.ts\0old.ts\0 M other.ts\0C  copy.ts\0orig.ts\0'), ['new.ts', 'old.ts', 'other.ts', 'copy.ts', 'orig.ts']);
  });

  it('空の出力は空配列', () => {
    assert.deepEqual(parsePorcelainPaths(''), []);
  });
});

describe('ガイドの記載例', () => {
  it('docs/manual/task-input-guide.md のタスクファイル例は、そのまま検証と組み立てを通る', () => {
    const guide = readFileSync(join(repoRoot, 'docs', 'manual', 'task-input-guide.md'), 'utf8');
    const section = guide.slice(guide.indexOf('## タスクファイルの形'));
    const block = /```yaml\n([\s\S]*?)```/.exec(section)?.[1];
    assert.ok(block !== undefined, 'yaml example not found');
    const task = parseTaskFile(parseYaml(block));
    const { plan, packet } = buildRunInput(task, options({ poolIds: ['example-pool'] }));
    assert.ok(TaskAnalysisSchema.safeParse(plan.analysis).success);
    assert.ok(TaskPacketSchema.safeParse(packet).success);
  });
});
