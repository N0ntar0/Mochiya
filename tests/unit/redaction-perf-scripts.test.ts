/**
 * AO-028 独立レビュー R5 の L2: 検証・測定のスクリプトが、無効な引数・対象が 0 件のときに、成功（終了コード 0）で終わらない。
 * AO-028 独立レビュー R6 の L1・L2（Issue #66）: 測定回数は正の整数のみ。値を取るオプションの値が欠けていたら、既定値に戻さず終了コード 2。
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

  it('両 fuzz の --self-check（R17）: 入力をそのまま返す模擬の実装を判定すると漏れを検出する（K2 の構造に当たらない 388 番・リテラルの `\\t` の後ろのフラグを含む）', () => {
    for (const script of ['fuzz-redaction-vs-main.ts', 'fuzz-redaction-ao029.ts']) {
      const result = run(script, ['--self-check']);
      assert.equal(result.status, 0, `${script}: ${result.stdout}${result.stderr}`);
      assert.match(result.stdout, /self-check PASS \(\d+ assertions, 改善 \d+ 組\)/);
      // 表示する数が、実行したアサーションの数（固定の文字列ではない）であること: 17 件ではなく、改善の維持の検査（B・入力そのままを返す関数の失敗）を含む
      assert.ok(Number(/PASS \((\d+) assertions/.exec(result.stdout)![1]) >= 16, result.stdout);
    }
  });

  it('fuzz-redaction-vs-main --same-as: 比較元の指定がなければエラー、有効な件数なら比較して差 0 で成功', () => {
    assert.equal(run('fuzz-redaction-vs-main.ts', ['--same-as', '', '--count', '10']).status, 2);
    const ok = run('fuzz-redaction-vs-main.ts', ['--same-as', 'HEAD', '--count', '20']);
    assert.equal(ok.status, 0, ok.stderr);
    assert.match(ok.stdout, /"checked":40,"differ":0/);
  });

  it('fuzz-redaction-ao029（AO-029 の自己検査）: 無効な件数・種は終了 2。有効な件数なら、失敗・冪等性の破れ・後退が 0 件で成功する', () => {
    for (const count of ['0', '1.5', 'abc', '50_000']) assert.equal(run('fuzz-redaction-ao029.ts', ['--count', count]).status, 2, `--count ${count}`);
    assert.equal(run('fuzz-redaction-ao029.ts', ['--seed', '0']).status, 2);
    const ok = run('fuzz-redaction-ao029.ts', ['--count', '300', '--seed', '3']);
    assert.equal(ok.status, 0, ok.stdout + ok.stderr);
    assert.match(ok.stdout, /"fails":0,"idemFails":0,"passFixedFails":0,"slReg":0/);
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

  it('perf-ratio-redaction: --runs は正の安全な整数のみ（0.5・1.5・桁区切り・巨大値は終了 2）。倍率系は小数のまま受け付ける（#66 R6-L1）', () => {
    for (const runs of ['0.5', '1.5', '1_0', '9007199254740993', '-1']) {
      const result = run('perf-ratio-redaction.ts', ['--runs', runs, '--only', 'no-such-shape']);
      assert.equal(result.status, 2, `--runs ${runs}: ${result.stdout.slice(0, 80)}`);
      assert.match(result.stderr, /--runs は 1 以上の整数/);
      assert.equal(result.stdout, '');
    }
    // 倍率の引数は小数を許容する（引数の検査は通り、対象 0 件で非 0 になるが、終了コード 2 ではない）
    const ok = run('perf-ratio-redaction.ts', ['--normal', '2.5', '--dense', '1.5', '--assign', '3.25', '--only', 'no-such-shape']);
    assert.equal(ok.status, 1, ok.stderr);
    assert.equal(run('perf-ratio-redaction.ts', ['--normal', '0', '--only', 'no-such-shape']).status, 2);
  });

  it('perf-stages-redaction: --runs の小数は終了 2（#66 R6-L1）', () => {
    for (const runs of ['0.5', '1.5']) assert.equal(run('perf-stages-redaction.ts', ['--runs', runs, '--only', 'no-such-shape']).status, 2, `--runs ${runs}`);
  });

  it('値を取るオプションが末尾にあって値が欠けていれば、既定値に戻さず終了 2（#66 R6-L2）', () => {
    const cases: ReadonlyArray<readonly [string, string[], RegExp]> = [
      ['fuzz-redaction-vs-main.ts', ['--same-as', '3771d77', '--count', '1', '--seed'], /--seed には値が必要/],
      ['fuzz-redaction-vs-main.ts', ['--same-as', '3771d77', '--seed', '1', '--count'], /--count には値が必要/],
      ['fuzz-redaction-vs-main.ts', ['--count'], /--count には値が必要/],
      ['fuzz-redaction-vs-main.ts', ['--count', '1', '--ref'], /--ref には値が必要/],
      ['fuzz-redaction-vs-main.ts', ['--count', '1', '--show'], /--show には値が必要/],
      ['fuzz-redaction-vs-main.ts', ['--count', '1', '--kind'], /--kind には値が必要/],
      ['fuzz-redaction-vs-main.ts', ['--same-as'], /--same-as には値が必要/],
      ['perf-ratio-redaction.ts', ['--only', '1k lines', '--runs'], /--runs には値が必要/],
      ['perf-ratio-redaction.ts', ['--runs', '1', '--only'], /--only には値が必要/],
      ['perf-ratio-redaction.ts', ['--only', 'no-such-shape', '--normal'], /--normal には値が必要/],
      ['perf-stages-redaction.ts', ['--only', '1k lines', '--runs'], /--runs には値が必要/],
      ['perf-stages-redaction.ts', ['--runs', '1', '--only'], /--only には値が必要/],
      // 値の位置に別のオプションが来た場合も、欠落として扱う
      ['perf-ratio-redaction.ts', ['--runs', '--only', 'no-such-shape'], /--runs には値が必要/],
    ];
    for (const [script, args, message] of cases) {
      const result = run(script, args);
      assert.equal(result.status, 2, `${script} ${args.join(' ')}: ${result.stdout.slice(0, 80)}`);
      assert.match(result.stderr, message);
      assert.equal(result.stdout, '');
    }
  });

  it('値付きオプションの重複指定は、後ろの値の欠落・不正値を見逃さず終了 2（#66 レビュー M1）', () => {
    const cases: ReadonlyArray<readonly [string, string[]]> = [
      ['fuzz-redaction-vs-main.ts', ['--same-as', 'HEAD', '--count', '1', '--seed', '1', '--seed']],
      ['fuzz-redaction-vs-main.ts', ['--same-as', 'HEAD', '--count', '1', '--seed', '1', '--seed', '2']],
      ['perf-ratio-redaction.ts', ['--runs', '1', '--runs', '0.5', '--only', 'no-such-shape']],
      ['perf-stages-redaction.ts', ['--runs', '1', '--runs', '0.5', '--only', 'no-such-shape']],
      ['perf-stages-redaction.ts', ['--only', 'a', '--only']],
    ];
    for (const [script, args] of cases) {
      const result = run(script, args);
      assert.equal(result.status, 2, `${script} ${args.join(' ')}: ${result.stdout.slice(0, 80)}`);
      assert.equal(result.stdout, '');
    }
  });

  it('fuzz-redaction-vs-main: --same-as でも、使わない既知の値付きオプションの欠落を拒否する（#66 レビュー M2）', () => {
    const cases: string[][] = [
      ['--same-as', 'HEAD', '--count', '1', '--show'],
      ['--same-as', 'HEAD', '--count', '1', '--kind'],
      ['--same-as', 'HEAD', '--count', '1', '--ref'],
      ['--ref', '--same-as', 'HEAD', '--count', '1'],
      ['--same-as', 'HEAD', '--count', '1', '--show', '--kind', 'leak'],
    ];
    for (const args of cases) {
      const result = run('fuzz-redaction-vs-main.ts', args);
      assert.equal(result.status, 2, `${args.join(' ')}: ${result.stdout.slice(0, 80)}`);
      assert.match(result.stderr, /には値が必要/);
      assert.equal(result.stdout, '');
    }
  });

  it('オプション自体の省略は既定値を使う（値の欠落とは区別する）', () => {
    // --seed を省略した --same-as は、既定の seed 1 で比較して成功する
    const ok = run('fuzz-redaction-vs-main.ts', ['--same-as', 'HEAD', '--count', '5']);
    assert.equal(ok.status, 0, ok.stderr);
    assert.match(ok.stdout, /"seed":1\b/);
    // --runs を省略した perf-stages は、既定値で引数の検査を通り、対象 0 件で非 0（2 ではない）になる
    assert.equal(run('perf-stages-redaction.ts', ['--only', 'no-such-shape']).status, 1);
  });
});
