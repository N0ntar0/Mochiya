/**
 * AO-014 統合テスト: `scripts/install.ts` の CLI と「実ホームへ書かない」ことの検証
 *
 * - 使い方の誤り（終了コード 2）: `--global` は `--yes` が無ければ何も書かない
 * - プロジェクト内導入の一連の流れ（install → 競合（3）→ --yes で退避付き上書き → status → uninstall）
 * - 子プロセスを `tests/helpers/fs-write-spy.ts`（`node:fs` の書込み API が触れるパスを記録）付きで実行し、
 *   書込み先がすべて一時ディレクトリ配下であること・HOME / USERPROFILE を一時ディレクトリへ向けても
 *   プロジェクト内導入は一時ホームに何も書かないこと・実ホームの配置先に変化が無いことを確認する
 * - 静的検査: インストーラー・移行ツールのコードは `homedir()` / `process.env` を（エントリの 1 か所を除き）参照せず、
 *   エージェント CLI（claude / codex / agy / t3）を起動しない
 *
 * 実 LLM・実エージェント CLI・ネットワークは使わない。
 * 実行: node --test tests/integration/install-cli.test.ts
 */
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { existsSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { homedir, tmpdir } from 'node:os';
import { dirname, join, resolve, sep } from 'node:path';
import { after, describe, it } from 'node:test';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { isSameDirectory, runInstallCli } from '../../scripts/install.ts';

const repoRoot = resolve(dirname(fileURLToPath(import.meta.url)), '..', '..');
const installScript = join(repoRoot, 'scripts', 'install.ts');
const cliScript = join(repoRoot, 'src', 'cli', 'index.ts');
const spyUrl = pathToFileURL(join(repoRoot, 'tests', 'helpers', 'fs-write-spy.ts')).href;

const tempRoot = mkdtempSync(join(tmpdir(), 'mochiya ao014 cli '));
after(() => rmSync(tempRoot, { recursive: true, force: true }));
let seq = 0;
function tempDir(label: string): string {
  seq += 1;
  const dir = join(tempRoot, `${label} ${seq}`);
  mkdirSync(dir, { recursive: true });
  return dir;
}

class Capture {
  text = '';
  write(chunk: string): boolean {
    this.text += chunk;
    return true;
  }
}

function run(argv: string[], extra: { cwd?: string; home?: string } = {}): { code: number; out: string; err: string } {
  const out = new Capture();
  const err = new Capture();
  const code = runInstallCli(argv, {
    stdout: out,
    stderr: err,
    now: () => new Date('2026-12-19T03:15:00.000Z'),
    ...(extra.cwd === undefined ? {} : { cwd: extra.cwd }),
    ...(extra.home === undefined ? {} : { home: extra.home }),
  });
  return { code, out: out.text, err: err.text };
}

/** 書込み記録付きで子プロセスを実行する。`HOME` / `USERPROFILE` は渡した一時ホームだけにする。 */
function spawnSpied(script: string, args: string[], opts: { home: string; cwd?: string }): { code: number | null; out: string; err: string; writes: string[] } {
  const log = join(tempDir('spy log'), 'writes.log');
  const result = spawnSync(process.execPath, ['--import', spyUrl, script, ...args], {
    cwd: opts.cwd ?? repoRoot,
    encoding: 'utf8',
    env: { ...process.env, HOME: opts.home, USERPROFILE: opts.home, MOCHIYA_FS_SPY_LOG: log },
  });
  const writes = existsSync(log) ? [...new Set(readFileSync(log, 'utf8').split('\n').filter((l) => l !== ''))] : [];
  return { code: result.status, out: result.stdout, err: result.stderr, writes };
}

const inside = (root: string, path: string): boolean => path === root || path.startsWith(`${root}${sep}`);

/** 実ホームの配置先の状態（存在・種別・更新時刻）。読むだけで、何も作らない。 */
function realHomeState(): string {
  const parts: string[] = [];
  for (const rel of ['.claude/skills/mochiya', '.agents/skills/mochiya', '.mochiya', '.codex', '.gemini', '.t3']) {
    try {
      const st = lstatSync(join(homedir(), ...rel.split('/')));
      parts.push(`${rel}:${st.isDirectory() ? 'dir' : 'other'}:${st.mtimeMs}`);
    } catch {
      parts.push(`${rel}:absent`);
    }
  }
  return parts.join('|');
}

describe('install.ts: 使い方と明示同意', () => {
  it('--global は --yes が無ければ使い方の誤り（終了コード 2）で、何も書かない。--dry-run なら確認なしで計画だけ見られる', () => {
    const home = tempDir('home usage');
    for (const argv of [
      ['install', '--global', '--home', home],
      ['uninstall', '--global', '--home', home],
      ['install', '--global', '--project', home, '--yes'],
      ['install', '--home', home],
      ['status', '--yes'],
      ['status', '--dry-run'],
      ['frobnicate'],
      ['install', '--unknown'],
      ['install', '--project'],
      [],
    ]) {
      const r = run(argv);
      assert.equal(r.code, 2, argv.join(' '));
      assert.match(r.err, /usage:/);
    }
    assert.match(run(['install', '--global', '--home', home]).err, /--yes/);
    assert.deepEqual(readdirSync(home), []);
    const dry = run(['install', '--global', '--dry-run', '--home', home]);
    assert.equal(dry.code, 0, dry.err);
    assert.match(dry.out, /install \(global, dry-run\)/);
    assert.deepEqual(readdirSync(home), []);
    assert.equal(run(['--help']).code, 0);
  });

  it('存在しない配置先はエラー（終了コード 1）。絶対パスを出力しない', () => {
    const dir = tempDir('missing target');
    const r = run(['install', '--project', join(dir, 'nope')]);
    assert.equal(r.code, 1);
    assert.ok(!r.err.includes(dir));
  });
});

describe('install.ts: プロジェクト内導入の一連の流れ（空白を含むパス）', () => {
  it('install → 競合で終了コード 3 → --yes で退避付き上書き → status → uninstall → status（未導入）', () => {
    const project = tempDir('project flow');
    const first = run(['install', '--project', project]);
    assert.equal(first.code, 0, first.err);
    assert.match(first.out, /create\s+\.claude\/skills\/mochiya\/SKILL\.md/);
    assert.match(first.out, /create\s+\.mochiya\/models\.yaml/);
    assert.ok(!first.out.includes(project) && !first.out.includes(repoRoot), '絶対パスを出力しない');

    assert.equal(run(['status', '--project', project]).code, 0);
    writeFileSync(join(project, '.claude', 'skills', 'mochiya', 'SKILL.md'), 'local edit\n');
    const status = run(['status', '--project', project]);
    assert.equal(status.code, 1);
    assert.match(status.out, /modified\s+\.claude\/skills\/mochiya\/SKILL\.md/);

    const conflict = run(['install', '--project', project]);
    assert.equal(conflict.code, 3);
    assert.match(conflict.out, /conflict\s+\.claude\/skills\/mochiya\/SKILL\.md \(\+\d+ -\d+ lines/);
    assert.equal(readFileSync(join(project, '.claude', 'skills', 'mochiya', 'SKILL.md'), 'utf8'), 'local edit\n');

    const overwrite = run(['install', '--project', project, '--yes', '--json']);
    assert.equal(overwrite.code, 0, overwrite.err);
    const parsed = JSON.parse(overwrite.out) as { actions: Array<{ kind: string; backup?: string }> };
    const backup = parsed.actions.find((a) => a.kind === 'overwrite')?.backup;
    assert.equal(backup, '.mochiya/backups/20261219T031500Z/.claude/skills/mochiya/SKILL.md', '退避は Skill 配置先の外（.mochiya/backups）');
    assert.equal(readFileSync(join(project, ...(backup as string).split('/')), 'utf8'), 'local edit\n');
    assert.ok(!readdirSync(join(project, '.claude', 'skills', 'mochiya')).some((n) => n.includes('.bak-')), 'Skill 配置先に退避ファイルを置かない');

    const byCwd = run(['status'], { cwd: project });
    assert.equal(byCwd.code, 0, 'カレントディレクトリが既定の配置先');

    const dry = run(['uninstall', '--project', project, '--dry-run']);
    assert.equal(dry.code, 0);
    assert.ok(existsSync(join(project, '.mochiya', 'install-manifest.json')));
    const un = run(['uninstall', '--project', project]);
    assert.equal(un.code, 0, un.err);
    assert.match(un.out, /keep-dir\s+\.mochiya/, '退避ファイルが残るディレクトリは残す');
    assert.ok(!existsSync(join(project, '.claude', 'skills', 'mochiya')), '退避は配置先の外なので、配置先は空になって消える');
    assert.deepEqual(readdirSync(join(project, '.mochiya')), ['backups'], '退避だけが残る');
    assert.equal(readFileSync(join(project, ...(backup as string).split('/')), 'utf8'), 'local edit\n');
    assert.equal(run(['status', '--project', project]).code, 1);
    assert.match(run(['uninstall', '--project', project]).out, /見つかりません/);
  });
});

describe('R1-1: プロジェクト内導入の配置先がホームディレクトリ自身なら拒否する', () => {
  const REFUSED = /ホームディレクトリ.*--global --yes/;

  it('既定の cwd がホーム／--project にホームを指定: install / uninstall は（--dry-run も）拒否して何も作らない。status は読み取り専用なので可', () => {
    const home = tempDir('home r1-1');
    for (const argv of [
      ['install'],
      ['install', '--dry-run'],
      ['install', '--yes'],
      ['uninstall'],
      ['install', '--project', '.'],
      ['install', '--project', home],
    ]) {
      const r = run(argv, { cwd: home, home });
      assert.equal(r.code, 1, `${argv.join(' ')}: ${r.out}${r.err}`);
      assert.match(r.err, REFUSED);
      assert.ok(!r.err.includes(home), '絶対パスを出さない');
      assert.deepEqual(readdirSync(home), [], argv.join(' '));
    }
    assert.notEqual(run(['status'], { cwd: home, home }).code, 2, 'status は拒否しない（読み取りのみ）');
    assert.deepEqual(readdirSync(home), []);
  });

  it('ホームへのシンボリックリンク経由（realpath が一致）でも拒否する', (t) => {
    const home = tempDir('home r1-1 link');
    const link = join(tempDir('link dir'), 'home-link');
    try {
      symlinkSync(home, link, 'junction');
    } catch {
      t.skip('シンボリックリンクを作れない環境');
      return;
    }
    const r = run(['install', '--project', link], { home });
    assert.equal(r.code, 1);
    assert.match(r.err, REFUSED);
    assert.deepEqual(readdirSync(home), []);
  });

  it('ホームの下のプロジェクト（サブディレクトリ）への導入は従来どおり可能。--global --yes の明示導入も可能', () => {
    const home = tempDir('home r1-1 sub');
    const sub = join(home, 'work', 'app');
    mkdirSync(sub, { recursive: true });
    const r = run(['install', '--project', sub], { cwd: home, home });
    assert.equal(r.code, 0, r.err);
    assert.ok(existsSync(join(sub, '.claude', 'skills', 'mochiya', 'SKILL.md')));
    assert.ok(!existsSync(join(home, '.claude')));
    const g = run(['install', '--global', '--yes'], { cwd: sub, home });
    assert.equal(g.code, 0, g.err);
    assert.ok(existsSync(join(home, '.claude', 'skills', 'mochiya', 'SKILL.md')), '明示同意のグローバル導入はホームへ導入できる');
  });

  it('実プロセス: HOME を一時ディレクトリにして cwd をそこへ置くと、何も書かずに拒否する（書込み記録が空）', () => {
    const home = tempDir('home r1-1 spawn');
    const r = spawnSpied(installScript, ['install'], { home, cwd: home });
    assert.equal(r.code, 1, r.out + r.err);
    assert.deepEqual(r.writes, []);
    assert.deepEqual(readdirSync(home), []);
  });

  it('isSameDirectory: 大文字小文字は win32 / darwin でだけ畳む。存在しないパスは文字列で比較する', () => {
    assert.equal(isSameDirectory('/Nope/Home', '/nope/home', 'win32'), true);
    assert.equal(isSameDirectory('/Nope/Home', '/nope/home', 'darwin'), true);
    assert.equal(isSameDirectory('/Nope/Home', '/nope/home', 'linux'), false);
    assert.equal(isSameDirectory('/nope/home/', '/nope/home', 'linux'), true);
    assert.equal(isSameDirectory('/nope/home/sub', '/nope/home', 'win32'), false);
  });

  it('platform を win32 にすると、大文字小文字だけ違うホームも拒否する（CLI 経由）', () => {
    const home = tempDir('home r1-1 case');
    const out = new Capture();
    const err = new Capture();
    // Linux では大文字小文字違いのパスは別物なので、同じ文字列のまま folding 経路（win32）が壊れていないことだけを確認する
    const code = runInstallCli(['install', '--project', home], { stdout: out, stderr: err, home, platform: 'win32' });
    assert.equal(code, 1);
    assert.deepEqual(readdirSync(home), []);
  });
});

describe('実ホームへ書かない（子プロセスの書込み記録で検証）', () => {
  it('プロジェクト内導入・アンインストールは、HOME を一時ディレクトリにしても一時ホームに何も書かず、書込みはプロジェクト内だけ', () => {
    const home = tempDir('fake home project mode');
    const project = tempDir('project spied');
    const before = realHomeState();
    const install = spawnSpied(installScript, ['install', '--project', project], { home });
    assert.equal(install.code, 0, install.err);
    assert.ok(install.writes.length > 0, '記録が取れている');
    assert.ok(install.writes.every((p) => inside(project, p)), install.writes.filter((p) => !inside(project, p)).join('\n'));
    const uninstall = spawnSpied(installScript, ['uninstall', '--project', project], { home });
    assert.equal(uninstall.code, 0, uninstall.err);
    assert.ok(uninstall.writes.every((p) => inside(project, p)), uninstall.writes.filter((p) => !inside(project, p)).join('\n'));
    assert.deepEqual(readdirSync(home), [], '一時ホームには何も作られない');
    assert.equal(realHomeState(), before, '実ホームの配置先が変化していない');
  });

  it('--global --yes は HOME（一時ディレクトリ）の配下だけに書く。--home で差し替えても、その配下だけ', () => {
    const before = realHomeState();
    const home = tempDir('fake home global');
    const cwd = tempDir('unrelated cwd');
    const r = spawnSpied(installScript, ['install', '--global', '--yes'], { home, cwd });
    assert.equal(r.code, 0, r.err);
    assert.ok(r.writes.length > 0 && r.writes.every((p) => inside(home, p)), r.writes.filter((p) => !inside(home, p)).join('\n'));
    assert.ok(existsSync(join(home, '.claude', 'skills', 'mochiya', 'SKILL.md')));
    assert.ok(existsSync(join(home, '.agents', 'skills', 'mochiya', 'SKILL.md')));
    assert.ok(existsSync(join(home, '.mochiya', 'install-manifest.json')));
    assert.ok(!existsSync(join(home, '.mochiya', 'models.yaml')), 'グローバル導入は個人設定を作らない');
    assert.deepEqual(readdirSync(cwd), [], 'カレントディレクトリへは書かない');

    const status = spawnSpied(installScript, ['status', '--global'], { home, cwd });
    assert.equal(status.code, 0, status.out + status.err);
    assert.deepEqual(status.writes, [], 'status は何も書かない');

    const un = spawnSpied(installScript, ['uninstall', '--global', '--yes'], { home, cwd });
    assert.equal(un.code, 0, un.err);
    assert.ok(un.writes.every((p) => inside(home, p)));
    assert.deepEqual(readdirSync(home), []);

    const other = tempDir('override home');
    const decoy = tempDir('decoy home');
    const over = spawnSpied(installScript, ['install', '--global', '--yes', '--home', other], { home: decoy, cwd });
    assert.equal(over.code, 0, over.err);
    assert.ok(over.writes.every((p) => inside(other, p)));
    assert.deepEqual(readdirSync(decoy), []);
    assert.equal(realHomeState(), before, '実ホームの配置先が変化していない');
  });

  it('--global の dry-run / 拒否は何も書かない', () => {
    const home = tempDir('fake home refused');
    const refused = spawnSpied(installScript, ['install', '--global'], { home });
    assert.equal(refused.code, 2);
    assert.deepEqual(refused.writes, []);
    const dry = spawnSpied(installScript, ['install', '--global', '--dry-run'], { home });
    assert.equal(dry.code, 0, dry.err);
    assert.deepEqual(dry.writes, []);
    assert.deepEqual(readdirSync(home), []);
  });

  it('config migrate --write の書込みは、対象ファイルとその退避・一時ファイルだけ（隣のファイル・ホームに触れない）', () => {
    const home = tempDir('fake home migrate');
    const dir = tempDir('migrate dir');
    const file = join(dir, 'models.yaml');
    writeFileSync(file, readFileSync(join(repoRoot, 'tests', 'fixtures', 'config', 'legacy-models.yaml')));
    writeFileSync(join(dir, 'neighbor.txt'), 'untouched');
    const r = spawnSpied(cliScript, ['config', 'migrate', '--models', file, '--write'], { home });
    assert.equal(r.code, 0, r.out + r.err);
    assert.ok(r.writes.length > 0 && r.writes.every((p) => p === file || p.startsWith(`${file}.`)), r.writes.join('\n'));
    assert.equal(readFileSync(join(dir, 'neighbor.txt'), 'utf8'), 'untouched');
    assert.deepEqual(readdirSync(home), []);
    const dry = spawnSpied(cliScript, ['config', 'migrate', '--models', file], { home });
    assert.deepEqual(dry.writes, [], 'dry-run は何も書かない');
  });
});

describe('静的検査: インストーラー・移行ツールのコードがホーム・エージェント CLI に触れない', () => {
  const read = (rel: string): string => readFileSync(join(repoRoot, rel), 'utf8');
  /** コメント行を除いたコード部分。 */
  const code = (rel: string): string =>
    read(rel)
      .split('\n')
      .filter((l) => !/^\s*(\*|\/\/|\/\*)/.test(l))
      .join('\n');
  const libFiles = ['scripts/lib/installer.ts', 'scripts/lib/install-manifest.ts', 'src/core/config/migrate.ts'];

  it('ライブラリ層は homedir() / process.env / ホーム配下のエージェント設定ディレクトリ名を参照しない', () => {
    for (const file of libFiles) {
      const c = code(file);
      assert.ok(!/homedir\s*\(/.test(c), `${file}: homedir()`);
      assert.ok(!/process\.env|USERPROFILE|\bHOME\b/.test(c), `${file}: 環境変数`);
      assert.ok(!/['"`]~|\.codex|\.gemini|\.t3['"`/]/.test(c), `${file}: ホーム配下のエージェント設定`);
    }
  });

  it('install.ts がホームを解決するのは、--global の既定値としての homedir() 1 か所だけ', () => {
    const c = code('scripts/install.ts');
    assert.equal((c.match(/homedir\s*\(/g) ?? []).length, 1);
    assert.ok(!/process\.env/.test(c));
    assert.ok(/const home = deps\.home \?\? homedir\(\)/.test(c));
    assert.ok(/args\.global \? resolve\(cwd, args\.home \?\? home\)/.test(c), '--global の配置先の既定だけがホーム');
    assert.ok(/isSameDirectory\(targetRoot, home,/.test(c), 'プロジェクト内導入ではホームとの一致を拒否するためだけに使う');
  });

  it('子プロセス（エージェント CLI を含む）を一切起動しない', () => {
    for (const file of [...libFiles, 'scripts/install.ts']) {
      assert.ok(!/child_process|spawn|execFile|exec\(/.test(code(file)), file);
    }
  });
});
