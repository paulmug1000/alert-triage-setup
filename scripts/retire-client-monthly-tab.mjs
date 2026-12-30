/**
 * ============================================================================
 * PULSE: RETIRE CLIENT SHEET `Monthly` TAB & REWRITE DEPENDENT FORMULAS
 * ============================================================================
 * Idempotent, --dry-run by default (--apply required to mutate).
 *
 * Actions per target spreadsheet (Client Template and/or live Client Sheets):
 *   1. Pre-flight scans ALL non-Monthly tabs for `Monthly!` references and
 *      incoming references to `Copy of Outgoings`. Fails closed (`BLOCKED`)
 *      if any unexpected reference exists.
 *   2. Snapshots BEFORE evaluated values (`FORMATTED_VALUE`) for:
 *        - `InvoicesSent` (`A6:I300`, `Q6:X300`, `AT6:BA300`, `BW6:CD300`)
 *        - `CashIncomingConf` (`A6:G300`, `Q6:W300`, `AT6:AZ300`, `BW6:CC300`)
 *        - `CashIncomingPipe` (`A6:G300`, `Q6:V300`, `AT6:AY300`, `BW6:CB300`)
 *        - `ContrPayments` (`A6:K300`, `Q6:AA300`, `AT6:BD300`, `BW6:CG300`)
 *        - On `Beyond the Blueprint`: `Delivered!B30:F67` and `Doing!B166:F210`
 *      and scans all kept tabs for baseline fatal formula errors.
 *   3. In `--apply` mode:
 *        - Phase 1: Rewrites `Q6`, `AT6`, `BW6` on the 4 drill-down tabs (plus
 *          `Delivered!B30` and `Doing!B166` on `Beyond the Blueprint`) while
 *          `Monthly` is still present.
 *        - Phase 2: Waits 3s, compares BEFORE vs AFTER cell-by-cell. Requires
 *          100% parity on the 4 drill-down tabs (and expected-only `'Transform'`
 *          removal with 100% active client/value parity on `Beyond the Blueprint`),
 *          and 0 fatal errors in rewritten ranges. Fails closed before deleting
 *          `Monthly` on any unexpected diff.
 *        - Phase 3: Verifies 0 remaining `Monthly!` refs in rewritten cells,
 *          deletes `Monthly` (and `Copy of Outgoings` if present & unreferenced),
 *          and cleans `pulse_sheet_bridge_baselines` / `provisioning_template_snapshots`.
 *        - Phase 4: Waits 3s, re-verifies 100% post-deletion parity on all
 *          rewritten tabs and 0 new fatal errors across all kept tabs.
 *
 * Usage:
 *   cd pulse-management-system
 *   node --env-file=.env.local scripts/retire-client-monthly-tab.mjs --template --all-clients
 *   node --env-file=.env.local scripts/retire-client-monthly-tab.mjs --only=APPTEST --apply
 *   node --env-file=.env.local scripts/retire-client-monthly-tab.mjs --template --all-clients --apply
 * ============================================================================
 */

import fs from "node:fs";
import path from "node:path";

export const DEFAULT_CLIENT_TEMPLATE_ID = "1KE0CRs8a92WMzyxy6rMZtr6d9D7cGMpUB3YLV89xjno";
export const DRILLDOWN_TABS = [
  "InvoicesSent",
  "CashIncomingConf",
  "CashIncomingPipe",
  "ContrPayments",
];
export const DRILLDOWN_BLOCKS = [
  { cell: "Q6", dateCell: "R3" },
  { cell: "AT6", dateCell: "AU3" },
  { cell: "BW6", dateCell: "BX3" },
];
export const FATAL_SHEET_ERRORS = new Set(["#REF!", "#ERROR!", "#NAME?", "#VALUE!", "#NUM!"]);

const MONTHLY_REF_RE = /(?:^|[^A-Za-z0-9_])'?Monthly'?!/i;
const COPY_OF_OUTGOINGS_REF_RE = /(?:^|[^A-Za-z0-9_])'?Copy of Outgoings'?!/i;
const RECALC_WAIT_MS = 3000;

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
    apply: false,
    dryRun: true,
    template: false,
    allClients: false,
    only: "",
  };
  for (let i = 0; i < argv.length; i++) {
    const a = String(argv[i] || "").trim();
    if (a === "--apply") {
      opts.apply = true;
      opts.dryRun = false;
    } else if (a === "--dry-run") {
      opts.apply = false;
      opts.dryRun = true;
    } else if (a === "--template") {
      opts.template = true;
    } else if (a === "--all-clients") {
      opts.allClients = true;
    } else if (a === "--only" && argv[i + 1]) {
      opts.only = String(argv[++i]).trim();
    } else if (a.startsWith("--only=")) {
      opts.only = a.slice("--only=".length).trim();
    }
  }
  return opts;
}

export function validateFormulaSyntax(formula, label = "formula") {
  const s = String(formula ?? "").trim();
  if (!s.startsWith("=")) {
    throw new Error(`Invalid non-formula for ${label}: ${s.slice(0, 80)}`);
  }
  if (s.includes("#REF!")) {
    throw new Error(`Formula contains #REF! for ${label}`);
  }
  if (MONTHLY_REF_RE.test(s)) {
    throw new Error(`Formula still references Monthly! for ${label}`);
  }
  if (/[A-Z]\$?\d+:\$?\d+\b/i.test(s)) {
    throw new Error(`Malformed open-row range (missing column letter) for ${label}`);
  }
  let depth = 0;
  let inQuotes = false;
  for (let i = 0; i < s.length; i++) {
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
    if (ch === "(") depth++;
    else if (ch === ")") {
      depth--;
      if (depth < 0) {
        throw new Error(`Unbalanced closing parenthesis in ${label}`);
      }
    }
  }
  if (inQuotes) {
    throw new Error(`Unterminated string literal in ${label}`);
  }
  if (depth !== 0) {
    throw new Error(`Unbalanced parentheses (depth=${depth}) in ${label}`);
  }
  validateLetIdentifiers_(s, label);
  return s;
}

function splitTopLevelFormulaArgs_(body) {
  const args = [];
  let start = 0;
  let paren = 0;
  let brace = 0;
  let inQuotes = false;
  for (let i = 0; i < body.length; i++) {
    const ch = body[i];
    if (ch === '"') {
      if (inQuotes && body[i + 1] === '"') {
        i++;
        continue;
      }
      inQuotes = !inQuotes;
      continue;
    }
    if (inQuotes) continue;
    if (ch === "(") paren++;
    else if (ch === ")") paren--;
    else if (ch === "{") brace++;
    else if (ch === "}") brace--;
    else if (ch === "," && paren === 0 && brace === 0) {
      args.push(body.slice(start, i));
      start = i + 1;
    }
  }
  args.push(body.slice(start));
  return args;
}

function validateLetIdentifiers_(s, label) {
  let inQuotes = false;
  for (let i = 0; i < s.length; i++) {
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
    if (
      /^LET\s*\(/i.test(s.slice(i)) &&
      (i === 0 || !/[A-Za-z0-9_]/.test(s[i - 1]))
    ) {
      const openIdx = s.indexOf("(", i);
      let paren = 1;
      let q = false;
      let closeIdx = -1;
      for (let j = openIdx + 1; j < s.length; j++) {
        const c = s[j];
        if (c === '"') {
          if (q && s[j + 1] === '"') {
            j++;
            continue;
          }
          q = !q;
          continue;
        }
        if (q) continue;
        if (c === "(") paren++;
        else if (c === ")") {
          paren--;
          if (paren === 0) {
            closeIdx = j;
            break;
          }
        }
      }
      if (closeIdx > openIdx) {
        const inner = s.slice(openIdx + 1, closeIdx);
        const args = splitTopLevelFormulaArgs_(inner);
        for (let k = 0; k < args.length - 1; k += 2) {
          const name = args[k].trim();
          if (
            /^[A-Za-z]{1,3}\d+$/i.test(name) ||
            /^R\d*C\d*$/i.test(name) ||
            /^(TRUE|FALSE)$/i.test(name) ||
            !/^[A-Za-z_][A-Za-z0-9_]*$/.test(name)
          ) {
            throw new Error(`Invalid LET identifier "${name}" (collides with cell/keyword syntax) in ${label}`);
          }
        }
      }
    }
  }
}

export function buildInvoicesSentFormula(dateCell) {
  return `=LET(
  m_start, EOMONTH(INT(${dateCell}), -1) + 1,
  m_end, EOMONTH(INT(${dateCell}), 0),
  c_a, ConfCalcs!$A$2:$A,
  c_b, ConfCalcs!$B$2:$B,
  c_aj, ConfCalcs!$AJ$2:$AJ,
  empty_row, {"", "", "", "", "", "", "", ""},
  block_1, IFERROR(FILTER(HSTACK(c_a, c_b, c_aj, ConfCalcs!$AQ$2:$AQ, ConfCalcs!$FR$2:$FR, ConfCalcs!$GE$2:$GE, ConfCalcs!$AR$2:$AR, ConfCalcs!$AT$2:$AT), ARRAYFORMULA((ConfCalcs!$GF$2:$GF <= m_end) * (ConfCalcs!$GG$2:$GG >= m_start))), empty_row),
  block_2, IFERROR(FILTER(HSTACK(c_a, c_b, c_aj, ConfCalcs!$AX$2:$AX, ConfCalcs!$FV$2:$FV, ConfCalcs!$GH$2:$GH, ConfCalcs!$AY$2:$AY, ConfCalcs!$BA$2:$BA), ARRAYFORMULA((ConfCalcs!$GI$2:$GI <= m_end) * (ConfCalcs!$GJ$2:$GJ >= m_start))), empty_row),
  block_3, IFERROR(FILTER(HSTACK(c_a, c_b, c_aj, ConfCalcs!$BE$2:$BE, ConfCalcs!$FZ$2:$FZ, ConfCalcs!$GK$2:$GK, ConfCalcs!$BF$2:$BF, ConfCalcs!$BH$2:$BH), ARRAYFORMULA((ConfCalcs!$GL$2:$GL <= m_end) * (ConfCalcs!$GM$2:$GM >= m_start))), empty_row),
  combined, VSTACK(block_1, block_2, block_3),
  FILTER(combined, BYROW(combined, LAMBDA(row, JOIN("", row) <> "")))
)`;
}

export function buildCashIncomingConfFormula(dateCell) {
  return `=LET(
  m_start, EOMONTH(INT(${dateCell}), -1) + 1,
  m_end, EOMONTH(INT(${dateCell}), 0),
  c_a, ConfCalcs!$A$2:$A,
  c_b, ConfCalcs!$B$2:$B,
  c_aj, ConfCalcs!$AJ$2:$AJ,
  empty_row, {"", "", "", "", "", "", ""},
  block_1, IFERROR(FILTER(HSTACK(c_a, c_b, c_aj, ConfCalcs!$AQ$2:$AQ, ConfCalcs!$FR$2:$FR, ConfCalcs!$FS$2:$FS, ConfCalcs!$AT$2:$AT), ARRAYFORMULA((ConfCalcs!$FT$2:$FT <= m_end) * (ConfCalcs!$FU$2:$FU >= m_start))), empty_row),
  block_2, IFERROR(FILTER(HSTACK(c_a, c_b, c_aj, ConfCalcs!$AX$2:$AX, ConfCalcs!$FV$2:$FV, ConfCalcs!$FW$2:$FW, ConfCalcs!$BA$2:$BA), ARRAYFORMULA((ConfCalcs!$FX$2:$FX <= m_end) * (ConfCalcs!$FY$2:$FY >= m_start))), empty_row),
  block_3, IFERROR(FILTER(HSTACK(c_a, c_b, c_aj, ConfCalcs!$BE$2:$BE, ConfCalcs!$FZ$2:$FZ, ConfCalcs!$GA$2:$GA, ConfCalcs!$BH$2:$BH), ARRAYFORMULA((ConfCalcs!$GB$2:$GB <= m_end) * (ConfCalcs!$GC$2:$GC >= m_start))), empty_row),
  combined, VSTACK(block_1, block_2, block_3),
  FILTER(combined, BYROW(combined, LAMBDA(row, JOIN("", row) <> "")))
)`;
}

export function buildCashIncomingPipeFormula(dateCell) {
  return `=LET(
  m_start, EOMONTH(INT(${dateCell}), -1) + 1,
  m_end, EOMONTH(INT(${dateCell}), 0),
  p_a, PipeCalcs!$A$2:$A,
  p_b, PipeCalcs!$B$2:$B,
  p_aj, PipeCalcs!$AJ$2:$AJ,
  p_elig, ARRAYFORMULA((PipeCalcs!$AN$2:$AN > 0) * (PipeCalcs!$DD$2:$DD <> "Yes")),
  empty_row, {"", "", "", "", ""},
  block_1, IFERROR(FILTER(HSTACK(p_a, p_b, p_aj, PipeCalcs!$FR$2:$FR, PipeCalcs!$FS$2:$FS), ARRAYFORMULA((PipeCalcs!$FT$2:$FT <= m_end) * (PipeCalcs!$FU$2:$FU >= m_start) * p_elig)), empty_row),
  block_2, IFERROR(FILTER(HSTACK(p_a, p_b, p_aj, PipeCalcs!$FV$2:$FV, PipeCalcs!$FW$2:$FW), ARRAYFORMULA((PipeCalcs!$FX$2:$FX <= m_end) * (PipeCalcs!$FY$2:$FY >= m_start) * p_elig)), empty_row),
  block_3, IFERROR(FILTER(HSTACK(p_a, p_b, p_aj, PipeCalcs!$FZ$2:$FZ, PipeCalcs!$GA$2:$GA), ARRAYFORMULA((PipeCalcs!$GB$2:$GB <= m_end) * (PipeCalcs!$GC$2:$GC >= m_start) * p_elig)), empty_row),
  combined, VSTACK(block_1, block_2, block_3),
  FILTER(combined, BYROW(combined, LAMBDA(row, JOIN("", row) <> "")))
)`;
}

export function buildContrPaymentsFormula(dateCell) {
  return `=LET(
  lookup_date, INT(${dateCell}),
  m_start, EOMONTH(lookup_date, -1) + 1,
  m_end, EOMONTH(lookup_date, 0),
  is_metadata, KeyInfo!$B$20 = "Notes metadata",
  IF(is_metadata,
    FILTER(
      OutgNotes!$GW$3:$HG$1002,
      ARRAYFORMULA(
        (OutgNotes!$HD$3:$HD$1002 <= m_end) *
        (OutgNotes!$HD$3:$HD$1002 >= m_start) *
        REGEXMATCH(OutgNotes!$HG$3:$HG$1002, "OG")
      )
    ),
    LET(
      tax_rate, KeyInfo!$B$9,
      first_of_prev_month, EOMONTH(lookup_date, -2) + 1,
      og_start, MATCH("Contractors", Outgoings!$A:$A, 0) + 1,
      og_end, MATCH("Total contr. cost - delivery", Outgoings!$A:$A, 0) - 1,
      og_names, INDEX(Outgoings!$A:$A, og_start):INDEX(Outgoings!$A:$A, og_end),
      og_vat, INDEX(Outgoings!$B:$B, og_start):INDEX(Outgoings!$B:$B, og_end),
      og_pay, INDEX(Outgoings!$D:$D, og_start):INDEX(Outgoings!$D:$D, og_end),
      curr_col, IFERROR(MATCH(m_start, Outgoings!$1:$1, 0), 0),
      prev_col, IFERROR(MATCH(first_of_prev_month, Outgoings!$1:$1, 0), 0),
      empty_row, {"", "", "", "", "", "", "", "", "", "", ""},
      block_1, IF(curr_col = 0, empty_row,
        IFERROR(
          LET(
            amts, INDEX(Outgoings!$A:$AX, og_start, curr_col):INDEX(Outgoings!$A:$AX, og_end, curr_col),
            mask_curr, ARRAYFORMULA(ISNUMBER(amts) * (amts > 0) * (og_pay = "Curr")),
            c_n, FILTER(og_names, mask_curr),
            c_a, FILTER(amts, mask_curr),
            c_v, FILTER(og_vat, mask_curr),
            cnt, ROWS(c_n),
            blk, ARRAYFORMULA(IF(SEQUENCE(cnt), "")),
            c_excl, ARRAYFORMULA(IF(TRIM(c_v)="Yes", c_a / (1 + tax_rate), IF(TRIM(c_v)="No", c_a, ""))),
            c_vat, ARRAYFORMULA(IF(TRIM(c_v)="Yes", c_a * tax_rate, IF(TRIM(c_v)="No", 0, ""))),
            c_dt, ARRAYFORMULA(IF(SEQUENCE(cnt), TEXT(m_start, "d-mmm-yy"))),
            HSTACK(blk, blk, c_n, c_a, c_excl, c_vat, c_dt, blk, blk, blk, blk)
          ),
          empty_row
        )
      ),
      block_2, IF(prev_col = 0, empty_row,
        IFERROR(
          LET(
            amts, INDEX(Outgoings!$A:$AX, og_start, prev_col):INDEX(Outgoings!$A:$AX, og_end, prev_col),
            mask_next, ARRAYFORMULA(ISNUMBER(amts) * (amts > 0) * (og_pay = "Next")),
            c_n, FILTER(og_names, mask_next),
            c_a, FILTER(amts, mask_next),
            c_v, FILTER(og_vat, mask_next),
            cnt, ROWS(c_n),
            blk, ARRAYFORMULA(IF(SEQUENCE(cnt), "")),
            c_excl, ARRAYFORMULA(IF(TRIM(c_v)="Yes", c_a / (1 + tax_rate), IF(TRIM(c_v)="No", c_a, ""))),
            c_vat, ARRAYFORMULA(IF(TRIM(c_v)="Yes", c_a * tax_rate, IF(TRIM(c_v)="No", 0, ""))),
            c_dt, ARRAYFORMULA(IF(SEQUENCE(cnt), TEXT(first_of_prev_month, "d-mmm-yy"))),
            HSTACK(blk, blk, c_n, c_a, c_excl, c_vat, c_dt, blk, blk, blk, blk)
          ),
          empty_row
        )
      ),
      combined, VSTACK(block_1, block_2),
      FILTER(combined, INDEX(combined, 0, 3) <> "")
    )
  )
)`;
}

export function buildBtbClientListFormula() {
  return `=LET(
  start_date, DATE(YEAR(A$5), 1, 1),
  end_date, DATE(YEAR(A$5), 12, 31),
  a_col, ConfCalcs!$A$2:$A,
  aj_col, ConfCalcs!$AJ$2:$AJ,
  ap_col, ConfCalcs!$AP$2:$AP,
  eq_col, ConfCalcs!$EQ$2:$EQ,
  er_col, ConfCalcs!$ER$2:$ER,
  mask, ARRAYFORMULA(
    (a_col <> "") *
    ISNUMBER(eq_col) *
    ISNUMBER(er_col) *
    (er_col >= start_date) *
    (eq_col <= end_date) *
    (((aj_col = "") * (ap_col > 0)) + (aj_col <> ""))
  ),
  IFERROR(SORT(UNIQUE(FILTER(a_col, mask > 0))), "")
)`;
}

function buildPlannedEditsForTarget(targetName, existingTabSet) {
  const edits = [];
  const builders = {
    InvoicesSent: buildInvoicesSentFormula,
    CashIncomingConf: buildCashIncomingConfFormula,
    CashIncomingPipe: buildCashIncomingPipeFormula,
    ContrPayments: buildContrPaymentsFormula,
  };
  for (const tab of DRILLDOWN_TABS) {
    if (!existingTabSet.has(tab)) continue;
    for (const blk of DRILLDOWN_BLOCKS) {
      const range = `${tab}!${blk.cell}`;
      const formula = validateFormulaSyntax(builders[tab](blk.dateCell), `${targetName} ${range}`);
      edits.push({ tab, cell: blk.cell, range, formula });
    }
  }
  if (String(targetName || "").trim().toLowerCase() === "beyond the blueprint") {
    if (existingTabSet.has("Delivered")) {
      const range = "Delivered!B30";
      const formula = validateFormulaSyntax(buildBtbClientListFormula(), `${targetName} ${range}`);
      edits.push({ tab: "Delivered", cell: "B30", range, formula });
    }
    if (existingTabSet.has("Doing")) {
      const range = "Doing!B166";
      const formula = validateFormulaSyntax(buildBtbClientListFormula(), `${targetName} ${range}`);
      edits.push({ tab: "Doing", cell: "B166", range, formula });
    }
  }
  return edits;
}

function quoteSheetName(name) {
  return `'${String(name).replace(/'/g, "''")}'`;
}

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function normalizeGrid(rows = []) {
  const trimmedRows = rows.map((row) => {
    const arr = Array.isArray(row) ? row.map((c) => (c === null || c === undefined ? "" : String(c))) : [];
    let last = arr.length - 1;
    while (last >= 0 && arr[last] === "") last--;
    return last >= 0 ? arr.slice(0, last + 1) : [];
  });
  let lastRow = trimmedRows.length - 1;
  while (lastRow >= 0 && trimmedRows[lastRow].length === 0) lastRow--;
  return lastRow >= 0 ? trimmedRows.slice(0, lastRow + 1) : [];
}

function diffNormalizedGrids(beforeRows, afterRows, maxDiffs = 10) {
  const a = normalizeGrid(beforeRows);
  const b = normalizeGrid(afterRows);
  const maxR = Math.max(a.length, b.length);
  const diffs = [];
  for (let r = 0; r < maxR; r++) {
    const ra = a[r] || [];
    const rb = b[r] || [];
    const maxC = Math.max(ra.length, rb.length);
    for (let c = 0; c < maxC; c++) {
      const va = ra[c] ?? "";
      const vb = rb[c] ?? "";
      if (va !== vb) {
        diffs.push({ rowOffset: r, colOffset: c, before: va, after: vb });
        if (diffs.length >= maxDiffs) return diffs;
      }
    }
  }
  return diffs;
}

function buildBtbClientValueMap(rows = []) {
  const map = new Map();
  for (const row of rows || []) {
    const client = String(row?.[0] ?? "").trim();
    if (!client) continue;
    const cols = [row?.[1] ?? "", row?.[2] ?? "", row?.[3] ?? "", row?.[4] ?? ""].map((v) =>
      v === null || v === undefined ? "" : String(v)
    );
    map.set(client, cols);
  }
  return map;
}

function diffBtbTable(beforeRows, afterRows) {
  const beforeMap = buildBtbClientValueMap(beforeRows);
  const afterMap = buildBtbClientValueMap(afterRows);
  const removed = [...beforeMap.keys()].filter((k) => !afterMap.has(k));
  const added = [...afterMap.keys()].filter((k) => !beforeMap.has(k));
  const valueDiffs = [];
  for (const [k, afterCols] of afterMap.entries()) {
    const beforeCols = beforeMap.get(k);
    if (!beforeCols) continue;
    for (let i = 0; i < 4; i++) {
      if (beforeCols[i] !== afterCols[i]) {
        valueDiffs.push({ client: k, colOffset: i + 1, before: beforeCols[i], after: afterCols[i] });
      }
    }
  }
  const unexpectedRemoved = removed.filter((k) => k !== "Transform");
  const ok = unexpectedRemoved.length === 0 && added.length === 0 && valueDiffs.length === 0;
  return { ok, removed, unexpectedRemoved, added, valueDiffs };
}

function getSnapshotRangesForTarget(targetName, existingTabSet) {
  const displayRanges = [];
  const stagingRanges = [];
  if (existingTabSet.has("InvoicesSent")) {
    displayRanges.push("InvoicesSent!A6:I300");
    stagingRanges.push("InvoicesSent!Q6:X300", "InvoicesSent!AT6:BA300", "InvoicesSent!BW6:CD300");
  }
  if (existingTabSet.has("CashIncomingConf")) {
    displayRanges.push("CashIncomingConf!A6:G300");
    stagingRanges.push("CashIncomingConf!Q6:W300", "CashIncomingConf!AT6:AZ300", "CashIncomingConf!BW6:CC300");
  }
  if (existingTabSet.has("CashIncomingPipe")) {
    displayRanges.push("CashIncomingPipe!A6:G300");
    stagingRanges.push("CashIncomingPipe!Q6:V300", "CashIncomingPipe!AT6:AY300", "CashIncomingPipe!BW6:CB300");
  }
  if (existingTabSet.has("ContrPayments")) {
    displayRanges.push("ContrPayments!A6:K300");
    stagingRanges.push("ContrPayments!Q6:AA300", "ContrPayments!AT6:BD300", "ContrPayments!BW6:CG300");
  }
  if (String(targetName || "").trim().toLowerCase() === "beyond the blueprint") {
    if (existingTabSet.has("Delivered")) displayRanges.push("Delivered!B30:F67");
    if (existingTabSet.has("Doing")) displayRanges.push("Doing!B166:F210");
  }
  return { displayRanges, stagingRanges };
}

async function batchGetValues(rawSheets, spreadsheetId, ranges, valueRenderOption, withRetry, extraOpts = {}) {
  const map = new Map();
  for (let i = 0; i < ranges.length; i += 25) {
    const chunk = ranges.slice(i, i + 25);
    const resp = await withRetry(() =>
      rawSheets.spreadsheets.values.batchGet({
        spreadsheetId,
        ranges: chunk,
        valueRenderOption,
        ...extraOpts,
      })
    );
    const vrs = resp?.data?.valueRanges || [];
    for (let j = 0; j < chunk.length; j++) {
      map.set(chunk[j], vrs[j]?.values || []);
    }
  }
  return map;
}

async function captureParitySnapshot(rawSheets, spreadsheetId, { displayRanges, stagingRanges }, withRetry) {
  const [dispMap, stagMap] = await Promise.all([
    displayRanges.length > 0
      ? batchGetValues(rawSheets, spreadsheetId, displayRanges, "FORMATTED_VALUE", withRetry)
      : Promise.resolve(new Map()),
    stagingRanges.length > 0
      ? batchGetValues(rawSheets, spreadsheetId, stagingRanges, "UNFORMATTED_VALUE", withRetry, {
          dateTimeRenderOption: "SERIAL_NUMBER",
        })
      : Promise.resolve(new Map()),
  ]);
  const combined = new Map();
  for (const [k, v] of dispMap.entries()) combined.set(k, v);
  for (const [k, v] of stagMap.entries()) combined.set(k, v);
  return combined;
}

async function scanKeptTabsFormulasAndErrors(rawSheets, spreadsheetId, keptTabNames, withRetry, colIndexToLetter) {
  const monthlyRefs = [];
  const indirectMonthlyRefs = [];
  const copyOutgoingsRefs = [];
  const fatalErrors = new Set();

  for (let i = 0; i < keptTabNames.length; i += 8) {
    const chunk = keptTabNames.slice(i, i + 8);
    const ranges = chunk.map((t) => quoteSheetName(t));
    const [fResp, vResp] = await Promise.all([
      withRetry(() =>
        rawSheets.spreadsheets.values.batchGet({
          spreadsheetId,
          ranges,
          valueRenderOption: "FORMULA",
        })
      ),
      withRetry(() =>
        rawSheets.spreadsheets.values.batchGet({
          spreadsheetId,
          ranges,
          valueRenderOption: "FORMATTED_VALUE",
        })
      ),
    ]);

    const fVrs = fResp?.data?.valueRanges || [];
    const vVrs = vResp?.data?.valueRanges || [];
    for (let ti = 0; ti < chunk.length; ti++) {
      const tab = chunk[ti];
      const fRows = fVrs[ti]?.values || [];
      const vRows = vVrs[ti]?.values || [];
      for (let r = 0; r < Math.max(fRows.length, vRows.length); r++) {
        const fRow = fRows[r] || [];
        const vRow = vRows[r] || [];
        for (let c = 0; c < Math.max(fRow.length, vRow.length); c++) {
          const fVal = fRow[c];
          if (typeof fVal === "string" && fVal.startsWith("=")) {
            const cell = `${colIndexToLetter(c + 1)}${r + 1}`;
            if (MONTHLY_REF_RE.test(fVal)) {
              monthlyRefs.push({ tab, cell, formula: fVal.slice(0, 140) });
            } else if (/INDIRECT/i.test(fVal) && /Monthly/i.test(fVal)) {
              indirectMonthlyRefs.push({ tab, cell, formula: fVal.slice(0, 140) });
            }
            if (COPY_OF_OUTGOINGS_REF_RE.test(fVal)) {
              copyOutgoingsRefs.push({ tab, cell, formula: fVal.slice(0, 140) });
            }
          }
          const vStr = String(vRow[c] ?? "").trim();
          if (FATAL_SHEET_ERRORS.has(vStr)) {
            const cell = `${colIndexToLetter(c + 1)}${r + 1}`;
            fatalErrors.add(`${tab}!${cell}=${vStr}`);
          }
        }
      }
    }
  }

  return { monthlyRefs, indirectMonthlyRefs, copyOutgoingsRefs, fatalErrors };
}

async function scanKeptTabsFatalErrorsOnly(rawSheets, spreadsheetId, keptTabNames, withRetry, colIndexToLetter) {
  const fatalErrors = new Set();
  for (let i = 0; i < keptTabNames.length; i += 8) {
    const chunk = keptTabNames.slice(i, i + 8);
    const ranges = chunk.map((t) => quoteSheetName(t));
    const vResp = await withRetry(() =>
      rawSheets.spreadsheets.values.batchGet({
        spreadsheetId,
        ranges,
        valueRenderOption: "FORMATTED_VALUE",
      })
    );
    const vVrs = vResp?.data?.valueRanges || [];
    for (let ti = 0; ti < chunk.length; ti++) {
      const tab = chunk[ti];
      const vRows = vVrs[ti]?.values || [];
      for (let r = 0; r < vRows.length; r++) {
        const vRow = vRows[r] || [];
        for (let c = 0; c < vRow.length; c++) {
          const vStr = String(vRow[c] ?? "").trim();
          if (FATAL_SHEET_ERRORS.has(vStr)) {
            const cell = `${colIndexToLetter(c + 1)}${r + 1}`;
            fatalErrors.add(`${tab}!${cell}=${vStr}`);
          }
        }
      }
    }
  }
  return fatalErrors;
}

function findFatalErrorsInSnapshot(snapshotMap) {
  const found = [];
  for (const [range, rows] of snapshotMap.entries()) {
    for (let r = 0; r < (rows || []).length; r++) {
      const row = rows[r] || [];
      for (let c = 0; c < row.length; c++) {
        const s = String(row[c] ?? "").trim();
        if (FATAL_SHEET_ERRORS.has(s)) {
          found.push(`${range} [+${r},+${c}]=${s}`);
        }
      }
    }
  }
  return found;
}

function compareSnapshots(targetName, beforeMap, afterMap) {
  const isBtb = String(targetName || "").trim().toLowerCase() === "beyond the blueprint";
  const btbSpecialRanges = new Set(["Delivered!B30:F67", "Doing!B166:F210"]);
  const failures = [];
  const notes = [];

  for (const [range, beforeRows] of beforeMap.entries()) {
    const afterRows = afterMap.get(range) || [];
    if (isBtb && btbSpecialRanges.has(range)) {
      const btbDiff = diffBtbTable(beforeRows, afterRows);
      if (!btbDiff.ok) {
        failures.push({ range, btbDiff });
      } else if (btbDiff.removed.length > 0) {
        notes.push(`${range}: expected removal ${JSON.stringify(btbDiff.removed)}; all remaining active clients & values 100% matched`);
      }
    } else {
      const diffs = diffNormalizedGrids(beforeRows, afterRows, 10);
      if (diffs.length > 0) {
        failures.push({ range, diffs });
      }
    }
  }

  return { ok: failures.length === 0, failures, notes };
}

async function resolveTargets(supabase, opts, resolveSupabaseSheetContext) {
  const { data: tplRow, error: tplErr } = await supabase
    .from("system_config")
    .select("value")
    .eq("key", "client_provisioning_templates")
    .maybeSingle();
  if (tplErr) throw new Error(`Failed loading client_provisioning_templates: ${tplErr.message}`);
  const templateId = String(tplRow?.value?.clientTemplateId || DEFAULT_CLIENT_TEMPLATE_ID).trim();

  const onlyLower = String(opts.only || "").trim().toLowerCase();
  const targets = [];

  if (opts.template || onlyLower === "client_template") {
    targets.push({
      name: "CLIENT_TEMPLATE",
      spreadsheetId: templateId,
      isTemplate: true,
      ctx: null,
    });
  }

  if (opts.allClients || (onlyLower && onlyLower !== "client_template")) {
    const { data: rows, error: cliErr } = await supabase
      .from("clients")
      .select("id, client_name, client_sheet_id, status, metadata")
      .eq("status", "live")
      .order("client_name", { ascending: true });
    if (cliErr) throw new Error(`Failed loading live clients: ${cliErr.message}`);

    for (const row of rows || []) {
      const sid = String(row?.client_sheet_id || "").trim();
      if (!sid || sid.startsWith("sb-")) continue;
      if (onlyLower && String(row.client_name || "").trim().toLowerCase() !== onlyLower) continue;
      const ctx = await resolveSupabaseSheetContext({ clientName: row.client_name }).catch(() => null);
      targets.push({
        name: row.client_name,
        spreadsheetId: sid,
        isTemplate: false,
        ctx,
      });
    }
  }

  return targets;
}

async function cleanBaselinesAndSnapshots({
  supabase,
  target,
  deletedTabNames,
  loadBaselineRecord_,
  saveBaselineRecord_,
}) {
  if (deletedTabNames.length === 0) return false;
  if (!target.isTemplate && target.ctx) {
    const baseline = await loadBaselineRecord_(supabase, target.ctx).catch(() => null);
    if (baseline?.tabs && typeof baseline.tabs === "object") {
      const nextTabs = { ...baseline.tabs };
      let changed = false;
      for (const t of deletedTabNames) {
        if (Object.prototype.hasOwnProperty.call(nextTabs, t)) {
          delete nextTabs[t];
          changed = true;
        }
      }
      if (changed) {
        await saveBaselineRecord_(supabase, target.ctx, { ...baseline, tabs: nextTabs });
        return true;
      }
    }
    return false;
  }

  if (target.isTemplate) {
    const { data: snapRow } = await supabase
      .from("system_config")
      .select("value")
      .eq("key", "provisioning_template_snapshots")
      .maybeSingle();
    if (snapRow?.value && typeof snapRow.value === "object") {
      const nextVal = JSON.parse(JSON.stringify(snapRow.value));
      let changed = false;
      for (const branchKey of ["clientTabs", "client"]) {
        if (nextVal[branchKey] && typeof nextVal[branchKey] === "object") {
          for (const t of deletedTabNames) {
            if (Object.prototype.hasOwnProperty.call(nextVal[branchKey], t)) {
              delete nextVal[branchKey][t];
              changed = true;
            }
          }
        }
      }
      if (changed) {
        const { error: snapUpdErr } = await supabase
          .from("system_config")
          .update({ value: nextVal, updated_at: new Date().toISOString() })
          .eq("key", "provisioning_template_snapshots");
        if (snapUpdErr) {
          throw new Error(`Failed updating provisioning_template_snapshots: ${snapUpdErr.message}`);
        }
        return true;
      }
    }
  }
  return false;
}

async function processTarget({
  target,
  opts,
  rawSheets,
  supabase,
  withRetry,
  colIndexToLetter,
  loadBaselineRecord_,
  saveBaselineRecord_,
}) {
  const meta = await withRetry(() =>
    rawSheets.spreadsheets.get({
      spreadsheetId: target.spreadsheetId,
      fields: "properties.title,sheets.properties(sheetId,title,hidden)",
    })
  );
  const allSheets = (meta?.data?.sheets || []).map((s) => s.properties);
  const byTitle = new Map(allSheets.map((s) => [s.title, s]));
  const existingTabSet = new Set(allSheets.map((s) => s.title));

  const monthlyTab = byTitle.get("Monthly") || null;
  const copyOutgoingsTab = byTitle.get("Copy of Outgoings") || null;
  const keptTabs = allSheets
    .map((s) => s.title)
    .filter((t) => t !== "Monthly" && t !== "Copy of Outgoings");

  const plannedEdits = buildPlannedEditsForTarget(target.name, existingTabSet);
  const plannedEditSet = new Set(plannedEdits.map((e) => `${e.tab}!${e.cell}`));

  // 1. Pre-flight formula + baseline fatal error scan across all kept tabs
  const preScan = await scanKeptTabsFormulasAndErrors(
    rawSheets,
    target.spreadsheetId,
    keptTabs,
    withRetry,
    colIndexToLetter
  );

  const unexpectedMonthlyRefs = preScan.monthlyRefs.filter(
    (r) => !plannedEditSet.has(`${r.tab}!${r.cell}`)
  );
  const blocked =
    unexpectedMonthlyRefs.length > 0 ||
    preScan.indirectMonthlyRefs.length > 0 ||
    preScan.copyOutgoingsRefs.length > 0;

  if (blocked) {
    return {
      target: target.name,
      status: "BLOCKED",
      unexpectedMonthlyRefs,
      indirectMonthlyRefs: preScan.indirectMonthlyRefs,
      copyOutgoingsRefs: preScan.copyOutgoingsRefs,
      plannedEditCount: plannedEdits.length,
      deletedTabs: [],
    };
  }

  const tabsToDelete = [];
  if (monthlyTab) tabsToDelete.push(monthlyTab);
  if (copyOutgoingsTab) tabsToDelete.push(copyOutgoingsTab);

  // Determine which planned edits actually need writing (idempotent)
  const currentFormulaMap = plannedEdits.length > 0
    ? await batchGetValues(
        rawSheets,
        target.spreadsheetId,
        plannedEdits.map((e) => e.range),
        "FORMULA",
        withRetry
      )
    : new Map();
  const pendingEdits = plannedEdits.filter((e) => {
    const cur = String(currentFormulaMap.get(e.range)?.[0]?.[0] ?? "");
    return cur !== e.formula;
  });

  if (opts.dryRun) {
    return {
      target: target.name,
      status: pendingEdits.length === 0 && tabsToDelete.length === 0 ? "ALREADY_DONE" : "READY",
      hasMonthly: Boolean(monthlyTab),
      hasCopyOfOutgoings: Boolean(copyOutgoingsTab),
      plannedEditCount: plannedEdits.length,
      pendingEditCount: pendingEdits.length,
      tabsToDelete: tabsToDelete.map((t) => t.title),
      baselineFatalErrorCount: preScan.fatalErrors.size,
    };
  }

  if (pendingEdits.length === 0 && tabsToDelete.length === 0) {
    return {
      target: target.name,
      status: "ALREADY_DONE",
      pendingEditCount: 0,
      deletedTabs: [],
      newFatalErrors: [],
    };
  }

  // 2. Snapshot BEFORE evaluated values
  const snapSpec = getSnapshotRangesForTarget(target.name, existingTabSet);
  const beforeMap = await captureParitySnapshot(rawSheets, target.spreadsheetId, snapSpec, withRetry);

  // Phase 1: Write rewritten formulas FIRST while Monthly still exists
  if (pendingEdits.length > 0) {
    await withRetry(() =>
      rawSheets.spreadsheets.values.batchUpdate({
        spreadsheetId: target.spreadsheetId,
        requestBody: {
          valueInputOption: "USER_ENTERED",
          data: pendingEdits.map((e) => ({ range: e.range, values: [[e.formula]] })),
        },
      })
    );
  }

  // Phase 2: Wait for recalc & compare BEFORE vs AFTER (skip if no pending edits)
  let phase2Notes = [];
  if (pendingEdits.length > 0) {
    await sleep(RECALC_WAIT_MS);
    const afterMap = await captureParitySnapshot(rawSheets, target.spreadsheetId, snapSpec, withRetry);

    const fatalInOutputs = findFatalErrorsInSnapshot(afterMap);
    if (fatalInOutputs.length > 0) {
      return {
        target: target.name,
        status: "ABORTED_FATAL_OUTPUT_ERROR",
        fatalInOutputs,
        deletedTabs: [],
      };
    }

    const parity = compareSnapshots(target.name, beforeMap, afterMap);
    phase2Notes = parity.notes;
    if (!parity.ok) {
      return {
        target: target.name,
        status: "ABORTED_PARITY_DIFF",
        failures: parity.failures,
        deletedTabs: [],
      };
    }
  }

  // Phase 3: Re-verify 0 Monthly! refs in rewritten cells & delete tabs
  if (plannedEdits.length > 0) {
    const verifyFormulas = await batchGetValues(
      rawSheets,
      target.spreadsheetId,
      plannedEdits.map((e) => e.range),
      "FORMULA",
      withRetry
    );
    const leftover = [];
    for (const e of plannedEdits) {
      const f = String(verifyFormulas.get(e.range)?.[0]?.[0] ?? "");
      if (MONTHLY_REF_RE.test(f)) leftover.push(e.range);
    }
    if (leftover.length > 0) {
      return {
        target: target.name,
        status: "ABORTED_LEFTOVER_MONTHLY_REFS",
        leftover,
        deletedTabs: [],
      };
    }
  }

  const deletedTabs = [];
  if (tabsToDelete.length > 0) {
    await withRetry(() =>
      rawSheets.spreadsheets.batchUpdate({
        spreadsheetId: target.spreadsheetId,
        requestBody: {
          requests: tabsToDelete.map((t) => ({ deleteSheet: { sheetId: t.sheetId } })),
        },
      })
    );
    deletedTabs.push(...tabsToDelete.map((t) => t.title));
  }

  const cleanedMeta = await cleanBaselinesAndSnapshots({
    supabase,
    target,
    deletedTabNames: deletedTabs,
    loadBaselineRecord_,
    saveBaselineRecord_,
  });

  // Phase 4: Post-deletion verification
  await sleep(RECALC_WAIT_MS);
  const postDeleteMap = await captureParitySnapshot(rawSheets, target.spreadsheetId, snapSpec, withRetry);
  const postFatalOutputs = findFatalErrorsInSnapshot(postDeleteMap);
  const postParity = compareSnapshots(target.name, beforeMap, postDeleteMap);
  const postFatalAll = await scanKeptTabsFatalErrorsOnly(
    rawSheets,
    target.spreadsheetId,
    keptTabs,
    withRetry,
    colIndexToLetter
  );
  const newFatalErrors = [...postFatalAll].filter((err) => !preScan.fatalErrors.has(err));

  const ok = postFatalOutputs.length === 0 && postParity.ok && newFatalErrors.length === 0;
  return {
    target: target.name,
    status: ok ? "APPLIED_VERIFIED" : "POST_DELETE_CHECK_FAILED",
    pendingEditCount: pendingEdits.length,
    deletedTabs,
    cleanedMeta,
    notes: phase2Notes,
    postFatalOutputs,
    postParityFailures: postParity.failures,
    newFatalErrors,
  };
}

async function main() {
  loadEnvLocalIfNeeded();
  const opts = parseCliArgs(process.argv.slice(2));

  if (!opts.template && !opts.allClients && !opts.only) {
    console.error(
      'Error: pass at least one of --template, --all-clients, or --only="<Name>" (defaults to --dry-run; pass --apply to execute).'
    );
    process.exit(1);
  }

  const [
    { getSupabaseAdmin },
    { resolveSupabaseSheetContext },
    { getPrimaryRawGoogleClients, withRetry, colIndexToLetter },
    { loadBaselineRecord_, saveBaselineRecord_ },
  ] = await Promise.all([
    import("../services/supabaseClient.js"),
    import("../services/masterEngineCore.js"),
    import("../services/sheetsClient.js"),
    import("../services/clientSheetBridgeService.js"),
  ]);

  const supabase = getSupabaseAdmin();
  if (!supabase) throw new Error("Supabase admin client unavailable.");
  const { rawSheets } = getPrimaryRawGoogleClients();
  if (!rawSheets) throw new Error("Raw Google Sheets Service Account client unavailable.");

  const targets = await resolveTargets(supabase, opts, resolveSupabaseSheetContext);
  if (targets.length === 0) {
    console.log("No matching targets found.");
    process.exit(0);
  }

  console.log(
    `\n=== Retire Client Monthly Tab (${opts.apply ? "APPLY" : "DRY-RUN"}, targets=${targets.length}) ===`
  );

  const results = [];
  let hasFailure = false;
  for (const target of targets) {
    console.log(`\n-> Processing ${target.name} (${target.spreadsheetId})...`);
    const res = await processTarget({
      target,
      opts,
      rawSheets,
      supabase,
      withRetry,
      colIndexToLetter,
      loadBaselineRecord_,
      saveBaselineRecord_,
    });
    results.push(res);
    console.log("  Result:", JSON.stringify(res));
    if (
      res.status === "BLOCKED" ||
      res.status.startsWith("ABORTED_") ||
      res.status === "POST_DELETE_CHECK_FAILED"
    ) {
      hasFailure = true;
    }
  }

  console.log("\n=== SUMMARY ===");
  for (const r of results) {
    console.log(`  ${r.target}: ${r.status}`);
  }
  process.exit(hasFailure ? 1 : 0);
}

const isDirectRun =
  typeof process !== "undefined" &&
  Array.isArray(process.argv) &&
  process.argv[1] &&
  import.meta.url.endsWith(path.basename(process.argv[1]).replace(/\\/g, "/"));

if (isDirectRun) {
  main().catch((err) => {
    console.error("retire-client-monthly-tab failed:", err);
    process.exit(1);
  });
}
