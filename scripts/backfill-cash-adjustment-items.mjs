#!/usr/bin/env node
/**
 * ============================================================================
 * BACKFILL LEGACY `pulse_cash_adjustments` -> `pulse_cash_adjustment_items`
 * ============================================================================
 * Safe CLI utility (`AGENTS.md` Rule 15):
 *   - Strictly defaults to `--dry-run` (zero DB writes).
 *   - Pass `--apply` explicitly to insert backfilled rows (only after
 *     Migration `0056_composable_cash_adjustments.sql` is applied).
 *   - Supports `--client=<name|uuid>` to scope to a single tenant.
 *   - Verifies 0.00p `runPureRelationalCalculation` Cash parity per client.
 * ============================================================================
 */

import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { compareCalcResultsZeroDrift, isClientActiveFromRow } from "./lib/cliSafetyHarness.mjs";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const APP_ROOT = path.resolve(__dirname, "..");

function loadEnvLocal() {
  const envPath = path.join(APP_ROOT, ".env.local");
  if (!fs.existsSync(envPath)) return;
  const lines = fs.readFileSync(envPath, "utf8").split(/\r?\n/);
  for (const line of lines) {
    const t = line.trim();
    if (!t || t.startsWith("#")) continue;
    const eq = t.indexOf("=");
    if (eq <= 0) continue;
    const k = t.slice(0, eq).trim();
    let v = t.slice(eq + 1).trim();
    if ((v.startsWith('"') && v.endsWith('"')) || (v.startsWith("'") && v.endsWith("'"))) {
      v = v.slice(1, -1);
    }
    if (!process.env[k]) process.env[k] = v;
  }
}

export function parseArgs(argv = process.argv.slice(2)) {
  const apply = argv.includes("--apply");
  const includeArchived = argv.includes("--include-archived");
  const clientFlag = argv.find((a) => a.startsWith("--client="));
  const clientFilter = clientFlag ? clientFlag.slice("--client=".length).trim() : "";
  return { apply, dryRun: !apply, includeArchived, clientFilter };
}

export function buildBackfillItemsForClient({
  clientId,
  clientName = "",
  rawAdjustments = [],
  existingItems = [],
  parseLegacyFn,
  resolveMetaFn,
}) {
  const covered = new Set(
    (existingItems || []).map((it) => `${it.target_row_key}::${it.period_ym}`)
  );

  const primByPair = new Map();
  const secByPair = new Map();
  for (const adj of rawAdjustments || []) {
    if (!adj || adj.managed_by_tax_bills === true) continue;
    const rn = Number(adj.sheet_row_num);
    const meta = resolveMetaFn(rn);
    if (!meta) continue;
    const ym = String(adj.period_ym || "").trim();
    if (!/^\d{4}-\d{2}$/.test(ym)) continue;
    const pairKey = `${meta.targetRowKey}::${ym}`;
    if (covered.has(pairKey)) continue;
    if (rn === meta.primaryAdjRow) primByPair.set(pairKey, adj);
    else if (rn === meta.secondaryAdjRow) secByPair.set(pairKey, adj);
  }

  const inserts = [];
  for (const [pairKey, pAdj] of primByPair.entries()) {
    const sAdj = secByPair.get(pairKey);
    const pVirt = parseLegacyFn(pAdj, { pipelineScope: sAdj ? "excl_only" : "both" });
    if (pVirt) {
      inserts.push({
        client_id: clientId,
        client_name: clientName,
        schedule_id: null,
        target_row_key: pVirt.targetRowKey,
        period_ym: pVirt.periodYm,
        pipeline_scope: pVirt.pipelineScope,
        effect_mode: pVirt.effectMode,
        source_kind: "legacy_backfill",
        leg_role: null,
        amount: pVirt.amount,
        formula_expr: pVirt.formulaExpr || "",
        semantic_formula: pVirt.semanticFormula || "",
        title: pVirt.title,
        client_note: pVirt.clientNote || "",
        internal_note: "",
        is_active: true,
        sort_order: 0,
        created_by: "backfill_cli",
        updated_by: "backfill_cli",
      });
    }
    if (sAdj) {
      const sVirt = parseLegacyFn(sAdj, { pipelineScope: "incl_only" });
      if (sVirt) {
        inserts.push({
          client_id: clientId,
          client_name: clientName,
          schedule_id: null,
          target_row_key: sVirt.targetRowKey,
          period_ym: sVirt.periodYm,
          pipeline_scope: "incl_only",
          effect_mode: sVirt.effectMode,
          source_kind: "legacy_backfill",
          leg_role: null,
          amount: sVirt.amount,
          formula_expr: sVirt.formulaExpr || "",
          semantic_formula: sVirt.semanticFormula || "",
          title: sVirt.title,
          client_note: sVirt.clientNote || "",
          internal_note: "",
          is_active: true,
          sort_order: 1,
          created_by: "backfill_cli",
          updated_by: "backfill_cli",
        });
      }
      secByPair.delete(pairKey);
    }
  }

  for (const sAdj of secByPair.values()) {
    const sVirt = parseLegacyFn(sAdj, { pipelineScope: "incl_only" });
    if (!sVirt) continue;
    inserts.push({
      client_id: clientId,
      client_name: clientName,
      schedule_id: null,
      target_row_key: sVirt.targetRowKey,
      period_ym: sVirt.periodYm,
      pipeline_scope: "incl_only",
      effect_mode: sVirt.effectMode,
      source_kind: "legacy_backfill",
      leg_role: null,
      amount: sVirt.amount,
      formula_expr: sVirt.formulaExpr || "",
      semantic_formula: sVirt.semanticFormula || "",
      title: sVirt.title,
      client_note: sVirt.clientNote || "",
      internal_note: "",
      is_active: true,
      sort_order: 1,
      created_by: "backfill_cli",
      updated_by: "backfill_cli",
    });
  }

  return inserts;
}

async function main() {
  loadEnvLocal();
  const { apply, includeArchived, clientFilter } = parseArgs(process.argv.slice(2));
  const { getSupabaseAdmin } = await import("../services/supabaseClient.js");
  const { redisClient } = await import("../services/redisClient.js");
  const { checkCashAdjustmentsSchemaStatus } = await import(
    "../services/cashAdjustmentsSchemaStatus.js"
  );
  const {
    CASH_COMPOSABLE_CATEGORIES,
    parseLegacyCashAdjustmentRowToVirtualItem,
    resolveComposableCategoryMeta,
    compileCategoryMonthProjection,
  } = await import("../services/cashAdjustmentsCompiler.js");
  const { loadPureRelationalInputs, runPureRelationalCalculation } = await import(
    "../services/calcEngine/pureRelationalCalcEngine.js"
  );

  const supabase = getSupabaseAdmin();
  const schema = await checkCashAdjustmentsSchemaStatus(supabase, { forceRefresh: true });
  if (apply && !schema.schemaReady) {
    console.error("ABORT: Migration 0056 has not been applied yet. Run --dry-run to preview.");
    process.exit(1);
  }

  const rowNums = CASH_COMPOSABLE_CATEGORIES.flatMap((c) => [c.primaryAdjRow, c.secondaryAdjRow]);
  const { data: clients, error: cErr } = await supabase
    .from("clients")
    .select("id, client_name, status, metadata")
    .order("client_name", { ascending: true });
  if (cErr) throw new Error(`Failed loading clients: ${cErr.message}`);

  const targets = (clients || []).filter((c) => {
    if (!includeArchived && !isClientActiveFromRow(c)) return false;
    if (!clientFilter) return true;
    return (
      String(c.id).toLowerCase() === clientFilter.toLowerCase() ||
      String(c.client_name || "").toLowerCase().includes(clientFilter.toLowerCase())
    );
  });

  console.log(
    `Mode: ${apply ? "APPLY (WRITING TO SUPABASE)" : "DRY-RUN (READ-ONLY)"} | Clients: ${targets.length} | Schema 0056 ready: ${schema.schemaReady}`
  );

  let totalInserts = 0;
  let totalDiffs = 0;

  for (const client of targets) {
    const rawAdjs = [];
    for (let from = 0; ; from += 1000) {
      const { data, error } = await supabase
        .from("pulse_cash_adjustments")
        .select(
          "id, client_id, client_name, sheet_row_num, sheet_col_idx, period_ym, line_key, numeric_value, raw_value, formula, cell_note, managed_by_tax_bills"
        )
        .eq("client_id", client.id)
        .in("sheet_row_num", rowNums)
        .range(from, from + 999);
      if (error) throw new Error(`Failed loading adjustments for ${client.client_name}: ${error.message}`);
      if (Array.isArray(data) && data.length > 0) rawAdjs.push(...data);
      if (!Array.isArray(data) || data.length < 1000) break;
    }

    let existingItems = [];
    if (schema.itemsTableReady) {
      const data = [];
      for (let from = 0; ; from += 1000) {
        const { data: page, error: pErr } = await supabase
          .from("pulse_cash_adjustment_items")
          .select("id, target_row_key, period_ym")
          .eq("client_id", client.id)
          .order("id", { ascending: true })
          .range(from, from + 999);
        if (pErr) throw pErr;
        if (Array.isArray(page) && page.length > 0) data.push(...page);
        if (!Array.isArray(page) || page.length < 1000) break;
      }
      existingItems = data;
    }

    const inserts = buildBackfillItemsForClient({
      clientId: client.id,
      clientName: client.client_name,
      rawAdjustments: rawAdjs,
      existingItems,
      parseLegacyFn: parseLegacyCashAdjustmentRowToVirtualItem,
      resolveMetaFn: resolveComposableCategoryMeta,
    });

    if (inserts.length === 0) {
      console.log(`  [SKIP] ${client.client_name}: 0 unmigrated legacy adjustment cells`);
      continue;
    }

    // Verify zero-drift compiled parity via pure-relational Cash calculation
    let clientDiffs = 0;
    let parityVerified = false;
    let comparedCellsCount = 0;
    try {
      const baseInputs = await loadPureRelationalInputs(supabase, client.id);
      const baseRes = runPureRelationalCalculation(baseInputs);
      const ymToIdx = new Map(
        (baseRes.fyCalendar?.months || []).map((m, idx) => [m.ym, idx])
      );
      for (const it of inserts) {
        if (/^\[Auto Commission Cash:/i.test(String(it.title || ""))) {
          it.title = "Commission payout timing adjustment";
        }
        if (it.effect_mode === "formula" && Math.abs(Number(it.amount) || 0) < 0.005) {
          const meta = resolveComposableCategoryMeta(it.target_row_key);
          const rn = meta
            ? it.pipeline_scope === "incl_only"
              ? meta.secondaryAdjRow
              : meta.primaryAdjRow
            : null;
          const mIdx = ymToIdx.get(it.period_ym);
          const evalVal =
            rn !== null && mIdx !== undefined
              ? baseRes?.cashResult?.rows?.[`R${rn}`]?.[mIdx]
              : undefined;
          if (typeof evalVal === "number" && Number.isFinite(evalVal)) {
            it.amount = Math.round(evalVal * 100) / 100;
          }
        }
      }
      const byPair = new Map();
      for (const it of inserts) {
        const k = `${it.target_row_key}::${it.period_ym}`;
        if (!byPair.has(k)) byPair.set(k, []);
        byPair.get(k).push(it);
      }
      const nextAdjs = (baseInputs.cashAdjustments || []).map((a) => ({ ...a }));
      for (const [k, items] of byPair.entries()) {
        const [trk, ym] = k.split("::");
        const comp = compileCategoryMonthProjection({
          targetRowKey: trk,
          periodYm: ym,
          activeItems: items,
        });
        const replaceRow = (rn, proj) => {
          const idx = nextAdjs.findIndex(
            (a) => Number(a.sheet_row_num) === rn && String(a.period_ym || "").trim() === ym
          );
          if (!proj) {
            if (idx >= 0) nextAdjs.splice(idx, 1);
            return;
          }
          const rec = { ...(idx >= 0 ? nextAdjs[idx] : {}), ...proj };
          if (idx >= 0) nextAdjs[idx] = rec;
          else nextAdjs.push(rec);
        };
        replaceRow(comp.meta.primaryAdjRow, comp.primary);
        if (comp.hasScopedSplit) replaceRow(comp.meta.secondaryAdjRow, comp.secondary);
      }
      const testRes = runPureRelationalCalculation({
        ...baseInputs,
        cashAdjustments: nextAdjs,
      });
      const cmp = compareCalcResultsZeroDrift(
        { cashResult: baseRes?.cashResult },
        { cashResult: testRes?.cashResult },
        { tolerance: 1e-6, requireNonEmpty: true }
      );
      comparedCellsCount = cmp.comparedCellsCount;
      clientDiffs = cmp.diffs.length;
      parityVerified = true;
    } catch (err) {
      console.warn(`  [WARN] ${client.client_name}: parity simulation failed (${err.message})`);
    }

    totalInserts += inserts.length;
    totalDiffs += clientDiffs;
    console.log(
      `  [${apply ? "APPLY" : "PLAN"}] ${client.client_name}: ${inserts.length} item(s) | cash parity cells: ${comparedCellsCount} | diffs: ${clientDiffs}${parityVerified ? "" : " (UNVERIFIED)"}`
    );

    if (apply && parityVerified && clientDiffs === 0) {
      const { error: insErr } = await supabase
        .from("pulse_cash_adjustment_items")
        .insert(inserts);
      if (insErr) throw new Error(`Failed inserting backfill items for ${client.client_name}: ${insErr.message}`);
    } else if (apply && clientDiffs > 0) {
      console.warn(`  [HOLD] ${client.client_name}: skipped write due to ${clientDiffs} parity diff(s).`);
    }
  }

  console.log(`Done. Total items: ${totalInserts} | Total parity diffs: ${totalDiffs}`);
  if (redisClient?.isOpen) {
    await redisClient.quit().catch(() => {});
  }
}

const isDirectRun =
  process.argv[1] && path.resolve(process.argv[1]) === path.resolve(fileURLToPath(import.meta.url));
if (isDirectRun) {
  main().catch(async (err) => {
    console.error(err?.message || err);
    try {
      const { redisClient } = await import("../services/redisClient.js");
      if (redisClient?.isOpen) await redisClient.quit().catch(() => {});
    } catch {}
    process.exit(1);
  });
}
