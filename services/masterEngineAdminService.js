// Split module from masterEngineService.js (masterEngineAdminService.js)
import fs from "fs";
import path from "path";
import { getSupabaseAdmin, isSupabaseConfigured, fetchAllPagedRows } from "./supabaseClient.js";

function escapeIlikeExact_(val) {
  return String(val ?? "")
    .replace(/[\r\n"]/g, " ")
    .replace(/\\/g, "\\\\")
    .replace(/%/g, "\\%")
    .replace(/_/g, "\\_")
    .trim();
}
import { extractSheetIdFromUrl } from "./sheetUtils.js";
import { unwrapSheetId } from "./sheetTokenService.js";
import { formatGridForDisplay, normalizeCellForStorage } from "./utils/sheetValueUtils.js";
import { compactGrid2D } from "./utils/sheetPrimitives.js";
import { loadTenantReconMeta, patchTenantConnectorConfig, loadTenantConnectorConfig } from "./stage6SchemaStatus.js";
import {
  invalidateMasterEngineCache,
  resolveSupabaseSheetContext,
  isVirtualSupabaseSheetId,
  CORE_MASTER_TABS,
  parseNumericVal_,
  _sheetContextCache,
  CORE_CLIENT_TABS,
  _useClientRoleFallback,
  syncReconPeriodAndItemsFromGrid_,
  expandClientTabFromStorage_,
  shouldSyncNormalizedMirrorTables,
  STAGE2_TABLES,
  PAUSED_STAGE2_MIRROR_TABLES,
  PHASE5_FINANCIAL_TAB_SET_,
  PHASE4_MASTER_TAB_SET_,
  findLastActiveClientJobRow_,
  colIdx0ToLetter,
  syncStructuredKeyInfoFromGrid_,
  recomputeReconTabFormulasSync_,
} from "./masterEngineCore.js";
import {
  syncPhase2RelationalJobsIfEnabled_,
  syncPhase3OperatingInputsIfEnabled_,
  syncPhase5FinancialsIfEnabled_,
  syncPhase4MasterIngestionIfEnabled_,
  mirrorMasterWriteToClientSheetIfNeeded_,
  syncPhase4ReconIfEnabled_,
  commitDirectRelationalProjectionToEngine_,
} from "./masterEngineRecomputeService.js";

const EMPTY_BRIDGE_OVERFLOW_SUMMARY = Object.freeze({
  totalOverflowCount: 0,
  unpinnedJobsCount: 0,
  salariesOverflowCount: 0,
  outgoingsOverflowCount: 0,
  budgetOverflowCount: 0,
  detailsText: "",
});

/**
 * Computes fixed Google Sheet tab band overflow / unpinned active entity counts
 * for a bridged client across Jobs, Salaries, Outgoings, and Budget.
 * @param {object} [params]
 * @param {any[]} [params.jobs]
 * @param {Set<any>} [params.layoutJobIds]
 * @param {any[]} [params.employees]
 * @param {any[]} [params.outgoingItems]
 * @param {any[]} [params.budgetItems]
 */
export function computeClientBridgeBandOverflowSummary({
  jobs = [],
  layoutJobIds = new Set(),
  employees = [],
  outgoingItems = [],
  budgetItems = [],
} = {}) {
  let unpinnedJobsCount = 0;
  for (const j of jobs || []) {
    if (!j) continue;
    const rn = Number(j.sheet_row_num);
    const maxRow = String(j.tab_type || "").toLowerCase() === "pipeline" ? 10000 : 25000;
    const hasValidRow = j.sheet_row_num != null && Number.isInteger(rn) && rn >= 2;
    const hasLayoutPin = Boolean(j.id && layoutJobIds instanceof Set && layoutJobIds.has(j.id));
    if ((!hasValidRow && !hasLayoutPin) || (hasValidRow && rn > maxRow)) {
      unpinnedJobsCount++;
    }
  }

  // Salaries band: rows 4..53 (50 slots)
  let salariesOverflowCount = 0;
  const usedSalRows = new Set();
  for (const e of employees || []) {
    const rn = Number(e?.sheet_row_num);
    if (e?.sheet_row_num != null && Number.isInteger(rn) && rn >= 4 && rn <= 53) {
      usedSalRows.add(rn);
    }
  }
  for (const e of employees || []) {
    if (!e) continue;
    const rn = Number(e.sheet_row_num);
    if (e.sheet_row_num != null && Number.isInteger(rn) && rn >= 4 && rn <= 53) continue;
    let placed = false;
    for (let cand = 4; cand <= 53; cand++) {
      if (!usedSalRows.has(cand)) {
        usedSalRows.add(cand);
        placed = true;
        break;
      }
    }
    if (!placed) salariesOverflowCount++;
  }

  // Outgoings section bands
  let outgoingsOverflowCount = 0;
  const activeOutgoings = (outgoingItems || []).filter(
    (it) => it && !it.is_system_row && String(it.row_type || "").toLowerCase() !== "total"
  );
  const usedOutRows = new Set();
  for (const it of activeOutgoings) {
    const rn = Number(it.sheet_row_num);
    if (it.sheet_row_num != null && Number.isInteger(rn) && rn >= 13 && rn <= 291) {
      usedOutRows.add(rn);
    }
  }
  const claimFreeOut_ = (minR, maxR) => {
    for (let r = minR; r <= maxR; r++) {
      if (!usedOutRows.has(r)) {
        usedOutRows.add(r);
        return true;
      }
    }
    return false;
  };
  for (const it of activeOutgoings) {
    const rn = Number(it.sheet_row_num);
    if (it.sheet_row_num != null && Number.isInteger(rn) && rn >= 13 && rn <= 291) continue;
    const sec = String(it.section || "").trim().toLowerCase();
    let placed = false;
    if (sec === "contractor" || sec === "contractors") placed = claimFreeOut_(13, 110);
    else if (sec === "making_up_cos") placed = claimFreeOut_(112, 112);
    else if (sec === "dividend" || sec === "dividends") placed = claimFreeOut_(118, 119);
    else if (sec === "expense" || sec === "expenses") {
      placed = /^depreciation expense$/i.test(String(it.name || "").trim())
        ? claimFreeOut_(224, 224) || claimFreeOut_(126, 223)
        : claimFreeOut_(126, 223) || claimFreeOut_(224, 224);
    } else if (sec === "non_op_income") placed = claimFreeOut_(262, 271);
    else if (sec === "non_op_expense") placed = claimFreeOut_(282, 291);
    else placed = true;
    if (!placed) outgoingsOverflowCount++;
  }

  // Budget section bands (per-FY buckets for salary/contractor/expense when fy_start_ym present)
  let budgetOverflowCount = 0;
  const budList = (budgetItems || []).filter(Boolean);
  const perFyActive = budList.some((it) => Boolean(String(it.fy_start_ym || "").trim()));
  const countSectionOverflow_ = (list, cap) => (list.length > cap ? list.length - cap : 0);
  const bySec = new Map();
  for (const it of budList) {
    const sec = String(it.section || "").trim().toLowerCase();
    const isPerFySec = perFyActive && (sec === "salary" || sec === "contractor" || sec === "expense");
    const key = isPerFySec ? `${sec}|${String(it.fy_start_ym || "shared").trim()}` : sec;
    if (!bySec.has(key)) bySec.set(key, []);
    bySec.get(key).push(it);
  }
  for (const [key, list] of bySec.entries()) {
    const sec = key.split("|")[0];
    if (sec === "revenue") budgetOverflowCount += countSectionOverflow_(list, 10);
    else if (sec === "direct_cost") budgetOverflowCount += countSectionOverflow_(list, 5);
    else if (sec === "dividend") budgetOverflowCount += countSectionOverflow_(list, 3);
    else if (sec === "making_up_cos") budgetOverflowCount += countSectionOverflow_(list, 1);
    else if (sec === "salary") budgetOverflowCount += countSectionOverflow_(list, 55);
    else if (sec === "contractor") budgetOverflowCount += countSectionOverflow_(list, perFyActive ? 16 : 17);
    else if (sec === "expense") budgetOverflowCount += countSectionOverflow_(list, 103);
  }

  const totalOverflowCount =
    unpinnedJobsCount + salariesOverflowCount + outgoingsOverflowCount + budgetOverflowCount;
  const parts = [];
  if (unpinnedJobsCount > 0) parts.push(`${unpinnedJobsCount} unpinned job${unpinnedJobsCount === 1 ? "" : "s"}`);
  if (salariesOverflowCount > 0) parts.push(`${salariesOverflowCount} salaries row${salariesOverflowCount === 1 ? "" : "s"}`);
  if (outgoingsOverflowCount > 0) parts.push(`${outgoingsOverflowCount} outgoings row${outgoingsOverflowCount === 1 ? "" : "s"}`);
  if (budgetOverflowCount > 0) parts.push(`${budgetOverflowCount} budget row${budgetOverflowCount === 1 ? "" : "s"}`);
  const detailsText =
    parts.length > 0
      ? `${parts.join(", ")} exceed Google Sheet tab capacity and remain stored in Supabase only.`
      : "";

  return {
    totalOverflowCount,
    unpinnedJobsCount,
    salariesOverflowCount,
    outgoingsOverflowCount,
    budgetOverflowCount,
    detailsText,
  };
}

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
        summary.masterTabsSynced++;

        if (tabName === "KeyInfo") {
          const rawMode = String(vGrid[7]?.[6] || "Whole").trim();
          if (rawMode) migratedInvMode = rawMode;
        } else if (tabName === "DataChgAlert") {
          const invFreq = String(vGrid[1]?.[24] || "").trim();
          const crmFreq = String(vGrid[2]?.[24] || "").trim();
          const expFreq = String(vGrid[3]?.[24] || "").trim();
          try {
            const { error: schedUpdErr } = await supabase
              .from("sync_schedules")
              .update({
                inv_freq: invFreq || "Not Used",
                crm_freq: crmFreq || "Not Used",
                exp_freq: expFreq || "Not Used",
                updated_at: new Date().toISOString(),
              })
              .eq("client_name", ctx.clientName);
            if (schedUpdErr) {
              console.warn(`[masterEngineAdmin] sync_schedules update warning for ${ctx.clientName}:`, schedUpdErr.message);
            }
          } catch (schedErr) {
            console.warn(`[masterEngineAdmin] sync_schedules update warning for ${ctx.clientName}:`, schedErr?.message || schedErr);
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

    if (pulledMasterGrids.KeyInfo?.values || pulledMasterGrids.DataChgAlert?.values) {
      await syncStructuredKeyInfoFromGrid_(ctx, pulledMasterGrids.KeyInfo?.values || null, {
        dataChgAlertGrid: pulledMasterGrids.DataChgAlert?.values || null,
      }).catch((kiErr) => console.warn("[masterEngineService] Pull KeyInfo/DataChgAlert sync warning:", kiErr?.message));
    }
    try {
      const { MASTER_COMP_TYPE_BY_TAB, syncMasterContextGridsToConfig } = await import("./nativeMasterComparisonService.js");
      const compGridMap = {};
      for (const [tName, gObj] of Object.entries(pulledMasterGrids)) {
        if ((tName === "PLAdds" || Object.prototype.hasOwnProperty.call(MASTER_COMP_TYPE_BY_TAB, tName)) && Array.isArray(gObj?.values)) {
          compGridMap[tName] = compactGrid2D(gObj.values);
        }
      }
      if (Object.keys(compGridMap).length > 0) {
        await syncMasterContextGridsToConfig(ctx, compGridMap);
      }
    } catch (_) { }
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

      const { reconcileClientReconFromGrids } = await import("./relationalReconService.js");
      for (let j = 0; j < chunk.length; j++) {
        const tabName = chunk[j];
        const vGrid = vList[j]?.values || [];
        const fGrid = fList[j]?.values || vGrid;
        await reconcileClientReconFromGrids(ctx, [tabName], {
          recordsOverride: {
            [tabName]: {
              values_grid: vGrid,
              formulas_grid: fGrid,
              notes_grid: {},
              row_count: vGrid.length,
              col_count: vGrid.reduce((m, r) => Math.max(m, Array.isArray(r) ? r.length : 0), 0),
            },
          },
        });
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
      const { data: prevLearning, error: prevLearningErr } = await fetchAllPagedRows((from, to) =>
        supabase
          .from("bank_recon_learning_map")
          .select("*")
          .eq("client_name", ctx.clientName)
          .order("id", { ascending: true })
          .range(from, to)
      );
      if (prevLearningErr) throw new Error(`Failed snapshotting bank_recon_learning_map: ${prevLearningErr.message}`);
      const { error: delLearningErr } = await supabase.from("bank_recon_learning_map").delete().eq("client_name", ctx.clientName);
      if (delLearningErr) throw new Error(`Failed clearing bank_recon_learning_map: ${delLearningErr.message}`);
      try {
        for (let i = 0; i < rows.length; i += 200) {
          const { error: insLearningErr } = await supabase.from("bank_recon_learning_map").insert(rows.slice(i, i + 200));
          if (insLearningErr) throw new Error(`Failed inserting bank_recon_learning_map: ${insLearningErr.message}`);
        }
      } catch (learningErr) {
        const rbErrors = [];
        if (Array.isArray(prevLearning) && prevLearning.length > 0) {
          const { error: rbDelErr } = await supabase.from("bank_recon_learning_map").delete().eq("client_name", ctx.clientName);
          if (rbDelErr) {
            console.error(`[masterEngineAdmin] Rollback delete bank_recon_learning_map failed for ${ctx.clientName}:`, rbDelErr.message);
            rbErrors.push(`delete: ${rbDelErr.message}`);
          }
          for (let i = 0; i < prevLearning.length; i += 200) {
            const { error: rbInsErr } = await supabase.from("bank_recon_learning_map").insert(prevLearning.slice(i, i + 200));
            if (rbInsErr) {
              console.error(`[masterEngineAdmin] Rollback insert bank_recon_learning_map chunk ${i} failed for ${ctx.clientName}:`, rbInsErr.message);
              rbErrors.push(`insert[${i}]: ${rbInsErr.message}`);
            }
          }
        }
        if (rbErrors.length > 0) {
          throw new Error(`${learningErr?.message || String(learningErr)} (rollback failures: ${rbErrors.join("; ")})`);
        }
        throw learningErr;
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

  // Safe diff-sync preserving UUID FKs, revenue_line rows, and Migration 0068 overrides across pre/post-migration schemas
  const { data: existingAllInvRows, error: exInvErr } = await fetchAllPagedRows((from, to) => {
    let q = supabase
      .from("accounting_invoices")
      .select("*");
    q = ctx.clientId ? q.eq("client_id", ctx.clientId) : q.eq("client_name", ctx.clientName);
    return q.order("id", { ascending: true }).range(from, to);
  });
  if (exInvErr) throw new Error(`Failed loading existing accounting_invoices: ${exInvErr.message}`);
  const existingInvRows = (existingAllInvRows || []).filter(
    (er) => !er?.record_kind || er.record_kind === "invoice"
  );
  const existingInvBySrk = new Map();
  const existingInvQueueByExt = new Map();
  for (const er of existingInvRows) {
    if (er?.source_record_key) {
      if (!existingInvBySrk.has(er.source_record_key)) existingInvBySrk.set(er.source_record_key, er);
    }
    const extKey = String(er?.external_id || "");
    if (extKey) {
      if (!existingInvQueueByExt.has(extKey)) existingInvQueueByExt.set(extKey, []);
      existingInvQueueByExt.get(extKey).push(er);
    }
  }
  const hasOverrideCols = existingInvRows.some(
    (r) => r && Object.prototype.hasOwnProperty.call(r, "override_payment_date")
  );
  const invToUpdate = [];
  const invToInsert = [];
  const keepInvIds = new Set();
  for (const row of preparedRows) {
    let prev = null;
    if (row.source_record_key) {
      const cand = existingInvBySrk.get(row.source_record_key);
      if (cand?.id && !keepInvIds.has(cand.id)) prev = cand;
    }
    if (!prev && row.external_id) {
      const q = existingInvQueueByExt.get(String(row.external_id));
      while (q && q.length > 0) {
        const cand = q.shift();
        if (cand?.id && !keepInvIds.has(cand.id)) {
          prev = cand;
          break;
        }
      }
    }
    if (prev?.id) {
      keepInvIds.add(prev.id);
      invToUpdate.push({
        id: prev.id,
        ...row,
        ...(hasOverrideCols
          ? {
              override_payment_date: prev.override_payment_date ?? "",
              override_note: prev.override_note ?? "",
              override_status: prev.override_status ?? "",
              override_set_by: prev.override_set_by ?? "",
              override_set_at: prev.override_set_at ?? null,
            }
          : {}),
      });
    } else {
      invToInsert.push(row);
    }
  }
  for (let i = 0; i < invToUpdate.length; i += 200) {
    const { error: upInvErr } = await supabase
      .from("accounting_invoices")
      .upsert(invToUpdate.slice(i, i + 200), { onConflict: "id", defaultToNull: false });
    if (upInvErr) throw new Error(`Failed updating accounting_invoices: ${upInvErr.message}`);
  }
  for (let i = 0; i < invToInsert.length; i += 200) {
    const { error: insInvErr } = await supabase
      .from("accounting_invoices")
      .insert(invToInsert.slice(i, i + 200));
    if (insInvErr) throw new Error(`Failed inserting accounting_invoices: ${insInvErr.message}`);
  }
  const staleInvIds = existingInvRows
    .filter((er) => er?.id && !keepInvIds.has(er.id))
    .map((er) => er.id);
  for (let i = 0; i < staleInvIds.length; i += 200) {
    let delQ = supabase
      .from("accounting_invoices")
      .delete();
    delQ = ctx.clientId ? delQ.eq("client_id", ctx.clientId) : delQ.eq("client_name", ctx.clientName);
    const { error: delInvErr } = await delQ.in("id", staleInvIds.slice(i, i + 200));
    if (delInvErr) throw new Error(`Failed pruning stale accounting_invoices: ${delInvErr.message}`);
  }
  return invToUpdate.length + invToInsert.length;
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

  // Safe diff-sync preserving UUID FKs and Migration 0031 bill_details across pre/post-migration schemas
  const { data: existingDcRows, error: exDcErr } = await fetchAllPagedRows((from, to) => {
    let q = supabase
      .from("accounting_direct_costs")
      .select("*");
    q = ctx.clientId ? q.eq("client_id", ctx.clientId) : q.eq("client_name", ctx.clientName);
    return q.order("id", { ascending: true }).range(from, to);
  });
  if (exDcErr) throw new Error(`Failed loading existing accounting_direct_costs: ${exDcErr.message}`);
  const existingDcBySrk = new Map();
  const existingDcQueueByExt = new Map();
  for (const er of existingDcRows || []) {
    if (er?.source_record_key) {
      if (!existingDcBySrk.has(er.source_record_key)) existingDcBySrk.set(er.source_record_key, er);
    }
    const extKey = String(er?.external_id || "");
    if (extKey) {
      if (!existingDcQueueByExt.has(extKey)) existingDcQueueByExt.set(extKey, []);
      existingDcQueueByExt.get(extKey).push(er);
    }
  }
  const hasBillDetailsCol = (existingDcRows || []).some(
    (r) => r && Object.prototype.hasOwnProperty.call(r, "bill_details")
  );
  const dcToUpdate = [];
  const dcToInsert = [];
  const keepDcIds = new Set();
  for (const row of preparedRows) {
    let prev = null;
    if (row.source_record_key) {
      const cand = existingDcBySrk.get(row.source_record_key);
      if (cand?.id && !keepDcIds.has(cand.id)) prev = cand;
    }
    if (!prev && row.external_id) {
      const q = existingDcQueueByExt.get(String(row.external_id));
      while (q && q.length > 0) {
        const cand = q.shift();
        if (cand?.id && !keepDcIds.has(cand.id)) {
          prev = cand;
          break;
        }
      }
    }
    if (prev?.id) {
      keepDcIds.add(prev.id);
      dcToUpdate.push({
        id: prev.id,
        ...row,
        ...(hasBillDetailsCol
          ? {
              bill_details:
                prev.bill_details && typeof prev.bill_details === "object"
                  ? prev.bill_details
                  : {},
            }
          : {}),
      });
    } else {
      dcToInsert.push(row);
    }
  }
  for (let i = 0; i < dcToUpdate.length; i += 200) {
    const { error: upDcErr } = await supabase
      .from("accounting_direct_costs")
      .upsert(dcToUpdate.slice(i, i + 200), { onConflict: "id", defaultToNull: false });
    if (upDcErr) throw new Error(`Failed updating accounting_direct_costs: ${upDcErr.message}`);
  }
  for (let i = 0; i < dcToInsert.length; i += 200) {
    const { error: insDcErr } = await supabase
      .from("accounting_direct_costs")
      .insert(dcToInsert.slice(i, i + 200));
    if (insDcErr) throw new Error(`Failed inserting accounting_direct_costs: ${insDcErr.message}`);
  }
  const staleDcIds = (existingDcRows || [])
    .filter((er) => er?.id && !keepDcIds.has(er.id))
    .map((er) => er.id);
  for (let i = 0; i < staleDcIds.length; i += 200) {
    let delQ = supabase
      .from("accounting_direct_costs")
      .delete();
    delQ = ctx.clientId ? delQ.eq("client_id", ctx.clientId) : delQ.eq("client_name", ctx.clientName);
    const { error: delDcErr } = await delQ.in("id", staleDcIds.slice(i, i + 200));
    if (delDcErr) throw new Error(`Failed pruning stale accounting_direct_costs: ${delDcErr.message}`);
  }
  return dcToUpdate.length + dcToInsert.length;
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
  const { data: prevPlRows, error: prevPlErr } = await fetchAllPagedRows((from, to) =>
    supabase
      .from("accounting_pl_lines")
      .select("*")
      .eq("client_name", ctx.clientName)
      .order("id", { ascending: true })
      .range(from, to)
  );
  if (prevPlErr) throw new Error(`Failed snapshotting accounting_pl_lines: ${prevPlErr.message}`);
  const { error: delPlErr } = await supabase.from("accounting_pl_lines").delete().eq("client_name", ctx.clientName);
  if (delPlErr) throw new Error(`Failed clearing accounting_pl_lines: ${delPlErr.message}`);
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
  try {
    for (let i = 0; i < uniqueRows.length; i += 200) {
      const { error: insPlErr } = await supabase.from("accounting_pl_lines").insert(uniqueRows.slice(i, i + 200));
      if (insPlErr) throw new Error(`Failed inserting accounting_pl_lines: ${insPlErr.message}`);
    }
  } catch (plReplaceErr) {
    const rbErrors = [];
    if (Array.isArray(prevPlRows) && prevPlRows.length > 0) {
      const { error: rbDelErr } = await supabase.from("accounting_pl_lines").delete().eq("client_name", ctx.clientName);
      if (rbDelErr) {
        console.error(`[masterEngineAdmin] Rollback delete accounting_pl_lines failed for ${ctx.clientName}:`, rbDelErr.message);
        rbErrors.push(`delete: ${rbDelErr.message}`);
      }
      for (let i = 0; i < prevPlRows.length; i += 200) {
        const { error: rbInsErr } = await supabase.from("accounting_pl_lines").insert(prevPlRows.slice(i, i + 200));
        if (rbInsErr) {
          console.error(`[masterEngineAdmin] Rollback insert accounting_pl_lines chunk ${i} failed for ${ctx.clientName}:`, rbInsErr.message);
          rbErrors.push(`insert[${i}]: ${rbInsErr.message}`);
        }
      }
    }
    if (rbErrors.length > 0) {
      throw new Error(`${plReplaceErr?.message || String(plReplaceErr)} (rollback failures: ${rbErrors.join("; ")})`);
    }
    throw plReplaceErr;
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
  const { data: prevCrmRows, error: prevCrmErr } = await fetchAllPagedRows((from, to) =>
    supabase
      .from("crm_deals_raw")
      .select("*")
      .eq("client_name", ctx.clientName)
      .order("id", { ascending: true })
      .range(from, to)
  );
  if (prevCrmErr) throw new Error(`Failed snapshotting crm_deals_raw: ${prevCrmErr.message}`);
  const { error: delCrmErr } = await supabase.from("crm_deals_raw").delete().eq("client_name", ctx.clientName);
  if (delCrmErr) throw new Error(`Failed clearing crm_deals_raw: ${delCrmErr.message}`);
  const dedup = new Map();
  for (const item of rows) dedup.set(item.external_id, item);
  const keyFns = buildMasterRowSourceKeyFns("crm_deals_raw");
  const uniqueRows = assignSourceRecordKeys_([...dedup.values()], keyFns.baseKeyFn, keyFns.partitionFn).map((row) => {
    if (schema8ef?.masterReady) return row;
    const { source_record_key: _srk, sort_order: _so, ...legacy } = row;
    return legacy;
  });
  try {
    for (let i = 0; i < uniqueRows.length; i += 200) {
      const { error: insCrmErr } = await supabase.from("crm_deals_raw").insert(uniqueRows.slice(i, i + 200));
      if (insCrmErr) throw new Error(`Failed inserting crm_deals_raw: ${insCrmErr.message}`);
    }
  } catch (crmReplaceErr) {
    const rbErrors = [];
    if (Array.isArray(prevCrmRows) && prevCrmRows.length > 0) {
      const { error: rbDelErr } = await supabase.from("crm_deals_raw").delete().eq("client_name", ctx.clientName);
      if (rbDelErr) {
        console.error(`[masterEngineAdmin] Rollback delete crm_deals_raw failed for ${ctx.clientName}:`, rbDelErr.message);
        rbErrors.push(`delete: ${rbDelErr.message}`);
      }
      for (let i = 0; i < prevCrmRows.length; i += 200) {
        const { error: rbInsErr } = await supabase.from("crm_deals_raw").insert(prevCrmRows.slice(i, i + 200));
        if (rbInsErr) {
          console.error(`[masterEngineAdmin] Rollback insert crm_deals_raw chunk ${i} failed for ${ctx.clientName}:`, rbInsErr.message);
          rbErrors.push(`insert[${i}]: ${rbInsErr.message}`);
        }
      }
    }
    if (rbErrors.length > 0) {
      throw new Error(`${crmReplaceErr?.message || String(crmReplaceErr)} (rollback failures: ${rbErrors.join("; ")})`);
    }
    throw crmReplaceErr;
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
  const { data: prevTimeRows, error: prevTimeErr } = await fetchAllPagedRows((from, to) =>
    supabase
      .from("time_entries_raw")
      .select("*")
      .eq("client_name", ctx.clientName)
      .order("id", { ascending: true })
      .range(from, to)
  );
  if (prevTimeErr) throw new Error(`Failed snapshotting time_entries_raw: ${prevTimeErr.message}`);
  const { error: delTimeErr } = await supabase.from("time_entries_raw").delete().eq("client_name", ctx.clientName);
  if (delTimeErr) throw new Error(`Failed clearing time_entries_raw: ${delTimeErr.message}`);
  const dedup = new Map();
  for (const item of rows) dedup.set(`${item.month_date}:::${item.staff_name}:::${item.job_label}`, item);
  const keyFns = buildMasterRowSourceKeyFns("time_entries_raw");
  const uniqueRows = assignSourceRecordKeys_([...dedup.values()], keyFns.baseKeyFn, keyFns.partitionFn).map((row) => {
    if (schema8ef?.masterReady) return row;
    const { source_record_key: _srk, sort_order: _so, ...legacy } = row;
    return legacy;
  });
  try {
    for (let i = 0; i < uniqueRows.length; i += 200) {
      const { error: insTimeErr } = await supabase.from("time_entries_raw").insert(uniqueRows.slice(i, i + 200));
      if (insTimeErr) throw new Error(`Failed inserting time_entries_raw: ${insTimeErr.message}`);
    }
  } catch (timeReplaceErr) {
    const rbErrors = [];
    if (Array.isArray(prevTimeRows) && prevTimeRows.length > 0) {
      const { error: rbDelErr } = await supabase.from("time_entries_raw").delete().eq("client_name", ctx.clientName);
      if (rbDelErr) {
        console.error(`[masterEngineAdmin] Rollback delete time_entries_raw failed for ${ctx.clientName}:`, rbDelErr.message);
        rbErrors.push(`delete: ${rbDelErr.message}`);
      }
      for (let i = 0; i < prevTimeRows.length; i += 200) {
        const { error: rbInsErr } = await supabase.from("time_entries_raw").insert(prevTimeRows.slice(i, i + 200));
        if (rbInsErr) {
          console.error(`[masterEngineAdmin] Rollback insert time_entries_raw chunk ${i} failed for ${ctx.clientName}:`, rbInsErr.message);
          rbErrors.push(`insert[${i}]: ${rbInsErr.message}`);
        }
      }
    }
    if (rbErrors.length > 0) {
      throw new Error(`${timeReplaceErr?.message || String(timeReplaceErr)} (rollback failures: ${rbErrors.join("; ")})`);
    }
    throw timeReplaceErr;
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

  const { error: matErr } = await supabase
    .from("tenant_key_info")
    .update({
      client_importrange_backup: finalBackupToSave,
      client_materialized_at: new Date().toISOString(),
    })
    .eq("client_id", ctx.clientId);
  if (matErr) {
    throw new Error(`Failed recording client_materialized_at for ${ctx.clientName}: ${matErr.message}`);
  }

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

  const { error: restErr } = await supabase
    .from("tenant_key_info")
    .update({ client_materialized_at: null })
    .eq("client_id", ctx.clientId);
  if (restErr) {
    throw new Error(`Failed clearing client_materialized_at for ${ctx.clientName}: ${restErr.message}`);
  }

  return {
    success: true,
    clientName: ctx.clientName,
    restoredRangesCount: entries.length,
  };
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
        values_grid: valuesGrid,
        formulas_grid: formulasGrid,
        notes_grid: notesGrid,
      };
    }
  }

  await syncPhase2RelationalJobsIfEnabled_(ctx, tabsToFetch, grids);
  await syncPhase3OperatingInputsIfEnabled_(ctx, tabsToFetch, grids);
  await syncPhase5FinancialsIfEnabled_(ctx, tabsToFetch, grids);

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
 * Manually backfills the relational Phase 4/5 tables from current native/relational sources.
 */
export async function backfillNormalizedMirrorTablesFromVirtualGrids(clientName = "APPTEST") {
  const supabase = getSupabaseAdmin();
  if (!supabase) throw new Error("Supabase is not configured.");

  const ctx = await resolveSupabaseSheetContext({ clientName });
  if (!ctx) throw new Error(`Client "${clientName}" not found in Supabase clients registry.`);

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
    }
  } catch (err) {
    console.warn(`[masterEngineService] Phase 4 relational backfill error (${ctx.clientName}):`, err?.message);
    if (relationalMasterSchemaReady) {
      throw err;
    }
  }

  try {
    const {
      checkPhase4ReconSchemaStatus,
      isManagedReconTab,
      reconcileClientReconFromGrids,
    } = await import("./relationalReconService.js");
    const stRecon = await checkPhase4ReconSchemaStatus();
    if (stRecon?.schemaReady) {
      const { data: periodRows } = await supabase
        .from("bank_recon_periods")
        .select("month_key")
        .eq("client_id", ctx.clientId);
      const reconTabNames = [...new Set((periodRows || []).map((r) => String(r.month_key || "").trim()).filter((t) => isManagedReconTab(t)))];
      if (reconTabNames.length > 0) {
        const p4r = await reconcileClientReconFromGrids(ctx, reconTabNames, {
          forceFullUpsert: true,
          updateBackfillTimestamp: true,
        });
        summary.reconPeriodsCount = p4r?.periodsCount ?? reconTabNames.filter((t) => /^\d{4}$/.test(t)).length;
        summary.learningPatternsCount = p4r?.learningRulesCount ?? 0;
      }
    }
  } catch (err) {
    console.warn(`[masterEngineService] Phase 4C relational recon backfill warning (${ctx.clientName}):`, err?.message);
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

// Paused mirror tables retired in Phase 11 Stage 1 (DROP TABLE via 0038).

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
export async function getStage2Status(targetClientName = "APPTEST", { includeLegacyPhaseStats = false } = {}) {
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
        .select("id, client_name, normalized_key, status, client_sheet_id, master_sheet_id, recon_sheet_id, metadata")
        .order("client_name", { ascending: true }))(),
    supabase
      .from("tenant_key_info")
      .select("client_name, accounting_tool, crm_tool, crm_drives, client_materialized_at, updated_at")
      .then((r) => r)
      .catch(() => ({ data: [] })),
    Promise.resolve({ data: [] }),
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
    Promise.resolve({ data: [] }),
    getSupabaseClockStatusAndSyncConfig().catch(() => null),
    includeLegacyPhaseStats
      ? import("./relationalJobsService.js")
        .then(({ getPhase2RelationalOverviewStats }) =>
          getPhase2RelationalOverviewStats([])
        )
        .catch(() => null)
      : Promise.resolve({ schemaReady: true }),
    includeLegacyPhaseStats
      ? import("./relationalInputsService.js")
        .then(({ getPhase3RelationalOverviewStats }) =>
          getPhase3RelationalOverviewStats([])
        )
        .catch(() => null)
      : Promise.resolve({ schemaReady: true }),
    includeLegacyPhaseStats
      ? import("./relationalMasterService.js")
        .then(({ getPhase4MasterOverviewStats }) =>
          getPhase4MasterOverviewStats()
        )
        .catch(() => null)
      : Promise.resolve({ schemaReady: true }),
    includeLegacyPhaseStats
      ? import("./relationalReconService.js")
        .then(({ getPhase4ReconOverviewStats }) =>
          getPhase4ReconOverviewStats()
        )
        .catch(() => null)
      : Promise.resolve({ schemaReady: true }),
    includeLegacyPhaseStats
      ? import("./relationalFinancialsService.js")
        .then(({ getPhase5FinancialsOverviewStats }) =>
          getPhase5FinancialsOverviewStats()
        )
        .catch(() => null)
      : Promise.resolve({ schemaReady: true }),
    Promise.resolve({ schemaReady: true, retired: true, totalClientBlueprintTabs: 0 }),
    Promise.resolve(null),
    includeLegacyPhaseStats
      ? import("./nativeSyncOrchestratorService.js")
        .then(({ getPhase6NativeSyncOverviewStats }) =>
          getPhase6NativeSyncOverviewStats()
        )
        .catch(() => null)
      : Promise.resolve({ schemaReady: true }),
    Promise.resolve({ schemaReady: true, retired: true, retiredClientsCount: 0, remainingGridRows: 0, migratedBaselinesCount: 0 }),
    includeLegacyPhaseStats
      ? import("./relationalComparisonEngine.js")
        .then(({ checkPhase7aDiscrepanciesSchemaStatus }) =>
          checkPhase7aDiscrepanciesSchemaStatus()
        )
        .catch(() => null)
      : Promise.resolve({ schemaReady: true }),
    includeLegacyPhaseStats
      ? import("./relationalWorkspaceService.js")
        .then(({ checkPhase7bDirectWritesSchemaStatus }) =>
          checkPhase7bDirectWritesSchemaStatus()
        )
        .catch(() => null)
      : Promise.resolve({ schemaReady: true }),
    includeLegacyPhaseStats
      ? import("./relationalProactiveService.js")
        .then(({ checkPhase7cProactiveSchemaStatus }) =>
          checkPhase7cProactiveSchemaStatus()
        )
        .catch(() => null)
      : Promise.resolve({ schemaReady: true }),
    Promise.resolve({ schemaReady: true, retired: true }),
    Promise.resolve({ schemaReady: true, modeColReady: true, gasVmRetired: true, retired: true }),
    includeLegacyPhaseStats
      ? import("./phase8BridgeLayoutService.js")
        .then(({ getPhase8FoundationOverviewStats }) =>
          getPhase8FoundationOverviewStats([])
        )
        .catch(() => null)
      : Promise.resolve({ schemaReady: true }),
    Promise.resolve({ data: [] }),
    (async () => ({ data: [] }))(),
  ]);

  const schemaReady = _verifiedStage2SchemaReady || tableResults.every((t) => t.exists);
  if (schemaReady) _verifiedStage2SchemaReady = true;

  const clientsData = clientsResp?.data || [];
  let keyInfoMeta = null;
  let availableTabs = { master: [], recon: [], client: [] };
  let enrichedClients = clientsData;

  if (schemaReady) {
    // Probe execution log presence with 1 indexed row per client (bounded concurrency = 6).
    const clientsForProbe = Array.isArray(clientsData) ? clientsData : [];
    const probedExecLogs = new Array(clientsForProbe.length).fill(null);
    let probeCursor = 0;
    const probeWorker = async () => {
      while (probeCursor < clientsForProbe.length) {
        const idx = probeCursor++;
        const c = clientsForProbe[idx];
        if (!c?.id) continue;
        try {
          const { data } = await supabase
            .from("pulse_execution_logs")
            .select("client_id")
            .eq("client_id", c.id)
            .limit(1);
          if (Array.isArray(data) && data.length > 0) {
            probedExecLogs[idx] = { client_id: c.id };
          }
        } catch {
          probedExecLogs[idx] = null;
        }
      }
    };
    const probeWorkers = Math.max(1, Math.min(6, clientsForProbe.length));
    if (clientsForProbe.length > 0) {
      await Promise.all(Array.from({ length: probeWorkers }, probeWorker));
    }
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
    if (targetClientRow) {
      if (availableTabs.client.length === 0) {
        const bps = blueprintsByClientId.get(targetClientRow.id) || [];
        availableTabs.client =
          bps.length > 0
            ? bps.map((bp) => ({
              sheet_role: "client",
              tab_name: bp.tab_name,
              row_count: null,
              col_count: null,
              updated_at: bp.updated_at || null,
            }))
            : CORE_CLIENT_TABS.map((tab_name) => ({
                sheet_role: "client",
                tab_name,
                row_count: null,
                col_count: null,
                updated_at: null,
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
          rcData = await loadTenantReconMeta(targetClientRow.id, { supabase }).catch(() => null);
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
          updated_at: null,
        }));
      }
    }

    const bridgedClientIds = (clientsData || [])
      .filter((c) => {
        const bm = String(c?.metadata?.sheet_bridge_mode || "off").trim().toLowerCase();
        return c?.id && (bm === "live" || bm === "dry_run");
      })
      .map((c) => c.id);

    const overflowByClientId = new Map();
    if (bridgedClientIds.length > 0) {
      const [ovJobsRes, ovLayoutRes, ovEmpsRes, ovOutgRes, ovBudRes] = await Promise.all([
        fetchAllPagedRows((from, to) =>
          supabase
            .from("pulse_jobs")
            .select("id, client_id, tab_type, sheet_row_num")
            .in("client_id", bridgedClientIds)
            .order("id", { ascending: true })
            .range(from, to)
        ).catch(() => ({ data: [] })),
        fetchAllPagedRows((from, to) =>
          supabase
            .from("pulse_sheet_bridge_layout_map")
            .select("client_id, entity_id, sheet_row_num")
            .in("client_id", bridgedClientIds)
            .eq("entity_type", "job")
            .order("id", { ascending: true })
            .range(from, to)
        ).catch(() => ({ data: [] })),
        fetchAllPagedRows((from, to) =>
          supabase
            .from("pulse_employees")
            .select("id, client_id, sheet_row_num")
            .in("client_id", bridgedClientIds)
            .order("id", { ascending: true })
            .range(from, to)
        ).catch(() => ({ data: [] })),
        fetchAllPagedRows((from, to) =>
          supabase
            .from("pulse_outgoing_items")
            .select("id, client_id, section, row_type, is_system_row, name, sheet_row_num")
            .in("client_id", bridgedClientIds)
            .order("id", { ascending: true })
            .range(from, to)
        ).catch(() => ({ data: [] })),
        fetchAllPagedRows((from, to) =>
          supabase
            .from("pulse_budget_items")
            .select("id, client_id, section, fy_start_ym, sheet_row_num")
            .in("client_id", bridgedClientIds)
            .order("id", { ascending: true })
            .range(from, to)
        ).catch(() => ({ data: [] })),
      ]);

      const groupByCid_ = (rows) => {
        const m = new Map();
        for (const r of rows || []) {
          if (!r?.client_id) continue;
          if (!m.has(r.client_id)) m.set(r.client_id, []);
          m.get(r.client_id).push(r);
        }
        return m;
      };
      const jobsByCid = groupByCid_(ovJobsRes?.data);
      const layoutByCid = new Map();
      for (const lm of ovLayoutRes?.data || []) {
        if (!lm?.client_id || !lm?.entity_id) continue;
        const rn = Number(lm.sheet_row_num);
        if (!Number.isInteger(rn) || rn < 2) continue;
        if (!layoutByCid.has(lm.client_id)) layoutByCid.set(lm.client_id, new Set());
        layoutByCid.get(lm.client_id).add(lm.entity_id);
      }
      const empsByCid = groupByCid_(ovEmpsRes?.data);
      const outgByCid = groupByCid_(ovOutgRes?.data);
      const budByCid = groupByCid_(ovBudRes?.data);

      for (const cid of bridgedClientIds) {
        overflowByClientId.set(
          cid,
          computeClientBridgeBandOverflowSummary({
            jobs: jobsByCid.get(cid) || [],
            layoutJobIds: layoutByCid.get(cid) || new Set(),
            employees: empsByCid.get(cid) || [],
            outgoingItems: outgByCid.get(cid) || [],
            budgetItems: budByCid.get(cid) || [],
          })
        );
      }
    }

    enrichedClients = (clientsData || []).map((c) => {
      const cKey = String(c.client_name || "").trim().toUpperCase();
      const ki = kiByClient.get(cKey) || null;
      const sc = schedByClient.get(cKey) || null;
      const vaultTools = intsByClientId.get(c.id) || [];
      const fallbackAcc = vaultTools.find((t) => /^(xero|quickbooks|qbo|freeagent|sage)$/i.test(t)) || "";
      const fallbackCrm =
        vaultTools.find((t) => /^(capsule|pipedrive|hubspot|monday|clickup|close|attio|zoho|notion|airtable|asana)$/i.test(t)) || "";
      const gs = gridStatsByClient.get(cKey) || {
        masterTabCount: 0,
        reconTabCount: 0,
        clientTabCount: 0,
        hasExecLogs: false,
        lastUpdatedAt: null,
      };
      return {
        ...c,
        master_mode: "supabase",
        client_mode: "supabase",
        hasRealClientSheet: Boolean(c.client_sheet_id && !isVirtualSupabaseSheetId(c.client_sheet_id)),
        hasRealMasterSheet: Boolean(c.master_sheet_id && !isVirtualSupabaseSheetId(c.master_sheet_id)),
        hasRealReconSheet: Boolean(c.recon_sheet_id && !isVirtualSupabaseSheetId(c.recon_sheet_id)),
        sheetBridgeMode: String(c.metadata?.sheet_bridge_mode || "off").trim().toLowerCase(),
        sheetBridgeState: c.metadata?.sheet_bridge_state || null,
        sheetBridgeOverflow: overflowByClientId.get(c.id) || EMPTY_BRIDGE_OVERFLOW_SUMMARY,
        jobsMode: "relational",
        jobsReadMode: "relational",
        relationalJobsState: c.metadata?.relational_jobs_state || null,
        inputsMode: "relational",
        inputsReadMode: "relational",
        relationalInputsState: c.metadata?.relational_inputs_state || null,
        masterIngestionMode: "relational",
        masterReadMode: "relational",
        relationalMasterState: c.metadata?.relational_master_state || null,
        reconMode: "relational",
        reconReadMode: "relational",
        relationalReconState: c.metadata?.relational_recon_state || null,
        financialsMode: "relational",
        financialsReadMode: "relational",
        relationalFinancialsState: c.metadata?.relational_financials_state || null,
        clientComputeMode: "native",
        masterComputeMode: "native",
        connectorPullMode: "native",
        syncOrchestratorMode: "native",
        gridStorageRetired: true,
        gridRetiredAt: c.metadata?.grid_retirement_state?.retiredAt || null,
        comparisonExecMode: "relational",
        jobsWriteMode: "relational_direct",
        proactiveExecMode: "relational",
        calcExecMode: "relational",
        automatorExecMode: "native",
        phase8Mode: "pure_relational",
        phase9CalcMode: "pure_relational",
        bridgeCodecMode: "direct_sql",
        stage1ReadMode: String(c.metadata?.stage1_read_mode || "pure_entity").trim().toLowerCase(),
        stage2WriteMode: String(c.metadata?.stage2_write_mode || "pure_entity").trim().toLowerCase(),
        stage3AutomatorMode: String(c.metadata?.stage3_automator_mode || "pure_entity").trim().toLowerCase(),
        phase7aDiscrepanciesState: c.metadata?.phase7a_discrepancies_state || null,
        nativeClientCalcState: c.metadata?.native_client_calc_state || null,
        nativeMasterCompState: c.metadata?.native_master_comp_state || null,
        nativeConnectorsState: c.metadata?.native_connectors_state || null,
        nativeSyncState: c.metadata?.native_sync_state || null,
        masterTabCount: gs.masterTabCount || CORE_MASTER_TABS.length,
        reconTabCount: gs.reconTabCount,
        clientTabCount: gs.clientTabCount || (blueprintsByClientId.get(c.id)?.length || CORE_CLIENT_TABS.length),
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
    const p7a = String(c?.comparison_exec_mode || c?.metadata?.comparison_exec_mode || "relational").trim().toLowerCase();
    if (p7a === "relational") phase7aRelationalCount++;
    else if (p7a === "shadow") phase7aShadowCount++;
    const p7b = String(c?.jobs_write_mode || c?.metadata?.jobs_write_mode || "relational_direct").trim().toLowerCase();
    if (p7b === "relational_direct") phase7bDirectCount++;
    const p7c = String(c?.proactive_exec_mode || c?.metadata?.proactive_exec_mode || "relational").trim().toLowerCase();
    if (p7c === "relational") phase7cRelationalCount++;
    else if (p7c === "shadow") phase7cShadowCount++;
    if (c?.metadata?.relational_jobs_state?.lastBackfilledAt) backfilledClientsCount++;
    if (String(c?.jobs_mode || c?.metadata?.jobs_mode || "relational").trim().toLowerCase() === "relational") relationalModeClientsCount++;
    if (String(c?.jobs_read_mode || c?.metadata?.jobs_read_mode || "relational").trim().toLowerCase() === "relational") relationalReadModeClientsCount++;
    if (c?.metadata?.relational_inputs_state?.lastBackfilledAt) phase3BackfilledCount++;
    if (String(c?.inputs_mode || c?.metadata?.inputs_mode || "relational").trim().toLowerCase() === "relational") inputsModeClientsCount++;
    if (String(c?.inputs_read_mode || c?.metadata?.inputs_read_mode || "relational").trim().toLowerCase() === "relational") inputsReadModeClientsCount++;
    if (c?.metadata?.relational_master_state?.lastBackfilledAt) phase4BackfilledCount++;
    if (String(c?.master_ingestion_mode || c?.metadata?.master_ingestion_mode || "relational").trim().toLowerCase() === "relational") masterIngestionModeClientsCount++;
    if (String(c?.master_read_mode || c?.metadata?.master_read_mode || "relational").trim().toLowerCase() === "relational") masterReadModeClientsCount++;
    if (c?.metadata?.relational_recon_state?.lastBackfilledAt) phase4ReconBackfilledCount++;
    if (String(c?.recon_mode || c?.metadata?.recon_mode || "relational").trim().toLowerCase() === "relational") reconModeClientsCount++;
    if (String(c?.recon_read_mode || c?.metadata?.recon_read_mode || "relational").trim().toLowerCase() === "relational") reconReadModeClientsCount++;
    if (c?.metadata?.relational_financials_state?.lastBackfilledAt) phase5BackfilledCount++;
    if (String(c?.financials_mode || c?.metadata?.financials_mode || "relational").trim().toLowerCase() === "relational") financialsModeClientsCount++;
    if (String(c?.financials_read_mode || c?.metadata?.financials_read_mode || "relational").trim().toLowerCase() === "relational") financialsReadModeClientsCount++;
    if (c?.metadata?.native_client_calc_state?.lastBackfilledAt) phase6ClientBackfilledCount++;
    if (c?.metadata?.native_master_comp_state?.lastBackfilledAt) phase6MasterBackfilledCount++;
    if (c?.metadata?.native_connectors_state?.lastBackfilledAt) phase6ConnectorsBackfilledCount++;
    if (c?.metadata?.native_sync_state?.lastBackfilledAt) phase6SyncBackfilledCount++;
    const cComp = String(c?.client_compute_mode || c?.metadata?.client_compute_mode || "native").trim().toLowerCase();
    if (cComp === "native") clientComputeNativeCount++;
    else if (cComp === "shadow") clientComputeShadowCount++;
    const mComp = String(c?.master_compute_mode || c?.metadata?.master_compute_mode || "native").trim().toLowerCase();
    if (mComp === "native") masterComputeNativeCount++;
    else if (mComp === "shadow") masterComputeShadowCount++;
    const cPull = String(c?.connector_pull_mode || c?.metadata?.connector_pull_mode || "native").trim().toLowerCase();
    if (cPull === "native") connectorNativeCount++;
    else if (cPull === "shadow") connectorShadowCount++;
    const sOrch = String(c?.sync_orchestrator_mode || c?.metadata?.sync_orchestrator_mode || "native").trim().toLowerCase();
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
    const { error: cfgErr } = await supabase.from("system_config").upsert({
      key: "supabase_cron_clock",
      value: cfgVal,
      description: "Supabase pg_cron 30-minute wake-up clock configuration and telemetry",
      updated_by: updatedBy,
    });
    if (cfgErr) {
      console.warn("[masterEngineAdmin] Failed persisting supabase_cron_clock config:", cfgErr.message);
    }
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
 * Pure relational loader for Admin Workbook Inspector & cell inspector edits.
 * Zero virtual-grid or `_gridMemoryCache` dependencies.
 */
async function loadRelationalTabForInspector_(
  ctx,
  sheetRole,
  tabName,
  { includeFormulas = true, includeNotes = true } = {}
) {
  const emptyRec = {
    row_count: 0,
    col_count: 0,
    values_grid: [],
    formulas_grid: [],
    notes_grid: {},
    updated_at: new Date().toISOString(),
  };
  if (!ctx) return emptyRec;
  const supabase = getSupabaseAdmin();

  const wrapGrid = (grid, { formulasGrid = null, notesGrid = {}, updatedAt = null } = {}) => {
    const vals = Array.isArray(grid) ? grid : [];
    const maxCols = vals.reduce((m, r) => Math.max(m, Array.isArray(r) ? r.length : 0), 0);
    return {
      row_count: vals.length,
      col_count: maxCols,
      values_grid: vals,
      formulas_grid: includeFormulas ? formulasGrid || vals : vals,
      notes_grid: notesGrid && typeof notesGrid === "object" ? notesGrid : {},
      updated_at: updatedAt || new Date().toISOString(),
    };
  };

  if (sheetRole === "master") {
    if (PHASE4_MASTER_TAB_SET_.has(tabName)) {
      const { preloadClientRelationalMasterBundle, reconstructRelationalMasterTabFromBundle } = await import(
        "./relationalMasterService.js"
      );
      const bundle = await preloadClientRelationalMasterBundle(ctx, { source: "db", tabs: [tabName] });
      const reconGrid = await reconstructRelationalMasterTabFromBundle(bundle, tabName, ctx);
      return wrapGrid(reconGrid);
    }
    const {
      MASTER_COMP_TYPE_BY_TAB,
      loadMasterContextTabFromConfig,
      loadPersistedOrEvaluateMasterComparisonTab,
    } = await import("./nativeMasterComparisonService.js");
    if (tabName === "KeyInfo" || tabName === "DataChgAlert" || tabName === "PLAdds") {
      const grid = await loadMasterContextTabFromConfig(ctx, tabName).catch(() => []);
      return wrapGrid(grid);
    }
    if (Object.prototype.hasOwnProperty.call(MASTER_COMP_TYPE_BY_TAB, tabName)) {
      const compGrid = await loadPersistedOrEvaluateMasterComparisonTab(ctx, tabName).catch(() => []);
      return wrapGrid(compGrid);
    }
    if (tabName === "CRMGoogleBridge" || tabName === "CRMExcelBridge" || tabName === "CRMExcelCopy") {
      const srcKind =
        tabName === "CRMGoogleBridge"
          ? "google_bridge"
          : tabName === "CRMExcelBridge"
            ? "excel_bridge"
            : "excel_copy";
      if (supabase && ctx.clientId) {
        const { loadExternalCrmGrid } = await import("./nativeCrmPullService.js");
        const grid = await loadExternalCrmGrid(supabase, ctx.clientId, srcKind).catch(() => []);
        return wrapGrid(grid);
      }
      return emptyRec;
    }
    if (tabName === "GasScriptProps") {
      if (supabase && ctx.clientId) {
        const cfg = await loadTenantConnectorConfig(ctx.clientId, { supabase }).catch(() => null);
        const sp = cfg?.script_properties && typeof cfg.script_properties === "object" ? cfg.script_properties : {};
        return wrapGrid([["Key", "Value"], ...Object.entries(sp).map(([k, v]) => [k, String(v ?? "")])]);
      }
      return wrapGrid([["Key", "Value"]]);
    }
    const {
      MASTER_AUX_COL_BY_TAB,
      MASTER_TRANSIENT_CLIENT_MIRROR_TABS,
      loadClientAutomationLogGrid,
      loadClientExecutionLogGrid,
      loadMasterAuxTabFromConfig,
    } = await import("./nativeSyncOrchestratorService.js");
    if (tabName === "AutoLog") {
      return wrapGrid(await loadClientAutomationLogGrid(ctx, { limit: 2500 }).catch(() => []));
    }
    if (tabName === "GasExecLogs") {
      return wrapGrid(await loadClientExecutionLogGrid(ctx, { limit: 50 }).catch(() => []));
    }
    if (Object.prototype.hasOwnProperty.call(MASTER_AUX_COL_BY_TAB, tabName)) {
      const auxRec = await loadMasterAuxTabFromConfig(ctx, tabName).catch(() => null);
      if (auxRec && Array.isArray(auxRec.values_grid)) {
        return wrapGrid(auxRec.values_grid, { formulasGrid: auxRec.formulas_grid });
      }
      return emptyRec;
    }
    if (MASTER_TRANSIENT_CLIENT_MIRROR_TABS.has(tabName)) {
      const clientTargetTab = tabName === "MthlyClient" ? "Monthly" : tabName;
      const { projectRelationalTabForBridge } = await import("./sheetBridge/sheetBridgeProjector.js");
      const cRec = await projectRelationalTabForBridge(ctx, clientTargetTab, { includeNotes }).catch(() => null);
      if (cRec && Array.isArray(cRec.values_grid)) {
        return wrapGrid(cRec.values_grid, { formulasGrid: cRec.formulas_grid, notesGrid: cRec.notes_grid });
      }
    }
    return emptyRec;
  }

  if (sheetRole === "recon") {
    const { isManagedReconTab, preloadClientRelationalReconBundle, reconstructRelationalReconTabFromBundle } =
      await import("./relationalReconService.js");
    if (isManagedReconTab(tabName)) {
      const bundle = await preloadClientRelationalReconBundle(ctx, { source: "db" });
      const reconTab = reconstructRelationalReconTabFromBundle(bundle, tabName);
      if (reconTab && Array.isArray(reconTab.values_grid)) {
        return wrapGrid(reconTab.values_grid, {
          formulasGrid: reconTab.formulas_grid,
          notesGrid: reconTab.notes_grid,
          updatedAt: reconTab.updated_at,
        });
      }
    }
    return emptyRec;
  }

  if (sheetRole === "client") {
    const { projectRelationalTabForBridge } = await import("./sheetBridge/sheetBridgeProjector.js");
    const projRec = await projectRelationalTabForBridge(ctx, tabName, {
      valuesOnly: !includeFormulas,
      includeNotes,
    }).catch(() => null);
    if (projRec && Array.isArray(projRec.values_grid) && projRec.values_grid.length > 0) {
      return wrapGrid(projRec.values_grid, {
        formulasGrid: projRec.formulas_grid,
        notesGrid: projRec.notes_grid,
        updatedAt: projRec.updated_at,
      });
    }
    if (PHASE5_FINANCIAL_TAB_SET_.has(tabName)) {
      const { preloadClientRelationalFinancialsBundle, reconstructRelationalFinancialTabFromBundle } = await import(
        "./relationalFinancialsService.js"
      );
      const bundle = await preloadClientRelationalFinancialsBundle(ctx, { source: "db", includeFormulas });
      const finTab = reconstructRelationalFinancialTabFromBundle(bundle, tabName, { includeFormulas });
      if (finTab && Array.isArray(finTab.values_grid)) {
        return wrapGrid(finTab.values_grid, {
          formulasGrid: finTab.formulas_grid,
          notesGrid: finTab.notes_grid,
          updatedAt: finTab.updated_at,
        });
      }
    }
  }

  return emptyRec;
}

/**
 * Fetches a tab grid for the Admin Workbook Inspector (pure relational/native).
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

  /** @type {any} */
  let data = null;
  /** @type {any} */
  let error = null;
  let staleAgainstClientEdits = false;
  let usedRelationalMaster = false;
  let usedRelationalRecon = false;
  let usedRelationalFinancials = false;
  if (sheetRole === "client") {
    const ctx = await resolveSupabaseSheetContext({ clientName }).catch(() => null);
    if (PHASE5_FINANCIAL_TAB_SET_.has(tabName) && forceFinancialsSource !== "grid") {
      try {
        const shouldUseRelationalFin =
          forceFinancialsSource === "relational" || (ctx && (ctx.financialsReadMode === "relational" || ctx.phase9CalcMode === "pure_relational"));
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
        const shouldUseDirectProjection =
          forceFinancialsSource === "relational" ||
          Boolean(ctx && (ctx.clientComputeMode === "native" || ctx.phase9CalcMode === "pure_relational" || ctx.gridStorageRetired));
        if (shouldUseDirectProjection && ctx) {
          const { projectRelationalTabForBridge } = await import("./sheetBridge/sheetBridgeProjector.js");
          const projRec = await projectRelationalTabForBridge(ctx, tabName, {
            valuesOnly: !includeFormulas,
            includeNotes,
          });
          if (projRec && Array.isArray(projRec.values_grid)) {
            data = {
              row_count: projRec.row_count || projRec.values_grid.length,
              col_count: projRec.col_count || 0,
              values_grid: projRec.values_grid,
              formulas_grid: includeFormulas
                ? projRec.formulas_grid || data?.formulas_grid || projRec.values_grid
                : undefined,
              notes_grid:
                projRec.notes_grid && Object.keys(projRec.notes_grid).length > 0
                  ? projRec.notes_grid
                  : data?.notes_grid || {},
              updated_at: projRec.updated_at || data?.updated_at || new Date().toISOString(),
            };
            error = null;
            usedRelationalFinancials = true;
          }
        }
      } catch (natErr) {
        console.warn(`[masterEngineService] Inspector relational client projection fallback for ${clientName}/${tabName}:`, natErr?.message);
      }
    }
  } else {
    data = null;
    error = null;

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
          const rec = await loadRelationalTabForInspector_(ctx, "master", tabName, {
            includeFormulas,
            includeNotes,
          }).catch(() => null);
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

  const rec = await loadRelationalTabForInspector_(ctx, sheetRole, tabName, {
    includeFormulas: true,
    includeNotes: true,
  });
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

  const compactedNextVals = compactGrid2D(nextVals);

  if (sheetRole === "master") {
    const {
      MASTER_COMP_TYPE_BY_TAB,
      syncMasterContextGridsToConfig,
      invalidateClientNativeMasterCompCache,
      computeAndPersistNativeMasterComparisons,
    } = await import("./nativeMasterComparisonService.js");
    if (tabName === "KeyInfo") {
      await syncStructuredKeyInfoFromGrid_(ctx, nextVals);
      invalidateClientNativeMasterCompCache(ctx.clientName);
      await computeAndPersistNativeMasterComparisons(ctx, { source: "db" }).catch(() => { });
    } else if (tabName === "DataChgAlert") {
      await syncStructuredKeyInfoFromGrid_(ctx, null, { dataChgAlertGrid: nextVals });
      invalidateClientNativeMasterCompCache(ctx.clientName);
      await computeAndPersistNativeMasterComparisons(ctx, { source: "db", domains: ["crm"] }).catch(() => { });
    } else if (tabName === "PLAdds" || Object.prototype.hasOwnProperty.call(MASTER_COMP_TYPE_BY_TAB, tabName)) {
      await syncMasterContextGridsToConfig(ctx, { [tabName]: compactedNextVals });
      if (tabName === "TimeComp") {
        const { reconcileClientMasterIngestionFromGrids } = await import("./relationalMasterService.js");
        await reconcileClientMasterIngestionFromGrids(ctx, ["TimeComp"], {
          gridsOverride: { TimeComp: compactedNextVals },
          skipConfigUpsert: true,
        });
      }
      invalidateClientNativeMasterCompCache(ctx.clientName);
      const masterTabDomainMap = {
        InvAppList: ["inv"],
        InvDashList: ["inv"],
        InvComp: ["inv"],
        JnlAppList: ["dir"],
        DirDashList: ["dir"],
        DirComp: ["dir"],
        Outgoings: ["dir"],
        CRMList: ["crm"],
        CRMComp: ["crm"],
        PLAdds: ["pl"],
        PLComp: ["pl"],
        TimeComp: ["time"],
      };
      await computeAndPersistNativeMasterComparisons(ctx, {
        source: "db",
        domains: masterTabDomainMap[tabName] || null,
      }).catch(() => { });
      if (tabName === "TimeComp" && ctx?.clientName) {
        const { invalidateMgmtRepCache } = await import("./mgmtRepEngine.js");
        invalidateMgmtRepCache(ctx.clientName);
      }
    } else if (PHASE4_MASTER_TAB_SET_.has(tabName)) {
      const { reconcileClientMasterIngestionFromGrids } = await import("./relationalMasterService.js");
      await reconcileClientMasterIngestionFromGrids(ctx, [tabName], {
        gridsOverride: { [tabName]: compactedNextVals },
      });
    } else if (tabName === "GasScriptProps") {
      const spMap = {};
      for (let r = 1; r < compactedNextVals.length; r++) {
        const k = String(compactedNextVals[r]?.[0] ?? "").trim();
        if (k) spMap[k] = String(compactedNextVals[r]?.[1] ?? "");
      }
      const supabase = getSupabaseAdmin();
      if (supabase) {
        await patchTenantConnectorConfig(ctx, { script_properties: spMap }, { supabase });
      }
    } else {
      await syncPhase4MasterIngestionIfEnabled_(ctx, [tabName]);
    }
    if (sheets && masterMirrorRanges.length > 0) {
      await mirrorMasterWriteToClientSheetIfNeeded_(ctx, sheets, masterMirrorRanges);
    }
  } else if (sheetRole === "recon") {
    if (/^\d{4}$/.test(String(tabName || "").trim())) {
      recomputeReconTabFormulasSync_(nextVals);
    }
    const { isManagedReconTab, reconcileClientReconFromGrids } = await import("./relationalReconService.js");
    if (isManagedReconTab(tabName)) {
      await reconcileClientReconFromGrids(ctx, [tabName], {
        recordsOverride: {
          [tabName]: {
            values_grid: nextVals,
            formulas_grid: nextForms,
            notes_grid: rec?.notes_grid || {},
            row_count: nextVals.length,
            col_count: nextVals.reduce((m, r) => Math.max(m, Array.isArray(r) ? r.length : 0), 0),
          },
        },
      });
    } else {
      await syncPhase4ReconIfEnabled_(ctx, [tabName]);
    }
  } else if (sheetRole === "client") {
    /** @type {Record<string, any>} */
    const preloadedGrids = {
      [tabName]: {
        values: nextVals,
        formulas: nextForms,
        notes: rec?.notes_grid || {},
        values_grid: nextVals,
        formulas_grid: nextForms,
        notes_grid: rec?.notes_grid || {},
      },
    };
    if (tabName === "Confirmed" || tabName === "Pipeline") {
      const [{ loadTenantKeyInfo }, { synthesizeJobCalcsGrid }] = await Promise.all([
        import("./tenantKeyInfoService.js"),
        import("./sheetBridge/sheetBridgeCalcsSynthesizer.js"),
      ]);
      const tki = await loadTenantKeyInfo(ctx.clientId).catch(() => ({}));
      const calcsTab = tabName === "Pipeline" ? "PipeCalcs" : "ConfCalcs";
      const calcsGrid = synthesizeJobCalcsGrid({
        tabName: calcsTab,
        sourceValuesGrid: nextVals,
        tenantKeyInfo: tki || {},
      });
      preloadedGrids[calcsTab] = { values: calcsGrid, formulas: calcsGrid, notes: {} };
      await syncPhase2RelationalJobsIfEnabled_(ctx, [tabName], preloadedGrids, { throwOnError: true });
    } else if (new Set(["Salaries", "Outgoings", "OutgNotes", "NBtoFind", "Budget", "Cash"]).has(tabName)) {
      await syncPhase3OperatingInputsIfEnabled_(ctx, [tabName], preloadedGrids, { throwOnError: true });
    } else if (PHASE5_FINANCIAL_TAB_SET_.has(tabName)) {
      await syncPhase5FinancialsIfEnabled_(ctx, [tabName], preloadedGrids);
      if (tabName === "KeyInfo") {
        await syncStructuredKeyInfoFromGrid_(ctx, null, {
          clientKeyInfoGrid: nextVals,
          preserveMasterOnlyFields: true,
        });
      }
    }
    await commitDirectRelationalProjectionToEngine_(ctx, [tabName], { deferComparisonRecompute: true });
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

function computeDefaultUkFyStartDate_() {
  const now = new Date();
  const yr = now.getUTCMonth() >= 3 ? now.getUTCFullYear() : now.getUTCFullYear() - 1;
  return `${yr}-04-01`;
}

/**
 * Seeds a newly provisioned tenant purely in normalized PostgreSQL tables using
 * canonical statement & starter outgoings skeletons — ZERO `system_config`
 * `template_snapshot::*` reads and ZERO Master/Recon Google Sheets.
 * When `createClientGoogleSheet` is enabled with a real `clientSheetId` and `sheets`
 * client, performs initial outbound KeyInfo + financial sync to the paired Client Sheet.
 */
export async function seedNewClientTemplatesToSupabase(
  sheets,
  {
    clientId: initialClientId = null,
    clientName = "",
    normalizedKey = "",
    createClientGoogleSheet = null,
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
    fyStartDate = "",
    isSelfServe = false,
  } = {}
) {
  const supabase = getSupabaseAdmin();
  if (!supabase) throw new Error("Supabase is not configured.");

  const resolvedNorm =
    String(normalizedKey || "").trim() ||
    String(clientName || "").trim().toLowerCase().replace(/[^a-z0-9]+/g, "_").replace(/^_+|_+$/g, "");

  let clientId = initialClientId || null;
  if (!clientId && (resolvedNorm || clientName)) {
    const q = resolvedNorm
      ? supabase.from("clients").select("id").eq("normalized_key", resolvedNorm).maybeSingle()
      : supabase.from("clients").select("id").ilike("client_name", escapeIlikeExact_(clientName)).maybeSingle();
    const { data: foundClient } = await q;
    clientId = foundClient?.id || null;
  }
  if (!clientId) {
    throw new Error(`Cannot seed tenant "${clientName}": client record not found in public.clients.`);
  }

  _sheetContextCache.expiresAt = 0;
  invalidateMasterEngineCache(clientName);

  const hasPairedClientSheet = Boolean(
    clientSheetId &&
      !isVirtualSupabaseSheetId(clientSheetId) &&
      (typeof createClientGoogleSheet === "boolean" ? createClientGoogleSheet : clientMode === "sheet")
  );
  const nowIso = new Date().toISOString();
  const effectiveFyStart = String(fyStartDate || "").trim() || computeDefaultUkFyStartDate_();

  const [
    { getGlobalSettings, DEFAULT_PAYROLL_TAX_TABLES, DEFAULT_STANDARD_LEAD_SOURCES },
    { normalizeNewClientDefaults },
    { DEFAULT_KPI_COLOUR_RULES, computeDerivedKeyInfoFields, invalidateTenantKeyInfoCache, upsertTenantKeyInfo },
    {
      buildCanonicalStarterOutgoingItems,
      getCanonicalFinancialTabMeta,
    },
    { backfillPhase8Foundation },
    { recalculateClientPureRelational },
  ] = await Promise.all([
    import("./globalSettingsService.js"),
    import("../utils/newClientDefaultsConfig.js"),
    import("./tenantKeyInfoService.js"),
    import("./calcEngine/canonicalStatementSkeletons.js"),
    import("./phase8BridgeLayoutService.js"),
    import("./calcEngine/pureRelationalCalcEngine.js"),
  ]);

  const globalSettings = await getGlobalSettings().catch(() => null);
  const gs = globalSettings?.settings || globalSettings;
  const resolvedNewClientDefaults = normalizeNewClientDefaults(gs?.newClientDefaults);
  const profile = isSelfServe ? resolvedNewClientDefaults.selfServe : resolvedNewClientDefaults.standard;
  const pMain = profile.main;
  const pAuto = profile.automation;
  const pNb = profile.nbToFind;
  const effectiveDirectCostsMode =
    pMain.revenueOrIncomeMode === "Income" ? "Pass-through" : pMain.directCostsMode;

  const payrollTaxTables =
    gs?.payrollTaxTables && typeof gs.payrollTaxTables === "object"
      ? gs.payrollTaxTables
      : DEFAULT_PAYROLL_TAX_TABLES;
  const standardLeadSources = Array.isArray(gs?.standardLeadSources) && gs.standardLeadSources.length > 0
    ? gs.standardLeadSources
    : DEFAULT_STANDARD_LEAD_SOURCES;
  const kpiColourRules =
    gs?.defaultKpiColourRules && typeof gs.defaultKpiColourRules === "object"
      ? gs.defaultKpiColourRules
      : DEFAULT_KPI_COLOUR_RULES;

  const derived = computeDerivedKeyInfoFields({
    fy_start_date: effectiveFyStart,
    vat_quarters: pMain.vatQuarters,
    revenue_or_income_mode: pMain.revenueOrIncomeMode,
    direct_costs_mode: effectiveDirectCostsMode,
  });

  const effectiveJobCostingPct = Number(pMain.jobCostingPct ?? 0) || 0;
  const effectiveUseDirectContractorCosts =
    effectiveJobCostingPct > 0 ? "Yes" : (pMain.useDirectContractorCosts === "Yes" ? "Yes" : "No");
  const effectiveUseDirectPassthroughCosts =
    pMain.useDirectPassthroughCosts === "Yes" ? "Yes" : "No";

  // 1. Seed canonical typed KeyInfo row
  await upsertTenantKeyInfo(
    { clientId, clientName, normalizedKey: resolvedNorm },
    {
      client_id: clientId,
      client_name: clientName,
      normalized_key: resolvedNorm,
      fy_start_date: effectiveFyStart,
      fy_count: pMain.fyCount,
      revenue_or_income_mode: pMain.revenueOrIncomeMode,
      direct_costs_mode: effectiveDirectCostsMode,
      use_direct_contractor_costs: effectiveUseDirectContractorCosts,
      use_direct_passthrough_costs: effectiveUseDirectPassthroughCosts,
      job_costing_pct: effectiveJobCostingPct,
      accounting_tool: accountingTool || "None",
      crm_tool: crmTool || "None",
      crm_drives: crmDrives || "NA",
      primary_currency: pMain.primaryCurrency,
      currency_symbol: pMain.currencySymbol,
      thousands_separator: pMain.thousandsSeparator,
      invoice_method: pMain.invoiceMethod,
      corp_tax_deadline: derived.corp_tax_deadline || "",
      vat_quarters: pMain.vatQuarters,
      vat_payment_months: derived.vat_payment_months || "Feb, May, Aug, Nov, Feb",
      vat_payment_scheme: pMain.vatPaymentScheme,
      vat_rate: pMain.vatRate,
      tax_payment_method: pMain.taxPaymentMethod,
      paye_cycle: pMain.payeCycle,
      paye_quarterly_months: "N/A",
      use_gross_profit_method: pMain.useGrossProfitMethod,
      employment_allowance_eligible: pMain.employmentAllowanceEligible,
      employment_allowance_amount: pMain.employmentAllowanceAmount,
      cashflow_contractors_method: pMain.cashflowContractorsMethod,
      personal_income_tax_managed: pMain.personalIncomeTaxManaged,
      hours_per_workday: pMain.hoursPerWorkday,
      job_costing_style: pMain.jobCostingStyle,
      standard_charge_out_rate: pMain.standardChargeOutRate,
      contractor_day_rate: pMain.contractorDayRate,
      revenue_spread_method: pMain.revenueSpreadMethod,
      uneven_split: pMain.unevenSplit,
      no_end_date_retainer_months: pMain.noEndDateRetainerMonths,
      recharged_expenses_delivery_pct: pMain.rechargedExpensesDeliveryPct,
      profit_share_pct: pMain.profitSharePct,
      profit_share_accrual: pMain.profitShareAccrual,
      profit_share_payment: pMain.profitSharePayment,
      external_sheet_linking: pMain.externalSheetLinking,
      time_tool: "None",
      making_up_cos_pct: pMain.makingUpCosPct,
      contractor_categories: [],
      passthrough_categories: [],
      tracked_bank_accounts: [],
      tracked_non_cash_accounts: [],
      bank_account_details: [],
      overhead_mappings: [],
      accounting_category_mappings: {},
      chart_of_accounts: [],
      pl_categories: [],
      product_lines: [],
      product_line_mappings: [],
      standard_lead_sources: [...standardLeadSources],
      lead_sources: [...standardLeadSources],
      lead_source_mappings: [],
      crm_status_mappings: [],
      crm_field_mappings: {},
      crm_connection_config: {},
      kpi_colour_rules: kpiColourRules,
      tolerance_rules: {},
      portal_feature_flags: { ...profile.portalFeatureFlags },
      start_month_pattern: {
        fyStartPatternA: derived.fyStartPatternA ?? null,
        fyStartPatternB: derived.fyStartPatternB ?? null,
        vatPatternA: derived.e6 ?? null,
        ...(derived.f6 !== null && derived.f6 !== undefined ? { vatPatternB: derived.f6 } : {}),
      },
      date_adjustment_rules: { noEndDateRetainerMonths: pMain.noEndDateRetainerMonths },
      payroll_tax_tables: payrollTaxTables,
      automation_config: {
        invoiceNumberFormatting: pAuto.invoiceNumberFormatting,
        frequencies: { ...pAuto.frequencies },
        invoices: {
          ...pAuto.invoices,
          discrepancies: { ...pAuto.invoices.discrepancies },
        },
        expenses: {
          ...pAuto.expenses,
          discrepancies: { ...pAuto.expenses.discrepancies },
        },
        crm: { ...pAuto.crm },
      },
      key_info_extra: {
        kpiParentFormula: true,
        ...(derived.fyStartSerial ? { fyStartSerial: derived.fyStartSerial } : {}),
      },
      updated_at: nowIso,
    },
    { supabase }
  );

  // 2. Seed relational control/config tables cleanly (zero *_grid columns, zero template_snapshot::*)
  const [{ error: schedErr }, , existingOutRes, existingNbSeedRes] = await Promise.all([
    supabase
      .from("sync_schedules")
      .upsert(
        {
          client_id: clientId,
          client_name: clientName,
          automation_enabled: Boolean(pAuto.automationEnabled),
          inv_freq: pAuto.frequencies.invoices,
          crm_freq: pAuto.frequencies.crm,
          exp_freq: pAuto.frequencies.expenses,
          flags: {},
          updated_at: nowIso,
        },
        { onConflict: "client_name" }
      ),
    patchTenantConnectorConfig(
      { clientId, clientName },
      {
        script_properties: {
          INV_LAST_IMPORT_MODE: "Whole",
          EXP_LAST_IMPORT_MODE: "Whole",
        },
        client_key_info_notes: {},
        financial_tab_meta: getCanonicalFinancialTabMeta(nowIso),
        inv_app_list_meta: (() => {
          const row0 = new Array(79).fill("");
          row0[5] = "Full";
          const row1 = new Array(20).fill("");
          row1[0] = "ContactName";
          row1[1] = "Reference";
          row1[5] = "InvoiceNumber";
          row1[6] = "Date";
          row1[7] = "DueDate";
          row1[10] = "InvoiceID";
          row1[11] = "CurrencyCode";
          row1[12] = "CurrencyRate";
          row1[14] = "FullyPaidOnDate";
          row1[15] = "Status";
          row1[16] = "SentToContact";
          row1[17] = "Total";
          row1[18] = "SubTotal";
          row1[19] = "TotalTax";
          const invOutH = [
            "Client", "Job", "Total incl VAT", "Total excl VAT", "VAT included",
            "Invoice no", "Sent date", "Due date", "Fully paid on", "Status", "Type", "Currency",
          ];
          const row2 = new Array(85).fill("");
          invOutH.forEach((h, i) => {
            row2[i] = h;
            row2[72 + i] = h;
          });
          return { rowCount: 3, headerRows: [row0, row1, row2], extraCells: [] };
        })(),
        jnl_app_list_meta: (() => {
          const jnlCanonicalHeaders = [
            "Date", "Description", "Amount", "Reference", "Account Name",
            "Status", "Transaction ID", "Date paid", "VAT", "Gross amount",
            "CurrencyCode", "CurrencyRate", "AmountDue", "AmountPaid", "DueDate",
          ];
          const row1 = new Array(80).fill("");
          row1[79] = "Date";
          const row2 = new Array(93).fill("");
          jnlCanonicalHeaders.forEach((h, i) => {
            row1[27 + i] = h;
            row2[i] = h;
            row2[78 + i] = h;
          });
          return { rowCount: 3, headerRows: [[], row1, row2], extraCells: [] };
        })(),
        time_comp_controls: (() => {
          const headerRows = Array.from({ length: 11 }, () => []);
          headerRows[7] = ["Employee", "FTE", "Target %", "Days", "Incl?"];
          for (let k = 0; k < 36; k++) {
            const c0 = 12 + k * 13;
            while (headerRows[7].length <= c0) headerRows[7].push("");
            headerRows[7][c0] = "Billable hrs logged";
          }
          return { rowCount: 62, headerRows, extraRowsAfter62: [] };
        })(),
        crm_list_config: (() => {
          const row1 = new Array(140).fill("");
          row1[0] = "Other";
          row1[3] = "Actual";
          row1[5] = "Actual";
          row1[6] = "Actual";
          row1[7] = "Actual";
          row1[9] = pAuto.crmDefaultDealType;
          row1[10] = "Actual";
          row1[12] = "Actual";
          row1[79] = "Start date";
          row1[111] = "Or";
          row1[132] = "And";
          const crmCanonicalHeaders = [
            "Company Name", "Deal Name", "Project Code", "Revenue", "Direct Costs",
            "Start Date", "End Date", "Likelihood", "Status", "Deal Type",
            "Lead Source", "Date Added", "Product Line", "External ID", "",
          ];
          const pulseCrmListOutHeaders = [
            "Client", "Job name", "Project code", "Revenue", "Direct costs",
            "Start date", "End date", "% likel.", "Status", "Project / retainer",
            "Lead src", "Date originally added to pipeline", "Prod. line", "VAT?", "Extra",
          ];
          const row2 = new Array(140).fill("");
          crmCanonicalHeaders.forEach((h, i) => {
            row1[27 + i] = h;
            row2[i] = h;
            const outHdr = pulseCrmListOutHeaders[i] || h;
            row2[78 + i] = outHdr;
            row2[103 + i] = outHdr;
            row2[124 + i] = outHdr;
          });
          return { rowCount: 3, headerRows: [[], row1, row2], extraCells: [] };
        })(),
        crm_comp_controls: (() => {
          const headerRows = Array.from({ length: 5 }, () => new Array(220).fill(""));
          headerRows[1][0] = "All";
          headerRows[1][1] = "Pipeline";
          headerRows[1][4] = true;
          headerRows[3][0] = "Dashboard compare";
          headerRows[3][59] = "Dashboard compare";
          headerRows[3][61] = "Actions required";
          headerRows[3][149] = "CRM compare";
          headerRows[3][168] = "CRM compare";
          headerRows[3][170] = "Actions required 2";

          const a5Hdrs = ["Client", "Job name", "Project code", "Revenue", "Direct costs", "Start date", "End date", "% likel.", "Status", "Project / retainer"];
          a5Hdrs.forEach((h, i) => { headerRows[4][i] = h; });
          const euHdrs = ["Project code", "Client", "Job name", "Revenue", "Direct costs", "Start date", "End date", "% likel.", "Status", "Project / retainer"];
          euHdrs.forEach((h, i) => { headerRows[4][150 + i] = h; });
          const xHdrs = ["Client", "Job name", "Project code", "Revenue", "Direct costs", "Start date", "End date", "% likel.", "Status", "Project / retainer", "Lead src", "Date originally added to pipeline", "Prod. line", "VAT?", "Extra"];
          xHdrs.forEach((h, i) => { headerRows[4][23 + i] = h; });
          const dmHdrs = ["Client", "Job name", "Project code", "Revenue", "Direct costs", "Start date", "End date", "% likel.", "Copied to confirmed tab?", "Date originally added to pipeline", "Lead src", "Prod. line", "VAT?"];
          dmHdrs.forEach((h, i) => {
            headerRows[4][116 + i] = h;
            headerRows[4][135 + i] = h;
          });
          const aoHdrs = ["Project code", "Client", "Job name", "Revenue", "Direct costs", "Start date", "End date", "% likel.", "Project / retainer", "VAT?"];
          aoHdrs.forEach((h, i) => { headerRows[4][40 + i] = h; });
          const leftFlags = ["Missing job?", "Client mismatch?", "Job name mismatch?", "Revenue mismatch?", "Direct costs mismatch?", "Start date mismatch?", "End date mismatch?", "% likel. mismatch"];
          leftFlags.forEach((h, i) => { headerRows[4][50 + i] = h; });
          headerRows[4][59] = "Update?";
          ["Client", "Job name", "Project code", "Date originally added to pipeline", "Lead src", "Revenue", "Direct costs", "VAT?", "Project / retainer", "Prod. line", "Start date", "End date", "% likel.", "Copied to confirmed tab?"].forEach((h, idx) => {
            const colMap = [61, 62, 63, 64, 65, 93, 94, 95, 96, 97, 98, 99, 100, 101];
            headerRows[4][colMap[idx]] = h;
          });
          const rightFlags = ["Missing job?", "Client mismatch?", "Job name mismatch?", "Revenue mismatch?", "Direct costs mismatch?", "Start date mismatch?", "End date mismatch?", "% likel. mismatch"];
          rightFlags.forEach((h, i) => { headerRows[4][160 + i] = h; });
          headerRows[4][168] = "Push?";
          ["Client", "Job name", "Project code", "Date originally added to pipeline", "Lead src", "Revenue", "Direct costs", "VAT?", "Project / retainer", "Prod. line", "Start date", "End date", "% likel.", "Copied to confirmed tab?"].forEach((h, idx) => {
            const colMap = [170, 171, 172, 173, 174, 202, 203, 204, 205, 206, 207, 208, 209, 210];
            headerRows[4][colMap[idx]] = h;
          });
          return {
            rowCount: 5,
            headerRows,
            extraCells: [],
          };
        })(),
      },
      { supabase, clientName }
    ),
    fetchAllPagedRows((from, to) =>
      supabase
        .from("pulse_outgoing_items")
        .select("sheet_row_num")
        .eq("client_id", clientId)
        .order("id", { ascending: true })
        .range(from, to)
    ),
    supabase
      .from("pulse_nb_to_find")
      .select("id")
      .eq("client_id", clientId)
      .maybeSingle(),
  ]);

  if (schedErr) throw new Error(`sync_schedules seed failed: ${schedErr.message}`);

  if (!existingNbSeedRes?.data?.id) {
    const { checkDirectCostsV2SchemaStatus } = await import("./directCostsV2SchemaStatus.js");
    const v10Schema = await checkDirectCostsV2SchemaStatus({ supabase }).catch(() => ({ nbToFindReady: false }));
    const contrPct = String(pNb.directContractorCostsPct || "0%").trim() || "0%";
    const ptPct = String(pNb.directPassthroughCostsPct || "0%").trim() || "0%";
    const nbSeedPayload = {
      client_id: clientId,
      client_name: clientName,
      use_targets: pNb.useTargets,
      use_budget_for_targets: pNb.useBudgetForTargets,
      direct_costs_pct: pNb.directCostsPct,
      ...(v10Schema?.nbToFindReady
        ? {
            direct_contractor_costs_pct: contrPct,
            direct_passthrough_costs_pct: ptPct,
          }
        : {
            field_notes: {
              _directContractorCostsPct: contrPct,
              _directPassthroughCostsPct: ptPct,
            },
          }),
      budget_rollups: {
        perFyListsEnabled: Boolean(pNb.perFyListsEnabled),
        targetsConfig: {
          defaultUseBudget: pNb.useBudgetForTargets === "Yes",
          useBudgetByFy: {},
          customTargetsByYm: {},
        },
      },
      updated_at: nowIso,
    };
    const { error: nbSeedErr } = await supabase.from("pulse_nb_to_find").upsert(
      nbSeedPayload,
      { onConflict: "client_id" }
    );
    if (nbSeedErr) throw new Error(`pulse_nb_to_find seed failed: ${nbSeedErr.message}`);
  }

  const existingRowNums = new Set((existingOutRes?.data || []).map((r) => Number(r.sheet_row_num)));
  const makingUpCosRatio = Number(pMain.makingUpCosPct || 0) || 0;
  const starterOutgoings = buildCanonicalStarterOutgoingItems({ clientId, clientName, nowIso })
    .filter((row) => !existingRowNums.has(Number(row.sheet_row_num)))
    .map((row) =>
      Number(row.sheet_row_num) === 112 && makingUpCosRatio > 0
        ? {
            ...row,
            name: String(makingUpCosRatio),
            raw_scalars: {
              ...(row.raw_scalars && typeof row.raw_scalars === "object" ? row.raw_scalars : {}),
              "0": makingUpCosRatio,
            },
          }
        : row
    );
  if (starterOutgoings.length > 0) {
    const { error: outErr } = await supabase.from("pulse_outgoing_items").insert(starterOutgoings);
    if (outErr) throw new Error(`pulse_outgoing_items seed failed: ${outErr.message}`);
  }

  // 3. Stamp pure-relational runtime metadata flags on clients row
  const { data: existingClientRow } = await supabase
    .from("clients")
    .select("metadata")
    .eq("id", clientId)
    .maybeSingle();
  const existingMetaObj =
    existingClientRow?.metadata && typeof existingClientRow.metadata === "object"
      ? existingClientRow.metadata
      : {};
  const nextAlertsExecMode = String(existingMetaObj.alerts_exec_mode || "relational_read").trim().toLowerCase() || "relational_read";
  const alertsSchema = await import("./pulseAlertsSchemaStatus.js")
    .then(({ checkPulseAlertsSchemaStatus }) => checkPulseAlertsSchemaStatus(supabase))
    .catch(() => null);
  const { error: flagStampErr } = await supabase
    .from("clients")
    .update({
      updated_at: nowIso,
      ...(alertsSchema?.clientsModeColReady ? { alerts_exec_mode: nextAlertsExecMode } : {}),
      metadata: {
        ...existingMetaObj,
        phase9_calc_mode: "pure_relational",
        grid_storage_retired: true,
        sheet_bridge_mode: hasPairedClientSheet ? "live" : "off",
        bridge_codec_mode: "direct_sql",
        stage1_read_mode: "pure_entity",
        stage2_write_mode: "pure_entity",
        stage3_automator_mode: "pure_entity",
        alerts_exec_mode: nextAlertsExecMode,
        ...(clientUrl ? { clientUrl } : {}),
        ...(masterUrl ? { masterUrl } : {}),
        ...(reconUrl ? { reconUrl } : {}),
      },
    })
    .eq("id", clientId);
  if (flagStampErr) {
    throw new Error(`Failed stamping pure-relational metadata flags for ${clientName}: ${flagStampErr.message}`);
  }

  invalidateTenantKeyInfoCache(clientName, clientId);
  _sheetContextCache.expiresAt = 0;
  invalidateMasterEngineCache(clientName, null, null, { invalidateSheetContext: true });

  // 4. Materialize statements, VAT, cashflow, Year 0, and NBtoFind purely in SQL from canonical skeletons
  await backfillPhase8Foundation({ clientName, dryRun: false }).catch((p8Err) =>
    console.warn(`[seedNewClientTemplatesToSupabase] Phase 8A foundation note for ${clientName}:`, p8Err?.message)
  );
  await recalculateClientPureRelational({ clientId, clientName, persist: true }).catch((calcErr) =>
    console.warn(`[seedNewClientTemplatesToSupabase] Pure-relational recalc note for ${clientName}:`, calcErr?.message)
  );

  // 5. Optional paired Client Google Sheet outbound initialization (Rule 17)
  if (hasPairedClientSheet && sheets) {
    try {
      const { pushSupabaseClientToSheet } = await import("./clientSheetBridgeService.js");
      await pushSupabaseClientToSheet(clientName);
    } catch (bridgeErr) {
      console.warn(`[seedNewClientTemplatesToSupabase] Paired Client Google Sheet initial sync note:`, bridgeErr?.message);
    }
  }

  _sheetContextCache.expiresAt = 0;
  invalidateMasterEngineCache(clientName, null, null, { invalidateSheetContext: true });
  return { success: true };
}

/**
 * Idempotently ensures a Supabase client carries all pure-relational + Phase 8/9 +
 * Stage 0-3 flags and Phase 8 foundation mappings without touching legacy blueprints.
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

  await runStep_("stamp_pure_relational_flags", async () => {
    const supabase = getSupabaseAdmin();
    const { data: row } = await supabase
      .from("clients")
      .select("id, metadata")
      .ilike("client_name", escapeIlikeExact_(cleanName))
      .maybeSingle();
    if (!row?.id) return { skipped: true };
    const nowIso = new Date().toISOString();
    const existingMeta = row.metadata && typeof row.metadata === "object" ? row.metadata : {};
    const nextAlertsExecMode = String(existingMeta.alerts_exec_mode || "relational_read").trim().toLowerCase() || "relational_read";
    const alertsSchema = await import("./pulseAlertsSchemaStatus.js")
      .then(({ checkPulseAlertsSchemaStatus }) => checkPulseAlertsSchemaStatus(supabase))
      .catch(() => null);
    const { error: stampErr } = await supabase
      .from("clients")
      .update({
        updated_at: nowIso,
        ...(alertsSchema?.clientsModeColReady ? { alerts_exec_mode: nextAlertsExecMode } : {}),
        metadata: {
          ...existingMeta,
          bridge_codec_mode: "direct_sql",
          stage1_read_mode: "pure_entity",
          stage2_write_mode: "pure_entity",
          stage3_automator_mode: "pure_entity",
          alerts_exec_mode: nextAlertsExecMode,
        },
      })
      .eq("id", row.id);
    if (stampErr) {
      throw new Error(`Failed stamping pure-relational flags for ${cleanName}: ${stampErr.message}`);
    }
    return { stamped: true };
  });

  await runStep_("phase8a_foundation", async () => {
    const { backfillPhase8Foundation } = await import("./phase8BridgeLayoutService.js");
    return backfillPhase8Foundation({ clientName: cleanName, dryRun: false });
  });

  await runStep_("phase9_pure_relational_recalc", async () => {
    const [{ loadTenantKeyInfo }, { recalculateClientPureRelational }] = await Promise.all([
      import("./tenantKeyInfoService.js"),
      import("./calcEngine/pureRelationalCalcEngine.js"),
    ]);
    const tki = await loadTenantKeyInfo(cleanName, { bypassCache: true });
    if (!tki?.fy_start_date) {
      return { skipped: true, reason: "tenant_key_info.fy_start_date not yet configured" };
    }
    return recalculateClientPureRelational({
      clientId: tki.client_id,
      clientName: cleanName,
      persist: true,
    });
  });

  _sheetContextCache.expiresAt = 0;
  invalidateMasterEngineCache(cleanName, null, null, { invalidateSheetContext: true });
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

  try {
    const sb = getSupabaseAdmin();
    if (sb) {
      const { data: tplCfg } = await sb
        .from("system_config")
        .select("value")
        .eq("key", "client_provisioning_templates")
        .maybeSingle();
      const dynamicTpl = cleanRaw(tplCfg?.value?.clientTemplateId || tplCfg?.value?.clientTemplateUrl || "");
      if (dynamicTpl) blockedTemplateIds.add(dynamicTpl);
    }
  } catch (_) {}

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
