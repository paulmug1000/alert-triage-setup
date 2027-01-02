/**
 * ============================================================================
 * PULSE PHASE 10 STAGE 3D: PURE ENTITY CRM AUTOMATOR
 * ============================================================================
 * Pure-relational replacement for `runNativeCrmSequenceDirect`:
 *   - Pipeline CRM reconciliation (`evaluateUpdateCheckedRows_` / `Right_`)
 *   - Confirmed CRM reconciliation (`PipeAndConf` / `Confirmed`)
 *   - Pipeline -> Confirmed promotion (`Project`, `Fixed Retainer`, `[VarRetainer]`)
 *   - InstantConfirmed auto-promotion (`DataChgAlert!B82 = YES`)
 *   - Shared-`repo` Instant Gap Audit (`auditInvoiceGapsOnRepo` + `auditAllOutgoingsGapsOnRepo`)
 *   - Atomic UoW commit (`repo.commit`) with live Google Sheet Bridge sync
 *
 * Architectural boundaries:
 *   - Zero `NativeGridTab`, `relationalAutomatorCore`, `jobCalcsGridSynthesizer`,
 *     `clientFormulaEngine`, or `masterFormulaEngine` imports.
 *   - Evaluates CRM comparison state via `evaluateRelationalCrmDomain` with
 *     `entityInputs: repo.buildComparisonEntityInputs()` and serializes
 *     `CRMList` / `CRMComp` config grids directly via `serializeCrmTab_`.
 * ============================================================================
 */

import { loadPureAutomatorRepo } from "./relationalAutomatorRepo.js";
import { acquireSequenceLock, persistRollingExecHistory, releaseSequenceLock } from "./sequenceLockService.js";
import { auditInvoiceGapsOnRepo } from "./pureInvoiceAutomatorService.js";
import { ensureRepoCustomerPaymentStats_ } from "./pureInvoiceAutomatorHelpers.js";
import { auditAllOutgoingsGapsOnRepo } from "./pureExpenseAutomatorService.js";
import {
  readNonNegIntOpt,
  readPosIntOpt,
  resolvePureAutomatorConfig,
} from "./pureAutomatorConfigHelpers.js";
import {
  buildCanonicalJobTabHeaderRow,
  buildPhase8PlacedJobsList_,
} from "../relationalJobsService.js";
import {
  buildBaseRawMasterTabsFromBundle,
  buildMasterComparisonSeedGridsFromBundle,
  invalidateClientRelationalMasterCache,
  preloadClientRelationalMasterBundle,
} from "../relationalMasterService.js";
import {
  buildExistingPulseJobsByCodeFromEntityInputs_,
  evaluateRelationalCrmDomain,
  serializeCrmTab_,
} from "../relationalComparisonEngine.js";
import { computeAndPersistNativeMasterComparisons, invalidateClientNativeMasterCompCache, syncMasterContextGridsToConfig } from "../nativeMasterComparisonService.js";
import { invalidateMasterEngineCache } from "../masterEngineCore.js";
import { invalidateClientActivityCache } from "../activityService.js";
import { invalidatePmaClientCache } from "../cacheService.js";
import { pullNativeCrmDeals } from "../nativeCrmPullService.js";
import { insertAutomationLogEntries } from "../nativeSyncOrchestratorService.js";
import { evaluateJobSemanticFormulasInMemory } from "../sheetBridge/sheetBridgeFormulaCompiler.js";
import {
  buildCompatRawCellsForExpense,
  buildCompatRawCellsForInvoice,
  generateAutoPlaceholderRef,
} from "../domain/jobItemsDomainService.js";
import { parseDateToExcelSerial } from "../calcEngine/jobVectors.js";
import {
  buildCrmSanitizerScriptPropUpdates,
  extractCrmSanitizerTenantConfig,
  loadClientClosedMonthsMeta,
  parseCrmSanitizerProps,
  todaySerialLondon,
} from "../crmDataSanitizer.js";
import {
  persistConnectorScriptProperties,
  sanitizeSheetCell_,
} from "../nativeConnectorUtils.js";
import {
  evaluateCrmPreCommitDuplicateAndSpikeGuard,
  snapshotEntityJobsForCrmBreaker,
} from "../crmWriteCircuitBreaker.js";
import { formatGasDate } from "../utils/sheetValueUtils.js";
import { reconcileClientCrmCommissions } from "../commissionsService.js";
import {
  markClientRelationalInputsDirty,
  recalculateClientPureRelational,
} from "../calcEngine/pureRelationalCalcEngine.js";
import { scheduleOutboundSheetBridgeSync } from "../clientSheetBridgeService.js";
import {
  DEFAULT_STALE_PUSH_DAYS,
  isPipelineJobSuppressed,
  isPlaceholderExpense,
  parseStalePushDays,
  resolveDirectCostPlaceholderVat,
  toSheetDateFormat,
} from "../../utils/helpers.js";
import {
  CRM_EXTRA_FIELD_SPECS,
  getDefaultExtraCrmRulesForBucket,
  normalizeOverrideProjectCode,
  resolveEffectiveCrmRuleList,
} from "../../utils/crmSyncPermissions.js";
import {
  loadClientCrmOverrides,
  mappedCrmARowToSnapshot_,
  persistReconciledCrmOverrides,
  reconcileCrmOverridesAgainstDeals,
  recordDeleteBlockedConflict,
} from "../crmOverridesService.js";
import {
  computeInclusiveRetainerMonths_,
  computeUpdatedRollingLog_,
  countRowsWithFlags_,
  getDiscrepancySettings_,
  isNonZeroRecharged_,
  isPlaceholderInvoice_,
  parseVariableRetainerTag_,
  safeParseDays_,
} from "../nativeInvoiceAutomatorService.js";
import {
  isJobCostingFormulaColumnFormula_,
  isOverridableJobCostingDefaultFormula_,
} from "../formulaOverrideHelper.js";
import {
  buildBlankCodePipelineCandidates_,
  findClearBlankCodePipelineMatch_,
  findColumnIndexes_,
  formatDateDdMmYyOrPass_,
  formatLogField_,
  formatNewCrmLogEntry_,
  getCrmColumnIndices_,
  getCrmFieldChanges_,
  getCrmSourceColumnPresence_,
  getSettingsToHeadersMap_,
  hasPopulatedCrmRowIdentity_,
  isJobCostingSheet_,
  resolvePipelineBlankZeroCell_,
  valuesAreDifferent_,
} from "../nativeCrmAutomatorService.js";
import { isWave10DirectCostsV2Active, resolveDirectCostsSettings } from "../calcEngine/wave10DirectCostsVersion.js";

if (typeof window !== "undefined") {
  throw new Error("SECURITY VIOLATION: services/automators/pureCrmAutomatorService.js must never run in browser code.");
}

const DEFAULT_TZ = "Europe/London";
const EPOCH_1899_MS = new Date(1899, 11, 30).getTime();
const NO_END_DATE_SERIAL = 55153;
const CRM_INVOICE_GAP_IMPACT_COLS_1BASED_ = new Set([6, 7, 9, 10, 11, 17, 20, 33, 34, 36, 38, 39, 40]);

function cloneGrid_(grid) {
  if (!Array.isArray(grid)) return [];
  return grid.map((r) => (Array.isArray(r) ? [...r] : []));
}

function parseA1_(a1Notation) {
  const m = String(a1Notation || "").trim().match(/^([A-Za-z]+)(\d+)(?::([A-Za-z]+)(\d+))?$/);
  if (!m) return null;
  const toCol = (s) => {
    let n = 0;
    for (const ch of s.toUpperCase()) n = n * 26 + (ch.charCodeAt(0) - 64);
    return n;
  };
  const c1 = toCol(m[1]);
  const r1 = parseInt(m[2], 10);
  const c2 = m[3] ? toCol(m[3]) : c1;
  const r2 = m[4] ? parseInt(m[4], 10) : r1;
  return { r1, c1, r2, c2 };
}

function makeGridAdapter_(grid) {
  return {
    valuesGrid: grid,
    getValue(r1, c1) {
      const row = grid[r1 - 1];
      return Array.isArray(row) && c1 - 1 < row.length ? (row[c1 - 1] ?? "") : "";
    },
    getValues(r1 = 1, c1 = 1, numRows = null, numCols = null) {
      const lr = numRows ?? Math.max(0, grid.length - r1 + 1);
      const maxC = numCols ?? grid.reduce((mx, r) => Math.max(mx, Array.isArray(r) ? r.length : 0), 0);
      const out = [];
      for (let i = 0; i < lr; i++) {
        const srcRow = grid[r1 - 1 + i] || [];
        const rowOut = [];
        for (let j = 0; j < maxC; j++) {
          rowOut.push(srcRow[c1 - 1 + j] ?? "");
        }
        out.push(rowOut);
      }
      return out;
    },
    getRangeValues(a1OrR1, c1, nr, nc) {
      if (typeof a1OrR1 === "string") {
        const p = parseA1_(a1OrR1);
        if (!p) return [[]];
        return this.getValues(p.r1, p.c1, p.r2 - p.r1 + 1, p.c2 - p.c1 + 1);
      }
      return this.getValues(a1OrR1, c1, nr, nc);
    },
    setCell(r1, c1, val) {
      while (grid.length < r1) grid.push([]);
      if (!Array.isArray(grid[r1 - 1])) grid[r1 - 1] = [];
      while (grid[r1 - 1].length < c1) grid[r1 - 1].push("");
      grid[r1 - 1][c1 - 1] = val;
    },
    getA1(a1) {
      const p = parseA1_(a1);
      return p ? this.getValue(p.r1, p.c1) : "";
    },
    setA1(a1, val) {
      const p = parseA1_(a1);
      if (p) this.setCell(p.r1, p.c1, val);
    },
    getLastRow() {
      return grid.length;
    },
    getLastColumn() {
      return grid.reduce((mx, r) => Math.max(mx, Array.isArray(r) ? r.length : 0), 0);
    },
  };
}

function formatShortDateLocal_(val) {
  if (val === null || val === undefined || val === "") return "";
  if (val instanceof Date) {
    return Number.isNaN(val.getTime()) ? "" : toSheetDateFormat(val);
  }
  if (typeof val === "number" && Number.isFinite(val) && val > 20000 && val < 90000) {
    const d = new Date(EPOCH_1899_MS + Math.floor(val + 1e-7) * 86400000);
    return Number.isNaN(d.getTime()) ? String(val) : toSheetDateFormat(d);
  }
  const s = String(val).trim();
  if (!s) return "";
  if (s.includes("GMT") && /^[A-Z][a-z]{2} [A-Z][a-z]{2} \d{2}/.test(s)) {
    const d = new Date(s);
    if (!Number.isNaN(d.getTime())) return toSheetDateFormat(d);
  }
  const ser = parseDateToExcelSerial(s);
  if (ser !== null) {
    const d = new Date(EPOCH_1899_MS + Math.floor(ser + 1e-7) * 86400000);
    if (!Number.isNaN(d.getTime())) return toSheetDateFormat(d);
  }
  return s;
}

function parseDateAny_(val) {
  if (val === null || val === undefined || val === "") return null;
  if (val instanceof Date) return Number.isNaN(val.getTime()) ? null : val;
  if (typeof val === "number" && Number.isFinite(val) && val > 20000 && val < 90000) {
    return new Date(EPOCH_1899_MS + Math.floor(val + 1e-7) * 86400000);
  }
  const s = String(val).trim();
  if (!s) return null;
  const ser = parseDateToExcelSerial(s);
  if (ser !== null) return new Date(EPOCH_1899_MS + Math.floor(ser + 1e-7) * 86400000);
  const d = new Date(s);
  return Number.isNaN(d.getTime()) ? null : d;
}

const JC_SEMANTIC_FIELD_COL0_ = Object.freeze({
  jc_contractor_costs: 10,
  jc_equiv_days: 12,
  jc_equiv_contractor_costs: 13,
  jc_contractor_costs_check: 14,
  direct_costs: 33,
  jc_date_err_check: 40,
});

const JC_SEMANTIC_FIELD_COL_LETTER_ = Object.freeze({
  jc_contractor_costs: "K",
  jc_equiv_days: "M",
  jc_equiv_contractor_costs: "N",
  jc_contractor_costs_check: "O",
  direct_costs: "AH",
  jc_date_err_check: "AO",
});

function getExistingJobRawFormulaForField_(job, fieldName, col0) {
  if (!job || typeof job !== "object") return "";
  const ffVal = job.field_formulas && typeof job.field_formulas === "object" ? job.field_formulas[fieldName] : "";
  if (typeof ffVal === "string" && ffVal.trim().startsWith("=")) return ffVal.trim();
  if (Number.isInteger(col0) && job.custom_formulas && typeof job.custom_formulas === "object") {
    const cfRc = job.custom_formulas[`0:${col0}`];
    if (typeof cfRc === "string" && cfRc.trim().startsWith("=")) return cfRc.trim();
    const cfCol = job.custom_formulas[String(col0)];
    if (typeof cfCol === "string" && cfCol.trim().startsWith("=")) return cfCol.trim();
  }
  return "";
}

function hasStaticJobValueForField_(job, fieldName, col0) {
  if (!job || typeof job !== "object") return false;
  const sfVal = job.semantic_formulas && typeof job.semantic_formulas === "object" ? job.semantic_formulas[fieldName] : "";
  if (typeof sfVal === "string" && sfVal.trim().startsWith("=")) return false;
  if (getExistingJobRawFormulaForField_(job, fieldName, col0)) return false;

  if (Number.isInteger(col0) && job.raw_scalars && typeof job.raw_scalars === "object") {
    if (Object.prototype.hasOwnProperty.call(job.raw_scalars, String(col0))) {
      const rv = job.raw_scalars[String(col0)];
      if (rv !== undefined && rv !== null && String(rv).trim() !== "") return true;
    }
  }
  const typed = job[fieldName];
  if (fieldName === "direct_costs" || fieldName === "revenue") {
    return Number(typed || 0) !== 0;
  }
  return typed !== undefined && typed !== null && String(typed).trim() !== "";
}

const LEGACY_JC_PIPELINE_DC_SEMANTIC_FORMULA =
  "=if(@{job.revenue}=\"\",\"\",((@{job.revenue}/@{keyinfo.standard_charge_out_rate})*@{keyinfo.contractor_day_rate})+(@{job.revenue}*0.1))";
const COMM_JC_PIPELINE_DC_SEMANTIC_FORMULA =
  "=if(@{job.revenue}=\"\",\"\",((@{job.revenue}/@{keyinfo.standard_charge_out_rate})*@{keyinfo.contractor_day_rate}))";

export function ensureJobCostingSemanticFormulasLocal_(
  job,
  isConfirmed,
  forceReset = false,
  { isExistingJob = false, commissionsEnabled = false } = {}
) {
  if (!job) return;
  job.is_job_costing = true;
  const nextSf = job.semantic_formulas && typeof job.semantic_formulas === "object" ? { ...job.semantic_formulas } : {};
  const map = {
    jc_contractor_costs: "=@{job.jc_equiv_days}*@{keyinfo.contractor_day_rate}",
    jc_equiv_days: "=@{job.revenue}/@{keyinfo.standard_charge_out_rate}",
    jc_equiv_contractor_costs: "=@{job.jc_equiv_days}*@{keyinfo.contractor_day_rate}",
    jc_contractor_costs_check: "=@{job.jc_equiv_contractor_costs}-@{job.jc_contractor_costs}",
    direct_costs: "=if(@{job.jc_contractor_costs}+@{job.jc_external_costs}=0,\"\",@{job.jc_contractor_costs}+@{job.jc_external_costs})",
    jc_date_err_check: "=if(@{job.start_date}>@{job.end_date},\"Err\",\"\")",
  };
  const normFormula = (s) => String(s || "").replace(/\s+/g, "");
  const wasLegacyPipelineFormulaJob = Boolean(
    !isConfirmed &&
      isExistingJob &&
      nextSf.direct_costs &&
      (normFormula(nextSf.direct_costs) === normFormula(LEGACY_JC_PIPELINE_DC_SEMANTIC_FORMULA) ||
        normFormula(nextSf.direct_costs) === normFormula(COMM_JC_PIPELINE_DC_SEMANTIC_FORMULA))
  );
  // Remove legacy mirror semantic formulas from unified revenue/start_date/end_date columns
  // while preserving genuine user custom formulas on revenue.
  if (
    nextSf.revenue &&
    (normFormula(nextSf.revenue) === '=if(@{job.jc_job_revenue}=0,"",@{job.jc_job_revenue})' ||
      normFormula(nextSf.revenue) === "=@{job.jc_job_revenue}")
  ) {
    delete nextSf.revenue;
  }
  if (nextSf.start_date && normFormula(nextSf.start_date) === "=@{job.jc_start_date}") {
    delete nextSf.start_date;
  }
  if (nextSf.end_date && normFormula(nextSf.end_date) === "=@{job.jc_end_date}") {
    delete nextSf.end_date;
  }
  delete nextSf.jc_prop_succ_fee_amt;
  const tabLabel = isConfirmed ? "Confirmed" : "Pipeline";
  for (const [k, f] of Object.entries(map)) {
    if (forceReset) {
      nextSf[k] = f;
      continue;
    }
    if (wasLegacyPipelineFormulaJob && k === "direct_costs") {
      nextSf[k] = f;
      continue;
    }
    if (nextSf[k]) continue;
    if (isExistingJob) {
      const col0 = JC_SEMANTIC_FIELD_COL0_[k];
      const colLetter = JC_SEMANTIC_FIELD_COL_LETTER_[k];
      const existingRawF = getExistingJobRawFormulaForField_(job, k, col0);
      if (k === "jc_contractor_costs") {
        // Never overwrite manual static or custom-formula contractor cost overrides on existing jobs
        const canUpgradeFromLegacyPipe =
          wasLegacyPipelineFormulaJob && !hasStaticJobValueForField_(job, "jc_contractor_costs", 10);
        if (!canUpgradeFromLegacyPipe && (!existingRawF || !isOverridableJobCostingDefaultFormula_("Confirmed", 10, existingRawF, true))) {
          continue;
        }
      } else if (existingRawF) {
        if (!isJobCostingFormulaColumnFormula_(colLetter, existingRawF, tabLabel)) {
          continue;
        }
      } else if (k === "direct_costs" && hasStaticJobValueForField_(job, k, col0)) {
        continue;
      }
    }
    nextSf[k] = f;
  }
  job.semantic_formulas = nextSf;
}

const JOB_COL_META = Object.freeze({
  0: { field: "customer_name", type: "text" },
  1: { field: "job_name", type: "text" },
  2: { field: "project_code", type: "text" },
  3: { field: "date_confirmed", type: "date" },
  4: { field: "lead_source", type: "text" },
  10: { field: "jc_contractor_costs", type: "numNullable" },
  16: { field: "jc_external_costs", type: "numNullable" },
  17: { field: "recharged_expenses", type: "numZeroBlank" },
  30: { field: "uneven_split", type: "text" },
  32: { field: "revenue", type: "numZeroBlank" },
  33: { field: "direct_costs", type: "numZeroBlank" },
  34: { field: "vat_applicable", type: "text" },
  35: { field: "job_type", type: "text" },
  36: { field: "product_line", type: "text" },
  37: { field: "start_date", type: "date" },
  38: { field: "end_date", type: "date" },
  39: { field: "likelihood_pct", type: "numNullable" },
  107: { field: "copied_to_confirmed", type: "text" },
});

function readJobColForComparison_(job, col0) {
  if (!job) return "";
  const rs = job.raw_scalars && typeof job.raw_scalars === "object" ? job.raw_scalars : {};
  const hasRaw = Object.prototype.hasOwnProperty.call(rs, String(col0));
  const rawVal = hasRaw ? rs[String(col0)] : undefined;
  const meta = JOB_COL_META[col0];
  if (!meta) return hasRaw ? (rawVal ?? "") : "";

  if (col0 === 38 && job.no_end_date && (rawVal === undefined || rawVal === "") && !job.end_date) {
    return NO_END_DATE_SERIAL;
  }

  if (meta.type === "date") {
    if (hasRaw && rawVal !== undefined && rawVal !== null && rawVal !== "") return rawVal;
    let typed = job[meta.field];
    if (!typed && job.is_job_costing) {
      if (col0 === 37) typed = job.jc_start_date;
      else if (col0 === 38) typed = job.jc_end_date;
    }
    if (!typed) return "";
    const ser = parseDateToExcelSerial(typed);
    return ser !== null ? ser : typed;
  }

  if (hasRaw && rawVal !== undefined && rawVal !== null && rawVal !== "") {
    return rawVal;
  }

  let typed = job[meta.field];
  if (col0 === 32 && job.is_job_costing && (typed === undefined || typed === null || Number(typed) === 0)) {
    if (job.jc_job_revenue !== undefined && job.jc_job_revenue !== null && Number(job.jc_job_revenue) !== 0) {
      typed = job.jc_job_revenue;
    }
  }
  if (typed === undefined || typed === null) return "";
  if (meta.type === "numZeroBlank" && Number(typed) === 0) return "";
  return typed;
}

function buildJobComparisonRow40_(job) {
  const arr = new Array(40).fill("");
  for (let c = 0; c < 40; c++) {
    arr[c] = readJobColForComparison_(job, c);
  }
  return arr;
}

function isOngoingEndDateVal_(val) {
  if (val instanceof Date && !Number.isNaN(val.getTime())) return val.getFullYear() >= 2050;
  if (typeof val === "number" && Number.isFinite(val)) return val >= 54789;
  const s = String(val ?? "").trim();
  if (!s) return false;
  if (/2050/i.test(s) || /^31-dec-50$/i.test(s)) return true;
  const p = parseDateAny_(s);
  return Boolean(p && !Number.isNaN(p.getTime()) && p.getFullYear() >= 2050);
}

function applyEvaluatedJobSemanticFormulas_(repo, job) {
  if (!job || typeof job !== "object") return job;
  const evalRes = evaluateJobSemanticFormulasInMemory({
    job,
    invoices: repo.getInvoicesForJob(job.id),
    expenses: repo.getExpensesForJob(job.id),
    retainerPeriods: repo.getPeriodsForJob(job.id),
    tenantKeyInfo: repo.tenantKeyInfo,
    peerData: typeof repo?.buildSemanticPeerData === "function" ? repo.buildSemanticPeerData() : null,
  });
  if (evalRes?.job) {
    Object.assign(job, evalRes.job);
    const derivedPatch = {};
    for (const f of ["revenue", "direct_costs", "start_date", "end_date", "jc_contractor_costs"]) {
      if (evalRes.job[f] !== undefined) derivedPatch[f] = evalRes.job[f];
    }
    if (Object.keys(derivedPatch).length > 0) {
      repo.syncJobRawScalars(job, derivedPatch);
    }
  }
  return job;
}

function writeJobColFromCrmCell_(repo, job, col0, rawVal, { isTextCol = false } = {}) {
  const sanitized = sanitizeSheetCell_(isTextCol && typeof rawVal === "number" ? String(rawVal) : rawVal);
  const meta = JOB_COL_META[col0];
  if (!job.raw_scalars || typeof job.raw_scalars !== "object") job.raw_scalars = {};
  if (!String(sanitized ?? "").trim().startsWith("=")) {
    const colStr = String(col0);
    const rcKey = `0:${col0}`;
    const fieldKey = meta?.field;
    let hadFormula = false;
    if (job.custom_formulas && typeof job.custom_formulas === "object") {
      if (Object.prototype.hasOwnProperty.call(job.custom_formulas, colStr)) {
        delete job.custom_formulas[colStr];
        hadFormula = true;
      }
      if (Object.prototype.hasOwnProperty.call(job.custom_formulas, rcKey)) {
        delete job.custom_formulas[rcKey];
        hadFormula = true;
      }
    }
    if (fieldKey && job.field_formulas && typeof job.field_formulas === "object") {
      if (Object.prototype.hasOwnProperty.call(job.field_formulas, fieldKey)) {
        delete job.field_formulas[fieldKey];
        hadFormula = true;
      }
    }
    if (fieldKey && job.semantic_formulas && typeof job.semantic_formulas === "object") {
      if (Object.prototype.hasOwnProperty.call(job.semantic_formulas, fieldKey)) {
        delete job.semantic_formulas[fieldKey];
        hadFormula = true;
      }
      if (job.semantic_formulas._exact && Object.prototype.hasOwnProperty.call(job.semantic_formulas._exact, fieldKey)) {
        delete job.semantic_formulas._exact[fieldKey];
      }
      if (job.semantic_formulas._computed && Object.prototype.hasOwnProperty.call(job.semantic_formulas._computed, fieldKey)) {
        delete job.semantic_formulas._computed[fieldKey];
      }
    }
    const tabKey = job.tab_type === "pipeline" ? "Pipeline" : "Confirmed";
    const layoutEntry = repo?.bridgeLayoutByTab?.[tabKey]?.get?.(`job:${job.id}`);
    if (layoutEntry?.sheet_cell_formulas && typeof layoutEntry.sheet_cell_formulas === "object") {
      if (Object.prototype.hasOwnProperty.call(layoutEntry.sheet_cell_formulas, colStr)) {
        delete layoutEntry.sheet_cell_formulas[colStr];
        hadFormula = true;
      }
      if (Object.prototype.hasOwnProperty.call(layoutEntry.sheet_cell_formulas, rcKey)) {
        delete layoutEntry.sheet_cell_formulas[rcKey];
        hadFormula = true;
      }
    }
    if (hadFormula && String(repo?.ctx?.sheetBridgeMode || "").toLowerCase() === "live") {
      if (!job.extra_fields || typeof job.extra_fields !== "object") job.extra_fields = {};
      if (!job.extra_fields._formulaOverrides || typeof job.extra_fields._formulaOverrides !== "object") {
        job.extra_fields._formulaOverrides = {};
      }
      job.extra_fields._formulaOverrides[rcKey] = {
        overriddenAt: new Date().toISOString(),
        source: "crm_sync",
      };
    }
  }

  if (!meta) {
    job.raw_scalars[String(col0)] = sanitized ?? "";
    return;
  }

  if (meta.type === "date") {
    const parsed = parseDateAny_(sanitized);
    const shortStr = parsed ? toSheetDateFormat(parsed) : formatShortDateLocal_(sanitized);
    const patch = { [meta.field]: shortStr };
    if (col0 === 38 || col0 === 6) {
      patch.no_end_date = isOngoingEndDateVal_(sanitized) || isOngoingEndDateVal_(shortStr);
    }
    repo.syncJobRawScalars(job, patch);
    if (parsed && (job.raw_scalars[String(col0)] === undefined || typeof job.raw_scalars[String(col0)] !== "number")) {
      const utcParsed = new Date(Date.UTC(parsed.getFullYear(), parsed.getMonth(), parsed.getDate()));
      const ser = parseDateToExcelSerial(utcParsed);
      if (ser !== null) job.raw_scalars[String(col0)] = ser;
    }
    return;
  }

  if (meta.type === "numZeroBlank" || meta.type === "numNullable") {
    if (sanitized === "" || sanitized === null || sanitized === undefined) {
      const emptyTyped = meta.type === "numZeroBlank" ? 0 : null;
      repo.syncJobRawScalars(job, { [meta.field]: emptyTyped });
      job.raw_scalars[String(col0)] = "";
      return;
    }
    let cleaned;
    if (typeof sanitized === "number") {
      cleaned = sanitized;
    } else {
      const rawStr = String(sanitized).trim();
      const isPctCol = col0 === 39 || col0 === 19;
      const hasPct = rawStr.includes("%");
      const numVal = Number(rawStr.replace(/[£$€%,\s]/g, ""));
      cleaned = isPctCol && hasPct && Number.isFinite(numVal) ? numVal / 100 : numVal;
    }
    const finalNum = Number.isFinite(cleaned) ? cleaned : (meta.type === "numZeroBlank" ? 0 : null);
    const numPatch = { [meta.field]: finalNum };
    if (isWave10DirectCostsV2Active(repo?.tenantKeyInfo)) {
      if (col0 === 10) {
        numPatch.direct_costs = Math.round(((finalNum ?? 0) + (Number(job.jc_external_costs) || 0)) * 100) / 100;
      } else if (col0 === 16) {
        numPatch.direct_costs = Math.round(((Number(job.jc_contractor_costs) || 0) + (finalNum ?? 0)) * 100) / 100;
      } else if (col0 === 33) {
        const dcCfg = resolveDirectCostsSettings(repo.tenantKeyInfo);
        if (dcCfg.useDirectContractorCosts || !dcCfg.useDirectPassthroughCosts) numPatch.jc_contractor_costs = finalNum;
        else numPatch.jc_external_costs = finalNum;
      }
    }
    repo.syncJobRawScalars(job, numPatch);
    job.raw_scalars[String(col0)] = Number.isFinite(cleaned) ? cleaned : (sanitized ?? "");
    return;
  }

  repo.syncJobRawScalars(job, { [meta.field]: String(sanitized ?? "") });
}

function getTabRowPlacement_(repo, tabName) {
  const isPipe = tabName === "Pipeline";
  const jobs = isPipe ? repo.pipelineJobs : repo.confirmedJobs;
  const layoutByEntityKey = repo.bridgeLayoutByTab?.[tabName] || new Map();
  const placed = buildPhase8PlacedJobsList_({
    jobs,
    invoicesByJobId: repo.invoicesByJobId,
    expensesByJobId: repo.expensesByJobId,
    retainerPeriodsByJobId: repo.retainerPeriodsByJobId,
    seriesById: repo.seriesById,
    bridgeLayoutByEntityKey: layoutByEntityKey,
    tabName,
  });
  let maxRow = 0;
  for (const pj of placed) {
    const endRow = pj.baseRow + Math.max(0, Number(pj.maxChild) || 0);
    if (endRow > maxRow) maxRow = endRow;
  }
  return { placed, maxRow };
}

function jobHasRealLinkedInvoice_(repo, job) {
  if (!job?.id) return false;
  const invs = repo.getInvoicesForJob(job.id) || [];
  for (const inv of invs) {
    const ref = String(inv?.invoice_ref ?? "").trim();
    if (!ref || ref === "0") continue;
    if (!isPlaceholderInvoice_(ref)) return true;
  }
  return false;
}

function jobHasRealLinkedExpense_(repo, job) {
  if (!job?.id) return false;
  const exps = repo.getExpensesForJob(job.id) || [];
  for (const exp of exps) {
    if (exp?.is_placeholder) continue;
    const extId = String(exp?.external_app_id ?? "").trim();
    const st = String(exp?.status ?? "").trim();
    if (isPlaceholderExpense(extId, exp?.description || "", st)) continue;
    if (extId || /received|paid/i.test(st)) return true;
  }
  return false;
}

function buildSourceHeaderIndexMap_(headers) {
  const norm = (s) => String(s || "").toLowerCase().replace(/[^a-z0-9]/g, "");
  const map = Object.create(null);
  (headers || []).forEach((h, i) => {
    const k = norm(h);
    if (k && map[k] === undefined) map[k] = i;
  });
  return { norm, map };
}

function resolveTabHeaderCol1_(headers, targetHeader) {
  const hLower = String(targetHeader || "").trim().toLowerCase();
  const map = Object.create(null);
  (headers || []).forEach((h, i) => {
    const k = String(h || "").trim().toLowerCase();
    if (k && map[k] === undefined) map[k] = i + 1;
  });
  let col = map[hLower];
  if (!col && targetHeader === "Job name") col = map["job"];
  if (!col && targetHeader === "Revenue") col = map["revenue (proj total / ongoing pm) - excl vat"];
  if (!col && targetHeader === "Direct costs") col = map["direct costs (proj total / ongoing pm) - excl vat"];
  if (!col && (hLower === "vat" || hLower === "vat?")) col = map["vat?"];
  if (!col && (hLower === "product line" || hLower === "prod. line")) col = map["prod. line"] || map["product line"];
  if (!col && targetHeader === "Date conf") {
    const foundKey = Object.keys(map).find((k) => {
      const clean = k.replace(/[^a-z]/g, "");
      return clean.includes("dateconf") || clean.includes("confdate") || (clean.includes("date") && clean.includes("conf"));
    });
    if (foundKey) col = map[foundKey];
  }
  if (!col) {
    const cleanTarget = hLower.replace(/[^a-z0-9]/g, "");
    const idx = (headers || []).findIndex((h) => {
      const cleanH = String(h || "").toLowerCase().replace(/[^a-z0-9]/g, "");
      return cleanH === cleanTarget;
    });
    if (idx !== -1) col = idx + 1;
  }
  return col || 0;
}

function copyPipelineJobToConfirmedPure_({
  repo,
  confirmedHeaders,
  isTargetJobCosting,
  details,
  pipelineInvoices = null,
  pipelineExpenses = null,
  retainerDay = 0,
  defaultDays = 30,
  pipelineChildRows = null,
  nowDate = new Date(),
  keyInfoGrid = [],
}) {
  const daysVal = readNonNegIntOpt(defaultDays, 30) ?? 30;
  if (details.projCode) {
    const targetCode = String(details.projCode).trim().toUpperCase();
    const exists = repo.confirmedJobs.some(
      (j) => String(j.project_code || "").trim().toUpperCase() === targetCode
    );
    if (exists) {
      return `Skipped Copy: Job with Project Code "${details.projCode}" already exists in Confirmed.`;
    }
  }

  const { maxRow } = getTabRowPlacement_(repo, "Confirmed");
  let nextSort = repo.confirmedJobs.reduce((mx, j) => Math.max(mx, Number(j.sort_order) || 0), -1) + 1;
  let newRow = Math.max(2, maxRow + 1);

  const getDynamicVal_ = (keys) => {
    if (!details.dynamicPayload) return undefined;
    for (const k of keys) {
      if (details.dynamicPayload[k] !== undefined && details.dynamicPayload[k] !== "_SKIP_THIS_CELL_") {
        return details.dynamicPayload[k];
      }
      const match = Object.keys(details.dynamicPayload).find(
        (dk) => dk.trim().toLowerCase() === k.trim().toLowerCase()
      );
      if (match && details.dynamicPayload[match] !== undefined && details.dynamicPayload[match] !== "_SKIP_THIS_CELL_") {
        return details.dynamicPayload[match];
      }
    }
    return undefined;
  };

  const dynamicJobRev = getDynamicVal_(["Job revenue", "Job Revenue"]);
  const dynamicRev = getDynamicVal_(["Revenue", "Revenue (Proj total / Ongoing pm) - excl VAT"]);
  const effectiveRevenue =
    details.revenue && details.revenue !== "_SKIP_THIS_CELL_"
      ? details.revenue
      : dynamicJobRev !== undefined
        ? dynamicJobRev
        : dynamicRev !== undefined
          ? dynamicRev
          : details.revenue;

  const dynamicJobStart = getDynamicVal_(["Date job will start"]);
  const dynamicStart = getDynamicVal_(["Start date", "Start Date"]);
  const effectiveStartDate =
    details.startDate && details.startDate !== "_SKIP_THIS_CELL_"
      ? details.startDate
      : dynamicJobStart !== undefined
        ? dynamicJobStart
        : dynamicStart !== undefined
          ? dynamicStart
          : details.startDate;

  const dynamicJobEnd = getDynamicVal_(["Date job will end"]);
  const dynamicEnd = getDynamicVal_(["End date", "End Date"]);
  const effectiveEndDate =
    details.endDate && details.endDate !== "_SKIP_THIS_CELL_"
      ? details.endDate
      : dynamicJobEnd !== undefined
        ? dynamicJobEnd
        : dynamicEnd !== undefined
          ? dynamicEnd
          : details.endDate;

  const isRetainer = String(details.jobType || "").trim().toLowerCase() === "retainer";
  const vrTag = parseVariableRetainerTag_(details.revUnevenSplit);
  const isVarRetainer = Boolean(isRetainer && vrTag);
  const isFixedRetainer = isRetainer && !isVarRetainer;

  const createBlankConfirmedJob_ = (rowNumOverride = null) => {
    const rNum = rowNumOverride ?? newRow++;
    const j = {
      id: repo.newUuid(),
      client_id: repo.clientId,
      client_name: repo.clientName,
      tab_type: "confirmed",
      retainer_series_id: null,
      retainer_period_ym: "",
      sort_order: nextSort++,
      sheet_row_num: repo.sheetBridgeMode === "off" ? null : rNum,
      sheet_child_row_count: 0,
      customer_name: "",
      job_name: "",
      project_code: "",
      lead_owner: "",
      date_confirmed: formatShortDateLocal_(nowDate),
      lead_source: "",
      job_type: "Project",
      product_line: "",
      vat_applicable: "Yes",
      revenue: 0,
      direct_costs: 0,
      recharged_expenses: 0,
      start_date: "",
      end_date: "",
      no_end_date: false,
      likelihood_pct: null,
      copied_to_confirmed: "",
      is_job_costing: isTargetJobCosting,
      jc_start_date: "",
      jc_end_date: "",
      jc_fixed_variable: "",
      jc_job_revenue: null,
      jc_likelihood_input: null,
      jc_contractor_costs: null,
      jc_external_costs: null,
      jc_prop_succ_fee_pct: null,
      jc_prop_succ_fee_rec: "",
      jc_inv_no: "",
      uneven_split: "",
      raw_scalars: {},
      extra_fields: {},
      custom_formulas: {},
      cell_notes: {},
      field_formulas: {},
      field_notes: {},
      semantic_formulas: {},
    };
    if (isTargetJobCosting) {
      ensureJobCostingSemanticFormulasLocal_(j, true, false, {
        commissionsEnabled: Boolean(repo?.tenantKeyInfo?.key_info_extra?.commissions?.enabled),
      });
    }
    return j;
  };

  const applyHeaderValToJob_ = (job, header, val) => {
    if (val === "_SKIP_THIS_CELL_" || val === undefined) return;
    const col1 = resolveTabHeaderCol1_(confirmedHeaders, header);
    if (!col1) return;
    const col0 = col1 - 1;
    const hStr = String(header || "").toLowerCase();
    const isTextField = /\b(code|ref|id|no\b|client|job)\b/i.test(hStr) || hStr === "invoice no";
    writeJobColFromCrmCell_(repo, job, col0, val, { isTextCol: isTextField });
  };

  const applyBaseDynamicAndCore_ = (job) => {
    if (details.dynamicPayload) {
      for (const header of Object.keys(details.dynamicPayload)) {
        const hNorm = String(header || "").trim().toLowerCase();
        const cleanH = hNorm.replace(/[^a-z0-9]/g, "");
        if (isFixedRetainer && (cleanH.includes("inv") || cleanH.includes("invoice"))) {
          if (cleanH.includes("projectinvoice") || cleanH.includes("inv1") || cleanH.includes("inv2") || cleanH.includes("inv3")) {
            continue;
          }
        }
        if (cleanH.includes("inv") && (cleanH.includes("ref") || cleanH.includes("id") || cleanH.includes("no"))) {
          const refVal = String(details.dynamicPayload[header] || "").trim();
          if (isPlaceholderInvoice_(refVal)) continue;
        }
        if (isTargetJobCosting) {
          if (
            hNorm === "direct costs" ||
            hNorm === "direct costs (proj total / ongoing pm) - excl vat" ||
            hNorm === "gross profit" ||
            hNorm === "gross profit (excl. direct costs)" ||
            hNorm === "% margin" ||
            hNorm === "billable total" ||
            hNorm === "variance"
          ) {
            continue;
          }
          const mappedCol1 = resolveTabHeaderCol1_(confirmedHeaders, header);
          if (mappedCol1 && [11, 13, 14, 15, 34, 41].includes(mappedCol1)) {
            continue;
          }
        }
        applyHeaderValToJob_(job, header, details.dynamicPayload[header]);
      }
    }

    applyHeaderValToJob_(job, "Client", details.client);
    applyHeaderValToJob_(job, "Job name", details.jobName);
    applyHeaderValToJob_(job, "Project code", details.projCode);
    applyHeaderValToJob_(job, "Date conf", details.dateConf);
    applyHeaderValToJob_(job, "Project / retainer", details.jobType);
    applyHeaderValToJob_(job, "Revenue", effectiveRevenue !== "_SKIP_THIS_CELL_" ? effectiveRevenue : (dynamicRev ?? dynamicJobRev ?? ""));
    applyHeaderValToJob_(job, "Start date", effectiveStartDate !== "_SKIP_THIS_CELL_" ? effectiveStartDate : "");
    applyHeaderValToJob_(job, "End date", effectiveEndDate !== "_SKIP_THIS_CELL_" ? effectiveEndDate : "");
    if (details.revUnevenSplit) applyHeaderValToJob_(job, "RevUnevenSplit", details.revUnevenSplit);
  };

  const attachExpenseSlots_ = (job, rowOffset, expMap, slots = ["exp1", "exp2", "exp3"]) => {
    if (!expMap) return;
    slots.forEach((k, idx) => {
      const e = expMap[k];
      if (!e) return;
      if ((parseFloat(e.amt) || 0) > 0 || e.desc) {
        const parsedExpDays = safeParseDays_(e.days);
        const expDays = Number.isFinite(parsedExpDays) && parsedExpDays >= 0 ? parsedExpDays : daysVal;
        const amtNum = parseFloat(String(e.amt ?? 0).replace(/[^0-9.-]/g, "")) || 0;
        const expObj = {
          id: repo.newUuid(),
          client_id: repo.clientId,
          client_name: repo.clientName,
          job_id: job.id,
          retainer_period_id: null,
          accounting_direct_cost_id: null,
          row_offset: rowOffset,
          slot_index: idx,
          slot_order: repo.getExpensesForJob(job.id).length,
          description: String(e.desc ?? ""),
          amount: amtNum,
          vat_applicable: String(e.vat ?? "Yes") || "Yes",
          received_date: formatShortDateLocal_(e.date),
          days_to_pay: expDays,
          status: String(e.status ?? ""),
          external_app_id: String(e.id ?? ""),
          is_placeholder: /^PLACE-EXP/i.test(String(e.id ?? "").trim()),
          raw_cells: [],
          custom_formulas: {},
          cell_notes: {},
          field_formulas: {},
          field_notes: {},
          semantic_formulas: {},
        };
        expObj.raw_cells = buildCompatRawCellsForExpense(expObj);
        repo.upsertExpense(expObj);
      }
    });
  };

  const attachInvoiceSlots_ = (job, rowOffset, invMap, periodRec = null) => {
    if (!invMap) return;
    [1, 2, 3].forEach((slot) => {
      const k = `inv${slot}`;
      const v = invMap[k];
      if (!v) return;
      const refVal = String(v.ref || "").trim();
      if (!isPlaceholderInvoice_(refVal) && (parseFloat(v.amt) || 0) > 0) {
        const parsedInvDays = safeParseDays_(v.days);
        const invDays = Number.isFinite(parsedInvDays) && parsedInvDays >= 0 ? parsedInvDays : daysVal;
        const amtNum = parseFloat(String(v.amt ?? 0).replace(/[^0-9.-]/g, "")) || 0;
        const invObj = {
          id: repo.newUuid(),
          client_id: repo.clientId,
          client_name: repo.clientName,
          job_id: job.id,
          retainer_period_id: periodRec?.id || null,
          accounting_invoice_id: null,
          row_offset: rowOffset,
          slot_index: slot - 1,
          slot_order: repo.getInvoicesForJob(job.id).length,
          amount: amtNum,
          invoice_ref: refVal,
          send_date: formatShortDateLocal_(v.date),
          days_to_pay: invDays,
          status: String(v.status ?? ""),
          of_which_recharged: 0,
          cost_month: "",
          description: "",
          is_placeholder: false,
          raw_cells: [],
          custom_formulas: {},
          cell_notes: {},
          field_formulas: {},
          field_notes: {},
          semantic_formulas: {},
        };
        invObj.raw_cells = buildCompatRawCellsForInvoice(invObj, true);
        repo.upsertInvoice(invObj);
      }
    });
  };

  const targetDayVal = retainerDay && retainerDay > 0 ? retainerDay : 28;

  // 1. Variable Retainer expansion
  if (isVarRetainer && effectiveStartDate && effectiveStartDate !== "_SKIP_THIS_CELL_") {
    const startDateVR = parseDateAny_(effectiveStartDate);
    const isOngoingVR =
      !effectiveEndDate ||
      effectiveEndDate === "_SKIP_THIS_CELL_" ||
      isOngoingEndDateVal_(effectiveEndDate) ||
      isOngoingEndDateVal_(vrTag.end);
    const endDateVR = isOngoingVR ? new Date(2050, 11, 31) : parseDateAny_(effectiveEndDate);
    if (startDateVR && !Number.isNaN(startDateVR.getTime())) {
      const startYm = startDateVR.getFullYear() * 12 + startDateVR.getMonth();
      const nowVR = new Date(nowDate);
      const capYm = nowVR.getFullYear() * 12 + nowVR.getMonth() + 18;
      const rawEndYm =
        endDateVR && !Number.isNaN(endDateVR.getTime())
          ? endDateVR.getFullYear() * 12 + endDateVR.getMonth()
          : capYm;
      const targetEndYm = Math.max(startYm, Math.min(rawEndYm, capYm));
      const vrMonthsCount = targetEndYm - startYm + 1;

      const rawBaseRev =
        vrTag.baseRev > 0
          ? vrTag.baseRev
          : parseFloat(String(effectiveRevenue || "0").replace(/[^0-9.-]/g, "")) || 0;
      const dynamicDCVal = getDynamicVal_(
        isTargetJobCosting
          ? ["External costs", "Direct costs", "Direct Costs", "Direct costs (Proj total / Ongoing pm) - excl VAT"]
          : ["Direct costs", "Direct Costs", "Direct costs (Proj total / Ongoing pm) - excl VAT"]
      );
      const hasExplicitBaseDC = /\bbaseDC\s*:/i.test(String(details.revUnevenSplit || ""));
      const rawBaseDC =
        hasExplicitBaseDC && vrTag.baseDC >= 0
          ? vrTag.baseDC
          : parseFloat(String(dynamicDCVal || "0").replace(/[^0-9.-]/g, "")) || 0;
      const sendDayVR = Math.min(28, Math.max(1, vrTag.sendDay || targetDayVal));
      const cleanSeriesName = String(vrTag.seriesName || details.jobName || "")
        .replace(/[\r\n\t]+/g, " ")
        .replace(/\|/g, "-")
        .trim();
      const vrEndTagStr =
        vrTag.end ||
        (isOngoingVR ? "31-Dec-2050" : formatGasDate(endDateVR, DEFAULT_TZ, "dd-MMM-yyyy"));
      const aeTagStr = `[VarRetainer] ${cleanSeriesName} | baseRev:${rawBaseRev} | baseDC:${rawBaseDC} | end:${vrEndTagStr} | day:${sendDayVR}`;
      const mShortNames = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"];
      const leadSrcVal = getDynamicVal_(["Lead src", "Lead source", "Lead Source"]);
      const vatVal = getDynamicVal_(["VAT?", "VAT"]) || "Yes";
      const prodLineVal = getDynamicVal_(["Product line", "Product Line", "Prod. line"]);
      const pipeInv1Ref = pipelineInvoices && pipelineInvoices.inv1 ? String(pipelineInvoices.inv1.ref || "").trim() : "";
      const pipeInv1HasReal = Boolean(pipeInv1Ref && !isPlaceholderInvoice_(pipeInv1Ref));
      const pipeHasExp1 = Boolean(
        pipelineExpenses && ((parseFloat(pipelineExpenses.exp1.amt) || 0) > 0 || pipelineExpenses.exp1.desc)
      );

      const normClientVr = String(details.client || "").trim().toLowerCase();
      const normCodeVr = String(details.projCode || "").trim().toLowerCase();
      const startDateIsoVr = formatShortDateLocal_(startDateVR);
      const baseVrSeriesKey = `vr::${normClientVr}::${cleanSeriesName.toLowerCase()}${normCodeVr ? `::${normCodeVr}` : ""}`;
      let vrSeriesId = repo.newUuid();
      let vrSeriesKey = baseVrSeriesKey;
      const existingVrWithKey = [...repo.seriesById.values()].find(
        (s) => s?.tab_type === "confirmed" && String(s.series_key || "") === vrSeriesKey
      );
      if (existingVrWithKey) {
        const isSameContract =
          String(existingVrWithKey.project_code || "").trim().toLowerCase() === normCodeVr &&
          String(existingVrWithKey.start_date || "") === startDateIsoVr;
        if (isSameContract) {
          vrSeriesId = existingVrWithKey.id;
        } else {
          vrSeriesKey = `${baseVrSeriesKey}::${vrSeriesId.slice(0, 8)}`;
        }
      }

      const seriesRec = {
        id: vrSeriesId,
        client_id: repo.clientId,
        client_name: repo.clientName,
        tab_type: "confirmed",
        series_type: "variable",
        series_key: vrSeriesKey,
        customer_name: String(details.client || ""),
        series_name: cleanSeriesName,
        project_code: String(details.projCode || ""),
        product_line: String(prodLineVal || ""),
        lead_source: String(leadSrcVal || ""),
        vat_applicable: String(vatVal || "Yes"),
        start_date: formatShortDateLocal_(startDateVR),
        end_date: isOngoingVR ? "31-Dec-50" : formatShortDateLocal_(endDateVR),
        no_end_date: isOngoingVR,
        base_revenue: rawBaseRev,
        base_direct_costs: rawBaseDC,
        billing_interval_months: 1,
        invoice_send_day: sendDayVR,
        metadata: { source: "crm_pipeline_copy" },
      };
      repo.upsertSeries(seriesRec);

      for (let m = 0; m < vrMonthsCount; m++) {
        const ymVal = startYm + m;
        const yr = Math.floor(ymVal / 12);
        const mo = ((ymVal % 12) + 12) % 12;
        const mStart = new Date(yr, mo, 1);
        const mEnd = new Date(yr, mo + 1, 0);
        const mJobName = `${cleanSeriesName} - ${mShortNames[mo]} ${yr}`;
        const maxDim = mEnd.getDate();
        const invDate = new Date(yr, mo, Math.min(sendDayVR, maxDim));
        const expDate = new Date(yr, mo, Math.min(28, maxDim));

        const mJob = createBlankConfirmedJob_();
        mJob.retainer_series_id = seriesRec.id;
        mJob.retainer_period_ym = `${yr}-${String(mo + 1).padStart(2, "0")}`;
        if (m === 0) {
          applyBaseDynamicAndCore_(mJob);
          if (pipeInv1HasReal) attachInvoiceSlots_(mJob, 0, pipelineInvoices);
          attachExpenseSlots_(mJob, 0, pipelineExpenses);
        } else {
          applyHeaderValToJob_(mJob, "Client", details.client);
          applyHeaderValToJob_(mJob, "Project code", details.projCode);
          applyHeaderValToJob_(mJob, "Project / retainer", "Retainer");
          if (leadSrcVal !== undefined && leadSrcVal !== "") applyHeaderValToJob_(mJob, "Lead src", leadSrcVal);
          applyHeaderValToJob_(mJob, "VAT?", vatVal);
          if (prodLineVal !== undefined && prodLineVal !== "") applyHeaderValToJob_(mJob, "Prod. line", prodLineVal);
        }
        applyHeaderValToJob_(mJob, "Job name", mJobName);
        applyHeaderValToJob_(mJob, "RevUnevenSplit", aeTagStr);
        applyHeaderValToJob_(mJob, "Start date", mStart);
        applyHeaderValToJob_(mJob, "End date", mEnd);
        applyHeaderValToJob_(mJob, "Revenue", rawBaseRev);
        if (!isTargetJobCosting) {
          applyHeaderValToJob_(mJob, "Direct costs", rawBaseDC);
        } else if (rawBaseDC > 0) {
          applyHeaderValToJob_(mJob, "External costs", rawBaseDC);
        }

        repo.upsertJob("Confirmed", mJob);

        if ((m > 0 || !pipeInv1HasReal) && rawBaseRev > 0) {
          const phInv = {
            id: repo.newUuid(),
            client_id: repo.clientId,
            client_name: repo.clientName,
            job_id: mJob.id,
            retainer_period_id: null,
            accounting_invoice_id: null,
            row_offset: 0,
            slot_index: 0,
            slot_order: 0,
            amount: rawBaseRev,
            invoice_ref: "",
            send_date: formatShortDateLocal_(invDate),
            days_to_pay: readNonNegIntOpt(pipelineInvoices?.inv1?.days, daysVal) ?? daysVal,
            status: "",
            of_which_recharged: 0,
            cost_month: "",
            description: "",
            is_placeholder: true,
            raw_cells: [],
            custom_formulas: {},
            cell_notes: {},
            field_formulas: {},
            field_notes: {},
            semantic_formulas: {},
          };
          phInv.raw_cells = buildCompatRawCellsForInvoice(phInv, true);
          repo.upsertInvoice(phInv);
        }
        if ((m > 0 || !pipeHasExp1) && rawBaseDC > 0) {
          const rand4 = Math.floor(1000 + Math.random() * 9000);
          const phExp = {
            id: repo.newUuid(),
            client_id: repo.clientId,
            client_name: repo.clientName,
            job_id: mJob.id,
            retainer_period_id: null,
            accounting_direct_cost_id: null,
            row_offset: 0,
            slot_index: 0,
            slot_order: 0,
            description: "Placeholder - Direct cost",
            amount: rawBaseDC,
            vat_applicable: resolveDirectCostPlaceholderVat({
              defaultDirectCostVat: (repo?.tenantKeyInfo || repo?.tki)?.automation_config?.expenses?.defaultDirectCostVat,
              jobVat: vatVal,
            }),
            received_date: formatShortDateLocal_(expDate),
            days_to_pay: daysVal,
            status: "",
            external_app_id: `PLACE-EXP-${mShortNames[mo]}-${String(yr).slice(-2)}-${rand4}`,
            is_placeholder: true,
            raw_cells: [],
            custom_formulas: {},
            cell_notes: {},
            field_formulas: {},
            field_notes: {},
            semantic_formulas: {},
          };
          phExp.raw_cells = buildCompatRawCellsForExpense(phExp);
          repo.upsertExpense(phExp);
        }
        if (isTargetJobCosting) {
          applyEvaluatedJobSemanticFormulas_(repo, mJob);
        }
      }

      const logClientVR = formatLogField_(details.client);
      const logJobNameVR = formatLogField_(cleanSeriesName);
      const logCodeVR = formatLogField_(details.projCode);
      const codeSuffixVR = logCodeVR ? ` [${logCodeVR}]` : "";
      return `Converted Pipeline Variable Retainer (${vrMonthsCount} months) to Confirmed: ${logClientVR} | ${logJobNameVR}${codeSuffixVR}`;
    }
  }

  // Standard parent Confirmed job for Fixed Retainer / Project
  const parentJob = createBlankConfirmedJob_();
  applyBaseDynamicAndCore_(parentJob);
  attachExpenseSlots_(parentJob, 0, pipelineExpenses);

  // 2. Fixed Retainer
  const keyInfoRetDur = String(makeGridAdapter_(keyInfoGrid).getA1("F18") || "Raw date rounding").trim() || "Raw date rounding";
  if (
    isFixedRetainer &&
    (!pipelineChildRows || pipelineChildRows.length === 0) &&
    effectiveStartDate &&
    effectiveStartDate !== "_SKIP_THIS_CELL_" &&
    effectiveEndDate &&
    effectiveEndDate !== "_SKIP_THIS_CELL_" &&
    effectiveRevenue &&
    effectiveRevenue !== "_SKIP_THIS_CELL_"
  ) {
    const startDate = parseDateAny_(effectiveStartDate);
    const endDate = parseDateAny_(effectiveEndDate);
    let recurringAmt = parseFloat(String(effectiveRevenue).replace(/[^0-9.-]/g, "")) || 0;
    let recurringDaysRaw = daysVal;
    if (pipelineInvoices && pipelineInvoices.inv1?.days) recurringDaysRaw = pipelineInvoices.inv1.days;
    if (recurringAmt === 0 && pipelineInvoices && (parseFloat(pipelineInvoices.inv1?.amt) || 0) > 0) {
      recurringAmt = parseFloat(pipelineInvoices.inv1.amt);
    }
    const recurringDays = safeParseDays_(recurringDaysRaw);
    const totalMonthsActual = computeInclusiveRetainerMonths_(startDate, endDate, keyInfoRetDur);
    const rowsToCreate = Math.min(totalMonthsActual, 18);

    if (totalMonthsActual >= 1 && startDate && !Number.isNaN(startDate.getTime())) {
      const rowAnchor = parentJob.sheet_row_num ? `r${parentJob.sheet_row_num}` : `id-${parentJob.id}`;
      const normFrClient = String(details.client || "").trim().toLowerCase();
      const normFrJob = String(details.jobName || "").trim().toLowerCase();
      const normFrCode = String(details.projCode || "").trim().toLowerCase();
      let frSeriesId = repo.newUuid();
      let frSeriesKey = `fr::${rowAnchor}::${normFrClient}::${normFrJob}${normFrCode ? `::${normFrCode}` : ""}`;
      const frCollision = [...repo.seriesById.values()].find(
        (s) => s?.tab_type === "confirmed" && String(s.series_key || "") === frSeriesKey
      );
      if (frCollision) {
        frSeriesKey = `${frSeriesKey}::${frSeriesId.slice(0, 8)}`;
      }
      const seriesRec = {
        id: frSeriesId,
        client_id: repo.clientId,
        client_name: repo.clientName,
        tab_type: "confirmed",
        series_type: "fixed",
        series_key: frSeriesKey,
        customer_name: String(details.client || ""),
        series_name: String(details.jobName || ""),
        project_code: String(details.projCode || ""),
        product_line: String(parentJob.product_line || ""),
        lead_source: String(parentJob.lead_source || ""),
        vat_applicable: String(parentJob.vat_applicable || "Yes"),
        start_date: formatShortDateLocal_(startDate),
        end_date: formatShortDateLocal_(endDate),
        no_end_date: Boolean(parentJob.no_end_date),
        base_revenue: recurringAmt,
        base_direct_costs: Number(parentJob.direct_costs) || 0,
        billing_interval_months: 1,
        invoice_send_day: targetDayVal,
        metadata: { source: "crm_pipeline_copy" },
      };
      repo.upsertSeries(seriesRec);
      parentJob.retainer_series_id = seriesRec.id;
      parentJob.retainer_period_ym = `${startDate.getFullYear()}-${String(startDate.getMonth() + 1).padStart(2, "0")}`;
      parentJob.sheet_child_row_count = rowsToCreate;
      parentJob.extra_fields = parentJob.extra_fields && typeof parentJob.extra_fields === "object" ? { ...parentJob.extra_fields } : {};

      for (let m = 0; m < rowsToCreate; m++) {
        const pMonthDate = new Date(startDate.getFullYear(), startDate.getMonth() + m, 1);
        const maxDaysInMonth = new Date(startDate.getFullYear(), startDate.getMonth() + m + 1, 0).getDate();
        const invDate = new Date(startDate.getFullYear(), startDate.getMonth() + m, Math.min(targetDayVal, maxDaysInMonth));
        const pVat = recurringAmt > 0 ? "Yes" : "No";
        const rowOff = m + 1;
        parentJob.extra_fields[`${rowOff}:0`] = String(details.client || "");
        parentJob.extra_fields[`${rowOff}:1`] = String(details.jobName || "");
        parentJob.extra_fields[`${rowOff}:34`] = pVat;
        const periodRec = {
          id: repo.newUuid(),
          client_id: repo.clientId,
          client_name: repo.clientName,
          job_id: parentJob.id,
          retainer_series_id: seriesRec.id,
          tab_type: "confirmed",
          period_index: m,
          period_ym: `${pMonthDate.getFullYear()}-${String(pMonthDate.getMonth() + 1).padStart(2, "0")}`,
          customer_name: String(details.client || ""),
          job_name: String(details.jobName || ""),
          vat_applicable: pVat,
          revenue: 0,
          direct_costs: 0,
          metadata: {
            sourceRowOffset: rowOff,
            childCols: {
              "0": String(details.client || ""),
              "1": String(details.jobName || ""),
              "34": pVat,
            },
          },
        };
        repo.upsertPeriod(periodRec);
        if (recurringAmt > 0) {
          const phInv = {
            id: repo.newUuid(),
            client_id: repo.clientId,
            client_name: repo.clientName,
            job_id: parentJob.id,
            retainer_period_id: periodRec.id,
            accounting_invoice_id: null,
            row_offset: rowOff,
            slot_index: 0,
            slot_order: repo.getInvoicesForJob(parentJob.id).length,
            amount: recurringAmt,
            invoice_ref: "",
            send_date: formatShortDateLocal_(invDate),
            days_to_pay: Number.isFinite(recurringDays) && recurringDays >= 0 ? recurringDays : daysVal,
            status: "",
            of_which_recharged: 0,
            cost_month: "",
            description: "",
            is_placeholder: true,
            raw_cells: [],
            custom_formulas: {},
            cell_notes: {},
            field_formulas: {},
            field_notes: {},
            semantic_formulas: {},
          };
          phInv.raw_cells = buildCompatRawCellsForInvoice(phInv, true);
          repo.upsertInvoice(phInv);
        }
      }
      repo.upsertJob("Confirmed", parentJob);

      if (isTargetJobCosting) {
        applyEvaluatedJobSemanticFormulas_(repo, parentJob);
      }

      const logClient = formatLogField_(details.client);
      const logJobName = formatLogField_(details.jobName);
      const logCode = formatLogField_(details.projCode);
      const codeSuffix = logCode ? ` [${logCode}]` : "";
      return `Converted Pipeline Job to Confirmed Retainer: ${logClient} | ${logJobName}${codeSuffix}`;
    }
  }

  repo.upsertJob("Confirmed", parentJob);

  // 3. Project Child Row Copy
  const isProject = !isRetainer;
  if (isProject && pipelineChildRows && pipelineChildRows.length > 0) {
    attachInvoiceSlots_(parentJob, 0, pipelineInvoices);
    parentJob.sheet_child_row_count = pipelineChildRows.length;
    for (let c = 0; c < pipelineChildRows.length; c++) {
      const child = pipelineChildRows[c];
      const off = c + 1;
      parentJob.extra_fields[`${off}:0`] = String(details.client || "");
      parentJob.extra_fields[`${off}:1`] = String(details.jobName || "");
      if (child.revUnevenSplit) parentJob.extra_fields[`${off}:30`] = child.revUnevenSplit;
      if (child.hasRealInv) parentJob.extra_fields[`${off}:34`] = "Yes";
      attachInvoiceSlots_(parentJob, off, child.invoices);
      attachExpenseSlots_(parentJob, off, child.expenses);
    }
    if (isTargetJobCosting) {
      applyEvaluatedJobSemanticFormulas_(repo, parentJob);
    }
    const logClient = formatLogField_(details.client);
    const logJobName = formatLogField_(details.jobName);
    const logCode = formatLogField_(details.projCode);
    const codeSuffix = logCode ? ` [${logCode}]` : "";
    return `Converted Pipeline Project (with ${pipelineChildRows.length} child rows) to Confirmed: ${logClient} | ${logJobName}${codeSuffix}`;
  }

  // 4. Manual Invoice Copy (Fallback)
  if (!isRetainer && pipelineInvoices) {
    attachInvoiceSlots_(parentJob, 0, pipelineInvoices);
  }
  if (isTargetJobCosting) {
    applyEvaluatedJobSemanticFormulas_(repo, parentJob);
  }

  const logClient = formatLogField_(details.client);
  const logJobName = formatLogField_(details.jobName);
  const logCode = formatLogField_(details.projCode);
  const codeSuffix = logCode ? ` [${logCode}]` : "";
  return `Copied Pipeline Project to Confirmed: ${logClient} | ${logJobName}${codeSuffix}`;
}

function buildPipelineJobCopyPayloads_(repo, pipeJob) {
  const periods = [...(repo.getPeriodsForJob(pipeJob.id) || [])].sort((a, b) => (Number(a.period_index) || 0) - (Number(b.period_index) || 0));
  const invs = repo.getInvoicesForJob(pipeJob.id) || [];
  const exps = repo.getExpensesForJob(pipeJob.id) || [];

  const invByOffSlot = new Map();
  let maxChildOff = periods.length;
  for (const inv of invs) {
    const off = Math.max(0, Number(inv.row_offset) || 0);
    const si = Math.max(0, Math.min(2, Number(inv.slot_index) || 0));
    invByOffSlot.set(`${off}:${si}`, inv);
    if (off > maxChildOff) maxChildOff = off;
  }
  const expByOffSlot = new Map();
  for (const exp of exps) {
    const off = Math.max(0, Number(exp.row_offset) || 0);
    const si = Math.max(0, Math.min(2, Number(exp.slot_index) || 0));
    expByOffSlot.set(`${off}:${si}`, exp);
    if (off > maxChildOff) maxChildOff = off;
  }

  const extractInvsAtOff = (off) => {
    const map = {};
    [1, 2, 3].forEach((slot) => {
      const iObj = invByOffSlot.get(`${off}:${slot - 1}`);
      map[`inv${slot}`] = iObj
        ? { amt: iObj.amount, date: iObj.send_date, status: iObj.status, ref: iObj.invoice_ref, days: iObj.days_to_pay }
        : { amt: "", date: "", status: "", ref: "", days: "" };
    });
    return map;
  };
  const extractExpsAtOff = (off) => {
    const map = {};
    [1, 2, 3].forEach((slot) => {
      const eObj = expByOffSlot.get(`${off}:${slot - 1}`);
      map[`exp${slot}`] = eObj
        ? { amt: eObj.amount, date: eObj.received_date, desc: eObj.description, id: eObj.external_app_id, status: eObj.status, days: eObj.days_to_pay, vat: eObj.vat_applicable }
        : { amt: "", date: "", desc: "", id: "", status: "", days: "", vat: "" };
    });
    return map;
  };

  const parentInvoices = extractInvsAtOff(0);
  const parentExpenses = extractExpsAtOff(0);

  const extraFields = pipeJob.extra_fields && typeof pipeJob.extra_fields === "object" ? pipeJob.extra_fields : {};
  for (const k of Object.keys(extraFields)) {
    const m = k.match(/^(\d+):/);
    if (m) {
      const off = parseInt(m[1], 10);
      if (off > maxChildOff) maxChildOff = off;
    }
  }
  maxChildOff = Math.max(maxChildOff, Number(pipeJob.sheet_child_row_count) || 0);

  const childRows = [];
  for (let off = 1; off <= maxChildOff; off++) {
    const childInvs = extractInvsAtOff(off);
    const hasRealInv = [1, 2, 3].some((slot) => {
      const v = childInvs[`inv${slot}`];
      return v && !isPlaceholderInvoice_(String(v.ref || "").trim()) && (parseFloat(v.amt) || 0) > 0;
    });
    childRows.push({
      revUnevenSplit: extraFields[`${off}:30`] || "",
      hasRealInv,
      invoices: childInvs,
      expenses: extractExpsAtOff(off),
    });
  }

  return {
    revUnevenSplit: pipeJob.uneven_split || pipeJob.raw_scalars?.["30"] || "",
    parentInvoices,
    parentExpenses,
    childRows,
  };
}

function getEffectiveMissingInCrmRule_(repo, alertAcc, stageName) {
  const isConf = stageName === "Confirmed";
  const bucketKey = isConf ? "crmConf" : "crmPipe";
  const crmDrives = String(repo?.tenantKeyInfo?.crm_drives ?? "").trim();
  const storedRules = repo?.tenantKeyInfo?.automation_config?.crm?.rules?.[bucketKey];
  if (Array.isArray(storedRules) && storedRules.length > 0) {
    const effective = resolveEffectiveCrmRuleList(bucketKey, storedRules, { crmDrives });
    const matched = effective.find((r) => r && /missing\s*job/i.test(String(r.label || "")));
    if (matched) {
      const gasAction = String(matched.gasAction || "Exclude").trim();
      const pmaAction = String(matched.pmaAction || "Include").trim();
      return {
        gasAction,
        pmaAction,
        raiseInfoAlert: pmaAction.toLowerCase() !== "ignore",
      };
    }
  }
  const nameCol = isConf ? "D" : "A";
  const gasCol = isConf ? "E" : "B";
  const pmaCol = isConf ? "F" : "C";
  for (let r = 72; r <= 79; r++) {
    const lbl = String(alertAcc.getA1(`${nameCol}${r}`) || "").trim();
    if (/missing\s*job/i.test(lbl)) {
      const gasAction = String(alertAcc.getA1(`${gasCol}${r}`) || "Exclude").trim();
      const pmaAction = String(alertAcc.getA1(`${pmaCol}${r}`) || "Include").trim();
      return {
        gasAction,
        pmaAction,
        raiseInfoAlert: pmaAction.toLowerCase() !== "ignore",
      };
    }
  }
  return {
    gasAction: "Exclude",
    pmaAction: "Include",
    raiseInfoAlert: true,
  };
}

function updateCheckedRowsOnRepo_({
  repo,
  side, // "left" | "right"
  crmCompGrid,
  alertGrid,
  keyInfoGrid,
  expectedStageName,
  nowDate = new Date(),
  allowMassDelete = false,
  pausedConfirmedCodes = null,
  crmOverridesByCode = null,
}) {
  const alertAcc = makeGridAdapter_(alertGrid);
  const kiAcc = makeGridAdapter_(keyInfoGrid);
  const crmCompAcc = makeGridAdapter_(crmCompGrid);

  const invoiceGenMode = alertAcc.getA1("B50") || "None";
  const tkiInvCfg = repo.tenantKeyInfo?.automation_config?.invoices || null;
  const retainerDay =
    readPosIntOpt(tkiInvCfg?.defaultRetainerInvoiceDate, readPosIntOpt(alertAcc.getA1("B51"), 0)) ?? 0;
  const defaultDays =
    readNonNegIntOpt(tkiInvCfg?.defaultDaysToPay, readNonNegIntOpt(alertAcc.getA1("B52"), 30)) ?? 30;
  const pipelineMode = repo.tenantKeyInfo?.crm_drives ?? kiAcc.getA1("Q9") ?? "";
  const copyToConfFlag =
    repo.tenantKeyInfo?.automation_config?.crm?.pipelineAddJobsToConf ?? alertAcc.getA1("B82") ?? "No";

  const isLeft = side === "left";
  const COLUMN_CONFIG = isLeft
    ? {
        checkboxCol: { section: "Dashboard compare", header: "Update?" },
        dataStartCol: { section: "Actions required", header: "Client" },
        idCol: { section: "Actions required", header: "Project code" },
        copiedStatusColSrc: { section: "Actions required", header: "Copied to confirmed tab?" },
        jobCol: { section: "Actions required", header: ["Job name", "Job"] },
        revenueCol: { section: "Actions required", header: "Revenue" },
        startDateCol: { section: "Actions required", header: "Start date" },
        endDateCol: { section: "Actions required", header: "End date" },
        jobTypeCol: { section: "Actions required", header: ["Project / retainer", "Type"] },
        dateConfCol: { section: "Actions required", header: "Date conf" },
        leadSrcCol: { section: "Actions required", header: "Lead src" },
        directCostsCol: { section: "Actions required", header: "Direct costs" },
        prodLineCol: { section: "Actions required", header: "Prod. line" },
      }
    : {
        checkboxCol: { section: "CRM compare", header: "Push?" },
        dataStartCol: { section: "Actions required 2", header: "Client" },
        idCol: { section: "Actions required 2", header: "Project code" },
        copiedStatusColSrc: { section: "Actions required 2", header: "Copied to confirmed tab?" },
        jobCol: { section: "Actions required 2", header: ["Job name", "Job"] },
        revenueCol: { section: "Actions required 2", header: "Revenue" },
        startDateCol: { section: "Actions required 2", header: "Start date" },
        endDateCol: { section: "Actions required 2", header: "End date" },
        jobTypeCol: { section: "Actions required 2", header: ["Project / retainer", "Type"] },
        dateConfCol: { section: "Actions required 2", header: "Date conf" },
        leadSrcCol: { section: "Actions required 2", header: "Lead src" },
        directCostsCol: { section: "Actions required 2", header: "Direct costs" },
        prodLineCol: { section: "Actions required 2", header: "Prod. line" },
      };

  const result = { count: 0, jobsToCheck: [], revertedJobs: [], deletedJobs: [], silentDeletedJobs: [], deleteBlockedJobs: [], logs: [], needsGapAudit: false, needsInvoiceGapAudit: false };
  const lastCol = crmCompAcc.getLastColumn();
  if (lastCol < 1 || crmCompAcc.getLastRow() < 5) return result;

  const sectionHeaders = crmCompAcc.getValues(4, 1, 1, lastCol)[0] || [];
  const columnHeaders = crmCompAcc.getValues(5, 1, 1, lastCol)[0] || [];
  const foundColumns = findColumnIndexes_(sectionHeaders, columnHeaders, COLUMN_CONFIG);
  if (Array.isArray(foundColumns.errorList) && foundColumns.errorList.length > 0) {
    result.logs.push(`Error: CRMComp missing required columns: ${foundColumns.errorList.join("; ")}`);
    result.hasError = true;
    result.error = `CRMComp missing required columns: ${foundColumns.errorList.join("; ")}`;
    return result;
  }
  const optionalCrmMissingCols = !isLeft
    ? findColumnIndexes_(sectionHeaders, columnHeaders, {
        missingInCrmFlagCol: { section: "CRM compare", header: ["Missing job?", "Missing job"] },
      })
    : {};
  const efSlice = !isLeft && columnHeaders.length > 137
    ? columnHeaders.slice(135, 148).map((h) => String(h || "").trim().toLowerCase())
    : [];
  const findEfCol1_ = (names, fallback1) => {
    if (efSlice.length === 0) return -1;
    const idx = efSlice.findIndex((h) => names.includes(h));
    return idx >= 0 ? 135 + idx + 1 : fallback1;
  };
  const pulseClientCol = !isLeft ? findEfCol1_(["client"], 136) : -1;
  const pulseJobCol = !isLeft ? findEfCol1_(["job name", "job"], 137) : -1;
  const pulseIdCol = !isLeft ? findEfCol1_(["project code", "code"], 138) : -1;
  const missingInCrmFlagCol = !isLeft
    ? (optionalCrmMissingCols.missingInCrmFlagCol || (columnHeaders.length > 160 ? 161 : -1))
    : -1;
  const {
    checkboxCol,
    dataStartCol,
    idCol,
    copiedStatusColSrc,
    revenueCol,
    startDateCol,
    endDateCol,
    jobCol,
    jobTypeCol,
  } = foundColumns;

  const sourceSheetName = String(crmCompAcc.getA1("B2") || "").trim();
  const modeCleanGuard = String(pipelineMode || "").trim().toLowerCase();

  if (expectedStageName && sourceSheetName !== expectedStageName) return result;
  if (sourceSheetName === "Pipeline" && modeCleanGuard !== "pipeline" && modeCleanGuard !== "pipeandconf") {
    return result;
  }
  if (sourceSheetName === "Confirmed" && modeCleanGuard !== "pipeandconf" && modeCleanGuard !== "confirmed") {
    return result;
  }

  const settings = getEffectiveCrmDiscrepancySettings_(repo, alertAcc, sourceSheetName, side);
  const normalizeHdr = (s) => String(s || "").toLowerCase().replace(/[^a-z0-9]/g, "");

  if (sourceSheetName !== "Confirmed" && sourceSheetName !== "Pipeline") {
    result.logs.push(`Error: CRM Workflow - Sheet '${sourceSheetName}' not found in Client Spreadsheet.`);
    result.hasError = true;
    result.error = `Sheet '${sourceSheetName}' not found in Client Spreadsheet.`;
    return result;
  }

  const isConfSource = sourceSheetName === "Confirmed";
  const sourceJobsList = repo.getJobs(sourceSheetName);
  const tkiJobCostingStyle = String(repo.tenantKeyInfo?.job_costing_style || "").trim().toLowerCase();
  const isJobCosting = Boolean(
    sourceJobsList.some((j) => j.is_job_costing) ||
      tkiJobCostingStyle === "jobcosting" ||
      String(kiAcc.getA1("D11") || "").trim().toLowerCase() === "jobcosting"
  );
  const sourceHeaders = buildCanonicalJobTabHeaderRow(sourceSheetName, { isJobCosting });
  const settingsToHeadersMap = getSettingsToHeadersMap_(isJobCosting);

  const excludedDataHeaders = [];
  [...(settings.exclude || []), ...(settings.ignore || [])].forEach((setting) => {
    const cleanSetting = String(setting).trim();
    if (settingsToHeadersMap[cleanSetting]) {
      settingsToHeadersMap[cleanSetting].forEach((h) => excludedDataHeaders.push(normalizeHdr(h)));
    }
  });

  const copiedStatusColDest =
    sourceSheetName === "Pipeline"
      ? (() => {
          const idx = sourceHeaders.findIndex((h) => normalizeHdr(h) === "copiedtoconfirmedtab");
          return idx !== -1 ? idx + 1 : -1;
        })()
      : -1;

  let actualSourceIdCol = sourceHeaders.findIndex((h) => normalizeHdr(h) === "projectcode") + 1;
  if (actualSourceIdCol === 0) actualSourceIdCol = 3;
  const sourceDataStartCol = 1;
  const discrepancyDataNumCols = 40;

  const discrepancyRows = crmCompAcc.getValues(6, 1, Math.min(1001, Math.max(0, crmCompAcc.getLastRow() - 5)), lastCol);
  const crmColPresence =
    sourceSheetName === "Pipeline"
      ? getCrmSourceColumnPresence_(discrepancyRows, columnHeaders)
      : { hasAnyRevenue: false, hasAnyLikelihood: false };

  const { placed, maxRow } = getTabRowPlacement_(repo, sourceSheetName);
  const placedByCode = new Map();
  const placedListByCode = new Map();
  const placedByRowNum = new Map();
  let activeSourceCount = 0;
  for (const pj of placed) {
    placedByRowNum.set(pj.baseRow, pj);
    const codeU = String(pj.job.project_code || "").trim().toUpperCase();
    if (codeU) {
      activeSourceCount++;
      if (!placedByCode.has(codeU)) placedByCode.set(codeU, pj);
      if (!placedListByCode.has(codeU)) placedListByCode.set(codeU, []);
      placedListByCode.get(codeU).push(pj);
    }
  }

  const minStartRow = sourceSheetName === "Pipeline" ? 6 : (isLeft ? 3 : 2);
  let nextAvailableRow = Math.max(minStartRow, maxRow + 1);
  if (nextAvailableRow < minStartRow) nextAvailableRow = minStartRow;

  // Build blank-code pipeline candidates identically to `buildBlankCodePipelineCandidates_`
  const blankCodeCandidates = [];
  if (isLeft && sourceSheetName === "Pipeline") {
    for (const pj of placed) {
      const code = String(pj.job.project_code || "").trim();
      if (code) continue;
      const client = String(pj.job.customer_name || "").trim();
      const job = String(pj.job.job_name || "").trim();
      if (!client && !job) continue;
      blankCodeCandidates.push({
        rowNum: pj.baseRow,
        jobObj: pj.job,
        claimed: false,
        client,
        job,
        revenue: readJobColForComparison_(pj.job, 32),
        startDate: readJobColForComparison_(pj.job, 37),
        endDate: readJobColForComparison_(pj.job, 38),
        likelihood: readJobColForComparison_(pj.job, 39),
      });
    }
  }

  const pendingCrmDeals = [];
  if (isLeft && sourceSheetName === "Pipeline" && blankCodeCandidates.length > 0) {
    const likelColSrc = findColumnIndexes_(sectionHeaders, columnHeaders, {
      likelCol: { section: "Actions required", header: ["% likel.", "Likelihood"] },
    }).likelCol;
    for (let k = 0; k < discrepancyRows.length; k++) {
      if (discrepancyRows[k][checkboxCol - 1] !== true) continue;
      const pCode = String(discrepancyRows[k][idCol - 1] || "").trim().toUpperCase();
      if (!pCode || placedByCode.has(pCode)) continue;
      pendingCrmDeals.push({
        code: pCode,
        client: dataStartCol > 0 ? discrepancyRows[k][dataStartCol - 1] : "",
        job: jobCol > 0 ? discrepancyRows[k][jobCol - 1] : "",
        revenue: revenueCol > 0 ? discrepancyRows[k][revenueCol - 1] : "",
        startDate: startDateCol > 0 ? discrepancyRows[k][startDateCol - 1] : "",
        endDate: endDateCol > 0 ? discrepancyRows[k][endDateCol - 1] : "",
        likelihood: likelColSrc > 0 ? discrepancyRows[k][likelColSrc - 1] : "",
      });
    }
  }

  const missingInCrmRule = !isLeft
    ? getEffectiveMissingInCrmRule_(repo, alertAcc, sourceSheetName)
    : { gasAction: "Exclude", pmaAction: "Include", raiseInfoAlert: false };
  const missingInCrmGasInclude =
    !isLeft && String(missingInCrmRule.gasAction || "").trim().toLowerCase() === "include";

  const isEligibleMissingInCrmDeleteRow_ = (row) => {
    if (!missingInCrmGasInclude || missingInCrmFlagCol <= 0 || pulseIdCol <= 0) return false;
    if (Number(row[missingInCrmFlagCol - 1]) !== 1) return false;
    const rawCode = String(row[pulseIdCol - 1] || "").trim().toUpperCase();
    if (!rawCode) return false;
    const ov = crmOverridesByCode instanceof Map
      ? crmOverridesByCode.get(normalizeOverrideProjectCode(rawCode))
      : null;
    if (ov?.stage_override?.forcedStage) return false;
    const candList = placedListByCode.get(rawCode) || [];
    if (candList.length !== 1) return false;
    const targetJob = candList[0].job;
    if (
      sourceSheetName === "Pipeline" &&
      isPipelineJobSuppressed(targetJob.likelihood_pct, targetJob.copied_to_confirmed)
    ) {
      return false;
    }
    if (jobHasRealLinkedInvoice_(repo, targetJob) || jobHasRealLinkedExpense_(repo, targetJob)) {
      return false;
    }
    return true;
  };

  if (sourceSheetName === "Confirmed" || sourceSheetName === "Pipeline") {
    let checkedDeleteCount = 0;
    for (let k = 0; k < discrepancyRows.length; k++) {
      const dr = discrepancyRows[k];
      if (dr[checkboxCol - 1] !== true) continue;
      if (sourceSheetName === "Confirmed" && String(dr[copiedStatusColSrc - 1]) === "DELETE") {
        checkedDeleteCount++;
      } else if (isEligibleMissingInCrmDeleteRow_(dr)) {
        checkedDeleteCount++;
      }
    }
    if (
      !allowMassDelete &&
      (checkedDeleteCount >= 10 || (checkedDeleteCount >= 5 && checkedDeleteCount / Math.max(1, activeSourceCount) >= 0.5))
    ) {
      return {
        ...result,
        hasError: true,
        massDeleteBlocked: true,
        error: `CRM mass-DELETE circuit breaker tripped: ${checkedDeleteCount} DELETE rows out of ${activeSourceCount} active ${sourceSheetName} jobs.`,
      };
    }
  }

  const confirmedHeaders = isConfSource
    ? sourceHeaders
    : buildCanonicalJobTabHeaderRow("Confirmed", {
        isJobCosting: Boolean(
          repo.confirmedJobs.some((j) => j.is_job_costing) ||
            tkiJobCostingStyle === "jobcosting" ||
            String(kiAcc.getA1("D11") || "").trim().toLowerCase() === "jobcosting"
        ),
      });
  const isTargetJobCosting = isJobCostingSheet_(confirmedHeaders, kiAcc);
  const loggedMultiRowSplitCodes = new Set();

  for (let i = 0; i < discrepancyRows.length; i++) {
    const row = discrepancyRows[i];
    if (row[checkboxCol - 1] !== true) continue;

    if (!isLeft && missingInCrmFlagCol > 0 && Number(row[missingInCrmFlagCol - 1]) === 1 && missingInCrmGasInclude) {
      const rawPulseCode = pulseIdCol > 0 ? row[pulseIdCol - 1] : "";
      if (!rawPulseCode || String(rawPulseCode).trim() === "") {
        crmCompAcc.setCell(i + 6, checkboxCol, false);
        continue;
      }
      const missingCodeU = String(rawPulseCode).trim().toUpperCase();
      const pClient = (pulseClientCol > 0 ? row[pulseClientCol - 1] : "") || "Unknown";
      const pJob = (pulseJobCol > 0 ? row[pulseJobCol - 1] : "") || "Unknown";
      const ov = crmOverridesByCode instanceof Map
        ? crmOverridesByCode.get(normalizeOverrideProjectCode(missingCodeU))
        : null;
      if (ov?.stage_override?.forcedStage) {
        crmCompAcc.setCell(i + 6, checkboxCol, false);
        continue;
      }
      const candList = placedListByCode.get(missingCodeU) || [];
      if (candList.length === 0) {
        crmCompAcc.setCell(i + 6, checkboxCol, false);
        continue;
      }
      if (candList.length > 1) {
        if (!loggedMultiRowSplitCodes.has(missingCodeU)) {
          loggedMultiRowSplitCodes.add(missingCodeU);
          result.logs.push(
            `[CRM Multi-Row Split Guard] Skipped auto-removing ${sourceSheetName} jobs for code ${missingCodeU} (${candList.length} Pulse ${sourceSheetName} rows share this project code); review in Triage.`
          );
        }
        crmCompAcc.setCell(i + 6, checkboxCol, false);
        continue;
      }
      const targetPlaced = candList[0];
      if (
        sourceSheetName === "Pipeline" &&
        isPipelineJobSuppressed(targetPlaced.job.likelihood_pct, targetPlaced.job.copied_to_confirmed)
      ) {
        crmCompAcc.setCell(i + 6, checkboxCol, false);
        continue;
      }
      if (jobHasRealLinkedInvoice_(repo, targetPlaced.job) || jobHasRealLinkedExpense_(repo, targetPlaced.job)) {
        result.deleteBlockedJobs.push({ job: targetPlaced.job, code: missingCodeU });
        result.logs.push(
          `[CRM Delete Guard] Kept ${sourceSheetName} job (${formatLogField_(pClient)} | ${formatLogField_(pJob)} [${missingCodeU}]) because it has linked accounting invoices or expenses.`
        );
        crmCompAcc.setCell(i + 6, checkboxCol, false);
        continue;
      }
      repo.removeJob(targetPlaced.job.id);
      placedListByCode.delete(missingCodeU);
      placedByCode.delete(missingCodeU);
      if (missingInCrmRule.raiseInfoAlert) {
        result.deletedJobs.push(missingCodeU);
        result.logs.push(
          `[${sourceSheetName}] Deleted Job (Missing from CRM): Row ${targetPlaced.baseRow}, ${pClient} | ${pJob} (ID: ${missingCodeU})`
        );
      } else {
        result.silentDeletedJobs.push(missingCodeU);
        result.logs.push(
          `[${sourceSheetName}] Auto-removed missing CRM job (no alert): Row ${targetPlaced.baseRow}, ${pClient} | ${pJob} (ID: ${missingCodeU})`
        );
      }
      result.count++;
      crmCompAcc.setCell(i + 6, checkboxCol, false);
      continue;
    }

    const rawUniqueId = row[idCol - 1];
    if (!rawUniqueId || String(rawUniqueId).trim() === "") {
      crmCompAcc.setCell(i + 6, checkboxCol, false);
      continue;
    }

    const uniqueIdToFind = String(rawUniqueId).trim().toUpperCase();
    const clientName = dataStartCol > 0 ? row[dataStartCol - 1] : "Unknown";
    const jobName = jobCol > 0 ? row[jobCol - 1] : "Unknown";
    const dataToCopy = row.slice(dataStartCol - 1, dataStartCol - 1 + discrepancyDataNumCols);
    const sourceValue = String(row[copiedStatusColSrc - 1]);
    let isDeletion = false;
    let wasUpdated = false;

    if (sourceSheetName === "Confirmed" && sourceValue === "DELETE") {
      const candList = placedListByCode.get(uniqueIdToFind) || [];
      let targetIdx = -1;
      if (candList.length === 1) {
        targetIdx = 0;
      } else if (candList.length > 1) {
        const rowJobStr = jobCol > 0 ? String(row[jobCol - 1] ?? "").trim().toLowerCase() : "";
        const rawSD = startDateCol > 0 ? row[startDateCol - 1] : "";
        const parsedSD = parseDateAny_(rawSD);
        const rowStartStr = (parsedSD ? toSheetDateFormat(parsedSD) : formatShortDateLocal_(rawSD)).toLowerCase();
        targetIdx = candList.findIndex((p) => {
          const jName = String(p.job?.job_name || "").trim().toLowerCase();
          const jSd = String(p.job?.start_date || "").trim().toLowerCase();
          return (!rowJobStr || jName === rowJobStr) && (!rowStartStr || jSd === rowStartStr);
        });
        if (targetIdx === -1 && rowStartStr) {
          targetIdx = candList.findIndex((p) => String(p.job?.start_date || "").trim().toLowerCase() === rowStartStr);
        }
        if (targetIdx === -1 && rowJobStr) {
          targetIdx = candList.findIndex((p) => String(p.job?.job_name || "").trim().toLowerCase() === rowJobStr);
        }
        if (targetIdx === -1) targetIdx = 0;
      }
      const targetPlaced = targetIdx >= 0 ? candList[targetIdx] : null;
      if (targetPlaced) {
        const hasLinkedActuals =
          jobHasRealLinkedInvoice_(repo, targetPlaced.job) || jobHasRealLinkedExpense_(repo, targetPlaced.job);
        if (hasLinkedActuals) {
          result.deleteBlockedJobs.push({ job: targetPlaced.job, code: uniqueIdToFind });
          result.logs.push(
            `[CRM Delete Guard] Kept Confirmed job (${formatLogField_(clientName)} | ${formatLogField_(jobName)} [${uniqueIdToFind}]) because it has linked accounting invoices or expenses.`
          );
          crmCompAcc.setCell(i + 6, checkboxCol, false);
          continue;
        }
        repo.removeJob(targetPlaced.job.id);
        candList.splice(targetIdx, 1);
        if (candList.length === 0) {
          placedListByCode.delete(uniqueIdToFind);
          placedByCode.delete(uniqueIdToFind);
        } else {
          placedByCode.set(uniqueIdToFind, candList[0]);
        }
        result.deletedJobs.push(uniqueIdToFind);
        result.logs.push(
          isLeft
            ? `Deleted Confirmed Job: Row ${targetPlaced.baseRow}, ${clientName} (ID: ${uniqueIdToFind})`
            : `[${sourceSheetName}] Deleted Job: Row ${targetPlaced.baseRow}, ${clientName} | ${jobName} (ID: ${uniqueIdToFind})`
        );
        isDeletion = true;
        wasUpdated = true;
      }
    }

    if (!isDeletion) {
      const sameCodePlacedList = placedListByCode.get(uniqueIdToFind) || [];
      if (sameCodePlacedList.length > 1) {
        if (!loggedMultiRowSplitCodes.has(uniqueIdToFind)) {
          loggedMultiRowSplitCodes.add(uniqueIdToFind);
          result.logs.push(
            `[CRM Multi-Row Split Guard] Skipped auto-updating ${sourceSheetName} jobs for code ${uniqueIdToFind} (${sameCodePlacedList.length} Pulse ${sourceSheetName} rows share this project code); review in Triage.`
          );
        }
        crmCompAcc.setCell(i + 6, checkboxCol, false);
        continue;
      }

      let targetPlaced = placedByCode.get(uniqueIdToFind) || null;
      let autoLinkedNote = "";
      let wasNewlyCreatedInThisRow = false;

      if (isLeft && !targetPlaced && sourceSheetName === "Pipeline" && blankCodeCandidates.length > 0) {
        const likelColSrc = findColumnIndexes_(sectionHeaders, columnHeaders, {
          likelCol: { section: "Actions required", header: ["% likel.", "Likelihood"] },
        }).likelCol;
        const matchedCand = findClearBlankCodePipelineMatch_(
          blankCodeCandidates,
          {
            code: searchIdSafe_(uniqueIdToFind),
            client: clientName,
            job: jobName,
            revenue: revenueCol > 0 ? row[revenueCol - 1] : "",
            startDate: startDateCol > 0 ? row[startDateCol - 1] : "",
            endDate: endDateCol > 0 ? row[endDateCol - 1] : "",
            likelihood: likelColSrc > 0 ? row[likelColSrc - 1] : "",
          },
          pendingCrmDeals
        );
        if (matchedCand) {
          matchedCand.claimed = true;
          writeJobColFromCrmCell_(repo, matchedCand.jobObj, actualSourceIdCol - 1, uniqueIdToFind, { isTextCol: true });
          repo.upsertJob("Pipeline", matchedCand.jobObj);
          targetPlaced = placedByRowNum.get(matchedCand.rowNum) || { baseRow: matchedCand.rowNum, job: matchedCand.jobObj };
          placedByCode.set(uniqueIdToFind, targetPlaced);
          autoLinkedNote = `Auto-linked blank-code Row ${matchedCand.rowNum} -> ${uniqueIdToFind}`;
          wasUpdated = true;
        }
      }

      if (targetPlaced) {
        const targetJob = targetPlaced.job;
        const targetRow = targetPlaced.baseRow;
        const existingValues = buildJobComparisonRow40_(targetJob);
        const rowChanges = autoLinkedNote ? [autoLinkedNote] : [];

        const jobIndexOffset = jobCol > 0 ? jobCol - dataStartCol : -1;
        const revIndexOffset = revenueCol > 0 ? revenueCol - dataStartCol : -1;
        const startIndexOffset = startDateCol > 0 ? startDateCol - dataStartCol : -1;

        const oldClient = String(existingValues[0] || "").trim().toLowerCase();
        const oldJob = jobIndexOffset >= 0 ? String(existingValues[jobIndexOffset] || "").trim().toLowerCase() : "";
        const newClient = String(dataToCopy[0] || "").trim();
        const newJob = jobIndexOffset >= 0 ? String(dataToCopy[jobIndexOffset] || "").trim() : "";

        const clientChanged =
          valuesAreDifferent_(existingValues[0], dataToCopy[0], undefined, { textOnly: true }) &&
          newClient.toUpperCase() !== "IGNORE" &&
          newClient.toUpperCase() !== "<IGNORE>";
        const jobChanged =
          jobIndexOffset >= 0 &&
          valuesAreDifferent_(existingValues[jobIndexOffset], dataToCopy[jobIndexOffset], undefined, { textOnly: true }) &&
          newJob.toUpperCase() !== "IGNORE" &&
          newJob.toUpperCase() !== "<IGNORE>";
        const protectConfirmedClient =
          sourceSheetName === "Confirmed" && clientChanged
            ? jobHasRealLinkedInvoice_(repo, targetJob)
            : false;
        const effectiveClientChanged = clientChanged && !protectConfirmedClient;

        let touchedJcInput = false;
        for (let j = 0; j < discrepancyDataNumCols; j++) {
          const headerIndex = dataStartCol - 1 + j;
          const crmHeader = normalizeHdr(columnHeaders[headerIndex]);
          const destHeader = normalizeHdr(sourceHeaders[j]);
          if (excludedDataHeaders.includes(crmHeader) || excludedDataHeaders.includes(destHeader)) continue;
          if (protectConfirmedClient && (destHeader === "client" || j === 0)) continue;

          const cNameStr = String(dataToCopy[0] === null || dataToCopy[0] === undefined ? "" : dataToCopy[0]).trim();
          const jNameStr =
            jobIndexOffset >= 0 && dataToCopy[jobIndexOffset] !== null && dataToCopy[jobIndexOffset] !== undefined
              ? String(dataToCopy[jobIndexOffset]).trim()
              : "";
          const hasMatchedCrmIdentity = Boolean(
            uniqueIdToFind &&
              ((cNameStr && cNameStr.toUpperCase() !== "IGNORE" && cNameStr.toUpperCase() !== "<IGNORE>") ||
                (jNameStr && jNameStr.toUpperCase() !== "IGNORE" && jNameStr.toUpperCase() !== "<IGNORE>"))
          );
          const blankZeroRes = resolvePipelineBlankZeroCell_({
            sourceSheetName,
            rawIncoming: dataToCopy[j],
            crmHeader,
            destHeader,
            isJobCosting,
            hasMatchedCrmIdentity,
            crmColPresence,
            existingVal: existingValues[j],
            uniqueIdToFind,
          });
          const effectiveVal = blankZeroRes.effectiveVal;
          const effectiveIncomingStr = blankZeroRes.effectiveIncomingStr;

          const colToUpdate = sourceDataStartCol + j;
          const isCrmTextCol = [1, 2, 3, 5, 37].includes(colToUpdate) || colToUpdate === actualSourceIdCol;
          const isCrmNumericCol = [9, 10, 11, 13, 17, 20, 33, 34, 40].includes(colToUpdate);
          if (
            valuesAreDifferent_(existingValues[j], effectiveVal, undefined, { textOnly: isCrmTextCol, numericOnly: isCrmNumericCol }) &&
            effectiveIncomingStr !== "IGNORE" &&
            effectiveIncomingStr !== "<IGNORE>" &&
            effectiveIncomingStr !== ""
          ) {
            if (isJobCosting && [11, 13, 14, 15, 34, 41].includes(colToUpdate)) continue;
            if (sourceSheetName === "Confirmed" && colToUpdate === 36) continue;
            writeJobColFromCrmCell_(repo, targetJob, colToUpdate - 1, effectiveVal, { isTextCol: isCrmTextCol });
            if (CRM_INVOICE_GAP_IMPACT_COLS_1BASED_.has(colToUpdate)) {
              result.needsInvoiceGapAudit = true;
            }
            if (isJobCosting && [11, 17, 33].includes(colToUpdate)) {
              touchedJcInput = true;
            }
            wasUpdated = true;

            const oldVal =
              existingValues[j] instanceof Date
                ? formatGasDate(existingValues[j], DEFAULT_TZ, "dd/MM/yy")
                : existingValues[j];
            const newVal = formatDateDdMmYyOrPass_(effectiveVal, existingValues[j], DEFAULT_TZ);
            let logString = blankZeroRes.canCoerceBlankToZero
              ? `${destHeader}: '${oldVal}' -> '0' (CRM blank)`
              : `${destHeader}: '${oldVal}' -> '${newVal}'`;
            if (!blankZeroRes.canCoerceBlankToZero && String(oldVal).trim() !== "" && String(newVal).trim() === "") {
              logString = `⚠️ WARNING: CRM wiped data blank! ${logString}`;
            }
            rowChanges.push(logString);
          }
        }

        if (isJobCosting && touchedJcInput) {
          ensureJobCostingSemanticFormulasLocal_(targetJob, sourceSheetName === "Confirmed", false, {
            isExistingJob: true,
            commissionsEnabled: Boolean(repo?.tenantKeyInfo?.key_info_extra?.commissions?.enabled),
          });
          applyEvaluatedJobSemanticFormulas_(repo, targetJob);
        }

        if (effectiveClientChanged || jobChanged) {
          let cascadeCount = 0;
          const childPeriods = repo.getPeriodsForJob(targetJob.id) || [];
          const sortedPeriods = [...childPeriods].sort((a, b) => (Number(a.period_index) || 0) - (Number(b.period_index) || 0));
          for (let pi = 0; pi < sortedPeriods.length; pi++) {
            const p = sortedPeriods[pi];
            const cClient = String(p.customer_name || p.metadata?.childCols?.["0"] || "").trim().toLowerCase();
            const cJob = String(p.job_name || p.metadata?.childCols?.["1"] || "").trim().toLowerCase();
            if (cClient !== oldClient || cJob !== oldJob) break;
            const cRev = Number(p.revenue) || 0;
            if (cRev > 0 || (p.start_date && String(p.start_date).trim() !== "")) break;
            if (!p.metadata) p.metadata = {};
            if (!p.metadata.childCols) p.metadata.childCols = {};
            if (effectiveClientChanged) {
              p.customer_name = sanitizeSheetCell_(newClient);
              p.metadata.childCols["0"] = sanitizeSheetCell_(newClient);
            }
            if (jobChanged) {
              p.job_name = sanitizeSheetCell_(newJob);
              p.metadata.childCols["1"] = sanitizeSheetCell_(newJob);
            }
            repo.upsertPeriod(p);
            cascadeCount++;
          }
          if (sortedPeriods.length === 0 && Number(targetJob.sheet_child_row_count || 0) > 0) {
            const extra = targetJob.extra_fields && typeof targetJob.extra_fields === "object" ? targetJob.extra_fields : {};
            const maxOff = Number(targetJob.sheet_child_row_count) || 0;
            for (let off = 1; off <= maxOff; off++) {
              const cClient = String(extra[`${off}:0`] || "").trim().toLowerCase();
              const cJob = String(extra[`${off}:1`] || "").trim().toLowerCase();
              if (cClient !== oldClient || cJob !== oldJob) break;
              const cRev = parseFloat(String(extra[`${off}:32`] || "").replace(/[^0-9.-]/g, "")) || 0;
              const cStart = extra[`${off}:37`] || "";
              if (cRev > 0 || (cStart && String(cStart).trim() !== "")) break;
              if (effectiveClientChanged) extra[`${off}:0`] = sanitizeSheetCell_(newClient);
              if (jobChanged) extra[`${off}:1`] = sanitizeSheetCell_(newJob);
              cascadeCount++;
            }
          }
          if (cascadeCount > 0) rowChanges.push(`Cascaded name updates to ${cascadeCount} child row(s)`);
        }

        if (sourceSheetName === "Pipeline" && copiedStatusColDest > 0 && copiedStatusColSrc > 0) {
          const destValue = String(targetJob.copied_to_confirmed ?? "");
          if (valuesAreDifferent_(sourceValue, destValue)) {
            const inConf = repo.confirmedJobs.some(
              (cj) => String(cj.project_code || "").trim().toUpperCase() === uniqueIdToFind
            );
            if (!(destValue === "Yes" && sourceValue === "No" && inConf)) {
              repo.syncJobRawScalars(targetJob, { copied_to_confirmed: sourceValue });
              wasUpdated = true;
              const changeReason = destValue === "Yes" && sourceValue === "No" ? " (Reverted by Source)" : "";
              rowChanges.push(`Copied Status: '${destValue}' -> '${sourceValue}'${changeReason}`);
              if (sourceValue === "Yes") result.jobsToCheck.push(uniqueIdToFind);
              if (destValue === "Yes" && sourceValue === "No") result.revertedJobs.push(uniqueIdToFind);
            }
          }
        }

        if (wasUpdated) {
          repo.upsertJob(sourceSheetName, targetJob);
          result.logs.push(
            isLeft
              ? `Updated ${sourceSheetName}: Row ${targetRow}, ${formatLogField_(clientName)} | ${formatLogField_(jobName)} - ${rowChanges.join(", ")}`
              : `[${sourceSheetName}] Updated: Row ${targetRow}, ${formatLogField_(clientName)} | ${formatLogField_(jobName)} - ${rowChanges.join(", ")}`
          );
        }
      } else {
        if (
          sourceSheetName === "Confirmed" &&
          pausedConfirmedCodes instanceof Set &&
          pausedConfirmedCodes.has(uniqueIdToFind)
        ) {
          result.logs.push(
            `[CRM Closed-Month Guard] Paused creating Confirmed Job (${formatLogField_(clientName)} | ${formatLogField_(jobName)} [${uniqueIdToFind}]) because dates fall in an already-closed month.`
          );
          crmCompAcc.setCell(i + 6, checkboxCol, false);
          continue;
        }

        const nextSort = repo.getJobs(sourceSheetName).reduce((mx, j) => Math.max(mx, Number(j.sort_order) || 0), -1) + 1;
        const createdRowNum = nextAvailableRow++;
        const newJob = {
          id: repo.newUuid(),
          client_id: repo.clientId,
          client_name: repo.clientName,
          tab_type: sourceSheetName === "Pipeline" ? "pipeline" : "confirmed",
          retainer_series_id: null,
          retainer_period_ym: "",
          sort_order: nextSort,
          sheet_row_num: repo.sheetBridgeMode === "off" ? null : createdRowNum,
          sheet_child_row_count: 0,
          customer_name: "",
          job_name: "",
          project_code: "",
          lead_owner: "",
          date_confirmed: "",
          lead_source: "",
          job_type: "Project",
          product_line: "",
          vat_applicable: "Yes",
          revenue: 0,
          direct_costs: 0,
          recharged_expenses: 0,
          start_date: "",
          end_date: "",
          no_end_date: false,
          likelihood_pct: null,
          copied_to_confirmed: "",
          is_job_costing: isJobCosting,
          jc_start_date: "",
          jc_end_date: "",
          jc_fixed_variable: "",
          jc_job_revenue: null,
          jc_likelihood_input: null,
          jc_contractor_costs: null,
          jc_external_costs: null,
          jc_prop_succ_fee_pct: null,
          jc_prop_succ_fee_rec: "",
          jc_inv_no: "",
          uneven_split: "",
          raw_scalars: {},
          extra_fields: {},
          custom_formulas: {},
          cell_notes: {},
          field_formulas: {},
          field_notes: {},
          semantic_formulas: {},
        };
        if (isJobCosting) {
          ensureJobCostingSemanticFormulasLocal_(newJob, sourceSheetName === "Confirmed", false, {
            commissionsEnabled: Boolean(repo?.tenantKeyInfo?.key_info_extra?.commissions?.enabled),
          });
        }

        for (let j = 0; j < discrepancyDataNumCols; j++) {
          const val = dataToCopy[j];
          const str = String(val).trim().toUpperCase();
          const destColAbs = sourceDataStartCol + j;
          if (isJobCosting && [11, 13, 14, 15, 34, 41].includes(destColAbs)) continue;
          if (str !== "IGNORE" && str !== "<IGNORE>" && str !== "") {
            const isCrmTextCol = [1, 2, 3, 5, 37].includes(destColAbs) || destColAbs === actualSourceIdCol;
            writeJobColFromCrmCell_(repo, newJob, destColAbs - 1, val, { isTextCol: isCrmTextCol });
          }
        }
        if (sourceSheetName === "Confirmed") {
          const destDateConfCol = sourceHeaders.findIndex((h) => String(h || "").trim().toLowerCase() === "date conf");
          if (destDateConfCol !== -1) {
            writeJobColFromCrmCell_(repo, newJob, destDateConfCol, nowDate);
          }
        }
        if (isJobCosting) {
          applyEvaluatedJobSemanticFormulas_(repo, newJob);
        }

        repo.upsertJob(sourceSheetName, newJob);
        const createdPlaced = { baseRow: createdRowNum, job: newJob };
        placedByCode.set(uniqueIdToFind, createdPlaced);
        targetPlaced = createdPlaced;
        wasUpdated = true;
        wasNewlyCreatedInThisRow = true;
        result.needsInvoiceGapAudit = true;

        result.logs.push(
          isLeft
            ? `Created New ${sourceSheetName} Job: Row ${createdRowNum}, ${formatLogField_(clientName)} | ${formatLogField_(jobName)}`
            : `[${sourceSheetName}] Created New Job: Row ${createdRowNum}, ${formatLogField_(clientName)} | ${formatLogField_(jobName)}`
        );
      }

      // Copy Pipeline -> Confirmed
      const isPipeline = sourceSheetName === "Pipeline";
      const modeClean = String(pipelineMode).trim().toLowerCase();
      const isPipelineMode = modeClean === "pipeline" || modeClean === "pipeandconf";
      const isCopyEnabled = String(copyToConfFlag).trim().toLowerCase() === "yes";
      const isReadyToCopy = String(sourceValue).trim().toLowerCase() === "yes";

      let alreadyMarkedCopiedAndInConfirmed = false;
      if (isPipeline && isPipelineMode && isCopyEnabled && isReadyToCopy && targetPlaced && copiedStatusColDest > 0) {
        const existingCopiedVal = String(targetPlaced.job.copied_to_confirmed || "").trim().toLowerCase();
        const inConf = repo.confirmedJobs.some(
          (cj) => String(cj.project_code || "").trim().toUpperCase() === uniqueIdToFind
        );
        if (existingCopiedVal === "yes" && inConf) alreadyMarkedCopiedAndInConfirmed = true;
      }

      if (isPipeline && isPipelineMode && isCopyEnabled && isReadyToCopy && !alreadyMarkedCopiedAndInConfirmed) {
        if (pausedConfirmedCodes instanceof Set && pausedConfirmedCodes.has(uniqueIdToFind)) {
          result.logs.push(
            `[CRM Closed-Month Guard] Paused copying Confirmed Job (${formatLogField_(clientName)} | ${formatLogField_(jobName)} [${uniqueIdToFind}]) because dates fall in an already-closed month.`
          );
        } else {
          const dynamicData = {};
          for (let j = 0; j < discrepancyDataNumCols; j++) {
            const headerIndex = dataStartCol - 1 + j;
            const crmHeaderRaw = String(columnHeaders[headerIndex] || "").trim();
            if (!crmHeaderRaw) continue;
            const val = dataToCopy[j];
            const str = String(val).trim().toUpperCase();
            if (str !== "" && str !== "IGNORE" && str !== "<IGNORE>") {
              dynamicData[crmHeaderRaw] = val;
            }
          }
          const sanitizeIgnore = (val) => {
            const str = String(val).trim().toUpperCase();
            return str === "IGNORE" || str === "<IGNORE>" ? "_SKIP_THIS_CELL_" : val;
          };

          if (targetPlaced?.job) {
            const skipFallbackNorms = new Set(["copiedtoconfirmedtab", "likel", "likelihood", "dateoriginallyaddedtopipeline", "dateadded", "dateaddedtopipeline"]);
            for (let colIdx = 0; colIdx < Math.min(40, sourceHeaders.length); colIdx++) {
              const hdr = String(sourceHeaders[colIdx] || "").trim();
              if (!hdr) continue;
              const hNorm = normalizeHdr(hdr);
              if (skipFallbackNorms.has(hNorm)) continue;
              const hasDyn = Object.keys(dynamicData).some((k) => normalizeHdr(k) === hNorm);
              if (!hasDyn) {
                const pipeVal = readJobColForComparison_(targetPlaced.job, colIdx);
                if (pipeVal !== "" && pipeVal !== null && pipeVal !== undefined) {
                  dynamicData[hdr] = pipeVal;
                }
              }
            }
          }

          const pipeJobFallback = targetPlaced?.job || null;
          const rawRev = revenueCol > 0 ? sanitizeIgnore(row[revenueCol - 1]) : "";
          const rawStart = startDateCol > 0 ? sanitizeIgnore(row[startDateCol - 1]) : "";
          const rawEnd = endDateCol > 0 ? sanitizeIgnore(row[endDateCol - 1]) : "";
          const rawClient = sanitizeIgnore(clientName);
          const rawJobName = sanitizeIgnore(jobName);
          const rawJobType = jobTypeCol > 0 ? sanitizeIgnore(String(row[jobTypeCol - 1])) : "Project";

          const jobDetails = {
            client: rawClient !== "_SKIP_THIS_CELL_" ? rawClient : (pipeJobFallback?.customer_name || "_SKIP_THIS_CELL_"),
            jobName: rawJobName !== "_SKIP_THIS_CELL_" ? rawJobName : (pipeJobFallback?.job_name || "_SKIP_THIS_CELL_"),
            projCode: uniqueIdToFind,
            revenue: rawRev !== "_SKIP_THIS_CELL_" ? rawRev : (pipeJobFallback ? readJobColForComparison_(pipeJobFallback, 32) : "_SKIP_THIS_CELL_"),
            startDate: rawStart !== "_SKIP_THIS_CELL_" ? rawStart : (pipeJobFallback ? readJobColForComparison_(pipeJobFallback, 37) : "_SKIP_THIS_CELL_"),
            endDate: rawEnd !== "_SKIP_THIS_CELL_" ? rawEnd : (pipeJobFallback ? readJobColForComparison_(pipeJobFallback, 38) : "_SKIP_THIS_CELL_"),
            jobType: rawJobType !== "_SKIP_THIS_CELL_" ? rawJobType : (pipeJobFallback?.job_type || "Project"),
            dateConf: new Date(nowDate),
            dynamicPayload: dynamicData,
          };

          let pipelineInvoiceData = null;
          let pipelineExpenseData = null;
          let pipelineChildRows = null;
          if (targetPlaced?.job) {
            const built = buildPipelineJobCopyPayloads_(repo, targetPlaced.job);
            jobDetails.revUnevenSplit = built.revUnevenSplit;
            pipelineInvoiceData = built.parentInvoices;
            pipelineExpenseData = built.parentExpenses;
            pipelineChildRows = built.childRows;
          }

          const copyLog = copyPipelineJobToConfirmedPure_({
            repo,
            confirmedHeaders,
            isTargetJobCosting,
            details: jobDetails,
            pipelineInvoices: pipelineInvoiceData,
            pipelineExpenses: pipelineExpenseData,
            retainerDay,
            defaultDays,
            pipelineChildRows,
            nowDate,
            keyInfoGrid,
          });

          if (!copyLog.includes("Error") && !copyLog.includes("Skipped")) {
            if (wasNewlyCreatedInThisRow || !pipelineInvoiceData) {
              result.needsGapAudit = true;
            }
            if (copiedStatusColDest > 0 && targetPlaced?.job) {
              repo.syncJobRawScalars(targetPlaced.job, { copied_to_confirmed: "Yes" });
              repo.upsertJob("Pipeline", targetPlaced.job);
              result.jobsToCheck.push(uniqueIdToFind);
            }
            wasUpdated = true;
          }
          result.logs.push(copyLog);
        }
      }
    }

    if (wasUpdated) result.count++;
    crmCompAcc.setCell(i + 6, checkboxCol, false);
  }

  return result;
}

function searchIdSafe_(s) {
  return String(s || "").trim().toUpperCase();
}

function processInstantConfirmedJobsPure_({
  repo,
  crmCompGrid,
  crmListGrid,
  keyInfoGrid,
  alertGrid,
  nowDate = new Date(),
  pausedConfirmedCodes = null,
  crmOverridesByCode = null,
}) {
  const instantLogs = [];
  const alertAcc = makeGridAdapter_(alertGrid);
  const crmCompAcc = makeGridAdapter_(crmCompGrid);
  const crmListAcc = makeGridAdapter_(crmListGrid);

  const tkiCrmCfg = repo.tenantKeyInfo?.automation_config?.crm || null;
  const tkiInvCfg = repo.tenantKeyInfo?.automation_config?.invoices || null;
  const preOnboardingWonSet = new Set(
    (Array.isArray(tkiCrmCfg?.preOnboardingWonCodes) ? tkiCrmCfg.preOnboardingWonCodes : [])
      .map((c) => String(c || "").trim().toUpperCase())
      .filter(Boolean)
  );
  const monthsBack =
    readNonNegIntOpt(tkiCrmCfg?.monthsToCompare, readNonNegIntOpt(alertAcc.getA1("B55"), 0)) ?? 0;
  const retainerDay =
    readPosIntOpt(tkiInvCfg?.defaultRetainerInvoiceDate, readPosIntOpt(alertAcc.getA1("B51"), 0)) ?? 0;
  const defaultDays =
    readNonNegIntOpt(tkiInvCfg?.defaultDaysToPay, readNonNegIntOpt(alertAcc.getA1("B52"), 30)) ?? 30;
  let cutoffDate = null;
  if (monthsBack > 0) {
    cutoffDate = new Date(nowDate);
    cutoffDate.setMonth(cutoffDate.getMonth() - monthsBack);
    cutoffDate.setHours(0, 0, 0, 0);
  }

  const rawLike = String(crmListAcc.getA1("DD2")).trim();
  const rawIncl = String(crmListAcc.getA1("DF2")).trim();
  const logicType = String(crmListAcc.getA1("DH2")).trim().toLowerCase();

  let op = "=";
  const opMatch = rawLike.match(/^[<>=]+/);
  if (opMatch) op = opMatch[0];

  let val = 0;
  const valMatch = rawLike.match(/[\d.]+/);
  if (valMatch) {
    val = parseFloat(valMatch[0]);
    if (rawLike.includes("%")) val = val / 100;
  }

  const inclStatuses = rawIncl ? rawIncl.toLowerCase().split(",").map((s) => s.trim()).filter(String) : [];
  const hasStatusRule = rawIncl !== "";

  const lastRow = crmCompAcc.getLastRow();
  if (lastRow < 6) return { needsGapAudit: false, logs: instantLogs };

  const rawData = crmCompAcc.getValues(6, 1, lastRow - 5, 13);

  const kiAcc = makeGridAdapter_(keyInfoGrid);
  const tkiJobCostingStyle = String(repo.tenantKeyInfo?.job_costing_style || "").trim().toLowerCase();
  const isPipeJobCosting = Boolean(
    repo.pipelineJobs.some((j) => j.is_job_costing) ||
      tkiJobCostingStyle === "jobcosting" ||
      String(kiAcc.getA1("D11") || "").trim().toLowerCase() === "jobcosting"
  );
  const isConfJobCosting = Boolean(
    repo.confirmedJobs.some((j) => j.is_job_costing) ||
      tkiJobCostingStyle === "jobcosting" ||
      String(kiAcc.getA1("D11") || "").trim().toLowerCase() === "jobcosting"
  );
  const pipeHeadersRow = buildCanonicalJobTabHeaderRow("Pipeline", { isJobCosting: isPipeJobCosting });
  const confirmedHeaders = buildCanonicalJobTabHeaderRow("Confirmed", { isJobCosting: isConfJobCosting });
  const isTargetJobCosting = isJobCostingSheet_(confirmedHeaders, kiAcc);
  const loggedMultiRowSplitCodes = new Set();
  const { norm: normalizeHdr } = buildSourceHeaderIndexMap_(pipeHeadersRow);
  const pipeHeadersNorm = pipeHeadersRow.map(normalizeHdr);

  const pipeCodes = new Set(repo.pipelineJobs.map((j) => String(j.project_code || "").trim().toUpperCase()).filter(Boolean));
  const confCodes = new Set(repo.confirmedJobs.map((j) => String(j.project_code || "").trim().toUpperCase()).filter(Boolean));

  const { placed: pipePlaced, maxRow: pipeMaxRow } = getTabRowPlacement_(repo, "Pipeline");
  let nextAvailableRow = Math.max(6, pipeMaxRow + 1);
  let createdJobsCount = 0;

  const instantBlankCodeCandidates = [];
  for (const pj of pipePlaced) {
    const code = String(pj.job.project_code || "").trim();
    if (code) continue;
    const client = String(pj.job.customer_name || "").trim();
    const job = String(pj.job.job_name || "").trim();
    if (!client && !job) continue;
    instantBlankCodeCandidates.push({
      rowNum: pj.baseRow,
      jobObj: pj.job,
      claimed: false,
      client,
      job,
      revenue: readJobColForComparison_(pj.job, 32),
      startDate: readJobColForComparison_(pj.job, 37),
      endDate: readJobColForComparison_(pj.job, 38),
      likelihood: readJobColForComparison_(pj.job, 39),
    });
  }

  for (const row of rawData) {
    const [client, job, projCode, revenue, directCosts, startDate, endDate, likelihood, status, jobType, leadSrc, dateAdded, prodLine] = row;
    const codeStr = String(projCode).trim();
    if (!codeStr) continue;
    const codeUpper = codeStr.toUpperCase();
    if (crmOverridesByCode instanceof Map && crmOverridesByCode.get(codeUpper)?.stage_override?.forcedStage === "pipeline") {
      continue;
    }

    if (cutoffDate && startDate) {
      const startObj = parseDateAny_(startDate);
      if (startObj && startObj < cutoffDate) continue;
    }

    const hasLikeRule = Boolean(rawLike && valMatch);
    let fb = parseFloat(likelihood) || 0;
    if (String(likelihood).includes("%")) fb = fb / 100;

    let likeCond = false;
    if (hasLikeRule) {
      if (op === "<") likeCond = fb < val;
      else if (op === "<=") likeCond = fb <= val;
      else if (op === ">") likeCond = fb > val;
      else if (op === ">=") likeCond = fb >= val;
      else likeCond = fb === val;
    } else if (logicType === "and" && hasStatusRule) {
      likeCond = true;
    }

    const statStr = String(status).trim().toLowerCase();
    let statCond = logicType === "and" && hasLikeRule;
    if (hasStatusRule) {
      statCond = inclStatuses.some((s) => statStr.includes(s));
    }

    const isConfirmed =
      hasLikeRule || hasStatusRule ? (logicType === "or" ? likeCond || statCond : likeCond && statCond) : false;

    if (!isConfirmed) continue;

    let inPipe = pipeCodes.has(codeUpper);
    const inConf = confCodes.has(codeUpper);

    if (!inPipe && !inConf && instantBlankCodeCandidates.length > 0) {
      const matchedPipeCand = findClearBlankCodePipelineMatch_(
        instantBlankCodeCandidates,
        { code: codeStr, client, job, revenue, startDate, endDate, likelihood },
        null
      );
      if (matchedPipeCand) {
        matchedPipeCand.claimed = true;
        writeJobColFromCrmCell_(repo, matchedPipeCand.jobObj, 2, codeStr, { isTextCol: true });
        repo.upsertJob("Pipeline", matchedPipeCand.jobObj);
        pipeCodes.add(codeUpper);
        inPipe = true;
        instantLogs.push(`[CRM Pipeline] Auto-linked existing Row ${matchedPipeCand.rowNum} (${client} | ${job}) -> ${codeStr}`);
      }
    }

    if (!inPipe && !inConf) {
      if (preOnboardingWonSet.has(codeUpper)) {
        continue;
      }
      const nextSort = repo.pipelineJobs.reduce((mx, j) => Math.max(mx, Number(j.sort_order) || 0), -1) + 1;
      const newPipeJob = {
        id: repo.newUuid(),
        client_id: repo.clientId,
        client_name: repo.clientName,
        tab_type: "pipeline",
        retainer_series_id: null,
        retainer_period_ym: "",
        sort_order: nextSort,
        sheet_row_num: repo.sheetBridgeMode === "off" ? null : nextAvailableRow++,
        sheet_child_row_count: 0,
        customer_name: "",
        job_name: "",
        project_code: "",
        lead_owner: "",
        date_confirmed: "",
        lead_source: "",
        job_type: "Project",
        product_line: "",
        vat_applicable: "Yes",
        revenue: 0,
        direct_costs: 0,
        recharged_expenses: 0,
        start_date: "",
        end_date: "",
        no_end_date: false,
        likelihood_pct: 1,
        copied_to_confirmed: "",
        is_job_costing: isPipeJobCosting,
        jc_start_date: "",
        jc_end_date: "",
        jc_fixed_variable: "",
        jc_job_revenue: null,
        jc_likelihood_input: null,
        jc_contractor_costs: null,
        jc_external_costs: null,
        jc_prop_succ_fee_pct: null,
        jc_prop_succ_fee_rec: "",
        jc_inv_no: "",
        uneven_split: "",
        raw_scalars: {},
        extra_fields: {},
        custom_formulas: {},
        cell_notes: {},
        field_formulas: {},
        field_notes: {},
        semantic_formulas: {},
      };
      if (isPipeJobCosting) {
        ensureJobCostingSemanticFormulasLocal_(newPipeJob, false, false, {
          commissionsEnabled: Boolean(repo?.tenantKeyInfo?.key_info_extra?.commissions?.enabled),
        });
      }

      const cleanRevenue = parseFloat(String(revenue).replace(/[^0-9.-]/g, "")) || 0;
      const vatStatus = cleanRevenue > 0 ? "Yes" : "No";
      const dynamicPayload = {};

      const setPipeHeaderVal = (possibleHeaders, insertVal) => {
        const str = String(insertVal).trim().toUpperCase();
        if (insertVal === "" || str === "IGNORE" || str === "<IGNORE>") return;
        for (const ph of possibleHeaders) {
          const colIdx = pipeHeadersNorm.indexOf(normalizeHdr(ph));
          if (colIdx !== -1) {
            const isCrmTextCol = [1, 2, 3, 5, 37].includes(colIdx + 1);
            writeJobColFromCrmCell_(repo, newPipeJob, colIdx, insertVal, { isTextCol: isCrmTextCol });
            if (pipeHeadersRow[colIdx]) dynamicPayload[pipeHeadersRow[colIdx]] = insertVal;
            break;
          }
        }
      };

      setPipeHeaderVal(["Client"], client);
      setPipeHeaderVal(["Job name", "Job"], job);
      setPipeHeaderVal(["Project code", "Code", "Job ID"], projCode);
      setPipeHeaderVal(["Revenue", "Revenue (Proj total / Ongoing pm) - excl VAT"], revenue);
      if (!isPipeJobCosting) {
        setPipeHeaderVal(["Direct costs", "Direct costs (proj total / ongoing pm) - excl vat"], directCosts);
      } else {
        const extRawStr = String(directCosts ?? "").trim();
        const extNum = parseFloat(extRawStr.replace(/[£$€,\s]/g, ""));
        if (extRawStr !== "" && !/^<?ignore>?$/i.test(extRawStr) && Number.isFinite(extNum) && extNum !== 0) {
          setPipeHeaderVal(["External costs"], directCosts);
        }
      }
      setPipeHeaderVal(["Start date"], startDate);
      setPipeHeaderVal(["End date"], endDate);
      setPipeHeaderVal(["% likel.", "Likelihood", "Probability"], 1);
      setPipeHeaderVal(["Status"], status);
      setPipeHeaderVal(["Project / retainer", "Job Type", "Type"], jobType);
      setPipeHeaderVal(["Lead src", "Lead source"], leadSrc);
      setPipeHeaderVal(["Date added", "Date added to pipeline", "Date originally added to pipeline"], dateAdded);
      setPipeHeaderVal(["Prod. line", "Product line"], prodLine);
      setPipeHeaderVal(["VAT", "VAT?"], vatStatus);

      if (isPipeJobCosting) {
        applyEvaluatedJobSemanticFormulas_(repo, newPipeJob);
      }
      repo.upsertJob("Pipeline", newPipeJob);

      const jobDetails = {
        client,
        jobName: job,
        projCode: codeStr,
        revenue,
        startDate,
        endDate,
        jobType: jobType || "Project",
        dateConf: new Date(nowDate),
        dynamicPayload,
      };

      const isPausedConfirmed =
        pausedConfirmedCodes instanceof Set && pausedConfirmedCodes.has(codeUpper);
      if (isPausedConfirmed) {
        instantLogs.push(
          `[CRM Closed-Month Guard] Added Pipeline Job ${formatLogField_(client)} | ${formatLogField_(job)} (${codeStr}) but paused copying to Confirmed because dates fall in an already-closed month.`
        );
      } else {
        let copyLog = "";
        let copySuccess = false;
        try {
          copyLog = copyPipelineJobToConfirmedPure_({
            repo,
            confirmedHeaders,
            isTargetJobCosting,
            details: jobDetails,
            pipelineInvoices: null,
            pipelineExpenses: null,
            retainerDay,
            defaultDays,
            pipelineChildRows: null,
            nowDate,
            keyInfoGrid,
          });
          if (copyLog && !copyLog.toLowerCase().includes("error") && !copyLog.toLowerCase().includes("skipped")) copySuccess = true;
        } catch (copyErr) {
          copyLog = `Error copying to Confirmed: ${copyErr.message}`;
        }
        if (copySuccess) {
          repo.syncJobRawScalars(newPipeJob, { copied_to_confirmed: "Yes" });
          repo.upsertJob("Pipeline", newPipeJob);
          instantLogs.push(
            `[CRM Pipeline -> Confirmed] Auto-copied 100% Won Job: ${formatLogField_(client)} | ${formatLogField_(job)} (${codeStr})`
          );
          confCodes.add(codeUpper);
          createdJobsCount++;
        } else {
          instantLogs.push(`[CRM Error] Added Pipeline Job ${codeStr} but failed to copy to Confirmed: ${copyLog}`);
        }
      }
      pipeCodes.add(codeUpper);
    } else if (inPipe && !inConf) {
      if (pausedConfirmedCodes instanceof Set && pausedConfirmedCodes.has(codeUpper)) {
        instantLogs.push(
          `[CRM Closed-Month Guard] Paused copying 100% Won Job ${formatLogField_(client)} | ${formatLogField_(job)} (${codeStr}) to Confirmed because dates fall in an already-closed month.`
        );
        continue;
      }
      const existingPipeJob = repo.pipelineJobs.find(
        (pj) => String(pj.project_code || "").trim().toUpperCase() === codeUpper
      );
      if (existingPipeJob) {
        const currentCopiedVal = String(existingPipeJob.copied_to_confirmed || "").trim().toLowerCase();
        if (currentCopiedVal === "yes") continue;

        const dynamicPayload = {};
        pipeHeadersRow.forEach((h, colIdx) => {
          const v = readJobColForComparison_(existingPipeJob, colIdx);
          if (h && v !== "") dynamicPayload[h] = v;
        });
        const built = buildPipelineJobCopyPayloads_(repo, existingPipeJob);
        const jobDetails = {
          client: existingPipeJob.customer_name || client,
          jobName: existingPipeJob.job_name || job,
          projCode: codeStr,
          revenue: readJobColForComparison_(existingPipeJob, 32) || revenue,
          startDate: readJobColForComparison_(existingPipeJob, 37) || startDate,
          endDate: readJobColForComparison_(existingPipeJob, 38) || endDate,
          jobType: existingPipeJob.job_type || jobType || "Project",
          dateConf: new Date(nowDate),
          revUnevenSplit: built.revUnevenSplit,
          dynamicPayload,
        };

        let copyLog = "";
        let copySuccess = false;
        try {
          copyLog = copyPipelineJobToConfirmedPure_({
            repo,
            confirmedHeaders,
            isTargetJobCosting,
            details: jobDetails,
            pipelineInvoices: built.parentInvoices,
            pipelineExpenses: built.parentExpenses,
            retainerDay,
            defaultDays,
            pipelineChildRows: built.childRows,
            nowDate,
            keyInfoGrid,
          });
          if (copyLog && !copyLog.toLowerCase().includes("error") && !copyLog.toLowerCase().includes("skipped")) copySuccess = true;
        } catch (copyErr) {
          copyLog = `Error copying to Confirmed: ${copyErr.message}`;
        }

        if (copySuccess) {
          repo.syncJobRawScalars(existingPipeJob, { copied_to_confirmed: "Yes" });
          repo.upsertJob("Pipeline", existingPipeJob);
          confCodes.add(codeUpper);
          createdJobsCount++;
          instantLogs.push(
            `[CRM Pipeline -> Confirmed] Auto-copied missing 100% Won Job: ${formatLogField_(jobDetails.client)} | ${formatLogField_(jobDetails.jobName)} (${codeStr})`
          );
        } else {
          instantLogs.push(`[CRM Error] Recovery copy to Confirmed failed for ${codeStr}: ${copyLog}`);
        }
      }
    }
  }

  return { needsGapAudit: createdJobsCount > 0, logs: instantLogs };
}

function getEffectiveCrmDiscrepancySettings_(repo, alertAcc, stageName, side) {
  const isLeft = side === "left";
  const bucketKey = isLeft
    ? (stageName === "Confirmed" ? "dashConf" : "dashPipe")
    : (stageName === "Confirmed" ? "crmConf" : "crmPipe");
  const crmDrives = String(repo?.tenantKeyInfo?.crm_drives ?? "").trim();
  const storedRules = repo?.tenantKeyInfo?.automation_config?.crm?.rules?.[bucketKey];
  if (Array.isArray(storedRules) && storedRules.length > 0) {
    const out = { include: [], exclude: [], ignore: [] };
    const effective = resolveEffectiveCrmRuleList(bucketKey, storedRules, { crmDrives });
    for (const r of effective) {
      const lbl = String(r?.label || "").trim().replace(/\s+/g, " ");
      if (!lbl) continue;
      const act = String(r?.gasAction || "").trim().toLowerCase();
      if (act === "include") out.include.push(lbl);
      else if (act === "exclude") out.exclude.push(lbl);
      else if (act === "ignore") out.ignore.push(lbl);
    }
    return out;
  }
  const legacyRange =
    stageName === "Pipeline"
      ? (isLeft ? "A59:B66" : "A72:B79")
      : (isLeft ? "D59:E66" : "D72:E79");
  const base = getDiscrepancySettings_(alertAcc, legacyRange);
  for (const r of getDefaultExtraCrmRulesForBucket(bucketKey, crmDrives)) {
    const lbl = String(r?.label || "").trim().replace(/\s+/g, " ");
    const act = String(r?.gasAction || "").trim().toLowerCase();
    if (act === "include") base.include.push(lbl);
    else if (act === "exclude") base.exclude.push(lbl);
    else if (act === "ignore") base.ignore.push(lbl);
  }
  return base;
}

function hasExtraCrmFlagAction_(extraFlags, ruleLabels) {
  if (!extraFlags || !Array.isArray(ruleLabels) || ruleLabels.length === 0) return false;
  for (const spec of CRM_EXTRA_FIELD_SPECS) {
    if (extraFlags[spec.flagKey] === true && ruleLabels.some((lbl) => spec.regex.test(String(lbl || "")))) {
      return true;
    }
  }
  return false;
}

async function processCrmWorkflowPure_({
  repo,
  alertGrid,
  keyInfoGrid,
  stageName,
  evalCrmCompFn,
  nowDate = new Date(),
  pausedConfirmedCodes = null,
  crmOverridesByCode = null,
}) {
  const kiAcc = makeGridAdapter_(keyInfoGrid);
  const alertAcc = makeGridAdapter_(alertGrid);
  const tkiCrmCfg = repo.tenantKeyInfo?.automation_config?.crm || null;
  const configuredCrmMode = String(repo.tenantKeyInfo?.crm_drives ?? kiAcc.getA1("Q9") ?? "").trim().toLowerCase();
  if (stageName === "Pipeline" && configuredCrmMode !== "pipeline" && configuredCrmMode !== "pipeandconf") {
    return {
      updated: 0,
      dashDisc: 0,
      appDisc: 0,
      jobsToCheck: [],
      revertedJobs: [],
      deletedJobs: [],
      silentDeletedJobs: [],
      skippedRows: 0,
      logs: [],
      needsGapAudit: false,
      lastCrmCompGrid: null,
      lastCrmListGrid: null,
    };
  }
  if (stageName === "Confirmed" && configuredCrmMode !== "pipeandconf" && configuredCrmMode !== "confirmed") {
    return {
      updated: 0,
      dashDisc: 0,
      appDisc: 0,
      jobsToCheck: [],
      revertedJobs: [],
      deletedJobs: [],
      silentDeletedJobs: [],
      skippedRows: 0,
      logs: [],
      needsGapAudit: false,
      lastCrmCompGrid: null,
      lastCrmListGrid: null,
    };
  }

  const resolveLookbackOpt_ = (tkiVal, alertFallback) => {
    const rawTki = String(tkiVal ?? "").trim();
    if (rawTki.toLowerCase() === "all") return "All";
    return readNonNegIntOpt(rawTki, readNonNegIntOpt(alertFallback, null)) ?? alertFallback;
  };
  const valB55 = resolveLookbackOpt_(tkiCrmCfg?.monthsToCompare, alertAcc.getA1("B55"));
  const valB56 = resolveLookbackOpt_(tkiCrmCfg?.monthsForOthers, alertAcc.getA1("B56"));
  const CONFIG_RANGES = {
    Pipeline: { Dashboard: "A59:B66", App: "A72:B79" },
    Confirmed: { Dashboard: "D59:E66", App: "D72:E79" },
  };

  let curEval = evalCrmCompFn({ lookbackA2: valB55, stageB2: stageName, e2Value: true });
  let crmCompGrid = curEval.CRMComp;

  const getSectionColumnMap = (grid) => {
    const sectionHeaders = grid[3] || [];
    const colHeaders = grid[4] || [];
    const VALID_SECTIONS = ["Dashboard compare", "Actions required", "CRM compare", "Actions required 2"];
    const colToSectionMap = new Array(sectionHeaders.length);
    for (let i = 0; i < sectionHeaders.length; i++) {
      const sec = String(sectionHeaders[i] || "").trim();
      if (VALID_SECTIONS.some((vs) => vs.toLowerCase() === sec.toLowerCase())) {
        colToSectionMap[i] = sec.toLowerCase();
      } else {
        colToSectionMap[i] = i > 0 ? colToSectionMap[i - 1] : "";
      }
    }
    const getIndexesInSec = (targetSection, targetHeaders) => {
      const indexes = [];
      for (let i = 0; i < colHeaders.length; i++) {
        if (colToSectionMap[i] === targetSection.toLowerCase()) {
          const h = String(colHeaders[i] || "").trim();
          if (targetHeaders.includes(h)) indexes.push(i);
        }
      }
      return indexes;
    };
    return { getIndexesInSec };
  };

  let totalUpdatedThisRun = 0;
  const jobsToCheckList = [];
  const revertedJobsList = [];
  const deletedJobsList = [];
  const silentDeletedJobsList = [];
  const deleteBlockedJobsList = [];
  const logsList = [];
  let needsGapAuditFlag = false;
  let needsInvoiceGapAuditFlag = false;
  let lastError = null;

  // LEFT PASS
  {
    const { getIndexesInSec } = getSectionColumnMap(crmCompGrid);
    const dashSettings = getEffectiveCrmDiscrepancySettings_(repo, alertAcc, stageName, "left");
    const dashIncIdx = getIndexesInSec("dashboard compare", dashSettings.include);
    const dashExcIdx = getIndexesInSec("dashboard compare", dashSettings.exclude);
    const dashPushIndexes = getIndexesInSec("dashboard compare", ["Update?", "Push?"]);
    const dashPushIndex = dashPushIndexes.length > 0 ? dashPushIndexes[0] : -1;

    if (dashPushIndex !== -1) {
      let ticked = 0;
      const leftEvalRows = curEval?.domainRes?.leftEvalRows || [];
      for (let i = 5; i < crmCompGrid.length; i++) {
        const row = crmCompGrid[i] || [];
        const rowExtra = leftEvalRows[i - 5]?.extraFlags || null;
        if (dashExcIdx.some((idx) => row[idx] === 1) || hasExtraCrmFlagAction_(rowExtra, dashSettings.exclude)) continue;
        if (dashIncIdx.some((idx) => row[idx] === 1) || hasExtraCrmFlagAction_(rowExtra, dashSettings.include)) {
          while (row.length <= dashPushIndex) row.push("");
          row[dashPushIndex] = true;
          crmCompGrid[i] = row;
          ticked++;
        }
      }
      if (ticked > 0) {
        const res = updateCheckedRowsOnRepo_({
          repo,
          side: "left",
          crmCompGrid,
          alertGrid,
          keyInfoGrid,
          expectedStageName: stageName,
          nowDate,
          pausedConfirmedCodes,
          crmOverridesByCode,
        });
        totalUpdatedThisRun += res.count || 0;
        if (res.jobsToCheck) jobsToCheckList.push(...res.jobsToCheck);
        if (res.revertedJobs) revertedJobsList.push(...res.revertedJobs);
        if (res.deletedJobs) deletedJobsList.push(...res.deletedJobs);
        if (res.silentDeletedJobs) silentDeletedJobsList.push(...res.silentDeletedJobs);
        if (res.deleteBlockedJobs) deleteBlockedJobsList.push(...res.deleteBlockedJobs);
        if (res.logs?.length) logsList.push(...res.logs);
        if (res.needsGapAudit) needsGapAuditFlag = true;
        if (res.needsInvoiceGapAudit) needsInvoiceGapAuditFlag = true;
        if (res.hasError || res.error) lastError = res.error || "Left CRM update error";
        if (res.massDeleteBlocked) {
          return {
            updated: totalUpdatedThisRun,
            dashDisc: 0,
            appDisc: 0,
            jobsToCheck: jobsToCheckList,
            revertedJobs: revertedJobsList,
            deletedJobs: deletedJobsList,
            skippedRows: 0,
            logs: logsList,
            needsGapAudit: false,
            needsInvoiceGapAudit: false,
            hasError: true,
            massDeleteBlocked: true,
            error: lastError,
          };
        }
      }
    }
  }

  // Mid-point recompute from in-memory entities if Left made updates
  if (totalUpdatedThisRun > 0) {
    curEval = evalCrmCompFn({ lookbackA2: valB55, stageB2: stageName, e2Value: true });
    crmCompGrid = curEval.CRMComp;
  }

  // RIGHT PASS
  let updatedRight = 0;
  {
    const { getIndexesInSec } = getSectionColumnMap(crmCompGrid);
    const appSettings = getEffectiveCrmDiscrepancySettings_(repo, alertAcc, stageName, "right");
    const crmIncIdx = getIndexesInSec("crm compare", appSettings.include);
    const crmExcIdx = getIndexesInSec("crm compare", appSettings.exclude);
    const crmPushIndexes = getIndexesInSec("crm compare", ["Push?"]);
    const crmPushIndex = crmPushIndexes.length > 0 ? crmPushIndexes[0] : -1;

    if (crmPushIndex !== -1) {
      let ticked = 0;
      const rightEvalRows = curEval?.domainRes?.rightEvalRows || [];
      for (let i = 5; i < crmCompGrid.length; i++) {
        const row = crmCompGrid[i] || [];
        const rowExtra = rightEvalRows[i - 5]?.extraFlags || null;
        if (crmExcIdx.some((idx) => row[idx] === 1) || hasExtraCrmFlagAction_(rowExtra, appSettings.exclude)) continue;
        if (crmIncIdx.some((idx) => row[idx] === 1) || hasExtraCrmFlagAction_(rowExtra, appSettings.include)) {
          while (row.length <= crmPushIndex) row.push("");
          row[crmPushIndex] = true;
          crmCompGrid[i] = row;
          ticked++;
        }
      }
      if (ticked > 0) {
        const res = updateCheckedRowsOnRepo_({
          repo,
          side: "right",
          crmCompGrid,
          alertGrid,
          keyInfoGrid,
          expectedStageName: stageName,
          nowDate,
          pausedConfirmedCodes,
          crmOverridesByCode,
        });
        updatedRight = res.count || 0;
        totalUpdatedThisRun += updatedRight;
        if (res.jobsToCheck) jobsToCheckList.push(...res.jobsToCheck);
        if (res.revertedJobs) revertedJobsList.push(...res.revertedJobs);
        if (res.deletedJobs) deletedJobsList.push(...res.deletedJobs);
        if (res.silentDeletedJobs) silentDeletedJobsList.push(...res.silentDeletedJobs);
        if (res.deleteBlockedJobs) deleteBlockedJobsList.push(...res.deleteBlockedJobs);
        if (res.logs?.length) logsList.push(...res.logs);
        if (res.needsGapAudit) needsGapAuditFlag = true;
        if (res.needsInvoiceGapAudit) needsInvoiceGapAuditFlag = true;
        if (res.hasError || res.error) lastError = lastError || res.error || "Right CRM update error";
        if (res.massDeleteBlocked) {
          return {
            updated: totalUpdatedThisRun,
            dashDisc: 0,
            appDisc: 0,
            jobsToCheck: jobsToCheckList,
            revertedJobs: revertedJobsList,
            deletedJobs: deletedJobsList,
            skippedRows: 0,
            logs: logsList,
            needsGapAudit: false,
            needsInvoiceGapAudit: false,
            hasError: true,
            massDeleteBlocked: true,
            error: lastError,
          };
        }
      }
    }
  }

  if (updatedRight > 0) {
    curEval = evalCrmCompFn({ lookbackA2: valB55, stageB2: stageName, e2Value: true });
    crmCompGrid = curEval.CRMComp;
  }

  const skippedCount = makeGridAdapter_(crmCompGrid).getA1("V4") || 0;

  if (totalUpdatedThisRun > 0 && valB55 !== valB56) {
    curEval = evalCrmCompFn({ lookbackA2: valB56, stageB2: stageName, e2Value: true });
    crmCompGrid = curEval.CRMComp;
  }

  const { getIndexesInSec } = getSectionColumnMap(crmCompGrid);
  const dashMismatchHeaders = [
    "Missing job?", "Missing job", "Client mismatch?", "Job name mismatch?",
    "Revenue mismatch?", "Start date mismatch?", "End date mismatch?", "% likel. mismatch",
  ];
  const crmMismatchHeaders = [
    "Client mismatch?", "Job name mismatch?", "Revenue mismatch?",
    "Start date mismatch?", "End date mismatch?", "% likel. mismatch",
  ];
  const allDashIdx = getIndexesInSec("dashboard compare", dashMismatchHeaders);
  const allAppIdx = getIndexesInSec("crm compare", crmMismatchHeaders);

  const countRowsWithExtraFlags_ = (grid, startR, colIndexes, evalRows) => {
    let count = 0;
    for (let i = startR; i < grid.length; i++) {
      const hasCol = colIndexes.some((idx) => grid[i]?.[idx] === 1);
      const ex = evalRows?.[i - startR]?.extraFlags;
      const hasEx = Boolean(
        ex && (ex.productLineMismatch || ex.leadSourceMismatch || ex.projectRetainerMismatch || ex.dateAddedMismatch)
      );
      if (hasCol || hasEx) count++;
    }
    return count;
  };
  const dashDiscCount = countRowsWithExtraFlags_(crmCompGrid, 5, allDashIdx, curEval?.domainRes?.leftEvalRows);
  const appDiscCount = countRowsWithExtraFlags_(crmCompGrid, 5, allAppIdx, curEval?.domainRes?.rightEvalRows);

  if (totalUpdatedThisRun > 0 && valB55 !== valB56) {
    curEval = evalCrmCompFn({ lookbackA2: valB55, stageB2: stageName, e2Value: true });
  }

  return {
    updated: totalUpdatedThisRun,
    dashDisc: dashDiscCount,
    appDisc: appDiscCount,
    jobsToCheck: [...new Set(jobsToCheckList)],
    revertedJobs: [...new Set(revertedJobsList)],
    deletedJobs: [...new Set(deletedJobsList)],
    silentDeletedJobs: [...new Set(silentDeletedJobsList)],
    deleteBlockedJobs: deleteBlockedJobsList,
    skippedRows: skippedCount,
    logs: logsList,
    needsGapAudit: needsGapAuditFlag,
    needsInvoiceGapAudit: needsInvoiceGapAuditFlag,
    hasError: Boolean(lastError),
    error: lastError,
    lastCrmCompGrid: curEval.CRMComp,
    lastCrmListGrid: curEval.CRMList,
  };
}

/**
 * Pure-Entity replacement for `runNativeCrmSequenceDirect`.
 */
async function reconcileCommissionsAfterCrmRun_(ctx, { dryRun = false } = {}) {
  if (!ctx?.clientId) {
    return { createdCount: 0, updatedCount: 0, linkedCount: 0, unlinkedCount: 0, logs: [], dirtyDomains: [] };
  }
  try {
    const commRes = await reconcileClientCrmCommissions({
      clientId: ctx.clientId,
      clientName: ctx.clientName || "",
      dryRun,
    });
    if (!dryRun && commRes.dirtyDomains?.length > 0) {
      await markClientRelationalInputsDirty(ctx.clientId).catch(() => {});
      await recalculateClientPureRelational({
        clientId: ctx.clientId,
        clientName: ctx.clientName || "",
        persist: true,
      }).catch((e) => {
        console.warn(`[Pure CRM] Post-commission recalc warning (${ctx.clientName}):`, e?.message || e);
      });
      const effectiveBridgeOff =
        String(ctx?.sheetBridgeMode || "").trim().toLowerCase() === "off" ||
        Boolean(ctx?._suppressBridgeOutbound);
      if (!effectiveBridgeOff) {
        const bridgeTabs = [];
        if (commRes.dirtyDomains.includes("salaries")) bridgeTabs.push("Salaries");
        if (commRes.dirtyDomains.includes("outgoings")) bridgeTabs.push("Outgoings", "OutgNotes");
        if (commRes.dirtyDomains.includes("cash")) bridgeTabs.push("Cash");
        if (bridgeTabs.length > 0) {
          scheduleOutboundSheetBridgeSync(ctx.clientName, bridgeTabs);
        }
      }
    }
    return commRes;
  } catch (err) {
    console.warn(`[Pure CRM] Non-fatal CRM commission reconciliation warning (${ctx?.clientName || ""}):`, err?.message || err);
    return { createdCount: 0, updatedCount: 0, linkedCount: 0, unlinkedCount: 0, logs: [], dirtyDomains: [] };
  }
}

export async function runPureCrmSequenceDirect(
  ctx,
  {
    dryRun = false,
    userEmail = "System",
    onProgress = null,
    allowCrmSwingOverride = false,
    overrideApprovedBy = "",
    nowDate = new Date(),
    skipPull = false,
    repoOverride = null,
    forceUnlock = false,
  } = {}
) {
  const progress = async (message) => {
    if (typeof onProgress === "function") {
      await Promise.resolve(onProgress({ stage: "crm", message, done: false })).catch(() => {});
    }
  };

  // Lock sequence_locks.crm BEFORE loading repo snapshot (fail closed before reading/mutating)
  let crmLockHeld = false;
  let crmLockToken = "";
  if (!dryRun && ctx?.clientId) {
    let lockErrMsg = "";
    let lockRes = null;
    try {
      lockRes = await acquireSequenceLock(ctx, "crm", nowDate, { force: Boolean(forceUnlock) });
    } catch (lockErr) {
      lockErrMsg = lockErr?.message || String(lockErr);
    }
    if (!lockRes || lockRes.ok === false) {
      const reason = lockRes?.alreadyLocked
        ? "The CRM automation sequence is already running for this client."
        : `Unable to acquire CRM sequence lock${lockErrMsg ? `: ${lockErrMsg}` : lockRes?.reason ? `: ${lockRes.reason}` : "."}`;
      return {
        handled: true,
        success: false,
        skippedLocked: true,
        alreadyLocked: Boolean(lockRes?.alreadyLocked),
        clientName: ctx.clientName,
        message: reason,
        logs: [`Skipped: ${reason}`],
      };
    }
    crmLockHeld = true;
    crmLockToken = lockRes.lockToken || "";
  }

  let repo;
  try {
    repo =
      repoOverride ||
      (await loadPureAutomatorRepo(ctx, {
        includeConfirmed: true,
        includePipeline: true,
        includeOutgoings: true,
        includeMasterTables: ["crmDeals"],
      }));
  } catch (loadErr) {
    if (crmLockHeld) {
      await releaseSequenceLock(ctx, "crm", nowDate, { lockToken: crmLockToken }).catch(() => {});
    }
    throw loadErr;
  }

  let masterBundle = repo.masterBundle;
  const cfg = masterBundle?.config || {};
  const { keyInfoGrid, alertGrid, tki } = resolvePureAutomatorConfig(repo, { domain: "crm" });
  const kiAcc = makeGridAdapter_(keyInfoGrid);
  const alertAcc = makeGridAdapter_(alertGrid);

  let updateCount = 0;
  let isSuccess = true;
  let msg = "";
  let hasCrmErrors = false;
  let firstCrmError = "";
  let summaryText = "";
  let crmSyncBlocked = null;
  let crmDealsPulled = 0;
  const logs = [];
  let massDeleteAborted = false;
  let writeBreakerAborted = false;
  let entityWriteSucceeded = false;
  let recomputeOnlyError = false;
  let crmDirtyJobTabs = [];
  let latestConfirmedDealCodes = new Set();
  const isAutomatedRun =
    !userEmail ||
    userEmail === "System" ||
    userEmail === "system@cron" ||
    String(userEmail).startsWith("System (");

  alertAcc.setCell(4, 8, "YES");
  alertAcc.setCell(4, 9, nowDate);

  let workingCrmCompGrid = cloneGrid_(buildMasterComparisonSeedGridsFromBundle(masterBundle).CRMComp || []);
  let workingCrmListGrid = cloneGrid_(buildMasterComparisonSeedGridsFromBundle(masterBundle).CRMList || []);

  try {
    await progress("Starting CRM sequence...");

    if (allowCrmSwingOverride && !dryRun) {
      await persistConnectorScriptProperties(ctx, {
        CRM_SYNC_SWING_OVERRIDE_ONCE: JSON.stringify({
          approvedBy: String(overrideApprovedBy || userEmail || "PMA User").slice(0, 120),
          approvedAt: nowDate.toISOString(),
          expiresAt: Date.now() + 15 * 60 * 1000,
        }),
      }).catch(() => {});
    }

    const crmMode = String(repo.tenantKeyInfo?.crm_drives ?? kiAcc.getA1("Q9") ?? "").trim();
    const crmModeNorm = crmMode.toLowerCase();

    // PRE-PULL SNAPSHOT
    const prePullRawTabs = buildBaseRawMasterTabsFromBundle(masterBundle, new Set(["DataFromCRM"]));
    const prePullDataFromCrmGrid = cloneGrid_(prePullRawTabs.DataFromCRM || []);
    crmDealsPulled = Math.max(0, prePullDataFromCrmGrid.length - 1);

    const beforeCrmMap = new Map();
    let crmHeaders = [];
    let crmColIndices = { idIdx: 0, clientIdx: -1, jobIdx: -1, valueIdx: -1, statusIdx: -1 };
    if (prePullDataFromCrmGrid.length > 1 && (prePullDataFromCrmGrid[0] || []).length > 0) {
      crmHeaders = prePullDataFromCrmGrid[0];
      crmColIndices = getCrmColumnIndices_(crmHeaders);
      for (let i = 1; i < prePullDataFromCrmGrid.length; i++) {
        const r = prePullDataFromCrmGrid[i];
        const id = String(r?.[crmColIndices.idIdx] || "").trim();
        if (id) beforeCrmMap.set(id, r);
      }
    } else if (prePullDataFromCrmGrid.length === 1 && (prePullDataFromCrmGrid[0] || []).length > 0) {
      crmHeaders = prePullDataFromCrmGrid[0];
      crmColIndices = getCrmColumnIndices_(crmHeaders);
    }

    while (workingCrmCompGrid.length <= 3) workingCrmCompGrid.push([]);
    while (workingCrmCompGrid[3].length <= 20) workingCrmCompGrid[3].push("");
    workingCrmCompGrid[3][20] = "Yes";

    await progress("Downloading fresh opportunities from CRM...");

    let pullRes = null;
    let crmPullError = null;
    let crmHardBlockedError = null;
    try {
      const overrideProps = allowCrmSwingOverride
        ? {
            CRM_SYNC_SWING_OVERRIDE_ONCE: JSON.stringify({
              approvedBy: String(overrideApprovedBy || userEmail || "PMA User").slice(0, 120),
              approvedAt: nowDate.toISOString(),
              expiresAt: Date.now() + 15 * 60 * 1000,
            }),
          }
        : null;
      pullRes = skipPull
        ? { success: true, tool: "none", nextGrid: prePullDataFromCrmGrid }
        : await pullNativeCrmDeals(ctx, {
            persistToDb: !dryRun,
            skipComparisonRecompute: true,
            keyInfoOverride: keyInfoGrid,
            existingGridOverride: prePullDataFromCrmGrid,
            ...(overrideProps ? { scriptPropsOverride: overrideProps } : {}),
            nowDate,
          });
      if (pullRes?.idChurnBlocked) {
        crmSyncBlocked = pullRes.blockInfo || null;
        crmHardBlockedError = pullRes?.lastError || "Native CRM pull blocked by ID-churn safety circuit breaker.";
        crmPullError = crmHardBlockedError;
      } else if ((pullRes?.blocked || pullRes?.syncBlocked) && pullRes?.blockInfo) {
        crmSyncBlocked = pullRes.blockInfo;
      } else if (pullRes?.blocked || pullRes?.syncBlocked) {
        crmHardBlockedError = pullRes?.lastError || "Native CRM pull blocked by safety circuit breaker.";
        crmPullError = crmHardBlockedError;
      } else if (!pullRes?.success) {
        crmPullError = pullRes?.lastError || "Native CRM pull failed.";
      }
    } catch (pullErr) {
      crmPullError = pullErr.message;
    }

    if (crmSyncBlocked && !crmHardBlockedError) {
      workingCrmCompGrid[3][20] = "No";
      const sign = crmSyncBlocked.delta >= 0 ? "+" : "";
      const blockSummary = `CRM sync paused (job count changed by >${crmSyncBlocked.thresholdPct}%)`;
      const blockDetails =
        `[CRM Sync Guard] Sync paused: ${crmSyncBlocked.crmTool} returned ${crmSyncBlocked.incomingCount} jobs vs ${crmSyncBlocked.existingCount} currently synced (${sign}${crmSyncBlocked.delta} jobs, ${sign}${crmSyncBlocked.pctChange}%; threshold ±${crmSyncBlocked.thresholdPct}%). Existing Pulse data was left unchanged. Fix CRM filters or approve override in PMA Alerts to proceed.`;
      summaryText = blockSummary;
      logs.push(blockDetails);
      isSuccess = true;
      msg = blockSummary;
      await progress(blockSummary);

      if (!dryRun) {
        await insertAutomationLogEntries(
          ctx,
          [{ timestamp: nowDate.toISOString(), category: "CRM", summary: blockSummary, details: blockDetails }],
          { source: "automator" }
        ).catch(() => {});
      }
    } else if (crmHardBlockedError) {
      if (workingCrmCompGrid[3]) workingCrmCompGrid[3][20] = "No";
      hasCrmErrors = true;
      isSuccess = false;
      firstCrmError = `Error: CRM Download - ${crmHardBlockedError}`;
      msg = firstCrmError;
      summaryText = "Error: CRM Download";
      logs.push(firstCrmError);
      await progress(summaryText);

      if (!dryRun) {
        await insertAutomationLogEntries(
          ctx,
          [{ timestamp: nowDate.toISOString(), category: "CRM", summary: summaryText, details: logs.join("\n") }],
          { source: "automator" }
        ).catch(() => {});
      }
    } else {
      if (!dryRun && pullRes?.success && pullRes?.tool !== "none") {
        invalidateClientRelationalMasterCache(ctx.clientName);
        masterBundle = await preloadClientRelationalMasterBundle(ctx, { source: "db", tables: ["crmDeals"] });
        repo.masterBundle = masterBundle;
      }

      const freshDataFromCrmGrid = Array.isArray(pullRes?.nextGrid)
        ? pullRes.nextGrid
        : buildBaseRawMasterTabsFromBundle(masterBundle, new Set(["DataFromCRM"])).DataFromCRM || prePullDataFromCrmGrid;
      crmDealsPulled = Math.max(0, freshDataFromCrmGrid.length - 1);

      let effectiveMasterBundle = masterBundle;
      if (dryRun && Array.isArray(pullRes?.nextGrid) && pullRes.nextGrid.length > 0 && pullRes?.tool !== "none") {
        effectiveMasterBundle = {
          ...(masterBundle || {}),
          config: {
            ...(masterBundle?.config || {}),
            crm_raw_headers: freshDataFromCrmGrid[0] || [],
          },
          crmDeals: freshDataFromCrmGrid.slice(1).map((row, idx) => ({
            id: null,
            sort_order: idx + 2,
            sheet_row_num: idx + 2,
            raw_row: row,
          })),
        };
      }

      const postPullScriptProps = masterBundle?.config?.script_properties || cfg.script_properties || {};
      const closedMonthsMeta = await loadClientClosedMonthsMeta(ctx, { tki: tki || repo.tenantKeyInfo || null, keyInfoGrid });
      const crmSanitizerContext = {
        ...extractCrmSanitizerTenantConfig({
          tki: tki || repo.tenantKeyInfo || null,
          keyInfoGrid,
          dataChgAlertGrid: alertGrid,
          todaySerial: todaySerialLondon(nowDate),
        }),
        collector: new Map(),
        pausedConfirmedCodes: new Set(),
        activeRawFingerprintsByCode: new Map(),
        scriptProperties: postPullScriptProps,
        parsedProps: parseCrmSanitizerProps(postPullScriptProps),
        existingPulseJobsByCode: buildExistingPulseJobsByCodeFromEntityInputs_(repo.buildComparisonEntityInputs()),
        closedMonthsMeta,
        crmTool: String(kiAcc.getA1("Q8") || "CRM").trim() || "CRM",
        nowDate,
        todaySerial: todaySerialLondon(nowDate),
      };

      const storedOverridesMap =
        repoOverride?.crmOverridesByCode instanceof Map
          ? repoOverride.crmOverridesByCode
          : repo.clientId
            ? await loadClientCrmOverrides(repo.clientId)
            : new Map();
      let activeCrmOverridesByCode = storedOverridesMap;
      let reconciledOverrides = { effectiveOverridesByCode: storedOverridesMap, rowsToUpsert: [], rowsToDelete: [], logs: [] };

      const evalCrmCompFn = ({ lookbackA2, stageB2, e2Value = true, overridesOverride = undefined }) => {
        while (workingCrmCompGrid.length <= 1) workingCrmCompGrid.push([]);
        while (workingCrmCompGrid[1].length <= 4) workingCrmCompGrid[1].push("");
        workingCrmCompGrid[1][0] = lookbackA2;
        workingCrmCompGrid[1][1] = stageB2;
        workingCrmCompGrid[1][4] = e2Value;

        const entityInputs = repo.buildComparisonEntityInputs();
        crmSanitizerContext.existingPulseJobsByCode = buildExistingPulseJobsByCodeFromEntityInputs_(entityInputs);

        const domainRes = evaluateRelationalCrmDomain({
          clientId: repo.clientId,
          clientName: repo.clientName,
          masterBundle: effectiveMasterBundle,
          confCalcsGrid: [],
          pipeCalcsGrid: [],
          dataChgAlertGrid: alertGrid,
          keyInfoGrid,
          crmListSeed: workingCrmListGrid,
          crmCompSeed: workingCrmCompGrid,
          crmMode: stageB2,
          closedMonthsMeta,
          crmSanitizerContext,
          entityInputs,
          crmOverridesByCode: overridesOverride !== undefined ? overridesOverride : activeCrmOverridesByCode,
        });
        if (domainRes?.confirmedDealCodes instanceof Set) {
          latestConfirmedDealCodes = domainRes.confirmedDealCodes;
        }

        workingCrmListGrid = serializeCrmTab_(domainRes, "CRMList", {
          CRMList: workingCrmListGrid,
          CRMComp: workingCrmCompGrid,
        });
        workingCrmCompGrid = serializeCrmTab_(domainRes, "CRMComp", {
          CRMList: workingCrmListGrid,
          CRMComp: workingCrmCompGrid,
        });
        return { domainRes, CRMList: workingCrmListGrid, CRMComp: workingCrmCompGrid };
      };

      if (storedOverridesMap instanceof Map && storedOverridesMap.size > 0) {
        const preOvEval = evalCrmCompFn({
          lookbackA2: alertAcc.getA1("B55"),
          stageB2: "Pipeline",
          e2Value: true,
          overridesOverride: null,
        });
        const crmDealsByCode = new Map();
        for (const aCells of preOvEval?.domainRes?.aRows || []) {
          const codeNorm = normalizeOverrideProjectCode(aCells?.[2]);
          if (codeNorm && !crmDealsByCode.has(codeNorm)) {
            crmDealsByCode.set(codeNorm, mappedCrmARowToSnapshot_(aCells));
          }
        }
        const confirmedCodeSet = preOvEval?.domainRes?.confirmedDealCodes || new Set();
        const pipelineCodeSet = preOvEval?.domainRes?.pipelineDealCodes || new Set();
        reconciledOverrides = reconcileCrmOverridesAgainstDeals({
          overridesMap: storedOverridesMap,
          crmDealsByCode,
          confirmedRuleFn: (d) => confirmedCodeSet.has(normalizeOverrideProjectCode(d?.projectCode)),
          pipelineRuleFn: (d) => pipelineCodeSet.has(normalizeOverrideProjectCode(d?.projectCode)),
          nowDate,
        });
        activeCrmOverridesByCode = reconciledOverrides.effectiveOverridesByCode;
      }

      const preConfirmedSnap = snapshotEntityJobsForCrmBreaker(repo.confirmedJobs, "confirmed");
      const prePipelineSnap = snapshotEntityJobsForCrmBreaker(repo.pipelineJobs, "pipeline");

      /** @type {any} */
      let pipeStats = {
        updated: 0,
        dashDisc: 0,
        appDisc: 0,
        jobsToCheck: [],
        revertedJobs: [],
        deletedJobs: [],
        silentDeletedJobs: [],
        skippedRows: 0,
        logs: [],
        needsGapAudit: false,
        needsInvoiceGapAudit: false,
      };
      if (crmModeNorm === "pipeline" || crmModeNorm === "pipeandconf") {
        await progress("Reconciling pipeline jobs against CRM...");
        pipeStats = await processCrmWorkflowPure_({
          repo,
          alertGrid,
          keyInfoGrid,
          stageName: "Pipeline",
          evalCrmCompFn,
          nowDate,
          pausedConfirmedCodes: crmSanitizerContext.pausedConfirmedCodes,
          crmOverridesByCode: activeCrmOverridesByCode,
        });
        if (pipeStats.hasError || pipeStats.error) {
          hasCrmErrors = true;
          if (!firstCrmError) firstCrmError = `Error: CRM Workflow - ${pipeStats.error}`;
        }
      }

      /** @type {any} */
      let confStats = {
        updated: 0,
        dashDisc: 0,
        appDisc: 0,
        jobsToCheck: [],
        revertedJobs: [],
        deletedJobs: [],
        silentDeletedJobs: [],
        skippedRows: 0,
        logs: [],
        needsGapAudit: false,
        needsInvoiceGapAudit: false,
      };
      if (crmModeNorm === "pipeandconf" || crmModeNorm === "confirmed") {
        await progress("Reconciling confirmed jobs against CRM...");
        confStats = await processCrmWorkflowPure_({
          repo,
          alertGrid,
          keyInfoGrid,
          stageName: "Confirmed",
          evalCrmCompFn,
          nowDate,
          pausedConfirmedCodes: crmSanitizerContext.pausedConfirmedCodes,
          crmOverridesByCode: activeCrmOverridesByCode,
        });
        if (confStats.hasError || confStats.error) {
          hasCrmErrors = true;
          if (!firstCrmError) firstCrmError = `Error: CRM Workflow - ${confStats.error}`;
        }
      }

      massDeleteAborted = Boolean(pipeStats.massDeleteBlocked || confStats.massDeleteBlocked);

      const copyToConfFlag = String(
        repo.tenantKeyInfo?.automation_config?.crm?.pipelineAddJobsToConf ?? alertAcc.getA1("B82") ?? "No"
      )
        .trim()
        .toUpperCase();
      let instantStats = { needsGapAudit: false, logs: [] };
      try {
        if (!massDeleteAborted && crmModeNorm === "pipeline" && copyToConfFlag === "YES") {
          const rawInstLookback = String(repo.tenantKeyInfo?.automation_config?.crm?.monthsToCompare ?? "").trim();
          const instLookback =
            rawInstLookback.toLowerCase() === "all"
              ? "All"
              : (readNonNegIntOpt(rawInstLookback, readNonNegIntOpt(alertAcc.getA1("B55"), null)) ?? alertAcc.getA1("B55"));
          await progress("Processing instant 100% confirmed jobs...");
          const evalInst = evalCrmCompFn({
            lookbackA2: instLookback,
            stageB2: "Pipeline",
            e2Value: true,
          });
          instantStats =
            processInstantConfirmedJobsPure_({
              repo,
              crmCompGrid: evalInst.CRMComp,
              crmListGrid: evalInst.CRMList,
              keyInfoGrid,
              alertGrid,
              nowDate,
              pausedConfirmedCodes: crmSanitizerContext.pausedConfirmedCodes,
              crmOverridesByCode: activeCrmOverridesByCode,
            }) || { needsGapAudit: false, logs: [] };
        }
      } catch (instErr) {
        hasCrmErrors = true;
        if (!firstCrmError) firstCrmError = `Error: Instant Confirmed Jobs - ${instErr.message}`;
        if (!instantStats.logs) instantStats.logs = [];
        instantStats.logs.push(`[CRM Error] Instant Confirmed Jobs: ${instErr.message}`);
      }

      if (workingCrmCompGrid[3]) workingCrmCompGrid[3][20] = "No";

      if (!massDeleteAborted) {
        const dupBreakerRes = evaluateCrmPreCommitDuplicateAndSpikeGuard({
          preConfirmed: preConfirmedSnap,
          postConfirmed: snapshotEntityJobsForCrmBreaker(repo.confirmedJobs, "confirmed"),
          prePipeline: prePipelineSnap,
          postPipeline: snapshotEntityJobsForCrmBreaker(repo.pipelineJobs, "pipeline"),
          isAutomated: isAutomatedRun,
          allowOverride: Boolean(allowCrmSwingOverride || pullRes?.overrideUsed),
          clientName: ctx.clientName,
        });
        if (dupBreakerRes.tripped) {
          writeBreakerAborted = true;
          hasCrmErrors = true;
          isSuccess = false;
          if (!firstCrmError) firstCrmError = dupBreakerRes.reason;
          logs.push(dupBreakerRes.reason);
          if (!dryRun) {
            await import("../systemHealthWatchdog.js")
              .then(({ recordCircuitBreakerTripTelemetry }) =>
                recordCircuitBreakerTripTelemetry({
                  clientName: ctx.clientName,
                  subsystem: "crm_pull",
                  tabName: dupBreakerRes.tabName,
                  reason: dupBreakerRes.reason,
                })
              )
              .catch(() => {});
          }
        }
      }
      const circuitBreakerAborted = massDeleteAborted || writeBreakerAborted;

      // POST-PULL COMPARISON
      const newCrmOpps = [];
      const updatedCrmOpps = [];
      if (freshDataFromCrmGrid.length > 1 && (freshDataFromCrmGrid[0] || []).length > 0) {
        if (crmHeaders.length === 0) {
          crmHeaders = freshDataFromCrmGrid[0];
          crmColIndices = getCrmColumnIndices_(crmHeaders);
        }
        const afterCrmMap = new Map();
        for (let i = 1; i < freshDataFromCrmGrid.length; i++) {
          const r = freshDataFromCrmGrid[i];
          const id = String(r?.[crmColIndices.idIdx] || "").trim();
          const hasIdentity = hasPopulatedCrmRowIdentity_(r, crmColIndices);
          if (id && hasIdentity) afterCrmMap.set(id, r);
        }

        afterCrmMap.forEach((newRow, id) => {
          if (!beforeCrmMap.has(id)) {
            newCrmOpps.push(formatNewCrmLogEntry_(newRow, crmHeaders, crmColIndices));
          } else {
            const oldRow = beforeCrmMap.get(id);
            const changes = getCrmFieldChanges_(oldRow, newRow, crmHeaders, crmColIndices, DEFAULT_TZ);
            if (changes.length > 0) {
              const client =
                crmColIndices.clientIdx !== -1 && (newRow[crmColIndices.clientIdx] || oldRow[crmColIndices.clientIdx])
                  ? String(newRow[crmColIndices.clientIdx] || oldRow[crmColIndices.clientIdx]).trim()
                  : "";
              const job =
                crmColIndices.jobIdx !== -1 && (newRow[crmColIndices.jobIdx] || oldRow[crmColIndices.jobIdx])
                  ? String(newRow[crmColIndices.jobIdx] || oldRow[crmColIndices.jobIdx]).trim()
                  : "";
              const title = client && job ? `${client} | ${job}` : client || job || "Opportunity";
              updatedCrmOpps.push(`[ID: ${id}] ${title} - ${changes.join(", ")}`);
            }
          }
        });
      }

      // SHARED-REPO INSTANT GAP AUDIT (`3B` + `3C`)
      const requiresInvGapAudit =
        !circuitBreakerAborted &&
        Boolean(
          pipeStats.needsGapAudit ||
            confStats.needsGapAudit ||
            instantStats.needsGapAudit ||
            pipeStats.needsInvoiceGapAudit ||
            confStats.needsInvoiceGapAudit
        );
      const requiresExpGapAudit =
        !circuitBreakerAborted && Boolean(pipeStats.needsGapAudit || confStats.needsGapAudit || instantStats.needsGapAudit);
      const cleanSlateLogs = [];
      if (requiresInvGapAudit || requiresExpGapAudit) {
        await progress("Auditing invoice and expense gaps for updated jobs...");

        if (requiresInvGapAudit) {
          await ensureRepoCustomerPaymentStats_(repo);
          const staleInvoicePushDays = parseStalePushDays(
            repo.tenantKeyInfo?.automation_config?.invoices?.stalePushDays,
            DEFAULT_STALE_PUSH_DAYS
          );
          const invGapRes = auditInvoiceGapsOnRepo(repo, {
            alertGrid,
            keyInfoGrid,
            nowDate,
            pushDays: staleInvoicePushDays,
          });
          if ((invGapRes?.count || 0) > 0) {
            msg += ` | Inv Gaps: ${invGapRes.count}`;
            let invMsg = `[CRM Automation] Auto-generated/adjusted ${invGapRes.count} placeholder invoice(s).`;
            if (invGapRes.logs?.length > 0) {
              invMsg += "\n" + invGapRes.logs.map((l) => (l.startsWith("•") ? l : `• ${l}`)).join("\n");
            }
            cleanSlateLogs.push(invMsg);
          }
        }

        if (requiresExpGapAudit) {
          await repo.refreshOutgoingsRow111InMemory();
          const staleExpensePushDays = parseStalePushDays(
            repo.tenantKeyInfo?.automation_config?.expenses?.stalePushDays,
            DEFAULT_STALE_PUSH_DAYS
          );
          const expGapRes = await auditAllOutgoingsGapsOnRepo(repo, {
            alertGrid,
            keyInfoGrid,
            nowDate,
            pushDays: staleExpensePushDays,
          });
          if ((expGapRes?.count || 0) > 0 || (expGapRes?.strictCount || 0) > 0) {
            msg += ` | Exp Gaps: ${expGapRes.count}`;
            let csMsg = `[CRM Automation] Auto-generated/Adjusted ${expGapRes.count} expense entries for Clean Slate jobs.`;
            if (expGapRes.logs?.length > 0) {
              csMsg += "\n" + expGapRes.logs.map((l) => (l.startsWith("•") ? l : `• ${l}`)).join("\n");
            }
            cleanSlateLogs.push(csMsg);
          }
        }
      }

      updateCount = circuitBreakerAborted ? 0 : (pipeStats.updated || 0) + (confStats.updated || 0);
      if (msg === "") {
        msg = circuitBreakerAborted ? (firstCrmError || "CRM safety circuit breaker tripped") : "Run OK";
      }

      if (!circuitBreakerAborted) {
        alertAcc.setCell(2, 34, pipeStats.dashDisc || 0); // AH2
        alertAcc.setCell(2, 35, pipeStats.appDisc || 0);  // AI2
        alertAcc.setCell(2, 36, confStats.dashDisc || 0); // AJ2
        alertAcc.setCell(2, 37, confStats.appDisc || 0);  // AK2

        const allJobsToCheck = [...(pipeStats.jobsToCheck || []), ...(confStats.jobsToCheck || [])];
        const allReverted = [...(pipeStats.revertedJobs || []), ...(confStats.revertedJobs || [])];
        const allAlertedDeleted = [...(pipeStats.deletedJobs || []), ...(confStats.deletedJobs || [])];
        alertAcc.setCell(2, 40, allJobsToCheck.length > 0 ? "Yes" : "No"); // AN2
        alertAcc.setCell(2, 41, allReverted.length > 0 ? "Yes" : "No");    // AO2
        alertAcc.setCell(2, 42, allAlertedDeleted.length > 0 ? "Yes" : "No");     // AP2
      }
      const allReverted = [...(pipeStats.revertedJobs || []), ...(confStats.revertedJobs || [])];
      const allAlertedDeleted = [...(pipeStats.deletedJobs || []), ...(confStats.deletedJobs || [])];
      const allSilentDeleted = [...(pipeStats.silentDeletedJobs || []), ...(confStats.silentDeletedJobs || [])];
      const allDeleted = [...allAlertedDeleted, ...allSilentDeleted];

      let crmLogs = [];
      if (pullRes?.overrideUsed && pullRes?.overrideInfo) {
        const approver = pullRes.overrideInfo.approvedBy || overrideApprovedBy || userEmail || "PMA User";
        crmLogs.push(
          `[CRM Sync Guard] One-time override approved by ${approver} — proceeded with sync (${pullRes.overrideInfo.existingCount} -> ${pullRes.overrideInfo.incomingCount} jobs).`
        );
      }

      const crmPullSection = [];
      if (newCrmOpps.length > 0) {
        let text = `• New Opportunities (${newCrmOpps.length}):\n` + newCrmOpps.slice(0, 20).map((s) => `  - ${s}`).join("\n");
        if (newCrmOpps.length > 20) text += `\n  ...and ${newCrmOpps.length - 20} more`;
        crmPullSection.push(text);
      }
      if (updatedCrmOpps.length > 0) {
        let text = `• Updated Opportunities (${updatedCrmOpps.length}):\n` + updatedCrmOpps.slice(0, 20).map((s) => `  - ${s}`).join("\n");
        if (updatedCrmOpps.length > 20) text += `\n  ...and ${updatedCrmOpps.length - 20} more`;
        crmPullSection.push(text);
      }

      if (crmPullError) {
        crmLogs.push(`Error: CRM Download - ${crmPullError}`);
        hasCrmErrors = true;
        if (!firstCrmError) firstCrmError = `Error: CRM Download - ${crmPullError}`;
      } else if (crmPullSection.length > 0) {
        crmLogs.push(`[CRM Download]\n` + crmPullSection.join("\n\n"));
      } else {
        crmLogs.push(`[CRM Download]\n• No new or updated opportunities.`);
      }

      let sanitizerLogLines = [];
      if (!circuitBreakerAborted && crmSanitizerContext) {
        const propRes = buildCrmSanitizerScriptPropUpdates({
          collector: crmSanitizerContext.collector,
          previousScriptProperties: postPullScriptProps,
          activeRawFingerprintsByCode: crmSanitizerContext.activeRawFingerprintsByCode,
        });
        if (!dryRun && (Object.keys(propRes.updates).length > 0 || propRes.clearKeys.length > 0)) {
          await persistConnectorScriptProperties(ctx, propRes.updates, propRes.clearKeys).catch(() => {});
        }
        sanitizerLogLines = propRes.newlyDetectedLogs || [];
      }

      if (sanitizerLogLines.length > 0) crmLogs = crmLogs.concat(sanitizerLogLines);
      if (reconciledOverrides?.logs?.length > 0) crmLogs = crmLogs.concat(reconciledOverrides.logs);
      if (cleanSlateLogs.length > 0) crmLogs = crmLogs.concat(cleanSlateLogs);
      if (pipeStats.logs?.length > 0) crmLogs = crmLogs.concat(pipeStats.logs);
      if (confStats.logs?.length > 0) crmLogs = crmLogs.concat(confStats.logs);
      if (instantStats.logs?.length > 0) crmLogs = crmLogs.concat(instantStats.logs);

      if (allReverted.length > 0) crmLogs.push(`[CRM] Pipeline 'Yes' reverted to 'No' for Job IDs: ${[...new Set(allReverted)].join(", ")}`);
      if (allDeleted.length > 0) crmLogs.push(`[CRM] Permanent Deletions performed for Job IDs: ${[...new Set(allDeleted)].join(", ")}`);

      const confDeletedCount = (confStats.deletedJobs?.length || 0) + (confStats.silentDeletedJobs?.length || 0);
      const pipeDeletedCount = (pipeStats.deletedJobs?.length || 0) + (pipeStats.silentDeletedJobs?.length || 0);
      const totalDeleted = confDeletedCount + pipeDeletedCount;
      const totalSkipped = (pipeStats.skippedRows || 0) + (confStats.skippedRows || 0);
      if (confDeletedCount > 0) crmLogs.push(`[CRM] Deleted ${confDeletedCount} job(s) from Confirmed.`);
      if (pipeDeletedCount > 0) crmLogs.push(`[CRM] Deleted ${pipeDeletedCount} job(s) from Pipeline.`);
      if (totalSkipped > 0) crmLogs.push(`[CRM] Skipped ${totalSkipped} rows due to matching logic or missing IDs.`);

      const hasOtherCrmChanges =
        sanitizerLogLines.length > 0 ||
        (reconciledOverrides?.logs?.length > 0) ||
        cleanSlateLogs.length > 0 ||
        (pipeStats.logs && pipeStats.logs.length > 0) ||
        (confStats.logs && confStats.logs.length > 0) ||
        (instantStats.logs && instantStats.logs.length > 0) ||
        allReverted.length > 0 ||
        allDeleted.length > 0 ||
        totalDeleted > 0;
      const hasRealCrmChanges = newCrmOpps.length > 0 || updatedCrmOpps.length > 0 || hasOtherCrmChanges;

      if (hasCrmErrors) {
        isSuccess = false;
        msg = firstCrmError || "Error in CRM";
        summaryText = hasRealCrmChanges ? "CRM Updates with errors" : firstCrmError || "Error in CRM";
      } else if (hasRealCrmChanges) {
        summaryText = "CRM Updates Applied";
      } else {
        crmLogs.push("No updates found in Pipeline or Confirmed.");
        summaryText = "No changes required";
      }

      logs.push(...crmLogs);
      await progress(summaryText);

      // Atomic commit of entity changes (unless circuit breaker aborted)
      if (!dryRun && !circuitBreakerAborted) {
        const hadPriorErrors = hasCrmErrors;
        const { preloadClientRelationalJobsBundle } = await import("../relationalJobsService.js");
        const beforeCrmBookingBundle = !repoOverride && ctx?.clientId
          ? await preloadClientRelationalJobsBundle(ctx, { includeConfirmed: true, includePipeline: false }).catch(() => null)
          : null;
        try {
          const commitRes = await repo.commit({
            dryRun: false,
            skipComparisonRecompute: true,
          });
          crmDirtyJobTabs = Array.isArray(commitRes?.dirtyJobTabs) ? commitRes.dirtyJobTabs : [];
          entityWriteSucceeded = true;
          if (beforeCrmBookingBundle && crmDirtyJobTabs.includes("Confirmed")) {
            try {
              const afterCrmBookingBundle = await preloadClientRelationalJobsBundle(ctx, {
                includeConfirmed: true,
                includePipeline: false,
              }).catch(() => null);
              if (afterCrmBookingBundle) {
                const { reconcileCrmConfirmedBookings } = await import("../bookingAdjustmentsService.js");
                const { getSupabaseAdmin } = await import("../supabaseClient.js");
                const bkRes = await reconcileCrmConfirmedBookings(getSupabaseAdmin(), ctx, {
                  beforeBundle: beforeCrmBookingBundle,
                  afterBundle: afterCrmBookingBundle,
                  tenantKeyInfo: repo.tenantKeyInfo || tki || {},
                });
                if ((bkRes?.additions || 0) > 0 || (bkRes?.reductions || 0) > 0) {
                  await recalculateClientPureRelational({
                    clientId: ctx.clientId,
                    clientName: ctx.clientName,
                    persist: true,
                    dirtyDomains: ["confirmed"],
                  }).catch(() => {});
                }
              }
            } catch (bkErr) {
              console.warn("[pureCrmAutomatorService] booking delta reconcile warning:", bkErr?.message || bkErr);
            }
          }
          if (!repoOverride && repo.clientId) {
            await persistReconciledCrmOverrides({
              clientId: repo.clientId,
              rowsToUpsert: reconciledOverrides.rowsToUpsert,
              rowsToDelete: reconciledOverrides.rowsToDelete,
            }).catch(() => {});
            const allDeleteBlocked = [...(pipeStats.deleteBlockedJobs || []), ...(confStats.deleteBlockedJobs || [])];
            for (const blk of allDeleteBlocked) {
              await recordDeleteBlockedConflict({
                clientId: repo.clientId,
                clientName: repo.clientName,
                job: blk.job,
                crmTool: String(kiAcc.getA1("Q8") || "CRM").trim(),
                nowDate,
              }).catch(() => {});
            }
          }
          const commRes = await reconcileCommissionsAfterCrmRun_(ctx, { dryRun });
          if (commRes.logs?.length > 0) logs.push(...commRes.logs);
          const commTouchedCount =
            (commRes.createdCount || 0) + (commRes.updatedCount || 0) + (commRes.linkedCount || 0);
          if (commTouchedCount > 0) {
            updateCount += commTouchedCount;
            msg = msg === "Run OK" ? `Run OK | Comm: ${commTouchedCount}` : `${msg} | Comm: ${commTouchedCount}`;
          }
        } catch (commitErr) {
          if (commitErr?.recomputeOnlyError) {
            entityWriteSucceeded = true;
            recomputeOnlyError = !hadPriorErrors;
          }
          throw commitErr;
        }
      }

      if (!dryRun) {
        await insertAutomationLogEntries(
          ctx,
          [{ timestamp: nowDate.toISOString(), category: "CRM", summary: summaryText, details: logs.join("\n") }],
          { source: "automator" }
        ).catch(() => {});
      }
    }
  } catch (e) {
    isSuccess = false;
    hasCrmErrors = true;
    msg = "Error: CRM Sequence - " + e.message;
    summaryText = "Error: CRM Sequence";
    logs.push("Error: CRM Sequence - " + e.message);
    if (workingCrmCompGrid[3]) workingCrmCompGrid[3][20] = "No";
    await progress("Error: " + e.message);
    if (!dryRun) {
      await insertAutomationLogEntries(
        ctx,
        [{ timestamp: nowDate.toISOString(), category: "CRM", summary: "Error: CRM Sequence", details: "Error: CRM Sequence - " + e.message }],
        { source: "automator" }
      ).catch(() => {});
    }
  } finally {
    const rawHistory = alertAcc.getA1("BM3");
    const rolling = computeUpdatedRollingLog_(rawHistory, updateCount, isSuccess, msg || "Run OK", nowDate.getTime());
    alertAcc.setCell(3, 65, rolling.historyJson); // BM3
    alertAcc.setCell(3, 29, rolling.summary);     // AC3
    alertAcc.setCell(3, 28, nowDate);             // AB3
    alertAcc.setCell(4, 8, "NO");                 // H4

    if (!dryRun) {
      if (ctx?.clientId) {
        await persistRollingExecHistory(ctx, "crm", rolling.historyJson, { nowDate }).catch(() => {});
      }
      await syncMasterContextGridsToConfig(ctx, {
        CRMList: workingCrmListGrid,
        CRMComp: workingCrmCompGrid,
      }).catch(() => {});
      invalidateClientRelationalMasterCache(ctx.clientName);
      invalidateClientNativeMasterCompCache(ctx.clientName);
      invalidateMasterEngineCache(ctx.clientName, "master", null, { invalidateSheetContext: false });
      const touchedConfirmed =
        crmDirtyJobTabs.includes("Confirmed") || msg.includes("Inv Gaps") || msg.includes("Exp Gaps");
      await computeAndPersistNativeMasterComparisons(ctx, {
        domains: touchedConfirmed ? ["crm", "inv", "dir"] : ["crm", "dir"],
        source: "db",
      }).catch(() => {});
      await invalidatePmaClientCache(
        ctx.clientSheetId,
        ctx.masterSheetId,
        ["salaries", "jobs", "invoices", "outgoings", "retainers", "cash", "views"]
      ).catch(() => {});
      await invalidateClientActivityCache(ctx.clientName).catch(() => {});
      if (ctx?.clientId && crmLockHeld) {
        await releaseSequenceLock(ctx, "crm", nowDate, { lockToken: crmLockToken }).catch(() => { });
      }
    }
  }

  return {
    success: isSuccess,
    clientName: ctx.clientName,
    userEmail,
    updateCount,
    crmDealsPulled,
    crmSyncBlocked,
    summary: summaryText,
    logs,
    hadError: hasCrmErrors || !isSuccess,
    circuitBreakerTripped: Boolean(massDeleteAborted || writeBreakerAborted),
    entityWriteSucceeded,
    recomputeOnlyError,
    dcaGrid: alertGrid,
    keyInfoGrid,
    crmListGrid: workingCrmListGrid,
    confirmedDealCodes: Array.from(latestConfirmedDealCodes),
    tki: tki || repo.tenantKeyInfo || null,
  };
}
