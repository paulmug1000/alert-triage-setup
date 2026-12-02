/**
 * ============================================================================
 * PULSE PHASE 9B: CLIENT `phase9_calc_mode` CLI (Rule 15 Compliant)
 * ============================================================================
 * Inspects or toggles `clients.phase9_calc_mode` (`blueprint_ast` | `shadow` | `pure_relational`).
 * Strictly defaults to `--dry-run`; pass `--apply` to persist mutations.
 *
 * Usage:
 *   node scripts/set-phase9-calc-mode.mjs --status
 *   node scripts/set-phase9-calc-mode.mjs --client APPTEST --mode pure_relational --dry-run
 *   node scripts/set-phase9-calc-mode.mjs --client APPTEST --mode pure_relational --apply
 * ============================================================================
 */

import fs from "fs";
import path from "path";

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
  const opts = { status: false, dryRun: true, apply: false, client: null, mode: null };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === "--status") opts.status = true;
    else if (a === "--apply") {
      opts.apply = true;
      opts.dryRun = false;
    } else if (a === "--dry-run") {
      opts.dryRun = true;
      opts.apply = false;
    } else if (a === "--client" && argv[i + 1]) {
      opts.client = argv[++i];
    } else if (a === "--mode" && argv[i + 1]) {
      opts.mode = String(argv[++i]).trim().toLowerCase();
    }
  }
  return opts;
}

async function run() {
  loadEnvLocalIfNeeded();
  const opts = parseArgs(process.argv.slice(2));

  const [{ getSupabaseAdmin }, { VALID_PHASE9_CALC_MODES, setClientPhase9CalcMode }] = await Promise.all([
    import("../services/supabaseClient.js"),
    import("../services/calcEngine/pureRelationalCalcEngine.js"),
  ]);

  const sb = getSupabaseAdmin();
  if (!sb) throw new Error("Supabase admin client unavailable.");

  if (opts.status || (!opts.client && !opts.mode)) {
    const { data: clients, error } = await sb
      .from("clients")
      .select("client_name, status, client_mode, calc_exec_mode, phase9_calc_mode")
      .order("client_name", { ascending: true });
    if (error) throw new Error(`Failed loading clients: ${error.message}`);
    console.table(
      (clients || []).map((c) => ({
        client: c.client_name,
        status: c.status,
        client_mode: c.client_mode,
        calc_exec_mode: c.calc_exec_mode,
        phase9_calc_mode: c.phase9_calc_mode || "blueprint_ast",
      }))
    );
    return;
  }

  if (!opts.client || !opts.mode) {
    throw new Error("Both --client <name> and --mode <blueprint_ast|shadow|pure_relational> are required.");
  }
  if (!VALID_PHASE9_CALC_MODES.has(opts.mode)) {
    throw new Error(`Invalid mode "${opts.mode}". Expected one of: blueprint_ast, shadow, pure_relational.`);
  }

  const { data: candidates, error: findErr } = await sb
    .from("clients")
    .select("id, client_name, status, phase9_calc_mode")
    .ilike("client_name", opts.client);
  if (findErr) throw new Error(`Client lookup failed: ${findErr.message}`);

  const match =
    (candidates || []).find((c) => String(c.client_name || "").toLowerCase() === opts.client.toLowerCase()) ||
    (candidates || [])[0];
  if (!match?.id) {
    throw new Error(`Client "${opts.client}" not found.`);
  }

  if (!opts.apply) {
    console.log(
      `[DRY-RUN] Would update "${match.client_name}" (id=${match.id}, status=${match.status}) phase9_calc_mode: "${match.phase9_calc_mode || "blueprint_ast"}" -> "${opts.mode}". Re-run with --apply to commit.`
    );
    return;
  }

  const res = await setClientPhase9CalcMode(match.client_name, opts.mode);
  console.log(
    `Updated "${res.clientName}" (id=${res.clientId}) phase9_calc_mode: "${res.previousMode}" -> "${res.phase9CalcMode}".`
  );
}

run()
  .catch((err) => {
    console.error("set-phase9-calc-mode failed:", err);
    process.exitCode = 1;
  })
  .finally(() => {
    process.exit(process.exitCode || 0);
  });
