/**
 * ============================================================================
 * PULSE CLI — WAVE 10 UNIFIED DUAL DIRECT COSTS SHEET MIGRATION (`v9.1` -> `v10.0`)
 * ============================================================================
 * Coordinated upgrade of paired Client Google Sheets (`AGENTS.md` Rules 8, 14, 15, 17):
 *   - Skips virtual pure-relational sheet IDs (`sb-*`)
 *   - Expands `Calcs` tab to >= 287 columns (`JZ:KA`) when `columnCount < 287`
 *   - Upgrades `KeyInfo` (`A1 = "v10.0"`, `D8`, `D9 = "OK"`, `D11`, `D12`, `D13 = ""`)
 *   - Upgrades `Confirmed` & `Pipeline` headers, data/formula migrations, and row formulas
 *     (`Cols K, M, N, O, Q, AH`) across full dynamic occupied rows (no 200-row cap)
 *   - Upgrades `ConfCalcs`, `PipeCalcs`, `Calcs` (`AH -> Q` for Income & PL cols, `JZ:KA`
 *     for Col K contractor rollups)
 *   - Upgrades `Performance` (`A12:A18`, `A30:A31`, `R30`, `R31`, `R41`), `Dashboard!A13:A14`,
 *     & `Outgoings` (`R9`, `R111`) formulas
 *   - Re-anchors `pulse_sheet_bridge_baselines` via `pushSupabaseClientToSheet` for live
 *     bridged clients after verifying 0 formula error tokens
 *   - Strictly defaults to `--dry-run` (0 Google Sheet writes, 0 Supabase writes).
 *   - Requires explicit `--apply` to mutate; deploy to `--client "APPTEST"` first!
 *
 * Usage:
 *   node --env-file=.env.local scripts/migrate-wave10-direct-costs-sheets.mjs --client "APPTEST"
 *   node --env-file=.env.local scripts/migrate-wave10-direct-costs-sheets.mjs --client "APPTEST" --apply
 *   node --env-file=.env.local scripts/migrate-wave10-direct-costs-sheets.mjs --all
 *   node --env-file=.env.local scripts/migrate-wave10-direct-costs-sheets.mjs --template
 * ============================================================================
 */

import fs from "node:fs";
import path from "node:path";
import { isActiveClientRow } from "../utils/helpers.js";
import { WAVE10_TEMPLATE_VERSION, resolveDirectCostsSettings } from "../services/calcEngine/wave10DirectCostsVersion.js";
import {
  WAVE10_DASHBOARD_A13_FORMULA,
  WAVE10_DASHBOARD_A14_FORMULA,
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
  buildWave10PerformanceR63Formula,
  isWave10GrossAutoColKFormula,
  isWave10GrossEquivColNFormula,
  resolveWave10JobColumnVisibility,
  rewriteCalcsIncomeFormulaToPassthroughColQ,
} from "../services/sheetBridge/wave10SheetFormulas.js";

const DEFAULT_CLIENT_TEMPLATE_ID = "1KE0CRs8a92WMzyxy6rMZtr6d9D7cGMpUB3YLV89xjno";
const MIN_CALCS_COLS = 287; // Col KA = 287 (1-indexed)
const SHEET_ERROR_RE = /^#(REF!|NAME\?|VALUE!|N\/A|DIV\/0!|ERROR!|NUM!|NULL!|CALC!|SPILL!)(?:\s|$)/;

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

function isVirtualSheetId(sheetId) {
  return String(sheetId || "").trim().toLowerCase().startsWith("sb-");
}

function isBlankCell(v) {
  return v === undefined || v === null || String(v).trim() === "";
}

function isBlankOrZeroLiteralCell(v) {
  return isBlankCell(v) || (!isFormulaStr(v) && Number.isFinite(Number(v)) && Math.abs(Number(v)) <= 0.005);
}

function isFormulaStr(v) {
  return typeof v === "string" && v.trim().startsWith("=");
}

function isLegacyDayRateColKFormula(f) {
  if (!isFormulaStr(f)) return false;
  const s = f.trim().replace(/\s+/g, "").toLowerCase();
  return /^=\$?m\$?\d+\*(?:keyinfo!\$?d\$?13|btbinfo!\$?b\$?5)$/.test(s);
}

function isLegacySumAhFormula(f) {
  if (!isFormulaStr(f)) return false;
  const s = f.trim().replace(/\s+/g, "").toLowerCase();
  return /k\d+\+.*q\d+/.test(s);
}

function findFormulaErrors(tabRange, values = []) {
  const errs = [];
  for (let r = 0; r < values.length; r++) {
    const row = Array.isArray(values[r]) ? values[r] : [];
    for (let c = 0; c < row.length; c++) {
      const s = String(row[c] ?? "").trim();
      if (SHEET_ERROR_RE.test(s)) errs.push({ range: tabRange, rOffset: r + 1, cOffset: c + 1, val: s });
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

const STALE_SEM_AUTO_K_SET = new Set([
  '=if(@{job.revenue}="","",@{job.revenue}*@{keyinfo.job_costing_pct})',
  '=if(@{job.revenue}="","",@{job.revenue}*@{keyinfo.standard_charge_out_rate})',
  '=if(@{job.revenue}="","",max(0,@{job.revenue}-n(@{job.jc_external_costs}))*@{keyinfo.job_costing_pct})',
  '=if(@{job.revenue}="","",max(0,@{job.revenue}-n(@{job.jc_external_costs}))*@{keyinfo.standard_charge_out_rate})',
]);
const NEW_SEM_AUTO_K = '=IF(@{job.revenue}="","",MAX(0,@{job.revenue}-MAX(0,N(@{job.jc_external_costs})))*@{keyinfo.job_costing_pct})';
const STALE_SEM_EQUIV_N_SET = new Set([
  '=if(or(@{job.revenue}="",@{keyinfo.job_costing_pct}=0),"",@{job.revenue}*@{keyinfo.job_costing_pct})',
  '=if(or(@{job.revenue}="",@{keyinfo.standard_charge_out_rate}=0),"",@{job.revenue}*@{keyinfo.standard_charge_out_rate})',
  '=if(or(@{job.revenue}="",@{keyinfo.job_costing_pct}=0),"",max(0,@{job.revenue}-n(@{job.jc_external_costs}))*@{keyinfo.job_costing_pct})',
  '=if(or(@{job.revenue}="",@{keyinfo.standard_charge_out_rate}=0),"",max(0,@{job.revenue}-n(@{job.jc_external_costs}))*@{keyinfo.standard_charge_out_rate})',
]);
const NEW_SEM_EQUIV_N = '=IF(OR(@{job.revenue}="",@{keyinfo.job_costing_pct}=0),"",MAX(0,@{job.revenue}-MAX(0,N(@{job.jc_external_costs})))*@{keyinfo.job_costing_pct})';

function isStaleSemAutoK(s) {
  return STALE_SEM_AUTO_K_SET.has(normSemFormula(s));
}

function isStaleSemEquivN(s) {
  return STALE_SEM_EQUIV_N_SET.has(normSemFormula(s));
}

function normSemFormula(s) {
  return String(s || "").trim().replace(/\s+/g, "").toLowerCase();
}

async function fetchPagedByClient(sb, table, columns, clientId, extraFilter = null) {
  const rows = [];
  for (let from = 0; ; from += 1000) {
    let q = sb.from(table).select(columns).eq("client_id", clientId).order("id").range(from, from + 999);
    if (extraFilter) q = extraFilter(q);
    const { data, error } = await q;
    if (error) throw new Error(`Failed reading ${table}: ${error.message}`);
    rows.push(...(data || []));
    if (!data || data.length < 1000) break;
  }
  return rows;
}

async function syncClientWave10FormulaMirrors(sb, clientId, { apply = false } = {}) {
  const [jobs, layouts, periods] = await Promise.all([
    fetchPagedByClient(sb, "pulse_jobs", "id, sheet_row_num, custom_formulas, field_formulas, semantic_formulas", clientId),
    fetchPagedByClient(sb, "pulse_sheet_bridge_layout_map", "id, sheet_row_num, sheet_cell_formulas", clientId, (q) => q.in("tab_name", ["Confirmed", "Pipeline"]).not("sheet_cell_formulas", "is", null)),
    fetchPagedByClient(sb, "pulse_retainer_periods", "id, metadata", clientId),
  ]);

  const jobUpdates = [];
  for (const j of jobs) {
    const baseRow = Number(j.sheet_row_num) || 2;
    const cf = j.custom_formulas && typeof j.custom_formulas === "object" ? { ...j.custom_formulas } : null;
    const ff = j.field_formulas && typeof j.field_formulas === "object" ? { ...j.field_formulas } : null;
    const sf = j.semantic_formulas && typeof j.semantic_formulas === "object" ? { ...j.semantic_formulas } : null;
    let cfDirty = false;
    let ffDirty = false;
    let sfDirty = false;

    if (cf) {
      for (const [k, v] of Object.entries(cf)) {
        if (typeof v !== "string") continue;
        const m = k.match(/^(?:(\d+):)?(10|13)$/);
        if (!m) continue;
        const off = Number(m[1] || 0);
        const col = m[2];
        const targetF = buildWave10JobRowFormulas(baseRow + off);
        if (col === "10" && (isLegacyDayRateColKFormula(v) || isWave10GrossAutoColKFormula(v))) {
          cf[k] = targetF.autoContractorFormula;
          cfDirty = true;
        } else if (col === "13" && isWave10GrossEquivColNFormula(v)) {
          cf[k] = targetF.equivContractorFormula;
          cfDirty = true;
        }
      }
    }

    if (ff) {
      const rowF = buildWave10JobRowFormulas(baseRow);
      if (typeof ff.jc_contractor_costs === "string" && (isLegacyDayRateColKFormula(ff.jc_contractor_costs) || isWave10GrossAutoColKFormula(ff.jc_contractor_costs))) {
        ff.jc_contractor_costs = rowF.autoContractorFormula;
        ffDirty = true;
      }
      if (typeof ff.jc_equiv_contractor_costs === "string" && isWave10GrossEquivColNFormula(ff.jc_equiv_contractor_costs)) {
        ff.jc_equiv_contractor_costs = rowF.equivContractorFormula;
        ffDirty = true;
      }
    }

    if (sf) {
      if (typeof sf.jc_contractor_costs === "string" && isStaleSemAutoK(sf.jc_contractor_costs)) {
        sf.jc_contractor_costs = NEW_SEM_AUTO_K;
        sfDirty = true;
      }
      if (typeof sf.jc_equiv_contractor_costs === "string" && isStaleSemEquivN(sf.jc_equiv_contractor_costs)) {
        sf.jc_equiv_contractor_costs = NEW_SEM_EQUIV_N;
        sfDirty = true;
      }
      if (sf._child && typeof sf._child === "object") {
        const nextChild = { ...sf._child };
        let childDirty = false;
        for (const [ck, cv] of Object.entries(nextChild)) {
          if (typeof cv !== "string") continue;
          const m = ck.match(/^\d+:(10|13)$/);
          if (!m) continue;
          const col = m[1];
          if (col === "10" && isStaleSemAutoK(cv)) {
            nextChild[ck] = NEW_SEM_AUTO_K;
            childDirty = true;
          } else if (col === "13" && isStaleSemEquivN(cv)) {
            nextChild[ck] = NEW_SEM_EQUIV_N;
            childDirty = true;
          }
        }
        if (childDirty) {
          sf._child = nextChild;
          sfDirty = true;
        }
      }
    }

    if (cfDirty || ffDirty || sfDirty) {
      if (sfDirty && sf) {
        if (sf._computed && typeof sf._computed === "object") {
          sf._computed = { ...sf._computed };
          delete sf._computed.jc_contractor_costs;
          delete sf._computed.jc_equiv_contractor_costs;
          delete sf._computed.jc_contractor_costs_check;
        }
        if (sf._exact && typeof sf._exact === "object") {
          sf._exact = { ...sf._exact };
          delete sf._exact.jc_contractor_costs;
          delete sf._exact.jc_equiv_contractor_costs;
          delete sf._exact.jc_contractor_costs_check;
        }
      }
      const patch = {};
      if (cfDirty) patch.custom_formulas = cf;
      if (ffDirty) patch.field_formulas = ff;
      if (sfDirty) patch.semantic_formulas = sf;
      jobUpdates.push({ id: j.id, patch });
    }
  }

  const layoutUpdates = [];
  for (const lm of layouts) {
    const scf = lm.sheet_cell_formulas && typeof lm.sheet_cell_formulas === "object" ? { ...lm.sheet_cell_formulas } : null;
    if (!scf) continue;
    const baseRow = Number(lm.sheet_row_num) || 2;
    let dirty = false;
    for (const [k, v] of Object.entries(scf)) {
      if (typeof v !== "string") continue;
      const m = k.match(/^(?:(\d+):)?(10|13)$/);
      if (!m) continue;
      const off = Number(m[1] || 0);
      const col = m[2];
      const targetF = buildWave10JobRowFormulas(baseRow + off);
      if (col === "10" && (isLegacyDayRateColKFormula(v) || isWave10GrossAutoColKFormula(v))) {
        scf[k] = targetF.autoContractorFormula;
        dirty = true;
      } else if (col === "13" && isWave10GrossEquivColNFormula(v)) {
        scf[k] = targetF.equivContractorFormula;
        dirty = true;
      }
    }
    if (dirty) layoutUpdates.push({ id: lm.id, patch: { sheet_cell_formulas: scf } });
  }

  const periodUpdates = [];
  for (const p of periods) {
    const meta = p.metadata && typeof p.metadata === "object" ? { ...p.metadata } : null;
    const scf = meta?.sheetCellFormulas && typeof meta.sheetCellFormulas === "object" ? { ...meta.sheetCellFormulas } : null;
    if (!scf) continue;
    let dirty = false;
    for (const key of ["13", "0:13"]) {
      if (typeof scf[key] === "string" && isWave10GrossEquivColNFormula(scf[key])) {
        delete scf[key];
        dirty = true;
      }
    }
    for (const key of ["10", "0:10"]) {
      if (typeof scf[key] === "string" && isWave10GrossAutoColKFormula(scf[key])) {
        delete scf[key];
        dirty = true;
      }
    }
    if (dirty) {
      meta.sheetCellFormulas = scf;
      periodUpdates.push({ id: p.id, patch: { metadata: meta } });
    }
  }

  if (apply) {
    const applyTableBatch = async (table, rows) => {
      for (const batch of chunkArray(rows, 50)) {
        await Promise.all(
          batch.map(async (item) => {
            const { error } = await sb.from(table).update(item.patch).eq("client_id", clientId).eq("id", item.id);
            if (error) throw new Error(`Failed updating ${table} (${item.id}): ${error.message}`);
          })
        );
      }
    };
    if (jobUpdates.length > 0) await applyTableBatch("pulse_jobs", jobUpdates);
    if (layoutUpdates.length > 0) await applyTableBatch("pulse_sheet_bridge_layout_map", layoutUpdates);
    if (periodUpdates.length > 0) await applyTableBatch("pulse_retainer_periods", periodUpdates);
  }

  return { jobs: jobUpdates.length, layouts: layoutUpdates.length, periods: periodUpdates.length };
}

function chunkArray(arr, size) {
  const out = [];
  for (let i = 0; i < arr.length; i += size) out.push(arr.slice(i, i + size));
  return out;
}

async function getDbMaxJobRows(sb, clientId) {
  if (!clientId) return { confirmed: 0, pipeline: 0 };
  const [maxConfRes, maxPipeRes] = await Promise.all([
    sb
      .from("pulse_jobs")
      .select("sheet_row_num, sheet_child_row_count")
      .eq("client_id", clientId)
      .eq("tab_type", "confirmed")
      .order("sheet_row_num", { ascending: false, nullsFirst: false })
      .limit(1),
    sb
      .from("pulse_jobs")
      .select("sheet_row_num, sheet_child_row_count")
      .eq("client_id", clientId)
      .eq("tab_type", "pipeline")
      .order("sheet_row_num", { ascending: false, nullsFirst: false })
      .limit(1),
  ]);
  const mc = maxConfRes?.data?.[0]
    ? (Number(maxConfRes.data[0].sheet_row_num) || 0) + (Number(maxConfRes.data[0].sheet_child_row_count) || 0)
    : 0;
  const mp = maxPipeRes?.data?.[0]
    ? (Number(maxPipeRes.data[0].sheet_row_num) || 0) + (Number(maxPipeRes.data[0].sheet_child_row_count) || 0)
    : 0;
  return { confirmed: mc, pipeline: mp };
}

async function main() {
  loadEnvLocalIfNeeded();
  const opts = parseArgs(process.argv.slice(2));
  if (!opts.all && !opts.template && !opts.client) {
    console.log("Usage: node --env-file=.env.local scripts/migrate-wave10-direct-costs-sheets.mjs (--client <name> | --template | --all) [--apply]");
    process.exit(1);
  }

  const { getSupabaseAdmin, fetchAllPagedRows } = await import("../services/supabaseClient.js");
  const { getPrimaryRawGoogleClients, withRetry } = await import("../services/sheetsClient.js");
  const { loadTenantKeyInfo } = await import("../services/tenantKeyInfoService.js");
  const { pushSupabaseClientToSheet } = await import("../services/clientSheetBridgeSyncAndParityService.js");
  const { recalculateClientPureRelational } = await import("../services/calcEngine/pureRelationalCalcEngine.js");
  const { invalidatePmaClientCache } = await import("../services/cacheService.js");
  const sb = getSupabaseAdmin();
  if (!sb) throw new Error("Supabase not configured.");

  const targets = [];
  if (opts.template) {
    targets.push({
      label: "CLIENT_TEMPLATE",
      clientName: "CLIENT_TEMPLATE",
      clientId: null,
      sheetId: process.env.CLIENT_TEMPLATE_SHEET_ID || DEFAULT_CLIENT_TEMPLATE_ID,
      bridgeMode: "off",
      isLegacyJc: false,
      dcCfg: { useDirectContractorCosts: false, useDirectPassthroughCosts: false, jobCostingPct: 0 },
    });
  } else {
    const { data: clients, error } = await fetchAllPagedRows((from, to) => {
      let q = sb
        .from("clients")
        .select("id, client_name, client_sheet_id, status, metadata")
        .order("client_name", { ascending: true })
        .order("id", { ascending: true });
      if (opts.client) q = q.eq("client_name", opts.client);
      return q.range(from, to);
    });
    if (error) throw new Error(`Failed loading clients: ${error.message}`);
    for (const c of (clients || []).filter((row) => isActiveClientRow(row))) {
      const isVirtual = Boolean(c.client_sheet_id && isVirtualSheetId(c.client_sheet_id));
      if (!c.client_sheet_id && !isVirtual) continue;
      const tki = await loadTenantKeyInfo(c.id, { supabase: sb, bypassCache: true }).catch(() => null);
      targets.push({
        label: c.client_name,
        clientName: c.client_name,
        clientId: c.id,
        sheetId: c.client_sheet_id,
        isVirtual,
        bridgeMode: isVirtual ? "virtual" : String(c.metadata?.sheet_bridge_mode || "off").toLowerCase(),
        isLegacyJc: String(tki?.job_costing_style || "").trim().toLowerCase() === "jobcosting",
        dcCfg: resolveDirectCostsSettings(tki || {}),
      });
    }
  }

  const { rawSheets: sheets } = getPrimaryRawGoogleClients();
  const monthCols36 = buildMonthColLetters36();
  console.log(`\nWave 10 Sheet Formula Migration (${opts.apply ? "APPLY" : "DRY-RUN"}) — ${targets.length} target(s)\n`);

  for (const t of targets) {
    const dbPatch = t.clientId
      ? await syncClientWave10FormulaMirrors(sb, t.clientId, { apply: opts.apply })
      : { jobs: 0, layouts: 0, periods: 0 };

    if (t.isVirtual) {
      console.log(
        `  [${t.label}] VIRTUAL (${t.sheetId}) | dbPatch={jobs:${dbPatch.jobs}, layouts:${dbPatch.layouts}, periods:${dbPatch.periods}}`
      );
      continue;
    }

    const meta = await withRetry(() =>
      sheets.spreadsheets.get({
        spreadsheetId: t.sheetId,
        fields: "sheets(properties(sheetId,title,gridProperties(rowCount,columnCount)))",
      })
    );
    const sheetByTitle = new Map((meta.data.sheets || []).map((s) => [s.properties.title, s.properties]));
    const dbMaxRows = await getDbMaxJobRows(sb, t.clientId);
    const updates = [];
    const dimRequests = [];
    const preWriteDimRequests = [];

    // Check KeyInfo!A1 & Outgoings!A119 upfront
    const probeRanges = [];
    if (sheetByTitle.has("KeyInfo")) probeRanges.push("KeyInfo!A1");
    if (sheetByTitle.has("Outgoings")) probeRanges.push("Outgoings!A119");
    const probeRes = probeRanges.length > 0
      ? await withRetry(() =>
          sheets.spreadsheets.values.batchGet({
            spreadsheetId: t.sheetId,
            ranges: probeRanges,
            valueRenderOption: "FORMATTED_VALUE",
          })
        )
      : { data: { valueRanges: [] } };
    let currentTplVer = "";
    let hasRow119 = false;
    for (const vr of probeRes.data.valueRanges || []) {
      const rName = String(vr.range || "");
      const val = String(vr.values?.[0]?.[0] ?? "").trim();
      if (rName.startsWith("KeyInfo!")) currentTplVer = val;
      if (rName.startsWith("Outgoings!")) hasRow119 = Boolean(val);
    }
    const isV10Already = /^v10(?:\.|$)/i.test(currentTplVer);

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

    // 2. Confirmed & Pipeline headers, data/formula migrations, row formulas & column visibility
    const jobMaxRowsByTab = { Confirmed: 200, Pipeline: 200 };
    let migratedAhCells = 0;
    let rewrittenKCells = 0;
    let clearedMCells = 0;
    for (const tabName of ["Confirmed", "Pipeline"]) {
      const props = sheetByTitle.get(tabName);
      if (!props) continue;
      const tabRowCount = Number(props.gridProperties?.rowCount || 1000);
      const dbMax = tabName === "Confirmed" ? dbMaxRows.confirmed : dbMaxRows.pipeline;
      const scanCap = tabRowCount;

      const sampleRes = await withRetry(() =>
        sheets.spreadsheets.values.batchGet({
          spreadsheetId: t.sheetId,
          ranges: [
            `${tabName}!K2:K${scanCap}`,
            `${tabName}!Q2:Q${scanCap}`,
            `${tabName}!AG2:AG${scanCap}`,
            `${tabName}!AH2:AH${scanCap}`,
            `${tabName}!M2:M${scanCap}`,
          ],
          valueRenderOption: "FORMULA",
        })
      );
      const kVals = sampleRes.data.valueRanges?.[0]?.values || [];
      const qVals = sampleRes.data.valueRanges?.[1]?.values || [];
      const agVals = sampleRes.data.valueRanges?.[2]?.values || [];
      const ahVals = sampleRes.data.valueRanges?.[3]?.values || [];
      const mVals = sampleRes.data.valueRanges?.[4]?.values || [];

      const occupiedLastOffset = Math.max(kVals.length, qVals.length, agVals.length, ahVals.length, mVals.length);
      const maxRow = Math.min(tabRowCount, Math.max(200, occupiedLastOffset + 1, dbMax + 30));
      jobMaxRowsByTab[tabName] = maxRow;

      let hasK = kVals.some((r) => !isBlankCell(r?.[0]) && Math.abs(Number(r?.[0]) || 0) > 0.005);
      let hasQ = qVals.some((r) => !isBlankCell(r?.[0]) && Math.abs(Number(r?.[0]) || 0) > 0.005);

      updates.push(
        { range: `${tabName}!K1`, values: [[WAVE10_JOB_COL_HEADERS[10]]] },
        { range: `${tabName}!M1`, values: [[WAVE10_JOB_COL_HEADERS[12]]] },
        { range: `${tabName}!N1`, values: [[WAVE10_JOB_COL_HEADERS[13]]] },
        { range: `${tabName}!O1`, values: [[WAVE10_JOB_COL_HEADERS[14]]] },
        { range: `${tabName}!Q1`, values: [[WAVE10_JOB_COL_HEADERS[16]]] },
        { range: `${tabName}!AH1`, values: [[WAVE10_JOB_COL_HEADERS[33]]] },
      );

      // Migrate physical sheet values/formulas cleanly (skip blank, canonical sum, and literal zero cells)
      const pushColRuns = (colL, rows) => {
        // rows: array of { r1, val } sorted ascending
        let start = null;
        let prev = null;
        let buf = [];
        const flush = () => {
          if (start !== null && buf.length > 0) {
            updates.push({ range: `${tabName}!${colL}${start}:${colL}${prev}`, values: buf.map((v) => [v]) });
          }
          start = null; prev = null; buf = [];
        };
        for (const item of rows) {
          if (start === null) { start = item.r1; prev = item.r1; buf = [item.val]; }
          else if (item.r1 === prev + 1) { prev = item.r1; buf.push(item.val); }
          else { flush(); start = item.r1; prev = item.r1; buf = [item.val]; }
        }
        flush();
      };

      // Always upgrade legacy day-rate or Wave 10 v1 gross AG*D$12 auto-contractor Col K formulas
      const kRuns = [];
      for (let i = 0; i < kVals.length; i++) {
        const curK = kVals[i]?.[0];
        if (isLegacyDayRateColKFormula(curK) || isWave10GrossAutoColKFormula(curK)) {
          const r1 = i + 2;
          kRuns.push({ r1, val: buildWave10JobRowFormulas(r1).autoContractorFormula });
          rewrittenKCells++;
        }
      }
      pushColRuns("K", kRuns);

      if (!t.isLegacyJc && !isV10Already) {
        const destColLetter = !t.dcCfg.useDirectContractorCosts && t.dcCfg.useDirectPassthroughCosts ? "Q" : "K";
        const runs = [];
        for (let i = 0; i < Math.max(ahVals.length, kVals.length, qVals.length); i++) {
          const row1 = i + 2;
          const curK = kVals[i]?.[0];
          const curQ = qVals[i]?.[0];
          const curAh = ahVals[i]?.[0];
          const isZeroVal = !isFormulaStr(curAh) && Number.isFinite(Number(curAh)) && Math.abs(Number(curAh)) <= 0.005;
          if (!isBlankCell(curAh) && !isZeroVal && !isLegacySumAhFormula(curAh) && isBlankOrZeroLiteralCell(curK) && isBlankOrZeroLiteralCell(curQ)) {
            runs.push({ r1: row1, val: curAh });
            if (destColLetter === "Q") hasQ = true;
            else hasK = true;
            migratedAhCells++;
          }
        }
        pushColRuns(destColLetter, runs);
      } else if (t.isLegacyJc) {
        const mClearRows = [];
        let anyM = false;
        for (let i = 0; i < mVals.length; i++) {
          if (!isBlankCell(mVals[i]?.[0])) { anyM = true; clearedMCells++; }
          mClearRows.push([""]);
        }
        if (anyM && mClearRows.length > 0) {
          updates.push({ range: `${tabName}!M2:M${mClearRows.length + 1}`, values: mClearRows });
        }
      }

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
    let calcsColExpandLen = 0;
    let calcsPlRewrites = 0;
    const calcsProps = sheetByTitle.get("Calcs");
    if (calcsProps) {
      const colCnt = Number(calcsProps.gridProperties?.columnCount || 0);
      if (colCnt < MIN_CALCS_COLS) {
        calcsColExpandLen = MIN_CALCS_COLS - colCnt;
        preWriteDimRequests.push({
          appendDimension: { sheetId: calcsProps.sheetId, dimension: "COLUMNS", length: calcsColExpandLen },
        });
      }
    }

    if (sheetByTitle.has("ConfCalcs") || sheetByTitle.has("PipeCalcs") || sheetByTitle.has("Calcs")) {
      const fRanges = [];
      if (sheetByTitle.has("ConfCalcs")) fRanges.push("ConfCalcs!IW2:JC2", "ConfCalcs!JK2:JM2");
      if (sheetByTitle.has("PipeCalcs")) fRanges.push("PipeCalcs!IW2:JC2", "PipeCalcs!JK2:JM2");
      if (sheetByTitle.has("Calcs")) fRanges.push("Calcs!F2:F37", "Calcs!H2:H37", "Calcs!L2:L37", "Calcs!N2:N37", "Calcs!HS2:JY37");
      const fRes = await withRetry(() =>
        sheets.spreadsheets.values.batchGet({
          spreadsheetId: t.sheetId,
          ranges: fRanges,
          valueRenderOption: "FORMULA",
        })
      );
      const byRange = new Map(
        (fRes.data.valueRanges || []).map((vr) => {
          const [tab, rng] = String(vr.range || "").split("!");
          return [`${tab}!${String(rng || "").split(":")[0]}`, vr.values || []];
        })
      );

      if (sheetByTitle.has("ConfCalcs")) {
        const ccRowCount = Number(sheetByTitle.get("ConfCalcs").gridProperties?.rowCount || 5002);
        const ccMax = Math.min(ccRowCount, Math.max(500, jobMaxRowsByTab.Confirmed + 50));
        const epRows = Array.from({ length: ccMax - 1 }, (_, i) => [buildWave10ConfCalcsEpFormula(i + 2)]);
        const euRows = Array.from({ length: ccMax - 1 }, (_, i) => [buildWave10ConfCalcsEuFormula(i + 2)]);
        updates.push(
          { range: `ConfCalcs!EP2:EP${ccMax}`, values: epRows },
          { range: `ConfCalcs!EU2:EU${ccMax}`, values: euRows },
        );
        for (const [startA1, endA1] of [["IW2", "JC2"], ["JK2", "JM2"]]) {
          const row = byRange.get(`ConfCalcs!${startA1}`)?.[0] || [];
          if (row.length > 0) {
            updates.push({
              range: `ConfCalcs!${startA1}:${endA1}`,
              values: [row.map(rewriteCalcsIncomeFormulaToPassthroughColQ)],
            });
          }
        }
      }
      if (sheetByTitle.has("PipeCalcs")) {
        const pcRowCount = Number(sheetByTitle.get("PipeCalcs").gridProperties?.rowCount || 1000);
        const pcMax = Math.min(pcRowCount, Math.max(300, jobMaxRowsByTab.Pipeline + 50));
        const epRows = Array.from({ length: pcMax - 1 }, (_, i) => [buildWave10ConfCalcsEpFormula(i + 2)]);
        updates.push({ range: `PipeCalcs!EP2:EP${pcMax}`, values: epRows });
        for (const [startA1, endA1] of [["IW2", "JC2"], ["JK2", "JM2"]]) {
          const row = byRange.get(`PipeCalcs!${startA1}`)?.[0] || [];
          if (row.length > 0) {
            updates.push({
              range: `PipeCalcs!${startA1}:${endA1}`,
              values: [row.map(rewriteCalcsIncomeFormulaToPassthroughColQ)],
            });
          }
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

        // Rewrite Calcs!HS2:JY37 (PL1..PL4 Income cols) coalesced by column to minimize write calls
        const hsStart0 = colLetterToIdx0("HS");
        const plBlock = byRange.get("Calcs!HS2") || [];
        const maxPlCols = plBlock.reduce((m, rowArr) => Math.max(m, (rowArr || []).length), 0);
        for (let cOff = 0; cOff < maxPlCols; cOff++) {
          let colChanged = false;
          const colValues = plBlock.map((rowArr) => {
            const orig = rowArr?.[cOff] ?? "";
            if (!isFormulaStr(orig)) return [orig];
            const rewritten = rewriteCalcsIncomeFormulaToPassthroughColQ(orig);
            if (rewritten !== orig) {
              colChanged = true;
              calcsPlRewrites++;
            }
            return [rewritten];
          });
          if (colChanged && colValues.length > 0) {
            const colL = colIdx0ToLetter(hsStart0 + cOff);
            updates.push({ range: `Calcs!${colL}2:${colL}${colValues.length + 1}`, values: colValues });
          }
        }

        updates.push({ range: "Calcs!JZ1:KA1", values: [["Confirmed contractor costs (Wave 10)", "Pipeline contractor costs @ % (Wave 10)"]] });
        const calcsMonths = Math.max(36, nCol.length, hCol.length);
        updates.push({
          range: `Calcs!JZ2:JZ${calcsMonths + 1}`,
          values: Array.from({ length: calcsMonths }, (_, i) => [buildWave10CalcsContractorRollupFormula("", { row1: i + 2, isPipeline: false })]),
        });
        updates.push({
          range: `Calcs!KA2:KA${calcsMonths + 1}`,
          values: Array.from({ length: calcsMonths }, (_, i) => [buildWave10CalcsContractorRollupFormula("", { row1: i + 2, isPipeline: true })]),
        });
      }
    }

    // 4. Performance labels + R30, R31, R41, Dashboard A13:A14 & Outgoings R9 + R111
    if (sheetByTitle.has("Performance")) {
      for (const [cell, formulaOrLabel] of Object.entries(WAVE10_PERFORMANCE_LABEL_FORMULAS)) {
        updates.push({ range: `Performance!${cell}`, values: [[formulaOrLabel]] });
      }
      for (let mi = 0; mi < monthCols36.length; mi++) {
        const col = monthCols36[mi];
        updates.push(
          { range: `Performance!${col}30`, values: [[buildWave10PerformanceR30Formula(col)]] },
          { range: `Performance!${col}31`, values: [[buildWave10PerformanceR31Formula(col)]] },
          { range: `Performance!${col}41`, values: [[buildWave10PerformanceR41Formula(col)]] },
          { range: `Performance!${col}63`, values: [[buildWave10PerformanceR63Formula(col, mi + 1)]] },
        );
      }
    }
    if (sheetByTitle.has("Dashboard")) {
      updates.push(
        { range: "Dashboard!A13", values: [[WAVE10_DASHBOARD_A13_FORMULA]] },
        { range: "Dashboard!A14", values: [[WAVE10_DASHBOARD_A14_FORMULA]] },
      );
    }
    if (sheetByTitle.has("Outgoings")) {
      for (let mi = 0; mi < monthCols36.length; mi++) {
        const col = monthCols36[mi];
        updates.push(
          { range: `Outgoings!${col}9`, values: [[buildWave10OutgoingsR9Formula(mi + 1)]] },
          { range: `Outgoings!${col}111`, values: [[buildWave10OutgoingsR111Formula(col, hasRow119)]] },
        );
      }
    }

    console.log(
      `  [${t.label}] ver=${currentTplVer || "?"} bridge=${t.bridgeMode} contr=${t.dcCfg.useDirectContractorCosts} pt=${t.dcCfg.useDirectPassthroughCosts} jcPct=${t.dcCfg.jobCostingPct} | confMax=${jobMaxRowsByTab.Confirmed} pipeMax=${jobMaxRowsByTab.Pipeline} expandCalcsCols=+${calcsColExpandLen} ahMigrated=${migratedAhCells} kRewritten=${rewrittenKCells} mCleared=${clearedMCells} plRewrites=${calcsPlRewrites} | dbPatch={jobs:${dbPatch.jobs}, layouts:${dbPatch.layouts}, periods:${dbPatch.periods}} | ${updates.length} range update(s), ${dimRequests.length} vis req(s)`
    );

    if (opts.apply) {
      if (preWriteDimRequests.length > 0) {
        await withRetry(() =>
          sheets.spreadsheets.batchUpdate({
            spreadsheetId: t.sheetId,
            requestBody: { requests: preWriteDimRequests },
          })
        );
      }
      for (const batch of chunkArray(updates, 100)) {
        await withRetry(() =>
          sheets.spreadsheets.values.batchUpdate({
            spreadsheetId: t.sheetId,
            requestBody: { valueInputOption: "USER_ENTERED", data: batch },
          })
        );
      }
      if (dimRequests.length > 0) {
        await withRetry(() =>
          sheets.spreadsheets.batchUpdate({
            spreadsheetId: t.sheetId,
            requestBody: { requests: dimRequests },
          })
        );
      }

      // Allow Google Sheets recalculation before error scan
      await new Promise((resolve) => setTimeout(resolve, 1200));
      const scanRanges = [
        "KeyInfo!A1:F20",
        `Confirmed!K1:AH${Math.min(jobMaxRowsByTab.Confirmed, 500)}`,
        "ConfCalcs!EP1:EU20",
        "Calcs!E1:O37",
        "Calcs!JZ1:KA37",
        "Performance!G29:AX43",
        "Performance!G55:AX66",
        "Dashboard!A1:AX26",
        "Outgoings!G9:AX9",
        "Outgoings!G111:AX111",
      ].filter((r) => sheetByTitle.has(r.split("!")[0]));
      const errScan = await withRetry(() =>
        sheets.spreadsheets.values.batchGet({
          spreadsheetId: t.sheetId,
          ranges: scanRanges,
          valueRenderOption: "FORMATTED_VALUE",
        })
      );
      const errs = (errScan.data.valueRanges || []).flatMap((vr) => findFormulaErrors(vr.range, vr.values || []));
      if (errs.length > 0) {
        console.error(`    ERROR tokens found on ${t.label}:`, errs.slice(0, 12));
        process.exitCode = 1;
        continue;
      }
      console.log(`    OK — 0 formula error tokens verified on ${t.label}.`);

      if (t.clientId && (dbPatch.jobs > 0 || dbPatch.layouts > 0 || dbPatch.periods > 0)) {
        await recalculateClientPureRelational({
          clientId: t.clientId,
          clientName: t.clientName,
          persist: true,
        });
        await invalidatePmaClientCache(t.clientName).catch(() => {});
        console.log(`    Recalculated Pure Relational engine & invalidated cache for ${t.label}.`);
      }

      if (t.bridgeMode === "live" && t.clientId) {
        const pushRes = await pushSupabaseClientToSheet(t.label, { waitForLockMs: 30000 });
        console.log(`    Re-anchored Sheet Bridge baseline for ${t.label}: ${pushRes?.summary || "ok"}`);
      }
    }
  }
  console.log(`\nDone (${opts.apply ? "applied" : "dry-run only — 0 writes performed"}).\n`);
}

main()
  .then(() => setTimeout(() => process.exit(process.exitCode || 0), 50))
  .catch((err) => {
    console.error("FATAL:", err?.message || err);
    setTimeout(() => process.exit(1), 50);
  });
