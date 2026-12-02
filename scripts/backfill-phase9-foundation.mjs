/**
 * ============================================================================
 * PULSE PHASE 9.0 FOUNDATION BACKFILL CLI (Rule 15 Compliant)
 * ============================================================================
 * Populates:
 *   1. Expanded typed columns on `public.tenant_key_info` (Migration 0030) from
 *      stored non-secret `client_key_info_grid`, `master_key_info_grid`,
 *      `data_chg_alert_grid`, `pulse_outgoing_items` (row 112) and meta tables.
 *   2. `public.pulse_cash_adjustments.semantic_formula` for custom Cash
 *      adjustment formulas via `compileA1FormulaToSemantic`.
 *
 * Defaults strictly to `--dry-run`; pass `--apply` to persist mutations.
 *
 * Usage:
 *   node scripts/backfill-phase9-foundation.mjs --dry-run
 *   node scripts/backfill-phase9-foundation.mjs --apply
 *   node scripts/backfill-phase9-foundation.mjs --client APPTEST --apply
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
  const opts = { dryRun: true, apply: false, client: null, includeArchived: false };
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
    } else if (a === "--include-archived") {
      opts.includeArchived = true;
    }
  }
  return opts;
}

async function fetchAllPaginated(sb, table, selectCols, applyFilter = null, orderCol = "id") {
  const out = [];
  for (let from = 0; ; from += 1000) {
    let q = sb.from(table).select(selectCols);
    if (typeof applyFilter === "function") q = applyFilter(q);
    q = q.order(orderCol, { ascending: true }).range(from, from + 999);
    const { data, error } = await q;
    if (error) throw new Error(`${table} query failed: ${error.message}`);
    if (!Array.isArray(data) || data.length === 0) break;
    out.push(...data);
    if (data.length < 1000) break;
  }
  return out;
}

const CASH_USER_ADJ_ROWS = new Set([7, 9, 11, 13, 15, 17, 20, 22, 25, 27, 29, 30, 36]);

async function run() {
  loadEnvLocalIfNeeded();
  const opts = parseArgs(process.argv.slice(2));

  const [{ getSupabaseAdmin }, tkiMod, semMod, stmtMod] = await Promise.all([
    import("../services/supabaseClient.js"),
    import("../services/tenantKeyInfoService.js"),
    import("../services/semanticFormulaService.js"),
    import("../services/calcEngine/statementsCalc.js"),
  ]);

  const {
    checkPhase9FoundationSchemaStatus,
    derivePlCategoriesFromLines,
    extractTypedKeyInfoFromGrids,
    upsertTenantKeyInfo,
    computeFyCalendar,
  } = tkiMod;
  const { compileA1FormulaToSemantic } = semMod;
  const { isCanonicalCashBlueprintFormula } = stmtMod;

  const sb = getSupabaseAdmin();
  if (!sb) throw new Error("Supabase admin client unavailable.");

  const schemaStatus = await checkPhase9FoundationSchemaStatus({ supabase: sb, bypassCache: true });
  if (!schemaStatus.schemaReady) {
    throw new Error(
      `Migration 0030 not ready in Supabase (missing: ${(schemaStatus.missing || []).join(", ")}). Run supabase/migrations/0030_phase9_0_foundation.sql first.`
    );
  }

  let clients = await fetchAllPaginated(sb, "clients", "id, client_name, normalized_key, status, phase9_calc_mode");
  clients.sort((a, b) => String(a.client_name || "").localeCompare(String(b.client_name || "")));
  if (!opts.includeArchived) {
    clients = clients.filter((c) => String(c.status || "").toLowerCase() !== "archived");
  }
  if (opts.client) {
    clients = clients.filter((c) => String(c.client_name || "").toLowerCase() === opts.client.toLowerCase());
  }

  console.log(`Mode: ${opts.apply ? "APPLY (LIVE WRITES)" : "DRY-RUN (READ-ONLY)"} | Target clients: ${clients.length}`);

  const existingTkiRows = await fetchAllPaginated(sb, "tenant_key_info", "*", null, "client_id");
  const tkiByClientId = new Map(existingTkiRows.map((r) => [r.client_id, r]));

  const summary = [];

  for (const c of clients) {
    const [cfgRes, syncRes, outg112Res, adjs, plLines] = await Promise.all([
      sb
        .from("pulse_financial_configs")
        .select("client_key_info_grid")
        .eq("client_id", c.id)
        .maybeSingle(),
      sb
        .from("pulse_master_sync_configs")
        .select("master_key_info_grid, data_chg_alert_grid, inv_app_list_meta, jnl_app_list_meta, crm_list_config, accounting_coa_categories")
        .eq("client_id", c.id)
        .maybeSingle(),
      sb
        .from("pulse_outgoing_items")
        .select("name, raw_scalars")
        .eq("client_id", c.id)
        .eq("sheet_row_num", 112)
        .maybeSingle(),
      fetchAllPaginated(
        sb,
        "pulse_cash_adjustments",
        "id, sheet_row_num, sheet_col_idx, period_ym, formula, raw_value, numeric_value, semantic_formula",
        (q) => q.eq("client_id", c.id)
      ),
      fetchAllPaginated(
        sb,
        "accounting_pl_lines",
        "source_tab, sort_order, sheet_row_num, account_name, raw_row",
        (q) => q.eq("client_id", c.id)
      ),
    ]);

    const syncRow = syncRes?.data || null;
    const out112Raw = outg112Res?.data?.raw_scalars?.["0"] ?? outg112Res?.data?.name ?? null;
    const invAppF1 =
      syncRow?.inv_app_list_meta?.headerRows?.[0]?.[5] ??
      syncRow?.inv_app_list_meta?.formattingRule ??
      syncRow?.inv_app_list_meta?.f1 ??
      null;
    const jnlAppF2 =
      syncRow?.jnl_app_list_meta?.headerRows?.[1]?.[5] ??
      syncRow?.jnl_app_list_meta?.f2 ??
      syncRow?.jnl_app_list_meta?.rule ??
      null;
    const crmRow2 = Array.isArray(syncRow?.crm_list_config?.headerRows?.[1])
      ? syncRow.crm_list_config.headerRows[1]
      : Array.isArray(syncRow?.crm_list_config?.row2)
        ? syncRow.crm_list_config.row2
        : null;

    const existingTki = tkiByClientId.get(c.id) || null;
    const typedPayload = extractTypedKeyInfoFromGrids({
      clientId: c.id,
      clientName: c.client_name,
      normalizedKey: c.normalized_key,
      masterKeyInfoGrid: syncRow?.master_key_info_grid || null,
      clientKeyInfoGrid: cfgRes?.data?.client_key_info_grid || null,
      dataChgAlertGrid: syncRow?.data_chg_alert_grid || null,
      outgoingsA112: out112Raw,
      invAppListF1: invAppF1,
      jnlAppListF2: jnlAppF2,
      crmListRow2: crmRow2,
      existingTenantKeyInfo: existingTki,
    });

    if ((!typedPayload.chart_of_accounts || typedPayload.chart_of_accounts.length === 0) && Array.isArray(syncRow?.accounting_coa_categories) && syncRow.accounting_coa_categories.length > 0) {
      typedPayload.chart_of_accounts = syncRow.accounting_coa_categories;
    }
    if ((!typedPayload.pl_categories || typedPayload.pl_categories.length === 0) && Array.isArray(plLines) && plLines.length > 0) {
      typedPayload.pl_categories = derivePlCategoriesFromLines(plLines, { headerLabel: "Description" });
    }

    if (opts.apply) {
      await upsertTenantKeyInfo(
        { clientId: c.id, clientName: c.client_name, normalizedKey: c.normalized_key },
        typedPayload,
        { supabase: sb }
      );
    }

    const fyCalendar = computeFyCalendar(typedPayload.fy_start_date);
    const cashSemUpdates = [];
    let compiledCount = 0;
    let skippedCanonicalOrImport = 0;
    let unresolvedCount = 0;

    for (const adj of adjs || []) {
      const f = String(adj.formula || "").trim();
      const rn = Number(adj.sheet_row_num);
      if (!f.startsWith("=")) continue;
      if (f.toUpperCase().includes("IMPORTRANGE") || isCanonicalCashBlueprintFormula(f, rn)) {
        if (String(adj.semantic_formula || "").trim() !== "") {
          cashSemUpdates.push({ id: adj.id, semantic_formula: "" });
        }
        skippedCanonicalOrImport++;
        continue;
      }

      const comp = compileA1FormulaToSemantic(f, {
        contextTab: "Cash",
        fyCalendar,
        rowIndex1: rn || null,
        colIndex0: Number(adj.sheet_col_idx) || null,
      });

      const isCustomEligible =
        comp.ok &&
        comp.semanticFormula &&
        comp.semanticFormula.startsWith("=") &&
        comp.kind !== "literal" &&
        comp.kind !== "standard_template" &&
        comp.kind !== "importrange" &&
        Array.isArray(comp.unresolvedRefs) &&
        comp.unresolvedRefs.length === 0 &&
        (CASH_USER_ADJ_ROWS.has(rn) || !/^(CALCS|OUTGOINGS|PERFORMANCE|VAT)!/i.test(f.slice(1)));

      if (isCustomEligible) {
        compiledCount++;
        if (String(adj.semantic_formula || "") !== comp.semanticFormula) {
          cashSemUpdates.push({ id: adj.id, semantic_formula: comp.semanticFormula });
        }
      } else if (comp.unresolvedRefs?.length > 0 && CASH_USER_ADJ_ROWS.has(rn)) {
        unresolvedCount++;
      } else {
        if (String(adj.semantic_formula || "").trim() !== "") {
          cashSemUpdates.push({ id: adj.id, semantic_formula: "" });
        }
        skippedCanonicalOrImport++;
      }
    }

    if (opts.apply && cashSemUpdates.length > 0) {
      const CHUNK = 25;
      for (let i = 0; i < cashSemUpdates.length; i += CHUNK) {
        const slice = cashSemUpdates.slice(i, i + CHUNK);
        const results = await Promise.all(
          slice.map((u) =>
            sb.from("pulse_cash_adjustments").update({ semantic_formula: u.semantic_formula }).eq("id", u.id)
          )
        );
        const firstErr = results.find((r) => r.error)?.error;
        if (firstErr) {
          throw new Error(`pulse_cash_adjustments semantic_formula update failed (${c.client_name}): ${firstErr.message}`);
        }
      }
    }

    summary.push({
      client: c.client_name,
      taxKeys: Object.keys(typedPayload.payroll_tax_tables || {}).length,
      vatQ: typedPayload.vat_quarters || "-",
      cashCompiled: compiledCount,
      cashSemUpdated: cashSemUpdates.length,
      unresolvedCustom: unresolvedCount,
      skipped: skippedCanonicalOrImport,
    });
  }

  console.table(summary);
  if (!opts.apply) {
    console.log("Dry-run complete. Re-run with --apply to write backfilled data.");
  } else {
    console.log("Backfill --apply completed cleanly.");
  }
}

run()
  .catch((err) => {
    console.error("❌ backfill-phase9-foundation failed:", err);
    process.exitCode = 1;
  })
  .finally(() => {
    process.exit(process.exitCode || 0);
  });
