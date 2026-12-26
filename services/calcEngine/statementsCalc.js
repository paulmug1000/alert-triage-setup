/**
 * ============================================================================
 * PULSE PHASE 9A-2: PURE RELATIONAL STATEMENTS, VAT, CASH & YEAR0 ENGINE
 * ============================================================================
 * Replicates 100% verbatim Excel / Google Sheets logic for:
 *   - `Performance` (`computePerformance`)
 *   - `Dashboard` (`computeDashboard`)
 *   - `GPbyPL` (`computeGpByPl`)
 *   - `VAT` (`computeVat`) with Accrual/Cash & all 3 quarter schedules (`F6=1,2,3`)
 *   - `Cash` (`computeCash`) Primary + Secondary + Standard/Transfers tax & VAT +
 *     `pulse_cash_adjustments` numeric/arithmetic/@metric semantic overrides
 *   - `Year0Data` (`computeYear0`)
 *
 * Strictly zero 2D grid reads, zero Google Sheets API calls.
 * ============================================================================
 */

import { isWave9FormulaV2Active } from "./wave9FormulaVersion.js";
import { CASH_ROW_TO_SEMANTIC, compileA1FormulaToSemantic, evaluateSemanticFormula } from "../semanticFormulaService.js";
import {
  blanks36,
  blanksN,
  calcSignedMargin,
  colIdxForMonth36,
  evalSafeArithmeticFormula_,
  sumRange36,
  toNumOrZero,
  zeros36,
  zerosN,
} from "./outgoingsCalc.js";

if (typeof window !== "undefined") {
  throw new Error("calcEngine/statementsCalc.js is server-only and must not be imported in client code.");
}

const PROTOTYPE_KEYS = new Set(["__proto__", "constructor", "prototype"]);

function isBlankCell_(v) {
  return v === null || v === undefined || String(v).trim() === "";
}

function isNo_(v) {
  return String(v ?? "").trim().toLowerCase() === "no";
}

function normalizeN_(arr, len = 36, fill = 0) {
  const nLen = Math.max(1, len);
  const out = new Array(nLen).fill(fill);
  if (!Array.isArray(arr)) return out;
  for (let i = 0; i < Math.min(nLen, arr.length); i++) {
    out[i] = arr[i] === undefined || arr[i] === null ? fill : arr[i];
  }
  return out;
}

function resolveOptionalRowN_(arr, len = 36) {
  const out = blanksN(len);
  if (!Array.isArray(arr)) return out;
  for (let i = 0; i < Math.min(len, arr.length); i++) {
    const v = arr[i];
    out[i] = isBlankCell_(v) ? "" : toNumOrZero(v);
  }
  return out;
}

function quarterlySumsN_(arr, numQuarters = 12, blankIfInputBlank = false) {
  const out = new Array(numQuarters).fill("");
  for (let q = 0; q < numQuarters; q++) {
    const s = q * 3;
    const vals = [arr[s], arr[s + 1], arr[s + 2]];
    if (blankIfInputBlank && vals.every(isBlankCell_)) {
      out[q] = "";
    } else {
      out[q] = toNumOrZero(vals[0]) + toNumOrZero(vals[1]) + toNumOrZero(vals[2]);
    }
  }
  return out;
}

// ============================================================================
// 1. PERFORMANCE (`Performance` tab, R1..R83 + FY Totals)
// ============================================================================

export function computePerformance({
  calcsRollups = [],
  nbToFindResult = null,
  outgoingsResult = null,
  tenantKeyInfo = /** @type {Record<string, any>} */ ({}),
  fyCalendar = undefined,
  perfMeta = /** @type {Record<string, any>} */ ({}),
} = {}) {
  const months = fyCalendar?.months || [];
  const totalMonths = months.length || 36;
  const fyCount = Math.max(1, Math.floor(totalMonths / 12));
  const isIncome = String(tenantKeyInfo.revenue_or_income_mode || "Revenue").trim().toLowerCase() === "income";
  const isContrDC = String(tenantKeyInfo.direct_costs_mode || "Contractors").trim().toLowerCase() === "contractors";
  const useGpNo = isNo_(tenantKeyInfo.use_gross_profit_method);
  const v91 = isWave9FormulaV2Active(tenantKeyInfo);

  const actualMonthFlags = normalizeN_(perfMeta.actualMonthFlags, totalMonths, /** @type {any} */ ("Forecast"));
  const manual = perfMeta.manualRows || {};
  const r8 = resolveOptionalRowN_(manual.R8, totalMonths);
  const r9 = resolveOptionalRowN_(manual.R9, totalMonths);
  const r16 = resolveOptionalRowN_(manual.R16, totalMonths);
  const r17 = resolveOptionalRowN_(manual.R17, totalMonths);
  const r24 = resolveOptionalRowN_(manual.R24, totalMonths);
  const r25 = resolveOptionalRowN_(manual.R25, totalMonths);
  const r32 = resolveOptionalRowN_(manual.R32, totalMonths);
  const r42 = resolveOptionalRowN_(manual.R42, totalMonths);

  const buildTaxRates = (arr, fallback) => {
    const src = Array.isArray(arr) ? arr : [];
    const lastDefined = src.length > 0 ? toNumOrZero(src[src.length - 1] ?? fallback) : fallback;
    return Array.from({ length: fyCount }, (_, fy) =>
      fy < src.length ? toNumOrZero(src[fy] ?? fallback) : lastDefined
    );
  };
  const taxRateCashByFy = buildTaxRates(perfMeta.taxRateCashByFy, 0.2);
  const taxRateDisplayByFy = buildTaxRates(perfMeta.taxRateDisplayByFy, 0.19);

  const rows = {
    R2: actualMonthFlags,
    R5: zerosN(totalMonths), R6: zerosN(totalMonths), R7: zerosN(totalMonths), R8: r8, R9: r9, R10: blanksN(totalMonths),
    R13: zerosN(totalMonths), R14: zerosN(totalMonths), R15: zerosN(totalMonths), R16: r16, R17: r17, R18: zerosN(totalMonths),
    R21: blanksN(totalMonths), R22: blanksN(totalMonths), R23: blanksN(totalMonths), R24: r24, R25: r25, R26: zerosN(totalMonths),
    R29: blanksN(totalMonths), R30: blanksN(totalMonths), R31: blanksN(totalMonths), R32: r32, R33: blanksN(totalMonths), R35: blanksN(totalMonths), R37: blanksN(totalMonths),
    R40: zerosN(totalMonths), R41: zerosN(totalMonths), R42: r42, R43: zerosN(totalMonths), R45: blanksN(totalMonths), R47: zerosN(totalMonths), R49: blanksN(totalMonths), R51: blanksN(totalMonths),
    R55: zerosN(totalMonths), R57: zerosN(totalMonths), R58: zerosN(totalMonths), R60: zerosN(totalMonths), R63: zerosN(totalMonths),
    R72: zerosN(totalMonths), R74: zerosN(totalMonths), R75: zerosN(totalMonths), R77: zerosN(totalMonths), R78: blanksN(totalMonths), R80: zerosN(totalMonths), R81: blanksN(totalMonths), R83: blanksN(totalMonths),
  };

  for (let m = 0; m < totalMonths; m++) {
    const fy = Math.floor(m / 12);
    const c = calcsRollups[m] || {};
    const nb18 = toNumOrZero(nbToFindResult?.R18?.[m]);
    const nb23 = toNumOrZero(nbToFindResult?.R23?.[m]);

    const v5 = toNumOrZero(c.confirmed_revenue);
    const v6 = toNumOrZero(c.pipeline_revenue);
    const v7 = nb18;
    const v10 = isIncome ? v5 + v6 + v7 + toNumOrZero(r8[m]) + toNumOrZero(r9[m]) : "";

    const v13 = toNumOrZero(c.confirmed_direct_costs);
    const v14 = toNumOrZero(c.pipeline_direct_costs);
    const v15 = nb23;
    const v18 = v13 + v14 + v15 + toNumOrZero(r16[m]) + toNumOrZero(r17[m]);

    const v21 = isIncome ? v5 - v13 : "";
    const v22 = isIncome ? v6 - v14 : "";
    const v23 = isIncome ? v7 - v15 : "";
    const v26 = isIncome
      ? toNumOrZero(v21) + toNumOrZero(v22) + toNumOrZero(v23) + toNumOrZero(r24[m]) + toNumOrZero(r25[m])
      : v5 + v6 + v7 + toNumOrZero(r8[m]) + toNumOrZero(r9[m]);

    const outg118 = toNumOrZero(outgoingsResult?.R118?.[m]);
    const outg122 = toNumOrZero(outgoingsResult?.R122?.[m]);
    const outg123 = toNumOrZero(outgoingsResult?.R123?.[m]);
    const outg227 = toNumOrZero(outgoingsResult?.R227?.[m]);
    const outg228 = toNumOrZero(outgoingsResult?.R228?.[m]);

    const v29 = useGpNo ? "" : outg122;
    const v30 = useGpNo ? "" : (isIncome || isContrDC ? outg227 : v18);
    const v31 = useGpNo ? "" : (isIncome || isContrDC ? "" : outg227);
    const v33 = useGpNo ? "" : toNumOrZero(v29) + toNumOrZero(v30) + toNumOrZero(v31) + toNumOrZero(r32[m]);
    const v35 = useGpNo ? "" : v26 - /** @type {number} */ (v33);
    const v37 = useGpNo ? "" : v26 === 0 ? "" : /** @type {number} */ (v35) / v26;

    const v40 = useGpNo ? outg122 : outg123;
    const v41 = useGpNo ? (isIncome || isContrDC ? outg227 : outg227 + v18) : outg228;
    const v43 = v40 + v41 + toNumOrZero(r42[m]);
    const v45 = useGpNo ? "" : v26 === 0 ? "" : v43 / v26;
    const v47 = useGpNo ? v26 - v43 : /** @type {number} */ (v35) - v43;
    const v49 = calcSignedMargin(v47, v26, true);
    const v51 = v26 === 0 ? "" : useGpNo ? v40 / v26 : (toNumOrZero(v29) + v40) / v26;

    const rate55 = taxRateCashByFy[fy] ?? 0.2;
    const v57 = v47 + outg118;
    const v58 = v57 * rate55;
    const v60 = v47 - v58;
    const v63 = (v57 - (isIncome ? toNumOrZero(v22) : v6 - v14)) * rate55;

    const rate72 = taxRateDisplayByFy[fy] ?? 0.19;
    const v74 = v47 + outg118;
    const v75 = v74 * rate72;
    const v77 = v74 - v75;
    const v78 = calcSignedMargin(v77, v26, true);
    const v80 = v47 - v75;
    const v81 = calcSignedMargin(v80, v26, true);
    const v83 = calcSignedMargin(v74, v26, true);

    rows.R5[m] = v5; rows.R6[m] = v6; rows.R7[m] = v7; rows.R10[m] = v10;
    rows.R13[m] = v13; rows.R14[m] = v14; rows.R15[m] = v15; rows.R18[m] = v18;
    rows.R21[m] = v21; rows.R22[m] = v22; rows.R23[m] = v23; rows.R26[m] = v26;
    rows.R29[m] = v29; rows.R30[m] = v30; rows.R31[m] = v31; rows.R33[m] = v33; rows.R35[m] = v35; rows.R37[m] = v37;
    rows.R40[m] = v40; rows.R41[m] = v41; rows.R43[m] = v43; rows.R45[m] = v45; rows.R47[m] = v47; rows.R49[m] = v49; rows.R51[m] = v51;
    rows.R55[m] = m % 12 === 0 ? rate55 : ""; rows.R57[m] = v57; rows.R58[m] = v58; rows.R60[m] = v60; rows.R63[m] = v63;
    rows.R72[m] = m % 12 === 0 ? rate72 : ""; rows.R74[m] = v74; rows.R75[m] = v75; rows.R77[m] = v77; rows.R78[m] = v78; rows.R80[m] = v80; rows.R81[m] = v81; rows.R83[m] = v83;
  }

  const fyTotals = Array.from({ length: fyCount }, (_, fy) => {
    const s = fy * 12;
    const e = s + 12;
    const T5 = sumRange36(rows.R5, s, e);
    const T6 = sumRange36(rows.R6, s, e);
    const T7 = sumRange36(rows.R7, s, e);
    const T8 = sumRange36(rows.R8, s, e);
    const T9 = sumRange36(rows.R9, s, e);
    const T10 = isIncome ? sumRange36(rows.R10, s, e) : "";
    const T13 = sumRange36(rows.R13, s, e);
    const T14 = sumRange36(rows.R14, s, e);
    const T15 = sumRange36(rows.R15, s, e);
    const T16 = sumRange36(rows.R16, s, e);
    const T17 = sumRange36(rows.R17, s, e);
    const T18 = sumRange36(rows.R18, s, e);
    const T21 = isIncome ? sumRange36(rows.R21, s, e) : "";
    const T22 = isIncome ? sumRange36(rows.R22, s, e) : "";
    const T23 = isIncome ? sumRange36(rows.R23, s, e) : "";
    const T24 = sumRange36(rows.R24, s, e);
    const T25 = sumRange36(rows.R25, s, e);
    const T26 = sumRange36(rows.R26, s, e);
    const T29 = useGpNo ? "" : sumRange36(rows.R29, s, e);
    const T30 = useGpNo ? "" : sumRange36(rows.R30, s, e);
    const T31 = useGpNo ? "" : sumRange36(rows.R31, s, e);
    const T32 = sumRange36(rows.R32, s, e);
    const T33 = useGpNo ? "" : sumRange36(rows.R33, s, e);
    const T35 = useGpNo ? "" : sumRange36(rows.R35, s, e);
    const T37 = useGpNo ? "" : T26 === 0 ? "" : /** @type {number} */ (T35) / T26;
    const T40 = sumRange36(rows.R40, s, e);
    const T41 = sumRange36(rows.R41, s, e);
    const T42 = sumRange36(rows.R42, s, e);
    const T43 = sumRange36(rows.R43, s, e);
    const T45 = useGpNo ? "" : T26 === 0 ? "" : T43 / T26;
    const T47 = sumRange36(rows.R47, s, e);
    const T49 = calcSignedMargin(T47, T26, true);
    const T51 = T26 === 0 ? "" : useGpNo ? T40 / T26 : (toNumOrZero(T29) + T40) / T26;

    const T57 = sumRange36(rows.R57, s, e);
    const T58 = sumRange36(rows.R58, s, e);
    const T60 = sumRange36(rows.R60, s, e);
    const T63 = sumRange36(rows.R63, s, e);
    const assocCount = Math.max(
      0,
      Math.min(50, Math.floor(Number(tenantKeyInfo?.key_info_extra?.corpTaxConfig?.associatedCompaniesCount) || 0))
    );
    const ctDiv = 1 + assocCount;
    const ctLower = 50000 / ctDiv;
    const ctUpper = 250000 / ctDiv;
    // UK marginal corporate tax relief (v9.1: associated-company limits & loss floor at 0; v9.0: verbatim legacy)
    const T66 = v91
      ? T57 <= 0
        ? 0
        : T57 >= ctUpper
          ? T57 * 0.25
          : T57 <= ctLower
            ? T57 * 0.19
            : T57 * 0.25 - ((ctUpper - T57) * 3) / 200
      : T57 >= 250000
        ? T57 * 0.25
        : T57 <= 50000
          ? T57 * 0.19
          : T57 * 0.25 - ((250000 - T57) * 3) / 200;
    const T67 = T58 - T66;

    const T74 = sumRange36(rows.R74, s, e);
    const T75 = sumRange36(rows.R75, s, e);
    const T77 = sumRange36(rows.R77, s, e);
    const T78 = calcSignedMargin(T77, T26, true);
    const T80 = sumRange36(rows.R80, s, e);
    const T81 = calcSignedMargin(T80, T26, true);
    const T83 = calcSignedMargin(T74, T26, true);

    return {
      R5: T5, R6: T6, R7: T7, R8: T8, R9: T9, R10: T10,
      R13: T13, R14: T14, R15: T15, R16: T16, R17: T17, R18: T18,
      R21: T21, R22: T22, R23: T23, R24: T24, R25: T25, R26: T26,
      R29: T29, R30: T30, R31: T31, R32: T32, R33: T33, R35: T35, R37: T37,
      R40: T40, R41: T41, R42: T42, R43: T43, R45: T45, R47: T47, R49: T49, R51: T51,
      R57: T57, R58: T58, R60: T60, R63: T63, R66: T66, R67: T67,
      R74: T74, R75: T75, R77: T77, R78: T78, R80: T80, R81: T81, R83: T83,
    };
  });

  return { rows, fyTotals };
}

// ============================================================================
// 2. DASHBOARD (`Dashboard` tab, R1..R213)
// ============================================================================

function computeScenarioBlock_({
  scenarioIdx,
  meta,
  baseDashRows,
  outgoingsResult,
  tenantKeyInfo,
  a112,
  profitSharePct,
  profitShareNone,
  useGpNo,
  isIncome,
  isContrDC,
  totalMonths = 36,
  row170ForPsRef = null, // Scenarios 2 & 3 reference Scenario 1's R170 for profit share! (Verbatim blueprint lines 280 & 295)
}) {
  const s = meta || {};
  const v91 = isWave9FormulaV2Active(tenantKeyInfo);
  const fyCount = Math.max(1, Math.floor(totalMonths / 12));
  const pipelOn = new Array(fyCount).fill(true).map((_, fy) => {
    const raw = String(s.pipelToggleByFy?.[fy] ?? "Pipel on").trim().toLowerCase();
    return raw !== "pipel off";
  });
  const nbOn = new Array(fyCount).fill(true).map((_, fy) => {
    const raw = String(s.nbToggleByFy?.[fy] ?? "NB on").trim().toLowerCase();
    return raw !== "nb off";
  });
  const revDelta = normalizeN_(s.revDelta, totalMonths, 0);
  const ohDelta = normalizeN_(s.ohDelta, totalMonths, 0);
  const salDelDelta = normalizeN_(s.salDelDelta, totalMonths, 0);
  const salNonDelDelta = normalizeN_(s.salNonDelDelta, totalMonths, 0);

  const adjRev = zerosN(totalMonths);
  const adjCos = zerosN(totalMonths);
  const adjGp = blanksN(totalMonths);
  const adjGpm = blanksN(totalMonths);
  const adjOp = zerosN(totalMonths);
  const adjOpm = blanksN(totalMonths);
  const adjPrePsOp = zerosN(totalMonths);
  const adjPsTot = profitShareNone ? blanksN(totalMonths) : zerosN(totalMonths);
  const adjPsDel = blanksN(totalMonths);
  const adjMakingUpCos = zerosN(totalMonths);

  // Compute direct sumproduct inputs on Outgoings R12..R110 * E12..E110 * F12..F110
  for (let m = 0; m < totalMonths; m++) {
    const fy = Math.floor(m / 12);
    const pOn = pipelOn[fy];
    const nOn = nbOn[fy];
    const g4 = toNumOrZero(baseDashRows.R4[m]);
    const g5 = toNumOrZero(baseDashRows.R5[m]);
    const g6 = toNumOrZero(baseDashRows.R6[m]);
    const g9 = toNumOrZero(baseDashRows.R9[m]);
    const g13 = toNumOrZero(baseDashRows.R13[m]);
    const g14 = toNumOrZero(baseDashRows.R14[m]);
    const g24 = toNumOrZero(baseDashRows.R24[m]);
    const g26 = toNumOrZero(baseDashRows.R26[m]);
    const dRev = toNumOrZero(revDelta[m]);
    const dOh = toNumOrZero(ohDelta[m]);
    const dSalDel = toNumOrZero(salDelDelta[m]);
    const dSalNon = toNumOrZero(salNonDelDelta[m]);

    const rRev = pOn && nOn ? g9 + dRev : pOn && !nOn ? g4 + g5 : !pOn && nOn ? g4 + g6 : g4;
    adjRev[m] = rRev;

    const out6 = toNumOrZero(outgoingsResult.R6[m]);
    const out7 = toNumOrZero(outgoingsResult.R7[m]);
    const out118 = toNumOrZero(outgoingsResult.R118[m]);
    const out120 = toNumOrZero(outgoingsResult.R120[m]);
    const g12Perf = toNumOrZero(baseDashRows.R12?.[m]);
    const g23Perf = toNumOrZero(baseDashRows.R23?.[m]);
    // Sum of R12..R110 on Outgoings (excl R111 making up CoS)
    let cDel = 0;
    let cSumAll = 0;
    const rcList = outgoingsResult.contr12_111ForCash || [];
    for (let i = 0; i < rcList.length - 1; i++) {
      const rc = rcList[i];
      const v = rc.vals[m];
      cSumAll += v;
      cDel += v * toNumOrZero(rc.item?.delivery_pct ?? 1) * toNumOrZero(rc.colF);
    }

    // Solve R172/R173 (or R192/R193, R212/R213)
    const salTot = out6 + out7;
    let rMuCos = 0;
    let rPsTot = 0;
    /** @type {number | string} */
    let rPsDel = 0;
    /** @type {number | string} */
    let rPrePs = 0;

    for (let iter = 0; iter < 40; iter++) {
      rPrePs = s.legacyStaffRatioRow
        ? rRev === 0
          ? ""
          : useGpNo
            ? (g23Perf + dSalDel) / rRev
            : (g12Perf + g23Perf + dSalDel + dSalNon) / rRev
        : rRev - dOh - dSalDel - dSalNon - g13 - g14 - g24 - out6 - out7 - cSumAll - out118 - rMuCos;
      const psBase = scenarioIdx === 1 || !row170ForPsRef ? toNumOrZero(rPrePs) : toNumOrZero(row170ForPsRef[m]);
      rPsTot = profitShareNone ? 0 : psBase * profitSharePct;
      rPsDel = salTot === 0 ? "" : rPsTot * (out6 / salTot);
      const rawMu = v91 && useGpNo ? 0 : rRev * a112 - g13 - g14 - dSalDel - out6 - toNumOrZero(rPsDel) - cDel - out120;
      const nextMu = rawMu < 0 ? 0 : rawMu;
      if (Math.abs(nextMu - rMuCos) < 1e-10) {
        rMuCos = nextMu;
        rPrePs = s.legacyStaffRatioRow
          ? rRev === 0
            ? ""
            : useGpNo
              ? (g23Perf + dSalDel) / rRev
              : (g12Perf + g23Perf + dSalDel + dSalNon) / rRev
          : rRev - dOh - dSalDel - dSalNon - g13 - g14 - g24 - out6 - out7 - cSumAll - out118 - rMuCos;
        const psBase2 = scenarioIdx === 1 || !row170ForPsRef ? toNumOrZero(rPrePs) : toNumOrZero(row170ForPsRef[m]);
        rPsTot = profitShareNone ? 0 : psBase2 * profitSharePct;
        rPsDel = salTot === 0 ? "" : rPsTot * (out6 / salTot);
        break;
      }
      rMuCos = nextMu;
    }

    const rCos = g13 + g14 + dSalDel + out6 + cDel + out120 + toNumOrZero(rPsDel) + rMuCos;
    const rGp = useGpNo ? "" : rRev - rCos;
    const rGpm = useGpNo ? "" : calcSignedMargin(rGp, rRev, true);
    const baseMuCos = toNumOrZero(outgoingsResult?.R111?.[m]);
    const basePsTot = toNumOrZero(outgoingsResult?.R234?.[m]);
    const rOp = useGpNo
      ? v91
        ? rRev - g26 - dOh - dSalDel - dSalNon - (rMuCos - baseMuCos) - (rPsTot - basePsTot)
        : rRev - g26 - dOh - dSalDel
      : toNumOrZero(rGp) - g26 - dOh - dSalNon;
    const rOpm = calcSignedMargin(rOp, rRev, true);

    adjCos[m] = rCos;
    adjGp[m] = rGp;
    adjGpm[m] = rGpm;
    adjOp[m] = rOp;
    adjOpm[m] = rOpm;
    adjPrePsOp[m] = rPrePs;
    adjPsTot[m] = profitShareNone ? "" : rPsTot;
    adjPsDel[m] = rPsDel;
    adjMakingUpCos[m] = rMuCos;
  }

  return { adjRev, adjCos, adjGp, adjGpm, adjOp, adjOpm, adjPrePsOp, adjPsTot, adjPsDel, adjMakingUpCos };
}

function resolveActiveProductLineCodes_(tenantKeyInfo = {}, calcsRollups = [], gpByPlMeta = null) {
  const configured = Array.isArray(tenantKeyInfo?.product_lines) ? tenantKeyInfo.product_lines : [];
  let maxN = Math.max(4, configured.filter((s) => String(s || "").trim() !== "").length);
  const scanPlKeys = (obj) => {
    if (!obj || typeof obj !== "object") return;
    for (const k of Object.keys(obj)) {
      const m = /^PL([1-9]\d*)$/i.exec(String(k || ""));
      if (m) maxN = Math.max(maxN, Number(m[1]));
    }
  };
  for (const c of calcsRollups || []) {
    if (!c?.plBreakdowns) continue;
    scanPlKeys(c.plBreakdowns.confirmed);
    scanPlKeys(c.plBreakdowns.pipeline);
    break;
  }
  if (gpByPlMeta?.allocByPl) scanPlKeys(gpByPlMeta.allocByPl);
  const codes = [];
  const labelsByPl = {};
  for (let i = 1; i <= maxN; i++) {
    const code = `PL${i}`;
    codes.push(code);
    const rawLbl = String(configured[i - 1] || "").trim();
    labelsByPl[code] = rawLbl ? (/^PL\d+\s*-/i.test(rawLbl) ? rawLbl : `${code} - ${rawLbl}`) : code;
  }
  return { codes, labelsByPl };
}

export function computeDashboard({
  performanceResult = undefined,
  calcsRollups = [],
  outgoingsResult = undefined,
  tenantKeyInfo = /** @type {Record<string, any>} */ ({}),
  dashboardMeta = /** @type {Record<string, any>} */ ({}),
} = {}) {
  const isIncome = String(tenantKeyInfo.revenue_or_income_mode || "Revenue").trim().toLowerCase() === "income";
  const isContrDC = String(tenantKeyInfo.direct_costs_mode || "Contractors").trim().toLowerCase() === "contractors";
  const useGpNo = isNo_(tenantKeyInfo.use_gross_profit_method);
  const profitSharePct = toNumOrZero(tenantKeyInfo.profit_share_pct);
  const profitShareNone = String(tenantKeyInfo.profit_share_accrual || "None").trim().toLowerCase() === "none";
  const a112 = toNumOrZero(dashboardMeta.a112 ?? 0);

  const pRows = performanceResult?.rows || {};
  const totalMonths = pRows.R26?.length || calcsRollups.length || 36;
  const fyCount = Math.max(1, Math.floor(totalMonths / 12));
  const numQuarters = fyCount * 4;
  const target88 = normalizeN_(dashboardMeta.targetRow88, totalMonths, 0);

  const rows = {
    R2: pRows.R2 || blanksN(totalMonths),
    R4: isIncome ? pRows.R21 : pRows.R5,
    R5: isIncome ? pRows.R22 : pRows.R6,
    R6: isIncome ? pRows.R23 : pRows.R7,
    R9: pRows.R26,
    R12: pRows.R29,
    R13: pRows.R30,
    R14: pRows.R31,
    R16: pRows.R33,
    R18: pRows.R35,
    R20: pRows.R37,
    R23: pRows.R40,
    R24: pRows.R41,
    R26: pRows.R43,
    R28: pRows.R45,
    R30: pRows.R47,
    R32: pRows.R49,
    R34: pRows.R51,
    R37: zerosN(totalMonths), R38: zerosN(totalMonths), R39: zerosN(totalMonths), R40: zerosN(totalMonths), R42: blanksN(totalMonths),
    R44: zerosN(totalMonths), R45: zerosN(totalMonths), R46: blanksN(totalMonths), R47: zerosN(totalMonths), R48: blanksN(totalMonths),
    R50: pRows.R74, R52: pRows.R83, R54: pRows.R77,
    R88: target88, R89: pRows.R26, R90: zerosN(totalMonths),
    R98: zerosN(totalMonths),
    R106: zerosN(totalMonths), R107: zerosN(totalMonths), R108: zerosN(totalMonths), R109: blanksN(totalMonths),
    R111: zerosN(totalMonths), R112: zerosN(totalMonths), R113: zerosN(totalMonths), R114: blanksN(totalMonths),
    R119: zerosN(totalMonths), R120: zerosN(totalMonths), R121: zerosN(totalMonths), R122: zerosN(totalMonths), R123: zerosN(totalMonths), R124: blanksN(totalMonths),
    R127: zerosN(totalMonths), R128: zerosN(totalMonths), R129: zerosN(totalMonths), R130: zerosN(totalMonths), R131: zerosN(totalMonths), R132: blanksN(totalMonths),
    R135: zerosN(totalMonths), R136: zerosN(totalMonths), R137: zerosN(totalMonths), R138: zerosN(totalMonths), R139: zerosN(totalMonths), R140: blanksN(totalMonths),
    R143: zerosN(totalMonths), R144: zerosN(totalMonths), R145: zerosN(totalMonths), R146: zerosN(totalMonths), R147: zerosN(totalMonths), R148: blanksN(totalMonths),
  };

  for (let m = 0; m < totalMonths; m++) {
    const c = calcsRollups[m] || {};
    const v9 = toNumOrZero(rows.R9[m]);
    const v16 = toNumOrZero(rows.R16[m]);
    const v26 = toNumOrZero(rows.R26[m]);
    const v30 = toNumOrZero(rows.R30[m]);
    const v37 = toNumOrZero(outgoingsResult?.R273?.[m]);
    const v38 = toNumOrZero(outgoingsResult?.R293?.[m]);
    const v39 = toNumOrZero(pRows.R75?.[m]);
    const v40 = v30 + v37 - v38 - v39;

    rows.R37[m] = v37;
    rows.R38[m] = v38;
    rows.R39[m] = v39;
    rows.R40[m] = v40;
    rows.R42[m] = calcSignedMargin(v40, v9, true);

    const v44 = toNumOrZero(rows.R4[m]);
    const v45 = v44 - v16;
    const v47 = v45 - v26;
    rows.R44[m] = v44;
    rows.R45[m] = v45;
    // Verbatim `=iferror(G45/G44)*IF(AND(G45<0,G44<0),-1,1)` (blank "" * 1 coerces to 0 when v44 === 0)
    rows.R46[m] = v44 === 0 ? 0 : calcSignedMargin(v45, v44, false);
    rows.R47[m] = v47;
    rows.R48[m] = v44 === 0 ? 0 : calcSignedMargin(v47, v44, false);

    rows.R90[m] = v9 - toNumOrZero(target88[m]);
    rows.R98[m] = toNumOrZero(c.confirmed_income_booked);

    // Retainer vs Project (`R106..R114`)
    const r106 = isIncome ? toNumOrZero(c.confirmed_retainer_income) : toNumOrZero(c.confirmed_retainer_revenue);
    const r107 = isIncome ? toNumOrZero(c.pipeline_retainer_income) : toNumOrZero(c.pipeline_retainer_revenue);
    const r108 = r106 + r107;
    const r111 = isIncome ? toNumOrZero(c.confirmed_project_income) : toNumOrZero(c.confirmed_project_revenue);
    const r112 = isIncome ? toNumOrZero(c.pipeline_project_income) : toNumOrZero(c.pipeline_project_revenue);
    const r113 = r111 + r112;
    const rpTot = r108 + r113;

    rows.R106[m] = r106; rows.R107[m] = r107; rows.R108[m] = r108;
    rows.R109[m] = rpTot === 0 ? "" : r108 / rpTot;
    rows.R111[m] = r111; rows.R112[m] = r112; rows.R113[m] = r113;
    rows.R114[m] = rpTot === 0 ? "" : r113 / rpTot;

    // Product Lines PL1..PL4 (`R119..R148`)
    const pls = ["PL1", "PL2", "PL3", "PL4"];
    const plStarts = [119, 127, 135, 143];
    let plGrand = 0;
    const plTotals = [0, 0, 0, 0];
    for (let idx = 0; idx < 4; idx++) {
      const pl = pls[idx];
      const baseR = plStarts[idx];
      const cfPl = c.plBreakdowns?.confirmed?.[pl] || {};
      const ppPl = c.plBreakdowns?.pipeline?.[pl] || {};
      const retConf = isIncome ? toNumOrZero(cfPl.retainerIncome) : toNumOrZero(cfPl.retainerRevenue);
      const retPipe = isIncome ? toNumOrZero(ppPl.retainerIncome) : toNumOrZero(ppPl.retainerRevenue);
      const projConf = isIncome ? toNumOrZero(cfPl.projectIncome) : toNumOrZero(cfPl.projectRevenue);
      const projPipe = isIncome ? toNumOrZero(ppPl.projectIncome) : toNumOrZero(ppPl.projectRevenue);
      const tot = retConf + retPipe + projConf + projPipe;
      rows[`R${baseR}`][m] = retConf;
      rows[`R${baseR + 1}`][m] = retPipe;
      rows[`R${baseR + 2}`][m] = projConf;
      rows[`R${baseR + 3}`][m] = projPipe;
      rows[`R${baseR + 4}`][m] = tot;
      plTotals[idx] = tot;
      plGrand += tot;
    }
    for (let idx = 0; idx < 4; idx++) {
      const pctRow = plStarts[idx] + 5;
      rows[`R${pctRow}`][m] = plGrand === 0 ? "" : plTotals[idx] / plGrand;
    }
  }

  // Continuous unlimited Product Line breakdowns (PL1..PLN) for Portal & pure-relational time-series
  const { codes: allPlCodes, labelsByPl: dashPlLabels } = resolveActiveProductLineCodes_(tenantKeyInfo, calcsRollups);
  const dashPlMonthly = {};
  for (const pl of allPlCodes) {
    dashPlMonthly[pl] = {
      confirmedRetainer: zerosN(totalMonths),
      pipelineRetainer: zerosN(totalMonths),
      confirmedProject: zerosN(totalMonths),
      pipelineProject: zerosN(totalMonths),
      totalSales: zerosN(totalMonths),
      sharePct: blanksN(totalMonths),
    };
  }
  for (let m = 0; m < totalMonths; m++) {
    const c = calcsRollups[m] || {};
    let grandAll = 0;
    const totByPl = {};
    for (const pl of allPlCodes) {
      const cfPl = c.plBreakdowns?.confirmed?.[pl] || {};
      const ppPl = c.plBreakdowns?.pipeline?.[pl] || {};
      const retConf = isIncome ? toNumOrZero(cfPl.retainerIncome) : toNumOrZero(cfPl.retainerRevenue);
      const retPipe = isIncome ? toNumOrZero(ppPl.retainerIncome) : toNumOrZero(ppPl.retainerRevenue);
      const projConf = isIncome ? toNumOrZero(cfPl.projectIncome) : toNumOrZero(cfPl.projectRevenue);
      const projPipe = isIncome ? toNumOrZero(ppPl.projectIncome) : toNumOrZero(ppPl.projectRevenue);
      const tot = retConf + retPipe + projConf + projPipe;
      dashPlMonthly[pl].confirmedRetainer[m] = retConf;
      dashPlMonthly[pl].pipelineRetainer[m] = retPipe;
      dashPlMonthly[pl].confirmedProject[m] = projConf;
      dashPlMonthly[pl].pipelineProject[m] = projPipe;
      dashPlMonthly[pl].totalSales[m] = tot;
      totByPl[pl] = tot;
      grandAll += tot;
    }
    for (const pl of allPlCodes) {
      dashPlMonthly[pl].sharePct[m] = grandAll === 0 ? "" : totByPl[pl] / grandAll;
    }
  }

  // Quarterly Dashboard summaries (`R63, R65, R67, R69, R71, R73, R75` and `R93, R94, R95`)
  const q63 = quarterlySumsN_(rows.R9, numQuarters);
  const q65 = quarterlySumsN_(rows.R16, numQuarters);
  const q67 = quarterlySumsN_(rows.R18, numQuarters);
  const q69 = q63.map((rev, i) => (useGpNo ? "" : rev === 0 ? "" : toNumOrZero(q67[i]) / rev));
  const q71 = quarterlySumsN_(rows.R26, numQuarters);
  const q73 = quarterlySumsN_(rows.R30, numQuarters);
  const q75 = q73.map((op, i) => calcSignedMargin(toNumOrZero(op), toNumOrZero(q63[i]), true));
  const q93 = quarterlySumsN_(rows.R88, numQuarters);
  const q94 = quarterlySumsN_(rows.R89, numQuarters);
  const q95 = q94.map((act, i) => toNumOrZero(act) - toNumOrZero(q93[i]));

  // Expand quarterly metrics into the sparse monthly vector layout (`m = 0,3,6,9,12,...`)
  const expandQ = (qArr) => {
    const out = blanksN(totalMonths);
    for (let q = 0; q < numQuarters; q++) out[q * 3] = qArr[q];
    return out;
  };
  rows.R63 = expandQ(q63);
  rows.R65 = expandQ(q65);
  rows.R67 = expandQ(q67);
  rows.R69 = expandQ(q69);
  rows.R71 = expandQ(q71);
  rows.R73 = expandQ(q73);
  rows.R75 = expandQ(q75);
  rows.R93 = expandQ(q93);
  rows.R94 = expandQ(q94);
  rows.R95 = expandQ(q95);

  if (dashboardMeta.hasCustomH1SummaryW77) {
    const makeW77Row = (val) => {
      const arr = blanksN(totalMonths);
      arr[13] = val; // Col W (FY2 month index 1)
      return arr;
    };
    const w77 = toNumOrZero(q63[4]) + toNumOrZero(q63[5]);
    const w78 = toNumOrZero(q67[4]) + toNumOrZero(q67[5]);
    const w80 = toNumOrZero(q73[4]) + toNumOrZero(q73[5]);
    rows.R77 = makeW77Row(w77);
    rows.R78 = makeW77Row(w78);
    rows.R79 = makeW77Row(w77 === 0 ? "" : w78 / w77);
    rows.R80 = makeW77Row(w80);
    rows.R81 = makeW77Row(w77 === 0 ? "" : w80 / w77);
  }

  // Scenarios 1..3 (if inputs supplied in dashboardMeta)
  const sc1 = computeScenarioBlock_({
    scenarioIdx: 1,
    meta: dashboardMeta.scenarios?.[0],
    baseDashRows: rows,
    outgoingsResult,
    tenantKeyInfo,
    a112,
    profitSharePct,
    profitShareNone,
    useGpNo,
    isIncome,
    isContrDC,
    totalMonths,
  });
  const sc2 = computeScenarioBlock_({
    scenarioIdx: 2,
    meta: dashboardMeta.scenarios?.[1],
    baseDashRows: rows,
    outgoingsResult,
    tenantKeyInfo,
    a112,
    profitSharePct,
    profitShareNone,
    useGpNo,
    isIncome,
    isContrDC,
    totalMonths,
    row170ForPsRef: sc1.adjPrePsOp,
  });
  const sc3 = computeScenarioBlock_({
    scenarioIdx: 3,
    meta: dashboardMeta.scenarios?.[2],
    baseDashRows: rows,
    outgoingsResult,
    tenantKeyInfo,
    a112,
    profitSharePct,
    profitShareNone,
    useGpNo,
    isIncome,
    isContrDC,
    totalMonths,
    row170ForPsRef: sc1.adjPrePsOp,
  });

  Object.assign(rows, {
    R160: sc1.adjRev, R161: sc1.adjCos, R162: sc1.adjGp, R164: sc1.adjGpm, R166: sc1.adjOp, R168: sc1.adjOpm, R170: sc1.adjPrePsOp, R171: sc1.adjPsTot, R172: sc1.adjPsDel, R173: sc1.adjMakingUpCos,
    R180: sc2.adjRev, R181: sc2.adjCos, R182: sc2.adjGp, R184: sc2.adjGpm, R186: sc2.adjOp, R188: sc2.adjOpm, R190: sc2.adjPrePsOp, R191: sc2.adjPsTot, R192: sc2.adjPsDel, R193: sc2.adjMakingUpCos,
    R200: sc3.adjRev, R201: sc3.adjCos, R202: sc3.adjGp, R204: sc3.adjGpm, R206: sc3.adjOp, R208: sc3.adjOpm, R210: sc3.adjPrePsOp, R211: sc3.adjPsTot, R212: sc3.adjPsDel, R213: sc3.adjMakingUpCos,
  });

  // FY Totals mirror Performance FY totals on rows 4..54 + variance, product-line & scenario blocks
  const pFy = performanceResult?.fyTotals || [];
  const fyTotals = Array.from({ length: fyCount }, (_, fy) => {
    const pf = pFy[fy] || {};
    const s = fy * 12;
    const e = s + 12;
    const f4 = isIncome ? pf.R21 : pf.R5;
    const f5 = isIncome ? pf.R22 : pf.R6;
    const f6 = isIncome ? pf.R23 : pf.R7;
    const f9 = pf.R26;
    const f16 = pf.R33;
    const f26 = pf.R43;
    const f30 = pf.R47;
    const f37 = sumRange36(rows.R37, s, e);
    const f38 = sumRange36(rows.R38, s, e);
    const f39 = pf.R75;
    const f40 = toNumOrZero(f30) + f37 - f38 - toNumOrZero(f39);
    const f44 = toNumOrZero(f4);
    const f45 = f44 - toNumOrZero(f16);
    const f47 = f45 - toNumOrZero(f26);

    const f88 = sumRange36(rows.R88, s, e);
    const f89 = sumRange36(rows.R89, s, e);
    const f90 = sumRange36(rows.R90, s, e);

    const f106 = sumRange36(rows.R106, s, e);
    const f107 = sumRange36(rows.R107, s, e);
    const f108 = sumRange36(rows.R108, s, e);
    const f111 = sumRange36(rows.R111, s, e);
    const f112 = sumRange36(rows.R112, s, e);
    const f113 = sumRange36(rows.R113, s, e);
    const rpTot = f108 + f113;

    const fyObj = {
      R4: f4, R5: f5, R6: f6, R9: f9,
      R12: pf.R29, R13: pf.R30, R14: pf.R31, R16: f16, R18: pf.R35, R20: pf.R37,
      R23: pf.R40, R24: pf.R41, R26: f26, R28: pf.R45, R30: f30, R32: pf.R49, R34: pf.R51,
      R37: f37, R38: f38, R39: f39, R40: f40, R42: calcSignedMargin(f40, toNumOrZero(f9), true),
      R44: f44, R45: f45, R46: f44 === 0 ? 0 : calcSignedMargin(f45, f44, false), R47: f47, R48: f44 === 0 ? 0 : calcSignedMargin(f47, f44, false),
      R50: pf.R74, R52: pf.R83, R54: pf.R77,
      R88: f88, R89: f89, R90: f90,
      ...(dashboardMeta.hasR98FyTotals ? { R98: sumRange36(rows.R98, s, e) } : {}),
      R106: f106, R107: f107, R108: f108, R109: rpTot === 0 ? "" : f108 / rpTot,
      R111: f111, R112: f112, R113: f113, R114: rpTot === 0 ? "" : f113 / rpTot,
    };

    const plStarts = [119, 127, 135, 143];
    let plGrand = 0;
    const plTots = [0, 0, 0, 0];
    for (let idx = 0; idx < plStarts.length; idx++) {
      const baseR = plStarts[idx];
      for (let off = 0; off <= 4; off++) {
        const k = `R${baseR + off}`;
        const v = sumRange36(rows[k], s, e);
        fyObj[k] = v;
        if (off === 4) {
          plTots[idx] = v;
          plGrand += v;
        }
      }
    }
    for (let idx = 0; idx < plStarts.length; idx++) {
      fyObj[`R${plStarts[idx] + 5}`] = plGrand === 0 ? "" : plTots[idx] / plGrand;
    }

    const scCfgs = [
      { idx: 0, dBase: 155, oBase: 160 },
      { idx: 1, dBase: 175, oBase: 180 },
      { idx: 2, dBase: 195, oBase: 200 },
    ];
    for (const cfg of scCfgs) {
      const scMeta = dashboardMeta.scenarios?.[cfg.idx] || {};
      const fRevD = sumRange36(normalizeN_(scMeta.revDelta, totalMonths, 0), s, e);
      const fOhD = sumRange36(normalizeN_(scMeta.ohDelta, totalMonths, 0), s, e);
      const fSalDelD = sumRange36(normalizeN_(scMeta.salDelDelta, totalMonths, 0), s, e);
      const fSalNonD = sumRange36(normalizeN_(scMeta.salNonDelDelta, totalMonths, 0), s, e);
      fyObj[`R${cfg.dBase}`] = fRevD;
      fyObj[`R${cfg.dBase + 1}`] = fOhD;
      fyObj[`R${cfg.dBase + 2}`] = fSalDelD;
      fyObj[`R${cfg.dBase + 3}`] = fSalNonD;

      const fRev = sumRange36(rows[`R${cfg.oBase}`], s, e);
      const fGp = useGpNo ? "" : sumRange36(rows[`R${cfg.oBase + 2}`], s, e);
      const fGpm = useGpNo ? "" : calcSignedMargin(fGp, fRev, true);
      const fOp = sumRange36(rows[`R${cfg.oBase + 6}`], s, e);
      const fOpm = calcSignedMargin(fOp, fRev, true);
      let fPrePs;
      if (scMeta.legacyStaffRatioRow || isIncome) {
        if (fRev === 0) {
          fPrePs = "";
        } else if (useGpNo) {
          fPrePs = (toNumOrZero(pf.R40) + fSalDelD) / fRev;
        } else {
          fPrePs = (toNumOrZero(pf.R29) + toNumOrZero(pf.R40) + fSalDelD + fSalNonD) / fRev;
        }
      } else {
        fPrePs = "";
      }

      fyObj[`R${cfg.oBase}`] = fRev;
      fyObj[`R${cfg.oBase + 2}`] = fGp;
      fyObj[`R${cfg.oBase + 4}`] = fGpm;
      fyObj[`R${cfg.oBase + 6}`] = fOp;
      fyObj[`R${cfg.oBase + 8}`] = fOpm;
      fyObj[`R${cfg.oBase + 10}`] = fPrePs;
    }

    return fyObj;
  });

  const dashPlFyTotals = Array.from({ length: fyCount }, (_, fy) => {
    const s = fy * 12;
    const e = s + 12;
    let grand = 0;
    const outFy = {};
    for (const pl of allPlCodes) {
      const pm = dashPlMonthly[pl];
      const cRet = sumRange36(pm.confirmedRetainer, s, e);
      const pRet = sumRange36(pm.pipelineRetainer, s, e);
      const cProj = sumRange36(pm.confirmedProject, s, e);
      const pProj = sumRange36(pm.pipelineProject, s, e);
      const tot = sumRange36(pm.totalSales, s, e);
      outFy[pl] = {
        confirmedRetainer: cRet,
        pipelineRetainer: pRet,
        confirmedProject: cProj,
        pipelineProject: pProj,
        totalSales: tot,
        sharePct: "",
      };
      grand += tot;
    }
    for (const pl of allPlCodes) {
      outFy[pl].sharePct = grand === 0 ? "" : outFy[pl].totalSales / grand;
    }
    return outFy;
  });

  return {
    rows,
    fyTotals,
    quarters: { q63, q65, q67, q69, q71, q73, q75, q93, q94, q95 },
    byProductLine: {
      productLines: allPlCodes,
      labelsByPl: dashPlLabels,
      monthly: dashPlMonthly,
      fyTotals: dashPlFyTotals,
    },
  };
}

// ============================================================================
// 3. GP BY PRODUCT LINE (`GPbyPL` tab, R1..R201)
// ============================================================================

export function computeGpByPl({
  calcsRollups = [],
  outgoingsResult = undefined,
  dashboardResult = undefined,
  tenantKeyInfo = /** @type {Record<string, any>} */ ({}),
  gpByPlMeta = /** @type {Record<string, any>} */ ({}),
  useLegacyGpByPlRow49 = false,
} = {}) {
  const totalMonths = outgoingsResult?.R6?.length || calcsRollups.length || 36;
  const fyCount = Math.max(1, Math.floor(totalMonths / 12));
  const isIncome = String(tenantKeyInfo.revenue_or_income_mode || "Revenue").trim().toLowerCase() === "income";
  const isContrDC = !isIncome && String(tenantKeyInfo?.direct_costs_mode || "Contractors").trim().toLowerCase() === "contractors";
  const v91 = isWave9FormulaV2Active(tenantKeyInfo);
  const del118 = outgoingsResult?.del118 ?? 0.5;
  const r49Values = outgoingsResult?.rowValuesBySheetNum?.get(49) || zerosN(totalMonths);

  const getAlloc4 = (rowsArr) =>
    [0, 1, 2, 3].map((i) => normalizeN_(rowsArr?.[i], totalMonths, 0).map(toNumOrZero));

  const salAlloc = getAlloc4(gpByPlMeta.salAlloc); // R6..R9
  const divAlloc = getAlloc4(gpByPlMeta.divAlloc); // R13..R16
  const contrAlloc = getAlloc4(gpByPlMeta.contrAlloc); // R20..R23
  const expAlloc = getAlloc4(gpByPlMeta.expAlloc); // R34..R37

  const rows = {
    R5: zerosN(totalMonths), R6: salAlloc[0], R7: salAlloc[1], R8: salAlloc[2], R9: salAlloc[3], R10: zerosN(totalMonths),
    R12: zerosN(totalMonths), R13: divAlloc[0], R14: divAlloc[1], R15: divAlloc[2], R16: divAlloc[3], R17: zerosN(totalMonths),
    R19: zerosN(totalMonths), R20: contrAlloc[0], R21: contrAlloc[1], R22: contrAlloc[2], R23: contrAlloc[3], R24: zerosN(totalMonths),
    R26: zerosN(totalMonths), R27: zerosN(totalMonths), R28: zerosN(totalMonths), R29: zerosN(totalMonths), R30: zerosN(totalMonths), R31: zerosN(totalMonths),
    R33: zerosN(totalMonths), R34: expAlloc[0], R35: expAlloc[1], R36: expAlloc[2], R37: expAlloc[3], R38: zerosN(totalMonths),
    R201: zerosN(totalMonths),
  };

  // PL blocks rows
  const plRowNums = [
    { base: 45, pl: "PL1", cBase: 169, extraUnalloc: true },
    { base: 63, pl: "PL2", cBase: 177, extraUnalloc: false },
    { base: 81, pl: "PL3", cBase: 185, extraUnalloc: false },
    { base: 99, pl: "PL4", cBase: 193, extraUnalloc: false },
  ];
  for (const cfg of plRowNums) {
    for (const off of [0, 1, 2, 5, 6, 7, 8, 10, 12]) {
      const k = `R${cfg.base + off}`;
      rows[k] = off === 7 && isIncome ? blanksN(totalMonths) : off === 12 ? blanksN(totalMonths) : zerosN(totalMonths);
    }
    for (let off = 0; off <= 6; off++) {
      rows[`R${cfg.cBase + off}`] = zerosN(totalMonths);
    }
  }

  for (let m = 0; m < totalMonths; m++) {
    const c = calcsRollups[m] || {};
    const dRows = dashboardResult?.rows || {};

    const v5 = toNumOrZero(outgoingsResult?.R6?.[m]);
    const v10 = v5 - (salAlloc[0][m] + salAlloc[1][m] + salAlloc[2][m] + salAlloc[3][m]);

    const v201 = Array.isArray(outgoingsResult?.divDelByMonth)
      ? toNumOrZero(outgoingsResult.divDelByMonth[m])
      : toNumOrZero(outgoingsResult?.R118?.[m]) * del118;
    const v12 = v201;
    const v17 = v12 - (divAlloc[0][m] + divAlloc[1][m] + divAlloc[2][m] + divAlloc[3][m]);

    const v19 = useLegacyGpByPlRow49
      ? toNumOrZero(r49Values[m])
      : toNumOrZero(outgoingsResult?.R113?.[m]);
    const v24 = v19 - (contrAlloc[0][m] + contrAlloc[1][m] + contrAlloc[2][m] + contrAlloc[3][m]);

    const v26 = v5 + v12 + v19;
    const v27 = salAlloc[0][m] + divAlloc[0][m] + contrAlloc[0][m];
    const v28 = salAlloc[1][m] + divAlloc[1][m] + contrAlloc[1][m];
    const v29 = salAlloc[2][m] + divAlloc[2][m] + contrAlloc[2][m];
    const v30 = salAlloc[3][m] + divAlloc[3][m] + contrAlloc[3][m];
    const v31 = v26 - (v27 + v28 + v29 + v30);

    const v33 = (v91 ? isIncome || isContrDC : isIncome)
      ? toNumOrZero(dRows.R13?.[m])
      : toNumOrZero(dRows.R14?.[m]);
    const v38 = v33 - (expAlloc[0][m] + expAlloc[1][m] + expAlloc[2][m] + expAlloc[3][m]);

    rows.R5[m] = v5; rows.R10[m] = v10;
    rows.R201[m] = v201; rows.R12[m] = v12; rows.R17[m] = v17;
    rows.R19[m] = v19; rows.R24[m] = v24;
    rows.R26[m] = v26; rows.R27[m] = v27; rows.R28[m] = v28; rows.R29[m] = v29; rows.R30[m] = v30; rows.R31[m] = v31;
    rows.R33[m] = v33; rows.R38[m] = v38;

    const salByPl = [v27, v28, v29, v30];
    const expByPl = [expAlloc[0][m], expAlloc[1][m], expAlloc[2][m], expAlloc[3][m]];

    for (let idx = 0; idx < plRowNums.length; idx++) {
      const cfg = plRowNums[idx];
      const cfPl = c.plBreakdowns?.confirmed?.[cfg.pl] || {};
      const retRev = toNumOrZero(cfPl.retainerRevenue);
      const projRev = toNumOrZero(cfPl.projectRevenue);
      const totRev = retRev + projRev;
      const retInc = toNumOrZero(cfPl.retainerIncome);
      const projInc = toNumOrZero(cfPl.projectIncome);
      const totInc = retInc + projInc;
      const dcShare = totRev - totInc;

      rows[`R${cfg.cBase}`][m] = retRev;
      rows[`R${cfg.cBase + 1}`][m] = projRev;
      rows[`R${cfg.cBase + 2}`][m] = totRev;
      rows[`R${cfg.cBase + 3}`][m] = retInc;
      rows[`R${cfg.cBase + 4}`][m] = projInc;
      rows[`R${cfg.cBase + 5}`][m] = totInc;
      rows[`R${cfg.cBase + 6}`][m] = dcShare;

      const rRet = isIncome ? retInc : retRev;
      const rProj = isIncome ? projInc : projRev;
      const rTot = rRet + rProj;
      const rStaff = cfg.extraUnalloc ? salByPl[idx] + v31 : salByPl[idx];
      const rExp = cfg.extraUnalloc ? expByPl[idx] + v38 : expByPl[idx];
      const rDc = isIncome ? "" : dcShare;
      const rCos = rStaff + rExp + toNumOrZero(rDc);
      const rGp = rTot - rCos;
      const rGpm = rTot === 0 ? "" : rGp / rTot;

      rows[`R${cfg.base}`][m] = rRet;
      rows[`R${cfg.base + 1}`][m] = rProj;
      rows[`R${cfg.base + 2}`][m] = rTot;
      rows[`R${cfg.base + 5}`][m] = rStaff;
      rows[`R${cfg.base + 6}`][m] = rExp;
      rows[`R${cfg.base + 7}`][m] = rDc;
      rows[`R${cfg.base + 8}`][m] = rCos;
      rows[`R${cfg.base + 10}`][m] = rGp;
      rows[`R${cfg.base + 12}`][m] = rGpm;
    }
  }

  const ratioRowKeys = new Set(plRowNums.map((cfg) => `R${cfg.base + 12}`));
  const fyTotals = Array.from({ length: fyCount }, (_, fy) => {
    const s = fy * 12;
    const e = s + 12;
    const fyObj = {};
    for (const [k, arr36] of Object.entries(rows)) {
      if (k === "R201" || ratioRowKeys.has(k)) continue;
      fyObj[k] = sumRange36(arr36, s, e);
    }
    for (const cfg of plRowNums) {
      const fTotInc = toNumOrZero(fyObj[`R${cfg.base + 2}`]);
      const fGp = toNumOrZero(fyObj[`R${cfg.base + 10}`]);
      fyObj[`R${cfg.base + 12}`] = fTotInc === 0 ? "" : fGp / fTotInc;
    }
    return fyObj;
  });

  // Unlimited PL1..PLN GP-by-Product-Line series (supports custom allocations in gpByPlMeta.allocByPl)
  const { codes: allGpPls, labelsByPl: gpLabelsByPl } = resolveActiveProductLineCodes_(tenantKeyInfo, calcsRollups, gpByPlMeta);
  const allocByPlMeta = gpByPlMeta?.allocByPl && typeof gpByPlMeta.allocByPl === "object" ? gpByPlMeta.allocByPl : {};
  const plAllocs = {};
  for (let idx = 0; idx < allGpPls.length; idx++) {
    const pl = allGpPls[idx];
    const customAlloc = allocByPlMeta[pl] || {};
    plAllocs[pl] = {
      sal: idx < 4 && !customAlloc.sal ? salAlloc[idx] : normalizeN_(customAlloc.sal, totalMonths, 0).map(toNumOrZero),
      div: idx < 4 && !customAlloc.div ? divAlloc[idx] : normalizeN_(customAlloc.div, totalMonths, 0).map(toNumOrZero),
      contr: idx < 4 && !customAlloc.contr ? contrAlloc[idx] : normalizeN_(customAlloc.contr, totalMonths, 0).map(toNumOrZero),
      exp: idx < 4 && !customAlloc.exp ? expAlloc[idx] : normalizeN_(customAlloc.exp, totalMonths, 0).map(toNumOrZero),
    };
  }
  const metricsByPl = {};
  for (const pl of allGpPls) {
    metricsByPl[pl] = {
      salAlloc: plAllocs[pl].sal,
      divAlloc: plAllocs[pl].div,
      contrAlloc: plAllocs[pl].contr,
      staffAlloc: zerosN(totalMonths),
      expAlloc: plAllocs[pl].exp,
      retainerRevenue: zerosN(totalMonths),
      projectRevenue: zerosN(totalMonths),
      totalRevenue: zerosN(totalMonths),
      retainerIncome: zerosN(totalMonths),
      projectIncome: zerosN(totalMonths),
      totalIncome: zerosN(totalMonths),
      directCostsShare: zerosN(totalMonths),
      retainerSales: zerosN(totalMonths),
      projectSales: zerosN(totalMonths),
      totalSales: zerosN(totalMonths),
      deliveryStaff: zerosN(totalMonths),
      deliveryExpenses: zerosN(totalMonths),
      directCosts: isIncome ? blanksN(totalMonths) : zerosN(totalMonths),
      totalCos: zerosN(totalMonths),
      grossProfit: zerosN(totalMonths),
      gpMargin: blanksN(totalMonths),
    };
  }
  const poolTotals = {
    R5: rows.R5,
    R12: rows.R12,
    R19: rows.R19,
    R26: rows.R26,
    R33: rows.R33,
    unallocSal: zerosN(totalMonths),
    unallocDiv: zerosN(totalMonths),
    unallocContr: zerosN(totalMonths),
    unallocStaff: zerosN(totalMonths),
    unallocExp: zerosN(totalMonths),
  };
  for (let m = 0; m < totalMonths; m++) {
    const c = calcsRollups[m] || {};
    let sumSal = 0;
    let sumDiv = 0;
    let sumContr = 0;
    let sumExp = 0;
    for (const pl of allGpPls) {
      const a = plAllocs[pl];
      const st = a.sal[m] + a.div[m] + a.contr[m];
      metricsByPl[pl].staffAlloc[m] = st;
      sumSal += a.sal[m];
      sumDiv += a.div[m];
      sumContr += a.contr[m];
      sumExp += a.exp[m];
    }
    const uSal = rows.R5[m] - sumSal;
    const uDiv = rows.R12[m] - sumDiv;
    const uContr = rows.R19[m] - sumContr;
    const uStaff = rows.R26[m] - (sumSal + sumDiv + sumContr);
    const uExp = rows.R33[m] - sumExp;
    poolTotals.unallocSal[m] = uSal;
    poolTotals.unallocDiv[m] = uDiv;
    poolTotals.unallocContr[m] = uContr;
    poolTotals.unallocStaff[m] = uStaff;
    poolTotals.unallocExp[m] = uExp;

    for (let idx = 0; idx < allGpPls.length; idx++) {
      const pl = allGpPls[idx];
      const mp = metricsByPl[pl];
      const cfPl = c.plBreakdowns?.confirmed?.[pl] || {};
      const retRev = toNumOrZero(cfPl.retainerRevenue);
      const projRev = toNumOrZero(cfPl.projectRevenue);
      const totRev = retRev + projRev;
      const retInc = toNumOrZero(cfPl.retainerIncome);
      const projInc = toNumOrZero(cfPl.projectIncome);
      const totInc = retInc + projInc;
      const dcShare = totRev - totInc;

      mp.retainerRevenue[m] = retRev;
      mp.projectRevenue[m] = projRev;
      mp.totalRevenue[m] = totRev;
      mp.retainerIncome[m] = retInc;
      mp.projectIncome[m] = projInc;
      mp.totalIncome[m] = totInc;
      mp.directCostsShare[m] = dcShare;

      const rRet = isIncome ? retInc : retRev;
      const rProj = isIncome ? projInc : projRev;
      const rTot = rRet + rProj;
      const rStaff = idx === 0 ? mp.staffAlloc[m] + uStaff : mp.staffAlloc[m];
      const rExp = idx === 0 ? mp.expAlloc[m] + uExp : mp.expAlloc[m];
      const rDc = isIncome ? "" : dcShare;
      const rCos = rStaff + rExp + toNumOrZero(rDc);
      const rGp = rTot - rCos;
      const rGpm = rTot === 0 ? "" : rGp / rTot;

      mp.retainerSales[m] = rRet;
      mp.projectSales[m] = rProj;
      mp.totalSales[m] = rTot;
      mp.deliveryStaff[m] = rStaff;
      mp.deliveryExpenses[m] = rExp;
      mp.directCosts[m] = rDc;
      mp.totalCos[m] = rCos;
      mp.grossProfit[m] = rGp;
      mp.gpMargin[m] = rGpm;
    }
  }
  const gpPlFyTotals = Array.from({ length: fyCount }, (_, fy) => {
    const s = fy * 12;
    const e = s + 12;
    const fyRes = {};
    for (const pl of allGpPls) {
      const mp = metricsByPl[pl];
      const totSales = sumRange36(mp.totalSales, s, e);
      const gp = sumRange36(mp.grossProfit, s, e);
      fyRes[pl] = {
        salAlloc: sumRange36(mp.salAlloc, s, e),
        divAlloc: sumRange36(mp.divAlloc, s, e),
        contrAlloc: sumRange36(mp.contrAlloc, s, e),
        staffAlloc: sumRange36(mp.staffAlloc, s, e),
        expAlloc: sumRange36(mp.expAlloc, s, e),
        retainerSales: sumRange36(mp.retainerSales, s, e),
        projectSales: sumRange36(mp.projectSales, s, e),
        totalSales: totSales,
        deliveryStaff: sumRange36(mp.deliveryStaff, s, e),
        deliveryExpenses: sumRange36(mp.deliveryExpenses, s, e),
        directCosts: isIncome ? "" : sumRange36(mp.directCosts, s, e),
        totalCos: sumRange36(mp.totalCos, s, e),
        grossProfit: gp,
        gpMargin: totSales === 0 ? "" : gp / totSales,
      };
    }
    return fyRes;
  });

  return {
    rows,
    fyTotals,
    byProductLine: {
      productLines: allGpPls,
      labelsByPl: gpLabelsByPl,
      poolTotals,
      metricsByPl,
      fyTotals: gpPlFyTotals,
    },
  };
}

// ============================================================================
// 4. VAT SCHEDULE (`VAT` tab, R1..R35)
// ============================================================================

/**
 * Computes exact `KeyInfo!$F$6` quarter alignment (`1`, `2`, or `3`) from typed KeyInfo.
 * Matches verbatim `=if($F$2-$E$6=0,2,if($F$2-$E$6=-1,3,if($F$2-$E$6=2,3,1)))`.
 */
export function computeVatQuarterIndex(tenantKeyInfo = {}, fyCalendar = null) {
  let e2 = fyCalendar?.months?.[0]?.month1;
  if (!Number.isInteger(e2) || e2 < 1 || e2 > 12) {
    e2 = 1;
  }
  const f2 = ((e2 - 1) % 3) + 1;
  const b6 = String(tenantKeyInfo.vat_quarters || "").trim();
  const e6 =
    !b6 || b6 === "Jan-Mar, Apr-Jun, Jul-Sep, Oct-Dec"
      ? 1
      : b6 === "Feb-Apr, May-Jul, Aug-Oct, Nov-Jan"
        ? 2
        : 3;
  const diff = f2 - e6;
  if (diff === 0) return 2;
  if (diff === -1 || diff === 2) return 3;
  return 1;
}

export function computeVat({
  calcsRollups = [],
  outgoingsResult = undefined,
  tenantKeyInfo = /** @type {Record<string, any>} */ ({}),
  fyCalendar = undefined,
  vatOverrides = /** @type {Record<string, any>} */ ({}),
} = {}) {
  const totalMonths = fyCalendar?.months?.length || outgoingsResult?.R8?.length || 36;
  const vatRate = toNumOrZero(tenantKeyInfo.vat_rate ?? 0.2);
  const vatQIdx = computeVatQuarterIndex(tenantKeyInfo, fyCalendar);
  const v91 = isWave9FormulaV2Active(tenantKeyInfo);

  const contrList = outgoingsResult?.contr12_111ForCash || [];
  const expList = outgoingsResult?.exp125_226ForCash || [];
  const r304 = outgoingsResult?.R304 || blanksN(totalMonths);
  const r305 = outgoingsResult?.R305 || blanksN(totalMonths);

  const rows = {
    R4: zerosN(totalMonths), R5: zerosN(totalMonths), R6: zerosN(totalMonths), R7: zerosN(totalMonths), R8: zerosN(totalMonths),
    R11: zerosN(totalMonths), R12: zerosN(totalMonths), R13: zerosN(totalMonths), R14: zerosN(totalMonths), R15: zerosN(totalMonths),
    R18: zerosN(totalMonths), R19: zerosN(totalMonths), R20: zerosN(totalMonths), R21: zerosN(totalMonths), R22: zerosN(totalMonths),
    R25: zerosN(totalMonths), R26: zerosN(totalMonths), R27: zerosN(totalMonths), R28: zerosN(totalMonths), R29: zerosN(totalMonths),
    R32: zerosN(totalMonths), R33: zerosN(totalMonths), R34: zerosN(totalMonths), R35: zerosN(totalMonths),
  };

  for (let m = 0; m < totalMonths; m++) {
    const c = calcsRollups[m] || {};

    // Contractors VAT by Invoice timing (`R4`) & Payment timing (`R18`)
    const isBridgeOffVat = String(tenantKeyInfo?.sheet_bridge_mode || "live").trim().toLowerCase() === "off";
    let r4 = 0;
    let r18 = 0;
    for (const rc of contrList) {
      if (rc.hasCustomCashOrVat && Array.isArray(rc.accrualVat) && Array.isArray(rc.cashVat)) {
        r4 += toNumOrZero(rc.accrualVat[m]);
        r18 += toNumOrZero(rc.cashVat[m]);
        continue;
      }
      const rate = rc.vatYes ? vatRate : 0;
      if (rate === 0) continue;
      if (rc.invTiming === "Curr") r4 += rc.vals[m] * rate;
      else if (m > 0) r4 += rc.vals[m - 1] * rate;

      if (rc.payTiming === "Curr") {
        const colFMult = isBridgeOffVat && m === 0 && rc.colF !== undefined ? rc.colF : 1;
        r18 += rc.vals[m] * rate * colFMult;
      } else if (m > 0) r18 += rc.vals[m - 1] * rate;
    }

    // Other expenses VAT by Invoice timing (`R5`) & Payment timing (`R19`) with R305/R304 actual overrides
    let r5Calc = 0;
    let r19Calc = 0;
    for (const re of expList) {
      if (re.hasCustomCashOrVat && Array.isArray(re.accrualVat) && Array.isArray(re.cashVat)) {
        r5Calc += toNumOrZero(re.accrualVat[m]);
        r19Calc += toNumOrZero(re.cashVat[m]);
        continue;
      }
      const rate = re.vatYes ? vatRate : 0;
      if (rate === 0) continue;
      if (re.invTiming === "Curr") r5Calc += re.vals[m] * rate;
      else if (m > 0) r5Calc += re.vals[m - 1] * rate;

      if (re.payTiming === "Curr") r19Calc += re.vals[m] * rate;
      else if (m > 0) r19Calc += re.vals[m - 1] * rate;
    }

    const r5 = !isBlankCell_(r305[m]) ? toNumOrZero(r305[m]) : r5Calc;
    const r19 = !isBlankCell_(r304[m]) ? toNumOrZero(r304[m]) : r19Calc;

    const calcsV = toNumOrZero(c.pipeline_output_vat_on_inv_sent);
    const calcsW = toNumOrZero(c.pipeline_input_vat_on_cost_rec);
    const calcsX = toNumOrZero(c.confirmed_output_vat_on_inv_sent);
    const calcsY = toNumOrZero(c.confirmed_input_vat_on_cost_rec);

    const calcsAD = toNumOrZero(c.pipeline_output_vat_on_cash_in);
    const calcsAE = toNumOrZero(c.pipeline_input_vat_on_cost_paid);
    const calcsAF = toNumOrZero(c.confirmed_output_vat_on_cash_in);
    const calcsAG = toNumOrZero(c.confirmed_input_vat_on_cost_paid);

    rows.R4[m] = r4;
    rows.R5[m] = r5;
    rows.R6[m] = calcsY;
    rows.R7[m] = calcsX;
    rows.R8[m] = calcsX - (r4 + r5 + calcsY);

    rows.R11[m] = r4;
    rows.R12[m] = r5;
    rows.R13[m] = calcsY + calcsW;
    rows.R14[m] = calcsX + calcsV;
    rows.R15[m] = rows.R14[m] - (r4 + r5 + rows.R13[m]);

    rows.R18[m] = r18;
    rows.R19[m] = r19;
    rows.R20[m] = calcsAG;
    rows.R21[m] = calcsAF;
    rows.R22[m] = calcsAF - (r18 + r19 + calcsAG);

    rows.R25[m] = r18;
    rows.R26[m] = r19;
    rows.R27[m] = calcsAG + calcsAE;
    rows.R28[m] = calcsAF + calcsAD;
    rows.R29[m] = rows.R28[m] - (r18 + r19 + rows.R27[m]);
  }

  // Quarterly payment schedule rows `R32..R35`
  const netPairs = [
    [32, rows.R8],
    [33, rows.R15],
    [34, rows.R22],
    [35, rows.R29],
  ];
  for (let m = 0; m < totalMonths; m++) {
    const slotQ = (m % 3) + 1;
    const isPayMonth = vatQIdx === slotQ;
    for (const [rNum, netArr] of netPairs) {
      const ovKey = `${rNum}:${m}`;
      if (vatOverrides && Object.prototype.hasOwnProperty.call(vatOverrides, ovKey)) {
        rows[`R${rNum}`][m] = toNumOrZero(vatOverrides[ovKey]);
      } else if (!isPayMonth) {
        rows[`R${rNum}`][m] = 0;
      } else if (v91 && m === 3) {
        rows[`R${rNum}`][m] = -(netArr[0] + netArr[1]);
      } else if (m < 4) {
        rows[`R${rNum}`][m] = 0;
      } else {
        rows[`R${rNum}`][m] = -(netArr[m - 4] + netArr[m - 3] + netArr[m - 2]);
      }
    }
  }

  return { vatQuarterIndex: vatQIdx, rows };
}

// ============================================================================
// 5. CASHFLOW FORECAST (`Cash` tab, R1..R76)
// ============================================================================

const CASH_USER_ADJ_ROWS_ = new Set([7, 9, 11, 13, 15, 17, 20, 22, 25, 27, 29, 30, 36]);

const OUTGOINGS_SEMANTIC_ROW_MAP_ = {
  contractors_ex_pipe_notes_total: "R247",
  contractors_ex_pipe_forecast_total: "R246",
  contractors_inc_pipe_notes_total: "R243",
  contractors_inc_pipe_forecast_total: "R242",
  contractors_forecast_total: "R242",
  contractors_notes_total: "R243",
  salaries_cash_total: "R8",
  salaries_total: "R8",
  dividends_total: "R118",
  other_expenses_cash_total: "R250",
  other_expenses_total: "R250",
  other_cash_in_total: "R273",
  non_operating_income_total: "R273",
  other_cash_out_total: "R293",
  non_operating_expenses_total: "R293",
};

export function isCanonicalCashBlueprintFormula(formulaStr, rowNum = 0, options = {}) {
  if (CASH_USER_ADJ_ROWS_.has(rowNum)) return false;
  if (typeof formulaStr !== "string") return false;
  const u = formulaStr.trim().toUpperCase();
  if (!u.startsWith("=")) return false;
  // Never treat IMPORTRANGE bank-recon overrides as canonical sheet formulas
  if (u.includes("IMPORTRANGE")) return false;
  // On M8 Cash!R19 / Cash!R61, only `-1000000` is the unedited template placeholder; custom numeric literals
  // (e.g. `=if(KeyInfo!$B$10="Transfers",-Performance!N63,-20097.63)`) hold static client tax overrides.
  // An explicit `,0)` on M8 in Standard mode represents a confirmed zeroed Year 0 tax override (e.g. settled via Row 20/62).
  if ((rowNum === 19 || rowNum === 61) && u.includes('KEYINFO!$B$10="TRANSFERS"')) {
    const isZeroOverrideOnM8 =
      options && !options.isTransfers && options.monthIdx === 8 && /,0\)$/.test(u);
    if (isZeroOverrideOnM8) return false;
    return (
      /,-1000000\)$/.test(u) ||
      /,0\)$/.test(u) ||
      /,-?PERFORMANCE!\$?[A-Z]+\$?(?:63|58)\)$/.test(u) ||
      /,MIN\(0,-?PERFORMANCE!\$?[A-Z]+\$?(?:63|58)\)\)$/.test(u)
    );
  }
  if (rowNum === 23 && u.includes("KEYINFO!$F$6=") && u.includes('"VAT"')) {
    return true;
  }
  return (
    u.includes("CALCS!") ||
    u.includes("OUTGOINGS!") ||
    u.includes("PERFORMANCE!") ||
    u.includes("VAT!") ||
    /^=SUM\([A-Z]+\d+:[A-Z]+\d+\)$/.test(u) ||
    /^=[A-Z]+\d+$/.test(u) ||
    /^=[A-Z]+\d+\+[A-Z]+\d+$/.test(u) ||
    /^=IF\([A-Z]+\$?\d+="",/.test(u)
  );
}

/**
 * Evaluates all 76 rows of `Cash` (`Primary` Rows 4..37 + `Secondary` Rows 45..76)
 * purely relationally, honoring `pulse_cash_adjustments` static overrides, manual
 * arithmetic formulas, and `@metric` semantic formulas without any 2D grids.
 */
export function computeCash({
  calcsRollups = [],
  outgoingsResult = undefined,
  performanceResult = undefined,
  vatResult = undefined,
  cashAdjustments = [],
  cashStaticMeta = /** @type {Record<string, any>} */ ({}),
  tenantKeyInfo = /** @type {Record<string, any>} */ ({}),
  fyCalendar = undefined,
  reconGrids = null,
  windowOffsetMonths = 0,
} = {}) {
  const months = fyCalendar?.months || [];
  const totalMonths = months.length || 36;
  const winOff = Math.max(0, Math.trunc(Number(windowOffsetMonths) || 0));
  const bridgeCalForCompile = fyCalendar
    ? (winOff > 0 && Array.isArray(fyCalendar.months) ? { ...fyCalendar, months: fyCalendar.months.slice(winOff, winOff + 36) } : fyCalendar)
    : null;
  const ymToMonthIdx = new Map(months.map((m, idx) => [m.ym, idx]));

  const taxMethod = String(tenantKeyInfo.tax_payment_method || "Standard").trim();
  const vatScheme = String(tenantKeyInfo.vat_payment_scheme || "Accrual").trim();
  const contractorsMethod = String(tenantKeyInfo.cashflow_contractors_method || "Notes metadata").trim();
  const isTransfers = taxMethod.toLowerCase() === "transfers";
  const isAccrualVat = vatScheme.toLowerCase() === "accrual";
  const isNotesMeta = contractorsMethod.toLowerCase().includes("notes");
  const v91 = isWave9FormulaV2Active(tenantKeyInfo);
  const floorNegTax = (tax) => (v91 ? (tax > 0 ? -tax : 0) : -tax);
  const vatQIdx = vatResult?.vatQuarterIndex ?? computeVatQuarterIndex(tenantKeyInfo, fyCalendar);

  // Index pulse_cash_adjustments by (rowNum, monthIdx), strictly scoping valid YYYY-MM keys
  const adjMap = new Map();
  const extraPrimaryRowNums = new Set();
  const extraSecondaryRowNums = new Set();

  for (const adj of cashAdjustments || []) {
    if (!adj) continue;
    const rn = Number(adj.sheet_row_num);
    if (!Number.isInteger(rn) || rn < 1 || rn > 76) continue;
    let mIdx = -1;
    const ym = String(adj.period_ym || "").trim();
    if (/^\d{4}-\d{2}$/.test(ym)) {
      mIdx = ymToMonthIdx.has(ym) ? ymToMonthIdx.get(ym) : -1;
    } else if (Number.isInteger(Number(adj.sheet_col_idx)) && Number(adj.sheet_col_idx) >= 1 && Number(adj.sheet_col_idx) <= 36) {
      mIdx = (Number(windowOffsetMonths) || 0) + (Number(adj.sheet_col_idx) - 1);
    }
    if (mIdx < 0 || mIdx >= totalMonths) continue;
    adjMap.set(`${rn}:${mIdx}`, adj);
    if (rn >= 5 && rn <= 31) extraPrimaryRowNums.add(rn);
    if (rn >= 46 && rn <= 73) extraSecondaryRowNums.add(rn);
  }

  const pRows = performanceResult?.rows || {};
  const pFy = performanceResult?.fyTotals || [{}, {}, {}];
  const vRows = vatResult?.rows || {};

  // Pre-allocate all rows in 4..37 and 45..76 across totalMonths
  const rowArrays = new Map();
  for (let r = 4; r <= 76; r++) {
    rowArrays.set(r, r === 23 || r === 36 || r === 37 || r === 43 || r === 65 ? blanksN(totalMonths) : zerosN(totalMonths));
  }

  // Metric resolver for semantic formula evaluation on custom Cash overrides
  const outgRows = outgoingsResult || {};
  const evalCashSemanticExpr_ = (exprStr, m) =>
    evaluateSemanticFormula(
      exprStr,
      (refKey) => {
        const [pathPart, qualPart] = String(refKey || "").split(":");
        const dotIdx = pathPart.indexOf(".");
        const ns = dotIdx >= 0 ? pathPart.slice(0, dotIdx) : "";
        const metricKey = dotIdx >= 0 ? pathPart.slice(dotIdx + 1) : pathPart;
        const ymRef = qualPart ? String(qualPart).trim() : months[m]?.ym;
        const mTarget = ymRef && ymToMonthIdx.has(ymRef) ? ymToMonthIdx.get(ymRef) : m;
        if (ns === "calcs" && metricKey && !PROTOTYPE_KEYS.has(metricKey)) {
          return toNumOrZero(calcsRollups[mTarget]?.[metricKey]);
        }
        if (ns === "keyinfo" && metricKey && !PROTOTYPE_KEYS.has(metricKey)) {
          return tenantKeyInfo?.[metricKey] ?? null;
        }
        if (ns === "outgoings" && metricKey && !PROTOTYPE_KEYS.has(metricKey)) {
          const rowNumMatch = /^row_(\d+)$/i.exec(metricKey);
          const outRowKey = OUTGOINGS_SEMANTIC_ROW_MAP_[metricKey] || (/^R\d+$/.test(metricKey) ? metricKey : rowNumMatch ? `R${rowNumMatch[1]}` : null);
          if (outRowKey && Array.isArray(outgRows[outRowKey])) {
            return toNumOrZero(outgRows[outRowKey][mTarget]);
          }
          if (rowNumMatch) {
            const rn = Number(rowNumMatch[1]);
            const byRowArr = outgRows.rowValuesBySheetNum?.get(rn);
            if (Array.isArray(byRowArr)) {
              return toNumOrZero(byRowArr[mTarget]);
            }
          }
        }
        if (ns === "performance" && metricKey && !PROTOTYPE_KEYS.has(metricKey)) {
          if (/^R\d+$/.test(metricKey) && Array.isArray(pRows[metricKey])) {
            return toNumOrZero(pRows[metricKey][mTarget]);
          }
        }
        if (ns === "vat" && metricKey && !PROTOTYPE_KEYS.has(metricKey)) {
          if (/^R\d+$/.test(metricKey) && Array.isArray(vRows[metricKey])) {
            return toNumOrZero(vRows[metricKey][mTarget]);
          }
        }
        if (ns === "cash" && metricKey) {
          if (metricKey.includes("..")) {
            const secDot = metricKey.indexOf(".");
            if (secDot > 0) {
              const sec = metricKey.slice(0, secDot);
              const rangePart = metricKey.slice(secDot + 1);
              const rangeParts = rangePart.split("..");
              if (rangeParts.length === 2 && !PROTOTYPE_KEYS.has(sec)) {
                const startRow = SEMANTIC_KEY_TO_CASH_ROW_.get(`${sec}.${rangeParts[0]}`);
                const endRow = SEMANTIC_KEY_TO_CASH_ROW_.get(`${sec}.${rangeParts[1]}`);
                if (startRow !== undefined && endRow !== undefined && startRow <= endRow) {
                  let rangeSum = 0;
                  for (let rn = startRow; rn <= endRow; rn++) {
                    if (rn === 23 || rn === 65) continue;
                    const cellVal = rowArrays.get(rn)?.[mTarget];
                    if (typeof cellVal === "number" && Number.isFinite(cellVal)) {
                      rangeSum += cellVal;
                    }
                  }
                  return rangeSum;
                }
              }
            }
          }
          const targetRowNum = SEMANTIC_KEY_TO_CASH_ROW_.get(metricKey);
          if (targetRowNum !== undefined) {
            return toNumOrZero(rowArrays.get(targetRowNum)?.[mTarget]);
          }
        }
        if (ns === "recon" && metricKey && qualPart && reconGrids) {
          const tabM = /^(\d{4})\.cell$/.exec(metricKey);
          const coordM = /^([A-Z]{1,3})(\d+)$/.exec(String(qualPart).trim().toUpperCase());
          if (tabM && coordM) {
            const monthKey = tabM[1];
            const colLet = coordM[1];
            const rowStr = coordM[2];
            const grid = reconGrids[monthKey];
            if (Array.isArray(grid)) {
              let col0 = 0;
              for (let i = 0; i < colLet.length; i++) {
                col0 = col0 * 26 + (colLet.charCodeAt(i) - 64);
              }
              col0 -= 1;
              const row0 = parseInt(rowStr, 10) - 1;
              if (row0 >= 0 && col0 >= 0) {
                return toNumOrZero(grid[row0]?.[col0]);
              }
            }
          }
        }
        return null;
      },
      { strictNoSheetCoords: true }
    );

  const evaluateAdjEntry_ = (entry, m, rowNum) => {
    const f = String(entry?.formula || "").trim();
    if (f.startsWith("=") && isCanonicalCashBlueprintFormula(f, rowNum, { monthIdx: m, isTransfers })) {
      return { ok: false, canonical: true };
    }

    const semF = String(entry?.semantic_formula || "").trim();
    if (semF && semF.startsWith("=")) {
      const ev = evalCashSemanticExpr_(semF, m);
      if (ev.ok && Number.isFinite(ev.value)) return { ok: true, value: ev.value };
    }

    if (f.startsWith("=")) {
      const arith = evalSafeArithmeticFormula_(f);
      if (arith !== null) return { ok: true, value: arith };
      const compileCol0 = m - winOff + 1;
      if (/IMPORTRANGE/i.test(f) && reconGrids && bridgeCalForCompile && m >= winOff && compileCol0 <= 36) {
        const compIr = compileA1FormulaToSemantic(f, {
          contextTab: "Cash",
          fyCalendar: bridgeCalForCompile,
          rowIndex1: rowNum || null,
          colIndex0: compileCol0,
        });
        if (
          compIr.ok &&
          compIr.semanticFormula &&
          compIr.semanticFormula.startsWith("=") &&
          Array.isArray(compIr.unresolvedRefs) &&
          compIr.unresolvedRefs.length === 0
        ) {
          const evIr = evalCashSemanticExpr_(compIr.semanticFormula, m);
          if (evIr.ok && Number.isFinite(evIr.value)) {
            return { ok: true, value: evIr.value };
          }
        }
      }
      const tryCompileAndEvalNonImport_ = () => {
        if (!f.toUpperCase().includes("IMPORTRANGE") && bridgeCalForCompile && m >= winOff && compileCol0 <= 36) {
          const comp = compileA1FormulaToSemantic(f, {
            contextTab: "Cash",
            fyCalendar: bridgeCalForCompile,
            rowIndex1: rowNum || null,
            colIndex0: compileCol0,
          });
          if (
            comp.ok &&
            comp.semanticFormula &&
            comp.semanticFormula.startsWith("=") &&
            comp.kind !== "literal" &&
            comp.kind !== "standard_template" &&
            comp.kind !== "importrange" &&
            Array.isArray(comp.unresolvedRefs) &&
            comp.unresolvedRefs.length === 0
          ) {
            const evFallback = evalCashSemanticExpr_(comp.semanticFormula, m);
            if (evFallback.ok && Number.isFinite(evFallback.value)) {
              return { ok: true, value: evFallback.value };
            }
          }
        }
        return null;
      };
      const rawIsFormulaText = typeof entry.raw_value === "string" && entry.raw_value.trim().startsWith("=");
      const parsedRawNum =
        !rawIsFormulaText && !isBlankCell_(entry.raw_value)
          ? typeof entry.raw_value === "number"
            ? entry.raw_value
            : Number(String(entry.raw_value).replace(/[£$€,\s]/g, ""))
          : NaN;
      const hasUsableRawNum = Number.isFinite(parsedRawNum);
      const hasUsableNumericCol = typeof entry.numeric_value === "number" && Number.isFinite(entry.numeric_value);
      const hasCachedNumeric = hasUsableRawNum || hasUsableNumericCol;
      const preferLiveCompileBeforeCached =
        winOff > 0 || /[A-Za-z0-9_]+!/.test(f) || !hasCachedNumeric || rawIsFormulaText;
      if (preferLiveCompileBeforeCached) {
        const liveRes = tryCompileAndEvalNonImport_();
        if (liveRes) return liveRes;
      }
      // Prefer cached raw_value / numeric_value when unrolled same-tab formula lacks semantic_formula or IMPORTRANGE reconGrids unavailable
      if (hasUsableRawNum) {
        return { ok: true, value: parsedRawNum };
      }
      if (hasUsableNumericCol) {
        return { ok: true, value: entry.numeric_value };
      }
      if (!preferLiveCompileBeforeCached) {
        const liveRes = tryCompileAndEvalNonImport_();
        if (liveRes) return liveRes;
      }
      return { ok: false };
    }

    // No formula: explicit static override, explicit cleared cell, or vacuous null tombstone on formula-driven rows
    if (!isBlankCell_(entry.raw_value)) {
      return { ok: true, value: toNumOrZero(entry.raw_value) };
    }
    if (typeof entry.numeric_value === "number" && Number.isFinite(entry.numeric_value)) {
      return { ok: true, value: entry.numeric_value };
    }
    if (
      entry.raw_value === "" ||
      rowNum === 36 ||
      cashStaticMeta?.clearedCells?.has(`${rowNum}:${m}`)
    ) {
      return { ok: true, cleared: true, value: "" };
    }
    return { ok: false };
  };

  const resolveOverride = (rowNum, m, defaultVal, { blankWhenEmpty = false } = {}) => {
    const entry = adjMap.get(`${rowNum}:${m}`);
    if (!entry) {
      const extraOv = cashStaticMeta?.extraStaticOverrides;
      const k = `${rowNum}:${m}`;
      if (extraOv && Object.prototype.hasOwnProperty.call(extraOv, k)) {
        return toNumOrZero(extraOv[k]);
      }
      return defaultVal;
    }
    const res = evaluateAdjEntry_(entry, m, rowNum);
    if (res.ok) {
      if (res.cleared) return "";
      return res.value;
    }
    return defaultVal;
  };

  const hasM0Canonical = (rowNum) => {
    const e = adjMap.get(`${rowNum}:0`);
    return Boolean(e && isCanonicalCashBlueprintFormula(e.formula, rowNum));
  };

  for (let m = 0; m < totalMonths; m++) {
    const c = calcsRollups[m] || {};

    // Primary Opening Balance `R4`
    let r4 = 0;
    const isWindowStartR4 = m === 0 || (winOff > 0 && m === winOff && adjMap.has(`4:${m}`));
    if (isWindowStartR4) {
      const prevActual0 = m === 0 ? "" : rowArrays.get(36)[m - 1];
      const defaultR4 = m === 0
        ? 0
        : prevActual0 !== "" && prevActual0 !== null && prevActual0 !== undefined
          ? toNumOrZero(prevActual0)
          : toNumOrZero(rowArrays.get(34)[m - 1]);
      r4 = resolveOverride(4, m, defaultR4);
    } else {
      const prevActual = rowArrays.get(36)[m - 1];
      r4 = prevActual !== "" && prevActual !== null && prevActual !== undefined ? toNumOrZero(prevActual) : toNumOrZero(rowArrays.get(34)[m - 1]);
    }
    rowArrays.get(4)[m] = r4;

    // Primary Core Lines
    const def6 = m === 0 && !(hasM0Canonical(6) || cashStaticMeta?.m0HasR6Formula) ? 0 : toNumOrZero(c.confirmed_cash_in);
    const def8 = m === 0 && !hasM0Canonical(8) ? 0 : -toNumOrZero(outgoingsResult?.R8?.[m]);
    const def10 = -toNumOrZero(outgoingsResult?.R118?.[m]);
    const def12 =
      m === 0 && !hasM0Canonical(12)
        ? 0
        : isNotesMeta
          ? -toNumOrZero(outgoingsResult?.R247?.[m])
          : -toNumOrZero(outgoingsResult?.R246?.[m]);
    const def14 = -toNumOrZero(c.confirmed_direct_costs_out);
    const def16 = m === 0 && !hasM0Canonical(16) ? 0 : -toNumOrZero(outgoingsResult?.R250?.[m]);

    let def19 = 0;
    if (m > 0) {
      if (isTransfers) def19 = floorNegTax(toNumOrZero(pRows.R63?.[m - 1]));
      else if (m === 8) def19 = 0;
      else if (m >= 20 && (m - 8) % 12 === 0) {
        const prevFyIdx = (m - 8) / 12 - 1;
        def19 = floorNegTax(toNumOrZero(pFy[prevFyIdx]?.R63));
      }
    }

    let def21 = 0;
    if (m === 0) {
      if (hasM0Canonical(21) && !isTransfers) {
        def21 = isAccrualVat ? toNumOrZero(vRows.R32?.[0]) : toNumOrZero(vRows.R34?.[0]);
      }
    } else if (isTransfers) {
      def21 = isAccrualVat ? -toNumOrZero(vRows.R8?.[m - 1]) : -toNumOrZero(vRows.R22?.[m - 1]);
    } else {
      def21 = isAccrualVat ? toNumOrZero(vRows.R32?.[m]) : toNumOrZero(vRows.R34?.[m]);
    }

    // Evaluate primary core rows BEFORE adjustment rows so same-month semantic references (e.g. R20 -> R19+R21) see core values
    const r6 = resolveOverride(6, m, def6);
    rowArrays.get(6)[m] = r6;
    const r8 = resolveOverride(8, m, def8);
    rowArrays.get(8)[m] = r8;
    const r10 = resolveOverride(10, m, def10);
    rowArrays.get(10)[m] = r10;
    const r12 = resolveOverride(12, m, def12);
    rowArrays.get(12)[m] = r12;
    const r14 = resolveOverride(14, m, def14);
    rowArrays.get(14)[m] = r14;
    const r16 = resolveOverride(16, m, def16);
    rowArrays.get(16)[m] = r16;
    const r19 = resolveOverride(19, m, def19);
    rowArrays.get(19)[m] = r19;
    const r21 = resolveOverride(21, m, def21);
    rowArrays.get(21)[m] = r21;
    const suppressVatMarker = v91
      ? isTransfers || taxMethod.toLowerCase() === "accrual"
      : taxMethod.toLowerCase() === "accrual";
    const r23 =
      cashStaticMeta?.clearedCells?.has(`23:${m}`) || suppressVatMarker
        ? ""
        : vatQIdx === (m % 3) + 1
          ? "VAT"
          : "";
    rowArrays.get(23)[m] = r23;
    const r24 = resolveOverride(24, m, toNumOrZero(outgoingsResult?.R273?.[m]));
    rowArrays.get(24)[m] = r24;
    const r26 = resolveOverride(26, m, -toNumOrZero(outgoingsResult?.R293?.[m]));
    rowArrays.get(26)[m] = r26;

    const r7 = resolveOverride(7, m, 0);
    rowArrays.get(7)[m] = r7;
    const r9 = resolveOverride(9, m, 0);
    rowArrays.get(9)[m] = r9;
    const r11 = resolveOverride(11, m, 0);
    rowArrays.get(11)[m] = r11;
    const r13 = resolveOverride(13, m, 0);
    rowArrays.get(13)[m] = r13;
    const r15 = resolveOverride(15, m, 0);
    rowArrays.get(15)[m] = r15;
    const r17 = resolveOverride(17, m, 0);
    rowArrays.get(17)[m] = r17;
    const r20 = resolveOverride(20, m, 0);
    rowArrays.get(20)[m] = r20;
    const r22 = resolveOverride(22, m, 0);
    rowArrays.get(22)[m] = r22;
    const r25 = resolveOverride(25, m, 0);
    rowArrays.get(25)[m] = r25;
    const r27 = resolveOverride(27, m, 0);
    rowArrays.get(27)[m] = r27;
    const r29 = resolveOverride(29, m, 0);
    rowArrays.get(29)[m] = r29;
    const r30 = resolveOverride(30, m, 0);
    rowArrays.get(30)[m] = r30;

    const primSet = { 6: r6, 7: r7, 8: r8, 9: r9, 10: r10, 11: r11, 12: r12, 13: r13, 14: r14, 15: r15, 16: r16, 17: r17, 19: r19, 20: r20, 21: r21, 22: r22, 23: r23, 24: r24, 25: r25, 26: r26, 27: r27, 29: r29, 30: r30 };
    for (const rn of extraPrimaryRowNums) {
      if (!Object.prototype.hasOwnProperty.call(primSet, rn)) {
        const val = resolveOverride(rn, m, 0);
        primSet[rn] = val;
        rowArrays.get(rn)[m] = val;
      }
    }

    // Bounded 2-pass convergence over custom primary formula overrides so core->adj and adj->core/adj->adj same-month refs converge
    const primDefMap = {
      4: 0,
      6: def6,
      8: def8,
      10: def10,
      12: def12,
      14: def14,
      16: def16,
      19: def19,
      21: def21,
      24: toNumOrZero(outgoingsResult?.R273?.[m]),
      26: -toNumOrZero(outgoingsResult?.R293?.[m]),
    };
    const primCandidates = [...new Set([
      ...(isWindowStartR4 ? [4] : []),
      6, 8, 10, 12, 14, 16, 19, 21, 24, 26,
      7, 9, 11, 13, 15, 17, 20, 22, 25, 27, 29, 30,
      ...extraPrimaryRowNums,
    ])];
    for (let pass = 0; pass < 2; pass++) {
      for (const rn of primCandidates) {
        const entry = adjMap.get(`${rn}:${m}`);
        if (!entry) continue;
        const f = String(entry.formula || "").trim();
        if (!f.startsWith("=") || isCanonicalCashBlueprintFormula(f, rn, { monthIdx: m, isTransfers })) continue;
        const nextVal = resolveOverride(rn, m, Object.prototype.hasOwnProperty.call(primDefMap, rn) ? primDefMap[rn] : 0);
        rowArrays.get(rn)[m] = nextVal;
        if (rn === 4 && isWindowStartR4) r4 = nextVal;
        if (Object.prototype.hasOwnProperty.call(primSet, rn)) primSet[rn] = nextVal;
      }
    }

    let r32 = 0;
    for (let rn = 5; rn <= 31; rn++) {
      const v = Object.prototype.hasOwnProperty.call(primSet, rn) ? primSet[rn] : 0;
      rowArrays.get(rn)[m] = v;
      if (rn !== 23 && typeof v === "number") r32 += v;
    }
    const r34 = r4 + r32;
    rowArrays.get(32)[m] = r32;
    rowArrays.get(34)[m] = r34;

    const r36 = resolveOverride(36, m, "", { blankWhenEmpty: true });
    rowArrays.get(36)[m] = r36;
    rowArrays.get(37)[m] = r36 === "" ? "" : toNumOrZero(r36) - r34;

    // Secondary Opening Balance `R45`
    let r45 = 0;
    const isWindowStartR45 = m === 0 || (winOff > 0 && m === winOff);
    if (m === 0) {
      r45 = resolveOverride(45, 0, r4);
    } else {
      const prevActual = rowArrays.get(36)[m - 1];
      const defaultR45 = prevActual !== "" && prevActual !== null && prevActual !== undefined ? toNumOrZero(prevActual) : toNumOrZero(rowArrays.get(76)[m - 1]);
      r45 = isWindowStartR45 ? resolveOverride(45, m, defaultR45) : defaultR45;
    }
    rowArrays.get(45)[m] = r45;

    // Secondary Core Lines (`R47..R72`)
    const def48 = toNumOrZero(c.pipeline_cash_in);
    const def54 = isNotesMeta ? -toNumOrZero(outgoingsResult?.R243?.[m]) : -toNumOrZero(outgoingsResult?.R242?.[m]);
    const def56 = -toNumOrZero(c.confirmed_direct_costs_out) - toNumOrZero(c.pipeline_direct_costs_out);

    let def61 = 0;
    if (m > 0) {
      if (isTransfers) def61 = floorNegTax(toNumOrZero(pRows.R58?.[m - 1]));
      else if (m === 8) def61 = 0;
      else if (m >= 20 && (m - 8) % 12 === 0) {
        const prevFyIdx = (m - 8) / 12 - 1;
        def61 = floorNegTax(toNumOrZero(pFy[prevFyIdx]?.R63)); // v9.1 floors negative tax at 0; v9.0 verbatim -$T$63, -$AI$63, ...
      }
    }

    let def63 = 0;
    if (m === 0) {
      if (hasM0Canonical(63) && !isTransfers) {
        def63 = isAccrualVat ? toNumOrZero(vRows.R33?.[0]) : toNumOrZero(vRows.R35?.[0]);
      }
    } else if (isTransfers) {
      def63 = isAccrualVat ? -toNumOrZero(vRows.R15?.[m - 1]) : -toNumOrZero(vRows.R29?.[m - 1]);
    } else {
      def63 = isAccrualVat ? toNumOrZero(vRows.R33?.[m]) : toNumOrZero(vRows.R35?.[m]);
    }

    // Evaluate secondary core rows BEFORE secondary adjustment rows (reading mirrored primary values from rowArrays)
    const s47 = resolveOverride(47, m, rowArrays.get(6)[m]); rowArrays.get(47)[m] = s47;
    const s48 = resolveOverride(48, m, def48); rowArrays.get(48)[m] = s48;
    const s50 = resolveOverride(50, m, rowArrays.get(8)[m]); rowArrays.get(50)[m] = s50;
    const s52 = resolveOverride(52, m, rowArrays.get(10)[m]); rowArrays.get(52)[m] = s52;
    const s54 = resolveOverride(54, m, def54); rowArrays.get(54)[m] = s54;
    const s56 = resolveOverride(56, m, def56); rowArrays.get(56)[m] = s56;
    const s58 = resolveOverride(58, m, rowArrays.get(16)[m]); rowArrays.get(58)[m] = s58;
    const s61 = resolveOverride(61, m, def61); rowArrays.get(61)[m] = s61;
    const s63 = resolveOverride(63, m, def63); rowArrays.get(63)[m] = s63;
    const s65 = cashStaticMeta?.clearedCells?.has(`65:${m}`) ? "" : resolveOverride(65, m, rowArrays.get(23)[m]); rowArrays.get(65)[m] = s65;
    const s66 = resolveOverride(66, m, rowArrays.get(24)[m]); rowArrays.get(66)[m] = s66;
    const s68 = resolveOverride(68, m, rowArrays.get(26)[m]); rowArrays.get(68)[m] = s68;

    const s49 = resolveOverride(49, m, rowArrays.get(7)[m]); rowArrays.get(49)[m] = s49;
    const s51 = resolveOverride(51, m, rowArrays.get(9)[m]); rowArrays.get(51)[m] = s51;
    const s53 = resolveOverride(53, m, rowArrays.get(11)[m]); rowArrays.get(53)[m] = s53;
    const s55 = resolveOverride(55, m, rowArrays.get(13)[m]); rowArrays.get(55)[m] = s55;
    const s57 = resolveOverride(57, m, rowArrays.get(15)[m]); rowArrays.get(57)[m] = s57;
    const s59 = resolveOverride(59, m, rowArrays.get(17)[m]); rowArrays.get(59)[m] = s59;
    const s62 = resolveOverride(62, m, rowArrays.get(20)[m]); rowArrays.get(62)[m] = s62;
    const s64 = resolveOverride(64, m, rowArrays.get(22)[m]); rowArrays.get(64)[m] = s64;
    const s67 = resolveOverride(67, m, rowArrays.get(25)[m]); rowArrays.get(67)[m] = s67;
    const s69 = resolveOverride(69, m, rowArrays.get(27)[m]); rowArrays.get(69)[m] = s69;
    const s71 = resolveOverride(71, m, rowArrays.get(29)[m]); rowArrays.get(71)[m] = s71;
    const s72 = resolveOverride(72, m, rowArrays.get(30)[m]); rowArrays.get(72)[m] = s72;

    const secSet = {
      47: s47, 48: s48, 49: s49, 50: s50, 51: s51, 52: s52, 53: s53, 54: s54,
      55: s55, 56: s56, 57: s57, 58: s58, 59: s59, 61: s61, 62: s62, 63: s63,
      64: s64, 65: s65, 66: s66, 67: s67, 68: s68, 69: s69, 71: s71, 72: s72,
    };
    for (const rn of extraSecondaryRowNums) {
      if (!Object.prototype.hasOwnProperty.call(secSet, rn)) {
        const val = resolveOverride(rn, m, 0);
        secSet[rn] = val;
        rowArrays.get(rn)[m] = val;
      }
    }

    // Bounded 2-pass convergence over custom secondary formula overrides
    const secDefMap = {
      45: r45,
      47: rowArrays.get(6)[m],
      48: def48,
      49: rowArrays.get(7)[m],
      50: rowArrays.get(8)[m],
      51: rowArrays.get(9)[m],
      52: rowArrays.get(10)[m],
      53: rowArrays.get(11)[m],
      54: def54,
      55: rowArrays.get(13)[m],
      56: def56,
      57: rowArrays.get(15)[m],
      58: rowArrays.get(16)[m],
      59: rowArrays.get(17)[m],
      61: def61,
      62: rowArrays.get(20)[m],
      63: def63,
      64: rowArrays.get(22)[m],
      66: rowArrays.get(24)[m],
      67: rowArrays.get(25)[m],
      68: rowArrays.get(26)[m],
      69: rowArrays.get(27)[m],
      71: rowArrays.get(29)[m],
      72: rowArrays.get(30)[m],
    };
    const secCandidates = [...new Set([
      ...(isWindowStartR45 ? [45] : []),
      47, 48, 49, 50, 51, 52, 53, 54, 55, 56, 57, 58, 59,
      61, 62, 63, 64, 66, 67, 68, 69, 71, 72,
      ...extraSecondaryRowNums,
    ])];
    for (let pass = 0; pass < 2; pass++) {
      for (const rn of secCandidates) {
        const entry = adjMap.get(`${rn}:${m}`);
        if (!entry) continue;
        const f = String(entry.formula || "").trim();
        if (!f.startsWith("=") || isCanonicalCashBlueprintFormula(f, rn, { monthIdx: m, isTransfers })) continue;
        const nextVal = resolveOverride(rn, m, Object.prototype.hasOwnProperty.call(secDefMap, rn) ? secDefMap[rn] : 0);
        rowArrays.get(rn)[m] = nextVal;
        if (rn === 45 && isWindowStartR45) r45 = nextVal;
        if (Object.prototype.hasOwnProperty.call(secSet, rn)) secSet[rn] = nextVal;
      }
    }

    let r74 = 0;
    for (let rn = 46; rn <= 73; rn++) {
      const v = Object.prototype.hasOwnProperty.call(secSet, rn) ? secSet[rn] : 0;
      rowArrays.get(rn)[m] = v;
      if (rn !== 65 && typeof v === "number") r74 += v;
    }
    rowArrays.get(74)[m] = r74;
    rowArrays.get(76)[m] = r45 + r74;
  }

  const rows = {};
  for (const [rn, arr] of rowArrays.entries()) {
    rows[`R${rn}`] = arr;
  }
  return { rows };
}

const SEMANTIC_KEY_TO_CASH_ROW_ = new Map(
  Object.entries(CASH_ROW_TO_SEMANTIC).map(([rnStr, info]) => [
    `${info.section}.${info.lineKey}`,
    Number(rnStr),
  ])
);

// ============================================================================
// 6. YEAR0 DATA (`Year0Data` tab, R1..R82)
// ============================================================================

export function computeYear0({ year0Lines = [], tenantKeyInfo = /** @type {Record<string, any>} */ ({}) } = {}) {
  const isIncome = String(tenantKeyInfo.revenue_or_income_mode || "Revenue").trim().toLowerCase() === "income";
  const isContrDC = String(tenantKeyInfo.direct_costs_mode || "Contractors").trim().toLowerCase() === "contractors";
  const useGpNo = isNo_(tenantKeyInfo.use_gross_profit_method);

  const byRowIdx = new Map();
  for (const r of year0Lines || []) {
    if (r && Number.isInteger(Number(r.row_index))) byRowIdx.set(Number(r.row_index), r);
  }

  const get12 = (rowNum, startCol = 6) => {
    const rec = byRowIdx.get(rowNum);
    const out = new Array(12).fill(0);
    if (!rec) return out;
    const src = startCol === 6 && Array.isArray(rec.fy0_months) ? rec.fy0_months : rec.raw_row;
    const offset = startCol === 6 && Array.isArray(rec.fy0_months) ? 0 : startCol;
    for (let i = 0; i < 12; i++) {
      out[i] = toNumOrZero(src?.[offset + i]);
    }
    return out;
  };

  // BE73..BP73 = SUM(BE55..BE72) (cols 56..67 on raw_row)
  const hasRow73 = byRowIdx.has(73);
  const col73 = new Array(12).fill(0);
  for (let rn = 55; rn <= 72; rn++) {
    const vals = get12(rn, 56);
    for (let m = 0; m < 12; m++) col73[m] += vals[m];
  }

  const r4 = get12(4);
  const r5 = get12(5);
  const r6 = get12(6);
  const r7 = get12(7);
  const r8 = get12(8);
  const r12 = get12(12);
  const r15 = get12(15);
  const r17 = get12(17);
  const r19 = get12(19);
  const r23 = get12(23);
  const r24 = get12(24);
  const r25 = get12(25);

  const getRawOrBlank12 = (rowNum, fallbackArr) => {
    const rec = byRowIdx.get(rowNum);
    if (!rec) return fallbackArr;
    const src = Array.isArray(rec.fy0_months) ? rec.fy0_months : rec.raw_row;
    const offset = Array.isArray(rec.fy0_months) ? 0 : 6;
    const out = new Array(12);
    for (let i = 0; i < 12; i++) {
      const raw = src?.[offset + i];
      out[i] = isBlankCell_(raw) ? "" : toNumOrZero(raw);
    }
    return out;
  };

  let r9 = new Array(12).fill(0);
  let r13 = new Array(12).fill("");
  let r14 = new Array(12).fill("");
  let r16 = new Array(12).fill("");
  let r18 = new Array(12).fill("");
  let r20 = new Array(12).fill("");
  let r26 = new Array(12).fill(0);
  let r28 = new Array(12).fill("");
  let r30 = new Array(12).fill(0);
  let r32 = new Array(12).fill("");
  let r34 = new Array(12).fill("");

  for (let m = 0; m < 12; m++) {
    r9[m] = r4[m] + r5[m] + r6[m] + r7[m] + r8[m];
    r13[m] = useGpNo ? "" : (isIncome || isContrDC ? (hasRow73 || col73[m] !== 0 ? col73[m] : "") : 0);
    r14[m] = useGpNo ? "" : (isIncome || isContrDC ? "" : col73[m]);
    r16[m] = useGpNo ? "" : r12[m] + toNumOrZero(r13[m]) + toNumOrZero(r14[m]) + r15[m];
    r18[m] = useGpNo ? "" : r9[m] - toNumOrZero(r16[m]);
    r20[m] = useGpNo || r9[m] === 0 ? "" : toNumOrZero(r18[m]) / r9[m];

    r26[m] = r23[m] + r24[m] + r25[m];
    r28[m] = r9[m] === 0 ? "" : r26[m] / r9[m];
    r30[m] = useGpNo ? r9[m] - r26[m] : toNumOrZero(r18[m]) - r26[m];
    r32[m] = calcSignedMargin(r30[m], r9[m], true);
    r34[m] = r9[m] === 0 ? "" : useGpNo ? r23[m] / r9[m] : (r12[m] + r23[m]) / r9[m];
  }

  // Some legacy tenants (e.g. Eleven, Orinoco) pasted static Year0Data P&L summary totals rather than row formulas
  let usedStaticDeviation = false;
  const hasCol73 = col73.some((v) => Math.abs(v) > 0.005);
  if (!hasCol73) {
    const st9 = get12(9);
    const st16 = get12(16);
    const st18 = get12(18);
    const st26 = get12(26);
    const st30 = get12(30);
    const hasStaticDeviation =
      Array.from({ length: 12 }, (_, m) => m).some(
        (m) =>
          (byRowIdx.has(9) && Math.abs(st9[m] - r9[m]) > 0.01) ||
          (!useGpNo && byRowIdx.has(16) && Math.abs(st16[m] - toNumOrZero(r16[m])) > 0.01) ||
          (!useGpNo && byRowIdx.has(18) && Math.abs(st18[m] - toNumOrZero(r18[m])) > 0.01) ||
          (byRowIdx.has(26) && Math.abs(st26[m] - r26[m]) > 0.01) ||
          (byRowIdx.has(30) && Math.abs(st30[m] - r30[m]) > 0.01)
      );
    if (hasStaticDeviation) {
      usedStaticDeviation = true;
      r9 = getRawOrBlank12(9, r9);
      r13 = getRawOrBlank12(13, r13);
      r14 = getRawOrBlank12(14, r14);
      r16 = getRawOrBlank12(16, r16);
      r18 = getRawOrBlank12(18, r18);
      r20 = getRawOrBlank12(20, r20);
      r26 = getRawOrBlank12(26, r26);
      r28 = getRawOrBlank12(28, r28);
      r30 = getRawOrBlank12(30, r30);
      r32 = getRawOrBlank12(32, r32);
      r34 = getRawOrBlank12(34, r34);
    }
  }

  const sum12 = (arr) => arr.reduce((acc, v) => acc + toNumOrZero(v), 0);
  let totals = {};
  if (!usedStaticDeviation) {
    const t9 = sum12(r9);
    const t12 = sum12(r12);
    const t23 = sum12(r23);
    const t26 = sum12(r26);
    const t30 = sum12(r30);
    const t13 = useGpNo ? "" : sum12(r13);
    const t14 = useGpNo ? "" : sum12(r14);
    const t16 = useGpNo ? "" : sum12(r16);
    const t18 = useGpNo ? "" : sum12(r18);
    const t20 = useGpNo || t9 === 0 ? "" : t18 / t9;
    const t28 = t9 === 0 ? "" : t26 / t9;
    const t32 = calcSignedMargin(t30, t9, true);
    const t34 = t9 === 0 ? "" : useGpNo ? t23 / t9 : (t12 + t23) / t9;
    totals = { R9: t9, R13: t13, R14: t14, R16: t16, R18: t18, R20: t20, R26: t26, R28: t28, R30: t30, R32: t32, R34: t34 };
  }

  // Quarterly R47, R49, R51, R53, R55, R57, R59 (cols G(0), J(3), M(6), P(9))
  const qSum = (arr) => {
    const out = new Array(12).fill("");
    for (let q = 0; q < 4; q++) {
      const s = q * 3;
      out[s] = toNumOrZero(arr[s]) + toNumOrZero(arr[s + 1]) + toNumOrZero(arr[s + 2]);
    }
    return out;
  };
  const r47 = qSum(r9);
  const r49 = qSum(r16);
  const r51 = qSum(r18);
  const r53 = r47.map((v, idx) => (v === "" ? "" : useGpNo ? "" : v === 0 ? "" : toNumOrZero(r51[idx]) / v));
  const r55 = qSum(r26);
  const r57 = qSum(r30);
  const r59 = r47.map((v, idx) => (v === "" ? "" : calcSignedMargin(toNumOrZero(r57[idx]), v, true)));

  return {
    rows: { R9: r9, R13: r13, R14: r14, R16: r16, R18: r18, R20: r20, R26: r26, R28: r28, R30: r30, R32: r32, R34: r34, R47: r47, R49: r49, R51: r51, R53: r53, R55: r55, R57: r57, R59: r59, R73_col56: col73 },
    totals,
  };
}
