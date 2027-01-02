// Split module from services/clientSheetBridgeService.js — verbatim extraction (no logic changes).

import { waitUntil } from "@vercel/functions";
import { getSupabaseAdmin, isSupabaseConfigured, fetchAllPagedRows } from "./supabaseClient.js";
import { getGlobalExecutionControls } from "./globalExecutionControlsService.js";
import { withRetry, getSheetGid, getPrimaryRawGoogleClients } from "./sheetsClient.js";
import { resolveSupabaseSheetContext, invalidateMasterEngineCache, invalidateSheetContextCache, flushPendingClientRecomputes, isVirtualSupabaseSheetId, colIdx0ToLetter, getTabWriteRevision_, markClientRecentDirectEdit, yieldIfInteractiveTrafficActive_ } from "./masterEngineService.js";
import { redisClient } from "./redisClient.js";
import { invalidatePmaClientCache } from "./cacheService.js";
import { preloadClientRelationalJobsBundle, verifyRelationalJobsParity } from "./relationalJobsService.js";
import { verifyRelationalInputsParity } from "./relationalInputsService.js";
import { isActiveClientRow, isJobCostingStyle, mapWithConcurrency } from "../utils/helpers.js";
import { isWave10DualDirectCostsHeader } from "./sheetBridge/wave10SheetFormulas.js";
import { computePipelineBridge3SlotAdjustedGrids } from "./calcEngine/pureRelationalCalcEngine.js";
import { isEmployeeCommissionExpenseLabel, isEmployeeCommissionOutgoingRow } from "../utils/outgoingFyVisibilityHelpers.js";
import { markMasterComparisonsFresh } from "./masterSyncEngine.js";
import { projectRelationalTabsForBridge, compareBridgeProjectedEditableCells } from "./sheetBridge/sheetBridgeProjector.js";
import { commitInboundBridgeMergesDirect } from "./sheetBridge/sheetBridgeInboundCommitter.js";
import { buildOutboundSlotFormattingRequests, buildJobRowGroupSyncRequests, buildCanonicalInsertedRowFormulaRequests_, extractCanonicalJobTabFormulaTemplates_ } from "./sheetBridge/sheetBridgeFormattingSync.js";
import { JOB_TAB_TO_CALC_TAB, buildFixedPoolTailExpansionRequests, findLastPopulatedRow0, isFixedPoolJobTab, normalizeJobTabStructuralOpForPool } from "./sheetBridge/sheetBridgeStructuralRowPool.js";
import { BRIDGE_ALL_SYNCED_TABS, BRIDGE_BIDIRECTIONAL_TABS, BRIDGE_BIDIRECTIONAL_TAB_SET, BRIDGE_NOTE_TABS, BRIDGE_OUTBOUND_ONLY_SET, BRIDGE_SPREADSHEET_ERROR_RE, CURRENT_NOTE_BOUNDS_VERSION, OUTBOUND_DEBOUNCE_MS, PROTOTYPE_KEYS, VALID_BRIDGE_CODEC_MODES, _clientNameByBridgeKey, _inFlightBridgeByClient, _pendingOutboundByClient, _suppressOutboundByClient, acquireRedisBridgeLock_, acquireRedisBridgeIoLock_, areBridgeCellsEquivalent, buildHumanReadableBridgeRows, buildOutboundEmployeeCommissionSalaryRowFormulaRanges, buildOutboundOutgoingsCategoryFormattingRequests, buildOutboundOutgoingsDeliveryPctFormattingRequests, buildOutgNotesMirrorUpdates, buildUpdateCellsNoteRequests_, clearConsumedAuthorizedRowReorders_, clearConsumedFormulaOverrides_, clearPendingStructuralOpsById_, cloneSafeNotes_, coalesceRowChangesToBatchRanges, computeThreeWayTabMerge, createSafeMap_, fetchDriveVersionMeta_, fetchRealSheetTabsAndNotes_, findLastActiveJobRowCount_, getLatestBridgeSourceUpdatedAtMs_, isBridgeLockHeldInContext, isBridgeTextOnlyCell_, isCellInEditableBridgePosition, isCoordWithinFetchedNoteBounds_, isMissingRelationErr_, loadAuthorizedRowReordersByTab_, loadBaselineRecord_, loadBridgeProjectedTabRecord_, loadExternallyLinkedCellsByTab_, loadFormulaOverridesByTab_, loadPendingStructuralOps_, markBridgeDirtyTabsInRedis_, normalizeInboundOutgoingsCopiedPlaceholders_, normalizeKey_, parseComparableNumber_, parseNoteKey_, reconcileCosmeticGroupRequestsAgainstLiveGroups, quarantineBlockedInboundRetainerEdits_, recordAndAlertInboundRetainerInvoiceEdits_, releaseRedisBridgeLock_, releaseRedisBridgeIoLock_, resolveBridgeCodecMode_, resolveDeliveredTargetCoord_, resolvePostMergeDirtyTabSyncState, rewriteStructuralRequestSheetId_, runWithBridgeLockHeldContext, saveBaselineRecord_, selectBridgeTabsToLoad, truncateBridgeLogValue_, updateClientBridgeState_, withClientSheetBridgeLock } from "./clientSheetBridgeService.js";

if (typeof window !== "undefined") {
  throw new Error("SECURITY VIOLATION: services/clientSheetBridgeSyncAndParityService.js must never run in browser code.");
}

/**
 * Persists and auto-resolves proactive `autolog_error` alerts for broken user
 * formulas quarantined on bidirectional Google Sheet tabs so they never corrupt
 * Supabase while remaining visible until fixed on the Sheet.
 */
export async function recordAndAlertQuarantinedBridgeFormulaErrors_(
  supabase,
  ctx,
  quarantinedErrors = [],
  { checkedBidirectionalTabs = [] } = {}
) {
  if (!supabase || !ctx?.clientId) return { activeCount: 0, resolvedCount: 0 };
  const list = Array.isArray(quarantinedErrors) ? quarantinedErrors : [];
  const checkedTabsSet = new Set(
    (Array.isArray(checkedBidirectionalTabs) ? checkedBidirectionalTabs : []).filter(Boolean)
  );
  if (list.length === 0 && checkedTabsSet.size === 0) {
    return { activeCount: 0, resolvedCount: 0 };
  }

  const { checkPulseAlertsSchemaStatus } = await import("./pulseAlertsSchemaStatus.js");
  const schema = await checkPulseAlertsSchemaStatus(supabase).catch(() => ({ alertsTableReady: false }));
  if (!schema?.alertsTableReady) return { activeCount: 0, resolvedCount: 0 };

  const existingRes = await fetchAllPagedRows((from, to) =>
    supabase
      .from("pulse_alerts")
      .select("id, status, subject_key, legacy_alert_key, handled_condition_hash, payload")
      .eq("client_id", ctx.clientId)
      .eq("alert_type", "autolog_error")
      .order("id", { ascending: true })
      .range(from, to)
  );
  if (existingRes?.error) {
    console.warn("[recordAndAlertQuarantinedBridgeFormulaErrors_] Failed loading existing alerts:", existingRes.error?.message || existingRes.error);
    return { activeCount: 0, resolvedCount: 0 };
  }
  const existingQuarantineRows = (existingRes?.data || []).filter((row) => {
    const meta = row?.payload?.metadata;
    return (
      meta?.bridgeFormulaQuarantine === true ||
      String(row?.legacy_alert_key || "").includes("|sheet_bridge_formula_error|")
    );
  });
  const existingByKey = new Map();
  const activeKeySet = new Set();
  for (const row of existingQuarantineRows) {
    const legacyKey = String(row?.legacy_alert_key || row?.payload?.alertKey || "");
    if (legacyKey) existingByKey.set(legacyKey, row);
    const meta = row?.payload?.metadata || {};
    const tabKey = String(meta.tabName || "").trim();
    const cellKey = String(meta.cellA1 || "").trim();
    if (row?.status === "active" && tabKey && cellKey) {
      activeKeySet.add(`${tabKey}|${cellKey}`);
    }
  }

  const nowIso = new Date().toISOString();
  const currentTabCellSet = new Set();
  const newlyQuarantined = [];
  const upsertRows = [];

  if (list.length > 0) {
    const { deriveAlertSubjectAndCondition } = await import("./relationalAlertsIdentityService.js");
    const seenKeys = new Set();
    for (const q of list) {
      const tabName = String(q?.tabName || "").trim();
      const cellA1 = String(q?.cellA1 || "").trim();
      if (!tabName || !cellA1) continue;
      const tabCellKey = `${tabName}|${cellA1}`;
      if (seenKeys.has(tabCellKey)) continue;
      seenKeys.add(tabCellKey);
      currentTabCellSet.add(tabCellKey);

      const alertKey = `autolog_error|${ctx.clientName}|sheet_bridge_formula_error|${tabName}|${cellA1}`;
      const sheetValStr = String(q?.sheetVal || "#ERROR!").trim();
      const sheetFormStr = String(q?.sheetForm || "").trim();
      const preservedLabel =
        q?.preservedVal === "" || q?.preservedVal === null || q?.preservedVal === undefined
          ? "blank"
          : String(q.preservedVal);
      const heading = `Formula error quarantined on ${tabName}!${cellA1} (${sheetValStr})`;
      const detail = `Google Sheet cell ${tabName}!${cellA1}${sheetFormStr ? ` (${sheetFormStr})` : ""} evaluated to ${sheetValStr}. Pulse kept the previous valid value (${preservedLabel}) until the formula is fixed.`;

      const alertObj = {
        alertType: "autolog_error",
        alertKey,
        legacyAlertKey: alertKey,
        heading,
        detail,
        summary: heading,
        metadata: {
          summary: heading,
          bridgeFormulaQuarantine: true,
          tabName,
          cellA1,
          sheetVal: sheetValStr,
          sheetForm: sheetFormStr,
          preservedVal: preservedLabel,
        },
      };
      const derived = deriveAlertSubjectAndCondition(alertObj, {
        clientId: ctx.clientId,
        clientName: ctx.clientName,
      });
      const existingRow = existingByKey.get(alertKey) || null;
      const preserveHandled = Boolean(
        existingRow &&
        (existingRow.status === "ignored" || existingRow.status === "snoozed") &&
        existingRow.handled_condition_hash === derived.conditionHash
      );
      if (!activeKeySet.has(tabCellKey) && !preserveHandled) {
        newlyQuarantined.push({ tabName, cellA1, heading, detail });
      }
      upsertRows.push({
        client_id: derived.clientId,
        client_name: derived.clientName,
        category: derived.category,
        alert_type: derived.alertType,
        subject_key: derived.subjectKey,
        condition_hash: derived.conditionHash,
        legacy_fingerprint_hash: derived.legacyFingerprintHash || "",
        legacy_alert_key: alertKey,
        status: preserveHandled ? existingRow.status : "active",
        auto_resolved_reason: "",
        alert_summary: detail.slice(0, 1000),
        payload: { ...alertObj, detectedAt: nowIso },
        history: existingRow?.status === "active"
          ? undefined
          : [{ at: nowIso, event: "quarantined", status: preserveHandled ? existingRow.status : "active", source: "sheet_bridge_formula_guard" }],
        first_seen_at: nowIso,
        last_seen_at: nowIso,
        last_rechecked_at: nowIso,
      });
    }
  }

  if (newlyQuarantined.length > 0) {
    const safeSan = (s) => String(s || "").replace(/[|\r\n]+/g, " ").trim();
    const logEntries = newlyQuarantined.map((nq) => ({
      loggedAt: nowIso,
      timestampDisplay: nowIso.slice(0, 16).replace("T", " "),
      category: "Sheet Bridge",
      summary: safeSan(nq.heading),
      details: `[Sheet Bridge Formula Guard] ${safeSan(nq.detail)}`,
    }));
    const { insertAutomationLogEntries } = await import("./nativeSyncOrchestratorService.js");
    await insertAutomationLogEntries(ctx, logEntries, { source: "sheet_bridge" }).catch(() => { });
  }

  if (upsertRows.length > 0) {
    const cleanedRows = upsertRows.map((r) => {
      if (r.history === undefined) {
        const { history: _omit, first_seen_at: _fs, ...rest } = r;
        return rest;
      }
      return r;
    });
    const newUpserts = upsertRows.filter((r) => r.history !== undefined);
    const activeRefreshUpserts = cleanedRows.filter((r) => !newUpserts.some((n) => n.subject_key === r.subject_key));
    if (newUpserts.length > 0) {
      const { error: upErr } = await supabase
        .from("pulse_alerts")
        .upsert(newUpserts, { onConflict: "client_id,alert_type,subject_key" });
      if (upErr) {
        console.warn(`[clientSheetBridge] Formula quarantine upsert warning for ${ctx.clientName}:`, upErr.message);
      }
    }
    if (activeRefreshUpserts.length > 0) {
      const { error: refErr } = await supabase
        .from("pulse_alerts")
        .upsert(activeRefreshUpserts, { onConflict: "client_id,alert_type,subject_key" });
      if (refErr) {
        console.warn(`[clientSheetBridge] Formula quarantine refresh warning for ${ctx.clientName}:`, refErr.message);
      }
    }
  }

  const idsToResolve = [];
  for (const row of existingQuarantineRows) {
    if (row?.status !== "active" || !row?.id) continue;
    const meta = row?.payload?.metadata || {};
    const tabName = String(meta.tabName || "").trim();
    const cellA1 = String(meta.cellA1 || "").trim();
    if (!tabName || !checkedTabsSet.has(tabName)) continue;
    if (!currentTabCellSet.has(`${tabName}|${cellA1}`)) {
      idsToResolve.push(row.id);
    }
  }
  if (idsToResolve.length > 0) {
    const { error: resErr } = await supabase
      .from("pulse_alerts")
      .update({
        status: "auto_resolved",
        auto_resolved_reason: "Formula error cleared on Google Sheet",
        last_rechecked_at: nowIso,
      })
      .in("id", idsToResolve)
      .eq("client_id", ctx.clientId);
    if (resErr) {
      console.warn(`[clientSheetBridge] Formula quarantine resolve warning for ${ctx.clientName}:`, resErr.message);
    }
  }

  return { activeCount: currentTabCellSet.size, resolvedCount: idsToResolve.length };
}

export function normalizeBridgeDirtyTabs(dirtyTabs = []) {
  return [
    ...new Set(
      (Array.isArray(dirtyTabs) ? dirtyTabs : [])
        .map((t) => (t === "OutgNotes" ? "Outgoings" : t))
        .filter((t) => BRIDGE_BIDIRECTIONAL_TAB_SET.has(t) || BRIDGE_OUTBOUND_ONLY_SET.has(t))
    ),
  ];
}

/**
 * Schedules a 3-second debounced outbound bridge flush using Vercel `waitUntil`
 * so rapid edits (e.g. multiple triage placements) coalesce into one minimal
 * Google Sheets batchUpdate without blocking interactive HTTP responses.
 */
export function scheduleOutboundSheetBridgeSync(clientName, dirtyTabs = []) {
  const cleanName = String(clientName || "").trim();
  const key = normalizeKey_(cleanName);
  if (!key || _suppressOutboundByClient.has(key)) return null;

  const relevantTabs = normalizeBridgeDirtyTabs(dirtyTabs);
  if (relevantTabs.length === 0) return null;

  markBridgeDirtyTabsInRedis_(key, relevantTabs, { bumpSeq: true });
  markClientRecentDirectEdit(cleanName).catch(() => {});

  let entry = _pendingOutboundByClient.get(key);
  if (!entry) {
    let resolveFlush;
    const promise = new Promise((resolve) => {
      resolveFlush = resolve;
    });
    entry = {
      clientName: cleanName,
      dirtyTabs: new Set(relevantTabs),
      timer: null,
      promise,
      resolveFlush,
    };
    _pendingOutboundByClient.set(key, entry);
    try {
      waitUntil(promise);
    } catch { }
  } else {
    for (const t of relevantTabs) entry.dirtyTabs.add(t);
    if (entry.timer) clearTimeout(entry.timer);
    try {
      waitUntil(entry.promise);
    } catch { }
  }

  entry.timer = setTimeout(async () => {
    const current = _pendingOutboundByClient.get(key);
    if (current) _pendingOutboundByClient.delete(key);
    try {
      await checkAndSyncClientSheetBridge(cleanName, {
        direction: "both",
        dirtyTabsHint: current ? [...current.dirtyTabs] : relevantTabs,
      });
    } catch (err) {
      console.warn(`[clientSheetBridge] Debounced flush warning (${cleanName}):`, err.message);
    } finally {
      if (current?.resolveFlush) current.resolveFlush();
    }
  }, OUTBOUND_DEBOUNCE_MS);

  return entry.promise;
}

export async function waitForPendingOutboundSheetBridge(clientName) {
  const key = normalizeKey_(clientName);
  if (!key) return;
  const pending = _pendingOutboundByClient.get(key);
  if (pending?.promise) {
    await pending.promise.catch(() => { });
  }
  const inFlight = _inFlightBridgeByClient.get(key);
  if (inFlight) {
    await inFlight.catch(() => { });
  }
}

export function applyCoreRowShiftOpsToTabBaseline_(baseTab, opsForTab = []) {
  const nextVals = Array.isArray(baseTab?.values)
    ? baseTab.values.map((r) => (Array.isArray(r) ? [...r] : []))
    : [];
  let nextNotes = cloneSafeNotes_(baseTab?.notes);

  const remapNotes = (mapRowFn) => {
    const out = createSafeMap_();
    for (const [k, v] of Object.entries(nextNotes || {})) {
      if (k === "__hidden_rows" || k === "__row_groups") {
        out[k] = v;
        continue;
      }
      const m = k.match(/^(\d+):(\d+)$/);
      if (!m) {
        out[k] = v;
        continue;
      }
      const oldR0 = Number(m[1]);
      const newR0 = mapRowFn(oldR0);
      if (newR0 === null || newR0 === undefined || newR0 < 0) continue;
      out[`${newR0}:${m[2]}`] = v;
    }
    nextNotes = out;
  };

  for (const item of opsForTab || []) {
    const req = item?.req !== undefined ? item.req : item;
    if (Number.isInteger(item?.clearStart0) && Number.isInteger(item?.clearEnd0) && item.clearEnd0 > item.clearStart0) {
      for (let r0 = item.clearStart0; r0 < item.clearEnd0 && r0 < nextVals.length; r0++) nextVals[r0] = [];
      remapNotes((oldR0) => (oldR0 >= item.clearStart0 && oldR0 < item.clearEnd0 ? -1 : oldR0));
    }
    if (!req) continue;
    if (req.insertDimension?.range?.dimension === "ROWS") {
      const rng = req.insertDimension.range;
      const s = Math.max(0, Number(rng.startIndex ?? 0));
      const e = Math.max(s, Number(rng.endIndex ?? s + 1));
      const count = e - s;
      if (count <= 0) continue;
      while (nextVals.length < s) nextVals.push([]);
      const blanks = Array.from({ length: count }, () => []);
      nextVals.splice(s, 0, ...blanks);
      remapNotes((oldR0) => (oldR0 >= s ? oldR0 + count : oldR0));
    } else if (req.deleteDimension?.range?.dimension === "ROWS") {
      const rng = req.deleteDimension.range;
      const s = Math.max(0, Number(rng.startIndex ?? 0));
      const e = Math.max(s, Number(rng.endIndex ?? s + 1));
      const count = e - s;
      if (count <= 0 || s >= nextVals.length) continue;
      nextVals.splice(s, count);
      remapNotes((oldR0) => {
        if (oldR0 >= s && oldR0 < s + count) return -1;
        if (oldR0 >= s + count) return oldR0 - count;
        return oldR0;
      });
    } else if (req.moveDimension?.source?.dimension === "ROWS") {
      const src = req.moveDimension.source;
      const s = Math.max(0, Number(src.startIndex ?? 0));
      const e = Math.max(s, Number(src.endIndex ?? s + 1));
      const count = e - s;
      const d = Math.max(0, Number(req.moveDimension.destinationIndex ?? 0));
      const minLen = Math.max(s + count, d);
      if (count <= 0 || d === s || minLen > 50000) continue;
      while (nextVals.length < minLen) nextVals.push([]);
      const movedV = nextVals.splice(s, count);
      const insertAt = d <= s ? d : Math.max(0, d - count);
      nextVals.splice(insertAt, 0, ...movedV);
      remapNotes((oldR0) => {
        if (oldR0 >= s && oldR0 < s + count) return insertAt + (oldR0 - s);
        if (s < insertAt && oldR0 >= s + count && oldR0 < insertAt + count) return oldR0 - count;
        if (insertAt < s && oldR0 >= insertAt && oldR0 < s) return oldR0 + count;
        return oldR0;
      });
    }
  }

  return {
    ...(baseTab || {}),
    values: nextVals,
    notes: nextNotes,
  };
}

const SHIFT_GUARDED_TABS = new Set(["Confirmed", "Pipeline", "Outgoings", "Salaries", "Budget", "NBtoFind", "Cash"]);

function normShiftCell_(v) {
  return String(v ?? "").trim().toLowerCase().replace(/\s+/g, " ");
}

function buildTabShiftKeyResolver_(tabName) {
  const outgoingsSkipRows0 = new Set([110, 114, 115, 119, 120, 121, 122, 224, 225, 237]);
  const extractParentKeys = (grid) => {
    const keys = [];
    let lastParentKey = "";
    for (let r0 = 0; r0 < (grid?.length || 0); r0++) {
      const row = grid[r0];
      if (!Array.isArray(row) || r0 < 1) {
        keys.push("");
        continue;
      }
      const c = normShiftCell_(row[0]);
      const j = normShiftCell_(row[1]);
      if (c || j) {
        lastParentKey = `${c}|${j}`;
        keys.push(lastParentKey);
      } else {
        const slotFingerprint = [42, 49, 56, 81, 88, 95]
          .map((ci) => normShiftCell_(row[ci]))
          .filter(Boolean)
          .join(",");
        keys.push(lastParentKey && slotFingerprint ? `child:${lastParentKey}|${slotFingerprint}` : "");
      }
    }
    return keys;
  };

  if (tabName === "Confirmed" || tabName === "Pipeline") {
    return { minRow0: 1, keyCols: new Set([0, 1]), extractAll: extractParentKeys };
  }
  if (tabName === "Outgoings") {
    return {
      minRow0: 12,
      keyCols: new Set([0, 1]),
      extractAll: (grid) =>
        (grid || []).map((row, r0) => {
          if (!Array.isArray(row) || outgoingsSkipRows0.has(r0)) return "";
          const isMainBand = r0 >= 12 && r0 <= 225;
          const isNonOpIncBand = r0 >= 261 && r0 <= 270;
          const isNonOpExpBand = r0 >= 281 && r0 <= 290;
          if (!isMainBand && !isNonOpIncBand && !isNonOpExpBand) return "";
          const c = normShiftCell_(row[0]);
          const t = normShiftCell_(row[1]);
          if (!c) return "";
          const sec = r0 < 110 ? "c" : r0 <= 122 ? "d" : r0 <= 225 ? "e" : r0 <= 270 ? "ni" : "ne";
          return t ? `${sec}:${c}|${t}` : `${sec}:${c}`;
        }),
    };
  }
  if (tabName === "Salaries") {
    return {
      minRow0: 3,
      keyCols: new Set([0, 1]),
      extractAll: (grid) =>
        (grid || []).map((row, r0) => {
          if (!Array.isArray(row) || r0 < 3 || r0 > 52) return "";
          const n = normShiftCell_(row[0]);
          const role = normShiftCell_(row[1]);
          if (!n && !role) return "";
          return `${n}|${role}`;
        }),
    };
  }
  if (tabName === "Budget") {
    return {
      minRow0: 58,
      keyCols: new Set([0, 1]),
      extractAll: (grid) =>
        (grid || []).map((row, r0) => {
          if (!Array.isArray(row) || r0 < 58 || r0 > 250) return "";
          const c = normShiftCell_(row[0]);
          const t = normShiftCell_(row[1]);
          if (!c || c.startsWith("total") || c.startsWith("---")) return "";
          return `${c}|${t}`;
        }),
    };
  }
  if (tabName === "NBtoFind") {
    return {
      minRow0: 0,
      keyCols: new Set([0]),
      extractAll: (grid) =>
        (grid || []).map((row, r0) => {
          if (!Array.isArray(row) || r0 < 0 || r0 > 29) return "";
          return normShiftCell_(row[0]);
        }),
    };
  }
  if (tabName === "Cash") {
    return {
      minRow0: 0,
      keyCols: new Set([0]),
      extractAll: (grid) =>
        (grid || []).map((row, r0) => {
          if (!Array.isArray(row) || r0 < 0 || r0 > 75) return "";
          const label = normShiftCell_(row[0]);
          if (!label) return "";
          return `${r0 >= 39 ? "t2:" : "t1:"}${label}`;
        }),
    };
  }
  return null;
}

const JOB_ROW_ANCHOR_COLS_ = [2, 42, 49, 56, 81, 88, 95]; // Col C (projectCode), Invoice refs (AQ/AX/BE), Expense tx IDs (CD/CK/CR)
const JOB_HIGH_SIGNAL_IDENTITY_COLS_ = [3, 4, 17, 32, 33, 36, 37, 38]; // dateConf, leadSrc, rechargedExpenses, revenue, directCosts, prodLine, startDate, endDate
const PLACEHOLDER_ANCHOR_PREFIXES_ = ["place-", "manual-", "placeholder", "auto", "unrecon-gap", "est-"];
const TRIVIAL_SHIFT_VALUES_ = new Set([
  "", "0", "0.0", "0.00", "£0", "£0.00", "$0", "$0.00", "€0", "€0.00",
  "0%", "-", "n/a", "none", "yes", "no", "true", "false",
]);

function extractJobRowAnchorIds_(row) {
  const anchors = new Set();
  if (!Array.isArray(row)) return anchors;
  for (const colIdx of JOB_ROW_ANCHOR_COLS_) {
    const norm = normShiftCell_(row[colIdx]);
    if (!norm || norm === "-" || norm === "n/a" || norm === "none") continue;
    const isPlaceholder =
      colIdx !== 2 &&
      PLACEHOLDER_ANCHOR_PREFIXES_.some((prefix) => norm.startsWith(prefix));
    if (isPlaceholder) continue;
    anchors.add(`${colIdx}:${norm}`);
  }
  return anchors;
}

function extractOutgoingsRowNoteAppIds_(notesMap) {
  const byRow = new Map();
  if (!notesMap || typeof notesMap !== "object") return byRow;
  for (const [k, noteText] of Object.entries(notesMap)) {
    const parsed = parseNoteKey_(k);
    if (!parsed || typeof noteText !== "string" || !noteText) continue;
    const matches = [...noteText.matchAll(/\{App ID:\s*([^}]+?)\s*\}/gi)];
    if (matches.length === 0) continue;
    for (const m of matches) {
      const idNorm = normShiftCell_(m[1]);
      if (!idNorm || PLACEHOLDER_ANCHOR_PREFIXES_.some((p) => idNorm.startsWith(p))) continue;
      if (!byRow.has(parsed.r0)) byRow.set(parsed.r0, new Set());
      byRow.get(parsed.r0).add(idNorm);
    }
  }
  return byRow;
}

function rowsShareHighSignalPayload_(tabName, resolver, supaRow, sheetRow) {
  if (!Array.isArray(supaRow) || !Array.isArray(sheetRow)) return false;
  if (tabName === "Confirmed" || tabName === "Pipeline") {
    const cSupa = normShiftCell_(supaRow[0]);
    const cSheet = normShiftCell_(sheetRow[0]);
    const jSupa = normShiftCell_(supaRow[1]);
    const jSheet = normShiftCell_(sheetRow[1]);
    const sharesOneKeyCol =
      (Boolean(cSupa) && cSupa === cSheet) || (Boolean(jSupa) && jSupa === jSheet);
    if (!sharesOneKeyCol) return false;
    let comparable = 0;
    let matched = 0;
    for (const colIdx of JOB_HIGH_SIGNAL_IDENTITY_COLS_) {
      const a = normShiftCell_(supaRow[colIdx]);
      const b = normShiftCell_(sheetRow[colIdx]);
      if (!a || !b || TRIVIAL_SHIFT_VALUES_.has(a) || TRIVIAL_SHIFT_VALUES_.has(b)) continue;
      comparable++;
      if (a === b) matched++;
    }
    return comparable >= 2 && matched >= 2 && matched >= Math.ceil(comparable * 0.5);
  }

  const minNonKeyCol = resolver?.keyCols?.has(1) ? 2 : 1;
  const maxCols = Math.max(supaRow.length, sheetRow.length);
  let comparable = 0;
  let matched = 0;
  for (let c0 = minNonKeyCol; c0 < maxCols; c0++) {
    const a = normShiftCell_(supaRow[c0]);
    const b = normShiftCell_(sheetRow[c0]);
    if (!a || !b || TRIVIAL_SHIFT_VALUES_.has(a) || TRIVIAL_SHIFT_VALUES_.has(b)) continue;
    comparable++;
    if (a === b) matched++;
  }
  return comparable >= 2 && matched >= 2 && matched >= Math.ceil(comparable * 0.5);
}

function setsShareAny_(a, b) {
  if (!a || !b || a.size === 0 || b.size === 0) return false;
  for (const val of a) {
    if (b.has(val)) return true;
  }
  return false;
}

export function detectOutboundRowShiftHazard_(
  tabName,
  {
    outboundCellChanges = [],
    formulaCellsProtectedCount = 0,
    supaValues = [],
    sheetValues = [],
    supaNotes = null,
    sheetNotes = null,
    executedPreDiffCoreCount = 0,
    authorizedRowReorder = null,
  } = {}
) {
  const resolver = SHIFT_GUARDED_TABS.has(tabName) ? buildTabShiftKeyResolver_(tabName) : null;
  if (!resolver) {
    return {
      tripped: false,
      authorizedReorderUsed: false,
      reason: "",
      dominantOffset: null,
      shiftedMatchCount: 0,
      affectedRowCount: 0,
      formulaCellsProtectedCount: Number(formulaCellsProtectedCount || 0),
    };
  }
  const affectedRows = new Set();
  let keyColOverwrites = 0;
  for (const ch of outboundCellChanges || []) {
    if (!ch || !Number.isInteger(ch.row0) || ch.row0 < resolver.minRow0) continue;
    affectedRows.add(ch.row0);
    if (resolver.keyCols.has(ch.col0)) keyColOverwrites++;
  }

  const supaKeys = resolver.extractAll(supaValues);
  const sheetKeys = resolver.extractAll(sheetValues);
  const isJobTab = tabName === "Confirmed" || tabName === "Pipeline";
  const isOutgoingsTab = tabName === "Outgoings";
  const isSectionPrefixedTab = tabName === "Outgoings" || tabName === "Cash";
  const supaAnchors = isJobTab ? supaValues.map((row) => extractJobRowAnchorIds_(row)) : null;
  const sheetAnchors = isJobTab ? sheetValues.map((row) => extractJobRowAnchorIds_(row)) : null;
  const supaOutgNoteIds = isOutgoingsTab ? extractOutgoingsRowNoteAppIds_(supaNotes) : null;
  const sheetOutgNoteIds = isOutgoingsTab ? extractOutgoingsRowNoteAppIds_(sheetNotes) : null;

  const sheetRowsByKey = new Map();
  for (let r0 = resolver.minRow0; r0 < sheetKeys.length; r0++) {
    const k = sheetKeys[r0];
    if (!k) continue;
    if (!sheetRowsByKey.has(k)) sheetRowsByKey.set(k, []);
    sheetRowsByKey.get(k).push(r0);
  }

  // Claim exact same-row matches 1-to-1 first so identical sibling rows do not look shifted
  const usedSheetRows = new Set();
  for (let r0 = resolver.minRow0; r0 < supaKeys.length; r0++) {
    const sKey = supaKeys[r0];
    const hKey = sheetKeys[r0];
    if (sKey && sKey === hKey) {
      usedSheetRows.add(r0);
      continue;
    }
    if (!sKey || !hKey) continue;
    // Same-row in-place edit sharing an immutable project/invoice/expense or Outgoings App ID anchor
    if (
      (isJobTab && setsShareAny_(supaAnchors[r0], sheetAnchors[r0])) ||
      (isOutgoingsTab && setsShareAny_(supaOutgNoteIds.get(r0), sheetOutgNoteIds.get(r0)))
    ) {
      usedSheetRows.add(r0);
      continue;
    }
    // Same-row rename fallback when the new key does not already exist elsewhere on the sheet
    // and the row preserves high-signal non-key payload columns at the exact same row index.
    if (!sheetRowsByKey.has(sKey)) {
      if (isSectionPrefixedTab) {
        const sPrefix = sKey.slice(0, sKey.indexOf(":") + 1);
        const hPrefix = hKey.slice(0, hKey.indexOf(":") + 1);
        if (sPrefix && sPrefix !== hPrefix) continue;
      }
      if (rowsShareHighSignalPayload_(tabName, resolver, supaValues[r0], sheetValues[r0])) {
        usedSheetRows.add(r0);
      }
    }
  }

  const offsetCounts = new Map();
  const shiftedRowPairs = [];
  for (const r0 of affectedRows) {
    const supaKey = supaKeys[r0] || "";
    if (!supaKey) continue;
    if (sheetKeys[r0] === supaKey) continue;
    const candidates = (sheetRowsByKey.get(supaKey) || []).filter((candR0) => {
      if (usedSheetRows.has(candR0)) return false;
      if (
        isJobTab &&
        supaAnchors[r0]?.size > 0 &&
        sheetAnchors[candR0]?.size > 0 &&
        !setsShareAny_(supaAnchors[r0], sheetAnchors[candR0])
      ) {
        return false;
      }
      if (
        isOutgoingsTab &&
        supaOutgNoteIds.get(r0)?.size > 0 &&
        sheetOutgNoteIds.get(candR0)?.size > 0 &&
        !setsShareAny_(supaOutgNoteIds.get(r0), sheetOutgNoteIds.get(candR0))
      ) {
        return false;
      }
      return true;
    });
    if (candidates.length === 0) continue;
    let bestTarget = candidates[0];
    let bestDist = Math.abs(bestTarget - r0);
    for (let i = 1; i < candidates.length; i++) {
      const dist = Math.abs(candidates[i] - r0);
      if (dist < bestDist) {
        bestDist = dist;
        bestTarget = candidates[i];
      }
    }
    usedSheetRows.add(bestTarget);
    const offset = bestTarget - r0;
    offsetCounts.set(offset, (offsetCounts.get(offset) || 0) + 1);
    shiftedRowPairs.push({ fromR0: r0, toR0: bestTarget });
  }

  let dominantOffset = null;
  let shiftedMatchCount = 0;
  for (const [d, cnt] of offsetCounts.entries()) {
    if (cnt > shiftedMatchCount) {
      shiftedMatchCount = cnt;
      dominantOffset = d;
    }
  }

  const protCount = Number(formulaCellsProtectedCount || 0);
  const tripA = affectedRows.size >= 5 && protCount >= 2 && shiftedMatchCount >= 3;
  const tripB = executedPreDiffCoreCount === 0 && keyColOverwrites >= 8 && shiftedMatchCount >= 5;
  const tripSmallShift =
    shiftedMatchCount >= 1 &&
    (executedPreDiffCoreCount === 0
      ? keyColOverwrites >= 1 || protCount >= 1 || shiftedMatchCount >= 2
      : protCount >= 1 && affectedRows.size >= 2);
  const rawTripped = tripA || tripB || tripSmallShift;
  const permitValid = Boolean(
    authorizedRowReorder &&
    Number.isInteger(authorizedRowReorder.minRow0) &&
    Number.isInteger(authorizedRowReorder.maxRow0) &&
    authorizedRowReorder.minRow0 >= 0 &&
    authorizedRowReorder.maxRow0 >= authorizedRowReorder.minRow0 &&
    (!authorizedRowReorder.expiresAt || Date.parse(authorizedRowReorder.expiresAt) > Date.now())
  );
  const authorizedReorderUsed = Boolean(
    rawTripped &&
    permitValid &&
    protCount === 0 &&
    shiftedRowPairs.length > 0 &&
    shiftedRowPairs.every(
      ({ fromR0, toR0 }) =>
        fromR0 >= authorizedRowReorder.minRow0 &&
        fromR0 <= authorizedRowReorder.maxRow0 &&
        toR0 >= authorizedRowReorder.minRow0 &&
        toR0 <= authorizedRowReorder.maxRow0
    )
  );
  const tripped = rawTripped && !authorizedReorderUsed;
  const reason = tripped
    ? `Row-shift circuit breaker tripped on ${tabName}: ${affectedRows.size} affected row(s), ${protCount} protected formula cell(s), ${shiftedMatchCount} row(s) shifted by offset ${dominantOffset > 0 ? `+${dominantOffset}` : dominantOffset} (preDiffShifts=${executedPreDiffCoreCount}).`
    : "";

  return {
    tripped,
    authorizedReorderUsed,
    reason,
    dominantOffset,
    shiftedMatchCount,
    affectedRowCount: affectedRows.size,
    formulaCellsProtectedCount: protCount,
  };
}

/**
 * Main bidirectional synchronization routine for a single client.
 * - `direction`: `"inbound_check"` | `"inbound"` | `"outbound"` | `"both"`
 */
export async function checkAndSyncClientSheetBridge(
  clientName,
  { direction = "both", force = false, allowDryRunApplyInbound = false, dirtyTabsHint = null, _rerunDepth = 0 } = {}
) {
  if (!isSupabaseConfigured()) throw new Error("Supabase is not configured.");
  const ctx = await resolveSupabaseSheetContext({ clientName });
  if (!ctx) throw new Error(`Client "${clientName}" not found.`);
  if (ctx.clientMode !== "supabase") {
    return { skipped: true, reason: `Client portal mode is "${ctx.clientMode}", expected "supabase".` };
  }
  if (!ctx.clientSheetId || isVirtualSupabaseSheetId(ctx.clientSheetId)) {
    return { skipped: true, reason: "No Google Client Sheet linked for this tenant." };
  }

  const mode = String(ctx.sheetBridgeMode || "off").toLowerCase();
  if (mode === "off" && !force) {
    return { skipped: true, reason: "Sheet bridge mode is off." };
  }
  const effectiveMode = mode === "live" ? "live" : "dry_run";
  const key = normalizeKey_(ctx.clientName);

  const wantsOutboundOuter = direction === "outbound" || direction === "both";

  if (_inFlightBridgeByClient.has(key)) {
    const callerArrivedAt = Date.now();
    const existingInFlight = _inFlightBridgeByClient.get(key);
    if (
      wantsOutboundOuter &&
      effectiveMode === "live" &&
      _rerunDepth === 0 &&
      (existingInFlight?._startedAt || 0) <= callerArrivedAt
    ) {
      if (redisClient?.isOpen) {
        const dirtyToPreserve =
          Array.isArray(dirtyTabsHint) && dirtyTabsHint.length > 0
            ? dirtyTabsHint.filter((t) => BRIDGE_ALL_SYNCED_TABS.includes(t))
            : BRIDGE_ALL_SYNCED_TABS;
        markBridgeDirtyTabsInRedis_(key, dirtyToPreserve, { bumpSeq: true, markRerun: true });
      }
      await existingInFlight.catch(() => {});
      const nextInFlight = _inFlightBridgeByClient.get(key);
      if (nextInFlight && (nextInFlight._startedAt || 0) >= callerArrivedAt) {
        return await nextInFlight;
      }
      return await checkAndSyncClientSheetBridge(ctx.clientName, {
        direction,
        force,
        allowDryRunApplyInbound,
        dirtyTabsHint,
        _rerunDepth: 1,
      });
    }
    return await existingInFlight;
  }

  const runPromise = (async () => {
    const requireRedisLock = effectiveMode === "live" && wantsOutboundOuter;
    const inheritedOuterLock = isBridgeLockHeldInContext(ctx.clientName);
    let ioLockToken = inheritedOuterLock
      ? "inherited-context"
      : await acquireRedisBridgeIoLock_(key, 120, { failClosed: requireRedisLock });
    const runDbLocked_ = (fn) =>
      inheritedOuterLock
        ? fn()
        : withClientSheetBridgeLock(ctx.clientName, fn, { ttlSecs: 30, maxWaitMs: 10000, failClosed: requireRedisLock });
    if (!ioLockToken && !force) {
      if (requireRedisLock && !redisClient?.isOpen) {
        return {
          skipped: true,
          lockUnavailable: true,
          reason: "Bridge lock unavailable (Redis offline) — failing closed to prevent concurrent sheet corruption.",
        };
      }
      // If an outbound edit arrived while another serverless instance holds the lock, preserve dirty markers
      // and signal the lock-holder to run a follow-up outbound flush once the lock releases.
      if (wantsOutboundOuter && effectiveMode === "live" && redisClient?.isOpen) {
        const dirtyToPreserve =
          Array.isArray(dirtyTabsHint) && dirtyTabsHint.length > 0
            ? dirtyTabsHint.filter((t) => BRIDGE_ALL_SYNCED_TABS.includes(t))
            : BRIDGE_ALL_SYNCED_TABS;
        markBridgeDirtyTabsInRedis_(key, dirtyToPreserve, { bumpSeq: true, markRerun: true });
      }
      return { skipped: true, reason: "Another bridge sync is already in progress." };
    }

    let startSeq = null;
    if (redisClient?.isOpen) {
      try {
        startSeq = await redisClient.get(`pulse:sheet_bridge_seq:${key}`);
      } catch { }
    }

    const supabase = getSupabaseAdmin();
    try {
      const { rawDrive, rawSheets, serviceAccountEmails } = getPrimaryRawGoogleClients();
      if (!rawDrive || !rawSheets) {
        throw new Error("Primary Google Service Account Drive/Sheets clients unavailable.");
      }

      const [clientRowRes, baseline, driveMeta, tkiCommRes] = await Promise.all([
        supabase
          .from("clients")
          .select("metadata")
          .eq("client_name", ctx.clientName)
          .maybeSingle(),
        loadBaselineRecord_(supabase, ctx),
        fetchDriveVersionMeta_(rawDrive, ctx.clientSheetId),
        ctx.clientId
          ? supabase
              .from("tenant_key_info")
              .select("key_info_extra")
              .eq("client_id", ctx.clientId)
              .maybeSingle()
          : Promise.resolve({ data: null }),
      ]);
      const bridgeCommissionsEnabled = Boolean(tkiCommRes?.data?.key_info_extra?.commissions?.enabled);

      const curMeta = clientRowRes?.data?.metadata || {};
      const curState = curMeta.sheet_bridge_state || {};
      const lastSyncedVersion = String(baseline.driveVersion || curState.lastSyncedDriveVersion || "");
      const lastPulseWrittenVersion = String(curState.lastPulseWrittenVersion || "");

      const lastOutboundMs = curState.lastOutboundAt ? new Date(curState.lastOutboundAt).getTime() : 0;
      const isRecentSaWrite =
        Boolean(driveMeta.lastModifyingEmail && serviceAccountEmails.includes(driveMeta.lastModifyingEmail)) &&
        Date.now() - lastOutboundMs < 20000;

      const driveVersionChanged = Boolean(
        driveMeta.version &&
        driveMeta.version !== lastSyncedVersion &&
        driveMeta.version !== lastPulseWrittenVersion &&
        !isRecentSaWrite
      );
      const initialSheetUnchanged = Boolean(
        !driveVersionChanged &&
        driveMeta.version &&
        (String(driveMeta.version) === lastSyncedVersion ||
          (lastPulseWrittenVersion && String(driveMeta.version) === lastPulseWrittenVersion))
      );

      const hasUnmigratedNoteTabs = BRIDGE_BIDIRECTIONAL_TABS.some(
        (t) =>
          BRIDGE_NOTE_TABS.has(t) &&
          Number(baseline.tabs?.[t]?.noteBoundsVersion || baseline.noteBoundsVersion || 1) <
          CURRENT_NOTE_BOUNDS_VERSION
      );
      const wantsInbound =
        direction === "inbound" ||
        direction === "inbound_check" ||
        direction === "both";
      const wantsOutbound = direction === "outbound" || direction === "both";
      const forceInboundFetch = direction === "inbound" || force;
      const canPullInbound = Boolean(
        wantsInbound && (driveVersionChanged || forceInboundFetch || (direction !== "inbound_check" && hasUnmigratedNoteTabs))
      );

      // Fast-path exit on pure inbound read check (~60ms Drive metadata check only!)
      if (direction === "inbound_check" && !driveVersionChanged && !force) {
        return {
          success: true,
          mode: effectiveMode,
          checked: true,
          driveVersion: driveMeta.version,
          inboundChanged: false,
          outboundChanged: false,
        };
      }

      if (effectiveMode === "live" && canPullInbound && ioLockToken === "no-redis" && !force) {
        ioLockToken = await acquireRedisBridgeIoLock_(key, 120, { failClosed: true });
        if (!ioLockToken) {
          return {
            skipped: true,
            lockUnavailable: true,
            reason: "Bridge lock unavailable (Redis offline) — failing closed before live inbound commit.",
          };
        }
      }

      let redisDirtyTabs = [];
      if (redisClient?.isOpen) {
        try {
          redisDirtyTabs = await redisClient.sMembers(`pulse:sheet_bridge_dirty:${key}`);
        } catch { }
      }

      _clientNameByBridgeKey.set(key, ctx.clientName);
      const queuedStructOps = await loadPendingStructuralOps_(key, { clientName: ctx.clientName, baseline });
      const isCoreRowShift_ = (req) =>
        Boolean(
          req?.moveDimension?.source?.dimension === "ROWS" ||
          req?.insertDimension?.range?.dimension === "ROWS" ||
          req?.deleteDimension?.range?.dimension === "ROWS"
        );
      const coreRowShiftOps = queuedStructOps.filter((op) => isCoreRowShift_(op.req));
      const cosmeticGroupOps = queuedStructOps.filter((op) => !isCoreRowShift_(op.req));
      let executedPreDiffCoreCount = 0;

      // Phase 1 FIRST (before reading Google Sheet or computing diffs):
      // Execute queued structural row shifts on the live Google Sheet AND mirror them onto baseline
      // so computeThreeWayTabMerge compares identical post-shift row coordinates.
      if (wantsOutbound && effectiveMode === "live" && coreRowShiftOps.length > 0) {
        const preShiftMeta = await withRetry(() =>
          rawSheets.spreadsheets.get({
            spreadsheetId: ctx.clientSheetId,
            fields: "sheets(properties(sheetId,title,gridProperties))",
          })
        );
        const preShiftPropsByTitle = createSafeMap_();
        const preRowCountByTab = createSafeMap_();
        for (const sh of preShiftMeta?.data?.sheets || []) {
          const tName = sh.properties?.title;
          if (!tName || PROTOTYPE_KEYS.has(tName)) continue;
          const sId = sh.properties?.sheetId;
          const rCount = Math.max(1, Number(sh.properties?.gridProperties?.rowCount || 0));
          const cCount = Math.max(1, Number(sh.properties?.gridProperties?.columnCount || 0));
          preShiftPropsByTitle[tName] = { sheetId: sId, rowCount: rCount, columnCount: cCount };
          preRowCountByTab[tName] = rCount;
        }
        const preDiffCoreBatch = [];
        const executedPreDiffIds = new Set();
        const opsByTabForBaseline = createSafeMap_();
        const jobTabTemplateCache = createSafeMap_();
        const getPreShiftJobTabTemplates_ = async (tabName) => {
          if (tabName !== "Confirmed" && tabName !== "Pipeline") return null;
          if (jobTabTemplateCache[tabName]) return jobTabTemplateCache[tabName];
          const tRes = await withRetry(() =>
            rawSheets.spreadsheets.values.get({
              spreadsheetId: ctx.clientSheetId,
              range: `${tabName}!A1:DC25`,
              valueRenderOption: "FORMULA",
            })
          ).catch(() => null);
          const tForms = tRes?.data?.values || [];
          const info = {
            isJobCosting: isJobCostingStyle({ headers: tForms[0] || [] }) || isWave10DualDirectCostsHeader(tForms[0] || []),
            isWave10DirectCosts: isWave10DualDirectCostsHeader(tForms[0] || []),
            ...extractCanonicalJobTabFormulaTemplates_(tForms),
          };
          jobTabTemplateCache[tabName] = info;
          return info;
        };

        const lastPopulatedRow0ByTab = createSafeMap_();
        for (const op of coreRowShiftOps) {
          let realGid = preShiftPropsByTitle[op.tabName]?.sheetId;
          if (realGid === null || realGid === undefined) {
            realGid = await getSheetGid(rawSheets, ctx.clientSheetId, op.tabName).catch(() => null);
          }
          if (realGid === null || realGid === undefined) continue;
          if (op.opId) executedPreDiffIds.add(op.opId);
          executedPreDiffCoreCount++;

          const rewritten = rewriteStructuralRequestSheetId_(op.req, realGid);
          if (isFixedPoolJobTab(op.tabName)) {
            if (lastPopulatedRow0ByTab[op.tabName] === undefined) {
              lastPopulatedRow0ByTab[op.tabName] = findLastPopulatedRow0(baseline.tabs?.[op.tabName]?.values);
            }
            const calcTabName = JOB_TAB_TO_CALC_TAB[op.tabName];
            const calcProps = calcTabName ? preShiftPropsByTitle[calcTabName] : null;
            const calcTabMeta = calcProps
              ? { sheetId: calcProps.sheetId, rowCount: preRowCountByTab[calcTabName] ?? calcProps.rowCount, columnCount: calcProps.columnCount }
              : null;
            const normalized = normalizeJobTabStructuralOpForPool({
              op,
              rewrittenReq: rewritten,
              realGid,
              curRows: preRowCountByTab[op.tabName] || 0,
              lastPopulatedRow0: lastPopulatedRow0ByTab[op.tabName] || 0,
              calcTabMeta,
            });
            if (normalized.baselineOp) {
              if (!opsByTabForBaseline[op.tabName]) opsByTabForBaseline[op.tabName] = [];
              opsByTabForBaseline[op.tabName].push(normalized.baselineOp);
            }
            const seedReqs_ = async (rngs) => {
              if (!rngs?.length) return [];
              const tmpl = await getPreShiftJobTabTemplates_(op.tabName);
              return rngs.flatMap((rng) => buildCanonicalInsertedRowFormulaRequests_({ tabName: op.tabName, sheetId: realGid, startIndex: rng.startIndex, endIndex: rng.endIndex, isJobCosting: Boolean(tmpl?.isJobCosting), isWave10DirectCosts: Boolean(tmpl?.isWave10DirectCosts), commissionsEnabled: bridgeCommissionsEnabled, canonicalBwTemplate: tmpl?.canonicalBwTemplate || null, canonicalDcTemplate: tmpl?.canonicalDcTemplate || null }));
            };
            const preReqs = await seedReqs_(normalized.preMoveFormulaSeedRanges);
            const mvIdx = preReqs.length ? normalized.requests.findIndex((r) => Boolean(r?.moveDimension)) : -1;
            if (mvIdx >= 0) preDiffCoreBatch.push(...normalized.requests.slice(0, mvIdx), ...preReqs, ...normalized.requests.slice(mvIdx));
            else preDiffCoreBatch.push(...normalized.requests, ...preReqs);
            if (normalized.formulaSeedRanges.length > 0) preDiffCoreBatch.push(...(await seedReqs_(normalized.formulaSeedRanges)));
            const bReq = normalized.baselineOp?.req;
            const curLast0 = lastPopulatedRow0ByTab[op.tabName] || 0;
            if (Number.isInteger(normalized.baselineOp?.clearStart0) && normalized.baselineOp.clearEnd0 <= curLast0) {
              lastPopulatedRow0ByTab[op.tabName] = Math.max(0, curLast0 - (normalized.baselineOp.clearEnd0 - normalized.baselineOp.clearStart0));
            } else if (bReq?.moveDimension?.source?.dimension === "ROWS") {
              const { startIndex: ms, endIndex: me } = bReq.moveDimension.source;
              const md = Number(bReq.moveDimension.destinationIndex ?? 0);
              if (ms > md && md <= curLast0) lastPopulatedRow0ByTab[op.tabName] = curLast0 + (me - ms);
            }
            preRowCountByTab[op.tabName] = normalized.nextCurRows;
            if (calcTabName && normalized.nextCalcRowCount !== null) {
              preRowCountByTab[calcTabName] = normalized.nextCalcRowCount;
            }
            continue;
          }

          if (op.tabName) {
            if (!opsByTabForBaseline[op.tabName]) opsByTabForBaseline[op.tabName] = [];
            opsByTabForBaseline[op.tabName].push(op);
          }

          const delRange = op.req?.deleteDimension?.range;
          const insRange = op.req?.insertDimension?.range;
          const mov = op.req?.moveDimension;
          if (mov?.source?.dimension === "ROWS" && op.tabName) {
            const neededMax = Math.max(Number(mov.source.endIndex || 0), Number(mov.destinationIndex || 0));
            const curRows = preRowCountByTab[op.tabName] || 0;
            if (curRows > 0 && neededMax > curRows) {
              preDiffCoreBatch.push({
                insertDimension: { // tail-capacity-append-only
                  range: {
                    sheetId: realGid,
                    dimension: "ROWS",
                    startIndex: curRows,
                    endIndex: neededMax + 15,
                  },
                  inheritFromBefore: true,
                },
              });
              preRowCountByTab[op.tabName] = neededMax + 15;
            }
            if (Number(mov.destinationIndex || 0) > Number(mov.source.endIndex || 0)) {
              preDiffCoreBatch.push({
                updateDimensionProperties: {
                  range: {
                    sheetId: realGid,
                    dimension: "ROWS",
                    startIndex: Number(mov.source.startIndex || 0),
                    endIndex: Number(mov.source.endIndex || 0),
                  },
                  properties: { hiddenByUser: false },
                  fields: "hiddenByUser",
                },
              });
            }
          }
          preDiffCoreBatch.push(rewritten);
          if (op.tabName) {
            if (delRange?.dimension === "ROWS") {
              preRowCountByTab[op.tabName] = Math.max(
                1,
                (preRowCountByTab[op.tabName] || 1) -
                Math.max(0, Number(delRange.endIndex) - Number(delRange.startIndex))
              );
            } else if (insRange?.dimension === "ROWS") {
              preRowCountByTab[op.tabName] =
                (preRowCountByTab[op.tabName] || 0) +
                Math.max(0, Number(insRange.endIndex) - Number(insRange.startIndex));
            }
          }
        }

        if (preDiffCoreBatch.length > 0) {
          await withRetry(() =>
            rawSheets.spreadsheets.batchUpdate({
              spreadsheetId: ctx.clientSheetId,
              requestBody: { requests: preDiffCoreBatch },
            })
          );
          await runDbLocked_(async () => {
            if (executedPreDiffIds.size > 0) {
              await clearPendingStructuralOpsById_(key, executedPreDiffIds, { clientName: ctx.clientName });
              baseline.pendingStructuralOps = (baseline.pendingStructuralOps || []).filter(
                (op) => op?.opId && !executedPreDiffIds.has(op.opId)
              );
              baseline.executedStructOpIds = [
                ...new Set([...(baseline.executedStructOpIds || []), ...executedPreDiffIds]),
              ];
            }
            for (const [tName, tOps] of Object.entries(opsByTabForBaseline)) {
              if (PROTOTYPE_KEYS.has(tName)) continue;
              baseline.tabs[tName] = applyCoreRowShiftOpsToTabBaseline_(
                baseline.tabs?.[tName] || { values: [], notes: createSafeMap_(), noteBoundsVersion: baseline.noteBoundsVersion || 1 },
                tOps
              );
            }
            const postShiftDriveMeta = await fetchDriveVersionMeta_(rawDrive, ctx.clientSheetId).catch(() => null);
            if (postShiftDriveMeta?.version) {
              driveMeta.version = postShiftDriveMeta.version;
              driveMeta.modifiedTime = postShiftDriveMeta.modifiedTime || driveMeta.modifiedTime;
            }
            await saveBaselineRecord_(supabase, ctx, {
              driveVersion: driveMeta.version || baseline.driveVersion,
              tabs: baseline.tabs,
              noteBoundsVersion: baseline.noteBoundsVersion || 1,
            });
          });
        }
      }

      const canSkipIdleRealSheetFetch =
        !canPullInbound &&
        !force &&
        !dirtyTabsHint &&
        redisClient?.isOpen &&
        redisDirtyTabs.length === 0 &&
        queuedStructOps.length === 0 &&
        !hasUnmigratedNoteTabs &&
        Boolean(baseline.driveVersion) &&
        String(baseline.driveVersion) === String(driveMeta.version || "") &&
        BRIDGE_ALL_SYNCED_TABS.every((t) => Array.isArray(baseline.tabs?.[t]?.values) && baseline.tabs[t].values.length > 0);

      if (canSkipIdleRealSheetFetch && ctx.clientId && baseline.updatedAt) {
        try {
          const latestSourceMs = await getLatestBridgeSourceUpdatedAtMs_(supabase, ctx);
          const baseMs = Date.parse(baseline.updatedAt);
          if (Number.isFinite(latestSourceMs) && Number.isFinite(baseMs) && latestSourceMs <= baseMs - 2000) {
            return {
              success: true,
              mode: effectiveMode,
              checked: true,
              skippedIdle: true,
              driveVersion: driveMeta.version,
              inboundChanged: false,
              outboundChanged: false,
            };
          }
        } catch {
          // Fall through to full check on DB error
        }
      }

      const needRealSheetFetch = canPullInbound || wantsOutbound;

      const structDirtyTabs = queuedStructOps.map((op) => op.tabName).filter(Boolean);
      const scopedDirtyTabs = [
        ...new Set([
          ...(Array.isArray(dirtyTabsHint) ? dirtyTabsHint : []),
          ...redisDirtyTabs,
          ...structDirtyTabs,
        ]),
      ].filter((t) => BRIDGE_ALL_SYNCED_TABS.includes(t));

      const canScopeToDirtyTabsOnly =
        wantsOutbound &&
        !force &&
        !canPullInbound &&
        scopedDirtyTabs.length > 0;

      const codecMode = resolveBridgeCodecMode_(ctx);
      const isDirectSqlCodec = codecMode === "direct_sql";
      const mergeContextMeta = { fetchedSheetDriveVersion: String(driveMeta.version || "") };
      let sheetBundle = null;
      const preloadedSupaByTab = createSafeMap_();
      const preloadedRevByTab = createSafeMap_();
      let preloadedDirectBatch = null;
      if (needRealSheetFetch) {
        const tabsToLoad = selectBridgeTabsToLoad({
          canScopeToDirtyTabsOnly,
          scopedDirtyTabs,
          canPullInbound,
          wantsOutbound,
        });
        const jobLoadPromise = Promise.all(
          ["Confirmed", "Pipeline"].map(async (tName) => {
            if (!tabsToLoad.includes(tName)) return null;
            preloadedRevByTab[tName] = getTabWriteRevision_(ctx.clientName, "client", tName);
            return [tName, null];
          })
        );
        const deliveredTargetCoord = resolveDeliveredTargetCoord_(ctx);
        const fallbackDeliveredVal = deliveredTargetCoord
          ? baseline.tabs?.Delivered?.values?.[deliveredTargetCoord.row0]?.[deliveredTargetCoord.col0]
          : undefined;
        if (isDirectSqlCodec || codecMode === "shadow") {
          preloadedDirectBatch = await projectRelationalTabsForBridge(
            ctx,
            tabsToLoad.filter((t) => BRIDGE_ALL_SYNCED_TABS.includes(t) || t === "OutgNotes"),
            {
              includeNotes: true,
              fallbackDeliveredD81: fallbackDeliveredVal,
              keyInfoBaselineGrid: baseline.tabs?.KeyInfo?.values || null,
            }
          ).catch((projErr) => {
            if (isDirectSqlCodec) throw projErr;
            return null;
          });
        }
        const loadedJobPairs = await jobLoadPromise;
        const minRowHorizonByTab = createSafeMap_();
        for (const pair of loadedJobPairs) {
          if (!pair) continue;
          const [tName, legacyJobRec] = pair;
          const supaRec = isDirectSqlCodec ? preloadedDirectBatch?.[tName] || null : legacyJobRec;
          if (supaRec) {
            preloadedSupaByTab[tName] = supaRec;
            if (codecMode === "shadow" && legacyJobRec && preloadedDirectBatch?.[tName]) {
              const sDiffs = compareBridgeProjectedEditableCells(tName, legacyJobRec, preloadedDirectBatch[tName], {
                isEditableCellFn: isCellInEditableBridgePosition,
                areEquivalentFn: areBridgeCellsEquivalent,
                isTextOnlyCellFn: isBridgeTextOnlyCell_,
                isWithinNoteBoundsFn: isCoordWithinFetchedNoteBounds_,
                noteTabs: BRIDGE_NOTE_TABS,
                colToLetterFn: colIdx0ToLetter,
              });
              if (sDiffs.length > 0) {
                console.warn(
                  `[bridge-codec-shadow] ${ctx.clientName} ${tName} diffCount=${sDiffs.length}`,
                  JSON.stringify(sDiffs.slice(0, 5))
                );
              }
            }
          }
          const supaLast = findLastActiveJobRowCount_(supaRec?.values_grid || []);
          const baseLast = findLastActiveJobRowCount_(baseline.tabs?.[tName]?.values || []);
          minRowHorizonByTab[tName] = Math.max(supaLast, baseLast);
        }
        const fetchedSheetDriveVersion = String(driveMeta.version || "");
        sheetBundle = await fetchRealSheetTabsAndNotes_(rawSheets, ctx.clientSheetId, tabsToLoad, {
          minRowHorizonByTab,
        });
        /** @type {any} */ (mergeContextMeta).fetchedSheetDriveVersion = fetchedSheetDriveVersion;
      }

      const mergeResults = [];
      const tabGridsMap = createSafeMap_();
      const inboundAppliedTabs = [];
      const allInboundDiffs = [];
      const allOutboundDiffs = [];
      const allConflicts = [];
      const allQuarantinedErrors = [];
      const allHealedFormulas = [];
      const allRevertedOutboundOnlyEdits = [];
      let totalFormulaProtected = 0;
      const outboundValueRanges = [];
      const outboundNoteRequests = [];
      let outboundOutgoingsNoteChanges = [];
      let inboundOutgoingsNoteChanges = [];
      const nextBaselineTabs = { ...baseline.tabs };
      const maxTargetRowByTab = createSafeMap_();
      const maxTargetColByTab = createSafeMap_();
      const mergedRevByTab = createSafeMap_();

      const tabsToProcess = canScopeToDirtyTabsOnly
        ? scopedDirtyTabs
        : wantsOutbound
          ? BRIDGE_ALL_SYNCED_TABS
          : BRIDGE_BIDIRECTIONAL_TABS;

      const hasJobsTabInPass = tabsToProcess.includes("Confirmed") || tabsToProcess.includes("Pipeline");
      const [extLinksByTab, formulaOverridesByTab, { activeByTab: activeReordersByTab, expiredTabs: expiredReorderTabs }] = await Promise.all([
        hasJobsTabInPass
          ? loadExternallyLinkedCellsByTab_(supabase, ctx.clientId)
          : Promise.resolve({ Confirmed: new Set(), Pipeline: new Set() }),
        loadFormulaOverridesByTab_(supabase, ctx.clientId),
        loadAuthorizedRowReordersByTab_(supabase, ctx.clientId),
      ]);
      const allConsumedFormulaOverrides = [];
      /** @type {Array<{ tabName: any, expiredOnly?: boolean, authorizedAt?: any }>} */
      const consumedAuthorizedRowReorders = (expiredReorderTabs || []).map((t) => ({
        tabName: t,
        expiredOnly: true,
      }));

      let bootstrappedBaselineTab = false;

      for (const tabName of tabsToProcess) {
        const sheetTab = sheetBundle?.resultByTab?.[tabName];
        if (!sheetTab) continue;

        const curRev = getTabWriteRevision_(ctx.clientName, "client", tabName);
        const hasFreshPreload = Boolean(preloadedSupaByTab[tabName]) && preloadedRevByTab[tabName] === curRev;
        const deliveredTargetCoordForLoop = resolveDeliveredTargetCoord_(ctx);
        const supaRec = hasFreshPreload
          ? preloadedSupaByTab[tabName]
          : await loadBridgeProjectedTabRecord_(ctx, tabName, rawSheets, {
              includeNotes: true,
              preloadedDirectBatch,
              fallbackDeliveredD81: deliveredTargetCoordForLoop
                ? baseline.tabs?.Delivered?.values?.[deliveredTargetCoordForLoop.row0]?.[deliveredTargetCoordForLoop.col0]
                : undefined,
              keyInfoBaselineGrid: baseline.tabs?.KeyInfo?.values || null,
            }).catch(() => null);
        if (!supaRec) continue;
        mergedRevByTab[tabName] = hasFreshPreload
          ? curRev
          : getTabWriteRevision_(ctx.clientName, "client", tabName);

        tabGridsMap[tabName] = {
          supaValues: supaRec.values_grid || [],
          sheetValues: sheetTab.values || [],
        };

        const hasExistingBaselineTab = Boolean(
          baseline.tabs &&
          Object.prototype.hasOwnProperty.call(baseline.tabs, tabName) &&
          Array.isArray(baseline.tabs[tabName]?.values)
        );
        if (!hasExistingBaselineTab) {
          bootstrappedBaselineTab = true;
        }
        const baseTab = hasExistingBaselineTab
          ? baseline.tabs[tabName]
          : {
            values: sheetTab.values || [],
            notes: cloneSafeNotes_(sheetTab.notes),
            noteBoundsVersion: CURRENT_NOTE_BOUNDS_VERSION,
          };
        const tabNoteBoundsVer = Number(baseTab.noteBoundsVersion || baseline.noteBoundsVersion || 1);
        const merge = computeThreeWayTabMerge({
          tabName,
          baselineValues: baseTab.values,
          baselineNotes: baseTab.notes,
          sheetValues: sheetTab.values,
          sheetFormulas: sheetTab.formulas,
          sheetNotes: sheetTab.notes,
          supaValues: supaRec.values_grid || [],
          supaFormulas: supaRec.formulas_grid || supaRec.values_grid || [],
          supaNotes: supaRec.notes_grid || {},
          applyOutboundToBaseline: Boolean(wantsOutbound && effectiveMode === "live"),
          allowInbound: hasExistingBaselineTab ? canPullInbound : false,
          supportsNotesOverride: sheetBundle?.notesFetchFailed ? false : null,
          fetchedNoteBounds: sheetBundle?.fetchedNoteBoundsByTab || null,
          maxRowBound: sheetTab.scannedRowLimit || null,
          baselineNoteBoundsVersion: tabNoteBoundsVer,
          externallyLinkedCells: extLinksByTab[tabName]?.size ? extLinksByTab[tabName] : null,
          formulaOverrideCells: formulaOverridesByTab[tabName]?.size ? formulaOverridesByTab[tabName] : null,
          directRelationalProjection: isDirectSqlCodec,
          sheetUnchanged: Boolean(hasExistingBaselineTab && initialSheetUnchanged),
          authorizedRowReorder: activeReordersByTab?.[tabName] || null,
          deliveredTargetCoord: resolveDeliveredTargetCoord_(ctx),
          hasExistingBaseline: hasExistingBaselineTab,
        });
        if (tabName === "Outgoings" && Array.isArray(merge.inboundNoteChanges) && merge.inboundNoteChanges.length > 0) {
          normalizeInboundOutgoingsCopiedPlaceholders_(merge, {
            supaValues: supaRec.values_grid || [],
            sheetValues: sheetTab.values || [],
            wantsOutbound,
            effectiveMode,
          });
        }
        if (tabName === "Confirmed" && effectiveMode === "live" && canPullInbound && merge.inboundCellChanges.length > 0) {
          try {
            await quarantineBlockedInboundRetainerEdits_(supabase, ctx, [{ tabName, merge, supaRec, sheetTab }]);
          } catch (qRetErr) {
            console.warn(`[clientSheetBridge] Retainer inbound quarantine skipped for ${ctx.clientName}:`, qRetErr?.message || qRetErr);
          }
        }
        mergeResults.push({ tabName, merge, supaRec, sheetTab });
        if (Array.isArray(merge.consumedFormulaOverrides) && merge.consumedFormulaOverrides.length > 0) {
          allConsumedFormulaOverrides.push(...merge.consumedFormulaOverrides);
        }

        if (merge.inboundCellChanges.length > 0 || merge.inboundNoteChanges.length > 0) {
          allInboundDiffs.push(
            ...merge.inboundCellChanges,
            ...merge.inboundNoteChanges.map((n) => ({ ...n, isNote: true }))
          );
          inboundAppliedTabs.push(tabName);
          if (tabName === "Outgoings" && merge.inboundNoteChanges.length > 0) {
            inboundOutgoingsNoteChanges = merge.inboundNoteChanges;
          }
        }
        if (merge.outboundCellChanges.length > 0 || merge.outboundNoteChanges.length > 0) {
          allOutboundDiffs.push(
            ...merge.outboundCellChanges,
            ...merge.outboundNoteChanges.map((n) => ({ ...n, isNote: true }))
          );
        }
        if (merge.conflicts.length > 0) {
          allConflicts.push(...merge.conflicts);
        }
        if (Array.isArray(merge.quarantinedErrorCells) && merge.quarantinedErrorCells.length > 0) {
          allQuarantinedErrors.push(...merge.quarantinedErrorCells);
        }
        if (Array.isArray(merge.healedFormulaCells) && merge.healedFormulaCells.length > 0) {
          allHealedFormulas.push(...merge.healedFormulaCells);
        }
        if (Array.isArray(merge.revertedOutboundOnlyEdits) && merge.revertedOutboundOnlyEdits.length > 0) {
          allRevertedOutboundOnlyEdits.push(...merge.revertedOutboundOnlyEdits);
        }
        totalFormulaProtected += merge.formulaCellsProtectedCount;

        if (wantsOutbound && merge.outboundCellChanges.length > 0) {
          for (const ch of merge.outboundCellChanges) {
            const curMax = maxTargetRowByTab[tabName] || 0;
            if (ch.row0 + 1 > curMax) maxTargetRowByTab[tabName] = ch.row0 + 1;
            const curMaxC = maxTargetColByTab[tabName] || 0;
            if (ch.col0 + 1 > curMaxC) maxTargetColByTab[tabName] = ch.col0 + 1;
          }
          outboundValueRanges.push(...coalesceRowChangesToBatchRanges(tabName, merge.outboundCellChanges));
        }
        if (wantsOutbound && merge.outboundNoteChanges.length > 0) {
          for (const n of merge.outboundNoteChanges) {
            const curMax = maxTargetRowByTab[tabName] || 0;
            if (n.row0 + 1 > curMax) maxTargetRowByTab[tabName] = n.row0 + 1;
            const curMaxC = maxTargetColByTab[tabName] || 0;
            if (n.col0 + 1 > curMaxC) maxTargetColByTab[tabName] = n.col0 + 1;
          }
          outboundNoteRequests.push(...buildUpdateCellsNoteRequests_(sheetTab.sheetId, merge.outboundNoteChanges));
          if (tabName === "Outgoings") {
            outboundOutgoingsNoteChanges = merge.outboundNoteChanges;
          }
        }

        const tabUpgradedNotes =
          BRIDGE_NOTE_TABS.has(tabName) &&
          !sheetBundle?.notesFetchFailed &&
          (canPullInbound || (wantsOutbound && effectiveMode === "live"));
        nextBaselineTabs[tabName] = {
          values: merge.nextBaselineValues,
          notes: merge.nextBaselineNotes,
          noteBoundsVersion: tabUpgradedNotes
            ? CURRENT_NOTE_BOUNDS_VERSION
            : Number(baseTab.noteBoundsVersion || baseline.noteBoundsVersion || 1),
        };
      }

      const shouldApplyInboundNow =
        inboundAppliedTabs.length > 0 &&
        wantsInbound &&
        (effectiveMode === "live" || allowDryRunApplyInbound);

      // Mirror Outgoings notes (outbound, applied inbound, and any blank/drifted OutgNotes!G13:AV111 cells) into OutgNotes on Google Sheet
      const combinedOutgNoteChangesForSheet = [
        ...outboundOutgoingsNoteChanges,
        ...(shouldApplyInboundNow ? inboundOutgoingsNoteChanges : []),
      ];
      if (wantsOutbound && sheetBundle?.resultByTab?.OutgNotes) {
        const outgMirrorByCoord = new Map();
        for (const ch of combinedOutgNoteChangesForSheet) {
          if (!ch || !Number.isInteger(ch.row0) || !Number.isInteger(ch.col0)) continue;
          outgMirrorByCoord.set(`${ch.row0}:${ch.col0}`, ch);
        }
        const outgMr = mergeResults.find((mr) => mr.tabName === "Outgoings");
        if (outgMr?.merge?.mergedNotes) {
          const authOutNotes = outgMr.merge.mergedNotes;
          const curOutgNotesVals = sheetBundle.resultByTab.OutgNotes.values || [];
          const outgNoteMirrorCols = [0];
          for (let c0 = 6; c0 <= 47; c0++) outgNoteMirrorCols.push(c0);
          for (let r0 = 12; r0 <= 110; r0++) {
            for (const c0 of outgNoteMirrorCols) {
              const coordKey = `${r0}:${c0}`;
              if (outgMirrorByCoord.has(coordKey)) continue;
              const expectedNote = String(authOutNotes[coordKey] || "");
              const sheetOnVal = String(curOutgNotesVals?.[r0]?.[c0] || "");
              if (expectedNote !== sheetOnVal) {
                outgMirrorByCoord.set(coordKey, { row0: r0, col0: c0, to: expectedNote });
              }
            }
          }
        }
        if (outgMirrorByCoord.size > 0) {
          const outgNotesRanges = buildOutgNotesMirrorUpdates(
            [...outgMirrorByCoord.values()],
            sheetBundle.resultByTab.OutgNotes.values || []
          );
          outboundValueRanges.push(...outgNotesRanges);
        }
      }
      if (wantsOutbound && sheetBundle?.resultByTab?.Outgoings) {
        const outgMr = mergeResults.find((mr) => mr.tabName === "Outgoings");
        const hasEmpCommExpense =
          Boolean(preloadedDirectBatch?.inputsBundle?.outgoingItems?.some((it) => isEmployeeCommissionOutgoingRow(it))) ||
          Boolean(
            outgMr &&
              (outgMr.supaRec?.values_grid || [])
                .slice(125, 224)
                .some((r) => isEmployeeCommissionExpenseLabel(r?.[0]))
          );
        if (hasEmpCommExpense) {
          const salaryFormulaRanges = buildOutboundEmployeeCommissionSalaryRowFormulaRanges(
            sheetBundle.resultByTab.Outgoings.formulas || []
          );
          outboundValueRanges.push(...salaryFormulaRanges);
        }
        const { buildOutboundMultiRowDividendFormulaRanges } = await import("./sheetBridge/employeeTermsBridgeCodec.js");
        const multiDivRanges = buildOutboundMultiRowDividendFormulaRanges({
          outgoingsValues: outgMr?.supaRec?.values_grid || [],
          outgoingsFormulas: sheetBundle.resultByTab.Outgoings.formulas || [],
          performanceFormulas: sheetBundle.resultByTab.Performance?.formulas || [],
          cashFormulas: sheetBundle.resultByTab.Cash?.formulas || [],
        });
        if (multiDivRanges.length > 0) {
          outboundValueRanges.push(...multiDivRanges);
        }
      }

      let finalDriveVersion = driveMeta.version;
      let finalModifiedTime = driveMeta.modifiedTime;
      let concurrentHumanEditDetected = false;
      const checkedBidirectionalTabs = tabsToProcess.filter(
        (t) => BRIDGE_BIDIRECTIONAL_TAB_SET.has(t) && Boolean(sheetBundle?.resultByTab?.[t])
      );
      if (effectiveMode === "live" && (allQuarantinedErrors.length > 0 || checkedBidirectionalTabs.length > 0)) {
        try {
          await recordAndAlertQuarantinedBridgeFormulaErrors_(supabase, ctx, allQuarantinedErrors, {
            checkedBidirectionalTabs,
          });
        } catch (qErr) {
          console.warn(
            `[clientSheetBridge] Formula quarantine alert skipped for ${ctx.clientName}:`,
            qErr?.message || qErr
          );
        }
      }
      const hasOutgoingsDeliveryPctFormatHeal = Boolean(
        wantsOutbound &&
          mergeResults.some(
            (mr) =>
              mr.tabName === "Outgoings" &&
              mr.sheetTab?.colENonPercentNumericRows?.size > 0 &&
              buildOutboundOutgoingsDeliveryPctFormattingRequests({
                sheetId: mr.sheetTab?.sheetId ?? 0,
                outboundCellChanges: mr.merge.outboundCellChanges,
                existingPercentRowNums: mr.sheetTab?.colEPercentRows || null,
                nonPercentRowNumsToHeal: mr.sheetTab?.colENonPercentNumericRows || null,
                maxRowCount: mr.sheetTab?.rowCount || null,
              }).length > 0
          )
      );
      let appliedOutgoingsDeliveryPctFormatHeal = false;
      const effectiveStructuralCount = executedPreDiffCoreCount + cosmeticGroupOps.length;
      const hasOutboundWork =
        outboundValueRanges.length > 0 ||
        outboundNoteRequests.length > 0 ||
        effectiveStructuralCount > 0 ||
        hasOutgoingsDeliveryPctFormatHeal;

      // Pre-write row-shift circuit breaker MUST run BEFORE inbound Supabase writes commit
      if (wantsOutbound && effectiveMode === "live" && hasOutboundWork) {
        for (const mr of mergeResults) {
          const tabPermit = activeReordersByTab?.[mr.tabName] || null;
          const hazard = detectOutboundRowShiftHazard_(mr.tabName, {
            outboundCellChanges: mr.merge.outboundCellChanges,
            formulaCellsProtectedCount: mr.merge.formulaCellsProtectedCount,
            supaValues: mr.supaRec?.values_grid || [],
            sheetValues: mr.sheetTab?.values || [],
            supaNotes: mr.supaRec?.notes_grid || null,
            sheetNotes: mr.sheetTab?.notes || null,
            executedPreDiffCoreCount,
            authorizedRowReorder: tabPermit,
          });
          if (hazard.tripped) {
            import("./systemHealthWatchdog.js")
              .then(({ recordCircuitBreakerTripTelemetry }) =>
                recordCircuitBreakerTripTelemetry({
                  clientName: ctx?.clientName || clientName,
                  subsystem: "sheet_bridge",
                  tabName: mr.tabName,
                  reason: hazard.reason,
                })
              )
              .catch(() => { });
            throw new Error(hazard.reason);
          }
          if (tabPermit && hazard.authorizedReorderUsed) {
            consumedAuthorizedRowReorders.push({
              tabName: mr.tabName,
              authorizedAt: tabPermit.authorizedAt,
            });
          }
        }
      }

      let commSyncOutboundTabsFromInbound = [];
      if (shouldApplyInboundNow) {
        _suppressOutboundByClient.add(key);
        try {
          const commitRes = await runDbLocked_(() =>
            commitInboundBridgeMergesDirect({
              ctx,
              mergeResults,
              inboundAppliedTabs,
              sheetNotesFetchFailed: Boolean(sheetBundle?.notesFetchFailed),
              areBridgeCellsEquivalent,
              isBridgeTextOnlyCell: isBridgeTextOnlyCell_,
              isCellInEditableBridgePosition,
            })
          );
          if (inboundAppliedTabs.includes("Confirmed")) {
            try {
              const sbGuard = getSupabaseAdmin();
              await recordAndAlertInboundRetainerInvoiceEdits_(sbGuard, ctx, mergeResults);
            } catch (guardErr) {
              console.warn(`[clientSheetBridge] Retainer edit guard skipped for ${ctx.clientName}:`, guardErr?.message || guardErr);
            }
          }
          if (Array.isArray(commitRes?.commSyncOutboundTabs)) {
            commSyncOutboundTabsFromInbound = commitRes.commSyncOutboundTabs;
          }
          if (commitRes?.masterCompRefreshed && ctx.masterComputeMode === "native") {
            markMasterComparisonsFresh(ctx.clientName);
          }
          invalidateMasterEngineCache(ctx.clientName, "client");

          await invalidatePmaClientCache(ctx.clientSheetId, ctx.masterSheetId).catch(() => { });
          try {
            const { invalidatePrecomputedMemoryCache } = await import("./triageEngine.js");
            invalidatePrecomputedMemoryCache();
          } catch { }
        } finally {
          _suppressOutboundByClient.delete(key);
        }
        if (effectiveMode === "live" && commSyncOutboundTabsFromInbound.length > 0) {
          scheduleOutboundSheetBridgeSync(ctx.clientName, commSyncOutboundTabsFromInbound);
        }
      }

      if (wantsOutbound && effectiveMode === "live" && hasOutboundWork) {
        const fetchedSheetDriveVersion = String(mergeContextMeta.fetchedSheetDriveVersion || "");
        let outboundWriteApiCallCount = 0;
        const preWriteMeta = fetchedSheetDriveVersion
          ? await fetchDriveVersionMeta_(rawDrive, ctx.clientSheetId).catch(() => null)
          : null;
        const resolveRealGid_ = async (tabName) => {
          const cached = sheetBundle?.sheetPropsByTitle?.[tabName]?.sheetId;
          if (cached !== null && cached !== undefined) return cached;
          return await getSheetGid(rawSheets, ctx.clientSheetId, tabName).catch(() => null);
        };

        const effectiveRowCountByTab = createSafeMap_();
        for (const [tName, props] of Object.entries(sheetBundle?.sheetPropsByTitle || {})) {
          if (PROTOTYPE_KEYS.has(tName)) continue;
          effectiveRowCountByTab[tName] = Math.max(1, Number(props.rowCount || 0));
        }

        // Expand sheet height / width if Supabase grew beyond live Google Sheet rowCount/columnCount during post-shift writes
        const postShiftExpandBatch = [];
        for (const [tName, props] of Object.entries(sheetBundle?.sheetPropsByTitle || {})) {
          if (PROTOTYPE_KEYS.has(tName)) continue;
          const postRows = effectiveRowCountByTab[tName] || Math.max(1, Number(props.rowCount || 0));
          const reqMaxRow = maxTargetRowByTab[tName] || 0;
          if (reqMaxRow > postRows) {
            const targetRows = reqMaxRow + 15;
            if (isFixedPoolJobTab(tName)) {
              const calcTabName = JOB_TAB_TO_CALC_TAB[tName];
              const calcProps = sheetBundle?.sheetPropsByTitle?.[calcTabName] || null;
              const lastPop0 = findLastPopulatedRow0(sheetBundle?.resultByTab?.[tName]?.values || []);
              const exp = buildFixedPoolTailExpansionRequests({ realGid: props.sheetId, curRows: postRows, neededRows: targetRows, calcTabMeta: calcProps ? { sheetId: calcProps.sheetId, rowCount: effectiveRowCountByTab[calcTabName] || calcProps.rowCount || 0, columnCount: calcProps.columnCount } : null, isLastRowOccupied: lastPop0 >= postRows - 1, calcMaxColCount: Number(calcProps?.columnCount) || 253 });
              postShiftExpandBatch.push(...exp.requests);
              if (calcProps && exp.nextCalcRowCount !== null) effectiveRowCountByTab[calcTabName] = exp.nextCalcRowCount;
              if ((tName === "Confirmed" || tName === "Pipeline") && exp.formulaSeedRange) {
                const tForms = sheetBundle?.resultByTab?.[tName]?.formulas || [];
                const tmpl = extractCanonicalJobTabFormulaTemplates_(tForms);
                postShiftExpandBatch.push(...buildCanonicalInsertedRowFormulaRequests_({ tabName: tName, sheetId: props.sheetId, startIndex: exp.formulaSeedRange.startIndex, endIndex: exp.formulaSeedRange.endIndex, isJobCosting: isJobCostingStyle({ headers: tForms[0] || sheetBundle?.resultByTab?.[tName]?.values?.[0] || [] }) || isWave10DualDirectCostsHeader(tForms[0] || sheetBundle?.resultByTab?.[tName]?.values?.[0] || []), isWave10DirectCosts: isWave10DualDirectCostsHeader(tForms[0] || sheetBundle?.resultByTab?.[tName]?.values?.[0] || []), commissionsEnabled: bridgeCommissionsEnabled, canonicalBwTemplate: tmpl.canonicalBwTemplate, canonicalDcTemplate: tmpl.canonicalDcTemplate }));
              }
            } else {
              postShiftExpandBatch.push({ insertDimension: { /* tail-capacity-append-only */ range: { sheetId: props.sheetId, dimension: "ROWS", startIndex: postRows, endIndex: targetRows }, inheritFromBefore: true } });
            }
            effectiveRowCountByTab[tName] = targetRows;
          }
          const curCols = Math.max(1, Number(props.columnCount || 0));
          const reqMaxCol = maxTargetColByTab[tName] || 0;
          if (reqMaxCol > curCols) {
            const targetCols = tName === "Budget" ? Math.max(77, reqMaxCol) : reqMaxCol;
            postShiftExpandBatch.push({
              appendDimension: {
                sheetId: props.sheetId,
                dimension: "COLUMNS",
                length: targetCols - curCols,
              },
            });
            if (tName === "Budget") {
              for (const colIdx0 of [20, 35]) {
                postShiftExpandBatch.push({
                  updateDimensionProperties: {
                    range: {
                      sheetId: props.sheetId,
                      dimension: "COLUMNS",
                      startIndex: colIdx0,
                      endIndex: colIdx0 + 1,
                    },
                    properties: { pixelSize: 180 },
                    fields: "pixelSize",
                  },
                });
              }
            }
          }
        }
        if (postShiftExpandBatch.length > 0) {
          await withRetry(() =>
            rawSheets.spreadsheets.batchUpdate({
              spreadsheetId: ctx.clientSheetId,
              requestBody: { requests: postShiftExpandBatch },
            })
          );
          outboundWriteApiCallCount++;
        }

        // Filter out any trailing blank clear ranges/notes beyond post-delete sheet bounds
        const safeOutboundValueRanges = outboundValueRanges.filter((vr) => {
          const m = String(vr?.range || "").match(/^([^!]+)![A-Z]+(\d+)/);
          if (!m) return true;
          const maxR = effectiveRowCountByTab[m[1]];
          if (!maxR || Number(m[2]) <= maxR) return true;
          const hasNonEmpty = (vr.values?.[0] || []).some((v) => v !== "" && v !== null && v !== undefined);
          return hasNonEmpty;
        });
        const safeOutboundNoteRequests = outboundNoteRequests.filter((nr) => {
          const rng = nr?.updateCells?.range;
          if (!rng) return true;
          const tEntry = Object.entries(sheetBundle?.sheetPropsByTitle || {}).find(([, p]) => p.sheetId === rng.sheetId);
          if (!tEntry) return true;
          const maxR = effectiveRowCountByTab[tEntry[0]];
          return !maxR || Number(rng.endRowIndex || 0) <= maxR;
        });

        // Phase 2: Write minimal coalesced cell-diff values & notes FIRST so data always persists
        if (safeOutboundValueRanges.length > 0) {
          for (let i = 0; i < safeOutboundValueRanges.length; i += 200) {
            const valChunk = safeOutboundValueRanges.slice(i, i + 200);
            await withRetry(() =>
              rawSheets.spreadsheets.values.batchUpdate({
                spreadsheetId: ctx.clientSheetId,
                requestBody: {
                  valueInputOption: "USER_ENTERED",
                  data: valChunk,
                },
              })
            );
            outboundWriteApiCallCount++;
          }
        }

        if (allConsumedFormulaOverrides.length > 0) {
          await clearConsumedFormulaOverrides_(supabase, ctx.clientId, allConsumedFormulaOverrides);
        }
        if (consumedAuthorizedRowReorders.length > 0) {
          await clearConsumedAuthorizedRowReorders_(supabase, ctx.clientId, consumedAuthorizedRowReorders);
        }

        if (safeOutboundNoteRequests.length > 0) {
          for (let i = 0; i < safeOutboundNoteRequests.length; i += 50) {
            const noteChunk = safeOutboundNoteRequests.slice(i, i + 50);
            await withRetry(() =>
              rawSheets.spreadsheets.batchUpdate({
                spreadsheetId: ctx.clientSheetId,
                requestBody: { requests: noteChunk },
              })
            );
            outboundWriteApiCallCount++;
          }
        }

        // Phase 2B: Sync slot repeatCell formatting (bold+underline for PLACE-INV/PLACE-EXP, dates, currency, TEXT)
        try {
          const slotFormatRequests = [];
          let hasOutgoingsDelPctReqs = false;
          for (const mr of mergeResults) {
            const hasOutgoingsHeal =
              mr.tabName === "Outgoings" && (mr.sheetTab?.colENonPercentNumericRows?.size || 0) > 0;
            if (!mr.merge.outboundCellChanges?.length && !hasOutgoingsHeal) continue;
            const realGid = mr.sheetTab?.sheetId ?? (await resolveRealGid_(mr.tabName));
            if (!Number.isInteger(realGid)) continue;
            if (mr.tabName === "Confirmed" || mr.tabName === "Pipeline") {
              slotFormatRequests.push(
                ...buildOutboundSlotFormattingRequests({
                  tabName: mr.tabName,
                  sheetId: realGid,
                  outboundCellChanges: mr.merge.outboundCellChanges,
                  supaValues: mr.supaRec?.values_grid || [],
                  maxRowCount: effectiveRowCountByTab[mr.tabName] || null,
                })
              );
            } else if (mr.tabName === "Outgoings") {
              slotFormatRequests.push(
                ...buildOutboundOutgoingsCategoryFormattingRequests({
                  sheetId: realGid,
                  outboundCellChanges: mr.merge.outboundCellChanges,
                  headerRowNums: mr.supaRec?.outgoingsHeaderRowNums || null,
                  maxRowCount: effectiveRowCountByTab[mr.tabName] || null,
                })
              );
              const delPctReqs = buildOutboundOutgoingsDeliveryPctFormattingRequests({
                sheetId: realGid,
                outboundCellChanges: mr.merge.outboundCellChanges,
                existingPercentRowNums: mr.sheetTab?.colEPercentRows || null,
                nonPercentRowNumsToHeal: mr.sheetTab?.colENonPercentNumericRows || null,
                maxRowCount: effectiveRowCountByTab[mr.tabName] || null,
              });
              if (delPctReqs.length > 0) {
                hasOutgoingsDelPctReqs = true;
                slotFormatRequests.push(...delPctReqs);
              }
            }
          }
          for (let i = 0; i < slotFormatRequests.length; i += 100) {
            const fmtChunk = slotFormatRequests.slice(i, i + 100);
            await withRetry(() =>
              rawSheets.spreadsheets.batchUpdate({
                spreadsheetId: ctx.clientSheetId,
                requestBody: { requests: fmtChunk },
              })
            );
            outboundWriteApiCallCount++;
          }
          if (hasOutgoingsDeliveryPctFormatHeal && hasOutgoingsDelPctReqs) {
            appliedOutgoingsDeliveryPctFormatHeal = true;
          }
        } catch (fmtErr) {
          console.warn(
            `[clientSheetBridge] Non-fatal slot formatting sync warning (${ctx.clientName}):`,
            fmtErr.message
          );
        }

        // Phase 3: Reconcile queued + automatic multi-row job row-groups / unhide requests against live rowGroups (non-fatal)
        const touchedJobMergeResults = mergeResults.filter(
          (mr) => (mr.tabName === "Confirmed" || mr.tabName === "Pipeline") && mr.merge.outboundCellChanges?.length > 0
        );
        if (cosmeticGroupOps.length > 0 || touchedJobMergeResults.length > 0) {
          const executedCosIds = new Set(cosmeticGroupOps.map((op) => op.opId).filter(Boolean));
          try {
            const rewrittenCosReqs = [];
            for (const op of cosmeticGroupOps) {
              const realGid = await resolveRealGid_(op.tabName);
              if (realGid !== null && realGid !== undefined) {
                rewrittenCosReqs.push(rewriteStructuralRequestSheetId_(op.req, realGid));
              }
            }
            if (rewrittenCosReqs.length > 0 || touchedJobMergeResults.length > 0) {
              const liveMeta = await withRetry(() =>
                rawSheets.spreadsheets.get({
                  spreadsheetId: ctx.clientSheetId,
                  fields: "sheets(properties.sheetId,properties.title,rowGroups)",
                })
              );
              const liveGroupsMap = new Map();
              for (const sh of liveMeta?.data?.sheets || []) {
                const sId = sh.properties?.sheetId;
                if (sId !== undefined && sId !== null) {
                  liveGroupsMap.set(sId, sh.rowGroups || []);
                }
              }

              const autoGroupReqs = [];
              if (touchedJobMergeResults.length > 0 && ctx.clientId) {
                const hasConf = touchedJobMergeResults.some((mr) => mr.tabName === "Confirmed");
                const hasPipe = touchedJobMergeResults.some((mr) => mr.tabName === "Pipeline");
                const jBundle = await preloadClientRelationalJobsBundle(ctx, {
                  includeConfirmed: hasConf,
                  includePipeline: hasPipe,
                }).catch(() => null);
                if (jBundle) {
                  for (const mr of touchedJobMergeResults) {
                    const realGid = mr.sheetTab?.sheetId ?? (await resolveRealGid_(mr.tabName));
                    if (!Number.isInteger(realGid)) continue;
                    const touchedRows0 = new Set(mr.merge.outboundCellChanges.map((ch) => ch.row0));
                    autoGroupReqs.push(
                      ...buildJobRowGroupSyncRequests({
                        tabName: mr.tabName,
                        sheetId: realGid,
                        jobs: mr.tabName === "Pipeline" ? jBundle.jobsByTab?.Pipeline || [] : jBundle.jobsByTab?.Confirmed || [],
                        bridgeLayoutByEntityKey: jBundle.bridgeLayoutByTab?.[mr.tabName] || null,
                        supaValues: mr.supaRec?.values_grid || [],
                        liveRowGroups: liveGroupsMap.get(realGid) || [],
                        touchedRows0,
                        maxRowCount: effectiveRowCountByTab[mr.tabName] || null,
                      })
                    );
                  }
                }
              }

              const reconciledCosBatch = reconcileCosmeticGroupRequestsAgainstLiveGroups(
                [...rewrittenCosReqs, ...autoGroupReqs],
                liveGroupsMap
              );
              if (reconciledCosBatch.length > 0) {
                await withRetry(() =>
                  rawSheets.spreadsheets.batchUpdate({
                    spreadsheetId: ctx.clientSheetId,
                    requestBody: { requests: reconciledCosBatch },
                  })
                );
                outboundWriteApiCallCount++;
              }
            }
          } catch (cosErr) {
            console.warn(
              `[clientSheetBridge] Non-fatal cosmetic row-group sync warning (${ctx.clientName}):`,
              cosErr.message
            );
          } finally {
            if (executedCosIds.size > 0) {
              await clearPendingStructuralOpsById_(key, executedCosIds, { clientName: ctx.clientName });
              baseline.pendingStructuralOps = (baseline.pendingStructuralOps || []).filter(
                (op) => op?.opId && !executedCosIds.has(op.opId)
              );
              baseline.executedStructOpIds = [
                ...new Set([...(baseline.executedStructOpIds || []), ...executedCosIds]),
              ];
            }
          }
        }

        const cashHealRes = await maybeHealStaleCashRecalcAfterOutboundPush_({
          rawSheets,
          spreadsheetId: ctx.clientSheetId,
          clientName: ctx.clientName,
          cashSheetId: sheetBundle?.sheetPropsByTitle?.Cash?.sheetId ?? null,
          outboundValueRanges: safeOutboundValueRanges,
          outboundNoteRequests: safeOutboundNoteRequests,
          allOutboundDiffs,
          touchedTabNames: tabsToProcess,
        });
        outboundWriteApiCallCount += Number(cashHealRes?.writeCallCount || 0);

        const postMeta = await fetchDriveVersionMeta_(rawDrive, ctx.clientSheetId).catch(() => null);
        const preWriteChangedByNonSa = Boolean(
          preWriteMeta?.version &&
            fetchedSheetDriveVersion &&
            String(preWriteMeta.version) !== fetchedSheetDriveVersion &&
            !(preWriteMeta.lastModifyingEmail && serviceAccountEmails.includes(preWriteMeta.lastModifyingEmail))
        );
        const baseVerNum = Number(preWriteMeta?.version || fetchedSheetDriveVersion);
        const postVerNum = Number(postMeta?.version);
        const postWriteJumpedBeyondOurCalls = Boolean(
          Number.isFinite(baseVerNum) &&
            baseVerNum > 0 &&
            Number.isFinite(postVerNum) &&
            postVerNum > baseVerNum + outboundWriteApiCallCount &&
            !(postMeta?.lastModifyingEmail && serviceAccountEmails.includes(postMeta.lastModifyingEmail))
        );
        const postModifiedByHuman = Boolean(
          postMeta?.version &&
            fetchedSheetDriveVersion &&
            String(postMeta.version) !== fetchedSheetDriveVersion &&
            postMeta.lastModifyingEmail &&
            !serviceAccountEmails.includes(postMeta.lastModifyingEmail)
        );
        concurrentHumanEditDetected =
          preWriteChangedByNonSa || postWriteJumpedBeyondOurCalls || postModifiedByHuman;
        if (concurrentHumanEditDetected) {
          finalDriveVersion = baseline.driveVersion || fetchedSheetDriveVersion;
          finalModifiedTime = driveMeta.modifiedTime;
        } else if (postMeta?.version) {
          finalDriveVersion = postMeta.version;
          finalModifiedTime = postMeta.modifiedTime;
        }
      } else if (wantsOutbound && effectiveMode === "live") {
        const staleOverrides = allConsumedFormulaOverrides.filter((o) => o.reason === "stale");
        if (staleOverrides.length > 0) {
          await clearConsumedFormulaOverrides_(supabase, ctx.clientId, staleOverrides);
        }
        for (const mr of mergeResults) {
          const tabPermit = activeReordersByTab?.[mr.tabName];
          if (tabPermit) {
            consumedAuthorizedRowReorders.push({
              tabName: mr.tabName,
              authorizedAt: tabPermit.authorizedAt,
            });
          }
        }
        if (consumedAuthorizedRowReorders.length > 0) {
          await clearConsumedAuthorizedRowReorders_(supabase, ctx.clientId, consumedAuthorizedRowReorders);
        }
      }

      let endSeq = startSeq;
      let rerunRequested = false;
      if (redisClient?.isOpen && effectiveMode === "live") {
        try {
          const [seqVal, rerunVal] = await Promise.all([
            redisClient.get(`pulse:sheet_bridge_seq:${key}`),
            redisClient.get(`pulse:sheet_bridge_rerun:${key}`),
          ]);
          endSeq = seqVal ?? startSeq;
          rerunRequested = rerunVal === "1";
          if (rerunRequested && wantsOutbound) {
            await redisClient.del(`pulse:sheet_bridge_rerun:${key}`);
          }
        } catch { }
      }
      const seqChangedMidFlight = Boolean(endSeq !== startSeq);
      const { cleanSyncedTabs, dirtiedMidFlightTabs } = resolvePostMergeDirtyTabSyncState({
        tabsToProcess,
        seqChangedMidFlight,
        mergedRevByTab,
        redisDirtyTabs,
        getCurrentRev: (t) => getTabWriteRevision_(ctx.clientName, "client", t),
      });

      if (redisClient?.isOpen && wantsOutbound && (effectiveMode === "live" || !hasOutboundWork) && cleanSyncedTabs.length > 0 && !rerunRequested) {
        redisClient.sRem(`pulse:sheet_bridge_dirty:${key}`, cleanSyncedTabs).catch(() => { });
      }

      const tabsMigratedNotesThisPass =
        !sheetBundle?.notesFetchFailed &&
        tabsToProcess.some(
          (t) =>
            BRIDGE_NOTE_TABS.has(t) &&
            Number(baseline.tabs?.[t]?.noteBoundsVersion || baseline.noteBoundsVersion || 1) <
            CURRENT_NOTE_BOUNDS_VERSION &&
            Number(nextBaselineTabs[t]?.noteBoundsVersion || 1) >= CURRENT_NOTE_BOUNDS_VERSION
        );

      // Persist updated baseline whenever inbound applied in live/manual mode, outbound committed in live mode, note bounds migrated, baseline tab was bootstrapped, or baseline was missing
      const shouldSaveBaseline =
        !baseline.driveVersion ||
        shouldApplyInboundNow ||
        (wantsOutbound && effectiveMode === "live" && hasOutboundWork) ||
        (effectiveMode === "live" && (driveVersionChanged || tabsMigratedNotesThisPass || bootstrappedBaselineTab));

      if (shouldSaveBaseline) {
        const minBidirectionalNoteVer = Math.min(
          ...BRIDGE_BIDIRECTIONAL_TABS.filter((t) => BRIDGE_NOTE_TABS.has(t)).map((t) =>
            Number(nextBaselineTabs?.[t]?.noteBoundsVersion || baseline.noteBoundsVersion || 1)
          )
        );
        const nextNoteBoundsVer = Number.isFinite(minBidirectionalNoteVer)
          ? minBidirectionalNoteVer
          : CURRENT_NOTE_BOUNDS_VERSION;
        // In dry_run when inbound wasn't forced, avoid overwriting baseline with un-applied outbound changes
        await runDbLocked_(() =>
          effectiveMode === "dry_run" && !allowDryRunApplyInbound
            ? saveBaselineRecord_(supabase, ctx, {
                driveVersion: baseline.driveVersion || finalDriveVersion,
                tabs: baseline.tabs,
                noteBoundsVersion: baseline.noteBoundsVersion || 1,
              })
            : saveBaselineRecord_(supabase, ctx, {
                driveVersion: finalDriveVersion,
                tabs: nextBaselineTabs,
                noteBoundsVersion: nextNoteBoundsVer,
              })
        );
      }

      const sampleDiffs = [
        ...allInboundDiffs.slice(0, 10).map((d) => ({
          direction: "in",
          tab: d.tabName,
          cell: d.cellA1,
          from: truncateBridgeLogValue_(d.from, 160),
          to: truncateBridgeLogValue_(d.to, 160),
        })),
        ...allOutboundDiffs.slice(0, 15).map((d) => ({
          direction: "out",
          tab: d.tabName,
          cell: d.cellA1,
          from: truncateBridgeLogValue_(d.from, 160),
          to: truncateBridgeLogValue_(d.to, 160),
        })),
      ].slice(0, 20);

      const inReadable = buildHumanReadableBridgeRows(allInboundDiffs, tabGridsMap, "Sheet → Supabase", 10);
      const outReadable = buildHumanReadableBridgeRows(allOutboundDiffs, tabGridsMap, "Supabase → Sheet", 10);
      const outboundTabsChanged = [...new Set(allOutboundDiffs.map((d) => d.tabName).filter(Boolean))];
      const readableRows = [...inReadable.items, ...outReadable.items].slice(0, 12);

      const summaryParts = [];
      if (allInboundDiffs.length > 0) {
        summaryParts.push(
          `${shouldApplyInboundNow ? "Pulled" : "Would pull"} ${allInboundDiffs.length} field(s) across ${inReadable.totalRowsChanged} row(s) (${inboundAppliedTabs.join(", ")})`
        );
      }
      if (allOutboundDiffs.length > 0 || effectiveStructuralCount > 0) {
        summaryParts.push(
          `${effectiveMode === "live" && wantsOutbound ? "Pushed" : "Would push"} ${allOutboundDiffs.length} field(s) across ${outReadable.totalRowsChanged} row(s)${outboundTabsChanged.length > 0 ? ` (${outboundTabsChanged.join(", ")})` : ""
          }${effectiveStructuralCount > 0 ? ` + ${effectiveStructuralCount} row layout change(s)` : ""}`
        );
      }
      if (allConflicts.length > 0) {
        summaryParts.push(`${allConflicts.length} same-cell conflict(s) (Sheet kept)`);
      }
      if (allQuarantinedErrors.length > 0) {
        summaryParts.push(
          `Quarantined ${allQuarantinedErrors.length} formula error cell(s) (${allQuarantinedErrors
            .slice(0, 3)
            .map((q) => `${q.tabName}!${q.cellA1}`)
            .join(", ")}${allQuarantinedErrors.length > 3 ? ", …" : ""})`
        );
      }
      if (allHealedFormulas.length > 0) {
        summaryParts.push(
          `${effectiveMode === "live" && wantsOutbound ? "Restored" : "Would restore"} ${allHealedFormulas.length} canonical formula cell(s)`
        );
      }
      if (allRevertedOutboundOnlyEdits.length > 0) {
        summaryParts.push(
          `${effectiveMode === "live" && wantsOutbound ? "Reverted" : "Would revert"} ${allRevertedOutboundOnlyEdits.length} direct sheet edit(s) on read-only tab(s) (${[...new Set(allRevertedOutboundOnlyEdits.map((e) => e.tabName))].join(", ")})`
        );
      }
      if (concurrentHumanEditDetected) {
        summaryParts.push("Detected concurrent Google Sheet edit during push — queued immediate inbound recheck");
      }
      if (appliedOutgoingsDeliveryPctFormatHeal) {
        summaryParts.push("Restored percentage formatting on Outgoings delivery % column");
      } else if (effectiveMode === "dry_run" && hasOutgoingsDeliveryPctFormatHeal) {
        summaryParts.push("Would restore percentage formatting on Outgoings delivery % column");
      }
      if (summaryParts.length === 0) {
        summaryParts.push(`In sync — no differences found (Drive v${finalDriveVersion || "?"})`);
      }

      const nowIso = new Date().toISOString();
      const summaryText = summaryParts.join("; ");
      const shouldLog =
        force ||
        allInboundDiffs.length > 0 ||
        allOutboundDiffs.length > 0 ||
        allConflicts.length > 0 ||
        allQuarantinedErrors.length > 0 ||
        allHealedFormulas.length > 0 ||
        allRevertedOutboundOnlyEdits.length > 0 ||
        concurrentHumanEditDetected ||
        effectiveStructuralCount > 0 ||
        appliedOutgoingsDeliveryPctFormatHeal;

      const logEntry = shouldLog
        ? {
          timestamp: nowIso,
          mode: effectiveMode,
          direction,
          driveVersion: finalDriveVersion,
          inboundCount: allInboundDiffs.length,
          outboundCount: allOutboundDiffs.length,
          rangeCount: outboundValueRanges.length,
          structuralCount: effectiveStructuralCount,
          conflictCount: allConflicts.length,
          quarantinedErrorCount: allQuarantinedErrors.length,
          healedFormulaCount: allHealedFormulas.length,
          revertedOutboundOnlyCount: allRevertedOutboundOnlyEdits.length,
          revertedOutboundOnlySample: allRevertedOutboundOnlyEdits.slice(0, 10),
          formulaProtectedCount: totalFormulaProtected,
          summary: summaryText,
          readableRows,
          sampleDiffs,
        }
        : null;

      const statePatch = {
        lastSyncedDriveVersion: shouldSaveBaseline ? finalDriveVersion : (baseline.driveVersion || finalDriveVersion),
        lastSyncedModifiedTime: finalModifiedTime || driveMeta.modifiedTime,
        lastSuccessAt: nowIso,
        lastError: "",
        lastSummary: summaryText,
        ...(shouldApplyInboundNow ? { lastInboundAt: nowIso } : {}),
        ...(wantsOutbound && effectiveMode === "live" ? { lastOutboundCheckedAt: nowIso } : {}),
        ...(wantsOutbound && effectiveMode === "live" && hasOutboundWork
          ? {
              lastOutboundAt: nowIso,
              ...(concurrentHumanEditDetected ? {} : { lastPulseWrittenVersion: finalDriveVersion }),
            }
          : {}),
        ...(effectiveMode === "dry_run" ? { lastDryRunAt: nowIso } : {}),
      };
      await runDbLocked_(() => updateClientBridgeState_(supabase, ctx.clientName, statePatch, logEntry));

      let followUpSync = null;
      if (concurrentHumanEditDetected && wantsOutbound && effectiveMode === "live") {
        const nextTabs = [...new Set([...BRIDGE_BIDIRECTIONAL_TABS, ...dirtiedMidFlightTabs])];
        markBridgeDirtyTabsInRedis_(key, nextTabs);
        followUpSync = { dirtyTabs: nextTabs, forceInboundRecheck: true };
      } else if (wantsOutbound && effectiveMode === "live" && (dirtiedMidFlightTabs.length > 0 || rerunRequested)) {
        const nextTabs = dirtiedMidFlightTabs.length > 0 ? dirtiedMidFlightTabs : tabsToProcess;
        markBridgeDirtyTabsInRedis_(key, nextTabs);
        followUpSync = { dirtyTabs: nextTabs };
      } else if (
        direction === "inbound_check" &&
        effectiveMode === "live" &&
        (allOutboundDiffs.length > 0 ||
          effectiveStructuralCount > 0 ||
          (shouldApplyInboundNow && inboundOutgoingsNoteChanges.length > 0))
      ) {
        const extraMirrorTabs =
          shouldApplyInboundNow && inboundOutgoingsNoteChanges.length > 0 ? ["Outgoings", "OutgNotes"] : [];
        const specificStranded = [...new Set([...outboundTabsChanged, ...structDirtyTabs, ...extraMirrorTabs])];
        const strandedTabs = specificStranded.length > 0 ? specificStranded : BRIDGE_ALL_SYNCED_TABS;
        markBridgeDirtyTabsInRedis_(key, strandedTabs);
        followUpSync = { dirtyTabs: strandedTabs };
      }

      return {
        success: true,
        mode: effectiveMode,
        direction,
        driveVersion: finalDriveVersion,
        inboundChanged: allInboundDiffs.length > 0,
        inboundCount: allInboundDiffs.length,
        outboundChanged: allOutboundDiffs.length > 0 || effectiveStructuralCount > 0,
        outboundCount: allOutboundDiffs.length,
        outboundRangesCount: outboundValueRanges.length,
        structuralCount: effectiveStructuralCount,
        conflictCount: allConflicts.length,
        quarantinedErrorCount: allQuarantinedErrors.length,
        healedFormulaCount: allHealedFormulas.length,
        revertedOutboundOnlyCount: allRevertedOutboundOnlyEdits.length,
        revertedOutboundOnlySample: allRevertedOutboundOnlyEdits.slice(0, 10),
        concurrentHumanEditDetected,
        formulaCellsProtectedCount: totalFormulaProtected,
        summary: summaryText,
        readableRows,
        sampleDiffs,
        ...(followUpSync ? { _followUpSync: followUpSync } : {}),
      };
    } catch (err) {
      await updateClientBridgeState_(
        supabase,
        ctx.clientName,
        { lastError: err.message },
        {
          timestamp: new Date().toISOString(),
          mode: effectiveMode,
          direction,
          summary: `Bridge error: ${err.message}`,
          error: true,
        }
      ).catch(() => { });
      throw err;
    } finally {
      if (ioLockToken && ioLockToken !== "no-redis" && ioLockToken !== "inherited-context") {
        await releaseRedisBridgeIoLock_(key, ioLockToken);
      }
    }
  })();

  /** @type {any} */ (runPromise)._startedAt = Date.now();
  _inFlightBridgeByClient.set(key, runPromise);
  /** @type {any} */
  let res;
  try {
    res = await runPromise;
  } finally {
    if (_inFlightBridgeByClient.get(key) === runPromise) {
      _inFlightBridgeByClient.delete(key);
    }
  }
  if (res?._followUpSync && _rerunDepth < 2) {
    const nextTabs = res._followUpSync.dirtyTabs;
    const forceInboundRecheck = Boolean(res._followUpSync.forceInboundRecheck);
    delete res._followUpSync;
    await checkAndSyncClientSheetBridge(ctx.clientName, {
      direction: "both",
      dirtyTabsHint: nextTabs,
      ...(forceInboundRecheck ? { force: true } : {}),
      _rerunDepth: _rerunDepth + 1,
    }).catch((err) => {
      console.warn(`[clientSheetBridge] Follow-up sync warning (${ctx.clientName}):`, err?.message);
    });
  }
  return res;
}

/**
 * Admin toggle for a tenant's `sheet_bridge_mode` (`"off"` | `"dry_run"` | `"live"`).
 * Automatically initializes `SheetBridgeBaseline` when enabling if one does not exist yet.
 */
export async function setClientSheetBridgeMode(sheets, clientName, targetMode) {
  const cleanMode = String(targetMode || "off").trim().toLowerCase();
  if (!["off", "dry_run", "live"].includes(cleanMode)) {
    throw new Error(`Invalid sheet_bridge_mode "${targetMode}". Expected "off", "dry_run", or "live".`);
  }
  const supabase = getSupabaseAdmin();
  if (!supabase) throw new Error("Supabase is not configured.");

  const { data: clientRow, error } = await supabase
    .from("clients")
    .select("id, client_name, client_sheet_id, metadata")
    .eq("client_name", clientName)
    .maybeSingle();
  if (error || !clientRow) throw new Error(`Client "${clientName}" not found.`);

  const phase9Mode = "pure_relational";

  if (cleanMode !== "off") {
    if (!clientRow.client_sheet_id || isVirtualSupabaseSheetId(clientRow.client_sheet_id)) {
      throw new Error(`"${clientName}" has no Google Client Sheet linked for bidirectional syncing.`);
    }
    const { count: tkiCount } = await supabase
      .from("tenant_key_info")
      .select("client_id", { count: "exact", head: true })
      .eq("client_id", clientRow.id);
    const effectiveClientTabCount = tkiCount || 0;
    if (!effectiveClientTabCount) {
      throw new Error(`Run "Push sheet data to Supabase" (Step 4) for "${clientName}" before enabling the Google Sheet bridge.`);
    }

    const ctx =
      (await resolveSupabaseSheetContext({ clientName: clientRow.client_name }).catch(() => null)) || {
        clientId: clientRow.id,
        clientName: clientRow.client_name,
        clientSheetId: clientRow.client_sheet_id,
        clientMode: "supabase",
        gridStorageRetired: true,
        clientComputeMode: "native",
        phase9CalcMode: phase9Mode,
        bridgeCodecMode: "direct_sql",
      };
    const prevBridgeMode = String(clientRow.metadata?.sheet_bridge_mode || "off").trim().toLowerCase();
    const existingBase = await loadBaselineRecord_(supabase, ctx);
    if (prevBridgeMode === "off" || !existingBase.driveVersion || Object.keys(existingBase.tabs || {}).length === 0) {
      const { rawDrive } = getPrimaryRawGoogleClients();
      let driveVersion = "";
      let modifiedTime = "";
      if (rawDrive) {
        const meta = await fetchDriveVersionMeta_(rawDrive, clientRow.client_sheet_id).catch(() => null);
        if (meta) {
          driveVersion = meta.version;
          modifiedTime = meta.modifiedTime;
        }
      }
      const tabs = createSafeMap_();
      const directBatch = await projectRelationalTabsForBridge(ctx, BRIDGE_ALL_SYNCED_TABS, {
        includeNotes: true,
      }).catch(() => ({}));
      for (const tName of BRIDGE_ALL_SYNCED_TABS) {
        const rec = directBatch?.[tName];
        if (rec) {
          tabs[tName] = { values: rec.values_grid || [], notes: rec.notes_grid || {}, noteBoundsVersion: 1 };
        }
      }
      // Leave driveVersion empty and noteBoundsVersion=1 so the first bridge run pulls any pre-existing sheet edits instead of masking them
      await saveBaselineRecord_(supabase, ctx, { driveVersion: "", tabs, noteBoundsVersion: 1 });
      await updateClientBridgeState_(
        supabase,
        clientRow.client_name,
        {
          lastSyncedDriveVersion: "",
          lastSyncedModifiedTime: modifiedTime,
          lastSummary: `Bridge enabled (${cleanMode}); baseline captured (current Drive v${driveVersion || "?"})`,
          lastError: "",
        },
        {
          timestamp: new Date().toISOString(),
          mode: cleanMode,
          direction: "mode_change",
          driveVersion,
          summary: `Switched bridge mode to "${cleanMode}" (Drive v${driveVersion || "?"})`,
        },
        cleanMode
      );
      return { clientName: clientRow.client_name, sheetBridgeMode: cleanMode, driveVersion };
    }
  }

  await updateClientBridgeState_(
    supabase,
    clientRow.client_name,
    {
      lastSummary: cleanMode === "off" ? "Sheet bridge turned off" : `Switched bridge mode to "${cleanMode}"`,
      lastError: "",
    },
    {
      timestamp: new Date().toISOString(),
      mode: cleanMode,
      direction: "mode_change",
      summary: `Switched bridge mode to "${cleanMode}"`,
    },
    cleanMode
  );
  return { clientName: clientRow.client_name, sheetBridgeMode: cleanMode };
}

/**
 * Admin toggle for a tenant's `bridge_codec_mode` (`'legacy_virtual' | 'shadow' | 'direct_sql'`).
 * Degrades cleanly to `clients.metadata.bridge_codec_mode` when Migration 0032 has not yet been applied.
 */
export async function setClientBridgeCodecMode(clientName, targetCodecMode) {
  const cleanMode = String(targetCodecMode || "legacy_virtual").trim().toLowerCase();
  if (!VALID_BRIDGE_CODEC_MODES.has(cleanMode)) {
    throw new Error(
      `Invalid bridge_codec_mode "${targetCodecMode}". Expected "legacy_virtual", "shadow", or "direct_sql".`
    );
  }
  const supabase = getSupabaseAdmin();
  if (!supabase) throw new Error("Supabase is not configured.");

  const { data: clientRow, error } = await supabase
    .from("clients")
    .select("id, client_name, metadata")
    .eq("client_name", clientName)
    .maybeSingle();
  if (error || !clientRow) throw new Error(`Client "${clientName}" not found.`);

  const nextMeta = {
    ...(clientRow.metadata && typeof clientRow.metadata === "object" ? clientRow.metadata : {}),
    bridge_codec_mode: cleanMode,
  };

  const { error: upErr } = await supabase
    .from("clients")
    .update({ metadata: nextMeta })
    .eq("id", clientRow.id);
  if (upErr) throw new Error(`Failed updating bridge_codec_mode for "${clientRow.client_name}": ${upErr.message}`);

  invalidateSheetContextCache();
  invalidateMasterEngineCache(clientRow.client_name, "client");

  return { clientName: clientRow.client_name, bridgeCodecMode: cleanMode };
}

/**
 * Runs a sequential sweep across all live `supabase` clients with
 * `sheet_bridge_mode` set to `'dry_run'` or `'live'`.
 */
export async function runScheduledSheetBridgeSweep({
  maxDurationMs = 150_000,
  concurrency = 3,
} = {}) {
  if (!isSupabaseConfigured()) return { checked: 0, totalEligible: 0, partial: false, synced: 0 };
  const supabase = getSupabaseAdmin();
  if (!supabase) return { checked: 0, totalEligible: 0, partial: false, synced: 0 };

  const execControls = await getGlobalExecutionControls({ bypassCache: true });
  if (!execControls.automationsEnabled) {
    console.log("runScheduledSheetBridgeSweep: Skipping because global Automations toggle is off.");
    return { checked: 0, totalEligible: 0, partial: false, synced: 0, skippedByGlobalControl: true };
  }

  const { data: clients, error } = await supabase
    .from("clients")
    .select("client_name, status, client_sheet_id, metadata");
  if (error || !Array.isArray(clients) || clients.length === 0) {
    return { checked: 0, totalEligible: 0, partial: false, synced: 0 };
  }

  const activeBridgeClients = clients
    .filter((c) => {
      if (!isActiveClientRow(c)) return false;
      const mode = String(c.metadata?.sheet_bridge_mode || "off").toLowerCase();
      return (
        (mode === "dry_run" || mode === "live") &&
        c.client_sheet_id &&
        !isVirtualSupabaseSheetId(c.client_sheet_id)
      );
    })
    .sort((a, b) => String(a.client_name || "").localeCompare(String(b.client_name || "")));

  if (activeBridgeClients.length === 0) {
    return { checked: 0, totalEligible: 0, partial: false, synced: 0, syncedClientNames: [] };
  }

  const cursorKey = "pulse:bridge:sweep_cursor";
  let rawCursor = 0;
  if (redisClient?.isOpen) {
    try {
      const stored = await redisClient.get(cursorKey);
      const parsed = Number.parseInt(String(stored ?? "0"), 10);
      if (Number.isFinite(parsed) && parsed >= 0) rawCursor = parsed;
    } catch { }
  }
  const startIdx = rawCursor % activeBridgeClients.length;
  const rotatedClients = [
    ...activeBridgeClients.slice(startIdx),
    ...activeBridgeClients.slice(0, startIdx),
  ];

  const sweepDeadlineMs = Date.now() + Math.max(1_000, Number(maxDurationMs) || 150_000);
  const safeConcurrency = Math.max(1, Math.min(8, Number(concurrency) || 3));
  const errors = [];
  const syncedSet = new Set();
  let processedCount = 0;

  for (let i = 0; i < rotatedClients.length; i += safeConcurrency) {
    if (Date.now() >= sweepDeadlineMs) break;
    const batch = rotatedClients.slice(i, i + safeConcurrency);
    const outcomes = await Promise.all(
      batch.map(async (c) => {
        if (Date.now() >= sweepDeadlineMs) return { processed: false, syncedName: null };
        try {
          await yieldIfInteractiveTrafficActive_();
          const res = await checkAndSyncClientSheetBridge(c.client_name, { direction: "both" });
          return {
            processed: true,
            syncedName: res?.inboundChanged || res?.outboundChanged ? c.client_name : null,
          };
        } catch (err) {
          errors.push({ clientName: c.client_name, error: err.message });
          await updateClientBridgeState_(supabase, c.client_name, {
            lastError: String(err?.message || err).slice(0, 300),
          }).catch(() => {});
          return { processed: true, syncedName: null };
        }
      })
    );
    for (const o of outcomes) {
      if (o?.processed) {
        processedCount += 1;
        if (o.syncedName) syncedSet.add(o.syncedName);
      }
    }
  }

  const partial = processedCount < activeBridgeClients.length;
  if (redisClient?.isOpen) {
    const nextCursor = partial ? (startIdx + processedCount) % activeBridgeClients.length : 0;
    await redisClient.set(cursorKey, String(nextCursor), { EX: 86400 }).catch(() => {});
  }

  const syncedClientNames = [...syncedSet];
  const synced = syncedClientNames.length;

  let quietRepackResult = null;
  if (!partial && Date.now() + 20_000 < sweepDeadlineMs) {
    try {
      quietRepackResult = await repackIdleBridgedClientSheetsIfDue();
    } catch (err) {
      errors.push({ clientName: "bridge_repack", error: err.message });
    }
  }

  return {
    checked: processedCount,
    totalEligible: activeBridgeClients.length,
    partial,
    synced,
    syncedClientNames,
    quietRepacked: quietRepackResult?.repacked || 0,
    errors,
  };
}

/**
 * Checks `pulse_sheet_bridge_layout_map` for bridged clients with
 * `needs_repack = true` whose Google Sheet has been quiet for at least
 * `quietWindowMs` (default 10 minutes), re-syncs their packed Google Sheet
 * layout safely, and clears `needs_repack`.
 */
export async function repackIdleBridgedClientSheetsIfDue({
  quietWindowMs = 10 * 60 * 1000,
  dryRun = false,
} = {}) {
  if (!isSupabaseConfigured()) return { checked: 0, repacked: 0, results: [] };
  const supabase = getSupabaseAdmin();
  if (!supabase) return { checked: 0, repacked: 0, results: [] };

  const dirtyRows = [];
  const PAGE_SIZE = 1000;
  for (let from = 0; ; from += PAGE_SIZE) {
    const { data, error } = await supabase
      .from("pulse_sheet_bridge_layout_map")
      .select("client_id, client_name, last_human_edit_at")
      .eq("needs_repack", true)
      .order("id", { ascending: true })
      .range(from, from + PAGE_SIZE - 1);
    if (error) {
      if (isMissingRelationErr_(error) || /column .* does not exist/i.test(String(error.message || ""))) {
        return { checked: 0, repacked: 0, results: [], skippedPreMigration: true };
      }
      throw new Error(`Quiet-window repack query failed: ${error.message}`);
    }
    if (Array.isArray(data) && data.length > 0) dirtyRows.push(...data);
    if (!Array.isArray(data) || data.length < PAGE_SIZE) break;
  }
  if (dirtyRows.length === 0) {
    return { checked: 0, repacked: 0, results: [] };
  }

  const latestEditByClient = new Map();
  for (const r of dirtyRows) {
    if (!r.client_name) continue;
    const prev = latestEditByClient.get(r.client_name);
    const ts = r.last_human_edit_at ? Date.parse(r.last_human_edit_at) : 0;
    if (!prev || ts > prev.ts) {
      latestEditByClient.set(r.client_name, { clientId: r.client_id, ts: Number.isFinite(ts) ? ts : 0 });
    }
  }

  const now = Date.now();
  const dueClients = [...latestEditByClient.entries()]
    .filter(([, info]) => !info.ts || now - info.ts >= quietWindowMs)
    .map(([name, info]) => ({ clientName: name, clientId: info.clientId }));

  const results = [];
  for (const target of dueClients) {
    if (dryRun) {
      results.push({ clientName: target.clientName, due: true, repacked: false });
      continue;
    }
    try {
      const targetCtx = await resolveSupabaseSheetContext({ clientName: target.clientName });
      if (!targetCtx?.clientId) {
        results.push({ clientName: target.clientName, repacked: false, error: "Client context unavailable for repack; preserving needs_repack." });
        continue;
      }
      const isLiveBridged =
        String(targetCtx.sheetBridgeMode || "").trim().toLowerCase() === "live" &&
        Boolean(targetCtx.clientSheetId) &&
        !isVirtualSupabaseSheetId(targetCtx.clientSheetId);
      if (!isLiveBridged) {
        const { error: clearStaleErr } = await supabase
          .from("pulse_sheet_bridge_layout_map")
          .update({ needs_repack: false })
          .eq("client_id", targetCtx.clientId)
          .eq("needs_repack", true);
        if (clearStaleErr) {
          throw new Error(`Failed clearing stale needs_repack for ${targetCtx.clientName}: ${clearStaleErr.message}`);
        }
        results.push({ clientName: target.clientName, repacked: false, clearedStaleRepack: true });
        continue;
      }

      const bridgeKey = normalizeKey_(targetCtx.clientName);
      const lockOk = await acquireRedisBridgeLock_(bridgeKey, 180, { failClosed: true });
      if (!lockOk) {
        results.push({ clientName: target.clientName, repacked: false, skippedLocked: true });
        continue;
      }
      let repackFailedResult = null;
      try {
        await runWithBridgeLockHeldContext(targetCtx.clientName, async () => {
          const { repackClientBridgeLayoutMap } = await import("./phase8BridgeLayoutService.js");
          const repackRes = await repackClientBridgeLayoutMap(
            { ...targetCtx, _suppressBridgeOutbound: true },
            {
              tabNames: ["Confirmed", "Pipeline"],
              recompute: true,
            }
          );
          if (repackRes && repackRes.success === false) {
            repackFailedResult = { clientName: target.clientName, repacked: false, error: "Repack returned success=false; preserving needs_repack." };
            return;
          }
          await pushSupabaseClientToSheet(target.clientName);
          const { error: clearRepackErr } = await supabase
            .from("pulse_sheet_bridge_layout_map")
            .update({ needs_repack: false })
            .eq("client_id", target.clientId)
            .eq("needs_repack", true);
          if (clearRepackErr) {
            throw new Error(`Failed clearing needs_repack after repack for ${targetCtx.clientName}: ${clearRepackErr.message}`);
          }
        });
      } finally {
        await releaseRedisBridgeLock_(bridgeKey, lockOk);
      }
      if (repackFailedResult) {
        results.push(repackFailedResult);
        continue;
      }
      results.push({ clientName: target.clientName, repacked: true });
    } catch (err) {
      results.push({ clientName: target.clientName, repacked: false, error: err.message });
    }
  }

  return {
    checked: latestEditByClient.size,
    repacked: results.filter((r) => r.repacked).length,
    results,
  };
}

/**
 * Overwrites editable cells & notes on the live Google Client Sheet to match
 * Supabase virtual client grids while preserving 100% of Google Sheet formulas,
 * and re-anchors `SheetBridgeBaseline` at the resulting Drive version.
 */
export async function pushSupabaseClientToSheet(clientName, options = {}) {
  if (!isSupabaseConfigured()) throw new Error("Supabase is not configured.");
  const targetClientName =
    typeof clientName === "string"
      ? clientName.trim()
      : String(clientName?.clientName || "").trim();
  const ctx = await resolveSupabaseSheetContext({
    clientName: targetClientName,
    ...(clientName && typeof clientName === "object" && clientName.clientId ? { clientId: clientName.clientId } : {}),
  });
  if (!ctx) throw new Error(`Client "${targetClientName || String(clientName || "")}" not found.`);
  if (!ctx.clientSheetId || isVirtualSupabaseSheetId(ctx.clientSheetId)) {
    throw new Error(`Client "${ctx.clientName}" has no Google Client Sheet linked.`);
  }

  const requestedTabs = Array.isArray(options?.tabNames)
    ? [...new Set(options.tabNames.filter((t) => BRIDGE_ALL_SYNCED_TABS.includes(t)))]
    : [];
  const isScopedPush = requestedTabs.length > 0 && requestedTabs.length < BRIDGE_ALL_SYNCED_TABS.length;
  const tabsToSync = isScopedPush ? requestedTabs : BRIDGE_ALL_SYNCED_TABS;
  const tabsToFetchFromSheet = isScopedPush
    ? [...tabsToSync, ...(tabsToSync.includes("Outgoings") ? ["OutgNotes"] : [])]
    : [...BRIDGE_ALL_SYNCED_TABS, "OutgNotes"];

  await flushPendingClientRecomputes(null, ctx.clientName).catch(() => { });

  const key = normalizeKey_(ctx.clientName);
  const supabase = getSupabaseAdmin();
  const inheritedOuterLock = isBridgeLockHeldInContext(ctx.clientName);
  const waitMs = Math.max(0, Number(options?.waitForLockMs) || 0);
  const lockDeadline = Date.now() + waitMs;
  let lockOk = inheritedOuterLock
    ? "inherited-context"
    : await acquireRedisBridgeLock_(key, 60, { failClosed: true });
  while (!lockOk && Date.now() < lockDeadline) {
    if (!redisClient?.isOpen) break;
    await new Promise((r) => setTimeout(r, 250));
    lockOk = await acquireRedisBridgeLock_(key, 60, { failClosed: true });
  }
  if (!lockOk) {
    throw new Error(`Another sheet bridge operation is currently running for "${ctx.clientName}". Please retry in a moment.`);
  }

  try {
    return await runWithBridgeLockHeldContext(ctx.clientName, async () => {
    const { rawDrive, rawSheets } = getPrimaryRawGoogleClients();
    if (!rawDrive || !rawSheets) {
      throw new Error("Primary Google Service Account Drive/Sheets clients unavailable.");
    }

    const existingPushBase = await loadBaselineRecord_(supabase, ctx).catch(() => null);
    let pushCommissionsEnabled = false;
    if (ctx?.clientId) {
      const { data: pushTkiRow } = await supabase
        .from("tenant_key_info")
        .select("key_info_extra")
        .eq("client_id", ctx.clientId)
        .maybeSingle();
      pushCommissionsEnabled = Boolean(pushTkiRow?.key_info_extra?.commissions?.enabled);
    }
    const deliveredTargetCoordForPush = resolveDeliveredTargetCoord_(ctx);
    const directBatch = await projectRelationalTabsForBridge(ctx, tabsToSync, {
      includeNotes: true,
      fallbackDeliveredD81: deliveredTargetCoordForPush
        ? existingPushBase?.tabs?.Delivered?.values?.[deliveredTargetCoordForPush.row0]?.[deliveredTargetCoordForPush.col0]
        : undefined,
      keyInfoBaselineGrid: existingPushBase?.tabs?.KeyInfo?.values || null,
    });

    const [confirmedRec, pipelineRec] = [
      directBatch?.Confirmed || null,
      directBatch?.Pipeline || null,
    ];
    if (tabsToSync.includes("Confirmed")) {
      if (!confirmedRec || !Array.isArray(confirmedRec.values_grid) || confirmedRec.values_grid.length === 0) {
        throw new Error(`"${ctx.clientName}" has no Client Sheet data in Supabase yet. Run "Push sheet data to Supabase" first.`);
      }
    } else if (isScopedPush) {
      const hasAnyTabData = tabsToSync.some(
        (t) => Array.isArray(directBatch?.[t]?.values_grid) && directBatch[t].values_grid.length > 0
      );
      if (!hasAnyTabData) {
        throw new Error(`"${ctx.clientName}" has no Client Sheet data in Supabase yet. Run "Push sheet data to Supabase" first.`);
      }
    }

    const sheetBundle = await fetchRealSheetTabsAndNotes_(
      rawSheets,
      ctx.clientSheetId,
      tabsToFetchFromSheet,
      {
        minRowHorizonByTab: {
          ...(tabsToSync.includes("Confirmed")
            ? { Confirmed: findLastActiveJobRowCount_(confirmedRec?.values_grid || []) }
            : {}),
          ...(tabsToSync.includes("Pipeline")
            ? { Pipeline: findLastActiveJobRowCount_(pipelineRec?.values_grid || []) }
            : {}),
        },
      }
    );

    const allOutboundDiffs = [];
    const tabGridsMap = createSafeMap_();
    const outboundValueRanges = [];
    const outboundNoteRequests = [];
    const maxTargetRowByTab = createSafeMap_();
    const maxTargetColByTab = createSafeMap_();
    const nextBaselineTabs = createSafeMap_();
    if (isScopedPush && existingPushBase?.tabs && typeof existingPushBase.tabs === "object") {
      for (const [k, v] of Object.entries(existingPushBase.tabs)) {
        if (PROTOTYPE_KEYS.has(k) || k.startsWith("__")) continue;
        nextBaselineTabs[k] = v;
      }
    }
    const pushJobMergeResults = [];
    let totalFormulaProtected = 0;
    let tabsSyncedCount = 0;
    const [extLinksByTab, formulaOverridesByTab] = await Promise.all([
      loadExternallyLinkedCellsByTab_(supabase, ctx.clientId),
      loadFormulaOverridesByTab_(supabase, ctx.clientId),
    ]);
    const allConsumedFormulaOverrides = [];

    for (const tabName of tabsToSync) {
      const sheetTab = sheetBundle?.resultByTab?.[tabName];
      if (!sheetTab) continue;

      const supaRec =
        tabName === "Confirmed"
          ? confirmedRec
          : tabName === "Pipeline"
            ? pipelineRec
            : directBatch?.[tabName] || null;
      if (!supaRec || !Array.isArray(supaRec.values_grid) || supaRec.values_grid.length === 0) {
        continue;
      }

      tabsSyncedCount++;
      tabGridsMap[tabName] = {
        supaValues: supaRec.values_grid || [],
        sheetValues: sheetTab.values || [],
      };

      // Baseline = live Sheet so computeThreeWayTabMerge emits every allowed Supabase -> Sheet diff (including clears)
      const merge = computeThreeWayTabMerge({
        tabName,
        baselineValues: sheetTab.values,
        baselineNotes: sheetTab.notes,
        sheetValues: sheetTab.values,
        sheetFormulas: sheetTab.formulas,
        sheetNotes: sheetTab.notes,
        supaValues: supaRec.values_grid || [],
        supaFormulas: supaRec.formulas_grid || supaRec.values_grid || [],
        supaNotes: supaRec.notes_grid || {},
        applyOutboundToBaseline: true,
        supportsNotesOverride: sheetBundle?.notesFetchFailed ? false : null,
        fetchedNoteBounds: sheetBundle?.fetchedNoteBoundsByTab || null,
        maxRowBound: sheetTab.scannedRowLimit || null,
        externallyLinkedCells: extLinksByTab[tabName]?.size ? extLinksByTab[tabName] : null,
        formulaOverrideCells: formulaOverridesByTab[tabName]?.size ? formulaOverridesByTab[tabName] : null,
        directRelationalProjection: true,
        deliveredTargetCoord: deliveredTargetCoordForPush,
      });
      if (tabName === "Confirmed" || tabName === "Pipeline" || tabName === "Outgoings") {
        pushJobMergeResults.push({ tabName, merge, supaRec, sheetTab });
      }
      if (Array.isArray(merge.consumedFormulaOverrides) && merge.consumedFormulaOverrides.length > 0) {
        allConsumedFormulaOverrides.push(...merge.consumedFormulaOverrides);
      }

      totalFormulaProtected += merge.formulaCellsProtectedCount;
      if (merge.outboundCellChanges.length > 0) {
        allOutboundDiffs.push(...merge.outboundCellChanges);
        for (const ch of merge.outboundCellChanges) {
          const curMax = maxTargetRowByTab[tabName] || 0;
          if (ch.row0 + 1 > curMax) maxTargetRowByTab[tabName] = ch.row0 + 1;
          const curMaxC = maxTargetColByTab[tabName] || 0;
          if (ch.col0 + 1 > curMaxC) maxTargetColByTab[tabName] = ch.col0 + 1;
        }
        outboundValueRanges.push(...coalesceRowChangesToBatchRanges(tabName, merge.outboundCellChanges));
      }
      if (merge.outboundNoteChanges.length > 0) {
        allOutboundDiffs.push(...merge.outboundNoteChanges.map((n) => ({ ...n, isNote: true })));
        for (const n of merge.outboundNoteChanges) {
          const curMax = maxTargetRowByTab[tabName] || 0;
          if (n.row0 + 1 > curMax) maxTargetRowByTab[tabName] = n.row0 + 1;
          const curMaxC = maxTargetColByTab[tabName] || 0;
          if (n.col0 + 1 > curMaxC) maxTargetColByTab[tabName] = n.col0 + 1;
        }
        outboundNoteRequests.push(...buildUpdateCellsNoteRequests_(sheetTab.sheetId, merge.outboundNoteChanges));
      }

      if (tabName === "Outgoings" && sheetBundle?.resultByTab?.OutgNotes) {
        const supaOutNotes = cloneSafeNotes_(supaRec.notes_grid);
        const fullOutgMirrorChanges = [];
        const outgMirrorCols = [0];
        for (let c0 = 6; c0 <= 47; c0++) outgMirrorCols.push(c0);
        for (let r0 = 12; r0 <= 110; r0++) {
          for (const c0 of outgMirrorCols) {
            fullOutgMirrorChanges.push({
              row0: r0,
              col0: c0,
              to: supaOutNotes[`${r0}:${c0}`] || "",
            });
          }
        }
        const outgNotesRanges = buildOutgNotesMirrorUpdates(
          fullOutgMirrorChanges,
          sheetBundle.resultByTab.OutgNotes.values || []
        );
        outboundValueRanges.push(...outgNotesRanges);
      }

      nextBaselineTabs[tabName] = {
        values: merge.nextBaselineValues,
        notes: merge.nextBaselineNotes,
        noteBoundsVersion: sheetBundle?.notesFetchFailed ? 1 : CURRENT_NOTE_BOUNDS_VERSION,
      };
    }

    if (redisClient?.isOpen) {
      if (isScopedPush) {
        redisClient.sRem(`pulse:sheet_bridge_dirty:${key}`, tabsToSync).catch(() => { });
      } else {
        redisClient.del(`pulse:sheet_bridge_dirty:${key}`).catch(() => { });
      }
    }

    // Expand grid rows / columns where Supabase grew beyond the Google Sheet dimensions
    const structuralBatch = [];
    for (const [tName, props] of Object.entries(sheetBundle?.sheetPropsByTitle || {})) {
      if (PROTOTYPE_KEYS.has(tName)) continue;
      const reqMaxRow = maxTargetRowByTab[tName] || 0;
      if (props && reqMaxRow > props.rowCount) {
        const targetRows = reqMaxRow + 15;
        if (isFixedPoolJobTab(tName)) {
          const calcProps = sheetBundle?.sheetPropsByTitle?.[JOB_TAB_TO_CALC_TAB[tName]] || null;
          const lastPop0 = findLastPopulatedRow0(sheetBundle?.resultByTab?.[tName]?.values || []);
          const exp = buildFixedPoolTailExpansionRequests({ realGid: props.sheetId, curRows: props.rowCount, neededRows: targetRows, calcTabMeta: calcProps ? { sheetId: calcProps.sheetId, rowCount: calcProps.rowCount || 0, columnCount: calcProps.columnCount } : null, isLastRowOccupied: lastPop0 >= props.rowCount - 1, calcMaxColCount: Number(calcProps?.columnCount) || 253 });
          structuralBatch.push(...exp.requests);
          if ((tName === "Confirmed" || tName === "Pipeline") && exp.formulaSeedRange) {
            const tForms = sheetBundle?.resultByTab?.[tName]?.formulas || [];
            const tmpl = extractCanonicalJobTabFormulaTemplates_(tForms);
            structuralBatch.push(...buildCanonicalInsertedRowFormulaRequests_({ tabName: tName, sheetId: props.sheetId, startIndex: exp.formulaSeedRange.startIndex, endIndex: exp.formulaSeedRange.endIndex, isJobCosting: isJobCostingStyle({ headers: tForms[0] || sheetBundle?.resultByTab?.[tName]?.values?.[0] || [] }) || isWave10DualDirectCostsHeader(tForms[0] || sheetBundle?.resultByTab?.[tName]?.values?.[0] || []), isWave10DirectCosts: isWave10DualDirectCostsHeader(tForms[0] || sheetBundle?.resultByTab?.[tName]?.values?.[0] || []), commissionsEnabled: pushCommissionsEnabled, canonicalBwTemplate: tmpl.canonicalBwTemplate, canonicalDcTemplate: tmpl.canonicalDcTemplate }));
          }
        } else {
          structuralBatch.push({ insertDimension: { /* tail-capacity-append-only */ range: { sheetId: props.sheetId, dimension: "ROWS", startIndex: props.rowCount, endIndex: targetRows }, inheritFromBefore: true } });
        }
      }
      const reqMaxCol = maxTargetColByTab[tName] || 0;
      if (props && reqMaxCol > props.columnCount) {
        const targetCols = tName === "Budget" ? Math.max(77, reqMaxCol) : reqMaxCol;
        structuralBatch.push({
          appendDimension: {
            sheetId: props.sheetId,
            dimension: "COLUMNS",
            length: targetCols - props.columnCount,
          },
        });
        if (tName === "Budget") {
          for (const colIdx0 of [20, 35]) {
            structuralBatch.push({
              updateDimensionProperties: {
                range: {
                  sheetId: props.sheetId,
                  dimension: "COLUMNS",
                  startIndex: colIdx0,
                  endIndex: colIdx0 + 1,
                },
                properties: { pixelSize: 180 },
                fields: "pixelSize",
              },
            });
          }
        }
      }
    }
    if (structuralBatch.length > 0) {
      await withRetry(() =>
        rawSheets.spreadsheets.batchUpdate({
          spreadsheetId: ctx.clientSheetId,
          requestBody: { requests: structuralBatch },
        })
      );
    }

    for (let i = 0; i < outboundValueRanges.length; i += 250) {
      const chunk = outboundValueRanges.slice(i, i + 250);
      await withRetry(() =>
        rawSheets.spreadsheets.values.batchUpdate({
          spreadsheetId: ctx.clientSheetId,
          requestBody: {
            valueInputOption: "USER_ENTERED",
            data: chunk,
          },
        })
      );
    }

    if (allConsumedFormulaOverrides.length > 0) {
      await clearConsumedFormulaOverrides_(supabase, ctx.clientId, allConsumedFormulaOverrides);
    }

    for (let i = 0; i < outboundNoteRequests.length; i += 400) {
      const chunk = outboundNoteRequests.slice(i, i + 400);
      await withRetry(() =>
        rawSheets.spreadsheets.batchUpdate({
          spreadsheetId: ctx.clientSheetId,
          requestBody: { requests: chunk },
        })
      );
    }

    let appliedPushOutgoingsDelHeal = false;
    if (pushJobMergeResults.length > 0) {
      try {
        const pushFmtReqs = [];
        let hasPushOutgoingsDelHealReqs = false;
        for (const mr of pushJobMergeResults) {
          const sId = mr.sheetTab?.sheetId;
          const hasOutgoingsHeal =
            mr.tabName === "Outgoings" && (mr.sheetTab?.colENonPercentNumericRows?.size || 0) > 0;
          if (!Number.isInteger(sId) || (!mr.merge.outboundCellChanges?.length && !hasOutgoingsHeal)) continue;
          if (mr.tabName === "Confirmed" || mr.tabName === "Pipeline") {
            pushFmtReqs.push(
              ...buildOutboundSlotFormattingRequests({
                tabName: mr.tabName,
                sheetId: sId,
                outboundCellChanges: mr.merge.outboundCellChanges,
                supaValues: mr.supaRec?.values_grid || [],
              })
            );
          } else if (mr.tabName === "Outgoings") {
            pushFmtReqs.push(
              ...buildOutboundOutgoingsCategoryFormattingRequests({
                sheetId: sId,
                outboundCellChanges: mr.merge.outboundCellChanges,
                headerRowNums: mr.supaRec?.outgoingsHeaderRowNums || null,
              })
            );
            const delPctReqs = buildOutboundOutgoingsDeliveryPctFormattingRequests({
              sheetId: sId,
              outboundCellChanges: mr.merge.outboundCellChanges,
              existingPercentRowNums: mr.sheetTab?.colEPercentRows || null,
              nonPercentRowNumsToHeal: mr.sheetTab?.colENonPercentNumericRows || null,
              maxRowCount: mr.sheetTab?.rowCount || null,
            });
            if (delPctReqs.length > 0) {
              if (hasOutgoingsHeal) hasPushOutgoingsDelHealReqs = true;
              pushFmtReqs.push(...delPctReqs);
            }
          }
        }
        for (let i = 0; i < pushFmtReqs.length; i += 100) {
          const fmtChunk = pushFmtReqs.slice(i, i + 100);
          await withRetry(() =>
            rawSheets.spreadsheets.batchUpdate({
              spreadsheetId: ctx.clientSheetId,
              requestBody: { requests: fmtChunk },
            })
          );
        }
        if (hasPushOutgoingsDelHealReqs) {
          appliedPushOutgoingsDelHeal = true;
        }

        const hasPushJobTabs = pushJobMergeResults.some((mr) => mr.tabName === "Confirmed" || mr.tabName === "Pipeline");
        if (hasPushJobTabs) {
          const [liveMeta, jBundle] = await Promise.all([
            withRetry(() =>
              rawSheets.spreadsheets.get({
                spreadsheetId: ctx.clientSheetId,
                fields: "sheets(properties.sheetId,properties.title,rowGroups)",
              })
            ),
            preloadClientRelationalJobsBundle(ctx, {
              includeConfirmed: pushJobMergeResults.some((mr) => mr.tabName === "Confirmed"),
              includePipeline: pushJobMergeResults.some((mr) => mr.tabName === "Pipeline"),
            }).catch(() => null),
          ]);
          const liveGroupsMap = new Map();
          for (const sh of liveMeta?.data?.sheets || []) {
            const sId = sh.properties?.sheetId;
            if (sId !== undefined && sId !== null) {
              liveGroupsMap.set(sId, sh.rowGroups || []);
            }
          }
          if (jBundle) {
            const fullGroupReqs = [];
            for (const mr of pushJobMergeResults) {
              if (mr.tabName !== "Confirmed" && mr.tabName !== "Pipeline") continue;
              const sId = mr.sheetTab?.sheetId;
              if (!Number.isInteger(sId)) continue;
              fullGroupReqs.push(
                ...buildJobRowGroupSyncRequests({
                  tabName: mr.tabName,
                  sheetId: sId,
                  jobs: mr.tabName === "Pipeline" ? jBundle.jobsByTab?.Pipeline || [] : jBundle.jobsByTab?.Confirmed || [],
                  bridgeLayoutByEntityKey: jBundle.bridgeLayoutByTab?.[mr.tabName] || null,
                  supaValues: mr.supaRec?.values_grid || [],
                  liveRowGroups: liveGroupsMap.get(sId) || [],
                  fullSweep: true,
                })
              );
            }
            const reconciledFullGroups = reconcileCosmeticGroupRequestsAgainstLiveGroups(fullGroupReqs, liveGroupsMap);
            if (reconciledFullGroups.length > 0) {
              await withRetry(() =>
                rawSheets.spreadsheets.batchUpdate({
                  spreadsheetId: ctx.clientSheetId,
                  requestBody: { requests: reconciledFullGroups },
                })
              );
            }
          }
        }
      } catch (pushCosErr) {
        console.warn(`[clientSheetBridge] Non-fatal full-push formatting/row-group warning (${ctx.clientName}):`, pushCosErr.message);
      }
    }

    if (isScopedPush) {
      const pendingAll = await loadPendingStructuralOps_(key, { clientName: ctx.clientName, baseline: existingPushBase });
      const scopedTabSet = new Set(tabsToSync);
      const scopedOpIds = new Set(
        pendingAll.filter((op) => op?.opId && scopedTabSet.has(op.tabName)).map((op) => op.opId)
      );
      if (scopedOpIds.size > 0) {
        await clearPendingStructuralOpsById_(key, scopedOpIds, { clientName: ctx.clientName });
      }
    } else {
      await clearPendingStructuralOpsById_(key, null, { clientName: ctx.clientName });
    }

    const outboundTabsChanged = [...new Set(allOutboundDiffs.map((d) => d.tabName).filter(Boolean))];

    await maybeHealStaleCashRecalcAfterOutboundPush_({
      rawSheets,
      spreadsheetId: ctx.clientSheetId,
      clientName: ctx.clientName,
      cashSheetId: sheetBundle?.sheetPropsByTitle?.Cash?.sheetId ?? null,
      outboundValueRanges,
      outboundNoteRequests,
      allOutboundDiffs,
      touchedTabNames: outboundTabsChanged,
    });

    const finalDriveMeta = await fetchDriveVersionMeta_(rawDrive, ctx.clientSheetId).catch(() => ({
      version: "",
      modifiedTime: "",
    }));

    await saveBaselineRecord_(supabase, ctx, {
      driveVersion: finalDriveMeta.version,
      tabs: nextBaselineTabs,
      noteBoundsVersion: sheetBundle?.notesFetchFailed ? 1 : CURRENT_NOTE_BOUNDS_VERSION,
    });

    const nowIso = new Date().toISOString();
    const outReadable = buildHumanReadableBridgeRows(allOutboundDiffs, tabGridsMap, "Supabase → Sheet", 10);
    const readableRows = outReadable.items.slice(0, 12);
    const summaryText =
      outboundValueRanges.length > 0 || outboundNoteRequests.length > 0
        ? `Pushed Supabase data to Google Sheet: ${allOutboundDiffs.length} field(s) across ${outReadable.totalRowsChanged} row(s) (${outboundTabsChanged.join(", ")}) (Drive v${finalDriveMeta.version || "?"})`
        : appliedPushOutgoingsDelHeal
          ? `Restored percentage formatting on Google Sheet (Outgoings) (Drive v${finalDriveMeta.version || "?"})`
          : `Google Sheet already matches Supabase across ${tabsSyncedCount} tab(s) (Drive v${finalDriveMeta.version || "?"})`;

    const sampleDiffs = allOutboundDiffs.slice(0, 20).map((d) => ({
      direction: "out",
      tab: d.tabName,
      cell: d.cellA1,
      from: truncateBridgeLogValue_(d.from, 160),
      to: truncateBridgeLogValue_(d.to, 160),
    }));

    await updateClientBridgeState_(
      supabase,
      ctx.clientName,
      {
        lastSyncedDriveVersion: finalDriveMeta.version,
        lastSyncedModifiedTime: finalDriveMeta.modifiedTime,
        lastPulseWrittenVersion: finalDriveMeta.version,
        lastOutboundAt: nowIso,
        lastSuccessAt: nowIso,
        lastError: "",
        lastSummary: summaryText,
      },
      {
        timestamp: nowIso,
        mode: ctx.sheetBridgeMode || "off",
        direction: isScopedPush ? "scoped_push_to_sheet" : "full_push_to_sheet",
        driveVersion: finalDriveMeta.version,
        inboundCount: 0,
        outboundCount: allOutboundDiffs.length,
        rangeCount: outboundValueRanges.length,
        structuralCount: structuralBatch.length,
        conflictCount: 0,
        formulaProtectedCount: totalFormulaProtected,
        summary: summaryText,
        readableRows,
        sampleDiffs,
      }
    );

    return {
      success: true,
      clientName: ctx.clientName,
      clientSheetId: ctx.clientSheetId,
      masterSheetId: ctx.masterSheetId,
      tabsSyncedCount,
      updatedCellsCount: allOutboundDiffs.length,
      updatedRangesCount: outboundValueRanges.length,
      updatedNotesCount: outboundNoteRequests.length,
      formulaCellsProtectedCount: totalFormulaProtected,
      driveVersion: finalDriveMeta.version,
      summary: summaryText,
      readableRows,
    };
    });
  } catch (err) {
    await updateClientBridgeState_(
      supabase,
      ctx.clientName,
      { lastError: err.message },
      {
        timestamp: new Date().toISOString(),
        mode: ctx.sheetBridgeMode || "off",
        direction: isScopedPush ? "scoped_push_to_sheet" : "full_push_to_sheet",
        summary: `Full push error: ${err.message}`,
        error: true,
      }
    ).catch(() => { });
    throw err;
  } finally {
    if (lockOk && lockOk !== "inherited-context") await releaseRedisBridgeLock_(key, lockOk);
  }
}

export const forceOverwriteSheetFromSupabase = pushSupabaseClientToSheet;

function formatParityMonthHeader_(rawHdr, col0) {
  const numHdr = typeof rawHdr === "number"
    ? rawHdr
    : (/^\d{5}(?:\.\d+)?$/.test(String(rawHdr ?? "").trim()) ? Number(rawHdr) : NaN);
  if (Number.isFinite(numHdr) && numHdr >= 35000 && numHdr <= 70000) {
    const dt = new Date(Math.round((numHdr - 25569) * 86400 * 1000));
    if (!Number.isNaN(dt.getTime())) {
      const months = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"];
      return `${months[dt.getUTCMonth()]}-${String(dt.getUTCFullYear()).slice(-2)}`;
    }
  }
  const s = String(rawHdr ?? "").replace(/\s+/g, " ").trim();
  if (s) return s.length > 18 ? `${s.slice(0, 16).trimEnd()}…` : s;
  return `Col ${colIdx0ToLetter(col0)}`;
}

function extractParityRowLabel_(sRow = [], gRow = [], r0 = 0) {
  for (const colIdx of [0, 1]) {
    const raw = sRow[colIdx] !== undefined && sRow[colIdx] !== "" ? sRow[colIdx] : gRow[colIdx];
    const clean = String(raw ?? "").replace(/\s+/g, " ").trim();
    if (clean && parseComparableNumber_(clean) === null) {
      return clean.length > 34 ? `${clean.slice(0, 32).trimEnd()}…` : clean;
    }
  }
  return `Row ${r0 + 1}`;
}

function compareHeadlineTabGrid_(
  tabName,
  sheetVals = [],
  supaVals = [],
  { maxRows = 45, minColIdx = 2, maxCols = 20, headerRowIdx = 3, minDataRowIdx = 4, tolerance = 1.0 } = {}
) {
  const mismatches = [];
  const limitRows = Math.min(maxRows, Math.max(sheetVals.length, supaVals.length));
  const hdrRowSupa = Array.isArray(supaVals[headerRowIdx]) ? supaVals[headerRowIdx] : [];
  const hdrRowSheet = Array.isArray(sheetVals[headerRowIdx]) ? sheetVals[headerRowIdx] : [];

  for (let r = minDataRowIdx; r < limitRows; r++) {
    const gR = Array.isArray(sheetVals[r]) ? sheetVals[r] : [];
    const sR = Array.isArray(supaVals[r]) ? supaVals[r] : [];
    const rowLabel = extractParityRowLabel_(sR, gR, r);

    for (let c = minColIdx; c < maxCols; c++) {
      const gV = gR[c] ?? "";
      const sV = sR[c] ?? "";
      const strG = String(gV).trim();
      const strS = String(sV).trim();

      if (BRIDGE_SPREADSHEET_ERROR_RE.test(strG) || BRIDGE_SPREADSHEET_ERROR_RE.test(strS)) {
        mismatches.push({
          tab: tabName,
          cell: `${colIdx0ToLetter(c)}${r + 1}`,
          rowLabel,
          colLabel: formatParityMonthHeader_(hdrRowSupa[c] ?? hdrRowSheet[c], c),
          sheetValue: strG || "—",
          supabaseValue: strS || "—",
        });
        continue;
      }

      if ((gV === "" && sV === 0) || (gV === 0 && sV === "") || (gV === "" && sV === "")) {
        continue;
      }

      const nG = parseComparableNumber_(gV);
      const nS = parseComparableNumber_(sV);
      if (nG !== null && nS !== null) {
        if (Math.abs(nG - nS) <= tolerance) continue;
        mismatches.push({
          tab: tabName,
          cell: `${colIdx0ToLetter(c)}${r + 1}`,
          rowLabel,
          colLabel: formatParityMonthHeader_(hdrRowSupa[c] ?? hdrRowSheet[c], c),
          sheetValue: Math.round(nG * 100) / 100,
          supabaseValue: Math.round(nS * 100) / 100,
        });
        continue;
      }

      if (strG === strS) continue;

      if (
        tabName === "Cash" &&
        (r === 22 || r === 64) &&
        (strG === "" || strG === "VAT") &&
        (strS === "" || strS === "VAT")
      ) {
        continue;
      }

      mismatches.push({
        tab: tabName,
        cell: `${colIdx0ToLetter(c)}${r + 1}`,
        rowLabel,
        colLabel: formatParityMonthHeader_(hdrRowSupa[c] ?? hdrRowSheet[c], c),
        sheetValue: nG !== null ? Math.round(nG * 100) / 100 : strG,
        supabaseValue: nS !== null ? Math.round(nS * 100) / 100 : strS,
      });
    }
  }
  return mismatches;
}

function scanPureSupabaseHeadlineTabs_(dashVals = [], year0Vals = [], cashVals = []) {
  const dashDiffs = [];
  const cashDiffs = [];

  const scanErrorTokens = (tabName, grid, maxR, minC, maxC, hdrRowIdx, out) => {
    const hdrRow = Array.isArray(grid[hdrRowIdx]) ? grid[hdrRowIdx] : [];
    for (let r = 0; r < Math.min(maxR, grid.length); r++) {
      const row = Array.isArray(grid[r]) ? grid[r] : [];
      const rowLabel = extractParityRowLabel_(row, [], r);
      for (let c = minC; c < maxC; c++) {
        const s = String(row[c] ?? "").trim();
        if (BRIDGE_SPREADSHEET_ERROR_RE.test(s)) {
          out.push({
            tab: tabName,
            cell: `${colIdx0ToLetter(c)}${r + 1}`,
            rowLabel,
            colLabel: formatParityMonthHeader_(hdrRow[c], c),
            sheetValue: "No formula error",
            supabaseValue: s,
          });
        }
      }
    }
  };

  scanErrorTokens("Dashboard", dashVals, 34, 6, 50, 0, dashDiffs);
  scanErrorTokens("Year0Data", year0Vals, 34, 6, 20, 0, dashDiffs);
  scanErrorTokens("Cash", cashVals, 76, 1, 37, 0, cashDiffs);

  // Verify internal P&L identity equations on Dashboard
  const findDashRow = (regex) => {
    for (let r = 2; r < Math.min(34, dashVals.length); r++) {
      const lbl = String(dashVals[r]?.[0] ?? "").trim();
      if (regex.test(lbl)) return r;
    }
    return -1;
  };
  const rConf = findDashRow(/^confirmed\s+(revenue|income)/i);
  const rPipe = findDashRow(/^pipeline\s+(revenue|income)/i);
  const rNb = findDashRow(/^new business.*(revenue|income)/i);
  const rTotRev = findDashRow(/^total\s+(revenue|income)/i);
  const rTotCos = findDashRow(/^total\s+costs\s+of\s+sale/i);
  const rGp = findDashRow(/^gross\s+profit$/i);
  const rTotOh = findDashRow(/^total\s+overheads$/i);
  const rOp = findDashRow(/^operating\s+profit$/i);

  const dashHdr = Array.isArray(dashVals[0]) ? dashVals[0] : [];
  for (let c = 6; c < 50; c++) {
    if (c === 18 || c === 20 || c === 33 || c === 35 || c === 48) continue;
    const nTotRev = rTotRev >= 0 ? parseComparableNumber_(dashVals[rTotRev]?.[c]) : null;
    if (nTotRev === null) continue;
    const colLabel = formatParityMonthHeader_(dashHdr[c], c);
    if (rConf >= 0 && rPipe >= 0 && rNb >= 0) {
      const sumRev =
        (parseComparableNumber_(dashVals[rConf]?.[c]) || 0) +
        (parseComparableNumber_(dashVals[rPipe]?.[c]) || 0) +
        (parseComparableNumber_(dashVals[rNb]?.[c]) || 0);
      if (Math.abs(nTotRev - sumRev) > 1.0) {
        dashDiffs.push({
          tab: "Dashboard",
          cell: `${colIdx0ToLetter(c)}${rTotRev + 1}`,
          rowLabel: extractParityRowLabel_(dashVals[rTotRev], [], rTotRev),
          colLabel,
          sheetValue: Math.round(sumRev * 100) / 100,
          supabaseValue: Math.round(nTotRev * 100) / 100,
        });
      }
    }
    const nGp = rGp >= 0 ? parseComparableNumber_(dashVals[rGp]?.[c]) : null;
    const nCos = rTotCos >= 0 ? parseComparableNumber_(dashVals[rTotCos]?.[c]) : null;
    if (nGp !== null && nCos !== null && Math.abs(nGp - (nTotRev - nCos)) > 1.0) {
      dashDiffs.push({
        tab: "Dashboard",
        cell: `${colIdx0ToLetter(c)}${rGp + 1}`,
        rowLabel: extractParityRowLabel_(dashVals[rGp], [], rGp),
        colLabel,
        sheetValue: Math.round((nTotRev - nCos) * 100) / 100,
        supabaseValue: Math.round(nGp * 100) / 100,
      });
    }
    const nOp = rOp >= 0 ? parseComparableNumber_(dashVals[rOp]?.[c]) : null;
    const nOh = rTotOh >= 0 ? parseComparableNumber_(dashVals[rTotOh]?.[c]) : null;
    if (nOp !== null && nGp !== null && nOh !== null && Math.abs(nOp - (nGp - nOh)) > 1.0) {
      dashDiffs.push({
        tab: "Dashboard",
        cell: `${colIdx0ToLetter(c)}${rOp + 1}`,
        rowLabel: extractParityRowLabel_(dashVals[rOp], [], rOp),
        colLabel,
        sheetValue: Math.round((nGp - nOh) * 100) / 100,
        supabaseValue: Math.round(nOp * 100) / 100,
      });
    }
  }

  // Verify Cash Closing balance === Opening balance + Net cash movement for each section
  const findCashRowsByLabel = (regex) => {
    const out = [];
    for (let r = 0; r < Math.min(76, cashVals.length); r++) {
      const lbl = String(cashVals[r]?.[0] ?? "").trim();
      if (regex.test(lbl)) out.push(r);
    }
    return out;
  };
  const openRows = findCashRowsByLabel(/^opening\s+balance/i);
  const netRows = findCashRowsByLabel(/^net\s+cash\s+movement/i);
  const closeRows = findCashRowsByLabel(/^closing\s+balance/i);
  const cashHdr = Array.isArray(cashVals[0]) ? cashVals[0] : [];
  const sectionCount = Math.min(openRows.length, netRows.length, closeRows.length);
  for (let s = 0; s < sectionCount; s++) {
    const rOpen = openRows[s];
    const rNet = netRows[s];
    const rClose = closeRows[s];
    for (let c = 1; c < 37; c++) {
      const nOpen = parseComparableNumber_(cashVals[rOpen]?.[c]);
      const nNet = parseComparableNumber_(cashVals[rNet]?.[c]);
      const nClose = parseComparableNumber_(cashVals[rClose]?.[c]);
      if (nOpen === null || nNet === null || nClose === null) continue;
      if (Math.abs(nClose - (nOpen + nNet)) > 1.0) {
        cashDiffs.push({
          tab: "Cash",
          cell: `${colIdx0ToLetter(c)}${rClose + 1}`,
          rowLabel: extractParityRowLabel_(cashVals[rClose], [], rClose),
          colLabel: formatParityMonthHeader_(cashHdr[c], c),
          sheetValue: Math.round((nOpen + nNet) * 100) / 100,
          supabaseValue: Math.round(nClose * 100) / 100,
        });
      }
    }
  }

  return { dashDiffs, cashDiffs };
}

function parseBridgeTimestampMs_(val) {
  if (!val) return NaN;
  const ms = Date.parse(String(val));
  return Number.isFinite(ms) ? ms : NaN;
}

/**
 * Detects whether a bridged client is currently mid-sync or has recent Supabase
 * changes waiting for the 10-minute outbound bridge push, so transient read-before-push
 * lags are not treated as true parity drifts.
 */
export function computeSheetBridgePendingSync_({
  nowMs = Date.now(),
  bridgeState = null,
  latestSourceMs = 0,
  scheduleRow = null,
} = {}) {
  const lastError = String(bridgeState?.lastError || "").trim();
  if (lastError) return false;

  const lastOutboundMs = parseBridgeTimestampMs_(bridgeState?.lastOutboundAt);
  const lastOutboundCheckedMs = parseBridgeTimestampMs_(bridgeState?.lastOutboundCheckedAt);
  const effectiveOutboundMs =
    Math.max(
      Number.isFinite(lastOutboundMs) ? lastOutboundMs : 0,
      Number.isFinite(lastOutboundCheckedMs) ? lastOutboundCheckedMs : 0
    ) || NaN;
  const inFlightMs = parseBridgeTimestampMs_(scheduleRow?.flags?.in_flight_since);
  const inFlightActive =
    Number.isFinite(inFlightMs) && nowMs - inFlightMs >= 0 && nowMs - inFlightMs <= 10 * 60_000;

  const latestSyncMs = Math.max(
    parseBridgeTimestampMs_(scheduleRow?.last_inv_run) || 0,
    parseBridgeTimestampMs_(scheduleRow?.last_crm_run) || 0,
    parseBridgeTimestampMs_(scheduleRow?.last_exp_run) || 0
  );
  const recentSyncPendingBridge =
    latestSyncMs > 0 &&
    nowMs - latestSyncMs >= 0 &&
    nowMs - latestSyncMs <= 3 * 60_000 &&
    (!Number.isFinite(effectiveOutboundMs) || effectiveOutboundMs < latestSyncMs);

  const sourceNewerThanOutbound =
    Number.isFinite(latestSourceMs) &&
    latestSourceMs > 0 &&
    nowMs - latestSourceMs <= 25 * 60_000 &&
    (!Number.isFinite(effectiveOutboundMs) || latestSourceMs > effectiveOutboundMs + 10_000);

  return Boolean(inFlightActive || recentSyncPendingBridge || sourceNewerThanOutbound);
}

const CASH_IMPACTING_RECALC_TABS = new Set(["Outgoings", "Confirmed", "Pipeline", "Salaries", "Budget", "Cash", "NBtoFind"]);

/**
 * Detects internally inconsistent `Cash` opening balance formulas (`row 4 = prev col row 34` and
 * `row 45 = prev col row 76` whenever `prev col row 36` Actual closing balance is blank) caused
 * when Google Sheets iterative recalculation stalls after large/rapid bridge pushes.
 */
export function detectStaleCashWaterfallCells_(cashValuesGrid = []) {
  const stale = [];
  if (!Array.isArray(cashValuesGrid) || cashValuesGrid.length < 45) return stale;
  for (let col = 2; col <= 36; col++) {
    const prev36 = cashValuesGrid[35]?.[col - 1];
    const hasActualOverride =
      prev36 !== undefined && prev36 !== null && String(prev36).trim() !== "";
    if (hasActualOverride) continue;

    const prev34 = cashValuesGrid[33]?.[col - 1];
    const cur4 = cashValuesGrid[3]?.[col];
    if (typeof prev34 === "number" && Number.isFinite(prev34) && typeof cur4 === "number" && Number.isFinite(cur4)) {
      if (Math.abs(cur4 - prev34) > 0.05) {
        stale.push({
          row0: 3,
          col0: col,
          cellA1: `${colIdx0ToLetter(col)}4`,
          prevCellA1: `${colIdx0ToLetter(col - 1)}34`,
          expected: prev34,
          actual: cur4,
          diff: +(prev34 - cur4).toFixed(2),
        });
      }
    }

    const prev76 = cashValuesGrid[75]?.[col - 1];
    const cur45 = cashValuesGrid[44]?.[col];
    if (typeof prev76 === "number" && Number.isFinite(prev76) && typeof cur45 === "number" && Number.isFinite(cur45)) {
      if (Math.abs(cur45 - prev76) > 0.05) {
        stale.push({
          row0: 44,
          col0: col,
          cellA1: `${colIdx0ToLetter(col)}45`,
          prevCellA1: `${colIdx0ToLetter(col - 1)}76`,
          expected: prev76,
          actual: cur45,
          diff: +(prev76 - cur45).toFixed(2),
        });
      }
    }
  }
  return stale;
}

/**
 * Forces Google Sheets to flush and recalculate stalled formulas on the `Cash` tab without
 * altering any formula text or overwriting any formula with static values.
 */
export async function nudgeCashTabFormulaRecalc_({
  rawSheets = undefined,
  spreadsheetId = undefined,
  cashSheetId = null,
  loggerPrefix = "[SheetBridge]",
} = {}) {
  if (!rawSheets || !spreadsheetId) {
    return { nudged: false, formulasChanged: 0 };
  }
  let targetSheetId = Number.isInteger(cashSheetId) ? cashSheetId : null;
  if (targetSheetId === null) {
    const meta = await withRetry(() =>
      rawSheets.spreadsheets.get({
        spreadsheetId,
        fields: "sheets(properties(sheetId,title))",
      })
    );
    const cashSheet = (meta?.data?.sheets || []).find(
      (s) => String(s?.properties?.title || "").trim() === "Cash"
    );
    targetSheetId = Number.isInteger(cashSheet?.properties?.sheetId)
      ? cashSheet.properties.sheetId
      : null;
  }
  if (targetSheetId === null) {
    return { nudged: false, formulasChanged: 0 };
  }

  const resp = await withRetry(() =>
    rawSheets.spreadsheets.batchUpdate({
      spreadsheetId,
      requestBody: {
        requests: [
          {
            findReplace: {
              find: "^=",
              replacement: "=",
              searchByRegex: true,
              includeFormulas: true,
              sheetId: targetSheetId,
            },
          },
        ],
      },
    })
  );
  const formulasChanged = Number(resp?.data?.replies?.[0]?.findReplace?.occurrencesChanged || 0);
  console.log(`${loggerPrefix} Nudged Cash tab formula recalculation (${formulasChanged} formula(s) touched).`);
  return { nudged: true, formulasChanged };
}

async function maybeHealStaleCashRecalcAfterOutboundPush_({
  rawSheets = undefined,
  spreadsheetId = undefined,
  clientName = "",
  cashSheetId = null,
  outboundValueRanges = [],
  outboundNoteRequests = [],
  allOutboundDiffs = [],
  touchedTabNames = [],
} = {}) {
  try {
    const wroteValuesOrNotes = outboundValueRanges.length > 0 || outboundNoteRequests.length > 0;
    if (!wroteValuesOrNotes || !rawSheets || !spreadsheetId) return { checked: false, healed: false };

    const touchedCashImpacting = (touchedTabNames || []).some((t) => CASH_IMPACTING_RECALC_TABS.has(t));
    const wroteOutgNotes = outboundValueRanges.some((vr) => String(vr?.range || "").startsWith("OutgNotes!"));
    const touchedNbToFind = (touchedTabNames || []).includes("NBtoFind");
    if (!touchedCashImpacting || (allOutboundDiffs.length < 10 && !wroteOutgNotes && !touchedNbToFind)) {
      return { checked: false, healed: false };
    }

    await new Promise((resolve) => setTimeout(resolve, 600));
    const cashResp = await withRetry(() =>
      rawSheets.spreadsheets.values.get({
        spreadsheetId,
        range: "Cash!A1:AK76",
        valueRenderOption: "UNFORMATTED_VALUE",
      })
    );
    const staleCells = detectStaleCashWaterfallCells_(cashResp?.data?.values || []);
    if (staleCells.length === 0) {
      return { checked: true, healed: false, staleCount: 0, writeCallCount: 0 };
    }

    const first = staleCells[0];
    console.warn(
      `[SheetBridge:${clientName || spreadsheetId}] Detected ${staleCells.length} stale Cash opening balance cell(s) after outbound push (${first.cellA1}: diff ${first.diff}); nudging Cash formula recalculation.`
    );
    const nudgeRes = await nudgeCashTabFormulaRecalc_({
      rawSheets,
      spreadsheetId,
      cashSheetId,
      loggerPrefix: `[SheetBridge:${clientName || spreadsheetId}]`,
    });
    await new Promise((resolve) => setTimeout(resolve, 1500));
    return {
      checked: true,
      healed: true,
      staleCount: staleCells.length,
      writeCallCount: nudgeRes?.nudged ? 1 : 0,
    };
  } catch (err) {
    console.warn(
      `[SheetBridge:${clientName || spreadsheetId}] Non-fatal post-push Cash recalc check warning:`,
      err?.message || err
    );
    return { checked: false, healed: false, writeCallCount: 0, error: err?.message || String(err) };
  }
}

/**
 * Verifies live Google Sheet `Dashboard`, `Year0Data`, and `Cash` parity against Supabase
 * across active bridged clients (and internal consistency for pure-Supabase clients when requested).
 */
export async function verifyBridgedClientsParity({
  clientName = null,
  includePureSupabase = false,
  settleOnMismatch = false,
  healStaleSheetRecalc = false,
  skipRelationalSummary = false,
} = {}) {
  if (!isSupabaseConfigured()) throw new Error("Supabase is not configured.");
  const supabase = getSupabaseAdmin();
  if (!supabase) throw new Error("Supabase admin client unavailable.");

  const { rawDrive, rawSheets } = getPrimaryRawGoogleClients();
  if (!rawDrive || !rawSheets) {
    throw new Error("Primary Google Service Account Drive/Sheets clients unavailable.");
  }

  let query = supabase
    .from("clients")
    .select("id, client_name, status, client_sheet_id, master_sheet_id, metadata")
    .order("client_name", { ascending: true });

  if (clientName) {
    query = query.eq("client_name", String(clientName).trim());
  }

  const { data: rows, error } = await query;
  if (error) throw new Error(`Could not query clients: ${error.message}`);

  const targets = (rows || []).filter((c) => {
    const effStatus = String(c?.metadata?.statusOverride || c?.status || "live").trim().toLowerCase();
    if (!c.client_name || ["inactive", "archived", "suspended"].includes(effStatus)) return false;
    const bMode = String(c.metadata?.sheet_bridge_mode || "off").toLowerCase();
    const hasRealSheet = Boolean(c.client_sheet_id && !isVirtualSupabaseSheetId(c.client_sheet_id));
    if ((bMode === "live" || bMode === "dry_run") && hasRealSheet) return true;
    return Boolean(includePureSupabase);
  });

  const results = [];
  for (let i = 0; i < targets.length; i += 3) {
    const batch = targets.slice(i, i + 3);
    const batchRes = await Promise.all(
      batch.map(async (c) => {
        const bridgeMode = String(c.metadata?.sheet_bridge_mode || "off").toLowerCase();
        const st = c.metadata?.sheet_bridge_state || {};
        const lastSynced = String(st.lastSyncedDriveVersion || "");
        const lastPulse = String(st.lastPulseWrittenVersion || "");
        const recentConflictCount = Number(st.recentLogs?.[0]?.conflictCount || 0);
        const hasRealSheet = Boolean(c.client_sheet_id && !isVirtualSupabaseSheetId(c.client_sheet_id));
        const isBridgedTarget = (bridgeMode === "live" || bridgeMode === "dry_run") && hasRealSheet;
        const ctx =
          (await resolveSupabaseSheetContext({ clientName: c.client_name }).catch(() => null)) || {
            clientId: c.id,
            clientName: c.client_name,
            clientSheetId: c.client_sheet_id,
            masterSheetId: c.master_sheet_id,
            clientMode: "supabase",
            masterMode: "supabase",
            clientComputeMode: "native",
            masterComputeMode: "native",
            bridgeCodecMode: "direct_sql",
          };

        const loadParityHeadlines_ = async () => {
          const batch = /** @type {Record<string, any>} */ (await projectRelationalTabsForBridge(ctx, ["Dashboard", "Year0Data", "Cash"], {
            valuesOnly: true,
          }).catch(() => ({})));
          return [batch?.Dashboard || null, batch?.Year0Data || null, batch?.Cash || null];
        };

        try {
          if (!isBridgedTarget) {
            const [[supaDash, supaYear0, supaCash], relParity, relInputsParity] = await Promise.all([
              loadParityHeadlines_(),
              !skipRelationalSummary
                ? verifyRelationalJobsParity({ clientName: c.client_name, source: "db" }).catch(() => null)
                : Promise.resolve(null),
              !skipRelationalSummary
                ? verifyRelationalInputsParity({ clientName: c.client_name, source: "db" }).catch(() => null)
                : Promise.resolve(null),
            ]);

            const { dashDiffs: rawDashDiffs, cashDiffs } = scanPureSupabaseHeadlineTabs_(
              supaDash?.values_grid || [],
              supaYear0?.values_grid || [],
              supaCash?.values_grid || []
            );
            /** @type {any[]} */
            const dashDiffs = rawDashDiffs;

            const jobRec = relParity?.results?.[0];
            if (jobRec && (jobRec.error || !jobRec.matched)) {
              dashDiffs.push({
                tab: "Relational jobs",
                cell: "pulse_jobs",
                rowLabel: "Relational job parity",
                colLabel: "DB",
                sheetValue: "0 mismatches",
                supabaseValue: jobRec.error ? String(jobRec.error) : `${jobRec.totalMismatchCount || 1} diff(s)`,
              });
            }

            const inRec = relInputsParity?.results?.[0];
            if (inRec && (inRec.error || !inRec.matched)) {
              dashDiffs.push({
                tab: "Relational inputs",
                cell: "pulse_inputs",
                rowLabel: "Relational inputs parity",
                colLabel: "DB",
                sheetValue: "0 mismatches",
                supabaseValue: inRec.error ? String(inRec.error) : `${inRec.totalMismatchCount || 1} diff(s)`,
              });
            }

            const totalMismatchCount = dashDiffs.length + cashDiffs.length;
            return {
              clientName: c.client_name,
              bridgeMode: "pure_supabase",
              driveVersion: "",
              lastSyncedDriveVersion: "",
              driveInSync: true,
              bridgePendingSync: false,
              matched: !st.lastError && totalMismatchCount === 0,
              lastError: String(st.lastError || ""),
              lastSummary: String(st.lastSummary || ""),
              recentConflictCount: 0,
              dashboardMismatchCount: dashDiffs.length,
              cashMismatchCount: cashDiffs.length,
              totalMismatchCount,
              sampleMismatches: [...dashDiffs.slice(0, 6), ...cashDiffs.slice(0, 6)].slice(0, 10),
              error: null,
            };
          }

          const fetchLivePair = async () => {
            const [driveMeta, sheetResp, headlineTabs] = await Promise.all([
              fetchDriveVersionMeta_(rawDrive, c.client_sheet_id).catch(() => null),
              withRetry(() =>
                rawSheets.spreadsheets.values.batchGet({
                  spreadsheetId: c.client_sheet_id,
                  ranges: ["Dashboard!A1:AX34", "Cash!A1:AK76"],
                  valueRenderOption: "UNFORMATTED_VALUE",
                })
              ),
              loadParityHeadlines_(),
            ]);
            const [supaDash, , supaCash] = headlineTabs;

            const gDashVals = sheetResp?.data?.valueRanges?.[0]?.values || [];
            const gCashVals = sheetResp?.data?.valueRanges?.[1]?.values || [];
            const sDashVals = supaDash?.values_grid || [];
            const sCashVals = supaCash?.values_grid || [];

            const mainDashDiffs = compareHeadlineTabGrid_("Dashboard", gDashVals, sDashVals, {
              maxRows: 34,
              minColIdx: 6,
              maxCols: 50,
              headerRowIdx: 0,
              minDataRowIdx: 3,
              tolerance: 0.5,
            });
            let cashDiffs = compareHeadlineTabGrid_("Cash", gCashVals, sCashVals, {
              maxRows: 76,
              minColIdx: 1,
              maxCols: 37,
              headerRowIdx: 0,
              minDataRowIdx: 3,
              tolerance: 0.5,
            });
            let pipelineBridgeOverflowJobsCount = 0;
            let pipelineOverflowAdjustedCellsCount = 0;
            if (mainDashDiffs.length === 0 && cashDiffs.length > 0 && ctx?.clientId) {
              const overflowAdj = await computePipelineBridge3SlotAdjustedGrids({
                clientId: ctx.clientId,
                supaCashGrid: sCashVals,
              }).catch(() => null);
              if (overflowAdj?.applied && Array.isArray(overflowAdj.cashValuesGrid)) {
                pipelineBridgeOverflowJobsCount = overflowAdj.overflowJobsCount;
                pipelineOverflowAdjustedCellsCount = overflowAdj.adjustedCellsCount;
                cashDiffs = compareHeadlineTabGrid_("Cash", gCashVals, overflowAdj.cashValuesGrid, {
                  maxRows: 76,
                  minColIdx: 1,
                  maxCols: 37,
                  headerRowIdx: 0,
                  minDataRowIdx: 3,
                  tolerance: 0.5,
                });
              }
            }

            return {
              driveMeta,
              gCashVals,
              dashDiffs: mainDashDiffs,
              cashDiffs,
              pipelineBridgeOverflowJobsCount,
              pipelineOverflowAdjustedCellsCount,
            };
          };

          let pair = await fetchLivePair();
          if (settleOnMismatch && (pair.dashDiffs.length + pair.cashDiffs.length) > 0) {
            if (healStaleSheetRecalc && pair.cashDiffs.length > 0) {
              const staleCashCells = detectStaleCashWaterfallCells_(pair.gCashVals);
              if (staleCashCells.length > 0) {
                const first = staleCashCells[0];
                console.warn(
                  `[verifyBridgedClientsParity:${c.client_name}] Detected ${staleCashCells.length} stale Cash opening balance cell(s) (${first.cellA1}: diff ${first.diff}); nudging Cash formula recalculation.`
                );
                await nudgeCashTabFormulaRecalc_({
                  rawSheets,
                  spreadsheetId: c.client_sheet_id,
                  loggerPrefix: `[verifyBridgedClientsParity:${c.client_name}]`,
                }).catch((healErr) => {
                  console.warn(
                    `[verifyBridgedClientsParity:${c.client_name}] Non-fatal Cash recalc nudge error:`,
                    healErr?.message || healErr
                  );
                });
                await new Promise((resolve) => setTimeout(resolve, 1500));
              } else {
                await new Promise((resolve) => setTimeout(resolve, 2500));
              }
            } else {
              await new Promise((resolve) => setTimeout(resolve, 2500));
            }
            invalidateMasterEngineCache(c.client_name, "client", ["Dashboard", "Year0Data", "Cash"]);
            pair = await fetchLivePair();
          }

          const { driveMeta, dashDiffs, cashDiffs } = pair;
          const liveVer = String(driveMeta?.version || "");
          const driveInSync = Boolean(!liveVer || liveVer === lastSynced || liveVer === lastPulse);
          const totalMismatchCount = dashDiffs.length + cashDiffs.length;

          let bridgePendingSync = false;
          if (totalMismatchCount > 0) {
            const [latestSourceMs, schedRes, freshClientRes] = await Promise.all([
              getLatestBridgeSourceUpdatedAtMs_(supabase, ctx).catch(() => 0),
              Promise.resolve(
                supabase
                  .from("sync_schedules")
                  .select("flags, last_inv_run, last_crm_run, last_exp_run")
                  .eq("client_name", c.client_name)
                  .maybeSingle()
              ).catch(() => ({ data: null })),
              Promise.resolve(
                supabase
                  .from("clients")
                  .select("metadata")
                  .eq("id", c.id)
                  .maybeSingle()
              ).catch(() => ({ data: null })),
            ]);
            const freshBridgeState = freshClientRes?.data?.metadata?.sheet_bridge_state || st;
            bridgePendingSync = computeSheetBridgePendingSync_({
              nowMs: Date.now(),
              bridgeState: freshBridgeState,
              latestSourceMs,
              scheduleRow: schedRes?.data || null,
            });
          }

          return {
            clientName: c.client_name,
            bridgeMode,
            driveVersion: liveVer,
            lastSyncedDriveVersion: lastSynced,
            driveInSync,
            bridgePendingSync,
            matched: !st.lastError && totalMismatchCount === 0,
            lastError: String(st.lastError || ""),
            lastSummary: String(st.lastSummary || ""),
            recentConflictCount,
            dashboardMismatchCount: dashDiffs.length,
            cashMismatchCount: cashDiffs.length,
            totalMismatchCount,
            sampleMismatches: [...dashDiffs.slice(0, 6), ...cashDiffs.slice(0, 6)].slice(0, 10),
            ...(pair.pipelineBridgeOverflowJobsCount > 0
              ? {
                  pipelineBridgeOverflowJobsCount: pair.pipelineBridgeOverflowJobsCount,
                  pipelineOverflowAdjustedCellsCount: pair.pipelineOverflowAdjustedCellsCount,
                }
              : {}),
            error: null,
          };
        } catch (clientErr) {
          return {
            clientName: c.client_name,
            bridgeMode,
            driveVersion: "",
            lastSyncedDriveVersion: lastSynced,
            driveInSync: false,
            bridgePendingSync: false,
            matched: false,
            lastError: String(st.lastError || ""),
            lastSummary: String(st.lastSummary || ""),
            recentConflictCount,
            dashboardMismatchCount: 0,
            cashMismatchCount: 0,
            totalMismatchCount: 0,
            sampleMismatches: [],
            error: clientErr.message || "Parity check failed.",
          };
        }
      })
    );
    results.push(...batchRes);
  }

  const errorClientsCount = results.filter((r) => Boolean(r.error || r.lastError)).length;
  const mismatchClientsCount = results.filter((r) => !r.error && r.totalMismatchCount > 0).length;
  const matchedClientsCount = results.filter((r) => !r.error && !r.lastError && r.totalMismatchCount === 0).length;

  return {
    success: true,
    checkedAt: new Date().toISOString(),
    clientsChecked: results.length,
    matchedClientsCount,
    mismatchClientsCount,
    errorClientsCount,
    results,
  };
}
