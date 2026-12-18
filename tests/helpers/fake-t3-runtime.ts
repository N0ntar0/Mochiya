/**
 * AO-011 テスト用の最小の「偽の T3 Workflows ランタイム」。
 *
 * 実 T3 サーバー・実 Effect は使わない。`workflows/*.ts` が前提にするグローバル（`T3` / `Effect` / `Schema` / `Option`）を
 * 小さな実装で差し込み、Workflow 本体を実際に import して動かす。再現する T3 の規則（docs/research/workflows.md・公式 SKILL.md）:
 * - 名前付きプリミティブ（step / ask）の名前は run 内で一意（重複は例外）。
 * - step の結果は JSON としてジャーナルに保存され、再実行（リプレイ）ではジャーナルの値が返る（step の中身は再実行されない）。
 * - `store` と `Effect.tryPromise`（外部 I/O）は step の中でだけ使える（本体で使うと例外）。
 * - `within(pool, { limit }, body)` はプール単位のセマフォ（上限超過は待ち行列）。
 * - run の終了時（completed / stopped / cancelled）に `onEnd` を呼ぶ。`ask` は台本（answers）で答え、`'CANCEL'` は待機中のキャンセルを模す。
 * 実 T3 との差（本物のスケジューラー・耐久ストレージ・再起動）は scripts/e2e-workflows.ts の隔離サーバー E2E が確かめる。
 */

type Thunk<T> = () => Promise<T>;

class Eff<T> {
  readonly run: Thunk<T>;
  constructor(run: Thunk<T>) {
    this.run = run;
  }
  *[Symbol.iterator](): Generator<Eff<T>, T, unknown> {
    return (yield this) as T;
  }
}

async function drive<T>(gen: Generator<Eff<unknown>, T, unknown>): Promise<T> {
  let r = gen.next();
  while (!r.done) {
    let value: unknown;
    try {
      value = await r.value.run();
    } catch (error) {
      r = gen.throw(error);
      continue;
    }
    r = gen.next(value);
  }
  return r.value;
}

class StopSignal extends Error {
  readonly reason: string;
  constructor(reason: string) {
    super(`stop: ${reason}`);
    this.reason = reason;
  }
}
class CancelSignal extends Error {}

export type WorkflowOutcome = 'completed' | 'stopped' | 'cancelled' | 'paused';
export interface RunResult {
  outcome: WorkflowOutcome;
  value: unknown;
  reason: string | null;
  error: string | null;
}
export interface Registered {
  name: string;
  options: { onEnd?: (payload: unknown, end: { id: string; outcome: string; reason: string }) => Eff<unknown> } & Record<string, unknown>;
  body: (payload: unknown, run: { id: string }) => Eff<unknown>;
}

/** 台本: ask 名 → 選択肢、`null`（タイムアウト）、`'CANCEL'`（待機中にキャンセル）、または関数。 */
export type Answers = Record<string, string | null | (() => string | null)>;

export interface PoolStats {
  acquired: number;
  maxActive: number;
}

export class FakeT3 {
  readonly registry = new Map<string, Registered>();
  readonly storeData = new Map<string, unknown>();
  readonly pools = new Map<string, PoolStats>();
  readonly asked: string[] = [];
  /** ask 名 → 最後に出した ask の `data`（運用者に見せた内容の検査用）。 */
  readonly askData = new Map<string, unknown>();
  readonly stepsRun: string[] = [];
  private readonly active = new Map<string, number>();
  private readonly waiters = new Map<string, Array<() => void>>();
  private names = new Set<string>();
  private journal = new Map<string, string>();
  private stepDepth = 0;
  private answers: Answers = {};

  /** 本物のグローバルの代わりに差し込む。 */
  install(): void {
    const t3 = this;
    const Option = {
      some: (value: unknown) => ({ _tag: 'Some', value }),
      none: { _tag: 'None' },
      isNone: (o: { _tag: string }) => o._tag === 'None',
      isSome: (o: { _tag: string }) => o._tag === 'Some',
    };
    const schema = (): unknown => new Proxy(function () {}, { get: () => schema(), apply: () => schema() });
    const Effect = {
      fn: (g: (...args: unknown[]) => Generator<Eff<unknown>, unknown, unknown>) => (...args: unknown[]) => new Eff(() => drive(g(...args))),
      gen: (g: () => Generator<Eff<unknown>, unknown, unknown>) => new Eff(() => drive(g())),
      tryPromise: (spec: { try: () => Promise<unknown>; catch: (cause: unknown) => unknown }) =>
        new Eff(async () => {
          if (t3.stepDepth === 0) throw new Error('external I/O outside step (workflow body must stay deterministic)');
          try {
            return await spec.try();
          } catch (cause) {
            throw spec.catch(cause);
          }
        }),
      all: (effects: Array<Eff<unknown>>) => new Eff(() => Promise.all(effects.map((e) => e.run()))),
    };
    const store = {
      entry: (key: string) => ({
        get: new Eff(async () => {
          t3.requireStep(`store.get(${key})`);
          return t3.storeData.has(key) ? Option.some(structuredClone(t3.storeData.get(key))) : Option.none;
        }),
        set: (value: unknown) =>
          new Eff(async () => {
            t3.requireStep(`store.set(${key})`);
            t3.storeData.set(key, structuredClone(value));
          }),
      }),
      entries: (prefix: string) =>
        new Eff(async () => {
          t3.requireStep(`store.entries(${prefix})`);
          return [...t3.storeData.entries()]
            .filter(([k]) => k.startsWith(prefix))
            .sort(([a], [b]) => a.localeCompare(b))
            .map(([key, value]) => ({ key, value: structuredClone(value) }));
        }),
    };
    const T3 = {
      workflow: (name: string, options: Registered['options'], body: Registered['body']) => {
        t3.registry.set(name, { name, options, body });
      },
      title: () =>
        new Eff(async () => {
          if (t3.stepDepth > 0) throw new Error('title inside step');
        }),
      stop: (reason: string) =>
        new Eff(async () => {
          throw new StopSignal(reason);
        }),
      step: (name: string, _options: unknown, effect: Eff<unknown>) =>
        new Eff(async () => {
          t3.claim(name);
          const stored = t3.journal.get(name);
          if (stored !== undefined) return JSON.parse(stored);
          t3.stepDepth += 1;
          try {
            t3.stepsRun.push(name);
            const result = await effect.run();
            const encoded = JSON.stringify(result);
            t3.journal.set(name, encoded);
            return JSON.parse(encoded);
          } finally {
            t3.stepDepth -= 1;
          }
        }),
      ask: (name: string, options: { choices: string[]; timeout?: string; data?: unknown }) =>
        new Eff(async () => {
          t3.claim(name);
          const stored = t3.journal.get(name);
          if (stored !== undefined) return JSON.parse(stored) as unknown;
          t3.asked.push(name);
          t3.askData.set(name, JSON.parse(JSON.stringify(options.data ?? null)));
          const scripted = t3.answers[name];
          const answer = typeof scripted === 'function' ? scripted() : scripted;
          if (answer === 'CANCEL') throw new CancelSignal();
          const result = answer === undefined || answer === null ? Option.none : Option.some({ choice: answer });
          if (answer !== undefined && answer !== null && !options.choices.includes(answer)) throw new Error(`choice ${answer} is not one of ${options.choices.join(',')}`);
          t3.journal.set(name, JSON.stringify(result));
          return result;
        }),
      within: (pool: string, spec: { limit: number }, effect: Eff<unknown>) =>
        new Eff(async () => {
          await t3.acquire(pool, spec.limit);
          try {
            return await effect.run();
          } finally {
            t3.release(pool);
          }
        }),
      store,
    };
    Object.assign(globalThis, { T3, Effect, Option, Schema: schema() });
  }

  private requireStep(what: string): void {
    if (this.stepDepth === 0) throw new Error(`${what} outside step/onEnd`);
  }
  private claim(name: string): void {
    if (this.names.has(name)) throw new Error(`duplicate primitive name: ${name}`);
    this.names.add(name);
  }
  private async acquire(pool: string, limit: number): Promise<void> {
    const stats = this.pools.get(pool) ?? { acquired: 0, maxActive: 0 };
    this.pools.set(pool, stats);
    while ((this.active.get(pool) ?? 0) >= limit) await new Promise<void>((resolve) => this.waiters.set(pool, [...(this.waiters.get(pool) ?? []), resolve]));
    this.active.set(pool, (this.active.get(pool) ?? 0) + 1);
    stats.acquired += 1;
    stats.maxActive = Math.max(stats.maxActive, this.active.get(pool) ?? 0);
  }
  private release(pool: string): void {
    this.active.set(pool, (this.active.get(pool) ?? 1) - 1);
    const [next, ...rest] = this.waiters.get(pool) ?? [];
    this.waiters.set(pool, rest);
    next?.();
  }

  /**
   * Workflow を 1 回（または、同じ `journal` を渡して再実行 = リプレイ）実行する。`onEnd` は run の終了時に呼ぶ。
   */
  async run(name: string, payload: unknown, options: { id: string; answers?: Answers; journal?: Map<string, string> }): Promise<RunResult & { journal: Map<string, string> }> {
    const def = this.registry.get(name);
    if (def === undefined) throw new Error(`workflow ${name} is not registered`);
    this.names = new Set();
    this.journal = options.journal ?? new Map();
    this.answers = options.answers ?? {};
    let result: RunResult;
    try {
      const value = await drive((function* (): Generator<Eff<unknown>, unknown, unknown> {
        return yield def.body(payload, { id: options.id });
      })());
      result = { outcome: 'completed', value, reason: null, error: null };
    } catch (error) {
      if (error instanceof StopSignal) result = { outcome: 'stopped', value: null, reason: error.reason, error: null };
      else if (error instanceof CancelSignal) result = { outcome: 'cancelled', value: null, reason: 'cancelled', error: null };
      else result = { outcome: 'paused', value: null, reason: null, error: error instanceof Error ? error.message : String(error) };
    }
    if (result.outcome !== 'paused' && def.options.onEnd !== undefined) {
      this.stepDepth += 1; // onEnd は step と同じサービス（store 等）が使える
      try {
        await def.options.onEnd(payload, { id: options.id, outcome: result.outcome, reason: result.reason ?? '' }).run();
      } finally {
        this.stepDepth -= 1;
      }
    }
    return { ...result, journal: this.journal };
  }
}
