/**
 * ============================================================================
 * INITIAL TAX SETUP SERVICE (services/taxSetupService.js)
 * ============================================================================
 *
 * Powers the "Update initial tax payment amounts" Step 2 onboarding stage
 * (`p3_initial_tax_payments`, visible when KeyInfo!B10 !== "Transfers"):
 * - Estimates the initial Corporation Tax payment (Year 0 liability due Month 9,
 *   Cash!J19 & Cash!J61) from Balance Sheet provision + Year 0 P&L using
 *   editable UK tiered Corporation Tax rates.
 * - Estimates the initial VAT payment(s) (VAT!G32:J35 -> Cash!B21:E21 &
 *   Cash!B63:E63) according to KeyInfo!F6 stagger cycle (1, 2, or 3),
 *   combining Xero/QuickBooks transaction VAT, Balance Sheet VAT control,
 *   Year0Data P&L estimates, and VAT! tab monthly calculations.
 */

import {
  getSheetsClient,
  getPrimaryRawGoogleClients,
  withRetry,
  extractSheetIdFromUrl,
} from "./sheetsClient.js";
import { unwrapSheetId } from "./sheetTokenService.js";
import { resolveAccountingToolAuth } from "./accountingSuggestionsService.js";
import { assertValidQBRealmId } from "./quickbooksService.js";
import { fetchQuickBooksWithRetry_, fetchXeroWithRetry_ } from "./nativeConnectorUtils.js";
import { fetchFreeAgentWithRetry_ } from "./freeagentService.js";
import { fetchSageLedgerAccounts, fetchSageTrialBalanceItems } from "./sageService.js";
import {
  getYear0SetupData,
  parseYear0Date,
  parseYear0Number,
} from "./year0SetupService.js";
import { invalidatePmaClientCache } from "./cacheService.js";
import {
  flushImmediateAndScheduleBackgroundClientRecomputes,
  resolveClientSheetIdFromMaster,
  resolveSupabaseSheetContext,
  commitDirectRelationalProjectionToEngine_,
  isVirtualSupabaseSheetId,
} from "./masterEngineService.js";
import { logPmaActivity } from "./pmaLogger.js";
import { deriveCalendarFyLabelFromEndYm } from "../utils/fyLabelHelper.js";
import { sanitizeFormulaInput } from "./userPermissions.js";
import { calculateUkTieredCorpTax } from "../utils/helpers.js";
import { computeUkCorporationTaxAnnual, normalizeCorpTaxConfig } from "../utils/corpTaxCalcHelper.js";
import { getSupabaseAdmin, isSupabaseConfigured } from "./supabaseClient.js";
import { fetchPaginatedMetricSeriesByScopes } from "./calcEngine/pureRelationalCalcEngine.js";
import { checkPhase12Stage2SchemaStatus, extractYear0BreakdownFromRow } from "./phase12SchemaStatus.js";
import { loadTenantKeyInfo, checkPhase9FoundationSchemaStatus, invalidateTenantKeyInfoCache } from "./tenantKeyInfoService.js";
import { compileA1FormulaToSemantic } from "./semanticFormulaService.js";
import { isCanonicalCashBlueprintFormula, computeVatQuarterIndex } from "./calcEngine/statementsCalc.js";
import { loadRelationalFinancialGrids } from "./relationalFinancialViewHelper.js";
import { buildCashSemanticKeys_ } from "./relationalInputsService.js";
import { isDirectRelationalWriteEnabled } from "./relationalWorkspaceService.js";

const PROTOTYPE_KEYS = new Set(["__proto__", "constructor", "prototype"]);

function addMonthsYmLocal_(ym, deltaMonths) {
  const m = /^(\d{4})-(\d{2})$/.exec(String(ym || "").trim());
  if (!m) return "";
  const abs = Number(m[1]) * 12 + (Number(m[2]) - 1) + Number(deltaMonths || 0);
  const y = Math.floor(abs / 12);
  const m0 = ((abs % 12) + 12) % 12;
  return `${y}-${String(m0 + 1).padStart(2, "0")}`;
}

/**
 * Merges `corpTaxPatch` / `vatPatches` into `tenant_key_info.key_info_extra.initialTaxState`
 * so Pulse distinguishes explicitly confirmed initial tax amounts (including confirmed £0 nil returns)
 * from auto-seeded Year 0 P&L best estimates or unconfigured £0 slots.
 */
const _initialTaxStateQueues = new Map();

export async function persistInitialTaxState_({
  supabase = null,
  clientId = null,
  clientName = "",
  corpTaxPatch = null,
  vatPatches = null,
} = {}) {
  if (!clientId || (!corpTaxPatch && (!vatPatches || Object.keys(vatPatches).length === 0))) {
    return null;
  }
  const sb = supabase || (isSupabaseConfigured() ? getSupabaseAdmin() : null);
  if (!sb) return null;

  const lockKey = String(clientId);
  const prevChain = _initialTaxStateQueues.get(lockKey) || Promise.resolve();
  /** @type {() => void} */
  let releaseLocal = () => {};
  const nextChain = new Promise((r) => { releaseLocal = () => r(undefined); });
  _initialTaxStateQueues.set(lockKey, prevChain.then(() => nextChain, () => nextChain));
  await prevChain.catch(() => {});

  const { redisClient, ensureRedisConnected } = await import("./redisClient.js").catch(() => ({ redisClient: null, ensureRedisConnected: async () => false }));
  const redisLockKey = `pulse:tki_extra_lock:${lockKey}`;
  const lockToken = `${Date.now()}-${Math.random().toString(36).slice(2, 10)}`;
  let redisLockHeld = false;
  try {
    await ensureRedisConnected(300).catch(() => false);
    const deadline = Date.now() + 4000;
    while (redisClient?.isOpen && Date.now() < deadline) {
      try {
        const ok = await redisClient.set(redisLockKey, lockToken, { NX: true, EX: 10 });
        if (ok) {
          redisLockHeld = true;
          break;
        }
      } catch {
        break;
      }
      await new Promise((r) => setTimeout(r, 50));
    }

    const { data: row, error: readErr } = await sb
      .from("tenant_key_info")
      .select("client_id, client_name, key_info_extra")
      .eq("client_id", clientId)
      .maybeSingle();
    if (readErr || !row) return null;

    const prevExtra =
      row.key_info_extra && typeof row.key_info_extra === "object" && !Array.isArray(row.key_info_extra)
        ? row.key_info_extra
        : {};
    const prevState =
      prevExtra.initialTaxState && typeof prevExtra.initialTaxState === "object" && !Array.isArray(prevExtra.initialTaxState)
        ? prevExtra.initialTaxState
        : {};
    const prevVat =
      prevState.vat && typeof prevState.vat === "object" && !Array.isArray(prevState.vat)
        ? prevState.vat
        : {};

    const nextVat = {};
    for (const [k, v] of Object.entries(prevVat)) {
      if (PROTOTYPE_KEYS.has(k)) continue;
      nextVat[k] = v;
    }
    if (vatPatches && typeof vatPatches === "object") {
      for (const [k, v] of Object.entries(vatPatches)) {
        if (PROTOTYPE_KEYS.has(k) || !v || typeof v !== "object") continue;
        nextVat[k] = {
          ...(nextVat[k] && typeof nextVat[k] === "object" ? nextVat[k] : {}),
          ...v,
        };
      }
    }

    const nextState = {
      ...prevState,
      ...(corpTaxPatch && typeof corpTaxPatch === "object"
        ? {
            corpTax: {
              ...(prevState.corpTax && typeof prevState.corpTax === "object" ? prevState.corpTax : {}),
              ...corpTaxPatch,
            },
          }
        : {}),
      vat: nextVat,
    };

    const nextExtra = {
      ...prevExtra,
      initialTaxState: nextState,
    };

    const { error: updErr } = await sb
      .from("tenant_key_info")
      .update({ key_info_extra: nextExtra })
      .eq("client_id", clientId);
    if (updErr) {
      console.warn("[taxSetupService] Failed persisting initialTaxState:", updErr.message || updErr);
      return null;
    }

    invalidateTenantKeyInfoCache(row.client_name || clientName || "", clientId);
    return nextState;
  } finally {
    if (redisLockHeld && redisClient?.isOpen) {
      try {
        if (typeof redisClient.eval === "function") {
          await redisClient.eval(
            "if redis.call('get', KEYS[1]) == ARGV[1] then return redis.call('del', KEYS[1]) else return 0 end",
            { keys: [redisLockKey], arguments: [lockToken] }
          );
        } else {
          const cur = await redisClient.get(redisLockKey);
          if (cur === lockToken) await redisClient.del(redisLockKey);
        }
      } catch {}
    }
    releaseLocal();
    if (_initialTaxStateQueues.get(lockKey) === nextChain) {
      _initialTaxStateQueues.delete(lockKey);
    }
  }
}

/**
 * Best-effort auto-seeder for Year 0 Corporation Tax and opening-quarter VAT estimates.
 * Called after Year 0 P&L is pulled/updated so unconfigured Standard-mode clients immediately
 * receive realistic best estimates (`status: "estimated", basis: "year0_pl"`) without EVER
 * overwriting user-confirmed values (`pulse_tax_bills`, `status: "confirmed"`, or explicit overrides).
 */
export async function autoSeedInitialTaxEstimatesFromYear0_({
  supabase = null,
  clientId = null,
  clientName = "",
} = {}) {
  const sb = supabase || (isSupabaseConfigured() ? getSupabaseAdmin() : null);
  if (!sb || !clientId) return { seeded: false, reason: "no_client" };

  try {
    const p12Status = await checkPhase12Stage2SchemaStatus({ supabase: sb });
    const y0Cols = p12Status.year0BreakdownReady
      ? "row_index, line_label, fy0_months, breakdown_label, breakdown_months, breakdown_total, raw_row"
      : "row_index, line_label, fy0_months, raw_row";
    const [tki, y0Res, adjRes, vatRes, billsRes, seriesRes] = await Promise.all([
      loadTenantKeyInfo(clientId, { supabase: sb }).catch(() => null),
      sb
        .from("pulse_year0_lines")
        .select(y0Cols)
        .eq("client_id", clientId)
        .order("row_index", { ascending: true }),
      sb
        .from("pulse_cash_adjustments")
        .select("*")
        .eq("client_id", clientId)
        .in("sheet_row_num", [19, 20, 22, 61]),
      sb
        .from("pulse_vat_schedules")
        .select("*")
        .eq("client_id", clientId)
        .in("row_index", [32, 33, 34, 35]),
      sb
        .from("pulse_tax_bills")
        .select("tax_type, period_key, default_due_ym, actual_amount, status, source")
        .eq("client_id", clientId),
      fetchPaginatedMetricSeriesByScopes(sb, clientId, {
        scenarioId: "base",
        scopes: ["vat"],
        selectCols: "metric_key, period_ym, numeric_value",
        extraFilterFn: (q) => q.in("metric_key", ["R8", "R22"]),
      })
        .then((rows) => ({
          data: rows.sort((a, b) => String(a?.period_ym || "").localeCompare(String(b?.period_ym || ""))),
          error: null,
        }))
        .catch((error) => ({ data: null, error })),
    ]);

    if (!tki?.fy_start_date) return { seeded: false, reason: "no_fy_start" };
    const taxMethod = String(tki.tax_payment_method || "Standard").trim().toLowerCase();
    if (taxMethod.startsWith("transfer")) return { seeded: false, reason: "transfers_mode" };

    const fyStartDate = parseYear0Date(tki.fy_start_date);
    if (!fyStartDate) return { seeded: false, reason: "invalid_fy_start" };
    const fyCalendar = tki.fyCalendar;
    const fyMonths = Array.isArray(fyCalendar?.months) ? fyCalendar.months : [];
    if (fyMonths.length < 9) return { seeded: false, reason: "short_calendar" };

    const isIncomeMode = String(tki.revenue_or_income_mode || "Revenue").trim().toLowerCase() === "income";
    const splitDelivery = String(tki.use_gross_profit_method || "Yes").trim().toLowerCase() !== "no";
    const y0Rows = Array.isArray(y0Res?.data) ? y0Res.data : [];
    const y0Summary = buildYear0SummaryFromRelationalRows_(y0Rows, isIncomeMode, splitDelivery);
    if (!y0Summary?.hasYear0PL) return { seeded: false, reason: "no_year0_pl" };

    const rawVatRate = parseYear0Number(tki.vat_rate);
    const vatRate = rawVatRate > 1 ? rawVatRate / 100 : rawVatRate > 0 ? rawVatRate : 0.2;
    const vatScheme = String(tki.vat_payment_scheme || "Accrual").trim().toLowerCase().includes("cash") ? "Cash" : "Accrual";
    const vatQuarters = String(tki.vat_quarters || "Jan-Mar, Apr-Jun, Jul-Sep, Oct-Dec").trim();
    const rawF6 = parseInt(tki.start_month_pattern?.vatPatternB, 10);
    const f6 = [1, 2, 3].includes(rawF6) ? rawF6 : computeVatCycleIndexF6(fyStartDate, vatQuarters);
    const vatQIdx = computeVatQuarterIndex(tki, fyCalendar);

    const resolvedName = clientName || tki.client_name || "";
    const bills = Array.isArray(billsRes?.data) ? billsRes.data : [];
    const adjs = Array.isArray(adjRes?.data) ? adjRes.data : [];
    const vatRows = Array.isArray(vatRes?.data) ? vatRes.data : [];
    const initState = tki.key_info_extra?.initialTaxState || {};
    const nowIso = new Date().toISOString();

    const y0Rev = Array(12).fill(0);
    const y0NonStaff = Array(12).fill(0);
    const y0VatPnl = Array(12).fill(0);
    let totalRev = 0;
    let totalStaff = 0;
    let totalNonStaff = 0;
    let totalDivs = 0;
    for (let m = 0; m < 12; m++) {
      const rev =
        parseYear0Number(y0Summary.baseData?.revenue?.[m]) +
        parseYear0Number(y0Summary.adjustments?.revenue?.[m]);
      const cosStaff = parseYear0Number(y0Summary.baseData?.cosStaff?.[m]);
      const cosOther =
        parseYear0Number(y0Summary.baseData?.cosOther?.[m]) +
        parseYear0Number(y0Summary.adjustments?.costOfSales?.[m]);
      const nonCosStaff = parseYear0Number(y0Summary.baseData?.nonCosStaff?.[m]);
      const ohOther =
        parseYear0Number(y0Summary.baseData?.overheadsOther?.[m]) +
        parseYear0Number(y0Summary.adjustments?.overheads?.[m]);
      const divM = parseYear0Number(y0Summary.dividends?.monthly?.[m]);
      totalRev += rev;
      totalStaff += cosStaff + nonCosStaff;
      totalNonStaff += cosOther + ohOther;
      totalDivs += divM;
      y0Rev[m] = round2(rev);
      y0NonStaff[m] = round2(cosOther + ohOther);
      y0VatPnl[m] = round2((rev - (cosOther + ohOther)) * vatRate);
    }

    const ctCfg = normalizeCorpTaxConfig(tki.key_info_extra?.corpTaxConfig);
    const taxableProfit = round2(totalRev - totalStaff - totalNonStaff);
    const ctEst = computeUkCorporationTaxAnnual(taxableProfit, {
      associatedCompaniesCount: ctCfg.associatedCompaniesCount,
    });
    const estimatedCtAmount = round2(ctEst.tax);

    // Check Year 0 Corp Tax confirmation status
    const fyStartYm = fyMonths[0]?.ym || "";
    const y0StartYm = addMonthsYmLocal_(fyStartYm, -12);
    const y0EndYm = addMonthsYmLocal_(fyStartYm, -1);
    const y0DueYm = fyMonths[8]?.ym || "";
    const ctPeriodKey = `${y0StartYm}..${y0EndYm}`;

    const hasCtBill = bills.some((b) => b.tax_type === "corp_tax" && b.period_key === ctPeriodKey);
    const ctStateConfirmed =
      initState?.corpTax?.status === "confirmed" &&
      (initState.corpTax.periodKey === ctPeriodKey || initState.corpTax.dueYm === y0DueYm);
    const ctRow19 = adjs.find((a) => Number(a.sheet_row_num) === 19 && String(a.period_ym || "").trim() === y0DueYm);
    const ctRow20 = adjs.find((a) => Number(a.sheet_row_num) === 20 && String(a.period_ym || "").trim() === y0DueYm);
    const parsedCt19 = ctRow19 ? parseSavedFormulaOrValue(ctRow19.formula || ctRow19.raw_value || ctRow19.numeric_value, -1000000) : { hasValue: false, isPlaceholder: false };
    const hasCt19ExplicitManual =
      parsedCt19.hasValue &&
      Math.abs(parsedCt19.savedPositiveOwed || 0) > 0.01 &&
      initState?.corpTax?.status !== "estimated";
    const hasCt20ExplicitManual = Boolean(ctRow20 && Math.abs(parseYear0Number(ctRow20.numeric_value)) > 0.01);

    let corpTaxPatch = null;
    const adjToUpsert = [];
    const adjToInsert = [];
    let cashSeeded = false;
    let vatSeeded = false;

    const sbCtx = await resolveSupabaseSheetContext({ clientId, clientName: resolvedName }).catch(() => null);
    const schema9 = await checkPhase9FoundationSchemaStatus({ supabase: sb }).catch(() => null);
    const cashSemanticReady = Boolean(schema9?.cashSemanticFormulaReady);
    const fyCalendarForSem = tki?.bridgeFyCalendar || fyCalendar;

    if (!hasCtBill && !ctStateConfirmed && !hasCt19ExplicitManual && !hasCt20ExplicitManual && estimatedCtAmount > 0 && y0DueYm) {
      const ctSigned = round2(-estimatedCtAmount);
      for (const [rNum, lKey, perfCell] of /** @type {Array<[number, string, string]>} */ ([
        [19, "Corp tax", "N63"],
        [61, "Corp tax incl pipeline", "N58"],
      ])) {
        const ex = adjs.find((a) => Number(a.sheet_row_num) === rNum && String(a.period_ym || "").trim() === y0DueYm);
        const sem = buildCashSemanticKeys_({ rowNum: rNum, colIdx: 9, lineKey: ex?.line_key || lKey, periodYm: y0DueYm });
        const formula = `=if(KeyInfo!$B$10="Transfers",-Performance!${perfCell},${ctSigned})`;
        const rec = {
          client_id: clientId,
          client_name: resolvedName,
          sheet_row_num: rNum,
          sheet_col_idx: 9,
          period_ym: y0DueYm,
          line_key: ex?.line_key || lKey,
          section_key: rNum >= 43 ? "secondary" : "primary",
          semantic_line_key: ex?.semantic_line_key || sem.semantic_line_key,
          formula,
          ...(cashSemanticReady ? { semantic_formula: "" } : {}),
          raw_value: ctSigned,
          numeric_value: ctSigned,
          cell_note: ex?.cell_note || "Auto-estimated from Year 0 P&L — confirm actual bill in Taxes.",
        };
        if (ex?.id) adjToUpsert.push({ id: ex.id, ...rec });
        else adjToInsert.push(rec);
      }
      corpTaxPatch = {
        periodKey: ctPeriodKey,
        dueYm: y0DueYm,
        status: "estimated",
        amount: estimatedCtAmount,
        basis: "year0_pl",
        updatedAt: nowIso,
      };
      cashSeeded = true;
    }

    // Check Initial Quarter VAT slots (`m < 4`, matching `vatQIdx`)
    const slotSpecs = buildInitialVatSlotSpecs(f6, fyStartDate);
    const vatNetSeriesKey = vatScheme === "Cash" ? "R22" : "R8";
    const fy1VatByYm = new Map();
    for (const sr of seriesRes?.data || []) {
      if (String(sr.metric_key) === vatNetSeriesKey && sr.numeric_value !== null && sr.numeric_value !== undefined) {
        fy1VatByYm.set(String(sr.period_ym), Number(sr.numeric_value));
      }
    }

    const vatByRow = new Map(vatRows.map((r) => [Number(r.row_index), r]));
    const vatPatches = {};
    const activeSlotFormulasByCol = new Map();
    const vatSlotsToWrite = [];

    for (const spec of slotSpecs) {
      if (!spec?.coveredMonths?.length) continue;
      const vStartYm = spec.coveredMonths[0].monthKey;
      const vEndYm = spec.coveredMonths[2].monthKey;
      const vDueYm = spec.paymentMonthKey;
      const vPeriodKey = `${vStartYm}..${vEndYm}`;
      const colOffset = ["G", "H", "I", "J"].indexOf(spec.vatCol);
      if (colOffset < 0) continue;

      const hasVatBill = bills.some((b) => b.tax_type === "vat" && b.period_key === vPeriodKey);
      const vStateConfirmed = initState?.vat?.[vPeriodKey]?.status === "confirmed";
      const targetRow = vatByRow.get(vatScheme === "Cash" ? 34 : 32);
      const curArr = targetRow?.fy_months_by_index?.["0"] || targetRow?.fy1_months || [];
      const curSlotVal = parseYear0Number(curArr[colOffset]);
      const isLegacy50k = Math.abs(curSlotVal - 50000) < 0.01;
      const hasVatExplicitManual =
        Math.abs(curSlotVal) > 0.01 &&
        !isLegacy50k &&
        initState?.vat?.[vPeriodKey]?.status !== "estimated";
      const vatRow22 = adjs.find((a) => Number(a.sheet_row_num) === 22 && String(a.period_ym || "").trim() === vDueYm);
      const hasVat22ExplicitManual = Boolean(vatRow22 && Math.abs(parseYear0Number(vatRow22.numeric_value)) > 0.01);

      if (hasVatBill || vStateConfirmed || hasVatExplicitManual || hasVat22ExplicitManual) {
        continue;
      }

      let estNetVat = 0;
      for (const cm of spec.coveredMonths) {
        if (cm.isYear0 && cm.year0Index !== null && cm.year0Index >= 0 && cm.year0Index < 12) {
          estNetVat += y0VatPnl[cm.year0Index] || 0;
        } else if (!cm.isYear0 && fy1VatByYm.has(cm.monthKey)) {
          estNetVat += fy1VatByYm.get(cm.monthKey) || 0;
        }
      }
      estNetVat = round2(estNetVat);
      if (Math.abs(estNetVat) < 0.01) continue;

      const vatSigned = round2(-estNetVat);
      vatSlotsToWrite.push({ colOffset, vatCol: spec.vatCol, f6Num: spec.f6Num, vatSigned });
      activeSlotFormulasByCol.set(spec.vatCol, `=if(KeyInfo!$F$6=${spec.f6Num},${vatSigned},0)`);
      vatPatches[vPeriodKey] = {
        periodKey: vPeriodKey,
        dueYm: vDueYm,
        status: "estimated",
        amount: estNetVat,
        basis: "year0_pl",
        updatedAt: nowIso,
      };
      vatSeeded = true;
    }

    if (!cashSeeded && !vatSeeded) {
      return { seeded: false, reason: "nothing_to_seed" };
    }

    if (adjToUpsert.length > 0) {
      const { error: adjUpErr } = await sb.from("pulse_cash_adjustments").upsert(adjToUpsert, { onConflict: "id" });
      if (adjUpErr) throw new Error(`Failed upserting initial tax cash adjustments: ${adjUpErr.message}`);
    }
    if (adjToInsert.length > 0) {
      const { error: adjInsErr } = await sb.from("pulse_cash_adjustments").insert(adjToInsert);
      if (adjInsErr) throw new Error(`Failed inserting initial tax cash adjustments: ${adjInsErr.message}`);
    }

    if (vatSeeded) {
      const ensureVatRow = (rNum) => {
        if (vatByRow.has(rNum)) {
          const cur = vatByRow.get(rNum);
          const fy1 = Array.isArray(cur.fy1_months) ? [...cur.fy1_months] : Array(12).fill(0);
          const rawRow = Array.isArray(cur.raw_row) ? [...cur.raw_row] : Array(50).fill("");
          while (fy1.length < 12) fy1.push(0);
          while (rawRow.length < 50) rawRow.push("");
          return { ...cur, fy1_months: fy1, raw_row: rawRow };
        }
        return {
          client_id: clientId,
          client_name: resolvedName,
          row_index: rNum,
          scheme: rNum <= 33 ? "accrual" : "cash",
          line_label: `VAT payment schedule (row ${rNum})`,
          fy1_months: Array(12).fill(0),
          fy2_months: Array(12).fill(0),
          fy3_months: Array(12).fill(0),
          raw_row: Array(50).fill(""),
        };
      };
      const vatPayload = [32, 33, 34, 35].map((rNum) => {
        const vr = ensureVatRow(rNum);
        for (const s of vatSlotsToWrite) {
          vr.fy1_months[s.colOffset] = s.vatSigned;
          vr.raw_row[6 + s.colOffset] = s.vatSigned;
        }
        const rowOut = {
          client_id: clientId,
          client_name: resolvedName,
          row_index: rNum,
          scheme: vr.scheme || (rNum <= 33 ? "accrual" : "cash"),
          line_label: vr.line_label || "",
          fy1_months: vr.fy1_months,
          fy2_months: vr.fy2_months || Array(12).fill(0),
          fy3_months: vr.fy3_months || Array(12).fill(0),
          fy_months_by_index: {
            ...(vr.fy_months_by_index && typeof vr.fy_months_by_index === "object" ? vr.fy_months_by_index : {}),
            0: [...vr.fy1_months],
          },
          raw_row: vr.raw_row,
        };
        if (vr.id) rowOut.id = vr.id;
        return rowOut;
      });
      const { error: vatUpErr } = await sb.from("pulse_vat_schedules").upsert(vatPayload, { onConflict: "client_id,row_index" });
      if (vatUpErr) throw new Error(`Failed upserting initial VAT schedule rows: ${vatUpErr.message}`);
    }

    await persistInitialTaxState_({
      supabase: sb,
      clientId,
      clientName: resolvedName,
      corpTaxPatch,
      vatPatches: vatSeeded ? vatPatches : null,
    });

    if (sbCtx?.clientId) {
      const dirtyTabs = [cashSeeded ? "Cash" : null, vatSeeded ? "VAT" : null].filter(Boolean);
      await commitDirectRelationalProjectionToEngine_(sbCtx, dirtyTabs, { deferComparisonRecompute: true }).catch(() => {});
      if (sbCtx.sheetBridgeMode === "live" && sbCtx.clientSheetId && !isVirtualSupabaseSheetId(sbCtx.clientSheetId)) {
        try {
          const { rawSheets: bridgeSheets } = getPrimaryRawGoogleClients();
          if (bridgeSheets) {
            const dataUpdates = [];
            if (cashSeeded && corpTaxPatch) {
              const ctSigned = round2(-corpTaxPatch.amount);
              dataUpdates.push(
                { range: "Cash!J19", values: [[`=if(KeyInfo!$B$10="Transfers",-Performance!N63,${ctSigned})`]] },
                { range: "Cash!J61", values: [[`=if(KeyInfo!$B$10="Transfers",-Performance!N58,${ctSigned})`]] }
              );
            }
            if (vatSeeded) {
              const vatRowCells = ["G", "H", "I", "J"].map((colLetter) => {
                if (activeSlotFormulasByCol.has(colLetter)) return activeSlotFormulasByCol.get(colLetter);
                const idx = ["G", "H", "I", "J"].indexOf(colLetter);
                const existingRow = vatByRow.get(vatScheme === "Cash" ? 34 : 32);
                const existingVal = parseYear0Number((existingRow?.fy_months_by_index?.["0"] || existingRow?.fy1_months || [])[idx]);
                return Math.abs(existingVal - 50000) < 0.01 ? 0 : existingVal;
              });
              dataUpdates.push({
                range: "VAT!G32:J35",
                values: [vatRowCells, vatRowCells, vatRowCells, vatRowCells],
              });
            }
            if (dataUpdates.length > 0) {
              await withRetry(() =>
                bridgeSheets.spreadsheets.values.batchUpdate({
                  spreadsheetId: sbCtx.clientSheetId,
                  requestBody: { valueInputOption: "USER_ENTERED", data: dataUpdates },
                })
              );
            }
          }
        } catch (bridgeErr) {
          console.warn("[taxSetupService] Live Sheet Bridge auto-seed sync warning:", bridgeErr?.message || bridgeErr);
        }
      }
      await invalidatePmaClientCache(sbCtx.clientSheetId || clientId, sbCtx.masterSheetId || "", ["cash", "views", "dashboard", "all"]).catch(() => {});
    }

    void fyCalendarForSem;
    void vatQIdx;
    void totalDivs;
    return {
      seeded: true,
      corpTaxSeeded: Boolean(corpTaxPatch),
      vatSlotsSeeded: Object.keys(vatPatches).length,
      corpTaxAmount: corpTaxPatch?.amount ?? null,
    };
  } catch (err) {
    console.warn("[taxSetupService] autoSeedInitialTaxEstimatesFromYear0_ warning:", err?.message || err);
    return { seeded: false, error: err?.message || String(err) };
  }
}

const SHORT_MONTHS = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"];
const LONG_MONTHS = [
  "January", "February", "March", "April", "May", "June",
  "July", "August", "September", "October", "November", "December",
];

function round2(n) {
  return Math.round((Number(n) || 0) * 100) / 100;
}

function resolveCleanId(rawId) {
  if (!rawId) return "";
  const unwrapped = unwrapSheetId(String(rawId).trim());
  return extractSheetIdFromUrl(unwrapped) || unwrapped;
}

function fmtIso(d) {
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, "0")}-${String(d.getDate()).padStart(2, "0")}`;
}

function monthKeyFromDate(d) {
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, "0")}`;
}

function addDaysToIso(isoStr, days) {
  const [y, m, d] = String(isoStr || "").split("-").map(Number);
  if (!y || !m || !d) return "";
  return fmtIso(new Date(y, m - 1, d + days));
}

function shortMonthLabel(d) {
  return `${SHORT_MONTHS[d.getMonth()]} ${String(d.getFullYear()).slice(-2)}`;
}

function longMonthLabel(d) {
  return `${LONG_MONTHS[d.getMonth()]} ${d.getFullYear()}`;
}

function parseXeroDateObj(val) {
  const raw = String(val || "").trim();
  if (!raw) return null;
  if (raw.startsWith("/Date(")) {
    const ms = parseInt(raw.slice(6), 10);
    if (!Number.isNaN(ms)) {
      const d = new Date(ms);
      return Number.isNaN(d.getTime()) ? null : new Date(d.getUTCFullYear(), d.getUTCMonth(), d.getUTCDate());
    }
  }
  const m = /^(\d{4})-(\d{2})-(\d{2})/.exec(raw);
  if (m) return new Date(Number(m[1]), Number(m[2]) - 1, Number(m[3]));
  const parsed = new Date(raw);
  return Number.isNaN(parsed.getTime()) ? null : parsed;
}

/**
 * Mirrors KeyInfo!F6 formula:
 *   E2 = month(B2)
 *   F2 = if(E2<=3, E2, if(E2-3<=3, E2-3, if(E2-6<=3, E2-6, E2-9)))
 *   E6 = 1 (Jan-Mar), 2 (Feb-Apr), 3 (Mar-May)
 *   F6 = if(F2-E6=0, 2, if(F2-E6=-1, 3, if(F2-E6=2, 3, 1)))
 */
export function computeVatCycleIndexF6(startDate, vatQuarters = "") {
  const e2 = startDate.getMonth() + 1;
  const f2 = ((e2 - 1) % 3) + 1;
  const q = String(vatQuarters || "").toLowerCase();
  let e6 = 1;
  if (q.includes("feb-apr")) e6 = 2;
  else if (q.includes("mar-may")) e6 = 3;
  const diff = f2 - e6;
  if (diff === 0) return 2;
  if (diff === -1 || diff === 2) return 3;
  return 1;
}

/**
 * Parses the initial value stored inside Cash!J19 (`=if(KeyInfo!$B$10="Transfers",-Performance!N63,-1000000)`)
 * or VAT!G32 (`=if(KeyInfo!$F$6=1,50000,0)`). Returns `{ amountOwed, isPlaceholder }`.
 */
function parseSavedFormulaOrValue(raw, placeholderNum) {
  if (raw === undefined || raw === null || raw === "") {
    return { hasValue: false, isPlaceholder: true, savedPositiveOwed: null };
  }
  if (typeof raw === "number") {
    const isPh = Math.abs(raw - placeholderNum) < 0.01;
    return {
      hasValue: !isPh,
      isPlaceholder: isPh,
      savedPositiveOwed: isPh ? null : round2(-raw),
    };
  }
  const str = String(raw).trim();
  if (!str.startsWith("=")) {
    const n = parseYear0Number(str);
    const isPh = Math.abs(n - placeholderNum) < 0.01;
    return {
      hasValue: !isPh,
      isPlaceholder: isPh,
      savedPositiveOwed: isPh ? null : round2(-n),
    };
  }
  // Match last numeric argument in top-level IF(..., trueBranch, falseBranch) or IF(..., trueBranch, 0)
  const corpMatch = /=\s*if\s*\([^,]+,\s*[^,]+,\s*([-+]?\d+(?:\.\d+)?)\s*\)/i.exec(str);
  if (corpMatch && placeholderNum < 0) {
    const num = parseFloat(corpMatch[1]);
    const isPh = Math.abs(num - placeholderNum) < 0.01;
    return {
      hasValue: !isPh,
      isPlaceholder: isPh,
      savedPositiveOwed: isPh ? null : round2(-num),
    };
  }
  const vatMatch = /=\s*if\s*\([^,]+,\s*([-+]?\d+(?:\.\d+)?)\s*,\s*0\s*\)/i.exec(str);
  if (vatMatch && placeholderNum > 0) {
    const num = parseFloat(vatMatch[1]);
    const isPh = Math.abs(num - placeholderNum) < 0.01;
    return {
      hasValue: !isPh,
      isPlaceholder: isPh,
      savedPositiveOwed: isPh ? null : round2(-num),
    };
  }
  return { hasValue: false, isPlaceholder: false, savedPositiveOwed: null };
}

/**
 * Returns the initial VAT payment slot definitions based on KeyInfo!F6 (1, 2, or 3).
 * UK VAT is settled ~1 month + 7 days after quarter end:
 *   F6 = 2 -> M2 (Cash!C21 / VAT!H32:35) covering [M-3, M-2, M-1]
 *   F6 = 3 -> M3 (Cash!D21 / VAT!I32:35) covering [M-2, M-1, M1]
 *   F6 = 1 -> M1 (Cash!B21 / VAT!G32:35) covering [M-4, M-3, M-2] AND M4 (Cash!E21 / VAT!J32:35) covering [M-1, M1, M2]
 */
function buildInitialVatSlotSpecs(f6, startDate) {
  const addMonths = (offset) => new Date(startDate.getFullYear(), startDate.getMonth() + offset, 1);
  const makeSlot = (slotKey, cashCol, vatCol, f6Num, payOffset, monthOffsets) => {
    const payDate = addMonths(payOffset);
    const coveredMonths = monthOffsets.map((off) => {
      const d = addMonths(off);
      const end = new Date(d.getFullYear(), d.getMonth() + 1, 0);
      return {
        offset: off,
        isYear0: off < 0,
        year0Index: off < 0 ? 12 + off : null, // 0..11 inside Year0Data
        fy1Index: off >= 0 ? off : null,       // 0..11 inside VAT!G..R
        monthKey: monthKeyFromDate(d),
        shortLabel: shortMonthLabel(d),
        fromDateStr: fmtIso(d),
        toDateStr: fmtIso(end),
      };
    });
    const windowFromStr = addDaysToIso(coveredMonths[2].toDateStr, 1);
    const windowEndDate = new Date(payDate.getFullYear(), payDate.getMonth() + 2, 15);
    return {
      slotKey,
      cashCol,
      vatCol,
      f6Num,
      paymentMonthIndex: payOffset + 1, // 1-based FY1 month
      paymentMonthKey: monthKeyFromDate(payDate),
      paymentMonthLabel: longMonthLabel(payDate),
      paymentMonthShort: shortMonthLabel(payDate),
      windowFromStr,
      windowToStr: fmtIso(windowEndDate),
      coveredMonths,
      periodLabel: `${coveredMonths[0].shortLabel} – ${coveredMonths[2].shortLabel}`,
    };
  };

  if (f6 === 2) {
    return [makeSlot("m2", "C", "H", 2, 1, [-3, -2, -1])];
  }
  if (f6 === 3) {
    return [makeSlot("m3", "D", "I", 3, 2, [-2, -1, 0])];
  }
  // F6 === 1: both Month 1 (B/G) and Month 4 (E/J) hold initial non-auto VAT schedules
  return [
    makeSlot("m1", "B", "G", 1, 0, [-4, -3, -2]),
    makeSlot("m4", "E", "J", 1, 3, [-1, 0, 1]),
  ];
}

/**
 * Walks Xero BalanceSheet report JSON matching account name patterns.
 */
function extractXeroBalanceSheetMatches(bsJson, includeRe, excludeRe = /deferred/i) {
  const matches = [];
  const walk = (node, sectionTitle = "") => {
    if (!node) return;
    if (node.RowType === "Section") {
      const nextSec = String(node.Title || sectionTitle || "").trim();
      (node.Rows || []).forEach((child) => walk(child, nextSec));
      return;
    }
    if (node.RowType === "Row") {
      const cells = node.Cells || [];
      const name = String(cells[0]?.Value || "").trim();
      if (!name || /^total\b/i.test(name)) return;
      if (includeRe.test(name) && !(excludeRe && excludeRe.test(name))) {
        const val = parseYear0Number(cells[1]?.Value);
        matches.push({ name, section: sectionTitle, balance: round2(val) });
      }
    }
  };
  (bsJson?.Reports?.[0]?.Rows || []).forEach((r) => walk(r, ""));
  return matches;
}

/**
 * Walks QuickBooks BalanceSheet report JSON matching account name patterns.
 */
function extractQbBalanceSheetMatches(reportJson, includeRe, excludeRe = /deferred/i) {
  const matches = [];
  const walk = (row, sectionTitle = "") => {
    if (!row) return;
    const hdrTitle = String(row.Header?.ColData?.[0]?.value || sectionTitle || "").trim();
    if (row.type === "Section" && Array.isArray(row.Rows?.Row)) {
      row.Rows.Row.forEach((child) => walk(child, hdrTitle));
      return;
    }
    if (Array.isArray(row.ColData) && row.ColData.length >= 2) {
      const name = String(row.ColData[0]?.value || "").trim();
      if (!name || /^total\b/i.test(name)) return;
      if (includeRe.test(name) && !(excludeRe && excludeRe.test(name))) {
        const val = parseYear0Number(row.ColData[row.ColData.length - 1]?.value);
        matches.push({ name, section: sectionTitle, balance: round2(val) });
      }
    }
  };
  (reportJson?.Rows?.Row || []).forEach((r) => walk(r, ""));
  return matches;
}

/**
 * Fetches Balance Sheet matches at a specific ISO date from connected Xero or QuickBooks.
 */
async function fetchAccountingBalanceSheetTaxes(auth, asOfDateStr, accountingMethod = "Accrual") {
  if (!auth || !asOfDateStr) return null;
  const corpRe = /corp(?:oration)?\s*tax|income\s*tax\s*payable/i;
  const vatRe = /\bvat\b|\bsales\s*tax\b|hmrc.*vat|value\s*added/i;

  if (auth.tool === "Xero") {
    const headers = {
      Authorization: `Bearer ${auth.accessToken}`,
      "xero-tenant-id": auth.tenantId,
      Accept: "application/json",
    };
    const res = await fetchXeroWithRetry_(
      `https://api.xero.com/api.xro/2.0/Reports/BalanceSheet?date=${encodeURIComponent(asOfDateStr)}`,
      { headers, redirect: "manual" },
      { label: "Xero Tax BalanceSheet", maxRetries: 2, maxTotalSleepMs: 12_000 }
    ).catch(() => null);
    if (!res?.ok) return null;
    const json = typeof res.json === "function" ? await res.json().catch(() => null) : (res.json ?? null);
    const corpMatches = extractXeroBalanceSheetMatches(json, corpRe);
    const vatMatches = extractXeroBalanceSheetMatches(json, vatRe);
    return {
      asOfDateStr,
      corpMatches,
      corpTaxTotal: round2(corpMatches.reduce((s, m) => s + m.balance, 0)),
      vatMatches,
      vatControlTotal: round2(vatMatches.reduce((s, m) => s + m.balance, 0)),
    };
  }

  if (auth.tool === "QuickBooks") {
    const realmId = assertValidQBRealmId(auth.realmId);
    const method = accountingMethod === "Cash" ? "Cash" : "Accrual";
    const res = await fetchQuickBooksWithRetry_(
      `https://quickbooks.api.intuit.com/v3/company/${encodeURIComponent(realmId)}/reports/BalanceSheet?end_date=${encodeURIComponent(asOfDateStr)}&accounting_method=${method}`,
      {
        method: "GET",
        headers: { Authorization: `Bearer ${auth.accessToken}`, Accept: "application/json" },
      },
      { label: "QB TaxSetup BalanceSheet", maxRetries: 2 }
    ).catch(() => null);
    if (!res?.ok) return null;
    const json = res.json;
    const corpMatches = extractQbBalanceSheetMatches(json, corpRe);
    const vatMatches = extractQbBalanceSheetMatches(json, vatRe);
    return {
      asOfDateStr,
      corpMatches,
      corpTaxTotal: round2(corpMatches.reduce((s, m) => s + m.balance, 0)),
      vatMatches,
      vatControlTotal: round2(vatMatches.reduce((s, m) => s + m.balance, 0)),
    };
  }

  if (auth.tool === "FreeAgent") {
    const res = await fetchFreeAgentWithRetry_(
      `/accounting/balance_sheet?as_at_date=${encodeURIComponent(asOfDateStr)}`,
      { method: "GET", headers: { Authorization: `Bearer ${auth.accessToken}` } },
      { label: "FreeAgent TaxSetup BalanceSheet", maxRetries: 2 }
    ).catch(() => null);
    if (!res?.ok) return null;
    const bs = res.json?.balance_sheet || res.json || {};
    const corpMatches = [];
    const vatMatches = [];
    const flatRows = [
      ...(Array.isArray(bs.current_assets?.accounts) ? bs.current_assets.accounts : []).map((r) => ({ ...r, _sec: "Current Assets" })),
      ...(Array.isArray(bs.current_liabilities?.accounts) ? bs.current_liabilities.accounts : []).map((r) => ({ ...r, _sec: "Current Liabilities" })),
      ...(Array.isArray(bs.owners_equity?.accounts) ? bs.owners_equity.accounts : []).map((r) => ({ ...r, _sec: "Equity" })),
    ];
    for (const r of flatRows) {
      const code = String(r?.nominal_code || "").trim();
      const name = String(r?.name || "").trim();
      if (!name || /deferred/i.test(name)) continue;
      const bal = round2(-parseYear0Number(r?.total_debit_value ?? r?.amount));
      if (/^820(?:-|$)/.test(code) || corpRe.test(name)) {
        corpMatches.push({ name, section: r._sec, balance: bal });
      } else if (/^(817|818|819)(?:-|$)/.test(code) || vatRe.test(name)) {
        vatMatches.push({ name, section: r._sec, balance: bal });
      }
    }
    return {
      asOfDateStr,
      corpMatches,
      corpTaxTotal: round2(corpMatches.reduce((s, m) => s + m.balance, 0)),
      vatMatches,
      vatControlTotal: round2(vatMatches.reduce((s, m) => s + m.balance, 0)),
    };
  }

  if (auth.tool === "Sage") {
    const bizId = String(auth.tenantId || "").trim();
    const [ledgerData, tbItems] = await Promise.all([
      fetchSageLedgerAccounts(auth.accessToken, { businessId: bizId }).catch(() => null),
      fetchSageTrialBalanceItems({
        accessToken: auth.accessToken,
        businessId: bizId,
        fromDate: "1900-01-01",
        toDate: asOfDateStr,
        label: "Sage TaxSetup TrialBalance",
      }).catch(() => null),
    ]);
    if (!Array.isArray(tbItems)) return null;
    const byId = ledgerData?.byId instanceof Map ? ledgerData.byId : new Map();
    const byCode = ledgerData?.byCode instanceof Map ? ledgerData.byCode : new Map();
    const corpMatches = [];
    const vatMatches = [];
    for (const ln of tbItems) {
      const id = String(ln?.id || ln?.ledger_account?.id || "").trim();
      const rawCode = String(ln?.nominal_code ?? "").trim();
      const laEntry = (id && byId.get(id)) || (rawCode && byCode.get(rawCode)) || null;
      const code = rawCode || String(laEntry?.code || "").trim();
      const name = String(ln?.name || laEntry?.name || ln?.displayed_as || code || id).trim();
      if (!name || /deferred/i.test(name)) continue;
      const closeD = parseYear0Number(ln?.closing_balance?.debit ?? ln?.debit);
      const closeC = parseYear0Number(ln?.closing_balance?.credit ?? ln?.credit);
      const bal = round2(closeC - closeD);
      if (/^2320$/.test(code) || corpRe.test(name)) {
        corpMatches.push({ name, section: String(laEntry?.group || "LIABILITY"), balance: bal });
      } else if (/^220[0-9]$/.test(code) || vatRe.test(name)) {
        vatMatches.push({ name, section: String(laEntry?.group || "LIABILITY"), balance: bal });
      }
    }
    return {
      asOfDateStr,
      corpMatches,
      corpTaxTotal: round2(corpMatches.reduce((s, m) => s + m.balance, 0)),
      vatMatches,
      vatControlTotal: round2(vatMatches.reduce((s, m) => s + m.balance, 0)),
    };
  }

  return null;
}

/**
 * Fetches net VAT (Output VAT - Input VAT) by YYYY-MM month key from Xero or QuickBooks
 * for historical months inside the initial VAT quarter(s).
 */
async function fetchAccountingMonthlyNetVat(auth, fromDateStr, toDateStr, vatScheme = "Accrual") {
  if (!auth || !fromDateStr || !toDateStr || fromDateStr > toDateStr) return null;
  const byMonth = {}; // { 'YYYY-MM': { outputVat, inputVat, netVat, txnCount } }
  const addVat = (dateObj, isOutput, amt) => {
    if (!dateObj) return;
    const mk = monthKeyFromDate(dateObj);
    if (!byMonth[mk]) byMonth[mk] = { outputVat: 0, inputVat: 0, netVat: 0, txnCount: 0 };
    if (isOutput) byMonth[mk].outputVat = round2(byMonth[mk].outputVat + amt);
    else byMonth[mk].inputVat = round2(byMonth[mk].inputVat + amt);
    byMonth[mk].netVat = round2(byMonth[mk].outputVat - byMonth[mk].inputVat);
    byMonth[mk].txnCount += 1;
  };

  const [y1, m1, d1] = fromDateStr.split("-").map(Number);
  const [y2, m2, d2] = toDateStr.split("-").map(Number);

  if (auth.tool === "Xero") {
    const headers = {
      Authorization: `Bearer ${auth.accessToken}`,
      "xero-tenant-id": auth.tenantId,
      Accept: "application/json",
    };
    const isCash = String(vatScheme || "").toLowerCase() === "cash";
    const dateField = isCash ? "FullyPaidOnDate" : "Date";
    const invWhere = `${dateField}>=DateTime(${y1},${m1},${d1}) AND ${dateField}<=DateTime(${y2},${m2},${d2})`;
    const bankWhere = `Date>=DateTime(${y1},${m1},${d1}) AND Date<=DateTime(${y2},${m2},${d2})`;

    let totalFetched = 0;
    for (let page = 1; page <= 4; page++) {
      const url = `https://api.xero.com/api.xro/2.0/Invoices?where=${encodeURIComponent(invWhere)}&page=${page}`;
      const res = await fetchXeroWithRetry_(
        url,
        { headers, redirect: "manual" },
        { label: "Xero Tax Invoices", maxRetries: 2, maxTotalSleepMs: 12_000 }
      ).catch(() => null);
      if (!res?.ok) break;
      const json = typeof res.json === "function" ? await res.json().catch(() => null) : (res.json ?? null);
      const invs = json?.Invoices || [];
      for (const inv of invs) {
        const st = String(inv.Status || "").toUpperCase();
        if (["DRAFT", "DELETED", "VOIDED"].includes(st)) continue;
        const tax = Number(inv.TotalTax) || 0;
        if (tax === 0) continue;
        const dt = parseXeroDateObj(isCash ? inv.FullyPaidOnDate : inv.Date);
        if (!dt) continue;
        const rate = Number(inv.CurrencyRate) || 1;
        const taxGbp = rate !== 1 && rate > 0 ? tax / rate : tax;
        const t = String(inv.Type || "").toUpperCase();
        if (t === "ACCREC") addVat(dt, true, taxGbp);
        else if (t === "ACCRECCREDIT") addVat(dt, true, -taxGbp);
        else if (t === "ACCPAY") addVat(dt, false, taxGbp);
        else if (t === "ACCPAYCREDIT") addVat(dt, false, -taxGbp);
      }
      totalFetched += invs.length;
      if (invs.length < 100) break;
    }

    for (let page = 1; page <= 4; page++) {
      const url = `https://api.xero.com/api.xro/2.0/BankTransactions?where=${encodeURIComponent(bankWhere)}&page=${page}`;
      const res = await fetchXeroWithRetry_(
        url,
        { headers, redirect: "manual" },
        { label: "Xero Tax BankTxns", maxRetries: 2, maxTotalSleepMs: 12_000 }
      ).catch(() => null);
      if (!res?.ok) break;
      const json = typeof res.json === "function" ? await res.json().catch(() => null) : (res.json ?? null);
      const txns = json?.BankTransactions || [];
      for (const bt of txns) {
        if (String(bt.Status || "").toUpperCase() === "DELETED") continue;
        const tax = Number(bt.TotalTax) || 0;
        if (tax === 0) continue;
        const dt = parseXeroDateObj(bt.Date);
        if (!dt) continue;
        const rate = Number(bt.CurrencyRate) || 1;
        const taxGbp = rate !== 1 && rate > 0 ? tax / rate : tax;
        const t = String(bt.Type || "").toUpperCase();
        if (t.startsWith("RECEIVE")) addVat(dt, true, taxGbp);
        else if (t.startsWith("SPEND")) addVat(dt, false, taxGbp);
      }
      totalFetched += txns.length;
      if (txns.length < 100) break;
    }

    return { source: "Xero transactions", totalFetched, byMonth };
  }

  if (auth.tool === "QuickBooks") {
    const realmId = assertValidQBRealmId(auth.realmId);
    const headers = { Authorization: `Bearer ${auth.accessToken}`, Accept: "application/json" };
    const runQbQuery = async (entity, isOutput, signMultiplier = 1) => {
      const q = `SELECT * FROM ${entity} WHERE TxnDate >= '${fromDateStr}' AND TxnDate <= '${toDateStr}' MAXRESULTS 1000`;
      const res = await fetchQuickBooksWithRetry_(
        `https://quickbooks.api.intuit.com/v3/company/${encodeURIComponent(realmId)}/query?query=${encodeURIComponent(q)}`,
        { method: "GET", headers },
        { label: `QB TaxSetup ${entity}`, maxRetries: 2 }
      ).catch(() => null);
      if (!res?.ok) return 0;
      const json = res.json;
      const rows = json?.QueryResponse?.[entity] || [];
      for (const row of rows) {
        const tax = Number(row?.TxnTaxDetail?.TotalTax) || 0;
        if (tax === 0) continue;
        const dt = parseXeroDateObj(row.TxnDate);
        const effSign = entity === "Purchase" && row?.Credit === true ? -signMultiplier : signMultiplier;
        if (dt) addVat(dt, isOutput, tax * effSign);
      }
      return rows.length;
    };
    const counts = await Promise.all([
      runQbQuery("Invoice", true, 1),
      runQbQuery("SalesReceipt", true, 1),
      runQbQuery("CreditMemo", true, -1),
      runQbQuery("Bill", false, 1),
      runQbQuery("Purchase", false, 1),
      runQbQuery("VendorCredit", false, -1),
    ]);
    return {
      source: "QuickBooks transactions",
      totalFetched: counts.reduce((s, n) => s + n, 0),
      byMonth,
    };
  }

  return null;
}

const STRONG_VAT_PAY_RE = /\bhmrc\b.*\bvat\b|\bvat\b.*\bhmrc\b|\bvat\s*(?:payment|return|dd|direct\s*debit|settlement|refund)\b|\bvalue\s*added\b/i;
const HMRC_AMBIGUOUS_RE = /\bhmrc\b|\bhm\s*revenue\b|\binland\s*revenue\b/i;
const NON_VAT_TAX_RE = /\bpaye\b|\bnic\b|\bnational\s*insurance\b|\bcorp(?:oration)?\s*tax\b|\bcis\b|\bp11d\b/i;

/**
 * Looks for actual HMRC VAT payments (or refunds) already settled in Xero / QuickBooks
 * for initial VAT slots whose return period has ended on or before today.
 */
async function fetchAccountingActualVatPayments(auth, slotSpecs, todayStr) {
  if (!auth || !Array.isArray(slotSpecs) || slotSpecs.length === 0) return {};
  const activeSlots = slotSpecs.filter((s) => s.windowFromStr && s.windowFromStr <= todayStr);
  if (activeSlots.length === 0) return {};

  const minFromStr = activeSlots.map((s) => s.windowFromStr).sort()[0];
  const maxToStr = activeSlots
    .map((s) => (s.windowToStr < todayStr ? s.windowToStr : todayStr))
    .sort()
    .slice(-1)[0];
  if (!minFromStr || !maxToStr || minFromStr > maxToStr) return {};

  const candidates = []; // { id, dateStr, monthKey, amountOwed, contactName, reference, accountCode, accountName, isExplicitVat, source }

  if (auth.tool === "Xero") {
    const headers = {
      Authorization: `Bearer ${auth.accessToken}`,
      "xero-tenant-id": auth.tenantId,
      Accept: "application/json",
    };

    // Resolve VAT control liability account code(s) (e.g. 820 "VAT", SystemAccount === "GST")
    const vatAccountMap = new Map(); // code -> name
    const acctRes = await fetchXeroWithRetry_(
      "https://api.xero.com/api.xro/2.0/Accounts",
      { headers, redirect: "manual" },
      { label: "Xero Tax Accounts", maxRetries: 2, maxTotalSleepMs: 12_000 }
    ).catch(() => null);
    if (acctRes?.ok) {
      const acctJson = typeof acctRes.json === "function" ? await acctRes.json().catch(() => null) : (acctRes.json ?? null);
      for (const acct of acctJson?.Accounts || []) {
        const typ = String(acct.Type || "").toUpperCase();
        const isLiab = ["CURRLIAB", "LIABILITY", "TERMLIAB"].includes(typ);
        const isGst = String(acct.SystemAccount || "").toUpperCase() === "GST";
        if (isGst || (isLiab && /\bvat\b|value\s*added|sales\s*tax|gst/i.test(acct.Name || ""))) {
          if (acct.Code) vatAccountMap.set(String(acct.Code), String(acct.Name || "VAT"));
        }
      }
    }

    const [y1, m1, d1] = minFromStr.split("-").map(Number);
    const [y2, m2, d2] = maxToStr.split("-").map(Number);
    const btWhere = `Date>=DateTime(${y1},${m1},${d1}) AND Date<=DateTime(${y2},${m2},${d2})`;

    const rawBtMatches = [];
    for (let page = 1; page <= 10; page++) {
      const url = `https://api.xero.com/api.xro/2.0/BankTransactions?where=${encodeURIComponent(btWhere)}&page=${page}`;
      const res = await fetchXeroWithRetry_(
        url,
        { headers, redirect: "manual" },
        { label: "Xero VAT BankTxns", maxRetries: 2, maxTotalSleepMs: 12_000 }
      ).catch(() => null);
      if (!res?.ok) break;
      const json = typeof res.json === "function" ? await res.json().catch(() => null) : (res.json ?? null);
      const bts = json?.BankTransactions || [];
      for (const bt of bts) {
        const st = String(bt.Status || "").toUpperCase();
        const typ = String(bt.Type || "").toUpperCase();
        if (["DELETED", "VOIDED"].includes(st)) continue;
        if (typ.includes("TRANSFER")) continue;
        if (!typ.startsWith("SPEND") && !typ.startsWith("RECEIVE")) continue;

        const contactName = String(bt.Contact?.Name || "").trim();
        const reference = String(bt.Reference || "").trim();
        const text = `${contactName} ${reference}`.trim();
        if (NON_VAT_TAX_RE.test(text)) continue;

        const isExplicitVat = STRONG_VAT_PAY_RE.test(text);
        const isAmbiguousHmrc = !isExplicitVat && HMRC_AMBIGUOUS_RE.test(text);
        if (!isExplicitVat && !isAmbiguousHmrc) continue;

        rawBtMatches.push({ bt, isExplicitVat, contactName, reference, typ });
      }
      if (bts.length < 100) break;
    }

    // Fetch line-item account details for candidate HMRC/VAT bank transactions (typically 0-5 rows)
    await Promise.all(
      rawBtMatches.slice(0, 12).map(async (item) => {
        const { bt, isExplicitVat, contactName, reference, typ } = item;
        const dt = parseXeroDateObj(bt.Date);
        if (!dt) return;
        const dateStr = fmtIso(dt);
        const rate = Number(bt.CurrencyRate) || 1;
        const rawTotal = Number(bt.Total) || 0;
        const gbpTotal = rate !== 1 && rate > 0 ? rawTotal / rate : rawTotal;
        const sign = typ.startsWith("RECEIVE") ? -1 : 1; // RECEIVE from HMRC = VAT refund (negative owed)

        let lines = Array.isArray(bt.LineItems) && bt.LineItems.length > 0 ? bt.LineItems : null;
        if (!lines && bt.BankTransactionID) {
          const detRes = await fetchXeroWithRetry_(
            `https://api.xero.com/api.xro/2.0/BankTransactions/${encodeURIComponent(bt.BankTransactionID)}`,
            { headers, redirect: "manual" },
            { label: "Xero BankTxn Detail", maxRetries: 2, maxTotalSleepMs: 12_000 }
          ).catch(() => null);
          if (detRes?.ok) {
            const detJson = typeof detRes.json === "function" ? await detRes.json().catch(() => null) : (detRes.json ?? null);
            lines = detJson?.BankTransactions?.[0]?.LineItems || null;
          }
        }

        let vatLineAmt = 0;
        let matchedAcctCode = "";
        let matchedAcctName = "";
        let hasNonVatAcctLine = false;
        if (lines && lines.length > 0) {
          for (const li of lines) {
            const code = String(li.AccountCode || "");
            const lineDesc = String(li.Description || "");
            if (vatAccountMap.size > 0 && vatAccountMap.has(code)) {
              const lAmt = Number(li.LineAmount) || 0;
              vatLineAmt += rate !== 1 && rate > 0 ? lAmt / rate : lAmt;
              matchedAcctCode = code;
              matchedAcctName = vatAccountMap.get(code) || "VAT";
            } else if (NON_VAT_TAX_RE.test(lineDesc) || (code && vatAccountMap.size > 0 && !vatAccountMap.has(code))) {
              hasNonVatAcctLine = true;
            }
          }
        }

        // Reject ambiguous "HMRC" entries if line items show a non-VAT account (e.g. 825 PAYE or 835)
        if (!isExplicitVat && vatLineAmt === 0 && (hasNonVatAcctLine || vatAccountMap.size > 0)) {
          return;
        }

        const effectiveAmt = vatLineAmt !== 0 ? vatLineAmt : gbpTotal;
        if (Math.abs(effectiveAmt) < 0.01) return;

        candidates.push({
          id: bt.BankTransactionID || `${dateStr}_${effectiveAmt}`,
          dateStr,
          monthKey: monthKeyFromDate(dt),
          amountOwed: round2(sign * Math.abs(effectiveAmt)),
          contactName: contactName || "HMRC VAT",
          reference,
          accountCode: matchedAcctCode,
          accountName: matchedAcctName,
          isExplicitVat: isExplicitVat || Boolean(matchedAcctCode),
          source: "Xero bank transaction",
        });
      })
    );

    // Also inspect Bill Payments (ACCPAY paid to HMRC VAT) in case the client entered a Bill rather than Spend Money
    const payWhere = `Date>=DateTime(${y1},${m1},${d1}) AND Date<=DateTime(${y2},${m2},${d2})`;
    const payRes = await fetchXeroWithRetry_(
      `https://api.xero.com/api.xro/2.0/Payments?where=${encodeURIComponent(payWhere)}`,
      { headers, redirect: "manual" },
      { label: "Xero Tax Payments", maxRetries: 2, maxTotalSleepMs: 12_000 }
    ).catch(() => null);
    if (payRes?.ok) {
      const payJson = typeof payRes.json === "function" ? await payRes.json().catch(() => null) : (payRes.json ?? null);
      for (const p of payJson?.Payments || []) {
        if (String(p.Status || "").toUpperCase() === "DELETED") continue;
        const cName = String(p.Invoice?.Contact?.Name || "").trim();
        const ref = String(p.Reference || p.Invoice?.Reference || "").trim();
        const text = `${cName} ${ref}`.trim();
        if (!text || NON_VAT_TAX_RE.test(text) || !STRONG_VAT_PAY_RE.test(text)) continue;
        const dt = parseXeroDateObj(p.Date);
        if (!dt) continue;
        const amt = Number(p.Amount) || 0;
        if (amt <= 0) continue;
        const invType = String(p.Invoice?.Type || "").toUpperCase();
        const sign = invType === "ACCREC" || invType === "ACCPAYCREDIT" ? -1 : 1;
        candidates.push({
          id: p.PaymentID || `${fmtIso(dt)}_${amt}`,
          dateStr: fmtIso(dt),
          monthKey: monthKeyFromDate(dt),
          amountOwed: round2(sign * amt),
          contactName: cName || "HMRC VAT",
          reference: ref,
          accountCode: "",
          accountName: "",
          isExplicitVat: true,
          source: "Xero bill payment",
        });
      }
    }
  } else if (auth.tool === "QuickBooks") {
    const realmId = assertValidQBRealmId(auth.realmId);
    const headers = { Authorization: `Bearer ${auth.accessToken}`, Accept: "application/json" };

    const vatAcctIds = new Map();
    const acctQuery = "SELECT Id, Name, AccountType, Classification FROM Account WHERE Classification = 'Liability' MAXRESULTS 200";
    const acctRes = await fetchQuickBooksWithRetry_(
      `https://quickbooks.api.intuit.com/v3/company/${encodeURIComponent(realmId)}/query?query=${encodeURIComponent(acctQuery)}`,
      { method: "GET", headers },
      { label: "QB TaxSetup Liability Accounts", maxRetries: 2 }
    ).catch(() => null);
    if (acctRes?.ok) {
      const acctJson = acctRes.json;
      for (const a of acctJson?.QueryResponse?.Account || []) {
        if (/\bvat\b|value\s*added|sales\s*tax|gst/i.test(a.Name || "")) {
          vatAcctIds.set(String(a.Id), String(a.Name));
        }
      }
    }

    const qPurchase = `SELECT * FROM Purchase WHERE TxnDate >= '${minFromStr}' AND TxnDate <= '${maxToStr}' MAXRESULTS 500`;
    const pRes = await fetchQuickBooksWithRetry_(
      `https://quickbooks.api.intuit.com/v3/company/${encodeURIComponent(realmId)}/query?query=${encodeURIComponent(qPurchase)}`,
      { method: "GET", headers },
      { label: "QB TaxSetup Purchase VAT", maxRetries: 2 }
    ).catch(() => null);
    if (pRes?.ok) {
      const pJson = pRes.json;
      for (const pur of pJson?.QueryResponse?.Purchase || []) {
        const contactName = String(pur.EntityRef?.name || "").trim();
        const ref = String(pur.PrivateNote || pur.DocNumber || "").trim();
        const text = `${contactName} ${ref}`.trim();
        if (NON_VAT_TAX_RE.test(text)) continue;

        let vatLineAmt = 0;
        let matchedAcct = "";
        for (const li of pur.Line || []) {
          const acctId = String(li.AccountBasedExpenseLineDetail?.AccountRef?.value || "");
          if (acctId && vatAcctIds.has(acctId)) {
            vatLineAmt += Number(li.Amount) || 0;
            matchedAcct = vatAcctIds.get(acctId) || "VAT";
          }
        }
        const isExplicitVat = STRONG_VAT_PAY_RE.test(text) || vatLineAmt !== 0;
        if (!isExplicitVat && !HMRC_AMBIGUOUS_RE.test(text)) continue;
        if (!isExplicitVat && vatAcctIds.size > 0 && vatLineAmt === 0) continue;

        const dt = parseXeroDateObj(pur.TxnDate);
        if (!dt) continue;
        const total = vatLineAmt !== 0 ? vatLineAmt : Number(pur.TotalAmt) || 0;
        if (Math.abs(total) < 0.01) continue;
        const isRefund = Boolean(pur.Credit);
        candidates.push({
          id: `qb_${pur.Id}`,
          dateStr: fmtIso(dt),
          monthKey: monthKeyFromDate(dt),
          amountOwed: round2((isRefund ? -1 : 1) * Math.abs(total)),
          contactName: contactName || "HMRC VAT",
          reference: ref,
          accountCode: "",
          accountName: matchedAcct,
          isExplicitVat,
          source: "QuickBooks expense",
        });
      }
    }
  }

  // Assign best matching actual payment per active slot
  const bySlotKey = {};
  for (const slot of activeSlots) {
    const slotEnd = slot.windowToStr < todayStr ? slot.windowToStr : todayStr;
    const inWindow = candidates.filter((c) => c.dateStr >= slot.windowFromStr && c.dateStr <= slotEnd);
    if (inWindow.length === 0) continue;

    inWindow.sort((a, b) => {
      const aInExpected = a.monthKey === slot.paymentMonthKey ? 1 : 0;
      const bInExpected = b.monthKey === slot.paymentMonthKey ? 1 : 0;
      if (aInExpected !== bInExpected) return bInExpected - aInExpected;

      const aExplicitContact = STRONG_VAT_PAY_RE.test(`${a.contactName} ${a.reference}`) ? 1 : 0;
      const bExplicitContact = STRONG_VAT_PAY_RE.test(`${b.contactName} ${b.reference}`) ? 1 : 0;
      if (aExplicitContact !== bExplicitContact) return bExplicitContact - aExplicitContact;

      return Math.abs(b.amountOwed) - Math.abs(a.amountOwed);
    });

    const best = inWindow[0];
    bySlotKey[slot.slotKey] = {
      amount: best.amountOwed,
      date: best.dateStr,
      contactName: best.contactName,
      reference: best.reference,
      accountCode: best.accountCode,
      accountName: best.accountName,
      source: best.source,
      inExpectedMonth: best.monthKey === slot.paymentMonthKey,
    };
  }

  return bySlotKey;
}

function buildYear0SummaryFromRelationalRows_(y0Rows = [], isIncomeMode = false, splitDelivery = true) {
  if (!Array.isArray(y0Rows) || y0Rows.length <= 1) return null;
  const byR = new Map(y0Rows.map((r) => [Number(r.row_index), r]));
  const readSummary12 = (row1) => {
    const rec = byR.get(row1);
    const src = Array.isArray(rec?.fy0_months) && rec.fy0_months.length > 0
      ? rec.fy0_months
      : (Array.isArray(rec?.raw_row) ? rec.raw_row.slice(6, 18) : []);
    return Array.from({ length: 12 }, (_, m) => round2(parseYear0Number(src[m])));
  };
  const readBd12 = (row1) => {
    const rec = byR.get(row1);
    if (!rec) return Array.from({ length: 12 }, () => 0);
    const bd = extractYear0BreakdownFromRow(rec);
    const hasAnyBd = bd.months12.some((v) => v !== "" && v !== null && v !== undefined);
    const src = hasAnyBd
      ? bd.months12
      : (Array.isArray(rec?.fy0_months) ? rec.fy0_months : []);
    return Array.from({ length: 12 }, (_, m) => round2(parseYear0Number(src[m])));
  };
  const revAdj = readSummary12(7);
  const cosAdj = readSummary12(15);
  const ohAdj = readSummary12(25);
  const cosDiv = readBd12(35);
  const nonCosDiv = readBd12(49);
  const monthlyDividends = Array.from({ length: 12 }, (_, m) => round2(cosDiv[m] + nonCosDiv[m]));
  const be20 = readBd12(20);
  const be36 = readBd12(36);
  const be50 = readBd12(50);
  const be73 = readBd12(73);
  const be76 = readBd12(76);
  const sumRev4 = readSummary12(4);
  const sumRev5 = readSummary12(5);
  const sumRev6 = readSummary12(6);
  const sumRev8 = readSummary12(8);
  const baseRevenue = Array.from({ length: 12 }, (_, m) => {
    const sumSide = round2(sumRev4[m] + sumRev5[m] + sumRev6[m] + sumRev8[m]);
    return sumSide !== 0 ? sumSide : be20[m];
  });
  const cosStaffBase = Array.from({ length: 12 }, (_, m) => round2(be36[m] - cosDiv[m]));
  const nonCosStaffBase = Array.from({ length: 12 }, (_, m) => round2(be50[m] - nonCosDiv[m]));
  const sumCos13 = readSummary12(13);
  const sumCos14 = readSummary12(14);
  const cosOther = Array.from({ length: 12 }, (_, m) => {
    if (!splitDelivery) return 0;
    const sumSide = round2(sumCos13[m] + sumCos14[m]);
    return sumSide !== 0 ? sumSide : isIncomeMode ? be73[m] : 0;
  });
  const sumOh24 = readSummary12(24);
  const overheadsOther = Array.from({ length: 12 }, (_, m) => {
    const sumSide = round2(sumOh24[m]);
    if (sumSide !== 0) return sumSide;
    return splitDelivery ? be76[m] : round2(be73[m] + be76[m]);
  });
  return {
    hasYear0PL: true,
    baseData: {
      revenue: baseRevenue,
      cosStaff: cosStaffBase,
      cosOther,
      nonCosStaff: nonCosStaffBase,
      overheadsOther,
    },
    adjustments: {
      revenue: revAdj,
      costOfSales: cosAdj,
      overheads: ohAdj,
    },
    dividends: {
      monthly: monthlyDividends,
    },
  };
}

/**
 * Loads initial Corporation Tax & initial VAT payment estimates for Step 2 Setup.
 */
export async function loadInitialTaxSetupData({ clientName, masterSheetId }) {
  const cleanMasterId = resolveCleanId(masterSheetId);
  if (!cleanMasterId) throw new Error("Master workspace ID is required.");

  const sbCtx = await resolveSupabaseSheetContext({
    spreadsheetId: cleanMasterId,
    clientName: clientName || "",
  }).catch(() => null);
  const usePureRelReads = Boolean(
    sbCtx?.clientId &&
    (sbCtx.phase9CalcMode === "pure_relational" ||
      sbCtx.gridStorageRetired ||
      (sbCtx.inputsReadMode === "relational" && sbCtx.financialsReadMode === "relational"))
  );

  let startDate = null;
  let vatQuarters = "Jan-Mar, Apr-Jun, Jul-Sep, Oct-Dec";
  let vatMonths = "";
  let vatScheme = "Accrual";
  let vatRate = 0.2;
  let taxPaymentMethod = "Standard";
  let f6 = 1;
  let cleanClientId = sbCtx?.clientSheetId ? resolveCleanId(sbCtx.clientSheetId) : "";
  let currencySymbol = "£";
  let currency = "GBP";
  let cashJ19Raw = null;
  let cashB21toE21 = [];
  let vatG8toI8 = [];
  let vatG22toI22 = [];
  let vatScheduleGrid = [];
  let vatTabMonthlyNet = [0, 0, 0];
  let year0Data = null;
  let auth = null;
  let initialTaxState = {};
  let existingTaxBills = [];

  if (usePureRelReads) {
    const sb = isSupabaseConfigured() ? getSupabaseAdmin() : null;
    const p12Status = sb ? await checkPhase12Stage2SchemaStatus({ supabase: sb }) : { year0BreakdownReady: false };
    const y0Cols = p12Status.year0BreakdownReady
      ? "row_index, line_label, fy0_months, breakdown_label, breakdown_months, breakdown_total, raw_row"
      : "row_index, line_label, fy0_months, raw_row";
    const [tki, finRes, adjRows, y0Rows, authRes, tbRows] = await Promise.all([
      loadTenantKeyInfo(sbCtx.clientId),
      loadRelationalFinancialGrids(sbCtx, ["Cash", "VAT", "Performance"]),
      sb
        ? sb
            .from("pulse_cash_adjustments")
            .select("sheet_row_num, sheet_col_idx, period_ym, raw_value, numeric_value, formula")
            .eq("client_id", sbCtx.clientId)
            .in("sheet_row_num", [19, 21, 61, 63])
            .then((r) => (r.error ? [] : r.data || []))
        : Promise.resolve([]),
      sb
        ? sb
            .from("pulse_year0_lines")
            .select(y0Cols)
            .eq("client_id", sbCtx.clientId)
            .order("row_index", { ascending: true })
            .then((r) => (r.error ? [] : r.data || []))
        : Promise.resolve([]),
      resolveAccountingToolAuth(clientName, cleanMasterId).catch(() => null),
      sb
        ? sb
            .from("pulse_tax_bills")
            .select("tax_type, period_key, default_due_ym, actual_amount, status, source")
            .eq("client_id", sbCtx.clientId)
            .then((r) => (r.error ? [] : r.data || []))
        : Promise.resolve([]),
    ]);

    initialTaxState = tki?.key_info_extra?.initialTaxState || {};
    existingTaxBills = Array.isArray(tbRows) ? tbRows : [];

    auth = authRes;
    startDate = parseYear0Date(tki?.fy_start_date);
    if (!startDate) throw new Error("A valid start date is required in KeyInfo!B2.");
    vatQuarters = String(tki?.vat_quarters || "Jan-Mar, Apr-Jun, Jul-Sep, Oct-Dec").trim();
    vatMonths = String(tki?.vat_payment_months || "").trim();
    vatScheme = String(tki?.vat_payment_scheme || "Accrual").trim();
    const rawVatRate = parseYear0Number(tki?.vat_rate);
    vatRate = rawVatRate > 1 ? rawVatRate / 100 : rawVatRate > 0 ? rawVatRate : 0.2;
    taxPaymentMethod = String(tki?.tax_payment_method || "Standard").trim() || "Standard";
    const rawF6 = parseInt(tki?.start_month_pattern?.vatPatternB, 10);
    f6 = [1, 2, 3].includes(rawF6) ? rawF6 : computeVatCycleIndexF6(startDate, vatQuarters);
    if (!cleanClientId) cleanClientId = `sb-client-${sbCtx.normalizedKey || sbCtx.clientId}`;
    currency = String(tki?.primary_currency || "GBP").trim() || "GBP";
    currencySymbol = String(tki?.currency_symbol || (currency === "USD" ? "$" : currency === "EUR" ? "€" : "£")).trim() || "£";

    const isIncomeMode = String(tki?.revenue_or_income_mode || "Revenue").trim().toLowerCase() === "income";
    const splitDelivery = String(tki?.use_gross_profit_method || "Yes").trim().toLowerCase() !== "no";
    year0Data = buildYear0SummaryFromRelationalRows_(y0Rows, isIncomeMode, splitDelivery);

    const fyMonths = Array.isArray(tki?.fyCalendar?.months) ? tki.fyCalendar.months : [];
    const ymToCol = new Map();
    for (let m = 0; m < Math.min(36, fyMonths.length); m++) {
      if (fyMonths[m]?.ym) ymToCol.set(String(fyMonths[m].ym).trim(), m + 1);
    }
    const adjByCoord = new Map();
    for (const a of adjRows || []) {
      const rn = Number(a.sheet_row_num);
      const col = a.period_ym && ymToCol.has(String(a.period_ym).trim())
        ? ymToCol.get(String(a.period_ym).trim())
        : Number(a.sheet_col_idx);
      if (Number.isInteger(rn) && Number.isInteger(col)) {
        adjByCoord.set(`${rn}:${col}`, a);
      }
    }
    const pickAdjRaw = (rn, col, gridFallbackVal) => {
      const a = adjByCoord.get(`${rn}:${col}`);
      if (!a) return gridFallbackVal;
      if (a.formula) return a.formula;
      if (a.raw_value !== null && a.raw_value !== undefined && a.raw_value !== "") return a.raw_value;
      if (a.numeric_value !== null && a.numeric_value !== undefined) return a.numeric_value;
      return gridFallbackVal;
    };

    const cashValues = finRes?.tabs?.Cash?.values || [];
    void cashValues;
    cashJ19Raw = pickAdjRaw(19, 9, null);
    cashB21toE21 = [1, 2, 3, 4].map((c) => pickAdjRaw(21, c, null));

    const vatValues = finRes?.tabs?.VAT?.values || [];
    vatG8toI8 = (vatValues[7] || []).slice(6, 9);
    vatG22toI22 = (vatValues[21] || []).slice(6, 9);
    vatScheduleGrid = [31, 32, 33, 34].map((rIdx) => (vatValues[rIdx] || []).slice(6, 10));
    vatTabMonthlyNet = [0, 1, 2].map((idx) => {
      const rawCell = vatScheme === "Cash" ? vatG22toI22[idx] : vatG8toI8[idx];
      return round2(parseYear0Number(rawCell));
    });
  } else {
    const sheets = await getSheetsClient();
    const kiResp = await withRetry(() =>
      sheets.spreadsheets.values.batchGet({
        spreadsheetId: cleanMasterId,
        ranges: [
          "KeyInfo!B2",   // [0] Start date
          "KeyInfo!B4",   // [1] Corp tax deadline formula/val
          "KeyInfo!B6:B10", // [2] B6 quarters, B7 months, B8 scheme, B9 rate, B10 tax payment method
          "KeyInfo!F6",   // [3] VAT stagger 1|2|3
          "KeyInfo!X28",  // [4] Client sheet ID
          "KeyInfo!D4",   // [5] Currency symbol
        ],
        valueRenderOption: "UNFORMATTED_VALUE",
      })
    );

    const mvr = kiResp.data?.valueRanges || [];
    startDate = parseYear0Date(mvr[0]?.values?.[0]?.[0]);
    if (!startDate) throw new Error("A valid start date is required in KeyInfo!B2.");

    const b6to10 = mvr[2]?.values || [];
    vatQuarters = String(b6to10[0]?.[0] || "Jan-Mar, Apr-Jun, Jul-Sep, Oct-Dec").trim();
    vatMonths = String(b6to10[1]?.[0] || "").trim();
    vatScheme = String(b6to10[2]?.[0] || "Accrual").trim();
    const rawVatRate = parseYear0Number(b6to10[3]?.[0]);
    vatRate = rawVatRate > 1 ? rawVatRate / 100 : rawVatRate > 0 ? rawVatRate : 0.2;
    taxPaymentMethod = String(b6to10[4]?.[0] || "Standard").trim() || "Standard";
    const rawF6 = parseInt(mvr[3]?.values?.[0]?.[0], 10);
    f6 = [1, 2, 3].includes(rawF6) ? rawF6 : computeVatCycleIndexF6(startDate, vatQuarters);
    cleanClientId = await resolveClientSheetIdFromMaster({
      clientName,
      masterSheetId: cleanMasterId,
      rawKeyInfoX28: mvr[4]?.values?.[0]?.[0] || "",
    });
    if (!cleanClientId) throw new Error("Client workspace sheet ID is not configured.");
    currencySymbol = String(mvr[5]?.values?.[0]?.[0] || "£").trim() || "£";
    currency = currencySymbol === "$" ? "USD" : currencySymbol === "€" ? "EUR" : "GBP";

    const [clientResp, y0Res, authRes] = await Promise.all([
      withRetry(() =>
        sheets.spreadsheets.values.batchGet({
          spreadsheetId: cleanClientId,
          ranges: [
            "Cash!A19:R22",   // [0] R19 Corp tax, R21 VAT
            "Cash!A61:R64",   // [1] R61 Corp tax incl pipe, R63 VAT incl pipe
            "VAT!A8:I8",      // [2] Confirmed accrual net VAT (M1..M3 = G..I)
            "VAT!A22:I22",    // [3] Confirmed cash net VAT (M1..M3 = G..I)
            "VAT!G32:J35",    // [4] Initial VAT payment schedule cells
            "Performance!G55" // [5] Corp tax rate
          ],
          valueRenderOption: "FORMULA",
        })
      ),
      getYear0SetupData({ clientName, masterSheetId: cleanMasterId }).catch(() => null),
      resolveAccountingToolAuth(clientName, cleanMasterId).catch(() => null),
    ]);
    year0Data = y0Res;
    auth = authRes;

    const cvr = clientResp.data?.valueRanges || [];
    cashJ19Raw = cvr[0]?.values?.[0]?.[9]; // Col J = index 9
    cashB21toE21 = (cvr[0]?.values?.[2] || []).slice(1, 5); // Cols B..E = idx 1..4
    vatG8toI8 = (cvr[2]?.values?.[0] || []).slice(6, 9);
    vatG22toI22 = (cvr[3]?.values?.[0] || []).slice(6, 9);
    vatScheduleGrid = cvr[4]?.values || [];

    // Read client VAT! tab monthly values (if non-formula static/evaluated or read UNFORMATTED_VALUE too)
    try {
      const vatValResp = await withRetry(() =>
        sheets.spreadsheets.values.batchGet({
          spreadsheetId: cleanClientId,
          ranges: [vatScheme === "Cash" ? "VAT!G22:I22" : "VAT!G8:I8"],
          valueRenderOption: "UNFORMATTED_VALUE",
        })
      );
      const rowVals = vatValResp.data?.valueRanges?.[0]?.values?.[0] || [];
      vatTabMonthlyNet = [0, 1, 2].map((idx) => round2(parseYear0Number(rowVals[idx])));
    } catch {
      vatTabMonthlyNet = [0, 1, 2].map((idx) => {
        const rawCell = vatScheme === "Cash" ? vatG22toI22[idx] : vatG8toI8[idx];
        return typeof rawCell === "number" ? round2(rawCell) : 0;
      });
    }
  }

  // ── 1. CORPORATION TAX ESTIMATION ──────────────────────────────────────────
  const year0EndDate = new Date(Date.UTC(startDate.getFullYear(), startDate.getMonth(), 0));
  const year0EndStr = fmtIso(year0EndDate);
  const corpTaxMonthDate = new Date(Date.UTC(startDate.getFullYear(), startDate.getMonth() + 8, 1));

  let year0Revenue = 0;
  let year0NonStaffCosts = 0;
  let year0StaffCosts = 0;
  let year0DividendsAddedBack = 0;
  let year0TaxableProfit = 0;
  const year0MonthlyRev = Array(12).fill(0);
  const year0MonthlyNonStaff = Array(12).fill(0);
  const year0MonthlyVatPnl = Array(12).fill(0);

  if (year0Data) {
    for (let m = 0; m < 12; m++) {
      const rev =
        parseYear0Number(year0Data.baseData?.revenue?.[m]) +
        parseYear0Number(year0Data.adjustments?.revenue?.[m]);
      const cosStaff = parseYear0Number(year0Data.baseData?.cosStaff?.[m]);
      const cosOther =
        parseYear0Number(year0Data.baseData?.cosOther?.[m]) +
        parseYear0Number(year0Data.adjustments?.costOfSales?.[m]);
      const nonCosStaff = parseYear0Number(year0Data.baseData?.nonCosStaff?.[m]);
      const ohOther =
        parseYear0Number(year0Data.baseData?.overheadsOther?.[m]) +
        parseYear0Number(year0Data.adjustments?.overheads?.[m]);
      const divM = parseYear0Number(year0Data.dividends?.monthly?.[m]);

      year0Revenue += rev;
      year0StaffCosts += cosStaff + nonCosStaff;
      year0NonStaffCosts += cosOther + ohOther;
      year0DividendsAddedBack += divM;
      year0MonthlyRev[m] = round2(rev);
      year0MonthlyNonStaff[m] = round2(cosOther + ohOther);
      year0MonthlyVatPnl[m] = round2((rev - (cosOther + ohOther)) * vatRate);
    }
    year0Revenue = round2(year0Revenue);
    year0StaffCosts = round2(year0StaffCosts);
    year0NonStaffCosts = round2(year0NonStaffCosts);
    year0DividendsAddedBack = round2(year0DividendsAddedBack);
    year0TaxableProfit = round2(year0Revenue - year0StaffCosts - year0NonStaffCosts);
  }

  let assocCompaniesForInit = 0;
  if (sbCtx?.clientId && isSupabaseConfigured()) {
    try {
      const sbInitCt = getSupabaseAdmin();
      const tkiInitCt = sbInitCt ? await loadTenantKeyInfo(sbInitCt ? sbCtx.clientId : "", { supabase: sbInitCt }).catch(() => null) : null;
      assocCompaniesForInit = normalizeCorpTaxConfig(tkiInitCt?.key_info_extra?.corpTaxConfig).associatedCompaniesCount || 0;
    } catch { /* default 0 */ }
  }
  const ukTieredEstimate = computeUkCorporationTaxAnnual(year0TaxableProfit, {
    associatedCompaniesCount: assocCompaniesForInit,
  });

  // ── 2. INITIAL VAT SLOTS & ACCOUNTING PULLS ────────────────────────────────
  const slotSpecs = buildInitialVatSlotSpecs(f6, startDate);
  const today = new Date();
  const todayStr = fmtIso(today);

  // Earliest Year 0 month needed across all slots, up to min(latest end, today)
  const allFromDates = slotSpecs.flatMap((s) => s.coveredMonths.map((cm) => cm.fromDateStr)).sort();
  const allHistoricalEnds = slotSpecs
    .flatMap((s) => s.coveredMonths.map((cm) => cm.toDateStr))
    .filter((dStr) => dStr <= todayStr)
    .sort();
  const txnFromStr = allFromDates[0] || "";
  const txnToStr = allHistoricalEnds[allHistoricalEnds.length - 1] || "";

  // Fetch Balance Sheet at Year 0 end (and per-quarter end if needed) + transaction VAT
  const distinctBsDates = Array.from(
    new Set([
      year0EndStr,
      ...slotSpecs.map((s) => {
        const lastHist = [...s.coveredMonths].reverse().find((cm) => cm.toDateStr <= todayStr);
        return lastHist?.toDateStr || year0EndStr;
      }),
    ])
  );

  const [bsResults, acctVatTxns, actualVatPaymentsBySlot] = await Promise.all([
    Promise.all(distinctBsDates.map((dt) => fetchAccountingBalanceSheetTaxes(auth, dt, vatScheme).catch(() => null))),
    fetchAccountingMonthlyNetVat(auth, txnFromStr, txnToStr, vatScheme).catch(() => null),
    fetchAccountingActualVatPayments(auth, slotSpecs, todayStr).catch(() => ({})),
  ]);

  const bsByDate = new Map();
  distinctBsDates.forEach((dt, i) => bsByDate.set(dt, bsResults[i]));
  const year0Bs = bsByDate.get(year0EndStr) || null;
  const bsCorpTaxBalance = round2(year0Bs?.corpTaxTotal || 0);

  const y0StartYmForState = monthKeyFromDate(new Date(startDate.getFullYear() - 1, startDate.getMonth(), 1));
  const y0EndYmForState = monthKeyFromDate(year0EndDate);
  const ctPeriodKeyForState = `${y0StartYmForState}..${y0EndYmForState}`;
  const ctBillRow = existingTaxBills.find((b) => b.tax_type === "corp_tax" && b.period_key === ctPeriodKeyForState) || null;
  const ctInitConfirmed = Boolean(
    ctBillRow ||
    (initialTaxState?.corpTax?.status === "confirmed" &&
      (!initialTaxState.corpTax.periodKey || initialTaxState.corpTax.periodKey === ctPeriodKeyForState))
  );
  const parsedJ19 = parseSavedFormulaOrValue(cashJ19Raw, -1000000);
  const ctHasRealValue = ctInitConfirmed
    ? true
    : parsedJ19.hasValue && Math.abs(parsedJ19.savedPositiveOwed || 0) > 0.01 && initialTaxState?.corpTax?.status !== "estimated";
  const ctExistingAmt = ctBillRow
    ? round2(Number(ctBillRow.actual_amount) || 0)
    : ctInitConfirmed && Number.isFinite(Number(initialTaxState?.corpTax?.amount))
      ? round2(Number(initialTaxState.corpTax.amount))
      : ctHasRealValue
        ? parsedJ19.savedPositiveOwed
        : null;
  const suggestedCorpTax = ctExistingAmt !== null
    ? ctExistingAmt
    : bsCorpTaxBalance > 0
      ? bsCorpTaxBalance
      : ukTieredEstimate.tax;

  const vatSlots = slotSpecs.map((spec, idx) => {
    const schedRowIdx = vatScheme === "Cash" ? 2 : 0; // row 32 (0) or row 34 (2)
    const vatColOffset = ["G", "H", "I", "J"].indexOf(spec.vatCol);
    const rawSchedFormula = vatScheduleGrid[schedRowIdx]?.[vatColOffset];
    const parsedSched = parseSavedFormulaOrValue(rawSchedFormula, 50000);

    const slotStartYm = spec.coveredMonths?.[0]?.monthKey || "";
    const slotEndYm = spec.coveredMonths?.[2]?.monthKey || "";
    const slotPeriodKey = slotStartYm && slotEndYm ? `${slotStartYm}..${slotEndYm}` : "";
    const vatBillRow = slotPeriodKey
      ? existingTaxBills.find((b) => b.tax_type === "vat" && b.period_key === slotPeriodKey) || null
      : null;
    const vatInitState = slotPeriodKey ? initialTaxState?.vat?.[slotPeriodKey] || null : null;
    const vatInitConfirmed = Boolean(vatBillRow || vatInitState?.status === "confirmed");

    const cashColOffset = ["B", "C", "D", "E"].indexOf(spec.cashCol);
    const rawCashCell = cashB21toE21[cashColOffset];
    const hasNonEmptyCashStatic =
      (typeof rawCashCell === "number" && !Number.isNaN(rawCashCell)) ||
      (typeof rawCashCell === "string" && rawCashCell.trim() !== "" && !rawCashCell.trim().startsWith("="));
    const parsedCashStatic = hasNonEmptyCashStatic
      ? { hasValue: true, savedPositiveOwed: round2(-parseYear0Number(rawCashCell)) }
      : { hasValue: false, savedPositiveOwed: null };

    const existingAmount = vatBillRow
      ? round2(Number(vatBillRow.actual_amount) || 0)
      : vatInitConfirmed && Number.isFinite(Number(vatInitState?.amount))
        ? round2(Number(vatInitState.amount))
        : parsedCashStatic.hasValue && Math.abs(parsedCashStatic.savedPositiveOwed || 0) > 0.01
          ? parsedCashStatic.savedPositiveOwed
          : parsedSched.hasValue && Math.abs(parsedSched.savedPositiveOwed || 0) > 0.01 && vatInitState?.status !== "estimated"
            ? parsedSched.savedPositiveOwed
            : null;

    // Quarter-end Balance Sheet VAT control balance
    const lastHist = [...spec.coveredMonths].reverse().find((cm) => cm.toDateStr <= todayStr);
    const slotBs = bsByDate.get(lastHist?.toDateStr || year0EndStr) || year0Bs;
    const bsVatControlBalance = slotBs ? round2(slotBs.vatControlTotal || 0) : null;

    // Month-by-month estimate combining accounting transactions + VAT! tab (for future FY1 months) & P&L fallback
    let txnAvailableCount = 0;
    let txnCombinedTotal = 0;
    let pnlCombinedTotal = 0;
    let pnlRevTotal = 0;
    let pnlCostTotal = 0;
    const priorFyLabel = deriveCalendarFyLabelFromEndYm(year0EndStr, "Prior FY");
    const openingFyEndDate = new Date(startDate.getFullYear(), startDate.getMonth() + 11, 1);
    const openingFyLabel = `FY${String(openingFyEndDate.getFullYear()).slice(-2)}`;
    const monthBreakdown = spec.coveredMonths.map((cm) => {
      const txnRow = acctVatTxns?.byMonth?.[cm.monthKey] || null;
      const vatTabAmt = cm.fy1Index !== null && cm.fy1Index >= 0 && cm.fy1Index <= 2 ? vatTabMonthlyNet[cm.fy1Index] : 0;
      const pnlYear0Amt = cm.year0Index !== null && cm.year0Index >= 0 && cm.year0Index < 12 ? year0MonthlyVatPnl[cm.year0Index] : 0;
      if (cm.year0Index !== null && cm.year0Index >= 0 && cm.year0Index < 12) {
        pnlRevTotal = round2(pnlRevTotal + year0MonthlyRev[cm.year0Index]);
        pnlCostTotal = round2(pnlCostTotal + year0MonthlyNonStaff[cm.year0Index]);
      }
      const fallbackAmt = cm.isYear0 ? pnlYear0Amt : vatTabAmt;

      let txnOrSheetAmt = fallbackAmt;
      let sourceLabel = cm.isYear0 ? `${priorFyLabel} P&L × VAT rate` : "Projected VAT forecast";
      if (txnRow && cm.toDateStr <= todayStr) {
        txnOrSheetAmt = txnRow.netVat;
        sourceLabel = `${acctVatTxns.source} (${txnRow.txnCount})`;
        txnAvailableCount += 1;
      } else if (!cm.isYear0 && vatTabAmt !== 0) {
        txnOrSheetAmt = vatTabAmt;
        sourceLabel = `${openingFyLabel} VAT forecast`;
      }

      txnCombinedTotal = round2(txnCombinedTotal + txnOrSheetAmt);
      pnlCombinedTotal = round2(pnlCombinedTotal + fallbackAmt);
      return {
        ...cm,
        txnNetVat: txnRow ? txnRow.netVat : null,
        vatTabAmt,
        pnlFallbackAmt: pnlYear0Amt,
        estimatedNetVat: round2(txnOrSheetAmt),
        sourceLabel,
      };
    });

    const actualPayment = actualVatPaymentsBySlot?.[spec.slotKey] || null;
    const hasTxnEstimate = Boolean(acctVatTxns && txnAvailableCount > 0);
    const defaultAmount =
      existingAmount !== null
        ? existingAmount
        : actualPayment
          ? actualPayment.amount
          : hasTxnEstimate
            ? txnCombinedTotal
            : bsVatControlBalance && bsVatControlBalance > 0
              ? bsVatControlBalance
              : pnlCombinedTotal;

    return {
      slotKey: spec.slotKey,
      slotNumber: idx + 1,
      cashCol: spec.cashCol,
      vatCol: spec.vatCol,
      f6Num: spec.f6Num,
      paymentMonthIndex: spec.paymentMonthIndex,
      paymentMonthLabel: spec.paymentMonthLabel,
      paymentMonthShort: spec.paymentMonthShort,
      periodLabel: spec.periodLabel,
      existingAmount,
      hasExistingCustomValue: existingAmount !== null,
      actualPayment,
      txnEstimate: hasTxnEstimate ? txnCombinedTotal : null,
      bsEstimate: bsVatControlBalance,
      bsAsOfDate: slotBs?.asOfDateStr || year0EndStr,
      bsMatchedAccounts: slotBs?.vatMatches || [],
      pnlEstimate: pnlCombinedTotal,
      pnlBreakdown: {
        revenue: pnlRevTotal,
        nonStaffCosts: pnlCostTotal,
      },
      recommendedAmount: round2(defaultAmount),
      monthBreakdown,
    };
  });

  return {
    clientName: clientName || "",
    currency,
    currencySymbol,
    priorFyLabel: deriveCalendarFyLabelFromEndYm(year0EndStr, "Prior FY"),
    openingFyLabel: `FY${String(new Date(startDate.getFullYear(), startDate.getMonth() + 11, 1).getFullYear()).slice(-2)}`,
    accountingTool: auth?.tool || year0Data?.accountingTool || "",
    hasAccountingConnection: Boolean(auth),
    taxPaymentMethod,
    vatScheme,
    vatRate,
    vatQuarters,
    vatMonths,
    f6,
    corpTax: {
      paymentMonthLabel: longMonthLabel(corpTaxMonthDate),
      paymentMonthShort: shortMonthLabel(corpTaxMonthDate),
      deadlineLabel: (() => {
        const dl = new Date(startDate.getFullYear(), startDate.getMonth() + 9, 1);
        return `1 ${SHORT_MONTHS[dl.getMonth()]} ${dl.getFullYear()}`;
      })(),
      existingAmount: ctExistingAmt,
      hasExistingCustomValue: ctExistingAmt !== null,
      bsProvision: year0Bs ? bsCorpTaxBalance : null,
      bsAsOfDate: year0EndStr,
      bsMatchedAccounts: year0Bs?.corpMatches || [],
      year0: {
        hasYear0PL: Boolean(year0Data?.hasYear0PL),
        revenue: year0Revenue,
        staffCosts: year0StaffCosts,
        nonStaffCosts: year0NonStaffCosts,
        dividendsAddedBack: year0DividendsAddedBack,
        taxableProfit: year0TaxableProfit,
        ukTieredEstimate,
      },
      recommendedAmount: round2(suggestedCorpTax),
    },
    vatSlots,
  };
}

/**
 * Saves confirmed Corporation Tax (Cash!J19 & Cash!J61) and initial VAT payment(s)
 * (VAT!G32:J35 & Cash!B21:E21 / Cash!B63:E63) back to the Client sheet.
 */
async function syncInitialTaxSetupToTaxBills_({
  supabase,
  clientId,
  clientName,
  startDate,
  corpTaxAmount,
  vatSlots = [],
  specByKey = new Map(),
  isTransfersMethod = false,
}) {
  if (!supabase || !clientId || !startDate) return;
  try {
    const { checkTaxBillsSchemaStatus } = await import("./taxBillsSchemaStatus.js");
    const tbSchema = await checkTaxBillsSchemaStatus(supabase);
    if (!tbSchema?.taxBillsTableReady) return;

    const y0StartDate = new Date(startDate.getFullYear() - 1, startDate.getMonth(), 1);
    const y0EndDate = new Date(startDate.getFullYear(), startDate.getMonth(), 0);
    const y0DueDate = new Date(startDate.getFullYear(), startDate.getMonth() + 8, 1);
    const y0StartYm = monthKeyFromDate(y0StartDate);
    const y0EndYm = monthKeyFromDate(y0EndDate);
    const y0DueYm = monthKeyFromDate(y0DueDate);
    const ctPeriodKey = `${y0StartYm}..${y0EndYm}`;
    const ctVal = round2(parseYear0Number(corpTaxAmount));
    const modeVal = isTransfersMethod ? "transfers_pot_only" : "standard";
    const nowIso = new Date().toISOString();
    const billPayloads = [];
    const deletePeriodTargets = [];

    if (ctVal !== 0) {
      billPayloads.push({
        client_id: clientId,
        client_name: clientName,
        tax_type: "corp_tax",
        period_key: ctPeriodKey,
        period_start_ym: y0StartYm,
        period_end_ym: y0EndYm,
        period_label: `${deriveCalendarFyLabelFromEndYm(y0EndYm, "Prior FY")} (${shortMonthLabel(y0StartDate)} – ${shortMonthLabel(y0EndDate)})`,
        default_due_ym: y0DueYm,
        actual_amount: ctVal,
        modelled_amount_snapshot: ctVal,
        cashflow_mode: modeVal,
        payment_schedule:
          modeVal === "standard"
            ? [{ id: "inst_1", payment_ym: y0DueYm, amount: ctVal, note: "" }]
            : [],
        rebalance_schedule: [],
        status: "confirmed",
        source: "Initial setup",
        reference: "",
        notes: "",
        confirmed_by: "Initial setup",
        confirmed_at: nowIso,
      });
    } else {
      deletePeriodTargets.push({ taxType: "corp_tax", periodKey: ctPeriodKey });
    }

    for (const slot of vatSlots || []) {
      const slotKey = String(slot?.slotKey || "").trim().toLowerCase();
      const authSpec = slotKey ? specByKey.get(slotKey) : null;
      if (!authSpec?.coveredMonths?.length) continue;
      const vStartYm = authSpec.coveredMonths[0].monthKey;
      const vEndYm = authSpec.coveredMonths[2].monthKey;
      const vDueYm = authSpec.paymentMonthKey;
      const vPeriodKey = `${vStartYm}..${vEndYm}`;
      const rawAmt = slot?.amount;
      if (rawAmt === "" || rawAmt === null || rawAmt === undefined) {
        deletePeriodTargets.push({ taxType: "vat", periodKey: vPeriodKey });
        continue;
      }
      const vAmt = round2(parseYear0Number(rawAmt));
      billPayloads.push({
        client_id: clientId,
        client_name: clientName,
        tax_type: "vat",
        period_key: vPeriodKey,
        period_start_ym: vStartYm,
        period_end_ym: vEndYm,
        period_label: authSpec.periodLabel || `${vStartYm} – ${vEndYm}`,
        default_due_ym: vDueYm,
        actual_amount: vAmt,
        modelled_amount_snapshot: vAmt,
        cashflow_mode: modeVal,
        payment_schedule:
          modeVal === "standard"
            ? [{ id: "inst_1", payment_ym: vDueYm, amount: vAmt, note: "" }]
            : [],
        rebalance_schedule: [],
        status: "confirmed",
        source: "Initial setup",
        reference: "",
        notes: "",
        confirmed_by: "Initial setup",
        confirmed_at: nowIso,
      });
    }

    if (deletePeriodTargets.length > 0) {
      for (const target of deletePeriodTargets) {
        const { error: delTbErr } = await supabase
          .from("pulse_tax_bills")
          .delete()
          .eq("client_id", clientId)
          .eq("tax_type", target.taxType)
          .eq("period_key", target.periodKey)
          .in("source", ["Initial setup", "Onboarding setup"]);
        if (delTbErr) {
          throw new Error(`Failed deleting cleared initial tax bill (${target.taxType}/${target.periodKey}): ${delTbErr.message}`);
        }
      }
    }

    if (billPayloads.length > 0) {
      const { error: upTbErr } = await supabase
        .from("pulse_tax_bills")
        .upsert(billPayloads, { onConflict: "client_id,tax_type,period_key" });
      if (upTbErr) {
        throw new Error(`Failed upserting initial tax bills: ${upTbErr.message}`);
      }
    }
  } catch {
    // Non-fatal: `pulse_cash_adjustments` already persisted
  }
}

export async function saveInitialTaxSetupData({
  clientName,
  masterSheetId,
  corpTaxAmount = 0,
  vatSlots = [],
}) {
  const cleanMasterId = resolveCleanId(masterSheetId);
  if (!cleanMasterId) throw new Error("Master workspace ID is required.");

  const sbCtx = await resolveSupabaseSheetContext({
    spreadsheetId: cleanMasterId,
    clientName: clientName || "",
  }).catch(() => null);
  const useDirectRel = Boolean(
    sbCtx?.clientId &&
    (sbCtx.phase9CalcMode === "pure_relational" ||
      sbCtx.gridStorageRetired ||
      isDirectRelationalWriteEnabled(sbCtx, "inputs"))
  );

  const b21Formulas = [
    '=if(KeyInfo!$B$10="Transfers",0,if(KeyInfo!$B$8="Accrual",VAT!G$32,VAT!G$34))',
    '=if(KeyInfo!$B$10="Transfers",if(KeyInfo!$B$8="Accrual",-VAT!G$8,-VAT!G$22),if(KeyInfo!$B$8="Accrual",VAT!H$32,VAT!H$34))',
    '=if(KeyInfo!$B$10="Transfers",if(KeyInfo!$B$8="Accrual",-VAT!H$8,-VAT!H$22),if(KeyInfo!$B$8="Accrual",VAT!I$32,VAT!I$34))',
    '=if(KeyInfo!$B$10="Transfers",if(KeyInfo!$B$8="Accrual",-VAT!I$8,-VAT!I$22),if(KeyInfo!$B$8="Accrual",VAT!J$32,VAT!J$34))',
  ];
  const b63Formulas = [
    '=if(KeyInfo!$B$10="Transfers",0,if(KeyInfo!$B$8="Accrual",VAT!G$33,VAT!G$35))',
    '=if(KeyInfo!$B$10="Transfers",if(KeyInfo!$B$8="Accrual",-VAT!G$15,-VAT!G$29),if(KeyInfo!$B$8="Accrual",VAT!H$33,VAT!H$35))',
    '=if(KeyInfo!$B$10="Transfers",if(KeyInfo!$B$8="Accrual",-VAT!H$15,-VAT!H$29),if(KeyInfo!$B$8="Accrual",VAT!I$33,VAT!I$35))',
    '=if(KeyInfo!$B$10="Transfers",if(KeyInfo!$B$8="Accrual",-VAT!I$15,-VAT!I$29),if(KeyInfo!$B$8="Accrual",VAT!J$33,VAT!J$35))',
  ];

  const ctSigned = round2(-parseYear0Number(corpTaxAmount));
  const validCols = new Set(["G", "H", "I", "J"]);

  if (useDirectRel && isSupabaseConfigured()) {
    const supabase = getSupabaseAdmin();
    const cleanClientId = resolveCleanId(sbCtx.clientSheetId || "") || `sb-client-${sbCtx.normalizedKey || sbCtx.clientId}`;
    const resolvedClientName = sbCtx.clientName || clientName || "";

    const [tki, schema9, { data: existingAdj }, { data: existingVatRows }] = await Promise.all([
      loadTenantKeyInfo(sbCtx.clientId),
      checkPhase9FoundationSchemaStatus({ supabase }).catch(() => null),
      supabase
        .from("pulse_cash_adjustments")
        .select("*")
        .eq("client_id", sbCtx.clientId)
        .in("sheet_row_num", [19, 21, 61, 63]),
      supabase
        .from("pulse_vat_schedules")
        .select("*")
        .eq("client_id", sbCtx.clientId)
        .in("row_index", [32, 33, 34, 35]),
    ]);
    const cashSemanticReady = Boolean(schema9?.cashSemanticFormulaReady);
    const fyCalendarForSem = tki?.bridgeFyCalendar || tki?.fyCalendar || null;

    const compileTaxCashSemanticFormula_ = (formulaStr, rowNum, colIdx) => {
      if (!cashSemanticReady) return "";
      const f = String(formulaStr || "").trim();
      if (!f.startsWith("=") || isCanonicalCashBlueprintFormula(f, rowNum) || !fyCalendarForSem) {
        return "";
      }
      const comp = compileA1FormulaToSemantic(f, {
        contextTab: "Cash",
        fyCalendar: fyCalendarForSem,
        rowIndex1: rowNum || null,
        colIndex0: Number.isInteger(Number(colIdx)) ? Number(colIdx) : null,
      });
      if (
        comp.ok &&
        comp.semanticFormula &&
        comp.semanticFormula.startsWith("=") &&
        comp.kind !== "literal" &&
        comp.kind !== "standard_template" &&
        Array.isArray(comp.unresolvedRefs) &&
        comp.unresolvedRefs.length === 0
      ) {
        return comp.semanticFormula;
      }
      return "";
    };

    const startDate = parseYear0Date(tki?.fy_start_date);
    const vatQuarters = String(tki?.vat_quarters || "Jan-Mar, Apr-Jun, Jul-Sep, Oct-Dec").trim();
    const rawF6 = parseInt(tki?.start_month_pattern?.vatPatternB, 10);
    const f6 = [1, 2, 3].includes(rawF6) ? rawF6 : (startDate ? computeVatCycleIndexF6(startDate, vatQuarters) : 1);
    const authoritativeSpecs = startDate ? buildInitialVatSlotSpecs(f6, startDate) : null;
    const specByKey = new Map((authoritativeSpecs || []).map((s) => [s.slotKey, s]));

    const fyMonths = Array.isArray(tki?.fyCalendar?.months) ? tki.fyCalendar.months : [];
    const resolveYm = (colIdx) => String(fyMonths[colIdx - 1]?.ym || `col-${colIdx}`).trim();

    const adjByCoord = new Map();
    for (const a of existingAdj || []) {
      adjByCoord.set(`${Number(a.sheet_row_num)}:${Number(a.sheet_col_idx)}`, a);
    }

    const adjToUpsert = [];
    const adjToInsert = [];
    const stageAdj = (rowNum, colIdx, defaultLineKey, { formula, rawValue, numericValue }) => {
      const ex = adjByCoord.get(`${rowNum}:${colIdx}`);
      const periodYm = resolveYm(colIdx);
      const lineKey = ex?.line_key || defaultLineKey;
      const sem = buildCashSemanticKeys_({ rowNum, colIdx, lineKey, periodYm });
      const rec = {
        client_id: sbCtx.clientId,
        client_name: resolvedClientName,
        sheet_row_num: rowNum,
        sheet_col_idx: colIdx,
        period_ym: periodYm,
        line_key: lineKey,
        section_key: rowNum >= 43 ? "secondary" : "primary",
        semantic_line_key: ex?.semantic_line_key || sem.semantic_line_key,
        formula: formula ?? "",
        ...(cashSemanticReady ? { semantic_formula: compileTaxCashSemanticFormula_(formula, rowNum, colIdx) } : {}),
        raw_value: rawValue,
        numeric_value: numericValue,
        cell_note: ex?.cell_note || "",
      };
      if (ex?.id) adjToUpsert.push({ id: ex.id, ...rec });
      else adjToInsert.push(rec);
    };

    // Guard against statementsCalc.js isCanonicalCashBlueprintFormula (,0) matching when corpTaxAmount === 0 in Standard mode,
    // while retaining the live Transfers formula (=if(KeyInfo!$B$10="Transfers",-Performance!N63,0)) in Transfers mode.
    const isTransfersMethod = String(tki?.tax_payment_method || "Standard").trim().toLowerCase() === "transfers";
    const keepTransfersFormula = isTransfersMethod && ctSigned === 0;
    stageAdj(19, 9, "Corp tax", {
      formula: ctSigned === 0 && !isTransfersMethod ? "" : `=if(KeyInfo!$B$10="Transfers",-Performance!N63,${ctSigned})`,
      rawValue: keepTransfersFormula ? null : ctSigned,
      numericValue: keepTransfersFormula ? null : ctSigned,
    });
    stageAdj(61, 9, "Corp tax incl pipeline", {
      formula: ctSigned === 0 && !isTransfersMethod ? "" : `=if(KeyInfo!$B$10="Transfers",-Performance!N58,${ctSigned})`,
      rawValue: keepTransfersFormula ? null : ctSigned,
      numericValue: keepTransfersFormula ? null : ctSigned,
    });
    for (let i = 0; i < 4; i++) {
      const colIdx = 1 + i;
      stageAdj(21, colIdx, "VAT", { formula: b21Formulas[i], rawValue: null, numericValue: null });
      stageAdj(63, colIdx, "VAT incl pipeline", { formula: b63Formulas[i], rawValue: null, numericValue: null });
    }

    if (adjToUpsert.length > 0) {
      const { error } = await supabase.from("pulse_cash_adjustments").upsert(adjToUpsert, { onConflict: "id" });
      if (error) throw new Error(`Failed updating initial tax Cash adjustments: ${error.message}`);
    }
    if (adjToInsert.length > 0) {
      const { error } = await supabase.from("pulse_cash_adjustments").insert(adjToInsert);
      if (error) throw new Error(`Failed inserting initial tax Cash adjustments: ${error.message}`);
    }

    const vatByRow = new Map((existingVatRows || []).map((r) => [Number(r.row_index), r]));
    const ensureVatRow = (rNum) => {
      if (vatByRow.has(rNum)) {
        const cur = vatByRow.get(rNum);
        const fy1 = Array.isArray(cur.fy1_months) ? [...cur.fy1_months] : Array(12).fill(0);
        const rawRow = Array.isArray(cur.raw_row) ? [...cur.raw_row] : Array(50).fill("");
        while (fy1.length < 12) fy1.push(0);
        while (rawRow.length < 50) rawRow.push("");
        return { ...cur, fy1_months: fy1, raw_row: rawRow };
      }
      const scheme = rNum === 32 || rNum === 33 ? "accrual" : "cash";
      const created = {
        client_id: sbCtx.clientId,
        client_name: resolvedClientName,
        row_index: rNum,
        scheme,
        line_label: `VAT payment schedule (row ${rNum})`,
        fy1_months: Array(12).fill(0),
        fy2_months: Array(12).fill(0),
        fy3_months: Array(12).fill(0),
        raw_row: Array(50).fill(""),
      };
      vatByRow.set(rNum, created);
      return created;
    };

    // Zero out inactive stagger columns (G:J -> fy1_months[0..3], raw_row[6..9]) before writing active slots
    for (const rNum of [32, 33, 34, 35]) {
      const vr = ensureVatRow(rNum);
      for (let colOff = 0; colOff < 4; colOff++) {
        vr.fy1_months[colOff] = 0;
        vr.raw_row[6 + colOff] = 0;
      }
      vatByRow.set(rNum, vr);
    }

    const activeSlotFormulasByCol = new Map();
    const savedVatSummary = [];
    for (const slot of vatSlots || []) {
      const slotKey = String(slot?.slotKey || "").trim().toLowerCase();
      const authSpec = slotKey ? specByKey.get(slotKey) : null;
      const vatCol = authSpec ? authSpec.vatCol : String(slot?.vatCol || "").trim().toUpperCase();
      const f6Num = authSpec ? authSpec.f6Num : Number(slot?.f6Num);
      if (!validCols.has(vatCol) || ![1, 2, 3].includes(f6Num)) continue;
      if (authoritativeSpecs && !authoritativeSpecs.some((s) => s.vatCol === vatCol && s.f6Num === f6Num)) continue;
      const colOffset = ["G", "H", "I", "J"].indexOf(vatCol);
      const vatSigned = round2(-parseYear0Number(slot.amount));
      const effVal = f6Num === f6 ? vatSigned : 0;
      for (const rNum of [32, 33, 34, 35]) {
        const vr = ensureVatRow(rNum);
        vr.fy1_months[colOffset] = effVal;
        vr.raw_row[6 + colOffset] = effVal;
        vatByRow.set(rNum, vr);
      }
      activeSlotFormulasByCol.set(vatCol, `=if(KeyInfo!$F$6=${f6Num},${vatSigned},0)`);
      savedVatSummary.push(`${authSpec?.paymentMonthShort || slot.paymentMonthShort || vatCol}: ${round2(parseYear0Number(slot.amount))}`);
    }

    {
      const vatPayload = [32, 33, 34, 35].map((rNum) => {
        const vr = vatByRow.get(rNum);
        const rowOut = {
          client_id: sbCtx.clientId,
          client_name: resolvedClientName,
          row_index: rNum,
          scheme: vr.scheme || (rNum <= 33 ? "accrual" : "cash"),
          line_label: vr.line_label || "",
          fy1_months: vr.fy1_months,
          fy2_months: vr.fy2_months || Array(12).fill(0),
          fy3_months: vr.fy3_months || Array(12).fill(0),
          fy_months_by_index: {
            ...(vr.fy_months_by_index && typeof vr.fy_months_by_index === "object" ? vr.fy_months_by_index : {}),
            0: [...vr.fy1_months],
          },
          raw_row: vr.raw_row,
        };
        if (vr.id) rowOut.id = vr.id;
        return rowOut;
      });
      const { error: vatErr } = await supabase
        .from("pulse_vat_schedules")
        .upsert(vatPayload, { onConflict: "client_id,row_index" });
      if (vatErr) throw new Error(`Failed saving initial VAT schedule: ${vatErr.message}`);
    }

    await commitDirectRelationalProjectionToEngine_(sbCtx, ["Cash", "VAT"], { deferComparisonRecompute: true });
    if (sbCtx.sheetBridgeMode === "live" && sbCtx.clientSheetId && !isVirtualSupabaseSheetId(sbCtx.clientSheetId)) {
      try {
        const { rawSheets: bridgeSheets } = getPrimaryRawGoogleClients();
        if (bridgeSheets) {
          const vatRowCells = ["G", "H", "I", "J"].map((colLetter) => activeSlotFormulasByCol.get(colLetter) ?? 0);
          await withRetry(() =>
            bridgeSheets.spreadsheets.values.update({
              spreadsheetId: sbCtx.clientSheetId,
              range: "VAT!G32:J35",
              valueInputOption: "USER_ENTERED",
              requestBody: {
                values: [vatRowCells, vatRowCells, vatRowCells, vatRowCells],
              },
            })
          );
        }
      } catch (bridgeVatErr) {
        console.warn("[taxSetupService] Live Sheet Bridge VAT!G32:J35 sync warning:", bridgeVatErr?.message || bridgeVatErr);
      }
    }
    // Best-effort: mirror initial tax estimates into `pulse_tax_bills` & mark confirmed in `initialTaxState`
    await syncInitialTaxSetupToTaxBills_({
      supabase,
      clientId: sbCtx.clientId,
      clientName: resolvedClientName,
      startDate,
      corpTaxAmount,
      vatSlots,
      specByKey,
      isTransfersMethod,
    });
    if (startDate) {
      const nowIsoState = new Date().toISOString();
      const y0StartS = monthKeyFromDate(new Date(startDate.getFullYear() - 1, startDate.getMonth(), 1));
      const y0EndS = monthKeyFromDate(new Date(startDate.getFullYear(), startDate.getMonth(), 0));
      const y0DueS = monthKeyFromDate(new Date(startDate.getFullYear(), startDate.getMonth() + 8, 1));
      const vatPatchesState = {};
      for (const slot of vatSlots || []) {
        const slotKey = String(slot?.slotKey || "").trim().toLowerCase();
        const authSpec = slotKey ? specByKey.get(slotKey) : null;
        if (!authSpec?.coveredMonths?.length) continue;
        const vPeriodKey = `${authSpec.coveredMonths[0].monthKey}..${authSpec.coveredMonths[2].monthKey}`;
        vatPatchesState[vPeriodKey] = {
          periodKey: vPeriodKey,
          dueYm: authSpec.paymentMonthKey,
          status: "confirmed",
          amount: round2(parseYear0Number(slot.amount)),
          basis: "initial_setup",
          updatedAt: nowIsoState,
        };
      }
      await persistInitialTaxState_({
        supabase,
        clientId: sbCtx.clientId,
        clientName: resolvedClientName,
        corpTaxPatch: {
          periodKey: `${y0StartS}..${y0EndS}`,
          dueYm: y0DueS,
          status: "confirmed",
          amount: round2(parseYear0Number(corpTaxAmount)),
          basis: "initial_setup",
          updatedAt: nowIsoState,
        },
        vatPatches: Object.keys(vatPatchesState).length > 0 ? vatPatchesState : null,
      }).catch(() => {});
    }
    await invalidatePmaClientCache(cleanClientId, cleanMasterId, ["cash", "views", "dashboard", "all"]).catch(() => {});
    await logPmaActivity(null, {
      clientName: resolvedClientName,
      category: "SETUP",
      action: "INITIAL_TAX_ESTIMATES_UPDATED",
      summary: `Updated initial tax estimates (Corp Tax: ${round2(parseYear0Number(corpTaxAmount))}; VAT: ${savedVatSummary.join(", ") || "none"})`,
      details: { corpTaxAmount: round2(parseYear0Number(corpTaxAmount)), vatSlots },
    }).catch(() => {});

    return {
      success: true,
      corpTaxAmount: round2(parseYear0Number(corpTaxAmount)),
      vatSlotsSaved: savedVatSummary.length,
    };
  }

  const sheets = await getSheetsClient();
  const kiResp = await withRetry(() =>
    sheets.spreadsheets.values.batchGet({
      spreadsheetId: cleanMasterId,
      ranges: ["KeyInfo!B2", "KeyInfo!B6", "KeyInfo!F6", "KeyInfo!X28", "KeyInfo!B10"],
      valueRenderOption: "UNFORMATTED_VALUE",
    })
  );
  const svr = kiResp.data?.valueRanges || [];
  const startDate = parseYear0Date(svr[0]?.values?.[0]?.[0]);
  const vatQuarters = String(svr[1]?.values?.[0]?.[0] || "Jan-Mar, Apr-Jun, Jul-Sep, Oct-Dec").trim();
  const rawF6 = parseInt(svr[2]?.values?.[0]?.[0], 10);
  const f6 = [1, 2, 3].includes(rawF6) ? rawF6 : (startDate ? computeVatCycleIndexF6(startDate, vatQuarters) : 1);
  const cleanClientId = await resolveClientSheetIdFromMaster({
    clientName,
    masterSheetId: cleanMasterId,
    rawKeyInfoX28: svr[3]?.values?.[0]?.[0] || "",
  });
  if (!cleanClientId) throw new Error("Client workspace sheet ID is not configured.");

  const authoritativeSpecs = startDate ? buildInitialVatSlotSpecs(f6, startDate) : null;
  const specByKey = new Map((authoritativeSpecs || []).map((s) => [s.slotKey, s]));

  const dataWrites = [
    {
      range: "Cash!J19",
      values: [[`=if(KeyInfo!$B$10="Transfers",-Performance!N63,${ctSigned})`]],
    },
    {
      range: "Cash!J61",
      values: [[`=if(KeyInfo!$B$10="Transfers",-Performance!N58,${ctSigned})`]],
    },
    // Ensure Cash!B21:E21 & Cash!B63:E63 cleanly point to VAT!G32:J35 (fixes B63=0 template bug and any manual overwrites)
    {
      range: "Cash!B21:E21",
      values: [b21Formulas],
    },
    {
      range: "Cash!B63:E63",
      values: [b63Formulas],
    },
  ];

  const savedVatSummary = [];
  for (const slot of vatSlots || []) {
    const slotKey = String(slot?.slotKey || "").trim().toLowerCase();
    const authSpec = slotKey ? specByKey.get(slotKey) : null;
    const vatCol = authSpec ? authSpec.vatCol : String(slot?.vatCol || "").trim().toUpperCase();
    const f6Num = authSpec ? authSpec.f6Num : Number(slot?.f6Num);
    if (!validCols.has(vatCol) || ![1, 2, 3].includes(f6Num)) continue;
    if (authoritativeSpecs && !authoritativeSpecs.some((s) => s.vatCol === vatCol && s.f6Num === f6Num)) continue;
    const vatSigned = round2(-parseYear0Number(slot.amount));
    const formula = `=if(KeyInfo!$F$6=${f6Num},${vatSigned},0)`;
    dataWrites.push({
      range: `VAT!${vatCol}32:${vatCol}35`,
      values: [[formula], [formula], [formula], [formula]],
    });
    savedVatSummary.push(`${authSpec?.paymentMonthShort || slot.paymentMonthShort || vatCol}: ${round2(parseYear0Number(slot.amount))}`);
  }

  await withRetry(() =>
    sheets.spreadsheets.values.batchUpdate({
      spreadsheetId: cleanClientId,
      requestBody: {
        valueInputOption: "USER_ENTERED",
        data: dataWrites,
      },
    })
  );

  const flushCtx = await resolveSupabaseSheetContext({
    clientName: clientName || "",
    spreadsheetId: cleanClientId || cleanMasterId,
  }).catch(() => null);
  const flushTargetClient = flushCtx?.clientName || clientName || "";
  if (flushCtx?.clientId && isSupabaseConfigured()) {
    const sbFallback = getSupabaseAdmin();
    const isTransFallback = String(svr[4]?.values?.[0]?.[0] || "").toLowerCase().includes("transfer");
    await syncInitialTaxSetupToTaxBills_({
      supabase: sbFallback,
      clientId: flushCtx.clientId,
      clientName: flushTargetClient,
      startDate,
      corpTaxAmount,
      vatSlots,
      specByKey,
      isTransfersMethod: isTransFallback,
    });
    if (startDate) {
      const nowIsoState = new Date().toISOString();
      const y0StartS = monthKeyFromDate(new Date(startDate.getFullYear() - 1, startDate.getMonth(), 1));
      const y0EndS = monthKeyFromDate(new Date(startDate.getFullYear(), startDate.getMonth(), 0));
      const y0DueS = monthKeyFromDate(new Date(startDate.getFullYear(), startDate.getMonth() + 8, 1));
      const vatPatchesState = {};
      for (const slot of vatSlots || []) {
        const slotKey = String(slot?.slotKey || "").trim().toLowerCase();
        const authSpec = slotKey ? specByKey.get(slotKey) : null;
        if (!authSpec?.coveredMonths?.length) continue;
        const vPeriodKey = `${authSpec.coveredMonths[0].monthKey}..${authSpec.coveredMonths[2].monthKey}`;
        vatPatchesState[vPeriodKey] = {
          periodKey: vPeriodKey,
          dueYm: authSpec.paymentMonthKey,
          status: "confirmed",
          amount: round2(parseYear0Number(slot.amount)),
          basis: "initial_setup",
          updatedAt: nowIsoState,
        };
      }
      await persistInitialTaxState_({
        supabase: sbFallback,
        clientId: flushCtx.clientId,
        clientName: flushTargetClient,
        corpTaxPatch: {
          periodKey: `${y0StartS}..${y0EndS}`,
          dueYm: y0DueS,
          status: "confirmed",
          amount: round2(parseYear0Number(corpTaxAmount)),
          basis: "initial_setup",
          updatedAt: nowIsoState,
        },
        vatPatches: Object.keys(vatPatchesState).length > 0 ? vatPatchesState : null,
      }).catch(() => {});
    }
  }
  if (flushTargetClient) {
    await flushImmediateAndScheduleBackgroundClientRecomputes(sheets, flushTargetClient).catch(() => {});
  }
  await invalidatePmaClientCache(cleanClientId, cleanMasterId, ["cash", "views", "dashboard", "all"]).catch(() => {});

  await logPmaActivity(sheets, {
    clientName: clientName || "",
    category: "SETUP",
    action: "INITIAL_TAX_ESTIMATES_UPDATED",
    summary: `Updated initial tax estimates (Corp Tax: ${round2(parseYear0Number(corpTaxAmount))}; VAT: ${savedVatSummary.join(", ") || "none"})`,
    details: { corpTaxAmount: round2(parseYear0Number(corpTaxAmount)), vatSlots },
  }).catch(() => {});

  return {
    success: true,
    corpTaxAmount: round2(parseYear0Number(corpTaxAmount)),
    vatSlotsSaved: savedVatSummary.length,
  };
}
