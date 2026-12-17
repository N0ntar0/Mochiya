/**
 * Mochiya Skill 同期スクリプト（Node.js 24 / 外部依存なし）
 *
 * 単一正本 `skills/mochiya/` を、プロバイダー別のプロジェクト内配置
 * `.agents/skills/mochiya/` と `.claude/skills/mochiya/` へ複製する。
 * Windows で壊れやすいシンボリックリンクは使わず、通常ファイルとして複製する。
 *
 * 使い方:
 *   node scripts/sync-skills.ts           正本から配置先へ同期（古いファイルは削除）
 *   node scripts/sync-skills.ts --check   バイト一致を検証（不一致なら exit 1・何も書き込まない）
 *
 * リポジトリ内だけを対象とし、ホーム配下のグローバル設定には触れない。
 * リポジトリルートは import.meta.url から求めるため、空白を含むパスでも動作する。
 */
import {
  existsSync,
  lstatSync,
  mkdirSync,
  readFileSync,
  readdirSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { dirname, join, relative, resolve, sep } from 'node:path';
import { fileURLToPath } from 'node:url';

const repoRoot = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const sourceRel = ['skills', 'mochiya'];
const targetRels = [
  ['.agents', 'skills', 'mochiya'],
  ['.claude', 'skills', 'mochiya'],
];

/** 配布物に含めないファイル名（Windows 由来のゾーン情報など）。 */
const ignoredName = (name: string): boolean => name.endsWith(':Zone.Identifier');

/**
 * ディレクトリ配下の通常ファイルを、`/` 区切りの相対パスで昇順に列挙する。
 * シンボリックリンクおよび複数リンク（ハードリンク）は見つけたらエラーにする。
 */
function listFiles(dir: string): string[] {
  const out: string[] = [];
  const walk = (current: string): void => {
    for (const entry of readdirSync(current, { withFileTypes: true })) {
      const full = join(current, entry.name);
      if (ignoredName(entry.name)) continue;
      if (entry.isSymbolicLink()) {
        throw new Error(`シンボリックリンクは同期できません: ${relative(repoRoot, full)}`);
      }
      if (entry.isDirectory()) walk(full);
      else if (entry.isFile()) {
        const st = lstatSync(full);
        if (st.nlink > 1) {
          throw new Error(`ハードリンクは同期できません (nlink=${st.nlink}): ${relative(repoRoot, full)}`);
        }
        out.push(relative(dir, full).split(sep).join('/'));
      }
    }
  };
  walk(dir);
  return out.sort();
}

/** 経路（正本・配置先）がリポジトリ外・シンボリックリンクでないことを保証する。 */
function assertSafePath(target: string, label: string): void {
  const rel = relative(repoRoot, target);
  if (rel.startsWith('..') || resolve(repoRoot, rel) !== target) {
    throw new Error(`${label}がリポジトリ外です: ${target}`);
  }
  let current = repoRoot;
  for (const part of rel.split(sep)) {
    current = join(current, part);
    if (existsSync(current) && lstatSync(current).isSymbolicLink()) {
      throw new Error(`${label}の経路にシンボリックリンクがあります: ${relative(repoRoot, current)}`);
    }
  }
}

/** 空になったディレクトリを下から順に削除する（ルートは残す）。 */
function pruneEmptyDirs(dir: string, keep: string): void {
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    if (entry.isDirectory()) pruneEmptyDirs(join(dir, entry.name), keep);
  }
  if (dir !== keep && readdirSync(dir).length === 0) rmSync(dir, { recursive: true });
}

interface Drift {
  target: string;
  missing: string[];
  extra: string[];
  differing: string[];
}

/** 正本と配置先を比較する。配置先が存在しなければ全ファイルが missing になる。 */
function compare(source: string, target: string, sourceFiles: string[]): Drift {
  const drift: Drift = { target: relative(repoRoot, target).split(sep).join('/'), missing: [], extra: [], differing: [] };
  const targetFiles = existsSync(target) ? listFiles(target) : [];
  const targetSet = new Set(targetFiles);
  const sourceSet = new Set(sourceFiles);
  for (const file of sourceFiles) {
    if (!targetSet.has(file)) drift.missing.push(file);
    else if (!readFileSync(join(source, file)).equals(readFileSync(join(target, file)))) drift.differing.push(file);
  }
  for (const file of targetFiles) if (!sourceSet.has(file)) drift.extra.push(file);
  return drift;
}

const isClean = (d: Drift): boolean => d.missing.length + d.extra.length + d.differing.length === 0;

function report(drifts: Drift[]): void {
  for (const d of drifts) {
    if (isClean(d)) continue;
    console.error(`不一致: ${d.target}`);
    for (const f of d.missing) console.error(`  - 欠落: ${f}`);
    for (const f of d.differing) console.error(`  - 内容差: ${f}`);
    for (const f of d.extra) console.error(`  - 余分: ${f}`);
  }
}

function main(): number {
  const args = process.argv.slice(2);
  const unknown = args.filter((a) => a !== '--check');
  if (unknown.length > 0) {
    console.error(`未知の引数: ${unknown.join(' ')}\n使い方: node scripts/sync-skills.ts [--check]`);
    return 1;
  }
  const check = args.includes('--check');

  const source = join(repoRoot, ...sourceRel);
  assertSafePath(source, '正本');
  if (!existsSync(source) || !lstatSync(source).isDirectory()) {
    console.error(`正本ディレクトリが見つかりません: ${sourceRel.join('/')}`);
    return 1;
  }
  const sourceFiles = listFiles(source);
  if (!sourceFiles.includes('SKILL.md')) {
    console.error(`正本に SKILL.md がありません: ${sourceRel.join('/')}`);
    return 1;
  }
  const targets = targetRels.map((rel) => join(repoRoot, ...rel));
  for (const target of targets) assertSafePath(target, '配置先');

  // 事前検証: すべての配置先を先に検査してから書込に入る（片方だけ更新される状態を防止）
  const drifts = targets.map((t) => compare(source, t, sourceFiles));

  if (check) {
    if (drifts.every(isClean)) {
      console.log(`OK: ${sourceRel.join('/')} と ${targetRels.length} 配置先がバイト一致 (${sourceFiles.length} ファイル)`);
      return 0;
    }
    report(drifts);
    console.error('修正方法: node scripts/sync-skills.ts を実行してください（正本 skills/mochiya/ が常に優先されます）。');
    return 1;
  }

  for (let i = 0; i < targets.length; i++) {
    const target = targets[i];
    const drift = drifts[i];
    for (const file of drift.extra) rmSync(join(target, file));
    for (const file of [...drift.missing, ...drift.differing]) {
      const dest = join(target, file);
      mkdirSync(dirname(dest), { recursive: true });
      if (existsSync(dest)) rmSync(dest);
      writeFileSync(dest, readFileSync(join(source, file)));
    }
    if (existsSync(target)) pruneEmptyDirs(target, target);
    const changed = drift.missing.length + drift.differing.length + drift.extra.length;
    console.log(`同期: ${drift.target} (${changed} 件更新, ${sourceFiles.length} ファイル)`);
  }
  return 0;
}

try {
  process.exitCode = main();
} catch (error) {
  console.error(error instanceof Error ? error.message : String(error));
  process.exitCode = 1;
}
