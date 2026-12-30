/**
 * ============================================================================
 * PULSE CLI — WAVE 9 CLIENT SHEET TEMPLATE FORMULA MIGRATION (`v9.0` -> `v9.1`)
 * ============================================================================
 * Coordinated upgrade of all 7 approved legacy Client Google Sheet template
 * formula quirks (`9.1`–`9.7`) in lockstep with `calcEngine/*` (`wave9FormulaVersion.js`).
 *
 * Safety & Hardening (`AGENTS.md` Rules 8, 14 & 15):
 *   - Defaults strictly to `--dry-run` (0 Google Sheet writes, 0 Supabase writes).
 *   - Requires explicit `--apply` to mutate.
 *   - Preserves static overrides, `IMPORTRANGE` formulas, custom M8 Year 0 tax
 *     literals, manually cleared Cash!R23 cells, and confirmed VAT!J32:J35 bills.
 *   - 100% idempotent (safe to re-run without double-wrapping formulas).
 *   - Verifies zero Google Sheets error tokens (`#REF!`, `#NAME?`, `#VALUE!`,
 *     `#N/A`, `#DIV/0!`, `#ERROR!`, `#NUM!`, `#NULL!`) after every apply.
 *
 * Usage:
 *   node --env-file=.env.local scripts/migrate-wave9-sheet-formulas.mjs --all
 *   node --env-file=.env.local scripts/migrate-wave9-sheet-formulas.mjs --client "APPTEST" --apply
 *   node --env-file=.env.local scripts/migrate-wave9-sheet-formulas.mjs --all --include-archived --apply
 * ============================================================================
 */

import fs from "node:fs";
import path from "node:path";
import { WAVE9_TEMPLATE_VERSION } from "../services/calcEngine/wave9FormulaVersion.js";

const DEFAULT_CLIENT_TEMPLATE_ID = "1KE0CRs8a92WMzyxy6rMZtr6d9D7cGMpUB3YLV89xjno";
const SHEET_ERROR_RE = /^#(REF!|NAME\?|VALUE!|N\/A|DIV\/0!|ERROR!|NUM!|NULL!)(?:\s|$)/;

const FY_MONTH_BANDS = [
  { startM: 0, startCol: "G", endCol: "R" },
  { startM: 12, startCol: "V", endCol: "AG" },
  { startM: 24, startCol: "AK", endCol: "AV" },
];

export function colIdx0ToLetter(col0) {
  let n = col0 + 1;
  let out = "";
  while (n > 0) {
    const rem = (n - 1) % 26;
    out = String.fromCharCode(65 + rem) + out;
    n = Math.floor((n - 1) / 26);
  }
  return out;
}

export function colLetterToIdx0(colLetter) {
  const clean = String(colLetter || "").replace(/\$/g, "").trim().toUpperCase();
  let idx1 = 0;
  for (let i = 0; i < clean.length; i++) {
    idx1 = idx1 * 26 + (clean.charCodeAt(i) - 64);
  }
  return idx1 - 1;
}

export function buildGpByPlR33Formula(colLetter) {
  return `=if(or(KeyInfo!$B$15="Income",KeyInfo!$D$8="Contractors"),Dashboard!${colLetter}13,Dashboard!${colLetter}14)`;
}

export function buildSalariesL73Formula() {
  return "=(L355-M355-O355-P355-R355)";
}

export function buildVatJFormula(srcRow) {
  return `=if(KeyInfo!$F$6=1,-G${srcRow}-H${srcRow},0)`;
}

export function buildPerformanceT66Formula(profitCellRef) {
  return `=if(${profitCellRef}<=0,0,LET(d,1+MAX(0,INT(N(KeyInfo!$D$10))),u,250000/d,l,50000/d,if(${profitCellRef}>=u,${profitCellRef}*0.25,if(${profitCellRef}<=l,${profitCellRef}*0.19,(${profitCellRef}*0.25)-((u-${profitCellRef})*3/200)))))`;
}

export function transformCashTaxFloorFormula(formulaStr) {
  if (typeof formulaStr !== "string") return null;
  const trimmed = formulaStr.trim();
  if (!trimmed.startsWith("=")) return null;
  if (/IMPORTRANGE/i.test(trimmed)) return null;
  if (!/KeyInfo!\$B\$10\s*=\s*"Transfers"/i.test(trimmed)) return null;
  if (!/-Performance!\$?[A-Z]+\$?(?:63|58)\b/i.test(trimmed)) return null;
  const next = trimmed.replace(
    /(?<!MIN\(0,\s?)-Performance!(\$?[A-Z]+\$?(?:63|58))\b/gi,
    "MIN(0,-Performance!$1)"
  );
  return next === trimmed ? null : next;
}

export function buildCashR23VatMarkerFormula(slotQ) {
  return `=if(or(KeyInfo!$B$10="Transfers",KeyInfo!$B$10="Accrual"),"",if(KeyInfo!$F$6=${slotQ},"VAT",""))`;
}

export function buildBudgetR40Formula(colLetter) {
  return `=if(KeyInfo!$B$16="No",${colLetter}113+${colLetter}114+${colLetter}121+${colLetter}122+${colLetter}144+${colLetter}145+${colLetter}259+${colLetter}260+if(and(KeyInfo!$B$15<>"Income",KeyInfo!$D$8="Contractors"),${colLetter}18,0),${colLetter}114+${colLetter}122+${colLetter}145+${colLetter}260)`;
}

export function buildOutgoingsR111Formula(colLetter, hasRow119 = false) {
  const divExpr = hasRow119
    ? `(${colLetter}$118*$E$118+${colLetter}$119*$E$119)`
    : `(${colLetter}$118*$E$118)`;
  return `=if(or($A$112=0,KeyInfo!$B$16="No"),"",if(${colLetter}112="ZERO",0,if(((Dashboard!${colLetter}$9*$A$112)-Dashboard!${colLetter}$13-N(Dashboard!${colLetter}$14)-${colLetter}$6-${colLetter}$9-${colLetter}$235-sumproduct(${colLetter}$12:${colLetter}$110,$E$12:$E$110)-${divExpr})<0,0,(Dashboard!${colLetter}$9*$A$112)-Dashboard!${colLetter}$13-N(Dashboard!${colLetter}$14)-${colLetter}$6-${colLetter}$9-${colLetter}$235-sumproduct(${colLetter}$12:${colLetter}$110,$E$12:$E$110)-${divExpr})))`;
}

function findSheetFormulaErrors(values = []) {
  const errors = [];
  for (let r = 0; r < values.length; r++) {
    const row = Array.isArray(values[r]) ? values[r] : [];
    for (let c = 0; c < row.length; c++) {
      const s = String(row[c] ?? "").trim();
      if (SHEET_ERROR_RE.test(s)) {
        errors.push({ row: r + 1, col: c + 1, val: s });
      }
    }
  }
  return errors;
}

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

function buildMonthColLetters36() {
  const cols = [];
  for (const band of FY_MONTH_BANDS) {
    const startIdx = colLetterToIdx0(band.startCol);
    for (let i = 0; i < 12; i++) cols.push(colIdx0ToLetter(startIdx + i));
  }
  return cols;
}

function parseArgs(argv) {
  const opts = {
    apply: false,
    all: false,
    includeArchived: false,
    templateOnly: false,
    client: "",
    json: false,
  };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === "--apply") opts.apply = true;
    else if (a === "--dry-run") opts.apply = false;
    else if (a === "--all") opts.all = true;
    else if (a === "--include-archived") opts.includeArchived = true;
    else if (a === "--template-only") opts.templateOnly = true;
    else if (a === "--json") opts.json = true;
    else if (a.startsWith("--client=")) opts.client = a.slice("--client=".length).trim();
    else if (a === "--client" && argv[i + 1]) opts.client = String(argv[++i]).trim();
  }
  return opts;
}

async function planSheetFormulaUpdates({ rawSheets, sheetId, assocCount = 0 }) {
  const meta = await rawSheets.spreadsheets.get({
    spreadsheetId: sheetId,
    fields: "sheets(properties(title,gridProperties(rowCount,columnCount)))",
  });
  const tabProps = new Map();
  for (const s of meta?.data?.sheets || []) {
    const title = s?.properties?.title;
    if (!title) continue;
    tabProps.set(title, {
      rows: Number(s?.properties?.gridProperties?.rowCount || 0),
      cols: Number(s?.properties?.gridProperties?.columnCount || 0),
    });
  }

  const readRanges = [];
  const hasTabCell = (tab, minRow, minCol = 1) => {
    const p = tabProps.get(tab);
    return Boolean(p && p.rows >= minRow && p.cols >= minCol);
  };

  if (hasTabCell("KeyInfo", 10, 4)) readRanges.push("'KeyInfo'!A1:D10");
  else if (hasTabCell("KeyInfo", 1, 1)) readRanges.push("'KeyInfo'!A1:A1");

  if (hasTabCell("GPbyPL", 33, 48)) {
    for (const b of FY_MONTH_BANDS) readRanges.push(`'GPbyPL'!${b.startCol}33:${b.endCol}33`);
  }
  if (hasTabCell("Salaries", 73, 12)) readRanges.push("'Salaries'!L73:L73");
  if (hasTabCell("VAT", 35, 10)) readRanges.push("'VAT'!J32:J35");
  if (hasTabCell("Performance", 66, 20)) readRanges.push("'Performance'!T66:T66");
  if (hasTabCell("Performance", 66, 35)) readRanges.push("'Performance'!AI66:AI66");
  if (hasTabCell("Performance", 66, 50)) readRanges.push("'Performance'!AX66:AX66");
  if (hasTabCell("Cash", 61, 37)) {
    readRanges.push("'Cash'!C19:AK19");
    readRanges.push("'Cash'!C61:AK61");
  }
  if (hasTabCell("Cash", 23, 37)) readRanges.push("'Cash'!B23:AK23");
  if (hasTabCell("Budget", 40, 48)) {
    for (const b of FY_MONTH_BANDS) readRanges.push(`'Budget'!${b.startCol}40:${b.endCol}40`);
  }
  if (hasTabCell("Outgoings", 111, 48)) {
    for (const b of FY_MONTH_BANDS) readRanges.push(`'Outgoings'!${b.startCol}111:${b.endCol}111`);
  }

  const batchGetRes =
    readRanges.length > 0
      ? await rawSheets.spreadsheets.values.batchGet({
          spreadsheetId: sheetId,
          ranges: readRanges,
          valueRenderOption: "FORMULA",
        })
      : { data: { valueRanges: [] } };

  const byKey = new Map();
  for (const vr of batchGetRes?.data?.valueRanges || []) {
    const cleanKey = String(vr.range || "").replace(/'/g, "");
    byKey.set(cleanKey, vr.values || []);
  }
  const getRangeVals = (tab, a1) => {
    const k1 = `${tab}!${a1}`;
    if (byKey.has(k1)) return byKey.get(k1);
    for (const [k, v] of byKey.entries()) {
      if (k.startsWith(`${tab}!${a1.split(":")[0]}`)) return v;
    }
    return [];
  };

  const updates = [];
  const countsByItem = {
    keyInfo: 0,
    "9.1_gpByPlR33": 0,
    "9.2_salariesL73": 0,
    "9.3_vatJ32_35": 0,
    "9.4_perfT66": 0,
    "9.4_cashR19_61": 0,
    "9.5_budgetR40": 0,
    "9.6_outgoingsR111": 0,
    "9.7_cashR23": 0,
  };
  const verifyRanges = [];

  // KeyInfo!A1 (templateVersion -> v9.1) + optional C10:D10 associated companies
  if (hasTabCell("KeyInfo", 1, 1)) {
    const kiVals = getRangeVals("KeyInfo", "A1:D10").length
      ? getRangeVals("KeyInfo", "A1:D10")
      : getRangeVals("KeyInfo", "A1:A1");
    const curVer = String(kiVals?.[0]?.[0] ?? "").trim();
    if (curVer !== WAVE9_TEMPLATE_VERSION) {
      updates.push({ range: "'KeyInfo'!A1", values: [[WAVE9_TEMPLATE_VERSION]] });
      countsByItem.keyInfo += 1;
    }
    if (assocCount > 0 && hasTabCell("KeyInfo", 10, 4)) {
      const curLbl = String(kiVals?.[9]?.[2] ?? "").trim();
      const curVal = Number(kiVals?.[9]?.[3]);
      if (curLbl !== "Associated companies" || curVal !== assocCount) {
        updates.push({ range: "'KeyInfo'!C10:D10", values: [["Associated companies", assocCount]] });
        countsByItem.keyInfo += 1;
      }
    }
  }

  // 9.1 GPbyPL!R33
  if (hasTabCell("GPbyPL", 33, 48)) {
    for (const b of FY_MONTH_BANDS) {
      const curRow = getRangeVals("GPbyPL", `${b.startCol}33:${b.endCol}33`)?.[0] || [];
      const startIdx = colLetterToIdx0(b.startCol);
      const nextRow = [];
      let changed = false;
      for (let i = 0; i < 12; i++) {
        const col = colIdx0ToLetter(startIdx + i);
        const cur = String(curRow[i] ?? "").trim();
        const target = buildGpByPlR33Formula(col);
        nextRow.push(target);
        if (cur !== target) {
          changed = true;
          countsByItem["9.1_gpByPlR33"] += 1;
        }
      }
      if (changed) {
        const range = `'GPbyPL'!${b.startCol}33:${b.endCol}33`;
        updates.push({ range, values: [nextRow] });
        verifyRanges.push(range);
      }
    }
  }

  // 9.2 Salaries!L73
  if (hasTabCell("Salaries", 73, 12)) {
    const cur = String(getRangeVals("Salaries", "L73:L73")?.[0]?.[0] ?? "").trim();
    const norm = cur.replace(/\s+/g, "").toUpperCase();
    const target = buildSalariesL73Formula();
    if (norm === "=(L355-M355-Q355-R355)" || norm === "=L355-M355-Q355-R355") {
      updates.push({ range: "'Salaries'!L73", values: [[target]] });
      verifyRanges.push("'Salaries'!L73");
      countsByItem["9.2_salariesL73"] += 1;
    }
  }

  // 9.3 VAT!J32:J35
  if (hasTabCell("VAT", 35, 10)) {
    const rows = getRangeVals("VAT", "J32:J35");
    const pairs = [
      [32, 8],
      [33, 15],
      [34, 22],
      [35, 29],
    ];
    for (let i = 0; i < pairs.length; i++) {
      const [rowNum, srcRow] = pairs[i];
      const cur = String(rows?.[i]?.[0] ?? "").trim();
      const target = buildVatJFormula(srcRow);
      if (
        cur !== target &&
        /^=\s*if\(\s*KeyInfo!\$F\$6\s*=\s*1\s*,\s*(?:0|-G\d+-H\d+)\s*,\s*0\s*\)$/i.test(cur)
      ) {
        updates.push({ range: `'VAT'!J${rowNum}`, values: [[target]] });
        verifyRanges.push(`'VAT'!J${rowNum}`);
        countsByItem["9.3_vatJ32_35"] += 1;
      }
    }
  }

  // 9.4 Performance!T66, AI66, AX66
  for (const [col, minCol, pRef] of /** @type {Array<[string, number, string]>} */ ([
    ["T", 20, "T57"],
    ["AI", 35, "AI57"],
    ["AX", 50, "AX57"],
  ])) {
    if (!hasTabCell("Performance", 66, minCol)) continue;
    const cur = String(getRangeVals("Performance", `${col}66:${col}66`)?.[0]?.[0] ?? "").trim();
    const target = buildPerformanceT66Formula(pRef);
    if (cur.startsWith("=") && cur !== target && (cur.includes("250000") || cur.includes("LET(d,"))) {
      const range = `'Performance'!${col}66`;
      updates.push({ range, values: [[target]] });
      verifyRanges.push(range);
      countsByItem["9.4_perfT66"] += 1;
    }
  }

  // 9.4 Cash!C19:AK19 & Cash!C61:AK61
  if (hasTabCell("Cash", 61, 37)) {
    for (const rowNum of [19, 61]) {
      const curRow = getRangeVals("Cash", `C${rowNum}:AK${rowNum}`)?.[0] || [];
      for (let i = 0; i < 35; i++) {
        const col = colIdx0ToLetter(2 + i);
        const cur = String(curRow[i] ?? "").trim();
        const transformed = transformCashTaxFloorFormula(cur);
        if (transformed) {
          const range = `'Cash'!${col}${rowNum}`;
          updates.push({ range, values: [[transformed]] });
          verifyRanges.push(range);
          countsByItem["9.4_cashR19_61"] += 1;
        }
      }
    }
  }

  // 9.7 Cash!B23:AK23
  if (hasTabCell("Cash", 23, 37)) {
    const curRow = getRangeVals("Cash", "B23:AK23")?.[0] || [];
    const nextRow = [];
    let changed = false;
    for (let m = 0; m < 36; m++) {
      const cur = String(curRow[m] ?? "").trim();
      const slotQ = (m % 3) + 1;
      const target = buildCashR23VatMarkerFormula(slotQ);
      if (cur && /KeyInfo!\$F\$6\s*=/i.test(cur) && cur !== target) {
        nextRow.push(target);
        changed = true;
        countsByItem["9.7_cashR23"] += 1;
      } else {
        nextRow.push(cur);
      }
    }
    if (changed) {
      updates.push({ range: "'Cash'!B23:AK23", values: [nextRow] });
      verifyRanges.push("'Cash'!B23:AK23");
    }
  }

  // 9.5 Budget!R40
  if (hasTabCell("Budget", 40, 48)) {
    for (const b of FY_MONTH_BANDS) {
      const curRow = getRangeVals("Budget", `${b.startCol}40:${b.endCol}40`)?.[0] || [];
      const startIdx = colLetterToIdx0(b.startCol);
      const nextRow = [];
      let changed = false;
      for (let i = 0; i < 12; i++) {
        const col = colIdx0ToLetter(startIdx + i);
        const cur = String(curRow[i] ?? "").trim();
        const target = buildBudgetR40Formula(col);
        if (/^=\s*if\(\s*KeyInfo!\$B\$16\s*=\s*"No"/i.test(cur) && cur !== target) {
          nextRow.push(target);
          changed = true;
          countsByItem["9.5_budgetR40"] += 1;
        } else {
          nextRow.push(cur);
        }
      }
      if (changed) {
        const range = `'Budget'!${b.startCol}40:${b.endCol}40`;
        updates.push({ range, values: [nextRow] });
        verifyRanges.push(range);
      }
    }
  }

  // 9.6 Outgoings!R111
  if (hasTabCell("Outgoings", 111, 48)) {
    for (const b of FY_MONTH_BANDS) {
      const curRow = getRangeVals("Outgoings", `${b.startCol}111:${b.endCol}111`)?.[0] || [];
      const startIdx = colLetterToIdx0(b.startCol);
      const nextRow = [];
      let changed = false;
      for (let i = 0; i < 12; i++) {
        const col = colIdx0ToLetter(startIdx + i);
        const cur = String(curRow[i] ?? "").trim();
        if (cur.startsWith("=") && cur.includes("$A$112")) {
          const hasRow119 = cur.includes("$119");
          const target = buildOutgoingsR111Formula(col, hasRow119);
          const normCur = cur.replace(/\s+/g, "");
          const normTarget = target.replace(/\s+/g, "");
          if (normCur !== normTarget) {
            nextRow.push(target);
            changed = true;
            countsByItem["9.6_outgoingsR111"] += 1;
          } else {
            nextRow.push(cur);
          }
        } else {
          nextRow.push(cur);
        }
      }
      if (changed) {
        const range = `'Outgoings'!${b.startCol}111:${b.endCol}111`;
        updates.push({ range, values: [nextRow] });
        verifyRanges.push(range);
      }
    }
  }

  return { updates, verifyRanges, countsByItem, tabCount: tabProps.size };
}

export function assertWave9FormulasValid() {
  const sampleCols = buildMonthColLetters36();
  if (sampleCols.length !== 36) throw new Error("Expected 36 month columns.");
  if (!buildSalariesL73Formula().includes("O355-P355-R355")) throw new Error("Invalid Salaries!L73 formula.");
  const floorSample = transformCashTaxFloorFormula('=if(KeyInfo!$B$10="Transfers",-Performance!G63,0)');
  if (floorSample !== '=if(KeyInfo!$B$10="Transfers",MIN(0,-Performance!G63),0)') {
    throw new Error(`Invalid Cash floor transform: ${floorSample}`);
  }
  const m8Custom = transformCashTaxFloorFormula('=if(KeyInfo!$B$10="Transfers",-Performance!N63,-20097.63)');
  if (m8Custom !== '=if(KeyInfo!$B$10="Transfers",MIN(0,-Performance!N63),-20097.63)') {
    throw new Error(`Custom M8 literal not preserved: ${m8Custom}`);
  }
  if (transformCashTaxFloorFormula(floorSample) !== null) {
    throw new Error("transformCashTaxFloorFormula must be idempotent.");
  }
}

async function applyCashAdjustmentsFormulaUpgrade({ sb, clientId, apply }) {
  const { data: rows, error } = await sb
    .from("pulse_cash_adjustments")
    .select("id, sheet_row_num, sheet_col_idx, period_ym, formula")
    .eq("client_id", clientId)
    .in("sheet_row_num", [19, 61]);
  if (error) throw error;
  let updated = 0;
  for (const r of rows || []) {
    const nextFormula = transformCashTaxFloorFormula(r.formula);
    if (!nextFormula) continue;
    updated += 1;
    if (apply) {
      const { error: uErr } = await sb
        .from("pulse_cash_adjustments")
        .update({ formula: nextFormula })
        .eq("id", r.id)
        .eq("client_id", clientId);
      if (uErr) throw uErr;
    }
  }
  return updated;
}

async function main() {
  loadEnvLocalIfNeeded();
  assertWave9FormulasValid();
  const opts = parseArgs(process.argv.slice(2));

  const [
    { getSupabaseAdmin },
    { getPrimaryRawGoogleClients },
    { redisClient },
    { invalidateTenantKeyInfoCache },
    { recalculateClientPureRelational },
    { invalidatePmaClientCache },
  ] = await Promise.all([
    import("../services/supabaseClient.js"),
    import("../services/sheetsClient.js"),
    import("../services/redisClient.js"),
    import("../services/tenantKeyInfoService.js"),
    import("../services/calcEngine/pureRelationalCalcEngine.js"),
    import("../services/cacheService.js"),
  ]);

  try {
    const sb = getSupabaseAdmin();
    const { rawSheets } = getPrimaryRawGoogleClients();

    const { data: sysRow } = await sb
      .from("system_config")
      .select("value")
      .eq("key", "client_provisioning_templates")
      .maybeSingle();
    const clientTemplateId = String(sysRow?.value?.clientTemplateId || DEFAULT_CLIENT_TEMPLATE_ID).trim();

    const [{ data: clients, error: clErr }, { data: tkis, error: tkiErr }] = await Promise.all([
      sb
        .from("clients")
        .select("id, client_name, client_sheet_id, master_sheet_id, status, metadata")
        .order("client_name"),
      sb.from("tenant_key_info").select("client_id, key_info_extra"),
    ]);
    if (clErr) throw clErr;
    if (tkiErr) throw tkiErr;

    const tkiByClientId = new Map((tkis || []).map((t) => [t.client_id, t]));
    const targets = [];
    if (opts.templateOnly) {
      targets.push({ name: "CLIENT_TEMPLATE", isTemplate: true, sheetId: clientTemplateId, client: null });
    } else if (opts.client) {
      const match = (clients || []).find(
        (c) => String(c.client_name || "").trim().toLowerCase() === opts.client.toLowerCase()
      );
      if (!match) throw new Error(`Client '${opts.client}' not found in Supabase.`);
      targets.push({
        name: match.client_name,
        isTemplate: false,
        sheetId: match.client_sheet_id && !String(match.client_sheet_id).startsWith("sb-") ? match.client_sheet_id : null,
        client: match,
      });
    } else {
      if (opts.all) {
        targets.push({ name: "CLIENT_TEMPLATE", isTemplate: true, sheetId: clientTemplateId, client: null });
      }
      for (const c of clients || []) {
        const effStatus = String(c?.metadata?.statusOverride || c?.status || "live").trim().toLowerCase();
        if (effStatus !== "live" && !opts.includeArchived) continue;
        targets.push({
          name: `${c.client_name} (${effStatus})`,
          isTemplate: false,
          sheetId: c.client_sheet_id && !String(c.client_sheet_id).startsWith("sb-") ? c.client_sheet_id : null,
          client: c,
        });
      }
    }

    if (!opts.json) {
      console.log(
        `\n[${opts.apply ? "APPLY" : "DRY-RUN"}] Wave 9 template formula migration (${WAVE9_TEMPLATE_VERSION}) — ${targets.length} target(s)...\n`
      );
    }

    const results = [];
    for (const target of targets) {
      const tki = target.client ? tkiByClientId.get(target.client.id) || null : null;
      const assocCount = Math.max(
        0,
        Math.min(50, Math.floor(Number(tki?.key_info_extra?.corpTaxConfig?.associatedCompaniesCount) || 0))
      );

      let sheetPlan = { updates: [], verifyRanges: [], countsByItem: {}, tabCount: 0 };
      const errors = [];

      if (target.sheetId) {
        sheetPlan = await planSheetFormulaUpdates({
          rawSheets,
          sheetId: target.sheetId,
          assocCount,
        });
        if (opts.apply && sheetPlan.updates.length > 0) {
          await rawSheets.spreadsheets.values.batchUpdate({
            spreadsheetId: target.sheetId,
            requestBody: {
              valueInputOption: "USER_ENTERED",
              data: sheetPlan.updates,
            },
          });
          await new Promise((r) => setTimeout(r, 1500));
          if (sheetPlan.verifyRanges.length > 0) {
            const verifyRes = await rawSheets.spreadsheets.values.batchGet({
              spreadsheetId: target.sheetId,
              ranges: sheetPlan.verifyRanges,
              valueRenderOption: "UNFORMATTED_VALUE",
            });
            for (const vr of verifyRes?.data?.valueRanges || []) {
              const errs = findSheetFormulaErrors(vr.values || []);
              if (errs.length > 0) {
                errors.push({ range: vr.range, count: errs.length, first: errs[0] });
              }
            }
          }
        }
      }

      let dbCashAdjUpdated = 0;
      let dbRecalcRan = false;
      if (target.client) {
        dbCashAdjUpdated = await applyCashAdjustmentsFormulaUpgrade({
          sb,
          clientId: target.client.id,
          apply: opts.apply,
        });

        if (opts.apply && errors.length === 0) {
          const nextExtra = {
            ...(tki?.key_info_extra && typeof tki.key_info_extra === "object" ? tki.key_info_extra : {}),
            templateVersion: WAVE9_TEMPLATE_VERSION,
            wave9FormulasMigrated: true,
            wave9MigratedAt: new Date().toISOString(),
          };
          const { error: upErr } = await sb
            .from("tenant_key_info")
            .update({ key_info_extra: nextExtra })
            .eq("client_id", target.client.id);
          if (upErr) throw upErr;

          invalidateTenantKeyInfoCache(target.client.client_name, target.client.id);
          await recalculateClientPureRelational({
            clientId: target.client.id,
            clientName: target.client.client_name,
            persist: true,
            dirtyDomains: null,
            forceRefreshHeaders: true,
          });
          dbRecalcRan = true;
          await invalidatePmaClientCache(
            target.client.client_sheet_id || target.client.id,
            target.client.master_sheet_id || null,
            ["all"]
          );
        }
      }

      const rowResult = {
        name: target.name,
        mode: opts.apply ? "applied" : "dry_run",
        hasSheet: Boolean(target.sheetId),
        sheetUpdates: sheetPlan.updates.length,
        dbCashAdjUpdated,
        dbRecalcRan,
        countsByItem: sheetPlan.countsByItem,
        errors,
      };
      results.push(rowResult);

      if (!opts.json) {
        console.log(
          `  ${errors.length === 0 ? "OK" : "ERROR"} | ${rowResult.name} | mode=${rowResult.mode} | sheet=${rowResult.hasSheet ? "yes" : "virtual"} | rangeUpdates=${rowResult.sheetUpdates} | dbCashAdj=${rowResult.dbCashAdjUpdated} | recalc=${rowResult.dbRecalcRan} | errors=${errors.length}`
        );
        console.log(`       items=${JSON.stringify(rowResult.countsByItem)}`);
        if (errors.length > 0) console.log(`       ERROR DETAILS=${JSON.stringify(errors)}`);
      }
    }

    if (opts.json) {
      console.log(JSON.stringify({ version: WAVE9_TEMPLATE_VERSION, apply: opts.apply, results }, null, 2));
    }

    const totalErr = results.reduce((s, r) => s + r.errors.length, 0);
    if (totalErr > 0) process.exitCode = 1;
  } finally {
    try {
      if (redisClient?.isOpen && typeof redisClient.quit === "function") {
        await redisClient.quit().catch(() => {});
      }
    } catch {}
  }
}

const isCliEntry =
  process.argv[1] &&
  path.resolve(process.argv[1]).toLowerCase() ===
    path.resolve(new URL(import.meta.url).pathname.replace(/^\/([A-Za-z]:)/, "$1")).toLowerCase();

if (isCliEntry) {
  main().catch((err) => {
    console.error("migrate-wave9-sheet-formulas failed:", err);
    process.exitCode = 1;
  });
}
