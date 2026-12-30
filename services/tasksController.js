import { createHash } from "crypto";
import { waitUntil } from "@vercel/functions";
import { redisClient } from "./redisClient";
import {
  buildAlertFingerprint, ensureAlertMemoryTab, queryAlertMemoryTargeted,
  findMemoryRow, updateAlertMemoryRow, updateAlertMemoryRowsBatch, appendAlertMemoryRow,
  appendAlertMemoryRowsBatch, updateHandledAlertHash, updateHandledAlertHashesBatch,
  updateAlertMemoryCacheInPlace
} from "./alertMemory";
import { logPmaActivity, fetchPmaActivity } from "./pmaLogger";
import { getSessionUser, resolveLiveSessionUser } from "./authService";
import { matchesClientName, isUserAuthorizedForClient, canViewSalariesAndDividends, isReadOnlySession } from "./userPermissions";
import {
  ADMIN_ONLY_ALERT_TYPES,
  KNOWN_PROACTIVE_ALERT_TYPES,
  sanitizeSpreadsheetTerms,
  sanitizeTriageOptionsForNonAdmin_,
  sanitizeTriageAlertCollectionForNonAdmin_,
  normalizeAlertNotesFromSnapshot,
  getReadableAlertTypeLabel,
  getAlertPriorityTier,
  stripRowInfo,
} from "../utils/helpers";
import { mergeActionedSnapshotJson_, restoreAlertToCacheAndSession, applyAlertRemovalToTriageData, PRECOMPUTED_KEY, prunePrecomputedInBackground_, buildScopedPrecomputedRemovalTargetIds_, buildClientScopedRemovalCheck_, TRIAGE_SESSION_TTL_SECONDS } from "./alertState";
import { invalidatePrecomputedMemoryCache, getExcludedClientNamesSet } from "./triageEngine";

async function assertAlertHashesOwnedByClient_({ sheets, acId, expectedByHash, sessionUser }) {
  if (!sheets || !acId || !expectedByHash || expectedByHash.size === 0) return;
  const existingRows = await queryAlertMemoryTargeted(sheets, acId, {
    hashes: Array.from(expectedByHash.keys()),
  }).catch(() => []);
  for (const row of existingRows || []) {
    if (!row?.fingerprintHash || !row?.clientName) continue;
    const expectedClient = expectedByHash.get(row.fingerprintHash);
    if (expectedClient && !matchesClientName(expectedClient, row.clientName)) {
      const err = new Error("Forbidden: Alert fingerprint does not belong to target client.");
      err.statusCode = 403;
      throw err;
    }
    if (!sessionUser?.isAdmin && !isUserAuthorizedForClient(sessionUser, row.clientName)) {
      const err = new Error("Forbidden: Not authorized to modify alerts for this client.");
      err.statusCode = 403;
      throw err;
    }
  }
}

function isTaskRestrictedForUser_(alertType, taskMeta, sessionUser) {
  if (sessionUser?.isAdmin) return false;
  const isAdminOnly = !!taskMeta?.isAdminOnly || ADMIN_ONLY_ALERT_TYPES.has(alertType);
  if (isAdminOnly) return true;
  if (!canViewSalariesAndDividends(sessionUser) && (alertType === "salary_forecast_in_actual_month" || alertType === "unlinked_commission_payee" || alertType === "commission_payable_on_payment" || (alertType === "stale_cash_recon_carryover" && (taskMeta?.isSensitiveCategory || ["salaries_adjustment", "dividends_adjustment"].includes(taskMeta?.targetRowKey))))) {
    return true;
  }
  return false;
}

function isTaskOwnedByUser_(taskMeta, sessionUser) {
  if (!sessionUser) return false;
  if (sessionUser.isAdmin || sessionUser.role === "Admin") return true;
  const userEmail = String(sessionUser.email || "").trim().toLowerCase();
  const userName = String(sessionUser.name || "").trim().toLowerCase();
  const taskEmail = String(taskMeta?.createdByEmail || taskMeta?.createdBy || "").trim().toLowerCase();
  const taskName = String(taskMeta?.createdByName || "").trim().toLowerCase();
  if (taskEmail && userEmail) return taskEmail === userEmail;
  if (!taskEmail && taskName && userName) return taskName === userName;
  return false;
}

function findMatchingTaskMemoryCandidates_(memoryRows, {
  fingerprintHash,
  legacyHash,
  alertKey,
  legacyAlertKey,
  rowIndex,
  clientName,
  alertType,
  isProactive,
}) {
  if (!Array.isArray(memoryRows) || memoryRows.length === 0) return [];
  const matches = memoryRows.filter(r => {
    if (clientName && r.clientName && r.clientName !== clientName) return false;
    if (fingerprintHash && r.fingerprintHash === fingerprintHash) return true;
    if (legacyHash && r.fingerprintHash === legacyHash) return true;
    if (isProactive || alertKey || legacyAlertKey) {
      try {
        const s = JSON.parse(r.dataSnapshot || "{}");
        const snapKey = s.alertKey || s.proactiveAlertKey || "";
        const snapLegacy = s.legacyAlertKey || s.metadata?.legacyAlertKey || "";
        if (alertKey && (snapKey === alertKey || snapLegacy === alertKey)) return true;
        if (legacyAlertKey && (snapKey === legacyAlertKey || snapLegacy === legacyAlertKey)) return true;
      } catch (_) { }
      if (rowIndex != null && r.rowIndex === Number(rowIndex) && r.category === "proactive" && (!alertType || !r.alertType || r.alertType === alertType || r.alertType === "proactive")) {
        return true;
      }
    }
    return false;
  });

  if (matches.length > 1) {
    matches.sort((a, b) => {
      const aExact = a.fingerprintHash === fingerprintHash ? 1 : 0;
      const bExact = b.fingerprintHash === fingerprintHash ? 1 : 0;
      if (aExact !== bExact) return bExact - aExact;
      if (legacyHash) {
        const aLeg = a.fingerprintHash === legacyHash ? 1 : 0;
        const bLeg = b.fingerprintHash === legacyHash ? 1 : 0;
        if (aLeg !== bLeg) return bLeg - aLeg;
      }
      return (b.rowIndex || 0) - (a.rowIndex || 0);
    });
  }
  return matches;
}

async function pruneTaskAlertsFromRedisCaches_({ sessionId, targetIds, canRemoveClient }) {
  if (!targetIds || targetIds.length === 0) return;
  if (sessionId && redisClient?.isOpen) {
    try {
      const sessionData = await redisClient.get(`triage_alerts:${sessionId}`);
      if (sessionData) {
        const parsed = JSON.parse(sessionData);
        const { removedCount } = applyAlertRemovalToTriageData(parsed, targetIds, canRemoveClient);
        if (removedCount > 0) {
          await redisClient.set(`triage_alerts:${sessionId}`, JSON.stringify(parsed), { EX: TRIAGE_SESSION_TTL_SECONDS });
        }
      }
    } catch (e) { }
  }
  invalidatePrecomputedMemoryCache();
  prunePrecomputedInBackground_({
    targetIds,
    canRemoveClient,
    label: "pruneTaskAlertsFromRedisCaches_",
  });
}

let _tasksMemoryCache = null;
let _tasksCachedAt = 0;

export async function updateTasksInCache(taskRows, remove = false) {
  const rows = Array.isArray(taskRows) ? taskRows : [taskRows];
  if (rows.length === 0) return;
  const now = Date.now();
  let tasks = _tasksMemoryCache;
  if (!tasks && redisClient?.isOpen) {
    try {
      const cached = await redisClient.get("triage_tasks_cache");
      if (cached) tasks = JSON.parse(cached);
    } catch (e) { }
  }
  if (!tasks) tasks = [];

  for (const updatedTaskRow of rows) {
    if (!updatedTaskRow || !updatedTaskRow.fingerprintHash) continue;
    const idx = tasks.findIndex(
      (t) =>
        t.fingerprintHash === updatedTaskRow.fingerprintHash &&
        (!t.clientName || !updatedTaskRow.clientName || matchesClientName(t.clientName, updatedTaskRow.clientName))
    );
    if (remove) {
      if (idx !== -1) tasks.splice(idx, 1);
    } else {
      if (idx !== -1) {
        tasks[idx] = { ...tasks[idx], ...updatedTaskRow };
      } else {
        tasks.push(updatedTaskRow);
      }
    }
  }
  _tasksMemoryCache = tasks;
  _tasksCachedAt = now;
  if (redisClient?.isOpen) {
    try {
      await redisClient.set("triage_tasks_cache", JSON.stringify(tasks), { EX: 86400 * 7 });
    } catch (e) { }
  }
}

export async function updateTaskInCache(updatedTaskRow, remove = false) {
  return updateTasksInCache([updatedTaskRow], remove);
}

export async function invalidateTasksCache() {
  _tasksMemoryCache = null;
  _tasksCachedAt = 0;
  if (redisClient?.isOpen) {
    try {
      await redisClient.del("triage_tasks_cache");
    } catch (e) { }
  }
}

export async function handleBulkCreateTasks(req, res, sheets) {
  const { alerts: alertsToTask, taskNote, snoozedUntil, automationCommanderSheetId: acId, sessionId } = req.body;
  if (!alertsToTask?.length || !acId) return res.status(400).json({ success: false, error: "Missing alerts or automationCommanderSheetId" });
  if (alertsToTask.length > 500) {
    return res.status(400).json({ success: false, error: "Too many alerts in batch (max 500)." });
  }

  const sessionUser = req._liveSessionUser || (await resolveLiveSessionUser(req, res)) || getSessionUser(req);
  if (!sessionUser) return res.status(401).json({ success: false, error: "Unauthorized: Active session required" });
  if (!req.isSystemAuthorized && isReadOnlySession(sessionUser)) {
    return res.status(403).json({ success: false, error: "Read-only session cannot create tasks." });
  }

  const createdByEmail = sessionUser.email || "";
  const createdByName = sessionUser.name || (sessionUser.email ? sessionUser.email.split("@")[0] : "");
  const now = new Date().toISOString();

  try {
    const results = [];
    const createdTaskRows = [];
    const taskMetaEntries = [];
    const statusByHash = {};
    const targetIdsToRemove = [];

    for (const alert of alertsToTask) {
      if (!sessionUser.isAdmin && (!alert.clientName || !isUserAuthorizedForClient(sessionUser, alert.clientName))) {
        results.push({ fingerprintHash: alert.fingerprintHash || null, error: "Access denied to this client" });
        continue;
      }
      try {
        const rawAlertKey = alert.alertKey || alert.proactiveAlertKey || "";
        const fingerprintHash = alert.fingerprintHash || (rawAlertKey ? createHash("sha256").update(rawAlertKey).digest("hex").substring(0, 16) : null) || buildAlertFingerprint(alert);
        const rawLegacyKey = alert.legacyAlertKey || alert.metadata?.legacyAlertKey || "";
        const legacyHash = rawLegacyKey ? createHash("sha256").update(rawLegacyKey).digest("hex").substring(0, 16) : null;
        const alertType = alert.type || alert.flagType || alert.alertType || "";
        if (isTaskRestrictedForUser_(alertType, { isAdminOnly: ADMIN_ONLY_ALERT_TYPES.has(alertType) }, sessionUser)) {
          results.push({ fingerprintHash: alert.fingerprintHash || null, error: "Access denied to restricted alert type" });
          continue;
        }
        const isProactiveAlert = Boolean(alert.isProactive || rawAlertKey || KNOWN_PROACTIVE_ALERT_TYPES.has(alertType));
        const isInfoAlert = Boolean(alert.isInfo || alert.category === "informational");
        const category = isProactiveAlert ? "proactive" : (isInfoAlert ? "informational" : "discrepancy");

        const taskRef = `TASK-${Date.now()}-${Math.random().toString(36).slice(2, 7).toUpperCase()}`;
        const taskKey = `${alert.clientName}||${alertType || "alert"}||${taskRef}`;
        const alertSummary = alert.summary?.summary || alert.heading || `${alertType || "alert"} ${alert.summary?.invoiceNo || ""} £${alert.summary?.amount || ""}`.trim();
        const isAdminOnly = ADMIN_ONLY_ALERT_TYPES.has(alertType);

        const taskRow = {
          fingerprintHash, alertType: alertType || "unknown",
          clientName: alert.clientName || "", alertSummary,
          cachedOptionsJSON: "",
          status: "task", taskNote: taskNote || "", taskKey,
          snoozedUntil: snoozedUntil || "",
          category,
          dataSnapshot: JSON.stringify({
            alertType,
            flagType: alert.flagType || "",
            masterSheetId: alert.masterSheetId || "",
            taskNote: taskNote || "",
            taskCreatedAt: now,
            createdByEmail,
            createdByName,
            snoozedByEmail: createdByEmail,
            snoozedByName: createdByName,
            snoozedAt: now,
            isAdminOnly,
            taskKey,
            snoozedUntil: snoozedUntil || "",
            isProactive: isProactiveAlert,
            proactiveAlertKey: rawAlertKey,
            alertKey: rawAlertKey || undefined,
            legacyAlertKey: rawLegacyKey || undefined,
            alertData: JSON.stringify(alert),
          }),
        };

        createdTaskRows.push(taskRow);
        taskMetaEntries.push({
          taskRow,
          fingerprintHash,
          legacyHash,
          alertKey: rawAlertKey,
          legacyAlertKey: rawLegacyKey,
          rowIndex: alert.rowIndex ?? null,
          clientName: alert.clientName || "",
          alertType,
          isProactive: isProactiveAlert,
        });
        statusByHash[fingerprintHash] = "task";
        if (legacyHash) statusByHash[legacyHash] = "task";

        for (const sid of buildScopedPrecomputedRemovalTargetIds_(alert, [fingerprintHash, legacyHash, rawAlertKey, rawLegacyKey])) {
          targetIdsToRemove.push(sid);
        }

        results.push({ fingerprintHash, taskKey });
      } catch (alertErr) {
        results.push({ fingerprintHash: null, error: alertErr.message });
      }
    }

    if (createdTaskRows.length > 0) {
      const expectedByHash = new Map();
      for (const m of taskMetaEntries) {
        if (m.fingerprintHash) expectedByHash.set(m.fingerprintHash, m.clientName || "");
        if (m.legacyHash) expectedByHash.set(m.legacyHash, m.clientName || "");
      }
      await assertAlertHashesOwnedByClient_({ sheets, acId, expectedByHash, sessionUser });
      await updateTasksInCache(createdTaskRows);
      await updateHandledAlertHashesBatch(acId, statusByHash);
      await updateAlertMemoryCacheInPlace(acId, (cache) => {
        for (const meta of taskMetaEntries) {
          const matchedRows = findMatchingTaskMemoryCandidates_(cache, meta);
          for (const row of matchedRows) {
            row.status = "task";
            row.ignoreReason = "";
            row.snoozedUntil = snoozedUntil || row.snoozedUntil || "";
          }
        }
      });
      const bulkTargetClients = Array.from(new Set(alertsToTask.map((a) => String(a?.clientName || "").trim()).filter(Boolean)));
      const canRemoveClient = buildClientScopedRemovalCheck_(req, sessionUser, bulkTargetClients);
      await pruneTaskAlertsFromRedisCaches_({ sessionId, targetIds: targetIdsToRemove, canRemoveClient });
    }

    const syncBulkToSheets = async () => {
      try {
        await ensureAlertMemoryTab(sheets, acId);
        const taskHashes = taskMetaEntries.flatMap(m => [m.fingerprintHash, m.legacyHash]).filter(Boolean);
        const taskClients = taskMetaEntries.map(m => m.clientName).filter(Boolean);
        const memoryRows = await queryAlertMemoryTargeted(sheets, acId, {
          hashes: taskHashes,
          clientNames: taskClients,
        });
        const toUpdate = [];
        const toAppend = [];
        const queuedRowIndices = new Set();

        for (const meta of taskMetaEntries) {
          const { taskRow } = meta;
          const candidates = findMatchingTaskMemoryCandidates_(memoryRows, meta);
          if (candidates.length > 0) {
            const getRowIdKey = (r) =>
              r?.fingerprintHash
                ? `fp:${r.fingerprintHash}`
                : (r?.rowIndex !== null && r?.rowIndex !== undefined ? `row:${r.rowIndex}` : null);
            const primaryRow = candidates[0];
            const primaryIdKey = getRowIdKey(primaryRow);
            for (const dup of candidates.slice(1)) {
              const dupIdKey = getRowIdKey(dup);
              if (dup === primaryRow || (dupIdKey && dupIdKey === primaryIdKey) || (dupIdKey && queuedRowIndices.has(dupIdKey))) continue;
              if (dupIdKey) queuedRowIndices.add(dupIdKey);
              toUpdate.push({
                rowIndex: dup.rowIndex,
                updates: { ...dup, status: "superseded" },
              });
            }
            if (!primaryIdKey || !queuedRowIndices.has(primaryIdKey)) {
              if (primaryIdKey) queuedRowIndices.add(primaryIdKey);
              let prevSnap = {};
              try { prevSnap = JSON.parse(primaryRow.dataSnapshot || "{}"); } catch (_) { }
              let newSnap = {};
              try { newSnap = JSON.parse(taskRow.dataSnapshot || "{}"); } catch (_) { }
              const mergedFurtherNotes = [
                ...(Array.isArray(prevSnap.furtherNotes) ? prevSnap.furtherNotes : []),
                ...(Array.isArray(newSnap.furtherNotes) ? newSnap.furtherNotes : []),
              ];
              toUpdate.push({
                rowIndex: primaryRow.rowIndex,
                updates: {
                  ...primaryRow,
                  ...taskRow,
                  _previousFingerprintHash: primaryRow.fingerprintHash,
                  cachedOptionsJSON: primaryRow.cachedOptionsJSON || "",
                  dataSnapshot: JSON.stringify({ ...prevSnap, ...newSnap, furtherNotes: mergedFurtherNotes }),
                }
              });
            }
          } else {
            toAppend.push(taskRow);
          }
        }

        if (toUpdate.length > 0) {
          await updateAlertMemoryRowsBatch(sheets, acId, toUpdate);
        }
        if (toAppend.length > 0) {
          await appendAlertMemoryRowsBatch(sheets, acId, toAppend);
        }

        const createdCount = results.filter(r => r.taskKey).length;
        if (createdCount > 0) {
          logPmaActivity(sheets, {
            automationCommanderSheetId: acId,
            clientName: alertsToTask[0]?.clientName || "",
            category: "TRIAGE",
            action: "Tasks Created",
            summary: `Bulk created ${createdCount} task${createdCount > 1 ? "s" : ""}: ${taskNote || "Alert Tasks"}`,
            details: { count: createdCount, taskNote, clientName: alertsToTask[0]?.clientName, createdBy: createdByEmail }
          });
        }
      } catch (bgErr) {
        console.error("❌ Background sheet persist failed for bulk tasks:", bgErr.message);
      }
    };

    if (typeof waitUntil === "function") {
      waitUntil(syncBulkToSheets());
    } else {
      syncBulkToSheets();
    }

    return res.status(200).json({ success: true, results });
  } catch (err) {
    if (err?.statusCode === 403) {
      return res.status(403).json({ success: false, error: err.message });
    }
    return res.status(500).json({ success: false, error: err.message });
  }
}

export async function handleCreateTask(req, res, sheets) {
  const { alert, taskNote, snoozedUntil, automationCommanderSheetId: acId, isProactive, proactiveAlertKey, isInfo, sessionId } = req.body;
  if (!alert || !acId) return res.status(400).json({ success: false, error: "Missing alert or automationCommanderSheetId" });

  const sessionUser = req._liveSessionUser || (await resolveLiveSessionUser(req, res)) || getSessionUser(req);
  if (!sessionUser) return res.status(401).json({ success: false, error: "Unauthorized" });
  if (!req.isSystemAuthorized && isReadOnlySession(sessionUser)) {
    return res.status(403).json({ success: false, error: "Read-only session cannot create tasks." });
  }
  if (!sessionUser.isAdmin && !isUserAuthorizedForClient(sessionUser, alert.clientName)) {
    return res.status(403).json({ success: false, error: "Access denied to this client" });
  }

  const alertType = alert.type || alert.flagType || alert.alertType || "";
  const isAdminOnly = ADMIN_ONLY_ALERT_TYPES.has(alertType);
  if (isTaskRestrictedForUser_(alertType, { isAdminOnly }, sessionUser)) {
    return res.status(403).json({ success: false, error: "Access denied: cannot create task for restricted alert" });
  }

  const createdByEmail = sessionUser.email || "";
  const createdByName = sessionUser.name || (sessionUser.email ? sessionUser.email.split("@")[0] : "");

  try {
    const effectiveAlertKey = proactiveAlertKey || alert.alertKey || "";
    const fingerprintHash = alert.fingerprintHash || (effectiveAlertKey ? createHash("sha256").update(effectiveAlertKey).digest("hex").substring(0, 16) : null) || buildAlertFingerprint(alert);
    const rawLegacyKey = alert.legacyAlertKey || alert.metadata?.legacyAlertKey || "";
    const legacyHash = rawLegacyKey ? createHash("sha256").update(rawLegacyKey).digest("hex").substring(0, 16) : null;
    const effectiveIsProactive = Boolean(isProactive || effectiveAlertKey || KNOWN_PROACTIVE_ALERT_TYPES.has(alertType));
    const now = new Date().toISOString();

    const taskRef = alert.summary?.invoiceNo || alert.summary?.reference || alert.summary?.jobName || effectiveAlertKey || fingerprintHash.slice(0, 8);
    const taskKey = `${alert.clientName}||${alert.type || alert.flagType || "alert"}||${taskRef}`;

    // Fast duplicate check against in-memory / Redis tasks cache (< 5ms)
    let currentTasks = _tasksMemoryCache;
    if (!currentTasks && redisClient?.isOpen) {
      try {
        const cached = await redisClient.get("triage_tasks_cache");
        if (cached) currentTasks = JSON.parse(cached);
      } catch (e) { }
    }
    if (currentTasks) {
      const existingTask = currentTasks.find(r => r.status === "task" && (r.taskKey === taskKey || r.fingerprintHash === fingerprintHash));
      if (existingTask) {
        return res.status(409).json({ success: false, error: "A task already exists for this alert", existingTaskHash: existingTask.fingerprintHash });
      }
    }

    const alertSummary = alert.summary?.summary || alert.heading || `${alert.type || alert.flagType || alert.alertType || "alert"} ${alert.summary?.invoiceNo || alert.summary?.reference || ""} ${alert.summary?.amount ? "£" + alert.summary.amount : ""}`.trim();

    const alertFieldsSnapshot = {
      alertType,
      invoiceNo: alert.summary?.invoiceNo || "",
      reference: alert.summary?.reference || "",
      amount: String(alert.summary?.amount || ""),
      status: alert.summary?.status || "",
      flagType: alert.flagType || "",
      masterSheetId: alert.masterSheetId || "",
      taskKey,
    };

    const taskMeta = {
      taskNote: taskNote || "",
      taskCreatedAt: now,
      createdByEmail,
      createdByName,
      snoozedByEmail: createdByEmail,
      snoozedByName: createdByName,
      snoozedAt: now,
      isAdminOnly,
      snoozedUntil: snoozedUntil || "",
      furtherNotes: [],
      taskKey,
      isProactive: effectiveIsProactive,
      proactiveAlertKey: effectiveAlertKey,
      alertKey: effectiveAlertKey || undefined,
      legacyAlertKey: rawLegacyKey || undefined,
      alertData: JSON.stringify(alert),
    };

    const createdRow = {
      fingerprintHash,
      alertType: alertType || "alert",
      clientName: alert.clientName || "",
      alertSummary,
      cachedOptionsJSON: "",
      status: "task",
      snoozedUntil: snoozedUntil || "",
      ignoreReason: "",
      category: effectiveIsProactive ? "proactive" : (isInfo ? "informational" : "discrepancy"),
      dataSnapshot: JSON.stringify({ ...alertFieldsSnapshot, ...taskMeta }),
    };

    const matchCriteria = {
      fingerprintHash,
      legacyHash,
      alertKey: effectiveAlertKey,
      legacyAlertKey: rawLegacyKey,
      rowIndex: alert.rowIndex ?? null,
      clientName: alert.clientName || "",
      alertType,
      isProactive: effectiveIsProactive,
    };

    // Immediately commit to Redis task cache, handled hashes, AlertMemory memory cache, and triage Redis caches (< 10ms)
    const singleExpectedByHash = new Map();
    if (fingerprintHash) singleExpectedByHash.set(fingerprintHash, alert.clientName || "");
    if (legacyHash) singleExpectedByHash.set(legacyHash, alert.clientName || "");
    await assertAlertHashesOwnedByClient_({ sheets, acId, expectedByHash: singleExpectedByHash, sessionUser });
    await updateTaskInCache(createdRow);
    await updateHandledAlertHash(acId, fingerprintHash, "task");
    if (legacyHash) {
      await updateHandledAlertHash(acId, legacyHash, "task");
    }
    await updateAlertMemoryCacheInPlace(acId, (cache) => {
      const matchedRows = findMatchingTaskMemoryCandidates_(cache, matchCriteria);
      for (const row of matchedRows) {
        row.status = "task";
        row.ignoreReason = "";
        row.snoozedUntil = snoozedUntil || row.snoozedUntil || "";
      }
    });

    const targetIdsToRemove = buildScopedPrecomputedRemovalTargetIds_(alert, [fingerprintHash, legacyHash, effectiveAlertKey, rawLegacyKey]);
    const canRemoveClient = buildClientScopedRemovalCheck_(req, sessionUser, alert.clientName ? [alert.clientName] : []);
    await pruneTaskAlertsFromRedisCaches_({ sessionId, targetIds: targetIdsToRemove, canRemoveClient });
    try {
      waitUntil(
        import("./relationalAlertsService.js")
          .then(({ mirrorSnoozeTaskMutationToPulseAlerts }) =>
            mirrorSnoozeTaskMutationToPulseAlerts({
              op: "snooze",
              fingerprintHash,
              clientName: alert.clientName || "",
              alert,
              snoozedUntil,
              noteText: taskNote || "",
              sessionUser,
            })
          )
          .catch(() => {})
      );
    } catch (_) {}

    const taskCat = (() => {
      const t = String(alert.type || alert.flagType || alert.alertType || "").toLowerCase();
      if (t.includes("inv")) return "INVOICES";
      if (t.includes("exp") || t.includes("dir") || t.includes("cost") || t.includes("vendor") || t.includes("out")) return "EXPENSES";
      if (t.includes("crm")) return "CRM";
      if (t.includes("ret")) return "RETAINER";
      return "TRIAGE";
    })();

    // Background sync to Google Sheets and PMA activity log without blocking the HTTP response
    const syncToSheets = async () => {
      try {
        await ensureAlertMemoryTab(sheets, acId);
        const memoryRows = await queryAlertMemoryTargeted(sheets, acId, {
          hashes: [matchCriteria.fingerprintHash, matchCriteria.legacyHash].filter(Boolean),
          ...(matchCriteria.clientName ? { clientName: matchCriteria.clientName } : {}),
        });
        const candidates = findMatchingTaskMemoryCandidates_(memoryRows, matchCriteria);

        if (candidates.length > 0) {
          const primaryRow = candidates[0];
          const primaryFp = primaryRow.fingerprintHash || "";
          for (const dup of candidates.slice(1)) {
            if (
              dup === primaryRow ||
              (dup.fingerprintHash && dup.fingerprintHash === primaryFp) ||
              (!dup.fingerprintHash && dup.rowIndex != null && dup.rowIndex === primaryRow.rowIndex)
            ) {
              continue;
            }
            await updateAlertMemoryRow(sheets, acId, dup.rowIndex, {
              ...dup,
              status: "superseded",
            });
          }
          let prevSnap = {};
          try { prevSnap = JSON.parse(primaryRow.dataSnapshot || "{}"); } catch (_) { }
          const mergedFurtherNotes = [
            ...(Array.isArray(prevSnap.furtherNotes) ? prevSnap.furtherNotes : []),
            ...(Array.isArray(taskMeta.furtherNotes) ? taskMeta.furtherNotes : []),
          ];
          const updatedRow = {
            ...primaryRow,
            _previousFingerprintHash: primaryRow.fingerprintHash,
            fingerprintHash: createdRow.fingerprintHash,
            category: createdRow.category,
            status: "task",
            snoozedUntil: snoozedUntil || primaryRow.snoozedUntil || "",
            ignoreReason: "",
            cachedOptionsJSON: primaryRow.cachedOptionsJSON || "",
            dataSnapshot: JSON.stringify({ ...prevSnap, ...alertFieldsSnapshot, ...taskMeta, furtherNotes: mergedFurtherNotes }),
          };
          await updateAlertMemoryRow(sheets, acId, primaryRow.rowIndex, updatedRow);
        } else {
          await appendAlertMemoryRow(sheets, acId, createdRow);
        }

        logPmaActivity(sheets, {
          automationCommanderSheetId: acId,
          clientName: alert.clientName || "",
          category: taskCat,
          action: "Task Created",
          summary: `Created task for ${alert.clientName || "Client"}: ${taskNote || alert.type || "Alert Task"}`,
          details: { taskNote, alertType: alert.type || alert.flagType, clientName: alert.clientName, createdBy: createdByEmail }
        });
      } catch (bgErr) {
        console.error("❌ Background sheet persist failed for task:", bgErr.message);
      }
    };

    if (typeof waitUntil === "function") {
      waitUntil(syncToSheets());
    } else {
      syncToSheets();
    }

    return res.status(200).json({ success: true, taskKey, fingerprintHash, snoozedHandled: !!snoozedUntil });
  } catch (err) {
    if (err?.statusCode === 403) {
      return res.status(403).json({ success: false, error: err.message });
    }
    return res.status(500).json({ success: false, error: err.message });
  }
}

export async function handleGetTasks(req, res, sheets) {
  const { automationCommanderSheetId: acId, filter, bypassCache, clientName, forceRefresh, countsOnly = false } = req.body;
  if (!acId) return res.status(400).json({ success: false, error: "Missing automationCommanderSheetId" });

  const sessionUser = req._liveSessionUser || (await resolveLiveSessionUser(req, res)) || getSessionUser(req);
  if (!sessionUser) {
    return res.status(401).json({ success: false, error: "Unauthorized: Active session required" });
  }

  const TASK_CACHE_KEY = "triage_tasks_cache";
  const TASK_CACHE_TTL_S = 86400 * 7; // 7-day TTL in Redis

  try {
    let allTasks = null;
    const nowMs = Date.now();
    const isForceRefresh = !!forceRefresh;
    if (!isForceRefresh && !bypassCache && _tasksMemoryCache && (nowMs - _tasksCachedAt < 300000)) {
      allTasks = _tasksMemoryCache;
    } else if (!isForceRefresh && redisClient?.isOpen) {
      try {
        const cached = await redisClient.get(TASK_CACHE_KEY);
        if (cached) allTasks = JSON.parse(cached);
      } catch (e) { }
    }

    if (!allTasks) {
      await ensureAlertMemoryTab(sheets, acId);
      const rows = await queryAlertMemoryTargeted(sheets, acId, {
        statuses: ["task", "task_resolved"],
      });
      allTasks = rows.filter(r => r.status === "task" || r.status === "task_resolved");
      if (redisClient?.isOpen) {
        await redisClient.set(TASK_CACHE_KEY, JSON.stringify(allTasks), { EX: TASK_CACHE_TTL_S });
      }
    }
    _tasksMemoryCache = allTasks;
    _tasksCachedAt = nowMs;

    const now = new Date();
    const parsed = allTasks.map(r => {
      let taskMeta = {};
      try { taskMeta = JSON.parse(r.dataSnapshot || "{}"); } catch (e) { }
      const snoozedUntil = taskMeta.snoozedUntil ? new Date(taskMeta.snoozedUntil) : null;
      const isSnoozed = snoozedUntil && snoozedUntil > now;
      const isResolved = r.status === "task_resolved";
      const alertType = r.alertType || taskMeta.alertType || "";
      const isAdminOnly = !!taskMeta.isAdminOnly || ADMIN_ONLY_ALERT_TYPES.has(alertType);
      const createdByEmail = taskMeta.createdByEmail || taskMeta.createdBy || "";
      const createdByName = taskMeta.createdByName || "";

      return {
        fingerprintHash: r.fingerprintHash,
        alertType,
        clientName: r.clientName,
        alertSummary: r.alertSummary,
        firstSeen: r.firstSeen,
        lastSeen: r.lastSeen,
        taskNote: taskMeta.taskNote || "",
        taskCreatedAt: taskMeta.taskCreatedAt || r.firstSeen || "",
        snoozedUntil: taskMeta.snoozedUntil || "",
        isSnoozed,
        isResolved,
        isAdminOnly,
        createdByEmail,
        createdByName,
        furtherNotes: taskMeta.furtherNotes || [],
        taskKey: taskMeta.taskKey || "",
        isProactive: !!taskMeta.isProactive,
        cachedOptionsJSON: r.cachedOptionsJSON || "",
        alertDataJSON: taskMeta.alertData || "",
        resolvedAt: taskMeta.resolvedAt || "",
      };
    });

    const userEmail = String(sessionUser.email || "").trim().toLowerCase();
    const userName = String(sessionUser.name || "").trim().toLowerCase();
    // Only Admin is an internal staff role able to see all clients
    const isAdmin = !!(sessionUser.isAdmin || sessionUser.role === "Admin");

    // Check if task was created by the logged-in user
    const checkIsMine = (t) => {
      const taskEmail = String(t.createdByEmail || "").trim().toLowerCase();
      const taskName = String(t.createdByName || "").trim().toLowerCase();
      if (taskEmail && userEmail) return taskEmail === userEmail;
      if (!taskEmail && taskName && userName) return taskName === userName;
      return false;
    };

    let accessibleTasks = parsed;
    if (!isAdmin) {
      // 1. Must be assigned to client
      const assignedList = Array.isArray(sessionUser.assignedClients) ? sessionUser.assignedClients : [];
      accessibleTasks = accessibleTasks.filter(t =>
        assignedList.some(assigned => matchesClientName(assigned, t.clientName))
      );
      // 2. Hide admin-only and role-restricted alert tasks (e.g. salaries for Senior (Restricted))
      accessibleTasks = accessibleTasks.filter(t => !isTaskRestrictedForUser_(t.alertType, t, sessionUser));
      // 3. Non-admins only ever see items that they turned into tasks
      accessibleTasks = accessibleTasks.filter(t => checkIsMine(t));
    }

    if (clientName && typeof clientName === "string" && clientName.trim()) {
      accessibleTasks = accessibleTasks.filter(t => matchesClientName(clientName.trim(), t.clientName));
    }

    // Compute counts
    let myActiveCount = 0;
    let mySnoozedCount = 0;
    let otherActiveCount = 0;
    let otherSnoozedCount = 0;
    let resolvedCount = 0;

    for (const t of accessibleTasks) {
      const isMine = checkIsMine(t);
      if (t.isResolved) {
        resolvedCount++;
      } else if (t.isSnoozed) {
        if (isMine) mySnoozedCount++;
        else if (isAdmin) otherSnoozedCount++;
      } else {
        if (isMine) myActiveCount++;
        else if (isAdmin) otherActiveCount++;
      }
    }

    const requestedFilter = filter || "active";
    let filtered = [];

    if (!countsOnly) {
      if (requestedFilter === "snoozed") {
        filtered = accessibleTasks.filter(t => checkIsMine(t) && t.isSnoozed && !t.isResolved);
      } else if (requestedFilter === "other_active") {
        filtered = isAdmin ? accessibleTasks.filter(t => !checkIsMine(t) && !t.isSnoozed && !t.isResolved) : [];
      } else if (requestedFilter === "other_snoozed") {
        filtered = isAdmin ? accessibleTasks.filter(t => !checkIsMine(t) && t.isSnoozed && !t.isResolved) : [];
      } else if (requestedFilter === "resolved") {
        filtered = accessibleTasks.filter(t => t.isResolved && (isAdmin || checkIsMine(t)));
      } else {
        // "active" (default)
        filtered = accessibleTasks.filter(t => checkIsMine(t) && !t.isSnoozed && !t.isResolved);
      }

      filtered.sort((a, b) => new Date(a.taskCreatedAt || 0).getTime() - new Date(b.taskCreatedAt || 0).getTime());
    }

    const sanitizedTasks = isAdmin
      ? filtered
      : filtered.map((t) => {
          const clone = { ...t };
          clone.alertSummary = sanitizeSpreadsheetTerms(String(t.alertSummary || ""));
          clone.taskNote = sanitizeSpreadsheetTerms(String(t.taskNote || ""));
          clone.furtherNotes = Array.isArray(t.furtherNotes)
            ? t.furtherNotes.map((n) => ({
                ...n,
                text: n?.text ? sanitizeSpreadsheetTerms(String(n.text)) : "",
              }))
            : [];
          if (t.cachedOptionsJSON) {
            try {
              const parsedOpts = JSON.parse(t.cachedOptionsJSON);
              if (Array.isArray(parsedOpts)) {
                clone.cachedOptionsJSON = JSON.stringify(sanitizeTriageOptionsForNonAdmin_(parsedOpts));
              } else {
                clone.cachedOptionsJSON = "";
              }
            } catch (_) {
              clone.cachedOptionsJSON = "";
            }
          }
          if (t.alertDataJSON) {
            try {
              const rawAlert = typeof t.alertDataJSON === "string" ? JSON.parse(t.alertDataJSON) : t.alertDataJSON;
              const scrubbedAlert = sanitizeTriageAlertCollectionForNonAdmin_([rawAlert])[0] || null;
              if (scrubbedAlert) {
                delete scrubbedAlert.clientId;
                delete scrubbedAlert.clientSheetId;
                delete scrubbedAlert.masterSheetId;
                delete scrubbedAlert.masterId;
                clone.alertDataJSON = JSON.stringify(scrubbedAlert);
              } else {
                clone.alertDataJSON = "";
              }
            } catch (_) {
              clone.alertDataJSON = sanitizeSpreadsheetTerms(String(t.alertDataJSON));
            }
          }
          return clone;
        });

    return res.status(200).json({
      success: true,
      tasks: sanitizedTasks,
      filter: requestedFilter,
      counts: {
        active: myActiveCount,
        snoozed: mySnoozedCount,
        otherActive: otherActiveCount,
        otherSnoozed: otherSnoozedCount,
        resolved: resolvedCount,
      }
    });
  } catch (err) {
    return res.status(500).json({ success: false, error: err.message });
  }
}


export async function handleAddTaskNote(req, res, sheets) {
  const { fingerprintHash, noteText, automationCommanderSheetId: acId } = req.body;
  if (!fingerprintHash || !noteText || !acId) return res.status(400).json({ success: false, error: "Missing required fields" });
  try {
    await ensureAlertMemoryTab(sheets, acId);
    const memoryRows = await queryAlertMemoryTargeted(sheets, acId, { hashes: [fingerprintHash] });
    const memoryRow = findMemoryRow(memoryRows, fingerprintHash);
    if (!memoryRow || (memoryRow.status !== "task" && memoryRow.status !== "task_resolved")) {
      return res.status(404).json({ success: false, error: "Task not found" });
    }

    const sessionUser = req._liveSessionUser || (await resolveLiveSessionUser(req, res)) || getSessionUser(req);
    if (!sessionUser) return res.status(401).json({ success: false, error: "Unauthorized" });
    if (!req.isSystemAuthorized && isReadOnlySession(sessionUser)) {
      return res.status(403).json({ success: false, error: "Read-only session cannot modify tasks." });
    }
    if (!sessionUser.isAdmin && !isUserAuthorizedForClient(sessionUser, memoryRow.clientName)) {
      return res.status(403).json({ success: false, error: "Access denied to this client's tasks" });
    }

    let taskMeta = {};
    try { taskMeta = JSON.parse(memoryRow.dataSnapshot || "{}"); } catch (e) { }
    if (isTaskRestrictedForUser_(memoryRow.alertType, taskMeta, sessionUser)) {
      return res.status(403).json({ success: false, error: "Access denied: task belongs to a restricted alert" });
    }
    if (!sessionUser.isAdmin && !isTaskOwnedByUser_(taskMeta, sessionUser)) {
      return res.status(403).json({ success: false, error: "Access denied: you may only update tasks you created" });
    }
    const notes = Array.isArray(taskMeta.furtherNotes) ? taskMeta.furtherNotes : [];
    notes.push({ text: noteText, timestamp: new Date().toISOString() });
    taskMeta.furtherNotes = notes;

    const updatedRow = { ...memoryRow, dataSnapshot: JSON.stringify(taskMeta) };
    await updateAlertMemoryRow(sheets, acId, memoryRow.rowIndex, updatedRow);
    await updateTaskInCache(updatedRow);

    logPmaActivity(sheets, {
      automationCommanderSheetId: acId,
      clientName: memoryRow.clientName || "",
      category: "TRIAGE",
      action: "Task Note Added",
      summary: `Added note to task for ${memoryRow.clientName || "Client"}: "${noteText}"`,
      details: { fingerprintHash, noteText, clientName: memoryRow.clientName }
    });

    return res.status(200).json({ success: true });
  } catch (err) {
    return res.status(500).json({ success: false, error: err.message });
  }
}


export async function handleSnoozeTask(req, res, sheets) {
  const { fingerprintHash, fingerprintHashes, snoozedUntil, automationCommanderSheetId: acId, unsnooze, updateCachedOptions, newCachedOptionsJSON, alertData } = req.body;
  if (Array.isArray(fingerprintHashes) && fingerprintHashes.length > 500) {
    return res.status(400).json({ success: false, error: "Too many task fingerprints in batch (max 500)." });
  }
  const hashes = Array.isArray(fingerprintHashes) && fingerprintHashes.length > 0
    ? fingerprintHashes
    : (fingerprintHash ? [fingerprintHash] : []);
  if (hashes.length === 0 || !acId) return res.status(400).json({ success: false, error: "Missing required fields" });
  try {
    await ensureAlertMemoryTab(sheets, acId);
    const memoryRows = await queryAlertMemoryTargeted(sheets, acId, { hashes });
    const sessionUser = req._liveSessionUser || (await resolveLiveSessionUser(req, res)) || getSessionUser(req);
    if (!sessionUser) return res.status(401).json({ success: false, error: "Unauthorized" });
    if (!req.isSystemAuthorized && isReadOnlySession(sessionUser)) {
      return res.status(403).json({ success: false, error: "Read-only session cannot snooze tasks." });
    }

    const batchUpdates = [];
    const snoozedTasks = [];

    for (const hash of hashes) {
      const memoryRow = findMemoryRow(memoryRows, hash);
      if (!memoryRow || (memoryRow.status !== "task" && memoryRow.status !== "task_resolved")) continue;

      if (!sessionUser.isAdmin && !isUserAuthorizedForClient(sessionUser, memoryRow.clientName)) {
        continue;
      }

      let taskMeta = {};
      try { taskMeta = JSON.parse(memoryRow.dataSnapshot || "{}"); } catch (e) { }
      if (isTaskRestrictedForUser_(memoryRow.alertType, taskMeta, sessionUser)) {
        continue;
      }
      if (!isTaskOwnedByUser_(taskMeta, sessionUser)) {
        continue;
      }
      if (unsnooze) {
        taskMeta.snoozedUntil = "";
      } else {
        taskMeta.snoozedUntil = snoozedUntil || "";
        taskMeta.snoozedByEmail = sessionUser.email || taskMeta.snoozedByEmail || "";
        taskMeta.snoozedByName = sessionUser.name || (sessionUser.email ? sessionUser.email.split("@")[0] : "") || taskMeta.snoozedByName || "";
        taskMeta.snoozedAt = new Date().toISOString();
      }

      if (updateCachedOptions && newCachedOptionsJSON) {
        taskMeta.furtherNotes = [...(taskMeta.furtherNotes || []), { text: `Alert data changed - analysis updated${unsnooze ? " and task unsnoozed" : ""}`, timestamp: new Date().toISOString(), system: true }];
        if (alertData) taskMeta.alertData = alertData;
      }

      const updatedRow = {
        ...memoryRow,
        cachedOptionsJSON: updateCachedOptions && newCachedOptionsJSON ? newCachedOptionsJSON : memoryRow.cachedOptionsJSON,
        dataSnapshot: JSON.stringify(taskMeta),
      };
      batchUpdates.push({
        rowIndex: memoryRow.rowIndex,
        updates: updatedRow,
      });
      snoozedTasks.push(updatedRow);
    }

    if (batchUpdates.length === 0) {
      return res.status(404).json({ success: false, error: "No eligible tasks found to snooze" });
    }

    await updateAlertMemoryRowsBatch(sheets, acId, batchUpdates);
    await updateTasksInCache(snoozedTasks);

    if (snoozedTasks.length === 1) {
      logPmaActivity(sheets, {
        automationCommanderSheetId: acId,
        clientName: snoozedTasks[0].clientName || "",
        category: "TRIAGE",
        action: unsnooze ? "Task Unsnoozed" : "Task Snoozed",
        summary: unsnooze
          ? `Unsnoozed task for ${snoozedTasks[0].clientName || "Client"}: ${snoozedTasks[0].alertSummary || "Task"}`
          : `Snoozed task for ${snoozedTasks[0].clientName || "Client"} until ${snoozedUntil}: ${snoozedTasks[0].alertSummary || "Task"}`,
        details: { fingerprintHash: snoozedTasks[0].fingerprintHash, snoozedUntil, unsnooze: !!unsnooze, clientName: snoozedTasks[0].clientName }
      });
    } else {
      logPmaActivity(sheets, {
        automationCommanderSheetId: acId,
        clientName: "Multiple Clients",
        category: "TRIAGE",
        action: unsnooze ? "Tasks Unsnoozed (Bulk)" : "Tasks Snoozed (Bulk)",
        summary: unsnooze
          ? `Unsnoozed ${snoozedTasks.length} tasks in bulk`
          : `Snoozed ${snoozedTasks.length} tasks in bulk until ${snoozedUntil}`,
        details: { count: snoozedTasks.length, snoozedUntil, hashes: snoozedTasks.map(t => t.fingerprintHash) }
      });
    }

    return res.status(200).json({ success: true, count: snoozedTasks.length });
  } catch (err) {
    return res.status(500).json({ success: false, error: err.message });
  }
}


export async function handleRevertTaskToAlert(req, res, sheets) {
  const { fingerprintHash, automationCommanderSheetId: acId, sessionId } = req.body;
  if (!fingerprintHash || !acId) return res.status(400).json({ success: false, error: "Missing required fields" });
  try {
    await ensureAlertMemoryTab(sheets, acId);
    const memoryRows = await queryAlertMemoryTargeted(sheets, acId, { hashes: [fingerprintHash] });
    const memoryRow = findMemoryRow(memoryRows, fingerprintHash);
    if (!memoryRow || (memoryRow.status !== "task" && memoryRow.status !== "task_resolved")) {
      return res.status(404).json({ success: false, error: "Task not found" });
    }

    const sessionUser = req._liveSessionUser || (await resolveLiveSessionUser(req, res)) || getSessionUser(req);
    if (!sessionUser) return res.status(401).json({ success: false, error: "Unauthorized" });
    if (!req.isSystemAuthorized && isReadOnlySession(sessionUser)) {
      return res.status(403).json({ success: false, error: "Read-only session cannot modify tasks." });
    }
    if (!sessionUser.isAdmin && !isUserAuthorizedForClient(sessionUser, memoryRow.clientName)) {
      return res.status(403).json({ success: false, error: "Access denied to this client's tasks" });
    }
    let taskMeta = {};
    try { taskMeta = JSON.parse(memoryRow.dataSnapshot || "{}"); } catch (e) { }
    if (isTaskRestrictedForUser_(memoryRow.alertType, taskMeta, sessionUser)) {
      return res.status(403).json({ success: false, error: "Access denied: alert belongs to a restricted alert" });
    }
    if (!isTaskOwnedByUser_(taskMeta, sessionUser)) {
      return res.status(403).json({ success: false, error: "Access denied: you can only revert your own tasks" });
    }

    let originalAlert = null;
    if (taskMeta.alertData) {
      try {
        originalAlert = typeof taskMeta.alertData === "string" ? JSON.parse(taskMeta.alertData) : taskMeta.alertData;
      } catch (e) {
        console.warn("Failed to parse alertData on task revert:", e);
      }
    }

    if (!originalAlert) {
      originalAlert = {
        fingerprintHash,
        type: memoryRow.alertType || taskMeta.alertType || "alert",
        flagType: taskMeta.flagType || memoryRow.alertType || "",
        clientName: memoryRow.clientName || "",
        heading: memoryRow.alertSummary || "Alert",
        summary: {
          summary: memoryRow.alertSummary,
          invoiceNo: taskMeta.invoiceNo || "",
          reference: taskMeta.reference || "",
          amount: taskMeta.amount || "",
          status: taskMeta.status || "",
        },
        masterSheetId: taskMeta.masterSheetId || "",
        isProactive: !!taskMeta.isProactive || memoryRow.category === "proactive",
        proactiveAlertKey: taskMeta.proactiveAlertKey || "",
      };
    }

    if (!originalAlert.fingerprintHash) {
      originalAlert.fingerprintHash = fingerprintHash;
    }

    const category = memoryRow.category || (taskMeta.isProactive ? "proactive" : (originalAlert.isNoAction ? "informational" : "discrepancy"));

    const preservedNotes = Array.isArray(taskMeta.furtherNotes) ? [...taskMeta.furtherNotes] : [];
    if (taskMeta.taskNote && !/^Snoozed\s*\(/i.test(String(taskMeta.taskNote).trim())) {
      const legacyTs = taskMeta.taskCreatedAt || taskMeta.snoozedAt || memoryRow.firstSeen || "";
      const alreadyHas = preservedNotes.some(n => String(n?.text || "").trim() === String(taskMeta.taskNote).trim());
      if (!alreadyHas) {
        preservedNotes.unshift({
          text: String(taskMeta.taskNote).trim(),
          timestamp: legacyTs,
          authorName: taskMeta.createdByName || taskMeta.snoozedByName || "",
          authorEmail: taskMeta.createdByEmail || taskMeta.snoozedByEmail || "",
          system: false,
        });
      }
    }
    const actorName = sessionUser.name || (sessionUser.email ? sessionUser.email.split("@")[0] : "");
    preservedNotes.push({
      text: actorName ? `Unsnoozed by ${actorName} — returned to active alerts.` : "Unsnoozed — returned to active alerts.",
      timestamp: new Date().toISOString(),
      authorName: actorName,
      authorEmail: sessionUser.email || "",
      system: true,
    });

    const restoredSnapObj = { ...(originalAlert && typeof originalAlert === "object" ? originalAlert : {}) };
    if (preservedNotes.length > 0) restoredSnapObj.furtherNotes = preservedNotes;
    delete restoredSnapObj.snoozedUntil;
    delete restoredSnapObj.snoozedByEmail;
    delete restoredSnapObj.snoozedByName;
    delete restoredSnapObj.snoozedAt;
    delete restoredSnapObj.taskNote;

    const restoredNotesForUi = normalizeAlertNotesFromSnapshot(restoredSnapObj, { isAdmin: Boolean(sessionUser.isAdmin) });
    if (restoredNotesForUi.length > 0) {
      originalAlert.alertNotes = restoredNotesForUi;
    }

    const restoredRow = {
      ...memoryRow,
      status: "cached",
      snoozedUntil: "",
      ignoreReason: "",
      preserveHandledStatus: false,
      dataSnapshot: JSON.stringify(restoredSnapObj),
    };

    await updateAlertMemoryRow(sheets, acId, memoryRow.rowIndex, restoredRow);
    await updateTaskInCache({ fingerprintHash }, true);
    await updateHandledAlertHash(acId, fingerprintHash, "cached");

    await restoreAlertToCacheAndSession(originalAlert, category, sessionId);

    logPmaActivity(sheets, {
      automationCommanderSheetId: acId,
      clientName: memoryRow.clientName || "",
      category: "TRIAGE",
      action: "Task Reverted to Alert",
      summary: `Reverted task to alert for ${memoryRow.clientName || "Client"}: ${memoryRow.alertSummary || "Alert"}`,
      details: { fingerprintHash, clientName: memoryRow.clientName, alertType: memoryRow.alertType }
    });

    return res.status(200).json({
      success: true,
      alert: originalAlert,
      category,
      clientName: memoryRow.clientName,
      alertType: memoryRow.alertType,
      fingerprintHash,
    });
  } catch (err) {
    return res.status(500).json({ success: false, error: err.message });
  }
}


export async function handleResolveTask(req, res, sheets) {
  const { fingerprintHash, fingerprintHashes, automationCommanderSheetId: acId } = req.body;
  if (Array.isArray(fingerprintHashes) && fingerprintHashes.length > 500) {
    return res.status(400).json({ success: false, error: "Too many task fingerprints in batch (max 500)." });
  }
  const hashes = Array.isArray(fingerprintHashes) && fingerprintHashes.length > 0
    ? fingerprintHashes
    : (fingerprintHash ? [fingerprintHash] : []);
  if (hashes.length === 0 || !acId) return res.status(400).json({ success: false, error: "Missing required fields" });
  try {
    await ensureAlertMemoryTab(sheets, acId);
    const memoryRows = await queryAlertMemoryTargeted(sheets, acId, { hashes });
    const sessionUser = req._liveSessionUser || (await resolveLiveSessionUser(req, res)) || getSessionUser(req);
    if (!sessionUser) return res.status(401).json({ success: false, error: "Unauthorized" });

    const batchUpdates = [];
    const resolvedTasks = [];

    for (const hash of hashes) {
      const memoryRow = findMemoryRow(memoryRows, hash);
      if (!memoryRow || (memoryRow.status !== "task" && memoryRow.status !== "task_resolved")) continue;

      if (!sessionUser.isAdmin && !isUserAuthorizedForClient(sessionUser, memoryRow.clientName)) {
        continue;
      }

      let taskMeta = {};
      try { taskMeta = JSON.parse(memoryRow.dataSnapshot || "{}"); } catch (e) { }
      if (isTaskRestrictedForUser_(memoryRow.alertType, taskMeta, sessionUser)) {
        continue;
      }
      if (!isTaskOwnedByUser_(taskMeta, sessionUser)) {
        continue;
      }
      const resolvedIso = new Date().toISOString();
      const updatedSnapshot = mergeActionedSnapshotJson_(
        taskMeta,
        { resolvedAt: resolvedIso },
        sessionUser,
        { actionKind: "actioned", actionTaken: taskMeta.actionTaken || "Resolved" }
      );
      const updatedRow = { ...memoryRow, status: "task_resolved", dataSnapshot: updatedSnapshot };
      batchUpdates.push({
        rowIndex: memoryRow.rowIndex,
        updates: updatedRow
      });
      resolvedTasks.push(updatedRow);
    }

    if (batchUpdates.length === 0) {
      return res.status(404).json({ success: false, error: "No eligible tasks found to resolve" });
    }

    await updateAlertMemoryRowsBatch(sheets, acId, batchUpdates);
    await updateTasksInCache(resolvedTasks);
    try {
      waitUntil(
        import("./relationalAlertsService.js")
          .then(({ mirrorSnoozeTaskMutationToPulseAlerts }) =>
            mirrorSnoozeTaskMutationToPulseAlerts({
              op: "resolve",
              fingerprintHashes: resolvedTasks.map((t) => t.fingerprintHash).filter(Boolean),
              sessionUser,
            })
          )
          .catch(() => {})
      );
    } catch (_) {}

    if (resolvedTasks.length === 1) {
      logPmaActivity(sheets, {
        automationCommanderSheetId: acId,
        clientName: resolvedTasks[0].clientName || "",
        category: "TRIAGE",
        action: "Task Resolved",
        summary: `Resolved task for ${resolvedTasks[0].clientName || "Client"}: ${resolvedTasks[0].alertSummary || "Task"}`,
        details: { fingerprintHash: resolvedTasks[0].fingerprintHash, clientName: resolvedTasks[0].clientName },
        userEmail: sessionUser.email || "",
      });
    } else {
      logPmaActivity(sheets, {
        automationCommanderSheetId: acId,
        clientName: "Multiple Clients",
        category: "TRIAGE",
        action: "Tasks Resolved (Bulk)",
        summary: `Resolved ${resolvedTasks.length} tasks in bulk across ${new Set(resolvedTasks.map(t => t.clientName)).size} client(s)`,
        details: { count: resolvedTasks.length, hashes: resolvedTasks.map(t => t.fingerprintHash) },
        userEmail: sessionUser.email || "",
      });
    }

    return res.status(200).json({ success: true, count: resolvedTasks.length });
  } catch (err) {
    return res.status(500).json({ success: false, error: err.message });
  }
}


export async function handleUpdateTask(req, res, sheets) {
  const { fingerprintHash, newCachedOptionsJSON, newAlertData, unsnooze, automationCommanderSheetId: acId } = req.body;
  if (!fingerprintHash || !acId) return res.status(400).json({ success: false, error: "Missing required fields" });
  const sessionUser = req._liveSessionUser || (await resolveLiveSessionUser(req, res)) || getSessionUser(req);
  if (!req.isSystemAuthorized && (!sessionUser || isReadOnlySession(sessionUser))) {
    return res.status(403).json({ success: false, error: "Read-only session cannot update tasks." });
  }
  try {
    await ensureAlertMemoryTab(sheets, acId);
    const memoryRows = await queryAlertMemoryTargeted(sheets, acId, { hashes: [fingerprintHash] });
    const memoryRow = findMemoryRow(memoryRows, fingerprintHash);
    if (!memoryRow || (memoryRow.status !== "task" && memoryRow.status !== "task_resolved")) {
      return res.status(404).json({ success: false, error: "Task not found" });
    }

    if (!req.isSystemAuthorized && sessionUser && !sessionUser.isAdmin) {
      const rowClient = memoryRow.clientName || memoryRow.client;
      if (!rowClient || !isUserAuthorizedForClient(sessionUser, rowClient)) {
        return res.status(403).json({ success: false, error: "Forbidden: Access denied to this client's task." });
      }
    }

    let taskMeta = {};
    try { taskMeta = JSON.parse(memoryRow.dataSnapshot || "{}"); } catch (e) { }
    if (!req.isSystemAuthorized && sessionUser) {
      if (isTaskRestrictedForUser_(memoryRow.alertType, taskMeta, sessionUser)) {
        return res.status(403).json({ success: false, error: "Forbidden: Access denied to restricted task." });
      }
      if (!sessionUser.isAdmin && !isTaskOwnedByUser_(taskMeta, sessionUser)) {
        return res.status(403).json({ success: false, error: "Forbidden: You may only update tasks you created." });
      }
    }
    taskMeta.furtherNotes = [...(taskMeta.furtherNotes || []), { text: `Alert data changed - analysis updated${unsnooze ? " and task unsnoozed" : ""}`, timestamp: new Date().toISOString(), system: true }];
    if (unsnooze) taskMeta.snoozedUntil = "";
    if (newAlertData) taskMeta.alertData = newAlertData;

    const updatedRow = { ...memoryRow, cachedOptionsJSON: newCachedOptionsJSON || memoryRow.cachedOptionsJSON, dataSnapshot: JSON.stringify(taskMeta) };
    await updateAlertMemoryRow(sheets, acId, memoryRow.rowIndex, updatedRow);
    await updateTaskInCache(updatedRow);
    return res.status(200).json({ success: true });
  } catch (err) {
    return res.status(500).json({ success: false, error: err.message });
  }
}


export async function handleCheckExistingTask(req, res, sheets) {
  const { alert, automationCommanderSheetId: acId } = req.body;
  if (!alert || !acId) return res.status(400).json({ success: false, error: "Missing alert or automationCommanderSheetId" });
  const sessionUser = req._liveSessionUser || (await resolveLiveSessionUser(req, res)) || getSessionUser(req);
  if (!req.isSystemAuthorized && sessionUser && !sessionUser.isAdmin) {
    if (!alert.clientName || !isUserAuthorizedForClient(sessionUser, alert.clientName)) {
      return res.status(403).json({ success: false, error: "Forbidden: Access denied to this client." });
    }
  }
  try {
    const taskRef = alert.summary?.invoiceNo || alert.summary?.reference || alert.summary?.jobName || alert.alertKey || "";
    const taskKey = `${alert.clientName}||${alert.type || alert.flagType || "alert"}||${taskRef}`;

    // Fast path: Check tasks cache (~50 active tasks, <1ms) rather than 9MB AlertMemory!
    let tasksList = _tasksMemoryCache;
    if (!tasksList && redisClient?.isOpen) {
      try {
        const cached = await redisClient.get("triage_tasks_cache");
        if (cached) tasksList = JSON.parse(cached);
      } catch (e) { }
    }

    let match = null;
    if (tasksList && tasksList.length > 0) {
      match = tasksList.find(r => (r.status === "task") && (() => { try { return JSON.parse(r.dataSnapshot || "{}").taskKey === taskKey; } catch (e) { return false; } })());
    }

    if (!match && !tasksList) {
      await ensureAlertMemoryTab(sheets, acId);
      const memoryRows = await queryAlertMemoryTargeted(sheets, acId, {
        status: "task",
        ...(alert.clientName ? { clientName: alert.clientName } : {}),
      });
      match = memoryRows.find(r => (r.status === "task") && (() => { try { return JSON.parse(r.dataSnapshot || "{}").taskKey === taskKey; } catch (e) { return false; } })());
    }

    if (!match) return res.status(200).json({ success: true, found: false });

    let taskMeta = {};
    try { taskMeta = JSON.parse(match.dataSnapshot || "{}"); } catch (e) { }
    if (!req.isSystemAuthorized && sessionUser && isTaskRestrictedForUser_(match.alertType, taskMeta, sessionUser)) {
      return res.status(200).json({ success: true, found: false });
    }
    const snoozedUntil = taskMeta.snoozedUntil ? new Date(taskMeta.snoozedUntil) : null;

    return res.status(200).json({
      success: true, found: true,
      task: {
        fingerprintHash: match.fingerprintHash,
        taskKey,
        taskNote: taskMeta.taskNote || "",
        taskCreatedAt: taskMeta.taskCreatedAt || match.firstSeen || "",
        isSnoozed: !!(snoozedUntil && snoozedUntil > new Date()),
        snoozedUntil: taskMeta.snoozedUntil || "",
        furtherNotes: taskMeta.furtherNotes || [],
        dataChanged: match.fingerprintHash !== (alert.fingerprintHash || buildAlertFingerprint(alert)),
      },
    });
  } catch (err) {
    return res.status(500).json({ success: false, error: err.message });
  }
}


function scrubAlertTextForUser_(text, isAdmin) {
  const raw = String(text ?? "").trim();
  if (!raw) return "";
  if (isAdmin) return raw;
  return sanitizeSpreadsheetTerms(stripRowInfo(raw));
}

function scrubActionTakenForUser_(text, isAdmin) {
  const raw = String(text ?? "").trim();
  if (!raw) return "";
  if (/^\s*(?:write\s+.+?\s+to\s+[A-Z]{1,3}\d+|blank all cells\b)/i.test(raw)) {
    return "Updated record in Pulse";
  }
  return isAdmin ? raw : sanitizeSpreadsheetTerms(stripRowInfo(raw));
}

function resolveCategoryGroup_(alertType = "", category = "") {
  const t = String(alertType || "").toLowerCase();
  const c = String(category || "").toLowerCase();
  if (t.includes("inv") || t.includes("credit_note") || t.includes("part_paid")) return "invoices";
  if (t.includes("retainer")) return "retainers";
  if (t.includes("exp") || t.includes("dir") || t.includes("cost") || t.includes("contractor") || t.includes("passthrough") || t.includes("unrecon") || t.includes("outgoings") || t.includes("unmapped_pl")) return "expenses";
  if (t.includes("crm") || t.includes("pipeline")) return "crm";
  if (t.includes("autolog") || t.includes("infinite_loop") || t.includes("external_sheet") || t.includes("cross_check")) return "system";
  if (t.includes("job") || t.includes("revenue") || t.includes("salary") || c === "proactive") return "jobs";
  return "general";
}

function buildUserFriendlyActionedHeadline_(row, snap, parsedAlert, isAdmin) {
  const alertType = row?.alertType || snap?.alertType || snap?.flagType || "";
  const rawSummary = String(
    parsedAlert?.heading ||
    parsedAlert?.summary?.summary ||
    snap?.heading ||
    snap?.summary?.summary ||
    row?.alertSummary ||
    ""
  ).trim();
  const invNo = parsedAlert?.summary?.invoiceNo || snap?.invoiceNo || snap?.summary?.invoiceNo || "";
  const jobName = parsedAlert?.jobName || parsedAlert?.summary?.jobName || parsedAlert?.summary?.job || snap?.jobName || snap?.job || "";
  const endClient = parsedAlert?.endClientName || parsedAlert?.summary?.client || snap?.endClientName || snap?.client || "";
  if (rawSummary && !/^(?:crmPipe|crmConf|invoiceDashboardDiscr|contractorsDashboardDiscr|passThroughDashboardDiscr|expenseDashboardDiscr)\b/i.test(rawSummary)) {
    return scrubAlertTextForUser_(rawSummary, isAdmin);
  }
  const readable = getReadableAlertTypeLabel(alertType, parsedAlert || snap);
  const parts = [readable];
  if (invNo) parts.push(`Invoice #${String(invNo).replace(/^#/, "")}`);
  if (endClient) parts.push(endClient);
  if (jobName) parts.push(jobName);
  return scrubAlertTextForUser_(parts.join(" — "), isAdmin);
}

export async function handleGetSnoozedAlerts(req, res, sheets) {
  const { automationCommanderSheetId: acId, clientName = "", countsOnly = false } = req.body || {};
  if (!acId) return res.status(400).json({ success: false, error: "Missing automationCommanderSheetId" });

  const sessionUser = req._liveSessionUser || (await resolveLiveSessionUser(req, res)) || getSessionUser(req);
  if (!sessionUser) {
    return res.status(401).json({ success: false, error: "Unauthorized: Active session required" });
  }

  try {
    await ensureAlertMemoryTab(sheets, acId);
    const [rows, excludedClientNamesSet] = await Promise.all([
      queryAlertMemoryTargeted(sheets, acId, {
        statuses: ["task"],
        ...(clientName && typeof clientName === "string" && clientName.trim() ? { clientName: clientName.trim() } : {}),
      }),
      getExcludedClientNamesSet().catch(() => new Set()),
    ]);

    const isAdmin = !!(sessionUser.isAdmin || sessionUser.role === "Admin");
    const assignedList = Array.isArray(sessionUser.assignedClients) ? sessionUser.assignedClients : [];
    const nowMs = Date.now();

    /** @type {any[]} */
    const mapped = [];
    for (const r of rows || []) {
      if (r.status !== "task") continue;
      const cLower = String(r.clientName || "").trim().toLowerCase();
      if (cLower && excludedClientNamesSet.has(cLower)) continue;
      if (!isAdmin && !assignedList.some((assigned) => matchesClientName(assigned, r.clientName))) {
        continue;
      }

      let snap = {};
      try { snap = JSON.parse(r.dataSnapshot || "{}"); } catch (_) { snap = {}; }
      let parsedAlert = {};
      try {
        if (snap.alertData) {
          parsedAlert = typeof snap.alertData === "string" ? JSON.parse(snap.alertData) : snap.alertData;
        }
      } catch (_) { parsedAlert = {}; }

      const alertType = r.alertType || snap.alertType || parsedAlert?.alertType || parsedAlert?.flagType || "";
      if (isTaskRestrictedForUser_(alertType, snap, sessionUser)) continue;

      if (countsOnly) {
        mapped.push(1);
        continue;
      }

      const isProactive = Boolean(snap.isProactive || r.category === "proactive" || KNOWN_PROACTIVE_ALERT_TYPES.has(alertType));
      const isInfo = Boolean(!isProactive && (r.category === "informational" || parsedAlert?.isNoAction));
      const snoozedUntil = snap.snoozedUntil || "";
      const snoozeMs = snoozedUntil ? Date.parse(snoozedUntil) : NaN;
      const isDueNow = !snoozedUntil || (Number.isFinite(snoozeMs) && snoozeMs <= nowMs);
      const notes = normalizeAlertNotesFromSnapshot(snap, { isAdmin });

      const rawHeading = parsedAlert?.heading || snap.heading || r.alertSummary || "";
      const rawDetail = parsedAlert?.detail || parsedAlert?.flagDetail || snap.detail || "";
      const rawSummary = r.alertSummary || parsedAlert?.summary?.summary || rawHeading || "";

      mapped.push({
        fingerprintHash: r.fingerprintHash,
        alertKey: snap.alertKey || snap.proactiveAlertKey || parsedAlert?.alertKey || "",
        clientName: r.clientName || "",
        alertType,
        flagType: snap.flagType || parsedAlert?.flagType || alertType,
        readableType: getReadableAlertTypeLabel(alertType, parsedAlert || snap),
        category: r.category || (isProactive ? "proactive" : (isInfo ? "informational" : "discrepancy")),
        categoryGroup: resolveCategoryGroup_(alertType, r.category),
        isProactive,
        isInfo,
        isAdminOnly: Boolean(snap.isAdminOnly || ADMIN_ONLY_ALERT_TYPES.has(alertType)),
        priorityTier: getAlertPriorityTier(parsedAlert && Object.keys(parsedAlert).length > 0 ? parsedAlert : alertType),
        alertSummary: scrubAlertTextForUser_(rawSummary, isAdmin),
        heading: scrubAlertTextForUser_(rawHeading || rawSummary, isAdmin),
        detail: scrubAlertTextForUser_(rawDetail, isAdmin),
        snoozedUntil,
        isDueNow,
        snoozedByName: String(snap.snoozedByName || snap.createdByName || "").trim(),
        snoozedByEmail: String(snap.snoozedByEmail || snap.createdByEmail || "").trim(),
        snoozedAt: snap.snoozedAt || snap.taskCreatedAt || r.firstSeen || "",
        notes,
        firstSeen: r.firstSeen || "",
        lastSeen: r.lastSeen || "",
      });
    }

    if (countsOnly) {
      return res.status(200).json({ success: true, count: mapped.length });
    }

    mapped.sort((a, b) => {
      const ams = a.snoozedUntil ? Date.parse(a.snoozedUntil) : 0;
      const bms = b.snoozedUntil ? Date.parse(b.snoozedUntil) : 0;
      const aVal = Number.isFinite(ams) ? ams : Number.MAX_SAFE_INTEGER;
      const bVal = Number.isFinite(bms) ? bms : Number.MAX_SAFE_INTEGER;
      return aVal - bVal;
    });

    return res.status(200).json({
      success: true,
      count: mapped.length,
      snoozedAlerts: mapped,
    });
  } catch (err) {
    return res.status(500).json({ success: false, error: err.message });
  }
}

export async function handleUnsnoozeAlerts(req, res, sheets) {
  const { fingerprintHash, fingerprintHashes, automationCommanderSheetId: acId, sessionId } = req.body || {};
  if (Array.isArray(fingerprintHashes) && fingerprintHashes.length > 500) {
    return res.status(400).json({ success: false, error: "Too many alert fingerprints in batch (max 500)." });
  }
  const hashes = Array.isArray(fingerprintHashes) && fingerprintHashes.length > 0
    ? fingerprintHashes.filter(Boolean)
    : (fingerprintHash ? [fingerprintHash] : []);
  if (hashes.length === 0 || !acId) {
    return res.status(400).json({ success: false, error: "Missing fingerprintHash(es) or automationCommanderSheetId" });
  }

  const sessionUser = req._liveSessionUser || (await resolveLiveSessionUser(req, res)) || getSessionUser(req);
  if (!sessionUser) return res.status(401).json({ success: false, error: "Unauthorized" });

  try {
    await ensureAlertMemoryTab(sheets, acId);
    const memoryRows = await queryAlertMemoryTargeted(sheets, acId, { hashes });
    const isAdmin = !!(sessionUser.isAdmin || sessionUser.role === "Admin");
    const actorName = sessionUser.name || (sessionUser.email ? sessionUser.email.split("@")[0] : "");
    const nowIso = new Date().toISOString();

    const batchUpdates = [];
    const removedCacheRows = [];
    const handledStatusReset = {};
    const restoredItems = [];

    for (const hash of hashes) {
      const memoryRow = findMemoryRow(memoryRows, hash);
      if (!memoryRow || (memoryRow.status !== "task" && memoryRow.status !== "task_resolved")) continue;
      if (!isAdmin && !isUserAuthorizedForClient(sessionUser, memoryRow.clientName)) {
        continue;
      }

      let taskMeta = {};
      try { taskMeta = JSON.parse(memoryRow.dataSnapshot || "{}"); } catch (_) { }
      if (isTaskRestrictedForUser_(memoryRow.alertType, taskMeta, sessionUser)) {
        continue;
      }
      if (!isTaskOwnedByUser_(taskMeta, sessionUser)) {
        continue;
      }

      let originalAlert = null;
      if (taskMeta.alertData) {
        try {
          originalAlert = typeof taskMeta.alertData === "string" ? JSON.parse(taskMeta.alertData) : taskMeta.alertData;
        } catch (_) { originalAlert = null; }
      }
      if (!originalAlert || typeof originalAlert !== "object") {
        originalAlert = {
          fingerprintHash: memoryRow.fingerprintHash,
          type: memoryRow.alertType || taskMeta.alertType || "alert",
          flagType: taskMeta.flagType || memoryRow.alertType || "",
          clientName: memoryRow.clientName || "",
          heading: memoryRow.alertSummary || "Alert",
          summary: {
            summary: memoryRow.alertSummary || "",
            invoiceNo: taskMeta.invoiceNo || "",
            reference: taskMeta.reference || "",
            amount: taskMeta.amount || "",
            status: taskMeta.status || "",
          },
          masterSheetId: taskMeta.masterSheetId || "",
          isProactive: Boolean(taskMeta.isProactive || memoryRow.category === "proactive"),
          proactiveAlertKey: taskMeta.proactiveAlertKey || "",
        };
      }
      if (!originalAlert.fingerprintHash) originalAlert.fingerprintHash = memoryRow.fingerprintHash;

      const preservedNotes = Array.isArray(taskMeta.furtherNotes) ? [...taskMeta.furtherNotes] : [];
      if (taskMeta.taskNote && !/^Snoozed\s*\(/i.test(String(taskMeta.taskNote).trim())) {
        const legacyText = String(taskMeta.taskNote).trim();
        if (!preservedNotes.some(n => String(n?.text || "").trim() === legacyText)) {
          preservedNotes.unshift({
            text: legacyText,
            timestamp: taskMeta.taskCreatedAt || taskMeta.snoozedAt || memoryRow.firstSeen || "",
            authorName: taskMeta.createdByName || taskMeta.snoozedByName || "",
            authorEmail: taskMeta.createdByEmail || taskMeta.snoozedByEmail || "",
            system: false,
          });
        }
      }
      preservedNotes.push({
        text: actorName ? `Unsnoozed by ${actorName} — returned to active alerts.` : "Unsnoozed — returned to active alerts.",
        timestamp: nowIso,
        authorName: actorName,
        authorEmail: sessionUser.email || "",
        system: true,
      });

      const restoredSnapObj = { ...originalAlert, furtherNotes: preservedNotes };
      delete restoredSnapObj.snoozedUntil;
      delete restoredSnapObj.snoozedByEmail;
      delete restoredSnapObj.snoozedByName;
      delete restoredSnapObj.snoozedAt;
      delete restoredSnapObj.taskNote;

      const normalizedNotes = normalizeAlertNotesFromSnapshot(restoredSnapObj, { isAdmin });
      if (normalizedNotes.length > 0) {
        originalAlert.alertNotes = normalizedNotes;
      }

      const category = memoryRow.category || (taskMeta.isProactive ? "proactive" : (originalAlert.isNoAction ? "informational" : "discrepancy"));

      batchUpdates.push({
        rowIndex: memoryRow.rowIndex,
        updates: {
          ...memoryRow,
          status: "cached",
          snoozedUntil: "",
          ignoreReason: "",
          preserveHandledStatus: false,
          dataSnapshot: JSON.stringify(restoredSnapObj),
        },
      });
      removedCacheRows.push({ fingerprintHash: memoryRow.fingerprintHash, clientName: memoryRow.clientName });
      handledStatusReset[memoryRow.fingerprintHash] = "cached";
      restoredItems.push({ alert: originalAlert, category, clientName: memoryRow.clientName, fingerprintHash: memoryRow.fingerprintHash });
    }

    if (batchUpdates.length === 0) {
      return res.status(404).json({ success: false, error: "No eligible snoozed alerts found to unsnooze" });
    }

    await updateAlertMemoryRowsBatch(sheets, acId, batchUpdates);
    await updateTasksInCache(removedCacheRows, true);
    await updateHandledAlertHashesBatch(acId, handledStatusReset);
    try {
      waitUntil(
        import("./relationalAlertsService.js")
          .then(({ mirrorSnoozeTaskMutationToPulseAlerts }) =>
            mirrorSnoozeTaskMutationToPulseAlerts({
              op: "unsnooze",
              fingerprintHashes: restoredItems.map((i) => i.fingerprintHash).filter(Boolean),
              sessionUser,
            })
          )
          .catch(() => {})
      );
    } catch (_) {}

    for (const item of restoredItems) {
      await restoreAlertToCacheAndSession(item.alert, item.category, sessionId);
    }

    logPmaActivity(sheets, {
      automationCommanderSheetId: acId,
      clientName: restoredItems.length === 1 ? (restoredItems[0].clientName || "") : "Multiple Clients",
      category: "TRIAGE",
      action: restoredItems.length === 1 ? "Alert Unsnoozed" : "Alerts Unsnoozed (Bulk)",
      summary: restoredItems.length === 1
        ? `Unsnoozed alert for ${restoredItems[0].clientName || "Client"}`
        : `Unsnoozed ${restoredItems.length} alerts in bulk`,
      details: { count: restoredItems.length, hashes: restoredItems.map(i => i.fingerprintHash) },
      userEmail: sessionUser.email || "",
      fingerprintHash: restoredItems.length === 1 ? restoredItems[0].fingerprintHash : "",
    });

    const responseAlerts = restoredItems.map(item => {
      const safeAlert = isAdmin
        ? item.alert
        : (sanitizeTriageAlertCollectionForNonAdmin_([item.alert])[0] || {
            fingerprintHash: item.fingerprintHash,
            clientName: item.clientName,
            alertNotes: item.alert.alertNotes || [],
          });
      return {
        alert: safeAlert,
        category: item.category,
        clientName: item.clientName,
        fingerprintHash: item.fingerprintHash,
      };
    });

    return res.status(200).json({
      success: true,
      count: restoredItems.length,
      restoredAlerts: responseAlerts,
      ...(responseAlerts.length === 1 ? responseAlerts[0] : {}),
    });
  } catch (err) {
    return res.status(500).json({ success: false, error: err.message });
  }
}

export async function handleAddAlertNote(req, res, sheets) {
  const { fingerprintHash, alert, clientName, noteText, isProactive, isInfo, automationCommanderSheetId: acId, sessionId } = req.body || {};
  const trimmedNote = String(noteText || "").trim();
  if (!trimmedNote) return res.status(400).json({ success: false, error: "Note text is required" });
  if (trimmedNote.length > 2000) return res.status(400).json({ success: false, error: "Note exceeds 2000 characters" });
  if (!acId) return res.status(400).json({ success: false, error: "Missing automationCommanderSheetId" });

  const sessionUser = req._liveSessionUser || (await resolveLiveSessionUser(req, res)) || getSessionUser(req);
  if (!sessionUser) return res.status(401).json({ success: false, error: "Unauthorized" });

  const isAdmin = !!(sessionUser.isAdmin || sessionUser.role === "Admin");
  const targetClientName = String(clientName || alert?.clientName || "").trim();
  const rawAlertKey = alert?.alertKey || alert?.proactiveAlertKey || "";
  const effectiveHash = String(
    fingerprintHash ||
    alert?.fingerprintHash ||
    (rawAlertKey ? createHash("sha256").update(rawAlertKey).digest("hex").substring(0, 16) : "") ||
    (alert ? buildAlertFingerprint(alert) : "")
  ).trim();
  if (!effectiveHash) return res.status(400).json({ success: false, error: "Missing fingerprintHash or alert" });

  const alertType = alert?.type || alert?.flagType || alert?.alertType || "";
  if (!isAdmin && targetClientName && !isUserAuthorizedForClient(sessionUser, targetClientName)) {
    return res.status(403).json({ success: false, error: "Forbidden: Access denied to this client." });
  }
  if (alertType && isTaskRestrictedForUser_(alertType, { isAdminOnly: ADMIN_ONLY_ALERT_TYPES.has(alertType) }, sessionUser)) {
    return res.status(403).json({ success: false, error: "Forbidden: Access denied to restricted alert." });
  }

  try {
    await ensureAlertMemoryTab(sheets, acId);
    const rawLegacyKey = alert?.legacyAlertKey || alert?.metadata?.legacyAlertKey || "";
    const legacyHash = rawLegacyKey ? createHash("sha256").update(rawLegacyKey).digest("hex").substring(0, 16) : null;
    const effectiveIsProactive = Boolean(isProactive || alert?.isProactive || rawAlertKey || KNOWN_PROACTIVE_ALERT_TYPES.has(alertType));

    const memoryRows = await queryAlertMemoryTargeted(sheets, acId, {
      hashes: [effectiveHash, legacyHash].filter(Boolean),
      ...(targetClientName ? { clientName: targetClientName } : {}),
    });
    const candidates = findMatchingTaskMemoryCandidates_(memoryRows, {
      fingerprintHash: effectiveHash,
      legacyHash,
      alertKey: rawAlertKey,
      legacyAlertKey: rawLegacyKey,
      rowIndex: alert?.rowIndex ?? null,
      clientName: targetClientName,
      alertType,
      isProactive: effectiveIsProactive,
    });
    const memoryRow = candidates[0] || findMemoryRow(memoryRows, effectiveHash);

    if (memoryRow) {
      if (!isAdmin && (!memoryRow.clientName || !isUserAuthorizedForClient(sessionUser, memoryRow.clientName))) {
        return res.status(403).json({ success: false, error: "Forbidden: Access denied to this client." });
      }
      if (targetClientName && memoryRow.clientName && !matchesClientName(targetClientName, memoryRow.clientName)) {
        return res.status(403).json({ success: false, error: "Forbidden: Alert identifier does not match target client." });
      }
    }

    const authorName = sessionUser.name || (sessionUser.email ? sessionUser.email.split("@")[0] : "");
    const authorEmail = sessionUser.email || "";
    const nowIso = new Date().toISOString();
    const newNoteObj = {
      text: trimmedNote,
      timestamp: nowIso,
      authorName,
      authorEmail,
      system: false,
    };

    let snap = {};
    let resolvedHash = effectiveHash;
    let resolvedClient = targetClientName;

    if (memoryRow) {
      try { snap = JSON.parse(memoryRow.dataSnapshot || "{}"); } catch (_) { snap = {}; }
      if (isTaskRestrictedForUser_(memoryRow.alertType, snap, sessionUser)) {
        return res.status(403).json({ success: false, error: "Forbidden: Access denied to restricted alert." });
      }
      const notesArr = Array.isArray(snap.furtherNotes) ? [...snap.furtherNotes] : [];
      notesArr.push(newNoteObj);
      snap.furtherNotes = notesArr;
      resolvedHash = memoryRow.fingerprintHash || effectiveHash;
      resolvedClient = memoryRow.clientName || targetClientName;

      const updatedRow = {
        ...memoryRow,
        preserveHandledStatus: false,
        dataSnapshot: JSON.stringify(snap),
      };
      await updateAlertMemoryRow(sheets, acId, memoryRow.rowIndex, updatedRow);
      if (memoryRow.status === "task" || memoryRow.status === "task_resolved") {
        await updateTaskInCache(updatedRow);
      }
    } else {
      if (!targetClientName) {
        return res.status(400).json({ success: false, error: "Missing clientName for new alert note" });
      }
      const alertSummary = alert?.summary?.summary || alert?.heading || alert?.flagDetail || `${alertType || "alert"}`;
      const category = effectiveIsProactive ? "proactive" : (isInfo || alert?.isNoAction ? "informational" : "discrepancy");
      snap = {
        ...(alert && typeof alert === "object" ? alert : {}),
        ...(rawAlertKey ? { alertKey: rawAlertKey } : {}),
        furtherNotes: [newNoteObj],
      };
      await appendAlertMemoryRow(sheets, acId, {
        fingerprintHash: effectiveHash,
        alertType: alertType || "alert",
        clientName: targetClientName,
        alertSummary,
        cachedOptionsJSON: "",
        status: "cached",
        ignoreReason: "",
        category,
        dataSnapshot: JSON.stringify(snap),
      });
    }

    const normalizedNotes = normalizeAlertNotesFromSnapshot(snap, { isAdmin });

    // Best-effort update to active Redis session alertNotes
    if (sessionId && redisClient?.isOpen) {
      try {
        const sRaw = await redisClient.get(`triage_alerts:${sessionId}`);
        if (sRaw) {
          const parsed = JSON.parse(sRaw);
          const patchList = (arr) => (Array.isArray(arr) ? arr.map(item => {
            if (!item) return item;
            const matchFp = item.fingerprintHash && item.fingerprintHash === resolvedHash;
            const matchKey = rawAlertKey && item.alertKey && item.alertKey === rawAlertKey;
            return (matchFp || matchKey) ? { ...item, alertNotes: normalizedNotes } : item;
          }) : arr);
          parsed.alerts = patchList(parsed.alerts);
          parsed.noActionAlerts = patchList(parsed.noActionAlerts);
          parsed.proactiveAlerts = patchList(parsed.proactiveAlerts);
          await redisClient.set(`triage_alerts:${sessionId}`, JSON.stringify(parsed), { EX: TRIAGE_SESSION_TTL_SECONDS });
        }
      } catch (_) { }
    }

    logPmaActivity(sheets, {
      automationCommanderSheetId: acId,
      clientName: resolvedClient || "",
      category: "TRIAGE",
      action: "Alert Note Added",
      summary: `Added note to alert for ${resolvedClient || "Client"}: "${trimmedNote}"`,
      details: { fingerprintHash: resolvedHash, noteText: trimmedNote, clientName: resolvedClient },
      userEmail: authorEmail,
      fingerprintHash: resolvedHash,
      alertKey: rawAlertKey,
    });

    return res.status(200).json({
      success: true,
      fingerprintHash: resolvedHash,
      alertKey: rawAlertKey,
      note: normalizedNotes[normalizedNotes.length - 1] || newNoteObj,
      notes: normalizedNotes,
    });
  } catch (err) {
    return res.status(500).json({ success: false, error: err.message });
  }
}

export async function handleGetAlertNotes(req, res, sheets) {
  const { clientName = "", hashes = [], automationCommanderSheetId: acId } = req.body || {};
  if (!acId) return res.status(400).json({ success: false, error: "Missing automationCommanderSheetId" });
  if (Array.isArray(hashes) && hashes.length > 500) {
    return res.status(400).json({ success: false, error: "Too many hashes in batch (max 500)." });
  }

  const sessionUser = req._liveSessionUser || (await resolveLiveSessionUser(req, res)) || getSessionUser(req);
  if (!sessionUser) return res.status(401).json({ success: false, error: "Unauthorized" });

  const isAdmin = !!(sessionUser.isAdmin || sessionUser.role === "Admin");
  const cleanClient = typeof clientName === "string" ? clientName.trim() : "";
  const cleanHashes = Array.isArray(hashes) ? hashes.filter(Boolean) : [];
  if (!cleanClient && cleanHashes.length === 0) {
    return res.status(400).json({ success: false, error: "Missing clientName or hashes" });
  }
  if (!isAdmin && cleanClient && !isUserAuthorizedForClient(sessionUser, cleanClient)) {
    return res.status(403).json({ success: false, error: "Forbidden: Access denied to this client." });
  }

  try {
    await ensureAlertMemoryTab(sheets, acId);
    const [rows, excludedClientNamesSet] = await Promise.all([
      queryAlertMemoryTargeted(sheets, acId, {
        ...(cleanClient ? { clientName: cleanClient } : {}),
        ...(cleanHashes.length > 0 ? { hashes: cleanHashes } : {}),
      }),
      getExcludedClientNamesSet().catch(() => new Set()),
    ]);

    const assignedList = Array.isArray(sessionUser.assignedClients) ? sessionUser.assignedClients : [];
    const notesByHash = {};
    const notesByAlertKey = {};

    for (const r of rows || []) {
      const cLower = String(r.clientName || "").trim().toLowerCase();
      if (cLower && excludedClientNamesSet.has(cLower)) continue;
      if (!isAdmin && !assignedList.some(a => matchesClientName(a, r.clientName))) continue;
      let snap = {};
      try { snap = JSON.parse(r.dataSnapshot || "{}"); } catch (_) { snap = {}; }
      if (isTaskRestrictedForUser_(r.alertType, snap, sessionUser)) continue;

      const notes = normalizeAlertNotesFromSnapshot(snap, { isAdmin });
      if (notes.length === 0) continue;
      if (r.fingerprintHash) notesByHash[r.fingerprintHash] = notes;
      const aKey = snap.alertKey || snap.proactiveAlertKey || "";
      if (aKey) notesByAlertKey[aKey] = notes;
    }

    return res.status(200).json({ success: true, notesByHash, notesByAlertKey });
  } catch (err) {
    return res.status(500).json({ success: false, error: err.message });
  }
}

const ACTIONED_ACTIVITY_ACTIONS = new Set([
  "Alert Option Accepted",
  "Split invoice placed",
  "Job Deleted via Triage",
  "Proactive Alert Resolved",
  "Proactive Alert Acknowledged",
  "Proactive Alerts Acknowledged",
  "Flag Resolved",
  "Flags Resolved",
  "Task Resolved",
]);

export async function handleGetActionedAlerts(req, res, sheets) {
  const { clientName = "", days = 90, automationCommanderSheetId: acId } = req.body || {};
  if (!acId) return res.status(400).json({ success: false, error: "Missing automationCommanderSheetId" });

  const sessionUser = req._liveSessionUser || (await resolveLiveSessionUser(req, res)) || getSessionUser(req);
  if (!sessionUser) return res.status(401).json({ success: false, error: "Unauthorized" });

  const isAdmin = !!(sessionUser.isAdmin || sessionUser.role === "Admin");
  const cleanClient = typeof clientName === "string" ? clientName.trim() : "";
  if (!isAdmin && cleanClient && !isUserAuthorizedForClient(sessionUser, cleanClient)) {
    return res.status(403).json({ success: false, error: "Forbidden: Access denied to this client." });
  }

  const parsedDays = Number(days);
  const cutoffMs = Number.isFinite(parsedDays) && parsedDays > 0
    ? Date.now() - parsedDays * 86400000
    : 0;

  try {
    await ensureAlertMemoryTab(sheets, acId);
    const [memoryRows, pmaActivity, excludedClientNamesSet] = await Promise.all([
      queryAlertMemoryTargeted(sheets, acId, {
        statuses: ["accepted", "task_resolved", "auto_resolved"],
        ...(cleanClient ? { clientName: cleanClient } : {}),
      }),
      fetchPmaActivity(sheets, acId, cleanClient || null).catch(() => []),
      getExcludedClientNamesSet().catch(() => new Set()),
    ]);

    const activityByHash = new Map();
    const activityByAlertKey = new Map();
    const actionedActivityEvents = [];

    for (const act of Array.isArray(pmaActivity) ? pmaActivity : []) {
      if (!act || !ACTIONED_ACTIVITY_ACTIONS.has(act.action)) continue;
      const details = act.structuredDetails && typeof act.structuredDetails === "object" ? act.structuredDetails : {};
      const fp = String(details.fingerprintHash || act.fingerprintHash || "").trim();
      const aKey = String(details.alertKey || act.alertKey || "").trim();
      if (fp && !activityByHash.has(fp)) activityByHash.set(fp, act);
      if (aKey && !activityByAlertKey.has(aKey)) activityByAlertKey.set(aKey, act);
      actionedActivityEvents.push(act);
    }

    const assignedList = Array.isArray(sessionUser.assignedClients) ? sessionUser.assignedClients : [];
    const isClientAllowed = (cName) => {
      const cLower = String(cName || "").trim().toLowerCase();
      if (cLower && excludedClientNamesSet.has(cLower)) return false;
      if (isAdmin) return true;
      return assignedList.some(a => matchesClientName(a, cName));
    };

    const items = [];
    const seenFingerprints = new Set();
    const seenAlertKeys = new Set();

    for (const r of memoryRows || []) {
      if (!isClientAllowed(r.clientName)) continue;

      let snap = {};
      try { snap = JSON.parse(r.dataSnapshot || "{}"); } catch (_) { snap = {}; }

      const isManualTaskResolved = r.status === "task_resolved" && !snap.autoResolvedReason;
      const isAcceptedAutoResolved = r.status === "auto_resolved" && snap.wasAccepted === true;
      if (r.status !== "accepted" && !isManualTaskResolved && !isAcceptedAutoResolved) continue;

      let parsedAlert = {};
      try {
        if (snap.alertData) {
          parsedAlert = typeof snap.alertData === "string" ? JSON.parse(snap.alertData) : snap.alertData;
        }
      } catch (_) { parsedAlert = {}; }

      const alertType = r.alertType || snap.alertType || parsedAlert?.alertType || parsedAlert?.flagType || "";
      if (isTaskRestrictedForUser_(alertType, snap, sessionUser)) continue;

      const aKey = String(snap.alertKey || snap.proactiveAlertKey || parsedAlert?.alertKey || "").trim();
      const matchedAct = (r.fingerprintHash && activityByHash.get(r.fingerprintHash)) || (aKey && activityByAlertKey.get(aKey)) || null;
      const actDetails = matchedAct?.structuredDetails || {};

      const actionedAt = snap.actionedAt || snap.resolvedAt || matchedAct?.timestamp || r.lastSeen || r.firstSeen || "";
      const actionedMs = actionedAt ? Date.parse(actionedAt) : NaN;
      if (cutoffMs > 0 && Number.isFinite(actionedMs) && actionedMs < cutoffMs) continue;

      const rawActionTaken = snap.actionTaken || snap.resolution || actDetails.optionTitle || "";
      const isAckAction =
        snap.actionKind === "acknowledged" ||
        (!snap.actionKind && !rawActionTaken && (
          r.category === "informational" ||
          String(r.alertSummary || "").toLowerCase().includes("acknowledged") ||
          matchedAct?.action === "Proactive Alert Acknowledged" ||
          matchedAct?.action === "Flag Resolved" ||
          matchedAct?.action === "Flags Resolved"
        ));
      const actionKind = isAckAction ? "acknowledged" : "actioned";
      const actionTaken = scrubActionTakenForUser_(
        rawActionTaken || (actionKind === "acknowledged" ? "Acknowledged" : "Resolved"),
        isAdmin
      );

      const actionedBy = String(
        snap.actionedByName ||
        snap.actionedByEmail ||
        matchedAct?.userEmail ||
        snap.createdByName ||
        snap.createdByEmail ||
        ""
      ).trim();

      const headline = buildUserFriendlyActionedHeadline_(r, snap, parsedAlert, isAdmin);
      const rawDetail = parsedAlert?.detail || snap.detail || "";
      const detail = rawDetail && rawDetail !== headline ? scrubAlertTextForUser_(rawDetail, isAdmin) : "";
      const notes = normalizeAlertNotesFromSnapshot(snap, { isAdmin });

      if (r.fingerprintHash) seenFingerprints.add(r.fingerprintHash);
      if (aKey) seenAlertKeys.add(aKey);

      items.push({
        id: r.fingerprintHash || aKey || `${r.clientName}-${actionedAt}`,
        fingerprintHash: r.fingerprintHash || "",
        alertKey: aKey,
        clientName: r.clientName || "",
        alertType,
        readableType: getReadableAlertTypeLabel(alertType, parsedAlert || snap),
        categoryGroup: resolveCategoryGroup_(alertType, r.category),
        actionKind,
        headline: headline || getReadableAlertTypeLabel(alertType, snap),
        detail,
        actionTaken,
        actionedAt,
        actionedBy,
        notes,
      });
    }

    // Include historical PMA alert-resolution events from activity_logs if not already represented in AlertMemory
    for (const act of actionedActivityEvents) {
      if (!isClientAllowed(act.clientName)) continue;
      const actMs = act.timestamp ? Date.parse(act.timestamp) : NaN;
      if (cutoffMs > 0 && Number.isFinite(actMs) && actMs < cutoffMs) continue;

      const details = act.structuredDetails && typeof act.structuredDetails === "object" ? act.structuredDetails : {};
      const fp = String(details.fingerprintHash || act.fingerprintHash || "").trim();
      const aKey = String(details.alertKey || act.alertKey || "").trim();
      if (fp && seenFingerprints.has(fp)) continue;
      if (aKey && seenAlertKeys.has(aKey)) continue;

      const alertType = String(details.alertType || details.flagType || (aKey ? aKey.split("|")[0] : "") || "").trim();
      if (isTaskRestrictedForUser_(alertType, { isAdminOnly: ADMIN_ONLY_ALERT_TYPES.has(alertType) }, sessionUser)) {
        continue;
      }

      const isAck = act.action === "Proactive Alert Acknowledged" || act.action === "Proactive Alerts Acknowledged" || act.action === "Flag Resolved" || act.action === "Flags Resolved";
      const rawActionTaken = details.optionTitle || details.resolution || (act.action === "Split invoice placed" ? "Split invoice across jobs" : act.action === "Job Deleted via Triage" ? `Removed job ${details.jobName || ""}`.trim() : "");

      items.push({
        id: act.id || fp || aKey || `${act.clientName}-${act.timestamp}`,
        fingerprintHash: fp,
        alertKey: aKey,
        clientName: act.clientName || "",
        alertType,
        readableType: getReadableAlertTypeLabel(alertType),
        categoryGroup: resolveCategoryGroup_(alertType, act.category),
        actionKind: isAck ? "acknowledged" : "actioned",
        headline: scrubAlertTextForUser_(act.summary || getReadableAlertTypeLabel(alertType), isAdmin),
        detail: "",
        actionTaken: scrubActionTakenForUser_(rawActionTaken || (isAck ? "Acknowledged" : "Resolved"), isAdmin),
        actionedAt: act.timestamp || "",
        actionedBy: String(act.userEmail || "").trim(),
        notes: [],
      });
    }

    items.sort((a, b) => {
      const ams = a.actionedAt ? Date.parse(a.actionedAt) : 0;
      const bms = b.actionedAt ? Date.parse(b.actionedAt) : 0;
      return (Number.isFinite(bms) ? bms : 0) - (Number.isFinite(ams) ? ams : 0);
    });

    return res.status(200).json({
      success: true,
      count: items.length,
      actionedAlerts: items,
    });
  } catch (err) {
    return res.status(500).json({ success: false, error: err.message });
  }
}