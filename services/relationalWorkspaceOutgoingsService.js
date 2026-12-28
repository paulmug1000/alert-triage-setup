// Split module from services/relationalWorkspaceInputsService.js — verbatim extraction (no logic changes).

import { getSupabaseAdmin, fetchAllPagedRows } from "./supabaseClient.js";
import { matchJournalTransactionsForCategory_ } from "./plQuarantineService.js";
import { colLetterToNum } from "./sheetUtils.js";
import { sanitizeFormulaInput } from "./userPermissions.js";
import { formatCellForDisplay } from "./utils/sheetValueUtils.js";
import { toSheetDateFormat, canonicalizeInvoiceStatus, isPlaceholderExpense, parseYearMonth } from "../utils/helpers.js";
import { resolveAuthoritativeInputAnchor, parseOutgNotesTabToContractorEntries } from "./relationalInputsService.js";
import { convertColMapToYmMap, splitEntityFormulasAndNotes, syncJobBridgeLayoutAfterDirectWrite } from "./phase8BridgeLayoutService.js";
import { commitDirectRelationalProjectionToEngine_, resolveStage2WriteMode_, resolveSupabaseSheetContext } from "./masterEngineService.js";
import { markClientRelationalInputsDirty } from "./calcEngine/pureRelationalCalcEngine.js";
import { scheduleBackgroundClientRecompute_ } from "./masterEngineRecomputeService.js";
import { upsertTenantKeyInfo, loadTenantKeyInfo } from "./tenantKeyInfoService.js";
import { detectNonJobExternalFormulaConflicts_, recordNonJobFormulaOverrides_ } from "./formulaOverrideHelper.js";
import { checkContractorCategoriesSchemaStatus } from "./contractorCategoriesSchemaStatus.js";
import { checkOutgoingFyVisibilitySchemaStatus, invalidateOutgoingFyVisibilitySchemaStatusCache, isMissingOutgoingFyVisibilitySchemaError } from "./outgoingFyVisibilitySchemaStatus.js";
import { checkOutgoingsCashScheduleSchemaStatus } from "./outgoingsCashScheduleSchemaStatus.js";
import { preserveContractorEntriesPhase1Meta } from "./apTimingAndAllocationsSchemaStatus.js";
import { buildOutgoingFyVisibilityDbColumns } from "./outgoingFyVisibilityService.js";
import { ISO_FY_YM_RE, applyFyVisibilityPatch, extractOutgoingFyVisibility, isOutgoingPinnedInFy, normalizeOutgoingMatchName, isSystemManagedCommissionExpenseLabel, isSystemManagedCommissionOutgoingRow } from "../utils/outgoingFyVisibilityHelpers.js";
import { planOutgoingsContractorCategoryLayout_, applyContractorCategoryLayoutUpdates_ } from "./contractorCategoriesService.js";
import { isContractorHeaderByLegacySignals } from "../utils/contractorCategoriesHelpers.js";
import { DANGEROUS_FORMULA_FN_RE, OUTGOINGS_MONTHLY_COL_SET, PROTOTYPE_KEYS, UUID_REGEX, allocateSheetRowsAtomic, applyNormalizedCellWrite_, colIdxToLetter_, getLiveClientTabGrid_, isClientSheetBridgeOff, isDirectRelationalWriteEnabled, mergePreservedOutOfWindowYmMap_, parseDeliveryFraction_, parseHeaderYearMonth_, parseMonthYearHeader_, parseNumericOrDefault_, parseValidSheetRow_, resolveDirectWriteContext_, tryAllocateTemplateSheetRow } from "./relationalWorkspaceCore.js";
import { buildOutgoingsHeaderRowFromLookups_, computeOutgoingFyTotals_, hydrateEntityFormulasAndNotes_, loadClientYmLookups_, resolveMonthlyColIdx_, resolveSemanticMonthlyColMap_, saveExpenseMetadataDirect } from "./relationalWorkspaceInputsService.js";

if (typeof window !== "undefined") {
  throw new Error("SECURITY VIOLATION: services/relationalWorkspaceOutgoingsService.js must never run in browser code.");
}

function isCleanEmptyOutgoingSlot_(row) {
  if (!row) return true;
  if (row.is_system_row) return false;
  if (String(row.name || "").trim() !== "") return false;
  const hasNonZeroAmountMap = (obj) => {
    if (!obj || typeof obj !== "object") return false;
    for (const v of Object.values(obj)) {
      if (v === null || v === undefined || v === "") continue;
      if (typeof v === "number") {
        if (Math.abs(v) > 0.005) return true;
        continue;
      }
      const s = String(v).trim();
      if (!s || s === "-" || s === "£-" || s === "$-" || s === "€-" || s === "—") continue;
      const n = Number(s.replace(/[£$€,\s()]/g, ""));
      if (Number.isFinite(n)) {
        if (Math.abs(n) > 0.005) return true;
      } else {
        return true;
      }
    }
    return false;
  };
  const hasNonEmptyStringMap = (obj) => {
    if (!obj || typeof obj !== "object") return false;
    for (const v of Object.values(obj)) {
      if (String(v ?? "").trim() !== "") return true;
    }
    return false;
  };
  if (hasNonZeroAmountMap(row.monthly_amounts) || hasNonZeroAmountMap(row.monthly_ym_amounts)) return false;
  if (
    hasNonEmptyStringMap(row.cell_notes) ||
    hasNonEmptyStringMap(row.field_notes) ||
    hasNonEmptyStringMap(row.custom_formulas) ||
    hasNonEmptyStringMap(row.field_formulas)
  ) {
    return false;
  }
  return true;
}

function findAvailableOutgoingExpenseSlots_(rows126 = []) {
  const rowMap = new Map((rows126 || []).map((r) => [Number(r.sheet_row_num), r]));
  const cleanSlots = [];
  const dirtySlots = [];
  for (let cand = 126; cand <= 224; cand++) {
    const ex = rowMap.get(cand);
    if (!ex) {
      cleanSlots.push({ sheetRow: cand, existingRow: null, isClean: true });
      continue;
    }
    if (ex.is_system_row || String(ex.name || "").trim() !== "") continue;
    if (isCleanEmptyOutgoingSlot_(ex)) {
      cleanSlots.push({ sheetRow: cand, existingRow: ex, isClean: true });
    } else {
      dirtySlots.push({ sheetRow: cand, existingRow: ex, isClean: false });
    }
  }
  return {
    cleanSlots,
    dirtySlots,
    allSlots: [...cleanSlots, ...dirtySlots],
  };
}

export async function createOutgoingExpenseCategoryDirect({
  clientName,
  clientSheetId,
  category,
  vat = "No",
  deliveryPct = "0%",
  cashScheduleMode = undefined,
  cashScheduleConfig = undefined,
  effectiveVatRate = undefined,
  fyStartYm = "",
  monthlyAmounts = {},
  reconciledColLetters = new Set(),
  reconciledMonths = new Set(),
}) {
  const sbCtx = await resolveDirectWriteContext_({ spreadsheetId: clientSheetId, clientName });
  if (!isDirectRelationalWriteEnabled(sbCtx, "inputs")) return { handled: false };

  const cleanCategory = sanitizeFormulaInput(String(category || "").trim());
  if (!cleanCategory) throw new Error("Expense category name is required.");
  if (isSystemManagedCommissionExpenseLabel(cleanCategory)) {
    throw new Error("Cannot create a system-managed expense category.");
  }

  const hasMonthly = Boolean(monthlyAmounts && Object.keys(monthlyAmounts).length > 0);
  const supabase = getSupabaseAdmin();
  if (hasMonthly && ((reconciledColLetters instanceof Set && reconciledColLetters.size > 0) || (reconciledMonths instanceof Set && reconciledMonths.size > 0))) {
    const ymLookups = await loadClientYmLookups_(sbCtx, supabase);
    for (const k of Object.keys(monthlyAmounts)) {
      const clean = String(k || "").trim();
      if (!clean) continue;
      if (/^\d{4}-\d{2}$/.test(clean) && reconciledMonths instanceof Set && reconciledMonths.has(clean)) {
        throw new Error("Cannot modify expenses for a reconciled month.");
      }
      const cleanLetter = clean.toUpperCase();
      if (/^[A-Z]{1,2}$/.test(cleanLetter) && reconciledColLetters instanceof Set && reconciledColLetters.has(cleanLetter)) {
        throw new Error("Cannot modify expenses for a reconciled month.");
      }
      const colIdx = resolveMonthlyColIdx_(clean, ymLookups.Outgoings.ymToCol);
      if (!Number.isNaN(colIdx)) {
        const letter = colIdxToLetter_(colIdx);
        const ym = ymLookups.Outgoings.colToYm.get(colIdx);
        if (
          (reconciledColLetters instanceof Set && reconciledColLetters.has(letter)) ||
          (ym && reconciledMonths instanceof Set && reconciledMonths.has(ym))
        ) {
          throw new Error("Cannot modify expenses for a reconciled month.");
        }
      }
    }
  }

  const cleanFyStartYm = String(fyStartYm || "").trim();
  if (ISO_FY_YM_RE.test(cleanFyStartYm) && !PROTOTYPE_KEYS.has(cleanFyStartYm)) {
    const normTarget = normalizeOutgoingMatchName(cleanCategory);
    const { data: existingExps, error: exErr } = await fetchAllPagedRows((from, to) =>
      supabase
        .from("pulse_outgoing_items")
        .select("*")
        .eq("client_id", sbCtx.clientId)
        .eq("section", "expense")
        .order("sheet_row_num", { ascending: true })
        .order("id", { ascending: true })
        .range(from, to)
    );
    if (exErr) throw new Error(`Failed checking existing expense categories: ${exErr.message}`);
    const existingMatch = (existingExps || []).find((r) => {
      const rn = String(r?.name || "").trim();
      return !r?.is_system_row && rn && rn.toLowerCase() !== "hide" && normalizeOutgoingMatchName(rn) === normTarget;
    });
    if (existingMatch?.id) {
      let { schemaReady: fyVisSchemaReady } = await checkOutgoingFyVisibilitySchemaStatus(supabase);
      const nextVis = applyFyVisibilityPatch(extractOutgoingFyVisibility(existingMatch), [cleanFyStartYm], "pinned");
      let patch = buildOutgoingFyVisibilityDbColumns(existingMatch, nextVis, fyVisSchemaReady);
      let updRes = await supabase
        .from("pulse_outgoing_items")
        .update(patch)
        .eq("client_id", sbCtx.clientId)
        .eq("id", existingMatch.id);
      if (updRes?.error && fyVisSchemaReady && isMissingOutgoingFyVisibilitySchemaError(updRes.error)) {
        invalidateOutgoingFyVisibilitySchemaStatusCache();
        fyVisSchemaReady = false;
        patch = buildOutgoingFyVisibilityDbColumns(existingMatch, nextVis, false);
        updRes = await supabase
          .from("pulse_outgoing_items")
          .update(patch)
          .eq("client_id", sbCtx.clientId)
          .eq("id", existingMatch.id);
      }
      if (updRes?.error) {
        throw new Error(`Failed pinning existing expense category: ${updRes.error.message}`);
      }
      const existingRowNum = existingMatch.sheet_row_num != null ? Number(existingMatch.sheet_row_num) : null;
      let needsReuseProj = !hasMonthly;
      if (hasMonthly) {
        const amtRes = await saveExpenseAmountDirect({
          clientName: sbCtx.clientName,
          clientSheetId,
          sheetRow: existingRowNum,
          outgoingItemUuid: existingMatch.id,
          monthlyAmounts,
          reconciledColLetters,
          reconciledMonths,
        });
        if (!amtRes?.handled || !(Number(amtRes.updated || 0) > 0 || Number(amtRes.notesUpdated || 0) > 0)) {
          needsReuseProj = true;
        }
      }
      if (needsReuseProj) {
        await commitDirectRelationalProjectionToEngine_(sbCtx, ["Outgoings"], {
          skipPrimaryRelationalInputsSync: true,
          deferComparisonRecompute: true,
        });
      }
      const delNum = Number(existingMatch.delivery_pct);
      const existingDelPct = Number.isFinite(delNum) ? `${Math.round((delNum <= 1 ? delNum * 100 : delNum) * 100) / 100}%` : deliveryPct;
      return {
        handled: true,
        success: true,
        alreadyExisted: true,
        sheetRow: existingRowNum,
        outgoingItemUuid: existingMatch.id,
        category: String(existingMatch.name || cleanCategory).trim(),
        cleanCategory: String(existingMatch.name || cleanCategory).trim(),
        cleanVat: String(existingMatch.vat_applicable || vat || "No").trim(),
        cleanDelPct: existingDelPct,
        fyVisibility: nextVis,
      };
    }
  }

  const bridgeOff = isClientSheetBridgeOff(sbCtx);
  let targetRow = null;
  let reusingDirtySlot = false;
  if (!bridgeOff) {
    const { data: rows126, error: qErr } = await fetchAllPagedRows((from, to) =>
      supabase
        .from("pulse_outgoing_items")
        .select("id, sheet_row_num, name, is_system_row, monthly_amounts, monthly_ym_amounts, cell_notes, field_notes, custom_formulas, field_formulas")
        .eq("client_id", sbCtx.clientId)
        .gte("sheet_row_num", 126)
        .lte("sheet_row_num", 224)
        .order("sheet_row_num", { ascending: true })
        .order("id", { ascending: true })
        .range(from, to)
    );
    if (qErr) throw new Error(`Failed scanning Outgoings expense rows: ${qErr.message}`);

    const slots = findAvailableOutgoingExpenseSlots_(rows126 || []);
    const chosen = slots.cleanSlots[0] || slots.dirtySlots[0] || null;
    if (chosen) {
      targetRow = chosen.sheetRow;
      reusingDirtySlot = !chosen.isClean;
    }
  }

  /** @type {any} */
  const metaRes = await saveExpenseMetadataDirect({
    clientName: sbCtx.clientName,
    clientSheetId,
    sheetRow: targetRow,
    category: cleanCategory,
    vat,
    deliveryPct,
    cashScheduleMode,
    cashScheduleConfig,
    effectiveVatRate,
    fyStartYm: cleanFyStartYm,
    _skipProjection: hasMonthly,
    _allowNullSheetRow: targetRow === null,
    _resetExistingData: reusingDirtySlot,
  });
  if (!metaRes?.handled) return { handled: false };

  let needsFallbackProjection = false;
  if (hasMonthly) {
    const amtRes = await saveExpenseAmountDirect({
      clientName: sbCtx.clientName,
      clientSheetId,
      sheetRow: targetRow,
      outgoingItemUuid: metaRes.outgoingItemUuid || null,
      monthlyAmounts,
      reconciledColLetters,
      reconciledMonths,
    });
    if (!amtRes?.handled || !(Number(amtRes.updated || 0) > 0 || Number(amtRes.notesUpdated || 0) > 0)) {
      needsFallbackProjection = true;
    }
  }
  if (needsFallbackProjection) {
    await commitDirectRelationalProjectionToEngine_(sbCtx, ["Outgoings"], {
      skipPrimaryRelationalInputsSync: true,
      deferComparisonRecompute: true,
    });
  }

  return {
    handled: true,
    success: true,
    alreadyExisted: false,
    sheetRow: targetRow,
    outgoingItemUuid: metaRes.outgoingItemUuid || null,
    category: cleanCategory,
    fyVisibility: metaRes.fyVisibility || {},
  };
}

export async function toggleExpenseDeliveryDirect({
  clientName,
  clientSheetId,
  sheetRow,
  outgoingItemUuid = null,
  targetDelivery,
}) {
  const sbCtx = await resolveDirectWriteContext_({ spreadsheetId: clientSheetId, clientName });
  if (!isDirectRelationalWriteEnabled(sbCtx, "inputs")) return { handled: false };

  const anchor = await resolveAuthoritativeInputAnchor({
    spreadsheetId: clientSheetId,
    clientName: sbCtx.clientName,
    entityType: "outgoing_item",
    entityUuid: outgoingItemUuid,
    expectedSection: "expense",
    fallbackRowNum: sheetRow,
  });
  const isAnchoredUnpinned = Boolean(anchor?.resolved && anchor.entityUuid && anchor.rowNum == null);
  const rawRowNum = anchor.rowNum ?? sheetRow;
  const rowNum = isAnchoredUnpinned || rawRowNum === null || rawRowNum === undefined || rawRowNum === "" ? NaN : parseInt(rawRowNum, 10);
  if (!isAnchoredUnpinned && (Number.isNaN(rowNum) || rowNum < 126 || rowNum > 224)) {
    throw new Error("Invalid or system-managed expense entry.");
  }

  const isDel = targetDelivery === true || targetDelivery === "100%" || targetDelivery === "delivery";
  const newDelPct = isDel ? "100%" : "0%";

  const supabase = getSupabaseAdmin();
  const [ymLookups, directResp, { schemaReady: fyVisSchemaReady }, { schemaReady: cashSchedSchemaReadyInitial }] = await Promise.all([
    loadClientYmLookups_(sbCtx, supabase),
    anchor?.resolved && anchor.entityUuid && UUID_REGEX.test(anchor.entityUuid)
      ? supabase.from("pulse_outgoing_items").select("*").eq("client_id", sbCtx.clientId).eq("id", anchor.entityUuid).maybeSingle()
      : Promise.resolve({ data: null, error: null }),
    checkOutgoingFyVisibilitySchemaStatus(supabase),
    checkOutgoingsCashScheduleSchemaStatus(supabase),
  ]);
  let cashSchedSchemaReady = cashSchedSchemaReadyInitial;
  if (directResp.error) throw new Error(`Failed loading expense item ${anchor.entityUuid}: ${directResp.error.message}`);
  let existing = directResp.data || null;
  if (!existing && !Number.isNaN(rowNum)) {
    const { data, error: fetchErr } = await supabase
      .from("pulse_outgoing_items")
      .select("*")
      .eq("client_id", sbCtx.clientId)
      .eq("sheet_row_num", rowNum)
      .maybeSingle();
    if (fetchErr) throw new Error(`Failed loading expense row ${rowNum}: ${fetchErr.message}`);
    existing = data;
  }
  if (!existing?.id) return { handled: false };
  if (
    existing.is_system_row === true ||
    isSystemManagedCommissionOutgoingRow(existing) ||
    (existing.sheet_row_num !== null &&
      (Number(existing.sheet_row_num) < 126 || Number(existing.sheet_row_num) > 224))
  ) {
    throw new Error("Invalid or system-managed expense entry.");
  }
  const effRowNum = existing.sheet_row_num != null ? Number(existing.sheet_row_num) : null;
  const effR0 = effRowNum != null ? effRowNum - 1 : 125;

  const rawScalars = existing.raw_scalars && typeof existing.raw_scalars === "object" ? { ...existing.raw_scalars } : {};
  const { customFormulas, cellNotes } = hydrateEntityFormulasAndNotes_(existing, {
    entityType: "outgoing_item",
    ymLookup: ymLookups.Outgoings,
  });
  applyNormalizedCellWrite_(rawScalars, customFormulas, "4", "Outgoings", effR0, 4, newDelPct);

  const split = splitEntityFormulasAndNotes({
    entityType: "outgoing_item",
    record: {
      custom_formulas: customFormulas,
      cell_notes: cellNotes,
      field_formulas: existing.field_formulas,
      field_notes: existing.field_notes,
    },
    tabName: "Outgoings",
    colToYm: ymLookups.Outgoings.colToYm,
  });

  const { error } = await supabase
    .from("pulse_outgoing_items")
    .update({
      delivery_pct: isDel ? 1 : 0,
      raw_scalars: rawScalars,
      custom_formulas: customFormulas,
      cell_notes: cellNotes,
      field_formulas: split.fieldFormulas,
      field_notes: split.fieldNotes,
    })
    .eq("id", existing.id);
  if (error) throw new Error(`Failed updating expense delivery %: ${error.message}`);

  await commitDirectRelationalProjectionToEngine_(sbCtx, ["Outgoings"], {
    skipPrimaryRelationalInputsSync: true,
    deferComparisonRecompute: true,
  });
  return { handled: true, success: true, sheetRow: effRowNum, outgoingItemUuid: existing.id, deliveryPct: newDelPct };
}

export async function saveExpenseAmountDirect({
  clientName,
  clientSheetId,
  sheetRow = undefined,
  outgoingItemUuid = null,
  monthlyAmounts = undefined,
  cellNotes = undefined,
  reconciledColLetters = new Set(),
  reconciledMonths = new Set(),
  confirmFormulaOverride = false,
  isSysAdmin = false,
  thousandsSeparator = null,
  skipCommit = false,
}) {
  const sbCtx = await resolveDirectWriteContext_({ spreadsheetId: clientSheetId, clientName });
  if (!isDirectRelationalWriteEnabled(sbCtx, "inputs")) return { handled: false };

  const anchor = await resolveAuthoritativeInputAnchor({
    spreadsheetId: clientSheetId,
    clientName: sbCtx.clientName,
    entityType: "outgoing_item",
    entityUuid: outgoingItemUuid,
    expectedSection: "expense",
    fallbackRowNum: sheetRow,
  });
  const parsedRowNum = parseInt(anchor.rowNum ?? sheetRow, 10);
  const hasExpUuid = Boolean(anchor?.resolved && anchor.entityUuid && UUID_REGEX.test(anchor.entityUuid));
  if (!hasExpUuid && (Number.isNaN(parsedRowNum) || parsedRowNum < 126 || parsedRowNum > 224)) {
    throw new Error("Invalid or system-managed expense entry.");
  }
  const rowNum = !Number.isNaN(parsedRowNum) ? parsedRowNum : null;
  if (rowNum !== null && (rowNum < 126 || rowNum > 224)) {
    throw new Error("Invalid or system-managed expense entry.");
  }

  let updatedCount = 0;
  let notesCount = 0;

  const supabase = getSupabaseAdmin();
  const [ymLookups, directResp, tkiExp] = await Promise.all([
    loadClientYmLookups_(sbCtx, supabase),
    anchor?.resolved && anchor.entityUuid && UUID_REGEX.test(anchor.entityUuid)
      ? supabase.from("pulse_outgoing_items").select("*").eq("client_id", sbCtx.clientId).eq("id", anchor.entityUuid).maybeSingle()
      : Promise.resolve({ data: null, error: null }),
    thousandsSeparator ? Promise.resolve(null) : loadTenantKeyInfo(sbCtx.clientId, { supabase }).catch(() => null),
  ]);
  const effExpSep =
    thousandsSeparator ||
    tkiExp?.thousands_separator ||
    (String(tkiExp?.currency_symbol || "").trim() === "€" ? "." : null);
  if (directResp.error) throw new Error(`Failed loading expense item ${anchor.entityUuid}: ${directResp.error.message}`);

  const checkReconciledKey = (colOrYm) => {
    const clean = String(colOrYm || "").trim();
    if (!clean) return;
    if (/^\d{4}-\d{2}$/.test(clean) && reconciledMonths instanceof Set && reconciledMonths.has(clean)) {
      throw new Error("Cannot modify expenses for a reconciled month.");
    }
    const cleanLetter = clean.toUpperCase();
    if (/^[A-Z]{1,2}$/.test(cleanLetter) && reconciledColLetters instanceof Set && reconciledColLetters.has(cleanLetter)) {
      throw new Error("Cannot modify expenses for a reconciled month.");
    }
    const colIdx = resolveMonthlyColIdx_(clean, ymLookups.Outgoings.ymToCol);
    if (!Number.isNaN(colIdx)) {
      const letter = colIdxToLetter_(colIdx);
      const ym = ymLookups.Outgoings.colToYm.get(colIdx);
      if (
        (reconciledColLetters instanceof Set && reconciledColLetters.has(letter)) ||
        (ym && reconciledMonths instanceof Set && reconciledMonths.has(ym))
      ) {
        throw new Error("Cannot modify expenses for a reconciled month.");
      }
    }
  };

  if (monthlyAmounts && typeof monthlyAmounts === "object") {
    for (const k of Object.keys(monthlyAmounts)) checkReconciledKey(k);
  }
  if (cellNotes && typeof cellNotes === "object") {
    for (const k of Object.keys(cellNotes)) checkReconciledKey(k);
  }

  let existing = directResp.data || null;
  if (!existing && rowNum !== null) {
    const { data, error: fetchErr } = await supabase
      .from("pulse_outgoing_items")
      .select("*")
      .eq("client_id", sbCtx.clientId)
      .eq("sheet_row_num", rowNum)
      .maybeSingle();
    if (fetchErr) throw new Error(`Failed loading expense row ${rowNum}: ${fetchErr.message}`);
    existing = data;
  }
  if (!existing?.id) return { handled: false };
  if (
    existing.is_system_row === true ||
    isSystemManagedCommissionOutgoingRow(existing) ||
    (existing.sheet_row_num !== null &&
      (Number(existing.sheet_row_num) < 126 || Number(existing.sheet_row_num) > 224))
  ) {
    throw new Error("Invalid or system-managed expense entry.");
  }

  const monthlyMap = resolveSemanticMonthlyColMap_(existing, "monthly_ym_amounts", "monthly_amounts", ymLookups.Outgoings.ymToCol);
  const outOfWinYmAmounts =
    existing.monthly_ym_amounts && typeof existing.monthly_ym_amounts === "object"
      ? { ...existing.monthly_ym_amounts }
      : {};
  const { customFormulas, cellNotes: notesMap } = hydrateEntityFormulasAndNotes_(existing, {
    entityType: "outgoing_item",
    ymLookup: ymLookups.Outgoings,
  });
  const effRow = existing.sheet_row_num != null ? Number(existing.sheet_row_num) : rowNum;
  const r0 = effRow !== null ? effRow - 1 : 125;

  const expEdits = [];
  if (monthlyAmounts && typeof monthlyAmounts === "object") {
    for (const [colOrYm, val] of Object.entries(monthlyAmounts)) {
      const colIdx = resolveMonthlyColIdx_(colOrYm, ymLookups.Outgoings.ymToCol);
      if (Number.isNaN(colIdx) || !OUTGOINGS_MONTHLY_COL_SET.has(colIdx)) continue;
      const rawTrim = String(val ?? "").trim();
      const allowAdminFormula = Boolean(isSysAdmin && rawTrim.startsWith("=") && !DANGEROUS_FORMULA_FN_RE.test(rawTrim));
      const cleanVal = allowAdminFormula ? rawTrim : sanitizeFormulaInput(rawTrim, effExpSep);
      expEdits.push({
        rowNum: effRow ?? existing.sort_order ?? 126,
        colIdx0: colIdx,
        colLetter: colIdxToLetter_(colIdx),
        fieldName: `${existing.name || `Expense row ${effRow ?? existing.id}`} (${ymLookups.Outgoings.colToYm.get(colIdx) || colIdxToLetter_(colIdx)})`,
        existingFormula: customFormulas[String(colIdx)] || "",
        incomingVal: cleanVal,
        existingVal: monthlyMap[String(colIdx)] ?? "",
      });
    }
  }
  const { conflicts: formulaConflicts, overridesToRecord, warningResponse } =
    detectNonJobExternalFormulaConflicts_({
      tabName: "Outgoings",
      edits: expEdits,
      isSysAdmin,
    });
  if (formulaConflicts.length > 0 && !confirmFormulaOverride) {
    return warningResponse;
  }

  const outOfWinFieldFormulas =
    existing.field_formulas && typeof existing.field_formulas === "object" ? { ...existing.field_formulas } : {};
  const outOfWinFieldNotes =
    existing.field_notes && typeof existing.field_notes === "object" ? { ...existing.field_notes } : {};

  if (monthlyAmounts && typeof monthlyAmounts === "object") {
    for (const [colOrYm, val] of Object.entries(monthlyAmounts)) {
      const colIdx = resolveMonthlyColIdx_(colOrYm, ymLookups.Outgoings.ymToCol);
      const rawTrim = String(val ?? "").trim();
      const allowAdminFormula = Boolean(isSysAdmin && rawTrim.startsWith("=") && !DANGEROUS_FORMULA_FN_RE.test(rawTrim));
      const cleanStr = allowAdminFormula ? rawTrim : sanitizeFormulaInput(rawTrim, effExpSep);
      if (Number.isNaN(colIdx) || !OUTGOINGS_MONTHLY_COL_SET.has(colIdx)) {
        const cleanYm = String(colOrYm || "").trim();
        if (/^\d{4}-\d{2}$/.test(cleanYm) && !ymLookups.Outgoings.ymToCol.has(cleanYm)) {
          const tmpObj = {};
          const tmpF = {};
          const res = applyNormalizedCellWrite_(tmpObj, tmpF, cleanYm, "Outgoings", r0, 0, cleanStr, {
            thousandsSeparator: effExpSep,
          });
          if (res.value === "" && !res.formula) delete outOfWinYmAmounts[cleanYm];
          else outOfWinYmAmounts[cleanYm] = res.value;
          if (res.formula) outOfWinFieldFormulas[`ym:${cleanYm}`] = res.formula;
          else delete outOfWinFieldFormulas[`ym:${cleanYm}`];
          updatedCount++;
        }
        continue;
      }
      applyNormalizedCellWrite_(monthlyMap, customFormulas, String(colIdx), "Outgoings", r0, colIdx, cleanStr, {
        thousandsSeparator: effExpSep,
      });
      updatedCount++;
    }
  }

  if (cellNotes && typeof cellNotes === "object") {
    for (const [colOrYm, noteVal] of Object.entries(cellNotes)) {
      const colIdx = resolveMonthlyColIdx_(colOrYm, ymLookups.Outgoings.ymToCol);
      const cleanNote = String(noteVal ?? "");
      if (Number.isNaN(colIdx) || !OUTGOINGS_MONTHLY_COL_SET.has(colIdx)) {
        const cleanYm = String(colOrYm || "").trim();
        if (/^\d{4}-\d{2}$/.test(cleanYm) && !ymLookups.Outgoings.ymToCol.has(cleanYm)) {
          if (cleanNote) outOfWinFieldNotes[`ym:${cleanYm}`] = cleanNote;
          else delete outOfWinFieldNotes[`ym:${cleanYm}`];
          notesCount++;
        }
        continue;
      }
      if (cleanNote) notesMap[String(colIdx)] = cleanNote;
      else delete notesMap[String(colIdx)];
      notesCount++;
    }
  }

  if (updatedCount === 0 && notesCount === 0) {
    return { handled: true, success: true, outgoingItemUuid: existing.id, updated: 0 };
  }

  const split = splitEntityFormulasAndNotes({
    entityType: "outgoing_item",
    record: {
      custom_formulas: customFormulas,
      cell_notes: notesMap,
      field_formulas: outOfWinFieldFormulas,
      field_notes: outOfWinFieldNotes,
    },
    tabName: "Outgoings",
    colToYm: ymLookups.Outgoings.colToYm,
  });

  const { error } = await supabase
    .from("pulse_outgoing_items")
    .update({
      monthly_amounts: monthlyMap,
      monthly_ym_amounts: mergePreservedOutOfWindowYmMap_(outOfWinYmAmounts, convertColMapToYmMap(monthlyMap, ymLookups.Outgoings.colToYm), ymLookups.Outgoings.ymToCol),
      fy_totals: computeOutgoingFyTotals_(monthlyMap, existing?.fy_totals, rowNum),
      custom_formulas: customFormulas,
      cell_notes: notesMap,
      field_formulas: split.fieldFormulas,
      field_notes: split.fieldNotes,
    })
    .eq("id", existing.id);
  if (error) throw new Error(`Failed updating expense amounts: ${error.message}`);

  if (formulaConflicts.length > 0 && confirmFormulaOverride) {
    await recordNonJobFormulaOverrides_(supabase, sbCtx.clientId, "Outgoings", overridesToRecord);
  }

  const expNotesCleared = Boolean(
    notesCount > 0 && Object.values(cellNotes || {}).some((v) => !String(v ?? ""))
  );
  if (!skipCommit) {
    await commitDirectRelationalProjectionToEngine_(sbCtx, ["Outgoings"], {
      notesChangedTabs: notesCount > 0 ? ["Outgoings"] : [],
      allowClearAllNotesTabs: expNotesCleared ? ["Outgoings"] : [],
      skipPrimaryRelationalInputsSync: true,
      deferComparisonRecompute: true,
    });
  }
  return {
    handled: true,
    success: true,
    sheetRow: rowNum,
    outgoingItemUuid: existing.id,
    updated: updatedCount,
    notesChanged: notesCount > 0,
    allowClearAllNotes: expNotesCleared,
  };
}

export async function saveExpenseBatchDirect({
  clientName,
  clientSheetId,
  updates = [],
  cellNotes = [],
  newCategories = [],
  fyStartYm = "",
  reconciledColLetters = new Set(),
  reconciledMonths = new Set(),
  confirmFormulaOverride = false,
  isSysAdmin = false,
}) {
  const sbCtx = await resolveDirectWriteContext_({ spreadsheetId: clientSheetId, clientName });
  if (!isDirectRelationalWriteEnabled(sbCtx, "inputs")) return { handled: false };

  const supabase = getSupabaseAdmin();
  const ymLookups = await loadClientYmLookups_(sbCtx, supabase);

  // Batch-verify all supplied outgoingItemUuid anchors in one query instead of per-cell roundtrips
  const rawUuids = new Set();
  for (const up of updates || []) {
    const u = String(up?.outgoingItemUuid || "").trim();
    if (u) rawUuids.add(u);
  }
  for (const cn of cellNotes || []) {
    const u = String(cn?.outgoingItemUuid || "").trim();
    if (u) rawUuids.add(u);
  }
  const anchorByUuid = new Map();
  if (rawUuids.size > 0) {
    const uniqueUuids = [...rawUuids];
    for (const u of uniqueUuids) {
      if (!UUID_REGEX.test(u)) {
        const err = new Error("Invalid item identifier.");
        err.statusCode = 400;
        throw err;
      }
    }
    const { data: anchorRows, error: anchorErr } = await supabase
      .from("pulse_outgoing_items")
      .select("id, client_id, section, sheet_row_num, is_system_row, name, raw_scalars")
      .eq("client_id", sbCtx.clientId)
      .in("id", uniqueUuids);
    if (anchorErr) {
      throw new Error(`Failed verifying outgoing_item identity: ${anchorErr.message}`);
    }
    for (const rec of anchorRows || []) {
      if (rec.section && rec.section !== "expense") {
        const err = new Error("This item moved sections in another session. Please refresh and try again.");
        err.statusCode = 409;
        throw err;
      }
      const hasRow = rec.sheet_row_num !== null && rec.sheet_row_num !== undefined && rec.sheet_row_num !== "";
      const anchoredRow = hasRow ? Number(rec.sheet_row_num) : null;
      if (rec.is_system_row === true || isSystemManagedCommissionOutgoingRow(rec) || (anchoredRow !== null && (!Number.isInteger(anchoredRow) || anchoredRow < 126 || anchoredRow > 224))) {
        const err = new Error("Invalid or system-managed expense entry.");
        err.statusCode = 400;
        throw err;
      }
      anchorByUuid.set(rec.id, anchoredRow);
    }
    if (anchorByUuid.size !== uniqueUuids.length) {
      const err = new Error("This item was modified or removed in another session. Please refresh and try again.");
      err.statusCode = 409;
      throw err;
    }
  }

  const dedupedValues = new Map();
  for (const up of updates || []) {
    let rowNum = parseInt(up?.sheetRow, 10);
    const cleanUuid = String(up?.outgoingItemUuid || "").trim();
    let isAnchoredUnpinned = false;
    if (cleanUuid && anchorByUuid.has(cleanUuid)) {
      const anchoredRow = anchorByUuid.get(cleanUuid);
      if (anchoredRow === null) {
        rowNum = NaN;
        isAnchoredUnpinned = true;
      } else {
        rowNum = anchoredRow;
      }
    }
    if (!isAnchoredUnpinned && (Number.isNaN(rowNum) || rowNum < 126 || rowNum > 224)) continue;
    const colKey = up?.monthKey || up?.isoMonth || up?.colLetter;
    const cleanColKey = String(colKey || "").trim();
    const colIdx = resolveMonthlyColIdx_(cleanColKey, ymLookups.Outgoings.ymToCol);
    const targetKey = cleanUuid || `row:${rowNum}`;
    if (Number.isNaN(colIdx) || !OUTGOINGS_MONTHLY_COL_SET.has(colIdx)) {
      if (/^\d{4}-\d{2}$/.test(cleanColKey)) {
        if (reconciledMonths instanceof Set && reconciledMonths.has(cleanColKey)) {
          throw new Error("Cannot modify expenses for a reconciled month.");
        }
        dedupedValues.set(`${targetKey}_ym:${cleanColKey}`, {
          rowNum: Number.isNaN(rowNum) ? null : rowNum,
          outgoingItemUuid: cleanUuid || null,
          colIdx: null,
          outOfWindowYm: cleanColKey,
          value: sanitizeFormulaInput(String(up?.value ?? "").trim()),
        });
      }
      continue;
    }
    const cleanLetter = colIdxToLetter_(colIdx);
    const resolvedYm = ymLookups.Outgoings.colToYm.get(colIdx);
    if (
      (reconciledColLetters instanceof Set && reconciledColLetters.has(cleanLetter)) ||
      (resolvedYm && reconciledMonths instanceof Set && reconciledMonths.has(resolvedYm))
    ) {
      throw new Error("Cannot modify expenses for a reconciled month.");
    }
    dedupedValues.set(`${targetKey}_${cleanLetter}`, {
      rowNum: Number.isNaN(rowNum) ? null : rowNum,
      outgoingItemUuid: cleanUuid || null,
      colIdx,
      value: sanitizeFormulaInput(String(up?.value ?? "").trim()),
    });
  }

  const dedupedNotes = new Map();
  for (const cn of cellNotes || []) {
    let rowNum = parseInt(cn?.sheetRow, 10);
    const cleanUuid = String(cn?.outgoingItemUuid || "").trim();
    let isAnchoredUnpinned = false;
    if (cleanUuid && anchorByUuid.has(cleanUuid)) {
      const anchoredRow = anchorByUuid.get(cleanUuid);
      if (anchoredRow === null) {
        rowNum = NaN;
        isAnchoredUnpinned = true;
      } else {
        rowNum = anchoredRow;
      }
    }
    if (!isAnchoredUnpinned && (Number.isNaN(rowNum) || rowNum < 126 || rowNum > 224)) continue;
    const colKey = cn?.monthKey || cn?.isoMonth || cn?.colLetter;
    const cleanColKey = String(colKey || "").trim();
    const colIdx = resolveMonthlyColIdx_(cleanColKey, ymLookups.Outgoings.ymToCol);
    const targetKey = cleanUuid || `row:${rowNum}`;
    if (Number.isNaN(colIdx) || !OUTGOINGS_MONTHLY_COL_SET.has(colIdx)) {
      if (/^\d{4}-\d{2}$/.test(cleanColKey)) {
        if (reconciledMonths instanceof Set && reconciledMonths.has(cleanColKey)) {
          throw new Error("Cannot modify expenses for a reconciled month.");
        }
        dedupedNotes.set(`${targetKey}_ym:${cleanColKey}`, {
          rowNum: Number.isNaN(rowNum) ? null : rowNum,
          outgoingItemUuid: cleanUuid || null,
          colIdx: null,
          outOfWindowYm: cleanColKey,
          note: String(cn?.note ?? ""),
        });
      }
      continue;
    }
    const cleanLetter = colIdxToLetter_(colIdx);
    const resolvedYm = ymLookups.Outgoings.colToYm.get(colIdx);
    if (
      (reconciledColLetters instanceof Set && reconciledColLetters.has(cleanLetter)) ||
      (resolvedYm && reconciledMonths instanceof Set && reconciledMonths.has(resolvedYm))
    ) {
      throw new Error("Cannot modify expenses for a reconciled month.");
    }
    dedupedNotes.set(`${targetKey}_${cleanLetter}`, {
      rowNum: Number.isNaN(rowNum) ? null : rowNum,
      outgoingItemUuid: cleanUuid || null,
      colIdx,
      note: String(cn?.note ?? ""),
    });
  }

  const rawNewCategories = Array.isArray(newCategories) ? newCategories : [];
  const normCategoryName = (name) => String(name || "").trim().toLowerCase().replace(/\s+/g, " ");
  const normalizedNewCatMap = new Map();
  for (const nc of rawNewCategories) {
    const cleanCategory = sanitizeFormulaInput(String(nc?.category || "").trim());
    if (!cleanCategory || cleanCategory.toLowerCase() === "hide" || /^recharged expenses/i.test(cleanCategory)) {
      continue;
    }
    const cleanVat = nc?.vat === "Yes" || nc?.vat === true ? "Yes" : "No";
    const pctNum = parseFloat(String(nc?.deliveryPct ?? "0%").replace(/%/g, "").trim());
    const cleanDelPct = Number.isFinite(pctNum) ? `${Math.max(0, Math.min(100, pctNum))}%` : "0%";
    const isDelivery = Number.isFinite(pctNum) ? pctNum > 0 : cleanDelPct === "100%";

    const rawEntries = [];
    if (Array.isArray(nc?.monthlyEntries)) {
      for (const me of nc.monthlyEntries) {
        rawEntries.push({
          monthKey: me?.monthKey,
          isoMonth: me?.isoMonth,
          colLetter: me?.colLetter,
          value: me?.value,
        });
      }
    } else if (nc?.monthlyAmounts && typeof nc.monthlyAmounts === "object") {
      for (const [k, v] of Object.entries(nc.monthlyAmounts)) {
        const cleanK = String(k || "").trim();
        rawEntries.push({
          monthKey: /^\d{4}-\d{2}$/.test(cleanK) ? cleanK : undefined,
          colLetter: /^[A-Za-z]{1,2}$/.test(cleanK) ? cleanK : undefined,
          value: v,
        });
      }
    }

    const norm = normCategoryName(cleanCategory);
    const catFyStartYm = String(nc?.fyStartYm || fyStartYm || "").trim();
    if (!normalizedNewCatMap.has(norm)) {
      normalizedNewCatMap.set(norm, {
        norm,
        cleanCategory,
        cleanVat,
        cleanDelPct,
        isDelivery,
        fyStartYm: ISO_FY_YM_RE.test(catFyStartYm) && !PROTOTYPE_KEYS.has(catFyStartYm) ? catFyStartYm : "",
        entryMap: new Map(),
      });
    }
    const targetCat = normalizedNewCatMap.get(norm);
    for (const me of rawEntries) {
      const rawYm = String(me?.monthKey || me?.isoMonth || "").trim();
      const rawColLetter = String(me?.colLetter || "").trim().toUpperCase();
      if (rawYm && reconciledMonths instanceof Set && reconciledMonths.has(rawYm)) {
        throw new Error("Cannot modify expenses for a reconciled month.");
      }
      if (rawColLetter && reconciledColLetters instanceof Set && reconciledColLetters.has(rawColLetter)) {
        throw new Error("Cannot modify expenses for a reconciled month.");
      }
      let colIdx = NaN;
      if (rawYm) {
        colIdx = resolveMonthlyColIdx_(rawYm, ymLookups.Outgoings.ymToCol);
      }
      if (Number.isNaN(colIdx) && rawColLetter) {
        colIdx = resolveMonthlyColIdx_(rawColLetter, ymLookups.Outgoings.ymToCol);
      }
      if (Number.isNaN(colIdx) || !OUTGOINGS_MONTHLY_COL_SET.has(colIdx)) continue;
      const cleanLetter = colIdxToLetter_(colIdx);
      const resolvedYm = ymLookups.Outgoings.colToYm.get(colIdx);
      if (
        (reconciledColLetters instanceof Set && reconciledColLetters.has(cleanLetter)) ||
        (resolvedYm && reconciledMonths instanceof Set && reconciledMonths.has(resolvedYm))
      ) {
        throw new Error("Cannot modify expenses for a reconciled month.");
      }
      targetCat.entryMap.set(colIdx, {
        colIdx,
        cleanLetter,
        value: sanitizeFormulaInput(String(me?.value ?? "").trim()),
      });
    }
  }

  const normalizedNewCategories = [...normalizedNewCatMap.values()].map((c) => ({
    ...c,
    monthlyEntries: [...c.entryMap.values()],
  }));

  const bridgeOff = isClientSheetBridgeOff(sbCtx);
  const categoriesToInsert = [];
  const existingMatchesToPin = [];
  let availableSlots = null;
  let { schemaReady: fyVisSchemaReady } = normalizedNewCategories.length > 0
    ? await checkOutgoingFyVisibilitySchemaStatus(supabase)
    : { schemaReady: false };
  if (normalizedNewCategories.length > 0) {
    const { data: existingAllExp, error: scanErr } = await fetchAllPagedRows((from, to) =>
      supabase
        .from("pulse_outgoing_items")
        .select("*")
        .eq("client_id", sbCtx.clientId)
        .or("section.eq.expense,and(sheet_row_num.gte.126,sheet_row_num.lte.224)")
        .order("sheet_row_num", { ascending: true })
        .order("id", { ascending: true })
        .range(from, to)
    );
    if (scanErr) throw new Error(`Failed scanning Outgoings expense rows: ${scanErr.message}`);
    const existingRows126 = (existingAllExp || []).filter(
      (r) => r.sheet_row_num != null && Number(r.sheet_row_num) >= 126 && Number(r.sheet_row_num) <= 224
    );

    const populatedRows = (existingAllExp || []).filter((r) => {
      const rName = String(r.name || "").trim();
      return !r.is_system_row && rName !== "" && rName.toLowerCase() !== "hide";
    });
    const byNormAndDel = new Map();
    const byNorm = new Map();
    for (const r of populatedRows) {
      const rNorm = normCategoryName(r.name);
      const rDelNum = Number(r.delivery_pct);
      const rIsDel = Number.isFinite(rDelNum) ? rDelNum > 0 : false;
      const key = `${rNorm}__${rIsDel ? "1" : "0"}`;
      if (!byNormAndDel.has(key)) byNormAndDel.set(key, r);
      if (!byNorm.has(rNorm)) byNorm.set(rNorm, r);
    }

    for (const catItem of normalizedNewCategories) {
      const exactKey = `${catItem.norm}__${catItem.isDelivery ? "1" : "0"}`;
      const existingMatch = byNormAndDel.get(exactKey) || byNorm.get(catItem.norm) || null;
      if (existingMatch && existingMatch.id) {
        if (catItem.fyStartYm && !isOutgoingPinnedInFy(existingMatch, catItem.fyStartYm)) {
          existingMatchesToPin.push({ existingMatch, fyStartYm: catItem.fyStartYm });
        }
        const matchRowNum =
          existingMatch.sheet_row_num != null && Number.isInteger(Number(existingMatch.sheet_row_num))
            ? Number(existingMatch.sheet_row_num)
            : null;
        const matchTargetKey = existingMatch.id;
        for (const mEntry of catItem.monthlyEntries) {
          const cellKey = `${matchTargetKey}_${mEntry.cleanLetter}`;
          if (!dedupedValues.has(cellKey)) {
            dedupedValues.set(cellKey, {
              rowNum: matchRowNum,
              outgoingItemUuid: existingMatch.id,
              colIdx: mEntry.colIdx,
              value: mEntry.value,
            });
          }
        }
      } else {
        categoriesToInsert.push(catItem);
      }
    }

    if (!bridgeOff && categoriesToInsert.length > 0) {
      availableSlots = findAvailableOutgoingExpenseSlots_(existingRows126 || []);
      if (categoriesToInsert.length > availableSlots.allSlots.length) {
        const err = new Error(
          `Not enough empty expense slots available (need ${categoriesToInsert.length}, ${availableSlots.allSlots.length} available).`
        );
        err.statusCode = 400;
        throw err;
      }
    }
  }

  const valueItems = [...dedupedValues.values()];
  const noteItems = [...dedupedNotes.values()];
  if (valueItems.length === 0 && noteItems.length === 0 && categoriesToInsert.length === 0 && existingMatchesToPin.length === 0) {
    if (rawNewCategories.length === 0) {
      return { handled: true, success: true, savedValuesCount: 0, savedNotesCount: 0 };
    }
    return {
      handled: true,
      success: true,
      savedValuesCount: 0,
      savedNotesCount: 0,
      createdCategoriesCount: 0,
      createdCategories: [],
    };
  }

  const rowNumsNeeded = [
    ...new Set([...valueItems, ...noteItems].map((x) => x.rowNum).filter((n) => Number.isInteger(n) && n > 0)),
  ];
  const uuidsNeeded = [
    ...new Set([...valueItems, ...noteItems].map((x) => x.outgoingItemUuid).filter(Boolean)),
  ];
  const [byRowRes, byIdRes] = await Promise.all([
    rowNumsNeeded.length > 0
      ? supabase
          .from("pulse_outgoing_items")
          .select("*")
          .eq("client_id", sbCtx.clientId)
          .in("sheet_row_num", rowNumsNeeded)
      : Promise.resolve({ data: [], error: null }),
    uuidsNeeded.length > 0
      ? supabase
          .from("pulse_outgoing_items")
          .select("*")
          .eq("client_id", sbCtx.clientId)
          .in("id", uuidsNeeded)
      : Promise.resolve({ data: [], error: null }),
  ]);
  if (byRowRes.error) throw new Error(`Failed loading expense batch rows: ${byRowRes.error.message}`);
  if (byIdRes.error) throw new Error(`Failed loading expense batch UUID rows: ${byIdRes.error.message}`);
  const existingRowsMap = new Map();
  for (const r of [...(byRowRes.data || []), ...(byIdRes.data || [])]) {
    if (r?.id) existingRowsMap.set(r.id, r);
  }
  const existingRows = [...existingRowsMap.values()];

  const byId = new Map((existingRows || []).map((r) => [r.id, r]));
  const byRow = new Map(
    (existingRows || [])
      .filter((r) => r.sheet_row_num != null && Number.isInteger(Number(r.sheet_row_num)))
      .map((r) => [Number(r.sheet_row_num), r])
  );
  const touched = new Map();
  const getMutable = (item) => {
    const ex = (item.outgoingItemUuid && byId.get(item.outgoingItemUuid)) || (item.rowNum != null ? byRow.get(item.rowNum) : null);
    if (!ex) return null;
    if (touched.has(ex.id)) return touched.get(ex.id);
    const { customFormulas: hydratedFormulas, cellNotes: hydratedNotes } = hydrateEntityFormulasAndNotes_(ex, {
      entityType: "outgoing_item",
      ymLookup: ymLookups.Outgoings,
    });
    const state = {
      id: ex.id,
      sheet_row_num: ex.sheet_row_num,
      name: ex.name || "",
      monthly_amounts: resolveSemanticMonthlyColMap_(ex, "monthly_ym_amounts", "monthly_amounts", ymLookups.Outgoings.ymToCol),
      monthly_ym_amounts: ex.monthly_ym_amounts && typeof ex.monthly_ym_amounts === "object" ? { ...ex.monthly_ym_amounts } : {},
      fy_totals: ex.fy_totals && typeof ex.fy_totals === "object" ? { ...ex.fy_totals } : {},
      custom_formulas: hydratedFormulas,
      cell_notes: hydratedNotes,
      field_formulas: ex.field_formulas && typeof ex.field_formulas === "object" ? { ...ex.field_formulas } : {},
      field_notes: ex.field_notes && typeof ex.field_notes === "object" ? { ...ex.field_notes } : {},
    };
    touched.set(ex.id, state);
    return state;
  };

  const batchEdits = [];
  for (const item of valueItems) {
    const st = getMutable(item);
    if (!st) return { handled: false };
    const effRow = st.sheet_row_num != null ? Number(st.sheet_row_num) : 126;
    if (item.outOfWindowYm) {
      batchEdits.push({
        rowNum: effRow,
        colIdx0: -1,
        colLetter: item.outOfWindowYm,
        fieldName: `${st.name || `Expense row ${effRow}`} (${item.outOfWindowYm})`,
        existingFormula: st.field_formulas?.[`ym:${item.outOfWindowYm}`] || "",
        incomingVal: item.value,
        existingVal: st.monthly_ym_amounts?.[item.outOfWindowYm] ?? "",
      });
    } else {
      batchEdits.push({
        rowNum: effRow,
        colIdx0: item.colIdx,
        colLetter: colIdxToLetter_(item.colIdx),
        fieldName: `${st.name || `Expense row ${effRow}`} (${ymLookups.Outgoings.colToYm.get(item.colIdx) || colIdxToLetter_(item.colIdx)})`,
        existingFormula: st.custom_formulas[String(item.colIdx)] || "",
        incomingVal: item.value,
        existingVal: st.monthly_amounts[String(item.colIdx)] ?? "",
      });
    }
  }
  const { conflicts: formulaConflicts, overridesToRecord, warningResponse } =
    detectNonJobExternalFormulaConflicts_({
      tabName: "Outgoings",
      edits: batchEdits,
      isSysAdmin,
    });
  if (formulaConflicts.length > 0 && !confirmFormulaOverride) {
    return warningResponse;
  }

  for (const item of valueItems) {
    const st = getMutable(item);
    if (!st) return { handled: false };
    const effRow = st.sheet_row_num != null ? Number(st.sheet_row_num) : 126;
    if (item.outOfWindowYm) {
      const tempValMap = {};
      const tempFormulaMap = {};
      applyNormalizedCellWrite_(tempValMap, tempFormulaMap, item.outOfWindowYm, "Outgoings", effRow - 1, 6, item.value);
      if (Object.prototype.hasOwnProperty.call(tempValMap, item.outOfWindowYm) && tempValMap[item.outOfWindowYm] !== "") {
        st.monthly_ym_amounts[item.outOfWindowYm] = tempValMap[item.outOfWindowYm];
      } else {
        delete st.monthly_ym_amounts[item.outOfWindowYm];
      }
      if (tempFormulaMap[item.outOfWindowYm]) {
        st.field_formulas[`ym:${item.outOfWindowYm}`] = tempFormulaMap[item.outOfWindowYm];
      } else {
        delete st.field_formulas[`ym:${item.outOfWindowYm}`];
      }
    } else {
      applyNormalizedCellWrite_(
        st.monthly_amounts,
        st.custom_formulas,
        String(item.colIdx),
        "Outgoings",
        effRow - 1,
        item.colIdx,
        item.value
      );
    }
  }
  for (const item of noteItems) {
    const st = getMutable(item);
    if (!st) return { handled: false };
    if (item.outOfWindowYm) {
      if (item.note) st.field_notes[`ym:${item.outOfWindowYm}`] = item.note;
      else delete st.field_notes[`ym:${item.outOfWindowYm}`];
    } else {
      if (item.note) st.cell_notes[String(item.colIdx)] = item.note;
      else delete st.cell_notes[String(item.colIdx)];
    }
  }

  const touchedList = [...touched.values()];
  for (let i = 0; i < touchedList.length; i += 10) {
    const chunk = touchedList.slice(i, i + 10);
    await Promise.all(
      chunk.map(async (st) => {
        const split = splitEntityFormulasAndNotes({
          entityType: "outgoing_item",
          record: {
            custom_formulas: st.custom_formulas,
            cell_notes: st.cell_notes,
            field_formulas: st.field_formulas,
            field_notes: st.field_notes,
          },
          tabName: "Outgoings",
          colToYm: ymLookups.Outgoings.colToYm,
        });
        const { error } = await supabase
          .from("pulse_outgoing_items")
          .update({
            monthly_amounts: st.monthly_amounts,
            monthly_ym_amounts: mergePreservedOutOfWindowYmMap_(
              st.monthly_ym_amounts,
              convertColMapToYmMap(st.monthly_amounts, ymLookups.Outgoings.colToYm),
              ymLookups.Outgoings.ymToCol
            ),
            fy_totals: computeOutgoingFyTotals_(st.monthly_amounts, st.fy_totals, st.sheet_row_num),
            custom_formulas: st.custom_formulas,
            cell_notes: st.cell_notes,
            field_formulas: split.fieldFormulas,
            field_notes: split.fieldNotes,
          })
          .eq("id", st.id);
        if (error) throw new Error(`Failed saving expense batch row: ${error.message}`);
      })
    );
  }

  if (formulaConflicts.length > 0 && confirmFormulaOverride) {
    await recordNonJobFormulaOverrides_(supabase, sbCtx.clientId, "Outgoings", overridesToRecord);
  }

  const createdCategories = [];
  let createdValuesCount = 0;
  if (categoriesToInsert.length > 0) {
    let nextOverflowSort = 227;
    if (bridgeOff) {
      const { data: maxOutSort } = await supabase
        .from("pulse_outgoing_items")
        .select("sort_order")
        .eq("client_id", sbCtx.clientId)
        .eq("section", "expense")
        .order("sort_order", { ascending: false })
        .limit(1)
        .maybeSingle();
      nextOverflowSort = Math.max(227, (Number(maxOutSort?.sort_order) || 226) + 1);
    }

    for (let idx = 0; idx < categoriesToInsert.length; idx++) {
      const catItem = categoriesToInsert[idx];
      const slotInfo = !bridgeOff && availableSlots ? availableSlots.allSlots[idx] : null;
      const effectiveSheetRow = slotInfo ? slotInfo.sheetRow : null;
      const existingSlotRow = slotInfo?.existingRow || null;
      const r0 = effectiveSheetRow !== null ? effectiveSheetRow - 1 : 125;

      const rawScalars = {};
      const customFormulas = {};
      const newCellNotes = {};
      const monthlyAmountsMap = {};
      const initialFyVis = catItem.fyStartYm ? { [catItem.fyStartYm]: "pinned" } : {};
      if (Object.keys(initialFyVis).length > 0) {
        rawScalars._fyVisibility = initialFyVis;
      }

      applyNormalizedCellWrite_(rawScalars, customFormulas, "0", "Outgoings", r0, 0, catItem.cleanCategory);
      applyNormalizedCellWrite_(rawScalars, customFormulas, "1", "Outgoings", r0, 1, catItem.cleanVat);
      applyNormalizedCellWrite_(rawScalars, customFormulas, "4", "Outgoings", r0, 4, catItem.cleanDelPct);

      for (const mEntry of catItem.monthlyEntries) {
        applyNormalizedCellWrite_(
          monthlyAmountsMap,
          customFormulas,
          String(mEntry.colIdx),
          "Outgoings",
          r0,
          mEntry.colIdx,
          mEntry.value
        );
        const numVal = parseNumericOrDefault_(mEntry.value, 0);
        if (Math.abs(numVal) > 0.005 || /^=/.test(String(mEntry.value || "").trim())) {
          createdValuesCount++;
        }
      }

      const split = splitEntityFormulasAndNotes({
        entityType: "outgoing_item",
        record: {
          custom_formulas: customFormulas,
          cell_notes: newCellNotes,
        },
        tabName: "Outgoings",
        colToYm: ymLookups.Outgoings.colToYm,
      });

      const payload = {
        client_id: sbCtx.clientId,
        client_name: sbCtx.clientName,
        section: "expense",
        sort_order: existingSlotRow?.sort_order ?? effectiveSheetRow ?? nextOverflowSort++,
        sheet_row_num: effectiveSheetRow,
        name: String(rawScalars["0"] ?? catItem.cleanCategory).trim(),
        vat_applicable: catItem.cleanVat,
        invoice_timing: "Curr",
        payment_timing: "Curr",
        delivery_pct: parseDeliveryFraction_(rawScalars["4"] ?? catItem.cleanDelPct, 0),
        is_hidden: false,
        is_system_row: false,
        monthly_amounts: monthlyAmountsMap,
        monthly_ym_amounts: convertColMapToYmMap(monthlyAmountsMap, ymLookups.Outgoings.colToYm),
        fy_totals: computeOutgoingFyTotals_(monthlyAmountsMap, {}, effectiveSheetRow),
        raw_scalars: rawScalars,
        ...(fyVisSchemaReady ? { fy_visibility: initialFyVis } : {}),
        custom_formulas: customFormulas,
        cell_notes: newCellNotes,
        field_formulas: split.fieldFormulas,
        field_notes: split.fieldNotes,
      };

      let savedUuid = existingSlotRow?.id || null;
      if (existingSlotRow?.id) {
        const { error: upErr } = await supabase
          .from("pulse_outgoing_items")
          .update(payload)
          .eq("id", existingSlotRow.id)
          .eq("client_id", sbCtx.clientId);
        if (upErr) throw new Error(`Failed updating empty expense slot: ${upErr.message}`);
      } else {
        const { data: inserted, error: insErr } = await supabase
          .from("pulse_outgoing_items")
          .insert(payload)
          .select("id")
          .single();
        if (insErr) throw new Error(`Failed inserting new expense category: ${insErr.message}`);
        savedUuid = inserted?.id || null;
      }

      createdCategories.push({
        category: catItem.cleanCategory,
        sheetRow: effectiveSheetRow,
        outgoingItemUuid: savedUuid,
        vat: catItem.cleanVat,
        deliveryPct: catItem.cleanDelPct,
        fyVisibility: initialFyVis,
      });
    }
  }

  for (const { existingMatch, fyStartYm: pinYm } of existingMatchesToPin) {
    const nextVis = applyFyVisibilityPatch(extractOutgoingFyVisibility(existingMatch), [pinYm], "pinned");
    let patch = buildOutgoingFyVisibilityDbColumns(existingMatch, nextVis, fyVisSchemaReady);
    let pinRes = await supabase
      .from("pulse_outgoing_items")
      .update(patch)
      .eq("client_id", sbCtx.clientId)
      .eq("id", existingMatch.id);
    if (pinRes?.error && fyVisSchemaReady && isMissingOutgoingFyVisibilitySchemaError(pinRes.error)) {
      invalidateOutgoingFyVisibilitySchemaStatusCache();
      fyVisSchemaReady = false;
      patch = buildOutgoingFyVisibilityDbColumns(existingMatch, nextVis, false);
      pinRes = await supabase
        .from("pulse_outgoing_items")
        .update(patch)
        .eq("client_id", sbCtx.clientId)
        .eq("id", existingMatch.id);
    }
    if (pinRes?.error) {
      throw new Error(`Failed pinning existing expense category: ${pinRes.error.message}`);
    }
  }

  await commitDirectRelationalProjectionToEngine_(sbCtx, ["Outgoings"], {
    notesChangedTabs: noteItems.length > 0 ? ["Outgoings"] : [],
    allowClearAllNotesTabs: noteItems.some((n) => !n.note) ? ["Outgoings"] : [],
    skipPrimaryRelationalInputsSync: true,
    deferComparisonRecompute: true,
  });
  if (rawNewCategories.length === 0) {
    return {
      handled: true,
      success: true,
      savedValuesCount: valueItems.length,
      savedNotesCount: noteItems.length,
    };
  }
  return {
    handled: true,
    success: true,
    savedValuesCount: valueItems.length + createdValuesCount,
    savedNotesCount: noteItems.length,
    createdCategoriesCount: createdCategories.length,
    createdCategories,
  };
}

export async function createOutgoingsVendorDirect({
  clientSheetId,
  clientName,
  vendorName,
  vatFlag,
  invTiming,
  payTiming,
  deliveryPct,
  categoryName = "",
  fyStartYm = "",
}) {
  const sbCtx = await resolveDirectWriteContext_({ spreadsheetId: clientSheetId, clientName });
  if (!isDirectRelationalWriteEnabled(sbCtx, "inputs")) return { handled: false };

  const cleanVendorName = String(vendorName || "").trim();
  if (!cleanVendorName) throw Object.assign(new Error("Contractor name cannot be blank"), { statusCode: 400 });
  const cleanCategoryName = String(categoryName || "").trim();
  const cleanFyStartYm = String(fyStartYm || "").trim();
  const hasValidFyStartYm = ISO_FY_YM_RE.test(cleanFyStartYm) && !PROTOTYPE_KEYS.has(cleanFyStartYm);

  const pctNum = parseFloat(String(deliveryPct !== undefined && deliveryPct !== "" ? deliveryPct : "100").replace(/%/g, ""));
  const pctString = `${Number.isFinite(pctNum) ? Math.max(0, Math.min(100, pctNum)) : 100}%`;

  const supabase = getSupabaseAdmin();
  let [{ schemaReady: catSchemaReady }, { schemaReady: fyVisSchemaReady }, { data: contractorsRaw, error: fetchErr }] = await Promise.all([
    checkContractorCategoriesSchemaStatus(supabase),
    checkOutgoingFyVisibilitySchemaStatus(supabase),
    fetchAllPagedRows((from, to) =>
      supabase.from("pulse_outgoing_items").select("*").eq("client_id", sbCtx.clientId).order("id", { ascending: true }).range(from, to)
    ),
  ]);
  if (fetchErr) throw new Error(`Failed loading Outgoings contractors: ${fetchErr.message}`);
  const contractors = (contractorsRaw || []).filter(
    (row) => row?.section === "contractor" || (Number(row?.sheet_row_num) >= 13 && Number(row?.sheet_row_num) <= 110)
  );
  const hasAnyHeaders = contractors.some(
    (row) => row?.row_type === "header" || (!row?.row_type && isContractorHeaderByLegacySignals(row))
  );

  const normVendorName = normalizeOutgoingMatchName(cleanVendorName);
  for (const existing of contractors) {
    const isHdr = existing?.row_type === "header" || (!existing?.row_type && isContractorHeaderByLegacySignals(existing));
    if (isHdr) continue;
    const exName = String(existing.name || "").trim();
    if (!exName || normalizeOutgoingMatchName(exName) !== normVendorName) continue;
    if (hasAnyHeaders || cleanCategoryName) {
      const exCat = String(existing.category_name || "").trim().toLowerCase();
      if (exCat !== cleanCategoryName.toLowerCase()) continue;
    }
    let nextVis = extractOutgoingFyVisibility(existing);
    if (hasValidFyStartYm && !isOutgoingPinnedInFy(existing, cleanFyStartYm)) {
      nextVis = applyFyVisibilityPatch(nextVis, [cleanFyStartYm], "pinned");
      let patch = buildOutgoingFyVisibilityDbColumns(existing, nextVis, fyVisSchemaReady);
      let pinRes = await supabase
        .from("pulse_outgoing_items")
        .update(patch)
        .eq("client_id", sbCtx.clientId)
        .eq("id", existing.id);
      if (pinRes?.error && fyVisSchemaReady && isMissingOutgoingFyVisibilitySchemaError(pinRes.error)) {
        invalidateOutgoingFyVisibilitySchemaStatusCache();
        fyVisSchemaReady = false;
        patch = buildOutgoingFyVisibilityDbColumns(existing, nextVis, false);
        pinRes = await supabase
          .from("pulse_outgoing_items")
          .update(patch)
          .eq("client_id", sbCtx.clientId)
          .eq("id", existing.id);
      }
      if (pinRes?.error) {
        throw new Error(`Failed pinning existing contractor: ${pinRes.error.message}`);
      }
    }
    const rawDel = existing.raw_scalars?.["4"];
    let formattedDelPct = pctString;
    if (rawDel !== undefined && rawDel !== null && String(rawDel).trim() !== "") {
      const s = String(rawDel).trim();
      if (s.endsWith("%")) {
        formattedDelPct = s;
      } else {
        const n = Number(s);
        formattedDelPct = Number.isFinite(n) ? `${Math.round((n <= 1 ? n * 100 : n) * 100) / 100}%` : pctString;
      }
    } else if (typeof existing.delivery_pct === "number" && Number.isFinite(existing.delivery_pct)) {
      formattedDelPct = `${Math.round((existing.delivery_pct <= 1 ? existing.delivery_pct * 100 : existing.delivery_pct) * 100) / 100}%`;
    }
    const resolvedRow = existing.sheet_row_num != null ? Number(existing.sheet_row_num) : null;
    return {
      handled: true,
      alreadyExisted: true,
      sheetRow: resolvedRow,
      outgoingItemUuid: existing.id,
      vendor: {
        sheetRow: resolvedRow,
        outgoingItemUuid: existing.id,
        name: exName,
        vatFlag: String(existing.vat_applicable || vatFlag || "Yes").trim(),
        invTiming: String(existing.invoice_timing || invTiming || "Next").trim(),
        payTiming: String(existing.payment_timing || payTiming || "Next").trim(),
        deliveryPct: formattedDelPct,
        categoryName: String(existing.category_name || "").trim(),
        rowType: "item",
        fyVisibility: nextVis,
        cells: {},
      },
      tenantClient: sbCtx.clientName,
    };
  }

  let newRow = null;
  let overflowContractorSortOrder = null;
  let resolvedCategoryName = "";
  let reorderedOnSheet = false;

  if (catSchemaReady && (hasAnyHeaders || cleanCategoryName)) {
    const plan = planOutgoingsContractorCategoryLayout_({
      existingRows: contractors,
      operation: { type: "add_contractor", categoryName: cleanCategoryName },
    });
    newRow = plan.targetRow;
    overflowContractorSortOrder = plan.sortOrder;
    resolvedCategoryName = plan.resolvedCategoryName;
    reorderedOnSheet = Boolean(plan.reordered);
    if (plan.rowMoves.length > 0 || plan.itemUpdates.length > 0 || plan.obsoleteEmptyRowIds.length > 0) {
      await applyContractorCategoryLayoutUpdates_({
        supabase,
        sbCtx,
        rowMoves: plan.rowMoves,
        itemUpdates: plan.itemUpdates,
        obsoleteEmptyRowIds: plan.obsoleteEmptyRowIds,
        reordered: plan.reordered,
      });
    }
  } else {
    const softContractorRow = await tryAllocateTemplateSheetRow(sbCtx, "outgoings", 13, 110);
    newRow = softContractorRow;
    overflowContractorSortOrder = newRow;
    if (overflowContractorSortOrder === null) {
      const { data: maxContrSort } = await supabase
        .from("pulse_outgoing_items")
        .select("sort_order")
        .eq("client_id", sbCtx.clientId)
        .eq("section", "contractor")
        .order("sort_order", { ascending: false })
        .limit(1)
        .maybeSingle();
      overflowContractorSortOrder = Math.max(111, (Number(maxContrSort?.sort_order) || 110) + 1);
    }
  }

  const initialFyVis = hasValidFyStartYm ? { [cleanFyStartYm]: "pinned" } : {};
  const rawScalars = {};
  if (Object.keys(initialFyVis).length > 0) {
    rawScalars._fyVisibility = initialFyVis;
  }
  const customFormulas = {};
  const r0 = newRow !== null ? newRow - 1 : 12;
  applyNormalizedCellWrite_(rawScalars, customFormulas, "0", "Outgoings", r0, 0, sanitizeFormulaInput(cleanVendorName));
  applyNormalizedCellWrite_(rawScalars, customFormulas, "1", "Outgoings", r0, 1, sanitizeFormulaInput(String(vatFlag || "Yes")));
  applyNormalizedCellWrite_(rawScalars, customFormulas, "2", "Outgoings", r0, 2, sanitizeFormulaInput(String(invTiming || "Next")));
  applyNormalizedCellWrite_(rawScalars, customFormulas, "3", "Outgoings", r0, 3, sanitizeFormulaInput(String(payTiming || "Next")));
  applyNormalizedCellWrite_(rawScalars, customFormulas, "4", "Outgoings", r0, 4, pctString);

  const payload = {
    client_id: sbCtx.clientId,
    client_name: sbCtx.clientName,
    section: "contractor",
    ...(catSchemaReady ? { row_type: "item", category_name: resolvedCategoryName } : {}),
    sort_order: overflowContractorSortOrder,
    sheet_row_num: newRow,
    name: cleanVendorName,
    vat_applicable: String(rawScalars["1"] ?? vatFlag ?? "Yes").trim() || "Yes",
    invoice_timing: String(rawScalars["2"] ?? invTiming ?? "Next").trim() || "Next",
    payment_timing: String(rawScalars["3"] ?? payTiming ?? "Next").trim() || "Next",
    delivery_pct: parseDeliveryFraction_(rawScalars["4"] ?? pctString, 1),
    is_hidden: cleanVendorName.toLowerCase() === "hide",
    is_system_row: false,
    monthly_amounts: {},
    monthly_ym_amounts: {},
    fy_totals: {},
    raw_scalars: rawScalars,
    ...(fyVisSchemaReady ? { fy_visibility: initialFyVis } : {}),
    custom_formulas: customFormulas,
    cell_notes: {},
    field_formulas: {},
    field_notes: {},
  };

  const { data: inserted, error: insErr } = await supabase.from("pulse_outgoing_items").insert(payload).select("id").single();
  if (insErr) throw new Error(`Failed inserting contractor: ${insErr.message}`);
  const savedUuid = inserted?.id || null;

  await commitDirectRelationalProjectionToEngine_(
    sbCtx,
    reorderedOnSheet ? ["Outgoings", "OutgNotes"] : ["Outgoings"],
    { skipPrimaryRelationalInputsSync: true, deferComparisonRecompute: true }
  );
  return {
    handled: true,
    alreadyExisted: false,
    sheetRow: newRow,
    outgoingItemUuid: savedUuid,
    tenantClient: sbCtx.clientName,
    vendor: {
      sheetRow: newRow,
      outgoingItemUuid: savedUuid,
      name: cleanVendorName,
      vatFlag: vatFlag || "Yes",
      invTiming: invTiming || "Next",
      payTiming: payTiming || "Next",
      deliveryPct: pctString,
      categoryName: resolvedCategoryName,
      rowType: "item",
      fyVisibility: initialFyVis,
      cells: {},
    },
  };
}

export async function updateOutgoingsVendorDirect({
  clientSheetId,
  clientName,
  sheetRow,
  outgoingItemUuid = null,
  vendorName,
  vatFlag,
  invTiming,
  payTiming,
  deliveryPct,
  categoryName = undefined,
}) {
  const sbCtx = await resolveDirectWriteContext_({ spreadsheetId: clientSheetId, clientName });
  if (!isDirectRelationalWriteEnabled(sbCtx, "inputs")) return { handled: false };

  let rowNum = parseInt(sheetRow, 10);
  let resolvedUuid = outgoingItemUuid || null;
  let isAnchoredUnpinned = false;
  if (outgoingItemUuid) {
    const anchor = await resolveAuthoritativeInputAnchor({
      spreadsheetId: clientSheetId,
      clientName: sbCtx.clientName,
      entityType: "outgoing_item",
      entityUuid: outgoingItemUuid,
      expectedSection: "contractor",
      fallbackRowNum: rowNum,
    });
    if (anchor.entityUuid) resolvedUuid = anchor.entityUuid;
    if (anchor.resolved) {
      if (anchor.rowNum === null) {
        rowNum = NaN;
        isAnchoredUnpinned = true;
      } else {
        rowNum = anchor.rowNum;
      }
    }
  }
  if (!isAnchoredUnpinned && (Number.isNaN(rowNum) || rowNum < 13 || rowNum > 110)) {
    throw Object.assign(new Error("Invalid row for Outgoings contractor"), { statusCode: 400 });
  }

  const cleanVendorName = String(vendorName || "").trim();
  if (!cleanVendorName) {
    throw Object.assign(new Error("Contractor name cannot be blank"), { statusCode: 400 });
  }

  const pctNum = parseFloat(String(deliveryPct !== undefined && deliveryPct !== "" ? deliveryPct : "100").replace(/%/g, ""));
  const pctString = `${Number.isFinite(pctNum) ? Math.max(0, Math.min(100, pctNum)) : 100}%`;
  const cleanVat = String(vatFlag || "Yes").trim().toLowerCase().startsWith("n") ? "No" : "Yes";
  const cleanInvTiming = String(invTiming || "Next").trim().toLowerCase().startsWith("cur") ? "Curr" : "Next";
  const cleanPayTiming = String(payTiming || "Next").trim().toLowerCase().startsWith("cur") ? "Curr" : "Next";

  const supabase = getSupabaseAdmin();
  const [{ schemaReady: catSchemaReady }, ymLookups, directResp] = await Promise.all([
    checkContractorCategoriesSchemaStatus(supabase),
    loadClientYmLookups_(sbCtx, supabase),
    resolvedUuid && UUID_REGEX.test(resolvedUuid)
      ? supabase.from("pulse_outgoing_items").select("*").eq("client_id", sbCtx.clientId).eq("id", resolvedUuid).maybeSingle()
      : Promise.resolve({ data: null, error: null }),
  ]);
  if (directResp.error) throw new Error(`Failed loading contractor ${resolvedUuid}: ${directResp.error.message}`);
  let existing = directResp.data || null;
  if (!existing && !Number.isNaN(rowNum)) {
    const { data, error: fetchErr } = await supabase
      .from("pulse_outgoing_items")
      .select("*")
      .eq("client_id", sbCtx.clientId)
      .eq("sheet_row_num", rowNum)
      .maybeSingle();
    if (fetchErr) throw new Error(`Failed loading contractor row ${rowNum}: ${fetchErr.message}`);
    existing = data;
  }
  if (
    existing &&
    (existing.row_type === "header" || (!existing.row_type && isContractorHeaderByLegacySignals(existing)))
  ) {
    throw Object.assign(new Error("Category headers must be managed via category settings"), { statusCode: 400 });
  }

  let effSheetRowNum = existing?.id
    ? (existing.sheet_row_num != null ? Number(existing.sheet_row_num) : null)
    : (Number.isNaN(rowNum) ? null : rowNum);
  if (effSheetRowNum !== null && (effSheetRowNum < 13 || effSheetRowNum > 110)) {
    throw Object.assign(new Error("Invalid row for Outgoings contractor"), { statusCode: 400 });
  }

  let effSortOrder = existing?.sort_order ?? effSheetRowNum ?? 110;
  let finalCategoryName = catSchemaReady ? String(existing?.category_name || "").trim() : "";
  let reorderedOnSheet = false;

  if (catSchemaReady && categoryName !== undefined && existing?.id) {
    const requestedCat = String(categoryName || "").trim();
    if (requestedCat.toLowerCase() !== finalCategoryName.toLowerCase()) {
      const { data: allContractorRows, error: allErr } = await fetchAllPagedRows((from, to) =>
        supabase
          .from("pulse_outgoing_items")
          .select("*")
          .eq("client_id", sbCtx.clientId)
          .eq("section", "contractor")
          .order("sort_order", { ascending: true })
          .order("id", { ascending: true })
          .range(from, to)
      );
      if (allErr) throw new Error(`Failed loading contractor rows for category move: ${allErr.message}`);

      const plan = planOutgoingsContractorCategoryLayout_({
        existingRows: allContractorRows || [],
        operation: {
          type: "move_contractor_category",
          itemId: existing.id,
          targetCategoryName: requestedCat,
        },
      });
      finalCategoryName = plan.resolvedCategoryName;
      reorderedOnSheet = Boolean(plan.reordered);
      if (plan.rowMoves.length > 0 || plan.itemUpdates.length > 0 || plan.obsoleteEmptyRowIds.length > 0) {
        await applyContractorCategoryLayoutUpdates_({
          supabase,
          sbCtx,
          rowMoves: plan.rowMoves,
          itemUpdates: plan.itemUpdates,
          obsoleteEmptyRowIds: plan.obsoleteEmptyRowIds,
          reordered: plan.reordered,
        });
      }
      const selfUpd = (plan.itemUpdates || []).find((u) => String(u.id) === String(existing.id));
      if (selfUpd?.patch) {
        if (Object.prototype.hasOwnProperty.call(selfUpd.patch, "sheet_row_num")) {
          effSheetRowNum = /** @type {any} */ (selfUpd.patch).sheet_row_num;
        }
        if (Object.prototype.hasOwnProperty.call(selfUpd.patch, "sort_order")) {
          effSortOrder = /** @type {any} */ (selfUpd.patch).sort_order;
        }
      }
    }
  }

  const rawScalars = existing?.raw_scalars && typeof existing.raw_scalars === "object" ? { ...existing.raw_scalars } : {};
  const { customFormulas, cellNotes } = hydrateEntityFormulasAndNotes_(existing || {}, {
    entityType: "outgoing_item",
    ymLookup: ymLookups.Outgoings,
  });
  const r0 = effSheetRowNum !== null ? effSheetRowNum - 1 : 12;

  applyNormalizedCellWrite_(rawScalars, customFormulas, "0", "Outgoings", r0, 0, sanitizeFormulaInput(cleanVendorName));
  applyNormalizedCellWrite_(rawScalars, customFormulas, "1", "Outgoings", r0, 1, sanitizeFormulaInput(cleanVat));
  applyNormalizedCellWrite_(rawScalars, customFormulas, "2", "Outgoings", r0, 2, sanitizeFormulaInput(cleanInvTiming));
  applyNormalizedCellWrite_(rawScalars, customFormulas, "3", "Outgoings", r0, 3, sanitizeFormulaInput(cleanPayTiming));
  applyNormalizedCellWrite_(rawScalars, customFormulas, "4", "Outgoings", r0, 4, pctString);

  const split = splitEntityFormulasAndNotes({
    entityType: "outgoing_item",
    record: {
      custom_formulas: customFormulas,
      cell_notes: cellNotes,
      field_formulas: existing?.field_formulas,
      field_notes: existing?.field_notes,
    },
    tabName: "Outgoings",
    colToYm: ymLookups.Outgoings.colToYm,
  });

  const existingYmMap =
    existing?.monthly_ym_amounts && Object.keys(existing.monthly_ym_amounts).length > 0
      ? existing.monthly_ym_amounts
      : convertColMapToYmMap(existing?.monthly_amounts || {}, ymLookups.Outgoings.colToYm);

  const payload = {
    client_id: sbCtx.clientId,
    client_name: sbCtx.clientName,
    section: "contractor",
    ...(catSchemaReady ? { row_type: "item", category_name: finalCategoryName } : {}),
    sort_order: effSortOrder,
    sheet_row_num: effSheetRowNum,
    name: cleanVendorName,
    vat_applicable: cleanVat,
    invoice_timing: cleanInvTiming,
    payment_timing: cleanPayTiming,
    delivery_pct: parseDeliveryFraction_(rawScalars["4"] ?? pctString, 1),
    is_hidden: cleanVendorName.toLowerCase() === "hide",
    is_system_row: false,
    monthly_amounts: existing?.monthly_amounts || {},
    monthly_ym_amounts: existingYmMap,
    fy_totals: existing?.fy_totals || {},
    raw_scalars: rawScalars,
    custom_formulas: customFormulas,
    cell_notes: cellNotes,
    field_formulas: split.fieldFormulas,
    field_notes: split.fieldNotes,
  };

  let savedUuid = existing?.id || null;
  if (existing?.id) {
    const { error } = await supabase.from("pulse_outgoing_items").update(payload).eq("id", existing.id);
    if (error) throw new Error(`Failed updating contractor: ${error.message}`);
  } else {
    const { data: inserted, error } = await supabase.from("pulse_outgoing_items").insert(payload).select("id").single();
    if (error) throw new Error(`Failed inserting contractor: ${error.message}`);
    savedUuid = inserted?.id || null;
  }

  await commitDirectRelationalProjectionToEngine_(
    sbCtx,
    reorderedOnSheet ? ["Outgoings", "OutgNotes"] : ["Outgoings"],
    { skipPrimaryRelationalInputsSync: true, deferComparisonRecompute: true }
  );
  return {
    handled: true,
    sheetRow: effSheetRowNum,
    outgoingItemUuid: savedUuid,
    tenantClient: sbCtx.clientName,
    vendor: {
      sheetRow: effSheetRowNum,
      outgoingItemUuid: savedUuid,
      name: cleanVendorName,
      vatFlag: cleanVat,
      invTiming: cleanInvTiming,
      payTiming: cleanPayTiming,
      deliveryPct: pctString,
      categoryName: finalCategoryName,
      rowType: "item",
    },
  };
}

const _makingUpCosMutexByClient = new Map();

function withMakingUpCosLock_(clientId, fn) {
  const key = String(clientId || "").trim() || "_default";
  const prev = _makingUpCosMutexByClient.get(key) || Promise.resolve();
  const next = prev.then(fn, fn);
  const cleanup = next.finally(() => {
    if (_makingUpCosMutexByClient.get(key) === cleanup) {
      _makingUpCosMutexByClient.delete(key);
    }
  });
  _makingUpCosMutexByClient.set(key, cleanup);
  return next;
}

function stripUnpaidPlaceholderNote_(note) {
  const s = String(note || "");
  if (!s || !s.includes("{App ID:")) return { stripped: false, value: s };
  const firstDataIdx = s.indexOf("{App ID:");
  const rawBlocks = s
    .slice(firstDataIdx)
    .split(/(?=\{App ID:)/)
    .map((b) => b.trim())
    .filter(Boolean);
  if (rawBlocks.length === 0) return { stripped: false, value: s };

  const allUnpaidPlaceholders = rawBlocks.every((raw) => {
    const appId = (raw.match(/\{App ID:\s*([^}]*)\}/i) || [])[1] || "";
    const desc = (raw.match(/\{Description:\s*([^}]*)\}/i) || [])[1] || "";
    const status = (raw.match(/\{Status:\s*([^}]*)\}/i) || [])[1] || "";
    const stLower = String(status).trim().toLowerCase();
    if (stLower === "paid" || stLower.includes("part-paid (paid)")) return false;
    return isPlaceholderExpense(appId.trim(), desc.trim(), status.trim());
  });
  if (!allUnpaidPlaceholders) return { stripped: false, value: s };

  const prefix = firstDataIdx > 0 ? s.slice(0, firstDataIdx).trim() : "";
  return { stripped: true, value: prefix };
}

function stripZeroedMakingUpCosPlaceholderNotes_(row111Existing, targetColIndices = null, ymLookup = null) {
  if (!row111Existing) return { changed: false, cellNotes: {}, fieldNotes: {} };
  const { cellNotes } = hydrateEntityFormulasAndNotes_(row111Existing, {
    entityType: "outgoing_item",
    ymLookup,
  });
  const cols =
    targetColIndices === null
      ? Object.keys(cellNotes)
      : [...new Set((Array.isArray(targetColIndices) ? targetColIndices : [targetColIndices]).map((c) => String(c)))];

  let changed = false;
  for (const colKey of cols) {
    const res = stripUnpaidPlaceholderNote_(cellNotes[colKey]);
    if (!res.stripped) continue;
    if (res.value) {
      cellNotes[colKey] = res.value;
    } else {
      delete cellNotes[colKey];
    }
    changed = true;
  }

  let fieldNotesForSplit = row111Existing.field_notes || {};
  if (targetColIndices === null && fieldNotesForSplit && typeof fieldNotesForSplit === "object") {
    const nextFieldNotes = { ...fieldNotesForSplit };
    for (const [fk, fv] of Object.entries(nextFieldNotes)) {
      if (!fk.startsWith("ym:")) continue;
      const res = stripUnpaidPlaceholderNote_(fv);
      if (!res.stripped) continue;
      if (res.value) {
        nextFieldNotes[fk] = res.value;
      } else {
        delete nextFieldNotes[fk];
      }
      changed = true;
    }
    fieldNotesForSplit = nextFieldNotes;
  }

  if (!changed) {
    return { changed: false, cellNotes, fieldNotes: row111Existing.field_notes || {} };
  }
  const split = splitEntityFormulasAndNotes({
    entityType: "outgoing_item",
    record: {
      custom_formulas: row111Existing.custom_formulas || {},
      cell_notes: cellNotes,
      field_formulas: row111Existing.field_formulas || {},
      field_notes: fieldNotesForSplit,
    },
    tabName: "Outgoings",
    colToYm: ymLookup?.colToYm,
  });
  return {
    changed: true,
    cellNotes: split.sheetCellNotes,
    fieldNotes: split.fieldNotes,
  };
}

export async function setMakingUpCosZeroDirect({
  clientSheetId,
  clientName,
  colLetter,
  monthKey = null,
  zero,
  updates = null,
}) {
  const sbCtx = await resolveDirectWriteContext_({ spreadsheetId: clientSheetId, clientName });
  if (!isDirectRelationalWriteEnabled(sbCtx, "inputs")) return { handled: false };

  const supabase = getSupabaseAdmin();
  const ymLookups = await loadClientYmLookups_(sbCtx, supabase);

  const rawUpdates =
    Array.isArray(updates) && updates.length > 0
      ? updates
      : [{ colLetter, monthKey, zero }];

  const resolvedUpdates = rawUpdates.map((u) => {
    const colIdx = resolveMonthlyColIdx_(u?.monthKey || u?.colLetter, ymLookups.Outgoings.ymToCol);
    if (Number.isNaN(colIdx) || !OUTGOINGS_MONTHLY_COL_SET.has(colIdx)) {
      throw Object.assign(new Error("Invalid Outgoings monthly column"), { statusCode: 400 });
    }
    return {
      colIdx,
      cleanColLetter: colIdxToLetter_(colIdx),
      monthKey: u?.monthKey || ymLookups.Outgoings.colToYm.get(colIdx) || null,
      zero: Boolean(u?.zero),
    };
  });

  let row111NotesChanged = false;
  await withMakingUpCosLock_(sbCtx.clientId, async () => {
    const { data: existing, error: fetchErr } = await supabase
      .from("pulse_outgoing_items")
      .select("*")
      .eq("client_id", sbCtx.clientId)
      .eq("sheet_row_num", 112)
      .maybeSingle();
    if (fetchErr) throw new Error(`Failed loading Making up CoS row 112: ${fetchErr.message}`);

    const monthlyMap = resolveSemanticMonthlyColMap_(existing, "monthly_ym_amounts", "monthly_amounts", ymLookups.Outgoings.ymToCol);
    const { customFormulas, cellNotes } = hydrateEntityFormulasAndNotes_(existing || {}, {
      entityType: "outgoing_item",
      ymLookup: ymLookups.Outgoings,
    });
    for (const u of resolvedUpdates) {
      const writeValue = u.zero ? "Zero" : "";
      applyNormalizedCellWrite_(monthlyMap, customFormulas, String(u.colIdx), "Outgoings", 111, u.colIdx, writeValue);
    }

    const split = splitEntityFormulasAndNotes({
      entityType: "outgoing_item",
      record: {
        custom_formulas: customFormulas,
        cell_notes: cellNotes,
        field_formulas: existing?.field_formulas,
        field_notes: existing?.field_notes,
      },
      tabName: "Outgoings",
      colToYm: ymLookups.Outgoings.colToYm,
    });

    const payload = {
      client_id: sbCtx.clientId,
      client_name: sbCtx.clientName,
      section: "making_up_cos",
      sort_order: existing?.sort_order ?? 112,
      sheet_row_num: 112,
      name: existing?.name !== undefined ? existing.name : String(existing?.raw_scalars?.["0"] ?? ""),
      vat_applicable: existing?.vat_applicable || "No",
      invoice_timing: existing?.invoice_timing || "Curr",
      payment_timing: existing?.payment_timing || "Curr",
      delivery_pct: existing?.delivery_pct ?? 0,
      is_hidden: false,
      is_system_row: false,
      monthly_amounts: monthlyMap,
      monthly_ym_amounts: mergePreservedOutOfWindowYmMap_(existing?.monthly_ym_amounts, convertColMapToYmMap(monthlyMap, ymLookups.Outgoings.colToYm), ymLookups.Outgoings.ymToCol),
      fy_totals: existing?.fy_totals || {},
      raw_scalars: existing?.raw_scalars || {},
      custom_formulas: customFormulas,
      cell_notes: cellNotes,
      field_formulas: split.fieldFormulas,
      field_notes: split.fieldNotes,
    };

    if (existing?.id) {
      const { error } = await supabase.from("pulse_outgoing_items").update(payload).eq("id", existing.id);
      if (error) throw new Error(`Failed updating Making up CoS row 112: ${error.message}`);
    } else {
      const { error } = await supabase.from("pulse_outgoing_items").insert(payload);
      if (error) throw new Error(`Failed inserting Making up CoS row 112: ${error.message}`);
    }

    const zeroedCols = resolvedUpdates.filter((u) => u.zero).map((u) => u.colIdx);
    if (zeroedCols.length > 0) {
      const { data: row111Existing } = await supabase
        .from("pulse_outgoing_items")
        .select("id, sheet_row_num, custom_formulas, cell_notes, field_formulas, field_notes")
        .eq("client_id", sbCtx.clientId)
        .eq("sheet_row_num", 111)
        .maybeSingle();
      if (row111Existing?.id) {
        const cleaned = stripZeroedMakingUpCosPlaceholderNotes_(row111Existing, zeroedCols, ymLookups.Outgoings);
        if (cleaned.changed) {
          row111NotesChanged = true;
          const { error: r111Err } = await supabase
            .from("pulse_outgoing_items")
            .update({
              cell_notes: cleaned.cellNotes,
              field_notes: cleaned.fieldNotes,
            })
            .eq("id", row111Existing.id);
          if (r111Err) throw new Error(`Failed clearing Making up CoS row 111 notes: ${r111Err.message}`);
        }
      }
    }

    await markClientRelationalInputsDirty(sbCtx.clientId);
  });

  const commitRes = await commitDirectRelationalProjectionToEngine_(sbCtx, ["Outgoings"], {
    skipPrimaryRelationalInputsSync: true,
    deferComparisonRecompute: true,
    ...(row111NotesChanged ? { notesChangedTabs: ["Outgoings"] } : {}),
  });

  // Read recalculated Row 111 across all affected columns cleanly
  let m111 = {};
  let bpValues = null;
  if (!commitRes?.grids?.Outgoings?.values) {
    if (resolveStage2WriteMode_(sbCtx) === "pure_entity") {
      try {
        const { data: row111Rec } = await supabase
          .from("pulse_outgoing_items")
          .select("monthly_amounts, monthly_ym_amounts")
          .eq("client_id", sbCtx.clientId)
          .eq("sheet_row_num", 111)
          .maybeSingle();
        m111 = resolveSemanticMonthlyColMap_(row111Rec, "monthly_ym_amounts", "monthly_amounts", ymLookups.Outgoings.ymToCol);
      } catch { }
    } else {
      try {
        const { data: bp } = await getLiveClientTabGrid_(sbCtx, "Outgoings");
        bpValues = bp?.values_grid || null;
      } catch { }
    }
  }

  const cells = {};
  let lastCell = {
    colLetter: resolvedUpdates[0].cleanColLetter,
    monthKey: resolvedUpdates[0].monthKey,
    isZero: resolvedUpdates[0].zero,
    overrideValue: resolvedUpdates[0].zero ? "Zero" : "",
    amount: 0,
    formatted: "£0",
  };
  for (const u of resolvedUpdates) {
    let raw111 = commitRes?.grids?.Outgoings?.values?.[110]?.[u.colIdx];
    if (raw111 === undefined) {
      raw111 = bpValues ? bpValues?.[110]?.[u.colIdx] : (m111[String(u.colIdx)] ?? 0);
    }
    const recalculatedAmount = parseNumericOrDefault_(raw111, 0);
    const recalculatedFormatted =
      formatCellForDisplay("client", "Outgoings", 110, u.colIdx, raw111) ||
      (recalculatedAmount ? `£${Math.round(recalculatedAmount).toLocaleString("en-GB")}` : "£0");
    const cellEntry = {
      colLetter: u.cleanColLetter,
      monthKey: u.monthKey,
      isZero: u.zero,
      overrideValue: u.zero ? "Zero" : "",
      amount: recalculatedAmount,
      formatted: recalculatedFormatted,
    };
    cells[u.cleanColLetter] = cellEntry;
    lastCell = cellEntry;
  }

  return {
    handled: true,
    clientName: sbCtx.clientName,
    colLetter: lastCell.colLetter,
    monthKey: lastCell.monthKey,
    isZero: lastCell.isZero,
    overrideValue: lastCell.overrideValue,
    amount: lastCell.amount,
    formatted: lastCell.formatted,
    cells,
  };
}

export async function setMakingUpCosTargetDirect({
  clientSheetId,
  clientName,
  targetPct,
}) {
  const sbCtx = await resolveDirectWriteContext_({ spreadsheetId: clientSheetId, clientName });
  if (!isDirectRelationalWriteEnabled(sbCtx, "inputs")) return { handled: false };

  const rawPctNum = parseFloat(String(targetPct ?? "").replace(/[^0-9.-]/g, ""));
  const pctAs100 = Number.isFinite(rawPctNum)
    ? (!String(targetPct ?? "").includes("%") && rawPctNum > 0 && rawPctNum < 1 ? rawPctNum * 100 : rawPctNum)
    : 0;
  const cleanNum = Math.round(Math.min(100, Math.max(0, pctAs100)) * 1000) / 1000;
  const formattedPct = `${cleanNum}%`;

  const supabase = getSupabaseAdmin();
  /** @type {any} */
  let ymLookups = null;
  let row111NotesChanged = false;
  await withMakingUpCosLock_(sbCtx.clientId, async () => {
    const [loadedLookups, { data: existing, error: fetchErr }] = await Promise.all([
      loadClientYmLookups_(sbCtx, supabase),
      supabase
        .from("pulse_outgoing_items")
        .select("*")
        .eq("client_id", sbCtx.clientId)
        .eq("sheet_row_num", 112)
        .maybeSingle(),
    ]);
    ymLookups = loadedLookups;
    if (fetchErr) throw new Error(`Failed loading Making up CoS row 112: ${fetchErr.message}`);

    const rawScalars = existing?.raw_scalars && typeof existing.raw_scalars === "object" ? { ...existing.raw_scalars } : {};
    const { customFormulas, cellNotes } = hydrateEntityFormulasAndNotes_(existing || {}, {
      entityType: "outgoing_item",
      ymLookup: ymLookups.Outgoings,
    });
    applyNormalizedCellWrite_(rawScalars, customFormulas, "0", "Outgoings", 111, 0, formattedPct);

    const split = splitEntityFormulasAndNotes({
      entityType: "outgoing_item",
      record: {
        custom_formulas: customFormulas,
        cell_notes: cellNotes,
        field_formulas: existing?.field_formulas,
        field_notes: existing?.field_notes,
      },
      tabName: "Outgoings",
      colToYm: ymLookups.Outgoings.colToYm,
    });

    const existingYmMap =
      existing?.monthly_ym_amounts && Object.keys(existing.monthly_ym_amounts).length > 0
        ? existing.monthly_ym_amounts
        : convertColMapToYmMap(existing?.monthly_amounts || {}, ymLookups.Outgoings.colToYm);

    const payload = {
      client_id: sbCtx.clientId,
      client_name: sbCtx.clientName,
      section: "making_up_cos",
      sort_order: existing?.sort_order ?? 112,
      sheet_row_num: 112,
      name: formattedPct,
      vat_applicable: existing?.vat_applicable || "No",
      invoice_timing: existing?.invoice_timing || "Curr",
      payment_timing: existing?.payment_timing || "Curr",
      delivery_pct: existing?.delivery_pct ?? 0,
      is_hidden: false,
      is_system_row: false,
      monthly_amounts: existing?.monthly_amounts || {},
      monthly_ym_amounts: existingYmMap,
      fy_totals: existing?.fy_totals || {},
      raw_scalars: rawScalars,
      custom_formulas: customFormulas,
      cell_notes: cellNotes,
      field_formulas: split.fieldFormulas,
      field_notes: split.fieldNotes,
    };

    if (existing?.id) {
      const { error } = await supabase.from("pulse_outgoing_items").update(payload).eq("id", existing.id);
      if (error) throw new Error(`Failed updating Making up CoS target: ${error.message}`);
    } else {
      const { error } = await supabase.from("pulse_outgoing_items").insert(payload);
      if (error) throw new Error(`Failed inserting Making up CoS target: ${error.message}`);
    }

    if (cleanNum > 0) {
      const { data: row111Existing, error: row111ReadErr } = await supabase
        .from("pulse_outgoing_items")
        .select("id")
        .eq("client_id", sbCtx.clientId)
        .eq("sheet_row_num", 111)
        .maybeSingle();
      if (row111ReadErr) throw new Error(`Failed checking Making up CoS row 111: ${row111ReadErr.message}`);
      if (!row111Existing?.id) {
        const { error: row111InsErr } = await supabase.from("pulse_outgoing_items").insert({
          client_id: sbCtx.clientId,
          client_name: sbCtx.clientName,
          section: "making_up_cos",
          sort_order: 111,
          sheet_row_num: 111,
          name: `Making up CoS to ${cleanNum}%`,
          vat_applicable: "Yes",
          invoice_timing: "Curr",
          payment_timing: "Next",
          delivery_pct: 1,
          is_hidden: false,
          is_system_row: true,
          monthly_amounts: {},
          monthly_ym_amounts: {},
          fy_totals: {},
          raw_scalars: {},
          custom_formulas: {},
          cell_notes: {},
          field_formulas: {},
          field_notes: {},
        });
        if (row111InsErr) throw new Error(`Failed inserting Making up CoS row 111: ${row111InsErr.message}`);
      }
    } else {
      const { data: row111Existing } = await supabase
        .from("pulse_outgoing_items")
        .select("id, sheet_row_num, custom_formulas, cell_notes, field_formulas, field_notes")
        .eq("client_id", sbCtx.clientId)
        .eq("sheet_row_num", 111)
        .maybeSingle();
      if (row111Existing?.id) {
        const cleaned = stripZeroedMakingUpCosPlaceholderNotes_(row111Existing, null, ymLookups.Outgoings);
        if (cleaned.changed) {
          row111NotesChanged = true;
          const { error: r111Err } = await supabase
            .from("pulse_outgoing_items")
            .update({
              cell_notes: cleaned.cellNotes,
              field_notes: cleaned.fieldNotes,
            })
            .eq("id", row111Existing.id);
          if (r111Err) throw new Error(`Failed clearing Making up CoS row 111 notes: ${r111Err.message}`);
        }
      }
    }

    await upsertTenantKeyInfo(sbCtx, { making_up_cos_pct: cleanNum / 100 }, { supabase }).catch((e) =>
      console.warn("[setMakingUpCosTargetDirect] tenant_key_info sync warning:", e.message)
    );
    await markClientRelationalInputsDirty(sbCtx.clientId);
  });

  const commitRes = await commitDirectRelationalProjectionToEngine_(sbCtx, ["Outgoings"], {
    skipPrimaryRelationalInputsSync: true,
    deferComparisonRecompute: true,
    ...(row111NotesChanged ? { notesChangedTabs: ["Outgoings"] } : {}),
  });

  // Read recalculated rows 111 & 112 (preferring fresh evaluated grid in blueprint_ast/shadow mode)
  const commitOutValues = Array.isArray(commitRes?.grids?.Outgoings?.values) && commitRes.grids.Outgoings.values.length > 111
    ? commitRes.grids.Outgoings.values
    : null;
  const bp = resolveStage2WriteMode_(sbCtx) === "pure_entity"
    ? null
    : (await getLiveClientTabGrid_(sbCtx, "Outgoings", { includeNotes: true }))?.data;

  let vGrid = commitOutValues || (Array.isArray(bp?.values_grid) ? bp.values_grid : []);
  let notesGrid = (commitRes?.grids?.Outgoings?.notes && typeof commitRes.grids.Outgoings.notes === "object" && Object.keys(commitRes.grids.Outgoings.notes).length > 0)
    ? commitRes.grids.Outgoings.notes
    : (bp?.notes_grid && typeof bp.notes_grid === "object" ? bp.notes_grid : {});
  if (resolveStage2WriteMode_(sbCtx) === "pure_entity" && vGrid.length <= 111 && ymLookups) {
    const { data: cosRows } = await supabase
      .from("pulse_outgoing_items")
      .select("sheet_row_num, name, monthly_amounts, monthly_ym_amounts, cell_notes, field_notes")
      .eq("client_id", sbCtx.clientId)
      .in("sheet_row_num", [111, 112]);
    const synthGrid = [];
    synthGrid[0] = buildOutgoingsHeaderRowFromLookups_(ymLookups);
    const synthNotes = { ...notesGrid };
    for (const r of cosRows || []) {
      const r0 = Number(r.sheet_row_num) - 1;
      if (r0 !== 110 && r0 !== 111) continue;
      const mMap = resolveSemanticMonthlyColMap_(r, "monthly_ym_amounts", "monthly_amounts", ymLookups.Outgoings.ymToCol);
      const { cellNotes } = hydrateEntityFormulasAndNotes_(r, { entityType: "outgoing_item", ymLookup: ymLookups.Outgoings });
      synthGrid[r0] = [];
      synthGrid[r0][0] = r.name ?? "";
      for (const [ck, cv] of Object.entries(mMap)) synthGrid[r0][Number(ck)] = cv;
      for (const [nk, nv] of Object.entries(cellNotes)) synthNotes[`${r0}:${nk}`] = nv;
    }
    vGrid = synthGrid;
    notesGrid = synthNotes;
  }
  const hdrRow = Array.isArray(vGrid[0]) ? vGrid[0] : [];
  const row111 = Array.isArray(vGrid[110]) ? vGrid[110] : [];
  const row112 = Array.isArray(vGrid[111]) ? vGrid[111] : [];

  const SHEET_EPOCH = Date.UTC(1899, 11, 30);
  const makingUpCosCells = {};
  for (let i = 6; i < hdrRow.length; i++) {
    const rawH = hdrRow[i];
    if (rawH === "" || rawH === null || rawH === undefined) continue;
    const hStr = String(rawH);
    if (hStr.toLowerCase().includes("total") || hStr.toLowerCase().includes("fy")) continue;
    let dateObj = null;
    if (typeof rawH === "number" && Number.isFinite(rawH) && rawH > 20000) {
      const d = new Date(SHEET_EPOCH + Math.round(rawH) * 86400000);
      if (!Number.isNaN(d.getTime()) && d.getUTCFullYear() > 2020) dateObj = d;
    } else if (parseMonthYearHeader_(hStr)) {
      const p = parseMonthYearHeader_(hStr);
      dateObj = new Date(Date.UTC(p.year, p.monthIdx, 1));
    } else {
      const parsedDate = new Date(hStr);
      if (!Number.isNaN(parsedDate.getTime()) && parsedDate.getFullYear() > 2020) {
        dateObj = parsedDate;
      }
    }
    if (!dateObj) continue;
    const cLetter = colIdxToLetter_(i);
    const val111Num = parseNumericOrDefault_(row111[i], 0);
    const val111Str =
      formatCellForDisplay("client", "Outgoings", 110, i, row111[i]) ||
      (val111Num ? `£${Math.round(val111Num).toLocaleString("en-GB")}` : "£0");
    const raw112 = String(row112[i] ?? "").trim();
    makingUpCosCells[cLetter] = {
      amount: val111Num,
      formatted: val111Str,
      isZero: raw112.toUpperCase() === "ZERO",
      overrideValue: raw112,
      note: notesGrid[`110:${i}`] || "",
    };
  }

  return {
    handled: true,
    clientName: sbCtx.clientName,
    targetPct: formattedPct,
    makingUpCos: {
      name: String(row111[0] || "").trim() || "Making up Cos",
      pct: formattedPct,
      cells: makingUpCosCells,
    },
  };
}

// ============================================================================
// OUTGOINGS CONTRACTOR CELL & {APP ID:...} DIRECT SQL ENGINE
// ============================================================================

const OUTG_MONTH_LABELS = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"];

function formatOutgoingsHeaderLabel_(headerRow = [], colIdx, periodYm = "") {
  const ym = parseHeaderYearMonth_(headerRow?.[colIdx]) || periodYm;
  if (ym && /^\d{4}-\d{2}$/.test(ym)) {
    const [y, m] = ym.split("-");
    const mIdx = parseInt(m, 10) - 1;
    if (mIdx >= 0 && mIdx < 12) {
      return `${OUTG_MONTH_LABELS[mIdx]} ${y.slice(-2)}`;
    }
  }
  return String(formatCellForDisplay("client", "Outgoings", 0, colIdx, headerRow?.[colIdx]) || "").trim();
}

export function parseOutgoingsNotePartsLocal_(note) {
  const str = String(note || "");
  if (!str) return { topNote: "", blocks: [] };
  const firstIdxMatch = str.match(/\{App ID:/i);
  const firstBlockIdx = firstIdxMatch ? firstIdxMatch.index : -1;
  let topNote = "";
  let blockText = "";
  if (firstBlockIdx !== -1) {
    topNote = str.substring(0, firstBlockIdx).trim();
    blockText = str.substring(firstBlockIdx);
  } else if (str.includes("{") && str.includes("}")) {
    blockText = str;
  } else {
    topNote = str.trim();
  }
  const blocks = [];
  const trailingNotes = [];
  const rawBlocks = blockText.split(/(?=\{App ID:)/i).map((s) => s.trim()).filter(Boolean);
  for (const raw of rawBlocks) {
    if (!/\{App ID:/i.test(raw)) continue;
    const lastBrace = raw.lastIndexOf("}");
    const blockOnly = lastBrace !== -1 ? raw.slice(0, lastBrace + 1) : raw;
    const trailing = lastBrace !== -1 ? raw.slice(lastBrace + 1).trim() : "";
    if (trailing) trailingNotes.push(trailing);

    const getTag = (key) => {
      const m = blockOnly.match(new RegExp(`\\{${key}:\\s*([^}]*)\\}`, "i"));
      return m ? m[1].trim() : "";
    };
    const appId = getTag("App ID");
    if (!appId) continue;
    const amtStr = getTag("Amt");
    const amount = parseFloat(amtStr.replace(/[£$€,\s]/g, "")) || 0;
    const status = getTag("Status");
    const recDate = getTag("Rec date");
    const payDate = getTag("Pay date");
    const description = getTag("Description");
    blocks.push({ appId, amount, status, recDate, payDate, description });
  }
  const combinedTopNote = [topNote, ...trailingNotes].filter(Boolean).join("\n\n");
  return { topNote: combinedTopNote, blocks };
}

function cleanOutgNoteBlockField_(val) {
  return String(val == null ? "" : val).replace(/[{}\r\n]/g, " ").trim();
}

export function formatOutgoingsNoteBlocksLocal_(topNote, blocks = [], { blankLineBeforeBlocks = false, normalizeDates = true } = {}) {
  const blockStr = (blocks || [])
    .map((b) => {
      const safeId = cleanOutgNoteBlockField_(b.appId);
      const safeAmt = Number.isFinite(Number(b.amount)) ? Number(b.amount) : cleanOutgNoteBlockField_(b.amount);
      const safeStatus = cleanOutgNoteBlockField_(b.status);
      const recRaw = b.recDate ? (normalizeDates ? toSheetDateFormat(b.recDate) || b.recDate : b.recDate) : "";
      const payRaw = b.payDate ? (normalizeDates ? toSheetDateFormat(b.payDate) || b.payDate : b.payDate) : "";
      const safeRec = cleanOutgNoteBlockField_(recRaw);
      const safePay = cleanOutgNoteBlockField_(payRaw);
      const safeDesc = cleanOutgNoteBlockField_(b.description);
      return `{App ID: ${safeId}}{Amt: ${safeAmt}}{Status:${safeStatus ? " " + safeStatus : ""}}{Rec date:${safeRec ? " " + safeRec : ""}}{Pay date:${safePay ? " " + safePay : ""}}{Description:${safeDesc ? " " + safeDesc : ""}}`;
    })
    .join("\n");
  if (topNote) {
    if (!blockStr) return topNote;
    return `${topNote}${blankLineBeforeBlocks ? "\n\n" : "\n"}${blockStr}`;
  }
  return blockStr;
}

export async function syncOutgoingsContractorEntriesForCells_(supabase, sbCtx, ymLookups, cellPayloads = [], headerRow = []) {
  const validPayloads = (cellPayloads || []).filter(
    (p) =>
      (OUTGOINGS_MONTHLY_COL_SET.has(p.colIdx) || (Boolean(p.outgoingItemId) && /^\d{4}-\d{2}$/.test(String(p.periodYm || "")))) &&
      (Boolean(p.outgoingItemId) || (Number.isInteger(p.rowNum) && p.rowNum >= 13 && p.rowNum <= 111))
  );
  if (validPayloads.length === 0) return;

  // Collect real appIds in non-empty notes to resolve accounting_direct_cost_id FKs in one query
  const candidateAppIds = new Set();
  for (const p of validPayloads) {
    if (!p.noteStr || !p.noteStr.includes("{App ID:")) continue;
    const { blocks } = parseOutgoingsNotePartsLocal_(p.noteStr);
    for (const b of blocks) {
      if (b.appId && !isPlaceholderExpense(b.appId, b.description, b.status)) {
        candidateAppIds.add(String(b.appId).trim());
      }
    }
  }
  const accCostFkByExtId = new Map();
  if (candidateAppIds.size > 0) {
    const cleanLowerSet = new Set();
    const candidateVariants = new Set();
    for (const rawId of candidateAppIds) {
      const s = String(rawId || "").trim();
      if (!s) continue;
      cleanLowerSet.add(s.toLowerCase());
      candidateVariants.add(s);
      candidateVariants.add(s.toLowerCase());
      candidateVariants.add(s.toUpperCase());
    }
    const variantList = [...candidateVariants];
    for (let i = 0; i < variantList.length; i += 200) {
      const chunk = variantList.slice(i, i + 200);
      const { data: fastRows, error: fastErr } = await supabase
        .from("accounting_direct_costs")
        .select("id, external_id")
        .eq("client_id", sbCtx.clientId)
        .in("external_id", chunk);
      if (fastErr) throw new Error(`Failed loading accounting_direct_costs FKs: ${fastErr.message}`);
      for (const r of fastRows || []) {
        const k = String(r.external_id || "").trim().toLowerCase();
        if (k) accCostFkByExtId.set(k, r.id);
      }
    }
    const hasUnresolved = [...cleanLowerSet].some((k) => !accCostFkByExtId.has(k));
    if (hasUnresolved) {
      const { data: accRows, error: accErr } = await fetchAllPagedRows(() =>
        supabase
          .from("accounting_direct_costs")
          .select("id, external_id")
          .eq("client_id", sbCtx.clientId)
          .order("id", { ascending: true })
      );
      if (accErr) throw new Error(`Failed loading accounting_direct_costs FKs: ${accErr.message}`);
      for (const r of accRows || []) {
        const k = String(r.external_id || "").trim().toLowerCase();
        if (k && !accCostFkByExtId.has(k)) accCostFkByExtId.set(k, r.id);
      }
    }
  }

  const delTasks = [];
  const allEntriesToInsert = [];
  const effectiveHeaderRow = Array.isArray(headerRow) && headerRow.length > 0 ? headerRow : buildOutgoingsHeaderRowFromLookups_(ymLookups);

  for (const p of validPayloads) {
    if (Number.isInteger(p.rowNum) && Number.isInteger(p.colIdx)) {
      delTasks.push(() =>
        supabase
          .from("pulse_contractor_entries")
          .delete()
          .eq("client_id", sbCtx.clientId)
          .eq("sheet_row_num", p.rowNum)
          .eq("sheet_col_idx", p.colIdx)
          .then(({ error: delErr }) => {
            if (delErr) throw new Error(`Failed clearing contractor entries row ${p.rowNum} col ${p.colIdx}: ${delErr.message}`);
          })
      );
    }

    const resolvedPeriodYm = String(p.periodYm || ymLookups?.Outgoings?.colToYm?.get(p.colIdx) || "").trim();
    if (p.outgoingItemId && resolvedPeriodYm) {
      delTasks.push(() =>
        supabase
          .from("pulse_contractor_entries")
          .delete()
          .eq("client_id", sbCtx.clientId)
          .eq("outgoing_item_id", p.outgoingItemId)
          .eq("period_ym", resolvedPeriodYm)
          .then(({ error: delItemErr }) => {
            if (delItemErr) throw new Error(`Failed clearing contractor entries item ${p.outgoingItemId} ym ${resolvedPeriodYm}: ${delItemErr.message}`);
          })
      );
    }

    const cleanNote = String(p.noteStr || "");
    if (!cleanNote.trim()) continue;

    const synthRowNum = Number.isInteger(p.rowNum) && p.rowNum >= 13 && p.rowNum <= 111 ? p.rowNum : 13;
    const isInWindowCol = OUTGOINGS_MONTHLY_COL_SET.has(p.colIdx);
    const synthColIdx = isInWindowCol ? p.colIdx : 6;
    const valuesGrid = [];
    const formulasGrid = [];
    valuesGrid[0] = effectiveHeaderRow;
    if (!isInWindowCol && resolvedPeriodYm) {
      valuesGrid[0] = [...valuesGrid[0]];
      valuesGrid[0][synthColIdx] = resolvedPeriodYm;
    }
    valuesGrid[synthRowNum - 1] = [];
    valuesGrid[synthRowNum - 1][synthColIdx] = cleanNote;

    const rawEntries = parseOutgNotesTabToContractorEntries({
      clientId: sbCtx.clientId,
      clientName: sbCtx.clientName,
      valuesGrid,
      formulasGrid,
      outgoingItemByRow: new Map([[synthRowNum, { id: p.outgoingItemId || null }]]),
      accCostFkByExtId,
      colToYm: isInWindowCol ? (ymLookups?.Outgoings?.colToYm || null) : new Map([[synthColIdx, resolvedPeriodYm]]),
    });
    for (const ent of rawEntries) {
      allEntriesToInsert.push({
        ...ent,
        ...(Number.isInteger(p.rowNum) ? {} : { sheet_row_num: null }),
        ...(isInWindowCol ? {} : { sheet_col_idx: null, period_ym: resolvedPeriodYm }),
      });
    }
  }

  await preserveContractorEntriesPhase1Meta({ supabase, clientId: sbCtx.clientId, entriesToInsert: allEntriesToInsert });

  // Snapshot existing rows before deletion so a failed insert can restore them
  const prevSnapshotsById = new Map();
  const snapTasks = [];
  for (const p of validPayloads) {
    if (Number.isInteger(p.rowNum) && Number.isInteger(p.colIdx)) {
      snapTasks.push(async () => {
        const { data: rows, error: snapErr } = await fetchAllPagedRows((from, to) =>
          supabase
            .from("pulse_contractor_entries")
            .select("*")
            .eq("client_id", sbCtx.clientId)
            .eq("sheet_row_num", p.rowNum)
            .eq("sheet_col_idx", p.colIdx)
            .order("id", { ascending: true })
            .range(from, to)
        );
        if (snapErr) throw new Error(`Failed snapshotting contractor entries row ${p.rowNum} col ${p.colIdx}: ${snapErr.message}`);
        for (const r of rows || []) {
          if (r?.id) prevSnapshotsById.set(r.id, r);
        }
      });
    }
    const resolvedPeriodYm = String(p.periodYm || ymLookups?.Outgoings?.colToYm?.get(p.colIdx) || "").trim();
    if (p.outgoingItemId && resolvedPeriodYm) {
      snapTasks.push(async () => {
        const { data: rows, error: snapErr } = await fetchAllPagedRows((from, to) =>
          supabase
            .from("pulse_contractor_entries")
            .select("*")
            .eq("client_id", sbCtx.clientId)
            .eq("outgoing_item_id", p.outgoingItemId)
            .eq("period_ym", resolvedPeriodYm)
            .order("id", { ascending: true })
            .range(from, to)
        );
        if (snapErr) throw new Error(`Failed snapshotting contractor entries item ${p.outgoingItemId} ym ${resolvedPeriodYm}: ${snapErr.message}`);
        for (const r of rows || []) {
          if (r?.id) prevSnapshotsById.set(r.id, r);
        }
      });
    }
  }
  for (let i = 0; i < snapTasks.length; i += 10) {
    await Promise.all(snapTasks.slice(i, i + 10).map((fn) => fn()));
  }

  for (let i = 0; i < delTasks.length; i += 10) {
    await Promise.all(delTasks.slice(i, i + 10).map((fn) => fn()));
  }

  let insertedChunks = 0;
  try {
    for (let i = 0; i < allEntriesToInsert.length; i += 200) {
      const { error: insErr } = await supabase.from("pulse_contractor_entries").insert(allEntriesToInsert.slice(i, i + 200));
      if (insErr) throw new Error(`Failed inserting contractor entries: ${insErr.message}`);
      insertedChunks++;
    }
  } catch (insCatchErr) {
    if (insertedChunks > 0) {
      for (let i = 0; i < delTasks.length; i += 10) {
        await Promise.all(
          delTasks.slice(i, i + 10).map((fn) =>
            fn().catch((rbDelErr) => {
              console.warn("[relationalWorkspaceOutgoingsService] Rollback clear warning:", rbDelErr?.message || rbDelErr);
            })
          )
        );
      }
    }
    const prevRows = [...prevSnapshotsById.values()];
    if (prevRows.length > 0) {
      for (let i = 0; i < prevRows.length; i += 200) {
        const { error: rbErr } = await supabase
          .from("pulse_contractor_entries")
          .upsert(prevRows.slice(i, i + 200), { onConflict: "id" });
        if (rbErr) {
          console.warn("[relationalWorkspaceOutgoingsService] Rollback restore warning:", rbErr.message);
        }
      }
    }
    throw insCatchErr;
  }
}

export async function recomputeMakingUpCosNotesForCols_(supabase, sbCtx, ymLookups, touchedColIndices = []) {
  const uniqueCols = [...new Set((touchedColIndices || []).filter((c) => OUTGOINGS_MONTHLY_COL_SET.has(c)))];
  if (uniqueCols.length === 0) return { updatedCosCells: {}, cosNoteChanged: false, didInvalidateCache: false };

  const commitRes = await commitDirectRelationalProjectionToEngine_(sbCtx, ["Outgoings", "OutgNotes"], {
    notesChangedTabs: ["Outgoings"],
    allowClearAllNotesTabs: ["Outgoings"],
    deferBackgroundRecompute: true,
    skipPrimaryRelationalInputsSync: true,
    deferComparisonRecompute: true,
  });

  const isPureEntityOut = resolveStage2WriteMode_(sbCtx) === "pure_entity";
  const [{ data: row111, error: rErr }, bpRes, { buildUpdatedCosNote_ }] = await Promise.all([
    supabase
      .from("pulse_outgoing_items")
      .select("*")
      .eq("client_id", sbCtx.clientId)
      .eq("sheet_row_num", 111)
      .maybeSingle(),
    isPureEntityOut ? Promise.resolve({ data: null }) : getLiveClientTabGrid_(sbCtx, "Outgoings"),
    import("./workspaces.js"),
  ]);
  const bp = bpRes?.data || null;
  if (rErr || !row111?.id) return { updatedCosCells: {}, cosNoteChanged: false, didInvalidateCache: Boolean(commitRes?.didInvalidateCache) };

  const commitOutValues =
    Array.isArray(commitRes?.grids?.Outgoings?.values) && commitRes.grids.Outgoings.values.length > 110
      ? commitRes.grids.Outgoings.values
      : null;
  const rawHeaderRow = Array.isArray((commitOutValues || bp?.values_grid)?.[0]) ? (commitOutValues || bp?.values_grid)[0] : [];
  const headerRow = rawHeaderRow.length > 0 ? rawHeaderRow : buildOutgoingsHeaderRowFromLookups_(ymLookups);
  const { customFormulas: row111Formulas, cellNotes: row111Notes } = hydrateEntityFormulasAndNotes_(row111, {
    entityType: "outgoing_item",
    ymLookup: ymLookups?.Outgoings || null,
  });
  const cosInvTiming = commitOutValues?.[110]?.[2] ?? row111.invoice_timing ?? "Curr";
  const cosPayTiming = commitOutValues?.[110]?.[3] ?? row111.payment_timing ?? "Curr";
  const updatedCosCells = {};
  const cellPayloads = [];
  let cosNoteChanged = false;

  for (const colIdx of uniqueCols) {
    const colLetter = colIdxToLetter_(colIdx);
    const raw111Amt = commitOutValues?.[110]?.[colIdx] ?? bp?.values_grid?.[110]?.[colIdx] ?? row111.monthly_amounts?.[String(colIdx)] ?? 0;
    const cosVal = parseNumericOrDefault_(raw111Amt, 0);
    const existingCosNote = String(row111Notes[String(colIdx)] || "");
    const hCellStr = formatOutgoingsHeaderLabel_(headerRow, colIdx, ymLookups?.Outgoings?.colToYm?.get(colIdx) || "");

    updatedCosCells[colLetter] = {
      amount: cosVal,
      formatted:
        formatCellForDisplay("client", "Outgoings", 110, colIdx, raw111Amt) ||
        (cosVal ? `£${Math.round(cosVal).toLocaleString("en-GB")}` : "£0"),
    };

    const newCosNote = buildUpdatedCosNote_(
      {
        effectiveValue: { numberValue: cosVal },
        formattedValue: String(cosVal),
        note: existingCosNote,
      },
      hCellStr,
      cosInvTiming,
      cosPayTiming,
      colLetter
    );

    if (newCosNote !== null && newCosNote !== existingCosNote) {
      cosNoteChanged = true;
      if (newCosNote) row111Notes[String(colIdx)] = newCosNote;
      else delete row111Notes[String(colIdx)];
      cellPayloads.push({
        outgoingItemId: row111.id,
        rowNum: 111,
        colIdx,
        noteStr: newCosNote,
        customFormula: "",
      });
    }
  }

  if (cosNoteChanged) {
    const split111 = splitEntityFormulasAndNotes({
      entityType: "outgoing_item",
      record: {
        custom_formulas: row111Formulas,
        cell_notes: row111Notes,
        field_formulas: row111.field_formulas,
        field_notes: row111.field_notes,
      },
      tabName: "Outgoings",
      colToYm: ymLookups?.Outgoings?.colToYm || null,
    });
    const { error: updErr } = await supabase
      .from("pulse_outgoing_items")
      .update({
        cell_notes: row111Notes,
        custom_formulas: row111Formulas,
        field_formulas: split111.fieldFormulas,
        field_notes: split111.fieldNotes,
      })
      .eq("id", row111.id)
      .eq("client_id", sbCtx.clientId);
    if (updErr) throw new Error(`Failed updating Row 111 Making up CoS notes: ${updErr.message}`);

    await syncOutgoingsContractorEntriesForCells_(supabase, sbCtx, ymLookups, cellPayloads, headerRow);
  }

  return { updatedCosCells, cosNoteChanged, didInvalidateCache: Boolean(commitRes?.didInvalidateCache) };
}

export async function getOutgoingsCellDirect({
  clientSheetId,
  clientName,
  sheetRow = null,
  outgoingItemUuid = null,
  colLetter = "",
  periodYm = "",
}) {
  const sbCtx = await resolveDirectWriteContext_({ spreadsheetId: clientSheetId, clientName });
  if (!isDirectRelationalWriteEnabled(sbCtx, "inputs")) return { handled: false };

  const supabase = getSupabaseAdmin();
  const ymLookups = await loadClientYmLookups_(sbCtx, supabase);

  let rowNum = parseInt(sheetRow, 10);
  let resolvedUuid = outgoingItemUuid || null;
  if (outgoingItemUuid) {
    const anchor = await resolveAuthoritativeInputAnchor({
      spreadsheetId: clientSheetId,
      clientName: sbCtx.clientName,
      entityType: "outgoing_item",
      entityUuid: outgoingItemUuid,
      fallbackRowNum: Number.isNaN(rowNum) ? null : rowNum,
    });
    if (anchor?.rowNum) rowNum = anchor.rowNum;
    if (anchor?.entityUuid) resolvedUuid = anchor.entityUuid;
  }

  const cleanPeriodYm = /^\d{4}-\d{2}$/.test(String(periodYm || "").trim()) ? String(periodYm).trim() : "";
  const colIdx = resolveMonthlyColIdx_(cleanPeriodYm || colLetter, ymLookups.Outgoings.ymToCol);
  const isOutOfWindowYm = Boolean(cleanPeriodYm && (Number.isNaN(colIdx) || !OUTGOINGS_MONTHLY_COL_SET.has(colIdx)));
  const hasValidUuid = Boolean(resolvedUuid && UUID_REGEX.test(resolvedUuid));
  if (isOutOfWindowYm && !hasValidUuid) {
    return { handled: false };
  }
  if (!isOutOfWindowYm && (Number.isNaN(colIdx) || !OUTGOINGS_MONTHLY_COL_SET.has(colIdx))) {
    return { handled: false };
  }
  const cleanColLetter = isOutOfWindowYm ? "" : colIdxToLetter_(colIdx);

  if (!hasValidUuid && (Number.isNaN(rowNum) || rowNum < 13 || rowNum > 238)) {
    return { handled: false };
  }
  const query = hasValidUuid
    ? supabase.from("pulse_outgoing_items").select("*").eq("client_id", sbCtx.clientId).eq("id", resolvedUuid).maybeSingle()
    : supabase.from("pulse_outgoing_items").select("*").eq("client_id", sbCtx.clientId).eq("sheet_row_num", rowNum).maybeSingle();
  const { data: item, error } = await query;
  if (error) throw new Error(`Failed reading Outgoings cell: ${error.message}`);
  if (item?.sheet_row_num !== null && item?.sheet_row_num !== undefined && item?.sheet_row_num !== "" && Number.isInteger(Number(item.sheet_row_num))) {
    rowNum = Number(item.sheet_row_num);
  }
  if (hasValidUuid && !item?.id && (Number.isNaN(rowNum) || rowNum < 13 || rowNum > 238)) {
    return { handled: false };
  }
  const effSheetRow = Number.isInteger(rowNum) ? rowNum : null;

  const { cellNotes: hydratedItemNotes } = item?.id
    ? hydrateEntityFormulasAndNotes_(item, {
        entityType: "outgoing_item",
        ymLookup: ymLookups.Outgoings,
      })
    : { cellNotes: {} };
  const noteStr = isOutOfWindowYm
    ? String(item?.field_notes?.[`ym:${cleanPeriodYm}`] || item?.field_notes?.[`note:${cleanPeriodYm}`] || item?.cell_notes?.[`ym:${cleanPeriodYm}`] || "")
    : String(hydratedItemNotes?.[String(colIdx)] || item?.cell_notes?.[String(colIdx)] || "");
  const itemMonthly = resolveSemanticMonthlyColMap_(item, "monthly_ym_amounts", "monthly_amounts", ymLookups.Outgoings.ymToCol);
  const existingValue = isOutOfWindowYm
    ? parseNumericOrDefault_(item?.monthly_ym_amounts?.[cleanPeriodYm], 0)
    : parseNumericOrDefault_(itemMonthly?.[String(colIdx)], 0);
  const { topNote, blocks } = parseOutgoingsNotePartsLocal_(noteStr);

  return {
    handled: true,
    sheetRow: effSheetRow,
    outgoingItemUuid: item?.id || null,
    contractorName: item?.name || "",
    colIdx: isOutOfWindowYm ? null : colIdx,
    colLetter: cleanColLetter,
    periodYm: isOutOfWindowYm ? cleanPeriodYm : (ymLookups.Outgoings.colToYm.get(colIdx) || cleanPeriodYm || ""),
    outOfWindow: isOutOfWindowYm,
    noteStr,
    existingValue,
    topNote,
    blocks,
    item,
  };
}

export async function checkOutgoingsCellDirect({
  clientSheetId,
  clientName,
  categoryName,
  expenseMonth,
  expenseDate,
  amount = 0,
}) {
  const sbCtx = await resolveDirectWriteContext_({ spreadsheetId: clientSheetId, clientName });
  if (!isDirectRelationalWriteEnabled(sbCtx, "inputs")) return { handled: false };

  const ym = parseYearMonth(expenseMonth || expenseDate);
  if (!ym) {
    return {
      handled: true,
      success: false,
      error: `Could not parse expense month: "${expenseMonth || expenseDate}"`,
    };
  }
  const ymKey = `${ym.year}-${String(ym.month).padStart(2, "0")}`;
  const supabase = getSupabaseAdmin();
  const ymLookups = await loadClientYmLookups_(sbCtx, supabase);
  const colIdx = ymLookups.Outgoings.ymToCol.get(ymKey);
  if (colIdx === undefined || !OUTGOINGS_MONTHLY_COL_SET.has(colIdx)) {
    return {
      handled: true,
      success: true,
      found: false,
      error: `Month column not found for ${ymKey}`,
    };
  }
  const colLetter = colIdxToLetter_(colIdx);

  const { data: rows13All, error } = await fetchAllPagedRows((from, to) =>
    supabase
      .from("pulse_outgoing_items")
      .select("*")
      .eq("client_id", sbCtx.clientId)
      .or("section.eq.contractor,and(sheet_row_num.gte.13,sheet_row_num.lte.110)")
      .order("sheet_row_num", { ascending: true })
      .order("id", { ascending: true })
      .range(from, to)
  );
  if (error) throw new Error(`Failed scanning Outgoings contractors: ${error.message}`);

  const categoryLower = String(categoryName || "").toLowerCase().trim();
  const matched = (rows13All || []).find((r) => String(r.name || "").toLowerCase().trim() === categoryLower);
  if (!matched) {
    return { handled: true, success: true, found: false, isNewVendor: true };
  }

  const sheetRow = matched.sheet_row_num != null && Number.isInteger(Number(matched.sheet_row_num)) ? Number(matched.sheet_row_num) : null;
  const matchedMonthly = resolveSemanticMonthlyColMap_(matched, "monthly_ym_amounts", "monthly_amounts", ymLookups.Outgoings.ymToCol);
  const { cellNotes: matchedNotes } = hydrateEntityFormulasAndNotes_(matched, {
    entityType: "outgoing_item",
    ymLookup: ymLookups.Outgoings,
  });
  const existingValue = parseNumericOrDefault_(matchedMonthly?.[String(colIdx)], 0);
  const existingNote = String(matchedNotes?.[String(colIdx)] || "");
  const { topNote, blocks } = parseOutgoingsNotePartsLocal_(existingNote);
  const placeholderBlocks = blocks.filter((b) => isPlaceholderExpense(b.appId, b.description, b.status));
  const totalManual = placeholderBlocks.reduce((sum, b) => sum + (parseFloat(String(b.amount)) || 0), 0);
  const expenseAmt = parseFloat(String(amount)) || 0;
  const canUseUp = totalManual > 0 && expenseAmt <= totalManual + 0.001;
  const monthDateObj = new Date(ym.year, ym.month - 1, 1);
  const monthLabel = monthDateObj.toLocaleString("en-GB", { month: "short", year: "2-digit" });

  return {
    handled: true,
    success: true,
    found: true,
    sheetRow,
    outgoingItemUuid: matched.id,
    colLetter,
    periodYm: ymKey,
    monthLabel,
    existingValue,
    topNote,
    allBlocks: blocks,
    placeholderBlocks,
    totalManual,
    canUseUp,
  };
}

async function ensureOutgoingItemRowDirect_(supabase, sbCtx, rowNum, fallbackName = "") {
  let section = null;
  if (rowNum >= 13 && rowNum <= 110) section = "contractor";
  else if (rowNum === 111 || rowNum === 112) section = "making_up_cos";
  else if (rowNum === 118 || rowNum === 119) section = "dividend";
  else if (rowNum >= 126 && rowNum <= 224) section = "expense";
  else if (rowNum === 225 || rowNum === 226 || rowNum === 238) section = "system";
  if (!section) return null;

  const cleanName = String(fallbackName || "").trim();
  const initialRawScalars =
    cleanName && (section === "contractor" || section === "expense")
      ? { "0": cleanName, "1": "No", "2": "Curr", "3": "Curr", "4": section === "contractor" ? 1 : 0 }
      : cleanName
        ? { "0": cleanName }
        : {};
  const payload = {
    client_id: sbCtx.clientId,
    client_name: sbCtx.clientName,
    section,
    sort_order: rowNum,
    sheet_row_num: rowNum,
    name: cleanName,
    vat_applicable: "No",
    invoice_timing: "Curr",
    payment_timing: "Curr",
    delivery_pct: section === "contractor" ? 1 : 0,
    is_hidden: cleanName.toLowerCase() === "hide",
    is_system_row: rowNum === 111 || rowNum === 225 || rowNum === 226 || rowNum === 238,
    monthly_amounts: {},
    monthly_ym_amounts: {},
    fy_totals: {},
    raw_scalars: initialRawScalars,
    custom_formulas: {},
    cell_notes: {},
    field_formulas: {},
    field_notes: {},
  };
  const { data: inserted, error: insErr } = await supabase
    .from("pulse_outgoing_items")
    .insert(payload)
    .select("*")
    .single();
  if (insErr) throw new Error(`Failed creating Outgoings row ${rowNum}: ${insErr.message}`);
  return inserted;
}

export async function updateOutgoingNoteDirect({
  clientSheetId,
  clientName,
  contractorName = "",
  sheetRow = null,
  outgoingItemUuid = null,
  colLetter = "",
  periodYm = "",
  cellRef = "",
  blocks,
  topNote = undefined,
  isAdmin = false,
  canViewSalaries = true,
}) {
  const sbCtx = await resolveDirectWriteContext_({ spreadsheetId: clientSheetId, clientName });
  if (!isDirectRelationalWriteEnabled(sbCtx, "inputs")) return { handled: false };

  let effectiveColLetter = String(colLetter || "").trim();
  let effectiveSheetRow = sheetRow;
  if (cellRef && (!effectiveColLetter || effectiveSheetRow === null || effectiveSheetRow === undefined || String(effectiveSheetRow).trim() === "")) {
    const cleanRef = String(cellRef).includes("!") ? String(cellRef).split("!").pop() : String(cellRef);
    const cellMatch = cleanRef.trim().match(/^([A-Za-z]{1,3})(\d+)$/);
    if (cellMatch) {
      if (!effectiveColLetter) effectiveColLetter = cellMatch[1].toUpperCase();
      if (effectiveSheetRow === null || effectiveSheetRow === undefined || String(effectiveSheetRow).trim() === "") {
        effectiveSheetRow = parseInt(cellMatch[2], 10);
      }
    }
  }

  const supabase = getSupabaseAdmin();
  const ymLookups = await loadClientYmLookups_(sbCtx, supabase);
  let rowNum = parseInt(effectiveSheetRow, 10);
  let resolvedUuid = outgoingItemUuid || null;
  if (outgoingItemUuid) {
    const anchor = await resolveAuthoritativeInputAnchor({
      spreadsheetId: clientSheetId,
      clientName: sbCtx.clientName,
      entityType: "outgoing_item",
      entityUuid: outgoingItemUuid,
      fallbackRowNum: Number.isNaN(rowNum) ? null : rowNum,
    });
    if (anchor?.rowNum) rowNum = anchor.rowNum;
    if (anchor?.entityUuid) resolvedUuid = anchor.entityUuid;
  }

  const hasValidUuid = Boolean(resolvedUuid && UUID_REGEX.test(resolvedUuid));
  if (!Number.isNaN(rowNum)) {
    if (!canViewSalaries && ((rowNum >= 115 && rowNum <= 123) || (rowNum >= 230 && rowNum <= 238))) {
      throw Object.assign(new Error("Forbidden: Access to salary and dividend rows is restricted."), { statusCode: 403 });
    }
    const isEditableRow =
      rowNum === 111 ||
      (rowNum >= 13 && rowNum <= 110) ||
      (rowNum >= 126 && rowNum <= 224) ||
      ((rowNum === 118 || rowNum === 119) && canViewSalaries);
    if (!isEditableRow) {
      throw Object.assign(new Error("Selected row is not editable."), { statusCode: 400 });
    }
  }

  const cleanPeriodYm = /^\d{4}-\d{2}$/.test(String(periodYm || "").trim()) ? String(periodYm).trim() : "";
  const colIdx = resolveMonthlyColIdx_(cleanPeriodYm || effectiveColLetter, ymLookups.Outgoings.ymToCol);
  const isOutOfWindowYm = Boolean(cleanPeriodYm && hasValidUuid && (Number.isNaN(colIdx) || !OUTGOINGS_MONTHLY_COL_SET.has(colIdx)));
  if (!isOutOfWindowYm && (Number.isNaN(colIdx) || !OUTGOINGS_MONTHLY_COL_SET.has(colIdx) || (!hasValidUuid && (Number.isNaN(rowNum) || rowNum < 13 || rowNum > 238)))) {
    return { handled: false };
  }
  const cleanColLetter = isOutOfWindowYm ? "" : colIdxToLetter_(colIdx);
  const resolvedPeriodYm = isOutOfWindowYm ? cleanPeriodYm : (ymLookups.Outgoings.colToYm.get(colIdx) || cleanPeriodYm || "");
  const isPureEntityNote = resolveStage2WriteMode_(sbCtx) === "pure_entity";

  let [{ data: existing, error: fetchErr }, bpRes, { computeOutgoingsDefaultDates_ }] = await Promise.all([
    hasValidUuid
      ? supabase.from("pulse_outgoing_items").select("*").eq("client_id", sbCtx.clientId).eq("id", resolvedUuid).maybeSingle()
      : supabase.from("pulse_outgoing_items").select("*").eq("client_id", sbCtx.clientId).eq("sheet_row_num", rowNum).maybeSingle(),
    isPureEntityNote ? Promise.resolve({ data: null }) : getLiveClientTabGrid_(sbCtx, "Outgoings"),
    import("./workspaces.js"),
  ]);
  const bp = bpRes?.data || null;
  if (fetchErr) throw new Error(`Failed loading Outgoings row ${rowNum}: ${fetchErr.message}`);
  if (!existing?.id && Number.isInteger(rowNum)) {
    existing = await ensureOutgoingItemRowDirect_(supabase, sbCtx, rowNum, contractorName);
  }
  if (!existing?.id) return { handled: false };

  if (existing.sheet_row_num !== null && existing.sheet_row_num !== undefined && existing.sheet_row_num !== "" && Number.isInteger(Number(existing.sheet_row_num))) {
    rowNum = Number(existing.sheet_row_num);
  } else {
    rowNum = NaN;
    const sec = String(existing.section || "").toLowerCase();
    const restrictedName = /(?:salar|divid|payroll|wages|remuneration|net pay|director|pension|paye|\bnic\b)/i.test(String(existing.name || ""));
    if (!canViewSalaries && (["salary", "pension_ni", "tax", "dividend", "directors_loan"].includes(sec) || restrictedName)) {
      throw Object.assign(new Error("Forbidden: Access to salary and dividend rows is restricted."), { statusCode: 403 });
    }
    const isEditableSec =
      sec === "contractor" ||
      sec === "expense" ||
      sec === "making_up_cos" ||
      (sec === "dividend" && canViewSalaries);
    if (!isEditableSec) {
      throw Object.assign(new Error("Selected row is not editable."), { statusCode: 400 });
    }
  }

  const headerRow = isPureEntityNote
    ? buildOutgoingsHeaderRowFromLookups_(ymLookups)
    : (Array.isArray(bp?.values_grid?.[0]) ? bp.values_grid[0] : []);
  const { cellNotes: existingHydratedNotes } = hydrateEntityFormulasAndNotes_(existing, {
    entityType: "outgoing_item",
    ymLookup: ymLookups.Outgoings,
  });
  const existingNote = isOutOfWindowYm
    ? String(existing.field_notes?.[`ym:${resolvedPeriodYm}`] || existing.field_notes?.[`note:${resolvedPeriodYm}`] || existing.cell_notes?.[`ym:${resolvedPeriodYm}`] || "")
    : String(existingHydratedNotes?.[String(colIdx)] || existing.cell_notes?.[String(colIdx)] || "");
  const prevNoteBlocks = existingNote ? (parseOutgoingsNotePartsLocal_(existingNote).blocks || []) : [];
  const prevAppIds = prevNoteBlocks
    .map((b) => String(b?.appId || /** @type {any} */ (b)?.transactionId || "").trim())
    .filter(Boolean);
  let finalTopNote = typeof topNote === "string" ? topNote.trim() : "";
  if (topNote === undefined) {
    finalTopNote = parseOutgoingsNotePartsLocal_(existingNote).topNote;
  }

  let resolvedBlocks = blocks === undefined ? prevNoteBlocks : (Array.isArray(blocks) ? blocks : []);
  const hasBlankPlaceholderDates = resolvedBlocks.some((b) => {
    const idUpper = String(b?.appId || "").toUpperCase();
    const isPl = idUpper.includes("PLACE-EXP") || idUpper.includes("MANUAL-EXP") || idUpper.includes("MANUAL-ENTRY") || idUpper.includes("UNRECON-GAP");
    return isPl && (!b.recDate || !b.payDate);
  });
  if (hasBlankPlaceholderDates) {
    const hStr = formatOutgoingsHeaderLabel_(headerRow, colIdx, resolvedPeriodYm);
    const est = computeOutgoingsDefaultDates_(hStr, existing.invoice_timing || "Curr", existing.payment_timing || "Curr");
    if (est.rec || est.pay) {
      resolvedBlocks = resolvedBlocks.map((b) => {
        const idUpper = String(b?.appId || "").toUpperCase();
        const isPl = idUpper.includes("PLACE-EXP") || idUpper.includes("MANUAL-EXP") || idUpper.includes("MANUAL-ENTRY") || idUpper.includes("UNRECON-GAP");
        if (!isPl) return b;
        return { ...b, recDate: b.recDate || est.rec, payDate: b.payDate || est.pay };
      });
    }
  }

  const noteStr = formatOutgoingsNoteBlocksLocal_(finalTopNote, resolvedBlocks, { blankLineBeforeBlocks: false, normalizeDates: true });
  const cellTotal =
    Math.round(resolvedBlocks.reduce((sum, b) => sum + (parseFloat(b?.amount) || 0), 0) * 100) / 100;

  const { customFormulas, cellNotes: notesMap } = hydrateEntityFormulasAndNotes_(existing, {
    entityType: "outgoing_item",
    ymLookup: ymLookups.Outgoings,
  });
  if (isOutOfWindowYm) {
    if (noteStr) notesMap[`ym:${resolvedPeriodYm}`] = noteStr;
    else delete notesMap[`ym:${resolvedPeriodYm}`];
  } else {
    if (noteStr) notesMap[String(colIdx)] = noteStr;
    else delete notesMap[String(colIdx)];
  }

  const monthlyMap = resolveSemanticMonthlyColMap_(existing, "monthly_ym_amounts", "monthly_amounts", ymLookups.Outgoings.ymToCol);
  const nextYmMap = existing.monthly_ym_amounts && typeof existing.monthly_ym_amounts === "object"
    ? { ...existing.monthly_ym_amounts }
    : {};

  if (blocks !== undefined) {
    if (rowNum === 111 && !isOutOfWindowYm) {
      // Never overwrite Row 111 formula/amount; Row 112 holds ZERO override
      if (resolvedBlocks.length === 0) {
        const { data: row112 } = await supabase
          .from("pulse_outgoing_items")
          .select("*")
          .eq("client_id", sbCtx.clientId)
          .eq("sheet_row_num", 112)
          .maybeSingle();
        const m112 = resolveSemanticMonthlyColMap_(row112, "monthly_ym_amounts", "monthly_amounts", ymLookups.Outgoings.ymToCol);
        const { customFormulas: f112, cellNotes: n112 } = hydrateEntityFormulasAndNotes_(row112 || {}, {
          entityType: "outgoing_item",
          ymLookup: ymLookups.Outgoings,
        });
        applyNormalizedCellWrite_(m112, f112, String(colIdx), "Outgoings", 111, colIdx, "ZERO");
        const s112 = splitEntityFormulasAndNotes({
          entityType: "outgoing_item",
          record: {
            custom_formulas: f112,
            cell_notes: n112,
            field_formulas: row112?.field_formulas,
            field_notes: row112?.field_notes,
          },
          tabName: "Outgoings",
          colToYm: ymLookups.Outgoings.colToYm,
        });
        const row112Payload = {
          client_id: sbCtx.clientId,
          client_name: sbCtx.clientName,
          section: "making_up_cos",
          sort_order: row112?.sort_order ?? 112,
          sheet_row_num: 112,
          name: row112?.name !== undefined ? row112.name : String(row112?.raw_scalars?.["0"] ?? ""),
          vat_applicable: row112?.vat_applicable || "No",
          invoice_timing: row112?.invoice_timing || "Curr",
          payment_timing: row112?.payment_timing || "Curr",
          delivery_pct: row112?.delivery_pct ?? 0,
          is_hidden: false,
          is_system_row: false,
          monthly_amounts: m112,
          monthly_ym_amounts: mergePreservedOutOfWindowYmMap_(
            row112?.monthly_ym_amounts,
            convertColMapToYmMap(m112, ymLookups.Outgoings.colToYm),
            ymLookups.Outgoings.ymToCol
          ),
          fy_totals: row112?.fy_totals || {},
          raw_scalars: row112?.raw_scalars || {},
          custom_formulas: f112,
          cell_notes: n112,
          field_formulas: s112.fieldFormulas,
          field_notes: s112.fieldNotes,
        };
        if (row112?.id) {
          const { error: u112Err } = await supabase
            .from("pulse_outgoing_items")
            .update(row112Payload)
            .eq("id", row112.id)
            .eq("client_id", sbCtx.clientId);
          if (u112Err) throw new Error(`Failed updating Making up CoS row 112 ZERO: ${u112Err.message}`);
        } else {
          const { error: i112Err } = await supabase.from("pulse_outgoing_items").insert(row112Payload);
          if (i112Err) throw new Error(`Failed inserting Making up CoS row 112 ZERO: ${i112Err.message}`);
        }
      }
    } else if (isOutOfWindowYm) {
      if (cellTotal) nextYmMap[resolvedPeriodYm] = cellTotal;
      else delete nextYmMap[resolvedPeriodYm];
    } else {
      const r0Write = Number.isInteger(rowNum) ? rowNum - 1 : 12;
      const colKey = String(colIdx);
      const existingFormula = String(customFormulas[colKey] || "").trim();
      const existingRawVal = monthlyMap[colKey];
      const existingNum =
        typeof existingRawVal === "number"
          ? existingRawVal
          : parseFloat(String(existingRawVal ?? "").replace(/[£$€,\s]/g, ""));
      const shouldPreserveFormula =
        existingFormula.startsWith("=") &&
        Number.isFinite(existingNum) &&
        Math.abs(existingNum - cellTotal) < 0.005;
      if (!shouldPreserveFormula) {
        applyNormalizedCellWrite_(monthlyMap, customFormulas, colKey, "Outgoings", r0Write, colIdx, cellTotal || "");
      }
    }
  }

  const split = splitEntityFormulasAndNotes({
    entityType: "outgoing_item",
    record: {
      custom_formulas: customFormulas,
      cell_notes: notesMap,
      field_formulas: existing.field_formulas,
      field_notes: existing.field_notes,
    },
    tabName: "Outgoings",
    colToYm: ymLookups.Outgoings.colToYm,
  });
  const nextFieldNotes = { ...(split.fieldNotes || {}) };
  if (isOutOfWindowYm) {
    if (noteStr) nextFieldNotes[`ym:${resolvedPeriodYm}`] = noteStr;
    else delete nextFieldNotes[`ym:${resolvedPeriodYm}`];
    delete nextFieldNotes[`note:${resolvedPeriodYm}`];
  }

  const updPayload = {
    cell_notes: notesMap,
    field_notes: nextFieldNotes,
    ...(blocks !== undefined && rowNum !== 111
      ? {
        monthly_amounts: monthlyMap,
        monthly_ym_amounts: isOutOfWindowYm
          ? nextYmMap
          : mergePreservedOutOfWindowYmMap_(existing.monthly_ym_amounts, convertColMapToYmMap(monthlyMap, ymLookups.Outgoings.colToYm), ymLookups.Outgoings.ymToCol),
        fy_totals: computeOutgoingFyTotals_(monthlyMap, existing?.fy_totals, rowNum),
        custom_formulas: customFormulas,
        field_formulas: split.fieldFormulas,
      }
      : {}),
  };

  const { error: updErr } = await supabase
    .from("pulse_outgoing_items")
    .update(updPayload)
    .eq("id", existing.id)
    .eq("client_id", sbCtx.clientId);
  if (updErr) throw new Error(`Failed updating outgoing note: ${updErr.message}`);

  if ((Number.isInteger(rowNum) && rowNum >= 13 && rowNum <= 111) || existing.section === "contractor" || existing.section === "making_up_cos") {
    await syncOutgoingsContractorEntriesForCells_(
      supabase,
      sbCtx,
      ymLookups,
      [{ outgoingItemId: existing.id, rowNum: Number.isInteger(rowNum) ? rowNum : null, colIdx: isOutOfWindowYm ? null : colIdx, periodYm: resolvedPeriodYm, noteStr, customFormula: "" }],
      headerRow
    );
  }

  let updatedCosCell = null;
  let didRunCosProjection = false;
  let cosNoteChanged = false;
  let didInvalidateCache = false;
  if (!isOutOfWindowYm && ((Number.isInteger(rowNum) && rowNum >= 13 && rowNum <= 110) || existing.section === "contractor")) {
    const cosRes = await recomputeMakingUpCosNotesForCols_(supabase, sbCtx, ymLookups, [colIdx]);
    updatedCosCell = cosRes.updatedCosCells[cleanColLetter] || null;
    didRunCosProjection = true;
    cosNoteChanged = Boolean(cosRes.cosNoteChanged);
    didInvalidateCache = Boolean(cosRes.didInvalidateCache);
  }

  if (!didRunCosProjection || cosNoteChanged) {
    const noteCommitRes = await commitDirectRelationalProjectionToEngine_(sbCtx, ["Outgoings", "OutgNotes"], {
      notesChangedTabs: isOutOfWindowYm ? [] : ["Outgoings"],
      allowClearAllNotesTabs: !isOutOfWindowYm && (!noteStr || cosNoteChanged) ? ["Outgoings"] : [],
      skipPrimaryRelationalInputsSync: true,
      deferComparisonRecompute: true,
      ...(didRunCosProjection ? { skipPureRelationalRecalc: true } : {}),
    });
    if (noteCommitRes?.didInvalidateCache) didInvalidateCache = true;
  } else {
    scheduleBackgroundClientRecompute_(sbCtx);
  }

  const newAppIds = blocks !== undefined
    ? resolvedBlocks
      .map((b) => String(b?.appId || b?.transactionId || "").trim())
      .filter(Boolean)
    : [];
  const newAppIdsLower = new Set(newAppIds.map((id) => id.toLowerCase()));
  const removedAppIds = blocks !== undefined
    ? prevAppIds.filter((id) => !newAppIdsLower.has(id.toLowerCase()))
    : [];

  return {
    handled: true,
    success: true,
    cellRef: Number.isInteger(rowNum) ? `Outgoings!${cleanColLetter}${rowNum}` : null,
    sheetRow: Number.isInteger(rowNum) ? rowNum : null,
    colLetter: cleanColLetter,
    outgoingItemUuid: existing.id,
    contractorName: contractorName || existing.name || "",
    blockCount: Array.isArray(blocks) ? blocks.length : 0,
    cellTotal,
    updatedCosCell,
    assignedAppIds: newAppIds,
    removedAppIds,
    clientName: sbCtx.clientName,
    masterSheetId: sbCtx.masterSheetId,
    didInvalidateCache,
  };
}

export async function updateOutgoingNotesBatchDirect({
  clientSheetId,
  clientName,
  validUpdates = [],
  canViewSalaries = true,
}) {
  const sbCtx = await resolveDirectWriteContext_({ spreadsheetId: clientSheetId, clientName });
  if (!isDirectRelationalWriteEnabled(sbCtx, "inputs")) return { handled: false };
  if (!Array.isArray(validUpdates) || validUpdates.length === 0) {
    return { handled: true, success: true, updatedCount: 0, updatedCosCells: {}, assignedAppIds: [], removedAppIds: [], clientName: sbCtx.clientName, masterSheetId: sbCtx.masterSheetId };
  }

  const supabase = getSupabaseAdmin();
  const ymLookups = await loadClientYmLookups_(sbCtx, supabase);
  const rowNums = [...new Set(validUpdates.map((u) => Number(u.sheetRow)).filter((n) => Number.isInteger(n)))];
  const uuidList = [
    ...new Set(
      validUpdates
        .map((u) => String(u.outgoingItemUuid || "").trim())
        .filter((id) => id && UUID_REGEX.test(id))
    ),
  ];

  const isPureEntityBatch = resolveStage2WriteMode_(sbCtx) === "pure_entity";
  const [byRowRes, byUuidRes, bpRes, { computeOutgoingsDefaultDates_ }] = await Promise.all([
    rowNums.length > 0
      ? supabase.from("pulse_outgoing_items").select("*").eq("client_id", sbCtx.clientId).in("sheet_row_num", rowNums)
      : Promise.resolve({ data: [], error: null }),
    uuidList.length > 0
      ? supabase.from("pulse_outgoing_items").select("*").eq("client_id", sbCtx.clientId).in("id", uuidList)
      : Promise.resolve({ data: [], error: null }),
    isPureEntityBatch ? Promise.resolve({ data: null }) : getLiveClientTabGrid_(sbCtx, "Outgoings"),
    import("./workspaces.js"),
  ]);
  const bp = bpRes?.data || null;
  if (byRowRes.error) throw new Error(`Failed loading Outgoings batch rows: ${byRowRes.error.message}`);
  if (byUuidRes.error) throw new Error(`Failed loading Outgoings batch rows by UUID: ${byUuidRes.error.message}`);

  const headerRow = isPureEntityBatch
    ? buildOutgoingsHeaderRowFromLookups_(ymLookups)
    : (Array.isArray(bp?.values_grid?.[0]) ? bp.values_grid[0] : []);
  const byRow = new Map((byRowRes.data || []).map((r) => [Number(r.sheet_row_num), r]));
  const byUuid = new Map((byUuidRes.data || []).map((r) => [r.id, r]));

  // Pre-validate & deduplicate resolved updates BEFORE any DB inserts (no partial leaks!)
  const resolvedQueueMap = new Map();
  const pendingMissingRows = new Map();

  for (const u of validUpdates) {
    const colIdx = resolveMonthlyColIdx_(u.periodYm || u.colLetter, ymLookups.Outgoings.ymToCol);
    if (Number.isNaN(colIdx) || !OUTGOINGS_MONTHLY_COL_SET.has(colIdx)) continue;

    let rec = null;
    const uIdStr = String(u.outgoingItemUuid || "").trim();
    if (uIdStr && UUID_REGEX.test(uIdStr)) {
      rec = byUuid.get(uIdStr) || null;
    }
    const parsedFallbackRow = u.sheetRow !== null && u.sheetRow !== undefined && String(u.sheetRow).trim() !== ""
      ? parseInt(u.sheetRow, 10)
      : NaN;
    if (!rec && Number.isInteger(parsedFallbackRow)) {
      rec = byRow.get(parsedFallbackRow) || null;
    }

    const effRowNum =
      rec && rec.sheet_row_num !== null && rec.sheet_row_num !== undefined && rec.sheet_row_num !== "" && Number.isInteger(Number(rec.sheet_row_num))
        ? Number(rec.sheet_row_num)
        : parsedFallbackRow;
    if (!Number.isInteger(effRowNum) && !rec?.id) continue;

    if (Number.isInteger(effRowNum)) {
      if (!canViewSalaries && ((effRowNum >= 115 && effRowNum <= 123) || (effRowNum >= 230 && effRowNum <= 238))) {
        throw Object.assign(new Error("Forbidden: Access to salary and dividend rows is restricted."), { statusCode: 403 });
      }
      const isBatchEditable =
        (effRowNum >= 13 && effRowNum <= 110) ||
        (effRowNum >= 126 && effRowNum <= 224) ||
        ((effRowNum === 118 || effRowNum === 119) && canViewSalaries);
      if (!isBatchEditable) continue;
    } else {
      const sec = String(rec?.section || "").toLowerCase();
      if (!canViewSalaries && ["salary", "pension_ni", "tax", "dividend", "directors_loan"].includes(sec)) {
        throw Object.assign(new Error("Forbidden: Access to salary and dividend rows is restricted."), { statusCode: 403 });
      }
      const isBatchEditableSec =
        sec === "contractor" || sec === "expense" || (sec === "dividend" && canViewSalaries);
      if (!isBatchEditableSec) continue;
    }

    if (!rec?.id && !pendingMissingRows.has(effRowNum)) {
      pendingMissingRows.set(effRowNum, u.contractorName || "");
    }

    const dedupeKey = `${rec?.id || `r:${effRowNum}`}:${colIdx}`;
    resolvedQueueMap.set(dedupeKey, { u, colIdx, rec, effRowNum: Number.isInteger(effRowNum) ? effRowNum : null });
  }

  for (const [missingRowNum, fallbackName] of pendingMissingRows.entries()) {
    if (!byRow.has(missingRowNum)) {
      const created = await ensureOutgoingItemRowDirect_(supabase, sbCtx, missingRowNum, fallbackName);
      if (created?.id) byRow.set(missingRowNum, created);
    }
  }

  const touched = new Map();
  const entryPayloads = [];
  const touchedCosColIndices = new Set();
  const batchPrevAppIds = [];
  const batchAssignedAppIds = [];
  let appliedCount = 0;

  for (const entry of resolvedQueueMap.values()) {
    const { u, colIdx, effRowNum } = entry;
    const rec = entry.rec || byRow.get(effRowNum) || null;
    if (!rec?.id) continue;

    let st = touched.get(rec.id);
    if (!st) {
      const { customFormulas: hydratedFormulas, cellNotes: hydratedNotes } = hydrateEntityFormulasAndNotes_(rec, {
        entityType: "outgoing_item",
        ymLookup: ymLookups.Outgoings,
      });
      st = {
        rec,
        monthly_amounts: resolveSemanticMonthlyColMap_(rec, "monthly_ym_amounts", "monthly_amounts", ymLookups.Outgoings.ymToCol),
        custom_formulas: hydratedFormulas,
        cell_notes: hydratedNotes,
      };
      touched.set(rec.id, st);
    }

    let resolvedBlocks = Array.isArray(u.blocks) ? u.blocks : [];
    const needsDateBackfill = resolvedBlocks.some((b) => {
      const idUpper = String(b?.appId || "").toUpperCase();
      const isPl = idUpper.includes("PLACE-EXP") || idUpper.includes("MANUAL-EXP") || idUpper.includes("MANUAL-ENTRY") || idUpper.includes("UNRECON-GAP");
      return isPl && (!b.recDate || !b.payDate);
    });
    if (needsDateBackfill) {
      const resolvedYm = ymLookups.Outgoings.colToYm.get(colIdx) || "";
      const hStr = formatOutgoingsHeaderLabel_(headerRow, colIdx, resolvedYm);
      const est = computeOutgoingsDefaultDates_(hStr, rec.invoice_timing || "Curr", rec.payment_timing || "Curr");
      if (est.rec || est.pay) {
        resolvedBlocks = resolvedBlocks.map((b) => {
          const idUpper = String(b?.appId || "").toUpperCase();
          const isPl = idUpper.includes("PLACE-EXP") || idUpper.includes("MANUAL-EXP") || idUpper.includes("MANUAL-ENTRY") || idUpper.includes("UNRECON-GAP");
          if (!isPl) return b;
          return { ...b, recDate: b.recDate || est.rec, payDate: b.payDate || est.pay };
        });
      }
    }

    const prevCellNote = String(st.cell_notes?.[String(colIdx)] || "");
    if (prevCellNote) {
      for (const pb of parseOutgoingsNotePartsLocal_(prevCellNote).blocks || []) {
        const prevId = String(pb?.appId || /** @type {any} */ (pb)?.transactionId || "").trim();
        if (prevId) batchPrevAppIds.push(prevId);
      }
    }

    const noteStr = formatOutgoingsNoteBlocksLocal_(u.topNote || "", resolvedBlocks, { blankLineBeforeBlocks: false, normalizeDates: true });
    for (const nb of resolvedBlocks) {
      const nextId = String(nb?.appId || nb?.transactionId || "").trim();
      if (nextId) batchAssignedAppIds.push(nextId);
    }
    const cellTotal =
      Math.round(resolvedBlocks.reduce((sum, b) => sum + (parseFloat(b?.amount) || 0), 0) * 100) / 100;

    const r0Write = Number.isInteger(effRowNum) ? effRowNum - 1 : 12;
    const colKey = String(colIdx);
    const existingFormula = String(st.custom_formulas?.[colKey] || "").trim();
    const existingRawVal = st.monthly_amounts?.[colKey];
    const existingNum =
      typeof existingRawVal === "number"
        ? existingRawVal
        : parseFloat(String(existingRawVal ?? "").replace(/[£$€,\s]/g, ""));
    const shouldPreserveFormula =
      existingFormula.startsWith("=") &&
      Number.isFinite(existingNum) &&
      Math.abs(existingNum - cellTotal) < 0.005;
    if (!shouldPreserveFormula) {
      applyNormalizedCellWrite_(st.monthly_amounts, st.custom_formulas, colKey, "Outgoings", r0Write, colIdx, cellTotal || "");
    }
    if (noteStr) st.cell_notes[String(colIdx)] = noteStr;
    else delete st.cell_notes[String(colIdx)];

    if ((Number.isInteger(effRowNum) && effRowNum >= 13 && effRowNum <= 111) || rec.section === "contractor" || rec.section === "making_up_cos") {
      entryPayloads.push({
        outgoingItemId: rec.id,
        rowNum: Number.isInteger(effRowNum) ? effRowNum : null,
        colIdx,
        noteStr,
        customFormula: "",
      });
    }
    if ((Number.isInteger(effRowNum) && effRowNum >= 13 && effRowNum <= 110) || rec.section === "contractor") {
      touchedCosColIndices.add(colIdx);
    }
    appliedCount++;
  }

  await Promise.all(
    [...touched.values()].map(async (st) => {
      const split = splitEntityFormulasAndNotes({
        entityType: "outgoing_item",
        record: {
          custom_formulas: st.custom_formulas,
          cell_notes: st.cell_notes,
          field_formulas: st.rec.field_formulas,
          field_notes: st.rec.field_notes,
        },
        tabName: "Outgoings",
        colToYm: ymLookups.Outgoings.colToYm,
      });
      const { error } = await supabase
        .from("pulse_outgoing_items")
        .update({
          monthly_amounts: st.monthly_amounts,
          monthly_ym_amounts: mergePreservedOutOfWindowYmMap_(st.rec.monthly_ym_amounts, convertColMapToYmMap(st.monthly_amounts, ymLookups.Outgoings.colToYm), ymLookups.Outgoings.ymToCol),
          fy_totals: computeOutgoingFyTotals_(st.monthly_amounts, st.rec?.fy_totals, st.rec?.sheet_row_num),
          custom_formulas: st.custom_formulas,
          cell_notes: st.cell_notes,
          field_formulas: split.fieldFormulas,
          field_notes: split.fieldNotes,
        })
        .eq("id", st.rec.id)
        .eq("client_id", sbCtx.clientId);
      if (error) throw new Error(`Failed updating Outgoings batch row ${st.rec.sheet_row_num}: ${error.message}`);
    })
  );

  await syncOutgoingsContractorEntriesForCells_(supabase, sbCtx, ymLookups, entryPayloads, headerRow);

  let updatedCosCells = {};
  let didRunCosProjection = false;
  let cosNoteChanged = false;
  if (touchedCosColIndices.size > 0) {
    const cosRes = await recomputeMakingUpCosNotesForCols_(supabase, sbCtx, ymLookups, [...touchedCosColIndices]);
    updatedCosCells = cosRes.updatedCosCells || {};
    didRunCosProjection = true;
    cosNoteChanged = Boolean(cosRes.cosNoteChanged);
  }

  if (appliedCount > 0) {
    if (!didRunCosProjection || cosNoteChanged) {
      await commitDirectRelationalProjectionToEngine_(sbCtx, ["Outgoings", "OutgNotes"], {
        notesChangedTabs: ["Outgoings"],
        allowClearAllNotesTabs: ["Outgoings"],
        skipPrimaryRelationalInputsSync: true,
        deferComparisonRecompute: true,
        ...(didRunCosProjection ? { skipPureRelationalRecalc: true } : {}),
      });
    } else {
      scheduleBackgroundClientRecompute_(sbCtx);
    }
  }

  const assignedAppIdSetLower = new Set(batchAssignedAppIds.map((id) => id.toLowerCase()));
  const removedAppIds = [...new Set(batchPrevAppIds.filter((id) => !assignedAppIdSetLower.has(id.toLowerCase())))];

  return {
    handled: true,
    success: true,
    updatedCount: appliedCount,
    updatedCosCells,
    assignedAppIds: [...new Set(batchAssignedAppIds)],
    removedAppIds,
    clientName: sbCtx.clientName,
    masterSheetId: sbCtx.masterSheetId,
  };
}

export async function writeOutgoingsExpenseDirect({
  clientSheetId,
  clientName,
  outgoingsData,
}) {
  const sbCtx = await resolveDirectWriteContext_({ spreadsheetId: clientSheetId, clientName });
  if (!isDirectRelationalWriteEnabled(sbCtx, "inputs")) return { handled: false };

  const { categoryName, expenseMonth, transactionId, amount, description, status, recDate, payDate, vatCharged, mode = "add_alongside" } = outgoingsData || {};
  const ym = parseYearMonth(expenseMonth || recDate);
  if (!ym) throw new Error(`Could not parse month from "${expenseMonth || recDate}"`);
  const ymKey = `${ym.year}-${String(ym.month).padStart(2, "0")}`;

  const supabase = getSupabaseAdmin();
  const isPureEntityCreate = resolveStage2WriteMode_(sbCtx) === "pure_entity";
  const [ymLookups, { data: rows13, error: fErr }, bpRes] = await Promise.all([
    loadClientYmLookups_(sbCtx, supabase),
    fetchAllPagedRows((from, to) =>
      supabase
        .from("pulse_outgoing_items")
        .select("*")
        .eq("client_id", sbCtx.clientId)
        .or("section.eq.contractor,and(sheet_row_num.gte.13,sheet_row_num.lte.110)")
        .order("sheet_row_num", { ascending: true })
        .order("id", { ascending: true })
        .range(from, to)
    ),
    isPureEntityCreate ? Promise.resolve({ data: null }) : getLiveClientTabGrid_(sbCtx, "Outgoings"),
  ]);
  const bp = bpRes?.data || null;
  if (fErr) throw new Error(`Failed loading Outgoings contractors: ${fErr.message}`);

  const colIdx = ymLookups.Outgoings.ymToCol.get(ymKey);
  const isOutOfWindowYm = colIdx === undefined || !OUTGOINGS_MONTHLY_COL_SET.has(colIdx);
  const colLetter = isOutOfWindowYm ? "" : colIdxToLetter_(colIdx);
  const headerRow = isPureEntityCreate
    ? buildOutgoingsHeaderRowFromLookups_(ymLookups)
    : (Array.isArray(bp?.values_grid?.[0]) ? bp.values_grid[0] : []);

  const categoryLower = String(categoryName || "").toLowerCase().trim();
  const explicitItemUuid = String(outgoingsData?.outgoingItemId || outgoingsData?.outgoingItemUuid || "").trim();
  const byRow = new Map(
    (rows13 || [])
      .filter((r) => r.sheet_row_num != null && Number.isInteger(Number(r.sheet_row_num)))
      .map((r) => [Number(r.sheet_row_num), r])
  );
  let matchedItem =
    (explicitItemUuid && (rows13 || []).find((r) => r.id === explicitItemUuid)) ||
    (rows13 || []).find((r) => String(r?.name || "").trim().toLowerCase() === categoryLower) ||
    null;
  let lastFilledRow = 12;
  let maxSortOrder = 12;
  for (const r of rows13 || []) {
    const so = Number(r.sort_order) || 0;
    if (so > maxSortOrder) maxSortOrder = so;
    const rn = Number(r.sheet_row_num);
    if (Number.isInteger(rn) && rn >= 13 && rn <= 110 && String(r?.name || "").trim()) {
      if (rn > lastFilledRow) lastFilledRow = rn;
    }
  }

  let isNewVendor = false;
  let sheetRow = null;
  if (matchedItem) {
    sheetRow =
      matchedItem.sheet_row_num != null && Number.isInteger(Number(matchedItem.sheet_row_num))
        ? Number(matchedItem.sheet_row_num)
        : null;
  } else {
    const minCandidateRow = Math.max(13, lastFilledRow + 1);
    let createUnpinned = minCandidateRow > 110;
    let existingBlank = null;
    if (!createUnpinned) {
      const candidateBlank = byRow.get(minCandidateRow) || null;
      if (candidateBlank?.id && !String(candidateBlank.name || "").trim()) {
        sheetRow = minCandidateRow;
      } else {
        try {
          const [allocated] = await allocateSheetRowsAtomic(sbCtx, "outgoings", 1, minCandidateRow, 110);
          sheetRow = allocated;
        } catch {
          createUnpinned = true;
          sheetRow = null;
        }
      }
      if (!createUnpinned && sheetRow != null) {
        existingBlank = byRow.get(sheetRow) || null;
      }
    }
    isNewVendor = true;
    const rawScalars = {};
    const { customFormulas, cellNotes: existingBlankNotes } = hydrateEntityFormulasAndNotes_(existingBlank || {}, {
      entityType: "outgoing_item",
      ymLookup: ymLookups.Outgoings,
    });
    const r0 = sheetRow != null ? sheetRow - 1 : 12;
    applyNormalizedCellWrite_(rawScalars, customFormulas, "0", "Outgoings", r0, 0, sanitizeFormulaInput(String(categoryName || "")));
    applyNormalizedCellWrite_(rawScalars, customFormulas, "1", "Outgoings", r0, 1, sanitizeFormulaInput(String(vatCharged || "No")));
    applyNormalizedCellWrite_(rawScalars, customFormulas, "2", "Outgoings", r0, 2, "Next");
    applyNormalizedCellWrite_(rawScalars, customFormulas, "3", "Outgoings", r0, 3, "Next");
    applyNormalizedCellWrite_(rawScalars, customFormulas, "4", "Outgoings", r0, 4, "100%");
    applyNormalizedCellWrite_(rawScalars, customFormulas, "5", "Outgoings", r0, 5, "100%");
    const blankSplit = splitEntityFormulasAndNotes({
      entityType: "outgoing_item",
      record: {
        custom_formulas: customFormulas,
        cell_notes: existingBlankNotes,
        field_formulas: existingBlank?.field_formulas,
        field_notes: existingBlank?.field_notes,
      },
      tabName: "Outgoings",
      colToYm: ymLookups.Outgoings.colToYm,
    });
    const basePayload = {
      client_id: sbCtx.clientId,
      client_name: sbCtx.clientName,
      section: "contractor",
      sort_order: existingBlank?.sort_order ?? (sheetRow != null ? sheetRow : maxSortOrder + 1),
      sheet_row_num: sheetRow,
      name: String(categoryName || "").trim(),
      vat_applicable: String(vatCharged || "No").trim() || "No",
      invoice_timing: "Next",
      payment_timing: "Next",
      delivery_pct: 1,
      is_hidden: String(categoryName || "").trim().toLowerCase() === "hide",
      is_system_row: false,
      monthly_amounts: existingBlank?.monthly_amounts || {},
      monthly_ym_amounts: existingBlank?.monthly_ym_amounts || {},
      fy_totals: existingBlank?.fy_totals || {},
      raw_scalars: rawScalars,
      custom_formulas: customFormulas,
      cell_notes: existingBlankNotes,
      field_formulas: blankSplit.fieldFormulas,
      field_notes: blankSplit.fieldNotes,
    };
    if (existingBlank?.id) {
      const { data: upd, error: uErr } = await supabase.from("pulse_outgoing_items").update(basePayload).eq("id", existingBlank.id).select("*").single();
      if (uErr) throw new Error(`Failed initializing contractor row ${sheetRow}: ${uErr.message}`);
      matchedItem = upd;
    } else {
      const { data: ins, error: iErr } = await supabase.from("pulse_outgoing_items").insert(basePayload).select("*").single();
      if (iErr) throw new Error(`Failed inserting contractor row ${sheetRow ?? "unpinned"}: ${iErr.message}`);
      matchedItem = ins;
    }
  }

  const matchedMonthly = resolveSemanticMonthlyColMap_(matchedItem, "monthly_ym_amounts", "monthly_amounts", ymLookups.Outgoings.ymToCol);
  const { customFormulas: hydratedMatchedF, cellNotes: hydratedMatchedNotes } = hydrateEntityFormulasAndNotes_(matchedItem, {
    entityType: "outgoing_item",
    ymLookup: ymLookups.Outgoings,
  });
  const existingYmAmounts = matchedItem?.monthly_ym_amounts && typeof matchedItem.monthly_ym_amounts === "object"
    ? { ...matchedItem.monthly_ym_amounts }
    : {};
  const existingFieldNotes = matchedItem?.field_notes && typeof matchedItem.field_notes === "object"
    ? { ...matchedItem.field_notes }
    : {};
  const existingValue = isOutOfWindowYm
    ? parseNumericOrDefault_(existingYmAmounts[ymKey], 0)
    : parseNumericOrDefault_(matchedMonthly?.[String(colIdx)], 0);
  const existingNote = isOutOfWindowYm
    ? String(existingFieldNotes[`ym:${ymKey}`] || "")
    : String(hydratedMatchedNotes?.[String(colIdx)] || "");
  const { topNote, blocks: existingBlocks } = parseOutgoingsNotePartsLocal_(existingNote);
  const placeholderBlocks = existingBlocks.filter((b) => isPlaceholderExpense(b.appId, b.description, b.status));
  const nonPlaceholderBlocks = existingBlocks.filter((b) => !isPlaceholderExpense(b.appId, b.description, b.status));

  const placedAmount = parseFloat(amount) || 0;
  const newBlock = {
    appId: transactionId || `EXP-${Date.now()}`,
    amount: placedAmount,
    status: status ? String(status).trim() : "",
    recDate: recDate ? String(recDate).trim() : "",
    payDate: payDate ? String(payDate).trim() : "",
    description: description ? String(description).trim() : "",
  };

  let resultingBlocks = [];
  const placementMode = mode || "add_alongside";
  if (placementMode === "replace") {
    resultingBlocks = [...nonPlaceholderBlocks, newBlock];
  } else if (placementMode === "use_up") {
    let remainingToDeduct = placedAmount;
    const reducedPlaceholders = [];
    for (const pb of placeholderBlocks) {
      const pbAmount = parseFloat(String(pb.amount)) || 0;
      const used = Math.min(remainingToDeduct, pbAmount);
      const newAmount = Math.round((pbAmount - used) * 100) / 100;
      remainingToDeduct -= used;
      if (newAmount > 0.004) {
        reducedPlaceholders.push({ ...pb, amount: newAmount });
      }
    }
    resultingBlocks = [...nonPlaceholderBlocks, ...reducedPlaceholders, newBlock];
  } else {
    const existingIndex = existingBlocks.findIndex((b) => b.appId && b.appId === newBlock.appId);
    if (existingIndex >= 0) {
      resultingBlocks = [...existingBlocks];
      resultingBlocks[existingIndex] = newBlock;
    } else {
      resultingBlocks = [...existingBlocks, newBlock];
    }
  }

  const newValue = Math.round(resultingBlocks.reduce((sum, b) => sum + (parseFloat(String(b.amount)) || 0), 0) * 100) / 100;
  const newNote = formatOutgoingsNoteBlocksLocal_(topNote, resultingBlocks, { blankLineBeforeBlocks: true, normalizeDates: false });

  if (isOutOfWindowYm) {
    existingYmAmounts[ymKey] = newValue;
    if (newNote) existingFieldNotes[`ym:${ymKey}`] = newNote;
    else delete existingFieldNotes[`ym:${ymKey}`];
    const { error: updErr } = await supabase
      .from("pulse_outgoing_items")
      .update({
        monthly_ym_amounts: existingYmAmounts,
        field_notes: existingFieldNotes,
      })
      .eq("id", matchedItem.id)
      .eq("client_id", sbCtx.clientId);
    if (updErr) throw new Error(`Failed saving out-of-window Outgoings expense (${ymKey}): ${updErr.message}`);

    const oowNonPhIds = [
      ...new Set(
        resultingBlocks
          .filter((b) => b.appId && !isPlaceholderExpense(b.appId, b.description, b.status))
          .map((b) => String(b.appId).trim())
      ),
    ];
    const oowAccCostFkByExtId = new Map();
    if (oowNonPhIds.length > 0) {
      const variants = [...new Set(oowNonPhIds.flatMap((id) => [id, id.toLowerCase(), id.toUpperCase()]))];
      for (let i = 0; i < variants.length; i += 200) {
        const { data: fastRows, error: fastErr } = await supabase
          .from("accounting_direct_costs")
          .select("id, external_id")
          .eq("client_id", sbCtx.clientId)
          .in("external_id", variants.slice(i, i + 200));
        if (fastErr) throw new Error(`Failed loading accounting_direct_costs FKs (${ymKey}): ${fastErr.message}`);
        for (const r of fastRows || []) {
          const k = String(r.external_id || "").trim().toLowerCase();
          if (k) oowAccCostFkByExtId.set(k, r.id);
        }
      }
    }

    const ceInserts = resultingBlocks.map((b, idx) => {
      const isPh = isPlaceholderExpense(b.appId, b.description, b.status);
      const extIdStr = String(b.appId || "");
      const extKeyLower = extIdStr.trim().toLowerCase();
      return {
        client_id: sbCtx.clientId,
        client_name: sbCtx.clientName,
        outgoing_item_id: matchedItem.id,
        accounting_direct_cost_id: !isPh && extKeyLower ? (oowAccCostFkByExtId.get(extKeyLower) || null) : null,
        entry_type: isPh ? "placeholder" : "bill",
        sheet_row_num: sheetRow,
        sheet_col_idx: null,
        period_ym: ymKey,
        block_order: idx,
        external_app_id: extIdStr,
        amount: parseFloat(String(b.amount)) || 0,
        status: String(b.status || ""),
        received_date: String(b.recDate || ""),
        payment_date: String(b.payDate || ""),
        description: String(b.description || ""),
        is_placeholder: isPh,
        raw_block: `{App ID: ${b.appId || ""}}{Amt: £${(parseFloat(String(b.amount)) || 0).toFixed(2)}}{Status: ${b.status || ""}}{Rec date: ${b.recDate || ""}}{Pay date: ${b.payDate || ""}}{Description: ${b.description || ""}}`,
      };
    });
    await preserveContractorEntriesPhase1Meta({ supabase, clientId: sbCtx.clientId, entriesToInsert: ceInserts });
    const { data: prevOowRows, error: snapOowErr } = await fetchAllPagedRows((from, to) =>
      supabase
        .from("pulse_contractor_entries")
        .select("*")
        .eq("client_id", sbCtx.clientId)
        .eq("outgoing_item_id", matchedItem.id)
        .eq("period_ym", ymKey)
        .order("id", { ascending: true })
        .range(from, to)
    );
    if (snapOowErr) throw new Error(`Failed snapshotting out-of-window contractor entries (${ymKey}): ${snapOowErr.message}`);
    const { error: delCeErr } = await supabase
      .from("pulse_contractor_entries")
      .delete()
      .eq("client_id", sbCtx.clientId)
      .eq("outgoing_item_id", matchedItem.id)
      .eq("period_ym", ymKey);
    if (delCeErr) throw new Error(`Failed clearing out-of-window contractor entries (${ymKey}): ${delCeErr.message}`);
    if (ceInserts.length > 0) {
      const { error: ceErr } = await supabase.from("pulse_contractor_entries").insert(ceInserts);
      if (ceErr) {
        if (Array.isArray(prevOowRows) && prevOowRows.length > 0) {
          for (let i = 0; i < prevOowRows.length; i += 200) {
            const { error: rbOowErr } = await supabase
              .from("pulse_contractor_entries")
              .upsert(prevOowRows.slice(i, i + 200), { onConflict: "id" });
            if (rbOowErr) {
              console.warn(`[relationalWorkspaceOutgoingsService] Rollback restore warning (${ymKey}):`, rbOowErr.message);
            }
          }
        }
        throw new Error(`Failed syncing out-of-window contractor entries (${ymKey}): ${ceErr.message}`);
      }
    }
    await commitDirectRelationalProjectionToEngine_(sbCtx, ["Outgoings", "OutgNotes"], {
      notesChangedTabs: ["Outgoings"],
      allowClearAllNotesTabs: !newNote ? ["Outgoings"] : [],
      skipPrimaryRelationalInputsSync: true,
      deferComparisonRecompute: true,
    });
    return {
      handled: true,
      sheetRow,
      colLetter: "",
      periodYm: ymKey,
      newValue,
      prevValue: existingValue,
      isNewVendor,
      mode: placementMode,
      resultingBlocks,
      outgoingItemUuid: matchedItem.id,
      clientName: sbCtx.clientName,
      masterSheetId: sbCtx.masterSheetId,
    };
  }

  const monthlyMap = resolveSemanticMonthlyColMap_(matchedItem, "monthly_ym_amounts", "monthly_amounts", ymLookups.Outgoings.ymToCol);
  const { customFormulas, cellNotes: notesMap } = hydrateEntityFormulasAndNotes_(matchedItem, {
    entityType: "outgoing_item",
    ymLookup: ymLookups.Outgoings,
  });
  const r0WriteExp = sheetRow != null ? sheetRow - 1 : 12;
  applyNormalizedCellWrite_(monthlyMap, customFormulas, String(colIdx), "Outgoings", r0WriteExp, colIdx, newValue);
  if (newNote) notesMap[String(colIdx)] = newNote;
  else delete notesMap[String(colIdx)];

  const split = splitEntityFormulasAndNotes({
    entityType: "outgoing_item",
    record: {
      custom_formulas: customFormulas,
      cell_notes: notesMap,
      field_formulas: matchedItem.field_formulas,
      field_notes: matchedItem.field_notes,
    },
    tabName: "Outgoings",
    colToYm: ymLookups.Outgoings.colToYm,
  });

  const { error: updErr } = await supabase
    .from("pulse_outgoing_items")
    .update({
      monthly_amounts: monthlyMap,
      monthly_ym_amounts: mergePreservedOutOfWindowYmMap_(matchedItem.monthly_ym_amounts, convertColMapToYmMap(monthlyMap, ymLookups.Outgoings.colToYm), ymLookups.Outgoings.ymToCol),
      fy_totals: computeOutgoingFyTotals_(monthlyMap, matchedItem?.fy_totals, sheetRow),
      custom_formulas: customFormulas,
      cell_notes: notesMap,
      field_formulas: split.fieldFormulas,
      field_notes: split.fieldNotes,
    })
    .eq("id", matchedItem.id)
    .eq("client_id", sbCtx.clientId);
  if (updErr) throw new Error(`Failed saving Outgoings expense row ${sheetRow}: ${updErr.message}`);

  await syncOutgoingsContractorEntriesForCells_(
    supabase,
    sbCtx,
    ymLookups,
    [{ outgoingItemId: matchedItem.id, rowNum: sheetRow, colIdx, noteStr: newNote, customFormula: "" }],
    headerRow
  );
  const cosRes = await recomputeMakingUpCosNotesForCols_(supabase, sbCtx, ymLookups, [colIdx]);
  if (cosRes?.cosNoteChanged) {
    await commitDirectRelationalProjectionToEngine_(sbCtx, ["Outgoings", "OutgNotes"], {
      notesChangedTabs: ["Outgoings"],
      allowClearAllNotesTabs: !newNote ? ["Outgoings"] : [],
      skipPrimaryRelationalInputsSync: true,
      deferComparisonRecompute: true,
      skipPureRelationalRecalc: true,
    });
  } else {
    scheduleBackgroundClientRecompute_(sbCtx);
  }

  return {
    handled: true,
    sheetRow,
    colLetter,
    newValue,
    prevValue: existingValue,
    isNewVendor,
    mode: placementMode,
    resultingBlocks,
    outgoingItemUuid: matchedItem.id,
    clientName: sbCtx.clientName,
    masterSheetId: sbCtx.masterSheetId,
  };
}

// ============================================================================
// PROACTIVE QUICK-FIX DIRECT WRITERS (PART-PAID DATE & P&L OUTGOINGS PROVISION)
// ============================================================================

export async function updatePartPaidDateDirect({
  clientName,
  clientSheetId,
  itemType,
  rowNumber,
  slot,
  jobUuid = null,
  invoiceUuid = null,
  outgoingItemUuid = null,
  periodYm = "",
  sendDate,
  cellCoord,
  appId,
  formattedNewDate,
  parsedNewDate,
  timestamp,
  userEmail = "user",
}) {
  const sbCtx = await resolveDirectWriteContext_({ spreadsheetId: clientSheetId, clientName });
  if (!sbCtx?.clientId || sbCtx.clientMode !== "supabase" || sbCtx.clientComputeMode !== "native" || sbCtx.jobsWriteMode !== "relational_direct") {
    return { handled: false };
  }

  const supabase = getSupabaseAdmin();

  if (itemType === "invoice") {
    if (!isDirectRelationalWriteEnabled(sbCtx, "jobs")) return { handled: false };
    let invRow = null;
    let job = null;

    if (invoiceUuid && UUID_REGEX.test(String(invoiceUuid))) {
      const { data: dInv } = await supabase
        .from("pulse_job_invoices")
        .select("*")
        .eq("client_id", sbCtx.clientId)
        .eq("id", invoiceUuid)
        .maybeSingle();
      if (dInv?.id && dInv.job_id) {
        const { data: dJob } = await supabase
          .from("pulse_jobs")
          .select("*")
          .eq("client_id", sbCtx.clientId)
          .eq("id", dInv.job_id)
          .maybeSingle();
        if (dJob?.id) {
          invRow = dInv;
          job = dJob;
        }
      }
    }

    const parsedSlot = parseInt(slot, 10);
    const parsedRowNum = parseInt(rowNumber, 10);
    if (!invRow && parsedSlot >= 1 && parsedSlot <= 3) {
      if (jobUuid && UUID_REGEX.test(String(jobUuid))) {
        const { data: dJob } = await supabase
          .from("pulse_jobs")
          .select("*")
          .eq("client_id", sbCtx.clientId)
          .eq("id", jobUuid)
          .maybeSingle();
        job = dJob;
      } else if (!Number.isNaN(parsedRowNum) && parsedRowNum >= 2) {
        const { data: cands } = await supabase
          .from("pulse_jobs")
          .select("*")
          .eq("client_id", sbCtx.clientId)
          .eq("tab_type", "confirmed")
          .lte("sheet_row_num", parsedRowNum)
          .order("sheet_row_num", { ascending: false })
          .limit(1);
        const c = cands?.[0];
        if (c && parsedRowNum <= Number(c.sheet_row_num) + Math.max(0, Number(c.sheet_child_row_count) || 0)) {
          job = c;
        }
      }
      const parsedJobRow = job?.id ? parseValidSheetRow_(job.sheet_row_num) : null;
      if (job?.id && parsedJobRow !== null) {
        const targetOffset = !Number.isNaN(parsedRowNum) && parsedRowNum >= parsedJobRow
          ? parsedRowNum - parsedJobRow
          : 0;
        const { data: queried } = await supabase
          .from("pulse_job_invoices")
          .select("*")
          .eq("client_id", sbCtx.clientId)
          .eq("job_id", job.id)
          .eq("row_offset", targetOffset)
          .eq("slot_index", parsedSlot - 1)
          .maybeSingle();
        invRow = queried;
      } else if (job?.id && parsedJobRow === null) {
        const { data: cands } = await fetchAllPagedRows(() =>
          supabase
            .from("pulse_job_invoices")
            .select("*")
            .eq("client_id", sbCtx.clientId)
            .eq("job_id", job.id)
            .eq("slot_index", parsedSlot - 1)
            .ilike("status", "%balance%")
            .order("id", { ascending: true })
        );
        const cleanSend = String(sendDate || "").trim().toLowerCase();
        invRow =
          (cands || []).find((cand) => (cleanSend ? String(cand.send_date || "").trim().toLowerCase() === cleanSend : false)) ||
          ((cands || []).length === 1 ? cands[0] : null);
      }
    }

    if (!invRow && !Number.isNaN(parsedRowNum) && parsedRowNum >= 2 && parsedSlot >= 1 && parsedSlot <= 3) {
      const { data: layoutInv } = await supabase
        .from("pulse_sheet_bridge_layout_map")
        .select("entity_id, parent_entity_id")
        .eq("client_id", sbCtx.clientId)
        .eq("tab_name", "Confirmed")
        .eq("entity_type", "job_invoice")
        .eq("sheet_row_num", parsedRowNum)
        .eq("slot_index", parsedSlot - 1)
        .maybeSingle();
      if (layoutInv?.entity_id) {
        const { data: dInv } = await supabase
          .from("pulse_job_invoices")
          .select("*")
          .eq("client_id", sbCtx.clientId)
          .eq("id", layoutInv.entity_id)
          .maybeSingle();
        if (dInv?.id && dInv.job_id) {
          const { data: dJob } = await supabase
            .from("pulse_jobs")
            .select("*")
            .eq("client_id", sbCtx.clientId)
            .eq("id", dInv.job_id)
            .maybeSingle();
          if (dJob?.id) {
            invRow = dInv;
            job = dJob;
          }
        }
      }
    }

    if (!invRow && parsedSlot >= 1 && parsedSlot <= 3) {
      const { data: partPaidInvs } = await fetchAllPagedRows(() =>
        supabase
          .from("pulse_job_invoices")
          .select("*")
          .eq("client_id", sbCtx.clientId)
          .eq("slot_index", parsedSlot - 1)
          .ilike("status", "%balance%")
          .order("id", { ascending: true })
      );
      const cleanSend = String(sendDate || "").trim().toLowerCase();
      const matched = (partPaidInvs || []).find((cand) =>
        cleanSend ? String(cand.send_date || "").trim().toLowerCase() === cleanSend : false
      ) || ((partPaidInvs || []).length === 1 ? partPaidInvs[0] : null);
      if (matched?.id && matched.job_id) {
        const { data: dJob } = await supabase
          .from("pulse_jobs")
          .select("*")
          .eq("client_id", sbCtx.clientId)
          .eq("id", matched.job_id)
          .maybeSingle();
        if (dJob?.id) {
          invRow = matched;
          job = dJob;
        }
      }
    }

    if (!invRow?.id || !job?.id) return { handled: false };
    const { parseConfirmedDate_ } = await import("./proactiveChecks.js");
    const parsedSendDate = parseConfirmedDate_(sendDate || invRow.send_date) || new Date();
    const newDaysToPay = Math.max(0, Math.round((parsedNewDate.getTime() - parsedSendDate.getTime()) / 86400000));
    const effectiveSlot = Number(invRow.slot_index || 0) + 1;
    const parsedJobRowFinal = parseValidSheetRow_(job.sheet_row_num);
    const effectiveRow =
      parsedJobRowFinal !== null
        ? parsedJobRowFinal + Number(invRow.row_offset || 0)
        : !Number.isNaN(parsedRowNum) && parsedRowNum >= 2
          ? parsedRowNum
          : null;
    const auditNote = `${timestamp}: Expected payment date adjusted to ${formattedNewDate} (${newDaysToPay} days to pay) by ${userEmail || "user"}.`;

    const rawCells = Array.isArray(invRow.raw_cells) ? [...invRow.raw_cells] : [invRow.amount ?? "", invRow.invoice_ref || "", invRow.send_date || "", invRow.days_to_pay ?? 30, invRow.status || "", invRow.of_which_recharged || "", invRow.cost_month || ""];
    while (rawCells.length < 7) rawCells.push("");
    rawCells[3] = newDaysToPay;

    const customFormulas = invRow.custom_formulas && typeof invRow.custom_formulas === "object" ? { ...invRow.custom_formulas } : {};
    delete customFormulas["3"];
    const cellNotes = invRow.cell_notes && typeof invRow.cell_notes === "object" ? { ...invRow.cell_notes } : {};
    cellNotes["3"] = auditNote;

    const cleanedFieldFormulas =
      invRow.field_formulas && typeof invRow.field_formulas === "object" ? { ...invRow.field_formulas } : {};
    delete cleanedFieldFormulas.days_to_pay;

    const invSplit = splitEntityFormulasAndNotes({
      entityType: "job_invoice",
      record: { ...invRow, field_formulas: cleanedFieldFormulas, custom_formulas: customFormulas, cell_notes: cellNotes },
      tabName: "Confirmed",
    });
    /** @type {Record<string, any>} */
    const nextFieldFormulas = { ...invSplit.fieldFormulas };
    delete nextFieldFormulas.days_to_pay;

    let nextSemanticFormulas =
      invRow.semantic_formulas && typeof invRow.semantic_formulas === "object" ? { ...invRow.semantic_formulas } : {};
    if (Object.prototype.hasOwnProperty.call(nextSemanticFormulas, "days_to_pay")) {
      delete nextSemanticFormulas.days_to_pay;
    }
    if (nextSemanticFormulas._exact && typeof nextSemanticFormulas._exact === "object") {
      nextSemanticFormulas._exact = { ...nextSemanticFormulas._exact };
      delete nextSemanticFormulas._exact.days_to_pay;
    }
    if (nextSemanticFormulas._computed && typeof nextSemanticFormulas._computed === "object") {
      nextSemanticFormulas._computed = { ...nextSemanticFormulas._computed };
      delete nextSemanticFormulas._computed.days_to_pay;
    }

    const { error: updErr } = await supabase
      .from("pulse_job_invoices")
      .update({
        days_to_pay: newDaysToPay,
        raw_cells: rawCells,
        custom_formulas: customFormulas,
        cell_notes: cellNotes,
        field_formulas: nextFieldFormulas,
        field_notes: invSplit.fieldNotes,
        semantic_formulas: nextSemanticFormulas,
      })
      .eq("id", invRow.id)
      .eq("client_id", sbCtx.clientId);
    if (updErr) throw new Error(`Failed updating part-paid invoice date: ${updErr.message}`);

    await syncJobBridgeLayoutAfterDirectWrite(supabase, sbCtx, { tabName: "Confirmed", jobId: job.id, repackSlots: false });
    await commitDirectRelationalProjectionToEngine_(sbCtx, ["Confirmed"], {
      notesChangedTabs: ["Confirmed"],
      allowClearAllNotesTabs: ["Confirmed"],
      deferComparisonRecompute: true,
    });

    return {
      handled: true,
      itemType: "invoice",
      newDaysToPay,
      rowNumber: effectiveRow,
      slot: effectiveSlot,
      clientName: sbCtx.clientName,
      masterSheetId: sbCtx.masterSheetId,
    };
  }

  if (itemType === "expense") {
    if (!isDirectRelationalWriteEnabled(sbCtx, "inputs")) return { handled: false };
    const ymLookups = await loadClientYmLookups_(sbCtx, supabase);

    let rowNum = NaN;
    let colIdx = NaN;
    let resolvedUuid = outgoingItemUuid || null;

    if (outgoingItemUuid) {
      const anchor = await resolveAuthoritativeInputAnchor({
        spreadsheetId: clientSheetId,
        clientName: sbCtx.clientName,
        entityType: "outgoing_item",
        entityUuid: outgoingItemUuid,
      });
      if (anchor?.rowNum) rowNum = anchor.rowNum;
      if (anchor?.entityUuid) resolvedUuid = anchor.entityUuid;
    }
    if (periodYm) {
      colIdx = resolveMonthlyColIdx_(periodYm, ymLookups.Outgoings.ymToCol);
    }
    if (cellCoord) {
      const coordMatch = String(cellCoord).trim().match(/^([A-Z]{1,2})(\d{1,3})$/i);
      if (!coordMatch) throw new Error(`Invalid cell coordinate: ${cellCoord}`);
      if (Number.isNaN(rowNum)) rowNum = parseInt(coordMatch[2], 10);
      if (Number.isNaN(colIdx)) colIdx = colLetterToNum(coordMatch[1].toUpperCase()) - 1;
    }
    if ((Number.isNaN(rowNum) || Number.isNaN(colIdx)) && appId) {
      const { data: ceRows } = await supabase
        .from("pulse_contractor_entries")
        .select("outgoing_item_id, period_ym, sheet_row_num, sheet_col_idx, status")
        .eq("client_id", sbCtx.clientId)
        .eq("external_app_id", String(appId).trim())
        .limit(20);
      const candidates = (ceRows || []).filter((r) => r?.outgoing_item_id);
      const ceMatch =
        (!Number.isNaN(rowNum) &&
          candidates.find((r) => Number(r.sheet_row_num) === rowNum && String(r.status || "").toLowerCase().includes("balance"))) ||
        (!Number.isNaN(rowNum) && candidates.find((r) => Number(r.sheet_row_num) === rowNum)) ||
        candidates.find((r) => String(r.status || "").toLowerCase().includes("balance")) ||
        candidates[0] ||
        null;
      if (ceMatch) {
        if (!resolvedUuid) resolvedUuid = ceMatch.outgoing_item_id;
        if (Number.isNaN(rowNum) && ceMatch.sheet_row_num !== null && ceMatch.sheet_row_num !== undefined && ceMatch.sheet_row_num !== "" && Number.isInteger(Number(ceMatch.sheet_row_num))) {
          rowNum = Number(ceMatch.sheet_row_num);
        }
        if (Number.isNaN(colIdx) && ceMatch.period_ym) {
          colIdx = resolveMonthlyColIdx_(ceMatch.period_ym, ymLookups.Outgoings.ymToCol);
        }
        if (Number.isNaN(colIdx) && Number.isInteger(Number(ceMatch.sheet_col_idx))) {
          colIdx = Number(ceMatch.sheet_col_idx);
        }
      }
    }
    const hasValidUuid = Boolean(resolvedUuid && UUID_REGEX.test(resolvedUuid));
    if (Number.isNaN(colIdx) || !OUTGOINGS_MONTHLY_COL_SET.has(colIdx) || (!hasValidUuid && (Number.isNaN(rowNum) || rowNum < 12 || rowNum > 228))) {
      throw new Error(`Invalid Outgoings row/column for part-paid date update`);
    }

    const isPureEntityPartPaid = resolveStage2WriteMode_(sbCtx) === "pure_entity";
    const [{ data: item, error: fetchErr }, bpRes] = await Promise.all([
      hasValidUuid
        ? supabase.from("pulse_outgoing_items").select("*").eq("client_id", sbCtx.clientId).eq("id", resolvedUuid).maybeSingle()
        : supabase.from("pulse_outgoing_items").select("*").eq("client_id", sbCtx.clientId).eq("sheet_row_num", rowNum).maybeSingle(),
      isPureEntityPartPaid ? Promise.resolve({ data: null }) : getLiveClientTabGrid_(sbCtx, "Outgoings"),
    ]);
    const bp = bpRes?.data || null;
    if (fetchErr || !item?.id) return { handled: false };
    if (item.sheet_row_num !== null && item.sheet_row_num !== undefined && item.sheet_row_num !== "" && Number.isInteger(Number(item.sheet_row_num))) {
      rowNum = Number(item.sheet_row_num);
    } else {
      rowNum = NaN;
    }
    if (!Number.isNaN(rowNum) && (rowNum < 12 || rowNum > 228)) {
      throw new Error(`Invalid Outgoings row/column for part-paid date update`);
    }

    const headerRow = isPureEntityPartPaid
      ? buildOutgoingsHeaderRowFromLookups_(ymLookups)
      : (Array.isArray(bp?.values_grid?.[0]) ? bp.values_grid[0] : []);
    const { customFormulas: itemFormulas, cellNotes: notesMap } = hydrateEntityFormulasAndNotes_(item, {
      entityType: "outgoing_item",
      ymLookup: ymLookups.Outgoings,
    });
    const currentNote = String(notesMap[String(colIdx)] || "");
    let updatedNote = currentNote;
    if (appId && updatedNote.includes(appId)) {
      const blocks = updatedNote.split(/(?=\{App ID:)/i);
      const hasBalanceStatus = blocks.some((b) => b.includes(appId) && (b.toLowerCase().includes("balance") || b.toLowerCase().includes("part-paid (balance)")));
      const newBlocks = blocks.map((b) => {
        if (b.includes(appId)) {
          if (!hasBalanceStatus || b.toLowerCase().includes("balance") || b.toLowerCase().includes("part-paid (balance)")) {
            if (/\{Pay date:\s*[^}]*\}/i.test(b)) {
              return b.replace(/\{Pay date:\s*[^}]*\}/i, `{Pay date: ${formattedNewDate}}`);
            }
            return `${b}{Pay date: ${formattedNewDate}}`;
          }
        }
        return b;
      });
      updatedNote = newBlocks.join("");
    } else if (/\{Pay date:\s*[^}]*\}/i.test(updatedNote)) {
      updatedNote = updatedNote.replace(/\{Pay date:\s*[^}]*\}/i, `{Pay date: ${formattedNewDate}}`);
    } else {
      updatedNote = `${updatedNote}\n\n[${timestamp}]: Expected pay date adjusted to ${formattedNewDate} by ${userEmail || "user"}.`;
    }

    notesMap[String(colIdx)] = updatedNote;
    const split = splitEntityFormulasAndNotes({
      entityType: "outgoing_item",
      record: {
        custom_formulas: itemFormulas,
        cell_notes: notesMap,
        field_formulas: item.field_formulas,
        field_notes: item.field_notes,
      },
      tabName: "Outgoings",
      colToYm: ymLookups.Outgoings.colToYm,
    });

    const { error: updErr } = await supabase
      .from("pulse_outgoing_items")
      .update({
        cell_notes: notesMap,
        custom_formulas: itemFormulas,
        field_formulas: split.fieldFormulas,
        field_notes: split.fieldNotes,
      })
      .eq("id", item.id)
      .eq("client_id", sbCtx.clientId);
    if (updErr) throw new Error(`Failed updating Outgoings part-paid date note: ${updErr.message}`);

    if ((Number.isInteger(rowNum) && rowNum >= 13 && rowNum <= 111) || item.section === "contractor" || item.section === "making_up_cos") {
      await syncOutgoingsContractorEntriesForCells_(
        supabase,
        sbCtx,
        ymLookups,
        [{ outgoingItemId: item.id, rowNum: Number.isInteger(rowNum) ? rowNum : null, colIdx, noteStr: updatedNote, customFormula: "" }],
        headerRow
      );
    }

    await commitDirectRelationalProjectionToEngine_(sbCtx, ["Outgoings", "OutgNotes"], {
      notesChangedTabs: ["Outgoings"],
      allowClearAllNotesTabs: ["Outgoings"],
      skipPrimaryRelationalInputsSync: true,
      deferComparisonRecompute: true,
    });

    return {
      handled: true,
      itemType: "expense",
      cellCoord: Number.isInteger(rowNum) ? `${colIdxToLetter_(colIdx)}${rowNum}` : null,
      clientName: sbCtx.clientName,
      masterSheetId: sbCtx.masterSheetId,
    };
  }

  return { handled: false };
}

export async function provisionPlCategoryInOutgoingsDirect({
  clientSheetId,
  clientName,
  categoryName,
  isDeliveryExpense = false,
  masterSheetId = null,
  options = {},
}) {
  const sbCtx = await resolveDirectWriteContext_({ spreadsheetId: clientSheetId, clientName });
  if (!isDirectRelationalWriteEnabled(sbCtx, "inputs")) return { handled: false };

  const cleanName = String(categoryName || "").replace(/^\d+\s*[-–]\s*/, "").trim();
  const normClean = cleanName.toLowerCase();
  if (!cleanName || normClean === "recharged expenses (forecast)" || normClean === "recharged expenses recovery") {
    return { handled: true, result: null };
  }

  const MIN_CATEGORY_ROW = 126;
  const MAX_CATEGORY_ROW = 223;
  const supabase = getSupabaseAdmin();
  const isPureEntityCat = resolveStage2WriteMode_(sbCtx) === "pure_entity";
  const [ymLookups, { data: rows124, error: qErr }, bpRes] = await Promise.all([
    loadClientYmLookups_(sbCtx, supabase),
    fetchAllPagedRows((from, to) =>
      supabase
        .from("pulse_outgoing_items")
        .select("*")
        .eq("client_id", sbCtx.clientId)
        .or(`section.eq.expense,and(sheet_row_num.gte.124,sheet_row_num.lte.${MAX_CATEGORY_ROW + 2})`)
        .order("sheet_row_num", { ascending: true })
        .order("id", { ascending: true })
        .range(from, to)
    ),
    isPureEntityCat ? Promise.resolve({ data: null }) : getLiveClientTabGrid_(sbCtx, "Outgoings", { includeNotes: true }),
  ]);
  const bp = bpRes?.data || null;
  if (qErr) throw new Error(`Failed scanning Outgoings expense rows: ${qErr.message}`);

  const rowMap = new Map(
    (rows124 || [])
      .filter((r) => r.sheet_row_num != null && Number.isInteger(Number(r.sheet_row_num)))
      .map((r) => [Number(r.sheet_row_num), r])
  );
  const existingCats = new Set();
  const populatedCategoryRows = [];
  for (const rItem of rows124 || []) {
    const raw = String(rItem?.name || "").trim();
    const lower = raw.toLowerCase();
    const rn = rItem?.sheet_row_num != null ? Number(rItem.sheet_row_num) : null;
    if (
      raw &&
      !raw.startsWith("#") &&
      !lower.includes("#n/a") &&
      !lower.startsWith("total") &&
      !lower.startsWith("---") &&
      !lower.startsWith("===") &&
      lower !== "other expenses" &&
      lower !== "recharged expenses (forecast)" &&
      lower !== "recharged expenses recovery"
    ) {
      const norm = raw.replace(/^\d+\s*[-–]\s*/, "").toLowerCase().trim();
      existingCats.add(norm);
      if (rn !== null && rn >= MIN_CATEGORY_ROW && rn <= MAX_CATEGORY_ROW) {
        populatedCategoryRows.push(rn);
      }
    }
  }
  if (existingCats.has(normClean)) {
    return { handled: true, result: { alreadyExisted: true } };
  }

  const maxUsedCategoryRow = populatedCategoryRows.length > 0 ? Math.max(...populatedCategoryRows) : MIN_CATEGORY_ROW - 1;
  const targetSheetRow = maxUsedCategoryRow + 1;
  if (targetSheetRow > MAX_CATEGORY_ROW) {
    return { handled: true, result: null };
  }

  const prefetched = /** @type {any} */ (options)?.prefetched || null;
  let vatSetting = "Yes";
  const resolvedMasterCtx = masterSheetId
    ? await resolveSupabaseSheetContext({ spreadsheetId: masterSheetId, clientName: sbCtx.clientName }).catch(() => null)
    : sbCtx;

  if (Array.isArray(prefetched?.jnlsRows)) {
    const matchingTxns = matchJournalTransactionsForCategory_(
      prefetched.jnlsRows,
      normClean,
      (r) => r?.[6],
      (r) => r?.[1]
    );
    if (matchingTxns.length > 0) {
      const hasVat = matchingTxns.some((r) => Math.abs(parseFloat(String(r[3] || "0").replace(/[£$€,\s]/g, "")) || 0) > 0.001);
      vatSetting = hasVat ? "Yes" : "No";
    }
  } else if (masterSheetId && resolvedMasterCtx?.masterMode === "supabase") {
    const { data: jnls } = await fetchAllPagedRows(() =>
      supabase
        .from("accounting_direct_costs")
        .select("account_name, description, vat_amount")
        .eq("client_id", sbCtx.clientId)
        .order("id", { ascending: true })
    );
    const matchingTxns = matchJournalTransactionsForCategory_(
      jnls || [],
      normClean,
      (r) => r?.account_name,
      (r) => r?.description
    );
    if (matchingTxns.length > 0) {
      const hasVat = matchingTxns.some((r) => Math.abs(Number(r.vat_amount) || 0) > 0.001);
      vatSetting = hasVat ? "Yes" : "No";
    }
  }

  let computedPL = null;
  const outHeaders =
    prefetched?.outHeaders ||
    bp?.values_grid?.[0] ||
    (isPureEntityCat ? buildOutgoingsHeaderRowFromLookups_(ymLookups) : []);
  let templateRow = Array.isArray(prefetched?.templateRow) && prefetched.templateRow.length > 0 ? prefetched.templateRow : null;
  if (!templateRow) {
    const hasBpFormulas =
      Array.isArray(bp?.formulas_grid?.[125]) &&
      bp.formulas_grid[125].some((v) => typeof v === "string" && v.trim().startsWith("="));
    if (hasBpFormulas) {
      templateRow = bp.formulas_grid[125];
    } else {
      const r126Formulas = rowMap.get(126)?.custom_formulas && typeof rowMap.get(126).custom_formulas === "object"
        ? rowMap.get(126).custom_formulas
        : {};
      templateRow = new Array(50).fill("");
      for (const [k, v] of Object.entries(r126Formulas)) {
        const ci = parseInt(k, 10);
        if (Number.isInteger(ci) && ci >= 0 && ci < 60 && typeof v === "string" && v.trim().startsWith("=")) {
          templateRow[ci] = v;
        }
      }
      if (!String(templateRow[19] || "").trim().startsWith("=")) templateRow[19] = "=SUM(G126:R126)";
      if (!String(templateRow[34] || "").trim().startsWith("=")) templateRow[34] = "=SUM(V126:AG126)";
      if (!String(templateRow[49] || "").trim().startsWith("=")) templateRow[49] = "=SUM(AK126:AV126)";
    }
  }
  if (masterSheetId && Array.isArray(outHeaders) && outHeaders.length > 0 && Array.isArray(templateRow)) {
    let plAppRows = prefetched?.plAppRows ?? null;
    let plCompRows = prefetched?.plCompRows ?? null;
    if ((plAppRows === null || plCompRows === null) && resolvedMasterCtx?.masterMode === "supabase") {
      if (resolvedMasterCtx.masterComputeMode === "native") {
        try {
          const { loadPersistedOrEvaluateMasterComparisonTab } = await import("./nativeMasterComparisonService.js");
          if (plCompRows === null) {
            const plCompNat = await loadPersistedOrEvaluateMasterComparisonTab(resolvedMasterCtx, "PLComp").catch(() => null);
            if (Array.isArray(plCompNat) && plCompNat.length > 0) plCompRows = plCompNat;
          }
        } catch { }
      }
      if (plAppRows === null) {
        try {
          const { preloadClientRelationalMasterBundle, buildBaseRawMasterTabsFromBundle } = await import("./relationalMasterService.js");
          const mBundle = await preloadClientRelationalMasterBundle(resolvedMasterCtx, { source: "db", tabs: ["PLFromApp"] });
          const rawTabs = mBundle ? buildBaseRawMasterTabsFromBundle(mBundle, ["PLFromApp"]) : null;
          if (Array.isArray(rawTabs?.PLFromApp) && rawTabs.PLFromApp.length > 0) {
            plAppRows = rawTabs.PLFromApp;
          }
        } catch { }
      }
      if (plAppRows === null) plAppRows = [];
      if (plCompRows === null) plCompRows = [];
    }
    if (Array.isArray(plAppRows) && Array.isArray(plCompRows)) {
      try {
        const { computeOutgoingsPLRowValues_ } = await import("./proactiveChecks.js");
        computedPL = computeOutgoingsPLRowValues_(cleanName, targetSheetRow, plAppRows, plCompRows, outHeaders, templateRow);
      } catch (plErr) {
        console.warn(`[Outgoings Provision Direct] Could not compute P&L amounts for "${cleanName}":`, plErr.message);
      }
    }
  }

  const existingRow = rowMap.get(targetSheetRow) || null;
  const r0 = targetSheetRow - 1;
  const rawScalars = {};
  const { customFormulas: existingFormulas, cellNotes: existingNotes } = hydrateEntityFormulasAndNotes_(existingRow || {}, {
    entityType: "outgoing_item",
    ymLookup: ymLookups.Outgoings,
  });
  const customFormulas = {};
  const monthlyAmounts = {};
  const fyTotals = existingRow?.fy_totals && typeof existingRow.fy_totals === "object" ? { ...existingRow.fy_totals } : {};
  const OUTG_FY_COL_TO_IDX = { 19: "1", 34: "2", 49: "3" };

  const metaCells = [sanitizeFormulaInput(cleanName), vatSetting, "Curr", "Curr", isDeliveryExpense ? "100%" : "0%", "100%"];
  metaCells.forEach((v, c) => {
    applyNormalizedCellWrite_(rawScalars, customFormulas, String(c), "Outgoings", r0, c, v);
  });
  if (computedPL && Array.isArray(computedPL.rowValues)) {
    for (let i = 0; i < computedPL.rowValues.length; i++) {
      const c = 6 + i;
      const val = computedPL.rowValues[i];
      if (OUTGOINGS_MONTHLY_COL_SET.has(c)) {
        applyNormalizedCellWrite_(monthlyAmounts, customFormulas, String(c), "Outgoings", r0, c, val);
      } else if (OUTG_FY_COL_TO_IDX[c]) {
        const fyKey = OUTG_FY_COL_TO_IDX[c];
        if (typeof val === "string" && val.trim().startsWith("=")) {
          customFormulas[String(c)] = val.trim();
          delete customFormulas[`fg:${c}`];
        } else if (val !== "" && val !== null && val !== undefined) {
          fyTotals[fyKey] = val;
        }
      }
    }
  }

  for (const [fKey, fVal] of Object.entries(existingFormulas)) {
    if (!Object.prototype.hasOwnProperty.call(customFormulas, fKey)) {
      const colIdxNum = parseInt(fKey.replace(/^fg:/, ""), 10);
      if (!OUTGOINGS_MONTHLY_COL_SET.has(colIdxNum) && colIdxNum > 5 && !OUTG_FY_COL_TO_IDX[colIdxNum]) {
        customFormulas[fKey] = fVal;
      }
    }
  }

  const split = splitEntityFormulasAndNotes({
    entityType: "outgoing_item",
    record: {
      custom_formulas: customFormulas,
      cell_notes: existingNotes,
      field_formulas: existingRow?.field_formulas,
      field_notes: existingRow?.field_notes,
    },
    tabName: "Outgoings",
    colToYm: ymLookups.Outgoings.colToYm,
  });

  const payload = {
    client_id: sbCtx.clientId,
    client_name: sbCtx.clientName,
    section: "expense",
    sort_order: existingRow?.sort_order ?? targetSheetRow,
    sheet_row_num: targetSheetRow,
    name: cleanName,
    vat_applicable: vatSetting,
    invoice_timing: "Curr",
    payment_timing: "Curr",
    delivery_pct: isDeliveryExpense ? 1 : 0,
    is_hidden: cleanName.toLowerCase() === "hide",
    is_system_row: false,
    monthly_amounts: monthlyAmounts,
    monthly_ym_amounts: mergePreservedOutOfWindowYmMap_(
      existingRow?.monthly_ym_amounts,
      convertColMapToYmMap(monthlyAmounts, ymLookups.Outgoings.colToYm),
      ymLookups.Outgoings.ymToCol
    ),
    fy_totals: fyTotals,
    raw_scalars: rawScalars,
    custom_formulas: customFormulas,
    cell_notes: existingNotes,
    field_formulas: split.fieldFormulas,
    field_notes: split.fieldNotes,
  };

  if (existingRow?.id) {
    const { error: uErr } = await supabase.from("pulse_outgoing_items").update(payload).eq("id", existingRow.id).eq("client_id", sbCtx.clientId);
    if (uErr) throw new Error(`Failed updating provisioned Outgoings row ${targetSheetRow}: ${uErr.message}`);
  } else {
    const { error: iErr } = await supabase.from("pulse_outgoing_items").insert(payload);
    if (iErr) throw new Error(`Failed inserting provisioned Outgoings row ${targetSheetRow}: ${iErr.message}`);
  }

  await commitDirectRelationalProjectionToEngine_(sbCtx, ["Outgoings"], {
    deferBackgroundRecompute: resolvedMasterCtx?.masterMode === "supabase",
    skipPrimaryRelationalInputsSync: true,
    deferComparisonRecompute: true,
    skipComparisonRecompute: Boolean(/** @type {any} */ (options)?.skipComparisonRecompute),
  });

  return {
    handled: true,
    result: { targetSheetRow, cleanName, vatSetting },
  };
}

export async function verifyInvoiceSlotDirect({
  clientSheetId,
  clientName,
  rowNum,
  jobUuid = null,
  invoiceUuid = null,
  invoiceRef,
  tabName = "Confirmed",
}) {
  const sbCtx = await resolveDirectWriteContext_({ spreadsheetId: clientSheetId, clientName });
  if (!isDirectRelationalWriteEnabled(sbCtx, "jobs")) return { handled: false };

  const targetTab = String(tabName || "Confirmed").trim();
  if (targetTab !== "Confirmed" && targetTab !== "Pipeline") return { handled: false };

  const supabase = getSupabaseAdmin();
  const tabType = targetTab === "Pipeline" ? "pipeline" : "confirmed";
  const cleanTargetRef = String(invoiceRef || "").trim().toLowerCase();
  const parsedRowNum = rowNum ? parseInt(rowNum, 10) : null;

  const [{ data: tabJobs, error: jErr }, { data: invs, error: iErr }] = await Promise.all([
    fetchAllPagedRows(() =>
      supabase
        .from("pulse_jobs")
        .select("id, tab_type, sheet_row_num, customer_name, job_name, project_code")
        .eq("client_id", sbCtx.clientId)
        .eq("tab_type", tabType)
        .order("id", { ascending: true })
    ),
    fetchAllPagedRows(() =>
      supabase
        .from("pulse_job_invoices")
        .select("*")
        .eq("client_id", sbCtx.clientId)
        .order("id", { ascending: true })
    ),
  ]);
  if (jErr || iErr) return { handled: false };

  const jobById = new Map((tabJobs || []).map((j) => [j.id, j]));
  const rowOfCand = (inv) => {
    const pRow = parseValidSheetRow_(jobById.get(inv.job_id)?.sheet_row_num);
    return pRow !== null ? pRow + Number(inv.row_offset || 0) : null;
  };
  const candidates = (invs || [])
    .filter((inv) => jobById.has(inv.job_id) && String(inv.invoice_ref || "").trim().toLowerCase() === cleanTargetRef)
    .sort((a, b) => {
      const ra = rowOfCand(a) ?? 999999;
      const rb = rowOfCand(b) ?? 999999;
      if (ra !== rb) return ra - rb;
      return Number(a.slot_index || 0) - Number(b.slot_index || 0);
    });
  let matched = null;
  if (invoiceUuid) matched = candidates.find((c) => c.id === invoiceUuid) || null;
  if (!matched && jobUuid) matched = candidates.find((c) => c.job_id === jobUuid) || null;
  if (!matched && parsedRowNum && !Number.isNaN(parsedRowNum)) {
    matched = candidates.find((c) => rowOfCand(c) === parsedRowNum) || null;
    if (!matched) {
      let bestDist = Infinity;
      for (const c of candidates) {
        const cr = rowOfCand(c);
        if (cr === null) continue;
        const dist = Math.abs(cr - parsedRowNum);
        if (dist <= 35 && dist < bestDist) {
          bestDist = dist;
          matched = c;
        }
      }
    }
  }
  if (!matched) matched = candidates[0] || null;

  if (!matched) {
    return {
      handled: true,
      payload: {
        success: true,
        found: false,
        message: `Invoice reference "${invoiceRef}" was not found on ${targetTab}.`,
      },
    };
  }
  const job = jobById.get(matched.job_id);
  const parentRow = parseValidSheetRow_(job.sheet_row_num);
  const liveRowNum = parentRow !== null ? parentRow + Number(matched.row_offset || 0) : null;
  const isConfTab = targetTab === "Confirmed";
  return {
    handled: true,
    payload: {
      success: true,
      found: true,
      jobUuid: job.id,
      invoiceUuid: matched.id,
      liveRowNum,
      liveSlotNum: Number(matched.slot_index || 0) + 1,
      liveClient: String(job.customer_name || "").trim(),
      liveJobName: String(job.job_name || "").trim(),
      liveProjectCode: String(job.project_code || "").trim(),
      liveAmount: matched.amount ?? "",
      liveSentDate: String(matched.send_date || "").trim(),
      liveStatus: canonicalizeInvoiceStatus(matched.status) || "",
      liveOfWhichRechgd: isConfTab ? (matched.of_which_recharged || "") : "",
      liveCostMonth: isConfTab ? String(matched.cost_month || "").trim() : "",
      rowShifted: Boolean(parsedRowNum && liveRowNum !== null && liveRowNum !== parsedRowNum),
    },
  };
}

export async function verifyExpenseInPulseDirect({
  clientSheetId,
  clientName,
  expRef,
  rowNum,
  endClientName = "",
  jobName = "",
}) {
  const sbCtx = await resolveDirectWriteContext_({ spreadsheetId: clientSheetId, clientName });
  if (!sbCtx?.clientId || sbCtx.clientMode !== "supabase" || sbCtx.clientComputeMode !== "native" || sbCtx.jobsWriteMode !== "relational_direct") {
    return { handled: false };
  }
  if (!isDirectRelationalWriteEnabled(sbCtx, "jobs") || !isDirectRelationalWriteEnabled(sbCtx, "inputs")) {
    return { handled: false };
  }

  const supabase = getSupabaseAdmin();
  const cleanTargetRef = String(expRef || "").trim().toLowerCase();
  const parsedRowNum = rowNum ? parseInt(rowNum, 10) : null;
  const expectOutgoingsOnly = String(endClientName || "").trim().toLowerCase() === "outgoings" && !parsedRowNum;

  if (!expectOutgoingsOnly) {
    const [{ data: confJobs }, { data: exps }] = await Promise.all([
      fetchAllPagedRows(() =>
        supabase
          .from("pulse_jobs")
          .select("id, sheet_row_num, customer_name, job_name, project_code")
          .eq("client_id", sbCtx.clientId)
          .eq("tab_type", "confirmed")
          .order("id", { ascending: true })
      ),
      fetchAllPagedRows(() =>
        supabase
          .from("pulse_job_expenses")
          .select("*")
          .eq("client_id", sbCtx.clientId)
          .order("id", { ascending: true })
      ),
    ]);
    const jobById = new Map((confJobs || []).map((j) => [j.id, j]));
    const rowOfCand = (exp) => {
      const pRow = parseValidSheetRow_(jobById.get(exp.job_id)?.sheet_row_num);
      return pRow !== null ? pRow + Number(exp.row_offset || 0) : null;
    };
    const candidates = (exps || [])
      .filter((e) => jobById.has(e.job_id) && String(e.external_app_id || "").trim().toLowerCase() === cleanTargetRef)
      .sort((a, b) => {
        const ra = rowOfCand(a) ?? 999999;
        const rb = rowOfCand(b) ?? 999999;
        if (ra !== rb) return ra - rb;
        return Number(a.slot_index || 0) - Number(b.slot_index || 0);
      });
    let matched = null;
    if (parsedRowNum && !Number.isNaN(parsedRowNum)) {
      matched = candidates.find((c) => rowOfCand(c) === parsedRowNum) || null;
      if (!matched) {
        let bestDist = Infinity;
        for (const c of candidates) {
          const cr = rowOfCand(c);
          if (cr === null) continue;
          const dist = Math.abs(cr - parsedRowNum);
          if (dist <= 35 && dist < bestDist) {
            bestDist = dist;
            matched = c;
          }
        }
      }
    }
    if (!matched) matched = candidates[0] || null;
    if (matched) {
      const job = jobById.get(matched.job_id);
      const parentRow = parseValidSheetRow_(job.sheet_row_num);
      const liveRowNum = parentRow !== null ? parentRow + Number(matched.row_offset || 0) : null;
      return {
        handled: true,
        payload: {
          success: true,
          found: true,
          locationType: "confirmed",
          jobUuid: job.id,
          expenseUuid: matched.id,
          liveRowNum,
          liveSlotNum: Number(matched.slot_index || 0) + 1,
          liveClient: String(job.customer_name || endClientName || "").trim(),
          liveJobName: String(job.job_name || jobName || "").trim(),
          liveProjectCode: String(job.project_code || "").trim(),
          liveDescription: String(matched.description || "").trim(),
          liveAmount: matched.amount ?? "",
          liveDate: String(matched.received_date || "").trim(),
          liveStatus: String(matched.status || "").trim(),
          rowShifted: Boolean(parsedRowNum && liveRowNum !== null && liveRowNum !== parsedRowNum),
        },
      };
    }
  }

  const ymLookups = await loadClientYmLookups_(sbCtx, supabase);
  const { data: ogItems } = await fetchAllPagedRows((from, to) =>
    supabase
      .from("pulse_outgoing_items")
      .select("*")
      .eq("client_id", sbCtx.clientId)
      .or("section.in.(contractor,expense,making_up_cos),and(sheet_row_num.gte.13,sheet_row_num.lte.229)")
      .order("sheet_row_num", { ascending: true })
      .order("id", { ascending: true })
      .range(from, to)
  );

  for (const item of ogItems || []) {
    const sheetRow =
      item.sheet_row_num !== null && item.sheet_row_num !== undefined && item.sheet_row_num !== ""
        ? Number(item.sheet_row_num)
        : null;
    if (sheetRow !== null && sheetRow > 111 && sheetRow < 124) continue;
    const categoryName = String(item.name || item.raw_scalars?.["1"] || jobName || "").trim();
    const fieldNotes = item.field_notes && typeof item.field_notes === "object" ? item.field_notes : {};
    const cellNotes = item.cell_notes && typeof item.cell_notes === "object" ? item.cell_notes : {};
    const colSet = new Set(OUTGOINGS_MONTHLY_COL_SET);
    for (const colStr of Object.keys(cellNotes)) {
      const ci = parseInt(colStr, 10);
      if (!Number.isNaN(ci) && ci >= 6) colSet.add(ci);
    }
    for (const ymKey of Object.keys(fieldNotes)) {
      const cleanYm = ymKey.startsWith("ym:") ? ymKey.slice(3) : ymKey.startsWith("note:") ? ymKey.slice(5) : ymKey;
      const ci = ymLookups.Outgoings.ymToCol.get(cleanYm);
      if (Number.isInteger(ci) && ci >= 6) colSet.add(ci);
    }
    const sortedCols = Array.from(colSet).sort((a, b) => a - b);
    for (const colIdx of sortedCols) {
      const ym = ymLookups.Outgoings.colToYm.get(colIdx) || "";
      const note =
        (ym && (fieldNotes[`ym:${ym}`] || fieldNotes[ym] || fieldNotes[`note:${ym}`])) ||
        cellNotes[String(colIdx)] ||
        "";
      if (!note || !/\{app\s*id:/i.test(String(note))) continue;
      const parts = parseOutgoingsNotePartsLocal_(note);
      const matchedBlock = parts.blocks.find((b) => String(b.appId || "").trim().toLowerCase() === cleanTargetRef);
      if (matchedBlock) {
        const remainingBlocks = parts.blocks.filter((b) => String(b.appId || "").trim().toLowerCase() !== cleanTargetRef);
        const colLetter = colIdxToLetter_(colIdx);
        const monthLabel = ym ? formatOutgoingsHeaderLabel_([], colIdx, ym) : colLetter;
        return {
          handled: true,
          payload: {
            success: true,
            found: true,
            locationType: "outgoings",
            outgoingItemUuid: item.id,
            periodYm: ym,
            sheetRow,
            colLetter,
            categoryName: categoryName || String(jobName || "Overheads").trim(),
            monthLabel: monthLabel || colLetter,
            topNote: parts.topNote || "",
            remainingBlocks,
            removedBlock: matchedBlock,
          },
        };
      }
    }
  }

  return {
    handled: true,
    payload: {
      success: true,
      found: false,
      message: `Expense reference "${expRef}" was not found in Pulse.`,
    },
  };
}
