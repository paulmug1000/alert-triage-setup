/**
 * ============================================================================
 * PULSE PHASE 9D: BLUEPRINT RETIREMENT READINESS & CLEANUP CLI (Rule 15 Compliant)
 * ============================================================================
 * Verifies per-tenant readiness to retire legacy `pulse_client_tab_blueprints`
 * rows once `phase9_calc_mode === 'pure_relational'`, `tenant_key_info`, and
 * relational tables are complete.
 *
 * Defaults strictly to `--dry-run`; pass `--apply` (and optional `--client`)
 * only when explicitly decommissioning blueprints after multi-week Option 1
 * Sheet Bridge burn-in. Never alters `sheet_bridge_mode`.
 *
 * Usage:
 *   node --env-file=.env.local scripts/retire-phase9-blueprints.mjs --only-active
 *   node --env-file=.env.local scripts/retire-phase9-blueprints.mjs --client Eleven
 *   node --env-file=.env.local scripts/retire-phase9-blueprints.mjs --client APPTEST --apply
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
  const opts = {
    dryRun: true,
    apply: false,
    client: null,
    onlyActive: false,
    skipBackup: false,
  };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === "--apply") {
      opts.apply = true;
      opts.dryRun = false;
    } else if (a === "--dry-run") {
      opts.dryRun = true;
      opts.apply = false;
    } else if (a === "--client" && argv[i + 1]) {
      opts.client = argv[++i];
    } else if (a === "--only-active") {
      opts.onlyActive = true;
    } else if (a === "--skip-backup") {
      opts.skipBackup = true;
    }
  }
  return opts;
}

async function run() {
  loadEnvLocalIfNeeded();
  const opts = parseArgs(process.argv.slice(2));
  const { verifyBlueprintRetirementReadiness, retireClientTabBlueprints } = await import(
    "../services/gridRetirementService.js"
  );

  const readiness = await verifyBlueprintRetirementReadiness({
    clientName: opts.client,
    onlyActive: opts.onlyActive,
  });

  console.log(
    `\nPhase 9D Blueprint Retirement Readiness (${opts.apply ? "APPLY MODE" : "DRY-RUN"}) — checkedAt=${readiness.checkedAt}`
  );
  console.table(
    readiness.results.map((r) => ({
      client: r.clientName,
      status: r.status,
      phase9: r.phase9CalcMode,
      bpRows: r.blueprintRowsCount,
      bridge: r.sheetBridgeMode,
      burnIn: r.burnInBridgeActive,
      ready: r.ready,
      blockers: r.blockers.join("; ") || "—",
    }))
  );
  console.log(
    `Summary: checked=${readiness.clientsChecked}, ready=${readiness.readyClientsCount}, notReady=${readiness.notReadyClientsCount}, alreadyRetired=${readiness.alreadyRetiredCount}, remainingBlueprintRows=${readiness.totalBlueprintRowsRemaining}, burnInBridgeActive=${readiness.burnInBridgeActiveCount}\n`
  );

  if (!opts.apply) {
    return;
  }

  const targets = readiness.results.filter((r) => r.blueprintRowsCount > 0 || opts.client);
  const outcomes = [];
  for (const r of targets) {
    const out = await retireClientTabBlueprints(r.clientName, {
      dryRun: false,
      createSafetyBackup: !opts.skipBackup,
      triggeredBy: "CLI (retire-phase9-blueprints)",
    });
    outcomes.push(out);
  }
  console.log("Applied outcomes:");
  console.table(
    outcomes.map((o) => ({
      client: o.clientName,
      retired: Boolean(o.retired),
      purgedRows: o.purgedBlueprintRows ?? 0,
      snapshotId: o.safetySnapshotId || "—",
    }))
  );
}

run()
  .then(async () => {
    try {
      const { redisClient } = await import("../services/redisClient.js");
      if (redisClient?.isOpen) await redisClient.quit().catch(() => {});
    } catch {}
    process.exit(0);
  })
  .catch(async (err) => {
    console.error("retire-phase9-blueprints failed:", err);
    try {
      const { redisClient } = await import("../services/redisClient.js");
      if (redisClient?.isOpen) await redisClient.quit().catch(() => {});
    } catch {}
    process.exit(1);
  });
