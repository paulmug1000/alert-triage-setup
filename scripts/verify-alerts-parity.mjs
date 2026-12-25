/**
 * ============================================================================
 * READ-ONLY RELATIONAL ALERTS PARITY CLI (`scripts/verify-alerts-parity.mjs`)
 * ============================================================================
 * Strictly read-only (`--dry-run` default, 0 DB/Sheet mutations).
 * Compares legacy `alert_memory` against relational `public.pulse_alerts` and
 * reports the 21-day consecutive zero-diff shadow burn-in streak.
 *
 * Usage:
 *   cd pulse-management-system
 *   node scripts/verify-alerts-parity.mjs --dry-run
 *   node scripts/verify-alerts-parity.mjs --dry-run --all-active
 *   node scripts/verify-alerts-parity.mjs --dry-run --client "APPTEST"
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
  const opts = { client: null, allActive: true };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === "--client" && argv[i + 1]) {
      opts.client = String(argv[++i]).trim();
      opts.allActive = false;
    } else if (a === "--all-active") {
      opts.allActive = true;
    } else if (a === "--dry-run") {
      // default read-only
    }
  }
  return opts;
}

async function run() {
  loadEnvLocalIfNeeded();
  const opts = parseArgs(process.argv.slice(2));
  const { validateAlertTypeManifestCompleteness } = await import(
    "../services/relationalAlertsIdentityService.js"
  );
  const { verifyRelationalAlertsParity } = await import(
    "../services/alertsParityWatchdogService.js"
  );

  const manifestCheck = validateAlertTypeManifestCompleteness();
  if (!manifestCheck.ok) {
    console.error("ALERT_TYPE_MANIFEST incomplete:", manifestCheck);
    process.exit(1);
  }
  console.log(`\nAlerts Parity Check (read-only --dry-run) — ${manifestCheck.totalCount}/51 manifest types verified`);

  const report = await verifyRelationalAlertsParity({
    clientName: opts.client,
    onlyActive: opts.allActive,
  });

  const pr = /** @type {any} */ (report.parityReport || {});
  const b = /** @type {any} */ (report.burnInStatus || {});
  console.log(
    `  Migration 0061: schemaReady=${report.schemaReady} (pulse_alerts=${report.alertsTableReady})`
  );
  console.log(
    `  Burn-in streak: ${b.consecutiveCleanDays || 0}/${b.requiredCleanDays || 21} clean day(s) (readyForReadCutover=${Boolean(b.readyForReadCutover)})`
  );
  console.log(
    `  Clients checked: ${pr.clientsChecked || 0} (matched=${pr.matchedClientsCount || 0}, mismatched=${pr.mismatchClientsCount || 0}, errors=${pr.errorClientsCount || 0}, activeShadow=${report.shadowClientsChecked || 0})`
  );

  for (const r of pr.results || []) {
    if (!r.matched || r.error) {
      console.error(
        `  MISMATCH ${r.clientName} [${r.mode}]: ${r.error || `${r.mismatchCount} diff(s)`}`,
        r.sampleMismatches?.slice(0, 3) || []
      );
    }
  }

  if ((pr.mismatchClientsCount || 0) > 0 || (pr.errorClientsCount || 0) > 0) {
    process.exit(1);
  }
  console.log("\nAlerts parity check PASSED.\n");
}

run()
  .then(() => process.exit(0))
  .catch((err) => {
    console.error("Alerts parity check error:", err?.message || err);
    process.exit(1);
  });
