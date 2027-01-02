/**
 * ============================================================================
 * RELATIONAL PORTAL JOBS DIRECT SQL SERVICE (Stage 8C-2b)
 * ============================================================================
 * Zero-Sheets PostgreSQL execution for `/api/portal/save-job`,
 * `/api/portal/confirm-job`, and `/api/portal/unconfirm-job` when
 * `clients.jobs_write_mode === 'relational_direct'` and Phase 8 / Phase 2
 * relational read+write modes are active.
 *
 * Security / Circular-Import Guardrail:
 *   NEVER add top-level static imports from `./workspaces.js`, `./retainers.js`,
 *   `./proactiveChecks.js`, or `./accountingCatalogService.js`. Use lazy
 *   `await import(...)` inside async functions when pure helpers are needed.
 * ============================================================================
 */

import { resolveZeroSafeDaysToPay } from "../utils/daysToPayHelpers.js";
import { normalizeJobClientFieldsForSave } from "../utils/noClientNameHelpers.js";
import { repointJobTransitionForeignKeys } from "./utils/jobTransitionFkHelpers.js";
import { getSupabaseAdmin } from "./supabaseClient.js";
import { sanitizeFormulaInput, sanitizeJobSlice } from "./userPermissions.js";
import { commitDirectRelationalProjectionToEngine_, resolveStage2WriteMode_ } from "./masterEngineService.js";
import { withDeferredClientCommit } from "./deferredCommitAndRecalcCoordinator.js";
import { persistIsolatedJobPureEntityAdapter_ } from "./relationalJobWriteEngine.js";
import {
  buildJobInvoiceLineIdsDbPatch,
  checkInvoiceLineAllocationsSchemaStatus,
  extractJobInvoiceLineIds,
} from "./invoiceLineAllocationsSchemaStatus.js";
import {
  buildCanonicalJobTabHeaderRow,
  parseTabGridToRelationalModel,
  projectPhase8ModelToTabGrid,
  resolveAuthoritativeJobAnchor,
} from "./relationalJobsService.js";
import {
  allocateSheetRowsAtomic,
  getLiveClientTabGrid_,
  isClientSheetBridgeOff,
  isDirectRelationalWriteEnabled,
  mergePreservedJobExtraFields_,
  resolveDirectWriteContext_,
  resolveSlotFkMapsDirect_,
} from "./relationalWorkspaceService.js";
import {
  syncFixedRetainerPeriodsAndSeriesDirect_,
  provisionRetainerChildRowsDirect,
  changeRetainerStartDateDirect,
  changeRetainerEndDateDirect,
  createVariableRetainerSeriesDirect,
} from "./relationalRetainersService.js";
import {
  repackClientBridgeLayoutMap,
  splitEntityFormulasAndNotes,
  syncJobBridgeLayoutAfterDirectWrite,
} from "./phase8BridgeLayoutService.js";
import {
  detectJobFormulaConflicts_,
  buildFormulaOverrideWarningResponse,
} from "./formulaOverrideHelper.js";
import { getJobExternalSheetLinks } from "./externalSheetLinksService.js";
import { getToleranceValues } from "./sharedHelpers.js";
import { loadTenantKeyInfo } from "./tenantKeyInfoService.js";
import { isWave10DirectCostsV2Active, resolveDirectCostsSettings } from "./calcEngine/wave10DirectCostsVersion.js";
import { attachJobCostingOptOutPayload, checkDirectCostsV2SchemaStatus, readJobCostingOptOut } from "./directCostsV2SchemaStatus.js";
import { applyWave10PortalParentRowValues_, computeWave10LockedContractorFromExpenses, mergePreservedExpenseCategoryMeta_ } from "./directCostsV2JobReadWriteHelpers.js";
import { recordCrmFieldOverrides, recordCrmStageOverride, overrideValuesEqual_ } from "./crmOverridesService.js";
import { extractCrmFieldMappingsFromTki, resolveCrmTabFieldLocks } from "../utils/crmSyncPermissions.js";
import { relinkNotesForJobChange } from "./pulseNotesService.js";
import { buildJobNoteKey, buildJobNoteLabel } from "../utils/pulseNotesKeys.js";
import {
  sumRealReceivedJobExpenses,
  computeJobCostingContractorFromBills,
} from "../utils/jobItemsHelpers.js";
import {
  canonicalizeInvoiceStatus,
  canonicalizeExpenseStatus,
  stripSheetTextEscape,
  toSheetDateFormat,
  parseSheetDate,
  hasActiveCrmIntegration,
  isCrmDrivenTab,
  getCrmDisplayName,
  NO_END_DATE_SHEET_VALUE,
  isNoEndDateSentinel,
  isJobCostingStyle,
  isJobCostingColJLikelihoodFormula,
  getJobCostingRowFormulasMap,
  rewriteRowFormulasToTargetRow,
  normalizeLikelihoodInput,
  formatLikelihood,
  isPlaceholderInvoice,
  isPlaceholderExpense,
  parseVariableRetainerTag,
  formatVariableRetainerTag,
  evaluateVariableRetainerConversionEligibility,
  buildJobAddedMeta,
  normalizeClientJobCreationOrigin,
  parseAccountingFloat,
  normalizeJobMoneyFieldsForSave,
  sanitizeInheritedPlaceholderDefaults,
  resolveDirectCostPlaceholderVat,
} from "../utils/helpers.js";

const isDangerousFormulaStr_ = (val) =>
  typeof val === "string" &&
  /=\s*[\s\S]*\b(IMPORT(?:XML|DATA|HTML|FEED|RANGE)|IMAGE|HYPERLINK|QUERY|WEBSERVICE|GOOGLEFINANCE|FILTERXML)\s*\(/i.test(val);

function parseMoneyVal_(val) {
  const num = parseAccountingFloat(val, { stripPercent: false, strict: false });
  return num !== null ? num : 0;
}

function parseMoneyOrBlank_(val, canEnterFormulas = false) {
  if (val === undefined || val === null || val === "") return "";
  if (typeof val === "string" && val.trim().startsWith("=")) {
    const trimmedF = val.trim();
    if (canEnterFormulas && !isDangerousFormulaStr_(trimmedF)) {
      return trimmedF;
    }
    return sanitizeFormulaInput(val);
  }
  const num = parseAccountingFloat(val, { stripPercent: false, strict: false });
  return num !== null ? num : sanitizeFormulaInput(String(val).trim());
}

function parseNumberOrFallback_(val, defaultVal = /** @type {any} */ ("")) {
  if (val === undefined || val === null || val === "") return defaultVal;
  const num = parseAccountingFloat(val, { stripPercent: true, strict: false });
  if (num !== null) return num;
  return defaultVal !== "" ? defaultVal : sanitizeFormulaInput(String(val).trim());
}

function parseTextVal_(val) {
  if (val === undefined || val === null) return "";
  return sanitizeFormulaInput(String(val).trim());
}

function parseInvoiceStatusVal_(val) {
  if (val === undefined || val === null) return "";
  const s = canonicalizeInvoiceStatus(val);
  if (s.toLowerCase() === "pending") return "";
  return sanitizeFormulaInput(s);
}

function parseExpenseStatusVal_(val) {
  if (val === undefined || val === null) return "";
  const s = canonicalizeExpenseStatus(val);
  if (s.toLowerCase() === "pending") return "";
  return sanitizeFormulaInput(s);
}

function slicePad_(row, start, end) {
  const out = [];
  for (let i = start; i < end; i++) {
    out.push(row[i] !== undefined ? row[i] : "");
  }
  return out;
}

function readCrmConfigFromKeyInfoGrid_(keyInfoGrid) {
  let crmTool = "None";
  let crmDrives = "NA";
  if (Array.isArray(keyInfoGrid)) {
    const r8 = keyInfoGrid[7] || [];
    const r9 = keyInfoGrid[8] || [];
    if (r8[16] !== undefined && String(r8[16]).trim() !== "") crmTool = String(r8[16]).trim();
    if (r9[16] !== undefined && String(r9[16]).trim() !== "") crmDrives = String(r9[16]).trim();
  }
  return { crmTool, crmDrives };
}

function buildHeaderColDict_(headerRow, isTargetConfirmed) {
  const isJc = isJobCostingStyle({ headers: headerRow });
  const headers = (headerRow || []).map((h) => String(h || "").toLowerCase().trim().replace(/\s+/g, " "));
  const colMap = {};
  const cleanColMap = {};
  const cleanStr = (s) => String(s || "").toLowerCase().replace(/[^a-z0-9]/g, "");
  headers.forEach((h, idx) => {
    if (h) {
      colMap[h] = idx;
      const c = cleanStr(h);
      if (c && cleanColMap[c] === undefined) cleanColMap[c] = idx;
    }
  });
  const getColIdx = (aliases, fallbackIdx = -1) => {
    const list = Array.isArray(aliases) ? aliases : [aliases];
    for (const alias of list) {
      const norm = alias.toLowerCase().trim().replace(/\s+/g, " ");
      if (colMap[norm] !== undefined) return colMap[norm];
      const cl = cleanStr(alias);
      if (cleanColMap[cl] !== undefined) return cleanColMap[cl];
    }
    return fallbackIdx;
  };
  return {
    client: getColIdx(["client"], 0),
    jobName: getColIdx(["job name"], 1),
    projectCode: getColIdx(["project code"], 2),
    lead: getColIdx(["lead"], -1),
    dateConfirmed: getColIdx(["date conf", "date originally added to pipeline", "date confirmed", "date added"], 3),
    leadSource: getColIdx(["lead src", "lead source"], 4),
    contractorCosts: getColIdx(["direct contractor costs", "contractor costs"], isJc ? 10 : -1),
    externalCosts: getColIdx(["direct pass-through costs", "external costs"], isJc ? 16 : -1),
    rechargedExpenses: isTargetConfirmed ? getColIdx(["recharged expenses (excl vat)", "rechgd exp", "recharged expenses"], 17) : -1,
    splitStr: getColIdx(["revunevensplit", "rev uneven split", "rev_uneven_split", "uneven split"], 30),
    revenue: getColIdx(["revenue (proj total / ongoing pm) - excl vat", "revenue"], 32),
    directCosts: getColIdx(["direct costs (proj total / ongoing pm) - excl vat", "direct costs"], 33),
    vat: getColIdx(["vat?"], 34),
    projectRetainer: getColIdx(["project / retainer", "project/retainer"], 35),
    productLine: getColIdx(["prod. line", "product line"], 36),
    startDate: getColIdx(["start date"], 37),
    endDate: getColIdx(["end date"], 38),
    likelihood: getColIdx(["% likel.", "% likelihood", "% likely", "likelihood"], 39),
    prodTime: getColIdx(["prod. time", "production time"], -1),
    inv: [
      { amount: getColIdx(["project invoice 1 / monthly retainer (excl vat)", "project invoice 1 / monthly retainer (excl. vat)", "project invoice 1", "inv 1 amount"], 41), ref: getColIdx(["inv 1 ref"], 42), sendDate: getColIdx(["inv 1 send date", "inv 1 date"], 43), days: getColIdx(["inv 1 days to pay", "inv 1 days"], 44), status: getColIdx(["inv 1 status"], 45), rechgd: isTargetConfirmed ? getColIdx(["inv 1 of which rechgd", "inv. 1 of which rechgd", "inv 1 recharged", "inv 1 rechgd"], 46) : -1, costMonth: isTargetConfirmed ? getColIdx(["inv 1 cost month", "inv. 1 cost month"], 47) : -1, desc: !isTargetConfirmed ? getColIdx(["inv 1 descr.", "inv 1 desc"], -1) : -1 },
      { amount: getColIdx(["project invoice 2 (excl vat)", "project invoice 2 (excl. vat)", "project invoice 2", "inv 2 amount"], 48), ref: getColIdx(["inv 2 ref"], 49), sendDate: getColIdx(["inv 2 send date", "inv 2 date"], 50), days: getColIdx(["inv 2 days to pay", "inv 2 days"], 51), status: getColIdx(["inv 2 status"], 52), rechgd: isTargetConfirmed ? getColIdx(["inv 2 of which rechgd", "inv. 2 of which rechgd", "inv 2 recharged", "inv 2 rechgd"], 53) : -1, costMonth: isTargetConfirmed ? getColIdx(["inv 2 cost month", "inv. 2 cost month"], 54) : -1, desc: !isTargetConfirmed ? getColIdx(["inv 2 descr.", "inv 2 desc"], -1) : -1 },
      { amount: getColIdx(["project invoice 3 (excl vat)", "project invoice 3 (excl. vat)", "project invoice 3", "inv 3 amount"], 55), ref: getColIdx(["inv 3 ref"], 56), sendDate: getColIdx(["inv 3 send date", "inv 3 date"], 57), days: getColIdx(["inv 3 days to pay", "inv 3 days"], 58), status: getColIdx(["inv 3 status"], 59), rechgd: isTargetConfirmed ? getColIdx(["inv 3 of which rechgd", "inv. 3 of which rechgd", "inv 3 recharged", "inv 3 rechgd"], 60) : -1, costMonth: isTargetConfirmed ? getColIdx(["inv 3 cost month", "inv. 3 cost month"], 61) : -1, desc: !isTargetConfirmed ? getColIdx(["inv 3 descr.", "inv 3 desc"], -1) : -1 },
    ],
    dir: [
      {
        desc: getColIdx(["direct inv 1 descr.", "direct inv 1 desc"], 75),
        amount: getColIdx(["direct inv 1 amt", "direct inv 1 amount"], 76),
        vat: getColIdx(["dir inv. 1 vat?", "dir inv 1 vat?", "direct inv 1 vat?"], 77),
        recDate: getColIdx(["direct inv 1 rec date", "dir inv. 1 rec date", "dir inv 1 rec date"], 78),
        days: getColIdx(["dir inv 1 days to pay", "dir inv. 1 days to pay", "dir inv 1 days"], 79),
        status: getColIdx(["dir inv 1 status"], 80),
        appId: getColIdx(["dir inv 1 app id", "dir inv. 1 app id"], 81),
      },
      {
        desc: getColIdx(["direct inv 2 descr.", "direct inv 2 desc"], 82),
        amount: getColIdx(["direct inv 2 amt", "direct inv 2 amount"], 83),
        vat: getColIdx(["dir inv. 2 vat?", "dir inv 2 vat?", "direct inv 2 vat?"], 84),
        recDate: getColIdx(["direct inv 2 rec date", "dir inv. 2 rec date", "dir inv 2 rec date"], 85),
        days: getColIdx(["dir inv 2 days to pay", "dir inv. 2 days to pay", "dir inv 2 days"], 86),
        status: getColIdx(["dir inv 2 status"], 87),
        appId: getColIdx(["dir inv 2 app id", "dir inv. 2 app id"], 88),
      },
      {
        desc: getColIdx(["direct inv 3 descr.", "direct inv 3 desc"], 89),
        amount: getColIdx(["direct inv 3 amt", "direct inv 3 amount"], 90),
        vat: getColIdx(["dir inv. 3 vat?", "dir inv 3 vat?", "direct inv 3 vat?"], 91),
        recDate: getColIdx(["direct inv 3 rec date", "dir inv. 3 rec date", "dir inv 3 rec date"], 92),
        days: getColIdx(["dir inv 3 days to pay", "dir inv. 3 days to pay", "dir inv 3 days"], 93),
        status: getColIdx(["dir inv 3 status"], 94),
        appId: getColIdx(["dir inv 3 app id", "dir inv. 3 app id"], 95),
      },
    ],
  };
}

function applyParentRowValuesDirect_(rowArray, job, cols, invoiceSlots, expenseSlots, options = {}) {
  const { isJobCosting = false, isWave10V2 = false, dcCfg = null, sheetName = "Confirmed", rowNum = 2, canEnterFormulas = false, commissionsEnabled = false } = options;

  if (cols.client !== -1 && job.client !== undefined) rowArray[cols.client] = parseTextVal_(job.client);
  if (cols.jobName !== -1 && job.jobName !== undefined) rowArray[cols.jobName] = parseTextVal_(job.jobName);
  if (cols.projectCode !== -1 && job.projectCode !== undefined) rowArray[cols.projectCode] = parseTextVal_(job.projectCode);
  if (cols.lead !== -1 && job.lead !== undefined) rowArray[cols.lead] = parseTextVal_(job.lead);
  if (cols.dateConfirmed !== -1 && job.dateConfirmed !== undefined) rowArray[cols.dateConfirmed] = toSheetDateFormat(job.dateConfirmed);
  if (cols.leadSource !== -1 && job.leadSource !== undefined) rowArray[cols.leadSource] = parseTextVal_(job.leadSource);
  if (cols.splitStr !== -1 && job.splitStr !== undefined) rowArray[cols.splitStr] = parseTextVal_(job.splitStr);
  if (cols.vat !== -1 && job.vat !== undefined) rowArray[cols.vat] = parseTextVal_(job.vat);
  if (cols.projectRetainer !== -1 && job.projectRetainer !== undefined) rowArray[cols.projectRetainer] = parseTextVal_(job.projectRetainer);
  if (cols.productLine !== -1 && job.productLine !== undefined) rowArray[cols.productLine] = parseTextVal_(job.productLine);

  const isRet = String(job.projectRetainer || "").trim().toLowerCase() === "retainer";
  const resolvedEndDate =
    job.noEndDate || isNoEndDateSentinel(job.endDate) || (isRet && !String(job.endDate || "").trim())
      ? NO_END_DATE_SHEET_VALUE
      : job.endDate !== undefined
        ? toSheetDateFormat(job.endDate)
        : undefined;

  if (isWave10V2) {
    applyWave10PortalParentRowValues_(rowArray, job, cols, rowNum, {
      dcCfg,
      canEnterFormulas,
      parseMoneyOrBlankFn: parseMoneyOrBlank_,
      sanitizeFormulaFn: sanitizeFormulaInput,
      toSheetDateFn: toSheetDateFormat,
      resolvedEndDate,
    });
  } else if (isJobCosting) {
    const revVal = job.revenue !== undefined ? job.revenue : job.jobRevenue;
    if (cols.revenue !== -1 && revVal !== undefined) rowArray[cols.revenue] = parseMoneyOrBlank_(revVal, canEnterFormulas);
    if (cols.startDate !== -1 && job.startDate !== undefined) rowArray[cols.startDate] = toSheetDateFormat(job.startDate);
    if (cols.endDate !== -1 && resolvedEndDate !== undefined) rowArray[cols.endDate] = resolvedEndDate;
    if (cols.contractorCosts !== -1 && job.contractorCosts !== undefined) {
      const rawCc = String(job.contractorCosts ?? "").trim();
      if (rawCc === "") {
        rowArray[cols.contractorCosts] = `=M${rowNum}*KeyInfo!$D$13`;
      } else if (rawCc.startsWith("=")) {
        rowArray[cols.contractorCosts] = canEnterFormulas ? rawCc : sanitizeFormulaInput(rawCc);
      } else {
        rowArray[cols.contractorCosts] = parseMoneyOrBlank_(rawCc, canEnterFormulas);
      }
    }
    if (cols.externalCosts !== -1 && job.externalCosts !== undefined) {
      rowArray[cols.externalCosts] = parseMoneyOrBlank_(job.externalCosts, canEnterFormulas);
    }

    const fMap = getJobCostingRowFormulasMap(sheetName, rowNum, { commissionsEnabled });
    for (const [colStr, formula] of Object.entries(fMap)) {
      const c = Number(colStr);
      if (c === 10 && rowArray[10] !== "" && rowArray[10] !== undefined) continue;
      rowArray[c] = formula;
    }
  } else {
    if (cols.revenue !== -1 && job.revenue !== undefined) rowArray[cols.revenue] = parseMoneyOrBlank_(job.revenue, canEnterFormulas);
    if (cols.directCosts !== -1 && job.directCosts !== undefined) rowArray[cols.directCosts] = parseMoneyOrBlank_(job.directCosts, canEnterFormulas);
    if (cols.startDate !== -1 && job.startDate !== undefined) rowArray[cols.startDate] = toSheetDateFormat(job.startDate);
    if (cols.endDate !== -1 && resolvedEndDate !== undefined) rowArray[cols.endDate] = resolvedEndDate;
  }

  if (cols.rechargedExpenses !== -1 && job.rechargedExpenses !== undefined) {
    const rechVal = parseMoneyOrBlank_(job.rechargedExpenses, canEnterFormulas);
    rowArray[cols.rechargedExpenses] = rechVal === 0 ? "" : rechVal;
  }

  if (cols.likelihood !== -1 && job.likelihood !== undefined) {
    const normalizedLikel = normalizeLikelihoodInput(parseTextVal_(job.likelihood));
    if (!(typeof rowArray[cols.likelihood] === "string" && rowArray[cols.likelihood].startsWith("="))) {
      rowArray[cols.likelihood] = normalizedLikel;
    }
  }
  if (cols.prodTime !== -1 && job.prodTime !== undefined) rowArray[cols.prodTime] = parseNumberOrFallback_(job.prodTime);

  for (let s = 1; s <= 3; s++) {
    const invMap = cols.inv[s - 1];
    const inv = invoiceSlots?.[s];
    if (inv) {
      if (invMap.amount !== -1) rowArray[invMap.amount] = parseMoneyOrBlank_(inv.amount, canEnterFormulas);
      if (invMap.ref !== -1) rowArray[invMap.ref] = stripSheetTextEscape(inv.ref);
      if (invMap.sendDate !== -1) rowArray[invMap.sendDate] = toSheetDateFormat(inv.sendDate);
      if (invMap.days !== -1) rowArray[invMap.days] = parseNumberOrFallback_(inv.days, 30);
      if (invMap.status !== -1) rowArray[invMap.status] = parseInvoiceStatusVal_(inv.status);
      if (invMap.rechgd !== -1 && inv.ofWhichRechgd !== undefined) {
        const rv = parseMoneyOrBlank_(inv.ofWhichRechgd, canEnterFormulas);
        rowArray[invMap.rechgd] = rv === 0 ? "" : rv;
      }
      if (invMap.costMonth !== -1 && inv.costMonth !== undefined) rowArray[invMap.costMonth] = parseTextVal_(inv.costMonth);
      if (invMap.desc !== -1 && inv.desc !== undefined) rowArray[invMap.desc] = parseTextVal_(inv.desc);
    } else {
      if (invMap.amount !== -1) rowArray[invMap.amount] = "";
      if (invMap.ref !== -1) rowArray[invMap.ref] = "";
      if (invMap.sendDate !== -1) rowArray[invMap.sendDate] = "";
      if (invMap.days !== -1) rowArray[invMap.days] = "";
      if (invMap.status !== -1) rowArray[invMap.status] = "";
      if (invMap.rechgd !== -1) rowArray[invMap.rechgd] = "";
      if (invMap.costMonth !== -1) rowArray[invMap.costMonth] = "";
      if (invMap.desc !== -1) rowArray[invMap.desc] = "";
    }
  }

  for (let s = 1; s <= 3; s++) {
    const dirMap = cols.dir[s - 1];
    const exp = expenseSlots?.[s];
    if (exp) {
      if (dirMap.desc !== -1) rowArray[dirMap.desc] = parseTextVal_(exp.desc);
      if (dirMap.amount !== -1) rowArray[dirMap.amount] = parseMoneyOrBlank_(exp.amount, canEnterFormulas);
      if (dirMap.vat !== -1) rowArray[dirMap.vat] = parseTextVal_(exp.vat || "Yes");
      if (dirMap.recDate !== -1) rowArray[dirMap.recDate] = toSheetDateFormat(exp.recDate);
      if (dirMap.days !== -1) rowArray[dirMap.days] = parseNumberOrFallback_(exp.days, 30);
      if (dirMap.status !== -1) rowArray[dirMap.status] = parseExpenseStatusVal_(exp.status);
      if (dirMap.appId !== -1 && exp.appId !== undefined) rowArray[dirMap.appId] = parseTextVal_(exp.appId);
    } else {
      if (dirMap.desc !== -1) rowArray[dirMap.desc] = "";
      if (dirMap.amount !== -1) rowArray[dirMap.amount] = "";
      if (dirMap.vat !== -1) rowArray[dirMap.vat] = "";
      if (dirMap.recDate !== -1) rowArray[dirMap.recDate] = "";
      if (dirMap.days !== -1) rowArray[dirMap.days] = "";
      if (dirMap.status !== -1) rowArray[dirMap.status] = "";
      if (dirMap.appId !== -1) rowArray[dirMap.appId] = "";
    }
  }
}

function applyChildRowValuesDirect_(rowArray, job, cols, invoiceSlots, expenseSlots, options = {}) {
  const { isJobCosting = false, sheetName = "Confirmed", rowNum = 3, canEnterFormulas = false, commissionsEnabled = false } = options;

  if (cols.client !== -1 && job.client !== undefined) rowArray[cols.client] = parseTextVal_(job.client);
  if (cols.jobName !== -1 && job.jobName !== undefined) rowArray[cols.jobName] = parseTextVal_(job.jobName);
  if (cols.vat !== -1 && job.vat !== undefined) rowArray[cols.vat] = parseTextVal_(job.vat);

  if (cols.dateConfirmed !== -1) rowArray[cols.dateConfirmed] = "";
  if (cols.projectCode !== -1) rowArray[cols.projectCode] = "";
  if (cols.productLine !== -1) rowArray[cols.productLine] = "";
  if (cols.leadSource !== -1) rowArray[cols.leadSource] = "";
  if (cols.splitStr !== -1) rowArray[cols.splitStr] = "";
  if (cols.likelihood !== -1) rowArray[cols.likelihood] = "";
  if (cols.rechargedExpenses !== -1) rowArray[cols.rechargedExpenses] = "";

  if (isJobCosting) {
    for (const c of [5, 6, 7, 8, 9, 11, 15, 16, 17, 18, 19, 20, 21, 22, 23, 24, 25, 26, 27, 28, 29, 31, 32, 37, 38]) {
      rowArray[c] = "";
    }
    const fMap = getJobCostingRowFormulasMap(sheetName, rowNum, { commissionsEnabled });
    for (const [colStr, formula] of Object.entries(fMap)) {
      rowArray[Number(colStr)] = formula;
    }
  } else {
    if (cols.revenue !== -1) rowArray[cols.revenue] = "";
    if (cols.directCosts !== -1) rowArray[cols.directCosts] = "";
    if (cols.startDate !== -1) rowArray[cols.startDate] = "";
    if (cols.endDate !== -1) rowArray[cols.endDate] = "";
  }

  for (let s = 1; s <= 3; s++) {
    const invMap = cols.inv[s - 1];
    const inv = invoiceSlots?.[s];
    if (inv) {
      if (invMap.amount !== -1) rowArray[invMap.amount] = parseMoneyOrBlank_(inv.amount, canEnterFormulas);
      if (invMap.ref !== -1) rowArray[invMap.ref] = stripSheetTextEscape(inv.ref);
      if (invMap.sendDate !== -1) rowArray[invMap.sendDate] = toSheetDateFormat(inv.sendDate);
      if (invMap.days !== -1) rowArray[invMap.days] = parseNumberOrFallback_(inv.days, 30);
      if (invMap.status !== -1) rowArray[invMap.status] = parseInvoiceStatusVal_(inv.status);
      if (invMap.rechgd !== -1 && inv.ofWhichRechgd !== undefined) {
        const rv = parseMoneyOrBlank_(inv.ofWhichRechgd, canEnterFormulas);
        rowArray[invMap.rechgd] = rv === 0 ? "" : rv;
      }
      if (invMap.costMonth !== -1 && inv.costMonth !== undefined) rowArray[invMap.costMonth] = parseTextVal_(inv.costMonth);
      if (invMap.desc !== -1 && inv.desc !== undefined) rowArray[invMap.desc] = parseTextVal_(inv.desc);
    } else {
      if (invMap.amount !== -1) rowArray[invMap.amount] = "";
      if (invMap.ref !== -1) rowArray[invMap.ref] = "";
      if (invMap.sendDate !== -1) rowArray[invMap.sendDate] = "";
      if (invMap.days !== -1) rowArray[invMap.days] = "";
      if (invMap.status !== -1) rowArray[invMap.status] = "";
      if (invMap.rechgd !== -1) rowArray[invMap.rechgd] = "";
      if (invMap.costMonth !== -1) rowArray[invMap.costMonth] = "";
      if (invMap.desc !== -1) rowArray[invMap.desc] = "";
    }
  }

  for (let s = 1; s <= 3; s++) {
    const dirMap = cols.dir[s - 1];
    const exp = expenseSlots?.[s];
    if (exp) {
      if (dirMap.desc !== -1) rowArray[dirMap.desc] = parseTextVal_(exp.desc);
      if (dirMap.amount !== -1) rowArray[dirMap.amount] = parseMoneyOrBlank_(exp.amount, canEnterFormulas);
      if (dirMap.vat !== -1) rowArray[dirMap.vat] = parseTextVal_(exp.vat || "Yes");
      if (dirMap.recDate !== -1) rowArray[dirMap.recDate] = toSheetDateFormat(exp.recDate);
      if (dirMap.days !== -1) rowArray[dirMap.days] = parseNumberOrFallback_(exp.days, 30);
      if (dirMap.status !== -1) rowArray[dirMap.status] = parseExpenseStatusVal_(exp.status);
      if (dirMap.appId !== -1 && exp.appId !== undefined) rowArray[dirMap.appId] = parseTextVal_(exp.appId);
    } else {
      if (dirMap.desc !== -1) rowArray[dirMap.desc] = "";
      if (dirMap.amount !== -1) rowArray[dirMap.amount] = "";
      if (dirMap.vat !== -1) rowArray[dirMap.vat] = "";
      if (dirMap.recDate !== -1) rowArray[dirMap.recDate] = "";
      if (dirMap.days !== -1) rowArray[dirMap.days] = "";
      if (dirMap.status !== -1) rowArray[dirMap.status] = "";
      if (dirMap.appId !== -1) rowArray[dirMap.appId] = "";
    }
  }
}

/**
 * Splits a combined value/formula slice (`rowVals`) into separate `(values, formulas)` arrays.
 */
function splitMixedRowToValuesAndFormulas_(mixedRow) {
  const len = mixedRow.length;
  const values = new Array(len).fill("");
  const formulas = new Array(len).fill("");
  for (let c = 0; c < len; c++) {
    const v = mixedRow[c];
    if (typeof v === "string" && v.trim().startsWith("=")) {
      const trimmedF = v.trim();
      if (isDangerousFormulaStr_(trimmedF)) {
        values[c] = trimmedF;
        formulas[c] = `'${trimmedF}`;
      } else {
        formulas[c] = trimmedF;
        values[c] = "";
      }
    } else if (typeof v === "string" && /^'[=+\-@]/.test(v)) {
      const lit = v.slice(1);
      values[c] = lit;
      formulas[c] = lit.startsWith("=") ? v : lit;
    } else {
      const normalized = v === undefined || v === null ? "" : v;
      values[c] = normalized;
      formulas[c] = normalized;
    }
  }
  return { values, formulas };
}

/**
 * Reconciles new slot payloads against existing SQL slot rows in-place so existing
 * UUIDs (`pulse_discrepancies` FKs / bridge pins) are preserved across edits.
 */
function reconcileSlotPayloadsWithExistingUuids_(payloads, existingRows, { keyField, tabName }) {
  const usedIds = new Set();
  const upserts = [];
  const inserts = [];
  const normKey = (v) => String(v || "").trim().toLowerCase();

  for (const rec of payloads) {
    const recKey = normKey(rec[keyField]);
    const recPh = Boolean(rec.is_placeholder);

    let match = existingRows.find(
      (ex) =>
        !usedIds.has(ex.id) &&
        Number(ex.row_offset) === Number(rec.row_offset) &&
        Number(ex.slot_index) === Number(rec.slot_index) &&
        normKey(ex[keyField]) === recKey &&
        Boolean(ex.is_placeholder) === recPh
    );
    if (!match && recKey && !recPh) {
      match = existingRows.find((ex) => !usedIds.has(ex.id) && !ex.is_placeholder && normKey(ex[keyField]) === recKey);
    }
    if (!match) {
      match = existingRows.find(
        (ex) =>
          !usedIds.has(ex.id) &&
          Number(ex.row_offset) === Number(rec.row_offset) &&
          Number(ex.slot_index) === Number(rec.slot_index)
      );
    }

    if (match?.id) {
      usedIds.add(match.id);
      upserts.push({ id: match.id, ...rec });
    } else {
      inserts.push(rec);
    }
  }

  const idsToDelete = existingRows.filter((ex) => ex?.id && !usedIds.has(ex.id)).map((ex) => ex.id);
  return { upserts, inserts, idsToDelete, tabName };
}

/**
 * Persists a single job parsed from an isolated virtual `[headerRow, ...rows]` grid into Supabase.
 */
async function persistSingleIsolatedJobGridDirect_({
  supabase,
  sbCtx,
  tabName,
  realParentRowNum,
  existingJob = null,
  headerRow,
  mixedRows, // array starting at offset 0 = parentRow, offset 1.. = childRows
  retainerSeriesId = null,
  preservedNotesGrid = {},
  preservedExtraFields = null,
  addedMetaOverride = null,
  carryOverInvs = [],
  tenantKeyInfo = null, v10Schema = null, expenseMetaList = [], jobCostingOptOut = undefined,
}) {
  if (resolveStage2WriteMode_(sbCtx) === "pure_entity") {
    return persistIsolatedJobPureEntityAdapter_({
      supabase, sbCtx, tabName, realParentRowNum, existingJob, headerRow, mixedRows, retainerSeriesId,
      preservedNotesGrid, preservedExtraFields, addedMetaOverride, carryOverInvs,
      tenantKeyInfo, v10Schema, expenseMetaList, jobCostingOptOut,
    });
  }

  const vGrid = [headerRow];
  const fGrid = [headerRow];
  for (let idx = 0; idx < mixedRows.length; idx++) {
    const { values, formulas } = splitMixedRowToValuesAndFormulas_(mixedRows[idx] || []);
    vGrid.push(values);
    fGrid.push(formulas);
  }

  const parsed = parseTabGridToRelationalModel({
    clientId: sbCtx.clientId,
    clientName: sbCtx.clientName,
    tabName,
    valuesGrid: vGrid,
    formulasGrid: fGrid,
    notesGrid: preservedNotesGrid || {},
  });
  const pj = parsed?.jobs?.[0];
  if (!pj) throw new Error(`Failed parsing ${tabName} job at row ${realParentRowNum}`);

  const [{ invFkByRef, expFkByExtId }, existingSlotMeta, lineAllocStatus] = await Promise.all([
    resolveSlotFkMapsDirect_(supabase, sbCtx.clientId, {
      invoiceRefs: (pj.invoices || []).filter((i) => !i.is_placeholder && i.invoice_ref).map((i) => i.invoice_ref),
      expenseIds: (pj.expenses || []).filter((e) => !e.is_placeholder && e.external_app_id).map((e) => e.external_app_id),
    }),
    existingJob?.id
      ? Promise.all([
        supabase.from("pulse_job_invoices").select("id, row_offset, slot_index, invoice_ref, is_placeholder, accounting_invoice_id, accounting_line_ids, field_notes").eq("client_id", sbCtx.clientId).eq("job_id", existingJob.id),
        supabase.from("pulse_job_expenses").select(v10Schema?.jobExpensesReady ? "id, row_offset, slot_index, external_app_id, is_placeholder, cost_category, field_notes" : "id, row_offset, slot_index, external_app_id, is_placeholder, field_notes").eq("client_id", sbCtx.clientId).eq("job_id", existingJob.id),
        supabase.from("pulse_retainer_periods").select("id, period_index").eq("client_id", sbCtx.clientId).eq("job_id", existingJob.id),
      ]).then(([ir, er, pr]) => ({
        existingInvs: ir.data || [],
        existingExps: er.data || [],
        existingPeriods: pr.data || [],
      }))
      : Promise.resolve({ existingInvs: [], existingExps: [], existingPeriods: [] }),
    checkInvoiceLineAllocationsSchemaStatus({ supabase }).catch(() => ({ lineAllocationsReady: false })),
  ]);
  const lineAllocReady = Boolean(lineAllocStatus?.lineAllocationsReady);
  const carryByRef = new Map();
  for (const prev of [...(existingSlotMeta.existingInvs || []), ...(Array.isArray(carryOverInvs) ? carryOverInvs : [])]) {
    const rk = String(prev?.invoice_ref || "").trim().toLowerCase();
    if (!rk || prev?.is_placeholder) continue;
    if (!carryByRef.has(rk)) carryByRef.set(rk, []);
    carryByRef.get(rk).push(prev);
  }
  const usedCarryIds = new Set();

  const mergedExtra = mergePreservedJobExtraFields_(preservedExtraFields ?? existingJob?.extra_fields, pj.extra_fields || {});
  if (addedMetaOverride) {
    mergedExtra._addedMeta = addedMetaOverride;
  }

  const jobSplit = splitEntityFormulasAndNotes({ entityType: "job", record: pj, tabName });
  const tabType = tabName === "Pipeline" ? "pipeline" : "confirmed";
  const bridgeOff = isClientSheetBridgeOff(sbCtx);
  const storedSheetRowNum = bridgeOff ? null : realParentRowNum;
  let resolvedSortOrder = existingJob?.sort_order ?? null;
  if (resolvedSortOrder === null || resolvedSortOrder === undefined) {
    if (bridgeOff) {
      const { data: maxSortRec } = await supabase
        .from("pulse_jobs")
        .select("sort_order")
        .eq("client_id", sbCtx.clientId)
        .eq("tab_type", tabType)
        .order("sort_order", { ascending: false })
        .limit(1)
        .maybeSingle();
      resolvedSortOrder = (Number(maxSortRec?.sort_order) || 0) + 1;
    } else {
      resolvedSortOrder = realParentRowNum * 100;
    }
  }
  const jobPayload = attachJobCostingOptOutPayload({
    client_id: sbCtx.clientId,
    client_name: sbCtx.clientName,
    tab_type: tabType,
    retainer_series_id: retainerSeriesId ?? existingJob?.retainer_series_id ?? pj.retainer_series_id ?? null,
    retainer_period_ym: pj.retainer_period_ym || existingJob?.retainer_period_ym || "",
    sort_order: resolvedSortOrder,
    sheet_row_num: storedSheetRowNum,
    sheet_child_row_count: Math.max(0, mixedRows.length - 1),
    customer_name: pj.customer_name || "",
    job_name: pj.job_name || "",
    project_code: pj.project_code || "",
    lead_owner: pj.lead_owner || "",
    date_confirmed: pj.date_confirmed || "",
    lead_source: pj.lead_source || "",
    uneven_split: pj.uneven_split || "",
    revenue: pj.revenue ?? 0,
    direct_costs: pj.direct_costs ?? 0,
    recharged_expenses: pj.recharged_expenses ?? 0,
    vat_applicable: pj.vat_applicable || "",
    job_type: pj.job_type || "",
    product_line: pj.product_line || "",
    start_date: pj.start_date || "",
    end_date: pj.end_date || "",
    no_end_date: Boolean(pj.no_end_date),
    likelihood_pct: pj.likelihood_pct ?? null,
    copied_to_confirmed: pj.copied_to_confirmed || "",
    is_job_costing: Boolean(pj.is_job_costing),
    jc_start_date: pj.jc_start_date ?? existingJob?.jc_start_date ?? "",
    jc_end_date: pj.jc_end_date ?? existingJob?.jc_end_date ?? "",
    jc_fixed_variable: pj.jc_fixed_variable ?? existingJob?.jc_fixed_variable ?? "",
    jc_job_revenue: pj.jc_job_revenue ?? existingJob?.jc_job_revenue ?? null,
    jc_likelihood_input: pj.jc_likelihood_input ?? existingJob?.jc_likelihood_input ?? null,
    jc_contractor_costs: pj.jc_contractor_costs ?? existingJob?.jc_contractor_costs ?? null,
    jc_external_costs: pj.jc_external_costs ?? existingJob?.jc_external_costs ?? null,
    jc_prop_succ_fee_pct: pj.jc_prop_succ_fee_pct ?? existingJob?.jc_prop_succ_fee_pct ?? null,
    jc_prop_succ_fee_rec: pj.jc_prop_succ_fee_rec ?? existingJob?.jc_prop_succ_fee_rec ?? "",
    jc_inv_no: pj.jc_inv_no ?? existingJob?.jc_inv_no ?? "",
    raw_scalars: pj.raw_scalars || {},
    custom_formulas: pj.custom_formulas || {},
    field_formulas: jobSplit.fieldFormulas,
    extra_fields: mergedExtra,
    cell_notes: pj.cell_notes || {},
    field_notes: jobSplit.fieldNotes,
  }, jobCostingOptOut !== undefined ? jobCostingOptOut : readJobCostingOptOut(existingJob), { jobsReady: Boolean(v10Schema?.jobsReady) });

  let savedJob = null;
  if (existingJob?.id) {
    const { data, error } = await supabase
      .from("pulse_jobs")
      .update(jobPayload)
      .eq("id", existingJob.id)
      .eq("client_id", sbCtx.clientId)
      .select("*")
      .single();
    if (error) throw new Error(`Failed updating ${tabName} job: ${error.message}`);
    savedJob = data;
  } else {
    const { data, error } = await supabase.from("pulse_jobs").insert(jobPayload).select("*").single();
    if (error) throw new Error(`Failed inserting ${tabName} job: ${error.message}`);
    savedJob = data;
  }

  const periodIdByIdx = new Map((existingSlotMeta.existingPeriods || []).map((p) => [Number(p.period_index), p.id]));
  const invPayloads = (pj.invoices || []).map((inv, idx) => {
    const sp = splitEntityFormulasAndNotes({ entityType: "job_invoice", record: inv, tabName });
    const rl = String(inv.invoice_ref || "").trim().toLowerCase();
    let matchedCarry = null;
    if (!inv.is_placeholder && rl) {
      const cands = carryByRef.get(rl) || [];
      matchedCarry =
        cands.find(
          (c) =>
            !usedCarryIds.has(c.id || c) &&
            Number(c.row_offset) === Number(inv.row_offset) &&
            Number(c.slot_index) === Number(inv.slot_index)
        ) ||
        cands.find((c) => !usedCarryIds.has(c.id || c)) ||
        null;
      if (matchedCarry) usedCarryIds.add(matchedCarry.id || matchedCarry);
    }
    const prevLineIds = matchedCarry ? extractJobInvoiceLineIds(matchedCarry) : [];
    const nextFieldNotes =
      matchedCarry?.field_notes && typeof matchedCarry.field_notes === "object"
        ? {
            ...(sp.fieldNotes || {}),
            ...(matchedCarry.field_notes._paymentTiming !== undefined && sp.fieldNotes?._paymentTiming === undefined
              ? { _paymentTiming: matchedCarry.field_notes._paymentTiming }
              : {}),
            ...(inv.is_placeholder && matchedCarry.field_notes._sendTiming !== undefined && sp.fieldNotes?._sendTiming === undefined
              ? { _sendTiming: matchedCarry.field_notes._sendTiming }
              : {}),
          }
        : sp.fieldNotes;
    const lineIdPatch = buildJobInvoiceLineIdsDbPatch(
      { accounting_line_ids: prevLineIds, field_notes: nextFieldNotes },
      { typedReady: lineAllocReady, existingFieldNotes: nextFieldNotes }
    );
    return {
      job_id: savedJob.id,
      client_id: sbCtx.clientId,
      client_name: sbCtx.clientName,
      retainer_period_id: Number(inv.row_offset) >= 1 ? (periodIdByIdx.get(Number(inv.row_offset) - 1) || null) : null,
      accounting_invoice_id: !inv.is_placeholder && rl ? (invFkByRef.get(rl) ?? matchedCarry?.accounting_invoice_id ?? null) : null,
      row_offset: inv.row_offset,
      slot_index: inv.slot_index,
      slot_order: inv.slot_order ?? idx,
      amount: inv.amount ?? 0,
      of_which_recharged: inv.of_which_recharged ?? 0,
      invoice_ref: inv.invoice_ref || "",
      send_date: inv.send_date || "",
      days_to_pay: inv.days_to_pay ?? 30,
      status: inv.status || "",
      cost_month: inv.cost_month || "",
      description: inv.description || "",
      is_placeholder: Boolean(inv.is_placeholder),
      raw_cells: inv.raw_cells || [],
      custom_formulas: inv.custom_formulas || {},
      field_formulas: sp.fieldFormulas,
      cell_notes: inv.cell_notes || {},
      field_notes: nextFieldNotes,
      ...lineIdPatch,
    };
  });

  const expPayloads = (pj.expenses || []).map((exp, idx) => {
    const sp = splitEntityFormulasAndNotes({ entityType: "job_expense", record: exp, tabName });
    const el = String(exp.external_app_id || "").trim().toLowerCase();
    return mergePreservedExpenseCategoryMeta_({
      job_id: savedJob.id,
      client_id: sbCtx.clientId,
      client_name: sbCtx.clientName,
      retainer_period_id: Number(exp.row_offset) >= 1 ? (periodIdByIdx.get(Number(exp.row_offset) - 1) || null) : null,
      accounting_direct_cost_id: !exp.is_placeholder && el ? (expFkByExtId.get(el) || null) : null,
      row_offset: exp.row_offset,
      slot_index: exp.slot_index,
      slot_order: exp.slot_order ?? idx,
      description: exp.description || "",
      amount: exp.amount ?? 0,
      vat_applicable: exp.vat_applicable || "",
      received_date: exp.received_date || "",
      days_to_pay: exp.days_to_pay ?? 30,
      status: exp.status || "",
      external_app_id: exp.external_app_id || "",
      is_placeholder: Boolean(exp.is_placeholder),
      raw_cells: exp.raw_cells || [],
      custom_formulas: exp.custom_formulas || {},
      field_formulas: sp.fieldFormulas,
      cell_notes: exp.cell_notes || {},
      field_notes: sp.fieldNotes,
    }, exp, expenseMetaList, existingSlotMeta.existingExps, tenantKeyInfo, { jobExpensesReady: Boolean(v10Schema?.jobExpensesReady) });
  });

  const invRec = reconcileSlotPayloadsWithExistingUuids_(invPayloads, existingSlotMeta.existingInvs, {
    keyField: "invoice_ref",
    tabName,
  });
  const expRec = reconcileSlotPayloadsWithExistingUuids_(expPayloads, existingSlotMeta.existingExps, {
    keyField: "external_app_id",
    tabName,
  });

  const [invUpsRes, invInsRes, expUpsRes, expInsRes] = await Promise.all([
    invRec.upserts.length > 0 ? supabase.from("pulse_job_invoices").upsert(invRec.upserts, { onConflict: "id" }).select("*") : Promise.resolve({ data: [], error: null }),
    invRec.inserts.length > 0 ? supabase.from("pulse_job_invoices").insert(invRec.inserts).select("*") : Promise.resolve({ data: [], error: null }),
    expRec.upserts.length > 0 ? supabase.from("pulse_job_expenses").upsert(expRec.upserts, { onConflict: "id" }).select("*") : Promise.resolve({ data: [], error: null }),
    expRec.inserts.length > 0 ? supabase.from("pulse_job_expenses").insert(expRec.inserts).select("*") : Promise.resolve({ data: [], error: null }),
  ]);
  if (invUpsRes.error) throw new Error(`Failed updating ${tabName} invoices: ${invUpsRes.error.message}`);
  if (invInsRes.error) throw new Error(`Failed inserting ${tabName} invoices: ${invInsRes.error.message}`);
  if (expUpsRes.error) throw new Error(`Failed updating ${tabName} expenses: ${expUpsRes.error.message}`);
  if (expInsRes.error) throw new Error(`Failed inserting ${tabName} expenses: ${expInsRes.error.message}`);

  if (invRec.idsToDelete.length > 0) {
    const { error } = await supabase.from("pulse_job_invoices").delete().eq("client_id", sbCtx.clientId).in("id", invRec.idsToDelete);
    if (error) throw new Error(`Failed deleting stale ${tabName} invoices: ${error.message}`);
  }
  if (expRec.idsToDelete.length > 0) {
    const { error } = await supabase.from("pulse_job_expenses").delete().eq("client_id", sbCtx.clientId).in("id", expRec.idsToDelete);
    if (error) throw new Error(`Failed deleting stale ${tabName} expenses: ${error.message}`);
  }

  return {
    savedJob,
    persistedInvs: [...(invUpsRes.data || []), ...(invInsRes.data || [])],
    persistedExps: [...(expUpsRes.data || []), ...(expInsRes.data || [])],
  };
}

async function cleanupOrphanFixedSeriesIfUnusedDirect_(supabase, sbCtx, seriesId) {
  if (!seriesId) return;
  const { data: ser } = await supabase
    .from("pulse_retainer_series")
    .select("id, series_type")
    .eq("id", seriesId)
    .eq("client_id", sbCtx.clientId)
    .maybeSingle();
  if (!ser || ser.series_type !== "fixed") return;
  const { count } = await supabase
    .from("pulse_jobs")
    .select("id", { count: "exact", head: true })
    .eq("client_id", sbCtx.clientId)
    .eq("retainer_series_id", seriesId);
  if ((count || 0) === 0) {
    const { error: delSerErr } = await supabase
      .from("pulse_retainer_series")
      .delete()
      .eq("id", seriesId)
      .eq("client_id", sbCtx.clientId);
    if (delSerErr) {
      throw new Error(`Failed deleting orphan fixed retainer series (${seriesId}): ${delSerErr.message}`);
    }
  }
}

export async function relinkPulseNotesJobIdDirect_(supabase, sbCtx, oldJobId, newJobId) {
  if (!oldJobId || !newJobId || oldJobId === newJobId) return;
  const { error } = await supabase
    .from("pulse_notes")
    .update({ job_id: newJobId })
    .eq("client_id", sbCtx.clientId)
    .eq("job_id", oldJobId);
  if (error) {
    console.warn("[relationalPortalJobsService] pulse_notes.job_id relink warning:", error.message);
  }
}

// ============================================================================
// 1. PORTAL SAVE JOB DIRECT
// ============================================================================

export async function savePortalJobDirect({
  clientSheetId,
  masterSheetId = "",
  clientName = "",
  job,
  canEnterFormulas = false,
  isAdmin = false,
  canOverrideCrm = false,
  crmOverride = false,
  crmOverrideNote = "",
  confirmFormulaOverride = false,
  closedMonthSpreadMode = "",
  userEmail = "",
  userRole = "",
  sessionUser = null,
  bookingOptions = null,
  skipRecordStageOverride = false,
  skipRecordFieldOverride = false,
  deferComparisonRecompute = true,
}) {
  if (!clientSheetId || !job) return { handled: false };
  const sbCtx = await resolveDirectWriteContext_({ spreadsheetId: clientSheetId, clientName });
  if (!isDirectRelationalWriteEnabled(sbCtx, "jobs")) return { handled: false };
  return await withDeferredClientCommit(sbCtx, async () => {
  const supabase = getSupabaseAdmin();
  const isStage2Pure = resolveStage2WriteMode_(sbCtx) === "pure_entity";
  const [keyInfoRes, confGridRes, pipeGridRes, tkiDirect, v10Schema] = await Promise.all([
    isStage2Pure ? Promise.resolve({ data: null }) : getLiveClientTabGrid_(sbCtx, "KeyInfo"),
    isStage2Pure ? Promise.resolve({ data: null }) : getLiveClientTabGrid_(sbCtx, "Confirmed"),
    isStage2Pure ? Promise.resolve({ data: null }) : getLiveClientTabGrid_(sbCtx, "Pipeline"),
    sbCtx?.clientId ? loadTenantKeyInfo(sbCtx.clientId, { supabase }).catch(() => null) : Promise.resolve(null),
    checkDirectCostsV2SchemaStatus({ supabase }).catch(() => ({ jobsReady: false, jobExpensesReady: false })),
  ]);
  const isWave10V2 = isWave10DirectCostsV2Active(tkiDirect);
  const dcCfg = resolveDirectCostsSettings(tkiDirect);
  const effThousandsSep = tkiDirect?.thousands_separator || (String(tkiDirect?.currency_symbol || "").trim() === "€" ? "." : ",");
  job = normalizeJobClientFieldsForSave(normalizeJobMoneyFieldsForSave(job, effThousandsSep));
  const keyInfoGrid = keyInfoRes?.data?.values_grid || [];

  // Validate [SPLIT] against KeyInfo!D16 (via tenant_key_info when pure_entity),
  // permitting closed-month protection auto-splits even when D16 is "No".
  const incomingSplitStr = String(job.splitStr ?? job.unevenSplit ?? "").trim();
  const isClosedPinAllowed = Boolean(job?.isClosedPinAutoSplit);
  if (incomingSplitStr.toLowerCase().startsWith("[split]") && !isClosedPinAllowed) {
    const splitRaw = isStage2Pure ? tkiDirect?.uneven_split : keyInfoGrid?.[15]?.[3];
    const splitAllowed = String(splitRaw ?? "").trim().toLowerCase() === "yes";
    if (!splitAllowed) {
      return {
        handled: true,
        statusCode: 400,
        success: false,
        error: "Uneven revenue splits are not enabled for this client.",
      };
    }
  }

  const rawLikelihoodStr = String(job.likelihood || "").trim();
  const parsedLikelihoodNum = parseFloat(rawLikelihoodStr.replace(/[%,\s]/g, ""));
  const isLikelihood100 =
    !isNaN(parsedLikelihoodNum) && (parsedLikelihoodNum >= 100 || (!rawLikelihoodStr.includes("%") && rawLikelihoodStr === "1"));
  const isTargetConfirmed = String(job.type || "").toLowerCase() === "confirmed" || isLikelihood100;

  const origId = String(job.id || "");
  const wasPipeline = origId.startsWith("pipeline");
  const wasConfirmed = origId.startsWith("confirmed");
  const isSheetChange = (wasPipeline && isTargetConfirmed) || (wasConfirmed && !isTargetConfirmed);
  const sheetName = isTargetConfirmed ? "Confirmed" : "Pipeline";
  const targetTabType = isTargetConfirmed ? "confirmed" : "pipeline";
  const expectedSourceTab = isSheetChange ? (wasPipeline ? "Pipeline" : "Confirmed") : sheetName;
  const sourceTabType = expectedSourceTab === "Pipeline" ? "pipeline" : "confirmed";

  let targetHeaderRow =
    isTargetConfirmed
      ? confGridRes?.data?.values_grid?.[0] || []
      : pipeGridRes?.data?.values_grid?.[0] || [];
  if (
    targetHeaderRow.length === 0 &&
    (isStage2Pure || sbCtx.storageMode === "pure_relational" || sbCtx.phase9CalcMode === "pure_relational" || sbCtx.jobsMode === "relational")
  ) {
    const tki = tkiDirect || (await loadTenantKeyInfo(sbCtx.clientId, { supabase }).catch(() => null));
    const jcFlag =
      String(tki?.job_costing_style || "").trim().toLowerCase() === "jobcosting" ||
      Boolean(sbCtx?.metadata?.jobCosting);
    targetHeaderRow = buildCanonicalJobTabHeaderRow(sheetName, { isJobCosting: jcFlag || isWave10V2, isWave10V2 });
  }
  if (targetHeaderRow.length === 0) return { handled: false };

  const isJobCosting = isJobCostingStyle({ headers: targetHeaderRow });
  const cols = buildHeaderColDict_(targetHeaderRow, isTargetConfirmed);

  // Locate existing source job (by jobUuid or sourceTab+rowNumber)
  let sourceJob = null;
  let sourceInvs = [];
  let sourceExps = [];
  let sourcePeriods = [];
  const isNewJobFlag = origId === "new" || (!job.rowNumber && !job.jobUuid) || (isNaN(parseInt(job.rowNumber, 10)) && !job.jobUuid);

  if (!isNewJobFlag) {
    if (job.jobUuid) {
      const anchor = await resolveAuthoritativeJobAnchor({
        spreadsheetId: sbCtx.clientSheetId || clientSheetId,
        clientName: sbCtx.clientName,
        jobUuid: job.jobUuid,
        expectedTabName: expectedSourceTab,
        fallbackRowNum: job.rowNumber,
      });
      if (anchor?.resolved && anchor.jobUuid) {
        const { data } = await supabase
          .from("pulse_jobs")
          .select("*")
          .eq("id", anchor.jobUuid)
          .eq("client_id", sbCtx.clientId)
          .maybeSingle();
        sourceJob = data;
      }
    }
    if (!sourceJob && job.rowNumber) {
      const rNumParsed = parseInt(job.rowNumber, 10);
      if (Number.isInteger(rNumParsed) && rNumParsed >= 2) {
        const { data } = await supabase
          .from("pulse_jobs")
          .select("*")
          .eq("client_id", sbCtx.clientId)
          .eq("tab_type", sourceTabType)
          .eq("sheet_row_num", rNumParsed)
          .maybeSingle();
        sourceJob = data;
      }
    }
    if (!sourceJob) {
      if (job.jobUuid) {
        return {
          handled: true,
          statusCode: 404,
          success: false,
          error: "This job could not be found. Please refresh and try again.",
        };
      }
      return { handled: false };
    }

    const [invRes, expRes, perRes] = await Promise.all([
      supabase.from("pulse_job_invoices").select("*").eq("client_id", sbCtx.clientId).eq("job_id", sourceJob.id).order("slot_order", { ascending: true }),
      supabase.from("pulse_job_expenses").select("*").eq("client_id", sbCtx.clientId).eq("job_id", sourceJob.id).order("slot_order", { ascending: true }),
      supabase.from("pulse_retainer_periods").select("*").eq("client_id", sbCtx.clientId).eq("job_id", sourceJob.id).order("period_index", { ascending: true }),
    ]);
    sourceInvs = invRes.data || [];
    sourceExps = expRes.data || [];
    sourcePeriods = perRes.data || [];
  }

  const isEffectiveNewTarget = isNewJobFlag || isSheetChange;

  const addedMetaOverride =
    isSheetChange && wasPipeline && isTargetConfirmed
      ? buildJobAddedMeta("promoted")
      : isSheetChange && !wasPipeline && !isTargetConfirmed
        ? buildJobAddedMeta("unconfirmed")
        : isNewJobFlag
          ? buildJobAddedMeta(normalizeClientJobCreationOrigin(job.creationOrigin || job._creationOrigin, "manual"))
          : null;

  const defaultDateConfirmedToday =
    (isNewJobFlag || (isSheetChange && wasPipeline && isTargetConfirmed)) &&
    !String(job.dateConfirmed || "").trim()
      ? toSheetDateFormat(new Date())
      : null;

  // CRM & actual-items guard on Confirmed <-> Pipeline transitions and field-level CRM locks
  const allowSaveCrmOverride = Boolean(canOverrideCrm || isAdmin);
  let saveStageOverrideTarget = null;
  let saveCrmTool = "None";
  let saveFieldOverrideValues = null;
  const resolvePortalSaveCrmMeta_ = async () => {
    const tkiForCrm = tkiDirect || (sbCtx?.clientId ? await loadTenantKeyInfo(sbCtx.clientId, { supabase }).catch(() => null) : null);
    if (tkiForCrm) {
      return {
        crmTool: String(tkiForCrm.crm_tool || "None").trim() || "None",
        crmDrives: String(tkiForCrm.crm_drives || "NA").trim() || "NA",
        tkiForCrm,
      };
    }
    const cfg = readCrmConfigFromKeyInfoGrid_(keyInfoGrid);
    return { crmTool: cfg.crmTool, crmDrives: cfg.crmDrives, tkiForCrm: null };
  };

  if (wasPipeline && isTargetConfirmed) {
    let code = String(job.projectCode || "").trim();
    if (!code && sourceJob?.project_code) code = String(sourceJob.project_code).trim();
    if (code) {
      const { crmTool, crmDrives } = await resolvePortalSaveCrmMeta_();
      saveCrmTool = crmTool;
      if (hasActiveCrmIntegration(crmTool) && isCrmDrivenTab("pipeline", crmDrives)) {
        if (allowSaveCrmOverride && crmOverride) {
          saveStageOverrideTarget = "confirmed";
        } else {
          return {
            handled: true,
            statusCode: 400,
            success: false,
            error: `Cannot manually promote a CRM pipeline deal. Please update the deal status directly in ${getCrmDisplayName(crmTool)}.`,
          };
        }
      }
    }
  } else if (wasConfirmed && !isTargetConfirmed && sourceJob?.id) {
    for (const inv of sourceInvs) {
      const ref = String(inv.invoice_ref || "").trim();
      const st = String(inv.status || "").trim();
      if (!inv.is_placeholder && ref && !isPlaceholderInvoice(ref, st)) {
        return {
          handled: true,
          statusCode: 400,
          success: false,
          error: "Cannot move this job back to the pipeline because it has actual invoices or expenses assigned to it. Please reassign or remove them first.",
        };
      }
    }
    for (const exp of sourceExps) {
      const desc = String(exp.description || "").trim();
      const amt = Number(exp.amount || 0);
      const st = String(exp.status || "").trim();
      const appId = String(exp.external_app_id || "").trim();
      if (!exp.is_placeholder && (Math.abs(amt) > 0 || desc || appId) && !isPlaceholderExpense(appId, desc, st)) {
        return {
          handled: true,
          statusCode: 400,
          success: false,
          error: "Cannot move this job back to the pipeline because it has actual invoices or expenses assigned to it. Please reassign or remove them first.",
        };
      }
    }
    const code = String(sourceJob.project_code || job.projectCode || "").trim();
    if (code) {
      const { crmTool, crmDrives } = await resolvePortalSaveCrmMeta_();
      saveCrmTool = crmTool;
      if (hasActiveCrmIntegration(crmTool) && isCrmDrivenTab("confirmed", crmDrives)) {
        if (allowSaveCrmOverride && crmOverride) {
          saveStageOverrideTarget = "pipeline";
        } else {
          return {
            handled: true,
            statusCode: 400,
            success: false,
            error: `Cannot manually move a CRM-synced job back to pipeline. Please update the deal status directly in ${getCrmDisplayName(crmTool)}.`,
          };
        }
      }
    }
  } else if (!isNewJobFlag && sourceJob && !isSheetChange) {
    const code = String(sourceJob.project_code || job.projectCode || "").trim();
    if (code) {
      const { crmTool, crmDrives, tkiForCrm } = await resolvePortalSaveCrmMeta_();
      saveCrmTool = crmTool;
      if (hasActiveCrmIntegration(crmTool) && isCrmDrivenTab(expectedSourceTab, crmDrives)) {
        const { lockedFields } = resolveCrmTabFieldLocks({
          crmTool,
          crmDrives,
          crmFieldMappings: extractCrmFieldMappingsFromTki(tkiForCrm),
          crmRules: tkiForCrm?.automation_config?.crm?.rules || null,
          tabName: expectedSourceTab,
          isJobCosting,
        });
        const existingRev = isJobCosting
          ? (sourceJob.jc_job_revenue ?? sourceJob.revenue ?? "")
          : (sourceJob.revenue ?? "");
        const existingDc = isJobCosting
          ? (sourceJob.jc_direct_costs ?? sourceJob.direct_costs ?? "")
          : (sourceJob.direct_costs ?? "");
        const existingStart = sourceJob.start_date || sourceJob.jc_start_date || "";
        const existingEnd = sourceJob.end_date || sourceJob.jc_end_date || "";
        const candidatePairs = [
          { key: "client", hasInput: job.client !== undefined, nextVal: job.client, prevVal: sourceJob.customer_name ?? "" },
          { key: "jobName", hasInput: job.jobName !== undefined, nextVal: job.jobName, prevVal: sourceJob.job_name ?? "" },
          { key: "projectCode", hasInput: job.projectCode !== undefined, nextVal: job.projectCode, prevVal: sourceJob.project_code ?? "" },
          { key: "revenue", hasInput: job.revenue !== undefined, nextVal: job.revenue, prevVal: existingRev },
          { key: "directCosts", hasInput: job.directCosts !== undefined, nextVal: job.directCosts, prevVal: existingDc },
          { key: "startDate", hasInput: job.startDate !== undefined, nextVal: job.startDate, prevVal: existingStart },
          {
            key: "endDate",
            hasInput: job.endDate !== undefined || job.noEndDate !== undefined,
            nextVal: job.noEndDate ? NO_END_DATE_SHEET_VALUE : job.endDate,
            prevVal: existingEnd,
          },
          { key: "likelihood", hasInput: job.likelihood !== undefined && expectedSourceTab === "Pipeline", nextVal: job.likelihood, prevVal: sourceJob.likelihood_pct ?? "" },
          { key: "dateConf", hasInput: job.dateConfirmed !== undefined, nextVal: job.dateConfirmed, prevVal: sourceJob.date_confirmed ?? "" },
          { key: "leadSrc", hasInput: job.leadSource !== undefined, nextVal: job.leadSource, prevVal: sourceJob.lead_source ?? "" },
          { key: "prodLine", hasInput: job.productLine !== undefined, nextVal: job.productLine, prevVal: sourceJob.product_line ?? "" },
          { key: "projectRetainer", hasInput: job.projectRetainer !== undefined, nextVal: job.projectRetainer, prevVal: sourceJob.job_type ?? "" },
          { key: "contractorCosts", hasInput: (isJobCosting || isWave10V2) && (job.contractorCosts !== undefined || job.directContractorCosts !== undefined), nextVal: job.contractorCosts ?? job.directContractorCosts, prevVal: sourceJob.jc_contractor_costs ?? "" },
          { key: "externalCosts", hasInput: (isJobCosting || isWave10V2) && (job.externalCosts !== undefined || job.directPassthroughCosts !== undefined), nextVal: job.externalCosts ?? job.directPassthroughCosts, prevVal: sourceJob.jc_external_costs ?? "" },
          { key: "vat", hasInput: job.vat !== undefined, nextVal: job.vat, prevVal: sourceJob.vat_applicable ?? "Yes" },
        ];
        const changedLocked = {};
        for (const pair of candidatePairs) {
          if (!pair.hasInput) continue;
          if (lockedFields?.[pair.key] === false) continue;
          if (!overrideValuesEqual_(pair.key, pair.nextVal, pair.prevVal)) {
            changedLocked[pair.key] = pair.nextVal;
          }
        }
        if (Object.keys(changedLocked).length > 0) {
          if (!isAdmin && Object.prototype.hasOwnProperty.call(changedLocked, "projectCode")) {
            return { handled: true, statusCode: 403, success: false, error: "Project code on a CRM-synced job can only be changed by an administrator." };
          }
          if (allowSaveCrmOverride && crmOverride) {
            saveFieldOverrideValues = changedLocked;
          } else {
            return {
              handled: true,
              statusCode: allowSaveCrmOverride ? 400 : 403,
              success: false,
              error: `Some fields on this job are synced with ${getCrmDisplayName(crmTool)} and cannot be edited here.`,
            };
          }
        }
      }
    }
  }

  if (!isNewJobFlag && sourceJob && !isSheetChange && !confirmFormulaOverride) {
    const fRowNum = sourceJob.sheet_row_num || null;
    const fUpdates = [];
    if (job.client !== undefined) fUpdates.push({ colLetters: "A", rowNum: fRowNum, rowOffset: 0, value: job.client });
    if (job.jobName !== undefined) fUpdates.push({ colLetters: "B", rowNum: fRowNum, rowOffset: 0, value: job.jobName });
    if (job.projectCode !== undefined) fUpdates.push({ colLetters: "C", rowNum: fRowNum, rowOffset: 0, value: job.projectCode });
    if (job.dateConfirmed !== undefined) fUpdates.push({ colLetters: "D", rowNum: fRowNum, rowOffset: 0, value: job.dateConfirmed });
    if (job.leadSource !== undefined) fUpdates.push({ colLetters: "E", rowNum: fRowNum, rowOffset: 0, value: job.leadSource });
    if (job.revenue !== undefined || job.jobRevenue !== undefined) {
      fUpdates.push({ colLetters: isJobCosting ? "I" : "AG", rowNum: fRowNum, rowOffset: 0, value: job.revenue ?? job.jobRevenue });
    }
    if (isJobCosting || isWave10V2) {
      if (job.contractorCosts !== undefined) fUpdates.push({ colLetters: "K", rowNum: fRowNum, rowOffset: 0, value: job.contractorCosts });
      if (job.externalCosts !== undefined) fUpdates.push({ colLetters: "Q", rowNum: fRowNum, rowOffset: 0, value: job.externalCosts });
    } else if (job.directCosts !== undefined) {
      fUpdates.push({ colLetters: "AH", rowNum: fRowNum, rowOffset: 0, value: job.directCosts });
    }
    if (expectedSourceTab === "Confirmed" && job.rechargedExpenses !== undefined) {
      fUpdates.push({ colLetters: "R", rowNum: fRowNum, rowOffset: 0, value: job.rechargedExpenses });
    }
    if (job.vat !== undefined) fUpdates.push({ colLetters: "AI", rowNum: fRowNum, rowOffset: 0, value: job.vat });
    if (job.projectRetainer !== undefined) fUpdates.push({ colLetters: "AJ", rowNum: fRowNum, rowOffset: 0, value: job.projectRetainer });
    if (job.productLine !== undefined) fUpdates.push({ colLetters: "AK", rowNum: fRowNum, rowOffset: 0, value: job.productLine });
    if (job.startDate !== undefined) fUpdates.push({ colLetters: isJobCosting ? "F" : "AL", rowNum: fRowNum, rowOffset: 0, value: job.startDate });
    if (job.endDate !== undefined || job.noEndDate !== undefined) {
      fUpdates.push({ colLetters: isJobCosting ? "G" : "AM", rowNum: fRowNum, rowOffset: 0, value: job.noEndDate ? NO_END_DATE_SHEET_VALUE : job.endDate });
    }
    if (expectedSourceTab === "Pipeline" && job.likelihood !== undefined) {
      fUpdates.push({ colLetters: isJobCosting ? "J" : "AN", rowNum: fRowNum, rowOffset: 0, value: job.likelihood });
    }
    const { conflicts } = detectJobFormulaConflicts_({
      job: sourceJob,
      tabName: expectedSourceTab,
      updates: fUpdates,
      isJobCosting,
    });
    if (conflicts.length > 0) {
      const warnResp = buildFormulaOverrideWarningResponse({ conflicts, isSysAdmin: isAdmin });
      return {
        handled: true,
        statusCode: 409,
        success: false,
        requiresFormulaOverride: true,
        formulaConflicts: warnResp.formulaConflicts || [],
        error: warnResp.error,
      };
    }
  }

  // Project existing source rows (in memory) if sourceJob exists
  const sourceHeaderRow =
    sourceTabType === "confirmed"
      ? confGridRes?.data?.values_grid?.[0] || targetHeaderRow
      : pipeGridRes?.data?.values_grid?.[0] || targetHeaderRow;
  let existingParentMixed = [];
  let existingChildMixed = [];
  let existingSourceNotesGrid = {};
  if (sourceJob) {
    const srcProj = projectPhase8ModelToTabGrid({
      tabName: expectedSourceTab,
      jobs: [{ ...sourceJob, sheet_row_num: 2 }],
      invoicesByJobId: new Map([[sourceJob.id, sourceInvs]]),
      expensesByJobId: new Map([[sourceJob.id, sourceExps]]),
      retainerPeriodsByJobId: new Map([[sourceJob.id, sourcePeriods]]),
      bridgeLayoutByEntityKey: new Map(),
      baseValuesGrid: [sourceHeaderRow],
      baseFormulasGrid: [sourceHeaderRow],
      baseNotesGrid: {},
    });
    if (srcProj?.notesGrid && typeof srcProj.notesGrid === "object") {
      existingSourceNotesGrid = { ...srcProj.notesGrid };
    }
    const maxCols = Math.max(108, sourceHeaderRow.length);
    const mergeRow = (r0) => {
      const vR = srcProj.valuesGrid[r0] || [];
      const fR = srcProj.formulasGrid[r0] || [];
      const out = new Array(maxCols).fill("");
      for (let c = 0; c < maxCols; c++) {
        const f = fR[c];
        out[c] = typeof f === "string" && f.startsWith("=") ? f : (vR[c] !== undefined ? vR[c] : "");
      }
      return out;
    };
    existingParentMixed = mergeRow(1);
    const childCnt = Math.max(
      0,
      Number(sourceJob.sheet_child_row_count) || 0,
      Math.max(0, (srcProj.valuesGrid?.length || 2) - 2)
    );
    for (let off = 1; off <= childCnt; off++) {
      existingChildMixed.push(mergeRow(1 + off));
    }
  }

  const useServerRetainerTimeline = Boolean(job.preserveServerRetainerTimeline && sourceJob && !isSheetChange);
  const validInvoices = useServerRetainerTimeline
    ? sourceInvs.map((si) => ({
        amount: String(si.amount ?? ""),
        ref: si.invoice_ref || "",
        sendDate: si.send_date || "",
        days: si.days_to_pay ?? "",
        status: si.status || "",
        ofWhichRechgd: si.of_which_recharged ?? "",
        costMonth: si.cost_month || "",
        rowOffset: Number(si.row_offset) || 0,
        slotIndex: Number(si.slot_index) || 0,
      }))
    : (job.invoices || []).filter(
        (inv) =>
          (inv.amount !== undefined && String(inv.amount).trim() !== "") ||
          (inv.ref !== undefined && String(inv.ref).trim() !== "") ||
          (inv.sendDate !== undefined && String(inv.sendDate).trim() !== "") ||
          (isTargetConfirmed && inv.ofWhichRechgd !== undefined && parseMoneyVal_(inv.ofWhichRechgd) > 0)
      );
  const validExpenses = useServerRetainerTimeline
    ? sourceExps.map((se) => ({
        amount: String(se.amount ?? ""),
        desc: se.description || "",
        vat: se.vat_applicable || "Yes",
        recDate: se.received_date || "",
        days: se.days_to_pay ?? "",
        status: se.status || "",
        appId: se.external_app_id || "",
        rowOffset: Number(se.row_offset) || 0,
        slotIndex: Number(se.slot_index) || 0,
        ...(se.cost_category ? { cost_category: se.cost_category } : {}),
        ...(se.field_notes && typeof se.field_notes === "object" ? { field_notes: se.field_notes } : {}),
      }))
    : (job.directExpenses || []).filter(
        (exp) =>
          (exp.amount !== undefined && String(exp.amount).trim() !== "") ||
          (exp.desc !== undefined && String(exp.desc).trim() !== "") ||
          (exp.recDate !== undefined && String(exp.recDate).trim() !== "")
      );

  const isRetainer = String(job.projectRetainer || "").toLowerCase() === "retainer";
  const existingAeTag = !isNewJobFlag && sourceJob ? parseVariableRetainerTag(sourceJob.uneven_split || sourceJob.raw_scalars?.["30"] || existingParentMixed[cols.splitStr]) : null;
  const incomingAeTag = parseVariableRetainerTag(job.splitStr ?? job.unevenSplit);
  const isVarRetainer = Boolean(
    isRetainer &&
    (job.isVariableRetainer || String(job.retainerMode || "").toLowerCase() === "variable" || incomingAeTag || existingAeTag)
  );
  const isFixedRetainer = isRetainer && !isVarRetainer;

  const resolvedOptOut = isWave10V2
    ? (typeof job.jobCostingOptOut === "boolean" ? job.jobCostingOptOut : readJobCostingOptOut(sourceJob))
    : undefined;
  const workingJob = {
    ...job,
    ...(defaultDateConfirmedToday ? { dateConfirmed: defaultDateConfirmedToday } : {}),
    ...(resolvedOptOut !== undefined ? { jobCostingOptOut: resolvedOptOut } : {}),
  };

  const isMatchEligible = (isWave10V2 || isJobCosting) && isTargetConfirmed && !isRetainer;
  const effectiveMatchToBills = !isMatchEligible
    ? false
    : typeof job.matchContractorToBills === "boolean"
      ? job.matchContractorToBills
      : Boolean(!isSheetChange && sourceJob?.extra_fields?._matchContractorToBills);

  if (isMatchEligible && effectiveMatchToBills) {
    const extCostsNum = Math.max(0, parseMoneyVal_(workingJob.externalCosts));
    if (isWave10V2) {
      const w10Lock = computeWave10LockedContractorFromExpenses(validExpenses, { jc_external_costs: extCostsNum }, tkiDirect);
      workingJob.contractorCosts = String(w10Lock.nextContractor);
      workingJob.directCosts = String(w10Lock.nextDirectCosts);
    } else {
      const realAttachedBills = sumRealReceivedJobExpenses(validExpenses);
      const lockedContractor = computeJobCostingContractorFromBills({
        realAttachedBills,
        externalCosts: extCostsNum,
        legacyPropSuccFeeAmt: 0,
      });
      workingJob.contractorCosts = String(lockedContractor);
      workingJob.directCosts = String(Math.round((lockedContractor + extCostsNum) * 100) / 100);
    }
  }

  const incomingPhasingSchedule =
    !isRetainer &&
    workingJob?.phasingSchedule &&
    typeof workingJob.phasingSchedule === "object" &&
    !Array.isArray(workingJob.phasingSchedule)
      ? workingJob.phasingSchedule
      : null;

  if (incomingPhasingSchedule) {
    if (Array.isArray(incomingPhasingSchedule.rows) && incomingPhasingSchedule.rows.length > 240) {
      return {
        handled: true,
        statusCode: 400,
        success: false,
        error: "Schedule exceeds maximum of 240 months.",
      };
    }
    const unevenSplitEnabled = String(tkiDirect?.uneven_split || "Yes").trim().toLowerCase() === "yes";
    const incMode = String(incomingPhasingSchedule.mode || "save").trim().toLowerCase();
    const incRecMode = String(incomingPhasingSchedule.recognitionMode || "straight_line").trim();
    const incDcMode = String(incomingPhasingSchedule.directCostPhasingMode || "follow_revenue").trim();
    const hasExistingSplitOnSource = Boolean(
      !isEffectiveNewTarget &&
      sourceJob &&
      (/^\[split\]/i.test(String(sourceJob.uneven_split || "").trim()) ||
        (sourceJob.recognition_mode && sourceJob.recognition_mode !== "straight_line"))
    );
    if (incMode !== "clear" && !unevenSplitEnabled && incRecMode !== "straight_line" && !hasExistingSplitOnSource) {
      return {
        handled: true,
        statusCode: 400,
        success: false,
        error: "Custom revenue splits are disabled for this workspace.",
      };
    }
    if (incMode === "clear") {
      workingJob.splitStr = "";
      workingJob.unevenSplit = "";
    } else if (incRecMode !== "straight_line" || incDcMode !== "follow_revenue") {
      const { buildJobDeliveryMonthsList, compileJobRecognitionSchedule } = await import("../utils/jobRecognitionScheduleEngine.js");
      const draftMonths = buildJobDeliveryMonthsList(workingJob.startDate, workingJob.endDate, {
        noEndDate: Boolean(workingJob.noEndDate),
      });
      const preCompiled = compileJobRecognitionSchedule({
        months: draftMonths,
        scheduleRows: Array.isArray(incomingPhasingSchedule.rows) ? incomingPhasingSchedule.rows.slice(0, 240) : [],
        totalRevenue: parseMoneyVal_(workingJob.revenue) || 0,
        totalDirectCosts: parseMoneyVal_(workingJob.directCosts) || 0,
        recognitionMode: incRecMode,
        directCostPhasingMode: incDcMode,
        reconciledThroughYm: "",
        spreadMethod: String(tkiDirect?.revenue_spread_method || "EvenByMonth"),
      });
      if (!preCompiled.isValid) {
        return {
          handled: true,
          statusCode: 400,
          success: false,
          error: preCompiled.validationError || "Invalid phasing schedule.",
        };
      }
      workingJob.splitStr = preCompiled.compiledSplitTagString;
      workingJob.unevenSplit = preCompiled.compiledSplitTagString;
    }
  }

  // Interactive closed-month date-change choice check for existing Confirmed Projects
  const requestedClosedMonthMode = String(closedMonthSpreadMode || job.closedMonthSpreadMode || "").trim().toLowerCase();
  let pendingClosedMonthChoice = null;
  let closedMonthChoiceResult = null;
  let savedPhasingResult = null;
  if (
    !isNewJobFlag &&
    !isSheetChange &&
    sourceJob?.id &&
    isTargetConfirmed &&
    !isRetainer &&
    String(sourceJob.job_type || workingJob.projectRetainer || "").trim().toLowerCase() === "project" &&
    !existingAeTag &&
    !incomingAeTag &&
    !incomingPhasingSchedule
  ) {
    const { inspectPortalJobClosedMonthDateChange } = await import("./jobRecognitionScheduleService.js");
    const nextDraft = {
      ...sourceJob,
      tab_type: "confirmed",
      job_type: "Project",
      start_date: workingJob.startDate !== undefined ? workingJob.startDate : sourceJob.start_date,
      end_date: workingJob.noEndDate ? NO_END_DATE_SHEET_VALUE : (workingJob.endDate !== undefined ? workingJob.endDate : sourceJob.end_date),
      revenue: workingJob.revenue !== undefined ? parseMoneyVal_(workingJob.revenue) : sourceJob.revenue,
      direct_costs: workingJob.directCosts !== undefined ? parseMoneyVal_(workingJob.directCosts) : sourceJob.direct_costs,
      uneven_split: workingJob.splitStr !== undefined ? workingJob.splitStr : sourceJob.uneven_split,
    };
    const closedMonthImpact = await inspectPortalJobClosedMonthDateChange({
      supabase,
      clientId: sbCtx.clientId,
      prevJob: sourceJob,
      nextJobDraft: nextDraft,
      tenantKeyInfo: tkiDirect,
    });
    if (closedMonthImpact) {
      if (requestedClosedMonthMode !== "even_all" && requestedClosedMonthMode !== "lock_closed") {
        return {
          handled: true,
          statusCode: 409,
          success: false,
          requiresClosedMonthChoice: true,
          closedMonthImpact,
          error: "This date change affects closed months. Choose how revenue and direct costs should be spread.",
        };
      }
      if (requestedClosedMonthMode === "lock_closed" && !closedMonthImpact.lockClosed?.canLockClosed) {
        return {
          handled: true,
          statusCode: 400,
          success: false,
          error:
            closedMonthImpact.lockClosed?.disabledReason ||
            "Cannot lock closed months because no open months remain in the new date range.",
        };
      }
      pendingClosedMonthChoice = { mode: requestedClosedMonthMode, impact: closedMonthImpact };
      if (requestedClosedMonthMode === "even_all") {
        workingJob.splitStr = "";
        workingJob.unevenSplit = "";
      } else {
        workingJob.splitStr = closedMonthImpact.lockClosed.compiledSplitTagString;
        workingJob.unevenSplit = closedMonthImpact.lockClosed.compiledSplitTagString;
      }
    }
  }

  // Load booking adjustment helpers & Admin/CM exclusion permissions before Branch A / main save paths
  const {
    captureJobBookingSnapshot,
    initializeConfirmedJobBookingsBaseline,
    reconcileJobBookingAfterMutation,
    isAdminOrClientManager,
  } = await import("./bookingAdjustmentsService.js");
  const { checkBookingAdjustmentsSchemaStatus, buildJobBookingsMetaDbPatch } = await import("./bookingAdjustmentsSchemaStatus.js");
  const effSessionUser = sessionUser || (userEmail ? { email: userEmail, role: userRole, isAdmin: Boolean(isAdmin) } : null);
  const canManageBookingExclusions = isAdminOrClientManager(effSessionUser);

  // BRANCH A: Creating new Confirmed Variable Retainer (or promoting Pipeline -> Confirmed)
  if (isTargetConfirmed && isVarRetainer && isEffectiveNewTarget) {
    let promoElig = null;
    if (isSheetChange) {
      promoElig = evaluateVariableRetainerConversionEligibility({
        isPipeline: false,
        invoices: validInvoices,
        expenses: validExpenses,
        isAdmin,
      });
      if (!promoElig.eligible) {
        return {
          handled: true,
          statusCode: 400,
          success: false,
          error: promoElig.reason,
        };
      }
    }
    const seriesTag = incomingAeTag || existingAeTag;
    const baseRevVal = seriesTag?.baseRev ?? (parseMoneyVal_(job.revenue) || 0);
    const baseDcVal = seriesTag?.baseDC ?? (parseMoneyVal_(job.directCosts) || 0);
    const varRes = await createVariableRetainerSeriesDirect({
      clientSheetId: sbCtx.clientSheetId || clientSheetId,
      masterSheetId: sbCtx.masterSheetId || masterSheetId || "",
      clientName: sbCtx.clientName,
      client: job.client || "",
      jobName: seriesTag?.seriesName || job.jobName || "",
      projectCode: job.projectCode || "",
      leadSource: job.leadSource || "",
      productLine: job.productLine || "",
      baseRevenue: baseRevVal,
      baseDirectCosts: baseDcVal,
      vat: job.vat || "Yes",
      startDate: toSheetDateFormat(job.startDate),
      endDate: job.noEndDate ? NO_END_DATE_SHEET_VALUE : toSheetDateFormat(job.endDate),
      noEndDate: Boolean(job.noEndDate || isNoEndDateSentinel(job.endDate)),
      invoiceSendDay: job.invoiceSendDay ?? seriesTag?.sendDay ?? null,
      initialInvoices: isSheetChange ? promoElig.realInvoices : validInvoices,
      initialExpenses: isSheetChange ? promoElig.realExpenses : validExpenses,
      ...(isSheetChange && promoElig?.actualMonthYm ? { initialActualsMonthYm: promoElig.actualMonthYm } : {}),
      setDateConf: true,
      ...(job.dateConfirmed ? { dateConfirmedOverride: toSheetDateFormat(job.dateConfirmed) } : {}),
      preservedExtraFields: sourceJob?.extra_fields || null,
      addedSource: addedMetaOverride?.source || "manual",
    });
    if (!varRes.success) {
      return {
        handled: true,
        statusCode: 400,
        success: false,
        error: varRes.error || "Failed to create variable retainer",
      };
    }
    let didInvalidateCache = false;
    if (isSheetChange && sourceJob?.id) {
      const targetNoteJobId = varRes.targetActualJobId || varRes.createdJobIds?.[0] || null;
      if (canManageBookingExclusions && (job.excludeFromBookings !== undefined || job.excludeFromBookingsReason !== undefined)) {
        const baStatusVar = await checkBookingAdjustmentsSchemaStatus({ supabase }).catch(() => ({ jobColsReady: false }));
        for (const vid of (Array.isArray(varRes.createdJobIds) && varRes.createdJobIds.length > 0 ? varRes.createdJobIds : (targetNoteJobId ? [targetNoteJobId] : []))) {
          const { data: vRow } = await supabase.from("pulse_jobs").select("extra_fields").eq("client_id", sbCtx.clientId).eq("id", vid).maybeSingle();
          const vPatch = buildJobBookingsMetaDbPatch(
            {
              ...(job.excludeFromBookings !== undefined ? { excludeFromBookings: Boolean(job.excludeFromBookings) } : {}),
              ...(job.excludeFromBookingsReason !== undefined ? { excludeFromBookingsReason: String(job.excludeFromBookingsReason || "") } : {}),
            },
            { jobColsReady: baStatusVar.jobColsReady, existingExtraFields: vRow?.extra_fields || null }
          );
          const { error: vExErr } = await supabase.from("pulse_jobs").update(vPatch).eq("client_id", sbCtx.clientId).eq("id", vid);
          if (vExErr) console.warn("[relationalPortalJobsService] var retainer exclude_from_bookings warning:", vExErr.message);
        }
      }
      if (targetNoteJobId) {
        await relinkPulseNotesJobIdDirect_(supabase, sbCtx, sourceJob.id, targetNoteJobId);
        const { relinkCommissionsForJobTransition } = await import("./commissionsService.js");
        await relinkCommissionsForJobTransition({
          supabase,
          clientId: sbCtx.clientId,
          fromJobId: sourceJob.id,
          fromRetainerSeriesId: sourceJob.retainer_series_id || null,
          toJobId: targetNoteJobId,
          toRetainerSeriesId: varRes.seriesId || null,
          toTabType: "confirmed",
        });
      }
      await relinkNotesForJobChange({
        clientName: sbCtx.clientName || workingJob.client || "",
        oldJobKey: buildJobNoteKey({
          client: sourceJob.customer_name || workingJob.client || "",
          jobName: sourceJob.job_name || workingJob.jobName || "",
          projectCode: sourceJob.project_code || "",
          rowNumber: Number(sourceJob.sheet_row_num) || 2,
        }),
        newJobKey: buildJobNoteKey({
          client: workingJob.client || "",
          jobName: seriesTag?.seriesName || workingJob.jobName || "",
          projectCode: workingJob.projectCode || "",
          rowNumber: varRes.firstRowNum || 2,
        }),
        newJobLabel: buildJobNoteLabel({
          client: workingJob.client || "",
          jobName: seriesTag?.seriesName || workingJob.jobName || "",
        }),
      }).catch(() => { });
      const oldSeriesId = sourceJob.retainer_series_id;
      const [delEntRes, delParRes] = await Promise.all([
        supabase
          .from("pulse_sheet_bridge_layout_map")
          .delete()
          .eq("client_id", sbCtx.clientId)
          .eq("tab_name", expectedSourceTab)
          .eq("entity_id", sourceJob.id),
        supabase
          .from("pulse_sheet_bridge_layout_map")
          .delete()
          .eq("client_id", sbCtx.clientId)
          .eq("tab_name", expectedSourceTab)
          .eq("parent_entity_id", sourceJob.id),
      ]);
      if (delEntRes.error) throw new Error(`Failed deleting layout map entity row (${sourceJob.id}): ${delEntRes.error.message}`);
      if (delParRes.error) throw new Error(`Failed deleting layout map child rows (${sourceJob.id}): ${delParRes.error.message}`);
      if (targetNoteJobId) {
        await repointJobTransitionForeignKeys({ supabase, clientId: sbCtx.clientId, fromJobId: sourceJob.id, toJobId: targetNoteJobId, migrateBookings: true });
      }
      const { error: delSrcJobErr } = await supabase.from("pulse_jobs").delete().eq("id", sourceJob.id).eq("client_id", sbCtx.clientId);
      if (delSrcJobErr) throw new Error(`Failed deleting source job (${sourceJob.id}): ${delSrcJobErr.message}`);
      await cleanupOrphanFixedSeriesIfUnusedDirect_(supabase, sbCtx, oldSeriesId);
      await repackClientBridgeLayoutMap(sbCtx, { tabNames: [expectedSourceTab], recompute: false, forceForOffBridge: true });
      const commitRes = await commitDirectRelationalProjectionToEngine_(sbCtx, [expectedSourceTab], {
        deferComparisonRecompute,
      });
      didInvalidateCache = Boolean(commitRes?.didInvalidateCache);
    }
    if (saveStageOverrideTarget && !skipRecordStageOverride && sbCtx.clientId) {
      await recordCrmStageOverride({
        clientId: sbCtx.clientId,
        clientName: sbCtx.clientName,
        job: { ...sourceJob, project_code: workingJob.projectCode || sourceJob?.project_code || "", customer_name: workingJob.client, job_name: seriesTag?.seriesName || workingJob.jobName },
        forcedStage: saveStageOverrideTarget,
        crmTool: saveCrmTool,
        userEmail,
        userRole,
        note: crmOverrideNote,
        supabase,
      }).catch(() => {});
    }
    return {
      handled: true,
      success: true,
      rowNumber: varRes.firstRowNum,
      jobUuid: varRes.createdJobIds?.[0] || null,
      sheetName,
      isVariableRetainer: true,
      childRowNumbers: [],
      createdRowNums: varRes.createdRowNums,
      backgroundProvisioning: false,
      clientName: sbCtx.clientName,
      masterSheetId: sbCtx.masterSheetId,
      isNewJob: isEffectiveNewTarget,
      addedAt: new Date().toISOString(),
      addedSource: addedMetaOverride?.source || "manual",
      dateConfirmed: job.dateConfirmed ? toSheetDateFormat(job.dateConfirmed) : toSheetDateFormat(new Date()),
      ...(didInvalidateCache ? { didInvalidateCache: true } : {}),
    };
  }

  // BRANCH B: Variable Retainer tag preservation on Pipeline / existing Confirmed month
  if (!isTargetConfirmed && isVarRetainer && !incomingAeTag) {
    workingJob.splitStr = formatVariableRetainerTag({
      seriesName: job.jobName || "",
      baseRev: parseMoneyVal_(job.revenue) || 0,
      baseDC: parseMoneyVal_(job.directCosts) || 0,
      endDate: toSheetDateFormat(job.endDate) || NO_END_DATE_SHEET_VALUE,
      noEndDate: Boolean(job.noEndDate || isNoEndDateSentinel(job.endDate)),
      sendDay: job.invoiceSendDay || 28,
    });
  } else if (isTargetConfirmed && isVarRetainer && existingAeTag) {
    const editedRev = parseMoneyVal_(job.revenue);
    const editedDc = parseMoneyVal_(job.directCosts);
    workingJob.splitStr = formatVariableRetainerTag({
      ...existingAeTag,
      overrideRev: existingAeTag.overrideRev || Math.abs(editedRev - existingAeTag.baseRev) > 0.005,
      overrideDc: existingAeTag.overrideDc || Math.abs(editedDc - existingAeTag.baseDC) > 0.005,
    });
  }

  // BRANCH C: Lazy-load placeholder helpers for non-retainer & Pipeline retainer auto-placeholders
  const wsMod = await import("./workspaces.js");
  const isAutoInvItem = (inv) => wsMod.isAutoInvoicePlaceholderRef_(inv?.ref);
  const isAutoExpItem = (exp) => {
    const id = String(exp?.appId || exp?.transactionId || "").trim();
    const desc = String(exp?.desc || "").trim();
    const st = String(exp?.status || "").trim().toLowerCase();
    const isPaid = ["paid", "complete", "part-paid (paid)"].includes(st);
    return !isPaid && (wsMod.isAutoExpensePlaceholderId_(id) || (!id && /^placeholder/i.test(desc)));
  };

  const tols =
    !isRetainer || !isTargetConfirmed
      ? await getToleranceValues(null, sbCtx.masterSheetId || "", {
        clientName: sbCtx.clientName,
        clientId: sbCtx.clientId,
      }).catch(() => ({
        invoiceLogicMode: "50-50",
        expenseLogicMode: "100 at start",
        retainerInvoiceDay: 28,
        retainerExpenseDay: 28,
        defaultDaysToPay: 30,
      }))
      : {
        invoiceLogicMode: "50-50",
        expenseLogicMode: "100 at start",
        retainerInvoiceDay: 28,
        retainerExpenseDay: 28,
        defaultDaysToPay: 30,
      };

  const inherited = sanitizeInheritedPlaceholderDefaults(workingJob?.inheritedPlaceholderDefaults);
  const rawInvoiceFrequency = String(workingJob?.invoiceFrequency || "").trim().toLowerCase();
  const hasQuarterlyPlaceholder = (Array.isArray(validInvoices) ? validInvoices : []).some((inv) =>
    /^PLACE-INV-QTR/i.test(String(inv?.ref || "").trim())
  );
  const resolvedInvoiceFrequency =
    rawInvoiceFrequency === "quarterly"
      ? "quarterly"
      : rawInvoiceFrequency === "monthly"
        ? "monthly"
        : hasQuarterlyPlaceholder
          ? "quarterly"
          : "monthly";

  if (!isRetainer) {
    const nonAutoInvoices = validInvoices.filter((inv) => !isAutoInvItem(inv));
    const existingAutoInvoices = validInvoices.filter((inv) => isAutoInvItem(inv));
    const nonAutoInvoicesTotal = nonAutoInvoices.reduce((sum, inv) => sum + Math.max(0, parseMoneyVal_(inv.amount)), 0);
    const allocatedRechgdOnNonAuto = isTargetConfirmed
      ? nonAutoInvoices.reduce((sum, inv) => sum + Math.max(0, parseMoneyVal_(inv.ofWhichRechgd)), 0)
      : 0;
    const jobRevNum = Math.max(0, parseMoneyVal_(workingJob.revenue ?? workingJob.jobRevenue));
    const jobRechNum = isTargetConfirmed ? Math.max(0, parseMoneyVal_(workingJob.rechargedExpenses)) : 0;
    const effectiveBillable = Math.round((jobRevNum + jobRechNum) * 100) / 100;
    const remainingToInvoice = Math.max(0, Math.round((effectiveBillable - nonAutoInvoicesTotal) * 100) / 100);

    if (remainingToInvoice > 0.01) {
      const startDate = (workingJob.startDate && parseSheetDate(workingJob.startDate)) || new Date();
      const endDate = (workingJob.endDate && !isNoEndDateSentinel(workingJob.endDate) && parseSheetDate(workingJob.endDate)) || startDate;
      const remainingRechgdToAllocate = isTargetConfirmed
        ? Math.max(0, Math.min(remainingToInvoice, Math.round((jobRechNum - allocatedRechgdOnNonAuto) * 100) / 100))
        : 0;
      const remainingNonRechgd = Math.max(0, Math.round((remainingToInvoice - remainingRechgdToAllocate) * 100) / 100);
      const latestRealInvDate = nonAutoInvoices.reduce((maxDate, inv) => {
        const d = inv?.sendDate ? parseSheetDate(inv.sendDate) : null;
        return d instanceof Date && !isNaN(d.getTime()) && (!maxDate || d.getTime() > maxDate.getTime()) ? d : maxDate;
      }, null);
      const allocations =
        remainingNonRechgd > 0
          ? wsMod.calculateRevenueSplit(
            remainingNonRechgd,
            tols?.invoiceLogicMode || "50-50",
            startDate,
            endDate,
            tols?.retainerInvoiceDay || 28,
            nonAutoInvoices.length,
            latestRealInvDate
          )
          : [{ date: endDate || startDate, amt: 0 }];

      if (remainingRechgdToAllocate > 0 && allocations.length > 0) {
        allocations[allocations.length - 1].amt =
          Math.round(((allocations[allocations.length - 1].amt || 0) + remainingRechgdToAllocate) * 100) / 100;
      }

      const now = new Date();
      const currentMonthStart = new Date(now.getFullYear(), now.getMonth(), 1);
      const targetFifth = new Date(now.getFullYear(), now.getMonth(), 5);
      allocations.forEach((alloc) => {
        if (alloc.date instanceof Date && !isNaN(alloc.date.getTime()) && alloc.date < currentMonthStart) {
          alloc.date = targetFifth;
        }
      });

      const generatedAutoInvoices = allocations.map((alloc, k) => {
        const prevAuto = existingAutoInvoices[k] || null;
        const autoRef = prevAuto?.ref ? String(prevAuto.ref).trim() : wsMod.generateAutoPlaceholderRef_("PLACE-INV");
        const parsedDays = parseInt(String(prevAuto?.days ?? "").replace(/[^\d-]/g, ""), 10);
        const effectiveDays = !isNaN(parsedDays) && parsedDays >= 0 && parsedDays <= 365
          ? parsedDays
          : (inherited?.invoiceDaysToPay ?? resolveZeroSafeDaysToPay(tols?.defaultDaysToPay, 30));
        const isFinal = k === allocations.length - 1;
        const rechVal = isTargetConfirmed && isFinal && remainingRechgdToAllocate > 0 ? String(remainingRechgdToAllocate) : "";
        const cmVal = isTargetConfirmed && isFinal && remainingRechgdToAllocate > 0 && prevAuto?.costMonth ? String(prevAuto.costMonth) : "";
        return {
          amount: String(alloc.amt),
          ref: autoRef,
          sendDate: toSheetDateFormat(alloc.date),
          days: String(effectiveDays),
          status: "",
          ...(isTargetConfirmed ? { ofWhichRechgd: rechVal, costMonth: cmVal } : {}),
        };
      });
      validInvoices.splice(0, validInvoices.length, ...nonAutoInvoices, ...generatedAutoInvoices);
    } else {
      validInvoices.splice(0, validInvoices.length, ...nonAutoInvoices);
    }

    const nonAutoExpenses = validExpenses.filter((exp) => !isAutoExpItem(exp));
    const existingAutoExpenses = validExpenses.filter((exp) => isAutoExpItem(exp));
    const nonAutoExpensesTotal = nonAutoExpenses.reduce((sum, exp) => sum + Math.max(0, parseMoneyVal_(exp.amount)), 0);
    const effectiveBudget = Math.max(0, parseMoneyVal_(workingJob.directCosts));
    const remainingDC = Math.max(0, Math.round((effectiveBudget - nonAutoExpensesTotal) * 100) / 100);

    if (remainingDC > 0.01) {
      const startDate = (workingJob.startDate && parseSheetDate(workingJob.startDate)) || new Date();
      const endDate = (workingJob.endDate && !isNoEndDateSentinel(workingJob.endDate) && parseSheetDate(workingJob.endDate)) || startDate;
      const latestRealExpDate = nonAutoExpenses.reduce((maxDate, exp) => {
        const d = exp?.recDate ? parseSheetDate(exp.recDate) : null;
        return d instanceof Date && !isNaN(d.getTime()) && (!maxDate || d.getTime() > maxDate.getTime()) ? d : maxDate;
      }, null);
      const allocations = wsMod.calculateRevenueSplit(
        remainingDC,
        tols?.expenseLogicMode || "100 at start",
        startDate,
        endDate,
        tols?.retainerExpenseDay || 28,
        nonAutoExpenses.length,
        latestRealExpDate
      );
      const now = new Date();
      const currentMonthStart = new Date(now.getFullYear(), now.getMonth(), 1);
      const targetFifth = new Date(now.getFullYear(), now.getMonth(), 5);
      allocations.forEach((alloc) => {
        if (alloc.date instanceof Date && !isNaN(alloc.date.getTime()) && alloc.date < currentMonthStart) {
          alloc.date = targetFifth;
        }
      });
      const generatedAutoExpenses = allocations.map((alloc, k) => {
        const prevAuto = existingAutoExpenses[k] || null;
        const prevAutoId = String(prevAuto?.appId || prevAuto?.transactionId || "").trim();
        const autoId = prevAutoId && wsMod.isAutoExpensePlaceholderId_(prevAutoId) ? prevAutoId : wsMod.generateAutoPlaceholderRef_("PLACE-EXP");
        const parsedDays = parseInt(String(prevAuto?.days ?? "").replace(/[^\d-]/g, ""), 10);
        const effectiveDays = !isNaN(parsedDays) && parsedDays >= 0 && parsedDays <= 365
          ? parsedDays
          : (inherited?.expenseDaysToPay ?? resolveZeroSafeDaysToPay(tols?.defaultDaysToPay, 30));
        const prevVat = prevAuto?.vat === "Yes" || prevAuto?.vat === "No" ? prevAuto.vat : "";
        const effectiveVat = resolveDirectCostPlaceholderVat({
          directCostVatOverride: prevVat || inherited?.directCostVat || "",
          defaultDirectCostVat: tols?.defaultDirectCostVat,
          jobVat: workingJob.vat,
        });
        return {
          desc: prevAuto?.desc || "Placeholder Entry - Project Direct Cost",
          amount: String(alloc.amt),
          vat: effectiveVat,
          recDate: toSheetDateFormat(alloc.date),
          days: String(effectiveDays),
          status: "",
          appId: autoId,
        };
      });
      validExpenses.splice(0, validExpenses.length, ...nonAutoExpenses, ...generatedAutoExpenses);
    } else {
      validExpenses.splice(0, validExpenses.length, ...nonAutoExpenses);
    }
  } else if (!isTargetConfirmed) {
    const nonAutoInvoices = validInvoices.filter((inv) => !isAutoInvItem(inv));
    const existingAutoInvoices = validInvoices.filter((inv) => isAutoInvItem(inv));
    const nonAutoInvoicesTotal = nonAutoInvoices.reduce((sum, inv) => sum + Math.max(0, parseMoneyVal_(inv.amount)), 0);
    const remainingToInvoice = Math.max(0, Math.round((Math.max(0, parseMoneyVal_(workingJob.revenue ?? workingJob.jobRevenue)) - nonAutoInvoicesTotal) * 100) / 100);
    if (nonAutoInvoices.length === 0 && remainingToInvoice > 0.01) {
      const startDate = (workingJob.startDate && parseSheetDate(workingJob.startDate)) || new Date();
      const startMonthStart = new Date(startDate.getFullYear(), startDate.getMonth(), 1);
      const now = new Date();
      const currentMonthStart = new Date(now.getFullYear(), now.getMonth(), 1);
      const prevAuto = existingAutoInvoices[0] || null;
      const prevInvDate = prevAuto?.sendDate ? parseSheetDate(prevAuto.sendDate) : null;
      let propDate;
      if (inherited?.invoiceSendDay) {
        const maxDays = new Date(startDate.getFullYear(), startDate.getMonth() + 1, 0).getDate();
        propDate = new Date(startDate.getFullYear(), startDate.getMonth(), Math.min(inherited.invoiceSendDay, maxDays));
      } else if (
        prevInvDate instanceof Date &&
        !isNaN(prevInvDate.getTime()) &&
        prevInvDate >= startMonthStart &&
        prevInvDate >= currentMonthStart
      ) {
        propDate = prevInvDate;
      } else if (isEffectiveNewTarget) {
        const defaultInvDay = parseInt(tols?.retainerInvoiceDay, 10) > 0 ? parseInt(tols.retainerInvoiceDay, 10) : 28;
        const maxDays = new Date(startDate.getFullYear(), startDate.getMonth() + 1, 0).getDate();
        propDate = new Date(startDate.getFullYear(), startDate.getMonth(), Math.min(defaultInvDay, maxDays));
      } else {
        propDate = new Date(startDate.getTime());
      }
      if (propDate < currentMonthStart) {
        propDate = new Date(now.getFullYear(), now.getMonth(), 5);
      }
      const prevAutoRef = prevAuto?.ref ? String(prevAuto.ref).trim() : "";
      const isPrevAutoQtr = /^PLACE-INV-QTR/i.test(prevAutoRef);
      const autoRef =
        resolvedInvoiceFrequency === "quarterly"
          ? (isPrevAutoQtr ? prevAutoRef : wsMod.generateAutoPlaceholderRef_("PLACE-INV-QTR"))
          : (prevAutoRef && !isPrevAutoQtr ? prevAutoRef : wsMod.generateAutoPlaceholderRef_("PLACE-INV"));
      const parsedDays = parseInt(String(prevAuto?.days ?? "").replace(/[^\d-]/g, ""), 10);
      const effectiveDays = !isNaN(parsedDays) && parsedDays >= 0 && parsedDays <= 365
        ? parsedDays
        : (inherited?.invoiceDaysToPay ?? resolveZeroSafeDaysToPay(tols?.defaultDaysToPay, 30));
      validInvoices.splice(0, validInvoices.length, {
        amount: String(remainingToInvoice),
        ref: autoRef,
        sendDate: toSheetDateFormat(propDate),
        days: String(effectiveDays),
        status: "",
      });
    } else if (remainingToInvoice <= 0.01 && existingAutoInvoices.length > 0) {
      validInvoices.splice(0, validInvoices.length, ...nonAutoInvoices);
    }

    // Pipeline Fixed Retainer direct costs: keep single recurring monthly placeholder when no non-auto expenses exist
    const nonAutoExpenses = validExpenses.filter((exp) => !isAutoExpItem(exp));
    const existingAutoExpenses = validExpenses.filter((exp) => isAutoExpItem(exp));
    const nonAutoExpensesTotal = nonAutoExpenses.reduce((sum, exp) => sum + Math.max(0, parseMoneyVal_(exp.amount)), 0);
    const effectiveBudget = Math.max(0, parseMoneyVal_(workingJob.directCosts));
    const remainingDC = Math.max(0, Math.round((effectiveBudget - nonAutoExpensesTotal) * 100) / 100);
    if (nonAutoExpenses.length === 0 && remainingDC > 0.01) {
      const startDate = (workingJob.startDate && parseSheetDate(workingJob.startDate)) || new Date();
      const startMonthStart = new Date(startDate.getFullYear(), startDate.getMonth(), 1);
      const now = new Date();
      const currentMonthStart = new Date(now.getFullYear(), now.getMonth(), 1);
      const prevAuto = existingAutoExpenses[0] || null;
      const prevExpDate = prevAuto?.recDate ? parseSheetDate(prevAuto.recDate) : null;
      let expDate;
      if (inherited?.expenseRecDay) {
        const maxDays = new Date(startDate.getFullYear(), startDate.getMonth() + 1, 0).getDate();
        expDate = new Date(startDate.getFullYear(), startDate.getMonth(), Math.min(inherited.expenseRecDay, maxDays));
      } else if (
        prevExpDate instanceof Date &&
        !isNaN(prevExpDate.getTime()) &&
        prevExpDate >= startMonthStart &&
        prevExpDate >= currentMonthStart
      ) {
        expDate = prevExpDate;
      } else {
        const defaultExpDay = parseInt(tols?.retainerExpenseDay, 10) > 0 ? parseInt(tols.retainerExpenseDay, 10) : 28;
        const maxDays = new Date(startDate.getFullYear(), startDate.getMonth() + 1, 0).getDate();
        expDate = new Date(startDate.getFullYear(), startDate.getMonth(), Math.min(defaultExpDay, maxDays));
      }
      if (expDate < currentMonthStart) {
        expDate = new Date(now.getFullYear(), now.getMonth(), 5);
      }
      const prevAutoId = String(prevAuto?.appId || prevAuto?.transactionId || "").trim();
      const autoId = prevAutoId && wsMod.isAutoExpensePlaceholderId_(prevAutoId) ? prevAutoId : wsMod.generateAutoPlaceholderRef_("PLACE-EXP");
      const parsedDays = parseInt(String(prevAuto?.days ?? "").replace(/[^\d-]/g, ""), 10);
      const effectiveDays = !isNaN(parsedDays) && parsedDays >= 0 && parsedDays <= 365
        ? parsedDays
        : (inherited?.expenseDaysToPay ?? resolveZeroSafeDaysToPay(tols?.defaultDaysToPay, 30));
      const prevVat = prevAuto?.vat === "Yes" || prevAuto?.vat === "No" ? prevAuto.vat : "";
      const effectiveVat = resolveDirectCostPlaceholderVat({
        directCostVatOverride: (isEffectiveNewTarget ? inherited?.directCostVat : "") || prevVat || inherited?.directCostVat || "",
        defaultDirectCostVat: tols?.defaultDirectCostVat,
        jobVat: workingJob.vat,
      });
      validExpenses.splice(0, validExpenses.length, {
        desc: prevAuto?.desc || "Placeholder Entry - Retainer Direct Cost",
        amount: String(remainingDC),
        vat: effectiveVat,
        recDate: toSheetDateFormat(expDate),
        days: String(effectiveDays),
        status: "",
        appId: autoId,
      });
    } else if (remainingDC <= 0.01 && existingAutoExpenses.length > 0) {
      validExpenses.splice(0, validExpenses.length, ...nonAutoExpenses);
    }
  }

  if (!isFixedRetainer) {
    const invTier = (inv) => {
      const ref = String(inv?.ref || "").trim();
      const isAuto = ref !== "" && /^(PLACE|MANUAL-INV|UNRECON-GAP)/i.test(ref);
      if (ref && !isAuto && !isPlaceholderInvoice(ref, inv?.status)) return 0;
      if (!isAuto) return 1;
      return 2;
    };
    const expTier = (exp) => {
      const id = String(exp?.appId || exp?.transactionId || "").trim();
      const st = String(exp?.status || "").trim().toLowerCase();
      const isPaid = ["paid", "complete", "part-paid (paid)"].includes(st);
      const isAuto = !isPaid && (/^(PLACE-EXP|PLACE-GAP|MANUAL-ENTRY|MANUAL-GAP|UNRECON-GAP)/i.test(id) || (!id && /^placeholder/i.test(String(exp?.desc || "").trim())));
      if ((id && !isAuto && !isPlaceholderExpense(id, exp?.desc, exp?.status)) || isPaid) return 0;
      if (!isAuto) return 1;
      return 2;
    };
    validInvoices.sort((a, b) => invTier(a) - invTier(b));
    validExpenses.sort((a, b) => expTier(a) - expTier(b));
  }

  const wasPreviouslyFixedRetainer =
    !isEffectiveNewTarget &&
    sourceJob &&
    String(sourceJob.job_type || "").trim().toLowerCase().includes("retainer") &&
    !existingAeTag;
  const existingChildCount = existingChildMixed.length;
  const hasExplicitInvFreq = rawInvoiceFrequency === "quarterly" || rawInvoiceFrequency === "monthly";
  let didFixedRetainerCadenceChange = false;
  if (
    !workingJob.preserveServerRetainerTimeline &&
    isTargetConfirmed &&
    isFixedRetainer &&
    !isEffectiveNewTarget &&
    wasPreviouslyFixedRetainer &&
    existingChildCount > 0 &&
    hasExplicitInvFreq
  ) {
    const retModFreq = await import("./retainers.js");
    const existingRetDates = validInvoices
      .map((inv) => (inv?.sendDate ? parseSheetDate(inv.sendDate) : null))
      .filter(Boolean);
    const currentRetInterval = retModFreq.retDetectIntervalMonths(existingRetDates, "") || 1;
    const targetRetInterval = resolvedInvoiceFrequency === "quarterly" ? 3 : 1;
    if (currentRetInterval !== targetRetInterval) {
      const hasRealRetInv = validInvoices.some((inv) => {
        const r = String(inv?.ref || "").trim();
        const st = String(inv?.status || "").trim().toLowerCase();
        return (r && !isPlaceholderInvoice(r, st)) || st.includes("sent") || st.includes("paid");
      });
      if (hasRealRetInv) {
        return {
          handled: true,
          statusCode: 400,
          success: false,
          error: "Cannot change invoicing frequency after real invoices have been recorded on this retainer.",
        };
      }
      didFixedRetainerCadenceChange = true;
    }
  }
  const shouldProvisionRetainerSchedule =
    isTargetConfirmed &&
    isFixedRetainer &&
    (isEffectiveNewTarget || !wasPreviouslyFixedRetainer || existingChildCount === 0 || didFixedRetainerCadenceChange);

  if (isTargetConfirmed && !shouldProvisionRetainerSchedule && validInvoices.length > 0) {
    const totalJobRechgd = parseMoneyVal_(workingJob.rechargedExpenses);
    const sumInvRechgd = validInvoices.reduce((sum, inv) => sum + parseMoneyVal_(inv.ofWhichRechgd), 0);
    if ((totalJobRechgd > 0.005 || sumInvRechgd > 0.005) && Math.abs(sumInvRechgd - totalJobRechgd) > 0.01) {
      return {
        handled: true,
        statusCode: 400,
        success: false,
        error: `Recharged expenses attached to invoices (£${sumInvRechgd.toFixed(2)}) must equal the job's recharged expenses total (£${totalJobRechgd.toFixed(2)}).`,
      };
    }
  }

  const prevStartStr = sourceJob ? toSheetDateFormat(sourceJob.start_date || sourceJob.jc_start_date || "") : "";
  const prevEndRaw = sourceJob ? (sourceJob.no_end_date ? NO_END_DATE_SHEET_VALUE : (sourceJob.end_date || sourceJob.jc_end_date || "")) : "";
  const prevEndStr = isNoEndDateSentinel(prevEndRaw) ? NO_END_DATE_SHEET_VALUE : toSheetDateFormat(prevEndRaw);
  const prevRevNum = sourceJob ? (Number(sourceJob.revenue) || Number(sourceJob.jc_job_revenue) || 0) : 0;
  const prevDcNum = sourceJob ? (Number(sourceJob.direct_costs) || Number(sourceJob.jc_contractor_costs) || 0) : 0;
  const nextStartStr = toSheetDateFormat(workingJob.startDate);
  const nextEndStr =
    workingJob.noEndDate || isNoEndDateSentinel(workingJob.endDate)
      ? NO_END_DATE_SHEET_VALUE
      : toSheetDateFormat(workingJob.endDate);
  const nextRevNum = parseMoneyVal_(workingJob.revenue ?? workingJob.jobRevenue);
  const nextDcNum = isJobCosting
    ? parseMoneyVal_(workingJob.contractorCosts) + parseMoneyVal_(workingJob.externalCosts)
    : parseMoneyVal_(workingJob.directCosts);
  const isEditingExistingConfirmedRetainer =
    isTargetConfirmed && isFixedRetainer && !isEffectiveNewTarget && wasPreviouslyFixedRetainer && existingChildCount > 0;
  const didPortalRetainerStartChange =
    isEditingExistingConfirmedRetainer && Boolean(nextStartStr && prevStartStr && nextStartStr !== prevStartStr);
  const didPortalRetainerEndChange =
    isEditingExistingConfirmedRetainer && Boolean(nextEndStr && prevEndStr && nextEndStr !== prevEndStr);
  const didPortalRetainerRevChange =
    isEditingExistingConfirmedRetainer && nextRevNum > 0 && Math.abs(nextRevNum - prevRevNum) > 0.005;
  const didPortalRetainerDcChange =
    isEditingExistingConfirmedRetainer && Math.abs(nextDcNum - prevDcNum) > 0.005;
  const willSyncPortalRetainerSchedule = didPortalRetainerStartChange || didPortalRetainerEndChange;

  const parentInvoices = {};
  const childInvoices = [];
  if (shouldProvisionRetainerSchedule) {
    // Parent invoice slots stay blank before provisionRetainerChildRowsDirect runs
  } else if (isFixedRetainer) {
    if (!workingJob.preserveServerRetainerTimeline && didPortalRetainerRevChange && !didPortalRetainerStartChange && validInvoices.length > 0) {
      const retMod = await import("./retainers.js");
      const portalRetDates = validInvoices.map((inv) => (inv?.sendDate ? parseSheetDate(inv.sendDate) : null)).filter(Boolean);
      const portalInterval = retMod.retDetectIntervalMonths(portalRetDates, workingJob.projectRetainer) || 1;
      const oldExpectedPerInv = prevRevNum * portalInterval;
      const newPerInv = nextRevNum * portalInterval;
      validInvoices.forEach((inv) => {
        const ref = String(inv?.ref || "").trim();
        const st = String(inv?.status || "").trim().toLowerCase();
        if ((!ref || isPlaceholderInvoice(ref, st)) && !st.includes("sent") && !st.includes("paid")) {
          const curAmt = parseMoneyVal_(inv?.amount);
          const rechAmt = parseMoneyVal_(inv?.ofWhichRechgd);
          if (curAmt > 0 && Math.abs(curAmt - (oldExpectedPerInv + rechAmt)) <= 0.02) {
            inv.amount = String(Math.round((newPerInv + rechAmt) * 100) / 100);
          }
        }
      });
    }
    const preserveChildInvoices =
      (isTargetConfirmed && existingChildCount > 0) ||
      validInvoices.length > 1 ||
      validInvoices.some((inv) => Number(inv?.rowOffset) >= 1);
    if (!preserveChildInvoices) {
      if (validInvoices.length === 1) parentInvoices[1] = validInvoices[0];
    } else {
      const inv1SendCol = cols.inv?.[0]?.sendDate ?? 43;
      const baseInvChildCount = Math.max(existingChildCount, validInvoices.length > 0 ? 1 : 0);
      const invChildMonthYms = [];
      const invChildUsedSlots = [];
      for (let k = 0; k < baseInvChildCount; k++) {
        const rawInvDate = existingChildMixed[k]?.[inv1SendCol] || "";
        const parsedInvDate = rawInvDate ? parseSheetDate(rawInvDate) : null;
        invChildMonthYms.push(parsedInvDate ? parsedInvDate.getFullYear() * 12 + parsedInvDate.getMonth() : null);
        invChildUsedSlots.push(new Set());
        childInvoices[k] = {};
      }
      const pendingInvoices = [];
      for (const inv of validInvoices) {
        const explicitOff = Number(inv?.rowOffset);
        if (Number.isInteger(explicitOff) && explicitOff >= 1) {
          const targetIdx = explicitOff - 1;
          while (childInvoices.length <= targetIdx) {
            childInvoices.push({});
            invChildMonthYms.push(null);
            invChildUsedSlots.push(new Set());
          }
          const reqSlot = Number(inv?.slotNum || inv?.slotNumber);
          let assignedSlot = -1;
          if (Number.isInteger(reqSlot) && reqSlot >= 1 && reqSlot <= 3 && !invChildUsedSlots[targetIdx].has(reqSlot)) {
            assignedSlot = reqSlot;
          } else {
            for (let s = 1; s <= 3; s++) {
              if (!invChildUsedSlots[targetIdx].has(s)) {
                assignedSlot = s;
                break;
              }
            }
          }
          if (assignedSlot >= 1 && assignedSlot <= 3) {
            childInvoices[targetIdx][assignedSlot] = inv;
            invChildUsedSlots[targetIdx].add(assignedSlot);
            if (invChildMonthYms[targetIdx] === null && inv?.sendDate) {
              const pd = parseSheetDate(inv.sendDate);
              if (pd) invChildMonthYms[targetIdx] = pd.getFullYear() * 12 + pd.getMonth();
            }
            continue;
          }
        }
        pendingInvoices.push(inv);
      }
      for (const inv of pendingInvoices) {
        const pd = inv?.sendDate ? parseSheetDate(inv.sendDate) : null;
        const invYm = pd ? pd.getFullYear() * 12 + pd.getMonth() : null;
        let targetIdx = -1;
        if (invYm !== null) {
          targetIdx = invChildMonthYms.findIndex((ym, idx) => ym === invYm && invChildUsedSlots[idx].size < 3);
        }
        if (targetIdx === -1) {
          targetIdx = invChildUsedSlots.findIndex(
            (set, idx) =>
              set.size === 0 &&
              (invYm === null || invChildMonthYms[idx] === null || invChildMonthYms[idx] === invYm)
          );
        }
        if (targetIdx === -1) {
          targetIdx = invChildUsedSlots.findIndex(
            (set, idx) =>
              set.size < 3 &&
              (invYm === null || invChildMonthYms[idx] === null || invChildMonthYms[idx] === invYm)
          );
        }
        if (targetIdx === -1) {
          targetIdx = childInvoices.length;
          childInvoices.push({});
          invChildMonthYms.push(invYm);
          invChildUsedSlots.push(new Set());
        }
        let assignedSlot = 1;
        for (let s = 1; s <= 3; s++) {
          if (!invChildUsedSlots[targetIdx].has(s)) {
            assignedSlot = s;
            break;
          }
        }
        childInvoices[targetIdx][assignedSlot] = inv;
        invChildUsedSlots[targetIdx].add(assignedSlot);
        if (invChildMonthYms[targetIdx] === null && invYm !== null) {
          invChildMonthYms[targetIdx] = invYm;
        }
      }
    }
  } else {
    validInvoices.forEach((inv, i) => {
      if (i < 3) parentInvoices[i + 1] = inv;
      else {
        const childIdx = Math.floor((i - 3) / 3);
        const slot = ((i - 3) % 3) + 1;
        if (!childInvoices[childIdx]) childInvoices[childIdx] = {};
        childInvoices[childIdx][slot] = inv;
      }
    });
  }

  if (isFixedRetainer && !shouldProvisionRetainerSchedule && childInvoices.length === 0 && validExpenses.length > 3 && parentInvoices[1]) {
    childInvoices[0] = { 1: parentInvoices[1] };
    delete parentInvoices[1];
  }

  const parentExpenses = {};
  const childExpenses = [];
  const isMultiRowFixedRetainer =
    isFixedRetainer &&
    (childInvoices.length > 0 || (isTargetConfirmed && existingChildCount > 0) || validExpenses.length > 3);

  if (shouldProvisionRetainerSchedule) {
    // Expenses migrated onto provisioned child rows
  } else if (isMultiRowFixedRetainer) {
    const baseChildCount = Math.max(childInvoices.length, existingChildCount, 1);
    const childMonthYms = [];
    const childSlotCounts = [];
    const inv1SendCol = cols.inv?.[0]?.sendDate ?? 43;
    for (let k = 0; k < baseChildCount; k++) {
      let rawInvDate = childInvoices[k]?.[1]?.sendDate || "";
      if (!rawInvDate && existingChildMixed[k]) rawInvDate = existingChildMixed[k][inv1SendCol] || "";
      const parsedInvDate = rawInvDate ? parseSheetDate(rawInvDate) : null;
      childMonthYms.push(parsedInvDate ? parsedInvDate.getFullYear() * 12 + parsedInvDate.getMonth() : null);
      childSlotCounts.push(0);
      childExpenses[k] = {};
    }
    for (const exp of validExpenses) {
      const parsedExpDate = exp.recDate ? parseSheetDate(exp.recDate) : null;
      const expYm = parsedExpDate ? parsedExpDate.getFullYear() * 12 + parsedExpDate.getMonth() : null;
      let targetChildIdx = -1;
      // Priority 0: honor explicit billing period offset so rolled-forward placeholder dates stay on their own period
      const explicitOff = Number(exp?.rowOffset);
      if (Number.isInteger(explicitOff) && explicitOff >= 1 && explicitOff <= childExpenses.length && childSlotCounts[explicitOff - 1] < 3) {
        targetChildIdx = explicitOff - 1;
      }
      if (targetChildIdx === -1 && expYm !== null) {
        targetChildIdx = childMonthYms.findIndex((ym, idx) => ym === expYm && childSlotCounts[idx] < 3);
      }
      if (targetChildIdx === -1 && expYm !== null) {
        let bestDist = Infinity;
        for (let idx = 0; idx < childMonthYms.length; idx++) {
          if (childSlotCounts[idx] >= 3 || childMonthYms[idx] === null) continue;
          const dist = Math.abs(childMonthYms[idx] - expYm);
          if (dist < bestDist) {
            bestDist = dist;
            targetChildIdx = idx;
          }
        }
      }
      if (targetChildIdx === -1) targetChildIdx = childSlotCounts.findIndex((cnt) => cnt < 3);
      if (targetChildIdx === -1) {
        targetChildIdx = childExpenses.length;
        childMonthYms.push(expYm);
        childSlotCounts.push(0);
        childExpenses[targetChildIdx] = {};
      }
      const slotNum = childSlotCounts[targetChildIdx] + 1;
      childExpenses[targetChildIdx][slotNum] = exp;
      childSlotCounts[targetChildIdx] = slotNum;
    }
  } else {
    validExpenses.forEach((exp, i) => {
      if (i < 3) parentExpenses[i + 1] = exp;
      else {
        const childIdx = Math.floor((i - 3) / 3);
        const slot = ((i - 3) % 3) + 1;
        if (!childExpenses[childIdx]) childExpenses[childIdx] = {};
        childExpenses[childIdx][slot] = exp;
      }
    });
  }

  const totalChildRowsNeeded = Math.max(childInvoices.length, childExpenses.length);

  // Check external links if editing existing job
  let extLinks = null;
  if (!isEffectiveNewTarget && sourceJob?.id) {
    extLinks = await getJobExternalSheetLinks({
      clientId: sbCtx.clientId,
      jobUuid: sourceJob.id,
      tabName: sheetName,
      rowNum: Number(sourceJob.sheet_row_num),
    }).catch(() => null);
    if (extLinks) {
      if ((extLinks.revenue || extLinks.directCosts) && incomingSplitStr.toLowerCase().startsWith("[split]")) {
        return {
          handled: true,
          statusCode: 400,
          success: false,
          error: "Remove external Google Sheet links before enabling an uneven revenue split.",
        };
      }
    }
  }

  // Pre-validate fixed-retainer start/end date schedule changes before any Postgres mutations
  if (willSyncPortalRetainerSchedule && !isSheetChange && sourceJob?.id) {
    const retSvc = await import("./relationalRetainersService.js");
    const preCheck = didPortalRetainerStartChange
      ? await retSvc.changeRetainerStartDateDirect({
        clientSheetId: sbCtx.clientSheetId || clientSheetId,
        masterSheetId: sbCtx.masterSheetId || masterSheetId || "",
        client: workingJob.client || "",
        jobName: workingJob.jobName || "",
        parentRowNum: Number(sourceJob.sheet_row_num) || null,
        newStartDate: nextStartStr,
        newEndDate: nextEndStr,
        noEndDate: Boolean(workingJob.noEndDate || isNoEndDateSentinel(nextEndStr)),
        newMonthlyAmount: nextRevNum > 0 ? nextRevNum : undefined,
        clientName: sbCtx.clientName,
        isAdmin: Boolean(isAdmin),
        jobUuid: sourceJob.id,
        retainerSeriesId: sourceJob.retainer_series_id || null,
        dryRun: true,
      })
      : await retSvc.changeRetainerEndDateDirect({
        clientSheetId: sbCtx.clientSheetId || clientSheetId,
        masterSheetId: sbCtx.masterSheetId || masterSheetId || "",
        client: workingJob.client || "",
        jobName: workingJob.jobName || "",
        parentRowNum: Number(sourceJob.sheet_row_num) || null,
        newEndDate: nextEndStr,
        noEndDate: Boolean(workingJob.noEndDate || isNoEndDateSentinel(nextEndStr)),
        previousEndDate: prevEndStr,
        clientName: sbCtx.clientName,
        isAdmin: Boolean(isAdmin),
        jobUuid: sourceJob.id,
        retainerSeriesId: sourceJob.retainer_series_id || null,
        dryRun: true,
      });
    if (preCheck && !preCheck.success) {
      return {
        handled: true,
        statusCode: 400,
        success: false,
        error: preCheck.error || "Failed to validate retainer schedule.",
      };
    }
  }

  // Allocate target row(s) on target tab (validate numeric row >= 2 before reusing)
  const existingValidSourceRow =
    sourceJob &&
      sourceJob.sheet_row_num !== null &&
      sourceJob.sheet_row_num !== undefined &&
      Number.isInteger(Number(sourceJob.sheet_row_num)) &&
      Number(sourceJob.sheet_row_num) >= 2
      ? Number(sourceJob.sheet_row_num)
      : null;
  let targetParentRow = !isSheetChange && existingValidSourceRow ? existingValidSourceRow : null;
  if (!targetParentRow) {
    const minTabRow = targetTabType === "pipeline" ? 6 : 2;
    if (isClientSheetBridgeOff(sbCtx)) {
      targetParentRow = minTabRow;
    } else {
      const allocated = await allocateSheetRowsAtomic(sbCtx, targetTabType, 1 + totalChildRowsNeeded, minTabRow, 500000);
      targetParentRow = allocated[0];
    }
  }

  const maxCols = Math.max(108, targetHeaderRow.length);
  const invBandEndIdx = isTargetConfirmed ? 62 : 60;

  let updatedParentRow = new Array(maxCols).fill("");
  if (sourceJob && existingParentMixed.length > 0) {
    for (let c = 0; c < maxCols; c++) {
      if (existingParentMixed[c] !== undefined) updatedParentRow[c] = existingParentMixed[c];
    }
    if (isSheetChange) {
      if (!isTargetConfirmed) {
        updatedParentRow[17] = "";
        for (const clrIdx of [46, 47, 53, 54, 60, 61]) updatedParentRow[clrIdx] = "";
      } else {
        updatedParentRow[39] = "";
        updatedParentRow[107] = "";
      }
      const oldRowNum = existingValidSourceRow || 2;
      const rewritten = rewriteRowFormulasToTargetRow(
        updatedParentRow.slice(0, 39),
        oldRowNum,
        targetParentRow,
        sheetName,
        isJobCosting,
        true,
        { isWave10V2 }
      );
      for (let c = 0; c < Math.min(39, rewritten.length); c++) updatedParentRow[c] = rewritten[c];
    }
  }

  const saveCommissionsEnabled = Boolean(tkiDirect?.key_info_extra?.commissions?.enabled);
  applyParentRowValuesDirect_(updatedParentRow, workingJob, cols, parentInvoices, parentExpenses, {
    isJobCosting,
    isWave10V2,
    dcCfg,
    sheetName,
    rowNum: targetParentRow,
    canEnterFormulas,
    commissionsEnabled: saveCommissionsEnabled,
  });

  if (extLinks) {
    if (extLinks.revenue && cols.revenue !== -1 && existingParentMixed[cols.revenue] !== undefined) {
      updatedParentRow[cols.revenue] = existingParentMixed[cols.revenue];
    }
    if (extLinks.directCosts && cols.directCosts !== -1 && existingParentMixed[cols.directCosts] !== undefined) {
      updatedParentRow[cols.directCosts] = existingParentMixed[cols.directCosts];
    }
    if (extLinks.directContractorCosts && cols.contractorCosts !== -1 && existingParentMixed[cols.contractorCosts] !== undefined) {
      updatedParentRow[cols.contractorCosts] = existingParentMixed[cols.contractorCosts];
    }
    if (extLinks.directPassthroughCosts && cols.externalCosts !== -1 && existingParentMixed[cols.externalCosts] !== undefined) {
      updatedParentRow[cols.externalCosts] = existingParentMixed[cols.externalCosts];
    }
  }

  if (didPortalRetainerStartChange) {
    if (cols.startDate !== -1 && existingParentMixed[cols.startDate] !== undefined) {
      updatedParentRow[cols.startDate] = existingParentMixed[cols.startDate];
    }
  }
  if (didPortalRetainerEndChange) {
    if (cols.endDate !== -1 && existingParentMixed[cols.endDate] !== undefined) {
      updatedParentRow[cols.endDate] = existingParentMixed[cols.endDate];
    }
  }

  // Sanitize parent bands verbatim per save-job.js
  const applyBandSanitize_ = (rowArr, rowIsParent) => {
    const aAm = sanitizeJobSlice(slicePad_(rowArr, 0, 39), { isJobCosting, isPrimaryRange: true, canEnterFormulas });
    for (let c = 0; c < 39; c++) rowArr[c] = aAm[c];
    if (rowIsParent) {
      const anVal = rowArr[39];
      rowArr[39] =
        (canEnterFormulas || (isJobCosting && sheetName === "Pipeline" && isJobCostingColJLikelihoodFormula(anVal))) &&
          typeof anVal === "string" &&
          /^\s*=/.test(anVal) &&
          !isDangerousFormulaStr_(anVal)
          ? anVal
          : sanitizeFormulaInput(anVal !== undefined ? anVal : "");
    } else {
      rowArr[39] = "";
    }
    const apInv = sanitizeJobSlice(slicePad_(rowArr, 41, invBandEndIdx), { canEnterFormulas, rangeKind: "invoices" });
    for (let c = 41; c < invBandEndIdx; c++) rowArr[c] = apInv[c - 41] ?? "";
    const bxCr = sanitizeJobSlice(slicePad_(rowArr, 75, 96), { canEnterFormulas, rangeKind: "expenses" });
    for (let c = 75; c < 96; c++) rowArr[c] = bxCr[c - 75] ?? "";
    return rowArr;
  };

  applyBandSanitize_(updatedParentRow, true);

  const mixedRows = [updatedParentRow];
  for (let k = 0; k < totalChildRowsNeeded; k++) {
    const childRowNum = targetParentRow + 1 + k;
    const baseChild = new Array(maxCols).fill("");
    if (existingChildMixed[k]) {
      for (let c = 0; c < maxCols; c++) {
        if (existingChildMixed[k][c] !== undefined) baseChild[c] = existingChildMixed[k][c];
      }
      if (isSheetChange && sourceJob) {
        if (!isTargetConfirmed) {
          baseChild[17] = "";
          for (const clrIdx of [46, 47, 53, 54, 60, 61]) baseChild[clrIdx] = "";
        }
        const oldChildNum = Number.isInteger(Number(sourceJob.sheet_row_num)) && Number(sourceJob.sheet_row_num) >= 2
          ? Number(sourceJob.sheet_row_num) + 1 + k
          : 2 + 1 + k;
        const rewritten = rewriteRowFormulasToTargetRow(baseChild.slice(0, 39), oldChildNum, childRowNum, sheetName, isJobCosting, false, { isWave10V2 });
        for (let c = 0; c < Math.min(39, rewritten.length); c++) baseChild[c] = rewritten[c];
      }
    }
    applyChildRowValuesDirect_(baseChild, workingJob, cols, childInvoices[k] || {}, childExpenses[k] || {}, {
      isJobCosting,
      sheetName,
      rowNum: childRowNum,
      canEnterFormulas,
      commissionsEnabled: saveCommissionsEnabled,
    });
    applyBandSanitize_(baseChild, false);
    mixedRows.push(baseChild);
  }

  const preservedExtraForSave = {
    ...(sourceJob?.extra_fields && typeof sourceJob.extra_fields === "object" ? sourceJob.extra_fields : {}),
  };
  if (isMatchEligible && effectiveMatchToBills) {
    preservedExtraForSave._matchContractorToBills = true;
  } else {
    delete preservedExtraForSave._matchContractorToBills;
  }
  if (pendingClosedMonthChoice) {
    delete preservedExtraForSave._pendingClosedMonthDateAlert;
  }

  // Capture pre-mutation Confirmed job booking snapshot
  const beforeBookingSnap =
    !isNewJobFlag && !isSheetChange && sourceJob?.id && String(sourceJob.tab_type || "").toLowerCase() === "confirmed"
      ? await captureJobBookingSnapshot(supabase, sbCtx.clientId, sourceJob.id, {
          tenantKeyInfo: tkiDirect || {},
          preloadedJob: sourceJob,
          preloadedPeriods: sourcePeriods,
        }).catch(() => null)
      : null;

  if (resolvedOptOut !== undefined) {
    preservedExtraForSave._jobCostingOptOut = resolvedOptOut;
    preservedExtraForSave.job_costing_opt_out = resolvedOptOut;
  }
  const persistRes = await persistSingleIsolatedJobGridDirect_({
    supabase,
    sbCtx,
    tabName: sheetName,
    realParentRowNum: targetParentRow,
    existingJob: !isSheetChange && sourceJob ? sourceJob : null,
    headerRow: targetHeaderRow,
    mixedRows,
    retainerSeriesId: !isSheetChange && sourceJob ? sourceJob.retainer_series_id : null,
    preservedNotesGrid: existingSourceNotesGrid,
    preservedExtraFields: preservedExtraForSave,
    tenantKeyInfo: tkiDirect,
    v10Schema,
    expenseMetaList: validExpenses,
    jobCostingOptOut: resolvedOptOut,
    addedMetaOverride,
    carryOverInvs: isSheetChange ? sourceInvs : [],
  });

  if (pendingClosedMonthChoice) {
    const { applyClosedMonthSpreadChoiceToSavedJob } = await import("./jobRecognitionScheduleService.js");
    closedMonthChoiceResult = await applyClosedMonthSpreadChoiceToSavedJob({
      supabase,
      clientId: sbCtx.clientId,
      clientName: sbCtx.clientName,
      savedJob: persistRes.savedJob,
      mode: pendingClosedMonthChoice.mode,
      impact: pendingClosedMonthChoice.impact,
      sessionUser: { email: userEmail, role: userRole, isAdmin: Boolean(isAdmin) },
    });
  } else if (incomingPhasingSchedule && !isRetainer && persistRes?.savedJob?.id) {
    const { saveJobRecognitionSchedule } = await import("./jobRecognitionScheduleService.js");
    savedPhasingResult = await saveJobRecognitionSchedule({
      sessionUser: effSessionUser,
      clientId: sbCtx.clientId,
      clientSheetId: sbCtx.clientSheetId,
      clientName: sbCtx.clientName,
      jobId: persistRes.savedJob.id,
      recognitionMode: String(incomingPhasingSchedule.recognitionMode || "straight_line").trim(),
      directCostPhasingMode: String(incomingPhasingSchedule.directCostPhasingMode || "follow_revenue").trim(),
      rows: Array.isArray(incomingPhasingSchedule.rows) ? incomingPhasingSchedule.rows.slice(0, 240) : [],
      unlockClosedMonths: Boolean(incomingPhasingSchedule.unlockClosedMonths),
      mode: String(incomingPhasingSchedule.mode || "save").trim(),
      skipClosedMonthLockForNewJob: Boolean(isEffectiveNewTarget),
      skipRecalcAndBridge: true,
    });
  } else if (!isNewJobFlag && !isSheetChange && sourceJob?.id && isTargetConfirmed && !isRetainer) {
    const { reconcileJobRecognitionScheduleOnJobMutation } = await import("./jobRecognitionScheduleService.js");
    await reconcileJobRecognitionScheduleOnJobMutation({
      supabase,
      clientId: sbCtx.clientId,
      clientName: sbCtx.clientName,
      prevJob: sourceJob,
      nextJob: persistRes.savedJob,
      tenantKeyInfo: tkiDirect,
      closedMonthSpreadMode: requestedClosedMonthMode,
      sessionUser: { email: userEmail, role: userRole, isAdmin: Boolean(isAdmin) },
    }).catch((err) => {
      console.warn("[relationalPortalJobsService] schedule reconcile warning:", err?.message || err);
    });
  }

  const savedJobId = persistRes.savedJob.id;
  const runDeferredSheetChangeCleanup_ = async (finalSeriesId = null) => {
    if (!isSheetChange || !sourceJob?.id) return;
    const oldSeriesId = sourceJob.retainer_series_id;
    if (wasConfirmed && !isTargetConfirmed) {
      const { captureJobBookingSnapshot: capSnap, reconcileJobBookingOnDelete: recDel } = await import("./bookingAdjustmentsService.js");
      const bTkiDel = tkiDirect || (await loadTenantKeyInfo(sbCtx.clientId, { supabase }).catch(() => ({})));
      const delSnap = await capSnap(supabase, sbCtx.clientId, sourceJob.id, {
        tenantKeyInfo: bTkiDel || {},
        preloadedJob: sourceJob,
        preloadedPeriods: sourcePeriods,
      }).catch(() => null);
      if (delSnap) {
        await recDel({
          supabase,
          sbCtx,
          beforeSnapshot: delSnap,
          tenantKeyInfo: bTkiDel || {},
          sessionUser: effSessionUser,
          sourceOrigin: "portal",
          bookingOptions,
        }).catch((bErr) => console.warn("[relationalPortalJobsService] unconfirm booking delete warning:", bErr?.message || bErr));
      }
    }
    await relinkPulseNotesJobIdDirect_(supabase, sbCtx, sourceJob.id, savedJobId);
    const { relinkCommissionsForJobTransition } = await import("./commissionsService.js");
    await relinkCommissionsForJobTransition({
      supabase,
      clientId: sbCtx.clientId,
      fromJobId: sourceJob.id,
      fromRetainerSeriesId: oldSeriesId || null,
      toJobId: savedJobId,
      toRetainerSeriesId: finalSeriesId || persistRes.savedJob?.retainer_series_id || null,
      toTabType: sheetName === "Pipeline" ? "pipeline" : "confirmed",
      clearRetainerSeriesIfAbsent: true,
    });
    await repointJobTransitionForeignKeys({
      supabase,
      clientId: sbCtx.clientId,
      fromJobId: sourceJob.id,
      toJobId: savedJobId,
      migrateBookings: wasConfirmed && isTargetConfirmed,
      migrateRecognitionSchedules: isTargetConfirmed,
    });
    const { error: delOldJobErr } = await supabase.from("pulse_jobs").delete().eq("id", sourceJob.id).eq("client_id", sbCtx.clientId);
    if (delOldJobErr) throw new Error(`Failed deleting moved source job (${sourceJob.id}): ${delOldJobErr.message}`);
    await cleanupOrphanFixedSeriesIfUnusedDirect_(supabase, sbCtx, oldSeriesId);
  };
  const rollbackNewSheetChangeJob_ = async () => {
    if (!isSheetChange || !savedJobId || savedJobId === sourceJob?.id) return;
        const { error: delRbErr } = await supabase.from("pulse_jobs").delete().eq("id", savedJobId).eq("client_id", sbCtx.clientId);
        if (delRbErr) console.warn("[relationalPortalJobsService] Rollback delete warning:", delRbErr.message);
  };
  if (isSheetChange && sourceJob?.id && !shouldProvisionRetainerSchedule) {
    try {
      await runDeferredSheetChangeCleanup_(persistRes.savedJob?.retainer_series_id || null);
    } catch (scErr) {
      await rollbackNewSheetChangeJob_().catch(() => {});
      throw scErr;
    }
  }

  let finalParentRow = Number(persistRes.savedJob.sheet_row_num || targetParentRow);
  let actualChildRows = Array.from({ length: totalChildRowsNeeded }, (_, idx) => finalParentRow + 1 + idx);
  let postScheduleInvoices = null;

  if (shouldProvisionRetainerSchedule) {
    const nonFormulaDateCell_ = (idx) => {
      if (idx === -1) return "";
      const v = String(updatedParentRow[idx] ?? "").trim();
      return v && !v.startsWith("=") ? v : "";
    };
    const resolvedProvEnd =
      workingJob.noEndDate || isNoEndDateSentinel(workingJob.endDate)
        ? NO_END_DATE_SHEET_VALUE
        : toSheetDateFormat(workingJob.endDate) ||
        nonFormulaDateCell_(cols.endDate) ||
        NO_END_DATE_SHEET_VALUE;
    const provRes = await provisionRetainerChildRowsDirect({
      clientSheetId: sbCtx.clientSheetId || clientSheetId,
      masterSheetId: sbCtx.masterSheetId || masterSheetId || "",
      clientName: sbCtx.clientName,
      jobUuid: savedJobId,
      parentRowNum: finalParentRow,
      client: workingJob.client || "",
      jobName: workingJob.jobName || "",
      monthlyRevenue:
        parseMoneyVal_(workingJob.revenue ?? workingJob.jobRevenue) ||
        persistRes.savedJob.revenue ||
        persistRes.savedJob.jc_job_revenue ||
        0,
      vat: workingJob.vat || "Yes",
      startDate: toSheetDateFormat(workingJob.startDate),
      endDate: resolvedProvEnd,
      invoiceFrequency: resolvedInvoiceFrequency,
      ...(workingJob.invoiceSendDay ? { invoiceSendDay: workingJob.invoiceSendDay } : (inherited?.invoiceSendDay ? { invoiceSendDay: inherited.invoiceSendDay } : {})),
      ...(inherited?.invoiceDaysToPay !== undefined ? { defaultDaysToPay: inherited.invoiceDaysToPay } : {}),
      initialInvoices: validInvoices,
      initialExpenses: validExpenses,
      skipCommit: true,
    });
    if (provRes?.handled && !provRes.success) {
      await rollbackNewSheetChangeJob_().catch(() => {});
      return {
        handled: true,
        statusCode: 400,
        success: false,
        error: "Failed to provision retainer schedule.",
      };
    }
    if (provRes?.handled && provRes.success && Number(provRes.childRowCount) > 0) {
      finalParentRow = Number(provRes.parentRowNum || finalParentRow);
      actualChildRows = Array.from({ length: Number(provRes.childRowCount) || 0 }, (_, idx) => finalParentRow + 1 + idx);
      let resolvedProvSeriesId = persistRes.savedJob?.retainer_series_id || null;
      if (isSheetChange) {
        const { data: postProvJob } = await supabase
          .from("pulse_jobs")
          .select("retainer_series_id")
          .eq("client_id", sbCtx.clientId)
          .eq("id", savedJobId)
          .maybeSingle();
        if (postProvJob?.retainer_series_id) resolvedProvSeriesId = postProvJob.retainer_series_id;
        try {
          await runDeferredSheetChangeCleanup_(resolvedProvSeriesId);
        } catch (scErr) {
          await rollbackNewSheetChangeJob_().catch(() => {});
          throw scErr;
        }
      }
      const provInvMeta = (validInvoices || [])
        .map((inv, idx) => ({
          rowOffset: Math.floor(idx / 3),
          slotIndex: idx % 3,
          invoiceRef: inv.ref || inv.invoice_ref || "",
          accountingInvoiceId: inv.accounting_invoice_id || null,
          accountingLineIds: extractJobInvoiceLineIds(inv),
        }))
        .filter((m) => m.invoiceRef && (m.accountingInvoiceId || m.accountingLineIds.length > 0));
      if (provInvMeta.length > 0) {
        const { applyMovedInvoiceSlotMetadataDirect } = await import("./invoiceLineAllocationsSchemaStatus.js");
        await applyMovedInvoiceSlotMetadataDirect(supabase, sbCtx.clientId, savedJobId, provInvMeta, []);
      }
      if (isSheetChange || totalChildRowsNeeded !== existingChildCount) {
        await repackClientBridgeLayoutMap(sbCtx, {
          tabNames: isSheetChange ? [expectedSourceTab, "Confirmed"] : ["Confirmed"],
          recompute: false,
          forceForOffBridge: true,
        });
      }
      await commitDirectRelationalProjectionToEngine_(sbCtx, isSheetChange ? [expectedSourceTab, "Confirmed"] : ["Confirmed"], {
        deferComparisonRecompute,
        ...(resolveStage2WriteMode_(sbCtx) === "pure_entity" ? { onlyCrossJobFormulas: true, editedJobId: savedJobId } : {}),
      });
    } else {
      if (isSheetChange && sourceJob?.id) {
        try {
          await runDeferredSheetChangeCleanup_(persistRes.savedJob?.retainer_series_id || null);
        } catch (scErr) {
          await rollbackNewSheetChangeJob_().catch(() => {});
          throw scErr;
        }
      }
      if (isSheetChange || totalChildRowsNeeded !== existingChildCount) {
        await repackClientBridgeLayoutMap(sbCtx, {
          tabNames: isSheetChange ? [expectedSourceTab, "Confirmed"] : ["Confirmed"],
          recompute: false,
          forceForOffBridge: true,
        });
      } else {
        await syncJobBridgeLayoutAfterDirectWrite(supabase, sbCtx, { tabName: "Confirmed", jobId: savedJobId, repackSlots: false });
      }
      await commitDirectRelationalProjectionToEngine_(sbCtx, isSheetChange ? [expectedSourceTab, "Confirmed"] : ["Confirmed"], {
        deferComparisonRecompute,
        ...(resolveStage2WriteMode_(sbCtx) === "pure_entity" ? { onlyCrossJobFormulas: true, editedJobId: savedJobId } : {}),
      });
    }
  } else if (willSyncPortalRetainerSchedule) {
    let portalScheduleRes = null;
    if (didPortalRetainerStartChange) {
      portalScheduleRes = await changeRetainerStartDateDirect({
        clientSheetId: sbCtx.clientSheetId || clientSheetId,
        masterSheetId: sbCtx.masterSheetId || masterSheetId || "",
        client: workingJob.client || "",
        jobName: workingJob.jobName || "",
        parentRowNum: finalParentRow,
        newStartDate: nextStartStr,
        newEndDate: nextEndStr,
        noEndDate: Boolean(workingJob.noEndDate || isNoEndDateSentinel(nextEndStr)),
        newMonthlyAmount: nextRevNum > 0 ? nextRevNum : undefined,
        clientName: sbCtx.clientName,
        isAdmin: Boolean(isAdmin),
        jobUuid: savedJobId,
        retainerSeriesId: persistRes.savedJob.retainer_series_id || null,
        skipBookingReconcile: true,
      });
    } else if (didPortalRetainerEndChange) {
      portalScheduleRes = await changeRetainerEndDateDirect({
        clientSheetId: sbCtx.clientSheetId || clientSheetId,
        masterSheetId: sbCtx.masterSheetId || masterSheetId || "",
        client: workingJob.client || "",
        jobName: workingJob.jobName || "",
        parentRowNum: finalParentRow,
        newEndDate: nextEndStr,
        noEndDate: Boolean(workingJob.noEndDate || isNoEndDateSentinel(nextEndStr)),
        previousEndDate: prevEndStr,
        clientName: sbCtx.clientName,
        isAdmin: Boolean(isAdmin),
        jobUuid: savedJobId,
        retainerSeriesId: persistRes.savedJob.retainer_series_id || null,
        skipBookingReconcile: true,
      });
    }
    if (portalScheduleRes && !portalScheduleRes.success) {
      return {
        handled: true,
        statusCode: 400,
        success: false,
        error: portalScheduleRes.error || "Failed to update retainer schedule.",
      };
    }
    if (portalScheduleRes?.parentRowNum) finalParentRow = Number(portalScheduleRes.parentRowNum);
    if (Array.isArray(portalScheduleRes?.trimmedRowNums) && portalScheduleRes.trimmedRowNums.length > 0) {
      const trimSet = new Set(portalScheduleRes.trimmedRowNums);
      actualChildRows = actualChildRows.filter((rn) => !trimSet.has(rn));
    }
    if (Array.isArray(portalScheduleRes?.addedChildRows) && portalScheduleRes.addedChildRows.length > 0) {
      actualChildRows = [...actualChildRows, ...portalScheduleRes.addedChildRows.map((cr) => cr.rowNum).filter(Boolean)];
    }
    if (isFixedRetainer) {
      const [freshJobRes, freshInvRes, freshExpRes] = await Promise.all([
        supabase.from("pulse_jobs").select("*").eq("id", savedJobId).eq("client_id", sbCtx.clientId).maybeSingle(),
        supabase.from("pulse_job_invoices").select("*").eq("job_id", savedJobId).eq("client_id", sbCtx.clientId),
        supabase.from("pulse_job_expenses").select("*").eq("job_id", savedJobId).eq("client_id", sbCtx.clientId),
      ]);
      if (freshJobRes?.data?.id) {
        await syncFixedRetainerPeriodsAndSeriesDirect_(supabase, sbCtx, {
          tabName: sheetName,
          job: freshJobRes.data,
          invoices: freshInvRes?.data || persistRes.persistedInvs || [],
          expenses: freshExpRes?.data || persistRes.persistedExps || [],
        });
      }
      if (Array.isArray(freshInvRes?.data)) {
        const sortedInvs = [...freshInvRes.data].sort(
          (a, b) => (Number(a.row_offset) || 0) - (Number(b.row_offset) || 0) || (Number(a.slot_index) || 0) - (Number(b.slot_index) || 0)
        );
        const schedParentRow = Number(freshJobRes?.data?.sheet_row_num || finalParentRow);
        postScheduleInvoices = sortedInvs.map((r, idx) => {
          const parsedSend = r.send_date ? parseSheetDate(r.send_date) : null;
          const sendDateYmd =
            parsedSend && !isNaN(parsedSend.getTime())
              ? `${parsedSend.getFullYear()}-${String(parsedSend.getMonth() + 1).padStart(2, "0")}-${String(parsedSend.getDate()).padStart(2, "0")}`
              : String(r.send_date || "").trim();
          const rowOff = Number(r.row_offset) || 0;
          return {
            num: idx + 1,
            ref: r.invoice_ref || "",
            amount: String(r.amount ?? ""),
            status: canonicalizeInvoiceStatus(r.status || ""),
            sendDate: sendDateYmd,
            days: String(r.days_to_pay ?? "30"),
            ofWhichRechgd: r.of_which_recharged ? String(r.of_which_recharged) : "",
            costMonth: r.cost_month || "",
            ...(rowOff > 0 ? { isChild: true, childRowNum: schedParentRow + rowOff } : { isChild: false, isParent: true }),
            invoiceUuid: r.id,
            accountingInvoiceId: r.accounting_invoice_id || null,
          };
        });
      }
      await import("./cacheService.js")
        .then(({ invalidatePmaClientCache }) =>
          invalidatePmaClientCache(
            sbCtx.clientSheetId || clientSheetId,
            sbCtx.masterSheetId || masterSheetId || null,
            ["jobs", "invoices", "outgoings", "retainers", "cash", "views"]
          )
        )
        .catch(() => {});
    }
  } else {
    if (isFixedRetainer) {
      await syncFixedRetainerPeriodsAndSeriesDirect_(supabase, sbCtx, {
        tabName: sheetName,
        job: persistRes.savedJob,
        invoices: persistRes.persistedInvs,
        expenses: persistRes.persistedExps,
      });
      if (didPortalRetainerDcChange && !willSyncPortalRetainerSchedule && !shouldProvisionRetainerSchedule) {
        try {
          const [{ runRebalanceAndNormalizeJobItems }, { data: perRows }] = await Promise.all([
            import("./domain/jobItemsDomainService.js"),
            supabase
              .from("pulse_retainer_periods")
              .select("*")
              .eq("client_id", sbCtx.clientId)
              .eq("job_id", savedJobId)
              .order("period_index", { ascending: true }),
          ]);
          const tolsForRebal = await getToleranceValues(null, sbCtx.masterSheetId || masterSheetId || clientSheetId, {
            clientName: sbCtx.clientName,
            clientId: sbCtx.clientId,
          }).catch(() => ({}));
          const existingExpRows = persistRes.persistedExps || [];
          const rebRes = runRebalanceAndNormalizeJobItems({
            tabName: sheetName,
            job: persistRes.savedJob,
            retainerPeriods: perRows || [],
            seriesRecord: null,
            invoices: persistRes.persistedInvs || [],
            expenses: existingExpRows,
            tolerances: tolsForRebal,
            normalizeKind: "expense",
            clientId: sbCtx.clientId,
            clientName: sbCtx.clientName,
          });
          const nextExps = rebRes?.expenses || existingExpRows;
          const nextIds = new Set(nextExps.map((e) => e.id).filter(Boolean));
          const exIds = new Set(existingExpRows.map((e) => e.id).filter(Boolean));
          const prevById = new Map(existingExpRows.filter((e) => e?.id).map((e) => [e.id, e]));
          const delIds = existingExpRows.filter((e) => e?.id && !nextIds.has(e.id)).map((e) => e.id);
          const toUpsert = nextExps.filter((e) => {
            if (!e?.id || !exIds.has(e.id)) return false;
            const prev = prevById.get(e.id);
            return (
              Number(prev?.amount) !== Number(e.amount) ||
              Number(prev?.row_offset) !== Number(e.row_offset) ||
              Number(prev?.slot_index) !== Number(e.slot_index) ||
              String(prev?.vat_applicable || "") !== String(e.vat_applicable || "") ||
              String(prev?.received_date || "") !== String(e.received_date || "") ||
              String(prev?.description || "") !== String(e.description || "")
            );
          });
          const toInsert = nextExps.filter((e) => !e?.id || !exIds.has(e.id));
          if (toUpsert.length > 0) {
            const { error: upExpErr } = await supabase.from("pulse_job_expenses").upsert(toUpsert, { onConflict: "id" });
            if (upExpErr) throw new Error(`Failed updating rebalanced fixed retainer expenses: ${upExpErr.message}`);
          }
          if (toInsert.length > 0) {
            const { error: insExpErr } = await supabase.from("pulse_job_expenses").insert(toInsert);
            if (insExpErr) throw new Error(`Failed inserting rebalanced fixed retainer expenses: ${insExpErr.message}`);
          }
          if (delIds.length > 0) {
            const { error: delExpErr } = await supabase.from("pulse_job_expenses").delete().eq("client_id", sbCtx.clientId).in("id", delIds);
            if (delExpErr) throw new Error(`Failed deleting obsolete rebalanced fixed retainer expenses: ${delExpErr.message}`);
          }
        } catch (rebErr) {
          throw rebErr;
        }
      }
    }
    if (isSheetChange || totalChildRowsNeeded !== existingChildCount) {
      await repackClientBridgeLayoutMap(sbCtx, {
        tabNames: isSheetChange ? [expectedSourceTab, sheetName] : [sheetName],
        recompute: false,
        forceForOffBridge: true,
      });
    } else {
      await syncJobBridgeLayoutAfterDirectWrite(supabase, sbCtx, { tabName: sheetName, jobId: savedJobId, repackSlots: false });
    }
    await commitDirectRelationalProjectionToEngine_(sbCtx, isSheetChange ? [expectedSourceTab, sheetName] : [sheetName], {
      deferComparisonRecompute,
      ...(resolveStage2WriteMode_(sbCtx) === "pure_entity" ? { onlyCrossJobFormulas: true, editedJobId: savedJobId } : {}),
    });
  }

  // Persist exclude_from_bookings (Admin/CM only) & initialize/reconcile Bookings ledger across ALL 3 branches
  if (canManageBookingExclusions && (job.excludeFromBookings !== undefined || job.excludeFromBookingsReason !== undefined)) {
    const baStatus = await checkBookingAdjustmentsSchemaStatus({ supabase }).catch(() => ({ jobColsReady: false }));
    const { data: exJobRow } = await supabase
      .from("pulse_jobs")
      .select("extra_fields")
      .eq("client_id", sbCtx.clientId)
      .eq("id", savedJobId)
      .maybeSingle();
    const exPatch = buildJobBookingsMetaDbPatch(
      {
        ...(job.excludeFromBookings !== undefined ? { excludeFromBookings: Boolean(job.excludeFromBookings) } : {}),
        ...(job.excludeFromBookingsReason !== undefined ? { excludeFromBookingsReason: String(job.excludeFromBookingsReason || "") } : {}),
      },
      { jobColsReady: baStatus.jobColsReady, existingExtraFields: exJobRow?.extra_fields || null }
    );
    const { error: exErr } = await supabase
      .from("pulse_jobs")
      .update(exPatch)
      .eq("client_id", sbCtx.clientId)
      .eq("id", savedJobId);
    if (exErr) console.warn("[relationalPortalJobsService] exclude_from_bookings update warning:", exErr.message);
  }
  if (isTargetConfirmed) {
    const bTki = tkiDirect || (await loadTenantKeyInfo(sbCtx.clientId, { supabase }).catch(() => ({})));
    if (isEffectiveNewTarget || isSheetChange || !beforeBookingSnap) {
      await initializeConfirmedJobBookingsBaseline({
        supabase,
        sbCtx,
        jobId: savedJobId,
        tenantKeyInfo: bTki || {},
      }).catch((bErr) => console.warn("[relationalPortalJobsService] booking baseline init warning:", bErr?.message || bErr));
    } else {
      await reconcileJobBookingAfterMutation({
        supabase,
        sbCtx,
        beforeSnapshot: beforeBookingSnap,
        afterJobId: savedJobId,
        tenantKeyInfo: bTki || {},
        sessionUser: effSessionUser,
        sourceOrigin: "portal",
        bookingOptions,
        skipCacheAndDirty: true,
      }).catch((bErr) => console.warn("[relationalPortalJobsService] booking delta reconcile warning:", bErr?.message || bErr));
    }
  }

  // Re-fetch authoritative sheet_row_num in case repack moved it
  const { data: postJobRow } = await supabase
    .from("pulse_jobs")
    .select("sheet_row_num, sheet_child_row_count")
    .eq("id", savedJobId)
    .eq("client_id", sbCtx.clientId)
    .maybeSingle();
  if (postJobRow?.sheet_row_num) {
    finalParentRow = Number(postJobRow.sheet_row_num);
    actualChildRows = Array.from({ length: Math.max(0, Number(postJobRow.sheet_child_row_count) || 0) }, (_, idx) => finalParentRow + 1 + idx);
  }

  // Relink Pulse notes asynchronously (matching save-job.js)
  const oldJobKey =
    !isNewJobFlag && sourceJob
      ? buildJobNoteKey({
        client: sourceJob.customer_name || workingJob.client,
        jobName: sourceJob.job_name || workingJob.jobName,
        projectCode: sourceJob.project_code || "",
        rowNumber: Number(sourceJob.sheet_row_num) > 0 ? Number(sourceJob.sheet_row_num) : sourceJob.id,
      })
      : "";
  const newJobKey = buildJobNoteKey({
    client: workingJob.client,
    jobName: workingJob.jobName,
    projectCode: workingJob.projectCode,
    rowNumber: Number(finalParentRow) > 0 ? finalParentRow : savedJobId,
  });
  relinkNotesForJobChange({
    clientName: sbCtx.clientName || workingJob.client || "",
    oldJobKey,
    newJobKey,
    newJobLabel: buildJobNoteLabel(workingJob),
    invoices: validInvoices,
    directExpenses: validExpenses,
  }).catch(() => { });

  if (saveStageOverrideTarget && !skipRecordStageOverride && sbCtx.clientId) {
    await recordCrmStageOverride({
      clientId: sbCtx.clientId,
      clientName: sbCtx.clientName,
      job: persistRes.savedJob || sourceJob,
      forcedStage: saveStageOverrideTarget,
      crmTool: saveCrmTool,
      userEmail,
      userRole,
      note: crmOverrideNote,
      supabase,
    }).catch(() => {});
  }
  if (saveFieldOverrideValues && !skipRecordFieldOverride && sbCtx.clientId) {
    await recordCrmFieldOverrides({
      clientId: sbCtx.clientId,
      clientName: sbCtx.clientName,
      job: persistRes.savedJob || sourceJob,
      tabName: sheetName,
      fieldValues: saveFieldOverrideValues,
      crmTool: saveCrmTool,
      userEmail,
      userRole,
      note: crmOverrideNote,
      supabase,
    }).catch(() => {});
  }

  return {
    handled: true,
    success: true,
    rowNumber: finalParentRow,
    jobUuid: savedJobId,
    sheetName,
    childRowNumbers: actualChildRows,
    ...(shouldProvisionRetainerSchedule
      ? {}
      : willSyncPortalRetainerSchedule
        ? (Array.isArray(postScheduleInvoices) ? { invoices: postScheduleInvoices } : {})
        : { invoices: validInvoices }),
    directExpenses: validExpenses,
    backgroundProvisioning: false,
    clientName: sbCtx.clientName,
    masterSheetId: sbCtx.masterSheetId,
    isNewJob: isEffectiveNewTarget,
    addedAt: addedMetaOverride?.at || persistRes.savedJob?.extra_fields?._addedMeta?.at || null,
    addedSource: addedMetaOverride?.source || persistRes.savedJob?.extra_fields?._addedMeta?.source || "",
    dateConfirmed: persistRes.savedJob?.date_confirmed || "",
    ...(savedPhasingResult
      ? {
          recognitionMode: savedPhasingResult.recognitionMode,
          directCostPhasingMode: savedPhasingResult.directCostPhasingMode,
          compiledSplitTagString: savedPhasingResult.compiled?.compiledSplitTagString ?? "",
        }
      : closedMonthChoiceResult
        ? {
            recognitionMode: closedMonthChoiceResult.recognitionMode,
            compiledSplitTagString: closedMonthChoiceResult.compiledSplitTagString,
          }
        : {}),
    didInvalidateCache: true,
  };
  });
}

// ============================================================================
// 2. PORTAL CONFIRM JOB DIRECT
// ============================================================================

export async function confirmPortalJobDirect({
  clientSheetId,
  clientName = "",
  pipelineRow = null,
  jobUuid = null,
  isAdmin = false,
  canOverrideCrm = false,
  crmOverride = false,
  crmOverrideNote = "",
  confirmFormulaOverride = false,
  userEmail = "",
  userRole = "",
  skipRecordStageOverride = false,
  skipCommit = false,
  deferComparisonRecompute = true,
}) {
  if (!clientSheetId) return { handled: false };
  const sbCtx = await resolveDirectWriteContext_({ spreadsheetId: clientSheetId, clientName });
  if (!isDirectRelationalWriteEnabled(sbCtx, "jobs")) return { handled: false };
  return await withDeferredClientCommit(sbCtx, async () => {
  const supabase = getSupabaseAdmin();
  let pipeJob = null;
  if (jobUuid) {
    const anchor = await resolveAuthoritativeJobAnchor({
      spreadsheetId: sbCtx.clientSheetId || clientSheetId,
      clientName: sbCtx.clientName,
      jobUuid,
      expectedTabName: "Pipeline",
      fallbackRowNum: pipelineRow,
    });
    if (anchor?.resolved && anchor.jobUuid) {
      const { data } = await supabase.from("pulse_jobs").select("*").eq("id", anchor.jobUuid).eq("client_id", sbCtx.clientId).maybeSingle();
      pipeJob = data;
    }
  }
  if (!pipeJob && pipelineRow) {
    const pNum = parseInt(pipelineRow, 10);
    if (Number.isInteger(pNum) && pNum >= 2) {
      const { data } = await supabase
        .from("pulse_jobs")
        .select("*")
        .eq("client_id", sbCtx.clientId)
        .eq("tab_type", "pipeline")
        .eq("sheet_row_num", pNum)
        .maybeSingle();
      pipeJob = data;
    }
  }
  if (!pipeJob?.id) {
    if (jobUuid) {
      return {
        handled: true,
        statusCode: 404,
        success: false,
        error: "Pipeline job could not be found. Please refresh and try again.",
      };
    }
    return { handled: false };
  }

  const isStage2Pure = resolveStage2WriteMode_(sbCtx) === "pure_entity";
  const [invRes, expRes, perRes, keyInfoRes, pipeGridRes, confGridRes, tkiDirect, v10Schema] = await Promise.all([
    supabase.from("pulse_job_invoices").select("*").eq("client_id", sbCtx.clientId).eq("job_id", pipeJob.id).order("slot_order", { ascending: true }),
    supabase.from("pulse_job_expenses").select("*").eq("client_id", sbCtx.clientId).eq("job_id", pipeJob.id).order("slot_order", { ascending: true }),
    supabase.from("pulse_retainer_periods").select("*").eq("client_id", sbCtx.clientId).eq("job_id", pipeJob.id).order("period_index", { ascending: true }),
    isStage2Pure ? Promise.resolve({ data: null }) : getLiveClientTabGrid_(sbCtx, "KeyInfo"),
    isStage2Pure ? Promise.resolve({ data: null }) : getLiveClientTabGrid_(sbCtx, "Pipeline"),
    isStage2Pure ? Promise.resolve({ data: null }) : getLiveClientTabGrid_(sbCtx, "Confirmed"),
    loadTenantKeyInfo(sbCtx.clientId, { supabase }).catch(() => null),
    checkDirectCostsV2SchemaStatus({ supabase }).catch(() => ({ jobsReady: false, jobExpensesReady: false })),
  ]);
  const isWave10V2 = isWave10DirectCostsV2Active(tkiDirect);

  let pipeHeaderRow = pipeGridRes?.data?.values_grid?.[0] || [];
  let confHeaderRow = confGridRes?.data?.values_grid?.[0] || [];
  const isJcHint =
    Boolean(pipeJob.is_job_costing) ||
    String(tkiDirect?.job_costing_style || "").trim().toLowerCase() === "jobcosting" ||
    Boolean(sbCtx?.metadata?.jobCosting) ||
    isJobCostingStyle({ headers: confHeaderRow }) ||
    isJobCostingStyle({ headers: pipeHeaderRow });
  const isPureRel = Boolean(
    isStage2Pure ||
    sbCtx?.phase8Mode === "pure_relational" ||
    sbCtx?.phase9CalcMode === "pure_relational" ||
    sbCtx?.gridStorageRetired
  );
  if (pipeHeaderRow.length === 0 && (isPureRel || confHeaderRow.length > 0)) {
    pipeHeaderRow = confHeaderRow.length > 0 ? confHeaderRow : buildCanonicalJobTabHeaderRow("Pipeline", { isJobCosting: isJcHint || isWave10V2, isWave10V2 });
  }
  if (confHeaderRow.length === 0) {
    confHeaderRow = isPureRel
      ? buildCanonicalJobTabHeaderRow("Confirmed", { isJobCosting: isJcHint || isWave10V2, isWave10V2 })
      : pipeHeaderRow;
  }
  const keyInfoGrid = keyInfoRes?.data?.values_grid || [];
  const pRow =
    pipeJob.sheet_row_num !== null &&
      pipeJob.sheet_row_num !== undefined &&
      Number.isInteger(Number(pipeJob.sheet_row_num)) &&
      Number(pipeJob.sheet_row_num) >= 2
      ? Number(pipeJob.sheet_row_num)
      : 2;
  const pipeInvs = invRes.data || [];
  const pipeExps = expRes.data || [];
  const pipePeriods = perRes.data || [];

  const pipeProj = projectPhase8ModelToTabGrid({
    tabName: "Pipeline",
    jobs: [{ ...pipeJob, sheet_row_num: 2 }],
    invoicesByJobId: new Map([[pipeJob.id, pipeInvs]]),
    expensesByJobId: new Map([[pipeJob.id, pipeExps]]),
    retainerPeriodsByJobId: new Map([[pipeJob.id, pipePeriods]]),
    bridgeLayoutByEntityKey: new Map(),
    baseValuesGrid: [pipeHeaderRow],
    baseFormulasGrid: [pipeHeaderRow],
    baseNotesGrid: {},
  });

  const maxCols = Math.max(108, pipeHeaderRow.length, confHeaderRow.length);
  const mergeProjRow_ = (r0) => {
    const vR = pipeProj.valuesGrid[r0] || [];
    const fR = pipeProj.formulasGrid[r0] || [];
    const out = new Array(maxCols).fill("");
    for (let c = 0; c < maxCols; c++) {
      const f = fR[c];
      out[c] = typeof f === "string" && f.startsWith("=") ? f : (vR[c] !== undefined ? vR[c] : "");
    }
    return out;
  };
  const parentData = mergeProjRow_(1);
  const parentValRow = pipeProj.valuesGrid[1] || [];
  const parentClient = String(parentValRow[0] ?? pipeJob.customer_name ?? "").trim();
  const parentJobName = String(parentValRow[1] ?? pipeJob.job_name ?? "").trim();
  const parentProjectCode = String(parentValRow[2] ?? pipeJob.project_code ?? "").trim();

  if (!parentClient && !parentJobName) {
    throw new Error(`Pipeline row ${pRow} does not contain client or job name`);
  }

  let crmOverrideUsed = false;
  let resolvedConfCrmTool = "None";
  const allowConfCrmOverride = Boolean(canOverrideCrm || isAdmin);
  if (parentProjectCode) {
    const { crmTool, crmDrives } = isStage2Pure
      ? {
          crmTool: String(tkiDirect?.crm_tool || "None").trim() || "None",
          crmDrives: String(tkiDirect?.crm_drives || "NA").trim() || "NA",
        }
      : readCrmConfigFromKeyInfoGrid_(keyInfoGrid);
    resolvedConfCrmTool = crmTool;
    if (hasActiveCrmIntegration(crmTool) && isCrmDrivenTab("pipeline", crmDrives)) {
      if (allowConfCrmOverride && crmOverride) {
        crmOverrideUsed = true;
      } else {
        return {
          handled: true,
          statusCode: 400,
          success: false,
          error: `Cannot manually promote a CRM pipeline deal. Please update the deal status directly in ${getCrmDisplayName(crmTool)}.`,
        };
      }
    }
  }

  const isJobCosting = Boolean(pipeJob.is_job_costing) || isJobCostingStyle({ headers: confHeaderRow });
  const isRetainer = String(parentValRow[35] || pipeJob.job_type || "").trim().toLowerCase().includes("retainer");
  let varRetMeta = null;
  if (isRetainer) {
    const tagMeta = parseVariableRetainerTag(parentValRow[30] || pipeJob.uneven_split);
    let linkedSeries = null;
    if (pipeJob.retainer_series_id) {
      const { data: sRow } = await supabase
        .from("pulse_retainer_series")
        .select("id, series_type, series_name, base_revenue, base_direct_costs, invoice_send_day, end_date, no_end_date") // coupled-select-ok: pre-0096 safe variable retainer tag metadata lookup
        .eq("client_id", sbCtx.clientId)
        .eq("id", pipeJob.retainer_series_id)
        .maybeSingle();
      linkedSeries = sRow || null;
    }
    if (linkedSeries && String(linkedSeries.series_type || "").toLowerCase() === "variable") {
      varRetMeta = {
        ...(tagMeta || {}),
        seriesName: linkedSeries.series_name || tagMeta?.seriesName || "",
        baseRev: Number(linkedSeries.base_revenue ?? tagMeta?.baseRev ?? 0),
        baseDC: Number(linkedSeries.base_direct_costs ?? tagMeta?.baseDC ?? 0),
        sendDay: Number(linkedSeries.invoice_send_day ?? tagMeta?.sendDay ?? 28),
        endDate: linkedSeries.end_date || tagMeta?.endDate || "31-Dec-2050",
        noEndDate: linkedSeries.no_end_date !== undefined ? Boolean(linkedSeries.no_end_date) : Boolean(tagMeta?.noEndDate),
      };
    } else if (!linkedSeries) {
      varRetMeta = tagMeta;
    }
  }

  const markPipelineCopiedHelper_ = async () => {
    const nextScalars = { ...(pipeJob.raw_scalars || {}), "107": "Yes" };
    const nextForms = { ...(pipeJob.custom_formulas || {}) };
    const nextSemForms = pipeJob.semantic_formulas && typeof pipeJob.semantic_formulas === "object" ? { ...pipeJob.semantic_formulas } : null;
    const patch = {
      copied_to_confirmed: "Yes",
      raw_scalars: nextScalars,
      custom_formulas: nextForms,
      likelihood_pct: 1,
      jc_likelihood_input: null,
    };
    nextScalars["39"] = 1;
    delete nextScalars["9"];
    delete nextForms["0:9"];
    delete nextForms["0:39"];
    if (nextSemForms) {
      delete nextSemForms.jc_likelihood_input;
      delete nextSemForms.likelihood_pct;
      delete nextSemForms.copied_to_confirmed;
      patch.semantic_formulas = nextSemForms;
    }
    const sp = splitEntityFormulasAndNotes({ entityType: "job", record: { ...pipeJob, ...patch }, tabName: "Pipeline" });
    patch.field_formulas = sp.fieldFormulas;
    patch.field_notes = sp.fieldNotes;
    const { error: pipeUpdErr } = await supabase.from("pulse_jobs").update(patch).eq("id", pipeJob.id).eq("client_id", sbCtx.clientId);
    if (pipeUpdErr) throw new Error(`Failed updating pipeline job (${pipeJob.id}): ${pipeUpdErr.message}`);
    await syncJobBridgeLayoutAfterDirectWrite(supabase, sbCtx, { tabName: "Pipeline", jobId: pipeJob.id, repackSlots: false });
  };

  // BRANCH 1: Variable Retainer -> create confirmed series + mark pipeline 100% + DD="Yes"
  if (varRetMeta) {
    const initialInvoices = [];
    for (const inv of pipeInvs) {
      const ref = String(inv.invoice_ref || "").trim();
      const st = String(inv.status || "").trim();
      if (!inv.is_placeholder && ref && !isPlaceholderInvoice(ref, st)) {
        initialInvoices.push({
          amount: inv.amount,
          ref,
          sendDate: inv.send_date,
          days: inv.days_to_pay,
          status: st,
          ofWhichRechgd: inv.of_which_recharged || 0,
          costMonth: inv.cost_month || "",
          ...(inv.accounting_invoice_id ? { accounting_invoice_id: inv.accounting_invoice_id } : {}),
          ...(Array.isArray(inv.accounting_line_ids) ? { accounting_line_ids: inv.accounting_line_ids } : {}),
          ...(inv.override_payment_date ? { override_payment_date: inv.override_payment_date } : {}),
          ...(inv.override_status ? { override_status: inv.override_status } : {}),
          ...(inv.payment_date_source ? { payment_date_source: inv.payment_date_source } : {}),
          ...(inv.terms_due_date ? { terms_due_date: inv.terms_due_date } : {}),
          ...(inv.predicted_payment_date ? { predicted_payment_date: inv.predicted_payment_date } : {}),
          ...(inv.field_notes?._paymentTiming ? { _paymentTiming: inv.field_notes._paymentTiming } : {}),
        });
      }
    }
    const initialExpenses = [];
    for (const exp of pipeExps) {
      const txId = String(exp.external_app_id || "").trim();
      const desc = String(exp.description || "").trim();
      const st = String(exp.status || "").trim();
      if (!exp.is_placeholder && (txId || desc) && !isPlaceholderExpense(txId, desc, st)) {
        initialExpenses.push({
          desc,
          amount: exp.amount,
          vat: exp.vat_applicable || "No",
          date: exp.received_date || "",
          daysToPay: exp.days_to_pay ?? 30,
          status: st,
          transactionId: txId,
          ...(exp.accounting_direct_cost_id ? { accounting_direct_cost_id: exp.accounting_direct_cost_id } : {}),
          ...(Array.isArray(exp.accounting_line_ids) ? { accounting_line_ids: exp.accounting_line_ids } : {}),
          ...(exp.override_payment_date ? { override_payment_date: exp.override_payment_date } : {}),
          ...(exp.override_status ? { override_status: exp.override_status } : {}),
          ...(exp.payment_date_source ? { payment_date_source: exp.payment_date_source } : {}),
          ...(exp.field_notes?._paymentTiming ? { _paymentTiming: exp.field_notes._paymentTiming } : {}),
        });
      }
    }
    const varRes = await createVariableRetainerSeriesDirect({
      clientSheetId: sbCtx.clientSheetId || clientSheetId,
      clientName: sbCtx.clientName,
      client: parentClient,
      jobName: varRetMeta.seriesName || parentJobName,
      projectCode: parentProjectCode,
      leadSource: String(parentValRow[4] || pipeJob.lead_source || "").trim(),
      productLine: String(parentValRow[36] || pipeJob.product_line || "").trim(),
      baseRevenue: varRetMeta.baseRev || parseMoneyVal_(parentValRow[32]),
      baseDirectCosts: varRetMeta.baseDC || parseMoneyVal_(parentValRow[33]),
      vat: String(parentValRow[34] || pipeJob.vat_applicable || "Yes").trim(),
      startDate: parentValRow[37] || parentValRow[5],
      endDate: varRetMeta.endDate || parentValRow[38] || parentValRow[6],
      noEndDate: varRetMeta.noEndDate,
      invoiceSendDay: varRetMeta.sendDay,
      initialInvoices,
      initialExpenses,
      setDateConf: true,
      preservedExtraFields: pipeJob.extra_fields || null,
      useJobCostingCols: isJobCosting,
      skipCommit: true,
      deferComparisonRecompute,
      addedSource: "promoted",
    });
    if (!varRes.success) {
      return {
        handled: true,
        statusCode: 400,
        success: false,
        error: varRes.error || "Failed to confirm variable retainer",
      };
    }
    const targetVarNoteJobId = varRes.targetActualJobId || varRes.createdJobIds?.[0] || null;
    const primaryVarJobId = varRes.createdJobIds?.[0] || targetVarNoteJobId;
    try {
      await markPipelineCopiedHelper_();
      if (primaryVarJobId) {
        if (pipeJob.exclude_from_bookings || pipeJob.exclude_from_bookings_reason) {
          const { checkBookingAdjustmentsSchemaStatus, buildJobBookingsMetaDbPatch } = await import("./bookingAdjustmentsSchemaStatus.js");
          const baStatus = await checkBookingAdjustmentsSchemaStatus({ supabase }).catch(() => ({ jobColsReady: false }));
          const { data: vJobRow } = await supabase
            .from("pulse_jobs")
            .select("extra_fields")
            .eq("client_id", sbCtx.clientId)
            .eq("id", primaryVarJobId)
            .maybeSingle();
          const exPatch = buildJobBookingsMetaDbPatch(
            {
              excludeFromBookings: Boolean(pipeJob.exclude_from_bookings),
              excludeFromBookingsReason: String(pipeJob.exclude_from_bookings_reason || ""),
            },
            { jobColsReady: baStatus.jobColsReady, existingExtraFields: vJobRow?.extra_fields || null }
          );
          const { error: vExErr } = await supabase
            .from("pulse_jobs")
            .update(exPatch)
            .eq("client_id", sbCtx.clientId)
            .eq("id", primaryVarJobId);
          if (vExErr) console.warn("[relationalPortalJobsService] Branch 1 exclude_from_bookings carry-over warning:", vExErr.message);
        }
        const { initializeConfirmedJobBookingsBaseline: initVarPromoBaseline } = await import("./bookingAdjustmentsService.js");
        const vTki = tkiDirect || (await loadTenantKeyInfo(sbCtx.clientId, { supabase }).catch(() => ({})));
        await initVarPromoBaseline({
          supabase,
          sbCtx,
          jobId: primaryVarJobId,
          tenantKeyInfo: vTki || {},
        }).catch((bErr) => console.warn("[relationalPortalJobsService] Branch 1 booking baseline init warning:", bErr?.message || bErr));
      }
      if (targetVarNoteJobId) {
        await relinkPulseNotesJobIdDirect_(supabase, sbCtx, pipeJob.id, targetVarNoteJobId);
        const { relinkCommissionsForJobTransition } = await import("./commissionsService.js");
        await relinkCommissionsForJobTransition({
          supabase,
          clientId: sbCtx.clientId,
          fromJobId: pipeJob.id,
          fromRetainerSeriesId: pipeJob.retainer_series_id || null,
          toJobId: targetVarNoteJobId,
          toRetainerSeriesId: varRes.seriesId || null,
          toTabType: "confirmed",
          clearRetainerSeriesIfAbsent: true,
        });
      }
    } catch (promoErr) {
      if (Array.isArray(varRes.createdJobIds) && varRes.createdJobIds.length > 0) {
        const { error: rbErr } = await supabase.from("pulse_jobs").delete().in("id", varRes.createdJobIds).eq("client_id", sbCtx.clientId);
        if (rbErr) console.warn("[relationalPortalJobsService] Rollback createdJobIds warning:", rbErr.message);
      }
      if (varRes.seriesId) {
        await cleanupOrphanFixedSeriesIfUnusedDirect_(supabase, sbCtx, varRes.seriesId).catch(() => {});
      }
      throw promoErr;
    }
    if (!skipCommit) {
      await commitDirectRelationalProjectionToEngine_(sbCtx, ["Pipeline", "Confirmed"], { deferComparisonRecompute });
    }
    await relinkNotesForJobChange({
      clientName: sbCtx.clientName || parentClient || "",
      oldJobKey: buildJobNoteKey({ client: parentClient, jobName: parentJobName, projectCode: parentProjectCode, rowNumber: pRow }),
      newJobKey: buildJobNoteKey({
        client: parentClient,
        jobName: varRetMeta.seriesName || parentJobName,
        projectCode: parentProjectCode,
        rowNumber: varRes.firstRowNum || pRow,
      }),
      newJobLabel: buildJobNoteLabel({ client: parentClient, jobName: varRetMeta.seriesName || parentJobName }),
    }).catch((err) => {
      console.warn("[relationalPortalJobsService] relinkNotesForJobChange warning:", err?.message || err);
    });
    if (crmOverrideUsed && !skipRecordStageOverride && sbCtx.clientId) {
      await recordCrmStageOverride({
        clientId: sbCtx.clientId,
        clientName: sbCtx.clientName,
        job: pipeJob,
        forcedStage: "confirmed",
        crmTool: resolvedConfCrmTool,
        userEmail,
        userRole,
        note: crmOverrideNote,
        supabase,
      }).catch(() => {});
    }
    return {
      handled: true,
      success: true,
      confirmedRow: varRes.firstRowNum,
      confirmedJobUuid: varRes.createdJobIds?.[0] || null,
      childRows: [],
      isVariableRetainer: true,
      backgroundProvisioning: false,
      message: "Successfully confirmed variable retainer",
      clientName: sbCtx.clientName,
      masterSheetId: sbCtx.masterSheetId,
      parentClient,
      parentJobName,
      pipelineRow: pRow,
      ...(crmOverrideUsed ? { crmOverrideUsed: true } : {}),
    };
  }

  // BRANCHES 2 & 3: Fixed Retainer or Project copy from Pipeline -> Confirmed
  const childCount = Math.max(
    0,
    Number(pipeJob.sheet_child_row_count) || 0,
    Math.max(0, (pipeProj.valuesGrid?.length || 2) - 2)
  );
  const childRowsData = [];
  for (let off = 1; off <= childCount; off++) {
    childRowsData.push(mergeProjRow_(1 + off));
  }
  const shouldProvisionRetainer = isRetainer && pipePeriods.length === 0;
  if (shouldProvisionRetainer && childRowsData.length > 0) {
    childRowsData.length = 0;
  }
  let targetParentRow = 2;
  if (!isClientSheetBridgeOff(sbCtx)) {
    const allocated = await allocateSheetRowsAtomic(sbCtx, "confirmed", 1 + childRowsData.length, 2, 500000);
    targetParentRow = allocated[0];
  }

  let parentA_AM = parentData.slice(0, 39);
  while (parentA_AM.length < 39) parentA_AM.push("");
  parentA_AM = rewriteRowFormulasToTargetRow(parentA_AM, pRow, targetParentRow, "Confirmed", isJobCosting, true, { isWave10V2 }).slice(0, 39);

  const now = new Date();
  const months = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"];
  parentA_AM[3] = `${now.getDate()}-${months[now.getMonth()]}-${String(now.getFullYear()).slice(-2)}`;
  if (isRetainer) {
    if (isJobCosting && String(parentA_AM[38] || "").startsWith("=")) {
      if (!String(parentA_AM[6] || "").trim() || isNoEndDateSentinel(parentA_AM[6])) parentA_AM[6] = NO_END_DATE_SHEET_VALUE;
    } else if (!String(parentA_AM[38] || "").trim() || isNoEndDateSentinel(parentA_AM[38])) {
      parentA_AM[38] = NO_END_DATE_SHEET_VALUE;
    }
  }
  parentA_AM = sanitizeJobSlice(parentA_AM, { isJobCosting, isPrimaryRange: true });

  const initialRetainerInvoices = [];
  const initialRetainerExpenses = [];
  let hasQuarterlyPlaceholderOnPipe = false;
  if (shouldProvisionRetainer) {
    for (const inv of pipeInvs) {
      const ref = String(inv.invoice_ref || "").trim();
      const st = String(inv.status || "").trim();
      if (/^PLACE-INV-QTR/i.test(ref)) {
        hasQuarterlyPlaceholderOnPipe = true;
      }
      if (!inv.is_placeholder && ref && !isPlaceholderInvoice(ref, st)) {
        initialRetainerInvoices.push({
          amount: inv.amount,
          ref,
          sendDate: inv.send_date,
          days: inv.days_to_pay,
          status: st,
          ofWhichRechgd: inv.of_which_recharged,
          costMonth: inv.cost_month,
          accounting_invoice_id: inv.accounting_invoice_id || null,
          accounting_line_ids: extractJobInvoiceLineIds(inv),
          field_notes: inv.field_notes && typeof inv.field_notes === "object" ? inv.field_notes : undefined,
        });
      }
    }
    const { data: pipeExps, error: pipeExpsErr } = await supabase
      .from("pulse_job_expenses")
      .select(v10Schema?.jobExpensesReady
        ? "description, amount, vat_applicable, received_date, days_to_pay, status, external_app_id, row_offset, is_placeholder, cost_category, field_notes"
        : "description, amount, vat_applicable, received_date, days_to_pay, status, external_app_id, row_offset, is_placeholder, field_notes")
      .eq("client_id", sbCtx.clientId)
      .eq("job_id", pipeJob.id)
      .gte("row_offset", 1)
      .order("id", { ascending: true })
      .range(0, 999);
    if (pipeExpsErr) throw new Error(`Failed loading pipeline retainer expenses: ${pipeExpsErr.message}`);
    for (const exp of pipeExps || []) {
      if (exp?.is_placeholder) continue;
      if (!exp.description && !exp.external_app_id && !(Math.abs(Number(exp.amount) || 0) > 0.005)) continue;
      initialRetainerExpenses.push({
        desc: exp.description || "",
        description: exp.description || "",
        amount: exp.amount || 0,
        vat: exp.vat_applicable || "Yes",
        recDate: exp.received_date || "",
        daysToPay: exp.days_to_pay ?? 30,
        status: exp.status || "",
        appId: exp.external_app_id || "",
        ...(exp.cost_category ? { cost_category: exp.cost_category } : {}),
        ...(exp.field_notes && typeof exp.field_notes === "object" ? { field_notes: exp.field_notes } : {}),
      });
    }
  }

  const parentMixed = new Array(maxCols).fill("");
  for (let c = 0; c < 39; c++) parentMixed[c] = parentA_AM[c] ?? "";
  parentMixed[39] = "";
  const parentAP_BJ = sanitizeJobSlice(shouldProvisionRetainer ? new Array(21).fill("") : parentData.slice(41, 62));
  while (parentAP_BJ.length < 21) parentAP_BJ.push("");
  for (let c = 41; c < 62; c++) parentMixed[c] = parentAP_BJ[c - 41] ?? "";
  const parentBX_CR = sanitizeJobSlice(parentData.slice(75, 96));
  while (parentBX_CR.length < 21) parentBX_CR.push("");
  for (let c = 75; c < 96; c++) parentMixed[c] = parentBX_CR[c - 75] ?? "";

  const mixedRows = [parentMixed];
  for (let i = 0; i < childRowsData.length; i++) {
    const targetChildRow = targetParentRow + 1 + i;
    const childData = childRowsData[i];
    let childA_AM = childData.slice(0, 39);
    while (childA_AM.length < 39) childA_AM.push("");
    childA_AM[0] = parentClient;
    childA_AM[1] = parentJobName;
    childA_AM[3] = "";
    if (isJobCosting) {
      for (const c of [5, 6, 7, 8, 9, 11, 15, 16, 17, 18, 19, 21, 22, 23, 25, 26, 27, 28, 29, 31]) childA_AM[c] = "";
      childA_AM = rewriteRowFormulasToTargetRow(childA_AM, pRow + 1 + i, targetChildRow, "Confirmed", isJobCosting, false, { isWave10V2 }).slice(0, 39);
    } else {
      childA_AM[32] = "";
      childA_AM[33] = "";
    }
    childA_AM = sanitizeJobSlice(childA_AM, { isJobCosting, isPrimaryRange: true });

    const childMixed = new Array(maxCols).fill("");
    for (let c = 0; c < 39; c++) childMixed[c] = childA_AM[c] ?? "";
    childMixed[39] = "";
    const childAP_BJ = sanitizeJobSlice(childData.slice(41, 62));
    while (childAP_BJ.length < 21) childAP_BJ.push("");
    for (let c = 41; c < 62; c++) childMixed[c] = childAP_BJ[c - 41] ?? "";
    const childBX_CR = sanitizeJobSlice(childData.slice(75, 96));
    while (childBX_CR.length < 21) childBX_CR.push("");
    for (let c = 75; c < 96; c++) childMixed[c] = childBX_CR[c - 75] ?? "";
    mixedRows.push(childMixed);
  }

  const persistConf = await persistSingleIsolatedJobGridDirect_({
    supabase,
    sbCtx,
    tabName: "Confirmed",
    realParentRowNum: targetParentRow,
    existingJob: null,
    headerRow: confHeaderRow,
    mixedRows,
    preservedNotesGrid: pipeProj?.notesGrid && typeof pipeProj.notesGrid === "object" ? pipeProj.notesGrid : {},
    preservedExtraFields: pipeJob.extra_fields || null,
    addedMetaOverride: buildJobAddedMeta("promoted"),
    carryOverInvs: pipeInvs,
    tenantKeyInfo: tkiDirect,
    v10Schema,
    expenseMetaList: pipeExps,
    jobCostingOptOut: isWave10V2 ? readJobCostingOptOut(pipeJob) : undefined,
  });

  let finalParentRow = Number(persistConf.savedJob.sheet_row_num || targetParentRow);
  let confirmedChildRows = Array.from({ length: childRowsData.length }, (_, idx) => finalParentRow + 1 + idx);

  let confirmedSeriesId = persistConf.savedJob.retainer_series_id || null;
  if (shouldProvisionRetainer) {
    const provRes = await provisionRetainerChildRowsDirect({
      clientSheetId: sbCtx.clientSheetId || clientSheetId,
      masterSheetId: sbCtx.masterSheetId || "",
      clientName: sbCtx.clientName,
      jobUuid: persistConf.savedJob.id,
      parentRowNum: finalParentRow,
      client: parentClient,
      jobName: parentJobName,
      monthlyRevenue:
        persistConf.savedJob.revenue ||
        persistConf.savedJob.jc_job_revenue ||
        parseMoneyVal_(parentValRow[32]) ||
        parseMoneyVal_(parentValRow[8]) ||
        0,
      vat: parentValRow[34] || "No",
      startDate: persistConf.savedJob.start_date || toSheetDateFormat(parentValRow[37] || parentValRow[5]),
      endDate:
        persistConf.savedJob.no_end_date
          ? NO_END_DATE_SHEET_VALUE
          : persistConf.savedJob.end_date || NO_END_DATE_SHEET_VALUE,
      invoiceFrequency: hasQuarterlyPlaceholderOnPipe ? "quarterly" : "monthly",
      initialInvoices: initialRetainerInvoices,
      ...(initialRetainerExpenses.length > 0 ? { initialExpenses: initialRetainerExpenses } : {}),
      preserveParentPlaceholderExpenses: true,
      skipCommit: true,
    });
    if (provRes?.handled && !provRes.success) {
      const { error: rbErr } = await supabase.from("pulse_jobs").delete().eq("id", persistConf.savedJob.id).eq("client_id", sbCtx.clientId);
      if (rbErr) console.warn("[relationalPortalJobsService] Rollback persistConf warning:", rbErr.message);
      if (confirmedSeriesId) {
        await cleanupOrphanFixedSeriesIfUnusedDirect_(supabase, sbCtx, confirmedSeriesId).catch(() => {});
      }
      return {
        handled: true,
        statusCode: 400,
        success: false,
        error: "Failed to provision retainer child rows",
      };
    }
    if (provRes?.handled && provRes.success) {
      finalParentRow = Number(provRes.parentRowNum || finalParentRow);
      confirmedChildRows = Array.from({ length: Number(provRes.childRowCount) || 0 }, (_, idx) => finalParentRow + 1 + idx);
      const provInvMeta = initialRetainerInvoices
        .map((inv, idx) => ({
          rowOffset: Math.floor(idx / 3),
          slotIndex: idx % 3,
          invoiceRef: inv.ref,
          accountingInvoiceId: inv.accounting_invoice_id || null,
          accountingLineIds: Array.isArray(inv.accounting_line_ids) ? inv.accounting_line_ids : [],
        }))
        .filter((m) => m.invoiceRef && (m.accountingInvoiceId || m.accountingLineIds.length > 0));
      if (provInvMeta.length > 0) {
        const { applyMovedInvoiceSlotMetadataDirect } = await import("./invoiceLineAllocationsSchemaStatus.js");
        await applyMovedInvoiceSlotMetadataDirect(supabase, sbCtx.clientId, persistConf.savedJob.id, provInvMeta, []);
      }
    }
    await repackClientBridgeLayoutMap(sbCtx, { tabNames: ["Confirmed"], recompute: false, forceForOffBridge: true });
  } else {
    if (isRetainer) {
      const fixSerSync = await syncFixedRetainerPeriodsAndSeriesDirect_(supabase, sbCtx, {
        tabName: "Confirmed",
        job: persistConf.savedJob,
        invoices: persistConf.persistedInvs,
        expenses: persistConf.persistedExps,
      });
      if (fixSerSync?.seriesId) confirmedSeriesId = fixSerSync.seriesId;
    }
    await repackClientBridgeLayoutMap(sbCtx, { tabNames: ["Confirmed"], recompute: false, forceForOffBridge: true });
  }

  // Re-read authoritative parent row & retainer_series_id after repack before relinking commissions and recomputing
  const { data: postConfJob } = await supabase
    .from("pulse_jobs")
    .select("sheet_row_num, sheet_child_row_count, retainer_series_id")
    .eq("id", persistConf.savedJob.id)
    .eq("client_id", sbCtx.clientId)
    .maybeSingle();
  if (postConfJob?.sheet_row_num) {
    finalParentRow = Number(postConfJob.sheet_row_num);
    confirmedChildRows = Array.from({ length: Math.max(0, Number(postConfJob.sheet_child_row_count) || 0) }, (_, idx) => finalParentRow + 1 + idx);
  }
  if (postConfJob?.retainer_series_id) {
    confirmedSeriesId = postConfJob.retainer_series_id;
  }
  try {
    if (isRetainer && confirmedSeriesId && persistConf.savedJob?.id) {
      const { syncConfirmedRetainerLifecycleAfterPromotion } = await import("./unifiedRetainerService.js");
      await syncConfirmedRetainerLifecycleAfterPromotion({
        supabase,
        sbCtx,
        pipelineJob: pipeJob,
        confirmedJobId: persistConf.savedJob.id,
        confirmedSeriesId,
        sessionUser: userEmail ? { email: userEmail, role: userRole, isAdmin } : null,
      });
    }
    const { initializeConfirmedJobBookingsBaseline: initPromoBaseline } = await import("./bookingAdjustmentsService.js");
    const {
      checkBookingAdjustmentsSchemaStatus: checkPromoBaStatus,
      buildJobBookingsMetaDbPatch: buildPromoBaPatch,
      extractJobBookingsMeta: extractPromoBaMeta,
    } = await import("./bookingAdjustmentsSchemaStatus.js");
    const pipeBookingsMeta = extractPromoBaMeta(pipeJob);
    if (pipeBookingsMeta.excludeFromBookings || pipeBookingsMeta.excludeFromBookingsReason) {
      const promoBaStatus = await checkPromoBaStatus({ supabase }).catch(() => ({ jobColsReady: false }));
      const promoExPatch = buildPromoBaPatch(
        {
          excludeFromBookings: pipeBookingsMeta.excludeFromBookings,
          excludeFromBookingsReason: pipeBookingsMeta.excludeFromBookingsReason,
        },
        { jobColsReady: promoBaStatus.jobColsReady, existingExtraFields: persistConf.savedJob?.extra_fields || pipeJob.extra_fields || null }
      );
      const { error: promoExErr } = await supabase
        .from("pulse_jobs")
        .update(promoExPatch)
        .eq("client_id", sbCtx.clientId)
        .eq("id", persistConf.savedJob.id);
      if (promoExErr) {
        console.warn("[relationalPortalJobsService] promo exclude_from_bookings copy warning:", promoExErr.message);
      }
    }
    const promoTki = tkiDirect || (await loadTenantKeyInfo(sbCtx.clientId, { supabase }).catch(() => ({})));
    await initPromoBaseline({
      supabase,
      sbCtx,
      jobId: persistConf.savedJob.id,
      tenantKeyInfo: promoTki || {},
    }).catch(() => {});

    await markPipelineCopiedHelper_();
    await relinkPulseNotesJobIdDirect_(supabase, sbCtx, pipeJob.id, persistConf.savedJob.id);
    {
      const { relinkCommissionsForJobTransition } = await import("./commissionsService.js");
      await relinkCommissionsForJobTransition({
        supabase,
        clientId: sbCtx.clientId,
        fromJobId: pipeJob.id,
        fromRetainerSeriesId: pipeJob.retainer_series_id || null,
        toJobId: persistConf.savedJob.id,
        toRetainerSeriesId: confirmedSeriesId || null,
        toTabType: "confirmed",
        clearRetainerSeriesIfAbsent: true,
      });
    }
  } catch (promoPostErr) {
    const { error: rbErr } = await supabase.from("pulse_jobs").delete().eq("id", persistConf.savedJob.id).eq("client_id", sbCtx.clientId);
    if (rbErr) console.warn("[relationalPortalJobsService] Rollback promoPostErr warning:", rbErr.message);
    if (confirmedSeriesId) {
      await cleanupOrphanFixedSeriesIfUnusedDirect_(supabase, sbCtx, confirmedSeriesId).catch(() => {});
    }
    throw promoPostErr;
  }
  if (!skipCommit) {
    await commitDirectRelationalProjectionToEngine_(sbCtx, ["Pipeline", "Confirmed"], { deferComparisonRecompute });
  }
  await relinkNotesForJobChange({
    clientName: sbCtx.clientName || parentClient || "",
    oldJobKey: buildJobNoteKey({ client: parentClient, jobName: parentJobName, projectCode: parentProjectCode, rowNumber: pRow }),
    newJobKey: buildJobNoteKey({ client: parentClient, jobName: parentJobName, projectCode: parentProjectCode, rowNumber: finalParentRow }),
    newJobLabel: buildJobNoteLabel({ client: parentClient, jobName: parentJobName }),
  }).catch((err) => {
    console.warn("[relationalPortalJobsService] relinkNotesForJobChange warning:", err?.message || err);
  });

  if (crmOverrideUsed && !skipRecordStageOverride && sbCtx.clientId) {
    await recordCrmStageOverride({
      clientId: sbCtx.clientId,
      clientName: sbCtx.clientName,
      job: { ...pipeJob, id: persistConf.savedJob.id },
      forcedStage: "confirmed",
      crmTool: resolvedConfCrmTool,
      userEmail,
      userRole,
      note: crmOverrideNote,
      supabase,
    }).catch(() => {});
  }

  return {
    handled: true,
    success: true,
    confirmedRow: finalParentRow,
    confirmedJobUuid: persistConf.savedJob.id,
    childRows: confirmedChildRows,
    backgroundProvisioning: false,
    message: "Successfully confirmed job",
    clientName: sbCtx.clientName,
    masterSheetId: sbCtx.masterSheetId,
    parentClient,
    parentJobName,
    pipelineRow: pRow,
    ...(crmOverrideUsed ? { crmOverrideUsed: true } : {}),
  };
  });
}

// ============================================================================
// 3. PORTAL UNCONFIRM JOB DIRECT
// ============================================================================

export async function unconfirmPortalJobDirect({
  clientSheetId,
  clientName = "",
  confirmedRow = null,
  jobUuid = null,
  likelihood = undefined,
  isAdmin = false,
  canOverrideCrm = false,
  crmOverride = false,
  crmOverrideNote = "",
  confirmFormulaOverride = false,
  userEmail = "",
  userRole = "",
  skipRecordStageOverride = false,
  deferComparisonRecompute = true,
}) {
  if (!clientSheetId) return { handled: false };
  const sbCtx = await resolveDirectWriteContext_({ spreadsheetId: clientSheetId, clientName });
  if (!isDirectRelationalWriteEnabled(sbCtx, "jobs")) return { handled: false };
  return await withDeferredClientCommit(sbCtx, async () => {
  const supabase = getSupabaseAdmin();
  let confJob = null;
  if (jobUuid) {
    const anchor = await resolveAuthoritativeJobAnchor({
      spreadsheetId: sbCtx.clientSheetId || clientSheetId,
      clientName: sbCtx.clientName,
      jobUuid,
      expectedTabName: "Confirmed",
      fallbackRowNum: confirmedRow,
    });
    if (anchor?.resolved && anchor.jobUuid) {
      const { data } = await supabase.from("pulse_jobs").select("*").eq("id", anchor.jobUuid).eq("client_id", sbCtx.clientId).maybeSingle();
      confJob = data;
    }
  }
  if (!confJob && confirmedRow) {
    const cNum = parseInt(confirmedRow, 10);
    if (Number.isInteger(cNum) && cNum >= 2) {
      const { data } = await supabase
        .from("pulse_jobs")
        .select("*")
        .eq("client_id", sbCtx.clientId)
        .eq("tab_type", "confirmed")
        .eq("sheet_row_num", cNum)
        .maybeSingle();
      confJob = data;
    }
  }
  if (!confJob?.id) {
    if (jobUuid) {
      return {
        handled: true,
        statusCode: 404,
        success: false,
        error: "Confirmed job could not be found. Please refresh and try again.",
      };
    }
    return { handled: false };
  }

  const isStage2Pure = resolveStage2WriteMode_(sbCtx) === "pure_entity";
  const [invRes, expRes, perRes, keyInfoRes, confGridRes, pipeGridRes, allPipeJobs, tkiDirect, v10Schema] = await Promise.all([
    supabase.from("pulse_job_invoices").select("*").eq("client_id", sbCtx.clientId).eq("job_id", confJob.id).order("slot_order", { ascending: true }),
    supabase.from("pulse_job_expenses").select("*").eq("client_id", sbCtx.clientId).eq("job_id", confJob.id).order("slot_order", { ascending: true }),
    supabase.from("pulse_retainer_periods").select("*").eq("client_id", sbCtx.clientId).eq("job_id", confJob.id).order("period_index", { ascending: true }),
    isStage2Pure ? Promise.resolve({ data: null }) : getLiveClientTabGrid_(sbCtx, "KeyInfo"),
    isStage2Pure ? Promise.resolve({ data: null }) : getLiveClientTabGrid_(sbCtx, "Confirmed"),
    isStage2Pure ? Promise.resolve({ data: null }) : getLiveClientTabGrid_(sbCtx, "Pipeline"),
    (async () => {
      const rows = [];
      for (let from = 0; ; from += 1000) {
        const { data, error } = await supabase
          .from("pulse_jobs")
          .select("*")
          .eq("client_id", sbCtx.clientId)
          .eq("tab_type", "pipeline")
          .order("sheet_row_num", { ascending: true })
          .order("id", { ascending: true })
          .range(from, from + 999);
        if (error || !Array.isArray(data) || data.length === 0) break;
        rows.push(...data);
        if (data.length < 1000) break;
      }
      return rows;
    })(),
    loadTenantKeyInfo(sbCtx.clientId, { supabase }).catch(() => null),
    checkDirectCostsV2SchemaStatus({ supabase }).catch(() => ({ jobsReady: false, jobExpensesReady: false })),
  ]);
  const isWave10V2 = isWave10DirectCostsV2Active(tkiDirect);

  let crmOverrideUsed = false;
  let resolvedUnconfCrmTool = "None";
  const allowUnconfCrmOverride = Boolean(canOverrideCrm || isAdmin);
  const confProjectCode = String(confJob.project_code ?? confJob.raw_scalars?.["2"] ?? "").trim();
  if (confProjectCode) {
    const { crmTool, crmDrives } = isStage2Pure
      ? {
          crmTool: String(tkiDirect?.crm_tool || "None").trim() || "None",
          crmDrives: String(tkiDirect?.crm_drives || "NA").trim() || "NA",
        }
      : readCrmConfigFromKeyInfoGrid_(keyInfoRes?.data?.values_grid || []);
    resolvedUnconfCrmTool = crmTool;
    if (hasActiveCrmIntegration(crmTool) && isCrmDrivenTab("confirmed", crmDrives)) {
      if (allowUnconfCrmOverride && crmOverride) {
        crmOverrideUsed = true;
      } else {
        return {
          handled: true,
          statusCode: 400,
          success: false,
          error: `Cannot manually move a CRM-synced job back to pipeline. Please update the deal status directly in ${getCrmDisplayName(crmTool)}.`,
        };
      }
    }
  }

  let confHeaderRow = confGridRes?.data?.values_grid?.[0] || [];
  let pipeHeaderRow = pipeGridRes?.data?.values_grid?.[0] || [];
  if (
    (confHeaderRow.length === 0 || pipeHeaderRow.length === 0) &&
    (isStage2Pure || sbCtx.storageMode === "pure_relational" || sbCtx.phase9CalcMode === "pure_relational" || sbCtx.jobsMode === "relational")
  ) {
    const tki = tkiDirect || (await loadTenantKeyInfo(sbCtx.clientId, { supabase }).catch(() => null));
    const jcFlag =
      Boolean(confJob?.is_job_costing) ||
      String(tki?.job_costing_style || "").trim().toLowerCase() === "jobcosting" ||
      Boolean(sbCtx?.metadata?.jobCosting);
    if (confHeaderRow.length === 0) confHeaderRow = buildCanonicalJobTabHeaderRow("Confirmed", { isJobCosting: jcFlag || isWave10V2, isWave10V2 });
    if (pipeHeaderRow.length === 0) pipeHeaderRow = buildCanonicalJobTabHeaderRow("Pipeline", { isJobCosting: jcFlag || isWave10V2, isWave10V2 });
  }
  if (pipeHeaderRow.length === 0) pipeHeaderRow = confHeaderRow;
  const confInvs = invRes.data || [];
  const confExps = expRes.data || [];
  const confPeriods = perRes.data || [];
  const cRow =
    confJob.sheet_row_num !== null &&
      confJob.sheet_row_num !== undefined &&
      Number.isInteger(Number(confJob.sheet_row_num)) &&
      Number(confJob.sheet_row_num) >= 2
      ? Number(confJob.sheet_row_num)
      : 2;

  const confProj = projectPhase8ModelToTabGrid({
    tabName: "Confirmed",
    jobs: [{ ...confJob, sheet_row_num: 2 }],
    invoicesByJobId: new Map([[confJob.id, confInvs]]),
    expensesByJobId: new Map([[confJob.id, confExps]]),
    retainerPeriodsByJobId: new Map([[confJob.id, confPeriods]]),
    bridgeLayoutByEntityKey: new Map(),
    baseValuesGrid: [confHeaderRow],
    baseFormulasGrid: [confHeaderRow],
    baseNotesGrid: {},
  });

  const maxCols = Math.max(108, confHeaderRow.length, pipeHeaderRow.length);
  const mergeProjRow_ = (r0) => {
    const vR = confProj.valuesGrid[r0] || [];
    const fR = confProj.formulasGrid[r0] || [];
    const out = new Array(maxCols).fill("");
    for (let c = 0; c < maxCols; c++) {
      const f = fR[c];
      out[c] = typeof f === "string" && f.startsWith("=") ? f : (vR[c] !== undefined ? vR[c] : "");
    }
    return out;
  };
  const parentData = mergeProjRow_(1);
  const parentValRow = confProj.valuesGrid[1] || [];
  const parentClient = String(parentValRow[0] ?? confJob.customer_name ?? "").trim();
  const parentJobName = String(parentValRow[1] ?? confJob.job_name ?? "").trim();
  const parentProjectCode = String(parentValRow[2] ?? confJob.project_code ?? "").trim();

  if (!parentClient && !parentJobName) {
    throw new Error(`Confirmed row ${cRow} does not contain client or job name`);
  }

  const checkRowHasActuals_ = (r) => {
    for (const base of [41, 48, 55]) {
      const ref = String(r[base + 1] || "").trim();
      const st = String(r[base + 4] || "").trim();
      if (ref && !isPlaceholderInvoice(ref, st)) {
        return { hasActuals: true, reason: `invoice ref "${ref}"` };
      }
    }
    for (const base of [75, 82, 89]) {
      const desc = String(r[base] || "").trim();
      const amt = parseFloat(String(r[base + 1] || "0").replace(/[£$€,\s]/g, "")) || 0;
      const st = String(r[base + 5] || "").trim();
      const appId = String(r[base + 6] || "").trim();
      if ((Math.abs(amt) > 0 || desc || appId) && !isPlaceholderExpense(appId, desc, st)) {
        return { hasActuals: true, reason: `expense "${desc || appId || amt}"` };
      }
    }
    return { hasActuals: false };
  };

  for (const inv of confInvs) {
    const ref = String(inv.invoice_ref || "").trim();
    const st = String(inv.status || "").trim();
    if (!inv.is_placeholder && ref && !isPlaceholderInvoice(ref, st)) {
      return {
        handled: true,
        statusCode: 400,
        success: false,
        error: "Cannot unconfirm this job because it has actual invoices or expenses assigned to it. Please reassign or remove them before moving the job back to the pipeline.",
      };
    }
  }
  for (const exp of confExps) {
    const desc = String(exp.description || "").trim();
    const amt = Number(exp.amount || 0);
    const st = String(exp.status || "").trim();
    const appId = String(exp.external_app_id || "").trim();
    if (!exp.is_placeholder && (Math.abs(amt) > 0 || desc || appId) && !isPlaceholderExpense(appId, desc, st)) {
      return {
        handled: true,
        statusCode: 400,
        success: false,
        error: "Cannot unconfirm this job because it has actual invoices or expenses assigned to it. Please reassign or remove them before moving the job back to the pipeline.",
      };
    }
  }
  if (checkRowHasActuals_(parentValRow).hasActuals) {
    return {
      handled: true,
      statusCode: 400,
      success: false,
      error: "Cannot unconfirm this job because it has actual invoices or expenses assigned to it. Please reassign or remove them before moving the job back to the pipeline.",
    };
  }
  const childCount = Math.max(
    0,
    Number(confJob.sheet_child_row_count) || 0,
    Math.max(0, (confProj.valuesGrid?.length || 2) - 2)
  );
  const confirmedChildRowsData = [];
  for (let off = 1; off <= childCount; off++) {
    const childVals = confProj.valuesGrid[1 + off] || [];
    if (checkRowHasActuals_(childVals).hasActuals) {
      return {
        handled: true,
        statusCode: 400,
        success: false,
        error: "Cannot unconfirm this job because it has actual invoices or expenses assigned to it. Please reassign or remove them before moving the job back to the pipeline.",
      };
    }
    confirmedChildRowsData.push(mergeProjRow_(1 + off));
  }

  const isJobCosting = Boolean(confJob?.is_job_costing) || isJobCostingStyle({ headers: pipeHeaderRow });

  // Locate target Pipeline row (projectCode -> customer + jobName -> allocate new)
  let existingPipeJob = null;
  if (parentProjectCode) {
    existingPipeJob =
      allPipeJobs.find((j) => String(j.project_code || "").trim().toLowerCase() === parentProjectCode.toLowerCase()) || null;
  }
  if (!existingPipeJob) {
    existingPipeJob =
      allPipeJobs.find(
        (j) =>
          String(j.customer_name || "").trim().toLowerCase() === parentClient.toLowerCase() &&
          String(j.job_name || "").trim().toLowerCase() === parentJobName.toLowerCase()
      ) || null;
  }
  const isExistingJob = Boolean(existingPipeJob?.id);

  let targetPipelineRow = existingPipeJob && existingPipeJob.sheet_row_num != null ? Number(existingPipeJob.sheet_row_num) : null;
  if (!targetPipelineRow) {
    if (isClientSheetBridgeOff(sbCtx)) {
      targetPipelineRow = 6;
    } else {
      const allocated = await allocateSheetRowsAtomic(sbCtx, "pipeline", 1 + confirmedChildRowsData.length, 6, 500000);
      targetPipelineRow = allocated[0];
    }
  }

  let targetLikelihood = "50%";
  if (likelihood !== undefined && String(likelihood).trim() !== "") {
    const normalized = normalizeLikelihoodInput(likelihood);
    if (normalized) targetLikelihood = normalized;
  } else if (isExistingJob) {
    const rawL = String(existingPipeJob.raw_scalars?.["39"] ?? existingPipeJob.likelihood_pct ?? "").trim();
    const parsedL = parseFloat(rawL.replace(/[%,\s]/g, ""));
    const is100 = !Number.isNaN(parsedL) && (rawL.includes("%") ? parsedL >= 99.99 : parsedL >= 0.9999);
    if (rawL !== "" && !is100) {
      targetLikelihood = formatLikelihood(rawL) || "50%";
    }
  }

  let parentA_AM = parentData.slice(0, 39);
  while (parentA_AM.length < 39) parentA_AM.push("");
  parentA_AM[17] = ""; // Strip Col R recharged expenses
  parentA_AM = rewriteRowFormulasToTargetRow(parentA_AM, cRow, targetPipelineRow, "Pipeline", isJobCosting, true, { isWave10V2 }).slice(0, 39);
  if (!isExistingJob) {
    const nowDt = new Date();
    const mNames = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"];
    parentA_AM[3] = `${nowDt.getDate()}-${mNames[nowDt.getMonth()]}-${String(nowDt.getFullYear()).slice(-2)}`;
  }
  parentA_AM = sanitizeJobSlice(parentA_AM, { isJobCosting, isPrimaryRange: true });

  const parentMixed = new Array(maxCols).fill("");
  for (let c = 0; c < 39; c++) parentMixed[c] = parentA_AM[c] ?? "";
  parentMixed[39] = sanitizeFormulaInput(targetLikelihood);

  const parentAP_BH = sanitizeJobSlice(parentData.slice(41, 60));
  while (parentAP_BH.length < 19) parentAP_BH.push("");
  parentAP_BH[5] = "";
  parentAP_BH[6] = "";
  parentAP_BH[12] = "";
  parentAP_BH[13] = "";
  for (let c = 41; c < 60; c++) parentMixed[c] = parentAP_BH[c - 41] ?? "";

  const parentBX_CR = sanitizeJobSlice(parentData.slice(75, 96));
  while (parentBX_CR.length < 21) parentBX_CR.push("");
  for (let c = 75; c < 96; c++) parentMixed[c] = parentBX_CR[c - 75] ?? "";
  parentMixed[107] = ""; // Clear Col DD (Copied to Conf?)

  const mixedRows = [parentMixed];
  for (let i = 0; i < confirmedChildRowsData.length; i++) {
    const targetChildRow = targetPipelineRow + 1 + i;
    const childData = confirmedChildRowsData[i];
    let childA_AM = childData.slice(0, 39);
    while (childA_AM.length < 39) childA_AM.push("");
    childA_AM[0] = parentClient;
    childA_AM[1] = parentJobName;
    childA_AM[3] = "";
    childA_AM[17] = "";
    if (isJobCosting) {
      for (const c of [5, 6, 7, 8, 9, 11, 15, 16, 17, 18, 19, 21, 22, 23, 25, 26, 27, 28, 29, 31]) childA_AM[c] = "";
      childA_AM = rewriteRowFormulasToTargetRow(childA_AM, cRow + 1 + i, targetChildRow, "Pipeline", isJobCosting, false, { isWave10V2 }).slice(0, 39);
    } else {
      childA_AM[32] = "";
      childA_AM[33] = "";
    }
    childA_AM = sanitizeJobSlice(childA_AM, { isJobCosting, isPrimaryRange: true });

    const childMixed = new Array(maxCols).fill("");
    for (let c = 0; c < 39; c++) childMixed[c] = childA_AM[c] ?? "";
    childMixed[39] = "";
    const childAP_BH = sanitizeJobSlice(childData.slice(41, 60));
    while (childAP_BH.length < 19) childAP_BH.push("");
    childAP_BH[5] = "";
    childAP_BH[6] = "";
    childAP_BH[12] = "";
    childAP_BH[13] = "";
    for (let c = 41; c < 60; c++) childMixed[c] = childAP_BH[c - 41] ?? "";
    const childBX_CR = sanitizeJobSlice(childData.slice(75, 96));
    while (childBX_CR.length < 21) childBX_CR.push("");
    for (let c = 75; c < 96; c++) childMixed[c] = childBX_CR[c - 75] ?? "";
    mixedRows.push(childMixed);
  }

  let existingPipeNotesGrid = {};
  if (existingPipeJob?.id) {
    const [pInvRes, pExpRes, pPerRes] = await Promise.all([
      supabase.from("pulse_job_invoices").select("*").eq("client_id", sbCtx.clientId).eq("job_id", existingPipeJob.id),
      supabase.from("pulse_job_expenses").select("*").eq("client_id", sbCtx.clientId).eq("job_id", existingPipeJob.id),
      supabase.from("pulse_retainer_periods").select("*").eq("client_id", sbCtx.clientId).eq("job_id", existingPipeJob.id),
    ]);
    const pipeProj = projectPhase8ModelToTabGrid({
      tabName: "Pipeline",
      jobs: [{ ...existingPipeJob, sheet_row_num: 2 }],
      invoicesByJobId: new Map([[existingPipeJob.id, pInvRes.data || []]]),
      expensesByJobId: new Map([[existingPipeJob.id, pExpRes.data || []]]),
      retainerPeriodsByJobId: new Map([[existingPipeJob.id, pPerRes.data || []]]),
      bridgeLayoutByEntityKey: new Map(),
      baseValuesGrid: [pipeHeaderRow],
      baseFormulasGrid: [pipeHeaderRow],
      baseNotesGrid: {},
    });
    if (pipeProj?.notesGrid && typeof pipeProj.notesGrid === "object") {
      existingPipeNotesGrid = { ...pipeProj.notesGrid };
    }
  }

  const persistPipe = await persistSingleIsolatedJobGridDirect_({
    supabase,
    sbCtx,
    tabName: "Pipeline",
    realParentRowNum: targetPipelineRow,
    existingJob: existingPipeJob || null,
    headerRow: pipeHeaderRow,
    mixedRows,
    preservedNotesGrid: {
      ...(confProj?.notesGrid && typeof confProj.notesGrid === "object" ? confProj.notesGrid : {}),
      ...(isExistingJob ? existingPipeNotesGrid : {}),
    },
    preservedExtraFields: (() => {
      const nextPipeExtra = mergePreservedJobExtraFields_(existingPipeJob?.extra_fields || {}, confJob.extra_fields || {});
      delete nextPipeExtra._matchContractorToBills;
      return nextPipeExtra;
    })(),
    carryOverInvs: confInvs,
    addedMetaOverride: buildJobAddedMeta("unconfirmed"),
    tenantKeyInfo: tkiDirect,
    v10Schema,
    expenseMetaList: confExps,
    jobCostingOptOut: isWave10V2 ? readJobCostingOptOut(confJob) : undefined,
  });

  let pipeSeriesId = persistPipe.savedJob.retainer_series_id || null;
  const oldSeriesId = confJob.retainer_series_id;
  const unconfBookingTki = tkiDirect || (await loadTenantKeyInfo(sbCtx.clientId, { supabase }).catch(() => ({})));
  const beforeUnconfBookingSnap = await (await import("./bookingAdjustmentsService.js"))
    .captureJobBookingSnapshot(supabase, sbCtx.clientId, confJob.id, {
      tenantKeyInfo: unconfBookingTki || {},
      preloadedJob: confJob,
      preloadedPeriods: perRes.data || [],
    })
    .catch(() => null);
  try {
    if (
      String(persistPipe.savedJob.job_type || "").trim().toLowerCase() === "retainer" &&
      !parseVariableRetainerTag(persistPipe.savedJob.uneven_split)
    ) {
      const pipeSerSync = await syncFixedRetainerPeriodsAndSeriesDirect_(supabase, sbCtx, {
        tabName: "Pipeline",
        job: persistPipe.savedJob,
        invoices: persistPipe.persistedInvs,
        expenses: persistPipe.persistedExps,
      });
      if (pipeSerSync?.seriesId) pipeSeriesId = pipeSerSync.seriesId;
    }

    await relinkPulseNotesJobIdDirect_(supabase, sbCtx, confJob.id, persistPipe.savedJob.id);
    {
      const { relinkCommissionsForJobTransition } = await import("./commissionsService.js");
      await relinkCommissionsForJobTransition({
        supabase,
        clientId: sbCtx.clientId,
        fromJobId: confJob.id,
        fromRetainerSeriesId: oldSeriesId || null,
        toJobId: persistPipe.savedJob.id,
        toRetainerSeriesId: pipeSeriesId || null,
        toTabType: "pipeline",
        clearRetainerSeriesIfAbsent: true,
      });
    }
    const { error: delConfErr } = await supabase
      .from("pulse_jobs")
      .delete()
      .eq("id", confJob.id)
      .eq("client_id", sbCtx.clientId);
    if (delConfErr) throw new Error(`Failed deleting Confirmed job during unconfirm: ${delConfErr.message}`);
    if (beforeUnconfBookingSnap) {
      await (await import("./bookingAdjustmentsService.js"))
        .reconcileJobBookingOnDelete({
          supabase,
          sbCtx,
          beforeSnapshot: beforeUnconfBookingSnap,
          tenantKeyInfo: unconfBookingTki || {},
          sessionUser: userEmail ? { email: userEmail, role: userRole, isAdmin } : null,
          sourceOrigin: "portal",
        })
        .catch(() => {});
    }
  } catch (unconfErr) {
    if (!isExistingJob && persistPipe.savedJob?.id) {
      const { error: rbErr } = await supabase.from("pulse_jobs").delete().eq("id", persistPipe.savedJob.id).eq("client_id", sbCtx.clientId);
      if (rbErr) console.warn("[relationalPortalJobsService] Rollback persistPipe warning:", rbErr.message);
      if (pipeSeriesId && pipeSeriesId !== oldSeriesId) {
        await cleanupOrphanFixedSeriesIfUnusedDirect_(supabase, sbCtx, pipeSeriesId).catch(() => {});
      }
    }
    throw unconfErr;
  }
  await cleanupOrphanFixedSeriesIfUnusedDirect_(supabase, sbCtx, oldSeriesId);

  await repackClientBridgeLayoutMap(sbCtx, { tabNames: ["Pipeline", "Confirmed"], recompute: false, forceForOffBridge: true });
  await commitDirectRelationalProjectionToEngine_(sbCtx, ["Pipeline", "Confirmed"], { deferComparisonRecompute });
  const { data: postPipeJob } = await supabase
    .from("pulse_jobs")
    .select("sheet_row_num, sheet_child_row_count")
    .eq("id", persistPipe.savedJob.id)
    .eq("client_id", sbCtx.clientId)
    .maybeSingle();
  const finalPipeRow = Number(postPipeJob?.sheet_row_num || targetPipelineRow);
  const pipelineChildRows = Array.from({ length: Math.max(0, Number(postPipeJob?.sheet_child_row_count) || 0) }, (_, idx) => finalPipeRow + 1 + idx);

  await relinkNotesForJobChange({
    clientName: sbCtx.clientName || parentClient || "",
    oldJobKey: buildJobNoteKey({ client: parentClient, jobName: parentJobName, projectCode: parentProjectCode, rowNumber: cRow }),
    newJobKey: buildJobNoteKey({ client: parentClient, jobName: parentJobName, projectCode: parentProjectCode, rowNumber: finalPipeRow }),
    newJobLabel: buildJobNoteLabel({ client: parentClient, jobName: parentJobName }),
  }).catch((err) => {
    console.warn("[relationalPortalJobsService] relinkNotesForJobChange warning:", err?.message || err);
  });

  if (crmOverrideUsed && !skipRecordStageOverride && sbCtx.clientId) {
    await recordCrmStageOverride({
      clientId: sbCtx.clientId,
      clientName: sbCtx.clientName,
      job: { ...confJob, id: persistPipe.savedJob.id },
      forcedStage: "pipeline",
      crmTool: resolvedUnconfCrmTool,
      userEmail,
      userRole,
      note: crmOverrideNote,
      supabase,
    }).catch(() => {});
  }

  return {
    handled: true,
    success: true,
    pipelineRow: finalPipeRow,
    pipelineJobUuid: persistPipe.savedJob.id,
    childRows: pipelineChildRows,
    message: "Successfully moved job to pipeline",
    clientName: sbCtx.clientName,
    masterSheetId: sbCtx.masterSheetId,
    parentClient,
    parentJobName,
    confirmedRow: cRow,
    ...(crmOverrideUsed ? { crmOverrideUsed: true } : {}),
  };
  });
}
