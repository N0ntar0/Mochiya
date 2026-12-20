/**
 * 検証・測定スクリプト（`scripts/perf-*.ts`・`scripts/fuzz-redaction-vs-main.ts`）の引数の読み取り。
 *
 * オプション自体の省略（既定値を使う）と、指定したオプションの値の欠落（`--seed` が末尾にある・次が別のオプション）を区別する。
 * 後者は既定値に戻さず、終了コード 2 で終える（黙って別の条件で測定・検証を成功にしない）。
 */

function fail(message: string): never {
  console.error(message);
  process.exit(2);
}

/** オプションが指定されているか。 */
export function hasFlag(name: string, argv: readonly string[] = process.argv): boolean {
  return argv.includes(name);
}

/**
 * オプションの値（生の文字列）。省略なら `undefined`。指定されているのに値がない（末尾・次が別のオプション）ならエラー。
 * 同じオプションの重複指定もエラー（最初の出現だけを見て、後ろの値の欠落・不正値を見逃さない）。
 */
export function rawArg(name: string, argv: readonly string[] = process.argv): string | undefined {
  const at = argv.indexOf(name);
  if (at === -1) return undefined;
  if (argv.indexOf(name, at + 1) !== -1) fail(`${name} は 1 回だけ指定する`);
  const value = argv[at + 1];
  if (value === undefined || value.startsWith('--')) fail(`${name} には値が必要: ${JSON.stringify(value ?? '')}`);
  return value;
}

/** 文字列の引数。省略なら `fallback`、値の欠落はエラー。 */
export function stringArg(name: string, fallback: string, argv: readonly string[] = process.argv): string {
  return rawArg(name, argv) ?? fallback;
}

/** 正の安全な整数の引数（測定回数・件数・乱数の種）。小数・桁区切り・0 以下・数でない値・値の欠落はエラー。 */
export function positiveIntArg(name: string, fallback: number, argv: readonly string[] = process.argv): number {
  const raw = rawArg(name, argv);
  if (raw === undefined) return fallback;
  const value = Number(raw);
  if (!/^\d+$/.test(raw) || !Number.isSafeInteger(value) || value < 1) fail(`${name} は 1 以上の整数（桁区切りなし）で指定する: ${JSON.stringify(raw)}`);
  return value;
}

/** 0 以上の整数の引数（`--show` の件数）。 */
export function nonNegativeIntArg(name: string, fallback: number, argv: readonly string[] = process.argv): number {
  const raw = rawArg(name, argv);
  if (raw === undefined) return fallback;
  const value = Number(raw);
  if (!/^\d+$/.test(raw) || !Number.isSafeInteger(value)) fail(`${name} は 0 以上の整数（桁区切りなし）で指定する: ${JSON.stringify(raw)}`);
  return value;
}

/** 正の数（小数可）の引数（倍率の上限）。数でない・0 以下・値の欠落はエラー。 */
export function positiveNumberArg(name: string, fallback: number, argv: readonly string[] = process.argv): number {
  const raw = rawArg(name, argv);
  if (raw === undefined) return fallback;
  const value = Number(raw);
  if (raw.trim() === '' || !Number.isFinite(value) || value <= 0) fail(`${name} は正の数で指定する: ${JSON.stringify(raw)}`);
  return value;
}

/** 値を取るオプションの名前をまとめて検査する（モードによって使わないオプションの値の欠落・重複も、既定値に戻さず拒否する）。 */
export function requireWellFormedOptions(names: readonly string[], argv: readonly string[] = process.argv): void {
  for (const name of names) rawArg(name, argv);
}
