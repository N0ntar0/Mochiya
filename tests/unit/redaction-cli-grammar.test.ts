/**
 * AO-029（Issue #64）: コマンドライン引数の値の文法（AO-004 §4.7）の回帰テスト。
 * - 期待出力の表（59 行）: `redactText` と `redactReturnedText` の出力と、経路別の許容する残留断片
 * - 適用条件（R9）: 物理改行を含む入力・既存の完全な伏せ字を含む入力は、AO-029 なしの出力（`B`）と完全に一致する（R10〜R12 の反例を含む）
 * - 冪等性（公開関数）・公開の 1 回分の関数の固定点・入口の判定を保持する内部パスの反復
 * - 予算を使い切る入力（単一行の負例・正例。対象の頭に到達した時点の残りの予算が 0 以下であることを観測する）
 * - 語を単独で検査する経路には AO-029 の規則を含めない
 * すべて合成値。実 LLM・認証は使わない。
 */
import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { redactReturnedText, redactReturnedTextPass } from '../../src/core/orchestrator/dag-runner.ts';
import { collectCliValueRanges, collectCliValueRangesObserved, type CliValueDeps } from '../../src/core/redaction/cli-value.ts';
import { isGapCode, isSensitiveTextKey, redactAoPass, redactText, redactTextPass, redactTextWithPassLimit, withoutCliValueGrammar } from '../../src/core/redaction/redact.ts';
import { CLI_GRAMMAR_CASES } from './redaction-cli-grammar-cases.ts';

const DASHES = '-'.repeat(5);
const PEM_BEGIN = `${DASHES}BEGIN PRIVATE KEY${DASHES}`;
const PEM_END = `${DASHES}END PRIVATE KEY${DASHES}`;
const B = '\\';

/** AO-029 なしの出力（`B`）。 */
const baselineText = (text: string): string => withoutCliValueGrammar(() => redactText(text));
const baselineReturned = (text: string): string => withoutCliValueGrammar(() => redactReturnedText(text));
const hasLineBreak = (text: string): boolean => /[\r\n]/.test(text);
const DEPS: CliValueDeps = { isSensitiveKey: isSensitiveTextKey, isGapCode };

describe('AO-029: 期待出力の表（AO-004 §4.7 の 59 行）', () => {
  it('表の行数', () => {
    assert.equal(CLI_GRAMMAR_CASES.length, 59);
  });

  for (const [index, c] of CLI_GRAMMAR_CASES.entries()) {
    const label = `${index + 1}. ${c.area}: ${JSON.stringify(c.input).slice(0, 80)}`;
    it(label, () => {
      const unit = redactText(c.input);
      const boundary = redactReturnedText(c.input);
      // (a) 出力が設計の期待出力と一致する（伏せ字を除かない）
      assert.equal(unit, c.unit, `redactText: ${JSON.stringify(c.input)}`);
      assert.equal(boundary, c.boundary, `返却境界: ${JSON.stringify(c.input)}`);
      // (b) 許容する残留断片は、出力に残る。残留がない経路は、カナリアが残らない
      for (const fragment of c.residualUnit) assert.ok(unit.includes(fragment), `redactText の残留断片 ${JSON.stringify(fragment)}: ${JSON.stringify(unit)}`);
      for (const fragment of c.residualBoundary) assert.ok(boundary.includes(fragment), `返却境界の残留断片 ${JSON.stringify(fragment)}: ${JSON.stringify(boundary)}`);
      if (c.residualUnit.length === 0) assert.ok(!/CANARY/.test(unit), `redactText にカナリアが残る: ${JSON.stringify(unit)}`);
      if (c.residualBoundary.length === 0) assert.ok(!/CANARY/.test(boundary), `返却境界にカナリアが残る: ${JSON.stringify(boundary)}`);
      // 物理改行を含む入力は、AO-029 なしの出力（B）と一致する
      if (hasLineBreak(c.input)) {
        assert.equal(unit, baselineText(c.input), 'redactText は B と一致');
        assert.equal(boundary, baselineReturned(c.input), '返却境界は B と一致');
      }
      // 冪等性（公開関数）と、公開の 1 回分の関数の固定点
      assert.equal(redactText(unit), unit, 'redactText の冪等性');
      assert.equal(redactReturnedText(boundary), boundary, '返却境界の冪等性');
      assert.equal(redactTextPass(unit), unit, 'redactTextPass の固定点');
      assert.equal(redactReturnedTextPass(boundary), boundary, 'redactReturnedTextPass の固定点');
    });
  }
});

describe('AO-029: 適用条件（R9）。物理改行・既存の完全な伏せ字を含む入力は、入力全体で AO-029 なし（B）', () => {
  const longWord = 'z'.repeat(80);
  const counterexamples: ReadonlyArray<[string, string]> = [
    ['R11 の H1: 引用区画の引き継ぎが変わる', `--api_key a'"' Bearer "x\ny" Bearer abc"one KEEP"`],
    ['R11 の H1（PEM 版）', `--api_key a'"' ${PEM_BEGIN}\n${PEM_END} Bearer abc"one KEEP"`],
    ['R11 の H2: 結合後に R5 の置換で語長が 128 を超える', `["--password","x"]${PEM_BEGIN}\n${PEM_END},KEEP${longWord} SECOND`],
    ['R10 の H1: PEM の置換で行が結合する', `--api_key ${PEM_BEGIN}\n${PEM_END},KEEP SECOND`],
    ['R10 の H2: 第 2 行にもフラグがある', `--api_key "abc${B}\nBearer abc"one KEEP" --api_key CANARY`],
    ['R9 の H1: 外側の複数行の値（Bearer）', `--api_key "Bearer 'x"\ny',KEEP" SECOND`],
    ['R9 の H1: Basic', `--api_key "Basic 'x"\ny',KEEP" SECOND`],
    ['R9 の H1: Token', `--api_key "Token 'x"\ny',KEEP" SECOND`],
    ['R9 の H2: 範囲が行末で終わり、次の行が base の継続行', `--password abc${B} def\n    name=KEEP`],
    ['R9 の H2: タブ', `--password abc${B} def\n\tKEEP`],
    ['R9 の H3（LF）', `--api_key "abc${B}\nBearer abc"one KEEP"\nTHIRD line`],
    ['R9 の H3（CRLF）', `--api_key "abc${B}\r\nBearer abc"one KEEP"\r\nTHIRD line`],
    ['R9 の H3（CR）', `--api_key "abc${B}\rBearer abc"one KEEP"\rTHIRD line`],
    ['M2: 次の行が変わらない形も、物理改行があれば B', '--api_key CANARY\n    name=KEEP'],
    ['既存の伏せ字を含む単一行', '--api_key abc[REDACTED]CANARY'],
    ['既存の伏せ字（種別つき）を含む単一行', '--api_key abc[REDACTED:API_KEY]CANARY'],
    ['既存の伏せ字（<HOME>）を含む単一行', '--api_key abc<HOME>CANARY'],
  ];
  for (const [name, input] of counterexamples) {
    it(`${name}: 出力が B と完全に一致し、冪等`, () => {
      assert.equal(redactText(input), baselineText(input), 'redactText');
      assert.equal(redactReturnedText(input), baselineReturned(input), '返却境界');
      const unit = redactText(input);
      const boundary = redactReturnedText(input);
      assert.equal(redactText(unit), unit);
      assert.equal(redactReturnedText(boundary), boundary);
    });
  }

  it('物理改行がなく、既存の伏せ字もない単一行では、AO-029 が効く（B と違う出力）', () => {
    const input = `--password abc${B} CANARY`;
    assert.notEqual(redactText(input), baselineText(input));
    assert.equal(redactText(input), '--password [REDACTED]');
  });

  it('不完全な伏せ字の断片（`[REDACTED` だけ）は、既存の完全な伏せ字ではないので、AO-029 が効く', () => {
    const input = `--password abc${B} CANARY [REDACTED`;
    assert.ok(!redactText(input).includes('CANARY'));
  });

  it('入口の判定を保持する内部パスの反復（`redactTextWithPassLimit`。上限まで）の結果が、公開関数の結果と一致する', () => {
    const inputs = ['"--password one\\\\\\ntwoCANARY"', `--password abc${B} CANARY`, `--api_key one${B}\ntwoCANARY`, '--api_key abc[REDACTED]CANARY'];
    for (const input of inputs) {
      assert.equal(redactTextWithPassLimit(input, 8), redactText(input), JSON.stringify(input));
      assert.equal(redactTextWithPassLimit(input, 16), redactText(input), JSON.stringify(input));
    }
  });

  it('公開の `*Pass` の反復は、公開関数と一致しない場合がある（R9 の影響）。公開の `*Pass` は、最終出力の固定点の検査にだけ使う', () => {
    const input = '"--password one\\\\\\ntwoCANARY"'; // JSON に包んだ行継続（1 物理行）
    const iterate = (pass: (t: string) => string): string => {
      let current = input;
      for (let i = 0; i < 8; i += 1) {
        const next = pass(current);
        if (next === current) break;
        current = next;
      }
      return current;
    };
    // 1 回目の出力が伏せ字を含むので、2 回目は AO-029 が無効（R9 の (b)）。公開関数は `twoCANARY` まで伏せるが、公開の `*Pass` の反復は残す
    assert.equal(redactText(input), '"--password [REDACTED]');
    assert.ok(iterate(redactTextPass).includes('twoCANARY'));
    assert.ok(iterate(redactReturnedTextPass).includes('twoCANARY'));
    assert.equal(redactTextPass(redactText(input)), redactText(input));
  });
});

describe('AO-029: 語を単独で検査する経路（redactAoPass）には、AO-029 の規則を含めない', () => {
  it('`{"args":["--token","CANARY"]}` の返却境界は、語全体でなく値だけを伏せる', () => {
    const input = '{"args":["--token","CANARY"]}';
    assert.equal(redactReturnedText(input), '{"args":["--token","[REDACTED]"]}');
  });

  it('redactAoPass は、フラグの値を伏せない（文脈のない語に、フラグの規則を当てない）', () => {
    assert.equal(redactAoPass('--password CANARY'), '--password CANARY');
  });
});

describe('AO-029: 収集関数（cli-value.ts）: 範囲は起点の行の行末を越えない・次の行へ続けない', () => {
  it('バックスラッシュ + 改行の継続・次の行の argv の要素は読まない（K11・K12）', () => {
    const c1 = `--password one${B}\ntwoCANARY`;
    const ranges = collectCliValueRanges(c1, DEPS);
    for (const [start, end] of ranges) assert.ok(end <= c1.indexOf('\n'), `範囲 [${start}, ${end}) が第 1 行を越える`);
    const argv = '["--password",\n "CANARY"]';
    assert.deepEqual(collectCliValueRanges(argv, DEPS), []);
  });

  it('argv の要素は、フラグと同じ物理行にあるときだけ（範囲は要素の中身）', () => {
    const text = '["--password", "CANARY", "KEEP"]';
    const ranges = collectCliValueRanges(text, DEPS);
    assert.deepEqual(ranges.map(([a, b]) => text.slice(a, b)), ['CANARY']);
  });

  it('秘密キーでない名前（`--verbose`）の値は読まない', () => {
    assert.deepEqual(collectCliValueRanges('--verbose x --password CANARY', DEPS).map(([a, b]) => '--verbose x --password CANARY'.slice(a, b)), ['CANARY']);
  });
});

describe('AO-029: 予算を使い切った入力（R3 の費用・K16）。対象の頭の残りの予算が 0 以下であることを観測してから、結果を確かめる', () => {
  const PREFIX = '--password=""'.repeat(4000); // 単一行で、語の読みの予算（入力長の 8 倍 + 4096）を使い切る前置き
  it('前置きが予算を使い切る: 後ろの頭に到達した時点で、残りの予算が 0 以下', () => {
    const text = `${PREFIX} --api_key one${B} two CANARY KEEP`;
    const observed = collectCliValueRangesObserved(text, DEPS);
    assert.ok(observed.headBudgets.length > 0);
    // 最後の頭（`--api_key`）に到達した時点の残りの予算
    assert.ok(observed.headBudgets[observed.headBudgets.length - 1]! <= 0, `残りの予算: ${observed.headBudgets[observed.headBudgets.length - 1]}`);
  });

  it('正例（単一行）: 枯渇後も、空白形・エスケープ空白の値が行末まで伏せられ、カナリアが残らない', () => {
    const text = `${PREFIX} --api_key one${B} two CANARY KEEP`;
    assert.ok(collectCliValueRangesObserved(text, DEPS).headBudgets.at(-1)! <= 0);
    assert.ok(!redactText(text).includes('CANARY'));
    assert.ok(!redactReturnedText(text).includes('CANARY'));
  });

  it('負例（単一行）: R4 (ii) で値が閉じる形の頭は、枯渇後も、閉じ位置までの範囲（`abc`）を作る', () => {
    const tail = 'cmd "x --password=abc",other KEEP SECOND';
    const text = `${PREFIX} ${tail}`;
    const observed = collectCliValueRangesObserved(text, DEPS);
    assert.ok(observed.headBudgets.at(-1)! <= 0, `残りの予算: ${observed.headBudgets.at(-1)}`);
    // 直前の頭（枯渇後に読んだ語）は、行末まで広がる（同じ行の伏せすぎ。K16）。対象の頭自身は、閉じ位置で止まる
    assert.ok(observed.ranges.some(([a, b]) => text.slice(a, b) === 'abc'), JSON.stringify(observed.ranges.slice(-3).map(([a, b]) => text.slice(a, b))));
    // 通常時（予算が残る）も、値は `abc` で終わり、後ろの `KEEP SECOND` が残る（C1 の根拠にならない）
    for (const out of [redactText(tail), redactReturnedText(tail)]) {
      assert.ok(out.endsWith(' KEEP SECOND'), out);
      assert.ok(!out.includes('abc'), out);
    }
  });

  it('元の複数行の入力（B と完全に一致するかの検査）', () => {
    const multi = `${PREFIX}\ncmd "x --password=abc",other${B}\nKEEP SECOND`;
    assert.equal(redactText(multi), baselineText(multi));
    assert.equal(redactReturnedText(multi), baselineReturned(multi));
  });
});
