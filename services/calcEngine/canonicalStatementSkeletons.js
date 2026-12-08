/**
 * ============================================================================
 * CANONICAL STATEMENT & STARTER OUTGOINGS SKELETONS (PHASE 11 STAGE 2)
 * ============================================================================
 * Pure relational row-skeleton builders for newly onboarded clients without
 * any dependency on `system_config.template_snapshot::*` or Master/Recon
 * spreadsheets. Preserves 100% canonical row indices, sections, schemes,
 * and system rows (`111`, `112`, `225`, `226`) across all views & Sheet Bridge.
 * ============================================================================
 */

import fs from "node:fs";

const SKELETONS = JSON.parse(
  fs.readFileSync(new URL("./canonicalStatementSkeletons.json", import.meta.url), "utf8")
);

function buildBlankRowArray_(len, label = "") {
  const arr = new Array(len).fill("");
  if (label) arr[0] = label;
  return arr;
}

export function buildCanonicalStatementSkeletonRows({
  clientId = null,
  clientName = "",
  statementType,
  nowIso = new Date().toISOString(),
} = {}) {
  const list = SKELETONS?.statements?.[statementType];
  if (!Array.isArray(list)) return [];
  return list.map((item) => {
    const label = String(item.line_label || "");
    return {
      client_id: clientId,
      client_name: clientName,
      statement_type: statementType,
      row_index: Number(item.row_index),
      section: String(item.section || ""),
      line_label: label,
      fy1_months: new Array(12).fill(""),
      fy1_total: null,
      fy2_months: new Array(12).fill(""),
      fy2_total: null,
      fy3_months: new Array(12).fill(""),
      fy3_total: null,
      raw_row: buildBlankRowArray_(50, label),
      updated_at: nowIso,
    };
  });
}

export function buildCanonicalVatSkeletonRows({
  clientId = null,
  clientName = "",
  nowIso = new Date().toISOString(),
} = {}) {
  const list = SKELETONS?.vat;
  if (!Array.isArray(list)) return [];
  return list.map((item) => {
    const label = String(item.line_label || "");
    return {
      client_id: clientId,
      client_name: clientName,
      row_index: Number(item.row_index),
      scheme: String(item.scheme || ""),
      line_label: label,
      fy1_months: new Array(12).fill(""),
      fy2_months: new Array(12).fill(""),
      fy3_months: new Array(12).fill(""),
      raw_row: buildBlankRowArray_(50, label),
      updated_at: nowIso,
    };
  });
}

export function buildCanonicalYear0SkeletonRows({
  clientId = null,
  clientName = "",
  nowIso = new Date().toISOString(),
} = {}) {
  const list = SKELETONS?.year0;
  if (!Array.isArray(list)) return [];
  return list.map((item) => {
    const label = String(item.line_label || "");
    return {
      client_id: clientId,
      client_name: clientName,
      row_index: Number(item.row_index),
      line_label: label,
      fy0_months: new Array(12).fill(""),
      fy0_total: null,
      raw_row: buildBlankRowArray_(20, label),
      updated_at: nowIso,
    };
  });
}

export function buildCanonicalStarterOutgoingItems({
  clientId,
  clientName = "",
  nowIso = new Date().toISOString(),
} = {}) {
  const list = SKELETONS?.starterOutgoings;
  if (!Array.isArray(list)) return [];
  return list.map((item) => ({
    client_id: clientId,
    client_name: clientName,
    section: item.section,
    sort_order: Number(item.sort_order),
    sheet_row_num: Number(item.sheet_row_num),
    name: String(item.name ?? ""),
    vat_applicable: String(item.vat_applicable || "No"),
    invoice_timing: String(item.invoice_timing || "Curr"),
    payment_timing: String(item.payment_timing || "Curr"),
    delivery_pct: Number(item.delivery_pct) || 0,
    is_hidden: Boolean(item.is_hidden),
    is_system_row: Boolean(item.is_system_row),
    monthly_amounts: {},
    fy_totals: {},
    raw_scalars: {},
    custom_formulas: {},
    cell_notes: {},
    created_at: nowIso,
    updated_at: nowIso,
  }));
}

export function getCanonicalFinancialTabMeta(nowIso = new Date().toISOString()) {
  const src = SKELETONS?.tabMeta || {};
  const out = {};
  for (const [tabName, meta] of Object.entries(src)) {
    out[tabName] = {
      present: Boolean(meta?.present),
      row_count: Number(meta?.row_count) || 0,
      col_count: Number(meta?.col_count) || 0,
      header_row: Array.isArray(meta?.header_row) ? [...meta.header_row] : [],
      notes_grid: {},
      updated_at: nowIso,
    };
  }
  return out;
}
