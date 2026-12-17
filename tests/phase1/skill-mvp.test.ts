/**
 * AO-006 Phase 1 Skill MVP 検証テスト（node:test / 外部依存なし）
 *
 * 実行: node --test tests/phase1/skill-mvp.test.ts
 *
 * 検証対象: 同期スクリプト、SKILL.md と openai.yaml、設定テンプレート、日本語マニュアル、
 * 配布物に個人情報・秘密情報・実機の絶対パスが含まれないこと。
 */
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import {
  cpSync,
  existsSync,
  linkSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir, userInfo } from 'node:os';
import { dirname, join, resolve, sep } from 'node:path';
import { after, describe, it } from 'node:test';
import { fileURLToPath } from 'node:url';

const repoRoot = resolve(dirname(fileURLToPath(import.meta.url)), '..', '..');
/** 内容検査用に改行を LF へ正規化して読む（Windows CRLF 環境でも一致させる。バイト一致検査は別途 readFileSync で行う）。 */
const read = (...parts: string[]): string => readFileSync(join(repoRoot, ...parts), 'utf8').replace(/\r\n/g, '\n');

const SKILL_PATH = ['skills', 'mochiya', 'SKILL.md'];
const OPENAI_PATH = ['skills', 'mochiya', 'agents', 'openai.yaml'];
const MIRRORS = [
  ['.agents', 'skills', 'mochiya'],
  ['.claude', 'skills', 'mochiya'],
];

/** ディレクトリ配下のファイルを相対パス（`/` 区切り）で昇順に列挙する。 */
function listFiles(dir: string): string[] {
  const out: string[] = [];
  const walk = (current: string): void => {
    for (const entry of readdirSync(current, { withFileTypes: true })) {
      const full = join(current, entry.name);
      if (entry.isDirectory()) walk(full);
      else out.push(full.slice(dir.length + 1).split(sep).join('/'));
    }
  };
  walk(dir);
  return out.sort();
}

/** 同期スクリプトを、指定ルート直下の scripts/ から実行する。 */
function runSync(root: string, ...args: string[]) {
  return spawnSync(process.execPath, [join(root, 'scripts', 'sync-skills.ts'), ...args], {
    cwd: root,
    encoding: 'utf8',
  });
}

/** `---` で囲まれた frontmatter を取り出す。 */
function frontmatter(text: string): string {
  const match = /^---\r?\n([\s\S]*?)\r?\n---\r?\n/.exec(text);
  assert.ok(match && match[1] !== undefined, 'frontmatter (--- ... ---) が先頭にあること');
  return match[1];
}

describe('1. 同期スクリプト', () => {
  const tempRoots: string[] = [];
  after(() => {
    for (const dir of tempRoots) rmSync(dir, { recursive: true, force: true });
  });

  it('リポジトリで --check が成功する (exit 0)', () => {
    const result = runSync(repoRoot, '--check');
    assert.equal(result.status, 0, `${result.stdout}${result.stderr}`);
  });

  it('不明な引数は拒否する', () => {
    const result = runSync(repoRoot, '--unknown');
    assert.equal(result.status, 1);
  });

  it('空白を含むパスで同期でき、ドリフトを検出し、再同期で復旧する', () => {
    const root = mkdtempSync(join(tmpdir(), 'mochiya sync test '));
    tempRoots.push(root);
    assert.ok(root.includes(' '), '一時ディレクトリのパスに空白が含まれること');

    mkdirSync(join(root, 'scripts'), { recursive: true });
    cpSync(join(repoRoot, 'scripts', 'sync-skills.ts'), join(root, 'scripts', 'sync-skills.ts'));
    cpSync(join(repoRoot, 'skills'), join(root, 'skills'), { recursive: true });

    // 同期前は配置先がないため --check は失敗する
    assert.equal(runSync(root, '--check').status, 1);

    const synced = runSync(root);
    assert.equal(synced.status, 0, synced.stderr);
    for (const mirror of MIRRORS) assert.ok(existsSync(join(root, ...mirror, 'SKILL.md')));
    assert.equal(runSync(root, '--check').status, 0);

    // 内容差
    const claudeSkill = join(root, '.claude', 'skills', 'mochiya', 'SKILL.md');
    writeFileSync(claudeSkill, `${readFileSync(claudeSkill, 'utf8')}\n<!-- drift -->\n`);
    const differing = runSync(root, '--check');
    assert.equal(differing.status, 1);
    assert.match(differing.stderr, /内容差/);
    assert.match(differing.stderr, /node scripts\/sync-skills\.ts/);

    // 余分なファイル
    writeFileSync(join(root, '.agents', 'skills', 'mochiya', 'stale.md'), 'stale');
    const extra = runSync(root, '--check');
    assert.equal(extra.status, 1);
    assert.match(extra.stderr, /余分: stale\.md/);

    // 欠落
    rmSync(join(root, '.agents', 'skills', 'mochiya', 'agents', 'openai.yaml'));
    const missing = runSync(root, '--check');
    assert.equal(missing.status, 1);
    assert.match(missing.stderr, /欠落: agents\/openai\.yaml/);

    // 再同期で正本へ復旧し、余分なファイルは削除される
    assert.equal(runSync(root).status, 0);
    assert.equal(runSync(root, '--check').status, 0);
    const source = listFiles(join(root, 'skills', 'mochiya'));
    for (const mirror of MIRRORS) assert.deepEqual(listFiles(join(root, ...mirror)), source);
  });

  it('同期は正本の外側（ホーム配下のグローバル設定）を参照・変更しない', () => {
    const script = read('scripts', 'sync-skills.ts');
    // ホーム配下を示す文字列は、説明コメント以外のコードに現れないこと
    const code = script.replace(/\/\*[\s\S]*?\*\//g, '').replace(/^\s*\/\/.*$/gm, '');
    for (const forbidden of ['homedir', 'os.homedir', "'~'", '.codex', '.gemini', '.t3', 'process.env.HOME', 'USERPROFILE']) {
      assert.ok(!code.includes(forbidden), `同期スクリプトのコードに ${forbidden} が含まれる`);
    }
    assert.ok(!/symlinkSync|linkSync/.test(code), 'シンボリックリンクを作らないこと');
    assert.ok(!/from '(?!node:)/.test(code), 'node: 組み込み以外を import しないこと');
  });

  it('正本の親シンボリックリンクおよび配置先のハードリンクを拒否する (M6)', () => {
    const outer = mkdtempSync(join(tmpdir(), 'mochiya-link-guard-'));
    tempRoots.push(outer);
    const outsideSkills = join(outer, 'outside-skills');
    cpSync(join(repoRoot, 'skills'), outsideSkills, { recursive: true });

    // ケース A: 正本親ディレクトリ skills/ が外部へのシンボリックリンク
    const rootSym = join(outer, 'repo-sym');
    mkdirSync(join(rootSym, 'scripts'), { recursive: true });
    cpSync(join(repoRoot, 'scripts', 'sync-skills.ts'), join(rootSym, 'scripts', 'sync-skills.ts'));
    symlinkSync(outsideSkills, join(rootSym, 'skills'));
    const symCheck = runSync(rootSym, '--check');
    assert.equal(symCheck.status, 1, '正本親シンボリックリンクは拒否されるべき');
    assert.match(symCheck.stderr, /シンボリックリンク/);

    // ケース B: 配置先ファイルがリポジトリ外ファイルへのハードリンク
    const rootHard = join(outer, 'repo-hard');
    mkdirSync(join(rootHard, 'scripts'), { recursive: true });
    cpSync(join(repoRoot, 'scripts', 'sync-skills.ts'), join(rootHard, 'scripts', 'sync-skills.ts'));
    cpSync(join(repoRoot, 'skills'), join(rootHard, 'skills'), { recursive: true });
    assert.equal(runSync(rootHard).status, 0);
    const outsideFile = join(outer, 'outside-target.md');
    writeFileSync(outsideFile, 'outside content\n');
    const targetSkill = join(rootHard, '.claude', 'skills', 'mochiya', 'SKILL.md');
    rmSync(targetSkill);
    linkSync(outsideFile, targetSkill);
    const hardRes = runSync(rootHard);
    assert.equal(hardRes.status, 1, 'ハードリンク配置先は拒否されるべき');
    assert.match(hardRes.stderr, /ハードリンク/);
    assert.equal(readFileSync(outsideFile, 'utf8'), 'outside content\n', '外部ファイルが上書きされていないこと');
  });
});

describe('2. SKILL.md / openai.yaml と配置先の同一性', () => {
  it('SKILL.md の frontmatter が正しい', () => {
    const fm = frontmatter(read(...SKILL_PATH));
    assert.match(fm, /^name: mochiya$/m);
    assert.match(fm, /^disable-model-invocation: true$/m);
    assert.match(fm, /^description: >-$/m);
    assert.ok(fm.includes('$mochiya'));
    for (const modifier of ['plan', 'review', 'economy', 'quality']) assert.ok(fm.includes(modifier));
  });

  it('openai.yaml が暗黙起動を禁止している', () => {
    assert.match(read(...OPENAI_PATH), /^policy:\n {2}allow_implicit_invocation: false\n?$/);
  });

  it('SKILL.md は簡潔（150〜400 行）', () => {
    const lines = read(...SKILL_PATH).split('\n').length;
    assert.ok(lines >= 150 && lines <= 400, `行数: ${lines}`);
  });

  it('.agents と .claude の配置がバイト一致し、余分・欠落がない', () => {
    const sourceDir = join(repoRoot, 'skills', 'mochiya');
    const sourceFiles = listFiles(sourceDir);
    assert.deepEqual(sourceFiles, ['SKILL.md', 'agents/openai.yaml']);
    for (const mirror of MIRRORS) {
      const dir = join(repoRoot, ...mirror);
      assert.deepEqual(listFiles(dir), sourceFiles, `${mirror.join('/')} のファイル構成`);
      for (const file of sourceFiles) {
        assert.ok(
          readFileSync(join(sourceDir, file)).equals(readFileSync(join(dir, file))),
          `${mirror.join('/')}/${file} が正本とバイト一致`,
        );
      }
    }
  });
});

describe('3. SKILL.md の必須ガードレール', () => {
  const skill = read(...SKILL_PATH);
  const has = (...needles: string[]): void => {
    for (const needle of needles) assert.ok(skill.includes(needle), `SKILL.md に「${needle}」がない`);
  };

  it('助言モードの明示を出力の 1 行目に義務づけている', () => {
    has('全出力の 1 行目', '【Mochiya Phase 1 = 助言のみ】', '予算予約・並列上限・スコープ・再委譲禁止のプログラム強制は未実装');
  });

  it('明示起動と 4 つの修飾子、複数指定時の扱いを定めている', () => {
    has('$mochiya <指示>', '$mochiya plan', '$mochiya review', '$mochiya economy', '$mochiya quality');
    has('複数指定', '`plan` に倒す');
    has('緩めない');
  });

  it('タスク分析の軸と段階分析を定めている', () => {
    has('complexity', 'implementationLoad', '混同しない', 'kind', 'risk', 'scope', 'separability', 'ambiguity');
    has('requiredCapabilities', 'acceptanceCriteria', 'estimatedDemand', '親の消費を必ず含める');
    has('リスク下限', 'S0', '分析サブエージェントを起動しない');
  });

  it('Mode A–E と Mode D 抑止コード（非免除）を定めている', () => {
    has('Mode A', 'Mode B', 'Mode C', 'Mode D', 'Mode E');
    has('**委譲しない**', '**分割しない**', '親の全履歴を渡さない', '隔離 worktree');
    for (const code of [
      'GIT_NOT_INITIALIZED',
      'DIRTY_BASE_REPO',
      'SHARED_LOCKFILE_EDIT',
      'SHARED_CONTRACT_EDIT',
      'OVERLAPPING_OWNERSHIP',
      'INSUFFICIENT_HEADROOM',
      'INTEGRATION_RISK_HIGH',
      'WORKTREE_UNAVAILABLE',
    ]) {
      has(code);
    }
    has('免除できない', 'G-PLAN', 'G-OPERATE', 'G-RESULT');
  });

  it('6 軸を独立に評価し、動的カタログとプロバイダー別の独立評価を要求している', () => {
    for (const axis of ['requiredCapabilities', 'modelId', 'providerInstanceId', 'usagePool', 'reasoningEffort', 'executionMode']) {
      has(axis);
    }
    has('accountPoolId', 'modelScopedPoolIds[]', 'orchestrator_capabilities', 'ハードコード禁止');
    has('`effort`', '`reasoningEffort`', '`thought_level`', 'claudeAgent', 'antigravity');
    has('完全に独立');
  });

  it('ハードフィルタ: 課金・使用枠・並列', () => {
    has('allowPaidApi: false', '`paid-api` と `unknown` の両方を除外', 'モデル名・表示名・プロバイダー名は契約内課金の証拠にならない');
    has('全ウィンドウ', '安全バッファ 10%', '`maxChildConcurrency`', 'レビュアーを含む', '`permissions.delegate: false`');
  });

  it('使用量不明・プラン縮小時に 100% と見なさない', () => {
    has('100% や無制限と決して見なさず', '推測も補間もしない', '100% とは扱いません');
    has('plan-change-pending', '新しい観測を取り直す', '新規割当を止め', 'PAUSED');
  });

  it('親モデル切替のデッドロック回避手順を定めている', () => {
    has('t3_thread_configure', 't3_thread_send', 't3_thread_wait', '自分自身が動いているスレッドに対して');
    has('delegate_task', 'チェックポイント', 'ターンを終え');
  });

  it('委譲・検証・独立レビューの規則を定めている', () => {
    has('delegate: false', 'task-packet.template.yaml', '秘密');
    has('`not-run`', 'PASS にしない', '差分');
    has('reviewIndependence', '`independent`', '`non-independent`', '`unreviewed`');
  });

  it('簡潔な選定理由の出力テンプレート（5–8 行）を含む', () => {
    has('5–8 行', 'providerInstanceId>::<modelId>::<effort>', '課金:', '枠:', '除外:', '承認:');
  });

  it('モデル ID・契約名・個人情報をハードコードしていない', () => {
    assert.ok(!/claude-(opus|sonnet|haiku|fable)-\d/i.test(skill));
    assert.ok(!/gpt-\d|gemini-\d|\bo[134]-/i.test(skill));
  });
});

describe('4. 設定テンプレートの安全な既定値', () => {
  const policies = read('config', 'policies.yaml');
  const models = read('config', 'models.example.yaml');
  const packet = read('config', 'task-packet.template.yaml');

  it('policies.yaml', () => {
    assert.match(policies, /^policyVersion: 1$/m);
    assert.match(policies, /^allowPaidApi: false\b/m);
    assert.match(policies, /^maxChildConcurrency: 2\b/m);
    assert.match(policies, /^allowNestedDelegation: false\b/m);
    assert.match(policies, /^ {2}safetyBufferPercent: 10\b/m);
    assert.match(policies, /^ {2}maxAgeSeconds: 300\b/m);
    assert.match(policies, /^ {2}unknownAction: pause_or_manual\b/m);
    for (const key of ['quota:', 'modePolicy:', 'routing:', 'weightPresets:', 'review:', 'permissions:']) {
      assert.ok(policies.includes(key), `${key} がある`);
    }
    for (const preset of ['default', 'economy', 'quality']) assert.match(policies, new RegExp(`^ {4}${preset}: \\{`, 'm'));
    assert.match(policies, /^ {2}allowPush: false$/m);
    assert.match(policies, /^ {2}allowDeploy: false$/m);
    assert.match(policies, /^ {2}allowDestructive: false$/m);
    assert.match(policies, /independentFor: \[high, critical\]/);
    // 並列上限は 3 を超えない
    assert.ok(!/maxChildConcurrency: ([4-9]|\d{2,})/.test(policies));
  });

  it('weightPresets の重みが合計 1.0', () => {
    for (const preset of ['default', 'economy', 'quality']) {
      const line = new RegExp(`^ {4}${preset}: \\{(.+)\\}$`, 'm').exec(policies);
      assert.ok(line && line[1] !== undefined, `${preset} の行`);
      const total = [...line[1].matchAll(/:\s*([0-9.]+)/g)].reduce((sum, m) => sum + Number(m[1]), 0);
      assert.ok(Math.abs(total - 1) < 1e-9, `${preset} の合計 ${total}`);
    }
  });

  it('models.example.yaml は匿名の例で、4 つの独立プールを含む', () => {
    assert.match(models, /置換可能な例/);
    const pools = ['claude_max', 'chatgpt_plus', 'antigravity_gemini', 'antigravity_3p'];
    for (const id of pools) {
      assert.match(models, new RegExp(`- id: ${id}\\s+#[^\\n]*例[^\\n]*\\n\\s+example: true`), `${id} が例として明示されている`);
    }
    for (const key of ['bindings:', 'scopeAliases:', 'routes:', 'profiles:', 'estimatePriors:', 'preferences:']) {
      assert.ok(models.includes(key), `${key} がある`);
    }
    assert.match(models, /routes:\n {2}defaults: \{ allowedInvocations: \[interactive\] \}/);
    assert.match(models, /preferences:\n {2}prefer: \[\]/);
    // 同一系統モデルの別経路プロファイル（経路ごとに独立）
    assert.match(models, /modelId: "<model-id-a>"/);
    assert.match(models, /modelId: "<model-id-a-3p>"/);
    assert.match(models, /modelFamilyKey: "<family-a>"/);
    // プロファイルのモデル ID はすべて匿名のプレースホルダー
    const modelIds = [...models.matchAll(/^\s+modelId: (.+)$/gm)]
      .map((m) => m[1])
      .filter((v): v is string => v !== undefined);
    assert.ok(modelIds.length >= 2);
    for (const id of modelIds) assert.match(id, /^"<[a-z0-9-]+>"$/, `匿名プレースホルダーであること: ${id}`);
    // 契約優先順位をハードコードしない
    assert.ok(!/prefer: \[[^\]]+\]/.test(models));
  });

  it('task-packet.template.yaml', () => {
    assert.match(packet, /^schemaVersion: 1$/m);
    assert.match(packet, /^permissions:\n {2}delegate: false\n {2}deploy: false\n {2}push: false$/m);
    for (const key of ['allowedPaths:', 'readOnlyPaths:', 'excludedPaths:', 'acceptanceCriteria:', 'requiredChecks:', 'handoff:', 'decisions:', 'changedFiles:', 'testResults:', 'unresolved:']) {
      assert.ok(packet.includes(key), `${key} がある`);
    }
    assert.ok(!/delegate: true|deploy: true|push: true/.test(packet));
  });
});

describe('5. マニュアルと配布衛生', () => {
  const manual = read('docs', 'manual', 'phase1-skill-guide.md');

  it('必須セクションをすべて含む', () => {
    for (const heading of [
      '## 1. Phase 1 でできること / できないこと',
      '## 2. セットアップ手順',
      '## 3. 起動構文とプロバイダー互換表',
      '## 4. モード修飾子の使い方',
      '## 5. 設定ファイルのカスタマイズ',
      '## 6. よくある運用シーン',
      '## 7. Phase 2 へ持ち越す機能',
    ]) {
      assert.ok(manual.includes(heading), `見出し「${heading}」がない`);
    }
  });

  it('主要な要点を含む', () => {
    for (const needle of [
      '助言のみ',
      '送信**前**の自動モデル切替',
      'WSL2 は必須ではありません',
      'node scripts/sync-skills.ts',
      '--check',
      '**Restart agent session**',
      'グローバル設定は変更しません',
      '`$mochiya`',
      '`:mochiya`',
      '/mochiya',
      'disable-model-invocation',
      'agents/openai.yaml',
      '.agents/skills',
      '.claude/skills',
      '`plan`',
      '`review`',
      '`economy`',
      '`quality`',
      'models.example.yaml',
      'policies.yaml',
      'claude_max',
      'chatgpt_plus',
      'antigravity_gemini',
      'antigravity_3p',
      'GIT_NOT_INITIALIZED',
      'DIRTY_BASE_REPO',
      '100% とは扱いません',
      'デッドロック',
      '独立レビュー',
      'Controller',
      'SQLite',
      'MCP',
    ]) {
      assert.ok(manual.includes(needle), `マニュアルに「${needle}」がない`);
    }
  });

  /** 全配布・仕様文書（合成 fixture/テスト用ダミー値を含む poc/ テスト自身は別管理）。 */
  const distributed = (): { name: string; text: string }[] => {
    const fixedFiles = [
      SKILL_PATH,
      OPENAI_PATH,
      ['scripts', 'sync-skills.ts'],
      ['config', 'policies.yaml'],
      ['config', 'models.example.yaml'],
      ['config', 'task-packet.template.yaml'],
      ['docs', 'manual', 'phase1-skill-guide.md'],
      ['README.md'],
      ['ISSUE_BACKLOG.md'],
      ...MIRRORS.flatMap((m) => [[...m, 'SKILL.md'], [...m, 'agents', 'openai.yaml']]),
    ];
    const docDirs = [
      ['docs', 'specs'],
      ['docs', 'adr'],
      ['docs', 'research'],
    ];
    const extraFiles: string[][] = [];
    for (const d of docDirs) {
      const full = join(repoRoot, ...d);
      if (!existsSync(full)) continue;
      for (const f of listFiles(full)) extraFiles.push([...d, ...f.split('/')]);
    }
    return [...fixedFiles, ...extraFiles].map((parts) => ({ name: parts.join('/'), text: read(...parts) }));
  };

  it('個人情報・秘密情報・実機の絶対パスを含まない', () => {
    const patterns: [string, RegExp][] = [
      ['メールアドレス', /[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}/],
      ['UUID', /\b[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\b/i],
      ['Unix ホームの絶対パス', /\/(home|Users)\/[A-Za-z0-9._-]+/],
      ['Windows ユーザーの絶対パス', /[A-Za-z]:\\Users\\/],
      ['WSL マウントパス', /\/mnt\/[a-z]\/(?!\.\.\.)/],
      ['Bearer トークン', /Bearer\s+[A-Za-z0-9._-]{8,}/],
      ['API キー形式', /\b(sk|pk|ghp|gho|xox[bap])[-_][A-Za-z0-9_-]{16,}/],
      ['秘密鍵', /-----BEGIN [A-Z ]*PRIVATE KEY-----/],
      ['Zone.Identifier', /:Zone\.Identifier/],
    ];
    const username = userInfo().username;
    const genericUsernames = new Set(['runner', 'runneradmin', 'root', 'user', 'admin', 'administrator', 'ubuntu', 'node', 'docker']);
    const escapedUser = username.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    const userPathOrBoundaryRe = new RegExp(`(?:^|[/\\\\:@\\s"'\`])${escapedUser}(?:$|[/\\\\:\\s"'\`])`, 'i');
    for (const { name, text } of distributed()) {
      for (const [label, pattern] of patterns) {
        // `:Zone.Identifier` という文字自体は、同期除外ルールやバックログ/仕様の衛生方針記載として登場し得る
        // （実ファイル非存在は直後のテストで全ディレクトリに対して検証する）
        if (
          label === 'Zone.Identifier' &&
          (name === 'scripts/sync-skills.ts' ||
            name === 'ISSUE_BACKLOG.md' ||
            name.startsWith('docs/specs/') ||
            name.startsWith('docs/research/'))
        ) {
          continue;
        }
        assert.ok(!pattern.test(text), `${name} に ${label} が含まれる`);
      }
      if (username.length >= 4 && !genericUsernames.has(username.toLowerCase())) {
        assert.ok(!userPathOrBoundaryRe.test(text), `${name} に実行ユーザー名が含まれる`);
      }
    }
  });

  it('LOCAL_RUN.md を製品配布物（skills / config / scripts / manual）で参照・転載していない', () => {
    const productPrefixes = ['skills/', '.agents/', '.claude/', 'scripts/', 'config/', 'docs/manual/'];
    for (const { name, text } of distributed()) {
      if (!productPrefixes.some((p) => name.startsWith(p))) continue;
      assert.ok(!text.includes('LOCAL_RUN'), `${name} が LOCAL_RUN を参照している`);
    }
  });

  it('リポジトリ内に Zone.Identifier ファイルを含まない', () => {
    const roots = [['skills'], ['scripts'], ['config'], ['docs', 'manual'], ['tests'], ['.agents'], ['.claude']];
    for (const root of roots) {
      const dir = join(repoRoot, ...root);
      if (!existsSync(dir)) continue;
      for (const file of listFiles(dir)) assert.ok(!file.endsWith(':Zone.Identifier'), file);
    }
  });
});
