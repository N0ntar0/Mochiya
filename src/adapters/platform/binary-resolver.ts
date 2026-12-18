/**
 * 実行ファイル（既定は T3 CLI `t3`）のクロスプラットフォーム解決（AO-009 / Phase 2C Wave 1A）。
 *
 * 解決順（fail-closed）:
 * 1. `MOCHIYA_<NAME>_BIN`（例: `MOCHIYA_T3_BIN`）。指定されていればそれだけを判定し、存在しない・実行不可なら
 *    PATH へフォールバックせず `null` を返す（利用者が明示した経路を黙って別物へ差し替えない）。
 * 2. `PATH`。Linux / macOS は `:` 区切りで実行権限を確認し、Windows は `;` 区切りで `.exe` / `.cmd` / `.bat`
 *    （`PATHEXT` 対応）を探す。引用符で囲まれた・空白を含むディレクトリに対応する。
 * 3. OS 別の探索。WSL2 と判定された Linux のみ `~/.t3/wsl-runtime/sha256-* /t3` を探索する（WSL2 は必須要件ではない）。
 *    通常の Linux / macOS / Windows の標準候補ディレクトリは `extraSearchDirs` で差し替えできる。
 *
 * ファイルシステム・環境・プラットフォーム判定はすべて `ResolveDeps` で注入できる（実ファイルなしでテストする）。
 * 認証ファイル（`~/.t3/userdata/secrets/` 等）には一切触れない。
 */
import { accessSync, constants, existsSync, readdirSync, statSync } from 'node:fs';
import { homedir, release } from 'node:os';
import path from 'node:path';
import type { BinaryResolver } from '../../core/contracts/ports.ts';

export type ResolveEnv = Record<string, string | undefined>;

export interface ResolveDeps {
  platform: NodeJS.Platform;
  env: ResolveEnv;
  home: string;
  /** WSL2 上の Linux か。`true` のときだけ `~/.t3/wsl-runtime` を探索する。 */
  isWsl: boolean;
  exists: (p: string) => boolean;
  /** 実行可能な通常ファイルか（POSIX は実行権限、Windows は通常ファイルであることを確認）。 */
  isExecutable: (p: string) => boolean;
  readdir: (p: string) => string[];
}

export interface PlatformBinaryResolverOptions {
  deps?: Partial<ResolveDeps>;
  /** OS 別の標準候補ディレクトリ（PATH に無い場合の最後の手段）。未指定なら `defaultExtraSearchDirs`。 */
  extraSearchDirs?: (deps: ResolveDeps) => readonly string[];
}

/** Windows で直接起動できる拡張子（`.js` / `.vbs` 等のスクリプトは起動対象にしない）。 */
const WINDOWS_EXECUTABLE_EXTS: readonly string[] = ['.exe', '.cmd', '.bat', '.com'];
const DEFAULT_WINDOWS_EXTS: readonly string[] = ['.exe', '.cmd', '.bat'];

const BARE_NAME = /^[A-Za-z0-9][A-Za-z0-9._-]*$/;

/** 実プロセス環境から WSL2 かどうかを判定する（Linux 以外は常に false）。 */
export function detectWsl(platform: NodeJS.Platform, env: ResolveEnv, osRelease: string = release()): boolean {
  if (platform !== 'linux') return false;
  if ((env.WSL_DISTRO_NAME ?? '') !== '' || (env.WSL_INTEROP ?? '') !== '') return true;
  return /microsoft|wsl/i.test(osRelease);
}

function defaultIsExecutable(platform: NodeJS.Platform): (p: string) => boolean {
  return (p) => {
    try {
      if (!statSync(p).isFile()) return false;
      if (platform === 'win32') return true;
      accessSync(p, constants.X_OK);
      return true;
    } catch {
      return false;
    }
  };
}

function defaultDeps(): ResolveDeps {
  const platform = process.platform;
  const env = process.env;
  return {
    platform,
    env,
    home: homedir(),
    isWsl: detectWsl(platform, env),
    exists: existsSync,
    isExecutable: defaultIsExecutable(platform),
    readdir: (p) => readdirSync(p),
  };
}

/** `t3` → `MOCHIYA_T3_BIN`。英数字と `_` 以外は `_` にする。 */
export function overrideEnvVarName(name: string): string {
  return `MOCHIYA_${name.toUpperCase().replace(/[^A-Z0-9]/g, '_')}_BIN`;
}

/** 標準候補ディレクトリ（未実機検証の一般的な配置。PATH 解決が失敗したときの最後の手段）。 */
export function defaultExtraSearchDirs(deps: ResolveDeps): readonly string[] {
  const p = pathFor(deps.platform);
  switch (deps.platform) {
    case 'win32': {
      const local = deps.env.LOCALAPPDATA;
      return [
        ...(local ? [p.join(local, 'Programs', 't3'), p.join(local, 't3', 'bin')] : []),
        p.join(deps.home, '.t3', 'bin'),
      ];
    }
    case 'darwin':
      return ['/opt/homebrew/bin', '/usr/local/bin', p.join(deps.home, '.local', 'bin'), p.join(deps.home, '.t3', 'bin')];
    default:
      return [p.join(deps.home, '.local', 'bin'), '/usr/local/bin', p.join(deps.home, '.t3', 'bin')];
  }
}

function pathFor(platform: NodeJS.Platform): path.PlatformPath {
  return platform === 'win32' ? path.win32 : path.posix;
}

/** `PATHEXT` から起動可能な拡張子だけを順序どおり取り出し、足りない既定拡張子を後ろへ足す。 */
function windowsExtensions(env: ResolveEnv): string[] {
  const out: string[] = [];
  const pathext = env.PATHEXT ?? env.Pathext ?? env.pathext ?? '';
  for (const raw of pathext.split(';')) {
    const ext = raw.trim().toLowerCase();
    if (WINDOWS_EXECUTABLE_EXTS.includes(ext) && !out.includes(ext)) out.push(ext);
  }
  for (const ext of DEFAULT_WINDOWS_EXTS) if (!out.includes(ext)) out.push(ext);
  return out;
}

function stripQuotes(dir: string): string {
  const trimmed = dir.trim();
  return trimmed.length >= 2 && trimmed.startsWith('"') && trimmed.endsWith('"') ? trimmed.slice(1, -1) : trimmed;
}

function hasWindowsExecutableExt(filePath: string): boolean {
  const lower = filePath.toLowerCase();
  return WINDOWS_EXECUTABLE_EXTS.some((ext) => lower.endsWith(ext));
}

/** `PlatformBinaryResolver` の実装。インスタンスは状態を持たない（毎回の解決で再探索する）。 */
export class PlatformBinaryResolver implements BinaryResolver {
  private readonly deps: ResolveDeps;
  private readonly extraSearchDirs: (deps: ResolveDeps) => readonly string[];

  constructor(options: PlatformBinaryResolverOptions = {}) {
    const base = defaultDeps();
    const merged = { ...base, ...options.deps };
    // platform / env だけを差し替えたテストでも、WSL 判定と実行可否の既定が整合するようにする。
    if (options.deps?.isWsl === undefined && (options.deps?.platform !== undefined || options.deps?.env !== undefined)) {
      merged.isWsl = detectWsl(merged.platform, merged.env);
    }
    if (options.deps?.isExecutable === undefined && options.deps?.platform !== undefined) {
      merged.isExecutable = defaultIsExecutable(merged.platform);
    }
    this.deps = merged;
    this.extraSearchDirs = options.extraSearchDirs ?? defaultExtraSearchDirs;
  }

  resolve(name: string, env?: ResolveEnv): string | null {
    // 相対パス・区切り文字入りの名前は解決しない（カレントディレクトリ経由の実行ファイル差し替えを防ぐ）。
    if (!BARE_NAME.test(name)) return null;
    const deps: ResolveDeps = env === undefined ? this.deps : { ...this.deps, env };
    const p = pathFor(deps.platform);

    const overrideVar = overrideEnvVarName(name);
    const rawOverride = deps.env[overrideVar];
    if (rawOverride !== undefined && rawOverride !== '') {
      const override = rawOverride.trim();
      if (override === '' || !p.isAbsolute(override)) return null;
      if (deps.platform === 'win32' && !hasWindowsExecutableExt(override)) return null;
      return this.usable(deps, override) ? override : null;
    }

    const names = this.fileNames(deps, name);

    const pathValue = deps.env.PATH ?? deps.env.Path ?? deps.env.path ?? '';
    const delimiter = deps.platform === 'win32' ? ';' : ':';
    for (const raw of pathValue.split(delimiter)) {
      const dir = stripQuotes(raw);
      if (dir === '' || !p.isAbsolute(dir)) continue;
      const hit = this.firstUsable(deps, p, dir, names);
      if (hit !== null) return hit;
    }

    if (name === 't3' && deps.isWsl) {
      const hit = this.findWslRuntime(deps, p, names);
      if (hit !== null) return hit;
    }

    for (const dir of this.extraSearchDirs(deps)) {
      if (!p.isAbsolute(dir)) continue;
      const hit = this.firstUsable(deps, p, dir, names);
      if (hit !== null) return hit;
    }
    return null;
  }

  private fileNames(deps: ResolveDeps, name: string): string[] {
    if (deps.platform !== 'win32') return [name];
    if (hasWindowsExecutableExt(name)) return [name];
    return windowsExtensions(deps.env).map((ext) => `${name}${ext}`);
  }

  private usable(deps: ResolveDeps, candidate: string): boolean {
    try {
      return deps.exists(candidate) && deps.isExecutable(candidate);
    } catch {
      return false;
    }
  }

  private firstUsable(deps: ResolveDeps, p: path.PlatformPath, dir: string, names: readonly string[]): string | null {
    for (const file of names) {
      const candidate = p.join(dir, file);
      if (this.usable(deps, candidate)) return candidate;
    }
    return null;
  }

  /** WSL2 のみ: `~/.t3/wsl-runtime/sha256-*` 配下の `t3`。ディレクトリ名の昇順で決定的に選ぶ。 */
  private findWslRuntime(deps: ResolveDeps, p: path.PlatformPath, names: readonly string[]): string | null {
    const runtimeDir = p.join(deps.home, '.t3', 'wsl-runtime');
    let entries: string[];
    try {
      if (!deps.exists(runtimeDir)) return null;
      entries = deps.readdir(runtimeDir);
    } catch {
      return null;
    }
    for (const entry of entries.filter((e) => e.startsWith('sha256-')).sort()) {
      const hit = this.firstUsable(deps, p, p.join(runtimeDir, entry), names);
      if (hit !== null) return hit;
    }
    return null;
  }
}

/** T3 CLI の解決ヘルパー。解決できなければ `null`（呼び出し側は fail-closed で扱う）。 */
export function resolveT3Binary(deps: Partial<ResolveDeps> = {}, env?: ResolveEnv): string | null {
  return new PlatformBinaryResolver({ deps }).resolve('t3', env);
}
