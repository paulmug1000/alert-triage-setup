import { getSupabaseAdmin, fetchAllPagedRows } from "./supabaseClient.js";
import { toPositiveRowNum } from "../utils/rowNumHelpers.js";
import { colLetterToNum } from "./sheetUtils.js";
import { sanitizeFormulaInput } from "./userPermissions.js";
import { normalizeCellForStorage } from "./utils/sheetValueUtils.js";
import { sanitizeCashAdjustmentInput } from "./cashflowReconService.js";
import {
  saveClientCashBankBreakdownMonth,
  deleteClientCashBankBreakdownMonth,
  sanitizeBreakdownAccounts,
  buildRow36FormulaFromAccounts,
} from "./cashBankBreakdownService.js";
import { formatMoney as universalFormatMoney } from "./deepDiveHelper.js";
import { evaluateSafeArithmetic, isCashCellEditable } from "../utils/helpers.js";
import { resolveCashRowKeyToNum } from "../utils/cashRowKeys.js";
import { buildCashSemanticKeys_ } from "./relationalInputsService.js";
import { convertColMapToYmMap, splitEntityFormulasAndNotes, syncJobBridgeLayoutAfterDirectWrite } from "./phase8BridgeLayoutService.js";
import { commitDirectRelationalProjectionToEngine_, resolveStage2WriteMode_ } from "./masterEngineService.js";
import { loadTenantFinancialTabMeta, patchTenantFinancialTabMeta } from "./stage6SchemaStatus.js";
import { loadTenantKeyInfo, computeFyCalendar, computeDualFyCalendars, MONTHLY_36_BAND_COLS } from "./tenantKeyInfoService.js";
import { checkDirectCostsV2SchemaStatus } from "./directCostsV2SchemaStatus.js";
import { resolveNbDualDirectCostsPctUpdate } from "./directCostsV2JobReadWriteHelpers.js";
import { detectNonJobExternalFormulaConflicts_, recordNonJobFormulaOverrides_ } from "./formulaOverrideHelper.js";
import {
  DANGEROUS_FORMULA_FN_RE,
  NBTF_MONTHLY_COL_SET,
  UUID_REGEX,
  applyNormalizedCellWrite_,
  colIdxToLetter_,
  getLiveClientTabGrid_,
  isDirectRelationalWriteEnabled,
  mergePreservedOutOfWindowYmMap_,
  parseHeaderYearMonth_,
  parseMonthlyHeaderColMap_,
  parseNullableNumeric_,
  resolveDirectWriteContext_,
} from "./relationalWorkspaceCore.js";
import {
  ISO_YM_RE,
  PROTOTYPE_KEYS as TARGET_PROTOTYPE_KEYS,
  computeDerivedNbA12Flag,
  normalizeTargetsConfig,
  parseFiniteTargetNumber,
} from "../utils/clientTargetsHelper.js";
import {
  hydrateEntityFormulasAndNotes_,
  loadClientYmLookups_,
  resolveMonthlyColIdx_,
  resolveSemanticMonthlyColMap_,
} from "./relationalWorkspaceInputsService.js";

// ============================================================================
// NB TO FIND DIRECT WRITERS
// ============================================================================

function addMonthsUtc_(ym, deltaMonths = 0) {
  if (!ISO_YM_RE.test(String(ym || "").trim())) return "";
  const [y, m] = String(ym).trim().split("-").map(Number);
  const dt = new Date(Date.UTC(y, m - 1 + Number(deltaMonths || 0), 1));
  return `${dt.getUTCFullYear()}-${String(dt.getUTCMonth() + 1).padStart(2, "0")}`;
}

function resolveExtendedNbtfFyStartYms_(nbtfColToYm, fyCount = 3) {
  // bridge-36m-only: anchor 3-FY Google Sheet Bridge NBtoFind columns (G/V/AK); extends to fyCount for FY4+
  const bridgeYms = [6, 21, 36]
    .map((c) => nbtfColToYm.get(c))
    .filter((ym) => ym && ISO_YM_RE.test(ym));
  const targetCount = Math.min(10, Math.max(3, Number(fyCount) || 3));
  if (targetCount > 3 && bridgeYms[0] && ISO_YM_RE.test(bridgeYms[0])) {
    return Array.from({ length: targetCount }, (_, idx) =>
      idx < bridgeYms.length ? bridgeYms[idx] : addMonthsUtc_(bridgeYms[0], idx * 12)
    );
  }
  return bridgeYms;
}

function resolveEnclosingFyStartYm_(ym, anchorFyStartYm, activeFyStartYms = []) {
  if (!ISO_YM_RE.test(ym)) return "";
  for (const fyStartYm of activeFyStartYms) {
    if (!ISO_YM_RE.test(fyStartYm)) continue;
    const [sy, sm] = fyStartYm.split("-").map(Number);
    const [y, m] = ym.split("-").map(Number);
    const diff = (y - sy) * 12 + (m - sm);
    if (diff >= 0 && diff < 12) return fyStartYm;
  }
  if (ISO_YM_RE.test(anchorFyStartYm)) {
    const [by, bm] = anchorFyStartYm.split("-").map(Number);
    const [y, m] = ym.split("-").map(Number);
    const diff = (y - by) * 12 + (m - bm);
    if (diff >= 0 && diff < 120) return addMonthsUtc_(anchorFyStartYm, Math.floor(diff / 12) * 12);
  }
  return "";
}

export async function ensureNbToFindRowDirect_(supabase, sbCtx) {
  const { data: inserted, error } = await supabase
    .from("pulse_nb_to_find")
    .insert({
      client_id: sbCtx.clientId,
      client_name: sbCtx.clientName,
      use_targets: "No",
      use_budget_for_targets: "No",
      direct_costs_pct: "0%",
      manual_revenue_targets: {},
      manual_direct_costs: {},
      total_income_targets: {},
      budget_targets: {},
      dc_calc_row: {},
      use_nb_flags: {},
      ym_manual_revenue_targets: {},
      ym_manual_direct_costs: {},
      ym_total_income_targets: {},
      ym_budget_targets: {},
      ym_use_nb_flags: {},
      reconciled_rollups: {},
      salaries_rollups: {},
      outgoings_rollups: {},
      budget_rollups: {},
      raw_cells: {},
      custom_formulas: {},
      cell_notes: {},
      field_formulas: {},
      field_notes: {},
    })
    .select("*")
    .single();
  if (error) throw new Error(`Failed initializing NBtoFind record: ${error.message}`);
  return inserted;
}

async function resolveNbtfYmLookupWithFyFallback_(sbCtx, supabase, ymLookups) {
  const ymToCol = new Map(ymLookups?.NBtoFind?.ymToCol || []);
  const colToYm = new Map(ymLookups?.NBtoFind?.colToYm || []);
  if ((ymToCol.size < 36 || colToYm.size < 36) && sbCtx?.clientId) {
    try {
      const {
        loadTenantKeyInfo,
        computeFyCalendar,
        MONTHLY_36_BAND_COLS,
        ymToMonthlyTabColIdx,
        monthlyTabColIdxToYm,
      } = await import("./tenantKeyInfoService.js");
      const tki = await loadTenantKeyInfo(sbCtx.clientId, { supabase });
      const fyCal = tki?.fyCalendar || (tki?.fy_start_date ? computeFyCalendar(tki.fy_start_date) : null);
      if (fyCal?.months?.length) {
        for (const m of fyCal.months) {
          if (!m?.ym) continue;
          const colIdx = ymToMonthlyTabColIdx(m.ym, fyCal);
          if (colIdx >= 0 && !ymToCol.has(m.ym)) {
            ymToCol.set(m.ym, colIdx);
          }
        }
        for (const colIdx of MONTHLY_36_BAND_COLS) {
          const ym = monthlyTabColIdxToYm(colIdx, fyCal);
          if (ym && !colToYm.has(colIdx)) {
            colToYm.set(colIdx, ym);
          }
        }
      }
    } catch { }
  }
  return { ymToCol, colToYm };
}

export async function saveNBToFindSettingsDirect({
  clientName,
  clientSheetId,
  useTargets = undefined,
  useBudgetForIncomeTargets = undefined,
  fyStartYm = "",
  directCostsPercentage = undefined,
  directContractorCostsPct = undefined,
  directPassthroughCostsPct = undefined,
  skipCommit = false,
}) {
  const sbCtx = await resolveDirectWriteContext_({ spreadsheetId: clientSheetId, clientName });
  if (!isDirectRelationalWriteEnabled(sbCtx, "inputs")) return { handled: false };

  const supabase = getSupabaseAdmin();
  let { data: existing, error: fetchErr } = await supabase
    .from("pulse_nb_to_find")
    .select("*")
    .eq("client_id", sbCtx.clientId)
    .maybeSingle();
  if (fetchErr) throw new Error(`Failed loading NBtoFind record: ${fetchErr.message}`);
  if (!existing?.id) {
    existing = await ensureNbToFindRowDirect_(supabase, sbCtx);
  }

  const [ymLookups, tkiSettings] = await Promise.all([
    loadClientYmLookups_(sbCtx, supabase).catch(() => null),
    loadTenantKeyInfo(sbCtx.clientId, { supabase }).catch(() => null),
  ]);
  const { ymToCol: nbtfYmToCol, colToYm: nbtfColToYm } = await resolveNbtfYmLookupWithFyFallback_(
    sbCtx,
    supabase,
    ymLookups
  );
  const rawCells = existing.raw_cells && typeof existing.raw_cells === "object" ? { ...existing.raw_cells } : {};
  const { customFormulas, cellNotes } = hydrateEntityFormulasAndNotes_(existing, {
    entityType: "nb_to_find",
    ymLookup: { ymToCol: nbtfYmToCol, colToYm: nbtfColToYm },
  });
  let updated = 0;

  let nextUseTargets = existing.use_targets || "No";
  if (useTargets !== undefined) {
    nextUseTargets = useTargets === "Yes" || useTargets === true ? "Yes" : "No";
    applyNormalizedCellWrite_(rawCells, customFormulas, "8:0", "NBtoFind", 8, 0, nextUseTargets);
    updated++;
  }

  const activeFyStartYms = resolveExtendedNbtfFyStartYms_(nbtfColToYm, Number(tkiSettings?.fy_count) || 3);
  const cleanFyStartYm = typeof fyStartYm === "string" && ISO_YM_RE.test(fyStartYm.trim()) ? fyStartYm.trim() : "";

  let nextBudRollups = existing.budget_rollups && typeof existing.budget_rollups === "object"
    ? JSON.parse(JSON.stringify(existing.budget_rollups))
    : {};
  let nextIncTargets = resolveSemanticMonthlyColMap_(existing, "ym_total_income_targets", "total_income_targets", nbtfYmToCol);
  let nextYmIncTargets = existing.ym_total_income_targets && typeof existing.ym_total_income_targets === "object"
    ? { ...existing.ym_total_income_targets }
    : {};
  let nextFieldFormulas = existing.field_formulas && typeof existing.field_formulas === "object"
    ? { ...existing.field_formulas }
    : {};
  let r10Touched = false;

  let nextUseBudget = existing.use_budget_for_targets || "No";
  if (useBudgetForIncomeTargets !== undefined) {
    const wantBudget = useBudgetForIncomeTargets === "Yes" || useBudgetForIncomeTargets === true;
    const targetsConfig = normalizeTargetsConfig(nextBudRollups.targetsConfig);
    const targetFys = cleanFyStartYm ? [cleanFyStartYm] : activeFyStartYms;
    if (!cleanFyStartYm) {
      targetsConfig.defaultUseBudget = wantBudget;
    }
    for (const fyYm of targetFys) {
      targetsConfig.useBudgetByFy[fyYm] = wantBudget;
      const [fYr, fMo] = fyYm.split("-").map(Number);
      for (let m = 0; m < 12; m++) {
        const d = new Date(Date.UTC(fYr, fMo - 1 + m, 1));
        const ym = `${d.getUTCFullYear()}-${String(d.getUTCMonth() + 1).padStart(2, "0")}`;
        const colIdx = nbtfYmToCol.get(ym);
        if (wantBudget) {
          delete nextYmIncTargets[ym];
          if (Number.isInteger(colIdx)) {
            delete rawCells[`9:${colIdx}`];
            delete nextIncTargets[String(colIdx)];
            delete customFormulas[`9:${colIdx}`];
            delete customFormulas[`fg:9:${colIdx}`];
            delete customFormulas[`total_income_targets:${colIdx}`];
          }
          delete nextFieldFormulas[`total_income_targets:${ym}`];
          delete nextFieldFormulas[`total_income_targets:ym:${ym}`];
          r10Touched = true;
        }
      }
    }

    if (!wantBudget && targetFys.length > 0) {
      const { data: dash88Row } = await supabase
        .from("pulse_financial_statements")
        .select("fy1_months, fy2_months, fy3_months")
        .eq("client_id", sbCtx.clientId)
        .eq("statement_type", "dashboard")
        .eq("row_index", 88)
        .maybeSingle();
      const dashBands = [dash88Row?.fy1_months, dash88Row?.fy2_months, dash88Row?.fy3_months];
      const budR26 = nextBudRollups?.rows?.["25"] || {};
      for (const fyYm of targetFys) {
        const fyIdxInWin = activeFyStartYms.indexOf(fyYm);
        const [fYr, fMo] = fyYm.split("-").map(Number);
        for (let m = 0; m < 12; m++) {
          const d = new Date(Date.UTC(fYr, fMo - 1 + m, 1));
          const ym = `${d.getUTCFullYear()}-${String(d.getUTCMonth() + 1).padStart(2, "0")}`;
          const existingR10 = parseFiniteTargetNumber(nextYmIncTargets[ym]);
          if (existingR10 !== null) {
            targetsConfig.customTargetsByYm[ym] = existingR10;
            continue;
          }
          const colIdx = nbtfYmToCol.get(ym);
          const dashVal = fyIdxInWin >= 0 ? parseFiniteTargetNumber(dashBands[fyIdxInWin]?.[m]) : null;
          const budVal = Number.isInteger(colIdx) ? parseFiniteTargetNumber(budR26[String(colIdx)]) : null;
          const val = Object.prototype.hasOwnProperty.call(targetsConfig.customTargetsByYm, ym)
            ? targetsConfig.customTargetsByYm[ym]
            : (dashVal !== null ? dashVal : (budVal !== null ? budVal : 0));
          targetsConfig.customTargetsByYm[ym] = val;
          nextYmIncTargets[ym] = val;
          if (Number.isInteger(colIdx)) {
            applyNormalizedCellWrite_(rawCells, customFormulas, `9:${colIdx}`, "NBtoFind", 9, colIdx, val);
            nextIncTargets[String(colIdx)] = val;
          }
          r10Touched = true;
        }
      }
    }

    const prevA12IsYes = String(existing.use_budget_for_targets || "").trim().toLowerCase() === "yes";
    nextUseBudget = computeDerivedNbA12Flag({
      targetsConfig,
      fyStartYms: activeFyStartYms,
      prevLegacyUseBudget: cleanFyStartYm ? (existing.use_budget_for_targets || "No") : (wantBudget ? "Yes" : "No"),
    });
    if (cleanFyStartYm && !prevA12IsYes && nextUseBudget === "Yes" && targetsConfig.defaultUseBudget === null) {
      targetsConfig.defaultUseBudget = false;
    }
    nextBudRollups.targetsConfig = targetsConfig;
    applyNormalizedCellWrite_(rawCells, customFormulas, "11:0", "NBtoFind", 11, 0, nextUseBudget);
    updated++;
  }

  const existingContrRatio = existing.direct_contractor_costs_pct ?? existing.field_notes?._directContractorCostsPct;
  const existingPtRatio = existing.direct_passthrough_costs_pct ?? existing.field_notes?._directPassthroughCostsPct;
  const nbDcRes = resolveNbDualDirectCostsPctUpdate({
    existingPct: existing.direct_costs_pct || "0%",
    existingContractorPct: existingContrRatio !== undefined && existingContrRatio !== null ? Number(existingContrRatio) * 100 : 0,
    existingPassthroughPct: existingPtRatio !== undefined && existingPtRatio !== null ? Number(existingPtRatio) * 100 : 0,
    directCostsPercentage, directContractorCostsPct, directPassthroughCostsPct });
  const nextDcPct = nbDcRes.nextDcPct;
  if (nbDcRes.changed) { applyNormalizedCellWrite_(rawCells, customFormulas, "20:0", "NBtoFind", 20, 0, nextDcPct); updated++; }

  if (updated === 0) return { handled: true, success: true, updated: 0 };

  const splitNb = splitEntityFormulasAndNotes({
    entityType: "nb_to_find",
    record: {
      custom_formulas: customFormulas,
      cell_notes: cellNotes,
      field_formulas: nextFieldFormulas,
      field_notes: existing.field_notes,
    },
    tabName: "NBtoFind",
    colToYm: nbtfColToYm,
  });

  const updatePatch = {
    use_targets: nextUseTargets,
    use_budget_for_targets: nextUseBudget,
    direct_costs_pct: nextDcPct,
    raw_cells: rawCells,
    custom_formulas: customFormulas,
    cell_notes: cellNotes,
    field_formulas: splitNb.fieldFormulas,
    field_notes: nbDcRes.hasDualPcts
      ? { ...(splitNb.fieldNotes || {}), _directContractorCostsPct: nbDcRes.contrRatio, _directPassthroughCostsPct: nbDcRes.ptRatio }
      : splitNb.fieldNotes,
  };
  if (nbDcRes.hasDualPcts) {
    const v10NbSt = await checkDirectCostsV2SchemaStatus({ supabase }).catch(() => ({ nbToFindReady: false }));
    if (v10NbSt.nbToFindReady) {
      updatePatch.direct_contractor_costs_pct = nbDcRes.contrRatio;
      updatePatch.direct_passthrough_costs_pct = nbDcRes.ptRatio;
    }
  }
  if (useBudgetForIncomeTargets !== undefined) {
    updatePatch.budget_rollups = nextBudRollups;
    if (r10Touched) {
      updatePatch.total_income_targets = nextIncTargets;
      updatePatch.ym_total_income_targets = mergePreservedOutOfWindowYmMap_(
        nextYmIncTargets,
        convertColMapToYmMap(nextIncTargets, nbtfColToYm),
        nbtfYmToCol
      );
      if (useBudgetForIncomeTargets === "Yes" || useBudgetForIncomeTargets === true) {
        for (const fyYm of (cleanFyStartYm ? [cleanFyStartYm] : activeFyStartYms)) {
          const [fYr, fMo] = fyYm.split("-").map(Number);
          for (let m = 0; m < 12; m++) {
            const d = new Date(Date.UTC(fYr, fMo - 1 + m, 1));
            const ym = `${d.getUTCFullYear()}-${String(d.getUTCMonth() + 1).padStart(2, "0")}`;
            delete updatePatch.ym_total_income_targets[ym];
          }
        }
      }
    }
  }

  const { error } = await supabase
    .from("pulse_nb_to_find")
    .update(updatePatch)
    .eq("id", existing.id);
  if (error) throw new Error(`Failed updating NBtoFind settings: ${error.message}`);

  if (!skipCommit) {
    await commitDirectRelationalProjectionToEngine_(sbCtx, ["NBtoFind", "Dashboard"], {
      skipPrimaryRelationalInputsSync: true,
      deferComparisonRecompute: true,
    });
  }
  return { handled: true, success: true, updated, affectedTabs: ["NBtoFind", "Dashboard"] };
}

export async function saveNBToFindMonthlyValuesDirect({
  clientName,
  clientSheetId,
  sheetRow = undefined,
  fieldKey = null,
  monthlyValues = undefined,
  cellNotes = undefined,
  confirmFormulaOverride = false,
  isSysAdmin = false,
  thousandsSeparator = null,
  skipCommit = false,
}) {
  const sbCtx = await resolveDirectWriteContext_({ spreadsheetId: clientSheetId, clientName });
  if (!isDirectRelationalWriteEnabled(sbCtx, "inputs")) return { handled: false };

  const FIELD_TO_ROW = {
    manual_revenue_targets: 3,
    confirmed_pct_target: 3,
    manual_direct_costs: 5,
    weighted_pipeline_pct_target: 5,
    total_income_targets: 10,
    use_nb_flags: 25,
  };
  const semanticRow = fieldKey && FIELD_TO_ROW[String(fieldKey).trim()] ? FIELD_TO_ROW[String(fieldKey).trim()] : NaN;
  let rowNum = Number.isInteger(semanticRow) ? semanticRow : parseInt(sheetRow, 10);
  if (![3, 5, 10, 25].includes(rowNum)) {
    throw new Error("Invalid NB to find entry specified.");
  }

  const supabase = getSupabaseAdmin();
  let [{ data: existing, error: fetchErr }, ymLookups, tkiNb] = await Promise.all([
    supabase
      .from("pulse_nb_to_find")
      .select("*")
      .eq("client_id", sbCtx.clientId)
      .maybeSingle(),
    loadClientYmLookups_(sbCtx, supabase).catch(() => null),
    thousandsSeparator && rowNum !== 10 ? Promise.resolve(null) : loadTenantKeyInfo(sbCtx.clientId, { supabase }).catch(() => null),
  ]);
  const effNbSep =
    thousandsSeparator ||
    tkiNb?.thousands_separator ||
    (String(tkiNb?.currency_symbol || "").trim() === "€" ? "." : null);
  if (fetchErr) throw new Error(`Failed loading NBtoFind record: ${fetchErr.message}`);
  if (!existing?.id) {
    existing = await ensureNbToFindRowDirect_(supabase, sbCtx);
  }

  const { ymToCol: nbtfYmToCol, colToYm: nbtfColToYm } = await resolveNbtfYmLookupWithFyFallback_(
    sbCtx,
    supabase,
    ymLookups
  );

  const rawCells = existing.raw_cells && typeof existing.raw_cells === "object" ? { ...existing.raw_cells } : {};
  const { customFormulas, cellNotes: notesMap } = hydrateEntityFormulasAndNotes_(existing, {
    entityType: "nb_to_find",
    ymLookup: { ymToCol: nbtfYmToCol, colToYm: nbtfColToYm },
  });

  const revTargets = resolveSemanticMonthlyColMap_(existing, "ym_manual_revenue_targets", "manual_revenue_targets", nbtfYmToCol);
  const manualDc = resolveSemanticMonthlyColMap_(existing, "ym_manual_direct_costs", "manual_direct_costs", nbtfYmToCol);
  const incTargets = resolveSemanticMonthlyColMap_(existing, "ym_total_income_targets", "total_income_targets", nbtfYmToCol);
  const useNbFlags = resolveSemanticMonthlyColMap_(existing, "ym_use_nb_flags", "use_nb_flags", nbtfYmToCol);

  const r0 = rowNum - 1;
  let updated = 0;
  let notesUpdated = 0;

  const targetMonthlyObjPre =
    rowNum === 3 ? revTargets : rowNum === 5 ? manualDc : rowNum === 10 ? incTargets : useNbFlags;
  const nbEdits = [];
  if (monthlyValues && typeof monthlyValues === "object") {
    for (const [colOrYm, val] of Object.entries(monthlyValues)) {
      const colIdx = resolveMonthlyColIdx_(colOrYm, nbtfYmToCol);
      if (Number.isNaN(colIdx) || !NBTF_MONTHLY_COL_SET.has(colIdx)) continue;
      const cleanVal =
        rowNum === 25
          ? (String(val ?? "").trim().toLowerCase() === "no" ? "No" : "Yes")
          : sanitizeFormulaInput(String(val ?? "").trim());
      nbEdits.push({
        rowNum,
        colIdx0: colIdx,
        colLetter: colIdxToLetter_(colIdx),
        fieldName: `NB to find row ${rowNum} (${nbtfColToYm.get(colIdx) || colIdxToLetter_(colIdx)})`,
        existingFormula: customFormulas[`${r0}:${colIdx}`] || "",
        incomingVal: cleanVal,
        existingVal: targetMonthlyObjPre[String(colIdx)] ?? rawCells[`${r0}:${colIdx}`] ?? "",
      });
    }
  }
  const { conflicts: formulaConflicts, overridesToRecord, warningResponse } =
    detectNonJobExternalFormulaConflicts_({
      tabName: "NBtoFind",
      edits: nbEdits,
      isSysAdmin,
    });
  if (formulaConflicts.length > 0 && !confirmFormulaOverride) {
    return warningResponse;
  }

  const outOfWinNbYmMaps = {
    3: existing.ym_manual_revenue_targets && typeof existing.ym_manual_revenue_targets === "object" ? { ...existing.ym_manual_revenue_targets } : {},
    5: existing.ym_manual_direct_costs && typeof existing.ym_manual_direct_costs === "object" ? { ...existing.ym_manual_direct_costs } : {},
    10: existing.ym_total_income_targets && typeof existing.ym_total_income_targets === "object" ? { ...existing.ym_total_income_targets } : {},
    25: existing.ym_use_nb_flags && typeof existing.ym_use_nb_flags === "object" ? { ...existing.ym_use_nb_flags } : {},
  };
  const outOfWinFieldFormulas = existing.field_formulas && typeof existing.field_formulas === "object" ? { ...existing.field_formulas } : {};
  const outOfWinFieldNotes = existing.field_notes && typeof existing.field_notes === "object" ? { ...existing.field_notes } : {};

  if (monthlyValues && typeof monthlyValues === "object") {
    for (const [colOrYm, val] of Object.entries(monthlyValues)) {
      const colIdx = resolveMonthlyColIdx_(colOrYm, nbtfYmToCol);
      const cleanVal =
        rowNum === 25
          ? (String(val ?? "").trim().toLowerCase() === "no" ? "No" : "Yes")
          : sanitizeFormulaInput(String(val ?? "").trim(), effNbSep);
      if (Number.isNaN(colIdx) || !NBTF_MONTHLY_COL_SET.has(colIdx)) {
        const cleanYm = String(colOrYm || "").trim();
        if (/^\d{4}-\d{2}$/.test(cleanYm) && !nbtfYmToCol.has(cleanYm)) {
          const tmpObj = {};
          const tmpF = {};
          const res = applyNormalizedCellWrite_(tmpObj, tmpF, cleanYm, "NBtoFind", r0, 0, cleanVal, {
            thousandsSeparator: effNbSep,
          });
          if (res.value === "" && !res.formula) delete outOfWinNbYmMaps[rowNum][cleanYm];
          else outOfWinNbYmMaps[rowNum][cleanYm] = res.value;
          const semPrefix = rowNum === 3 ? "manual_revenue_targets" : rowNum === 5 ? "manual_direct_costs" : rowNum === 10 ? "total_income_targets" : "use_nb_flags";
          if (res.formula) outOfWinFieldFormulas[`${semPrefix}:${cleanYm}`] = res.formula;
          else delete outOfWinFieldFormulas[`${semPrefix}:${cleanYm}`];
          delete outOfWinFieldFormulas[`${semPrefix}:ym:${cleanYm}`];
          updated++;
        }
        continue;
      }
      const res = applyNormalizedCellWrite_(rawCells, customFormulas, `${r0}:${colIdx}`, "NBtoFind", r0, colIdx, cleanVal, {
        thousandsSeparator: effNbSep,
      });
      const targetMonthlyObj =
        rowNum === 3 ? revTargets : rowNum === 5 ? manualDc : rowNum === 10 ? incTargets : useNbFlags;
      if (res.value === "" && !res.formula) delete targetMonthlyObj[String(colIdx)];
      else targetMonthlyObj[String(colIdx)] = res.value;
      updated++;
    }
  }

  if (cellNotes && typeof cellNotes === "object") {
    for (const [colOrYm, noteVal] of Object.entries(cellNotes)) {
      const colIdx = resolveMonthlyColIdx_(colOrYm, nbtfYmToCol);
      const cleanNote = String(noteVal ?? "");
      if (Number.isNaN(colIdx) || !NBTF_MONTHLY_COL_SET.has(colIdx)) {
        const cleanYm = String(colOrYm || "").trim();
        if (/^\d{4}-\d{2}$/.test(cleanYm) && !nbtfYmToCol.has(cleanYm)) {
          const semPrefix = rowNum === 3 ? "manual_revenue_targets" : rowNum === 5 ? "manual_direct_costs" : rowNum === 10 ? "total_income_targets" : "use_nb_flags";
          if (cleanNote) outOfWinFieldNotes[`${semPrefix}:${cleanYm}`] = cleanNote;
          else delete outOfWinFieldNotes[`${semPrefix}:${cleanYm}`];
          delete outOfWinFieldNotes[`${semPrefix}:ym:${cleanYm}`];
          notesUpdated++;
        }
        continue;
      }
      if (cleanNote) notesMap[`${r0}:${colIdx}`] = cleanNote;
      else delete notesMap[`${r0}:${colIdx}`];
      notesUpdated++;
    }
  }

  if (updated === 0 && notesUpdated === 0) {
    return { handled: true, success: true, updated: 0 };
  }

  const splitNb = splitEntityFormulasAndNotes({
    entityType: "nb_to_find",
    record: {
      custom_formulas: customFormulas,
      cell_notes: notesMap,
      field_formulas: outOfWinFieldFormulas,
      field_notes: outOfWinFieldNotes,
    },
    tabName: "NBtoFind",
    colToYm: nbtfColToYm,
  });

  const mergedYmInc = mergePreservedOutOfWindowYmMap_(outOfWinNbYmMaps[10], convertColMapToYmMap(incTargets, nbtfColToYm), nbtfYmToCol);
  let r10BudRollupsPatch = null;
  let r10NextA12 = null;
  if (rowNum === 10 && updated > 0) {
    const prevRoll = existing.budget_rollups && typeof existing.budget_rollups === "object"
      ? JSON.parse(JSON.stringify(existing.budget_rollups))
      : {};
    const targetsConfig = normalizeTargetsConfig(prevRoll.targetsConfig);
    const activeFyStartYms = resolveExtendedNbtfFyStartYms_(nbtfColToYm, Number(tkiNb?.fy_count) || 3);
    const fyStartForCol = (colIdx) => {
      const bandStart = colIdx >= 6 && colIdx <= 17 ? 6 : colIdx >= 21 && colIdx <= 32 ? 21 : colIdx >= 36 && colIdx <= 47 ? 36 : -1;
      return bandStart >= 0 ? (nbtfColToYm.get(bandStart) || "") : "";
    };
    const fyStartForYm = (ym) => {
      if (!ISO_YM_RE.test(ym)) return "";
      const mappedCol = nbtfYmToCol.get(ym);
      if (Number.isInteger(mappedCol)) {
        const mapped = fyStartForCol(mappedCol);
        if (mapped) return mapped;
      }
      return resolveEnclosingFyStartYm_(ym, activeFyStartYms[0] || "", activeFyStartYms);
    };
    for (const [colOrYm, val] of Object.entries(monthlyValues || {})) {
      const colIdx = resolveMonthlyColIdx_(colOrYm, nbtfYmToCol);
      const ym = Number.isInteger(colIdx) ? (nbtfColToYm.get(colIdx) || "") : String(colOrYm || "").trim();
      const num = parseFiniteTargetNumber(
        Number.isInteger(colIdx) ? incTargets[String(colIdx)] : mergedYmInc[ym] ?? val
      );
      if (ym && ISO_YM_RE.test(ym) && !TARGET_PROTOTYPE_KEYS.has(ym) && num !== null) {
        targetsConfig.customTargetsByYm[ym] = num;
        const fyYm = fyStartForYm(ym);
        if (fyYm) targetsConfig.useBudgetByFy[fyYm] = false;
      }
    }
    prevRoll.targetsConfig = targetsConfig;
    r10BudRollupsPatch = prevRoll;
    r10NextA12 = computeDerivedNbA12Flag({
      targetsConfig,
      fyStartYms: activeFyStartYms,
      prevLegacyUseBudget: existing.use_budget_for_targets || "No",
    });
    applyNormalizedCellWrite_(rawCells, customFormulas, "11:0", "NBtoFind", 11, 0, r10NextA12);
  }

  const { error } = await supabase
    .from("pulse_nb_to_find")
    .update({
      manual_revenue_targets: revTargets,
      manual_direct_costs: manualDc,
      total_income_targets: incTargets,
      use_nb_flags: useNbFlags,
      ym_manual_revenue_targets: mergePreservedOutOfWindowYmMap_(outOfWinNbYmMaps[3], convertColMapToYmMap(revTargets, nbtfColToYm), nbtfYmToCol),
      ym_manual_direct_costs: mergePreservedOutOfWindowYmMap_(outOfWinNbYmMaps[5], convertColMapToYmMap(manualDc, nbtfColToYm), nbtfYmToCol),
      ym_total_income_targets: mergedYmInc,
      ym_use_nb_flags: mergePreservedOutOfWindowYmMap_(outOfWinNbYmMaps[25], convertColMapToYmMap(useNbFlags, nbtfColToYm), nbtfYmToCol),
      ...(r10BudRollupsPatch ? { budget_rollups: r10BudRollupsPatch } : {}),
      ...(r10NextA12 ? { use_budget_for_targets: r10NextA12 } : {}),
      raw_cells: rawCells,
      custom_formulas: customFormulas,
      cell_notes: notesMap,
      field_formulas: splitNb.fieldFormulas,
      field_notes: splitNb.fieldNotes,
    })
    .eq("id", existing.id)
    .eq("client_id", sbCtx.clientId);
  if (error) throw new Error(`Failed updating NBtoFind values: ${error.message}`);

  if (formulaConflicts.length > 0 && confirmFormulaOverride) {
    await recordNonJobFormulaOverrides_(supabase, sbCtx.clientId, "NBtoFind", overridesToRecord);
  }

  const nbNotesCleared = Boolean(
    notesUpdated > 0 && Object.values(cellNotes || {}).some((v) => !String(v ?? ""))
  );
  if (!skipCommit) {
    await commitDirectRelationalProjectionToEngine_(sbCtx, rowNum === 10 ? ["NBtoFind", "Dashboard"] : ["NBtoFind"], {
      notesChangedTabs: notesUpdated > 0 ? ["NBtoFind"] : [],
      allowClearAllNotesTabs: nbNotesCleared ? ["NBtoFind"] : [],
      skipPrimaryRelationalInputsSync: true,
      deferComparisonRecompute: true,
    });
  }
  return {
    handled: true,
    success: true,
    sheetRow: rowNum,
    updated,
    notesChanged: notesUpdated > 0,
    allowClearAllNotes: nbNotesCleared,
    affectedTabs: rowNum === 10 ? ["NBtoFind", "Dashboard"] : ["NBtoFind"],
  };
}

// ============================================================================
// CASH & BANK BREAKDOWNS DIRECT WRITERS
// ============================================================================

/**
 * Shared helper for `saveCashBatchDirect` & `saveCashflowReconCellsDirect` that indexes
 * `pulse_cash_adjustments` semantic-first (`section_key` + `period_ym` + `semantic_line_key`)
 * and flushes deletes/upserts/inserts safely both before and after Migration 0029.
 */
export async function createCashAdjustmentBatchWriter_({
  supabase,
  sbCtx,
  existingRows = [],
  cashValuesGrid = [],
}) {
  const [
    { checkPhase8efSchemaStatus },
    { checkPhase9FoundationSchemaStatus, computeFyCalendar, loadTenantKeyInfo, cashColIdxToYm },
    { compileA1FormulaToSemantic },
    { isCanonicalCashBlueprintFormula },
    { checkTaxBillsSchemaStatus },
  ] = await Promise.all([
    import("./phase8BridgeLayoutService.js"),
    import("./tenantKeyInfoService.js"),
    import("./semanticFormulaService.js"),
    import("./calcEngine/statementsCalc.js"),
    import("./taxBillsSchemaStatus.js"),
  ]);
  const [schema8ef, schema9, taxBillsSchema] = await Promise.all([
    checkPhase8efSchemaStatus(),
    checkPhase9FoundationSchemaStatus({ supabase }),
    checkTaxBillsSchemaStatus(supabase),
  ]);
  const cashReady = Boolean(schema8ef?.cashReady);
  const cashSemanticReady = Boolean(schema9?.cashSemanticFormulaReady);
  const cashManagedColsReady = Boolean(taxBillsSchema?.cashManagedColsReady);
  const headerRow = Array.isArray(cashValuesGrid?.[0]) ? cashValuesGrid[0] : [];

  let fyCalendar = null;
  if (headerRow[1]) {
    try {
      fyCalendar = computeFyCalendar(headerRow[1]);
    } catch {
      fyCalendar = null;
    }
  }
  if (!fyCalendar && sbCtx?.clientId) {
    try {
      const tki = await loadTenantKeyInfo(sbCtx.clientId, { supabase });
      fyCalendar = tki?.bridgeFyCalendar || tki?.fyCalendar || (tki?.fy_start_date ? computeFyCalendar(tki.sheet_fy_start_date || tki.fy_start_date) : null);
    } catch {
      fyCalendar = null;
    }
  }

  const compileCashSemanticFormula = (formulaStr, rowNum, colIdx) => {
    if (!cashSemanticReady) return "";
    const f = String(formulaStr || "").trim();
    if (!f.startsWith("=") || isCanonicalCashBlueprintFormula(f, rowNum) || !fyCalendar) {
      return "";
    }
    const comp = compileA1FormulaToSemantic(f, {
      contextTab: "Cash",
      fyCalendar,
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

  const semKeyOf = (r) => {
    const sk = r.section_key || (Number(r.sheet_row_num || 0) >= 43 ? "secondary" : "primary");
    const ym = String(r.period_ym || "").trim() || `col_${r.sheet_col_idx ?? 0}`;
    const slk = String(r.semantic_line_key || r.line_key || "").trim() || `row_${r.sheet_row_num ?? r.id ?? 0}`;
    return `${sk}::${ym}::${slk}`;
  };

  const existingBySem = new Map();
  const existingByCoord = new Map();
  for (const row of existingRows || []) {
    existingBySem.set(semKeyOf(row), row);
    if (row.sheet_row_num != null && row.sheet_col_idx != null) {
      existingByCoord.set(`${row.sheet_row_num}:${row.sheet_col_idx}`, row);
    }
  }

  const usedIds = new Set();
  const pendingByKey = new Map();
  const getOrInitAdj = (rowNum, colIdx, explicitPeriodYm = "") => {
    const cleanExpYm = /^\d{4}-\d{2}$/.test(String(explicitPeriodYm || "").trim())
      ? String(explicitPeriodYm).trim()
      : "";
    const isOutOfWin = Boolean(cleanExpYm && (colIdx === null || colIdx === undefined || !Number.isInteger(Number(colIdx)) || Number(colIdx) > 36));
    const normColIdx = isOutOfWin ? null : Number(colIdx);
    const key = isOutOfWin ? `${rowNum}::${cleanExpYm}` : `${rowNum}:${normColIdx}`;
    if (pendingByKey.has(key)) return pendingByKey.get(key);
    const derivedYm = isOutOfWin
      ? cleanExpYm
      : (cleanExpYm || parseHeaderYearMonth_(headerRow[normColIdx]) || cashColIdxToYm(normColIdx, fyCalendar));
    const derivedLineKey = String(cashValuesGrid[rowNum - 1]?.[0] ?? "").trim();
    const sem = buildCashSemanticKeys_({ rowNum, colIdx: isOutOfWin ? 0 : normColIdx, lineKey: derivedLineKey, periodYm: derivedYm });
    const sk = `${sem.section_key}::${sem.period_ym}::${sem.semantic_line_key}`;
    const semCand = existingBySem.get(sk);
    let ex = semCand && !usedIds.has(semCand.id) ? semCand : null;
    if (!ex && !isOutOfWin) {
      const coordCand = existingByCoord.get(key);
      if (coordCand && !usedIds.has(coordCand.id)) ex = coordCand;
    }
    if (ex?.id) usedIds.add(ex.id);
    const entry = ex
      ? {
        ...ex,
        sheet_row_num: rowNum,
        sheet_col_idx: normColIdx,
        period_ym: sem.period_ym,
        ...(derivedLineKey ? { line_key: derivedLineKey } : {}),
        ...(cashReady ? { section_key: sem.section_key, semantic_line_key: ex.semantic_line_key || sem.semantic_line_key } : {}),
        ...(cashSemanticReady ? { semantic_formula: ex.semantic_formula ?? "" } : {}),
      }
      : {
        client_id: sbCtx.clientId,
        client_name: sbCtx.clientName,
        sheet_row_num: rowNum,
        sheet_col_idx: normColIdx,
        period_ym: sem.period_ym,
        line_key: derivedLineKey,
        ...(cashReady ? { section_key: sem.section_key, semantic_line_key: sem.semantic_line_key } : {}),
        numeric_value: null,
        raw_value: null,
        formula: "",
        ...(cashSemanticReady ? { semantic_formula: "" } : {}),
        cell_note: "",
      };
    if (!cashReady) {
      delete entry.section_key;
      delete entry.semantic_line_key;
    }
    if (!cashSemanticReady) {
      delete entry.semantic_formula;
    }
    if (!cashManagedColsReady) {
      delete entry.managed_by_tax_bills;
      delete entry.managed_tax_bill_ids;
    }
    pendingByKey.set(key, entry);
    return entry;
  };

  const CASH_USER_ADJ_ROWS_FLUSH = new Set([7, 9, 11, 13, 15, 17, 20, 22, 25, 27, 29, 30, 36]);
  const flush = async () => {
    const toDeleteIds = [];
    const toUpsert = [];
    const toInsert = [];
    for (const rec of pendingByKey.values()) {
      const { _preserveTombstone, ...cleanRec } = rec;
      const hasVal = cleanRec.raw_value !== null && cleanRec.raw_value !== "" && cleanRec.raw_value !== undefined;
      const hasForm = Boolean(cleanRec.formula);
      const hasNote = Boolean(cleanRec.cell_note);
      const isClearedCoreTombstone =
        Boolean(_preserveTombstone) ||
        (!CASH_USER_ADJ_ROWS_FLUSH.has(Number(cleanRec.sheet_row_num)) &&
          cleanRec.raw_value === "" &&
          !hasForm);
      if (!hasVal && !hasForm && !hasNote && !isClearedCoreTombstone) {
        if (cleanRec.id) toDeleteIds.push(cleanRec.id);
      } else if (cleanRec.id) {
        toUpsert.push(cleanRec);
      } else {
        toInsert.push(cleanRec);
      }
    }
    if (toDeleteIds.length > 0) {
      const { error } = await supabase
        .from("pulse_cash_adjustments")
        .delete()
        .eq("client_id", sbCtx.clientId)
        .in("id", toDeleteIds);
      if (error) throw new Error(`Failed deleting cleared Cash rows: ${error.message}`);
    }
    if (toUpsert.length > 0) {
      const { error } = await supabase.from("pulse_cash_adjustments").upsert(toUpsert, { onConflict: "id" });
      if (error) throw new Error(`Failed upserting Cash adjustments: ${error.message}`);
    }
    if (toInsert.length > 0) {
      const { error } = await supabase.from("pulse_cash_adjustments").insert(toInsert);
      if (error) throw new Error(`Failed inserting Cash adjustments: ${error.message}`);
    }
  };

  return { getOrInitAdj, flush, compileCashSemanticFormula, cashSemanticReady, cashManagedColsReady, fyCalendar, cashColIdxToYm };
}

export async function saveCashBatchDirect({
  clientName,
  clientSheetId,
  updates = [],
  cellNotes = [],
  isAdmin = true,
  isSysAdmin = null,
  confirmFormulaOverride = false,
  preserveBankBreakdown = false,
}) {
  const sbCtx = await resolveDirectWriteContext_({ spreadsheetId: clientSheetId, clientName });
  if (!isDirectRelationalWriteEnabled(sbCtx, "inputs")) return { handled: false };

  if ((!Array.isArray(updates) || updates.length === 0) && (!Array.isArray(cellNotes) || cellNotes.length === 0)) {
    return { handled: true, success: true, savedValuesCount: 0, savedNotesCount: 0, clientName: sbCtx.clientName };
  }

  const supabase = getSupabaseAdmin();
  const isPureEntityCash = resolveStage2WriteMode_(sbCtx) === "pure_entity";
  const [bpResp, tkiCash, adjRows] = await Promise.all([
    isPureEntityCash ? Promise.resolve({ data: null }) : getLiveClientTabGrid_(sbCtx, "Cash"),
    loadTenantKeyInfo(sbCtx.clientId, { supabase }).catch(() => null),
    (async () => {
      const all = [];
      for (let from = 0; ; from += 1000) {
        const { data, error } = await supabase
          .from("pulse_cash_adjustments")
          .select("*")
          .eq("client_id", sbCtx.clientId)
          .order("id", { ascending: true })
          .range(from, from + 999);
        if (error) throw new Error(`Failed loading Cash adjustments: ${error.message}`);
        if (Array.isArray(data) && data.length > 0) all.push(...data);
        if (!Array.isArray(data) || data.length < 1000) break;
      }
      return all;
    })(),
  ]);
  const adjResp = { data: adjRows, error: null };

  const cashVGrid = Array.isArray(bpResp?.data?.values_grid) ? bpResp.data.values_grid : [];
  const headerRow = Array.isArray(cashVGrid[0]) ? cashVGrid[0] : [];
  const headerColMap = parseMonthlyHeaderColMap_(headerRow);
  const tkiCal = tkiCash?.fyCalendar || tkiCash?.bridgeFyCalendar || (tkiCash?.fy_start_date ? computeFyCalendar(tkiCash.fy_start_date, { fyCount: Math.max(3, Number(tkiCash?.fy_count || 6) || 6) }) : null);
  if (headerColMap.byMonthKey.size === 0 && tkiCal?.months?.length) {
    for (let i = 0; i < tkiCal.months.length && i < 240; i++) {
      if (tkiCal.months[i]?.ym) headerColMap.byMonthKey.set(tkiCal.months[i].ym, 1 + i);
    }
  }
  const rowByLineKey = new Map();
  for (let r = 1; r < cashVGrid.length; r++) {
    const label = String(cashVGrid[r]?.[0] ?? "").trim().toLowerCase();
    if (!label) continue;
    const rowNum1 = r + 1;
    const tblPrefix = rowNum1 >= 43 ? "t2:" : "t1:";
    if (!rowByLineKey.has(`${tblPrefix}${label}`)) {
      rowByLineKey.set(`${tblPrefix}${label}`, rowNum1);
    }
    if (!rowByLineKey.has(label)) {
      rowByLineKey.set(label, rowNum1);
    }
  }
  for (const a of adjRows || []) {
    const rn = Number(a.sheet_row_num);
    if (!Number.isInteger(rn) || rn < 1 || rn > 500) continue;
    for (const kRaw of [a.line_key, a.semantic_line_key]) {
      const kLow = String(kRaw || "").trim().toLowerCase();
      if (!kLow) continue;
      const tblPrefix = rn >= 43 ? "t2:" : "t1:";
      if (!rowByLineKey.has(`${tblPrefix}${kLow}`)) rowByLineKey.set(`${tblPrefix}${kLow}`, rn);
      if (!rowByLineKey.has(kLow)) rowByLineKey.set(kLow, rn);
    }
  }

  const resolveCashTarget = (item, maxRow) => {
    let rowNum = NaN;
    if (item?.rowKey) {
      const fromRowKey = resolveCashRowKeyToNum(item.rowKey);
      if (Number.isInteger(fromRowKey) && fromRowKey >= 1 && fromRowKey <= maxRow) {
        rowNum = fromRowKey;
      }
    }
    if ((!Number.isInteger(rowNum) || rowNum < 1 || rowNum > maxRow) && item?.lineKey) {
      const lk = String(item.lineKey).trim().toLowerCase();
      if (lk && rowByLineKey.has(lk)) {
        rowNum = rowByLineKey.get(lk);
      }
    }
    if (!Number.isInteger(rowNum) || rowNum < 1 || rowNum > maxRow) {
      rowNum = parseInt(item?.sheetRow, 10);
    }
    let colIdx = NaN;
    const semYm = String(item?.periodYm || item?.monthKey || "").trim();
    const isValidSemYm = /^\d{4}-\d{2}$/.test(semYm);
    if (semYm && headerColMap.byMonthKey.has(semYm)) {
      colIdx = headerColMap.byMonthKey.get(semYm);
    } else if (item?.colIdx !== undefined && item?.colIdx !== null && item?.colIdx !== "") {
      colIdx = parseInt(item.colIdx, 10);
    } else if (item?.colLetter) {
      colIdx = colLetterToNum(item.colLetter) - 1;
    }
    const periodYm = isValidSemYm ? semYm : "";
    const isOutOfWinYm = Boolean(periodYm && (!Number.isInteger(colIdx) || colIdx < 1 || colIdx > 36));
    return { rowNum, colIdx: isOutOfWinYm ? null : colIdx, periodYm, isOutOfWinYm };
  };

  const validValues = [];
  for (const up of updates || []) {
    const { rowNum, colIdx, periodYm, isOutOfWinYm } = resolveCashTarget(up, 500);
    if (!Number.isInteger(rowNum) || rowNum < 1 || rowNum > 500) continue;
    if (!isOutOfWinYm && (!Number.isInteger(colIdx) || colIdx < 0 || colIdx > 240)) continue;
    if (!isOutOfWinYm && !isCashCellEditable(rowNum, colIdx)) continue;
    if (isOutOfWinYm && !isCashCellEditable(rowNum, 1)) continue;

    let cleanVal = sanitizeCashAdjustmentInput(String(up?.value ?? "").trim());
    if (!isAdmin && typeof cleanVal === "string" && cleanVal.startsWith("=")) {
      const evaluated = evaluateSafeArithmetic(cleanVal);
      const resolved =
        typeof evaluated === "number" && Number.isFinite(evaluated)
          ? Math.round(evaluated * 100) / 100
          : null;
      cleanVal = resolved !== null ? resolved : sanitizeFormulaInput(cleanVal.replace(/^=+/, ""));
    }
    validValues.push({ rowNum, colIdx, periodYm, isOutOfWinYm, value: cleanVal });
  }

  const validNotes = [];
  for (const cn of cellNotes || []) {
    const { rowNum, colIdx, periodYm, isOutOfWinYm } = resolveCashTarget(cn, 500);
    if (!Number.isInteger(rowNum) || rowNum < 1 || rowNum > 500) continue;
    if (!isOutOfWinYm && (!Number.isInteger(colIdx) || colIdx < 1 || colIdx > 240)) continue;
    validNotes.push({ rowNum, colIdx, periodYm, isOutOfWinYm, note: String(cn?.note ?? "") });
  }

  if (validValues.length === 0 && validNotes.length === 0) {
    return { handled: true, success: true, savedValuesCount: 0, savedNotesCount: 0, clientName: sbCtx.clientName };
  }

  const adjByCoord = new Map(
    (adjResp.data || [])
      .filter((a) => a.sheet_row_num != null && a.sheet_col_idx != null)
      .map((a) => [`${a.sheet_row_num}:${a.sheet_col_idx}`, a])
  );
  const cashEdits = validValues.map((vItem) => {
    const existingAdj = adjByCoord.get(`${vItem.rowNum}:${vItem.colIdx}`);
    const rowLabel = String(cashVGrid[vItem.rowNum - 1]?.[0] ?? "").trim() || `Cash row ${vItem.rowNum}`;
    return {
      rowNum: vItem.rowNum,
      colIdx0: vItem.colIdx,
      colLetter: colIdxToLetter_(vItem.colIdx),
      fieldName: `${rowLabel} (${colIdxToLetter_(vItem.colIdx)})`,
      existingFormula: existingAdj?.formula || "",
      incomingVal: vItem.value,
      existingVal: existingAdj?.numeric_value ?? existingAdj?.raw_value ?? cashVGrid[vItem.rowNum - 1]?.[vItem.colIdx] ?? "",
    };
  });
  const effectiveSysAdmin = isSysAdmin !== null && isSysAdmin !== undefined ? Boolean(isSysAdmin) : Boolean(isAdmin);
  const { conflicts: formulaConflicts, overridesToRecord, warningResponse } =
    detectNonJobExternalFormulaConflicts_({
      tabName: "Cash",
      edits: cashEdits,
      isSysAdmin: effectiveSysAdmin,
    });
  if (formulaConflicts.length > 0 && !confirmFormulaOverride) {
    return warningResponse;
  }

  const { getOrInitAdj, flush, compileCashSemanticFormula, cashSemanticReady, cashManagedColsReady, fyCalendar, cashColIdxToYm } = await createCashAdjustmentBatchWriter_({
    supabase,
    sbCtx,
    existingRows: adjResp.data || [],
    cashValuesGrid: cashVGrid,
  });

  const CASH_USER_ADJ_ROWS = new Set([7, 9, 11, 13, 15, 17, 20, 22, 25, 27, 29, 30, 36]);
  for (const vItem of validValues) {
    const rec = getOrInitAdj(vItem.rowNum, vItem.isOutOfWinYm ? null : vItem.colIdx, vItem.periodYm || "");
    const tmpValObj = {};
    const tmpFormObj = {};
    const norm = applyNormalizedCellWrite_(tmpValObj, tmpFormObj, "v", "Cash", vItem.rowNum - 1, vItem.isOutOfWinYm ? 1 : vItem.colIdx, vItem.value, { preserveFormulaEscape: true });
    if (norm.formula) {
      delete rec._preserveTombstone;
      rec.formula = norm.formula;
      if (cashSemanticReady) {
        rec.semantic_formula = vItem.isOutOfWinYm ? "" : compileCashSemanticFormula(norm.formula, vItem.rowNum, vItem.colIdx);
      }
      const ev = evaluateSafeArithmetic(norm.formula);
      if (typeof ev === "number" && Number.isFinite(ev)) {
        const rounded = Math.round(ev * 100) / 100;
        rec.numeric_value = rounded;
        rec.raw_value = rounded;
      } else {
        rec.numeric_value = null;
        rec.raw_value = "";
      }
    } else {
      rec.formula = "";
      if (cashSemanticReady) {
        rec.semantic_formula = "";
      }
      const isClearedCoreRow = norm.value === "" && !CASH_USER_ADJ_ROWS.has(vItem.rowNum);
      if (isClearedCoreRow) {
        rec._preserveTombstone = true;
        rec.raw_value = "";
      } else {
        delete rec._preserveTombstone;
        rec.raw_value = norm.value === "" ? null : norm.value;
      }
      rec.numeric_value = norm.value === "" ? null : parseNullableNumeric_(norm.value);
    }
    if (cashManagedColsReady && (vItem.rowNum === 20 || vItem.rowNum === 22)) {
      rec.managed_by_tax_bills = false;
      rec.managed_tax_bill_ids = [];
    }
  }

  for (const nItem of validNotes) {
    const rec = getOrInitAdj(nItem.rowNum, nItem.isOutOfWinYm ? null : nItem.colIdx, nItem.periodYm || "");
    rec.cell_note = nItem.note;
  }

  await flush();

  if (formulaConflicts.length > 0 && confirmFormulaOverride) {
    await recordNonJobFormulaOverrides_(supabase, sbCtx.clientId, "Cash", overridesToRecord);
  }

  await commitDirectRelationalProjectionToEngine_(sbCtx, ["Cash"], {
    notesChangedTabs: validNotes.length > 0 ? ["Cash"] : [],
    allowClearAllNotesTabs: validNotes.some((n) => !n.note) ? ["Cash"] : [],
    skipPrimaryRelationalInputsSync: true,
    deferComparisonRecompute: true,
  });

  // Delete stale bank-account breakdowns when Row 36 is edited directly via saveCashBatchDirect
  const row36Cols = preserveBankBreakdown ? [] : validValues.filter((v) => v.rowNum === 36);
  if (row36Cols.length > 0) {
    for (const u of row36Cols) {
      const mKey = u.periodYm || parseHeaderYearMonth_(headerRow[u.colIdx]) || cashColIdxToYm(u.colIdx, fyCalendar);
      if (mKey) {
        await deleteClientCashBankBreakdownMonth({
          clientName: sbCtx.clientName,
          monthKey: mKey,
          updatedBy: "System",
        }).catch(() => { });
      }
    }
  }

  return {
    handled: true,
    success: true,
    savedValuesCount: validValues.length,
    savedNotesCount: validNotes.length,
    clientName: sbCtx.clientName,
    masterSheetId: sbCtx.masterSheetId,
  };
}

export async function saveCashBankBreakdownDirect({
  clientName,
  clientSheetId,
  monthKey,
  accounts = [],
  clear = false,
  userEmail,
}) {
  const cleanMonth = String(monthKey || "").trim();
  if (!/^\d{4}-\d{2}$/.test(cleanMonth)) {
    throw new Error("Invalid monthKey: expected YYYY-MM format.");
  }
  const sbCtx = await resolveDirectWriteContext_({ spreadsheetId: clientSheetId, clientName });
  if (!isDirectRelationalWriteEnabled(sbCtx, "inputs")) return { handled: false };

  const supabase = getSupabaseAdmin();
  const isPureEntityBrk = resolveStage2WriteMode_(sbCtx) === "pure_entity";
  const [cashBpResp, kiBpResp, tkiBrk] = await Promise.all([
    isPureEntityBrk ? Promise.resolve({ data: null }) : getLiveClientTabGrid_(sbCtx, "Cash"),
    isPureEntityBrk ? Promise.resolve({ data: null }) : getLiveClientTabGrid_(sbCtx, "KeyInfo"),
    loadTenantKeyInfo(sbCtx.clientId, { supabase }).catch(() => null),
  ]);

  const cashVGrid = Array.isArray(cashBpResp?.data?.values_grid) ? cashBpResp.data.values_grid : [];
  const hdrRow = Array.isArray(cashVGrid[0]) ? cashVGrid[0] : [];
  const { byMonthKey } = parseMonthlyHeaderColMap_(hdrRow);
  const brkCal = tkiBrk?.bridgeFyCalendar || tkiBrk?.fyCalendar || (tkiBrk?.fy_start_date ? computeFyCalendar(tkiBrk.sheet_fy_start_date || tkiBrk.fy_start_date) : null);
  if (byMonthKey.size === 0 && brkCal?.months?.length) {
    for (let i = 0; i < brkCal.months.length && i < 36; i++) {
      if (brkCal.months[i]?.ym) byMonthKey.set(brkCal.months[i].ym, 1 + i);
    }
  }
  const targetColIdx = byMonthKey.get(cleanMonth) ?? -1;
  const isOutOfWindowYm = targetColIdx < 1 || targetColIdx > 36;
  if (isOutOfWindowYm && !/^\d{4}-\d{2}$/.test(cleanMonth)) {
    throw new Error(`Month "${cleanMonth}" was not found on the Cash tab.`);
  }

  let currencyRaw = String(kiBpResp?.data?.values_grid?.[16]?.[1] || "").trim().toUpperCase();
  if (!currencyRaw && tkiBrk) {
    currencyRaw = String(tkiBrk?.primary_currency || tkiBrk?.currency_symbol || "").trim().toUpperCase();
  }
  const currencySymbol = currencyRaw === "USD" || currencyRaw === "$" ? "$" : currencyRaw === "EUR" || currencyRaw === "€" ? "€" : "£";

  const cleanAccounts = sanitizeBreakdownAccounts(accounts);
  const shouldClear = Boolean(clear) || cleanAccounts.length === 0;
  const colLetter = !isOutOfWindowYm ? colIdxToLetter_(targetColIdx) : "";

  if (shouldClear) {
    if (!isOutOfWindowYm) {
      const clearCashRes = await saveCashBatchDirect({
        clientName: sbCtx.clientName,
        clientSheetId,
        updates: [{ sheetRow: 36, colIdx: targetColIdx, colLetter, periodYm: cleanMonth, value: "" }],
        cellNotes: [],
        isAdmin: true,
        confirmFormulaOverride: true,
        preserveBankBreakdown: true,
      });
      if (clearCashRes?.handled && !clearCashRes.success) return clearCashRes;
    } else {
      const clearCashRes = await saveCashBatchDirect({
        clientName: sbCtx.clientName,
        clientSheetId,
        updates: [{ sheetRow: 36, colIdx: null, colLetter: "", periodYm: cleanMonth, value: "" }],
        cellNotes: [],
        isAdmin: true,
        confirmFormulaOverride: true,
        preserveBankBreakdown: true,
      });
      if (clearCashRes?.handled && !clearCashRes.success) return clearCashRes;
    }
    await deleteClientCashBankBreakdownMonth({
      clientName: sbCtx.clientName,
      monthKey: cleanMonth,
      updatedBy: userEmail || "System",
    });
    return {
      handled: true,
      success: true,
      cleared: true,
      monthKey: cleanMonth,
      colIdx: targetColIdx,
      total: null,
      numericValue: null,
      formattedValue: "",
      bankBreakdown: null,
      clientName: sbCtx.clientName,
      masterSheetId: sbCtx.masterSheetId,
    };
  }

  const isTransfersMode = String(tkiBrk?.tax_payment_method || "Standard")
    .trim()
    .toLowerCase()
    .startsWith("transfer");
  const configuredBanks = [
    ...(Array.isArray(tkiBrk?.bank_account_details) ? tkiBrk.bank_account_details : []),
    ...(Array.isArray(tkiBrk?.key_info_extra?.trackedTaxReserveAccounts)
      ? tkiBrk.key_info_extra.trackedTaxReserveAccounts.map((a) => ({ ...a, accountRole: "tax_reserve" }))
      : []),
  ];
  const { resolveOperatingCashAccounts } = await import("../utils/cashflowHorizonAndBasisHelper.js");
  const splitRes = resolveOperatingCashAccounts(cleanAccounts, {
    isTransfersMode,
    configuredBankAccounts: configuredBanks,
  });
  const total = isTransfersMode ? splitRes.operatingTotal : splitRes.fullTotal;
  try {
    const { ensurePreReconCashflowSnapshot } = await import("./cashflowSnapshotsService.js");
    await ensurePreReconCashflowSnapshot({
      supabase: getSupabaseAdmin(),
      clientId: sbCtx.clientId,
      clientName: sbCtx.clientName,
      periodYm: cleanMonth,
      capturedBy: userEmail || "pma_cash_edit",
    });
  } catch { }
  const sheetCellValue = buildRow36FormulaFromAccounts(splitRes.allAccounts, {
    excludeTaxReserve: isTransfersMode,
  });
  if (!isOutOfWindowYm) {
    const saveCashRes = await saveCashBatchDirect({
      clientName: sbCtx.clientName,
      clientSheetId,
      updates: [{ sheetRow: 36, colIdx: targetColIdx, colLetter, periodYm: cleanMonth, value: sheetCellValue }],
      cellNotes: [],
      isAdmin: true,
      confirmFormulaOverride: true,
      preserveBankBreakdown: true,
    });
    if (saveCashRes?.handled && !saveCashRes.success) return saveCashRes;
  } else {
    const saveCashRes = await saveCashBatchDirect({
      clientName: sbCtx.clientName,
      clientSheetId,
      updates: [{ sheetRow: 36, colIdx: null, colLetter: "", periodYm: cleanMonth, value: sheetCellValue }],
      cellNotes: [],
      isAdmin: true,
      confirmFormulaOverride: true,
      preserveBankBreakdown: true,
    });
    if (saveCashRes?.handled && !saveCashRes.success) return saveCashRes;
  }

  const savedEntry = await saveClientCashBankBreakdownMonth({
    clientName: sbCtx.clientName,
    monthKey: cleanMonth,
    accounts: splitRes.allAccounts,
    total,
    source: "pma_cash_edit",
    basis: "manual",
    updatedBy: userEmail || "System",
  });

  return {
    handled: true,
    success: true,
    cleared: false,
    monthKey: cleanMonth,
    colIdx: isOutOfWindowYm ? null : targetColIdx,
    total,
    numericValue: total,
    formattedValue: universalFormatMoney(total, 0, currencySymbol, ","),
    bankBreakdown: {
      monthKey: cleanMonth,
      source: savedEntry.source,
      basis: savedEntry.basis,
      accounts: cleanAccounts,
      total,
      matchesCell: true,
      cellTotal: total,
      labelsInferred: false,
      updatedAt: savedEntry.updatedAt,
    },
    clientName: sbCtx.clientName,
    masterSheetId: sbCtx.masterSheetId,
  };
}

export async function saveCashCellNoteDirect({
  clientName,
  clientSheetId,
  sheetRow,
  rowKey = null,
  colIdx,
  colLetter,
  lineKey = null,
  monthKey = null,
  periodYm = null,
  note = "",
}) {
  const sbCtx = await resolveDirectWriteContext_({ spreadsheetId: clientSheetId, clientName });
  if (!isDirectRelationalWriteEnabled(sbCtx, "inputs")) return { handled: false };

  const effectiveMonthKey = periodYm || monthKey || null;
  let rowNum = rowKey ? resolveCashRowKeyToNum(rowKey) : NaN;
  if (!Number.isInteger(rowNum)) {
    rowNum = parseInt(sheetRow, 10);
  }
  let finalColIdx = NaN;

  const isPureEntityNote = resolveStage2WriteMode_(sbCtx) === "pure_entity";
  if ((!Number.isInteger(rowNum) && lineKey) || effectiveMonthKey) {
    const supabase = getSupabaseAdmin();
    if (isPureEntityNote) {
      const [tkiNote, adjNoteRows] = await Promise.all([
        loadTenantKeyInfo(sbCtx.clientId, { supabase }).catch(() => null),
        !Number.isInteger(rowNum) && lineKey
          ? supabase
              .from("pulse_cash_adjustments")
              .select("sheet_row_num, line_key, semantic_line_key")
              .eq("client_id", sbCtx.clientId)
              .limit(1000)
              .then((r) => r.data || [])
          : Promise.resolve([]),
      ]);
      if (!Number.isInteger(rowNum) && lineKey) {
        const targetLk = String(lineKey).trim().toLowerCase();
        const reqTbl = targetLk.startsWith("t2:") ? 2 : targetLk.startsWith("t1:") ? 1 : 0;
        const bareLk = targetLk.replace(/^t[12]:/, "");
        for (const a of adjNoteRows) {
          const rn = Number(a.sheet_row_num);
          if (!Number.isInteger(rn)) continue;
          if (reqTbl === 1 && rn >= 43) continue;
          if (reqTbl === 2 && rn < 43) continue;
          if (
            String(a.line_key ?? "").trim().toLowerCase() === bareLk ||
            String(a.semantic_line_key ?? "").trim().toLowerCase() === bareLk ||
            String(a.semantic_line_key ?? "").trim().toLowerCase() === targetLk
          ) {
            rowNum = rn;
            break;
          }
        }
      }
      if (!Number.isInteger(finalColIdx) && effectiveMonthKey) {
        const noteCal = tkiNote?.bridgeFyCalendar || tkiNote?.fyCalendar || (tkiNote?.fy_start_date ? computeFyCalendar(tkiNote.sheet_fy_start_date || tkiNote.fy_start_date) : null);
        const mIdx = (noteCal?.months || []).findIndex((m) => m?.ym === String(effectiveMonthKey).trim());
        if (mIdx >= 0 && mIdx < 36) finalColIdx = 1 + mIdx;
      }
    } else {
      const bpResp = await getLiveClientTabGrid_(sbCtx, "Cash");
      const cashVGrid = Array.isArray(bpResp?.data?.values_grid) ? bpResp.data.values_grid : [];
      if (!Number.isInteger(rowNum) && lineKey) {
        const targetLk = String(lineKey).trim().toLowerCase();
        const reqTbl = targetLk.startsWith("t2:") ? 2 : targetLk.startsWith("t1:") ? 1 : 0;
        const bareLk = targetLk.replace(/^t[12]:/, "");
        for (let r = 1; r < cashVGrid.length; r++) {
          const rowNum1 = r + 1;
          if (reqTbl === 1 && rowNum1 >= 43) continue;
          if (reqTbl === 2 && rowNum1 < 43) continue;
          if (String(cashVGrid[r]?.[0] ?? "").trim().toLowerCase() === bareLk) {
            rowNum = rowNum1;
            break;
          }
        }
      }
      if (!Number.isInteger(finalColIdx) && effectiveMonthKey) {
        const hdrMap = parseMonthlyHeaderColMap_(Array.isArray(cashVGrid[0]) ? cashVGrid[0] : []);
        if (hdrMap.byMonthKey.has(String(effectiveMonthKey).trim())) {
          finalColIdx = hdrMap.byMonthKey.get(String(effectiveMonthKey).trim());
        }
      }
    }
  }
  if (!Number.isInteger(finalColIdx)) {
    finalColIdx =
      colIdx !== undefined && colIdx !== null && colIdx !== ""
        ? parseInt(colIdx, 10)
        : colLetter
          ? colLetterToNum(colLetter) - 1
          : NaN;
  }

  const cleanMonthKey = /^\d{4}-\d{2}$/.test(String(monthKey || "").trim()) ? String(monthKey).trim() : "";
  if (!Number.isInteger(rowNum) || rowNum < 1 || rowNum > 100) {
    throw new Error("Invalid Cash row index: must be an integer between 1 and 100.");
  }
  const isOutOfWindowSemanticYm = Boolean(cleanMonthKey && (!Number.isInteger(finalColIdx) || finalColIdx < 1 || finalColIdx > 36));
  if (!isOutOfWindowSemanticYm && (!Number.isInteger(finalColIdx) || finalColIdx < 1 || finalColIdx > 40)) {
    throw new Error("Notes can only be added between Column B and Column AO (column index 1 to 40).");
  }
  // `pulse_cash_adjustments` covers rows 1..80, cols 1..36, plus FY4+ semantic `period_ym` with `sheet_col_idx: null`
  if (rowNum > 80 || (!isOutOfWindowSemanticYm && finalColIdx > 36)) return { handled: false };

  const resolvedColIdx = isOutOfWindowSemanticYm ? null : finalColIdx;
  const finalColLetter = resolvedColIdx ? colIdxToLetter_(resolvedColIdx) : "";
  const cleanNote = String(note ?? "");
  await saveCashBatchDirect({
    clientName: sbCtx.clientName,
    clientSheetId,
    updates: [],
    cellNotes: [{ sheetRow: rowNum, colIdx: resolvedColIdx, colLetter: finalColLetter, lineKey, monthKey: cleanMonthKey || monthKey, note: cleanNote }],
    isAdmin: true,
  });

  return {
    handled: true,
    success: true,
    cellRef: finalColLetter ? `${finalColLetter}${rowNum}` : `${cleanMonthKey}:R${rowNum}`,
    sheetRow: rowNum,
    colIdx: resolvedColIdx,
    monthKey: cleanMonthKey || monthKey || "",
    note: cleanNote,
    clientName: sbCtx.clientName,
    masterSheetId: sbCtx.masterSheetId,
  };
}

// ============================================================================
// JOBS, INVOICES & EXPENSE SLOTS DIRECT WRITERS
// ============================================================================

export async function markPipelineCopiedDirect({
  clientSheetId,
  pipelineRow,
  jobUuid = null,
  clientName = "",
  endClientName = "",
  jobName = "",
  projectCode = "",
}) {
  const parsedPipeRow = parseInt(pipelineRow, 10);
  if (!clientSheetId || (!jobUuid && (Number.isNaN(parsedPipeRow) || parsedPipeRow < 2 || parsedPipeRow > 5000))) {
    throw Object.assign(new Error("Missing or invalid clientSheetId or pipelineRow"), { statusCode: 400 });
  }
  const sbCtx = await resolveDirectWriteContext_({ spreadsheetId: clientSheetId, clientName });
  if (!isDirectRelationalWriteEnabled(sbCtx, "jobs")) return { handled: false };

  const supabase = getSupabaseAdmin();
  let job = null;
  if (jobUuid && UUID_REGEX.test(String(jobUuid))) {
    const { data, error } = await supabase
      .from("pulse_jobs")
      .select("*")
      .eq("client_id", sbCtx.clientId)
      .eq("tab_type", "pipeline")
      .eq("id", jobUuid)
      .maybeSingle();
    if (error) throw new Error(`Failed loading Pipeline job ${jobUuid}: ${error.message}`);
    job = data;
  }
  if (!job && !Number.isNaN(parsedPipeRow) && parsedPipeRow >= 2) {
    const { data, error: fetchErr } = await supabase
      .from("pulse_jobs")
      .select("*")
      .eq("client_id", sbCtx.clientId)
      .eq("tab_type", "pipeline")
      .eq("sheet_row_num", parsedPipeRow)
      .maybeSingle();
    if (fetchErr) throw new Error(`Failed loading Pipeline row ${parsedPipeRow}: ${fetchErr.message}`);
    job = data;
  }
  if (!job?.id && (projectCode || endClientName || jobName)) {
    const { data: pipeJobs } = await fetchAllPagedRows(() =>
      supabase
        .from("pulse_jobs")
        .select("*")
        .eq("client_id", sbCtx.clientId)
        .eq("tab_type", "pipeline")
        .order("id", { ascending: true })
    );
    const norm = (v) => String(v ?? "").trim().toLowerCase();
    const nc = norm(endClientName);
    const nj = norm(jobName);
    const nCode = norm(projectCode);
    if (nCode) {
      const codeMatches = (pipeJobs || []).filter((j) => norm(j.project_code) === nCode);
      if (codeMatches.length === 1) job = codeMatches[0];
    }
    if (!job && (nc || nj)) {
      const nameMatches = (pipeJobs || []).filter(
        (j) => (!nc || norm(j.customer_name) === nc) && (!nj || norm(j.job_name) === nj)
      );
      if (nameMatches.length === 1) job = nameMatches[0];
    }
  }
  if (!job?.id) return { handled: false };

  const rawScalars = job.raw_scalars && typeof job.raw_scalars === "object" ? { ...job.raw_scalars } : {};
  const customFormulas = job.custom_formulas && typeof job.custom_formulas === "object" ? { ...job.custom_formulas } : {};
  const semanticFormulas = job.semantic_formulas && typeof job.semantic_formulas === "object" ? { ...job.semantic_formulas } : {};
  rawScalars["107"] = "Yes";
  delete customFormulas["0:107"];
  delete customFormulas["fg:0:107"];
  delete semanticFormulas.copied_to_confirmed;

  const split = splitEntityFormulasAndNotes({
    entityType: "job",
    record: { ...job, custom_formulas: customFormulas },
    tabName: "Pipeline",
  });

  const { error } = await supabase
    .from("pulse_jobs")
    .update({
      copied_to_confirmed: "Yes",
      raw_scalars: rawScalars,
      custom_formulas: customFormulas,
      semantic_formulas: semanticFormulas,
      field_formulas: split.fieldFormulas,
      field_notes: split.fieldNotes,
    })
    .eq("id", job.id)
    .eq("client_id", sbCtx.clientId);
  if (error) throw new Error(`Failed updating Pipeline DD${job.sheet_row_num || parsedPipeRow}: ${error.message}`);

  await syncJobBridgeLayoutAfterDirectWrite(supabase, sbCtx, { tabName: "Pipeline", jobId: job.id, repackSlots: false });
  await commitDirectRelationalProjectionToEngine_(sbCtx, ["Pipeline"], { deferComparisonRecompute: true });
  return { handled: true, success: true };
}

export async function updatePerformanceInputCellDirect({
  clientSheetId,
  clientName,
  rowNum = null,
  colIdx = null,
  section = "",
  lineKey = "",
  fieldKey = "",
  fyId = "",
  periodYm = "",
  value,
  deferBackgroundRecompute = false,
  confirmFormulaOverride = false,
  isSysAdmin = false,
}) {
  const sbCtx = await resolveDirectWriteContext_({ spreadsheetId: clientSheetId, clientName });
  if (!isDirectRelationalWriteEnabled(sbCtx, "inputs")) return { handled: false };

  const supabase = getSupabaseAdmin();
  const isPureEntityPerf = resolveStage2WriteMode_(sbCtx) === "pure_entity";
  const PERF_FIELD_TO_ROW = {
    forecast_actual: 2,
    tax_rate_cashflow: 55,
    tax_rate_actual: 72,
  };
  let targetRow = NaN;
  if (fieldKey && PERF_FIELD_TO_ROW[String(fieldKey).trim()]) {
    targetRow = PERF_FIELD_TO_ROW[String(fieldKey).trim()];
  }
  if (!Number.isInteger(targetRow) && (lineKey || section) && supabase) {
    const { data: perfRows } = await supabase
      .from("pulse_financial_statements")
      .select("row_index, section, line_label")
      .eq("client_id", sbCtx.clientId)
      .eq("statement_type", "performance");
    const lk = String(lineKey || "").trim().toLowerCase();
    const secLow = String(section || "").trim().toLowerCase();
    const match = (perfRows || []).find((r) => {
      const lbl = String(r.line_label || "").trim().toLowerCase();
      const s = String(r.section || "").trim().toLowerCase();
      if (lk && secLow) return (lbl === lk || lbl.replace(/[^a-z0-9]+/g, "_") === lk) && s === secLow;
      if (lk) return lbl === lk || lbl.replace(/[^a-z0-9]+/g, "_") === lk;
      return secLow && s === secLow;
    });
    const matchedRowIdx = toPositiveRowNum(match?.row_index);
    if (matchedRowIdx !== null) targetRow = matchedRowIdx;
  }
  if (!Number.isInteger(targetRow)) {
    targetRow = parseInt(rowNum, 10);
  }

  let targetCol = NaN;
  let tkiPerf = null;
  if (periodYm && supabase) {
    tkiPerf = await loadTenantKeyInfo(sbCtx.clientId, { supabase }).catch(() => null);
    const cal = tkiPerf?.bridgeFyCalendar || tkiPerf?.fyCalendar || (tkiPerf?.fy_start_date ? computeFyCalendar(tkiPerf.sheet_fy_start_date || tkiPerf.fy_start_date) : null);
    const mIdx = (cal?.months || []).findIndex((m) => m?.ym === String(periodYm).trim());
    if (mIdx >= 0 && mIdx < 12) targetCol = 6 + mIdx;
    else if (mIdx >= 12 && mIdx < 24) targetCol = 21 + (mIdx - 12);
    else if (mIdx >= 24 && mIdx < 36) targetCol = 36 + (mIdx - 24);
  } else if (fyId && String(fieldKey || "").toLowerCase().includes("total")) {
    const fyLow = String(fyId).trim().toLowerCase();
    if (fyLow === "fy1") targetCol = 18;
    else if (fyLow === "fy2") targetCol = 33;
    else if (fyLow === "fy3") targetCol = 48;
  }
  if (!Number.isInteger(targetCol) && colIdx !== null && colIdx !== undefined && colIdx !== "") {
    targetCol = parseInt(colIdx, 10);
  }

  if (!Number.isInteger(targetRow) || targetRow < 1 || !Number.isInteger(targetCol) || targetCol < 0) {
    throw new Error("Invalid Performance cell coordinate.");
  }

  const bpResp = isPureEntityPerf
    ? { data: null }
    : await getLiveClientTabGrid_(sbCtx, "Performance", {
        valuesOnly: false,
        includeNotes: true,
      }).catch(() => ({ data: null }));
  const bp = bpResp?.data || null;
  const isPureRelFin =
    isPureEntityPerf ||
    sbCtx.financialsMode === "relational" ||
    sbCtx.phase9CalcMode === "pure_relational" ||
    sbCtx.gridStorageRetired === true;
  if (!bp && !isPureRelFin) return { handled: false };

  const valuesGrid = Array.isArray(bp?.values_grid) ? bp.values_grid.map((r) => (Array.isArray(r) ? [...r] : [])) : [];
  const formulasGrid = Array.isArray(bp?.formulas_grid)
    ? bp.formulas_grid.map((r) => (Array.isArray(r) ? [...r] : []))
    : valuesGrid.map((r) => [...r]);
  const notesGrid = bp?.notes_grid && typeof bp.notes_grid === "object" ? { ...bp.notes_grid } : {};

  const r0 = targetRow - 1;
  const finCfgPre =
    supabase && isPureRelFin
      ? await loadTenantFinancialTabMeta(sbCtx, { supabase }).catch(() => null)
      : null;
  const preExistingFormula =
    String(finCfgPre?.tab_meta?.Performance?.formulas_grid?.[r0]?.[targetCol] ?? "") ||
    String(formulasGrid[r0]?.[targetCol] ?? "");
  const preExistingVal = valuesGrid[r0]?.[targetCol] ?? "";
  const { conflicts: formulaConflicts, overridesToRecord, warningResponse } =
    detectNonJobExternalFormulaConflicts_({
      tabName: "Performance",
      edits: [
        {
          rowNum: targetRow,
          colIdx0: targetCol,
          colLetter: colIdxToLetter_(targetCol),
          fieldName: `${String(valuesGrid[r0]?.[0] || `Performance row ${targetRow}`).trim()} (${colIdxToLetter_(targetCol)})`,
          existingFormula: preExistingFormula,
          incomingVal: value === null || value === undefined ? "" : value,
          existingVal: preExistingVal,
        },
      ],
      isSysAdmin,
    });
  if (formulaConflicts.length > 0 && !confirmFormulaOverride) {
    return warningResponse;
  }

  while (valuesGrid.length <= r0) valuesGrid.push([]);
  while (formulasGrid.length <= r0) formulasGrid.push([]);
  while (valuesGrid[r0].length <= targetCol) valuesGrid[r0].push("");
  while (formulasGrid[r0].length <= targetCol) formulasGrid[r0].push("");

  const rawStr = value === null || value === undefined ? "" : value;
  const isFormulaCandidate = typeof rawStr === "string" && rawStr.trim().startsWith("=");
  const isTriggerLike = typeof rawStr === "string" && /^[\s'’]*[=+\-@]/.test(rawStr) && isNaN(Number(rawStr.trim()));
  const isFormulaWrite = isFormulaCandidate && !DANGEROUS_FORMULA_FN_RE.test(rawStr);
  if (isFormulaWrite) {
    const cleanFormula = rawStr.trim();
    formulasGrid[r0][targetCol] = cleanFormula;
  } else {
    const sanitized = sanitizeFormulaInput(typeof rawStr === "string" ? rawStr : rawStr);
    const normalized = isFormulaCandidate
      ? sanitized
      : normalizeCellForStorage("client", "Performance", r0, targetCol, sanitized, "USER_ENTERED", null, null);
    const rawStored = normalized === null || normalized === undefined ? "" : normalized;
    const storedVal =
      typeof rawStored === "string" && /^[\s'’]*[=+\-@]/.test(rawStored) && isNaN(Number(rawStored.trim()))
        ? sanitizeFormulaInput(rawStored)
        : rawStored;
    valuesGrid[r0][targetCol] = storedVal;
    formulasGrid[r0][targetCol] = storedVal;
  }

  if (supabase && isPureRelFin) {
    const sliceFixed = (arr, start, count) => {
      const out = [];
      for (let i = 0; i < count; i++) {
        const v = arr[start + i];
        out.push(v === undefined || v === null ? "" : v);
      }
      return out;
    };
    const parseTotalOrNull = (arr, primaryCol, altCol) => {
      for (const c of [primaryCol, altCol]) {
        const raw = arr[c];
        if (typeof raw === "number" && Number.isFinite(raw)) return raw;
        let s = String(raw ?? "").replace(/[£$€,\s]/g, "").trim();
        if (!s) continue;
        const isPct = s.endsWith("%");
        if (isPct) s = s.slice(0, -1).trim();
        if (/^\((.*)\)$/.test(s)) s = `-${s.slice(1, -1).trim()}`;
        if (s && /^-?\d+(?:\.\d+)?$/.test(s)) {
          const n = Number(s);
          return isPct ? n / 100 : n;
        }
      }
      return null;
    };
    const { data: existingStmt, error: stFetchErr } = await supabase
      .from("pulse_financial_statements")
      .select("id, section, line_label, raw_row, fy_months_by_index")
      .eq("client_id", sbCtx.clientId)
      .eq("statement_type", "performance")
      .eq("row_index", targetRow)
      .maybeSingle();
    if (stFetchErr) throw new Error(`Failed loading Performance row ${targetRow}: ${stFetchErr.message}`);

    const updatedRow = Array.isArray(valuesGrid[r0]) ? [...valuesGrid[r0]] : [];
    if (!bp && Array.isArray(existingStmt?.raw_row)) {
      for (let ci = 0; ci < existingStmt.raw_row.length; ci++) {
        if (ci !== targetCol && (updatedRow[ci] === undefined || updatedRow[ci] === "")) {
          updatedRow[ci] = existingStmt.raw_row[ci];
        }
      }
      updatedRow[targetCol] = valuesGrid[r0][targetCol];
    }

    const perfTki = tkiPerf || (await loadTenantKeyInfo(sbCtx.clientId, { supabase }).catch(() => null));
    const perfDual = perfTki && (perfTki.fy_start_date || perfTki.sheet_fy_start_date) ? computeDualFyCalendars(perfTki) : null;
    const perfFyOffset = Number.isInteger(perfDual?.bridgeOffsetYears) ? Math.max(0, perfDual.bridgeOffsetYears) : 0;
    const nextFyByIndex =
      existingStmt?.fy_months_by_index && typeof existingStmt.fy_months_by_index === "object" && !Array.isArray(existingStmt.fy_months_by_index)
        ? { ...existingStmt.fy_months_by_index }
        : {};
    const fy1Slice = sliceFixed(updatedRow, 6, 12);
    const fy2Slice = sliceFixed(updatedRow, 21, 12);
    const fy3Slice = sliceFixed(updatedRow, 36, 12);
    nextFyByIndex[String(perfFyOffset)] = fy1Slice;
    nextFyByIndex[String(perfFyOffset + 1)] = fy2Slice;
    nextFyByIndex[String(perfFyOffset + 2)] = fy3Slice;

    const DEFAULT_PERF_ROW_META = {
      2: { section: "header", line_label: "Forecast / Actual" },
      55: { section: "tax", line_label: "Corporation tax rate (cashflow)" },
      72: { section: "tax", line_label: "Corporation tax rate (actual)" },
    };
    const defaultMeta = DEFAULT_PERF_ROW_META[targetRow] || { section: "", line_label: "" };
    const nowIso = new Date().toISOString();
    const stmtPayload = {
      client_id: sbCtx.clientId,
      client_name: sbCtx.clientName,
      statement_type: "performance",
      row_index: targetRow,
      section: existingStmt?.section || defaultMeta.section,
      line_label: existingStmt?.line_label || String(updatedRow[0] || defaultMeta.line_label).trim(),
      fy1_months: fy1Slice,
      fy1_total: parseTotalOrNull(updatedRow, 18, 19),
      fy2_months: fy2Slice,
      fy2_total: parseTotalOrNull(updatedRow, 33, 34),
      fy3_months: fy3Slice,
      fy3_total: parseTotalOrNull(updatedRow, 48, 49),
      fy_months_by_index: nextFyByIndex,
      raw_row: updatedRow,
      updated_at: nowIso,
    };
    const { error: stUpdErr } = await supabase
      .from("pulse_financial_statements")
      .upsert(stmtPayload, { onConflict: "client_id,statement_type,row_index" });
    if (stUpdErr) throw new Error(`Failed saving Performance row ${targetRow}: ${stUpdErr.message}`);

    const finCfg = await loadTenantFinancialTabMeta(sbCtx, { supabase }).catch(() => ({ tab_meta: {} }));
    const prevTabMeta = finCfg?.tab_meta && typeof finCfg.tab_meta === "object" ? finCfg.tab_meta : {};
    const prevPerfFormulas = prevTabMeta?.Performance?.formulas_grid;
    if (isFormulaWrite || isFormulaCandidate || isTriggerLike || (Array.isArray(prevPerfFormulas) && prevPerfFormulas.length > 0)) {
      const mergedFormulasGrid =
        Array.isArray(prevPerfFormulas) && prevPerfFormulas.length > 0
          ? prevPerfFormulas.map((r) => (Array.isArray(r) ? [...r] : []))
          : formulasGrid.map((r) => (Array.isArray(r) ? [...r] : []));
      while (mergedFormulasGrid.length <= r0) mergedFormulasGrid.push([]);
      while (mergedFormulasGrid[r0].length <= targetCol) mergedFormulasGrid[r0].push("");
      mergedFormulasGrid[r0][targetCol] = formulasGrid[r0][targetCol];
      await patchTenantFinancialTabMeta(
        sbCtx,
        {
          tab_meta: {
            Performance: {
              ...(prevTabMeta.Performance || {}),
              present: true,
              row_count: Math.max(Number(prevTabMeta?.Performance?.row_count) || 0, mergedFormulasGrid.length),
              col_count: Math.max(Number(prevTabMeta?.Performance?.col_count) || 0, mergedFormulasGrid[r0].length),
              formulas_grid: mergedFormulasGrid,
              updated_at: nowIso,
            },
          },
        },
        { supabase, clientName: sbCtx.clientName }
      );
    }

    const { invalidateClientRelationalFinancialsCache } = await import("./relationalFinancialsService.js");
    invalidateClientRelationalFinancialsCache(sbCtx.clientName);
  }

  if (!sbCtx.gridStorageRetired && sbCtx.phase9CalcMode !== "pure_relational") {
    if (sbCtx.financialsMode === "relational") {
      const { reconcileClientFinancialsFromGrids } = await import("./relationalFinancialsService.js");
      await reconcileClientFinancialsFromGrids(sbCtx, ["Performance"], {
        preloadedGrids: {
          Performance: { values_grid: valuesGrid, formulas_grid: formulasGrid, notes_grid: notesGrid },
        },
      });
    }
  }

  if (formulaConflicts.length > 0 && confirmFormulaOverride) {
    await recordNonJobFormulaOverrides_(supabase, sbCtx.clientId, "Performance", overridesToRecord);
  }

  await commitDirectRelationalProjectionToEngine_(sbCtx, ["Performance"], {
    deferBackgroundRecompute: Boolean(deferBackgroundRecompute),
    skipPrimaryRelationalInputsSync: true,
    deferComparisonRecompute: true,
  });
  return {
    handled: true,
    success: true,
    clientName: sbCtx.clientName,
    masterSheetId: sbCtx.masterSheetId,
  };
}
