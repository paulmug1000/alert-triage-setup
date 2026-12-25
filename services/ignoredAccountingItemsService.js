// @ts-check
/**
 * ============================================================================
 * PULSE: PERMANENTLY IGNORED ACCOUNTING ITEMS SERVICE
 * (`services/ignoredAccountingItemsService.js`)
 * ============================================================================
 * Durable per-client persistence + alert/cache synchronization for permanently
 * ignored accounting invoices/credit notes (`item_type = 'invoice'`) and direct
 * cost bills (`item_type = 'direct_cost'`).
 *
 * Pre-`0060` safe: probes `public.pulse_ignored_accounting_items` via
 * `ignoredAccountingItemsSchemaStatus.js` and degrades cleanly to
 * `tenant_key_info.connector_state.ignored_accounting_items` before DDL runs.
 *
 * Strictly server-only (`AGENTS.md` Rules 13, 15).
 * ============================================================================
 */

import { getSupabaseAdmin, isSupabaseConfigured, fetchAllPagedRows } from "./supabaseClient.js";
import {
  checkIgnoredAccountingItemsSchemaStatus,
  isMissingIgnoredAccountingItemsSchemaError,
} from "./ignoredAccountingItemsSchemaStatus.js";
import { loadTenantKeyInfo, invalidateTenantKeyInfoCache } from "./tenantKeyInfoService.js";
import { saveConnectorConfigPatch } from "./nativeConnectorUtils.js";
import { invalidatePmaClientCache } from "./cacheService.js";
import { checkPulseAlertsSchemaStatus } from "./pulseAlertsSchemaStatus.js";
import {
  queryAlertMemoryTargeted,
  updateAlertMemoryRowsBatch,
  updateHandledAlertHashesBatch,
} from "./alertMemory.js";
import { logPmaActivity } from "./pmaLogger.js";
import { DEFAULT_AC_SHEET_ID } from "./userPermissions.js";
import { matchesClientName } from "../utils/helpers.js";
import {
  normalizeIgnoredCostSubtype,
  normalizeIgnoredExternalId,
  normalizeIgnoredItemKey,
  normalizeIgnoredItemRecord,
  normalizeIgnoredItemType,
} from "../utils/ignoredAccountingItemsHelpers.js";

if (typeof window !== "undefined") {
  throw new Error(
    "SECURITY VIOLATION: services/ignoredAccountingItemsService.js must never run in browser code."
  );
}

const MAX_BATCH_SIZE = 100;
const PAGE_SIZE = 1000;
const CLIENT_ID_CHUNK = 150;

export const IGNORED_ITEM_SELECT_COLS =
  "id, client_id, client_name, item_type, item_key, external_id, accounting_record_id, display_ref, party_name, description, txn_date, net_amount, gross_amount, currency_code, is_credit_note, cost_subtype, ignore_reason, ignored_by, ignored_by_name, ignored_at, updated_at";

const INVOICE_ALERT_TYPES = ["invoiceDashboardDiscr", "invoice", "unallocated_credit_note"];
const DIRECT_COST_ALERT_TYPES = [
  "contractorsDashboardDiscr",
  "passThroughDashboardDiscr",
  "expenseDashboardDiscr",
  "expense",
];

function extractFallbackItemsFromTki_(tki) {
  const raw = tki?.connector_state?.ignored_accounting_items;
  if (!Array.isArray(raw)) return [];
  return raw.map((r) => normalizeIgnoredItemRecord(r)).filter(Boolean);
}

function mergeAndSortIgnoredItems_(primaryRows = [], fallbackRows = [], itemType = null) {
  const targetType = itemType ? normalizeIgnoredItemType(itemType) : "";
  const byComposite = new Map();

  for (const raw of [...fallbackRows, ...primaryRows]) {
    const rec = normalizeIgnoredItemRecord(raw);
    if (!rec) continue;
    if (targetType && rec.itemType !== targetType) continue;
    const k = `${rec.itemType}::${rec.itemKey}`;
    byComposite.set(k, rec);
  }

  return Array.from(byComposite.values()).sort((a, b) => {
    const ta = a.ignoredAt ? Date.parse(a.ignoredAt) : 0;
    const tb = b.ignoredAt ? Date.parse(b.ignoredAt) : 0;
    return (Number.isFinite(tb) ? tb : 0) - (Number.isFinite(ta) ? ta : 0);
  });
}

function sanitizeInboundItem_(raw, { clientId, clientName, ignoreReason, ignoredBy, ignoredByName, ignoredAtIso }) {
  if (!raw || typeof raw !== "object") return null;
  const itemType = normalizeIgnoredItemType(raw.itemType ?? raw.item_type);
  if (!itemType) return null;

  const rawKey =
    raw.itemKey ??
    raw.item_key ??
    (itemType === "invoice"
      ? raw.rawAccountingInvoiceNo || raw.invoiceNo || raw.invoiceNumber || raw.externalId || raw.external_id
      : raw.externalId || raw.external_id || raw.appId || raw.appIdKey);
  const itemKey = normalizeIgnoredItemKey(itemType, rawKey);
  if (!itemKey) return null;

  const externalId = String(
    raw.externalId ??
      raw.external_id ??
      (itemType === "invoice" ? raw.invoiceId || "" : raw.appId || raw.txId || "")
  )
    .replace(/^['#]+/, "")
    .trim()
    .slice(0, 200);

  const rawAcctId = String(
    raw.accountingRecordId ??
      raw.accounting_record_id ??
      raw.accountingInvoiceId ??
      raw.accountingDirectCostId ??
      ""
  ).trim();
  const isUuid = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(rawAcctId);

  const displayRef = String(
    raw.displayRef ??
      raw.display_ref ??
      (itemType === "invoice"
        ? raw.invoiceNo || raw.rawAccountingInvoiceNo || raw.invoiceNumber || itemKey
        : raw.reference || raw.supplier || raw.partyName || externalId || itemKey)
  )
    .replace(/^['#]+/, "")
    .trim()
    .slice(0, 120);

  const partyName = String(raw.partyName ?? raw.party_name ?? raw.client ?? raw.supplier ?? "")
    .trim()
    .slice(0, 200);
  const description = String(raw.description ?? raw.displayDescription ?? raw.reference ?? "")
    .trim()
    .slice(0, 500);
  const txnDate = String(raw.txnDate ?? raw.txn_date ?? raw.sendDate ?? raw.recDate ?? "")
    .trim()
    .slice(0, 40);
  const netNum = Number(raw.netAmount ?? raw.net_amount ?? raw.amount ?? 0);
  const grossNum = Number(raw.grossAmount ?? raw.gross_amount ?? netNum);
  const currencyCode = String(raw.currencyCode ?? raw.currency_code ?? "GBP").trim().toUpperCase().slice(0, 8) || "GBP";
  const isCreditNote = Boolean(raw.isCreditNote ?? raw.is_credit_note ?? netNum < -0.005);
  const costSubtype = itemType === "direct_cost" ? normalizeIgnoredCostSubtype(raw.costSubtype ?? raw.cost_subtype) : "";
  const reason = String(raw.ignoreReason ?? raw.ignore_reason ?? ignoreReason ?? "").trim().slice(0, 500);

  return {
    client_id: clientId,
    client_name: String(clientName || "").trim(),
    item_type: itemType,
    item_key: itemKey.slice(0, 200),
    external_id: externalId,
    accounting_record_id: isUuid ? rawAcctId : null,
    display_ref: displayRef,
    party_name: partyName,
    description,
    txn_date: txnDate,
    net_amount: Number.isFinite(netNum) ? Math.round(netNum * 100) / 100 : 0,
    gross_amount: Number.isFinite(grossNum) ? Math.round(grossNum * 100) / 100 : 0,
    currency_code: currencyCode,
    is_credit_note: isCreditNote,
    cost_subtype: costSubtype,
    ignore_reason: reason,
    ignored_by: String(ignoredBy || "").trim().slice(0, 200),
    ignored_by_name: String(ignoredByName || "").trim().slice(0, 200),
    ignored_at: ignoredAtIso,
  };
}

function doesAlertMatchTarget_(alertRow, targetType, keySet, extSet) {
  let snap = {};
  try {
    snap = alertRow.dataSnapshot ? JSON.parse(alertRow.dataSnapshot) : {};
  } catch {
    snap = {};
  }

  const rowType = String(alertRow.alertType || "").trim();
  const isInvRow = INVOICE_ALERT_TYPES.includes(rowType);
  const isDcRow = DIRECT_COST_ALERT_TYPES.includes(rowType);
  if (targetType === "invoice" && !isInvRow) return { matched: false, snap };
  if (targetType === "direct_cost" && !isDcRow) return { matched: false, snap };

  // Ensure it's a missing-item alert when explicit flags array is present
  const flagArr = snap?.data?.flags || snap?.summary?.flags || null;
  if (Array.isArray(flagArr) && flagArr.length > 0 && String(flagArr[0] || "").trim() !== "1") {
    return { matched: false, snap };
  }

  if (targetType === "invoice") {
    const candidates = [
      snap.invoiceNo,
      snap?.summary?.invoiceNo,
      snap.creditNoteNumber,
      snap?.metadata?.creditNoteNumber,
      snap?.data?.accounting?.[5],
    ];
    for (const c of candidates) {
      const k = normalizeIgnoredItemKey("invoice", c);
      if (k && (keySet.has(k) || extSet.has(k))) return { matched: true, snap };
    }
    const sumLower = String(alertRow.alertSummary || "").trim().toLowerCase();
    for (const k of keySet) {
      if (
        sumLower.startsWith(`invoice ${k} `) ||
        sumLower.startsWith(`invoice ${k} •`) ||
        sumLower.startsWith(`credit note ${k} `) ||
        sumLower.startsWith(`credit note ${k} •`) ||
        sumLower.includes(`unallocated credit note — ${k}`) ||
        sumLower.includes(`unallocated credit note - ${k}`)
      ) {
        return { matched: true, snap };
      }
    }
    return { matched: false, snap };
  }

  const txCandidates = [
    snap.transactionId,
    snap.appId,
    snap?.summary?.transactionId,
    snap?.summary?.appId,
    snap?.data?.accounting?.[6],
  ];
  for (const c of txCandidates) {
    const k = normalizeIgnoredExternalId(c);
    if (k && (keySet.has(k) || extSet.has(k))) return { matched: true, snap };
  }
  const sumLower = String(alertRow.alertSummary || "").trim().toLowerCase();
  for (const k of [...keySet, ...extSet]) {
    if (k.length >= 6 && sumLower.includes(k)) return { matched: true, snap };
  }
  return { matched: false, snap };
}

/**
 * Loads permanently ignored accounting items for a single client.
 */
export async function loadIgnoredAccountingItemsForClient(
  clientId,
  { itemType = null, supabase = null, tenantKeyInfo = null } = {}
) {
  if (!clientId) return [];
  const targetType = itemType ? normalizeIgnoredItemType(itemType) : null;
  const sb = supabase || (isSupabaseConfigured() ? getSupabaseAdmin() : null);

  let resolvedTki = tenantKeyInfo;
  if (!resolvedTki && sb) {
    resolvedTki = await loadTenantKeyInfo(clientId, { supabase: sb }).catch(() => null);
  }
  const fallbackRows = extractFallbackItemsFromTki_(resolvedTki);

  if (!sb) {
    return mergeAndSortIgnoredItems_([], fallbackRows, targetType);
  }

  const { schemaReady } = await checkIgnoredAccountingItemsSchemaStatus(sb);
  if (!schemaReady) {
    return mergeAndSortIgnoredItems_([], fallbackRows, targetType);
  }

  const dbRows = [];
  for (let from = 0; ; from += PAGE_SIZE) {
    let q = sb
      .from("pulse_ignored_accounting_items")
      .select(IGNORED_ITEM_SELECT_COLS)
      .eq("client_id", clientId)
      .order("ignored_at", { ascending: false })
      .order("id", { ascending: true })
      .range(from, from + PAGE_SIZE - 1);
    if (targetType) q = q.eq("item_type", targetType);

    const { data, error } = await q;
    if (error) {
      if (isMissingIgnoredAccountingItemsSchemaError(error)) {
        return mergeAndSortIgnoredItems_([], fallbackRows, targetType);
      }
      throw new Error(`Failed loading ignored accounting items for client ${clientId}: ${error.message || error}`);
    }
    if (Array.isArray(data) && data.length > 0) dbRows.push(...data);
    if (!Array.isArray(data) || data.length < PAGE_SIZE) break;
  }

  return mergeAndSortIgnoredItems_(dbRows, fallbackRows, targetType);
}

/**
 * Batch-loads permanently ignored accounting items for multiple clients.
 * Returns Map<clientId, Array<NormalizedIgnoredItem>>.
 */
export async function loadIgnoredAccountingItemsBatchForClients(
  clientIds = [],
  { itemType = null, supabase = null, tkiByClientId = null } = {}
) {
  const resultMap = new Map();
  const cleanIds = Array.from(new Set((clientIds || []).map((id) => String(id || "").trim()).filter(Boolean)));
  if (cleanIds.length === 0) return resultMap;

  const targetType = itemType ? normalizeIgnoredItemType(itemType) : null;
  const sb = supabase || (isSupabaseConfigured() ? getSupabaseAdmin() : null);

  const dbRowsByClient = new Map();
  if (sb) {
    const { schemaReady } = await checkIgnoredAccountingItemsSchemaStatus(sb);
    if (schemaReady) {
      for (let i = 0; i < cleanIds.length; i += CLIENT_ID_CHUNK) {
        const chunk = cleanIds.slice(i, i + CLIENT_ID_CHUNK);
        for (let from = 0; ; from += PAGE_SIZE) {
          let q = sb
            .from("pulse_ignored_accounting_items")
            .select(IGNORED_ITEM_SELECT_COLS)
            .in("client_id", chunk)
            .order("ignored_at", { ascending: false })
            .order("id", { ascending: true })
            .range(from, from + PAGE_SIZE - 1);
          if (targetType) q = q.eq("item_type", targetType);

          const { data, error } = await q;
          if (error) {
            if (isMissingIgnoredAccountingItemsSchemaError(error)) {
              break;
            }
            throw new Error(`Failed batch-loading ignored accounting items: ${error.message || error}`);
          }
          for (const row of data || []) {
            if (!row?.client_id) continue;
            if (!dbRowsByClient.has(row.client_id)) dbRowsByClient.set(row.client_id, []);
            dbRowsByClient.get(row.client_id).push(row);
          }
          if (!Array.isArray(data) || data.length < PAGE_SIZE) break;
        }
      }
    }
  }

  for (const cid of cleanIds) {
    const tki = tkiByClientId instanceof Map ? tkiByClientId.get(cid) : null;
    const fallbackRows = extractFallbackItemsFromTki_(tki);
    const dbRows = dbRowsByClient.get(cid) || [];
    resultMap.set(cid, mergeAndSortIgnoredItems_(dbRows, fallbackRows, targetType));
  }

  return resultMap;
}

/**
 * Persists permanently ignored accounting items and syncs alert_memory / caches.
 */
export async function ignoreAccountingItemsForClient({
  clientId = "",
  clientName = "",
  clientSheetId = "",
  masterSheetId = "",
  items = [],
  ignoreReason = "",
  sessionUser = null,
  sheets = null,
  acSheetId = DEFAULT_AC_SHEET_ID,
  skipAlertSync = false,
  skipActivityLog = false,
} = {}) {
  if (!clientId) throw new Error("clientId is required to ignore accounting items.");
  if (!Array.isArray(items) || items.length === 0) {
    return { success: true, ignoredCount: 0, items: [] };
  }
  if (items.length > MAX_BATCH_SIZE) {
    throw new Error(`Too many items in one request (max ${MAX_BATCH_SIZE}).`);
  }

  const sb = isSupabaseConfigured() ? getSupabaseAdmin() : null;
  if (!sb) throw new Error("Database is not configured.");

  const ignoredAtIso = new Date().toISOString();
  const ignoredBy = String(sessionUser?.email || "").trim();
  const ignoredByName = String(sessionUser?.name || "").trim();
  const cleanReason = String(ignoreReason || "").trim().slice(0, 500);

  const deduped = new Map();
  for (const raw of items) {
    const sanitized = sanitizeInboundItem_(raw, {
      clientId,
      clientName,
      ignoreReason: cleanReason,
      ignoredBy,
      ignoredByName,
      ignoredAtIso,
    });
    if (!sanitized) continue;
    deduped.set(`${sanitized.item_type}::${sanitized.item_key}`, sanitized);
  }
  const dbPayloads = Array.from(deduped.values());
  if (dbPayloads.length === 0) {
    throw new Error("No valid accounting items supplied to ignore.");
  }

  const { schemaReady } = await checkIgnoredAccountingItemsSchemaStatus(sb);
  let persistedRows = [];
  let usedFallback = false;

  if (schemaReady) {
    const { data, error } = await sb
      .from("pulse_ignored_accounting_items")
      .upsert(dbPayloads, { onConflict: "client_id,item_type,item_key" })
      .select(IGNORED_ITEM_SELECT_COLS);
    if (error) {
      if (isMissingIgnoredAccountingItemsSchemaError(error)) {
        usedFallback = true;
      } else {
        throw new Error(`Failed to persist ignored items: ${error.message || error}`);
      }
    } else {
      persistedRows = (data || []).map((r) => normalizeIgnoredItemRecord(r)).filter(Boolean);
    }
  } else {
    usedFallback = true;
  }

  if (usedFallback) {
    const tki = await loadTenantKeyInfo(clientId, { supabase: sb }).catch(() => null);
    const existing = extractFallbackItemsFromTki_(tki);
    const mergedMap = new Map();
    for (const ex of existing) {
      mergedMap.set(`${ex.itemType}::${ex.itemKey}`, ex);
    }
    for (const p of dbPayloads) {
      const norm = normalizeIgnoredItemRecord(p);
      if (norm) mergedMap.set(`${norm.itemType}::${norm.itemKey}`, norm);
    }
    const nextArr = Array.from(mergedMap.values());
    await saveConnectorConfigPatch(
      { clientId, clientName },
      { ignored_accounting_items: nextArr },
      { supabase: sb }
    );
    invalidateTenantKeyInfoCache(clientId);
    persistedRows = dbPayloads.map((p) => normalizeIgnoredItemRecord(p)).filter(Boolean);
  }

  const hasInv = dbPayloads.some((r) => r.item_type === "invoice");
  const hasDc = dbPayloads.some((r) => r.item_type === "direct_cost");
  const invKeys = new Set(dbPayloads.filter((r) => r.item_type === "invoice").map((r) => r.item_key));
  const invExts = new Set(
    dbPayloads
      .filter((r) => r.item_type === "invoice" && r.external_id)
      .map((r) => normalizeIgnoredExternalId(r.external_id))
  );
  const dcKeys = new Set(dbPayloads.filter((r) => r.item_type === "direct_cost").map((r) => r.item_key));
  const dcExts = new Set(
    dbPayloads
      .filter((r) => r.item_type === "direct_cost" && r.external_id)
      .map((r) => normalizeIgnoredExternalId(r.external_id))
  );

  // Sync matching active missing-item alerts in alert_memory + precomputed triage cache
  if (!skipAlertSync && acSheetId && clientName) {
    try {
      const alertTypes = [
        ...(hasInv ? INVOICE_ALERT_TYPES : []),
        ...(hasDc ? DIRECT_COST_ALERT_TYPES : []),
      ];
      const memRows = await queryAlertMemoryTargeted(sheets, acSheetId, {
        clientName,
        alertTypes,
        statuses: ["cached", "pending_automation"],
      });
      const updates = [];
      const hashStatusMap = {};
      const targetIdsToPrune = [];

      for (const mr of memRows || []) {
        if (!mr || (clientName && !matchesClientName(clientName, mr.clientName))) continue;
        let matchInfo = { matched: false, snap: {} };
        if (hasInv) {
          matchInfo = doesAlertMatchTarget_(mr, "invoice", invKeys, invExts);
        }
        if (!matchInfo.matched && hasDc) {
          matchInfo = doesAlertMatchTarget_(mr, "direct_cost", dcKeys, dcExts);
        }
        if (!matchInfo.matched) continue;

        const nextSnap = JSON.stringify({
          ...(matchInfo.snap && typeof matchInfo.snap === "object" ? matchInfo.snap : {}),
          ignoredAt: ignoredAtIso,
          ignoredByEmail: ignoredBy,
          ignoredByName,
          permanentlyIgnoredInInbox: true,
        });
        updates.push({
          rowIndex: mr.rowIndex,
          updates: {
            ...mr,
            status: "ignored",
            ignoreReason: cleanReason || mr.ignoreReason || "Permanently ignored from inbox",
            dataSnapshot: nextSnap,
          },
        });
        if (mr.fingerprintHash) {
          hashStatusMap[mr.fingerprintHash] = "ignored";
          targetIdsToPrune.push(mr.fingerprintHash);
        }
      }

      if (updates.length > 0) {
        await updateAlertMemoryRowsBatch(sheets, acSheetId, updates);
        await updateHandledAlertHashesBatch(acSheetId, hashStatusMap);
        const { invalidatePrecomputedMemoryCache } = await import("./triageEngine.js");
        const { prunePrecomputedInBackground_, buildClientScopedRemovalCheck_ } = await import("./alertState.js");
        invalidatePrecomputedMemoryCache();
        prunePrecomputedInBackground_({
          targetIds: targetIdsToPrune,
          canRemoveClient: buildClientScopedRemovalCheck_(null, sessionUser, [clientName]),
          label: "ignoreAccountingItemsForClient",
        });
      }
    } catch (syncErr) {
      console.warn("[ignoreAccountingItemsForClient] alert sync warning:", syncErr?.message || syncErr);
    }
  }

  // Keep relational `pulse_alerts` (Migration 0061) synchronized with ignored inbox items
  if (!skipAlertSync && clientId && (invKeys.size > 0 || invExts.size > 0 || dcKeys.size > 0 || dcExts.size > 0)) {
    let isRelationalAlertsMode = false;
    try {
      const sb = getSupabaseAdmin();
      const paStatus = sb ? await checkPulseAlertsSchemaStatus(sb).catch(() => ({ alertsTableReady: false })) : { alertsTableReady: false };
      if (sb && paStatus.alertsTableReady) {
        const { loadClientsAlertsExecModeMap } = await import("./relationalAlertsService.js");
        const modeMap = await loadClientsAlertsExecModeMap(sb).catch(() => null);
        const execMode = modeMap?.byClientId?.get(clientId)?.mode || "legacy";
        isRelationalAlertsMode = execMode === "relational_read" || execMode === "relational_only";
        const alertTypes = [
          ...(hasInv ? INVOICE_ALERT_TYPES : []),
          ...(hasDc ? DIRECT_COST_ALERT_TYPES : []),
        ];
        const { data: paRows, error: paErr } = await fetchAllPagedRows((from, to) =>
          sb
            .from("pulse_alerts")
            .select("id, alert_type, condition_hash, legacy_fingerprint_hash, alert_summary, payload, ignore_reason")
            .eq("client_id", clientId)
            .in("alert_type", alertTypes)
            .in("status", ["active", "pending_automation", "snoozed"])
            .order("id", { ascending: true })
            .range(from, to)
        );
        if (!paErr && Array.isArray(paRows) && paRows.length > 0) {
          for (const pr of paRows) {
            const fakeMem = {
              alertType: pr.alert_type,
              alertSummary: pr.alert_summary || "",
              dataSnapshot: JSON.stringify(pr.payload || {}),
            };
            let matchInfo = { matched: false, snap: {} };
            if (hasInv) matchInfo = doesAlertMatchTarget_(fakeMem, "invoice", invKeys, invExts);
            if (!matchInfo.matched && hasDc) matchInfo = doesAlertMatchTarget_(fakeMem, "direct_cost", dcKeys, dcExts);
            if (!matchInfo.matched) continue;
            const nextPayload = {
              ...(pr.payload && typeof pr.payload === "object" ? pr.payload : {}),
              ignoredAt: ignoredAtIso,
              ignoredByEmail: ignoredBy,
              ignoredByName,
              permanentlyIgnoredInInbox: true,
            };
            const { error: paUpdErr } = await sb
              .from("pulse_alerts")
              .update({
                status: "ignored",
                handled_condition_hash: pr.condition_hash || "",
                permanently_ignored_in_inbox: true,
                ignore_reason: cleanReason || pr.ignore_reason || "Permanently ignored from inbox",
                actioned_at: ignoredAtIso,
                actioned_by_email: ignoredBy,
                actioned_by_name: ignoredByName,
                action_kind: "acknowledged",
                action_taken: "Ignored",
                payload: nextPayload,
                updated_at: ignoredAtIso,
              })
              .eq("client_id", clientId)
              .eq("id", pr.id);
            if (paUpdErr) {
              throw new Error(`Failed syncing ignored status to pulse_alerts (${pr.id}): ${paUpdErr.message}`);
            }
          }
        }
      }
    } catch (paSyncErr) {
      if (isRelationalAlertsMode) throw paSyncErr;
      console.warn("[ignoreAccountingItemsForClient] pulse_alerts sync warning:", paSyncErr?.message || paSyncErr);
      await import("./alertsParityWatchdogService.js")
        .then(({ notifyShadowAlertsRuntimeError }) =>
          notifyShadowAlertsRuntimeError({
            clientName,
            source: "ignoreAccountingItemsForClient",
            errorMessage: paSyncErr?.message || String(paSyncErr),
          })
        )
        .catch(() => {});
    }
  }

  const scopes =
    hasInv && hasDc
      ? ["invoices", "expenses", "outgoings", "views"]
      : hasInv
        ? ["invoices", "views"]
        : ["expenses", "outgoings", "views"];
  await invalidatePmaClientCache(clientSheetId || clientId, masterSheetId || null, scopes).catch(() => {});

  if (!skipActivityLog) {
    const labelList = dbPayloads
      .slice(0, 5)
      .map((r) => r.display_ref || r.item_key)
      .join(", ");
    const suffix = dbPayloads.length > 5 ? ` (+${dbPayloads.length - 5} more)` : "";
    await logPmaActivity(sheets, {
      automationCommanderSheetId: acSheetId,
      clientName,
      category: hasInv ? "INVOICES" : "EXPENSES",
      action: "Item permanently ignored",
      summary: `Permanently ignored ${dbPayloads.length} ${dbPayloads.length === 1 ? "item" : "items"} (${clientName || "Client"}): ${labelList}${suffix}${cleanReason ? ` — ${cleanReason}` : ""}`,
      details: {
        count: dbPayloads.length,
        itemTypes: Array.from(new Set(dbPayloads.map((r) => r.item_type))),
        itemKeys: dbPayloads.map((r) => r.item_key),
        ignoreReason: cleanReason,
        usedFallback,
      },
      userEmail: ignoredBy,
    }).catch(() => {});
  }

  return {
    success: true,
    ignoredCount: persistedRows.length,
    items: persistedRows,
    usedFallback,
  };
}

/**
 * Restores permanently ignored accounting items back to the unassigned inbox
 * and reopens any matching ignored missing-item alerts in alert_memory.
 */
export async function unignoreAccountingItemsForClient({
  clientId = "",
  clientName = "",
  clientSheetId = "",
  masterSheetId = "",
  itemType = "",
  itemKeys = [],
  ids = [],
  sessionUser = null,
  sheets = null,
  acSheetId = DEFAULT_AC_SHEET_ID,
} = {}) {
  if (!clientId) throw new Error("clientId is required to restore ignored items.");
  const targetType = itemType ? normalizeIgnoredItemType(itemType) : "";
  const cleanKeys = Array.from(
    new Set(
      (Array.isArray(itemKeys) ? itemKeys : [itemKeys])
        .map((k) => normalizeIgnoredItemKey(targetType || "invoice", k))
        .filter(Boolean)
    )
  ).slice(0, MAX_BATCH_SIZE);
  const cleanIds = Array.from(
    new Set(
      (Array.isArray(ids) ? ids : [ids])
        .map((id) => String(id || "").trim())
        .filter((id) => /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(id))
    )
  ).slice(0, MAX_BATCH_SIZE);

  if (cleanKeys.length === 0 && cleanIds.length === 0) {
    return { success: true, restoredCount: 0, restoredItems: [] };
  }

  const sb = isSupabaseConfigured() ? getSupabaseAdmin() : null;
  if (!sb) throw new Error("Database is not configured.");

  const { schemaReady } = await checkIgnoredAccountingItemsSchemaStatus(sb);
  const restoredItems = [];

  if (schemaReady) {
    let fetchQ = sb
      .from("pulse_ignored_accounting_items")
      .select(IGNORED_ITEM_SELECT_COLS)
      .eq("client_id", clientId);
    if (targetType) fetchQ = fetchQ.eq("item_type", targetType);

    const matchedRows = [];
    if (cleanIds.length > 0) {
      const { data, error } = await fetchQ.in("id", cleanIds);
      if (!error && Array.isArray(data)) matchedRows.push(...data);
    }
    if (cleanKeys.length > 0) {
      let keyQ = sb
        .from("pulse_ignored_accounting_items")
        .select(IGNORED_ITEM_SELECT_COLS)
        .eq("client_id", clientId)
        .in("item_key", cleanKeys);
      if (targetType) keyQ = keyQ.eq("item_type", targetType);
      const { data, error } = await keyQ;
      if (!error && Array.isArray(data)) matchedRows.push(...data);
    }

    const seenRowIds = new Set();
    const idsToDelete = [];
    for (const row of matchedRows) {
      if (!row?.id || seenRowIds.has(row.id)) continue;
      seenRowIds.add(row.id);
      idsToDelete.push(row.id);
      const norm = normalizeIgnoredItemRecord(row);
      if (norm) restoredItems.push(norm);
    }

    if (idsToDelete.length > 0) {
      const { error: delErr } = await sb
        .from("pulse_ignored_accounting_items")
        .delete()
        .eq("client_id", clientId)
        .in("id", idsToDelete);
      if (delErr && !isMissingIgnoredAccountingItemsSchemaError(delErr)) {
        throw new Error(`Failed to restore ignored items: ${delErr.message || delErr}`);
      }
    }
  }

  // Also remove matching entries from pre-migration connector_state fallback
  const tki = await loadTenantKeyInfo(clientId, { supabase: sb }).catch(() => null);
  const fallbackExisting = extractFallbackItemsFromTki_(tki);
  if (fallbackExisting.length > 0) {
    const keySet = new Set(cleanKeys);
    const idSet = new Set(cleanIds);
    const remaining = fallbackExisting.filter((ex) => {
      if (targetType && ex.itemType !== targetType) return true;
      if (idSet.has(ex.id)) return false;
      if (keySet.has(ex.itemKey)) return false;
      return true;
    });
    if (remaining.length !== fallbackExisting.length) {
      for (const ex of fallbackExisting) {
        if (!remaining.includes(ex)) {
          if (!restoredItems.some((r) => r.itemType === ex.itemType && r.itemKey === ex.itemKey)) {
            restoredItems.push(ex);
          }
        }
      }
      await saveConnectorConfigPatch(
        { clientId, clientName },
        { ignored_accounting_items: remaining },
        { supabase: sb }
      );
      invalidateTenantKeyInfoCache(clientId);
    }
  }

  const effectiveKeys = new Set([
    ...cleanKeys,
    ...restoredItems.map((r) => r.itemKey).filter(Boolean),
  ]);
  const effectiveExts = new Set(
    restoredItems.map((r) => normalizeIgnoredExternalId(r.externalId)).filter(Boolean)
  );
  const restoredTypes = new Set(restoredItems.map((r) => r.itemType));
  if (targetType) restoredTypes.add(targetType);
  const hasInv = restoredTypes.has("invoice") || restoredTypes.size === 0;
  const hasDc = restoredTypes.has("direct_cost") || restoredTypes.size === 0;

  // Reopen matching ignored alerts in alert_memory so next sweep/refresh revives them
  if (acSheetId && clientName && (effectiveKeys.size > 0 || effectiveExts.size > 0)) {
    try {
      const alertTypes = [
        ...(hasInv ? INVOICE_ALERT_TYPES : []),
        ...(hasDc ? DIRECT_COST_ALERT_TYPES : []),
      ];
      const memRows = await queryAlertMemoryTargeted(sheets, acSheetId, {
        clientName,
        alertTypes,
        statuses: ["ignored"],
      });
      const updates = [];
      const hashClearMap = {};
      for (const mr of memRows || []) {
        if (!mr || (clientName && !matchesClientName(clientName, mr.clientName))) continue;
        let matched = false;
        if (hasInv && doesAlertMatchTarget_(mr, "invoice", effectiveKeys, effectiveExts).matched) {
          matched = true;
        }
        if (!matched && hasDc && doesAlertMatchTarget_(mr, "direct_cost", effectiveKeys, effectiveExts).matched) {
          matched = true;
        }
        if (!matched) continue;
        updates.push({
          rowIndex: mr.rowIndex,
          updates: {
            ...mr,
            status: "auto_resolved",
            ignoreReason: "",
          },
        });
        if (mr.fingerprintHash) {
          hashClearMap[mr.fingerprintHash] = "cached";
        }
      }
      if (updates.length > 0) {
        await updateAlertMemoryRowsBatch(sheets, acSheetId, updates);
        await updateHandledAlertHashesBatch(acSheetId, hashClearMap);
        const { invalidatePrecomputedMemoryCache } = await import("./triageEngine.js");
        invalidatePrecomputedMemoryCache();
      }
    } catch (reopenErr) {
      console.warn("[unignoreAccountingItemsForClient] alert reopen warning:", reopenErr?.message || reopenErr);
    }
  }

  // Keep relational `pulse_alerts` (Migration 0061) synchronized when restoring ignored inbox items
  if (clientId && (effectiveKeys.size > 0 || effectiveExts.size > 0)) {
    let isRelationalAlertsMode = false;
    try {
      const sb = getSupabaseAdmin();
      const paStatus = sb ? await checkPulseAlertsSchemaStatus(sb).catch(() => ({ alertsTableReady: false })) : { alertsTableReady: false };
      if (sb && paStatus.alertsTableReady) {
        const { loadClientsAlertsExecModeMap } = await import("./relationalAlertsService.js");
        const modeMap = await loadClientsAlertsExecModeMap(sb).catch(() => null);
        const execMode = modeMap?.byClientId?.get(clientId)?.mode || "legacy";
        isRelationalAlertsMode = execMode === "relational_read" || execMode === "relational_only";
        const alertTypes = [
          ...(hasInv ? INVOICE_ALERT_TYPES : []),
          ...(hasDc ? DIRECT_COST_ALERT_TYPES : []),
        ];
        const { data: paRows, error: paErr } = await fetchAllPagedRows((from, to) =>
          sb
            .from("pulse_alerts")
            .select("id, alert_type, alert_summary, payload")
            .eq("client_id", clientId)
            .in("alert_type", alertTypes)
            .eq("status", "ignored")
            .order("id", { ascending: true })
            .range(from, to)
        );
        if (!paErr && Array.isArray(paRows) && paRows.length > 0) {
          const nowIso = new Date().toISOString();
          for (const pr of paRows) {
            const fakeMem = {
              alertType: pr.alert_type,
              alertSummary: pr.alert_summary || "",
              dataSnapshot: JSON.stringify(pr.payload || {}),
            };
            let matched = false;
            if (hasInv && doesAlertMatchTarget_(fakeMem, "invoice", effectiveKeys, effectiveExts).matched) matched = true;
            if (!matched && hasDc && doesAlertMatchTarget_(fakeMem, "direct_cost", effectiveKeys, effectiveExts).matched) matched = true;
            if (!matched) continue;
            const nextPayload = pr.payload && typeof pr.payload === "object" ? { ...pr.payload } : {};
            delete nextPayload.permanentlyIgnoredInInbox;
            delete nextPayload.ignoredAt;
            delete nextPayload.ignoredByEmail;
            delete nextPayload.ignoredByName;
            const { error: paReopenErr } = await sb
              .from("pulse_alerts")
              .update({
                status: "auto_resolved",
                handled_condition_hash: "",
                review_after_date: "",
                permanently_ignored_in_inbox: false,
                ignore_reason: "",
                payload: nextPayload,
                updated_at: nowIso,
              })
              .eq("client_id", clientId)
              .eq("id", pr.id);
            if (paReopenErr) {
              throw new Error(`Failed reopening ignored alert in pulse_alerts (${pr.id}): ${paReopenErr.message}`);
            }
          }
        }
      }
    } catch (paReopenErr) {
      if (isRelationalAlertsMode) throw paReopenErr;
      console.warn("[unignoreAccountingItemsForClient] pulse_alerts reopen warning:", paReopenErr?.message || paReopenErr);
      await import("./alertsParityWatchdogService.js")
        .then(({ notifyShadowAlertsRuntimeError }) =>
          notifyShadowAlertsRuntimeError({
            clientName,
            source: "unignoreAccountingItemsForClient",
            errorMessage: paReopenErr?.message || String(paReopenErr),
          })
        )
        .catch(() => {});
    }
  }

  const scopes =
    hasInv && hasDc
      ? ["invoices", "expenses", "outgoings", "views"]
      : hasInv
        ? ["invoices", "views"]
        : ["expenses", "outgoings", "views"];
  await invalidatePmaClientCache(clientSheetId || clientId, masterSheetId || null, scopes).catch(() => {});

  const restoredCount = restoredItems.length || cleanKeys.length || cleanIds.length;
  await logPmaActivity(sheets, {
    automationCommanderSheetId: acSheetId,
    clientName,
    category: hasInv ? "INVOICES" : "EXPENSES",
    action: "Ignored item restored",
    summary: `Restored ${restoredCount} ignored ${restoredCount === 1 ? "item" : "items"} to unassigned inbox (${clientName || "Client"})`,
    details: {
      count: restoredCount,
      itemKeys: Array.from(effectiveKeys),
      itemType: targetType || "mixed",
    },
    userEmail: sessionUser?.email || "",
  }).catch(() => {});

  return {
    success: true,
    restoredCount,
    restoredItems,
  };
}
