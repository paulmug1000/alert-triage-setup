/**
 * Pure browser-safe helpers for permanently ignored accounting items
 * (invoices / credit notes and direct costs / contractor bills / pass-through costs).
 */
import { formatInvoiceNumber } from "./helpers.js";

export function normalizeIgnoredItemType(raw) {
  const s = String(raw || "").trim().toLowerCase();
  if (s === "invoice" || s === "invoices" || s === "inv") return "invoice";
  if (
    s === "direct_cost" ||
    s === "directcost" ||
    s === "direct_costs" ||
    s === "expense" ||
    s === "expenses" ||
    s === "contractors" ||
    s === "contractor" ||
    s === "passthrough" ||
    s === "pass_through" ||
    s === "pass-through"
  ) {
    return "direct_cost";
  }
  return "";
}

export function normalizeIgnoredItemKey(itemType, rawKey) {
  const type = normalizeIgnoredItemType(itemType);
  const s = String(rawKey ?? "")
    .replace(/^['#]+/, "")
    .trim()
    .toLowerCase();
  if (!s) return "";
  if (type === "invoice") return s;
  return s;
}

export function normalizeIgnoredExternalId(rawExt) {
  return String(rawExt ?? "")
    .replace(/^['#]+/, "")
    .trim()
    .toLowerCase();
}

export function normalizeIgnoredCostSubtype(rawSubtype) {
  const s = String(rawSubtype || "").trim().toLowerCase();
  if (s === "contractors" || s === "contractor") return "contractors";
  if (s === "passthrough" || s === "pass_through" || s === "pass-through") return "passthrough";
  return "";
}

function toFiniteNumber(val, fallback = 0) {
  const n = Number(val);
  return Number.isFinite(n) ? n : fallback;
}

export function normalizeIgnoredItemRecord(row) {
  if (!row || typeof row !== "object") return null;
  const itemType = normalizeIgnoredItemType(row.item_type ?? row.itemType);
  const itemKey = normalizeIgnoredItemKey(itemType, row.item_key ?? row.itemKey);
  if (!itemType || !itemKey) return null;

  const externalId = String(row.external_id ?? row.externalId ?? "").replace(/^['#]+/, "").trim();
  const displayRef = String(row.display_ref ?? row.displayRef ?? "").replace(/^['#]+/, "").trim();
  const accountingRecordId = row.accounting_record_id ?? row.accountingRecordId ?? null;
  const costSubtype = normalizeIgnoredCostSubtype(row.cost_subtype ?? row.costSubtype);

  return {
    id: row.id || null,
    clientId: row.client_id ?? row.clientId ?? null,
    clientName: String(row.client_name ?? row.clientName ?? "").trim(),
    itemType,
    itemKey,
    externalId,
    accountingRecordId: accountingRecordId ? String(accountingRecordId).trim() : null,
    displayRef: displayRef || String(row.item_key ?? row.itemKey ?? "").replace(/^['#]+/, "").trim(),
    partyName: String(row.party_name ?? row.partyName ?? "").trim(),
    description: String(row.description ?? "").trim(),
    txnDate: String(row.txn_date ?? row.txnDate ?? "").trim(),
    netAmount: Math.round(toFiniteNumber(row.net_amount ?? row.netAmount, 0) * 100) / 100,
    grossAmount: Math.round(toFiniteNumber(row.gross_amount ?? row.grossAmount, 0) * 100) / 100,
    currencyCode: String(row.currency_code ?? row.currencyCode ?? "GBP").trim().toUpperCase() || "GBP",
    isCreditNote: Boolean(row.is_credit_note ?? row.isCreditNote),
    costSubtype,
    ignoreReason: String(row.ignore_reason ?? row.ignoreReason ?? "").trim(),
    ignoredBy: String(row.ignored_by ?? row.ignoredBy ?? "").trim(),
    ignoredByName: String(row.ignored_by_name ?? row.ignoredByName ?? "").trim(),
    ignoredAt: String(row.ignored_at ?? row.ignoredAt ?? "").trim(),
    updatedAt: String(row.updated_at ?? row.updatedAt ?? "").trim(),
  };
}

function addInvoiceKeyVariants(map, rawVal, rec, invFormatRule = "") {
  const norm = normalizeIgnoredItemKey("invoice", rawVal);
  if (!norm) return;
  if (!map.has(norm)) map.set(norm, rec);
  const noLeadingZeros = norm.replace(/^0+(?=\d)/, "");
  if (noLeadingZeros && /^\d+$/.test(noLeadingZeros) && !map.has(noLeadingZeros)) {
    map.set(noLeadingZeros, rec);
  }
  if (invFormatRule) {
    const formatted = normalizeIgnoredItemKey(
      "invoice",
      formatInvoiceNumber(String(rawVal || "").replace(/^['#]+/, "").trim(), invFormatRule)
    );
    if (formatted && !map.has(formatted)) {
      map.set(formatted, rec);
    }
    const fmtNoZeros = formatted ? formatted.replace(/^0+(?=\d)/, "") : "";
    if (fmtNoZeros && /^\d+$/.test(fmtNoZeros) && !map.has(fmtNoZeros)) {
      map.set(fmtNoZeros, rec);
    }
  }
}

export function buildIgnoredItemsLookup(rows = [], itemType = "invoice", invFormatRule = "") {
  const targetType = normalizeIgnoredItemType(itemType);
  const byKey = new Map();
  const byExternalId = new Map();
  const byAccountingId = new Map();

  for (const raw of Array.isArray(rows) ? rows : []) {
    const rec = normalizeIgnoredItemRecord(raw);
    if (!rec) continue;
    if (targetType && rec.itemType !== targetType) continue;

    if (targetType === "invoice") {
      addInvoiceKeyVariants(byKey, rec.itemKey, rec, invFormatRule);
      if (rec.displayRef) {
        addInvoiceKeyVariants(byKey, rec.displayRef, rec, invFormatRule);
      }
    } else {
      if (rec.itemKey && !byKey.has(rec.itemKey)) byKey.set(rec.itemKey, rec);
    }

    const normExt = normalizeIgnoredExternalId(rec.externalId);
    if (normExt && !byExternalId.has(normExt)) {
      byExternalId.set(normExt, rec);
    }

    if (rec.accountingRecordId && !byAccountingId.has(rec.accountingRecordId)) {
      byAccountingId.set(rec.accountingRecordId, rec);
    }
  }

  return {
    itemType: targetType,
    byKey,
    byExternalId,
    byAccountingId,
    size: byKey.size + byExternalId.size + byAccountingId.size,
  };
}

export function findIgnoredAccountingItemMatch(lookup, candidate, invFormatRule = "") {
  if (!lookup || !candidate || typeof candidate !== "object") return null;
  if (
    lookup.byKey.size === 0 &&
    lookup.byExternalId.size === 0 &&
    lookup.byAccountingId.size === 0
  ) {
    return null;
  }

  // 1. Direct accounting record UUID match
  const acctIdCandidates = [
    candidate.accountingInvoiceId,
    candidate.accountingDirectCostId,
    candidate.accounting_id,
    candidate.accountingRecordId,
    candidate.id,
  ];
  for (const rawId of acctIdCandidates) {
    const cleanId = rawId ? String(rawId).trim() : "";
    if (cleanId && lookup.byAccountingId.has(cleanId)) {
      return lookup.byAccountingId.get(cleanId);
    }
  }

  // 2. External accounting ID match
  const extCandidates = [
    candidate.externalId,
    candidate.external_id,
    candidate.invoiceId,
    candidate.appId,
    candidate.txId,
  ];
  for (const rawExt of extCandidates) {
    const normExt = normalizeIgnoredExternalId(rawExt);
    if (normExt && lookup.byExternalId.has(normExt)) {
      return lookup.byExternalId.get(normExt);
    }
  }

  // 3. Canonical item key match
  const keyCandidates =
    lookup.itemType === "invoice"
      ? [
          candidate.rawAccountingInvoiceNo,
          candidate.invoiceNo,
          candidate.invoiceNumber,
          candidate.invNo,
          candidate.entity_key,
          candidate.itemKey,
        ]
      : [
          candidate.externalId,
          candidate.external_id,
          candidate.appIdKey,
          candidate.appId,
          candidate.txId,
          candidate.entity_key,
          candidate.itemKey,
        ];

  for (const rawKey of keyCandidates) {
    const normKey = normalizeIgnoredItemKey(lookup.itemType, rawKey);
    if (!normKey) continue;
    if (lookup.byKey.has(normKey)) return lookup.byKey.get(normKey);
    if (lookup.byExternalId.has(normKey)) return lookup.byExternalId.get(normKey);

    if (lookup.itemType === "invoice") {
      const noZeros = normKey.replace(/^0+(?=\d)/, "");
      if (noZeros && /^\d+$/.test(noZeros) && lookup.byKey.has(noZeros)) {
        return lookup.byKey.get(noZeros);
      }
      if (invFormatRule) {
        const formatted = normalizeIgnoredItemKey(
          "invoice",
          formatInvoiceNumber(String(rawKey || "").replace(/^['#]+/, "").trim(), invFormatRule)
        );
        if (formatted && lookup.byKey.has(formatted)) return lookup.byKey.get(formatted);
        const fmtNoZeros = formatted ? formatted.replace(/^0+(?=\d)/, "") : "";
        if (fmtNoZeros && /^\d+$/.test(fmtNoZeros) && lookup.byKey.has(fmtNoZeros)) {
          return lookup.byKey.get(fmtNoZeros);
        }
      }
    }
  }

  return null;
}

export function filterIgnoredItemsForInboxDomain(ignoredItems = [], domain = "invoices") {
  const d = String(domain || "invoices").trim().toLowerCase();
  const list = (Array.isArray(ignoredItems) ? ignoredItems : [])
    .map((r) => normalizeIgnoredItemRecord(r))
    .filter(Boolean);

  if (d === "invoices" || d === "invoice") {
    return list.filter((it) => it.itemType === "invoice");
  }
  if (d === "contractors" || d === "contractor") {
    return list.filter((it) => it.itemType === "direct_cost" && it.costSubtype !== "passthrough");
  }
  if (d === "passthrough" || d === "pass_through" || d === "pass-through") {
    return list.filter((it) => it.itemType === "direct_cost" && it.costSubtype !== "contractors");
  }
  return list;
}
