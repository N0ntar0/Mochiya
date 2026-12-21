/**
 * Mochiya インストーラー／アンインストーラー（AO-014。Node.js 24 / 外部依存なし）
 *
 * 使い方:
 *   node scripts/install.ts install   [--project <dir>] [--yes] [--dry-run] [--json]
 *   node scripts/install.ts uninstall [--project <dir>] [--dry-run] [--json]
 *   node scripts/install.ts status    [--project <dir>] [--json]
 *   node scripts/install.ts install   --global --yes [--home <dir>] [--dry-run] [--json]    （明示同意時のみ）
 *   node scripts/install.ts uninstall --global --yes [--home <dir>] [--dry-run] [--json]
 *   node scripts/install.ts status    --global [--home <dir>] [--json]
 *
 * - 既定はプロジェクト内導入（`--project` 省略時はカレントディレクトリ）: Skill を `.agents/skills/mochiya/` と
 *   `.claude/skills/mochiya/` へ、`.mochiya/models.yaml` を（無ければ）作る。台帳は `.mochiya/install-manifest.json`。
 * - 別内容の既存ファイルは上書きせず差分サマリを出してスキップする（終了コード 3）。`--yes` を付けたときだけ、
 *   `.mochiya/backups/<timestamp>/<相対パス>` へ退避してから上書きする。
 * - プロジェクト内導入の配置先がホームディレクトリ自身（cwd がホームのまま等）のときは拒否する（ホームへは `--global --yes` のみ）。`--dry-run` は何も書かない。
 * - グローバル導入は `--global --yes` を明示したときだけ（配置先はホームの `.agents/skills/mochiya/` と
 *   `.claude/skills/mochiya/`。`--home` で差し替え可）。★ エージェントは、利用者の代わりにこのコマンドを実行しません。
 *   `~/.claude` 等へ書くのは利用者自身が実行したときだけです。
 * - 出力・エラーにはリポジトリ／ホームの絶対パスを含めない（相対パスのみ）。
 *
 * 終了コード: 0 = 成功 / 1 = エラー（未導入の status・不正な台帳・書込み不可等） / 2 = 使い方の誤り / 3 = 確認待ち（`--yes` で解消）
 */
import { lstatSync, realpathSync } from 'node:fs';
import { homedir } from 'node:os';
import { dirname, resolve } from 'node:path';
import { pathToFileURL, fileURLToPath } from 'node:url';
import { InstallError, install, status, uninstall } from './lib/installer.ts';
import type { DiffSummary, InstallAction, InstallResult, StatusResult, UninstallResult } from './lib/installer.ts';
import type { InstallScope } from './lib/install-manifest.ts';

export const USAGE = `usage:
  node scripts/install.ts install   [--project <dir>] [--yes] [--dry-run] [--json]
  node scripts/install.ts uninstall [--project <dir>] [--dry-run] [--json]
  node scripts/install.ts status    [--project <dir>] [--json]
  node scripts/install.ts install|uninstall --global --yes [--home <dir>] [--dry-run] [--json]
  node scripts/install.ts status --global [--home <dir>] [--json]

  --project <dir>  配置先プロジェクト（既定: カレントディレクトリ）
  --global         ホーム配下の ~/.agents/skills/mochiya と ~/.claude/skills/mochiya へ導入（install / uninstall は --yes が必須）
  --yes            別内容の既存ファイルの上書き（退避付き）／グローバル導入への明示同意
  --dry-run        何も書かず、計画だけを表示する
  --home <dir>     --global の配置先ルートを差し替える（既定: ホームディレクトリ。検証用）
`;

export const EXIT = { ok: 0, error: 1, usage: 2, pending: 3 } as const;

/** 実体（realpath）が同じディレクトリか。Windows / macOS の既定のファイルシステムは大文字小文字を区別しないので畳んで比較する。 */
export function isSameDirectory(a: string, b: string, platform: NodeJS.Platform = process.platform): boolean {
  const real = (p: string): string => {
    try {
      return realpathSync(p);
    } catch {
      return resolve(p);
    }
  };
  const fold = (p: string): string => (platform === 'win32' || platform === 'darwin' ? p.toLowerCase() : p);
  return fold(real(a)) === fold(real(b));
}

export interface InstallCliWriter {
  write(chunk: string): boolean;
}

export interface InstallCliDeps {
  stdout?: InstallCliWriter;
  stderr?: InstallCliWriter;
  cwd?: string;
  /** グローバル導入の既定のルート（省略時 `os.homedir()`。`HOME` / `USERPROFILE` を尊重する）。 */
  home?: string;
  /** `process.platform` の差し替え（ホーム判定の大文字小文字の扱いを試すため）。 */
  platform?: NodeJS.Platform;
  /** Mochiya リポジトリのルート（省略時はこのファイルの 1 つ上）。 */
  mochiyaRoot?: string;
  now?: () => Date;
}

class UsageError extends Error {}

interface ParsedArgs {
  command: 'install' | 'uninstall' | 'status';
  project: string | null;
  global: boolean;
  home: string | null;
  yes: boolean;
  dryRun: boolean;
  json: boolean;
}

function parseArgs(argv: readonly string[]): ParsedArgs {
  const command = argv[0];
  if (command !== 'install' && command !== 'uninstall' && command !== 'status') throw new UsageError('unknown command');
  const out: ParsedArgs = { command, project: null, global: false, home: null, yes: false, dryRun: false, json: false };
  for (let i = 1; i < argv.length; i += 1) {
    const arg = argv[i] as string;
    const eq = arg.startsWith('--') ? arg.indexOf('=') : -1;
    const flag = eq > 0 ? arg.slice(0, eq) : arg;
    if (eq < 0 && flag === '--global') out.global = true;
    else if (eq < 0 && flag === '--yes') out.yes = true;
    else if (eq < 0 && flag === '--dry-run') out.dryRun = true;
    else if (eq < 0 && flag === '--json') out.json = true;
    else if (flag === '--project' || flag === '--home') {
      let value: string | undefined;
      if (eq > 0) value = arg.slice(eq + 1);
      else {
        value = argv[i + 1];
        i += 1;
      }
      if (value === undefined || value === '' || (eq < 0 && value.startsWith('--'))) throw new UsageError(`missing value for ${flag}`);
      if (flag === '--project') out.project = value;
      else out.home = value;
    } else throw new UsageError(arg.startsWith('-') ? `unknown flag ${flag}` : 'unexpected argument');
  }
  if (out.global && out.project !== null) throw new UsageError('--global and --project are mutually exclusive');
  if (out.home !== null && !out.global) throw new UsageError('--home requires --global');
  if (out.yes && out.command !== 'install' && out.command !== 'uninstall') throw new UsageError('--yes is only for install / uninstall');
  if (out.dryRun && out.command === 'status') throw new UsageError('--dry-run is not used with status');
  if (out.global && out.command !== 'status' && !out.dryRun && !out.yes) {
    throw new UsageError('--global changes files under your home directory: pass --yes to confirm (or --dry-run to preview)');
  }
  return out;
}

const describeDiff = (d: DiffSummary): string =>
  d.lineEndingOnly ? `line endings only, ${d.existingBytes} -> ${d.incomingBytes} bytes` : `+${d.addedLines} -${d.removedLines} lines, ${d.existingBytes} -> ${d.incomingBytes} bytes`;

function describeInstallAction(a: InstallAction): string {
  switch (a.kind) {
    case 'conflict':
      return `conflict   ${a.path} (${a.diff === undefined ? '' : describeDiff(a.diff)}) — 上書きせずスキップ。--yes で退避付きの上書き`;
    case 'overwrite':
      return `overwrite  ${a.path} (${a.diff === undefined ? '' : describeDiff(a.diff)})${a.backup === undefined ? ' — 先に退避します' : ` — 退避: ${a.backup}`}`;
    case 'keep':
      return `keep       ${a.path} — 既存の個人設定は変更しません`;
    case 'update':
      return `update     ${a.path} — インストール済みの旧版を新版へ`;
    case 'remove-stale':
      return `remove     ${a.path} — 正本から無くなった旧ファイル（退避: ${a.backup ?? ''}）`;
    case 'keep-stale':
      return `keep       ${a.path} — 正本から無くなった（または変更済みの）ため残します。不要なら --yes（退避付きで削除。変更済みは手動で削除）`;
    default:
      return `${a.kind.padEnd(10)} ${a.path}`;
  }
}

function formatInstall(r: InstallResult, scope: InstallScope): string[] {
  const lines = [`mochiya install (${scope}${r.dryRun ? ', dry-run' : ''})`];
  const counts = new Map<string, number>();
  for (const a of r.actions) {
    counts.set(a.kind, (counts.get(a.kind) ?? 0) + 1);
    if (a.kind !== 'unchanged') lines.push(`  ${describeInstallAction(a)}`);
  }
  lines.push(`summary: ${[...counts].map(([k, n]) => `${k}=${n}`).join(' ') || 'nothing to do'}`);
  if (r.conflicts > 0) lines.push(`${r.conflicts} 件の別内容の既存ファイルを上書きせずスキップしました。差分を確認し、上書きしてよければ --yes を付けて再実行してください（退避ファイルを作ります）。`);
  if (!r.dryRun && r.manifestWritten) lines.push('インストール台帳: .mochiya/install-manifest.json（アンインストールはここに記録したファイルだけを消します）');
  if (!r.dryRun && scope === 'project') {
    lines.push('次の手順: .mochiya/ は個人設定です。.gitignore への追加を推奨します（このスクリプトは .gitignore を変更しません）。');
    lines.push('          T3 Code では Restart agent session（コマンドパレット Ctrl+K / Cmd+K）後に $mochiya / /mochiya を明示起動します。診断: mochiya doctor --repo . --models .mochiya/models.yaml');
  }
  return lines;
}

function formatUninstall(r: UninstallResult): string[] {
  const lines = [`mochiya uninstall (${r.scope}${r.dryRun ? ', dry-run' : ''})`];
  if (!r.installed) {
    lines.push('インストール台帳が見つかりません（未導入、または削除済み）。何も変更していません。');
    return lines;
  }
  for (const a of r.actions) {
    if (a.kind === 'already-absent') continue;
    const note =
      a.kind === 'keep-modified'
        ? ' — 変更済みのため残しました'
        : a.kind === 'keep-unsafe'
          ? ' — 通常ファイルではない／リンクのため残しました'
          : a.kind === 'keep-unknown'
            ? ' — 現行の配布ファイルではないため残しました（台帳だけを根拠に削除しません）'
            : a.kind === 'keep-dir'
              ? ' — 空でないため残しました（退避ファイル等）'
              : '';
    lines.push(`  ${a.kind.padEnd(15)} ${a.path}${note}`);
  }
  if (r.kept > 0) lines.push(`${r.kept} 件のファイルは変更済み・安全でない・現行の配布ファイルではないため削除していません。不要なら手動で削除してください。`);
  return lines;
}

function formatStatus(r: StatusResult): string[] {
  const lines = [`mochiya status (${r.scope})`];
  if (r.manifest === 'absent') return [...lines, 'not installed: インストール台帳がありません'];
  if (r.manifest === 'invalid') return [...lines, `invalid manifest: ${r.reason ?? ''}`];
  for (const e of r.entries) if (e.state !== 'ok') lines.push(`  ${e.state.padEnd(8)} ${e.path}`);
  for (const p of r.outdated) lines.push(`  outdated ${p}（再インストールで更新されます）`);
  lines.push(r.ok ? `installed: ${r.entries.length} files, all unchanged and up to date` : `installed: ${r.entries.length} files, needs attention`);
  return lines;
}

/** インストーラー CLI（テストから直接呼べる）。終了コードを返す。 */
export function runInstallCli(argv: readonly string[], deps: InstallCliDeps = {}): number {
  const out = deps.stdout ?? process.stdout;
  const err = deps.stderr ?? process.stderr;
  let args: ParsedArgs;
  try {
    if (argv.includes('--help') || argv.includes('-h')) {
      out.write(USAGE);
      return EXIT.ok;
    }
    args = parseArgs(argv);
  } catch (error) {
    err.write(`install: ${error instanceof Error ? error.message : 'invalid arguments'}\n${USAGE}`);
    return EXIT.usage;
  }
  const scope: InstallScope = args.global ? 'global' : 'project';
  const cwd = deps.cwd ?? process.cwd();
  const mochiyaRoot = deps.mochiyaRoot ?? resolve(dirname(fileURLToPath(import.meta.url)), '..');
  const home = deps.home ?? homedir();
  const targetRoot = args.global ? resolve(cwd, args.home ?? home) : resolve(cwd, args.project ?? '.');
  try {
    lstatSync(targetRoot);
  } catch {
    err.write('install: 配置先のディレクトリが存在しません\n');
    return EXIT.error;
  }
  // プロジェクト内導入の配置先がホームディレクトリ自身なら拒否する（既定の cwd がホームのまま ~/.claude 等を作らせない）。
  // ホームへの導入は --global --yes という明示同意の経路だけ
  if (scope === 'project' && args.command !== 'status' && isSameDirectory(targetRoot, home, deps.platform)) {
    err.write('install: プロジェクトの配置先がホームディレクトリです。ホーム直下へのプロジェクト内導入は行いません（プロジェクトのディレクトリを --project で指定するか、ホームへ導入するなら --global --yes を明示してください）\n');
    return EXIT.error;
  }
  const base = { targetRoot, scope, dryRun: args.dryRun, ...(deps.now === undefined ? {} : { now: deps.now }) };
  try {
    if (args.command === 'install') {
      const result = install({ mochiyaRoot, yes: args.yes, ...base });
      out.write(args.json ? `${JSON.stringify(result, null, 2)}\n` : `${formatInstall(result, scope).join('\n')}\n`);
      return result.conflicts > 0 ? EXIT.pending : EXIT.ok;
    }
    if (args.command === 'uninstall') {
      const result = uninstall({ ...base, mochiyaRoot });
      out.write(args.json ? `${JSON.stringify(result, null, 2)}\n` : `${formatUninstall(result).join('\n')}\n`);
      return EXIT.ok;
    }
    const result = status({ mochiyaRoot, targetRoot, scope });
    out.write(args.json ? `${JSON.stringify(result, null, 2)}\n` : `${formatStatus(result).join('\n')}\n`);
    return result.ok ? EXIT.ok : EXIT.error;
  } catch (error) {
    if (error instanceof InstallError) err.write(`install: ${error.message}\n`);
    else {
      const code = (error as { code?: unknown }).code;
      err.write(`install: ${error instanceof Error ? error.name : 'Error'}${typeof code === 'string' ? ` (${code})` : ''}\n`);
    }
    return EXIT.error;
  }
}

// 直接実行されたときだけ起動する（テストからの import では何もしない）
const entry = process.argv[1];
if (entry !== undefined && import.meta.url === pathToFileURL(resolve(entry)).href) {
  process.exitCode = runInstallCli(process.argv.slice(2));
}
