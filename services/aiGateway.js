/**
 * ============================================================================
 * UNIFIED AI GATEWAY SERVICE (services/aiGateway.js)
 * ============================================================================
 * Centralizes Anthropic model tiering, ephemeral system prompt caching,
 * structured tool_choice output extraction, XML prompt-injection fencing,
 * Redis daily/monthly USD budget caps, and Supabase/legacy usage telemetry.
 */

import { anthropic } from "./claudeClient.js";
import { redisClient, ensureRedisConnected } from "./redisClient.js";
import { getSupabaseAdmin, isSupabaseConfigured } from "./supabaseClient.js";
import { logClaudeUsage_ } from "./systemConfig.js";

export const AI_MODELS = Object.freeze({
  FAST: "claude-haiku-4-5-20251001",
  STANDARD: "claude-sonnet-4-6",
});

// USD per 1,000,000 tokens
export const MODEL_PRICING_PER_MTOK = Object.freeze({
  "claude-haiku-4-5-20251001": {
    input: 1.0,
    output: 5.0,
    cacheRead: 0.1,
    cacheWrite: 1.25,
  },
  "claude-sonnet-4-6": {
    input: 3.0,
    output: 15.0,
    cacheRead: 0.3,
    cacheWrite: 3.75,
  },
});

const DEFAULT_DAILY_BUDGET_USD = 25;
const DEFAULT_MONTHLY_BUDGET_USD = 300;

/**
 * Escapes closing XML tags inside untrusted content so user/accounting/CRM text
 * cannot break out of `<tagName>...</tagName>` fencing.
 */
export function wrapUntrustedData(tagName, value) {
  const safeTag = String(tagName || "untrusted_data").replace(/[^a-z0-9_-]/gi, "_") || "untrusted_data";
  let raw = "";
  if (typeof value === "string") {
    raw = value;
  } else {
    try {
      raw = JSON.stringify(value ?? "", null, 2);
    } catch {
      raw = String(value ?? "");
    }
  }
  // Neutralize any literal closing tag or spoofed same-name tags inside content
  const escaped = raw
    .replace(new RegExp(`<\\s*/\\s*${safeTag}\\s*>`, "gi"), `[/${safeTag}]`)
    .replace(new RegExp(`<\\s*${safeTag}\\b([^>]*)>`, "gi"), `[${safeTag}$1]`);
  return `<${safeTag}>\n${escaped}\n</${safeTag}>`;
}

/**
 * Estimates Anthropic request USD cost across base, output, and prompt-cache tokens.
 */
export function estimateClaudeCostUsd(model, usage = {}) {
  const pricing = MODEL_PRICING_PER_MTOK[model] || MODEL_PRICING_PER_MTOK[AI_MODELS.STANDARD];
  const inTok = Math.max(0, Number(usage?.input_tokens || 0));
  const outTok = Math.max(0, Number(usage?.output_tokens || 0));
  const cacheReadTok = Math.max(0, Number(usage?.cache_read_input_tokens || 0));
  const cacheWriteTok = Math.max(0, Number(usage?.cache_creation_input_tokens || 0));

  const cost =
    (inTok * pricing.input +
      outTok * pricing.output +
      cacheReadTok * pricing.cacheRead +
      cacheWriteTok * pricing.cacheWrite) /
    1_000_000;
  return Math.round(cost * 1_000_000) / 1_000_000;
}

function parsePositiveBudgetEnv(envVal, fallback) {
  const num = Number(envVal);
  return Number.isFinite(num) && num > 0 ? num : fallback;
}

function getBudgetRedisKeys(now = new Date()) {
  const yyyy = now.getUTCFullYear();
  const mm = String(now.getUTCMonth() + 1).padStart(2, "0");
  const dd = String(now.getUTCDate()).padStart(2, "0");
  return {
    dayKey: `pulse:ai_budget:day:${yyyy}-${mm}-${dd}`,
    monthKey: `pulse:ai_budget:month:${yyyy}-${mm}`,
  };
}

/**
 * Checks daily and monthly Redis spend counters against configured USD caps.
 * Never blocks production requests when Redis is offline.
 */
export async function checkAiBudget({
  dailyLimitUsd = parsePositiveBudgetEnv(process.env.AI_DAILY_BUDGET_USD, DEFAULT_DAILY_BUDGET_USD),
  monthlyLimitUsd = parsePositiveBudgetEnv(process.env.AI_MONTHLY_BUDGET_USD, DEFAULT_MONTHLY_BUDGET_USD),
} = {}) {
  const result = {
    allowed: true,
    dailySpendUsd: 0,
    monthlySpendUsd: 0,
    dailyLimitUsd,
    monthlyLimitUsd,
    reason: null,
  };
  try {
    if (!redisClient?.isOpen) {
      await ensureRedisConnected(400).catch(() => false);
    }
    if (!redisClient?.isOpen) return result;
    const { dayKey, monthKey } = getBudgetRedisKeys();
    const [dayRaw, monthRaw] = await Promise.all([
      redisClient.get(dayKey),
      redisClient.get(monthKey),
    ]);
    result.dailySpendUsd = Number.parseFloat(dayRaw || "0") || 0;
    result.monthlySpendUsd = Number.parseFloat(monthRaw || "0") || 0;
    if (dailyLimitUsd > 0 && result.dailySpendUsd >= dailyLimitUsd) {
      result.allowed = false;
      result.reason = "daily_limit_exceeded";
    } else if (monthlyLimitUsd > 0 && result.monthlySpendUsd >= monthlyLimitUsd) {
      result.allowed = false;
      result.reason = "monthly_limit_exceeded";
    }
  } catch {
    // Non-fatal: fail open on telemetry outage
  }
  return result;
}

/**
 * Persists usage counters to Redis USD budget keys, Supabase `ai_usage_logs`
 * (gracefully ignoring 42P01/PGRST205 before migration 0034 is applied), and legacy logClaudeUsage_.
/**
 * @param {object} [params]
 * @param {any} [params.sheets]
 * @param {any} [params.automationCommanderSheetId]
 * @param {string} [params.clientName]
 * @param {string} [params.feature]
 * @param {string} [params.source]
 * @param {string} [params.model]
 * @param {Record<string, any>} [params.usage]
 * @param {number} [params.durationMs]
 * @param {string} [params.status]
 * @param {any} [params.errorMessage]
 * @param {any} [params.userEmail]
 */
export async function recordAiUsage({
  sheets = null,
  automationCommanderSheetId = null,
  clientName = "",
  feature = "general",
  source = "",
  model = AI_MODELS.STANDARD,
  usage = {},
  durationMs = 0,
  status = "ok",
  errorMessage = null,
  userEmail = null,
} = {}) {
  const inputTokens = Math.max(0, Math.trunc(Number(usage?.input_tokens || 0)));
  const outputTokens = Math.max(0, Math.trunc(Number(usage?.output_tokens || 0)));
  const cacheReadTokens = Math.max(0, Math.trunc(Number(usage?.cache_read_input_tokens || 0)));
  const cacheCreationTokens = Math.max(0, Math.trunc(Number(usage?.cache_creation_input_tokens || 0)));
  const estimatedCostUsd = estimateClaudeCostUsd(model, usage);

  // 1. Update Redis daily & monthly spend counters
  if (estimatedCostUsd > 0) {
    try {
      if (!redisClient?.isOpen) {
        await ensureRedisConnected(300).catch(() => false);
      }
      if (redisClient?.isOpen && typeof redisClient.incrByFloat === "function") {
        const { dayKey, monthKey } = getBudgetRedisKeys();
        await Promise.all([
          redisClient.incrByFloat(dayKey, estimatedCostUsd).then(() => redisClient.expire(dayKey, 172800)),
          redisClient.incrByFloat(monthKey, estimatedCostUsd).then(() => redisClient.expire(monthKey, 3024000)),
        ]).catch(() => { });
      }
    } catch {
      // ignore Redis write failures
    }
  }

  // 2. Insert into Supabase ai_usage_logs (skip missing-table 42P01 / PGRST205 before migration)
  if (isSupabaseConfigured()) {
    try {
      const sb = getSupabaseAdmin();
      if (sb) {
        const { error } = await sb.from("ai_usage_logs").insert({
          client_name: clientName ? String(clientName) : null,
          feature: String(feature || "general"),
          model: String(model || AI_MODELS.STANDARD),
          input_tokens: inputTokens,
          output_tokens: outputTokens,
          cache_read_tokens: cacheReadTokens,
          cache_creation_tokens: cacheCreationTokens,
          estimated_cost_usd: estimatedCostUsd,
          duration_ms: Math.max(0, Math.trunc(Number(durationMs || 0))),
          status: String(status || "ok"),
          error_message: errorMessage ? String(errorMessage).slice(0, 500) : null,
          user_email: userEmail ? String(userEmail).slice(0, 200) : null,
        });
        if (error && error.code !== "42P01" && error.code !== "PGRST205") {
          console.warn("⚠️ ai_usage_logs insert warning:", error.message);
        }
      }
    } catch {
      // ignore telemetry failure
    }
  }

  // 3. Bridge into legacy logClaudeUsage_ when sheet/AC context is present
  if (sheets || automationCommanderSheetId) {
    try {
      await logClaudeUsage_(
        sheets,
        automationCommanderSheetId,
        clientName || "",
        feature || "general",
        inputTokens + cacheCreationTokens + cacheReadTokens,
        outputTokens,
        source || feature || "ai_gateway"
      );
    } catch {
      // ignore legacy telemetry failure
    }
  }

  return estimatedCostUsd;
}

/**
 * Invokes Claude via unified gateway with model tiering, ephemeral system prompt caching,
 * optional structured tool_choice output, USD budget enforcement, and telemetry logging.
 * @param {{ tier?: string, model?: string, system?: any, cacheSystem?: boolean, messages?: any[], tools?: any[], toolChoice?: any, maxTokens?: number, clientName?: string, feature?: string, source?: string, userEmail?: string, sheets?: any, automationCommanderSheetId?: string | null, enforceBudget?: boolean }} [opts]
 */
export async function invokeClaude({
  tier = "STANDARD",
  model = undefined,
  system = undefined,
  cacheSystem = true,
  messages = undefined,
  tools = undefined,
  toolChoice = undefined,
  maxTokens = 2000,
  clientName = "",
  feature = "general",
  source = "",
  userEmail = "",
  sheets = null,
  automationCommanderSheetId = null,
  enforceBudget = true,
} = {}) {
  const resolvedModel = model || AI_MODELS[tier] || AI_MODELS.STANDARD;

  if (enforceBudget) {
    const budget = await checkAiBudget();
    if (!budget.allowed) {
      const err = new Error("Daily or monthly AI budget cap reached.");
      err.status = 429;
      err.code = budget.reason;
      throw err;
    }
  }

  const params = {
    model: resolvedModel,
    max_tokens: maxTokens,
    messages,
  };
  if (Array.isArray(system)) {
    params.system = system;
  } else if (typeof system === "string" && system.trim()) {
    params.system = cacheSystem
      ? [{ type: "text", text: system, cache_control: { type: "ephemeral" } }]
      : system;
  }
  if (Array.isArray(tools) && tools.length > 0) {
    params.tools = tools;
  }
  if (toolChoice) {
    params.tool_choice = toolChoice;
  }

  const t0 = Date.now();
  try {
    const msg = await anthropic.messages.create(params);
    const durationMs = Date.now() - t0;
    const usage = msg?.usage || {};
    const estimatedCostUsd = await recordAiUsage({
      sheets,
      automationCommanderSheetId,
      clientName,
      feature,
      source,
      model: resolvedModel,
      usage,
      durationMs,
      status: "ok",
      userEmail,
    });

    const contentBlocks = Array.isArray(msg?.content) ? msg.content : [];
    const text = contentBlocks
      .filter((b) => b?.type === "text")
      .map((b) => b.text)
      .join("\n")
      .trim();
    const toolUseBlock = contentBlocks.find((b) => b?.type === "tool_use") || null;

    return {
      raw: msg,
      text,
      toolInput: toolUseBlock?.input ?? null,
      usage,
      model: resolvedModel,
      estimatedCostUsd,
      durationMs,
    };
  } catch (err) {
    const durationMs = Date.now() - t0;
    await recordAiUsage({
      sheets,
      automationCommanderSheetId,
      clientName,
      feature,
      source,
      model: resolvedModel,
      usage: {},
      durationMs,
      status: "error",
      errorMessage: err?.message || "Claude request failed",
      userEmail,
    }).catch(() => { });
    throw err;
  }
}
