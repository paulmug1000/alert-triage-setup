/**
 * ============================================================================
 * PULSE STAGE GATE — OPTION 1: LIVE GOOGLE SHEETS PARITY (READ-ONLY)
 * ============================================================================
 * 100% read-only verification comparing live bridged Google Client Sheets
 * (`Performance`, `Dashboard`, `GPbyPL`, `VAT`, `Cash`) directly against
 * relational SQL storage (`loadRelationalFinancialGrids`).
 *
 * Usage:
 *   npm run verify:stage:live:sheets
 *   node --env-file=.env.local scripts/verify-live-sheets-parity.mjs --client "Incredibble"
 *   node --env-file=.env.local scripts/verify-live-sheets-parity.mjs --json
 * ============================================================================
 */

import fs from "node:fs";
import path from "node:path";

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
  const opts = { client: null, json: false, strictTest: false };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a.startsWith("--client=")) opts.client = a.slice("--client=".length).trim();
    else if (a === "--client" && argv[i + 1]) opts.client = String(argv[++i]).trim();
    else if (a === "--json") opts.json = true;
    else if (a === "--strict-test") opts.strictTest = true;
  }
  return opts;
}

async function main() {
  loadEnvLocalIfNeeded();
  const opts = parseArgs(process.argv.slice(2));
  const { runLiveGoogleSheetsParityCheck } = await import("../services/phase9BurnInWatchdogService.js");
  const summary = await runLiveGoogleSheetsParityCheck({ clientName: opts.client });

  if (opts.json) {
    console.log(JSON.stringify(summary, null, 2));
  } else {
    console.log(
      `\nOption 1 — Live Google Sheets Parity (${summary.clientsChecked} bridged client(s), read-only)\n`
    );
    console.table(
      summary.results.map((r) => ({
        client: r.clientName,
        status: r.error
          ? "ERROR"
          : r.matched
            ? "PASS"
            : r.bridgePendingSync
              ? "PENDING_BRIDGE"
              : r.isTestClient
                ? "TEST_DIFF"
                : "DRIFT",
        diffs: r.totalMismatchCount,
        maxDiff: r.maxDiff,
        tabs: Object.entries(r.diffsByTab || {})
          .map(([t, n]) => `${t}:${n}`)
          .join(", "),
        firstDiff: r.sampleDiffs?.[0]
          ? `${r.sampleDiffs[0].tab}!${r.sampleDiffs[0].cell} sheet=${r.sampleDiffs[0].expected} rel=${r.sampleDiffs[0].actual}`
          : r.error || "",
      }))
    );
    console.log(
      `Summary: matched=${summary.matchedClientsCount}/${summary.clientsChecked}, pendingBridge=${summary.pendingBridgeClientsCount}, prodDrift=${summary.productionMismatchClientsCount}, testDiff=${summary.testMismatchClientsCount}, errors=${summary.errorClientsCount}`
    );
  }

  const hasProdFailure = summary.productionDriftCount > 0;
  const hasTestFailure = opts.strictTest && summary.testMismatchClientsCount > 0;
  if (hasProdFailure || hasTestFailure) {
    process.exitCode = 1;
  }
}

main()
  .catch((err) => {
    console.error("verify-live-sheets-parity fatal:", err);
    process.exitCode = 1;
  })
  .finally(async () => {
    try {
      const { redisClient } = await import("../services/redisClient.js");
      if (redisClient?.isOpen && typeof redisClient.quit === "function") {
        await redisClient.quit().catch(() => { });
      }
    } catch { }
    process.exit(process.exitCode || 0);
  });
