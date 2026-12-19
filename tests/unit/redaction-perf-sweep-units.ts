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
