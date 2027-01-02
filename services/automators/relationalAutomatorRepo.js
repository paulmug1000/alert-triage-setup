/**
 * ============================================================================
 * PULSE PHASE 10 STAGE 3: PURE RELATIONAL AUTOMATOR REPOSITORY (UNIT OF WORK)
 * ============================================================================
 * In-memory Unit-of-Work & repository layer for Stage 3 Pure Relational
 * background automators (`3A` Outgoings, `3B` Invoices, `3C` Expenses, `3D` CRM).
 *
 * Architectural boundaries:
 *   - Strictly zero `NativeGridTab`, `relationalAutomatorCore`,
 *     `jobCalcsGridSynthesizer`, or `clientFormulaEngine` imports.
 *   - Loads ONLY normalized relational tables (`pulse_jobs`, `pulse_job_invoices`,
 *     `pulse_job_expenses`, `pulse_retainer_series`, `pulse_retainer_periods`,
 *     `pulse_outgoing_items`, `pulse_contractor_entries`, `pulse_nb_to_find`,
 *     `tenant_key_info`, and `pulse_master_*` via preloaded bundles).
 *   - Evaluates job-level `semantic_formulas`, `computeJobVectors`, Outgoings
 *     Row 111 (`Making up CoS`) + `a112` via `runPureRelationalCalculation`,
 *     and comparison domains (`InvComp`, `DirComp`, `CRMComp`) via live
 *     in-memory `entityInputs` without any DB round-trips or 2D grid synthesis.
 *   - Commits atomically in FK-safe order (`pulse_retainer_series` -> `pulse_jobs`
 *     -> `pulse_retainer_periods` -> `pulse_job_invoices`/`expenses` ->
 *     `pulse_outgoing_items` -> `pulse_contractor_entries` -> `pulse_nb_to_find`),
 *     resolves & validates live accounting FKs (`Cat24.6`), syncs the live
 *     Google Sheet Bridge ONLY when `sheetBridgeMode !== "off"` (`S3.1`), and
 *     triggers `recalculateClientPureRelational` + comparison persistence.
 * ============================================================================
 */

import crypto from "node:crypto";
import { getSupabaseAdmin, fetchAllPagedRows } from "../supabaseClient.js";
import {
  computeDualFyCalendars,
  computeFyCalendar,
  loadTenantKeyInfo,
} from "../tenantKeyInfoService.js";
import {
  preloadClientRelationalJobsBundle,
  syncPulseNotesJobIdsForClient_,
} from "../relationalJobsService.js";
import { preloadClientRelationalInputsBundle } from "../relationalInputsService.js";
import { isPlaceholderExpense, formatInvoiceRefForDisplay } from "../../utils/helpers.js";
import { createEmptyLearnedMatchingBundle, isSmartMatchingEnabled } from "../../utils/matchingLearningEngine.js";
import { preloadClientRelationalMasterBundle } from "../relationalMasterService.js";
import {
  buildJobInvoiceOriginalSendPatch,
  buildJobInvoiceTimingPatch,
  checkInvoiceTimingSchemaStatus,
  extractJobInvoiceOriginalSendDate,
  extractJobInvoiceTimingMeta,
} from "../invoiceTimingSchemaStatus.js";
import {
  buildJobInvoiceLineIdsDbPatch,
  checkInvoiceLineAllocationsSchemaStatus,
} from "../invoiceLineAllocationsSchemaStatus.js";
import {
  buildContractorEntryTimingPatch,
  buildJobExpenseOriginalReceivedPatch,
  buildJobExpenseTimingPatch,
  checkApPhase1SchemaStatus,
  extractContractorEntryTimingMeta,
  extractJobExpenseOriginalReceivedDate,
  extractJobExpenseTimingMeta,
} from "../apTimingAndAllocationsSchemaStatus.js";
import {
  checkPaymentTranchesSchemaStatus,
  isMissingPaymentTranchesSchemaError,
  loadClientPaymentTranchesBundle,
} from "../paymentTranchesSchemaStatus.js";
import {
  checkJobRecognitionSchedulesSchemaStatus,
  loadClientJobRecognitionSchedulesBundle,
} from "../jobRecognitionSchedulesSchemaStatus.js";
import { loadClientRetainerRateTiersBundle } from "../retainerLifecycleSchemaStatus.js";
import { checkDirectCostsV2SchemaStatus } from "../directCostsV2SchemaStatus.js";
import { handleAutomationClosedMonthDateMutation } from "../jobRecognitionScheduleService.js";
import { normalizePaymentTranches } from "../../utils/paymentTranchesEngine.js";
import {
  computeJobVectors,
  parseDateToExcelSerial,
} from "../calcEngine/jobVectors.js";
import { colIdxForMonth36 } from "../calcEngine/outgoingsCalc.js";
import {
  loadPureRelationalInputs,
  markClientRelationalInputsDirty,
  recalculateClientPureRelational,
  runPureRelationalCalculation,
} from "../calcEngine/pureRelationalCalcEngine.js";
import {
  buildJobSemanticPeerData,
  evaluateJobSemanticFormulasInMemory,
} from "../sheetBridge/sheetBridgeFormulaCompiler.js";
import {
  buildCompatRawCellsForExpense,
  buildCompatRawCellsForInvoice,
  isAutoExpensePlaceholderId,
  isAutoInvoicePlaceholderRef,
} from "../domain/jobItemsDomainService.js";
import { repackClientBridgeLayoutMap } from "../phase8BridgeLayoutService.js";
import {
  recordBridgeStructuralRequests,
  scheduleOutboundSheetBridgeSync,
} from "../clientSheetBridgeService.js";
import {
  computeAndPersistNativeMasterComparisons,
  invalidateClientNativeMasterCompCache,
  syncMasterContextGridsToConfig,
} from "../nativeMasterComparisonService.js";
import { insertAutomationLogEntries } from "../nativeSyncOrchestratorService.js";
import { invalidateMasterEngineCache } from "../masterEngineCore.js";
import { checkStage3SchemaStatus, serializeOutgoingPeriodTransactionsJson } from "../stage3SchemaStatus.js";

if (typeof window !== "undefined") {
  throw new Error("services/automators/relationalAutomatorRepo.js is server-only.");
}

const PROTOTYPE_KEYS = new Set(["__proto__", "constructor", "prototype"]);
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
const COMMIT_CHUNK_SIZE = 200;

function cloneObj_(v) {
  if (v === null || v === undefined) return v;
  return JSON.parse(JSON.stringify(v));
}

function isValidUuid_(v) {
  return typeof v === "string" && UUID_RE.test(v.trim());
}

function stableJson_(v) {
  if (v === null || v === undefined) return "null";
  if (typeof v !== "object") return JSON.stringify(v);
  if (Array.isArray(v)) return `[${v.map(stableJson_).join(",")}]`;
  const keys = Object.keys(v).sort();
  return `{${keys.map((k) => `${JSON.stringify(k)}:${stableJson_(v[k])}`).join(",")}}`;
}

function computeColToYmMap_(bridgeFyCalendar) {
  const colToYm = new Map();
  const ymToCol = new Map();
  const months = bridgeFyCalendar?.months || [];
  for (let m = 0; m < 36 && m < months.length; m++) {
    const colIdx = colIdxForMonth36(m);
    const ym = String(months[m]?.ym || "").trim();
    if (ym) {
      colToYm.set(colIdx, ym);
      ymToCol.set(ym, colIdx);
    }
  }
  return { colToYm, ymToCol };
}

function normalizeInvRefKey_(ref, invFormatRule = "") {
  const clean = String(ref ?? "").replace(/^'/, "").trim();
  if (!clean) return "";
  const lower = clean.toLowerCase();
  if (!invFormatRule || String(invFormatRule).trim().toLowerCase() === "full") return lower;
  return String(formatInvoiceRefForDisplay(clean, invFormatRule) || clean).trim().toLowerCase();
}

function parseMonthColFyInfo_(colIdx) {
  if (colIdx >= 6 && colIdx <= 17) return { fyIndex: 1, monthIndex: colIdx - 6 };
  if (colIdx >= 21 && colIdx <= 32) return { fyIndex: 2, monthIndex: colIdx - 21 };
  if (colIdx >= 36 && colIdx <= 47) return { fyIndex: 3, monthIndex: colIdx - 36 };
  return { fyIndex: 1, monthIndex: 0 };
}

function round2Repo_(n) {
  return Math.round((Number(n) || 0) * 100) / 100;
}

function extractAppTagRepo_(rawBlock, key) {
  const m = String(rawBlock || "").match(new RegExp(`\\{${key}:\\s*([^}]*)\\}`, "i"));
  return m ? m[1].trim() : "";
}

function parseOutgoingsNoteStrToChunks_(noteStr) {
  const str = String(noteStr || "");
  if (!str.trim()) return [];
  if (!str.includes("{App ID:")) {
    return [
      {
        entry_type: "note",
        block_order: 0,
        external_app_id: "",
        amount: 0,
        status: "",
        received_date: "",
        payment_date: "",
        description: str.trim(),
        is_placeholder: false,
        raw_block: str,
        custom_formula: "",
      },
    ];
  }

  const chunks = str.split(/(?=\{App ID:)/);
  const parsed = [];
  let blockOrder = 0;
  for (const chunk of chunks) {
    if (!chunk) continue;
    if (!chunk.startsWith("{App ID:")) {
      parsed.push({
        entry_type: "note",
        block_order: blockOrder,
        external_app_id: "",
        amount: 0,
        status: "",
        received_date: "",
        payment_date: "",
        description: chunk.trim(),
        is_placeholder: false,
        raw_block: chunk,
        custom_formula: "",
      });
      blockOrder++;
      continue;
    }

    const appId = extractAppTagRepo_(chunk, "App ID");
    const rawAmt = extractAppTagRepo_(chunk, "Amt");
    const parsedAmt = parseFloat(String(rawAmt).replace(/[£$€,\s]/g, ""));
    const amount = Number.isFinite(parsedAmt) ? parsedAmt : 0;
    const status = extractAppTagRepo_(chunk, "Status");
    const recDate = extractAppTagRepo_(chunk, "Rec date");
    const payDate = extractAppTagRepo_(chunk, "Pay date");
    const description = extractAppTagRepo_(chunk, "Description");
    const isPh = isPlaceholderExpense(appId, description, status) || isAutoExpensePlaceholderId(appId);

    parsed.push({
      entry_type: isPh ? "placeholder" : "bill",
      block_order: blockOrder,
      external_app_id: appId,
      amount,
      status,
      received_date: recDate,
      payment_date: payDate,
      description,
      is_placeholder: isPh,
      raw_block: chunk,
      custom_formula: "",
    });
    blockOrder++;
  }
  return parsed;
}

function cleanJobRowPayload_(j, clientId, clientName) {
  const out = {
    id: j.id,
    client_id: clientId,
    client_name: clientName,
    tab_type: j.tab_type === "pipeline" ? "pipeline" : "confirmed",
    retainer_series_id: j.retainer_series_id || j.series_id || null,
    retainer_period_ym: String(j.retainer_period_ym ?? ""),
    sort_order: Number.isFinite(Number(j.sort_order)) ? Number(j.sort_order) : 0,
    sheet_row_num: j.sheet_row_num != null ? Number(j.sheet_row_num) : null,
    sheet_child_row_count: Math.max(0, Number(j.sheet_child_row_count) || 0),
    customer_name: String(j.customer_name ?? ""),
    job_name: String(j.job_name ?? ""),
    project_code: String(j.project_code ?? ""),
    lead_owner: String(j.lead_owner ?? ""),
    date_confirmed: String(j.date_confirmed ?? ""),
    lead_source: String(j.lead_source ?? ""),
    job_type: String(j.job_type ?? "Project"),
    product_line: String(j.product_line ?? ""),
    vat_applicable: String(j.vat_applicable ?? "Yes"),
    revenue: Number(j.revenue) || 0,
    direct_costs: Number(j.direct_costs) || 0,
    recharged_expenses: Number(j.recharged_expenses) || 0,
    start_date: String(j.start_date ?? ""),
    end_date: String(j.end_date ?? ""),
    no_end_date: Boolean(j.no_end_date),
    likelihood_pct: j.likelihood_pct === "" || j.likelihood_pct == null ? null : Number(j.likelihood_pct),
    copied_to_confirmed: String(j.copied_to_confirmed ?? ""),
    is_job_costing: Boolean(j.is_job_costing),
    jc_start_date: String(j.jc_start_date ?? ""),
    jc_end_date: String(j.jc_end_date ?? ""),
    jc_fixed_variable: String(j.jc_fixed_variable ?? ""),
    jc_job_revenue: j.jc_job_revenue === "" || j.jc_job_revenue == null ? null : Number(j.jc_job_revenue),
    jc_likelihood_input: j.jc_likelihood_input === "" || j.jc_likelihood_input == null ? null : Number(j.jc_likelihood_input),
    jc_contractor_costs: j.jc_contractor_costs === "" || j.jc_contractor_costs == null ? null : Number(j.jc_contractor_costs),
    jc_external_costs: j.jc_external_costs === "" || j.jc_external_costs == null ? null : Number(j.jc_external_costs),
    jc_prop_succ_fee_pct: j.jc_prop_succ_fee_pct === "" || j.jc_prop_succ_fee_pct == null ? null : Number(j.jc_prop_succ_fee_pct),
    jc_prop_succ_fee_rec: String(j.jc_prop_succ_fee_rec ?? ""),
    jc_inv_no: String(j.jc_inv_no ?? ""),
    uneven_split: String(j.uneven_split ?? ""),
    raw_scalars: j.raw_scalars && typeof j.raw_scalars === "object" ? j.raw_scalars : {},
    extra_fields: j.extra_fields && typeof j.extra_fields === "object" ? j.extra_fields : {},
    custom_formulas: j.custom_formulas && typeof j.custom_formulas === "object" ? j.custom_formulas : {},
    cell_notes: j.cell_notes && typeof j.cell_notes === "object" ? j.cell_notes : {},
    field_formulas: j.field_formulas && typeof j.field_formulas === "object" ? j.field_formulas : {},
    field_notes: j.field_notes && typeof j.field_notes === "object" ? j.field_notes : {},
    semantic_formulas: j.semantic_formulas && typeof j.semantic_formulas === "object" ? j.semantic_formulas : {},
  };
  return out;
}

function cleanInvRowPayload_(inv, clientId, clientName, { timingReady = false, lineAllocationsReady = false, originalSendReady = false } = {}) {
  const base = {
    id: inv.id,
    client_id: clientId,
    client_name: clientName,
    job_id: inv.job_id,
    retainer_period_id: inv.retainer_period_id || null,
    accounting_invoice_id: inv.accounting_invoice_id || null,
    row_offset: Math.max(0, Number(inv.row_offset) || 0),
    slot_index: Math.max(0, Math.min(2, Number(inv.slot_index) || 0)),
    slot_order: Math.max(0, Number(inv.slot_order) || 0),
    amount: Number(inv.amount) || 0,
    invoice_ref: String(inv.invoice_ref ?? ""),
    send_date: String(inv.send_date ?? ""),
    days_to_pay: inv.days_to_pay === "" || inv.days_to_pay == null ? 0 : Number(inv.days_to_pay),
    status: String(inv.status ?? ""),
    of_which_recharged: Number(inv.of_which_recharged) || 0,
    cost_month: String(inv.cost_month ?? ""),
    description: String(inv.description ?? ""),
    is_placeholder: Boolean(inv.is_placeholder),
    raw_cells: Array.isArray(inv.raw_cells) ? inv.raw_cells : buildCompatRawCellsForInvoice(inv, true),
    custom_formulas: inv.custom_formulas && typeof inv.custom_formulas === "object" ? inv.custom_formulas : {},
    cell_notes: inv.cell_notes && typeof inv.cell_notes === "object" ? inv.cell_notes : {},
    field_formulas: inv.field_formulas && typeof inv.field_formulas === "object" ? inv.field_formulas : {},
    field_notes: inv.field_notes && typeof inv.field_notes === "object" ? inv.field_notes : {},
    semantic_formulas: inv.semantic_formulas && typeof inv.semantic_formulas === "object" ? inv.semantic_formulas : {},
  };
  const meta = extractJobInvoiceTimingMeta(inv);
  const hasAnyTiming =
    Boolean(meta.termsDueDate) ||
    meta.termsDaysToPay !== null ||
    Boolean(meta.predictedPaymentDate) ||
    meta.predictedDaysToPay !== null ||
    Boolean(meta.overridePaymentDate) ||
    Boolean(meta.paymentDateSource);
  if (timingReady) {
    Object.assign(base, buildJobInvoiceTimingPatch(meta, { typedReady: true }));
  } else if (hasAnyTiming) {
    const patch = buildJobInvoiceTimingPatch(meta, {
      typedReady: false,
      existingFieldNotes: base.field_notes,
    });
    base.field_notes = patch.field_notes;
  }
  const origSendDate = extractJobInvoiceOriginalSendDate(inv);
  if (originalSendReady) {
    Object.assign(base, buildJobInvoiceOriginalSendPatch(origSendDate, { typedReady: true, existingFieldNotes: base.field_notes }));
  } else if (origSendDate || (base.field_notes && base.field_notes._sendTiming !== undefined)) {
    Object.assign(base, buildJobInvoiceOriginalSendPatch(origSendDate, { typedReady: false, existingFieldNotes: base.field_notes }));
  }
  const linePatch = buildJobInvoiceLineIdsDbPatch(inv, {
    typedReady: lineAllocationsReady,
    existingFieldNotes: base.field_notes,
  });
  Object.assign(base, linePatch);
  return base;
}

function cleanExpRowPayload_(exp, clientId, clientName, { timingReady = false, lineAllocReady = false, originalRecReady = false, jobExpensesReady = false } = {}) {
  const base = {
    id: exp.id,
    client_id: clientId,
    client_name: clientName,
    job_id: exp.job_id,
    retainer_period_id: exp.retainer_period_id || null,
    accounting_direct_cost_id: exp.accounting_direct_cost_id || null,
    row_offset: Math.max(0, Number(exp.row_offset) || 0),
    slot_index: Math.max(0, Math.min(2, Number(exp.slot_index) || 0)),
    slot_order: Math.max(0, Number(exp.slot_order) || 0),
    description: String(exp.description ?? ""),
    amount: Number(exp.amount) || 0,
    vat_applicable: String(exp.vat_applicable ?? "Yes"),
    received_date: String(exp.received_date ?? ""),
    days_to_pay: exp.days_to_pay === "" || exp.days_to_pay == null ? 0 : Number(exp.days_to_pay),
    status: String(exp.status ?? ""),
    external_app_id: String(exp.external_app_id ?? ""),
    is_placeholder: Boolean(exp.is_placeholder),
    raw_cells: Array.isArray(exp.raw_cells) ? exp.raw_cells : buildCompatRawCellsForExpense(exp),
    custom_formulas: exp.custom_formulas && typeof exp.custom_formulas === "object" ? exp.custom_formulas : {},
    cell_notes: exp.cell_notes && typeof exp.cell_notes === "object" ? exp.cell_notes : {},
    field_formulas: exp.field_formulas && typeof exp.field_formulas === "object" ? exp.field_formulas : {},
    field_notes: exp.field_notes && typeof exp.field_notes === "object" ? exp.field_notes : {},
    semantic_formulas: exp.semantic_formulas && typeof exp.semantic_formulas === "object" ? exp.semantic_formulas : {},
  };
  if (timingReady) {
    Object.assign(base, buildJobExpenseTimingPatch(extractJobExpenseTimingMeta(exp), { typedReady: true }));
  }
  const origRecDate = extractJobExpenseOriginalReceivedDate(exp);
  if (originalRecReady) {
    Object.assign(base, buildJobExpenseOriginalReceivedPatch(origRecDate, { typedReady: true, existingFieldNotes: base.field_notes }));
  } else if (origRecDate || (base.field_notes && base.field_notes._receiveTiming !== undefined)) {
    Object.assign(base, buildJobExpenseOriginalReceivedPatch(origRecDate, { typedReady: false, existingFieldNotes: base.field_notes }));
  }
  if (lineAllocReady) {
    base.accounting_line_ids = Array.isArray(exp.accounting_line_ids) ? exp.accounting_line_ids : [];
  }
  if (jobExpensesReady) {
    const rawCat = String(exp.cost_category ?? "").trim().toLowerCase();
    base.cost_category = rawCat === "passthrough" ? "passthrough" : "contractor";
  }
  return base;
}

function cleanSeriesRowPayload_(s, clientId, clientName) {
  const sType = String(s.series_type === "fixed_schedule" ? "fixed" : (s.series_type || "fixed"));
  const sName = String(s.series_name ?? s.job_name ?? "");
  return {
    id: s.id,
    client_id: clientId,
    client_name: clientName,
    tab_type: s.tab_type === "pipeline" ? "pipeline" : "confirmed",
    series_type: sType,
    series_key: String(
      s.series_key ||
      `${sType === "variable" ? "vr" : "fr"}::${String(s.customer_name || "").toLowerCase()}::${sName.toLowerCase()}`
    ),
    customer_name: String(s.customer_name ?? ""),
    series_name: sName,
    project_code: String(s.project_code ?? ""),
    product_line: String(s.product_line ?? ""),
    lead_source: String(s.lead_source ?? ""),
    vat_applicable: String(s.vat_applicable ?? "Yes"),
    start_date: String(s.start_date ?? ""),
    end_date: String(s.end_date ?? ""),
    no_end_date: Boolean(s.no_end_date),
    base_revenue: Number(s.base_revenue) || 0,
    base_direct_costs: Number(s.base_direct_costs) || 0,
    billing_interval_months: Number(s.billing_interval_months) || 1,
    invoice_send_day: Number(s.invoice_send_day) || 1,
    metadata: s.metadata && typeof s.metadata === "object" ? s.metadata : {},
  };
}

function cleanPeriodRowPayload_(p, clientId, clientName, { periodColsReady = false } = {}) {
  return {
    id: p.id,
    client_id: clientId,
    client_name: clientName,
    job_id: p.job_id,
    retainer_series_id: p.retainer_series_id || p.series_id || null,
    tab_type: p.tab_type === "pipeline" ? "pipeline" : "confirmed",
    period_index: Number(p.period_index) || 0,
    period_ym: String(p.period_ym ?? (p.period_month ? String(p.period_month).slice(0, 7) : "")),
    customer_name: String(p.customer_name ?? ""),
    job_name: String(p.job_name ?? ""),
    project_code: String(p.project_code ?? ""),
    start_date: String(p.start_date ?? p.period_start_date ?? ""),
    end_date: String(p.end_date ?? p.period_end_date ?? ""),
    revenue: Number(p.revenue ?? p.amount ?? p.expected_amount) || 0,
    direct_costs: Number(p.direct_costs) || 0,
    vat_applicable: String(p.vat_applicable ?? "Yes"),
    job_type: String(p.job_type ?? ""),
    product_line: String(p.product_line ?? ""),
    likelihood_pct: p.likelihood_pct === "" || p.likelihood_pct == null ? null : Number(p.likelihood_pct),
    field_formulas: p.field_formulas && typeof p.field_formulas === "object" ? p.field_formulas : {},
    field_notes: p.field_notes && typeof p.field_notes === "object" ? p.field_notes : {},
    semantic_formulas: p.semantic_formulas && typeof p.semantic_formulas === "object" ? p.semantic_formulas : {},
    metadata: p.metadata && typeof p.metadata === "object" ? p.metadata : {},
    ...(periodColsReady
      ? {
          rate_tier_id: p.rate_tier_id || null,
          period_status: String(p.period_status || "active"),
          is_manual_override: Boolean(p.is_manual_override),
          billing_group_key: String(p.billing_group_key || ""),
        }
      : {}),
  };
}

function cleanOutgoingItemPayload_(it, clientId, clientName) {
  return {
    id: it.id,
    client_id: clientId,
    client_name: clientName,
    section: String(it.section || "expense"),
    sort_order: Number(it.sort_order) || 0,
    sheet_row_num: it.sheet_row_num != null ? Number(it.sheet_row_num) : null,
    name: String(it.name ?? ""),
    vat_applicable: String(it.vat_applicable ?? "No"),
    invoice_timing: String(it.invoice_timing ?? "Curr"),
    payment_timing: String(it.payment_timing ?? "Curr"),
    delivery_pct: Number(it.delivery_pct) || 0,
    is_hidden: Boolean(it.is_hidden),
    is_system_row: Boolean(it.is_system_row),
    monthly_amounts: it.monthly_amounts && typeof it.monthly_amounts === "object" ? it.monthly_amounts : {},
    monthly_ym_amounts: it.monthly_ym_amounts && typeof it.monthly_ym_amounts === "object" ? it.monthly_ym_amounts : {},
    fy_totals: it.fy_totals && typeof it.fy_totals === "object" ? it.fy_totals : {},
    raw_scalars: it.raw_scalars && typeof it.raw_scalars === "object" ? it.raw_scalars : {},
    custom_formulas: it.custom_formulas && typeof it.custom_formulas === "object" ? it.custom_formulas : {},
    cell_notes: it.cell_notes && typeof it.cell_notes === "object" ? it.cell_notes : {},
    field_formulas: it.field_formulas && typeof it.field_formulas === "object" ? it.field_formulas : {},
    field_notes: it.field_notes && typeof it.field_notes === "object" ? it.field_notes : {},
  };
}

function cleanContractorEntryPayload_(e, clientId, clientName, { timingReady = false, lineAllocReady = false, commitmentReady = false } = {}) {
  const base = {
    id: e.id,
    client_id: clientId,
    client_name: clientName,
    outgoing_item_id: e.outgoing_item_id || null,
    accounting_direct_cost_id: e.accounting_direct_cost_id || null,
    entry_type: ["bill", "placeholder", "note"].includes(String(e.entry_type)) ? String(e.entry_type) : "bill",
    sheet_row_num:
      e.sheet_row_num != null && Number(e.sheet_row_num) > 0 ? Number(e.sheet_row_num) : null,
    sheet_col_idx:
      e.sheet_col_idx != null && Number(e.sheet_col_idx) >= 0 ? Number(e.sheet_col_idx) : null,
    fy_index: Number(e.fy_index) || 1,
    month_index: Number(e.month_index) || 0,
    period_ym: String(e.period_ym ?? ""),
    block_order: Number(e.block_order) || 0,
    external_app_id: String(e.external_app_id ?? ""),
    amount: Number(e.amount) || 0,
    status: String(e.status ?? ""),
    received_date: String(e.received_date ?? ""),
    payment_date: String(e.payment_date ?? ""),
    description: String(e.description ?? ""),
    is_placeholder: Boolean(e.is_placeholder),
    raw_block: String(e.raw_block ?? ""),
    custom_formula: String(e.custom_formula ?? ""),
  };
  if (timingReady) {
    Object.assign(base, buildContractorEntryTimingPatch(extractContractorEntryTimingMeta(e), { typedReady: true }));
  }
  if (commitmentReady) {
    base.commitment_id = e.commitment_id || null;
  }
  if (lineAllocReady) {
    base.accounting_line_ids = Array.isArray(e.accounting_line_ids) ? e.accounting_line_ids : [];
  }
  return base;
}

async function resolveAndValidateAccountingFks_(
  supabase,
  clientId,
  invoicesToSave = [],
  expensesToSave = [],
  contractorEntriesToSave = [],
  invFormatRule = ""
) {
  const needInvLookup = invoicesToSave.some((inv) => {
    const ref = String(inv?.invoice_ref ?? "").trim();
    return Boolean((ref && !isAutoInvoicePlaceholderRef(ref)) || inv?.accounting_invoice_id);
  });
  const needExpLookup =
    expensesToSave.some((exp) => {
      const appId = String(exp?.external_app_id ?? "").trim();
      return Boolean((appId && !isAutoExpensePlaceholderId(appId)) || exp?.accounting_direct_cost_id);
    }) ||
    contractorEntriesToSave.some((ce) => {
      const appId = String(ce?.external_app_id ?? "").trim();
      return Boolean((appId && !isAutoExpensePlaceholderId(appId)) || ce?.accounting_direct_cost_id);
    });

  const liveInvIds = new Set();
  const invIdByRef = new Map();
  const liveCostIds = new Set();
  const costIdByExt = new Map();
  let invLookupOk = needInvLookup;
  let expLookupOk = needExpLookup;

  await Promise.all([
    needInvLookup
      ? (async () => {
          for (let from = 0; ; from += 1000) {
            const { data, error } = await supabase
              .from("accounting_invoices")
              .select("id, invoice_number")
              .eq("client_id", clientId)
              .eq("record_kind", "invoice")
              .order("id", { ascending: true })
              .range(from, from + 999);
            if (error) {
              invLookupOk = false;
              break;
            }
            if (!Array.isArray(data) || data.length === 0) break;
            for (const r of data) {
              if (!r?.id) continue;
              liveInvIds.add(r.id);
              const rawKey = String(r.invoice_number || "").replace(/^'/, "").trim().toLowerCase();
              if (rawKey && !invIdByRef.has(rawKey)) invIdByRef.set(rawKey, r.id);
              const rawNoZero = rawKey.replace(/^0+(?=\d)/, "");
              if (rawNoZero && !invIdByRef.has(rawNoZero)) invIdByRef.set(rawNoZero, r.id);
              const fmtKey = normalizeInvRefKey_(r.invoice_number, invFormatRule);
              if (fmtKey && !invIdByRef.has(fmtKey)) invIdByRef.set(fmtKey, r.id);
              const fmtNoZero = fmtKey.replace(/^0+(?=\d)/, "");
              if (fmtNoZero && !invIdByRef.has(fmtNoZero)) invIdByRef.set(fmtNoZero, r.id);
            }
            if (data.length < 1000) break;
          }
        })().catch(() => { invLookupOk = false; })
      : Promise.resolve(),
    needExpLookup
      ? (async () => {
          for (let from = 0; ; from += 1000) {
            const { data, error } = await supabase
              .from("accounting_direct_costs")
              .select("id, external_id")
              .eq("client_id", clientId)
              .order("id", { ascending: true })
              .range(from, from + 999);
            if (error) {
              expLookupOk = false;
              break;
            }
            if (!Array.isArray(data) || data.length === 0) break;
            for (const r of data) {
              if (!r?.id) continue;
              liveCostIds.add(r.id);
              const ext = String(r.external_id || "").trim().toLowerCase();
              if (ext && !costIdByExt.has(ext)) costIdByExt.set(ext, r.id);
            }
            if (data.length < 1000) break;
          }
        })().catch(() => { expLookupOk = false; })
      : Promise.resolve(),
  ]);

  if (invLookupOk) {
    for (const inv of invoicesToSave) {
      const ref = String(inv?.invoice_ref ?? "").trim();
      if (!ref || isAutoInvoicePlaceholderRef(ref)) {
        inv.accounting_invoice_id = null;
        continue;
      }
      const existingValid = inv.accounting_invoice_id && liveInvIds.has(inv.accounting_invoice_id);
      if (!existingValid) {
        const key = normalizeInvRefKey_(ref, invFormatRule);
        const rawLower = ref.toLowerCase();
        const rawNoZero = rawLower.replace(/^0+(?=\d)/, "");
        inv.accounting_invoice_id =
          invIdByRef.get(rawLower) ||
          invIdByRef.get(rawNoZero) ||
          invIdByRef.get(key) ||
          invIdByRef.get(key.replace(/^0+(?=\d)/, "")) ||
          null;
      }
    }
  }

  if (expLookupOk) {
    for (const exp of expensesToSave) {
      const appId = String(exp?.external_app_id ?? "").trim();
      if (!appId || isAutoExpensePlaceholderId(appId)) {
        exp.accounting_direct_cost_id = null;
        continue;
      }
      const existingValid = exp.accounting_direct_cost_id && liveCostIds.has(exp.accounting_direct_cost_id);
      if (!existingValid) {
        exp.accounting_direct_cost_id = costIdByExt.get(appId.toLowerCase()) || null;
      }
    }

    for (const ce of contractorEntriesToSave) {
      const appId = String(ce?.external_app_id ?? "").trim();
      if (!appId || isAutoExpensePlaceholderId(appId)) {
        ce.accounting_direct_cost_id = null;
        continue;
      }
      const existingValid = ce.accounting_direct_cost_id && liveCostIds.has(ce.accounting_direct_cost_id);
      if (!existingValid) {
        ce.accounting_direct_cost_id = costIdByExt.get(appId.toLowerCase()) || null;
      }
    }
  }
}

/**
 * Loads a pure relational Unit-of-Work repository for a single client.
 */
export async function loadPureAutomatorRepo(
  ctx,
  {
    includeConfirmed = true,
    includePipeline = false,
    includeOutgoings = false,
    includeMasterTables = [],
    source = "db",
    supabaseOverride = null,
    jobsBundleOverride = null,
    inputsBundleOverride = null,
    masterBundleOverride = null,
    tenantKeyInfoOverride = null,
    pureCalcInputsOverride = null,
    skipBridgeInboundCheck = false,
    forceBridgeInbound = false,
  } = {}
) {
  const supabase = supabaseOverride || getSupabaseAdmin();
  if (!supabase && !jobsBundleOverride && !inputsBundleOverride) {
    throw new Error("Supabase admin client unavailable in relationalAutomatorRepo.");
  }
  const clientId = ctx?.clientId;
  const clientName = String(ctx?.clientName || "").trim();
  if (!clientId) throw new Error(`Missing clientId for automator repo ("${clientName}").`);

  if (
    source === "db" &&
    !skipBridgeInboundCheck &&
    !jobsBundleOverride &&
    !inputsBundleOverride &&
    String(ctx?.sheetBridgeMode || "").toLowerCase() === "live" &&
    ctx?.clientSheetId &&
    !String(ctx.clientSheetId).startsWith("sb-")
  ) {
    const { checkAndSyncClientSheetBridge } = await import("../clientSheetBridgeService.js");
    await checkAndSyncClientSheetBridge(clientName, {
      direction: forceBridgeInbound ? "inbound" : "inbound_check",
    }).catch((err) => {
      console.warn(`[loadPureAutomatorRepo] Bridge inbound sync check warning (${clientName}):`, err?.message);
    });
  }

  const normalizedMasterTables = Array.isArray(includeMasterTables)
    ? [...new Set(
        includeMasterTables
          .map((t) => {
            if (t === "accountingInvoices") return "invoices";
            if (t === "accountingDirectCosts") return "directCosts";
            if (t === "accountingPlLines") return "plLines";
            if (t === "crmDealsRaw") return "crmDeals";
            if (t === "config") return null;
            return t;
          })
          .filter(Boolean)
      )]
    : [];

  const needJobs = Boolean(includeConfirmed || includePipeline);
  const [tenantKeyInfoRes, jobsBundle, inputsBundle, masterBundle, initialCalcInputs, scheduleFlags, ohAllocsRes, matchingLearningBundleRes] = await Promise.all([
    tenantKeyInfoOverride
      ? Promise.resolve(tenantKeyInfoOverride)
      : loadTenantKeyInfo(clientId, { supabase }).catch(() => null),
    jobsBundleOverride
      ? Promise.resolve(jobsBundleOverride)
      : needJobs
        ? preloadClientRelationalJobsBundle(ctx, { includeConfirmed, includePipeline, source })
        : Promise.resolve(null),
    inputsBundleOverride
      ? Promise.resolve(inputsBundleOverride)
      : includeOutgoings
        ? preloadClientRelationalInputsBundle(ctx, {
            source,
            includeSalaries: false,
            includeOutgoings: true,
            includeOutgNotes: true,
            includeNbToFind: true,
            includeBudget: false,
            includeCash: false,
          })
        : Promise.resolve(null),
    masterBundleOverride
      ? Promise.resolve(masterBundleOverride)
      : Array.isArray(includeMasterTables) && includeMasterTables.length > 0
        ? preloadClientRelationalMasterBundle(ctx, { source, tables: normalizedMasterTables })
        : Promise.resolve(null),
    pureCalcInputsOverride
      ? Promise.resolve(pureCalcInputsOverride)
      : includeOutgoings
        ? loadPureRelationalInputs(supabase, clientId).catch(() => null)
        : Promise.resolve(null),
    (async () => {
      if (!supabase || !clientId) return {};
      try {
        const { data } = await supabase
          .from("sync_schedules")
          .select("flags")
          .eq("client_id", clientId)
          .maybeSingle();
        return data?.flags && typeof data.flags === "object" ? data.flags : {};
      } catch {
        return {};
      }
    })(),
    (async () => {
      if (!supabase || !clientId) return [];
      try {
        const { data, error } = await fetchAllPagedRows((from, to) =>
          supabase
            .from("pulse_direct_cost_allocations")
            .select("id, external_app_id, target_domain, outgoing_item_id, period_ym, net_amount, vat_amount, gross_amount, description, accounting_line_ids")
            .eq("client_id", clientId)
            .eq("target_domain", "outgoing_overhead")
            .order("id", { ascending: true })
            .range(from, to)
        );
        if (error) return [];
        return Array.isArray(data) ? data : [];
      } catch {
        return [];
      }
    })(),
    import("../matchingLearningService.js")
      .then(({ loadClientMatchingLearningBundle }) =>
        loadClientMatchingLearningBundle(supabase, {
          clientId,
          tenantKeyInfo: tenantKeyInfoOverride || null,
        })
      )
      .catch(() => null),
  ]);

  const tenantKeyInfo = tenantKeyInfoRes || {};
  const matchingLearningBundle = isSmartMatchingEnabled(tenantKeyInfo)
    ? (matchingLearningBundleRes || null)
    : createEmptyLearnedMatchingBundle(false);
  const dualCal = tenantKeyInfo?.fy_start_date
    ? computeDualFyCalendars(tenantKeyInfo)
    : null;
  const fyCalendar =
    dualCal?.pulseFyCalendar ||
    (tenantKeyInfo?.fy_start_date ? computeFyCalendar(tenantKeyInfo.fy_start_date) : null);
  const bridgeFyCalendar =
    dualCal?.bridgeFyCalendar ||
    (tenantKeyInfo?.fy_start_date ? computeFyCalendar(tenantKeyInfo.fy_start_date, { fyCount: 3 }) : null);
  const bridgeOffsetYears = Math.max(0, Number(dualCal?.bridgeOffsetYears) || 0);
  const { colToYm, ymToCol } = computeColToYmMap_(bridgeFyCalendar);

  const rawConfirmedJobs = cloneObj_(jobsBundle?.jobsByTab?.Confirmed || []);
  const rawPipelineJobs = cloneObj_(jobsBundle?.jobsByTab?.Pipeline || []);
  const seriesById = new Map();
  for (const [id, s] of jobsBundle?.relLookup?.seriesById || []) {
    seriesById.set(id, cloneObj_(s));
  }
  const retainerPeriodsByJobId = new Map();
  for (const [jid, list] of jobsBundle?.retainerPeriodsByJobId || []) {
    retainerPeriodsByJobId.set(jid, cloneObj_(list));
  }
  const invoicesByJobId = new Map();
  for (const [jid, list] of jobsBundle?.invoicesByJobId || []) {
    invoicesByJobId.set(jid, cloneObj_(list));
  }
  const expensesByJobId = new Map();
  for (const [jid, list] of jobsBundle?.expensesByJobId || []) {
    expensesByJobId.set(jid, cloneObj_(list));
  }

  // Evaluate job semantic formulas in memory if present
  const evalJobList = [...rawConfirmedJobs, ...rawPipelineJobs];
  const semanticPeerData = buildJobSemanticPeerData({
    jobs: evalJobList,
    invoicesByJobId,
    expensesByJobId,
    retainerPeriodsByJobId,
  });
  for (const j of evalJobList) {
    if (j?.semantic_formulas && Object.keys(j.semantic_formulas).length > 0) {
      const evalRes = evaluateJobSemanticFormulasInMemory({
        job: j,
        invoices: invoicesByJobId.get(j.id) || [],
        expenses: expensesByJobId.get(j.id) || [],
        retainerPeriods: retainerPeriodsByJobId.get(j.id) || [],
        tenantKeyInfo,
        peerData: semanticPeerData,
      });
      if (evalRes?.job) {
        Object.assign(j, evalRes.job);
        if (j.id) semanticPeerData.jobsById.set(j.id, j);
      }
    }
  }

  const confirmedJobs = rawConfirmedJobs;
  const pipelineJobs = rawPipelineJobs;
  const jobsById = new Map();
  for (const j of confirmedJobs) jobsById.set(j.id, j);
  for (const j of pipelineJobs) jobsById.set(j.id, j);

  const outgoingItems = cloneObj_(inputsBundle?.outgoingItems || []);
  const contractorEntries = cloneObj_(inputsBundle?.contractorEntries || []);
  const vatPeriodActuals = cloneObj_(initialCalcInputs?.vatPeriodActuals || inputsBundle?.vatPeriodActuals || []);
  const outgoingPeriodTransactions = cloneObj_(
    initialCalcInputs?.outgoingPeriodTransactions || inputsBundle?.outgoingPeriodTransactions || []
  );
  const stage3SchemaStatus =
    initialCalcInputs?.stage3SchemaStatus ||
    inputsBundle?.stage3SchemaStatus ||
    (await checkStage3SchemaStatus({ supabase }).catch(() => ({
      periodActualsReady: false,
      cashflowHorizonReady: false,
      nonOpSectionsReady: false,
    })));
  const [invoiceTimingSchemaStatus, lineAllocSchemaStatus, apPhase1SchemaStatus, paymentTranchesSchemaStatus, jobRecSchedSchemaStatus, directCostsV2Status] = await Promise.all([
    checkInvoiceTimingSchemaStatus({ supabase }).catch(() => ({
      jobInvoicesTimingReady: false,
      accountingInvoicesTimingReady: false,
      tenantKeyInfoModeReady: false,
    })),
    checkInvoiceLineAllocationsSchemaStatus({ supabase }).catch(() => ({
      lineAllocationsReady: false,
    })),
    checkApPhase1SchemaStatus({ supabase }).catch(() => ({
      jobExpensesTimingReady: false,
      jobExpensesLineAllocReady: false,
      contractorEntriesTimingReady: false,
      contractorEntriesLineAllocReady: false,
      contractorEntriesCommitmentReady: false,
    })),
    checkPaymentTranchesSchemaStatus({ supabase }).catch(() => ({
      tranchesTableReady: false,
      acctInvoicesPaymentsReady: false,
      acctDirectCostsPaymentsReady: false,
    })),
    checkJobRecognitionSchedulesSchemaStatus({ supabase }).catch(() => ({
      schemaReady: false,
      schedulesTableReady: false,
      jobsModeColsReady: false,
    })),
    checkDirectCostsV2SchemaStatus({ supabase }).catch(() => ({
      schemaReady: false,
      jobsReady: false,
      jobExpensesReady: false,
    })),
  ]);
  const jobRecSchedulesBundle = jobRecSchedSchemaStatus?.schedulesTableReady
    ? await loadClientJobRecognitionSchedulesBundle(supabase, clientId, {
        schemaStatus: jobRecSchedSchemaStatus,
        jobs: [...confirmedJobs, ...pipelineJobs],
      }).catch(() => ({ schedules: [], byJobId: new Map() }))
    : { schedules: [], byJobId: new Map() };
  const retainerRateTiersBundle = await loadClientRetainerRateTiersBundle(supabase, clientId, {
    retainerSeries: [...seriesById.values()],
  }).catch(() => ({
    schemaReady: false,
    rateTiersTableReady: false,
    periodColsReady: false,
    tiers: [],
    tiersBySeriesId: new Map(),
  }));
  const baselineJobRawById = new Map();
  for (const [id, j] of jobsById) baselineJobRawById.set(id, cloneObj_(j));
  const paymentTranchesReady = Boolean(paymentTranchesSchemaStatus?.tranchesTableReady);
  const paymentTranchesBundle = paymentTranchesReady
    ? await loadClientPaymentTranchesBundle(supabase, clientId, {
        schemaStatus: paymentTranchesSchemaStatus,
        tki: tenantKeyInfo,
      }).catch(() => ({ tranches: [], byInvoiceId: new Map(), byJobExpenseId: new Map(), byContractorEntryId: new Map() }))
    : { tranches: [], byInvoiceId: new Map(), byJobExpenseId: new Map(), byContractorEntryId: new Map() };
  const paymentTranchesByKey = new Map();
  const dirtyTrancheParents = new Map();
  const trancheFkCol_ = (dom) =>
    dom === "ar_invoice" ? "job_invoice_id" : dom === "ap_job_expense" ? "job_expense_id" : "contractor_entry_id";
  for (const t of paymentTranchesBundle?.tranches || []) {
    if (!t || !t.domain) continue;
    const fk = trancheFkCol_(t.domain);
    const pId = t[fk];
    if (!pId) continue;
    const k = `${t.domain}:${pId}`;
    if (!paymentTranchesByKey.has(k)) paymentTranchesByKey.set(k, []);
    paymentTranchesByKey.get(k).push(cloneObj_(t));
  }
  const invTimingOpts = {
    timingReady: Boolean(invoiceTimingSchemaStatus?.jobInvoicesTimingReady),
    lineAllocationsReady: Boolean(lineAllocSchemaStatus?.lineAllocationsReady),
    originalSendReady: Boolean(invoiceTimingSchemaStatus?.jobInvoicesOriginalSendReady),
  };
  const expApOpts = {
    timingReady: Boolean(apPhase1SchemaStatus?.jobExpensesTimingReady),
    lineAllocReady: Boolean(apPhase1SchemaStatus?.jobExpensesLineAllocReady),
    originalRecReady: Boolean(apPhase1SchemaStatus?.jobExpensesOriginalRecReady),
    jobExpensesReady: Boolean(directCostsV2Status?.jobExpensesReady),
  };
  const ceApOpts = {
    timingReady: Boolean(apPhase1SchemaStatus?.contractorEntriesTimingReady),
    lineAllocReady: Boolean(apPhase1SchemaStatus?.contractorEntriesLineAllocReady),
    commitmentReady: Boolean(apPhase1SchemaStatus?.contractorEntriesCommitmentReady),
  };
  const periodLifecycleOpts = {
    periodColsReady: Boolean(retainerRateTiersBundle?.periodColsReady),
  };
  const pendingVatActualsByYm = new Map();
  const pendingTxnsByYm = new Map();
  const deletedJobSeriesIds = new Set();
  let nbToFindRow = inputsBundle?.nbRecord
    ? cloneObj_(inputsBundle.nbRecord)
    : initialCalcInputs?.nbToFindRow
      ? cloneObj_(initialCalcInputs.nbToFindRow)
      : null;
  let nbToFindRowIsNew = false;

  // Baseline snapshots for minimal UUID-preserving diff commits
  const baselineSeries = new Map();
  for (const [id, s] of seriesById) baselineSeries.set(id, stableJson_(cleanSeriesRowPayload_(s, clientId, clientName)));
  const baselineJobs = new Map();
  for (const [id, j] of jobsById) baselineJobs.set(id, stableJson_(cleanJobRowPayload_(j, clientId, clientName)));
  const baselinePeriods = new Map();
  for (const list of retainerPeriodsByJobId.values()) {
    for (const p of list) baselinePeriods.set(p.id, stableJson_(cleanPeriodRowPayload_(p, clientId, clientName, periodLifecycleOpts)));
  }
  const baselineInvoices = new Map();
  for (const list of invoicesByJobId.values()) {
    for (const inv of list) baselineInvoices.set(inv.id, stableJson_(cleanInvRowPayload_(inv, clientId, clientName, invTimingOpts)));
  }
  const baselineExpenses = new Map();
  for (const list of expensesByJobId.values()) {
    for (const exp of list) baselineExpenses.set(exp.id, stableJson_(cleanExpRowPayload_(exp, clientId, clientName, expApOpts)));
  }
  const baselineOutgoingItems = new Map();
  for (const it of outgoingItems) {
    baselineOutgoingItems.set(it.id, stableJson_(cleanOutgoingItemPayload_(it, clientId, clientName)));
  }
  const baselineContractorEntries = new Map();
  for (const ce of contractorEntries) {
    baselineContractorEntries.set(ce.id, stableJson_(cleanContractorEntryPayload_(ce, clientId, clientName, ceApOpts)));
  }

  let cachedCalcInputs = initialCalcInputs;
  let lastA112Value = Number(nbToFindRow?.outgoings_rollups?.a112 ?? nbToFindRow?.reconciled_rollups?._outgoingsRollups?.a112) || 0;
  let nbOutgoingsRollupsDirty = false;
  const dirtyJobTabs = new Set();
  let outgoingItemsDirty = false;
  const stagedStructuralRequests = [];

  const ensureCalcInputs_ = async () => {
    if (cachedCalcInputs) return cachedCalcInputs;
    cachedCalcInputs = await loadPureRelationalInputs(supabase, clientId);
    return cachedCalcInputs;
  };

  const repo = {
    ctx,
    supabase,
    clientId,
    clientName,
    tenantKeyInfo,
    matchingLearningBundle,
    fyCalendar,
    bridgeFyCalendar,
    bridgeOffsetYears,
    sheetBridgeMode: String(ctx?.sheetBridgeMode || "off").trim().toLowerCase(),
    colToYm,
    ymToCol,
    confirmedJobs,
    pipelineJobs,
    jobsById,
    seriesById,
    retainerPeriodsByJobId,
    invoicesByJobId,
    expensesByJobId,
    bridgeLayoutByTab: jobsBundle?.bridgeLayoutByTab || { Confirmed: new Map(), Pipeline: new Map() },
    outgoingItems,
    contractorEntries,
    nbToFindRow,
    vatPeriodActuals,
    outgoingPeriodTransactions,
    stage3SchemaStatus,
    directCostsV2Status,
    masterBundle,
    inputsBundle,
    scheduleFlags,

    stagePeriodActualRowFromMatrix(r0, rowMap = {}, { parseOutgoingPeriodTransactionsJson = undefined } = {}) {
      if (!stage3SchemaStatus.periodActualsReady) return;
      if (r0 !== 299 && r0 !== 303 && r0 !== 304) return;
      const parseVatNum = (raw) => {
        if (raw === "" || raw === null || raw === undefined) return null;
        if (typeof raw === "number") return Number.isFinite(raw) ? Math.round(raw * 100) / 100 : null;
        const cleaned = String(raw).replace(/[£$€,\s]/g, "").trim();
        if (!cleaned) return null;
        const n = Number(cleaned);
        return Number.isFinite(n) ? Math.round(n * 100) / 100 : null;
      };
      for (const [colIdx, ym] of colToYm.entries()) {
        if (!/^\d{4}-\d{2}$/.test(String(ym || ""))) continue;
        const rawVal = rowMap[String(colIdx)];
        const existingVat =
          pendingVatActualsByYm.get(ym) ||
          vatPeriodActuals.find((v) => v?.period_ym === ym) || {
            client_id: clientId,
            client_name: clientName,
            period_ym: ym,
            cash_vat_actual: null,
            accrual_vat_actual: null,
            is_reconciled: false,
            _deleted: false,
          };
        const nextVat = { ...existingVat };
        if (r0 === 299) {
          const parsedTxns =
            typeof parseOutgoingPeriodTransactionsJson === "function"
              ? parseOutgoingPeriodTransactionsJson(rawVal)
              : Array.isArray(rawVal)
                ? rawVal
                : null;
          pendingTxnsByYm.set(ym, Array.isArray(parsedTxns) ? parsedTxns : []);
          nextVat._hasR300 = parsedTxns !== null;
        } else if (r0 === 303) {
          nextVat.cash_vat_actual = parseVatNum(rawVal);
        } else if (r0 === 304) {
          nextVat.accrual_vat_actual = parseVatNum(rawVal);
        }
        const hasTxns = pendingTxnsByYm.has(ym)
          ? nextVat._hasR300 || (pendingTxnsByYm.get(ym)?.length || 0) > 0
          : Boolean(nextVat._hasR300) || outgoingPeriodTransactions.some((t) => t?.period_ym === ym);
        nextVat.is_reconciled = Boolean(hasTxns || nextVat.cash_vat_actual !== null || nextVat.accrual_vat_actual !== null);
        nextVat._deleted = !nextVat.is_reconciled;
        pendingVatActualsByYm.set(ym, nextVat);
      }
    },

    newUuid() {
      return crypto.randomUUID();
    },

    markJobTabDirty(tabName) {
      dirtyJobTabs.add(tabName === "Pipeline" ? "Pipeline" : "Confirmed");
    },

    markOutgoingItemsDirty() {
      outgoingItemsDirty = true;
    },

    markNbOutgoingsRollupsDirty() {
      nbOutgoingsRollupsDirty = true;
    },

    getColIdxForYm(ym) {
      const k = String(ym || "").trim();
      return ymToCol.has(k) ? ymToCol.get(k) : null;
    },

    getYmForColIdx(colIdx) {
      const c = Number(colIdx);
      return colToYm.has(c) ? colToYm.get(c) : null;
    },

    getJobs(tabName) {
      return String(tabName || "").toLowerCase() === "pipeline" ? pipelineJobs : confirmedJobs;
    },

    getJobById(id) {
      return jobsById.get(id) || null;
    },

    getInvoicesForJob(jobId) {
      return invoicesByJobId.get(jobId) || [];
    },

    getExpensesForJob(jobId) {
      return expensesByJobId.get(jobId) || [];
    },

    getPeriodsForJob(jobId) {
      return retainerPeriodsByJobId.get(jobId) || [];
    },

    paymentTranchesReady,

    getAllPaymentTranches() {
      const out = [];
      for (const list of paymentTranchesByKey.values()) {
        if (Array.isArray(list) && list.length > 0) out.push(...list);
      }
      return out;
    },

    getTranchesForParent(domain, parentId) {
      if (!domain || !parentId) return [];
      const k = `${domain}:${parentId}`;
      return paymentTranchesByKey.get(k) || [];
    },

    setTranchesForParent(domain, parentId, tranches, meta = {}) {
      if (!domain || !parentId) return;
      const k = `${domain}:${parentId}`;
      const list = Array.isArray(tranches) ? tranches : [];
      const fk = trancheFkCol_(domain);
      const nextRows = list.map((t, idx) => ({
        ...t,
        client_id: clientId,
        domain,
        job_invoice_id: domain === "ar_invoice" ? parentId : null,
        job_expense_id: domain === "ap_job_expense" ? parentId : null,
        contractor_entry_id: domain === "ap_contractor_entry" ? parentId : null,
        accounting_invoice_id: domain === "ar_invoice" ? (t.accounting_invoice_id ?? meta.accountingInvoiceId ?? null) : null,
        accounting_direct_cost_id: domain !== "ar_invoice" ? (t.accounting_direct_cost_id ?? meta.accountingDirectCostId ?? null) : null,
        tranche_index: Number.isInteger(Number(t.tranche_index)) ? Number(t.tranche_index) : idx,
      }));
      const prevRows = paymentTranchesByKey.get(k) || [];
      if (stableJson_(prevRows) === stableJson_(nextRows)) return;
      if (nextRows.length > 0) paymentTranchesByKey.set(k, nextRows);
      else paymentTranchesByKey.delete(k);
      dirtyTrancheParents.set(k, { domain, parentId, fk });
    },

    getAllInvoices(tabName = null) {
      const jobs = tabName ? repo.getJobs(tabName) : [...confirmedJobs, ...pipelineJobs];
      const out = [];
      for (const j of jobs) {
        const list = invoicesByJobId.get(j.id);
        if (list?.length) out.push(...list);
      }
      return out;
    },

    getAllExpenses(tabName = null) {
      const jobs = tabName ? repo.getJobs(tabName) : [...confirmedJobs, ...pipelineJobs];
      const out = [];
      for (const j of jobs) {
        const list = expensesByJobId.get(j.id);
        if (list?.length) out.push(...list);
      }
      return out;
    },

    upsertSeries(seriesObj) {
      if (!seriesObj) return null;
      if (!isValidUuid_(seriesObj.id)) seriesObj.id = crypto.randomUUID();
      seriesById.set(seriesObj.id, seriesObj);
      return seriesObj;
    },

    upsertJob(tabName, jobObj) {
      if (!jobObj) return null;
      const isPipe = String(tabName || jobObj.tab_type || "").toLowerCase() === "pipeline";
      jobObj.tab_type = isPipe ? "pipeline" : "confirmed";
      if (!isValidUuid_(jobObj.id)) jobObj.id = crypto.randomUUID();
      jobsById.set(jobObj.id, jobObj);
      const list = isPipe ? pipelineJobs : confirmedJobs;
      if (!list.some((x) => x.id === jobObj.id)) list.push(jobObj);
      if (!invoicesByJobId.has(jobObj.id)) invoicesByJobId.set(jobObj.id, []);
      if (!expensesByJobId.has(jobObj.id)) expensesByJobId.set(jobObj.id, []);
      if (!retainerPeriodsByJobId.has(jobObj.id)) retainerPeriodsByJobId.set(jobObj.id, []);
      dirtyJobTabs.add(isPipe ? "Pipeline" : "Confirmed");
      return jobObj;
    },

    removeJob(jobId) {
      const existing = jobsById.get(jobId);
      if (!existing) return;
      if (existing.retainer_series_id) deletedJobSeriesIds.add(existing.retainer_series_id);
      jobsById.delete(jobId);
      const list = existing.tab_type === "pipeline" ? pipelineJobs : confirmedJobs;
      const idx = list.findIndex((x) => x.id === jobId);
      if (idx !== -1) list.splice(idx, 1);
      invoicesByJobId.delete(jobId);
      expensesByJobId.delete(jobId);
      retainerPeriodsByJobId.delete(jobId);
      dirtyJobTabs.add(existing.tab_type === "pipeline" ? "Pipeline" : "Confirmed");
    },

    upsertPeriod(periodObj) {
      if (!periodObj || !periodObj.job_id) return null;
      if (!isValidUuid_(periodObj.id)) periodObj.id = crypto.randomUUID();
      const list = retainerPeriodsByJobId.get(periodObj.job_id) || [];
      const idx = list.findIndex((p) => p.id === periodObj.id);
      if (idx === -1) list.push(periodObj);
      else list[idx] = periodObj;
      retainerPeriodsByJobId.set(periodObj.job_id, list);
      const job = jobsById.get(periodObj.job_id);
      if (job) dirtyJobTabs.add(job.tab_type === "pipeline" ? "Pipeline" : "Confirmed");
      return periodObj;
    },

    upsertInvoice(invObj) {
      if (!invObj || !invObj.job_id) return null;
      if (!isValidUuid_(invObj.id)) invObj.id = crypto.randomUUID();
      repo.syncInvoiceRawCells(invObj);
      const list = invoicesByJobId.get(invObj.job_id) || [];
      const idx = list.findIndex((x) => x.id === invObj.id);
      if (idx === -1) list.push(invObj);
      else list[idx] = invObj;
      invoicesByJobId.set(invObj.job_id, list);
      const job = jobsById.get(invObj.job_id);
      if (job) dirtyJobTabs.add(job.tab_type === "pipeline" ? "Pipeline" : "Confirmed");
      return invObj;
    },

    removeInvoice(jobId, invId) {
      const list = invoicesByJobId.get(jobId);
      if (!list) return;
      const idx = list.findIndex((x) => x.id === invId);
      if (idx !== -1) list.splice(idx, 1);
      const job = jobsById.get(jobId);
      if (job) dirtyJobTabs.add(job.tab_type === "pipeline" ? "Pipeline" : "Confirmed");
    },

    upsertExpense(expObj) {
      if (!expObj || !expObj.job_id) return null;
      if (!isValidUuid_(expObj.id)) expObj.id = crypto.randomUUID();
      repo.syncExpenseRawCells(expObj);
      const list = expensesByJobId.get(expObj.job_id) || [];
      const idx = list.findIndex((x) => x.id === expObj.id);
      if (idx === -1) list.push(expObj);
      else list[idx] = expObj;
      expensesByJobId.set(expObj.job_id, list);
      const job = jobsById.get(expObj.job_id);
      if (job) dirtyJobTabs.add(job.tab_type === "pipeline" ? "Pipeline" : "Confirmed");
      return expObj;
    },

    removeExpense(jobId, expId) {
      const list = expensesByJobId.get(jobId);
      if (!list) return;
      const idx = list.findIndex((x) => x.id === expId);
      if (idx !== -1) list.splice(idx, 1);
      const job = jobsById.get(jobId);
      if (job) dirtyJobTabs.add(job.tab_type === "pipeline" ? "Pipeline" : "Confirmed");
    },

    upsertOutgoingItem(itemObj) {
      if (!itemObj) return null;
      if (!isValidUuid_(itemObj.id)) itemObj.id = crypto.randomUUID();
      const idx = outgoingItems.findIndex((x) => x.id === itemObj.id);
      if (idx === -1) outgoingItems.push(itemObj);
      else outgoingItems[idx] = itemObj;
      outgoingItemsDirty = true;
      return itemObj;
    },

    removeOutgoingItem(itemId) {
      const idx = outgoingItems.findIndex((x) => x.id === itemId);
      if (idx !== -1) {
        outgoingItems.splice(idx, 1);
        outgoingItemsDirty = true;
      }
    },

    ensureNbToFindRow() {
      if (!nbToFindRow) {
        nbToFindRow = {
          id: crypto.randomUUID(),
          client_id: clientId,
          client_name: clientName,
          outgoings_rollups: { rows: {} },
          reconciled_rollups: {},
        };
        nbToFindRowIsNew = true;
      }
      repo.nbToFindRow = nbToFindRow;
      return nbToFindRow;
    },

    syncJobRawScalars(job, patch = {}) {
      if (!job || typeof job !== "object") return job;
      if (!job.raw_scalars || typeof job.raw_scalars !== "object") job.raw_scalars = {};
      const fieldToCol = {
        customer_name: "0",
        job_name: "1",
        project_code: "2",
        date_confirmed: "3",
        lead_source: "4",
        jc_start_date: "5",
        jc_end_date: "6",
        jc_fixed_variable: "7",
        jc_job_revenue: "8",
        jc_likelihood_input: "9",
        jc_contractor_costs: "10",
        jc_external_costs: "16",
        recharged_expenses: "17",
        jc_prop_succ_fee_pct: "19",
        jc_prop_succ_fee_rec: "21",
        jc_inv_no: "22",
        uneven_split: "30",
        revenue: "32",
        direct_costs: "33",
        vat_applicable: "34",
        job_type: "35",
        product_line: "36",
        start_date: "37",
        end_date: "38",
        likelihood_pct: "39",
        copied_to_confirmed: "107",
      };
      for (const [k, v] of Object.entries(patch || {})) {
        if (PROTOTYPE_KEYS.has(k)) continue;
        job[k] = v;
        const colKey = fieldToCol[k];
        if (colKey) {
          if (k === "date_confirmed" || k === "start_date" || k === "end_date" || k === "jc_start_date" || k === "jc_end_date") {
            const ser = parseDateToExcelSerial(v);
            job.raw_scalars[colKey] = ser !== null ? ser : (v ?? "");
          } else {
            job.raw_scalars[colKey] = v ?? "";
          }
        }
      }
      return job;
    },

    syncInvoiceRawCells(inv) {
      if (!inv) return inv;
      const job = jobsById.get(inv.job_id);
      const isConf = job ? job.tab_type !== "pipeline" : true;
      inv.raw_cells = buildCompatRawCellsForInvoice(inv, isConf);
      return inv;
    },

    syncExpenseRawCells(exp) {
      if (!exp) return exp;
      exp.raw_cells = buildCompatRawCellsForExpense(exp);
      return exp;
    },

    buildComparisonEntityInputs() {
      const outR =
        nbToFindRow?.outgoings_rollups && typeof nbToFindRow.outgoings_rollups === "object"
          ? nbToFindRow.outgoings_rollups
          : nbToFindRow?.reconciled_rollups?._outgoingsRollups || null;
      return {
        preferEntityInputs: true,
        confirmedJobs,
        pipelineJobs,
        invoicesByJobId,
        expensesByJobId,
        retainerPeriodsByJobId,
        seriesById,
        bridgeLayoutByTab: repo.bridgeLayoutByTab,
        outgoingItems,
        contractorEntries,
        paymentTranches: repo.getAllPaymentTranches(),
        directCostOverheadAllocations: Array.isArray(ohAllocsRes) ? ohAllocsRes : [],
        outgoingsRollups: outR,
        tenantKeyInfo,
        fyCalendar: bridgeFyCalendar,
        pulseFyCalendar: fyCalendar,
      };
    },

    computeJobCalcMeta(tabType = "confirmed", asOfDate = null) {
      const isPipe = String(tabType || "").toLowerCase() === "pipeline";
      const jobs = isPipe ? pipelineJobs : confirmedJobs;
      const invoices = repo.getAllInvoices(isPipe ? "Pipeline" : "Confirmed");
      const expenses = repo.getAllExpenses(isPipe ? "Pipeline" : "Confirmed");
      const retainerPeriods = [];
      for (const j of jobs) {
        const list = retainerPeriodsByJobId.get(j.id);
        if (list?.length) retainerPeriods.push(...list);
      }
      const vecs = computeJobVectors({
        jobs,
        invoices,
        expenses,
        retainerPeriods,
        retainerSeries: [...seriesById.values()],
        retainerRateTiers: retainerRateTiersBundle?.tiers || [],
        tenantKeyInfo,
        tabType: isPipe ? "pipeline" : "confirmed",
        asOfDate,
        paymentTranches: repo.getAllPaymentTranches(),
        jobRecognitionSchedules: jobRecSchedulesBundle?.schedules || [],
      });
      const byJobId = new Map();
      for (const v of vecs || []) {
        if (!v?.isChildRow && v?.jobId && !byJobId.has(v.jobId)) {
          byJobId.set(v.jobId, v);
        }
      }
      return byJobId;
    },

    buildSemanticPeerData() {
      return buildJobSemanticPeerData({
        jobs: [...confirmedJobs, ...pipelineJobs],
        invoicesByJobId,
        expensesByJobId,
        retainerPeriodsByJobId,
      });
    },

    getA112Value() {
      return Number(lastA112Value) || 0;
    },

    async refreshOutgoingsRow111InMemory() {
      const baseInputs = await ensureCalcInputs_();
      const mergedCalcInputs = {
        ...(baseInputs || {}),
        clientId,
        clientName,
        tenantKeyInfo,
        jobs: [...confirmedJobs, ...pipelineJobs],
        invoices: [...repo.getAllInvoices("Confirmed"), ...repo.getAllInvoices("Pipeline")],
        expenses: [...repo.getAllExpenses("Confirmed"), ...repo.getAllExpenses("Pipeline")],
        retainerPeriods: [...retainerPeriodsByJobId.values()].flat(),
        outgoingItems,
        contractorEntries,
        paymentTranches: repo.getAllPaymentTranches(),
        nbToFindRow: nbToFindRow || baseInputs?.nbToFindRow || null,
      };
      const calcRes = runPureRelationalCalculation(mergedCalcInputs);
      const a112Num = Number(calcRes?.outgoingsResult?.a112) || 0;
      lastA112Value = a112Num;
      const wStart = Math.max(0, Number(calcRes?.bridgeOffsetYears) || 0) * 12;
      const fyMonths = calcRes?.fyCalendar?.months || fyCalendar?.months || [];

      for (const sysRowNum of [111, 225, 226]) {
        const item = outgoingItems.find((it) => Number(it?.sheet_row_num) === sysRowNum);
        const arrN = calcRes?.outgoingsResult?.[`R${sysRowNum}`];
        if (!item || !Array.isArray(arrN)) continue;
        const nextColMap = { ...(item.monthly_amounts || {}) };
        const nextYmMap = { ...(item.monthly_ym_amounts || {}) };
        for (let m = 0; m < fyMonths.length && m < arrN.length; m++) {
          const ymStr = fyMonths[m]?.ym || "";
          if (!ymStr) continue;
          const v = arrN[m];
          const nextVal = v === "" || v === null || v === undefined ? "" : Number(v);
          if (nextVal === "") delete nextYmMap[ymStr];
          else nextYmMap[ymStr] = nextVal;
        }
        for (let bm = 0; bm < 36; bm++) {
          const colStr = String(colIdxForMonth36(bm));
          const v = arrN[wStart + bm];
          const nextVal = v === "" || v === null || v === undefined ? "" : Number(v);
          if (nextVal === "") delete nextColMap[colStr];
          else nextColMap[colStr] = nextVal;
        }
        item.monthly_amounts = nextColMap;
        item.monthly_ym_amounts = nextYmMap;

        if (sysRowNum === 111) {
          const prevRaw = item.raw_scalars && typeof item.raw_scalars === "object" ? item.raw_scalars : {};
          const nextRaw = { ...prevRaw };
          const prevFormulas = item.custom_formulas && typeof item.custom_formulas === "object" ? item.custom_formulas : {};
          const hasCustomScalar = (k) =>
            Object.prototype.hasOwnProperty.call(prevRaw, k) &&
            String(prevRaw[k] ?? "").trim() !== "" &&
            !String(prevFormulas[k] || "").trim().startsWith("=");
          if (a112Num === 0) {
            item.name = "";
            item.vat_applicable = "No";
            item.invoice_timing = "Curr";
            item.payment_timing = "Curr";
            item.delivery_pct = 0;
            nextRaw["0"] = "";
            nextRaw["1"] = "";
            nextRaw["2"] = "";
            nextRaw["3"] = "";
            nextRaw["4"] = "";
          } else {
            const pctDisplay = Math.round(a112Num * 100 * 1000) / 1000;
            const targetName = `Making up CoS to ${pctDisplay}%`;
            const effVatRaw = hasCustomScalar("1") ? String(prevRaw["1"]).trim() : "Yes";
            const effInvRaw = hasCustomScalar("2") ? String(prevRaw["2"]).trim() : "Curr";
            const effPayRaw = hasCustomScalar("3") ? String(prevRaw["3"]).trim() : "Next";
            const effDelRaw = hasCustomScalar("4") ? prevRaw["4"] : 1;
            const effDelNum = Number(effDelRaw);
            item.name = targetName;
            item.vat_applicable = effVatRaw;
            item.invoice_timing = effInvRaw;
            item.payment_timing = effPayRaw;
            item.delivery_pct = Number.isFinite(effDelNum) ? effDelNum : 1;
            nextRaw["0"] = targetName;
            nextRaw["1"] = effVatRaw;
            nextRaw["2"] = effInvRaw;
            nextRaw["3"] = effPayRaw;
            nextRaw["4"] = effDelRaw;
          }
          item.raw_scalars = nextRaw;
        }
        outgoingItemsDirty = true;
      }

      return {
        a112: a112Num,
        row111: outgoingItems.find((it) => Number(it?.sheet_row_num) === 111) || null,
        calcRes,
      };
    },

    reconcileContractorEntriesFromItemNotes(touchedItemsOrIds = null) {
      const targetItemIds = touchedItemsOrIds
        ? new Set(
            (Array.isArray(touchedItemsOrIds) ? touchedItemsOrIds : [touchedItemsOrIds])
              .map((x) => (typeof x === "string" ? x : x?.id))
              .filter(Boolean)
          )
        : null;

      const targets = outgoingItems.filter((it) => {
        const sec = String(it?.section || "").trim().toLowerCase();
        if (sec === "contractor" || sec === "making_up_cos") {
          return targetItemIds ? targetItemIds.has(it.id) : true;
        }
        const rNum = Number(it?.sheet_row_num);
        if (!Number.isInteger(rNum) || rNum < 13 || rNum > 111) return false;
        return targetItemIds ? targetItemIds.has(it.id) : true;
      });

      const usedIds = new Set();
      for (const item of targets) {
        const rawRowNum = Number(item.sheet_row_num);
        const rowNum = Number.isInteger(rawRowNum) && rawRowNum >= 1 ? rawRowNum : null;
        const fNotes = item.field_notes && typeof item.field_notes === "object" ? item.field_notes : {};
        const cNotes = item.cell_notes && typeof item.cell_notes === "object" ? item.cell_notes : {};
        item.field_notes = fNotes;
        item.cell_notes = cNotes;

        // Collect all YM keys referenced by either field_notes (`ym:YYYY-MM`) or cell_notes (`colStr`)
        const allYms = new Set();
        for (const k of Object.keys(fNotes)) {
          if (k.startsWith("ym:") && !PROTOTYPE_KEYS.has(k)) allYms.add(k.slice(3));
        }
        for (const colKey of Object.keys(cNotes)) {
          if (PROTOTYPE_KEYS.has(colKey)) continue;
          const cIdx = parseInt(colKey, 10);
          const ym = colToYm.get(cIdx);
          if (ym) {
            allYms.add(ym);
            if (!Object.prototype.hasOwnProperty.call(fNotes, `ym:${ym}`) && cNotes[colKey]) {
              fNotes[`ym:${ym}`] = cNotes[colKey];
            }
          }
        }
        // Also ensure existing contractorEntries for this item have their YM evaluated
        for (const ce of contractorEntries) {
          if (ce.outgoing_item_id === item.id && ce.period_ym) allYms.add(ce.period_ym);
        }

        for (const ym of allYms) {
          const ymKey = `ym:${ym}`;
          const colIdx = ymToCol.get(ym);
          const noteStr = String(
            Object.prototype.hasOwnProperty.call(fNotes, ymKey)
              ? (fNotes[ymKey] ?? "")
              : colIdx != null
                ? (cNotes[String(colIdx)] ?? "")
                : ""
          );

          // Sync cell_notes[colStr] within active bridge window
          if (colIdx != null) {
            if (noteStr.trim()) cNotes[String(colIdx)] = noteStr;
            else delete cNotes[String(colIdx)];
          }

          const matchesCell = (e) =>
            e.outgoing_item_id && item?.id
              ? e.outgoing_item_id === item.id && String(e.period_ym || "").trim() === ym
              : rowNum !== null &&
                colIdx != null &&
                Number(e.sheet_row_num) === rowNum &&
                Number(e.sheet_col_idx) === colIdx &&
                (!e.period_ym || String(e.period_ym).trim() === ym);

          // Existing entries for this cell in order for UUID preservation (Cat5 F5.6)
          const existingCellEntries = contractorEntries.filter(matchesCell);
          const multiTrancheParentByAppId = new Map();
          if (paymentTranchesReady) {
            for (const e of existingCellEntries) {
              if (!e || e.entry_type !== "bill" || !e.id) continue;
              const ek = String(e.external_app_id || "").trim().toLowerCase();
              if (!ek) continue;
              if (repo.getTranchesForParent("ap_contractor_entry", e.id).length >= 2) {
                if (!multiTrancheParentByAppId.has(ek)) multiTrancheParentByAppId.set(ek, e);
              }
            }
          }
          const seenMultiTrancheAppIds = new Set();

          // Remove old cell entries from contractorEntries before re-inserting preserved/updated ones
          for (let i = contractorEntries.length - 1; i >= 0; i--) {
            if (matchesCell(contractorEntries[i])) {
              contractorEntries.splice(i, 1);
            }
          }

          if (!noteStr.trim()) continue;
          const parsedChunks = parseOutgoingsNoteStrToChunks_(noteStr);
          if (parsedChunks.length === 0) continue;

          const effectiveColIdx = colIdx != null ? colIdx : (existingCellEntries[0]?.sheet_col_idx ?? null);
          const { fyIndex, monthIndex } =
            effectiveColIdx != null
              ? parseMonthColFyInfo_(effectiveColIdx)
              : { fyIndex: 1, monthIndex: Math.max(0, (parseInt(String(ym).slice(5, 7), 10) || 1) - 1) };

          let nextBlockOrder = 0;
          for (const ce of parsedChunks) {
            const extK = String(ce.external_app_id || "").trim().toLowerCase();
            if (ce.entry_type === "bill" && extK && multiTrancheParentByAppId.has(extK)) {
              if (seenMultiTrancheAppIds.has(extK)) continue;
              seenMultiTrancheAppIds.add(extK);
              const parentEntry = multiTrancheParentByAppId.get(extK);
              usedIds.add(parentEntry.id);
              contractorEntries.push({
                ...parentEntry,
                sheet_row_num: rowNum ?? parentEntry.sheet_row_num ?? null,
                sheet_col_idx: effectiveColIdx ?? parentEntry.sheet_col_idx,
                fy_index: fyIndex,
                month_index: monthIndex,
                period_ym: ym,
                block_order: nextBlockOrder++,
              });
              continue;
            }
            const amtR = round2Repo_(ce.amount);
            const rawTrim = String(ce.raw_block || "").trim();

            const matchedExisting =
              existingCellEntries.find(
                (e) =>
                  !usedIds.has(e.id) &&
                  e.entry_type === ce.entry_type &&
                  String(e.external_app_id || "").trim().toLowerCase() === extK &&
                  Math.abs(round2Repo_(e.amount) - amtR) <= 0.01 &&
                  String(e.raw_block || "").trim() === rawTrim
              ) ||
              (extK
                ? existingCellEntries.find(
                    (e) =>
                      !usedIds.has(e.id) &&
                      String(e.external_app_id || "").trim().toLowerCase() === extK &&
                      Math.abs(round2Repo_(e.amount) - amtR) <= 0.01
                  )
                : null) ||
              (extK
                ? existingCellEntries.find(
                    (e) =>
                      !usedIds.has(e.id) &&
                      String(e.external_app_id || "").trim().toLowerCase() === extK
                  )
                : null) ||
              (rawTrim
                ? existingCellEntries.find(
                    (e) => !usedIds.has(e.id) && String(e.raw_block || "").trim() === rawTrim
                  )
                : null) ||
              existingCellEntries.find(
                (e) =>
                  !usedIds.has(e.id) &&
                  e.entry_type === ce.entry_type &&
                  Number(e.block_order) === Number(ce.block_order)
              ) ||
              null;

            const entryId = matchedExisting?.id || crypto.randomUUID();
            usedIds.add(entryId);

            const preservedCostFk =
              ce.entry_type === "bill" &&
              !ce.is_placeholder &&
              matchedExisting?.accounting_direct_cost_id &&
              String(matchedExisting.external_app_id || "").trim().toLowerCase() === extK
                ? matchedExisting.accounting_direct_cost_id
                : null;

            contractorEntries.push({
              id: entryId,
              client_id: clientId,
              client_name: clientName,
              outgoing_item_id: item.id,
              accounting_direct_cost_id: preservedCostFk,
              entry_type: ce.entry_type,
              sheet_row_num: rowNum ?? null,
              sheet_col_idx: effectiveColIdx,
              fy_index: fyIndex,
              month_index: monthIndex,
              period_ym: ym,
              block_order: nextBlockOrder++,
              external_app_id: ce.external_app_id,
              amount: ce.amount,
              status: ce.status,
              received_date: ce.received_date,
              payment_date: ce.payment_date,
              description: ce.description,
              is_placeholder: ce.is_placeholder,
              raw_block: ce.raw_block,
              custom_formula: matchedExisting?.custom_formula || ce.custom_formula || "",
              ...(matchedExisting
                ? {
                    terms_due_date: matchedExisting.terms_due_date ?? "",
                    override_payment_date: matchedExisting.override_payment_date ?? "",
                    override_note: matchedExisting.override_note ?? "",
                    override_status: matchedExisting.override_status ?? "",
                    override_set_by: matchedExisting.override_set_by ?? "",
                    override_set_at: matchedExisting.override_set_at ?? null,
                    payment_date_source: matchedExisting.payment_date_source ?? "",
                    commitment_id: matchedExisting.commitment_id || null,
                    accounting_line_ids: Array.isArray(matchedExisting.accounting_line_ids) ? matchedExisting.accounting_line_ids : [],
                  }
                : {}),
            });
          }
        }
      }
      outgoingItemsDirty = true;
    },

    stageNewContractorHighlight(item, sheetRowNum = null) {
      const rNum = Number(sheetRowNum ?? item?.sheet_row_num);
      if (!Number.isInteger(rNum) || rNum < 13 || rNum > 224) return;
      const r0 = rNum - 1;
      if (!nbToFindRow) {
        nbToFindRow = {
          client_id: clientId,
          client_name: clientName,
          outgoings_rollups: {},
          reconciled_rollups: {},
        };
      }
      const ensureBg = (holder) => {
        if (!holder.bgColors || typeof holder.bgColors !== "object") holder.bgColors = {};
        for (let c0 = 0; c0 <= 4; c0++) {
          holder.bgColors[`${r0}:${c0}`] = "#ff9900";
        }
      };
      if (!nbToFindRow.outgoings_rollups || typeof nbToFindRow.outgoings_rollups !== "object") {
        nbToFindRow.outgoings_rollups = {};
      }
      ensureBg(nbToFindRow.outgoings_rollups);
      if (!nbToFindRow.reconciled_rollups || typeof nbToFindRow.reconciled_rollups !== "object") {
        nbToFindRow.reconciled_rollups = {};
      }
      if (!nbToFindRow.reconciled_rollups._outgoingsRollups || typeof nbToFindRow.reconciled_rollups._outgoingsRollups !== "object") {
        nbToFindRow.reconciled_rollups._outgoingsRollups = {};
      }
      ensureBg(nbToFindRow.reconciled_rollups._outgoingsRollups);
      nbOutgoingsRollupsDirty = true;

      stagedStructuralRequests.push({
        tabName: "Outgoings",
        request: {
          repeatCell: {
            range: {
              startRowIndex: r0,
              endRowIndex: r0 + 1,
              startColumnIndex: 0,
              endColumnIndex: 5,
            },
            cell: {
              userEnteredFormat: {
                backgroundColor: { red: 1, green: 0.6, blue: 0 },
              },
            },
            fields: "userEnteredFormat.backgroundColor",
          },
        },
      });
    },

    stageStructuralRequests(reqs = []) {
      if (!Array.isArray(reqs) || reqs.length === 0) return;
      stagedStructuralRequests.push(...reqs);
    },

    async commit({
      skipRecompute = false,
      forceRecompute = false,
      skipComparisonRecompute = false,
      comparisonDomains = [],
      dirtyBridgeTabs = [],
      automationLogs = [],
      masterConfigGridPatches = null,
      dryRun = false,
    } = {}) {
      // Diff series, jobs, periods, invoices, expenses, outgoingItems, contractorEntries
      const survivingSeriesIds = new Set(
        [...jobsById.values()].map((j) => j?.retainer_series_id).filter(Boolean)
      );
      const orphanedSeriesIds = new Set(
        [...deletedJobSeriesIds].filter((sId) => sId && !survivingSeriesIds.has(sId))
      );

      const seriesUpserts = [];
      const currentSeriesIds = new Set();
      for (const s of seriesById.values()) {
        if (orphanedSeriesIds.has(s.id)) {
          seriesById.delete(s.id);
          continue;
        }
        currentSeriesIds.add(s.id);
        const cleaned = cleanSeriesRowPayload_(s, clientId, clientName);
        if (baselineSeries.get(s.id) !== stableJson_(cleaned)) seriesUpserts.push(cleaned);
      }
      const seriesDeletes = [
        ...new Set([
          ...[...baselineSeries.keys()].filter((id) => !currentSeriesIds.has(id)),
          ...orphanedSeriesIds,
        ]),
      ];

      const jobUpserts = [];
      const currentJobIds = new Set();
      for (const j of jobsById.values()) {
        currentJobIds.add(j.id);
        const cleaned = cleanJobRowPayload_(j, clientId, clientName);
        if (baselineJobs.get(j.id) !== stableJson_(cleaned)) jobUpserts.push(cleaned);
      }
      const jobDeletes = [...baselineJobs.keys()].filter((id) => !currentJobIds.has(id));

      const periodUpserts = [];
      const currentPeriodIds = new Set();
      for (const list of retainerPeriodsByJobId.values()) {
        for (const p of list) {
          currentPeriodIds.add(p.id);
          const cleaned = cleanPeriodRowPayload_(p, clientId, clientName, periodLifecycleOpts);
          if (baselinePeriods.get(p.id) !== stableJson_(cleaned)) periodUpserts.push(cleaned);
        }
      }
      const periodDeletes = [...baselinePeriods.keys()].filter((id) => !currentPeriodIds.has(id));

      const invUpserts = [];
      const currentInvIds = new Set();
      for (const list of invoicesByJobId.values()) {
        for (const inv of list) {
          currentInvIds.add(inv.id);
          const cleaned = cleanInvRowPayload_(inv, clientId, clientName, invTimingOpts);
          if (baselineInvoices.get(inv.id) !== stableJson_(cleaned)) invUpserts.push(cleaned);
        }
      }
      const invDeletes = [...baselineInvoices.keys()].filter((id) => !currentInvIds.has(id));

      const expUpserts = [];
      const currentExpIds = new Set();
      for (const list of expensesByJobId.values()) {
        for (const exp of list) {
          currentExpIds.add(exp.id);
          const cleaned = cleanExpRowPayload_(exp, clientId, clientName, expApOpts);
          if (baselineExpenses.get(exp.id) !== stableJson_(cleaned)) expUpserts.push(cleaned);
        }
      }
      const expDeletes = [...baselineExpenses.keys()].filter((id) => !currentExpIds.has(id));

      const outUpserts = [];
      const currentOutIds = new Set();
      for (const it of outgoingItems) {
        currentOutIds.add(it.id);
        const cleaned = cleanOutgoingItemPayload_(it, clientId, clientName);
        if (baselineOutgoingItems.get(it.id) !== stableJson_(cleaned)) outUpserts.push(cleaned);
      }
      const outDeletes = [...baselineOutgoingItems.keys()].filter((id) => !currentOutIds.has(id));

      const ceUpserts = [];
      const currentCeIds = new Set();
      for (const ce of contractorEntries) {
        currentCeIds.add(ce.id);
        const cleaned = cleanContractorEntryPayload_(ce, clientId, clientName, ceApOpts);
        if (baselineContractorEntries.get(ce.id) !== stableJson_(cleaned)) ceUpserts.push(cleaned);
      }
      const ceDeletes = [...baselineContractorEntries.keys()].filter((id) => !currentCeIds.has(id));

      const hasEntityMutations =
        seriesUpserts.length + seriesDeletes.length +
        jobUpserts.length + jobDeletes.length +
        periodUpserts.length + periodDeletes.length +
        invUpserts.length + invDeletes.length +
        expUpserts.length + expDeletes.length +
        outUpserts.length + outDeletes.length +
        ceUpserts.length + ceDeletes.length +
        dirtyTrancheParents.size > 0 || nbOutgoingsRollupsDirty;

      const summary = {
        dryRun: Boolean(dryRun),
        seriesUpserts: seriesUpserts.length,
        seriesDeletes: seriesDeletes.length,
        jobUpserts: jobUpserts.length,
        jobDeletes: jobDeletes.length,
        periodUpserts: periodUpserts.length,
        periodDeletes: periodDeletes.length,
        invUpserts: invUpserts.length,
        invDeletes: invDeletes.length,
        expUpserts: expUpserts.length,
        expDeletes: expDeletes.length,
        outUpserts: outUpserts.length,
        outDeletes: outDeletes.length,
        ceUpserts: ceUpserts.length,
        ceDeletes: ceDeletes.length,
        nbBgColorsDirty: nbOutgoingsRollupsDirty,
        nbOutgoingsRollupsDirty,
        hasEntityMutations,
        dirtyJobTabs: [...dirtyJobTabs],
        outgoingItemsDirty,
      };

      if (dryRun) return summary;

      const invFormatRule = String(
        tenantKeyInfo?.automation_config?.invoiceNumberFormatting ||
          masterBundle?.config?.inv_app_list_meta?.headerRows?.[0]?.[5] ||
          ""
      ).trim().toLowerCase();

      if (invUpserts.length > 0 || expUpserts.length > 0 || ceUpserts.length > 0) {
        await resolveAndValidateAccountingFks_(
          supabase,
          clientId,
          invUpserts,
          expUpserts,
          ceUpserts,
          invFormatRule
        );
      }

      const assertUniqueIds_ = (table, rows) => {
        if (!Array.isArray(rows) || rows.length === 0) return;
        const seen = new Set();
        for (const r of rows) {
          if (!r || !r.id) continue;
          if (seen.has(r.id)) {
            throw new Error(`${table} upsert aborted pre-flight: duplicate id "${r.id}" in commit batch.`);
          }
          seen.add(r.id);
        }
      };

      assertUniqueIds_("pulse_retainer_series", seriesUpserts);
      assertUniqueIds_("pulse_jobs", jobUpserts);
      assertUniqueIds_("pulse_retainer_periods", periodUpserts);
      assertUniqueIds_("pulse_job_invoices", invUpserts);
      assertUniqueIds_("pulse_job_expenses", expUpserts);
      assertUniqueIds_("pulse_outgoing_items", outUpserts);
      assertUniqueIds_("pulse_contractor_entries", ceUpserts);

      const baselineMapByTable = {
        pulse_retainer_series: baselineSeries,
        pulse_jobs: baselineJobs,
        pulse_retainer_periods: baselinePeriods,
        pulse_job_invoices: baselineInvoices,
        pulse_job_expenses: baselineExpenses,
        pulse_outgoing_items: baselineOutgoingItems,
        pulse_contractor_entries: baselineContractorEntries,
      };
      const parseBaselineRows_ = (table, ids) => {
        const bm = baselineMapByTable[table];
        if (!bm || !Array.isArray(ids) || ids.length === 0) return [];
        const out = [];
        for (const id of ids) {
          const raw = bm.get(id);
          if (!raw) continue;
          try {
            out.push(JSON.parse(raw));
          } catch { /* ignore unparseable baseline */ }
        }
        return out;
      };
      const appliedUndoSteps = [];
      const chunkedDelete = async (table, ids) => {
        if (!Array.isArray(ids) || ids.length === 0) return;
        const deletedSnapshot = parseBaselineRows_(table, ids);
        for (let i = 0; i < ids.length; i += COMMIT_CHUNK_SIZE) {
          const slice = ids.slice(i, i + COMMIT_CHUNK_SIZE);
          const { error } = await supabase.from(table).delete().in("id", slice).eq("client_id", clientId);
          if (error) throw new Error(`${table} delete failed: ${error.message}`);
        }
        if (deletedSnapshot.length > 0) {
          appliedUndoSteps.push({ table, restoreRows: deletedSnapshot, deleteIds: [] });
        }
      };
      const chunkedUpsert = async (table, rows) => {
        if (!Array.isArray(rows) || rows.length === 0) return;
        const bm = baselineMapByTable[table];
        const prevRows = [];
        const newIds = [];
        for (const r of rows) {
          if (!r?.id) continue;
          if (bm && bm.has(r.id)) {
            try { prevRows.push(JSON.parse(bm.get(r.id))); } catch { /* ignore */ }
          } else {
            newIds.push(r.id);
          }
        }
        for (let i = 0; i < rows.length; i += COMMIT_CHUNK_SIZE) {
          const slice = rows.slice(i, i + COMMIT_CHUNK_SIZE);
          const { error } = await supabase.from(table).upsert(slice, { onConflict: "id" });
          if (error) throw new Error(`${table} upsert failed: ${error.message}`);
        }
        if (prevRows.length > 0 || newIds.length > 0) {
          appliedUndoSteps.push({ table, restoreRows: prevRows, deleteIds: newIds });
        }
      };

      const rollbackCoreEntities_ = async () => {
        const rbErrors = [];
        for (let sIdx = appliedUndoSteps.length - 1; sIdx >= 0; sIdx--) {
          const step = appliedUndoSteps[sIdx];
          if (step.deleteIds.length > 0) {
            for (let i = 0; i < step.deleteIds.length; i += COMMIT_CHUNK_SIZE) {
              const { error: rbDelErr } = await supabase
                .from(step.table)
                .delete()
                .in("id", step.deleteIds.slice(i, i + COMMIT_CHUNK_SIZE))
                .eq("client_id", clientId);
              if (rbDelErr) rbErrors.push(`${step.table} delete: ${rbDelErr.message}`);
            }
          }
          if (step.restoreRows.length > 0) {
            for (let i = 0; i < step.restoreRows.length; i += COMMIT_CHUNK_SIZE) {
              const { error: rbUpsErr } = await supabase
                .from(step.table)
                .upsert(step.restoreRows.slice(i, i + COMMIT_CHUNK_SIZE), { onConflict: "id" });
              if (rbUpsErr) rbErrors.push(`${step.table} restore: ${rbUpsErr.message}`);
            }
          }
        }
        return rbErrors;
      };

      try {
        // Child deletes before parent deletes
        await chunkedDelete("pulse_contractor_entries", ceDeletes);
        await chunkedDelete("pulse_job_invoices", invDeletes);
        await chunkedDelete("pulse_job_expenses", expDeletes);
        await chunkedDelete("pulse_retainer_periods", periodDeletes);
        await chunkedDelete("pulse_jobs", jobDeletes);
        await chunkedDelete("pulse_retainer_series", seriesDeletes);
        await chunkedDelete("pulse_outgoing_items", outDeletes);

        // Parent upserts before child upserts
        await chunkedUpsert("pulse_retainer_series", seriesUpserts);
        await chunkedUpsert("pulse_jobs", jobUpserts);
        if (jobUpserts.length > 0) {
          for (const nextJ of jobUpserts) {
            const prevJ = baselineJobRawById.get(nextJ.id);
            if (!prevJ || String(nextJ.tab_type || "").toLowerCase() !== "confirmed") continue;
            if (String(nextJ.job_type || "").toLowerCase() !== "project") continue;
            await handleAutomationClosedMonthDateMutation({
              supabase,
              clientId,
              clientName,
              prevJob: prevJ,
              nextJob: nextJ,
              tenantKeyInfo,
            }).catch((err) => {
              console.warn("[relationalAutomatorRepo] closed-month date change handler warning:", err?.message || err);
            });
          }
        }
        await chunkedUpsert("pulse_retainer_periods", periodUpserts);
        await chunkedUpsert("pulse_job_invoices", invUpserts);
        await chunkedUpsert("pulse_job_expenses", expUpserts);
        await chunkedUpsert("pulse_outgoing_items", outUpserts);
        await chunkedUpsert("pulse_contractor_entries", ceUpserts);
      } catch (commitErr) {
        const rbErrors = await rollbackCoreEntities_();
        if (rbErrors.length > 0) {
          console.error("[relationalAutomatorRepo] Core entity rollback errors:", rbErrors.join("; "));
          throw new Error(`${commitErr.message} (rollback errors: ${rbErrors.join("; ")})`);
        }
        throw commitErr;
      }

      if (paymentTranchesReady && dirtyTrancheParents.size > 0) {
        const survivingParents = {
          ar_invoice: currentInvIds,
          ap_job_expense: currentExpIds,
          ap_contractor_entry: currentCeIds,
        };
        for (const { domain, parentId, fk } of dirtyTrancheParents.values()) {
          const { error: delTrErr } = await supabase
            .from("pulse_payment_tranches")
            .delete()
            .eq("client_id", clientId)
            .eq("domain", domain)
            .eq(fk, parentId);
          if (delTrErr && !isMissingPaymentTranchesSchemaError(delTrErr)) {
            throw new Error(`pulse_payment_tranches delete failed: ${delTrErr.message}`);
          }
          if (!survivingParents[domain]?.has(parentId)) continue;
          const rows = paymentTranchesByKey.get(`${domain}:${parentId}`) || [];
          if (rows.length === 0) continue;
          const normalized = rows.map((r, idx) => ({
            id: isValidUuid_(r.id) ? r.id : crypto.randomUUID(),
            client_id: clientId,
            client_name: clientName || "",
            domain,
            job_invoice_id: domain === "ar_invoice" ? parentId : null,
            job_expense_id: domain === "ap_job_expense" ? parentId : null,
            contractor_entry_id: domain === "ap_contractor_entry" ? parentId : null,
            accounting_invoice_id: domain === "ar_invoice" ? (isValidUuid_(r.accounting_invoice_id) ? r.accounting_invoice_id : null) : null,
            accounting_direct_cost_id: domain !== "ar_invoice" ? (isValidUuid_(r.accounting_direct_cost_id) ? r.accounting_direct_cost_id : null) : null,
            external_payment_id: r.external_payment_id ?? r.externalPaymentId ? String(r.external_payment_id ?? r.externalPaymentId) : "",
            tranche_index: idx,
            tranche_kind: String(r.tranche_kind ?? r.trancheKind ?? "remaining_balance"),
            amount_net: round2Repo_(r.amount_net ?? r.amountNet),
            amount_vat: round2Repo_(r.amount_vat ?? r.amountVat),
            amount_gross: round2Repo_(
              r.amount_gross ?? r.amountGross ?? (round2Repo_(r.amount_net ?? r.amountNet) + round2Repo_(r.amount_vat ?? r.amountVat))
            ),
            of_which_recharged: round2Repo_(r.of_which_recharged ?? r.ofWhichRecharged ?? 0),
            expected_or_paid_date: String(r.expected_or_paid_date ?? r.expectedOrPaidDate ?? ""),
            override_payment_date: String(r.override_payment_date ?? r.overridePaymentDate ?? ""),
            status: String(r.status || "scheduled"),
            notes: String(r.notes || ""),
          }));
          for (let i = 0; i < normalized.length; i += COMMIT_CHUNK_SIZE) {
            const { error: insTrErr } = await supabase
              .from("pulse_payment_tranches")
              .insert(normalized.slice(i, i + COMMIT_CHUNK_SIZE));
            if (insTrErr && !isMissingPaymentTranchesSchemaError(insTrErr)) {
              throw new Error(`pulse_payment_tranches insert failed: ${insTrErr.message}`);
            }
          }
        }
        dirtyTrancheParents.clear();
      }

      if (stage3SchemaStatus.periodActualsReady && (pendingVatActualsByYm.size > 0 || pendingTxnsByYm.size > 0)) {
        const rollupRows = nbToFindRow?.outgoings_rollups?.rows;
        if (rollupRows && typeof rollupRows === "object") {
          for (const [ym, vr] of pendingVatActualsByYm.entries()) {
            if (!vr?._deleted) continue;
            const cIdx = ymToCol.get(ym);
            if (cIdx == null) continue;
            const ck = String(cIdx);
            for (const rKey of ["299", "303", "304"]) {
              if (rollupRows[rKey] && Object.prototype.hasOwnProperty.call(rollupRows[rKey], ck)) {
                delete rollupRows[rKey][ck];
                nbOutgoingsRollupsDirty = true;
              }
            }
          }
          for (const [ym, txList] of pendingTxnsByYm.entries()) {
            if (Array.isArray(txList) && txList.length > 0) continue;
            const cIdx = ymToCol.get(ym);
            if (cIdx == null) continue;
            const ck = String(cIdx);
            if (rollupRows["299"] && Object.prototype.hasOwnProperty.call(rollupRows["299"], ck)) {
              delete rollupRows["299"][ck];
              nbOutgoingsRollupsDirty = true;
            }
          }
        }
      }

      if (nbOutgoingsRollupsDirty && nbToFindRow?.id) {
        const cleanedReconciledRollups =
          nbToFindRow.reconciled_rollups && typeof nbToFindRow.reconciled_rollups === "object"
            ? { ...nbToFindRow.reconciled_rollups }
            : {};
        delete cleanedReconciledRollups._outgoingsRollups;
        if (nbToFindRowIsNew) {
          const { error: nbErr } = await supabase
            .from("pulse_nb_to_find")
            .upsert(
              {
                id: nbToFindRow.id,
                client_id: clientId,
                client_name: clientName,
                outgoings_rollups: nbToFindRow.outgoings_rollups || {},
                reconciled_rollups: cleanedReconciledRollups,
              },
              { onConflict: "client_id" }
            );
          if (nbErr) throw new Error(`pulse_nb_to_find outgoings_rollups upsert failed: ${nbErr.message}`);
          nbToFindRowIsNew = false;
        } else {
          const { error: nbErr } = await supabase
            .from("pulse_nb_to_find")
            .update({
              outgoings_rollups: nbToFindRow.outgoings_rollups || {},
              reconciled_rollups: cleanedReconciledRollups,
            })
            .eq("id", nbToFindRow.id)
            .eq("client_id", clientId);
          if (nbErr) throw new Error(`pulse_nb_to_find outgoings_rollups update failed: ${nbErr.message}`);
        }
      }

      if (stage3SchemaStatus.periodActualsReady && (pendingVatActualsByYm.size > 0 || pendingTxnsByYm.size > 0)) {
        const vatUpserts = [];
        const vatDeletes = [];
        for (const [ym, vr] of pendingVatActualsByYm.entries()) {
          if (vr._deleted) {
            vatDeletes.push(ym);
          } else {
            vatUpserts.push({
              client_id: clientId,
              client_name: clientName,
              period_ym: ym,
              cash_vat_actual: vr.cash_vat_actual ?? null,
              accrual_vat_actual: vr.accrual_vat_actual ?? null,
              is_reconciled: true,
            });
          }
        }
        if (vatUpserts.length > 0) {
          for (let i = 0; i < vatUpserts.length; i += COMMIT_CHUNK_SIZE) {
            const { error } = await supabase
              .from("pulse_vat_period_actuals")
              .upsert(vatUpserts.slice(i, i + COMMIT_CHUNK_SIZE), { onConflict: "client_id,period_ym" });
            if (error) throw new Error(`pulse_vat_period_actuals upsert failed: ${error.message}`);
          }
        }
        if (vatDeletes.length > 0) {
          const { error } = await supabase
            .from("pulse_vat_period_actuals")
            .delete()
            .eq("client_id", clientId)
            .in("period_ym", vatDeletes);
          if (error) throw new Error(`pulse_vat_period_actuals delete failed: ${error.message}`);
        }
        if (pendingTxnsByYm.size > 0) {
          const existingTxnsByYm = new Map();
          for (const t of outgoingPeriodTransactions || []) {
            const pYm = String(t?.period_ym || "").trim();
            if (!pYm) continue;
            if (!existingTxnsByYm.has(pYm)) existingTxnsByYm.set(pYm, []);
            existingTxnsByYm.get(pYm).push(t);
          }
          for (const list of existingTxnsByYm.values()) {
            list.sort((a, b) => Number(a?.txn_index ?? 0) - Number(b?.txn_index ?? 0));
          }

          const changedTxYms = [];
          for (const [ym, list] of pendingTxnsByYm.entries()) {
            const nextList = Array.isArray(list) ? list : [];
            const prevRows = existingTxnsByYm.get(ym) || [];
            const prevSerialized = prevRows.length > 0
              ? serializeOutgoingPeriodTransactionsJson(
                  prevRows.map((t) => ({
                    d: String(t.txn_date || ""),
                    c: String(t.category || ""),
                    s: String(t.supplier_desc || ""),
                    r: String(t.reference || ""),
                    n: Number(t.net_amount) || 0,
                    v: Number(t.vat_amount) || 0,
                    g: Number(t.gross_amount) || 0,
                    p: String(t.paid_date || ""),
                    u: Boolean(t.is_unreconciled),
                  }))
                )
              : "";
            const nextSerialized = nextList.length > 0 ? serializeOutgoingPeriodTransactionsJson(nextList) : "";
            if (prevRows.length === 0 && nextList.length === 0) continue;
            if (prevSerialized !== nextSerialized || prevRows.length !== nextList.length) {
              changedTxYms.push(ym);
            }
          }

          if (changedTxYms.length > 0) {
            const { data: prevTxRows, error: prevTxErr } = await fetchAllPagedRows((from, to) =>
              supabase
                .from("pulse_outgoing_period_transactions")
                .select("*")
                .eq("client_id", clientId)
                .in("period_ym", changedTxYms)
                .order("id", { ascending: true })
                .range(from, to)
            );
            if (prevTxErr) throw new Error(`pulse_outgoing_period_transactions snapshot failed: ${prevTxErr.message}`);
            const { error: delTxErr } = await supabase
              .from("pulse_outgoing_period_transactions")
              .delete()
              .eq("client_id", clientId)
              .in("period_ym", changedTxYms);
            if (delTxErr) throw new Error(`pulse_outgoing_period_transactions delete failed: ${delTxErr.message}`);
            const txInserts = [];
            for (const ym of changedTxYms) {
              const list = pendingTxnsByYm.get(ym) || [];
              list.forEach((t, idx) => {
                txInserts.push({
                  client_id: clientId,
                  client_name: clientName,
                  period_ym: ym,
                  txn_index: idx,
                  txn_date: String(t.d || ""),
                  category: String(t.c || ""),
                  supplier_desc: String(t.s || ""),
                  reference: String(t.r || ""),
                  net_amount: Number(t.n) || 0,
                  vat_amount: Number(t.v) || 0,
                  gross_amount: Number(t.g) || 0,
                  paid_date: String(t.p || ""),
                  is_unreconciled: Boolean(t.u),
                });
              });
            }
            try {
              for (let i = 0; i < txInserts.length; i += COMMIT_CHUNK_SIZE) {
                const { error } = await supabase
                  .from("pulse_outgoing_period_transactions")
                  .insert(txInserts.slice(i, i + COMMIT_CHUNK_SIZE));
                if (error) throw new Error(`pulse_outgoing_period_transactions insert failed: ${error.message}`);
              }
            } catch (txReplaceErr) {
              const rollbackErrs = [];
              if (Array.isArray(prevTxRows) && prevTxRows.length > 0) {
                const { error: rbDelErr } = await supabase
                  .from("pulse_outgoing_period_transactions")
                  .delete()
                  .eq("client_id", clientId)
                  .in("period_ym", changedTxYms);
                if (rbDelErr) {
                  console.error(
                    "[relationalAutomatorRepo] Rollback delete pulse_outgoing_period_transactions failed:",
                    rbDelErr.message
                  );
                  rollbackErrs.push(`delete: ${rbDelErr.message}`);
                }
                for (let i = 0; i < prevTxRows.length; i += COMMIT_CHUNK_SIZE) {
                  const { error: rbInsErr } = await supabase
                    .from("pulse_outgoing_period_transactions")
                    .insert(prevTxRows.slice(i, i + COMMIT_CHUNK_SIZE));
                  if (rbInsErr) {
                    console.error(
                      `[relationalAutomatorRepo] Rollback insert pulse_outgoing_period_transactions chunk ${i} failed:`,
                      rbInsErr.message
                    );
                    rollbackErrs.push(`insert[${i}]: ${rbInsErr.message}`);
                  }
                }
              }
              if (rollbackErrs.length > 0) {
                throw new Error(`${txReplaceErr.message} (rollback errors: ${rollbackErrs.join("; ")})`);
              }
              throw txReplaceErr;
            }
          }
        }
        pendingVatActualsByYm.clear();
        pendingTxnsByYm.clear();
      }

      if (jobUpserts.length > 0 || jobDeletes.length > 0) {
        await syncPulseNotesJobIdsForClient_(supabase, clientId).catch(() => {});
      }

      if (masterConfigGridPatches && typeof masterConfigGridPatches === "object") {
        await syncMasterContextGridsToConfig(ctx, masterConfigGridPatches).catch(() => {});
      }

      if (Array.isArray(automationLogs) && automationLogs.length > 0) {
        await insertAutomationLogEntries(ctx, automationLogs, { source: "automator" }).catch(() => {});
      }

      const effectiveBridgeOff =
        String(ctx?.sheetBridgeMode || "").trim().toLowerCase() === "off" ||
        Boolean(ctx?._suppressBridgeOutbound);

      const bridgeTabsSet = new Set([
        ...dirtyBridgeTabs,
        ...(dirtyJobTabs.size > 0 ? [...dirtyJobTabs] : []),
        ...(outgoingItemsDirty ? ["Outgoings", "OutgNotes"] : []),
      ]);
      summary.bridgeTabs = [...bridgeTabsSet];

      if (!effectiveBridgeOff) {
        if (dirtyJobTabs.size > 0) {
          await repackClientBridgeLayoutMap(ctx, {
            tabNames: [...dirtyJobTabs],
            recompute: false,
            autoRecordInsertOps: true,
          }).catch((err) => {
            console.warn(`[relationalAutomatorRepo] repackClientBridgeLayoutMap warning (${clientName}):`, err?.message || err);
          });
        }
        if (stagedStructuralRequests.length > 0) {
          await recordBridgeStructuralRequests(clientName, stagedStructuralRequests).catch(() => {});
        }
      }

      // Refresh baseline snapshots immediately after entity commit so repo state
      // matches persisted SQL rows even if downstream recompute throws.
      baselineSeries.clear();
      for (const s of seriesById.values()) baselineSeries.set(s.id, stableJson_(cleanSeriesRowPayload_(s, clientId, clientName)));
      baselineJobs.clear();
      for (const j of jobsById.values()) baselineJobs.set(j.id, stableJson_(cleanJobRowPayload_(j, clientId, clientName)));
      baselinePeriods.clear();
      for (const list of retainerPeriodsByJobId.values()) {
        for (const p of list) baselinePeriods.set(p.id, stableJson_(cleanPeriodRowPayload_(p, clientId, clientName, periodLifecycleOpts)));
      }
      baselineInvoices.clear();
      for (const list of invoicesByJobId.values()) {
        for (const inv of list) baselineInvoices.set(inv.id, stableJson_(cleanInvRowPayload_(inv, clientId, clientName, invTimingOpts)));
      }
      baselineExpenses.clear();
      for (const list of expensesByJobId.values()) {
        for (const exp of list) baselineExpenses.set(exp.id, stableJson_(cleanExpRowPayload_(exp, clientId, clientName, expApOpts)));
      }
      baselineOutgoingItems.clear();
      for (const it of outgoingItems) {
        baselineOutgoingItems.set(it.id, stableJson_(cleanOutgoingItemPayload_(it, clientId, clientName)));
      }
      baselineContractorEntries.clear();
      for (const ce of contractorEntries) {
        baselineContractorEntries.set(ce.id, stableJson_(cleanContractorEntryPayload_(ce, clientId, clientName, ceApOpts)));
      }
      nbOutgoingsRollupsDirty = false;
      dirtyTrancheParents.clear();
      stagedStructuralRequests.length = 0;

      try {
        if ((hasEntityMutations || forceRecompute) && !skipRecompute) {
          await markClientRelationalInputsDirty(clientId).catch(() => {});
          const recalcRes = await recalculateClientPureRelational({
            clientId,
            clientName,
            persist: true,
          });
          for (const dom of recalcRes?.commSyncDirtyDomains || []) {
            if (dom === "salaries") bridgeTabsSet.add("Salaries");
            if (dom === "outgoings") {
              bridgeTabsSet.add("Outgoings");
              bridgeTabsSet.add("OutgNotes");
            }
            if (dom === "cash") bridgeTabsSet.add("Cash");
          }
          invalidateMasterEngineCache(clientName, "client", null, { invalidateSheetContext: false });
          invalidateClientNativeMasterCompCache(clientName);
          const { invalidatePmaClientCache } = await import("../cacheService.js");
          await invalidatePmaClientCache(
            ctx?.clientSheetId || clientId,
            ctx?.masterSheetId || null,
            ["jobs", "invoices", "retainers", "outgoings", "salaries", "commissions", "cash", "views"]
          ).catch(() => {});
        }

        if (!effectiveBridgeOff && !skipRecompute && bridgeTabsSet.size > 0) {
          scheduleOutboundSheetBridgeSync(clientName, [...bridgeTabsSet]);
        }

        if (!skipComparisonRecompute && Array.isArray(comparisonDomains) && comparisonDomains.length > 0) {
          await computeAndPersistNativeMasterComparisons(ctx, {
            domains: comparisonDomains,
            source: "db",
          }).catch(() => {});
        }
      } catch (recomputeErr) {
        if (recomputeErr && typeof recomputeErr === "object") {
          recomputeErr.afterEntityCommit = true;
          recomputeErr.recomputeOnlyError = true;
        }
        throw recomputeErr;
      }

      return summary;
    },
  };

  return repo;
}

export function syncProjectChildRowExtraFields(
  job,
  nextChildCount,
  { syncClientFromPrev = undefined } = {}
) {
  if (!job || typeof job !== "object") return;
  const cleanNext = Math.max(0, Number(nextChildCount) || 0);
  const prevCount = Math.max(0, Number(job.sheet_child_row_count) || 0);
  if (!job.extra_fields || typeof job.extra_fields !== "object") job.extra_fields = {};
  const hasSyncPrev = syncClientFromPrev !== undefined;
  const prevNorm = hasSyncPrev ? String(syncClientFromPrev ?? "").trim().toLowerCase() : "";
  for (let off = 1; off <= cleanNext; off++) {
    const curChildClient = String(job.extra_fields[`${off}:0`] ?? "").trim();
    const shouldSyncClient =
      hasSyncPrev &&
      (job.extra_fields[`${off}:0`] === undefined ||
        curChildClient === "" ||
        curChildClient.toLowerCase() === prevNorm);
    if (shouldSyncClient) {
      job.extra_fields[`${off}:0`] = job.customer_name || "";
    } else if ((job.extra_fields[`${off}:0`] === undefined || job.extra_fields[`${off}:0`] === "") && job.customer_name) {
      job.extra_fields[`${off}:0`] = job.customer_name;
    }
    if ((job.extra_fields[`${off}:1`] === undefined || job.extra_fields[`${off}:1`] === "") && job.job_name) {
      job.extra_fields[`${off}:1`] = job.job_name;
    }
    if (
      (job.extra_fields[`${off}:34`] === undefined || job.extra_fields[`${off}:34`] === "") &&
      job.vat_applicable !== undefined &&
      job.vat_applicable !== null &&
      job.vat_applicable !== ""
    ) {
      job.extra_fields[`${off}:34`] = job.vat_applicable;
    }
  }
  const maxScan = Math.max(prevCount, cleanNext);
  for (const k of Object.keys(job.extra_fields)) {
    const colon = k.indexOf(":");
    if (colon <= 0) continue;
    const off = parseInt(k.slice(0, colon), 10);
    if (Number.isInteger(off) && off > cleanNext && off <= Math.max(maxScan, off)) {
      delete job.extra_fields[k];
    }
  }
  if (job.custom_formulas && typeof job.custom_formulas === "object") {
    for (const k of Object.keys(job.custom_formulas)) {
      const rawK = k.startsWith("fg:") ? k.slice(3) : k;
      const colon = rawK.indexOf(":");
      if (colon <= 0) continue;
      const off = parseInt(rawK.slice(0, colon), 10);
      if (Number.isInteger(off) && off > cleanNext) {
        delete job.custom_formulas[k];
      }
    }
  }
  job.sheet_child_row_count = cleanNext;
}
