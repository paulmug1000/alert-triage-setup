/**
 * ============================================================================
 * REPAIR LIVE GOOGLE SHEETS & CLIENT TEMPLATE FOR TRACK 3 ANOMALIES
 * ============================================================================
 * Idempotent, --dry-run by default (--apply required to write).
 * Applies 5 safe, targeted repairs across CLIENT_TEMPLATE + all live bridged
 * Client Google Sheets (with Rule 8 --only=APPTEST test-sheet-first support):
 *   1. Budget boundary missing formulas:
 *      - Budget!F58 & F112 Cost pm formula (only when missing `=`)
 *      - Budget!T/AI/AX totals for rows [58, 112, 126, 149, 251] (only when missing `=`)
 *   2. Cash!23 & Cash!65 missing VAT-flag formulas (`B..AK`, only when missing `=`)
 *   3. Outgoings!243 direct `SUMIFS(OutgNotes!...)` across 36 monthly cols +
 *      repair broken `Monthly!FT:FX` `#REF!` / mismatched block header refs
 *   4. Outgoings!A111 floating-point `"55.%"` fix via `ROUND(A112*100,2)`
 *   5. Beyond the Blueprint Dashboard!G211:H211 static label restore
 *
 * Usage:
 *   cd pulse-management-system
 *   node --env-file=.env.local scripts/repair-sheets-track3-anomalies.mjs              # dry-run
 *   node --env-file=.env.local scripts/repair-sheets-track3-anomalies.mjs --apply --only=APPTEST
 *   node --env-file=.env.local scripts/repair-sheets-track3-anomalies.mjs --apply
 * ============================================================================
 */

import { getSupabaseAdmin } from "../services/supabaseClient.js";
import {
  getPrimaryRawGoogleClients,
  withRetry,
  colIndexToLetter,
} from "../services/sheetsClient.js";

const DEFAULT_CLIENT_TEMPLATE_ID = "1KE0CRs8a92WMzyxy6rMZtr6d9D7cGMpUB3YLV89xjno";

const col0ToLetter = (col0) => colIndexToLetter(col0 + 1);

const BUDGET_BOUNDARY_ROWS = [58, 112, 126, 149, 251];
const OUTGOINGS_36_MONTH_COLS = [];
for (let c = 6; c <= 17; c++) OUTGOINGS_36_MONTH_COLS.push(col0ToLetter(c)); // G..R
for (let c = 21; c <= 32; c++) OUTGOINGS_36_MONTH_COLS.push(col0ToLetter(c)); // V..AG
for (let c = 36; c <= 47; c++) OUTGOINGS_36_MONTH_COLS.push(col0ToLetter(c)); // AK..AV
if (
  OUTGOINGS_36_MONTH_COLS.length !== 36 ||
  OUTGOINGS_36_MONTH_COLS[0] !== "G" ||
  OUTGOINGS_36_MONTH_COLS[35] !== "AV" ||
  col0ToLetter(1) !== "B" ||
  col0ToLetter(36) !== "AK"
) {
  throw new Error("Column letter invariant check failed.");
}

const MONTHLY_OG_COLS = [
  { col: "FT", srcCol: "$GW" },
  { col: "FU", srcCol: "$GX" },
  { col: "FV", srcCol: "$GY" },
  { col: "FW", srcCol: "$GZ" },
  { col: "FX", srcCol: "$HA" },
];

const FATAL_SHEET_ERRORS = new Set(["#REF!", "#ERROR!", "#VALUE!", "#NAME?", "#DIV/0!"]);

function parseArgs(argv) {
  const opts = {
    apply: false,
    templateOnly: false,
    only: "",
  };
  for (const a of argv) {
    if (a === "--apply") opts.apply = true;
    else if (a === "--dry-run") opts.apply = false;
    else if (a === "--template-only") opts.templateOnly = true;
    else if (a.startsWith("--only=")) opts.only = a.slice("--only=".length).trim();
  }
  return opts;
}

function assertValidFormula(formula, label) {
  const s = String(formula ?? "").trim();
  if (!s.startsWith("=")) {
    throw new Error(`Invalid non-formula generated for ${label}: ${s}`);
  }
  if (s.includes("#REF!")) {
    throw new Error(`Generated formula contains #REF! for ${label}: ${s}`);
  }
  if (/:\$?\d+\b/.test(s)) {
    throw new Error(`Malformed open-row range (missing column letter) for ${label}: ${s}`);
  }
}

function buildBudgetCostPmFormula(rowNum) {
  return `=(B${rowNum}/12)+if(B${rowNum}="","",if(B${rowNum}/12<KeyInfo!$B$83,0,((B${rowNum}/12)-KeyInfo!$B$83)*KeyInfo!$C$84))+if((B${rowNum}/12)<KeyInfo!$B$90,0,if((B${rowNum}/12)>KeyInfo!$B$91,(KeyInfo!$B$91-KeyInfo!$B$90)*KeyInfo!$C$93,((B${rowNum}/12)-KeyInfo!$B$90)*KeyInfo!$C$93))`;
}

function buildOutgoingsR243SumifsFormula(colLetter) {
  return `=SUMIFS(OutgNotes!$GZ$3:$GZ$1002, OutgNotes!$HD$3:$HD$1002, ">="&EOMONTH(${colLetter}$1,-1)+1, OutgNotes!$HD$3:$HD$1002, "<="&EOMONTH(${colLetter}$1,0), OutgNotes!$HG$3:$HG$1002, "*OG*")`;
}

function buildMonthlyFilterFormula(srcCol, headerRowNum) {
  return `=FILTER(OutgNotes!${srcCol}$3:${srcCol}$1002, (OutgNotes!$HD$3:$HD$1002 <= $F$${headerRowNum}) * (OutgNotes!$HD$3:$HD$1002 >= $E$${headerRowNum}) * REGEXMATCH(OutgNotes!$HG$3:$HG$1002, "OG"))`;
}

async function resolveTargets(opts) {
  const supabase = getSupabaseAdmin();
  const { data: sysRow } = await supabase
    .from("system_config")
    .select("value")
    .eq("key", "client_provisioning_templates")
    .maybeSingle();
  const templateId = String(sysRow?.value?.clientTemplateId || DEFAULT_CLIENT_TEMPLATE_ID).trim();

  const targets = [];
  if (!opts.only || opts.only.toUpperCase() === "CLIENT_TEMPLATE") {
    targets.push({ name: "CLIENT_TEMPLATE", sheetId: templateId, isTemplate: true });
  }
  if (!opts.templateOnly) {
    const { data: clients, error } = await supabase
      .from("clients")
      .select("client_name, client_sheet_id, status")
      .eq("status", "live")
      .order("client_name", { ascending: true });
    if (error) throw error;
    for (const c of clients || []) {
      const sid = String(c.client_sheet_id || "").trim();
      if (!sid || sid.startsWith("sb-")) continue;
      if (opts.only && c.client_name.toLowerCase() !== opts.only.toLowerCase()) continue;
      targets.push({ name: c.client_name, sheetId: sid, isTemplate: false });
    }
  }
  return targets;
}

async function inspectTarget(sheets, target) {
  const metaResp = await withRetry(() =>
    sheets.spreadsheets.get({
      spreadsheetId: target.sheetId,
      fields: "sheets.properties.title",
    })
  );
  const existingTabs = new Set((metaResp?.data?.sheets || []).map((s) => s?.properties?.title).filter(Boolean));
  const hasMonthlyTab = existingTabs.has("Monthly");

  const ranges = [
    "Budget!F58:F112",       // 0
    "Budget!T58:T251",       // 1
    "Budget!AI58:AI251",     // 2
    "Budget!AX58:AX251",     // 3
    "Cash!B23:AK23",         // 4
    "Cash!B65:AK65",         // 5
    "Outgoings!A111",        // 6
    "Outgoings!G243:AV243",  // 7
  ];
  let btbIdx = 8;
  let monthlyEfIdx = -1;
  let monthlyFtFxIdx = -1;
  if (hasMonthlyTab) {
    monthlyEfIdx = ranges.length;
    ranges.push("Monthly!E1:F3500");
    monthlyFtFxIdx = ranges.length;
    ranges.push("Monthly!FT1:FX3500");
    btbIdx = ranges.length;
  }
  if (target.name === "Beyond the Blueprint") {
    ranges.push("Dashboard!G211:H211");
  }

  const [fRes, vRes] = await Promise.all([
    withRetry(() =>
      sheets.spreadsheets.values.batchGet({
        spreadsheetId: target.sheetId,
        ranges,
        valueRenderOption: "FORMULA",
      })
    ),
    hasMonthlyTab
      ? withRetry(() =>
          sheets.spreadsheets.values.batchGet({
            spreadsheetId: target.sheetId,
            ranges: ["Monthly!E1:F3500"],
            valueRenderOption: "FORMATTED_VALUE",
          })
        )
      : Promise.resolve({ data: { valueRanges: [] } }),
  ]);

  const vr = fRes.data.valueRanges || [];
  const monthlyVals = hasMonthlyTab ? vRes.data.valueRanges?.[0]?.values || [] : [];
  const edits = [];

  // 1. Budget boundary missing formulas
  const budF = vr[0]?.values || [];
  for (const r of [58, 112]) {
    const cur = String(budF[r - 58]?.[0] ?? "").trim();
    if (!cur.startsWith("=")) {
      const formula = buildBudgetCostPmFormula(r);
      assertValidFormula(formula, `${target.name} Budget!F${r}`);
      edits.push({ category: "budget_boundary", range: `Budget!F${r}`, formula, prev: cur });
    }
  }
  const budT = vr[1]?.values || [];
  const budAI = vr[2]?.values || [];
  const budAX = vr[3]?.values || [];
  for (const r of BUDGET_BOUNDARY_ROWS) {
    const idx = r - 58;
    const curT = String(budT[idx]?.[0] ?? "").trim();
    if (!curT.startsWith("=")) {
      const f = `=SUM(G${r}:R${r})`;
      assertValidFormula(f, `${target.name} Budget!T${r}`);
      edits.push({ category: "budget_boundary", range: `Budget!T${r}`, formula: f, prev: curT });
    }
    const curAI = String(budAI[idx]?.[0] ?? "").trim();
    if (!curAI.startsWith("=")) {
      const f = `=SUM(V${r}:AG${r})`;
      assertValidFormula(f, `${target.name} Budget!AI${r}`);
      edits.push({ category: "budget_boundary", range: `Budget!AI${r}`, formula: f, prev: curAI });
    }
    const curAX = String(budAX[idx]?.[0] ?? "").trim();
    if (!curAX.startsWith("=")) {
      const f = `=SUM(AK${r}:AV${r})`;
      assertValidFormula(f, `${target.name} Budget!AX${r}`);
      edits.push({ category: "budget_boundary", range: `Budget!AX${r}`, formula: f, prev: curAX });
    }
  }

  // 2. Cash!23 & Cash!65 missing VAT-flag formulas
  const cash23 = vr[4]?.values?.[0] || [];
  const cash65 = vr[5]?.values?.[0] || [];
  for (let m = 0; m < 36; m++) {
    const col = col0ToLetter(1 + m);
    const cur23 = String(cash23[m] ?? "").trim();
    if (!cur23.startsWith("=")) {
      const f23 = `=if(KeyInfo!$B$10="Accrual","",if(KeyInfo!$F$6=${(m % 3) + 1},"VAT",""))`;
      assertValidFormula(f23, `${target.name} Cash!${col}23`);
      edits.push({ category: "cash_vat_flag", range: `Cash!${col}23`, formula: f23, prev: cur23 });
    }
    const cur65 = String(cash65[m] ?? "").trim();
    if (!cur65.startsWith("=")) {
      const f65 = `=${col}23`;
      assertValidFormula(f65, `${target.name} Cash!${col}65`);
      edits.push({ category: "cash_vat_flag", range: `Cash!${col}65`, formula: f65, prev: cur65 });
    }
  }

  // 3a. Outgoings!A111 ROUND(A112*100,2)
  const outA111 = String(vr[6]?.values?.[0]?.[0] ?? "").trim();
  if (
    /^=\s*If\s*\(\s*A112\s*=\s*0\s*,\s*""\s*,\s*CONCATENATE\s*\(\s*"Making up CoS to "\s*,\s*A112\s*\*\s*100\s*,\s*"%"\s*\)\s*\)$/i.test(
      outA111
    )
  ) {
    const f111 = `=If(A112=0,"", CONCATENATE("Making up CoS to ",ROUND(A112*100,2),"%"))`;
    assertValidFormula(f111, `${target.name} Outgoings!A111`);
    edits.push({ category: "outgoings_a111_round", range: "Outgoings!A111", formula: f111, prev: outA111 });
  }

  // 3b. Outgoings!243 direct SUMIFS across 36 monthly cols
  const out243Row = vr[7]?.values?.[0] || [];
  for (const colLetter of OUTGOINGS_36_MONTH_COLS) {
    // range starts at G (0-based idx 6)
    const offset = (colLetter.length === 1
      ? colLetter.charCodeAt(0) - 65
      : (colLetter.charCodeAt(0) - 64) * 26 + (colLetter.charCodeAt(1) - 65)) - 6;
    const cur243 = String(out243Row[offset] ?? "").trim();
    if (cur243.includes("Monthly!$FW")) {
      const f243 = buildOutgoingsR243SumifsFormula(colLetter);
      assertValidFormula(f243, `${target.name} Outgoings!${colLetter}243`);
      edits.push({ category: "outgoings_r243_sumifs", range: `Outgoings!${colLetter}243`, formula: f243, prev: cur243.slice(0, 60) });
    }
  }

  // 3c. Monthly!FT:FX broken #REF! / mismatched header row references (only if Monthly tab still exists)
  if (hasMonthlyTab && monthlyEfIdx >= 0 && monthlyFtFxIdx >= 0) {
    const monthlyEfFormulas = vr[monthlyEfIdx]?.values || [];
    const monthlyFtFx = vr[monthlyFtFxIdx]?.values || [];
    const headerRows = [];
    for (let r0 = 0; r0 < Math.max(monthlyEfFormulas.length, monthlyVals.length); r0++) {
      const eForm = String(monthlyEfFormulas[r0]?.[0] ?? "");
      const eVal = String(monthlyVals[r0]?.[0] ?? "");
      const fVal = String(monthlyVals[r0]?.[1] ?? "");
      if ((eForm.includes("EOMONTH") || /^1-[A-Z][a-z]{2}-\d{4}$/.test(eVal)) && fVal.trim() !== "") {
        headerRows.push(r0 + 1);
      }
    }
    for (const H of headerRows) {
      const dataRow1 = H + 4;
      const rowArr = monthlyFtFx[dataRow1 - 1] || [];
      for (let ci = 0; ci < MONTHLY_OG_COLS.length; ci++) {
        const { col, srcCol } = MONTHLY_OG_COLS[ci];
        const cellForm = String(rowArr[ci] ?? "").trim();
        if (!cellForm.includes("OutgNotes!")) continue;
        const hasRefErr = cellForm.includes("#REF!");
        const refMatches = [...cellForm.matchAll(/\$[EF]\$?(\d+)\b/g)].map((m) => Number(m[1]));
        const hasMismatchedHeader = refMatches.some((n) => n !== H);
        if (hasRefErr || hasMismatchedHeader) {
          const nextF = buildMonthlyFilterFormula(srcCol, H);
          assertValidFormula(nextF, `${target.name} Monthly!${col}${dataRow1}`);
          edits.push({
            category: "monthly_og_filter_ref",
            range: `Monthly!${col}${dataRow1}`,
            formula: nextF,
            prev: cellForm.slice(0, 60),
          });
        }
      }
    }
  }

  // 5. Beyond the Blueprint Dashboard!G211:H211 static label restore
  if (target.name === "Beyond the Blueprint" && vr[btbIdx]) {
    const row211 = vr[btbIdx].values?.[0] || [];
    const curG = String(row211[0] ?? "").trim();
    const curH = String(row211[1] ?? "").trim();
    if (!curG.startsWith("=")) {
      const fg = '=if(KeyInfo!$F$12="None","",G$170*KeyInfo!$F$11)';
      assertValidFormula(fg, `${target.name} Dashboard!G211`);
      edits.push({ category: "dashboard_row211", range: "Dashboard!G211", formula: fg, prev: curG });
    }
    if (!curH.startsWith("=")) {
      const fh = '=if(KeyInfo!$F$12="None","",H$170*KeyInfo!$F$11)';
      assertValidFormula(fh, `${target.name} Dashboard!H211`);
      edits.push({ category: "dashboard_row211", range: "Dashboard!H211", formula: fh, prev: curH });
    }
  }

  return edits;
}

async function applyEditsAndVerify(sheets, target, edits) {
  const data = edits.map((e) => ({
    range: e.range,
    values: [[e.formula]],
  }));

  for (let i = 0; i < data.length; i += 200) {
    const chunk = data.slice(i, i + 200);
    await withRetry(() =>
      sheets.spreadsheets.values.batchUpdate({
        spreadsheetId: target.sheetId,
        requestBody: {
          valueInputOption: "USER_ENTERED",
          data: chunk,
        },
      })
    );
  }

  const readBackRanges = edits.map((e) => e.range);
  const readErrors = [];
  for (let i = 0; i < readBackRanges.length; i += 100) {
    const chunkRanges = readBackRanges.slice(i, i + 100);
    const rb = await withRetry(() =>
      sheets.spreadsheets.values.batchGet({
        spreadsheetId: target.sheetId,
        ranges: chunkRanges,
        valueRenderOption: "FORMATTED_VALUE",
      })
    );
    const vrs = rb.data.valueRanges || [];
    for (let j = 0; j < chunkRanges.length; j++) {
      const rng = chunkRanges[j];
      const val = String(vrs[j]?.values?.[0]?.[0] ?? "").trim();
      const isMonthly = rng.startsWith("Monthly!");
      if (FATAL_SHEET_ERRORS.has(val) || (!isMonthly && val === "#N/A")) {
        readErrors.push({ range: rng, val });
      }
    }
  }
  return { readErrors };
}

async function run() {
  const opts = parseArgs(process.argv.slice(2));
  const { rawSheets: sheets } = getPrimaryRawGoogleClients();
  const targets = await resolveTargets(opts);

  console.log(
    `\n=== Track 3 Sheet Anomaly Repair (${opts.apply ? "APPLY" : "DRY-RUN"}, targets=${targets.length}) ===`
  );
  if (targets.length === 0) {
    console.log("No matching targets found.");
    process.exit(0);
  }

  let totalEdits = 0;
  let totalReadErrors = 0;

  for (const target of targets) {
    const edits = await inspectTarget(sheets, target);
    const byCategory = {};
    for (const e of edits) byCategory[e.category] = (byCategory[e.category] || 0) + 1;

    if (edits.length === 0) {
      console.log(`  [OK] ${target.name}: 0 repairs needed`);
      continue;
    }

    totalEdits += edits.length;
    console.log(`  [PLAN] ${target.name}: ${edits.length} cell(s) -> ${JSON.stringify(byCategory)}`);

    if (!opts.apply) {
      for (const sample of edits.slice(0, 5)) {
        console.log(`     sample ${sample.range}: prev=${JSON.stringify(sample.prev)} -> ${sample.formula.slice(0, 90)}`);
      }
      continue;
    }

    const { readErrors } = await applyEditsAndVerify(sheets, target, edits);
    if (readErrors.length > 0) {
      totalReadErrors += readErrors.length;
      console.error(`  [ERROR] ${target.name}: ${readErrors.length} readback formula error(s):`, readErrors);
    } else {
      console.log(`  [APPLIED] ${target.name}: ${edits.length} cell(s) updated & verified clean`);
    }
  }

  console.log(`\nSummary: mode=${opts.apply ? "APPLY" : "DRY-RUN"}, plannedOrApplied=${totalEdits}, readErrors=${totalReadErrors}`);
  if (totalReadErrors > 0) {
    process.exitCode = 1;
  }
  process.exit(totalReadErrors > 0 ? 1 : 0);
}

run().catch((err) => {
  console.error("Repair script failed:", err);
  process.exit(1);
});
