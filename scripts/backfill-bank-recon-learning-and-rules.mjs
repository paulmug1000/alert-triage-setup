// @ts-check
/**
 * ============================================================================
 * PHASE 6 (0078) FLEET BACKFILL: CONTEXTUAL BANK RECON LEARNING MAP
 * ============================================================================
 * Defaults strictly to `--dry-run`. Pass `--apply` to write upgraded 12-month
 * contextual phrase + P&L/VAT + token rows into `bank_recon_learning_map`.
 *
 * Usage:
 *   node scripts/backfill-bank-recon-learning-and-rules.mjs
 *   node scripts/backfill-bank-recon-learning-and-rules.mjs --apply
 *   node scripts/backfill-bank-recon-learning-and-rules.mjs --client="APPTEST" --apply
 * ============================================================================
 */

import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { createClient } from "@supabase/supabase-js";
import { isActiveClientRow } from "../utils/helpers.js";
import { checkBankReconRulesAndSplitsSchemaStatus } from "../services/bankReconRulesAndSplitsSchemaStatus.js";
import {
  computeReconLearningMapFromItems,
  isHistoricalReconMonthTab,
  isReconPeriodComplete,
  recomputeReconPeriodSummaryFromItems_,
} from "../services/relationalReconService.js";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const rootDir = path.resolve(__dirname, "..");

function loadEnvLocal_() {
  const envPath = path.join(rootDir, ".env.local");
  if (!fs.existsSync(envPath)) return;
  const raw = fs.readFileSync(envPath, "utf8");
  for (const line of raw.split(/\r?\n/)) {
    const t = line.trim();
    if (!t || t.startsWith("#") || !t.includes("=")) continue;
    const eq = t.indexOf("=");
    const k = t.slice(0, eq).trim();
    const v = t.slice(eq + 1).trim().replace(/^["']|["']$/g, "");
    if (!process.env[k]) process.env[k] = v;
  }
}

async function fetchPaged_(sb, table, cols, clientId, extraFilter = null) {
  const out = [];
  for (let from = 0; ; from += 1000) {
    let q = sb.from(table).select(cols).eq("client_id", clientId);
    if (extraFilter) q = extraFilter(q);
    const { data, error } = await q.order("id", { ascending: true }).range(from, from + 999);
    if (error) throw new Error(`${table} query failed: ${error.message}`);
    if (!Array.isArray(data) || data.length === 0) break;
    out.push(...data);
    if (data.length < 1000) break;
  }
  return out;
}

function summarizeDrift_(period, recomputed) {
  const prev = period?.actuals_summary && typeof period.actuals_summary === "object" ? period.actuals_summary : {};
  const next = recomputed?.actuals_summary && typeof recomputed.actuals_summary === "object" ? recomputed.actuals_summary : {};
  let maxDiff = 0;
  const keys = new Set([...Object.keys(prev), ...Object.keys(next)]);
  for (const k of keys) {
    const a = Number(prev[k]?.net ?? 0);
    const b = Number(next[k]?.net ?? 0);
    const d = Math.abs(a - b);
    if (d > maxDiff) maxDiff = d;
  }
  return maxDiff;
}

async function main() {
  loadEnvLocal_();
  const args = process.argv.slice(2);
  const apply = args.includes("--apply");
  const clientFlag = args.find((a) => a.startsWith("--client="));
  const onlyClient = clientFlag ? clientFlag.slice("--client=".length).trim().replace(/^["']|["']$/g, "") : "";

  const url = process.env.NEXT_PUBLIC_SUPABASE_URL || process.env.SUPABASE_URL;
  const key = process.env.SUPABASE_SERVICE_ROLE_KEY;
  if (!url || !key) {
    throw new Error("Missing Supabase URL or service role key in environment.");
  }

  const sb = createClient(url, key, { auth: { persistSession: false } });
  const schema = await checkBankReconRulesAndSplitsSchemaStatus({ supabase: sb, forceRefresh: true });
  console.log("Phase 6 (0078) schema status:", JSON.stringify(schema));
  if (apply && !schema.schemaReady) {
    throw new Error("Migration 0078 must be applied in Supabase before running --apply.");
  }

  const { data: allClients, error: clErr } = await sb
    .from("clients")
    .select("id, client_name, status, metadata")
    .order("client_name", { ascending: true });
  if (clErr) throw new Error(`Failed loading clients: ${clErr.message}`);

  const targets = (allClients || []).filter((cl) => {
    if (onlyClient) return cl.client_name.toLowerCase() === onlyClient.toLowerCase();
    return isActiveClientRow(cl);
  });

  console.log(`Mode: ${apply ? "APPLY" : "DRY-RUN"} | Active clients: ${targets.length}`);

  let totalTokens = 0;
  let totalCtx = 0;
  let totalPlVat = 0;
  let totalUpserted = 0;
  let driftFailures = 0;

  for (const cl of targets) {
    const periods = await fetchPaged_(sb, "bank_recon_periods", "*", cl.id);
    const completedMonths = [...new Set(periods.filter(isReconPeriodComplete).map((p) => p.month_key).filter((t) => isHistoricalReconMonthTab(t)))]
      .sort((a, b) => String(b).localeCompare(String(a)));
    const latest12 = completedMonths.slice(0, 12);

    const [items, splits] = await Promise.all([
      latest12.length > 0
        ? fetchPaged_(sb, "bank_recon_items", "*", cl.id, (q) => q.in("month_key", latest12))
        : Promise.resolve([]),
      schema.splitsTableReady
        ? fetchPaged_(sb, "pulse_bank_recon_item_splits", "*", cl.id)
        : Promise.resolve([]),
    ]);

    const splitsByItem = new Map();
    for (const s of splits) {
      if (!splitsByItem.has(s.bank_recon_item_id)) splitsByItem.set(s.bank_recon_item_id, []);
      splitsByItem.get(s.bank_recon_item_id).push(s);
    }

    const itemsWithSplits = items.map((it) =>
      splitsByItem.has(it.id) ? { ...it, splits: splitsByItem.get(it.id) } : it
    );

    let maxClientDrift = 0;
    for (const p of periods.filter((pr) => latest12.includes(pr.month_key))) {
      const pItems = itemsWithSplits.filter((it) => it.month_key === p.month_key);
      const { periodRow } = recomputeReconPeriodSummaryFromItems_({ period: p, items: pItems });
      const d = summarizeDrift_(p, periodRow);
      if (d > maxClientDrift) maxClientDrift = d;
    }
    if (maxClientDrift > 0.01) driftFailures += 1;

    const recItems = itemsWithSplits.filter((it) => it.item_type === "reconciled");
    const unrecItems = itemsWithSplits.filter((it) => it.item_type === "unreconciled");

    const learningRows = computeReconLearningMapFromItems({
      clientId: cl.id,
      clientName: cl.client_name,
      periodMonthKeys: completedMonths,
      completedMonthKeys: completedMonths,
      reconciledItems: recItems,
      unreconciledItems: unrecItems,
      includeContextual: schema.learningExtendedColsReady,
    });

    const tokenCount = learningRows.filter((r) => (r.pattern_kind || "token") === "token").length;
    const ctxCount = learningRows.filter((r) => r.pattern_kind && r.pattern_kind !== "token").length;
    const plVatCount = learningRows.filter((r) => Boolean(r.pl_category || r.vat_applies)).length;

    totalTokens += tokenCount;
    totalCtx += ctxCount;
    totalPlVat += plVatCount;

    let existingRows = [];
    if (schema.learningExtendedColsReady) {
      existingRows = await fetchPaged_(
        sb,
        "bank_recon_learning_map",
        "id, pattern_kind, direction, account_name, match_pattern, category, pl_category, vat_applies, probability",
        cl.id
      );
    }

    const keyOf = (r) =>
      `${r.pattern_kind || "token"}::${r.direction || "any"}::${r.account_name || ""}::${r.match_pattern}`;
    const desiredKeys = new Set(learningRows.map(keyOf));
    const existingByKey = new Map(existingRows.map((r) => [keyOf(r), r]));

    const toUpsert = learningRows.filter((r) => {
      if (!schema.learningExtendedColsReady) return false;
      const ex = existingByKey.get(keyOf(r));
      if (!ex) return true;
      return (
        ex.category !== r.category ||
        String(ex.pl_category || "") !== String(r.pl_category || "") ||
        String(ex.vat_applies || "") !== String(r.vat_applies || "") ||
        Math.abs(Number(ex.probability || 0) - Number(r.probability || 0)) > 0.0001
      );
    });
    const staleIds = existingRows
      .filter((r) => !desiredKeys.has(keyOf(r)))
      .map((r) => r.id);

    if (apply && schema.learningExtendedColsReady) {
      for (let i = 0; i < toUpsert.length; i += 200) {
        const { error: upErr } = await sb
          .from("bank_recon_learning_map")
          .upsert(toUpsert.slice(i, i + 200), {
            onConflict: "client_id,pattern_kind,direction,account_name,match_pattern",
          });
        if (upErr) throw new Error(`${cl.client_name} upsert failed: ${upErr.message}`);
      }
      for (let i = 0; i < staleIds.length; i += 200) {
        const { error: delErr } = await sb
          .from("bank_recon_learning_map")
          .delete()
          .eq("client_id", cl.id)
          .in("id", staleIds.slice(i, i + 200));
        if (delErr) throw new Error(`${cl.client_name} prune failed: ${delErr.message}`);
      }
      totalUpserted += toUpsert.length;
    }

    console.log(
      `[${cl.client_name}] completed12=${latest12.length} tokens=${tokenCount} ctx=${ctxCount} plVat=${plVatCount} pendingUpsert=${toUpsert.length} stale=${staleIds.length} maxDrift=£${maxClientDrift.toFixed(4)} ${maxClientDrift > 0.01 ? "DRIFT" : "OK"}`
    );
  }

  console.log(
    `Summary: tokens=${totalTokens} ctx=${totalCtx} plVat=${totalPlVat} upserted=${totalUpserted} driftFailures=${driftFailures}`
  );
  if (driftFailures > 0) {
    process.exitCode = 1;
  }
}

main().catch((err) => {
  console.error("Backfill error:", err?.message || err);
  process.exit(1);
});
