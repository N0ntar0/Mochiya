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

/** 引用符の直前のバックスラッシュの個数を 30〜80 と変えた、閉じない引用符の値。どの引用符も互いの閉じにならないので、頭ごとに行末まで走査して、語の読みの予算（入力長の 8 倍 + 4096）を使い切る。 */
const EXHAUST = Array.from({ length: 51 }, (_, k) => `--password ${B.repeat(30 + k)}"a `).join('');

describe('AO-029: 予算を使い切った後の正例（`=` 形・argv の要素）と、走査量の課金', () => {
  it('`=` 形: 枯渇後も、値が伏せられ、カナリアが残らない', () => {
    const text = `${EXHAUST}--api_key=CANARY KEEP`;
    const observed = collectCliValueRangesObserved(text, DEPS);
    assert.ok(observed.headBudgets.at(-1)! <= 0, `残りの予算: ${observed.headBudgets.at(-1)}`);
    assert.ok(observed.ranges.some(([a, b]) => text.slice(a, b).startsWith('CANARY')), '対象の値を覆う範囲がある');
    assert.ok(!redactText(text).includes('CANARY'));
    assert.ok(!redactReturnedText(text).includes('CANARY'));
  });

  it('argv の要素: 枯渇後も、要素の中身（閉じ引用符の手前まで）の範囲を作り、後ろの要素は含めない', () => {
    const text = `${EXHAUST}["--api_key", "CANARY", "KEEP"]`;
    const observed = collectCliValueRangesObserved(text, DEPS);
    assert.ok(observed.headBudgets.at(-1)! <= 0, `残りの予算: ${observed.headBudgets.at(-1)}`);
    const origin = text.lastIndexOf('--api_key');
    const element = observed.ranges.filter(([a, b]) => text.slice(a, b) === 'CANARY');
    assert.equal(element.length, 1, JSON.stringify(observed.ranges.slice(-3).map(([a, b]) => text.slice(a, b))));
    assert.equal(element[0]![2], origin, 'argv の要素の範囲の起点は、フラグの頭');
    assert.ok(!redactText(text).includes('CANARY'));
    assert.ok(!redactReturnedText(text).includes('CANARY'));
  });

  it('R3 の走査は、文字数で課金される（バックスラッシュ 100 個の値で、消費が 100 以上）', () => {
    const text = `--password a${B.repeat(100)}b --x --password a`;
    const [first, second] = collectCliValueRangesObserved(text, DEPS).headBudgets;
    assert.ok(first! - second! >= 100, `消費: ${first! - second!}`);
  });

  it('R3 の走査は、二重引用符の中でバックスラッシュの次に飛ばす文字も課金する（`\\x` × 100 で、消費が 200 以上）', () => {
    const text = `--password "${`${B}x`.repeat(100)}" --password b`;
    const [first, second] = collectCliValueRangesObserved(text, DEPS).headBudgets;
    assert.ok(first! - second! >= 200, `消費: ${first! - second!}`);
    // 通常の文字 200 個と同じ以上
    const plain = `--password "${'x'.repeat(200)}" --password b`;
    const [p1, p2] = collectCliValueRangesObserved(plain, DEPS).headBudgets;
    assert.ok(first! - second! >= p1! - p2! - 2, `エスケープ ${first! - second!} < 通常 ${p1! - p2!}`);
  });

  it('R3 の走査は、エスケープされた空白・引用符・任意の文字の 1 文字も課金する（語の中のバックスラッシュ + 1 文字 × 100）', () => {
    for (const unit of [`${B} `, `${B}z`, `${B}'`]) {
      const text = `--password ${unit.repeat(100)} --password b`;
      const [first, second] = collectCliValueRangesObserved(text, DEPS).headBudgets;
      assert.ok(first! - second! >= 200, `${JSON.stringify(unit)}: 消費 ${first! - second!}`);
    }
  });

  it('R5 は、共有予算に課金しない（深さの違う未閉鎖の要素 128 個でも、予算は減らない）', () => {
    let text = '';
    for (let i = 1; i <= 128; i += 1) text += `"--password",${B.repeat(i)}"x `;
    const observed = collectCliValueRangesObserved(text, DEPS);
    assert.equal(observed.headBudgets.at(-1), 8 * text.length + 4096);
  });

  it('R5 の閉じ引用符の表は、素朴な走査（閉じの規則の定義どおり）と同じ位置を返す（ランダムな 6000 行）', () => {
    /** 定義どおりの走査: r = 0 の DQ はバックスラッシュが次の 1 文字を飛ばす・SQ は最初の SQ、r ≥ 1 は直前の連なり run が run ≥ r かつ (run − r) % (2r + 2) = 0。 */
    const naiveCloser = (t: string, q: number, r: number): number => {
      const kind = t[q]!;
      if (r === 0) {
        for (let k = q + 1; k < t.length; k += 1) {
          if (t[k] === B && kind === '"') { k += 1; continue; }
          if (t[k] === kind) return k;
        }
        return -1;
      }
      for (let k = q + 1; k < t.length; k += 1) {
        if (t[k] !== kind) continue;
        let run = 0; while (t[k - 1 - run] === B) run += 1;
        if (run >= r && (run - r) % (2 * r + 2) === 0) return k;
      }
      return -1;
    };
    let seed = 20_260_721;
    const next = (n: number): number => { seed = (Math.imul(seed, 1_103_515_245) + 12_345) >>> 0; return seed % n; };
    const pieces = ['a', ' ', '"', "'", B, B, B + B, B.repeat(3), B.repeat(5)];
    let withCloser = 0;
    for (let n = 0; n < 6000; n += 1) {
      const kind = next(2) === 0 ? '"' : "'";
      const r = next(4) === 0 ? 0 : 1 + next(3);
      let body = ''; for (let k = next(12); k > 0; k -= 1) body += pieces[next(pieces.length)];
      const head = '["--password", ';
      const text = `${head}${B.repeat(r)}${kind}${body}`;
      const q = head.length + r;
      const closer = naiveCloser(text, q, r);
      const expected = closer !== -1 && closer - r > q + 1 ? text.slice(q + 1, closer - r) : null;
      const found = collectCliValueRanges(text, DEPS).filter(([, , origin]) => origin === 2).map(([a, b]) => text.slice(a, b));
      assert.deepEqual(found, expected === null ? [] : [expected], JSON.stringify(text));
      if (expected !== null) withCloser += 1;
    }
    assert.ok(withCloser > 500, `閉じのある行が少ない: ${withCloser}`);
  });
});

describe('AO-029: 既存の完全な伏せ字の判定は `existingMarkerSpans` と同じ（H1）', () => {
  it('中身が規則を満たさない `[REDACTED:123]` は伏せ字ではなく、値として伏せる（両経路・両形）', () => {
    for (const text of ['--api_key [REDACTED:123]', '["--api_key","[REDACTED:abc CANARY]"]']) {
      for (const out of [redactText(text), redactReturnedText(text)]) {
        assert.ok(!out.includes('123') && !out.includes('abc CANARY'), `${JSON.stringify(text)} → ${JSON.stringify(out)}`);
        assert.ok(out.includes('[REDACTED]'), out);
      }
    }
    assert.equal(redactText('--api_key [REDACTED:123]'), '--api_key [REDACTED]');
    assert.equal(redactReturnedText('--api_key [REDACTED:123]'), '--api_key [REDACTED]');
    assert.equal(redactText('["--api_key","[REDACTED:abc CANARY]"]'), '["--api_key","[REDACTED]"]');
    assert.equal(redactReturnedText('["--api_key","[REDACTED:abc CANARY]"]'), '["--api_key","[REDACTED]"]');
  });

  it('収集関数: 完全な伏せ字だけで隙間なく埋まる値は範囲を作らない。そうでない値は作る', () => {
    const rangesOf = (text: string): string[] => collectCliValueRanges(text, DEPS).map(([a, b]) => text.slice(a, b));
    assert.deepEqual(rangesOf('--api_key [REDACTED]'), []);
    assert.deepEqual(rangesOf('--api_key [REDACTED:API_KEY]'), []);
    assert.deepEqual(rangesOf('--api_key [REDACTED][REDACTED:API_KEY]'), []);
    assert.deepEqual(rangesOf('--api_key <HOME>'), []);
    assert.deepEqual(rangesOf('["--api_key","[REDACTED]"]'), []);
    assert.deepEqual(rangesOf('--api_key [REDACTED:123]'), ['[REDACTED:123]']);
    assert.deepEqual(rangesOf('--api_key [REDACTED:]'), ['[REDACTED:]']);
    assert.deepEqual(rangesOf('--api_key [REDACTED]x'), ['[REDACTED]x']);
    assert.deepEqual(rangesOf('--api_key x[REDACTED]'), ['x[REDACTED]']);
    assert.deepEqual(rangesOf('--api_key [REDACTED:abc'), ['[REDACTED:abc']);
  });

  it('伏せ字の判定は、前置きの長さ・伏せ字の数に対して線形（枯渇後に、行末までの値が `[REDACTED:` で始まる入力）', () => {
    const unit = '--password [REDACTED:a ';
    const time = (size: number): number => {
      const text = EXHAUST + unit.repeat(Math.ceil(size / unit.length));
      const start = performance.now();
      collectCliValueRanges(text, DEPS);
      return performance.now() - start;
    };
    time(16_384); // 暖機
    const small = Math.max(time(32_768), 1);
    const large = time(131_072);
    // 4 倍の入力で、2 乗なら 16 倍。線形に近ければ 4 倍前後。余裕を見て 10 倍未満
    assert.ok(large / small < 10, `32 KiB: ${small.toFixed(1)} ms, 128 KiB: ${large.toFixed(1)} ms`);
  });
});

describe('AO-029: 引用符の表は、引用符の種類ごとに独立している（R14-M3）', () => {
  it('連なりが非常に長い二重引用符は、単一引用符の要素の閉じにならない（種類と連なりの長さのキーが衝突しない）', () => {
    // 旧実装のキー `種類 * 1_000_003 + r` は、(二重引用符, r = 5_000_015) と (単一引用符, r = 0) が同じ値になっていた
    const run = 5_000_015;
    const inner = `abc${B.repeat(run)}"def`;
    const text = `["--password", '${inner}', "KEEP"]`;
    const ranges = collectCliValueRanges(text, DEPS).filter(([, , origin]) => origin === 2);
    assert.equal(ranges.length, 1);
    const [a, b] = ranges[0]!;
    assert.equal(b - a, inner.length);
    assert.equal(text.slice(a, a + 6), 'abc' + B.repeat(3));
    assert.equal(text.slice(b - 4, b), `${B}"def`.slice(-4));
    assert.equal(text.slice(b), `', "KEEP"]`);
  });

  it('連なりが長い二重引用符・単一引用符が混ざる行でも、閉じ引用符は種類ごとに決まる（短い入力）', () => {
    const text = `["--password", '${B.repeat(40)}"x${B.repeat(9)}"y', "--token", "${B.repeat(3)}'z'"]`;
    const picked = collectCliValueRanges(text, DEPS).map(([a, b]) => text.slice(a, b));
    assert.deepEqual(picked, [`${B.repeat(40)}"x${B.repeat(9)}"y`, `${B.repeat(3)}'z'`]);
  });
});

describe('AO-029: JSON エスケープ空白・AO-027 の空白の扱い（独立再レビュー R15 の裁定）', () => {
  const wrap = (text: string, depth: number): string => { let x = text; for (let k = 0; k < depth; k += 1) x = JSON.stringify(x).slice(1, -1); return x; };
  // 値の位置のバックスラッシュ + `f`・Unicode 空白は、7a9e48b（R14 の修正）で「区切り」として読んで後退した。9b92d6c の挙動（値の語として伏せる）に戻した
  const PINS: Array<[string, string]> = [
    [`--api_key ${B}foo KEEP`, '--api_key [REDACTED] KEEP'],
    [`--api_key ${B}f KEEP`, '--api_key [REDACTED] KEEP'],
    [`--api_key ${B}u000b KEEP`, '--api_key [REDACTED] KEEP'],
    [`--api_key ${B}u3000x KEEP`, '--api_key [REDACTED] KEEP'],
    ['--api_key \u3000x KEEP', '--api_key \u3000[REDACTED] KEEP'], // 実際の全角空白は、区切りとして読み飛ばす（空白は残る）
  ];
  for (const [input, expected] of PINS) {
    for (let depth = 0; depth <= 2; depth += 1) {
      it(`${JSON.stringify(input)}（JSON の包み ${depth} 段）は、値として伏せる（9b92d6c と同じ）`, () => {
        const text = depth === 0 ? input : `{"cmd":"${wrap(input, depth)}"}`;
        const want = depth === 0 ? expected : `{"cmd":"${expected}"}`;
        assert.equal(redactText(text), want);
        assert.equal(redactReturnedText(text), want);
      });
    }
  }
  it('`--api_key` + 全角空白だけ（値がない）は、AO-029 は範囲を作らない（9b92d6c と同じ）', () => {
    assert.deepEqual(collectCliValueRanges('--api_key \u3000', DEPS), []);
  });
  it('区切りにしない文字（`\\q`・桁の足りない `\\u00a`・AO-027 の空白でない `\\u0041`）は、値の語として読む', () => {
    for (const esc of [`${B}q`, `${B}u00a`, `${B}u0041`]) {
      const text = `run --api_key${esc}CANARY KEEP`;
      assert.deepEqual(collectCliValueRanges(text, DEPS), [], JSON.stringify(esc));
    }
  });
});

describe('AO-030: JSON エスケープ空白を、CLI 値の区切り・頭の直前・引用符と argv の隣で読む（Issue #72）', () => {
  /** ASCII 以外も `\uXXXX` で書く JSON 文字列化を `depth` 回重ね、`{"cmd":"…"}` に入れる。 */
  const wrapAscii = (text: string, depth: number): string => {
    let x = text;
    for (let k = 0; k < depth; k += 1) x = JSON.stringify(x).slice(1, -1).replace(/[^\x00-\x7f]/g, (ch) => `${B}u${ch.charCodeAt(0).toString(16).padStart(4, '0')}`);
    return depth === 0 ? x : `{"cmd":"${x}"}`;
  };
  const SPACES = ['\t', '\v', '\f', '\u0085', '\u00a0', '\u1680', '\u180e', '\u2003', '\u200b', '\u2028', '\u202f', '\u205f', '\u2060', '\u3000', '\ufeff'];
  const FORMS: ReadonlyArray<readonly [string, (space: string) => string]> = [
    ['フラグと値の間', (s) => `run --api_key${s}CANARY KEEP`],
    ['フラグと引用符で囲む値の間', (s) => `run --api_key${s}"one CANARY" KEEP`],
    ['連続する区切り', (s) => `run --api_key${s}\f CANARY KEEP`],
    ['フラグの頭の直前', (s) => `cmd${s}--api_key CANARY KEEP`],
    ['開き引用符の直前', (s) => `cmd${s}"--password=abc CANARY" KEEP`],
    ['開き単一引用符の直前', (s) => `cmd${s}'--password=abc CANARY' KEEP`],
    ['argv の `,` の前後', (s) => `["--password"${s},${s}"CANARY", "KEEP"]`],
  ];
  for (const [name, form] of FORMS) {
    it(`${name}: 包みの深さ 0〜3 で値が残らず、後ろの語が残る`, () => {
      for (const space of SPACES) {
        for (let depth = 0; depth <= 3; depth += 1) {
          const text = wrapAscii(form(space), depth);
          for (const out of [redactText(text), redactReturnedText(text)]) {
            assert.ok(!out.includes('CANARY'), `残留: ${JSON.stringify(text)} → ${JSON.stringify(out)}`);
            assert.ok(out.includes('KEEP'), `伏せすぎ: ${JSON.stringify(text)} → ${JSON.stringify(out)}`);
          }
        }
      }
    });
  }
  it('整形された JSON の配列を文字列に包んだ形（`\\n` + インデント）は、次の要素を伏せる', () => {
    for (let depth = 1; depth <= 3; depth += 1) {
      const text = wrapAscii(JSON.stringify(['--password', 'CANARY', 'KEEP'], null, 2), depth);
      for (const out of [redactText(text), redactReturnedText(text)]) assert.ok(!out.includes('CANARY') && out.includes('KEEP'), JSON.stringify(out));
    }
  });
  it('区切りの後ろの、バックスラッシュで始まる値は、先頭から伏せる（連なりの長さが違うエスケープを区切りとして消費しない）', () => {
    for (let depth = 1; depth <= 3; depth += 1) {
      const text = wrapAscii(`run --api_key\f${B}foo KEEP`, depth);
      const want = `{"cmd":"run --api_key${B.repeat(2 ** (depth - 1))}f[REDACTED] KEEP"}`;
      assert.equal(redactText(text), want);
      assert.equal(redactReturnedText(text), want);
    }
  });
  it('開き引用符の直前がエスケープ空白のとき、開き引用符としない読みの範囲も残す', () => {
    const text = String.raw`{"cmd":"[\"run\",\n\"--password=abc\",\n\"KEEP\"]"}`;
    const picked = collectCliValueRanges(text, DEPS).map(([a, b]) => text.slice(a, b));
    assert.deepEqual(picked, [String.raw`abc\",\n\"KEEP\"]`, 'abc']);
  });
  it('K17（残る既知の取りこぼし）: 実際の空白の後ろのエスケープ空白は値の先頭とも読めるので、値として伏せ、次の語は伏せない', () => {
    const text = `run --api_key ${B}f CANARY KEEP`;
    assert.equal(redactText(text), 'run --api_key [REDACTED] CANARY KEEP');
    assert.equal(redactReturnedText(text), 'run --api_key [REDACTED] CANARY KEEP');
  });
  it('エスケープ空白の後ろの値が後続のフラグを含んでも、後続パスが伏せる値を残さない（独立レビュー R1-1）', () => {
    const text = JSON.stringify({ cmd: `--api_key\f:--password one${B}\nCANARY KEEP` });
    for (const out of [redactText(text), redactReturnedText(text)]) assert.ok(!out.includes('CANARY') && out.includes('KEEP'), JSON.stringify(out));
  });
  it('後続パスの値を守るために読みを合わせても、同じ行の別のエスケープ空白の値を残さない（独立レビュー R2-1）', () => {
    const later = `--api_key\f:--password one${B}\nCANARY KEEP`;
    const pem = '-----BEGIN PRIVATE KEY----- QUJD -----END PRIVATE KEY-----';
    for (const cmd of [`--token\fSECRET KEEP ${later}`, `${later} --token\fSECRET KEEP`, `${pem} --token\fSECRET KEEP ${later}`, `--token\fSECRET KEEP ${pem} ${later}`]) {
      const text = JSON.stringify({ cmd });
      for (const redact of [redactText, redactReturnedText]) {
        const out = redact(text);
        assert.ok(!out.includes('CANARY') && !out.includes('SECRET') && !out.includes('QUJD'), JSON.stringify(out));
        assert.ok(out.includes('KEEP'), JSON.stringify(out));
        assert.equal(redact(out), out);
      }
    }
  });
  it('AO-029 なしの読みへ戻る形でも、エスケープ空白の値を残さない', () => {
    const text = `{"cmd":"--token${B}fSECRET KEEP"} '--password='a" b' Bearer abc"one CANARY"`;
    for (const out of [redactText(text), redactReturnedText(text)]) assert.ok(!out.includes('SECRET') && !out.includes('CANARY') && out.includes('KEEP'), JSON.stringify(out));
  });
  it('長いエスケープ空白の並びでも、走査は線形', () => {
    const time = (size: number): number => {
      const text = `--password${`${B}f`.repeat(size)}x `.repeat(4) + `--password${B.repeat(size)}`.repeat(4) + `["--password"${`${B}t`.repeat(size)}`;
      const start = performance.now(); collectCliValueRanges(text, DEPS); return performance.now() - start;
    };
    time(4096);
    const small = Math.max(time(16_384), 2);
    assert.ok(time(65_536) / small < 10);
  });
});

describe('AO-029: 現行 B が伏せる範囲を維持する（R16）', () => {
  const input = `${B}"--password=''${B}"b CANARY"`;
  it('K2 の補足では redactText は行末まで伏せ、返却境界は B と同じ断片が残る', () => {
    assert.equal(baselineText(input), `${B}"--password=[REDACTED]`);
    assert.equal(baselineReturned(input), '[REDACTED] CANARY"');
    assert.equal(redactText(input), baselineText(input));
    assert.equal(redactReturnedText(input), baselineReturned(input));
    assert.ok(collectCliValueRanges(input, DEPS).length > 0);
  });

  it('CLI 値の置換が Bearer の先頭を消費する場合も、B の後続パスが伏せる値を両経路で伏せる', () => {
    const text = `'--password='a" b' Bearer abc"one CANARY"`;
    assert.equal(baselineText(text), `'--password='[REDACTED]' Bearer [REDACTED]`);
    assert.equal(baselineReturned(text), `'[REDACTED]' Bearer [REDACTED]`);
    assert.equal(redactText(text), baselineText(text));
    assert.equal(redactReturnedText(text), baselineReturned(text));
  });

  it('秘密値と同じ文字列が別の位置にあるときは、元の位置ごとに判定する', () => {
    const text = `CANARY '--password='a" b' Bearer abc"one CANARY"`;
    assert.equal(redactText(text), `CANARY '--password='[REDACTED]' Bearer [REDACTED]`);
    assert.equal(redactReturnedText(text), `CANARY '[REDACTED]' Bearer [REDACTED]`);
  });

  it('開き引用符がない形（値の中の引用符があっても）は、残らない', () => {
    assert.ok(!redactText(`--password=abc CANARY`).includes('abc'));
    assert.ok(!redactText(`--password=''${B}"b CANARY"`).includes('CANARY'), '開き引用符がなければ、行末まで伏せる（K2 ではない）');
  });
});
