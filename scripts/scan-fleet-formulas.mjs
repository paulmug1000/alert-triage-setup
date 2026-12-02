/**
 * ============================================================================
 * PULSE PHASE 9.0: READ-ONLY FLEET FORMULA, BLUEPRINT & KEYINFO SCANNER
 * ============================================================================
 * Strictly read-only diagnostic CLI (`--dry-run` default; makes ZERO mutations).
 * Usage:
 *   node scripts/scan-fleet-formulas.mjs
 *   node scripts/scan-fleet-formulas.mjs --client APPTEST --report path/to/report.md
 * ============================================================================
 */

import fs from "fs";
import path from "path";
import { createClient } from "@supabase/supabase-js";
import {
  computeFyCalendar,
  extractTypedKeyInfoFromGrids,
} from "../services/tenantKeyInfoService.js";
import {
  compileA1FormulaToSemantic,
  renderSemanticFormulaToA1,
  colLetterToIdx0,
} from "../services/semanticFormulaService.js";

const CORE_FINANCIAL_CALC_TABS = [
  "KeyInfo",
  "Confirmed",
  "Pipeline",
  "Salaries",
  "Outgoings",
  "OutgNotes",
  "Budget",
  "NBtoFind",
  "ConfCalcs",
  "PipeCalcs",
  "Calcs",
  "ErrorCheck",
  "Performance",
  "Dashboard",
  "GPbyPL",
  "VAT",
  "Cash",
  "Year0Data",
];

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
  const opts = { client: null, report: null, includeArchived: false, dryRun: true };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === "--client" && argv[i + 1]) opts.client = argv[++i];
    else if (a === "--report" && argv[i + 1]) opts.report = argv[++i];
    else if (a === "--include-archived") opts.includeArchived = true;
    else if (a === "--dry-run") opts.dryRun = true;
  }
  return opts;
}

async function fetchAllPaginated(sb, table, selectCols, applyFilter = null, orderCol = "id") {
  const out = [];
  for (let from = 0; ; from += 1000) {
    let q = sb.from(table).select(selectCols);
    if (typeof applyFilter === "function") q = applyFilter(q);
    q = q.order(orderCol, { ascending: true }).range(from, from + 999);
    const { data, error } = await q;
    if (error) throw new Error(`${table} query failed: ${error.message}`);
    if (!Array.isArray(data) || data.length === 0) break;
    out.push(...data);
    if (data.length < 1000) break;
  }
  return out;
}

function normalizeA1TokensForCompare(formula) {
  return String(formula || "")
    .replace(/\s+/g, "")
    .replace(/\$/g, "")
    .toUpperCase();
}

/**
 * Converts A1 cell references in an expanded tab formula into relative `R[dr]C[dc]`
 * signatures (or `$R$C` if anchored) so structurally identical rows compare equal.
 */
function canonicalizeFormulaSignature(formula, r0, c0) {
  const str = String(formula || "").trim();
  if (!str.startsWith("=")) return str;
  const r1 = r0 + 1;
  const c1 = c0 + 1;
  return str
    .replace(/\s+/g, " ")
    .replace(/([A-Za-z0-9_]+!)?(\$?)([A-Z]{1,3})(\$?)(\d+)/g, (m, prefix, absC, colLet, absR, rowStr) => {
      const targetC0 = colLetterToIdx0(colLet);
      const targetR1 = parseInt(rowStr, 10);
      if (targetC0 < 0 || !Number.isFinite(targetR1)) return m;
      const colSig = absC === "$" ? `$C${targetC0 + 1}` : `C[${targetC0 + 1 - c1}]`;
      const rowSig = absR === "$" ? `$R${targetR1}` : `R[${targetR1 - r1}]`;
      return `${prefix || ""}${rowSig}${colSig}`;
    });
}

function normalizeCellCoord(cellCoord) {
  const m = String(cellCoord || "").trim().match(/^([A-Z]{1,3})(\d+)$/i);
  if (!m) return null;
  return { c0: colLetterToIdx0(m[1]), r0: parseInt(m[2], 10) - 1, col: m[1].toUpperCase(), row1: parseInt(m[2], 10) };
}

function findSecretLeaks(obj, secretSnippets) {
  if (!secretSnippets.length) return [];
  const json = JSON.stringify(obj);
  const hits = [];
  for (const s of secretSnippets) {
    if (s && s.length >= 8 && json.includes(s)) hits.push(`<secret len=${s.length}>`);
  }
  return hits;
}

let _redisClientRef = null;

async function main() {
  loadEnvLocalIfNeeded();
  const { expandClientTabFromStorage_ } = await import("../services/masterEngineCore.js");
  const { redisClient } = await import("../services/redisClient.js");
  _redisClientRef = redisClient;
  const opts = parseArgs(process.argv.slice(2));
  const url = process.env.SUPABASE_URL;
  const key = process.env.SUPABASE_SERVICE_ROLE_KEY;
  if (!url || !key) {
    throw new Error("Missing SUPABASE_URL or SUPABASE_SERVICE_ROLE_KEY.");
  }

  const sb = createClient(url, key, {
    auth: { persistSession: false, autoRefreshToken: false, detectSessionInUrl: false },
  });

  const startedAt = Date.now();
  const lines = [];
  const logMd = (s = "") => lines.push(s);

  logMd("# Phase 9.0 — Fleet Formula, Blueprint & KeyInfo Audit Report");
  logMd(`Generated: ${new Date().toISOString()} (Read-only mode: \`true\`)`);
  logMd("");

  // 1. Load clients & existing tenant_key_info + client_key_info_grid
  let clients = await fetchAllPaginated(
    sb,
    "clients",
    "id, client_name, normalized_key, status, calc_exec_mode, phase8_mode"
  );
  clients.sort((a, b) => a.client_name.localeCompare(b.client_name));
  if (opts.client) {
    clients = clients.filter((c) => c.client_name.toLowerCase() === opts.client.toLowerCase());
  }

  const activeClients = opts.includeArchived
    ? clients
    : clients.filter((c) => String(c.status || "").toLowerCase() !== "archived");

  const tkiRows = await fetchAllPaginated(sb, "tenant_key_info", "*", null, "client_id");
  const tkiByClientId = new Map(tkiRows.map((r) => [r.client_id, r]));

  const cfgRows = await fetchAllPaginated(sb, "pulse_financial_configs", "client_id, client_name, client_key_info_grid", null, "client_id");
  const cfgByClientId = new Map(cfgRows.map((r) => [r.client_id, r]));

  const fyCalByClientId = new Map();
  const typedKeyInfoReport = [];

  for (const c of clients) {
    const existingTki = tkiByClientId.get(c.id) || null;
    const clientKiGrid = cfgByClientId.get(c.id)?.client_key_info_grid || null;

    // Collect dummy check tokens for any raw secret cells in KeyInfo (`R2:U3`, `X35`) to verify ZERO leakage
    const secretCheckTokens = [];
    if (Array.isArray(clientKiGrid)) {
      for (const r0 of [1, 2]) {
        for (const c0 of [17, 18, 19, 20]) {
          const v = String(clientKiGrid[r0]?.[c0] ?? "").trim();
          if (v && v.length >= 8) secretCheckTokens.push(v);
        }
      }
      const x35 = String(clientKiGrid[34]?.[23] ?? "").trim();
      if (x35 && x35.length >= 8) secretCheckTokens.push(x35);
    }

    const extracted = extractTypedKeyInfoFromGrids({
      clientId: c.id,
      clientName: c.client_name,
      normalizedKey: c.normalized_key,
      clientKeyInfoGrid: clientKiGrid,
      existingTenantKeyInfo: existingTki,
    });
    const secretLeaks = findSecretLeaks(extracted, secretCheckTokens);
    const fyCal = computeFyCalendar(extracted.fy_start_date);
    fyCalByClientId.set(c.id, fyCal);

    typedKeyInfoReport.push({
      clientName: c.client_name,
      status: c.status,
      fyStartDate: extracted.fy_start_date,
      fyCalOk: Boolean(fyCal && fyCal.months.length === 36),
      taxYearsCount: Object.keys(extracted.payroll_tax_tables || {}).length,
      vatScheme: extracted.vat_payment_scheme,
      vatRate: extracted.vat_rate,
      taxPaymentMethod: extracted.tax_payment_method,
      revenueMode: extracted.revenue_or_income_mode,
      dcMode: extracted.direct_costs_mode,
      profitSharePct: extracted.profit_share_pct,
      bankCount: (extracted.bank_account_details || []).length,
      secretLeaks,
    });
  }

  // 2. Audit ALL 8 Relational Custom Formula Tables
  const categoryTotals = {
    literal: 0,
    pure_arithmetic: 0,
    standard_template: 0,
    semantic_ref: 0,
    unclassified: 0,
    roundTripMismatch: 0,
  };
  const tableSummaries = [];
  const unclassifiedItems = [];
  const roundTripMismatches = [];
  const reconRefsFound = [];

  const recordFormulaAudit = (tableName, clientObj, loc, rawFormula, { contextTab = "Cash", rowIndex1 = null, colIndex0 = null } = {}) => {
    const fyCal = clientObj ? fyCalByClientId.get(clientObj.id) : null;
    const res = compileA1FormulaToSemantic(rawFormula, {
      contextTab,
      fyCalendar: fyCal,
      rowIndex1,
      colIndex0,
    });
    categoryTotals[res.kind] = (categoryTotals[res.kind] || 0) + 1;

    if (res.kind === "unclassified" || !res.ok) {
      unclassifiedItems.push({
        table: tableName,
        client: clientObj?.client_name || "?",
        loc,
        raw: rawFormula,
        unresolved: res.unresolvedRefs || [res.error || "UNKNOWN"],
      });
    } else if (res.kind === "semantic_ref" || res.kind === "standard_template") {
      if (res.semanticFormula.includes("@{")) {
        const back = renderSemanticFormulaToA1(res.semanticFormula, { contextTab, fyCalendar: fyCal, rowIndex1 });
        if (!back.ok || normalizeA1TokensForCompare(back.a1Formula) !== normalizeA1TokensForCompare(rawFormula)) {
          categoryTotals.roundTripMismatch++;
          roundTripMismatches.push({
            table: tableName,
            client: clientObj?.client_name || "?",
            loc,
            raw: rawFormula,
            semantic: res.semanticFormula,
            renderedBack: back.a1Formula,
          });
        }
      }
      for (const r of res.refs || []) {
        if (r.startsWith("recon.")) {
          reconRefsFound.push({ clientId: clientObj?.id, clientName: clientObj?.client_name, loc, ref: r, raw: rawFormula });
        }
      }
    }
    return res;
  };

  const clientById = new Map(clients.map((c) => [c.id, c]));

  // 2a. pulse_cash_adjustments
  {
    const rows = await fetchAllPaginated(
      sb,
      "pulse_cash_adjustments",
      "id, client_id, client_name, sheet_row_num, sheet_col_idx, section_key, period_ym, semantic_line_key, formula",
      (q) => q.neq("formula", "")
    );
    const counts = { total: 0, pure_arithmetic: 0, standard_template: 0, semantic_ref: 0, unclassified: 0 };
    for (const r of rows) {
      if (opts.client && r.client_name.toLowerCase() !== opts.client.toLowerCase()) continue;
      counts.total++;
      const res = recordFormulaAudit(
        "pulse_cash_adjustments",
        clientById.get(r.client_id),
        `${r.section_key}:${r.semantic_line_key}@r${r.sheet_row_num}c${r.sheet_col_idx}(${r.period_ym})`,
        r.formula,
        { contextTab: "Cash", rowIndex1: r.sheet_row_num, colIndex0: r.sheet_col_idx }
      );
      counts[res.kind] = (counts[res.kind] || 0) + 1;
    }
    tableSummaries.push({ table: "pulse_cash_adjustments.formula", ...counts });
  }

  // 2b. Map-based JSONB formula columns
  const jsonFormulaTables = [
    { table: "pulse_jobs", col: "field_formulas", contextTab: "Confirmed" },
    { table: "pulse_job_invoices", col: "field_formulas", contextTab: "Confirmed" },
    { table: "pulse_job_expenses", col: "field_formulas", contextTab: "Confirmed" },
    { table: "pulse_outgoing_items", col: "custom_formulas", contextTab: "Outgoings" },
    { table: "pulse_employees", col: "custom_formulas", contextTab: "Salaries" },
    { table: "pulse_budget_items", col: "custom_formulas", contextTab: "Budget" },
    { table: "pulse_nb_to_find", col: "custom_formulas", contextTab: "NBtoFind" },
  ];

  for (const spec of jsonFormulaTables) {
    const extraCol = spec.table === "pulse_employees" ? ", sheet_row_num" : "";
    const rows = await fetchAllPaginated(
      sb,
      spec.table,
      `id, client_id, client_name, ${spec.col}${extraCol}`,
      (q) => q.neq(spec.col, "{}")
    );
    const counts = { total: 0, pure_arithmetic: 0, standard_template: 0, semantic_ref: 0, unclassified: 0 };
    for (const r of rows) {
      if (opts.client && r.client_name.toLowerCase() !== opts.client.toLowerCase()) continue;
      const obj = r[spec.col] || {};
      for (const [k, val] of Object.entries(obj)) {
        if (k.startsWith("fg:")) continue; // cached display/value companion key
        const str = String(val ?? "").trim();
        if (!str.startsWith("=")) continue;
        counts.total++;
        const res = recordFormulaAudit(
          `${spec.table}.${spec.col}`,
          clientById.get(r.client_id),
          `id=${r.id.slice(0, 8)}[${k}]`,
          str,
          { contextTab: spec.contextTab, rowIndex1: r.sheet_row_num || null }
        );
        counts[res.kind] = (counts[res.kind] || 0) + 1;
      }
    }
    tableSummaries.push({ table: `${spec.table}.${spec.col}`, ...counts });
  }

  // 2c. pulse_contractor_entries
  {
    const rows = await fetchAllPaginated(
      sb,
      "pulse_contractor_entries",
      "id, client_id, client_name, period_ym, custom_formula",
      (q) => q.neq("custom_formula", "")
    );
    const counts = { total: 0, pure_arithmetic: 0, standard_template: 0, semantic_ref: 0, unclassified: 0 };
    for (const r of rows) {
      if (opts.client && r.client_name.toLowerCase() !== opts.client.toLowerCase()) continue;
      counts.total++;
      const res = recordFormulaAudit(
        "pulse_contractor_entries.custom_formula",
        clientById.get(r.client_id),
        `period=${r.period_ym}`,
        r.custom_formula,
        { contextTab: "OutgNotes" }
      );
      counts[res.kind] = (counts[res.kind] || 0) + 1;
    }
    tableSummaries.push({ table: "pulse_contractor_entries.custom_formula", ...counts });
  }

  // 2d. Inspect any Recon IMPORTRANGE cells found
  const reconDetails = [];
  for (const item of reconRefsFound) {
    const m = item.ref.match(/^recon\.(\d{4})\.cell:([A-Z]{1,3}\d+)$/);
    if (!m || !item.clientId) continue;
    const [, monthKey, cellCoord] = m;
    const coord = normalizeCellCoord(cellCoord);
    let labelGuess = "Unknown";
    let numericVal = null;

    const { data: periodRows } = await sb
      .from("bank_recon_periods")
      .select("closing_balance, expected_cash_flow, summary_metrics")
      .eq("client_id", item.clientId)
      .eq("month_key", monthKey)
      .limit(1);

    const { data: masterReconRows } = await sb
      .from("master_sheet_grids")
      .select("values_grid")
      .eq("client_id", item.clientId)
      .eq("sheet_role", "recon")
      .eq("tab_name", monthKey)
      .limit(1);

    const reconGrid = masterReconRows?.[0]?.values_grid;
    if (Array.isArray(reconGrid) && coord) {
      const headerCell = reconGrid[coord.r0 - 1]?.[coord.c0] ?? reconGrid[0]?.[coord.c0] ?? reconGrid[1]?.[coord.c0] ?? "";
      const rowLabel = reconGrid[coord.r0]?.[0] ?? reconGrid[coord.r0]?.[coord.c0 - 1] ?? "";
      numericVal = reconGrid[coord.r0]?.[coord.c0] ?? null;
      labelGuess = `grid[${coord.col}${coord.row1}] header=${JSON.stringify(headerCell)} rowLabel=${JSON.stringify(rowLabel)} val=${JSON.stringify(numericVal)}`;
    } else if (periodRows?.[0]) {
      labelGuess = `bank_recon_periods summary=${JSON.stringify(periodRows[0])}`;
    } else {
      labelGuess = `Recon '${monthKey}'!${cellCoord} (no recon grid snapshot cached; period row absent)`;
    }
    reconDetails.push({ ...item, monthKey, cellCoord, labelGuess });
  }

  // 3. Fleet Blueprint Structural Diff Audit (one client at a time, 18 CORE_FINANCIAL_CALC_TABS)
  const blueprintSignaturesByTab = new Map();
  const blueprintClientStats = [];

  for (const c of activeClients) {
    const { data: bps, error: bpErr } = await sb
      .from("pulse_client_tab_blueprints")
      .select("id, client_id, tab_name, row_count, col_count, base_values_grid, formulas_blueprint, notes_meta, blueprint_format_version")
      .eq("client_id", c.id)
      .in("tab_name", CORE_FINANCIAL_CALC_TABS);

    if (bpErr) {
      blueprintClientStats.push({ clientName: c.client_name, error: bpErr.message });
      continue;
    }

    const clientEntry = { clientName: c.client_name, tabsCount: (bps || []).length, totalFormulaCells: 0 };
    for (const bp of bps || []) {
      const mockRec = {
        row_count: bp.row_count || 0,
        col_count: bp.col_count || 0,
        values_grid: Array.isArray(bp.base_values_grid) ? bp.base_values_grid : [],
        formulas_grid: Array.isArray(bp.formulas_blueprint) ? bp.formulas_blueprint : [],
        notes_grid: bp.notes_meta && typeof bp.notes_meta === "object" ? { ...bp.notes_meta } : {},
      };
      // Expand first ~300 rows if huge so ConfCalcs/Confirmed scan stays fast yet complete on structural formulas
      expandClientTabFromStorage_(mockRec, bp.tab_name);
      const fGrid = mockRec.formulas_grid || [];
      let tabFormulaCount = 0;

      if (!blueprintSignaturesByTab.has(bp.tab_name)) {
        blueprintSignaturesByTab.set(bp.tab_name, new Map());
      }
      const tabCellMap = blueprintSignaturesByTab.get(bp.tab_name);

      // Focus structural comparison on header + control + canonical rows:
      // For Confirmed/Pipeline/ConfCalcs/PipeCalcs, rows 0..35 are enough because rows 1..5000 are R1C1 shifted copies
      const maxInspectRows =
        bp.tab_name === "Confirmed" ||
        bp.tab_name === "Pipeline" ||
        bp.tab_name === "ConfCalcs" ||
        bp.tab_name === "PipeCalcs"
          ? Math.min(fGrid.length, 30)
          : Math.min(fGrid.length, 400);

      for (let r0 = 0; r0 < maxInspectRows; r0++) {
        const row = fGrid[r0];
        if (!Array.isArray(row)) continue;
        for (let c0 = 0; c0 < row.length; c0++) {
          const cell = row[c0];
          if (typeof cell !== "string" || !cell.startsWith("=")) continue;
          tabFormulaCount++;
          const coordKey = `${r0 + 1}:${colLetterToIdx0(String(c0)) >= 0 ? c0 : c0}`; // r1:c0
          const sig = canonicalizeFormulaSignature(cell, r0, c0);
          if (!tabCellMap.has(coordKey)) tabCellMap.set(coordKey, new Map());
          const sigMap = tabCellMap.get(coordKey);
          if (!sigMap.has(sig)) sigMap.set(sig, { sampleRaw: cell, clients: [] });
          sigMap.get(sig).clients.push(c.client_name);
        }
      }
      clientEntry.totalFormulaCells += tabFormulaCount;
    }
    blueprintClientStats.push(clientEntry);
  }

  // Analyze divergences from fleet consensus
  const tabDivergenceSummary = [];
  for (const tabName of CORE_FINANCIAL_CALC_TABS) {
    const cellMap = blueprintSignaturesByTab.get(tabName);
    if (!cellMap) {
      tabDivergenceSummary.push({ tabName, cellsWithFormulas: 0, consensusCells: 0, divergentCoords: 0, samples: [] });
      continue;
    }
    let consensusCells = 0;
    let divergentCoords = 0;
    const sampleDiffs = [];
    for (const [coordKey, sigMap] of cellMap.entries()) {
      if (sigMap.size === 1) {
        consensusCells++;
      } else {
        divergentCoords++;
        if (sampleDiffs.length < 8) {
          const sorted = [...sigMap.entries()].sort((a, b) => b[1].clients.length - a[1].clients.length);
          const [topSig, topInfo] = sorted[0];
          const minority = sorted.slice(1).map(([sig, info]) => ({
            clients: info.clients,
            sampleRaw: info.sampleRaw,
            sig: sig.slice(0, 120),
          }));
          sampleDiffs.push({
            coordKey,
            majorityCount: topInfo.clients.length,
            majoritySample: topInfo.sampleRaw.slice(0, 120),
            minority,
          });
        }
      }
    }
    tabDivergenceSummary.push({
      tabName,
      cellsWithFormulas: cellMap.size,
      consensusCells,
      divergentCoords,
      samples: sampleDiffs,
    });
  }

  // 4. Build Markdown Report
  logMd("## 1. Relational Custom Formula Classification Summary");
  logMd("| Table / Column | Total Formulas | Pure Arithmetic | Standard Template | Semantic Ref (`@{...}`) | Unclassified |");
  logMd("| :--- | ---: | ---: | ---: | ---: | ---: |");
  for (const s of tableSummaries) {
    logMd(`| \`${s.table}\` | ${s.total} | ${s.pure_arithmetic} | ${s.standard_template} | ${s.semantic_ref} | ${s.unclassified} |`);
  }
  logMd("");
  logMd(`- **Round-trip A1 ↔ Semantic parity mismatches:** ${categoryTotals.roundTripMismatch}`);
  logMd(`- **Total unclassified formulas across fleet:** ${unclassifiedItems.length}`);
  logMd("");

  if (unclassifiedItems.length > 0) {
    logMd("### Unclassified Formulas (Require Review)");
    for (const u of unclassifiedItems.slice(0, 60)) {
      logMd(`- **${u.client}** \`${u.table}\` (${u.loc}): \`${u.raw.replace(/\n/g, " ")}\` — unresolved: \`${u.unresolved.join(", ")}\``);
    }
    if (unclassifiedItems.length > 60) {
      logMd(`- ... +${unclassifiedItems.length - 60} more`);
    }
    logMd("");
  }

  if (roundTripMismatches.length > 0) {
    logMd("### Round-Trip A1 <-> Semantic Mismatches");
    for (const m of roundTripMismatches.slice(0, 30)) {
      logMd(`- **${m.client}** \`${m.table}\` (${m.loc}): raw=\`${m.raw}\` -> sem=\`${m.semantic}\` -> back=\`${m.renderedBack}\``);
    }
    logMd("");
  }

  if (reconDetails.length > 0) {
    logMd("### Recon IMPORTRANGE References Found");
    for (const rd of reconDetails) {
      logMd(`- **${rd.clientName}** (${rd.loc}): \`${rd.raw}\` -> ${rd.labelGuess}`);
    }
    logMd("");
  }

  logMd("## 2. Fleet Blueprint Structural Consensus (`CORE_FINANCIAL_CALC_TABS`, sample rows 1..30/400)");
  logMd("| Tab | Inspected Formula Cells | Unanimous Consensus | Divergent Cells | Sample Deviations |");
  logMd("| :--- | ---: | ---: | ---: | :--- |");
  for (const t of tabDivergenceSummary) {
    const devNote = t.samples.length === 0
      ? "100% uniform"
      : t.samples.map((s) => `${s.coordKey} (${s.minority.map((m) => m.clients.join(",")).join("; ")})`).slice(0, 3).join(" | ");
    logMd(`| \`${t.tabName}\` | ${t.cellsWithFormulas} | ${t.consensusCells} | ${t.divergentCoords} | ${devNote} |`);
  }
  logMd("");

  for (const t of tabDivergenceSummary.filter((x) => x.samples.length > 0)) {
    logMd(`### Blueprint Deviations: \`${t.tabName}\` (${t.divergentCoords} coords total)`);
    for (const s of t.samples) {
      logMd(`- Coord \`${s.coordKey}\` (majority n=${s.majorityCount}: \`${s.majoritySample}\`)`);
      for (const m of s.minority) {
        logMd(`  - [${m.clients.join(", ")}]: \`${m.sampleRaw.replace(/\n/g, " ")}\``);
      }
    }
    logMd("");
  }

  logMd("## 3. Canonical Typed `tenant_key_info` Extraction Audit");
  logMd("| Client | Status | FY Start | 36m OK | Tax Yrs | VAT Scheme / Rate | Tax Method | Mode / DC | Banks | Secret Leaks |");
  logMd("| :--- | :--- | :--- | :---: | ---: | :--- | :--- | :--- | ---: | ---: |");
  for (const k of typedKeyInfoReport) {
    logMd(
      `| ${k.clientName} | ${k.status} | ${k.fyStartDate || "-"} | ${k.fyCalOk ? "YES" : "NO"} | ${k.taxYearsCount} | ${k.vatScheme} (${Math.round((k.vatRate || 0) * 100)}%) | ${k.taxPaymentMethod} | ${k.revenueMode} / ${k.dcMode} | ${k.bankCount} | ${k.secretLeaks.length} |`
    );
  }
  logMd("");
  logMd(`Completed in ${((Date.now() - startedAt) / 1000).toFixed(2)}s across ${clients.length} clients (${activeClients.length} non-archived).`);

  const output = lines.join("\n");
  if (opts.report) {
    fs.mkdirSync(path.dirname(opts.report), { recursive: true });
    fs.writeFileSync(opts.report, output, "utf8");
  }

  console.log(`=== FLEET FORMULA & BLUEPRINT SCAN COMPLETE (${((Date.now() - startedAt) / 1000).toFixed(2)}s) ===`);
  console.log(`Clients: ${clients.length} total (${activeClients.length} live)`);
  console.log("Formula counts:", JSON.stringify(categoryTotals));
  console.log("Round-trip mismatches:", roundTripMismatches.length);
  console.log("Unclassified formulas:", unclassifiedItems.length);
  console.log("Secret leaks in tenant_key_info extraction:", typedKeyInfoReport.reduce((acc, r) => acc + r.secretLeaks.length, 0));
  if (opts.report) console.log(`Full Markdown report written to: ${opts.report}`);
}

main()
  .catch((err) => {
    console.error("Scan failed:", err);
    process.exitCode = 1;
  })
  .finally(async () => {
    if (_redisClientRef?.isOpen) {
      await _redisClientRef.quit().catch(() => {});
    }
  });
