/**
 * ============================================================================
 * PULSE PHASE 9A-2: PURE RELATIONAL CALCULATION ENGINE ORCHESTRATOR
 * ============================================================================
 * End-to-end pure-relational recalculation pipeline replacing 2D spreadsheet
 * grids and `clientFormulaEngine.js`:
 *   1. Paginated loads from typed/relational Postgres tables ONLY
 *      (NEVER queries `pulse_client_tab_blueprints` or `master_sheet_grids`)
 *   2. Typed `tenant_key_info` + 36-month `fyCalendar`
 *   3. `jobVectors.js`: `ConfCalcs`, `PipeCalcs`, `Calcs`, `R226` Recharged,
 *      `OutgNotes -> R243` Contractor Cash
 *   4. `salariesCalc.js`: Salaries & Payroll Taxes (`R60..R77`)
 *   5. `outgoingsCalc.js`: `Budget`, `NBtoFind`, `Outgoings` (`R6..R305`)
 *   6. `statementsCalc.js`: `Performance`, `Dashboard`, `GPbyPL`, `VAT`, `Cash`, `Year0Data`
 *   7. Shadow parity comparator & persistence into normalized SQL tables
 *
 * Strictly zero 2D grid projections, zero A1 evaluation, zero GAS calls.
 * ============================================================================
 */

import { getSupabaseAdmin } from "../supabaseClient.js";
import { computeFyCalendar, extractTypedKeyInfoFromGrids, loadTenantKeyInfo } from "../tenantKeyInfoService.js";
import {
  computeJobVectors,
  computeCalcsRollups,
  computeRechargedExpensesByMonth,
  computeMonthlyClientBreakdown,
} from "./jobVectors.js";
import { computeSalariesRollups } from "./salariesCalc.js";
import {
  computeBudgetModel,
  computeNbToFind,
  computeOutgoingsRollups,
  colIdxForMonth36,
  evalSafeArithmeticFormula_,
  toNumOrZero,
  zeros36,
  blanks36,
} from "./outgoingsCalc.js";
import {
  computePerformance,
  computeDashboard,
  computeGpByPl,
  computeVat,
  computeVatQuarterIndex,
  computeCash,
  computeYear0,
} from "./statementsCalc.js";

if (typeof window !== "undefined") {
  throw new Error("calcEngine/pureRelationalCalcEngine.js is server-only and must not be imported in client code.");
}

async function fetchPaginatedByClientId_(supabase, table, clientId, selectCols = "*", extraFilterFn = null) {
  const out = [];
  for (let from = 0; ; from += 1000) {
    let q = supabase.from(table).select(selectCols).eq("client_id", clientId);
    if (typeof extraFilterFn === "function") q = extraFilterFn(q);
    q = q.order("id", { ascending: true }).range(from, from + 999);
    const { data, error } = await q;
    if (error) throw new Error(`${table} query failed: ${error.message}`);
    if (!Array.isArray(data) || data.length === 0) break;
    out.push(...data);
    if (data.length < 1000) break;
  }
  return out;
}

function extract36FromStmtRow_(row) {
  const out = blanks36();
  if (!row) return out;
  const bands = [row.fy1_months, row.fy2_months, row.fy3_months];
  for (let fy = 0; fy < 3; fy++) {
    const arr = Array.isArray(bands[fy]) ? bands[fy] : [];
    for (let i = 0; i < 12; i++) {
      const v = arr[i];
      out[fy * 12 + i] = v === undefined || v === null ? "" : v;
    }
  }
  return out;
}

function extractOutgoingsExtraMeta_(nbToFindRow) {
  const rows = nbToFindRow?.outgoings_rollups?.rows || {};
  const nonOpIncomeByMonth = zeros36();
  const nonOpExpenseByMonth = zeros36();
  const r300JsonByMonth = blanks36();
  const actualVatCashByMonth = blanks36();
  const actualVatAccrualByMonth = blanks36();

  for (let m = 0; m < 36; m++) {
    const colKey = String(colIdxForMonth36(m));

    let inSum = 0;
    for (let r0 = 260; r0 <= 271; r0++) {
      const rr = rows[String(r0)];
      if (rr && Object.prototype.hasOwnProperty.call(rr, colKey)) {
        inSum += toNumOrZero(rr[colKey]);
      }
    }
    nonOpIncomeByMonth[m] = inSum;

    let outSum = 0;
    for (let r0 = 280; r0 <= 291; r0++) {
      const rr = rows[String(r0)];
      if (rr && Object.prototype.hasOwnProperty.call(rr, colKey)) {
        outSum += toNumOrZero(rr[colKey]);
      }
    }
    nonOpExpenseByMonth[m] = outSum;

    const r300 = rows["299"];
    if (r300 && Object.prototype.hasOwnProperty.call(r300, colKey) && r300[colKey] !== "" && r300[colKey] !== null) {
      r300JsonByMonth[m] = r300[colKey];
    }

    const r304 = rows["303"];
    if (r304 && Object.prototype.hasOwnProperty.call(r304, colKey) && r304[colKey] !== "" && r304[colKey] !== null) {
      actualVatCashByMonth[m] = toNumOrZero(r304[colKey]);
    }

    const r305 = rows["304"];
    if (r305 && Object.prototype.hasOwnProperty.call(r305, colKey) && r305[colKey] !== "" && r305[colKey] !== null) {
      actualVatAccrualByMonth[m] = toNumOrZero(r305[colKey]);
    }
  }

  return {
    nonOpIncomeByMonth,
    nonOpExpenseByMonth,
    r300JsonByMonth,
    actualVatCashByMonth,
    actualVatAccrualByMonth,
  };
}

function extractPerfMeta_(perfRows = []) {
  const byR = new Map(perfRows.map((r) => [Number(r.row_index), r]));
  const r2Arr = extract36FromStmtRow_(byR.get(2));
  const actualMonthFlags = r2Arr.map((v) =>
    String(v || "").trim().toLowerCase() === "actual" ? "Actual" : "Forecast"
  );

  const pickFyRates = (rowIdx, fallback) => {
    const rec = byR.get(rowIdx);
    if (!rec) return [fallback, fallback, fallback];
    const f1 = rec.fy1_months?.[0];
    const f2 = rec.fy2_months?.[0];
    const f3 = rec.fy3_months?.[0];
    return [
      f1 !== "" && f1 !== null && f1 !== undefined ? toNumOrZero(f1) : fallback,
      f2 !== "" && f2 !== null && f2 !== undefined ? toNumOrZero(f2) : fallback,
      f3 !== "" && f3 !== null && f3 !== undefined ? toNumOrZero(f3) : fallback,
    ];
  };

  const manualRows = {};
  for (const rn of [8, 9, 16, 17, 24, 25, 32, 42]) {
    if (byR.has(rn)) manualRows[`R${rn}`] = extract36FromStmtRow_(byR.get(rn));
  }

  return {
    actualMonthFlags,
    taxRateCashByFy: pickFyRates(55, 0.2),
    taxRateDisplayByFy: pickFyRates(72, 0.19),
    manualRows,
  };
}

function extractDashboardMeta_(dashRows = [], outgoingItems = []) {
  const byR = new Map(dashRows.map((r) => [Number(r.row_index), r]));
  const row112 = (outgoingItems || []).find((r) => Number(r?.sheet_row_num) === 112);
  const a112 = toNumOrZero(row112?.raw_scalars?.["0"] ?? row112?.name ?? 0);

  const targetRow88 = extract36FromStmtRow_(byR.get(88)).map(toNumOrZero);

  const scenarios = [154, 174, 194].map((startR) => {
    const toggle = byR.get(startR);
    const pipelToggleByFy = [
      String(toggle?.fy1_months?.[0] ?? "Pipel on"),
      String(toggle?.fy2_months?.[0] ?? "Pipel on"),
      String(toggle?.fy3_months?.[0] ?? "Pipel on"),
    ];
    const nbToggleByFy = [
      String(toggle?.fy1_months?.[1] ?? "NB on"),
      String(toggle?.fy2_months?.[1] ?? "NB on"),
      String(toggle?.fy3_months?.[1] ?? "NB on"),
    ];
    return {
      pipelToggleByFy,
      nbToggleByFy,
      legacyStaffRatioRow: /staff costs to/i.test(String(byR.get(startR + 16)?.line_label || "")),
      revDelta: extract36FromStmtRow_(byR.get(startR + 1)).map(toNumOrZero),
      ohDelta: extract36FromStmtRow_(byR.get(startR + 2)).map(toNumOrZero),
      salDelDelta: extract36FromStmtRow_(byR.get(startR + 3)).map(toNumOrZero),
      salNonDelDelta: extract36FromStmtRow_(byR.get(startR + 4)).map(toNumOrZero),
    };
  });

  return { a112, targetRow88, scenarios };
}

function extractGpByPlMeta_(gpRows = []) {
  const byR = new Map(gpRows.map((r) => [Number(r.row_index), r]));
  const get4 = (startR) => [0, 1, 2, 3].map((i) => extract36FromStmtRow_(byR.get(startR + i)).map(toNumOrZero));
  return {
    salAlloc: get4(6),
    divAlloc: get4(13),
    contrAlloc: get4(20),
    expAlloc: get4(34),
  };
}

function extract36FromCashRow_(row) {
  if (!row) return blanks36();
  const src = Array.isArray(row.monthly_values)
    ? row.monthly_values
    : Array.isArray(row.raw_row)
      ? row.raw_row.slice(1, 37)
      : [];
  const out = blanks36();
  for (let i = 0; i < 36; i++) {
    const v = src[i];
    out[i] = v === undefined || v === null ? "" : v;
  }
  return out;
}

function extractCashStaticMeta_(existingCashRows = [], cashAdjustments = [], calcsRollups = []) {
  const byR = new Map((existingCashRows || []).map((r) => [Number(r.row_index), r]));
  const cashVecByR = new Map();
  const getCashVec = (rn) => {
    if (!cashVecByR.has(rn)) cashVecByR.set(rn, extract36FromCashRow_(byR.get(rn)));
    return cashVecByR.get(rn);
  };

  const adjKeys = new Set();
  const clearedCells = new Set();
  for (const a of cashAdjustments || []) {
    if (!a) continue;
    const rn = Number(a.sheet_row_num);
    const colIdx = Number(a.sheet_col_idx);
    if (!Number.isInteger(rn) || !Number.isInteger(colIdx) || colIdx < 1 || colIdx > 36) continue;
    const mIdx = colIdx - 1;
    adjKeys.add(`${rn}:${mIdx}`);
    if (!String(a.formula || "").trim() && a.raw_value === null && a.numeric_value === null && rn >= 4 && rn <= 76) {
      const storedVal = getCashVec(rn)[mIdx];
      if (storedVal === "") clearedCells.add(`${rn}:${mIdx}`);
    }
  }

  // Detect live M0 canonical R6 formula without a pulse_cash_adjustments record (e.g. Thrive)
  const r6Arr = getCashVec(6);
  const m0CalcsCashIn = toNumOrZero(calcsRollups?.[0]?.confirmed_cash_in);
  const m0R6Val = toNumOrZero(r6Arr[0]);
  const m0HasR6Formula =
    !adjKeys.has("6:0") && Math.abs(m0CalcsCashIn) > 0.01 && Math.abs(m0R6Val - m0CalcsCashIn) <= 0.05;

  // Detect early-month R63 static overrides lacking an R63 adjustment row where R21 carries a static override (e.g. Thrive R63 M1)
  const extraStaticOverrides = {};
  const r63Arr = getCashVec(63);
  for (const a of cashAdjustments || []) {
    if (!a || Number(a.sheet_row_num) !== 21) continue;
    const colIdx = Number(a.sheet_col_idx);
    const mIdx = Number.isInteger(colIdx) ? colIdx - 1 : -1;
    if (mIdx < 0 || mIdx >= 4) continue;
    if (adjKeys.has(`63:${mIdx}`)) continue;
    const f21 = String(a.formula || "").trim();
    if (f21.startsWith("=")) continue;
    const raw63 = r63Arr[mIdx];
    if (raw63 !== "" && raw63 !== null && raw63 !== undefined && Number.isFinite(Number(raw63))) {
      extraStaticOverrides[`63:${mIdx}`] = Number(raw63);
    }
  }

  return { m0HasR6Formula, extraStaticOverrides, clearedCells };
}

function extractVatInitialOverrides_(vatRows = [], vatQIdx) {
  // Capture manual starting-quarter VAT payments (`m < 4`, e.g. client-specific historical balance replacing £50,000 placeholder)
  const overrides = {};
  const byR = new Map(vatRows.map((r) => [Number(r.row_index), r]));
  for (const rNum of [32, 33, 34, 35]) {
    const arr = byR.get(rNum)?.fy1_months || [];
    for (let m = 0; m < Math.min(4, arr.length); m++) {
      const raw = arr[m];
      if (raw === "" || raw === null || raw === undefined) continue;
      const val = toNumOrZero(raw);
      const expectedDefault = vatQIdx === (m % 3) + 1 ? 50000 : 0;
      if (Math.abs(val - expectedDefault) > 0.01) {
        overrides[`${rNum}:${m}`] = val;
      }
    }
  }
  return overrides;
}

function extractSalariesSummaryOverridesFromRow_(nbToFindRow) {
  const out = {};
  const salRows = nbToFindRow?.salaries_rollups?.rows;
  if (!salRows || typeof salRows !== "object") return out;
  const checks = [
    ["65", "eaAvailable"],
    ["73", "hmrcCash"],
    ["74", "pensionCash"],
  ];
  for (const [rKey, fKey] of checks) {
    const rObj = salRows[rKey];
    if (!rObj || typeof rObj !== "object") continue;
    for (let m = 0; m < 36; m++) {
      const colKey = String(11 + m * 7);
      if (Object.prototype.hasOwnProperty.call(rObj, colKey)) {
        const val = rObj[colKey];
        if (typeof val === "number" && Number.isFinite(val)) {
          // Only numeric non-zero entries that override formula when stored as static
          if (rObj[`__static_${colKey}`] === true) out[`${m}:${fKey}`] = val;
        }
      }
    }
  }
  return out;
}

/**
 * Loads ALL relational inputs required to execute the pure relational financial
 * engine for `clientId` using paginated queries (0 blueprint / 0 2D grid reads).
 */
export async function loadPureRelationalInputs(supabase, clientId) {
  if (!supabase || !clientId) {
    throw new Error("loadPureRelationalInputs requires valid supabase client and clientId.");
  }

  const [
    clientRow,
    tenantKeyInfoRes,
    jobs,
    invoices,
    expenses,
    retainerPeriods,
    employees,
    outgoingItems,
    contractorEntries,
    budgetItems,
    nbToFindRows,
    cashAdjustments,
    existingRollups,
    existingStatements,
    existingVatRows,
    existingCashRows,
    existingYear0Rows,
  ] = await Promise.all([
    supabase.from("clients").select("id, client_name, normalized_key, status, metadata").eq("id", clientId).maybeSingle().then((r) => r.data),
    loadTenantKeyInfo(clientId).catch(() => null),
    fetchPaginatedByClientId_(supabase, "pulse_jobs", clientId),
    fetchPaginatedByClientId_(supabase, "pulse_job_invoices", clientId),
    fetchPaginatedByClientId_(supabase, "pulse_job_expenses", clientId),
    fetchPaginatedByClientId_(supabase, "pulse_retainer_periods", clientId),
    fetchPaginatedByClientId_(supabase, "pulse_employees", clientId),
    fetchPaginatedByClientId_(supabase, "pulse_outgoing_items", clientId),
    fetchPaginatedByClientId_(supabase, "pulse_contractor_entries", clientId),
    fetchPaginatedByClientId_(supabase, "pulse_budget_items", clientId),
    fetchPaginatedByClientId_(supabase, "pulse_nb_to_find", clientId),
    fetchPaginatedByClientId_(supabase, "pulse_cash_adjustments", clientId),
    fetchPaginatedByClientId_(supabase, "pulse_job_monthly_rollups", clientId),
    fetchPaginatedByClientId_(supabase, "pulse_financial_statements", clientId),
    fetchPaginatedByClientId_(supabase, "pulse_vat_schedules", clientId),
    fetchPaginatedByClientId_(supabase, "pulse_cashflow_lines", clientId),
    fetchPaginatedByClientId_(supabase, "pulse_year0_lines", clientId),
  ]);

  let tenantKeyInfo = tenantKeyInfoRes;
  if (!tenantKeyInfo && clientRow) {
    const { data: cfg } = await supabase
      .from("pulse_financial_configs")
      .select("client_key_info_grid")
      .eq("client_id", clientId)
      .maybeSingle();
    tenantKeyInfo = extractTypedKeyInfoFromGrids({
      clientId,
      clientName: clientRow.client_name,
      normalizedKey: clientRow.normalized_key,
      clientKeyInfoGrid: cfg?.client_key_info_grid || null,
      existingTenantKeyInfo: null,
    });
  }

  return {
    clientId,
    clientName: clientRow?.client_name || tenantKeyInfo?.client_name || "",
    clientRow,
    tenantKeyInfo,
    jobs,
    invoices,
    expenses,
    retainerPeriods,
    employees,
    outgoingItems,
    contractorEntries,
    budgetItems,
    nbToFindRow: nbToFindRows[0] || null,
    cashAdjustments,
    existingRollups,
    existingStatements,
    existingVatRows,
    existingCashRows,
    existingYear0Rows,
  };
}

/**
 * Pure deterministic calculation execution over loaded relational inputs.
 * Performs ZERO DB queries and ZERO 2D grid allocations.
 */
export function runPureRelationalCalculation(inputs, options = {}) {
  const {
    tenantKeyInfo = {},
    jobs = [],
    invoices = [],
    expenses = [],
    retainerPeriods = [],
    employees = [],
    outgoingItems = [],
    contractorEntries = [],
    budgetItems = [],
    nbToFindRow = null,
    cashAdjustments = [],
    existingRollups = [],
    existingStatements = [],
    existingVatRows = [],
    existingYear0Rows = [],
  } = inputs || {};

  const fyCalendar = computeFyCalendar(tenantKeyInfo.fy_start_date);
  if (!fyCalendar || fyCalendar.months.length !== 36) {
    throw new Error(`Invalid FY calendar start date: ${tenantKeyInfo.fy_start_date}`);
  }

  const refDateIso =
    options.asOfDate ??
    (existingRollups[0]?.updated_at ? String(existingRollups[0].updated_at).slice(0, 10) : null);

  const confirmedVectors = computeJobVectors({
    jobs,
    invoices,
    expenses,
    retainerPeriods,
    tenantKeyInfo,
    tabType: "confirmed",
  });
  const pipelineVectors = computeJobVectors({
    jobs,
    invoices,
    expenses,
    retainerPeriods,
    tenantKeyInfo,
    tabType: "pipeline",
    asOfDate: refDateIso,
  });

  const calcsRollups = computeCalcsRollups({
    confirmedVectors,
    pipelineVectors,
    tenantKeyInfo,
    fyCalendar,
  });

  const monthlyClientBreakdown = computeMonthlyClientBreakdown({
    confirmedVectors,
    pipelineVectors,
    tenantKeyInfo,
    fyCalendar,
  });

  const { recoveryRow226ByMonth } = computeRechargedExpensesByMonth({
    confirmedJobs: jobs,
    confirmedInvoices: invoices,
    fyCalendar,
  });

  const salariesSummaryOverrides = {
    ...extractSalariesSummaryOverridesFromRow_(nbToFindRow),
    ...(options.salariesSummaryOverrides || {}),
  };

  const salariesResult = computeSalariesRollups({
    employees,
    tenantKeyInfo,
    fyCalendar,
    summaryOverrides: salariesSummaryOverrides,
  });

  const budgetResult = computeBudgetModel({
    budgetItems,
    tenantKeyInfo,
    fyCalendar,
  });

  const nbToFindResult = computeNbToFind({
    nbToFindRow,
    budgetResult,
    calcsRollups,
    tenantKeyInfo,
    fyCalendar,
  });

  const perfStmts = existingStatements.filter((r) => r.statement_type === "performance");
  const dashStmts = existingStatements.filter((r) => r.statement_type === "dashboard");
  const gpStmts = existingStatements.filter((r) => r.statement_type === "gp_by_pl");

  const perfMeta = options.perfMeta || extractPerfMeta_(perfStmts);
  const dashboardMeta = options.dashboardMeta || extractDashboardMeta_(dashStmts, outgoingItems);
  const gpByPlMeta = options.gpByPlMeta || extractGpByPlMeta_(gpStmts);
  const outgoingsExtraMeta = options.outgoingsExtraMeta || extractOutgoingsExtraMeta_(nbToFindRow);
  const vatQIdx = computeVatQuarterIndex(tenantKeyInfo, fyCalendar);
  const vatOverrides = options.vatOverrides || extractVatInitialOverrides_(existingVatRows, vatQIdx);

  const outgoingsResult = computeOutgoingsRollups({
    outgoingItems,
    contractorEntries,
    salariesResult,
    calcsRollups,
    nbToFindResult,
    rechargedByMonth: recoveryRow226ByMonth,
    actualMonthFlags: perfMeta.actualMonthFlags,
    outgoingsExtraMeta,
    tenantKeyInfo,
    fyCalendar,
  });

  const performanceResult = computePerformance({
    calcsRollups,
    nbToFindResult,
    outgoingsResult,
    tenantKeyInfo,
    fyCalendar,
    perfMeta,
  });

  const dashboardResult = computeDashboard({
    performanceResult,
    calcsRollups,
    outgoingsResult,
    tenantKeyInfo,
    dashboardMeta,
  });

  const gpByPlResult = computeGpByPl({
    calcsRollups,
    outgoingsResult,
    dashboardResult,
    tenantKeyInfo,
    gpByPlMeta,
  });

  const vatResult = computeVat({
    calcsRollups,
    outgoingsResult,
    tenantKeyInfo,
    fyCalendar,
    vatOverrides,
  });

  const cashStaticMeta =
    options.cashStaticMeta || extractCashStaticMeta_(inputs.existingCashRows, cashAdjustments, calcsRollups);

  const cashResult = computeCash({
    calcsRollups,
    outgoingsResult,
    performanceResult,
    vatResult,
    cashAdjustments,
    cashStaticMeta,
    tenantKeyInfo,
    fyCalendar,
  });

  const year0Result = computeYear0({
    year0Lines: existingYear0Rows,
    tenantKeyInfo,
  });

  return {
    fyCalendar,
    tenantKeyInfo,
    confirmedVectors,
    pipelineVectors,
    calcsRollups,
    monthlyClientBreakdown,
    recoveryRow226ByMonth,
    salariesResult,
    budgetResult,
    nbToFindResult,
    outgoingsResult,
    performanceResult,
    dashboardResult,
    gpByPlResult,
    vatResult,
    cashResult,
    year0Result,
    meta: { vatOverrides, cashStaticMeta },
  };
}

// ============================================================================
// PERSISTENCE BUILDERS (Normalized SQL Tables)
// ============================================================================

async function upsertInChunks_(supabase, table, rows, onConflict) {
  if (!Array.isArray(rows) || rows.length === 0) return;
  for (let i = 0; i < rows.length; i += 250) {
    const chunk = rows.slice(i, i + 250);
    const { error } = await supabase.from(table).upsert(chunk, { onConflict });
    if (error) throw new Error(`${table} upsert failed: ${error.message}`);
  }
}

function buildStatementUpsertRows_(clientId, clientName, statementType, existingRows, computedRows, computedFyTotals, nowIso) {
  const existingByRow = new Map(existingRows.map((r) => [Number(r.row_index), r]));
  const out = [];

  for (const [rKey, arr36] of Object.entries(computedRows)) {
    const rNum = Number(rKey.slice(1));
    if (!Number.isInteger(rNum) || rNum <= 0) continue;
    const prev = existingByRow.get(rNum);
    if (!prev) continue; // Preserve existing schema/row topology verbatim

    const fy1 = arr36.slice(0, 12);
    const fy2 = arr36.slice(12, 24);
    const fy3 = arr36.slice(24, 36);
    const t1 = computedFyTotals?.[0]?.[rKey] ?? prev.fy1_total;
    const t2 = computedFyTotals?.[1]?.[rKey] ?? prev.fy2_total;
    const t3 = computedFyTotals?.[2]?.[rKey] ?? prev.fy3_total;

    const rawRow = Array.isArray(prev.raw_row) ? [...prev.raw_row] : new Array(50).fill("");
    for (let i = 0; i < 12; i++) {
      rawRow[6 + i] = fy1[i];
      rawRow[21 + i] = fy2[i];
      rawRow[36 + i] = fy3[i];
    }
    if (t1 !== null && t1 !== undefined) rawRow[19] = t1;
    if (t2 !== null && t2 !== undefined) rawRow[34] = t2;
    if (t3 !== null && t3 !== undefined) rawRow[49] = t3;

    out.push({
      client_id: clientId,
      client_name: clientName,
      statement_type: statementType,
      row_index: rNum,
      section: prev.section || "",
      line_label: prev.line_label || "",
      fy1_months: fy1,
      fy1_total: typeof t1 === "number" && Number.isFinite(t1) ? t1 : null,
      fy2_months: fy2,
      fy2_total: typeof t2 === "number" && Number.isFinite(t2) ? t2 : null,
      fy3_months: fy3,
      fy3_total: typeof t3 === "number" && Number.isFinite(t3) ? t3 : null,
      raw_row: rawRow,
      updated_at: nowIso,
    });
  }
  return out;
}

/**
 * Executes pure relational calculation for `clientId` and optionally persists updated rows
 * back to `pulse_job_monthly_rollups`, `pulse_financial_statements`, `pulse_vat_schedules`,
 * and `pulse_cashflow_lines`.
 */
export async function recalculateClientPureRelational({
  clientId,
  clientName = "",
  persist = false,
  asOfDate = null,
  salariesSummaryOverrides = null,
} = {}) {
  const supabase = getSupabaseAdmin();
  if (!supabase) throw new Error("Supabase admin client unavailable.");

  const inputs = await loadPureRelationalInputs(supabase, clientId);
  const resolvedName = clientName || inputs.clientName;
  const result = runPureRelationalCalculation(inputs, {
    asOfDate,
    ...(salariesSummaryOverrides ? { salariesSummaryOverrides } : {}),
  });

  if (!persist) {
    return { ok: true, persisted: false, clientId, clientName: resolvedName, inputs, result };
  }

  const nowIso = new Date().toISOString();

  // 1. Update pulse_job_monthly_rollups
  const rollupByYm = new Map((inputs.existingRollups || []).map((r) => [String(r.iso_month || "").trim(), r]));
  const rollupUpserts = result.calcsRollups.map((cr, idx) => {
    const prev = rollupByYm.get(cr.ym) || inputs.existingRollups?.[idx];
    const mIdx = prev ? Number(prev.month_index) : idx + 1;
    const rawRow = Array.isArray(prev?.raw_row) ? [...prev.raw_row] : [];
    rawRow[0] = result.fyCalendar.months[idx].startSerial;
    rawRow[4] = cr.pipeline_revenue;
    rawRow[5] = cr.pipeline_income;
    rawRow[7] = cr.pipeline_direct_costs;
    rawRow[10] = cr.confirmed_revenue;
    rawRow[11] = cr.confirmed_net_income;
    rawRow[12] = cr.confirmed_direct_costs;
    rawRow[16] = cr.pipeline_cash_in;
    rawRow[17] = cr.confirmed_cash_in;
    rawRow[21] = cr.pipeline_output_vat_on_inv_sent;
    rawRow[22] = cr.pipeline_input_vat_on_cost_rec;
    rawRow[23] = cr.confirmed_output_vat_on_inv_sent;
    rawRow[24] = cr.confirmed_input_vat_on_cost_rec;
    rawRow[26] = cr.pipeline_direct_costs_out;
    rawRow[27] = cr.confirmed_direct_costs_out;
    rawRow[29] = cr.pipeline_output_vat_on_cash_in;
    rawRow[30] = cr.pipeline_input_vat_on_cost_paid;
    rawRow[31] = cr.confirmed_output_vat_on_cash_in;
    rawRow[32] = cr.confirmed_input_vat_on_cost_paid;
    return {
      client_id: clientId,
      client_name: resolvedName,
      month_index: mIdx,
      month_serial: result.fyCalendar.months[idx].startSerial,
      iso_month: cr.ym,
      confirmed_revenue: cr.confirmed_revenue,
      confirmed_net_income: cr.confirmed_net_income,
      confirmed_direct_costs: cr.confirmed_direct_costs,
      pipeline_revenue: cr.pipeline_revenue,
      pipeline_income: cr.pipeline_income,
      pipeline_direct_costs: cr.pipeline_direct_costs,
      confirmed_cash_in: cr.confirmed_cash_in,
      pipeline_cash_in: cr.pipeline_cash_in,
      confirmed_direct_costs_out: cr.confirmed_direct_costs_out,
      pipeline_direct_costs_out: cr.pipeline_direct_costs_out,
      raw_row: rawRow,
      updated_at: nowIso,
    };
  });

  // 2. Statements (`performance`, `dashboard`, `gp_by_pl`)
  const stmtUpserts = [
    ...buildStatementUpsertRows_(
      clientId,
      resolvedName,
      "performance",
      inputs.existingStatements.filter((r) => r.statement_type === "performance"),
      result.performanceResult.rows,
      result.performanceResult.fyTotals,
      nowIso
    ),
    ...buildStatementUpsertRows_(
      clientId,
      resolvedName,
      "dashboard",
      inputs.existingStatements.filter((r) => r.statement_type === "dashboard"),
      result.dashboardResult.rows,
      result.dashboardResult.fyTotals,
      nowIso
    ),
    ...buildStatementUpsertRows_(
      clientId,
      resolvedName,
      "gp_by_pl",
      inputs.existingStatements.filter((r) => r.statement_type === "gp_by_pl"),
      result.gpByPlResult.rows,
      null,
      nowIso
    ),
  ];

  // 3. VAT rows
  const vatByRow = new Map((inputs.existingVatRows || []).map((r) => [Number(r.row_index), r]));
  const vatUpserts = [];
  for (const [rKey, arr36] of Object.entries(result.vatResult.rows)) {
    const rNum = Number(rKey.slice(1));
    const prev = vatByRow.get(rNum);
    if (!prev) continue;
    const rawRow = Array.isArray(prev.raw_row) ? [...prev.raw_row] : new Array(48).fill("");
    for (let i = 0; i < 12; i++) {
      rawRow[6 + i] = arr36[i];
      rawRow[21 + i] = arr36[12 + i];
      rawRow[36 + i] = arr36[24 + i];
    }
    vatUpserts.push({
      client_id: clientId,
      client_name: resolvedName,
      row_index: rNum,
      scheme: prev.scheme || "",
      line_label: prev.line_label || "",
      fy1_months: arr36.slice(0, 12),
      fy2_months: arr36.slice(12, 24),
      fy3_months: arr36.slice(24, 36),
      raw_row: rawRow,
      updated_at: nowIso,
    });
  }

  // 4. Cashflow rows
  const cashByRow = new Map((inputs.existingCashRows || []).map((r) => [Number(r.row_index), r]));
  const cashUpserts = [];
  for (const [rKey, arr36] of Object.entries(result.cashResult.rows)) {
    const rNum = Number(rKey.slice(1));
    const prev = cashByRow.get(rNum);
    if (!prev) continue;
    const rawRow = Array.isArray(prev.raw_row) ? [...prev.raw_row] : new Array(37).fill("");
    for (let m = 0; m < 36; m++) rawRow[1 + m] = arr36[m];
    cashUpserts.push({
      client_id: clientId,
      client_name: resolvedName,
      row_index: rNum,
      section: prev.section || (rNum >= 43 ? "including_pipeline" : "excluding_pipeline"),
      line_label: prev.line_label || "",
      monthly_values: arr36,
      raw_row: rawRow,
      updated_at: nowIso,
    });
  }

  await Promise.all([
    upsertInChunks_(supabase, "pulse_job_monthly_rollups", rollupUpserts, "client_id,month_index"),
    upsertInChunks_(supabase, "pulse_financial_statements", stmtUpserts, "client_id,statement_type,row_index"),
    upsertInChunks_(supabase, "pulse_vat_schedules", vatUpserts, "client_id,row_index"),
    upsertInChunks_(supabase, "pulse_cashflow_lines", cashUpserts, "client_id,row_index"),
  ]);

  return {
    ok: true,
    persisted: true,
    clientId,
    clientName: resolvedName,
    counts: {
      rollups: rollupUpserts.length,
      statements: stmtUpserts.length,
      vat: vatUpserts.length,
      cash: cashUpserts.length,
    },
    result,
  };
}

/**
 * Shadow parity comparator comparing pure relational outputs against currently stored
 * normalized Postgres rows (`pulse_financial_statements`, `pulse_vat_schedules`, `pulse_cashflow_lines`, `pulse_year0_lines`).
 */
export function comparePureRelationalWithStored({ inputs, result, tolerance = 0.01 }) {
  const diffs = [];
  const checkCell = (tab, rowNum, period, actual, expected, isRatio = false) => {
    const aBlank = actual === "" || actual === null || actual === undefined;
    const eBlank = expected === "" || expected === null || expected === undefined;
    if (aBlank && eBlank) return;
    const aNum = toNumOrZero(actual);
    const eNum = toNumOrZero(expected);
    if (aBlank && Math.abs(eNum) <= tolerance) return;
    if (eBlank && Math.abs(aNum) <= tolerance) return;
    const diff = Math.abs(aNum - eNum);
    const lim = isRatio ? 0.0005 : tolerance;
    if (diff > lim) {
      diffs.push({ tab, rowNum, period, expected: eNum, actual: aNum, diff, isRatio });
    }
  };

  const RATIO_ROWS_PERF = new Set([37, 45, 49, 51, 78, 81, 83]);
  const RATIO_ROWS_DASH = new Set([20, 28, 32, 34, 42, 46, 48, 52, 69, 75, 109, 114, 124, 132, 140, 148]);
  const RATIO_ROWS_GP = new Set([57, 75, 93, 111]);

  const compareStmts = (tabLabel, stmtType, computedRows, computedFyTotals, ratioSet) => {
    const byR = new Map(
      (inputs.existingStatements || [])
        .filter((r) => r.statement_type === stmtType)
        .map((r) => [Number(r.row_index), r])
    );
    for (const [rKey, arr36] of Object.entries(computedRows)) {
      const rNum = Number(rKey.slice(1));
      const base = byR.get(rNum);
      if (!base) continue;
      const isRatio = ratioSet.has(rNum);
      for (let m = 0; m < 36; m++) {
        const fy = Math.floor(m / 12);
        const band = fy === 0 ? base.fy1_months : fy === 1 ? base.fy2_months : base.fy3_months;
        const exp = Array.isArray(band) ? band[m % 12] : "";
        checkCell(tabLabel, rNum, `M${m}`, arr36[m], exp, isRatio);
      }
      if (computedFyTotals) {
        const expTotals = [base.fy1_total, base.fy2_total, base.fy3_total];
        for (let fy = 0; fy < 3; fy++) {
          const actTot = computedFyTotals[fy]?.[rKey];
          if (actTot !== undefined && expTotals[fy] !== null && expTotals[fy] !== undefined) {
            checkCell(tabLabel, rNum, `FY${fy + 1}_tot`, actTot, expTotals[fy], isRatio);
          }
        }
      }
    }
  };

  compareStmts("Performance", "performance", result.performanceResult.rows, result.performanceResult.fyTotals, RATIO_ROWS_PERF);
  compareStmts("Dashboard", "dashboard", result.dashboardResult.rows, result.dashboardResult.fyTotals, RATIO_ROWS_DASH);
  compareStmts("GPbyPL", "gp_by_pl", result.gpByPlResult.rows, null, RATIO_ROWS_GP);

  // VAT
  const vatByR = new Map((inputs.existingVatRows || []).map((r) => [Number(r.row_index), r]));
  for (const [rKey, arr36] of Object.entries(result.vatResult.rows)) {
    const rNum = Number(rKey.slice(1));
    const base = vatByR.get(rNum);
    if (!base) continue;
    for (let m = 0; m < 36; m++) {
      const fy = Math.floor(m / 12);
      const band = fy === 0 ? base.fy1_months : fy === 1 ? base.fy2_months : base.fy3_months;
      const exp = Array.isArray(band) ? band[m % 12] : "";
      checkCell("VAT", rNum, `M${m}`, arr36[m], exp, false);
    }
  }

  // Cash
  const cashByR = new Map((inputs.existingCashRows || []).map((r) => [Number(r.row_index), r]));
  for (const [rKey, arr36] of Object.entries(result.cashResult.rows)) {
    const rNum = Number(rKey.slice(1));
    if (rNum === 23 || rNum === 65) continue; // String indicator "VAT"
    const base = cashByR.get(rNum);
    if (!base) continue;
    for (let m = 0; m < 36; m++) {
      const exp = Array.isArray(base.monthly_values) ? base.monthly_values[m] : base.raw_row?.[m + 1];
      checkCell("Cash", rNum, `M${m}`, arr36[m], exp, false);
    }
  }

  // Year0Data
  const y0ByR = new Map((inputs.existingYear0Rows || []).map((r) => [Number(r.row_index), r]));
  for (const [rKey, arr12] of Object.entries(result.year0Result.rows)) {
    if (!/^R\d+$/.test(rKey)) continue;
    const rNum = Number(rKey.slice(1));
    const base = y0ByR.get(rNum);
    if (!base) continue;
    const isRatio = rNum === 20 || rNum === 28 || rNum === 32 || rNum === 34 || rNum === 53 || rNum === 59;
    for (let m = 0; m < 12; m++) {
      const exp = Array.isArray(base.fy0_months) ? base.fy0_months[m] : base.raw_row?.[6 + m];
      checkCell("Year0Data", rNum, `Y0_M${m}`, arr12[m], exp, isRatio);
    }
  }

  const maxDiffByTab = {
    Performance: 0,
    Dashboard: 0,
    GPbyPL: 0,
    VAT: 0,
    Cash: 0,
    Year0Data: 0,
  };
  for (const d of diffs) {
    if (!d.isRatio && d.diff > maxDiffByTab[d.tab]) maxDiffByTab[d.tab] = d.diff;
  }

  return { ok: diffs.length === 0, diffCount: diffs.length, maxDiffByTab, diffs };
}
