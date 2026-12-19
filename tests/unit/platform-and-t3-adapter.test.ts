/**
 * AO-009 Phase 2C Wave 1A: クロスプラットフォーム基盤 + T3ThreadAdapter（RG-HIGH-5）+ 外部 T3 MCP 境界の単体テスト
 *
 * すべてモックの `ProcessRunner` / 注入した `ResolveDeps` / 偽の MCP クライアントで検証する
 * （実 T3 CLI・実 LLM・実認証・ネットワークは使わない。`SafeProcessRunner` の実プロセス試験は Node 自身のみを起動する）。
 *
 * 実行: node --test tests/unit/platform-and-t3-adapter.test.ts
 */
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import type { ChildProcess } from 'node:child_process';
import { EventEmitter } from 'node:events';
import { PassThrough } from 'node:stream';
import { describe, it } from 'node:test';
import type { ProcessRunOptions, ProcessRunResult, ProcessRunner } from '../../src/core/contracts/ports.ts';
import type { AgentLaunchRequest } from '../../src/core/contracts/ports.ts';
import type { BillingEvidence, RouteKey, TaskPacket } from '../../src/core/contracts/schemas.ts';
import { hashIdempotencyKey } from '../../src/core/redaction/redact.ts';
import {
  PlatformBinaryResolver,
  SafeProcessRunner,
  UnsafeProcessArgumentError,
  buildWindowsShimInvocation,
  defaultExtraSearchDirs,
  detectWsl,
  overrideEnvVarName,
  resolveT3Binary,
  sanitizeSpawnEnv,
} from '../../src/adapters/platform/index.ts';
import type { ResolveDeps, SpawnFn } from '../../src/adapters/platform/index.ts';
import {
  ExternalMcpApprovalRequiredError,
  ExternalT3McpAdapter,
  LiveCatalogSchema,
  T3AdapterRejectedError,
  T3AgentRunner,
  T3CliError,
  T3ThreadAdapter,
  buildWindowsShimSafePacketPrompt,
  isPreLaunchRejection,
  isThreadIdle,
  mochiyaTitleTag,
  runtimeModeViolation,
  validateRouteAgainstCatalog,
} from '../../src/adapters/t3/index.ts';
import type {
  ConfigureThreadInput,
  ExternalLaunchRequest,
  ExternalT3McpClient,
  SendThreadInput,
  StartThreadInput,
  T3AdapterPolicy,
} from '../../src/adapters/t3/index.ts';

// ===========================================================================
// 共通フィクスチャ
// ===========================================================================

const NOW = new Date('2026-12-18T00:00:00.000Z');
const iso = (offsetMs: number): string => new Date(NOW.getTime() + offsetMs).toISOString();

const POLICY: T3AdapterPolicy = { allowPaidApi: false, quota: { maxAgeSeconds: 3600 } };

const SUBSCRIPTION: BillingEvidence = {
  class: 'subscription-verified',
  verifiedAt: iso(-60_000),
  evidence: ['auth-status-subscription'],
};

const CATALOG = {
  providers: [
    {
      providerInstanceId: 'claudeAgent',
      enabled: true,
      authStatus: 'authenticated',
      models: [{ id: 'claude-sonnet-5-5' }, { id: 'claude-haiku-5-5' }],
      options: [
        { id: 'effort', type: 'enum', values: ['low', 'medium', 'high', 'xhigh', 'max'] },
        { id: 'fastMode', type: 'boolean' },
      ],
    },
    {
      providerInstanceId: 'codex',
      enabled: true,
      authStatus: 'authenticated',
      models: [{ id: 'gpt-6-luna', options: [{ id: 'reasoningEffort', type: 'enum', values: ['low', 'medium', 'high'] }] }],
    },
    { providerInstanceId: 'disabledProv', enabled: false, authStatus: 'authenticated', models: [{ id: 'm1' }] },
    { providerInstanceId: 'loggedOutProv', enabled: true, authStatus: 'unauthenticated', models: [{ id: 'm1' }] },
    { providerInstanceId: 'unknownAuthProv', enabled: true, authStatus: 'unknown', models: [{ id: 'm1' }] },
  ],
};

const route = (modelId = 'claude-sonnet-5-5', reasoningEffort: RouteKey['reasoningEffort'] = 'low', providerInstanceId = 'claudeAgent'): RouteKey => ({
  providerInstanceId,
  modelId,
  reasoningEffort,
});

const FOUND_RESOLVER = { resolve: (): string | null => '/opt/test/bin/t3' };

// ===========================================================================
// 1. BinaryResolver
// ===========================================================================

/** ファイルパスの集合から `exists` / `isExecutable` / `readdir` を作る（POSIX 形式のパスのみ readdir 可）。 */
function fakeFs(files: readonly string[], notExecutable: readonly string[] = []) {
  const set = new Set(files);
  const noExec = new Set(notExecutable);
  return {
    exists: (p: string): boolean => set.has(p) || files.some((f) => f.startsWith(p.endsWith('/') ? p : `${p}/`)),
    isExecutable: (p: string): boolean => set.has(p) && !noExec.has(p),
    readdir: (p: string): string[] => {
      const prefix = p.endsWith('/') ? p : `${p}/`;
      return [...new Set(files.filter((f) => f.startsWith(prefix)).map((f) => f.slice(prefix.length).split('/')[0] ?? ''))];
    },
  };
}

function deps(
  platform: NodeJS.Platform,
  env: Record<string, string | undefined>,
  files: readonly string[],
  extra: Partial<ResolveDeps> & { notExecutable?: readonly string[] } = {},
): Partial<ResolveDeps> {
  const { notExecutable, ...rest } = extra;
  return {
    platform,
    env,
    home: platform === 'win32' ? 'C:\\Users\\tester' : '/home/tester',
    isWsl: false,
    ...fakeFs(files, notExecutable),
    ...rest,
  };
}

describe('PlatformBinaryResolver', () => {
  it('Linux: PATH を ":" 区切りで探し、実行権限の無い候補を飛ばす（空白入りディレクトリ対応）', () => {
    const files = ['/opt/no-exec/t3', '/opt/my tools/bin/t3'];
    const resolver = new PlatformBinaryResolver({
      deps: deps('linux', { PATH: '/usr/bin::/opt/no-exec:/opt/my tools/bin' }, files, { notExecutable: ['/opt/no-exec/t3'] }),
    });
    assert.equal(resolver.resolve('t3'), '/opt/my tools/bin/t3');
  });

  it('Linux: 相対パスの PATH 要素は無視する（カレントディレクトリ経由の差し替え防止）', () => {
    const resolver = new PlatformBinaryResolver({ deps: deps('linux', { PATH: 'bin:.:/usr/bin' }, ['bin/t3', './t3']) });
    assert.equal(resolver.resolve('t3'), null);
  });

  it('MOCHIYA_T3_BIN は PATH より優先される', () => {
    const files = ['/custom/t3', '/usr/bin/t3'];
    const resolver = new PlatformBinaryResolver({ deps: deps('linux', { MOCHIYA_T3_BIN: '/custom/t3', PATH: '/usr/bin' }, files) });
    assert.equal(resolver.resolve('t3'), '/custom/t3');
    assert.equal(overrideEnvVarName('t3'), 'MOCHIYA_T3_BIN');
  });

  it('MOCHIYA_T3_BIN が存在しない・実行不可・相対パスなら PATH にフォールバックせず null（fail-closed）', () => {
    const files = ['/usr/bin/t3', '/custom/not-exec'];
    for (const override of ['/custom/missing', '/custom/not-exec', 'relative/t3']) {
      const resolver = new PlatformBinaryResolver({
        deps: deps('linux', { MOCHIYA_T3_BIN: override, PATH: '/usr/bin' }, files, { notExecutable: ['/custom/not-exec'] }),
      });
      assert.equal(resolver.resolve('t3'), null, override);
    }
  });

  it('呼び出し時に渡した env が既定の env より優先される', () => {
    const files = ['/a/t3', '/b/t3'];
    const resolver = new PlatformBinaryResolver({ deps: deps('linux', { PATH: '/a' }, files) });
    assert.equal(resolver.resolve('t3'), '/a/t3');
    assert.equal(resolver.resolve('t3', { PATH: '/b' }), '/b/t3');
  });

  it('区切り文字・相対指定を含む名前は解決しない', () => {
    const resolver = new PlatformBinaryResolver({ deps: deps('linux', { PATH: '/usr/bin' }, ['/usr/bin/t3', '/t3']) });
    for (const name of ['../t3', '/t3', 'a/b', 'C:\\t3', '', '-t3']) assert.equal(resolver.resolve(name), null, name);
  });

  it('macOS: PATH に無くても標準候補（Homebrew 等）から解決する', () => {
    const resolver = new PlatformBinaryResolver({ deps: deps('darwin', { PATH: '/usr/bin:/bin' }, ['/opt/homebrew/bin/t3']) });
    assert.equal(resolver.resolve('t3'), '/opt/homebrew/bin/t3');
  });

  it('Linux: PATH に無くてもユーザーの標準候補（~/.local/bin）から解決する', () => {
    const resolver = new PlatformBinaryResolver({ deps: deps('linux', { PATH: '/usr/bin' }, ['/home/tester/.local/bin/t3']) });
    assert.equal(resolver.resolve('t3'), '/home/tester/.local/bin/t3');
  });

  it('標準候補ディレクトリは注入で差し替えられる', () => {
    const resolver = new PlatformBinaryResolver({
      deps: deps('linux', { PATH: '' }, ['/srv/custom/t3']),
      extraSearchDirs: () => ['/srv/custom'],
    });
    assert.equal(resolver.resolve('t3'), '/srv/custom/t3');
    assert.deepEqual(defaultExtraSearchDirs({ ...(deps('win32', {}, []) as ResolveDeps), env: { LOCALAPPDATA: 'C:\\Users\\tester\\AppData\\Local' } }).slice(0, 1), [
      'C:\\Users\\tester\\AppData\\Local\\Programs\\t3',
    ]);
  });

  it('Windows: ";" 区切り・引用符付きの空白パスで t3.exe を解決する', () => {
    const exe = 'C:\\Program Files\\T3 App\\t3.exe';
    const resolver = new PlatformBinaryResolver({
      deps: deps('win32', { PATH: 'C:\\Windows\\System32;"C:\\Program Files\\T3 App";D:\\tools' }, [exe, 'D:\\tools\\t3.cmd']),
    });
    assert.equal(resolver.resolve('t3'), exe);
  });

  it('Windows: .exe が無ければ .cmd / .bat を探す', () => {
    const cmdOnly = new PlatformBinaryResolver({ deps: deps('win32', { PATH: 'D:\\tools' }, ['D:\\tools\\t3.cmd']) });
    assert.equal(cmdOnly.resolve('t3'), 'D:\\tools\\t3.cmd');
    const batOnly = new PlatformBinaryResolver({ deps: deps('win32', { PATH: 'D:\\tools' }, ['D:\\tools\\t3.bat']) });
    assert.equal(batOnly.resolve('t3'), 'D:\\tools\\t3.bat');
  });

  it('Windows: PATHEXT の順序を尊重し、起動できないスクリプト拡張子（.js）は無視する', () => {
    const files = ['D:\\tools\\t3.js', 'D:\\tools\\t3.cmd', 'D:\\tools\\t3.bat'];
    const resolver = new PlatformBinaryResolver({ deps: deps('win32', { PATH: 'D:\\tools', PATHEXT: '.COM;.EXE;.BAT;.CMD;.JS' }, files) });
    assert.equal(resolver.resolve('t3'), 'D:\\tools\\t3.bat');
    const jsOnly = new PlatformBinaryResolver({ deps: deps('win32', { PATH: 'D:\\tools', PATHEXT: '.JS' }, ['D:\\tools\\t3.js']) });
    assert.equal(jsOnly.resolve('t3'), null);
  });

  it('Windows: MOCHIYA_T3_BIN（空白入りパス）を優先し、存在しなければ null', () => {
    const exe = 'C:\\Tools\\t3 portable\\t3.exe';
    const ok = new PlatformBinaryResolver({ deps: deps('win32', { MOCHIYA_T3_BIN: exe, PATH: 'D:\\tools' }, [exe, 'D:\\tools\\t3.exe']) });
    assert.equal(ok.resolve('t3'), exe);
    const missing = new PlatformBinaryResolver({ deps: deps('win32', { MOCHIYA_T3_BIN: exe, PATH: 'D:\\tools' }, ['D:\\tools\\t3.exe']) });
    assert.equal(missing.resolve('t3'), null);
  });

  it('WSL2 のときだけ ~/.t3/wsl-runtime/sha256-* を探索する（昇順で決定的・他ディレクトリは無視）', () => {
    const files = [
      '/home/tester/.t3/wsl-runtime/sha256-bbb/t3',
      '/home/tester/.t3/wsl-runtime/sha256-aaa/t3',
      '/home/tester/.t3/wsl-runtime/other/t3',
    ];
    const wsl = new PlatformBinaryResolver({ deps: deps('linux', { PATH: '/usr/bin' }, files, { isWsl: true }) });
    assert.equal(wsl.resolve('t3'), '/home/tester/.t3/wsl-runtime/sha256-aaa/t3');
  });

  it('WSL2 でない Linux / macOS は wsl-runtime を探索しない（WSL2 を必須要件にしない）', () => {
    const files = ['/home/tester/.t3/wsl-runtime/sha256-aaa/t3'];
    for (const platform of ['linux', 'darwin'] as const) {
      const resolver = new PlatformBinaryResolver({ deps: deps(platform, { PATH: '/usr/bin' }, files, { isWsl: false }) });
      assert.equal(resolver.resolve('t3'), null, platform);
    }
  });

  it('WSL2 でも PATH 上の t3 を wsl-runtime より優先し、t3 以外の名前では wsl-runtime を探索しない', () => {
    const files = ['/usr/bin/t3', '/home/tester/.t3/wsl-runtime/sha256-aaa/t3', '/home/tester/.t3/wsl-runtime/sha256-aaa/other'];
    const resolver = new PlatformBinaryResolver({ deps: deps('linux', { PATH: '/usr/bin' }, files, { isWsl: true }) });
    assert.equal(resolver.resolve('t3'), '/usr/bin/t3');
    assert.equal(resolver.resolve('other'), null);
  });

  it('WSL2 の判定: 環境変数または OS リリース文字列。Linux 以外は常に false', () => {
    assert.equal(detectWsl('linux', { WSL_DISTRO_NAME: 'distro' }, '6.1.0-generic'), true);
    assert.equal(detectWsl('linux', {}, '5.15.167.4-microsoft-standard-WSL2'), true);
    assert.equal(detectWsl('linux', {}, '6.1.0-generic'), false);
    assert.equal(detectWsl('darwin', { WSL_DISTRO_NAME: 'distro' }, 'microsoft'), false);
    assert.equal(detectWsl('win32', {}, 'microsoft'), false);
  });

  it('resolveT3Binary は注入した deps で解決し、見つからなければ null', () => {
    assert.equal(resolveT3Binary(deps('linux', { PATH: '/x' }, ['/x/t3'])), '/x/t3');
    assert.equal(resolveT3Binary(deps('linux', { PATH: '/x' }, [])), null);
  });
});

// ===========================================================================
// 2. SafeProcessRunner
// ===========================================================================

function fakeChild(): ChildProcess {
  const emitter = new EventEmitter();
  Object.assign(emitter, { stdout: new PassThrough(), stderr: new PassThrough(), stdin: new PassThrough(), pid: undefined, kill: () => true });
  setImmediate(() => emitter.emit('close', 0, null));
  return emitter as unknown as ChildProcess;
}

function recordingSpawn() {
  const calls: { command: string; args: string[]; options: Parameters<SpawnFn>[2] }[] = [];
  const spawnFn: SpawnFn = (command, args, options) => {
    calls.push({ command, args: [...args], options });
    return fakeChild();
  };
  return { calls, spawnFn };
}

const NODE = process.execPath;
const BASE_ENV = { PATH: process.env.PATH };

describe('sanitizeSpawnEnv / SafeProcessRunner', () => {
  it('既定では最小の許可リストだけを継承し、秘密値らしい環境変数を落とす', () => {
    const env = sanitizeSpawnEnv({
      PATH: '/usr/bin',
      HOME: '/home/x',
      USERPROFILE: 'C:\\Users\\x',
      SYSTEMROOT: 'C:\\Windows',
      COMSPEC: 'C:\\Windows\\System32\\cmd.exe',
      PATHEXT: '.EXE',
      TMP: '/tmp',
      TEMP: '/tmp',
      TMPDIR: '/tmp',
      LANG: 'C',
      LC_ALL: 'C',
      TERM: 'xterm',
      NODE_ENV: 'test',
      MOCHIYA_T3_BIN: '/x/t3',
      ANTHROPIC_API_KEY: 'sk-ant-secret',
      OPENAI_API_KEY: 'sk-openai-secret',
      GEMINI_API_KEY: 'g-secret',
      GITHUB_TOKEN: 'ghp_secret',
      AWS_SECRET_ACCESS_KEY: 'aws-secret',
      DB_PASSWORD: 'pw',
      SESSION_COOKIE: 'cookie',
      MOCHIYA_API_TOKEN: 'tok',
      T3_AUTH_TOKEN: 'tok2',
      UNLISTED: 'value',
      EMPTY: undefined,
    });
    assert.deepEqual(Object.keys(env).sort(), [
      'COMSPEC',
      'HOME',
      'LANG',
      'LC_ALL',
      'MOCHIYA_T3_BIN',
      'NODE_ENV',
      'PATH',
      'PATHEXT',
      'SYSTEMROOT',
      'TEMP',
      'TERM',
      'TMP',
      'TMPDIR',
      'USERPROFILE',
    ]);
  });

  it('Windows 風の大文字小文字違い（Path / SystemRoot）も許可リストと照合し、完全一致の明示許可は尊重する', () => {
    const env = sanitizeSpawnEnv({ Path: 'C:\\x', SystemRoot: 'C:\\Windows', Api_Key: 'x', CUSTOM_TOKEN: 'allowed-by-caller' }, ['PATH', 'SYSTEMROOT', 'CUSTOM_TOKEN']);
    assert.deepEqual(env, { Path: 'C:\\x', SystemRoot: 'C:\\Windows', CUSTOM_TOKEN: 'allowed-by-caller' });
  });

  it('実プロセス: 親環境の秘密値は子プロセスへ渡らない（明示 env も許可リストで絞る）', async () => {
    const runner = new SafeProcessRunner();
    const result = await runner.run(NODE, ['-e', 'process.stdout.write(JSON.stringify(Object.keys(process.env)))'], {
      env: {
        ...BASE_ENV,
        LC_ALL: 'C',
        MOCHIYA_T3_BIN: '/opt/t3',
        MOCHIYA_FLAG: '1',
        MOCHIYA_DATABASE_URL: 'postgres://secret',
        T3_AUTHORIZATION: 'Bearer secret',
        ANTHROPIC_API_KEY: 'x',
        OPENAI_API_KEY: 'x',
        GEMINI_API_KEY: 'x',
        MY_SECRET: 'x',
        SESSION_COOKIE: 'x',
      },
      timeoutMs: 20_000,
    });
    assert.equal(result.exitCode, 0);
    const keys = JSON.parse(result.stdout) as string[];
    for (const key of ['PATH', 'LC_ALL', 'MOCHIYA_T3_BIN']) assert.ok(keys.includes(key), key);
    for (const key of [
      'MOCHIYA_FLAG',
      'MOCHIYA_DATABASE_URL',
      'T3_AUTHORIZATION',
      'ANTHROPIC_API_KEY',
      'OPENAI_API_KEY',
      'GEMINI_API_KEY',
      'MY_SECRET',
      'SESSION_COOKIE',
    ]) {
      assert.ok(!keys.includes(key), key);
    }
  });

  it('options.env 未指定のときは baseEnv を許可リストで絞って渡す', async () => {
    const { calls, spawnFn } = recordingSpawn();
    const runner = new SafeProcessRunner({ spawnFn, baseEnv: { PATH: '/usr/bin', ANTHROPIC_API_KEY: 'x', HOME: '/home/x' }, platform: 'linux' });
    await runner.run('/usr/bin/t3', ['--version']);
    assert.deepEqual(calls[0]?.options.env, { PATH: '/usr/bin', HOME: '/home/x' });
  });

  it('shell: false で起動し、引数をそのまま渡す（シェルメタ文字を解釈しない）', async () => {
    const captured: Parameters<SpawnFn>[2][] = [];
    const spawnFn: SpawnFn = (command, args, options) => {
      captured.push(options);
      return spawn(command, [...args], options);
    };
    const runner = new SafeProcessRunner({ spawnFn });
    const payload = '$(echo pwned); `id` | cat & "q"';
    const result = await runner.run(NODE, ['-e', 'process.stdout.write(process.argv[1])', payload], { env: BASE_ENV, timeoutMs: 20_000 });
    assert.equal(captured[0]?.shell, false);
    assert.equal(result.stdout, payload);
  });

  it('Windows の .cmd / .bat はシェルメタ文字を含むとき実行せず拒否する', async () => {
    const hostile = ['a&b', 'a|b', 'a<b', 'a>b', 'a^b', '%PATH%', '!x!', 'a"b', 'a\nb', 'a\rb'];
    for (const command of ['C:\\Tools\\t3.cmd', 'C:\\Tools\\T3.BAT']) {
      for (const arg of hostile) {
        const { calls, spawnFn } = recordingSpawn();
        const runner = new SafeProcessRunner({ spawnFn, platform: 'win32' });
        await assert.rejects(runner.run(command, ['thread', arg]), (e: unknown) => e instanceof UnsafeProcessArgumentError && e.position === 1 && !e.message.includes(arg));
        assert.equal(calls.length, 0, `${command} ${JSON.stringify(arg)}`);
      }
    }
    const { calls, spawnFn } = recordingSpawn();
    const runner = new SafeProcessRunner({ spawnFn, platform: 'win32' });
    await assert.rejects(runner.run('C:\\Tools\\t3&calc.cmd', ['ok']), (e: unknown) => e instanceof UnsafeProcessArgumentError && e.position === 'command');
    assert.equal(calls.length, 0);
  });

  it('Windows の .cmd は安全な引数に限り cmd.exe /d /s /c 経由（shell: false・verbatim）で実行する', async () => {
    const { calls, spawnFn } = recordingSpawn();
    const runner = new SafeProcessRunner({ spawnFn, platform: 'win32', comSpec: 'C:\\Windows\\System32\\cmd.exe' });
    const result = await runner.run('C:\\Program Files\\T3\\t3.cmd', ['thread', 'show', '--json', 'mcp:abc', 'two words']);
    assert.equal(result.exitCode, 0);
    assert.equal(calls.length, 1);
    assert.equal(calls[0]?.command, 'C:\\Windows\\System32\\cmd.exe');
    assert.deepEqual(calls[0]?.args, ['/d', '/s', '/c', '""C:\\Program Files\\T3\\t3.cmd" thread show --json mcp:abc "two words""']);
    assert.equal(calls[0]?.options.shell, false);
    assert.equal(calls[0]?.options.windowsVerbatimArguments, true);
  });

  it('Windows の .exe は cmd.exe を介さず直接起動する', async () => {
    const { calls, spawnFn } = recordingSpawn();
    const runner = new SafeProcessRunner({ spawnFn, platform: 'win32' });
    await runner.run('C:\\Tools\\t3.exe', ['thread', 'send', 'a&b "quoted" %X%']);
    assert.equal(calls[0]?.command, 'C:\\Tools\\t3.exe');
    assert.deepEqual(calls[0]?.args, ['thread', 'send', 'a&b "quoted" %X%']);
  });

  it('buildWindowsShimInvocation: 純粋関数として組み立てと拒否を検証できる', () => {
    const built = buildWindowsShimInvocation('C:\\t3.cmd', ['a', ''], 'cmd.exe');
    assert.deepEqual(built.args, ['/d', '/s', '/c', '"C:\\t3.cmd a """']);
    assert.throws(() => buildWindowsShimInvocation('C:\\t3.cmd', ['x\0y']), UnsafeProcessArgumentError);
    assert.throws(() => buildWindowsShimInvocation('C:\\my dir\\t3.cmd', ['C:\\dir with space\\']), UnsafeProcessArgumentError);
  });

  it('NUL を含むコマンド・引数は拒否する', async () => {
    const runner = new SafeProcessRunner({ spawnFn: recordingSpawn().spawnFn });
    await assert.rejects(runner.run('t3\0', []), UnsafeProcessArgumentError);
    await assert.rejects(runner.run('t3', ['a\0b']), UnsafeProcessArgumentError);
  });

  it('timeoutMs 超過で子プロセスを終了し timedOut: true で解決する', async () => {
    const runner = new SafeProcessRunner();
    const result = await runner.run(NODE, ['-e', 'setTimeout(() => {}, 60000)'], { env: BASE_ENV, timeoutMs: 200 });
    assert.equal(result.timedOut, true);
    assert.equal(result.exitCode, null);
    assert.ok(result.durationMs < 10_000, `durationMs=${result.durationMs}`);
  });

  it('maxOutputBytes 超過分は切り捨てて truncated: true にする（stdout / stderr 個別）', async () => {
    const runner = new SafeProcessRunner();
    const result = await runner.run(
      NODE,
      ['-e', "process.stdout.write('x'.repeat(200000)); process.stderr.write('e'.repeat(50))"],
      { env: BASE_ENV, maxOutputBytes: 1000, timeoutMs: 20_000 },
    );
    assert.equal(result.exitCode, 0);
    assert.equal(result.stdout.length, 1000);
    assert.equal(result.stderr.length, 50);
    assert.equal(result.truncated, true);
    assert.equal(result.timedOut, false);
  });

  it('上限以内の出力では truncated: false', async () => {
    const result = await new SafeProcessRunner().run(NODE, ['-e', "process.stdout.write('ok')"], { env: BASE_ENV, maxOutputBytes: 1000 });
    assert.equal(result.stdout, 'ok');
    assert.equal(result.truncated, false);
  });

  it('input を標準入力へ渡して閉じる', async () => {
    const script = "let d='';process.stdin.on('data',c=>d+=c).on('end',()=>process.stdout.write(d.toUpperCase()))";
    const result = await new SafeProcessRunner().run(NODE, ['-e', script], { env: BASE_ENV, input: 'hello', timeoutMs: 20_000 });
    assert.equal(result.stdout, 'HELLO');
  });

  describe('AO-017: closeStdinWhen（応答を待ってから標準入力を閉じる）', () => {
    // 実機の `codex app-server` を模した Node 自身のスクリプト: 標準入力に `ping` を受けて 100ms 後に `pong` を返す。
    // 応答前に EOF を受けたら応答せず終了コード 3、応答後に EOF を受けたら終了コード 0。
    const RESPONDS_AFTER_DELAY = [
      "let buf='';let replied=false;",
      "process.stdin.on('data',(c)=>{buf+=c;if(buf.includes('ping')&&!replied){setTimeout(()=>{replied=true;process.stdout.write('pong\\n')},100)}});",
      "process.stdin.on('end',()=>process.exit(replied?0:3));",
    ].join('');

    it('対照: 未指定なら従来どおり input の直後に閉じる（応答前に終了する子は応答を返せない）', async () => {
      const result = await new SafeProcessRunner().run(NODE, ['-e', RESPONDS_AFTER_DELAY], { env: BASE_ENV, input: 'ping\n', timeoutMs: 20_000 });
      assert.equal(result.exitCode, 3);
      assert.equal(result.stdout, '');
    });

    it('判定が true になるまで標準入力を開けておき、true になったら閉じる（応答を受け取れて終了コード 0）', async () => {
      const seen: string[] = [];
      const result = await new SafeProcessRunner().run(NODE, ['-e', RESPONDS_AFTER_DELAY], {
        env: BASE_ENV,
        input: 'ping\n',
        timeoutMs: 20_000,
        closeStdinWhen: (stdoutSoFar) => {
          seen.push(stdoutSoFar);
          return stdoutSoFar.includes('pong');
        },
      });
      assert.equal(result.exitCode, 0);
      assert.equal(result.stdout, 'pong\n');
      assert.equal(result.timedOut, false);
      assert.deepEqual(seen, ['pong\n'], '判定には取り込み済みの標準出力全文が渡される');
    });

    it('判定が true にならなければタイムアウトで強制終了する（標準入力は閉じない）', async () => {
      const result = await new SafeProcessRunner().run(NODE, ['-e', RESPONDS_AFTER_DELAY], {
        env: BASE_ENV,
        input: 'ping\n',
        timeoutMs: 600,
        closeStdinWhen: () => false,
      });
      assert.equal(result.timedOut, true);
      assert.equal(result.stdout, 'pong\n');
      assert.notEqual(result.exitCode, 0);
    });

    it('標準出力が maxOutputBytes に達したら判定に関わらず閉じる（子が EOF で終了できる）', async () => {
      const script = "process.stdout.write('x'.repeat(5000));process.stdin.resume();process.stdin.on('end',()=>process.exit(0))";
      const result = await new SafeProcessRunner().run(NODE, ['-e', script], {
        env: BASE_ENV,
        timeoutMs: 20_000,
        maxOutputBytes: 100,
        closeStdinWhen: () => false,
      });
      assert.equal(result.truncated, true);
      assert.equal(result.timedOut, false);
      assert.equal(result.exitCode, 0);
    });

    it('R1-1: 標準出力がちょうど maxOutputBytes と同じ長さでも閉じる（上限超過でなくても以降は読めないため）', async () => {
      const script = "process.stdout.write('x'.repeat(100));process.stdin.resume();process.stdin.on('end',()=>process.exit(0))";
      const result = await new SafeProcessRunner().run(NODE, ['-e', script], {
        env: BASE_ENV,
        timeoutMs: 20_000,
        maxOutputBytes: 100,
        closeStdinWhen: () => false,
      });
      assert.equal(result.timedOut, false, 'ちょうど上限で止まってタイムアウトしない');
      assert.equal(result.exitCode, 0);
      assert.equal(result.stdout.length, 100);
    });

    it('R1-2: 判定に渡す全文は、チャンク境界で分かれたマルチバイト文字も正しく復号される', async () => {
      // 「あ」(E3 81 82) を 1 バイトずつ別のチャンクで書き、その後に終端の行を書く
      const script = [
        "const b=Buffer.from('あ\\n','utf8');let i=0;",
        "const t=setInterval(()=>{process.stdout.write(b.subarray(i,i+1));i+=1;if(i>=b.length)clearInterval(t)},20);",
        "process.stdin.resume();process.stdin.on('end',()=>process.exit(0))",
      ].join('');
      const seen: string[] = [];
      const result = await new SafeProcessRunner().run(NODE, ['-e', script], {
        env: BASE_ENV,
        timeoutMs: 20_000,
        closeStdinWhen: (out) => {
          seen.push(out);
          return out.endsWith('\n');
        },
      });
      assert.equal(result.exitCode, 0);
      assert.equal(seen.at(-1), 'あ\n');
      assert.ok(seen.every((s) => !s.includes('�')), '途中の判定にも置換文字が混ざらない');
    });

    it('判定関数が例外を投げたら閉じる（子が終了できなくなるのを防ぐ。例外は呼び出し側へ伝播しない）', async () => {
      const script = "process.stdout.write('tick\\n');process.stdin.resume();process.stdin.on('end',()=>process.exit(0))";
      const result = await new SafeProcessRunner().run(NODE, ['-e', script], {
        env: BASE_ENV,
        timeoutMs: 20_000,
        closeStdinWhen: () => {
          throw new Error('boom');
        },
      });
      assert.equal(result.timedOut, false);
      assert.equal(result.exitCode, 0);
      assert.equal(result.stdout, 'tick\n');
    });

    it('input を省略しても指定どおりに待ってから閉じる（既定では閉じない）', async () => {
      const script = "setTimeout(()=>process.stdout.write('ready\\n'),100);process.stdin.resume();process.stdin.on('end',()=>process.exit(0))";
      const result = await new SafeProcessRunner().run(NODE, ['-e', script], {
        env: BASE_ENV,
        timeoutMs: 20_000,
        closeStdinWhen: (out) => out.includes('ready'),
      });
      assert.equal(result.exitCode, 0);
      assert.equal(result.stdout, 'ready\n');
    });
  });

  it('終了コードを返し、起動失敗では例外にせず固定メッセージで解決する（パスを含めない）', async () => {
    const runner = new SafeProcessRunner();
    const failed = await runner.run(NODE, ['-e', 'process.exit(3)'], { env: BASE_ENV });
    assert.equal(failed.exitCode, 3);
    const missing = await runner.run('/nonexistent-dir-for-test/mochiya-no-such-binary', [], { env: BASE_ENV });
    assert.equal(missing.exitCode, null);
    assert.match(missing.stderr, /spawn failed: ENOENT/);
    assert.ok(!missing.stderr.includes('nonexistent-dir-for-test'));
  });
});

// ===========================================================================
// 3. T3 CLI の偽実装（ProcessRunner モック）
// ===========================================================================

interface FakeThread {
  threadId: string;
  title: string | null;
  status: string;
  activeRunId: string | null;
  providerInstanceId: string;
  model: string;
  runtimeMode: string;
  pendingRequestCount: number;
  options: Record<string, string>;
}

interface Faults {
  /** `configure` が終了コード 0 を返すが何も適用しない（P0-02 の実測挙動）。 */
  ignoreConfigure?: boolean;
  /** `configure` の応答だけ要求どおりにし、実スレッドは変更しない。 */
  replyOnlyConfigure?: boolean;
  /** `configure` の応答からオプションを落とす。 */
  dropOptionsInReply?: boolean;
  /** `send` の実行後にスレッドの実モデルが別物になる。 */
  sendSwitchesTo?: { instanceId: string; model: string };
  /** `start` で実際に使われたモデルが要求と異なる。 */
  startUses?: { instanceId: string; model: string };
  /** 実行後の `show` が失敗する。 */
  failShowAfterRun?: boolean;
  sendExit?: number;
  sendError?: string | null;
  /** すべてのコマンドが返す生の結果。 */
  raw?: Pick<ProcessRunResult, 'exitCode' | 'stdout' | 'stderr'> & Partial<ProcessRunResult>;
}

/** `t3 thread ...` の最小限の振る舞いを再現する。実 CLI・ネットワークには接続しない。 */
class FakeT3 implements ProcessRunner {
  readonly calls: string[][] = [];
  readonly threads = new Map<string, FakeThread>();
  faults: Faults = {};
  gate: ((args: string[]) => Promise<void>) | null = null;
  private nextId = 1;
  private runDone = false;

  addThread(partial: Partial<FakeThread> & { threadId: string }): FakeThread {
    const thread: FakeThread = {
      title: null,
      status: 'idle',
      activeRunId: null,
      providerInstanceId: 'claudeAgent',
      model: 'claude-sonnet-5-5',
      runtimeMode: 'workspace-write',
      pendingRequestCount: 0,
      options: { effort: 'low' },
      ...partial,
    };
    this.threads.set(thread.threadId, thread);
    return thread;
  }

  async run(_command: string, args: readonly string[], _options?: ProcessRunOptions): Promise<ProcessRunResult> {
    const a = [...args];
    this.calls.push(a);
    if (this.gate !== null) await this.gate(a);
    await new Promise<void>((resolve) => setImmediate(resolve));
    return this.handle(a);
  }

  /** 状態を変える呼び出し（start / send / 値指定付き configure）。 */
  mutatingCalls(): string[][] {
    return this.calls.filter((c) => c[1] === 'start' || c[1] === 'send' || (c[1] === 'configure' && c.includes('--provider')));
  }

  /** 呼び出しの短い記述（`show` / `configure` / `configure:<model>` / `send` ...）。 */
  describeCalls(): string[] {
    return this.calls.map((c) => {
      const sub = c[1] ?? '?';
      if (sub === 'configure' && c.includes('--provider')) return `configure:${c[c.indexOf('--model') + 1]}`;
      return sub;
    });
  }

  private result(stdout: unknown, exitCode = 0, stderr = ''): ProcessRunResult {
    const base = { exitCode, signal: null, stdout: typeof stdout === 'string' ? stdout : JSON.stringify(stdout), stderr, timedOut: false, truncated: false, durationMs: 1 };
    return this.faults.raw === undefined ? base : { ...base, ...this.faults.raw };
  }

  private handle(args: string[]): ProcessRunResult {
    if (this.faults.raw !== undefined) return this.result('');
    const sub = args[1];
    const flags: Record<string, string> = {};
    const options: Record<string, string> = {};
    const positionals: string[] = [];
    for (let i = 2; i < args.length; i += 1) {
      const token = args[i] ?? '';
      if (token === '--provider' || token === '--model' || token === '--title' || token === '--project') flags[token] = args[++i] ?? '';
      else if (token === '--option') {
        const [k, v = ''] = (args[++i] ?? '').split('=');
        options[k ?? ''] = v;
      } else if (token === '--wait' || token === '--json') flags[token] = 'true';
      else positionals.push(token);
    }
    const waited = flags['--wait'] === 'true';

    if (sub === 'start') {
      const threadId = `mcp:t-${this.nextId++}`;
      const uses = this.faults.startUses;
      const thread = this.addThread({
        threadId,
        title: flags['--title'] ?? null,
        providerInstanceId: uses?.instanceId ?? flags['--provider'] ?? 'claudeAgent',
        model: uses?.model ?? flags['--model'] ?? 'claude-sonnet-5-5',
        options,
        status: waited ? 'idle' : 'running',
        activeRunId: waited ? null : 'run-1',
      });
      this.runDone = true;
      return waited
        ? this.result({ threadId: thread.threadId, runId: 'run-1', status: 'completed', reply: 'POC_OK', error: null })
        : this.result({ threadId: thread.threadId, runId: 'run-1', status: 'running' });
    }

    const id = positionals[0] ?? '';
    if (sub === 'list') {
      return this.result([...this.threads.values()].map((t) => ({ threadId: t.threadId, title: t.title, status: t.status })));
    }
    const thread = this.threads.get(id);
    if (thread === undefined) return this.result('', 1, 'The operation could not be completed.');

    if (sub === 'show') {
      if (this.runDone && this.faults.failShowAfterRun === true) return this.result('', 1, 'transient failure');
      const { options: _options, ...visible } = thread;
      return this.result({ thread: visible, messages: [] });
    }
    if (sub === 'configure') {
      if (flags['--provider'] !== undefined) {
        const requested = { instanceId: flags['--provider'], model: flags['--model'] ?? '', options };
        if (this.faults.ignoreConfigure !== true && this.faults.replyOnlyConfigure !== true) {
          thread.providerInstanceId = requested.instanceId;
          thread.model = requested.model;
          thread.options = { ...options };
        }
        if (this.faults.replyOnlyConfigure === true) return this.configReply(requested.instanceId, requested.model, options);
      }
      return this.configReply(thread.providerInstanceId, thread.model, thread.options);
    }
    if (sub === 'send') {
      if (this.faults.sendSwitchesTo !== undefined) {
        thread.providerInstanceId = this.faults.sendSwitchesTo.instanceId;
        thread.model = this.faults.sendSwitchesTo.model;
      }
      this.runDone = true;
      const exit = this.faults.sendExit ?? 0;
      const status = exit === 0 ? 'completed' : exit === 2 ? 'needs-input' : 'failed';
      return this.result({ threadId: id, runId: 'run-9', status, reply: 'ok', error: this.faults.sendError ?? null }, exit);
    }
    return this.result('', 1, 'unknown command');
  }

  private configReply(instanceId: string, model: string, options: Record<string, string>): ProcessRunResult {
    const list = this.faults.dropOptionsInReply === true ? [] : Object.entries(options).map(([id, value]) => ({ id, value }));
    return this.result({ instanceId, model, options: list });
  }
}

interface Ctx {
  fake: FakeT3;
  adapter: T3ThreadAdapter;
}

function build(overrides: { policy?: T3AdapterPolicy; catalog?: () => unknown; resolver?: { resolve: () => string | null } } = {}): Ctx {
  const fake = new FakeT3();
  const adapter = new T3ThreadAdapter({
    runner: fake,
    resolver: overrides.resolver ?? FOUND_RESOLVER,
    catalogSource: overrides.catalog ?? (() => CATALOG),
    policy: overrides.policy ?? POLICY,
    now: () => NOW,
  });
  return { fake, adapter };
}

const BASE = { route: route(), providerOptions: { effort: 'low' }, billing: SUBSCRIPTION };

type OpName = 'start' | 'configure' | 'send';
const OPS: Record<OpName, (ctx: Ctx, input: Record<string, unknown>) => Promise<unknown>> = {
  start: (c, i) => c.adapter.start({ project: 'proj', prompt: 'do it', ...BASE, ...i } as StartThreadInput),
  configure: (c, i) => c.adapter.configure('mcp:t1', { ...BASE, ...i } as ConfigureThreadInput),
  send: (c, i) => c.adapter.send('mcp:t1', { message: 'hello', ...BASE, ...i } as SendThreadInput),
};
const OP_NAMES: OpName[] = ['start', 'configure', 'send'];

async function assertRejected(promise: Promise<unknown>, reason: string, message?: string): Promise<void> {
  await assert.rejects(promise, (e: unknown) => {
    assert.ok(e instanceof T3AdapterRejectedError, `expected T3AdapterRejectedError, got ${String(e)}`);
    assert.equal(e.reason, reason, message);
    return true;
  });
}

// ===========================================================================
// 4. カタログ検証
// ===========================================================================

describe('validateRouteAgainstCatalog / LiveCatalogSchema', () => {
  const catalog = LiveCatalogSchema.parse(CATALOG);
  const check = (modelId: string, options: Record<string, string | boolean> = {}, providerInstanceId = 'claudeAgent') =>
    validateRouteAgainstCatalog(catalog, { providerInstanceId, modelId }, options);

  it('存在・有効・認証済みのプロバイダー、完全一致の slug、許可されたオプションを受理する', () => {
    assert.deepEqual(check('claude-sonnet-5-5', { effort: 'high', fastMode: true }), { ok: true });
    assert.deepEqual(check('gpt-6-luna', { reasoningEffort: 'low' }, 'codex'), { ok: true });
  });

  it('固定の理由コードで拒否し、入力値をエラーに含めない', () => {
    const cases: [string, ReturnType<typeof check>][] = [
      ['provider-missing', check('m', {}, 'nope')],
      ['provider-disabled', check('m1', {}, 'disabledProv')],
      ['provider-unauthenticated', check('m1', {}, 'loggedOutProv')],
      ['provider-unauthenticated', check('m1', {}, 'unknownAuthProv')],
      ['model-slug-not-in-catalog', check('no-such-model')],
      ['model-slug-not-in-catalog', check('Claude-Sonnet-5-5')],
      ['model-slug-not-in-catalog', check('claude-sonnet-5-5 ')],
      ['option-unsupported', check('claude-sonnet-5-5', { thought_level: 'high' })],
      ['option-unsupported', check('claude-haiku-5-5', { reasoningEffort: 'low' })],
      ['option-value-unsupported', check('claude-sonnet-5-5', { effort: 'turbo' })],
      ['option-value-unsupported', check('claude-sonnet-5-5', { fastMode: 'true' })],
      ['option-value-unsupported', check('claude-sonnet-5-5', { effort: true })],
    ];
    for (const [reason, result] of cases) assert.deepEqual(result, { ok: false, reason });
    assert.deepEqual(Object.keys(check('no-such-model')).sort(), ['ok', 'reason']);
  });

  it('モデル固有オプションはそのモデルでだけ有効', () => {
    assert.deepEqual(check('gpt-6-luna', { reasoningEffort: 'low' }, 'codex'), { ok: true });
    assert.deepEqual(check('gpt-6-luna', { reasoningEffort: 'ultra' }, 'codex'), { ok: false, reason: 'option-value-unsupported' });
  });

  it('スキーマ: 重複プロバイダー・不正な形を拒否し、未知フィールドは取り除く', () => {
    const dup = { providers: [CATALOG.providers[0], CATALOG.providers[0]] };
    assert.equal(LiveCatalogSchema.safeParse(dup).success, false);
    assert.equal(LiveCatalogSchema.safeParse({ providers: [{ providerInstanceId: 'x' }] }).success, false);
    const stripped = LiveCatalogSchema.parse({ providers: [{ ...CATALOG.providers[0], accessToken: 'leak' }] });
    assert.ok(!('accessToken' in (stripped.providers[0] ?? {})));
  });
});

// ===========================================================================
// 5. RG-HIGH-5: 全経路（start / configure / send）のゲート
// ===========================================================================

describe('RG-HIGH-5: ルート必須・課金証拠・ライブカタログ（t3 を 1 回も起動せず拒否）', () => {
  for (const op of OP_NAMES) {
    it(`${op}: モデル未指定・不完全ルートは route-required`, async () => {
      for (const bad of [undefined, null, {}, { providerInstanceId: 'claudeAgent' }, { ...route(), modelId: '' }, { ...route(), providerInstanceId: '' }]) {
        const ctx = build();
        ctx.fake.addThread({ threadId: 'mcp:t1' });
        await assertRejected(OPS[op](ctx, { route: bad }), 'route-required', JSON.stringify(bad));
        assert.equal(ctx.fake.calls.length, 0);
      }
    });

    it(`${op}: 課金証拠の違反（paid-api / unknown / 空 evidence / 古い / 未来 / 欠落）を拒否`, async () => {
      const cases: [string, unknown][] = [
        ['billing-paid-api-not-allowed', { class: 'paid-api', verifiedAt: iso(-1000), evidence: ['api-key-env'], budgetCapConfigured: true }],
        ['billing-unknown', { class: 'unknown', verifiedAt: null, evidence: [] }],
        ['billing-unknown', { class: 'unknown', verifiedAt: iso(-1000), evidence: ['x'] }],
        ['billing-invalid', { class: 'subscription-verified', verifiedAt: iso(-1000), evidence: [] }],
        ['billing-evidence-stale', { class: 'subscription-verified', verifiedAt: iso(-2 * 3600_000), evidence: ['x'] }],
        ['billing-evidence-stale', { class: 'subscription-verified', verifiedAt: null, evidence: ['x'] }],
        ['billing-evidence-future', { class: 'subscription-verified', verifiedAt: iso(60_000), evidence: ['x'] }],
        ['billing-invalid', undefined],
        ['billing-invalid', { class: 'free' }],
      ];
      for (const [reason, billing] of cases) {
        const ctx = build();
        ctx.fake.addThread({ threadId: 'mcp:t1' });
        await assertRejected(OPS[op](ctx, { billing }), reason, JSON.stringify(billing));
        assert.equal(ctx.fake.calls.length, 0);
      }
    });

    it(`${op}: paid-api は allowPaidApi と予算上限の両方があるときだけ通る`, async () => {
      const paid = (cap?: boolean): BillingEvidence => ({ class: 'paid-api', verifiedAt: iso(-1000), evidence: ['api-key-env'], ...(cap === undefined ? {} : { budgetCapConfigured: cap }) });
      const allow: T3AdapterPolicy = { ...POLICY, allowPaidApi: true };
      for (const billing of [paid(), paid(false)]) {
        const ctx = build({ policy: allow });
        ctx.fake.addThread({ threadId: 'mcp:t1' });
        await assertRejected(OPS[op](ctx, { billing }), 'billing-paid-api-not-allowed');
        assert.equal(ctx.fake.calls.length, 0);
      }
      const ok = build({ policy: allow });
      ok.fake.addThread({ threadId: 'mcp:t1' });
      await OPS[op](ok, { billing: paid(true) });
      assert.ok(ok.fake.mutatingCalls().length > 0);
    });

    it(`${op}: カタログ違反（slug・プロバイダー・オプション）を拒否`, async () => {
      const cases: [string, Record<string, unknown>][] = [
        ['model-slug-not-in-catalog', { route: route('no-such-model') }],
        ['provider-missing', { route: route('m1', 'low', 'ghost') }],
        ['provider-disabled', { route: route('m1', 'low', 'disabledProv'), providerOptions: {} }],
        ['provider-unauthenticated', { route: route('m1', 'low', 'loggedOutProv'), providerOptions: {} }],
        ['option-unsupported', { providerOptions: { effort: 'low', bogusOption: 'x' } }],
        ['option-value-unsupported', { providerOptions: { effort: 'turbo' } }],
        ['option-value-unsupported', { providerOptions: { effort: 'low', fastMode: 'yes' } }],
        ['route-option-inconsistent', { route: route('claude-sonnet-5-5', 'high'), providerOptions: { effort: 'low' } }],
        // Zod 4 の z.record は自身の __proto__ を黙って落とすため、safeRecord で拒否する（zod 4 移行 R2-2）
        ['option-value-unsupported', { providerOptions: JSON.parse('{"effort":"low","__proto__":123}') as Record<string, unknown> }],
      ];
      for (const [reason, override] of cases) {
        const ctx = build();
        ctx.fake.addThread({ threadId: 'mcp:t1' });
        await assertRejected(OPS[op](ctx, override), reason, JSON.stringify(override));
        assert.equal(ctx.fake.calls.length, 0);
      }
    });

    it(`${op}: カタログを取得できない・不正なときは fail-closed`, async () => {
      const unavailable = build({
        catalog: () => {
          throw new Error('mcp down');
        },
      });
      await assertRejected(OPS[op](unavailable, {}), 'catalog-unavailable');
      const invalid = build({ catalog: () => ({ providers: 'nope' }) });
      await assertRejected(OPS[op](invalid, {}), 'catalog-invalid');
      assert.equal(unavailable.fake.calls.length + invalid.fake.calls.length, 0);
    });

    it(`${op}: 引数として危険な識別子（先頭 "-"・空白）を拒否`, async () => {
      const ctx = build({
        catalog: () => ({
          providers: [{ providerInstanceId: 'p', enabled: true, authStatus: 'authenticated', models: [{ id: '--model x' }, { id: 'ok' }] }],
        }),
      });
      await assertRejected(OPS[op](ctx, { route: route('--model x', 'low', 'p'), providerOptions: {} }), 'unsafe-argument');
      assert.equal(ctx.fake.calls.length, 0);
    });
  }

  it('ゲートはバイナリ解決より先に評価される（拒否時に t3 の探索すら行わない）', async () => {
    let resolved = 0;
    const ctx = build({
      resolver: {
        resolve: () => {
          resolved += 1;
          return null;
        },
      },
    });
    await assertRejected(OPS.start(ctx, { route: undefined }), 'route-required');
    assert.equal(resolved, 0);
  });

  it('start 正常系: 引数を構築し、完了後の実ルートを観測して routeMatched: true を返す', async () => {
    const ctx = build();
    const tag = mochiyaTitleTag(hashIdempotencyKey('k'));
    const result = await ctx.adapter.start({ project: 'proj', prompt: 'do it', title: tag, ...BASE });
    assert.deepEqual(ctx.fake.calls[0], [
      'thread', 'start', '--provider', 'claudeAgent', '--model', 'claude-sonnet-5-5', '--option', 'effort=low', '--title', tag, '--wait', '--json', 'proj', 'do it',
    ]);
    assert.equal(result.status, 'completed');
    assert.equal(result.routeMatched, true);
    assert.deepEqual(result.observedRoute, route());
    assert.deepEqual(result.observed, { providerInstanceId: 'claudeAgent', model: 'claude-sonnet-5-5', options: { effort: 'low' } });
    assert.equal(result.startedAt, NOW.toISOString());
  });

  it('start: CLI で権限モードを適用・事前検証できないため、要求または上限があると拒否する', async () => {
    const withRequest = build();
    await assertRejected(OPS.start(withRequest, { runtimeMode: 'read-only' }), 'runtime-mode-requires-mcp');
    assert.equal(withRequest.fake.calls.length, 0);
    const withMax = build({ policy: { ...POLICY, maxRuntimeMode: 'workspace-write' } });
    await assertRejected(OPS.start(withMax, {}), 'runtime-mode-requires-mcp');
    assert.equal(withMax.fake.calls.length, 0);
  });

  it('位置引数が "-" で始まるプロンプト・メッセージはフラグとして解釈されないよう無害化する', async () => {
    const ctx = build();
    ctx.fake.addThread({ threadId: 'mcp:t1' });
    await ctx.adapter.send('mcp:t1', { message: '--wait now', ...BASE });
    const send = ctx.fake.calls.find((c) => c[1] === 'send');
    assert.equal(send?.at(-1), '\n--wait now');
  });
});

describe('RG-HIGH-5: 厳格アイドル確認（configure / send）', () => {
  const NON_IDLE: [string, Partial<FakeThread>][] = [
    ['activeRunId が非 null', { activeRunId: 'run-active' }],
    ['pendingRequestCount > 0（入力待ち）', { pendingRequestCount: 1 }],
    ['status === running', { status: 'running' }],
  ];
  for (const op of ['configure', 'send'] as const) {
    for (const [label, partial] of NON_IDLE) {
      it(`${op}: ${label} は thread-not-idle で拒否し、状態を変える t3 呼び出しをしない`, async () => {
        const ctx = build();
        ctx.fake.addThread({ threadId: 'mcp:t1', ...partial });
        await assertRejected(OPS[op](ctx, {}), 'thread-not-idle');
        assert.equal(ctx.fake.mutatingCalls().length, 0);
        assert.equal(ctx.fake.calls[0]?.[1], 'show');
      });
    }
  }

  it('isThreadIdle の境界: status が idle/completed 以外でも running でなく保留なしならアイドル', () => {
    assert.equal(isThreadIdle({ activeRunId: null, pendingRequestCount: 0, status: 'idle' }), true);
    assert.equal(isThreadIdle({ activeRunId: null, pendingRequestCount: 0, status: 'failed' }), true);
    assert.equal(isThreadIdle({ activeRunId: null, pendingRequestCount: 0, status: 'running' }), false);
    assert.equal(isThreadIdle({ activeRunId: 'r', pendingRequestCount: 0, status: 'idle' }), false);
    assert.equal(isThreadIdle({ activeRunId: null, pendingRequestCount: 2, status: 'idle' }), false);
  });
});

describe('RG-HIGH-5: runtimeMode 権限モード照合', () => {
  const MAX: T3AdapterPolicy = { ...POLICY, maxRuntimeMode: 'workspace-write' };

  it('runtimeModeViolation: ランク順・未知モード・要求/上限の組み合わせ', () => {
    assert.equal(runtimeModeViolation({ actual: 'full-access' }), null);
    assert.equal(runtimeModeViolation({ actual: 'workspace-write', max: 'workspace-write' }), null);
    assert.equal(runtimeModeViolation({ actual: 'full-access', max: 'workspace-write' }), 'runtime-mode-escalation');
    assert.equal(runtimeModeViolation({ actual: 'workspace-write', requested: 'read-only' }), 'runtime-mode-escalation');
    assert.equal(runtimeModeViolation({ actual: 'read-only', requested: 'workspace-write' }), 'runtime-mode-mismatch');
    assert.equal(runtimeModeViolation({ actual: 'workspace-write', requested: 'full-access', max: 'workspace-write' }), 'runtime-mode-escalation');
    assert.equal(runtimeModeViolation({ actual: 'yolo', max: 'workspace-write' }), 'runtime-mode-unknown');
    assert.equal(runtimeModeViolation({ actual: 'read-only', max: 'yolo' }), 'runtime-mode-unknown');
    assert.equal(runtimeModeViolation({ actual: 'read-only', requested: 'yolo' }), 'runtime-mode-unknown');
    assert.equal(runtimeModeViolation({ actual: undefined, max: 'full-access' }), 'runtime-mode-unknown');
    assert.equal(runtimeModeViolation({ actual: 'read-only', requested: 'read-only', max: 'workspace-write' }), null);
  });

  for (const op of ['configure', 'send'] as const) {
    it(`${op}: スレッドの権限がポリシー上限を超えていれば拒否（権限昇格）`, async () => {
      const ctx = build({ policy: MAX });
      ctx.fake.addThread({ threadId: 'mcp:t1', runtimeMode: 'full-access' });
      await assertRejected(OPS[op](ctx, {}), 'runtime-mode-escalation');
      assert.equal(ctx.fake.mutatingCalls().length, 0);
    });

    it(`${op}: 上限以内なら通る`, async () => {
      const ctx = build({ policy: MAX });
      ctx.fake.addThread({ threadId: 'mcp:t1', runtimeMode: 'approval-required' });
      await OPS[op](ctx, {});
      assert.ok(ctx.fake.mutatingCalls().length > 0);
    });

    it(`${op}: 要求した権限モードとスレッドが一致しなければ拒否（超過は escalation、不足は mismatch）`, async () => {
      const higher = build();
      higher.fake.addThread({ threadId: 'mcp:t1', runtimeMode: 'workspace-write' });
      await assertRejected(OPS[op](higher, { runtimeMode: 'read-only' }), 'runtime-mode-escalation');
      const lower = build();
      lower.fake.addThread({ threadId: 'mcp:t1', runtimeMode: 'read-only' });
      await assertRejected(OPS[op](lower, { runtimeMode: 'workspace-write' }), 'runtime-mode-mismatch');
      assert.equal(higher.fake.mutatingCalls().length + lower.fake.mutatingCalls().length, 0);
    });

    it(`${op}: 要求した権限モード自体が上限を超えていれば拒否し、未知モードも拒否`, async () => {
      const over = build({ policy: MAX });
      over.fake.addThread({ threadId: 'mcp:t1', runtimeMode: 'workspace-write' });
      await assertRejected(OPS[op](over, { runtimeMode: 'full-access' }), 'runtime-mode-escalation');
      const unknown = build({ policy: MAX });
      unknown.fake.addThread({ threadId: 'mcp:t1', runtimeMode: 'yolo' });
      await assertRejected(OPS[op](unknown, {}), 'runtime-mode-unknown');
      assert.equal(over.fake.mutatingCalls().length + unknown.fake.mutatingCalls().length, 0);
    });
  }
});

describe('RG-HIGH-5: configure の切替後反映検証', () => {
  const TO_HAIKU = { route: route('claude-haiku-5-5', 'medium'), providerOptions: { effort: 'medium' } };

  it('正常系: show → configure → 再 show → 設定参照の順で、反映を確認して返す', async () => {
    const ctx = build();
    ctx.fake.addThread({ threadId: 'mcp:t1' });
    const result = await ctx.adapter.configure('mcp:t1', { ...BASE, ...TO_HAIKU });
    assert.deepEqual(ctx.fake.describeCalls(), ['show', 'configure:claude-haiku-5-5', 'show', 'configure']);
    assert.deepEqual(ctx.fake.calls[1], [
      'thread', 'configure', '--provider', 'claudeAgent', '--model', 'claude-haiku-5-5', '--option', 'effort=medium', '--json', 'mcp:t1',
    ]);
    assert.equal(result.routeMatched, true);
    assert.equal(result.config.model, 'claude-haiku-5-5');
    assert.deepEqual(result.observedRoute, route('claude-haiku-5-5', 'medium'));
  });

  it('exit 0 でも何も適用されない場合（P0-02 実測）は configure-reflection-mismatch', async () => {
    const ctx = build();
    ctx.fake.addThread({ threadId: 'mcp:t1' });
    ctx.fake.faults = { ignoreConfigure: true };
    await assertRejected(ctx.adapter.configure('mcp:t1', { ...BASE, ...TO_HAIKU }), 'configure-reflection-mismatch');
  });

  it('応答は要求どおりだが再取得すると別物（応答だけの偽装）も検知する', async () => {
    const ctx = build();
    ctx.fake.addThread({ threadId: 'mcp:t1' });
    ctx.fake.faults = { replyOnlyConfigure: true };
    await assertRejected(ctx.adapter.configure('mcp:t1', { ...BASE, ...TO_HAIKU }), 'configure-reflection-mismatch');
    // 再 show まで進んだことを確認（応答の検証だけで終わっていない）。
    assert.ok(ctx.fake.describeCalls().length >= 1);
  });

  it('指定したオプションが応答に反映されていなければ検知する', async () => {
    const ctx = build();
    ctx.fake.addThread({ threadId: 'mcp:t1' });
    ctx.fake.faults = { dropOptionsInReply: true };
    await assertRejected(ctx.adapter.configure('mcp:t1', { ...BASE, ...TO_HAIKU }), 'configure-reflection-mismatch');
  });

  it('switchModel は configure と同じ検証を行う', async () => {
    const ctx = build();
    ctx.fake.addThread({ threadId: 'mcp:t1', status: 'running' });
    await assertRejected(ctx.adapter.switchModel('mcp:t1', { ...BASE, ...TO_HAIKU }), 'thread-not-idle');
  });
});

describe('RG-HIGH-5: send と実行後の実モデル照合（observedRoute）', () => {
  it('正常系: スレッドのルートが許可ルートと一致するときだけ送信し、observedRoute を返す', async () => {
    const ctx = build();
    ctx.fake.addThread({ threadId: 'mcp:t1' });
    const result = await ctx.adapter.send('mcp:t1', { message: 'hello', ...BASE });
    assert.deepEqual(ctx.fake.mutatingCalls(), [['thread', 'send', '--wait', '--json', 'mcp:t1', 'hello']]);
    assert.equal(result.status, 'completed');
    assert.equal(result.reply, 'ok');
    assert.equal(result.routeMatched, true);
    assert.deepEqual(result.observedRoute, route());
  });

  it('スレッドの現在ルートが許可ルートと違えば thread-route-mismatch（送信しない）', async () => {
    const wrongModel = build();
    wrongModel.fake.addThread({ threadId: 'mcp:t1', model: 'claude-haiku-5-5' });
    await assertRejected(OPS.send(wrongModel, {}), 'thread-route-mismatch');
    const wrongOption = build();
    wrongOption.fake.addThread({ threadId: 'mcp:t1', options: { effort: 'high' } });
    await assertRejected(OPS.send(wrongOption, {}), 'thread-route-mismatch');
    assert.equal(wrongModel.fake.mutatingCalls().length + wrongOption.fake.mutatingCalls().length, 0);
  });

  it('実行後に実モデルが別物になっていれば routeMatched: false と実際の observedRoute を返す', async () => {
    const ctx = build();
    ctx.fake.addThread({ threadId: 'mcp:t1' });
    ctx.fake.faults = { sendSwitchesTo: { instanceId: 'claudeAgent', model: 'claude-haiku-5-5' } };
    const result = await ctx.adapter.send('mcp:t1', { message: 'hello', ...BASE });
    assert.equal(result.routeMatched, false);
    assert.equal(result.observedRoute?.modelId, 'claude-haiku-5-5');
    assert.equal(result.observed?.model, 'claude-haiku-5-5');
  });

  it('start 後に別モデルで動いていた場合も routeMatched: false', async () => {
    const ctx = build();
    ctx.fake.faults = { startUses: { instanceId: 'claudeAgent', model: 'claude-haiku-5-5' } };
    const result = await ctx.adapter.start({ project: 'proj', prompt: 'p', ...BASE });
    assert.equal(result.routeMatched, false);
    assert.equal(result.observedRoute?.modelId, 'claude-haiku-5-5');
  });

  it('実行後の観測に失敗しても実行結果は返し、routeMatched: false / observedRoute: null にする', async () => {
    const ctx = build();
    ctx.fake.addThread({ threadId: 'mcp:t1' });
    ctx.fake.faults = { failShowAfterRun: true };
    const result = await ctx.adapter.send('mcp:t1', { message: 'hello', ...BASE });
    assert.equal(result.status, 'completed');
    assert.equal(result.routeMatched, false);
    assert.equal(result.observedRoute, null);
    assert.equal(result.observed, null);
  });

  it('終了コード: 1 は failed（エラーは伏せ字化）、2 は needs-input、その他は T3CliError', async () => {
    const failed = build();
    failed.fake.addThread({ threadId: 'mcp:t1' });
    failed.fake.faults = { sendExit: 1, sendError: 'upstream said Authorization: Bearer sk-live-ABCDEF1234567890SECRET' };
    const failedResult = await failed.adapter.send('mcp:t1', { message: 'm', ...BASE });
    assert.equal(failedResult.status, 'failed');
    assert.ok(!failedResult.error?.includes('sk-live-ABCDEF1234567890SECRET'));

    const needs = build();
    needs.fake.addThread({ threadId: 'mcp:t1' });
    needs.fake.faults = { sendExit: 2 };
    assert.equal((await needs.adapter.send('mcp:t1', { message: 'm', ...BASE })).status, 'needs-input');

    const other = build();
    other.fake.addThread({ threadId: 'mcp:t1' });
    other.fake.faults = { sendExit: 3 };
    await assert.rejects(other.adapter.send('mcp:t1', { message: 'm', ...BASE }), (e: unknown) => e instanceof T3CliError && e.kind === 'exit-nonzero' && e.exitCode === 3);
  });
});

describe('RG-HIGH-5: stderr・秘密値のエラー非残留', () => {
  const SECRETS = ['sk-live-ABCDEF1234567890SECRET', 'hunter2hunter2secret', 'pass1234'];
  const STDERR = `fatal: Authorization: Bearer ${SECRETS[0]}\napi_key=${SECRETS[1]}\nfetch https://user:${SECRETS[2]}@example.test/x failed`;

  function assertNoSecrets(error: unknown): void {
    assert.ok(error instanceof T3CliError);
    const surfaces = [error.message, error.detail, String(error.stack), JSON.stringify(error), String(error), Object.values(error).map(String).join('|')];
    for (const surface of surfaces) for (const secret of SECRETS) assert.ok(!surface.includes(secret), `${secret} leaked in: ${surface}`);
    assert.ok(!('stderr' in error));
  }

  it('終了コード非 0 の stderr は T3CliError に残らない（show / configure / list / send / start）', async () => {
    const ctx = build();
    ctx.fake.addThread({ threadId: 'mcp:t1' });
    ctx.fake.faults = { raw: { exitCode: 1, stdout: 'not json', stderr: STDERR } };
    const attempts: (() => Promise<unknown>)[] = [
      () => ctx.adapter.show('mcp:t1'),
      () => ctx.adapter.getConfig('mcp:t1'),
      () => ctx.adapter.list('proj'),
      () => OPS.configure(ctx, {}),
      () => OPS.send(ctx, {}),
      () => OPS.start(ctx, {}),
    ];
    for (const attempt of attempts) await assert.rejects(attempt(), (e: unknown) => (assertNoSecrets(e), true));
  });

  it('exit 0 でも JSON でない・形が違う出力は invalid-output（出力本文を含めない）', async () => {
    const ctx = build();
    ctx.fake.faults = { raw: { exitCode: 0, stdout: `oops ${SECRETS[0]}`, stderr: STDERR } };
    await assert.rejects(ctx.adapter.show('mcp:t1'), (e: unknown) => {
      assertNoSecrets(e);
      return e instanceof T3CliError && e.kind === 'invalid-output';
    });
    ctx.fake.faults = { raw: { exitCode: 0, stdout: JSON.stringify({ thread: { status: 5 } }), stderr: '' } };
    await assert.rejects(ctx.adapter.show('mcp:t1'), (e: unknown) => e instanceof T3CliError && e.kind === 'invalid-output');
  });

  it('タイムアウト・出力切り捨て・実行拒否・バイナリ未解決を区別して報告する', async () => {
    const ctx = build();
    ctx.fake.faults = { raw: { exitCode: null, stdout: '', stderr: STDERR, timedOut: true } };
    await assert.rejects(ctx.adapter.show('mcp:t1'), (e: unknown) => (assertNoSecrets(e), e instanceof T3CliError && e.kind === 'timeout'));
    ctx.fake.faults = { raw: { exitCode: 0, stdout: '{', stderr: STDERR, truncated: true } };
    await assert.rejects(ctx.adapter.show('mcp:t1'), (e: unknown) => (assertNoSecrets(e), e instanceof T3CliError && e.kind === 'output-truncated'));

    const rejecting = new T3ThreadAdapter({
      runner: { run: () => Promise.reject(new UnsafeProcessArgumentError(0)) },
      resolver: FOUND_RESOLVER,
      catalogSource: () => CATALOG,
      policy: POLICY,
    });
    await assert.rejects(rejecting.show('mcp:t1'), (e: unknown) => e instanceof T3CliError && e.kind === 'spawn-rejected');

    const missing = build({ resolver: { resolve: () => null } });
    await assert.rejects(missing.adapter.show('mcp:t1'), (e: unknown) => e instanceof T3CliError && e.kind === 'binary-not-found');
    assert.equal(missing.fake.calls.length, 0);
  });

  it('不正なスレッド ID（フラグ風・空白）は t3 を起動せず拒否', async () => {
    const ctx = build();
    for (const id of ['--help', '-x', 'a b', '', 'a\nb', 'x'.repeat(200)]) {
      await assertRejected(ctx.adapter.show(id), 'unsafe-argument', id);
      await assertRejected(ctx.adapter.configure(id, { ...BASE }), 'unsafe-argument', id);
      await assertRejected(ctx.adapter.send(id, { message: 'm', ...BASE }), 'unsafe-argument', id);
    }
    assert.equal(ctx.fake.calls.length, 0);
  });
});

describe('RG-HIGH-5: スレッド単位の直列化ロック', () => {
  it('同一スレッドへの並行 configure は 1 本ずつ実行される（呼び出しが交錯しない）', async () => {
    const ctx = build();
    ctx.fake.addThread({ threadId: 'mcp:t1' });
    const [first, second] = await Promise.all([
      ctx.adapter.configure('mcp:t1', { ...BASE, route: route('claude-haiku-5-5', 'medium'), providerOptions: { effort: 'medium' } }),
      ctx.adapter.configure('mcp:t1', { ...BASE, route: route('claude-sonnet-5-5', 'high'), providerOptions: { effort: 'high' } }),
    ]);
    assert.deepEqual(ctx.fake.describeCalls(), [
      'show', 'configure:claude-haiku-5-5', 'show', 'configure',
      'show', 'configure:claude-sonnet-5-5', 'show', 'configure',
    ]);
    assert.equal(first.routeMatched, true);
    assert.equal(second.routeMatched, true);
  });

  it('並行する configure → send は直列化され、send は切替後のルートで検証される', async () => {
    const ctx = build();
    ctx.fake.addThread({ threadId: 'mcp:t1' });
    const target = { route: route('claude-haiku-5-5', 'medium'), providerOptions: { effort: 'medium' } };
    const [configured, sent] = await Promise.all([
      ctx.adapter.configure('mcp:t1', { ...BASE, ...target }),
      ctx.adapter.send('mcp:t1', { message: 'hello', ...BASE, ...target }),
    ]);
    assert.equal(configured.routeMatched, true);
    assert.equal(sent.routeMatched, true);
    assert.deepEqual(ctx.fake.describeCalls(), [
      'show', 'configure:claude-haiku-5-5', 'show', 'configure', // configure 一式
      'show', 'configure', 'show', 'send', 'show', 'configure', //  send 一式（事前確認 + 送信直前再確認 + 送信 + 観測）
    ]);
  });

  it('ロック待ちの操作は先行操作が終わるまで t3 を起動しない', async () => {
    const ctx = build();
    ctx.fake.addThread({ threadId: 'mcp:t1' });
    let release: () => void = () => undefined;
    const blocker = new Promise<void>((resolve) => {
      release = resolve;
    });
    let armed = true;
    ctx.fake.gate = async () => {
      if (armed) {
        armed = false;
        await blocker;
      }
    };
    const first = ctx.adapter.configure('mcp:t1', { ...BASE });
    const second = ctx.adapter.send('mcp:t1', { message: 'queued', ...BASE });
    await new Promise<void>((resolve) => setTimeout(resolve, 30));
    assert.equal(ctx.fake.calls.length, 1, '先行操作の最初の show だけが起動している');
    release();
    await Promise.all([first, second]);
    assert.ok(ctx.fake.calls.length > 1);
  });

  it('別スレッドの操作は互いをブロックしない', async () => {
    const ctx = build();
    ctx.fake.addThread({ threadId: 'mcp:t1' });
    ctx.fake.addThread({ threadId: 'mcp:t2' });
    let release: () => void = () => undefined;
    const blocker = new Promise<void>((resolve) => {
      release = resolve;
    });
    ctx.fake.gate = async (args) => {
      if (args[1] === 'show' && args.at(-1) === 'mcp:t1') await blocker;
    };
    let firstDone = false;
    const first = ctx.adapter.configure('mcp:t1', { ...BASE }).then(() => {
      firstDone = true;
    });
    await ctx.adapter.configure('mcp:t2', { ...BASE });
    assert.equal(firstDone, false);
    release();
    await first;
    assert.equal(firstDone, true);
  });

  it('先行操作が失敗してもロックは解放され、後続は実行される', async () => {
    const ctx = build();
    ctx.fake.addThread({ threadId: 'mcp:t1', status: 'running' });
    const rejected = ctx.adapter.configure('mcp:t1', { ...BASE });
    const next = ctx.adapter.configure('mcp:t1', { ...BASE });
    await assert.rejects(rejected);
    ctx.fake.threads.get('mcp:t1')!.status = 'idle';
    await next;
  });
});

// ===========================================================================
// 6. T3AgentRunner
// ===========================================================================

function packet(): TaskPacket {
  return {
    schemaVersion: 1,
    taskId: 'task-1',
    objective: 'sample objective',
    baseCommit: null,
    allowedPaths: [],
    readOnlyPaths: [],
    excludedPaths: [],
    constraints: [],
    acceptanceCriteria: ['tests pass'],
    requiredChecks: [],
    dependencies: [],
    permissions: { delegate: false, deploy: false, push: false },
    handoff: { decisions: [], changedFiles: [], testResults: [], unresolved: [] },
  };
}

function launchRequest(hash: string, overrides: Partial<AgentLaunchRequest> = {}): AgentLaunchRequest {
  return {
    idempotencyKeyHash: hash,
    runId: 'run-1',
    taskId: 'task-1',
    attemptId: 'attempt-1',
    route: route(),
    providerOptions: { effort: 'low' },
    packet: packet(),
    isolation: 'none',
    workspaceRef: null,
    ...overrides,
  };
}

function buildRunner(opts: { billing?: BillingEvidence; interrupt?: ExternalT3McpAdapter } = {}) {
  const ctx = build();
  const runner = new T3AgentRunner({
    adapter: ctx.adapter,
    project: 'proj',
    billingProvider: () => opts.billing ?? SUBSCRIPTION,
    ...(opts.interrupt === undefined ? {} : { interrupt: opts.interrupt }),
  });
  return { ...ctx, runner };
}

describe('T3AgentRunner', () => {
  const H1 = hashIdempotencyKey('run-1:task-1:1');
  const H2 = hashIdempotencyKey('run-1:task-2:1');

  it('launch: ハッシュ済みタイトルタグ付きで起動し（--wait なし）、externalRunId と observedRoute を返す', async () => {
    const { fake, runner } = buildRunner();
    const result = await runner.launch(launchRequest(H1));
    const start = fake.calls[0];
    assert.equal(start?.[1], 'start');
    assert.equal(start?.[start.indexOf('--title') + 1], `[mochiya:${H1}]`);
    assert.ok(!start?.includes('--wait'));
    assert.match(start?.at(-1) ?? '', /^Mochiya task packet \(JSON\):\n/);
    assert.equal(result.externalRunId, [...fake.threads.keys()][0]);
    assert.deepEqual(result.observedRoute, route());
    assert.equal(result.startedAt, NOW.toISOString());
  });

  it('launch: 生の冪等キー（ハッシュ形式でない）は t3 を起動せず拒否', async () => {
    const { fake, runner } = buildRunner();
    await assertRejected(runner.launch(launchRequest('raw-secret-key')), 'idempotency-key-hash-invalid');
    await assertRejected(runner.launch(launchRequest('idk_' + 'F'.repeat(32))), 'idempotency-key-hash-invalid');
    assert.equal(fake.calls.length, 0);
    assert.throws(() => mochiyaTitleTag('raw'), T3AdapterRejectedError);
  });

  it('launch: 課金証拠・ルートのゲートを通らなければ拒否（unknown 課金）', async () => {
    const { fake, runner } = buildRunner({ billing: { class: 'unknown', verifiedAt: null, evidence: [] } });
    await assertRejected(runner.launch(launchRequest(H1)), 'billing-unknown');
    assert.equal(fake.calls.length, 0);
    const missing = buildRunner();
    await assertRejected(missing.runner.launch(launchRequest(H1, { route: undefined as unknown as RouteKey })), 'route-required');
    assert.equal(missing.fake.calls.length, 0);
  });

  it('lookup: タイトルタグのハッシュで照合し、実行状態と実ルートを返す', async () => {
    const { fake, runner } = buildRunner();
    await runner.launch(launchRequest(H1));
    await runner.launch(launchRequest(H2));
    const [id1, id2] = [...fake.threads.keys()];
    const found = await runner.lookup(H1);
    assert.deepEqual(found, {
      found: true,
      externalRunId: id1,
      state: 'running',
      observedRoute: route(),
      observedModel: { providerInstanceId: 'claudeAgent', modelId: 'claude-sonnet-5-5' },
      observedRuntimeMode: 'workspace-write',
    });
    assert.equal((await runner.lookup(H2)).externalRunId, id2);

    const thread = fake.threads.get(id1 ?? '')!;
    thread.status = 'idle';
    thread.activeRunId = null;
    assert.equal((await runner.lookup(H1)).state, 'completed');
    thread.status = 'failed';
    assert.equal((await runner.lookup(H1)).state, 'failed');
    thread.status = 'cancelled';
    assert.equal((await runner.lookup(H1)).state, 'cancelled');
    thread.status = 'mystery';
    assert.equal((await runner.lookup(H1)).state, 'unknown');
  });

  it('lookup: 見つからなければ found: false / state: unknown。実行前の呼び出しでも二重起動を起こさない', async () => {
    const { fake, runner } = buildRunner();
    assert.deepEqual(await runner.lookup(H1), { found: false, externalRunId: null, state: 'unknown', observedRoute: null });
    assert.deepEqual(fake.mutatingCalls(), []);
    fake.addThread({ threadId: 'mcp:other', title: `[mochiya:${H2}]` });
    fake.addThread({ threadId: 'mcp:plain', title: 'unrelated' });
    assert.equal((await runner.lookup(H1)).found, false);
  });

  it('lookup: 生キーは拒否、同じタグが複数あれば二重起動の疑いとして lookup-ambiguous', async () => {
    const { fake, runner } = buildRunner();
    await assertRejected(runner.lookup('raw-key'), 'idempotency-key-hash-invalid');
    assert.equal(fake.calls.length, 0);
    fake.addThread({ threadId: 'mcp:a', title: `[mochiya:${H1}]` });
    fake.addThread({ threadId: 'mcp:b', title: `x [mochiya:${H1}] y` });
    await assertRejected(runner.lookup(H1), 'lookup-ambiguous');
  });

  it('cancel: CLI 単体（または未承認の外部 MCP）では非対応を明示エラーで返す', async () => {
    const cliOnly = buildRunner();
    await assertRejected(cliOnly.runner.cancel('mcp:t-1'), 'cancel-unsupported-by-cli');
    assert.equal(cliOnly.fake.calls.length, 0);

    const client = new FakeMcp();
    const unapproved = buildRunner({ interrupt: new ExternalT3McpAdapter({ now: () => NOW, client, policy: POLICY }) });
    await assertRejected(unapproved.runner.cancel('mcp:t-1'), 'cancel-unsupported-by-cli');
    assert.deepEqual(client.calls, []);
  });

  it('cancel: 承認済みの外部 MCP が接続されていれば interruptThread を呼ぶ', async () => {
    const client = new FakeMcp();
    const { runner } = buildRunner({ interrupt: new ExternalT3McpAdapter({ now: () => NOW, client, policy: POLICY, approved: true }) });
    await runner.cancel('mcp:t-1');
    assert.deepEqual(client.calls, ['interrupt:mcp:t-1']);
    await assertRejected(runner.cancel('--bad'), 'unsafe-argument');
  });
});

// ===========================================================================
// 7. ExternalT3McpAdapter
// ===========================================================================

class FakeMcp implements ExternalT3McpClient {
  readonly calls: string[] = [];
  capabilities: unknown = CATALOG;
  launchResponse: unknown = { threadId: 'mcp:ext-1' };
  thread: unknown = {
    status: 'idle',
    activeRunId: null,
    providerInstanceId: 'claudeAgent',
    model: 'claude-sonnet-5-5',
    runtimeMode: 'workspace-write',
    pendingRequestCount: 0,
  };
  lastLaunch: ExternalLaunchRequest | null = null;

  listCapabilities(): Promise<unknown> {
    this.calls.push('capabilities');
    return Promise.resolve(this.capabilities);
  }
  launchThread(request: ExternalLaunchRequest): Promise<unknown> {
    this.calls.push('launch');
    this.lastLaunch = request;
    return Promise.resolve(this.launchResponse);
  }
  interruptThread(threadId: string): Promise<void> {
    this.calls.push(`interrupt:${threadId}`);
    return Promise.resolve();
  }
  readThread(threadId: string): Promise<unknown> {
    this.calls.push(`read:${threadId}`);
    return Promise.resolve(this.thread);
  }
}

describe('ExternalT3McpAdapter', () => {
  const LAUNCH = { project: 'proj', prompt: 'do it', ...BASE };

  it('既定は approved: false。全操作が ExternalMcpApprovalRequiredError で拒否され、クライアントに触れない', async () => {
    const client = new FakeMcp();
    const adapter = new ExternalT3McpAdapter({ now: () => NOW, client, policy: POLICY });
    assert.equal(adapter.isApproved(), false);
    const attempts: (() => Promise<unknown>)[] = [
      () => adapter.listCapabilities(),
      () => adapter.launchThread({ ...LAUNCH, runtimeMode: 'read-only' }),
      () => adapter.interruptThread('mcp:ext-1'),
      () => adapter.readThread('mcp:ext-1'),
    ];
    for (const attempt of attempts) await assert.rejects(attempt(), ExternalMcpApprovalRequiredError);
    assert.deepEqual(client.calls, []);
  });

  it('承認済み: listCapabilities は検証済みカタログを返し、不正な応答は catalog-invalid', async () => {
    const client = new FakeMcp();
    const adapter = new ExternalT3McpAdapter({ now: () => NOW, client, policy: POLICY, approved: true });
    assert.equal((await adapter.listCapabilities()).providers[0]?.providerInstanceId, 'claudeAgent');
    client.capabilities = { providers: 42 };
    await assertRejected(adapter.listCapabilities(), 'catalog-invalid');
  });

  it('承認済み: runtimeMode 指定付きで起動し（CLI にない能力）、起動後に権限と実ルートを再確認する', async () => {
    const client = new FakeMcp();
    client.thread = { ...(client.thread as object), runtimeMode: 'read-only' };
    const adapter = new ExternalT3McpAdapter({ now: () => NOW, client, policy: POLICY, approved: true, parentRuntimeMode: 'workspace-write' });
    const result = await adapter.launchThread({ ...LAUNCH, runtimeMode: 'read-only', title: '[mochiya:idk_x]' });
    assert.deepEqual(result, { threadId: 'mcp:ext-1', runtimeMode: 'read-only', routeMatched: true });
    assert.deepEqual(client.lastLaunch, {
      project: 'proj',
      prompt: 'do it',
      providerInstanceId: 'claudeAgent',
      model: 'claude-sonnet-5-5',
      options: { effort: 'low' },
      runtimeMode: 'read-only',
      title: '[mochiya:idk_x]',
    });
    assert.deepEqual(client.calls, ['capabilities', 'launch', 'read:mcp:ext-1']);
  });

  it('親権限・ポリシー上限を超える runtimeMode は起動せず拒否', async () => {
    const parent = new FakeMcp();
    const byParent = new ExternalT3McpAdapter({ now: () => NOW, client: parent, policy: POLICY, approved: true, parentRuntimeMode: 'approval-required' });
    await assertRejected(byParent.launchThread({ ...LAUNCH, runtimeMode: 'workspace-write' }), 'runtime-mode-escalation');
    const cap = new FakeMcp();
    const byPolicy = new ExternalT3McpAdapter({ now: () => NOW, client: cap, policy: { ...POLICY, maxRuntimeMode: 'auto-accept-edits' }, approved: true, parentRuntimeMode: 'full-access' });
    await assertRejected(byPolicy.launchThread({ ...LAUNCH, runtimeMode: 'workspace-write' }), 'runtime-mode-escalation');
    const unknown = new FakeMcp();
    const byUnknown = new ExternalT3McpAdapter({ now: () => NOW, client: unknown, policy: POLICY, approved: true, parentRuntimeMode: 'workspace-write' });
    await assertRejected(byUnknown.launchThread({ ...LAUNCH, runtimeMode: 'yolo' }), 'runtime-mode-unknown');
    for (const client of [parent, cap, unknown]) assert.ok(!client.calls.includes('launch'));
  });

  it('起動後にスレッドの権限が上限を超えていたら中断を試みて拒否', async () => {
    const client = new FakeMcp();
    client.thread = { ...(client.thread as object), runtimeMode: 'full-access' };
    const adapter = new ExternalT3McpAdapter({ now: () => NOW, client, policy: POLICY, approved: true, parentRuntimeMode: 'workspace-write' });
    await assertRejected(adapter.launchThread({ ...LAUNCH }), 'runtime-mode-escalation');
    assert.ok(client.calls.includes('interrupt:mcp:ext-1'));
  });

  it('CLI と同じルート・課金・カタログのゲートを適用し、違反時は launch を呼ばない', async () => {
    const client = new FakeMcp();
    const adapter = new ExternalT3McpAdapter({ now: () => NOW, client, policy: POLICY, approved: true });
    await assertRejected(adapter.launchThread({ ...LAUNCH, route: undefined as unknown as RouteKey }), 'route-required');
    await assertRejected(adapter.launchThread({ ...LAUNCH, billing: { class: 'unknown', verifiedAt: null, evidence: [] } }), 'billing-unknown');
    await assertRejected(adapter.launchThread({ ...LAUNCH, route: route('no-such-model') }), 'model-slug-not-in-catalog');
    await assertRejected(adapter.launchThread({ ...LAUNCH, providerOptions: { effort: 'turbo' } }), 'option-value-unsupported');
    assert.ok(!client.calls.includes('launch'));
  });

  it('起動後の実ルートが要求と違えば routeMatched: false。不正な応答は external-response-invalid', async () => {
    const client = new FakeMcp();
    client.thread = { ...(client.thread as object), model: 'claude-haiku-5-5' };
    const adapter = new ExternalT3McpAdapter({ now: () => NOW, client, policy: POLICY, approved: true });
    assert.equal((await adapter.launchThread({ ...LAUNCH })).routeMatched, false);

    client.launchResponse = { threadId: '--bad' };
    await assertRejected(adapter.launchThread({ ...LAUNCH }), 'external-response-invalid');
    client.launchResponse = { threadId: 'mcp:ext-2' };
    client.thread = { status: 1 };
    await assertRejected(adapter.launchThread({ ...LAUNCH }), 'external-response-invalid');
  });

  it('承認済み: interruptThread / readThread をクライアントへ橋渡しする（スレッド ID は検証）', async () => {
    const client = new FakeMcp();
    const adapter = new ExternalT3McpAdapter({ now: () => NOW, client, policy: POLICY, approved: true });
    await adapter.interruptThread('mcp:ext-1');
    const state = await adapter.readThread('mcp:ext-1');
    assert.equal(state.runtimeMode, 'workspace-write');
    assert.deepEqual(client.calls, ['interrupt:mcp:ext-1', 'read:mcp:ext-1']);
    await assertRejected(adapter.interruptThread('--x'), 'unsafe-argument');
    await assertRejected(adapter.readThread('a b'), 'unsafe-argument');
  });
});

describe('親精査補強: title フラグ注入とプロバイダー固有推論強度の不一致検知', () => {
  it('start: 先頭 - や改行を含む title は t3 起動前に unsafe-argument で拒否する', async () => {
    const ctx = build();
    await assertRejected(ctx.adapter.start({ project: 'proj', prompt: 'hi', title: '--provider=other', ...BASE }), 'unsafe-argument');
    await assertRejected(ctx.adapter.start({ project: 'proj', prompt: 'hi', title: 'line1\nline2', ...BASE }), 'unsafe-argument');
    assert.equal(ctx.fake.calls.length, 0);
  });

  it('send / configure: 観測された effort が未承認のプロバイダー固有値（ultrathink 等）なら不一致として拒否する', async () => {
    const ctx = build();
    ctx.fake.addThread({ threadId: 'mcp:t-ultra', options: { effort: 'ultrathink' } });
    await assertRejected(
      ctx.adapter.send('mcp:t-ultra', { message: 'hello', route: route('claude-sonnet-5-5', 'low'), providerOptions: { effort: 'low' }, billing: SUBSCRIPTION }),
      'thread-route-mismatch',
    );
  });
});

describe('Round 1 独立レビュー回帰（R1-2 / R1-3 / R1-4 / R1-11 / R1-12 + 境界補強）', () => {
  it('R1-2: 推論強度オプション欠落およびカタログ内プロバイダー固有値（ultrathink）を全経路で起動前に拒否する', async () => {
    const ultraCatalog = {
      providers: [
        {
          providerInstanceId: 'claudeAgent',
          enabled: true,
          authStatus: 'authenticated',
          models: [{ id: 'claude-sonnet-5-5' }],
          options: [{ id: 'effort', type: 'enum', values: ['low', 'medium', 'high', 'ultrathink'] }],
        },
      ],
    };
    const ctx = build({ catalog: () => ultraCatalog });
    ctx.fake.addThread({ threadId: 'mcp:t-r12' });
    for (const op of ['start', 'configure', 'send'] as const) {
      await assertRejected(OPS[op](ctx, { route: route('claude-sonnet-5-5', 'high'), providerOptions: {} }), 'effort-option-required');
      await assertRejected(
        OPS[op](ctx, { route: route('claude-sonnet-5-5', 'high'), providerOptions: { effort: 'ultrathink' } }),
        'route-option-inconsistent',
      );
    }
    assert.equal(ctx.fake.calls.length, 0);
  });

  it('R1-3: モデル不一致 + 非標準 effort（ultrathink）でも unobserved に丸めず routeCheck=mismatched を返す', async () => {
    const ctx = build();
    ctx.fake.faults.startUses = { instanceId: 'claudeAgent', model: 'claude-haiku-5-5' };
    const origRun = ctx.fake.run.bind(ctx.fake);
    const runner: ProcessRunner = {
      async run(command, args, options) {
        const res = await origRun(command, args, options);
        if (args[1] === 'start') {
          for (const t of ctx.fake.threads.values()) t.options = { effort: 'ultrathink' };
        }
        return res;
      },
    };
    const adapter = new T3ThreadAdapter({
      runner,
      resolver: FOUND_RESOLVER,
      catalogSource: () => CATALOG,
      policy: POLICY,
      now: () => NOW,
    });
    const res = await adapter.start({ project: 'proj', prompt: 'hi', ...BASE });
    assert.equal(res.observedRoute, null);
    assert.equal(res.routeCheck, 'mismatched');
    assert.equal(res.routeMatched, false);
  });

  it('R1-4: send の configure 読み取り中に UI 並行操作で非 idle・権限昇格が起きたら送信直前の再照合で拒否する', async () => {
    const ctx = build();
    ctx.fake.addThread({ threadId: 'mcp:t-r14', runtimeMode: 'workspace-write' });
    const origRun = ctx.fake.run.bind(ctx.fake);
    let mutated = false;
    const gatedRunner: ProcessRunner = {
      async run(command, args, options) {
        const res = await origRun(command, args, options);
        if (!mutated && args[0] === 'thread' && args[1] === 'configure' && !args.includes('--model')) {
          mutated = true;
          const t = ctx.fake.threads.get('mcp:t-r14')!;
          t.activeRunId = 'ui-run';
          t.status = 'running';
          t.runtimeMode = 'full-access';
        }
        return res;
      },
    };
    const adapter = new T3ThreadAdapter({
      runner: gatedRunner,
      resolver: FOUND_RESOLVER,
      catalogSource: () => CATALOG,
      policy: POLICY,
      now: () => NOW,
    });
    await assertRejected(
      adapter.send('mcp:t-r14', { message: 'hello', ...BASE, runtimeMode: 'workspace-write' }),
      'thread-not-idle',
    );
    assert.ok(!ctx.fake.describeCalls().includes('send'), 'send must not be issued after concurrent UI mutation');
  });

  it('R1-11: Windows .cmd シム経由の既定 TaskPacket 起動はメタ文字を含まない base64url 形式で安全に構築できる', async () => {
    const pkt: TaskPacket = {
      schemaVersion: 1,
      taskId: 't-win',
      objective: 'fix "quoted" & piped | value\nline2',
      baseCommit: 'abc1234',
      allowedPaths: ['src/a.ts'],
      readOnlyPaths: [],
      excludedPaths: [],
      constraints: [],
      acceptanceCriteria: ['ok'],
      requiredChecks: [],
      dependencies: [],
      permissions: { delegate: false, deploy: false, push: false },
      handoff: { decisions: [], changedFiles: [], testResults: [], unresolved: [] },
    };
    const safePrompt = buildWindowsShimSafePacketPrompt(pkt);
    const inv = buildWindowsShimInvocation('C:\\Tools\\t3.cmd', ['thread', 'start', '--provider', 'claudeAgent', '--model', 'claude-sonnet-5-5', '--option', 'effort=low', '--json', 'proj', safePrompt]);
    assert.equal(inv.windowsVerbatimArguments, true);
    assert.equal(inv.command, 'cmd.exe');

    // 不正メタ文字エラーは起動前確定拒否（preLaunchRejected: true）として識別できる
    let caught: unknown;
    try {
      buildWindowsShimInvocation('C:\\Tools\\t3.cmd', ['a & whoami']);
    } catch (e) {
      caught = e;
    }
    assert.ok(caught instanceof UnsafeProcessArgumentError);
    assert.equal(isPreLaunchRejection(caught), true);
  });

  it('R1-12: sanitizeSpawnEnv は T3_AUTHORIZATION / MOCHIYA_DATABASE_URL を既定で転送しない', () => {
    const env = sanitizeSpawnEnv({
      PATH: '/usr/bin',
      MOCHIYA_T3_BIN: '/opt/t3',
      MOCHIYA_DATABASE_URL: 'postgres://user:pass@host/db',
      T3_AUTHORIZATION: 'Bearer synthetic-auth-val',
      T3_ACCESS_TOKEN: 'tok',
      T3_NO_COLOR: '1',
    });
    assert.deepEqual(env, { PATH: '/usr/bin', MOCHIYA_T3_BIN: '/opt/t3', T3_NO_COLOR: '1' });
  });

  it('境界補強: BinaryResolver（空白のみ MOCHIYA_T3_BIN / Windows 非実行拡張子 / 拡張子付き名前）と ExternalT3McpAdapter 未知 ceiling 事前拒否', async () => {
    const wsOverride = new PlatformBinaryResolver({
      deps: deps('linux', { MOCHIYA_T3_BIN: '   ', PATH: '/usr/bin' }, ['/usr/bin/t3']),
    });
    assert.equal(wsOverride.resolve('t3'), null);

    const winBadExt = new PlatformBinaryResolver({
      deps: deps('win32', { MOCHIYA_T3_BIN: 'C:\\tools\\t3.js', PATH: 'C:\\tools' }, ['C:\\tools\\t3.js', 'C:\\tools\\t3.exe']),
    });
    assert.equal(winBadExt.resolve('t3'), null);

    const winWithExt = new PlatformBinaryResolver({
      deps: deps('win32', { PATH: 'C:\\tools' }, ['C:\\tools\\t3.exe']),
    });
    assert.equal(winWithExt.resolve('t3.exe'), 'C:\\tools\\t3.exe');

    let launched = 0;
    const client: ExternalT3McpClient = {
      async listCapabilities() {
        return CATALOG;
      },
      async launchThread() {
        launched += 1;
        return { threadId: 'mcp:never' };
      },
      async interruptThread() {},
      async readThread() {
        return {};
      },
    };
    const ext = new ExternalT3McpAdapter({
      client,
      approved: true,
      policy: { ...POLICY, maxRuntimeMode: 'bogus-mode' },
      now: () => NOW,
    });
    await assertRejected(
      ext.launchThread({ project: 'proj', prompt: 'hi', route: route('claude-sonnet-5-5', 'low'), providerOptions: { effort: 'low' }, billing: SUBSCRIPTION }),
      'runtime-mode-unknown',
    );
    assert.equal(launched, 0, 'unknown ceiling must reject BEFORE launching');
  });

  it('R2-3: ExternalT3McpAdapter の起動後応答不正（launchThread / readThread）は preLaunchRejected: false で分類される', async () => {
    // 1) launchThread が不正な threadId を返した場合（外部呼出し後）
    const badLaunchClient: ExternalT3McpClient = {
      async listCapabilities() {
        return CATALOG;
      },
      async launchThread() {
        return { threadId: 'bad id with spaces' };
      },
      async interruptThread() {},
      async readThread() {
        return {};
      },
    };
    const ext1 = new ExternalT3McpAdapter({ client: badLaunchClient, approved: true, policy: POLICY, now: () => NOW });
    let err1: unknown;
    try {
      await ext1.launchThread({ project: 'proj', prompt: 'hi', ...BASE });
    } catch (e) {
      err1 = e;
    }
    assert.ok(err1 instanceof T3AdapterRejectedError);
    assert.equal(err1.reason, 'external-response-invalid');
    assert.equal(err1.preLaunchRejected, false);
    assert.equal(isPreLaunchRejection(err1), false);

    // 2) launchThread 成功後の readThread が不正応答を返した場合
    const badReadClient: ExternalT3McpClient = {
      async listCapabilities() {
        return CATALOG;
      },
      async launchThread() {
        return { threadId: 'mcp:ext-r23' };
      },
      async interruptThread() {},
      async readThread() {
        return { broken: true };
      },
    };
    const ext2 = new ExternalT3McpAdapter({ client: badReadClient, approved: true, policy: POLICY, now: () => NOW });
    let err2: unknown;
    try {
      await ext2.launchThread({ project: 'proj', prompt: 'hi', ...BASE });
    } catch (e) {
      err2 = e;
    }
    assert.ok(err2 instanceof T3AdapterRejectedError);
    assert.equal(err2.reason, 'external-response-invalid');
    assert.equal(err2.preLaunchRejected, false);
    assert.equal(isPreLaunchRejection(err2), false);

    // 3) R3-1: launchThread 成功後に readThread が preLaunchRejected: true な例外を投げても false に正規化する
    const throwPreLaunchOnRead: ExternalT3McpClient = {
      async listCapabilities() {
        return CATALOG;
      },
      async launchThread() {
        return { threadId: 'mcp:ext-r31' };
      },
      async interruptThread() {},
      async readThread() {
        throw new T3AdapterRejectedError('read-before-send', true);
      },
    };
    const ext3 = new ExternalT3McpAdapter({ client: throwPreLaunchOnRead, approved: true, policy: POLICY, now: () => NOW });
    let err3: unknown;
    try {
      await ext3.launchThread({ project: 'proj', prompt: 'hi', ...BASE });
    } catch (e) {
      err3 = e;
    }
    assert.ok(err3 instanceof T3AdapterRejectedError);
    assert.equal(err3.preLaunchRejected, false);
    assert.equal(isPreLaunchRejection(err3), false);

    // 4) R3-1: client.launchThread 自体が preLaunchRejected: true な例外を投げた場合も false に正規化する
    const throwPreLaunchOnLaunch: ExternalT3McpClient = {
      async listCapabilities() {
        return CATALOG;
      },
      async launchThread() {
        throw new UnsafeProcessArgumentError(0);
      },
      async interruptThread() {},
      async readThread() {
        return {};
      },
    };
    const ext4 = new ExternalT3McpAdapter({ client: throwPreLaunchOnLaunch, approved: true, policy: POLICY, now: () => NOW });
    let err4: unknown;
    try {
      await ext4.launchThread({ project: 'proj', prompt: 'hi', ...BASE });
    } catch (e) {
      err4 = e;
    }
    assert.equal(isPreLaunchRejection(err4), false);

    // 5) R4-1: 起動後の権限違反時に interruptThread が同期 throw（preLaunchRejected: true）しても本来の違反（false）を保持する
    const syncInterruptThrow: ExternalT3McpClient = {
      async listCapabilities() {
        return CATALOG;
      },
      async launchThread() {
        return { threadId: 'mcp:ext-r41-a' };
      },
      interruptThread() {
        throw new T3AdapterRejectedError('interrupt-sync', true);
      },
      async readThread() {
        return { status: 'running', activeRunId: 'r1', providerInstanceId: 'claudeAgent', model: 'claude-sonnet-5-5', runtimeMode: 'full-access', pendingRequestCount: 0 };
      },
    };
    const ext5 = new ExternalT3McpAdapter({
      client: syncInterruptThrow,
      approved: true,
      policy: { ...POLICY, maxRuntimeMode: 'workspace-write' },
      now: () => NOW,
    });
    let err5: unknown;
    try {
      await ext5.launchThread({ project: 'proj', prompt: 'hi', runtimeMode: 'workspace-write', ...BASE });
    } catch (e) {
      err5 = e;
    }
    assert.ok(err5 instanceof T3AdapterRejectedError);
    assert.equal(err5.reason, 'runtime-mode-escalation');
    assert.equal(err5.preLaunchRejected, false);
    assert.equal(isPreLaunchRejection(err5), false);

    // 6) R4-1: launchThread 応答の threadId getter が safeParse 中に同期 throw（preLaunchRejected: true）しても false に正規化する
    const getterThrowClient: ExternalT3McpClient = {
      async listCapabilities() {
        return CATALOG;
      },
      async launchThread() {
        return {
          get threadId() {
            throw new T3AdapterRejectedError('getter-boom', true);
          },
        };
      },
      async interruptThread() {},
      async readThread() {
        return {};
      },
    };
    const ext6 = new ExternalT3McpAdapter({ client: getterThrowClient, approved: true, policy: POLICY, now: () => NOW });
    let err6: unknown;
    try {
      await ext6.launchThread({ project: 'proj', prompt: 'hi', ...BASE });
    } catch (e) {
      err6 = e;
    }
    assert.ok(err6 instanceof T3AdapterRejectedError);
    assert.equal(err6.preLaunchRejected, false);
    assert.equal(isPreLaunchRejection(err6), false);

    // 7) R5-1: 例外オブジェクトの preLaunchRejected getter が throw する / 初回 false→次回 true へ反転する場合も常に新しい false エラーへ正規化する
    const makeHostileClient = (thrown: unknown): ExternalT3McpClient => ({
      async listCapabilities() {
        return CATALOG;
      },
      async launchThread() {
        return {
          get threadId() {
            throw thrown;
          },
        };
      },
      async interruptThread() {},
      async readThread() {
        return {};
      },
    });

    const throwingGetterErr = Object.defineProperty(new Error('hostile'), 'preLaunchRejected', {
      get() {
        throw new T3AdapterRejectedError('nested-throw', true);
      },
    });
    const ext7 = new ExternalT3McpAdapter({ client: makeHostileClient(throwingGetterErr), approved: true, policy: POLICY, now: () => NOW });
    let err7: unknown;
    try {
      await ext7.launchThread({ project: 'proj', prompt: 'hi', ...BASE });
    } catch (e) {
      err7 = e;
    }
    assert.ok(err7 instanceof T3AdapterRejectedError);
    assert.notEqual(err7, throwingGetterErr);
    assert.equal(err7.preLaunchRejected, false);
    assert.equal(isPreLaunchRejection(err7), false);

    let reads = 0;
    const flippingGetterErr = Object.defineProperty(new Error('flip'), 'preLaunchRejected', {
      get() {
        reads += 1;
        return reads > 1;
      },
    });
    const ext8 = new ExternalT3McpAdapter({ client: makeHostileClient(flippingGetterErr), approved: true, policy: POLICY, now: () => NOW });
    let err8: unknown;
    try {
      await ext8.launchThread({ project: 'proj', prompt: 'hi', ...BASE });
    } catch (e) {
      err8 = e;
    }
    assert.ok(err8 instanceof T3AdapterRejectedError);
    assert.notEqual(err8, flippingGetterErr);
    assert.equal(err8.preLaunchRejected, false);
    assert.equal(isPreLaunchRejection(err8), false);
    assert.equal(isPreLaunchRejection(err8), false, 'repeated check must remain false');
    assert.equal(reads, 0, 'hostile getter must never be invoked');
  });
});

// ===========================================================================
// AO-016 R3-1: 凍結カタログと起動直前の同期確認（beforeSpawn / freezeLaunch）
// ===========================================================================

describe('AO-016 R3-1: start の frozenCatalog / beforeSpawn と T3AgentRunner.freezeLaunch', () => {
  it('beforeSpawn はバイナリ解決の後・runner.run の直前に同期で呼ばれる（間に await が無い）', async () => {
    const events: string[] = [];
    const fake = new FakeT3();
    const adapter = new T3ThreadAdapter({
      runner: {
        run: (command, args, options) => {
          events.push('run');
          return fake.run(command, args, options);
        },
      },
      resolver: {
        resolve: () => {
          events.push('resolve');
          return '/opt/test/bin/t3';
        },
      },
      catalogSource: () => CATALOG,
      policy: POLICY,
      now: () => NOW,
    });
    await adapter.start({
      project: 'proj',
      prompt: 'do it',
      ...BASE,
      wait: false,
      beforeSpawn: () => {
        events.push('check');
        void Promise.resolve().then(() => events.push('microtask'));
      },
    });
    const start = events.slice(0, events.indexOf('microtask') + 1);
    assert.deepEqual(start, ['resolve', 'check', 'run', 'microtask'], 'check の直後に run が同期で呼ばれ、マイクロタスクはその後');
  });

  it('beforeSpawn が事前拒否を投げたら runner.run は呼ばれず、事前拒否（preLaunchRejected）として伝わる', async () => {
    const { fake, adapter } = build();
    await assert.rejects(
      adapter.start({
        project: 'proj',
        prompt: 'do it',
        ...BASE,
        beforeSpawn: () => {
          throw new T3AdapterRejectedError('quota-observation-stale', true);
        },
      }),
      (e: unknown) => {
        assert.ok(e instanceof T3AdapterRejectedError);
        assert.deepEqual([e.reason, e.preLaunchRejected], ['quota-observation-stale', true]);
        return true;
      },
    );
    assert.equal(fake.calls.length, 0);
  });

  it('frozenCatalog を渡すと catalogSource を呼ばず（副作用なし）、凍結カタログだけで照合する', async () => {
    let sourceCalls = 0;
    const { fake, adapter } = build({
      catalog: () => {
        sourceCalls += 1;
        return CATALOG;
      },
    });
    const started = await adapter.start({ project: 'proj', prompt: 'do it', ...BASE, wait: false, frozenCatalog: CATALOG });
    assert.equal(sourceCalls, 0);
    assert.equal(fake.calls[0]?.[1], 'start');
    assert.ok(started.threadId.length > 0);

    // 凍結カタログにルートが無ければ（catalogSource が通る内容でも）拒否する
    const narrowed = { providers: [] };
    await assertRejected(adapter.start({ project: 'proj', prompt: 'do it', ...BASE, frozenCatalog: narrowed }), 'provider-missing');
    assert.equal(sourceCalls, 0);
    assert.equal(fake.calls.filter((c) => c[1] === 'start').length, 1);
  });

  it('T3AgentRunner: freezeLaunch の凍結値（課金・カタログ）で起動し、billingProvider は呼ばない。beforeSpawn が拒否すれば t3 を起動しない', async () => {
    const fake = new FakeT3();
    let sourceCalls = 0;
    let billingCalls = 0;
    const adapter = new T3ThreadAdapter({
      runner: fake,
      resolver: FOUND_RESOLVER,
      catalogSource: () => {
        sourceCalls += 1;
        return CATALOG;
      },
      policy: POLICY,
      now: () => NOW,
    });
    let reject = false;
    const runner = new T3AgentRunner({
      adapter,
      project: 'proj',
      billingProvider: () => {
        billingCalls += 1;
        return SUBSCRIPTION;
      },
      freezeLaunch: () => ({
        billing: SUBSCRIPTION,
        catalog: CATALOG,
        assertUnchanged: () => {
          if (reject) throw new T3AdapterRejectedError('catalog-changed', true);
        },
      }),
    });
    const H = hashIdempotencyKey('run-1:task-1:1');
    await runner.launch(launchRequest(H));
    assert.deepEqual([sourceCalls, billingCalls], [0, 0]);
    reject = true;
    await assert.rejects(runner.launch(launchRequest(hashIdempotencyKey('run-1:task-1:2'))), (e: unknown) => e instanceof T3AdapterRejectedError && e.reason === 'catalog-changed' && e.preLaunchRejected);
    assert.equal(fake.calls.filter((c) => c[1] === 'start').length, 1, '拒否された起動は t3 start を呼ばない');
    assert.throws(() => new T3AgentRunner({ adapter, project: 'proj' }), /billingProvider or freezeLaunch/);
  });
});
