/**
 * AO-014: 配布物衛生の回帰テスト（公開前チェックリスト §4.1 の H-1〜H-4 と同じ規則）
 *
 * 既存の `tests/phase1/skill-mvp.test.ts` の衛生検査が走査しない、インストーラー・移行ツール・新しいマニュアル・
 * 公開前チェックリスト・ソースコードを対象に、次を検査する。
 * - 追跡対象のファイル名に `LOCAL_RUN.md` / `:Zone.Identifier` が無い
 * - 実機の絶対パス（ユーザーホーム・Windows ユーザー・WSL マウント）・メールアドレス・秘密情報の形式が無い
 *   （合成 fixture のテスト・`poc/` は対象外。`local@domain.tld` などの明示された仕様上の例は除外）
 * - 製品配布物（scripts / docs/manual / config / skills）が `LOCAL_RUN` を参照しない
 *
 * 実行: node --test tests/unit/distribution-hygiene.test.ts
 */
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { existsSync, readFileSync, readdirSync } from 'node:fs';
import { dirname, join, relative, resolve, sep } from 'node:path';
import { describe, it } from 'node:test';
import { fileURLToPath } from 'node:url';

const repoRoot = resolve(dirname(fileURLToPath(import.meta.url)), '..', '..');
const SKIP_DIRS = new Set(['node_modules', '.git']);

/**
 * git 管理下なら、追跡中のファイルと未追跡かつ `.gitignore` で除外されていないファイル（コミットされ得るもの）を返す。
 * 開発者の手元にある無視済みの個人ファイル（`LOCAL_RUN.md`・`.mochiya/` 等）は配布物ではないため対象外。
 * git が使えない場合は null（ディレクトリ走査にフォールバックする）。
 */
function committableFiles(): string[] | null {
  try {
    const out = execFileSync('git', ['ls-files', '-z', '--cached', '--others', '--exclude-standard'], {
      cwd: repoRoot,
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'ignore'],
    });
    return out.split('\0').filter((rel) => rel !== '' && existsSync(join(repoRoot, rel)));
  } catch {
    return null;
  }
}

function walk(dir: string, filter: (rel: string) => boolean = () => true): string[] {
  const tracked = dir === repoRoot ? committableFiles() : null;
  if (tracked !== null) return tracked.filter(filter).sort();
  const out: string[] = [];
  const visit = (current: string): void => {
    for (const entry of readdirSync(current, { withFileTypes: true })) {
      if (SKIP_DIRS.has(entry.name)) continue;
      const full = join(current, entry.name);
      if (entry.isDirectory()) visit(full);
      else if (entry.isFile()) {
        const rel = relative(repoRoot, full).split(sep).join('/');
        if (filter(rel)) out.push(rel);
      }
    }
  };
  visit(dir);
  return out.sort();
}

describe('配布物衛生（AO-014 / 公開前チェックリスト §4.1）', () => {
  it('H-1: リポジトリ内に LOCAL_RUN.md / :Zone.Identifier のファイルが無い（poc を含む全体）', () => {
    const bad = walk(repoRoot, (rel) => /(^|\/)LOCAL_RUN\.md$/.test(rel) || rel.endsWith(':Zone.Identifier'));
    assert.deepEqual(bad, []);
  });

  const productFiles = (): string[] =>
    walk(repoRoot, (rel) => {
      if (rel.startsWith('poc/') || rel.startsWith('tests/')) return false;
      if (rel === 'package-lock.json') return false;
      return /\.(ts|md|yaml|yml|json)$/.test(rel);
    });

  it('H-2 / H-3 / H-4: 絶対パス・秘密情報の形式・メールアドレスを含まない', () => {
    const patterns: Array<[string, RegExp]> = [
      ['Unix ホームの絶対パス', /\/(home|Users)\/[A-Za-z0-9._-]+/],
      ['Windows ユーザーの絶対パス', /[A-Za-z]:\\Users\\/],
      ['WSL マウントパス', /\/mnt\/[a-z]\/(?!\.\.\.)/],
      ['メールアドレス', /[A-Za-z0-9._%+-]+@(?!domain\.tld)[A-Za-z0-9.-]+\.[A-Za-z]{2,}/],
      ['Bearer トークン', /Bearer\s+[A-Za-z0-9._-]{8,}/],
      ['API キー形式', /\b(sk|pk|ghp|gho|xox[bap])[-_][A-Za-z0-9_-]{16,}/],
      ['秘密鍵', /-----BEGIN [A-Z ]*PRIVATE KEY-----/],
    ];
    const files = productFiles();
    assert.ok(files.includes('scripts/install.ts') && files.includes('docs/manual/install-guide.md') && files.includes('src/core/config/migrate.ts'), '新しいファイルが走査対象に入っている');
    for (const rel of files) {
      const text = readFileSync(join(repoRoot, ...rel.split('/')), 'utf8');
      for (const [label, pattern] of patterns) {
        assert.ok(!pattern.test(text), `${rel} に ${label} が含まれる`);
      }
    }
  });

  it('製品配布物（scripts / docs/manual / config / skills）は LOCAL_RUN を参照しない', () => {
    for (const rel of productFiles().filter((r) => /^(scripts|docs\/manual|config|skills)\//.test(r))) {
      assert.ok(!readFileSync(join(repoRoot, ...rel.split('/')), 'utf8').includes('LOCAL_RUN'), `${rel} が LOCAL_RUN を参照している`);
    }
  });

  it('マニュアルの相互リンク先（相対パス）が実在する', () => {
    for (const rel of ['README.md', 'docs/manual/install-guide.md', 'docs/manual/adapter-guide.md', 'docs/release/public-readiness-checklist.md']) {
      const text = readFileSync(join(repoRoot, ...rel.split('/')), 'utf8');
      for (const m of text.matchAll(/\]\(((?!https?:|#|mailto:)[^)\s#]+)(?:#[^)\s]*)?\)/g)) {
        const target = resolve(repoRoot, dirname(rel), m[1] as string);
        assert.ok(existsSync(target), `${rel}: リンク切れ ${m[1] as string}`);
      }
    }
  });
});
