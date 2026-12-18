/**
 * Antigravity の 0 トークン認証方式確認（`agy login --status`。AO-024）。
 *
 * `agy usage --json` は認証方式・プランを含まないため、課金区分（`classifyAntigravityBilling`）が必要とする
 * `authType` はこのコマンドで確認する。判定は出力**全体**に対する fail-closed の許可リストで、実機（2026-12-19 計測）の
 * 成功形式 1 行だけをサブスク方式（Google OAuth）とみなし、それ以外はすべて未確認（`null` = unknown）に倒す。
 *
 * 方針:
 * - アカウント識別子（メールアドレス等）は判定のためにだけ読み、保存・返却・ログ出力・エラー文言への混入をしない。
 *   返すのは認証方式の固定値（`SUBSCRIPTION_AUTH_TYPE`）か `null` だけ。
 * - 生の stdout / stderr・例外のメッセージは保持しない。
 */
import type { ProcessRunner } from '../../core/contracts/ports.ts';
import { SUBSCRIPTION_AUTH_TYPE } from './quota-source.ts';

const LOGIN_STATUS_ARGS: readonly string[] = ['login', '--status'];
const LOGIN_STATUS_TIMEOUT_MS = 15_000;
const LOGIN_STATUS_MAX_OUTPUT_BYTES = 64 * 1024;

/**
 * 成功行の形式: `Signed in as <メールアドレス> (Google OAuth).`（大文字小文字を区別し、行全体に一致）。
 * アカウントはメールアドレスの形（`local@domain.tld`。保守的な文字集合の ASCII のみ。実機の表記）に限る。`API_KEY` / `vertex-ai` /
 * `x[revoked]` のような識別子ではない 1 語や、括弧付きの付記を含む別の表記（例: `x (Vertex AI) (Google OAuth).`）、
 * 接尾辞・別方式の表記を成功とみなさないための制限。
 */
const SIGNED_IN_OAUTH_LINE = /^Signed in as [A-Za-z0-9._%+-]+@[A-Za-z0-9-]+(?:\.[A-Za-z0-9-]+)+ \(Google OAuth\)\.$/;

/** 改行コード（LF / CRLF）で分割し、各行を trim して空行を除く。 */
function nonEmptyLines(text: string): string[] {
  return text
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter((line) => line !== '');
}

/**
 * `agy login --status` の出力から認証方式を判定する（純粋関数）。
 *
 * サブスク方式（`SUBSCRIPTION_AUTH_TYPE`）になるのは、stderr が（空白・改行を除いて）空で、stdout が空でない行をちょうど
 * 1 行だけ持ち、その行が `Signed in as <メールアドレス> (Google OAuth).` に完全一致するときだけ。
 * 否定（`Not signed in`）・API キー表記・付記・接尾辞・複数行・stderr への出力・空出力・未知の形式はすべて `null`。
 *
 * **注意**: 許可する形式は 2026-12-19 の実機計測（終了コード 0 / stdout に成功行 1 行 / stderr 空）に基づく。CLI の更新で
 * 表記が変わった場合は `doctor --live` で再確認し、`SIGNED_IN_OAUTH_LINE` を更新すること（更新までは `null` に倒れて自動委譲されない）。
 */
export function parseAntigravityAuthType(stdout: string, stderr: string): typeof SUBSCRIPTION_AUTH_TYPE | null {
  if (nonEmptyLines(stderr).length > 0) return null;
  const lines = nonEmptyLines(stdout);
  if (lines.length !== 1) return null;
  return SIGNED_IN_OAUTH_LINE.test(lines[0] ?? '') ? SUBSCRIPTION_AUTH_TYPE : null;
}

/**
 * `agy login --status`（0 トークン）を注入された `ProcessRunner` で実行し、認証方式だけを取り出す。
 * 終了コード 0 以外・タイムアウト・出力の切り詰め・起動失敗・例外はすべて `null`（未確認）。出力の生文字列は保持しない。
 */
export async function detectAntigravityAuthType(
  runner: ProcessRunner,
  command: string,
  env: Record<string, string | undefined> | undefined,
): Promise<string | null> {
  try {
    const result = await runner.run(command, LOGIN_STATUS_ARGS, {
      timeoutMs: LOGIN_STATUS_TIMEOUT_MS,
      maxOutputBytes: LOGIN_STATUS_MAX_OUTPUT_BYTES,
      ...(env === undefined ? {} : { env }),
    });
    if (result.timedOut || result.truncated || result.exitCode !== 0) return null;
    return parseAntigravityAuthType(result.stdout, result.stderr);
  } catch {
    return null;
  }
}
