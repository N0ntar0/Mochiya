/**
 * AO-014: インストーラー／アンインストーラー（scripts/lib/installer.ts）の単体テスト
 *
 * すべて一時ディレクトリ（名前に空白を含む）で行う。実ホーム（~/.claude / ~/.codex / ~/.gemini / ~/.t3 / ~/.agents 等）・実 LLM・
 * 実 CLI には触れない。グローバル導入は一時ホームだけを配置先にする。
 *
 * 実行: node --test tests/unit/installer.test.ts
 */
import assert from 'node:assert/strict';
import { cpSync, existsSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, relative, resolve, sep } from 'node:path';
import { after, describe, it } from 'node:test';
import { fileURLToPath } from 'node:url';
import { InstallError, install, status, summarizeDiff, uninstall } from '../../scripts/lib/installer.ts';
import type { InstallResult } from '../../scripts/lib/installer.ts';
import { InstallManifestSchema, MANIFEST_REL, MODELS_REL, SKILL_TARGET_DIRS, isOwnedFilePath, isSafeRelPath, readManifest, sha256Hex } from '../../scripts/lib/install-manifest.ts';
import type { InstallManifest } from '../../scripts/lib/install-manifest.ts';

const realRepoRoot = resolve(dirname(fileURLToPath(import.meta.url)), '..', '..');
const NOW = (): Date => new Date('2026-12-19T03:15:00.000Z');
const STAMP = '20261219T031500Z';

const tempRoot = mkdtempSync(join(tmpdir(), 'mochiya ao014 install '));
after(() => rmSync(tempRoot, { recursive: true, force: true }));
let seq = 0;
function tempDir(label: string): string {
  seq += 1;
  const dir = join(tempRoot, `${label} ${seq}`);
  mkdirSync(dir, { recursive: true });
  return dir;
}

/** 本物の正本を複製した、書き換えてよい Mochiya ルート（正本の更新・CRLF を試すため）。 */
function makeMochiyaRoot(): string {
  const dir = tempDir('mochiya root');
  cpSync(join(realRepoRoot, 'skills', 'mochiya'), join(dir, 'skills', 'mochiya'), { recursive: true });
  mkdirSync(join(dir, 'config'));
  cpSync(join(realRepoRoot, 'config', 'models.example.yaml'), join(dir, 'config', 'models.example.yaml'));
  writeFileSync(join(dir, 'package.json'), '{ "name": "mochiya", "version": "9.9.9" }\n');
  return dir;
}

/** ディレクトリ以下の全ファイルの内容ハッシュ（と空ディレクトリ）を `/` 区切りの相対パスで列挙する。 */
function snapshot(root: string): Record<string, string> {
  const out: Record<string, string> = {};
  const walk = (dir: string): void => {
    for (const entry of readdirSync(dir, { withFileTypes: true })) {
      const full = join(dir, entry.name);
      const rel = relative(root, full).split(sep).join('/');
      if (entry.isDirectory()) {
        out[`${rel}/`] = 'dir';
        walk(full);
      } else out[rel] = sha256Hex(readFileSync(full));
    }
  };
  walk(root);
  return out;
}

const skillFiles = (root: string): string[] => {
  const base = join(root, 'skills', 'mochiya');
  const out: string[] = [];
  const walk = (dir: string): void => {
    for (const entry of readdirSync(dir, { withFileTypes: true })) {
      if (entry.isDirectory()) walk(join(dir, entry.name));
      else out.push(relative(base, join(dir, entry.name)).split(sep).join('/'));
    }
  };
  walk(base);
  return out.sort();
};

const kinds = (r: InstallResult): string[] => r.actions.map((a) => `${a.kind}:${a.path}`);
const opts = (mochiyaRoot: string, targetRoot: string, extra: { yes?: boolean; dryRun?: boolean; scope?: 'project' | 'global' } = {}) => ({
  mochiyaRoot,
  targetRoot,
  scope: extra.scope ?? ('project' as const),
  yes: extra.yes ?? false,
  dryRun: extra.dryRun ?? false,
  now: NOW,
});
const manifestOf = (root: string): InstallManifest => {
  const read = readManifest(root);
  assert.equal(read.state, 'ok');
  return (read as { manifest: InstallManifest }).manifest;
};

describe('install: プロジェクト内導入', () => {
  it('Skill を 2 か所へバイト一致で配置し、.mochiya/models.yaml（テンプレートの複製）と台帳を作る', () => {
    const mochiya = makeMochiyaRoot();
    const project = tempDir('project a');
    const result = install(opts(mochiya, project));
    assert.equal(result.conflicts, 0);
    assert.equal(result.manifestWritten, true);
    const files = skillFiles(mochiya);
    assert.ok(files.includes('SKILL.md'));
    for (const target of SKILL_TARGET_DIRS) {
      for (const file of files) {
        const dest = join(project, ...target.split('/'), ...file.split('/'));
        assert.ok(readFileSync(dest).equals(readFileSync(join(mochiya, 'skills', 'mochiya', ...file.split('/')))), dest);
      }
    }
    assert.ok(readFileSync(join(project, '.mochiya', 'models.yaml')).equals(readFileSync(join(mochiya, 'config', 'models.example.yaml'))));
    const manifest = manifestOf(project);
    assert.equal(manifest.manifestVersion, 1);
    assert.equal(manifest.scope, 'project');
    assert.equal(manifest.mochiyaVersion, '9.9.9');
    assert.deepEqual(
      manifest.entries.map((e) => e.path),
      [...SKILL_TARGET_DIRS.flatMap((t) => files.map((f) => `${t}/${f}`)), MODELS_REL].sort((a, b) => a.localeCompare(b)),
    );
    for (const entry of manifest.entries) {
      assert.equal(entry.sha256, sha256Hex(readFileSync(join(project, ...entry.path.split('/')))));
      assert.equal(entry.role, entry.path === MODELS_REL ? 'config' : 'skill');
    }
    assert.ok(manifest.directories.includes('.mochiya') && manifest.directories.includes('.agents/skills/mochiya'));
    // 作ったのは配置先と .mochiya だけ
    assert.deepEqual(
      readdirSync(project).sort(),
      ['.agents', '.claude', '.mochiya'],
    );
    assert.ok(manifest.entries.length === files.length * 2 + 1);
    assert.deepEqual(InstallManifestSchema.safeParse(JSON.parse(readFileSync(join(project, ...MANIFEST_REL.split('/')), 'utf8'))).success, true);
  });

  it('冪等: 再実行は何も変えない（台帳の内容・全ファイルのハッシュが同一。更新時刻だけが変わりうる）', () => {
    const mochiya = makeMochiyaRoot();
    const project = tempDir('project idem');
    install(opts(mochiya, project));
    const first = snapshot(project);
    const m1 = manifestOf(project);
    for (let i = 0; i < 2; i += 1) {
      const again = install(opts(mochiya, project));
      assert.ok(again.actions.every((a) => a.kind === 'unchanged' || a.kind === 'keep'), kinds(again).join(','));
      assert.equal(again.conflicts, 0);
    }
    const m2 = manifestOf(project);
    assert.deepEqual({ ...m2, updatedAt: '' }, { ...m1, updatedAt: '' });
    assert.deepEqual(Object.keys(snapshot(project)), Object.keys(first));
    assert.deepEqual(snapshot(project), first);
  });

  it('--dry-run は何も書かない（install も、導入済みへの再実行も）', () => {
    const mochiya = makeMochiyaRoot();
    const project = tempDir('project dry');
    const dry = install(opts(mochiya, project, { dryRun: true }));
    assert.equal(dry.dryRun, true);
    assert.equal(dry.manifestWritten, false);
    assert.ok(dry.actions.every((a) => a.kind === 'create'));
    assert.deepEqual(readdirSync(project), [], '何も作らない（.mochiya も）');

    install(opts(mochiya, project));
    writeFileSync(join(project, '.claude', 'skills', 'mochiya', 'SKILL.md'), 'user edit\n');
    const before = snapshot(project);
    const dryYes = install(opts(mochiya, project, { dryRun: true, yes: true }));
    assert.ok(dryYes.actions.some((a) => a.kind === 'overwrite'));
    assert.equal(dryYes.actions.find((a) => a.kind === 'overwrite')?.backup, undefined, 'dry-run は退避しない');
    assert.deepEqual(snapshot(project), before);
  });

  it('別内容の既存ファイルは --yes なしでは上書きせず（差分サマリ付き）、台帳にも載せない', () => {
    const mochiya = makeMochiyaRoot();
    const project = tempDir('project conflict');
    const dest = join(project, '.claude', 'skills', 'mochiya', 'SKILL.md');
    mkdirSync(dirname(dest), { recursive: true });
    const mine = 'my own skill\nline two\n';
    writeFileSync(dest, mine);
    const result = install(opts(mochiya, project));
    assert.equal(result.conflicts, 1);
    const conflict = result.actions.find((a) => a.kind === 'conflict');
    assert.equal(conflict?.path, '.claude/skills/mochiya/SKILL.md');
    assert.ok(conflict?.diff !== undefined && conflict.diff.addedLines > 0 && conflict.diff.removedLines === 2, JSON.stringify(conflict?.diff));
    assert.equal(conflict?.diff?.lineEndingOnly, false);
    assert.equal(readFileSync(dest, 'utf8'), mine, '上書きしていない');
    assert.deepEqual(readdirSync(dirname(dest)).sort(), ['SKILL.md', 'agents'], '退避ファイルも作らない');
    assert.ok(!manifestOf(project).entries.some((e) => e.path === '.claude/skills/mochiya/SKILL.md'), '所有していないファイルは台帳に載せない');
    // 他のファイルは導入される
    assert.ok(existsSync(join(project, '.agents', 'skills', 'mochiya', 'SKILL.md')));
  });

  it('--yes で上書きするときは、先に <file>.bak-<timestamp> へ元の内容を退避する', () => {
    const mochiya = makeMochiyaRoot();
    const project = tempDir('project overwrite');
    const dest = join(project, '.claude', 'skills', 'mochiya', 'SKILL.md');
    mkdirSync(dirname(dest), { recursive: true });
    const mine = Buffer.from('my own skill\r\nCRLF line\r\n');
    writeFileSync(dest, mine);
    const result = install(opts(mochiya, project, { yes: true }));
    assert.equal(result.conflicts, 0);
    const overwrite = result.actions.find((a) => a.kind === 'overwrite');
    assert.equal(overwrite?.backup, `.mochiya/backups/${STAMP}/.claude/skills/mochiya/SKILL.md`);
    assert.ok(readFileSync(join(project, ...(overwrite?.backup as string).split('/'))).equals(mine), '退避は元のバイト列と同一');
    assert.deepEqual(readdirSync(dirname(dest)).filter((n) => n.includes('.bak-')), [], 'Skill 配置先に退避ファイルを置かない');
    assert.ok(readFileSync(dest).equals(readFileSync(join(mochiya, 'skills', 'mochiya', 'SKILL.md'))));
    assert.ok(manifestOf(project).entries.some((e) => e.path === '.claude/skills/mochiya/SKILL.md'), '上書き後は所有');
    assert.ok(!readdirSync(dirname(dest)).some((n) => n.includes('.tmp-')), '一時ファイルが残らない');
  });

  it('既存の個人設定 .mochiya/models.yaml は --yes でも上書きしない（台帳にも載せない）', () => {
    const mochiya = makeMochiyaRoot();
    const project = tempDir('project models');
    mkdirSync(join(project, '.mochiya'));
    const mine = 'pools: []  # my personal config\n';
    writeFileSync(join(project, '.mochiya', 'models.yaml'), mine);
    const result = install(opts(mochiya, project, { yes: true }));
    assert.ok(result.actions.some((a) => a.kind === 'keep' && a.path === MODELS_REL));
    assert.equal(readFileSync(join(project, '.mochiya', 'models.yaml'), 'utf8'), mine);
    assert.ok(!manifestOf(project).entries.some((e) => e.path === MODELS_REL));
    assert.deepEqual(readdirSync(join(project, '.mochiya')).sort(), ['install-manifest.json', 'models.yaml']);
    uninstall({ targetRoot: project, scope: 'project', dryRun: false });
    assert.equal(readFileSync(join(project, '.mochiya', 'models.yaml'), 'utf8'), mine, 'アンインストールも個人設定を消さない');
  });

  it('元から同一内容で存在したファイルは所有しない（アンインストールで消さない）', () => {
    const mochiya = makeMochiyaRoot();
    const project = tempDir('project preexisting');
    cpSync(join(mochiya, 'skills', 'mochiya'), join(project, '.agents', 'skills', 'mochiya'), { recursive: true });
    const result = install(opts(mochiya, project));
    assert.ok(result.actions.filter((a) => a.path.startsWith('.agents/')).every((a) => a.kind === 'unchanged'));
    assert.ok(!manifestOf(project).entries.some((e) => e.path.startsWith('.agents/')));
    uninstall({ targetRoot: project, scope: 'project', dryRun: false });
    assert.ok(existsSync(join(project, '.agents', 'skills', 'mochiya', 'SKILL.md')), '元からあったものは残る');
    assert.ok(!existsSync(join(project, '.claude', 'skills', 'mochiya')), '作ったものは消える');
  });

  it('正本が更新されたら、変更されていないインストール済みファイルは退避してから更新し、無くなったファイルは削除する', () => {
    const mochiya = makeMochiyaRoot();
    const project = tempDir('project upgrade');
    writeFileSync(join(mochiya, 'skills', 'mochiya', 'old-note.md'), 'old\n');
    install(opts(mochiya, project));
    assert.ok(existsSync(join(project, '.claude', 'skills', 'mochiya', 'old-note.md')));

    writeFileSync(join(mochiya, 'skills', 'mochiya', 'SKILL.md'), `${readFileSync(join(mochiya, 'skills', 'mochiya', 'SKILL.md'), 'utf8')}\nnew section\n`);
    rmSync(join(mochiya, 'skills', 'mochiya', 'old-note.md'));
    // 片方の配置先の旧ファイルだけ、利用者が編集している
    writeFileSync(join(project, '.agents', 'skills', 'mochiya', 'old-note.md'), 'edited by user\n');

    // 配布リストから外れたファイルは、--yes（確認）があるときだけ、退避してから削除する
    const result = install(opts(mochiya, project, { yes: true }));
    assert.equal(result.conflicts, 0);
    const updates = result.actions.filter((a) => a.kind === 'update');
    assert.equal(updates.length, 2);
    // 台帳は信用できないデータなので、未編集と示される更新でも置き換える前に必ず退避する（R2-1）
    assert.ok(updates.every((a) => a.backup !== undefined));
    assert.ok(readFileSync(join(project, ...(updates[0]?.backup as string).split('/')), 'utf8').length > 0);
    assert.ok(result.actions.filter((a) => a.kind !== 'remove-stale' && a.kind !== 'update').every((a) => a.backup === undefined));
    const stale = result.actions.find((a) => a.kind === 'remove-stale');
    assert.equal(readFileSync(join(project, ...(stale?.backup as string).split('/')), 'utf8'), 'old\n', '削除前に退避している');
    assert.ok(!readdirSync(join(project, '.claude', 'skills', 'mochiya')).some((n) => n.includes('.bak-')), '退避は Skill 配置先に溜めない');
    assert.ok(readFileSync(join(project, '.claude', 'skills', 'mochiya', 'SKILL.md'), 'utf8').endsWith('new section\n'));
    assert.ok(!existsSync(join(project, '.claude', 'skills', 'mochiya', 'old-note.md')), '変更なしの旧ファイルは削除');
    assert.equal(readFileSync(join(project, '.agents', 'skills', 'mochiya', 'old-note.md'), 'utf8'), 'edited by user\n', '変更済みの旧ファイルは残す');
    assert.deepEqual(
      result.actions.filter((a) => a.kind === 'remove-stale' || a.kind === 'keep-stale').map((a) => a.kind).sort(),
      ['keep-stale', 'remove-stale'],
    );
    assert.ok(!manifestOf(project).entries.some((e) => e.path.endsWith('old-note.md')));
  });

  it('CRLF: 正本の CRLF ファイルをバイト単位で複製し、CRLF/LF だけが違う既存ファイルは「改行のみの差」として報告する', () => {
    const mochiya = makeMochiyaRoot();
    const crlfSkill = Buffer.from('---\r\nname: mochiya\r\n---\r\nbody\r\n');
    writeFileSync(join(mochiya, 'skills', 'mochiya', 'SKILL.md'), crlfSkill);
    const project = tempDir('project crlf');
    install(opts(mochiya, project));
    assert.ok(readFileSync(join(project, '.claude', 'skills', 'mochiya', 'SKILL.md')).equals(crlfSkill));

    const other = tempDir('project crlf conflict');
    const dest = join(other, '.agents', 'skills', 'mochiya', 'SKILL.md');
    mkdirSync(dirname(dest), { recursive: true });
    writeFileSync(dest, crlfSkill.toString('utf8').replace(/\r\n/g, '\n'));
    const result = install(opts(mochiya, other));
    assert.equal(result.actions.find((a) => a.kind === 'conflict')?.diff?.lineEndingOnly, true);
    assert.equal(summarizeDiff(Buffer.from('a\r\nb\r\n'), Buffer.from('a\nb\n')).lineEndingOnly, true);
    assert.deepEqual(
      { ...summarizeDiff(Buffer.from('a\nb\nc\n'), Buffer.from('a\nx\nc\nd\n')) },
      { existingBytes: 6, incomingBytes: 8, addedLines: 2, removedLines: 1, lineEndingOnly: false },
    );
  });

  it('配置先の経路にシンボリックリンクがあれば何も書かずに拒否する', (t) => {
    const mochiya = makeMochiyaRoot();
    const project = tempDir('project symlink');
    const elsewhere = tempDir('elsewhere');
    try {
      symlinkSync(elsewhere, join(project, '.claude'), 'dir');
    } catch {
      t.skip('シンボリックリンクを作れない環境');
      return;
    }
    assert.throws(() => install(opts(mochiya, project)), (e: unknown) => e instanceof InstallError && /シンボリックリンク/.test(e.message));
    assert.deepEqual(readdirSync(elsewhere), [], 'リンク先へ書いていない');
    assert.ok(!existsSync(join(project, '.agents')), '部分的にも書いていない（計画段階で拒否）');
  });

  it('不正な既存の台帳があれば、何も変更せず拒否する。存在しない配置先も拒否する', () => {
    const mochiya = makeMochiyaRoot();
    const project = tempDir('project bad manifest');
    mkdirSync(join(project, '.mochiya'));
    writeFileSync(join(project, '.mochiya', 'install-manifest.json'), '{ not json');
    assert.throws(() => install(opts(mochiya, project)), /不正です/);
    assert.deepEqual(readdirSync(project), ['.mochiya']);
    assert.throws(() => install(opts(mochiya, join(project, 'does not exist'))), /存在しません/);
  });
});

describe('uninstall', () => {
  it('台帳にあって変更されていないファイルだけを削除し、利用者のファイル・変更済みファイル・退避ファイルは残す', () => {
    const mochiya = makeMochiyaRoot();
    const project = tempDir('project uninstall');
    writeFileSync(join(project, 'README.md'), 'project readme\n');
    mkdirSync(join(project, '.claude'));
    writeFileSync(join(project, '.claude', 'settings.json'), '{"keep":"me"}\n');
    install(opts(mochiya, project));
    // 利用者の編集・追加
    const edited = join(project, '.claude', 'skills', 'mochiya', 'SKILL.md');
    writeFileSync(edited, 'edited by user\n');
    writeFileSync(join(project, '.claude', 'skills', 'mochiya', 'my-notes.md'), 'notes\n');
    writeFileSync(join(project, '.mochiya', 'models.yaml'), 'pools: []\n');

    const result = uninstall({ targetRoot: project, scope: 'project', dryRun: false });
    assert.equal(result.installed, true);
    assert.equal(result.kept, 2, '変更済みの SKILL.md と models.yaml');
    assert.deepEqual(
      result.actions.filter((a) => a.kind === 'keep-modified').map((a) => a.path).sort(),
      ['.claude/skills/mochiya/SKILL.md', '.mochiya/models.yaml'],
    );
    assert.equal(readFileSync(edited, 'utf8'), 'edited by user\n');
    assert.equal(readFileSync(join(project, '.mochiya', 'models.yaml'), 'utf8'), 'pools: []\n');
    assert.equal(readFileSync(join(project, '.claude', 'skills', 'mochiya', 'my-notes.md'), 'utf8'), 'notes\n');
    assert.equal(readFileSync(join(project, '.claude', 'settings.json'), 'utf8'), '{"keep":"me"}\n');
    assert.equal(readFileSync(join(project, 'README.md'), 'utf8'), 'project readme\n');
    assert.ok(!existsSync(join(project, '.agents')), '空になった .agents は（インストーラーが作ったので）削除');
    assert.ok(!existsSync(join(project, '.claude', 'skills', 'mochiya', 'agents')), '空になった子ディレクトリは削除');
    assert.ok(!existsSync(join(project, ...MANIFEST_REL.split('/'))), '台帳は削除');
    assert.ok(existsSync(join(project, '.claude', 'settings.json')), '元からあった .claude は残る');
  });

  it('導入前から存在したディレクトリ（.claude）は、空になっても削除しない', () => {
    const mochiya = makeMochiyaRoot();
    const project = tempDir('project preexisting dir');
    mkdirSync(join(project, '.claude'));
    install(opts(mochiya, project));
    uninstall({ targetRoot: project, scope: 'project', dryRun: false });
    assert.deepEqual(readdirSync(project), ['.claude']);
    assert.deepEqual(readdirSync(join(project, '.claude')), []);
  });

  it('導入直後のアンインストールは導入前と同じ状態に戻す。2 回目は何もしない（冪等）', () => {
    const mochiya = makeMochiyaRoot();
    const project = tempDir('project roundtrip');
    writeFileSync(join(project, 'keep.txt'), 'x');
    const before = snapshot(project);
    install(opts(mochiya, project));
    const result = uninstall({ targetRoot: project, scope: 'project', dryRun: false });
    assert.equal(result.kept, 0);
    assert.deepEqual(snapshot(project), before);
    const again = uninstall({ targetRoot: project, scope: 'project', dryRun: false });
    assert.equal(again.installed, false);
    assert.deepEqual(again.actions, []);
  });

  it('--dry-run は何も削除しない', () => {
    const mochiya = makeMochiyaRoot();
    const project = tempDir('project uninstall dry');
    install(opts(mochiya, project));
    const before = snapshot(project);
    const dry = uninstall({ targetRoot: project, scope: 'project', dryRun: true });
    assert.equal(dry.dryRun, true);
    assert.ok(dry.actions.some((a) => a.kind === 'remove'));
    assert.deepEqual(snapshot(project), before);
  });

  it('改ざんされた台帳（許可リスト外・.. ・絶対パス・バックスラッシュ）は不正として扱い、何も削除しない', () => {
    const mochiya = makeMochiyaRoot();
    const project = tempDir('project tampered');
    install(opts(mochiya, project));
    const victim = join(tempDir('victim'), 'precious.txt');
    writeFileSync(victim, 'precious');
    writeFileSync(join(project, 'settings.json'), 'precious');
    const manifestPath = join(project, ...MANIFEST_REL.split('/'));
    const good = JSON.parse(readFileSync(manifestPath, 'utf8')) as InstallManifest;
    const before = snapshot(project);
    for (const evil of ['../precious.txt', victim, 'settings.json', '.claude/settings.json', '.claude/skills/mochiya/../../settings.json', '.claude\\skills\\mochiya\\SKILL.md', '.claude/skills/mochiya//SKILL.md', 'C:/Windows/x', '.claude/skills/mochiya-evil/SKILL.md']) {
      const tampered: InstallManifest = { ...good, entries: [...good.entries, { path: evil, sha256: sha256Hex(Buffer.from('precious')), role: 'skill' }] };
      writeFileSync(manifestPath, JSON.stringify(tampered));
      assert.equal(readManifest(project).state, 'invalid', evil);
      assert.throws(() => uninstall({ targetRoot: project, scope: 'project', dryRun: false }), InstallError, evil);
    }
    writeFileSync(manifestPath, JSON.stringify({ ...good, directories: [...good.directories, '..'] }));
    assert.throws(() => uninstall({ targetRoot: project, scope: 'project', dryRun: false }), InstallError);
    writeFileSync(manifestPath, JSON.stringify(good));
    assert.equal(readFileSync(victim, 'utf8'), 'precious');
    assert.deepEqual(
      Object.fromEntries(Object.entries(snapshot(project)).filter(([k]) => k !== MANIFEST_REL)),
      Object.fromEntries(Object.entries(before).filter(([k]) => k !== MANIFEST_REL)),
    );
  });

  it('台帳のパス検査（isSafeRelPath / isOwnedFilePath）', () => {
    for (const ok of ['a', 'a/b.md', '.claude/skills/mochiya/SKILL.md']) assert.equal(isSafeRelPath(ok), true, ok);
    for (const bad of ['', '/a', 'a//b', './a', 'a/../b', '..', 'a\\b', 'C:/x', 'a/\0b', 'a/']) assert.equal(isSafeRelPath(bad), false, JSON.stringify(bad));
    assert.equal(isOwnedFilePath('project', '.mochiya/models.yaml'), true);
    assert.equal(isOwnedFilePath('global', '.mochiya/models.yaml'), false);
    assert.equal(isOwnedFilePath('project', '.mochiya/other.yaml'), false);
    assert.equal(isOwnedFilePath('project', '.claude/skills/mochiya'), false, 'ディレクトリ自体はファイルとして載せない');
    assert.equal(isOwnedFilePath('project', '.claude/skills/other/SKILL.md'), false);
  });

  it('台帳のファイルがシンボリックリンクに置き換えられていたら削除せず残す', (t) => {
    const mochiya = makeMochiyaRoot();
    const project = tempDir('project link swap');
    install(opts(mochiya, project));
    const target = join(project, '.agents', 'skills', 'mochiya', 'SKILL.md');
    const outside = join(tempDir('outside'), 'real.txt');
    writeFileSync(outside, 'outside');
    rmSync(target);
    try {
      symlinkSync(outside, target);
    } catch {
      t.skip('シンボリックリンクを作れない環境');
      return;
    }
    const result = uninstall({ targetRoot: project, scope: 'project', dryRun: false });
    assert.ok(result.actions.some((a) => a.kind === 'keep-unsafe' && a.path === '.agents/skills/mochiya/SKILL.md'));
    assert.equal(readFileSync(outside, 'utf8'), 'outside');
    assert.ok(lstatSync(target).isSymbolicLink());
  });
});

describe('status', () => {
  it('未導入 → 導入済み(ok) → 変更あり → 正本より古い、を区別する', () => {
    const mochiya = makeMochiyaRoot();
    const project = tempDir('project status');
    assert.equal(status({ mochiyaRoot: mochiya, targetRoot: project, scope: 'project' }).manifest, 'absent');
    install(opts(mochiya, project));
    const ok = status({ mochiyaRoot: mochiya, targetRoot: project, scope: 'project' });
    assert.equal(ok.ok, true);
    assert.deepEqual(ok.outdated, []);
    writeFileSync(join(project, '.claude', 'skills', 'mochiya', 'SKILL.md'), 'edited\n');
    const modified = status({ mochiyaRoot: mochiya, targetRoot: project, scope: 'project' });
    assert.equal(modified.ok, false);
    assert.ok(modified.entries.some((e) => e.state === 'modified' && e.path === '.claude/skills/mochiya/SKILL.md'));
    rmSync(join(project, '.agents', 'skills', 'mochiya', 'SKILL.md'));
    const missing = status({ mochiyaRoot: mochiya, targetRoot: project, scope: 'project' });
    assert.ok(missing.entries.some((e) => e.state === 'missing'));
    assert.ok(missing.outdated.includes('.agents/skills/mochiya/SKILL.md'));
    writeFileSync(join(project, '.mochiya', 'install-manifest.json'), 'garbage');
    assert.equal(status({ mochiyaRoot: mochiya, targetRoot: project, scope: 'project' }).manifest, 'invalid');
  });
});

describe('install: グローバル導入（一時ホームのみ）', () => {
  it('Skill 配置だけを行い（models.yaml は作らない）、台帳もそのホームの .mochiya に置く', () => {
    const mochiya = makeMochiyaRoot();
    const home = tempDir('fake home');
    writeFileSync(join(home, '.bashrc'), '# mine\n');
    mkdirSync(join(home, '.claude'));
    writeFileSync(join(home, '.claude', 'settings.json'), '{"mine":true}\n');
    const result = install(opts(mochiya, home, { scope: 'global', yes: true }));
    assert.ok(result.actions.every((a) => a.path.startsWith('.agents/skills/mochiya/') || a.path.startsWith('.claude/skills/mochiya/')));
    assert.ok(!existsSync(join(home, '.mochiya', 'models.yaml')));
    const manifest = manifestOf(home);
    assert.equal(manifest.scope, 'global');
    assert.ok(manifest.entries.every((e) => e.role === 'skill'));
    assert.equal(readFileSync(join(home, '.claude', 'settings.json'), 'utf8'), '{"mine":true}\n', '既存の設定は変更しない');
    assert.equal(readFileSync(join(home, '.bashrc'), 'utf8'), '# mine\n');

    // 範囲の取り違えは拒否する
    assert.throws(() => install(opts(mochiya, home, { scope: 'project' })), /別の範囲/);
    assert.throws(() => uninstall({ targetRoot: home, scope: 'project', dryRun: false }), /別の範囲/);

    uninstall({ targetRoot: home, scope: 'global', dryRun: false });
    assert.deepEqual(readdirSync(home).sort(), ['.bashrc', '.claude']);
    assert.deepEqual(readdirSync(join(home, '.claude')), ['settings.json']);
  });
});

/** 台帳へ「利用者のファイル」を所有物として書き足す（改ざんされた・共有された台帳の再現）。 */
function tamperManifestClaiming(project: string, rel: string, content: string): void {
  const manifestPath = join(project, ...MANIFEST_REL.split('/'));
  const good = JSON.parse(readFileSync(manifestPath, 'utf8')) as InstallManifest;
  const tampered: InstallManifest = { ...good, entries: [...good.entries, { path: rel, sha256: sha256Hex(Buffer.from(content)), role: 'skill' }] };
  assert.equal(InstallManifestSchema.safeParse(tampered).success, true, '形としては許可リスト内（台帳の形の検査だけでは防げない）');
  writeFileSync(manifestPath, JSON.stringify(tampered));
}

describe('R1-2: 台帳だけを根拠に利用者のファイルを削除しない（信頼する配布リスト）', () => {
  const MINE = '.claude/skills/mochiya/my-notes.md';

  it('アンインストール: 台帳が利用者のファイル（ハッシュも一致）を所有物と主張しても、配布リストに無ければ削除せず keep-unknown で報告する', () => {
    const mochiya = makeMochiyaRoot();
    const project = tempDir('project r1-2 uninstall');
    install(opts(mochiya, project));
    writeFileSync(join(project, ...MINE.split('/')), 'my precious notes\n');
    tamperManifestClaiming(project, MINE, 'my precious notes\n');
    for (const dryRun of [true, false]) {
      const result = uninstall({ mochiyaRoot: mochiya, targetRoot: project, scope: 'project', dryRun });
      assert.ok(result.actions.some((a) => a.kind === 'keep-unknown' && a.path === MINE), JSON.stringify(result.actions));
      assert.ok(result.kept >= 1);
    }
    assert.equal(readFileSync(join(project, ...MINE.split('/')), 'utf8'), 'my precious notes\n');
    assert.ok(!existsSync(join(project, '.claude', 'skills', 'mochiya', 'SKILL.md')), '配布ファイルは通常どおり削除');
    assert.ok(existsSync(join(project, '.claude', 'skills', 'mochiya')), '利用者のファイルが残るディレクトリは残す');
  });

  it('再インストール: 配布リストに無いエントリは --yes が無ければ削除せず（台帳の記録は残す）、--yes があれば退避してから削除する', () => {
    const mochiya = makeMochiyaRoot();
    const project = tempDir('project r1-2 reinstall');
    install(opts(mochiya, project));
    writeFileSync(join(project, ...MINE.split('/')), 'my precious notes\n');
    tamperManifestClaiming(project, MINE, 'my precious notes\n');

    const noYes = install(opts(mochiya, project));
    assert.ok(noYes.actions.some((a) => a.kind === 'keep-stale' && a.path === MINE));
    assert.ok(!noYes.actions.some((a) => a.kind === 'remove-stale'));
    assert.equal(readFileSync(join(project, ...MINE.split('/')), 'utf8'), 'my precious notes\n');
    assert.ok(manifestOf(project).entries.some((e) => e.path === MINE), '未確認なので記録は残し、--yes で後から整理できる');

    const withYes = install(opts(mochiya, project, { yes: true }));
    const removed = withYes.actions.find((a) => a.kind === 'remove-stale' && a.path === MINE);
    assert.ok(removed?.backup !== undefined);
    assert.equal(readFileSync(join(project, ...(removed?.backup as string).split('/')), 'utf8'), 'my precious notes\n', '削除する前に必ず退避している');
    assert.ok(!existsSync(join(project, ...MINE.split('/'))));
  });

  it('配布ファイルでも、現在の内容が台帳のハッシュと違えば（利用者が編集済み）自動では触れない', () => {
    const mochiya = makeMochiyaRoot();
    const project = tempDir('project r1-2 modified');
    install(opts(mochiya, project));
    writeFileSync(join(project, '.claude', 'skills', 'mochiya', 'SKILL.md'), 'edited\n');
    const result = uninstall({ mochiyaRoot: mochiya, targetRoot: project, scope: 'project', dryRun: false });
    assert.ok(result.actions.some((a) => a.kind === 'keep-modified' && a.path === '.claude/skills/mochiya/SKILL.md'));
    assert.equal(readFileSync(join(project, '.claude', 'skills', 'mochiya', 'SKILL.md'), 'utf8'), 'edited\n');
  });
});

describe('R2-1: 内容ハッシュは信頼する配布内容（正本から作るバイト列）と照合し、台帳のハッシュだけを根拠にしない', () => {
  const SKILLS = ['.agents/skills/mochiya/SKILL.md', '.claude/skills/mochiya/SKILL.md'];
  const abs = (project: string, rel: string): string => join(project, ...rel.split('/'));

  /** 台帳の SHA-256 を、現在のファイル内容に合わせて書き換える（改ざんされた台帳の再現）。 */
  function forgeManifestToCurrent(project: string, rels: string[]): void {
    const manifestPath = join(project, ...MANIFEST_REL.split('/'));
    const good = JSON.parse(readFileSync(manifestPath, 'utf8')) as InstallManifest;
    const forged: InstallManifest = {
      ...good,
      entries: good.entries.map((e) => (rels.includes(e.path) ? { ...e, sha256: sha256Hex(readFileSync(abs(project, e.path))) } : e)),
    };
    writeFileSync(manifestPath, JSON.stringify(forged));
  }

  it('アンインストール: 編集済みの配布ファイル・個人設定の内容に台帳のハッシュを合わせても、削除せず keep-modified（退避なしで消さない）', () => {
    const mochiya = makeMochiyaRoot();
    const project = tempDir('project r2-1 uninstall');
    install(opts(mochiya, project));
    const edits: Record<string, string> = {
      [MODELS_REL]: 'pools: []  # my personal config\n',
      [SKILLS[0] as string]: 'my edited skill A\n',
      [SKILLS[1] as string]: 'my edited skill B\n',
    };
    for (const [rel, text] of Object.entries(edits)) writeFileSync(abs(project, rel), text);
    forgeManifestToCurrent(project, Object.keys(edits));
    for (const dryRun of [true, false]) {
      const result = uninstall({ mochiyaRoot: mochiya, targetRoot: project, scope: 'project', dryRun });
      for (const rel of Object.keys(edits)) {
        assert.ok(result.actions.some((a) => a.kind === 'keep-modified' && a.path === rel), `${rel}: ${JSON.stringify(result.actions)}`);
        assert.ok(!result.actions.some((a) => a.kind === 'remove' && a.path === rel));
      }
    }
    for (const [rel, text] of Object.entries(edits)) assert.equal(readFileSync(abs(project, rel), 'utf8'), text, rel);
  });

  it('アンインストール: 旧版の配布内容（台帳のハッシュと一致するが今回の正本とは違う）も、退避なしでは消さない', () => {
    const mochiya = makeMochiyaRoot();
    const project = tempDir('project r2-1 outdated');
    install(opts(mochiya, project));
    // 正本だけが更新された（再インストール前）。配置済みの旧版は台帳と一致するが、信頼する配布内容とは違う
    const skill = join(mochiya, 'skills', 'mochiya', 'SKILL.md');
    writeFileSync(skill, `${readFileSync(skill, 'utf8')}\nnew section\n`);
    const result = uninstall({ mochiyaRoot: mochiya, targetRoot: project, scope: 'project', dryRun: false });
    for (const rel of SKILLS) {
      assert.ok(result.actions.some((a) => a.kind === 'keep-modified' && a.path === rel), JSON.stringify(result.actions));
      assert.ok(existsSync(abs(project, rel)));
    }
    assert.ok(!existsSync(abs(project, MODELS_REL)), '今回の配布内容と一致する未編集の設定は削除する');
  });

  it('再インストール: 台帳のハッシュを現在の内容に合わせた改ざんでも、置き換える前に必ず退避する（利用者の内容を失わない）', () => {
    const mochiya = makeMochiyaRoot();
    const project = tempDir('project r2-1 reinstall');
    install(opts(mochiya, project));
    writeFileSync(abs(project, SKILLS[1] as string), 'my edited skill B\n');
    forgeManifestToCurrent(project, [SKILLS[1] as string]);
    const result = install(opts(mochiya, project));
    const action = result.actions.find((a) => a.path === SKILLS[1]);
    assert.equal(action?.kind, 'update');
    assert.ok(action?.backup !== undefined, '退避なしで上書きしない');
    assert.equal(readFileSync(join(project, ...(action?.backup as string).split('/')), 'utf8'), 'my edited skill B\n');
    assert.ok(readFileSync(abs(project, SKILLS[1] as string)).equals(readFileSync(join(mochiya, 'skills', 'mochiya', 'SKILL.md'))));
  });

  it('再インストール: 更新の退避の間に編集されたら上書きせず conflict（退避は残る）', () => {
    const mochiya = makeMochiyaRoot();
    const project = tempDir('project r2-1 race');
    install(opts(mochiya, project));
    const skill = join(mochiya, 'skills', 'mochiya', 'SKILL.md');
    writeFileSync(skill, `${readFileSync(skill, 'utf8')}\nnew section\n`);
    const target = SKILLS[0] as string;
    const result = install({
      ...opts(mochiya, project),
      hooks: { beforeMutate: (path) => path === target && writeFileSync(abs(project, target), 'edited in the race window\n') },
    });
    assert.ok(result.actions.some((a) => a.kind === 'conflict' && a.path === target));
    assert.equal(readFileSync(abs(project, target), 'utf8'), 'edited in the race window\n');
  });
});

describe('R1-5: 計画後の編集・差し替え（TOCTOU）を、破壊的操作の直前に再確認して守る', () => {
  const SKILL = '.claude/skills/mochiya/SKILL.md';
  const abs = (project: string, rel: string): string => join(project, ...rel.split('/'));

  it('アンインストール: 計画後・削除前に編集されたファイルは削除せず keep-modified で報告する（他のファイルは削除）', () => {
    const mochiya = makeMochiyaRoot();
    const project = tempDir('project r1-5 uninstall');
    install(opts(mochiya, project));
    const result = uninstall({
      mochiyaRoot: mochiya,
      targetRoot: project,
      scope: 'project',
      dryRun: false,
      hooks: { beforeMutate: (path) => path === SKILL && writeFileSync(abs(project, SKILL), 'edited in the race window\n') },
    });
    assert.ok(result.actions.some((a) => a.kind === 'keep-modified' && a.path === SKILL), JSON.stringify(result.actions));
    assert.ok(!result.actions.some((a) => a.kind === 'remove' && a.path === SKILL));
    assert.equal(readFileSync(abs(project, SKILL), 'utf8'), 'edited in the race window\n');
    assert.ok(result.kept >= 1);
    assert.ok(!existsSync(abs(project, '.agents/skills/mochiya/SKILL.md')), '編集されていないものは削除');
  });

  it('アンインストール: 計画後にシンボリックリンクへ差し替えられたら、リンク先に触れず keep-unsafe', (t) => {
    const mochiya = makeMochiyaRoot();
    const project = tempDir('project r1-5 link');
    install(opts(mochiya, project));
    const outside = join(tempDir('outside r1-5'), 'real.txt');
    writeFileSync(outside, 'outside');
    let linked = true;
    const result = uninstall({
      mochiyaRoot: mochiya,
      targetRoot: project,
      scope: 'project',
      dryRun: false,
      hooks: {
        beforeMutate: (path) => {
          if (path !== SKILL) return;
          rmSync(abs(project, SKILL));
          try {
            symlinkSync(outside, abs(project, SKILL));
          } catch {
            linked = false;
          }
        },
      },
    });
    if (!linked) {
      t.skip('シンボリックリンクを作れない環境');
      return;
    }
    assert.ok(result.actions.some((a) => a.kind === 'keep-unsafe' && a.path === SKILL), JSON.stringify(result.actions));
    assert.equal(readFileSync(outside, 'utf8'), 'outside');
    assert.ok(lstatSync(abs(project, SKILL)).isSymbolicLink());
  });

  it('再インストール（update）: 計画後に編集されたファイルは上書きせず conflict として報告する', () => {
    const mochiya = makeMochiyaRoot();
    const project = tempDir('project r1-5 update');
    install(opts(mochiya, project));
    writeFileSync(join(mochiya, 'skills', 'mochiya', 'SKILL.md'), `${readFileSync(join(mochiya, 'skills', 'mochiya', 'SKILL.md'), 'utf8')}\nnew section\n`);
    const result = install({
      ...opts(mochiya, project),
      hooks: { beforeMutate: (path) => path === SKILL && writeFileSync(abs(project, SKILL), 'edited in the race window\n') },
    });
    assert.ok(result.actions.some((a) => a.kind === 'conflict' && a.path === SKILL), JSON.stringify(result.actions));
    assert.equal(result.conflicts, 1, '競合の件数は実行後の状態で数える');
    assert.equal(readFileSync(abs(project, SKILL), 'utf8'), 'edited in the race window\n');
    assert.ok(readFileSync(abs(project, '.agents/skills/mochiya/SKILL.md'), 'utf8').endsWith('new section\n'), '他のファイルは更新');
  });

  it('再インストール（remove-stale / --yes）: 計画後に編集された旧ファイルは削除せず残す', () => {
    const mochiya = makeMochiyaRoot();
    const project = tempDir('project r1-5 stale');
    writeFileSync(join(mochiya, 'skills', 'mochiya', 'old-note.md'), 'old\n');
    install(opts(mochiya, project));
    rmSync(join(mochiya, 'skills', 'mochiya', 'old-note.md'));
    const OLD = '.claude/skills/mochiya/old-note.md';
    const result = install({
      ...opts(mochiya, project, { yes: true }),
      hooks: { beforeMutate: (path) => path === OLD && writeFileSync(abs(project, OLD), 'edited in the race window\n') },
    });
    assert.ok(result.actions.some((a) => a.kind === 'keep-stale' && a.path === OLD), JSON.stringify(result.actions));
    assert.equal(readFileSync(abs(project, OLD), 'utf8'), 'edited in the race window\n');
    assert.ok(!manifestOf(project).entries.some((e) => e.path === OLD));
  });

  it('再インストール（create）: 計画後に同名のファイルが現れたら上書きせず conflict', () => {
    const mochiya = makeMochiyaRoot();
    const project = tempDir('project r1-5 create');
    const result = install({
      ...opts(mochiya, project),
      hooks: {
        beforeMutate: (path) => {
          if (path !== SKILL) return;
          mkdirSync(dirname(abs(project, SKILL)), { recursive: true });
          writeFileSync(abs(project, SKILL), 'appeared in the race window\n');
        },
      },
    });
    assert.ok(result.actions.some((a) => a.kind === 'conflict' && a.path === SKILL));
    assert.equal(readFileSync(abs(project, SKILL), 'utf8'), 'appeared in the race window\n');
    assert.ok(!manifestOf(project).entries.some((e) => e.path === SKILL));
  });
});

describe('R1-7: 退避ファイルは Skill 配置先の外（.mochiya/backups）へ置く', () => {
  it('--yes の上書きでも Skill 配置先に退避が溜まらず、退避は <root>/.mochiya/backups/<timestamp>/<相対パス>。同じ秒の 2 回目は別ディレクトリ', () => {
    const mochiya = makeMochiyaRoot();
    const project = tempDir('project r1-7');
    const dest = join(project, '.claude', 'skills', 'mochiya', 'SKILL.md');
    mkdirSync(dirname(dest), { recursive: true });
    writeFileSync(dest, 'mine 1\n');
    const first = install(opts(mochiya, project, { yes: true }));
    assert.equal(first.actions.find((a) => a.kind === 'overwrite')?.backup, `.mochiya/backups/${STAMP}/.claude/skills/mochiya/SKILL.md`);
    writeFileSync(dest, 'mine 2\n');
    const second = install(opts(mochiya, project, { yes: true }));
    assert.equal(second.actions.find((a) => a.kind === 'overwrite')?.backup, `.mochiya/backups/${STAMP}-1/.claude/skills/mochiya/SKILL.md`);
    for (const root of ['.claude/skills/mochiya', '.agents/skills/mochiya']) {
      const all: string[] = [];
      const walk = (d: string): void => readdirSync(d, { withFileTypes: true }).forEach((e) => (e.isDirectory() ? walk(join(d, e.name)) : all.push(e.name)));
      walk(join(project, ...root.split('/')));
      assert.ok(all.every((n) => !n.includes('.bak-')), `${root} に退避が無い`);
    }
    assert.equal(readFileSync(join(project, '.mochiya', 'backups', STAMP, '.claude', 'skills', 'mochiya', 'SKILL.md'), 'utf8'), 'mine 1\n');
    assert.equal(readFileSync(join(project, '.mochiya', 'backups', `${STAMP}-1`, '.claude', 'skills', 'mochiya', 'SKILL.md'), 'utf8'), 'mine 2\n');
    // アンインストールは退避を消さない
    uninstall({ mochiyaRoot: mochiya, targetRoot: project, scope: 'project', dryRun: false });
    assert.ok(existsSync(join(project, '.mochiya', 'backups', STAMP, '.claude', 'skills', 'mochiya', 'SKILL.md')));
  });
});

describe('R1-8: .mochiya（台帳の親）がリンクなら、存在確認より先に拒否し、書込みの直前にも確認する', () => {
  const linkDir = (project: string, target: string, t: { skip: (m?: string) => void }): boolean => {
    try {
      symlinkSync(target, join(project, '.mochiya'), 'junction');
      return true;
    } catch {
      t.skip('シンボリックリンクを作れない環境');
      return false;
    }
  };

  it('.mochiya がリンクなら、台帳が無くても「未導入」ではなく invalid。install は何も書かない（プロジェクト／グローバル）', (t) => {
    for (const scope of ['project', 'global'] as const) {
      const mochiya = makeMochiyaRoot();
      const project = tempDir(`project r1-8 ${scope}`);
      const outside = tempDir(`outside r1-8 ${scope}`);
      if (!linkDir(project, outside, t)) return;
      assert.equal(readManifest(project).state, 'invalid');
      assert.throws(() => install(opts(mochiya, project, { scope })), InstallError);
      assert.throws(() => uninstall({ mochiyaRoot: mochiya, targetRoot: project, scope, dryRun: false }), InstallError);
      assert.deepEqual(readdirSync(outside), [], 'リンク先へ何も書かない');
      assert.deepEqual(readdirSync(project), ['.mochiya'], '配置先にも何も作らない');
    }
  });

  it('書込みの直前に .mochiya がリンクへ差し替えられたら、台帳をリンク先へ書かずに拒否する（グローバル）', (t) => {
    const mochiya = makeMochiyaRoot();
    const home = tempDir('home r1-8 race');
    const outside = tempDir('outside r1-8 race');
    let linked = true;
    assert.throws(
      () =>
        install({
          ...opts(mochiya, home, { scope: 'global' }),
          hooks: {
            beforeMutate: (path) => {
              if (path !== '.agents/skills/mochiya/SKILL.md' || existsSync(join(home, '.mochiya'))) return;
              try {
                symlinkSync(outside, join(home, '.mochiya'), 'junction');
              } catch {
                linked = false;
              }
            },
          },
        }),
      InstallError,
    );
    if (!linked) {
      t.skip('シンボリックリンクを作れない環境');
      return;
    }
    assert.deepEqual(readdirSync(outside), [], '台帳をリンク先へ書いていない');
  });
});
