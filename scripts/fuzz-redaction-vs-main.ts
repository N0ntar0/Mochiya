/**
 * `redactText` の main との差分ファジング（AO-026 独立レビュー R4）。
 *
 * 構造化した合成入力（接頭辞・スキーム・秘密キー・コマンドライン引数・ヘッダー・Cookie・メール・URL 認証情報・既知トークン・JWT・
 * 引用符の種類・エスケープの深さ・改行と継続行）を無作為に連結し、各部品の値の位置に固有のカナリアを埋めて、次の 2 種類を数える。
 * - leak: 比較元（既定は `origin/main`）ではカナリアが消えるのに、作業ツリーの実装では残る入力
 * - idem: 比較元では冪等なのに、作業ツリーの実装では冪等でない入力
 * どちらも 0 件であれば、比較元と比べた後退がない。入力はすべて合成値で、実 LLM・認証・ネットワークは使わない。
 * 参考値として、固定点まで繰り返さない 1 回分（`redactTextPass`）の冪等性（`idemSinglePass`）と、固定点までに要した回数の最大値（`maxPasses`）も数える。
 *
 * 使い方: `node scripts/fuzz-redaction-vs-main.ts [--count 200000] [--seed 1] [--ref origin/main]`
 * 比較元の実装は `git show <ref>:src/core/redaction/redact.ts` を一時ディレクトリへ置いて読み込む（リポジトリへは書かない）。
 * 終了コードは、後退が 1 件でもあれば 1。
 */
import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';

type Rng = () => number;
type RedactFn = (text: string) => string;
type FailureKind = 'leak' | 'idem';

/** mulberry32: 再現できる乱数列。 */
function makeRng(seed: number): Rng {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

function pick<T>(rng: Rng, items: readonly T[]): T {
  return items[Math.floor(rng() * items.length)] as T;
}

/** 1 つの入力の中で部品ごとに払い出すカナリア。`tag` は 1 文字で、出力に残った断片（`CANARY<tag>` / `<tag>ZQ`）から出所を特定する。 */
class CanaryBank {
  readonly tags: string[] = [];
  next(): string {
    const tag = String.fromCharCode(97 + this.tags.length);
    this.tags.push(tag);
    return tag;
  }
}

const canaryOf = (tag: string): string => `CANARY${tag}ZQ`;

/** 値の形（引用符の種類・エスケープの深さ・継続行）。 */
function valueForm(rng: Rng, tag: string): string {
  const v = canaryOf(tag);
  return pick(rng, [
    v,
    v,
    `"${v}"`,
    `'${v}'`,
    `"one ${v} two"`,
    `'one ${v} two'`,
    `\\"${v}\\"`,
    `\\"one ${v} two\\"`,
    `\\\\\\"${v}\\\\\\"`,
    `\\\\\\"one ${v} two\\\\\\"`,
    `"${v}`,
    `\\"${v}`,
    `DEMO\n  ${v}`,
    `DEMO\r\n\t${v}`,
    `"one\n${v}"`,
    `${v}\\"`,
    `${v}"`,
    // 値の位置に、別の引用付きキー（エスケープの深さが違う形を含む）が来る形
    `\\"password": ${v}`,
    `"password": ${v}`,
    `password="password": ${v}`,
    `\\"password\\": ${v}`,
    `'secret': ${v}`,
    `"token"=${v}`,
    `\\\\\\"api_key\\"=${v}`,
  ]);
}

const KEYS: readonly string[] = ['password', 'token', 'secret', 'api_key', 'client_secret', 'Authorization', 'buildtoken', 'x-api-key', 'refresh_token', 'Password', 'apiKey', 'csrf-token'];

/** キーの引用の形。`\"k"` のように開きと閉じでエスケープの深さが違う形を含む。 */
function quoteKey(rng: Rng, key: string): string {
  return pick(rng, [
    key,
    key,
    `"${key}"`,
    `'${key}'`,
    `\\"${key}\\"`,
    `\\\\\\"${key}\\\\\\"`,
    `\\"${key}"`,
    `"${key}\\"`,
    `\\\\"${key}\\"`,
    `"${key}`,
    `${key}"`,
    `\\"${key}`,
  ]);
}

const SEPARATORS: readonly string[] = ['=', ':', ' = ', ': ', ' :', '\n:\n', '\\n:\\n', ': \\n', '=\\"', ':\n  ', '\t:\t'];

type PartFactory = (rng: Rng, bank: CanaryBank) => string;

const PREFIXES: readonly string[] = ['', '', '', 'build', 'x_', 'x.', '(', '{', '[', ',', ';', '=', ':', '"', "'", '\\', '\\"', '\\\\\\"', '`', '<', '--', '- ', '\n', ' '];

const keyValuePart: PartFactory = (rng, bank) => `${pick(rng, PREFIXES)}${quoteKey(rng, pick(rng, KEYS))}${pick(rng, SEPARATORS)}${valueForm(rng, bank.next())}`;

const schemePart: PartFactory = (rng, bank) =>
  `${pick(rng, ['', '', 'build', 'x_', '"', '\\"'])}${pick(rng, ['Bearer', 'Basic', 'Token', 'bearer', 'basic', 'token', 'BEARER', 'TOKEN'])}${pick(rng, [' ', ' ', '\t', '  ', ' \n', '\n '])}${valueForm(rng, bank.next())}`;

const cliPart: PartFactory = (rng, bank) =>
  `${pick(rng, ['', ' ', '"', "'", '\\"', 'sudo ', 'x '])}${pick(rng, ['--', '-'])}${pick(rng, ['password', 'token', 'apiKey', 'Password', 'secret', 'client-secret', 'buildtoken'])}${pick(rng, [' ', ' ', '  ', '\t', '='])}${valueForm(rng, bank.next())}`;

const headerPart: PartFactory = (rng, bank) => {
  const name = pick(rng, ['Authorization: ', 'Proxy-Authorization: ', 'Cookie: ', 'Set-Cookie: ', 'X-Api-Key: ', 'x-token: ', '"Cookie: ', "'Set-Cookie: ", '"Authorization: ', 'buildCookie: ', 'COOKIE:']);
  const tag = bank.next();
  const second = bank.next();
  const v = canaryOf(tag);
  const w = canaryOf(second);
  const value = pick(rng, [v, `a=${v}; b=c`, `a=${v};\n pref=${w}`, `"${v} spaced"`, `a=${v}\r\n\tb=${w}`, `${v}\\"`, `\\"${v}\\"`, `"password": ${v}`, `password="password": ${v}`]);
  const closing = name.startsWith('"') ? '"' : name.startsWith("'") ? "'" : '';
  return `${name}${value}${closing}`;
};

const emailPart: PartFactory = (rng, bank) => {
  const tag = bank.next();
  const local = pick(rng, [`alice`, canaryOf(tag), `alice.${canaryOf(tag)}`, `${canaryOf(tag)}+x`]);
  const lead = pick(rng, ['', 'build', 'x ', '<', '"']);
  return `${lead}${local}@canary.example`;
};

const urlPart: PartFactory = (rng, bank) => `${pick(rng, ['https', 'ssh+git', 'http', 'x'])}://${pick(rng, ['user', 'alice', 'a.b'])}:${canaryOf(bank.next())}@host.example${pick(rng, ['', '/path', '/p?q=1'])}`;

/** 既知トークン。カナリアは本体に埋める（形式の最低長を満たすよう埋め草を足す）。 */
const tokenPart: PartFactory = (rng, bank) => {
  const v = canaryOf(bank.next());
  const body = pick(rng, [
    `ghp_${v}0123456789`,
    `ghs_${v}0123456789`,
    `github_pat_${v}0123456789`,
    `AKIA${v.toUpperCase()}00000000`.slice(0, 20),
    `xoxb-${v}-0123456789`,
    `AIza${v}0123456789abcdef`,
    `sk-ant-api03-${v}`,
    `sk-proj-${v}0123456789`,
    `sk-aB3${v}xxxxxxxxxxxxxxxxxxxx`,
    `sk-${v}0123456789`,
  ]);
  return `${pick(rng, ['', '', 'build', 'x_', 'x-', 'alice', '/', '='])}${body}`;
};

const jwtPart: PartFactory = (rng, bank) => {
  const v = canaryOf(bank.next());
  const header = pick(rng, ['eyJhbGciOiJIUzI1NiJ9', 'eyJ0eXAiOiJKV1QifQ', 'eyJraWQiOiJ4In0']);
  const payload = pick(rng, ['eyJzdWIiOiJ4In0', 'e30', 'eyJhIjoiYiJ9']);
  return `${pick(rng, ['', '', 'build', 'Bearer ', 'x_'])}${header}.${payload}.${v}`;
};

const fillerPart: PartFactory = (rng) =>
  pick(rng, ['alice', 'build', 'the token', 'Error:', 'see', '/ho' + 'me/alice/x', '[REDACTED]', '"', "'", '\\', ':', '=', '\\n', '\\"', 'a b', 'x-token', '--flag', 'foo=bar', '{"a":', '}', '@', 'https://example.org/', '\n', '  ', '123e4567-e89b-12d3-a456-426614174000', '0123456789abcdef0123456789abcdef', 'C:\\Us' + 'ers\\alice\\x', '/Us' + 'ers/alice/x', '-----BEGIN ' + 'PRIVATE KEY-----\nabc\n-----END ' + 'PRIVATE KEY-----']);

const PART_FACTORIES: ReadonlyArray<{ weight: number; make: PartFactory }> = [
  { weight: 4, make: keyValuePart },
  { weight: 3, make: schemePart },
  { weight: 3, make: cliPart },
  { weight: 3, make: headerPart },
  { weight: 2, make: emailPart },
  { weight: 2, make: urlPart },
  { weight: 3, make: tokenPart },
  { weight: 2, make: jwtPart },
  { weight: 3, make: fillerPart },
];
const TOTAL_WEIGHT = PART_FACTORIES.reduce((sum, f) => sum + f.weight, 0);

const JOINERS: readonly string[] = ['', '', '', ' ', ' ', '\n', '\r\n', '\t', ', ', '; ', ' & ', '"', "'", '\\', '\n  ', ':', '=', '@'];

type Sample = { parts: string[]; joiners: string[]; wrap: number; tags: string[] };

function generate(rng: Rng): Sample {
  const bank = new CanaryBank();
  const count = 1 + Math.floor(rng() * 5);
  const parts: string[] = [];
  const joiners: string[] = [];
  for (let k = 0; k < count; k += 1) {
    let r = rng() * TOTAL_WEIGHT;
    let factory = PART_FACTORIES[0]!;
    for (const f of PART_FACTORIES) {
      r -= f.weight;
      if (r < 0) {
        factory = f;
        break;
      }
    }
    parts.push(factory.make(rng, bank));
    joiners.push(pick(rng, JOINERS));
  }
  // JSON 文字列化の段数（0〜2）。`\n` や引用符のエスケープの深さが変わる
  const wrap = rng() < 0.8 ? 0 : 1 + Math.floor(rng() * 2);
  return { parts, joiners, wrap, tags: bank.tags };
}

function render(parts: readonly string[], joiners: readonly string[], wrap: number): string {
  let text = parts.map((p, k) => (k === 0 ? p : `${joiners[k - 1] ?? ''}${p}`)).join('');
  for (let k = 0; k < wrap; k += 1) text = JSON.stringify(text).slice(1, -1);
  return text;
}

/** 出力に残っていたら漏れとみなす断片。 */
function fragmentsOf(tags: readonly string[]): string[] {
  return tags.flatMap((tag) => [`CANARY${tag}`, `${tag}ZQ`]);
}

function classify(input: string, tags: readonly string[], reference: RedactFn, subject: RedactFn): FailureKind | null {
  const refOut = reference(input);
  const subOut = subject(input);
  for (const fragment of fragmentsOf(tags)) if (!refOut.includes(fragment) && subOut.includes(fragment)) return 'leak';
  if (reference(refOut) === refOut && subject(subOut) !== subOut) return 'idem';
  return null;
}

/** 失敗を保つ範囲で入力を縮める（部品の削除 → 文字の削除）。 */
function shrink(sample: Sample, kind: FailureKind, reference: RedactFn, subject: RedactFn): string {
  let parts = [...sample.parts];
  let joiners = [...sample.joiners];
  const fails = (text: string): boolean => classify(text, sample.tags, reference, subject) === kind;
  const wrap = sample.wrap;
  for (let changed = true; changed; ) {
    changed = false;
    for (let k = 0; k < parts.length && parts.length > 1; k += 1) {
      const nextParts = parts.filter((_, idx) => idx !== k);
      const nextJoiners = joiners.filter((_, idx) => idx !== k);
      if (fails(render(nextParts, nextJoiners, wrap))) {
        parts = nextParts;
        joiners = nextJoiners;
        changed = true;
        k -= 1;
      }
    }
  }
  let text = render(parts, joiners, wrap);
  for (let changed = true; changed; ) {
    changed = false;
    for (let k = 0; k < text.length; k += 1) {
      const next = text.slice(0, k) + text.slice(k + 1);
      if (fails(next)) {
        text = next;
        changed = true;
        k -= 1;
      }
    }
  }
  return text;
}

function argValue(name: string, fallback: string): string {
  const at = process.argv.indexOf(name);
  return at !== -1 && process.argv[at + 1] !== undefined ? (process.argv[at + 1] as string) : fallback;
}

/** 比較元の `redact.ts` を一時ディレクトリへ置き、作業ツリーの設定モジュールを絶対 URL で参照するよう書き換えて読み込む。 */
async function loadReference(ref: string, repoRoot: string): Promise<{ redactText: RedactFn; cleanup: () => void }> {
  const dir = mkdtempSync(join(tmpdir(), 'mochiya-fuzz-ref-'));
  mkdirSync(dir, { recursive: true });
  const source = execFileSync('git', ['show', `${ref}:src/core/redaction/redact.ts`], { cwd: repoRoot, encoding: 'utf8', maxBuffer: 16 * 1024 * 1024 });
  const configDir = pathToFileURL(join(repoRoot, 'src/core/config/')).href;
  const file = join(dir, 'redact.ts');
  writeFileSync(file, source.replaceAll("'../config/", `'${configDir}`));
  const mod = (await import(pathToFileURL(file).href)) as { redactText: RedactFn };
  return { redactText: mod.redactText, cleanup: () => rmSync(dir, { recursive: true, force: true }) };
}

async function main(): Promise<void> {
  const count = Number(argValue('--count', '200000'));
  const seed = Number(argValue('--seed', '1'));
  const ref = argValue('--ref', 'origin/main');
  const maxShown = Number(argValue('--show', '40'));
  const repoRoot = resolve(import.meta.dirname, '..');
  const { redactText: reference, cleanup } = await loadReference(ref, repoRoot);
  const { redactText: subject, redactTextPass } = (await import(pathToFileURL(join(repoRoot, 'src/core/redaction/redact.ts')).href)) as { redactText: RedactFn; redactTextPass: RedactFn };
  const rng = makeRng(seed);
  const counts: Record<FailureKind, number> = { leak: 0, idem: 0 };
  let idemSinglePass = 0;
  let maxPasses = 0;
  const shown = new Map<string, FailureKind>();
  const started = Date.now();
  try {
    for (let n = 0; n < count; n += 1) {
      const sample = generate(rng);
      const input = render(sample.parts, sample.joiners, sample.wrap);
      const kind = classify(input, sample.tags, reference, subject);
      let passes = 0;
      for (let current = input, next = redactTextPass(current); ; current = next, next = redactTextPass(current)) {
        if (next === current) break;
        passes += 1;
        if (passes === 1 && redactTextPass(next) !== next && reference(reference(input)) === reference(input)) idemSinglePass += 1;
      }
      maxPasses = Math.max(maxPasses, passes);
      if (kind === null) continue;
      counts[kind] += 1;
      if (shown.size < maxShown) shown.set(shrink(sample, kind, reference, subject), kind);
    }
  } finally {
    cleanup();
  }
  console.log(JSON.stringify({ ref, seed, count, leak: counts.leak, idem: counts.idem, idemSinglePass, maxPasses, ms: Date.now() - started }));
  for (const [input, kind] of shown) console.log(`${kind}\t${JSON.stringify(input)}\tmain=${JSON.stringify(reference(input))}\tpr=${JSON.stringify(subject(input))}`);
  process.exitCode = counts.leak + counts.idem === 0 ? 0 : 1;
}

await main();
