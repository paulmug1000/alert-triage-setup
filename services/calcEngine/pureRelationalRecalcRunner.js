// Split module from services/calcEngine/pureRelationalCalcEngine.js — verbatim extraction (no logic changes).

import crypto from "crypto";
import { getSupabaseAdmin } from "../supabaseClient.js";
import { checkStage3SchemaStatus } from "../stage3SchemaStatus.js";
import { checkStage5SchemaStatus } from "../stage5SchemaStatus.js";
import { isMissingStage7RpcError } from "../stage7SchemaStatus.js";
import { checkPhase12Stage2SchemaStatus, resetPhase12Stage2SchemaStatusCache } from "../phase12SchemaStatus.js";
import { checkHorizonSchemaStatus } from "../tenantKeyInfoService.js";
import { computeJobPeriodRecognitions } from "./jobVectors.js";
import { SYSTEM_BUDGET_COMM_DELIVERY_NAME, SYSTEM_BUDGET_COMM_NONDELIVERY_NAME, isBudgetPerFyEnabled, isPerFyBudgetSection, isSystemBudgetCommissionExpenseItem, normalizeAssumedDirectCostsByFy, normalizeBudgetCommissionsByFy } from "../../utils/budgetCalcHelper.js";
import { buildCanonicalStatementSkeletonRows, buildCanonicalVatSkeletonRows, buildCanonicalYear0SkeletonRows } from "./canonicalStatementSkeletons.js";
import { colIdxForMonth36, toNumOrZero } from "./outgoingsCalc.js";
import { NB_CASH_METRIC_KEYS } from "./nbCashSeriesCalc.js";
import { CASH_ROW_TO_SEMANTIC } from "../semanticFormulaService.js";
import { tryCaptureDeferredPureRecalc_ } from "../deferredCommitAndRecalcCoordinator.js";
import { CASH_ROW_LABELS, DAG_DOMAIN_ALIASES, _inFlightPersistRecalcByClient, _pendingPersistRecalcByClient, acquireClientRecalcRedisLock_, buildStatementInputsForDag_, buildStatementUpsertRows_, buildYear0Yms_, clearDagStateStale_, computeClientCalendarBucket, consumePendingDirtyDomains_, expandDirtyDagClosure_, fetchPaginatedByClientId_, fetchPaginatedMetricSeriesByScopes, isBlankMetricCell_, isDagStateStale_, isTransientPostgrestError_, loadPureRelationalInputs, markClientRelationalInputsClean_, markClientRelationalInputsDirty, markDagStateStale_, mergeDirtyDomains_, packDomainVectorsForStorage_, parseRollupHeaderStartYm_, readCurrentRecalcSeqs_, recordSupersededDirtyDomains_, refreshRow1MonthHeaders_, releaseClientRecalcRedisLock_, renewClientRecalcRedisLock_, runPureRelationalCalculation, serializeDomainVectorsForDag_, unpackDomainVectorsFromStorage_, upsertInChunks_ } from "./pureRelationalCalcEngine.js";

if (typeof window !== "undefined") {
  throw new Error("SECURITY VIOLATION: services/calcEngine/pureRelationalRecalcRunner.js must never run in browser code.");
}

function buildContinuousMetricSeriesRows_({
  clientId,
  clientName,
  scenarioId = "base",
  result,
  inputs,
  scopes,
  nowIso,
}) {
  const fyMonths = result?.fyCalendar?.months || [];
  const fyCount = Math.max(1, Number(result?.fyCalendar?.fyCount) || 3);
  const y0Yms = buildYear0Yms_(result?.fyCalendar?.fyStartIso);
  const dedup = new Map();

  const pushCell = (scope, metricKey, plKey, periodYm, rowIndex, lineLabel, val) => {
    if (!scope || !metricKey || !periodYm || isBlankMetricCell_(val)) return;
    let numericValue = null;
    let textValue = null;
    if (typeof val === "number") {
      if (!Number.isFinite(val)) return;
      numericValue = val;
    } else {
      const s = String(val).trim();
      if (!s) return;
      if (/^[-+]?\d+(\.\d+)?([eE][-+]?\d+)?$/.test(s)) {
        const n = Number(s);
        if (!Number.isFinite(n)) return;
        numericValue = n;
      } else {
        textValue = s;
      }
    }
    const cleanPl = String(plKey || "");
    const dk = `${scope}::${metricKey}::${cleanPl}::${periodYm}`;
    dedup.set(dk, {
      client_id: clientId,
      client_name: clientName,
      scenario_id: scenarioId,
      statement_scope: scope,
      metric_key: String(metricKey),
      product_line_key: cleanPl,
      period_ym: String(periodYm),
      row_index: rowIndex ?? null,
      line_label: String(lineLabel || ""),
      numeric_value: numericValue,
      text_value: textValue,
      metadata: {},
      updated_at: nowIso,
    });
  };

  const stmtLabelLookup = (stmtType) => {
    const m = new Map();
    for (const sk of buildCanonicalStatementSkeletonRows({ statementType: stmtType })) {
      if (sk?.row_index && sk.line_label) m.set(Number(sk.row_index), sk.line_label);
    }
    for (const r of inputs?.existingStatements || []) {
      if (r.statement_type === stmtType && r.row_index && (r.line_label || !m.has(Number(r.row_index)))) {
        m.set(Number(r.row_index), r.line_label || "");
      }
    }
    return m;
  };

  const emitRowSeries = (scope, rowsObj, fyTotalsArr, labelByRowMap) => {
    for (const [rKey, arrN] of Object.entries(rowsObj || {})) {
      if (!/^R\d+$/.test(rKey) || !Array.isArray(arrN)) continue;
      const rNum = Number(rKey.slice(1));
      const lbl = labelByRowMap?.get(rNum) || (scope === "cashflow" ? CASH_ROW_LABELS[rNum] || "" : "");
      for (let m = 0; m < fyMonths.length; m++) {
        const ym = fyMonths[m]?.ym;
        if (ym) pushCell(scope, rKey, "", ym, rNum, lbl, arrN[m]);
      }
    }
    if (Array.isArray(fyTotalsArr)) {
      for (let fy = 0; fy < Math.min(fyCount, fyTotalsArr.length); fy++) {
        const fyStartYm = fyMonths[fy * 12]?.ym;
        if (!fyStartYm || !fyTotalsArr[fy]) continue;
        const fyKey = `FY:${fyStartYm}`;
        for (const [rKey, tot] of Object.entries(fyTotalsArr[fy])) {
          if (!/^R\d+$/.test(rKey)) continue;
          const rNum = Number(rKey.slice(1));
          const lbl = labelByRowMap?.get(rNum) || "";
          pushCell(scope, rKey, "", fyKey, rNum, lbl, tot);
        }
      }
    }
  };

  if (scopes.has("performance")) {
    emitRowSeries("performance", result.performanceResult?.rows, result.performanceResult?.fyTotals, stmtLabelLookup("performance"));
  }
  if (scopes.has("dashboard")) {
    const dashLabels = stmtLabelLookup("dashboard");
    emitRowSeries("dashboard", result.dashboardResult?.rows, result.dashboardResult?.fyTotals, dashLabels);
    const byPl = result.dashboardResult?.byProductLine;
    if (byPl && Array.isArray(byPl.productLines)) {
      const mFields = [
        ["pl:confirmed_retainer", "confirmedRetainer"],
        ["pl:pipeline_retainer", "pipelineRetainer"],
        ["pl:confirmed_project", "confirmedProject"],
        ["pl:pipeline_project", "pipelineProject"],
        ["pl:total_sales", "totalSales"],
        ["pl:share_pct", "sharePct"],
      ];
      for (const pl of byPl.productLines) {
        const lbl = byPl.labelsByPl?.[pl] || pl;
        const mo = byPl.monthly?.[pl];
        if (!mo) continue;
        for (const [mKey, prop] of mFields) {
          const arr = mo[prop];
          if (!Array.isArray(arr)) continue;
          for (let m = 0; m < fyMonths.length; m++) {
            const ym = fyMonths[m]?.ym;
            const v = arr[m];
            if (ym && Math.abs(toNumOrZero(v)) > 1e-9) {
              pushCell("dashboard", mKey, pl, ym, null, lbl, v);
            }
          }
        }
        for (let fy = 0; fy < Math.min(fyCount, (byPl.fyTotals || []).length); fy++) {
          const fyStartYm = fyMonths[fy * 12]?.ym;
          const fyData = byPl.fyTotals?.[fy]?.[pl];
          if (!fyStartYm || !fyData) continue;
          const fyKey = `FY:${fyStartYm}`;
          for (const [mKey, prop] of mFields) {
            const v = fyData[prop];
            if (Math.abs(toNumOrZero(v)) > 1e-9) {
              pushCell("dashboard", mKey, pl, fyKey, null, lbl, v);
            }
          }
        }
      }
    }
  }
  if (scopes.has("gp_by_pl")) {
    emitRowSeries("gp_by_pl", result.gpByPlResult?.rows, result.gpByPlResult?.fyTotals, stmtLabelLookup("gp_by_pl"));
    const byPl = result.gpByPlResult?.byProductLine;
    if (byPl && Array.isArray(byPl.productLines)) {
      const gpFields = [
        ["gp_pl:sal_alloc", "salAlloc"],
        ["gp_pl:div_alloc", "divAlloc"],
        ["gp_pl:contr_alloc", "contrAlloc"],
        ["gp_pl:staff_alloc", "staffAlloc"],
        ["gp_pl:exp_alloc", "expAlloc"],
        ["gp_pl:retainer_sales", "retainerSales"],
        ["gp_pl:project_sales", "projectSales"],
        ["gp_pl:total_sales", "totalSales"],
        ["gp_pl:delivery_staff", "deliveryStaff"],
        ["gp_pl:delivery_expenses", "deliveryExpenses"],
        ["gp_pl:direct_costs", "directCosts"],
        ["gp_pl:total_cos", "totalCos"],
        ["gp_pl:gross_profit", "grossProfit"],
        ["gp_pl:gp_margin", "gpMargin"],
      ];
      for (const pl of byPl.productLines) {
        const lbl = byPl.labelsByPl?.[pl] || pl;
        const mo = byPl.metricsByPl?.[pl];
        if (!mo) continue;
        for (const [mKey, prop] of gpFields) {
          const arr = mo[prop];
          if (!Array.isArray(arr)) continue;
          for (let m = 0; m < fyMonths.length; m++) {
            const ym = fyMonths[m]?.ym;
            const v = arr[m];
            if (ym && Math.abs(toNumOrZero(v)) > 1e-9) {
              pushCell("gp_by_pl", mKey, pl, ym, null, lbl, v);
            }
          }
        }
        for (let fy = 0; fy < Math.min(fyCount, (byPl.fyTotals || []).length); fy++) {
          const fyStartYm = fyMonths[fy * 12]?.ym;
          const fyData = byPl.fyTotals?.[fy]?.[pl];
          if (!fyStartYm || !fyData) continue;
          const fyKey = `FY:${fyStartYm}`;
          for (const [mKey, prop] of gpFields) {
            const v = fyData[prop];
            if (Math.abs(toNumOrZero(v)) > 1e-9) {
              pushCell("gp_by_pl", mKey, pl, fyKey, null, lbl, v);
            }
          }
        }
      }
    }
  }
  if (scopes.has("vat")) {
    const vatLabelMap = new Map();
    for (const sk of buildCanonicalVatSkeletonRows()) {
      if (sk?.row_index && sk.line_label) vatLabelMap.set(Number(sk.row_index), sk.line_label);
    }
    for (const r of inputs?.existingVatRows || []) {
      if (r?.row_index && (r.line_label || !vatLabelMap.has(Number(r.row_index)))) {
        vatLabelMap.set(Number(r.row_index), r.line_label || "");
      }
    }
    const vatFyTotals = Array.from({ length: fyCount }, (_, fy) => {
      const s = fy * 12;
      const e = s + 12;
      const out = {};
      for (const [rKey, arrN] of Object.entries(result.vatResult?.rows || {})) {
        if (Array.isArray(arrN)) out[rKey] = arrN.slice(s, e).reduce((acc, v) => acc + toNumOrZero(v), 0);
      }
      return out;
    });
    emitRowSeries("vat", result.vatResult?.rows, vatFyTotals, vatLabelMap);
  }
  if (scopes.has("cashflow")) {
    const cashLabelMap = new Map((inputs?.existingCashRows || []).map((r) => [Number(r.row_index), r.line_label || ""]));
    emitRowSeries("cashflow", result.cashResult?.rows, null, cashLabelMap);
    const nbSeries = result.nbCashResult?.series;
    if (nbSeries && result.nbCashResult?.hasAnyNb) {
      const NB_LABELS = {
        nb_cash_in: "New business cash incoming",
        nb_direct_costs_out: "New business direct costs outgoing",
        nb_making_up_cos_delta: "New business making up cost of sales delta",
        nb_vat_delta: "New business VAT delta",
        nb_profit_share_delta: "New business profit share delta",
        nb_corp_tax_delta: "New business corporation tax delta",
        nb_net_cash_delta: "New business net cash delta",
        nb_cumulative_cash_delta: "New business cumulative cash delta",
      };
      for (const mk of NB_CASH_METRIC_KEYS) {
        const arr = nbSeries[mk];
        if (!Array.isArray(arr)) continue;
        for (let m = 0; m < fyMonths.length; m++) {
          const ym = fyMonths[m]?.ym;
          const v = arr[m];
          if (ym && Math.abs(toNumOrZero(v)) > 1e-6) {
            pushCell("cashflow", mk, "", ym, null, NB_LABELS[mk] || mk, v);
          }
        }
      }
    }
  }
  if (scopes.has("budget")) {
    const CANONICAL_BUDGET_LABELS = {
      3: "Revenue",
      5: "Confirmed revenue",
      6: "Pipeline revenue",
      7: "New business to find",
      8: "Other revenue",
      9: "Other revenue",
      11: "Total revenue",
      13: "Direct costs",
      15: "Gross revenue after direct costs",
      21: "Confirmed income",
      22: "Pipeline income",
      23: "New business to find",
      24: "Other income",
      25: "Other income",
      27: "Total income",
      29: "Staff costs - delivery",
      30: "Direct costs",
      31: "Other expenses - delivery",
      32: "Other costs of sale",
      33: "Making up CoS",
      35: "Total costs of sale",
      36: "Gross profit",
      37: "Gross profit margin",
      39: "Overheads",
      40: "Staff costs - non-delivery",
      41: "Other expenses - non-delivery",
      42: "Other overheads",
      44: "Total overheads",
      45: "Overheads as % of revenue",
      47: "Operating profit",
      49: "Operating profit %",
    };
    const budgetLabelMap = new Map(Object.entries(CANONICAL_BUDGET_LABELS).map(([k, v]) => [Number(k), v]));
    const budRows = inputs?.nbToFindRow?.budget_rollups?.rows;
    if (budRows && typeof budRows === "object") {
      for (const [r0Key, rowObj] of Object.entries(budRows)) {
        const rn = Number(r0Key) + 1;
        const lbl = String(rowObj?.["0"] || "").trim();
        if (Number.isInteger(rn) && rn > 0 && lbl) budgetLabelMap.set(rn, lbl);
      }
    }
    for (const bi of inputs?.budgetItems || []) {
      const rn = Number(bi?.sheet_row_num);
      const nm = String(bi?.name || "").trim();
      if (Number.isInteger(rn) && rn > 0 && nm) budgetLabelMap.set(rn, nm);
    }
    emitRowSeries("budget", result.budgetResult?.rows, result.budgetResult?.fyTotals, budgetLabelMap);
  }
  if (scopes.has("nb_to_find")) {
    emitRowSeries("nb_to_find", result.nbToFindResult, null, new Map());
  }
  if (scopes.has("calcs")) {
    const calcFields = [
      "confirmed_revenue",
      "confirmed_net_income",
      "confirmed_direct_costs",
      "pipeline_revenue",
      "pipeline_income",
      "pipeline_direct_costs",
      "confirmed_cash_in",
      "pipeline_cash_in",
      "confirmed_direct_costs_out",
      "pipeline_direct_costs_out",
    ];
    for (const cr of result.calcsRollups || []) {
      if (!cr?.ym) continue;
      for (const fk of calcFields) {
        const val = toNumOrZero(cr[fk]);
        if (val !== 0) pushCell("calcs", fk, "", cr.ym, null, fk, val);
      }
    }
  }
  if (scopes.has("year0") && y0Yms.length === 12) {
    const hasExistingY0 = Array.isArray(inputs?.existingYear0Rows) && inputs.existingYear0Rows.length > 0;
    const effY0 = hasExistingY0
      ? inputs.existingYear0Rows
      : buildCanonicalYear0SkeletonRows({ clientId, clientName, nowIso });
    const compY0Rows = result.year0Result?.rows || {};
    const compY0Tots = result.year0Result?.totals || {};
    const y0StartKey = `FY:${y0Yms[0]}`;
    const y0Handled = new Set();
    for (const row of effY0) {
      const rn = Number(row.row_index);
      if (!Number.isInteger(rn) || rn <= 1) continue;
      const rKey = `R${rn}`;
      y0Handled.add(rn);
      const arr12 = Array.isArray(compY0Rows[rKey]) ? compY0Rows[rKey] : row.fy0_months;
      if (Array.isArray(arr12)) {
        for (let m = 0; m < 12; m++) {
          pushCell("year0", rKey, "", y0Yms[m], rn, row.line_label || "", arr12[m]);
        }
      }
      const totVal = Object.prototype.hasOwnProperty.call(compY0Tots, rKey) ? compY0Tots[rKey] : row.fy0_total;
      if (totVal !== null && totVal !== undefined && totVal !== "") {
        pushCell("year0", rKey, "", y0StartKey, rn, row.line_label || "", totVal);
      }
    }
    for (const [rKey, arr12] of Object.entries(compY0Rows)) {
      if (!/^R\d+$/.test(rKey)) continue;
      const rn = Number(rKey.slice(1));
      if (y0Handled.has(rn) || !Array.isArray(arr12)) continue;
      for (let m = 0; m < 12; m++) {
        pushCell("year0", rKey, "", y0Yms[m], rn, "", arr12[m]);
      }
      if (Object.prototype.hasOwnProperty.call(compY0Tots, rKey)) {
        pushCell("year0", rKey, "", y0StartKey, rn, "", compY0Tots[rKey]);
      }
    }
  }
  if (scopes.has("outgoings") && result.outgoingsResult && typeof result.outgoingsResult === "object") {
    const outgSrc =
      result.outgoingsResult.rows && typeof result.outgoingsResult.rows === "object"
        ? result.outgoingsResult.rows
        : result.outgoingsResult;
    const OUTG_SCOPE_LABELS = {
      R111: "Making up cost of sales",
      R113: "Contractors - delivery",
      R114: "Contractors - non-delivery",
      R120: "Delivery dividends",
      R121: "Non-delivery dividends",
      R225: "Recharged expenses forecast",
      R226: "Recharged expenses recovery",
      R227: "Total delivery overheads",
      R228: "Total non-delivery overheads",
      R242: "Contractors cash",
      R246: "Contractors forecast cash ex M-CoS",
      R247: "Contractors notes cash ex M-CoS",
      R250: "Other overheads cash",
      R273: "Non-operating income total",
      R293: "Non-operating expenses total",
      R304: "Actual cash VAT expense override",
      R305: "Actual accrual VAT expense override",
    };
    const outgLabelMap = new Map(Object.entries(OUTG_SCOPE_LABELS).map(([k, v]) => [Number(k.slice(1)), v]));
    const outgRowsFiltered = {};
    for (const k of Object.keys(OUTG_SCOPE_LABELS)) {
      if (Array.isArray(outgSrc[k])) outgRowsFiltered[k] = outgSrc[k];
    }
    const outgFyTotals = Array.isArray(result.outgoingsResult.fyTotals)
      ? result.outgoingsResult.fyTotals
      : Array.from({ length: fyCount }, (_, fy) => {
          const s = fy * 12;
          const e = s + 12;
          const out = {};
          for (const [rKey, arrN] of Object.entries(outgRowsFiltered)) {
            if (Array.isArray(arrN)) {
              out[rKey] = Math.round(arrN.slice(s, e).reduce((acc, v) => acc + toNumOrZero(v), 0) * 100) / 100;
            }
          }
          return out;
        });
    emitRowSeries("outgoings", outgRowsFiltered, outgFyTotals, outgLabelMap);
  }
  if (scopes.has("salaries") && result.salariesResult && typeof result.salariesResult === "object") {
    if (Array.isArray(result.salariesResult.monthlyRollups) && result.salariesResult.monthlyRollups.length > 0) {
      const SAL_ROLLUP_FIELDS = [
        ["R60", "grossStaffCost", 60, "Gross staff cost"],
        ["O60", "deliveryGrossStaffCost", 60, "Delivery gross staff cost"],
        ["Q60", "nonDeliveryGrossStaffCost", 60, "Non-delivery gross staff cost"],
        ["R62", "netDeliveryStaffCost", 62, "Net delivery staff cost"],
        ["R63", "netNonDeliveryStaffCost", 63, "Net non-delivery staff cost"],
        ["R65", "eaAnnualReset", 65, "EA annual reset"],
        ["R66", "eaAvailable", 66, "EA available"],
        ["R67", "eaClaimed", 67, "EA claimed"],
        ["R68", "erNicPayable", 68, "Employer NIC payable"],
        ["R69", "eaRemaining", 69, "EA remaining"],
        ["R71", "hmrcPayable", 71, "HMRC payable"],
        ["R73", "netPayCash", 73, "Net pay cash"],
        ["R74", "hmrcCash", 74, "HMRC cash"],
        ["R75", "pensionCash", 75, "Pension cash"],
        ["R77", "totalSalariesCash", 77, "Total salaries cash"],
        ["emp_comm_gross", "empCommGrossStaffCost", null, "Employee commission gross cost"],
        ["emp_comm_net_del", "empCommNetDeliveryStaffCost", null, "Employee commission net delivery cost"],
        ["emp_comm_net_non_del", "empCommNetNonDeliveryStaffCost", null, "Employee commission net non-delivery cost"],
      ];
      for (const mr of result.salariesResult.monthlyRollups) {
        const ym = mr?.ym || fyMonths[mr?.monthIndex]?.ym;
        if (!ym) continue;
        for (const [mKey, prop, rNum, lbl] of SAL_ROLLUP_FIELDS) {
          const val = mr[prop];
          if (val !== undefined && val !== null && val !== "" && Number.isFinite(Number(val))) {
            pushCell("salaries", mKey, "", ym, rNum, lbl, Number(val));
          }
        }
      }
      for (let fy = 0; fy < fyCount; fy++) {
        const fyStartYm = fyMonths[fy * 12]?.ym;
        if (!fyStartYm) continue;
        const fyKey = `FY:${fyStartYm}`;
        const slice = result.salariesResult.monthlyRollups.slice(fy * 12, fy * 12 + 12);
        if (slice.length === 0) continue;
        for (const [mKey, prop, rNum, lbl] of SAL_ROLLUP_FIELDS) {
          let sum = 0;
          let hasNum = false;
          for (const mr of slice) {
            const v = mr?.[prop];
            if (v !== undefined && v !== null && v !== "" && Number.isFinite(Number(v))) {
              sum += Number(v);
              hasNum = true;
            }
          }
          if (hasNum) pushCell("salaries", mKey, "", fyKey, rNum, lbl, Math.round(sum * 100) / 100);
        }
      }
    } else if (result.salariesResult.rows && typeof result.salariesResult.rows === "object") {
      const salLabelMap = new Map();
      for (const rKey of Object.keys(result.salariesResult.rows)) {
        if (/^R\d+$/.test(rKey)) salLabelMap.set(Number(rKey.slice(1)), `Salaries ${rKey}`);
      }
      emitRowSeries("salaries", result.salariesResult.rows, result.salariesResult.fyTotals, salLabelMap);
    }
  }

  return [...dedup.values()];
}

export async function deleteIdsInChunks_(
  supabase,
  table,
  clientId,
  ids,
  { retryDelaysMs = [400, 1200] } = {}
) {
  if (!Array.isArray(ids) || ids.length === 0) return;
  const maxAttempts = 1 + (Array.isArray(retryDelaysMs) ? retryDelaysMs.length : 0);
  for (let i = 0; i < ids.length; i += 250) {
    const chunk = ids.slice(i, i + 250);
    for (let attempt = 0; attempt < maxAttempts; attempt++) {
      try {
        const { error } = await supabase.from(table).delete().eq("client_id", clientId).in("id", chunk);
        if (!error) break;
        if (!isTransientPostgrestError_(error) || attempt >= maxAttempts - 1) {
          throw new Error(`${table} delete failed: ${error.message}`);
        }
      } catch (err) {
        if (!isTransientPostgrestError_(err) || attempt >= maxAttempts - 1) {
          if (String(err?.message || "").startsWith(`${table} delete failed:`)) throw err;
          throw new Error(`${table} delete failed: ${err?.message || err}`);
        }
      }
      const delayMs = Number(retryDelaysMs[attempt]) || 400;
      await new Promise((r) => setTimeout(r, delayMs));
    }
  }
}

function computeMetricSeriesScopeDigests_(desiredSeries, scopeList = []) {
  const byScope = new Map();
  for (const sc of scopeList) {
    if (sc) byScope.set(sc, []);
  }
  for (const row of desiredSeries || []) {
    const sc = row?.statement_scope;
    if (!sc) continue;
    let bucket = byScope.get(sc);
    if (!bucket) {
      bucket = [];
      byScope.set(sc, bucket);
    }
    const numVal =
      row.numeric_value === null || row.numeric_value === undefined
        ? ""
        : (() => {
            const n = Number(row.numeric_value);
            if (!Number.isFinite(n)) return "";
            const norm = Math.abs(n) < 5e-7 ? 0 : n;
            return norm.toFixed(6);
          })();
    bucket.push({
      sortKey: `${row.metric_key || ""}\x1f${row.product_line_key || ""}\x1f${row.period_ym || ""}`,
      payload: `${row.metric_key || ""}\x1f${row.product_line_key || ""}\x1f${row.period_ym || ""}\x1f${numVal}\x1f${String(row.text_value ?? "")}\x1f${row.row_index ?? ""}\x1f${String(row.line_label ?? "")}`,
    });
  }
  const hashes = {};
  const counts = {};
  for (const [sc, items] of byScope.entries()) {
    items.sort((a, b) => (a.sortKey < b.sortKey ? -1 : a.sortKey > b.sortKey ? 1 : 0));
    const h = crypto.createHash("sha256");
    for (let i = 0; i < items.length; i++) {
      if (i > 0) h.update("\x1e");
      h.update(items[i].payload);
    }
    hashes[sc] = h.digest("hex");
    counts[sc] = items.length;
  }
  return { hashes, counts };
}

const MAX_ATOMIC_RECALC_RPC_ROWS = 25000;

async function fetchPaginatedJobRecognitions_(supabase, clientId, scenarioId, selectCols) {
  const out = [];
  for (let from = 0; ; from += 1000) {
    const { data, error } = await supabase
      .from("pulse_job_period_recognitions")
      .select(selectCols)
      .eq("client_id", clientId)
      .eq("scenario_id", scenarioId)
      .order("job_id", { ascending: true })
      .order("period_ym", { ascending: true })
      .range(from, from + 999);
    if (error) throw new Error(`pulse_job_period_recognitions query failed: ${error.message}`);
    if (!Array.isArray(data) || data.length === 0) break;
    out.push(...data);
    if (data.length < 1000) break;
  }
  return out;
}

async function persistStage5ContinuousArtifacts_({
  supabase,
  clientId,
  clientName,
  scenarioId = "base",
  inputs,
  result,
  closure,
  nowIso,
  readConcurrency = 8,
  writeConcurrency = 4,
  deferDagStateCommit = false,
  skipWritesForAtomicRpc = false,
  dagWasStale = false,
  effectiveDirtyDomains = null,
  forceRefreshHeaders = false,
  preparedRawArtifacts = null,
}) {
  let seriesUpserts;
  let staleSeriesIds;
  let jobRecUpserts;
  let staleJobRecIds;
  let dagPayload;

  if (preparedRawArtifacts) {
    seriesUpserts = preparedRawArtifacts.seriesUpserts || [];
    staleSeriesIds = preparedRawArtifacts.staleSeriesIds || [];
    jobRecUpserts = preparedRawArtifacts.jobRecUpserts || [];
    staleJobRecIds = preparedRawArtifacts.staleJobRecIds || [];
    dagPayload = preparedRawArtifacts.dagPayload;
  } else {
  const scopes = new Set();
  if (closure.isFull || closure.runCalcs) scopes.add("calcs");
  if (closure.isFull || closure.runPerf) scopes.add("performance");
  if (closure.isFull || closure.runDash) scopes.add("dashboard");
  if (closure.isFull || closure.runGp) scopes.add("gp_by_pl");
  if (closure.isFull || closure.runVat) scopes.add("vat");
  if (closure.isFull || closure.runCash) scopes.add("cashflow");
  if (closure.isFull || closure.runBudget) scopes.add("budget");
  if (closure.isFull || closure.runNb) scopes.add("nb_to_find");
  if (closure.isFull || closure.runYear0) scopes.add("year0");

  if (closure.isFull || closure.runOutgoings || closure.runSalaries || closure.runVat) {
    const p12Status = await checkPhase12Stage2SchemaStatus({ supabase });
    if (p12Status?.metricSeriesOutgoingsSalariesReady) {
      if (closure.isFull || closure.runOutgoings || closure.runVat) scopes.add("outgoings");
      if (closure.isFull || closure.runSalaries) scopes.add("salaries");
    }
  }

  const desiredSeries = buildContinuousMetricSeriesRows_({
    clientId,
    clientName,
    scenarioId,
    result,
    inputs,
    scopes,
    nowIso,
  });

  const needJobRecs = Boolean(closure.isFull || closure.runCalcs);
  const recDedup = new Map();
  if (needJobRecs) {
    const computedRecs = computeJobPeriodRecognitions({
      confirmedVectors: result.confirmedVectors,
      pipelineVectors: result.pipelineVectors,
      confirmedJobs: inputs.jobs,
      confirmedInvoices: inputs.invoices,
      bookingAdjustments: inputs.bookingAdjustments || [],
      tenantKeyInfo: result.tenantKeyInfo,
      fyCalendar: result.fyCalendar,
    });
    for (const r of computedRecs) {
      if (!r?.job_id || !r?.period_ym) continue;
      recDedup.set(`${r.job_id}::${r.period_ym}`, {
        client_id: clientId,
        client_name: clientName,
        scenario_id: scenarioId,
        ...r,
        metadata: {},
        updated_at: nowIso,
      });
    }
  }

  // Diff existing `pulse_metric_series` & `pulse_job_period_recognitions` in parallel so localized edits only touch deltas
  const scopeList = [...scopes];
  const { hashes: nextScopeHashes, counts: nextScopeCounts } = computeMetricSeriesScopeDigests_(
    desiredSeries,
    scopeList
  );
  const prevStmtInputs =
    inputs?._dagState?.statement_inputs && typeof inputs._dagState.statement_inputs === "object"
      ? inputs._dagState.statement_inputs
      : null;
  const prevScopeHashes =
    prevStmtInputs?.metricSeriesScopeHashes && typeof prevStmtInputs.metricSeriesScopeHashes === "object"
      ? prevStmtInputs.metricSeriesScopeHashes
      : null;
  const prevScopeCounts =
    prevStmtInputs?.metricSeriesScopeCounts && typeof prevStmtInputs.metricSeriesScopeCounts === "object"
      ? prevStmtInputs.metricSeriesScopeCounts
      : null;
  const canUseScopeHashSkip = Boolean(
    inputs?._dagState &&
      !dagWasStale &&
      !forceRefreshHeaders &&
      Array.isArray(effectiveDirtyDomains) &&
      effectiveDirtyDomains.length > 0 &&
      String(inputs._dagState.fy_start_date || "") === String(result?.fyCalendar?.fyStartIso || "") &&
      Number(inputs._dagState.fy_count || 0) === Number(result?.fyCalendar?.fyCount || 3) &&
      prevScopeHashes
  );
  const scopesToFetch = canUseScopeHashSkip
    ? scopeList.filter((sc) => !(prevScopeHashes[sc] && prevScopeHashes[sc] === nextScopeHashes[sc]))
    : scopeList;
  const scopesToFetchSet = new Set(scopesToFetch);
  const desiredSeriesForDiff = canUseScopeHashSkip
    ? desiredSeries.filter((row) => scopesToFetchSet.has(row.statement_scope))
    : desiredSeries;

  const [existingSeries, existingRecs] = await Promise.all([
    scopesToFetch.length > 0
      ? fetchPaginatedMetricSeriesByScopes(supabase, clientId, {
          scenarioId,
          scopes: scopesToFetch,
          selectCols:
            "id, statement_scope, metric_key, product_line_key, period_ym, row_index, line_label, numeric_value, text_value",
          concurrency: readConcurrency,
          expectedCountByScope: prevScopeCounts,
        })
      : Promise.resolve([]),
    needJobRecs
      ? fetchPaginatedJobRecognitions_(
          supabase,
          clientId,
          scenarioId,
          "id, job_id, period_ym, tab_type, product_line_key, is_retainer, recognised_revenue, recognised_net_income, recognised_direct_cost, unweighted_revenue, booked_revenue, booked_income, recharged_amount, invoiced_raised, invoiced_cash, expense_cash, output_vat_invoiced, input_vat_cost_rec, output_vat_cash_in, input_vat_cost_paid"
        )
      : Promise.resolve([]),
  ]);

  const desiredByKey = new Map();
  for (const row of desiredSeriesForDiff) {
    desiredByKey.set(
      `${row.statement_scope}::${row.metric_key}::${row.product_line_key}::${row.period_ym}`,
      row
    );
  }
  const existingByKey = new Map();
  staleSeriesIds = [];
  for (const ex of existingSeries) {
    const k = `${ex.statement_scope}::${ex.metric_key}::${ex.product_line_key || ""}::${ex.period_ym}`;
    if (!desiredByKey.has(k)) {
      if (ex.id) staleSeriesIds.push(ex.id);
    } else {
      existingByKey.set(k, ex);
    }
  }
  seriesUpserts = [];
  for (const [k, row] of desiredByKey.entries()) {
    const prev = existingByKey.get(k);
    if (!prev) {
      seriesUpserts.push(row);
      continue;
    }
    const prevNum = prev.numeric_value === null || prev.numeric_value === undefined ? null : Number(prev.numeric_value);
    const nextNum = row.numeric_value === null || row.numeric_value === undefined ? null : Number(row.numeric_value);
    const numDiffers =
      prevNum === null || nextNum === null
        ? prevNum !== nextNum
        : Math.abs(prevNum - nextNum) > 1e-6;
    if (
      numDiffers ||
      String(prev.text_value ?? "") !== String(row.text_value ?? "") ||
      String(prev.line_label ?? "") !== String(row.line_label ?? "") ||
      (prev.row_index ?? null) !== (row.row_index ?? null)
    ) {
      seriesUpserts.push(row);
    }
  }

  jobRecUpserts = [];
  staleJobRecIds = [];
  if (needJobRecs) {
    const existingRecMap = new Map();
    for (const ex of existingRecs) {
      const k = `${ex.job_id}::${ex.period_ym}`;
      if (!recDedup.has(k)) {
        if (ex.id) staleJobRecIds.push(ex.id);
      } else {
        existingRecMap.set(k, ex);
      }
    }
    const REC_NUM_COLS = [
      "recognised_revenue",
      "recognised_net_income",
      "recognised_direct_cost",
      "unweighted_revenue",
      "booked_revenue",
      "booked_income",
      "recharged_amount",
      "invoiced_raised",
      "invoiced_cash",
      "expense_cash",
      "output_vat_invoiced",
      "input_vat_cost_rec",
      "output_vat_cash_in",
      "input_vat_cost_paid",
    ];
    for (const [k, row] of recDedup.entries()) {
      const prev = existingRecMap.get(k);
      if (!prev) {
        jobRecUpserts.push(row);
        continue;
      }
      const changed =
        prev.tab_type !== row.tab_type ||
        prev.product_line_key !== row.product_line_key ||
        Boolean(prev.is_retainer) !== Boolean(row.is_retainer) ||
        REC_NUM_COLS.some((c) => Math.abs(toNumOrZero(prev[c]) - toNumOrZero(row[c])) > 1e-4);
      if (changed) jobRecUpserts.push(row);
    }
  }

  const calBucket = inputs._dagSkipLoads?.skippedJobs && inputs._dagState
    ? {
        pipelineDateBucket: inputs._dagState.pipeline_date_bucket || "STATIC",
        horizonFyIdx: inputs._dagState.horizon_fy_idx || 0,
      }
    : computeClientCalendarBucket({ tenantKeyInfo: result.tenantKeyInfo, jobs: inputs.jobs });

  const { statementInputs, reconciledThroughYm } = buildStatementInputsForDag_({
    prevStatementInputs: inputs._dagState?.statement_inputs,
    result,
  });
  statementInputs.metricSeriesScopeHashes = {
    ...(prevScopeHashes || {}),
    ...nextScopeHashes,
  };
  statementInputs.metricSeriesScopeCounts = {
    ...(prevScopeCounts || {}),
    ...nextScopeCounts,
  };
  const domainVectors = serializeDomainVectorsForDag_({ inputs, result });
  const packedDomainVectors = packDomainVectorsForStorage_(domainVectors);
  dagPayload = {
    client_id: clientId,
    client_name: clientName,
    scenario_id: scenarioId,
    fy_start_date: result.fyCalendar.fyStartIso || "",
    fy_count: result.fyCalendar.fyCount || 3,
    reconciled_through_ym: reconciledThroughYm || inputs._dagState?.reconciled_through_ym || "",
    pipeline_date_bucket: calBucket.pipelineDateBucket,
    horizon_fy_idx: calBucket.horizonFyIdx || 0,
    statement_inputs: statementInputs,
    domain_vectors: packedDomainVectors,
    computed_at: nowIso,
    updated_at: nowIso,
  };

  if (skipWritesForAtomicRpc) {
    return {
      metricSeriesUpserted: seriesUpserts.length,
      metricSeriesDeleted: staleSeriesIds.length,
      jobRecognitionsUpserted: jobRecUpserts.length,
      jobRecognitionsDeleted: staleJobRecIds.length,
      dagStateUpdated: true,
      rawArtifacts: {
        seriesUpserts,
        staleSeriesIds,
        jobRecUpserts,
        staleJobRecIds,
        dagPayload,
      },
    };
  }
  }

  const cappedWriteConcurrency = Math.min(3, Math.max(1, Number(writeConcurrency) || 3));
  const upsertMetricSeriesSafe_ = async () => {
    try {
      await upsertInChunks_(
        supabase,
        "pulse_metric_series",
        seriesUpserts,
        "client_id,scenario_id,statement_scope,metric_key,product_line_key,period_ym",
        { concurrency: cappedWriteConcurrency }
      );
    } catch (msErr) {
      const msg = String(msErr?.message || msErr || "");
      const code = String(msErr?.code || "");
      if (
        (code === "23514" || msg.includes("23514") || msg.includes("statement_scope")) &&
        seriesUpserts.some((r) => r.statement_scope === "outgoings" || r.statement_scope === "salaries")
      ) {
        resetPhase12Stage2SchemaStatusCache();
        const filtered = seriesUpserts.filter(
          (r) => r.statement_scope !== "outgoings" && r.statement_scope !== "salaries"
        );
        await upsertInChunks_(
          supabase,
          "pulse_metric_series",
          filtered,
          "client_id,scenario_id,statement_scope,metric_key,product_line_key,period_ym",
          { concurrency: cappedWriteConcurrency }
        );
      } else {
        throw msErr;
      }
    }
  };
  await Promise.all([
    upsertMetricSeriesSafe_(),
    deleteIdsInChunks_(supabase, "pulse_metric_series", clientId, staleSeriesIds),
    upsertInChunks_(
      supabase,
      "pulse_job_period_recognitions",
      jobRecUpserts,
      "client_id,scenario_id,job_id,period_ym",
      { concurrency: cappedWriteConcurrency }
    ),
    deleteIdsInChunks_(supabase, "pulse_job_period_recognitions", clientId, staleJobRecIds),
  ]);
  const commitDagState_ = async () => {
    try {
      await upsertInChunks_(supabase, "pulse_calc_dag_states", [dagPayload], "client_id,scenario_id", {
        concurrency: 1,
      });
      await clearDagStateStale_(clientId).catch(() => {});
      return true;
    } catch (dagErr) {
      const msg = String(dagErr?.message || dagErr || "");
      const code = String(dagErr?.code || "");
      const isDagTimeout =
        code === "57014" ||
        String(dagErr?.name || "") === "TimeoutError" ||
        /canceling statement due to statement timeout|aborted due to timeout|\bTimeoutError\b|\bETIMEDOUT\b|\bUND_ERR_CONNECT_TIMEOUT\b/i.test(msg);
      if (isDagTimeout) {
        await markDagStateStale_(clientId).catch(() => {});
        console.warn(
          `[pureRelationalCalcEngine] Non-fatal pulse_calc_dag_states cache write timeout (${clientName || clientId}); core metric series persisted cleanly: ${msg}`
        );
        return false;
      }
      throw dagErr;
    }
  };
  let dagStateUpdated = true;
  if (!deferDagStateCommit) {
    dagStateUpdated = await commitDagState_();
  }

  return {
    metricSeriesUpserted: seriesUpserts.length,
    metricSeriesDeleted: staleSeriesIds.length,
    jobRecognitionsUpserted: jobRecUpserts.length,
    jobRecognitionsDeleted: staleJobRecIds.length,
    dagStateUpdated,
    ...(deferDagStateCommit ? { commitDagState: commitDagState_ } : {}),
  };
}

/**
 * Executes pure relational calculation for `clientId` and optionally persists updated rows
 * back to `pulse_metric_series`, `pulse_job_period_recognitions`, `pulse_calc_dag_states`,
 * plus 3-FY Sheet Bridge compatibility tables.
 *
 * When `persist` is true, per-client calls serialize and coalesce overlapping runs so
 * rapid multi-cell mutations converge cleanly on the latest inputs without out-of-order SQL writes.
 */
export async function recalculateClientPureRelational(opts = {}) {
  const deferredCap = tryCaptureDeferredPureRecalc_(opts);
  if (deferredCap.captured) return deferredCap.placeholderResult;
  const cid = String(opts?.clientId || "").trim();
  if (!opts?.persist || !cid) {
    return executeRecalculateClientPureRelational_(opts);
  }

  if (_inFlightPersistRecalcByClient.has(cid)) {
    const inFlightEntry = _inFlightPersistRecalcByClient.get(cid);
    const activeOpts = inFlightEntry?.activeOpts || null;
    const existing = _pendingPersistRecalcByClient.get(cid);
    if (existing) {
      const cur = existing.mergedOpts;
      existing.mergedOpts = {
        ...cur,
        ...(opts.clientName ? { clientName: opts.clientName } : {}),
        ...(opts.asOfDate !== undefined ? { asOfDate: opts.asOfDate } : {}),
        ...(opts.useStoredRollupDate !== undefined ? { useStoredRollupDate: opts.useStoredRollupDate } : {}),
        ...(opts.salariesSummaryOverrides !== undefined ? { salariesSummaryOverrides: opts.salariesSummaryOverrides } : {}),
        ...(opts.rollingHorizon !== undefined ? { rollingHorizon: opts.rollingHorizon } : {}),
        ...(opts.fyCount !== undefined ? { fyCount: opts.fyCount } : {}),
        ...(opts.forwardYearsAfterCurrent !== undefined ? { forwardYearsAfterCurrent: opts.forwardYearsAfterCurrent } : {}),
        ...(opts.readConcurrency !== undefined ? { readConcurrency: opts.readConcurrency } : {}),
        ...(opts.writeConcurrency !== undefined ? { writeConcurrency: opts.writeConcurrency } : {}),
        dirtyDomains: mergeDirtyDomains_(cur.dirtyDomains, opts.dirtyDomains),
        skipCommissionsSync: Boolean(cur.skipCommissionsSync) && Boolean(opts.skipCommissionsSync),
        forceRefreshHeaders: Boolean(cur.forceRefreshHeaders) || Boolean(opts.forceRefreshHeaders),
        persist: true,
      };
      return existing.promise;
    }

    let resolvePending;
    let rejectPending;
    const pendingPromise = new Promise((resolve, reject) => {
      resolvePending = resolve;
      rejectPending = reject;
    });
    const mergedWithActive = activeOpts
      ? mergeDirtyDomains_(activeOpts.dirtyDomains, opts.dirtyDomains)
      : opts.dirtyDomains;
    _pendingPersistRecalcByClient.set(cid, {
      mergedOpts: { ...opts, dirtyDomains: mergedWithActive, persist: true },
      promise: pendingPromise,
      resolve: resolvePending,
      reject: rejectPending,
    });
    return pendingPromise;
  }

  /** @type {any} */
  let resolveInitial;
  /** @type {any} */
  let rejectInitial;
  const initialPromise = new Promise((resolve, reject) => {
    resolveInitial = resolve;
    rejectInitial = reject;
  });

  const inFlightEntry = { promise: null, activeOpts: { ...opts, persist: true } };
  const runnerPromise = (async () => {
    try {
      const firstRes = await executeRecalculateClientPureRelational_(opts);
      resolveInitial?.(firstRes);
    } catch (err) {
      rejectInitial?.(err);
    }

    while (_pendingPersistRecalcByClient.has(cid)) {
      const nextEntry = _pendingPersistRecalcByClient.get(cid);
      _pendingPersistRecalcByClient.delete(cid);
      inFlightEntry.activeOpts = nextEntry.mergedOpts;
      try {
        const nextRes = await executeRecalculateClientPureRelational_(nextEntry.mergedOpts);
        nextEntry.resolve(nextRes);
      } catch (err) {
        nextEntry.reject(err);
      }
    }
  })().finally(() => {
    if (_inFlightPersistRecalcByClient.get(cid) === inFlightEntry) {
      _inFlightPersistRecalcByClient.delete(cid);
    }
  });

  inFlightEntry.promise = runnerPromise;
  _inFlightPersistRecalcByClient.set(cid, inFlightEntry);
  return initialPromise;
}

async function executeRecalculateClientPureRelational_({
  clientId = undefined,
  clientName = "",
  persist = false,
  asOfDate = null,
  useStoredRollupDate = false,
  salariesSummaryOverrides = null,
  rollingHorizon = undefined,
  forceRefreshHeaders = false,
  fyCount = null,
  forwardYearsAfterCurrent = 4,
  dirtyDomains = null,
  skipCommissionsSync = false,
  skipBudgetSalarySync = false,
  allowPipelineOverflow = true,
  useLegacyGpByPlRow49 = false,
  useLegacyRetainerSlot1Only = false,
  readConcurrency = 8,
  writeConcurrency = 4,
} = {}) {
  const supabase = getSupabaseAdmin();
  if (!supabase) throw new Error("Supabase admin client unavailable.");

  const lockHandle = persist ? await acquireClientRecalcRedisLock_(clientId) : null;
  let effectiveDirtyDomains = dirtyDomains;
  let pendingConsumed = false;
  let reachedCleanMark = false;
  let hadPreSyncError = false;
  let dagWasStale = false;
  if (persist && lockHandle?.timedOut) {
    await recordSupersededDirtyDomains_(clientId, effectiveDirtyDomains).catch(() => {});
    await markClientRelationalInputsDirty(clientId).catch(() => {});
    throw new Error(`Recalculation lock busy for client ${clientId}; dirty domains queued.`);
  }
  try {
  let observedDirtySeq = 0;
  if (persist) {
    const seqs = await readCurrentRecalcSeqs_(clientId);
    observedDirtySeq = Number(seqs?.dirtySeq) || 0;
    const cleanSeqNow = Number(seqs?.cleanSeq) || 0;
    if (observedDirtySeq <= cleanSeqNow) {
      observedDirtySeq = await markClientRelationalInputsDirty(clientId).catch(() => observedDirtySeq);
    }
    const [pendingCrossLambda, staleCheck] = await Promise.all([
      consumePendingDirtyDomains_(clientId).catch(() => ({ hasPending: false, domains: null })),
      isDagStateStale_(clientId).catch(() => false),
    ]);
    dagWasStale = Boolean(staleCheck);
    if (pendingCrossLambda?.hasPending) {
      pendingConsumed = true;
      effectiveDirtyDomains = mergeDirtyDomains_(effectiveDirtyDomains, pendingCrossLambda.domains);
    }
  }
  const expandPreSyncDomainSet_ = (domains) => {
    if (!Array.isArray(domains) || domains.length === 0) return null;
    const out = new Set();
    for (const raw of domains) {
      const tok = String(raw || "").trim().toLowerCase();
      if (!tok) continue;
      if (tok === "full" || tok === "keyinfo") return null;
      if (Object.prototype.hasOwnProperty.call(DAG_DOMAIN_ALIASES, tok)) {
        for (const mapped of DAG_DOMAIN_ALIASES[tok]) out.add(mapped);
      } else {
        out.add(tok);
      }
    }
    return out.size > 0 ? out : null;
  };
  const preSyncExpanded = expandPreSyncDomainSet_(effectiveDirtyDomains);
  let commSyncDirtyDomains = [];
  const COMMISSION_TRIGGER_DOMAINS = new Set(["confirmed", "pipeline", "salaries", "outgoings"]);
  const domainWantsCommSync =
    persist &&
    !skipCommissionsSync &&
    (!preSyncExpanded || [...preSyncExpanded].some((d) => COMMISSION_TRIGGER_DOMAINS.has(d)));
  let shouldSyncCommissions = domainWantsCommSync;
  let prefetchedTkiForLoad = null;
  if (shouldSyncCommissions) {
    try {
      const { loadTenantKeyInfo } = await import("../tenantKeyInfoService.js");
      const commTki = await loadTenantKeyInfo(clientId, { bypassCache: true, includeConnectorState: false, supabase }).catch(() => null);
      if (commTki) prefetchedTkiForLoad = commTki;
      if (commTki && commTki.key_info_extra?.commissions?.enabled !== true) {
        shouldSyncCommissions = false;
      }
    } catch { }
  }
  if (shouldSyncCommissions) {
    try {
      const { syncClientCommissionsBeforeRecalc } = await import("../commissionsService.js");
      const commSync = await syncClientCommissionsBeforeRecalc(supabase, clientId, { clientName });
      commSyncDirtyDomains = Array.isArray(commSync?.dirtyDomains) ? [...commSync.dirtyDomains] : [];
      if (commSyncDirtyDomains.length > 0 && Array.isArray(effectiveDirtyDomains) && effectiveDirtyDomains.length > 0) {
        effectiveDirtyDomains = [...new Set([...effectiveDirtyDomains, ...commSyncDirtyDomains])];
      }
    } catch (commErr) {
      hadPreSyncError = true;
      console.warn(`[pureRelationalCalcEngine] Commissions sync warning (${clientId}):`, commErr?.message || commErr);
    }
  }

  const BUDGET_SAL_SYNC_TRIGGERS = new Set(["salaries", "outgoings"]);
  const shouldSyncAlignedBudget =
    persist &&
    !skipBudgetSalarySync &&
    (!preSyncExpanded || [...preSyncExpanded].some((d) => BUDGET_SAL_SYNC_TRIGGERS.has(d)));
  if (shouldSyncAlignedBudget) {
    try {
      const { syncAlignedBudgetSalariesFromLive } = await import("../budgetSalarySyncService.js");
      const budSync = await syncAlignedBudgetSalariesFromLive(supabase, clientId, { clientName });
      const budDirty = Array.isArray(budSync?.dirtyDomains) ? budSync.dirtyDomains : [];
      if (budDirty.length > 0 && Array.isArray(effectiveDirtyDomains) && effectiveDirtyDomains.length > 0) {
        effectiveDirtyDomains = [...new Set([...effectiveDirtyDomains, ...budDirty])];
      }
    } catch (budSyncErr) {
      hadPreSyncError = true;
      console.warn(
        `[pureRelationalCalcEngine] Budget live-salary sync warning (${clientId}):`,
        budSyncErr?.message || budSyncErr
      );
    }
  }
  const effectiveAllowOverflow = persist ? true : Boolean(allowPipelineOverflow);
  const effectiveLegacyGpByPlRow49 = persist ? false : Boolean(useLegacyGpByPlRow49);
  const effectiveLegacyRetainerSlot1Only = persist ? false : Boolean(useLegacyRetainerSlot1Only);
  const preLoadStage5Status =
    rollingHorizon === undefined && persist
      ? await checkStage5SchemaStatus({ supabase }).catch(() => ({
          metricSeriesReady: false,
          jobRecognitionsReady: false,
          dagStatesReady: false,
          stage5Ready: false,
        }))
      : null;
  const loadRollingHorizon =
    rollingHorizon !== undefined
      ? Boolean(rollingHorizon)
      : Boolean(persist && preLoadStage5Status?.stage5Ready);
  let inputs = await loadPureRelationalInputs(supabase, clientId, {
    dirtyDomains: effectiveDirtyDomains,
    rollingHorizon: loadRollingHorizon,
    fyCount,
    forwardYearsAfterCurrent,
    asOfDate,
    useStoredRollupDate,
    allowPipelineOverflow: effectiveAllowOverflow,
    useLegacyGpByPlRow49: effectiveLegacyGpByPlRow49,
    useLegacyRetainerSlot1Only: effectiveLegacyRetainerSlot1Only,
    prefetchedTenantKeyInfo: prefetchedTkiForLoad,
  });
  const stage5Status =
    inputs._stage5SchemaStatus ||
    preLoadStage5Status ||
    (await checkStage5SchemaStatus({ supabase }).catch(() => ({
      metricSeriesReady: false,
      jobRecognitionsReady: false,
      dagStatesReady: false,
      stage5Ready: false,
    })));
  const effectiveRollingHorizon =
    rollingHorizon !== undefined
      ? Boolean(rollingHorizon)
      : Boolean(persist && stage5Status.stage5Ready);

  const calcOpts = {
    asOfDate,
    useStoredRollupDate,
    rollingHorizon: effectiveRollingHorizon,
    fyCount,
    forwardYearsAfterCurrent,
    dirtyDomains: effectiveDirtyDomains,
    allowPipelineOverflow: effectiveAllowOverflow,
    useLegacyGpByPlRow49: effectiveLegacyGpByPlRow49,
    useLegacyRetainerSlot1Only: effectiveLegacyRetainerSlot1Only,
    ...(salariesSummaryOverrides ? { salariesSummaryOverrides } : {}),
  };
  let result = runPureRelationalCalculation(inputs, calcOpts);
  const skipFlags = inputs?._dagSkipLoads;
  const skippedAnyDomain = Boolean(
    skipFlags &&
      (skipFlags.skippedJobs ||
        skipFlags.skippedEmployees ||
        skipFlags.skippedOutgoings ||
        skipFlags.skippedBudget ||
        skipFlags.skippedCash ||
        skipFlags.skippedYear0)
  );
  if (skippedAnyDomain && result?.dagClosureUsed?.isFull) {
    console.warn(
      `[pureRelationalCalcEngine] DAG hydration mismatch after narrow load (${clientId}); reloading full relational inputs before calculating.`
    );
    inputs = await loadPureRelationalInputs(supabase, clientId, {
      dirtyDomains: null,
      rollingHorizon: effectiveRollingHorizon,
      fyCount,
      forwardYearsAfterCurrent,
      asOfDate,
      useStoredRollupDate,
      allowPipelineOverflow: effectiveAllowOverflow,
      useLegacyGpByPlRow49: effectiveLegacyGpByPlRow49,
      useLegacyRetainerSlot1Only: effectiveLegacyRetainerSlot1Only,
    });
    result = runPureRelationalCalculation(inputs, { ...calcOpts, dirtyDomains: null });
  }
  const resolvedName = clientName || inputs.clientName;

  if (!persist) {
    return { ok: true, persisted: false, clientId, clientName: resolvedName, inputs, result };
  }

  const [horizonStatus, stage3Status] = await Promise.all([
    checkHorizonSchemaStatus({ supabase }).catch(() => ({
      schemaReady: false,
      tenantKeyInfoHorizonReady: false,
      statementsHorizonReady: false,
      vatHorizonReady: false,
      scenariosTableReady: false,
    })),
    checkStage3SchemaStatus({ supabase }).catch(() => ({
      periodActualsReady: false,
      cashflowHorizonReady: false,
      nonOpSectionsReady: false,
    })),
  ]);
  const closure = result.dagClosureUsed || expandDirtyDagClosure_(null);
  const winFyOffset = Math.max(0, Number(result.bridgeOffsetYears) || 0);
  const wStart = winFyOffset * 12;
  const totalFyCount = Math.max(3, Number(result.fyCalendar?.fyCount) || 3);
  const bridgeMonths = result.bridgeFyCalendar?.months || result.fyCalendar?.months || [];
  const nowIso = new Date().toISOString();

  // 1. Update pulse_job_monthly_rollups (3-FY Bridge Calcs compatibility window [wStart, wStart + 36]; skip when Calcs unchanged)
  const rollupByYm = new Map((inputs.existingRollups || []).map((r) => [String(r.iso_month || "").trim(), r]));
  const rollupByMonthIdx = new Map((inputs.existingRollups || []).map((r) => [Number(r.month_index), r]));
  const bridgeCalcsRollups = (result.calcsRollups || []).slice(wStart, wStart + 36);
  const rollupUpserts =
    closure.isFull || closure.runCalcs
      ? bridgeCalcsRollups.map((cr, idx) => {
          const gIdx = wStart + idx;
          const mIdx = idx + 1;
          const prev = rollupByYm.get(cr.ym) || rollupByMonthIdx.get(mIdx) || inputs.existingRollups?.[idx];
          const rawRow = Array.isArray(prev?.raw_row) ? [...prev.raw_row] : [];
          rawRow[0] = result.fyCalendar.months[gIdx].startSerial;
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
          rawRow[34] = cr.confirmed_net_invoiced_raised;
          rawRow[35] = cr.confirmed_net_invoiced_paid;
          rawRow[37] = cr.pipeline_revenue_unweighted;
          rawRow[39] = cr.confirmed_income_booked;
          rawRow[40] = cr.pipeline_income_booked;
          rawRow[42] = cr.confirmed_revenue_booked;
          rawRow[43] = cr.pipeline_revenue_booked;
          rawRow[45] = cr.confirmed_net_direct_costs_rec;
          if (rawRow.length > 225) {
            rawRow[226] = cr.confirmed_retainer_income;
            rawRow[227] = cr.confirmed_project_income;
            rawRow[228] = cr.confirmed_retainer_revenue;
            rawRow[229] = cr.confirmed_project_revenue;
            rawRow[230] = cr.pipeline_retainer_income;
            rawRow[231] = cr.pipeline_project_income;
            rawRow[232] = cr.pipeline_retainer_revenue;
            rawRow[233] = cr.pipeline_project_revenue;
          }
          return {
            client_id: clientId,
            client_name: resolvedName,
            month_index: mIdx,
            month_serial: result.fyCalendar.months[gIdx].startSerial,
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
        })
      : [];

  // 2. Statements (`performance`, `dashboard`, `gp_by_pl`)
  const stmtOpts = {
    fyCount: totalFyCount,
    windowOffsetMonths: wStart,
    persistAllFys: Boolean(horizonStatus?.statementsHorizonReady),
    bridgeMonths,
    allFyMonths: result.fyCalendar?.months || [],
  };
  const stmtUpserts = [];
  if (closure.isFull || closure.runPerf) {
    stmtUpserts.push(
      ...buildStatementUpsertRows_(
        clientId,
        resolvedName,
        "performance",
        inputs.existingStatements.filter((r) => r.statement_type === "performance"),
        result.performanceResult.rows,
        result.performanceResult.fyTotals,
        nowIso,
        stmtOpts
      )
    );
  }
  if (closure.isFull || closure.runDash) {
    stmtUpserts.push(
      ...buildStatementUpsertRows_(
        clientId,
        resolvedName,
        "dashboard",
        inputs.existingStatements.filter((r) => r.statement_type === "dashboard"),
        result.dashboardResult.rows,
        result.dashboardResult.fyTotals,
        nowIso,
        stmtOpts
      )
    );
  }
  if (closure.isFull || closure.runGp) {
    stmtUpserts.push(
      ...buildStatementUpsertRows_(
        clientId,
        resolvedName,
        "gp_by_pl",
        inputs.existingStatements.filter((r) => r.statement_type === "gp_by_pl"),
        result.gpByPlResult.rows,
        result.gpByPlResult.fyTotals,
        nowIso,
        stmtOpts
      )
    );
  }

  // 3. VAT rows
  const vatUpserts = [];
  if (closure.isFull || closure.runVat) {
    const skeletonVatRows = buildCanonicalVatSkeletonRows({ clientId, clientName: resolvedName, nowIso });
    const existingVatRowNums = new Set();
    const vatByRow = new Map(skeletonVatRows.map((r) => [Number(r.row_index), r]));
    for (const r of inputs.existingVatRows || []) {
      const idx = Number(r?.row_index);
      if (Number.isInteger(idx)) {
        vatByRow.set(idx, r);
        existingVatRowNums.add(idx);
      }
    }
    const processedVatRows = new Set();
    const sumVat12_ = (slice) => slice.reduce((acc, v) => acc + toNumOrZero(v), 0);
    for (const [rKey, arrN] of Object.entries(result.vatResult.rows)) {
      const rNum = Number(rKey.slice(1));
      const prev = vatByRow.get(rNum);
      if (!prev) continue;
      processedVatRows.add(rNum);
      const fy1 = arrN.slice(wStart, wStart + 12);
      const fy2 = arrN.slice(wStart + 12, wStart + 24);
      const fy3 = arrN.slice(wStart + 24, wStart + 36);
      const rawRow = Array.isArray(prev.raw_row) ? [...prev.raw_row] : new Array(50).fill("");
      while (rawRow.length < 50) rawRow.push("");
      for (let i = 0; i < 12; i++) {
        rawRow[6 + i] = fy1[i] ?? "";
        rawRow[21 + i] = fy2[i] ?? "";
        rawRow[36 + i] = fy3[i] ?? "";
      }
      rawRow[19] = sumVat12_(fy1);
      rawRow[34] = sumVat12_(fy2);
      rawRow[49] = sumVat12_(fy3);
      const vatRow = {
        client_id: clientId,
        client_name: resolvedName,
        row_index: rNum,
        scheme: prev.scheme || "",
        line_label: prev.line_label || "",
        fy1_months: fy1,
        fy2_months: fy2,
        fy3_months: fy3,
        raw_row: rawRow,
        updated_at: nowIso,
      };
      if (horizonStatus?.vatHorizonReady) {
        const fyMonthsByIndex = {};
        for (let fy = 0; fy < totalFyCount; fy++) {
          fyMonthsByIndex[String(fy)] = arrN.slice(fy * 12, fy * 12 + 12);
        }
        vatRow.fy_months_by_index = fyMonthsByIndex;
      }
      vatUpserts.push(vatRow);
    }
    for (const prev of skeletonVatRows) {
      const rNum = Number(prev.row_index);
      if (processedVatRows.has(rNum) || existingVatRowNums.has(rNum)) continue;
      if (rNum === 1 && Array.isArray(bridgeMonths) && bridgeMonths.length >= 36) {
        const hdr = refreshRow1MonthHeaders_(prev, bridgeMonths, result.fyCalendar?.months || [], totalFyCount, Boolean(horizonStatus?.vatHorizonReady), nowIso, {
          clientId,
          clientName: resolvedName,
          scheme: "header",
        });
        if (hdr) {
          vatUpserts.push(hdr);
          processedVatRows.add(1);
          continue;
        }
      }
      const vatRow = {
        client_id: clientId,
        client_name: resolvedName,
        row_index: rNum,
        scheme: prev.scheme || "",
        line_label: prev.line_label || "",
        fy1_months: Array.isArray(prev.fy1_months) ? prev.fy1_months : new Array(12).fill(""),
        fy2_months: Array.isArray(prev.fy2_months) ? prev.fy2_months : new Array(12).fill(""),
        fy3_months: Array.isArray(prev.fy3_months) ? prev.fy3_months : new Array(12).fill(""),
        raw_row: Array.isArray(prev.raw_row) ? prev.raw_row : new Array(50).fill(""),
        updated_at: nowIso,
      };
      if (horizonStatus?.vatHorizonReady) {
        const fyMonthsByIndex = {};
        for (let fy = 0; fy < totalFyCount; fy++) {
          fyMonthsByIndex[String(fy)] = new Array(12).fill("");
        }
        vatRow.fy_months_by_index = fyMonthsByIndex;
      }
      vatUpserts.push(vatRow);
    }
    if (!processedVatRows.has(1) && vatByRow.has(1) && existingVatRowNums.has(1) && Array.isArray(bridgeMonths) && bridgeMonths.length >= 36) {
      const hdr = refreshRow1MonthHeaders_(vatByRow.get(1), bridgeMonths, result.fyCalendar?.months || [], totalFyCount, Boolean(horizonStatus?.vatHorizonReady), nowIso, {
        clientId,
        clientName: resolvedName,
        scheme: "header",
      });
      if (hdr) vatUpserts.push(hdr);
    }
  }

  // 4. Cashflow rows
  const cashByRow = new Map((inputs.existingCashRows || []).map((r) => [Number(r.row_index), r]));
  const cashUpserts = [];
  const allFyMonths = result.fyCalendar?.months || [];
  if (closure.isFull || closure.runCash) {
    if ((!cashByRow.has(1) || stage3Status.cashflowHorizonReady) && Array.isArray(bridgeMonths) && bridgeMonths.length >= 36) {
      const prevHdr = cashByRow.get(1);
      const hdrMonths = bridgeMonths.slice(0, 36).map((m) => m?.label || "");
      const hdrPayload = {
        client_id: clientId,
        client_name: resolvedName,
        row_index: 1,
        section: prevHdr?.section || "header",
        line_label: prevHdr?.line_label || "Cashflow",
        monthly_values: hdrMonths,
        raw_row: [prevHdr?.raw_row?.[0] || prevHdr?.line_label || "Cashflow", ...hdrMonths],
        updated_at: nowIso,
      };
      if (stage3Status.cashflowHorizonReady) {
        const hdrFyByIdx = {};
        for (let fy = 0; fy < totalFyCount; fy++) {
          hdrFyByIdx[String(fy)] = allFyMonths.slice(fy * 12, fy * 12 + 12).map((m) => m?.label || "");
        }
        hdrPayload.fy_months_by_index = hdrFyByIdx;
      }
      cashUpserts.push(hdrPayload);
    }
    for (const [rKey, arrN] of Object.entries(result.cashResult.rows)) {
      const rNum = Number(rKey.slice(1));
      const prev = cashByRow.get(rNum);
      const arr36 = arrN.slice(wStart, wStart + 36);
      const isCanonicalRow = Object.prototype.hasOwnProperty.call(CASH_ROW_TO_SEMANTIC, rNum) || rNum === 23 || rNum === 65;
      const hasNonZero = Array.isArray(arrN) && arrN.some((v) => v !== "" && v !== 0 && v !== null && v !== undefined);
      if (!prev && !isCanonicalRow && !hasNonZero) continue;
      const isBlankVatFlagRow = rNum === 23 || rNum === 65;
      const label = isBlankVatFlagRow
        ? ""
        : prev?.line_label ||
          (Array.isArray(prev?.raw_row) && prev.raw_row[0] ? String(prev.raw_row[0]) : "") ||
          CASH_ROW_LABELS[rNum] ||
          "";
      const rawRow = Array.isArray(prev?.raw_row) ? [...prev.raw_row] : new Array(37).fill("");
      if (isBlankVatFlagRow) rawRow[0] = "";
      else if (!rawRow[0] && label) rawRow[0] = label;
      for (let bm = 0; bm < 36; bm++) rawRow[1 + bm] = arr36[bm] ?? "";
      const cashPayload = {
        client_id: clientId,
        client_name: resolvedName,
        row_index: rNum,
        section: prev?.section || (rNum >= 43 ? "including_pipeline" : "excluding_pipeline"),
        line_label: label,
        monthly_values: arr36,
        raw_row: rawRow,
        updated_at: nowIso,
      };
      if (stage3Status.cashflowHorizonReady) {
        const fyMonthsByIndex = {};
        for (let fy = 0; fy < totalFyCount; fy++) {
          fyMonthsByIndex[String(fy)] = arrN.slice(fy * 12, fy * 12 + 12);
        }
        cashPayload.fy_months_by_index = fyMonthsByIndex;
      }
      cashUpserts.push(cashPayload);
    }
  }

  // 5. Year0Data rows
  const year0Upserts = [];
  if (closure.isFull || closure.runYear0) {
    const hasExistingYear0 = Array.isArray(inputs.existingYear0Rows) && inputs.existingYear0Rows.length > 0;
    const effectiveYear0Rows = hasExistingYear0
      ? inputs.existingYear0Rows
      : buildCanonicalYear0SkeletonRows({ clientId, clientName: resolvedName, nowIso });
    const year0ByRow = new Map(effectiveYear0Rows.map((r) => [Number(r.row_index), r]));
    const processedYear0Rows = new Set();
    const year0Totals = result.year0Result.totals || {};
    for (const [rKey, arr12] of Object.entries(result.year0Result.rows || {})) {
      if (!/^R\d+$/.test(rKey)) continue;
      const rNum = Number(rKey.slice(1));
      const prev = year0ByRow.get(rNum);
      if (!prev) continue;
      processedYear0Rows.add(rNum);
      const fy0 = Array.isArray(arr12) ? arr12.slice(0, 12) : new Array(12).fill("");
      const rawRow = Array.isArray(prev.raw_row) ? [...prev.raw_row] : new Array(20).fill("");
      while (rawRow.length < 20) rawRow.push("");
      for (let i = 0; i < 12; i++) rawRow[6 + i] = fy0[i];
      const hasCompTotal = Object.prototype.hasOwnProperty.call(year0Totals, rKey);
      const compTot = hasCompTotal ? year0Totals[rKey] : prev.raw_row?.[19];
      if (hasCompTotal) rawRow[19] = compTot;
      year0Upserts.push({
        client_id: clientId,
        client_name: resolvedName,
        row_index: rNum,
        line_label: prev.line_label || "",
        fy0_months: fy0,
        fy0_total: hasCompTotal
          ? (typeof compTot === "number" && Number.isFinite(compTot) ? compTot : null)
          : (prev.fy0_total ?? null),
        ...(Object.prototype.hasOwnProperty.call(prev, "breakdown_label") ? { breakdown_label: prev.breakdown_label ?? "" } : {}),
        ...(Object.prototype.hasOwnProperty.call(prev, "breakdown_months") ? { breakdown_months: Array.isArray(prev.breakdown_months) ? prev.breakdown_months : [] } : {}),
        ...(Object.prototype.hasOwnProperty.call(prev, "breakdown_total") ? { breakdown_total: prev.breakdown_total ?? null } : {}),
        raw_row: rawRow,
        updated_at: nowIso,
      });
    }
    if (!hasExistingYear0) {
      for (const prev of effectiveYear0Rows) {
        const rNum = Number(prev.row_index);
        if (processedYear0Rows.has(rNum)) continue;
        year0Upserts.push({
          client_id: clientId,
          client_name: resolvedName,
          row_index: rNum,
          line_label: prev.line_label || "",
          fy0_months: Array.isArray(prev.fy0_months) ? prev.fy0_months : new Array(12).fill(""),
          fy0_total: null,
          raw_row: Array.isArray(prev.raw_row) ? prev.raw_row : new Array(20).fill(""),
          updated_at: nowIso,
        });
      }
    }
  }

  // 6. Employees `monthly_ym_effective`, `monthly_ym_forecasts`, `monthly_effective`, & `monthly_forecasts` updates (changed employees only)
  const sortedEmps =
    closure.isFull || closure.runSalaries
      ? [...(inputs.employees || [])].sort(
          (a, b) => (Number(a.sheet_row_num) || Number(a.sort_order) || 0) - (Number(b.sheet_row_num) || Number(b.sort_order) || 0)
        )
      : [];
  const empUpdates = [];
  const SAL_EFF_FIELDS = ["salary", "ee_nic", "er_nic", "student_loan", "ee_pension", "er_pension", "paye"];
  const ymToBridgeColBase = new Map();
  for (let bm = 0; bm < bridgeMonths.length && bm < 36; bm++) {
    const bYm = bridgeMonths[bm]?.ym;
    if (bYm) ymToBridgeColBase.set(bYm, 11 + bm * 7);
  }
  const hasFieldOverride_ = (emp, ym, colIdx, fKey) => {
    const ymK = `${ym}:${fKey}`;
    const fStr = emp?.field_formulas?.[`ym:${ymK}`] ?? (Number.isInteger(colIdx) ? emp?.custom_formulas?.[String(colIdx)] : undefined);
    if (typeof fStr === "string" && fStr.trim().startsWith("=")) return true;
    const ovMap = emp?.monthly_ym_overrides;
    if (ovMap && typeof ovMap === "object" && Object.prototype.hasOwnProperty.call(ovMap, ymK)) {
      const rv = ovMap[ymK];
      return rv !== undefined && rv !== null && String(rv).trim() !== "";
    }
    const cOv = emp?.monthly_overrides;
    if (Number.isInteger(colIdx) && cOv && typeof cOv === "object" && Object.prototype.hasOwnProperty.call(cOv, String(colIdx))) {
      const rv = cOv[String(colIdx)];
      return rv !== undefined && rv !== null && String(rv).trim() !== "";
    }
    return false;
  };
  for (let eIdx = 0; eIdx < sortedEmps.length; eIdx++) {
    const emp = sortedEmps[eIdx];
    const bd = result.salariesResult?.employeeBreakdowns?.[eIdx];
    if (!emp?.id || !bd) continue;
    const prevEff = emp.monthly_ym_effective && typeof emp.monthly_ym_effective === "object" ? emp.monthly_ym_effective : {};
    const prevFc = emp.monthly_ym_forecasts && typeof emp.monthly_ym_forecasts === "object" ? emp.monthly_ym_forecasts : {};
    const prevColEff = emp.monthly_effective && typeof emp.monthly_effective === "object" ? emp.monthly_effective : {};
    const prevColFc = emp.monthly_forecasts && typeof emp.monthly_forecasts === "object" ? emp.monthly_forecasts : {};
    const nextEff = { ...prevEff };
    const nextFc = { ...prevFc };
    const nextColEff = { ...prevColEff };
    const nextColFc = { ...prevColFc };
    let effChanged = false;
    let fcChanged = false;
    let colEffChanged = false;
    let colFcChanged = false;
    for (let m = 0; m < bd.months.length; m++) {
      const mInfo = bd.months[m];
      if (!mInfo?.ym) continue;
      const isFcActive = mInfo.forecast?.active !== false;
      const baseCol = ymToBridgeColBase.get(mInfo.ym);
      for (let fIdx = 0; fIdx < SAL_EFF_FIELDS.length; fIdx++) {
        const fKey = SAL_EFF_FIELDS[fIdx];
        const k = `${mInfo.ym}:${fKey}`;
        const colIdx = Number.isInteger(baseCol) ? baseCol + fIdx : null;
        const colKey = colIdx !== null ? String(colIdx) : null;
        const hasOv = hasFieldOverride_(emp, mInfo.ym, colIdx, fKey);

        const val = mInfo.effective?.[fKey];
        if ((isFcActive || hasOv) && val !== undefined && val !== null && Number.isFinite(Number(val))) {
          const nextVal = Math.round(Number(val) * 10000) / 10000;
          if (Math.abs(toNumOrZero(prevEff[k]) - nextVal) > 1e-6 || !Object.prototype.hasOwnProperty.call(prevEff, k)) {
            nextEff[k] = nextVal;
            effChanged = true;
          }
          if (colKey !== null && (Math.abs(toNumOrZero(prevColEff[colKey]) - nextVal) > 1e-6 || !Object.prototype.hasOwnProperty.call(prevColEff, colKey))) {
            nextColEff[colKey] = nextVal;
            colEffChanged = true;
          }
        } else {
          if (Object.prototype.hasOwnProperty.call(prevEff, k)) {
            delete nextEff[k];
            effChanged = true;
          }
          if (colKey !== null && Object.prototype.hasOwnProperty.call(prevColEff, colKey)) {
            delete nextColEff[colKey];
            colEffChanged = true;
          }
        }

        const fcVal = mInfo.forecast?.[fKey];
        if (isFcActive && fcVal !== undefined && fcVal !== null && Number.isFinite(Number(fcVal))) {
          const nextFcVal = Math.round(Number(fcVal) * 10000) / 10000;
          if (Math.abs(toNumOrZero(prevFc[k]) - nextFcVal) > 1e-6 || !Object.prototype.hasOwnProperty.call(prevFc, k)) {
            nextFc[k] = nextFcVal;
            fcChanged = true;
          }
          if (colKey !== null && (Math.abs(toNumOrZero(prevColFc[colKey]) - nextFcVal) > 1e-6 || !Object.prototype.hasOwnProperty.call(prevColFc, colKey))) {
            nextColFc[colKey] = nextFcVal;
            colFcChanged = true;
          }
        } else {
          if (Object.prototype.hasOwnProperty.call(prevFc, k)) {
            delete nextFc[k];
            fcChanged = true;
          }
          if (colKey !== null && Object.prototype.hasOwnProperty.call(prevColFc, colKey)) {
            delete nextColFc[colKey];
            colFcChanged = true;
          }
        }
      }
    }
    if (effChanged || fcChanged || colEffChanged || colFcChanged) {
      empUpdates.push({
        id: emp.id,
        ...(effChanged ? { monthly_ym_effective: nextEff } : {}),
        ...(fcChanged ? { monthly_ym_forecasts: nextFc } : {}),
        ...(colEffChanged ? { monthly_effective: nextColEff } : {}),
        ...(colFcChanged ? { monthly_forecasts: nextColFc } : {}),
      });
    }
  }

  // 7. Patch (or initialize) `pulse_nb_to_find` (`salaries_rollups`, `outgoings_rollups`, `budget_rollups`, `reconciled_rollups`)
  let nbRollupsUpdated = false;
  let nbPatchPayload = null;
  const nbPrev = inputs.nbToFindRow || null;
  const fyMonths = result.fyCalendar?.months || [];
  const needSalRollup = closure.isFull || closure.runSalaries;
  const needOutgRollup = closure.isFull || closure.runOutgoings;
  const needOutgVatRowsOnly = !needOutgRollup && Boolean(closure.runVat);
  const needBudRollup = closure.isFull || closure.runBudget;
  const needNbRollup = closure.isFull || closure.runNb;
  const needNbTableWrite = needSalRollup || needOutgRollup || needOutgVatRowsOnly || needBudRollup || needNbRollup;

  const allowHeaderRefresh = Boolean(forceRefreshHeaders || wStart > 0);
  const fyTotalLabelForBridge_ = (monthsArr, fyIdx0) => {
    const endMo = Array.isArray(monthsArr) ? monthsArr[fyIdx0 * 12 + 11] : null;
    return endMo?.year ? `FY${String(endMo.year).slice(-2)} total` : `FY${fyIdx0 + 1}`;
  };
  let salRollupPatch = nbPrev?.salaries_rollups ?? { rowCount: 368, rows: {} };
  if (needSalRollup) {
    salRollupPatch =
      nbPrev?.salaries_rollups && typeof nbPrev.salaries_rollups === "object"
        ? JSON.parse(JSON.stringify(nbPrev.salaries_rollups))
        : { rowCount: 368, rows: {} };
    if (!salRollupPatch.rows || typeof salRollupPatch.rows !== "object") salRollupPatch.rows = {};
    salRollupPatch.rowCount = Math.max(368, Number(salRollupPatch.rowCount) || 368);
    {
      const salHdr = salRollupPatch.rows["0"];
      const salMinCol = Object.keys(salHdr || {}).map(Number).filter((n) => Number.isInteger(n) && n >= 11).sort((a, b) => a - b)[0];
      const salFirstYm = salMinCol !== undefined ? parseRollupHeaderStartYm_(salHdr[String(salMinCol)]) : "";
      if (!salHdr || Object.keys(salHdr).length <= 2 || (allowHeaderRefresh && (!salFirstYm || salFirstYm !== bridgeMonths[0]?.ym))) {
        const nextSalHdr = { ...(salHdr || {}), "0": salHdr?.["0"] || "Name", "1": salHdr?.["1"] || "Role" };
        for (let bm = 0; bm < 36; bm++) {
          const hdrVal = bridgeMonths[bm]?.startSerial ?? bridgeMonths[bm]?.label;
          if (hdrVal !== undefined && hdrVal !== "") nextSalHdr[String(11 + bm * 7)] = hdrVal;
        }
        salRollupPatch.rows["0"] = nextSalHdr;
      }
    }
    const salSummaryMap = /** @type {Array<[string, string, boolean]>} */ ([
      ["59", "grossStaffCost", true],
      ["61", "netDeliveryStaffCost", false],
      ["62", "netNonDeliveryStaffCost", false],
      ["64", "eaAnnualReset", false],
      ["65", "eaAvailable", false],
      ["66", "eaClaimed", false],
      ["67", "erNicPayable", false],
      ["68", "eaRemaining", false],
      ["70", "hmrcPayable", false],
      ["72", "netPayCash", false],
      ["73", "hmrcCash", false],
      ["74", "pensionCash", false],
      ["76", "totalSalariesCash", false],
      ["359", "netPayCash", false],
      ["360", "hmrcCash", false],
      ["361", "pensionCash", false],
    ]);
    for (let bm = 0; bm < 36; bm++) {
      const m = wStart + bm;
      const sr = result.salariesResult?.monthlyRollups?.[m];
      if (!sr) continue;
      const baseCol = 11 + bm * 7;
      for (const [r0Str, prop, hasDelNonDel] of salSummaryMap) {
        if (!salRollupPatch.rows[r0Str] || typeof salRollupPatch.rows[r0Str] !== "object") {
          salRollupPatch.rows[r0Str] = {};
        }
        salRollupPatch.rows[r0Str][String(baseCol)] = sr[prop];
        if (hasDelNonDel) {
          salRollupPatch.rows[r0Str][String(baseCol + 3)] = sr.deliveryGrossStaffCost;
          salRollupPatch.rows[r0Str][String(baseCol + 5)] = sr.nonDeliveryGrossStaffCost;
        }
      }
      const totalRowPairs = [
        ["54", sr.actualTotals],
        ["56", sr.actualDeliveryTotals],
        ["57", sr.actualNonDeliveryTotals],
        ["354", sr.totals],
        ["356", sr.deliveryTotals],
        ["357", sr.nonDeliveryTotals],
      ];
      for (const [r0Str, srcObj] of totalRowPairs) {
        if (!salRollupPatch.rows[r0Str] || typeof salRollupPatch.rows[r0Str] !== "object") {
          salRollupPatch.rows[r0Str] = {};
        }
        for (let fIdx = 0; fIdx < SAL_EFF_FIELDS.length; fIdx++) {
          salRollupPatch.rows[r0Str][String(baseCol + fIdx)] = toNumOrZero(srcObj?.[SAL_EFF_FIELDS[fIdx]]);
        }
      }
    }
    const statRecovByYm = {};
    for (const sr of result.salariesResult?.monthlyRollups || []) {
      if (!sr?.ym) continue;
      if (
        (sr.statutoryRecoveryModelled || 0) > 0 ||
        (sr.statutoryRecoveryClaimed || 0) > 0 ||
        sr.statutoryRecoveryIsActual
      ) {
        statRecovByYm[sr.ym] = {
          modelled: Math.round((sr.statutoryRecoveryModelled || 0) * 100) / 100,
          claimed: Math.round((sr.statutoryRecoveryClaimed || 0) * 100) / 100,
          isActual: Boolean(sr.statutoryRecoveryIsActual),
          delivery: Math.round((sr.deliveryStatutoryRecovery || 0) * 100) / 100,
          nonDelivery: Math.round((sr.nonDeliveryStatutoryRecovery || 0) * 100) / 100,
          hmrcPayableBeforeRecovery: Math.round((sr.hmrcPayableBeforeRecovery || 0) * 100) / 100,
        };
      }
    }
    salRollupPatch.statutoryRecoveryByYm = statRecovByYm;
  }

  let outgRollupPatch = nbPrev?.outgoings_rollups ?? { rowCount: 305, rows: {} };
  if (needOutgRollup || needOutgVatRowsOnly) {
    outgRollupPatch =
      nbPrev?.outgoings_rollups && typeof nbPrev.outgoings_rollups === "object"
        ? JSON.parse(JSON.stringify(nbPrev.outgoings_rollups))
        : { rowCount: 305, rows: {} };
    if (!outgRollupPatch.rows || typeof outgRollupPatch.rows !== "object") outgRollupPatch.rows = {};
    outgRollupPatch.rowCount = Math.max(305, Number(outgRollupPatch.rowCount) || 305);
    if (needOutgRollup) {
      const outHdr = outgRollupPatch.rows["0"];
      const outMinCol = Object.keys(outHdr || {}).map(Number).filter((n) => Number.isInteger(n) && n >= 6).sort((a, b) => a - b)[0];
      const outFirstYm = outMinCol !== undefined ? parseRollupHeaderStartYm_(outHdr[String(outMinCol)]) : "";
      if (!outHdr || Object.keys(outHdr).length <= 2 || (allowHeaderRefresh && (!outFirstYm || outFirstYm !== bridgeMonths[0]?.ym))) {
        const nextOutHdr = {
          ...(outHdr || {}),
          "0": outHdr?.["0"] || "Category",
          "19": fyTotalLabelForBridge_(bridgeMonths, 0),
          "34": fyTotalLabelForBridge_(bridgeMonths, 1),
          "49": fyTotalLabelForBridge_(bridgeMonths, 2),
        };
        for (let bm = 0; bm < 36; bm++) {
          const hdrVal = bridgeMonths[bm]?.startSerial ?? bridgeMonths[bm]?.label;
          if (hdrVal !== undefined && hdrVal !== "") nextOutHdr[String(colIdxForMonth36(bm))] = hdrVal;
        }
        outgRollupPatch.rows["0"] = nextOutHdr;
      }
    }
    const outgRes = result.outgoingsResult || {};
    const outgKeys = needOutgVatRowsOnly ? ["R304", "R305"] : Object.keys(outgRes);
    for (const key of outgKeys) {
      const arrN = outgRes[key];
      if (!/^R\d+$/.test(key) || !Array.isArray(arrN) || arrN.length < wStart + 36) continue;
      const arr36 = arrN.slice(wStart, wStart + 36);
      const rNum = Number(key.slice(1));
      if (!Number.isInteger(rNum) || rNum <= 0) continue;
      const r0Str = String(rNum - 1);
      const hasAnyVal = arr36.some((v) => v !== "" && v !== null && v !== undefined);
      if (!hasAnyVal && (!outgRollupPatch.rows[r0Str] || typeof outgRollupPatch.rows[r0Str] !== "object")) {
        continue;
      }
      if (!outgRollupPatch.rows[r0Str] || typeof outgRollupPatch.rows[r0Str] !== "object") {
        outgRollupPatch.rows[r0Str] = {};
      }
      const existingRow = outgRollupPatch.rows[r0Str];
      for (let bm = 0; bm < 36; bm++) {
        const colStr = String(colIdxForMonth36(bm));
        const v = arr36[bm];
        if (v === "" || v === null || v === undefined) {
          delete existingRow[colStr];
        } else {
          existingRow[colStr] = v;
        }
      }
      const sumSlice = (start, end) => {
        let tot = 0;
        let anyNum = false;
        for (let i = start; i < end; i++) {
          const v = arr36[i];
          if (typeof v === "number" && Number.isFinite(v)) {
            tot += v;
            anyNum = true;
          }
        }
        return anyNum ? tot : "";
      };
      const fyCols = [
        [19, 0, 12],
        [34, 12, 24],
        [49, 24, 36],
      ];
      for (const [totCol, sIdx, eIdx] of fyCols) {
        const totVal = sumSlice(sIdx, eIdx);
        if (totVal === "") delete existingRow[String(totCol)];
        else existingRow[String(totCol)] = totVal;
      }
    }
  }

  // Persist `budget_rollups` (rows R5..R260, calculated salary rows 58..112, FY totals cols 19/34/49, quarters)
  const sumArr36Slice_ = (arr, s, e) => {
    let tot = 0;
    let anyNum = false;
    for (let i = s; i < e; i++) {
      const v = arr?.[i];
      if (typeof v === "number" && Number.isFinite(v)) {
        tot += v;
        anyNum = true;
      }
    }
    return anyNum ? tot : "";
  };
  const fyTotalBands = [
    { fyIdx: 0, fyNum: 1, col: 19, s: 0, e: 12 },
    { fyIdx: 1, fyNum: 2, col: 34, s: 12, e: 24 },
    { fyIdx: 2, fyNum: 3, col: 49, s: 24, e: 36 },
  ];
  let budgetRollupPatch = nbPrev?.budget_rollups ?? { rowCount: 260, rows: {} };
  if (needBudRollup) {
    budgetRollupPatch =
      nbPrev?.budget_rollups && typeof nbPrev.budget_rollups === "object"
        ? JSON.parse(JSON.stringify(nbPrev.budget_rollups))
        : { rowCount: 260, rows: {} };
    if (!budgetRollupPatch.rows || typeof budgetRollupPatch.rows !== "object") budgetRollupPatch.rows = {};
    budgetRollupPatch.rowCount = Math.max(260, Number(budgetRollupPatch.rowCount) || 260);
    {
      const budHdr = budgetRollupPatch.rows["0"];
      const budMinCol = Object.keys(budHdr || {}).map(Number).filter((n) => Number.isInteger(n) && n >= 6).sort((a, b) => a - b)[0];
      const budFirstYm = budMinCol !== undefined ? parseRollupHeaderStartYm_(budHdr[String(budMinCol)]) : "";
      if (!budHdr || Object.keys(budHdr).length <= 2 || (allowHeaderRefresh && (!budFirstYm || budFirstYm !== bridgeMonths[0]?.ym))) {
        const nextBudHdr = {
          ...(budHdr || {}),
          "0": budHdr?.["0"] || "Budget",
          "19": fyTotalLabelForBridge_(bridgeMonths, 0),
          "34": fyTotalLabelForBridge_(bridgeMonths, 1),
          "49": fyTotalLabelForBridge_(bridgeMonths, 2),
        };
        for (let bm = 0; bm < 36; bm++) {
          const hdrVal = bridgeMonths[bm]?.startSerial ?? bridgeMonths[bm]?.label;
          if (hdrVal !== undefined && hdrVal !== "") nextBudHdr[String(colIdxForMonth36(bm))] = hdrVal;
        }
        budgetRollupPatch.rows["0"] = nextBudHdr;
      }
    }
    if (!budgetRollupPatch.rows["1"] || Object.keys(budgetRollupPatch.rows["1"]).length === 0) {
      const budStatus = {};
      for (let bm = 0; bm < 36; bm++) budStatus[String(colIdxForMonth36(bm))] = "Budget";
      budgetRollupPatch.rows["1"] = budStatus;
    }
    for (const [rKey, arrN] of Object.entries(result.budgetResult?.rows || {})) {
      if (!/^R\d+$/.test(rKey) || !Array.isArray(arrN) || arrN.length < wStart + 36) continue;
      const arr36 = arrN.slice(wStart, wStart + 36);
      const rNum = Number(rKey.slice(1));
      if (!Number.isInteger(rNum) || rNum <= 0) continue;
      const r0Str = String(rNum - 1);
      if (rNum === 115) {
        const hasAnyEa = arr36.some((v) => typeof v === "number" && Number.isFinite(v) && Math.abs(v) > 0.0001);
        if (!hasAnyEa) {
          delete budgetRollupPatch.rows[r0Str];
          continue;
        }
      }
      if (!budgetRollupPatch.rows[r0Str] || typeof budgetRollupPatch.rows[r0Str] !== "object") {
        budgetRollupPatch.rows[r0Str] = {};
      }
      const rowObj = budgetRollupPatch.rows[r0Str];
      if (rNum === 115) {
        rowObj["0"] = "Employment allowance";
      }
      for (let bm = 0; bm < 36; bm++) {
        const colStr = String(colIdxForMonth36(bm));
        const v = arr36[bm];
        if (v === "" || v === null || v === undefined) delete rowObj[colStr];
        else rowObj[colStr] = v;
      }
      for (const b of fyTotalBands) {
        const preFy = result.budgetResult?.fyTotals?.[winFyOffset + b.fyIdx]?.[rKey];
        const totVal = preFy !== undefined ? preFy : sumArr36Slice_(arr36, b.s, b.e);
        if (totVal === "" || totVal === null || totVal === undefined) delete rowObj[String(b.col)];
        else rowObj[String(b.col)] = totVal;
      }
    }
    const activeSalRows = new Set();
    const perFyBud = isBudgetPerFyEnabled(inputs.budgetItems, budgetRollupPatch);
    if (perFyBud) budgetRollupPatch.perFyListsEnabled = true;
    const bridgeFyStartYms = [
      String(bridgeMonths[0]?.ym || "").trim(),
      String(bridgeMonths[12]?.ym || "").trim(),
      String(bridgeMonths[24]?.ym || "").trim(),
    ];
    if (result.budgetResult?.salaryItemMonthlyByRow instanceof Map) {
      for (const [sRowNum, arrN] of result.budgetResult.salaryItemMonthlyByRow.entries()) {
        activeSalRows.add(sRowNum);
        const arr36 = arrN.slice(wStart, wStart + 36);
        const r0Str = String(sRowNum - 1);
        if (!budgetRollupPatch.rows[r0Str] || typeof budgetRollupPatch.rows[r0Str] !== "object") {
          budgetRollupPatch.rows[r0Str] = {};
        }
        const rowObj = budgetRollupPatch.rows[r0Str];
        if (perFyBud) {
          for (const [fyOff, colKey] of [[0, "5"], [1, "71"], [2, "76"]]) {
            const fyYm = bridgeFyStartYms[fyOff] || "";
            const costPm = fyYm ? result.budgetResult?.salaryItemCostPmByFyAndRow?.get(`${fyYm}:${sRowNum}`) : undefined;
            if (typeof costPm === "number" && Number.isFinite(costPm) && costPm !== 0) {
              rowObj[colKey] = costPm;
            } else {
              delete rowObj[colKey];
            }
          }
        } else {
          const costPm = result.budgetResult?.salaryItemCostPmByRow?.get(sRowNum);
          if (typeof costPm === "number" && Number.isFinite(costPm) && costPm !== 0) {
            rowObj["5"] = costPm;
          } else {
            delete rowObj["5"];
          }
        }
        for (let bm = 0; bm < 36; bm++) {
          const colStr = String(colIdxForMonth36(bm));
          const v = arr36[bm];
          if (v === "" || v === null || v === undefined) delete rowObj[colStr];
          else rowObj[colStr] = v;
        }
        for (const b of fyTotalBands) {
          const totVal = sumArr36Slice_(arr36, b.s, b.e);
          if (totVal === "") delete rowObj[String(b.col)];
          else rowObj[String(b.col)] = totVal;
        }
      }
    }
    for (let sRn = 58; sRn <= 112; sRn++) {
      if (!activeSalRows.has(sRn)) {
        delete budgetRollupPatch.rows[String(sRn - 1)];
      }
    }
    const prevRuleCells =
      nbPrev?.budget_rollups?._salaryRuleCells && typeof nbPrev.budget_rollups._salaryRuleCells === "object"
        ? nbPrev.budget_rollups._salaryRuleCells
        : {};
    const prevRemovedCells =
      nbPrev?.budget_rollups?._prevSalaryRuleCells && typeof nbPrev.budget_rollups._prevSalaryRuleCells === "object"
        ? nbPrev.budget_rollups._prevSalaryRuleCells
        : {};
    const nextRuleCells = {};
    const nextParityCells = {};
    for (const rc of result.budgetResult?.salaryRuleAppliedCells || []) {
      if (Number.isInteger(rc?.rowNum) && Number.isInteger(rc?.colIdx) && rc.colIdx >= 0) {
        const rcKey = `${rc.rowNum}:${rc.colIdx}`;
        nextRuleCells[rcKey] = rc.value;
        if (rc.isParityOverride) nextParityCells[rcKey] = true;
      }
    }
    const nextPrevRemoved = {};
    for (const k of [...Object.keys(prevRemovedCells), ...Object.keys(prevRuleCells)]) {
      if (!Object.prototype.hasOwnProperty.call(nextRuleCells, k)) {
        nextPrevRemoved[k] = true;
      }
    }
    budgetRollupPatch._salaryRuleCells = nextRuleCells;
    if (Object.keys(nextParityCells).length > 0) {
      budgetRollupPatch._salaryParityCells = nextParityCells;
    } else {
      delete budgetRollupPatch._salaryParityCells;
    }
    const eaSchedule36 = Array.isArray(result.budgetResult?.employmentAllowanceSchedule)
      ? result.budgetResult.employmentAllowanceSchedule.slice(wStart, wStart + 36)
      : [];
    const nextEaMonthCols = {};
    for (let bm = 0; bm < eaSchedule36.length; bm++) {
      const step = eaSchedule36[bm];
      if (step?.applied && Number(step.eaClaimed) > 0.0001) {
        nextEaMonthCols[String(colIdxForMonth36(bm))] = Math.round(step.eaClaimed * 100) / 100;
      }
    }
    if (Object.keys(nextEaMonthCols).length > 0) {
      budgetRollupPatch._eaMonthCols = nextEaMonthCols;
    } else {
      delete budgetRollupPatch._eaMonthCols;
    }
    if (Object.keys(nextPrevRemoved).length > 0) {
      budgetRollupPatch._prevSalaryRuleCells = nextPrevRemoved;
    } else {
      delete budgetRollupPatch._prevSalaryRuleCells;
    }
    if (Array.isArray(result.budgetResult?.quarters)) {
      budgetRollupPatch.quarters = result.budgetResult.quarters.slice(winFyOffset * 4, winFyOffset * 4 + 12);
    }
  }

  // Keep `pulse_budget_items.fy_totals` & Phase 2 system mirror rows in sync
  const budgetItemUpdates = [];
  const budgetItemMonthlyPatches = [];
  const budgetSystemInserts = [];
  const budgetSystemDeleteIds = [];
  if (needBudRollup) {
    const perFyBudItems = isBudgetPerFyEnabled(inputs.budgetItems, budgetRollupPatch);
    const bridgeFyStartYms = [
      String(bridgeMonths[0]?.ym || "").trim(),
      String(bridgeMonths[12]?.ym || "").trim(),
      String(bridgeMonths[24]?.ym || "").trim(),
    ];

    // Sync Assumed Direct Costs % (`R13..R15`) onto `pulse_budget_items` for enabled FYs
    const normAssumedDcMap = normalizeAssumedDirectCostsByFy(budgetRollupPatch?.assumedDirectCostsByFy);
    const enabledDcFyIdxSet = new Set();
    for (let f = 0; f < 3; f++) {
      const fYm = bridgeFyStartYms[f];
      if (fYm && normAssumedDcMap[fYm]?.enabled) enabledDcFyIdxSet.add(f);
    }
    if (enabledDcFyIdxSet.size > 0) {
      const existingByRow = new Map();
      for (const bi of inputs.budgetItems || []) {
        const rn = Number(bi?.sheet_row_num);
        if (Number.isInteger(rn) && (rn === 13 || rn === 14 || rn === 15) && !existingByRow.has(rn)) {
          existingByRow.set(rn, bi);
        }
      }
      const dcLabels = {
        13: "Confirmed direct costs",
        14: "Pipeline direct costs",
        15: "NB to find direct costs",
      };
      for (const rn of [13, 14, 15]) {
        const arrN = result.budgetResult?.rows?.[`R${rn}`];
        if (!Array.isArray(arrN)) continue;
        const arr36 = arrN.slice(wStart, wStart + 36);
        const existingItem = existingByRow.get(rn) || null;
        const prevYm = existingItem?.monthly_ym_values && typeof existingItem.monthly_ym_values === "object"
          ? { ...existingItem.monthly_ym_values }
          : {};
        const prevCols = existingItem?.monthly_values && typeof existingItem.monthly_values === "object"
          ? { ...existingItem.monthly_values }
          : {};
        let dirty = false;
        for (const f of enabledDcFyIdxSet) {
          for (let m = 0; m < 12; m++) {
            const bm = f * 12 + m;
            const ym = bridgeMonths[bm]?.ym;
            const colStr = String(colIdxForMonth36(bm));
            const val = Math.round((Number(arr36[bm]) || 0) * 100) / 100;
            if (ym && Math.abs(toNumOrZero(prevYm[ym]) - val) > 0.004) {
              prevYm[ym] = val;
              dirty = true;
            }
            if (Math.abs(toNumOrZero(prevCols[colStr]) - val) > 0.004) {
              prevCols[colStr] = val;
              dirty = true;
            }
          }
        }
        if (existingItem?.id && dirty) {
          budgetItemMonthlyPatches.push({
            id: existingItem.id,
            monthly_ym_values: prevYm,
            monthly_values: prevCols,
          });
          existingItem.monthly_ym_values = prevYm;
          existingItem.monthly_values = prevCols;
        } else if (!existingItem && arr36.some((v, idx) => enabledDcFyIdxSet.has(Math.floor(idx / 12)) && Math.abs(Number(v) || 0) > 0.004)) {
          const newTotals = {};
          for (const b of fyTotalBands) {
            const tVal = sumArr36Slice_(arr36, b.s, b.e);
            if (tVal !== "" && Number.isFinite(Number(tVal))) {
              newTotals[String(b.fyNum)] = Math.round(Number(tVal) * 100) / 100;
            }
          }
          budgetSystemInserts.push({
            client_id: clientId,
            client_name: resolvedName,
            section: "direct_cost",
            sort_order: rn,
            sheet_row_num: rn,
            fy_start_ym: null,
            name: dcLabels[rn],
            equiv_salary: 0,
            start_date: "",
            end_date: "",
            delivery_pct: 1,
            making_up_cos_pct: 0,
            monthly_ym_values: prevYm,
            monthly_values: prevCols,
            fy_totals: newTotals,
            raw_scalars: { "0": dcLabels[rn] },
            custom_formulas: {},
            cell_notes: {},
          });
        }
      }
    }

    // Sync system mirror rows for Budget Commissions (`_isSystemBudgetCommissionRow`, bottom-up 251 -> 149)
    const normCommMap = normalizeBudgetCommissionsByFy(budgetRollupPatch?.commissionsAssumptionsByFy);
    const hasAnyCommEnabled = Object.values(normCommMap).some((cfg) => cfg?.enabled);
    const existingCommMirrorRows = (inputs.budgetItems || []).filter((it) => isSystemBudgetCommissionExpenseItem(it));
    if (hasAnyCommEnabled || existingCommMirrorRows.length > 0) {
      const commDel36 = (result.budgetResult?.budgetCommDelMonths || []).slice(wStart, wStart + 36);
      const commNonDel36 = (result.budgetResult?.budgetCommNonDelMonths || []).slice(wStart, wStart + 36);

      const upsertCommMirrorSpec = (specs) => {
        const usedByScope = new Map();
        for (const it of inputs.budgetItems || []) {
          if (isSystemBudgetCommissionExpenseItem(it)) continue;
          const rn = Number(it?.sheet_row_num);
          if (!Number.isInteger(rn) || rn < 149 || rn > 251) continue;
          const scopeKey = perFyBudItems ? String(it?.fy_start_ym || "").trim() : "__shared__";
          if (!usedByScope.has(scopeKey)) usedByScope.set(scopeKey, new Set());
          usedByScope.get(scopeKey).add(rn);
        }
        const claimBottomUpSlot = (scopeKey, preferredRn = null) => {
          if (!usedByScope.has(scopeKey)) usedByScope.set(scopeKey, new Set());
          const used = usedByScope.get(scopeKey);
          if (Number.isInteger(preferredRn) && preferredRn >= 149 && preferredRn <= 251 && !used.has(preferredRn)) {
            used.add(preferredRn);
            return preferredRn;
          }
          for (let rn = 251; rn >= 149; rn--) {
            if (!used.has(rn)) {
              used.add(rn);
              return rn;
            }
          }
          return null;
        };

        const matchedIds = new Set();
        for (const spec of specs) {
          const existing = existingCommMirrorRows.find(
            (it) =>
              it?.raw_scalars?._sysBudCommKind === spec.kind &&
              (perFyBudItems ? String(it?.fy_start_ym || "").trim() === spec.fyStartYm : true)
          );
          if (!spec.hasNonZero) continue;
          if (existing?.id) {
            matchedIds.add(existing.id);
            const targetRow = claimBottomUpSlot(
              perFyBudItems ? spec.fyStartYm : "__shared__",
              Number(existing.sheet_row_num)
            );
            const prevYm = existing.monthly_ym_values || {};
            const prevCols = existing.monthly_values || {};
            const ymChanged = Object.keys({ ...prevYm, ...spec.ymMap }).some(
              (k) => Math.abs(toNumOrZero(prevYm[k]) - toNumOrZero(spec.ymMap[k])) > 0.004
            );
            const rowChanged = targetRow !== null && Number(existing.sheet_row_num) !== targetRow;
            if (ymChanged || rowChanged || Math.abs(toNumOrZero(existing.delivery_pct) - spec.delFrac) > 0.001) {
              budgetItemMonthlyPatches.push({
                id: existing.id,
                ...(rowChanged ? { sheet_row_num: targetRow, sort_order: targetRow } : {}),
                delivery_pct: spec.delFrac,
                name: spec.name,
                monthly_ym_values: spec.ymMap,
                monthly_values: spec.colMap,
                fy_totals: spec.fyTotals,
                raw_scalars: {
                  ...(existing.raw_scalars || {}),
                  "0": spec.name,
                  "4": spec.delFrac,
                  _isSystemBudgetCommissionRow: true,
                  _sysBudCommKind: spec.kind,
                },
              });
            }
          } else {
            const slot = claimBottomUpSlot(perFyBudItems ? spec.fyStartYm : "__shared__", null);
            if (slot !== null) {
              budgetSystemInserts.push({
                client_id: clientId,
                client_name: resolvedName,
                section: "expense",
                sort_order: slot,
                sheet_row_num: slot,
                fy_start_ym: perFyBudItems ? spec.fyStartYm : null,
                name: spec.name,
                equiv_salary: 0,
                start_date: "",
                end_date: "",
                delivery_pct: spec.delFrac,
                making_up_cos_pct: 0,
                monthly_ym_values: spec.ymMap,
                monthly_values: spec.colMap,
                fy_totals: spec.fyTotals,
                raw_scalars: {
                  "0": spec.name,
                  "4": spec.delFrac,
                  _isSystemBudgetCommissionRow: true,
                  _sysBudCommKind: spec.kind,
                },
                custom_formulas: {},
                cell_notes: {},
              });
            }
          }
        }
        for (const existing of existingCommMirrorRows) {
          if (existing?.id && !matchedIds.has(existing.id)) {
            budgetSystemDeleteIds.push(existing.id);
          }
        }
      };

      const specs = [];
      const kinds = [
        { kind: "delivery", name: SYSTEM_BUDGET_COMM_DELIVERY_NAME, delFrac: 1, vec36: commDel36 },
        { kind: "non_delivery", name: SYSTEM_BUDGET_COMM_NONDELIVERY_NAME, delFrac: 0, vec36: commNonDel36 },
      ];
      if (perFyBudItems) {
        for (let f = 0; f < 3; f++) {
          const fyYm = bridgeFyStartYms[f];
          if (!fyYm) continue;
          for (const kd of kinds) {
            const ymMap = {};
            const colMap = {};
            let total = 0;
            let hasNonZero = false;
            for (let m = 0; m < 12; m++) {
              const bm = f * 12 + m;
              const val = Math.round((Number(kd.vec36[bm]) || 0) * 100) / 100;
              if (Math.abs(val) > 0.004) hasNonZero = true;
              const ym = bridgeMonths[bm]?.ym;
              const colStr = String(colIdxForMonth36(bm));
              if (ym && val !== 0) ymMap[ym] = val;
              if (val !== 0) colMap[colStr] = val;
              total += val;
            }
            specs.push({
              ...kd,
              fyStartYm: fyYm,
              ymMap,
              colMap,
              fyTotals: hasNonZero ? { [String(f + 1)]: Math.round(total * 100) / 100 } : {},
              hasNonZero,
            });
          }
        }
      } else {
        for (const kd of kinds) {
          const ymMap = {};
          const colMap = {};
          const fyTotals = {};
          let hasNonZero = false;
          for (let f = 0; f < 3; f++) {
            let fTot = 0;
            for (let m = 0; m < 12; m++) {
              const bm = f * 12 + m;
              const val = Math.round((Number(kd.vec36[bm]) || 0) * 100) / 100;
              if (Math.abs(val) > 0.004) hasNonZero = true;
              const ym = bridgeMonths[bm]?.ym;
              const colStr = String(colIdxForMonth36(bm));
              if (ym && val !== 0) ymMap[ym] = val;
              if (val !== 0) colMap[colStr] = val;
              fTot += val;
            }
            if (Math.abs(fTot) > 0.004) fyTotals[String(f + 1)] = Math.round(fTot * 100) / 100;
          }
          specs.push({ ...kd, fyStartYm: null, ymMap, colMap, fyTotals, hasNonZero });
        }
      }
      upsertCommMirrorSpec(specs);
    }

    for (const bItem of inputs.budgetItems || []) {
      if (!bItem?.id) continue;
      if (isSystemBudgetCommissionExpenseItem(bItem)) continue;
      const rn = Number(bItem?.sheet_row_num);
      const hasValidRow = Number.isInteger(rn) && rn > 0;
      const itemFyYm = String(bItem?.fy_start_ym || "").trim();
      const isPerFyItem = perFyBudItems && /^\d{4}-\d{2}$/.test(itemFyYm) && isPerFyBudgetSection(bItem.section, rn);
      let vec36 = null;
      if (bItem.section === "salary" && result.budgetResult?.salaryItemMonthlyById?.has(bItem.id)) {
        vec36 = result.budgetResult.salaryItemMonthlyById.get(bItem.id).slice(wStart, wStart + 36);
      } else if (!isPerFyItem && bItem.section === "salary" && hasValidRow && result.budgetResult?.salaryItemMonthlyByRow?.has(rn)) {
        vec36 = result.budgetResult.salaryItemMonthlyByRow.get(rn).slice(wStart, wStart + 36);
      } else if (!isPerFyItem && hasValidRow && Array.isArray(result.budgetResult?.rows?.[`R${rn}`])) {
        vec36 = result.budgetResult.rows[`R${rn}`].slice(wStart, wStart + 36);
      } else {
        vec36 = new Array(36).fill("");
        const itemBridgeFyIdx = isPerFyItem ? bridgeFyStartYms.indexOf(itemFyYm) : -1;
        for (let bm = 0; bm < 36; bm++) {
          if (isPerFyItem && Math.floor(bm / 12) !== itemBridgeFyIdx) continue;
          const ym = bridgeMonths[bm]?.ym || "";
          const colStr = String(colIdxForMonth36(bm));
          const raw =
            (ym && bItem.monthly_ym_values && Object.prototype.hasOwnProperty.call(bItem.monthly_ym_values, ym))
              ? bItem.monthly_ym_values[ym]
              : bItem.monthly_values?.[colStr];
          if (raw !== "" && raw !== null && raw !== undefined && Number.isFinite(Number(raw))) {
            vec36[bm] = Number(raw);
          }
        }
      }
      const nextFyTotals = {};
      for (const b of fyTotalBands) {
        const tVal = sumArr36Slice_(vec36, b.s, b.e);
        if (tVal !== "" && Number.isFinite(Number(tVal))) {
          nextFyTotals[String(b.fyNum)] = Math.round(Number(tVal) * 100) / 100;
        }
      }
      const prevFy = bItem.fy_totals && typeof bItem.fy_totals === "object" ? bItem.fy_totals : {};
      const changed = ["1", "2", "3"].some(
        (k) => (prevFy[k] ?? null) !== (nextFyTotals[k] ?? null) && Math.abs(toNumOrZero(prevFy[k]) - toNumOrZero(nextFyTotals[k])) > 1e-6
      ) || Object.keys(prevFy).some((k) => !Object.prototype.hasOwnProperty.call(nextFyTotals, k));
      if (changed) {
        budgetItemUpdates.push({ id: bItem.id, fy_totals: nextFyTotals });
      }
    }
  }

  // Persist `reconciled_rollups` & `budget_targets`/`ym_budget_targets` for NBtoFind
  let reconciledRollupPatch = nbPrev?.reconciled_rollups ?? {};
  let budgetTargetsCol = nbPrev?.budget_targets ?? {};
  let ymBudgetTargets = nbPrev?.ym_budget_targets ?? {};
  if (needNbRollup) {
    reconciledRollupPatch =
      nbPrev?.reconciled_rollups && typeof nbPrev.reconciled_rollups === "object"
        ? JSON.parse(JSON.stringify(nbPrev.reconciled_rollups))
        : {};
    delete reconciledRollupPatch._salariesRollups;
    delete reconciledRollupPatch._outgoingsRollups;
    delete reconciledRollupPatch._budgetRollups;
    const prevNbMeta =
      reconciledRollupPatch._nbMeta && typeof reconciledRollupPatch._nbMeta === "object"
        ? reconciledRollupPatch._nbMeta
        : {};
    reconciledRollupPatch._nbMeta = {
      ...prevNbMeta,
      rowCount: Math.max(25, Number(prevNbMeta.rowCount) || 25),
    };
    {
      const nbHdr = reconciledRollupPatch["0"];
      const nbMinCol = Object.keys(nbHdr || {}).map(Number).filter((n) => Number.isInteger(n) && n >= 6).sort((a, b) => a - b)[0];
      const nbFirstYm = nbMinCol !== undefined ? parseRollupHeaderStartYm_(nbHdr[String(nbMinCol)]) : "";
      if (!nbHdr || Object.keys(nbHdr).length <= 2 || (allowHeaderRefresh && (!nbFirstYm || nbFirstYm !== bridgeMonths[0]?.ym))) {
        const nextNbHdr = {
          ...(nbHdr || {}),
          "0": nbHdr?.["0"] || "NB to find",
          "19": fyTotalLabelForBridge_(bridgeMonths, 0),
          "34": fyTotalLabelForBridge_(bridgeMonths, 1),
          "49": fyTotalLabelForBridge_(bridgeMonths, 2),
        };
        for (let bm = 0; bm < 36; bm++) {
          const hdrVal =
            bm === 0
              ? (bridgeMonths[0]?.startSerial ?? bridgeMonths[0]?.label)
              : (bridgeMonths[bm]?.endSerial ?? bridgeMonths[bm]?.startSerial ?? bridgeMonths[bm]?.label);
          if (hdrVal !== undefined && hdrVal !== "") nextNbHdr[String(colIdxForMonth36(bm))] = hdrVal;
        }
        reconciledRollupPatch["0"] = nextNbHdr;
      }
    }
    if (!reconciledRollupPatch["7"]?.["0"]) reconciledRollupPatch["7"] = { ...(reconciledRollupPatch["7"] || {}), "0": "Use targets?" };
    if (!reconciledRollupPatch["8"]?.["0"]) reconciledRollupPatch["8"] = { ...(reconciledRollupPatch["8"] || {}), "0": nbPrev?.use_targets || "No" };
    if (!reconciledRollupPatch["10"]?.["0"]) reconciledRollupPatch["10"] = { ...(reconciledRollupPatch["10"] || {}), "0": "Use budget for revenue targets?" };
    if (!reconciledRollupPatch["20"]?.["0"]) reconciledRollupPatch["20"] = { ...(reconciledRollupPatch["20"] || {}), "0": nbPrev?.direct_costs_pct || "0%" };

    const nbRes = result.nbToFindResult || {};
    const nbRowSpec = [
      ["2", nbRes.R3, true],
      ["4", nbRes.R5, true],
      ["9", nbRes.R10, true],
      ["11", nbRes.R12, true],
      ["13", nbRes.R14, true],
      ["17", nbRes.R18, true],
      ["19", nbRes.R20, true],
      ["22", nbRes.R23, true],
      ["24", nbRes.R25, false],
    ];
    for (const [r0Str, arrN, hasFyTot] of nbRowSpec) {
      if (!Array.isArray(arrN)) continue;
      const arr36 = arrN.slice(wStart, wStart + 36);
      if (!reconciledRollupPatch[r0Str] || typeof reconciledRollupPatch[r0Str] !== "object") {
        reconciledRollupPatch[r0Str] = {};
      }
      const rowObj = reconciledRollupPatch[r0Str];
      for (let bm = 0; bm < 36; bm++) {
        const colStr = String(colIdxForMonth36(bm));
        const v = arr36[bm];
        if (v === "" || v === null || v === undefined) delete rowObj[colStr];
        else rowObj[colStr] = v;
      }
      if (hasFyTot) {
        for (const b of fyTotalBands) {
          const totVal = sumArr36Slice_(arr36, b.s, b.e);
          if (totVal === "") delete rowObj[String(b.col)];
          else rowObj[String(b.col)] = totVal;
        }
      }
    }
    budgetTargetsCol = {};
    ymBudgetTargets = {};
    for (let m = 0; m < fyMonths.length; m++) {
      const v = nbRes.R12?.[m];
      if (v !== "" && v !== null && v !== undefined && fyMonths[m]?.ym) {
        ymBudgetTargets[fyMonths[m].ym] = v;
      }
    }
    for (let bm = 0; bm < 36; bm++) {
      const v = nbRes.R12?.[wStart + bm];
      if (v !== "" && v !== null && v !== undefined) {
        budgetTargetsCol[String(colIdxForMonth36(bm))] = v;
      }
    }
  }

  nbPatchPayload = needNbTableWrite
    ? {
        salaries_rollups: salRollupPatch,
        outgoings_rollups: outgRollupPatch,
        budget_rollups: budgetRollupPatch,
        reconciled_rollups: reconciledRollupPatch,
        budget_targets: budgetTargetsCol,
        ym_budget_targets: ymBudgetTargets,
        updated_at: nowIso,
      }
    : null;

  const { dirtySeq: latestDirtySeq, cleanSeq: latestCleanSeq } = await readCurrentRecalcSeqs_(clientId);
  const supersededByNewerRun = Boolean(
    observedDirtySeq >= 0 && (latestCleanSeq > observedDirtySeq || latestDirtySeq > observedDirtySeq)
  );

  if (supersededByNewerRun) {
    await recordSupersededDirtyDomains_(clientId, effectiveDirtyDomains).catch(() => {});
    return {
      ok: true,
      persisted: false,
      skippedSuperseded: true,
      clientId,
      clientName: resolvedName,
      commSyncDirtyDomains: [],
      counts: {
        rollups: 0,
        statements: 0,
        vat: 0,
        cash: 0,
        year0: 0,
        employeesUpdated: 0,
        nbRollupsUpdated: 0,
        systemOutgoingRowsUpdated: 0,
        outgoingItemTotalsUpdated: 0,
        metricSeriesUpserted: 0,
        metricSeriesDeleted: 0,
        jobRecognitionsUpserted: 0,
        jobRecognitionsDeleted: 0,
        dagStateUpdated: false,
        skippedSuperseded: true,
      },
      inputs,
      result,
    };
  }

  const shouldCleanupRollups = Boolean(
    (closure.isFull || closure.runCalcs) &&
      bridgeCalcsRollups.length > 0 &&
      (inputs.existingRollups || []).some((r) => Number(r.month_index) > bridgeCalcsRollups.length)
  );

  // Attempt atomic core outputs commit (Migration 0081/0087) when payload fits cleanly inside one RPC transaction
  let stage5Stats;
  let prepRawS5 = null;
  let committedCoreViaRpc = false;
  let supersededInDb = false;

  if (stage5Status.stage5Ready && typeof supabase.rpc === "function") {
    const prepStage5 = await persistStage5ContinuousArtifacts_({
      supabase,
      clientId,
      clientName: resolvedName,
      scenarioId: "base",
      inputs,
      result,
      closure,
      nowIso,
      readConcurrency,
      writeConcurrency,
      deferDagStateCommit: true,
      skipWritesForAtomicRpc: true,
      dagWasStale,
      effectiveDirtyDomains,
      forceRefreshHeaders,
    });
    const rawS5 = /** @type {any} */ (prepStage5)?.rawArtifacts || null;
    prepRawS5 = rawS5;
    const totalCoreRows =
      rollupUpserts.length +
      stmtUpserts.length +
      vatUpserts.length +
      cashUpserts.length +
      year0Upserts.length +
      (rawS5?.seriesUpserts?.length || 0) +
      (rawS5?.jobRecUpserts?.length || 0);

    if (rawS5 && totalCoreRows <= MAX_ATOMIC_RECALC_RPC_ROWS) {
      let rpcRes = null;
      let rpcThrownErr = null;
      try {
        rpcRes = await supabase.rpc("commit_recalc_core_outputs_tx", {
          p_client_id: clientId,
          p_client_name: resolvedName,
          p_scenario_id: "base",
          p_now_iso: nowIso,
          p_observed_dirty_seq: Math.max(0, Number(observedDirtySeq) || 0),
          p_mark_clean: Boolean(!hadPreSyncError),
          p_rollups: rollupUpserts,
          p_cleanup_rollups_gt: shouldCleanupRollups ? bridgeCalcsRollups.length : null,
          p_statements: stmtUpserts,
          p_vat_rows: vatUpserts,
          p_cashflow_rows: cashUpserts,
          p_year0_rows: year0Upserts,
          p_nb_patch: nbPatchPayload,
          p_series_upserts: rawS5.seriesUpserts,
          p_stale_series_ids: rawS5.staleSeriesIds,
          p_job_rec_upserts: rawS5.jobRecUpserts,
          p_stale_job_rec_ids: rawS5.staleJobRecIds,
          p_dag_state: !hadPreSyncError ? rawS5.dagPayload : null,
        });
      } catch (thrown) {
        rpcThrownErr = thrown;
      }
      const rpcErr = rpcThrownErr || rpcRes?.error || null;
      if (!rpcErr && rpcRes?.data?.ok) {
        committedCoreViaRpc = true;
        supersededInDb = Boolean(rpcRes.data.superseded_in_db);
        const { rawArtifacts: _drop, ...cleanStats } = /** @type {any} */ (prepStage5);
        stage5Stats = cleanStats;
        if (nbPatchPayload && inputs.nbToFindRow) {
          Object.assign(inputs.nbToFindRow, nbPatchPayload);
        }
        if (nbPatchPayload) nbRollupsUpdated = true;
        await clearDagStateStale_(clientId).catch(() => {});
      } else if (rpcErr) {
        const msg = String(rpcErr?.message || rpcErr);
        const code = String(rpcErr?.code || "");
        const isTimeoutErr =
          code === "57014" ||
          String(rpcErr?.name || "") === "TimeoutError" ||
          /canceling statement due to statement timeout|aborted due to timeout|\bTimeoutError\b|\bETIMEDOUT\b|\bUND_ERR_CONNECT_TIMEOUT\b/i.test(msg);
        const canFallback = isMissingStage7RpcError(rpcErr) || code === "23514" || isTimeoutErr;
        if (!canFallback) {
          throw new Error(`Atomic recalc commit failed: ${msg}`);
        }
        if (isTimeoutErr) {
          const lockStillHeld = lockHandle ? await renewClientRecalcRedisLock_(lockHandle, 90) : true;
          const postTimeoutSeqs = await readCurrentRecalcSeqs_(clientId).catch(() => null);
          const supersededAfterTimeout =
            !lockStillHeld ||
            !postTimeoutSeqs ||
            Number(postTimeoutSeqs.dirtySeq) > observedDirtySeq ||
            Number(postTimeoutSeqs.cleanSeq) > observedDirtySeq;
          if (supersededAfterTimeout) {
            console.warn(
              `[pureRelationalRecalcRunner] Skipping chunked fallback after timeout for ${resolvedName}: lockHeld=${lockStillHeld}, observedDirty=${observedDirtySeq}, latestDirty=${postTimeoutSeqs?.dirtySeq}, latestClean=${postTimeoutSeqs?.cleanSeq}`
            );
            supersededInDb = true;
          } else {
            console.warn(
              `[pureRelationalRecalcRunner] commit_recalc_core_outputs_tx timed out for ${resolvedName} (${totalCoreRows} rows); falling back to chunked upserts: ${msg}`
            );
          }
        }
      }
    }
  }

  if (supersededInDb) {
    await recordSupersededDirtyDomains_(clientId, effectiveDirtyDomains).catch(() => {});
    return {
      ok: true,
      persisted: false,
      skippedSuperseded: true,
      clientId,
      clientName: resolvedName,
      commSyncDirtyDomains: [],
      counts: {
        rollups: 0,
        statements: 0,
        vat: 0,
        cash: 0,
        year0: 0,
        employeesUpdated: 0,
        nbRollupsUpdated: 0,
        systemOutgoingRowsUpdated: 0,
        outgoingItemTotalsUpdated: 0,
        metricSeriesUpserted: 0,
        metricSeriesDeleted: 0,
        jobRecognitionsUpserted: 0,
        jobRecognitionsDeleted: 0,
        dagStateUpdated: false,
        skippedSuperseded: true,
      },
      inputs,
      result,
    };
  }

  if (!committedCoreViaRpc) {
    const stage5StatsPromise =
      stage5Status.stage5Ready
        ? persistStage5ContinuousArtifacts_({
            supabase,
            clientId,
            clientName: resolvedName,
            scenarioId: "base",
            inputs,
            result,
            closure,
            nowIso,
            readConcurrency,
            writeConcurrency,
            deferDagStateCommit: true,
            dagWasStale,
            effectiveDirtyDomains,
            forceRefreshHeaders,
            preparedRawArtifacts: prepRawS5,
          })
        : Promise.resolve({
            metricSeriesUpserted: 0,
            metricSeriesDeleted: 0,
            jobRecognitionsUpserted: 0,
            jobRecognitionsDeleted: 0,
            dagStateUpdated: false,
            skippedSuperseded: false,
          });

    const [, , , , , resolvedStage5Stats] = await Promise.all([
      upsertInChunks_(supabase, "pulse_job_monthly_rollups", rollupUpserts, "client_id,month_index", {
        concurrency: writeConcurrency,
      }),
      upsertInChunks_(supabase, "pulse_financial_statements", stmtUpserts, "client_id,statement_type,row_index", {
        concurrency: writeConcurrency,
      }),
      upsertInChunks_(supabase, "pulse_vat_schedules", vatUpserts, "client_id,row_index", {
        concurrency: writeConcurrency,
      }),
      upsertInChunks_(supabase, "pulse_cashflow_lines", cashUpserts, "client_id,row_index", {
        concurrency: writeConcurrency,
      }),
      upsertInChunks_(supabase, "pulse_year0_lines", year0Upserts, "client_id,row_index", {
        concurrency: writeConcurrency,
      }),
      stage5StatsPromise,
    ]);
    stage5Stats = resolvedStage5Stats;

    if (shouldCleanupRollups) {
      const { error: staleRollupErr } = await supabase
        .from("pulse_job_monthly_rollups")
        .delete()
        .eq("client_id", clientId)
        .gt("month_index", bridgeCalcsRollups.length);
      if (staleRollupErr) {
        throw new Error(`pulse_job_monthly_rollups stale month cleanup failed: ${staleRollupErr.message}`);
      }
    }
  }

  if (empUpdates.length > 0) {
    for (let i = 0; i < empUpdates.length; i += 25) {
      const slice = empUpdates.slice(i, i + 25);
      const resList = await Promise.all(
        slice.map((u) => {
          const { id: empId, ...fields } = u;
          return supabase
            .from("pulse_employees")
            .update({ ...fields, updated_at: nowIso })
            .eq("id", empId)
            .eq("client_id", clientId);
        })
      );
      const err = resList.find((r) => r.error)?.error;
      if (err) throw new Error(`pulse_employees monthly_ym updates failed: ${err.message}`);
    }
  }

  if (budgetItemUpdates.length > 0) {
    for (let i = 0; i < budgetItemUpdates.length; i += 25) {
      const slice = budgetItemUpdates.slice(i, i + 25);
      const resList = await Promise.all(
        slice.map((u) =>
          supabase
            .from("pulse_budget_items")
            .update({ fy_totals: u.fy_totals, updated_at: nowIso })
            .eq("id", u.id)
            .eq("client_id", clientId)
        )
      );
      const err = resList.find((r) => r.error)?.error;
      if (err) throw new Error(`pulse_budget_items fy_totals update failed: ${err.message}`);
    }
  }

  if (budgetItemMonthlyPatches.length > 0) {
    for (let i = 0; i < budgetItemMonthlyPatches.length; i += 25) {
      const slice = budgetItemMonthlyPatches.slice(i, i + 25);
      const resList = await Promise.all(
        slice.map((u) => {
          const { id: bId, ...fields } = u;
          return supabase
            .from("pulse_budget_items")
            .update({ ...fields, updated_at: nowIso })
            .eq("id", bId)
            .eq("client_id", clientId);
        })
      );
      const err = resList.find((r) => r.error)?.error;
      if (err) throw new Error(`pulse_budget_items system patch failed: ${err.message}`);
    }
  }

  if (budgetSystemDeleteIds.length > 0) {
    const { error: delSysErr } = await supabase
      .from("pulse_budget_items")
      .delete()
      .eq("client_id", clientId)
      .in("id", budgetSystemDeleteIds);
    if (delSysErr) throw new Error(`pulse_budget_items system delete failed: ${delSysErr.message}`);
  }

  if (budgetSystemInserts.length > 0) {
    const { error: insSysErr } = await supabase
      .from("pulse_budget_items")
      .insert(budgetSystemInserts.map((r) => ({ ...r, created_at: nowIso, updated_at: nowIso })));
    if (insSysErr) throw new Error(`pulse_budget_items system insert failed: ${insSysErr.message}`);
  }

  if (!committedCoreViaRpc && nbPatchPayload) {
    if (inputs.nbToFindRow?.id) {
      const { error: nbErr } = await supabase
        .from("pulse_nb_to_find")
        .update(nbPatchPayload)
        .eq("id", inputs.nbToFindRow.id)
        .eq("client_id", clientId);
      if (nbErr) throw new Error(`pulse_nb_to_find rollup patch failed: ${nbErr.message}`);
      Object.assign(inputs.nbToFindRow, nbPatchPayload);
    } else {
      const { data: upsertedNb, error: nbErr } = await supabase
        .from("pulse_nb_to_find")
        .upsert(
          {
            client_id: clientId,
            client_name: resolvedName,
            use_targets: "No",
            use_budget_for_targets: "No",
            direct_costs_pct: "0%",
            ...nbPatchPayload,
          },
          { onConflict: "client_id" }
        )
        .select("*")
        .single();
      if (nbErr) throw new Error(`pulse_nb_to_find rollup upsert failed: ${nbErr.message}`);
      inputs.nbToFindRow = upsertedNb || inputs.nbToFindRow;
    }
    nbRollupsUpdated = true;
  }

  // 8. Sync calculated system Outgoings rows (`111` Making up CoS, `225` Recharged forecast, `226` Recharged recovery)
  let systemOutgoingRowsUpdated = 0;
  const sysOutUpdates = [];
  const sysOutInserts = [];
  const a112Num = Number(result.outgoingsResult?.a112) || 0;
  for (const sysRowNum of closure.isFull || closure.runOutgoings ? [111, 225, 226] : []) {
    const item = (inputs.outgoingItems || []).find((it) => Number(it?.sheet_row_num) === sysRowNum);
    const arrN = result.outgoingsResult?.[`R${sysRowNum}`];
    if (!Array.isArray(arrN) || arrN.length < wStart + 36) continue;
    if (!item?.id) {
      if (sysRowNum === 111 && a112Num > 0) {
        const nextColMap = {};
        const nextYmMap = {};
        for (let m = 0; m < fyMonths.length; m++) {
          const ymStr = fyMonths[m]?.ym || "";
          if (!ymStr) continue;
          const v = arrN[m];
          if (v !== "" && v !== null && v !== undefined) nextYmMap[ymStr] = Number(v);
        }
        for (let bm = 0; bm < 36; bm++) {
          const v = arrN[wStart + bm];
          if (v !== "" && v !== null && v !== undefined) nextColMap[String(colIdxForMonth36(bm))] = Number(v);
        }
        const pctDisplay = Math.round(a112Num * 100 * 1000) / 1000;
        const targetName = `Making up CoS to ${pctDisplay}%`;
        const insRow111 = {
          client_id: clientId,
          client_name: clientName || "",
          section: "making_up_cos",
          sort_order: 111,
          sheet_row_num: 111,
          name: targetName,
          vat_applicable: "Yes",
          invoice_timing: "Curr",
          payment_timing: "Next",
          delivery_pct: 1,
          is_hidden: false,
          is_system_row: true,
          monthly_amounts: nextColMap,
          monthly_ym_amounts: nextYmMap,
          fy_totals: {},
          raw_scalars: { "0": targetName, "1": "Yes", "2": "Curr", "3": "Next", "4": 1 },
          custom_formulas: {},
          cell_notes: {},
          field_formulas: {},
          field_notes: {},
          updated_at: nowIso,
        };
        sysOutInserts.push(insRow111);
      }
      continue;
    }
    const prevColMap = item.monthly_amounts && typeof item.monthly_amounts === "object" ? item.monthly_amounts : {};
    const prevYmMap = item.monthly_ym_amounts && typeof item.monthly_ym_amounts === "object" ? item.monthly_ym_amounts : {};
    const nextColMap = { ...prevColMap };
    const nextYmMap = { ...prevYmMap };
    let changed = false;
    for (let m = 0; m < fyMonths.length; m++) {
      const ymStr = fyMonths[m]?.ym || "";
      if (!ymStr) continue;
      const v = arrN[m];
      const nextVal = v === "" || v === null || v === undefined ? "" : Number(v);
      const prevYmVal = prevYmMap[ymStr];
      const differsYm =
        nextVal === ""
          ? prevYmVal !== "" && prevYmVal !== null && prevYmVal !== undefined
          : typeof prevYmVal !== "number" || Math.abs(prevYmVal - nextVal) > 1e-6;
      if (differsYm) changed = true;
      if (nextVal === "") delete nextYmMap[ymStr];
      else nextYmMap[ymStr] = nextVal;
    }
    for (let bm = 0; bm < 36; bm++) {
      const colStr = String(colIdxForMonth36(bm));
      const v = arrN[wStart + bm];
      const nextVal = v === "" || v === null || v === undefined ? "" : Number(v);
      const prevColVal = prevColMap[colStr];
      const differs =
        nextVal === ""
          ? prevColVal !== "" && prevColVal !== null && prevColVal !== undefined
          : typeof prevColVal !== "number" || Math.abs(prevColVal - nextVal) > 1e-6;
      if (differs) {
        changed = true;
      }
      if (nextVal === "") {
        delete nextColMap[colStr];
      } else {
        nextColMap[colStr] = nextVal;
      }
    }

    let extraMetaPatch = null;
    if (sysRowNum === 111) {
      const prevRaw = item.raw_scalars && typeof item.raw_scalars === "object" ? item.raw_scalars : {};
      const nextRaw = { ...prevRaw };
      let targetMeta;
      if (a112Num === 0) {
        targetMeta = {
          name: "",
          vat_applicable: "No",
          invoice_timing: "Curr",
          payment_timing: "Curr",
          delivery_pct: 0,
        };
        nextRaw["0"] = "";
        nextRaw["1"] = "";
        nextRaw["2"] = "";
        nextRaw["3"] = "";
        nextRaw["4"] = "";
      } else {
        const pctDisplay = Math.round(a112Num * 100 * 1000) / 1000;
        const targetName = `Making up CoS to ${pctDisplay}%`;
        const prevFormulas = item.custom_formulas && typeof item.custom_formulas === "object" ? item.custom_formulas : {};
        const hasCustomScalar = (k) =>
          Object.prototype.hasOwnProperty.call(prevRaw, k) &&
          String(prevRaw[k] ?? "").trim() !== "" &&
          !String(prevFormulas[k] || "").trim().startsWith("=");

        const effVatRaw = hasCustomScalar("1") ? String(prevRaw["1"]).trim() : "Yes";
        const effInvRaw = hasCustomScalar("2") ? String(prevRaw["2"]).trim() : "Curr";
        const effPayRaw = hasCustomScalar("3") ? String(prevRaw["3"]).trim() : "Next";
        const effDelRaw = hasCustomScalar("4") ? prevRaw["4"] : 1;
        const effDelNum = Number(effDelRaw);

        targetMeta = {
          name: targetName,
          vat_applicable: effVatRaw,
          invoice_timing: effInvRaw,
          payment_timing: effPayRaw,
          delivery_pct: Number.isFinite(effDelNum) ? effDelNum : 1,
        };
        nextRaw["0"] = targetName;
        nextRaw["1"] = effVatRaw;
        nextRaw["2"] = effInvRaw;
        nextRaw["3"] = effPayRaw;
        nextRaw["4"] = effDelRaw;
      }
      const metaChanged =
        String(item.name || "") !== targetMeta.name ||
        String(item.vat_applicable || "") !== targetMeta.vat_applicable ||
        String(item.invoice_timing || "") !== targetMeta.invoice_timing ||
        String(item.payment_timing || "") !== targetMeta.payment_timing ||
        Math.abs((Number(item.delivery_pct) || 0) - targetMeta.delivery_pct) > 1e-9 ||
        ["0", "1", "2", "3", "4"].some((k) => prevRaw[k] !== nextRaw[k]);
      if (metaChanged) {
        changed = true;
        extraMetaPatch = { ...targetMeta, raw_scalars: nextRaw };
      }
    } else if (sysRowNum === 225 || sysRowNum === 226) {
      const targetRechDel = Number.isFinite(Number(result.outgoingsResult?.rechargedDelPct))
        ? Number(result.outgoingsResult.rechargedDelPct)
        : 1;
      const prevRaw = item.raw_scalars && typeof item.raw_scalars === "object" ? item.raw_scalars : {};
      const nextRaw = { ...prevRaw, "4": targetRechDel };
      const delChanged =
        Math.abs((Number(item.delivery_pct) || 0) - targetRechDel) > 1e-9 ||
        prevRaw["4"] !== targetRechDel;
      if (delChanged) {
        changed = true;
        extraMetaPatch = {
          delivery_pct: targetRechDel,
          raw_scalars: nextRaw,
        };
      }
    }

    if (changed) {
      const updObj = {
        id: item.id,
        monthly_amounts: nextColMap,
        monthly_ym_amounts: nextYmMap,
        ...(extraMetaPatch || {}),
      };
      sysOutUpdates.push(updObj);
      Object.assign(item, {
        monthly_amounts: nextColMap,
        monthly_ym_amounts: nextYmMap,
        ...(extraMetaPatch || {}),
      });
    }
  }
  if (sysOutInserts.length > 0) {
    const { data: insertedSys, error: insSysErr } = await supabase
      .from("pulse_outgoing_items")
      .insert(sysOutInserts)
      .select("*");
    if (insSysErr) throw new Error(`pulse_outgoing_items system row insert failed: ${insSysErr.message}`);
    if (Array.isArray(insertedSys)) {
      inputs.outgoingItems = [...(inputs.outgoingItems || []), ...insertedSys];
      systemOutgoingRowsUpdated += insertedSys.length;
    }
  }
  if (sysOutUpdates.length > 0) {
    const sysRes = await Promise.all(
      sysOutUpdates.map((u) => {
        const { id: _id, ...fields } = u;
        return supabase
          .from("pulse_outgoing_items")
          .update({ ...fields, updated_at: nowIso })
          .eq("id", u.id)
          .eq("client_id", clientId);
      })
    );
    const sysErr = sysRes.find((r) => r.error)?.error;
    if (sysErr) throw new Error(`pulse_outgoing_items system row update failed: ${sysErr.message}`);
    systemOutgoingRowsUpdated += sysOutUpdates.length;
  }

  // Keep `pulse_outgoing_items.fy_totals` in sync (Bridge 3-FY window, matching Outgoings =SUM bands)
  let outgoingItemTotalsUpdated = 0;
  if (needOutgRollup) {
    const outgoingItemFyUpdates = [];
    for (const oItem of inputs.outgoingItems || []) {
      if (!oItem?.id) continue;
      const rn = Number(oItem?.sheet_row_num);
      if (rn === 112) continue;
      const vec36 = new Array(36).fill("");
      for (let bm = 0; bm < 36; bm++) {
        const ym = bridgeMonths[bm]?.ym || "";
        const colStr = String(colIdxForMonth36(bm));
        const raw =
          ym && oItem.monthly_ym_amounts && Object.prototype.hasOwnProperty.call(oItem.monthly_ym_amounts, ym)
            ? oItem.monthly_ym_amounts[ym]
            : oItem.monthly_amounts?.[colStr];
        if (raw !== "" && raw !== null && raw !== undefined && Number.isFinite(Number(raw))) {
          vec36[bm] = Number(raw);
        }
      }
      const nextFyTotals = {};
      const customFormulas = oItem.custom_formulas && typeof oItem.custom_formulas === "object" ? oItem.custom_formulas : {};
      const prevFy = oItem.fy_totals && typeof oItem.fy_totals === "object" ? oItem.fy_totals : {};
      for (const b of fyTotalBands) {
        const customTotFormula = String(customFormulas[String(b.col)] || "").trim();
        if (customTotFormula.startsWith("=") && !/^=\s*SUM\s*\(/i.test(customTotFormula)) {
          const prevVal = prevFy[String(b.fyNum)];
          if (prevVal !== "" && prevVal !== null && prevVal !== undefined) {
            nextFyTotals[String(b.fyNum)] = prevVal;
          }
          continue;
        }
        const tVal = sumArr36Slice_(vec36, b.s, b.e);
        if (tVal !== "" && Number.isFinite(Number(tVal))) {
          nextFyTotals[String(b.fyNum)] = Math.round(Number(tVal) * 100) / 100;
        }
      }
      const changed =
        ["1", "2", "3"].some(
          (k) =>
            (prevFy[k] ?? null) !== (nextFyTotals[k] ?? null) &&
            Math.abs(toNumOrZero(prevFy[k]) - toNumOrZero(nextFyTotals[k])) > 1e-6
        ) ||
        Object.keys(prevFy).some((k) => !Object.prototype.hasOwnProperty.call(nextFyTotals, k)) ||
        Object.keys(nextFyTotals).some((k) => !Object.prototype.hasOwnProperty.call(prevFy, k));
      if (changed) {
        outgoingItemFyUpdates.push({ id: oItem.id, fy_totals: nextFyTotals, item: oItem });
      }
    }
    if (outgoingItemFyUpdates.length > 0) {
      for (let i = 0; i < outgoingItemFyUpdates.length; i += 25) {
        const slice = outgoingItemFyUpdates.slice(i, i + 25);
        const resList = await Promise.all(
          slice.map((u) =>
            supabase
              .from("pulse_outgoing_items")
              .update({ fy_totals: u.fy_totals, updated_at: nowIso })
              .eq("id", u.id)
              .eq("client_id", clientId)
          )
        );
        const err = resList.find((r) => r.error)?.error;
        if (err) throw new Error(`pulse_outgoing_items fy_totals update failed: ${err.message}`);
        for (const u of slice) {
          Object.assign(u.item, { fy_totals: u.fy_totals });
        }
      }
      outgoingItemTotalsUpdated = outgoingItemFyUpdates.length;
    }
  }

  const finalSeqs = await readCurrentRecalcSeqs_(clientId).catch(() => ({ dirtySeq: observedDirtySeq, cleanSeq: 0 }));
  const supersededBeforeClean = Boolean(
    supersededByNewerRun ||
    (observedDirtySeq >= 0 && (Number(finalSeqs?.cleanSeq) > observedDirtySeq || Number(finalSeqs?.dirtySeq) > observedDirtySeq))
  );
  const commitDagStateFn = /** @type {{ commitDagState?: () => Promise<boolean> } | null} */ (stage5Stats)?.commitDagState;
  if (!committedCoreViaRpc && !supersededBeforeClean && !hadPreSyncError && typeof commitDagStateFn === "function") {
    stage5Stats.dagStateUpdated = await commitDagStateFn();
  }
  if (!supersededBeforeClean && !hadPreSyncError && stage5Stats?.dagStateUpdated !== false) {
    reachedCleanMark = true;
    await markClientRelationalInputsClean_(clientId, observedDirtySeq);
  } else if (supersededBeforeClean) {
    await recordSupersededDirtyDomains_(clientId, effectiveDirtyDomains).catch(() => {});
  } else if (hadPreSyncError) {
    await markDagStateStale_(clientId).catch(() => {});
    await markClientRelationalInputsDirty(clientId).catch(() => {});
  }

  // Invalidate L1/L2 caches cleanly across relational financials, master, metric series, and KeyInfo
  try {
    const [
      { invalidateClientRelationalFinancialsCache },
      { invalidateClientRelationalMasterCache },
      { invalidateTenantKeyInfoCache },
      { invalidateMasterEngineCache },
      { invalidateClientMetricSeriesCache },
      { invalidateClientYmLookupsCache },
    ] = await Promise.all([
      import("../relationalFinancialsService.js"),
      import("../relationalMasterService.js"),
      import("../tenantKeyInfoService.js"),
      import("../masterEngineCore.js"),
      import("../metricSeriesService.js").catch(() => ({ invalidateClientMetricSeriesCache: () => {} })),
      import("../relationalWorkspaceInputsService.js").catch(() => ({ invalidateClientYmLookupsCache: () => {} })),
    ]);
    invalidateClientRelationalFinancialsCache(resolvedName);
    invalidateClientRelationalMasterCache(resolvedName);
    invalidateTenantKeyInfoCache(resolvedName, clientId);
    invalidateMasterEngineCache(resolvedName);
    invalidateClientMetricSeriesCache(clientId);
    invalidateClientMetricSeriesCache(resolvedName);
    invalidateClientYmLookupsCache(clientId);
    const { invalidatePmaClientCache } = await import("../cacheService.js");
    await invalidatePmaClientCache(
      inputs?.clientRow?.client_sheet_id || inputs?.client?.client_sheet_id || clientId,
      inputs?.clientRow?.master_sheet_id || inputs?.client?.master_sheet_id || null,
      [
        "outgoings",
        "salaries",
        "commissions",
        "budget",
        "nbtofind",
        "cash",
        "vat",
        "views",
        "jobs",
        "invoices",
        "retainers",
        "settings",
        "setup",
        "keyinfo",
        "mgmtRep",
      ]
    ).catch(() => {});
  } catch { }

  return {
    ok: true,
    persisted: true,
    clientId,
    clientName: resolvedName,
    commSyncDirtyDomains,
    counts: {
      rollups: rollupUpserts.length,
      statements: stmtUpserts.length,
      vat: vatUpserts.length,
      cash: cashUpserts.length,
      year0: year0Upserts.length,
      employeesUpdated: empUpdates.length,
      nbRollupsUpdated,
      systemOutgoingRowsUpdated,
      outgoingItemTotalsUpdated,
      ...stage5Stats,
    },
    inputs,
    result,
  };
  } catch (err) {
    if (persist) {
      await markDagStateStale_(clientId).catch(() => {});
      await markClientRelationalInputsDirty(clientId).catch(() => {});
    }
    if (persist && !reachedCleanMark && (pendingConsumed || Array.isArray(effectiveDirtyDomains))) {
      await recordSupersededDirtyDomains_(clientId, effectiveDirtyDomains).catch(() => {});
    }
    throw err;
  } finally {
    await releaseClientRecalcRedisLock_(lockHandle);
  }
}

/**
 * Computes the continuous rolling multi-year horizon model (`Current FY + 4 future FYs` by default)
 * for portal views and scenario comparisons, strictly preserving `FY1..FY3` parity.
 */
export async function computeClientRollingHorizonModel(
  clientIdOrInputs,
  { forwardYearsAfterCurrent = 4, asOfDate = null, includeInputs = false } = {}
) {
  let inputs = clientIdOrInputs;
  if (typeof clientIdOrInputs === "string" || !clientIdOrInputs?.tenantKeyInfo) {
    const supabase = getSupabaseAdmin();
    if (!supabase) throw new Error("Supabase admin client unavailable.");
    const clientId = typeof clientIdOrInputs === "string" ? clientIdOrInputs : clientIdOrInputs?.clientId;
    if (!clientId) throw new Error("clientId or relational inputs required.");
    inputs = await loadPureRelationalInputs(supabase, clientId);
  }
  const result = runPureRelationalCalculation(inputs, {
    rollingHorizon: true,
    forwardYearsAfterCurrent,
    asOfDate,
  });
  return {
    ok: true,
    fyCalendar: result.fyCalendar,
    bridgeFyCalendar: result.bridgeFyCalendar,
    bridgeOffsetYears: result.bridgeOffsetYears,
    fyCount: result.fyCalendar.fyCount,
    result,
    ...(includeInputs ? { inputs } : {}),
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
  const RATIO_ROWS_DASH = new Set([20, 28, 32, 34, 42, 46, 48, 52, 69, 75, 109, 114, 124, 132, 140, 148, 164, 168, 184, 188, 204, 208]);
  const RATIO_ROWS_DASH_FY_ONLY = new Set([170, 190, 210]);
  const RATIO_ROWS_GP = new Set([57, 75, 93, 111]);

  const winFyOffset = Math.max(0, Number(result?.bridgeOffsetYears) || 0);
  const wStart = winFyOffset * 12;

  const compareStmts = (tabLabel, stmtType, computedRows, computedFyTotals, ratioSet, fyRatioSet = null) => {
    const byR = new Map(
      (inputs.existingStatements || [])
        .filter((r) => r.statement_type === stmtType)
        .map((r) => [Number(r.row_index), r])
    );
    const checkedRows = new Set();
    for (const [rKey, arrN] of Object.entries(computedRows)) {
      const rNum = Number(rKey.slice(1));
      const base = byR.get(rNum);
      if (!base) continue;
      checkedRows.add(rNum);
      const isRatio = ratioSet.has(rNum);
      const isFyRatio = isRatio || Boolean(fyRatioSet?.has(rNum));
      for (let m = 0; m < 36; m++) {
        const fy = Math.floor(m / 12);
        const band = fy === 0 ? base.fy1_months : fy === 1 ? base.fy2_months : base.fy3_months;
        const exp = Array.isArray(band) ? band[m % 12] : "";
        checkCell(tabLabel, rNum, `M${m}`, arrN[wStart + m], exp, isRatio);
      }
      if (computedFyTotals) {
        const expTotals = [base.fy1_total, base.fy2_total, base.fy3_total];
        for (let fy = 0; fy < 3; fy++) {
          const actTot = computedFyTotals[winFyOffset + fy]?.[rKey];
          if (actTot !== undefined && expTotals[fy] !== null && expTotals[fy] !== undefined) {
            checkCell(tabLabel, rNum, `FY${fy + 1}_tot`, actTot, expTotals[fy], isFyRatio);
          }
        }
      }
    }
    if (Array.isArray(computedFyTotals)) {
      const fyOnlyKeys = new Set();
      for (const fyMap of computedFyTotals) {
        if (!fyMap || typeof fyMap !== "object") continue;
        for (const k of Object.keys(fyMap)) fyOnlyKeys.add(k);
      }
      for (const rKey of fyOnlyKeys) {
        const rNum = Number(rKey.slice(1));
        if (checkedRows.has(rNum)) continue;
        const base = byR.get(rNum);
        if (!base) continue;
        const isFyRatio = ratioSet.has(rNum) || Boolean(fyRatioSet?.has(rNum));
        const expTotals = [base.fy1_total, base.fy2_total, base.fy3_total];
        for (let fy = 0; fy < 3; fy++) {
          const actTot = computedFyTotals[winFyOffset + fy]?.[rKey];
          if (actTot !== undefined && expTotals[fy] !== null && expTotals[fy] !== undefined) {
            checkCell(tabLabel, rNum, `FY${fy + 1}_tot`, actTot, expTotals[fy], isFyRatio);
          }
        }
      }
    }
  };

  compareStmts("Performance", "performance", result.performanceResult.rows, result.performanceResult.fyTotals, RATIO_ROWS_PERF);
  compareStmts("Dashboard", "dashboard", result.dashboardResult.rows, result.dashboardResult.fyTotals, RATIO_ROWS_DASH, RATIO_ROWS_DASH_FY_ONLY);
  compareStmts("GPbyPL", "gp_by_pl", result.gpByPlResult.rows, result.gpByPlResult.fyTotals, RATIO_ROWS_GP);

  // VAT
  const vatByR = new Map((inputs.existingVatRows || []).map((r) => [Number(r.row_index), r]));
  const sumVatSlice_ = (arr, s, e) => arr.slice(s, e).reduce((acc, v) => acc + toNumOrZero(v), 0);
  const vatTotCols = [19, 34, 49];
  for (const [rKey, arrN] of Object.entries(result.vatResult.rows)) {
    const rNum = Number(rKey.slice(1));
    const base = vatByR.get(rNum);
    if (!base) continue;
    for (let m = 0; m < 36; m++) {
      const fy = Math.floor(m / 12);
      const band = fy === 0 ? base.fy1_months : fy === 1 ? base.fy2_months : base.fy3_months;
      const exp = Array.isArray(band) ? band[m % 12] : "";
      checkCell("VAT", rNum, `M${m}`, arrN[wStart + m], exp, false);
    }
    for (let fy = 0; fy < 3; fy++) {
      const expTot = base.raw_row?.[vatTotCols[fy]];
      if (expTot !== undefined && expTot !== null && expTot !== "") {
        checkCell("VAT", rNum, `FY${fy + 1}_tot`, sumVatSlice_(arrN, wStart + fy * 12, wStart + fy * 12 + 12), expTot, false);
      }
    }
  }

  // Cash
  const cashByR = new Map((inputs.existingCashRows || []).map((r) => [Number(r.row_index), r]));
  for (const [rKey, arrN] of Object.entries(result.cashResult.rows)) {
    const rNum = Number(rKey.slice(1));
    if (rNum === 23 || rNum === 65) continue; // String indicator "VAT"
    const base = cashByR.get(rNum);
    if (!base) continue;
    for (let m = 0; m < 36; m++) {
      const exp = Array.isArray(base.monthly_values) ? base.monthly_values[m] : base.raw_row?.[m + 1];
      checkCell("Cash", rNum, `M${m}`, arrN[wStart + m], exp, false);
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

/**
 * Projects stored v2.990+ (Decision #1, 1:N Pipeline >3 items) `VAT` and `Cash` grids
 * back to Google Sheet 3-slot `PipeCalcs` formula equivalence for live Google Sheet parity
 * checks without relaxing cell tolerances.
 */
export async function computePipelineBridge3SlotAdjustedGrids({
  clientId = undefined,
  supaVatGrid = null,
  supaCashGrid = null,
  supaGpByPlGrid = null,
} = {}) {
  if (!clientId || (!supaVatGrid && !supaCashGrid && !supaGpByPlGrid)) {
    return {
      applied: false,
      storedDagV: 0,
      overflowJobsCount: 0,
      adjustedCellsCount: 0,
      vatValuesGrid: supaVatGrid,
      cashValuesGrid: supaCashGrid,
      gpByPlValuesGrid: supaGpByPlGrid,
    };
  }
  const supabase = getSupabaseAdmin();
  if (!supabase) {
    return {
      applied: false,
      storedDagV: 0,
      overflowJobsCount: 0,
      adjustedCellsCount: 0,
      vatValuesGrid: supaVatGrid,
      cashValuesGrid: supaCashGrid,
      gpByPlValuesGrid: supaGpByPlGrid,
    };
  }
  const inputs = await loadPureRelationalInputs(supabase, clientId);
  const storedDagV =
    Number(unpackDomainVectorsFromStorage_(inputs?._dagState?.domain_vectors)?.v ?? inputs?._dagState?.domain_vectors?.v) || 0;
  const resCur = runPureRelationalCalculation(inputs, {
    useStoredRollupDate: true,
    allowPipelineOverflow: storedDagV >= 3,
    useLegacyGpByPlRow49: storedDagV < 4,
  });
  const overflowJobs = resCur?.meta?.pipelineBridgeOverflowJobs || [];
  const applyDecision1 = storedDagV >= 3 && overflowJobs.length > 0 && Boolean(supaVatGrid || supaCashGrid);
  const applyDecision3 = storedDagV >= 4 && Boolean(supaGpByPlGrid);
  if (!applyDecision1 && !applyDecision3) {
    return {
      applied: false,
      storedDagV,
      overflowJobsCount: overflowJobs.length,
      adjustedCellsCount: 0,
      vatValuesGrid: supaVatGrid,
      cashValuesGrid: supaCashGrid,
      gpByPlValuesGrid: supaGpByPlGrid,
    };
  }

  const resSheetLegacy = runPureRelationalCalculation(inputs, {
    useStoredRollupDate: true,
    allowPipelineOverflow: applyDecision1 ? false : storedDagV >= 3,
    useLegacyGpByPlRow49: applyDecision3 ? true : storedDagV < 4,
  });
  const winFyOffset = Math.max(0, Number(resCur?.bridgeOffsetYears) || 0);
  const wStart = winFyOffset * 12;
  let adjustedCellsCount = 0;

  const vatValuesGrid = Array.isArray(supaVatGrid)
    ? supaVatGrid.map((r) => (Array.isArray(r) ? [...r] : r))
    : supaVatGrid;
  if (applyDecision1 && Array.isArray(vatValuesGrid)) {
    const vatTotCols = [19, 34, 49];
    const sumSlice_ = (arr, s, e) => arr.slice(s, e).reduce((acc, v) => acc + toNumOrZero(v), 0);
    for (const [rKey, arrCur] of Object.entries(resCur.vatResult?.rows || {})) {
      const rNum = Number(rKey.slice(1));
      const r0 = rNum - 1;
      if (!Array.isArray(vatValuesGrid[r0])) continue;
      const arrLeg = resSheetLegacy.vatResult?.rows?.[rKey] || [];
      for (let m = 0; m < 36; m++) {
        const col0 = 6 + Math.floor(m / 12) * 15 + (m % 12);
        const delta = toNumOrZero(arrLeg[wStart + m]) - toNumOrZero(arrCur[wStart + m]);
        if (Math.abs(delta) > 1e-9) {
          vatValuesGrid[r0][col0] = toNumOrZero(vatValuesGrid[r0][col0]) + delta;
          adjustedCellsCount++;
        }
      }
      for (let fy = 0; fy < 3; fy++) {
        const col0 = vatTotCols[fy];
        const delta =
          sumSlice_(arrLeg, wStart + fy * 12, wStart + fy * 12 + 12) -
          sumSlice_(arrCur, wStart + fy * 12, wStart + fy * 12 + 12);
        if (Math.abs(delta) > 1e-9 && vatValuesGrid[r0]?.[col0] !== "" && vatValuesGrid[r0]?.[col0] !== undefined) {
          vatValuesGrid[r0][col0] = toNumOrZero(vatValuesGrid[r0][col0]) + delta;
          adjustedCellsCount++;
        }
      }
    }
  }

  const cashValuesGrid = Array.isArray(supaCashGrid)
    ? supaCashGrid.map((r) => (Array.isArray(r) ? [...r] : r))
    : supaCashGrid;
  if (applyDecision1 && Array.isArray(cashValuesGrid)) {
    for (const [rKey, arrCur] of Object.entries(resCur.cashResult?.rows || {})) {
      const rNum = Number(rKey.slice(1));
      if (rNum === 23 || rNum === 65) continue;
      const r0 = rNum - 1;
      if (!Array.isArray(cashValuesGrid[r0])) continue;
      const arrLeg = resSheetLegacy.cashResult?.rows?.[rKey] || [];
      for (let m = 0; m < 36; m++) {
        const col0 = 1 + m;
        const delta = toNumOrZero(arrLeg[wStart + m]) - toNumOrZero(arrCur[wStart + m]);
        if (Math.abs(delta) > 1e-9) {
          cashValuesGrid[r0][col0] = toNumOrZero(cashValuesGrid[r0][col0]) + delta;
          adjustedCellsCount++;
        }
      }
    }
  }

  const gpByPlValuesGrid = Array.isArray(supaGpByPlGrid)
    ? supaGpByPlGrid.map((r) => (Array.isArray(r) ? [...r] : r))
    : supaGpByPlGrid;
  if (applyDecision3 && Array.isArray(gpByPlValuesGrid)) {
    const gpTotCols = [19, 34, 49];
    for (const [rKey, arrCur] of Object.entries(resCur.gpByPlResult?.rows || {})) {
      const rNum = Number(rKey.slice(1));
      const r0 = rNum - 1;
      if (!Array.isArray(gpByPlValuesGrid[r0])) continue;
      const arrLeg = resSheetLegacy.gpByPlResult?.rows?.[rKey] || [];
      for (let m = 0; m < 36; m++) {
        const col0 = 6 + Math.floor(m / 12) * 15 + (m % 12);
        const legVal = arrLeg[wStart + m];
        const curVal = arrCur[wStart + m];
        if (legVal !== curVal && Math.abs(toNumOrZero(legVal) - toNumOrZero(curVal)) > 1e-12) {
          gpByPlValuesGrid[r0][col0] = legVal;
          adjustedCellsCount++;
        }
      }
      for (let fy = 0; fy < 3; fy++) {
        const col0 = gpTotCols[fy];
        const legFy = resSheetLegacy.gpByPlResult?.fyTotals?.[winFyOffset + fy]?.[rKey];
        const curFy = resCur.gpByPlResult?.fyTotals?.[winFyOffset + fy]?.[rKey];
        if (legFy !== curFy && Math.abs(toNumOrZero(legFy) - toNumOrZero(curFy)) > 1e-12) {
          gpByPlValuesGrid[r0][col0] = legFy;
          adjustedCellsCount++;
        }
      }
    }
  }

  return {
    applied: adjustedCellsCount > 0,
    storedDagV,
    overflowJobsCount: overflowJobs.length,
    adjustedCellsCount,
    vatValuesGrid,
    cashValuesGrid,
    gpByPlValuesGrid,
  };
}
