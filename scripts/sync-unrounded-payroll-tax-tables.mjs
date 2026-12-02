/**
 * ============================================================================
 * PULSE STAGE SCRIPT: SYNC UNROUNDED PAYROLL TAX TABLES (CLIENT SHEETS + DB)
 * ============================================================================
 * Propagates canonical unrounded UK payroll tax thresholds (`KeyInfo!A77:S105`)
 * from Master Template (`Info!A59:S87` via IMPORTRANGE) to:
 *   1. Every real Google Client Sheet (`KeyInfo!A77:S105` + `[$£-809]#,##0.00` format)
 *   2. Supabase `tenant_key_info.payroll_tax_tables`
 *   3. Supabase `pulse_financial_configs.client_key_info_grid` (rows 77..105)
 *   4. Supabase `pulse_sheet_bridge_baselines.tabs.KeyInfo.values` (without altering `drive_version`)
 *   5. Pure-relational financial recomputation (`recalculateClientPureRelational`)
 *
 * Defaults strictly to `--dry-run` (Rule 15). Pass `--apply` to mutate live targets.
 *
 * Usage:
 *   node --env-file=.env.local scripts/sync-unrounded-payroll-tax-tables.mjs
 *   node --env-file=.env.local scripts/sync-unrounded-payroll-tax-tables.mjs --client "Eleven"
 *   node --env-file=.env.local scripts/sync-unrounded-payroll-tax-tables.mjs --apply
 * ============================================================================
 */

import fs from "node:fs";
import path from "node:path";

const MASTER_TEMPLATE_SHEET_ID = "1Kt0dRbMCd0jgTxBU5uwVMlVN75CIc7YtVJQHnYMR61w";
const TAX_BLOCK_ROWS = 29; // KeyInfo rows 77..105 (0-based grid rows 76..104)
const TAX_BLOCK_COLS = 19; // KeyInfo cols A..S (0-based cols 0..18)
const TAX_START_ROW0 = 76;

function loadEnvLocalIfNeeded() {
  if (process.env.SUPABASE_URL && process.env.SUPABASE_SERVICE_ROLE_KEY) return;
  const candidates = [
    path.join(process.cwd(), ".env.local"),
    path.join(process.cwd(), "pulse-management-system", ".env.local"),
  ];
  for (const filePath of candidates) {
    if (!fs.existsSync(filePath)) continue;
    const raw = fs.readFileSync(filePath, "utf8");
    for (const line of raw.split(/\r?\n/)) {
      const trimmed = line.trim();
      if (!trimmed || trimmed.startsWith("#")) continue;
      const eq = trimmed.indexOf("=");
      if (eq <= 0) continue;
      const key = trimmed.slice(0, eq).trim();
      let val = trimmed.slice(eq + 1).trim();
      if ((val.startsWith('"') && val.endsWith('"')) || (val.startsWith("'") && val.endsWith("'"))) {
        val = val.slice(1, -1);
      }
      if (!process.env[key]) process.env[key] = val;
    }
    break;
  }
}

function parseArgs(argv) {
  const opts = { apply: false, dryRun: true, client: null };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === "--apply") {
      opts.apply = true;
      opts.dryRun = false;
    } else if (a === "--dry-run") {
      opts.apply = false;
      opts.dryRun = true;
    } else if (a.startsWith("--client=")) {
      opts.client = a.slice("--client=".length).trim();
    } else if (a === "--client" && argv[i + 1]) {
      opts.client = String(argv[++i]).trim();
    }
  }
  return opts;
}

function normalizeRectangularBlock(rows, numRows = TAX_BLOCK_ROWS, numCols = TAX_BLOCK_COLS) {
  const out = [];
  for (let r = 0; r < numRows; r++) {
    const srcRow = Array.isArray(rows?.[r]) ? rows[r] : [];
    const destRow = [];
    for (let c = 0; c < numCols; c++) {
      const v = srcRow[c];
      destRow.push(v === undefined || v === null ? "" : v);
    }
    out.push(destRow);
  }
  return out;
}

function valuesEqual(a, b) {
  const va = a === undefined || a === null ? "" : a;
  const vb = b === undefined || b === null ? "" : b;
  if (typeof va === "number" && typeof vb === "number") {
    return Math.abs(va - vb) <= 1e-12;
  }
  return va === vb;
}

function countMatrixDiffs(actualBlock, canonicalBlock) {
  let diffs = 0;
  for (let r = 0; r < TAX_BLOCK_ROWS; r++) {
    for (let c = 0; c < TAX_BLOCK_COLS; c++) {
      if (!valuesEqual(actualBlock?.[r]?.[c], canonicalBlock?.[r]?.[c])) {
        diffs++;
      }
    }
  }
  return diffs;
}

function validateCanonicalTaxBlock(block) {
  const expectedHdr = ["26a", "26b", "26c", "27a", "27b", "27c", "28a", "28b", "28c"];
  for (let i = 0; i < expectedHdr.length; i++) {
    if (String(block[0]?.[1 + i] ?? "").trim() !== expectedHdr[i]) {
      throw new Error(`Canonical Master Template KeyInfo!A77 header mismatch at col ${i + 1}: ${block[0]?.[1 + i]}`);
    }
  }
  const checks = [
    ["R80D eeNicMaxMain", block[3]?.[3], 251.28],
    ["R96B payePersonalAllowance", block[19]?.[1], 1047.5],
    ["R97B payeBasicLimit", block[20]?.[1], 50270 / 12],
    ["R97D payeBasicTaxMax", block[20]?.[3], (50270 / 12 - 12570 / 12) * 0.2],
    ["R98B payeHigherLimit", block[21]?.[1], 125140 / 12],
    ["R98D payeHigherTaxMax", block[21]?.[3], (125140 / 12 - 50270 / 12) * 0.4],
    ["R100B payeTaperStart", block[23]?.[1], 100000 / 12],
    ["R101B payeTaperEnd", block[24]?.[1], 125140 / 12],
    ["R101D payeTaperMaxReduction", block[24]?.[3], 1047.5],
  ];
  for (const [label, actual, expected] of checks) {
    if (typeof actual !== "number" || Math.abs(actual - expected) > 1e-6) {
      throw new Error(`Canonical Master Template invariant failed for ${label}: actual=${actual}, expected=${expected}`);
    }
  }
}

function patchKeyInfoGridBlock(existingGrid, canonicalBlock) {
  const nextGrid = Array.isArray(existingGrid) ? existingGrid.map((r) => (Array.isArray(r) ? [...r] : [])) : [];
  while (nextGrid.length < TAX_START_ROW0 + TAX_BLOCK_ROWS) nextGrid.push([]);
  let changedCells = 0;
  for (let r = 0; r < TAX_BLOCK_ROWS; r++) {
    const r0 = TAX_START_ROW0 + r;
    const row = Array.isArray(nextGrid[r0]) ? [...nextGrid[r0]] : [];
    while (row.length < TAX_BLOCK_COLS) row.push("");
    for (let c = 0; c < TAX_BLOCK_COLS; c++) {
      if (!valuesEqual(row[c], canonicalBlock[r][c])) {
        changedCells++;
        row[c] = canonicalBlock[r][c];
      }
    }
    nextGrid[r0] = row;
  }
  return { nextGrid, changedCells };
}

function canonicalizeJson(val) {
  if (Array.isArray(val)) return val.map(canonicalizeJson);
  if (val && typeof val === "object") {
    const out = {};
    for (const k of Object.keys(val).sort()) {
      out[k] = canonicalizeJson(val[k]);
    }
    return out;
  }
  return val;
}

function stableJsonEqual(a, b) {
  return JSON.stringify(canonicalizeJson(a || {})) === JSON.stringify(canonicalizeJson(b || {}));
}

async function main() {
  loadEnvLocalIfNeeded();
  const opts = parseArgs(process.argv.slice(2));
  const { getPrimaryRawGoogleClients } = await import("../services/sheetsClient.js");
  const { getSupabaseAdmin } = await import("../services/supabaseClient.js");
  const {
    extractPayrollTaxTablesFromKeyInfoGrid,
    invalidateTenantKeyInfoCache,
  } = await import("../services/tenantKeyInfoService.js");
  const { buildKeyInfoPayrollCurrencyFormatRequests } = await import("../services/masterEngineAdminService.js");
  const { recalculateClientPureRelational } = await import("../services/calcEngine/pureRelationalCalcEngine.js");
  const { invalidatePmaClientCache } = await import("../services/cacheService.js");
  const { invalidateClientNativeCalcCache } = await import("../services/nativeClientCalcService.js");

  const { rawSheets } = getPrimaryRawGoogleClients();
  const supabase = getSupabaseAdmin();
  if (!supabase) throw new Error("Supabase admin client unavailable.");

  // 1. Read canonical unrounded KeyInfo!A77:S105 from Master Template
  const tplResp = await rawSheets.spreadsheets.values.get({
    spreadsheetId: MASTER_TEMPLATE_SHEET_ID,
    range: "KeyInfo!A77:S105",
    valueRenderOption: "UNFORMATTED_VALUE",
  });
  const canonicalBlock = normalizeRectangularBlock(tplResp.data?.values || []);
  validateCanonicalTaxBlock(canonicalBlock);

  const syntheticGrid = Array.from({ length: TAX_START_ROW0 }, () => []).concat(canonicalBlock);
  const canonicalTaxTables = extractPayrollTaxTablesFromKeyInfoGrid(syntheticGrid);

  // 2. Load client inventory & Supabase rows with explicit columns
  const [clientsRes, tkiRes, cfgRes, baseRes] = await Promise.all([
    supabase
      .from("clients")
      .select("id, client_name, status, client_mode, master_mode, phase9_calc_mode, client_sheet_id, master_sheet_id")
      .order("client_name"),
    supabase.from("tenant_key_info").select("client_id, payroll_tax_tables"),
    supabase.from("pulse_financial_configs").select("client_id, client_key_info_grid"),
    supabase.from("pulse_sheet_bridge_baselines").select("client_id, tabs"),
  ]);

  if (clientsRes.error) throw new Error(`Failed loading clients: ${clientsRes.error.message}`);
  if (tkiRes.error) throw new Error(`Failed loading tenant_key_info: ${tkiRes.error.message}`);
  if (cfgRes.error) throw new Error(`Failed loading pulse_financial_configs: ${cfgRes.error.message}`);
  if (baseRes.error) throw new Error(`Failed loading pulse_sheet_bridge_baselines: ${baseRes.error.message}`);

  const tkiByClient = new Map((tkiRes.data || []).map((r) => [r.client_id, r]));
  const cfgByClient = new Map((cfgRes.data || []).map((r) => [r.client_id, r]));
  const baseByClient = new Map((baseRes.data || []).map((r) => [r.client_id, r]));

  const targetFilter = opts.client ? opts.client.toLowerCase() : null;
  const targets = (clientsRes.data || []).filter(
    (c) => !targetFilter || String(c.client_name || "").toLowerCase() === targetFilter
  );

  const reportRows = [];
  let errorCount = 0;

  for (const client of targets) {
    const cid = client.id;
    const isRealClientSheet = Boolean(client.client_sheet_id && !String(client.client_sheet_id).startsWith("sb-"));
    let sheetDiffs = 0;
    let sheetFmtUpdates = 0;
    let tkiNeedsUpdate = false;
    let cfgDiffs = 0;
    let baselineDiffs = 0;
    let recomputed = false;
    let clientErr = "";

    try {
      // A. Real Google Client Sheet check & optional apply
      if (isRealClientSheet) {
        const [fResp, uResp, metaResp] = await Promise.all([
          rawSheets.spreadsheets.values.get({
            spreadsheetId: client.client_sheet_id,
            range: "KeyInfo!A77:S105",
            valueRenderOption: "FORMULA",
          }),
          rawSheets.spreadsheets.values.get({
            spreadsheetId: client.client_sheet_id,
            range: "KeyInfo!A77:S105",
            valueRenderOption: "UNFORMATTED_VALUE",
          }),
          rawSheets.spreadsheets.get({
            spreadsheetId: client.client_sheet_id,
            ranges: ["KeyInfo!A77:S105"],
            fields: "sheets(properties(sheetId,title),data(rowData(values(userEnteredFormat/numberFormat/pattern))))",
          }),
        ]);

        const formulaRows = fResp.data?.values || [];
        for (let r = 0; r < formulaRows.length; r++) {
          for (let col = 0; col < (formulaRows[r] || []).length; col++) {
            const v = formulaRows[r][col];
            if (typeof v === "string" && v.startsWith("=")) {
              throw new Error(`Unexpected formula inside KeyInfo!A77:S105 at R${77 + r}C${col + 1}: ${v}`);
            }
          }
        }

        const actualBlock = normalizeRectangularBlock(uResp.data?.values || []);
        for (let i = 0; i < 9; i++) {
          const expectedHdr = String(canonicalBlock[0]?.[1 + i] ?? "");
          const actualHdr = String(actualBlock[0]?.[1 + i] ?? "");
          if (actualHdr !== expectedHdr) {
            throw new Error(`Header mismatch at R77C${2 + i}: found="${actualHdr}", expected="${expectedHdr}"`);
          }
        }

        sheetDiffs = countMatrixDiffs(actualBlock, canonicalBlock);

        const kiSheet = metaResp.data?.sheets?.[0];
        const sheetId = kiSheet?.properties?.sheetId;
        const rowData = kiSheet?.data?.[0]?.rowData || [];
        const fmtReqs = buildKeyInfoPayrollCurrencyFormatRequests(sheetId);
        const targetCurrencyReqs = fmtReqs.filter((req) => {
          const rIdx = req.repeatCell.range.startRowIndex - TAX_START_ROW0;
          const cIdx = req.repeatCell.range.startColumnIndex;
          const pat = rowData[rIdx]?.values?.[cIdx]?.userEnteredFormat?.numberFormat?.pattern || "";
          return pat !== "[$£-809]#,##0.00";
        });
        sheetFmtUpdates = targetCurrencyReqs.length;

        if (opts.apply) {
          if (sheetDiffs > 0) {
            await rawSheets.spreadsheets.values.update({
              spreadsheetId: client.client_sheet_id,
              range: "KeyInfo!A77:S105",
              valueInputOption: "RAW",
              requestBody: { values: canonicalBlock },
            });
          }
          if (targetCurrencyReqs.length > 0) {
            await rawSheets.spreadsheets.batchUpdate({
              spreadsheetId: client.client_sheet_id,
              requestBody: { requests: targetCurrencyReqs },
            });
          }
        }
      }

      // B. Supabase tenant_key_info.payroll_tax_tables
      const tkiRow = tkiByClient.get(cid);
      tkiNeedsUpdate = Boolean(tkiRow) && !stableJsonEqual(tkiRow.payroll_tax_tables, canonicalTaxTables);
      if (opts.apply && tkiNeedsUpdate) {
        const { error: updErr } = await supabase
          .from("tenant_key_info")
          .update({
            payroll_tax_tables: canonicalTaxTables,
            updated_at: new Date().toISOString(),
          })
          .eq("client_id", cid);
        if (updErr) throw new Error(`tenant_key_info update failed: ${updErr.message}`);
        invalidateTenantKeyInfoCache(client.client_name, cid);
      }

      // C. Supabase pulse_financial_configs.client_key_info_grid
      const cfgRow = cfgByClient.get(cid);
      if (cfgRow && Array.isArray(cfgRow.client_key_info_grid)) {
        const patchedCfg = patchKeyInfoGridBlock(cfgRow.client_key_info_grid, canonicalBlock);
        cfgDiffs = patchedCfg.changedCells;
        if (opts.apply && cfgDiffs > 0) {
          const { error: cfgErr } = await supabase
            .from("pulse_financial_configs")
            .update({
              client_key_info_grid: patchedCfg.nextGrid,
              updated_at: new Date().toISOString(),
            })
            .eq("client_id", cid);
          if (cfgErr) throw new Error(`pulse_financial_configs update failed: ${cfgErr.message}`);
        }
      }

      // D. Supabase pulse_sheet_bridge_baselines.tabs.KeyInfo.values (NEVER touch drive_version)
      const baseRow = baseByClient.get(cid);
      const baseKiVals = baseRow?.tabs?.KeyInfo?.values;
      if (Array.isArray(baseKiVals)) {
        const patchedBase = patchKeyInfoGridBlock(baseKiVals, canonicalBlock);
        baselineDiffs = patchedBase.changedCells;
        if (opts.apply && baselineDiffs > 0) {
          const nextTabs = {
            ...baseRow.tabs,
            KeyInfo: {
              ...baseRow.tabs.KeyInfo,
              values: patchedBase.nextGrid,
            },
          };
          const { error: bErr } = await supabase
            .from("pulse_sheet_bridge_baselines")
            .update({
              tabs: nextTabs,
              updated_at: new Date().toISOString(),
            })
            .eq("client_id", cid);
          if (bErr) throw new Error(`pulse_sheet_bridge_baselines update failed: ${bErr.message}`);
        }
      }

      // E. Recompute & persist pure-relational financials for live pure_relational clients
      if (client.status === "live" && client.phase9_calc_mode === "pure_relational") {
        if (opts.apply) {
          invalidateTenantKeyInfoCache(client.client_name, cid);
          invalidateClientNativeCalcCache();
          await recalculateClientPureRelational({
            clientId: cid,
            clientName: client.client_name,
            persist: true,
          });
          await invalidatePmaClientCache(client.client_sheet_id, client.master_sheet_id).catch(() => { });
          recomputed = true;
        }
      }
    } catch (err) {
      errorCount++;
      clientErr = err?.message || String(err);
    }

    reportRows.push({
      client: client.client_name,
      status: client.status,
      mode: opts.apply ? "APPLIED" : "DRY_RUN",
      sheetDiffs,
      sheetFmtUpdates,
      tkiUpdate: tkiNeedsUpdate ? "YES" : "NO",
      cfgDiffs,
      baselineDiffs,
      recomputed: recomputed ? "YES" : client.status === "live" && client.phase9_calc_mode === "pure_relational" ? "WOULD" : "NO",
      error: clientErr,
    });
  }

  console.log(`\nUnrounded UK Payroll Tax Table Sync (${opts.apply ? "APPLY" : "DRY-RUN"}) — ${targets.length} client(s)\n`);
  console.table(reportRows);
  console.log(`Done: clients=${targets.length}, errors=${errorCount}`);
  if (errorCount > 0) process.exitCode = 1;
}

main()
  .catch((err) => {
    console.error("sync-unrounded-payroll-tax-tables fatal:", err);
    process.exitCode = 1;
  })
  .finally(async () => {
    try {
      const { redisClient } = await import("../services/redisClient.js");
      if (redisClient?.isOpen && typeof redisClient.quit === "function") {
        await redisClient.quit().catch(() => { });
      }
    } catch { }
    process.exit(process.exitCode || 0);
  });
