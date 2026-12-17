/**
 * Sample model routes and pools used by the tests and the race worker. Not a real catalog:
 * P0-03 decides how the live one is built.
 */
import type { ModelRoute, PoolConfig } from "./quota-engine.ts";

export const ROUTES: ModelRoute[] = [
  // Claude Code on the claude.ai subscription: Opus and Sonnet share one 5h + weekly pool.
  { routeId: "claudeAgent/opus", provider: "claudeAgent", model: "claude-opus-5-5", modelFamily: "opus", poolId: "claudeAgent:subscription", billing: "subscription" },
  { routeId: "claudeAgent/sonnet", provider: "claudeAgent", model: "claude-sonnet-5-5", modelFamily: "sonnet", poolId: "claudeAgent:subscription", billing: "subscription" },
  { routeId: "claudeAgent/fable", provider: "claudeAgent", model: "claude-fable-5-1", modelFamily: "fable", poolId: "claudeAgent:subscription", billing: "subscription" },
  // The same Claude models through Antigravity draw on Antigravity's "Claude and GPT models" pool.
  { routeId: "antigravity/claude-opus", provider: "antigravity", model: "claude-opus-5-5", modelFamily: "opus", poolId: "antigravity:3p", billing: "subscription" },
  { routeId: "antigravity/claude-sonnet", provider: "antigravity", model: "claude-sonnet-5-5", modelFamily: "sonnet", poolId: "antigravity:3p", billing: "subscription" },
  { routeId: "antigravity/gemini-neon", provider: "antigravity", model: "gemini-4-neon", modelFamily: "gemini", poolId: "antigravity:gemini", billing: "subscription" },
  { routeId: "antigravity/gemini-hydrogen", provider: "antigravity", model: "gemini-4-hydrogen", modelFamily: "gemini", poolId: "antigravity:gemini", billing: "subscription" },
  { routeId: "codex/gpt", provider: "codex", model: "gpt-codex", modelFamily: "gpt", poolId: "codex:codex", billing: "subscription" },
  // Failover targets that must never be chosen automatically.
  { routeId: "anthropicApi/opus", provider: "anthropicApi", model: "claude-opus-5-5", modelFamily: "opus", poolId: "anthropicApi:metered", billing: "paid-api" },
  { routeId: "unknown/mystery", provider: "unknown", model: "mystery-model", modelFamily: "mystery", poolId: null, billing: "unknown" },
];

export const POOLS: PoolConfig[] = [
  { poolId: "claudeAgent:subscription", provider: "claudeAgent", priorityByPlan: { max: 30, pro: 10 } },
  { poolId: "antigravity:3p", provider: "antigravity", priorityByPlan: {} },
  { poolId: "antigravity:gemini", provider: "antigravity", priorityByPlan: {} },
  { poolId: "codex:codex", provider: "codex", priorityByPlan: { plus: 20, pro: 25 } },
  { poolId: "anthropicApi:metered", provider: "anthropicApi", priorityByPlan: {} },
];
