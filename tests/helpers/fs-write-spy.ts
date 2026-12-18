/**
 * テスト専用: `node --import` で先に読み込み、`node:fs` の書込み系 API が触れるパスを記録する（AO-014）。
 *
 * `MOCHIYA_FS_SPY_LOG` で指定したファイルへ、1 行 1 パス（絶対パス）で追記する。記録した後は元の関数を呼ぶので、
 * 挙動は変えない。インストーラーが「実ホームへ書かない」ことを、子プロセスの実際の書込み先で検証するために使う。
 * `syncBuiltinESMExports()` で `import { writeFileSync } from 'node:fs'` の名前付き束縛にも反映する。
 */
import fs from 'node:fs';
import { syncBuiltinESMExports } from 'node:module';
import { resolve } from 'node:path';

const log = process.env.MOCHIYA_FS_SPY_LOG;
if (log === undefined || log === '') throw new Error('MOCHIYA_FS_SPY_LOG is required');
const append = fs.appendFileSync.bind(fs);
/** ログへの追記が内部で `fs.writeFileSync` 等（パッチ済み）を呼び返すため、再入を防ぐ。 */
let recording = false;
const record = (...paths: unknown[]): void => {
  if (recording) return;
  recording = true;
  try {
    for (const p of paths) {
      if (typeof p === 'string') append(log, `${resolve(p)}\n`);
      else if (p instanceof URL) append(log, `${resolve(p.pathname)}\n`);
      else if (Buffer.isBuffer(p)) append(log, `${resolve(p.toString())}\n`);
    }
  } finally {
    recording = false;
  }
};

const writers = ['writeFileSync', 'appendFileSync', 'mkdirSync', 'rmSync', 'rmdirSync', 'unlinkSync', 'truncateSync', 'cpSync', 'mkdtempSync'] as const;
const twoPath = ['copyFileSync', 'renameSync', 'linkSync', 'symlinkSync'] as const;
const target = fs as unknown as Record<string, (...args: unknown[]) => unknown>;

for (const name of writers) {
  const original = target[name];
  if (original === undefined) continue;
  target[name] = function patched(this: unknown, ...args: unknown[]): unknown {
    record(args[0]);
    return original.apply(this, args);
  };
}
for (const name of twoPath) {
  const original = target[name];
  if (original === undefined) continue;
  target[name] = function patched(this: unknown, ...args: unknown[]): unknown {
    record(args[0], args[1]);
    return original.apply(this, args);
  };
}
const openOriginal = target.openSync;
if (openOriginal !== undefined) {
  target.openSync = function patched(this: unknown, ...args: unknown[]): unknown {
    const flags = args[1];
    if (typeof flags === 'string' ? /[wa+]/.test(flags) : typeof flags === 'number' && flags !== 0) record(args[0]);
    return openOriginal.apply(this, args);
  };
}
syncBuiltinESMExports();
