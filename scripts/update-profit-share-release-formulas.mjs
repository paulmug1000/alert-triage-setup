/**
 * Safe helper script to configure Outgoings!Row 238 ("Profit share accrual release")
 * and update Outgoings rows 6, 7, and 8 formulas on a paired Client Google Sheet.
 *
 * Defaults strictly to `--dry-run`. Test on `APPTEST` first before any rollout
 * (`AGENTS.md` Rule 8 & Rule 17).
 *
 * Usage (from pulse-management-system/):
 *   node --env-file=.env.local scripts/update-profit-share-release-formulas.mjs --dry-run --client="APPTEST"
 *   node --env-file=.env.local scripts/update-profit-share-release-formulas.mjs --apply --client="APPTEST"
 */

import { google } from "googleapis";
import { getAllClients } from "../services/workspaces.js";
import { extractSheetIdFromUrl } from "../services/sheetsClient.js";
import { unwrapSheetId } from "../services/sheetTokenService.js";
import { MONTHLY_36_BAND_COLS } from "../services/tenantKeyInfoService.js";
import { colIdxToLetter } from "../services/salariesService.js";

function parseArgs(argv = []) {
  const opts = {
    apply: false,
    client: "",
    allActive: false,
    confirmTested: false,
  };
  for (const arg of argv) {
    if (arg === "--apply") opts.apply = true;
    else if (arg === "--dry-run") opts.apply = false;
    else if (arg === "--all-active") opts.allActive = true;
    else if (arg === "--confirm-tested") opts.confirmTested = true;
    else if (arg.startsWith("--client=")) opts.client = arg.slice("--client=".length).trim();
  }
  return opts;
}

function getPrimarySaSheetsClient() {
  const email = process.env.SERVICE_ACCOUNT_EMAIL;
  const key = process.env.SERVICE_ACCOUNT_PRIVATE_KEY?.replace(/\\n/g, "\n");
  if (!email || !key) {
    throw new Error("Missing SERVICE_ACCOUNT_EMAIL or SERVICE_ACCOUNT_PRIVATE_KEY in environment.");
  }
  const auth = new google.auth.GoogleAuth({
    credentials: { client_email: email, private_key: key },
    scopes: ["https://www.googleapis.com/auth/spreadsheets"],
  });
  return google.sheets({ version: "v4", auth });
}

function rewriteProfitShareRef_(formulaStr, releaseTotalColLetter) {
  let out = String(formulaStr || "");
  if (!out.startsWith("=")) return out;
  for (const totCol of ["T", "AI", "AX"]) {
    const pattern = new RegExp(`\\$${totCol}\\$234`, "g");
    out = out.replace(
      pattern,
      `IF($${totCol}$234>0,MAX(0,$${totCol}$234-$${releaseTotalColLetter}$238),IF($${releaseTotalColLetter}$238>0,0,$${totCol}$234))`
    );
  }
  return out;
}

export function buildProfitShareReleaseFormulaUpdates({
  row6Formulas = [],
  row7Formulas = [],
  row8Formulas = [],
  row238Values = [],
}) {
  const warnings = [];
  const row238Label = String(row238Values?.[0] ?? "").trim();
  if (row238Label && row238Label.toLowerCase() !== "profit share accrual release") {
    return { safe: false, reason: `Outgoings!A238 is already occupied ("${row238Label}").`, updates: [], warnings };
  }

  for (const colIdx of MONTHLY_36_BAND_COLS) {
    const existing238 = String(row238Values?.[colIdx] ?? "").trim();
    if (existing238 && Number.isNaN(Number(existing238.replace(/[£$€,\s]/g, "")))) {
      return {
        safe: false,
        reason: `Outgoings!${colIdxToLetter(colIdx)}238 contains unexpected non-numeric content ("${existing238}").`,
        updates: [],
        warnings,
      };
    }
  }

  const nextR6 = [];
  const nextR7 = [];
  const nextR8 = [];

  for (let m = 0; m < 36; m++) {
    const cIdx = MONTHLY_36_BAND_COLS[m];
    const outCol = colIdxToLetter(cIdx);
    const f6 = String(row6Formulas?.[cIdx] ?? "").trim();
    const f7 = String(row7Formulas?.[cIdx] ?? "").trim();
    const f8 = String(row8Formulas?.[cIdx] ?? "").trim();

    const salColMatch = f6.match(/Salaries!\$?([A-Z]{1,3})\$?62/i) || f6.match(/Salaries!\$?([A-Z]{1,3})\$?60/i);
    if (!salColMatch) {
      warnings.push(`Skipped col ${outCol} R6/R7: unrecognized formula "${f6}"`);
      nextR6.push(f6);
      nextR7.push(f7);
    } else {
      const salCol = salColMatch[1].toUpperCase();
      const fyIdx = Math.floor(m / 12);
      const delRatioExpr =
        fyIdx === 0
          ? `IFERROR(Salaries!$${salCol}$62/(Salaries!$${salCol}$62+Salaries!$${salCol}$63),1)`
          : fyIdx === 1
            ? `IF($T$234<>0,MAX(0,MIN(1,$T$235/$T$234)),IFERROR(Salaries!$${salCol}$62/(Salaries!$${salCol}$62+Salaries!$${salCol}$63),1))`
            : `IF($AI$234<>0,MAX(0,MIN(1,$AI$235/$AI$234)),IFERROR(Salaries!$${salCol}$62/(Salaries!$${salCol}$62+Salaries!$${salCol}$63),1))`;

      nextR6.push(
        `=IF(KeyInfo!$B$16="No",Salaries!$${salCol}$60-N(${outCol}238),Salaries!$${salCol}$62-N(${outCol}238)*${delRatioExpr})`
      );
      nextR7.push(`=IF(KeyInfo!$B$16="No","",Salaries!$${salCol}$63-N(${outCol}238)*(1-${delRatioExpr}))`);
    }

    if (!f8.startsWith("=") || f8.includes("$238")) {
      nextR8.push(f8);
    } else {
      const fyIdx = Math.floor(m / 12);
      const releaseTotalCol = fyIdx === 0 ? "T" : fyIdx === 1 ? "AI" : "AX";
      // YearlyM12 pays within its own FY, while YearlyM13..M18 pay in the following FY (same-FY payout column band total)
      nextR8.push(rewriteProfitShareRef_(f8, releaseTotalCol));
    }
  }

  const updates = [
    { range: "Outgoings!A238", values: [["Profit share accrual release"]] },
    { range: "Outgoings!T238", values: [["=SUM(G238:R238)"]] },
    { range: "Outgoings!AI238", values: [["=SUM(V238:AG238)"]] },
    { range: "Outgoings!AX238", values: [["=SUM(AK238:AV238)"]] },
    { range: "Outgoings!G6:R6", values: [nextR6.slice(0, 12)] },
    { range: "Outgoings!V6:AG6", values: [nextR6.slice(12, 24)] },
    { range: "Outgoings!AK6:AV6", values: [nextR6.slice(24, 36)] },
    { range: "Outgoings!G7:R7", values: [nextR7.slice(0, 12)] },
    { range: "Outgoings!V7:AG7", values: [nextR7.slice(12, 24)] },
    { range: "Outgoings!AK7:AV7", values: [nextR7.slice(24, 36)] },
    { range: "Outgoings!G8:R8", values: [nextR8.slice(0, 12)] },
    { range: "Outgoings!V8:AG8", values: [nextR8.slice(12, 24)] },
    { range: "Outgoings!AK8:AV8", values: [nextR8.slice(24, 36)] },
  ];

  return { safe: true, updates, warnings };
}

async function main() {
  const opts = parseArgs(process.argv.slice(2));
  if (!opts.client && !opts.allActive) {
    console.error("Specify --client=\"APPTEST\" (recommended first) or --all-active. Always defaults to --dry-run unless --apply is passed.");
    process.exit(1);
  }
  if (opts.apply && opts.allActive && !opts.confirmTested) {
    console.error("Refusing mass --apply with --all-active without --confirm-tested (test on --client=\"APPTEST\" first per AGENTS.md Rule 8).");
    process.exit(1);
  }

  const sheets = getPrimarySaSheetsClient();
  const { clientsArray = [] } = await getAllClients(sheets, { isAdmin: true }, false);
  const targets = clientsArray.filter((c) => {
    if (opts.client) {
      return String(c.clientName || "").trim().toLowerCase() === opts.client.toLowerCase();
    }
    return true;
  });

  if (targets.length === 0) {
    console.log("No matching clients found.");
    return;
  }

  console.log(`Mode: ${opts.apply ? "APPLY (LIVE WRITES ENABLED)" : "DRY-RUN (read-only)"} | Targets: ${targets.length}`);

  for (const c of targets) {
    const cleanId = unwrapSheetId(extractSheetIdFromUrl(c.clientSheetId) || c.clientSheetId || "");
    if (!cleanId || cleanId.startsWith("sb-")) {
      console.log(`[SKIP] ${c.clientName}: no Google Client Sheet ID`);
      continue;
    }

    const res = await sheets.spreadsheets.values.batchGet({
      spreadsheetId: cleanId,
      ranges: ["Outgoings!A6:AX8", "Outgoings!A238:AX238"],
      valueRenderOption: "FORMULA",
    });
    const r6to8 = res.data?.valueRanges?.[0]?.values || [];
    const r238 = res.data?.valueRanges?.[1]?.values?.[0] || [];

    const plan = buildProfitShareReleaseFormulaUpdates({
      row6Formulas: r6to8[0] || [],
      row7Formulas: r6to8[1] || [],
      row8Formulas: r6to8[2] || [],
      row238Values: r238,
    });

    if (!plan.safe) {
      console.log(`[SKIP] ${c.clientName} (${cleanId}): ${plan.reason}`);
      continue;
    }

    console.log(`[${opts.apply ? "APPLY" : "DRY-RUN"}] ${c.clientName} (${cleanId}): ${plan.updates.length} range updates prepared.`);
    for (const w of plan.warnings) console.log(`  WARN: ${w}`);

    if (opts.apply) {
      await sheets.spreadsheets.values.batchUpdate({
        spreadsheetId: cleanId,
        requestBody: {
          valueInputOption: "USER_ENTERED",
          data: plan.updates,
        },
      });
      console.log(`  [DONE] Updated Outgoings rows 6..8 and 238 for ${c.clientName}.`);
    }
  }
}

const isDirectRun =
  process.argv[1] &&
  import.meta.url.endsWith(process.argv[1].replace(/\\/g, "/"));
if (isDirectRun) {
  main()
    .then(() => process.exit(0))
    .catch((err) => {
      console.error("Failed:", err);
      process.exit(1);
    });
}
