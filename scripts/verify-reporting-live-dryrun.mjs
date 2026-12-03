/**
 * Read-only Management Reporting Live Fleet Dry-Run Verifier
 *
 * Simulates (100% read-only, zero DB/Sheet/Drive/Slides writes):
 *   1. computeNativeMgmtRepForClient({ persistToSupabase: false, sheets: null, forceMode: "relational" })
 *   2. buildNativeStyledTables(mgmtGrid, DEFAULT_CHART_REFS, templateStyles)
 *   3. renderMgmtRepChartsFromGrid(mgmtGrid) + buildMgmtRepChartIdMapFromGrid(mgmtGrid) + rasterizeSvgToPngBuffer
 *   4. Overhead analysis & Outgoings/Budget/Row-300 transaction context extraction
 * across all active tenants in Supabase.
 *
 * Usage:
 *   node --env-file=.env.local scripts/verify-reporting-live-dryrun.mjs [--month YYYY-MM] [--client "<Name>"]
 */

import { getSupabaseAdmin } from "../services/supabaseClient.js";
import { redisClient } from "../services/redisClient.js";
import { resolveSupabaseSheetContext } from "../services/masterEngineService.js";
import { loadNativeClientTabRecordsBatch } from "../services/nativeClientCalcService.js";
import {
  computeNativeMgmtRepForClient,
  buildNativeStyledTables,
  loadMgmtRepTemplateStyles,
  rasterizeSvgToPngBuffer,
} from "../services/mgmtRepEngine.js";
import {
  renderMgmtRepChartsFromGrid,
  buildMgmtRepChartIdMapFromGrid,
} from "../services/mgmtRepChartRenderer.js";
import {
  DEFAULT_CHART_REFS,
  computeOverheadRightTableAndAnalysis_,
} from "../services/eomTools.js";
import { fetchOverheadTransactionContext_ } from "../services/eomNarrativeService.js";

function parseArgs() {
  const args = process.argv.slice(2);
  let month = "";
  let clientFilter = "";
  for (let i = 0; i < args.length; i++) {
    if (args[i] === "--month" && args[i + 1]) {
      month = String(args[++i]).trim();
    } else if (args[i] === "--client" && args[i + 1]) {
      clientFilter = String(args[++i]).trim().toLowerCase();
    }
  }
  if (!month || !/^\d{4}-\d{2}$/.test(month)) {
    const now = new Date();
    const d = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth() - 1, 1));
    month = `${d.getUTCFullYear()}-${String(d.getUTCMonth() + 1).padStart(2, "0")}`;
  }
  return { month, clientFilter };
}

function scanGridForFatalTokens(tables) {
  const bad = [];
  const formulaErrRe = /#REF!|#NAME\?|#VALUE!|\bNaN\b|\bundefined\b/i;
  for (const tbl of tables || []) {
    for (let r = 0; r < (tbl.rows || []).length; r++) {
      for (let c = 0; c < (tbl.rows[r] || []).length; c++) {
        const text = String(tbl.rows[r][c]?.text ?? "");
        if (formulaErrRe.test(text)) {
          bad.push(`${tbl.code}[${r},${c}]="${text.slice(0, 40)}"`);
        }
      }
    }
  }
  return bad;
}

function inspectOverheadsBlock(mgmtGrid = []) {
  const leftRows = [];
  for (let r0 = 371; r0 <= 492; r0++) {
    const r = mgmtGrid[r0] || [];
    const cat = String(r[0] ?? "").trim();
    if (!cat) continue;
    const isTotal = /^total other expenses/i.test(cat);
    const num = (v) => {
      if (typeof v === "number") return Number.isFinite(v) ? v : 0;
      const s = String(v || "").replace(/[£$€,\s]/g, "").replace(/^\((.*)\)$/, "-$1");
      const n = parseFloat(s);
      return Number.isFinite(n) ? n : 0;
    };
    const isChecked = Boolean(r[5] === true || String(r[5] || "").toUpperCase() === "TRUE");
    leftRows.push({
      sheetRow: r0 + 1,
      category: cat,
      actualNum: num(r[1]),
      budgetNum: num(r[2]),
      checked: isChecked,
      isTotalRow: isTotal,
      isDelivery: false,
    });
  }
  const computed = computeOverheadRightTableAndAnalysis_(leftRows);
  return {
    leftCount: leftRows.filter((r) => !r.isTotalRow).length,
    rightCount: computed.rightRows.length,
    diff: Math.round((computed.analysis?.differenceNum || 0) * 100) / 100,
  };
}

async function main() {
  const { month, clientFilter } = parseArgs();
  const sb = getSupabaseAdmin();
  if (!sb) throw new Error("Supabase admin client unavailable.");

  const [{ data: clientsRows, error: cErr }, templateStyles] = await Promise.all([
    sb.from("clients").select("*").order("client_name", { ascending: true }),
    loadMgmtRepTemplateStyles(),
  ]);
  if (cErr) throw new Error(cErr.message);

  const activeClients = (clientsRows || []).filter((c) => {
    const st = String(c?.metadata?.statusOverride || c?.status || "live").trim().toLowerCase();
    if (["inactive", "archived", "suspended"].includes(st)) return false;
    if (clientFilter && String(c.client_name || "").trim().toLowerCase() !== clientFilter) return false;
    return true;
  });

  console.log(`\n📊 Management Reporting Read-Only Live Dry-Run (${activeClients.length} client(s), month=${month})`);

  const report = [];
  let failures = 0;

  for (const c of activeClients) {
    const clientName = c.client_name;
    try {
      const ctx = await resolveSupabaseSheetContext({ clientName });
      const mgRes = await computeNativeMgmtRepForClient({
        sheets: null,
        clientName,
        clientId: c.id,
        clientSheetId: ctx?.clientSheetId || c.client_sheet_id,
        masterSheetId: ctx?.masterSheetId || c.master_sheet_id,
        reportMonthKey: month,
        persistToSupabase: false,
        forceMode: "relational",
      });

      const grid = mgRes?.mgmtGrid || [];
      if (grid.length < 1450) {
        throw new Error(`MgmtRep grid too short (${grid.length})`);
      }
      const b1 = String(grid[0]?.[1] || "").trim();
      const o2 = Number(grid[1]?.[14] || 0);
      if (!b1 || !Number.isFinite(o2) || o2 <= 0) {
        throw new Error(`Invalid MgmtRep header B1="${b1}" O2="${o2}"`);
      }

      const styledTables = buildNativeStyledTables(grid, DEFAULT_CHART_REFS, templateStyles);
      const nonEmptyTables = styledTables.filter((t) =>
        t.rows.some((row) => row.some((cell) => String(cell?.text || "").trim() !== ""))
      );
      const badTokens = scanGridForFatalTokens(nonEmptyTables);

      const charts = renderMgmtRepChartsFromGrid(grid);
      const idMap = buildMgmtRepChartIdMapFromGrid(grid);
      const badSvgs = [];
      let samplePngBytes = 0;
      for (const ch of charts) {
        const s = String(ch?.svg || "");
        if (!s.startsWith("<svg") || /\bNaN\b|\bundefined\b/i.test(s)) {
          badSvgs.push(ch?.id || "unknown");
        }
        if (ch?.svg && samplePngBytes === 0) {
          const png = rasterizeSvgToPngBuffer(ch.svg, 2);
          samplePngBytes = png?.byteLength || 0;
        }
      }
      if (samplePngBytes < 500) {
        throw new Error(`Rasterized sample chart PNG invalid (${samplePngBytes} bytes)`);
      }

      const [ovSummary, cliRecs, txCtx] = await Promise.all([
        Promise.resolve(inspectOverheadsBlock(grid)),
        loadNativeClientTabRecordsBatch(ctx, ["Outgoings", "Budget"], {
          source: "db",
          valuesOnly: true,
          includeNotes: false,
        }),
        fetchOverheadTransactionContext_(null, {
          clientName,
          masterSheetId: ctx?.masterSheetId,
          clientSheetId: ctx?.clientSheetId,
          reconSheetId: ctx?.reconSheetId,
          reportMonthKey: month,
        }),
      ]);

      const issues = [...badTokens, ...badSvgs.map((id) => `svg:${id}`)];
      if (issues.length > 0) failures++;

      report.push({
        client: clientName,
        b1,
        tables: nonEmptyTables.length,
        charts: `${charts.length} (${idMap.size} ids)`,
        pngKB: Math.round((samplePngBytes / 1024) * 10) / 10,
        ovhRows: `${ovSummary.leftCount}->${ovSummary.rightCount}`,
        outgBud: `${cliRecs?.Outgoings?.values_grid?.length || 0}/${cliRecs?.Budget?.values_grid?.length || 0}`,
        txCount: txCtx?.categorisedTransactions?.length || 0,
        status: issues.length === 0 ? "PASS" : `WARN (${issues[0]})`,
      });
    } catch (err) {
      failures++;
      report.push({
        client: clientName,
        b1: "",
        tables: 0,
        charts: "0",
        pngKB: 0,
        ovhRows: "-",
        outgBud: "-",
        txCount: 0,
        status: `FAIL: ${err.message}`,
      });
    }
  }

  console.table(report);
  console.log(`\nSummary: passed=${activeClients.length - failures}/${activeClients.length}, failures=${failures}, month=${month}`);
  if (redisClient?.isOpen) await redisClient.quit().catch(() => { });
  process.exit(failures > 0 ? 1 : 0);
}

main().catch(async (err) => {
  console.error("Live dry-run failed:", err);
  if (redisClient?.isOpen) await redisClient.quit().catch(() => { });
  process.exit(1);
});
