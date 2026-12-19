/**
 * AO-011 単体テスト: 隔離 E2E（scripts/e2e-workflows.ts）の部品と、スクリプト自体の後始末・環境の隔離。
 *
 * - 部品（`scripts/lib/e2e-support.ts`）: `T3CODE_*` の除去、すべての T3 呼び出しへの同一環境の注入、シェル無しで起動できる T3 の解決
 *   （Windows `.cmd` / JS エントリ）、probe の配置先での import の解決、`show --json` の戻り値の読み取り。
 * - スクリプト自体: **偽の `t3`（Node の JS エントリ）**を `--t3-bin` に渡して実際に走らせる。
 *   - 正常終了（SIGINT なし）: 親が `T3CODE_*`（`T3Code_Home` のような大小文字混在を含む）を持っていても、T3 へのどの呼び出し
 *     （serve / list / store / start / show / signal）にも渡らないこと、サーバーを止めて一時ディレクトリを消すこと。**全 OS で実行する**。
 *   - SIGINT（POSIX のみ）: サーバーを止めて終了を待ち、一時ディレクトリを消すこと。
 *   - サーバーを起動できないときに（未処理例外にならず）後始末して終わること。
 *   実 T3・実 LLM・契約使用量は使わない。
 *
 * 実行: node --test tests/unit/workflows-e2e-support.test.ts
 */
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { chmodSync, cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { after, describe, it } from 'node:test';
import { fileURLToPath } from 'node:url';
import { nodeExec } from '../../workflows/lib/exec.ts';
import { PROBE_REPO_IMPORT, LauncherError, deployAgentProbe, envBoundExec, isolatedEnv, once, parseRunResult, probeOutcomes, resolveT3Launcher } from '../../scripts/lib/e2e-support.ts';

const repoRoot = resolve(dirname(fileURLToPath(import.meta.url)), '..', '..');
const tempRoot = mkdtempSync(join(tmpdir(), 'mochiya ao011 e2e '));
after(() => rmSync(tempRoot, { recursive: true, force: true }));
let seq = 0;
const tempDir = (label: string): string => {
  seq += 1;
  const dir = join(tempRoot, `${label} ${seq}`);
  mkdirSync(dir, { recursive: true });
  return dir;
};

describe('AO-011 E2E 部品: 環境の隔離（R1-4）', () => {
  it('isolatedEnv は T3CODE_* をすべて除き、ほかの変数は保つ', () => {
    const env = isolatedEnv({ PATH: '/bin', HOME: '/h', T3CODE_THREAD_ID: 'x', T3CODE_HOME: '/live', T3CODE_WORKFLOWS: '1', T3Code_Home: '/live', t3code_thread_id: 'y', MOCHIYA_T3_BIN: '/t3', UNSET: undefined });
    assert.deepEqual(env, { PATH: '/bin', HOME: '/h', MOCHIYA_T3_BIN: '/t3' });
  });

  it('envBoundExec は呼び出し側が env を渡しても、束縛した環境で上書きする。実際の子プロセスに T3CODE_* が届かない', async () => {
    const polluted = { ...isolatedEnv(process.env), T3CODE_THREAD_ID: 'polluted-thread', T3CODE_HOME: '/live/home' };
    const clean = isolatedEnv(polluted);
    const exec = envBoundExec(clean);
    const script = 'process.stdout.write(JSON.stringify(Object.keys(process.env).filter((k) => k.startsWith("T3CODE_"))))';
    // 対比: 親の環境をそのまま渡す素の実行器は T3CODE_* を継承する（旧実装の guardedSignal 経路）
    const inherited = await nodeExec(process.execPath, ['-e', script], { timeoutMs: 20_000, env: polluted });
    assert.deepEqual((JSON.parse(inherited.stdout) as string[]).sort(), ['T3CODE_HOME', 'T3CODE_THREAD_ID']);
    const bound = await exec(process.execPath, ['-e', script], { timeoutMs: 20_000, env: polluted });
    assert.deepEqual(JSON.parse(bound.stdout), [], '呼び出し側の env を上書きして T3CODE_* を除く');
    const unspecified = await exec(process.execPath, ['-e', script], { timeoutMs: 20_000 });
    assert.deepEqual(JSON.parse(unspecified.stdout), []);
  });
});

describe('AO-011 E2E 部品: シェル無しで起動できる T3 の解決（R1-9）', () => {
  const always = (): boolean => true;
  it('POSIX: 絶対パスのネイティブ実行ファイルをそのまま使う。PATH 探索・MOCHIYA_T3_BIN・--t3-bin の優先順位', () => {
    assert.deepEqual(resolveT3Launcher('/abs/t3', {}, 'linux', always), { file: '/abs/t3', prefixArgs: [] });
    assert.deepEqual(resolveT3Launcher(null, { MOCHIYA_T3_BIN: '/env/t3', PATH: '/bin' }, 'linux', always), { file: '/env/t3', prefixArgs: [] });
    assert.deepEqual(resolveT3Launcher(null, { PATH: '/nope:/usr/local/bin' }, 'linux', (p) => p === '/usr/local/bin/t3'), { file: '/usr/local/bin/t3', prefixArgs: [] });
    assert.throws(() => resolveT3Launcher('relative/t3', {}, 'linux', always), LauncherError);
    assert.throws(() => resolveT3Launcher(null, { PATH: '/bin' }, 'linux', () => false), LauncherError);
  });

  it('JS エントリ（.mjs / .js / .cjs）は node <entry> で起動する', () => {
    for (const entry of ['/abs/t3-entry.mjs', '/abs/t3-entry.js', '/abs/t3-entry.cjs']) assert.deepEqual(resolveT3Launcher(entry, {}, 'linux', always, '/abs/node'), { file: '/abs/node', prefixArgs: [entry] });
  });

  it('Windows: .cmd / .bat はシェル無しで起動できないので、隣の .exe を使うか、指定を促して拒否する', () => {
    const cmd = 'C:\\tools\\t3.cmd';
    assert.deepEqual(resolveT3Launcher(cmd, {}, 'win32', () => true), { file: 'C:\\tools\\t3.exe', prefixArgs: [] }, '隣に .exe があればそれ');
    assert.throws(() => resolveT3Launcher(cmd, {}, 'win32', (p) => p === cmd), /\.cmd.*シェル無し|シェル無し.*\.cmd/);
    assert.throws(() => resolveT3Launcher('C:\\tools\\t3.bat', {}, 'win32', (p) => p.endsWith('.bat')), LauncherError);
    // PATH 探索は t3.exe を t3.cmd より先に探す
    const found = resolveT3Launcher(null, { PATH: 'C:\\a;C:\\b' }, 'win32', (p) => p.endsWith('t3.exe') || p.endsWith('t3.cmd'));
    assert.equal(found.file, 'C:\\a\\t3.exe');
    // JS エントリは Windows でも node 経由
    assert.deepEqual(resolveT3Launcher('C:\\t3\\cli.mjs', {}, 'win32', always, 'C:\\node.exe'), { file: 'C:\\node.exe', prefixArgs: ['C:\\t3\\cli.mjs'] });
  });
});

describe('AO-011 E2E 部品: probe の配置（R1-8）', () => {
  /** 配置先の `workflows/` 配下のすべての相対 import が、実在するファイルに解決できるか。解決できない指定子を返す。 */
  function unresolvedImports(workflowsDir: string): string[] {
    const bad: string[] = [];
    const visit = (dir: string, topLevelOnly: boolean): void => {
      for (const entry of readdirSync(dir, { withFileTypes: true })) {
        const full = join(dir, entry.name);
        if (entry.isDirectory()) {
          if (!topLevelOnly) visit(full, false);
          continue;
        }
        if (!entry.name.endsWith('.ts')) continue;
        for (const m of readFileSync(full, 'utf8').matchAll(/(?:\bfrom\s*|\bimport\s*\(\s*)['"](\.[^'"]+)['"]/g)) {
          if (!existsSync(resolve(dirname(full), m[1] as string))) bad.push(`${full.slice(workflowsDir.length).replaceAll('\\', '/')} -> ${m[1]}`);
        }
      }
    };
    visit(workflowsDir, false);
    return bad;
  }

  /** E2E が行う配置（`optional/` 以外をコピー → probe を直下へ）を、一時ディレクトリで再現する。 */
  function deployed(copyProbe: (workflowsDir: string) => void): string {
    const workflowsDir = join(tempDir('home'), 'workflows');
    cpSync(join(repoRoot, 'workflows'), workflowsDir, { recursive: true, filter: (src) => !src.includes(`${join(repoRoot, 'workflows')}/optional`) });
    copyProbe(workflowsDir);
    return workflowsDir;
  }

  it('配置した probe の共有ヘルパー import が、配置先（workflows/ 直下の ./lib/）で解決できる', () => {
    const dir = deployed((w) => deployAgentProbe(repoRoot, w));
    assert.ok(existsSync(join(dir, 'mochiya-agent-probe.ts')));
    assert.deepEqual(unresolvedImports(dir), []);
    assert.match(readFileSync(join(dir, 'mochiya-agent-probe.ts'), 'utf8'), /from '\.\/lib\/fanout\.ts'/);
  });

  it('対比: そのままコピーすると ../lib/fanout.ts が解決できない（旧実装の配置）', () => {
    const dir = deployed((w) => cpSync(join(repoRoot, 'workflows', 'optional', 'mochiya-agent-probe.ts'), join(w, 'mochiya-agent-probe.ts')));
    assert.deepEqual(unresolvedImports(dir), ['/mochiya-agent-probe.ts -> ../lib/fanout.ts']);
  });

  it('置換対象の import が 1 件でなければ配置しない（構成の変更に気付く）', () => {
    const fake = tempDir('fake repo');
    const optional = join(fake, 'workflows', 'optional');
    mkdirSync(optional, { recursive: true });
    writeFileSync(join(optional, 'mochiya-agent-probe.ts'), `import { a } from ${PROBE_REPO_IMPORT};\nimport { b } from ${PROBE_REPO_IMPORT};\n`);
    assert.throws(() => deployAgentProbe(fake, join(tempDir('out'), 'workflows')), /1 件ではありません（2 件）/);
    writeFileSync(join(optional, 'mochiya-agent-probe.ts'), 'export {};\n');
    assert.throws(() => deployAgentProbe(fake, join(tempDir('out'), 'workflows')), /0 件/);
  });
});

describe('AO-011 E2E 部品: 戻り値の読み取り・後始末（R1-8 / R1-9）', () => {
  it('parseRunResult / probeOutcomes: show --json の戻り値から構造化結果を取り出す。形式が違えば null（成功と読まない）', () => {
    const outcomes = [{ outcome: 'done', summary: 'a folder' }, { outcome: 'failed', failureClass: 'timeout' }];
    for (const raw of [JSON.stringify({ run: { status: 'completed', result: { outcomes } } }), JSON.stringify({ run: { value: JSON.stringify({ outcomes }) } }), JSON.stringify({ output: { outcomes } })]) {
      assert.deepEqual(probeOutcomes(parseRunResult(raw)), [{ outcome: 'done', summary: 'a folder' }, { outcome: 'failed', failureClass: 'timeout' }]);
    }
    for (const raw of ['not json', '{}', JSON.stringify({ run: { status: 'completed' } }), JSON.stringify({ run: { result: { outcomes: 'x' } } }), JSON.stringify({ run: { result: { outcomes: [{ nope: 1 }] } } })]) {
      assert.equal(probeOutcomes(parseRunResult(raw)), null, raw);
    }
  });

  it('once: 後始末は 1 回だけ実行され、並行に呼んでも同じ結果を返す', async () => {
    let runs = 0;
    const cleanup = once(async () => {
      runs += 1;
      await new Promise((r) => setTimeout(r, 10));
      return 'done';
    });
    assert.deepEqual(await Promise.all([cleanup(), cleanup(), cleanup()]), ['done', 'done', 'done']);
    await cleanup();
    assert.equal(runs, 1);
  });
});

// ---------------------------------------------------------------------------
// スクリプト自体（偽の t3 で実際に走らせる）
// ---------------------------------------------------------------------------

/** 偽の `t3`（JS エントリ）。呼び出しごとに `{ args, t3env, pid }` を FAKE_T3_LOG に追記する。`signal` を受けるまでは `approve-dispatch` で待ち、受けたあとは running のまま。 */
const FAKE_T3 = `
import { appendFileSync, existsSync, mkdirSync, writeFileSync } from 'node:fs';
const args = process.argv.slice(2);
const t3env = Object.keys(process.env).filter((k) => k.startsWith('T3CODE_'));
appendFileSync(process.env.FAKE_T3_LOG, JSON.stringify({ args, t3env, pid: process.pid }) + '\\n');
const baseDir = args[args.indexOf('--base-dir') + 1];
const signaled = baseDir + '/fake-signaled';
if (args[0] === 'serve') {
  mkdirSync(baseDir + '/userdata', { recursive: true });
  writeFileSync(baseDir + '/userdata/server-runtime.json', JSON.stringify({ pid: process.pid }));
  // TERM を受けてもすぐには終わらない（終了を待たずに後始末すると、サーバーが残ったまま一時ディレクトリを消してしまう）
  process.on('SIGTERM', () => setTimeout(() => process.exit(0), 700));
  setInterval(() => {}, 1000);
} else if (args[0] === 'workflow') {
  const sub = args[1];
  if (sub === 'start') console.log(JSON.stringify({ run: { runId: 'run-fake' } }));
  else if (sub === 'show') console.log(JSON.stringify({ run: { runId: 'run-fake', status: existsSync(signaled) ? 'running' : 'waiting', detail: existsSync(signaled) ? null : 'approve-dispatch' } }));
  else if (sub === 'signal') { writeFileSync(signaled, '1'); console.log('Delivered.'); }
  else if (sub === 'store' || sub === 'list') console.log('[]');
}
`;

interface Spawned {
  code: Promise<number | null>;
  stdout: () => string;
  stderr: () => string;
  child: ReturnType<typeof spawn>;
}

function runE2e(env: NodeJS.ProcessEnv, args: string[]): Spawned {
  const child = spawn(process.execPath, [join(repoRoot, 'scripts', 'e2e-workflows.ts'), ...args], { env, stdio: ['ignore', 'pipe', 'pipe'] });
  let out = '';
  let err = '';
  child.stdout.on('data', (c: Buffer) => (out += c.toString()));
  child.stderr.on('data', (c: Buffer) => (err += c.toString()));
  const code = new Promise<number | null>((done) => child.once('close', (c) => done(c)));
  return { code, stdout: () => out, stderr: () => err, child };
}

const sleep = (ms: number): Promise<void> => new Promise((r) => setTimeout(r, ms));
async function until(predicate: () => boolean, label: string, timeoutMs = 60_000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (!predicate()) {
    if (Date.now() > deadline) throw new Error(`timeout waiting for ${label}`);
    await sleep(100);
  }
}
const isAlive = (pid: number): boolean => {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
};
const readLog = (log: string): Array<{ args: string[]; t3env: string[]; pid: number }> =>
  existsSync(log)
    ? readFileSync(log, 'utf8')
        .split('\n')
        .filter((l) => l !== '')
        .map((l) => JSON.parse(l) as { args: string[]; t3env: string[]; pid: number })
    : [];

/**
 * 正常終了まで進める偽の `t3`（JS エントリ）。`controller-call` シナリオが最後まで PASS できるよう、run の段階（`<baseDir>/fake-stage`）を持ち、
 * `signal` で進める: 0 = approve-dispatch 待ち → 1 = confirm-0 待ち（Controller の偽 DB にスロットを 1 つ置く）→ 2 = completed（スロット解放）。
 * `store set mochiya/config` で渡された `dbPath` を覚えておき、偽 Controller の DB を更新する（実 Workflow は動かさない）。
 * 呼び出しごとに `{ args, t3env, pid }` を FAKE_T3_LOG に追記する。`t3env` は大小文字を区別せず `T3CODE_*` を集める（Windows は環境変数名の大小文字を区別しない）。
 * パスは `node:path` の `join` で組み立てる（POSIX の `/` を前提にしない）。
 */
const FAKE_T3_COMPLETING = `
import { appendFileSync, existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
const args = process.argv.slice(2);
const t3env = Object.keys(process.env).filter((k) => k.toUpperCase().startsWith('T3CODE_'));
appendFileSync(process.env.FAKE_T3_LOG, JSON.stringify({ args, t3env, pid: process.pid }) + '\\n');
const baseDir = args[args.indexOf('--base-dir') + 1];
const stageFile = join(baseDir, 'fake-stage');
const dbPathFile = join(baseDir, 'fake-db-path');
const stage = () => (existsSync(stageFile) ? Number(readFileSync(stageFile, 'utf8')) : 0);
const updateDb = (change) => {
  const dbPath = readFileSync(dbPathFile, 'utf8');
  const db = JSON.parse(readFileSync(dbPath, 'utf8'));
  change(db);
  writeFileSync(dbPath, JSON.stringify(db));
};
if (args[0] === 'serve') {
  mkdirSync(join(baseDir, 'userdata'), { recursive: true });
  writeFileSync(join(baseDir, 'userdata', 'server-runtime.json'), JSON.stringify({ pid: process.pid }));
  process.on('SIGTERM', () => setTimeout(() => process.exit(0), 300));
  setInterval(() => {}, 1000);
} else if (args[0] === 'workflow') {
  const sub = args[1];
  if (sub === 'start') console.log(JSON.stringify({ run: { runId: 'run-fake' } }));
  else if (sub === 'show') {
    const run = [
      { runId: 'run-fake', status: 'waiting', detail: 'approve-dispatch' },
      { runId: 'run-fake', status: 'waiting', detail: 'confirm-0' },
      { runId: 'run-fake', status: 'completed', detail: null, result: { tasks: [{ index: 0, dispatch: 'launched', completion: 'settled' }] } },
    ][stage()];
    console.log(JSON.stringify({ run }));
  } else if (sub === 'signal') {
    const wait = args[args.indexOf('--wait') + 1];
    if (wait === 'approve-dispatch') {
      updateDb((db) => { db.held = ['run-fake-controller']; db.runs['run-fake-controller'] = {}; });
      writeFileSync(stageFile, '1');
    } else if (wait === 'confirm-0') {
      updateDb((db) => { db.held = []; });
      writeFileSync(stageFile, '2');
    }
    console.log('Delivered.');
  } else if (sub === 'store' && args[2] === 'set') {
    writeFileSync(dbPathFile, JSON.parse(args[4]).dbPath);
  } else if (sub === 'store' && args[2] === 'list') {
    console.log(JSON.stringify(stage() === 0 ? [] : [{ key: 'mochiya/leases/run-fake/0', value: { state: stage() === 1 ? 'held' : 'settled' } }]));
  } else if (sub === 'list') console.log('[]');
}
`;

/** 一時ディレクトリの場所を `tmp` にする環境変数（POSIX は TMPDIR、Windows は TEMP / TMP）。 */
const tmpdirEnv = (tmp: string): NodeJS.ProcessEnv => ({ TMPDIR: tmp, TEMP: tmp, TMP: tmp });
/** 一時ディレクトリに E2E の残骸（`mochiya-e2e-wf-*`）が無いこと。 */
const e2eLeftovers = (tmp: string): string[] => readdirSync(tmp).filter((n) => n.startsWith('mochiya-e2e-wf-'));

describe('AO-011 E2E スクリプト（偽の t3）: 環境の隔離・後始末・起動失敗（R1-4 / R1-9）', () => {
  it('正常終了（SIGINT なし）: 親が T3CODE_*（大小文字混在を含む）を持っていても T3 へのすべての呼び出しに渡らない。サーバーを止め、一時ディレクトリを消す', async () => {
    const tmp = tempDir('tmpdir');
    const bin = join(tempDir('bin'), 't3-fake-completing.mjs');
    writeFileSync(bin, FAKE_T3_COMPLETING);
    const log = join(tempDir('log'), 'calls.jsonl');
    const parent: NodeJS.ProcessEnv = {
      ...process.env,
      ...tmpdirEnv(tmp),
      FAKE_T3_LOG: log,
      T3CODE_THREAD_ID: 'polluted-thread',
      T3CODE_HOME: '/live/home',
      T3CODE_WORKFLOWS: '1',
      T3Code_Home: '/live/home-mixed',
      t3code_thread_id: 'polluted-lower',
      // 大文字版と重複しない混在表記（Windows で大文字版へ統合されず、それ自体が子へ渡らないことを確かめる。独立レビュー R1-2）
      T3Code_MixedProbe: 'polluted-mixed-only',
    };
    // 前提: 大小文字混在・小文字の名前が親の環境に実在する（POSIX では大小文字を区別するので別の変数として残る。Windows では統合されるが、いずれも T3CODE_* と判定される）
    assert.ok(Object.keys(parent).some((k) => k !== 'T3CODE_HOME' && k.toUpperCase() === 'T3CODE_HOME'), '大小文字違いの T3CODE_HOME を親が持つ');
    const e2e = runE2e(parent, ['--i-understand-isolated', '--t3-bin', bin, '--port', String(20_000 + Math.floor(Math.random() * 20_000)), '--scenario', 'controller-call']);
    try {
      assert.equal(await e2e.code, 0, `${e2e.stdout()}\n${e2e.stderr()}`);
      assert.match(e2e.stdout(), /PASS run run-fake completed, slot settled/, e2e.stdout());
      assert.match(e2e.stdout(), /1\/1 scenarios passed/);
      const homeLine = /isolated T3 home: (.+) \(port/.exec(e2e.stdout());
      assert.ok(homeLine, e2e.stdout());
      const baseDir = homeLine[1] as string;
      assert.equal(existsSync(baseDir), false, '正常終了でも一時ディレクトリを削除する');
      assert.deepEqual(e2eLeftovers(tmp), [], 'tmpdir に残骸がない');

      const calls = readLog(log);
      const serverPid = calls.find((c) => c.args[0] === 'serve')?.pid as number;
      assert.equal(isAlive(serverPid), false, 'サーバーを止めて終了を待ってから終わる');
      for (const verb of ['serve', 'list', 'store', 'start', 'show', 'signal']) assert.ok(calls.some((c) => c.args.includes(verb)), `${verb} の呼び出しがある`);
      for (const c of calls) assert.deepEqual(c.t3env, [], `T3CODE_* が ${c.args.slice(0, 2).join(' ')} に渡っている`);
    } finally {
      e2e.child.kill('SIGKILL');
    }
  });

  // Windows の child.kill('SIGINT') は POSIX のシグナル配送ではなく強制終了になり、ハンドラが走らないため対象外にする
  it('SIGINT でサーバーを止め、終了を待ち、一時ディレクトリを消す（POSIX のみ）', { skip: process.platform === 'win32' }, async () => {
    const tmp = tempDir('tmpdir');
    const bin = join(tempDir('bin'), 't3-fake.mjs');
    writeFileSync(bin, FAKE_T3);
    const log = join(tempDir('log'), 'calls.jsonl');
    const port = String(20_000 + Math.floor(Math.random() * 20_000));
    const e2e = runE2e({ ...process.env, ...tmpdirEnv(tmp), FAKE_T3_LOG: log }, ['--i-understand-isolated', '--t3-bin', bin, '--port', port, '--scenario', 'controller-call']);
    try {
      // ガード付き signal を送り、その後の事後確認（show）まで進んだら中断する（シナリオは次の質問を待ってブロックしている）
      await until(() => {
        const calls = readLog(log);
        const i = calls.findIndex((c) => c.args.includes('signal'));
        return i >= 0 && calls.slice(i + 1).some((c) => c.args.includes('show'));
      }, 'guarded signal and post-check');
      const homeLine = /isolated T3 home: (.+) \(port/.exec(e2e.stdout());
      assert.ok(homeLine, e2e.stdout());
      const baseDir = homeLine[1] as string;
      assert.ok(existsSync(baseDir));
      const serverPid = readLog(log).find((c) => c.args[0] === 'serve')?.pid as number;
      assert.ok(isAlive(serverPid), '偽サーバーが起動している');

      e2e.child.kill('SIGINT');
      assert.equal(await e2e.code, 130, e2e.stderr());
      assert.equal(existsSync(baseDir), false, 'SIGINT でも一時ディレクトリを削除する');
      assert.equal(isAlive(serverPid), false, 'サーバーを止めて終了を待ってから終わる');
      assert.deepEqual(e2eLeftovers(tmp), [], 'tmpdir に残骸がない');
    } finally {
      e2e.child.kill('SIGKILL');
    }
  });

  it('サーバーを起動できない（実行権限が無い）とき、未処理の error イベントで落ちず、固定の案内で終了し、一時ディレクトリを消す', { skip: process.platform === 'win32' || process.getuid?.() === 0 }, async () => {
    const tmp = tempDir('tmpdir');
    const bin = join(tempDir('bin'), 't3-noexec');
    writeFileSync(bin, '#!/bin/sh\nexit 0\n');
    chmodSync(bin, 0o644);
    const e2e = runE2e({ ...process.env, ...tmpdirEnv(tmp) }, ['--i-understand-isolated', '--t3-bin', bin, '--port', String(20_000 + Math.floor(Math.random() * 20_000))]);
    const code = await e2e.code;
    assert.equal(code, 2, `${e2e.stdout()}\n${e2e.stderr()}`);
    assert.match(e2e.stderr(), /T3 サーバーを起動できません（EACCES）/);
    assert.ok(!e2e.stderr().includes('Unhandled') && !e2e.stderr().includes('at '), '未処理例外のスタックトレースが出ていない');
    assert.deepEqual(e2eLeftovers(tmp), [], '起動失敗でも一時ディレクトリを残さない');
  });

  it('--i-understand-isolated が無ければ何もせず終了コード 2（一時ディレクトリも作らない）', async () => {
    const tmp = tempDir('tmpdir');
    const e2e = runE2e({ ...process.env, ...tmpdirEnv(tmp) }, ['--t3-bin', '/nonexistent/t3']);
    assert.equal(await e2e.code, 2);
    assert.deepEqual(readdirSync(tmp), []);
  });
});
