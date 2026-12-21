/**
 * AO-029（Issue #64）: JSON に包んだコマンドラインの深さ（0〜3）と、引用符・エスケープの組み合わせの回帰テスト（AO-004 §4.7 の R3 の読み J と D0〜D3）。
 * シェルのコマンドを、JSON 文字列として 0〜3 回包み（`JSON.stringify` を繰り返し、外側の引用符を除く）、`{"cmd":"…"}` に入れる。
 * 深さが決められないので、5 通りの読みの最長を採る。どの深さでも、値（`CANARY` を含む語）が残らず、後ろの語（`KEEP`・`OTHER`）が残ることを、出力の完全一致で固定する。
 * すべて合成値。
 */
import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { redactReturnedText } from '../../src/core/orchestrator/dag-runner.ts';
import { redactText } from '../../src/core/redaction/redact.ts';

const B = '\\';

/** `s` を JSON 文字列として `depth` 回包む（外側の引用符は除く）。 */
function wrapJson(s: string, depth: number): string {
  let x = s;
  for (let i = 0; i < depth; i += 1) x = JSON.stringify(x).slice(1, -1);
  return x;
}

interface DepthCase { name: string; shell: string; expected: ReadonlyArray<readonly [string, string]> }

/** `expected[depth]` = [redactText の出力, 返却境界の出力]。 */
const CASES: readonly DepthCase[] = [
  {
    name: "二重引用符で囲む空白入りの値",
    shell: 'run --password "one two CANARY" KEEP',
    expected: [
      ["{\"cmd\":\"run --password \"[REDACTED]\" KEEP\"}", "{\"cmd\":\"run --password \"[REDACTED]\" KEEP\"}"],
      ["{\"cmd\":\"run --password [REDACTED] KEEP\"}", "{\"cmd\":\"run --password [REDACTED] KEEP\"}"],
      ["{\"cmd\":\"run --password [REDACTED] KEEP\"}", "{\"cmd\":\"run --password [REDACTED] KEEP\"}"],
      ["{\"cmd\":\"run --password [REDACTED] KEEP\"}", "{\"cmd\":\"run --password [REDACTED] KEEP\"}"],
    ],
  },
  {
    name: "単一引用符で囲む空白入りの値",
    shell: "run --password 'one two CANARY' KEEP",
    expected: [
      ["{\"cmd\":\"run --password '[REDACTED]' KEEP\"}", "{\"cmd\":\"run --password '[REDACTED]' KEEP\"}"],
      ["{\"cmd\":\"run --password '[REDACTED]' KEEP\"}", "{\"cmd\":\"run --password '[REDACTED]' KEEP\"}"],
      ["{\"cmd\":\"run --password '[REDACTED]' KEEP\"}", "{\"cmd\":\"run --password '[REDACTED]' KEEP\"}"],
      ["{\"cmd\":\"run --password '[REDACTED]' KEEP\"}", "{\"cmd\":\"run --password '[REDACTED]' KEEP\"}"],
    ],
  },
  {
    name: "バックスラッシュで空白をエスケープした値",
    shell: `run --password one${B} two${B} CANARY KEEP`,
    expected: [
      ["{\"cmd\":\"run --password [REDACTED] KEEP\"}", "{\"cmd\":\"run --password [REDACTED] KEEP\"}"],
      ["{\"cmd\":\"run --password [REDACTED] KEEP\"}", "{\"cmd\":\"run --password [REDACTED] KEEP\"}"],
      ["{\"cmd\":\"run --password [REDACTED] KEEP\"}", "{\"cmd\":\"run --password [REDACTED] KEEP\"}"],
      ["{\"cmd\":\"run --password [REDACTED] KEEP\"}", "{\"cmd\":\"run --password [REDACTED] KEEP\"}"],
    ],
  },
  {
    name: "`=` 形の二重引用符",
    shell: 'run --password="one two CANARY" KEEP',
    expected: [
      ["{\"cmd\":\"run --password=\"[REDACTED]\" KEEP\"}", "{\"cmd\":\"run [REDACTED] KEEP\"}"],
      ["{\"cmd\":\"run --password=[REDACTED] KEEP\"}", "{\"cmd\":\"run [REDACTED] KEEP\"}"],
      ["{\"cmd\":\"run --password=[REDACTED] KEEP\"}", "{\"cmd\":\"run [REDACTED] KEEP\"}"],
      ["{\"cmd\":\"run --password=[REDACTED] KEEP\"}", "{\"cmd\":\"run [REDACTED] KEEP\"}"],
    ],
  },
  {
    name: "語の途中の引用符",
    shell: 'run --password one"two three"CANARY KEEP',
    expected: [
      ["{\"cmd\":\"run --password [REDACTED] KEEP\"}", "{\"cmd\":\"run --password [REDACTED] KEEP\"}"],
      ["{\"cmd\":\"run --password [REDACTED] KEEP\"}", "{\"cmd\":\"run --password [REDACTED] KEEP\"}"],
      ["{\"cmd\":\"run --password [REDACTED] KEEP\"}", "{\"cmd\":\"run --password [REDACTED] KEEP\"}"],
      ["{\"cmd\":\"run --password [REDACTED] KEEP\"}", "{\"cmd\":\"run --password [REDACTED] KEEP\"}"],
    ],
  },
  {
    name: "エスケープした引用符で囲む値",
    shell: `run --password ${B}"one two CANARY${B}" KEEP`,
    expected: [
      ["{\"cmd\":\"run --password [REDACTED] KEEP\"}", "{\"cmd\":\"run --password [REDACTED] KEEP\"}"],
      ["{\"cmd\":\"run --password [REDACTED] KEEP\"}", "{\"cmd\":\"run --password [REDACTED] KEEP\"}"],
      ["{\"cmd\":\"run --password [REDACTED] KEEP\"}", "{\"cmd\":\"run --password [REDACTED] KEEP\"}"],
      ["{\"cmd\":\"run --password [REDACTED] KEEP\"}", "{\"cmd\":\"run --password [REDACTED] KEEP\"}"],
    ],
  },
  {
    name: "閉じない（エスケープした）引用符",
    shell: `run --password one${B}"two CANARY KEEP`,
    expected: [
      ["{\"cmd\":\"run --password [REDACTED]", "{\"cmd\":\"run --password [REDACTED]"],
      ["{\"cmd\":\"run --password [REDACTED]", "{\"cmd\":\"run --password [REDACTED]"],
      ["{\"cmd\":\"run --password [REDACTED]", "{\"cmd\":\"run --password [REDACTED]"],
      ["{\"cmd\":\"run --password [REDACTED]", "{\"cmd\":\"run --password [REDACTED]"],
    ],
  },
  {
    name: "シェルのバックスラッシュ + n",
    shell: `run --password one${B}ntwoCANARY KEEP`,
    expected: [
      ["{\"cmd\":\"run --password [REDACTED] KEEP\"}", "{\"cmd\":\"run --password [REDACTED] KEEP\"}"],
      ["{\"cmd\":\"run --password [REDACTED] KEEP\"}", "{\"cmd\":\"run --password [REDACTED] KEEP\"}"],
      ["{\"cmd\":\"run --password [REDACTED] KEEP\"}", "{\"cmd\":\"run --password [REDACTED] KEEP\"}"],
      ["{\"cmd\":\"run --password [REDACTED] KEEP\"}", "{\"cmd\":\"run --password [REDACTED] KEEP\"}"],
    ],
  },
  {
    name: "シェルのバックスラッシュ + t",
    shell: `run --password one${B}ttwoCANARY KEEP`,
    expected: [
      ["{\"cmd\":\"run --password [REDACTED] KEEP\"}", "{\"cmd\":\"run --password [REDACTED] KEEP\"}"],
      ["{\"cmd\":\"run --password [REDACTED] KEEP\"}", "{\"cmd\":\"run --password [REDACTED] KEEP\"}"],
      ["{\"cmd\":\"run --password [REDACTED] KEEP\"}", "{\"cmd\":\"run --password [REDACTED] KEEP\"}"],
      ["{\"cmd\":\"run --password [REDACTED] KEEP\"}", "{\"cmd\":\"run --password [REDACTED] KEEP\"}"],
    ],
  },
  {
    name: "エスケープした空白と引用符の値（後ろの語は別）",
    shell: `run --password a${B} b${B}"c OTHER KEEP`,
    expected: [
      ["{\"cmd\":\"run --password [REDACTED] OTHER KEEP\"}", "{\"cmd\":\"run --password [REDACTED] OTHER KEEP\"}"],
      ["{\"cmd\":\"run --password [REDACTED] OTHER KEEP\"}", "{\"cmd\":\"run --password [REDACTED] OTHER KEEP\"}"],
      ["{\"cmd\":\"run --password [REDACTED] OTHER KEEP\"}", "{\"cmd\":\"run --password [REDACTED] OTHER KEEP\"}"],
      ["{\"cmd\":\"run --password [REDACTED] OTHER KEEP\"}", "{\"cmd\":\"run --password [REDACTED] OTHER KEEP\"}"],
    ],
  },
];

describe('AO-029: JSON の包みの深さ 0〜3 × 引用符・エスケープの組み合わせ', () => {
  for (const c of CASES) {
    for (let depth = 0; depth <= 3; depth += 1) {
      it(`${c.name}（深さ ${depth}）`, () => {
        const input = `{"cmd":"${wrapJson(c.shell, depth)}"}`;
        const [unit, boundary] = c.expected[depth]!;
        assert.equal(redactText(input), unit, `redactText: ${JSON.stringify(input)}`);
        assert.equal(redactReturnedText(input), boundary, `返却境界: ${JSON.stringify(input)}`);
        for (const out of [unit, boundary]) assert.ok(!/CANARY|one|two/.test(out), `値が残る: ${JSON.stringify(out)}`);
        assert.equal(redactText(unit), unit, 'redactText の冪等性');
        assert.equal(redactReturnedText(boundary), boundary, '返却境界の冪等性');
      });
    }
  }
});
