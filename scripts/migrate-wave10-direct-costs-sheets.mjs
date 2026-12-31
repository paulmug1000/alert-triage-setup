/**
 * ============================================================================
 * PULSE CLI — WAVE 10 UNIFIED DUAL DIRECT COSTS SHEET MIGRATION (`v9.1` -> `v10.0`)
 * ============================================================================
 * Coordinated upgrade of paired Client Google Sheets (`AGENTS.md` Rules 8, 14, 15, 17):
 *   - Upgrades `KeyInfo` (`A1 = "v10.0"`, `D8`, `D9 = "OK"`, `D11`, `D12`, `D13 = ""`)
 *   - Upgrades `Confirmed` & `Pipeline` headers & row formulas (`Cols K, M, N, O, Q, AH`)
 *   - Upgrades `Performance` (`R30`, `R31`, `R41`) & `Outgoings` (`R111`) formulas
 *   - Applies column auto-hiding (`Col M` always; `N:O` when `job_costing_pct = 0`;
 *     `K`/`Q` when disabled & zero data)
 *   - Strictly defaults to `--dry-run` (0 Google Sheet writes, 0 Supabase writes).
 *   - Requires explicit `--apply` to mutate; deploy to `--client "APPTEST"` first!
 *
 * Usage:
 *   node --env-file=.env.local scripts/migrate-wave10-direct-costs-sheets.mjs --client "APPTEST"
 *   node --env-file=.env.local scripts/migrate-wave10-direct-costs-sheets.mjs --client "APPTEST" --apply
 *   node --env-file=.env.local scripts/migrate-wave10-direct-costs-sheets.mjs --all
 * ============================================================================
 */

import fs from "node:fs";
import path from "node:path";
import { WAVE10_TEMPLATE_VERSION, resolveDirectCostsSettings } from "../services/calcEngine/wave10DirectCostsVersion.js";
import {
  WAVE10_JOB_COL_HEADERS,
  WAVE10_PERFORMANCE_LABEL_FORMULAS,
  buildWave10CalcsContractorRollupFormula,
  buildWave10ConfCalcsEpFormula,
  buildWave10ConfCalcsEuFormula,
  buildWave10JobRowFormulas,
  buildWave10OutgoingsR9Formula,
  buildWave10OutgoingsR111Formula,
  buildWave10PerformanceR30Formula,
  buildWave10PerformanceR31Formula,
  buildWave10PerformanceR41Formula,
  resolveWave10JobColumnVisibility,
  rewriteCalcsIncomeFormulaToPassthroughColQ,
} from "../services/sheetBridge/wave10SheetFormulas.js";

const DEFAULT_CLIENT_TEMPLATE_ID = "1KE0CRs8a92WMzyxy6rMZtr6d9D7cGMpUB3YLV89xjno";
const SHEET_ERROR_RE = /^#(REF!|NAME\?|VALUE!|N\/A|DIV\/0!|ERROR!|NUM!|NULL!)(?:\s|$)/;

const FY_MONTH_BANDS = [
  { startCol: "G", count: 12 },
  { startCol: "V", count: 12 },
  { startCol: "AK", count: 12 },
];

function colLetterToIdx0(colLetter) {
  let idx1 = 0;
  for (const ch of String(colLetter).toUpperCase()) idx1 = idx1 * 26 + (ch.charCodeAt(0) - 64);
  return idx1 - 1;
}

function colIdx0ToLetter(col0) {
  let n = col0 + 1;
  let out = "";
  while (n > 0) {
    const rem = (n - 1) % 26;
    out = String.fromCharCode(65 + rem) + out;
    n = Math.floor((n - 1) / 26);
  }
  return out;
}

function buildMonthColLetters36() {
  const cols = [];
  for (const b of FY_MONTH_BANDS) {
    const s = colLetterToIdx0(b.startCol);
    for (let i = 0; i < b.count; i++) cols.push(colIdx0ToLetter(s + i));
  }
  return cols;
}

function loadEnvLocalIfNeeded() {
  if (process.env.SUPABASE_URL && process.env.SUPABASE_SERVICE_ROLE_KEY) return;
  for (const fp of [path.join(process.cwd(), ".env.local"), path.join(process.cwd(), "pulse-management-system", ".env.local")]) {
    if (!fs.existsSync(fp)) continue;
    for (const line of fs.readFileSync(fp, "utf8").split(/\r?\n/)) {
      const t = line.trim();
      if (!t || t.startsWith("#")) continue;
      const eq = t.indexOf("=");
      if (eq <= 0) continue;
      const k = t.slice(0, eq).trim();
      let v = t.slice(eq + 1).trim();
      if ((v.startsWith('"') && v.endsWith('"')) || (v.startsWith("'") && v.endsWith("'"))) v = v.slice(1, -1);
      if (!process.env[k]) process.env[k] = v;
    }
    break;
  }
}

function findFormulaErrors(values = []) {
  const errs = [];
  for (let r = 0; r < values.length; r++) {
    const row = Array.isArray(values[r]) ? values[r] : [];
    for (let c = 0; c < row.length; c++) {
      const s = String(row[c] ?? "").trim();
      if (SHEET_ERROR_RE.test(s)) errs.push({ row: r + 1, col: c + 1, val: s });
    }
  }
  return errs;
}

function parseArgs(argv) {
  const opts = { apply: false, all: false, template: false, client: null };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === "--apply") opts.apply = true;
    else if (a === "--dry-run") opts.apply = false;
    else if (a === "--all") opts.all = true;
    else if (a === "--template") opts.template = true;
    else if (a === "--client" && argv[i + 1]) opts.client = String(argv[++i]).trim();
  }
  return opts;
}

async function main() {
  loadEnvLocalIfNeeded();
  const opts = parseArgs(process.argv.slice(2));
  if (!opts.all && !opts.template && !opts.client) {
    console.log("Usage: node --env-file=.env.local scripts/migrate-wave10-direct-costs-sheets.mjs (--client <name> | --template | --all) [--apply]");
    process.exit(1);
  }

  const { getSupabaseAdmin } = await import("../services/supabaseClient.js");
  const { getPrimaryRawGoogleClients } = await import("../services/sheetsClient.js");
  const { loadTenantKeyInfo } = await import("../services/tenantKeyInfoService.js");
  const sb = getSupabaseAdmin();
  if (!sb) throw new Error("Supabase not configured.");

  const targets = [];
  if (opts.template) {
    targets.push({
      label: "CLIENT_TEMPLATE",
      clientId: null,
      sheetId: process.env.CLIENT_TEMPLATE_SHEET_ID || DEFAULT_CLIENT_TEMPLATE_ID,
      dcCfg: { useDirectContractorCosts: false, useDirectPassthroughCosts: false, jobCostingPct: 0 },
    });
  } else {
    let q = sb.from("clients").select("id, client_name, client_sheet_id, status").neq("status", "archived");
    if (opts.client) q = q.eq("client_name", opts.client);
    const { data: clients, error } = await q.order("client_name", { ascending: true });
    if (error) throw new Error(`Failed loading clients: ${error.message}`);
    for (const c of clients || []) {
      if (!c.client_sheet_id) continue;
      const tki = await loadTenantKeyInfo(c.id, { supabase: sb, bypassCache: true }).catch(() => null);
      targets.push({
        label: c.client_name,
        clientId: c.id,
        sheetId: c.client_sheet_id,
        dcCfg: resolveDirectCostsSettings(tki || {}),
      });
    }
  }

  const { rawSheets: sheets } = getPrimaryRawGoogleClients();
  const monthCols36 = buildMonthColLetters36();
  console.log(`\nWave 10 Sheet Formula Migration (${opts.apply ? "APPLY" : "DRY-RUN"}) — ${targets.length} target(s)\n`);

  for (const t of targets) {
    const meta = await sheets.spreadsheets.get({
      spreadsheetId: t.sheetId,
      fields: "sheets(properties(sheetId,title,gridProperties(rowCount)))",
    });
    const sheetByTitle = new Map((meta.data.sheets || []).map((s) => [s.properties.title, s.properties]));
    const updates = [];
    const dimRequests = [];

    // 1. KeyInfo upgrades
    if (sheetByTitle.has("KeyInfo")) {
      updates.push(
        { range: "KeyInfo!A1", values: [[WAVE10_TEMPLATE_VERSION]] },
        { range: "KeyInfo!C8:D8", values: [["Use direct contractor costs?", t.dcCfg.useDirectContractorCosts ? "Yes" : "No"]] },
        { range: "KeyInfo!D9", values: [["OK"]] },
        { range: "KeyInfo!C11:D11", values: [["Use direct pass-through costs?", t.dcCfg.useDirectPassthroughCosts ? "Yes" : "No"]] },
        { range: "KeyInfo!C12:D12", values: [["Job costing %", t.dcCfg.jobCostingPct]] },
        { range: "KeyInfo!C13:D13", values: [["", ""]] },
      );
    }

    // 2. Confirmed & Pipeline headers, row formulas & column visibility
    for (const tabName of ["Confirmed", "Pipeline"]) {
      const props = sheetByTitle.get(tabName);
      if (!props) continue;
      const sampleRes = await sheets.spreadsheets.values.batchGet({
        spreadsheetId: t.sheetId,
        ranges: [`${tabName}!K2:K500`, `${tabName}!Q2:Q500`, `${tabName}!AG2:AG500`],
        valueRenderOption: "UNFORMATTED_VALUE",
      });
      const kVals = sampleRes.data.valueRanges?.[0]?.values || [];
      const qVals = sampleRes.data.valueRanges?.[1]?.values || [];
      const hasK = kVals.some((r) => Math.abs(Number(r?.[0]) || 0) > 0.005);
      const hasQ = qVals.some((r) => Math.abs(Number(r?.[0]) || 0) > 0.005);
      const maxRow = Math.min(200, Math.max(20, (sampleRes.data.valueRanges?.[2]?.values?.length || 0) + 1));

      updates.push(
        { range: `${tabName}!K1`, values: [[WAVE10_JOB_COL_HEADERS[10]]] },
        { range: `${tabName}!M1`, values: [[WAVE10_JOB_COL_HEADERS[12]]] },
        { range: `${tabName}!N1`, values: [[WAVE10_JOB_COL_HEADERS[13]]] },
        { range: `${tabName}!O1`, values: [[WAVE10_JOB_COL_HEADERS[14]]] },
        { range: `${tabName}!Q1`, values: [[WAVE10_JOB_COL_HEADERS[16]]] },
        { range: `${tabName}!AH1`, values: [[WAVE10_JOB_COL_HEADERS[33]]] },
      );

      const nCol = [];
      const oCol = [];
      const ahCol = [];
      for (let r = 2; r <= maxRow; r++) {
        const f = buildWave10JobRowFormulas(r);
        nCol.push([f.equivContractorFormula]);
        oCol.push([f.contractorCheckFormula]);
        ahCol.push([f.totalDirectCostsFormula]);
      }
      updates.push(
        { range: `${tabName}!N2:N${maxRow}`, values: nCol },
        { range: `${tabName}!O2:O${maxRow}`, values: oCol },
        { range: `${tabName}!AH2:AH${maxRow}`, values: ahCol },
      );

      const vis = resolveWave10JobColumnVisibility({
        useDirectContractorCosts: t.dcCfg.useDirectContractorCosts,
        useDirectPassthroughCosts: t.dcCfg.useDirectPassthroughCosts,
        jobCostingPct: t.dcCfg.jobCostingPct,
        hasNonZeroColK: hasK,
        hasNonZeroColQ: hasQ,
      });
      for (const c0 of vis.hideCols0) {
        dimRequests.push({
          updateDimensionProperties: {
            range: { sheetId: props.sheetId, dimension: "COLUMNS", startIndex: c0, endIndex: c0 + 1 },
            properties: { hiddenByUser: true },
            fields: "hiddenByUser",
          },
        });
      }
      for (const c0 of vis.showCols0) {
        dimRequests.push({
          updateDimensionProperties: {
            range: { sheetId: props.sheetId, dimension: "COLUMNS", startIndex: c0, endIndex: c0 + 1 },
            properties: { hiddenByUser: false },
            fields: "hiddenByUser",
          },
        });
      }
    }

    // 3. ConfCalcs, PipeCalcs & Calcs (`Income` deducts Col Q only; Calcs!JZ:KA track Col K contractor costs)
    if (sheetByTitle.has("ConfCalcs") || sheetByTitle.has("PipeCalcs") || sheetByTitle.has("Calcs")) {
      const fRanges = [];
      if (sheetByTitle.has("ConfCalcs")) fRanges.push("ConfCalcs!EP2:EP200", "ConfCalcs!EU2:EU200", "ConfCalcs!IW2:JC2");
      if (sheetByTitle.has("PipeCalcs")) fRanges.push("PipeCalcs!EP2:EP200", "PipeCalcs!IW2:JC2");
      if (sheetByTitle.has("Calcs")) fRanges.push("Calcs!F2:F37", "Calcs!H2:H37", "Calcs!L2:L37", "Calcs!N2:N37");
      const fRes = await sheets.spreadsheets.values.batchGet({
        spreadsheetId: t.sheetId,
        ranges: fRanges,
        valueRenderOption: "FORMULA",
      });
      const byRange = new Map((fRes.data.valueRanges || []).map((vr) => [String(vr.range || "").split("!")[0] + "!" + String(vr.range || "").split("!")[1]?.split(":")[0], vr.values || []]));
      if (sheetByTitle.has("ConfCalcs")) {
        const epRows = Array.from({ length: 199 }, (_, i) => [buildWave10ConfCalcsEpFormula(i + 2)]);
        const euRows = Array.from({ length: 199 }, (_, i) => [buildWave10ConfCalcsEuFormula(i + 2)]);
        updates.push(
          { range: "ConfCalcs!EP2:EP200", values: epRows },
          { range: "ConfCalcs!EU2:EU200", values: euRows },
        );
        const iwJc = byRange.get("ConfCalcs!IW2")?.[0] || [];
        if (iwJc.length > 0) {
          updates.push({ range: "ConfCalcs!IW2:JC2", values: [iwJc.map(rewriteCalcsIncomeFormulaToPassthroughColQ)] });
        }
      }
      if (sheetByTitle.has("PipeCalcs")) {
        const epRows = Array.from({ length: 199 }, (_, i) => [buildWave10ConfCalcsEpFormula(i + 2)]);
        updates.push({ range: "PipeCalcs!EP2:EP200", values: epRows });
        const iwJc = byRange.get("PipeCalcs!IW2")?.[0] || [];
        if (iwJc.length > 0) {
          updates.push({ range: "PipeCalcs!IW2:JC2", values: [iwJc.map(rewriteCalcsIncomeFormulaToPassthroughColQ)] });
        }
      }
      if (sheetByTitle.has("Calcs")) {
        const fCol = byRange.get("Calcs!F2") || [];
        const hCol = byRange.get("Calcs!H2") || [];
        const lCol = byRange.get("Calcs!L2") || [];
        const nCol = byRange.get("Calcs!N2") || [];
        if (fCol.length > 0) updates.push({ range: `Calcs!F2:F${fCol.length + 1}`, values: fCol.map((r) => [rewriteCalcsIncomeFormulaToPassthroughColQ(r?.[0] ?? "")]) });
        if (hCol.length > 0) updates.push({ range: `Calcs!H2:H${hCol.length + 1}`, values: hCol.map((r) => [rewriteCalcsIncomeFormulaToPassthroughColQ(r?.[0] ?? "")]) });
        if (lCol.length > 0) updates.push({ range: `Calcs!L2:L${lCol.length + 1}`, values: lCol.map((r) => [rewriteCalcsIncomeFormulaToPassthroughColQ(r?.[0] ?? "")]) });
        if (nCol.length > 0) updates.push({ range: `Calcs!N2:N${nCol.length + 1}`, values: nCol.map((r) => [rewriteCalcsIncomeFormulaToPassthroughColQ(r?.[0] ?? "")]) });
        updates.push({ range: "Calcs!JZ1:KA1", values: [["Confirmed contractor costs (Wave 10)", "Pipeline contractor costs @ % (Wave 10)"]] });
        if (nCol.length > 0) updates.push({ range: `Calcs!JZ2:JZ${nCol.length + 1}`, values: nCol.map((r, i) => [buildWave10CalcsContractorRollupFormula(r?.[0] ?? "", { row1: i + 2, isPipeline: false })]) });
        if (hCol.length > 0) updates.push({ range: `Calcs!KA2:KA${hCol.length + 1}`, values: hCol.map((r, i) => [buildWave10CalcsContractorRollupFormula(r?.[0] ?? "", { row1: i + 2, isPipeline: true })]) });
      }
    }

    // 4. Performance labels + R30, R31, R41 & Outgoings R9 + R111
    if (sheetByTitle.has("Performance")) {
      for (const [cell, formulaOrLabel] of Object.entries(WAVE10_PERFORMANCE_LABEL_FORMULAS)) {
        updates.push({ range: `Performance!${cell}`, values: [[formulaOrLabel]] });
      }
      for (const col of monthCols36) {
        updates.push(
          { range: `Performance!${col}30`, values: [[buildWave10PerformanceR30Formula(col)]] },
          { range: `Performance!${col}31`, values: [[buildWave10PerformanceR31Formula(col)]] },
          { range: `Performance!${col}41`, values: [[buildWave10PerformanceR41Formula(col)]] },
        );
      }
    }
    if (sheetByTitle.has("Dashboard")) {
      updates.push({ range: "Dashboard!A13", values: [['=IF(OR(KeyInfo!$B$15="Income",KeyInfo!$D$11="No"),"Hide",Performance!A30)']] });
    }
    if (sheetByTitle.has("Outgoings")) {
      for (let mi = 0; mi < monthCols36.length; mi++) {
        const col = monthCols36[mi];
        updates.push(
          { range: `Outgoings!${col}9`, values: [[buildWave10OutgoingsR9Formula(mi + 1)]] },
          { range: `Outgoings!${col}111`, values: [[buildWave10OutgoingsR111Formula(col)]] },
        );
      }
    }

    console.log(
      `  [${t.label}] sheet=${t.sheetId.slice(0, 10)}... contr=${t.dcCfg.useDirectContractorCosts} pt=${t.dcCfg.useDirectPassthroughCosts} jcPct=${t.dcCfg.jobCostingPct} | ${updates.length} range update(s), ${dimRequests.length} col-visibility request(s)`
    );

    if (opts.apply) {
      await sheets.spreadsheets.values.batchUpdate({
        spreadsheetId: t.sheetId,
        requestBody: { valueInputOption: "USER_ENTERED", data: updates },
      });
      if (dimRequests.length > 0) {
        await sheets.spreadsheets.batchUpdate({
          spreadsheetId: t.sheetId,
          requestBody: { requests: dimRequests },
        });
      }
      const errScan = await sheets.spreadsheets.values.batchGet({
        spreadsheetId: t.sheetId,
        ranges: ["KeyInfo!A1:F20", "Performance!G29:AX43", "Outgoings!G111:AX111"].filter((r) => sheetByTitle.has(r.split("!")[0])),
        valueRenderOption: "FORMATTED_VALUE",
      });
      const errs = (errScan.data.valueRanges || []).flatMap((vr) => findFormulaErrors(vr.values || []));
      if (errs.length > 0) {
        console.error(`    ERROR tokens found on ${t.label}:`, errs.slice(0, 10));
        process.exitCode = 1;
      } else {
        console.log(`    OK — 0 formula error tokens verified on ${t.label}.`);
      }
    }
  }
  console.log(`\nDone (${opts.apply ? "applied" : "dry-run only — 0 writes performed"}).\n`);
}

main()
  .then(() => process.exit(process.exitCode || 0))
  .catch((err) => {
    console.error("FATAL:", err?.message || err);
    process.exit(1);
  });
