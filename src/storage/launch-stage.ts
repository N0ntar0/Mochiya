/**
 * 外部起動の段階マーカー（AO-016 R8-2）。
 *
 * 起動クレームの後・外部起動の前にリースが引き継がれると、新しいライターから見た意図は `INTENT_RECORDED` のまま残る。これが
 * 「起動されたかもしれない」のか「確実に起動されていない」のかを区別するため、意図ごとに次の 2 つを永続化する（どちらもリースの
 * フェンス付きの書込み）:
 *
 * - **記録したライター**（リースの epoch と所有者トークンのハッシュ）: 起動クレームと同じトランザクションで書く。
 * - **起動開始マーカー**（`launch_started_at`）: 外部起動の呼出しの直前（await なし）に書く。フェンス付きなので、リースを失った
 *   旧ライターはマーカーを書けず、したがって起動もできない。
 *
 * 新しいライターは、マーカーが無く、記録したライターが自分でない意図を「起動されていない」と証明できる（旧ライターはリースを失って
 * 以降マーカーを書けない）。マーカーがある意図・段階の記録が無い意図（旧スキーマ・Controller 直経路）・リースを持たないストレージで
 * 記録した意図は従来どおり保守的に照合する。
 */

/**
 * 意図の起動段階の分類。
 *
 * | 記録 | マーカー | 記録したライター | 分類 |
 * |---|---|---|---|
 * | なし（旧スキーマ・Controller 直経路） | - | - | `unknown` |
 * | あり | あり | 任意 | `launch-started` |
 * | あり | なし | リース無し（epoch 0）で記録 / 自分 / 自分がリースを保持していない | `unknown` |
 * | あり | なし | リース保持の別のライター、かつ自分がいまのライター | `prior-writer-no-launch` |
 */
export type IntentLaunchStage = 'unknown' | 'launch-started' | 'prior-writer-no-launch';

/** 起動開始マーカーを書けない（意図が `INTENT_RECORDED` でない・段階の記録が無い）。メッセージに入力値を含めない。 */
export class IntentNotLaunchableError extends Error {
  readonly code = 'intent-not-launchable';

  constructor() {
    super('intent-not-launchable');
    this.name = 'IntentNotLaunchableError';
  }
}

/** 段階マーカーを扱えるストレージ（`SqliteStorage`）。`Storage` ポートには含めない（任意の拡張）。 */
export interface LaunchStageStorage {
  /** 起動クレームと同じトランザクションで、意図を記録したライターを書く（フェンス付き）。 */
  recordIntentStage(intentId: string, at: string): void;
  /**
   * 外部起動の呼出しの直前に書く起動開始マーカー（フェンス付き）。意図が `INTENT_RECORDED` でない・段階の記録が無ければ `IntentNotLaunchableError`。
   * リースを失っていれば `WriterLeaseLostError`（何も書かれない）。冪等。
   */
  markLaunchStarted(intentId: string, at: string): void;
  /** 意図の起動段階を分類する（上表）。 */
  classifyIntentLaunchStage(intentId: string): IntentLaunchStage;
}

export function hasLaunchStageSupport(storage: unknown): storage is LaunchStageStorage {
  const s = storage as Partial<Record<keyof LaunchStageStorage, unknown>> | null;
  return (
    typeof s === 'object' &&
    s !== null &&
    typeof s.recordIntentStage === 'function' &&
    typeof s.markLaunchStarted === 'function' &&
    typeof s.classifyIntentLaunchStage === 'function'
  );
}
