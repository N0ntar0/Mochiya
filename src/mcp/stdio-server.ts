/**
 * Mochiya ローカル stdio MCP サーバー（AO-009 / 外部依存ゼロの JSON-RPC 2.0）。
 *
 * - 標準入出力だけで通信する。ネットワーク待受は一切しない。診断ログは伏せ字化して stderr だけへ書く。
 * - フレーミングは改行区切り JSON（NDJSON）と `Content-Length: N\r\n\r\n` ヘッダー形式の両方を受け付け、
 *   受信した形式で返答する。最大メッセージサイズを超える入力は読み捨てて安全なエラーを返す。
 * - `tools/call` は `MochiyaOrchestratorService.callTool` へ委ね、引数は Zod で厳格に検証する。
 *   結果は MCP の `content: [{ type: 'text' }]` と `structuredContent` の両方で返し、例外は `isError: true` と
 *   伏せ字化済みメッセージだけを返す（生のエラーオブジェクト・stderr を返さない）。
 * - `submit_catalog_snapshot`（AO-016）は `--live` 起動時（`catalogSubmission` 注入時）だけ `tools/list` に載せる。
 *   それ以外で呼ばれた場合は、構造化された拒否 `live-mode-required` を返す（既定の 10 ツールは変わらない）。
 */
import type { Readable, Writable } from 'node:stream';
import { redactText, redactValue, summarizeError } from '../core/redaction/redact.ts';
import { ENFORCEMENT_NOTICE, MOCHIYA_TOOL_NAMES, ToolInputError, UnknownToolError } from './service.ts';
import type { MochiyaToolName, MochiyaToolResult } from './service.ts';

export const MCP_PROTOCOL_VERSION = '2024-11-05';
export const MCP_SERVER_INFO = { name: 'mochiya', version: '0.1.0-alpha.0' } as const;

/** 既定の最大メッセージサイズ（バイト）。 */
const DEFAULT_MAX_MESSAGE_BYTES = 4 * 1024 * 1024;

/** ヘッダー部の最大長（`Content-Length` 形式で `\r\n\r\n` が来ないまま膨らむ入力を拒否する）。 */
const MAX_HEADER_BYTES = 8 * 1024;

/** サーバーが必要とするサービスの最小形（テストでの差し替えを容易にする）。 */
export interface McpToolService {
  callTool(name: string, args: unknown): Promise<MochiyaToolResult>;
}

/**
 * `submit_catalog_snapshot` の受け口（`--live` 起動時だけ注入される）。検証・保持は実装側が行い、
 * 戻り値は入力値を含まない構造化結果（`ok` / `reason` 等）でなければならない。
 */
export interface CatalogSubmissionPort {
  submit(args: unknown): Record<string, unknown> | Promise<Record<string, unknown>>;
}

export interface MochiyaStdioMcpServerOptions {
  service: McpToolService;
  /** 指定時（`--live`）だけ `submit_catalog_snapshot` を公開する。未指定なら構造化された拒否を返す。 */
  catalogSubmission?: CatalogSubmissionPort | null;
  input?: Readable;
  output?: Writable;
  /** 診断ログの出力先（既定 `process.stderr`）。伏せ字化した 1 行だけを書く。 */
  log?: { write(chunk: string): unknown } | null;
  maxMessageBytes?: number;
}

type Framing = 'ndjson' | 'content-length';

type JsonRpcId = string | number | null;

interface JsonRpcError {
  code: number;
  message: string;
  data?: unknown;
}

const ERR = {
  parse: -32700,
  invalidRequest: -32600,
  methodNotFound: -32601,
  invalidParams: -32602,
  internal: -32603,
  notInitialized: -32002,
} as const;

// ---------------------------------------------------------------------------
// ツール定義（description と JSON Schema）
// ---------------------------------------------------------------------------

const OUTSIDE = 'Mochiya MCP の外から T3 Code 等を直接呼び出した場合はプログラム強制の範囲外です。';

const identifier = { type: 'string', minLength: 1, maxLength: 200, pattern: '^[A-Za-z0-9][A-Za-z0-9._:-]*$' } as const;
const failureSignal = {
  type: 'object',
  additionalProperties: false,
  properties: {
    exitCode: { type: ['integer', 'null'] },
    status: { type: 'string', maxLength: 200 },
    errorCode: { type: 'string', maxLength: 200 },
    message: { type: 'string', maxLength: 8192, description: '分類にのみ使い、永続化・返却しない' },
    rateLimitResetAt: { type: ['string', 'null'], format: 'date-time' },
  },
} as const;
const routeKey = {
  type: 'object',
  additionalProperties: false,
  required: ['providerInstanceId', 'modelId', 'reasoningEffort'],
  properties: {
    providerInstanceId: { type: 'string', minLength: 1 },
    modelId: { type: 'string', minLength: 1 },
    reasoningEffort: { type: 'string', enum: ['low', 'medium', 'high', 'xhigh', 'max'] },
  },
} as const;

/** `--live` 起動時だけ有効なツール。`MOCHIYA_TOOL_NAMES`（既定の 10 ツール）には含めない。 */
export const SUBMIT_CATALOG_SNAPSHOT_TOOL_NAME = 'submit_catalog_snapshot';

export interface McpToolDefinition {
  name: MochiyaToolName | typeof SUBMIT_CATALOG_SNAPSHOT_TOOL_NAME;
  description: string;
  inputSchema: Record<string, unknown>;
}

export const MOCHIYA_TOOL_DEFINITIONS: readonly McpToolDefinition[] = [
  {
    name: 'get_capabilities',
    description: `利用可能なルート（モデル・推論強度の写像・カタログ版・runtimeMode・課金区分）と実行制約・ポリシー上限を返す。${OUTSIDE}`,
    inputSchema: { type: 'object', additionalProperties: false, properties: {} },
  },
  {
    name: 'get_quota_status',
    description: `正規化済みの使用量プール・窓・鮮度・信頼度・実効残量・保持中スロット数を返す。refresh: true で鮮度キャッシュに従い再取得する。残量不明を 100% とみなさない。${OUTSIDE}`,
    inputSchema: { type: 'object', additionalProperties: false, properties: { refresh: { type: 'boolean' } } },
  },
  {
    name: 'plan_task',
    description: `TaskAnalysis と実行環境から実行モードとルートを判定し、DecisionRecord を記録する。起動は一切しない。dryRun: true は実行用の計画を保持しない。outcome が selected の planId だけが dispatch_task で使える。${OUTSIDE}`,
    inputSchema: {
      type: 'object',
      additionalProperties: false,
      required: ['analysis', 'environment'],
      properties: {
        runId: identifier,
        modifier: { type: 'string', enum: ['default', 'plan', 'review', 'economy', 'quality'] },
        analysis: { type: 'object', description: 'AO-004 §7.1 TaskAnalysis（schemaVersion: 1）' },
        environment: { type: 'object', description: 'AO-004 §7.1 ExecutionEnvironment' },
        quotaHeadroomOk: { type: 'boolean' },
        planMetrics: { type: 'object' },
        task: {
          type: 'object',
          additionalProperties: false,
          properties: {
            invocation: { type: 'string', enum: ['interactive', 'unattended'] },
            minTier: { type: 'integer', minimum: 0, maximum: 4 },
            runtimeMode: { type: 'string' },
            requiredCapabilities: { type: 'array', items: { type: 'string' } },
          },
        },
        plans: { type: 'array', minItems: 1, items: { type: 'object', description: 'AO-005 §6.1 ExecutionPlanCandidate' } },
        requestedRouteId: { type: 'string' },
        weightPreset: { type: 'string' },
        refreshQuota: { type: 'boolean' },
        dryRun: { type: 'boolean' },
      },
    },
  },
  {
    name: 'dispatch_task',
    description:
      'plan_task で selected になった planId と冪等キーを受け、TaskPacket 検証・原子予約・起動クレーム・dispatch intent 記録を一体で行ってから子を起動する唯一の入口。' +
      '同一冪等キーは二重起動しない。応答喪失時は予約・スロットを保持して照合を待つ。実行先が希望と異なれば Run を停止し以降の委譲を拒否する。' +
      OUTSIDE,
    inputSchema: {
      type: 'object',
      additionalProperties: false,
      required: ['runId', 'taskId', 'planId', 'idempotencyKey', 'packet'],
      properties: {
        runId: identifier,
        taskId: identifier,
        planId: identifier,
        idempotencyKey: { type: 'string', minLength: 1, maxLength: 512, description: '生の値は永続化せずハッシュだけを記録する' },
        packet: { type: 'object', description: 'AO-004 §7.1 TaskPacket（permissions は delegate/deploy/push すべて false）' },
        stepId: { type: 'string' },
        isolation: { type: 'string', enum: ['worktree', 'none'] },
        workspaceRef: { anyOf: [identifier, { type: 'null' }] },
      },
    },
  },
  {
    name: 'get_run_status',
    description: `Run・Task・Attempt・DispatchIntent・予約・承認・決定ログ・チェックポイント・保持中スロットを伏せ字化して返す。${OUTSIDE}`,
    inputSchema: { type: 'object', additionalProperties: false, required: ['runId'], properties: { runId: identifier } },
  },
  {
    name: 'report_result',
    description: `検証証拠と外部終了確認の結果を受け、確認済みの終了だけを終端化して予約を精算・スロットを返却する。未確認の終了・生の出力は保存しない。${OUTSIDE}`,
    inputSchema: {
      type: 'object',
      additionalProperties: false,
      required: ['runId', 'taskId', 'attemptId', 'outcome', 'externalTerminationConfirmed'],
      properties: {
        runId: identifier,
        taskId: identifier,
        attemptId: identifier,
        outcome: { type: 'string', enum: ['completed', 'failed', 'cancelled'] },
        externalTerminationConfirmed: { type: 'boolean' },
        evidence: {
          type: 'object',
          additionalProperties: false,
          properties: {
            checks: {
              type: 'array',
              items: {
                type: 'object',
                additionalProperties: false,
                required: ['name', 'result'],
                properties: { name: { type: 'string' }, result: { type: 'string', enum: ['pass', 'fail', 'not-run'] } },
              },
            },
            reviewed: { type: 'boolean' },
            reviewIndependence: { type: 'string', enum: ['independent', 'non-independent'] },
            rework: { type: 'boolean' },
            apiListPriceUsd: { type: 'number', minimum: 0 },
          },
        },
        failure: failureSignal,
      },
    },
  },
  {
    name: 'replan_task',
    description: `失敗シグナルを保守的に分類し、累積リトライ上限を評価して REPLAN / PAUSED / FAILED 遷移とチェックポイントを記録する。起動はしない。${OUTSIDE}`,
    inputSchema: {
      type: 'object',
      additionalProperties: false,
      required: ['runId', 'taskId', 'attemptId', 'signal'],
      properties: {
        runId: identifier,
        taskId: identifier,
        attemptId: identifier,
        signal: failureSignal,
        externalTerminationConfirmed: { type: 'boolean' },
        internalRetryCount: { type: 'integer', minimum: 0 },
        nextRoute: routeKey,
      },
    },
  },
  {
    name: 'cancel_run',
    description: `未解決の起動意図を照合（可能なら取消）し、未起動の予約を解放して Run を CANCELLED にする。照合できない意図の予約・スロットは保持する。${OUTSIDE}`,
    inputSchema: {
      type: 'object',
      additionalProperties: false,
      required: ['runId'],
      properties: { runId: identifier, reason: { type: 'string', maxLength: 200 } },
    },
  },
  {
    name: 'get_model_statistics',
    description: `タスク種別（または計画）× ルート別の試行・成功・失敗・母数を集計する（statistics）。加えて、確定した試行の実績記録を「種別 × 複雑さの帯 × ルート」へ層別し、母数（sampleSize）・成功率の信頼区間（Wilson）・消費の平均/中央値/散らばり・フラグ（insufficient-sample / inseparable-consumption）を返す（strata）。サブスクの % ポイントと API 定価換算（USD）は混ぜない。母数不足と集計差分は明示する。${OUTSIDE}`,
    inputSchema: {
      type: 'object',
      additionalProperties: false,
      properties: {
        runId: identifier,
        groupBy: { type: 'string', enum: ['task-kind', 'plan'] },
        minSampleSize: { type: 'integer', minimum: 1, maximum: 1000 },
        kind: { type: 'string', enum: ['research', 'documentation', 'ui', 'feature', 'bugfix', 'refactor', 'migration', 'review', 'ops'] },
        routeId: { type: 'string', minLength: 1, maxLength: 400 },
        includePolicyHistory: { type: 'boolean' },
      },
    },
  },
  {
    name: 'assess_review',
    description: `独立レビューの指摘を「止める指摘」と「記録だけの指摘」に仕分け、accept / fix-and-rereview（修正差分だけ）/ escalate（上限到達。ユーザーに確認）を返す。レビューが終わるたびに、修正や再レビューの前に呼ぶ。round は変更（PR）単位の通算で、レビュアーやスレッドを替えても戻さない。保存・起動はしない。${OUTSIDE}`,
    inputSchema: {
      type: 'object',
      additionalProperties: false,
      required: ['round', 'findings'],
      properties: {
        round: { type: 'integer', minimum: 1, maximum: 1000 },
        findings: {
          type: 'array',
          maxItems: 200,
          items: {
            type: 'object',
            additionalProperties: false,
            required: ['id', 'severity', 'subject', 'impact'],
            properties: {
              id: { type: 'string', pattern: '^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$', description: '指摘の番号（例: R1-H1）。本文は渡さない' },
              severity: { type: 'string', enum: ['HIGH', 'MEDIUM', 'LOW'] },
              subject: { type: 'string', enum: ['product', 'verification', 'documentation'], description: 'verification はテスト・ファザーなどの検査側' },
              impact: {
                type: 'string',
                enum: ['regression', 'safety-violation', 'data-corruption', 'acceptance-unmet', 'ci-failure', 'other'],
                description: 'safety-violation は秘密値の漏れ、認証・課金・承認の迂回',
              },
              preExisting: { type: 'boolean', description: '変更前（基準コミット）からある問題か' },
            },
          },
        },
      },
    },
  },
];

/** `--live` 起動時だけ `tools/list` に含める。T3 の `orchestrator_capabilities` の出力を渡す唯一の経路。 */
export const SUBMIT_CATALOG_SNAPSHOT_TOOL_DEFINITION: McpToolDefinition = {
  name: SUBMIT_CATALOG_SNAPSHOT_TOOL_NAME,
  description:
    'T3 の orchestrator_capabilities の出力（providers[] を含むオブジェクト）をライブカタログとして Mochiya へ渡す（--live 起動時のみ有効）。' +
    '厳格に検証し、未知のフィールドは捨て、メモリ上にだけ保持する（永続化しない）。capturedAt（取得時刻・省略時は受信時刻）から' +
    '鮮度（ポリシーの quota.maxAgeSeconds、既定 300 秒）を超えると catalog-missing として扱うため、plan_task / dispatch_task の直前に渡し直す。' +
    '拒否時は固定の reason コードだけを返し、入力値を含めない。' +
    OUTSIDE,
  inputSchema: {
    type: 'object',
    additionalProperties: false,
    required: ['capabilities'],
    properties: {
      capabilities: { type: 'object', description: 'orchestrator_capabilities の生の出力（providers[] 等）' },
      capturedAt: { type: 'string', format: 'date-time', description: '取得時刻（UTC ISO）。省略時は受信時刻' },
    },
  },
};

// ---------------------------------------------------------------------------
// サーバー
// ---------------------------------------------------------------------------

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

export class MochiyaStdioMcpServer {
  readonly #service: McpToolService;
  readonly #catalogSubmission: CatalogSubmissionPort | null;
  readonly #input: Readable;
  readonly #output: Writable;
  readonly #log: { write(chunk: string): unknown } | null;
  readonly #maxBytes: number;
  #buffer: Buffer = Buffer.alloc(0);
  /** 上限超過メッセージの読み捨て中（残りバイト数、または改行まで = -1）。 */
  #discard: { framing: Framing; remaining: number } | null = null;
  /** 不正な `Content-Length` ヘッダー等でフレーム境界を信頼できなくなった場合は以降の入力を処理しない（R1-7）。 */
  #fatalFramingError = false;
  #initialized = false;
  #pending = new Set<Promise<void>>();
  #started = false;

  constructor(options: MochiyaStdioMcpServerOptions) {
    this.#service = options.service;
    this.#catalogSubmission = options.catalogSubmission ?? null;
    this.#input = options.input ?? process.stdin;
    this.#output = options.output ?? process.stdout;
    this.#log = options.log === undefined ? process.stderr : options.log;
    this.#maxBytes = options.maxMessageBytes ?? DEFAULT_MAX_MESSAGE_BYTES;
  }

  /** 入力ストリームの終端まで処理し、処理中の要求がすべて応答し終えたら解決する。 */
  start(): Promise<void> {
    if (this.#started) throw new Error('server already started');
    this.#started = true;
    return new Promise<void>((resolve, reject) => {
      this.#input.on('data', (chunk: Buffer | string) => {
        if (this.#fatalFramingError) return;
        this.#buffer = Buffer.concat([this.#buffer, typeof chunk === 'string' ? Buffer.from(chunk, 'utf8') : chunk]);
        this.#drain(false);
      });
      this.#input.on('end', () => {
        if (!this.#fatalFramingError) this.#drain(true);
        Promise.all([...this.#pending]).then(() => resolve(), reject);
      });
      this.#input.on('error', (error: unknown) => {
        this.#diag(`input error: ${summarizeError(error).message}`);
        reject(error instanceof Error ? error : new Error('input error'));
      });
    });
  }

  #diag(message: string): void {
    this.#log?.write(`[mochiya-mcp] ${redactText(message).replace(/[\r\n]+/g, ' ')}\n`);
  }

  // -------------------------------------------------------------------------
  // フレーミング
  // -------------------------------------------------------------------------

  #abortFraming(): void {
    this.#fatalFramingError = true;
    this.#buffer = Buffer.alloc(0);
    this.#discard = null;
  }

  #drain(eof: boolean): void {
    for (;;) {
      if (this.#fatalFramingError) return;
      if (this.#discard !== null) {
        if (!this.#skipDiscarded()) return;
        continue;
      }
      // 先頭の空白・空行は読み飛ばす
      let start = 0;
      while (start < this.#buffer.length && (this.#buffer[start] === 0x0a || this.#buffer[start] === 0x0d || this.#buffer[start] === 0x20 || this.#buffer[start] === 0x09)) start += 1;
      if (start > 0) this.#buffer = this.#buffer.subarray(start);
      if (this.#buffer.length === 0) return;

      const b0 = this.#buffer[0] ?? 0;
      const isAsciiLetter = (b0 >= 0x41 && b0 <= 0x5a) || (b0 >= 0x61 && b0 <= 0x7a);
      if (b0 === 0x7b || b0 === 0x5b) {
        if (!this.#readLine(eof)) return;
      } else if (isAsciiLetter) {
        if (!this.#readContentLength(eof)) return;
      } else {
        // R2-2: JSON-RPC 開始文字（{ / [）でもヘッダー開始文字（ASCII 英字）でもない入力は
        // フレーム境界を信頼できないため、以降の本文を NDJSON 等へ再解釈せず即座に遮断する。
        this.#send('ndjson', { jsonrpc: '2.0', id: null, error: { code: ERR.invalidRequest, message: 'invalid frame' } });
        this.#abortFraming();
        return;
      }
    }
  }

  /** NDJSON の 1 行を処理する。行が未完なら false。 */
  #readLine(eof: boolean): boolean {
    const nl = this.#buffer.indexOf(0x0a);
    if (nl < 0) {
      if (this.#buffer.length > this.#maxBytes) {
        this.#buffer = Buffer.alloc(0);
        this.#discard = { framing: 'ndjson', remaining: -1 };
        this.#send('ndjson', { jsonrpc: '2.0', id: null, error: { code: ERR.invalidRequest, message: 'message too large' } });
        return false;
      }
      if (!eof) return false;
      const tail = this.#buffer;
      this.#buffer = Buffer.alloc(0);
      this.#dispatchRaw(tail.toString('utf8').replace(/\r$/, ''), 'ndjson');
      return true;
    }
    const line = this.#buffer.subarray(0, nl);
    this.#buffer = this.#buffer.subarray(nl + 1);
    if (line.length > this.#maxBytes) {
      this.#send('ndjson', { jsonrpc: '2.0', id: null, error: { code: ERR.invalidRequest, message: 'message too large' } });
      return true;
    }
    this.#dispatchRaw(line.toString('utf8').replace(/\r$/, ''), 'ndjson');
    return true;
  }

  /** `Content-Length` 形式の 1 メッセージを処理する。未完または致命的フレームエラー時は false。 */
  #readContentLength(eof: boolean): boolean {
    const sep = this.#buffer.indexOf('\r\n\r\n');
    if (sep < 0) {
      if (this.#buffer.length > MAX_HEADER_BYTES || eof) {
        this.#send('content-length', { jsonrpc: '2.0', id: null, error: { code: ERR.invalidRequest, message: 'invalid header' } });
        this.#abortFraming();
      }
      return false;
    }
    const header = this.#buffer.subarray(0, sep).toString('latin1');
    let length: number | null = null;
    let contentLengthCount = 0;
    let invalidHeader = false;
    for (const line of header.split('\r\n')) {
      const colon = /^([A-Za-z0-9-]+)[ \t]*:[ \t]*([^\r\n]*)$/.exec(line);
      if (colon === null) {
        invalidHeader = true;
        continue;
      }
      const headerName = (colon[1] as string).toLowerCase();
      const headerValue = (colon[2] as string).trim();
      if (headerName === 'content-length') {
        contentLengthCount += 1;
        if (/^\d{1,12}$/.test(headerValue)) {
          if (length === null) length = Number(headerValue);
        } else {
          invalidHeader = true;
        }
      }
    }
    const bodyStart = sep + 4;
    // R1-7: ヘッダー名の重複・不正構文・欠落を厳密に拒否し、境界を信頼できないため以降のバイト列を再解釈しない。
    if (invalidHeader || contentLengthCount !== 1 || length === null) {
      const message =
        contentLengthCount > 1
          ? 'duplicate content-length'
          : invalidHeader
            ? 'invalid content-length'
            : 'missing content-length';
      this.#send('content-length', {
        jsonrpc: '2.0',
        id: null,
        error: { code: ERR.invalidRequest, message },
      });
      this.#abortFraming();
      return false;
    }
    if (length > this.#maxBytes) {
      this.#buffer = this.#buffer.subarray(bodyStart);
      this.#discard = { framing: 'content-length', remaining: length };
      this.#send('content-length', { jsonrpc: '2.0', id: null, error: { code: ERR.invalidRequest, message: 'message too large' } });
      return true;
    }
    if (this.#buffer.length - bodyStart < length) {
      if (eof) {
        this.#send('content-length', { jsonrpc: '2.0', id: null, error: { code: ERR.invalidRequest, message: 'truncated message' } });
        this.#abortFraming();
      }
      return false;
    }
    const body = this.#buffer.subarray(bodyStart, bodyStart + length).toString('utf8');
    this.#buffer = this.#buffer.subarray(bodyStart + length);
    this.#dispatchRaw(body, 'content-length');
    return true;
  }

  /** 上限超過メッセージの残りを読み捨てる。読み捨てが完了したら true。 */
  #skipDiscarded(): boolean {
    const d = this.#discard;
    if (d === null) return true;
    if (d.remaining < 0) {
      const nl = this.#buffer.indexOf(0x0a);
      if (nl < 0) {
        this.#buffer = Buffer.alloc(0);
        return false;
      }
      this.#buffer = this.#buffer.subarray(nl + 1);
      this.#discard = null;
      return true;
    }
    const take = Math.min(d.remaining, this.#buffer.length);
    this.#buffer = this.#buffer.subarray(take);
    d.remaining -= take;
    if (d.remaining > 0) return false;
    this.#discard = null;
    return true;
  }

  #send(framing: Framing, message: unknown): void {
    const body = JSON.stringify(message);
    if (framing === 'ndjson') this.#output.write(`${body}\n`);
    else this.#output.write(`Content-Length: ${Buffer.byteLength(body, 'utf8')}\r\n\r\n${body}`);
  }

  // -------------------------------------------------------------------------
  // JSON-RPC
  // -------------------------------------------------------------------------

  #dispatchRaw(text: string, framing: Framing): void {
    let message: unknown;
    try {
      message = JSON.parse(text);
    } catch {
      this.#send(framing, { jsonrpc: '2.0', id: null, error: { code: ERR.parse, message: 'parse error' } });
      return;
    }
    if (Array.isArray(message)) {
      this.#send(framing, { jsonrpc: '2.0', id: null, error: { code: ERR.invalidRequest, message: 'batch requests are not supported' } });
      return;
    }
    const task = this.#handle(message, framing).catch((error: unknown) => {
      this.#diag(`unhandled: ${summarizeError(error).message}`);
    });
    this.#pending.add(task);
    void task.finally(() => this.#pending.delete(task));
  }

  async #handle(message: unknown, framing: Framing): Promise<void> {
    if (!isRecord(message) || message.jsonrpc !== '2.0' || typeof message.method !== 'string') {
      const id = isRecord(message) && (typeof message.id === 'string' || typeof message.id === 'number') ? message.id : null;
      this.#send(framing, { jsonrpc: '2.0', id, error: { code: ERR.invalidRequest, message: 'invalid request' } });
      return;
    }
    const hasId = Object.hasOwn(message, 'id');
    const id = message.id;
    if (hasId && !(typeof id === 'string' || typeof id === 'number' || id === null)) {
      this.#send(framing, { jsonrpc: '2.0', id: null, error: { code: ERR.invalidRequest, message: 'invalid id' } });
      return;
    }
    const method = message.method;
    const params = message.params;
    // 通知（id なし）には応答しない
    if (!hasId) {
      if (method === 'notifications/initialized') this.#initialized = true;
      return;
    }
    const rpcId = id as JsonRpcId;
    const reply = (result: unknown): void => this.#send(framing, { jsonrpc: '2.0', id: rpcId, result });
    const fail = (error: JsonRpcError): void => this.#send(framing, { jsonrpc: '2.0', id: rpcId, error });

    switch (method) {
      case 'initialize':
        this.#initialized = true;
        reply({
          protocolVersion: MCP_PROTOCOL_VERSION,
          capabilities: { tools: {} },
          serverInfo: MCP_SERVER_INFO,
          instructions: ENFORCEMENT_NOTICE,
        });
        return;
      case 'ping':
        reply({});
        return;
      case 'tools/list':
        if (!this.#initialized) return fail({ code: ERR.notInitialized, message: 'server not initialized' });
        reply({ tools: this.#catalogSubmission === null ? MOCHIYA_TOOL_DEFINITIONS : [...MOCHIYA_TOOL_DEFINITIONS, SUBMIT_CATALOG_SNAPSHOT_TOOL_DEFINITION] });
        return;
      case 'tools/call':
        if (!this.#initialized) return fail({ code: ERR.notInitialized, message: 'server not initialized' });
        await this.#callTool(params, reply, fail);
        return;
      default:
        fail({ code: ERR.methodNotFound, message: 'method not found' });
    }
  }

  /** `--live` 以外では構造化された拒否を返す（未知ツールにはしない）。応答に入力値を含めない。 */
  async #submitCatalogSnapshot(args: unknown, reply: (result: unknown) => void): Promise<void> {
    let body: Record<string, unknown>;
    if (this.#catalogSubmission === null) {
      body = { ok: false, reason: 'live-mode-required' };
    } else {
      try {
        body = await this.#catalogSubmission.submit(args);
      } catch (error) {
        this.#diag(`tool ${SUBMIT_CATALOG_SNAPSHOT_TOOL_NAME} failed: ${summarizeError(error).name}`);
        body = { ok: false, reason: 'internal-error' };
      }
    }
    const payload = redactValue({ ...body, tool: SUBMIT_CATALOG_SNAPSHOT_TOOL_NAME, enforcementNotice: ENFORCEMENT_NOTICE }) as Record<string, unknown>;
    reply({ content: [{ type: 'text', text: JSON.stringify(payload) }], structuredContent: payload, isError: payload.ok !== true });
  }

  async #callTool(params: unknown, reply: (result: unknown) => void, fail: (error: JsonRpcError) => void): Promise<void> {
    if (!isRecord(params) || typeof params.name !== 'string') {
      fail({ code: ERR.invalidParams, message: 'tools/call requires params.name' });
      return;
    }
    const name = params.name;
    if (name === SUBMIT_CATALOG_SNAPSHOT_TOOL_NAME) {
      await this.#submitCatalogSnapshot(params.arguments === undefined ? {} : params.arguments, reply);
      return;
    }
    if (!(MOCHIYA_TOOL_NAMES as readonly string[]).includes(name)) {
      fail({ code: ERR.invalidParams, message: 'unknown tool' });
      return;
    }
    const args = params.arguments === undefined ? {} : params.arguments;
    try {
      const result = await this.#service.callTool(name, args);
      const structured = redactValue(result) as Record<string, unknown>;
      reply({ content: [{ type: 'text', text: JSON.stringify(structured) }], structuredContent: structured, isError: result.ok !== true });
    } catch (error) {
      if (error instanceof UnknownToolError) {
        fail({ code: ERR.invalidParams, message: 'unknown tool' });
        return;
      }
      if (error instanceof ToolInputError) {
        fail({ code: ERR.invalidParams, message: 'invalid arguments', data: { issues: error.issues } });
        return;
      }
      const safe = summarizeError(error);
      this.#diag(`tool ${name} failed: ${safe.name}`);
      const payload = { ok: false, tool: name, enforcementNotice: ENFORCEMENT_NOTICE, error: safe };
      reply({ content: [{ type: 'text', text: JSON.stringify(payload) }], structuredContent: payload, isError: true });
    }
  }
}
