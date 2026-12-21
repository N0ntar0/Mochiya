/**
 * AO-027 独立レビュー R2: 性能スイープの単位。文法の部品（スキーム語 × 空白・制御文字 × 値の先頭文字 × 引用・エスケープ・CLI・多重 JSON の断片）を組み合わせた短い単位を、
 * 16 KiB / 32 KiB / 64 KiB に繰り返して `redactText` と返却境界の時間を測る。代表（`SWEEP_REPRESENTATIVE`）は CI の性能回帰テスト、全組み合わせ（`SWEEP_FULL`）は
 * `scripts/perf-sweep-redaction.ts` が回す。単位はすべて合成値で、実在形式の文字列は含まない。
 */

export const SWEEP_SCHEMES: readonly string[] = ['Bearer', 'Basic', 'Token', 'bearer'];
/** スキームと値の間の空白（ASCII・垂直タブ・フォームフィード・Unicode 空白・ゼロ幅）。 */
export const SWEEP_SPACES: readonly string[] = [' ', '\t', '\u000b', '\f', '　', ' ', ' ', '​'];
/** 値の先頭の文字（読みの再利用から外れやすい `:` `\` と、引用符・区切り）。 */
export const SWEEP_HEADS: readonly string[] = [':', '\\', '"', "'", '=', ',', 'a'];
/** 値の続き（引用・エスケープ引用・CLI・多重 JSON・継続行の断片）。 */
export const SWEEP_FRAGMENTS: readonly string[] = ['a', '"a"', '\\"a\\"', '\\\\\\"x\\\\\\\\\\\\"', ' --password a', ' --password=a,b', 'x"y"', '\\ a', '\n  DEMOVALUE'];

export type SweepUnit = { name: string; unit: string };

function build(schemes: readonly string[], spaces: readonly string[], heads: readonly string[], fragments: readonly string[]): SweepUnit[] {
  const units: SweepUnit[] = [];
  for (const scheme of schemes) for (const space of spaces) for (const head of heads) for (const fragment of fragments) {
    const unit = `${scheme}${space}${head}${fragment}`;
    units.push({ name: JSON.stringify(unit), unit });
  }
  return units;
}

/** 全組み合わせ（4 × 8 × 7 × 9 = 2,016 単位）。 */
export const SWEEP_FULL: readonly SweepUnit[] = build(SWEEP_SCHEMES, SWEEP_SPACES, SWEEP_HEADS, SWEEP_FRAGMENTS);

/** CI の性能回帰テストに使う代表（2 × 3 × 4 × 4 = 96 単位）。 */
export const SWEEP_REPRESENTATIVE: readonly SweepUnit[] = build(['Bearer', 'Basic'], [' ', '\u000b', '　'], [':', '\\', '"', 'a'], ['a', '\\"a\\"', ' --password=a,b', 'x"y"']);

/** 単位を繰り返して、およそ `size` 文字にする。 */
export function repeatTo(unit: string, size: number): string {
  return unit.repeat(Math.ceil(size / unit.length)).slice(0, size);
}

/** 1 回だけ計測する時間（ミリ秒）。 */
export function timeOf(fn: () => unknown): number {
  const started = performance.now();
  fn();
  return performance.now() - started;
}

/** 長い単一の区画の形（独立レビュー R3）: 大きさ（文字数）から入力を作る。 */
export type SweepShape = { name: string; build: (size: number) => string };

/** 長い区画の前（キー・スキーム・コマンドライン引数・引用符の開き）。 */
export const SHAPE_PREFIXES: readonly string[] = ['password="', "password='", 'password=', '--password ', '--password=', '--password "', 'Bearer ', 'Bearer "', '"secret": "', 'secret\\": \\"', 'Cookie: "', 'Authorization: "'];
/** 長い区画の本体（1 文字の反復）。バックスラッシュ列・引用区画の中身・空白列（ASCII・タブ・全角・ゼロ幅）。 */
export const SHAPE_BODIES: readonly string[] = ['\\', 'a', ' ', '\t', '　', '​', '"', '\\"'];
/** 長い区画のあと（閉じ引用符・終端記号・次のキー・継続行）。 */
export const SHAPE_TERMINATORS: readonly string[] = ['', 'x":"abc"', '"', '",x', '"\n', '}\n', '\n  DEMOVALUE', ' --password a', '":"b"', '\\'];

/** 長い単一の区画 × 前 × 終端（12 × 8 × 10 = 960 形）。 */
export const SWEEP_LONG_SEGMENTS: readonly SweepShape[] = SHAPE_PREFIXES.flatMap((prefix) =>
  SHAPE_BODIES.flatMap((body) =>
    SHAPE_TERMINATORS.map((terminator) => ({
      name: JSON.stringify(`${prefix}${body}…${terminator}`),
      build: (size: number) => `${prefix}${body.repeat(Math.max(1, Math.floor((size - prefix.length - terminator.length) / body.length)))}${terminator}`,
    })),
  ),
);

/** 空の区画の反復（`pwd=""` 等）。区切りは、なし・空白・`,`・改行。 */
export const EMPTY_SEGMENTS: readonly string[] = ['pwd=""', 'pwd=a""', 'pwd=a"" ', '--password a""', 'password=""""',  'password=""', "password=''", 'password=\\"\\"', '--password ""', '--password=""', 'Bearer ""', 'Basic ""', '"secret": ""', 'token:""', 'Cookie: ""', 'Authorization: ""'];
export const EMPTY_JOINERS: readonly string[] = ['', ' ', ',', '\n'];
export const SWEEP_EMPTY_SEGMENTS: readonly SweepShape[] = EMPTY_SEGMENTS.flatMap((segment) =>
  EMPTY_JOINERS.map((joiner) => ({ name: JSON.stringify(`${segment}${joiner}…`), build: (size: number) => repeatTo(`${segment}${joiner}`, size) })),
);

/**
 * キーの連なり（`pwd=pwd=pwd=…`）+ 空・短い引用の反復（独立レビュー R8）。多数のキーが、同じ末尾（空の引用の並び）を終端として読み直す・trim し直す 2 乗時間を見る。
 * `pushRange` の末尾の空の引用の除去が、範囲ごとに同じ末尾を走査して 2 乗になっていた（`pwd=` × N + `""` × M。128 KiB で 1.4 s）。
 */
export const CHAIN_FRONTS: readonly string[] = ['pwd=', 'password=', 'pwd=a', 'token:', 'Bearer ', '--password ', '--password=', '"secret": ', 'Cookie:'];
export const CHAIN_TAILS: readonly string[] = ['""', "''", '"', "'", '\\"\\"', ' ""', '\n""', '"a"', '""x', '"" ', '\\'];
export const SWEEP_CHAINS: readonly SweepShape[] = CHAIN_FRONTS.flatMap((front) =>
  CHAIN_TAILS.map((tail) => ({
    name: JSON.stringify(`${front}…${tail}…`),
    build: (size: number) => front.repeat(Math.floor(size / 2 / front.length)) + tail.repeat(Math.ceil(size / 2 / tail.length)),
  })),
);

/**
 * ヘッダーの折り返し（`Authorization:` + 改行 + 空白）の反復 + 末尾（独立レビュー R12 の M1）。値が折り返された次の行から始まるヘッダーが並ぶと、
 * 値の終端（折り返しの連なりの終わり）まで走査してから別の行と分かる処理を、ヘッダーごとに繰り返して 2 乗時間になっていた（32 → 64 KiB で 3.97 倍）。
 */
export const FOLD_HEADS: readonly string[] = ['Authorization:', 'Proxy-Authorization:', 'Cookie:', 'Set-Cookie:', 'Authorization: ', 'Authorization:\t', '"Authorization":', 'authorization :'];
export const FOLD_BREAKS: readonly string[] = ['\n ', '\r\n\t', '\n  ', '\n\t ', '\r ', '\n'];
export const FOLD_TAILS: readonly string[] = ['sample', '"sample"', ' x', '\n  CANARY', ''];
export const SWEEP_HEADER_FOLDS: readonly SweepShape[] = FOLD_HEADS.flatMap((head) =>
  FOLD_BREAKS.flatMap((brk) =>
    FOLD_TAILS.map((tail) => ({
      name: JSON.stringify(`${head}${brk}…${tail}`),
      build: (size: number) => `${head}${brk}`.repeat(Math.max(1, Math.floor((size - tail.length) / (head.length + brk.length)))) + tail,
    })),
  ),
);

/**
 * 反復する前半（ヘッダー・キー・空の区画・スキーム）+ 長い末尾（バックスラッシュ + 改行、空白・制御文字、引用符なしの長い語）の組み合わせ（独立レビュー R4）。
 * 前半が多数の範囲を作り、末尾が同じ位置まで読まれる（各範囲が同じ末尾を読み直す・切り出す）ときの 2 乗時間を見る。
 */
export const FRONT_UNITS: readonly string[] = ['Cookie:"pwd="\n', 'Cookie: "x"\n', 'Authorization:"a"\n', 'pwd=""', "password=''", '--password ""', '--password=""', 'Bearer ""', 'Basic ""', '"secret":""', 'token:"" ', 'Set-Cookie: "a=1"\n', '"--pwd=x"\n', "'--password abc'\n"];
/** 長い末尾: `[先頭の 1 文字列, 反復する単位]`。 */
export const TAIL_UNITS: ReadonlyArray<readonly [string, string]> = [
  ['', '\\\n '],
  ['"', '\\\n '],
  ['a', '\v'],
  ['a', '\f'],
  ['a', ' '],
  ['a', '\t'],
  ['a', '　'],
  ['a', '\u200b'],
  ['', 'a'],
  ['"', 'a'],
  ["'", 'a\\'],
  ['', '\\'],
  ['"', '\\"'],
  ['', '\\\\\n'],
  ['"\n', '  '],
];

export const SWEEP_FRONT_TAIL: readonly SweepShape[] = FRONT_UNITS.flatMap((front) =>
  TAIL_UNITS.map(([head, unit]) => ({
    name: JSON.stringify(`${front}…${head}${unit}…`),
    build: (size: number) => (repeatTo(front, Math.floor(size / 2)) + head + unit.repeat(Math.ceil(size / unit.length))).slice(0, size),
  })),
);

/**
 * AO-029（Issue #64）: コマンドライン引数の値の文法の形。AO-029 は、物理改行を含まない入力にだけ適用する（AO-004 §4.7 の R9）ので、単位に改行を含めない。
 * 短い単位の反復（フラグが密に並ぶ）と、頭の名前が重なる入力（`('--password.').repeat(n) + ' x'`）で、フラグごとの語の読み・区画の判定が 2 乗にならないことを見る。
 */
export const CLI_VALUE_UNITS: readonly string[] = [
  '--password x ', '--password=x ', '--password "a ', '--password \\"a ', '--password \\\\\\"a ', '--password\u3000x\u3000', '["--password", "a"],', '"--password=x" ',
  'x "--password=a" ', '--api_key one\\ ', '"--password one\\\\\\ntwoCANARY" ', '--token=a,"b c" ', '-p --password= ', '--password=""',
];
/** 引用符の直前のバックスラッシュを 30〜80 個と変えた、閉じない引用符の値の前置き（語の読みの予算を使い切る）。 */
export const CLI_EXHAUST_PREFIX: string = Array.from({ length: 51 }, (_, k) => `--password ${'\\'.repeat(30 + k)}"a `).join('');
export const CLI_EXHAUSTED_UNITS: readonly string[] = [
  '--password [REDACTED:a ', '--password [REDACTED:\\"a ', '["--api_key","[REDACTED:abc ', '--password \\"[REDACTED:a ', '--api_key=a ', '["--password", "a"], ', '"--password","\\"a",',
];
export const SWEEP_CLI_VALUE_SHAPES: readonly SweepShape[] = [
  ...CLI_VALUE_UNITS.map((unit) => ({ name: `AO-029: ${JSON.stringify(unit)} の反復`, build: (size: number) => repeatTo(unit, size) })),
  { name: "AO-029: ('--password.') の反復 + ' x'", build: (size: number) => '--password.'.repeat(Math.floor(size / 11)) + ' x' },
  // 予算を使い切った後の反復（独立レビュー R13 の H2・M1）: 前置きは、引用符の直前のバックスラッシュを 30〜80 個と変えた閉じない引用符の値（互いに閉じにならないので、頭ごとに行末まで走査して予算を使い切る）。
  // 後ろの単位は、枯渇後に値が行末までになる形で、伏せ字の判定（`[REDACTED:` で始まる値）・argv の要素・`=` 形を含む
  ...CLI_EXHAUSTED_UNITS.map((unit) => ({ name: `AO-029: 予算の枯渇 + ${JSON.stringify(unit)} の反復`, build: (size: number) => CLI_EXHAUST_PREFIX + repeatTo(unit, size) })),
];

/** CI の性能回帰テストに使う代表: 前 6 × 本体 4（バックスラッシュ列・文字・ASCII 空白・全角空白）× 終端すべて（240 形）+ 空の区画の反復すべて（48 形）。 */
const REPRESENTATIVE_PREFIXES = new Set(['password="', '--password ', '--password=', 'Bearer ', '"secret": "', 'Cookie: "']);
const REPRESENTATIVE_BODIES = new Set(['\\', 'a', ' ', '　']);
export const SWEEP_SHAPES_REPRESENTATIVE: readonly SweepShape[] = [
  ...SHAPE_PREFIXES.filter((prefix) => REPRESENTATIVE_PREFIXES.has(prefix)).flatMap((prefix) =>
    SHAPE_BODIES.filter((body) => REPRESENTATIVE_BODIES.has(body)).flatMap((body) =>
      SHAPE_TERMINATORS.map((terminator) => ({
        name: JSON.stringify(`${prefix}${body}…${terminator}`),
        build: (size: number) => `${prefix}${body.repeat(Math.max(1, Math.floor((size - prefix.length - terminator.length) / body.length)))}${terminator}`,
      })),
    ),
  ),
  ...SWEEP_EMPTY_SEGMENTS,
  ...SWEEP_CHAINS.filter((shape, index) => index % 3 === 0),
  ...SWEEP_HEADER_FOLDS.filter((shape, index) => index % 4 === 0),
  ...SWEEP_FRONT_TAIL.filter((shape, index) => index % 2 === 0),
  // 独立レビュー R4 の再現式そのもの
  { name: 'R4-H3', build: (size) => ('Cookie:"pwd="\n'.repeat(Math.floor(size / 28)) + '"' + '\\\n '.repeat(size)).slice(0, size) },
  { name: 'R5-H4', build: (size) => repeatTo('"--pwd=x"\n', size) },
  { name: 'R4-H4', build: (size) => 'pwd=""'.repeat(Math.floor(size / 12)) + 'a' + '\v'.repeat(size / 2 - 1) },
  ...SWEEP_CLI_VALUE_SHAPES,
];

/** 3 回計測した最小の時間（ミリ秒）。CI の実行環境の揺れ（GC・他のジョブ）で 1 回だけ遅い計測を、2 乗傾向の誤検出にしない。 */
export function bestOf(fn: () => unknown, runs = 3): number {
  let best = Number.POSITIVE_INFINITY;
  for (let k = 0; k < runs; k += 1) best = Math.min(best, timeOf(fn));
  return best;
}
