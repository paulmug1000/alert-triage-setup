/**
 * ============================================================================
 * RELATIONAL PULSE ALERTS — 53-TYPE MANIFEST & DUAL-KEY IDENTITY SERVICE
 * (`services/relationalAlertsIdentityService.js`)
 * ============================================================================
 * Separates alert identity from value-change detection:
 *   - `subjectKey`: canonical, rename-proof, row-shift-proof subject identity
 *     paired with `(client_id, alert_type)` in `public.pulse_alerts`.
 *   - `conditionHash`: 16-char SHA-256 of normalized compared values, flags,
 *     amounts, dates, and occurrence counts (excluding `clientName` and sheet
 *     row numbers so renames/row shifts never trigger false resurfaces).
 *   - `legacyFingerprintHash`: 16-char bridge hash from `buildAlertFingerprint`
 *     used for 1-to-1 shadow parity verification during the 21-day burn-in.
 *
 * Also declares `ALERT_TYPE_MANIFEST` covering 100% of the 56 canonical alert
 * types (8 actionable discrepancy + 8 informational AutoLog + 40 proactive)
 * verified statically by `scripts/check-stage-static-guards.mjs`.
 *
 * Strictly server-only (`AGENTS.md` Rules 13, 15).
 * ============================================================================
 */

import { createHash } from "crypto";
import { evaluateLearnedRecurringIgnore } from "../utils/matchingLearningEngine.js";
import {
  ACTIONABLE_ALERT_TYPE_ORDER,
  INFO_ALERT_TYPE_ORDER,
  PROACTIVE_TYPE_LABELS,
  KNOWN_PROACTIVE_ALERT_TYPES,
  ADMIN_ONLY_ALERT_TYPES,
  isRetiredAlertType,
} from "../utils/helpers.js";
import {
  buildAlertFingerprint,
  buildAlertFingerprintLegacy,
  normaliseArrayForFingerprint,
  normaliseForFingerprint,
} from "./alertMemory.js";
import { prepareCrmFingerprintArrays } from "./alertFingerprint.js";

if (typeof window !== "undefined") {
  throw new Error(
    "SECURITY VIOLATION: services/relationalAlertsIdentityService.js must never run in browser code."
  );
}

export const ALERTS_SHADOW_BURNIN_REQUIRED_DAYS = 21;

export const VALID_ALERTS_EXEC_MODES = Object.freeze([
  "legacy",
  "shadow",
  "relational_read",
  "relational_only",
]);

export const OPERATIONAL_ALERT_VIEWS = Object.freeze([
  "get_overdue_invoices",
  "get_stale_pipeline_jobs",
]);

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const POSITIONAL_CRM_ID_RE = /^(?:no_id|crm_row_\d+|row_\d+)$/i;
export const NON_UNIQUE_CRM_EXT_ID_RE =
  /^(?:no_id|crm_row_\d+|row_\d+|update|updated|add|added|new|create|created|delete|deleted|remove|removed|ignore|ignored|skip|skipped|sync|synced|yes|no|true|false|ok|done|pending|tbc|tbd|n\/a|na|none|null|-)$/i;

const SUBJECT_STRATEGY_BY_TYPE = Object.freeze({
  // 8 Actionable discrepancy types
  invoiceDashboardDiscr: "accounting_invoice",
  contractorsDashboardDiscr: "direct_cost_tx",
  passThroughDashboardDiscr: "direct_cost_tx",
  expenseDashboardDiscr: "direct_cost_tx",
  crmPipeDashDiscr: "crm_app_deal",
  crmPipeAppDiscr: "crm_dash_job",
  crmConfDashDiscr: "crm_app_deal",
  crmConfAppDiscr: "crm_dash_job",

  // 8 Informational AutoLog types
  invoiceStaleUnsentChanges: "stale_invoice_slot",
  retainerInvoicesCreated: "autolog_info_line",
  retainerInvoicesDeleted: "autolog_info_line",
  expenseUnreconGaps: "stale_expense_slot",
  expenseAdded: "autolog_info_line",
  crmCopiedConfChecked: "autolog_info_line",
  crmCopiedConfUnchecked: "autolog_info_line",
  crmCopiedConfDelete: "autolog_info_line",

  // 40 Proactive check types
  retainer_invoice: "retainer_invoice_due",
  retainer_credit_adjusted_invoice: "retainer_credit_adjusted_invoice",
  crm_wipe: "client_scoped_key",
  crm_sync_blocked: "client_scoped_key",
  crm_data_auto_corrected: "client_scoped_key",
  crm_override_conflict: "client_scoped_key",
  crm_override_superseded: "client_scoped_key",
  crm_override_stale: "client_scoped_key",
  revenue_mismatch: "job_single",
  direct_costs_mismatch: "job_dc_mismatch",
  pipeline_confirmed_overlap: "job_pair_overlap",
  retainer_shrink_blocked: "retainer_shrink",
  retainer_schedule_anomaly: "retainer_schedule_anomaly",
  sheet_bridge_retainer_edit: "sheet_bridge_retainer_edit",
  duplicate_confirmed_job: "duplicate_confirmed_job",
  uninvoiced_new_job: "job_single",
  uninvoiced_revenue: "job_single",
  deleted_invoice: "deleted_invoice",
  job_structure_error: "job_structure",
  deleted_expense: "deleted_expense",
  unreceived_expenses: "job_single",
  autolog_error: "client_scoped_key",
  infinite_loop: "client_scoped_key",
  stale_unrecon_gap: "stale_unrecon_gap",
  retroactive_outgoings_update: "outgoing_month",
  unmapped_pl_category: "pl_category",
  ye_journal_review: "ye_journal",
  fixed_depreciation_actuals_detected: "fixed_depreciation",
  closed_month_date_change: "job_single",
  part_paid_balance: "part_paid",
  salary_forecast_in_actual_month: "employee_month",
  external_sheet_sync_error: "client_scoped_key",
  accounting_cross_check_drift: "cross_check_period",
  unallocated_credit_note: "credit_note",
  unlinked_commission_payee: "commission_payee",
  commission_payable_on_payment: "commission_payable",
  stale_cash_recon_carryover: "cash_carryover",
  unconfigured_initial_tax_placeholder: "initial_tax",
  sub_zero_cash_dip: "cash_dip",
  tax_pot_shortfall: "tax_pot",
});

function buildManifestEntries_() {
  const entries = Object.create(null);
  const add = (alertType, category) => {
    entries[alertType] = Object.freeze({
      alertType,
      category,
      subjectStrategy: SUBJECT_STRATEGY_BY_TYPE[alertType] || "client_scoped_key",
      supportsSnooze: true,
      supportsIgnore: true,
      adminOnly: ADMIN_ONLY_ALERT_TYPES.has(alertType),
      retired: isRetiredAlertType(alertType),
    });
  };
  for (const t of ACTIONABLE_ALERT_TYPE_ORDER) add(t, "discrepancy");
  for (const t of INFO_ALERT_TYPE_ORDER) add(t, "info");
  for (const t of Object.keys(PROACTIVE_TYPE_LABELS)) add(t, "proactive");
  return Object.freeze(entries);
}

export const ALERT_TYPE_MANIFEST = buildManifestEntries_();

/**
 * Verifies 100% bidirectional parity between `ALERT_TYPE_MANIFEST` and the
 * canonical constants in `utils/helpers.js` (8 actionable + 8 info + 40 proactive = 56).
 */
export function validateAlertTypeManifestCompleteness() {
  const expected = new Set([
    ...ACTIONABLE_ALERT_TYPE_ORDER,
    ...INFO_ALERT_TYPE_ORDER,
    ...Object.keys(PROACTIVE_TYPE_LABELS),
  ]);
  const actual = new Set(Object.keys(ALERT_TYPE_MANIFEST));
  const missing = [...expected].filter((t) => !actual.has(t));
  const extra = [...actual].filter((t) => !expected.has(t));
  const missingStrategy = [...actual].filter(
    (t) => !Object.prototype.hasOwnProperty.call(SUBJECT_STRATEGY_BY_TYPE, t)
  );
  return {
    ok: missing.length === 0 && extra.length === 0 && missingStrategy.length === 0,
    totalCount: actual.size,
    expectedCount: expected.size,
    missing,
    extra,
    missingStrategy,
  };
}

function sha16_(input) {
  return createHash("sha256").update(String(input ?? "")).digest("hex").substring(0, 16);
}

function normStr_(val) {
  return String(val ?? "").replace(/^'/, "").trim().toLowerCase();
}

function normRef_(val) {
  return normStr_(val).replace(/^#/, "");
}

function asUuidOrNull_(val) {
  const s = String(val ?? "").trim();
  return UUID_RE.test(s) ? s : null;
}

function cleanYm_(val) {
  const s = String(val ?? "").trim();
  const iso = s.match(/^(\d{4})-(\d{2})/);
  if (iso) return `${iso[1]}-${iso[2]}`;
  const months = {
    jan: "01", feb: "02", mar: "03", apr: "04", may: "05", jun: "06",
    jul: "07", aug: "08", sep: "09", oct: "10", nov: "11", dec: "12",
  };
  const dmy = s.match(/^(\d{1,2})[-/\s]([A-Za-z]{3})[-/\s](\d{2,4})$/);
  if (dmy) {
    const mm = months[dmy[2].toLowerCase()];
    const yy = dmy[3].length === 2 ? `20${dmy[3]}` : dmy[3];
    if (mm) return `${yy}-${mm}`;
  }
  const my = s.match(/^([A-Za-z]{3})[\s\-]*(\d{2,4})$/);
  if (my) {
    const mm = months[my[1].toLowerCase()];
    const yy = my[2].length === 2 ? `20${my[2]}` : my[2];
    if (mm) return `${yy}-${mm}`;
  }
  return "";
}

function stripClientNameSegment_(rawKey, clientName) {
  const keyStr = String(rawKey ?? "").trim();
  if (!keyStr) return "";
  const cName = String(clientName ?? "").trim();
  if (!cName) return keyStr;
  const escaped = cName.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  const re = new RegExp(`\\|${escaped}(?=\\||$)`, "i");
  return keyStr.replace(re, "");
}

function parseSnapshotObj_(alert) {
  if (!alert || typeof alert !== "object") return {};
  if (alert.dataSnapshot && typeof alert.dataSnapshot === "string") {
    try {
      const parsed = JSON.parse(alert.dataSnapshot);
      return parsed && typeof parsed === "object" ? { ...parsed, ...alert } : alert;
    } catch {
      return alert;
    }
  }
  if (alert.dataSnapshot && typeof alert.dataSnapshot === "object") {
    return { ...alert.dataSnapshot, ...alert };
  }
  return alert;
}

export function normalizeCanonicalAlertCategory(rawCat) {
  const c = String(rawCat || "").trim().toLowerCase();
  if (c === "proactive") return "proactive";
  if (c === "info" || c === "informational") return "info";
  if (c === "discrepancy" || c === "actionable") return "discrepancy";
  return "";
}

export function resolveCanonicalAlertTypeAndCategory(alert, alertTypeOverride = "", categoryOverride = "") {
  const raw = String(
    alertTypeOverride ||
    alert?.flagType ||
    alert?.alertType ||
    alert?.type ||
    ""
  ).trim();

  let alertType = raw;
  if (raw === "invoice") alertType = "invoiceDashboardDiscr";
  else if (raw === "expense") {
    alertType = alert?.expenseCategoryType === "passthrough"
      ? "passThroughDashboardDiscr"
      : "contractorsDashboardDiscr";
  } else if (raw === "crm") {
    const m = String(alert?.mode || "Pipeline").toLowerCase();
    alertType = m === "confirmed" ? "crmConfAppDiscr" : "crmPipeAppDiscr";
  }

  const manifest = Object.prototype.hasOwnProperty.call(ALERT_TYPE_MANIFEST, alertType)
    ? ALERT_TYPE_MANIFEST[alertType]
    : null;

  let category =
    normalizeCanonicalAlertCategory(categoryOverride) ||
    normalizeCanonicalAlertCategory(manifest?.category) ||
    normalizeCanonicalAlertCategory(alert?.category) ||
    "";
  if (!category) {
    if (KNOWN_PROACTIVE_ALERT_TYPES.has(alertType) || alert?.isProactive) category = "proactive";
    else if (INFO_ALERT_TYPE_ORDER.includes(alertType) || alert?.isNoAction) category = "info";
    else category = "discrepancy";
  }
  return { alertType, category };
}

function resolveEntityFks_(src, entityLookups = null, alertType = "") {
  const em = src.entityMeta || {};
  const meta = src.metadata || {};

  const fks = {
    job_id: asUuidOrNull_(em.jobId || meta.jobId || meta.jobUuid || src.jobId || src.jobUuid),
    secondary_job_id: asUuidOrNull_(em.secondaryJobId || meta.secondaryJobId || meta.pipelineJobId || meta.pipelineJobUuid || src.secondaryJobId || src.pipelineJobId || src.pipelineJobUuid),
    job_invoice_id: asUuidOrNull_(em.jobInvoiceId || meta.jobInvoiceId || meta.invoiceUuid || src.jobInvoiceId || src.invoiceUuid),
    job_expense_id: asUuidOrNull_(em.jobExpenseId || meta.jobExpenseId || meta.expenseUuid || src.jobExpenseId || src.expenseUuid),
    retainer_series_id: asUuidOrNull_(em.retainerSeriesId || meta.retainerSeriesId || src.retainerSeriesId),
    retainer_period_id: asUuidOrNull_(em.retainerPeriodId || meta.retainerPeriodId || src.retainerPeriodId),
    outgoing_item_id: asUuidOrNull_(em.outgoingItemId || meta.outgoingItemId || meta.outgoingItemUuid || src.outgoingItemId || src.outgoingItemUuid),
    contractor_entry_id: asUuidOrNull_(em.contractorEntryId || meta.contractorEntryId || src.contractorEntryId),
    employee_id: asUuidOrNull_(em.employeeId || meta.employeeId || meta.employeeUuid || src.employeeId || src.employeeUuid),
    accounting_invoice_id: asUuidOrNull_(
      em.accountingInvoiceId ||
      meta.accountingInvoiceId ||
      src.accountingInvoiceId ||
      (em.entityType === "accounting_invoice" || em.domain === "inv" ? em.accountingId : null)
    ),
    accounting_direct_cost_id: asUuidOrNull_(
      em.accountingDirectCostId ||
      (em.entityType === "accounting_direct_cost" || em.domain === "dir" ? em.accountingId : null)
    ),
    crm_deal_id: asUuidOrNull_(em.crmDealId || meta.crmDealId || src.crmDealId),
    period_ym: cleanYm_(em.periodYm || meta.periodYm || meta.ym || meta.monthLabel || src.periodYm || src.ym || src.monthLabel || src.month || ""),
  };

  if (!entityLookups || typeof entityLookups !== "object") {
    return fks;
  }

  // Fallback FK resolution from preloaded per-client entity lookup maps
  const invNo = normRef_(
    src.summary?.invoiceNo ||
    src.invoiceNo ||
    src.invoiceRef ||
    src.creditNoteNumber ||
    meta.invoiceNo ||
    meta.invoiceRef ||
    meta.creditNoteNumber ||
    (src.type === "invoice" || src.sheetName === "InvComp" ? src.data?.accounting?.[5] : "")
  );
  if (!fks.accounting_invoice_id && invNo && entityLookups.accInvByNumber instanceof Map) {
    fks.accounting_invoice_id = asUuidOrNull_(entityLookups.accInvByNumber.get(invNo));
  }
  if (!fks.job_invoice_id && invNo && entityLookups.jobInvByRef instanceof Map) {
    fks.job_invoice_id = asUuidOrNull_(entityLookups.jobInvByRef.get(invNo));
  }

  const txId = normRef_(
    src.summary?.transactionId ||
    src.summary?.appId ||
    src.appId ||
    meta.appId ||
    (src.type === "expense" || src.sheetName === "DirComp" ? src.data?.accounting?.[6] : "")
  );
  if (!fks.accounting_direct_cost_id && txId && entityLookups.accDirByExtId instanceof Map) {
    fks.accounting_direct_cost_id = asUuidOrNull_(entityLookups.accDirByExtId.get(txId));
  }
  if (!fks.job_expense_id && txId && entityLookups.jobExpByExtId instanceof Map) {
    fks.job_expense_id = asUuidOrNull_(entityLookups.jobExpByExtId.get(txId));
  }
  if (!fks.contractor_entry_id && txId && entityLookups.contrByExtId instanceof Map) {
    fks.contractor_entry_id = asUuidOrNull_(entityLookups.contrByExtId.get(txId));
  }

  const isCrmDash = alertType === "crmPipeDashDiscr" || alertType === "crmConfDashDiscr";
  const isCrmApp = alertType === "crmPipeAppDiscr" || alertType === "crmConfAppDiscr";
  const tabName = normStr_(
    src.mode ||
    meta.tabName ||
    src.tabName ||
    src.tab ||
    (alertType.includes("Pipe") ? "pipeline" : "confirmed")
  );
  const tabKey = tabName === "pipeline" ? "pipeline" : "confirmed";
  const projCode = normStr_(
    isCrmApp
      ? (src.data?.sheetData?.[2] || meta.projectCode || src.projectCode || "")
      : isCrmDash
        ? (src.data?.sheetData?.[0] || meta.projectCode || src.projectCode || "")
        : (meta.projectCode || src.projectCode || "")
  );
  const custName = normStr_(
    isCrmApp
      ? (src.data?.sheetData?.[0] || src.crmEndClient || meta.jobClient || meta.endClientName || src.endClientName || src.client || "")
      : isCrmDash
        ? (src.data?.sheetData?.[1] || src.crmEndClient || meta.jobClient || meta.endClientName || src.endClientName || src.client || "")
        : (meta.jobClient || meta.endClientName || src.endClientName || src.client || "")
  );
  const jobName = normStr_(
    isCrmApp
      ? (src.data?.sheetData?.[1] || src.crmJobName || meta.jobName || src.jobName || "")
      : isCrmDash
        ? (src.data?.sheetData?.[2] || src.crmJobName || meta.jobName || src.jobName || "")
        : (meta.jobName || src.jobName || "")
  );
  const startRaw = isCrmApp || isCrmDash
    ? (src.data?.sheetData?.[5] || src.crmFields?.startDate?.dashboard || meta.startDate || src.startDate || "")
    : (meta.startDate || src.startDate || "");
  const startNorm = normaliseForFingerprint(String(startRaw || ""));

  // Disambiguated lookup order: name+start -> unambiguous name -> unambiguous code -> row
  if (!fks.job_id && entityLookups.jobByNameAndStart instanceof Map && custName && jobName && startNorm) {
    fks.job_id = asUuidOrNull_(entityLookups.jobByNameAndStart.get(`${tabKey}|${custName}|${jobName}|${startNorm}`));
  }
  if (!fks.job_id && entityLookups.jobByName instanceof Map && custName && jobName) {
    fks.job_id = asUuidOrNull_(entityLookups.jobByName.get(`${tabKey}|${custName}|${jobName}`));
  }
  if (!fks.job_id && entityLookups.jobByCode instanceof Map && projCode) {
    fks.job_id = asUuidOrNull_(entityLookups.jobByCode.get(`${tabKey}|${projCode}`));
  }
  const rowMatchesAlertIdentity_ = (rowMeta) => {
    if (!rowMeta || !rowMeta.id) return false;
    if (custName || jobName) {
      if (custName && rowMeta.cust !== custName) return false;
      if (jobName && rowMeta.name !== jobName) return false;
      return true;
    }
    if (projCode) return rowMeta.code === projCode;
    return true;
  };

  if (!fks.job_id) {
    const rowNum = Number(meta.confirmedRow || meta.rowNum || src.confirmedRow || src.rowNum || 0);
    if (Number.isInteger(rowNum) && rowNum >= 2) {
      if (entityLookups.jobMetaByRow instanceof Map) {
        const rowMeta = entityLookups.jobMetaByRow.get(`${tabKey}|${rowNum}`);
        if (rowMatchesAlertIdentity_(rowMeta)) {
          fks.job_id = asUuidOrNull_(rowMeta.id);
        }
      } else if (entityLookups.jobByRow instanceof Map && !(custName && jobName)) {
        fks.job_id = asUuidOrNull_(entityLookups.jobByRow.get(`${tabKey}|${rowNum}`));
      }
    }
  }

  if (!fks.secondary_job_id && alertType === "pipeline_confirmed_overlap") {
    if (entityLookups.jobByCode instanceof Map && projCode) {
      fks.secondary_job_id = asUuidOrNull_(entityLookups.jobByCode.get(`pipeline|${projCode}`));
    }
    if (!fks.secondary_job_id && entityLookups.jobByName instanceof Map && custName && jobName) {
      fks.secondary_job_id = asUuidOrNull_(entityLookups.jobByName.get(`pipeline|${custName}|${jobName}`));
    }
  }
  if (!fks.secondary_job_id) {
    const pRow = Number(meta.pipelineRow || src.pipelineRow || 0);
    if (Number.isInteger(pRow) && pRow >= 2) {
      if (entityLookups.jobMetaByRow instanceof Map) {
        const pMeta = entityLookups.jobMetaByRow.get(`pipeline|${pRow}`);
        const pMatches =
          pMeta &&
          pMeta.id &&
          ((projCode && pMeta.code === projCode) || rowMatchesAlertIdentity_(pMeta));
        if (pMatches) {
          fks.secondary_job_id = asUuidOrNull_(pMeta.id);
        }
      } else if (entityLookups.jobByRow instanceof Map && !(custName && jobName)) {
        fks.secondary_job_id = asUuidOrNull_(entityLookups.jobByRow.get(`pipeline|${pRow}`));
      }
    }
  }

  if (!fks.employee_id && entityLookups.empByName instanceof Map) {
    const empName = normStr_(meta.employeeName || src.employeeName || "");
    if (empName) {
      fks.employee_id = asUuidOrNull_(entityLookups.empByName.get(empName));
    }
  }

  if (!fks.outgoing_item_id && entityLookups.outgByName instanceof Map) {
    const outgName = normStr_(meta.categoryName || meta.contractorName || src.categoryName || src.contractorName || "");
    if (outgName) {
      fks.outgoing_item_id = asUuidOrNull_(entityLookups.outgByName.get(outgName));
    }
  }

  if (!fks.crm_deal_id && entityLookups.crmByExtId instanceof Map) {
    const crmExt = normStr_(meta.crmDealExternalId || src.crmDealExternalId || (isCrmDash ? em.entityKey : "") || "");
    if (crmExt && !NON_UNIQUE_CRM_EXT_ID_RE.test(crmExt)) {
      fks.crm_deal_id = asUuidOrNull_(entityLookups.crmByExtId.get(crmExt));
    }
  }

  return fks;
}

function buildConditionHash_(src, alertType, category) {
  const parts = [alertType, category];
  if (src.data && typeof src.data === "object") {
    const crmFp = prepareCrmFingerprintArrays(src, alertType);
    if (Array.isArray(src.data.accounting)) {
      parts.push(JSON.stringify(normaliseArrayForFingerprint(src.data.accounting)));
    }
    if (Array.isArray(src.data.confirmed)) {
      parts.push(JSON.stringify(normaliseArrayForFingerprint(src.data.confirmed)));
    }
    if (crmFp) {
      if (Array.isArray(crmFp.crmData)) parts.push(JSON.stringify(normaliseArrayForFingerprint(crmFp.crmData)));
      if (Array.isArray(crmFp.sheetData)) parts.push(JSON.stringify(normaliseArrayForFingerprint(crmFp.sheetData)));
      if (Array.isArray(crmFp.flags)) parts.push(JSON.stringify(normaliseArrayForFingerprint(crmFp.flags)));
      if (Array.isArray(crmFp.unmappedEntries)) parts.push(JSON.stringify(crmFp.unmappedEntries));
    } else {
      if (Array.isArray(src.data.crmData)) parts.push(JSON.stringify(normaliseArrayForFingerprint(src.data.crmData)));
      if (Array.isArray(src.data.sheetData)) parts.push(JSON.stringify(normaliseArrayForFingerprint(src.data.sheetData)));
      if (Array.isArray(src.data.flags)) parts.push(JSON.stringify(normaliseArrayForFingerprint(src.data.flags)));
      if (src.data.unmappedCrmFields && typeof src.data.unmappedCrmFields === "object") {
        const sorted = Object.entries(src.data.unmappedCrmFields)
          .filter(([, v]) => String(v ?? "").trim() !== "")
          .sort(([a], [b]) => a.localeCompare(b));
        if (sorted.length > 0) parts.push(JSON.stringify(sorted));
      }
    }
  }

  if (category === "proactive") {
    const meta = src.metadata || {};
    const figures = {
      rev: normaliseForFingerprint(String(src.revenue ?? meta.revenue ?? "")),
      inv: normaliseForFingerprint(String(src.totalInvoiced ?? meta.totalInvoiced ?? "")),
      budget: normaliseForFingerprint(String(src.billableBudget ?? meta.billableBudget ?? "")),
      dc: normaliseForFingerprint(String(src.directCosts ?? meta.directCosts ?? "")),
      exp: normaliseForFingerprint(String(src.totalExpenses ?? meta.totalExpenses ?? "")),
      uninv: normaliseForFingerprint(String(src.uninvoicedAmount ?? meta.uninvoicedAmount ?? "")),
      unrec: normaliseForFingerprint(String(src.unreceivedAmount ?? meta.unreceivedAmount ?? "")),
      amt: normaliseForFingerprint(String(src.amount ?? meta.amount ?? src.amountDue ?? meta.amountDue ?? "")),
      ph: String(meta.placeholderCount ?? src.placeholderCount ?? ""),
      occ: String(src.occurrenceCount ?? meta.occurrenceCount ?? ""),
      ts: String(src.timestamp ?? meta.timestamp ?? ""),
      expDate: normaliseForFingerprint(String(src.expectedByDate ?? meta.expectedByDate ?? "")),
      endDate: normaliseForFingerprint(String(src.endDate ?? meta.endDate ?? "")),
      detail: String(src.detail || "").slice(0, 240),
    };
    parts.push(JSON.stringify(figures));
    if (alertType === "closed_month_date_change") {
      parts.push(
        JSON.stringify({
          appliedStartDate: String(meta.appliedStartDate ?? src.appliedStartDate ?? ""),
          appliedEndDate: String(meta.appliedEndDate ?? src.appliedEndDate ?? ""),
          reconciledThroughYm: String(meta.reconciledThroughYm ?? src.reconciledThroughYm ?? ""),
          totalRevenue: normaliseForFingerprint(String(meta.totalRevenue ?? src.totalRevenue ?? "")),
          totalDirectCosts: normaliseForFingerprint(String(meta.totalDirectCosts ?? src.totalDirectCosts ?? "")),
        })
      );
    }
  } else if (category === "info") {
    parts.push(String(src.timestamp || ""));
    parts.push(String(src.summary || src.alertSummary || ""));
    parts.push(String(src.pushCount ?? ""));
  }

  return sha16_(parts.join("|"));
}

function buildSubjectKey_(src, alertType, category, fks, effectiveClientName, entityLookups = null) {
  const meta = src.metadata || {};
  const em = src.entityMeta || {};
  const summaryText = typeof src.summary === "string"
    ? src.summary
    : String(src.summary?.summary || src.alertSummary || "");

  switch (SUBJECT_STRATEGY_BY_TYPE[alertType]) {
    case "accounting_invoice": {
      if (fks.accounting_invoice_id) return `acc_inv:${fks.accounting_invoice_id}`;
      const invNo = normRef_(src.summary?.invoiceNo || src.data?.accounting?.[5] || src.data?.confirmed?.[0] || "");
      if (invNo) return `acc_inv_no:${invNo}`;
      const invMatch = summaryText.match(/invoice\s+#?(\S+)/i);
      if (invMatch) return `acc_inv_no:${normRef_(invMatch[1])}`;
      return `acc_inv_hash:${sha16_(buildAlertFingerprintLegacy(src))}`;
    }

    case "direct_cost_tx": {
      const txId = normRef_(
        src.summary?.transactionId ||
        src.summary?.appId ||
        src.data?.accounting?.[6] ||
        src.data?.confirmed?.[0] ||
        ""
      );
      if (txId && txId !== "no_id") return `dir_tx:${txId}`;
      if (em.entityKey && !POSITIONAL_CRM_ID_RE.test(normStr_(em.entityKey))) {
        return `dir_tx:${normRef_(em.entityKey)}`;
      }
      if (fks.accounting_direct_cost_id) return `dir_id:${fks.accounting_direct_cost_id}`;
      const fallbackDesc = normStr_(src.data?.accounting?.[1] || summaryText);
      const fallbackDate = normaliseForFingerprint(String(src.data?.accounting?.[0] || ""));
      const fallbackAmt = normaliseForFingerprint(String(src.data?.accounting?.[2] || ""));
      return `dir_fallback:${sha16_(`${fallbackDate}|${fallbackAmt}|${fallbackDesc}`)}`;
    }

    case "crm_app_deal": {
      // crmPipeDashDiscr / crmConfDashDiscr (app_vs_pulse — 1 row per CRM deal)
      const mode = alertType.includes("Conf") ? "conf" : "pipe";
      const extFromLookup =
        fks.crm_deal_id && entityLookups?.crmExtByDealId instanceof Map
          ? entityLookups.crmExtByDealId.get(fks.crm_deal_id)
          : "";
      const extId = normStr_(meta.crmDealExternalId || src.crmDealExternalId || extFromLookup || "");
      if (extId && !NON_UNIQUE_CRM_EXT_ID_RE.test(extId)) return `crm_ext:${mode}:${extId}`;
      if (fks.crm_deal_id) return `crm_deal_id:${mode}:${fks.crm_deal_id}`;
      const comp = normStr_(src.data?.crmData?.[0] || src.crmEndClient || src.data?.sheetData?.[1] || "");
      const deal = normStr_(src.data?.crmData?.[1] || src.crmJobName || src.data?.sheetData?.[2] || "");
      const code = normStr_(src.data?.crmData?.[2] || src.data?.sheetData?.[0] || "");
      if (comp || deal || code) return `crm_deal:${mode}:${sha16_(`${code}|${comp}|${deal}`)}`;
      return `crm_app_hash:${mode}:${sha16_(summaryText || String(src.fingerprintHash || ""))}`;
    }

    case "crm_dash_job": {
      // crmPipeAppDiscr / crmConfAppDiscr (pulse_vs_app — 1 row per Pulse job)
      const mode = alertType.includes("Conf") ? "conf" : "pipe";
      if (fks.job_id) return `job_crm:${mode}:${fks.job_id}`;
      const cust = normStr_(src.data?.sheetData?.[0] || src.crmEndClient || src.data?.crmData?.[1] || "");
      const job = normStr_(src.data?.sheetData?.[1] || src.crmJobName || src.data?.crmData?.[2] || "");
      const code = normStr_(src.data?.sheetData?.[2] || src.data?.crmData?.[0] || meta.projectCode || src.projectCode || "");
      const start = normaliseForFingerprint(
        String(src.data?.sheetData?.[5] || src.crmFields?.startDate?.dashboard || "")
      );
      if (cust || job || code) return `job_crm_name:${mode}:${sha16_(`${code}|${cust}|${job}|${start}`)}`;
      return `job_crm_hash:${mode}:${sha16_(summaryText || String(src.fingerprintHash || ""))}`;
    }

    case "stale_invoice_slot": {
      if (fks.job_invoice_id) return `stale_inv:${fks.job_invoice_id}`;
      if (fks.job_id) {
        const slotM = summaryText.match(/slot\s*(\d+)/i);
        return `stale_inv:${fks.job_id}:slot:${slotM ? slotM[1] : "0"}`;
      }
      const cleaned = stripClientNameSegment_(src.alertKey || summaryText, effectiveClientName);
      return `stale_inv_key:${sha16_(cleaned)}`;
    }

    case "stale_expense_slot": {
      if (fks.job_expense_id) return `stale_exp:${fks.job_expense_id}`;
      if (fks.contractor_entry_id) return `stale_exp:${fks.contractor_entry_id}`;
      if (fks.outgoing_item_id && fks.period_ym) {
        return `stale_exp:${fks.outgoing_item_id}:${fks.period_ym}`;
      }
      const cleaned = stripClientNameSegment_(src.alertKey || summaryText, effectiveClientName);
      return `stale_exp_key:${sha16_(cleaned)}`;
    }

    case "autolog_info_line": {
      const ts = String(src.timestamp || "").trim();
      return `autolog_info:${sha16_(`${ts}|${summaryText}`)}`;
    }

    case "job_single": {
      if (
        (alertType === "unreceived_expenses" || alertType === "uninvoiced_revenue" || alertType === "revenue_mismatch") &&
        (fks.retainer_period_id || meta.isFixedRetainerPeriod || src.isFixedRetainerPeriod)
      ) {
        const pKey = fks.retainer_period_id || fks.period_ym || normStr_(meta.periodYm || src.periodYm || meta.periodLabel || src.periodLabel || "p0");
        if (fks.job_id) return `job_period:${fks.job_id}:${pKey}`;
      }
      if (fks.job_id) return `job:${fks.job_id}`;
      const sk = normStr_(src.stableJobKey || meta.stableJobKey || "");
      if (sk) return `job_key:${sha16_(sk)}`;
      return `job_key:${sha16_(stripClientNameSegment_(src.legacyAlertKey || src.alertKey || summaryText, effectiveClientName))}`;
    }

    case "job_dc_mismatch": {
      const tab = normStr_(meta.tabName || src.tabName || src.tab || "confirmed");
      const suffix = fks.retainer_period_id || normStr_(meta.periodLabel || src.periodLabel || meta.rowSuffix || src.rowSuffix || "job");
      if (fks.job_id) return `dc_mismatch:${fks.job_id}:${tab}:${suffix}`;
      return `dc_mismatch_key:${sha16_(stripClientNameSegment_(src.legacyAlertKey || src.alertKey || summaryText, effectiveClientName))}`;
    }

    case "retainer_invoice_due": {
      const expDate = normaliseForFingerprint(
        String(meta.expectedDate || src.expectedDate || meta.expectedByDate || src.expectedByDate || "")
      );
      if (fks.retainer_series_id) return `retainer_inv:${fks.retainer_series_id}:${expDate || "due"}`;
      if (fks.job_id) return `retainer_inv:${fks.job_id}:${expDate || "due"}`;
      return `retainer_inv_key:${sha16_(stripClientNameSegment_(src.alertKey || summaryText, effectiveClientName))}`;
    }

    case "retainer_shrink": {
      const off = String(meta.childOffset ?? src.childOffset ?? meta.childRowNum ?? src.childRowNum ?? "0");
      if (fks.job_id) return `retainer_shrink:${fks.job_id}:${off}`;
      return `retainer_shrink_key:${sha16_(stripClientNameSegment_(src.legacyAlertKey || src.alertKey || summaryText, effectiveClientName))}`;
    }

    case "retainer_schedule_anomaly": {
      const subKind = normStr_(meta.anomalyKind || src.anomalyKind || "schedule");
      const invRef = normRef_(meta.invoiceRef || src.invoiceRef || "");
      const ym = fks.period_ym || normStr_(meta.periodYm || src.periodYm || "");
      if (fks.job_id) {
        if (subKind === "full_month_date_shift" && invRef) return `retainer_sched:${fks.job_id}:${subKind}:${invRef}`;
        if (subKind === "duplicate_month_invoices" && ym) return `retainer_sched:${fks.job_id}:${subKind}:${ym}`;
        return `retainer_sched:${fks.job_id}:${subKind}`;
      }
      return `retainer_sched_key:${sha16_(stripClientNameSegment_(src.legacyAlertKey || src.alertKey || summaryText, effectiveClientName))}`;
    }

    case "retainer_credit_adjusted_invoice": {
      const invRef = normRef_(meta.invoiceRef || src.invoiceRef || "");
      if (fks.job_invoice_id) return `ret_credit_inv:${fks.job_invoice_id}`;
      if (fks.job_id && invRef) return `ret_credit_inv:${fks.job_id}:${invRef}`;
      return `ret_credit_inv_key:${sha16_(stripClientNameSegment_(src.legacyAlertKey || src.alertKey || summaryText, effectiveClientName))}`;
    }

    case "sheet_bridge_retainer_edit": {
      const invRef = normRef_(meta.invoiceRef || src.invoiceRef || "");
      const off = String(meta.rowOffset ?? src.rowOffset ?? "0");
      if (fks.job_id) return `bridge_ret_edit:${fks.job_id}:${invRef || off}`;
      return `bridge_ret_edit_key:${sha16_(stripClientNameSegment_(src.legacyAlertKey || src.alertKey || summaryText, effectiveClientName))}`;
    }

    case "duplicate_confirmed_job": {
      const dupSig = normStr_(meta.duplicateSignature || src.duplicateSignature || "");
      if (dupSig) return `dup_conf_job:${sha16_(dupSig)}`;
      return `dup_conf_job_key:${sha16_(stripClientNameSegment_(src.legacyAlertKey || src.alertKey || summaryText, effectiveClientName))}`;
    }

    case "job_pair_overlap": {
      if (fks.job_id && fks.secondary_job_id) {
        return `overlap:${fks.job_id}:${fks.secondary_job_id}`;
      }
      return `overlap_key:${sha16_(stripClientNameSegment_(src.legacyAlertKey || src.alertKey || summaryText, effectiveClientName))}`;
    }

    case "deleted_invoice": {
      if (fks.job_invoice_id) return `del_inv:${fks.job_invoice_id}`;
      const invRef = normRef_(meta.invoiceNo || src.invoiceNo || meta.invoiceRef || src.invoiceRef || "");
      if (fks.job_id && invRef) return `del_inv:${fks.job_id}:${invRef}`;
      if (invRef) return `del_inv_ref:${invRef}`;
      return `del_inv_key:${sha16_(stripClientNameSegment_(src.alertKey || summaryText, effectiveClientName))}`;
    }

    case "deleted_expense": {
      if (fks.job_expense_id) return `del_exp:${fks.job_expense_id}`;
      if (fks.contractor_entry_id) return `del_exp:${fks.contractor_entry_id}`;
      const appId = normRef_(meta.appId || src.appId || "");
      if (fks.outgoing_item_id && appId) return `del_exp:${fks.outgoing_item_id}:${appId}`;
      if (fks.job_id && appId) return `del_exp:${fks.job_id}:${appId}`;
      if (appId) return `del_exp_id:${appId}`;
      return `del_exp_key:${sha16_(stripClientNameSegment_(src.alertKey || summaryText, effectiveClientName))}`;
    }

    case "job_structure": {
      const subKind = normStr_(meta.issueType || src.issueType || meta.subType || src.subType || "struct");
      if (fks.job_id) return `job_struct:${fks.job_id}:${subKind}`;
      return `job_struct_key:${sha16_(stripClientNameSegment_(src.legacyAlertKey || src.alertKey || summaryText, effectiveClientName))}`;
    }

    case "stale_unrecon_gap": {
      if (fks.job_expense_id) return `unrecon_gap:${fks.job_expense_id}`;
      if (fks.contractor_entry_id) return `unrecon_gap:${fks.contractor_entry_id}`;
      const appId = normRef_(meta.appId || src.appId || src.stableJobKey || "");
      if (appId) return `unrecon_gap:${appId}`;
      return `unrecon_gap_key:${sha16_(stripClientNameSegment_(src.legacyAlertKey || src.alertKey || summaryText, effectiveClientName))}`;
    }

    case "part_paid": {
      const kind = normStr_(meta.kind || meta.itemType || src.kind || src.itemType || (String(src.alertKey || "").includes("|expense|") ? "expense" : "invoice"));
      const entityId = fks.job_invoice_id || fks.job_expense_id || fks.contractor_entry_id || fks.accounting_invoice_id || fks.accounting_direct_cost_id;
      if (entityId) return `part_paid:${kind}:${entityId}`;
      const ref = normRef_(meta.invoiceNo || src.invoiceNo || meta.invoiceRef || src.invoiceRef || meta.rawRef || src.rawRef || meta.appId || src.appId || "");
      if (ref) return `part_paid:${kind}:${ref}`;
      return `part_paid_key:${sha16_(stripClientNameSegment_(src.legacyAlertKey || src.alertKey || summaryText, effectiveClientName))}`;
    }

    case "credit_note": {
      if (fks.accounting_invoice_id) return `credit_note:${fks.accounting_invoice_id}`;
      const stripped = stripClientNameSegment_(src.alertKey || "", effectiveClientName);
      return stripped ? `credit_note:${sha16_(stripped)}` : `credit_note:${sha16_(summaryText)}`;
    }

    case "employee_month": {
      const ym = fks.period_ym || normStr_(meta.monthLabel || src.monthLabel || "");
      if (fks.employee_id && ym) return `emp_ym:${fks.employee_id}:${ym}`;
      if (fks.employee_id) return `emp_ym:${fks.employee_id}:all`;
      return `emp_ym_key:${sha16_(stripClientNameSegment_(src.legacyAlertKey || src.alertKey || summaryText, effectiveClientName))}`;
    }

    case "outgoing_month": {
      const ym = fks.period_ym || normStr_(meta.monthLabel || src.monthLabel || "");
      if (fks.outgoing_item_id && ym) return `retro_outg:${fks.outgoing_item_id}:${ym}`;
      return `retro_outg_key:${sha16_(stripClientNameSegment_(src.legacyAlertKey || src.alertKey || summaryText, effectiveClientName))}`;
    }

    case "pl_category": {
      const cat = normStr_(meta.categoryName || meta.accountName || src.categoryName || "");
      if (cat) return `pl_cat:${cat}`;
      return `pl_cat_key:${sha16_(stripClientNameSegment_(src.legacyAlertKey || src.alertKey || summaryText, effectiveClientName))}`;
    }

    case "cross_check_period": {
      const ym = fks.period_ym || (String(src.alertKey || "").includes("CUMULATIVE_12M") ? "CUMULATIVE_12M" : "");
      if (ym) return `cross_check:${ym}`;
      return `cross_check_key:${sha16_(stripClientNameSegment_(src.legacyAlertKey || src.alertKey || summaryText, effectiveClientName))}`;
    }

    case "commission_payee": {
      const alias = normStr_(meta.aliasNormalized || src.aliasNormalized || meta.supplierAlias || src.supplierAlias || "");
      if (alias) return `comm_payee:${alias}`;
      return `comm_payee_key:${sha16_(stripClientNameSegment_(src.alertKey || summaryText, effectiveClientName))}`;
    }

    case "commission_payable": {
      const key = stripClientNameSegment_(src.alertKey || src.legacyAlertKey || "", effectiveClientName);
      return `comm_pay:${sha16_(key || summaryText)}`;
    }

    case "cash_carryover": {
      const targetKey = normStr_(meta.targetRowKey || src.targetRowKey || "");
      const ym = fks.period_ym || normStr_(meta.monthKey || src.monthKey || "");
      if (targetKey && ym) return `cash_carry:${targetKey}:${ym}`;
      return `cash_carry_key:${sha16_(stripClientNameSegment_(src.alertKey || summaryText, effectiveClientName))}`;
    }

    case "ye_journal": {
      const key = stripClientNameSegment_(src.alertKey || src.legacyAlertKey || "", effectiveClientName);
      return `ye_jnl:${sha16_(key || summaryText)}`;
    }

    case "fixed_depreciation": {
      const key = stripClientNameSegment_(src.alertKey || src.legacyAlertKey || "", effectiveClientName);
      return `fixed_depr:${sha16_(key || summaryText)}`;
    }

    case "initial_tax": {
      const key = stripClientNameSegment_(src.alertKey || src.legacyAlertKey || "", effectiveClientName);
      return `init_tax:${sha16_(key || summaryText)}`;
    }

    case "cash_dip": {
      return "cash_dip:client";
    }

    case "tax_pot": {
      const key = stripClientNameSegment_(src.alertKey || src.legacyAlertKey || "", effectiveClientName);
      return `tax_pot:${sha16_(key || summaryText)}`;
    }

    default: {
      const rawKey = stripClientNameSegment_(src.legacyAlertKey || src.alertKey || "", effectiveClientName);
      if (rawKey) return `key:${sha16_(rawKey)}`;
      const legFp = buildAlertFingerprintLegacy({ ...src, alertType, flagType: alertType });
      return `fp:${legFp}`;
    }
  }
}

/**
 * Derives canonical dual-key identity + typed entity FKs + legacy hash bridge
 * for any discrepancy, informational, or proactive alert object.
 */
const ENTITY_FK_COLS = [
  "job_id",
  "secondary_job_id",
  "job_invoice_id",
  "job_expense_id",
  "retainer_series_id",
  "retainer_period_id",
  "outgoing_item_id",
  "contractor_entry_id",
  "employee_id",
  "accounting_invoice_id",
  "accounting_direct_cost_id",
  "crm_deal_id",
];

function sanitizeAndRelinkEntityFks_(rawFks, src, entityLookups, alertType = "") {
  const fks = { ...rawFks };
  const staleFksCleared = [];
  const liveIds = entityLookups?.liveIds;
  if (!liveIds || typeof liveIds !== "object") {
    return { entityFks: fks, staleFksCleared };
  }

  const meta = src.metadata || {};

  // Attempt re-linking churned ingestion FKs by stable external identifier before nulling
  const isCrmDash = alertType === "crmPipeDashDiscr" || alertType === "crmConfDashDiscr";
  if (
    fks.crm_deal_id &&
    liveIds.crm_deal_id instanceof Set &&
    !liveIds.crm_deal_id.has(fks.crm_deal_id)
  ) {
    let relinked = null;
    if (entityLookups.crmByExtId instanceof Map) {
      const crmExt = normStr_(meta.crmDealExternalId || src.crmDealExternalId || (isCrmDash ? src.entityMeta?.entityKey : "") || "");
      if (crmExt && !NON_UNIQUE_CRM_EXT_ID_RE.test(crmExt)) {
        const cand = asUuidOrNull_(entityLookups.crmByExtId.get(crmExt));
        if (cand && liveIds.crm_deal_id.has(cand)) {
          relinked = cand;
        }
      }
    }
    if (!relinked && entityLookups.crmByCode instanceof Map) {
      const crmCode = normStr_(src.data?.crmData?.[2] || meta.projectCode || src.projectCode || "");
      if (crmCode) {
        const cand = asUuidOrNull_(entityLookups.crmByCode.get(crmCode));
        if (cand && liveIds.crm_deal_id.has(cand)) {
          relinked = cand;
        }
      }
    }
    if (relinked) {
      fks.crm_deal_id = relinked;
    }
  }

  if (
    fks.accounting_direct_cost_id &&
    liveIds.accounting_direct_cost_id instanceof Set &&
    !liveIds.accounting_direct_cost_id.has(fks.accounting_direct_cost_id) &&
    entityLookups.accDirByExtId instanceof Map
  ) {
    const txId = normRef_(
      src.summary?.transactionId ||
      src.summary?.appId ||
      src.appId ||
      meta.appId ||
      (src.type === "expense" || src.sheetName === "DirComp" ? src.data?.accounting?.[6] : "")
    );
    if (txId) {
      const relinked = asUuidOrNull_(entityLookups.accDirByExtId.get(txId));
      if (relinked && liveIds.accounting_direct_cost_id.has(relinked)) {
        fks.accounting_direct_cost_id = relinked;
      }
    }
  }

  if (
    fks.accounting_invoice_id &&
    liveIds.accounting_invoice_id instanceof Set &&
    !liveIds.accounting_invoice_id.has(fks.accounting_invoice_id) &&
    entityLookups.accInvByNumber instanceof Map
  ) {
    const invNo = normRef_(
      src.summary?.invoiceNo ||
      src.invoiceNo ||
      src.invoiceRef ||
      meta.invoiceNo ||
      meta.invoiceRef ||
      (src.type === "invoice" || src.sheetName === "InvComp" ? src.data?.accounting?.[5] : "")
    );
    if (invNo) {
      const relinked = asUuidOrNull_(entityLookups.accInvByNumber.get(invNo));
      if (relinked && liveIds.accounting_invoice_id.has(relinked)) {
        fks.accounting_invoice_id = relinked;
      }
    }
  }

  for (const col of ENTITY_FK_COLS) {
    const val = fks[col];
    const set = liveIds[col];
    if (val && set instanceof Set && !set.has(val)) {
      fks[col] = null;
      staleFksCleared.push(col);
    }
  }

  return { entityFks: fks, staleFksCleared };
}

export function deriveAlertSubjectAndCondition(
  alert,
  {
    clientId = null,
    clientName = "",
    alertTypeOverride = "",
    categoryOverride = "",
    entityLookups = null,
  } = {}
) {
  const src = parseSnapshotObj_(alert);
  const effectiveClientName = String(clientName || src.clientName || "").trim();
  const { alertType, category } = resolveCanonicalAlertTypeAndCategory(
    src,
    alertTypeOverride,
    categoryOverride
  );
  const rawEntityFks = resolveEntityFks_(src, entityLookups, alertType);
  // Derive subjectKey from raw historical FKs first so identity never shifts on entity deletion
  const subjectKey = buildSubjectKey_(
    src,
    alertType,
    category,
    rawEntityFks,
    effectiveClientName,
    entityLookups
  );
  const { entityFks, staleFksCleared } = sanitizeAndRelinkEntityFks_(
    rawEntityFks,
    src,
    entityLookups,
    alertType
  );
  const conditionHash = buildConditionHash_(src, alertType, category);

  const legacyAlertKey = String(src.legacyAlertKey || src.metadata?.legacyAlertKey || src.alertKey || "");
  let legacyFingerprintHash = String(src._fingerprint || src.fingerprintHash || "").trim();
  if (!legacyFingerprintHash) {
    if (category === "proactive" && src.alertKey) {
      legacyFingerprintHash = sha16_(src.alertKey);
    } else if (category === "info" && src.timestamp && (typeof src.summary === "string" || src.alertSummary)) {
      const line = typeof src.summary === "string" ? src.summary : src.alertSummary;
      legacyFingerprintHash = sha16_(`${effectiveClientName}|${alertType}|${src.timestamp}|${line}`);
    } else {
      legacyFingerprintHash = buildAlertFingerprint({
        ...src,
        clientName: effectiveClientName,
        alertType,
        flagType: src.flagType || alertType,
      });
    }
  }

  return {
    clientId: clientId || asUuidOrNull_(src.entityMeta?.clientId) || null,
    clientName: effectiveClientName,
    alertType,
    category,
    subjectKey,
    conditionHash,
    legacyFingerprintHash,
    legacyAlertKey,
    entityFks,
    staleFksCleared,
  };
}

/**
 * Builds a WeakMap-cached canonical `subjectKey` matcher so legacy proactive
 * sweeps (`triageFlagSweepRunnerService.js`) match renamed jobs/entities by
 * immutable UUID-backed subject rather than mutable job-name alertKeys.
 *
 * @param {Map<string, { clientId: string | null, lookups: any }>} [lookupsByClientLower]
 */
export function createProactiveSweepSubjectMatcher(lookupsByClientLower = new Map()) {
  const alertSubjCache = new WeakMap();
  const rowSubjCache = new WeakMap();
  const normKey = (name) => String(name || "").trim().toLowerCase();

  const normalizeJobSubject = (subjectKey) => {
    const s = String(subjectKey || "");
    const m = s.match(/^job(?:_period)?:([0-9a-f-]{36})(?::|$)/i);
    return m ? `job:${m[1].toLowerCase()}` : s;
  };

  const getAlertEntry = (clientName, alertType, alert) => {
    if (!alert || typeof alert !== "object") return { subj: "", jobId: "" };
    const cacheKey = `${normKey(clientName)}|${alertType || ""}`;
    const prev = alertSubjCache.get(alert);
    if (prev && prev.cacheKey === cacheKey) return prev;
    const ctx = lookupsByClientLower.get(normKey(clientName)) || null;
    const derived = deriveAlertSubjectAndCondition(
      { ...alert, clientName, alertType },
      {
        clientId: ctx?.clientId || null,
        clientName,
        alertTypeOverride: alertType,
        categoryOverride: "proactive",
        entityLookups: ctx?.lookups || null,
      }
    );
    const entry = {
      cacheKey,
      subj: derived.subjectKey || "",
      jobId: String(derived.entityFks?.job_id || "").trim().toLowerCase(),
    };
    alertSubjCache.set(alert, entry);
    return entry;
  };

  const getMemoryRowEntry = (row, parsedSnap = null) => {
    if (!row || typeof row !== "object") return { subj: "", jobId: "" };
    const cached = rowSubjCache.get(row);
    if (cached !== undefined) return cached;
    let snap = parsedSnap;
    if (!snap || typeof snap !== "object") {
      try {
        snap = JSON.parse(row.dataSnapshot || "{}");
      } catch {
        snap = {};
      }
    }
    const ctx = lookupsByClientLower.get(normKey(row.clientName)) || null;
    const derived = deriveAlertSubjectAndCondition(
      {
        ...snap,
        clientName: row.clientName,
        alertType: row.alertType || snap.alertType || "",
        fingerprintHash: row.fingerprintHash || "",
        alertSummary: row.alertSummary || "",
      },
      {
        clientId: ctx?.clientId || null,
        clientName: row.clientName,
        alertTypeOverride: row.alertType || "",
        categoryOverride: "proactive",
        entityLookups: ctx?.lookups || null,
      }
    );
    const entry = {
      subj: derived.subjectKey || "",
      jobId: String(derived.entityFks?.job_id || "").trim().toLowerCase(),
    };
    rowSubjCache.set(row, entry);
    return entry;
  };

  const getAlertSubject = (clientName, alertType, alert) => getAlertEntry(clientName, alertType, alert).subj;
  const getAlertJobId = (clientName, alertType, alert) => getAlertEntry(clientName, alertType, alert).jobId;
  const getMemoryRowSubject = (row, parsedSnap = null) => getMemoryRowEntry(row, parsedSnap).subj;
  const getMemoryRowJobId = (row, parsedSnap = null) => getMemoryRowEntry(row, parsedSnap).jobId;

  const collectAlertSubjectsSet = (clientName, alertType, alerts) => {
    const out = new Set();
    for (const a of Array.isArray(alerts) ? alerts : []) {
      const subj = getAlertSubject(clientName, alertType, a);
      if (subj) out.add(subj);
    }
    return out;
  };

  return {
    getAlertSubject,
    getAlertJobId,
    getMemoryRowSubject,
    getMemoryRowJobId,
    normalizeJobSubject,
    collectAlertSubjectsSet,
  };
}

/**
 * Consolidates duplicate singleton alert rows (currently `sub_zero_cash_dip`)
 * so winning handled/status state always lives on the canonical `subject_key`
 * (`cash_dip:client`) instead of remaining stranded on legacy hashed keys.
 *
 * Expects `candidates` to already be sorted by priority (`candidates[0]` wins).
 */
export function consolidateSingletonAlertCandidates({
  alertType,
  canonicalSubjectKey,
  candidates,
  nowIso,
}) {
  if (
    alertType !== "sub_zero_cash_dip" ||
    !canonicalSubjectKey ||
    !Array.isArray(candidates) ||
    candidates.length <= 1
  ) {
    return { winner: candidates?.[0] || null, extraSuperseded: [] };
  }

  const ts = nowIso || new Date().toISOString();
  const statusRank_ = (st) => {
    const s = String(st || "").toLowerCase();
    if (s === "accepted" || s === "ignored" || s === "snoozed") return 3;
    if (s === "active") return 2;
    if (s === "pending_automation") return 1;
    return 0;
  };
  const rankedCandidates = [...candidates].filter(Boolean).sort((a, b) => {
    const rDiff = statusRank_(b.status) - statusRank_(a.status);
    if (rDiff !== 0) return rDiff;
    const exactDiff = (b.subject_key === canonicalSubjectKey ? 1 : 0) - (a.subject_key === canonicalSubjectKey ? 1 : 0);
    if (exactDiff !== 0) return exactDiff;
    return (Date.parse(String(b.last_seen_at || "")) || 0) - (Date.parse(String(a.last_seen_at || "")) || 0);
  });
  const winner = rankedCandidates[0];
  const canonicalRow = candidates.find((r) => r && r.subject_key === canonicalSubjectKey) || null;
  const extraSuperseded = [];
  const supersededSet = new Set();

  let effectiveWinner = winner;
  if (winner.subject_key !== canonicalSubjectKey && canonicalRow && canonicalRow !== winner) {
    const winFirstMs = Date.parse(String(winner.first_seen_at || ""));
    const canFirstMs = Date.parse(String(canonicalRow.first_seen_at || ""));
    const earliestFirstSeen =
      Number.isFinite(winFirstMs) && Number.isFinite(canFirstMs)
        ? (winFirstMs <= canFirstMs ? winner.first_seen_at : canonicalRow.first_seen_at)
        : (winner.first_seen_at || canonicalRow.first_seen_at);

    const mergedHistory = Array.isArray(winner.history) ? [...winner.history] : [];
    mergedHistory.push({
      at: ts,
      event: "consolidated_legacy_subject_key",
      from: winner.subject_key,
      status: winner.status,
    });

    const copyFields = [
      "status",
      "condition_hash",
      "handled_condition_hash",
      "legacy_fingerprint_hash",
      "legacy_alert_key",
      "alert_summary",
      "ignore_reason",
      "previous_ignore_reason",
      "previous_ack_info",
      "review_after_date",
      "snoozed_until",
      "task_note",
      "further_notes",
      "was_accepted",
      "permanently_ignored_in_inbox",
      "actioned_at",
      "actioned_by_email",
      "actioned_by_name",
      "action_kind",
      "action_taken",
      "payload",
      "last_seen_at",
    ];
    for (const f of copyFields) {
      if (Object.prototype.hasOwnProperty.call(winner, f)) {
        canonicalRow[f] = winner[f];
      }
    }
    canonicalRow.first_seen_at = earliestFirstSeen;
    canonicalRow.auto_resolved_reason = "";
    canonicalRow.history = mergedHistory;
    canonicalRow._consolidatedDirty = true;

    winner.status = "auto_resolved";
    winner.auto_resolved_reason = `Consolidated onto canonical ${canonicalSubjectKey} row`;
    winner.last_rechecked_at = ts;
    winner.history = [
      ...(Array.isArray(winner.history) ? winner.history : []),
      { at: ts, event: "consolidated_into_canonical", status: "auto_resolved" },
    ];
    extraSuperseded.push(winner);
    supersededSet.add(winner);
    effectiveWinner = canonicalRow;
  }

  for (const dup of candidates) {
    if (!dup || dup === effectiveWinner || dup.subject_key === canonicalSubjectKey || supersededSet.has(dup)) {
      continue;
    }
    if (dup.status !== "auto_resolved" && dup.status !== "snoozed_resolved") {
      dup.status = "auto_resolved";
      dup.auto_resolved_reason = `Consolidated onto canonical ${canonicalSubjectKey} row`;
      dup.last_rechecked_at = ts;
      dup.history = [
        ...(Array.isArray(dup.history) ? dup.history : []),
        { at: ts, event: "consolidated_into_canonical", status: "auto_resolved" },
      ];
      extraSuperseded.push(dup);
      supersededSet.add(dup);
    }
  }

  return { winner: effectiveWinner, extraSuperseded };
}

export function collectSupersededNewJobKeys(sweepItems, { clientId, clientName, entityLookups }, existingRows = []) {
  const revenueJobIds = new Set();
  const retainerInvoiceJobIds = new Set();
  const datedRe = /\|(?:dates|period):/i;
  const baseKeyOf_ = (sk, ec, jn) => {
    const cleanSk = String(sk || "").trim().toLowerCase();
    if (cleanSk) return cleanSk.replace(/\|(?:dates|period):.*$/i, "").trim();
    const e = String(ec || "").trim().toLowerCase();
    const j = String(jn || "").trim().toLowerCase();
    return e && j ? `${e}|${j}` : "";
  };
  const recordKey_ = (target, { alertType, jobId, seriesId, sk, ec, jn }) => {
    if (jobId) target.add(jobId);
    if (seriesId) target.add(`series:${String(seriesId).trim().toLowerCase()}`);
    if (sk) target.add(`sk:${String(sk).trim().toLowerCase()}`);
    if (alertType === "retainer_invoice" || !datedRe.test(String(sk || ""))) {
      const base = baseKeyOf_(sk, ec, jn);
      if (base) target.add(`base:${base}`);
    }
  };
  for (const item of sweepItems || []) {
    if (item?.alertType !== "uninvoiced_revenue" && item?.alertType !== "retainer_invoice") continue;
    const target = item.alertType === "uninvoiced_revenue" ? revenueJobIds : retainerInvoiceJobIds;
    for (const a of item.alerts || []) {
      const d = deriveAlertSubjectAndCondition(a, {
        clientId,
        clientName,
        alertTypeOverride: item.alertType,
        categoryOverride: item.category,
        entityLookups,
      });
      recordKey_(target, {
        alertType: item.alertType,
        jobId: d.entityFks.job_id,
        seriesId: d.entityFks.retainer_series_id || a?.retainerSeriesId || a?.metadata?.retainerSeriesId,
        sk: a?.stableJobKey || a?.metadata?.stableJobKey,
        ec: a?.endClientName || a?.metadata?.endClientName || a?.jobClient || a?.metadata?.jobClient,
        jn: a?.jobName || a?.metadata?.jobName,
      });
    }
  }
  for (const row of existingRows || []) {
    if (!row || (row.alert_type !== "uninvoiced_revenue" && row.alert_type !== "retainer_invoice")) continue;
    if (row.status !== "active" && row.status !== "accepted" && row.status !== "snoozed") continue;
    const target = row.alert_type === "uninvoiced_revenue" ? revenueJobIds : retainerInvoiceJobIds;
    const pl = row.payload && typeof row.payload === "object" ? row.payload : {};
    const pm = pl.metadata && typeof pl.metadata === "object" ? pl.metadata : {};
    recordKey_(target, {
      alertType: row.alert_type,
      jobId: row.job_id,
      seriesId: row.retainer_series_id || pl.retainerSeriesId || pm.retainerSeriesId,
      sk: pl.stableJobKey || pm.stableJobKey,
      ec: pl.endClientName || pm.endClientName || pl.jobClient || pm.jobClient,
      jn: pl.jobName || pm.jobName,
    });
  }
  return { revenueJobIds, retainerInvoiceJobIds };
}

export function filterSupersededNewJobSweepItems(sweepItems, supersededKeys, deriveOpts) {
  const { revenueJobIds, retainerInvoiceJobIds } = supersededKeys || {};
  if (!revenueJobIds?.size && !retainerInvoiceJobIds?.size) return sweepItems;
  const hitSet_ = (set, jobId, seriesId, sk, base) =>
    Boolean(
      set?.size &&
        ((jobId && set.has(jobId)) ||
          (seriesId && set.has(`series:${String(seriesId).trim().toLowerCase()}`)) ||
          (sk && set.has(`sk:${String(sk).trim().toLowerCase()}`)) ||
          (base && set.has(`base:${base}`)))
    );
  return (sweepItems || []).map((it) => {
    if (it?.alertType !== "uninvoiced_new_job") return it;
    const filtered = (it.alerts || []).filter((a) => {
      const d = deriveAlertSubjectAndCondition(a, { ...deriveOpts, alertTypeOverride: it.alertType, categoryOverride: it.category });
      const sk = a?.stableJobKey || a?.metadata?.stableJobKey;
      const cleanSk = String(sk || "").trim().toLowerCase();
      const ec = String(a?.endClientName || a?.metadata?.endClientName || a?.jobClient || a?.metadata?.jobClient || "").trim().toLowerCase();
      const jn = String(a?.jobName || a?.metadata?.jobName || "").trim().toLowerCase();
      const base = cleanSk ? cleanSk.replace(/\|(?:dates|period):.*$/i, "").trim() : (ec && jn ? `${ec}|${jn}` : "");
      const seriesId = d.entityFks.retainer_series_id || a?.retainerSeriesId || a?.metadata?.retainerSeriesId;
      return !hitSet_(revenueJobIds, d.entityFks.job_id, seriesId, sk, base) && !hitSet_(retainerInvoiceJobIds, d.entityFks.job_id, seriesId, sk, base);
    });
    return filtered.length === (it.alerts || []).length ? it : { ...it, alerts: filtered };
  });
}

export function mapLegacyStatusToPulseAlertStatus(legacyStatus) {
  const s = String(legacyStatus || "").trim().toLowerCase();
  if (s === "cached" || s === "active") return "active";
  if (s === "task" || s === "snoozed") return "snoozed";
  if (s === "task_resolved" || s === "snoozed_resolved") return "snoozed_resolved";
  if (s === "pending_automation") return "pending_automation";
  if (s === "ignored") return "ignored";
  if (s === "accepted") return "accepted";
  if (s === "auto_resolved" || s === "superseded") return "auto_resolved";
  return "active";
}

export function mapPulseAlertStatusToLegacyStatus(pulseStatus) {
  const s = String(pulseStatus || "").trim().toLowerCase();
  if (s === "active") return "cached";
  if (s === "snoozed") return "task";
  if (s === "snoozed_resolved") return "task_resolved";
  if (s === "pending_automation") return "pending_automation";
  if (s === "ignored") return "ignored";
  if (s === "accepted") return "accepted";
  if (s === "auto_resolved") return "auto_resolved";
  return "cached";
}

export function getClientAlertsExecMode(clientRowOrCtx) {
  const raw = String(
    clientRowOrCtx?.alerts_exec_mode ||
    clientRowOrCtx?.alertsExecMode ||
    clientRowOrCtx?.metadata?.alerts_exec_mode ||
    "legacy"
  ).trim().toLowerCase();
  return VALID_ALERTS_EXEC_MODES.includes(raw) ? raw : "legacy";
}

export function resolveLearnedAutoIgnoreForNewAlert(learnedBundle, derived, snapshotClean, initialStatus, nowIso) {
  if (
    learnedBundle?.enabled &&
    (initialStatus === "active" || initialStatus === "pending_automation") &&
    (derived?.alertType === "crmPipeAppDiscr" ||
      derived?.alertType === "crmConfAppDiscr" ||
      derived?.alertType === "invoiceDashboardDiscr")
  ) {
    const ignRes = evaluateLearnedRecurringIgnore(learnedBundle, {
      ...snapshotClean,
      alertType: derived.alertType,
    });
    if (ignRes.matched && ignRes.shouldAutoIgnore) {
      const autoIgnoreReason = `[Auto-ignored by learned rule] ${ignRes.ignoreReason || "Recurring ignore rule"}`;
      return {
        initialStatus: "ignored",
        ignoreReason: autoIgnoreReason,
        historyEntry: { at: nowIso, event: "auto_ignored_learned_rule", status: "ignored", reason: autoIgnoreReason },
      };
    }
  }
  return {
    initialStatus,
    ignoreReason: "",
    historyEntry: { at: nowIso, event: "created", status: initialStatus },
  };
}
