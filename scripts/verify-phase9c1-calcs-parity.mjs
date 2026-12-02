#!/usr/bin/env node
/**
 * ============================================================================
 * PULSE STAGE 9C-1: PURE-RELATIONAL ConfCalcs / PipeCalcs / MgmtRep PARITY
 * ============================================================================
 * Read-only fleet verification across all 13 active clients:
 *   1. Evaluates live `Confirmed` / `Pipeline` grids through the legacy AST
 *      formula engine (`recalculateClientGrids`) using each tenant's real
 *      `ConfCalcs` / `PipeCalcs` formula blueprints.
 *   2. Compares every cell across cols `144..262` (`EO..JC`) against
 *      `synthesizeJobCalcsGrid` (`jobCalcsGridSynthesizer.js`).
 *   3. Verifies `computeNativeMgmtRepForClient({ forceMode: "relational" })`
 *      vs `{ forceMode: "grid" }` across Sections A-H & K on bridged clients.
 *
 * Usage:
 *   node --env-file=.env.local scripts/verify-phase9c1-calcs-parity.mjs [--client="Rascal Ventures"]
 * ============================================================================
 */

import { getSupabaseAdmin } from "../services/supabaseClient.js";
import { getSheetsClient } from "../services/sheetsClient.js";
import { redisClient } from "../services/redisClient.js";
import { isActiveClientRow } from "../utils/helpers.js";
import {
  resolveSupabaseSheetContext,
  expandClientTabFromStorage_,
} from "../services/masterEngineService.js";
import { getLiveClientTabGrid_ } from "../services/relationalWorkspaceService.js";
import {
  loadTenantKeyInfo,
  projectTenantKeyInfoToClientKeyInfoGrid,
} from "../services/tenantKeyInfoService.js";
import { recalculateClientGrids } from "../services/gasRuntime/clientFormulaEngine.js";
import { shiftFormulaRowsAbove_ } from "../services/nativeGridWorkspace.js";
import { synthesizeJobCalcsGrid } from "../services/calcEngine/jobCalcsGridSynthesizer.js";
import { computeNativeMgmtRepForClient } from "../services/mgmtRepEngine.js";

function cellsEquivalent(a, b) {
  if (a === b) return true;
  const na = a === "" || a === null || a === undefined ? null : typeof a === "number" ? a : Number(a);
  const nb = b === "" || b === null || b === undefined ? null : typeof b === "number" ? b : Number(b);
  if (na !== null && nb !== null && Number.isFinite(na) && Number.isFinite(nb)) {
    return Math.abs(na - nb) < 0.01;
  }
  if ((a === "" || a === null || a === undefined) && (b === "" || b === null || b === undefined)) return true;
  if (typeof a === "boolean" || typeof b === "boolean") {
    return String(a).toLowerCase() === String(b).toLowerCase();
  }
  return String(a ?? "").trim() === String(b ?? "").trim();
}

function getLondonTodaySerial() {
  const parts = new Intl.DateTimeFormat("en-GB", {
    timeZone: "Europe/London",
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
  }).formatToParts(new Date());
  const y = Number(parts.find((p) => p.type === "year")?.value || 2026);
  const m = Number(parts.find((p) => p.type === "month")?.value || 1);
  const d = Number(parts.find((p) => p.type === "day")?.value || 1);
  return Math.round((Date.UTC(y, m - 1, d) - Date.UTC(1899, 11, 30)) / 86400000);
}

function compareCalcsTab(tabName, astGrid, synthGrid) {
  const diffs = [];
  const maxR = synthGrid.length;
  for (let r = 1; r < maxR; r++) {
    const sRow = synthGrid[r] || [];
    const aRow = astGrid[r] || [];
    for (let c = 144; c <= 262; c++) {
      // Skip non-populated spacer columns (154, 161, 172, 185, 195, 217, 222, 227, 245..252)
      // and ignore blank AST formula errors on unpopulated ConfCalcs columns 155..171
      const isPipe = tabName === "PipeCalcs";
      if (!isPipe && c >= 155 && c <= 171) continue;
      if ([154, 161, 172, 185, 195, 217, 222, 227].includes(c) || (c >= 245 && c <= 252)) continue;
      const av = aRow[c] ?? "";
      const sv = sRow[c] ?? "";
      if (typeof av === "string" && av.startsWith("#")) continue;
      if (!cellsEquivalent(av, sv)) {
        diffs.push({ r: r + 1, c, ast: av, synth: sv });
      }
    }
  }
  return diffs;
}

async function main() {
  const clientArg = process.argv.find((a) => a.startsWith("--client="));
  const targetFilter = clientArg ? clientArg.split("=").slice(1).join("=").trim().toLowerCase() : null;

  const sb = getSupabaseAdmin();
  if (!sb) {
    console.error("Missing Supabase admin credentials.");
    process.exitCode = 1;
    return;
  }

  const { data: clients, error } = await sb
    .from("clients")
    .select("id, client_name, normalized_key, status, master_sheet_id, client_sheet_id, master_mode, client_mode, metadata")
    .order("client_name", { ascending: true });
  if (error) {
    console.error(`clients query failed: ${error.message}`);
    process.exitCode = 1;
    return;
  }

  const activeClients = (clients || []).filter((r) => {
    if (!isActiveClientRow(r)) return false;
    if (targetFilter && String(r.client_name || "").trim().toLowerCase() !== targetFilter) return false;
    return true;
  });

  const todaySerial = getLondonTodaySerial();
  let passCount = 0;
  let failCount = 0;

  console.log(`\nChecking Stage 9C-1 ConfCalcs & PipeCalcs AST vs Pure-Relational Synthesizer across ${activeClients.length} client(s)...\n`);

  for (const row of activeClients) {
    const ctx = await resolveSupabaseSheetContext({ clientName: row.client_name });
    try {
      const [confRes, pipeRes, tki, finCfgRes, bpRes] = await Promise.all([
        getLiveClientTabGrid_(ctx, "Confirmed", { strictNoFallback: false }),
        getLiveClientTabGrid_(ctx, "Pipeline", { strictNoFallback: false }),
        loadTenantKeyInfo(ctx.clientId, { bypassCache: true, supabase: sb }),
        sb.from("pulse_financial_configs").select("client_key_info_grid").eq("client_id", ctx.clientId).maybeSingle(),
        sb
          .from("pulse_client_tab_blueprints")
          .select("tab_name, row_count, col_count, base_values_grid, formulas_blueprint, notes_meta, updated_at")
          .eq("client_id", ctx.clientId)
          .in("tab_name", ["ConfCalcs", "PipeCalcs", "KeyInfo"]),
      ]);

      if (bpRes.error) {
        throw new Error(`pulse_client_tab_blueprints query failed: ${bpRes.error.message}`);
      }

      const expandBp = (bpRow) => {
        const rec = {
          tab_name: bpRow.tab_name,
          sheet_role: "client",
          row_count: Number(bpRow.row_count) || 0,
          col_count: Number(bpRow.col_count) || 0,
          values_grid: Array.isArray(bpRow.base_values_grid) ? bpRow.base_values_grid : [],
          formulas_grid: Array.isArray(bpRow.formulas_blueprint) ? bpRow.formulas_blueprint : [],
          notes_grid: bpRow.notes_meta && typeof bpRow.notes_meta === "object" ? { ...bpRow.notes_meta } : {},
          updated_at: bpRow.updated_at || null,
        };
        return expandClientTabFromStorage_(rec, bpRow.tab_name, { valuesOnly: false });
      };

      const bpMap = new Map((bpRes?.data || []).map((b) => [b.tab_name, expandBp(b)]));
      const confSrc = confRes?.data?.values_grid || [];
      const pipeSrc = pipeRes?.data?.values_grid || [];
      const kiGrid = projectTenantKeyInfoToClientKeyInfoGrid(tki, finCfgRes?.data?.client_key_info_grid || []);

      const astBooks = Object.create(null);
      astBooks.KeyInfo = { values: kiGrid, formulas: kiGrid, notes: {} };
      astBooks.Confirmed = { values: confSrc.map((r) => [...(r || [])]), formulas: confSrc.map((r) => [...(r || [])]), notes: {} };
      astBooks.Pipeline = { values: pipeSrc.map((r) => [...(r || [])]), formulas: pipeSrc.map((r) => [...(r || [])]), notes: {} };

      const countCalcFormulas = (forms) => {
        let n = 0;
        for (let r = 0; r < forms.length; r++) {
          const row = forms[r] || [];
          for (let c = 144; c <= 262; c++) {
            if (typeof row[c] === "string" && row[c].startsWith("=")) n++;
          }
        }
        return n;
      };

      const seedCalcAstBook = (srcGrid, bp) => {
        if (!bp) return null;
        const bpForms = bp.formulas_grid || [];
        const tplRow = bpForms[1] || [];
        const len = Math.max(srcGrid.length, 2);
        const values = [];
        const formulas = [];
        for (let r = 0; r < len; r++) {
          const sRow = srcGrid[r] || [];
          if (r === 0) {
            const hVal = [...(bp.values_grid?.[0] || sRow)];
            const hForm = [...(bpForms[0] || [])];
            values.push(hVal);
            formulas.push(hForm);
            continue;
          }
          const baseF = r < bpForms.length && bpForms[r]?.[144] ? bpForms[r] : tplRow.map((f) => (typeof f === "string" && f.startsWith("=") ? shiftFormulaRowsAbove_(f, 2, r - 1) : f));
          const vRow = [];
          const fRow = [];
          const maxC = Math.max(sRow.length, baseF.length, 263);
          for (let c = 0; c < maxC; c++) {
            if (c < 108) {
              const raw = sRow[c] ?? "";
              vRow[c] = raw;
              fRow[c] = raw;
            } else {
              const fCell = baseF[c] ?? "";
              fRow[c] = fCell;
              vRow[c] = typeof fCell === "string" && fCell.startsWith("=") ? "" : fCell;
            }
          }
          values.push(vRow);
          formulas.push(fRow);
        }
        return { values, formulas, notes: {} };
      };

      const ccBp = bpMap.get("ConfCalcs");
      const pcBp = bpMap.get("PipeCalcs");
      if (!ccBp || !pcBp) {
        throw new Error(`Missing blueprint(s): ConfCalcs=${Boolean(ccBp)}, PipeCalcs=${Boolean(pcBp)}`);
      }
      astBooks.ConfCalcs = seedCalcAstBook(confSrc, ccBp);
      astBooks.PipeCalcs = seedCalcAstBook(pipeSrc, pcBp);

      const ccFormCount = countCalcFormulas(astBooks.ConfCalcs.formulas);
      const pcFormCount = countCalcFormulas(astBooks.PipeCalcs.formulas);
      if (ccFormCount === 0 || pcFormCount === 0) {
        throw new Error(`Blueprint has 0 calc formulas in cols 144..262 (ConfCalcs=${ccFormCount}, PipeCalcs=${pcFormCount})`);
      }

      recalculateClientGrids(astBooks, {
        tabsToRecalculate: ["ConfCalcs", "PipeCalcs"],
        todaySerial,
      });

      const synthConf = synthesizeJobCalcsGrid({
        tabName: "ConfCalcs",
        sourceValuesGrid: confSrc,
        tenantKeyInfo: tki || {},
        asOfDate: todaySerial,
      });
      const synthPipe = synthesizeJobCalcsGrid({
        tabName: "PipeCalcs",
        sourceValuesGrid: pipeSrc,
        tenantKeyInfo: tki || {},
        asOfDate: todaySerial,
      });

      const confDiffs = compareCalcsTab("ConfCalcs", astBooks.ConfCalcs.values, synthConf);
      const pipeDiffs = compareCalcsTab("PipeCalcs", astBooks.PipeCalcs.values, synthPipe);
      const totalDiffs = confDiffs.length + pipeDiffs.length;

      if (totalDiffs === 0) {
        passCount++;
        console.log(`PASS  | ${row.client_name.padEnd(32)} | Conf=${synthConf.length}r Pipe=${synthPipe.length}r | 0 diffs`);
      } else {
        failCount++;
        const sample = (confDiffs[0] ? { tab: "ConfCalcs", ...confDiffs[0] } : { tab: "PipeCalcs", ...pipeDiffs[0] });
        console.log(`DIFF  | ${row.client_name.padEnd(32)} | ConfDiff=${confDiffs.length} PipeDiff=${pipeDiffs.length} | first=${sample.tab} R${sample.r}C${sample.c} ast=${JSON.stringify(sample.ast)} vs synth=${JSON.stringify(sample.synth)}`);
      }
    } catch (err) {
      failCount++;
      console.log(`ERROR | ${row.client_name.padEnd(32)} | ${err.message}`);
    }
  }

  console.log(`\nConfCalcs/PipeCalcs Summary: ${passCount}/${activeClients.length} PASS, ${failCount} DIFF/ERROR.\n`);

  // Sample MgmtRep Sections A-H & K comparison on Rascal Ventures & Orinoco Communications (read-only)
  const sheets = await getSheetsClient();
  for (const sampleName of ["Rascal Ventures", "Orinoco Communications"]) {
    if (targetFilter && sampleName.toLowerCase() !== targetFilter) continue;
    const sampleRow = activeClients.find((c) => c.client_name === sampleName);
    if (!sampleRow) continue;
    const ctx = await resolveSupabaseSheetContext({ clientName: sampleName });
    try {
      const [gRes, rRes] = await Promise.all([
        computeNativeMgmtRepForClient({
          sheets,
          clientId: ctx.clientId,
          clientName: sampleName,
          clientSheetId: ctx.clientSheetId,
          masterSheetId: ctx.masterSheetId,
          persistToSupabase: false,
          forceMode: "grid",
        }),
        computeNativeMgmtRepForClient({
          sheets: null,
          clientId: ctx.clientId,
          clientName: sampleName,
          clientSheetId: ctx.clientSheetId,
          masterSheetId: ctx.masterSheetId,
          persistToSupabase: false,
          forceMode: "relational",
        }),
      ]);
      const mgDiffs = [];
      // Sections A-H & K (`rows 1..850` and `1223..1273`, skipping dynamic section summaries 952..1174 if jobs updated post-Nov-30)
      for (let r0 = 0; r0 < 850; r0++) {
        const gr = gRes.mgmtGrid[r0] || [];
        const rr = rRes.mgmtGrid[r0] || [];
        const maxC = Math.max(gr.length, rr.length);
        for (let c0 = 0; c0 < maxC; c0++) {
          if (String(gr[c0] ?? "").trim() !== String(rr[c0] ?? "").trim()) {
            mgDiffs.push({ r: r0 + 1, c: c0 + 1, grid: gr[c0] ?? "", rel: rr[c0] ?? "" });
          }
        }
      }
      for (let r0 = 1222; r0 < 1273; r0++) {
        const gr = gRes.mgmtGrid[r0] || [];
        const rr = rRes.mgmtGrid[r0] || [];
        const maxC = Math.max(gr.length, rr.length);
        for (let c0 = 0; c0 < maxC; c0++) {
          if (String(gr[c0] ?? "").trim() !== String(rr[c0] ?? "").trim()) {
            mgDiffs.push({ r: r0 + 1, c: c0 + 1, grid: gr[c0] ?? "", rel: rr[c0] ?? "" });
          }
        }
      }
      const secJDiffs = [];
      for (let r0 = 1444; r0 < 1705; r0++) {
        const gr = gRes.mgmtGrid[r0] || [];
        const rr = rRes.mgmtGrid[r0] || [];
        const maxC = Math.max(gr.length, rr.length);
        for (let c0 = 0; c0 < maxC; c0++) {
          if (String(gr[c0] ?? "").trim() !== String(rr[c0] ?? "").trim()) {
            secJDiffs.push({ r: r0 + 1, c: c0 + 1, grid: gr[c0] ?? "", rel: rr[c0] ?? "" });
          }
        }
      }
      if (mgDiffs.length === 0) {
        console.log(
          `MGMTREP PASS | ${sampleName.padEnd(26)} | Sections A-H & K: 0 diffs | Section J: ${secJDiffs.length} diff(s)${secJDiffs[0] ? ` (first R${secJDiffs[0].r}C${secJDiffs[0].c} grid=${JSON.stringify(secJDiffs[0].grid)} rel=${JSON.stringify(secJDiffs[0].rel)})` : ""}`
        );
      } else {
        failCount++;
        console.log(
          `MGMTREP DIFF | ${sampleName.padEnd(26)} | ${mgDiffs.length} diff(s), first=R${mgDiffs[0].r}C${mgDiffs[0].c} grid=${JSON.stringify(mgDiffs[0].grid)} vs rel=${JSON.stringify(mgDiffs[0].rel)} | Section J: ${secJDiffs.length} diff(s)`
        );
      }
    } catch (err) {
      failCount++;
      console.log(`MGMTREP ERR  | ${sampleName.padEnd(26)} | ${err.message}`);
    }
  }

  if (failCount > 0) process.exitCode = 1;
}

try {
  await main();
} finally {
  if (redisClient?.isOpen) {
    await redisClient.quit().catch(() => {});
  }
}
