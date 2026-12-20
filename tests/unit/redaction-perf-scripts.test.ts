/**
 * AO-028 独立レビュー R5 の L2: 検証・測定のスクリプトが、無効な引数・対象が 0 件のときに、成功（終了コード 0）で終わらない。
 *
 * 実行: node --test tests/unit/redaction-perf-scripts.test.ts
 */
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { resolve } from 'node:path';
import { describe, it } from 'node:test';

const scripts = resolve(import.meta.dirname, '../../scripts');
const run = (script: string, args: string[]): { status: number | null; stdout: string; stderr: string } => {
  const result = spawnSync(process.execPath, [resolve(scripts, script), ...args], { encoding: 'utf8', timeout: 120_000 });
  return { status: result.status, stdout: result.stdout, stderr: result.stderr };
};

describe('AO-028 R5-L2: スクリプトの引数の検査', () => {
  it('fuzz-redaction-vs-main: 無効な件数（桁区切り・0・小数・数でない）は、0 件のまま成功にせず、エラーで終わる', () => {
    for (const count of ['50_000', '0', '1.5', 'abc', '-3']) {
      for (const mode of [[], ['--same-as', '3771d77']]) {
        const result = run('fuzz-redaction-vs-main.ts', [...mode, '--count', count]);
        assert.equal(result.status, 2, `${mode.join(' ')} --count ${count}: ${result.stdout.slice(0, 80)}`);
        assert.match(result.stderr, /--count は 1 以上の整数/);
        assert.equal(result.stdout, '');
      }
    }
    assert.equal(run('fuzz-redaction-vs-main.ts', ['--count', '10', '--seed', '0']).status, 2);
  });

  it('fuzz-redaction-vs-main --same-as: 比較元の指定がなければエラー、有効な件数なら比較して差 0 で成功', () => {
    assert.equal(run('fuzz-redaction-vs-main.ts', ['--same-as', '', '--count', '10']).status, 2);
    const ok = run('fuzz-redaction-vs-main.ts', ['--same-as', 'HEAD', '--count', '20']);
    assert.equal(ok.status, 0, ok.stderr);
    assert.match(ok.stdout, /"checked":40,"differ":0/);
  });

  it('perf-ratio-redaction: `--only` がどの入力にも当たらなければ、測定 0 件のまま成功にせず、非 0 で終わる。無効な `--runs` もエラー', () => {
    const none = run('perf-ratio-redaction.ts', ['--only', 'no-such-shape']);
    assert.notEqual(none.status, 0);
    assert.match(none.stdout, /"failed":1/);
    assert.equal(run('perf-ratio-redaction.ts', ['--runs', 'abc']).status, 2);
    assert.equal(run('perf-ratio-redaction.ts', ['--runs', '0']).status, 2);
  });

  it('perf-stages-redaction: `--only` がどの入力にも当たらなければ非 0 で終わる', () => {
    assert.notEqual(run('perf-stages-redaction.ts', ['--only', 'no-such-shape']).status, 0);
    assert.equal(run('perf-stages-redaction.ts', ['--runs', '0']).status, 2);
  });
});
