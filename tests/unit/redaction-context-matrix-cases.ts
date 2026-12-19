/**
 * AO-026 独立レビュー R2: 文脈依存の規則（認証スキーム・秘密キー・コマンドライン引数・ヘッダー・Cookie）の組み合わせ網羅テストの入力を作る。
 * `redaction-embedded-tokens.test.ts`（`redactText` 単体）と `failover-and-dag-runner.test.ts`（dag-runner の返却境界）が共有する。
 *
 * 入力は、接頭辞 × 要素（1〜3 個の連鎖）× 値の形 の直積。値はすべて合成値で、値に埋めたカナリア文字列が出力に残らないことを確かめる。
 */

/** 値に埋めるカナリア文字列（合成値）。 */
export const CANARY = 'CANARYZQ';
/** 出力に残ってはならない断片（カナリアと、引用値・継続行の前後の語）。 */
export const LEAK_FRAGMENTS: readonly string[] = [CANARY, 'oneZQ', 'twoZQ', 'DEMOVALUE'];

/** 接頭辞（要素の直前に付ける。`build` は英数字、`x_` / `x.` は区切り付き）。 */
export const MATRIX_PREFIXES: readonly string[] = ['', 'build', 'x_', 'x.'];

/** 追加の接頭辞（直前が区切り記号・改行の形。件数が多いため、決定的に間引いて使う）。 */
export const MATRIX_EXTRA_PREFIXES: readonly string[] = ['(', '[', '{', ',', ';', '=', '\n'];

/** スキーム・秘密キー・コマンドライン引数・ヘッダー。引用符で始まる要素とコマンドライン引数には接頭辞を付けない。 */
export const MATRIX_ELEMENTS: readonly string[] = [
  'Bearer',
  'Basic',
  'Token',
  'token:',
  'password=',
  'api_key:',
  'client_secret=',
  'Authorization:',
  'Cookie:',
  'Set-Cookie:',
  '--password',
  '--apiKey',
  '--Password',
  '-token',
  '"password":',
];

/** 値の形（連鎖の最後に置く）。 */
export const MATRIX_VALUE_FORMS: ReadonlyArray<{ name: string; value: string }> = [
  { name: '素の値', value: CANARY },
  { name: '二重引用', value: `"oneZQ ${CANARY} twoZQ"` },
  { name: '単一引用', value: `'oneZQ ${CANARY} twoZQ'` },
  { name: 'エスケープ引用', value: `\\"oneZQ ${CANARY} twoZQ\\"` },
  { name: '継続行', value: `DEMOVALUE\n  ${CANARY}` },
];

function isPrefixable(element: string): boolean {
  return !element.startsWith('"') && !element.startsWith('-');
}

/** 連鎖（1〜3 個）の全組み合わせ。 */
export function matrixChains(): string[][] {
  const chains: string[][] = [];
  for (const a of MATRIX_ELEMENTS) {
    chains.push([a]);
    for (const b of MATRIX_ELEMENTS) {
      chains.push([a, b]);
      for (const c of MATRIX_ELEMENTS) chains.push([a, b, c]);
    }
  }
  return chains;
}

/**
 * 接頭辞を付けた連鎖と値の形から、合成入力を作る。接頭辞は `first`（先頭の要素だけ）か `all`（付けられる要素すべて）。
 */
export function buildMatrixInput(prefix: string, mode: 'first' | 'all', chain: readonly string[], value: string): string {
  const words = chain.map((element, index) => (isPrefixable(element) && (mode === 'all' || index === 0) ? `${prefix}${element}` : element));
  return `${words.join(' ')} ${value}`;
}

/**
 * 全入力（接頭辞 × 付け方 × 連鎖 × 値の形）。`stride` を指定すると、連鎖の単位（接頭辞 × 付け方 × 連鎖）で決定的に間引き
 * （`unit % stride === offset`）、採った単位では値の形を全件展開する。値の形は連鎖の内側に並ぶため、値の形の数の倍数で間引くと
 * 1 種類の値の形しか残らない（R3-7）。
 */
export function* matrixInputs(stride = 1, offset = 0, prefixes: readonly string[] = MATRIX_PREFIXES): Generator<{ label: string; input: string }> {
  const chains = matrixChains();
  let unit = 0;
  for (const prefix of prefixes) {
    for (const mode of prefix === '' ? (['first'] as const) : (['first', 'all'] as const)) {
      for (const chain of chains) {
        if (unit % stride === offset) {
          for (const form of MATRIX_VALUE_FORMS) {
            yield { label: `${JSON.stringify(prefix)}/${mode}/${chain.join(' ')}/${form.name}`, input: buildMatrixInput(prefix, mode, chain, form.value) };
          }
        }
        unit += 1;
      }
    }
  }
}
