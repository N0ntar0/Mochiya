/**
 * AO-014: 設定の版検出・移行・後方互換テスト
 *
 * - 既知の改名（docs → documentation / chore → ops）、未知キーは推測せず報告、衝突は未解決
 * - dry-run は何も書かない / `--write` は先にバックアップを取ってから原子的に書き換える
 * - 旧形式フィクスチャは移行後に現行スキーマで読める。現行のテンプレートは移行の対象外（変更なし）
 * - CLI `config migrate`（text / json / 終了コード）。CRLF・空白入りパス・コメント保持
 *
 * 実 LLM・ホーム配下には触れない（一時ディレクトリのみ）。
 * 実行: node --test tests/unit/config-migrate.test.ts
 */
import assert from 'node:assert/strict';
import { chmodSync, copyFileSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, readlinkSync, rmSync, statSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { after, describe, it } from 'node:test';
import { fileURLToPath } from 'node:url';
import { parseDocument } from 'yaml';
import { runCli } from '../../src/cli/index.ts';
import type { CliWriter } from '../../src/cli/index.ts';
import { loadModelsConfig, loadPolicyConfig } from '../../src/core/config/loader.ts';
import { NotRegularFileError, backupFile, migrateConfigFile, migrateConfigText, summarizeMigration, writeFileAtomic, SUITABILITY_PRIOR_RENAMES } from '../../src/core/config/migrate.ts';

const repoRoot = resolve(dirname(fileURLToPath(import.meta.url)), '..', '..');
const fixture = (name: string): string => join(repoRoot, 'tests', 'fixtures', 'config', name);
const template = (name: string): string => join(repoRoot, 'config', name);
const NOW = (): Date => new Date('2026-12-19T03:15:00.000Z');

const tempRoot = mkdtempSync(join(tmpdir(), 'mochiya ao014 migrate '));
after(() => rmSync(tempRoot, { recursive: true, force: true }));
let seq = 0;
function tempDir(label: string): string {
  seq += 1;
  const dir = join(tempRoot, `${label} ${seq}`);
  mkdirSync(dir, { recursive: true });
  return dir;
}

class Capture implements CliWriter {
  text = '';
  write(chunk: string): boolean {
    this.text += chunk;
    return true;
  }
}

async function cli(argv: string[]): Promise<{ code: number; out: string; err: string }> {
  const out = new Capture();
  const err = new Capture();
  const code = await runCli(argv, { stdout: out, stderr: err, now: NOW });
  return { code, out: out.text, err: err.text };
}

describe('migrateConfigText: models', () => {
  it('現行のテンプレートは変更なし（版の追加のみが提案される。schemaVersion は任意で、無くても読める）', () => {
    const text = readFileSync(template('models.example.yaml'), 'utf8');
    const report = migrateConfigText('models', text);
    assert.deepEqual(
      report.changes.map((c) => c.rule),
      ['add-schema-version'],
    );
    assert.equal(report.versionSource, 'absent');
    assert.equal(report.fromVersion, null);
    assert.equal(report.toVersion, 1);
    assert.equal(report.valid, true);
    assert.deepEqual(report.unresolved, []);
    // 追加するのは先頭付近の 1 行だけ（他の行・コメント・インデントは 1 バイトも変わらない）
    const before = text.split('\n');
    const after = report.output.split('\n');
    assert.equal(after.length, before.length + 1);
    assert.deepEqual(
      after.filter((l) => l !== 'schemaVersion: 1'),
      before,
    );
    // 現行のテンプレート自体は loader の既存挙動のまま読める（schemaVersion は省略可）
    assert.doesNotThrow(() => loadModelsConfig(template('models.example.yaml')));
  });

  it('schemaVersion: 1 が既にあるファイルは変更なし・出力は入力と同一', () => {
    const text = `schemaVersion: 1\n${readFileSync(template('models.example.yaml'), 'utf8')}`;
    const report = migrateConfigText('models', text);
    assert.equal(report.versionSource, 'explicit');
    assert.equal(report.fromVersion, 1);
    assert.deepEqual(report.changes, []);
    assert.equal(report.needsMigration, false);
    assert.equal(report.ok, true);
    assert.equal(report.output, text);
  });

  it('既知の改名: docs → documentation / chore → ops。コメント・インデント・フロー記法はそのまま', () => {
    const text = readFileSync(fixture('legacy-models.yaml'), 'utf8');
    const report = migrateConfigText('models', text);
    assert.deepEqual(
      report.changes.map((c) => `${c.rule}:${c.path}`),
      ['add-schema-version:schemaVersion', 'rename-suitability-prior:profiles.3.suitabilityPriors.docs', 'rename-suitability-prior:profiles.3.suitabilityPriors.chore'],
    );
    assert.deepEqual(report.unresolved, []);
    assert.equal(report.valid, true);
    assert.equal(report.ok, true);
    assert.match(report.output, /suitabilityPriors: \{ ui: 65, documentation: 55, ops: 40 \}/);
    assert.deepEqual(SUITABILITY_PRIOR_RENAMES, { docs: 'documentation', chore: 'ops' });
    // 改名した 1 行と追加した 1 行以外は完全一致
    const before = text.split('\n');
    const after = report.output.split('\n');
    const diff = after.filter((l, i) => l !== before[i] && !(l === 'schemaVersion: 1'));
    assert.equal(after.length, before.length + 1);
    assert.equal(diff.length > 0, true);
    assert.equal(
      after.filter((l) => !before.includes(l)).sort().join('\n'),
      ['schemaVersion: 1', '    suitabilityPriors: { ui: 65, documentation: 55, ops: 40 }'].sort().join('\n'),
    );
  });

  it('旧形式フィクスチャは移行前は読めず、移行後は現行スキーマで読める（後方互換）', () => {
    const dir = tempDir('legacy');
    const file = join(dir, 'models.yaml');
    copyFileSync(fixture('legacy-models.yaml'), file);
    assert.throws(() => loadModelsConfig(file), /suitabilityPriors key must be a TaskKind|custom/);
    const result = migrateConfigFile('models', file, { write: true, now: NOW });
    assert.equal(result.written, true);
    assert.equal(result.ok, true);
    const migrated = loadModelsConfig(file);
    assert.equal(migrated.schemaVersion, 1);
    assert.deepEqual(migrated.profiles[3]?.suitabilityPriors, { ui: 65, documentation: 55, ops: 40 });
    // 2 回目は何も変更しない（冪等）
    const again = migrateConfigFile('models', file, { write: true, now: NOW });
    assert.equal(again.written, false);
    assert.equal(again.needsMigration, false);
  });

  it('未知の suitabilityPriors キー・未知のトップレベルキーは推測せず報告する（本文は変更しない）', () => {
    const text = readFileSync(template('models.example.yaml'), 'utf8').replace('suitabilityPriors: { ui: 65 }', 'suitabilityPriors: { ui: 65, ml: 30, Docs: 10 }') + 'extraSection: 1\n';
    const report = migrateConfigText('models', text);
    assert.deepEqual(
      report.unresolved.map((u) => `${u.rule}:${u.path}`).sort(),
      ['unknown-key:extraSection', 'unknown-task-kind:profiles.3.suitabilityPriors.Docs', 'unknown-task-kind:profiles.3.suitabilityPriors.ml'],
    );
    assert.ok(report.unresolved.every((u) => !u.blocking));
    assert.equal(report.valid, false);
    assert.equal(report.ok, false);
    assert.match(report.output, /\{ ui: 65, ml: 30, Docs: 10 \}/, '未知キーは書き換えない');
    assert.ok(!report.changes.some((c) => c.path.endsWith('.ml') || c.path.endsWith('.Docs')));
  });

  it('旧キーと新キーが両方ある場合は衝突として未解決にし、統合しない', () => {
    const text = readFileSync(template('models.example.yaml'), 'utf8').replace('suitabilityPriors: { ui: 65 }', 'suitabilityPriors: { docs: 10, documentation: 20 }');
    const report = migrateConfigText('models', text);
    assert.deepEqual(
      report.unresolved.map((u) => u.rule),
      ['rename-conflict'],
    );
    assert.ok(!report.changes.some((c) => c.rule === 'rename-suitability-prior'));
    assert.match(report.output, /\{ docs: 10, documentation: 20 \}/);
    assert.equal(report.ok, false);
  });

  it('引用符付きキーの改名は引用符を保つ', () => {
    const text = readFileSync(template('models.example.yaml'), 'utf8').replace('suitabilityPriors: { ui: 65 }', 'suitabilityPriors: { "docs": 10, \'chore\': 20 }');
    const report = migrateConfigText('models', text);
    assert.match(report.output, /\{ "documentation": 10, 'ops': 20 \}/);
    assert.equal(report.valid, true);
  });

  it('版の検出: 新しすぎる版・不正な版は blocking で、本文は変更しない', () => {
    const base = readFileSync(template('models.example.yaml'), 'utf8');
    for (const [version, rule] of [
      ['2', 'newer-version'],
      ['0', 'invalid-version'],
      ['"1"', 'invalid-version'],
      ['1.5', 'invalid-version'],
    ] as const) {
      const text = `schemaVersion: ${version}\n${base}`;
      const report = migrateConfigText('models', text);
      assert.equal(report.unresolved[0]?.rule, rule, version);
      assert.equal(report.unresolved[0]?.blocking, true);
      assert.deepEqual(report.changes, [], version);
      assert.equal(report.output, text);
      assert.equal(report.ok, false);
    }
    const newer = migrateConfigText('models', `schemaVersion: 7\n${base}`);
    assert.equal(newer.fromVersion, 7);
  });

  it('YAML 構文エラー・ルートがマッピングでない・フロー記法のルートは blocking で、値を報告に含めない', () => {
    const syntax = migrateConfigText('models', 'pools: [unterminated\n  - secret-token-value\n');
    assert.equal(syntax.unresolved[0]?.rule, 'invalid-yaml');
    assert.ok(!JSON.stringify(summarizeMigration(syntax)).includes('secret-token-value'), '報告（output を除く）に設定値を含めない');
    assert.equal(migrateConfigText('models', '- a\n- b\n').unresolved[0]?.rule, 'root-not-mapping');
    assert.equal(migrateConfigText('models', '{ pools: [] }\n').unresolved[0]?.rule, 'root-not-mapping');
    assert.equal(migrateConfigText('policy', '').unresolved[0]?.rule, 'root-not-mapping');
  });

  it('CRLF のファイルは CRLF のまま移行する（混在させない）', () => {
    const lf = readFileSync(fixture('legacy-models.yaml'), 'utf8');
    const crlf = lf.replace(/\n/g, '\r\n');
    const report = migrateConfigText('models', crlf);
    assert.equal(report.ok, true);
    assert.ok(report.output.includes('schemaVersion: 1\r\n'));
    assert.ok(!/[^\r]\n/.test(report.output), 'LF だけの行が混ざらない');
    assert.equal(report.output.replace(/\r\n/g, '\n'), migrateConfigText('models', lf).output);
  });

  it('ファイル先頭のコメントを分断せず、最初のキーの見出しコメントの前に版を入れる', () => {
    const report = migrateConfigText('models', readFileSync(template('models.example.yaml'), 'utf8'));
    const lines = report.output.split('\n');
    const at = lines.indexOf('schemaVersion: 1');
    assert.ok(at > 0);
    assert.match(lines[at + 1] ?? '', /^# ---- 使用量プール/);
    assert.equal(lines[at - 1], '');
  });
});

describe('migrateConfigText: policy', () => {
  it('現行の policies.yaml は変更なし', () => {
    const text = readFileSync(template('policies.yaml'), 'utf8');
    const report = migrateConfigText('policy', text);
    assert.equal(report.fromVersion, 1);
    assert.equal(report.needsMigration, false);
    assert.equal(report.ok, true);
    assert.equal(report.output, text);
  });

  it('policyVersion が無い旧形式は、現行版を書き足すと読める（書き足す前は読めない）', () => {
    const dir = tempDir('legacy policy');
    const file = join(dir, 'policies.yaml');
    copyFileSync(fixture('legacy-policies.yaml'), file);
    assert.throws(() => loadPolicyConfig(file));
    const dry = migrateConfigFile('policy', file, { now: NOW });
    assert.deepEqual(
      dry.changes.map((c) => c.rule),
      ['add-policy-version'],
    );
    assert.equal(dry.written, false);
    assert.throws(() => loadPolicyConfig(file), 'dry-run は書き込まない');
    const written = migrateConfigFile('policy', file, { write: true, now: NOW });
    assert.equal(written.written, true);
    assert.equal(loadPolicyConfig(file).policyVersion, 1);
  });

  it('新しすぎる policyVersion は blocking。未知のキーは報告する', () => {
    const text = readFileSync(template('policies.yaml'), 'utf8');
    const newer = migrateConfigText('policy', text.replace('policyVersion: 1', 'policyVersion: 3'));
    assert.equal(newer.unresolved[0]?.rule, 'newer-version');
    assert.equal(newer.ok, false);
    const unknown = migrateConfigText('policy', `${text}mysteryKey: true\n`);
    assert.deepEqual(unknown.unresolved.map((u) => `${u.rule}:${u.path}`), ['unknown-key:mysteryKey']);
  });
});

describe('migrateConfigFile: dry-run / --write / バックアップ', () => {
  it('dry-run は何も書かない・バックアップも作らない', () => {
    const dir = tempDir('dry');
    const file = join(dir, 'models.yaml');
    copyFileSync(fixture('legacy-models.yaml'), file);
    const before = readFileSync(file);
    const result = migrateConfigFile('models', file, { now: NOW });
    assert.equal(result.needsMigration, true);
    assert.equal(result.written, false);
    assert.equal(result.backup, null);
    assert.ok(readFileSync(file).equals(before));
    assert.deepEqual(readdirSync(dir), ['models.yaml']);
  });

  it('--write は元の内容を <file>.bak-<timestamp> へ退避してから書き換える', () => {
    const dir = tempDir('write');
    const file = join(dir, 'models.yaml');
    copyFileSync(fixture('legacy-models.yaml'), file);
    const original = readFileSync(file);
    const result = migrateConfigFile('models', file, { write: true, now: NOW });
    assert.equal(result.backup, 'models.yaml.bak-20261219T031500Z');
    assert.ok(readFileSync(join(dir, result.backup as string)).equals(original), '退避は元の内容と同一');
    assert.ok(!readFileSync(file).equals(original));
    assert.deepEqual(readdirSync(dir).sort(), ['models.yaml', 'models.yaml.bak-20261219T031500Z'], '一時ファイルが残らない');
  });

  it('blocking な未解決があるときは --write でも書かず、バックアップも作らない', () => {
    const dir = tempDir('blocked');
    const file = join(dir, 'models.yaml');
    writeFileSync(file, `schemaVersion: 9\n${readFileSync(fixture('legacy-models.yaml'), 'utf8')}`);
    const before = readFileSync(file);
    const result = migrateConfigFile('models', file, { write: true, now: NOW });
    assert.equal(result.written, false);
    assert.ok(readFileSync(file).equals(before));
    assert.deepEqual(readdirSync(dir), ['models.yaml']);
  });

  it('未解決（未知キー）が残っても、確定している改名は適用する。結果は ok=false', () => {
    const dir = tempDir('partial');
    const file = join(dir, 'models.yaml');
    writeFileSync(file, readFileSync(fixture('legacy-models.yaml'), 'utf8').replace('chore: 40', 'chore: 40, mystery: 1'));
    const result = migrateConfigFile('models', file, { write: true, now: NOW });
    assert.equal(result.written, true);
    assert.equal(result.ok, false);
    assert.match(readFileSync(file, 'utf8'), /documentation: 55, ops: 40, mystery: 1/);
  });

  it('同じ秒に 2 回退避しても既存のバックアップを上書きしない', () => {
    const dir = tempDir('backup');
    const file = join(dir, 'a.yaml');
    writeFileSync(file, 'one');
    const first = backupFile(file, NOW());
    writeFileSync(file, 'two');
    const second = backupFile(file, NOW());
    assert.equal(first, 'a.yaml.bak-20261219T031500Z');
    assert.equal(second, 'a.yaml.bak-20261219T031500Z-1');
    assert.equal(readFileSync(join(dir, first), 'utf8'), 'one');
    assert.equal(readFileSync(join(dir, second), 'utf8'), 'two');
  });
});

describe('mochiya config migrate（CLI）', () => {
  it('使い方: --models / --policy のどちらも無い・不明なサブコマンド・--write 単独は使い方の誤り（終了コード 2）', async () => {
    for (const argv of [['config', 'migrate'], ['config'], ['config', 'frobnicate', '--models', 'x'], ['config', 'migrate', '--write'], ['doctor', '--write']]) {
      const r = await cli(argv);
      assert.equal(r.code, 2, argv.join(' '));
      assert.match(r.err, /usage:/);
    }
  });

  it('dry-run: 変更予定を text で出し、ファイルは変えない。出力にディレクトリ・設定値を含めない', async () => {
    const dir = tempDir('cli dry');
    const file = join(dir, 'models.yaml');
    copyFileSync(fixture('legacy-models.yaml'), file);
    const before = readFileSync(file);
    const r = await cli(['config', 'migrate', '--models', file]);
    assert.equal(r.code, 0, r.out + r.err);
    assert.match(r.out, /mochiya config migrate \(dry-run\)/);
    assert.match(r.out, /models \(models\.yaml\): schemaVersion absent -> 1/);
    assert.match(r.out, /rename-suitability-prior profiles\.3\.suitabilityPriors\.docs/);
    assert.match(r.out, /migration pending \(re-run with --write\)/);
    assert.ok(!r.out.includes(dir), '絶対パスを出さない');
    assert.ok(readFileSync(file).equals(before));
  });

  it('--write --json: 書き込み・バックアップ名・未解決を構造化して出す。未解決があれば終了コード 1', async () => {
    const dir = tempDir('cli write json');
    const models = join(dir, 'models.yaml');
    const policy = join(dir, 'policies.yaml');
    copyFileSync(fixture('legacy-models.yaml'), models);
    copyFileSync(fixture('legacy-policies.yaml'), policy);
    const ok = await cli(['config', 'migrate', '--models', models, '--policy', policy, '--write', '--json']);
    assert.equal(ok.code, 0, ok.err);
    const parsed = JSON.parse(ok.out) as { dryRun: boolean; ok: boolean; files: Array<{ kind: string; file: string; written: boolean; backup: string | null; output?: string }> };
    assert.equal(parsed.dryRun, false);
    assert.equal(parsed.ok, true);
    assert.deepEqual(parsed.files.map((f) => [f.kind, f.file, f.written, f.backup]), [
      ['models', 'models.yaml', true, 'models.yaml.bak-20261219T031500Z'],
      ['policy', 'policies.yaml', true, 'policies.yaml.bak-20261219T031500Z'],
    ]);
    assert.ok(parsed.files.every((f) => f.output === undefined), '全文は出力しない');
    assert.doesNotThrow(() => loadModelsConfig(models));
    assert.doesNotThrow(() => loadPolicyConfig(policy));

    const bad = join(dir, 'bad.yaml');
    writeFileSync(bad, readFileSync(template('models.example.yaml'), 'utf8').replace('suitabilityPriors: { ui: 65 }', 'suitabilityPriors: { mystery: 1 }'));
    const fail = await cli(['config', 'migrate', '--models', bad, '--json']);
    assert.equal(fail.code, 1);
    assert.equal((JSON.parse(fail.out) as { ok: boolean }).ok, false);
  });

  it('現行のテンプレートは dry-run で変更が提案されるだけ（既存フィクスチャは変更しない）', async () => {
    const before = readFileSync(template('models.example.yaml'));
    const r = await cli(['config', 'migrate', '--models', template('models.example.yaml'), '--policy', template('policies.yaml'), '--json']);
    assert.equal(r.code, 0, r.out + r.err);
    const parsed = JSON.parse(r.out) as { files: Array<{ kind: string; changes: Array<{ rule: string }>; unresolved: unknown[] }> };
    assert.deepEqual(parsed.files.map((f) => f.changes.map((c) => c.rule)), [['add-schema-version'], []]);
    assert.ok(readFileSync(template('models.example.yaml')).equals(before));
  });

  it('読めないファイルは終了コード 1（パスを出さない）', async () => {
    const dir = tempDir('cli missing');
    const r = await cli(['config', 'migrate', '--models', join(dir, 'nope.yaml')]);
    assert.equal(r.code, 1);
    assert.match(r.out, /models \(nope\.yaml\): cannot read or write \(ENOENT\)/);
    assert.ok(!r.out.includes(dir));
  });
});

describe('ModelsConfigSchema.schemaVersion（加算的な任意項目）', () => {
  it('schemaVersion: 1 は読める・2 や文字列は拒否する・省略は従来どおり読める', () => {
    const dir = tempDir('schema version');
    const base = readFileSync(template('models.example.yaml'), 'utf8');
    const file = join(dir, 'models.yaml');
    writeFileSync(file, `schemaVersion: 1\n${base}`);
    assert.equal(loadModelsConfig(file).schemaVersion, 1);
    for (const bad of ['2', '"1"', '0']) {
      writeFileSync(file, `schemaVersion: ${bad}\n${base}`);
      assert.throws(() => loadModelsConfig(file), bad);
    }
    assert.equal(loadModelsConfig(template('models.example.yaml')).schemaVersion, undefined);
  });
});

describe('R1-3: ルートのマッピング全体が字下げされた有効な YAML', () => {
  /** 版の行を除き、全行を 2 桁字下げした（有効な）YAML にする。 */
  const indented = (name: string, versionKey: string): string =>
    readFileSync(template(name), 'utf8')
      .split('\n')
      .filter((l) => !l.startsWith(`${versionKey}:`))
      .map((l) => (l === '' ? l : `  ${l}`))
      .join('\n');

  for (const [kind, name, key] of [
    ['policy', 'policies.yaml', 'policyVersion'],
    ['models', 'models.example.yaml', 'schemaVersion'],
  ] as const) {
    it(`${kind}: 字下げされたルートでも、版を同じ字下げで挿入し、構文を壊さず意味も変えない`, () => {
      const text = indented(name, key);
      assert.equal(parseDocument(text).errors.length, 0, '入力は有効な YAML');
      const report = migrateConfigText(kind, text);
      assert.equal(report.changes.some((c) => c.rule === (kind === 'policy' ? 'add-policy-version' : 'add-schema-version')), true);
      assert.equal(parseDocument(report.output).errors.length, 0, '出力も有効な YAML（桁 0 に挿入して BAD_INDENT にならない）');
      assert.ok(report.output.split('\n').some((l) => l === `  ${key}: 1`), '最初のキーと同じ字下げ');
      assert.equal(report.valid, true, report.issues.join(','));
      const before = parseDocument(text).toJS() as Record<string, unknown>;
      const after = parseDocument(report.output).toJS() as Record<string, unknown>;
      assert.deepEqual({ ...after, [key]: undefined }, { ...before, [key]: undefined }, '版のキー以外の意味は同一');
      assert.equal(after[key], 1);
    });
  }

  it('--write でも、字下げされたルートの移行結果が有効な YAML として書かれる', () => {
    const file = join(tempDir('indented write'), 'policies.yaml');
    writeFileSync(file, indented('policies.yaml', 'policyVersion'));
    const result = migrateConfigFile('policy', file, { write: true, now: NOW });
    assert.equal(result.written, true);
    assert.equal(parseDocument(readFileSync(file, 'utf8')).errors.length, 0);
    assert.equal(loadPolicyConfig(file).policyVersion, 1);
  });

  it('版の挿入位置が特殊な書き方（文書マーカー・アンカー・複合キー・先頭コメント）でも、出力は常に有効な YAML', () => {
    for (const text of ['--- # c\nstrategy: x\n', '&r\nstrategy: x\n', '? strategy\n: x\nallowPaidApi: false\n', '  # head\n  strategy: x\n', '%YAML 1.2\n---\nstrategy: x\n']) {
      const report = migrateConfigText('policy', text);
      assert.equal(parseDocument(report.output).errors.length, 0, JSON.stringify(text));
      assert.equal(report.unresolved.some((u) => u.blocking), false, JSON.stringify(text));
    }
  });
});

describe('R1-3: BOM 付きのファイル', () => {
  it('版は BOM の後ろへ入れる（BOM がキー名の一部にならない。先頭コメントがあっても有効な YAML）', () => {
    for (const text of ['\ufeffstrategy: utilization-aware\nallowPaidApi: false\n', '\ufeff# head\nstrategy: utilization-aware\n']) {
      const report = migrateConfigText('policy', text);
      assert.equal(report.output.startsWith('\ufeff'), true, 'BOM は先頭のまま');
      assert.equal(parseDocument(report.output).errors.length, 0, JSON.stringify(text));
      assert.equal(report.unresolved.some((u) => u.blocking), false);
      const js = parseDocument(report.output).toJS() as Record<string, unknown>;
      assert.equal(js.policyVersion, 1);
      assert.equal(js.strategy, 'utilization-aware', 'キー名が BOM で壊れていない');
      assert.deepEqual(Object.keys(js).filter((k) => k.includes('\ufeff')), []);
    }
  });
});

describe('R1-4: 原子的置換でパーミッションを広げない（POSIX）', { skip: process.platform === 'win32' ? 'Windows には POSIX パーミッションが無い' : false }, () => {
  it('0600 の個人設定は --write 後も 0600（0644 に広がらない）。退避ファイルも同じ', () => {
    const file = join(tempDir('mode 600'), 'models.yaml');
    copyFileSync(fixture('legacy-models.yaml'), file);
    chmodSync(file, 0o600);
    const result = migrateConfigFile('models', file, { write: true, now: NOW });
    assert.equal(result.written, true);
    assert.equal(statSync(file).mode & 0o777, 0o600);
    assert.equal(statSync(join(dirname(file), result.backup as string)).mode & 0o777, 0o600);
  });

  it('元のパーミッション（0640 / 0755）をそのまま保つ。新規ファイルは通常の既定（0600 に絞らない）', () => {
    const dir = tempDir('mode keep');
    const file = join(dir, 'a.txt');
    for (const mode of [0o640, 0o755]) {
      writeFileSync(file, 'old');
      chmodSync(file, mode);
      writeFileAtomic(file, 'new');
      assert.equal(readFileSync(file, 'utf8'), 'new');
      assert.equal(statSync(file).mode & 0o777, mode);
    }
    const fresh = join(dir, 'fresh.txt');
    writeFileAtomic(fresh, 'x');
    assert.equal(statSync(fresh).mode & 0o777, 0o666 & ~process.umask(), '新規ファイルは umask 既定どおり');
    assert.deepEqual(readdirSync(dir).filter((n) => n.includes('.tmp-')), []);
  });
});

describe('R2-2: --write はシンボリックリンク・通常ファイル以外を拒否する（POSIX）', { skip: process.platform === 'win32' ? 'Windows ではシンボリックリンクの作成に特権が要る（POSIX のみで検証）' : false }, () => {
  /** 0600 のモデル設定と、それを指すリンクを作る。 */
  function linkedModels(label: string): { dir: string; model: string; link: string; before: string } {
    const dir = tempDir(label);
    const model = join(dir, 'model.yaml');
    copyFileSync(fixture('legacy-models.yaml'), model);
    chmodSync(model, 0o600);
    const link = join(dir, 'link.yaml');
    symlinkSync(model, link);
    return { dir, model, link, before: readFileSync(model, 'utf8') };
  }

  it('migrateConfigFile --write: リンクは置き換えず、バックアップも作らず、ENOTREGULAR で中断する。dry-run は従来どおり読める', () => {
    const { dir, model, link, before } = linkedModels('r2-2 api');
    assert.throws(() => migrateConfigFile('models', link, { write: true, now: NOW }), (error: unknown) => error instanceof NotRegularFileError && error.code === 'ENOTREGULAR');
    assert.equal(lstatSync(link).isSymbolicLink(), true, 'リンクのまま');
    assert.equal(readlinkSync(link), model);
    assert.equal(readFileSync(model, 'utf8'), before, 'リンク先も変更されない');
    assert.equal(statSync(model).mode & 0o777, 0o600);
    assert.deepEqual(readdirSync(dir).sort(), ['link.yaml', 'model.yaml'], 'バックアップ・一時ファイルを作らない');
    assert.equal(migrateConfigFile('models', link, { now: NOW }).needsMigration, true, 'dry-run は読み取りだけなので従来どおり');
  });

  it('ディレクトリなど通常ファイル以外も拒否する', () => {
    const dir = tempDir('r2-2 dir');
    mkdirSync(join(dir, 'sub'));
    assert.throws(() => migrateConfigFile('models', join(dir, 'sub'), { write: true, now: NOW }), NotRegularFileError);
    assert.throws(() => writeFileAtomic(join(dir, 'sub'), 'x'), NotRegularFileError);
  });

  it('writeFileAtomic: 既存のリンクを通常ファイルで置き換えない（直接呼んでも）', () => {
    const { dir, model, link, before } = linkedModels('r2-2 atomic');
    assert.throws(() => writeFileAtomic(link, 'new'), NotRegularFileError);
    assert.equal(lstatSync(link).isSymbolicLink(), true);
    assert.equal(readFileSync(model, 'utf8'), before);
    assert.deepEqual(readdirSync(dir).sort(), ['link.yaml', 'model.yaml']);
  });

  it('CLI: config migrate --models <link> --write は終了コード 1・明確なエラー・何も書かない', async () => {
    const { dir, model, link, before } = linkedModels('r2-2 cli');
    const r = await cli(['config', 'migrate', '--models', link, '--write']);
    assert.equal(r.code, 1);
    assert.match(r.out, /refusing to write: the target is not a regular file/);
    assert.doesNotMatch(r.out, /migrated/);
    assert.equal(lstatSync(link).isSymbolicLink(), true);
    assert.equal(readFileSync(model, 'utf8'), before);
    assert.deepEqual(readdirSync(dir).sort(), ['link.yaml', 'model.yaml']);
    const json = await cli(['config', 'migrate', '--models', link, '--write', '--json']);
    assert.equal(json.code, 1);
    assert.equal((JSON.parse(json.out) as { ok: boolean }).ok, false);
  });
});

describe('R2-2: 移行後テキストの YAML 検証ガード（単独で効く入力）', () => {
  // BOM + 先頭コメント + 字下げされたルート: 元のテキストは読めるが、版の 1 行を挿入すると BAD_INDENT になる
  const INPUT = '\ufeff# c\n  strategy: utilization-aware\n  allowPaidApi: false\n';

  it('挿入結果が壊れた YAML になる入力は blocking で、出力は元のまま', () => {
    assert.equal(parseDocument(INPUT).errors.length, 0, '元の入力自体は読める（ガードは移行後の検証）');
    const report = migrateConfigText('policy', INPUT);
    assert.equal(report.needsMigration, true, '版の追加が計画される');
    const finding = report.unresolved.find((u) => u.rule === 'invalid-yaml');
    assert.equal(finding?.blocking, true);
    assert.match(finding?.detail ?? '', /migrated text is not valid YAML/);
    assert.equal(report.output, INPUT, '壊れた出力を返さない');
    assert.equal(report.valid, false);
  });

  it('--write でも書かず、バックアップも作らない（written: false）', () => {
    const file = join(tempDir('r2-guard'), 'policies.yaml');
    writeFileSync(file, INPUT);
    const result = migrateConfigFile('policy', file, { write: true, now: NOW });
    assert.equal(result.written, false);
    assert.equal(result.backup, null);
    assert.equal(readFileSync(file, 'utf8'), INPUT);
    assert.deepEqual(readdirSync(dirname(file)), ['policies.yaml']);
  });
});
