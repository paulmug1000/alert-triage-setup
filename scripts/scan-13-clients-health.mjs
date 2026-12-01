/**
 * ============================================================================
 * STAGE 1 (R1) — 13-CLIENT 100% READ-ONLY HEALTH SCAN
 * ============================================================================
 * Compares live Google Sheets (via getPrimaryRawGoogleClients().rawSheets),
 * paginated Supabase relational tables / blueprints / bridge baselines / layout
 * maps, and Format v2 daily snapshots (`pulse-backups`) across all active
 * clients across 4 health dimensions:
 *   1. Row-alignment drift (Confirmed/Pipeline + Operating Inputs)
 *   2. Spreadsheet error cells (#REF!, #ERROR!, #NAME?, #VALUE!, #NUM!, #N/A, #DIV/0!)
 *   3. Wiped formula definitions & unhydrated/wiped formula values
 *   4. Relational blank-row bloat (>1,000 rows in pulse_jobs or other tables)
 *
 * Strictly 100% READ-ONLY. Never mutates Google Sheets, Supabase, or Storage.
 * Emits sanitized structural outputs (zero credentials, zero SA emails,
 * zero raw sheet IDs, zero client PII / financial amounts).
 *
 * Usage:
 *   cd c:\Code\pulse-ecosystem\pulse-management-system
 *   node --env-file=.env.local scripts/scan-13-clients-health.mjs
 *   node --env-file=.env.local scripts/scan-13-clients-health.mjs --client="Beyond the Blueprint"
 * ============================================================================
 */

import fs from "node:fs";
import path from "node:path";
import crypto from "node:crypto";
import { getSupabaseAdmin } from "../services/supabaseClient.js";
import {
  getPrimaryRawGoogleClients,
  getSheetsClient,
  withRetry,
  extractSheetIdFromUrl,
  colIndexToLetter,
} from "../services/sheetsClient.js";
import { unwrapSheetId } from "../services/sheetTokenService.js";
import {
  isVirtualSupabaseSheetId,
  expandClientTabFromStorage_,
} from "../services/masterEngineService.js";
import {
  PURE_FORMULA_DERIVED_TABS,
  PHASE5_OUTPUT_TABS,
} from "../services/relationalCalcService.js";
import {
  listClientSnapshots,
  getSnapshotPayloadById,
} from "../services/supabaseBackupService.js";
import { isClientRecordInSetupMode } from "../services/masterSyncEngine.js";
import {
  isActiveClientRow,
  isJobCostingStyle,
  getJobCostingRowFormulasMap,
  mapWithConcurrency,
} from "../utils/helpers.js";

const CLIENT_TARGET_TABS = [
  "Confirmed",
  "Pipeline",
  "Outgoings",
  "OutgNotes",
  "Salaries",
  "NBtoFind",
  "Budget",
  "Cash",
  "KeyInfo",
  "ErrorCheck",
  "Dashboard",
  "Performance",
  "Year0Data",
  "VAT",
  "Calcs",
  "ConfCalcs",
  "PipeCalcs",
  "Monthly",
  "GPbyPL",
  "InvoicesSent",
  "RevenueConf",
  "RevenuePipe",
  "CashIncomingConf",
  "CashIncomingPipe",
  "ContrPayments",
];

const MASTER_TARGET_TABS = [
  "KeyInfo",
  "InvComp",
  "DirComp",
  "CRMComp",
  "PLComp",
  "TimeComp",
  "Outgoings",
  "Year0Data",
  "RevComp",
  "MgmtRep",
];

const NON_STRIPPED_INPUT_TABS = new Set([
  "Confirmed",
  "Pipeline",
  "Salaries",
  "Outgoings",
  "OutgNotes",
  "Budget",
  "NBtoFind",
]);

const PHASE5_OUTPUT_SET = new Set(PHASE5_OUTPUT_TABS);

const DERIVED_CLIENT_TAB_SET = new Set([
  "ConfCalcs",
  "PipeCalcs",
  "Monthly",
  "Dashboard",
  "Performance",
  "Year0Data",
  "Cash",
  "VAT",
  "GPbyPL",
  "Calcs",
  "ErrorCheck",
  "InvoicesSent",
  "RevenueConf",
  "RevenuePipe",
  "CashIncomingConf",
  "CashIncomingPipe",
  "ContrPayments",
]);

const MASTER_COMP_TAB_SET = new Set([
  "KeyInfo",
  "InvComp",
  "DirComp",
  "CRMComp",
  "PLComp",
  "TimeComp",
  "Outgoings",
  "Year0Data",
  "RevComp",
]);

const OUTGOINGS_SUMMARY_ROWS0 = new Set([
  110, 114, 115, 119, 120, 121, 122, 224, 225, 232, 233, 234, 235, 236, 242, 303, 304,
]);

const OUTGOINGS_SUMMARY_COLS0 = [
  6, 7, 8, 9, 10, 11, 12, 13, 14, 15, 16, 17, 19,
  21, 22, 23, 24, 25, 26, 27, 28, 29, 30, 31, 32, 34,
  36, 37, 38, 39, 40, 41, 42, 43, 44, 45, 46, 47, 49,
];

const ERROR_TOKEN_RE = /^#(REF!|ERROR!|NAME\?|VALUE!|NUM!|N\/A|DIV\/0!)(?:\b|\s|\(|$)/i;
const FORMULA_REF_RE = /#REF!/i;
const CRITICAL_ERROR_TOKENS = new Set(["#REF!", "#ERROR!", "#NAME?", "#VALUE!", "#NUM!"]);

const CLIENT_CONCURRENCY = 2;
const CLIENT_STAGGER_MS = 350;
const MAX_SAMPLE_LOCATIONS = 25;

function printUsage() {
  console.log(
    [
      "Usage: node --env-file=.env.local scripts/scan-13-clients-health.mjs [options]",
      "",
      "Options:",
      "  --client=<name>   Scan only matching client (case-insensitive exact/substring)",
      "  --out-dir=<path>  Output directory (default: ../docs/reliability-audit-stage1)",
      "  --help            Show this help message",
    ].join("\n")
  );
}

function parseCliArgs(argv) {
  let clientFilter = "";
  let outDir = "";
  let help = false;
  for (let i = 2; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === "--help" || arg === "-h") {
      help = true;
    } else if (arg === "--client" && i + 1 < argv.length) {
      clientFilter = String(argv[++i] || "").trim();
    } else if (arg.startsWith("--client=")) {
      clientFilter = String(arg.slice("--client=".length)).trim();
    } else if (arg === "--out-dir" && i + 1 < argv.length) {
      outDir = String(argv[++i] || "").trim();
    } else if (arg.startsWith("--out-dir=")) {
      outDir = String(arg.slice("--out-dir=".length)).trim();
    }
  }
  const defaultOutDir = fs.existsSync(path.resolve(process.cwd(), "scripts"))
    ? path.resolve(process.cwd(), "../docs/reliability-audit-stage1")
    : path.resolve(process.cwd(), "docs/reliability-audit-stage1");
  return {
    help,
    clientFilter,
    outDir: outDir ? path.resolve(process.cwd(), outDir) : defaultOutDir,
  };
}

function isMissingTableError(err) {
  const code = String(err?.code || "");
  const msg = String(err?.message || err || "");
  return (
    code === "42P01" ||
    code === "PGRST205" ||
    /does not exist|schema cache|could not find the table/i.test(msg)
  );
}

function isMissingColumnError(err) {
  const code = String(err?.code || "");
  const msg = String(err?.message || err || "");
  return code === "42703" || /column .* does not exist/i.test(msg);
}

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function slugifyClientName(name) {
  return String(name || "")
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "");
}

function toA1(r0, c0) {
  return `${colIndexToLetter(c0 + 1)}${r0 + 1}`;
}

function isFormulaStr(v) {
  return typeof v === "string" && v.trim().startsWith("=");
}

function isNonEmptyCell(v) {
  return v !== undefined && v !== null && String(v).trim() !== "";
}

function normTextKey(v) {
  return String(v ?? "")
    .trim()
    .toLowerCase()
    .replace(/\s+/g, " ");
}

function normPairFromRow(row) {
  if (!Array.isArray(row)) return "";
  const c = normTextKey(row[0]);
  const j = normTextKey(row[1]);
  if (!c && !j) return "";
  return `${c}|${j}`;
}

function normPairFromJob(job) {
  const c = normTextKey(job?.customer_name);
  const j = normTextKey(job?.job_name);
  if (!c && !j) return "";
  return `${c}|${j}`;
}

function redactSheetId(rawId) {
  const s = String(rawId || "").trim();
  if (!s || isVirtualSupabaseSheetId(s) || s === "__INVALID_WS_TOKEN__") return null;
  if (s.length <= 4) return "...";
  return `...${s.slice(-4)}`;
}

function resolveClientSheetIds(clientRow) {
  const normKey = String(clientRow?.normalized_key || slugifyClientName(clientRow?.client_name) || "").trim();
  const cRaw = unwrapSheetId(extractSheetIdFromUrl(clientRow?.client_sheet_id) || clientRow?.client_sheet_id || "");
  const mRaw = unwrapSheetId(extractSheetIdFromUrl(clientRow?.master_sheet_id) || clientRow?.master_sheet_id || "");
  const rRaw = unwrapSheetId(extractSheetIdFromUrl(clientRow?.recon_sheet_id) || clientRow?.recon_sheet_id || "");

  const clientSheetId = cRaw || (clientRow?.client_mode === "supabase" && normKey ? `sb-client-${normKey}` : "");
  const masterSheetId = mRaw || (clientRow?.master_mode === "supabase" && normKey ? `sb-master-${normKey}` : "");
  const reconSheetId = rRaw || (clientRow?.master_mode === "supabase" && normKey ? `sb-recon-${normKey}` : "");

  return {
    clientSheetId,
    masterSheetId,
    reconSheetId,
    hasRealClientSheet: Boolean(
      clientSheetId && clientSheetId !== "__INVALID_WS_TOKEN__" && !isVirtualSupabaseSheetId(clientSheetId)
    ),
    hasRealMasterSheet: Boolean(
      masterSheetId && masterSheetId !== "__INVALID_WS_TOKEN__" && !isVirtualSupabaseSheetId(masterSheetId)
    ),
  };
}

async function fetchAllPaginated(sb, table, selectCols = "*", { orderCol = "id", optional = false } = {}) {
  const rows = [];
  const seenIds = new Set();
  for (let from = 0; ; from += 1000) {
    const { data, error } = await sb
      .from(table)
      .select(selectCols)
      .order(orderCol, { ascending: true })
      .range(from, from + 999);
    if (error) {
      if (optional && isMissingTableError(error)) {
        return { rows: [], missingTable: true };
      }
      throw new Error(`Paginated read failed on ${table}: ${error.message}`);
    }
    if (!Array.isArray(data) || data.length === 0) break;
    for (const row of data) {
      if (orderCol === "id" && row?.id) {
        if (seenIds.has(row.id)) continue;
        seenIds.add(row.id);
      }
      rows.push(row);
    }
    if (data.length < 1000) break;
  }
  return { rows, missingTable: false };
}

async function fetchPaginatedByClientId(
  sb,
  table,
  selectCols,
  clientId,
  { orderCol = "id", optional = false, nullCol = null } = {}
) {
  const rows = [];
  const seenIds = new Set();
  for (let from = 0; ; from += 1000) {
    let q = sb.from(table).select(selectCols).eq("client_id", clientId);
    if (nullCol) q = q.is(nullCol, null);
    q = q.order(orderCol, { ascending: true }).range(from, from + 999);
    const { data, error } = await q;
    if (error) {
      if (optional && (isMissingTableError(error) || isMissingColumnError(error))) {
        return { rows: [], missingTable: true, errorMessage: error.message };
      }
      throw new Error(`Paginated read failed on ${table} (${clientId}): ${error.message}`);
    }
    if (!Array.isArray(data) || data.length === 0) break;
    for (const row of data) {
      if (orderCol === "id" && row?.id) {
        if (seenIds.has(row.id)) continue;
        seenIds.add(row.id);
      }
      rows.push(row);
    }
    if (data.length < 1000) break;
  }
  return { rows, missingTable: false, errorMessage: null };
}

async function fetchSingleByClientId(sb, table, selectCols, clientId, { optional = true } = {}) {
  const { data, error } = await sb.from(table).select(selectCols).eq("client_id", clientId).maybeSingle();
  if (error) {
    if (optional && (isMissingTableError(error) || isMissingColumnError(error))) {
      return { row: null, missingTable: true, errorMessage: error.message };
    }
    throw new Error(`Single-row read failed on ${table} (${clientId}): ${error.message}`);
  }
  return { row: data || null, missingTable: false, errorMessage: null };
}

function expandBlueprintRowSafe(bp) {
  if (!bp || typeof bp !== "object") return null;
  const tabName = String(bp.tab_name || "").trim();
  const clone = {
    row_count: bp.row_count,
    col_count: bp.col_count,
    values_grid: Array.isArray(bp.base_values_grid) ? bp.base_values_grid : [],
    formulas_grid: bp.formulas_blueprint ?? null,
    notes_grid: bp.notes_meta && typeof bp.notes_meta === "object" ? { ...bp.notes_meta } : {},
  };
  const derivedStripped = Boolean(bp.notes_meta?.__derived_values_stripped);
  const expanded = expandClientTabFromStorage_(clone, tabName, { valuesOnly: false });
  return {
    tabName,
    blueprintFormatVersion: Number(bp.blueprint_format_version || 1),
    rowCount: Number(bp.row_count || 0),
    colCount: Number(bp.col_count || 0),
    derivedStripped,
    valuesGrid: Array.isArray(expanded?.values_grid) ? expanded.values_grid : [],
    formulasGrid: Array.isArray(expanded?.formulas_grid) ? expanded.formulas_grid : [],
    notesGrid: expanded?.notes_grid || {},
  };
}

function buildLiveReadExecutor(rawSheets, fallbackSheetsClient) {
  let usedPoolFallback = false;

  const execRead = async (kind, params) => {
    try {
      const res = await withRetry(async () => {
        if (kind === "spreadsheets.get") {
          return rawSheets.spreadsheets.get(params);
        }
        return rawSheets.spreadsheets.values.batchGet(params);
      }, 5);
      return { res, accessMethod: usedPoolFallback ? "poolBypassFallback" : "rawPrimary" };
    } catch (err) {
      const code = Number(err?.code || err?.status || err?.response?.status || 0);
      const msg = String(err?.message || "");
      const isPermOrQuota =
        code === 403 ||
        code === 429 ||
        /permission|forbidden|quota|rateLimitExceeded|RESOURCE_EXHAUSTED/i.test(msg);
      if (isPermOrQuota && fallbackSheetsClient) {
        usedPoolFallback = true;
        const bypassParams = { ...params, _bypassSupabaseVirtualSheet: true };
        const res = await withRetry(async () => {
          if (kind === "spreadsheets.get") {
            return fallbackSheetsClient.spreadsheets.get(bypassParams);
          }
          return fallbackSheetsClient.spreadsheets.values.batchGet(bypassParams);
        }, 5);
        return { res, accessMethod: "poolBypassFallback" };
      }
      throw err;
    }
  };

  return { execRead, getUsedPoolFallback: () => usedPoolFallback };
}

function findLastPopulatedRowInProbe(rows, { minIdx = 0 } = {}) {
  if (!Array.isArray(rows)) return 0;
  for (let i = rows.length - 1; i >= minIdx; i--) {
    const r = rows[i];
    if (!Array.isArray(r)) continue;
    for (let c = 0; c < r.length; c++) {
      if (isNonEmptyCell(r[c])) return i + 1;
    }
  }
  return 0;
}

async function fetchLiveWorkbook(
  { rawSheets, fallbackSheetsClient, rawDrive },
  spreadsheetId,
  { role = "client", targetTabs = [], minRowHorizonByTab = {} } = {}
) {
  const { execRead, getUsedPoolFallback } = buildLiveReadExecutor(rawSheets, fallbackSheetsClient);

  let metaResp;
  try {
    ({ res: metaResp } = await execRead("spreadsheets.get", {
      spreadsheetId,
      fields: "sheets(properties(sheetId,title,gridProperties(rowCount,columnCount)))",
    }));
  } catch (err) {
    return {
      accessible: false,
      error: `${err?.code || err?.status || "ERR"}: ${String(err?.message || "Failed to read workbook").slice(0, 140)}`,
      accessMethod: getUsedPoolFallback() ? "poolBypassFallback" : "rawPrimary",
      sheetPropsByTitle: {},
      tabs: {},
      driveVersion: "",
    };
  }

  const sheetPropsByTitle = Object.create(null);
  for (const s of metaResp?.data?.sheets || []) {
    const title = s?.properties?.title;
    if (!title) continue;
    sheetPropsByTitle[title] = {
      sheetId: s.properties.sheetId,
      rowCount: Number(s.properties?.gridProperties?.rowCount || 1000),
      columnCount: Number(s.properties?.gridProperties?.columnCount || 120),
    };
  }

  let driveVersion = "";
  if (role === "client" && rawDrive) {
    try {
      const dResp = await withRetry(
        () =>
          rawDrive.files.get({
            fileId: spreadsheetId,
            fields: "version,modifiedTime",
            supportsAllDrives: true,
          }),
        3
      );
      if (dResp?.data?.version !== undefined && dResp?.data?.version !== null) {
        driveVersion = String(dResp.data.version);
      }
    } catch {
      driveVersion = "";
    }
  }

  const existingTabs = targetTabs.filter((t) => Boolean(sheetPropsByTitle[t]));
  const boundedLimitByTab = Object.create(null);

  if (role === "client") {
    const probeConfigs = [];
    for (const t of ["Confirmed", "Pipeline"]) {
      if (!sheetPropsByTitle[t]) continue;
      const rc = sheetPropsByTitle[t].rowCount;
      const headCap = Math.min(rc, t === "Confirmed" ? 5000 : 1500);
      probeConfigs.push({ tab: t, kind: "main", startRow1: 1, range: `'${t}'!A1:C${headCap}` });
      probeConfigs.push({ tab: t, kind: "slot", startRow1: 1, range: `'${t}'!AP1:AQ${headCap}` });
      if (t === "Confirmed") {
        probeConfigs.push({ tab: t, kind: "slot", startRow1: 1, range: `'${t}'!BX1:BY${headCap}` });
      }
      if (rc > headCap) {
        const tailStart = Math.max(headCap + 1, rc - 250);
        probeConfigs.push({ tab: t, kind: "tail", startRow1: tailStart, range: `'${t}'!A${tailStart}:C${rc}` });
      }
    }

    const probedLastByTab = Object.create(null);
    const tailPopulatedByTab = Object.create(null);
    if (probeConfigs.length > 0) {
      try {
        const { res: probeResp } = await execRead("values.batchGet", {
          spreadsheetId,
          ranges: probeConfigs.map((p) => p.range),
          valueRenderOption: "FORMATTED_VALUE",
        });
        const mainValsByTab = Object.create(null);
        probeConfigs.forEach((cfg, idx) => {
          const vals = probeResp?.data?.valueRanges?.[idx]?.values || [];
          if (cfg.kind === "main") mainValsByTab[cfg.tab] = vals;
        });
        probeConfigs.forEach((cfg, idx) => {
          const vals = probeResp?.data?.valueRanges?.[idx]?.values || [];
          if (cfg.kind === "tail") {
            const tailLastRel = findLastPopulatedRowInProbe(vals);
            if (tailLastRel > 0) {
              const absRow = cfg.startRow1 + tailLastRel - 1;
              tailPopulatedByTab[cfg.tab] = absRow;
              probedLastByTab[cfg.tab] = Math.max(probedLastByTab[cfg.tab] || 0, absRow);
            }
            return;
          }
          const mainVals = mainValsByTab[cfg.tab] || [];
          for (let i = vals.length - 1; i >= 0; i--) {
            const r = vals[i];
            if (!r || (!isNonEmptyCell(r[0]) && !isNonEmptyCell(r[1]) && !isNonEmptyCell(r[2]))) continue;
            const mRow = mainVals[i] || [];
            if (i >= 350 && !isNonEmptyCell(mRow[0]) && !isNonEmptyCell(mRow[1]) && !isNonEmptyCell(mRow[2])) continue;
            probedLastByTab[cfg.tab] = Math.max(probedLastByTab[cfg.tab] || 0, i + 1);
            break;
          }
        });
      } catch {
        // Fallback to floor + DB horizon if probe fails
      }
    }

    for (const t of ["Confirmed", "Pipeline"]) {
      if (!sheetPropsByTitle[t]) continue;
      const rc = sheetPropsByTitle[t].rowCount;
      const floor = t === "Confirmed" ? 340 : 150;
      const dbHorizon = Number(minRowHorizonByTab?.[t] || 0);
      const tailHorizon = Number(tailPopulatedByTab[t] || 0);
      const bounded = Math.min(rc, Math.max(probedLastByTab[t] || 0, dbHorizon, tailHorizon, floor) + 30);
      boundedLimitByTab[t] = bounded;
    }
  }

  const fetchRangeByTab = Object.create(null);
  for (const t of existingTabs) {
    const props = sheetPropsByTitle[t];
    if (role === "client" && (t === "Confirmed" || t === "Pipeline")) {
      fetchRangeByTab[t] = `'${t}'!A1:DF${boundedLimitByTab[t]}`;
    } else if (role === "client" && t === "OutgNotes" && props.rowCount > 1005) {
      fetchRangeByTab[t] = `'OutgNotes'!A1:HG1005`;
    } else if (role === "master" && t === "MgmtRep") {
      fetchRangeByTab[t] = `'MgmtRep'!A1:FJ${Math.min(props.rowCount, 120)}`;
    } else if (role === "master" && (t === "InvComp" || t === "DirComp" || t === "CRMComp") && props.rowCount > 3500) {
      fetchRangeByTab[t] = `'${t}'!A1:FB3500`;
    } else {
      fetchRangeByTab[t] = `'${t}'`;
    }
  }

  const tabsOut = Object.create(null);
  const chunkSize = 8;
  for (let i = 0; i < existingTabs.length; i += chunkSize) {
    const batch = existingTabs.slice(i, i + chunkSize);
    const ranges = batch.map((t) => fetchRangeByTab[t]);
    const [{ res: valResp }, { res: formResp }] = await Promise.all([
      execRead("values.batchGet", {
        spreadsheetId,
        ranges,
        valueRenderOption: "FORMATTED_VALUE",
      }),
      execRead("values.batchGet", {
        spreadsheetId,
        ranges,
        valueRenderOption: "FORMULA",
      }),
    ]);

    for (let j = 0; j < batch.length; j++) {
      const t = batch[j];
      tabsOut[t] = {
        gridRows: sheetPropsByTitle[t].rowCount,
        gridCols: sheetPropsByTitle[t].columnCount,
        scannedRowLimit: boundedLimitByTab[t] || null,
        formattedValues: valResp?.data?.valueRanges?.[j]?.values || [],
        formulas: formResp?.data?.valueRanges?.[j]?.values || [],
      };
    }
  }

  return {
    accessible: true,
    error: null,
    accessMethod: getUsedPoolFallback() ? "poolBypassFallback" : "rawPrimary",
    sheetPropsByTitle,
    tabs: tabsOut,
    driveVersion,
  };
}

function classifyPulseJobsBloat(
  jobs,
  { invoiceJobIds, expenseJobIds, retainerPeriodJobIds, noteJobIds }
) {
  let confirmedRows = 0;
  let pipelineRows = 0;
  let blankRowsTotal = 0;
  let blankRowsConfirmed = 0;
  let blankRowsPipeline = 0;
  let maxSheetRowNumConfirmed = 0;
  let maxSheetRowNumPipeline = 0;
  const seenCoords = new Set();
  let duplicateCoordCount = 0;

  const nonBlankJobs = [];
  for (const j of jobs || []) {
    const tabType = String(j?.tab_type || "confirmed").toLowerCase() === "pipeline" ? "pipeline" : "confirmed";
    const rowNum = Number(j?.sheet_row_num || 0);
    if (tabType === "confirmed") {
      confirmedRows++;
      if (rowNum > maxSheetRowNumConfirmed) maxSheetRowNumConfirmed = rowNum;
    } else {
      pipelineRows++;
      if (rowNum > maxSheetRowNumPipeline) maxSheetRowNumPipeline = rowNum;
    }
    if (rowNum >= 2) {
      const coordKey = `${tabType}:${rowNum}`;
      if (seenCoords.has(coordKey)) duplicateCoordCount++;
      else seenCoords.add(coordKey);
    }

    const isBlank =
      !String(j?.customer_name || "").trim() &&
      !String(j?.job_name || "").trim() &&
      !String(j?.project_code || "").trim() &&
      Number(j?.revenue || 0) === 0 &&
      Number(j?.direct_costs || 0) === 0 &&
      Number(j?.recharged_expenses || 0) === 0 &&
      (j?.jc_job_revenue === null || j?.jc_job_revenue === undefined) &&
      !String(j?.start_date || "").trim() &&
      !String(j?.end_date || "").trim() &&
      !String(j?.date_confirmed || "").trim() &&
      !invoiceJobIds.has(j.id) &&
      !expenseJobIds.has(j.id) &&
      !retainerPeriodJobIds.has(j.id) &&
      !noteJobIds.has(j.id);

    if (isBlank) {
      blankRowsTotal++;
      if (tabType === "confirmed") blankRowsConfirmed++;
      else blankRowsPipeline++;
    } else {
      nonBlankJobs.push(j);
    }
  }

  return {
    totalRows: (jobs || []).length,
    confirmedRows,
    pipelineRows,
    nonBlankRowsTotal: nonBlankJobs.length,
    blankRowsTotal,
    blankRowsConfirmed,
    blankRowsPipeline,
    duplicateCoordCount,
    maxSheetRowNumConfirmed,
    maxSheetRowNumPipeline,
    exceeds1000Rows: (jobs || []).length > 1000,
    nonBlankJobs,
  };
}

function analyzeJobTabDrift(
  tabName,
  liveTab,
  dbAllJobs,
  dbNonBlankJobs,
  snapshotJobs,
  baselineValues,
  layoutMapJobRows
) {
  const tabType = tabName === "Pipeline" ? "pipeline" : "confirmed";
  const allDbTabJobs = (dbAllJobs || []).filter(
    (j) => String(j.tab_type || "confirmed").toLowerCase() === tabType
  );
  const dbJobs = (dbNonBlankJobs || []).filter(
    (j) => String(j.tab_type || "confirmed").toLowerCase() === tabType
  );
  const snapNonBlankJobs = (snapshotJobs || []).filter((j) => {
    const tt = String(j?.tab_type || "confirmed").toLowerCase() === "pipeline" ? "pipeline" : "confirmed";
    if (tt !== tabType) return false;
    return Boolean(
      String(j?.customer_name || "").trim() ||
        String(j?.job_name || "").trim() ||
        String(j?.project_code || "").trim() ||
        Number(j?.revenue || 0) !== 0 ||
        Number(j?.direct_costs || 0) !== 0 ||
        Number(j?.recharged_expenses || 0) !== 0 ||
        j?.jc_job_revenue != null
    );
  });

  const liveVals = liveTab?.formattedValues || [];
  const liveRowByNum = new Map();
  const liveKeyToRows = new Map();
  let liveActiveRows = 0;

  for (let r0 = 1; r0 < liveVals.length; r0++) {
    const row = liveVals[r0] || [];
    const pair = normPairFromRow(row);
    if (pair) {
      liveActiveRows++;
      liveRowByNum.set(r0 + 1, pair);
      if (!liveKeyToRows.has(pair)) liveKeyToRows.set(pair, []);
      liveKeyToRows.get(pair).push(r0 + 1);
    }
  }

  const dbByRowNum = new Map();
  const dbChildSpans = [];
  for (const j of dbJobs) {
    const r1 = Number(j.sheet_row_num || 0);
    if (r1 >= 2) {
      dbByRowNum.set(r1, j);
      const childCnt = Math.max(0, Number(j.sheet_child_row_count || 0));
      if (childCnt > 0) dbChildSpans.push([r1, r1 + childCnt]);
    }
  }

  const isWithinDbChildSpan = (row1) => {
    for (const [s, e] of dbChildSpans) {
      if (row1 > s && row1 <= e) return true;
    }
    return false;
  };

  let shiftedRowCount = 0;
  let missingInSheetCount = 0;
  const offsetCounts = new Map();

  if (liveTab) {
    for (const j of dbJobs) {
      const pair = normPairFromJob(j);
      if (!pair) continue;
      const r1 = Number(j.sheet_row_num || 0);
      if (r1 < 2) {
        missingInSheetCount++;
        continue;
      }
      const livePairAtRow = liveRowByNum.get(r1) || "";
      if (livePairAtRow === pair) continue;

      let matchedOffset = null;
      for (const d of [-5, -4, -3, -2, -1, 1, 2, 3, 4, 5]) {
        if (liveRowByNum.get(r1 + d) === pair) {
          matchedOffset = d;
          break;
        }
      }
      if (matchedOffset !== null) {
        shiftedRowCount++;
        offsetCounts.set(matchedOffset, (offsetCounts.get(matchedOffset) || 0) + 1);
        continue;
      }

      const anywhereRows = liveKeyToRows.get(pair) || [];
      if (anywhereRows.length > 0) {
        const nearest = anywhereRows.reduce((best, cand) =>
          Math.abs(cand - r1) < Math.abs(best - r1) ? cand : best
        );
        const largeDiff = nearest - r1;
        shiftedRowCount++;
        offsetCounts.set(largeDiff, (offsetCounts.get(largeDiff) || 0) + 1);
      } else {
        missingInSheetCount++;
      }
    }
  }

  let missingInDbCount = 0;
  let orphanChildRowsCount = 0;
  if (liveTab) {
    const invEnd = tabName === "Confirmed" ? 61 : 59;
    for (let r0 = 1; r0 < liveVals.length; r0++) {
      const row = liveVals[r0] || [];
      const row1 = r0 + 1;
      const pair = normPairFromRow(row);
      if (pair) {
        if (isWithinDbChildSpan(row1)) continue;
        const dbAtRow = dbByRowNum.get(row1);
        if (dbAtRow && normPairFromJob(dbAtRow) === pair) continue;
        // Check if this live row matches a DB job that shifted or is missing
        const dbMatchAnywhere = dbJobs.some((j) => normPairFromJob(j) === pair);
        if (!dbMatchAnywhere) missingInDbCount++;
      } else {
        // Unnamed row: check if it has invoice/expense slot data outside any DB job's child span
        let hasSlot = false;
        for (let c = 41; c <= invEnd; c++) {
          if (isNonEmptyCell(row[c])) {
            hasSlot = true;
            break;
          }
        }
        if (!hasSlot) {
          for (let c = 75; c <= 95; c++) {
            if (isNonEmptyCell(row[c])) {
              hasSlot = true;
              break;
            }
          }
        }
        if (hasSlot && !dbByRowNum.has(row1) && !isWithinDbChildSpan(row1)) {
          orphanChildRowsCount++;
        }
      }
    }
  }

  let dominantOffset = null;
  let bestOffCount = 0;
  for (const [d, cnt] of offsetCounts.entries()) {
    if (cnt > bestOffCount) {
      bestOffCount = cnt;
      dominantOffset = d;
    }
  }

  let baselineMismatchRows = 0;
  if (liveTab && Array.isArray(baselineValues) && baselineValues.length > 0) {
    const maxR = Math.max(liveVals.length, baselineValues.length);
    for (let r0 = 1; r0 < maxR; r0++) {
      const pLive = normPairFromRow(liveVals[r0]);
      const pBase = normPairFromRow(baselineValues[r0]);
      if (pLive !== pBase) baselineMismatchRows++;
    }
  }

  let layoutMapMismatchCount = 0;
  if (Array.isArray(layoutMapJobRows) && layoutMapJobRows.length > 0) {
    const dbById = new Map(allDbTabJobs.map((j) => [j.id, j]));
    for (const lm of layoutMapJobRows) {
      const dbJob = dbById.get(lm.entity_id);
      if (!dbJob || Number(dbJob.sheet_row_num || 0) !== Number(lm.sheet_row_num || 0)) {
        layoutMapMismatchCount++;
      }
    }
  }

  let snapshotRowDriftCount = 0;
  if (snapNonBlankJobs.length > 0) {
    const snapByRow = new Map();
    for (const sj of snapNonBlankJobs) {
      const r1 = Number(sj.sheet_row_num || 0);
      if (r1 >= 2) snapByRow.set(r1, normPairFromJob(sj));
    }
    for (const j of dbJobs) {
      const r1 = Number(j.sheet_row_num || 0);
      if (r1 >= 2 && snapByRow.has(r1) && snapByRow.get(r1) !== normPairFromJob(j)) {
        snapshotRowDriftCount++;
      }
    }
  }

  return {
    liveActiveRows,
    dbJobsCount: dbJobs.length,
    snapshotJobsCount: snapNonBlankJobs.length,
    shiftedRowCount,
    dominantOffset,
    missingInDbCount,
    missingInSheetCount,
    orphanChildRowsCount,
    baselineMismatchRows,
    layoutMapMismatchCount,
    snapshotRowDriftCount,
  };
}

function analyzeInputTabAlignment(liveClientTabs, { employees, outgoingItems, budgetItems }) {
  let salariesMismatchRows = 0;
  const salLive = liveClientTabs?.Salaries?.formattedValues || [];
  if (salLive.length > 0) {
    for (const emp of employees || []) {
      const r1 = Number(emp.sheet_row_num || 0);
      if (r1 < 4 || r1 > 53) continue;
      const liveName = normTextKey(salLive[r1 - 1]?.[0]);
      const dbName = normTextKey(emp.employee_name);
      if (dbName && liveName !== dbName) salariesMismatchRows++;
    }
  }

  let outgoingsMismatchRows = 0;
  const outLive = liveClientTabs?.Outgoings?.formattedValues || [];
  if (outLive.length > 0) {
    for (const item of outgoingItems || []) {
      if (item.is_system_row) continue;
      const r1 = Number(item.sheet_row_num || 0);
      if (r1 < 13 || r1 > 224) continue;
      const liveName = normTextKey(outLive[r1 - 1]?.[0]);
      const dbName = normTextKey(item.name);
      if (dbName && liveName !== dbName) outgoingsMismatchRows++;
    }
  }

  let budgetMismatchRows = 0;
  const budLive = liveClientTabs?.Budget?.formattedValues || [];
  if (budLive.length > 0) {
    for (const item of budgetItems || []) {
      const r1 = Number(item.sheet_row_num || 0);
      if (r1 < 5 || r1 > 251) continue;
      const liveName = normTextKey(budLive[r1 - 1]?.[0]);
      const dbName = normTextKey(item.name);
      if (dbName && liveName !== dbName) budgetMismatchRows++;
    }
  }

  return { salariesMismatchRows, outgoingsMismatchRows, budgetMismatchRows };
}

function createErrorTracker() {
  const byToken = {
    "#REF!": 0,
    "#ERROR!": 0,
    "#NAME?": 0,
    "#VALUE!": 0,
    "#NUM!": 0,
    "#N/A": 0,
    "#DIV/0!": 0,
  };
  const bySource = {
    liveClientSheet: 0,
    liveMasterSheet: 0,
    blueprints: 0,
    relationalTables: 0,
    snapshot: 0,
  };
  const sampleLocations = [];
  const seenKeys = new Set();
  let criticalCount = 0;
  let warningCount = 0;

  const record = (source, tab, a1, rawToken) => {
    const tokenUpper = String(rawToken || "").toUpperCase();
    const canonical =
      tokenUpper === "#N/A"
        ? "#N/A"
        : tokenUpper === "#DIV/0!"
          ? "#DIV/0!"
          : tokenUpper;
    if (!(canonical in byToken)) return;
    const dedup = `${source}|${tab}|${a1}|${canonical}`;
    if (seenKeys.has(dedup)) return;
    seenKeys.add(dedup);

    const severity = CRITICAL_ERROR_TOKENS.has(canonical) ? "critical" : "warning";
    if (severity === "critical") criticalCount++;
    else warningCount++;
    byToken[canonical]++;
    bySource[source] = (bySource[source] || 0) + 1;

    if (sampleLocations.length < MAX_SAMPLE_LOCATIONS) {
      sampleLocations.push({ source, tab, a1, token: canonical, severity });
    }
  };

  const scanGrid = (source, tab, valuesGrid, formulasGrid = null) => {
    if (Array.isArray(valuesGrid)) {
      for (let r0 = 0; r0 < valuesGrid.length; r0++) {
        const row = valuesGrid[r0];
        if (!Array.isArray(row)) continue;
        for (let c0 = 0; c0 < row.length; c0++) {
          const val = row[c0];
          if (typeof val !== "string" || !val.startsWith("#")) continue;
          const m = val.trim().match(ERROR_TOKEN_RE);
          if (m) record(source, tab, toA1(r0, c0), `#${m[1]}`);
        }
      }
    }
    if (Array.isArray(formulasGrid)) {
      for (let r0 = 0; r0 < formulasGrid.length; r0++) {
        const row = formulasGrid[r0];
        if (!Array.isArray(row)) continue;
        for (let c0 = 0; c0 < row.length; c0++) {
          const cell = row[c0];
          if (typeof cell !== "string") continue;
          const trimmed = cell.trim();
          if (trimmed.startsWith("=")) {
            if (FORMULA_REF_RE.test(trimmed)) {
              record(source, tab, toA1(r0, c0), "#REF!");
            }
          } else if (trimmed.startsWith("#")) {
            const m = trimmed.match(ERROR_TOKEN_RE);
            if (m) record(source, tab, toA1(r0, c0), `#${m[1]}`);
          }
        }
      }
    }
  };

  const scanJsonValue = (source, tab, label, val) => {
    if (val === null || val === undefined) return;
    if (typeof val === "string") {
      const s = val.trim();
      if (s.startsWith("#")) {
        const m = s.match(ERROR_TOKEN_RE);
        if (m) record(source, tab, label, `#${m[1]}`);
      } else if (s.startsWith("=") && FORMULA_REF_RE.test(s)) {
        record(source, tab, label, "#REF!");
      }
      return;
    }
    if (Array.isArray(val)) {
      for (let i = 0; i < val.length; i++) {
        scanJsonValue(source, tab, `${label}[${i}]`, val[i]);
      }
      return;
    }
    if (typeof val === "object") {
      for (const [k, v] of Object.entries(val)) {
        scanJsonValue(source, tab, `${label}.${k}`, v);
      }
    }
  };

  return {
    record,
    scanGrid,
    scanJsonValue,
    toSummary(errorCheckB3B4) {
      return {
        criticalCount,
        warningCount,
        byToken,
        bySource,
        errorCheckB3B4,
        sampleLocations,
      };
    },
  };
}

function classifyWipeZone(tabName, r0, c0) {
  if ((tabName === "Confirmed" || tabName === "Pipeline") && c0 === 41) return "confirmedColAp";
  if ((tabName === "Confirmed" || tabName === "Pipeline") && [10, 12, 13, 14, 20, 24, 32, 33, 37, 38, 40].includes(c0)) {
    return "jobCostingCols";
  }
  if (tabName === "Outgoings" && OUTGOINGS_SUMMARY_ROWS0.has(r0)) return "outgoingsSummary";
  if (tabName === "OutgNotes" && c0 >= 85) return "outgNotesParserChHg";
  if (tabName === "Salaries" && (r0 >= 54 && r0 <= 76 || r0 >= 153 && r0 <= 207 || r0 >= 303 && r0 <= 361)) {
    return "salariesSpill";
  }
  if (DERIVED_CLIENT_TAB_SET.has(tabName)) return "derivedClientTabs";
  return "other";
}

function isIntentionalBlankFormula(formulaStr) {
  const f = String(formulaStr || "").trim();
  if (/^=\s*(?:if|iferror|ifs|arrayformula)\s*\(/i.test(f)) return true;
  // Single-cell pass-through reference (e.g. =B23 or =Performance!S26) evaluates to "" when source is blank
  if (/^=\s*(?:(?:'[^']+'|[A-Za-z0-9_]+)!)?\$?[A-Z]{1,3}\$?\d+\s*$/i.test(f)) return true;
  return false;
}

function analyzeWipedFormulas({
  clientTabsLive,
  masterTabsLive,
  dbBlueprintsByTab,
  snapBlueprintsByTab,
  dbJobs,
  financialConfigRow,
  phase5Counts,
  modes,
}) {
  let liveDefinitionWipes = 0;
  let liveValueWipes = 0;
  let blueprintVsSnapshotWipes = 0;
  let unhydratedDerivedTabsCount = 0;

  const byZone = {
    confirmedColAp: 0,
    jobCostingCols: 0,
    outgoingsSummary: 0,
    outgNotesParserChHg: 0,
    salariesSpill: 0,
    derivedClientTabs: 0,
    masterCompTabs: 0,
  };
  const sampleLocations = [];
  const seenWipeKeys = new Set();

  const addWipe = (kind, tab, a1, zone) => {
    const key = `${kind}|${tab}|${a1}`;
    if (seenWipeKeys.has(key)) return false;
    seenWipeKeys.add(key);
    if (zone in byZone) byZone[zone]++;
    if (sampleLocations.length < MAX_SAMPLE_LOCATIONS) {
      sampleLocations.push({ tab, a1, zone, kind });
    }
    return true;
  };

  // Detect JobCosting style & external links
  const confHeaders = clientTabsLive?.Confirmed?.formattedValues?.[0] || dbBlueprintsByTab?.Confirmed?.valuesGrid?.[0] || [];
  const keyInfoLive = clientTabsLive?.KeyInfo?.formattedValues || dbBlueprintsByTab?.KeyInfo?.valuesGrid || [];
  const keyInfoD11 = keyInfoLive?.[10]?.[3] ?? financialConfigRow?.client_key_info_grid?.[10]?.[3] ?? "";
  const isJobCosting = isJobCostingStyle({ headers: confHeaders, keyInfoD11 });

  const externalLinksByTab = { Confirmed: new Set(), Pipeline: new Set() };
  const activeRowsByTab = { Confirmed: new Set(), Pipeline: new Set() };
  const activeParentRowsByTab = { Confirmed: new Set(), Pipeline: new Set() };
  const fixedRetainerJobsByTab = { Confirmed: [], Pipeline: [] };

  for (const j of dbJobs || []) {
    const tab = String(j.tab_type || "confirmed").toLowerCase() === "pipeline" ? "Pipeline" : "Confirmed";
    const r1 = Number(j.sheet_row_num || 0);
    const hasContent =
      Boolean(String(j.customer_name || "").trim()) ||
      Boolean(String(j.job_name || "").trim()) ||
      Number(j.revenue || 0) !== 0;
    if (r1 >= 2 && hasContent) {
      const r0 = r1 - 1;
      activeParentRowsByTab[tab].add(r0);
      const childCnt = Math.max(0, Number(j.sheet_child_row_count || 0));
      for (let off = 0; off <= childCnt; off++) activeRowsByTab[tab].add(r0 + off);
      const links = j?.extra_fields?._externalLinks;
      if (links?.revenue?.spreadsheetId) externalLinksByTab[tab].add(`${r0}:32`);
      if (links?.directCosts?.spreadsheetId) externalLinksByTab[tab].add(`${r0}:33`);
      if (j.retainer_series_id && Number(j.revenue || 0) > 0) {
        fixedRetainerJobsByTab[tab].push(j);
      }
    }
  }

  // Also mark live populated Confirmed/Pipeline rows as active
  for (const tab of ["Confirmed", "Pipeline"]) {
    const vals = clientTabsLive?.[tab]?.formattedValues || [];
    for (let r0 = 1; r0 < vals.length; r0++) {
      if (isNonEmptyCell(vals[r0]?.[0]) || isNonEmptyCell(vals[r0]?.[1])) {
        activeRowsByTab[tab].add(r0);
      }
    }
  }

  // Rule 1A: Live Client Sheet FORMULA vs Expanded DB Blueprint (or Snapshot Blueprint)
  for (const [tabName, liveTab] of Object.entries(clientTabsLive || {})) {
    const refBp = dbBlueprintsByTab?.[tabName] || snapBlueprintsByTab?.[tabName] || null;
    const liveForms = liveTab.formulas || [];
    const liveVals = liveTab.formattedValues || [];

    if (tabName === "ConfCalcs" || tabName === "PipeCalcs") {
      const refA1 = refBp?.formulasGrid?.[0]?.[0];
      const liveA1 = liveForms?.[0]?.[0];
      if (isFormulaStr(refA1) && !isFormulaStr(liveA1)) {
        if (addWipe("definition_wiped", tabName, "A1", "derivedClientTabs")) liveDefinitionWipes++;
      }
      const hasJobs = activeRowsByTab[tabName === "ConfCalcs" ? "Confirmed" : "Pipeline"].size > 0;
      if (hasJobs && isFormulaStr(liveA1) && !isNonEmptyCell(liveVals?.[0]?.[0])) {
        if (addWipe("value_wiped", tabName, "A1", "derivedClientTabs")) liveValueWipes++;
      }
      continue;
    }

    if (refBp) {
      const bpForms = refBp.formulasGrid || [];
      const rowCap =
        tabName === "Confirmed" || tabName === "Pipeline"
          ? Math.min(liveForms.length, bpForms.length, liveTab.scannedRowLimit || bpForms.length)
          : Math.min(liveForms.length, bpForms.length);

      for (let r0 = 0; r0 < rowCap; r0++) {
        if ((tabName === "Confirmed" || tabName === "Pipeline") && r0 >= 1 && !activeRowsByTab[tabName].has(r0)) {
          continue;
        }
        const bpRow = bpForms[r0];
        if (!Array.isArray(bpRow)) continue;
        const liveRow = liveForms[r0] || [];
        for (let c0 = 0; c0 < bpRow.length; c0++) {
          const bf = bpRow[c0];
          if (!isFormulaStr(bf)) continue;
          if ((tabName === "Confirmed" || tabName === "Pipeline") && isJobCosting && c0 === 10) continue;
          if ((tabName === "Confirmed" || tabName === "Pipeline") && externalLinksByTab[tabName].has(`${r0}:${c0}`)) {
            continue;
          }
          const lf = liveRow[c0];
          if (!isFormulaStr(lf)) {
            const zone = classifyWipeZone(tabName, r0, c0);
            if (addWipe("definition_wiped", tabName, toA1(r0, c0), zone)) liveDefinitionWipes++;
          }
        }
      }
    }

    // Rule 2A: Live Value Wipes (FORMULA =... with blank FORMATTED_VALUE on key output/summary rows)
    const checkValueWipeCell = (r0, c0, zone) => {
      const f = liveForms?.[r0]?.[c0];
      if (!isFormulaStr(f)) return;
      const v = liveVals?.[r0]?.[c0];
      if (isNonEmptyCell(v)) return;
      const snapVal = snapBlueprintsByTab?.[tabName]?.valuesGrid?.[r0]?.[c0];
      if (!isIntentionalBlankFormula(f) || isNonEmptyCell(snapVal)) {
        if (addWipe("value_wiped", tabName, toA1(r0, c0), zone)) liveValueWipes++;
      }
    };

    if (tabName === "Dashboard") {
      for (let r0 = 3; r0 < Math.min(liveForms.length, 34); r0++) {
        for (let c0 = 1; c0 < (liveForms[r0]?.length || 0); c0++) {
          checkValueWipeCell(r0, c0, "derivedClientTabs");
        }
      }
    } else if (tabName === "Performance") {
      for (let r0 = 2; r0 < Math.min(liveForms.length, 83); r0++) {
        for (let c0 = 6; c0 < Math.min(liveForms[r0]?.length || 0, 50); c0++) {
          checkValueWipeCell(r0, c0, "derivedClientTabs");
        }
      }
    } else if (tabName === "Year0Data" || tabName === "VAT") {
      for (let r0 = 2; r0 < Math.min(liveForms.length, 35); r0++) {
        for (let c0 = 1; c0 < (liveForms[r0]?.length || 0); c0++) {
          checkValueWipeCell(r0, c0, "derivedClientTabs");
        }
      }
    } else if (tabName === "Cash") {
      for (let r0 = 1; r0 < Math.min(liveForms.length, 76); r0++) {
        for (let c0 = 1; c0 < Math.min(liveForms[r0]?.length || 0, 37); c0++) {
          checkValueWipeCell(r0, c0, "derivedClientTabs");
        }
      }
    } else if (tabName === "Outgoings") {
      for (const r0 of OUTGOINGS_SUMMARY_ROWS0) {
        if (r0 === 224 || r0 === 225 || r0 === 303 || r0 === 304) continue;
        for (const c0 of OUTGOINGS_SUMMARY_COLS0) {
          checkValueWipeCell(r0, c0, "outgoingsSummary");
        }
      }
    }
  }

  // Rule 1B: DB Blueprint vs Latest Snapshot Expanded Blueprint
  for (const [tabName, snapBp] of Object.entries(snapBlueprintsByTab || {})) {
    const dbBp = dbBlueprintsByTab?.[tabName];
    if (!dbBp) continue;
    if (tabName === "ConfCalcs" || tabName === "PipeCalcs") {
      if (isFormulaStr(snapBp.formulasGrid?.[0]?.[0]) && !isFormulaStr(dbBp.formulasGrid?.[0]?.[0])) {
        if (addWipe("blueprint_vs_snapshot_wipe", tabName, "A1", "derivedClientTabs")) {
          blueprintVsSnapshotWipes++;
        }
      }
      continue;
    }
    const maxR = Math.min(snapBp.formulasGrid.length, dbBp.formulasGrid.length);
    for (let r0 = 0; r0 < maxR; r0++) {
      if ((tabName === "Confirmed" || tabName === "Pipeline") && r0 >= 1 && !activeRowsByTab[tabName].has(r0)) {
        continue;
      }
      const sRow = snapBp.formulasGrid[r0] || [];
      const dRow = dbBp.formulasGrid[r0] || [];
      for (let c0 = 0; c0 < sRow.length; c0++) {
        if (isFormulaStr(sRow[c0]) && !isFormulaStr(dRow[c0])) {
          const zone = classifyWipeZone(tabName, r0, c0);
          if (addWipe("blueprint_vs_snapshot_wipe", tabName, toA1(r0, c0), zone)) {
            blueprintVsSnapshotWipes++;
          }
        }
      }
    }
  }

  // Rule 1C: Structural zone checks on live & DB blueprint
  // 1) Confirmed Col AP on fixed retainer series rows (where retainer_series_id is set)
  const confLiveForms = clientTabsLive?.Confirmed?.formulas || [];
  const confDbForms = dbBlueprintsByTab?.Confirmed?.formulasGrid || [];
  for (const j of fixedRetainerJobsByTab.Confirmed) {
    const r1 = Number(j.sheet_row_num || 0);
    if (r1 < 2) continue;
    const r0 = r1 - 1;
    const liveHas = confLiveForms.length > r0 && isFormulaStr(confLiveForms[r0]?.[41]);
    const dbHas = confDbForms.length > r0 && isFormulaStr(confDbForms[r0]?.[41]);
    if (confLiveForms.length > r0 && !liveHas) {
      if (addWipe("structural_missing_formula", "Confirmed", toA1(r0, 41), "confirmedColAp")) {
        liveDefinitionWipes++;
      }
    } else if (confDbForms.length > r0 && !dbHas) {
      addWipe("blueprint_structural_missing", "Confirmed", toA1(r0, 41), "confirmedColAp");
    }
  }

  // 2) JobCosting structural formulas on active parent Confirmed/Pipeline rows
  if (isJobCosting) {
    for (const tab of ["Confirmed", "Pipeline"]) {
      const liveForms = clientTabsLive?.[tab]?.formulas || [];
      const dbForms = dbBlueprintsByTab?.[tab]?.formulasGrid || [];
      for (const r0 of activeParentRowsByTab[tab]) {
        if (r0 < 1) continue;
        const expectedMap = getJobCostingRowFormulasMap(tab, r0 + 1);
        for (const colStr of Object.keys(expectedMap)) {
          const c0 = Number(colStr);
          if (c0 === 10 || externalLinksByTab[tab].has(`${r0}:${c0}`)) continue;
          if (liveForms.length > r0 && !isFormulaStr(liveForms[r0]?.[c0])) {
            if (addWipe("structural_missing_formula", tab, toA1(r0, c0), "jobCostingCols")) {
              liveDefinitionWipes++;
            }
          } else if (dbForms.length > r0 && !isFormulaStr(dbForms[r0]?.[c0])) {
            addWipe("blueprint_structural_missing", tab, toA1(r0, c0), "jobCostingCols");
          }
        }
      }
    }
  }

  // 3) OutgNotes CH:HG parser presence
  const outgNotesLive = clientTabsLive?.OutgNotes?.formulas;
  if (Array.isArray(outgNotesLive) && outgNotesLive.length > 0) {
    let chHgCount = 0;
    for (let r0 = 0; r0 < Math.min(outgNotesLive.length, 120); r0++) {
      const row = outgNotesLive[r0] || [];
      for (let c0 = 85; c0 < row.length; c0++) {
        if (isFormulaStr(row[c0])) chHgCount++;
      }
    }
    if (chHgCount === 0) {
      if (addWipe("structural_missing_formula", "OutgNotes", "CH1:HG120", "outgNotesParserChHg")) {
        liveDefinitionWipes++;
      }
    }
  }

  // 4) Master Comp tabs formula & value check (if Master sheet accessible)
  if (masterTabsLive) {
    for (const mTab of ["InvComp", "DirComp", "CRMComp", "PLComp", "TimeComp", "RevComp"]) {
      const mt = masterTabsLive[mTab];
      if (!mt) continue;
      let formulaCount = 0;
      for (let r0 = 0; r0 < Math.min(mt.formulas.length, 50); r0++) {
        const row = mt.formulas[r0] || [];
        for (let c0 = 0; c0 < row.length; c0++) {
          if (isFormulaStr(row[c0])) {
            formulaCount++;
            break;
          }
        }
        if (formulaCount > 0) break;
      }
      if (formulaCount === 0 && mt.formattedValues.length > 5) {
        if (addWipe("master_comp_no_formulas", `Master:${mTab}`, "A1", "masterCompTabs")) {
          liveDefinitionWipes++;
        }
      }
    }
  }

  // Rule 2B: Unhydrated Phase 5 relational tables & non-stripped input blueprint value hydration
  const isNativeOrSupabase =
    modes.client_mode === "supabase" || modes.client_compute_mode === "native";
  if (isNativeOrSupabase) {
    for (const [tbl, cnt] of Object.entries(phase5Counts || {})) {
      if (Number(cnt || 0) === 0) {
        unhydratedDerivedTabsCount++;
        addWipe("unhydrated_phase5_table", tbl, "rowCount=0", "derivedClientTabs");
      }
    }
  }

  for (const tabName of NON_STRIPPED_INPUT_TABS) {
    const dbBp = dbBlueprintsByTab?.[tabName];
    const snapBp = snapBlueprintsByTab?.[tabName];
    if (!dbBp || !snapBp || dbBp.derivedStripped) continue;
    const maxR = Math.min(dbBp.formulasGrid.length, snapBp.valuesGrid.length);
    for (let r0 = 0; r0 < maxR; r0++) {
      if ((tabName === "Confirmed" || tabName === "Pipeline") && r0 >= 1 && !activeRowsByTab[tabName].has(r0)) {
        continue;
      }
      const fRow = dbBp.formulasGrid[r0] || [];
      const dbVRow = dbBp.valuesGrid[r0] || [];
      const snapVRow = snapBp.valuesGrid[r0] || [];
      for (let c0 = 0; c0 < fRow.length; c0++) {
        if (isFormulaStr(fRow[c0]) && !isNonEmptyCell(dbVRow[c0]) && isNonEmptyCell(snapVRow[c0])) {
          addWipe("blueprint_value_unhydrated", tabName, toA1(r0, c0), classifyWipeZone(tabName, r0, c0));
        }
      }
    }
  }

  return {
    liveDefinitionWipes,
    liveValueWipes,
    blueprintVsSnapshotWipes,
    unhydratedDerivedTabsCount,
    byZone,
    sampleLocations,
  };
}

function collectKnownSecretsForLeakGuard() {
  const secrets = new Set();
  for (const [k, v] of Object.entries(process.env)) {
    if (!v || typeof v !== "string") continue;
    const val = v.trim();
    if (val.length < 16) continue;
    if (
      /(KEY|SECRET|TOKEN|PASSWORD|PRIVATE|URL|SERVICE_ACCOUNT|POOL|DSN)/i.test(k) &&
      !/^(https:\/\/app\.|http:\/\/localhost)/i.test(val)
    ) {
      secrets.add(val);
    }
  }
  return [...secrets];
}

function assertNoSecretsOrPiiLeak(text, knownSecrets, rawSheetIds) {
  const saMatches = text.match(/[a-z0-9._%+-]+@[a-z0-9.-]+\.iam\.gserviceaccount\.com/gi);
  if (saMatches && saMatches.length > 0) {
    throw new Error(`LEAK GUARD FAILED: Service account email detected in output (${saMatches[0]})`);
  }
  if (/-----BEGIN (?:RSA )?PRIVATE KEY-----/i.test(text)) {
    throw new Error("LEAK GUARD FAILED: Private key block detected in output.");
  }
  for (const sec of knownSecrets) {
    if (text.includes(sec)) {
      throw new Error(`LEAK GUARD FAILED: Environment secret substring detected (len=${sec.length}).`);
    }
  }
  for (const sid of rawSheetIds) {
    if (sid && sid.length >= 20 && text.includes(sid)) {
      throw new Error(`LEAK GUARD FAILED: Raw Google Spreadsheet ID detected in output.`);
    }
  }
}

function buildMarkdownReport(summary) {
  const lines = [];
  lines.push("# Stage 1 (R1) — 13-Client Read-Only Health Scan Report");
  lines.push("");
  lines.push(`- **Generated at:** ${summary.generatedAt}`);
  lines.push(`- **Schema version:** ${summary.schemaVersion}`);
  lines.push(`- **Read-only verified:** ${summary.readOnlyVerified ? "Yes (100% read-only; zero Sheets/Supabase/Storage mutations)" : "No"}`);
  lines.push(`- **Total rows in \`public.clients\`:** ${summary.clientEnumeration.totalRowsInClientsTable}`);
  lines.push(`- **Active by \`isActiveClientRow()\`:** ${summary.clientEnumeration.activeByIsActiveClientRow}`);
  lines.push(`- **Active by \`status === "live"\` (non-setup):** ${summary.clientEnumeration.activeByStatusLive}`);
  lines.push("");
  lines.push("## 1. Fleet Summary");
  lines.push("");
  const ft = summary.fleetTotals;
  lines.push("| Metric | Count |");
  lines.push("|---|---:|");
  lines.push(`| Clients scanned | ${ft.clientsScanned} |`);
  lines.push(`| Clients with accessible live Client Sheet | ${ft.clientsWithLiveClientSheet} |`);
  lines.push(`| Clients with accessible live Master Sheet | ${ft.clientsWithLiveMasterSheet} |`);
  lines.push(`| Clients with Format v2 snapshot | ${ft.clientsWithFormatV2Snapshot} |`);
  lines.push(`| Clients with \`pulse_jobs\` bloat (>1,000 rows) | ${ft.clientsWithPulseJobsBloatOver1000} |`);
  lines.push(`| Total \`pulse_jobs\` rows across scanned clients | ${ft.totalPulseJobsRows} |`);
  lines.push(`| Total \`pulse_jobs\` blank template rows | ${ft.totalPulseJobsBlankRows} |`);
  lines.push(`| Total row-alignment drift events (shifted + missing + orphan) | ${ft.totalRowAlignmentDriftEvents} |`);
  lines.push(`| Total critical error cells (\`#REF!\`, \`#ERROR!\`, \`#NAME?\`, \`#VALUE!\`, \`#NUM!\`) | ${ft.totalCriticalErrorCells} |`);
  lines.push(`| Total warning error cells (\`#N/A\`, \`#DIV/0!\`) | ${ft.totalWarningErrorCells} |`);
  lines.push(`| Total live wiped formula definitions | ${ft.totalWipedFormulaDefinitions} |`);
  lines.push(`| Total live wiped/unhydrated formula values | ${ft.totalWipedFormulaValues} |`);
  lines.push("");

  if (summary.clientEnumeration.excludedClients.length > 0) {
    lines.push("## 2. Excluded / Non-Active Client Rows");
    lines.push("");
    lines.push("| Client | Status | Status Override | Reason |");
    lines.push("|---|---|---|---|");
    for (const ex of summary.clientEnumeration.excludedClients) {
      lines.push(`| ${ex.clientName} | ${ex.status || "—"} | ${ex.statusOverride || "—"} | ${ex.reason} |`);
    }
    lines.push("");
  }

  lines.push("## 3. Per-Client Health Matrix");
  lines.push("");
  lines.push(
    "| Client | Status / Modes | Live Sheets (C / M) | `pulse_jobs` (Total / Blank) | Drift (Conf / Pipe) | Errors (Crit / Warn) | Wiped Formulas (Def / Val / BpSnap / Unhyd) |"
  );
  lines.push("|---|---|---|---|---|---|---|");
  for (const c of summary.clients) {
    const modeSummary = `${c.effectiveStatus} (${c.modes.client_mode}/${c.modes.master_mode}, p8=${c.modes.phase8_mode || "n/a"}, bridge=${c.modes.sheet_bridge_mode || "off"})`;
    const cSheet = c.sheetAccess.hasRealClientSheet
      ? (c.sheetAccess.clientSheetAccessible ? `OK (${c.sheetAccess.clientSheetIdRedacted})` : `ERR (${c.sheetAccess.clientSheetIdRedacted})`)
      : "virtual";
    const mSheet = c.sheetAccess.hasRealMasterSheet
      ? (c.sheetAccess.masterSheetAccessible ? `OK (${c.sheetAccess.masterSheetIdRedacted})` : `ERR (${c.sheetAccess.masterSheetIdRedacted})`)
      : "virtual";
    const pj = c.pulseJobsHealth;
    const pjCell = `${pj.totalRows} / ${pj.blankRowsTotal}${pj.exceeds1000Rows ? " (>1k)" : ""}`;
    const confDrift = c.rowAlignmentDrift.confirmed.shiftedRowCount + c.rowAlignmentDrift.confirmed.missingInDbCount + c.rowAlignmentDrift.confirmed.missingInSheetCount + c.rowAlignmentDrift.confirmed.orphanChildRowsCount;
    const pipeDrift = c.rowAlignmentDrift.pipeline.shiftedRowCount + c.rowAlignmentDrift.pipeline.missingInDbCount + c.rowAlignmentDrift.pipeline.missingInSheetCount + c.rowAlignmentDrift.pipeline.orphanChildRowsCount;
    const errCell = `${c.errorCells.criticalCount} / ${c.errorCells.warningCount}`;
    const wf = c.wipedFormulas;
    const wfCell = `${wf.liveDefinitionWipes} / ${wf.liveValueWipes} / ${wf.blueprintVsSnapshotWipes} / ${wf.unhydratedDerivedTabsCount}`;
    lines.push(`| ${c.clientName} | ${modeSummary} | C: ${cSheet}; M: ${mSheet} | ${pjCell} | ${confDrift} / ${pipeDrift} | ${errCell} | ${wfCell} |`);
  }
  lines.push("");

  lines.push("## 4. Per-Client Detailed Structural Findings");
  lines.push("");
  for (const c of summary.clients) {
    lines.push(`### 4.${summary.clients.indexOf(c) + 1} ${c.clientName}`);
    lines.push("");
    lines.push(`- **Effective status:** \`${c.effectiveStatus}\` (\`isActiveClientRow=${c.isActiveClientRow}\`, \`isLiveStatus=${c.isLiveStatus}\`)`);
    lines.push(
      `- **Modes:** \`client_mode=${c.modes.client_mode}\`, \`master_mode=${c.modes.master_mode}\`, \`jobs_mode=${c.modes.jobs_mode}\`, \`inputs_mode=${c.modes.inputs_mode}\`, \`client_compute_mode=${c.modes.client_compute_mode}\`, \`calc_exec_mode=${c.modes.calc_exec_mode}\`, \`phase8_mode=${c.modes.phase8_mode}\`, \`sheet_bridge_mode=${c.modes.sheet_bridge_mode}\`, \`grid_storage_retired=${c.modes.grid_storage_retired}\``
    );
    lines.push(
      `- **Sheet access:** Client=${c.sheetAccess.hasRealClientSheet ? (c.sheetAccess.clientSheetAccessible ? `accessible (${c.sheetAccess.clientSheetIdRedacted}, method=${c.sheetAccess.accessMethod})` : `ERROR: ${c.sheetAccess.clientSheetError}`) : "virtual"}; Master=${c.sheetAccess.hasRealMasterSheet ? (c.sheetAccess.masterSheetAccessible ? `accessible (${c.sheetAccess.masterSheetIdRedacted})` : `ERROR: ${c.sheetAccess.masterSheetError}`) : "virtual"}; Drive version in sync=${c.sheetAccess.driveVersionInSync} (baseline=${c.sheetAccess.lastSyncedDriveVersion || "none"}, live=${c.sheetAccess.liveDriveVersion || "none"})`
    );
    if (c.snapshot.found) {
      lines.push(
        `- **Latest snapshot:** \`${c.snapshot.snapshotId}\` (v${c.snapshot.formatVersion}, \`${c.snapshot.triggerType}\`, ${c.snapshot.createdAt}, totalRelationalRows=${c.snapshot.totalRelationalRows})`
      );
    } else {
      lines.push("- **Latest snapshot:** None found in `pulse-backups` index.");
    }
    const pj = c.pulseJobsHealth;
    lines.push(
      `- **\`pulse_jobs\` bloat:** total=${pj.totalRows} (Confirmed=${pj.confirmedRows}, Pipeline=${pj.pipelineRows}), nonBlank=${pj.nonBlankRowsTotal}, blank=${pj.blankRowsTotal} (Confirmed=${pj.blankRowsConfirmed}, Pipeline=${pj.blankRowsPipeline}), duplicateCoords=${pj.duplicateCoordCount}, maxRow(C/P)=${pj.maxSheetRowNumConfirmed}/${pj.maxSheetRowNumPipeline}, snapshotJobs=${pj.snapshotPulseJobsTotal} (blank=${pj.snapshotBlankRowsTotal})`
    );
    if (Array.isArray(pj.bloatedTablesOver1000) && pj.bloatedTablesOver1000.length > 0) {
      lines.push(
        `  - **Tables >1,000 rows:** ${pj.bloatedTablesOver1000.map((t) => `\`${t.table}\`=${t.count}`).join(", ")}`
      );
    }
    const dc = c.rowAlignmentDrift.confirmed;
    const dp = c.rowAlignmentDrift.pipeline;
    const di = c.rowAlignmentDrift.inputs;
    lines.push(
      `- **Row-alignment drift:**`
    );
    lines.push(
      `  - Confirmed: liveActive=${dc.liveActiveRows}, dbNonBlank=${dc.dbJobsCount}, snapNonBlank=${dc.snapshotJobsCount}, shifted=${dc.shiftedRowCount} (dominantOffset=${dc.dominantOffset ?? "none"}), missingInDb=${dc.missingInDbCount}, missingInSheet=${dc.missingInSheetCount}, orphanChildRows=${dc.orphanChildRowsCount}, baselineMismatches=${dc.baselineMismatchRows}, layoutMapMismatches=${dc.layoutMapMismatchCount}, snapshotRowDrift=${dc.snapshotRowDriftCount}`
    );
    lines.push(
      `  - Pipeline: liveActive=${dp.liveActiveRows}, dbNonBlank=${dp.dbJobsCount}, snapNonBlank=${dp.snapshotJobsCount}, shifted=${dp.shiftedRowCount} (dominantOffset=${dp.dominantOffset ?? "none"}), missingInDb=${dp.missingInDbCount}, missingInSheet=${dp.missingInSheetCount}, orphanChildRows=${dp.orphanChildRowsCount}, baselineMismatches=${dp.baselineMismatchRows}, layoutMapMismatches=${dp.layoutMapMismatchCount}, snapshotRowDrift=${dp.snapshotRowDriftCount}`
    );
    lines.push(
      `  - Inputs: employees=${di.employeesCount} (sheetMismatches=${di.salariesMismatchRows}), outgoingItems=${di.outgoingItemsCount} (sheetMismatches=${di.outgoingsMismatchRows}), contractorEntries=${di.contractorEntriesCount}, nbToFind=${di.nbToFindCount}, budgetItems=${di.budgetItemsCount} (sheetMismatches=${di.budgetMismatchRows}), cashAdjustments=${di.cashAdjustmentsCount}`
    );
    const ec = c.errorCells;
    lines.push(
      `- **Error cells:** critical=${ec.criticalCount}, warning=${ec.warningCount}; tokens=${Object.entries(ec.byToken).filter(([, v]) => v > 0).map(([k, v]) => `${k}:${v}`).join(", ") || "none"}; sources=${Object.entries(ec.bySource).filter(([, v]) => v > 0).map(([k, v]) => `${k}:${v}`).join(", ") || "none"}; \`ErrorCheck!B3:B4\` live=[${ec.errorCheckB3B4.live.join(", ")}] db=[${ec.errorCheckB3B4.db.join(", ")}]`
    );
    if (ec.sampleLocations.length > 0) {
      lines.push(
        `  - Sample error cells (up to ${MAX_SAMPLE_LOCATIONS}): ${ec.sampleLocations.map((s) => `${s.source}:${s.tab}!${s.a1}(${s.token})`).join(", ")}`
      );
    }
    const wf = c.wipedFormulas;
    lines.push(
      `- **Wiped formulas:** liveDefWipes=${wf.liveDefinitionWipes}, liveValWipes=${wf.liveValueWipes}, bpVsSnapWipes=${wf.blueprintVsSnapshotWipes}, unhydratedPhase5=${wf.unhydratedDerivedTabsCount}; zones=${Object.entries(wf.byZone).filter(([, v]) => v > 0).map(([k, v]) => `${k}:${v}`).join(", ") || "none"}`
    );
    if (wf.sampleLocations.length > 0) {
      lines.push(
        `  - Sample formula wipes (up to ${MAX_SAMPLE_LOCATIONS}): ${wf.sampleLocations.map((s) => `${s.tab}!${s.a1}[${s.kind}]`).join(", ")}`
      );
    }
    lines.push("");
  }

  return `${lines.join("\n")}\n`;
}

async function main() {
  const { help, clientFilter, outDir } = parseCliArgs(process.argv);
  if (help) {
    printUsage();
    process.exit(0);
  }

  const sb = getSupabaseAdmin();
  if (!sb) {
    throw new Error("Supabase admin client not configured (check SUPABASE_URL / SUPABASE_SERVICE_ROLE_KEY).");
  }

  const { rawSheets, rawDrive } = getPrimaryRawGoogleClients();
  if (!rawSheets) {
    throw new Error("Primary raw Google Sheets client unavailable (check SERVICE_ACCOUNT_* env).");
  }
  const fallbackSheetsClient = await getSheetsClient({ pool: "background" }).catch(() => null);

  console.log("[R1 Health Scan] Enumerating public.clients & client_setup_state...");
  const [{ rows: allClients }, { rows: setupStates }, backupListing] = await Promise.all([
    fetchAllPaginated(sb, "clients", "*"),
    fetchAllPaginated(sb, "client_setup_state", "*", { optional: true }),
    listClientSnapshots({}),
  ]);

  const setupByName = new Map();
  for (const s of setupStates || []) {
    const k = normTextKey(s?.client_name);
    if (k) setupByName.set(k, s);
  }

  const snapshotsByClientUpper = new Map();
  for (const snap of backupListing?.snapshots || []) {
    const k = String(snap?.clientName || "").trim().toUpperCase();
    if (!k) continue;
    if (!snapshotsByClientUpper.has(k)) snapshotsByClientUpper.set(k, []);
    snapshotsByClientUpper.get(k).push(snap);
  }

  let activeByIsActiveClientRow = 0;
  let activeByStatusLive = 0;
  const excludedClients = [];
  const targetClients = [];
  const allRawSheetIds = [];

  for (const c of allClients) {
    const effStatus = String(c?.metadata?.statusOverride || c?.status || "live").trim().toLowerCase();
    const isActive = isActiveClientRow(c);
    const setupRow = setupByName.get(normTextKey(c?.client_name)) || null;
    const inSetup = isClientRecordInSetupMode(c, setupRow);
    const isLiveStatus = effStatus === "live" && !inSetup;

    if (isActive) activeByIsActiveClientRow++;
    if (isLiveStatus) activeByStatusLive++;

    if (!isActive) {
      excludedClients.push({
        clientName: c.client_name,
        status: c.status || "",
        statusOverride: c?.metadata?.statusOverride || null,
        reason: `Excluded by isActiveClientRow (effectiveStatus=${effStatus})`,
      });
      continue;
    }

    if (clientFilter) {
      const fLower = clientFilter.toLowerCase();
      const nameLower = String(c.client_name || "").toLowerCase();
      if (nameLower !== fLower && !nameLower.includes(fLower)) continue;
    }

    const sheetIds = resolveClientSheetIds(c);
    if (sheetIds.hasRealClientSheet) allRawSheetIds.push(sheetIds.clientSheetId);
    if (sheetIds.hasRealMasterSheet) allRawSheetIds.push(sheetIds.masterSheetId);

    targetClients.push({
      row: c,
      effStatus,
      isActive,
      isLiveStatus,
      inSetup,
      sheetIds,
    });
  }

  console.log(
    `[R1 Health Scan] Clients total=${allClients.length}, isActiveClientRow=${activeByIsActiveClientRow}, liveNonSetup=${activeByStatusLive}, scanning=${targetClients.length}`
  );

  const clientReports = await mapWithConcurrency(targetClients, CLIENT_CONCURRENCY, async (item, idx) => {
    if (idx > 0) await sleep(CLIENT_STAGGER_MS * idx);
    const c = item.row;
    const clientId = c.id;
    const clientName = c.client_name;
    console.log(`  -> Scanning [${idx + 1}/${targetClients.length}] ${clientName}...`);

    // 1. Paginated Supabase relational reads
    const [
      jobsRes,
      retSeriesRes,
      retPeriodsRes,
      invRes,
      expRes,
      empRes,
      outRes,
      contrRes,
      nbRes,
      budRes,
      cashAdjRes,
      cashBalRes,
      notesRes,
      blueprintsRes,
      baselineRes,
      masterCfgRes,
      layoutMapRes,
      finCfgRes,
      finStmtRes,
      vatRes,
      cfRes,
      y0Res,
      rollupRes,
    ] = await Promise.all([
      fetchPaginatedByClientId(sb, "pulse_jobs", "*", clientId),
      fetchPaginatedByClientId(
        sb,
        "pulse_retainer_series",
        "id, client_id, tab_type, series_type, series_key, start_date, end_date, no_end_date",
        clientId
      ),
      fetchPaginatedByClientId(
        sb,
        "pulse_retainer_periods",
        "id, client_id, tab_type, retainer_series_id, job_id, period_index, period_ym",
        clientId,
        { optional: true }
      ),
      fetchPaginatedByClientId(
        sb,
        "pulse_job_invoices",
        "id, client_id, job_id, slot_order, row_offset, slot_index, is_placeholder, raw_cells, custom_formulas",
        clientId
      ),
      fetchPaginatedByClientId(
        sb,
        "pulse_job_expenses",
        "id, client_id, job_id, slot_order, row_offset, slot_index, is_placeholder, raw_cells, custom_formulas",
        clientId
      ),
      fetchPaginatedByClientId(
        sb,
        "pulse_employees",
        "id, client_id, sort_order, sheet_row_num, employee_name, raw_scalars, custom_formulas",
        clientId
      ),
      fetchPaginatedByClientId(
        sb,
        "pulse_outgoing_items",
        "id, client_id, section, sort_order, sheet_row_num, name, is_hidden, is_system_row, raw_scalars, custom_formulas",
        clientId
      ),
      fetchPaginatedByClientId(
        sb,
        "pulse_contractor_entries",
        "id, client_id, outgoing_item_id, entry_type, sheet_row_num, sheet_col_idx, period_ym, custom_formula",
        clientId
      ),
      fetchPaginatedByClientId(sb, "pulse_nb_to_find", "id, client_id, raw_cells, custom_formulas", clientId),
      fetchPaginatedByClientId(
        sb,
        "pulse_budget_items",
        "id, client_id, section, sort_order, sheet_row_num, name, raw_scalars, custom_formulas",
        clientId
      ),
      fetchPaginatedByClientId(
        sb,
        "pulse_cash_adjustments",
        "id, client_id, sheet_row_num, sheet_col_idx, period_ym, line_key, raw_value, formula",
        clientId
      ),
      fetchPaginatedByClientId(sb, "pulse_cash_bank_balances", "id, client_id, period_ym", clientId),
      fetchPaginatedByClientId(
        sb,
        "pulse_notes",
        "id, client_id, job_id, employee_id, outgoing_item_id, contractor_entry_id",
        clientId,
        { nullCol: "deleted_at" }
      ),
      fetchPaginatedByClientId(sb, "pulse_client_tab_blueprints", "*", clientId),
      fetchSingleByClientId(
        sb,
        "pulse_sheet_bridge_baselines",
        "client_id, drive_version, note_bounds_version, tabs, updated_at",
        clientId,
        { optional: true }
      ),
      fetchSingleByClientId(
        sb,
        "pulse_master_sync_configs",
        "client_id, sheet_bridge_baseline, updated_at",
        clientId,
        { optional: true }
      ),
      fetchPaginatedByClientId(
        sb,
        "pulse_sheet_bridge_layout_map",
        "id, client_id, tab_name, entity_type, entity_id, sheet_row_num, child_row_count, needs_repack",
        clientId,
        { optional: true }
      ),
      fetchSingleByClientId(
        sb,
        "pulse_financial_configs",
        "client_id, client_key_info_grid, error_check_grid",
        clientId,
        { optional: true }
      ),
      fetchPaginatedByClientId(sb, "pulse_financial_statements", "id, client_id, raw_row", clientId, { optional: true }),
      fetchPaginatedByClientId(sb, "pulse_vat_schedules", "id, client_id, raw_row", clientId, { optional: true }),
      fetchPaginatedByClientId(sb, "pulse_cashflow_lines", "id, client_id, raw_row", clientId, { optional: true }),
      fetchPaginatedByClientId(sb, "pulse_year0_lines", "id, client_id, raw_row", clientId, { optional: true }),
      fetchPaginatedByClientId(sb, "pulse_job_monthly_rollups", "id, client_id, raw_row", clientId, { optional: true }),
    ]);

    const invoiceJobIds = new Set(invRes.rows.map((r) => r.job_id).filter(Boolean));
    const expenseJobIds = new Set(expRes.rows.map((r) => r.job_id).filter(Boolean));
    const retainerPeriodJobIds = new Set(retPeriodsRes.rows.map((r) => r.job_id).filter(Boolean));
    const noteJobIds = new Set(notesRes.rows.map((r) => r.job_id).filter(Boolean));

    const jobsHealth = classifyPulseJobsBloat(jobsRes.rows, {
      invoiceJobIds,
      expenseJobIds,
      retainerPeriodJobIds,
      noteJobIds,
    });

    const bloatedTablesOver1000 = [];
    const tableRowMap = {
      pulse_jobs: jobsRes.rows.length,
      pulse_retainer_series: retSeriesRes.rows.length,
      pulse_retainer_periods: retPeriodsRes.rows.length,
      pulse_job_invoices: invRes.rows.length,
      pulse_job_expenses: expRes.rows.length,
      pulse_employees: empRes.rows.length,
      pulse_outgoing_items: outRes.rows.length,
      pulse_contractor_entries: contrRes.rows.length,
      pulse_nb_to_find: nbRes.rows.length,
      pulse_budget_items: budRes.rows.length,
      pulse_cash_adjustments: cashAdjRes.rows.length,
      pulse_cash_bank_balances: cashBalRes.rows.length,
      pulse_notes: notesRes.rows.length,
      pulse_client_tab_blueprints: blueprintsRes.rows.length,
      pulse_sheet_bridge_layout_map: layoutMapRes.rows.length,
      pulse_financial_statements: finStmtRes.rows.length,
      pulse_vat_schedules: vatRes.rows.length,
      pulse_cashflow_lines: cfRes.rows.length,
      pulse_year0_lines: y0Res.rows.length,
      pulse_job_monthly_rollups: rollupRes.rows.length,
    };
    for (const [tbl, cnt] of Object.entries(tableRowMap)) {
      if (cnt > 1000) bloatedTablesOver1000.push({ table: tbl, count: cnt });
    }

    // 2. Expand DB blueprints
    const dbBlueprintsByTab = Object.create(null);
    for (const bp of blueprintsRes.rows) {
      const exp = expandBlueprintRowSafe(bp);
      if (exp?.tabName) dbBlueprintsByTab[exp.tabName] = exp;
    }

    // 3. Load latest Format v2 snapshot (preferring daily_auto)
    const clientSnaps = snapshotsByClientUpper.get(String(clientName || "").trim().toUpperCase()) || [];
    const latestDaily = clientSnaps.find((s) => s.triggerType === "daily_auto") || clientSnaps[0] || null;
    let snapshotSummary = {
      found: false,
      snapshotId: null,
      formatVersion: null,
      createdAt: null,
      triggerType: null,
      totalRelationalRows: 0,
      tableCounts: {},
    };
    let snapPayload = null;
    const snapBlueprintsByTab = Object.create(null);

    if (latestDaily?.id) {
      try {
        const { payload } = await getSnapshotPayloadById(latestDaily.id);
        snapPayload = payload;
        snapshotSummary = {
          found: true,
          snapshotId: payload?.snapshotId || latestDaily.id,
          formatVersion: Number(payload?.formatVersion || latestDaily.formatVersion || 1),
          createdAt: payload?.createdAt || latestDaily.createdAt || null,
          triggerType: payload?.triggerType || latestDaily.triggerType || null,
          totalRelationalRows: Number(payload?.totalRelationalRows || 0),
          tableCounts: payload?.tableCounts || {},
        };
        for (const sbp of payload?.tables?.pulse_client_tab_blueprints || []) {
          const exp = expandBlueprintRowSafe(sbp);
          if (exp?.tabName) snapBlueprintsByTab[exp.tabName] = exp;
        }
      } catch (snapErr) {
        snapshotSummary = {
          ...snapshotSummary,
          found: false,
          error: String(snapErr?.message || "Snapshot download failed").slice(0, 120),
        };
      }
    }

    const snapJobs = snapPayload?.tables?.pulse_jobs || [];
    const snapInvJobIds = new Set((snapPayload?.tables?.pulse_job_invoices || []).map((r) => r.job_id).filter(Boolean));
    const snapExpJobIds = new Set((snapPayload?.tables?.pulse_job_expenses || []).map((r) => r.job_id).filter(Boolean));
    const snapJobsHealth = classifyPulseJobsBloat(snapJobs, {
      invoiceJobIds: snapInvJobIds,
      expenseJobIds: snapExpJobIds,
      retainerPeriodJobIds: new Set(),
      noteJobIds: new Set(),
    });

    // 4. Read live Google Sheets (Client + Master)
    const minRowHorizonByTab = {
      Confirmed: Math.max(jobsHealth.maxSheetRowNumConfirmed, 0),
      Pipeline: Math.max(jobsHealth.maxSheetRowNumPipeline, 0),
    };

    const clientWorkbook = item.sheetIds.hasRealClientSheet
      ? await fetchLiveWorkbook(
          { rawSheets, fallbackSheetsClient, rawDrive },
          item.sheetIds.clientSheetId,
          { role: "client", targetTabs: CLIENT_TARGET_TABS, minRowHorizonByTab }
        )
      : { accessible: false, error: null, accessMethod: "virtual", sheetPropsByTitle: {}, tabs: {}, driveVersion: "" };

    const masterWorkbook = item.sheetIds.hasRealMasterSheet
      ? await fetchLiveWorkbook(
          { rawSheets, fallbackSheetsClient, rawDrive },
          item.sheetIds.masterSheetId,
          { role: "master", targetTabs: MASTER_TARGET_TABS }
        )
      : { accessible: false, error: null, accessMethod: "virtual", sheetPropsByTitle: {}, tabs: {}, driveVersion: "" };

    // Bridge baseline resolution
    const baselineObj = baselineRes.row || masterCfgRes.row?.sheet_bridge_baseline || null;
    const baselineTabs = baselineObj?.tabs || {};
    const lastSyncedDriveVersion = String(
      baselineRes.row?.drive_version ||
        baselineObj?.driveVersion ||
        c?.metadata?.sheet_bridge_state?.lastSyncedDriveVersion ||
        ""
    );
    const liveDriveVersion = clientWorkbook.driveVersion || "";
    const driveVersionInSync =
      Boolean(lastSyncedDriveVersion && liveDriveVersion) ? lastSyncedDriveVersion === liveDriveVersion : null;

    // 5. Row-alignment drift analysis
    const layoutJobRowsConf = layoutMapRes.rows.filter(
      (r) => r.tab_name === "Confirmed" && r.entity_type === "job"
    );
    const layoutJobRowsPipe = layoutMapRes.rows.filter(
      (r) => r.tab_name === "Pipeline" && r.entity_type === "job"
    );

    const confirmedDrift = analyzeJobTabDrift(
      "Confirmed",
      clientWorkbook.tabs?.Confirmed || null,
      jobsRes.rows,
      jobsHealth.nonBlankJobs,
      snapJobs,
      baselineTabs?.Confirmed?.values || [],
      layoutJobRowsConf
    );
    const pipelineDrift = analyzeJobTabDrift(
      "Pipeline",
      clientWorkbook.tabs?.Pipeline || null,
      jobsRes.rows,
      jobsHealth.nonBlankJobs,
      snapJobs,
      baselineTabs?.Pipeline?.values || [],
      layoutJobRowsPipe
    );
    const inputAlignment = analyzeInputTabAlignment(clientWorkbook.tabs, {
      employees: empRes.rows,
      outgoingItems: outRes.rows,
      budgetItems: budRes.rows,
    });

    // 6. Error cells scanner
    const errTracker = createErrorTracker();
    for (const [tName, tData] of Object.entries(clientWorkbook.tabs || {})) {
      errTracker.scanGrid("liveClientSheet", tName, tData.formattedValues, tData.formulas);
    }
    for (const [tName, tData] of Object.entries(masterWorkbook.tabs || {})) {
      errTracker.scanGrid("liveMasterSheet", tName, tData.formattedValues, tData.formulas);
    }
    for (const [tName, bp] of Object.entries(dbBlueprintsByTab)) {
      errTracker.scanGrid("blueprints", tName, bp.valuesGrid, bp.formulasGrid);
    }
    for (const [tName, bp] of Object.entries(snapBlueprintsByTab)) {
      errTracker.scanGrid("snapshot", tName, bp.valuesGrid, bp.formulasGrid);
    }

    // Scan relational financial tables
    for (const row of finStmtRes.rows) errTracker.scanJsonValue("relationalTables", "pulse_financial_statements", row.id, row.raw_row);
    for (const row of cfRes.rows) errTracker.scanJsonValue("relationalTables", "pulse_cashflow_lines", row.id, row.raw_row);
    for (const row of vatRes.rows) errTracker.scanJsonValue("relationalTables", "pulse_vat_schedules", row.id, row.raw_row);
    for (const row of y0Res.rows) errTracker.scanJsonValue("relationalTables", "pulse_year0_lines", row.id, row.raw_row);
    for (const row of rollupRes.rows) errTracker.scanJsonValue("relationalTables", "pulse_job_monthly_rollups", row.id, row.raw_row);
    if (finCfgRes.row?.error_check_grid) {
      errTracker.scanGrid("relationalTables", "ErrorCheck", finCfgRes.row.error_check_grid, null);
    }
    for (const j of jobsHealth.nonBlankJobs) {
      if (j.raw_scalars) errTracker.scanJsonValue("relationalTables", "pulse_jobs", `row${j.sheet_row_num || 0}.raw_scalars`, j.raw_scalars);
      if (j.custom_formulas) errTracker.scanJsonValue("relationalTables", "pulse_jobs", `row${j.sheet_row_num || 0}.custom_formulas`, j.custom_formulas);
    }
    for (const row of snapPayload?.tables?.pulse_financial_statements || []) {
      errTracker.scanJsonValue("snapshot", "pulse_financial_statements", row.id || "row", row.raw_row);
    }

    const liveEcVals = clientWorkbook.tabs?.ErrorCheck?.formattedValues || [];
    const dbEcVals = finCfgRes.row?.error_check_grid || dbBlueprintsByTab?.ErrorCheck?.valuesGrid || [];
    const errorCheckB3B4 = {
      live: [String(liveEcVals?.[2]?.[1] ?? ""), String(liveEcVals?.[3]?.[1] ?? "")],
      db: [String(dbEcVals?.[2]?.[1] ?? ""), String(dbEcVals?.[3]?.[1] ?? "")],
    };

    // 7. Wiped formulas analysis
    const modes = {
      client_mode: c.client_mode || "sheet",
      master_mode: c.master_mode || "sheet",
      jobs_mode: c.jobs_mode || "grid",
      jobs_read_mode: c.jobs_read_mode || "grid",
      inputs_mode: c.inputs_mode || "grid",
      inputs_read_mode: c.inputs_read_mode || "grid",
      client_compute_mode: c.client_compute_mode || "grid_gas",
      master_compute_mode: c.master_compute_mode || "grid_gas",
      calc_exec_mode: c.calc_exec_mode || "grid_virtual",
      comparison_exec_mode: c.comparison_exec_mode || "grid_virtual",
      phase8_mode: c.phase8_mode || null,
      sheet_bridge_mode: c?.metadata?.sheet_bridge_mode || c?.metadata?.sheetBridgeMode || "off",
      grid_storage_retired: Boolean(c.grid_storage_retired),
    };

    const wipedFormulas = analyzeWipedFormulas({
      clientTabsLive: clientWorkbook.tabs,
      masterTabsLive: masterWorkbook.accessible ? masterWorkbook.tabs : null,
      dbBlueprintsByTab,
      snapBlueprintsByTab,
      dbJobs: jobsRes.rows,
      financialConfigRow: finCfgRes.row,
      phase5Counts: {
        pulse_financial_statements: finStmtRes.rows.length,
        pulse_cashflow_lines: cfRes.rows.length,
        pulse_vat_schedules: vatRes.rows.length,
        pulse_year0_lines: y0Res.rows.length,
        pulse_job_monthly_rollups: rollupRes.rows.length,
      },
      modes,
    });

    // 8. Tab shapes
    const clientTabShapes = Object.create(null);
    const allClientTabNames = new Set([
      ...Object.keys(clientWorkbook.tabs || {}),
      ...Object.keys(dbBlueprintsByTab || {}),
    ]);
    for (const tName of allClientTabNames) {
      const lt = clientWorkbook.tabs?.[tName];
      const bp = dbBlueprintsByTab?.[tName];
      clientTabShapes[tName] = {
        liveRows: lt ? lt.formattedValues.length : 0,
        liveCols: lt ? Math.max(0, ...lt.formattedValues.map((r) => r?.length || 0)) : 0,
        liveGridRows: lt?.gridRows || 0,
        liveGridCols: lt?.gridCols || 0,
        blueprintRows: bp ? bp.rowCount : 0,
        blueprintCols: bp ? bp.colCount : 0,
        blueprintFormatVersion: bp ? bp.blueprintFormatVersion : null,
        derivedStripped: bp ? bp.derivedStripped : false,
        activeRows:
          tName === "Confirmed"
            ? confirmedDrift.liveActiveRows
            : tName === "Pipeline"
              ? pipelineDrift.liveActiveRows
              : lt
                ? lt.formattedValues.filter((r) => Array.isArray(r) && r.some(isNonEmptyCell)).length
                : 0,
      };
    }

    const masterTabShapes = Object.create(null);
    for (const [tName, mt] of Object.entries(masterWorkbook.tabs || {})) {
      masterTabShapes[tName] = {
        liveRows: mt.formattedValues.length,
        liveCols: Math.max(0, ...mt.formattedValues.map((r) => r?.length || 0)),
        liveGridRows: mt.gridRows,
        liveGridCols: mt.gridCols,
      };
    }

    return {
      clientId,
      clientName,
      clientSlug: slugifyClientName(clientName),
      status: c.status || "live",
      effectiveStatus: item.effStatus,
      isActiveClientRow: item.isActive,
      isLiveStatus: item.isLiveStatus,
      modes,
      sheetAccess: {
        hasRealClientSheet: item.sheetIds.hasRealClientSheet,
        clientSheetIdRedacted: redactSheetId(item.sheetIds.clientSheetId),
        clientSheetAccessible: clientWorkbook.accessible,
        clientSheetError: clientWorkbook.error,
        accessMethod: clientWorkbook.accessMethod,
        hasRealMasterSheet: item.sheetIds.hasRealMasterSheet,
        masterSheetIdRedacted: redactSheetId(item.sheetIds.masterSheetId),
        masterSheetAccessible: masterWorkbook.accessible,
        masterSheetError: masterWorkbook.error,
        driveVersionInSync,
        lastSyncedDriveVersion,
        liveDriveVersion,
      },
      snapshot: snapshotSummary,
      pulseJobsHealth: {
        totalRows: jobsHealth.totalRows,
        confirmedRows: jobsHealth.confirmedRows,
        pipelineRows: jobsHealth.pipelineRows,
        nonBlankRowsTotal: jobsHealth.nonBlankRowsTotal,
        blankRowsTotal: jobsHealth.blankRowsTotal,
        blankRowsConfirmed: jobsHealth.blankRowsConfirmed,
        blankRowsPipeline: jobsHealth.blankRowsPipeline,
        duplicateCoordCount: jobsHealth.duplicateCoordCount,
        maxSheetRowNumConfirmed: jobsHealth.maxSheetRowNumConfirmed,
        maxSheetRowNumPipeline: jobsHealth.maxSheetRowNumPipeline,
        exceeds1000Rows: jobsHealth.exceeds1000Rows,
        bloatedTablesOver1000,
        snapshotPulseJobsTotal: snapJobsHealth.totalRows,
        snapshotBlankRowsTotal: snapJobsHealth.blankRowsTotal,
      },
      rowAlignmentDrift: {
        confirmed: confirmedDrift,
        pipeline: pipelineDrift,
        inputs: {
          employeesCount: empRes.rows.length,
          outgoingItemsCount: outRes.rows.length,
          contractorEntriesCount: contrRes.rows.length,
          nbToFindCount: nbRes.rows.length,
          budgetItemsCount: budRes.rows.length,
          cashAdjustmentsCount: cashAdjRes.rows.length,
          cashBankBalancesCount: cashBalRes.rows.length,
          ...inputAlignment,
        },
      },
      errorCells: errTracker.toSummary(errorCheckB3B4),
      wipedFormulas,
      tabShapes: {
        clientTabs: clientTabShapes,
        masterTabs: masterTabShapes,
      },
    };
  });

  const fleetTotals = {
    clientsScanned: clientReports.length,
    clientsWithLiveClientSheet: clientReports.filter((c) => c.sheetAccess.clientSheetAccessible).length,
    clientsWithLiveMasterSheet: clientReports.filter((c) => c.sheetAccess.masterSheetAccessible).length,
    clientsWithFormatV2Snapshot: clientReports.filter((c) => c.snapshot.found && c.snapshot.formatVersion === 2).length,
    clientsWithPulseJobsBloatOver1000: clientReports.filter((c) => c.pulseJobsHealth.exceeds1000Rows).length,
    totalPulseJobsRows: clientReports.reduce((acc, c) => acc + c.pulseJobsHealth.totalRows, 0),
    totalPulseJobsBlankRows: clientReports.reduce((acc, c) => acc + c.pulseJobsHealth.blankRowsTotal, 0),
    totalRowAlignmentDriftEvents: clientReports.reduce((acc, c) => {
      const dc = c.rowAlignmentDrift.confirmed;
      const dp = c.rowAlignmentDrift.pipeline;
      return (
        acc +
        dc.shiftedRowCount +
        dc.missingInDbCount +
        dc.missingInSheetCount +
        dc.orphanChildRowsCount +
        dp.shiftedRowCount +
        dp.missingInDbCount +
        dp.missingInSheetCount +
        dp.orphanChildRowsCount
      );
    }, 0),
    totalCriticalErrorCells: clientReports.reduce((acc, c) => acc + c.errorCells.criticalCount, 0),
    totalWarningErrorCells: clientReports.reduce((acc, c) => acc + c.errorCells.warningCount, 0),
    totalWipedFormulaDefinitions: clientReports.reduce((acc, c) => acc + c.wipedFormulas.liveDefinitionWipes, 0),
    totalWipedFormulaValues: clientReports.reduce((acc, c) => acc + c.wipedFormulas.liveValueWipes, 0),
  };

  const summary = {
    schemaVersion: "1.0.0",
    generatedAt: new Date().toISOString(),
    readOnlyVerified: true,
    clientEnumeration: {
      totalRowsInClientsTable: allClients.length,
      activeByIsActiveClientRow,
      activeByStatusLive,
      excludedClients,
    },
    fleetTotals,
    clients: clientReports,
  };

  const jsonText = JSON.stringify(summary, null, 2);
  const mdText = buildMarkdownReport(summary);

  const knownSecrets = collectKnownSecretsForLeakGuard();
  assertNoSecretsOrPiiLeak(jsonText, knownSecrets, allRawSheetIds);
  assertNoSecretsOrPiiLeak(mdText, knownSecrets, allRawSheetIds);

  fs.mkdirSync(outDir, { recursive: true });
  const jsonPath = path.join(outDir, "r1_health_snapshot_summary.json");
  const mdPath = path.join(outDir, "R1_13_CLIENT_HEALTH_SCAN.md");
  fs.writeFileSync(jsonPath, `${jsonText}\n`, "utf8");
  fs.writeFileSync(mdPath, mdText, "utf8");

  console.log(`[R1 Health Scan] Completed successfully.`);
  console.log(`  JSON: ${jsonPath}`);
  console.log(`  MD:   ${mdPath}`);
  console.log(`  Fleet Totals: ${JSON.stringify(fleetTotals)}`);

  process.exit(0);
}

main().catch((err) => {
  console.error("[R1 Health Scan] FATAL:", err?.stack || err?.message || err);
  process.exit(1);
});
