/**
 * ============================================================================
 * PULSE: MIGRATE FIXED-RETAINER MULTI-SLOT & CREDIT-NOTE REVENUE RECOGNITION
 * ============================================================================
 * Updates paired Client Google Sheets (`ConfCalcs`, `Calcs`, `RevenueConf`) so
 * fixed-schedule retainer child rows sum net fees across all 3 invoice slots
 * (`AP/AU`, `AW/BB`, `BD/BI`) including negative credit notes and part-paid
 * tranches, while preserving period month-span alignment (`spanFee`) on
 * 100%-credited months.
 *
 * Also supports checking & persisting `DAG_VECTORS_VERSION = 5` recalculation
 * for the targeted DB client(s) in `--apply` mode.
 *
 * Security & Safety (`AGENTS.md` Rules 8, 15, 16):
 *   - Strictly defaults to `--dry-run` (requires explicit `--apply` to mutate).
 *   - Requires at least one target flag: `--client "<Name>"`, `--only=<Name>`,
 *     `--template`, or `--all-clients`.
 *   - Fails closed if `ConfCalcs` Row 1 headers at cols EQ/ES/ET/HP/HR mismatch.
 *   - Test Sheet First: apply to `APPTEST` only until approved for wider rollout.
 *
 * Usage:
 *   cd pulse-management-system
 *   node --env-file=.env.local scripts/migrate-fixed-retainer-multislot-recognition.mjs --template --all-clients
 *   node --env-file=.env.local scripts/migrate-fixed-retainer-multislot-recognition.mjs --client "APPTEST" --apply
 *   node --env-file=.env.local scripts/migrate-fixed-retainer-multislot-recognition.mjs --template --all-clients --apply
 * ============================================================================
 */

import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

export const DEFAULT_CLIENT_TEMPLATE_ID = "1KE0CRs8a92WMzyxy6rMZtr6d9D7cGMpUB3YLV89xjno";
export const FATAL_SHEET_ERRORS = new Set(["#REF!", "#ERROR!", "#NAME?", "#VALUE!", "#NUM!"]);

export const EXPECTED_CONFCALCS_HEADERS = Object.freeze({
  146: "Start month",        // EQ
  148: "Months",             // ES
  149: "Revenue pm",         // ET
  223: "Income pm - retainer", // HP
  225: "Revenue pm - retainer", // HR
});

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

export function parseCliArgs(argv = []) {
  const opts = {
    clientName: "",
    template: false,
    allClients: false,
    dryRun: true,
    apply: false,
  };
  for (let i = 0; i < argv.length; i++) {
    const a = String(argv[i] || "").trim();
    if (a === "--apply") {
      opts.apply = true;
      opts.dryRun = false;
    } else if (a === "--dry-run") {
      opts.dryRun = true;
      opts.apply = false;
    } else if (a === "--template") {
      opts.template = true;
    } else if (a === "--all-clients") {
      opts.allClients = true;
    } else if (a.startsWith("--only=")) {
      opts.clientName = a.slice("--only=".length).trim();
    } else if (a === "--client" && i + 1 < argv.length) {
      opts.clientName = String(argv[++i] || "").trim();
    } else if (a.startsWith("--client=")) {
      opts.clientName = a.slice("--client=".length).trim();
    }
  }
  return opts;
}

/**
 * Extracts the top-level comma-separated argument at `argIndex` (0-based)
 * from a spreadsheet function call like `IF(cond, trueExpr, falseExpr)`.
 */
function extractTopLevelIfArg(formula, targetIndex) {
  const s = String(formula || "").trim();
  const openIdx = s.indexOf("(");
  const closeIdx = s.lastIndexOf(")");
  if (!/^=\s*IF\s*\(/i.test(s) || openIdx < 0 || closeIdx <= openIdx) return null;

  let depth = 0;
  let inQuotes = false;
  let argIdx = 0;
  let start = openIdx + 1;
  for (let i = openIdx + 1; i < closeIdx; i++) {
    const ch = s[i];
    if (ch === '"') {
      if (inQuotes && s[i + 1] === '"') {
        i++;
        continue;
      }
      inQuotes = !inQuotes;
      continue;
    }
    if (inQuotes) continue;
    if (ch === "(" || ch === "{" || ch === "[") depth++;
    else if (ch === ")" || ch === "}" || ch === "]") depth--;
    else if (ch === "," && depth === 0) {
      if (argIdx === targetIndex) return s.slice(start, i).trim();
      argIdx++;
      start = i + 1;
    }
  }
  if (argIdx === targetIndex) return s.slice(start, closeIdx).trim();
  return null;
}

export function buildConfCalcsEq2Formula(parentTail) {
  return `=IF(AJ2="",\n  LET(\n    slot_a, N(AP2)-N(AU2),\n    slot_b, N(AW2)-N(BB2),\n    slot_c, N(BD2)-N(BI2),\n    net_fee, slot_a+slot_b+slot_c,\n    pos_fee, MAX(0,slot_a)+MAX(0,slot_b)+MAX(0,slot_c),\n    IF(OR(pos_fee>0, ABS(net_fee)>0),\n      IFERROR(\n        LET(\n          p_rows, FILTER(ARRAYFORMULA(ROW($A$1:A1)), $A$1:A1=A2, $B$1:B1=B2, $AJ$1:AJ1="Retainer"),\n          p_row, MAX(p_rows),\n          p_start, INDEX($EQ$1:EQ1, p_row),\n          p_rev, INDEX($AG$1:AG1, p_row),\n          m_cond, ARRAYFORMULA(($A$1:A1=A2)*($B$1:B1=B2)*($AJ$1:AJ1="")*(ROW($A$1:A1)>p_row)),\n          p_slot_a, ARRAYFORMULA(IF(ISNUMBER($AP$1:AP1), $AP$1:AP1, 0) - IF(ISNUMBER($AU$1:AU1), $AU$1:AU1, 0)),\n          p_slot_b, ARRAYFORMULA(IF(ISNUMBER($AW$1:AW1), $AW$1:AW1, 0) - IF(ISNUMBER($BB$1:BB1), $BB$1:BB1, 0)),\n          p_slot_c, ARRAYFORMULA(IF(ISNUMBER($BD$1:BD1), $BD$1:BD1, 0) - IF(ISNUMBER($BI$1:BI1), $BI$1:BI1, 0)),\n          p_net, ARRAYFORMULA(p_slot_a + p_slot_b + p_slot_c),\n          p_pos, ARRAYFORMULA(IF(p_slot_a>0, p_slot_a, 0) + IF(p_slot_b>0, p_slot_b, 0) + IF(p_slot_c>0, p_slot_c, 0)),\n          prev_span, SUMPRODUCT(m_cond, ARRAYFORMULA(IF(p_net>0, p_net, p_pos))),\n          prev_m, IF(p_rev > 0, ROUND(prev_span / p_rev), 0),\n          IF(p_start > 0,\n            IF(pos_fee > 0,\n              EDATE(p_start, prev_m),\n              IF(ISNUMBER(AR2), EOMONTH(AR2,-1)+1, IF(ISNUMBER(AY2), EOMONTH(AY2,-1)+1, IF(ISNUMBER(BF2), EOMONTH(BF2,-1)+1, EDATE(p_start, MAX(0, prev_m-1)))))\n            ),\n            ""\n          )\n        ),\n        ""\n      ),\n      ""\n    )\n  ),\n  ${parentTail}\n)`;
}

export function buildConfCalcsEs2Formula(parentTail) {
  return `=IF(AJ2="",\n  IFERROR(\n    LET(\n      slot_a, N(AP2)-N(AU2),\n      slot_b, N(AW2)-N(BB2),\n      slot_c, N(BD2)-N(BI2),\n      net_fee, slot_a+slot_b+slot_c,\n      pos_fee, MAX(0,slot_a)+MAX(0,slot_b)+MAX(0,slot_c),\n      span_fee, IF(net_fee>0, net_fee, pos_fee),\n      IF(AND(OR(pos_fee>0, ABS(net_fee)>0), EQ2<>""),\n        LET(\n          p_rev, IFERROR(CHOOSEROWS(FILTER($AG$1:AG1, $A$1:A1=A2, $B$1:B1=B2, $AJ$1:AJ1="Retainer"), -1), 0),\n          IF(AND(p_rev>0, span_fee>0), MAX(1, ROUND(span_fee / p_rev)), 1)\n        ),\n        0\n      )\n    ),\n    0\n  ),\n  ${parentTail}\n)`;
}

export function buildConfCalcsEt2Formula() {
  return `=IFERROR(\n  IF(AJ2="",\n    LET(\n      slot_a, N(AP2)-N(AU2),\n      slot_b, N(AW2)-N(BB2),\n      slot_c, N(BD2)-N(BI2),\n      net_fee, slot_a+slot_b+slot_c,\n      pos_fee, MAX(0,slot_a)+MAX(0,slot_b)+MAX(0,slot_c),\n      IF(AND(OR(pos_fee>0, ABS(net_fee)>0), EQ2<>""), net_fee / MAX(1, ES2), 0)\n    ),\n    IF(LOWER(AJ2)="project", EO2 / ES2, EO2)\n  ),\n  0\n)`;
}

export const CONFCALCS_HP2_FORMULA = '=IF(OR($AJ2="Retainer", AND($AJ2="", $ES2>0)), EU2, 0)';
export const CONFCALCS_HR2_FORMULA = '=IF(OR($AJ2="Retainer", AND($AJ2="", $ES2>0)), ET2, 0)';

/**
 * Pure formula rewriter for `ConfCalcs` Row 2 cells (`EQ2`, `ES2`, `ET2`, `HP2`, `HR2`).
 * Preserves each spreadsheet's existing parent-row (`AJ2 <> ""`) branch verbatim.
 */
export function rewriteConfCalcsRow2Formulas({ eq2 = "", es2 = "", et2 = "", hp2 = "", hr2 = "" } = {}) {
  const eqTail = extractTopLevelIfArg(eq2, 2);
  const esTail = extractTopLevelIfArg(es2, 2);
  if (!eqTail) {
    throw new Error("Could not extract existing AJ2<>\"\" parent branch from ConfCalcs!EQ2.");
  }
  if (!esTail) {
    throw new Error("Could not extract existing AJ2<>\"\" parent branch from ConfCalcs!ES2.");
  }
  const next = {
    eq2: buildConfCalcsEq2Formula(eqTail),
    es2: buildConfCalcsEs2Formula(esTail),
    et2: buildConfCalcsEt2Formula(),
    hp2: CONFCALCS_HP2_FORMULA,
    hr2: CONFCALCS_HR2_FORMULA,
  };
  const changed =
    next.eq2.trim() !== String(eq2).trim() ||
    next.es2.trim() !== String(es2).trim() ||
    next.et2.trim() !== String(et2).trim() ||
    next.hp2.trim() !== String(hp2).trim() ||
    next.hr2.trim() !== String(hr2).trim();
  return { ...next, changed };
}

/**
 * Pure formula rewriter for `Calcs` and `RevenueConf` child-mask / SUMIFS checks.
 * Rewrites ONLY `ConfCalcs!$AP$r1:$AP$r2 > 0` and `ConfCalcs!$AP$r1:$AP$r2, ">0"`,
 * leaving `SUMIF(..., ConfCalcs!$AP$...)` invoice-method totals completely untouched.
 */
export function rewriteChildMaskFormula(formula) {
  const orig = String(formula ?? "");
  if (!orig.startsWith("=")) return { formula: orig, changed: false };
  let next = orig.replace(
    /ConfCalcs!\$AP\$(\d+):\$AP\$(\d+)(\s*>\s*0)/gi,
    (_, r1, r2, tail) => `ConfCalcs!$ES$${r1}:$ES$${r2}${tail}`
  );
  next = next.replace(
    /ConfCalcs!\$AP\$(\d+):\$AP\$(\d+)(\s*,\s*">0")/gi,
    (_, r1, r2, tail) => `ConfCalcs!$ES$${r1}:$ES$${r2}${tail}`
  );
  return { formula: next, changed: next !== orig };
}

function colIdxToA1(col0) {
  let n = col0 + 1;
  let out = "";
  while (n > 0) {
    const rem = (n - 1) % 26;
    out = String.fromCharCode(65 + rem) + out;
    n = Math.floor((n - 1) / 26);
  }
  return out;
}

function scanFatalErrorsInValues(label, values = []) {
  const errors = [];
  for (let r = 0; r < values.length; r++) {
    const row = Array.isArray(values[r]) ? values[r] : [];
    for (let c = 0; c < row.length; c++) {
      const s = String(row[c] ?? "").trim();
      if (FATAL_SHEET_ERRORS.has(s) || /^#(REF!|ERROR!|NAME\?|VALUE!|NUM!)/i.test(s)) {
        errors.push(`${label}!${colIdxToA1(c)}${r + 1}=${s}`);
      }
    }
  }
  return errors;
}

function isVirtualSheetId(sid) {
  const s = String(sid || "").trim();
  return !s || s.startsWith("sb-client-");
}

function extractFirstDiffSummary(cmp) {
  if (!cmp || !Array.isArray(cmp.diffs) || cmp.diffs.length === 0) return [];
  return cmp.diffs
    .filter((d) => d.tab === "performance" || d.tab === "dashboard")
    .slice(0, 6)
    .map((d) => `${d.tab}!R${d.rowNum}@${d.period}: ${d.actual} -> ${d.expected}`);
}

async function processSpreadsheetTarget({ rawSheets, target, apply, sb, calcMod }) {
  const { label, spreadsheetId, clientId, isDbClient } = target;
  const out = {
    label,
    spreadsheetId,
    status: "ok",
    confCalcsChanged: false,
    calcsChangedCount: 0,
    revConfChangedCount: 0,
    baselineErrors: 0,
    postErrors: 0,
    verifiedActiveChildRows: 0,
    dbChangedCells: 0,
    dbChangedSamples: [],
    note: "",
  };

  // 1. Optional read-only pure-relational v4 vs v5 diff preview for DB clients
  if (isDbClient && clientId && calcMod) {
    try {
      const inputs = await calcMod.loadPureRelationalInputs(sb, clientId);
      const resV4 = calcMod.runPureRelationalCalculation(inputs, {
        useStoredRollupDate: true,
        useLegacyRetainerSlot1Only: true,
      });
      const resV5 = calcMod.runPureRelationalCalculation(inputs, {
        useStoredRollupDate: true,
        useLegacyRetainerSlot1Only: false,
      });
      const perfV4 = resV4?.performanceResult?.rows || {};
      const perfV5 = resV5?.performanceResult?.rows || {};
      const perfDiffs = [];
      for (const rk of ["R5", "R6", "R7", "R8", "R9", "R10", "R11", "R12", "R13"]) {
        const a = Array.isArray(perfV4[rk]) ? perfV4[rk] : [];
        const b = Array.isArray(perfV5[rk]) ? perfV5[rk] : [];
        const len = Math.max(a.length, b.length);
        for (let i = 0; i < len; i++) {
          const va = Number(a[i] || 0);
          const vb = Number(b[i] || 0);
          if (Math.abs(vb - va) > 0.01) {
            perfDiffs.push(`perf.${rk}[${i}]: ${va.toFixed(2)} -> ${vb.toFixed(2)} (diff ${(vb - va).toFixed(2)})`);
          }
        }
      }
      out.dbChangedCells = perfDiffs.length;
      out.dbChangedSamples = perfDiffs.slice(0, 8);
    } catch (e) {
      out.note += `DB preview error: ${e.message}. `;
    }
  }

  if (isVirtualSheetId(spreadsheetId)) {
    out.note += "Virtual client (no paired Google Sheet).";
    if (apply && isDbClient && clientId && calcMod) {
      await calcMod.recalculateClientPureRelational({ clientId, clientName: label, persist: true });
      out.note += " Persisted v5 recalc.";
    }
    return out;
  }

  // 2. Inspect sheet metadata & validate ConfCalcs headers
  const meta = await rawSheets.spreadsheets.get({
    spreadsheetId,
    fields: "sheets.properties(sheetId,title,gridProperties(rowCount,columnCount))",
  });
  const sheetsByTitle = new Map(
    (meta.data.sheets || []).map((s) => [s.properties.title, s.properties])
  );
  const confProps = sheetsByTitle.get("ConfCalcs");
  const calcsProps = sheetsByTitle.get("Calcs");
  const revProps = sheetsByTitle.get("RevenueConf");
  if (!confProps || !calcsProps || !revProps) {
    out.status = "blocked";
    out.note += `Missing required tab(s): ${[!confProps && "ConfCalcs", !calcsProps && "Calcs", !revProps && "RevenueConf"].filter(Boolean).join(", ")}`;
    return out;
  }

  const batchFormulas = await rawSheets.spreadsheets.values.batchGet({
    spreadsheetId,
    ranges: [
      "ConfCalcs!A1:HR2",
      `Calcs!A1:${colIdxToA1(Math.min(284, (calcsProps.gridProperties?.columnCount || 285) - 1))}${Math.min(100, calcsProps.gridProperties?.rowCount || 100)}`,
      `RevenueConf!A1:N30`,
    ],
    valueRenderOption: "FORMULA",
  });

  const ccVals = batchFormulas.data.valueRanges?.[0]?.values || [];
  const ccHdr = ccVals[0] || [];
  const ccR2 = ccVals[1] || [];
  for (const [col0Str, expectedHdr] of Object.entries(EXPECTED_CONFCALCS_HEADERS)) {
    const col0 = Number(col0Str);
    const actual = String(ccHdr[col0] || "").trim();
    if (actual.toLowerCase() !== expectedHdr.toLowerCase()) {
      out.status = "blocked";
      out.note += `ConfCalcs header mismatch at col ${colIdxToA1(col0)} (expected "${expectedHdr}", got "${actual}").`;
      return out;
    }
  }

  const rewrittenCc = rewriteConfCalcsRow2Formulas({
    eq2: ccR2[146],
    es2: ccR2[148],
    et2: ccR2[149],
    hp2: ccR2[223],
    hr2: ccR2[225],
  });
  out.confCalcsChanged = rewrittenCc.changed;

  const calcsUpdates = [];
  const calcsGrid = batchFormulas.data.valueRanges?.[1]?.values || [];
  for (let r = 0; r < calcsGrid.length; r++) {
    const row = calcsGrid[r] || [];
    for (let c = 0; c < row.length; c++) {
      const rw = rewriteChildMaskFormula(row[c]);
      if (rw.changed) {
        calcsUpdates.push({
          range: `Calcs!${colIdxToA1(c)}${r + 1}`,
          values: [[rw.formula]],
        });
      }
    }
  }
  out.calcsChangedCount = calcsUpdates.length;

  const revUpdates = [];
  const revGrid = batchFormulas.data.valueRanges?.[2]?.values || [];
  for (let r = 0; r < revGrid.length; r++) {
    const row = revGrid[r] || [];
    for (let c = 0; c < row.length; c++) {
      const rw = rewriteChildMaskFormula(row[c]);
      if (rw.changed) {
        revUpdates.push({
          range: `RevenueConf!${colIdxToA1(c)}${r + 1}`,
          values: [[rw.formula]],
        });
      }
    }
  }
  out.revConfChangedCount = revUpdates.length;

  if (!apply) {
    return out;
  }

  // Baseline fatal error check
  const verifyRanges = [
    "ConfCalcs!EQ2:EW60",
    "ConfCalcs!HP2:HR60",
    "Calcs!K2:N40",
    "RevenueConf!A6:Z30",
    "Performance!A1:AZ60",
  ];
  const beforeValsRes = await rawSheets.spreadsheets.values.batchGet({
    spreadsheetId,
    ranges: verifyRanges,
    valueRenderOption: "FORMATTED_VALUE",
  });
  const baselineErrs = [];
  (beforeValsRes.data.valueRanges || []).forEach((vr, idx) => {
    baselineErrs.push(...scanFatalErrorsInValues(verifyRanges[idx], vr.values || []));
  });
  out.baselineErrors = baselineErrs.length;

  // Apply ConfCalcs Row 2 formulas + Calcs + RevenueConf updates
  const valueUpdates = [];
  if (rewrittenCc.changed) {
    valueUpdates.push(
      { range: "ConfCalcs!EQ2", values: [[rewrittenCc.eq2]] },
      { range: "ConfCalcs!ES2:ET2", values: [[rewrittenCc.es2, rewrittenCc.et2]] },
      { range: "ConfCalcs!HP2", values: [[rewrittenCc.hp2]] },
      { range: "ConfCalcs!HR2", values: [[rewrittenCc.hr2]] }
    );
  }
  valueUpdates.push(...calcsUpdates, ...revUpdates);

  if (valueUpdates.length > 0) {
    await rawSheets.spreadsheets.values.batchUpdate({
      spreadsheetId,
      requestBody: {
        valueInputOption: "USER_ENTERED",
        data: valueUpdates,
      },
    });
  }

  // Copy ConfCalcs Row 2 formulas down across rows 3..rowCount
  const ccRowCount = Math.max(2, Number(confProps.gridProperties?.rowCount || 5010));
  if (rewrittenCc.changed && ccRowCount > 2) {
    const ccSheetId = confProps.sheetId;
    const copyCol = (col0) => ({
      copyPaste: {
        source: {
          sheetId: ccSheetId,
          startRowIndex: 1,
          endRowIndex: 2,
          startColumnIndex: col0,
          endColumnIndex: col0 + 1,
        },
        destination: {
          sheetId: ccSheetId,
          startRowIndex: 2,
          endRowIndex: ccRowCount,
          startColumnIndex: col0,
          endColumnIndex: col0 + 1,
        },
        pasteType: "PASTE_FORMULA",
      },
    });
    await rawSheets.spreadsheets.batchUpdate({
      spreadsheetId,
      requestBody: {
        requests: [copyCol(146), copyCol(148), copyCol(149), copyCol(223), copyCol(225)],
      },
    });
  }

  // Wait for Google Sheets recalculation & check for fatal formula errors
  await new Promise((r) => setTimeout(r, 3000));
  const afterValsRes = await rawSheets.spreadsheets.values.batchGet({
    spreadsheetId,
    ranges: verifyRanges,
    valueRenderOption: "FORMATTED_VALUE",
  });
  const postErrs = [];
  (afterValsRes.data.valueRanges || []).forEach((vr, idx) => {
    postErrs.push(...scanFatalErrorsInValues(verifyRanges[idx], vr.values || []));
  });
  out.postErrors = postErrs.length;
  if (postErrs.length > 0) {
    out.status = "error";
    out.note += `Post-write fatal errors: ${postErrs.slice(0, 5).join(", ")}`;
    return out;
  }

  // Fail-closed active fixed-retainer child-row evaluation check (prevents silent IFERROR -> "" regressions)
  const childCheckRes = await rawSheets.spreadsheets.values.batchGet({
    spreadsheetId,
    ranges: ["Confirmed!A2:BI450", "ConfCalcs!EQ2:EW450"],
    valueRenderOption: "UNFORMATTED_VALUE",
  });
  const confCheckRows = childCheckRes.data.valueRanges?.[0]?.values || [];
  const ccCheckRows = childCheckRes.data.valueRanges?.[1]?.values || [];
  const seenRetainerParents = new Set();
  const brokenChildRows = [];
  let verifiedChildCount = 0;
  for (let i = 0; i < confCheckRows.length; i++) {
    const cr = confCheckRows[i] || [];
    const ccr = ccCheckRows[i] || [];
    const cust = String(cr[0] || "").trim().toLowerCase();
    const job = String(cr[1] || "").trim().toLowerCase();
    const aj = String(cr[35] || "").trim();
    const eqVal = ccr[0];
    const esVal = ccr[2];
    const key = `${cust}|${job}`;
    if (aj.toLowerCase() === "retainer") {
      if (typeof eqVal === "number" && eqVal > 0 && (cust || job)) {
        seenRetainerParents.add(key);
      }
      continue;
    }
    if (aj !== "" || !seenRetainerParents.has(key)) continue;
    const s1 = (Number(cr[41]) || 0) - (Number(cr[46]) || 0);
    const s2 = (Number(cr[48]) || 0) - (Number(cr[53]) || 0);
    const s3 = (Number(cr[55]) || 0) - (Number(cr[60]) || 0);
    if (Math.abs(s1) > 0.005 || Math.abs(s2) > 0.005 || Math.abs(s3) > 0.005) {
      if (typeof eqVal === "number" && eqVal > 0 && Number(esVal) >= 1) {
        verifiedChildCount++;
      } else {
        brokenChildRows.push(`R${i + 2}(${cr[0]}|${cr[1]}:EQ=${JSON.stringify(eqVal)},ES=${JSON.stringify(esVal)})`);
      }
    }
  }
  out.verifiedActiveChildRows = verifiedChildCount;
  if (brokenChildRows.length > 0) {
    out.status = "error";
    out.note += `Silent child-row fallback detected (${brokenChildRows.length}): ${brokenChildRows.slice(0, 5).join(", ")}. `;
    return out;
  }
  out.note += `Child rows verified: ${verifiedChildCount}. `;

  // Persist pure-relational v5 recalculation for DB client & verify 0 drift
  if (isDbClient && clientId && calcMod) {
    await calcMod.recalculateClientPureRelational({ clientId, clientName: label, persist: true });
    const check = await calcMod.recalculateClientPureRelational({
      clientId,
      clientName: label,
      persist: false,
      useStoredRollupDate: true,
    });
    const cmp = calcMod.comparePureRelationalWithStored({
      inputs: check.inputs,
      result: check.result,
      tolerance: 0.01,
    });
    if (!cmp.ok) {
      out.status = "error";
      out.note += `Post-recalc drift (${cmp.diffCount}): ${extractFirstDiffSummary(cmp).join("; ")}`;
    } else {
      out.note += "Persisted v5 recalc (0 drift).";
    }
  }

  return out;
}

async function main() {
  loadEnvLocalIfNeeded();
  const opts = parseCliArgs(process.argv.slice(2));
  if (!opts.clientName && !opts.template && !opts.allClients) {
    console.error("Usage: node --env-file=.env.local scripts/migrate-fixed-retainer-multislot-recognition.mjs [--template] [--all-clients] [--client <Name>] [--apply]");
    process.exit(1);
  }

  const { getPrimaryRawGoogleClients } = await import("../services/sheetsClient.js");
  const { getSupabaseAdmin } = await import("../services/supabaseClient.js");
  const calcMod = await import("../services/calcEngine/pureRelationalCalcEngine.js");
  const { rawSheets } = await getPrimaryRawGoogleClients();
  const sb = getSupabaseAdmin();

  const targets = [];
  if (opts.template) {
    targets.push({
      label: "CLIENT_TEMPLATE",
      spreadsheetId: DEFAULT_CLIENT_TEMPLATE_ID,
      clientId: null,
      isDbClient: false,
    });
  }

  if (opts.allClients || opts.clientName) {
    const { data: clients, error } = await sb
      .from("clients")
      .select("id, client_name, status, client_sheet_id, metadata")
      .order("client_name", { ascending: true });
    if (error) throw new Error(`Failed loading clients: ${error.message}`);
    for (const c of clients || []) {
      const st = String(c.status || "").toLowerCase();
      if (opts.clientName) {
        if (String(c.client_name || "").toLowerCase() !== opts.clientName.toLowerCase()) continue;
      } else {
        if (!["active", "live", ""].includes(st)) continue;
      }
      targets.push({
        label: c.client_name,
        spreadsheetId: c.client_sheet_id || c.metadata?.clientSheetId || "",
        clientId: c.id,
        isDbClient: true,
      });
    }
  }

  if (targets.length === 0) {
    console.error("No matching targets found.");
    process.exit(1);
  }

  console.log(`\nMode: ${opts.apply ? "APPLY (LIVE WRITES)" : "DRY-RUN (READ-ONLY)"} — ${targets.length} target(s)\n`);
  let failed = 0;
  for (const t of targets) {
    try {
      const res = await processSpreadsheetTarget({ rawSheets, target: t, apply: opts.apply, sb, calcMod });
      console.log(
        `[${res.status.toUpperCase()}] ${res.label} | ConfCalcs=${res.confCalcsChanged} Calcs=${res.calcsChangedCount} RevConf=${res.revConfChangedCount} | dbPerfDiffs=${res.dbChangedCells}${res.postErrors ? ` postErrs=${res.postErrors}` : ""}${res.note ? ` | ${res.note}` : ""}`
      );
      if (res.dbChangedSamples.length > 0) {
        for (const s of res.dbChangedSamples) console.log(`    ${s}`);
      }
      if (res.status !== "ok") failed++;
    } catch (err) {
      failed++;
      console.error(`[ERROR] ${t.label}: ${err?.message || err}`);
    }
  }

  console.log(`\nFinished: ${targets.length - failed}/${targets.length} ok.`);
  process.exit(failed > 0 ? 1 : 0);
}

const isMain = process.argv[1] && path.resolve(process.argv[1]) === path.resolve(fileURLToPath(import.meta.url));
if (isMain) {
  main().catch((err) => {
    console.error("Fatal:", err);
    process.exit(1);
  });
}
