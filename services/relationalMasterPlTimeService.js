/**
 * ============================================================================
 * PULSE PHASE 10 STAGE 1: PURE RELATIONAL MASTER PLCOMP, TIMECOMP & OUTGOINGS
 * ============================================================================
 * Evaluates Master Sheet comparison tabs (`PLComp`, `TimeComp`, `Outgoings`)
 * directly from normalized SQL tables (`accounting_pl_lines`,
 * `time_entries_raw`, `pulse_master_sync_configs`, `pulse_recon_configs`,
 * `pulse_outgoing_items`, `pulse_client_input_rollups`, `tenant_key_info`)
 * with 100% verbatim Google Sheets formula parity (`Rule 14`), without calling
 * virtual sheet blueprints or `master_sheet_grids`.
 * ============================================================================
 */

import { getSupabaseAdmin } from "./supabaseClient.js";
import { resolveSupabaseSheetContext } from "./masterEngineService.js";
import {
  preloadClientRelationalMasterBundle,
  synthesizePlLineRow,
  synthesizeTimeEntryRow,
} from "./relationalMasterService.js";
import {
  preloadClientRelationalInputsBundle,
  reconstructRelationalTabFromBundle,
} from "./relationalInputsService.js";
import { loadTenantKeyInfo, patchMasterGridsFromTenantKeyInfo } from "./tenantKeyInfoService.js";
import { loadTenantReconMeta } from "./stage6SchemaStatus.js";
import {
  compactGrid2D,
  eomonthSerial,
  getCell,
  gsEq,
  gsValEq,
  isBlankCell,
  matchInRow0,
  serialToYMD,
  setCell,
  toNumOrNull,
  toNumOrZero,
  toSerialOrNull,
  ymdToSerial,
} from "./utils/sheetPrimitives.js";
import {
  CASHFLOW_ONLY_RECON_CATEGORIES,
  isInvalidPlExpenseLabel,
  normalizePlCategoryKey,
} from "./utils/plCategoryHelpers.js";
import {
  normalizeDepreciationTreatmentConfig,
  parseFyStartMonth1,
  resolveMonthlyDepreciationForYm,
} from "../utils/depreciationTreatmentHelpers.js";

if (typeof window !== "undefined") {
  throw new Error(
    "SECURITY VIOLATION: services/relationalMasterPlTimeService.js must never run in browser code."
  );
}

export const STAGE1_RELATIONAL_COMP_TABS = Object.freeze(["PLComp", "TimeComp", "Outgoings"]);

function clone2D_(grid) {
  if (!Array.isArray(grid)) return [];
  return grid.map((r) => (Array.isArray(r) ? [...r] : []));
}

function applySparseCells_(grid, extraCells = []) {
  if (!Array.isArray(extraCells)) return;
  for (const cell of extraCells) {
    if (!cell) continue;
    let r;
    let c;
    let v;
    if (Array.isArray(cell)) {
      if (cell.length < 3) continue;
      [r, c, v] = cell;
    } else {
      r = cell.r;
      c = cell.c;
      v = cell.v;
    }
    if (!Number.isInteger(r) || !Number.isInteger(c)) continue;
    if (r < 0 || c < 0 || r >= 10000 || c >= 500) continue;
    while (grid.length <= r) grid.push([]);
    while (grid[r].length <= c) grid[r].push("");
    grid[r][c] = v ?? "";
  }
}

function seedPLCompFromMeta_(meta = {}) {
  const colsAtoE = Array.isArray(meta.seedColsAtoE) ? meta.seedColsAtoE : [];
  const totalRows = Math.max(colsAtoE.length, meta.rowCount || 0, 1);
  const grid = Array.from({ length: totalRows }, () => []);
  for (let r = 0; r < colsAtoE.length; r++) {
    const row = Array.isArray(colsAtoE[r]) ? colsAtoE[r] : [];
    for (let c = 0; c < row.length; c++) {
      grid[r][c] = row[c];
    }
  }
  if (Array.isArray(meta.headerRow)) {
    for (let c = 0; c < meta.headerRow.length; c++) {
      grid[0][c] = meta.headerRow[c];
    }
  }
  applySparseCells_(grid, meta.extraCells);
  return grid;
}

export function hasTimeCompIncludeColumn_(tcGrid = []) {
  if (!Array.isArray(tcGrid) || tcGrid.length === 0) return false;
  if (String(tcGrid?.[7]?.[4] ?? "").trim() !== "") return true;
  const maxR = Number.isInteger(/** @type {any} */ (tcGrid)._maxStaffRow0)
    ? Math.min(/** @type {any} */ (tcGrid)._maxStaffRow0, tcGrid.length - 1)
    : Math.max(61, Math.min(tcGrid.length - 1, 61));
  for (let r0 = 11; r0 <= maxR; r0++) {
    const v = tcGrid?.[r0]?.[4];
    if (v === true || v === false) return true;
    const s = String(v ?? "").trim().toUpperCase();
    if (s === "TRUE" || s === "FALSE") return true;
  }
  return false;
}

export function isTimeCompStaffRowIncluded_(row, { hasIncludeColumn = true } = {}) {
  if (!Array.isArray(row) || isBlankCell(row[0])) return false;
  const v = row[4];
  if (v === true || String(v ?? "").trim().toUpperCase() === "TRUE") return true;
  if (v === false || String(v ?? "").trim().toUpperCase() === "FALSE") return false;
  return !hasIncludeColumn;
}

function seedTimeCompFromMeta_(meta = {}, timeEntries = []) {
  const headerRows = Array.isArray(meta.headerRows) ? meta.headerRows : [];
  const staffRows = (timeEntries || []).filter((e) => e.entry_kind === "staff_config");
  const extraTail = Array.isArray(meta.extraRowsAfter62) ? meta.extraRowsAfter62 : [];
  let maxRow = Math.max(headerRows.length, 11, meta.rowCount || 0);
  for (const sr of staffRows) {
    if (Number(sr.sheet_row_num) > maxRow) maxRow = Number(sr.sheet_row_num);
  }
  const grid = Array.from({ length: maxRow }, () => []);
  for (let r = 0; r < headerRows.length; r++) {
    grid[r] = Array.isArray(headerRows[r]) ? [...headerRows[r]] : [];
  }
  if (
    Array.isArray(grid[7]) &&
    String(grid[7][1] ?? "").trim() !== "" &&
    String(grid[7][4] ?? "").trim() === ""
  ) {
    while (grid[7].length < 5) grid[7].push("");
    grid[7][4] = "Incl?";
  }
  let lastStaffR0 = 61;
  let nextOverflowR0 = 62;
  const pinnedStaff = [];
  const overflowStaff = [];
  for (const sr of staffRows) {
    const rn = Number(sr?.sheet_row_num);
    if (Number.isInteger(rn) && rn >= 12 && rn <= 62) {
      pinnedStaff.push({ sr, r0: rn - 1 });
    } else if (sr?.staff_name || (Array.isArray(sr?.raw_row) && sr.raw_row[0])) {
      overflowStaff.push(sr);
    }
  }
  for (const { sr, r0 } of pinnedStaff) {
    while (grid.length <= r0) grid.push([]);
    grid[r0] = synthesizeTimeEntryRow(sr);
    if (r0 > lastStaffR0) lastStaffR0 = r0;
  }
  for (const sr of overflowStaff) {
    const explicitRn = Number(sr?.sheet_row_num);
    const targetR0 =
      Number.isInteger(explicitRn) && explicitRn > 62 && !grid[explicitRn - 1]?.length
        ? explicitRn - 1
        : nextOverflowR0;
    while (grid.length <= targetR0) grid.push([]);
    grid[targetR0] = synthesizeTimeEntryRow(sr);
    nextOverflowR0 = Math.max(nextOverflowR0, targetR0 + 1);
    if (targetR0 > lastStaffR0) lastStaffR0 = targetR0;
  }
  const tailStartR0 = Math.max(62, lastStaffR0 + 1);
  for (let i = 0; i < extraTail.length; i++) {
    const r0 = tailStartR0 + i;
    while (grid.length <= r0) grid.push([]);
    if (Array.isArray(extraTail[i]) && extraTail[i].length > 0) {
      grid[r0] = [...extraTail[i]];
    }
  }
  /** @type {any} */ (grid)._maxStaffRow0 = Math.max(61, lastStaffR0);
  return grid;
}

function orderSourceTabRows_(headers = [], records = [], sourceTab = "PLFromApp") {
  const filtered = (records || []).filter((r) => (r.source_tab || "PLFromApp") === sourceTab);
  const rows = [];
  if (Array.isArray(headers) && headers.length > 0) rows.push([...headers]);
  let maxRow = rows.length;
  for (const r of filtered) {
    const rn = Number(r?.sheet_row_num);
    if (Number.isInteger(rn) && rn > maxRow) maxRow = rn;
  }
  while (rows.length < maxRow) rows.push([]);
  let nextAppendR0 = 1;
  for (const rec of filtered) {
    const rn = Number(rec?.sheet_row_num);
    const rawRow = synthesizePlLineRow(rec);
    if (Number.isInteger(rn) && rn >= 2) {
      const r0 = rn - 1;
      rows[r0] = rawRow;
      if (r0 + 1 > nextAppendR0) nextAppendR0 = r0 + 1;
    } else {
      while (nextAppendR0 < rows.length && Array.isArray(rows[nextAppendR0]) && rows[nextAppendR0].length > 0) {
        nextAppendR0++;
      }
      while (rows.length <= nextAppendR0) rows.push([]);
      rows[nextAppendR0] = rawRow;
      nextAppendR0++;
    }
  }
  return rows;
}

async function resolveCtxAndKeyInfo_(ctxOrClientName, { masterBundle = null, tki = null } = {}) {
  const ctx =
    ctxOrClientName && typeof ctxOrClientName === "object" && ctxOrClientName.clientId
      ? ctxOrClientName
      : await resolveSupabaseSheetContext({ clientName: String(ctxOrClientName || "") });
  if (!ctx?.clientId) throw new Error("Valid client context is required.");
  const supabase = getSupabaseAdmin();
  const resolvedTki =
    tki !== null
      ? tki
      : await loadTenantKeyInfo(ctx.clientId, { supabase }).catch(() => null);
  let keyInfoGrid = [];
  if (resolvedTki) {
    keyInfoGrid = patchMasterGridsFromTenantKeyInfo(resolvedTki, {}).masterKeyInfoGrid;
  }
  return { ctx, supabase, resolvedTki, keyInfoGrid };
}

function networkdaysSerial_(startSerial, endSerial) {
  if (startSerial === null || endSerial === null) return 0;
  const s0 = Math.trunc(startSerial);
  const s1 = Math.trunc(endSerial);
  const sign = s1 >= s0 ? 1 : -1;
  const lo = Math.min(s0, s1);
  const hi = Math.max(s0, s1);
  let count = 0;
  for (let s = lo; s <= hi; s++) {
    const dow = ((s + 6) % 7 + 7) % 7;
    if (dow !== 0 && dow !== 6) count++;
  }
  return count * sign;
}

function firstOfNextMonthSerial_(prevSerial) {
  if (prevSerial === null || prevSerial === "") return null;
  const eo = eomonthSerial(prevSerial, 1);
  if (eo === null || eo === "") return null;
  const ymd = serialToYMD(eo);
  if (!ymd || !ymd.month1) return null;
  return ymdToSerial(ymd.year, ymd.month1, 1);
}

function iferrorDiv_(num, den) {
  const n = toNumOrNull(num);
  const d = toNumOrNull(den);
  if (n === null || d === null || d === 0) return "";
  return n / d;
}

function sumRangeCol_(grid, rStart, rEnd, c0) {
  let total = 0;
  const maxR = Math.min(rEnd, grid.length - 1);
  for (let r0 = rStart; r0 <= maxR; r0++) {
    total += toNumOrZero(getCell(grid, r0, c0));
  }
  return total;
}

function sumRangeColIncluded_(grid, rStart, rEnd, c0, hasIncludeColumn) {
  let total = 0;
  const maxR = Math.min(rEnd, grid.length - 1);
  for (let r0 = rStart; r0 <= maxR; r0++) {
    if (!isTimeCompStaffRowIncluded_(grid[r0], { hasIncludeColumn })) continue;
    total += toNumOrZero(getCell(grid, r0, c0));
  }
  return total;
}

/**
 * Evaluates Master `Outgoings` comparison grid directly from `inputsBundle` +
 * `tenant_key_info` (`KeyInfo!B2`), stamping Row 1 month serials verbatim.
 */
export async function evaluateRelationalMasterOutgoingsDirect(
  ctxOrClientName,
  { masterBundle = null, inputsBundle = null, tki = null, keyInfoGridOverride = null } = {}
) {
  const bundleMaster =
    masterBundle ||
    (await preloadClientRelationalMasterBundle(ctxOrClientName, {
      source: "db",
      tables: [],
    }));
  const { ctx, keyInfoGrid } = await resolveCtxAndKeyInfo_(ctxOrClientName, {
    masterBundle: bundleMaster,
    tki,
  });
  const ki = Array.isArray(keyInfoGridOverride) ? keyInfoGridOverride : keyInfoGrid;

  const resolvedInputs =
    inputsBundle ||
    (await preloadClientRelationalInputsBundle(ctx, {
      includeSalaries: false,
      includeOutgoings: true,
      includeOutgNotes: false,
      includeNbToFind: false,
      includeBudget: false,
      includeCash: false,
    }));
  const outRecon = resolvedInputs ? reconstructRelationalTabFromBundle(resolvedInputs, "Outgoings") : null;
  const outgoings = outRecon
    ? compactGrid2D((outRecon.valuesGrid || []).slice(0, 295).map((r) => (r || []).slice(0, 50)))
    : [];

  const fyStart = toSerialOrNull(getCell(ki, 1, 1)); // KeyInfo!B2
  if (fyStart !== null && outgoings.length > 0) {
    let curr = fyStart;
    const monthCols = [
      6, 7, 8, 9, 10, 11, 12, 13, 14, 15, 16, 17,
      21, 22, 23, 24, 25, 26, 27, 28, 29, 30, 31, 32,
      36, 37, 38, 39, 40, 41, 42, 43, 44, 45, 46, 47,
    ];
    for (let i = 0; i < monthCols.length; i++) {
      const col = monthCols[i];
      if (i > 0) {
        const prevEom = eomonthSerial(curr, 1);
        const { year, month1 } = serialToYMD(prevEom);
        curr = ymdToSerial(year, month1, 1);
      }
      setCell(outgoings, 0, col, curr);
    }
  }

  return {
    grid: compactGrid2D(outgoings),
    fyStart,
  };
}

/**
 * Evaluates Master `PLComp` comparison grid directly from `accounting_pl_lines`,
 * `pulse_recon_configs.pl_adds_grid`, `pulse_master_sync_configs.pl_comp_meta`,
 * and `tenant_key_info` with 100% verbatim formula parity (`evaluateKeyInfoAndPLComp`).
 */
export async function evaluateRelationalPLCompDirect(
  ctxOrClientName,
  { masterBundle = null, reconPlAddsGrid = null, tki = null, keyInfoGridOverride = null } = {}
) {
  const bundleMaster =
    masterBundle ||
    (await preloadClientRelationalMasterBundle(ctxOrClientName, {
      source: "db",
      tabs: ["PLFromApp", "Year0PLFromApp"],
    }));
  const { ctx, supabase, resolvedTki, keyInfoGrid } = await resolveCtxAndKeyInfo_(ctxOrClientName, {
    masterBundle: bundleMaster,
    tki,
  });
  const cfg = bundleMaster?.config || {};
  const ki = clone2D_(Array.isArray(keyInfoGridOverride) ? keyInfoGridOverride : keyInfoGrid);
  const tkiAccMap =
    !Array.isArray(keyInfoGridOverride) && resolvedTki?.accounting_category_mappings && typeof resolvedTki.accounting_category_mappings === "object"
      ? resolvedTki.accounting_category_mappings
      : null;

  let plAdds = Array.isArray(reconPlAddsGrid) && reconPlAddsGrid.length > 0 ? clone2D_(reconPlAddsGrid) : null;
  if (!plAdds && supabase) {
    const { checkStage4SchemaStatus } = await import("./stage4SchemaStatus.js");
    const s4 = await checkStage4SchemaStatus({ supabase });
    const loadAllPlAdjustments = async () => {
      if (!s4?.reconNormalizedReady) return [];
      const out = [];
      for (let from = 0; ; from += 1000) {
        const { data, error } = await supabase
          .from("pulse_pl_adjustments")
          .select("month_key, period_ym, line_order, account_name, amount, raw_amount")
          .eq("client_id", ctx.clientId)
          .order("line_order", { ascending: true })
          .order("id", { ascending: true })
          .range(from, from + 999);
        if (error) throw new Error(`pulse_pl_adjustments query failed: ${error.message}`);
        if (!Array.isArray(data) || data.length === 0) break;
        out.push(...data);
        if (data.length < 1000) break;
      }
      return out;
    };
    const [rCfg, adjRows, periodRows] = await Promise.all([
      loadTenantReconMeta(ctx, { supabase }).catch(() => ({})),
      loadAllPlAdjustments(),
      (async () => {
        try {
          const { data } = await supabase
            .from("bank_recon_periods")
            .select("month_key, col_count, pl_adds_json")
            .eq("client_id", ctx.clientId)
            .order("month_key", { ascending: true })
            .limit(200);
          return Array.isArray(data) ? data : [];
        } catch {
          return [];
        }
      })(),
    ]);
    const { rebuildReconPlAddsGridFromPeriods, buildPlAddsGridFromAdjustments, hasValidPlAddsHeaderRow } = await import("./relationalReconService.js");
    if (adjRows.length > 0) {
      const built = buildPlAddsGridFromAdjustments({
        plAdjustments: adjRows,
        plAddsGridFallback: Array.isArray(rCfg?.pl_adds_grid) ? rCfg.pl_adds_grid : [],
        dataGrid: Array.isArray(rCfg?.data_grid) ? rCfg.data_grid : [],
        periods: periodRows,
      });
      if (built.length > 0) plAdds = built;
    }
    if (!plAdds) {
      if (periodRows.length > 0) {
        const rebuilt = rebuildReconPlAddsGridFromPeriods({
          plAddsGrid: Array.isArray(rCfg?.pl_adds_grid) ? rCfg.pl_adds_grid : [],
          dataGrid: Array.isArray(rCfg?.data_grid) ? rCfg.data_grid : [],
          periods: periodRows,
        });
        plAdds = rebuilt.length > 0 ? rebuilt : [];
      } else if (Array.isArray(rCfg?.pl_adds_grid) && (hasValidPlAddsHeaderRow(rCfg.pl_adds_grid) || rCfg.pl_adds_grid.length > 0)) {
        plAdds = compactGrid2D(rCfg.pl_adds_grid);
      }
    }
  }
  if (!plAdds) {
    plAdds = clone2D_(cfg.master_pl_adds_grid || []);
  }

  const plLines = Array.isArray(bundleMaster?.accountingPlLines) ? bundleMaster.accountingPlLines : [];
  const plFromApp = orderSourceTabRows_(cfg.pl_headers || [], plLines, "PLFromApp");
  const year0PL = orderSourceTabRows_(cfg.year0_pl_headers || [], plLines, "Year0PLFromApp");
  const plComp = seedPLCompFromMeta_(cfg.pl_comp_meta || {});

  // Unique categories from {Year0PLFromApp!A:A; PLFromApp!A:A} matching KeyInfo!BE2:BE
  const seenCats = new Set();
  const uniquePlCategories = [];
  for (const srcGrid of [year0PL, plFromApp]) {
    if (!Array.isArray(srcGrid)) continue;
    for (let r = 0; r < srcGrid.length; r++) {
      const v = getCell(srcGrid, r, 0);
      if (isBlankCell(v) || v === 0 || v === "0") continue;
      const key = String(v).trim().toLowerCase();
      if (!seenCats.has(key)) {
        seenCats.add(key);
        uniquePlCategories.push(v);
      }
    }
  }

  if (!Array.isArray(plComp) || plComp.length === 0 || !Array.isArray(plFromApp)) {
    return {
      grid: compactGrid2D(plComp),
      uniquePlCategories,
      isFourBlockStaff: false,
      usesKeyInfoBAMapping: false,
    };
  }

  // Row 1 month headers F1:K1, M1:R1, T1:Y1 = PLFromApp!H1:M1 (cols 7..12)
  for (let i = 0; i < 6; i++) {
    const mHdr = getCell(plFromApp, 0, 7 + i);
    setCell(plComp, 0, 5 + i, mHdr);
    setCell(plComp, 0, 12 + i, mHdr);
    setCell(plComp, 0, 19 + i, mHdr);
  }

  const lookupMatrix = (matrixGrid, catName, monthHdr) => {
    if (isBlankCell(catName) || isBlankCell(monthHdr) || !Array.isArray(matrixGrid) || !matrixGrid[0]) return "";
    const colIdx = matchInRow0(monthHdr, matrixGrid[0]);
    if (colIdx < 0) return "";
    for (let r = 0; r < matrixGrid.length; r++) {
      if (gsValEq(getCell(matrixGrid, r, 0), catName)) {
        return getCell(matrixGrid, r, colIdx);
      }
    }
    return "";
  };

  const isFourBlockStaff =
    gsEq(getCell(plComp, 5, 0), "NICs") ||
    gsEq(getCell(plComp, 4, 4), "Salaries total");
  const staffTotalRows1 = isFourBlockStaff ? new Set([5, 9, 13, 21]) : new Set([12, 21]);

  const usesKeyInfoBAMapping =
    !gsEq(getCell(plComp, 80, 0), "Ignore") ||
    gsEq(getCell(plComp, 97, 0), "Ignore");

  if (usesKeyInfoBAMapping) {
    const bKeyInfoMap = [
      { plStart: 2, plEnd: 11, kiStart: 19 },
      { plStart: 13, plEnd: 20, kiStart: 35 },
      { plStart: 22, plEnd: 24, kiStart: 50 },
      { plStart: 26, plEnd: 28, kiStart: 54 },
      { plStart: 30, plEnd: 49, kiStart: 59 },
      { plStart: 52, plEnd: 63, kiStart: 81 },
      { plStart: 65, plEnd: 74, kiStart: 101 },
      { plStart: 81, plEnd: 96, kiStart: 2 },
      { plStart: 98, plEnd: 179, kiStart: 128 },
    ];
    for (const blk of bKeyInfoMap) {
      for (let r1 = blk.plStart; r1 <= blk.plEnd; r1++) {
        const kiR1 = blk.kiStart + (r1 - blk.plStart);
        const val = getCell(ki, kiR1 - 1, 52); // KeyInfo!BA
        setCell(plComp, r1 - 1, 1, val);
        if (r1 <= 74 && r1 !== 62 && r1 !== 63 && !staffTotalRows1.has(r1)) {
          setCell(plComp, r1 - 1, 4, val);
        }
      }
    }
  } else {
    const skipERows1 = new Set([5, 9, 12, 13, 21, 25, 29, 50, 51, 62, 63, 64, 75]);
    for (let r1 = 2; r1 <= 74; r1++) {
      if (!skipERows1.has(r1) && !staffTotalRows1.has(r1)) {
        setCell(plComp, r1 - 1, 4, getCell(plComp, r1 - 1, 1));
      }
    }
  }

  // E89+ unmapped PLFromApp categories (also exclude ALL overflow categories in tki.accounting_category_mappings beyond fixed KeyInfo!BA bands)
  const usedBSet = new Set();
  for (let r0 = 0; r0 < plComp.length; r0++) {
    const bVal = getCell(plComp, r0, 1);
    if (!isBlankCell(bVal)) usedBSet.add(String(bVal).trim().toLowerCase());
  }
  if (tkiAccMap && usesKeyInfoBAMapping) {
    for (const arr of Object.values(tkiAccMap)) {
      if (!Array.isArray(arr)) continue;
      for (const c of arr) {
        const s = String(c ?? "").trim();
        if (s) usedBSet.add(s.toLowerCase());
      }
    }
  }
  const unmappedCats = [];
  const unmappedCatSet = new Set();
  for (let r0 = 0; r0 < plFromApp.length; r0++) {
    const aVal = getCell(plFromApp, r0, 0);
    if (isBlankCell(aVal)) continue;
    const aLower = String(aVal).trim().toLowerCase();
    if (!usedBSet.has(aLower)) {
      unmappedCats.push(aVal);
      unmappedCatSet.add(aLower);
    }
  }
  if (Array.isArray(plAdds) && plAdds.length > 1) {
    const usedBNormSet = new Set();
    for (const bKey of usedBSet) {
      const bNorm = normalizePlCategoryKey(bKey);
      if (bNorm) usedBNormSet.add(bNorm);
    }
    for (let r0 = 1; r0 < plAdds.length; r0++) {
      const pCat = String(getCell(plAdds, r0, 0) ?? "").trim();
      if (!pCat || isInvalidPlExpenseLabel(pCat)) continue;
      const pLower = pCat.toLowerCase();
      const pNorm = normalizePlCategoryKey(pCat);
      if (
        CASHFLOW_ONLY_RECON_CATEGORIES.has(pLower) ||
        usedBSet.has(pLower) ||
        (pNorm && usedBNormSet.has(pNorm)) ||
        unmappedCatSet.has(pLower)
      ) {
        continue;
      }
      let hasNonZeroInDisplayedMonths = false;
      for (let m = 0; m < 6; m++) {
        const hdr = getCell(plComp, 0, 5 + m);
        const v = toNumOrZero(lookupMatrix(plAdds, pCat, hdr));
        if (Math.abs(v) > 1e-9) {
          hasNonZeroInDisplayedMonths = true;
          break;
        }
      }
      if (hasNonZeroInDisplayedMonths) {
        unmappedCats.push(pCat);
        unmappedCatSet.add(pLower);
      }
    }
  }
  for (let r0 = 88; r0 < Math.max(plComp.length, 88 + unmappedCats.length); r0++) {
    setCell(plComp, r0, 4, unmappedCats[r0 - 88] ?? "");
  }

  const extraSumForBucket = (bucketKey, slotCap, colOffset = 0, useAdds = false) => {
    const out = [0, 0, 0, 0, 0, 0];
    if (!tkiAccMap || !usesKeyInfoBAMapping) return out;
    const list = Array.isArray(tkiAccMap[bucketKey]) ? tkiAccMap[bucketKey] : [];
    for (let idx = slotCap; idx < list.length; idx++) {
      const cat = String(list[idx] ?? "").trim();
      if (!cat) continue;
      for (let m = 0; m < 6; m++) {
        const hdr = getCell(plComp, 0, 5 + m);
        const fVal = useAdds ? lookupMatrix(plAdds, cat, hdr) : lookupMatrix(plFromApp, cat, hdr);
        out[m] += toNumOrZero(fVal);
      }
    }
    return out;
  };

  /** @type {Array<[number, number, number, string | null, number]>} */
  const simpleBlocks = isFourBlockStaff
    ? [
      [2, 4, 5, null, 0],
      [6, 8, 9, null, 0],
      [10, 12, 13, null, 0],
      [14, 20, 21, "nonCosStaffCosts", 7],
      [22, 24, 25, "corporationTax", 3],
      [52, 61, 62, "nonOperatingIncome", 10],
      [65, 74, 75, "nonOperatingExpenses", 10],
    ]
    : [
      [2, 11, 12, "cosStaffCosts", 10],
      [13, 20, 21, "nonCosStaffCosts", 8],
      [22, 24, 25, "corporationTax", 3],
      [52, 61, 62, "nonOperatingIncome", 10],
      [65, 74, 75, "nonOperatingExpenses", 10],
    ];
  for (const [s1, e1, sum1, bucketKey, slotCap] of simpleBlocks) {
    const sums = [0, 0, 0, 0, 0, 0];
    for (let r1 = s1; r1 <= e1; r1++) {
      const cat = getCell(plComp, r1 - 1, 1);
      for (let m = 0; m < 6; m++) {
        const hdr = getCell(plComp, 0, 5 + m);
        const v = lookupMatrix(plFromApp, cat, hdr);
        setCell(plComp, r1 - 1, 5 + m, v);
        sums[m] += toNumOrZero(v);
      }
    }
    if (bucketKey) {
      const extraSums = extraSumForBucket(bucketKey, slotCap, 0, false);
      for (let m = 0; m < 6; m++) sums[m] += extraSums[m];
    }
    for (let m = 0; m < 6; m++) {
      setCell(plComp, sum1 - 1, 5 + m, sums[m]);
    }
  }

  const evaluateDualRow = (r0, catCol0) => {
    const cat = getCell(plComp, r0, catCol0);
    for (let m = 0; m < 6; m++) {
      const hdr = getCell(plComp, 0, 5 + m);
      const fVal = lookupMatrix(plFromApp, cat, hdr);
      const mVal = lookupMatrix(plAdds, cat, hdr);
      setCell(plComp, r0, 5 + m, fVal);
      setCell(plComp, r0, 12 + m, mVal);
      const hasAny = !isBlankCell(fVal) || !isBlankCell(mVal);
      setCell(plComp, r0, 19 + m, hasAny ? toNumOrZero(fVal) + toNumOrZero(mVal) : 0);
    }
  };

  for (let r1 = 26; r1 <= 28; r1++) evaluateDualRow(r1 - 1, 1);
  const a28Mode = getCell(plComp, 27, 0);
  const a29Fallback = getCell(plComp, 28, 0);
  const depExtraF = extraSumForBucket("depreciation", 3, 0, false);
  const depExtraM = extraSumForBucket("depreciation", 3, 0, true);
  const depFyStartM1 = parseFyStartMonth1(resolvedTki?.fy_start_date || getCell(ki, 1, 1));
  const depConfig = normalizeDepreciationTreatmentConfig(cfg?.depreciation_treatment, {
    plCompSeedColsAtoE: cfg?.pl_comp_meta?.seedColsAtoE || plComp,
  });
  const resolvePlCompColYm_ = (mIdx) => {
    const rawHdr = getCell(plComp, 0, 5 + mIdx);
    const ser = toSerialOrNull(rawHdr);
    if (ser !== null && ser > 20000 && ser < 100000) {
      const ymd = serialToYMD(ser);
      if (ymd?.year && ymd?.month1) {
        return `${ymd.year}-${String(ymd.month1).padStart(2, "0")}`;
      }
    }
    const isoMatch = String(rawHdr || "").trim().match(/^(\d{4})-(\d{2})/);
    if (isoMatch) return `${isoMatch[1]}-${isoMatch[2]}`;
    return "";
  };
  for (const colStart of [5, 12, 19]) {
    for (let m = 0; m < 6; m++) {
      const c0 = colStart + m;
      const colYm = resolvePlCompColYm_(m);
      const effDep = colYm ? resolveMonthlyDepreciationForYm(depConfig, colYm, depFyStartM1) : null;
      if (effDep?.mode === "fixed_per_month") {
        setCell(plComp, 28, c0, effDep.monthlyAmount);
      } else if (effDep?.mode === "as_is" || gsEq(a28Mode, "As-Is")) {
        const extra = colStart === 5 ? depExtraF[m] : colStart === 12 ? depExtraM[m] : (depExtraF[m] + depExtraM[m]);
        const s =
          toNumOrZero(getCell(plComp, 25, c0)) +
          toNumOrZero(getCell(plComp, 26, c0)) +
          toNumOrZero(getCell(plComp, 27, c0)) +
          extra;
        setCell(plComp, 28, c0, s);
      } else {
        setCell(plComp, 28, c0, a29Fallback);
      }
    }
  }

  for (let r1 = 30; r1 <= 49; r1++) evaluateDualRow(r1 - 1, 1);
  const cosExtraF = extraSumForBucket("otherCostOfSale", 20, 0, false);
  const cosExtraM = extraSumForBucket("otherCostOfSale", 20, 0, true);
  for (const colStart of [5, 12, 19]) {
    for (let m = 0; m < 6; m++) {
      const c0 = colStart + m;
      const extra = colStart === 5 ? cosExtraF[m] : colStart === 12 ? cosExtraM[m] : (cosExtraF[m] + cosExtraM[m]);
      let s = extra;
      for (let r1 = 30; r1 <= 49; r1++) s += toNumOrZero(getCell(plComp, r1 - 1, c0));
      setCell(plComp, 49, c0, s);
    }
  }

  const maxUnmappedR1 = Math.max(89 + unmappedCats.length - 1, plComp.length, 180);
  for (let r1 = 89; r1 <= maxUnmappedR1; r1++) {
    evaluateDualRow(r1 - 1, 4);
  }
  for (const colStart of [5, 12, 19]) {
    for (let m = 0; m < 6; m++) {
      const c0 = colStart + m;
      let s = 0;
      for (let r1 = 89; r1 <= maxUnmappedR1; r1++) s += toNumOrZero(getCell(plComp, r1 - 1, c0));
      setCell(plComp, 82, c0, s);
    }
  }

  for (let m = 0; m < 6; m++) {
    setCell(plComp, 83, 5 + m, toNumOrZero(getCell(plComp, 82, 5 + m)) + toNumOrZero(getCell(plComp, 28, 5 + m)));
    const totAdds = lookupMatrix(plAdds, "[Total for month]", getCell(plComp, 0, 12 + m));
    setCell(plComp, 83, 12 + m, totAdds);
    setCell(plComp, 83, 19 + m, toNumOrZero(getCell(plComp, 82, 19 + m)) + toNumOrZero(getCell(plComp, 28, 19 + m)));
    setCell(plComp, 84, 12 + m, toNumOrZero(totAdds) - toNumOrZero(getCell(plComp, 82, 12 + m)));
  }

  return {
    grid: compactGrid2D(plComp),
    uniquePlCategories,
    isFourBlockStaff,
    usesKeyInfoBAMapping,
  };
}

/**
 * Evaluates Master `TimeComp` comparison grid directly from `time_entries_raw`
 * (`staff_config`), `pulse_master_sync_configs.time_comp_controls`, and
 * `tenant_key_info` (`B2`, `B22`) with 100% verbatim `evaluateTimeComp` parity.
 */
export async function evaluateRelationalTimeCompDirect(
  ctxOrClientName,
  { masterBundle = null, tki = null, keyInfoGridOverride = null } = {}
) {
  const bundleMaster =
    masterBundle ||
    (await preloadClientRelationalMasterBundle(ctxOrClientName, {
      source: "db",
      tabs: ["TimeComp"],
    }));
  const { keyInfoGrid } = await resolveCtxAndKeyInfo_(ctxOrClientName, {
    masterBundle: bundleMaster,
    tki,
  });
  const cfg = bundleMaster?.config || {};
  const ki = Array.isArray(keyInfoGridOverride) ? keyInfoGridOverride : keyInfoGrid;

  const tc = seedTimeCompFromMeta_(cfg.time_comp_controls || {}, bundleMaster?.timeEntries || []);
  if (!Array.isArray(tc) || tc.length === 0 || !Array.isArray(ki) || ki.length === 0) {
    return { grid: compactGrid2D(tc), blockCols: [], c10Val: "", workHoursPerDay: 0 };
  }

  const fyStart = toSerialOrNull(getCell(ki, 1, 1)); // KeyInfo!$B$2
  const workHoursPerDay = toNumOrZero(getCell(ki, 21, 1)); // KeyInfo!$B$22

  const hasIncludeCol = hasTimeCompIncludeColumn_(tc);
  let countB = 0;
  let sumProdBC = 0;
  const maxStaffRow = Number.isInteger(/** @type {any} */ (tc)._maxStaffRow0)
    ? Math.min(/** @type {any} */ (tc)._maxStaffRow0, tc.length - 1)
    : Math.min(61, tc.length - 1);
  for (let r0 = 11; r0 <= maxStaffRow; r0++) {
    if (!isTimeCompStaffRowIncluded_(tc[r0], { hasIncludeColumn: hasIncludeCol })) continue;
    const bNum = toNumOrNull(getCell(tc, r0, 1));
    if (bNum !== null) {
      countB++;
      const cNum = toNumOrZero(getCell(tc, r0, 2));
      sumProdBC += bNum * cNum;
    }
  }
  const c10Val =
    countB > 0
      ? sumProdBC / countB
      : "#DIV/0! (Function DIVIDE parameter 2 cannot be zero.)";
  setCell(tc, 9, 2, c10Val);

  const blockCols = [];
  const row8 = tc[7] || [];
  for (let c0 = 12; c0 < row8.length; c0++) {
    if (gsEq(row8[c0], "Billable hrs logged")) {
      blockCols.push(c0);
    }
  }
  if (blockCols.length === 0) {
    for (let k = 0; k < 36; k++) {
      blockCols.push(12 + k * 13);
    }
  }

  const a10Blank = isBlankCell(getCell(tc, 9, 0));
  let prevMonthSerial = fyStart;

  const staffConfigByRow0 = new Map();
  let nextOverflowCfgR0 = 62;
  for (const sr of (bundleMaster?.timeEntries || []).filter((e) => e.entry_kind === "staff_config")) {
    const rn = Number(sr.sheet_row_num);
    if (Number.isInteger(rn) && rn >= 12 && rn <= 62) {
      staffConfigByRow0.set(rn - 1, sr);
    } else if (sr?.staff_name || (Array.isArray(sr?.raw_row) && sr.raw_row[0])) {
      const targetR0 =
        Number.isInteger(rn) && rn > 62 && !staffConfigByRow0.has(rn - 1)
          ? rn - 1
          : nextOverflowCfgR0;
      staffConfigByRow0.set(targetR0, sr);
      nextOverflowCfgR0 = Math.max(nextOverflowCfgR0, targetR0 + 1);
    }
  }

  for (let bIdx = 0; bIdx < blockCols.length; bIdx++) {
    const baseC0 = blockCols[bIdx];
    const monthSerial = bIdx === 0 ? fyStart : firstOfNextMonthSerial_(prevMonthSerial);
    prevMonthSerial = monthSerial;

    let blockYmStr = "";
    if (monthSerial !== null) {
      const mDate = new Date(Date.UTC(1899, 11, 30) + Math.round(monthSerial) * 86400000);
      if (!isNaN(mDate.getTime())) {
        blockYmStr = `${mDate.getUTCFullYear()}-${String(mDate.getUTCMonth() + 1).padStart(2, "0")}`;
      }
      setCell(tc, 3, baseC0, monthSerial);
      const mStart = Number(eomonthSerial(monthSerial, -1)) + 1;
      const mEnd = eomonthSerial(monthSerial, 0);
      setCell(tc, 4, baseC0 + 1, networkdaysSerial_(mStart, mEnd));
    }

    const workingDays = toNumOrZero(getCell(tc, 4, baseC0 + 1));

    for (let r0 = 11; r0 <= maxStaffRow; r0++) {
      const aVal = getCell(tc, r0, 0);
      if (isBlankCell(aVal)) {
        for (const off of [2, 4, 5, 6, 7, 8]) {
          setCell(tc, r0, baseC0 + off, "");
        }
        continue;
      }

      if (blockYmStr) {
        const srOv = staffConfigByRow0.get(r0)?.monthly_overrides;
        if (srOv && typeof srOv === "object") {
          if (srOv[`ym:${blockYmStr}:billable`] !== undefined) {
            setCell(tc, r0, baseC0 + 0, srOv[`ym:${blockYmStr}:billable`]);
          }
          if (srOv[`ym:${blockYmStr}:total`] !== undefined) {
            setCell(tc, r0, baseC0 + 1, srOv[`ym:${blockYmStr}:total`]);
          }
        }
      }
      const billableHrs = toNumOrZero(getCell(tc, r0, baseC0 + 0));
      const totalLoggedHrs = toNumOrZero(getCell(tc, r0, baseC0 + 1));
      const totalWorkingHrs = workingDays * workHoursPerDay;
      const holidayHrs = toNumOrZero(getCell(tc, r0, baseC0 + 3));
      const actualWorkingHrs = totalWorkingHrs - holidayHrs;
      const missingHrs = actualWorkingHrs - totalLoggedHrs;
      const missingPct = iferrorDiv_(missingHrs, actualWorkingHrs);
      const utilPct = iferrorDiv_(billableHrs, actualWorkingHrs);
      const cTarget = toNumOrNull(getCell(tc, r0, 2));
      const utilTargetAch =
        utilPct !== "" && cTarget !== null && cTarget !== 0
          ? utilPct / cTarget
          : "";

      setCell(tc, r0, baseC0 + 2, totalWorkingHrs);
      setCell(tc, r0, baseC0 + 4, actualWorkingHrs);
      setCell(tc, r0, baseC0 + 5, missingHrs);
      setCell(tc, r0, baseC0 + 6, missingPct);
      setCell(tc, r0, baseC0 + 7, utilPct);
      setCell(tc, r0, baseC0 + 8, utilTargetAch);
    }

    const sums = [];
    for (let off = 0; off <= 5; off++) {
      const s = sumRangeColIncluded_(tc, 11, maxStaffRow, baseC0 + off, hasIncludeCol);
      sums[off] = s;
      setCell(tc, 9, baseC0 + off, s);
    }
    if (a10Blank) {
      setCell(tc, 9, baseC0 + 6, "");
      setCell(tc, 9, baseC0 + 7, "");
      setCell(tc, 9, baseC0 + 8, "");
    } else {
      const missPctTot = iferrorDiv_(sums[5], sums[4]);
      const utilPctTot = iferrorDiv_(sums[0], sums[4]);
      const utilAchTot =
        utilPctTot !== "" && typeof c10Val === "number" && c10Val !== 0
          ? utilPctTot / c10Val
          : "";
      setCell(tc, 9, baseC0 + 6, missPctTot);
      setCell(tc, 9, baseC0 + 7, utilPctTot);
      setCell(tc, 9, baseC0 + 8, utilAchTot);
    }
  }

  return {
    grid: compactGrid2D(tc),
    blockCols,
    c10Val,
    workHoursPerDay,
  };
}

/**
 * Dispatcher for Stage 1 direct relational Master comparison tabs (`PLComp`, `TimeComp`, `Outgoings`).
 */
export async function evaluateStage1MasterComparisonTabDirect(ctxOrClientName, tabName, opts = {}) {
  if (tabName === "PLComp") {
    const res = await evaluateRelationalPLCompDirect(ctxOrClientName, opts);
    return res.grid;
  }
  if (tabName === "TimeComp") {
    const res = await evaluateRelationalTimeCompDirect(ctxOrClientName, opts);
    return res.grid;
  }
  if (tabName === "Outgoings") {
    const res = await evaluateRelationalMasterOutgoingsDirect(ctxOrClientName, opts);
    return res.grid;
  }
  throw new Error(`Unsupported Stage 1 master comparison tab: ${tabName}`);
}
