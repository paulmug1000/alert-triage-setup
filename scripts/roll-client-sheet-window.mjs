#!/usr/bin/env node
/**
 * ============================================================================
 * CLI: ROLL GOOGLE SHEET BRIDGE 3-FY WINDOW OR RE-ANCHOR FINANCIAL YEAR
 * ============================================================================
 * Strictly defaults to `--dry-run` (zero DB/Sheet mutations unless `--apply`).
 *
 * Usage examples:
 *   node --env-file=.env.local scripts/roll-client-sheet-window.mjs --client "Ayefour Design" --delta-years 1
 *   node --env-file=.env.local scripts/roll-client-sheet-window.mjs --client "Ayefour Design" --delta-years 1 --apply --verify-parity
 *   node --env-file=.env.local scripts/roll-client-sheet-window.mjs --client "Ayefour Design" --reanchor-fy 2025-07-01 --apply
 * ============================================================================
 */

import { pathToFileURL } from "node:url";

export function parseCliArgs(argv = process.argv.slice(2)) {
  const out = {
    clientName: "",
    deltaYears: 1,
    reanchorFy: "",
    sheetStart: "",
    apply: false,
    dryRun: true,
    verifyParity: false,
    help: false,
  };

  let explicitDryRun = false;
  for (let i = 0; i < argv.length; i++) {
    const arg = String(argv[i] || "");
    if (arg === "--help" || arg === "-h") {
      out.help = true;
    } else if (arg === "--apply") {
      out.apply = true;
    } else if (arg === "--dry-run") {
      explicitDryRun = true;
    } else if (arg === "--verify-parity") {
      out.verifyParity = true;
    } else if (arg === "--client" && argv[i + 1]) {
      out.clientName = String(argv[++i]);
    } else if (arg.startsWith("--client=")) {
      out.clientName = arg.slice("--client=".length);
    } else if (arg === "--delta-years" && argv[i + 1]) {
      out.deltaYears = Number(argv[++i]);
    } else if (arg.startsWith("--delta-years=")) {
      out.deltaYears = Number(arg.slice("--delta-years=".length));
    } else if (arg === "--reanchor-fy" && argv[i + 1]) {
      out.reanchorFy = String(argv[++i]);
    } else if (arg.startsWith("--reanchor-fy=")) {
      out.reanchorFy = arg.slice("--reanchor-fy=".length);
    } else if (arg === "--sheet-start" && argv[i + 1]) {
      out.sheetStart = String(argv[++i]);
    } else if (arg.startsWith("--sheet-start=")) {
      out.sheetStart = arg.slice("--sheet-start=".length);
    }
  }

  out.dryRun = explicitDryRun ? true : !out.apply;
  if (out.dryRun) out.apply = false;
  return out;
}

async function main() {
  const args = parseCliArgs();
  if (args.help || !args.clientName) {
    console.log(
      [
        "Usage:",
        '  node --env-file=.env.local scripts/roll-client-sheet-window.mjs --client "Client Name" [--delta-years 1|-1 | --reanchor-fy YYYY-MM-DD [--sheet-start YYYY-MM-DD]] [--apply] [--dry-run] [--verify-parity]',
      ].join("\n")
    );
    process.exit(args.help ? 0 : 1);
  }

  const {
    previewRollClientSheetWindow,
    executeRollClientSheetWindow,
    previewReanchorClientFinancialYear,
    executeReanchorClientFinancialYear,
  } = await import("../services/sheetBridge/sheetBridgeWindowService.js");

  let result;
  if (args.reanchorFy) {
    result = args.dryRun
      ? await previewReanchorClientFinancialYear({
          clientName: args.clientName,
          targetFyStartDate: args.reanchorFy,
          targetSheetFyStartDate: args.sheetStart || null,
        })
      : await executeReanchorClientFinancialYear({
          clientName: args.clientName,
          targetFyStartDate: args.reanchorFy,
          targetSheetFyStartDate: args.sheetStart || null,
          dryRun: false,
          actorEmail: "cli:roll-client-sheet-window",
        });
  } else {
    result = args.dryRun
      ? await previewRollClientSheetWindow({
          clientName: args.clientName,
          deltaYears: args.deltaYears,
        })
      : await executeRollClientSheetWindow({
          clientName: args.clientName,
          deltaYears: args.deltaYears,
          dryRun: false,
          actorEmail: "cli:roll-client-sheet-window",
        });
  }

  console.log(JSON.stringify(result, null, 2));

  if (!args.dryRun && args.verifyParity) {
    const { verifyBridgedClientsParity } = await import("../services/clientSheetBridgeService.js");
    const parity = await verifyBridgedClientsParity({ clientName: args.clientName });
    console.log("PARITY REPORT:", JSON.stringify(parity, null, 2));
  }
}

const isEntrypoint =
  typeof process !== "undefined" &&
  process.argv[1] &&
  import.meta.url === pathToFileURL(process.argv[1]).href;

if (isEntrypoint) {
  main().catch((err) => {
    console.error("ERROR:", err?.message || err);
    process.exit(1);
  });
}
