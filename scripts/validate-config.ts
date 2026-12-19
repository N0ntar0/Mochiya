/**
 * 設定ファイル検証スクリプト（Node.js 24 / `yaml` + `zod`）
 *
 * `config/policies.yaml` / `config/models.example.yaml` / `config/task-packet.template.yaml` を
 * YAML として読み込み、`src/core/contracts/schemas.ts` のスキーマで検証する。
 *
 * 使い方: node scripts/validate-config.ts
 * 終了コード: 0 = すべて PASS / 1 = いずれかが FAIL（ローダーが安全化した issue を `パス: コード` で出力）
 *
 * リポジトリルートは import.meta.url から求めるため、空白を含むパスでも Linux / Windows / macOS で動作する。
 */
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { ZodError } from 'zod';
import { safeConfigIssuesOf } from '../src/core/config/config-error.ts';
import { summarizeError } from '../src/core/redaction/redact.ts';
import { loadModelsConfig, loadPolicyConfig, loadTaskPacketTemplate } from '../src/core/config/loader.ts';

const repoRoot = resolve(dirname(fileURLToPath(import.meta.url)), '..');

interface Target {
  file: string;
  summarize: (path: string) => string;
}

const targets: Target[] = [
  {
    file: join('config', 'policies.yaml'),
    summarize: (path) => {
      const policy = loadPolicyConfig(path);
      return `policyVersion ${policy.policyVersion}, maxChildConcurrency ${policy.maxChildConcurrency}, allowPaidApi ${policy.allowPaidApi}`;
    },
  },
  {
    file: join('config', 'models.example.yaml'),
    summarize: (path) => {
      const models = loadModelsConfig(path);
      return `${models.pools.length} pools, ${models.bindings.length} bindings, ${models.profiles.length} profiles`;
    },
  },
  {
    file: join('config', 'task-packet.template.yaml'),
    summarize: (path) => {
      const packet = loadTaskPacketTemplate(path);
      return `schemaVersion ${packet.schemaVersion}, permissions delegate=${packet.permissions.delegate} deploy=${packet.permissions.deploy} push=${packet.permissions.push}`;
    },
  },
];

let failed = 0;
for (const target of targets) {
  const fullPath = join(repoRoot, target.file);
  const label = target.file.split('\\').join('/');
  try {
    console.log(`PASS ${label} (${target.summarize(fullPath)})`);
  } catch (error) {
    failed += 1;
    console.error(`FAIL ${label}`);
    const issues = safeConfigIssuesOf(error);
    if (issues !== undefined) {
      for (const issue of issues) {
        // `issue.message` は未知キー名や設定値（accountPoolId / modelId 等）を含みうるため、ローダーが安全化したパスとコードだけを出す
        console.error(`  - ${issue.path}: ${issue.code}`);
      }
    } else if (error instanceof ZodError) {
      // ローダー以外から来たルートスキーマ不明の ZodError は、`message`（設定値を含む）を出さず数値の添字以外を全て `<key>` にする
      console.error(`  - ${summarizeError(error).message}`);
    } else {
      console.error(`  - ${error instanceof Error ? error.message : String(error)}`);
    }
  }
}

if (failed > 0) {
  console.error(`config validation failed: ${failed}/${targets.length} file(s)`);
  process.exit(1);
}
console.log(`config validation passed: ${targets.length}/${targets.length} file(s)`);
