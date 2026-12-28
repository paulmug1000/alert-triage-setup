/**
 * ============================================================================
 * REPAIR MISCLASSIFIED `pin_total` CASH ADJUSTMENT ITEMS (Item 13)
 * ============================================================================
 * Scans `pulse_cash_adjustment_items` where `effect_mode = 'pin_total'` and
 * checks whether `metadata.originalFormula` / `formula_expr` / `semantic_formula`
 * actually references THIS category's own base row in the SAME `period_ym`.
 * Cross-row or cross-month formulas (e.g. `=-M7`, `=-U9`) were historically
 * misclassified as `pin_total` with `amount = 0` by `legacy_backfill`.
 *
 * Security & Safety (`AGENTS.md` Rules 15, 16):
 *   - Strictly READ-ONLY by default (`--dry-run`): zero DB mutations.
 *   - Requires explicit `--apply` flag to rewrite rows to `effect_mode = 'formula'`.
 *
 * Usage:
 *   node --env-file=.env.local scripts/repair-misclassified-cash-pin-items.mjs --dry-run
 *   node --env-file=.env.local scripts/repair-misclassified-cash-pin-items.mjs --apply
 * ============================================================================
 */

import { getSupabaseAdmin, fetchAllPagedRows } from "../services/supabaseClient.js";
import { redisClient } from "../services/redisClient.js";
import { resolveComposableCategoryMeta } from "../services/cashAdjustmentsCompiler.js";
import { recompileClientCashCells } from "../services/cashAdjustmentsService.js";
import { colIndexToLetter } from "../services/sheetUtils.js";

const APPLY = process.argv.includes("--apply");

function isOwnBasePinExpression(expr, meta, periodYm = "", expectedColLetter = "") {
  const s = String(expr || "").trim();
  if (!s.startsWith("=")) return false;
  const matchesOwnBase_ = (rawTok) => {
    const tok = String(rawTok || "").trim();
    if (/^\(\s*@\{cash\.secondary\.confirmed_cash_incoming\}\s*\+\s*@\{cash\.secondary\.pipeline_cash_incoming\}\s*\)$/i.test(tok) && Number(meta?.secondaryIncludesPipelineRow) === 48) {
      return true;
    }
    if (/^\(\s*\$?[A-Z]{1,3}\$?47\s*\+\s*\$?[A-Z]{1,3}\$?48\s*\)$/i.test(tok) && Number(meta?.secondaryIncludesPipelineRow) === 48) {
      return true;
    }
    const semMatch = /^@\{([^:}]+)(?::(\d{4}-\d{2}))?\}$/i.exec(tok);
    if (semMatch) {
      const refKey = String(semMatch[1] || "").toLowerCase();
      const refYm = String(semMatch[2] || "").trim();
      if (refYm && periodYm && refYm !== periodYm) return false;
      const allowedKeys = [meta.primaryBaseSemanticKey, meta.secondaryBaseSemanticKey]
        .filter(Boolean)
        .map((k) => `cash.${String(k).toLowerCase()}`);
      return allowedKeys.includes(refKey);
    }
    const cellMatch = /^\$?([A-Z]{1,3})\$?(\d+)$/i.exec(tok);
    if (cellMatch) {
      const refRow = Number(cellMatch[2]);
      const allowedRows = [meta.primaryBaseRow, meta.secondaryBaseRow].filter(Boolean).map(Number);
      if (!allowedRows.includes(refRow)) return false;
      if (expectedColLetter && cellMatch[1].toUpperCase() !== String(expectedColLetter).toUpperCase()) {
        return false;
      }
      return true;
    }
    return false;
  };
  const pinAtom = "(\\([^)]+\\)|@\\{cash\\.[^}]+\\}|\\$?[A-Z]{1,3}\\$?\\d+)";
  const m1 = new RegExp(`^=\\s*([+-]?\\d+(?:\\.\\d+)?)\\s*-\\s*${pinAtom}$`, "i").exec(s);
  if (m1) return matchesOwnBase_(m1[2]);
  const m2 = new RegExp(`^=\\s*-\\s*${pinAtom}\\s*([+-]\\s*\\d+(?:\\.\\d+)?)$`, "i").exec(s);
  if (m2) return matchesOwnBase_(m2[1]);
  const m3 = new RegExp(`^=\\s*-\\s*${pinAtom}$`, "i").exec(s);
  if (m3) return matchesOwnBase_(m3[1]);
  return false;
}

async function main() {
  const supabase = getSupabaseAdmin();
  if (!supabase) {
    throw new Error("Supabase admin client unavailable. Pass --env-file=.env.local.");
  }

  console.log(
    `[repair-misclassified-cash-pin-items] Mode: ${APPLY ? "APPLY (writes enabled)" : "DRY-RUN (read-only)"}`
  );

  try {
  const { data: items, error } = await fetchAllPagedRows((from, to) =>
    supabase
      .from("pulse_cash_adjustment_items")
      .select("id, client_id, client_name, target_row_key, period_ym, pipeline_scope, effect_mode, source_kind, amount, formula_expr, semantic_formula, is_active, metadata")
      .eq("effect_mode", "pin_total")
      .order("id", { ascending: true })
      .range(from, to)
  );
  if (error) throw new Error(`Failed loading pulse_cash_adjustment_items: ${error.message}`);

  const { data: baseAdjs, error: adjErr } = await fetchAllPagedRows((from, to) =>
    supabase
      .from("pulse_cash_adjustments")
      .select("id, client_id, sheet_row_num, sheet_col_idx, period_ym, formula, semantic_formula, numeric_value")
      .order("id", { ascending: true })
      .range(from, to)
  );
  if (adjErr) throw new Error(`Failed loading pulse_cash_adjustments: ${adjErr.message}`);

  const adjByKey = new Map();
  for (const a of baseAdjs || []) {
    const k = `${a.client_id}::${Number(a.sheet_row_num)}::${String(a.period_ym || "").trim()}`;
    adjByKey.set(k, a);
  }

  const flagged = [];
  for (const it of items || []) {
    const meta = resolveComposableCategoryMeta(it.target_row_key);
    if (!meta) continue;
    const adjRowNum = it.pipeline_scope === "incl_only" && meta.secondaryAdjRow ? meta.secondaryAdjRow : meta.primaryAdjRow;
    const baseAdj = adjByKey.get(`${it.client_id}::${adjRowNum}::${String(it.period_ym || "").trim()}`);
    // Pick formula source by precedence tier as a unit so recompiled baseAdj.semantic_formula
    // never masks original metadata.originalFormula.
    const hasMetaTier = Boolean(it.metadata?.originalFormula || it.metadata?.originalSemanticFormula);
    const hasItemTier = Boolean(it.formula_expr || it.semantic_formula);
    const origFormula = hasMetaTier
      ? String(it.metadata?.originalFormula || "").trim()
      : hasItemTier
        ? String(it.formula_expr || "").trim()
        : String(baseAdj?.formula || "").trim();
    const origSemFormula = hasMetaTier
      ? String(it.metadata?.originalSemanticFormula || "").trim()
      : hasItemTier
        ? String(it.semantic_formula || "").trim()
        : String(baseAdj?.semantic_formula || "").trim();
    const candidate = origSemFormula.startsWith("=") ? origSemFormula : origFormula;
    if (!candidate.startsWith("=")) continue;
    const rawColIdx = Number(baseAdj?.sheet_col_idx);
    const expectedColLetter =
      Number.isInteger(rawColIdx) && rawColIdx >= 1 && rawColIdx <= 36
        ? colIndexToLetter(rawColIdx + 1)
        : "";
    if (isOwnBasePinExpression(candidate, meta, String(it.period_ym || "").trim(), expectedColLetter)) continue;

    flagged.push({
      item: it,
      origFormula,
      origSemFormula,
      numericValue: baseAdj?.numeric_value != null ? Number(baseAdj.numeric_value) : Number(it.amount || 0),
    });
  }

  console.log(`Scanned ${(items || []).length} pin_total row(s); found ${flagged.length} misclassified row(s).`);
  for (const f of flagged) {
    console.log(
      `  - ${f.item.client_name || f.item.client_id} | id=${f.item.id} | ${f.item.target_row_key} @ ${f.item.period_ym} | formula="${f.origFormula}" | sem="${f.origSemFormula}" | source=${f.item.source_kind}`
    );
  }

  if (!APPLY) {
    console.log("Dry-run complete. Zero rows modified. Re-run with --apply only after explicit approval.");
    return;
  }

  const pairsByClient = new Map();
  for (const f of flagged) {
    const { error: updErr } = await supabase
      .from("pulse_cash_adjustment_items")
      .update({
        effect_mode: "formula",
        formula_expr: f.origFormula,
        semantic_formula: f.origSemFormula,
        amount: Number.isFinite(f.numericValue) ? f.numericValue : 0,
        updated_by: "repair_misclassified_pin_cli",
        updated_at: new Date().toISOString(),
      })
      .eq("client_id", f.item.client_id)
      .eq("id", f.item.id);
    if (updErr) throw new Error(`Failed updating ${f.item.id}: ${updErr.message}`);
    if (!pairsByClient.has(f.item.client_id)) {
      pairsByClient.set(f.item.client_id, { clientName: f.item.client_name || "", pairs: new Map() });
    }
    const pairKey = `${f.item.target_row_key}::${f.item.period_ym}`;
    pairsByClient.get(f.item.client_id).pairs.set(pairKey, {
      targetRowKey: f.item.target_row_key,
      periodYm: f.item.period_ym,
    });
    console.log(`  UPDATED id=${f.item.id} -> effect_mode='formula'`);
  }
  for (const [clientId, info] of pairsByClient.entries()) {
    await recompileClientCashCells({
      supabase,
      sbCtx: { clientId, clientName: info.clientName },
      pairs: Array.from(info.pairs.values()),
    });
    console.log(`  RECOMPILED ${info.pairs.size} cell(s) for client ${info.clientName || clientId}`);
  }
  console.log(`Applied repairs to ${flagged.length} row(s).`);
  } finally {
    if (redisClient?.isOpen) {
      await redisClient.quit().catch(() => {});
    }
  }
}

main().catch((err) => {
  console.error("[repair-misclassified-cash-pin-items] ERROR:", err?.message || err);
  process.exit(1);
});
