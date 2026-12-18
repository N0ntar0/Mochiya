/**
 * 設定ファイル検証スクリプト（Node.js 24 / `yaml` + `zod`）
 *
 * `config/policies.yaml` / `config/models.example.yaml` / `config/task-packet.template.yaml` を
 * YAML として読み込み、`src/core/contracts/schemas.ts` のスキーマで検証する。
 *
 * 使い方: node scripts/validate-config.ts
 * 終了コード: 0 = すべて PASS / 1 = いずれかが FAIL（Zod の issue をパス付きで出力）
 *
 * リポジトリルートは import.meta.url から求めるため、空白を含むパスでも Linux / Windows / macOS で動作する。
 */
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { ZodError } from 'zod';
import { safeIssuePath } from '../src/core/config/issue-path.ts';
import { ModelsConfigSchema, PolicyConfigSchema, TaskPacketTemplateSchema } from '../src/core/contracts/schemas.ts';
import { loadModelsConfig, loadPolicyConfig, loadTaskPacketTemplate } from '../src/core/config/loader.ts';

const repoRoot = resolve(dirname(fileURLToPath(import.meta.url)), '..');

interface Target {
  file: string;
  summarize: (path: string) => string;
  /** `summarize` が検証に使うルートスキーマ（issue パスの利用者キーを伏せるために辿る）。 */
  schema: object;
}

const targets: Target[] = [
  {
    file: join('config', 'policies.yaml'),
    schema: PolicyConfigSchema,
    summarize: (path) => {
      const policy = loadPolicyConfig(path);
      return `policyVersion ${policy.policyVersion}, maxChildConcurrency ${policy.maxChildConcurrency}, allowPaidApi ${policy.allowPaidApi}`;
    },
  },
  {
    file: join('config', 'models.example.yaml'),
    schema: ModelsConfigSchema,
    summarize: (path) => {
      const models = loadModelsConfig(path);
      return `${models.pools.length} pools, ${models.bindings.length} bindings, ${models.profiles.length} profiles`;
    },
  },
  {
    file: join('config', 'task-packet.template.yaml'),
    schema: TaskPacketTemplateSchema,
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
    if (error instanceof ZodError) {
      for (const issue of error.issues) {
        // `issue.message` は未知キー名や設定値（accountPoolId / modelId 等）を含みうるため、パスとコードだけを出す
        console.error(`  - ${safeIssuePath(issue.path, target.schema)}: ${issue.code}`);
      }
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
