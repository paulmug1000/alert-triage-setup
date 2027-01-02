import { waitUntil } from "@vercel/functions";
import { redisClient, scanRedisKeys, ensureRedisConnected } from "./redisClient.js";
import { getSheetsClient, extractSheetIdFromUrl, sanitizeFormulaInput } from "./sheetsClient.js";
import {
  queryAlertMemoryTargeted, updateAlertMemoryRow, updateAlertMemoryRowsBatch, appendAlertMemoryRow, appendAlertMemoryRowsBatch,
  ensureAlertMemoryTab, findMemoryRow, buildAlertFingerprint,
  extractCrmComparisonSnapshot, deleteAlertMemoryRows, deleteAlertMemoryEntryByHash,
  updateHandledAlertHash, updateHandledAlertHashesBatch, readHandledAlertHashes
} from "./alertMemory.js";
import { createHash } from "crypto";
import { logPmaActivity } from "./pmaLogger.js";
import { isSupabaseControlPlaneActive, getSupabaseAdmin, fetchAllPagedRows } from "./supabaseClient.js";
import { getSessionUser, resolveLiveSessionUser } from "./authService.js";
import { isUserAuthorizedForClient, canAccessPma, canViewSalariesAndDividends, DEFAULT_AC_SHEET_ID } from "./userPermissions.js";
import {
  matchesClientName,
  ADMIN_ONLY_ALERT_TYPES,
  toSheetDateFormat,
  parseSheetDate,
  KNOWN_PROACTIVE_ALERT_TYPES,
  isPlaceholderInvoice,
  isPlaceholderExpense,
  sanitizeTriageAlertCollectionForNonAdmin_,
  sanitizeClientsWithFlagsForNonAdmin_,
  isRetiredAlertType,
} from "../utils/helpers.js";
import { sanitizeSpreadsheetTerms } from "../utils/sanitizeSpreadsheetTerms.js";
import { getAllClients } from "./workspaces.js";
import { invalidatePrecomputedMemoryCache, getExcludedClientNamesSet, readPrecomputedCache, writePrecomputedCache, bumpPrecomputedCacheVersion } from "./triageEngine.js";
import { hydrateExpenseAlertSourceTypes_, hydrateRevenueMismatchPlaceholderInfo_ } from "./triageShared.js";
import { isFinishedUninvoicedNewJobAlert } from "./utils/proactiveJobAlertSuperseding.js";
import { recordAlertIgnoreFeedback, recordAlertUnignoreFeedback } from "./matchingLearningFeedbackHooks.js";
export { writePrecomputedCache };

export const PRECOMPUTED_KEY = "triage_precomputed";
export const TRIAGE_SESSION_TTL_SECONDS = 3600;
const MAX_SESSION_PRUNE_KEYS = 50;

export function buildActionedSnapshotMeta_(sessionUser, { actionKind = "acknowledged", actionTaken = "Acknowledged" } = {}) {
  return {
    actionedAt: new Date().toISOString(),
    actionedByEmail: String(sessionUser?.email || "").trim(),
    actionedByName: String(sessionUser?.name || "").trim(),
    actionKind: actionKind === "actioned" ? "actioned" : "acknowledged",
    actionTaken: String(actionTaken || "").trim() || (actionKind === "actioned" ? "Actioned" : "Acknowledged"),
  };
}

export function mergeActionedSnapshotJson_(existingDataSnapshot, extraObj = {}, sessionUser = null, opts = {}) {
  let snap = {};
  try {
    if (existingDataSnapshot) {
      const parsed = typeof existingDataSnapshot === "string" ? JSON.parse(existingDataSnapshot) : existingDataSnapshot;
      if (parsed && typeof parsed === "object") snap = parsed;
    }
  } catch (_) { }
  /** @type {Record<string, any>} */
  const merged = {
    ...snap,
    ...(extraObj && typeof extraObj === "object" ? extraObj : {}),
    ...buildActionedSnapshotMeta_(sessionUser, opts),
  };
  delete merged.previousAckInfo;
  if (merged.metadata && typeof merged.metadata === "object" && "previousAckInfo" in merged.metadata) {
    const cleanMeta = { ...merged.metadata };
    delete cleanMeta.previousAckInfo;
    merged.metadata = cleanMeta;
  }
  return JSON.stringify(merged);
}

/**
 * Persists a `triage_alerts:*` session entry with a short bounded TTL so interactive
 * sessions never silently retain megabytes of Redis state for 7 days. Background
 * sweeps set `preserveRemaining: true` so idle sessions are never revived or extended.
 */
export async function writeTriageSessionWithCappedTtl_(
  key,
  payloadStr,
  { maxTtl = TRIAGE_SESSION_TTL_SECONDS, preserveRemaining = false } = {}
) {
  if (!redisClient?.isOpen || !key) return;
  if (preserveRemaining && typeof redisClient.ttl === "function") {
    const rem = await redisClient.ttl(key).catch(() => -1);
    if (rem === -2) return;
    const ex = rem > 0 ? Math.min(Math.max(rem, 60), maxTtl) : maxTtl;
    await redisClient.set(key, payloadStr, { EX: ex });
    return;
  }
  await redisClient.set(key, payloadStr, { EX: maxTtl });
}

/**
 * Schedules non-critical background work via Vercel waitUntil with a short macrotask yield
 * so HTTP responses flush cleanly before heavy background work executes.
 */
export function scheduleWaitUntil_(workFn, delayMs = 50) {
  const runner = (async () => {
    if (delayMs > 0) {
      await new Promise((r) => setTimeout(r, delayMs));
    }
    return await workFn();
  })().catch((err) => {
    console.warn("[scheduleWaitUntil_] background task warning:", err?.message || err);
  });

  try {
    if (typeof waitUntil === "function") {
      waitUntil(runner);
    }
  } catch { }
  return runner;
}

let _precomputedPruneChain = Promise.resolve();

/**
 * Applies precomputed Redis pruning serially so concurrent accepts/ignores/assignments
 * never clobber each other's updates, and bumps the cross-instance cache version key.
 */
function applyPrecomputedPrune_({ targetIds = [], canRemoveClient = null, transformPreFn = null, label = "cache sync" } = {}) {
  if (!redisClient?.isOpen) return Promise.resolve();
  const chained = _precomputedPruneChain
    .catch(() => { })
    .then(async () => {
      try {
        const pre = await readPrecomputedCache({ bypassMemory: true });
        if (!pre) return;
        let modified = false;
        if (Array.isArray(targetIds) && targetIds.length > 0) {
          const { removedCount } = applyAlertRemovalToTriageData(pre, targetIds, canRemoveClient);
          if (removedCount > 0) modified = true;
        }
        if (typeof transformPreFn === "function") {
          const customModified = transformPreFn(pre);
          if (customModified !== false) modified = true;
        }
        if (modified) {
          await writePrecomputedCache(pre);
        }
      } catch (e) {
        console.warn(`Could not sync PRECOMPUTED_KEY in ${label}:`, e.message);
      }
    });
  _precomputedPruneChain = chained;
  return chained;
}

/**
 * Prunes alerts from the shared multi-KB PRECOMPUTED_KEY blob in the background via waitUntil.
 * Serialized sequentially so concurrent accepts/ignores never clobber each other's updates.
 */
export function prunePrecomputedInBackground_(opts = {}) {
  if (!redisClient?.isOpen) return;
  const chained = applyPrecomputedPrune_(opts);
  scheduleWaitUntil_(() => chained, 20);
}

/**
 * Prunes alerts from the shared PRECOMPUTED_KEY blob immediately and waits for Redis write + version bump.
 */
export async function prunePrecomputedNow_(opts = {}) {
  if (!redisClient?.isOpen) return;
  await applyPrecomputedPrune_(opts);
}

export async function handleBustCache(req, res, sheets) {
  const { fingerprintHash, rowNumber, sheetName, automationCommanderSheetId: acId } = req.body;
  if (!acId) return res.status(400).json({ success: false, error: "Missing automationCommanderSheetId" });
  const sessionUser = getSessionUser(req, res);
  if (!req.isSystemAuthorized && (!sessionUser || (!sessionUser.isAdmin && !canAccessPma(sessionUser)))) {
    return res.status(403).json({ success: false, error: "Forbidden" });
  }
  try {
    const memoryRows = await queryAlertMemoryTargeted(
      sheets,
      acId,
      fingerprintHash ? { hashes: [fingerprintHash] } : { status: "cached" }
    );
    let row = null;
    if (fingerprintHash) {
      row = findMemoryRow(memoryRows, fingerprintHash);
    } else if (rowNumber && sheetName) {
      row = memoryRows.find(r => r.status === "cached" && r.cachedOptionsJSON && r.alertSummary?.includes(String(rowNumber)));
    }
    if (!row) return res.status(404).json({ success: false, error: "Alert not found in AlertMemory" });
    if (!req.isSystemAuthorized && sessionUser && !sessionUser.isAdmin && !isUserAuthorizedForClient(sessionUser, row.clientName)) {
      return res.status(403).json({ success: false, error: "Forbidden: Not authorized for this client." });
    }
    await updateAlertMemoryRow(sheets, acId, row.rowIndex, { ...row, cachedOptionsJSON: "" });
    console.log(`  ✅ Cache cleared for row ${row.rowIndex} (${row.fingerprintHash})`);
    return res.status(200).json({ success: true, ...(sessionUser?.isAdmin ? { fingerprintHash: row.fingerprintHash } : {}) });
  } catch (err) {
    return res.status(500).json({ success: false, error: err.message });
  }
}

export async function handleGetAlerts(req, res) {
  const { sessionId } = req.query;
  console.log(`\n🔍 get_alerts request: sessionId=${sessionId}`);
  if (!sessionId) return res.status(400).json({ success: false, error: "Missing sessionId" });
  try {
    const [sessionData, pre, excludedClientNamesSet] = await Promise.all([
      redisClient.get(`triage_alerts:${sessionId}`),
      readPrecomputedCache({ bypassMemory: true }).catch(() => null),
      getExcludedClientNamesSet().catch(() => new Set()),
    ]);
    if (!sessionData) return res.status(404).json({ success: false, error: "Session not found" });
    const parsedSession = JSON.parse(sessionData);

    // Reconcile session alerts against triage_precomputed so any alert resolved via workspace assignment
    // or another tab/device is immediately pruned from this session as well.
    if (pre) {
      try {
        const preActiveIds = new Set();
        for (const a of (pre.alerts || [])) {
          if (a.fingerprintHash) preActiveIds.add(a.fingerprintHash);
          if (a.sheetName && a.rowNumber != null) {
            preActiveIds.add(`${a.clientName || ""}:::${a.sheetName}-${a.rowNumber}`);
          }
        }
        for (const na of (pre.noActionAlerts || [])) {
          if (na.fingerprintHash) preActiveIds.add(na.fingerprintHash);
          if (na.flagType) preActiveIds.add(`${na.clientName}___${na.flagType}`);
        }
        const staleTargetIds = [];
        for (const a of (parsedSession.alerts || [])) {
          const scopedRowKey = a.sheetName && a.rowNumber != null ? `${a.clientName || ""}:::${a.sheetName}-${a.rowNumber}` : "";
          const hasFp = a.fingerprintHash && preActiveIds.has(a.fingerprintHash);
          const hasRow = scopedRowKey && preActiveIds.has(scopedRowKey);
          if (!hasFp && !hasRow) {
            staleTargetIds.push(a.fingerprintHash || scopedRowKey);
          }
        }
        if (staleTargetIds.length > 0) {
          applyAlertRemovalToTriageData(parsedSession, staleTargetIds);
          redisClient.set(`triage_alerts:${sessionId}`, JSON.stringify(parsedSession), { EX: TRIAGE_SESSION_TTL_SECONDS }).catch(() => { });
        }
      } catch (_) { }
    }

    // Reconcile proactive alerts in parsedSession against handledMap
    try {
      const acId = process.env.AUTOMATION_COMMANDER_SHEET_ID || "12B2zv_2GVqFvjCECIPTF-CMzSwTAD3dZU-R5INy0X9M";
      const handledMap = await readHandledAlertHashes(null, acId, false);
      if (parsedSession.proactiveAlerts && parsedSession.proactiveAlerts.length > 0 && handledMap && Object.keys(handledMap).length > 0) {
        const staleProactiveKeys = [];
        for (const pa of parsedSession.proactiveAlerts) {
          const hash = pa.fingerprintHash || createHash("sha256").update(pa.alertKey || "").digest("hex").substring(0, 16);
          const legacyHash = pa.legacyAlertKey ? createHash("sha256").update(pa.legacyAlertKey).digest("hex").substring(0, 16) : null;
          const directStatus = handledMap[hash];
          const status = directStatus || (legacyHash && handledMap[legacyHash] === "ignored" ? "ignored" : null);
          if (status && status !== "cached") {
            if (pa.alertKey) staleProactiveKeys.push(pa.alertKey);
            if (pa.fingerprintHash) staleProactiveKeys.push(pa.fingerprintHash);
            if (hash) staleProactiveKeys.push(hash);
            if (legacyHash) staleProactiveKeys.push(legacyHash);
            if (pa.rowIndex != null) staleProactiveKeys.push(`${pa.clientName || ""}:::row:${pa.rowIndex}`);
          }
        }
        if (staleProactiveKeys.length > 0) {
          applyAlertRemovalToTriageData(parsedSession, staleProactiveKeys);
          redisClient.set(`triage_alerts:${sessionId}`, JSON.stringify(parsedSession), { EX: TRIAGE_SESSION_TTL_SECONDS }).catch(() => { });
        }
      }
    } catch (recErr) {
      console.warn("Could not reconcile proactive alerts in handleGetAlerts:", recErr.message);
    }

    let { alerts, noActionAlerts, proactiveAlerts, clientsWithFlags, resolvedNoActionFlags } = parsedSession;

    if (excludedClientNamesSet && excludedClientNamesSet.size > 0) {
      const keepActiveClient = (item) => !excludedClientNamesSet.has(String(item?.clientName || "").trim().toLowerCase());
      alerts = (alerts || []).filter(keepActiveClient);
      noActionAlerts = (noActionAlerts || []).filter(keepActiveClient);
      proactiveAlerts = (proactiveAlerts || []).filter(keepActiveClient);
      clientsWithFlags = (clientsWithFlags || []).filter(keepActiveClient);
    }
    noActionAlerts = (noActionAlerts || []).filter(na => !isRetiredAlertType(na?.flagType || na?.alertType));
    proactiveAlerts = (proactiveAlerts || []).filter(a => !isFinishedUninvoicedNewJobAlert(a));

    const sessionUser = req._liveSessionUser || (await resolveLiveSessionUser(req, res));
    if (!sessionUser) {
      return res.status(401).json({ success: false, error: "Unauthorized: Active session required" });
    }
    if (!sessionUser.isAdmin) {
      const assignedList = Array.isArray(sessionUser.assignedClients) ? sessionUser.assignedClients : [];
      const allowSalaries = canViewSalariesAndDividends(sessionUser);
      const isAllowedAlert = (a) => {
        const aType = a.alertType || a.flagType || a.type;
        if (!allowSalaries && (aType === "salary_forecast_in_actual_month" || aType === "unlinked_commission_payee" || aType === "commission_payable_on_payment" || (aType === "stale_cash_recon_carryover" && (a.isSensitiveCategory || a.metadata?.isSensitiveCategory || ["salaries_adjustment", "dividends_adjustment"].includes(a.metadata?.targetRowKey))))) return false;
        return assignedList.some(assigned => matchesClientName(assigned, a.clientName)) &&
          !ADMIN_ONLY_ALERT_TYPES.has(aType);
      };
      alerts = (alerts || []).filter(isAllowedAlert);
      noActionAlerts = (noActionAlerts || []).filter(isAllowedAlert);
      proactiveAlerts = (proactiveAlerts || []).filter(isAllowedAlert);
      clientsWithFlags = (clientsWithFlags || []).filter(c => assignedList.some(assigned => matchesClientName(assigned, c.clientName)));
      resolvedNoActionFlags = (resolvedNoActionFlags || []).filter(f => {
        if (typeof f === "string") {
          const sepIdx = f.indexOf("___");
          if (sepIdx !== -1) {
            const clientPrefix = f.slice(0, sepIdx);
            return assignedList.some(assigned => matchesClientName(assigned, clientPrefix));
          }
          return true;
        }
        return assignedList.some(assigned => matchesClientName(assigned, f?.clientName));
      });
    }

    const [hydratedAlerts, hydratedProactiveAlerts] = await Promise.all([
      hydrateExpenseAlertSourceTypes_(alerts || []),
      hydrateRevenueMismatchPlaceholderInfo_(proactiveAlerts || []),
    ]);
    const isAdminAlertsSession = Boolean(
      sessionUser && !sessionUser.isReadOnly && (sessionUser.isAdmin || sessionUser.role === "Admin")
    );
    const outAlerts = isAdminAlertsSession
      ? hydratedAlerts
      : sanitizeTriageAlertCollectionForNonAdmin_(hydratedAlerts);
    const outNoActionAlerts = isAdminAlertsSession
      ? (noActionAlerts || [])
      : sanitizeTriageAlertCollectionForNonAdmin_(noActionAlerts || []);
    const outProactiveAlerts = isAdminAlertsSession
      ? hydratedProactiveAlerts
      : sanitizeTriageAlertCollectionForNonAdmin_(hydratedProactiveAlerts);
    const outClientsWithFlags = isAdminAlertsSession
      ? (clientsWithFlags || [])
      : sanitizeClientsWithFlagsForNonAdmin_(clientsWithFlags || []);

    console.log(`✅ Retrieved ${outAlerts.length} alerts from Redis for session ${sessionId}`);
    return res.status(200).json({
      success: true,
      alerts: outAlerts,
      noActionAlerts: outNoActionAlerts,
      proactiveAlerts: outProactiveAlerts,
      clientsWithFlags: outClientsWithFlags,
      resolvedNoActionFlags: resolvedNoActionFlags || [],
    });
  } catch (err) {
    return res.status(500).json({ success: false, error: err.message });
  }
}

export function buildScopedPrecomputedRemovalTargetIds_(alert, extraIds = []) {
  const ids = [];
  if (alert && typeof alert === "object") {
    const fp = alert.fingerprintHash || "";
    if (fp) ids.push(fp);
    if (alert.id) ids.push(String(alert.id));
    if (alert.alertKey) ids.push(String(alert.alertKey));
    if (alert.legacyAlertKey) ids.push(String(alert.legacyAlertKey));
    if (alert.metadata?.legacyAlertKey) ids.push(String(alert.metadata.legacyAlertKey));
    const cName = String(alert.clientName || "").trim();
    if (cName && alert.sheetName && alert.rowNumber != null) {
      ids.push(`${cName}:::${alert.sheetName}-${alert.rowNumber}`);
      const ft = alert.flagType || alert.type;
      if (ft) ids.push(`${cName}:::${ft}-${alert.sheetName}-${alert.rowNumber}`);
    }
    if (cName && alert.rowIndex != null) {
      ids.push(`${cName}:::row:${alert.rowIndex}`);
    }
  }
  for (const x of extraIds || []) {
    if (x !== undefined && x !== null && String(x).trim() !== "") {
      ids.push(String(x));
    }
  }
  return Array.from(new Set(ids.filter(Boolean)));
}

export function buildClientScopedRemovalCheck_(req, sessionUser, targetClientNames = []) {
  const targetNames = (Array.isArray(targetClientNames) ? targetClientNames : [targetClientNames])
    .map((n) => String(n || "").trim())
    .filter(Boolean);
  return (cName) => {
    if (!cName) return false;
    if (targetNames.length > 0 && !targetNames.some((tc) => matchesClientName(cName, tc))) {
      return false;
    }
    if (req?.isSystemAuthorized || !sessionUser || sessionUser.isAdmin) return true;
    return isUserAuthorizedForClient(sessionUser, cName);
  };
}

export function applyAlertRemovalToTriageData(data, targetIds, allowedClientCheck = null) {
  if (!data) return { removedCount: 0 };
  const targetList = Array.isArray(targetIds) ? targetIds : Array.from(targetIds || []);
  const targetSet = new Set(targetList.map(String));
  const canRemove = (item) => !allowedClientCheck || allowedClientCheck(item?.clientName);

  const removedAlerts = [];
  const keptAlerts = [];
  for (const a of (data.alerts || [])) {
    const sk = a.subjectKey || a.subject_key || "";
    const typeTag = a.flagType || a.alertType || a.type || "";
    const scopedRowKey = `${a.clientName || ""}:::${a.sheetName}-${a.rowNumber}`;
    const scopedFlagRowKey = `${a.clientName || ""}:::${a.flagType || a.type}-${a.sheetName}-${a.rowNumber}`;
    const isTarget = canRemove(a) && (
      targetSet.has(scopedRowKey)
      || targetSet.has(scopedFlagRowKey)
      || (sk && (
        targetSet.has(sk)
        || (typeTag && targetSet.has(`${typeTag}|${sk}`))
        || targetSet.has(`${a.clientName || ""}:::${sk}`)
        || (typeTag && targetSet.has(`${a.clientName || ""}:::${typeTag}|${sk}`))
      ))
      || (a.fingerprintHash && targetSet.has(a.fingerprintHash))
      || (a.id && targetSet.has(a.id))
    );
    if (isTarget) removedAlerts.push(a);
    else keptAlerts.push(a);
  }

  const removedNoAction = [];
  const keptNoAction = [];
  for (const na of (data.noActionAlerts || [])) {
    const sk = na.subjectKey || na.subject_key || "";
    const typeTag = na.flagType || na.alertType || na.type || "";
    const isTarget = canRemove(na) && (
      (na.fingerprintHash && targetSet.has(na.fingerprintHash))
      || (na.id && targetSet.has(na.id))
      || (sk && (
        targetSet.has(sk)
        || (typeTag && targetSet.has(`${typeTag}|${sk}`))
        || targetSet.has(`${na.clientName || ""}:::${sk}`)
        || (typeTag && targetSet.has(`${na.clientName || ""}:::${typeTag}|${sk}`))
      ))
      || targetSet.has(`${na.flagType}-${na.flagDetail || ""}`)
      || targetSet.has(`${na.clientName}___${na.flagType}`)
    );
    if (isTarget) removedNoAction.push(na);
    else keptNoAction.push(na);
  }

  const removedProactive = [];
  const keptProactive = [];
  for (const pa of (data.proactiveAlerts || [])) {
    const sk = pa.subjectKey || pa.subject_key || "";
    const typeTag = pa.alertType || pa.flagType || pa.type || "";
    const isTarget = canRemove(pa) && (
      (pa.id && targetSet.has(pa.id))
      || (sk && (
        targetSet.has(sk)
        || (typeTag && targetSet.has(`${typeTag}|${sk}`))
        || targetSet.has(`${pa.clientName || ""}:::${sk}`)
        || (typeTag && targetSet.has(`${pa.clientName || ""}:::${typeTag}|${sk}`))
      ))
      || (pa.alertKey && targetSet.has(pa.alertKey))
      || (pa.legacyAlertKey && targetSet.has(pa.legacyAlertKey))
      || (pa.metadata?.legacyAlertKey && targetSet.has(pa.metadata.legacyAlertKey))
      || (pa.fingerprintHash && targetSet.has(pa.fingerprintHash))
      || (pa.rowIndex != null && pa.clientName && targetSet.has(`${pa.clientName}:::row:${pa.rowIndex}`))
    );
    if (isTarget) removedProactive.push(pa);
    else keptProactive.push(pa);
  }

  const totalRemoved = removedAlerts.length + removedNoAction.length + removedProactive.length;
  if (totalRemoved === 0) return { removedCount: 0 };

  data.alerts = keptAlerts;
  data.noActionAlerts = keptNoAction;
  data.proactiveAlerts = keptProactive;
  if (data.totalAlerts != null) data.totalAlerts = keptAlerts.length;
  if (data.noActionCount != null) data.noActionCount = keptNoAction.length;

  const resolveFlagKey = (a) => {
    let flagKey = a.flagType || a.alertType || a.type;
    if (flagKey === "invoice") flagKey = "invoiceDashboardDiscr";
    if (flagKey === "expense" || flagKey === "expenseDashboardDiscr") {
      flagKey = a.expenseCategoryType === "passthrough" ? "passThroughDashboardDiscr" : "contractorsDashboardDiscr";
    }
    if (flagKey === "crm") flagKey = a.alertType || "crmPipeAppDiscr";
    return flagKey;
  };

  const removedCountsByClientFlag = {};
  const removedTxIdsByClient = {};
  const removedInvNosByClient = {};
  for (const a of [...removedAlerts, ...removedNoAction]) {
    const cName = a.clientName;
    if (!cName) continue;
    const flagKey = resolveFlagKey(a);
    if (!removedCountsByClientFlag[cName]) removedCountsByClientFlag[cName] = {};
    removedCountsByClientFlag[cName][flagKey] = (removedCountsByClientFlag[cName][flagKey] || 0) + 1;

    const txId = String(a.summary?.transactionId || a.summary?.appId || a.data?.accounting?.[6] || "").trim().replace(/^#/, "");
    if (txId) {
      if (!removedTxIdsByClient[cName]) removedTxIdsByClient[cName] = new Set();
      removedTxIdsByClient[cName].add(txId);
    }
    const invNo = String(a.summary?.invoiceNo || a.data?.accounting?.[5] || "").trim().replace(/^#/, "");
    if (invNo) {
      if (!removedInvNosByClient[cName]) removedInvNosByClient[cName] = new Set();
      removedInvNosByClient[cName].add(invNo);
    }
  }

  if (data.clientsWithFlags) {
    data.clientsWithFlags = data.clientsWithFlags.map(c => {
      const clientRemovals = removedCountsByClientFlag[c.clientName];
      if (!clientRemovals) return c;
      const updatedCounts = { ...(c.alertCounts || {}) };
      const updatedFlags = { ...(c.flags || {}) };
      for (const [fKey, countRemoved] of Object.entries(clientRemovals)) {
        const remainingForFlag = [...keptAlerts, ...keptNoAction].filter(
          item => item.clientName === c.clientName && resolveFlagKey(item) === fKey
        ).length;
        if (remainingForFlag === 0) {
          updatedCounts[fKey] = 0;
          updatedFlags[fKey] = false;
        } else if (updatedCounts[fKey] != null) {
          updatedCounts[fKey] = Math.max(remainingForFlag, updatedCounts[fKey] - countRemoved);
        } else {
          updatedCounts[fKey] = remainingForFlag;
        }
      }
      const txSet = removedTxIdsByClient[c.clientName];
      const invSet = removedInvNosByClient[c.clientName];
      const nextClient = { ...c, alertCounts: updatedCounts, flags: updatedFlags };
      if (txSet && txSet.size > 0) {
        if (Array.isArray(nextClient.activeExpenseIds)) {
          nextClient.activeExpenseIds = nextClient.activeExpenseIds.filter(id => !txSet.has(String(id).replace(/^#/, "")));
        }
        if (Array.isArray(nextClient.activeContractorExpenseIds)) {
          nextClient.activeContractorExpenseIds = nextClient.activeContractorExpenseIds.filter(id => !txSet.has(String(id).replace(/^#/, "")));
        }
        if (Array.isArray(nextClient.activePassThroughExpenseIds)) {
          nextClient.activePassThroughExpenseIds = nextClient.activePassThroughExpenseIds.filter(id => !txSet.has(String(id).replace(/^#/, "")));
        }
      }
      if (invSet && invSet.size > 0 && Array.isArray(nextClient.activeInvoiceIds)) {
        nextClient.activeInvoiceIds = nextClient.activeInvoiceIds.filter(id => !invSet.has(String(id).replace(/^#/, "")));
      }
      return nextClient;
    });
  }

  return { removedCount: totalRemoved };
}

export function restoreAlertToTriageData(data, alert, category) {
  if (!data || !alert) return;
  const isProactive = (category === "proactive" || alert.isProactive) && KNOWN_PROACTIVE_ALERT_TYPES.has(alert.alertType || alert.type);
  const isInfo = category === "informational" || alert.isNoAction;

  const resolveFlagKey = (a) => {
    let flagKey = a.flagType || a.alertType || a.type;
    if (flagKey === "invoice") flagKey = "invoiceDashboardDiscr";
    if (flagKey === "expense" || flagKey === "expenseDashboardDiscr") {
      flagKey = a.expenseCategoryType === "passthrough" ? "passThroughDashboardDiscr" : "contractorsDashboardDiscr";
    }
    if (flagKey === "crm") flagKey = a.alertType || "crmPipeAppDiscr";
    return flagKey;
  };

  const alertMatches = (a, b) => {
    if (a.fingerprintHash && b.fingerprintHash && a.fingerprintHash === b.fingerprintHash) return true;
    if (a.alertKey && b.alertKey && a.alertKey === b.alertKey) return true;
    if (a.sheetName && a.rowNumber != null && b.sheetName && b.rowNumber != null &&
      a.sheetName === b.sheetName && String(a.rowNumber) === String(b.rowNumber)) return true;
    return false;
  };

  if (isProactive) {
    if (!data.proactiveAlerts) data.proactiveAlerts = [];
    const exists = data.proactiveAlerts.some(a => alertMatches(a, alert));
    if (!exists) {
      data.proactiveAlerts.unshift(alert);
    }
  } else if (isInfo) {
    if (!data.noActionAlerts) data.noActionAlerts = [];
    const exists = data.noActionAlerts.some(a => alertMatches(a, alert));
    if (!exists) {
      data.noActionAlerts.unshift(alert);
    }
  } else {
    if (!data.alerts) data.alerts = [];
    const exists = data.alerts.some(a => alertMatches(a, alert));
    if (!exists) {
      data.alerts.unshift(alert);
    }
  }

  if (data.totalAlerts != null && data.alerts) data.totalAlerts = data.alerts.length;
  if (data.noActionCount != null && data.noActionAlerts) data.noActionCount = data.noActionAlerts.length;

  if (!isProactive && alert.clientName && data.clientsWithFlags) {
    const flagKey = resolveFlagKey(alert);
    const clientIdx = data.clientsWithFlags.findIndex(c => matchesClientName(c.clientName, alert.clientName));
    if (clientIdx !== -1) {
      const c = data.clientsWithFlags[clientIdx];
      const updatedCounts = { ...(c.alertCounts || {}) };
      const updatedFlags = { ...(c.flags || {}) };
      if (flagKey) {
        updatedCounts[flagKey] = (updatedCounts[flagKey] || 0) + 1;
        updatedFlags[flagKey] = true;
      }
      data.clientsWithFlags[clientIdx] = { ...c, alertCounts: updatedCounts, flags: updatedFlags };
    } else {
      data.clientsWithFlags.push({
        clientName: alert.clientName,
        flags: flagKey ? { [flagKey]: true } : {},
        alertCounts: flagKey ? { [flagKey]: 1 } : {},
        activeExpenseIds: [],
        activeInvoiceIds: [],
      });
    }
  }
}

export async function restoreAlertToCacheAndSession(alert, category, sessionId) {
  try {
    if (sessionId && redisClient?.isOpen) {
      const sessionData = await redisClient.get(`triage_alerts:${sessionId}`);
      if (sessionData) {
        const parsed = JSON.parse(sessionData);
        restoreAlertToTriageData(parsed, alert, category);
        await redisClient.set(`triage_alerts:${sessionId}`, JSON.stringify(parsed), { EX: TRIAGE_SESSION_TTL_SECONDS });
      }
    }
    if (redisClient?.isOpen) {
      invalidatePrecomputedMemoryCache();
      scheduleWaitUntil_(async () => {
        await applyPrecomputedPrune_({
          transformPreFn: (pre) => {
            restoreAlertToTriageData(pre, alert, category);
            return true;
          },
          label: "restoreAlertToCacheAndSession",
        });
      });
    }
  } catch (err) {
    console.warn("restoreAlertToCacheAndSession error:", err.message);
  }
}

function matchMemoryInvoiceRow_(r, cleanInvNos) {
  let snapObj = {};
  try { snapObj = r.dataSnapshot ? JSON.parse(r.dataSnapshot) : {}; } catch { }
  const payloadInv = String(
    snapObj?.summary?.invoiceNo ||
    snapObj?.data?.accounting?.[5] ||
    snapObj?.data?.accounting?.[10] ||
    snapObj?.data?.accounting?.[1] ||
    snapObj?.data?.accounting?.[0] ||
    ""
  ).trim().replace(/^#/, "").toLowerCase();
  if (payloadInv && cleanInvNos.has(payloadInv)) {
    return { matched: true, snapObj };
  }
  const sumStr = String(r.alertSummary || snapObj?.summary?.summary || "").trim().toLowerCase();
  for (const invNo of cleanInvNos) {
    if (sumStr.startsWith(`invoice ${invNo} `) || sumStr.includes(`invoice ${invNo} •`)) {
      return { matched: true, snapObj };
    }
  }
  return { matched: false, snapObj };
}

/**
 * Reopens previously-accepted missing-invoice or missing-expense discrepancy alerts (only those with
 * status === "accepted" and no ignoreReason) when a real invoice or expense is removed/unassigned
 * from all Confirmed jobs/Outgoings in PMA, setting them to "auto_resolved" so the next triage sweep
 * or live alert view revives them cleanly if still unassigned.
 */
export async function reopenUnassignedAlertsInMemory(sheets, {
  acSheetId = DEFAULT_AC_SHEET_ID,
  clientName = "",
  clientSheetId = "",
  invoiceNos = [],
  expenseIds = [],
  confirmedRows = null,
} = {}) {
  try {
    const rawInvNos = (Array.isArray(invoiceNos) ? invoiceNos : [invoiceNos])
      .map((no) => String(no || "").trim().replace(/^#/, "").toLowerCase())
      .filter(Boolean);
    const rawExpIds = (Array.isArray(expenseIds) ? expenseIds : [expenseIds])
      .map((id) => String(id || "").trim().replace(/^#/, ""))
      .filter(Boolean);
    if (rawInvNos.length === 0 && rawExpIds.length === 0) return;

    const targetAcId = acSheetId || DEFAULT_AC_SHEET_ID;
    const supabaseActive = await isSupabaseControlPlaneActive();
    if (!(sheets || supabaseActive) || !targetAcId) return;

    const stillAssignedInvs = new Set();
    const stillAssignedExps = new Set();

    let checkedRelational = false;
    if (supabaseActive && (clientName || clientSheetId)) {
      try {
        const { resolveSupabaseSheetContext } = await import("./masterEngineService.js");
        const sbCtx = await resolveSupabaseSheetContext({
          ...(clientName ? { clientName } : {}),
          ...(clientSheetId ? { spreadsheetId: clientSheetId } : {}),
        }).catch(() => null);
        const sb = sbCtx?.clientId && sbCtx.clientMode === "supabase" ? getSupabaseAdmin() : null;
        if (sb) {
          checkedRelational = true;
          const { data: confJobs } = await fetchAllPagedRows(() =>
            sb
              .from("pulse_jobs")
              .select("id")
              .eq("client_id", sbCtx.clientId)
              .eq("tab_type", "confirmed")
              .order("id", { ascending: true })
          );
          const confJobIds = new Set((confJobs || []).map((j) => j.id));

          if (rawInvNos.length > 0 && confJobIds.size > 0) {
            const targetInvSet = new Set(rawInvNos);
            const { data: invRows } = await fetchAllPagedRows(() =>
              sb
                .from("pulse_job_invoices")
                .select("job_id, invoice_ref, status")
                .eq("client_id", sbCtx.clientId)
                .neq("invoice_ref", "")
                .order("id", { ascending: true })
            );
            for (const row of invRows || []) {
              if (!confJobIds.has(row.job_id)) continue;
              const rawRef = String(row.invoice_ref || "").trim();
              if (!rawRef || isPlaceholderInvoice(rawRef, row.status || "")) continue;
              const normRef = rawRef.replace(/^#/, "").toLowerCase();
              if (targetInvSet.has(normRef)) stillAssignedInvs.add(normRef);
            }
          }

          if (rawExpIds.length > 0) {
            const targetExpLowerSet = new Set(rawExpIds.map((id) => id.toLowerCase()));
            const [jobExpRes, contrRes] = await Promise.all([
              confJobIds.size > 0
                ? fetchAllPagedRows(() =>
                    sb
                      .from("pulse_job_expenses")
                      .select("job_id, external_app_id, description, status")
                      .eq("client_id", sbCtx.clientId)
                      .neq("external_app_id", "")
                      .order("id", { ascending: true })
                  )
                : Promise.resolve({ data: [] }),
              fetchAllPagedRows(() =>
                sb
                  .from("pulse_contractor_entries")
                  .select("external_app_id, description, status")
                  .eq("client_id", sbCtx.clientId)
                  .neq("external_app_id", "")
                  .order("id", { ascending: true })
              ),
            ]);
            for (const row of jobExpRes?.data || []) {
              if (!confJobIds.has(row.job_id)) continue;
              const rawId = String(row.external_app_id || "").trim();
              if (!rawId || isPlaceholderExpense(rawId, row.description || "", row.status || "")) continue;
              const normLower = rawId.replace(/^#/, "").toLowerCase();
              if (targetExpLowerSet.has(normLower)) stillAssignedExps.add(normLower);
            }
            for (const row of contrRes?.data || []) {
              const rawId = String(row.external_app_id || "").trim();
              if (!rawId || isPlaceholderExpense(rawId, row.description || "", row.status || "")) continue;
              const normLower = rawId.replace(/^#/, "").toLowerCase();
              if (targetExpLowerSet.has(normLower)) stillAssignedExps.add(normLower);
            }
          }
        }
      } catch (relErr) {
        checkedRelational = false;
        console.warn("reopenUnassignedAlertsInMemory relational check fallback:", relErr?.message || relErr);
      }
    }

    if (!checkedRelational) {
      let rowsToCheck = Array.isArray(confirmedRows) ? confirmedRows : null;
      if (!rowsToCheck && sheets && clientSheetId) {
        const resp = await sheets.spreadsheets.values.get({
          spreadsheetId: clientSheetId,
          range: "Confirmed!A1:CR5000",
          valueRenderOption: "UNFORMATTED_VALUE",
        }).catch(() => null);
        rowsToCheck = resp?.data?.values || null;
      }

      if (Array.isArray(rowsToCheck)) {
        const targetInvSet = new Set(rawInvNos);
        const targetExpLowerSet = new Set(rawExpIds.map((id) => id.toLowerCase()));
        for (let i = 1; i < rowsToCheck.length; i++) {
          const r = rowsToCheck[i] || [];
          if (targetInvSet.size > 0) {
            for (const refIdx of [42, 49, 56]) {
              const refClean = String(r[refIdx] || "").trim().replace(/^#/, "").toLowerCase();
              if (refClean && targetInvSet.has(refClean)) {
                stillAssignedInvs.add(refClean);
              }
            }
          }
          if (targetExpLowerSet.size > 0) {
            for (const idIdx of [81, 88, 95]) {
              const idClean = String(r[idIdx] || "").trim().replace(/^#/, "").toLowerCase();
              if (idClean && targetExpLowerSet.has(idClean)) {
                stillAssignedExps.add(idClean);
              }
            }
          }
        }
      }
    }

    const cleanInvNos = new Set(rawInvNos.filter((n) => !stillAssignedInvs.has(n)));
    const cleanExpIds = new Set(rawExpIds.filter((id) => !stillAssignedExps.has(id.toLowerCase())));
    if (cleanInvNos.size === 0 && cleanExpIds.size === 0) return;

    if (clientName) {
      await import("./workspacesShared.js")
        .then(({ removeAssignedExpensesFromState_ }) =>
          removeAssignedExpensesFromState_({
            clientName,
            appIds: [...cleanExpIds, ...cleanInvNos],
            automationCommanderSheetId: targetAcId,
          })
        )
        .catch(() => { });
    }

    const cleanExpIdsLower = new Set([...cleanExpIds].map((id) => id.toLowerCase()));
    const alertTypes = [
      ...(cleanInvNos.size > 0 ? ["invoiceDashboardDiscr", "invoice"] : []),
      ...(cleanExpIds.size > 0 ? ["contractorsDashboardDiscr", "passThroughDashboardDiscr", "expenseDashboardDiscr", "expense"] : []),
    ];
    const memoryRows = await queryAlertMemoryTargeted(sheets, targetAcId, {
      ...(clientName ? { clientName } : {}),
      alertTypes,
      statuses: ["accepted"],
    });
    const nowIso = new Date().toISOString();
    const batchUpdates = [];

    for (const r of (memoryRows || [])) {
      if (r.status !== "accepted" || String(r.ignoreReason || "").trim()) continue;
      if (clientName && !matchesClientName(r.clientName, clientName)) continue;

      const aType = String(r.alertType || "").trim();
      const isInvAlert = ["invoiceDashboardDiscr", "invoice"].includes(aType);
      const isExpAlert = ["contractorsDashboardDiscr", "passThroughDashboardDiscr", "expenseDashboardDiscr", "expense"].includes(aType);

      let matched = false;
      if (isInvAlert && cleanInvNos.size > 0) {
        matched = matchMemoryInvoiceRow_(r, cleanInvNos).matched;
      } else if (isExpAlert && cleanExpIdsLower.size > 0) {
        const { payloadTx } = extractMemoryExpenseId_(r);
        if (payloadTx && cleanExpIdsLower.has(payloadTx.toLowerCase())) {
          matched = true;
        }
      }
      if (!matched) continue;

      batchUpdates.push({
        rowIndex: r.rowIndex,
        updates: { ...r, status: "auto_resolved", lastSeen: nowIso },
      });
    }

    if (batchUpdates.length > 0) {
      await updateAlertMemoryRowsBatch(sheets, targetAcId, batchUpdates);
      invalidatePrecomputedMemoryCache();
      await bumpPrecomputedCacheVersion().catch(() => { });
      console.log(`  🔄 Reopened ${batchUpdates.length} unassigned alert(s) in AlertMemory for ${clientName}`);
    }
    scheduleWaitUntil_(async () => {
      const { mirrorReopenUnassignedToPulseAlerts } = await import("./relationalAlertsService.js");
      await mirrorReopenUnassignedToPulseAlerts({
        clientName,
        invoiceNos: [...cleanInvNos],
        expenseIds: [...cleanExpIds],
      });
    }, 0);
  } catch (err) {
    console.warn("reopenUnassignedAlertsInMemory error:", err?.message || err);
  }
}

export async function reopenUnassignedInvoiceAlertsInMemory(sheets, opts = {}) {
  return reopenUnassignedAlertsInMemory(sheets, opts);
}

function extractMemoryExpenseId_(r) {
  let snapObj = {};
  try { snapObj = r.dataSnapshot ? JSON.parse(r.dataSnapshot) : {}; } catch { }
  const payloadTx = String(
    snapObj?.summary?.transactionId ||
    snapObj?.summary?.appId ||
    snapObj?.data?.accounting?.[6] ||
    snapObj?.data?.accounting?.[10] ||
    snapObj?.data?.accounting?.[11] ||
    snapObj?.data?.accounting?.[0] ||
    ""
  ).trim().replace(/^#/, "");
  return { payloadTx, snapObj };
}

async function pruneSessionTriageCaches_(targetAlertIds, { activeSessionId = null, clientName = "" } = {}) {
  if (!redisClient?.isOpen || !targetAlertIds || targetAlertIds.size === 0) return;
  try {
    const activeKey = activeSessionId ? `triage_alerts:${activeSessionId}` : "";
    const allSessionKeys = await scanRedisKeys("triage_alerts:*");
    const otherKeys = allSessionKeys
      .filter((k) => k && k !== activeKey)
      .slice(0, MAX_SESSION_PRUNE_KEYS);
    const allowedCheck = clientName ? (c) => matchesClientName(c, clientName) : null;
    for (let i = 0; i < otherKeys.length; i += 10) {
      const chunk = otherKeys.slice(i, i + 10);
      await Promise.all(
        chunk.map(async (sKey) => {
          try {
            const sData = await redisClient.get(sKey);
            if (!sData) return;
            const parsed = JSON.parse(sData);
            const { removedCount } = applyAlertRemovalToTriageData(parsed, targetAlertIds, allowedCheck);
            if (removedCount > 0) {
              await writeTriageSessionWithCappedTtl_(sKey, JSON.stringify(parsed), {
                preserveRemaining: true,
              });
            }
          } catch { }
        })
      );
    }
  } catch (err) {
    console.warn("pruneSessionTriageCaches_ warning:", err?.message || err);
  }
}

/**
 * Resolves any active missing-expense or missing-invoice alerts in AlertMemory,
 * triage_precomputed, and triage_alerts:{sessionId} when an expense or invoice
 * is assigned directly from the Contractors, Pass-through costs, or Invoices workspaces,
 * or matched/placed by native background automation.
 */
export async function resolveAssignedAlertsInMemoryAndCache(sheets, {
  acSheetId = DEFAULT_AC_SHEET_ID,
  clientName = "",
  expenseIds = [],
  invoiceNos = [],
  sessionId = null,
  resolvedStatus = "accepted",
} = {}) {
  try {
    const cleanExpIds = new Set(
      (Array.isArray(expenseIds) ? expenseIds : [expenseIds])
        .map(id => String(id || "").trim().replace(/^#/, ""))
        .filter(Boolean)
    );
    const cleanInvNos = new Set(
      (Array.isArray(invoiceNos) ? invoiceNos : [invoiceNos])
        .map(no => String(no || "").trim().replace(/^#/, "").toLowerCase())
        .filter(Boolean)
    );
    if (cleanExpIds.size === 0 && cleanInvNos.size === 0) return;

    const safeStatus = resolvedStatus === "auto_resolved" ? "auto_resolved" : "accepted";
    const targetAlertIds = new Set();
    const targetAcId = acSheetId || DEFAULT_AC_SHEET_ID;
    const supabaseActive = await isSupabaseControlPlaneActive();

    if ((sheets || supabaseActive) && targetAcId) {
      try {
        const targetTypes = [
          ...(cleanExpIds.size > 0 ? ["contractorsDashboardDiscr", "passThroughDashboardDiscr", "expenseDashboardDiscr", "expense"] : []),
          ...(cleanInvNos.size > 0 ? ["invoiceDashboardDiscr", "invoice"] : []),
        ];
        const memoryRows = await queryAlertMemoryTargeted(sheets, targetAcId, {
          ...(clientName ? { clientName } : {}),
          alertTypes: targetTypes,
          statuses: ["cached", "pending_automation"],
        });
        const nowIso = new Date().toISOString();
        const batchUpdates = [];

        for (const r of (memoryRows || [])) {
          if (r.status !== "cached" && r.status !== "pending_automation") continue;
          if (clientName && !matchesClientName(r.clientName, clientName)) continue;

          const aType = String(r.alertType || "").trim();
          const isExpAlert = ["contractorsDashboardDiscr", "passThroughDashboardDiscr", "expenseDashboardDiscr", "expense"].includes(aType);
          const isInvAlert = ["invoiceDashboardDiscr", "invoice"].includes(aType);
          if (!isExpAlert && !isInvAlert) continue;

          let snapObj = {};
          let matched = false;
          if (isExpAlert && cleanExpIds.size > 0) {
            const expMatch = extractMemoryExpenseId_(r);
            snapObj = expMatch.snapObj;
            if (expMatch.payloadTx && cleanExpIds.has(expMatch.payloadTx)) {
              matched = true;
            }
          } else if (isInvAlert && cleanInvNos.size > 0) {
            const invMatch = matchMemoryInvoiceRow_(r, cleanInvNos);
            matched = invMatch.matched;
            snapObj = invMatch.snapObj;
          }

          if (matched) {
            if (r.fingerprintHash) targetAlertIds.add(r.fingerprintHash);
            if (snapObj?.sheetName && snapObj?.rowNumber != null) {
              targetAlertIds.add(`${snapObj.sheetName}-${snapObj.rowNumber}`);
            }
            batchUpdates.push({
              rowIndex: r.rowIndex,
              updates: { ...r, status: safeStatus, lastSeen: nowIso }
            });
          }
        }

        if (batchUpdates.length > 0) {
          await updateAlertMemoryRowsBatch(sheets, targetAcId, batchUpdates);
          console.log(`  ✅ Marked ${batchUpdates.length} assigned alert(s) as ${safeStatus} in AlertMemory for ${clientName}`);
        }
      } catch (memErr) {
        console.warn("resolveAssignedAlertsInMemoryAndCache AlertMemory update failed:", memErr.message);
      }
    }

    const collectMatchingAlertIdsFromData = (data) => {
      if (!data?.alerts) return;
      for (const a of data.alerts) {
        if (clientName && !matchesClientName(a.clientName, clientName)) continue;
        const txId = String(a.summary?.transactionId || a.summary?.appId || a.data?.accounting?.[6] || "").trim().replace(/^#/, "");
        const invNo = String(a.summary?.invoiceNo || a.data?.accounting?.[5] || "").trim().replace(/^#/, "").toLowerCase();
        if ((txId && cleanExpIds.has(txId)) || (invNo && cleanInvNos.has(invNo))) {
          if (a.fingerprintHash) targetAlertIds.add(a.fingerprintHash);
          if (a.sheetName && a.rowNumber != null) targetAlertIds.add(`${a.sheetName}-${a.rowNumber}`);
        }
      }
    };

    await ensureRedisConnected(1000).catch(() => false);
    if (redisClient?.isOpen) {
      if (sessionId) {
        try {
          const sessRaw = await redisClient.get(`triage_alerts:${sessionId}`);
          if (sessRaw) {
            const sess = JSON.parse(sessRaw);
            collectMatchingAlertIdsFromData(sess);
            if (targetAlertIds.size > 0) {
              const { removedCount } = applyAlertRemovalToTriageData(sess, targetAlertIds);
              if (removedCount > 0) {
                await redisClient.set(`triage_alerts:${sessionId}`, JSON.stringify(sess), { EX: TRIAGE_SESSION_TTL_SECONDS });
              }
            }
          }
        } catch (sessErr) {
          console.warn("resolveAssignedAlertsInMemoryAndCache session update failed:", sessErr.message);
        }
      }

      invalidatePrecomputedMemoryCache();
      await prunePrecomputedNow_({
        label: "resolveAssignedAlertsInMemoryAndCache",
        transformPreFn: (pre) => {
          collectMatchingAlertIdsFromData(pre);
          if (targetAlertIds.size === 0) return false;
          const { removedCount } = applyAlertRemovalToTriageData(pre, targetAlertIds);
          return removedCount > 0;
        },
      });
      if (targetAlertIds.size > 0) {
        const idsSnapshot = new Set(targetAlertIds);
        scheduleWaitUntil_(() =>
          pruneSessionTriageCaches_(idsSnapshot, {
            activeSessionId: sessionId,
            clientName,
          })
        );
      }
    }
  } catch (err) {
    console.warn("resolveAssignedAlertsInMemoryAndCache error:", err.message);
  }
}

/**
 * Reconciles stale cached/pending discrepancy alerts in AlertMemory & Redis caches after a
 * native invoice or expense comparison recompute, auto-resolving any active alert whose
 * invoice number or expense transaction ID is no longer present in the fresh discrepancy set.
 */
export async function reconcileResolvedDiscrepancyAlertsInMemoryAndCache(sheets, {
  acSheetId = DEFAULT_AC_SHEET_ID,
  clientName = "",
  activeInvoiceDiscrNos = null,
  activeExpenseDiscrIds = null,
} = {}) {
  try {
    if (!clientName) return;
    const checkInv = activeInvoiceDiscrNos instanceof Set;
    const checkExp = activeExpenseDiscrIds instanceof Set;
    if (!checkInv && !checkExp) return;

    const targetAcId = acSheetId || DEFAULT_AC_SHEET_ID;
    const supabaseActive = await isSupabaseControlPlaneActive();
    if (!(sheets || supabaseActive) || !targetAcId) return;

    const targetTypes = [
      ...(checkInv ? ["invoiceDashboardDiscr", "invoice"] : []),
      ...(checkExp ? ["contractorsDashboardDiscr", "passThroughDashboardDiscr", "expenseDashboardDiscr", "expense"] : []),
    ];
    const memoryRows = await queryAlertMemoryTargeted(sheets, targetAcId, {
      clientName,
      alertTypes: targetTypes,
      statuses: ["cached", "pending_automation"],
    });

    const nowIso = new Date().toISOString();
    const batchUpdates = [];
    const targetAlertIds = new Set();

    for (const r of (memoryRows || [])) {
      if (r.status !== "cached" && r.status !== "pending_automation") continue;
      if (!matchesClientName(r.clientName, clientName)) continue;

      const aType = String(r.alertType || "").trim();
      const isInvAlert = ["invoiceDashboardDiscr", "invoice"].includes(aType);
      const isExpAlert = ["contractorsDashboardDiscr", "passThroughDashboardDiscr", "expenseDashboardDiscr", "expense"].includes(aType);

      let shouldResolve = false;
      let snapObj = {};
      if (isInvAlert && checkInv) {
        try { snapObj = r.dataSnapshot ? JSON.parse(r.dataSnapshot) : {}; } catch { }
        const invKey = String(
          snapObj?.summary?.invoiceNo ||
          snapObj?.data?.accounting?.[5] ||
          snapObj?.data?.accounting?.[10] ||
          snapObj?.data?.accounting?.[1] ||
          snapObj?.data?.accounting?.[0] ||
          ""
        ).trim().replace(/^#/, "").toLowerCase();
        if (invKey && !activeInvoiceDiscrNos.has(invKey)) {
          shouldResolve = true;
        }
      } else if (isExpAlert && checkExp) {
        const expMatch = extractMemoryExpenseId_(r);
        snapObj = expMatch.snapObj;
        if (expMatch.payloadTx && !activeExpenseDiscrIds.has(expMatch.payloadTx)) {
          shouldResolve = true;
        }
      }

      if (shouldResolve) {
        if (r.fingerprintHash) targetAlertIds.add(r.fingerprintHash);
        if (snapObj?.sheetName && snapObj?.rowNumber != null) {
          targetAlertIds.add(`${snapObj.sheetName}-${snapObj.rowNumber}`);
        }
        batchUpdates.push({
          rowIndex: r.rowIndex,
          updates: { ...r, status: "auto_resolved", lastSeen: nowIso },
        });
      }
    }

    if (batchUpdates.length > 0) {
      await updateAlertMemoryRowsBatch(sheets, targetAcId, batchUpdates);
      console.log(`  🧹 Auto-resolved ${batchUpdates.length} cleared discrepancy alert(s) in AlertMemory for ${clientName}`);

      await ensureRedisConnected(1000).catch(() => false);
      if (redisClient?.isOpen && targetAlertIds.size > 0) {
        invalidatePrecomputedMemoryCache();
        await prunePrecomputedNow_({
          label: "reconcileResolvedDiscrepancyAlertsInMemoryAndCache",
          targetIds: targetAlertIds,
          canRemoveClient: (c) => matchesClientName(c, clientName),
        });
        const idsSnapshot = new Set(targetAlertIds);
        scheduleWaitUntil_(() => pruneSessionTriageCaches_(idsSnapshot, { clientName }));
      }
    }
  } catch (err) {
    console.warn("reconcileResolvedDiscrepancyAlertsInMemoryAndCache error:", err?.message || err);
  }
}

export async function handleRemoveAlert(req, res) {
  const { sessionId, alertId, alertIds, clientName: explicitClientName = "" } = req.body;
  const rawTargetIds = Array.isArray(alertIds) ? alertIds : (alertId ? [alertId] : []);
  if (!sessionId || !rawTargetIds.length) return res.status(400).json({ success: false, error: "Missing sessionId or alertId(s)" });
  const targetClientName = String(explicitClientName || "").trim();
  const targetIds = rawTargetIds.map((rawId) => {
    const s = String(rawId || "");
    if (targetClientName && !s.includes(":::") && /^[A-Za-z]+-\d+$/.test(s)) {
      return `${targetClientName}:::${s}`;
    }
    return s;
  });
  const sessionUser = getSessionUser(req);
  const allowedClientCheck = buildClientScopedRemovalCheck_(req, sessionUser, targetClientName ? [targetClientName] : []);
  try {
    const sessionData = await redisClient.get(`triage_alerts:${sessionId}`);
    if (!sessionData) return res.status(200).json({ success: true, notFound: true });
    const parsed = JSON.parse(sessionData);

    const { removedCount } = applyAlertRemovalToTriageData(parsed, targetIds, allowedClientCheck);
    await redisClient.set(`triage_alerts:${sessionId}`, JSON.stringify(parsed), { EX: TRIAGE_SESSION_TTL_SECONDS });
    invalidatePrecomputedMemoryCache();

    prunePrecomputedInBackground_({
      targetIds,
      canRemoveClient: allowedClientCheck,
      label: "handleRemoveAlert",
    });

    return res.status(200).json({ success: true, removed: removedCount });
  } catch (err) {
    return res.status(500).json({ success: false, error: err.message });
  }
}

export async function handleUpdateSessionFlags(req, res) {
  const { sessionId, clientName, clearedFlagKeys } = req.body;
  if (!sessionId || !clientName || !clearedFlagKeys) return res.status(400).json({ success: false, error: "Missing required fields" });
  try {
    const keysToZero = new Set(clearedFlagKeys);
    const sessionData = await redisClient.get(`triage_alerts:${sessionId}`);
    if (sessionData) {
      const parsed = JSON.parse(sessionData);
      parsed.alerts = parsed.alerts.filter(a => { if (a.clientName !== clientName) return true; return !keysToZero.has(a.flagType || a.type); });
      if (parsed.noActionAlerts) {
        parsed.noActionAlerts = parsed.noActionAlerts.filter(na => {
          if (na.clientName && na.clientName !== clientName) return true;
          const targetClientId = (parsed.clientsWithFlags || []).find(c => c.clientName === clientName)?.masterSheetId;
          if (!na.clientName && na.clientId !== targetClientId) return true;
          return !keysToZero.has(na.flagType);
        });
      }
      if (parsed.clientsWithFlags) {
        parsed.clientsWithFlags = parsed.clientsWithFlags.map(c => {
          if (c.clientName !== clientName) return c;
          const updatedFlags = { ...c.flags };
          keysToZero.forEach(k => { updatedFlags[k] = false; });
          return { ...c, flags: updatedFlags };
        });
      }
      await redisClient.set(`triage_alerts:${sessionId}`, JSON.stringify(parsed), { EX: 3600 });
    }
    invalidatePrecomputedMemoryCache();
    prunePrecomputedInBackground_({
      label: "handleUpdateSessionFlags",
      transformPreFn: (parsed) => {
        parsed.alerts = (parsed.alerts || []).filter(a => { if (a.clientName !== clientName) return true; return !keysToZero.has(a.flagType || a.type); });
        if (parsed.noActionAlerts) {
          parsed.noActionAlerts = parsed.noActionAlerts.filter(na => {
            if (na.clientName && na.clientName !== clientName) return true;
            const precompTargetClientId = (parsed.clientsWithFlags || []).find(c => c.clientName === clientName)?.masterSheetId;
            if (!na.clientName && na.clientId !== precompTargetClientId) return true;
            return !keysToZero.has(na.flagType);
          });
        }
        if (parsed.clientsWithFlags) {
          parsed.clientsWithFlags = parsed.clientsWithFlags.map(c => {
            if (c.clientName !== clientName) return c;
            const updatedFlags = { ...c.flags };
            keysToZero.forEach(k => { updatedFlags[k] = false; });
            return { ...c, flags: updatedFlags };
          });
        }
        parsed.totalAlerts = (parsed.alerts || []).length;
        parsed.noActionCount = (parsed.noActionAlerts || []).length;
        if (parsed.noActionAnalysisResults) {
          const richFlags = ["crmCopiedConfChecked", "crmCopiedConfUnchecked", "crmCopiedConfDelete", "retainerInvoicesCreated", "retainerInvoicesDeleted", "invoiceStaleUnsentChanges"];
          richFlags.forEach(flagType => { if (keysToZero.has(flagType)) delete parsed.noActionAnalysisResults[`${clientName}___${flagType}`]; });
        }
        return true;
      },
    });
    return res.status(200).json({ success: true });
  } catch (err) {
    return res.status(500).json({ success: false, error: err.message });
  }
}

const getMemoryRowIdentity_ = (r) =>
  r?.fingerprintHash
    ? `fp:${r.fingerprintHash}`
    : (r?.rowIndex !== null && r?.rowIndex !== undefined ? `row:${r.rowIndex}` : null);

export async function handleResolveNoActionFlag(req, res, sheets) {
  const { sessionId, clientName, flagType, fingerprintHash, preserveTaskStatus, automationCommanderSheetId: acIdResolve } = req.body;
  if (!sessionId || !clientName || !flagType) return res.status(400).json({ success: false, error: "Missing required fields" });
  const sessionUser = getSessionUser(req, res);
  try {
    const targetIds = fingerprintHash ? [fingerprintHash] : [`${clientName}___${flagType}`];
    const canRemoveFlagClient = (cName) => !cName || matchesClientName(cName, clientName);

    const sessionData = await redisClient.get(`triage_alerts:${sessionId}`);
    if (!sessionData) return res.status(200).json({ success: true, notFound: true });
    const parsed = JSON.parse(sessionData);
    if (!parsed.resolvedNoActionFlags) parsed.resolvedNoActionFlags = [];
    const resolvedId = fingerprintHash || flagType;
    const key = `${clientName}___${resolvedId}`;
    if (!parsed.resolvedNoActionFlags.includes(key)) parsed.resolvedNoActionFlags.push(key);
    applyAlertRemovalToTriageData(parsed, targetIds, canRemoveFlagClient);
    await redisClient.set(`triage_alerts:${sessionId}`, JSON.stringify(parsed), { EX: TRIAGE_SESSION_TTL_SECONDS });
    invalidatePrecomputedMemoryCache();

    prunePrecomputedInBackground_({
      targetIds,
      canRemoveClient: canRemoveFlagClient,
      label: "handleResolveNoActionFlag",
    });

    if (acIdResolve) {
      try {
        const acIdClean = extractSheetIdFromUrl(acIdResolve) || acIdResolve;
        const [memoryRows, handledMap] = await Promise.all([
          queryAlertMemoryTargeted(sheets, acIdClean, {
            hashes: fingerprintHash ? [fingerprintHash] : [],
            clientName,
            alertType: flagType,
            statuses: ["cached", "pending_automation"],
          }),
          readHandledAlertHashes(sheets, acIdClean, false),
        ]);
        const toAccept = memoryRows.filter(r => {
          if (r.clientName !== clientName || r.alertType !== flagType || (r.status !== "cached" && r.status !== "pending_automation")) return false;
          if (preserveTaskStatus && (r.status === "task" || (r.fingerprintHash && handledMap?.[r.fingerprintHash] === "task"))) return false;
          if (fingerprintHash) return r.fingerprintHash === fingerprintHash;
          return true;
        });
        const validUpdates = toAccept
          .filter(row => !(preserveTaskStatus && row.fingerprintHash && handledMap?.[row.fingerprintHash] === "task"))
          .map(row => ({
            rowIndex: row.rowIndex,
            updates: {
              ...row,
              status: "accepted",
              dataSnapshot: mergeActionedSnapshotJson_(row.dataSnapshot, {}, sessionUser, { actionKind: "acknowledged", actionTaken: "Acknowledged" }),
            },
          }));
        if (validUpdates.length > 0) {
          await updateAlertMemoryRowsBatch(sheets, acIdClean, validUpdates);
        }
        if (!preserveTaskStatus && fingerprintHash && handledMap?.[fingerprintHash] !== "task") {
          await updateHandledAlertHash(acIdClean, fingerprintHash, "accepted");
        }
      } catch (amErr) { }
    }
    invalidatePrecomputedMemoryCache();

    const flagCat = (() => {
      const t = String(flagType || "").toLowerCase();
      if (t.includes("inv")) return "INVOICES";
      if (t.includes("exp") || t.includes("dir") || t.includes("cost") || t.includes("vendor") || t.includes("out")) return "EXPENSES";
      if (t.includes("crm")) return "CRM";
      if (t.includes("ret")) return "RETAINER";
      if (t.includes("job") || t.includes("sal")) return "JOB";
      return "TRIAGE";
    })();

    logPmaActivity(sheets, {
      automationCommanderSheetId: acIdResolve,
      clientName,
      category: flagCat,
      action: "Flag Resolved",
      summary: `Resolved flag: ${flagType} for ${clientName}`,
      details: { flagType, fingerprintHash, clientName },
      userEmail: sessionUser?.email || "",
      fingerprintHash: fingerprintHash || "",
    });

    return res.status(200).json({ success: true });
  } catch (err) {
    return res.status(500).json({ success: false, error: err.message });
  }
}

export async function handleBulkResolveNoActionFlags(req, res, sheets) {
  const { sessionId, clientName, flags = [], clearedFlagKeys = [], preserveTaskStatus, automationCommanderSheetId: acIdResolve } = req.body;
  if (!sessionId || !clientName) return res.status(400).json({ success: false, error: "Missing required fields" });
  if (Array.isArray(flags) && flags.length > 500) {
    return res.status(400).json({ success: false, error: "Too many flags in batch (max 500)." });
  }
  if (Array.isArray(clearedFlagKeys) && clearedFlagKeys.length > 500) {
    return res.status(400).json({ success: false, error: "Too many flag keys in batch (max 500)." });
  }
  if (!Array.isArray(flags) || flags.length === 0) return res.status(200).json({ success: true, count: 0 });
  const sessionUser = getSessionUser(req, res);

  try {
    const flagTargetIds = flags
      .map(f => f?.fingerprintHash || (f?.flagType ? `${clientName}___${f.flagType}` : null))
      .filter(Boolean);
    const canRemoveFlagClient = (cName) => !cName || matchesClientName(cName, clientName);

    const sessionData = await redisClient.get(`triage_alerts:${sessionId}`);
    if (sessionData) {
      const parsed = JSON.parse(sessionData);
      if (!parsed.resolvedNoActionFlags) parsed.resolvedNoActionFlags = [];

      for (const flag of flags) {
        const resolvedId = flag.fingerprintHash || flag.flagType;
        const key = `${clientName}___${resolvedId}`;
        if (!parsed.resolvedNoActionFlags.includes(key)) {
          parsed.resolvedNoActionFlags.push(key);
        }
      }

      if (flagTargetIds.length > 0) {
        applyAlertRemovalToTriageData(parsed, flagTargetIds, canRemoveFlagClient);
      }

      if (clearedFlagKeys.length > 0) {
        const keysToZero = new Set(clearedFlagKeys);
        if (parsed.alerts) {
          parsed.alerts = parsed.alerts.filter(a => {
            if (a.clientName !== clientName) return true;
            return !keysToZero.has(a.flagType || a.type);
          });
        }
        if (parsed.noActionAlerts) {
          parsed.noActionAlerts = parsed.noActionAlerts.filter(na => {
            if (na.clientName && na.clientName !== clientName) return true;
            const targetClientId = (parsed.clientsWithFlags || []).find(c => c.clientName === clientName)?.masterSheetId;
            if (!na.clientName && na.clientId !== targetClientId) return true;
            return !keysToZero.has(na.flagType);
          });
        }
        if (parsed.clientsWithFlags) {
          parsed.clientsWithFlags = parsed.clientsWithFlags.map(c => {
            if (c.clientName !== clientName) return c;
            const updatedFlags = { ...c.flags };
            keysToZero.forEach(k => { updatedFlags[k] = false; });
            return { ...c, flags: updatedFlags };
          });
        }
      }

      await redisClient.set(`triage_alerts:${sessionId}`, JSON.stringify(parsed), { EX: TRIAGE_SESSION_TTL_SECONDS });
    }

    if (clearedFlagKeys.length > 0 || flagTargetIds.length > 0) {
      const keysToZero = new Set(clearedFlagKeys);
      prunePrecomputedInBackground_({
        targetIds: flagTargetIds,
        canRemoveClient: canRemoveFlagClient,
        label: "handleBulkResolveNoActionFlags",
        transformPreFn: (parsed) => {
          if (keysToZero.size > 0) {
            parsed.alerts = (parsed.alerts || []).filter(a => { if (a.clientName !== clientName) return true; return !keysToZero.has(a.flagType || a.type); });
            if (parsed.noActionAlerts) {
              parsed.noActionAlerts = parsed.noActionAlerts.filter(na => {
                if (na.clientName && na.clientName !== clientName) return true;
                const precompTargetClientId = (parsed.clientsWithFlags || []).find(c => c.clientName === clientName)?.masterSheetId;
                if (!na.clientName && na.clientId !== precompTargetClientId) return true;
                return !keysToZero.has(na.flagType);
              });
            }
            if (parsed.clientsWithFlags) {
              parsed.clientsWithFlags = parsed.clientsWithFlags.map(c => {
                if (c.clientName !== clientName) return c;
                const updatedFlags = { ...c.flags };
                keysToZero.forEach(k => { updatedFlags[k] = false; });
                return { ...c, flags: updatedFlags };
              });
            }
            if (parsed.noActionAnalysisResults) {
              const richFlags = ["crmCopiedConfChecked", "crmCopiedConfUnchecked", "crmCopiedConfDelete", "retainerInvoicesCreated", "retainerInvoicesDeleted", "invoiceStaleUnsentChanges"];
              richFlags.forEach(flagType => { if (keysToZero.has(flagType)) delete parsed.noActionAnalysisResults[`${clientName}___${flagType}`]; });
            }
          }
          parsed.totalAlerts = (parsed.alerts || []).length;
          parsed.noActionCount = (parsed.noActionAlerts || []).length;
          return true;
        },
      });
    }

    if (acIdResolve) {
      try {
        const acIdClean = extractSheetIdFromUrl(acIdResolve) || acIdResolve;
        const flagHashes = flags.map(f => f.fingerprintHash).filter(Boolean);
        const [memoryRows, handledMap] = await Promise.all([
          queryAlertMemoryTargeted(sheets, acIdClean, {
            hashes: flagHashes,
            clientName,
            statuses: ["cached", "pending_automation"],
          }),
          readHandledAlertHashes(sheets, acIdClean, false),
        ]);
        const hashesSet = new Set(flags.map(f => f.fingerprintHash).filter(Boolean));
        const flagTypesSet = new Set(flags.map(f => f.flagType).filter(Boolean));
        const clearedSet = new Set(clearedFlagKeys || []);

        const toAccept = memoryRows.filter(r => {
          if (r.clientName !== clientName || (r.status !== "cached" && r.status !== "pending_automation")) return false;
          if (preserveTaskStatus && (r.status === "task" || (r.fingerprintHash && handledMap?.[r.fingerprintHash] === "task"))) return false;
          if (r.fingerprintHash && hashesSet.has(r.fingerprintHash)) return true;
          if (!r.fingerprintHash && flagTypesSet.has(r.alertType)) return true;
          if (clearedSet.has(r.alertType)) return true;
          return false;
        });

        if (toAccept.length > 0) {
          const updateItems = toAccept.map(row => ({
            rowIndex: row.rowIndex,
            updates: {
              ...row,
              status: "accepted",
              dataSnapshot: mergeActionedSnapshotJson_(row.dataSnapshot, {}, sessionUser, { actionKind: "acknowledged", actionTaken: "Acknowledged" }),
            },
          }));
          await updateAlertMemoryRowsBatch(sheets, acIdClean, updateItems);
        }
        if (!preserveTaskStatus && hashesSet.size > 0) {
          const matchedHashes = new Set(toAccept.map(r => r.fingerprintHash).filter(Boolean));
          const extraHandled = {};
          for (const h of hashesSet) {
            if (!matchedHashes.has(h) && handledMap?.[h] !== "task") {
              extraHandled[h] = "accepted";
            }
          }
          if (Object.keys(extraHandled).length > 0) {
            await updateHandledAlertHashesBatch(acIdClean, extraHandled);
          }
        }
      } catch (amErr) {
        console.warn("⚠️ AlertMemory update error in handleBulkResolveNoActionFlags:", amErr.message);
      }
    }
    invalidatePrecomputedMemoryCache();

    logPmaActivity(sheets, {
      automationCommanderSheetId: acIdResolve,
      clientName,
      category: "TRIAGE",
      action: "Flags Resolved",
      summary: `Resolved ${flags.length} flag${flags.length > 1 ? "s" : ""} for ${clientName}`,
      details: { count: flags.length, clientName },
      userEmail: sessionUser?.email || "",
    });

    return res.status(200).json({ success: true, count: flags.length });
  } catch (err) {
    return res.status(500).json({ success: false, error: err.message });
  }
}

export async function handleRecordDecision(req, res, sheets) {
  const { alert, decision, automationCommanderSheetId } = req.body;
  if (!alert || !decision || !automationCommanderSheetId) return res.status(400).json({ success: false, error: "Missing alert, decision, or acId" });
  const sessionUser = getSessionUser(req, res);
  if (!req.isSystemAuthorized && sessionUser && !sessionUser.isAdmin) {
    if (!alert.clientName || !isUserAuthorizedForClient(sessionUser, alert.clientName)) {
      return res.status(403).json({ success: false, error: "Forbidden: Not authorized for this client." });
    }
  }
  const canRemoveClient = (cName) => req.isSystemAuthorized || !sessionUser || sessionUser.isAdmin || isUserAuthorizedForClient(sessionUser, cName);
  try {
    if (decision.action === "ACCEPTED") {
      try {
        await ensureAlertMemoryTab(sheets, automationCommanderSheetId);
        const fp = alert.fingerprintHash || buildAlertFingerprint(alert);
        const memRows = await queryAlertMemoryTargeted(sheets, automationCommanderSheetId, { hashes: [fp] });
        const mr = findMemoryRow(memRows, fp);
        const alertSummary = alert.summary?.summary || `${alert.type || alert.flagType || "alert"} ${alert.summary?.invoiceNo || alert.summary?.description || ""} £${alert.summary?.amount || ""}`.trim();
        const isMrClientMatch = mr && (
          (req.isSystemAuthorized || !sessionUser || sessionUser.isAdmin)
            ? (!mr.clientName || !alert.clientName || matchesClientName(alert.clientName, mr.clientName))
            : (mr.clientName && alert.clientName && matchesClientName(alert.clientName, mr.clientName))
        );
        if (mr && isMrClientMatch) {
          await updateAlertMemoryRow(sheets, automationCommanderSheetId, mr.rowIndex, {
            ...mr,
            status: "accepted",
            dataSnapshot: mergeActionedSnapshotJson_(mr.dataSnapshot, {}, sessionUser, {
              actionKind: decision?.option ? "actioned" : "acknowledged",
              actionTaken: decision?.option || "Accepted",
            }),
          });
        } else if (!mr) {
          await appendAlertMemoryRow(sheets, automationCommanderSheetId, {
            fingerprintHash: fp,
            alertType: alert.type || alert.flagType || "unknown",
            clientName: alert.clientName || "",
            alertSummary,
            cachedOptionsJSON: "",
            status: "accepted",
            ignoreReason: "",
            dataSnapshot: mergeActionedSnapshotJson_(alert, {}, sessionUser, {
              actionKind: decision?.option ? "actioned" : "acknowledged",
              actionTaken: decision?.option || "Accepted",
            }),
          });
        }
        await updateHandledAlertHash(automationCommanderSheetId, fp, "accepted");
      } catch (memErr) {
        console.warn(`  ⚠️ Could not update AlertMemory in handleRecordDecision: ${memErr.message}`);
      }

      try {
        const fp = alert.fingerprintHash || buildAlertFingerprint(alert);
        const txnId = alert.summary?.transactionId || alert.summary?.appId || "";
        const targetIds = buildScopedPrecomputedRemovalTargetIds_(alert, [fp, txnId]);
        const decisionCanRemove = buildClientScopedRemovalCheck_(
          req,
          getSessionUser(req),
          alert.clientName ? [alert.clientName] : []
        );

        if (req.body.sessionId) {
          const sRaw = await redisClient?.get(`triage_alerts:${req.body.sessionId}`);
          if (sRaw) {
            const sData = JSON.parse(sRaw);
            applyAlertRemovalToTriageData(sData, targetIds, decisionCanRemove);
            await redisClient?.set(`triage_alerts:${req.body.sessionId}`, JSON.stringify(sData), { EX: TRIAGE_SESSION_TTL_SECONDS });
          }
        }
        invalidatePrecomputedMemoryCache();
        prunePrecomputedInBackground_({
          targetIds,
          canRemoveClient: decisionCanRemove,
          label: "handleRecordDecision",
        });
      } catch (rErr) {
        console.warn(`  ⚠️ Could not sync Redis in handleRecordDecision: ${rErr.message}`);
      }
    }

    return res.status(200).json({ success: true, message: "Decision recorded" });
  } catch (err) {
    return res.status(500).json({ success: false, error: err.message });
  }
}

export async function handleIgnoreAlert(req, res, sheets) {
  const { alert, automationCommanderSheetId } = req.body;
  if (!alert || !automationCommanderSheetId) return res.status(400).json({ success: false, error: "Missing alert or acId" });

  // Wrap the single alert in an array and reuse the bulk ignore logic
  req.body.alerts = [alert];
  return handleBulkIgnoreAlerts(req, res, sheets);
}

export async function handleBulkIgnoreAlerts(req, res, sheets) {
  const { alerts: alertsToIgnore, ignoreReason, reviewAfterDate, alsoIgnoreInInbox, rememberIgnoreRule, sessionId, automationCommanderSheetId: acId } = req.body;
  if (!alertsToIgnore?.length || !acId) return res.status(400).json({ success: false, error: "Missing alerts or acId" });
  const cleanReviewAfterDate = /^\d{4}-\d{2}-\d{2}$/.test(String(reviewAfterDate || "").trim())
    ? String(reviewAfterDate).trim()
    : "";
  const sessionUser = req._liveSessionUser || (await resolveLiveSessionUser(req, res)) || getSessionUser(req, res);
  try {
    await ensureAlertMemoryTab(sheets, acId);
    const ignoredAtIso = new Date().toISOString();
    const ignoredByEmail = String(sessionUser?.email || "").trim();
    const ignoredByName = String(sessionUser?.name || "").trim();
    const batchHashes = alertsToIgnore.map(a => a?.fingerprintHash || buildAlertFingerprint(a)).filter(Boolean);
    const memoryRows = await queryAlertMemoryTargeted(sheets, acId, { hashes: batchHashes });
    const rowsToAppend = [];
    const rowsToUpdate = [];
    const targetIdsToRemove = [];

    for (const alert of alertsToIgnore) {
      if (!req.isSystemAuthorized && sessionUser && !sessionUser.isAdmin && (!alert?.clientName || !isUserAuthorizedForClient(sessionUser, alert.clientName))) {
        return res.status(403).json({ success: false, error: "Forbidden: Not authorized for one or more alerts in batch." });
      }
      const fingerprintHash = alert.fingerprintHash || buildAlertFingerprint(alert);
      for (const sid of buildScopedPrecomputedRemovalTargetIds_(alert, [fingerprintHash])) {
        targetIdsToRemove.push(sid);
      }

      const memoryRow = findMemoryRow(memoryRows, fingerprintHash);
      if (memoryRow && !req.isSystemAuthorized && sessionUser && !sessionUser.isAdmin && (!memoryRow.clientName || !isUserAuthorizedForClient(sessionUser, memoryRow.clientName))) {
        return res.status(403).json({ success: false, error: "Forbidden: Target AlertMemory row belongs to an unauthorized client." });
      }
      const alertSummary = alert.summary?.summary || `${alert.type || "alert"} ${alert.summary?.invoiceNo || ""} £${alert.summary?.amount || ""}`.trim();
      const isCrmIgnore = alert.type === "crm" || String(alert.flagType || alert.alertType || "").startsWith("crm");
      const crmIdentitySnap = isCrmIgnore ? extractCrmComparisonSnapshot(alert) : null;
      const dataSnapshot = JSON.stringify({
        alertType: alert.type || alert.flagType || "", invoiceNo: alert.summary?.invoiceNo || "",
        transactionId: String(alert.summary?.transactionId || alert.summary?.appId || alert.data?.accounting?.[6] || ""),
        amount: String(alert.summary?.amount || ""), vatIncluded: String(alert.summary?.vatIncluded || ""),
        status: String(alert.summary?.status || ""), sentDate: String(alert.summary?.sentDate || ""),
        datePaid: String(alert.summary?.datePaid || ""), client: String(alert.summary?.client || ""),
        job: String(alert.summary?.job || ""), flagType: alert.flagType || alert.alertType || "",
        subType: alert.subType || "",
        masterSheetId: alert.masterSheetId || "", crmJobName: crmIdentitySnap?.jobName || "",
        crmEndClient: crmIdentitySnap?.clientName || "", crmFields: crmIdentitySnap?.fields || null,
        ...(alert.entityMeta && typeof alert.entityMeta === "object" ? { entityMeta: alert.entityMeta } : {}),
        ignoredAt: ignoredAtIso,
        ignoredByEmail,
        ignoredByName,
        ...(cleanReviewAfterDate ? { reviewAfterDate: cleanReviewAfterDate } : {}),
        ...(alsoIgnoreInInbox && String(alert?.data?.flags?.[0] || "").trim() === "1" && !isCrmIgnore ? { permanentlyIgnoredInInbox: true } : {}),
      });
      if (memoryRow && (!memoryRow.clientName || !alert.clientName || matchesClientName(alert.clientName, memoryRow.clientName))) {
        rowsToUpdate.push({ rowIndex: memoryRow.rowIndex, row: { ...memoryRow, status: "ignored", ignoreReason: ignoreReason || "", dataSnapshot } });
      } else {
        rowsToAppend.push({
          fingerprintHash, alertType: alert.type || alert.flagType || "unknown",
          clientName: alert.clientName || "", alertSummary, cachedOptionsJSON: "",
          status: "ignored", ignoreReason: ignoreReason || "", dataSnapshot
        });
      }
    }
    if (rowsToUpdate.length > 0) {
      await updateAlertMemoryRowsBatch(sheets, acId, rowsToUpdate.map(u => ({ rowIndex: u.rowIndex, updates: u.row })));
    }
    if (rowsToAppend.length > 0) {
      await appendAlertMemoryRowsBatch(sheets, acId, rowsToAppend);
    }
    scheduleWaitUntil_(async () => {
      const { mirrorIgnoreAlertsToPulseAlerts } = await import("./relationalAlertsService.js");
      await mirrorIgnoreAlertsToPulseAlerts({
        alerts: alertsToIgnore,
        ignoreReason: ignoreReason || "",
        reviewAfterDate: cleanReviewAfterDate,
        permanentlyIgnoredInInbox: Boolean(alsoIgnoreInInbox),
        sessionUser,
      });
    }, 0);

    if (targetIdsToRemove.length > 0) {
      const targetClientNames = Array.from(
        new Set(alertsToIgnore.map((a) => String(a?.clientName || "").trim()).filter(Boolean))
      );
      const canRemoveClient = buildClientScopedRemovalCheck_(req, sessionUser, targetClientNames);
      if (sessionId) {
        try {
          const sessionData = await redisClient.get(`triage_alerts:${sessionId}`);
          if (sessionData) {
            const parsed = JSON.parse(sessionData);
            const { removedCount } = applyAlertRemovalToTriageData(parsed, targetIdsToRemove, canRemoveClient);
            if (removedCount > 0) {
              await redisClient.set(`triage_alerts:${sessionId}`, JSON.stringify(parsed), { EX: TRIAGE_SESSION_TTL_SECONDS });
            }
          }
        } catch (e) { }
      }
      prunePrecomputedInBackground_({
        targetIds: targetIdsToRemove,
        canRemoveClient,
        label: "handleBulkIgnoreAlerts",
      });
    }
    invalidatePrecomputedMemoryCache();

    // Optional: also permanently hide missing invoice/expense items from the unassigned inbox
    let inboxIgnoredCount = 0;
    if (alsoIgnoreInInbox) {
      try {
        const { resolveSupabaseSheetContext } = await import("./masterEngineService.js");
        const { ignoreAccountingItemsForClient } = await import("./ignoredAccountingItemsService.js");
        const byClient = new Map();
        for (const alert of alertsToIgnore) {
          const rawType = String(alert?.flagType || alert?.alertType || alert?.type || "");
          const isInv = rawType === "invoiceDashboardDiscr" || rawType === "invoice";
          const isDc =
            rawType === "contractorsDashboardDiscr" ||
            rawType === "passThroughDashboardDiscr" ||
            rawType === "expenseDashboardDiscr" ||
            rawType === "expense";
          if (!isInv && !isDc) continue;
          const flagsArr = alert?.data?.flags;
          if (!Array.isArray(flagsArr) || String(flagsArr[0] || "").trim() !== "1") continue;

          const cName = String(alert?.clientName || "").trim();
          if (!cName) continue;
          if (!byClient.has(cName)) {
            byClient.set(cName, {
              clientName: cName,
              spreadsheetId: alert.masterSheetId || alert.clientId || "",
              items: [],
            });
          }
          const grp = byClient.get(cName);
          if (!grp.spreadsheetId && (alert.masterSheetId || alert.clientId)) {
            grp.spreadsheetId = alert.masterSheetId || alert.clientId;
          }

          if (isInv) {
            const invNo = String(alert?.summary?.invoiceNo || alert?.data?.accounting?.[5] || "").replace(/^['#]+/, "").trim();
            if (!invNo) continue;
            const netNum = parseFloat(String(alert?.data?.accounting?.[3] || alert?.summary?.amount || "0").replace(/[£$€,\s]/g, "")) || 0;
            const grossNum = parseFloat(String(alert?.data?.accounting?.[2] || netNum).replace(/[£$€,\s]/g, "")) || netNum;
            grp.items.push({
              itemType: "invoice",
              itemKey: invNo,
              accountingRecordId: alert?.entityMeta?.accountingId || null,
              displayRef: invNo,
              partyName: String(alert?.summary?.client || alert?.data?.accounting?.[0] || "").trim(),
              description: String(alert?.summary?.job || alert?.data?.accounting?.[1] || "").trim(),
              txnDate: String(alert?.summary?.sentDate || alert?.data?.accounting?.[6] || "").trim(),
              netAmount: netNum,
              grossAmount: grossNum,
              currencyCode: String(alert?.data?.accounting?.[10] || "GBP").trim() || "GBP",
              isCreditNote: Boolean(alert?.isCreditNote || alert?.summary?.isCreditNote || netNum < -0.005),
            });
          } else {
            const txId = String(alert?.summary?.transactionId || alert?.summary?.appId || alert?.data?.accounting?.[6] || "").replace(/^['#]+/, "").trim();
            if (!txId) continue;
            const netNum = parseFloat(String(alert?.data?.accounting?.[2] || alert?.summary?.amount || "0").replace(/[£$€,\s]/g, "")) || 0;
            const grossNum = parseFloat(String(alert?.data?.accounting?.[9] || netNum).replace(/[£$€,\s]/g, "")) || netNum;
            grp.items.push({
              itemType: "direct_cost",
              itemKey: txId,
              externalId: txId,
              accountingRecordId: alert?.entityMeta?.accountingId || null,
              displayRef: String(alert?.data?.accounting?.[3] || txId).trim(),
              partyName: String(alert?.summary?.supplier || alert?.data?.accounting?.[1] || "").trim(),
              description: String(alert?.data?.accounting?.[1] || "").trim(),
              txnDate: String(alert?.summary?.recDate || alert?.data?.accounting?.[0] || "").trim(),
              netAmount: netNum,
              grossAmount: grossNum,
              currencyCode: "GBP",
              isCreditNote: netNum < -0.005,
              costSubtype: rawType === "passThroughDashboardDiscr" ? "passthrough" : "contractors",
            });
          }
        }
        for (const grp of byClient.values()) {
          if (grp.items.length === 0) continue;
          const sbCtx = await resolveSupabaseSheetContext({
            clientName: grp.clientName,
            spreadsheetId: grp.spreadsheetId,
          }).catch(() => null);
          if (!sbCtx?.clientId) continue;
          for (let ci = 0; ci < grp.items.length; ci += 100) {
            const ignRes = await ignoreAccountingItemsForClient({
              clientId: sbCtx.clientId,
              clientName: sbCtx.clientName || grp.clientName,
              clientSheetId: sbCtx.clientSheetId || "",
              masterSheetId: sbCtx.masterSheetId || "",
              items: grp.items.slice(ci, ci + 100),
              ignoreReason: ignoreReason || "",
              sessionUser,
              sheets,
              acSheetId: acId,
              skipAlertSync: true,
              skipActivityLog: true,
            });
            inboxIgnoredCount += ignRes.ignoredCount || 0;
          }
        }
      } catch (inboxIgnErr) {
        console.warn("[handleBulkIgnoreAlerts] alsoIgnoreInInbox warning:", inboxIgnErr?.message || inboxIgnErr);
      }
    }

    const firstAlert = alertsToIgnore[0];
    const alertCat = (() => {
      const t = String(firstAlert?.type || firstAlert?.flagType || "").toLowerCase();
      if (t.includes("inv")) return "INVOICES";
      if (t.includes("exp") || t.includes("dir") || t.includes("cost") || t.includes("vendor") || t.includes("out")) return "EXPENSES";
      if (t.includes("crm")) return "CRM";
      if (t.includes("ret")) return "RETAINER";
      return "TRIAGE";
    })();

    logPmaActivity(sheets, {
      automationCommanderSheetId: acId,
      clientName: firstAlert?.clientName || "",
      category: alertCat,
      action: "Alert(s) Ignored",
      summary: `Ignored ${alertsToIgnore.length} alert${alertsToIgnore.length > 1 ? "s" : ""} (${firstAlert?.clientName || "Client"}): ${ignoreReason || "No reason specified"}`,
      details: { count: alertsToIgnore.length, ignoreReason, clientName: firstAlert?.clientName },
      userEmail: sessionUser?.email || "",
    });

    scheduleWaitUntil_(async () => {
      for (const a of alertsToIgnore) {
        await recordAlertIgnoreFeedback({
          clientName: a?.clientName || "",
          alert: a,
          ignoreReason: ignoreReason || "",
          pinExplicit: Boolean(rememberIgnoreRule),
          userEmail: sessionUser?.email || "",
        });
      }
    }, 0);

    return res.status(200).json({ success: true, count: alertsToIgnore.length, inboxIgnoredCount });
  } catch (err) {
    return res.status(500).json({ success: false, error: err.message });
  }
}

function findMatchingProactiveMemoryCandidates_(memoryRows, {
  alertKey,
  fingerprintHash,
  clientName,
  rowIndex,
  alertData = undefined,
  sessionUser,
  isSystemAuthorized,
}) {
  const effectiveAlertKey = alertKey || alertData?.alertKey || "";
  const rawLegacyKey = alertData?.legacyAlertKey || alertData?.metadata?.legacyAlertKey || "";
  const legacyFingerprintHash = rawLegacyKey
    ? createHash("sha256").update(rawLegacyKey).digest("hex").substring(0, 16)
    : null;
  const targetAlertType = alertData?.alertType || (effectiveAlertKey ? effectiveAlertKey.split("|")[0] : "");
  const targetStableJobKey = alertData?.stableJobKey || alertData?.metadata?.stableJobKey || "";

  const matchesDateAndRowGuards = (s) => {
    const targetEndDate = alertData?.endDate || alertData?.metadata?.endDate;
    const snapEndDate = s.endDate || s.metadata?.endDate;
    if (targetEndDate && snapEndDate && String(targetEndDate).trim() !== String(snapEndDate).trim()) return false;
    const targetStartDate = alertData?.startDate || alertData?.metadata?.startDate;
    const snapStartDate = s.startDate || s.metadata?.startDate;
    if (targetStartDate && snapStartDate && String(targetStartDate).trim() !== String(snapStartDate).trim()) return false;
    const targetRow = alertData?.confirmedRow ?? alertData?.metadata?.confirmedRow;
    const snapRow = s.confirmedRow ?? s.metadata?.confirmedRow;
    if (targetRow != null && snapRow != null && Number(targetRow) !== Number(snapRow)) return false;
    const targetExpectedBy = alertData?.expectedByDate || alertData?.metadata?.expectedByDate;
    const snapExpectedBy = s.expectedByDate || s.metadata?.expectedByDate;
    if (targetExpectedBy && snapExpectedBy && String(targetExpectedBy).trim() !== String(snapExpectedBy).trim()) return false;
    const targetEntityId =
      alertData?.appId || alertData?.invoiceNo || alertData?.entityKey ||
      alertData?.metadata?.appId || alertData?.metadata?.invoiceNo || alertData?.metadata?.entityKey;
    const snapEntityId =
      s.appId || s.invoiceNo || s.entityKey ||
      s.metadata?.appId || s.metadata?.invoiceNo || s.metadata?.entityKey;
    if (targetEntityId && snapEntityId && String(targetEntityId).trim() !== String(snapEntityId).trim()) return false;
    return true;
  };

  const candidateMatches = memoryRows.filter(r => {
    if (clientName && r.clientName !== clientName) return false;
    if (!isSystemAuthorized && sessionUser && !sessionUser.isAdmin && !isUserAuthorizedForClient(sessionUser, r.clientName)) return false;
    if (fingerprintHash && r.fingerprintHash === fingerprintHash) return true;
    if (legacyFingerprintHash && r.fingerprintHash === legacyFingerprintHash) return true;
    if (targetAlertType === "sub_zero_cash_dip" && r.alertType === "sub_zero_cash_dip") return true;
    try {
      const s = JSON.parse(r.dataSnapshot || "{}");
      const snapKey = s.alertKey || "";
      const snapLegacy = s.legacyAlertKey || s.metadata?.legacyAlertKey || "";
      if (effectiveAlertKey && (snapKey === effectiveAlertKey || snapLegacy === effectiveAlertKey)) return true;
      if (rawLegacyKey && (snapKey === rawLegacyKey || snapLegacy === rawLegacyKey)) {
        if (matchesDateAndRowGuards(s)) return true;
      }
      if (targetStableJobKey && (s.stableJobKey === targetStableJobKey || s.metadata?.stableJobKey === targetStableJobKey) && (!targetAlertType || r.alertType === targetAlertType)) {
        if (matchesDateAndRowGuards(s)) return true;
      }
      if (effectiveAlertKey && (effectiveAlertKey.startsWith("autolog_error|") || effectiveAlertKey.startsWith("infinite_loop|")) && snapKey.startsWith(effectiveAlertKey + "|")) {
        return true;
      }
    } catch (e) { }
    if (rowIndex != null && r.rowIndex === Number(rowIndex) && r.category === "proactive" && (!targetAlertType || !r.alertType || r.alertType === targetAlertType || r.alertType === "proactive")) {
      return true;
    }
    return false;
  });

  if (candidateMatches.length > 1) {
    const statusPriority = (s) => {
      if (s === "cached" || s === "pending_automation" || s === "task") return 4;
      if (s === "accepted" || s === "ignored") return 3;
      if (s === "auto_resolved") return 2;
      return 1; // superseded
    };
    const isExactMatch = (r) => {
      if (fingerprintHash && r.fingerprintHash === fingerprintHash) return 1;
      if (effectiveAlertKey) {
        try {
          const s = JSON.parse(r.dataSnapshot || "{}");
          if (s.alertKey === effectiveAlertKey) return 1;
        } catch (e) { }
      }
      return 0;
    };
    candidateMatches.sort((a, b) => {
      const exactDiff = isExactMatch(b) - isExactMatch(a);
      if (exactDiff !== 0) return exactDiff;
      if (legacyFingerprintHash) {
        const aLeg = a.fingerprintHash === legacyFingerprintHash ? 1 : 0;
        const bLeg = b.fingerprintHash === legacyFingerprintHash ? 1 : 0;
        if (aLeg !== bLeg) return bLeg - aLeg;
      }
      if (rowIndex != null) {
        const aMatch = a.rowIndex === Number(rowIndex) ? 1 : 0;
        const bMatch = b.rowIndex === Number(rowIndex) ? 1 : 0;
        if (aMatch !== bMatch) return bMatch - aMatch;
      }
      const sp = statusPriority(b.status) - statusPriority(a.status);
      if (sp !== 0) return sp;
      return (b.rowIndex || 0) - (a.rowIndex || 0);
    });
  }

  return candidateMatches;
}

async function removeResolvedProactiveFromCaches_({ sessionId, targetIds, canRemoveClient }) {
  const activeSessionRedisKey = sessionId ? `triage_alerts:${sessionId}` : null;
  if (redisClient?.isOpen && activeSessionRedisKey) {
    try {
      const sessionData = await redisClient.get(activeSessionRedisKey);
      if (sessionData) {
        const parsed = JSON.parse(sessionData);
        const { removedCount } = applyAlertRemovalToTriageData(parsed, targetIds, canRemoveClient);
        if (removedCount > 0) {
          await redisClient.set(activeSessionRedisKey, JSON.stringify(parsed), { EX: TRIAGE_SESSION_TTL_SECONDS });
        }
      }
    } catch (e) { }
  }
  invalidatePrecomputedMemoryCache();

  // Prune PRECOMPUTED_KEY (277 KB) and sweep other active sessions in the background via waitUntil
  if (redisClient?.isOpen) {
    scheduleWaitUntil_(async () => {
      await applyPrecomputedPrune_({
        targetIds,
        canRemoveClient,
        label: "removeResolvedProactiveFromCaches",
      });

      try {
        const allSessionKeys = await scanRedisKeys("triage_alerts:*");
        const otherKeys = allSessionKeys
          .filter((sKey) => sKey && sKey !== activeSessionRedisKey)
          .slice(0, MAX_SESSION_PRUNE_KEYS);
        for (let i = 0; i < otherKeys.length; i += 10) {
          const chunk = otherKeys.slice(i, i + 10);
          await Promise.all(
            chunk.map(async (sKey) => {
              try {
                const sData = await redisClient.get(sKey);
                if (!sData) return;
                const parsed = JSON.parse(sData);
                const { removedCount } = applyAlertRemovalToTriageData(parsed, targetIds, canRemoveClient);
                if (removedCount > 0) {
                  await writeTriageSessionWithCappedTtl_(sKey, JSON.stringify(parsed), {
                    preserveRemaining: true,
                  });
                }
              } catch (_) { }
            })
          );
        }
      } catch (_) { }
    });
  }
}

function getProactiveActivityCategory_(alertKey) {
  const t = String(alertKey || "").toLowerCase();
  if (t.includes("commiss")) return "COMMISSIONS";
  if (t.includes("salar") || t.includes("payroll")) return "SALARIES";
  if (t.includes("inv")) return "INVOICES";
  if (t.includes("exp") || t.includes("dir") || t.includes("cost") || t.includes("vendor") || t.includes("out")) return "EXPENSES";
  if (t.includes("crm")) return "CRM";
  if (t.includes("ret")) return "RETAINER";
  return "TRIAGE";
}

export async function clearCachedProactiveTypeForClient({
  sheets,
  acId,
  clientName,
  alertType,
  alertKey = "",
  rowIndex = null,
  sessionId = "",
  sessionUser = null,
  isSystemAuthorized = false,
}) {
  const effectiveAcId = acId || DEFAULT_AC_SHEET_ID;
  const cleanClient = String(clientName || "").trim();
  const cleanType = String(alertType || "").trim();
  if (!cleanClient || !cleanType) return;

  await ensureAlertMemoryTab(sheets, effectiveAcId);
  const specificHash = alertKey
    ? createHash("sha256").update(alertKey).digest("hex").substring(0, 16)
    : "";
  const memoryRows = await queryAlertMemoryTargeted(sheets, effectiveAcId, {
    ...(specificHash ? { hashes: [specificHash] } : {}),
    clientName: cleanClient,
    alertType: cleanType,
    statuses: ["cached", "pending_automation"],
  });

  const targetIdsSet = new Set();
  if (alertKey) targetIdsSet.add(alertKey);
  if (specificHash) targetIdsSet.add(specificHash);
  if (rowIndex != null) targetIdsSet.add(String(rowIndex));

  const hashesToMark = new Set();
  if (specificHash) hashesToMark.add(specificHash);

  const matchingRows = (memoryRows || []).filter((r) => {
    if (!r) return false;
    const sameClient = !r.clientName || matchesClientName(r.clientName, cleanClient);
    if (!sameClient) return false;
    const isTargetType = r.alertType === cleanType || r.alertType === "proactive";
    if (!isTargetType) return false;
    if (specificHash && r.fingerprintHash === specificHash) return true;
    return r.alertType === cleanType && (r.status === "cached" || r.status === "pending_automation");
  });

  const batchUpdates = [];
  for (const r of matchingRows) {
    if (r.fingerprintHash) {
      targetIdsSet.add(r.fingerprintHash);
      hashesToMark.add(r.fingerprintHash);
    }
    if (r.rowIndex != null) targetIdsSet.add(String(r.rowIndex));
    try {
      const snap = JSON.parse(r.dataSnapshot || "{}");
      if (snap.alertKey) targetIdsSet.add(snap.alertKey);
      if (snap.legacyAlertKey) targetIdsSet.add(snap.legacyAlertKey);
      if (snap.metadata?.legacyAlertKey) targetIdsSet.add(snap.metadata.legacyAlertKey);
    } catch (_) { }
    if (r.status === "cached" || r.status === "pending_automation") {
      batchUpdates.push({
        rowIndex: r.rowIndex,
        updates: {
          ...r,
          status: "accepted",
          clientName: cleanClient || r.clientName || "",
          dataSnapshot: mergeActionedSnapshotJson_(r.dataSnapshot, {}, sessionUser, {
            actionKind: "actioned",
            actionTaken: "Resolved",
          }),
        },
      });
    }
  }

  if (batchUpdates.length > 0) {
    await updateAlertMemoryRowsBatch(sheets, effectiveAcId, batchUpdates);
  } else if (alertKey && specificHash) {
    await appendAlertMemoryRow(sheets, effectiveAcId, {
      fingerprintHash: specificHash,
      alertType: cleanType,
      clientName: cleanClient,
      alertSummary: "Resolved proactive alert",
      cachedOptionsJSON: "",
      status: "accepted",
      ignoreReason: "",
      dataSnapshot: mergeActionedSnapshotJson_({ alertKey, alertType: cleanType, clientName: cleanClient }, {}, sessionUser, {
        actionKind: "actioned",
        actionTaken: "Resolved",
      }),
    });
  }

  const handledByHash = {};
  for (const h of hashesToMark) {
    if (h) handledByHash[h] = "accepted";
  }
  if (Object.keys(handledByHash).length > 0) {
    await updateHandledAlertHashesBatch(effectiveAcId, handledByHash);
  }

  const canRemoveClient = (cName) =>
    isSystemAuthorized || !sessionUser || sessionUser.isAdmin || isUserAuthorizedForClient(sessionUser, cName);
  await removeResolvedProactiveFromCaches_({
    sessionId,
    targetIds: Array.from(targetIdsSet),
    canRemoveClient,
  });
}

/**
 * Resolves a single proactive alert (strictly by `alertKey` / `fingerprintHash` / `rowIndex`)
 * without clearing sibling alerts of the same `alertType` for the client.
 */
export async function resolveSingleProactiveAlertInMemoryAndCache({
  sheets,
  acId,
  clientName,
  alertType,
  alertKey,
  rowIndex = null,
  resolution = "Resolved",
  sessionId = "",
  sessionUser = null,
  isSystemAuthorized = false,
}) {
  const effectiveAcId = acId || DEFAULT_AC_SHEET_ID;
  const cleanClient = String(clientName || "").trim();
  const cleanType = String(alertType || "").trim();
  const cleanAlertKey = String(alertKey || "").trim();
  if (!cleanClient || !cleanAlertKey) return;

  await ensureAlertMemoryTab(sheets, effectiveAcId);
  const specificHash = createHash("sha256").update(cleanAlertKey).digest("hex").substring(0, 16);
  const memoryRows = await queryAlertMemoryTargeted(sheets, effectiveAcId, {
    hashes: [specificHash],
    category: "proactive",
    clientName: cleanClient,
  });

  const targetIdsSet = new Set([cleanAlertKey, specificHash]);
  if (rowIndex != null) targetIdsSet.add(String(rowIndex));
  const hashesToMark = new Set([specificHash]);

  const candidateMatches = findMatchingProactiveMemoryCandidates_(memoryRows, {
    alertKey: cleanAlertKey,
    fingerprintHash: specificHash,
    clientName: cleanClient,
    rowIndex,
    sessionUser,
    isSystemAuthorized,
  });

  const batchUpdates = [];
  for (const r of candidateMatches) {
    if (r.fingerprintHash) {
      targetIdsSet.add(r.fingerprintHash);
      hashesToMark.add(r.fingerprintHash);
    }
    if (r.rowIndex != null) targetIdsSet.add(String(r.rowIndex));
    let snap = {};
    try {
      snap = JSON.parse(r.dataSnapshot || "{}");
      if (snap.alertKey) targetIdsSet.add(snap.alertKey);
      if (snap.legacyAlertKey) targetIdsSet.add(snap.legacyAlertKey);
      if (snap.metadata?.legacyAlertKey) targetIdsSet.add(snap.metadata.legacyAlertKey);
    } catch (_) { }
    snap.resolution = resolution;
    if (r.status === "cached" || r.status === "pending_automation") {
      batchUpdates.push({
        rowIndex: r.rowIndex,
        updates: {
          ...r,
          status: "accepted",
          clientName: cleanClient || r.clientName || "",
          dataSnapshot: mergeActionedSnapshotJson_(snap, {}, sessionUser, {
            actionKind: "actioned",
            actionTaken: resolution || "Resolved",
          }),
        },
      });
    }
  }

  if (batchUpdates.length > 0) {
    await updateAlertMemoryRowsBatch(sheets, effectiveAcId, batchUpdates);
  } else {
    await appendAlertMemoryRow(sheets, effectiveAcId, {
      fingerprintHash: specificHash,
      alertType: cleanType || cleanAlertKey.split("|")[0] || "proactive",
      clientName: cleanClient,
      alertSummary: resolution || "Resolved proactive alert",
      cachedOptionsJSON: "",
      status: "accepted",
      ignoreReason: "",
      dataSnapshot: mergeActionedSnapshotJson_({
        alertKey: cleanAlertKey,
        alertType: cleanType || cleanAlertKey.split("|")[0] || "proactive",
        clientName: cleanClient,
        resolution,
      }, {}, sessionUser, {
        actionKind: "actioned",
        actionTaken: resolution || "Resolved",
      }),
    });
  }

  const handledByHash = {};
  for (const h of hashesToMark) {
    if (h) handledByHash[h] = "accepted";
  }
  if (Object.keys(handledByHash).length > 0) {
    await updateHandledAlertHashesBatch(effectiveAcId, handledByHash);
  }

  const canRemoveClient = (cName) =>
    isSystemAuthorized || !sessionUser || sessionUser.isAdmin || isUserAuthorizedForClient(sessionUser, cName);
  await removeResolvedProactiveFromCaches_({
    sessionId,
    targetIds: Array.from(targetIdsSet),
    canRemoveClient,
  });
}

export async function handleAcknowledgeProactiveAlert(req, res, sheets) {
  const { alertKey, clientName, sessionId, automationCommanderSheetId: acId, alertData, rowIndex } = req.body;
  const effectiveAlertKey = alertKey || alertData?.alertKey || "";
  if (!effectiveAlertKey || !acId) return res.status(400).json({ success: false, error: "Missing alertKey or automationCommanderSheetId" });
  const sessionUser = getSessionUser(req);
  if (!req.isSystemAuthorized && sessionUser && !sessionUser.isAdmin) {
    if (!clientName || !isUserAuthorizedForClient(sessionUser, clientName)) {
      return res.status(403).json({ success: false, error: "Forbidden: Access denied to this client." });
    }
  }
  try {
    const fingerprintHash = createHash("sha256").update(effectiveAlertKey).digest("hex").substring(0, 16);
    const rawLegacyKey = alertData?.legacyAlertKey || alertData?.metadata?.legacyAlertKey || "";
    const legacyFingerprintHash = rawLegacyKey ? createHash("sha256").update(rawLegacyKey).digest("hex").substring(0, 16) : null;

    await ensureAlertMemoryTab(sheets, acId);
    const memoryRows = await queryAlertMemoryTargeted(sheets, acId, {
      hashes: [fingerprintHash, legacyFingerprintHash].filter(Boolean),
      category: "proactive",
      ...(clientName ? { clientName } : {}),
    });
    const candidateMatches = findMatchingProactiveMemoryCandidates_(memoryRows, {
      alertKey: effectiveAlertKey,
      fingerprintHash,
      clientName,
      rowIndex,
      alertData,
      sessionUser,
      isSystemAuthorized: req.isSystemAuthorized,
    });

    const targetIdsSet = new Set([effectiveAlertKey, fingerprintHash]);
    if (rawLegacyKey) targetIdsSet.add(rawLegacyKey);
    if (legacyFingerprintHash) targetIdsSet.add(legacyFingerprintHash);
    if (rowIndex != null) targetIdsSet.add(String(rowIndex));

    const hashesToMark = new Set([fingerprintHash]);

    for (const c of candidateMatches) {
      if (c.fingerprintHash) {
        targetIdsSet.add(c.fingerprintHash);
        hashesToMark.add(c.fingerprintHash);
      }
      if (c.rowIndex != null) targetIdsSet.add(String(c.rowIndex));
      try {
        const s = JSON.parse(c.dataSnapshot || "{}");
        if (s.alertKey) targetIdsSet.add(s.alertKey);
        if (s.legacyAlertKey) targetIdsSet.add(s.legacyAlertKey);
        if (s.metadata?.legacyAlertKey) targetIdsSet.add(s.metadata.legacyAlertKey);
      } catch (_) { }
    }

    if (candidateMatches.length > 0) {
      const primaryRow = candidateMatches[0];
      let snap = {};
      try { snap = JSON.parse(primaryRow.dataSnapshot || "{}"); } catch (e) { }
      if (alertData) snap = { ...snap, ...alertData };

      const primaryIdentity = getMemoryRowIdentity_(primaryRow);
      const batchUpdates = [];
      for (const dup of candidateMatches.slice(1)) {
        const dupIdentity = getMemoryRowIdentity_(dup);
        if (dup === primaryRow || (dupIdentity && dupIdentity === primaryIdentity)) continue;
        batchUpdates.push({
          rowIndex: dup.rowIndex,
          updates: { ...dup, status: "superseded" },
        });
      }
      batchUpdates.push({
        rowIndex: primaryRow.rowIndex,
        updates: {
          ...primaryRow,
          _previousFingerprintHash: primaryRow.fingerprintHash,
          fingerprintHash,
          status: "accepted",
          clientName: clientName || primaryRow.clientName || "",
          dataSnapshot: mergeActionedSnapshotJson_(snap, {}, sessionUser, {
            actionKind: "acknowledged",
            actionTaken: "Acknowledged",
          }),
        },
      });
      await updateAlertMemoryRowsBatch(sheets, acId, batchUpdates);
    } else {
      const ackSummary = alertData?.heading || alertData?.detail || alertData?.summary?.summary || "Acknowledged proactive alert";
      await appendAlertMemoryRow(sheets, acId, {
        fingerprintHash, alertType: alertData?.alertType || effectiveAlertKey.split("|")[0] || "proactive", clientName: clientName || "", alertSummary: ackSummary,
        cachedOptionsJSON: "", status: "accepted", ignoreReason: "", dataSnapshot: mergeActionedSnapshotJson_(alertData || { alertKey: effectiveAlertKey }, {}, sessionUser, {
          actionKind: "acknowledged",
          actionTaken: "Acknowledged",
        })
      });
    }

    const handledByHash = {};
    for (const h of hashesToMark) {
      if (h) handledByHash[h] = "accepted";
    }
    if (Object.keys(handledByHash).length > 0) {
      await updateHandledAlertHashesBatch(acId, handledByHash);
    }

    const canRemoveClient = (cName) => req.isSystemAuthorized || !sessionUser || sessionUser.isAdmin || isUserAuthorizedForClient(sessionUser, cName);
    await removeResolvedProactiveFromCaches_({ sessionId, targetIds: Array.from(targetIdsSet), canRemoveClient });
    scheduleWaitUntil_(async () => {
      const { mirrorAcceptedAlertToPulseAlerts } = await import("./relationalAlertsService.js");
      await mirrorAcceptedAlertToPulseAlerts({
        alert: alertData || { alertKey: effectiveAlertKey, clientName: clientName || "" },
        fingerprintHash,
        clientName: clientName || "",
        actionKind: "acknowledged",
        actionTaken: "Acknowledged",
        sessionUser,
      });
    }, 0);

    logPmaActivity(sheets, {
      automationCommanderSheetId: acId,
      clientName: clientName || "",
      category: getProactiveActivityCategory_(effectiveAlertKey),
      action: "Proactive Alert Acknowledged",
      summary: `Acknowledged proactive alert (${effectiveAlertKey}) for ${clientName || "Client"}`,
      details: { alertKey: effectiveAlertKey, clientName },
      userEmail: sessionUser?.email || "",
      fingerprintHash,
      alertKey: effectiveAlertKey,
    });

    return res.status(200).json({ success: true });
  } catch (err) {
    return res.status(500).json({ success: false, error: err.message });
  }
}

export async function handleResolveProactiveAlert(req, res, sheets) {
  const { alertKey, clientName, sessionId, resolution, automationCommanderSheetId: acId, alertData, rowIndex } = req.body;
  const effectiveAlertKey = alertKey || alertData?.alertKey || "";
  if (!effectiveAlertKey || !acId) return res.status(400).json({ success: false, error: "Missing alertKey or automationCommanderSheetId" });
  const sessionUser = getSessionUser(req);
  if (!req.isSystemAuthorized && sessionUser && !sessionUser.isAdmin) {
    if (!clientName || !isUserAuthorizedForClient(sessionUser, clientName)) {
      return res.status(403).json({ success: false, error: "Forbidden: Access denied to this client." });
    }
  }
  try {
    const fingerprintHash = createHash("sha256").update(effectiveAlertKey).digest("hex").substring(0, 16);
    const rawLegacyKey = alertData?.legacyAlertKey || alertData?.metadata?.legacyAlertKey || "";
    const legacyFingerprintHash = rawLegacyKey ? createHash("sha256").update(rawLegacyKey).digest("hex").substring(0, 16) : null;

    await ensureAlertMemoryTab(sheets, acId);
    const memoryRows = await queryAlertMemoryTargeted(sheets, acId, {
      hashes: [fingerprintHash, legacyFingerprintHash].filter(Boolean),
      category: "proactive",
      ...(clientName ? { clientName } : {}),
    });
    const candidateMatches = findMatchingProactiveMemoryCandidates_(memoryRows, {
      alertKey: effectiveAlertKey,
      fingerprintHash,
      clientName,
      rowIndex,
      alertData,
      sessionUser,
      isSystemAuthorized: req.isSystemAuthorized,
    });

    const targetIdsSet = new Set([effectiveAlertKey, fingerprintHash]);
    if (rawLegacyKey) targetIdsSet.add(rawLegacyKey);
    if (legacyFingerprintHash) targetIdsSet.add(legacyFingerprintHash);
    if (rowIndex != null) targetIdsSet.add(String(rowIndex));

    const hashesToMark = new Set([fingerprintHash]);

    for (const c of candidateMatches) {
      if (c.fingerprintHash) {
        targetIdsSet.add(c.fingerprintHash);
        hashesToMark.add(c.fingerprintHash);
      }
      if (c.rowIndex != null) targetIdsSet.add(String(c.rowIndex));
      try {
        const s = JSON.parse(c.dataSnapshot || "{}");
        if (s.alertKey) targetIdsSet.add(s.alertKey);
        if (s.legacyAlertKey) targetIdsSet.add(s.legacyAlertKey);
        if (s.metadata?.legacyAlertKey) targetIdsSet.add(s.metadata.legacyAlertKey);
      } catch (_) { }
    }

    if (candidateMatches.length > 0) {
      const primaryRow = candidateMatches[0];
      let snapObj = {};
      try { snapObj = JSON.parse(primaryRow.dataSnapshot || "{}"); } catch (e) { }
      if (alertData) snapObj = { ...snapObj, ...alertData };
      snapObj.resolution = resolution;

      const primaryIdentity = getMemoryRowIdentity_(primaryRow);
      const batchUpdates = [];
      for (const dup of candidateMatches.slice(1)) {
        const dupIdentity = getMemoryRowIdentity_(dup);
        if (dup === primaryRow || (dupIdentity && dupIdentity === primaryIdentity)) continue;
        batchUpdates.push({
          rowIndex: dup.rowIndex,
          updates: { ...dup, status: "superseded" },
        });
      }
      batchUpdates.push({
        rowIndex: primaryRow.rowIndex,
        updates: {
          ...primaryRow,
          _previousFingerprintHash: primaryRow.fingerprintHash,
          fingerprintHash,
          status: "accepted",
          clientName: clientName || primaryRow.clientName || "",
          dataSnapshot: mergeActionedSnapshotJson_(snapObj, {}, sessionUser, {
            actionKind: "actioned",
            actionTaken: resolution || "Resolved",
          }),
        },
      });
      await updateAlertMemoryRowsBatch(sheets, acId, batchUpdates);
    } else {
      const snapObj = alertData ? { ...alertData, resolution } : { resolution, alertKey: effectiveAlertKey };
      const resSummary = alertData?.heading || alertData?.detail || resolution || "Resolved proactive alert";
      await appendAlertMemoryRow(sheets, acId, {
        fingerprintHash, alertType: alertData?.alertType || effectiveAlertKey.split("|")[0] || "proactive", clientName: clientName || "", alertSummary: resSummary,
        cachedOptionsJSON: "", status: "accepted", ignoreReason: "", dataSnapshot: mergeActionedSnapshotJson_(snapObj, {}, sessionUser, {
          actionKind: "actioned",
          actionTaken: resolution || "Resolved",
        })
      });
    }

    const handledByHash = {};
    for (const h of hashesToMark) {
      if (h) handledByHash[h] = "accepted";
    }
    if (Object.keys(handledByHash).length > 0) {
      await updateHandledAlertHashesBatch(acId, handledByHash);
    }

    const canRemoveClient = (cName) => req.isSystemAuthorized || !sessionUser || sessionUser.isAdmin || isUserAuthorizedForClient(sessionUser, cName);
    await removeResolvedProactiveFromCaches_({ sessionId, targetIds: Array.from(targetIdsSet), canRemoveClient });

    logPmaActivity(sheets, {
      automationCommanderSheetId: acId,
      clientName: clientName || "",
      category: getProactiveActivityCategory_(effectiveAlertKey),
      action: "Proactive Alert Resolved",
      summary: `Resolved proactive alert (${effectiveAlertKey}) for ${clientName || "Client"}: ${resolution || "Resolved"}`,
      details: { alertKey: effectiveAlertKey, resolution, clientName },
      userEmail: sessionUser?.email || "",
      fingerprintHash,
      alertKey: effectiveAlertKey,
    });
    scheduleWaitUntil_(async () => {
      const { mirrorAcceptedAlertToPulseAlerts } = await import("./relationalAlertsService.js");
      await mirrorAcceptedAlertToPulseAlerts({
        alert: alertData || { alertKey: effectiveAlertKey, clientName: clientName || "" },
        fingerprintHash,
        clientName: clientName || "",
        actionKind: "actioned",
        actionTaken: resolution || "Resolved",
        sessionUser,
      });
    }, 0);

    return res.status(200).json({ success: true });
  } catch (err) {
    return res.status(500).json({ success: false, error: err.message });
  }
}

export async function handleBulkAcknowledgeProactiveAlerts(req, res, sheets) {
  const { alertKeys = [], alerts: rawAlerts = [], clientName, sessionId, automationCommanderSheetId: acId } = req.body;
  if (Array.isArray(rawAlerts) && rawAlerts.length > 500) {
    return res.status(400).json({ success: false, error: "Too many alerts in batch (max 500)." });
  }
  if (Array.isArray(alertKeys) && alertKeys.length > 500) {
    return res.status(400).json({ success: false, error: "Too many alert keys in batch (max 500)." });
  }
  const itemsToProcess = [];
  const seenKeys = new Set();
  if (Array.isArray(rawAlerts) && rawAlerts.length > 0) {
    for (const a of rawAlerts) {
      if (!a) continue;
      const k = a.alertKey || "";
      if (k) seenKeys.add(k);
      itemsToProcess.push({
        alertKey: k,
        alertData: a,
        rowIndex: a.rowIndex ?? null,
        clientName: a.clientName || clientName || "",
      });
    }
  }
  if (Array.isArray(alertKeys)) {
    for (const k of alertKeys) {
      if (!k || seenKeys.has(k)) continue;
      seenKeys.add(k);
      itemsToProcess.push({
        alertKey: k,
        alertData: null,
        rowIndex: null,
        clientName: clientName || "",
      });
    }
  }

  if (itemsToProcess.length === 0 || !acId) {
    return res.status(400).json({ success: false, error: "Missing alertKeys or automationCommanderSheetId" });
  }
  const sessionUser = getSessionUser(req);
  if (!req.isSystemAuthorized && sessionUser && !sessionUser.isAdmin) {
    for (const item of itemsToProcess) {
      const targetClient = item.clientName || clientName;
      if (!targetClient || !isUserAuthorizedForClient(sessionUser, targetClient)) {
        return res.status(403).json({ success: false, error: "Forbidden: Access denied to this client." });
      }
    }
  }
  try {
    await ensureAlertMemoryTab(sheets, acId);
    const bulkHashes = new Set();
    const bulkClients = new Set();
    if (clientName) bulkClients.add(clientName);
    for (const item of itemsToProcess) {
      const ek = item.alertKey || item.alertData?.alertKey || "";
      const lk = item.alertData?.legacyAlertKey || item.alertData?.metadata?.legacyAlertKey || "";
      if (ek) bulkHashes.add(createHash("sha256").update(ek).digest("hex").substring(0, 16));
      if (lk) bulkHashes.add(createHash("sha256").update(lk).digest("hex").substring(0, 16));
      if (item.alertData?.fingerprintHash) bulkHashes.add(item.alertData.fingerprintHash);
      if (item.clientName) bulkClients.add(item.clientName);
    }
    const memoryRows = await queryAlertMemoryTargeted(sheets, acId, {
      hashes: [...bulkHashes],
      category: "proactive",
      clientNames: [...bulkClients],
    });
    const hashesToRemoveSet = new Set();
    const hashesToMarkHandled = {};
    const updateBatchItems = [];
    const appendItems = [];
    const queuedRowIndices = new Set();

    for (const item of itemsToProcess) {
      const effectiveAlertKey = item.alertKey || item.alertData?.alertKey || "";
      const fingerprintHash = effectiveAlertKey ? createHash("sha256").update(effectiveAlertKey).digest("hex").substring(0, 16) : (item.alertData?.fingerprintHash || "");
      const rawLegacyKey = item.alertData?.legacyAlertKey || item.alertData?.metadata?.legacyAlertKey || "";
      const legacyFingerprintHash = rawLegacyKey ? createHash("sha256").update(rawLegacyKey).digest("hex").substring(0, 16) : null;

      if (effectiveAlertKey) hashesToRemoveSet.add(effectiveAlertKey);
      if (rawLegacyKey) hashesToRemoveSet.add(rawLegacyKey);
      if (fingerprintHash) {
        hashesToRemoveSet.add(fingerprintHash);
        hashesToMarkHandled[fingerprintHash] = "accepted";
      }
      if (legacyFingerprintHash) {
        hashesToRemoveSet.add(legacyFingerprintHash);
        hashesToMarkHandled[legacyFingerprintHash] = "accepted";
      }
      if (item.rowIndex != null) hashesToRemoveSet.add(String(item.rowIndex));

      const candidateMatches = findMatchingProactiveMemoryCandidates_(memoryRows, {
        alertKey: effectiveAlertKey,
        fingerprintHash,
        clientName: item.clientName || clientName,
        rowIndex: item.rowIndex,
        alertData: item.alertData,
        sessionUser,
        isSystemAuthorized: req.isSystemAuthorized,
      });

      for (const c of candidateMatches) {
        if (c.fingerprintHash) {
          hashesToRemoveSet.add(c.fingerprintHash);
          hashesToMarkHandled[c.fingerprintHash] = "accepted";
        }
        if (c.rowIndex != null) hashesToRemoveSet.add(String(c.rowIndex));
        try {
          const s = JSON.parse(c.dataSnapshot || "{}");
          if (s.alertKey) hashesToRemoveSet.add(s.alertKey);
          if (s.legacyAlertKey) hashesToRemoveSet.add(s.legacyAlertKey);
          if (s.metadata?.legacyAlertKey) hashesToRemoveSet.add(s.metadata.legacyAlertKey);
        } catch (_) { }
      }

      if (candidateMatches.length > 0) {
        const primaryRow = candidateMatches[0];
        let snap = {};
        try { snap = JSON.parse(primaryRow.dataSnapshot || "{}"); } catch (e) { }
        if (item.alertData) snap = { ...snap, ...item.alertData };

        // Supersede duplicates first so primaryRow remains authoritative
        const primaryIdentity = getMemoryRowIdentity_(primaryRow);
        for (const dup of candidateMatches.slice(1)) {
          const dupIdentity = getMemoryRowIdentity_(dup);
          if (dup === primaryRow || (dupIdentity && dupIdentity === primaryIdentity) || (dupIdentity && queuedRowIndices.has(dupIdentity))) continue;
          if (dupIdentity) queuedRowIndices.add(dupIdentity);
          updateBatchItems.push({
            rowIndex: dup.rowIndex,
            updates: {
              ...dup,
              status: "superseded"
            }
          });
        }
        if (!primaryIdentity || !queuedRowIndices.has(primaryIdentity)) {
          if (primaryIdentity) queuedRowIndices.add(primaryIdentity);
          updateBatchItems.push({
            rowIndex: primaryRow.rowIndex,
            updates: {
              ...primaryRow,
              _previousFingerprintHash: primaryRow.fingerprintHash,
              fingerprintHash: fingerprintHash || primaryRow.fingerprintHash,
              status: "accepted",
              clientName: item.clientName || clientName || primaryRow.clientName || "",
              dataSnapshot: mergeActionedSnapshotJson_(snap, {}, sessionUser, {
                actionKind: "acknowledged",
                actionTaken: "Acknowledged",
              }),
            }
          });
        }
      } else if (fingerprintHash) {
        const bulkAckSummary = item.alertData?.heading || item.alertData?.detail || item.alertData?.summary?.summary || "Acknowledged proactive alert";
        appendItems.push({
          fingerprintHash,
          alertType: item.alertData?.alertType || (effectiveAlertKey ? effectiveAlertKey.split("|")[0] : "") || "proactive",
          clientName: item.clientName || clientName || "",
          alertSummary: bulkAckSummary,
          cachedOptionsJSON: "",
          status: "accepted",
          ignoreReason: "",
          dataSnapshot: mergeActionedSnapshotJson_(item.alertData || { alertKey: effectiveAlertKey }, {}, sessionUser, {
            actionKind: "acknowledged",
            actionTaken: "Acknowledged",
          }),
        });
      }
    }

    if (updateBatchItems.length > 0) {
      await updateAlertMemoryRowsBatch(sheets, acId, updateBatchItems);
    }
    if (appendItems.length > 0) {
      await appendAlertMemoryRowsBatch(sheets, acId, appendItems);
    }
    if (Object.keys(hashesToMarkHandled).length > 0) {
      await updateHandledAlertHashesBatch(acId, hashesToMarkHandled);
    }

    const canRemoveClient = (cName) => req.isSystemAuthorized || !sessionUser || sessionUser.isAdmin || isUserAuthorizedForClient(sessionUser, cName);
    await removeResolvedProactiveFromCaches_({ sessionId, targetIds: Array.from(hashesToRemoveSet), canRemoveClient });

    logPmaActivity(sheets, {
      automationCommanderSheetId: acId,
      clientName: clientName || "",
      category: "TRIAGE",
      action: "Proactive Alerts Acknowledged",
      summary: `Acknowledged ${itemsToProcess.length} proactive alerts for ${clientName || "Client"}`,
      details: { alertKeysCount: itemsToProcess.length, clientName },
      userEmail: sessionUser?.email || "",
    });

    return res.status(200).json({ success: true, count: itemsToProcess.length });
  } catch (err) {
    return res.status(500).json({ success: false, error: err.message });
  }
}

export async function handleUnignoreAlert(req, res, sheets) {
  const { fingerprintHash, automationCommanderSheetId } = req.body;
  if (!fingerprintHash || !automationCommanderSheetId) return res.status(400).json({ success: false, error: "Missing required fields" });
  const sessionUser = getSessionUser(req);
  try {
    await ensureAlertMemoryTab(sheets, automationCommanderSheetId);
    const memoryRows = await queryAlertMemoryTargeted(sheets, automationCommanderSheetId, {
      hashes: [fingerprintHash],
    });
    const memoryRow = findMemoryRow(memoryRows, fingerprintHash);
    if (!memoryRow) return res.status(404).json({ success: false, error: "Alert not found in memory" });
    if (!req.isSystemAuthorized && (!sessionUser || (!sessionUser.isAdmin && !isUserAuthorizedForClient(sessionUser, memoryRow.clientName)))) {
      return res.status(403).json({ success: false, error: "Forbidden: Access denied to this client's alert." });
    }

    if (memoryRow.cachedOptionsJSON) {
      await updateAlertMemoryRow(sheets, automationCommanderSheetId, memoryRow.rowIndex, {
        ...memoryRow, status: "cached", ignoreReason: "",
      });
    } else if (await isSupabaseControlPlaneActive()) {
      await deleteAlertMemoryEntryByHash(sheets, automationCommanderSheetId, fingerprintHash);
    } else {
      await deleteAlertMemoryRows(sheets, automationCommanderSheetId, [memoryRow.rowIndex]);
    }

    logPmaActivity(sheets, {
      automationCommanderSheetId,
      clientName: memoryRow.clientName || "",
      category: "TRIAGE",
      action: "Unignore Alert",
      summary: `Unignored alert: ${memoryRow.alertType || memoryRow.alertSummary}`,
      details: { fingerprintHash, alertType: memoryRow.alertType, clientName: memoryRow.clientName }
    });
    scheduleWaitUntil_(async () => {
      const { mirrorUnignoreAlertToPulseAlerts } = await import("./relationalAlertsService.js");
      await mirrorUnignoreAlertToPulseAlerts({
        fingerprintHash,
        clientName: memoryRow.clientName || "",
      });
    }, 0);
    scheduleWaitUntil_(async () => {
      let snap = null;
      try { snap = memoryRow.dataSnapshot ? JSON.parse(memoryRow.dataSnapshot) : null; } catch (_) { }
      const invKey = String(snap?.invoiceNo || snap?.summary?.invoiceNo || snap?.data?.accounting?.[5] || "").replace(/^['#]+/, "").trim();
      const txKey = String(snap?.transactionId || snap?.appId || snap?.summary?.transactionId || snap?.summary?.appId || snap?.data?.accounting?.[6] || "").replace(/^['#]+/, "").trim();
      if (snap?.permanentlyIgnoredInInbox && (invKey || txKey)) {
        const { resolveSupabaseSheetContext } = await import("./masterEngineService.js");
        const { unignoreAccountingItemsForClient } = await import("./ignoredAccountingItemsService.js");
        const sbCtx = await resolveSupabaseSheetContext({ clientName: memoryRow.clientName || "" }).catch(() => null);
        if (sbCtx?.clientId) {
          await unignoreAccountingItemsForClient({
            clientId: sbCtx.clientId,
            clientName: memoryRow.clientName || "",
            clientSheetId: sbCtx.clientSheetId || "",
            masterSheetId: sbCtx.masterSheetId || "",
            itemType: invKey ? "invoice" : "direct_cost",
            itemKeys: [invKey || txKey],
            sessionUser,
            sheets,
          }).catch(() => {});
        }
      }
      await recordAlertUnignoreFeedback({
        clientName: memoryRow.clientName || "",
        alert: snap || { alertType: memoryRow.alertType, clientName: memoryRow.clientName },
        userEmail: sessionUser?.email || "",
      });
    }, 0);

    return res.status(200).json({ success: true, message: "Alert un-ignored" });
  } catch (err) {
    return res.status(500).json({ success: false, error: err.message });
  }
}

export function parseIgnoredTimestampMs_(ts) {
  if (!ts) return 0;
  if (ts instanceof Date) {
    const ms = ts.getTime();
    return Number.isFinite(ms) ? ms : 0;
  }
  const str = String(ts).trim();
  if (!str) return 0;
  if (str.includes("T") || /\d{1,2}:\d{2}/.test(str)) {
    const parsed = Date.parse(str);
    if (Number.isFinite(parsed)) return parsed;
  }
  const sheetDate = parseSheetDate(str);
  if (sheetDate) {
    const ms = sheetDate.getTime();
    if (Number.isFinite(ms)) return ms;
  }
  const fallback = Date.parse(str);
  return Number.isFinite(fallback) ? fallback : 0;
}

export async function handleGetIgnoredAlerts(req, res, sheets) {
  const automationCommanderSheetId = req.body.automationCommanderSheetId || req.query.automationCommanderSheetId;
  if (!automationCommanderSheetId) return res.status(400).json({ success: false, error: "Missing automationCommanderSheetId" });
  try {
    await ensureAlertMemoryTab(sheets, automationCommanderSheetId);
    const memoryRows = await queryAlertMemoryTargeted(sheets, automationCommanderSheetId, {
      statuses: ["ignored", "superseded"],
    });
    const todayIso = new Date().toISOString().slice(0, 10);
    /** @type {any[]} */
    let ignoredAlerts = memoryRows
      .filter(r => r.status === "ignored" || (r.status === "superseded" && r.ignoreReason))
      .map(r => {
        let snap = {};
        try { snap = r.dataSnapshot ? JSON.parse(r.dataSnapshot) : {}; } catch { snap = {}; }
        const revDate = /^\d{4}-\d{2}-\d{2}$/.test(String(snap?.reviewAfterDate || "").trim())
          ? String(snap.reviewAfterDate).trim()
          : "";
        const ignoredAt = String(snap?.ignoredAt || r.lastSeen || r.firstSeen || "").trim();
        const ignoredBy = String(snap?.ignoredByName || snap?.ignoredByEmail || "").trim();
        return {
          fingerprintHash: r.fingerprintHash,
          alertType: r.alertType,
          flagType: snap?.flagType || r.alertType,
          clientName: r.clientName,
          alertSummary: r.alertSummary,
          ignoreReason: r.ignoreReason,
          firstSeen: r.firstSeen,
          lastSeen: r.lastSeen,
          ignoredAt,
          ignoredBy,
          isSensitiveCategory: Boolean(snap?.isSensitiveCategory || snap?.metadata?.isSensitiveCategory),
          targetRowKey: String(snap?.metadata?.targetRowKey || "").trim(),
          status: r.status,
          reviewAfterDate: revDate,
          isReviewDue: Boolean(revDate && revDate <= todayIso),
        };
      });

    const sessionUser = req._liveSessionUser || (await resolveLiveSessionUser(req, res));
    if (!sessionUser) {
      return res.status(401).json({ success: false, error: "Unauthorized: Active session required" });
    }
    if (!sessionUser.isAdmin) {
      const assignedList = Array.isArray(sessionUser.assignedClients) ? sessionUser.assignedClients : [];
      const allowSalaries = canViewSalariesAndDividends(sessionUser);
      ignoredAlerts = ignoredAlerts.filter(a =>
        assignedList.some(assigned => matchesClientName(assigned, a.clientName)) &&
        !ADMIN_ONLY_ALERT_TYPES.has(a.alertType) &&
        (allowSalaries || (a.alertType !== "salary_forecast_in_actual_month" && a.alertType !== "unlinked_commission_payee" && a.alertType !== "commission_payable_on_payment" && !(a.alertType === "stale_cash_recon_carryover" && (a.isSensitiveCategory || a.metadata?.isSensitiveCategory || ["salaries_adjustment", "dividends_adjustment"].includes(a.targetRowKey || a.metadata?.targetRowKey)))))
      ).map((a) => ({
        ...a,
        alertSummary: sanitizeSpreadsheetTerms(a.alertSummary || ""),
        ignoreReason: sanitizeSpreadsheetTerms(a.ignoreReason || ""),
      }));
    }

    ignoredAlerts.sort((a, b) => {
      const bMs = parseIgnoredTimestampMs_(b.ignoredAt || b.lastSeen || b.firstSeen);
      const aMs = parseIgnoredTimestampMs_(a.ignoredAt || a.lastSeen || a.firstSeen);
      if (bMs !== aMs) return bMs - aMs;
      const aActive = a.status === "ignored" ? 1 : 0;
      const bActive = b.status === "ignored" ? 1 : 0;
      return bActive - aActive;
    });

    return res.status(200).json({ success: true, ignoredAlerts });
  } catch (err) {
    return res.status(500).json({ success: false, error: err.message });
  }
}

export async function handleGetProactiveAlerts(req, res, sheets) {
  const acId = req.body.automationCommanderSheetId || req.query.automationCommanderSheetId;
  if (!acId) return res.status(400).json({ success: false, error: "Missing automationCommanderSheetId" });
  try {
    await ensureAlertMemoryTab(sheets, acId);
    const [all, handledMap, excludedClientNamesSet] = await Promise.all([
      queryAlertMemoryTargeted(sheets, acId, {
        category: "proactive",
        ...(req.body?.clientName ? { clientName: req.body.clientName } : {}),
      }),
      readHandledAlertHashes(sheets, acId, false),
      getExcludedClientNamesSet(),
    ]);
    const isClientExcluded = (name) => excludedClientNamesSet.has(String(name || "").trim().toLowerCase());
    const PROACTIVE_HANDLED_STATUSES = new Set(["accepted", "ignored", "task"]);
    const metaFields = [
      "jobName", "endClientName", "confirmedRow", "revenue", "startDate", "endDate",
      "frequencyDays", "lastInvoiceDate", "expectedByDate", "timestamp", "sequenceType", "summary", "jobInfo", "detailsSnippet",
      "childRowNum", "clientJobStr", "pipelineRow", "likelihood", "copiedToConf", "jobType",
      "possibleMatchInvoiceNo", "possibleMatchAmount", "possibleMatchSentDate", "possibleMatchConfidence", "possibleMatchConfirmedRow", "possibleMatchParentRow", "possibleMatchJobUuid", "possibleMatchJobClient", "possibleMatchJobName", "possibleMatchJobProjectCode", "possibleMatchRetainerSeriesId", "possibleMatchVatAmount", "possibleMatchStatus", "possibleMatchCase", "possibleMatchRetainerFeeAmount", "possibleMatchAdjustmentAmount", "possibleMatchAdjustmentSummary",
      "uninvoicedAmount", "projectCode", "draftCount", "draftTotal", "stableJobKey", "isRetainer", "tab", "jobUuid",
      "directCosts", "unreceivedAmount", "placeholderCount", "placeholderTotal",
      "manualPlaceholderCount", "manualPlaceholderTotal", "manualPlaceholderFee", "manualPlaceholderRecharged",
      "autoPlaceholderCount", "autoPlaceholderTotal", "actualTotalInvoiced", "actualFeeInvoiced", "actualRechargedInvoiced",
      "feeRevenue", "rechargedExpenses", "billableBudget", "feeInvoiced", "rechargedInvoiced", "uninvoicedFee", "uninvoicedRecharged", "rechargedDiff",
      "totalInvoiced", "totalExpenses", "diff", "childExp", "expectedForRow",
      "categoryName", "cleanName", "quarantineRow",
      "slotNum", "invoiceRef", "amount", "sentDate",
      "errorSnippet", "occurrenceCount", "category", "rawSnippet", "entityKey", "fieldName", "transition1", "transition2", "conflictType", "suggestion", "rawLogSnippet", "invoiceNo"
    ];

    /** @type {any[]} */
    let active = all
      .filter(r => {
        if (isClientExcluded(r.clientName)) return false;
        if (r.category !== "proactive" || r.status !== "cached" || !KNOWN_PROACTIVE_ALERT_TYPES.has(r.alertType)) return false;
        if (r.fingerprintHash && PROACTIVE_HANDLED_STATUSES.has(handledMap?.[r.fingerprintHash])) return false;
        return true;
      })
      .map(r => {
        let alert = {};
        try { alert = JSON.parse(r.dataSnapshot || "{}"); } catch (e) { alert = {}; }
        const metadata = { ...(alert.metadata || {}) };
        for (const f of metaFields) { if (alert[f] !== undefined) metadata[f] = alert[f]; }
        return {
          ...alert,
          fingerprintHash: r.fingerprintHash,
          rowIndex: r.rowIndex,
          clientName: alert.clientName || r.clientName,
          alertType: alert.alertType || r.alertType,
          metadata,
          firstSeen: r.firstSeen,
          lastSeen: r.lastSeen
        };
      })
      .filter((/** @type {any} */ a) => {
        if (isClientExcluded(a.clientName)) return false;
        if (!handledMap) return true;
        if (a.fingerprintHash && PROACTIVE_HANDLED_STATUSES.has(handledMap[a.fingerprintHash])) return false;
        if (a.alertKey) {
          const keyHash = createHash("sha256").update(a.alertKey).digest("hex").substring(0, 16);
          if (PROACTIVE_HANDLED_STATUSES.has(handledMap[keyHash])) return false;
        }
        const legKey = a.legacyAlertKey || a.metadata?.legacyAlertKey;
        if (legKey) {
          const legHash = createHash("sha256").update(legKey).digest("hex").substring(0, 16);
          if (handledMap[legHash] === "ignored") return false;
        }
        return true;
      });

    active = active.filter(a => !isFinishedUninvoicedNewJobAlert(a));

    // Precedence rule: "uninvoiced_revenue" takes precedence over "uninvoiced_new_job" for the same job
    const completedRevenueKeys = new Set();
    all.forEach(r => {
      if (r.alertType === "uninvoiced_revenue" && (r.status === "cached" || r.status === "task" || r.status === "accepted" || r.status === "pending_automation")) {
        try {
          const snap = JSON.parse(r.dataSnapshot || "{}");
          const jobKey = snap.stableJobKey || snap.metadata?.stableJobKey;
          if (jobKey) completedRevenueKeys.add(`${r.clientName}:::${jobKey}`);
        } catch (e) { }
      }
    });

    if (completedRevenueKeys.size > 0) {
      active = active.filter(a => {
        if (a.alertType === "uninvoiced_new_job") {
          const k = `${a.clientName}:::${a.stableJobKey || a.metadata?.stableJobKey}`;
          if (completedRevenueKeys.has(k)) return false;
        }
        return true;
      });
    }

    const sessionUser = req._liveSessionUser || (await resolveLiveSessionUser(req, res));
    if (!sessionUser) {
      return res.status(401).json({ success: false, error: "Unauthorized: Active session required" });
    }
    if (!sessionUser.isAdmin) {
      const assignedList = Array.isArray(sessionUser.assignedClients) ? sessionUser.assignedClients : [];
      const allowSalaries = canViewSalariesAndDividends(sessionUser);
      active = active.filter(a => {
        if (!allowSalaries && (a.alertType === "salary_forecast_in_actual_month" || a.alertType === "unlinked_commission_payee" || a.alertType === "commission_payable_on_payment" || (a.alertType === "stale_cash_recon_carryover" && (a.isSensitiveCategory || a.metadata?.isSensitiveCategory || ["salaries_adjustment", "dividends_adjustment"].includes(a.metadata?.targetRowKey))))) return false;
        return assignedList.some(assigned => matchesClientName(assigned, a.clientName)) &&
          !ADMIN_ONLY_ALERT_TYPES.has(a.alertType);
      });
    }

    const countsByClient = {};
    for (const a of active) {
      countsByClient[a.clientName] = (countsByClient[a.clientName] || 0) + 1;
    }
    const clientFilter = req.body.clientName;
    const alerts = clientFilter ? active.filter(a => a.clientName === clientFilter) : active;

    // Self-heal any cached revenue_mismatch / direct_costs_mismatch alerts that had serial-number endDate formatted as "1-Jan-XX"
    const corruptedAlerts = alerts.filter(a =>
      (a.alertType === "direct_costs_mismatch" || a.alertType === "revenue_mismatch") &&
      /^1-Jan-\d{2}$/.test(String(a.endDate || a.metadata?.endDate || "").trim()) &&
      !a._endDateVerified &&
      Number(a.confirmedRow || a.metadata?.confirmedRow) > 1
    );
    if (corruptedAlerts.length > 0) {
      try {
        const allClientsData = await getAllClients(sheets, { isAdmin: true }, false, acId);
        const clientsObj = allClientsData?.clientsObj || {};
        const byClient = new Map();
        for (const ca of corruptedAlerts) {
          if (!byClient.has(ca.clientName)) byClient.set(ca.clientName, []);
          byClient.get(ca.clientName).push(ca);
        }
        const memoryUpdates = [];
        const sbPro = getSupabaseAdmin();
        const supaCtrlActive = await isSupabaseControlPlaneActive().catch(() => false);
        for (const [cName, cAlerts] of byClient.entries()) {
          const cMeta = clientsObj[cName];
          const cSheetId = cMeta?.clientSheetId;
          const useSupaEndDate = Boolean(sbPro && cMeta?.clientId && (supaCtrlActive || cMeta?.clientMode === "supabase"));
          let relJobByRow = new Map();
          let relJobById = new Map();
          let amCol = null;
          if (useSupaEndDate) {
            const { data: jobRows } = await fetchAllPagedRows((from, to) =>
              sbPro
                .from("pulse_jobs")
                .select("id, sheet_row_num, end_date")
                .eq("client_id", cMeta.clientId)
                .eq("tab_type", "confirmed")
                .order("id", { ascending: true })
                .range(from, to)
            ).catch(() => ({ data: [] }));
            if (Array.isArray(jobRows) && jobRows.length > 0) {
              for (const jr of jobRows) {
                if (jr?.id) relJobById.set(jr.id, jr);
                if (jr?.sheet_row_num != null) relJobByRow.set(Number(jr.sheet_row_num), jr);
              }
            }
          }
          if (!useSupaEndDate || (relJobByRow.size === 0 && relJobById.size === 0)) {
            if (!sheets || !cSheetId || String(cSheetId).startsWith("sb-")) continue;
            const maxRow = Math.max(...cAlerts.map(x => Number(x.confirmedRow || x.metadata?.confirmedRow) || 2), 10) + 5;
            const amRes = await sheets.spreadsheets.values.get({
              spreadsheetId: cSheetId,
              range: `Confirmed!AM1:AM${maxRow}`,
              valueRenderOption: "UNFORMATTED_VALUE"
            });
            amCol = amRes.data?.values || [];
          }
          for (const ca of cAlerts) {
            let rawEnd = null;
            const jobUuidCand = ca.jobUuid || ca.metadata?.jobUuid || null;
            const confRowNum = Number(ca.confirmedRow || ca.metadata?.confirmedRow) || 2;
            if (relJobById.size > 0 || relJobByRow.size > 0) {
              const matchedJob = (jobUuidCand && relJobById.get(jobUuidCand)) || relJobByRow.get(confRowNum) || null;
              rawEnd = matchedJob?.end_date || null;
            } else if (amCol) {
              let rIdx = confRowNum - 1;
              while (rIdx > 1 && (amCol[rIdx]?.[0] === undefined || amCol[rIdx]?.[0] === "")) {
                rIdx--;
              }
              rawEnd = amCol[rIdx]?.[0];
            }
            if (rawEnd) {
              const fixedEnd = toSheetDateFormat(rawEnd);
              if (fixedEnd) {
                ca.endDate = fixedEnd;
                ca._endDateVerified = true;
                if (ca.metadata) ca.metadata.endDate = fixedEnd;
                const origMemRow = all.find((r) =>
                  (ca.fingerprintHash && r.fingerprintHash === ca.fingerprintHash) ||
                  (ca.rowIndex !== null && ca.rowIndex !== undefined && r.rowIndex === ca.rowIndex)
                );
                if (origMemRow) {
                  try {
                    const snap = JSON.parse(origMemRow.dataSnapshot || "{}");
                    snap.endDate = fixedEnd;
                    snap._endDateVerified = true;
                    if (snap.metadata) snap.metadata.endDate = fixedEnd;
                    memoryUpdates.push({
                      rowIndex: origMemRow.rowIndex,
                      updates: { ...origMemRow, dataSnapshot: JSON.stringify(snap) }
                    });
                  } catch (e) { }
                }
              }
            }
          }
        }
        if (memoryUpdates.length > 0) {
          await updateAlertMemoryRowsBatch(sheets, acId, memoryUpdates).catch(() => { });
        }
      } catch (healErr) {
        console.warn("Could not self-heal proactive alert endDate:", healErr.message);
      }
    }

    const hydratedAlertsOut = await hydrateRevenueMismatchPlaceholderInfo_(alerts);
    const sessionUserPro = req._liveSessionUser || (await resolveLiveSessionUser(req, res).catch(() => null));
    const isAdminPro = Boolean(sessionUserPro && !sessionUserPro.isReadOnly && (sessionUserPro.isAdmin || sessionUserPro.role === "Admin"));
    const finalAlertsOut = isAdminPro
      ? hydratedAlertsOut
      : sanitizeTriageAlertCollectionForNonAdmin_(hydratedAlertsOut);
    return res.status(200).json({ success: true, alerts: finalAlertsOut, countsByClient });
  } catch (err) {
    console.error(`❌ Error in get_proactive_alerts:`, err);
    const sessionUserErr = req?._liveSessionUser || null;
    const isAdminErr = Boolean(sessionUserErr && !sessionUserErr.isReadOnly && (sessionUserErr.isAdmin || sessionUserErr.role === "Admin"));
    return res.status(500).json({ success: false, error: isAdminErr ? err.message : sanitizeSpreadsheetTerms(err.message || "Failed to load proactive alerts.") });
  }
}