import crypto from "crypto";
import { waitUntil } from "@vercel/functions";
import { redisClient, ensureRedisConnected } from "./redisClient.js";
import { getSupabaseAdmin, isSupabaseConfigured, isSupabaseControlPlaneActive, fetchAllPagedRows } from "./supabaseClient.js";
import { getSheetsClient, withRetry, extractSheetIdFromUrl } from "./sheetsClient.js";
import { resolveSupabaseSheetContext } from "./masterEngineService.js";
import { invalidateClientRelationalMasterCache } from "./relationalMasterService.js";
import { runNativeMasterSync } from "./masterSyncEngine.js";
import { getSessionUser, resolveLiveSessionUser, safeCompareSecret } from "./authService.js";
import { isUserAuthorizedForClient, verifyUserAuthorizedForSheet, getCanonicalAcSheetId, isReadOnlySession } from "./userPermissions.js";
import { validateDateRange, isNoEndDateSentinel, sanitizeSpreadsheetTerms, isPlaceholderInvoice, isPlaceholderExpense, toSheetDateFormat, NO_END_DATE_SHEET_VALUE } from "../utils/helpers.js";
import { colLetterToNum } from "./sheetUtils.js";
import { canUserOverrideCrm, normalizeOverrideProjectCode } from "../utils/crmSyncPermissions.js";
import {
  loadClientCrmOverrides,
  extractCurrentCrmDealSnapshotForCode,
  extendCrmOverrideGrace,
  acknowledgeCrmOverrideAlert,
  deleteCrmOverrideEntry,
} from "./crmOverridesService.js";
import { updateJobFieldsDirect } from "./relationalWorkspaceJobsCoreService.js";
import { unconfirmPortalJobDirect } from "./relationalPortalJobsService.js";
import { unwrapSheetId } from "./sheetTokenService.js";
import { invalidatePmaClientCache } from "./cacheService.js";
import { logPmaActivity } from "./pmaLogger.js";
import { clearCachedProactiveTypeForClient, resolveSingleProactiveAlertInMemoryAndCache } from "./alertState.js";
import { getGlobalExecutionControls } from "./globalExecutionControlsService.js";
import { loadConnectorContextState, persistConnectorScriptProperties } from "./nativeConnectorUtils.js";
import {
  CRM_CORRECTIONS_PROP_KEY,
  CRM_OVERRIDES_PROP_KEY,
  parseCrmSanitizerProps,
  buildCrmCorrectionKey,
  parseOrRepairCrmDateCell_,
  loadClientClosedMonthsMeta,
  isSerialInClosedMonth,
  formatSerialDisplay,
  NO_END_DATE_SERIAL,
} from "./crmDataSanitizer.js";

async function requireSystemOrAdmin_(req, res) {
  if (req?.isSystemAuthorized) return true;
  const sessionUser = req?._liveSessionUser || (await resolveLiveSessionUser(req, res)) || (await getSessionUser(req));
  if (!sessionUser?.isAdmin || isReadOnlySession(sessionUser)) {
    res.status(403).json({ success: false, error: "Forbidden: System Administrator privileges required." });
    return false;
  }
  return true;
}

export const SWEEP_SCHEDULE_TAB = "SweepSchedule";
export const SWEEP_SCHEDULE_DEFAULTS = {
  actionable: 30,
  info: 30,
  proactive: 1440,
};

export async function ensureClaudeUsageTab_(sheets, spreadsheetId) {
  return;
}

export async function ensureSweepScheduleTab(sheets, automationCommanderSheetId) {
  return;
}

export async function readSweepSchedule_(sheets, automationCommanderSheetId) {
  if (await isSupabaseControlPlaneActive()) {
    try {
      const sb = getSupabaseAdmin();
      const { data: cfgRow, error } = await sb
        .from("system_config")
        .select("value")
        .eq("key", "sweep_schedule")
        .maybeSingle();
      if (!error && cfgRow?.value && typeof cfgRow.value === "object") {
        const schedule = {};
        for (const [cat, val] of Object.entries(cfgRow.value)) {
          const category = String(cat || "").trim().toLowerCase();
          if (!category) continue;
          schedule[category] = {
            rowIndex: val?.rowIndex || null,
            frequencyMinutes: parseInt(val?.frequencyMinutes, 10) || SWEEP_SCHEDULE_DEFAULTS[category] || 30,
            lastCheckedAt: val?.lastCheckedAt || "",
          };
        }
        for (const category of Object.keys(SWEEP_SCHEDULE_DEFAULTS)) {
          if (!schedule[category]) {
            schedule[category] = { rowIndex: null, frequencyMinutes: SWEEP_SCHEDULE_DEFAULTS[category], lastCheckedAt: "" };
          }
        }
        return schedule;
      }
    } catch (_) { }
  }

  const resp = await sheets.spreadsheets.values.get({
    spreadsheetId: automationCommanderSheetId,
    range: `${SWEEP_SCHEDULE_TAB}!A2:C10`,
  });
  const rows = resp.data.values || [];
  const schedule = {};
  rows.forEach((row, i) => {
    const category = String(row[0] || "").trim().toLowerCase();
    if (!category) return;
    schedule[category] = {
      rowIndex: i + 2,
      frequencyMinutes: parseInt(row[1], 10) || SWEEP_SCHEDULE_DEFAULTS[category] || 30,
      lastCheckedAt: row[2] || "",
    };
  });
  for (const category of Object.keys(SWEEP_SCHEDULE_DEFAULTS)) {
    if (!schedule[category]) {
      schedule[category] = { rowIndex: null, frequencyMinutes: SWEEP_SCHEDULE_DEFAULTS[category], lastCheckedAt: "" };
    }
  }
  return schedule;
}

export function isCategoryDue_(categoryEntry) {
  if (!categoryEntry.lastCheckedAt) return true;
  const last = new Date(categoryEntry.lastCheckedAt);
  if (isNaN(last.getTime())) return true;
  const elapsedMinutes = (Date.now() - last.getTime()) / 60000;
  return elapsedMinutes >= categoryEntry.frequencyMinutes;
}

const _localSysConfigQueues = new Map();

/**
 * Serializes concurrent read-modify-write updates to a `system_config` JSONB row
 * using a distributed Redis lock (with in-process queue fallback) + fresh DB read.
 */
export async function mutateSystemConfigJsonbWithLock(
  supabase,
  key,
  mutatorFn,
  { description = "", updatedBy = "System", lockTtlSecs = 10, maxWaitMs = 4000 } = {}
) {
  if (!supabase || !key || typeof mutatorFn !== "function") {
    throw new Error("mutateSystemConfigJsonbWithLock requires supabase, key, and mutatorFn.");
  }
  const cleanKey = String(key).trim();
  const prevChain = _localSysConfigQueues.get(cleanKey) || Promise.resolve();
  /** @type {(value?: any) => void} */
  let releaseLocal = () => {};
  const currentChain = new Promise((res) => { releaseLocal = res; });
  _localSysConfigQueues.set(cleanKey, prevChain.then(() => currentChain, () => currentChain));

  await prevChain.catch(() => {});
  await ensureRedisConnected(400).catch(() => {});
  const redisLockKey = `pulse:sys_cfg_lock:${cleanKey}`;
  const lockToken = crypto.randomUUID();
  let redisLockHeld = false;
  try {
    const deadline = Date.now() + maxWaitMs;
    while (redisClient?.isOpen && Date.now() < deadline) {
      try {
        const ok = await redisClient.set(redisLockKey, lockToken, { NX: true, EX: lockTtlSecs });
        if (ok) {
          redisLockHeld = true;
          break;
        }
      } catch {
        break;
      }
      await new Promise((r) => setTimeout(r, 60));
    }
    if (redisClient?.isOpen && !redisLockHeld) {
      throw new Error(`System config lock busy for [${cleanKey}]; please retry.`);
    }

    const { data: existingRow, error: readErr } = await supabase
      .from("system_config")
      .select("value, description")
      .eq("key", cleanKey)
      .maybeSingle();
    if (readErr) {
      throw new Error(`Failed reading system_config[${cleanKey}]: ${readErr.message}`);
    }
    const rawPrev = existingRow?.value && typeof existingRow.value === "object" ? existingRow.value : null;
    const prevSnapshot = rawPrev ? structuredClone(rawPrev) : null;
    const nextVal = await mutatorFn(rawPrev ? structuredClone(rawPrev) : null);
    if (nextVal === undefined) {
      return prevSnapshot;
    }

    const effDesc = description || existingRow?.description || "";
    if (typeof supabase.rpc === "function" && nextVal && typeof nextVal === "object" && !Array.isArray(nextVal)) {
      const beforeObj = prevSnapshot && typeof prevSnapshot === "object" && !Array.isArray(prevSnapshot) ? prevSnapshot : {};
      const topPatch = {};
      for (const [k, v] of Object.entries(nextVal)) {
        if (k === "__proto__" || k === "constructor" || k === "prototype") continue;
        if (JSON.stringify(v) !== JSON.stringify(beforeObj[k])) topPatch[k] = v;
      }
      const deletedKeys = [];
      for (const k of Object.keys(beforeObj)) {
        if (k === "__proto__" || k === "constructor" || k === "prototype") continue;
        if (!Object.prototype.hasOwnProperty.call(nextVal, k)) deletedKeys.push(k);
      }
      const nestedDeletes = deletedKeys.length > 0 ? { "": deletedKeys } : {};
      const { data: rpcData, error: rpcErr } = await supabase.rpc("patch_system_config_jsonb_tx", {
        p_key: cleanKey,
        p_top_patch: topPatch,
        p_nested_patches: {},
        p_nested_deletes: nestedDeletes,
        p_preserve_sub_notes: false,
        p_min_numeric_cutoff: null,
        p_description: effDesc || null,
        p_updated_by: updatedBy || null,
      });
      if (!rpcErr && rpcData?.ok) {
        return rpcData.value;
      }
      if (rpcErr) {
        const code = String(rpcErr.code || "");
        const msg = String(rpcErr.message || "");
        const isMissing = code === "PGRST202" || code === "42883" || /patch_system_config_jsonb_tx/i.test(msg);
        if (!isMissing) {
          throw new Error(`Failed updating system_config[${cleanKey}] via RPC: ${rpcErr.message}`);
        }
      }
    }

    const { error: upsertErr } = await supabase.from("system_config").upsert(
      {
        key: cleanKey,
        value: nextVal,
        description: effDesc,
        updated_by: updatedBy,
      },
      { onConflict: "key" }
    );
    if (upsertErr) {
      throw new Error(`Failed updating system_config[${cleanKey}]: ${upsertErr.message}`);
    }
    return nextVal;
  } finally {
    if (redisLockHeld && redisClient?.isOpen) {
      try {
        if (typeof redisClient.eval === "function") {
          await redisClient.eval(
            "if redis.call('get', KEYS[1]) == ARGV[1] then return redis.call('del', KEYS[1]) else return 0 end",
            { keys: [redisLockKey], arguments: [lockToken] }
          );
        } else {
          const cur = await redisClient.get(redisLockKey);
          if (cur === lockToken) await redisClient.del(redisLockKey);
        }
      } catch { }
    }
    if (releaseLocal) releaseLocal();
    if (_localSysConfigQueues.get(cleanKey) === currentChain) {
      _localSysConfigQueues.delete(cleanKey);
    }
  }
}

export async function markCategoryChecked_(sheets, automationCommanderSheetId, category, schedule) {
  const nowISO = new Date().toISOString();
  const entry = schedule[category];
  if (isSupabaseConfigured()) {
    try {
      const sb = getSupabaseAdmin();
      if (sb) {
        await mutateSystemConfigJsonbWithLock(
          sb,
          "sweep_schedule",
          (prev) => {
            const base = prev && typeof prev === "object" ? prev : schedule;
            const prevEntry = base?.[category] || entry || {};
            return {
              ...base,
              [category]: {
                ...prevEntry,
                frequencyMinutes: prevEntry.frequencyMinutes || SWEEP_SCHEDULE_DEFAULTS[category] || 30,
                lastCheckedAt: nowISO,
              },
            };
          },
          { description: "Background alert sweep frequencies and last checked timestamps" }
        );
      }
    } catch (schedErr) {
      console.warn("[markCategoryChecked_] Failed persisting sweep_schedule:", schedErr?.message || schedErr);
    }
  }

  if (await isSupabaseControlPlaneActive()) {
    return;
  }

  if (sheets && automationCommanderSheetId) {
    if (entry && entry.rowIndex) {
      await withRetry(() => sheets.spreadsheets.values.update({
        spreadsheetId: automationCommanderSheetId,
        range: `${SWEEP_SCHEDULE_TAB}!C${entry.rowIndex}`,
        valueInputOption: "RAW",
        requestBody: { values: [[nowISO]] },
      }));
    } else {
      await withRetry(() => sheets.spreadsheets.values.append({
        spreadsheetId: automationCommanderSheetId,
        range: `${SWEEP_SCHEDULE_TAB}!A:C`,
        valueInputOption: "RAW",
        requestBody: { values: [[category, (entry && entry.frequencyMinutes) || SWEEP_SCHEDULE_DEFAULTS[category] || 30, nowISO]] },
      }));
    }
  }
}

const CLAUDE_USAGE_STATE_KEY = "claude_usage_state";
const MAX_CLAUDE_USAGE_ROWS = 2000;

function parseClaudeUsageConfigRows_(cfgRows = []) {
  const cfgMap = {};
  for (const row of cfgRows) {
    if (row[0] && row[1] !== undefined) cfgMap[String(row[0]).trim()] = String(row[1]).trim();
  }
  return {
    hourlyLimit: parseInt(cfgMap["hourly_limit"] || "10", 10) || 10,
    dailyLimit: parseInt(cfgMap["daily_limit"] || "30", 10) || 30,
    anomalyThreshold: parseInt(cfgMap["anomaly_threshold"] || "15", 10) || 15,
  };
}

function mapClaudeUsageSheetRows_(usageRows = []) {
  const mapped = [];
  for (const row of usageRows) {
    if (!row?.[0]) continue;
    mapped.push({
      ts: String(row[0]),
      action: String(row[1] ?? ""),
      client: String(row[2] ?? ""),
      alertType: String(row[3] ?? ""),
      tokens: row[4] !== undefined && row[4] !== "" ? Number(row[4]) || row[4] : 0,
      cost: String(row[5] ?? "0"),
    });
  }
  return mapped.slice(-MAX_CLAUDE_USAGE_ROWS);
}

async function readClaudeUsageFromAcSheet_(sheets, acId) {
  const acIdClean = extractSheetIdFromUrl(acId) || acId || getCanonicalAcSheetId();
  if (!acIdClean) {
    return {
      config: { hourlyLimit: 10, dailyLimit: 30, anomalyThreshold: 15 },
      usageRows: [],
    };
  }
  const supaControlPlane = await isSupabaseControlPlaneActive().catch(() => false);
  const activeSheets = sheets || (!supaControlPlane ? await getSheetsClient().catch(() => null) : null);
  if (!activeSheets) {
    return {
      config: { hourlyLimit: 10, dailyLimit: 30, anomalyThreshold: 15 },
      usageRows: [],
    };
  }
  const [cfgResp, usageResp] = await Promise.all([
    withRetry(() => activeSheets.spreadsheets.values.get({ spreadsheetId: acIdClean, range: "ClaudeUsage!A1:B6" })),
    withRetry(() => activeSheets.spreadsheets.values.get({ spreadsheetId: acIdClean, range: "ClaudeUsage!A8:F2000" })),
  ]);
  return {
    config: parseClaudeUsageConfigRows_(cfgResp.data.values || []),
    usageRows: mapClaudeUsageSheetRows_(usageResp.data.values || []),
  };
}

export async function getOrSeedClaudeUsageState_(sheets, automationCommanderSheetId) {
  const sb = getSupabaseAdmin();
  if (!sb) {
    return await readClaudeUsageFromAcSheet_(sheets, automationCommanderSheetId);
  }
  try {
    const { data: existing } = await sb
      .from("system_config")
      .select("value")
      .eq("key", CLAUDE_USAGE_STATE_KEY)
      .maybeSingle();

    if (existing?.value && typeof existing.value === "object" && existing.value.config) {
      const cfg = existing.value.config;
      return {
        config: {
          hourlyLimit: parseInt(cfg.hourlyLimit ?? 10, 10) || 10,
          dailyLimit: parseInt(cfg.dailyLimit ?? 30, 10) || 30,
          anomalyThreshold: parseInt(cfg.anomalyThreshold ?? 15, 10) || 15,
        },
        usageRows: Array.isArray(existing.value.usageRows) ? existing.value.usageRows : [],
        seededAt: existing.value.seededAt || null,
        updatedAt: existing.value.updatedAt || null,
      };
    }
  } catch (err) {
    console.warn("[getOrSeedClaudeUsageState_] Read error:", err.message);
  }

  const supaControlPlane = await isSupabaseControlPlaneActive().catch(() => false);
  let seeded;
  if (supaControlPlane && !sheets) {
    seeded = {
      config: { hourlyLimit: 10, dailyLimit: 30, anomalyThreshold: 15 },
      usageRows: [],
    };
  } else {
    try {
      seeded = await readClaudeUsageFromAcSheet_(sheets, automationCommanderSheetId);
    } catch (sheetErr) {
      console.warn("[getOrSeedClaudeUsageState_] AC sheet seed fallback:", sheetErr.message);
      seeded = {
        config: { hourlyLimit: 10, dailyLimit: 30, anomalyThreshold: 15 },
        usageRows: [],
      };
    }
  }

  const nowIso = new Date().toISOString();
  const payload = {
    config: seeded.config,
    usageRows: seeded.usageRows,
    seededAt: nowIso,
    updatedAt: nowIso,
  };
  const { error: seedUsageErr } = await sb.from("system_config").upsert({
    key: CLAUDE_USAGE_STATE_KEY,
    value: payload,
    description: "Claude API budget limits and usage telemetry migrated from ClaudeUsage tab",
    updated_by: "System (Migration Seed)",
  });
  if (seedUsageErr) {
    console.warn("[getOrSeedClaudeUsageState_] Failed seeding claude_usage_state:", seedUsageErr.message);
  }
  return payload;
}

export async function logClaudeUsage_(sheets, automationCommanderSheetId, clientName, alertType, inputTokens, outputTokens, source) {
  const acIdClean = extractSheetIdFromUrl(automationCommanderSheetId) || automationCommanderSheetId || getCanonicalAcSheetId();
  const costUsd = ((inputTokens || 0) / 1000000 * 3) + ((outputTokens || 0) / 1000000 * 15);
  const entry = {
    ts: new Date().toISOString(),
    action: String(source || "precompute"),
    client: String(clientName || ""),
    alertType: String(alertType || ""),
    tokens: (inputTokens || 0) + (outputTokens || 0),
    cost: costUsd.toFixed(6),
  };

  const sb = getSupabaseAdmin();
  if (sb) {
    const seedState = await getOrSeedClaudeUsageState_(sheets, acIdClean);
    await mutateSystemConfigJsonbWithLock(
      sb,
      CLAUDE_USAGE_STATE_KEY,
      (prev) => {
        const base = prev && typeof prev === "object" && prev.config ? prev : seedState;
        return {
          config: base.config || seedState.config,
          usageRows: [...(Array.isArray(base.usageRows) ? base.usageRows : []), entry].slice(-MAX_CLAUDE_USAGE_ROWS),
          seededAt: base.seededAt || new Date().toISOString(),
          updatedAt: new Date().toISOString(),
        };
      },
      {
        description: "Claude API budget limits and usage telemetry migrated from ClaudeUsage tab",
        updatedBy: "System (Claude Usage)",
      }
    ).catch((e) =>
      console.warn("[logClaudeUsage_] Failed saving Claude usage telemetry:", e?.message || e)
    );
  }

  const supaControlPlane = await isSupabaseControlPlaneActive().catch(() => false);
  if (!supaControlPlane && sheets && acIdClean) {
    await ensureClaudeUsageTab_(sheets, acIdClean);
    await withRetry(() => sheets.spreadsheets.values.append({
      spreadsheetId: acIdClean,
      range: "ClaudeUsage!A:F",
      valueInputOption: "RAW",
      requestBody: {
        values: [[
          entry.ts,
          entry.action,
          entry.client,
          entry.alertType,
          entry.tokens,
          entry.cost,
        ]],
      },
    }));
  }
  console.log(`  📊 Logged Claude usage: ${clientName} ${alertType} - ${inputTokens}+${outputTokens} tokens, $${costUsd.toFixed(4)}`);
}

export async function getClaudeSettingsPayload(sheets, automationCommanderSheetId) {
  const acIdClean = extractSheetIdFromUrl(automationCommanderSheetId) || automationCommanderSheetId || getCanonicalAcSheetId();
  if (!isSupabaseConfigured() && !acIdClean) {
    throw new Error("Missing automationCommanderSheetId");
  }
  const state = await getOrSeedClaudeUsageState_(sheets, acIdClean);
  const { hourlyLimit, dailyLimit, anomalyThreshold } = state.config;
  const usageRows = state.usageRows || [];

  const now = new Date();
  const todayStr = now.toISOString().slice(0, 10);
  const curHour = now.getUTCHours();

  let todayCalls = 0, todayCost = 0, hourCalls = 0, hourCost = 0, weeklyCalls = 0, weeklyCost = 0;
  const weekAgo = new Date(now.getTime() - 7 * 86400000);
  const recentRows = [];

  for (const row of usageRows) {
    const ts = row?.ts ? new Date(row.ts) : null;
    if (!ts || isNaN(ts.getTime())) continue;
    const cost = parseFloat(row.cost || "0") || 0;
    if (ts >= weekAgo) { weeklyCalls++; weeklyCost += cost; }
    if (ts.toISOString().slice(0, 10) === todayStr) {
      todayCalls++; todayCost += cost;
      if (ts.getUTCHours() === curHour) { hourCalls++; hourCost += cost; }
    }
    recentRows.push({
      ts: row.ts,
      action: row.action,
      client: row.client,
      alertType: row.alertType,
      tokens: row.tokens,
      cost: row.cost,
    });
  }
  recentRows.sort((a, b) => new Date(b.ts).getTime() - new Date(a.ts).getTime());

  return {
    config: { hourlyLimit, dailyLimit, anomalyThreshold },
    usage: {
      today: { calls: todayCalls, cost: todayCost.toFixed(4) },
      thisHour: { calls: hourCalls, cost: hourCost.toFixed(4) },
      week: { calls: weeklyCalls, cost: weeklyCost.toFixed(4) },
    },
    recentRows: recentRows.slice(0, 50),
  };
}

export async function handleGetClaudeSettings(req, res, sheets) {
  if (!(await requireSystemOrAdmin_(req, res))) return;
  const { automationCommanderSheetId: acId } = req.body || {};
  const acIdClean = extractSheetIdFromUrl(acId) || acId || getCanonicalAcSheetId();
  if (!isSupabaseConfigured() && !acIdClean) {
    return res.status(400).json({ success: false, error: "Missing automationCommanderSheetId" });
  }
  try {
    const payload = await getClaudeSettingsPayload(sheets, acIdClean);
    return res.status(200).json({
      success: true,
      ...payload,
    });
  } catch (err) {
    console.error("❌ get_claude_settings error:", err);
    return res.status(500).json({ success: false, error: err.message });
  }
}

export async function handleSaveClaudeSettings(req, res, sheets) {
  if (!(await requireSystemOrAdmin_(req, res))) return;
  const { automationCommanderSheetId: acId, hourlyLimit, dailyLimit, anomalyThreshold } = req.body || {};
  const acIdClean = extractSheetIdFromUrl(acId) || acId || getCanonicalAcSheetId();
  if (!isSupabaseConfigured() && !acIdClean) {
    return res.status(400).json({ success: false, error: "Missing automationCommanderSheetId" });
  }
  try {
    const nextConfig = {
      hourlyLimit: parseInt(hourlyLimit, 10) || 10,
      dailyLimit: parseInt(dailyLimit, 10) || 30,
      anomalyThreshold: parseInt(anomalyThreshold, 10) || 15,
    };

    const sb = getSupabaseAdmin();
    if (sb) {
      const seedState = await getOrSeedClaudeUsageState_(sheets, acIdClean);
      await mutateSystemConfigJsonbWithLock(
        sb,
        CLAUDE_USAGE_STATE_KEY,
        (prev) => {
          const base = prev && typeof prev === "object" ? prev : seedState;
          return {
            config: nextConfig,
            usageRows: (Array.isArray(base.usageRows) ? base.usageRows : []).slice(-MAX_CLAUDE_USAGE_ROWS),
            seededAt: base.seededAt || new Date().toISOString(),
            updatedAt: new Date().toISOString(),
          };
        },
        {
          description: "Claude API budget limits and usage telemetry migrated from ClaudeUsage tab",
          updatedBy: "System (Claude Usage)",
        }
      );
    }

    const supaControlPlane = await isSupabaseControlPlaneActive().catch(() => false);
    if (!supaControlPlane && sheets && acIdClean) {
      await ensureClaudeUsageTab_(sheets, acIdClean);
      await sheets.spreadsheets.values.update({
        spreadsheetId: acIdClean,
        range: "ClaudeUsage!B2:B4",
        valueInputOption: "RAW",
        requestBody: { values: [[nextConfig.hourlyLimit], [nextConfig.dailyLimit], [nextConfig.anomalyThreshold]] },
      });
    }
    return res.status(200).json({ success: true });
  } catch (err) {
    console.error("❌ save_claude_settings error:", err);
    return res.status(500).json({ success: false, error: err.message });
  }
}

export async function handleCheckClaudeBudget(req, res, sheets) {
  const { automationCommanderSheetId: acId } = req.body || {};
  const acIdClean = extractSheetIdFromUrl(acId) || acId || getCanonicalAcSheetId();
  if (!isSupabaseConfigured() && !acIdClean) return res.status(200).json({ allowed: true });
  try {
    const state = await getOrSeedClaudeUsageState_(sheets, acIdClean);
    const hourlyLimit = state.config?.hourlyLimit || 10;
    const dailyLimit = state.config?.dailyLimit || 30;

    const now = new Date();
    const todayStr = now.toISOString().slice(0, 10);
    const curHour = now.getUTCHours();
    let hourCalls = 0, dayCalls = 0;

    for (const row of (state.usageRows || [])) {
      const ts = row?.ts ? new Date(row.ts) : null;
      if (!ts || isNaN(ts.getTime())) continue;
      if (ts.toISOString().slice(0, 10) === todayStr) {
        dayCalls++;
        if (ts.getUTCHours() === curHour) hourCalls++;
      }
    }

    if (dayCalls >= dailyLimit) return res.status(200).json({ allowed: false, reason: `Daily limit reached (${dayCalls}/${dailyLimit})` });
    if (hourCalls >= hourlyLimit) return res.status(200).json({ allowed: false, reason: `Hourly limit reached (${hourCalls}/${hourlyLimit})` });
    return res.status(200).json({ allowed: true, hourCalls, dayCalls, hourlyLimit, dailyLimit });
  } catch (err) {
    console.error("❌ check_claude_budget error:", err);
    return res.status(200).json({ allowed: true });
  }
}

export async function handleLogClaudeUsage(req, res, sheets) {
  if (!(await requireSystemOrAdmin_(req, res))) return;
  const { automationCommanderSheetId, source, clientName, alertType, inputTokens, outputTokens } = req.body;
  try {
    await logClaudeUsage_(sheets, automationCommanderSheetId, clientName, alertType, inputTokens, outputTokens, source);
    return res.status(200).json({ success: true });
  } catch (err) {
    console.error("❌ log_claude_usage route error:", err);
    return res.status(200).json({ success: false, error: err?.message || "Failed to log Claude usage." });
  }
}

export async function handleGetAppLog(req, res, sheets) {
  if (!(await requireSystemOrAdmin_(req, res))) return;
  const APP_LOG_SHEET_ID = "1v1N5ymNkcUCSPfzEGJxE43ylgGN95iyZmhKgnz62OQQ";
  try {
    const resp = await sheets.spreadsheets.values.get({
      spreadsheetId: APP_LOG_SHEET_ID,
      range: "AppLogPull!A1:V1000",
      valueRenderOption: "FORMATTED_VALUE",
    });
    const rawRows = resp.data.values || [];
    const rows = rawRows.filter(row =>
      row.some(cell => String(cell ?? "").trim() !== "")
    );
    console.log(`  ✅ App Log: ${rows.length} non-empty rows loaded`);
    return res.status(200).json({ success: true, rows });
  } catch (err) {
    console.error("❌ get_app_log error:", err);
    return res.status(500).json({ success: false, error: err.message });
  }
}

export async function handleGetSweepSchedule(req, res, sheets) {
  if (!(await requireSystemOrAdmin_(req, res))) return;
  const { automationCommanderSheetId: acIdGetSchedule } = req.body;
  const cpActive = await isSupabaseControlPlaneActive();
  if (!cpActive && !acIdGetSchedule) return res.status(400).json({ success: false, error: "Missing automationCommanderSheetId" });
  try {
    if (!cpActive) {
      await ensureSweepScheduleTab(sheets, acIdGetSchedule);
    }
    const schedule = await readSweepSchedule_(sheets, acIdGetSchedule);
    return res.status(200).json({ success: true, schedule });
  } catch (err) {
    console.error("❌ get_sweep_schedule error:", err);
    return res.status(500).json({ success: false, error: err.message });
  }
}

export async function handleSaveSweepFrequency(req, res, sheets) {
  if (!(await requireSystemOrAdmin_(req, res))) return;
  const { automationCommanderSheetId: acIdSaveFreq, category, frequencyMinutes } = req.body;
  const cpActive = await isSupabaseControlPlaneActive();
  if (!cpActive && !acIdSaveFreq) return res.status(400).json({ success: false, error: "Missing automationCommanderSheetId" });
  const normalisedCategory = String(category || "").trim().toLowerCase();
  if (!SWEEP_SCHEDULE_DEFAULTS[normalisedCategory]) {
    return res.status(400).json({ success: false, error: `Unknown category: ${category}` });
  }
  const freqNum = parseInt(frequencyMinutes, 10);
  if (!freqNum || freqNum < 1) {
    return res.status(400).json({ success: false, error: `Invalid frequencyMinutes: ${frequencyMinutes}` });
  }
  try {
    if (!cpActive) {
      await ensureSweepScheduleTab(sheets, acIdSaveFreq);
    }
    const schedule = await readSweepSchedule_(sheets, acIdSaveFreq);
    const entry = schedule[normalisedCategory];
    if (isSupabaseConfigured()) {
      const sb = getSupabaseAdmin();
      if (sb) {
        await mutateSystemConfigJsonbWithLock(
          sb,
          "sweep_schedule",
          (prev) => {
            const base = prev && typeof prev === "object" ? prev : schedule;
            const prevEntry = base?.[normalisedCategory] || entry || {};
            return {
              ...base,
              [normalisedCategory]: {
                ...prevEntry,
                frequencyMinutes: freqNum,
                lastCheckedAt: prevEntry.lastCheckedAt || "",
              },
            };
          },
          { description: "Background alert sweep frequencies and last checked timestamps" }
        );
      }
    }

    if (!cpActive && sheets && acIdSaveFreq) {
      if (entry && entry.rowIndex) {
        await sheets.spreadsheets.values.update({
          spreadsheetId: acIdSaveFreq,
          range: `${SWEEP_SCHEDULE_TAB}!B${entry.rowIndex}`,
          valueInputOption: "RAW",
          requestBody: { values: [[freqNum]] },
        });
      } else {
        await sheets.spreadsheets.values.append({
          spreadsheetId: acIdSaveFreq,
          range: `${SWEEP_SCHEDULE_TAB}!A:C`,
          valueInputOption: "RAW",
          requestBody: { values: [[normalisedCategory, freqNum, ""]] },
        });
      }
    }
    console.log(`✅ save_sweep_frequency: ${normalisedCategory} → ${freqNum} min`);
    return res.status(200).json({ success: true });
  } catch (err) {
    console.error("❌ save_sweep_frequency error:", err);
    return res.status(500).json({ success: false, error: err.message });
  }
}

export async function handleTriggerAgentRun(req, res, sheets) {
  const { clientName: targetClientName, types } = req.body;
  const acSheetId = getCanonicalAcSheetId();
  if (!acSheetId || !targetClientName || !Array.isArray(types) || types.length === 0) {
    return res.status(400).json({ success: false, error: "Missing automationCommanderSheetId, clientName, or types" });
  }
  const sessionUser = req._liveSessionUser || (await resolveLiveSessionUser(req, res)) || getSessionUser(req);
  if (!req.isSystemAuthorized && (!sessionUser || isReadOnlySession(sessionUser) || (!sessionUser.isAdmin && !isUserAuthorizedForClient(sessionUser, targetClientName)))) {
    return res.status(403).json({ success: false, error: "Forbidden: Access denied to this client." });
  }
  const execControls = await getGlobalExecutionControls({ bypassCache: true });
  if (!execControls.automationsEnabled) {
    return res.status(409).json({
      success: false,
      pausedByGlobalControl: true,
      error: "Automations are currently paused globally. Switch the Automations toggle on from the Home page to run automation sequences.",
    });
  }
  const rawSecret = process.env.CRON_SECRET || process.env.AGENT_TRIGGER_SECRET || "";
  const agentSecret = String(rawSecret).replace(/^["']|["']$/g, '').trim();
  if (!agentSecret) {
    return res.status(500).json({ success: false, error: "AGENT_TRIGGER_SECRET is not configured on server" });
  }
  try {
    const supaCtx = await resolveSupabaseSheetContext({ clientName: targetClientName });
    if (supaCtx && supaCtx.masterMode === "supabase") {
      const runId = `${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
      const activeRunObj = { runId, clientName: targetClientName, types, startedAt: Date.now(), status: "running" };
      await redisClient.set(`active_agent_run:${targetClientName}`, JSON.stringify(activeRunObj), { EX: 1800 });
      await redisClient.set("active_agent_run:latest", JSON.stringify(activeRunObj), { EX: 1800 });

      const progressKey = `agent_run:${targetClientName}:${runId}`;
      const liveEntries = [
        {
          stage: "init",
          message: `Starting automation run for [${types.join(", ")}] (${targetClientName})...`,
          at: new Date().toISOString(),
        },
      ];
      await redisClient.set(
        progressKey,
        JSON.stringify({
          entries: liveEntries,
          done: false,
        }),
        { EX: 1800 }
      );

      const nativeTask = (async () => {
        try {
          const syncType = types.length === 1 ? types[0] : "all";
          const syncRes = await runNativeMasterSync({
            sheets,
            clientName: targetClientName,
            syncType,
            types,
            runId,
            onProgress: async (prog) => {
              if (!prog || !prog.message) return;
              liveEntries.push({
                stage: prog.stage || "info",
                message: prog.message,
                at: new Date().toISOString(),
              });
              await redisClient
                .set(progressKey, JSON.stringify({ entries: liveEntries, done: Boolean(prog.done) }), { EX: 1800 })
                .catch(() => { });
            },
            userEmail: sessionUser?.email || "System",
          });
          liveEntries.push({
            stage: "done",
            message: `All requested sequences complete (${syncRes.comparisons?.invDiscrepancyCount ?? 0} invoice flags, ${syncRes.comparisons?.dirDiscrepancyCount ?? 0} expense flags).`,
            at: new Date().toISOString(),
          });
          await redisClient.set(progressKey, JSON.stringify({ entries: liveEntries, done: true }), { EX: 1800 });
          await redisClient.set(
            `active_agent_run:${targetClientName}`,
            JSON.stringify({
              runId,
              clientName: targetClientName,
              status: "completed",
              done: true,
              completedAt: Date.now(),
            }),
            { EX: 600 }
          );
        } catch (err) {
          await redisClient.set(
            progressKey,
            JSON.stringify({
              entries: [{ stage: "error", message: err.message, at: new Date().toISOString() }],
              done: true,
            }),
            { EX: 1800 }
          );
          await redisClient.set(
            `active_agent_run:${targetClientName}`,
            JSON.stringify({
              runId,
              clientName: targetClientName,
              status: "error",
              error: err.message,
              completedAt: Date.now(),
            }),
            { EX: 600 }
          );
        }
      })();

      waitUntil(nativeTask);
      return res.status(200).json({ success: true, triggered: types, runId, engine: "supabase" });
    }

    return res.status(404).json({
      success: false,
      error: `Client "${targetClientName}" is not registered in the Supabase master engine.`,
    });
  } catch (err) {
    console.error(`trigger_agent_run error for "${targetClientName}":`, err);
    return res.status(500).json({ success: false, error: err.message || "Failed to trigger agent run." });
  }
}

export async function handleAgentProgress(req, res) {
  const { secret: progressSecret, clientName: progressClientName, runId: progressRunId, stage, message, done } = req.body;
  const cleanProgressSecret = String(progressSecret || "").replace(/^["']|["']$/g, '').trim();
  const validSecrets = [
    process.env.AGENT_TRIGGER_SECRET,
    process.env.CRON_SECRET
  ].filter(Boolean).map(s => String(s).replace(/^["']|["']$/g, '').trim());

  if (!cleanProgressSecret || !validSecrets.some(s => safeCompareSecret(cleanProgressSecret, s))) {
    return res.status(200).json({ success: false, error: "Invalid secret" });
  }
  if (!progressClientName || !progressRunId) {
    return res.status(400).json({ success: false, error: "Missing clientName or runId" });
  }
  try {
    const progressKey = `agent_run:${progressClientName}:${progressRunId}`;
    const existingRaw = await redisClient.get(progressKey);
    const existing = existingRaw ? JSON.parse(existingRaw) : { entries: [], done: false };
    existing.entries.push({ stage: stage || "", message: message || "", at: new Date().toISOString() });
    if (done) {
      existing.done = true;
      await redisClient.set(`active_agent_run:${progressClientName}`, JSON.stringify({
        runId: progressRunId, clientName: progressClientName, status: "completed", done: true, completedAt: Date.now()
      }), { EX: 600 }).catch(() => { });
    }
    await redisClient.set(progressKey, JSON.stringify(existing), { EX: 1800 });
    return res.status(200).json({ success: true });
  } catch (err) {
    console.error(`agent_progress error for "${progressClientName}"/"${progressRunId}":`, err);
    return res.status(500).json({ success: false, error: err.message });
  }
}

export async function handleGetAgentRunProgress(req, res) {
  const { clientName: pollClientName, runId: pollRunId } = req.body;
  if (!pollClientName || !pollRunId) {
    return res.status(400).json({ success: false, error: "Missing clientName or runId" });
  }
  const sessionUser = getSessionUser(req);
  if (!req.isSystemAuthorized && sessionUser && !sessionUser.isAdmin) {
    if (!isUserAuthorizedForClient(sessionUser, pollClientName)) {
      return res.status(403).json({ success: false, error: "Forbidden: Access denied to this client." });
    }
  }
  try {
    const progressKey = `agent_run:${pollClientName}:${pollRunId}`;
    const raw = await redisClient.get(progressKey);
    const data = raw ? JSON.parse(raw) : { entries: [], done: false };
    return res.status(200).json({ success: true, entries: data.entries, done: data.done });
  } catch (err) {
    console.error(`❌ get_agent_run_progress error for "${pollClientName}"/"${pollRunId}":`, err);
    return res.status(500).json({ success: false, error: err.message });
  }
}

export async function handleGetActiveAgentRun(req, res) {
  const { clientName } = req.body || {};
  const sessionUser = getSessionUser(req);
  try {
    let key = clientName ? `active_agent_run:${clientName}` : "active_agent_run:latest";
    const raw = await redisClient.get(key);
    if (!raw) return res.status(200).json({ success: true, activeRun: null });
    const activeRun = JSON.parse(raw);
    if (!req.isSystemAuthorized && sessionUser && !sessionUser.isAdmin) {
      if (!activeRun?.clientName || !isUserAuthorizedForClient(sessionUser, activeRun.clientName)) {
        return res.status(200).json({ success: true, activeRun: null });
      }
    }
    return res.status(200).json({ success: true, activeRun });
  } catch (err) {
    console.error("❌ get_active_agent_run error:", err);
    return res.status(500).json({ success: false, error: err.message });
  }
}

/**
 * DECOMMISSIONED SECURITY STUB:
 * Global application secrets (CRON_SECRET, PULSE_INTERNAL_SECRET, VERCEL_BYPASS_TOKEN, AGENT_TRIGGER_SECRET)
 * must never be broadcast to external or retiring legacy Master GAS WebApp URLs.
 * Master Google Sheets are retiring in favour of Supabase Masters; rotate global secrets in Vercel once retired.
 */
export async function handleSyncAllMasterScriptSecrets(req, res, _sheets) {
  return res.status(410).json({
    success: false,
    decommissioned: true,
    validatedTargetCount: 0,
    error: "Global secret broadcasting via sync_script_secrets has been disabled. Legacy Master Google Sheets are retired in favour of Supabase Masters."
  });
}

export async function handleResolveCrmSyncBlock(req, res, sheets) {
  const sessionUser = getSessionUser(req);
  if (!req.isSystemAuthorized && (!sessionUser || isReadOnlySession(sessionUser))) {
    return res.status(403).json({ success: false, error: "Forbidden: Active write-enabled session required." });
  }

  const {
    mode,
    clientName,
    clientSheetId,
    masterSheetId,
    alertKey = "",
    rowIndex = null,
    sessionId = "",
  } = req.body || {};

  const cleanClientName = String(clientName || "").trim();
  const cleanMode = String(mode || "").trim().toLowerCase();
  if (!cleanClientName || (cleanMode !== "override" && cleanMode !== "retry")) {
    return res.status(400).json({
      success: false,
      error: "Missing or invalid clientName or mode (expected 'override' or 'retry').",
    });
  }

  if (!req.isSystemAuthorized && !sessionUser.isAdmin && !isUserAuthorizedForClient(sessionUser, cleanClientName)) {
    return res.status(403).json({ success: false, error: "Forbidden: Access denied to this client." });
  }

  const acId = getCanonicalAcSheetId();
  const userEmail = sessionUser?.email || "PMA User";
  const isOverride = cleanMode === "override";

  try {
    const supaCtx = await resolveSupabaseSheetContext({ clientName: cleanClientName });
    if (supaCtx) {
      if (clientSheetId) {
        const rawCId = unwrapSheetId(extractSheetIdFromUrl(clientSheetId) || String(clientSheetId).trim());
        const validClientIds = new Set(
          [supaCtx.clientSheetId, supaCtx.normalizedKey ? `sb-client-${supaCtx.normalizedKey}` : ""].filter(Boolean)
        );
        if (rawCId && validClientIds.size > 0 && !validClientIds.has(rawCId)) {
          return res.status(403).json({ success: false, error: "Forbidden: Client sheet reference mismatch." });
        }
      }
      if (masterSheetId) {
        const rawMId = unwrapSheetId(extractSheetIdFromUrl(masterSheetId) || String(masterSheetId).trim());
        const validMasterIds = new Set(
          [supaCtx.masterSheetId, supaCtx.normalizedKey ? `sb-master-${supaCtx.normalizedKey}` : ""].filter(Boolean)
        );
        if (rawMId && validMasterIds.size > 0 && !validMasterIds.has(rawMId)) {
          return res.status(403).json({ success: false, error: "Forbidden: Master sheet reference mismatch." });
        }
      }
    }

    if (supaCtx && supaCtx.masterMode === "supabase") {
      const syncRes = await runNativeMasterSync({
        sheets,
        clientName: supaCtx.clientName,
        syncType: "crm",
        types: ["crm"],
        userEmail,
        allowCrmSwingOverride: isOverride,
        overrideApprovedBy: userEmail,
      });

      if (syncRes?.crmSyncBlocked) {
        const blk = syncRes.crmSyncBlocked;
        return res.status(200).json({
          success: true,
          resolved: false,
          stillBlocked: true,
          blockInfo: blk,
          message: `${blk.crmTool || "CRM"} still returned ${blk.incomingCount} jobs vs ${blk.existingCount} in Pulse (${blk.delta >= 0 ? "+" : ""}${blk.pctChange}%). Fix the CRM filter or approve override to continue.`,
        });
      }

      await clearCachedProactiveTypeForClient({
        sheets,
        acId,
        clientName: supaCtx.clientName,
        alertType: "crm_sync_blocked",
        alertKey: alertKey || `crm_sync_blocked|${supaCtx.clientName}`,
        rowIndex,
        sessionId,
        sessionUser,
        isSystemAuthorized: Boolean(req.isSystemAuthorized),
      });

      await invalidatePmaClientCache(supaCtx.clientSheetId, supaCtx.masterSheetId, ["jobs", "views"]).catch(() => { });

      await logPmaActivity(sheets, {
        automationCommanderSheetId: acId,
        clientName: supaCtx.clientName,
        category: "CRM",
        action: isOverride ? "CRM Sync Override Approved" : "CRM Sync Retried",
        summary: isOverride
          ? `Approved CRM job-count swing override for ${supaCtx.clientName} and completed CRM sync (${syncRes?.crmDealsPulled ?? 0} CRM jobs) by ${userEmail}`
          : `Retried CRM sync for ${supaCtx.clientName} (${syncRes?.crmDealsPulled ?? 0} CRM jobs) and cleared paused-sync alert by ${userEmail}`,
        details: { mode: cleanMode, crmDealsPulled: syncRes?.crmDealsPulled ?? 0, userEmail },
      }).catch(() => { });

      return res.status(200).json({
        success: true,
        resolved: true,
        stillBlocked: false,
        crmDealsPulled: syncRes?.crmDealsPulled ?? 0,
        message: isOverride
          ? "Override approved and CRM sync completed."
          : "CRM sync completed and paused-sync alert cleared.",
      });
    }

    return res.status(404).json({
      success: false,
      error: `Client "${cleanClientName}" is not registered in the Supabase master engine.`,
    });
  } catch (err) {
    console.error(`resolve_crm_sync_block error for "${cleanClientName}":`, err);
    return res.status(500).json({ success: false, error: err.message || "Failed to resolve CRM sync pause." });
  }
}

export async function handleResolveCrmDataCorrection(req, res, sheets) {
  const sessionUser = getSessionUser(req);
  if (!req.isSystemAuthorized && (!sessionUser || isReadOnlySession(sessionUser))) {
    return res.status(403).json({ success: false, error: "Forbidden: Active write-enabled session required." });
  }

  const {
    mode = "use_alternative_dates",
    clientName,
    clientSheetId,
    masterSheetId,
    projectCode,
    rawFingerprint,
    startDate = "",
    endDate = "",
    stage = "",
    confirmClosedMonth = false,
    alertKey = "",
    rowIndex = null,
    sessionId = "",
  } = req.body || {};

  const cleanClientName = String(clientName || "").trim();
  const cleanMode = String(mode || "").trim().toLowerCase();
  const cleanCode = String(projectCode || "").trim();
  const cleanFp = String(rawFingerprint || "").trim().toLowerCase();
  const allowedModes = new Set(["use_alternative_dates", "apply_paused_dates", "keep_existing_dates"]);

  if (!cleanClientName || !cleanCode || !cleanFp || !allowedModes.has(cleanMode)) {
    return res.status(400).json({
      success: false,
      error: "Missing or invalid clientName, projectCode, rawFingerprint, or resolution mode.",
    });
  }

  const isSysAdmin = Boolean(req.isSystemAuthorized || (!sessionUser?.isReadOnly && (sessionUser?.isAdmin || sessionUser?.role === "Admin")));
  if (!req.isSystemAuthorized && !sessionUser.isAdmin && !isUserAuthorizedForClient(sessionUser, cleanClientName)) {
    return res.status(403).json({ success: false, error: "Forbidden: Access denied to this client." });
  }

  const acId = getCanonicalAcSheetId();
  const userEmail = sessionUser?.email || "PMA User";

  try {
    if (!req.isSystemAuthorized && sessionUser) {
      for (const sid of [clientSheetId, masterSheetId].filter(Boolean)) {
        const auth = await verifyUserAuthorizedForSheet(sessionUser, sid, cleanClientName, sheets);
        if (!auth.authorized) {
          return res.status(auth.status || 403).json({
            success: false,
            error: isSysAdmin ? auth.error : sanitizeSpreadsheetTerms(auth.error || "Forbidden: Access denied to this client."),
          });
        }
      }
    }

    const supaCtx = await resolveSupabaseSheetContext({ clientName: cleanClientName });
    if (!supaCtx || !supaCtx.clientId || supaCtx.masterMode !== "supabase") {
      return res.status(400).json({
        success: false,
        error: "CRM data correction overrides are only supported for active native clients.",
      });
    }

    if (clientSheetId) {
      const rawCId = unwrapSheetId(extractSheetIdFromUrl(clientSheetId) || String(clientSheetId).trim());
      const validClientIds = new Set(
        [supaCtx.clientSheetId, supaCtx.normalizedKey ? `sb-client-${supaCtx.normalizedKey}` : ""].filter(Boolean)
      );
      if (rawCId && validClientIds.size > 0 && !validClientIds.has(rawCId)) {
        return res.status(403).json({ success: false, error: "Forbidden: Client reference mismatch." });
      }
    }
    if (masterSheetId) {
      const rawMId = unwrapSheetId(extractSheetIdFromUrl(masterSheetId) || String(masterSheetId).trim());
      const validMasterIds = new Set(
        [supaCtx.masterSheetId, supaCtx.normalizedKey ? `sb-master-${supaCtx.normalizedKey}` : ""].filter(Boolean)
      );
      if (rawMId && validMasterIds.size > 0 && !validMasterIds.has(rawMId)) {
        return res.status(403).json({ success: false, error: "Forbidden: Client reference mismatch." });
      }
    }

    const connState = await loadConnectorContextState(supaCtx);
    const scriptProps = connState?.scriptProps || {};
    const { existingCorrectionsByKey, overridesByKey } = parseCrmSanitizerProps(scriptProps);
    const corrKey = buildCrmCorrectionKey(cleanCode, cleanFp);
    const activeEntry = existingCorrectionsByKey.get(corrKey) || null;
    const effStage = String(activeEntry?.stage || stage || "Pipeline").trim();

    let overrideRecord = null;
    let resolutionSummary = "";

    if (cleanMode === "keep_existing_dates") {
      overrideRecord = {
        projectCode: cleanCode,
        rawFingerprint: cleanFp,
        keepExistingConfirmedDates: true,
        allowClosedMonth: true,
        updatedBy: userEmail,
        updatedAt: new Date().toISOString(),
      };
      resolutionSummary = `Kept existing Confirmed dates for ${cleanCode} until CRM changes`;
    } else {
      const effStartRaw = cleanMode === "apply_paused_dates" && !startDate
        ? (activeEntry?.proposedValues?.startIso || "")
        : startDate;
      const effEndRaw = cleanMode === "apply_paused_dates" && !endDate
        ? (activeEntry?.proposedValues?.endIso || "")
        : endDate;

      const dateCheck = validateDateRange(effStartRaw, effEndRaw, {
        allowNoEndDate: isNoEndDateSentinel(effEndRaw),
        requireStart: true,
        requireEnd: true,
      });
      if (!dateCheck.valid) {
        return res.status(400).json({ success: false, error: dateCheck.error || "Please enter valid start and end dates." });
      }

      const pStart = parseOrRepairCrmDateCell_(effStartRaw);
      const pEnd = isNoEndDateSentinel(effEndRaw)
        ? { valid: true, serial: NO_END_DATE_SERIAL }
        : parseOrRepairCrmDateCell_(effEndRaw);

      if (!pStart.valid || !Number.isFinite(pStart.serial) || !pEnd.valid || !Number.isFinite(pEnd.serial) || pEnd.serial < pStart.serial) {
        return res.status(400).json({ success: false, error: "End date cannot be earlier than start date." });
      }

      if (effStage === "Confirmed" && !confirmClosedMonth) {
        const closedMeta = await loadClientClosedMonthsMeta(supaCtx, {
          keyInfoGrid: connState?.keyInfoGrid || [],
        });
        const sClosed = isSerialInClosedMonth(pStart.serial, closedMeta);
        const eClosed = isSerialInClosedMonth(pEnd.serial, closedMeta);
        if (sClosed.isClosed || eClosed.isClosed) {
          const closedLabel = (sClosed.isClosed ? sClosed.monthLabel : eClosed.monthLabel) || closedMeta?.latestClosedLabel || "a closed month";
          return res.status(200).json({
            success: true,
            resolved: false,
            requiresClosedMonthConfirm: true,
            closedMonthLabel: closedLabel,
            message: `These dates include ${closedLabel}, which is already closed (actuals). Confirm if you want to apply them to Confirmed jobs anyway.`,
          });
        }
      }

      overrideRecord = {
        projectCode: cleanCode,
        rawFingerprint: cleanFp,
        startSerial: pStart.serial,
        endSerial: pEnd.serial,
        allowClosedMonth: Boolean(confirmClosedMonth || cleanMode === "apply_paused_dates"),
        updatedBy: userEmail,
        updatedAt: new Date().toISOString(),
      };
      resolutionSummary = `Applied ${formatSerialDisplay(pStart.serial)} to ${formatSerialDisplay(pEnd.serial)} for ${cleanCode}`;
    }

    const nextOverrides = Object.create(null);
    for (const [k, v] of overridesByKey.entries()) {
      nextOverrides[k] = v;
    }
    nextOverrides[corrKey] = overrideRecord;

    const remainingCorrections = [];
    for (const [k, item] of existingCorrectionsByKey.entries()) {
      if (k !== corrKey) remainingCorrections.push(item);
    }

    const propUpdates = {
      [CRM_OVERRIDES_PROP_KEY]: JSON.stringify(nextOverrides),
    };
    const propClears = [];
    if (remainingCorrections.length > 0) {
      propUpdates[CRM_CORRECTIONS_PROP_KEY] = JSON.stringify(remainingCorrections);
    } else if (scriptProps?.[CRM_CORRECTIONS_PROP_KEY] !== undefined) {
      propClears.push(CRM_CORRECTIONS_PROP_KEY);
    }

    await persistConnectorScriptProperties(supaCtx, propUpdates, propClears);
    invalidateClientRelationalMasterCache(supaCtx.clientName);

    if (cleanMode !== "keep_existing_dates") {
      await runNativeMasterSync({
        sheets,
        clientName: supaCtx.clientName,
        syncType: "crm",
        types: ["crm"],
        userEmail,
      });
    }

    const effectiveAlertKey = alertKey || `crm_data_auto_corrected|${supaCtx.clientName}|${cleanCode}|${cleanFp}`;
    await resolveSingleProactiveAlertInMemoryAndCache({
      sheets,
      acId,
      clientName: supaCtx.clientName,
      alertType: "crm_data_auto_corrected",
      alertKey: effectiveAlertKey,
      rowIndex,
      resolution: resolutionSummary,
      sessionId,
      sessionUser,
      isSystemAuthorized: Boolean(req.isSystemAuthorized),
    });

    await invalidatePmaClientCache(supaCtx.clientSheetId, supaCtx.masterSheetId, ["jobs", "views"]).catch(() => { });

    await logPmaActivity(sheets, {
      automationCommanderSheetId: acId,
      clientName: supaCtx.clientName,
      category: "CRM",
      action: "CRM Data Correction Override Applied",
      summary: `${resolutionSummary} (${supaCtx.clientName}) by ${userEmail}`,
      details: { mode: cleanMode, projectCode: cleanCode, rawFingerprint: cleanFp, userEmail },
    }).catch(() => { });

    return res.status(200).json({
      success: true,
      resolved: true,
      message: cleanMode === "keep_existing_dates"
        ? "Kept existing dates and dismissed alert until CRM changes."
        : "Selected dates applied and CRM synced.",
    });
  } catch (err) {
    console.error(`resolve_crm_data_correction error for "${cleanClientName}":`, err);
    const errMsg = err?.message || "Failed to apply alternative CRM dates.";
    return res.status(500).json({
      success: false,
      error: isSysAdmin ? errMsg : sanitizeSpreadsheetTerms(errMsg),
    });
  }
}

export async function handleResolveCrmOverride(req, res, sheets) {
  const sessionUser = req?._liveSessionUser || getSessionUser(req);
  if (!req.isSystemAuthorized && (!sessionUser || isReadOnlySession(sessionUser) || !canUserOverrideCrm(sessionUser))) {
    return res.status(403).json({
      success: false,
      error: "Forbidden: Active Admin or Client Manager session required.",
    });
  }

  const {
    mode = "",
    clientName = "",
    clientId: reqClientId = "",
    clientSheetId = "",
    masterSheetId = "",
    projectCode = "",
    fieldKey = null,
    includeStage = true,
    eventId = null,
    clearConflict = false,
    alertType = "",
    alertKey = "",
    rowIndex = null,
    sessionId = "",
  } = req.body || {};

  const cleanMode = String(mode || "").trim().toLowerCase();
  const cleanCode = String(projectCode || "").trim();
  const codeNorm = normalizeOverrideProjectCode(cleanCode);
  const allowedModes = new Set(["extend", "revert", "accept_superseded", "keep_in_pulse"]);

  if ((!clientName && !reqClientId) || !codeNorm || !allowedModes.has(cleanMode)) {
    return res.status(400).json({
      success: false,
      error: "Missing or invalid client identifier, project code, or resolution mode.",
    });
  }

  const isSysAdmin = Boolean(req.isSystemAuthorized || (!sessionUser?.isReadOnly && (sessionUser?.isAdmin || sessionUser?.role === "Admin")));
  if (!req.isSystemAuthorized && !sessionUser.isAdmin && clientName && !isUserAuthorizedForClient(sessionUser, clientName)) {
    return res.status(403).json({ success: false, error: "Forbidden: Access denied to this client." });
  }

  const acId = getCanonicalAcSheetId();
  const userEmail = sessionUser?.email || "PMA User";

  try {
    const supaCtx = await resolveSupabaseSheetContext({
      ...(reqClientId ? { clientId: String(reqClientId).trim() } : {}),
      ...(clientName ? { clientName: String(clientName).trim() } : {}),
      ...(clientSheetId ? { spreadsheetId: clientSheetId } : {}),
    });
    if (!supaCtx || !supaCtx.clientId) {
      return res.status(400).json({
        success: false,
        error: "CRM overrides are only supported for active clients.",
      });
    }

    if (!req.isSystemAuthorized && sessionUser) {
      if (!sessionUser.isAdmin && !isUserAuthorizedForClient(sessionUser, supaCtx.clientName)) {
        return res.status(403).json({ success: false, error: "Forbidden: Access denied to this client." });
      }
      for (const sid of [clientSheetId, masterSheetId].filter(Boolean)) {
        const auth = await verifyUserAuthorizedForSheet(sessionUser, sid, supaCtx.clientName, sheets);
        if (!auth.authorized) {
          return res.status(auth.status || 403).json({
            success: false,
            error: isSysAdmin ? auth.error : sanitizeSpreadsheetTerms(auth.error || "Forbidden: Access denied to this client."),
          });
        }
      }
    }

    if (clientSheetId) {
      const rawCId = unwrapSheetId(extractSheetIdFromUrl(clientSheetId) || String(clientSheetId).trim());
      const validClientIds = new Set(
        [supaCtx.clientSheetId, supaCtx.normalizedKey ? `sb-client-${supaCtx.normalizedKey}` : ""].filter(Boolean)
      );
      if (rawCId && validClientIds.size > 0 && !validClientIds.has(rawCId)) {
        return res.status(403).json({ success: false, error: "Forbidden: Client reference mismatch." });
      }
    }
    if (masterSheetId) {
      const rawMId = unwrapSheetId(extractSheetIdFromUrl(masterSheetId) || String(masterSheetId).trim());
      const validMasterIds = new Set(
        [supaCtx.masterSheetId, supaCtx.normalizedKey ? `sb-master-${supaCtx.normalizedKey}` : ""].filter(Boolean)
      );
      if (rawMId && validMasterIds.size > 0 && !validMasterIds.has(rawMId)) {
        return res.status(403).json({ success: false, error: "Forbidden: Client reference mismatch." });
      }
    }

    const sb = getSupabaseAdmin();
    const overridesMap = await loadClientCrmOverrides(supaCtx.clientId, { supabase: sb });
    const row = overridesMap.get(codeNorm) || null;
    const jobLabel = [row?.end_client_name, row?.job_name].filter(Boolean).join(" - ") || cleanCode;

    let responseMessage = "CRM override updated.";
    let activityAction = "CRM Override Updated";
    let resolutionSummary = `Updated CRM override for ${jobLabel} [${cleanCode}]`;

    if (cleanMode === "extend") {
      const extRes = await extendCrmOverrideGrace({
        supabase: sb,
        clientId: supaCtx.clientId,
        projectCode: cleanCode,
        fieldKey: fieldKey || null,
        includeStage: includeStage !== false,
        extraDays: 14,
        userEmail,
      });
      if (!extRes.success) {
        return res.status(400).json({ success: false, error: extRes.error || "No active override to extend." });
      }
      responseMessage = "Manual CRM override extended by 14 days.";
      activityAction = "CRM Override Extended";
      resolutionSummary = `Extended manual CRM override for ${jobLabel} [${cleanCode}] by 14 days`;
    } else if (cleanMode === "accept_superseded") {
      await acknowledgeCrmOverrideAlert({
        supabase: sb,
        clientId: supaCtx.clientId,
        projectCode: cleanCode,
        eventId: eventId || null,
      });
      responseMessage = "Accepted latest CRM value.";
      activityAction = "CRM Superseded Value Accepted";
      resolutionSummary = `Accepted CRM update on overridden field for ${jobLabel} [${cleanCode}]`;
    } else if (cleanMode === "keep_in_pulse") {
      await acknowledgeCrmOverrideAlert({
        supabase: sb,
        clientId: supaCtx.clientId,
        projectCode: cleanCode,
        clearConflict: true,
      });
      if (row?.stage_override?.forcedStage) {
        await extendCrmOverrideGrace({
          supabase: sb,
          clientId: supaCtx.clientId,
          projectCode: cleanCode,
          fieldKey: "stage",
          includeStage: true,
          extraDays: 14,
          userEmail,
        }).catch(() => {});
      }
      responseMessage = "Kept job active in Pulse and acknowledged CRM conflict.";
      activityAction = "CRM Conflict Override Kept";
      resolutionSummary = `Kept ${jobLabel} [${cleanCode}] active in Pulse after CRM conflict`;
    } else if (cleanMode === "revert") {
      const wantsStageRevert = Boolean(
        includeStage || fieldKey === "stage" || (fieldKey === "ALL" && row?.stage_override?.forcedStage)
      );
      const isForcedConfirmed = row?.stage_override?.forcedStage === "confirmed" && wantsStageRevert;

      const { data: clientJobs, error: jobsErr } = await fetchAllPagedRows((from, to) =>
        sb
          .from("pulse_jobs")
          .select("id, tab_type, project_code, customer_name, job_name, is_job_costing, likelihood_pct, sheet_row_num")
          .eq("client_id", supaCtx.clientId)
          .order("id", { ascending: true })
          .range(from, to)
      );
      if (jobsErr) throw new Error(`Failed loading client jobs: ${jobsErr.message}`);

      const matchingConfJob = (clientJobs || []).find(
        (j) => j.tab_type === "confirmed" && normalizeOverrideProjectCode(j.project_code) === codeNorm
      );
      const matchingPipeJob = (clientJobs || []).find(
        (j) => j.tab_type === "pipeline" && normalizeOverrideProjectCode(j.project_code) === codeNorm
      );

      if (isForcedConfirmed && matchingConfJob) {
        const [{ data: invRows }, { data: expRows }] = await Promise.all([
          sb
            .from("pulse_job_invoices")
            .select("id, invoice_ref, status, is_placeholder, accounting_invoice_id")
            .eq("client_id", supaCtx.clientId)
            .eq("job_id", matchingConfJob.id)
            .range(0, 999),
          sb
            .from("pulse_job_expenses")
            .select("id, description, status, is_placeholder, external_app_id, accounting_direct_cost_id")
            .eq("client_id", supaCtx.clientId)
            .eq("job_id", matchingConfJob.id)
            .range(0, 999),
        ]);
        const hasRealInvoice = (invRows || []).some((inv) => {
          if (inv.is_placeholder) return false;
          const ref = String(inv.invoice_ref || "").trim();
          const st = String(inv.status || "").trim();
          if (isPlaceholderInvoice(ref, st)) return false;
          return Boolean(inv.accounting_invoice_id || /sent|paid|part/i.test(st) || ref);
        });
        const hasRealExpense = (expRows || []).some((exp) => {
          if (exp.is_placeholder) return false;
          const extId = String(exp.external_app_id || "").trim();
          const st = String(exp.status || "").trim();
          if (isPlaceholderExpense(extId, exp.description || "", st)) return false;
          return Boolean(exp.accounting_direct_cost_id || extId || /received|paid/i.test(st));
        });
        if (hasRealInvoice || hasRealExpense) {
          return res.status(400).json({
            success: false,
            error: "Cannot revert this confirmed job to pipeline because it has linked accounting invoices or expenses.",
          });
        }

        await deleteCrmOverrideEntry({
          supabase: sb,
          clientId: supaCtx.clientId,
          projectCode: cleanCode,
          fieldKey: "ALL",
          includeStage: true,
          clearConflict: true,
        });

        const restoreLik = row?.stage_override?.crmBaselineLikelihood ?? "50%";
        const unconfRes = await unconfirmPortalJobDirect({
          clientSheetId: supaCtx.clientSheetId || clientSheetId,
          clientName: supaCtx.clientName,
          jobUuid: matchingConfJob.id,
          confirmedRow: matchingConfJob.sheet_row_num || null,
          likelihood: restoreLik,
          isAdmin: true,
          crmOverride: true,
          skipRecordStageOverride: true,
        });
        if (unconfRes?.handled && !unconfRes.success) {
          return res.status(unconfRes.statusCode || 400).json({
            success: false,
            error: isSysAdmin ? unconfRes.error : sanitizeSpreadsheetTerms(unconfRes.error || "Failed reverting job to pipeline."),
          });
        }
        responseMessage = "Reverted job back to pipeline and cleared override.";
        activityAction = "CRM Stage Override Reverted";
        resolutionSummary = `Reverted ${jobLabel} [${cleanCode}] back to Pipeline`;
      } else {
        const snap = await extractCurrentCrmDealSnapshotForCode({
          clientId: supaCtx.clientId,
          clientName: supaCtx.clientName,
          projectCode: cleanCode,
          supabase: sb,
        });
        const fieldOverrides = row?.field_overrides && typeof row.field_overrides === "object" ? row.field_overrides : {};
        const keysToRevert =
          fieldKey && fieldKey !== "ALL" && fieldKey !== "stage"
            ? (fieldOverrides[fieldKey] ? [fieldKey] : [])
            : Object.keys(fieldOverrides);

        await deleteCrmOverrideEntry({
          supabase: sb,
          clientId: supaCtx.clientId,
          projectCode: cleanCode,
          fieldKey: fieldKey === "stage" ? null : (fieldKey || "ALL"),
          includeStage: wantsStageRevert,
          clearConflict: Boolean(clearConflict || wantsStageRevert),
        });

        const byTab = { Confirmed: [], Pipeline: [] };
        for (const fk of keysToRevert) {
          const ov = fieldOverrides[fk];
          const tabTitle = String(ov?.tabName || "").toLowerCase() === "pipeline" ? "Pipeline" : "Confirmed";
          const targetJob = tabTitle === "Pipeline" ? matchingPipeJob : matchingConfJob;
          if (!targetJob) continue;
          const isJC = Boolean(targetJob.is_job_costing);
          const colMap = {
            client: "A",
            jobName: "B",
            dateConf: "D",
            leadSrc: "E",
            projectRetainer: "AJ",
            prodLine: "AK",
            revenue: isJC ? "I" : "AG",
            directCosts: isJC ? "K" : "AH",
            startDate: isJC ? "F" : "AL",
            endDate: isJC ? "G" : "AM",
            likelihood: "AN",
          };
          const col = colMap[fk];
          if (!col) continue;
          let rawVal = snap.found && snap[fk] !== undefined ? snap[fk] : ov?.crmBaselineValue ?? "";
          if (fk === "startDate" || fk === "endDate" || fk === "dateConf") {
            rawVal = isNoEndDateSentinel(rawVal) ? NO_END_DATE_SHEET_VALUE : (toSheetDateFormat(rawVal) || rawVal);
          }
          const rNum = targetJob.sheet_row_num || 2;
          byTab[tabTitle].push({
            job: targetJob,
            update: {
              cellRef: `${col}${rNum}`,
              colLetter: col,
              rowNum: rNum,
              value: rawVal,
              _coord: {
                colLetters: col,
                colIdx0: colLetterToNum(col) - 1,
                rowNum: rNum,
                cellRef: `${col}${rNum}`,
              },
            },
          });
        }

        for (const [tabTitle, items] of Object.entries(byTab)) {
          if (items.length === 0) continue;
          const targetJob = items[0].job;
          await updateJobFieldsDirect({
            clientSheetId: supaCtx.clientSheetId || clientSheetId,
            masterSheetId: supaCtx.masterSheetId || "",
            clientName: supaCtx.clientName,
            tabName: tabTitle,
            rowNum: targetJob.sheet_row_num || 2,
            jobUuid: targetJob.id,
            normalizedUpdates: items.map((x) => x.update),
            isSysAdmin: true,
            crmOverride: true,
            skipRecordFieldOverride: true,
          });
        }

        if (wantsStageRevert && row?.stage_override?.forcedStage === "pipeline") {
          await runNativeMasterSync({
            sheets,
            clientName: supaCtx.clientName,
            syncType: "crm",
            types: ["crm"],
            userEmail,
          }).catch(() => {});
        }

        responseMessage = "Reverted overridden fields back to CRM values.";
        activityAction = "CRM Field Override Reverted";
        resolutionSummary = `Reverted overridden CRM fields for ${jobLabel} [${cleanCode}]`;
      }
    }

    if (alertKey && alertType) {
      await resolveSingleProactiveAlertInMemoryAndCache({
        sheets,
        acId,
        clientName: supaCtx.clientName,
        alertType,
        alertKey,
        rowIndex,
        resolution: resolutionSummary,
        sessionId,
        sessionUser,
        isSystemAuthorized: Boolean(req.isSystemAuthorized),
      }).catch(() => {});
    }

    invalidateClientRelationalMasterCache(supaCtx.clientName);
    await invalidatePmaClientCache(supaCtx.clientSheetId, supaCtx.masterSheetId, ["jobs", "views"]).catch(() => {});

    await logPmaActivity(sheets, {
      automationCommanderSheetId: acId,
      clientName: supaCtx.clientName,
      category: "CRM",
      action: activityAction,
      summary: `${resolutionSummary} (${supaCtx.clientName}) by ${userEmail}`,
      details: { mode: cleanMode, projectCode: cleanCode, fieldKey, userEmail },
    }).catch(() => {});

    return res.status(200).json({
      success: true,
      resolved: true,
      message: responseMessage,
    });
  } catch (err) {
    console.error(`resolve_crm_override error for "${clientName || reqClientId}":`, err);
    const errMsg = err?.message || "Failed to update CRM override.";
    return res.status(500).json({
      success: false,
      error: isSysAdmin ? errMsg : sanitizeSpreadsheetTerms(errMsg),
    });
  }
}