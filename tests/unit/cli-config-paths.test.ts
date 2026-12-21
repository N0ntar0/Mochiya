/**
 * CLI の設定パスの解決（`--repo` / `--policy` / `--models` の既定値）
 *
 * - T3 Code は MCP を開いているプロジェクトのフォルダで起動するため、Mochiya 以外の cwd から
 *   `--repo` なしで起動しても、Mochiya 本体の `config/` を読めること
 * - 明示した `--policy` / `--models` は cwd 基準で優先され、cwd に `config/` があればそちらを使うこと（従来どおり）
 * - 見つからないときは stderr に 1 行（探したパスと指定方法）だけを出し、stdout には何も出さないこと
 *
 * 実 LLM・ホーム配下には触れない（一時ディレクトリのみ）。
 * 実行: node --test tests/unit/cli-config-paths.test.ts
 */
import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { after, describe, it } from 'node:test';
import { fileURLToPath } from 'node:url';
import { resolveCliConfigPaths, runCli } from '../../src/cli/index.ts';
import type { CliRuntimeOptions, CliWriter } from '../../src/cli/index.ts';

const mochiyaRoot = resolve(dirname(fileURLToPath(import.meta.url)), '..', '..');
const tempRoot = mkdtempSync(join(tmpdir(), 'mochiya cli config paths '));
after(() => rmSync(tempRoot, { recursive: true, force: true }));

class Capture implements CliWriter {
  text = '';
  write(chunk: string): boolean {
    this.text += chunk;
    return true;
  }
}

const NONE = { repo: null, policy: null, models: null };

describe('resolveCliConfigPaths', () => {
  it('Mochiya 以外の cwd で --repo なしなら、Mochiya 本体の config/ を指す（repoRoot は cwd のまま）', () => {
    const cwd = mkdtempSync(join(tempRoot, 'outside-'));
    const paths = resolveCliConfigPaths(NONE, cwd);
    assert.equal(paths.policyPath, join(mochiyaRoot, 'config', 'policies.yaml'));
    assert.equal(paths.modelsPath, join(mochiyaRoot, 'config', 'models.example.yaml'));
    assert.equal(paths.repoRoot, cwd);
  });

  it('明示した --policy / --models は cwd 基準で優先される', () => {
    const cwd = mkdtempSync(join(tempRoot, 'explicit-'));
    const paths = resolveCliConfigPaths({ repo: null, policy: 'p.yaml', models: 'sub/m.yaml' }, cwd);
    assert.equal(paths.policyPath, join(cwd, 'p.yaml'));
    assert.equal(paths.modelsPath, join(cwd, 'sub', 'm.yaml'));
  });

  it('cwd（または --repo）に config/ があればそちらを使う', () => {
    const cwd = mkdtempSync(join(tempRoot, 'local-'));
    mkdirSync(join(cwd, 'proj', 'config'), { recursive: true });
    writeFileSync(join(cwd, 'proj', 'config', 'policies.yaml'), '');
    const paths = resolveCliConfigPaths({ repo: 'proj', policy: null, models: null }, cwd);
    assert.equal(paths.repoRoot, join(cwd, 'proj'));
    assert.equal(paths.policyPath, join(cwd, 'proj', 'config', 'policies.yaml'));
    assert.equal(paths.modelsPath, join(mochiyaRoot, 'config', 'models.example.yaml'));
  });

  it('Mochiya の cwd からは従来どおり <repo>/config/ を指す', () => {
    const paths = resolveCliConfigPaths(NONE, mochiyaRoot);
    assert.equal(paths.policyPath, join(mochiyaRoot, 'config', 'policies.yaml'));
    assert.equal(paths.modelsPath, join(mochiyaRoot, 'config', 'models.example.yaml'));
  });
});

describe('runCli の設定解決', () => {
  it('Mochiya 以外の cwd から mcp を起動すると、ランタイムに Mochiya の設定パスが渡る', async () => {
    const cwd = mkdtempSync(join(tempRoot, 'mcp-'));
    let captured: CliRuntimeOptions | null = null;
    const stderr = new Capture();
    const code = await runCli(['mcp'], {
      cwd,
      stderr,
      stdout: new Capture(),
      createRuntime: (options) => {
        captured = options;
        throw new Error('stop-after-capture');
      },
    });
    assert.equal(code, 1);
    assert.ok(captured !== null);
    const options = captured as CliRuntimeOptions;
    assert.equal(options.policyPath, join(mochiyaRoot, 'config', 'policies.yaml'));
    assert.equal(options.modelsPath, join(mochiyaRoot, 'config', 'models.example.yaml'));
    assert.equal(options.repoRoot, cwd);
  });

  it('既定の設定が見つからないときは stderr に 1 行で報告し、stdout には何も出さない（終了コード 2）', async () => {
    const cwd = mkdtempSync(join(tempRoot, 'missing-'));
    const emptyToolRoot = mkdtempSync(join(tempRoot, 'empty-tool-'));
    const stdout = new Capture();
    const stderr = new Capture();
    let created = false;
    const code = await runCli(['mcp'], {
      cwd,
      toolRoot: emptyToolRoot,
      stdout,
      stderr,
      createRuntime: () => {
        created = true;
        throw new Error('must not be called');
      },
    });
    assert.equal(code, 2);
    assert.equal(created, false);
    assert.equal(stdout.text, '');
    const lines = stderr.text.split('\n').filter((line) => line !== '');
    assert.equal(lines.length, 1);
    assert.match(lines[0] as string, /^mochiya: config file not found: .*policies\.yaml \(specify --policy <file>, or --repo <dir> containing config\/\)$/);
  });

  it('stats はモデル設定が無くても既定の存在確認で止まらない（ポリシーだけを確認する）', async () => {
    const cwd = mkdtempSync(join(tempRoot, 'stats-'));
    const toolRoot = mkdtempSync(join(tempRoot, 'policy-only-tool-'));
    mkdirSync(join(toolRoot, 'config'));
    writeFileSync(join(toolRoot, 'config', 'policies.yaml'), '');
    let captured: CliRuntimeOptions | null = null;
    const stderr = new Capture();
    const code = await runCli(['stats', '--json', '--db', ':memory:'], {
      cwd,
      toolRoot,
      stderr,
      stdout: new Capture(),
      createRuntime: (options) => {
        captured = options;
        throw new Error('stop-after-capture');
      },
    });
    assert.equal(code, 1, stderr.text);
    assert.doesNotMatch(stderr.text, /config file not found/);
    assert.equal((captured as CliRuntimeOptions | null)?.readOnly, true);
  });

  it('見つからないパスに改行が入っていても、stderr は 1 行に収まる', async () => {
    const cwd = mkdtempSync(join(tempRoot, 'newline-'));
    const toolRoot = join(mkdtempSync(join(tempRoot, 'nl-')), 'a\nb');
    const stderr = new Capture();
    const code = await runCli(['mcp'], { cwd, toolRoot, stderr, stdout: new Capture() });
    assert.equal(code, 2);
    assert.equal(stderr.text.split('\n').filter((line) => line !== '').length, 1);
    assert.match(stderr.text, /a\\nb/);
  });
});
