// Split module from masterEngineService.js (masterEngineAdminService.js)
import fs from "fs";
import path from "path";
import { getSupabaseAdmin, isSupabaseConfigured } from "./supabaseClient.js";
import { extractSheetIdFromUrl } from "./sheetsClient.js";
import { unwrapSheetId } from "./sheetTokenService.js";
import { formatGridForDisplay, normalizeCellForStorage } from "./gasRuntime/sheetValueUtils.js";
import { compactGrid2D } from "./gasRuntime/masterFormulaEngine.js";
import {
  invalidateMasterEngineCache,
  resolveSupabaseSheetContext,
  isVirtualSupabaseSheetId,
  CORE_MASTER_TABS,
  saveVirtualTabGrid_,
  parseNumericVal_,
  _sheetContextCache,
  CORE_CLIENT_TABS,
  syncStructuredClientTablesFromGrids_,
  _useClientRoleFallback,
  syncReconPeriodAndItemsFromGrid_,
  expandClientTabFromStorage_,
  shouldSyncNormalizedMirrorTables,
  STAGE2_TABLES,
  PAUSED_STAGE2_MIRROR_TABLES,
  PHASE5_FINANCIAL_TAB_SET_,
  PHASE4_MASTER_TAB_SET_,
  getOrLoadVirtualTabGrid_,
  findLastActiveClientJobRow_,
  colIdx0ToLetter,
  compactClientTabForStorage_,
  trimMasterCalcsGrid_,
  compactFormulasGrid2D_,
  expandFormulasGrid2D_,
  patchGridCell_,
  syncStructuredKeyInfoFromGrid_,
  parseA1Range,
  sliceGrid2D_,
  applyWriteToGrid2D_,
} from "./masterEngineCore.js";
import {
  syncPhase2RelationalJobsIfEnabled_,
  syncPhase3OperatingInputsIfEnabled_,
  syncPhase5FinancialsIfEnabled_,
  recomputeMasterFormulasAfterVirtualWrite_,
  syncPhase4MasterIngestionIfEnabled_,
  mirrorMasterWriteToClientSheetIfNeeded_,
  syncPhase4ReconIfEnabled_,
  recomputeClientFormulasAfterVirtualWrite_,
} from "./masterEngineRecomputeService.js";

/**
 * Full 1-click migration of a client's Master Sheet & Recon Sheet into Supabase Stage 2 tables
 */
export async function migrateClientMasterAndReconToSupabase(sheets, clientName = "APPTEST") {
  const supabase = getSupabaseAdmin();
  if (!supabase) throw new Error("Supabase is not configured.");

  invalidateMasterEngineCache(clientName, null, null, { invalidateSheetContext: true });
  const ctx = await resolveSupabaseSheetContext({ clientName });
  if (!ctx) throw new Error(`Client "${clientName}" not found in Supabase clients registry.`);
  if (isVirtualSupabaseSheetId(ctx.masterSheetId) && isVirtualSupabaseSheetId(ctx.reconSheetId)) {
    throw new Error(`Client "${clientName}" was provisioned directly in Supabase and has no Google Master or Recon sheets to sync from.`);
  }

  const summary = {
    clientName: ctx.clientName,
    masterTabsSynced: 0,
    reconTabsSynced: 0,
    invoicesCount: 0,
    directCostsCount: 0,
    plLinesCount: 0,
    crmDealsCount: 0,
    timeEntriesCount: 0,
    reconPeriodsCount: 0,
    reconItemsCount: 0,
    learningPatternsCount: 0,
  };

  // 1. Fetch Master Sheet metadata & tabs (bypassing virtual router so we read live legacy sheet)
  if (ctx.masterSheetId && !isVirtualSupabaseSheetId(ctx.masterSheetId)) {
    const masterMeta = await sheets.spreadsheets.get({
      spreadsheetId: ctx.masterSheetId,
      fields: "sheets.properties.title",
      _bypassSupabaseVirtualSheet: true,
    });
    const existingMasterTabs = new Set((masterMeta.data.sheets || []).map((s) => s.properties.title));
    const orderedCore = CORE_MASTER_TABS.filter((t) => existingMasterTabs.has(t));
    const extraTabs = [...existingMasterTabs].filter(
      (t) => !CORE_MASTER_TABS.includes(t) && t !== "GasExecLogs" && t !== "GasScriptProps"
    );
    const tabsToPull = [...orderedCore, ...extraTabs];

    let migratedInvMode = "Whole";
    const pulledMasterGrids = {};

    for (let i = 0; i < tabsToPull.length; i += 6) {
      const chunk = tabsToPull.slice(i, i + 6);
      const ranges = chunk.map((t) => `'${t}'`);
      const [valBatch, formBatch] = await Promise.all([
        sheets.spreadsheets.values.batchGet({
          spreadsheetId: ctx.masterSheetId,
          ranges,
          valueRenderOption: "UNFORMATTED_VALUE",
          _bypassSupabaseVirtualSheet: true,
        }),
        sheets.spreadsheets.values
          .batchGet({
            spreadsheetId: ctx.masterSheetId,
            ranges,
            valueRenderOption: "FORMULA",
            _bypassSupabaseVirtualSheet: true,
          })
          .catch(() => ({ data: { valueRanges: [] } })),
      ]);

      const vList = valBatch.data.valueRanges || [];
      const fList = formBatch.data.valueRanges || [];

      for (let j = 0; j < chunk.length; j++) {
        const tabName = chunk[j];
        const vGrid = vList[j]?.values || [];
        const fGrid = fList[j]?.values || vGrid;
        pulledMasterGrids[tabName] = { values: vGrid, formulas: fGrid, notes: {} };
        await saveVirtualTabGrid_(ctx, "master", tabName, vGrid, fGrid, {});
        summary.masterTabsSynced++;

        if (tabName === "KeyInfo") {
          const rawMode = String(vGrid[7]?.[6] || "Whole").trim();
          if (rawMode) migratedInvMode = rawMode;
        } else if (tabName === "DataChgAlert") {
          const invFreq = String(vGrid[1]?.[24] || "").trim();
          const crmFreq = String(vGrid[2]?.[24] || "").trim();
          const expFreq = String(vGrid[3]?.[24] || "").trim();
          try {
            await supabase
              .from("sync_schedules")
              .update({
                inv_freq: invFreq || "Not Used",
                crm_freq: crmFreq || "Not Used",
                exp_freq: expFreq || "Not Used",
                updated_at: new Date().toISOString(),
              })
              .eq("client_name", ctx.clientName);
          } catch (_) {
            // ignore non-critical sync_schedules update warning
          }
        } else if (
          tabName === "InvFromApp" ||
          tabName === "RevFromApp" ||
          tabName === "JnlsFromApp" ||
          tabName === "PLFromApp" ||
          tabName === "Year0PLFromApp" ||
          tabName === "DataFromCRM" ||
          tabName === "DataFromTime" ||
          tabName === "ProjectsFromTime" ||
          tabName === "TimeComp"
        ) {
          // Delegated to lossless Phase 4A/4B relational mappers after the tab loop
        }
      }
    }

    const { reconcileClientMasterIngestionFromGrids } = await import("./relationalMasterService.js");
    const masterIngestRes = await reconcileClientMasterIngestionFromGrids(ctx, tabsToPull, {
      forceFullUpsert: true,
      gridsOverride: pulledMasterGrids,
    }).catch(() => null);
    if (masterIngestRes) {
      summary.invoicesCount = masterIngestRes.invoicesCount ?? summary.invoicesCount;
      summary.directCostsCount = masterIngestRes.directCostsCount ?? summary.directCostsCount;
      summary.plLinesCount = masterIngestRes.plLinesCount ?? summary.plLinesCount;
      summary.crmDealsCount = masterIngestRes.crmDealsCount ?? summary.crmDealsCount;
      summary.timeEntriesCount = masterIngestRes.timeEntriesCount ?? summary.timeEntriesCount;
    }

    // Seed GasScriptProps if not already initialized so the very first scheduled sync uses the Delta Update Engine cleanly
    const { data: existingProps } = await supabase
      .from("master_sheet_grids")
      .select("values_grid")
      .eq("client_id", ctx.clientId)
      .eq("sheet_role", "master")
      .eq("tab_name", "GasScriptProps")
      .maybeSingle();

    if (!existingProps?.values_grid || existingProps.values_grid.length < 2) {
      const seedGrid = [
        ["Key", "Value", "UpdatedAt"],
        ["INV_LAST_IMPORT_MODE", migratedInvMode || "Whole", new Date().toISOString()],
        ["EXP_LAST_IMPORT_MODE", "Whole", new Date().toISOString()],
      ];
      await saveVirtualTabGrid_(ctx, "master", "GasScriptProps", seedGrid, seedGrid, {});
    }
  }

  // 2. Fetch Recon Sheet metadata & tabs
  if (ctx.reconSheetId && !isVirtualSupabaseSheetId(ctx.reconSheetId)) {
    const reconMeta = await sheets.spreadsheets.get({
      spreadsheetId: ctx.reconSheetId,
      fields: "sheets.properties.title",
      _bypassSupabaseVirtualSheet: true,
    });
    const allReconTabs = (reconMeta.data.sheets || [])
      .map((s) => s.properties.title)
      .filter((t) => Boolean(t));

    const learningPatterns = new Map();

    for (let i = 0; i < allReconTabs.length; i += 5) {
      const chunk = allReconTabs.slice(i, i + 5);
      const ranges = chunk.map((t) => `'${t}'`);
      const [valBatch, formBatch] = await Promise.all([
        sheets.spreadsheets.values.batchGet({
          spreadsheetId: ctx.reconSheetId,
          ranges,
          valueRenderOption: "UNFORMATTED_VALUE",
          _bypassSupabaseVirtualSheet: true,
        }),
        sheets.spreadsheets.values
          .batchGet({
            spreadsheetId: ctx.reconSheetId,
            ranges,
            valueRenderOption: "FORMULA",
            _bypassSupabaseVirtualSheet: true,
          })
          .catch(() => ({ data: { valueRanges: [] } })),
      ]);

      const vList = valBatch.data.valueRanges || [];
      const fList = formBatch.data.valueRanges || [];

      for (let j = 0; j < chunk.length; j++) {
        const tabName = chunk[j];
        const vGrid = vList[j]?.values || [];
        const fGrid = fList[j]?.values || vGrid;
        await saveVirtualTabGrid_(ctx, "recon", tabName, vGrid, fGrid, {}, { syncNormalizedMirrors: true });
        summary.reconTabsSynced++;

        if (/^\d{4}$/.test(tabName)) {
          summary.reconPeriodsCount++;
          for (let r = 2; r < Math.min(vGrid.length, 200); r++) {
            const row = vGrid[r] || [];
            const payee = String(row[3] || row[4] || "").trim().toLowerCase();
            const cat = String(row[16] || "").trim();
            if (payee && cat && !cat.startsWith("#")) {
              const key = `${payee}:::${cat}`;
              learningPatterns.set(key, {
                match_pattern: payee,
                category: cat,
                confidence_count: (learningPatterns.get(key)?.confidence_count || 0) + 1,
              });
            }
          }
        }
      }
    }

    const { count: itemCnt } = await supabase
      .from("bank_recon_items")
      .select("*", { count: "exact", head: true })
      .eq("client_name", ctx.clientName);
    summary.reconItemsCount = itemCnt || 0;

    if (learningPatterns.size > 0) {
      const dedupByPattern = new Map();
      for (const item of learningPatterns.values()) {
        const existing = dedupByPattern.get(item.match_pattern);
        if (!existing || item.confidence_count > existing.confidence_count) {
          dedupByPattern.set(item.match_pattern, {
            client_id: ctx.clientId,
            client_name: ctx.clientName,
            match_pattern: item.match_pattern,
            category: item.category,
            confidence_count: item.confidence_count,
            updated_at: new Date().toISOString(),
          });
        }
      }
      const rows = [...dedupByPattern.values()];
      await supabase.from("bank_recon_learning_map").delete().eq("client_name", ctx.clientName);
      for (let i = 0; i < rows.length; i += 200) {
        await supabase.from("bank_recon_learning_map").insert(rows.slice(i, i + 200));
      }
      summary.learningPatternsCount = rows.length;
    }
  }

  invalidateMasterEngineCache(ctx.clientName);
  return summary;
}

async function syncInvoicesTableFromGrid_(ctx, grid) {
  const supabase = getSupabaseAdmin();
  if (!supabase || !Array.isArray(grid)) return 0;

  const rows = [];
  for (let r = 1; r < grid.length; r++) {
    const row = grid[r] || [];
    const issueDate = String(row[0] || "").trim();
    const invNo = String(row[1] || "").trim();
    const contactName = String(row[2] || "").trim();
    const desc = String(row[3] || "").trim();
    const accCode = String(row[4] || "").trim();
    const taxType = String(row[5] || "").trim();
    const tracking = String(row[6] || "").trim();
    const net = parseNumericVal_(row[7]);
    const tax = parseNumericVal_(row[8]);
    const gross = parseNumericVal_(row[9]);
    const status = String(row[10] || "").trim();
    const invType = String(row[11] || "ACCREC").trim();
    const extId = String(row[12] || "").trim();
    const paidDate = String(row[13] || "").trim();
    const curr = String(row[14] || "GBP").trim();
    const amtDue = parseNumericVal_(row[15]);
    const amtPaid = parseNumericVal_(row[16]);

    if (!invNo && !contactName && !extId && !net && !gross) continue;
    rows.push({
      client_id: ctx.clientId,
      client_name: ctx.clientName,
      external_id: extId || `row_${r + 1}`,
      invoice_number: invNo,
      contact_name: contactName,
      description: desc,
      account_code: accCode,
      tax_type: taxType,
      tracking_category: tracking,
      issue_date: issueDate,
      fully_paid_date: paidDate,
      status,
      invoice_type: invType,
      sub_total: net,
      tax_total: tax,
      total: gross,
      amount_due: amtDue,
      amount_paid: amtPaid,
      currency_code: curr || "GBP",
      raw_row: row,
      synced_at: new Date().toISOString(),
    });
  }

  const { checkPhase8efSchemaStatus } = await import("./phase8BridgeLayoutService.js");
  const { assignSourceRecordKeys_, buildMasterRowSourceKeyFns } = await import("./relationalMasterService.js");
  const schema8ef = await checkPhase8efSchemaStatus();
  const keyFns = buildMasterRowSourceKeyFns("accounting_invoices");
  const preparedRows = assignSourceRecordKeys_(rows, keyFns.baseKeyFn, keyFns.partitionFn).map((row) => {
    if (schema8ef?.masterReady) return row;
    const { source_record_key: _srk, sort_order: _so, ...legacy } = row;
    return legacy;
  });

  await supabase.from("accounting_invoices").delete().eq("client_name", ctx.clientName);
  for (let i = 0; i < preparedRows.length; i += 200) {
    await supabase.from("accounting_invoices").insert(preparedRows.slice(i, i + 200));
  }
  return preparedRows.length;
}

async function syncDirectCostsTableFromGrid_(ctx, grid) {
  const supabase = getSupabaseAdmin();
  if (!supabase || !Array.isArray(grid)) return 0;

  const rows = [];
  for (let r = 1; r < grid.length; r++) {
    const row = grid[r] || [];
    const txnDate = String(row[0] || "").trim();
    const supplier = String(row[1] || "").trim();
    const net = parseNumericVal_(row[2]);
    const vat = parseNumericVal_(row[3]);
    const gross = parseNumericVal_(row[4]);
    const ref = String(row[5] || "").trim();
    const accName = String(row[6] || "").trim();
    const status = String(row[7] || "").trim();
    const extId = String(row[8] || "").trim();
    const paidDate = String(row[9] || "").trim();
    const curr = String(row[10] || "GBP").trim();
    const currRate = parseNumericVal_(row[11]) || 1;
    const amtDue = parseNumericVal_(row[12]);
    const amtPaid = parseNumericVal_(row[13]);
    const dueDate = String(row[14] || "").trim();

    if (!supplier && !extId && !net && !gross) continue;
    rows.push({
      client_id: ctx.clientId,
      client_name: ctx.clientName,
      external_id: extId || `jnl_${r + 1}`,
      cost_type: "contractor",
      supplier_name: supplier,
      description: supplier,
      account_name: accName,
      txn_date: txnDate,
      due_date: dueDate,
      paid_date: paidDate,
      net_amount: net,
      vat_amount: vat,
      gross_amount: gross,
      amount_due: amtDue,
      amount_paid: amtPaid,
      status,
      reference: ref,
      currency_code: curr || "GBP",
      currency_rate: currRate,
      raw_row: row,
      synced_at: new Date().toISOString(),
    });
  }

  const { checkPhase8efSchemaStatus } = await import("./phase8BridgeLayoutService.js");
  const { assignSourceRecordKeys_, buildMasterRowSourceKeyFns } = await import("./relationalMasterService.js");
  const schema8ef = await checkPhase8efSchemaStatus();
  const keyFns = buildMasterRowSourceKeyFns("accounting_direct_costs");
  const preparedRows = assignSourceRecordKeys_(rows, keyFns.baseKeyFn, keyFns.partitionFn).map((row) => {
    if (schema8ef?.masterReady) return row;
    const { source_record_key: _srk, sort_order: _so, ...legacy } = row;
    return legacy;
  });

  await supabase.from("accounting_direct_costs").delete().eq("client_name", ctx.clientName);
  for (let i = 0; i < preparedRows.length; i += 200) {
    await supabase.from("accounting_direct_costs").insert(preparedRows.slice(i, i + 200));
  }
  return preparedRows.length;
}

async function syncPLLinesTableFromGrid_(ctx, grid) {
  const supabase = getSupabaseAdmin();
  if (!supabase || !Array.isArray(grid) || grid.length < 2) return 0;

  // Locate header row with month dates
  let headerRowIdx = 0;
  for (let r = 0; r < Math.min(grid.length, 10); r++) {
    const nonEmpty = (grid[r] || []).filter((c) => String(c || "").trim() !== "");
    if (nonEmpty.length >= 3) {
      headerRowIdx = r;
      break;
    }
  }
  const headers = grid[headerRowIdx] || [];
  const rows = [];

  for (let r = headerRowIdx + 1; r < grid.length; r++) {
    const row = grid[r] || [];
    const accountName = String(row[0] || "").trim();
    if (!accountName || accountName.toLowerCase().startsWith("total")) continue;
    for (let c = 1; c < headers.length; c++) {
      const mHeader = String(headers[c] || "").trim();
      if (!mHeader) continue;
      const amt = parseNumericVal_(row[c]);
      if (amt === 0 && !row[c]) continue;
      rows.push({
        client_id: ctx.clientId,
        client_name: ctx.clientName,
        month_date: mHeader,
        section: "overheads",
        account_name: accountName,
        basis: "accrual",
        net_amount: amt,
        vat_amount: 0,
        synced_at: new Date().toISOString(),
      });
    }
  }

  const { checkPhase8efSchemaStatus } = await import("./phase8BridgeLayoutService.js");
  const { assignSourceRecordKeys_, buildMasterRowSourceKeyFns } = await import("./relationalMasterService.js");
  const schema8ef = await checkPhase8efSchemaStatus();
  await supabase.from("accounting_pl_lines").delete().eq("client_name", ctx.clientName);
  const dedup = new Map();
  for (const item of rows) {
    dedup.set(`${item.month_date}:::${item.account_name}:::${item.basis}`, item);
  }
  const keyFns = buildMasterRowSourceKeyFns("accounting_pl_lines");
  const uniqueRows = assignSourceRecordKeys_([...dedup.values()], keyFns.baseKeyFn, keyFns.partitionFn).map((row) => {
    if (schema8ef?.masterReady) return row;
    const { source_record_key: _srk, sort_order: _so, ...legacy } = row;
    return legacy;
  });
  for (let i = 0; i < uniqueRows.length; i += 200) {
    await supabase.from("accounting_pl_lines").insert(uniqueRows.slice(i, i + 200));
  }
  return uniqueRows.length;
}

async function syncCrmDealsTableFromGrid_(ctx, grid) {
  const supabase = getSupabaseAdmin();
  if (!supabase || !Array.isArray(grid) || grid.length < 2) return 0;

  const headers = (grid[0] || []).map((h, i) => String(h || `Col_${i + 1}`).trim());
  const rows = [];
  for (let r = 1; r < grid.length; r++) {
    const row = grid[r] || [];
    if (row.every((c) => !String(c || "").trim())) continue;
    const rawObj = {};
    headers.forEach((h, i) => {
      if (row[i] !== undefined && row[i] !== "") rawObj[h] = row[i];
    });
    const extId = String(row[0] || `crm_row_${r + 1}`).trim();
    const dealName = String(row[1] || row[2] || "").trim();
    const companyName = String(row[2] || row[1] || "").trim();
    rows.push({
      client_id: ctx.clientId,
      client_name: ctx.clientName,
      external_id: extId,
      deal_name: dealName,
      company_name: companyName,
      raw_payload: rawObj,
      synced_at: new Date().toISOString(),
    });
  }

  const { checkPhase8efSchemaStatus } = await import("./phase8BridgeLayoutService.js");
  const { assignSourceRecordKeys_, buildMasterRowSourceKeyFns } = await import("./relationalMasterService.js");
  const schema8ef = await checkPhase8efSchemaStatus();
  await supabase.from("crm_deals_raw").delete().eq("client_name", ctx.clientName);
  const dedup = new Map();
  for (const item of rows) dedup.set(item.external_id, item);
  const keyFns = buildMasterRowSourceKeyFns("crm_deals_raw");
  const uniqueRows = assignSourceRecordKeys_([...dedup.values()], keyFns.baseKeyFn, keyFns.partitionFn).map((row) => {
    if (schema8ef?.masterReady) return row;
    const { source_record_key: _srk, sort_order: _so, ...legacy } = row;
    return legacy;
  });
  for (let i = 0; i < uniqueRows.length; i += 200) {
    await supabase.from("crm_deals_raw").insert(uniqueRows.slice(i, i + 200));
  }
  return uniqueRows.length;
}

async function syncTimeEntriesTableFromGrid_(ctx, grid) {
  const supabase = getSupabaseAdmin();
  if (!supabase || !Array.isArray(grid) || grid.length < 12) return 0;

  const monthHeaders = grid[3] || []; // Row 4 (0-idx 3)
  const rows = [];
  for (let r = 11; r < Math.min(grid.length, 62); r++) {
    const row = grid[r] || [];
    const staffName = String(row[0] || "").trim();
    if (!staffName) continue;
    for (let c = 1; c < monthHeaders.length; c++) {
      const mLabel = String(monthHeaders[c] || "").trim();
      if (!mLabel) continue;
      const hrs = parseNumericVal_(row[c]);
      if (!hrs) continue;
      rows.push({
        client_id: ctx.clientId,
        client_name: ctx.clientName,
        month_date: mLabel,
        staff_name: staffName,
        client_label: "",
        job_label: "Total utilization",
        hours_logged: hrs,
        synced_at: new Date().toISOString(),
      });
    }
  }

  const { checkPhase8efSchemaStatus } = await import("./phase8BridgeLayoutService.js");
  const { assignSourceRecordKeys_, buildMasterRowSourceKeyFns } = await import("./relationalMasterService.js");
  const schema8ef = await checkPhase8efSchemaStatus();
  await supabase.from("time_entries_raw").delete().eq("client_name", ctx.clientName);
  const dedup = new Map();
  for (const item of rows) dedup.set(`${item.month_date}:::${item.staff_name}:::${item.job_label}`, item);
  const keyFns = buildMasterRowSourceKeyFns("time_entries_raw");
  const uniqueRows = assignSourceRecordKeys_([...dedup.values()], keyFns.baseKeyFn, keyFns.partitionFn).map((row) => {
    if (schema8ef?.masterReady) return row;
    const { source_record_key: _srk, sort_order: _so, ...legacy } = row;
    return legacy;
  });
  for (let i = 0; i < uniqueRows.length; i += 200) {
    await supabase.from("time_entries_raw").insert(uniqueRows.slice(i, i + 200));
  }
  return uniqueRows.length;
}

const KEYINFO_TAX_CURRENCY_ROWS0_A = Object.freeze([78, 79, 82, 86, 89, 90, 95, 96, 97, 99, 100]);
const KEYINFO_TAX_CURRENCY_ROWS0_C = Object.freeze([78, 79, 82, 95, 96, 97, 100]);

/**
 * Overwrites numeric UK payroll tax table cells (`KeyInfo!A77:S105`, which correspond
 * to zero-based indices `r = 75..103`, `c = 0..18` inside `KeyInfo!A2:AZ150`) with
 * their exact unformatted floats so `£#,##0` display strings never round away 2dp precision.
 */
export function mergeKeyInfoUnroundedTaxCells_(mergedRows, unformattedRows) {
  if (!Array.isArray(mergedRows) || !Array.isArray(unformattedRows)) return mergedRows;
  const maxR = Math.min(103, unformattedRows.length - 1);
  for (let r = 75; r <= maxR; r++) {
    const uRow = unformattedRows[r];
    if (!Array.isArray(uRow)) continue;
    const maxC = Math.min(18, uRow.length - 1);
    for (let c = 0; c <= maxC; c++) {
      const val = uRow[c];
      if (typeof val === "number" && Number.isFinite(val)) {
        if (!Array.isArray(mergedRows[r])) mergedRows[r] = [];
        mergedRows[r][c] = val;
      }
    }
  }
  return mergedRows;
}

/**
 * Builds Google Sheets `repeatCell` requests to display currency cells across
 * `KeyInfo!A77:S105` (`26a..31c`) to 2 decimal places (`[$£-809]#,##0.00`).
 */
export function buildKeyInfoPayrollCurrencyFormatRequests(sheetId) {
  if (!Number.isInteger(sheetId)) return [];
  const currencyFormat = {
    userEnteredFormat: {
      numberFormat: { type: "CURRENCY", pattern: "[$£-809]#,##0.00" },
    },
  };
  const requests = [];
  for (let y = 0; y < 6; y++) {
    const colA = 1 + y * 3;
    const colC = 3 + y * 3;
    for (const r0 of KEYINFO_TAX_CURRENCY_ROWS0_A) {
      requests.push({
        repeatCell: {
          range: {
            sheetId,
            startRowIndex: r0,
            endRowIndex: r0 + 1,
            startColumnIndex: colA,
            endColumnIndex: colA + 1,
          },
          cell: currencyFormat,
          fields: "userEnteredFormat.numberFormat",
        },
      });
    }
    for (const r0 of KEYINFO_TAX_CURRENCY_ROWS0_C) {
      requests.push({
        repeatCell: {
          range: {
            sheetId,
            startRowIndex: r0,
            endRowIndex: r0 + 1,
            startColumnIndex: colC,
            endColumnIndex: colC + 1,
          },
          cell: currencyFormat,
          fields: "userEnteredFormat.numberFormat",
        },
      });
    }
  }
  return requests;
}

async function formatKeyInfoPayrollCurrencyCells_(sheets, spreadsheetId) {
  if (!sheets?.spreadsheets?.get || !sheets?.spreadsheets?.batchUpdate || !spreadsheetId) return;
  try {
    const meta = await sheets.spreadsheets.get({
      spreadsheetId,
      fields: "sheets(properties(sheetId,title))",
      _bypassSupabaseVirtualSheet: true,
    });
    const kiSheet = (meta?.data?.sheets || []).find((s) => s?.properties?.title === "KeyInfo");
    const requests = buildKeyInfoPayrollCurrencyFormatRequests(kiSheet?.properties?.sheetId);
    if (requests.length > 0) {
      await sheets.spreadsheets.batchUpdate({
        spreadsheetId,
        requestBody: { requests },
        _bypassSupabaseVirtualSheet: true,
      });
    }
  } catch (err) {
    console.warn("[formatKeyInfoPayrollCurrencyCells_] Formatting warning:", err?.message || err);
  }
}

/**
 * Materializes all IMPORTRANGE links on a client's Client Sheet (e.g. APPTEST)
 * by replacing IMPORTRANGE wrapper formulas with local self-contained formulas/values
 * from the Master Sheet (stored in Supabase), while backing up the original IMPORTRANGEs.
 */
export async function materializeClientSheetFromMaster(sheets, clientName = "APPTEST") {
  const supabase = getSupabaseAdmin();
  if (!supabase) throw new Error("Supabase is not configured.");

  const ctx = await resolveSupabaseSheetContext({ clientName });
  if (!ctx || !ctx.clientSheetId || !ctx.masterSheetId) {
    throw new Error(`Client "${clientName}" is missing clientSheetId or masterSheetId.`);
  }
  if (isVirtualSupabaseSheetId(ctx.clientSheetId)) {
    throw new Error(`Client "${clientName}" was provisioned in Supabase without a Google Client Sheet.`);
  }
  if (isVirtualSupabaseSheetId(ctx.masterSheetId)) {
    throw new Error(`Client "${clientName}" has no Google Master Sheet; its Client Sheet IMPORTRANGEs are already materialized.`);
  }

  // Check which tabs actually exist on both the Client Sheet and Master Sheet
  const [clientMeta, masterMeta, { data: existingKi }] = await Promise.all([
    sheets.spreadsheets.get({
      spreadsheetId: ctx.clientSheetId,
      fields: "sheets.properties.title",
      _bypassSupabaseVirtualSheet: true,
    }),
    sheets.spreadsheets.get({
      spreadsheetId: ctx.masterSheetId,
      fields: "sheets.properties.title",
      _bypassSupabaseVirtualSheet: true,
    }),
    supabase
      .from("tenant_key_info")
      .select("client_importrange_backup")
      .eq("client_id", ctx.clientId)
      .maybeSingle(),
  ]);

  const clientTabs = new Set((clientMeta.data.sheets || []).map((s) => s.properties.title));
  const masterTabs = new Set((masterMeta.data.sheets || []).map((s) => s.properties.title));

  // Known IMPORTRANGE locations on Client Sheets that pull from Master Sheet ($D$1 / $E$1)
  const targets = [];
  if (clientTabs.has("KeyInfo") && masterTabs.has("KeyInfo")) {
    targets.push(
      {
        id: "keyinfo_header",
        clientRange: "KeyInfo!A1:B1",
        masterRange: "KeyInfo!A1:B1",
        mode: "VALUES_ONLY",
      },
      {
        id: "keyinfo_body",
        clientRange: "KeyInfo!A2:AZ150",
        masterRange: "KeyInfo!A2:AZ150",
        mode: "FORMULAS_NO_EXTERNAL",
      }
    );
  }

  if (clientTabs.has("Welcome") && masterTabs.has("Welcome")) {
    targets.push({
      id: "welcome_block",
      clientRange: "Welcome!B3:D26",
      masterRange: "Welcome!B3:D26",
      mode: "VALUES_ONLY",
    });
  }

  // Check if YrCalcs!A1 on Client Sheet has an IMPORTRANGE pointing to Master Sheet (e.g. OrinYrCalcs!A1:JH8)
  if (clientTabs.has("YrCalcs")) {
    let yrFormula = String(existingKi?.client_importrange_backup?.yrcalcs_block?.originalFormula || "");
    if (!yrFormula) {
      const yrAnchorResp = await sheets.spreadsheets.values
        .get({
          spreadsheetId: ctx.clientSheetId,
          range: "YrCalcs!A1",
          valueRenderOption: "FORMULA",
          _bypassSupabaseVirtualSheet: true,
        })
        .catch(() => null);
      yrFormula = String(yrAnchorResp?.data?.values?.[0]?.[0] || "");
    }
    if (/importrange/i.test(yrFormula)) {
      const rangeMatch = yrFormula.match(/["']([^"'!]+)!([A-Za-z0-9:$]+)["']/);
      if (rangeMatch) {
        const srcTab = rangeMatch[1].replace(/^'|'$/g, "");
        const srcCoords = rangeMatch[2].replace(/\$/g, "");
        if (masterTabs.has(srcTab)) {
          targets.push({
            id: "yrcalcs_block",
            clientRange: `YrCalcs!${srcCoords}`,
            masterRange: `${srcTab}!${srcCoords}`,
            mode: "FORMULAS_NO_EXTERNAL",
          });
        }
      }
    }
  }

  if (targets.length === 0) {
    throw new Error(`No matching IMPORTRANGE target tabs found on ${clientName} Client Sheet.`);
  }

  // 1. Read existing Client Sheet formulas at those target anchor cells for backup
  const anchorRanges = targets.map((t) => {
    const tab = t.clientRange.split("!")[0];
    const startCoord = t.clientRange.split("!")[1].split(":")[0];
    return `${tab}!${startCoord}`;
  });

  const existingAnchorsResp = await sheets.spreadsheets.values.batchGet({
    spreadsheetId: ctx.clientSheetId,
    ranges: anchorRanges,
    valueRenderOption: "FORMULA",
    _bypassSupabaseVirtualSheet: true,
  });

  const backupMap = {};
  (existingAnchorsResp.data.valueRanges || []).forEach((vr, idx) => {
    const t = targets[idx];
    const formulaCell = vr.values?.[0]?.[0] || "";
    backupMap[t.id] = {
      clientRange: t.clientRange,
      anchorRange: anchorRanges[idx],
      originalFormula: formulaCell,
    };
  });

  const hasExistingImportrangeBackup =
    existingKi?.client_importrange_backup &&
    Object.values(existingKi.client_importrange_backup).some((b) =>
      /importrange/i.test(String(b?.originalFormula || ""))
    );

  const finalBackupToSave = hasExistingImportrangeBackup
    ? { ...backupMap, ...existingKi.client_importrange_backup }
    : backupMap;

  // 2. Fetch FORMATTED_VALUE, FORMULA, and UNFORMATTED_VALUE from Master Sheet for all targets
  const masterRanges = targets.map((t) => t.masterRange);
  const [masterValResp, masterFormResp, masterUnfResp] = await Promise.all([
    sheets.spreadsheets.values.batchGet({
      spreadsheetId: ctx.masterSheetId,
      ranges: masterRanges,
      valueRenderOption: "FORMATTED_VALUE",
      _bypassSupabaseVirtualSheet: true,
    }),
    sheets.spreadsheets.values.batchGet({
      spreadsheetId: ctx.masterSheetId,
      ranges: masterRanges,
      valueRenderOption: "FORMULA",
      _bypassSupabaseVirtualSheet: true,
    }),
    sheets.spreadsheets.values
      .batchGet({
        spreadsheetId: ctx.masterSheetId,
        ranges: masterRanges,
        valueRenderOption: "UNFORMATTED_VALUE",
        _bypassSupabaseVirtualSheet: true,
      })
      .catch(() => ({ data: { valueRanges: [] } })),
  ]);

  const batchWriteData = [];
  for (let i = 0; i < targets.length; i++) {
    const t = targets[i];
    const vals = masterValResp.data.valueRanges?.[i]?.values || [];
    const forms = masterFormResp.data.valueRanges?.[i]?.values || [];
    const unfs = masterUnfResp.data.valueRanges?.[i]?.values || [];

    const maxR = Math.max(vals.length, forms.length);
    const mergedRows = [];
    for (let r = 0; r < maxR; r++) {
      const vRow = vals[r] || [];
      const fRow = forms[r] || [];
      const maxC = Math.max(vRow.length, fRow.length);
      const outRow = [];
      for (let c = 0; c < maxC; c++) {
        const fCell = fRow[c];
        const vCell = vRow[c] ?? "";
        if (t.mode === "VALUES_ONLY") {
          outRow.push(vCell);
        } else {
          // If formula contains IMPORTRANGE or references a Master-only tab (e.g. CRMList!, PLFromApp!), fall back to evaluated value
          if (
            typeof fCell === "string" &&
            /\b(importrange|CRMList!|PLFromApp!|Year0PLFromApp!|PLComp!|InvComp!|DirComp!|CRMComp!|DataFromCRM!)/i.test(fCell)
          ) {
            outRow.push(vCell);
          } else if (typeof fCell === "string" && fCell.startsWith("=")) {
            outRow.push(fCell);
          } else {
            outRow.push(vCell !== "" && vCell !== undefined ? vCell : fCell !== undefined ? fCell : "");
          }
        }
      }
      mergedRows.push(outRow);
    }

    // For KeyInfo!A2:AZ150, expand the 3 template IMPORTRANGE blocks (R2, G32, A77) using their evaluated values
    // and restore unrounded numeric payroll tax table values (`A77:S105`) from UNFORMATTED_VALUE.
    if (t.id === "keyinfo_body") {
      for (let r = 0; r < mergedRows.length; r++) {
        const vRow = vals[r] || [];
        for (let c = 0; c < Math.max(mergedRows[r].length, vRow.length); c++) {
          if (mergedRows[r][c] === undefined || mergedRows[r][c] === "") {
            if (vRow[c] !== undefined && vRow[c] !== "") {
              mergedRows[r][c] = vRow[c];
            }
          }
        }
      }
      mergeKeyInfoUnroundedTaxCells_(mergedRows, unfs);
    }

    batchWriteData.push({
      range: t.clientRange,
      values: mergedRows,
    });
  }

  await sheets.spreadsheets.values.batchUpdate({
    spreadsheetId: ctx.clientSheetId,
    requestBody: {
      valueInputOption: "USER_ENTERED",
      data: batchWriteData,
    },
    _bypassSupabaseVirtualSheet: true,
  });
  await formatKeyInfoPayrollCurrencyCells_(sheets, ctx.clientSheetId);

  await supabase
    .from("tenant_key_info")
    .update({
      client_importrange_backup: finalBackupToSave,
      client_materialized_at: new Date().toISOString(),
    })
    .eq("client_id", ctx.clientId);

  return {
    success: true,
    clientName: ctx.clientName,
    materializedRangesCount: batchWriteData.length,
    materializedAt: new Date().toISOString(),
  };
}

/**
 * Restores the original IMPORTRANGE formulas onto a client's Client Sheet (1-click rollback)
 */
export async function restoreClientSheetImportranges(sheets, clientName = "APPTEST") {
  const supabase = getSupabaseAdmin();
  if (!supabase) throw new Error("Supabase is not configured.");

  const ctx = await resolveSupabaseSheetContext({ clientName });
  if (!ctx || !ctx.clientSheetId) throw new Error(`Client "${clientName}" not found.`);
  if (isVirtualSupabaseSheetId(ctx.clientSheetId) || isVirtualSupabaseSheetId(ctx.masterSheetId)) {
    throw new Error(`Cannot restore IMPORTRANGEs because "${clientName}" does not have both Google Client and Google Master sheets.`);
  }

  const { data: ki } = await supabase
    .from("tenant_key_info")
    .select("client_importrange_backup")
    .eq("client_id", ctx.clientId)
    .maybeSingle();

  const backup = ki?.client_importrange_backup || {};
  const entries = Object.values(backup).filter((b) => b && b.clientRange && b.originalFormula);
  if (entries.length === 0) {
    throw new Error(`No backed-up IMPORTRANGE formulas found for ${clientName}.`);
  }

  // 1. Clear the materialized ranges first so IMPORTRANGE can spill without #REF!
  await sheets.spreadsheets.values.batchClear({
    spreadsheetId: ctx.clientSheetId,
    requestBody: {
      ranges: entries.map((e) => e.clientRange),
    },
    _bypassSupabaseVirtualSheet: true,
  });

  // 2. Write back the anchor IMPORTRANGE formulas
  await sheets.spreadsheets.values.batchUpdate({
    spreadsheetId: ctx.clientSheetId,
    requestBody: {
      valueInputOption: "USER_ENTERED",
      data: entries.map((e) => ({
        range: e.anchorRange,
        values: [[e.originalFormula]],
      })),
    },
    _bypassSupabaseVirtualSheet: true,
  });

  await supabase
    .from("tenant_key_info")
    .update({ client_materialized_at: null })
    .eq("client_id", ctx.clientId);

  return {
    success: true,
    clientName: ctx.clientName,
    restoredRangesCount: entries.length,
  };
}

/**
 * Switches a client's master_mode between 'sheet' and 'supabase'
 */
export async function setClientMasterMode(clientName, masterMode) {
  const cleanMode = masterMode === "supabase" ? "supabase" : "sheet";
  const supabase = getSupabaseAdmin();
  if (!supabase) throw new Error("Supabase is not configured.");

  if (cleanMode === "sheet") {
    const { data: cur } = await supabase
      .from("clients")
      .select("master_sheet_id, grid_storage_retired")
      .eq("client_name", clientName)
      .maybeSingle();
    if (cur?.grid_storage_retired) {
      throw new Error(`Cannot downgrade "${clientName}" to legacy grid sheets after grid storage has been retired.`);
    }
    if (!cur?.master_sheet_id || isVirtualSupabaseSheetId(cur.master_sheet_id)) {
      throw new Error(`Cannot switch "${clientName}" Master & Recon to Google Sheets because no Google Master Sheet was provisioned for this client.`);
    }
  }

  const { data, error } = await supabase
    .from("clients")
    .update({ master_mode: cleanMode, updated_at: new Date().toISOString() })
    .eq("client_name", clientName)
    .select("id, client_name, master_mode, client_mode")
    .maybeSingle();

  if (error) throw new Error(error.message);
  _sheetContextCache.expiresAt = 0;
  return data;
}

/**
 * Switches a client's client_mode between 'sheet' and 'supabase'
 */
export async function setClientMode(clientName, clientMode) {
  const cleanMode = clientMode === "supabase" ? "supabase" : "sheet";
  const supabase = getSupabaseAdmin();
  if (!supabase) throw new Error("Supabase is not configured.");

  let resetMetadataPatch = null;
  if (cleanMode === "sheet") {
    const { data: cur } = await supabase
      .from("clients")
      .select("client_sheet_id, grid_storage_retired, metadata")
      .eq("client_name", clientName)
      .maybeSingle();
    if (cur?.grid_storage_retired) {
      throw new Error(`Cannot downgrade "${clientName}" to legacy grid sheets after grid storage has been retired.`);
    }
    if (!cur?.client_sheet_id || isVirtualSupabaseSheetId(cur.client_sheet_id)) {
      throw new Error(`Cannot switch "${clientName}" Client Portal to Google Sheets because no Google Client Sheet was provisioned for this client.`);
    }
    resetMetadataPatch = {
      ...(cur?.metadata && typeof cur.metadata === "object" ? cur.metadata : {}),
      sheet_bridge_mode: "off",
    };
  }

  const { data, error } = await supabase
    .from("clients")
    .update({
      client_mode: cleanMode,
      ...(resetMetadataPatch ? { metadata: resetMetadataPatch } : {}),
      updated_at: new Date().toISOString(),
    })
    .eq("client_name", clientName)
    .select("id, client_name, master_mode, client_mode")
    .maybeSingle();

  if (error) throw new Error(error.message);
  _sheetContextCache.expiresAt = 0;
  return data;
}

/**
 * Full 1-click seeding of a client's Client Sheet (all 31 core tabs + Outgoings notes)
 * into Supabase Stage 4 virtual grids & structured relational tables.
 */
export async function seedClientSheetToSupabase(sheets, clientName = "APPTEST") {
  const supabase = getSupabaseAdmin();
  if (!supabase) throw new Error("Supabase is not configured.");

  invalidateMasterEngineCache(clientName, null, null, { invalidateSheetContext: true });
  const ctx = await resolveSupabaseSheetContext({ clientName });
  if (!ctx || !ctx.clientSheetId) {
    throw new Error(`Client "${clientName}" not found or missing clientSheetId.`);
  }
  if (isVirtualSupabaseSheetId(ctx.clientSheetId)) {
    throw new Error(`Client "${clientName}" was provisioned directly in Supabase and has no Google Client Sheet to sync from.`);
  }

  const metaResp = await sheets.spreadsheets.get({
    spreadsheetId: ctx.clientSheetId,
    fields: "sheets(properties(sheetId,title))",
    _bypassSupabaseVirtualSheet: true,
  });
  const existingTitles = new Set((metaResp.data.sheets || []).map((s) => s.properties.title));
  const tabsToFetch = CORE_CLIENT_TABS.filter((t) => existingTitles.has(t));

  // Fetch cell notes across note-bearing tabs (Outgoings, Confirmed, Pipeline, Cash, Salaries, NBtoFind)
  const noteRangeSpecs = {
    Outgoings: { range: "Outgoings!G13:AV226", startRow0: 12, startCol0: 6 },
    Confirmed: { range: "Confirmed!AP2:CR500", startRow0: 1, startCol0: 41 },
    Pipeline: { range: "Pipeline!AP2:CR300", startRow0: 1, startCol0: 41 },
    Cash: { range: "Cash!B1:AK76", startRow0: 0, startCol0: 1 },
    Salaries: { range: "Salaries!A4:I53", startRow0: 3, startCol0: 0 },
    NBtoFind: { range: "NBtoFind!A1:AV25", startRow0: 0, startCol0: 0 },
  };
  const notesByTab = Object.create(null);
  const noteTabsPresent = Object.keys(noteRangeSpecs).filter((t) => existingTitles.has(t));
  if (noteTabsPresent.length > 0) {
    try {
      const notesResp = await sheets.spreadsheets.get({
        spreadsheetId: ctx.clientSheetId,
        ranges: noteTabsPresent.map((t) => noteRangeSpecs[t].range),
        fields: "sheets(properties.title,data(startRow,startColumn,rowData.values.note))",
        _bypassSupabaseVirtualSheet: true,
      });
      for (const sheetObj of notesResp?.data?.sheets || []) {
        const tName = sheetObj?.properties?.title;
        const cfg = noteRangeSpecs[tName];
        if (!tName || !cfg) continue;
        const gridData = sheetObj?.data?.[0];
        const sR = Number(gridData?.startRow ?? cfg.startRow0);
        const sC = Number(gridData?.startColumn ?? cfg.startCol0);
        const tabNotes = Object.create(null);
        (gridData?.rowData || []).forEach((rObj, rOff) => {
          (rObj?.values || []).forEach((vObj, cOff) => {
            if (vObj?.note) {
              tabNotes[`${sR + rOff}:${sC + cOff}`] = String(vObj.note);
            }
          });
        });
        notesByTab[tName] = tabNotes;
      }
    } catch (e) {
      console.warn(`[masterEngineService] Client Sheet notes fetch warning (${clientName}):`, e.message);
    }
  }
  const outNotesMap = notesByTab.Outgoings || {};

  const grids = Object.create(null);
  const chunkSize = 8;
  for (let i = 0; i < tabsToFetch.length; i += chunkSize) {
    const batch = tabsToFetch.slice(i, i + chunkSize);
    const ranges = batch.map((t) => `'${t}'`);
    const [valResp, formResp] = await Promise.all([
      sheets.spreadsheets.values.batchGet({
        spreadsheetId: ctx.clientSheetId,
        ranges,
        valueRenderOption: "UNFORMATTED_VALUE",
        _bypassSupabaseVirtualSheet: true,
      }),
      sheets.spreadsheets.values.batchGet({
        spreadsheetId: ctx.clientSheetId,
        ranges,
        valueRenderOption: "FORMULA",
        _bypassSupabaseVirtualSheet: true,
      }),
    ]);

    for (let j = 0; j < batch.length; j++) {
      const tabName = batch[j];
      const valuesGrid = valResp.data.valueRanges?.[j]?.values || [];
      const formulasGrid = formResp.data.valueRanges?.[j]?.values || valuesGrid;
      const notesGrid = notesByTab[tabName] || {};
      grids[tabName] = {
        values: valuesGrid,
        formulas: formulasGrid,
        notes: notesGrid,
      };
      await saveVirtualTabGrid_(ctx, "client", tabName, valuesGrid, formulasGrid, notesGrid);
    }
  }

  await syncStructuredClientTablesFromGrids_(ctx, grids, null, { force: true }).catch((e) =>
    console.warn("[masterEngineService] Stage 4 relational sync warning:", e.message)
  );
  await syncPhase2RelationalJobsIfEnabled_(ctx, tabsToFetch);
  await syncPhase3OperatingInputsIfEnabled_(ctx, tabsToFetch);
  await syncPhase5FinancialsIfEnabled_(ctx, tabsToFetch);

  await import("./clientSheetBridgeService.js")
    .then(({ seedSheetBridgeBaselineFromSheetSeed }) => seedSheetBridgeBaselineFromSheetSeed(ctx, grids))
    .catch((e) => console.warn("[masterEngineService] Sheet bridge baseline seed warning:", e.message));

  invalidateMasterEngineCache(ctx.clientName);

  return {
    success: true,
    clientName: ctx.clientName,
    clientSheetId: ctx.clientSheetId,
    masterSheetId: ctx.masterSheetId,
    clientTabsSynced: tabsToFetch.length,
    outgoingsNotesCount: Object.keys(outNotesMap).length,
    usedRoleFallback: _useClientRoleFallback,
  };
}

/**
 * Manually backfills the 13 normalised workbook mirror tables (Stage 2 raw mirrors &
 * Stage 4 client tables) directly from live virtual grids in `master_sheet_grids`.
 */
export async function backfillNormalizedMirrorTablesFromVirtualGrids(clientName = "APPTEST") {
  const supabase = getSupabaseAdmin();
  if (!supabase) throw new Error("Supabase is not configured.");

  const ctx = await resolveSupabaseSheetContext({ clientName });
  if (!ctx) throw new Error(`Client "${clientName}" not found in Supabase clients registry.`);

  const masterSourceTabs = ["InvFromApp", "JnlsFromApp", "PLFromApp", "DataFromCRM", "TimeComp"];
  const clientMirrorTabs = ["Confirmed", "Pipeline", "Outgoings", "Salaries", "Budget", "NBtoFind", "Cash"];

  const [masterRes, reconRes, clientRes] = await Promise.all([
    supabase
      .from("master_sheet_grids")
      .select("tab_name, values_grid")
      .eq("client_name", ctx.clientName)
      .eq("sheet_role", "master")
      .in("tab_name", masterSourceTabs),
    supabase
      .from("master_sheet_grids")
      .select("tab_name, values_grid")
      .eq("client_name", ctx.clientName)
      .eq("sheet_role", "recon"),
    supabase
      .from("master_sheet_grids")
      .select("tab_name, sheet_role, values_grid, notes_grid, row_count, col_count")
      .eq("client_name", ctx.clientName)
      .or("sheet_role.eq.client,and(sheet_role.eq.master,tab_name.like.Client::%)"),
  ]);

  if (masterRes.error) throw new Error(`Master grid read failed: ${masterRes.error.message}`);
  if (reconRes.error) throw new Error(`Recon grid read failed: ${reconRes.error.message}`);
  if (clientRes.error) throw new Error(`Client grid read failed: ${clientRes.error.message}`);

  const summary = {
    success: true,
    clientName: ctx.clientName,
    invoicesCount: 0,
    directCostsCount: 0,
    plLinesCount: 0,
    crmDealsCount: 0,
    timeEntriesCount: 0,
    reconPeriodsCount: 0,
    learningPatternsCount: 0,
    clientTabsBackfilled: 0,
  };

  let usedPhase4RelationalBackfill = false;
  let relationalMasterSchemaReady = false;
  try {
    const {
      checkPhase4MasterSchemaStatus,
      reconcileClientMasterIngestionFromGrids,
      ALL_PHASE4_MASTER_TABS,
    } = await import("./relationalMasterService.js");
    const st = await checkPhase4MasterSchemaStatus();
    relationalMasterSchemaReady = Boolean(st?.schemaReady);
    if (relationalMasterSchemaReady) {
      const p4 = await reconcileClientMasterIngestionFromGrids(ctx, ALL_PHASE4_MASTER_TABS, {
        forceFullUpsert: true,
        updateBackfillTimestamp: true,
      });
      summary.invoicesCount = p4?.counts?.invoices ?? 0;
      summary.directCostsCount = p4?.counts?.directCosts ?? 0;
      summary.plLinesCount = p4?.counts?.plLines ?? 0;
      summary.crmDealsCount = p4?.counts?.crmDeals ?? 0;
      summary.timeEntriesCount = p4?.counts?.timeEntries ?? 0;
      usedPhase4RelationalBackfill = true;
    }
  } catch (err) {
    console.warn(`[masterEngineService] Phase 4 relational backfill error (${ctx.clientName}):`, err?.message);
    if (relationalMasterSchemaReady) {
      throw err;
    }
  }

  if (!usedPhase4RelationalBackfill && !relationalMasterSchemaReady) {
    for (const row of masterRes.data || []) {
      const vGrid = Array.isArray(row.values_grid) ? row.values_grid : [];
      if (row.tab_name === "InvFromApp") summary.invoicesCount = await syncInvoicesTableFromGrid_(ctx, vGrid);
      else if (row.tab_name === "JnlsFromApp") summary.directCostsCount = await syncDirectCostsTableFromGrid_(ctx, vGrid);
      else if (row.tab_name === "PLFromApp") summary.plLinesCount = await syncPLLinesTableFromGrid_(ctx, vGrid);
      else if (row.tab_name === "DataFromCRM") summary.crmDealsCount = await syncCrmDealsTableFromGrid_(ctx, vGrid);
      else if (row.tab_name === "TimeComp") summary.timeEntriesCount = await syncTimeEntriesTableFromGrid_(ctx, vGrid);
    }
  }

  let usedPhase4ReconBackfill = false;
  try {
    const {
      checkPhase4ReconSchemaStatus,
      isManagedReconTab,
      reconcileClientReconFromGrids,
    } = await import("./relationalReconService.js");
    const stRecon = await checkPhase4ReconSchemaStatus();
    if (stRecon?.schemaReady) {
      const reconTabNames = [...new Set((reconRes.data || []).map((r) => String(r.tab_name || "").trim()).filter((t) => isManagedReconTab(t)))];
      if (reconTabNames.length > 0) {
        const p4r = await reconcileClientReconFromGrids(ctx, reconTabNames, {
          forceFullUpsert: true,
          updateBackfillTimestamp: true,
        });
        summary.reconPeriodsCount = p4r?.periodsCount ?? reconTabNames.filter((t) => /^\d{4}$/.test(t)).length;
        summary.learningPatternsCount = p4r?.learningRulesCount ?? 0;
      }
      usedPhase4ReconBackfill = true;
    }
  } catch (err) {
    console.warn(`[masterEngineService] Phase 4C relational recon backfill warning (${ctx.clientName}):`, err?.message);
  }

  if (!usedPhase4ReconBackfill) {
    const learningPatterns = new Map();
    for (const row of reconRes.data || []) {
      if (!/^\d{4}$/.test(String(row.tab_name || "").trim())) continue;
      const vGrid = Array.isArray(row.values_grid) ? row.values_grid : [];
      await syncReconPeriodAndItemsFromGrid_(ctx, row.tab_name, vGrid);
      summary.reconPeriodsCount++;
      for (let r = 2; r < Math.min(vGrid.length, 200); r++) {
        const cells = vGrid[r] || [];
        const payee = String(cells[3] || cells[4] || "").trim().toLowerCase();
        const cat = String(cells[16] || "").trim();
        if (payee && cat && !cat.startsWith("#")) {
          const key = `${payee}:::${cat}`;
          learningPatterns.set(key, {
            match_pattern: payee,
            category: cat,
            confidence_count: (learningPatterns.get(key)?.confidence_count || 0) + 1,
          });
        }
      }
    }

    if (learningPatterns.size > 0) {
      const dedupByPattern = new Map();
      for (const item of learningPatterns.values()) {
        const existing = dedupByPattern.get(item.match_pattern);
        if (!existing || item.confidence_count > existing.confidence_count) {
          dedupByPattern.set(item.match_pattern, {
            client_id: ctx.clientId,
            client_name: ctx.clientName,
            match_pattern: item.match_pattern,
            category: item.category,
            confidence_count: item.confidence_count,
            updated_at: new Date().toISOString(),
          });
        }
      }
      const rows = [...dedupByPattern.values()];
      await supabase.from("bank_recon_learning_map").delete().eq("client_name", ctx.clientName);
      for (let i = 0; i < rows.length; i += 200) {
        await supabase.from("bank_recon_learning_map").insert(rows.slice(i, i + 200));
      }
      summary.learningPatternsCount = rows.length;
    }
  }

  const clientMirrorSet = new Set(clientMirrorTabs);
  const clientGrids = {};
  for (const row of clientRes.data || []) {
    const cleanTab = String(row.tab_name || "").startsWith("Client::")
      ? row.tab_name.slice(8)
      : row.tab_name;
    if (!clientMirrorSet.has(cleanTab) || clientGrids[cleanTab]) continue;
    expandClientTabFromStorage_(row, cleanTab, { valuesOnly: true });
    clientGrids[cleanTab] = {
      values: row.values_grid || [],
      notes: cleanTab === "Outgoings" ? row.notes_grid || {} : {},
    };
  }
  const clientTabNames = Object.keys(clientGrids);
  if (clientTabNames.length > 0) {
    await syncStructuredClientTablesFromGrids_(ctx, clientGrids, clientTabNames, { force: true });
    summary.clientTabsBackfilled = clientTabNames.length;
  }

  try {
    const {
      checkPhase5FinancialsSchemaStatus,
      reconcileClientFinancialsFromGrids,
    } = await import("./relationalFinancialsService.js");
    const stFin = await checkPhase5FinancialsSchemaStatus();
    if (stFin?.schemaReady) {
      await reconcileClientFinancialsFromGrids(ctx, null, {
        forceFullUpsert: true,
        updateBackfillTimestamp: true,
      });
    }
  } catch (err) {
    console.warn(`[masterEngineService] Phase 5 relational financials backfill warning (${ctx.clientName}):`, err?.message);
  }

  return summary;
}

const ALL_PAUSED_MIRROR_TABLES = [
  "client_jobs",
  "client_outgoings",
  "client_salaries",
  "client_budgets_and_targets",
  "client_cash_balances",
];

/**
 * Clears stale historical rows from the 14 write-only SQL mirror tables
 * when normalized mirror syncing is paused (`PULSE_SYNC_NORMALIZED_MIRROR_TABLES=false`).
 */
export async function clearPausedNormalizedMirrorTables({ force = false } = {}) {
  if (shouldSyncNormalizedMirrorTables() && !force) {
    throw new Error(
      "Normalized SQL mirror table sync is currently enabled; disable PULSE_SYNC_NORMALIZED_MIRROR_TABLES before clearing mirror tables."
    );
  }
  const supabase = getSupabaseAdmin();
  if (!supabase) throw new Error("Supabase is not configured.");

  const deletedByTable = {};
  let totalDeleted = 0;

  for (const tbl of ALL_PAUSED_MIRROR_TABLES) {
    const { count, error } = await supabase
      .from(tbl)
      .delete({ count: "exact" })
      .not("id", "is", null);
    if (error) {
      throw new Error(`Failed clearing ${tbl}: ${error.message}`);
    }
    const n = count || 0;
    deletedByTable[tbl] = n;
    totalDeleted += n;
  }

  return {
    success: true,
    totalDeleted,
    deletedByTable,
  };
}

let _verifiedStage2SchemaReady = false;

let _cachedSqlFiles = null;

function readCachedMigrationSqlFiles_() {
  if (_cachedSqlFiles) return _cachedSqlFiles;
  let migrationSql = "";
  let clockMigrationSql = "";
  try {
    const sqlPath = path.join(process.cwd(), "supabase", "migrations", "0002_stage2_master_and_recon.sql");
    if (fs.existsSync(sqlPath)) {
      migrationSql = fs.readFileSync(sqlPath, "utf8");
    }
  } catch {
    // ignore
  }
  try {
    const clockSqlPath = path.join(process.cwd(), "supabase", "migrations", "0003_supabase_30m_cron_clock.sql");
    if (fs.existsSync(clockSqlPath)) {
      clockMigrationSql = fs.readFileSync(clockSqlPath, "utf8");
    }
  } catch {
    // ignore
  }
  _cachedSqlFiles = { migrationSql, clockMigrationSql };
  return _cachedSqlFiles;
}

/**
 * Returns Stage 2 table counts, client master_mode / client_mode status, and virtual tabs for PMA DB & Workbook Inspector
 */
export async function getStage2Status(targetClientName = "APPTEST") {
  if (!isSupabaseConfigured()) {
    return { configured: false, schemaReady: false, tables: [], clients: [] };
  }
  const supabase = getSupabaseAdmin();

  let execLogClientsResp = { data: [] };
  const [
    tableResults,
    clientsResp,
    allKiResp,
    allGridsResp,
    allSchedsResp,
    allIntsResp,
    targetGridsResp,
    clockStatus,
    phase2JobsStats,
    phase3InputsStats,
    phase4MasterStats,
    phase4ReconStats,
    phase5FinancialsStats,
    phase6NativeStats,
    phase6ConnectorsStats,
    phase6SyncStats,
    phase6RetirementStats,
    phase7aSchemaStats,
    phase7bSchemaStats,
    phase7cSchemaStats,
    phase7dSchemaStats,
    phase7eSchemaStats,
    phase8SchemaStats,
    _execLogPlaceholder,
    bpTabRowsResp,
  ] = await Promise.all([
    Promise.all(
      STAGE2_TABLES.map(async (t) => {
        if (_verifiedStage2SchemaReady && !shouldSyncNormalizedMirrorTables() && PAUSED_STAGE2_MIRROR_TABLES.has(t.name)) {
          return { ...t, exists: true, count: 0, mirrorPaused: true };
        }
        try {
          const { count, error } = await supabase
            .from(t.name)
            .select("client_name", { count: "exact", head: true })
            .eq("client_name", targetClientName);
          if (error) {
            return { ...t, exists: false, count: 0, error: error.message };
          }
          return { ...t, exists: true, count: count ?? 0 };
        } catch (err) {
          return { ...t, exists: false, count: 0, error: err.message };
        }
      })
    ),
    (() =>
      supabase
        .from("clients")
        .select("id, client_name, normalized_key, status, master_mode, client_mode, jobs_mode, jobs_read_mode, inputs_mode, inputs_read_mode, master_ingestion_mode, master_read_mode, recon_mode, recon_read_mode, financials_mode, financials_read_mode, client_compute_mode, master_compute_mode, connector_pull_mode, sync_orchestrator_mode, grid_storage_retired, grid_retired_at, comparison_exec_mode, jobs_write_mode, proactive_exec_mode, calc_exec_mode, automator_exec_mode, phase8_mode, phase9_calc_mode, bridge_codec_mode, client_sheet_id, master_sheet_id, recon_sheet_id, metadata")
        .order("client_name", { ascending: true })
        .then(async (res) => {
          if (res.error && (String(res.error.message || "").includes("bridge_codec_mode") || String(res.error.message || "").includes("phase9_calc_mode"))) {
            res = await supabase
              .from("clients")
              .select("id, client_name, normalized_key, status, master_mode, client_mode, jobs_mode, jobs_read_mode, inputs_mode, inputs_read_mode, master_ingestion_mode, master_read_mode, recon_mode, recon_read_mode, financials_mode, financials_read_mode, client_compute_mode, master_compute_mode, connector_pull_mode, sync_orchestrator_mode, grid_storage_retired, grid_retired_at, comparison_exec_mode, jobs_write_mode, proactive_exec_mode, calc_exec_mode, automator_exec_mode, phase8_mode, client_sheet_id, master_sheet_id, recon_sheet_id, metadata")
              .order("client_name", { ascending: true });
          }
          if (res.error && String(res.error.message || "").includes("phase8_mode")) {
            res = await supabase
              .from("clients")
              .select("id, client_name, normalized_key, status, master_mode, client_mode, jobs_mode, jobs_read_mode, inputs_mode, inputs_read_mode, master_ingestion_mode, master_read_mode, recon_mode, recon_read_mode, financials_mode, financials_read_mode, client_compute_mode, master_compute_mode, connector_pull_mode, sync_orchestrator_mode, grid_storage_retired, grid_retired_at, comparison_exec_mode, jobs_write_mode, proactive_exec_mode, calc_exec_mode, automator_exec_mode, client_sheet_id, master_sheet_id, recon_sheet_id, metadata")
              .order("client_name", { ascending: true });
          }
          if (res.error && String(res.error.message || "").includes("automator_exec_mode")) {
            res = await supabase
              .from("clients")
              .select("id, client_name, normalized_key, status, master_mode, client_mode, jobs_mode, jobs_read_mode, inputs_mode, inputs_read_mode, master_ingestion_mode, master_read_mode, recon_mode, recon_read_mode, financials_mode, financials_read_mode, client_compute_mode, master_compute_mode, connector_pull_mode, sync_orchestrator_mode, grid_storage_retired, grid_retired_at, comparison_exec_mode, jobs_write_mode, proactive_exec_mode, calc_exec_mode, client_sheet_id, master_sheet_id, recon_sheet_id, metadata")
              .order("client_name", { ascending: true });
          }
          if (res.error && String(res.error.message || "").includes("calc_exec_mode")) {
            res = await supabase
              .from("clients")
              .select("id, client_name, normalized_key, status, master_mode, client_mode, jobs_mode, jobs_read_mode, inputs_mode, inputs_read_mode, master_ingestion_mode, master_read_mode, recon_mode, recon_read_mode, financials_mode, financials_read_mode, client_compute_mode, master_compute_mode, connector_pull_mode, sync_orchestrator_mode, grid_storage_retired, grid_retired_at, comparison_exec_mode, jobs_write_mode, proactive_exec_mode, client_sheet_id, master_sheet_id, recon_sheet_id, metadata")
              .order("client_name", { ascending: true });
          }
          if (res.error && String(res.error.message || "").includes("proactive_exec_mode")) {
            res = await supabase
              .from("clients")
              .select("id, client_name, normalized_key, status, master_mode, client_mode, jobs_mode, jobs_read_mode, inputs_mode, inputs_read_mode, master_ingestion_mode, master_read_mode, recon_mode, recon_read_mode, financials_mode, financials_read_mode, client_compute_mode, master_compute_mode, connector_pull_mode, sync_orchestrator_mode, grid_storage_retired, grid_retired_at, comparison_exec_mode, jobs_write_mode, client_sheet_id, master_sheet_id, recon_sheet_id, metadata")
              .order("client_name", { ascending: true });
          }
          if (res.error && (String(res.error.message || "").includes("comparison_exec_mode") || String(res.error.message || "").includes("jobs_write_mode"))) {
            res = await supabase
              .from("clients")
              .select("id, client_name, normalized_key, status, master_mode, client_mode, jobs_mode, jobs_read_mode, inputs_mode, inputs_read_mode, master_ingestion_mode, master_read_mode, recon_mode, recon_read_mode, financials_mode, financials_read_mode, client_compute_mode, master_compute_mode, connector_pull_mode, sync_orchestrator_mode, grid_storage_retired, grid_retired_at, client_sheet_id, master_sheet_id, recon_sheet_id, metadata")
              .order("client_name", { ascending: true });
          }
          if (res.error && String(res.error.message || "").includes("grid_storage_retired")) {
            res = await supabase
              .from("clients")
              .select("id, client_name, normalized_key, status, master_mode, client_mode, jobs_mode, jobs_read_mode, inputs_mode, inputs_read_mode, master_ingestion_mode, master_read_mode, recon_mode, recon_read_mode, financials_mode, financials_read_mode, client_compute_mode, master_compute_mode, connector_pull_mode, sync_orchestrator_mode, client_sheet_id, master_sheet_id, recon_sheet_id, metadata")
              .order("client_name", { ascending: true });
          }
          if (res.error && String(res.error.message || "").includes("sync_orchestrator_mode")) {
            res = await supabase
              .from("clients")
              .select("id, client_name, normalized_key, status, master_mode, client_mode, jobs_mode, jobs_read_mode, inputs_mode, inputs_read_mode, master_ingestion_mode, master_read_mode, recon_mode, recon_read_mode, financials_mode, financials_read_mode, client_compute_mode, master_compute_mode, connector_pull_mode, client_sheet_id, master_sheet_id, recon_sheet_id, metadata")
              .order("client_name", { ascending: true });
          }
          if (res.error && (String(res.error.message || "").includes("client_compute_mode") || String(res.error.message || "").includes("master_compute_mode") || String(res.error.message || "").includes("connector_pull_mode"))) {
            res = await supabase
              .from("clients")
              .select("id, client_name, normalized_key, status, master_mode, client_mode, jobs_mode, jobs_read_mode, inputs_mode, inputs_read_mode, master_ingestion_mode, master_read_mode, recon_mode, recon_read_mode, financials_mode, financials_read_mode, client_sheet_id, master_sheet_id, recon_sheet_id, metadata")
              .order("client_name", { ascending: true });
          }
          if (res.error && (String(res.error.message || "").includes("financials_mode") || String(res.error.message || "").includes("financials_read_mode"))) {
            res = await supabase
              .from("clients")
              .select("id, client_name, normalized_key, status, master_mode, client_mode, jobs_mode, jobs_read_mode, inputs_mode, inputs_read_mode, master_ingestion_mode, master_read_mode, recon_mode, recon_read_mode, client_sheet_id, master_sheet_id, recon_sheet_id, metadata")
              .order("client_name", { ascending: true });
          }
          if (res.error && (String(res.error.message || "").includes("recon_mode") || String(res.error.message || "").includes("recon_read_mode"))) {
            res = await supabase
              .from("clients")
              .select("id, client_name, normalized_key, status, master_mode, client_mode, jobs_mode, jobs_read_mode, inputs_mode, inputs_read_mode, master_ingestion_mode, master_read_mode, client_sheet_id, master_sheet_id, recon_sheet_id, metadata")
              .order("client_name", { ascending: true });
          }
          if (res.error && (String(res.error.message || "").includes("master_ingestion_mode") || String(res.error.message || "").includes("master_read_mode"))) {
            res = await supabase
              .from("clients")
              .select("id, client_name, normalized_key, status, master_mode, client_mode, jobs_mode, jobs_read_mode, inputs_mode, inputs_read_mode, client_sheet_id, master_sheet_id, recon_sheet_id, metadata")
              .order("client_name", { ascending: true });
          }
          if (res.error && (String(res.error.message || "").includes("inputs_mode") || String(res.error.message || "").includes("jobs_read_mode"))) {
            return supabase
              .from("clients")
              .select("id, client_name, normalized_key, status, master_mode, client_mode, client_sheet_id, master_sheet_id, recon_sheet_id, metadata")
              .order("client_name", { ascending: true });
          }
          return res;
        }))(),
    supabase
      .from("tenant_key_info")
      .select("client_name, accounting_tool, crm_tool, crm_drives, client_materialized_at, updated_at")
      .then((r) => r)
      .catch(() => ({ data: [] })),
    (async () => {
      try {
        const all = [];
        for (let from = 0; ; from += 1000) {
          const { data, error } = await supabase
            .from("master_sheet_grids")
            .select("client_name, sheet_role, tab_name, updated_at")
            .order("client_name", { ascending: true })
            .order("sheet_role", { ascending: true })
            .order("tab_name", { ascending: true })
            .range(from, from + 999);
          if (error || !Array.isArray(data) || data.length === 0) break;
          all.push(...data);
          if (data.length < 1000) break;
        }
        return { data: all };
      } catch {
        return { data: [] };
      }
    })(),
    supabase
      .from("sync_schedules")
      .select("client_name, inv_freq, crm_freq, exp_freq, last_inv_run, last_crm_run, last_exp_run")
      .then((r) => r)
      .catch(() => ({ data: [] })),
    supabase
      .from("tenant_integrations")
      .select("client_id, tool, status")
      .then((r) => r)
      .catch(() => ({ data: [] })),
    supabase
      .from("master_sheet_grids")
      .select("sheet_role, tab_name, row_count, col_count, updated_at")
      .eq("client_name", targetClientName)
      .order("tab_name", { ascending: true })
      .then((r) => r)
      .catch(() => ({ data: [] })),
    getSupabaseClockStatusAndSyncConfig().catch(() => null),
    import("./relationalJobsService.js")
      .then(({ getPhase2RelationalOverviewStats }) =>
        getPhase2RelationalOverviewStats([])
      )
      .catch(() => null),
    import("./relationalInputsService.js")
      .then(({ getPhase3RelationalOverviewStats }) =>
        getPhase3RelationalOverviewStats([])
      )
      .catch(() => null),
    import("./relationalMasterService.js")
      .then(({ getPhase4MasterOverviewStats }) =>
        getPhase4MasterOverviewStats()
      )
      .catch(() => null),
    import("./relationalReconService.js")
      .then(({ getPhase4ReconOverviewStats }) =>
        getPhase4ReconOverviewStats()
      )
      .catch(() => null),
    import("./relationalFinancialsService.js")
      .then(({ getPhase5FinancialsOverviewStats }) =>
        getPhase5FinancialsOverviewStats()
      )
      .catch(() => null),
    import("./nativeClientCalcService.js")
      .then(({ getPhase6NativeComputeOverviewStats }) =>
        getPhase6NativeComputeOverviewStats()
      )
      .catch(() => null),
    import("./nativeConnectorsParityService.js")
      .then(({ getPhase6NativeConnectorsOverviewStats }) =>
        getPhase6NativeConnectorsOverviewStats()
      )
      .catch(() => null),
    import("./nativeSyncOrchestratorService.js")
      .then(({ getPhase6NativeSyncOverviewStats }) =>
        getPhase6NativeSyncOverviewStats()
      )
      .catch(() => null),
    import("./gridRetirementService.js")
      .then(({ getPhase6eRetirementOverviewStats }) =>
        getPhase6eRetirementOverviewStats()
      )
      .catch(() => null),
    import("./relationalComparisonEngine.js")
      .then(({ checkPhase7aDiscrepanciesSchemaStatus }) =>
        checkPhase7aDiscrepanciesSchemaStatus()
      )
      .catch(() => null),
    import("./relationalWorkspaceService.js")
      .then(({ checkPhase7bDirectWritesSchemaStatus }) =>
        checkPhase7bDirectWritesSchemaStatus()
      )
      .catch(() => null),
    import("./relationalProactiveService.js")
      .then(({ checkPhase7cProactiveSchemaStatus }) =>
        checkPhase7cProactiveSchemaStatus()
      )
      .catch(() => null),
    import("./relationalCalcService.js")
      .then(({ getPhase7dCalcOverviewStats }) =>
        getPhase7dCalcOverviewStats()
      )
      .catch(() => null),
    import("./nativeOutgoingsSyncService.js")
      .then(({ getPhase7eAutomatorOverviewStats }) =>
        getPhase7eAutomatorOverviewStats()
      )
      .catch(() => null),
    import("./phase8BridgeLayoutService.js")
      .then(({ getPhase8FoundationOverviewStats }) =>
        getPhase8FoundationOverviewStats([])
      )
      .catch(() => null),
    Promise.resolve({ data: [] }),
    (async () => {
      try {
        const all = [];
        for (let from = 0; ; from += 1000) {
          const { data, error } = await supabase
            .from("pulse_client_tab_blueprints")
            .select("client_id, tab_name, updated_at")
            .order("id", { ascending: true })
            .range(from, from + 999);
          if (error || !Array.isArray(data) || data.length === 0) break;
          all.push(...data);
          if (data.length < 1000) break;
        }
        return { data: all };
      } catch {
        return { data: [] };
      }
    })(),
  ]);

  const schemaReady = _verifiedStage2SchemaReady || tableResults.every((t) => t.exists);
  if (schemaReady) _verifiedStage2SchemaReady = true;

  const clientsData = clientsResp?.data || [];
  let keyInfoMeta = null;
  let availableTabs = { master: [], recon: [], client: [] };
  let enrichedClients = clientsData;

  if (schemaReady) {
    // Probe execution log presence with 1 indexed row per client instead of scanning the entire table.
    const probedExecLogs = await Promise.all(
      (clientsData || []).map(async (c) => {
        if (!c?.id) return null;
        try {
          const { data } = await supabase
            .from("pulse_execution_logs")
            .select("client_id")
            .eq("client_id", c.id)
            .limit(1);
          return Array.isArray(data) && data.length > 0 ? { client_id: c.id } : null;
        } catch {
          return null;
        }
      })
    );
    execLogClientsResp = { data: probedExecLogs.filter(Boolean) };
    const allKi = allKiResp?.data || [];
    const allGrids = allGridsResp?.data || [];
    const allScheds = allSchedsResp?.data || [];
    const allInts = allIntsResp?.data || [];
    const targetGrids = targetGridsResp?.data || [];

    const kiByClient = new Map();
    for (const k of allKi || []) {
      kiByClient.set(String(k.client_name || "").trim().toUpperCase(), k);
    }

    const schedByClient = new Map();
    for (const s of allScheds || []) {
      schedByClient.set(String(s.client_name || "").trim().toUpperCase(), s);
    }

    const intsByClientId = new Map();
    for (const row of allInts || []) {
      if (!row.client_id || row.status === "disconnected") continue;
      if (!intsByClientId.has(row.client_id)) intsByClientId.set(row.client_id, []);
      intsByClientId.get(row.client_id).push(String(row.tool || "").trim());
    }

    const execLogClientIds = new Set(
      (execLogClientsResp?.data || []).map((r) => r.client_id).filter(Boolean)
    );
    const blueprintsByClientId = new Map();
    for (const bp of bpTabRowsResp?.data || []) {
      if (!bp.client_id || !bp.tab_name) continue;
      if (!blueprintsByClientId.has(bp.client_id)) blueprintsByClientId.set(bp.client_id, []);
      blueprintsByClientId.get(bp.client_id).push(bp);
    }
    const gridStatsByClient = new Map();
    for (const g of allGrids || []) {
      const cKey = String(g.client_name || "").trim().toUpperCase();
      if (!gridStatsByClient.has(cKey)) {
        gridStatsByClient.set(cKey, {
          masterTabCount: 0,
          reconTabCount: 0,
          clientTabCount: 0,
          hasExecLogs: false,
          lastUpdatedAt: null,
        });
      }
      const st = gridStatsByClient.get(cKey);
      if (g.sheet_role === "recon") {
        st.reconTabCount++;
      } else if (g.sheet_role === "client" || String(g.tab_name || "").startsWith("Client::")) {
        st.clientTabCount++;
      } else if (g.tab_name === "GasExecLogs") {
        st.hasExecLogs = true;
      } else if (g.tab_name !== "GasScriptProps" && g.tab_name !== "SheetBridgeBaseline") {
        st.masterTabCount++;
      }
      if (g.updated_at && (!st.lastUpdatedAt || g.updated_at > st.lastUpdatedAt)) {
        st.lastUpdatedAt = g.updated_at;
      }
    }

    keyInfoMeta = kiByClient.get(String(targetClientName || "").trim().toUpperCase()) || null;
    for (const g of targetGrids || []) {
      if (g.sheet_role === "recon") {
        availableTabs.recon.push(g);
      } else if (g.sheet_role === "client" || String(g.tab_name || "").startsWith("Client::")) {
        availableTabs.client.push({
          ...g,
          sheet_role: "client",
          tab_name: String(g.tab_name || "").startsWith("Client::") ? g.tab_name.slice(8) : g.tab_name,
        });
      } else if (g.tab_name !== "GasExecLogs" && g.tab_name !== "GasScriptProps" && g.tab_name !== "SheetBridgeBaseline") {
        availableTabs.master.push(g);
      }
    }

    const targetClientRow = (clientsData || []).find(
      (c) => String(c.client_name || "").trim().toUpperCase() === String(targetClientName || "").trim().toUpperCase()
    );
    const targetSyncMode = String(
      targetClientRow?.sync_orchestrator_mode || targetClientRow?.metadata?.sync_orchestrator_mode || "grid_gas"
    ).trim().toLowerCase();
    if (targetClientRow && targetSyncMode === "native") {
      if (availableTabs.client.length === 0) {
        const bps = blueprintsByClientId.get(targetClientRow.id) || [];
        availableTabs.client = bps.map((bp) => ({
          sheet_role: "client",
          tab_name: bp.tab_name,
          row_count: null,
          col_count: null,
          updated_at: bp.updated_at || null,
        }));
      }
      if (availableTabs.master.length === 0) {
        availableTabs.master = CORE_MASTER_TABS
          .filter((t) => t !== "GasExecLogs" && t !== "GasScriptProps" && t !== "SheetBridgeBaseline")
          .map((tab_name) => ({
            sheet_role: "master",
            tab_name,
            row_count: null,
            col_count: null,
            updated_at: null,
          }));
      }
      if (availableTabs.recon.length === 0) {
        let rcData = null;
        try {
          const { data } = await supabase
            .from("pulse_recon_configs")
            .select("tab_list, updated_at")
            .eq("client_name", targetClientRow.client_name)
            .maybeSingle();
          rcData = data || null;
        } catch {
          rcData = null;
        }
        const rawTabList = Array.isArray(rcData?.tab_list) ? rcData.tab_list : [];
        const reconTabs = Array.from(
          new Set([
            "KeyInfo",
            "PLAdds",
            ...rawTabList
              .map((raw) => (typeof raw === "string" ? raw : raw?.tab_name))
              .filter(Boolean),
          ])
        );
        availableTabs.recon = reconTabs.map((tab_name) => ({
          sheet_role: "recon",
          tab_name,
          row_count: null,
          col_count: null,
          updated_at: rcData?.updated_at || null,
        }));
      }
    }

    enrichedClients = (clientsData || []).map((c) => {
      const cKey = String(c.client_name || "").trim().toUpperCase();
      const ki = kiByClient.get(cKey) || null;
      const sc = schedByClient.get(cKey) || null;
      const vaultTools = intsByClientId.get(c.id) || [];
      const fallbackAcc = vaultTools.find((t) => /^(xero|quickbooks|qbo)$/i.test(t)) || "";
      const fallbackCrm =
        vaultTools.find((t) => /^(capsule|pipedrive|hubspot|monday|clickup|close)$/i.test(t)) || "";
      const gs = gridStatsByClient.get(cKey) || {
        masterTabCount: 0,
        reconTabCount: 0,
        clientTabCount: 0,
        hasExecLogs: false,
        lastUpdatedAt: null,
      };
      return {
        ...c,
        hasRealClientSheet: Boolean(c.client_sheet_id && !isVirtualSupabaseSheetId(c.client_sheet_id)),
        hasRealMasterSheet: Boolean(c.master_sheet_id && !isVirtualSupabaseSheetId(c.master_sheet_id)),
        hasRealReconSheet: Boolean(c.recon_sheet_id && !isVirtualSupabaseSheetId(c.recon_sheet_id)),
        sheetBridgeMode: String(c.metadata?.sheet_bridge_mode || "off").trim().toLowerCase(),
        sheetBridgeState: c.metadata?.sheet_bridge_state || null,
        jobsMode: String(c.jobs_mode || c.metadata?.jobs_mode || "grid").trim().toLowerCase(),
        jobsReadMode: String(c.jobs_read_mode || c.metadata?.jobs_read_mode || "grid").trim().toLowerCase(),
        relationalJobsState: c.metadata?.relational_jobs_state || null,
        inputsMode: String(c.inputs_mode || c.metadata?.inputs_mode || "grid").trim().toLowerCase(),
        inputsReadMode: String(c.inputs_read_mode || c.metadata?.inputs_read_mode || "grid").trim().toLowerCase(),
        relationalInputsState: c.metadata?.relational_inputs_state || null,
        masterIngestionMode: String(c.master_ingestion_mode || c.metadata?.master_ingestion_mode || "grid").trim().toLowerCase(),
        masterReadMode: String(c.master_read_mode || c.metadata?.master_read_mode || "grid").trim().toLowerCase(),
        relationalMasterState: c.metadata?.relational_master_state || null,
        reconMode: String(c.recon_mode || c.metadata?.recon_mode || "grid").trim().toLowerCase(),
        reconReadMode: String(c.recon_read_mode || c.metadata?.recon_read_mode || "grid").trim().toLowerCase(),
        relationalReconState: c.metadata?.relational_recon_state || null,
        financialsMode: String(c.financials_mode || c.metadata?.financials_mode || "grid").trim().toLowerCase(),
        financialsReadMode: String(c.financials_read_mode || c.metadata?.financials_read_mode || "grid").trim().toLowerCase(),
        relationalFinancialsState: c.metadata?.relational_financials_state || null,
        clientComputeMode: String(c.client_compute_mode || c.metadata?.client_compute_mode || "grid_gas").trim().toLowerCase(),
        masterComputeMode: String(c.master_compute_mode || c.metadata?.master_compute_mode || "grid_gas").trim().toLowerCase(),
        connectorPullMode: String(c.connector_pull_mode || c.metadata?.connector_pull_mode || "grid_gas").trim().toLowerCase(),
        syncOrchestratorMode: String(c.sync_orchestrator_mode || c.metadata?.sync_orchestrator_mode || "grid_gas").trim().toLowerCase(),
        gridStorageRetired: Boolean(c.grid_storage_retired),
        gridRetiredAt: c.grid_retired_at || null,
        comparisonExecMode: String(c.comparison_exec_mode || c.metadata?.comparison_exec_mode || "grid_virtual").trim().toLowerCase(),
        jobsWriteMode: String(c.jobs_write_mode || c.metadata?.jobs_write_mode || "grid_virtual").trim().toLowerCase(),
        proactiveExecMode: String(c.proactive_exec_mode || c.metadata?.proactive_exec_mode || "grid_virtual").trim().toLowerCase(),
        calcExecMode: String(c.calc_exec_mode || c.metadata?.calc_exec_mode || "grid_virtual").trim().toLowerCase(),
        automatorExecMode: String(c.automator_exec_mode || c.metadata?.automator_exec_mode || "native").trim().toLowerCase(),
        phase8Mode: String(c.phase8_mode || c.metadata?.phase8_mode || "legacy_hybrid").trim().toLowerCase(),
        phase9CalcMode: String(c.phase9_calc_mode || c.metadata?.phase9_calc_mode || "blueprint_ast").trim().toLowerCase(),
        bridgeCodecMode: String(c.bridge_codec_mode || c.metadata?.bridge_codec_mode || "legacy_virtual").trim().toLowerCase(),
        stage1ReadMode: String(c.metadata?.stage1_read_mode || "legacy_grid").trim().toLowerCase(),
        stage2WriteMode: String(c.metadata?.stage2_write_mode || "legacy_grid").trim().toLowerCase(),
        stage3AutomatorMode: String(c.metadata?.stage3_automator_mode || "legacy_grid").trim().toLowerCase(),
        phase7aDiscrepanciesState: c.metadata?.phase7a_discrepancies_state || null,
        nativeClientCalcState: c.metadata?.native_client_calc_state || null,
        nativeMasterCompState: c.metadata?.native_master_comp_state || null,
        nativeConnectorsState: c.metadata?.native_connectors_state || null,
        nativeSyncState: c.metadata?.native_sync_state || null,
        masterTabCount: gs.masterTabCount || (String(c.sync_orchestrator_mode || "").toLowerCase() === "native" ? CORE_MASTER_TABS.length : 0),
        reconTabCount: gs.reconTabCount,
        clientTabCount: gs.clientTabCount || (blueprintsByClientId.get(c.id)?.length || 0),
        hasExecLogs: gs.hasExecLogs || execLogClientIds.has(c.id),
        lastGridUpdatedAt: gs.lastUpdatedAt,
        materializedAt: ki?.client_materialized_at || null,
        accountingTool: ki?.accounting_tool || fallbackAcc,
        crmTool: ki?.crm_tool || fallbackCrm,
        crmDrives: ki?.crm_drives || "",
        invFreq: sc?.inv_freq || "",
        crmFreq: sc?.crm_freq || "",
        expFreq: sc?.exp_freq || "",
        invLastRun: sc?.last_inv_run || null,
        crmLastRun: sc?.last_crm_run || null,
        expLastRun: sc?.last_exp_run || null,
      };
    });
  }

  const { migrationSql, clockMigrationSql } = readCachedMigrationSqlFiles_();

  let backfilledClientsCount = 0;
  let relationalModeClientsCount = 0;
  let relationalReadModeClientsCount = 0;
  let phase3BackfilledCount = 0;
  let inputsModeClientsCount = 0;
  let inputsReadModeClientsCount = 0;
  let phase4BackfilledCount = 0;
  let masterIngestionModeClientsCount = 0;
  let masterReadModeClientsCount = 0;
  let phase4ReconBackfilledCount = 0;
  let reconModeClientsCount = 0;
  let reconReadModeClientsCount = 0;
  let phase5BackfilledCount = 0;
  let financialsModeClientsCount = 0;
  let financialsReadModeClientsCount = 0;
  let phase6ClientBackfilledCount = 0;
  let phase6MasterBackfilledCount = 0;
  let clientComputeNativeCount = 0;
  let clientComputeShadowCount = 0;
  let masterComputeNativeCount = 0;
  let masterComputeShadowCount = 0;
  let connectorNativeCount = 0;
  let connectorShadowCount = 0;
  let phase6ConnectorsBackfilledCount = 0;
  let syncOrchestratorNativeCount = 0;
  let syncOrchestratorShadowCount = 0;
  let phase6SyncBackfilledCount = 0;
  let phase7aRelationalCount = 0;
  let phase7aShadowCount = 0;
  let phase7bDirectCount = 0;
  let phase7cRelationalCount = 0;
  let phase7cShadowCount = 0;
  for (const c of clientsData || []) {
    const p7a = String(c?.comparison_exec_mode || c?.metadata?.comparison_exec_mode || "grid_virtual").trim().toLowerCase();
    if (p7a === "relational") phase7aRelationalCount++;
    else if (p7a === "shadow") phase7aShadowCount++;
    const p7b = String(c?.jobs_write_mode || c?.metadata?.jobs_write_mode || "grid_virtual").trim().toLowerCase();
    if (p7b === "relational_direct") phase7bDirectCount++;
    const p7c = String(c?.proactive_exec_mode || c?.metadata?.proactive_exec_mode || "grid_virtual").trim().toLowerCase();
    if (p7c === "relational") phase7cRelationalCount++;
    else if (p7c === "shadow") phase7cShadowCount++;
    if (c?.metadata?.relational_jobs_state?.lastBackfilledAt) backfilledClientsCount++;
    if (String(c?.jobs_mode || c?.metadata?.jobs_mode || "").trim().toLowerCase() === "relational") relationalModeClientsCount++;
    if (String(c?.jobs_read_mode || c?.metadata?.jobs_read_mode || "").trim().toLowerCase() === "relational") relationalReadModeClientsCount++;
    if (c?.metadata?.relational_inputs_state?.lastBackfilledAt) phase3BackfilledCount++;
    if (String(c?.inputs_mode || c?.metadata?.inputs_mode || "").trim().toLowerCase() === "relational") inputsModeClientsCount++;
    if (String(c?.inputs_read_mode || c?.metadata?.inputs_read_mode || "").trim().toLowerCase() === "relational") inputsReadModeClientsCount++;
    if (c?.metadata?.relational_master_state?.lastBackfilledAt) phase4BackfilledCount++;
    if (String(c?.master_ingestion_mode || c?.metadata?.master_ingestion_mode || "").trim().toLowerCase() === "relational") masterIngestionModeClientsCount++;
    if (String(c?.master_read_mode || c?.metadata?.master_read_mode || "").trim().toLowerCase() === "relational") masterReadModeClientsCount++;
    if (c?.metadata?.relational_recon_state?.lastBackfilledAt) phase4ReconBackfilledCount++;
    if (String(c?.recon_mode || c?.metadata?.recon_mode || "").trim().toLowerCase() === "relational") reconModeClientsCount++;
    if (String(c?.recon_read_mode || c?.metadata?.recon_read_mode || "").trim().toLowerCase() === "relational") reconReadModeClientsCount++;
    if (c?.metadata?.relational_financials_state?.lastBackfilledAt) phase5BackfilledCount++;
    if (String(c?.financials_mode || c?.metadata?.financials_mode || "").trim().toLowerCase() === "relational") financialsModeClientsCount++;
    if (String(c?.financials_read_mode || c?.metadata?.financials_read_mode || "").trim().toLowerCase() === "relational") financialsReadModeClientsCount++;
    if (c?.metadata?.native_client_calc_state?.lastBackfilledAt) phase6ClientBackfilledCount++;
    if (c?.metadata?.native_master_comp_state?.lastBackfilledAt) phase6MasterBackfilledCount++;
    if (c?.metadata?.native_connectors_state?.lastBackfilledAt) phase6ConnectorsBackfilledCount++;
    if (c?.metadata?.native_sync_state?.lastBackfilledAt) phase6SyncBackfilledCount++;
    const cComp = String(c?.client_compute_mode || c?.metadata?.client_compute_mode || "").trim().toLowerCase();
    if (cComp === "native") clientComputeNativeCount++;
    else if (cComp === "shadow") clientComputeShadowCount++;
    const mComp = String(c?.master_compute_mode || c?.metadata?.master_compute_mode || "").trim().toLowerCase();
    if (mComp === "native") masterComputeNativeCount++;
    else if (mComp === "shadow") masterComputeShadowCount++;
    const cPull = String(c?.connector_pull_mode || c?.metadata?.connector_pull_mode || "").trim().toLowerCase();
    if (cPull === "native") connectorNativeCount++;
    else if (cPull === "shadow") connectorShadowCount++;
    const sOrch = String(c?.sync_orchestrator_mode || c?.metadata?.sync_orchestrator_mode || "").trim().toLowerCase();
    if (sOrch === "native") syncOrchestratorNativeCount++;
    else if (sOrch === "shadow") syncOrchestratorShadowCount++;
  }

  return {
    configured: true,
    schemaReady,
    targetClientName,
    tables: tableResults,
    keyInfoMeta,
    availableTabs,
    clients: enrichedClients,
    migrationSql,
    clockMigrationSql,
    clockStatus,
    phase2Jobs: phase2JobsStats
      ? {
        ...phase2JobsStats,
        backfilledClientsCount,
        relationalModeClientsCount,
        relationalReadModeClientsCount,
      }
      : {
        schemaReady: false,
        migrationSql: "",
        totalJobs: 0,
        totalSeries: 0,
        totalInvoices: 0,
        totalExpenses: 0,
        backfilledClientsCount,
        relationalModeClientsCount,
      },
    phase3Inputs: phase3InputsStats
      ? {
        ...phase3InputsStats,
        backfilledClientsCount: phase3BackfilledCount,
        inputsModeClientsCount,
        inputsReadModeClientsCount,
      }
      : {
        schemaReady: false,
        migrationSql: "",
        totalEmployees: 0,
        totalOutgoingItems: 0,
        totalContractorEntries: 0,
        totalNbClients: 0,
        totalBudgetItems: 0,
        totalCashAdjustments: 0,
        totalCashBankBalances: 0,
        backfilledClientsCount: phase3BackfilledCount,
        inputsModeClientsCount,
        inputsReadModeClientsCount,
      },
    phase4Master: phase4MasterStats
      ? {
        ...phase4MasterStats,
        backfilledClientsCount: phase4BackfilledCount,
        masterIngestionModeClientsCount,
        masterReadModeClientsCount,
      }
      : {
        schemaReady: false,
        migrationSql: "",
        totalInvoices: 0,
        totalDirectCosts: 0,
        totalPlLines: 0,
        totalCrmDeals: 0,
        totalTimeEntries: 0,
        totalConfigTabs: 0,
        backfilledClientsCount: phase4BackfilledCount,
        masterIngestionModeClientsCount,
        masterReadModeClientsCount,
      },
    phase4Recon: phase4ReconStats
      ? {
        ...phase4ReconStats,
        backfilledClientsCount: phase4ReconBackfilledCount,
        reconModeClientsCount,
        reconReadModeClientsCount,
      }
      : {
        schemaReady: false,
        migrationSql: "",
        totalPeriods: 0,
        completedPeriods: 0,
        totalReconciledItems: 0,
        totalUnreconciledItems: 0,
        totalLearningRules: 0,
        totalReconConfigs: 0,
        backfilledClientsCount: phase4ReconBackfilledCount,
        reconModeClientsCount,
        reconReadModeClientsCount,
      },
    phase5Financials: phase5FinancialsStats
      ? {
        ...phase5FinancialsStats,
        backfilledClientsCount: phase5BackfilledCount,
        financialsModeClientsCount,
        financialsReadModeClientsCount,
      }
      : {
        schemaReady: false,
        migrationSql: "",
        totalRollupMonths: 0,
        totalYear0Lines: 0,
        totalStatementLines: 0,
        totalVatRows: 0,
        totalCashflowLines: 0,
        totalFinancialConfigs: 0,
        backfilledClientsCount: phase5BackfilledCount,
        financialsModeClientsCount,
        financialsReadModeClientsCount,
      },
    phase6NativeCompute: phase6NativeStats
      ? {
        ...phase6NativeStats,
        clientBackfilledCount: phase6ClientBackfilledCount,
        masterBackfilledCount: phase6MasterBackfilledCount,
        clientComputeNativeCount,
        clientComputeShadowCount,
        masterComputeNativeCount,
        masterComputeShadowCount,
      }
      : {
        schemaReady: false,
        migrationSql: "",
        totalClientBlueprintTabs: 0,
        totalMasterComparisons: 0,
        clientsOnNativeClientCalc: clientComputeNativeCount,
        clientsOnShadowClientCalc: clientComputeShadowCount,
        clientsOnNativeMasterComp: masterComputeNativeCount,
        clientsOnShadowMasterComp: masterComputeShadowCount,
        clientBackfilledCount: phase6ClientBackfilledCount,
        masterBackfilledCount: phase6MasterBackfilledCount,
        clientComputeNativeCount,
        clientComputeShadowCount,
        masterComputeNativeCount,
        masterComputeShadowCount,
      },
    phase6NativeConnectors: phase6ConnectorsStats
      ? {
        ...phase6ConnectorsStats,
        backfilledCount: phase6ConnectorsBackfilledCount,
        connectorNativeCount,
        connectorShadowCount,
      }
      : {
        schemaReady: false,
        migrationSql: "",
        totalConfigs: 0,
        backfilledCount: phase6ConnectorsBackfilledCount,
        connectorNativeCount,
        connectorShadowCount,
      },
    phase6NativeSync: phase6SyncStats
      ? {
        ...phase6SyncStats,
        backfilledCount: phase6SyncBackfilledCount,
        syncOrchestratorNativeCount,
        syncOrchestratorShadowCount,
      }
      : {
        schemaReady: false,
        migrationSql: "",
        totalAutoLogs: 0,
        totalExecLogs: 0,
        totalBackfilledConfigs: 0,
        backfilledCount: phase6SyncBackfilledCount,
        syncOrchestratorNativeCount,
        syncOrchestratorShadowCount,
      },
    phase6GridRetirement: phase6RetirementStats
      ? phase6RetirementStats
      : {
        schemaReady: false,
        migrationSql: "",
        retiredClientsCount: 0,
        remainingGridRows: 0,
        migratedBaselinesCount: 0,
      },
    phase7aDiscrepancies: {
      ...(phase7aSchemaStats || { schemaReady: false, migrationSql: "" }),
      relationalClientsCount: phase7aRelationalCount,
      shadowClientsCount: phase7aShadowCount,
    },
    phase7bDirectWrites: {
      ...(phase7bSchemaStats || { schemaReady: false, migrationSql: "" }),
      relationalDirectClientsCount: phase7bDirectCount,
    },
    phase7cProactive: {
      ...(phase7cSchemaStats || { schemaReady: false, migrationSql: "" }),
      relationalClientsCount: phase7cRelationalCount,
      shadowClientsCount: phase7cShadowCount,
    },
    phase7dCalc: {
      ...(phase7dSchemaStats || { schemaReady: false, migrationSql: "", clientsOnRelational: 0, clientsOnShadow: 0, totalBlueprints: 0, v2Blueprints: 0 }),
    },
    phase7eAutomator: {
      ...(phase7eSchemaStats || { schemaReady: false, migrationSql: "", clientsOnNative: 0, clientsOnShadow: 0, clientsOnGasVm: 0, phase7eModulesReady: [] }),
    },
    phase8Foundation: {
      ...(phase8SchemaStats || { schemaReady: false, migrationSql: "", clientsOnLegacyHybrid: enrichedClients.length, clientsOnShadow: 0, clientsOnPureRelational: 0, bridgeLayoutRowsCount: 0, retainerPeriodsCount: 0, pendingRepackClientsCount: 0 }),
      clientsOnPureRelational: enrichedClients.filter((c) => c.phase8Mode === "pure_relational").length,
      clientsOnShadow: enrichedClients.filter((c) => c.phase8Mode === "shadow").length,
      clientsOnLegacyHybrid: enrichedClients.filter((c) => c.phase8Mode === "legacy_hybrid").length,
      pureRelationalClientsCount: enrichedClients.filter((c) => c.phase8Mode === "pure_relational").length,
      totalClientsCount: enrichedClients.length,
    },
  };
}

let _clockSecretsSyncedAt = 0;

const CLOCK_SECRETS_SYNC_TTL_MS = 60 * 60 * 1000;

/**
 * Ensures the Supabase 30-minute clock config row exists in public.system_config
 * and queries pg_cron status via public.get_pulse_30m_clock_status().
 */
export async function getSupabaseClockStatusAndSyncConfig(updatedBy = "System", { forceSyncSecrets = false } = {}) {
  const supabase = getSupabaseAdmin();
  if (!supabase) return null;

  const cronSecret = String(process.env.CRON_SECRET || "").trim();
  const bypassToken = String(
    process.env.VERCEL_BYPASS_TOKEN || process.env.VERCEL_AUTOMATION_BYPASS_SECRET || ""
  ).trim();
  const defaultUrl = "https://app.pulsedashboard.co.uk/api/cron";

  const { data: cfgRow } = await supabase
    .from("system_config")
    .select("*")
    .eq("key", "supabase_cron_clock")
    .maybeSingle();

  let cfgVal = cfgRow?.value && typeof cfgRow.value === "object" ? { ...cfgRow.value } : null;

  let rpcSecretsSynced = _clockSecretsSyncedAt > 0 && Date.now() - _clockSecretsSyncedAt < CLOCK_SECRETS_SYNC_TTL_MS;
  if ((cronSecret || bypassToken) && (forceSyncSecrets || !rpcSecretsSynced)) {
    try {
      const { data: rpcSecRes, error: rpcSecErr } = await supabase.rpc("sync_pulse_clock_secrets", {
        p_target_url: cfgVal?.targetUrl || defaultUrl,
        p_cron_secret: cronSecret,
        p_bypass_token: bypassToken,
      });
      if (!rpcSecErr && rpcSecRes?.success) {
        rpcSecretsSynced = true;
        _clockSecretsSyncedAt = Date.now();
      }
    } catch {
      // Migration 0010 not installed yet
    }
  }

  const needsSeedOrRefresh =
    !cfgVal ||
    !cfgVal.targetUrl ||
    Boolean(cfgVal.cronSecret || cfgVal.bypassToken);

  if (needsSeedOrRefresh) {
    cfgVal = {
      ...(cfgVal || {}),
      enabled: cfgVal?.enabled !== undefined ? Boolean(cfgVal.enabled) : true,
      targetUrl: cfgVal?.targetUrl || defaultUrl,
      hasSecretConfigured: Boolean(cronSecret || rpcSecretsSynced),
      updatedAt: new Date().toISOString(),
    };
    delete cfgVal.cronSecret;
    delete cfgVal.bypassToken;
    await supabase.from("system_config").upsert({
      key: "supabase_cron_clock",
      value: cfgVal,
      description: "Supabase pg_cron 30-minute wake-up clock configuration and telemetry",
      updated_by: updatedBy,
    });
  }

  let rpcStatus = null;
  try {
    const { data: rpcData, error: rpcErr } = await supabase.rpc("get_pulse_30m_clock_status");
    if (!rpcErr && rpcData) {
      rpcStatus = rpcData;
    }
  } catch {
    // RPC not installed yet until 0003_supabase_30m_cron_clock.sql is run
  }

  const rpcReady = Boolean(rpcStatus && rpcStatus.pgCronInstalled && rpcStatus.pgNetInstalled);
  const jobActive = Boolean(rpcStatus?.jobActive);
  const enabled = cfgVal?.enabled !== false;

  return {
    rpcReady,
    pgCronInstalled: Boolean(rpcStatus?.pgCronInstalled),
    pgNetInstalled: Boolean(rpcStatus?.pgNetInstalled),
    jobScheduled: Boolean(rpcStatus?.jobScheduled),
    jobActive,
    schedule: rpcStatus?.schedule || "*/30 * * * *",
    enabled,
    activeAndRunning: Boolean(rpcReady && jobActive && enabled),
    targetUrl: cfgVal?.targetUrl || defaultUrl,
    hasSecretConfigured: Boolean(rpcSecretsSynced || cfgVal?.hasSecretConfigured || cfgVal?.cronSecret),
    lastTriggeredAt: cfgVal?.lastTriggeredAt || null,
    lastTriggerSource: cfgVal?.lastTriggerSource || null,
    lastWebhookReceivedAt: cfgVal?.lastWebhookReceivedAt || null,
    lastWebhookSource: cfgVal?.lastWebhookSource || null,
  };
}

/**
 * Enables or pauses the Supabase 30-minute clock in public.system_config.
 */
export async function setSupabaseClockEnabled(enabled, updatedBy = "Admin") {
  const supabase = getSupabaseAdmin();
  if (!supabase) throw new Error("Supabase is not configured.");

  await getSupabaseClockStatusAndSyncConfig(updatedBy);
  const { data: cfgRow, error: cfgReadErr } = await supabase
    .from("system_config")
    .select("*")
    .eq("key", "supabase_cron_clock")
    .maybeSingle();
  if (cfgReadErr) {
    throw new Error(`Failed reading system_config clock state: ${cfgReadErr.message}`);
  }

  const nextVal = {
    ...(cfgRow?.value || {}),
    enabled: Boolean(enabled),
    updatedAt: new Date().toISOString(),
  };

  const { error: cfgUpsertErr } = await supabase.from("system_config").upsert({
    key: "supabase_cron_clock",
    value: nextVal,
    description: "Supabase pg_cron 30-minute wake-up clock configuration and telemetry",
    updated_by: updatedBy,
  });
  if (cfgUpsertErr) {
    throw new Error(`Failed updating system_config clock state: ${cfgUpsertErr.message}`);
  }

  return getSupabaseClockStatusAndSyncConfig(updatedBy);
}

/**
 * Manually triggers public.run_pulse_30m_clock(true) inside Supabase via RPC.
 */
export async function triggerSupabaseClockNow(updatedBy = "Admin") {
  const supabase = getSupabaseAdmin();
  if (!supabase) throw new Error("Supabase is not configured.");

  await getSupabaseClockStatusAndSyncConfig(updatedBy);
  const { data, error } = await supabase.rpc("run_pulse_30m_clock", { p_force: true });
  if (error) {
    throw new Error(
      error.message.includes("run_pulse_30m_clock")
        ? "Supabase function public.run_pulse_30m_clock() is not installed yet. Copy and run the 0003_supabase_30m_cron_clock.sql script in the Supabase SQL Editor first."
        : error.message
    );
  }
  return data;
}

/**
 * Updates the cron schedule for pulse-30m-wakeup-clock in Supabase via set_pulse_clock_schedule RPC.
 */
export async function setSupabaseClockSchedule(newSchedule = "*/10 * * * *", updatedBy = "Admin") {
  const supabase = getSupabaseAdmin();
  if (!supabase) throw new Error("Supabase is not configured.");

  const { data, error } = await supabase.rpc("set_pulse_clock_schedule", { p_schedule: newSchedule });
  if (error) {
    throw new Error(
      error.message.includes("set_pulse_clock_schedule")
        ? "Supabase function public.set_pulse_clock_schedule() is not installed yet. Copy and run the 0005_update_cron_frequency_to_10m.sql migration in the Supabase SQL Editor first."
        : error.message
    );
  }
  return getSupabaseClockStatusAndSyncConfig(updatedBy);
}

/**
 * Fetches a virtual tab grid for the Admin Workbook Inspector
 */
export async function getVirtualTabForInspector({
  clientName = "APPTEST",
  sheetRole = "master",
  tabName = "KeyInfo",
  maxRows = 300,
  maxCols = 500,
  includeFormulas = true,
  includeRawValues = false,
  includeNotes = false,
  trimTrailingEmptyRows = false,
  forceMasterSource = null,
  forceReconSource = null,
  forceFinancialsSource = null,
}) {
  const supabase = getSupabaseAdmin();
  if (!supabase) throw new Error("Supabase is not configured.");

  let data = null;
  let error = null;
  let staleAgainstClientEdits = false;
  let usedRelationalMaster = false;
  let usedRelationalRecon = false;
  let usedRelationalFinancials = false;
  if (sheetRole === "client") {
    const clientSelectCols = includeFormulas
      ? "sheet_role, tab_name, row_count, col_count, values_grid, formulas_grid, notes_grid, updated_at"
      : "sheet_role, tab_name, row_count, col_count, values_grid, notes_grid, updated_at";
    const res = await supabase
      .from("master_sheet_grids")
      .select(clientSelectCols)
      .eq("client_name", clientName)
      .in("sheet_role", ["client", "master"])
      .in("tab_name", [String(tabName), `Client::${String(tabName)}`]);
    error = res.error;
    const rows = Array.isArray(res.data) ? res.data : [];
    data =
      rows.find((r) => r.sheet_role === "client" && r.tab_name === String(tabName)) ||
      rows.find((r) => r.sheet_role === "master" && r.tab_name === `Client::${String(tabName)}`) ||
      null;
    if (!error && data) {
      expandClientTabFromStorage_(data, tabName, { valuesOnly: !includeFormulas });
    }
    if (PHASE5_FINANCIAL_TAB_SET_.has(tabName) && forceFinancialsSource !== "grid") {
      try {
        const ctx = await resolveSupabaseSheetContext({ clientName });
        const shouldUseRelationalFin =
          forceFinancialsSource === "relational" || (ctx && ctx.financialsReadMode === "relational");
        if (shouldUseRelationalFin && ctx) {
          const {
            preloadClientRelationalFinancialsBundle,
            reconstructRelationalFinancialTabFromBundle,
          } = await import("./relationalFinancialsService.js");
          const bundle = await preloadClientRelationalFinancialsBundle(ctx, {
            source: "db",
            includeFormulas,
          });
          const finTabData = reconstructRelationalFinancialTabFromBundle(bundle, tabName, {
            includeFormulas,
          });
          if (finTabData && Array.isArray(finTabData.values_grid)) {
            data = {
              row_count: finTabData.row_count || finTabData.values_grid.length,
              col_count: finTabData.col_count || 0,
              values_grid: finTabData.values_grid,
              formulas_grid: includeFormulas
                ? finTabData.formulas_grid || data?.formulas_grid || finTabData.values_grid
                : undefined,
              notes_grid:
                finTabData.notes_grid && Object.keys(finTabData.notes_grid).length > 0
                  ? finTabData.notes_grid
                  : data?.notes_grid || {},
              updated_at: finTabData.updated_at || data?.updated_at || new Date().toISOString(),
            };
            error = null;
            usedRelationalFinancials = true;
          }
        }
      } catch (relErr) {
        console.warn(`[masterEngineService] Inspector relational financials fallback for ${clientName}/${tabName}:`, relErr?.message);
      }
    } else if (!PHASE5_FINANCIAL_TAB_SET_.has(tabName) && forceFinancialsSource !== "grid") {
      try {
        const ctx = await resolveSupabaseSheetContext({ clientName });
        const shouldUseNativeCalc =
          forceFinancialsSource === "relational" || (ctx && ctx.clientComputeMode === "native");
        if (shouldUseNativeCalc && ctx) {
          const { loadNativeClientTabRecord } = await import("./nativeClientCalcService.js");
          const natRec = await loadNativeClientTabRecord(ctx, tabName, {
            source: "db",
            valuesOnly: !includeFormulas,
            includeNotes,
          });
          if (natRec && Array.isArray(natRec.values_grid)) {
            data = {
              row_count: natRec.row_count || natRec.values_grid.length,
              col_count: natRec.col_count || 0,
              values_grid: natRec.values_grid,
              formulas_grid: includeFormulas
                ? natRec.formulas_grid || data?.formulas_grid || natRec.values_grid
                : undefined,
              notes_grid:
                natRec.notes_grid && Object.keys(natRec.notes_grid).length > 0
                  ? natRec.notes_grid
                  : data?.notes_grid || {},
              updated_at: natRec.updated_at || data?.updated_at || new Date().toISOString(),
            };
            error = null;
            usedRelationalFinancials = true;
          }
        }
      } catch (natErr) {
        console.warn(`[masterEngineService] Inspector native client calc fallback for ${clientName}/${tabName}:`, natErr?.message);
      }
    }
  } else {
    const selectCols = includeFormulas
      ? "row_count, col_count, values_grid, formulas_grid, notes_grid, updated_at"
      : "row_count, col_count, values_grid, notes_grid, updated_at";
    const isComparisonTab =
      sheetRole === "master" &&
      (tabName === "InvComp" || tabName === "DirComp" || tabName === "CRMComp");
    const [res, clientEditRes] = await Promise.all([
      supabase
        .from("master_sheet_grids")
        .select(selectCols)
        .eq("client_name", clientName)
        .eq("sheet_role", sheetRole)
        .eq("tab_name", tabName)
        .maybeSingle(),
      isComparisonTab
        ? supabase
          .from("master_sheet_grids")
          .select("updated_at")
          .eq("client_name", clientName)
          .in("tab_name", [
            "Confirmed",
            "Pipeline",
            "Outgoings",
            "Client::Confirmed",
            "Client::Pipeline",
            "Client::Outgoings",
          ])
          .order("updated_at", { ascending: false })
          .limit(1)
        : Promise.resolve({ data: null, error: null }),
    ]);
    data = res.data;
    error = res.error;
    try {
      if (
        isComparisonTab &&
        !clientEditRes?.error &&
        Array.isArray(clientEditRes?.data) &&
        clientEditRes.data[0]?.updated_at &&
        data?.updated_at
      ) {
        const latestClientMs = Date.parse(clientEditRes.data[0].updated_at);
        const masterUpdatedMs = Date.parse(data.updated_at);
        staleAgainstClientEdits = Boolean(
          Number.isFinite(latestClientMs) &&
          Number.isFinite(masterUpdatedMs) &&
          latestClientMs > masterUpdatedMs + 2000
        );
      }
    } catch (_) {
      staleAgainstClientEdits = false;
    }

    if (sheetRole === "master" && PHASE4_MASTER_TAB_SET_.has(tabName) && forceMasterSource !== "grid") {
      try {
        const ctx = await resolveSupabaseSheetContext({ clientName });
        const shouldUseRelational =
          forceMasterSource === "relational" || (ctx && ctx.masterReadMode === "relational");
        if (shouldUseRelational && ctx) {
          const {
            preloadClientRelationalMasterBundle,
            reconstructRelationalMasterTabFromBundle,
          } = await import("./relationalMasterService.js");
          const bundle = await preloadClientRelationalMasterBundle(ctx, {
            source: "db",
            tabs: [tabName],
          });
          const reconGrid = await reconstructRelationalMasterTabFromBundle(bundle, tabName, ctx);
          if (Array.isArray(reconGrid)) {
            const maxColsRecon = reconGrid.reduce((m, row) => Math.max(m, Array.isArray(row) ? row.length : 0), 0);
            data = {
              row_count: reconGrid.length,
              col_count: maxColsRecon,
              values_grid: reconGrid,
              formulas_grid: includeFormulas ? data?.formulas_grid || reconGrid : undefined,
              notes_grid: data?.notes_grid || {},
              updated_at: data?.updated_at || new Date().toISOString(),
            };
            error = null;
            usedRelationalMaster = true;
          }
        }
      } catch (relErr) {
        console.warn(`[masterEngineService] Inspector relational master fallback for ${clientName}/${tabName}:`, relErr?.message);
      }
    } else if (
      sheetRole === "master" &&
      !PHASE4_MASTER_TAB_SET_.has(tabName) &&
      (tabName === "KeyInfo" || tabName === "DataChgAlert" || tabName === "PLAdds" || tabName === "Outgoings") &&
      forceMasterSource !== "grid"
    ) {
      try {
        const ctx = await resolveSupabaseSheetContext({ clientName });
        const shouldUseNativeMaster =
          forceMasterSource === "relational" || (ctx && ctx.masterComputeMode === "native");
        if (shouldUseNativeMaster && ctx) {
          const {
            loadMasterContextTabFromConfig,
            loadPersistedOrEvaluateMasterComparisonTab,
          } = await import("./nativeMasterComparisonService.js");
          const nativeGrid =
            tabName === "Outgoings"
              ? await loadPersistedOrEvaluateMasterComparisonTab(ctx, "Outgoings")
              : await loadMasterContextTabFromConfig(ctx, tabName);
          if (Array.isArray(nativeGrid) && nativeGrid.length > 0) {
            const maxColsNat = nativeGrid.reduce((m, row) => Math.max(m, Array.isArray(row) ? row.length : 0), 0);
            data = {
              row_count: nativeGrid.length,
              col_count: maxColsNat,
              values_grid: nativeGrid,
              formulas_grid: includeFormulas ? data?.formulas_grid || nativeGrid : undefined,
              notes_grid: data?.notes_grid || {},
              updated_at: data?.updated_at || new Date().toISOString(),
            };
            error = null;
            usedRelationalMaster = true;
          }
        }
      } catch (natMasterErr) {
        console.warn(`[masterEngineService] Inspector native master context fallback for ${clientName}/${tabName}:`, natMasterErr?.message);
      }
    } else if (sheetRole === "master" && forceMasterSource !== "grid") {
      try {
        const ctx = await resolveSupabaseSheetContext({ clientName });
        const shouldUseNativeMaster =
          forceMasterSource === "relational" || (ctx && (ctx.masterComputeMode === "native" || ctx.syncOrchestratorMode === "native"));
        if (shouldUseNativeMaster && ctx) {
          const rec = await getOrLoadVirtualTabGrid_(ctx, "master", tabName, null).catch(() => null);
          if (rec && Array.isArray(rec.values_grid)) {
            data = {
              row_count: rec.row_count || rec.values_grid.length,
              col_count: rec.col_count || rec.values_grid.reduce((m, r) => Math.max(m, Array.isArray(r) ? r.length : 0), 0),
              values_grid: rec.values_grid,
              formulas_grid: includeFormulas ? rec.formulas_grid || data?.formulas_grid || rec.values_grid : undefined,
              notes_grid: rec.notes_grid || data?.notes_grid || {},
              updated_at: rec.updated_at || data?.updated_at || new Date().toISOString(),
            };
            error = null;
            usedRelationalMaster = true;
          }
        }
      } catch (natFallbackErr) {
        console.warn(`[masterEngineService] Inspector native master fallback for ${clientName}/${tabName}:`, natFallbackErr?.message);
      }
    }

    if (sheetRole === "recon" && forceReconSource !== "grid") {
      try {
        const {
          isManagedReconTab,
          preloadClientRelationalReconBundle,
          reconstructRelationalReconTabFromBundle,
        } = await import("./relationalReconService.js");
        if (isManagedReconTab(tabName)) {
          const ctx = await resolveSupabaseSheetContext({ clientName });
          const shouldUseRelationalRecon =
            forceReconSource === "relational" || (ctx && ctx.reconReadMode === "relational");
          if (shouldUseRelationalRecon && ctx) {
            const bundle = await preloadClientRelationalReconBundle(ctx, { source: "db" });
            const reconTabData = reconstructRelationalReconTabFromBundle(bundle, tabName);
            if (reconTabData && Array.isArray(reconTabData.values_grid)) {
              data = {
                row_count: reconTabData.row_count || reconTabData.values_grid.length,
                col_count: reconTabData.col_count || 0,
                values_grid: reconTabData.values_grid,
                formulas_grid: includeFormulas
                  ? reconTabData.formulas_grid || reconTabData.values_grid
                  : undefined,
                notes_grid:
                  reconTabData.notes_grid && Object.keys(reconTabData.notes_grid).length > 0
                    ? reconTabData.notes_grid
                    : data?.notes_grid || {},
                updated_at: reconTabData.updated_at || data?.updated_at || new Date().toISOString(),
              };
              error = null;
              usedRelationalRecon = true;
            }
          }
        }
      } catch (relErr) {
        console.warn(`[masterEngineService] Inspector relational recon fallback for ${clientName}/${tabName}:`, relErr?.message);
      }
    }
  }

  if (error) throw new Error(error.message);
  if (!data) {
    return {
      clientName,
      sheetRole,
      tabName,
      rowCount: 0,
      colCount: 0,
      valuesGrid: [],
      ...(includeFormulas ? { formulasGrid: [] } : {}),
      ...(includeRawValues ? { rawValuesGrid: [] } : {}),
      ...(includeNotes ? { notesGrid: {} } : {}),
      staleAgainstClientEdits: false,
      updatedAt: null,
      readSource: usedRelationalMaster || usedRelationalRecon || usedRelationalFinancials ? "relational" : "grid",
    };
  }

  const allVals = data.values_grid || [];
  let effectiveMaxRows = maxRows;
  if (trimTrailingEmptyRows) {
    if (sheetRole === "client" && (tabName === "Confirmed" || tabName === "Pipeline")) {
      effectiveMaxRows = Math.min(maxRows, Math.max(30, findLastActiveClientJobRow_(allVals, 25) + 15));
    } else {
      const scanLimit = Math.min(allVals.length, maxRows);
      let lastMeaningfulRow = 20;
      for (let r = scanLimit - 1; r >= 5; r--) {
        const row = allVals[r];
        if (!Array.isArray(row)) continue;
        let hasContent = false;
        for (let c = 0; c < row.length; c++) {
          const v = row[c];
          if (v !== null && v !== undefined && v !== false) {
            const s = String(v).trim();
            if (s !== "" && s.toUpperCase() !== "FALSE") {
              hasContent = true;
              break;
            }
          }
        }
        if (hasContent) {
          lastMeaningfulRow = r;
          break;
        }
      }
      effectiveMaxRows = Math.min(maxRows, Math.max(26, lastMeaningfulRow + 6));
    }
  }

  const rawSlice = allVals
    .slice(0, effectiveMaxRows)
    .map((r) => (Array.isArray(r) ? r.slice(0, maxCols) : []));
  const vGrid =
    tabName === "GasExecLogs"
      ? rawSlice
      : formatGridForDisplay(
        sheetRole,
        tabName,
        rawSlice,
        0,
        0,
        allVals,
        data.notes_grid || {}
      );
  const fGrid = includeFormulas
    ? (data.formulas_grid || allVals)
      .slice(0, effectiveMaxRows)
      .map((r) => (Array.isArray(r) ? r.slice(0, maxCols) : []))
    : null;

  return {
    clientName,
    sheetRole,
    tabName,
    rowCount: data.row_count || allVals.length,
    colCount: data.col_count || 0,
    valuesGrid: vGrid,
    ...(includeFormulas ? { formulasGrid: fGrid } : {}),
    ...(includeRawValues ? { rawValuesGrid: rawSlice } : {}),
    ...(includeNotes ? { notesGrid: data.notes_grid || {} } : {}),
    staleAgainstClientEdits,
    updatedAt: data.updated_at,
    readSource: usedRelationalMaster || usedRelationalRecon || usedRelationalFinancials ? "relational" : "grid",
  };
}

/**
 * Updates one or more cells inside a virtual tab from the inspector/modal in a single batch
 * (with one save, one formula recompute pass, and optional Master->Client mirroring).
 */
export async function updateVirtualTabCellsFromInspector({
  sheets,
  clientName = "APPTEST",
  sheetRole = "master",
  tabName = "KeyInfo",
  updates = [],
}) {
  if (!Array.isArray(updates) || updates.length === 0) {
    throw new Error("At least one cell update is required.");
  }

  const ctx = await resolveSupabaseSheetContext({ clientName });
  if (!ctx) throw new Error(`Client "${clientName}" not found.`);

  const rec = await getOrLoadVirtualTabGrid_(ctx, sheetRole, tabName, null);
  const nextVals = Array.isArray(rec.values_grid) ? rec.values_grid.map((r) => (Array.isArray(r) ? [...r] : [])) : [];
  const baseForms = rec.formulas_grid || rec.values_grid || [];
  const nextForms = Array.isArray(baseForms) ? baseForms.map((r) => (Array.isArray(r) ? [...r] : [])) : [];

  const coords = [];
  const masterMirrorRanges = [];
  for (const item of updates) {
    const r = Number(item?.rowIndex0);
    const c = Number(item?.colIndex0);
    if (!Number.isInteger(r) || r < 0 || r >= 50000) {
      throw new Error(`Virtual sheet write row out of bounds (${item?.rowIndex0} in ${tabName})`);
    }
    if (!Number.isInteger(c) || c < 0 || c >= 600) {
      throw new Error(`Virtual sheet write column out of bounds (${item?.colIndex0} in ${tabName})`);
    }
    const rawVal = item?.value ?? "";
    while (nextVals.length <= r) nextVals.push([]);
    while (nextVals[r].length <= c) nextVals[r].push("");
    while (nextForms.length <= r) nextForms.push([]);
    while (nextForms[r].length <= c) nextForms[r].push("");

    nextVals[r][c] = normalizeCellForStorage(
      sheetRole,
      tabName,
      r,
      c,
      rawVal,
      "USER_ENTERED",
      nextVals,
      rec.notes_grid
    );
    nextForms[r][c] = rawVal === null || rawVal === undefined ? "" : rawVal;

    const colLetter = colIdx0ToLetter(c);
    const coord = `${colLetter}${r + 1}`;
    coords.push(coord);
    if (sheetRole === "master") {
      masterMirrorRanges.push({ range: `${tabName}!${coord}`, values: [[rawVal]] });
    }
  }

  await saveVirtualTabGrid_(ctx, sheetRole, tabName, nextVals, nextForms, rec.notes_grid);

  if (sheetRole === "master") {
    if (!(ctx.masterComputeMode === "native" && tabName === "TimeComp")) {
      await recomputeMasterFormulasAfterVirtualWrite_(ctx, [tabName], sheets);
      await syncPhase4MasterIngestionIfEnabled_(ctx, [tabName]);
      if (sheets && masterMirrorRanges.length > 0) {
        await mirrorMasterWriteToClientSheetIfNeeded_(ctx, sheets, masterMirrorRanges);
      }
    }
  } else if (sheetRole === "recon") {
    await syncPhase4ReconIfEnabled_(ctx, [tabName]);
  } else if (sheetRole === "client") {
    await recomputeClientFormulasAfterVirtualWrite_(ctx, [tabName], sheets);
  }

  return {
    success: true,
    clientName,
    sheetRole,
    tabName,
    cellCoord: coords[0],
    updatedCoords: coords,
    updatedCount: coords.length,
    value: updates.length === 1 ? updates[0]?.value ?? "" : undefined,
    clientSheetId: ctx.clientSheetId || "",
    masterSheetId: ctx.masterSheetId || "",
  };
}

/**
 * Updates a cell inside a virtual tab from the Admin Workbook Inspector (and mirrors to Client Sheet if KeyInfo/Budget)
 */
export async function updateVirtualTabCellFromInspector({
  sheets,
  clientName = "APPTEST",
  sheetRole = "master",
  tabName = "KeyInfo",
  rowIndex0,
  colIndex0,
  value,
}) {
  return updateVirtualTabCellsFromInspector({
    sheets,
    clientName,
    sheetRole,
    tabName,
    updates: [{ rowIndex0, colIndex0, value }],
  });
}

const TEMPLATE_SNAPSHOT_META_KEY = "template_snapshot_meta";

const TEMPLATE_SNAPSHOT_PREFIX = "template_snapshot::";

const LEGACY_MONOLITHIC_SNAPSHOT_KEYS = [
  "template_snapshot_master",
  "template_snapshot_recon",
  "template_snapshot_client",
];

function formatSupabaseErrMsg_(msg) {
  const s = String(msg || "Unknown Supabase error");
  if (/<!DOCTYPE|<html/i.test(s)) {
    const titleMatch = s.match(/<title>([^<]+)<\/title>/i);
    return titleMatch ? titleMatch[1].trim() : "Upstream Supabase/Cloudflare HTTP error";
  }
  return s;
}

function cloneGrid2D_(grid) {
  return Array.isArray(grid) ? grid.map((r) => (Array.isArray(r) ? [...r] : [])) : [];
}

async function runTemplateRead_(label, spreadsheetId, fn) {
  try {
    return await fn();
  } catch (err) {
    if (String(err?.message || "").toLowerCase().includes("permission") || err?.code === 403 || err?.status === 403) {
      throw new Error(
        `Permission denied reading ${label} (${spreadsheetId}). Please ensure this Google Sheet is shared as Viewer/Editor with the backend service accounts.`
      );
    }
    throw err;
  }
}

function buildCompactSnapshotRows_(role, snap, updatedBy = "System") {
  if (!snap || !Array.isArray(snap.tabs)) return [];
  const rows = [];
  for (const t of snap.tabs) {
    const key = `${TEMPLATE_SNAPSHOT_PREFIX}${role}::${t.tabName}`;
    if (role === "client") {
      const maxCols = Math.max(
        (t.valuesGrid || []).reduce((acc, r) => Math.max(acc, Array.isArray(r) ? r.length : 0), 0),
        (t.formulasGrid || []).reduce((acc, r) => Math.max(acc, Array.isArray(r) ? r.length : 0), 0)
      );
      const { storedValues, storedFormulas, storedNotes, totalRows } = compactClientTabForStorage_(
        t.tabName,
        t.valuesGrid,
        t.formulasGrid,
        {}
      );
      rows.push({
        key,
        value: {
          templateId: snap.templateId,
          tabName: t.tabName,
          values_grid: storedValues,
          formulas_grid: storedFormulas,
          notes_grid: storedNotes,
          row_count: totalRows,
          col_count: maxCols,
          syncedAt: snap.syncedAt,
        },
        description: `Client template snapshot tab: ${t.tabName}`,
        updated_by: updatedBy,
      });
    } else {
      const isMasterCalcs = role === "master" && (t.tabName === "ConfCalcs" || t.tabName === "PipeCalcs");
      const compactVals = isMasterCalcs
        ? trimMasterCalcsGrid_(t.valuesGrid || [])
        : compactGrid2D(t.valuesGrid || []);
      const rawForms = isMasterCalcs
        ? (t.formulasGrid || t.valuesGrid || []).slice(0, compactVals.length)
        : (t.formulasGrid || t.valuesGrid || []);
      const compactForms = compactFormulasGrid2D_(rawForms);
      rows.push({
        key,
        value: {
          templateId: snap.templateId,
          tabName: t.tabName,
          values_grid: compactVals,
          compact_formulas: compactForms,
          ...(t.formattedGrid ? { formatted_grid: compactGrid2D(t.formattedGrid) } : {}),
          syncedAt: snap.syncedAt,
        },
        description: `${role} template snapshot tab: ${t.tabName}`,
        updated_by: updatedBy,
      });
    }
  }
  return rows;
}

async function saveTemplateSnapshotRows_(supabase, role, snap, updatedBy = "System") {
  if (!supabase || !snap) return;
  const rows = buildCompactSnapshotRows_(role, snap, updatedBy);
  // Save 1-3 tabs per upsert to stay well below Cloudflare/PostgREST payload limits
  for (let i = 0; i < rows.length; i += 2) {
    const chunk = rows.slice(i, i + 2);
    const { error } = await supabase.from("system_config").upsert(chunk);
    if (error) {
      // Fallback: save individually if 2 tabs together were large
      if (chunk.length > 1) {
        for (const single of chunk) {
          const { error: singleErr } = await supabase.from("system_config").upsert(single);
          if (singleErr) {
            throw new Error(`Failed to save ${single.key}: ${formatSupabaseErrMsg_(singleErr.message)}`);
          }
        }
      } else {
        throw new Error(`Failed to save ${chunk[0].key}: ${formatSupabaseErrMsg_(error.message)}`);
      }
    }
  }
}

async function loadRoleSnapshotFromSystemConfig_(supabase, role, expectedTemplateId, meta = null) {
  if (!supabase || !expectedTemplateId) return null;
  try {
    const prefix = `${TEMPLATE_SNAPSHOT_PREFIX}${role}::`;
    const orderedNames =
      role === "master"
        ? meta?.masterTabs
        : role === "recon"
          ? meta?.reconTabs
          : meta?.clientTabs;

    let rows = [];
    if (Array.isArray(orderedNames) && orderedNames.length > 0) {
      const keys = orderedNames.map((n) => `${prefix}${n}`);
      for (let i = 0; i < keys.length; i += 8) {
        const chunkKeys = keys.slice(i, i + 8);
        const { data, error } = await supabase
          .from("system_config")
          .select("key, value")
          .in("key", chunkKeys);
        if (error) return null;
        if (Array.isArray(data)) rows.push(...data);
      }
    } else {
      const { data, error } = await supabase
        .from("system_config")
        .select("key, value")
        .like("key", `${prefix}%`);
      if (error) return null;
      if (Array.isArray(data)) rows = data;
    }
    if (rows.length === 0) return null;

    const matching = rows.filter((r) => r?.value?.templateId === expectedTemplateId);
    if (matching.length === 0) return null;

    // If meta lists expected tab count, ensure snapshot is complete
    const expectedCount =
      role === "master"
        ? Number(meta?.masterTabCount || 0)
        : role === "recon"
          ? Number(meta?.reconTabCount || 0)
          : Number(meta?.clientTabCount || 0);
    if (expectedCount > 0 && matching.length < expectedCount) {
      return null;
    }

    const orderIdx = Array.isArray(orderedNames)
      ? new Map(orderedNames.map((n, idx) => [n, idx]))
      : null;

    const tabs = matching
      .map((r) => {
        const val = r.value;
        const tabName = val.tabName || r.key.slice(prefix.length);
        if (role === "client") {
          const expanded = expandClientTabFromStorage_({ ...val }, tabName);
          return {
            tabName,
            valuesGrid: expanded.values_grid || [],
            formulasGrid: expanded.formulas_grid || expanded.values_grid || [],
          };
        }
        const valuesGrid = val.values_grid || [];
        const formulasGrid = Array.isArray(val.compact_formulas)
          ? expandFormulasGrid2D_(val.compact_formulas, valuesGrid)
          : (val.formulasGrid || valuesGrid);
        return {
          tabName,
          valuesGrid,
          formulasGrid,
          ...(val.formatted_grid ? { formattedGrid: val.formatted_grid } : {}),
        };
      })
      .sort((a, b) => {
        if (!orderIdx) return 0;
        return (orderIdx.get(a.tabName) ?? 9999) - (orderIdx.get(b.tabName) ?? 9999);
      });

    return {
      templateId: expectedTemplateId,
      tabs,
      ...(role === "client"
        ? {
          outNotesMap: meta?.clientOutNotesMap || {},
          anchorFormulas: meta?.clientAnchorFormulas || {},
        }
        : {}),
      syncedAt: matching[0]?.value?.syncedAt || meta?.syncedAt || "",
    };
  } catch (err) {
    console.warn(`[loadRoleSnapshotFromSystemConfig_] ${role} warning:`, err.message);
    return null;
  }
}

async function saveTemplateMeta_(supabase, meta, updatedBy = "System") {
  if (!supabase) return;
  const { error } = await supabase.from("system_config").upsert({
    key: TEMPLATE_SNAPSHOT_META_KEY,
    value: meta,
    description: "Metadata for Supabase provisioning template snapshots",
    updated_by: updatedBy,
  });
  if (error) {
    throw new Error(`Failed to save ${TEMPLATE_SNAPSHOT_META_KEY}: ${formatSupabaseErrMsg_(error.message)}`);
  }
}

async function fetchMasterTemplateSnapshotFromSheets_(sheets, masterTemplateId) {
  if (!sheets) throw new Error("Google Sheets client is required to read Master template.");
  const masterMeta = await runTemplateRead_("Master template", masterTemplateId, () =>
    sheets.spreadsheets.get({
      spreadsheetId: masterTemplateId,
      fields: "sheets.properties.title",
      _bypassSupabaseVirtualSheet: true,
      _usePrimaryAccount: true,
    })
  );
  const existingMasterTabs = new Set((masterMeta.data.sheets || []).map((s) => s.properties.title));
  const orderedCore = CORE_MASTER_TABS.filter((t) => existingMasterTabs.has(t));
  const extraTabs = [...existingMasterTabs].filter(
    (t) => !CORE_MASTER_TABS.includes(t) && t !== "GasExecLogs" && t !== "GasScriptProps"
  );
  const tabsToPull = [...orderedCore, ...extraTabs];
  const tabs = [];

  for (let i = 0; i < tabsToPull.length; i += 6) {
    const chunk = tabsToPull.slice(i, i + 6);
    const ranges = chunk.map((t) => `'${t}'`);
    const needsFormatted = chunk.filter((t) => t === "KeyInfo" || t === "Welcome" || /yrcalcs/i.test(t));

    const [valBatch, formBatch, dispBatch] = await Promise.all([
      sheets.spreadsheets.values.batchGet({
        spreadsheetId: masterTemplateId,
        ranges,
        valueRenderOption: "UNFORMATTED_VALUE",
        _bypassSupabaseVirtualSheet: true,
        _usePrimaryAccount: true,
      }),
      sheets.spreadsheets.values
        .batchGet({
          spreadsheetId: masterTemplateId,
          ranges,
          valueRenderOption: "FORMULA",
          _bypassSupabaseVirtualSheet: true,
          _usePrimaryAccount: true,
        })
        .catch(() => ({ data: { valueRanges: [] } })),
      needsFormatted.length > 0
        ? sheets.spreadsheets.values
          .batchGet({
            spreadsheetId: masterTemplateId,
            ranges: needsFormatted.map((t) => `'${t}'`),
            valueRenderOption: "FORMATTED_VALUE",
            _bypassSupabaseVirtualSheet: true,
            _usePrimaryAccount: true,
          })
          .catch(() => ({ data: { valueRanges: [] } }))
        : Promise.resolve({ data: { valueRanges: [] } }),
    ]);

    const vList = valBatch.data.valueRanges || [];
    const fList = formBatch.data.valueRanges || [];
    const dList = dispBatch.data.valueRanges || [];

    for (let j = 0; j < chunk.length; j++) {
      const tabName = chunk[j];
      const rawV = vList[j]?.values || [];
      const isMasterCalcs = tabName === "ConfCalcs" || tabName === "PipeCalcs";
      const vGrid = isMasterCalcs ? trimMasterCalcsGrid_(rawV) : compactGrid2D(rawV);
      const rawF = fList[j]?.values || rawV;
      const fGrid = isMasterCalcs ? compactGrid2D(rawF.slice(0, vGrid.length)) : compactGrid2D(rawF);
      const dispIdx = needsFormatted.indexOf(tabName);
      const formattedGrid = dispIdx !== -1 && dList[dispIdx]?.values ? compactGrid2D(dList[dispIdx].values) : null;
      tabs.push({
        tabName,
        valuesGrid: vGrid,
        formulasGrid: fGrid,
        ...(formattedGrid ? { formattedGrid } : {}),
      });
    }
  }

  return {
    templateId: masterTemplateId,
    tabs,
    syncedAt: new Date().toISOString(),
  };
}

async function fetchReconTemplateSnapshotFromSheets_(sheets, reconTemplateId) {
  if (!sheets) throw new Error("Google Sheets client is required to read Recon template.");
  const reconMeta = await runTemplateRead_("Recon template", reconTemplateId, () =>
    sheets.spreadsheets.get({
      spreadsheetId: reconTemplateId,
      fields: "sheets.properties.title",
      _bypassSupabaseVirtualSheet: true,
      _usePrimaryAccount: true,
    })
  );
  const allReconTabs = (reconMeta.data.sheets || [])
    .map((s) => s.properties.title)
    .filter((t) => Boolean(t));
  const tabs = [];

  for (let i = 0; i < allReconTabs.length; i += 5) {
    const chunk = allReconTabs.slice(i, i + 5);
    const ranges = chunk.map((t) => `'${t}'`);
    const [valBatch, formBatch] = await Promise.all([
      sheets.spreadsheets.values.batchGet({
        spreadsheetId: reconTemplateId,
        ranges,
        valueRenderOption: "UNFORMATTED_VALUE",
        _bypassSupabaseVirtualSheet: true,
        _usePrimaryAccount: true,
      }),
      sheets.spreadsheets.values
        .batchGet({
          spreadsheetId: reconTemplateId,
          ranges,
          valueRenderOption: "FORMULA",
          _bypassSupabaseVirtualSheet: true,
          _usePrimaryAccount: true,
        })
        .catch(() => ({ data: { valueRanges: [] } })),
    ]);

    const vList = valBatch.data.valueRanges || [];
    const fList = formBatch.data.valueRanges || [];

    for (let j = 0; j < chunk.length; j++) {
      const tabName = chunk[j];
      const vGrid = compactGrid2D(vList[j]?.values || []);
      const fGrid = compactGrid2D(fList[j]?.values || vGrid);
      tabs.push({
        tabName,
        valuesGrid: vGrid,
        formulasGrid: fGrid,
      });
    }
  }

  return {
    templateId: reconTemplateId,
    tabs,
    syncedAt: new Date().toISOString(),
  };
}

async function fetchClientTemplateSnapshotFromSheets_(sheets, clientTemplateId) {
  if (!sheets) throw new Error("Google Sheets client is required to read Client template.");
  const metaResp = await runTemplateRead_("Client template", clientTemplateId, () =>
    sheets.spreadsheets.get({
      spreadsheetId: clientTemplateId,
      fields: "sheets(properties(sheetId,title))",
      _bypassSupabaseVirtualSheet: true,
      _usePrimaryAccount: true,
    })
  );
  const existingTitles = new Set((metaResp.data.sheets || []).map((s) => s.properties.title));
  const tabsToFetch = CORE_CLIENT_TABS.filter((t) => existingTitles.has(t));

  const outNotesMap = {};
  if (existingTitles.has("Outgoings")) {
    try {
      const notesResp = await sheets.spreadsheets.get({
        spreadsheetId: clientTemplateId,
        ranges: ["Outgoings!G13:AV111"],
        fields: "sheets.data.rowData.values.note",
        _bypassSupabaseVirtualSheet: true,
        _usePrimaryAccount: true,
      });
      const rowData = notesResp.data.sheets?.[0]?.data?.[0]?.rowData || [];
      rowData.forEach((rObj, rOff) => {
        (rObj.values || []).forEach((vObj, cOff) => {
          if (vObj?.note) {
            outNotesMap[`${12 + rOff}:${6 + cOff}`] = String(vObj.note);
          }
        });
      });
    } catch (e) {
      console.warn("[fetchClientTemplateSnapshotFromSheets_] Outgoings notes warning:", e.message);
    }
  }

  const tabs = [];
  for (let i = 0; i < tabsToFetch.length; i += 8) {
    const batch = tabsToFetch.slice(i, i + 8);
    const ranges = batch.map((t) => `'${t}'`);
    const [valResp, formResp] = await Promise.all([
      sheets.spreadsheets.values.batchGet({
        spreadsheetId: clientTemplateId,
        ranges,
        valueRenderOption: "UNFORMATTED_VALUE",
        _bypassSupabaseVirtualSheet: true,
        _usePrimaryAccount: true,
      }),
      sheets.spreadsheets.values.batchGet({
        spreadsheetId: clientTemplateId,
        ranges,
        valueRenderOption: "FORMULA",
        _bypassSupabaseVirtualSheet: true,
        _usePrimaryAccount: true,
      }),
    ]);

    for (let j = 0; j < batch.length; j++) {
      const tabName = batch[j];
      const vGrid = compactGrid2D(valResp.data.valueRanges?.[j]?.values || []);
      const fGrid = compactGrid2D(formResp.data.valueRanges?.[j]?.values || vGrid);
      tabs.push({
        tabName,
        valuesGrid: vGrid,
        formulasGrid: fGrid,
      });
    }
  }

  const findFormulaCell = (tabName, r0, c0) => {
    const rec = tabs.find((t) => t.tabName === tabName);
    return String(rec?.formulasGrid?.[r0]?.[c0] || "");
  };

  const anchorFormulas = {
    "KeyInfo!A1": findFormulaCell("KeyInfo", 0, 0),
    "KeyInfo!A2": findFormulaCell("KeyInfo", 1, 0),
    "Welcome!B3": findFormulaCell("Welcome", 2, 1),
    "YrCalcs!A1": findFormulaCell("YrCalcs", 0, 0),
  };

  return {
    templateId: clientTemplateId,
    tabs,
    outNotesMap,
    anchorFormulas,
    syncedAt: new Date().toISOString(),
  };
}

/**
 * Returns metadata about the currently stored provisioning template snapshots in Supabase `system_config`.
 */
export async function getProvisioningTemplateSnapshotsMeta() {
  const supabase = getSupabaseAdmin();
  if (!supabase) return null;
  try {
    const { data } = await supabase
      .from("system_config")
      .select("value")
      .eq("key", TEMPLATE_SNAPSHOT_META_KEY)
      .maybeSingle();
    return data?.value || null;
  } catch {
    return null;
  }
}

/**
 * Fetches all 3 provisioning templates (Master, Recon, Client) from Google Sheets and stores
 * compacted snapshots in Supabase `system_config` so Supabase-only onboarding makes zero Google Sheets API calls.
 */
export async function syncProvisioningTemplateSnapshots(
  sheets,
  { clientTemplateId = "", masterTemplateId = "", reconTemplateId = "", userEmail = "Admin" } = {}
) {
  const supabase = getSupabaseAdmin();
  if (!supabase) throw new Error("Supabase is not configured.");
  if (!sheets) throw new Error("Google Sheets client is required to sync templates.");

  let cId = extractSheetIdFromUrl(clientTemplateId) || String(clientTemplateId || "").trim();
  let mId = extractSheetIdFromUrl(masterTemplateId) || String(masterTemplateId || "").trim();
  let rId = extractSheetIdFromUrl(reconTemplateId) || String(reconTemplateId || "").trim();

  if (!cId || !mId || !rId) {
    const { data: cfgRow } = await supabase
      .from("system_config")
      .select("value")
      .eq("key", "client_provisioning_templates")
      .maybeSingle();
    const val = cfgRow?.value || {};
    cId = cId || extractSheetIdFromUrl(val.clientTemplateId || val.clientTemplateUrl) || String(val.clientTemplateId || "").trim();
    mId = mId || extractSheetIdFromUrl(val.masterTemplateId || val.masterTemplateUrl) || String(val.masterTemplateId || "").trim();
    rId = rId || extractSheetIdFromUrl(val.reconTemplateId || val.reconTemplateUrl) || String(val.reconTemplateId || "").trim();
  }

  if (!cId || !mId || !rId) {
    throw new Error("Missing Client, Master, or Recon template IDs in Provisioning template IDs.");
  }

  const [masterSnap, reconSnap, clientSnap] = await Promise.all([
    fetchMasterTemplateSnapshotFromSheets_(sheets, mId),
    fetchReconTemplateSnapshotFromSheets_(sheets, rId),
    fetchClientTemplateSnapshotFromSheets_(sheets, cId),
  ]);

  // Clean up any legacy monolithic snapshot keys if present
  try {
    await supabase.from("system_config").delete().in("key", LEGACY_MONOLITHIC_SNAPSHOT_KEYS);
  } catch (_) { }

  // Save per-tab compacted snapshots sequentially in small chunks to avoid Cloudflare 520 / PostgREST payload limits
  await saveTemplateSnapshotRows_(supabase, "master", masterSnap, userEmail);
  await saveTemplateSnapshotRows_(supabase, "recon", reconSnap, userEmail);
  await saveTemplateSnapshotRows_(supabase, "client", clientSnap, userEmail);

  const syncedAt = new Date().toISOString();
  const meta = {
    syncedAt,
    syncedBy: userEmail || "Admin",
    clientTemplateId: cId,
    masterTemplateId: mId,
    reconTemplateId: rId,
    clientTabCount: clientSnap.tabs.length,
    masterTabCount: masterSnap.tabs.length,
    reconTabCount: reconSnap.tabs.length,
    masterTabs: masterSnap.tabs.map((t) => t.tabName),
    reconTabs: reconSnap.tabs.map((t) => t.tabName),
    clientTabs: clientSnap.tabs.map((t) => t.tabName),
    clientOutNotesMap: clientSnap.outNotesMap || {},
    clientAnchorFormulas: clientSnap.anchorFormulas || {},
  };

  await saveTemplateMeta_(supabase, meta, userEmail);

  return { success: true, meta };
}

/**
 * Seeds virtual Supabase workbooks directly from Supabase template snapshots (falling back to Google Sheet
 * templates only if no matching snapshot exists yet, and warming the snapshot on fallback),
 * and materializes Client Google Sheet IMPORTRANGEs when Client is Google Sheets and Master is Supabase.
 */
export async function seedNewClientTemplatesToSupabase(
  sheets,
  {
    clientId,
    clientName,
    normalizedKey,
    clientMode = "supabase",
    masterMode = "supabase",
    clientSheetId = "",
    clientUrl = "",
    masterSheetId = "",
    masterUrl = "",
    reconSheetId = "",
    reconUrl = "",
    accountingTool = "None",
    crmTool = "None",
    crmDrives = "NA",
    clientTemplateId = "",
    masterTemplateId = "",
    reconTemplateId = "",
  }
) {
  const supabase = getSupabaseAdmin();
  if (!supabase) throw new Error("Supabase is not configured.");

  _sheetContextCache.expiresAt = 0;
  invalidateMasterEngineCache(clientName);

  const ctx = {
    clientId,
    clientName,
    normalizedKey,
    masterMode,
    clientMode,
    clientSheetId,
    masterSheetId,
    reconSheetId,
  };

  const clientRef = clientUrl || clientSheetId;
  const masterRef = masterUrl || masterSheetId;
  const reconRef = reconUrl || reconSheetId;

  const patchMasterKeyInfoOverrides = (grid) => {
    let g = patchGridCell_(grid, 0, 1, clientName); // B1
    g = patchGridCell_(g, 0, 2, clientRef); // C1
    g = patchGridCell_(g, 0, 3, masterRef); // D1
    g = patchGridCell_(g, 0, 6, reconRef); // G1
    g = patchGridCell_(g, 27, 23, clientSheetId || clientRef); // X28
    g = patchGridCell_(g, 3, 16, accountingTool || "None"); // Q4
    g = patchGridCell_(g, 7, 16, crmTool || "None"); // Q8
    g = patchGridCell_(g, 8, 16, crmDrives || "NA"); // Q9
    return g;
  };

  // Load any needed snapshots from Supabase first (zero Google Sheets API calls when present)
  const needsMasterSnapshot = masterMode === "supabase";
  const needsReconSnapshot = masterMode === "supabase";
  const needsClientSnapshot = clientMode === "supabase";

  const existingMeta = (await getProvisioningTemplateSnapshotsMeta()) || {};

  let [masterSnap, reconSnap, clientSnap] = await Promise.all([
    needsMasterSnapshot ? loadRoleSnapshotFromSystemConfig_(supabase, "master", masterTemplateId, existingMeta) : Promise.resolve(null),
    needsReconSnapshot ? loadRoleSnapshotFromSystemConfig_(supabase, "recon", reconTemplateId, existingMeta) : Promise.resolve(null),
    needsClientSnapshot ? loadRoleSnapshotFromSystemConfig_(supabase, "client", clientTemplateId, existingMeta) : Promise.resolve(null),
  ]);

  // Self-warming fallback: if any required snapshot isn't cached in Supabase yet, fetch from Google Sheets once and persist it
  let snapshotWarmed = false;
  if (needsMasterSnapshot && !masterSnap && masterTemplateId) {
    masterSnap = await fetchMasterTemplateSnapshotFromSheets_(sheets, masterTemplateId);
    await saveTemplateSnapshotRows_(supabase, "master", masterSnap, "System (Auto-Warm)").catch(() => { });
    snapshotWarmed = true;
  }
  if (needsReconSnapshot && !reconSnap && reconTemplateId) {
    reconSnap = await fetchReconTemplateSnapshotFromSheets_(sheets, reconTemplateId);
    await saveTemplateSnapshotRows_(supabase, "recon", reconSnap, "System (Auto-Warm)").catch(() => { });
    snapshotWarmed = true;
  }
  if (needsClientSnapshot && !clientSnap && clientTemplateId) {
    clientSnap = await fetchClientTemplateSnapshotFromSheets_(sheets, clientTemplateId);
    await saveTemplateSnapshotRows_(supabase, "client", clientSnap, "System (Auto-Warm)").catch(() => { });
    snapshotWarmed = true;
  }
  if (snapshotWarmed) {
    await saveTemplateMeta_(
      supabase,
      {
        ...existingMeta,
        syncedAt: new Date().toISOString(),
        syncedBy: "System (Auto-Warm)",
        clientTemplateId: clientSnap?.templateId || existingMeta.clientTemplateId || clientTemplateId,
        masterTemplateId: masterSnap?.templateId || existingMeta.masterTemplateId || masterTemplateId,
        reconTemplateId: reconSnap?.templateId || existingMeta.reconTemplateId || reconTemplateId,
        clientTabCount: clientSnap?.tabs?.length || existingMeta.clientTabCount || 0,
        masterTabCount: masterSnap?.tabs?.length || existingMeta.masterTabCount || 0,
        reconTabCount: reconSnap?.tabs?.length || existingMeta.reconTabCount || 0,
        ...(masterSnap ? { masterTabs: masterSnap.tabs.map((t) => t.tabName) } : {}),
        ...(reconSnap ? { reconTabs: reconSnap.tabs.map((t) => t.tabName) } : {}),
        ...(clientSnap
          ? {
            clientTabs: clientSnap.tabs.map((t) => t.tabName),
            clientOutNotesMap: clientSnap.outNotesMap || {},
            clientAnchorFormulas: clientSnap.anchorFormulas || {},
          }
          : {}),
      },
      "System (Auto-Warm)"
    ).catch(() => { });
  }

  // 1. Seed Master & Recon virtual grids from snapshots if masterMode === 'supabase'
  if (masterMode === "supabase") {
    if (masterSnap) {
      let templateInvMode = "Whole";
      for (const tabRec of masterSnap.tabs) {
        const tabName = tabRec.tabName;
        let vGrid = cloneGrid2D_(tabRec.valuesGrid);
        let fGrid = cloneGrid2D_(tabRec.formulasGrid || tabRec.valuesGrid);

        if (tabName === "KeyInfo") {
          vGrid = patchMasterKeyInfoOverrides(vGrid);
          fGrid = patchMasterKeyInfoOverrides(fGrid);
          const rawMode = String(vGrid[7]?.[6] || "Whole").trim();
          if (rawMode) templateInvMode = rawMode;
          await syncStructuredKeyInfoFromGrid_(ctx, vGrid).catch((e) =>
            console.warn("[seedNewClientTemplatesToSupabase] tenant_key_info sync warning:", e.message)
          );
        } else if (tabName === "DataChgAlert") {
          const invFreq = String(vGrid[1]?.[24] || "").trim();
          const crmFreq = String(vGrid[2]?.[24] || "").trim();
          const expFreq = String(vGrid[3]?.[24] || "").trim();
          try {
            await supabase
              .from("sync_schedules")
              .upsert(
                {
                  client_id: clientId,
                  client_name: clientName,
                  inv_freq: invFreq || "Not Used",
                  crm_freq: crmFreq || "Not Used",
                  exp_freq: expFreq || "Not Used",
                  updated_at: new Date().toISOString(),
                },
                { onConflict: "client_name" }
              );
          } catch (_) {
            // ignore non-critical sync_schedules seed warning
          }
        }

        await saveVirtualTabGrid_(ctx, "master", tabName, vGrid, fGrid, {});
      }

      const seedProps = [
        ["Key", "Value", "UpdatedAt"],
        ["INV_LAST_IMPORT_MODE", templateInvMode || "Whole", new Date().toISOString()],
        ["EXP_LAST_IMPORT_MODE", "Whole", new Date().toISOString()],
      ];
      await saveVirtualTabGrid_(ctx, "master", "GasScriptProps", seedProps, seedProps, {});
    }

    if (reconSnap) {
      for (const tabRec of reconSnap.tabs) {
        const tabName = tabRec.tabName;
        let vGrid = cloneGrid2D_(tabRec.valuesGrid);
        let fGrid = cloneGrid2D_(tabRec.formulasGrid || tabRec.valuesGrid);
        if (tabName === "KeyInfo") {
          vGrid = patchGridCell_(patchGridCell_(vGrid, 0, 2, clientRef), 0, 3, masterRef);
          fGrid = patchGridCell_(patchGridCell_(fGrid, 0, 2, clientRef), 0, 3, masterRef);
        }
        await saveVirtualTabGrid_(ctx, "recon", tabName, vGrid, fGrid, {});
      }
    }
  }

  // Helper to resolve Master -> Client materialized target ranges (KeyInfo, Welcome, YrCalcs)
  // Uses in-memory masterSnap when masterMode === 'supabase' (ZERO Google Sheets API calls).
  const buildMaterializedRangesFromMaster = async ({ useMasterSnapshot, sourceMasterId, applyOverrides, clientSourceId, useClientSnapshot }) => {
    let masterTabsSet = new Set();
    let masterTabMap = null;

    if (useMasterSnapshot && masterSnap) {
      masterTabMap = new Map(masterSnap.tabs.map((t) => [t.tabName, t]));
      masterTabsSet = new Set(masterSnap.tabs.map((t) => t.tabName));
    } else if (sourceMasterId) {
      const srcMasterMeta = await sheets.spreadsheets.get({
        spreadsheetId: sourceMasterId,
        fields: "sheets.properties.title",
        _bypassSupabaseVirtualSheet: true,
        _usePrimaryAccount: true,
      });
      masterTabsSet = new Set((srcMasterMeta.data.sheets || []).map((s) => s.properties.title));
    }

    let clientTabsSet = new Set();
    let yrFormula = "";
    let existingClientAnchors = null;

    if (useClientSnapshot && clientSnap) {
      clientTabsSet = new Set(clientSnap.tabs.map((t) => t.tabName));
      yrFormula = String(clientSnap.anchorFormulas?.["YrCalcs!A1"] || "");
      existingClientAnchors = clientSnap.anchorFormulas || {};
    } else if (clientSourceId) {
      const srcClientMeta = await sheets.spreadsheets.get({
        spreadsheetId: clientSourceId,
        fields: "sheets.properties.title",
        _bypassSupabaseVirtualSheet: true,
        _usePrimaryAccount: true,
      });
      clientTabsSet = new Set((srcClientMeta.data.sheets || []).map((s) => s.properties.title));
      if (clientTabsSet.has("YrCalcs")) {
        const yrAnchorResp = await sheets.spreadsheets.values
          .get({
            spreadsheetId: clientSourceId,
            range: "YrCalcs!A1",
            valueRenderOption: "FORMULA",
            _bypassSupabaseVirtualSheet: true,
            _usePrimaryAccount: true,
          })
          .catch(() => null);
        yrFormula = String(yrAnchorResp?.data?.values?.[0]?.[0] || "");
      }
    }

    const targets = [];
    if (clientTabsSet.has("KeyInfo") && masterTabsSet.has("KeyInfo")) {
      targets.push(
        { id: "keyinfo_header", clientRange: "KeyInfo!A1:B1", masterRange: "KeyInfo!A1:B1", mode: "VALUES_ONLY" },
        { id: "keyinfo_body", clientRange: "KeyInfo!A2:AZ150", masterRange: "KeyInfo!A2:AZ150", mode: "FORMULAS_NO_EXTERNAL" }
      );
    }
    if (clientTabsSet.has("Welcome") && masterTabsSet.has("Welcome")) {
      targets.push({ id: "welcome_block", clientRange: "Welcome!B3:D26", masterRange: "Welcome!B3:D26", mode: "VALUES_ONLY" });
    }
    if (clientTabsSet.has("YrCalcs") && /importrange/i.test(yrFormula)) {
      const rangeMatch = yrFormula.match(/["']([^"'!]+)!([A-Za-z0-9:$]+)["']/);
      if (rangeMatch) {
        const srcTab = rangeMatch[1].replace(/^'|'$/g, "");
        const srcCoords = rangeMatch[2].replace(/\$/g, "");
        if (masterTabsSet.has(srcTab)) {
          targets.push({
            id: "yrcalcs_block",
            clientRange: `YrCalcs!${srcCoords}`,
            masterRange: `${srcTab}!${srcCoords}`,
            mode: "FORMULAS_NO_EXTERNAL",
          });
        }
      }
    }

    if (targets.length === 0) return { targets: [], batchWriteData: [], backupMap: {} };

    const anchorRanges = targets.map((t) => {
      const tab = t.clientRange.split("!")[0];
      const startCoord = t.clientRange.split("!")[1].split(":")[0];
      return `${tab}!${startCoord}`;
    });

    const backupMap = {};
    if (existingClientAnchors) {
      targets.forEach((t, idx) => {
        backupMap[t.id] = {
          clientRange: t.clientRange,
          anchorRange: anchorRanges[idx],
          originalFormula: existingClientAnchors[anchorRanges[idx]] || "",
        };
      });
    } else if (clientSourceId) {
      const existingAnchorsResp = await sheets.spreadsheets.values.batchGet({
        spreadsheetId: clientSourceId,
        ranges: anchorRanges,
        valueRenderOption: "FORMULA",
        _bypassSupabaseVirtualSheet: true,
        _usePrimaryAccount: true,
      });
      (existingAnchorsResp.data.valueRanges || []).forEach((vr, idx) => {
        const t = targets[idx];
        backupMap[t.id] = {
          clientRange: t.clientRange,
          anchorRange: anchorRanges[idx],
          originalFormula: vr.values?.[0]?.[0] || "",
        };
      });
    }

    let masterValueRanges = [];
    let masterFormulaRanges = [];
    let masterUnformattedRanges = [];
    if (masterTabMap) {
      masterValueRanges = targets.map((t) => {
        const parsed = parseA1Range(t.masterRange);
        const rec = masterTabMap.get(parsed.tabName);
        const srcGrid = rec?.formattedGrid || rec?.valuesGrid || [];
        return { values: sliceGrid2D_(srcGrid, parsed) };
      });
      masterFormulaRanges = targets.map((t) => {
        const parsed = parseA1Range(t.masterRange);
        const rec = masterTabMap.get(parsed.tabName);
        const srcGrid = rec?.formulasGrid || rec?.valuesGrid || [];
        return { values: sliceGrid2D_(srcGrid, parsed) };
      });
      masterUnformattedRanges = targets.map((t) => {
        const parsed = parseA1Range(t.masterRange);
        const rec = masterTabMap.get(parsed.tabName);
        const srcGrid = rec?.valuesGrid || [];
        return { values: sliceGrid2D_(srcGrid, parsed) };
      });
    } else {
      const [masterValResp, masterFormResp, masterUnfResp] = await Promise.all([
        sheets.spreadsheets.values.batchGet({
          spreadsheetId: sourceMasterId,
          ranges: targets.map((t) => t.masterRange),
          valueRenderOption: "FORMATTED_VALUE",
          _bypassSupabaseVirtualSheet: true,
          _usePrimaryAccount: true,
        }),
        sheets.spreadsheets.values.batchGet({
          spreadsheetId: sourceMasterId,
          ranges: targets.map((t) => t.masterRange),
          valueRenderOption: "FORMULA",
          _bypassSupabaseVirtualSheet: true,
          _usePrimaryAccount: true,
        }),
        sheets.spreadsheets.values
          .batchGet({
            spreadsheetId: sourceMasterId,
            ranges: targets.map((t) => t.masterRange),
            valueRenderOption: "UNFORMATTED_VALUE",
            _bypassSupabaseVirtualSheet: true,
            _usePrimaryAccount: true,
          })
          .catch(() => ({ data: { valueRanges: [] } })),
      ]);
      masterValueRanges = masterValResp.data.valueRanges || [];
      masterFormulaRanges = masterFormResp.data.valueRanges || [];
      masterUnformattedRanges = masterUnfResp.data.valueRanges || [];
    }

    const batchWriteData = [];
    for (let i = 0; i < targets.length; i++) {
      const t = targets[i];
      const vals = masterValueRanges[i]?.values || [];
      const forms = masterFormulaRanges[i]?.values || [];
      const unfs = masterUnformattedRanges[i]?.values || [];
      const maxR = Math.max(vals.length, forms.length);
      const mergedRows = [];

      for (let r = 0; r < maxR; r++) {
        const vRow = vals[r] || [];
        const fRow = forms[r] || [];
        const maxC = Math.max(vRow.length, fRow.length);
        const outRow = [];
        for (let c = 0; c < maxC; c++) {
          const fCell = fRow[c];
          const vCell = vRow[c] ?? "";
          if (t.mode === "VALUES_ONLY") {
            outRow.push(vCell);
          } else if (
            typeof fCell === "string" &&
            /\b(importrange|CRMList!|PLFromApp!|Year0PLFromApp!|PLComp!|InvComp!|DirComp!|CRMComp!|DataFromCRM!)/i.test(fCell)
          ) {
            outRow.push(vCell);
          } else if (typeof fCell === "string" && fCell.startsWith("=")) {
            outRow.push(fCell);
          } else {
            outRow.push(vCell !== "" && vCell !== undefined ? vCell : fCell !== undefined ? fCell : "");
          }
        }
        mergedRows.push(outRow);
      }

      if (t.id === "keyinfo_body") {
        for (let r = 0; r < mergedRows.length; r++) {
          const vRow = vals[r] || [];
          for (let c = 0; c < Math.max(mergedRows[r].length, vRow.length); c++) {
            if ((mergedRows[r][c] === undefined || mergedRows[r][c] === "") && vRow[c] !== undefined && vRow[c] !== "") {
              mergedRows[r][c] = vRow[c];
            }
          }
        }
        mergeKeyInfoUnroundedTaxCells_(mergedRows, unfs);
        if (applyOverrides) {
          // Rows in KeyInfo!A2:AZ150 start at sheet row 2 (r=0 -> row 2; Q4 -> r=2, Q8 -> r=6, Q9 -> r=7)
          while (mergedRows.length <= 7) mergedRows.push([]);
          for (const [rIdx, val] of [[2, accountingTool || "None"], [6, crmTool || "None"], [7, crmDrives || "NA"]]) {
            while (mergedRows[rIdx].length <= 16) mergedRows[rIdx].push("");
            mergedRows[rIdx][16] = val;
          }
        }
      } else if (t.id === "keyinfo_header" && applyOverrides) {
        while (mergedRows.length < 1) mergedRows.push([]);
        while (mergedRows[0].length < 2) mergedRows[0].push("");
        mergedRows[0][1] = clientName;
      }

      batchWriteData.push({ range: t.clientRange, values: mergedRows });
    }

    return { targets, batchWriteData, backupMap };
  };

  // 2. If Client is Google Sheets and Master is Supabase, materialize the Client Google Sheet from Master snapshot
  if (clientMode === "sheet" && masterMode === "supabase" && clientSheetId && !isVirtualSupabaseSheetId(clientSheetId)) {
    try {
      const { batchWriteData, backupMap } = await buildMaterializedRangesFromMaster({
        useMasterSnapshot: Boolean(masterSnap),
        sourceMasterId: masterTemplateId,
        applyOverrides: true,
        clientSourceId: clientSheetId,
        useClientSnapshot: false,
      });
      if (batchWriteData.length > 0) {
        await sheets.spreadsheets.values.batchUpdate({
          spreadsheetId: clientSheetId,
          requestBody: {
            valueInputOption: "USER_ENTERED",
            data: batchWriteData,
          },
          _bypassSupabaseVirtualSheet: true,
        });
        await formatKeyInfoPayrollCurrencyCells_(sheets, clientSheetId);
        await supabase
          .from("tenant_key_info")
          .update({
            client_importrange_backup: backupMap,
            client_materialized_at: new Date().toISOString(),
          })
          .eq("client_id", clientId);
      }
    } catch (matErr) {
      console.warn("[seedNewClientTemplatesToSupabase] Client sheet materialization warning:", matErr.message);
    }
  }

  // 3. Seed Client virtual grids from Supabase snapshot if clientMode === 'supabase'
  if (clientMode === "supabase" && clientSnap) {
    const useMasterSnap = masterMode === "supabase" && Boolean(masterSnap);
    const sourceMasterId = masterMode === "sheet" && masterSheetId && !isVirtualSupabaseSheetId(masterSheetId)
      ? masterSheetId
      : masterTemplateId;

    let materializedRanges = [];
    if (useMasterSnap || sourceMasterId) {
      try {
        const res = await buildMaterializedRangesFromMaster({
          useMasterSnapshot: useMasterSnap,
          sourceMasterId,
          applyOverrides: masterMode === "supabase",
          clientSourceId: clientTemplateId,
          useClientSnapshot: true,
        });
        materializedRanges = res.batchWriteData || [];
        if (masterMode === "supabase" && Object.keys(res.backupMap || {}).length > 0) {
          await supabase
            .from("tenant_key_info")
            .update({
              client_importrange_backup: res.backupMap,
              client_materialized_at: new Date().toISOString(),
            })
            .eq("client_id", clientId);
        }
      } catch (e) {
        console.warn("[seedNewClientTemplatesToSupabase] Virtual client materialize warning:", e.message);
      }
    }

    const outNotesMap = clientSnap.outNotesMap || {};
    const grids = Object.create(null);

    for (const tabRec of clientSnap.tabs) {
      const tabName = tabRec.tabName;
      let valuesGrid = cloneGrid2D_(tabRec.valuesGrid);
      let formulasGrid = cloneGrid2D_(tabRec.formulasGrid || tabRec.valuesGrid);
      const notesGrid = tabName === "Outgoings" ? outNotesMap : {};

      for (const mat of materializedRanges) {
        const parsedMat = parseA1Range(mat.range, tabName);
        if (parsedMat.tabName === tabName) {
          valuesGrid = applyWriteToGrid2D_(valuesGrid, parsedMat, mat.values, {
            sheetRole: "client",
            tabName,
            valueInputOption: "USER_ENTERED",
            notesGrid,
            isFormulaGrid: false,
          });
          formulasGrid = applyWriteToGrid2D_(formulasGrid, parsedMat, mat.values, {
            sheetRole: "client",
            tabName,
            valueInputOption: "USER_ENTERED",
            notesGrid,
            isFormulaGrid: true,
          });
        }
      }

      if (tabName === "KeyInfo") {
        valuesGrid = patchGridCell_(patchGridCell_(valuesGrid, 0, 2, clientRef), 0, 3, masterRef);
        formulasGrid = patchGridCell_(patchGridCell_(formulasGrid, 0, 2, clientRef), 0, 3, masterRef);
      }

      grids[tabName] = {
        values: valuesGrid,
        formulas: formulasGrid,
        notes: notesGrid,
      };
      await saveVirtualTabGrid_(ctx, "client", tabName, valuesGrid, formulasGrid, notesGrid);
    }

    if (grids.KeyInfo?.values?.length) {
      await syncStructuredKeyInfoFromGrid_(ctx, null, {
        clientKeyInfoGrid: grids.KeyInfo.values,
        preserveMasterOnlyFields: true,
      }).catch((e) =>
        console.warn("[seedNewClientTemplatesToSupabase] client tenant_key_info payroll tax sync warning:", e.message)
      );
    }

    if (shouldSyncNormalizedMirrorTables()) {
      await syncStructuredClientTablesFromGrids_(ctx, grids).catch((e) =>
        console.warn("[seedNewClientTemplatesToSupabase] Stage 4 relational sync warning:", e.message)
      );
    }
  }

  // Phase 6E: automatically promote newly seeded Supabase clients through relational + native backfill (independent Client vs Master domains)
  if (clientId && clientName && (clientMode === "supabase" || masterMode === "supabase")) {
    try {
      const [jobsMod, inputsMod, masterMod, reconMod, finMod, cCalcMod, mCompMod, connMod, syncMod] = await Promise.all([
        import("./relationalJobsService.js").catch(() => null),
        import("./relationalInputsService.js").catch(() => null),
        import("./relationalMasterService.js").catch(() => null),
        import("./relationalReconService.js").catch(() => null),
        import("./relationalFinancialsService.js").catch(() => null),
        import("./nativeClientCalcService.js").catch(() => null),
        import("./nativeMasterComparisonService.js").catch(() => null),
        import("./nativeConnectorsParityService.js").catch(() => null),
        import("./nativeSyncOrchestratorService.js").catch(() => null),
      ]);

      let allPromoted = clientMode === "supabase" && masterMode === "supabase";
      const runPromotePair_ = async (label, backfillFn, ...promoteFns) => {
        if (typeof backfillFn !== "function") {
          allPromoted = false;
          return;
        }
        try {
          await backfillFn(clientName);
          for (const pFn of promoteFns) {
            if (typeof pFn === "function") await pFn(clientName);
          }
        } catch (stepErr) {
          allPromoted = false;
          console.warn(`[seedNewClientTemplatesToSupabase] ${label} promotion deferred for ${clientName}:`, stepErr?.message);
        }
      };

      if (clientMode === "supabase") {
        await runPromotePair_("jobs", jobsMod?.backfillClientRelationalJobs, (c) => jobsMod?.setClientJobsMode?.(c, "relational"), (c) => jobsMod?.setClientJobsReadMode?.(c, "relational"));
        await runPromotePair_("inputs", inputsMod?.backfillClientOperatingInputs, (c) => inputsMod?.setClientInputsMode?.(c, "relational"), (c) => inputsMod?.setClientInputsReadMode?.(c, "relational"));
        await runPromotePair_("financials", finMod?.backfillClientFinancials, (c) => finMod?.setClientFinancialsMode?.(c, "relational"), (c) => finMod?.setClientFinancialsReadMode?.(c, "relational"));
        await runPromotePair_("client_compute", cCalcMod?.backfillClientNativeCalc, (c) => cCalcMod?.setClientComputeMode?.(c, "native"));
      }
      if (masterMode === "supabase") {
        await runPromotePair_("master_ingestion", masterMod?.backfillClientMasterIngestion, (c) => masterMod?.setClientMasterIngestionMode?.(c, "relational"), (c) => masterMod?.setClientMasterReadMode?.(c, "relational"));
        await runPromotePair_("recon", reconMod?.backfillClientRecon, (c) => reconMod?.setClientReconMode?.(c, "relational"), (c) => reconMod?.setClientReconReadMode?.(c, "relational"));
        await runPromotePair_("master_compute", mCompMod?.backfillClientNativeMasterComparisons, (c) => mCompMod?.setClientMasterComputeMode?.(c, "native"));
        await runPromotePair_("connectors", connMod?.backfillClientNativeConnectors, (c) => connMod?.setClientConnectorPullMode?.(c, "native"));
        await runPromotePair_("sync_orchestrator", syncMod?.backfillClientNativeSync, (c) => syncMod?.setClientSyncOrchestratorMode?.(c, "native"));
      }

      if (allPromoted) {
        const { retireClientGridStorage } = await import("./gridRetirementService.js");
        const retRes = await retireClientGridStorage(clientName, {
          dryRun: false,
          createSafetyBackup: false,
          triggeredBy: "Onboarding",
        }).catch((retErr) => {
          console.warn(`[seedNewClientTemplatesToSupabase] Phase 6E retirement deferred for ${clientName}:`, retErr?.message);
          return null;
        });
        if (retRes?.success !== false) {
          await promoteClientThroughPhase7And8(clientName, { triggeredBy: "Onboarding" }).catch((p78Err) => {
            console.warn(`[seedNewClientTemplatesToSupabase] Phase 7/8 promotion deferred for ${clientName}:`, p78Err?.message);
          });
        }
      }
    } catch (autoErr) {
      console.warn(`[seedNewClientTemplatesToSupabase] Phase 2-8 native promotion note for ${clientName}:`, autoErr?.message);
    }
  }

  invalidateMasterEngineCache(clientName);
  return { success: true };
}

/**
 * Idempotently promotes a newly onboarded (or deferred) Supabase client
 * through Phase 7E -> 7A -> 7B -> 7C -> 7D (with V2 blueprint compaction) ->
 * Phase 8A backfill -> Phase 8F `pure_relational` in strict dependency order.
 */
export async function promoteClientThroughPhase7And8(clientName, { triggeredBy = "Onboarding" } = {}) {
  const cleanName = String(clientName || "").trim();
  if (!cleanName || !isSupabaseConfigured()) return { success: false, skipped: true };

  const stepResults = {};
  const runStep_ = async (label, fn) => {
    try {
      const res = await fn();
      stepResults[label] = { success: true, result: res };
      return true;
    } catch (err) {
      stepResults[label] = { success: false, error: err?.message || String(err) };
      console.warn(`[promoteClientThroughPhase7And8:${triggeredBy}] ${label} deferred for ${cleanName}:`, err?.message);
      return false;
    }
  };

  // 1. Phase 7E: ensure native automator flag before Phase 8F check
  await runStep_("phase7e_automator", async () => {
    const { setClientAutomatorExecMode } = await import("./nativeOutgoingsSyncService.js");
    return setClientAutomatorExecMode(cleanName, "native");
  });

  // 2. Phase 7A: relational discrepancies + prune 8 retired legacy comparison blobs
  const ok7a = await runStep_("phase7a_discrepancies", async () => {
    const { setClientComparisonExecMode, pruneLegacyComparisonGridBlobs } = await import("./relationalComparisonEngine.js");
    const modeRes = await setClientComparisonExecMode(cleanName, "relational");
    const pruneRes = await pruneLegacyComparisonGridBlobs({ clientName: cleanName, dryRun: false });
    return { modeRes, pruneRes };
  });

  // 3. Phase 7B: direct relational writes (MUST run BEFORE Phase 7D V2 blueprint compaction)
  const ok7b = await runStep_("phase7b_direct_writes", async () => {
    const { setClientJobsWriteMode } = await import("./relationalWorkspaceService.js");
    return setClientJobsWriteMode(cleanName, "relational_direct");
  });

  // 4. Phase 7C: relational proactive checks (requires Phase 7A comparison_exec_mode='relational')
  if (ok7a) {
    await runStep_("phase7c_proactive", async () => {
      const { setClientProactiveExecMode } = await import("./relationalProactiveService.js");
      return setClientProactiveExecMode(cleanName, "relational");
    });
  }

  // 5. Phase 7D: incremental financial core + V2 blueprint compaction (runs AFTER 7B)
  const ok7d = await runStep_("phase7d_calc_and_compact", async () => {
    const { setClientCalcExecMode, compactClientTabBlueprints } = await import("./relationalCalcService.js");
    const modeRes = await setClientCalcExecMode(cleanName, "relational");
    const compactRes = await compactClientTabBlueprints({ clientName: cleanName, dryRun: false });
    return { modeRes, compactRes };
  });

  // 6. Phase 8A: bridge layout map, retainer periods & semantic inputs backfill
  const ok8a = await runStep_("phase8a_foundation", async () => {
    const { backfillPhase8Foundation } = await import("./phase8BridgeLayoutService.js");
    return backfillPhase8Foundation({ clientName: cleanName, dryRun: false });
  });

  // 7. Phase 8F: final readiness verify & promote to pure_relational
  if (ok7a && ok7b && ok7d && ok8a) {
    await runStep_("phase8f_pure_relational", async () => {
      const { promoteClientsToPureRelational } = await import("./phase8BridgeLayoutService.js");
      return promoteClientsToPureRelational({ clientName: cleanName, dryRun: false });
    });
  }

  // 8. Phase 9: promote to pure_relational calc engine when Migration 0030 schema + FY start date are ready
  if (ok7a && ok7b && ok7d && ok8a && stepResults.phase8f_pure_relational?.success) {
    await runStep_("phase9_pure_relational", async () => {
      const [{ checkPhase9FoundationSchemaStatus, loadTenantKeyInfo }, { setClientPhase9CalcMode }] = await Promise.all([
        import("./tenantKeyInfoService.js"),
        import("./calcEngine/pureRelationalCalcEngine.js"),
      ]);
      const p9Schema = await checkPhase9FoundationSchemaStatus({ bypassCache: true });
      if (!p9Schema?.schemaReady) {
        return { skipped: true, reason: "Migration 0030 schema not ready" };
      }
      const tki = await loadTenantKeyInfo(cleanName, { bypassCache: true });
      if (!tki?.fy_start_date) {
        return { skipped: true, reason: "tenant_key_info.fy_start_date not yet configured" };
      }
      return setClientPhase9CalcMode(cleanName, "pure_relational");
    });
  }

  invalidateMasterEngineCache(cleanName);
  return {
    success: Object.values(stepResults).every((s) => s.success),
    clientName: cleanName,
    stepResults,
  };
}

/**
 * Resolves a tenant's authoritative Client Sheet / Workspace ID during onboarding & setup,
 * preferring the `clients` registry record and rejecting any template spreadsheet IDs
 * copied into `KeyInfo!X28`.
 */
export async function resolveClientSheetIdFromMaster({
  clientName = "",
  masterSheetId = "",
  rawKeyInfoX28 = "",
} = {}) {
  const cleanRaw = (val) => {
    const raw = String(val || "").trim();
    if (!raw) return "";
    const unwrapped = unwrapSheetId(raw);
    return extractSheetIdFromUrl(unwrapped) || unwrapped;
  };

  const blockedTemplateIds = new Set(
    [
      process.env.CLIENT_TEMPLATE_SHEET_ID || "",
      process.env.PULSE_CLIENT_TEMPLATE_SHEET_ID || "",
      "12B2zv_2GVqFvjCECIPTF-CMzSwTAD3dZU-R5INy0X9M",
      "1s7aa2180754aH3238j112f79d7b64a3b52f5920e",
    ]
      .map(cleanRaw)
      .filter(Boolean)
  );

  let authoritativeId = "";
  try {
    const ctx = await resolveSupabaseSheetContext({
      clientName: String(clientName || "").trim(),
      spreadsheetId: cleanRaw(masterSheetId),
    });
    if (ctx?.clientSheetId) {
      const candidate = cleanRaw(ctx.clientSheetId);
      if (candidate && !blockedTemplateIds.has(candidate)) {
        authoritativeId = candidate;
      }
    }
  } catch (_) {
    // Non-fatal fallback to verified KeyInfo!X28 below
  }

  const meta = await getProvisioningTemplateSnapshotsMeta().catch(() => null);
  const dynamicTpl = cleanRaw(meta?.clientTemplateId || "");
  if (dynamicTpl) blockedTemplateIds.add(dynamicTpl);

  if (authoritativeId && !blockedTemplateIds.has(authoritativeId)) {
    return authoritativeId;
  }

  const x28Id = cleanRaw(rawKeyInfoX28);
  if (!x28Id) return "";
  if (blockedTemplateIds.has(x28Id)) {
    throw new Error("Client workspace sheet ID points to a template sheet and cannot be modified.");
  }
  return x28Id;
}
