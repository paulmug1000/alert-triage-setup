/**
 * ============================================================================
 * PMA BUDGET SERVICE (services/budgetPmaService.js)
 * ============================================================================
 * High-performance batched operations for the PMA Budget screen:
 *   - Batched cell & note saves with deferred Master comparison recomputes
 *   - Add Budget expense category
 *   - Save & recompute salary increase rules (company-wide & individual)
 *   - Preview & apply "Pull latest employee information" (excluding Dividends)
 *   - Preview "Pull current expenses" for the active FY
 *   - Preview "Pull previous FY actuals & monthly averages" (Year 0 / prior FY)
 *   - Apply pulled expenses in one batch
 * ============================================================================
 */

import crypto from "node:crypto";
import { getSupabaseAdmin, fetchAllPagedRows } from "./supabaseClient.js";
import { toPositiveRowNum } from "../utils/rowNumHelpers.js";
import { logPmaActivity } from "./pmaLogger.js";
import { commitDirectRelationalProjectionToEngine_ } from "./masterEngineService.js";
import { withDeferredClientCommit } from "./deferredCommitAndRecalcCoordinator.js";
import { applyNormalizedCellWrite_, colIdxToLetter_, formatExcelSerialOrDateText_, hydrateEntityFormulasAndNotes_, loadClientYmLookups_, mergePreservedOutOfWindowYmMap_, parseDeliveryFraction_, parseNumericOrDefault_, resolveSemanticMonthlyColMap_, syncLiveSalaryIncreaseRulesToEmployees_ } from "./relationalWorkspaceService.js";
import { convertColMapToYmMap, splitEntityFormulasAndNotes } from "./phase8BridgeLayoutService.js";
import { detectNonJobExternalFormulaConflicts_, formulaRefsExternalOrCustomTab_, recordNonJobFormulaOverrides_ } from "./formulaOverrideHelper.js";
import { recordAuthorizedBridgeRowReorder } from "./clientSheetBridgeService.js";
import { checkBudgetSalaryParitySchemaStatus } from "./budgetSalaryParitySchemaStatus.js";
import { checkEmployeeAdjustmentsSchemaStatus } from "./employeeAdjustmentsSchemaStatus.js";
import { assertBudgetFyEditableFromRollups, mapSalaryIncreaseRulesToEmployees } from "./budgetSalarySyncService.js";
import { loadTenantKeyInfo, computeFyCalendar } from "./tenantKeyInfoService.js";
import { loadTenantConnectorConfig } from "./stage6SchemaStatus.js";
import { fetchExpensesData } from "./expensesService.js";
import { computeRechargedExpensesByMonth } from "./calcEngine/jobVectors.js";
import { normalizeAccountingInvoiceDbRow } from "./sharedHelpers.js";
import { evaluatePmaExpenseFyRelevance, isSystemManagedCommissionExpenseLabel } from "../utils/outgoingFyVisibilityHelpers.js";
import { isBudgetCellEditable } from "./viewsService.js";
import { sanitizeFormulaInput, stripSheetTextEscape, toSheetDateFormat, parseLocaleNumberInput } from "../utils/helpers.js";
import { DEFAULT_SALARY_PARITY_MIN_FY_START_YM, computeEmployerMonthlyCost, extractPayrollTaxTable, filterSalaryIncreaseRulesForFy, formatBudgetDateDMmmYy, formatCleanFyLabel, getBudgetColFyIdx, getBudgetFyMetaCols, isBudgetPerFyEnabled, isBudgetSalaryParityFy, isBudgetSalaryTemplateFormula, isExternalCommissionExpenseCategoryName, isPerFyBudgetSection, isSystemBudgetCommissionExpenseItem, mapBudgetColToCanonicalScalar, normalizeBudgetCategoryName, normalizeBudgetCommissionsByFy, parseBudgetDateToSerial, parsePensionOptInFlag, resolveBudgetSalaryFields, resolveEffectiveSalaryForMonth } from "../utils/budgetCalcHelper.js";
import { BUDGET_SECTION_BY_ROW, EXCEL_EPOCH_UTC_MS, MONTHLY_36_COLS, PROTOTYPE_KEYS, buildClearedBudgetRowPatch_, buildEmptyBudgetRowPayload, fetchAllClientTableRows_, fetchBudgetItemsForClient, filterBudgetRowsForFy_, findFreeBudgetSlots_, hasOtherFyBudgetActivity_, headerValToIsoYm_, isNonExpensePlSection_, loadBudgetPerFyContext_, persistBudgetItemUpdates, rebuildBudgetViewPayload, resolveBudgetContext, resolveBudgetFyContext_, resolveRechargedSectionMeta_, round2 } from "./budgetPmaShared.js";
import { resolveBudgetFyLabel_ } from "./budgetPmaStructureAndSnapshotsService.js";

/**
 * Saves batched cell edits and cell notes on Budget in a single round-trip
 * with deferred Master comparisons for fast response times.
 */
export async function saveBudgetBatch({
  clientName = "",
  clientSheetId = "",
  masterSheetId = "",
  fyIdx = null,
  fyStartYm = "",
  updates = [],
  cellNotes = [],
  confirmFormulaOverride = false,
  isSysAdmin = false,
  userEmail = "",
}) {
  const { sbCtx, cleanClientId, cleanMasterId } = await resolveBudgetContext({
    clientName,
    clientSheetId,
    masterSheetId,
  });
  const supabase = getSupabaseAdmin();

  if ((!updates || updates.length === 0) && (!cellNotes || cellNotes.length === 0)) {
    const rebuilt = await rebuildBudgetViewPayload(sbCtx, cleanClientId, cleanMasterId);
    return { success: true, updatedCount: 0, ...rebuilt };
  }

  const [existingRows, ymLookups, perFyCtx, paritySchema, tkiBud] = await Promise.all([
    fetchBudgetItemsForClient(supabase, sbCtx.clientId),
    loadClientYmLookups_(sbCtx, supabase),
    loadBudgetPerFyContext_(supabase, sbCtx),
    checkBudgetSalaryParitySchemaStatus(supabase),
    loadTenantKeyInfo(sbCtx.clientId, { supabase }).catch(() => null),
  ]);
  const effBudSep = tkiBud?.thousands_separator || (String(tkiBud?.currency_symbol || "").trim() === "€" ? "." : ",");
  const salaryParitySchemaReady = Boolean(paritySchema?.schemaReady);
  const perFyEnabled = isBudgetPerFyEnabled(existingRows, perFyCtx?.nbRow?.budget_rollups || null);
  const fyCtx = resolveBudgetFyContext_(ymLookups, { fyIdx, fyStartYm });

  const byRow = new Map();
  const byFyAndRow = new Map();
  const byId = new Map();
  for (const r of existingRows) {
    if (r?.id) byId.set(String(r.id).trim(), r);
    const rn = toPositiveRowNum(r.sheet_row_num);
    if (rn !== null) {
      const rFy = String(r.fy_start_ym || "").trim();
      if (rFy) byFyAndRow.set(`${rFy}:${rn}`, r);
      if (!byRow.has(rn) || !rFy || rFy === fyCtx.fyStartYm) {
        byRow.set(rn, r);
      }
    }
  }

  const MONTHLY_36_COL_SET = new Set(MONTHLY_36_COLS);
  const BUDGET_FIELD_TO_COL = {
    name: 0,
    equivSalary: 1,
    equiv_salary: 1,
    makingUpCosPct: 1,
    making_up_cos_pct: 1,
    startDate: 2,
    start_date: 2,
    endDate: 3,
    end_date: 3,
    deliveryPct: 4,
    delivery_pct: 4,
  };
  const SEMANTIC_SALARY_FIELD_MAP = {
    fteSalary: "fteSalary",
    fte_salary: "fteSalary",
    fte: "fte",
    pensionOptIn: "pensionOptIn",
    pension_opt_in: "pensionOptIn",
    has_pension: "pensionOptIn",
    hasPension: "pensionOptIn",
  };
  const resolveBudgetColTarget_ = (entry) => {
    const fieldKey = String(entry?.field || "").trim();
    if (fieldKey && Object.prototype.hasOwnProperty.call(SEMANTIC_SALARY_FIELD_MAP, fieldKey)) {
      return {
        origColIdx: 1,
        cIdx: 1,
        inferredFyIdx: null,
        outOfWinYm: null,
        semanticSalaryField: SEMANTIC_SALARY_FIELD_MAP[fieldKey],
      };
    }
    if (fieldKey && Object.prototype.hasOwnProperty.call(BUDGET_FIELD_TO_COL, fieldKey)) {
      const canonicalC = BUDGET_FIELD_TO_COL[fieldKey];
      return { origColIdx: canonicalC, cIdx: canonicalC, inferredFyIdx: null, outOfWinYm: null, semanticSalaryField: null };
    }
    const cleanYm = String(entry?.periodYm || entry?.monthKey || entry?.isoMonth || "").trim();
    if (/^\d{4}-\d{2}$/.test(cleanYm)) {
      const mapped = ymLookups?.Budget?.ymToCol?.get(cleanYm);
      if (Number.isInteger(mapped)) {
        return { origColIdx: mapped, cIdx: mapped, inferredFyIdx: getBudgetColFyIdx(mapped), outOfWinYm: null, semanticSalaryField: null };
      }
      return { origColIdx: null, cIdx: null, inferredFyIdx: null, outOfWinYm: cleanYm, semanticSalaryField: null };
    }
    const rawCIdx = entry?.colIdx;
    if (rawCIdx !== undefined && rawCIdx !== null && rawCIdx !== "" && Number.isInteger(Number(rawCIdx))) {
      const numCol = Number(rawCIdx);
      const scalarMapped = mapBudgetColToCanonicalScalar(numCol);
      return {
        origColIdx: numCol,
        cIdx: scalarMapped ? scalarMapped.scalarIdx : numCol,
        inferredFyIdx: scalarMapped ? scalarMapped.fyIdx : getBudgetColFyIdx(numCol),
        outOfWinYm: null,
        semanticSalaryField: null,
      };
    }
    return { origColIdx: NaN, cIdx: NaN, inferredFyIdx: null, outOfWinYm: null, semanticSalaryField: null };
  };
  const isSemanticBudgetEditable_ = (section, cIdx, outOfWinYm) => {
    if (outOfWinYm) {
      return (
        section === "expense" ||
        section === "contractor" ||
        section === "dividend" ||
        section === "salary" ||
        section === "revenue" ||
        section === "direct_cost" ||
        section === "income" ||
        section === "manual_income"
      );
    }
    if (!Number.isInteger(cIdx)) return false;
    if (section === "expense" || section === "contractor") {
      return cIdx === 0 || cIdx === 4 || MONTHLY_36_COL_SET.has(cIdx);
    }
    if (section === "salary") return (cIdx >= 0 && cIdx <= 4) || MONTHLY_36_COL_SET.has(cIdx);
    if (section === "dividend") return cIdx === 4 || MONTHLY_36_COL_SET.has(cIdx);
    if (section === "revenue" || section === "direct_cost" || section === "income" || section === "manual_income") {
      return (cIdx >= 0 && cIdx <= 4) || MONTHLY_36_COL_SET.has(cIdx);
    }
    if (section === "making_up_cos") return cIdx === 1;
    return false;
  };
  const resolveBudgetItemTarget_ = (entry, inferredFyIdx = null) => {
    const uuid = String(entry?.budgetItemUuid || entry?.itemId || "").trim();
    if (uuid) {
      const found = byId.get(uuid) || null;
      if (!found) {
        throw new Error(isSysAdmin ? `Budget item ${uuid} not found.` : "Selected item could not be found.");
      }
      const rn = found.sheet_row_num != null && found.sheet_row_num !== "" ? parseInt(found.sheet_row_num, 10) : null;
      return { stateKey: `id:${found.id}`, existing: found, rn: Number.isInteger(rn) ? rn : null, targetFyStartYm: found.fy_start_ym || null };
    }
    const rn = parseInt(entry?.sheetRow, 10);
    const secHint = Number.isInteger(rn) ? BUDGET_SECTION_BY_ROW.get(rn) : null;
    if (perFyEnabled && Number.isInteger(rn) && isPerFyBudgetSection(secHint, rn)) {
      const entryFyIdx = Number.isInteger(inferredFyIdx) ? inferredFyIdx : fyCtx.cleanFyIdx;
      const targetFyStartYm = fyCtx.fyStartYms[entryFyIdx] || fyCtx.fyStartYm || "";
      const existing = byFyAndRow.get(`${targetFyStartYm}:${rn}`) || null;
      return {
        stateKey: existing?.id ? `id:${existing.id}` : `row:${targetFyStartYm}:${rn}`,
        existing,
        rn,
        targetFyStartYm,
      };
    }
    const existing = Number.isInteger(rn) ? (byRow.get(rn) || null) : null;
    return {
      stateKey: existing?.id ? `id:${existing.id}` : `row:${rn}`,
      existing,
      rn: Number.isInteger(rn) ? rn : null,
      targetFyStartYm: null,
    };
  };

  const touchedItems = new Map();
  const normalizedUpdates = [];
  for (const u of updates || []) {
    const { origColIdx, cIdx, inferredFyIdx, outOfWinYm, semanticSalaryField } = resolveBudgetColTarget_(u);
    const target = resolveBudgetItemTarget_(u, inferredFyIdx);
    const section = target.existing?.section || (Number.isInteger(target.rn) ? BUDGET_SECTION_BY_ROW.get(target.rn) : null) || "expense";
    const canEdit = target.rn !== null
      ? (outOfWinYm ? isSemanticBudgetEditable_(section, null, outOfWinYm) : Number.isInteger(origColIdx) && isBudgetCellEditable(target.rn, origColIdx))
      : isSemanticBudgetEditable_(section, cIdx, outOfWinYm);
    if (!canEdit || (target.rn === null && !target.existing?.id) || (semanticSalaryField && section !== "salary")) {
      throw new Error(
        isSysAdmin
          ? `Cell ${colIdxToLetter_(Number.isInteger(origColIdx) ? origColIdx : 0)}${target.rn ?? "?"} is not editable.`
          : "One or more selected fields cannot be edited."
      );
    }
    const rawVal = u?.value ?? "";
    const strVal = String(rawVal).trim();
    if (semanticSalaryField === "fteSalary") {
      if (strVal !== "") {
        const cleanSal = parseLocaleNumberInput(strVal, effBudSep);
        if (!Number.isFinite(cleanSal) || cleanSal < 0) {
          throw new Error("FTE salary must be a valid non-negative number.");
        }
      }
    } else if (semanticSalaryField === "fte") {
      const cleanFte = Number(strVal);
      if (!Number.isFinite(cleanFte) || cleanFte <= 0 || cleanFte > 2) {
        throw new Error("FTE must be greater than 0 and at most 2.");
      }
    }
    if ((cIdx === 4 || ((target.rn === 142 || section === "making_up_cos") && cIdx === 1)) && strVal !== "" && !strVal.startsWith("=")) {
      const cleanPct = parseFloat(strVal.replace(/[%\s,]/g, ""));
      if (!Number.isFinite(cleanPct) || cleanPct < 0 || cleanPct > 100) {
        throw new Error(
          `${(target.rn === 142 || section === "making_up_cos") && cIdx === 1 ? "Making up CoS target" : "Delivery %"} must be a percentage between 0 and 100.`
        );
      }
    }
    touchedItems.set(target.stateKey, target);
    normalizedUpdates.push({
      stateKey: target.stateKey,
      sheetRow: target.rn,
      colIdx: Number.isInteger(cIdx) ? cIdx : null,
      origColIdx: Number.isInteger(origColIdx) ? origColIdx : null,
      outOfWinYm,
      semanticSalaryField: semanticSalaryField || null,
      value: semanticSalaryField ? rawVal : sanitizeFormulaInput(rawVal),
    });
  }

  const normalizedNotes = [];
  for (const n of cellNotes || []) {
    const { origColIdx, cIdx, inferredFyIdx, outOfWinYm } = resolveBudgetColTarget_(n);
    const target = resolveBudgetItemTarget_(n, inferredFyIdx);
    const validTarget = target.rn !== null ? (target.rn >= 1 && target.rn <= 253) : Boolean(target.existing?.id);
    const validCol = Boolean(outOfWinYm) || (Number.isInteger(origColIdx) && origColIdx >= 0 && origColIdx <= 76);
    if (!validTarget || !validCol) {
      throw new Error(isSysAdmin ? "Invalid cell note coordinates." : "Invalid note target.");
    }
    touchedItems.set(target.stateKey, target);
    normalizedNotes.push({
      stateKey: target.stateKey,
      sheetRow: target.rn,
      colIdx: Number.isInteger(cIdx) ? cIdx : null,
      origColIdx: Number.isInteger(origColIdx) ? origColIdx : null,
      outOfWinYm,
      note: sanitizeFormulaInput(String(n?.note ?? "").trim()),
    });
  }

  if (normalizedUpdates.length === 0 && normalizedNotes.length === 0) {
    const rebuilt = await rebuildBudgetViewPayload(sbCtx, cleanClientId, cleanMasterId);
    return { success: true, updatedCount: 0, ...rebuilt };
  }

  for (const u of normalizedUpdates) {
    const t = touchedItems.get(u.stateKey);
    const rn = u.sheetRow ?? t?.rn;
    const sec = t?.existing?.section || (Number.isInteger(rn) ? BUDGET_SECTION_BY_ROW.get(rn) : "") || "";
    const isSalOrDiv =
      sec === "salary" ||
      sec === "dividend" ||
      sec === "dividends" ||
      (Number.isInteger(rn) && ((rn >= 58 && rn <= 112) || rn === 119));
    const isMonthScoped = Boolean(u.outOfWinYm) || (Number.isInteger(u.origColIdx) && u.origColIdx >= 6 && u.origColIdx <= 49);
    assertBudgetFyEditableFromRollups({
      rollups: perFyCtx?.nbRow?.budget_rollups || null,
      ymLookups,
      fyIdx: isMonthScoped ? null : (fyIdx ?? null),
      fyStartYm: isMonthScoped ? "" : String(t?.targetFyStartYm || t?.existing?.fy_start_ym || fyStartYm || "").trim(),
      colIdx: u.origColIdx,
      periodYm: u.outOfWinYm || "",
      touchesSalariesOrDividends: isSalOrDiv,
    });
  }
  for (const n of normalizedNotes) {
    const t = touchedItems.get(n.stateKey);
    const isMonthScoped = Boolean(n.outOfWinYm) || (Number.isInteger(n.origColIdx) && n.origColIdx >= 6 && n.origColIdx <= 49);
    assertBudgetFyEditableFromRollups({
      rollups: perFyCtx?.nbRow?.budget_rollups || null,
      ymLookups,
      fyIdx: isMonthScoped ? null : (fyIdx ?? null),
      fyStartYm: isMonthScoped ? "" : String(t?.targetFyStartYm || t?.existing?.fy_start_ym || fyStartYm || "").trim(),
      colIdx: n.origColIdx,
      periodYm: n.outOfWinYm || "",
      touchesSalariesOrDividends: false,
    });
  }

  const rowStates = new Map();
  const formulaEdits = [];
  for (const [stateKey, target] of touchedItems.entries()) {
    const existing = target.existing || { ...buildEmptyBudgetRowPayload(sbCtx, target.rn, null, target.targetFyStartYm), _isNew: true };
    const rawScalars = existing.raw_scalars && typeof existing.raw_scalars === "object" ? { ...existing.raw_scalars } : {};
    const monthlyValues = resolveSemanticMonthlyColMap_(existing, "monthly_ym_values", "monthly_values", ymLookups.Budget.ymToCol);
    const outOfWinYmValues = existing.monthly_ym_values && typeof existing.monthly_ym_values === "object" ? { ...existing.monthly_ym_values } : {};
    const { customFormulas, cellNotes: rowNotes } = hydrateEntityFormulasAndNotes_(existing, {
      entityType: "budget_item",
      ymLookup: ymLookups.Budget,
    });
    const outOfWinFieldFormulas = existing.field_formulas && typeof existing.field_formulas === "object" ? { ...existing.field_formulas } : {};
    const outOfWinFieldNotes = existing.field_notes && typeof existing.field_notes === "object" ? { ...existing.field_notes } : {};
    rowStates.set(stateKey, {
      rn: target.rn,
      existing,
      rawScalars,
      monthlyValues,
      outOfWinYmValues,
      customFormulas,
      rowNotes,
      outOfWinFieldFormulas,
      outOfWinFieldNotes,
      updatePatch: {},
    });
  }

  for (const u of normalizedUpdates) {
    if (u.outOfWinYm || !Number.isInteger(u.colIdx)) continue;
    if (u.semanticSalaryField === "fte" || u.semanticSalaryField === "pensionOptIn") continue;
    const st = rowStates.get(u.stateKey);
    const effRowNum = st.rn ?? st.existing?.sort_order ?? 150;
    const existingVal = u.colIdx <= 4 ? (st.rawScalars[String(u.colIdx)] ?? "") : (st.monthlyValues[String(u.colIdx)] ?? "");
    const displayCol = Number.isInteger(u.origColIdx) ? u.origColIdx : u.colIdx;
    formulaEdits.push({
      rowNum: effRowNum,
      colIdx0: displayCol,
      colLetter: colIdxToLetter_(displayCol),
      fieldName: `${st.existing.name || `Budget row ${effRowNum}`} (${colIdxToLetter_(displayCol)})`,
      existingFormula: st.customFormulas[String(u.colIdx)] || "",
      incomingVal: u.value,
      existingVal,
    });
  }

  const { conflicts, overridesToRecord, warningResponse } = detectNonJobExternalFormulaConflicts_({
    tabName: "Budget",
    edits: formulaEdits,
    isSysAdmin,
  });
  if (conflicts.length > 0 && !confirmFormulaOverride) {
    return warningResponse;
  }

  for (const u of normalizedUpdates) {
    const st = rowStates.get(u.stateKey);
    const section = st.existing.section;
    const effRowNum = st.rn ?? (section === "salary" ? 58 : section === "contractor" ? 126 : section === "dividend" ? 118 : 150);
    const r0 = effRowNum - 1;
    if (u.outOfWinYm) {
      let valToWrite = u.value;
      const isBlankVal =
        valToWrite === "" ||
        valToWrite === null ||
        valToWrite === undefined ||
        (typeof valToWrite === "string" && valToWrite.trim() === "");
      if (section === "expense" && isBlankVal) valToWrite = 0;
      else if (typeof valToWrite === "string" && !valToWrite.trim().startsWith("=")) {
        const parsedNum = parseLocaleNumberInput(valToWrite.trim(), effBudSep);
        if (parsedNum !== null && Number.isFinite(parsedNum)) {
          valToWrite = parsedNum === 0 ? 0 : parsedNum;
        }
      }
      const tmpV = {};
      const tmpF = {};
      const res = applyNormalizedCellWrite_(tmpV, tmpF, u.outOfWinYm, "Budget", r0, 6, valToWrite, { thousandsSeparator: effBudSep });
      if (res.value === "" && !res.formula) delete st.outOfWinYmValues[u.outOfWinYm];
      else st.outOfWinYmValues[u.outOfWinYm] = res.value;
      if (res.formula) st.outOfWinFieldFormulas[`ym:${u.outOfWinYm}`] = res.formula;
      else delete st.outOfWinFieldFormulas[`ym:${u.outOfWinYm}`];
      continue;
    }
    const cIdx = u.colIdx;

    if (u.semanticSalaryField) {
      const curSalFields = resolveBudgetSalaryFields({
        ...st.existing,
        raw_scalars: st.rawScalars,
        ...st.updatePatch,
      });
      if (u.semanticSalaryField === "fteSalary") {
        const str = String(u.value ?? "").trim();
        const parsedSal = str === "" ? 0 : parseLocaleNumberInput(str, effBudSep);
        const nextFteSalary = parsedSal !== null && Number.isFinite(parsedSal) ? round2(parsedSal) : 0;
        const nextEquiv = round2(nextFteSalary * curSalFields.fte);
        st.rawScalars._fteSalary = nextFteSalary;
        st.rawScalars._fte = curSalFields.fte;
        applyNormalizedCellWrite_(st.rawScalars, st.customFormulas, "1", "Budget", r0, 1, nextEquiv, { thousandsSeparator: effBudSep });
        st.updatePatch.equiv_salary = nextEquiv;
        if (salaryParitySchemaReady) {
          st.updatePatch.fte_salary = nextFteSalary;
          st.updatePatch.fte = curSalFields.fte;
        }
      } else if (u.semanticSalaryField === "fte") {
        const nextFte = Math.round(Number(String(u.value ?? "").trim()) * 10000) / 10000;
        const nextEquiv = round2(curSalFields.fteSalary * nextFte);
        st.rawScalars._fteSalary = curSalFields.fteSalary;
        st.rawScalars._fte = nextFte;
        applyNormalizedCellWrite_(st.rawScalars, st.customFormulas, "1", "Budget", r0, 1, nextEquiv);
        st.updatePatch.equiv_salary = nextEquiv;
        if (salaryParitySchemaReady) {
          st.updatePatch.fte_salary = curSalFields.fteSalary;
          st.updatePatch.fte = nextFte;
        }
      } else if (u.semanticSalaryField === "pensionOptIn") {
        const nextPen = parsePensionOptInFlag(u.value, true);
        st.rawScalars._pensionOptIn = nextPen;
        if (salaryParitySchemaReady) {
          st.updatePatch.pension_opt_in = nextPen;
        }
      }
      for (const mc of MONTHLY_36_COLS) {
        const mk = String(mc);
        const fStr = st.customFormulas[mk];
        const isStaticOverride = st.customFormulas[`fg:${mk}`] === "";
        if (!isStaticOverride && (!fStr || isBudgetSalaryTemplateFormula(fStr))) {
          delete st.monthlyValues[mk];
        }
      }
      continue;
    }

    if (cIdx <= 4) {
      let valToWrite = u.value;
      if (
        (cIdx === 4 || (section === "making_up_cos" && cIdx === 1)) &&
        typeof valToWrite === "string" &&
        valToWrite.trim() !== "" &&
        !valToWrite.trim().startsWith("=") &&
        !valToWrite.includes("%")
      ) {
        const numPct = Number(valToWrite.replace(/[%\s,]/g, ""));
        if (Number.isFinite(numPct)) {
          valToWrite = `${Math.max(0, Math.min(100, numPct))}%`;
        }
      } else if (
        section === "salary" &&
        (cIdx === 2 || cIdx === 3) &&
        typeof valToWrite === "string" &&
        valToWrite.trim() !== "" &&
        !valToWrite.trim().startsWith("=")
      ) {
        valToWrite = toSheetDateFormat(valToWrite.trim()) || valToWrite.trim();
      } else if (
        section === "salary" &&
        cIdx === 1 &&
        typeof valToWrite === "string" &&
        !valToWrite.trim().startsWith("=")
      ) {
        const parsedNum = parseLocaleNumberInput(valToWrite, effBudSep);
        if (parsedNum !== null && Number.isFinite(parsedNum)) {
          valToWrite = parsedNum === 0 ? 0 : parsedNum;
        }
      }

      const isMakingUpCosTargetEdit = (section === "making_up_cos" || effRowNum === 142) && cIdx === 1;
      if (isMakingUpCosTargetEdit && perFyEnabled) {
        const mappedOrigin = Number.isInteger(u.origColIdx) ? mapBudgetColToCanonicalScalar(u.origColIdx) : null;
        const targetFyIdx = Number.isInteger(mappedOrigin?.fyIdx) ? mappedOrigin.fyIdx : fyCtx.cleanFyIdx;
        const targetFyYm = fyCtx.fyStartYms[targetFyIdx] || "";
        const newFrac = parseDeliveryFraction_(valToWrite, 0);
        if (targetFyYm) {
          const prevDefaultFrac = parseDeliveryFraction_(
            st.existing.making_up_cos_pct ?? st.existing.raw_scalars?.["1"] ?? 0,
            0
          );
          const nextPctByFy =
            st.rawScalars._pctByFy && typeof st.rawScalars._pctByFy === "object"
              ? { ...st.rawScalars._pctByFy }
              : {};
          for (const fyYm of fyCtx.fyStartYms || []) {
            if (fyYm && !Object.prototype.hasOwnProperty.call(nextPctByFy, fyYm)) {
              nextPctByFy[fyYm] = prevDefaultFrac;
            }
          }
          nextPctByFy[targetFyYm] = newFrac;
          st.rawScalars._pctByFy = nextPctByFy;
        }
        if (targetFyIdx === 0 || !targetFyYm) {
          applyNormalizedCellWrite_(st.rawScalars, st.customFormulas, String(cIdx), "Budget", r0, cIdx, valToWrite);
          st.updatePatch.making_up_cos_pct = newFrac;
        }
      } else {
        applyNormalizedCellWrite_(st.rawScalars, st.customFormulas, String(cIdx), "Budget", r0, cIdx, valToWrite);
        if (cIdx === 0) {
          st.updatePatch.name = String(st.rawScalars["0"] ?? valToWrite).trim();
        } else if (cIdx === 1) {
          if (section === "salary") {
            const nextEquiv = parseNumericOrDefault_(st.rawScalars["1"], 0);
            st.updatePatch.equiv_salary = nextEquiv;
            const curSalFields = resolveBudgetSalaryFields({
              ...st.existing,
              raw_scalars: st.rawScalars,
              ...st.updatePatch,
            });
            const nextFteSal = curSalFields.fte > 0 ? round2(nextEquiv / curSalFields.fte) : nextEquiv;
            st.rawScalars._fteSalary = nextFteSal;
            st.rawScalars._fte = curSalFields.fte;
            if (salaryParitySchemaReady) {
              st.updatePatch.fte_salary = nextFteSal;
              st.updatePatch.fte = curSalFields.fte;
            }
          } else if (section === "making_up_cos") {
            st.updatePatch.making_up_cos_pct = parseDeliveryFraction_(st.rawScalars["1"], 0);
          }
        } else if (cIdx === 2 && section === "salary") {
          st.updatePatch.start_date = formatBudgetDateDMmmYy(formatExcelSerialOrDateText_(st.rawScalars["2"] ?? ""));
        } else if (cIdx === 3 && section === "salary") {
          st.updatePatch.end_date = formatBudgetDateDMmmYy(formatExcelSerialOrDateText_(st.rawScalars["3"] ?? ""));
        } else if (cIdx === 4) {
          const clearedDel = !Object.prototype.hasOwnProperty.call(st.rawScalars, "4") && String(valToWrite ?? "").trim() === "";
          st.updatePatch.delivery_pct = clearedDel
            ? 0
            : parseDeliveryFraction_(st.rawScalars["4"] ?? valToWrite, st.existing.delivery_pct ?? 0);
        }
      }
      if (section === "salary" && (cIdx === 1 || cIdx === 2 || cIdx === 3)) {
        for (const mc of MONTHLY_36_COLS) {
          const mk = String(mc);
          const fStr = st.customFormulas[mk];
          const isStaticOverride = st.customFormulas[`fg:${mk}`] === "";
          if (!isStaticOverride && (!fStr || isBudgetSalaryTemplateFormula(fStr))) {
            delete st.monthlyValues[mk];
          }
        }
      }
    } else {
      let valToWrite = u.value;
      const isBlankVal =
        valToWrite === "" ||
        valToWrite === null ||
        valToWrite === undefined ||
        (typeof valToWrite === "string" && valToWrite.trim() === "");
      if (section === "expense" && isBlankVal) {
        valToWrite = 0;
      } else if (typeof valToWrite === "string" && !valToWrite.trim().startsWith("=")) {
        const parsedNum = parseLocaleNumberInput(valToWrite.trim(), effBudSep);
        if (parsedNum !== null && Number.isFinite(parsedNum)) {
          valToWrite = parsedNum === 0 ? 0 : parsedNum;
        }
      }
      applyNormalizedCellWrite_(st.monthlyValues, st.customFormulas, String(cIdx), "Budget", r0, cIdx, valToWrite, { thousandsSeparator: effBudSep });
      if (section === "salary" && !String(valToWrite || "").trim().startsWith("=")) {
        st.customFormulas[`fg:${cIdx}`] = "";
      } else if (section === "salary") {
        delete st.customFormulas[`fg:${cIdx}`];
      }
    }
  }

  for (const n of normalizedNotes) {
    const st = rowStates.get(n.stateKey);
    if (n.outOfWinYm) {
      if (!n.note) delete st.outOfWinFieldNotes[`ym:${n.outOfWinYm}`];
      else st.outOfWinFieldNotes[`ym:${n.outOfWinYm}`] = n.note;
    } else if (Number.isInteger(n.colIdx)) {
      if (!n.note) delete st.rowNotes[String(n.colIdx)];
      else st.rowNotes[String(n.colIdx)] = n.note;
    }
  }

  const toInsert = [];
  const toUpdate = [];
  for (const [, st] of rowStates.entries()) {
    const split = splitEntityFormulasAndNotes({
      entityType: "budget_item",
      record: {
        custom_formulas: st.customFormulas,
        cell_notes: st.rowNotes,
        field_formulas: st.outOfWinFieldFormulas,
        field_notes: st.outOfWinFieldNotes,
      },
      tabName: "Budget",
      colToYm: ymLookups.Budget.colToYm,
    });
    const fullPayload = {
      ...st.updatePatch,
      raw_scalars: st.rawScalars,
      monthly_values: st.monthlyValues,
      monthly_ym_values: mergePreservedOutOfWindowYmMap_(
        st.outOfWinYmValues,
        convertColMapToYmMap(st.monthlyValues, ymLookups.Budget.colToYm),
        ymLookups.Budget.ymToCol
      ),
      custom_formulas: st.customFormulas,
      cell_notes: st.rowNotes,
      field_formulas: split.fieldFormulas,
      field_notes: split.fieldNotes,
    };
    if (st.existing._isNew) {
      const { _isNew, ...base } = st.existing;
      void _isNew;
      toInsert.push({ ...base, ...fullPayload });
    } else {
      toUpdate.push({ id: st.existing.id, patch: fullPayload });
    }
  }

  await persistBudgetItemUpdates(supabase, sbCtx.clientId, { toInsert, toUpdate });

  const nowOverrideIso = new Date().toISOString();
  const localOverridesToRecord = {};
  for (const fe of formulaEdits) {
    const rNum = Number(fe?.rowNum);
    const cIdx0 = Number(fe?.colIdx0);
    if (!Number.isInteger(rNum) || rNum < 1 || !Number.isInteger(cIdx0) || cIdx0 < 0) continue;
    if (String(fe?.incomingVal ?? "").trim().startsWith("=")) continue;
    const existingFormula = String(fe?.existingFormula || "").trim();
    if (existingFormula && formulaRefsExternalOrCustomTab_(existingFormula)) continue;
    const key = `${rNum - 1}:${cIdx0}`;
    if (conflicts.length > 0 && confirmFormulaOverride && Object.prototype.hasOwnProperty.call(overridesToRecord, key)) {
      continue;
    }
    localOverridesToRecord[key] = {
      formula: existingFormula,
      localOnly: true,
      overriddenAt: nowOverrideIso,
    };
  }
  const allOverridesToRecord = {
    ...localOverridesToRecord,
    ...(conflicts.length > 0 && confirmFormulaOverride ? overridesToRecord : {}),
  };
  if (Object.keys(allOverridesToRecord).length > 0) {
    await recordNonJobFormulaOverrides_(supabase, sbCtx.clientId, "Budget", allOverridesToRecord);
  }

await commitDirectRelationalProjectionToEngine_(sbCtx, ["Budget"], {
    deferBackgroundRecompute: true,
    deferComparisonRecompute: true,
  });

  const rebuilt = await rebuildBudgetViewPayload(sbCtx, cleanClientId, cleanMasterId);

  logPmaActivity(null, {
    clientName: sbCtx.clientName,
    category: "BUDGET",
    action: "Budget Batch Updated",
    summary: `Updated ${normalizedUpdates.length} budget field(s)${normalizedNotes.length > 0 ? ` and ${normalizedNotes.length} note(s)` : ""}`,
    details: {
      updateCount: normalizedUpdates.length,
      noteCount: normalizedNotes.length,
      userEmail,
    },
  }).catch(() => {});

  return {
    success: true,
    updatedCount: normalizedUpdates.length + normalizedNotes.length,
    ...rebuilt,
  };
}

/**
 * Adds a new expense category to Budget rows 150..251 (fallback 149).
 */
export async function addBudgetExpenseCategory({
  clientName = "",
  clientSheetId = "",
  masterSheetId = "",
  fyIdx = 0,
  fyStartYm = "",
  category = "",
  deliveryPct = "0%",
  userEmail = "",
}) {
  const rawName = stripSheetTextEscape(String(category || "").trim());
  if (!rawName) throw new Error("Category name is required.");
  if (rawName.length > 150) throw new Error("Category name must be 150 characters or fewer.");

  const { sbCtx, cleanClientId, cleanMasterId } = await resolveBudgetContext({
    clientName,
    clientSheetId,
    masterSheetId,
  });
  const supabase = getSupabaseAdmin();

  const [existingRows, ymLookups, perFyCtx] = await Promise.all([
    fetchBudgetItemsForClient(supabase, sbCtx.clientId),
    loadClientYmLookups_(sbCtx, supabase),
    loadBudgetPerFyContext_(supabase, sbCtx),
  ]);
  const perFyEnabled = isBudgetPerFyEnabled(existingRows, perFyCtx?.nbRow?.budget_rollups || null);
  const fyCtx = resolveBudgetFyContext_(ymLookups, { fyIdx, fyStartYm });
  assertBudgetFyEditableFromRollups({
    rollups: perFyCtx?.nbRow?.budget_rollups || null,
    ymLookups,
    fyIdx,
    fyStartYm: fyCtx.fyStartYm,
  });
  const scopedRows = filterBudgetRowsForFy_(existingRows, {
    section: "expense",
    fyStartYm: fyCtx.fyStartYm,
    perFyEnabled,
  });

  const byRow = new Map();
  const normTarget = normalizeBudgetCategoryName(rawName);
  for (const r of scopedRows) {
    const rn = toPositiveRowNum(r.sheet_row_num);
    if (rn !== null) byRow.set(rn, r);
    if ((r.section === "expense" || (rn !== null && rn >= 149 && rn <= 251)) && normalizeBudgetCategoryName(r.name) === normTarget) {
      throw new Error(`Expense category "${rawName}" already exists in the budget.`);
    }
  }

  const freeSlots = fyCtx.isBeyondBridgeWindow ? [] : findFreeBudgetSlots_(byRow, 150, 251, ymLookups, [149]);
  const chosenSlot = freeSlots[0] || null;
  const targetRow = chosenSlot ? chosenSlot.rowNum : null;
  const existing = chosenSlot ? chosenSlot.existing : null;
  const effRowForWrite = targetRow ?? 150;
  const maxExistingSortOrder = Math.max(
    251,
    ...(scopedRows.length > 0 ? scopedRows : existingRows)
      .filter((r) => r && r.section === "expense")
      .map((r) => Math.max(Number(r.sort_order) || 0, Number(r.sheet_row_num) || 0))
  );
  const overflowSortOrder = maxExistingSortOrder + 1;

  const delFrac = parseDeliveryFraction_(deliveryPct, 0);
  const delPctNum = round2(delFrac * 100);
  const safeName = sanitizeFormulaInput(rawName);
  const rawScalars = {};
  const customFormulas = {};
  applyNormalizedCellWrite_(rawScalars, customFormulas, "0", "Budget", effRowForWrite - 1, 0, safeName);
  applyNormalizedCellWrite_(rawScalars, customFormulas, "4", "Budget", effRowForWrite - 1, 4, `${delPctNum}%`);

  const split = splitEntityFormulasAndNotes({
    entityType: "budget_item",
    record: {
      custom_formulas: customFormulas,
      cell_notes: {},
      field_formulas: {},
      field_notes: {},
    },
    tabName: "Budget",
    colToYm: ymLookups.Budget.colToYm,
  });

  const patch = {
    ...(targetRow !== null ? buildClearedBudgetRowPatch_(targetRow, "expense") : { monthly_values: {}, monthly_ym_values: {}, fy_totals: {}, cell_notes: {} }),
    sort_order: overflowSortOrder,
    sheet_row_num: targetRow,
    ...((perFyEnabled || fyCtx.isBeyondBridgeWindow) && fyCtx.fyStartYm ? { fy_start_ym: fyCtx.fyStartYm } : {}),
    name: stripSheetTextEscape(safeName),
    delivery_pct: delFrac,
    raw_scalars: rawScalars,
    custom_formulas: customFormulas,
    field_formulas: split.fieldFormulas,
    field_notes: split.fieldNotes,
  };

  let insertedId = existing?.id || null;
  if (existing?.id) {
    await persistBudgetItemUpdates(supabase, sbCtx.clientId, { toUpdate: [{ id: existing.id, patch }] });
  } else {
    insertedId = crypto.randomUUID();
    await persistBudgetItemUpdates(supabase, sbCtx.clientId, {
      toInsert: [
        {
          id: insertedId,
          ...buildEmptyBudgetRowPayload(
            sbCtx,
            targetRow,
            "expense",
            perFyEnabled || fyCtx.isBeyondBridgeWindow ? fyCtx.fyStartYm : null,
            overflowSortOrder
          ),
          ...patch,
        },
      ],
    });
  }

await commitDirectRelationalProjectionToEngine_(sbCtx, ["Budget"], {
    deferBackgroundRecompute: true,
    deferComparisonRecompute: true,
  });

  const rebuilt = await rebuildBudgetViewPayload(sbCtx, cleanClientId, cleanMasterId);
  logPmaActivity(null, {
    clientName: sbCtx.clientName,
    category: "BUDGET",
    action: "Budget Expense Category Added",
    summary: `Added budget expense category "${rawName}" (${delPctNum}% delivery)`,
    details: { sheetRow: targetRow, budgetItemUuid: insertedId, userEmail },
  }).catch(() => {});

  return {
    success: true,
    sheetRow: targetRow,
    budgetItemUuid: insertedId,
    unpinned: targetRow === null,
    category: rawName,
    deliveryPct: delPctNum,
    ...rebuilt,
  };
}

/**
 * Pure planner mapping an ordered list of visible Other Expenses sheet row numbers (149..251)
 * onto the sorted slot positions they occupy, preserving gaps and unfiltered rows cleanly.
 */
export function planBudgetExpenseRowReorder_({
  existingRows = [],
  orderedSheetRows = [],
  orderedBudgetItemUuids = [],
}) {
  if (Array.isArray(orderedBudgetItemUuids) && orderedBudgetItemUuids.length >= 2) {
    if (orderedBudgetItemUuids.length > 500) {
      throw new Error("orderedBudgetItemUuids must contain between 2 and 500 expense rows.");
    }
    const cleanIds = orderedBudgetItemUuids.map((v) => String(v || "").trim()).filter(Boolean);
    if (cleanIds.length !== orderedBudgetItemUuids.length || new Set(cleanIds).size !== cleanIds.length) {
      throw new Error("All expense item identifiers must be unique and non-empty.");
    }
    const byId = new Map();
    for (const r of existingRows || []) {
      const rn = Number(r?.sheet_row_num);
      const isExp = r?.section === "expense" || (Number.isInteger(rn) && rn >= 149 && rn <= 251);
      if (r?.id && isExp) byId.set(r.id, r);
    }
    const matched = cleanIds.map((id) => {
      const row = byId.get(id);
      if (!row) throw new Error("Expense item could not be found in budget.");
      return row;
    });
    const pinnedRows = matched
      .map((r) => Number(r.sheet_row_num))
      .filter((rn) => Number.isInteger(rn) && rn >= 149 && rn <= 251);
    const pinnedSlots = [...pinnedRows].sort((a, b) => a - b);
    const maxPinnedExpRow = Math.max(
      251,
      ...(existingRows || [])
        .map((r) => Number(r?.sheet_row_num))
        .filter((rn) => Number.isInteger(rn) && rn >= 149 && rn <= 251)
    );
    let pinnedCursor = 0;
    let unpinnedCursor = 0;
    const updates = [];
    for (let i = 0; i < matched.length; i++) {
      const existing = matched[i];
      const curRn = Number(existing.sheet_row_num);
      const isPinned = existing.sheet_row_num != null && Number.isInteger(curRn) && curRn >= 149 && curRn <= 251;
      if (isPinned) {
        const toRow = pinnedSlots[pinnedCursor++];
        if (curRn !== toRow || Number(existing.sort_order) !== toRow) {
          updates.push({
            id: existing.id,
            fromRow: curRn,
            toRow,
            patch: {
              sheet_row_num: toRow,
              sort_order: toRow,
            },
          });
        }
      } else {
        const nextSortOrder = maxPinnedExpRow + 1 + unpinnedCursor++;
        if (Number(existing.sort_order) !== nextSortOrder) {
          updates.push({
            id: existing.id,
            fromRow: null,
            toRow: null,
            patch: {
              sort_order: nextSortOrder,
            },
          });
        }
      }
    }
    return { updates, targetSlots: pinnedSlots };
  }

  if (!Array.isArray(orderedSheetRows) || orderedSheetRows.length < 2 || orderedSheetRows.length > 500) {
    throw new Error("orderedSheetRows must contain between 2 and 500 expense rows.");
  }

  const rows = [];
  const seen = new Set();
  for (const raw of orderedSheetRows) {
    const rn = typeof raw === "number" ? raw : parseInt(String(raw ?? "").trim(), 10);
    if (!Number.isInteger(rn) || rn < 149 || rn > 251 || String(raw ?? "").trim() !== String(rn)) {
      throw new Error("All expense rows must be valid row numbers between 149 and 251.");
    }
    if (seen.has(rn)) {
      throw new Error(`Duplicate expense row ${rn} in reorder request.`);
    }
    seen.add(rn);
    rows.push(rn);
  }

  const targetSlots = [...rows].sort((a, b) => a - b);
  const byRow = new Map();
  for (const r of existingRows || []) {
    const rn = Number(r?.sheet_row_num);
    if (Number.isInteger(rn) && rn >= 149 && rn <= 251 && !byRow.has(rn)) {
      byRow.set(rn, r);
    }
  }

  const updates = [];
  for (let i = 0; i < rows.length; i++) {
    const fromRow = rows[i];
    const toRow = targetSlots[i];
    if (fromRow === toRow) continue;
    const existing = byRow.get(fromRow);
    if (existing?.id) {
      updates.push({
        id: existing.id,
        fromRow,
        toRow,
        patch: {
          sheet_row_num: toRow,
          sort_order: toRow,
        },
      });
    }
  }

  return { updates, targetSlots };
}

/**
 * Reorders Other Expenses rows (`149..251`) cleanly in `pulse_budget_items` and commits
 * outbound Budget recalculation + Google Sheet projection.
 */
export async function reorderBudgetExpenseRows({
  clientName = "",
  clientSheetId = "",
  masterSheetId = "",
  fyIdx = 0,
  fyStartYm = "",
  orderedSheetRows = [],
  orderedBudgetItemUuids = [],
  userEmail = "",
}) {
  const { sbCtx, cleanClientId, cleanMasterId } = await resolveBudgetContext({
    clientName,
    clientSheetId,
    masterSheetId,
  });
  const supabase = getSupabaseAdmin();

  const [existingRows, ymLookups, perFyCtx] = await Promise.all([
    fetchBudgetItemsForClient(supabase, sbCtx.clientId),
    loadClientYmLookups_(sbCtx, supabase),
    loadBudgetPerFyContext_(supabase, sbCtx),
  ]);
  const perFyEnabled = isBudgetPerFyEnabled(existingRows, perFyCtx?.nbRow?.budget_rollups || null);
  const fyCtx = resolveBudgetFyContext_(ymLookups, { fyIdx, fyStartYm });
  const firstUuidFy =
    perFyEnabled && orderedBudgetItemUuids?.length > 0
      ? existingRows.find((r) => r.id === orderedBudgetItemUuids[0])?.fy_start_ym
      : "";
  const effectiveFyYm = firstUuidFy || fyCtx.fyStartYm;
  assertBudgetFyEditableFromRollups({
    rollups: perFyCtx?.nbRow?.budget_rollups || null,
    ymLookups,
    fyIdx,
    fyStartYm: effectiveFyYm,
  });
  const scopedRows = filterBudgetRowsForFy_(existingRows, {
    section: "expense",
    fyStartYm: effectiveFyYm,
    perFyEnabled,
  });
  const { updates } = planBudgetExpenseRowReorder_({ existingRows: scopedRows, orderedSheetRows, orderedBudgetItemUuids });

  if (updates.length > 0) {
    await persistBudgetItemUpdates(supabase, sbCtx.clientId, {
      toUpdate: updates.map(({ id, patch }) => ({ id, patch })),
    });
    const hasPinnedRowMove = updates.some(
      (u) => Number.isInteger(u.fromRow) && Number.isInteger(u.toRow) && u.fromRow !== u.toRow
    );
    if (hasPinnedRowMove) {
      await recordAuthorizedBridgeRowReorder(supabase, sbCtx.clientId, {
        tabName: "Budget",
        minRow0: 148,
        maxRow0: 250,
        reason: "budget_expense_reorder",
      });
    }
await commitDirectRelationalProjectionToEngine_(sbCtx, ["Budget"], {
      deferBackgroundRecompute: true,
      deferComparisonRecompute: true,
    });
  }

  const rebuilt = await rebuildBudgetViewPayload(sbCtx, cleanClientId, cleanMasterId);
  if (updates.length > 0) {
    logPmaActivity(null, {
      clientName: sbCtx.clientName,
      category: "BUDGET",
      action: "Budget Expenses Reordered",
      summary: "Reordered other expenses rows",
      details: { movedCount: updates.length, userEmail },
    }).catch(() => {});
  }

  return {
    success: true,
    movedCount: updates.length,
    ...rebuilt,
  };
}

/**
 * Pure planner for reordering Budget Salaries rows (`58..112`) safely by UUID or row number.
 */
export function planBudgetSalaryRowReorder_({
  existingRows = [],
  orderedSheetRows = [],
  orderedBudgetItemUuids = [],
}) {
  if (Array.isArray(orderedBudgetItemUuids) && orderedBudgetItemUuids.length >= 2) {
    if (orderedBudgetItemUuids.length > 500) {
      throw new Error("orderedBudgetItemUuids must contain between 2 and 500 salary rows.");
    }
    const cleanIds = orderedBudgetItemUuids.map((v) => String(v || "").trim()).filter(Boolean);
    if (cleanIds.length !== orderedBudgetItemUuids.length || new Set(cleanIds).size !== cleanIds.length) {
      throw new Error("All employee identifiers must be unique and non-empty.");
    }
    const byId = new Map();
    for (const r of existingRows || []) {
      const rn = Number(r?.sheet_row_num);
      const isSal = r?.section === "salary" || (Number.isInteger(rn) && rn >= 58 && rn <= 112);
      if (r?.id && isSal) byId.set(r.id, r);
    }
    const matched = cleanIds.map((id) => {
      const row = byId.get(id);
      if (!row) throw new Error("Employee could not be found in budget.");
      return row;
    });
    const pinnedRows = matched
      .map((r) => Number(r.sheet_row_num))
      .filter((rn) => Number.isInteger(rn) && rn >= 58 && rn <= 112);
    const pinnedSlots = [...pinnedRows].sort((a, b) => a - b);
    const maxPinnedSalRow = Math.max(
      112,
      ...(existingRows || [])
        .map((r) => Number(r?.sheet_row_num))
        .filter((rn) => Number.isInteger(rn) && rn >= 58 && rn <= 112)
    );
    let pinnedCursor = 0;
    let unpinnedCursor = 0;
    const updates = [];
    for (let i = 0; i < matched.length; i++) {
      const existing = matched[i];
      const curRn = Number(existing.sheet_row_num);
      const isPinned = existing.sheet_row_num != null && Number.isInteger(curRn) && curRn >= 58 && curRn <= 112;
      if (isPinned) {
        const toRow = pinnedSlots[pinnedCursor++];
        if (curRn !== toRow || Number(existing.sort_order) !== toRow) {
          updates.push({
            id: existing.id,
            fromRow: curRn,
            toRow,
            patch: {
              sheet_row_num: toRow,
              sort_order: toRow,
            },
          });
        }
      } else {
        const nextSortOrder = maxPinnedSalRow + 1 + unpinnedCursor++;
        if (Number(existing.sort_order) !== nextSortOrder) {
          updates.push({
            id: existing.id,
            fromRow: null,
            toRow: null,
            patch: {
              sort_order: nextSortOrder,
            },
          });
        }
      }
    }
    return { updates, targetSlots: pinnedSlots };
  }

  if (!Array.isArray(orderedSheetRows) || orderedSheetRows.length < 2 || orderedSheetRows.length > 500) {
    throw new Error("orderedSheetRows must contain between 2 and 500 salary rows.");
  }

  const rows = [];
  const seen = new Set();
  for (const raw of orderedSheetRows) {
    const rn = typeof raw === "number" ? raw : parseInt(String(raw ?? "").trim(), 10);
    if (!Number.isInteger(rn) || rn < 58 || rn > 112 || String(raw ?? "").trim() !== String(rn)) {
      throw new Error("All employee rows must be valid row numbers between 58 and 112.");
    }
    if (seen.has(rn)) {
      throw new Error(`Duplicate employee row ${rn} in reorder request.`);
    }
    seen.add(rn);
    rows.push(rn);
  }

  const targetSlots = [...rows].sort((a, b) => a - b);
  const byRow = new Map();
  for (const r of existingRows || []) {
    const rn = Number(r?.sheet_row_num);
    if (Number.isInteger(rn) && rn >= 58 && rn <= 112 && !byRow.has(rn)) {
      byRow.set(rn, r);
    }
  }

  const updates = [];
  for (let i = 0; i < rows.length; i++) {
    const fromRow = rows[i];
    const toRow = targetSlots[i];
    if (fromRow === toRow) continue;
    const existing = byRow.get(fromRow);
    if (existing?.id) {
      updates.push({
        id: existing.id,
        fromRow,
        toRow,
        patch: {
          sheet_row_num: toRow,
          sort_order: toRow,
        },
      });
    }
  }

  return { updates, targetSlots };
}

/**
 * Reorders Budget Salaries rows (`58..112`) cleanly in `pulse_budget_items`,
 * remaps any `salaryIncreaseRules` row references, authorizes Bridge row reorder,
 * and commits outbound Budget recalculation + Google Sheet projection.
 */
export async function reorderBudgetSalaryRows({
  clientName = "",
  clientSheetId = "",
  masterSheetId = "",
  fyIdx = 0,
  fyStartYm = "",
  orderedSheetRows = [],
  orderedBudgetItemUuids = [],
  userEmail = "",
}) {
  const { sbCtx, cleanClientId, cleanMasterId } = await resolveBudgetContext({
    clientName,
    clientSheetId,
    masterSheetId,
  });
  const supabase = getSupabaseAdmin();

  const [existingRows, ymLookups, perFyCtx] = await Promise.all([
    fetchBudgetItemsForClient(supabase, sbCtx.clientId),
    loadClientYmLookups_(sbCtx, supabase),
    loadBudgetPerFyContext_(supabase, sbCtx),
  ]);
  const perFyEnabled = isBudgetPerFyEnabled(existingRows, perFyCtx?.nbRow?.budget_rollups || null);
  const fyCtx = resolveBudgetFyContext_(ymLookups, { fyIdx, fyStartYm });
  const firstUuidFy =
    perFyEnabled && orderedBudgetItemUuids?.length > 0
      ? existingRows.find((r) => r.id === orderedBudgetItemUuids[0])?.fy_start_ym
      : "";
  const effectiveFyYm = firstUuidFy || fyCtx.fyStartYm;
  assertBudgetFyEditableFromRollups({
    rollups: perFyCtx?.nbRow?.budget_rollups || null,
    ymLookups,
    fyIdx,
    fyStartYm: effectiveFyYm,
    touchesSalariesOrDividends: true,
  });
  const scopedRows = filterBudgetRowsForFy_(existingRows, {
    section: "salary",
    fyStartYm: effectiveFyYm,
    perFyEnabled,
  });
  const { updates } = planBudgetSalaryRowReorder_({ existingRows: scopedRows, orderedSheetRows, orderedBudgetItemUuids });

  if (updates.length > 0) {
    const byId = new Map(existingRows.map((r) => [r.id, r]));
    const rowMoveMap = new Map();
    const idToNewRow = new Map();
    const enrichedUpdates = [];

    for (const u of updates) {
      if (Number.isInteger(u.fromRow) && Number.isInteger(u.toRow) && u.fromRow !== u.toRow) {
        rowMoveMap.set(u.fromRow, u.toRow);
      }
      if (u.id && Number.isInteger(u.toRow)) {
        idToNewRow.set(u.id, u.toRow);
      }
      const existing = byId.get(u.id);
      /** @type {Record<string, any>} */
      const patch = { ...u.patch };
      if (existing && Number.isInteger(u.fromRow) && Number.isInteger(u.toRow) && u.fromRow !== u.toRow) {
        const { customFormulas, cellNotes } = hydrateEntityFormulasAndNotes_(existing, {
          entityType: "budget_item",
          ymLookup: ymLookups?.Budget || null,
        });
        const nextCf = { ...customFormulas };
        let cfChanged = false;
        const itemFyOff = perFyEnabled && existing.fy_start_ym ? fyCtx.fyStartYms.indexOf(existing.fy_start_ym) : 0;
        const usePerFyCols = perFyEnabled && itemFyOff >= 0;
        const meta = getBudgetFyMetaCols(usePerFyCols ? itemFyOff : 0, usePerFyCols);
        const equivL = colIdxToLetter_(meta.equivCol);
        const startL = colIdxToLetter_(meta.startCol);
        const endL = colIdxToLetter_(meta.endCol);
        const costL = colIdxToLetter_(meta.costCol);
        const targetCols = usePerFyCols
          ? Array.from({ length: 12 }, (_, m) => meta.monthStartCol + m)
          : MONTHLY_36_COLS;
        for (const c of targetCols) {
          const cfKey = String(c);
          const curF = nextCf[cfKey];
          if (typeof curF === "string" && isBudgetSalaryTemplateFormula(curF)) {
            const colL = colIdxToLetter_(c);
            nextCf[cfKey] = `=if($${equivL}${u.toRow}=0,"", if(AND($${startL}${u.toRow}<=${colL}$1,OR($${endL}${u.toRow}>${colL}$1,$${endL}${u.toRow}="")),$${costL}${u.toRow},""))`;
            cfChanged = true;
          }
        }
        if (cfChanged) {
          const split = splitEntityFormulasAndNotes({
            entityType: "budget_item",
            record: {
              custom_formulas: nextCf,
              cell_notes: cellNotes,
              field_formulas: existing.field_formulas,
              field_notes: existing.field_notes,
            },
            tabName: "Budget",
            colToYm: ymLookups?.Budget?.colToYm,
          });
          patch.custom_formulas = nextCf;
          patch.field_formulas = split.fieldFormulas;
        }
      }
      enrichedUpdates.push({ id: u.id, patch });
    }

    await persistBudgetItemUpdates(supabase, sbCtx.clientId, {
      toUpdate: enrichedUpdates,
    });

    // Remap any sheetRow / excludedSheetRows on budget_rollups.salaryIncreaseRules
    if (rowMoveMap.size > 0 || idToNewRow.size > 0) {
      const { data: nbRow, error: nbErr } = await supabase
        .from("pulse_nb_to_find")
        .select("id, budget_rollups")
        .eq("client_id", sbCtx.clientId)
        .maybeSingle();
      if (!nbErr && nbRow?.id && Array.isArray(nbRow.budget_rollups?.salaryIncreaseRules)) {
        let rulesChanged = false;
        const nextRules = nbRow.budget_rollups.salaryIncreaseRules.map((r) => {
          if (!r || typeof r !== "object") return r;
          if (perFyEnabled && effectiveFyYm && String(r.fyStartYm || "").trim() !== effectiveFyYm) {
            return r;
          }
          if (r.scope !== "all") {
            let nextSr = r.sheetRow;
            if (r.employeeId && idToNewRow.has(r.employeeId)) {
              nextSr = idToNewRow.get(r.employeeId);
            } else if (!perFyEnabled && Number.isInteger(Number(r.sheetRow)) && rowMoveMap.has(Number(r.sheetRow))) {
              nextSr = rowMoveMap.get(Number(r.sheetRow));
            } else if (perFyEnabled && !r.employeeId && Number.isInteger(Number(r.sheetRow)) && rowMoveMap.has(Number(r.sheetRow))) {
              nextSr = rowMoveMap.get(Number(r.sheetRow));
            }
            if (nextSr !== r.sheetRow) {
              rulesChanged = true;
              return { ...r, sheetRow: nextSr };
            }
            return r;
          }
          const exclIds = Array.isArray(r.excludedEmployeeIds) ? r.excludedEmployeeIds : [];
          const exclRows = Array.isArray(r.excludedSheetRows) ? r.excludedSheetRows : [];
          const nextExclRows = exclRows.map((sr) => (rowMoveMap.has(Number(sr)) ? rowMoveMap.get(Number(sr)) : sr));
          for (const eid of exclIds) {
            if (idToNewRow.has(eid)) {
              const nr = idToNewRow.get(eid);
              if (!nextExclRows.includes(nr)) nextExclRows.push(nr);
            }
          }
          if (JSON.stringify(nextExclRows) !== JSON.stringify(exclRows)) {
            rulesChanged = true;
            return { ...r, excludedSheetRows: nextExclRows };
          }
          return r;
        });
        if (rulesChanged) {
          const nextRollups = { ...nbRow.budget_rollups, salaryIncreaseRules: nextRules };
          const { error: nbUpdErr } = await supabase
            .from("pulse_nb_to_find")
            .update({ budget_rollups: nextRollups, updated_at: new Date().toISOString() })
            .eq("id", nbRow.id)
            .eq("client_id", sbCtx.clientId);
          if (nbUpdErr) {
            throw new Error(`pulse_nb_to_find budget_rollups update failed: ${nbUpdErr.message}`);
          }
        }
      }
    }

    // Also remap sheet_row_num on any Budget temporary adjustments
    const adjStatus = await checkEmployeeAdjustmentsSchemaStatus(supabase).catch(() => ({ schemaReady: false }));
    if (adjStatus.schemaReady) {
      const { data: budAdjs } = await fetchAllPagedRows((from, to) =>
        supabase
          .from("pulse_employee_adjustments")
          .select("id, budget_item_id, sheet_row_num")
          .eq("client_id", sbCtx.clientId)
          .eq("scope", "budget")
          .order("id", { ascending: true })
          .range(from, to)
      ).catch(() => ({ data: [] }));
      const adjUpdates = [];
      for (const adj of budAdjs || []) {
        const rawRowNum = toPositiveRowNum(adj?.sheet_row_num);
        const byItemId = adj?.budget_item_id ? idToNewRow.get(String(adj.budget_item_id)) : undefined;
        const byRowNum = rawRowNum !== null ? rowMoveMap.get(rawRowNum) : undefined;
        const newRow = byItemId !== undefined ? byItemId : byRowNum !== undefined ? byRowNum : null;
        if (newRow !== null && newRow !== adj.sheet_row_num) {
          adjUpdates.push({ id: adj.id, sheet_row_num: newRow });
        }
      }
      for (let i = 0; i < adjUpdates.length; i += 25) {
        const slice = adjUpdates.slice(i, i + 25);
        await Promise.all(
          slice.map(async (u) => {
            try {
              const { error: adjUpdErr } = await supabase
                .from("pulse_employee_adjustments")
                .update({ sheet_row_num: u.sheet_row_num })
                .eq("id", u.id)
                .eq("client_id", sbCtx.clientId);
              if (adjUpdErr) {
                console.warn("[budgetPmaService] pulse_employee_adjustments row remap warning:", adjUpdErr.message || adjUpdErr);
              }
            } catch (err) {
              console.warn("[budgetPmaService] pulse_employee_adjustments row remap warning:", err?.message || err);
            }
          })
        );
      }
    }

    if (rowMoveMap.size > 0) {
      await recordAuthorizedBridgeRowReorder(supabase, sbCtx.clientId, {
        tabName: "Budget",
        minRow0: 57,
        maxRow0: 111,
        reason: "budget_salary_reorder",
      });
    }
await commitDirectRelationalProjectionToEngine_(sbCtx, ["Budget"], {
      deferBackgroundRecompute: true,
      deferComparisonRecompute: true,
    });
  }

  const rebuilt = await rebuildBudgetViewPayload(sbCtx, cleanClientId, cleanMasterId);
  if (updates.length > 0) {
    logPmaActivity(null, {
      clientName: sbCtx.clientName,
      category: "BUDGET",
      action: "Budget Employees Reordered",
      summary: "Reordered budget employees",
      details: { movedCount: updates.length, userEmail },
    }).catch(() => {});
  }

  return {
    success: true,
    movedCount: updates.length,
    ...rebuilt,
  };
}

function ymToMonthStartSerial_(ym) {
  const m = String(ym || "").trim().match(/^(\d{4})-(\d{2})$/);
  if (!m) return null;
  const yy = Number(m[1]);
  const mm = Number(m[2]);
  if (!Number.isInteger(yy) || !Number.isInteger(mm) || mm < 1 || mm > 12) return null;
  return Math.round((Date.UTC(yy, mm - 1, 1) - EXCEL_EPOCH_UTC_MS) / 86400000);
}

function collectCandidateRuleCosts_(row, ruleLists, taxTable, colToYm) {
  const costs = new Set();
  const baseEq = Number(row?.equiv_salary) || 0;
  costs.add(round2(computeEmployerMonthlyCost(baseEq, taxTable)));

  const serials = new Set();
  for (const c of MONTHLY_36_COLS) {
    const ymVal = colToYm instanceof Map ? colToYm.get(c) : colToYm?.[String(c)];
    const s = ymToMonthStartSerial_(ymVal);
    if (s !== null) serials.add(s);
  }
  const rowFyYm = String(row?.fy_start_ym || "").trim();
  if (/^\d{4}-\d{2}$/.test(rowFyYm)) {
    const [ry, rm] = rowFyYm.split("-").map(Number);
    for (let m = 0; m < 12; m++) {
      serials.add(Math.round((Date.UTC(ry, rm - 1 + m, 1) - EXCEL_EPOCH_UTC_MS) / 86400000));
    }
  }
  const allRules = [];
  const evalSets = [];
  for (const list of ruleLists) {
    if (!Array.isArray(list) || list.length === 0) continue;
    for (let k = 1; k <= list.length; k++) {
      evalSets.push(list.slice(0, k));
    }
    for (const r of list) {
      if (!r || typeof r !== "object") continue;
      allRules.push(r);
      const eff = parseBudgetDateToSerial(r.effectiveDate);
      if (eff !== null) serials.add(eff);
    }
  }
  for (const r of allRules) evalSets.push([r]);

  for (const ruleSet of evalSets) {
    for (const serial of serials) {
      const res = resolveEffectiveSalaryForMonth({
        baseEquivSalary: baseEq,
        employeeId: row?.id || null,
        sheetRow: row?.sheet_row_num ?? null,
        monthStartSerial: serial,
        rules: ruleSet,
      });
      costs.add(round2(computeEmployerMonthlyCost(res.effectiveSalary, taxTable)));
    }
  }
  return costs;
}

/**
 * Pure helper that clears previously poisoned static salary rule overrides (`fg:<c> = ""`)
 * whose values match base/prior/current salary rule monthly costs, while preserving genuine
 * manual static overrides. Returns null when no cells changed, or `{ id, patch }`.
 */
export function healPoisonedSalaryRuleCellsForRow_({
  row,
  prevRules = [],
  cleanedRules = [],
  prevRuleCells = {},
  taxTable,
  ymLookup,
}) {
  const rn = Number(row?.sheet_row_num);
  if (!Number.isInteger(rn) || rn < 58 || rn > 112) return null;
  if (!String(row?.name || "").trim()) return null;
  if (!ymLookup?.colToYm || !ymLookup?.ymToCol) return null;

  const nextMv = {
    ...resolveSemanticMonthlyColMap_(row, "monthly_ym_values", "monthly_values", ymLookup.ymToCol),
  };
  const { customFormulas, cellNotes } = hydrateEntityFormulasAndNotes_(row, {
    entityType: "budget_item",
    ymLookup,
  });
  const nextCf = { ...customFormulas };
  const candidateCosts = collectCandidateRuleCosts_(row, [prevRules, cleanedRules], taxTable, ymLookup.colToYm);
  // bridge-36m-only: maps row.fy_start_ym to 3-FY Google Sheet Bridge columns G/V/AK; handles FY4+ via monthly_ym_values
  const bridgeFyStartYms = [6, 21, 36].map((c) => String(ymLookup?.colToYm?.get(c) || "").trim());
  const rowFyStr = String(row?.fy_start_ym || "").trim();
  let rowFyIdx = rowFyStr ? bridgeFyStartYms.indexOf(rowFyStr) : -1;
  if (rowFyIdx < 0 && /^\d{4}-\d{2}$/.test(rowFyStr) && /^\d{4}-\d{2}$/.test(bridgeFyStartYms[0] || "")) {
    const [ry, rm] = rowFyStr.split("-").map(Number);
    const [by, bm] = bridgeFyStartYms[0].split("-").map(Number);
    const diffMonths = (ry - by) * 12 + (rm - bm);
    if (diffMonths >= 36 && diffMonths % 12 === 0 && diffMonths < 120) rowFyIdx = diffMonths / 12;
  }
  if (rowFyIdx >= 3 && /^\d{4}-\d{2}$/.test(rowFyStr)) {
    const nextYmValues = row.monthly_ym_values && typeof row.monthly_ym_values === "object" ? { ...row.monthly_ym_values } : {};
    const fieldFormulas = row.field_formulas && typeof row.field_formulas === "object" ? row.field_formulas : {};
    const [ry, rm] = rowFyStr.split("-").map(Number);
    let ymDirty = false;
    for (let m = 0; m < 12; m++) {
      const dt = new Date(Date.UTC(ry, rm - 1 + m, 1));
      const ym = `${dt.getUTCFullYear()}-${String(dt.getUTCMonth() + 1).padStart(2, "0")}`;
      if (fieldFormulas[`ym:${ym}`] || !Object.prototype.hasOwnProperty.call(nextYmValues, ym)) continue;
      const numVal = Number(nextYmValues[ym]);
      if (!Number.isFinite(numVal)) continue;
      for (const cand of candidateCosts) {
        if (Math.abs(numVal - cand) <= 0.02) { delete nextYmValues[ym]; ymDirty = true; break; }
      }
    }
    return ymDirty ? { id: row.id, patch: { monthly_ym_values: nextYmValues } } : null;
  }
  const isRowPerFy = rowFyIdx >= 0;
  const metaCols = isRowPerFy ? getBudgetFyMetaCols(rowFyIdx, true) : getBudgetFyMetaCols(0, false);
  const equivL = colIdxToLetter_(metaCols.equivCol);
  const startL = colIdxToLetter_(metaCols.startCol);
  const endL = colIdxToLetter_(metaCols.endCol);
  const costL = colIdxToLetter_(metaCols.costCol);
  const targetCols = isRowPerFy
    ? Array.from({ length: 12 }, (_, m) => metaCols.monthStartCol + m)
    : MONTHLY_36_COLS;
  let dirty = false;

  for (const c of targetCols) {
    const cfKey = String(c);
    const fgKey = `fg:${c}`;
    const colL = colIdxToLetter_(c);
    const stdFormula = `=if($${equivL}${rn}=0,"", if(AND($${startL}${rn}<=${colL}$1,OR($${endL}${rn}>${colL}$1,$${endL}${rn}="")),$${costL}${rn},""))`;
    const curFormula = nextCf[cfKey];

    if (nextCf[fgKey] === "") {
      const rawVal = nextMv[cfKey];
      const numVal =
        rawVal !== undefined && rawVal !== null && String(rawVal).trim() !== "" ? Number(rawVal) : NaN;
      const rcKey = `${rn}:${c}`;
      const rawPrevRule = Object.prototype.hasOwnProperty.call(prevRuleCells, rcKey)
        ? prevRuleCells[rcKey]
        : undefined;
      const prevRuleNum =
        rawPrevRule !== undefined && rawPrevRule !== null && String(rawPrevRule).trim() !== ""
          ? Number(rawPrevRule)
          : NaN;
      const matchesPrevRule =
        Number.isFinite(numVal) && Number.isFinite(prevRuleNum) && Math.abs(numVal - prevRuleNum) <= 0.02;
      let matchesCandidate = false;
      if (Number.isFinite(numVal)) {
        for (const cand of candidateCosts) {
          if (Math.abs(numVal - cand) <= 0.02) {
            matchesCandidate = true;
            break;
          }
        }
      }
      if (matchesPrevRule || matchesCandidate) {
        delete nextCf[fgKey];
        delete nextMv[cfKey];
        nextCf[cfKey] = stdFormula;
        dirty = true;
      }
    } else if (typeof curFormula === "string" && isBudgetSalaryTemplateFormula(curFormula) && curFormula !== stdFormula) {
      nextCf[cfKey] = stdFormula;
      delete nextMv[cfKey];
      dirty = true;
    }
  }

  if (!dirty) return null;

  const split = splitEntityFormulasAndNotes({
    entityType: "budget_item",
    record: {
      custom_formulas: nextCf,
      cell_notes: cellNotes,
      field_formulas: row.field_formulas,
      field_notes: row.field_notes,
    },
    tabName: "Budget",
    colToYm: ymLookup.colToYm,
  });

  return {
    id: row.id,
    patch: {
      monthly_values: nextMv,
      monthly_ym_values: mergePreservedOutOfWindowYmMap_(
        row.monthly_ym_values,
        convertColMapToYmMap(nextMv, ymLookup.colToYm),
        ymLookup.ymToCol
      ),
      custom_formulas: nextCf,
      field_formulas: split.fieldFormulas,
    },
  };
}

/**
 * Strips matching `_salaryRuleCells` entries (by month column band and optional sheetRow)
 * and marks them in `_prevSalaryRuleCells` so concurrent Bridge syncs do not push stale
 * rule overrides before recalculation completes.
 */
function pruneBudgetSalaryRuleCells_(budgetRollups, { monthCols = null, sheetRow = null } = {}) {
  const prevRuleCells =
    budgetRollups?._salaryRuleCells && typeof budgetRollups._salaryRuleCells === "object"
      ? budgetRollups._salaryRuleCells
      : null;
  if (!prevRuleCells) {
    return { changed: false, nextRuleCells: undefined, nextPrevRuleCells: undefined };
  }
  const colSet = Array.isArray(monthCols) && monthCols.length > 0 ? new Set(monthCols.map(Number)) : null;
  const targetRn = Number.isInteger(sheetRow) ? sheetRow : null;
  const nextRuleCells = {};
  const nextPrevRuleCells =
    budgetRollups?._prevSalaryRuleCells && typeof budgetRollups._prevSalaryRuleCells === "object"
      ? { ...budgetRollups._prevSalaryRuleCells }
      : {};
  let changed = false;
  for (const [rcKey, rcVal] of Object.entries(prevRuleCells)) {
    if (PROTOTYPE_KEYS.has(rcKey)) continue;
    const [rStr, cStr] = rcKey.split(":");
    const rNum = Number(rStr);
    const cNum = Number(cStr);
    const matchesRow = targetRn === null || rNum === targetRn;
    const matchesCol = !colSet || colSet.has(cNum);
    if (matchesRow && matchesCol) {
      nextPrevRuleCells[rcKey] = true;
      changed = true;
    } else {
      nextRuleCells[rcKey] = rcVal;
    }
  }
  return { changed, nextRuleCells, nextPrevRuleCells };
}

/**
 * Validates and persists salary increase rules to `pulse_nb_to_find.budget_rollups.salaryIncreaseRules`,
 * then recomputes Budget, downstream statements, and Sheet Bridge `_salaryRuleCells`.
 */
export async function saveBudgetSalaryIncreaseRules({
  clientName = "",
  clientSheetId = "",
  masterSheetId = "",
  fyIdx = null,
  fyStartYm = "",
  rules = [],
  alsoApplyToLive = false,
  userEmail = "",
}) {
  if (!Array.isArray(rules) || rules.length > 200) {
    throw new Error("Salary increase rules must be an array of at most 200 rules.");
  }
  const { sbCtx, cleanClientId, cleanMasterId } = await resolveBudgetContext({
    clientName,
    clientSheetId,
    masterSheetId,
  });
  const txResult = await withDeferredClientCommit(sbCtx, async () => {
  const supabase = getSupabaseAdmin();
  const { data: nbRow, error: nbErr } = await supabase
    .from("pulse_nb_to_find")
    .select("id, budget_rollups")
    .eq("client_id", sbCtx.clientId)
    .maybeSingle();
  if (nbErr) throw new Error(`Failed loading Budget configuration: ${nbErr.message}`);

  const prevRollups = nbRow?.budget_rollups && typeof nbRow.budget_rollups === "object" ? nbRow.budget_rollups : {};
  const prevRules = Array.isArray(prevRollups.salaryIncreaseRules) ? prevRollups.salaryIncreaseRules : [];
  const prevRuleCells =
    prevRollups._salaryRuleCells && typeof prevRollups._salaryRuleCells === "object"
      ? prevRollups._salaryRuleCells
      : {};

  const [existingBudgetRows, ymLookups, tki] = await Promise.all([
    fetchBudgetItemsForClient(supabase, sbCtx.clientId),
    loadClientYmLookups_(sbCtx, supabase),
    loadTenantKeyInfo(sbCtx.clientId, { supabase }).catch(() => null),
  ]);
  const perFyEnabled = isBudgetPerFyEnabled(existingBudgetRows, prevRollups);
  const hasExplicitFy =
    /^\d{4}-\d{2}$/.test(String(fyStartYm || "").trim()) ||
    (fyIdx !== null && fyIdx !== undefined && fyIdx !== "" && Number.isInteger(Number(fyIdx)));
  const fyCtx = resolveBudgetFyContext_(ymLookups, { fyIdx, fyStartYm });
  const targetFyStartYm = perFyEnabled && hasExplicitFy ? fyCtx.fyStartYm : "";
  if (targetFyStartYm) {
    assertBudgetFyEditableFromRollups({
      rollups: prevRollups,
      ymLookups,
      fyIdx,
      fyStartYm: targetFyStartYm,
      touchesSalariesOrDividends: true,
    });
  } else {
    assertBudgetFyEditableFromRollups({
      rollups: prevRollups,
      ymLookups,
      fyIdx,
      fyStartYm: fyCtx.fyStartYm,
      touchesSalariesOrDividends: true,
    });
    for (const r of rules) {
      const sm = String(r?.startMonth || "").trim();
      if (/^\d{4}-\d{2}$/.test(sm)) {
        assertBudgetFyEditableFromRollups({
          rollups: prevRollups,
          ymLookups,
          periodYm: sm,
          touchesSalariesOrDividends: true,
        });
      }
    }
  }

  const cleanedRules = rules.map((r, idx) => {
    if (!r || typeof r !== "object") throw new Error(`Rule #${idx + 1} is invalid.`);
    const scope = String(r.scope || "employee").trim().toLowerCase() === "all" ? "all" : "employee";
    const adjustmentType = String(r.adjustmentType || "pct").trim().toLowerCase();
    if (!["pct", "fixed", "target_salary"].includes(adjustmentType)) {
      throw new Error(`Unsupported adjustment type: ${adjustmentType}`);
    }
    if (scope === "all" && adjustmentType === "target_salary") {
      throw new Error("Target equivalent salary is only supported for individual employee rules.");
    }
    const val = Number(r.value);
    if (!Number.isFinite(val)) throw new Error("Increase amount must be a valid number.");
    if (adjustmentType === "pct" && (val < -100 || val > 500)) {
      throw new Error("Percentage increase must be between -100% and 500%.");
    }
    if (adjustmentType === "target_salary" && val < 0) {
      throw new Error("Target equivalent salary cannot be negative.");
    }
    if (adjustmentType === "fixed" && (val < -1000000 || val > 1000000)) {
      throw new Error("Fixed salary increase must be between -1,000,000 and 1,000,000.");
    }
    const effSerial = parseBudgetDateToSerial(r.effectiveDate);
    if (effSerial === null) {
      throw new Error("Each salary increase rule requires a valid effective date.");
    }
    const effectiveDate = formatBudgetDateDMmmYy(effSerial);
    const sRow = r.sheetRow !== null && r.sheetRow !== undefined && r.sheetRow !== "" ? parseInt(r.sheetRow, 10) : null;
    if (scope === "employee" && !r.employeeId && !Number.isInteger(sRow)) {
      throw new Error("Individual salary increase rules require an employee selection.");
    }

    const exclIds =
      scope === "all" && Array.isArray(r.excludedEmployeeIds)
        ? [...new Set(r.excludedEmployeeIds.map((x) => String(x || "").trim()).filter(Boolean))].slice(0, 100)
        : [];
    const exclRows =
      scope === "all" && Array.isArray(r.excludedSheetRows)
        ? [...new Set(r.excludedSheetRows.map((x) => parseInt(x, 10)).filter(Number.isInteger))].slice(0, 100)
        : [];
    const exclNames =
      scope === "all" && Array.isArray(r.excludedEmployeeNames)
        ? [...new Set(r.excludedEmployeeNames.map((x) => stripSheetTextEscape(String(x || "").trim())).filter(Boolean))].slice(0, 100)
        : [];

    const ruleFyYm =
      targetFyStartYm ||
      (/^\d{4}-\d{2}$/.test(String(r.fyStartYm || "").trim()) ? String(r.fyStartYm).trim() : "");

    return {
      id: String(r.id || "").trim() || crypto.randomUUID(),
      ...(ruleFyYm ? { fyStartYm: ruleFyYm } : {}),
      scope,
      employeeId: scope === "employee" && r.employeeId ? String(r.employeeId).trim() : null,
      sheetRow: scope === "employee" && Number.isInteger(sRow) ? sRow : null,
      employeeName: scope === "employee" ? stripSheetTextEscape(String(r.employeeName || "").trim()).slice(0, 120) : "",
      excludedEmployeeIds: exclIds,
      excludedSheetRows: exclRows,
      excludedEmployeeNames: exclNames,
      adjustmentType,
      value: round2(val),
      effectiveDate,
      label: stripSheetTextEscape(String(r.label || "").trim()).slice(0, 120),
      enabled: r.enabled !== false,
      sortOrder: idx,
      createdAt: String(r.createdAt || new Date().toISOString()),
    };
  });

  const prevRulesForHeal = targetFyStartYm
    ? filterSalaryIncreaseRulesForFy(prevRules, targetFyStartYm, true)
    : prevRules;
  const rowsToHeal = targetFyStartYm
    ? filterBudgetRowsForFy_(existingBudgetRows, { section: "salary", fyStartYm: targetFyStartYm, perFyEnabled: true })
    : existingBudgetRows;

  const taxTable = extractPayrollTaxTable(tki?.payroll_tax_tables);
  const healedUpdates = [];

  for (const row of rowsToHeal) {
    const healed = healPoisonedSalaryRuleCellsForRow_({
      row,
      prevRules: prevRulesForHeal,
      cleanedRules,
      prevRuleCells,
      taxTable,
      ymLookup: ymLookups.Budget,
    });
    if (healed) healedUpdates.push(healed);
  }

  if (healedUpdates.length > 0) {
    await persistBudgetItemUpdates(supabase, sbCtx.clientId, { toUpdate: healedUpdates });
  }

  const finalSavedRules = targetFyStartYm
    ? [
        ...prevRules.filter((r) => String(r?.fyStartYm || "").trim() !== targetFyStartYm),
        ...cleanedRules,
      ]
    : cleanedRules;

  const nextRollups =
    nbRow?.budget_rollups && typeof nbRow.budget_rollups === "object"
      ? { ...nbRow.budget_rollups, salaryIncreaseRules: finalSavedRules }
      : { rowCount: 260, rows: {}, salaryIncreaseRules: finalSavedRules };

  if (nbRow?.id) {
    const { error: updErr } = await supabase
      .from("pulse_nb_to_find")
      .update({ budget_rollups: nextRollups, updated_at: new Date().toISOString() })
      .eq("id", nbRow.id)
      .eq("client_id", sbCtx.clientId);
    if (updErr) throw new Error(`Failed saving salary increase rules: ${updErr.message}`);
  } else {
    const { error: insErr } = await supabase
      .from("pulse_nb_to_find")
      .insert({
        client_id: sbCtx.clientId,
        client_name: sbCtx.clientName,
        use_targets: "No",
        use_budget_for_targets: "No",
        direct_costs_pct: "0%",
        budget_rollups: nextRollups,
      });
    if (insErr) throw new Error(`Failed creating Budget configuration: ${insErr.message}`);
  }

await commitDirectRelationalProjectionToEngine_(sbCtx, ["Budget"], {
    deferBackgroundRecompute: true,
    deferComparisonRecompute: true,
  });

  let liveAppliedRulesCount = 0;
  if (alsoApplyToLive && cleanedRules.length > 0) {
    const sourceFyYm = targetFyStartYm || fyCtx.fyStartYm;
    const [liveEmpRes, liveNbRes] = await Promise.all([
      supabase
        .from("pulse_employees")
        .select("id, client_id, sheet_row_num, sort_order, employee_name, role_title, fte_salary, fte, start_date, end_date, delivery_pct, student_loan_plan, pension_pct, monthly_overrides, monthly_forecasts, monthly_effective, monthly_ym_overrides, monthly_ym_forecasts, monthly_ym_effective, raw_scalars, custom_formulas, cell_notes, field_formulas, field_notes")
        .eq("client_id", sbCtx.clientId)
        .order("sheet_row_num", { ascending: true, nullsFirst: false })
        .order("sort_order", { ascending: true })
        .range(0, 999),
      supabase
        .from("pulse_nb_to_find")
        .select("id, salaries_rollups")
        .eq("client_id", sbCtx.clientId)
        .maybeSingle(),
    ]);
    const liveEmployees = (Array.isArray(liveEmpRes?.data) ? liveEmpRes.data : []).filter(
      (e) => !e?.raw_scalars?._isSystemCommissionRow
    );
    const scopedSourceBudEmps = filterBudgetRowsForFy_(existingBudgetRows, {
      section: "salary",
      fyStartYm: sourceFyYm,
      perFyEnabled,
    });
    const sourceById = new Map(scopedSourceBudEmps.filter((r) => r?.id).map((r) => [String(r.id), r]));
    const sourceByRow = new Map(
      scopedSourceBudEmps
        .filter((r) => toPositiveRowNum(r?.sheet_row_num) !== null)
        .map((r) => [Number(r.sheet_row_num), r])
    );
    const aliases =
      tki?.key_info_extra?.employeeNameAliases && typeof tki.key_info_extra.employeeNameAliases === "object"
        ? tki.key_info_extra.employeeNameAliases
        : {};
    const isSourceParityFy = isBudgetSalaryParityFy(sourceFyYm, {
      minFyStartYm: prevRollups.salaryParityMinFyStartYm || DEFAULT_SALARY_PARITY_MIN_FY_START_YM,
      parityByFy: prevRollups.salaryParityByFy || null,
    });
    const { mapped: mappedLiveRules } = mapSalaryIncreaseRulesToEmployees({
      rules: cleanedRules,
      targetFyStartYm: "",
      sourceEmployeesById: sourceById,
      sourceEmployeesByRow: sourceByRow,
      targetEmployees: liveEmployees,
      aliases,
      convertEquivToFte: !isSourceParityFy,
      newIds: false,
    });
    if (mappedLiveRules.length > 0) {
      const prevSalRollups =
        liveNbRes?.data?.salaries_rollups && typeof liveNbRes.data.salaries_rollups === "object"
          ? JSON.parse(JSON.stringify(liveNbRes.data.salaries_rollups))
          : {};
      const existingLiveRules = Array.isArray(prevSalRollups.salaryIncreaseRules)
        ? [...prevSalRollups.salaryIncreaseRules]
        : [];
      const sigFor = (r) =>
        `${r.scope}|${normalizeBudgetCategoryName(r.employeeName)}|${r.effectiveDate}|${r.adjustmentType}|${round2(r.value)}|${String(r.label || "").trim().toLowerCase()}`;
      const existingBySig = new Map(existingLiveRules.map((r, i) => [sigFor(r), i]));
      for (const mr of mappedLiveRules) {
        const s = sigFor(mr);
        if (existingBySig.has(s)) {
          existingLiveRules[existingBySig.get(s)] = { ...existingLiveRules[existingBySig.get(s)], ...mr, id: existingLiveRules[existingBySig.get(s)].id || mr.id };
        } else {
          existingBySig.set(s, existingLiveRules.length);
          existingLiveRules.push({ ...mr, id: crypto.randomUUID(), sortOrder: existingLiveRules.length });
        }
      }
      const nextSalRollups = { ...prevSalRollups, salaryIncreaseRules: existingLiveRules };
      if (liveNbRes?.data?.id) {
        const { error: nbSalErr } = await supabase
          .from("pulse_nb_to_find")
          .update({ salaries_rollups: nextSalRollups, updated_at: new Date().toISOString() })
          .eq("id", liveNbRes.data.id)
          .eq("client_id", sbCtx.clientId);
        if (nbSalErr) {
          throw new Error(`pulse_nb_to_find salaries_rollups update failed: ${nbSalErr.message}`);
        }
      }
      await syncLiveSalaryIncreaseRulesToEmployees_({
        supabase,
        sbCtx,
        employees: liveEmployees,
        rules: existingLiveRules,
        ymLookups,
        tki,
      });
      await commitDirectRelationalProjectionToEngine_(sbCtx, ["Salaries"], { deferComparisonRecompute: true });
      const { invalidateSalariesCache } = await import("./salariesService.js");
      await invalidateSalariesCache(cleanMasterId, cleanClientId, { skipRecomputeFlush: true });
      liveAppliedRulesCount = mappedLiveRules.length;
    }
  }
  return { ruleCount: cleanedRules.length, liveAppliedRulesCount };
  });
  const rebuilt = await rebuildBudgetViewPayload(sbCtx, cleanClientId, cleanMasterId);
  logPmaActivity(null, { clientName: sbCtx.clientName, category: "BUDGET", action: "Budget Salary Increases Updated", summary: `Saved ${txResult.ruleCount} planned salary increase rule(s)`, details: { ruleCount: txResult.ruleCount, liveAppliedRulesCount: txResult.liveAppliedRulesCount, userEmail } }).catch(() => {});

  return {
    success: true,
    liveAppliedRulesCount: txResult.liveAppliedRulesCount,
    ...rebuilt,
  };
}

/**
 * Previews pulling planned salary increase rules from live Salaries (`salaries_rollups.salaryIncreaseRules`)
 * into Budget, matching employees by normalized name and converting FTE salary adjustments using live FTE.
 */
export async function previewPullLiveSalaryIncreaseRules({
  clientName = "",
  clientSheetId = "",
  masterSheetId = "",
  fyIdx = 0,
  fyStartYm = "",
}) {
  const { sbCtx } = await resolveBudgetContext({ clientName, clientSheetId, masterSheetId });
  const supabase = getSupabaseAdmin();

  const [nbRes, empRes, budItems, ymLookups] = await Promise.all([
    supabase
      .from("pulse_nb_to_find")
      .select("salaries_rollups, budget_rollups")
      .eq("client_id", sbCtx.clientId)
      .maybeSingle(),
    supabase
      .from("pulse_employees")
      .select("id, sheet_row_num, sort_order, employee_name, fte_salary, fte, raw_scalars")
      .eq("client_id", sbCtx.clientId)
      .order("sheet_row_num", { ascending: true, nullsFirst: false })
      .order("sort_order", { ascending: true })
      .range(0, 999),
    fetchBudgetItemsForClient(supabase, sbCtx.clientId),
    loadClientYmLookups_(sbCtx, supabase),
  ]);
  if (nbRes.error) throw new Error(`Failed loading live salary increase rules: ${nbRes.error.message}`);
  if (empRes.error) throw new Error(`Failed loading live employees: ${empRes.error.message}`);

  const perFyEnabled = isBudgetPerFyEnabled(budItems, nbRes.data?.budget_rollups || null);
  const fyCtx = resolveBudgetFyContext_(ymLookups, { fyIdx, fyStartYm });
  const scopedBudItems = filterBudgetRowsForFy_(budItems, {
    section: "salary",
    fyStartYm: fyCtx.fyStartYm,
    perFyEnabled,
  });

  const rawRules = Array.isArray(nbRes.data?.salaries_rollups?.salaryIncreaseRules)
    ? nbRes.data.salaries_rollups.salaryIncreaseRules
    : [];

  const liveById = new Map();
  const liveByRow = new Map();
  for (const e of empRes.data || []) {
    if (e?.raw_scalars?._isSystemCommissionRow) continue;
    if (e?.id) liveById.set(String(e.id), e);
    const rn = toPositiveRowNum(e?.sheet_row_num);
    if (rn !== null) liveByRow.set(rn, e);
  }

  const budgetByNormName = new Map();
  for (const b of scopedBudItems || []) {
    const rn = Number(b?.sheet_row_num);
    if (!(b?.section === "salary" || (Number.isInteger(rn) && rn >= 58 && rn <= 112))) continue;
    const nm = String(b?.name || "").trim();
    if (!nm) continue;
    const norm = normalizeBudgetCategoryName(nm);
    if (norm && !budgetByNormName.has(norm)) budgetByNormName.set(norm, b);
  }

  const isTargetParityFy = isBudgetSalaryParityFy(fyCtx.fyStartYm, {
    minFyStartYm: nbRes.data?.budget_rollups?.salaryParityMinFyStartYm,
    parityByFy: nbRes.data?.budget_rollups?.salaryParityByFy,
  });

  const sourceRules = rawRules.map((r, idx) => {
    const scope = String(r?.scope || "employee").trim().toLowerCase() === "all" ? "all" : "employee";
    const adjustmentType = String(r?.adjustmentType || "pct").trim().toLowerCase();
    const rawVal = Number(r?.value) || 0;
    const baseRule = {
      sourceRuleId: r?.id || `live_rule_${idx}`,
      scope,
      adjustmentType,
      value: rawVal,
      originalValue: rawVal,
      effectiveDate: String(r?.effectiveDate || "").trim(),
      label: String(r?.label || "").trim(),
      enabled: r?.enabled !== false,
      canPull: true,
      reason: "",
      conversionNote: "",
      employeeId: null,
      sheetRow: null,
      employeeName: "",
      excludedEmployeeIds: [],
      excludedSheetRows: [],
      excludedEmployeeNames: [],
      unmatchedExclusions: [],
    };

    if (scope === "employee") {
      const liveEmp =
        (r?.employeeId && liveById.get(String(r.employeeId))) ||
        (toPositiveRowNum(r?.sheetRow) !== null && liveByRow.get(Number(r.sheetRow))) ||
        null;
      const srcName = String(liveEmp?.employee_name || r?.employeeName || "").trim();
      const budMatch = srcName ? budgetByNormName.get(normalizeBudgetCategoryName(srcName)) || null : null;
      if (!budMatch) {
        return {
          ...baseRule,
          employeeName: srcName || "Unknown employee",
          canPull: false,
          reason: "Employee not found in budget",
        };
      }
      const fte =
        liveEmp && liveEmp.fte !== null && liveEmp.fte !== undefined && liveEmp.fte !== ""
          ? Number(liveEmp.fte)
          : 1;
      let convertedValue = rawVal;
      let conversionNote = "";
      if (
        !isTargetParityFy &&
        (adjustmentType === "fixed" || adjustmentType === "target_salary") &&
        Number.isFinite(fte) &&
        fte > 0 &&
        Math.abs(fte - 1) > 1e-6
      ) {
        convertedValue = round2(rawVal * fte);
        conversionNote = `Converted from FTE salary using ${fte.toFixed(2)} FTE`;
      }
      return {
        ...baseRule,
        employeeId: budMatch.id,
        sheetRow: budMatch.sheet_row_num != null ? Number(budMatch.sheet_row_num) : null,
        employeeName: String(budMatch.name || srcName).trim(),
        value: convertedValue,
        conversionNote,
      };
    }

    const exclIds = [];
    const exclRows = [];
    const exclNames = [];
    const unmatchedExcl = [];
    const seenExclNames = new Set();

    const tryMapExclusion = (liveEmp, fallbackName = "") => {
      const nm = String(liveEmp?.employee_name || fallbackName || "").trim();
      if (!nm) return;
      const norm = normalizeBudgetCategoryName(nm);
      if (seenExclNames.has(norm)) return;
      seenExclNames.add(norm);
      const budMatch = budgetByNormName.get(norm) || null;
      if (budMatch) {
        if (budMatch.id) exclIds.push(budMatch.id);
        if (budMatch.sheet_row_num != null && Number.isInteger(Number(budMatch.sheet_row_num))) {
          exclRows.push(Number(budMatch.sheet_row_num));
        }
        exclNames.push(String(budMatch.name || nm).trim());
      } else {
        unmatchedExcl.push(nm);
      }
    };

    for (const eid of Array.isArray(r?.excludedEmployeeIds) ? r.excludedEmployeeIds : []) {
      tryMapExclusion(liveById.get(String(eid)));
    }
    for (const sr of Array.isArray(r?.excludedSheetRows) ? r.excludedSheetRows : []) {
      const srNum = toPositiveRowNum(sr);
      if (srNum !== null) tryMapExclusion(liveByRow.get(srNum));
    }
    for (const nm of Array.isArray(r?.excludedEmployeeNames) ? r.excludedEmployeeNames : []) {
      tryMapExclusion(null, nm);
    }

    return {
      ...baseRule,
      excludedEmployeeIds: [...new Set(exclIds)],
      excludedSheetRows: [...new Set(exclRows)],
      excludedEmployeeNames: exclNames,
      unmatchedExclusions: unmatchedExcl,
    };
  });

  return {
    success: true,
    sourceRules,
    totalSourceCount: rawRules.length,
  };
}

/**
 * Previews pulling the latest employee roster from `pulse_employees` (Salaries screen)
 * into Budget rows 58..112 without modifying Dividends.
 */
export async function previewPullLatestEmployees({
  clientName = "",
  clientSheetId = "",
  masterSheetId = "",
  selectedFyIdx = 0,
  fyStartYm = "",
}) {
  const { sbCtx } = await resolveBudgetContext({ clientName, clientSheetId, masterSheetId });
  const supabase = getSupabaseAdmin();

  const [tki, empRes, budItems, ymLookups, perFyCtx] = await Promise.all([
    loadTenantKeyInfo(sbCtx.clientId, { supabase }).catch(() => null),
    supabase
      .from("pulse_employees")
      .select("id, sheet_row_num, sort_order, employee_name, fte_salary, fte, pension_pct, start_date, end_date, delivery_pct, raw_scalars")
      .eq("client_id", sbCtx.clientId)
      .order("sheet_row_num", { ascending: true, nullsFirst: false })
      .order("sort_order", { ascending: true })
      .range(0, 999),
    fetchBudgetItemsForClient(supabase, sbCtx.clientId),
    loadClientYmLookups_(sbCtx, supabase),
    loadBudgetPerFyContext_(supabase, sbCtx),
  ]);
  if (empRes.error) throw new Error(`Failed loading Salaries roster: ${empRes.error.message}`);

  const perFyEnabled = isBudgetPerFyEnabled(budItems, perFyCtx?.nbRow?.budget_rollups || null);
  const fyCtx = resolveBudgetFyContext_(ymLookups, { fyIdx: selectedFyIdx, fyStartYm });
  const fyIdx = fyCtx.cleanFyIdx;
  const cal = tki?.fy_start_date ? computeFyCalendar(tki.fy_start_date, { fyCount: Math.max(3, fyIdx + 1) }) : null;
  const fyStartMonth = cal?.months?.[fyIdx * 12] || null;
  const fyStartSerial = fyStartMonth?.startSerial ?? null;
  const fyStartDateFormatted = fyStartSerial ? formatBudgetDateDMmmYy(fyStartSerial) : "";
  const fyLabel = resolveBudgetFyLabel_(fyIdx, { cal, fyStartYm: fyCtx.fyStartYm });
  const taxTable = extractPayrollTaxTable(tki?.payroll_tax_tables);

  const budgetSalaryItems = filterBudgetRowsForFy_(budItems, {
    section: "salary",
    fyStartYm: fyCtx.fyStartYm,
    perFyEnabled,
  })
    .filter((b) => String(b.name || "").trim() !== "" || Number(b.equiv_salary) > 0)
    .sort((a, b) => {
      const ra = toPositiveRowNum(a?.sheet_row_num);
      const rb = toPositiveRowNum(b?.sheet_row_num);
      if (ra !== null && rb !== null && ra !== rb) return ra - rb;
      if (ra !== null && rb === null) return -1;
      if (ra === null && rb !== null) return 1;
      return (Number(a?.sort_order) || 0) - (Number(b?.sort_order) || 0);
    });

  const unmatchedBudgetRows = [...budgetSalaryItems];
  const takeBudgetMatch = (empName) => {
    const norm = normalizeBudgetCategoryName(empName);
    const idx = unmatchedBudgetRows.findIndex((b) => normalizeBudgetCategoryName(b.name) === norm);
    if (idx === -1) return null;
    return unmatchedBudgetRows.splice(idx, 1)[0];
  };

  const matched = [];
  const newFromSalaries = [];
  const actualEmployees = [];

  for (const emp of empRes.data || []) {
    if (emp?.raw_scalars?._isSystemCommissionRow) continue;
    const name = String(emp.employee_name || "").trim();
    if (!name || name.toLowerCase() === "hide") continue;

    const fteSalary = round2(Number(emp.fte_salary) || 0);
    const fte = emp.fte !== null && emp.fte !== undefined && emp.fte !== "" ? Number(emp.fte) : 1;
    const equivSalary = round2(fteSalary * fte);
    const pensionOptIn = parsePensionOptInFlag(emp.pension_pct, true);
    const startDate = formatBudgetDateDMmmYy(emp.start_date || tki?.fy_start_date || "");
    const endDate = formatBudgetDateDMmmYy(emp.end_date || "");
    const delFrac = parseDeliveryFraction_(emp.delivery_pct, 0);
    const deliveryPct = round2(delFrac * 100);

    const endSerial = parseBudgetDateToSerial(endDate);
    const isHistoricalLeaver = Boolean(endSerial !== null && fyStartSerial !== null && endSerial < fyStartSerial);

    actualEmployees.push({
      employeeId: emp.id,
      name,
      fteSalary,
      fte,
      pensionOptIn,
      equivSalary,
      startDate,
      endDate,
      deliveryPct,
      isHistoricalLeaver,
    });

    const budMatch = takeBudgetMatch(name);
    if (budMatch) {
      const curFields = resolveBudgetSalaryFields(budMatch);
      const curSalary = round2(curFields.equivSalary);
      const curFteSalary = round2(curFields.fteSalary);
      const curFte = curFields.fte;
      const curPension = curFields.hasPension;
      const curStart = formatBudgetDateDMmmYy(budMatch.start_date || "");
      const curEnd = formatBudgetDateDMmmYy(budMatch.end_date || "");
      const curDel = round2(parseDeliveryFraction_(budMatch.delivery_pct, 0) * 100);
      const diffs = {
        equivSalary: Math.abs(curSalary - equivSalary) > 0.005,
        fteSalary: Math.abs(curFteSalary - fteSalary) > 0.005,
        fte: Math.abs(curFte - fte) > 0.001,
        pensionOptIn: curPension !== pensionOptIn,
        startDate: curStart !== startDate,
        endDate: curEnd !== endDate,
        deliveryPct: Math.abs(curDel - deliveryPct) > 0.01,
      };
      matched.push({
        employeeId: emp.id,
        budgetItemUuid: budMatch.id || null,
        sheetRow: Number(budMatch.sheet_row_num),
        name,
        isHistoricalLeaver,
        hasChanges: Object.values(diffs).some(Boolean),
        diffs,
        current: {
          equivSalary: curSalary,
          fteSalary: curFteSalary,
          fte: curFte,
          pensionOptIn: curPension,
          startDate: curStart,
          endDate: curEnd,
          deliveryPct: curDel,
        },
        latest: {
          equivSalary,
          fteSalary,
          fte,
          pensionOptIn,
          startDate,
          endDate,
          deliveryPct,
        },
      });
    } else {
      newFromSalaries.push({
        employeeId: emp.id,
        name,
        isHistoricalLeaver,
        equivSalary,
        fteSalary,
        fte,
        pensionOptIn,
        startDate,
        endDate,
        deliveryPct,
      });
    }
  }

  const budgetOnly = unmatchedBudgetRows.map((b) => {
    const curFields = resolveBudgetSalaryFields(b);
    return {
      budgetItemId: b.id,
      budgetItemUuid: b.id || null,
      sheetRow: toPositiveRowNum(b.sheet_row_num),
      name: String(b.name || "").trim(),
      equivSalary: round2(curFields.equivSalary),
      fteSalary: round2(curFields.fteSalary),
      fte: curFields.fte,
      pensionOptIn: curFields.hasPension,
      startDate: formatBudgetDateDMmmYy(b.start_date || ""),
      endDate: formatBudgetDateDMmmYy(b.end_date || ""),
      deliveryPct: round2(parseDeliveryFraction_(b.delivery_pct, 0) * 100),
    };
  });

  actualEmployees.sort((a, b) =>
    String(a.name || "").localeCompare(String(b.name || ""), undefined, { sensitivity: "base" })
  );

  return {
    success: true,
    fyLabel,
    fyStartDate: fyStartDateFormatted,
    taxTable,
    matched,
    newFromSalaries,
    budgetOnly,
    actualEmployees,
    currentBudgetEmployeeCount: budgetSalaryItems.length,
  };
}

/**
 * Applies user-confirmed employee updates, additions, and optional removals to Budget rows 58..112.
 * When `overwriteAll` is true, replaces all existing budget salary entries with `additions`.
 * Never modifies Dividends (row 119).
 */
export async function applyPullLatestEmployees({
  clientName = "",
  clientSheetId = "",
  masterSheetId = "",
  selectedFyIdx = 0,
  fyStartYm = "",
  overwriteAll = false,
  updates = [],
  additions = [],
  removeSheetRows = [],
  removeBudgetItemUuids = [],
  userEmail = "",
}) {
  const { sbCtx, cleanClientId, cleanMasterId } = await resolveBudgetContext({
    clientName,
    clientSheetId,
    masterSheetId,
  });
  const txResult = await withDeferredClientCommit(sbCtx, async () => {
  const supabase = getSupabaseAdmin();
  const [existingRows, ymLookups, perFyCtx, paritySchema, tkiBud] = await Promise.all([
    fetchBudgetItemsForClient(supabase, sbCtx.clientId),
    loadClientYmLookups_(sbCtx, supabase),
    loadBudgetPerFyContext_(supabase, sbCtx),
    checkBudgetSalaryParitySchemaStatus(supabase),
    loadTenantKeyInfo(sbCtx.clientId, { supabase }).catch(() => null),
  ]);
  const effBudSep = tkiBud?.thousands_separator || (String(tkiBud?.currency_symbol || "").trim() === "€" ? "." : ",");
  const salaryParitySchemaReady = Boolean(paritySchema?.schemaReady);
  const perFyEnabled = isBudgetPerFyEnabled(existingRows, perFyCtx?.nbRow?.budget_rollups || null);
  const fyCtx = resolveBudgetFyContext_(ymLookups, { fyIdx: selectedFyIdx, fyStartYm });
  assertBudgetFyEditableFromRollups({
    rollups: perFyCtx?.nbRow?.budget_rollups || null,
    ymLookups,
    fyIdx: selectedFyIdx,
    fyStartYm: fyCtx.fyStartYm,
    touchesSalariesOrDividends: true,
  });
  const scopedSalaryRows = filterBudgetRowsForFy_(existingRows, {
    section: "salary",
    fyStartYm: fyCtx.fyStartYm,
    perFyEnabled,
  });

  const byId = new Map();
  const byRow = new Map();
  for (const r of scopedSalaryRows) {
    if (r?.id) byId.set(r.id, r);
    const rn = toPositiveRowNum(r.sheet_row_num);
    if (rn !== null && !byRow.has(rn)) byRow.set(rn, r);
  }

  const removeSet = new Set(
    (removeSheetRows || [])
      .map((r) => parseInt(r, 10))
      .filter((r) => Number.isInteger(r) && r >= 58 && r <= 112)
  );
  const removeUuidSet = new Set(
    (removeBudgetItemUuids || [])
      .map((id) => String(id || "").trim())
      .filter(Boolean)
  );

  const toDeleteIds = [];
  const toDeleteSet = new Set();
  for (const uid of removeUuidSet) {
    const ex = byId.get(uid);
    if (ex?.id && ex.section === "salary" && !toDeleteSet.has(ex.id)) {
      toDeleteSet.add(ex.id);
      toDeleteIds.push(ex.id);
      const rn = toPositiveRowNum(ex.sheet_row_num);
      if (rn !== null) byRow.delete(rn);
    }
  }
  for (const rn of removeSet) {
    const ex = byRow.get(rn);
    if (ex?.id && !toDeleteSet.has(ex.id)) {
      toDeleteSet.add(ex.id);
      toDeleteIds.push(ex.id);
      byRow.delete(rn);
    }
  }

  const toUpdate = [];
  const toInsert = [];

  const applySalaryFields = (existing, rowNum, itemData) => {
    const rawScalars = existing?.raw_scalars && typeof existing.raw_scalars === "object" ? { ...existing.raw_scalars } : {};
    const monthlyValues = resolveSemanticMonthlyColMap_(existing || {}, "monthly_ym_values", "monthly_values", ymLookups.Budget.ymToCol);
    const { customFormulas, cellNotes } = hydrateEntityFormulasAndNotes_(existing || {}, {
      entityType: "budget_item",
      ymLookup: ymLookups.Budget,
    });

    const cleanName = sanitizeFormulaInput(String(itemData.name || "").trim());
    const hasExplicitFte = itemData.fte !== undefined && itemData.fte !== null && itemData.fte !== "";
    const parsedFte = hasExplicitFte ? Number(itemData.fte) : NaN;
    const fte = Number.isFinite(parsedFte) && parsedFte > 0 ? Math.round(parsedFte * 10000) / 10000 : 1;
    const hasExplicitFteSalary =
      itemData.fteSalary !== undefined && itemData.fteSalary !== null && itemData.fteSalary !== "";
    const fteSalary = hasExplicitFteSalary
      ? round2(Number(itemData.fteSalary) || 0)
      : round2((Number(itemData.equivSalary) || 0) / fte);
    const equivSalary = hasExplicitFteSalary || hasExplicitFte
      ? round2(fteSalary * fte)
      : round2(Number(itemData.equivSalary) || 0);
    const pensionOptIn = parsePensionOptInFlag(itemData.pensionOptIn, true);
    rawScalars._fteSalary = fteSalary;
    rawScalars._fte = fte;
    rawScalars._pensionOptIn = pensionOptIn;
    const startFormatted = itemData.startDate ? formatBudgetDateDMmmYy(itemData.startDate) : "";
    const endFormatted = itemData.endDate ? formatBudgetDateDMmmYy(itemData.endDate) : "";
    const delFrac = Math.max(0, Math.min(1, (Number(itemData.deliveryPct) || 0) / 100));
    const delPctStr = `${round2(delFrac * 100)}%`;

    const isPinnedRow = Number.isInteger(rowNum) && rowNum >= 58 && rowNum <= 112;
    const r0 = isPinnedRow ? rowNum - 1 : 57;
    applyNormalizedCellWrite_(rawScalars, customFormulas, "0", "Budget", r0, 0, cleanName);
    applyNormalizedCellWrite_(rawScalars, customFormulas, "1", "Budget", r0, 1, equivSalary);
    applyNormalizedCellWrite_(rawScalars, customFormulas, "2", "Budget", r0, 2, startFormatted);
    applyNormalizedCellWrite_(rawScalars, customFormulas, "3", "Budget", r0, 3, endFormatted);
    applyNormalizedCellWrite_(rawScalars, customFormulas, "4", "Budget", r0, 4, delPctStr);

    // Clear stale cached template-formula monthly values while preserving explicit static actuals
    const colsToClear = perFyEnabled ? fyCtx.monthCols : MONTHLY_36_COLS;
    for (const mc of colsToClear) {
      const mk = String(mc);
      const fStr = customFormulas[mk];
      const isStaticOverride = customFormulas[`fg:${mk}`] === "";
      if (!isStaticOverride && (!fStr || isBudgetSalaryTemplateFormula(fStr))) {
        delete monthlyValues[mk];
      }
    }

    const split = splitEntityFormulasAndNotes({
      entityType: "budget_item",
      record: {
        custom_formulas: customFormulas,
        cell_notes: cellNotes,
        field_formulas: existing?.field_formulas || {},
        field_notes: existing?.field_notes || {},
      },
      tabName: "Budget",
      colToYm: ymLookups.Budget.colToYm,
    });

    const fallbackOverflowSort = Number.isFinite(Number(existing?.sort_order))
      ? Number(existing.sort_order)
      : 1000;
    return {
      section: "salary",
      sort_order: isPinnedRow ? rowNum : fallbackOverflowSort,
      sheet_row_num: isPinnedRow ? rowNum : null,
      ...(perFyEnabled && fyCtx.fyStartYm ? { fy_start_ym: fyCtx.fyStartYm } : {}),
      name: stripSheetTextEscape(cleanName),
      equiv_salary: equivSalary,
      ...(salaryParitySchemaReady ? { fte_salary: fteSalary, fte, pension_opt_in: pensionOptIn } : {}),
      start_date: startFormatted,
      end_date: endFormatted,
      delivery_pct: delFrac,
      raw_scalars: rawScalars,
      monthly_values: monthlyValues,
      monthly_ym_values: mergePreservedOutOfWindowYmMap_(
        existing?.monthly_ym_values,
        convertColMapToYmMap(monthlyValues, ymLookups.Budget.colToYm),
        ymLookups.Budget.ymToCol
      ),
      custom_formulas: customFormulas,
      cell_notes: cellNotes,
      field_formulas: split.fieldFormulas,
      field_notes: split.fieldNotes,
    };
  };

  if (overwriteAll === true) {
    const cleanAdditions = (additions || []).filter((a) => a && String(a.name || "").trim());
    if (cleanAdditions.length > 55) {
      throw new Error(
        `Budget supports up to 55 employee entries (attempting to import ${cleanAdditions.length}).`
      );
    }

    const existingSalaryRows = scopedSalaryRows;
    const prevById = new Map();
    const prevByRow = new Map();
    const unusedExistingByNormName = new Map();
    for (const ex of existingSalaryRows) {
      if (ex?.id) prevById.set(String(ex.id), ex);
      const rn = Number(ex?.sheet_row_num);
      if (Number.isInteger(rn) && rn >= 58 && rn <= 112 && !prevByRow.has(rn)) {
        prevByRow.set(rn, ex);
      }
      const normEx = normalizeBudgetCategoryName(ex?.name);
      if (normEx) {
        if (!unusedExistingByNormName.has(normEx)) unusedExistingByNormName.set(normEx, []);
        unusedExistingByNormName.get(normEx).push(ex);
      }
    }

    const toInsertOverwrite = [];
    const toUpdateOverwrite = [];
    const matchedExistingIds = new Set();
    const newEmpByNormName = new Map();
    for (let i = 0; i < cleanAdditions.length; i++) {
      const addItem = cleanAdditions[i];
      const isOverflow = i >= 55;
      const rowNum = isOverflow ? null : 58 + i;
      const normAdd = normalizeBudgetCategoryName(addItem.name);
      const candidateQueue = normAdd ? unusedExistingByNormName.get(normAdd) : null;
      const matchedExisting =
        (addItem.id && prevById.has(String(addItem.id)) && !matchedExistingIds.has(String(addItem.id))
          ? prevById.get(String(addItem.id))
          : null) ||
        (candidateQueue && candidateQueue.length > 0 ? candidateQueue.shift() : null);

      if (matchedExisting?.id) {
        matchedExistingIds.add(String(matchedExisting.id));
        const patch = applySalaryFields(matchedExisting, rowNum, addItem);
        toUpdateOverwrite.push({
          id: matchedExisting.id,
          patch: {
            ...patch,
            sheet_row_num: rowNum,
            sort_order: i,
          },
        });
        if (normAdd && !newEmpByNormName.has(normAdd)) {
          newEmpByNormName.set(normAdd, {
            id: matchedExisting.id,
            sheetRow: rowNum,
            name: patch.name,
          });
        }
      } else {
        const newId = crypto.randomUUID();
        const patch = applySalaryFields(null, rowNum, addItem);
        toInsertOverwrite.push({
          id: newId,
          ...buildEmptyBudgetRowPayload(sbCtx, rowNum, "salary", perFyEnabled ? fyCtx.fyStartYm : null),
          ...patch,
          sheet_row_num: rowNum,
          sort_order: i,
        });
        const normName = normalizeBudgetCategoryName(patch.name);
        if (normName && !newEmpByNormName.has(normName)) {
          newEmpByNormName.set(normName, {
            id: newId,
            sheetRow: rowNum,
            name: patch.name,
          });
        }
      }
    }

    const removedSalaryIds = existingSalaryRows
      .map((r) => r.id)
      .filter((id) => id && !matchedExistingIds.has(String(id)));
    if (removedSalaryIds.length > 0) {
      for (let i = 0; i < removedSalaryIds.length; i += 200) {
        const chunk = removedSalaryIds.slice(i, i + 200);
        const { error: delAllErr } = await supabase
          .from("pulse_budget_items")
          .delete()
          .eq("client_id", sbCtx.clientId)
          .in("id", chunk);
        if (delAllErr) {
          throw new Error(`Failed clearing removed budget salary entries: ${delAllErr.message}`);
        }
      }
    }

    if (toInsertOverwrite.length > 0 || toUpdateOverwrite.length > 0) {
      await persistBudgetItemUpdates(supabase, sbCtx.clientId, {
        toInsert: toInsertOverwrite,
        toUpdate: toUpdateOverwrite,
      });
    }

    // Remap or prune budget_rollups.salaryIncreaseRules and stale _salaryRuleCells against the fresh employee roster
    const { data: nbRow, error: nbErr } = await supabase
      .from("pulse_nb_to_find")
      .select("id, budget_rollups")
      .eq("client_id", sbCtx.clientId)
      .maybeSingle();
    if (
      !nbErr &&
      nbRow?.id &&
      (Array.isArray(nbRow.budget_rollups?.salaryIncreaseRules) ||
        (nbRow.budget_rollups?._salaryRuleCells && typeof nbRow.budget_rollups._salaryRuleCells === "object"))
    ) {
      const prevRules = Array.isArray(nbRow.budget_rollups.salaryIncreaseRules)
        ? nbRow.budget_rollups.salaryIncreaseRules
        : [];
      const nextRules = [];
      for (const r of prevRules) {
        if (!r || typeof r !== "object") continue;
        if (perFyEnabled && fyCtx.fyStartYm && String(r.fyStartYm || "").trim() !== fyCtx.fyStartYm) {
          nextRules.push(r);
          continue;
        }
        if (r.scope !== "all") {
          const matchedPrev =
            (r.employeeId && prevById.get(String(r.employeeId))) ||
            (Number.isInteger(Number(r.sheetRow)) && prevByRow.get(Number(r.sheetRow))) ||
            null;
          const resolvedName = String(r.employeeName || matchedPrev?.name || "").trim();
          const newTarget = resolvedName
            ? newEmpByNormName.get(normalizeBudgetCategoryName(resolvedName)) || null
            : null;
          if (!newTarget) continue;
          nextRules.push({
            ...r,
            employeeId: newTarget.id,
            sheetRow: newTarget.sheetRow,
            employeeName: newTarget.name,
          });
        } else {
          const candidateNames = new Set();
          for (const eid of Array.isArray(r.excludedEmployeeIds) ? r.excludedEmployeeIds : []) {
            const p = prevById.get(String(eid));
            if (p?.name) candidateNames.add(String(p.name).trim());
          }
          for (const sr of Array.isArray(r.excludedSheetRows) ? r.excludedSheetRows : []) {
            const p = prevByRow.get(Number(sr));
            if (p?.name) candidateNames.add(String(p.name).trim());
          }
          for (const nm of Array.isArray(r.excludedEmployeeNames) ? r.excludedEmployeeNames : []) {
            if (String(nm || "").trim()) candidateNames.add(String(nm).trim());
          }
          const nextExclIds = [];
          const nextExclRows = [];
          const nextExclNames = [];
          for (const nm of candidateNames) {
            const target = newEmpByNormName.get(normalizeBudgetCategoryName(nm));
            if (target) {
              if (!nextExclIds.includes(target.id)) nextExclIds.push(target.id);
              if (!nextExclRows.includes(target.sheetRow)) nextExclRows.push(target.sheetRow);
              if (!nextExclNames.includes(target.name)) nextExclNames.push(target.name);
            }
          }
          nextRules.push({
            ...r,
            excludedEmployeeIds: nextExclIds,
            excludedSheetRows: nextExclRows,
            excludedEmployeeNames: nextExclNames,
          });
        }
      }
      const prunedCells = pruneBudgetSalaryRuleCells_(nbRow.budget_rollups, {
        monthCols: perFyEnabled ? fyCtx.monthCols : null,
      });
      if (JSON.stringify(nextRules) !== JSON.stringify(prevRules) || prunedCells.changed) {
        const nextRollups = {
          ...nbRow.budget_rollups,
          salaryIncreaseRules: nextRules,
          ...(prunedCells.changed
            ? {
                _salaryRuleCells: prunedCells.nextRuleCells,
                _prevSalaryRuleCells: prunedCells.nextPrevRuleCells,
              }
            : {}),
        };
        const { error: nbUpdErr } = await supabase
          .from("pulse_nb_to_find")
          .update({ budget_rollups: nextRollups, updated_at: new Date().toISOString() })
          .eq("id", nbRow.id)
          .eq("client_id", sbCtx.clientId);
        if (nbUpdErr) {
          throw new Error(`pulse_nb_to_find budget_rollups update failed: ${nbUpdErr.message}`);
        }
      }
    }

    await recordAuthorizedBridgeRowReorder(supabase, sbCtx.clientId, {
      tabName: "Budget",
      minRow0: 57,
      maxRow0: 111,
      reason: "budget_salary_overwrite_all",
    });
await commitDirectRelationalProjectionToEngine_(sbCtx, ["Budget"], {
      deferBackgroundRecompute: true,
      deferComparisonRecompute: true,
    });

    return {
      overwriteAll: true,
      updatedCount: 0,
      addedCount: cleanAdditions.length,
      removedCount: existingSalaryRows.length,
    };
  }

  for (const upd of updates || []) {
    const rn = parseInt(upd?.sheetRow, 10);
    const ex =
      (upd?.budgetItemUuid ? byId.get(String(upd.budgetItemUuid).trim()) : null) ||
      (Number.isInteger(rn) && rn >= 58 && rn <= 112 ? byRow.get(rn) : null);
    if (!ex || toDeleteSet.has(ex.id)) continue;
    const effRn = toPositiveRowNum(ex.sheet_row_num);
    if (effRn !== null && removeSet.has(effRn)) continue;
    const patch = applySalaryFields(ex, effRn, upd);
    toUpdate.push({ id: ex.id, patch });
  }

  const freeSlots = [];
  for (let rn = 58; rn <= 112; rn++) {
    const ex = byRow.get(rn);
    if (!ex || (!String(ex.name || "").trim() && (Number(ex.equiv_salary) || 0) === 0)) {
      freeSlots.push({ rowNum: rn, existing: ex || null });
    }
  }

  const cleanAdditions = (additions || []).filter((a) => a && String(a.name || "").trim());
  if (cleanAdditions.length > freeSlots.length) {
    throw new Error(
      `Only ${freeSlots.length} empty salary slot(s) remaining in Budget (need ${cleanAdditions.length}).`
    );
  }

  for (let i = 0; i < cleanAdditions.length; i++) {
    const slot = freeSlots[i];
    const patch = applySalaryFields(slot.existing, slot.rowNum, cleanAdditions[i]);
    if (slot.existing?.id) {
      toUpdate.push({ id: slot.existing.id, patch });
    } else {
      toInsert.push({
        ...buildEmptyBudgetRowPayload(sbCtx, slot.rowNum, "salary", perFyEnabled ? fyCtx.fyStartYm : null),
        ...patch,
      });
    }
  }

  if (toDeleteIds.length > 0) {
    const { error: delErr } = await supabase
      .from("pulse_budget_items")
      .delete()
      .eq("client_id", sbCtx.clientId)
      .in("id", toDeleteIds);
    if (delErr) throw new Error(`Failed removing budget salary entries: ${delErr.message}`);
  }

  await persistBudgetItemUpdates(supabase, sbCtx.clientId, { toInsert, toUpdate });

await commitDirectRelationalProjectionToEngine_(sbCtx, ["Budget"], {
    deferBackgroundRecompute: true,
    deferComparisonRecompute: true,
  });

  return {
    overwriteAll: false,
    updatedCount: updates.length,
    addedCount: cleanAdditions.length,
    removedCount: toDeleteIds.length,
  };
  });

  const rebuilt = await rebuildBudgetViewPayload(sbCtx, cleanClientId, cleanMasterId);
  if (txResult.overwriteAll) {
    logPmaActivity(null, {
      clientName: sbCtx.clientName,
      category: "BUDGET",
      action: "Budget Employees Overwritten",
      summary: `Replaced all ${txResult.removedCount} budget employee(s) with ${txResult.addedCount} actual employee(s)`,
      details: { removed: txResult.removedCount, added: txResult.addedCount, overwriteAll: true, userEmail },
    }).catch(() => {});
    return {
      success: true,
      overwriteAll: true,
      updatedCount: 0,
      addedCount: txResult.addedCount,
      removedCount: txResult.removedCount,
      ...rebuilt,
    };
  }

  logPmaActivity(null, {
    clientName: sbCtx.clientName,
    category: "BUDGET",
    action: "Budget Employees Synced",
    summary: `Synced latest employees (${txResult.updatedCount} updated, ${txResult.addedCount} added, ${txResult.removedCount} removed)`,
    details: { updated: txResult.updatedCount, added: txResult.addedCount, removed: txResult.removedCount, userEmail },
  }).catch(() => {});

  return {
    success: true,
    updatedCount: txResult.updatedCount,
    addedCount: txResult.addedCount,
    removedCount: txResult.removedCount,
    ...rebuilt,
  };
}

/**
 * Previews pulling current Expenses screen categories and monthly amounts
 * for the selected budget FY.
 */
export async function previewPullCurrentExpenses({
  clientName = "",
  clientSheetId = "",
  masterSheetId = "",
  selectedFyIdx = 0,
  fyStartYm = "",
}) {
  const { sbCtx, cleanClientId } = await resolveBudgetContext({ clientName, clientSheetId, masterSheetId });
  const supabase = getSupabaseAdmin();

  const [expData, budItems, ymLookups, perFyCtx, tki] = await Promise.all([
    fetchExpensesData(sbCtx.clientName || clientName || "Client", cleanClientId, true),
    fetchBudgetItemsForClient(supabase, sbCtx.clientId),
    loadClientYmLookups_(sbCtx, supabase),
    loadBudgetPerFyContext_(supabase, sbCtx),
    loadTenantKeyInfo(sbCtx.clientId, { supabase }).catch(() => null),
  ]);

  const perFyEnabled = isBudgetPerFyEnabled(budItems, perFyCtx?.nbRow?.budget_rollups || null);
  const fyCtx = resolveBudgetFyContext_(ymLookups, { fyIdx: selectedFyIdx, fyStartYm });
  const fyIdx = fyCtx.cleanFyIdx;
  const fyCfg = expData?.fyConfigs?.[fyIdx] || expData?.fyConfigs?.[0] || null;
  if (!fyCfg) {
    throw new Error("Could not resolve financial year columns from Expenses.");
  }

  const scopedExpenseRows = filterBudgetRowsForFy_(budItems, {
    section: "expense",
    fyStartYm: fyCtx.fyStartYm,
    perFyEnabled,
  }).filter((b) => !isSystemBudgetCommissionExpenseItem(b));
  const targetCommByFy = normalizeBudgetCommissionsByFy(perFyCtx?.nbRow?.budget_rollups?.commissionsAssumptionsByFy);
  const targetFyHasBudgetCommissions = Boolean(targetCommByFy[fyCtx.fyStartYm]?.enabled);
  const budgetByNorm = new Map();
  const budgetExpenseRows = scopedExpenseRows.filter((b) => String(b.name || "").trim());
  for (const b of budgetExpenseRows) {
    const norm = normalizeBudgetCategoryName(b.name);
    if (norm && !budgetByNorm.has(norm)) budgetByNorm.set(norm, b);
  }

  const effectiveFyCfg = {
    ...fyCfg,
    fyStartYm: String(fyCfg.fyStartYm || fyCfg.monthCols?.[0]?.isoMonth || fyCtx.fyStartYm || "").trim(),
  };
  const items = [];
  for (const exp of expData?.expenses || []) {
    if (!exp?.isPopulated || exp.isSystemRow) continue;
    const rn = Number(exp.sheetRow);
    if (Number.isInteger(rn) && (rn < 126 || rn > 224)) continue;
    const name = String(exp.category || "").trim();
    if (!name || /^recharged expenses/i.test(name) || isSystemManagedCommissionExpenseLabel(name) || name.toLowerCase() === "hide") continue;
    if (!evaluatePmaExpenseFyRelevance(exp, effectiveFyCfg).isRelevant) continue;

    const delPct = round2(parseDeliveryFraction_(exp.deliveryPct, exp.isDelivery ? 1 : 0) * 100);
    const months = exp.fyData?.[fyCfg.id]?.months || [];
    const monthlyValues = Array.from({ length: 12 }, (_, mIdx) => {
      const v = months[mIdx]?.value;
      return round2(parseNumericOrDefault_(v, 0));
    });
    const annualTotal = round2(monthlyValues.reduce((s, n) => s + n, 0));

    const matched = budgetByNorm.get(normalizeBudgetCategoryName(name)) || null;
    const existingMonthly = matched
      ? (() => {
          if (fyCtx.isBeyondBridgeWindow) {
            const mvYm = matched.monthly_ym_values && typeof matched.monthly_ym_values === "object" ? matched.monthly_ym_values : {};
            return fyCtx.monthYms.map((ym) => round2(parseNumericOrDefault_(mvYm[ym], 0)));
          }
          const mv = resolveSemanticMonthlyColMap_(matched, "monthly_ym_values", "monthly_values", ymLookups.Budget.ymToCol);
          const startCol = fyCtx.startCol;
          return Array.from({ length: 12 }, (_, mIdx) => round2(parseNumericOrDefault_(mv[String(startCol + mIdx)], 0)));
        })()
      : new Array(12).fill(0);

    items.push({
      name,
      deliveryPct: delPct,
      isDelivery: delPct > 0,
      monthlyValues,
      annualTotal,
      matchedBudgetRow: matched ? Number(matched.sheet_row_num) : null,
      existingMonthlyValues: existingMonthly,
      isNew: !matched,
      isCommissionLikeCategory: isExternalCommissionExpenseCategoryName(name),
    });
  }

  const pulledNormSet = new Set(items.map((it) => normalizeBudgetCategoryName(it.name)).filter(Boolean));
  const targetStartCol = fyCtx.startCol;
  const unlistedWithBudget = [];
  const unnamedWithBudget = [];
  for (const b of scopedExpenseRows) {
    const rn = Number(b.sheet_row_num);
    const bName = String(b.name || "").trim();
    const mvYm = b.monthly_ym_values && typeof b.monthly_ym_values === "object" ? b.monthly_ym_values : {};
    const mv = fyCtx.isBeyondBridgeWindow
      ? null
      : resolveSemanticMonthlyColMap_(b, "monthly_ym_values", "monthly_values", ymLookups.Budget.ymToCol);
    let curAnnualTotal = 0;
    let hasTargetNonZero = false;
    for (let m = 0; m < 12; m++) {
      const rawV = fyCtx.isBeyondBridgeWindow ? mvYm[fyCtx.monthYms[m]] : mv[String(targetStartCol + m)];
      const val = parseNumericOrDefault_(rawV, 0);
      curAnnualTotal += val;
      if (Math.abs(val) > 0.005) hasTargetNonZero = true;
    }
    if (!bName) {
      if (hasTargetNonZero) {
        unnamedWithBudget.push({
          sheetRow: Number.isInteger(rn) ? rn : null,
          currentAnnualTotal: round2(curAnnualTotal),
          deliveryPct: round2(parseDeliveryFraction_(b.delivery_pct, 0) * 100),
        });
      }
      continue;
    }
    const norm = normalizeBudgetCategoryName(bName);
    if (!norm || pulledNormSet.has(norm)) continue;
    const otherFyActive = perFyEnabled ? false : hasOtherFyBudgetActivity_(b, fyIdx, ymLookups);
    if (hasTargetNonZero || !otherFyActive) {
      unlistedWithBudget.push({
        name: bName,
        currentAnnualTotal: round2(curAnnualTotal),
        hasOtherFyActivity: otherFyActive,
        willRemove: !otherFyActive,
      });
    }
  }

  const allExpsList = expData?.expenses || [];
  const row225Exp = allExpsList.find(
    (e) =>
      Number(e?.sheetRow) === 225 ||
      /^recharged expenses\s*\(forecast\)$/i.test(String(e?.category || "").trim())
  );
  const row226Exp = allExpsList.find(
    (e) =>
      Number(e?.sheetRow) === 226 ||
      /^recharged expenses recovery$/i.test(String(e?.category || "").trim())
  );
  const rechargedMonthlyAmounts = Array.from({ length: 12 }, (_, mIdx) => {
    const r225 = parseNumericOrDefault_(row225Exp?.fyData?.[fyCfg.id]?.months?.[mIdx]?.value, 0);
    const r226 = parseNumericOrDefault_(row226Exp?.fyData?.[fyCfg.id]?.months?.[mIdx]?.value, 0);
    return round2(-(r225 + r226));
  });
  const rechargedAnnualTotal = round2(
    Math.max(
      0,
      rechargedMonthlyAmounts.reduce((s, n) => s + n, 0)
    )
  );
  const curSectionMeta = resolveRechargedSectionMeta_(tki, {
    useGpMethod: expData?.useGpMethod,
    rechargedDeliveryPct:
      row226Exp !== undefined
        ? row226Exp.isDelivery
          ? 100
          : 0
        : expData?.rechargedDeliveryPct,
  });

  return {
    success: true,
    fyLabel: formatCleanFyLabel(fyCfg.label, `FY${fyIdx + 1}`),
    targetFyHasBudgetCommissions,
    monthLabels: (fyCfg.monthCols || []).map((m) => m.label),
    items,
    unlistedWithBudget,
    unnamedWithBudget,
    rechargedRecovery: {
      monthlyAmounts: rechargedMonthlyAmounts,
      annualTotal: rechargedAnnualTotal,
      completedTotal: rechargedAnnualTotal,
      fullYearTotal: rechargedAnnualTotal,
      rechargedDeliveryPct: curSectionMeta.rechargedDeliveryPct,
      section: curSectionMeta.section,
      useGpMethod: curSectionMeta.useGpMethod,
      source: rechargedAnnualTotal > 0.005 ? "outgoings_recovery" : "none",
    },
  };
}

function buildExcludedPlCategorySet(tki) {
  const accMap = tki?.accounting_category_mappings && typeof tki.accounting_category_mappings === "object"
    ? tki.accounting_category_mappings
    : {};
  const excluded = new Set();
  for (const key of [
    "revenue",
    "cosStaffCosts",
    "nonCosStaffCosts",
    "corporationTax",
    "nonOperatingIncome",
    "nonOperatingExpenses",
    "ignore",
  ]) {
    for (const c of Array.isArray(accMap[key]) ? accMap[key] : []) {
      const norm = normalizeBudgetCategoryName(c);
      if (norm) excluded.add(norm);
    }
  }
  for (const c of Array.isArray(tki?.contractor_categories) ? tki.contractor_categories : []) {
    const norm = normalizeBudgetCategoryName(c);
    if (norm) excluded.add(norm);
  }
  for (const c of Array.isArray(tki?.passthrough_categories) ? tki.passthrough_categories : []) {
    const norm = normalizeBudgetCategoryName(c);
    if (norm) excluded.add(norm);
  }
  const cosOtherSet = new Set(
    (Array.isArray(accMap.otherCostOfSale) ? accMap.otherCostOfSale : [])
      .map(normalizeBudgetCategoryName)
      .filter(Boolean)
  );
  return { excluded, cosOtherSet };
}

/**
 * Previews categories actually used over the previous FY (Year 0 P&L when building FY1,
 * or prior FY Expenses + P&L when building FY2/FY3), returning totals & completed month count.
 */
export async function previewPullPrevFyActualExpenses({
  clientName = "",
  clientSheetId = "",
  masterSheetId = "",
  selectedFyIdx = 0,
  fyStartYm = "",
}) {
  const { sbCtx } = await resolveBudgetContext({ clientName, clientSheetId, masterSheetId });
  const supabase = getSupabaseAdmin();

  const [tki, connCfg, budItems, ymLookups, perFyCtx] = await Promise.all([
    loadTenantKeyInfo(sbCtx.clientId, { supabase }).catch(() => null),
    loadTenantConnectorConfig(sbCtx, { supabase }).catch(() => null),
    fetchBudgetItemsForClient(supabase, sbCtx.clientId),
    loadClientYmLookups_(sbCtx, supabase),
    loadBudgetPerFyContext_(supabase, sbCtx),
  ]);

  const perFyEnabled = isBudgetPerFyEnabled(budItems, perFyCtx?.nbRow?.budget_rollups || null);
  const fyCtx = resolveBudgetFyContext_(ymLookups, { fyIdx: selectedFyIdx, fyStartYm });
  const fyIdx = fyCtx.cleanFyIdx;

  const { excluded, cosOtherSet } = buildExcludedPlCategorySet(tki);

  const scopedExpenseRows = filterBudgetRowsForFy_(budItems, {
    section: "expense",
    fyStartYm: fyCtx.fyStartYm,
    perFyEnabled,
  }).filter((b) => !isSystemBudgetCommissionExpenseItem(b));
  const targetCommByFy = normalizeBudgetCommissionsByFy(perFyCtx?.nbRow?.budget_rollups?.commissionsAssumptionsByFy);
  const targetFyHasBudgetCommissions = Boolean(targetCommByFy[fyCtx.fyStartYm]?.enabled);
  const budgetByNorm = new Map();
  for (const b of scopedExpenseRows) {
    if (String(b.name || "").trim()) {
      const norm = normalizeBudgetCategoryName(b.name);
      if (norm && !budgetByNorm.has(norm)) budgetByNorm.set(norm, b);
    }
  }

  const cal = tki?.fy_start_date ? computeFyCalendar(tki.fy_start_date, { fyCount: Math.max(3, fyIdx + 1) }) : null;
  const targetEndYear = cal?.months?.[fyIdx * 12 + 11]?.year ?? null;
  const targetFyLabel = targetEndYear ? `FY${String(targetEndYear).slice(-2)}` : `FY${fyIdx + 1}`;
  let prevFyLabel = "";
  let sourceDescription = "";
  let monthLabels = [];
  let completedMonthCount = 12;
  const rawCategories = [];
  const sectionMeta = resolveRechargedSectionMeta_(tki);
  let rechargedMonthly = new Array(12).fill(0);
  let rechargedSource = "none";
  let rechargedCompletedTotal = 0;
  let rechargedFullYearTotal = 0;

  if (fyIdx === 0) {
    // Year 0 P&L actuals
    const { data: y0Lines, error: y0Err } = await fetchAllPagedRows((from, to) =>
      supabase
        .from("accounting_pl_lines")
        .select("id, account_name, row_kind, section, monthly_amounts, sort_order")
        .eq("client_id", sbCtx.clientId)
        .eq("source_tab", "Year0PLFromApp")
        .order("sort_order", { ascending: true })
        .order("id", { ascending: true })
        .range(from, to)
    );
    if (y0Err) throw new Error(`Failed loading Year 0 P&L data: ${y0Err.message}`);

    const rawHdrs = Array.isArray(connCfg?.year0_pl_headers) ? connCfg.year0_pl_headers.slice(1, 13) : [];
    monthLabels = rawHdrs.map((h, i) => String(h || `M${i + 1}`));
    if (monthLabels.length === 0 && tki?.fy_start_date) {
      const fy1Start = cal?.months?.[0];
      if (fy1Start) {
        const months = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"];
        for (let i = 0; i < 12; i++) {
          const d = new Date(Date.UTC(fy1Start.year - 1, fy1Start.month1 - 1 + i, 1));
          monthLabels.push(`${months[d.getUTCMonth()]} ${String(d.getUTCFullYear()).slice(-2)}`);
        }
      }
    }
    while (monthLabels.length < 12) monthLabels.push(`M${monthLabels.length + 1}`);

    const allRows = y0Lines || [];
    const activeColIndices = [];
    for (let m = 0; m < 12; m++) {
      const hasActivity = allRows.some((r) => {
        if (r.row_kind !== "account") return false;
        const arr = Array.isArray(r.monthly_amounts) ? r.monthly_amounts : [];
        return Math.abs(parseNumericOrDefault_(arr[m], 0)) > 0.005;
      });
      if (hasActivity) activeColIndices.push(m);
    }
    const effectiveActiveCols =
      activeColIndices.length > 0 ? activeColIndices : Array.from({ length: 12 }, (_, m) => m);
    completedMonthCount = effectiveActiveCols.length;
    const y0EndYear = cal?.months?.[11]?.year ? cal.months[11].year - 1 : null;
    prevFyLabel = y0EndYear ? `FY${String(y0EndYear).slice(-2)}` : "Previous FY";
    sourceDescription = `${prevFyLabel} P&L actuals (${completedMonthCount} of 12 months)`;

    for (const r of allRows) {
      if (r.row_kind !== "account") continue;
      const name = String(r.account_name || "").trim();
      const norm = normalizeBudgetCategoryName(name);
      if (!name || excluded.has(norm) || /^total\b/i.test(name)) continue;
      if (isNonExpensePlSection_(r.section, name) && !cosOtherSet.has(norm) && !budgetByNorm.has(norm)) {
        continue;
      }

      const arr = Array.isArray(r.monthly_amounts) ? r.monthly_amounts : [];
      const monthlyBreakdown = Array.from({ length: 12 }, (_, m) => round2(parseNumericOrDefault_(arr[m], 0)));
      const completedTotal = round2(
        effectiveActiveCols.reduce((s, m) => s + (monthlyBreakdown[m] || 0), 0)
      );
      const fullYearTotal = round2(monthlyBreakdown.reduce((s, n) => s + n, 0));
      if (Math.abs(completedTotal) <= 0.005 && Math.abs(fullYearTotal) <= 0.005) continue;

      const activeMonthsCount = monthlyBreakdown.filter((v) => Math.abs(v) > 0.005).length;
      const isCos = cosOtherSet.has(norm) || /cost of sales|direct cost/i.test(String(r.section || ""));
      const matched = budgetByNorm.get(norm) || null;
      const deliveryPct = matched
        ? round2(parseDeliveryFraction_(matched.delivery_pct, isCos ? 1 : 0) * 100)
        : isCos
          ? 100
          : 0;

      rawCategories.push({
        name,
        deliveryPct,
        isDelivery: deliveryPct > 0,
        completedTotal,
        fullYearTotal,
        activeMonthsCount,
        matchedBudgetRow: matched ? Number(matched.sheet_row_num) : null,
        isNew: !matched,
        isCommissionLikeCategory: isExternalCommissionExpenseCategoryName(name),
        monthlyBreakdown,
      });
    }

    // Compute Year 0 recharged recovery: canonical Pulse Confirmed invoices first, accounting_invoices fallback
    const fy1Start = cal?.months?.[0];
    const y0Cal =
      fy1Start && Number.isInteger(fy1Start.year) && Number.isInteger(fy1Start.month1)
        ? computeFyCalendar(
            `${fy1Start.year - 1}-${String(fy1Start.month1).padStart(2, "0")}-01`,
            { fyCount: 1 }
          )
        : null;
    if (y0Cal?.months?.length === 12) {
      const [y0ConfJobs, y0JobInvs] = await Promise.all([
        fetchAllClientTableRows_(supabase, "pulse_jobs", sbCtx.clientId, "id, tab_type", (q) =>
          q.eq("tab_type", "confirmed")
        ).catch(() => []),
        fetchAllClientTableRows_(
          supabase,
          "pulse_job_invoices",
          sbCtx.clientId,
          "job_id, of_which_recharged, cost_month, send_date, raw_cells, field_formulas, semantic_formulas",
          (q) => q.or("of_which_recharged.neq.0,cost_month.ilike.[split]%")
        ).catch(() => []),
      ]);
      if (y0ConfJobs.length > 0 && y0JobInvs.length > 0) {
        const { rechargedPositiveByMonth } = computeRechargedExpensesByMonth({
          confirmedJobs: y0ConfJobs,
          confirmedInvoices: y0JobInvs,
          fyCalendar: y0Cal,
        });
        if (rechargedPositiveByMonth.some((v) => Math.abs(v) > 0.005)) {
          rechargedMonthly = rechargedPositiveByMonth.map(round2);
          rechargedSource = "confirmed_invoices";
        }
      }
      if (rechargedSource === "none") {
        const acctInvs = await fetchAllClientTableRows_(
          supabase,
          "accounting_invoices",
          sbCtx.clientId,
          "id, external_id, invoice_number, contact_name, invoice_type, status, issue_date, currency_code, currency_rate, sub_total, tax_total, total, amount_paid, amount_due, recharged_amount, line_items, raw_row",
          (q) => q.eq("record_kind", "invoice").neq("recharged_amount", 0)
        ).catch(() => []);
        const y0YmToIdx = new Map(y0Cal.months.map((m, i) => [m.ym, i]));
        const acctMonthly = new Array(12).fill(0);
        for (const rec of acctInvs) {
          const st = String(rec?.status || "").trim().toUpperCase();
          if (st === "VOIDED" || st === "DELETED" || st === "DRAFT") continue;
          const detail = normalizeAccountingInvoiceDbRow(rec, {
            accountingTool: tki?.accounting_tool || "None",
            baseCurrency: tki?.currency || "GBP",
          });
          const rawDate = String(rec?.issue_date || detail?.issueDate || "").trim();
          const isoM = rawDate.match(/^(\d{4})-(\d{2})/);
          const ym = isoM ? `${isoM[1]}-${isoM[2]}` : headerValToIsoYm_(rawDate);
          const idx = ym ? y0YmToIdx.get(ym) : undefined;
          if (idx !== undefined) {
            acctMonthly[idx] += Number(detail?.rechargedAmountGbp || 0);
          }
        }
        rechargedMonthly = acctMonthly.map(round2);
        if (rechargedMonthly.some((v) => Math.abs(v) > 0.005)) {
          rechargedSource = "accounting_invoices";
        }
      }
    }
    rechargedCompletedTotal = round2(
      Math.max(
        0,
        effectiveActiveCols.reduce((s, m) => s + (rechargedMonthly[m] || 0), 0)
      )
    );
    rechargedFullYearTotal = round2(
      Math.max(
        0,
        rechargedMonthly.reduce((s, n) => s + n, 0)
      )
    );
  } else {
    // FY2 or FY3 prior FY
    const prevFyIdx = fyIdx - 1;
    const prevFyMonths = cal?.months?.slice(prevFyIdx * 12, (prevFyIdx + 1) * 12) || [];
    monthLabels = prevFyMonths.map((m) => m.label);
    while (monthLabels.length < 12) monthLabels.push(`M${monthLabels.length + 1}`);

    const [reconRes, vatRes, outgRes, plLinesRes] = await Promise.all([
      supabase
        .from("bank_recon_periods")
        .select("month_key, is_complete, completion_value, raw_cr2")
        .eq("client_id", sbCtx.clientId)
        .range(0, 999),
      supabase
        .from("pulse_vat_period_actuals")
        .select("period_ym, is_reconciled")
        .eq("client_id", sbCtx.clientId)
        .range(0, 999),
      supabase
        .from("pulse_outgoing_items")
        .select("id, section, sheet_row_num, name, delivery_pct, is_hidden, is_system_row, monthly_amounts, monthly_ym_amounts")
        .eq("client_id", sbCtx.clientId)
        .in("section", ["expense", "system"])
        .order("sheet_row_num", { ascending: true })
        .range(0, 999),
      fetchAllPagedRows((from, to) =>
        supabase
          .from("accounting_pl_lines")
          .select("id, account_name, row_kind, section, monthly_amounts, sort_order")
          .eq("client_id", sbCtx.clientId)
          .eq("source_tab", "PLFromApp")
          .order("sort_order", { ascending: true })
          .order("id", { ascending: true })
          .range(from, to)
      ),
      loadClientYmLookups_(sbCtx, supabase),
    ]);

    const reconciledYmSet = new Set();
    for (const r of reconRes.data || []) {
      const tab = String(r.month_key || "").trim();
      if (!/^\d{4}$/.test(tab)) continue;
      const rawCr2 = r.raw_cr2 && typeof r.raw_cr2 === "object" ? r.raw_cr2.value : r.raw_cr2;
      const isRec = Boolean(
        r.is_complete === true ||
          String(r.completion_value || "").trim().toUpperCase() === "TRUE" ||
          rawCr2 === true ||
          String(rawCr2 || "").trim().toUpperCase() === "TRUE"
      );
      if (isRec) {
        const yy = parseInt(tab.slice(0, 2), 10);
        const mm = tab.slice(2, 4);
        reconciledYmSet.add(`${yy < 50 ? 2000 + yy : 1900 + yy}-${mm}`);
      }
    }
    for (const vr of vatRes.data || []) {
      if (vr?.is_reconciled && vr.period_ym) reconciledYmSet.add(String(vr.period_ym).trim());
    }

    const now = new Date();
    const curYm = `${now.getUTCFullYear()}-${String(now.getUTCMonth() + 1).padStart(2, "0")}`;
    const completedIndices = [];
    for (let i = 0; i < prevFyMonths.length; i++) {
      const ym = prevFyMonths[i].ym;
      if (reconciledYmSet.size > 0 ? reconciledYmSet.has(ym) : ym < curYm) {
        completedIndices.push(i);
      }
    }
    completedMonthCount = completedIndices.length > 0 ? completedIndices.length : 12;
    const completedIdxSet = new Set(completedIndices.length > 0 ? completedIndices : Array.from({ length: 12 }, (_, i) => i));
    const prevFyEndYear = prevFyMonths?.[11]?.year ?? null;
    prevFyLabel = prevFyEndYear ? `FY${String(prevFyEndYear).slice(-2)}` : `FY${prevFyIdx + 1}`;
    sourceDescription = `${prevFyLabel} actuals (${completedMonthCount} of 12 months completed)`;

    const plHdrs = Array.isArray(connCfg?.pl_headers) ? connCfg.pl_headers.slice(1) : [];
    const plMonthIdxByYm = new Map();
    for (let i = 0; i < plHdrs.length; i++) {
      const isoMonth = headerValToIsoYm_(plHdrs[i]);
      if (isoMonth) plMonthIdxByYm.set(isoMonth, i);
    }

    const plByNorm = new Map();
    for (const r of plLinesRes.data || []) {
      if (r.row_kind !== "account") continue;
      const name = String(r.account_name || "").trim();
      const norm = normalizeBudgetCategoryName(name);
      if (!name || excluded.has(norm) || /^total\b/i.test(name)) continue;
      if (isNonExpensePlSection_(r.section, name) && !cosOtherSet.has(norm) && !budgetByNorm.has(norm)) {
        continue;
      }
      const arr = Array.isArray(r.monthly_amounts) ? r.monthly_amounts : [];
      const breakdown = prevFyMonths.map((pm) => {
        const pIdx = plMonthIdxByYm.get(pm.ym);
        return pIdx !== undefined ? round2(parseNumericOrDefault_(arr[pIdx], 0)) : 0;
      });
      plByNorm.set(norm, {
        name,
        isCos: cosOtherSet.has(norm) || /cost of sales|direct cost/i.test(String(r.section || "")),
        breakdown,
      });
    }

    const seenNorms = new Set();
    const prevFyBeyondBridge = prevFyIdx >= 3;
    const startOutgCol = prevFyBeyondBridge ? null : (prevFyIdx === 0 ? 6 : prevFyIdx === 1 ? 21 : 36);
    const outgRowsList = outgRes.data || [];
    const row225Item = outgRowsList.find(
      (it) =>
        Number(it?.sheet_row_num) === 225 ||
        /^recharged expenses\s*\(forecast\)$/i.test(String(it?.name || "").trim())
    );
    const row226Item = outgRowsList.find(
      (it) =>
        Number(it?.sheet_row_num) === 226 ||
        /^recharged expenses recovery$/i.test(String(it?.name || "").trim())
    );
    const readOutgMonth_ = (item, map, mIdx) => {
      if (!item) return "";
      if (prevFyBeyondBridge) return item.monthly_ym_amounts?.[prevFyMonths[mIdx]?.ym];
      return map?.[String(startOutgCol + mIdx)];
    };
    const row225Map = row225Item && !prevFyBeyondBridge
      ? resolveSemanticMonthlyColMap_(
          row225Item,
          "monthly_ym_amounts",
          "monthly_amounts",
          ymLookups.Outgoings.ymToCol
        )
      : {};
    const row226Map = row226Item && !prevFyBeyondBridge
      ? resolveSemanticMonthlyColMap_(
          row226Item,
          "monthly_ym_amounts",
          "monthly_amounts",
          ymLookups.Outgoings.ymToCol
        )
      : {};
    rechargedMonthly = Array.from({ length: 12 }, (_, mIdx) => {
      const r225 = parseNumericOrDefault_(readOutgMonth_(row225Item, row225Map, mIdx), 0);
      const r226 = parseNumericOrDefault_(readOutgMonth_(row226Item, row226Map, mIdx), 0);
      return round2(-(r225 + r226));
    });
    rechargedCompletedTotal = round2(
      Math.max(
        0,
        rechargedMonthly.reduce((s, n, idx) => (completedIdxSet.has(idx) ? s + n : s), 0)
      )
    );
    rechargedFullYearTotal = round2(
      Math.max(
        0,
        rechargedMonthly.reduce((s, n) => s + n, 0)
      )
    );
    if (rechargedCompletedTotal > 0.005 || rechargedFullYearTotal > 0.005) {
      rechargedSource = "outgoings_recovery";
    }

    for (const exp of outgRowsList) {
      if (exp.section !== "expense") continue;
      const rn = Number(exp.sheet_row_num);
      if (exp.is_hidden || exp.is_system_row || rn === 225 || rn === 226 || rn === 238) continue;
      const name = String(exp.name || "").trim();
      const norm = normalizeBudgetCategoryName(name);
      if (!name || /^recharged expenses/i.test(name) || isSystemManagedCommissionExpenseLabel(name) || name.toLowerCase() === "hide") continue;
      seenNorms.add(norm);

      const amtMap = prevFyBeyondBridge
        ? {}
        : resolveSemanticMonthlyColMap_(exp, "monthly_ym_amounts", "monthly_amounts", ymLookups.Outgoings.ymToCol);
      const plEntry = plByNorm.get(norm) || null;
      const monthlyBreakdown = Array.from({ length: 12 }, (_, mIdx) => {
        const colVal = readOutgMonth_(exp, amtMap, mIdx);
        if (colVal !== undefined && colVal !== null && String(colVal).trim() !== "") {
          return round2(parseNumericOrDefault_(colVal, 0));
        }
        return plEntry ? plEntry.breakdown[mIdx] : 0;
      });

      const completedTotal = round2(
        monthlyBreakdown.reduce((s, n, idx) => (completedIdxSet.has(idx) ? s + n : s), 0)
      );
      const fullYearTotal = round2(monthlyBreakdown.reduce((s, n) => s + n, 0));
      if (Math.abs(completedTotal) <= 0.005 && Math.abs(fullYearTotal) <= 0.005) continue;

      const matched = budgetByNorm.get(norm) || null;
      const deliveryPct = round2(parseDeliveryFraction_(exp.delivery_pct, 0) * 100);
      rawCategories.push({
        name,
        deliveryPct,
        isDelivery: deliveryPct > 0,
        completedTotal,
        fullYearTotal,
        activeMonthsCount: monthlyBreakdown.filter((v) => Math.abs(v) > 0.005).length,
        matchedBudgetRow: matched ? Number(matched.sheet_row_num) : null,
        isNew: !matched,
        isCommissionLikeCategory: isExternalCommissionExpenseCategoryName(name),
        monthlyBreakdown,
      });
    }

    for (const [norm, plEntry] of plByNorm.entries()) {
      if (seenNorms.has(norm)) continue;
      const completedTotal = round2(
        plEntry.breakdown.reduce((s, n, idx) => (completedIdxSet.has(idx) ? s + n : s), 0)
      );
      const fullYearTotal = round2(plEntry.breakdown.reduce((s, n) => s + n, 0));
      if (Math.abs(completedTotal) <= 0.005 && Math.abs(fullYearTotal) <= 0.005) continue;
      const matched = budgetByNorm.get(norm) || null;
      const deliveryPct = matched
        ? round2(parseDeliveryFraction_(matched.delivery_pct, plEntry.isCos ? 1 : 0) * 100)
        : plEntry.isCos
          ? 100
          : 0;
      rawCategories.push({
        name: plEntry.name,
        deliveryPct,
        isDelivery: deliveryPct > 0,
        completedTotal,
        fullYearTotal,
        activeMonthsCount: plEntry.breakdown.filter((v) => Math.abs(v) > 0.005).length,
        matchedBudgetRow: matched ? Number(matched.sheet_row_num) : null,
        isNew: !matched,
        isCommissionLikeCategory: isExternalCommissionExpenseCategoryName(plEntry.name),
        monthlyBreakdown: plEntry.breakdown,
      });
    }
  }

  const pulledNormSet = new Set(rawCategories.map((c) => normalizeBudgetCategoryName(c.name)).filter(Boolean));
  const targetStartCol = fyCtx.startCol;
  const unlistedWithBudget = [];
  const unnamedWithBudget = [];
  for (const b of scopedExpenseRows) {
    const rn = Number(b.sheet_row_num);
    const bName = String(b.name || "").trim();
    const mvYm = b.monthly_ym_values && typeof b.monthly_ym_values === "object" ? b.monthly_ym_values : {};
    const mv = fyCtx.isBeyondBridgeWindow
      ? null
      : resolveSemanticMonthlyColMap_(b, "monthly_ym_values", "monthly_values", ymLookups.Budget.ymToCol);
    let curAnnualTotal = 0;
    let hasTargetNonZero = false;
    for (let m = 0; m < 12; m++) {
      const rawV = fyCtx.isBeyondBridgeWindow ? mvYm[fyCtx.monthYms[m]] : mv[String(targetStartCol + m)];
      const val = parseNumericOrDefault_(rawV, 0);
      curAnnualTotal += val;
      if (Math.abs(val) > 0.005) hasTargetNonZero = true;
    }
    if (!bName) {
      if (hasTargetNonZero) {
        unnamedWithBudget.push({
          sheetRow: Number.isInteger(rn) ? rn : null,
          currentAnnualTotal: round2(curAnnualTotal),
          deliveryPct: round2(parseDeliveryFraction_(b.delivery_pct, 0) * 100),
        });
      }
      continue;
    }
    const norm = normalizeBudgetCategoryName(bName);
    if (!norm || pulledNormSet.has(norm)) continue;
    if (hasTargetNonZero) {
      unlistedWithBudget.push({ name: bName, currentAnnualTotal: round2(curAnnualTotal) });
    }
  }

  return {
    success: true,
    prevFyLabel,
    targetFyLabel,
    targetFyHasBudgetCommissions,
    sourceDescription,
    completedMonthCount,
    totalMonths: 12,
    hasIncompleteYear: completedMonthCount < 12,
    monthLabels,
    categories: rawCategories,
    unlistedWithBudget,
    unnamedWithBudget,
    rechargedRecovery: {
      completedTotal: rechargedCompletedTotal,
      fullYearTotal: rechargedFullYearTotal,
      monthlyAmounts: rechargedMonthly,
      rechargedDeliveryPct: sectionMeta.rechargedDeliveryPct,
      section: sectionMeta.section,
      useGpMethod: sectionMeta.useGpMethod,
      source: rechargedSource,
    },
  };
}

/**
 * Unified batch writer for "Pull current expenses" (per-month 12 values) and
 * "Pull previous FY actuals" (monthly average replicated across all 12 months).
 */
export async function applyPullExpensesToBudget({
  clientName = "",
  clientSheetId = "",
  masterSheetId = "",
  selectedFyIdx = 0,
  fyStartYm = "",
  targetMonthIndices = null,
  targetMonthLabel = "",
  items = [],
  overwriteMode = "overwrite",
  updateDeliveryPct = true,
  zeroUnlistedCategories = false,
  removeUnusedUnlistedCategories = false,
  preserveUncheckedNames = [],
  userEmail = "",
}) {
  if (!Array.isArray(items) || items.length > 150) {
    throw new Error("Expense pull items must be an array of at most 150 categories.");
  }

  let activeMonthIndices = Array.from({ length: 12 }, (_, m) => m);
  if (targetMonthIndices !== null && targetMonthIndices !== undefined) {
    if (!Array.isArray(targetMonthIndices)) {
      throw new Error("targetMonthIndices must contain valid month indices between 0 and 11.");
    }
    const cleaned = Array.from(
      new Set(
        targetMonthIndices
          .map((v) => (Number.isInteger(v) ? v : parseInt(String(v), 10)))
          .filter((n) => Number.isInteger(n) && n >= 0 && n <= 11)
      )
    ).sort((a, b) => a - b);
    if (cleaned.length === 0) {
      throw new Error("targetMonthIndices must contain valid month indices between 0 and 11.");
    }
    activeMonthIndices = cleaned;
  }
  const isPartialMonthCopy = activeMonthIndices.length < 12;

  const { sbCtx, cleanClientId, cleanMasterId } = await resolveBudgetContext({
    clientName,
    clientSheetId,
    masterSheetId,
  });
  const supabase = getSupabaseAdmin();

  const [existingRows, ymLookups, perFyCtx] = await Promise.all([
    fetchBudgetItemsForClient(supabase, sbCtx.clientId),
    loadClientYmLookups_(sbCtx, supabase),
    loadBudgetPerFyContext_(supabase, sbCtx),
  ]);
  const perFyEnabled = isBudgetPerFyEnabled(existingRows, perFyCtx?.nbRow?.budget_rollups || null);
  const fyCtx = resolveBudgetFyContext_(ymLookups, { fyIdx: selectedFyIdx, fyStartYm });
  assertBudgetFyEditableFromRollups({
    rollups: perFyCtx?.nbRow?.budget_rollups || null,
    ymLookups,
    fyIdx: selectedFyIdx,
    fyStartYm: fyCtx.fyStartYm,
  });
  const fyIdx = fyCtx.cleanFyIdx;
  const startCol = fyCtx.startCol;

  const scopedExpenseRows = filterBudgetRowsForFy_(existingRows, {
    section: "expense",
    fyStartYm: fyCtx.fyStartYm,
    perFyEnabled,
  });

  const byRow = new Map();
  const byNorm = new Map();
  for (const r of scopedExpenseRows) {
    const rn = toPositiveRowNum(r.sheet_row_num);
    if (rn !== null && !byRow.has(rn)) byRow.set(rn, r);
    const norm = normalizeBudgetCategoryName(r.name);
    if (norm && !byNorm.has(norm)) byNorm.set(norm, r);
  }

  const freeSlots = findFreeBudgetSlots_(byRow, 150, 251, ymLookups, [149]);

  const toInsert = [];
  const toUpdate = [];
  const toDeleteIds = [];
  const appliedNorms = new Set();
  const appliedRowIds = new Set();
  const appliedRowNums = new Set();
  const preservedNorms = new Set(
    (Array.isArray(preserveUncheckedNames) ? preserveUncheckedNames : [])
      .map(normalizeBudgetCategoryName)
      .filter(Boolean)
  );
  let freeIdx = 0;
  let updatedCount = 0;
  let addedCount = 0;
  let zeroedCount = 0;
  let removedCount = 0;
  let zeroedUnnamedCount = 0;

  for (const item of items) {
    const cleanName = stripSheetTextEscape(String(item?.name || "").trim());
    if (!cleanName || /^recharged expenses/i.test(cleanName) || isSystemManagedCommissionExpenseLabel(cleanName)) continue;
    const norm = normalizeBudgetCategoryName(cleanName);
    appliedNorms.add(norm);
    const existing = byNorm.get(norm) || null;
    const vals12 = Array.isArray(item.monthlyValues)
      ? Array.from({ length: 12 }, (_, m) => round2(parseNumericOrDefault_(item.monthlyValues[m], 0)))
      : Array.from({ length: 12 }, () => round2(parseNumericOrDefault_(item.monthlyAmount, 0)));

    let targetRowNum = existing ? Number(existing.sheet_row_num) : null;
    let targetExisting = existing;
    if (!targetExisting) {
      if (freeIdx >= freeSlots.length) {
        throw new Error("Not enough free expense slots remaining in Budget to add all selected categories.");
      }
      const slot = freeSlots[freeIdx++];
      targetRowNum = slot.rowNum;
      targetExisting = slot.existing;
      addedCount++;
    } else {
      updatedCount++;
    }
    if (targetExisting?.id) appliedRowIds.add(targetExisting.id);
    if (Number.isInteger(targetRowNum)) appliedRowNums.add(targetRowNum);

    const r0 = targetRowNum - 1;
    const rawScalars =
      existing && targetExisting?.raw_scalars && typeof targetExisting.raw_scalars === "object"
        ? { ...targetExisting.raw_scalars }
        : {};
    const monthlyValues = existing
      ? resolveSemanticMonthlyColMap_(
          targetExisting || {},
          "monthly_ym_values",
          "monthly_values",
          ymLookups.Budget.ymToCol
        )
      : {};
    const { customFormulas, cellNotes } = existing
      ? hydrateEntityFormulasAndNotes_(targetExisting || {}, {
          entityType: "budget_item",
          ymLookup: ymLookups.Budget,
        })
      : { customFormulas: {}, cellNotes: {} };

    const safeName = sanitizeFormulaInput(cleanName);
    if (!existing) {
      applyNormalizedCellWrite_(rawScalars, customFormulas, "0", "Budget", r0, 0, safeName);
    }

    let nextDeliveryPct = existing ? (targetExisting?.delivery_pct ?? 0) : 0;
    if (!existing || updateDeliveryPct) {
      const delFrac = Math.max(0, Math.min(1, (Number(item.deliveryPct) || 0) / 100));
      nextDeliveryPct = delFrac;
      applyNormalizedCellWrite_(rawScalars, customFormulas, "4", "Budget", r0, 4, `${round2(delFrac * 100)}%`);
    }

    for (const m of activeMonthIndices) {
      const cIdx = startCol + m;
      const curNum = parseNumericOrDefault_(monthlyValues[String(cIdx)], 0);
      if (existing && overwriteMode === "zero-only" && Math.abs(curNum) > 0.005) continue;
      applyNormalizedCellWrite_(monthlyValues, customFormulas, String(cIdx), "Budget", r0, cIdx, vals12[m]);
    }

    const split = splitEntityFormulasAndNotes({
      entityType: "budget_item",
      record: {
        custom_formulas: customFormulas,
        cell_notes: cellNotes,
        field_formulas: existing ? (targetExisting?.field_formulas || {}) : {},
        field_notes: existing ? (targetExisting?.field_notes || {}) : {},
      },
      tabName: "Budget",
      colToYm: ymLookups.Budget.colToYm,
    });

    const convertedYm = convertColMapToYmMap(monthlyValues, ymLookups.Budget.colToYm);
    const patch = {
      ...(existing ? {} : buildClearedBudgetRowPatch_(targetRowNum, "expense")),
      section: "expense",
      sort_order: targetRowNum,
      sheet_row_num: targetRowNum,
      ...(perFyEnabled && fyCtx.fyStartYm ? { fy_start_ym: fyCtx.fyStartYm } : {}),
      name: existing ? existing.name : stripSheetTextEscape(safeName),
      delivery_pct: nextDeliveryPct,
      raw_scalars: rawScalars,
      monthly_values: monthlyValues,
      monthly_ym_values: existing
        ? mergePreservedOutOfWindowYmMap_(
            targetExisting?.monthly_ym_values,
            convertedYm,
            ymLookups.Budget.ymToCol
          )
        : convertedYm,
      custom_formulas: customFormulas,
      cell_notes: cellNotes,
      field_formulas: split.fieldFormulas,
      field_notes: split.fieldNotes,
    };

    if (targetExisting?.id) {
      toUpdate.push({ id: targetExisting.id, patch });
    } else {
      toInsert.push({
        ...buildEmptyBudgetRowPayload(sbCtx, targetRowNum, "expense", perFyEnabled ? fyCtx.fyStartYm : null),
        ...patch,
      });
    }
  }

  if (zeroUnlistedCategories && overwriteMode === "overwrite") {
    for (const r of scopedExpenseRows) {
      if (isSystemBudgetCommissionExpenseItem(r)) continue;
      const rn = Number(r.sheet_row_num);
      if (!r.id || appliedRowIds.has(r.id) || (Number.isInteger(rn) && appliedRowNums.has(rn))) continue;

      const rName = String(r.name || "").trim();
      const monthlyValues = resolveSemanticMonthlyColMap_(
        r,
        "monthly_ym_values",
        "monthly_values",
        ymLookups.Budget.ymToCol
      );
      const { customFormulas, cellNotes } = hydrateEntityFormulasAndNotes_(r, {
        entityType: "budget_item",
        ymLookup: ymLookups.Budget,
      });

      let hasTargetNonZeroOrFormula = false;
      for (const m of activeMonthIndices) {
        const cKey = String(startCol + m);
        if (
          Math.abs(parseNumericOrDefault_(monthlyValues[cKey], 0)) > 0.005 ||
          String(customFormulas[cKey] || "").trim() !== ""
        ) {
          hasTargetNonZeroOrFormula = true;
          break;
        }
      }
      const otherFyActive = perFyEnabled ? false : hasOtherFyBudgetActivity_(r, fyIdx, ymLookups);
      const allowRowRemoval = Boolean(removeUnusedUnlistedCategories && !isPartialMonthCopy);

      if (rName) {
        const norm = normalizeBudgetCategoryName(rName);
        if (norm && preservedNorms.has(norm)) continue;

        if (allowRowRemoval && !otherFyActive) {
          if (perFyEnabled) {
            toDeleteIds.push(r.id);
          } else {
            const rowNum = Number.isInteger(rn) ? rn : (Number(r.sort_order) || 149);
            toUpdate.push({ id: r.id, patch: buildClearedBudgetRowPatch_(rowNum, "expense") });
          }
          removedCount++;
        } else if (hasTargetNonZeroOrFormula) {
          const r0 = Number.isInteger(rn) ? rn - 1 : 148;
          for (const m of activeMonthIndices) {
            const cIdx = startCol + m;
            applyNormalizedCellWrite_(monthlyValues, customFormulas, String(cIdx), "Budget", r0, cIdx, 0);
          }

          const split = splitEntityFormulasAndNotes({
            entityType: "budget_item",
            record: {
              custom_formulas: customFormulas,
              cell_notes: cellNotes,
              field_formulas: r.field_formulas || {},
              field_notes: r.field_notes || {},
            },
            tabName: "Budget",
            colToYm: ymLookups.Budget.colToYm,
          });

          toUpdate.push({
            id: r.id,
            patch: {
              monthly_values: monthlyValues,
              monthly_ym_values: mergePreservedOutOfWindowYmMap_(
                r.monthly_ym_values,
                convertColMapToYmMap(monthlyValues, ymLookups.Budget.colToYm),
                ymLookups.Budget.ymToCol
              ),
              custom_formulas: customFormulas,
              cell_notes: cellNotes,
              field_formulas: split.fieldFormulas,
              field_notes: split.fieldNotes,
            },
          });
          zeroedCount++;
        }
      } else if (hasTargetNonZeroOrFormula) {
        if (!isPartialMonthCopy && !otherFyActive) {
          const rowNum = Number.isInteger(rn) ? rn : (Number(r.sort_order) || 149);
          toUpdate.push({ id: r.id, patch: buildClearedBudgetRowPatch_(rowNum, "expense") });
        } else {
          const r0 = Number.isInteger(rn) ? rn - 1 : 148;
          for (const m of activeMonthIndices) {
            const cIdx = startCol + m;
            applyNormalizedCellWrite_(monthlyValues, customFormulas, String(cIdx), "Budget", r0, cIdx, 0);
          }

          const split = splitEntityFormulasAndNotes({
            entityType: "budget_item",
            record: {
              custom_formulas: customFormulas,
              cell_notes: cellNotes,
              field_formulas: r.field_formulas || {},
              field_notes: r.field_notes || {},
            },
            tabName: "Budget",
            colToYm: ymLookups.Budget.colToYm,
          });

          toUpdate.push({
            id: r.id,
            patch: {
              monthly_values: monthlyValues,
              monthly_ym_values: mergePreservedOutOfWindowYmMap_(
                r.monthly_ym_values,
                convertColMapToYmMap(monthlyValues, ymLookups.Budget.colToYm),
                ymLookups.Budget.ymToCol
              ),
              custom_formulas: customFormulas,
              cell_notes: cellNotes,
              field_formulas: split.fieldFormulas,
              field_notes: split.fieldNotes,
            },
          });
        }
        zeroedUnnamedCount++;
        zeroedCount++;
      }
    }
  }

  if (toDeleteIds.length > 0) {
    const { error: delErr } = await supabase
      .from("pulse_budget_items")
      .delete()
      .eq("client_id", sbCtx.clientId)
      .in("id", toDeleteIds);
    if (delErr) throw new Error(`Failed removing unused budget expense rows: ${delErr.message}`);
  }
  await persistBudgetItemUpdates(supabase, sbCtx.clientId, { toInsert, toUpdate });

await commitDirectRelationalProjectionToEngine_(sbCtx, ["Budget"], {
    deferBackgroundRecompute: true,
    deferComparisonRecompute: true,
  });

  const rebuilt = await rebuildBudgetViewPayload(sbCtx, cleanClientId, cleanMasterId);
  const cleanMonthLbl = stripSheetTextEscape(String(targetMonthLabel || "").trim().slice(0, 40));
  const targetFyStartYm = String(rebuilt?.fyStartYms?.[fyIdx] || "").trim();
  const targetFyLabel = resolveBudgetFyLabel_(fyIdx, { fyStartYm: targetFyStartYm });
  const destLabel = isPartialMonthCopy && cleanMonthLbl ? `${cleanMonthLbl} (${targetFyLabel})` : targetFyLabel;
  logPmaActivity(null, {
    clientName: sbCtx.clientName,
    category: "BUDGET",
    action: "Budget Expenses Imported",
    summary: `Applied ${updatedCount + addedCount} expense category line(s)${zeroedCount > 0 ? `, zeroed ${zeroedCount} inactive line(s)` : ""}${removedCount > 0 ? `, removed ${removedCount} unused line(s)` : ""} into ${destLabel}`,
    details: {
      updatedCount,
      addedCount,
      zeroedCount,
      removedCount,
      zeroedUnnamedCount,
      overwriteMode,
      targetMonthIndices: isPartialMonthCopy ? activeMonthIndices : null,
      userEmail,
    },
  }).catch(() => {});

  return {
    success: true,
    updatedCount,
    addedCount,
    zeroedCount,
    removedCount,
    zeroedUnnamedCount,
    ...rebuilt,
  };
}

export { pruneBudgetSalaryRuleCells_ };

export {
  buildClearedBudgetRowPatch_,
  buildClientTargetsViewPayload,
  loadClientBudgetCommissionSuggestions,
  resolveBudgetFyContext_,
} from "./budgetPmaShared.js";

export {
  addBudgetContractor,
  addBudgetSalaryEmployee,
  copyBudgetSectionFromPrevFy,
  deleteBudgetContractor,
  deleteBudgetExpenseCategory,
  deleteBudgetSalaryEmployee,
  importBudgetFySpreadsheet,
  previewCopyBudgetSectionFromPrevFy,
  previewPullLivePlannedBonuses,
  revertBudgetFyToApprovedSnapshot,
  saveBudgetAssumedDirectCosts,
  saveBudgetCommissionsAssumptions,
  saveBudgetNonOperatingItems,
  saveBudgetPlannedBonuses,
  saveClientTargets,
  setBudgetFyLockState,
  setBudgetFySalaryLiveSync,
} from "./budgetPmaStructureAndSnapshotsService.js";
