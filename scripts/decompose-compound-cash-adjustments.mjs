#!/usr/bin/env node
/**
 * ============================================================================
 * DECOMPOSE COMPOUND LEGACY CASH ADJUSTMENTS -> INDIVIDUAL NAMED ITEMS
 * (`scripts/decompose-compound-cash-adjustments.mjs`)
 * ============================================================================
 * Splits:
 *   1. Multi-term arithmetic `legacy_backfill` items (`=a+b-c`) into individual
 *      named `delta` items matched against per-line notes and a cross-month
 *      per-`(client, targetRowKey)` term dictionary.
 *   2. `[Auto Commission Cash: ±X]` items:
 *        - Pure commission items -> normalized `source_kind: 'commission_auto'`
 *        - Compound `delta + commission` -> base `delta` + `commission_auto`
 *        - Compound `pin_total + commission` formula -> `pin_total` +
 *          `commission_auto` `delta`.
 *
 * Safe CLI utility (`AGENTS.md` Rule 15):
 *   - Strictly defaults to `--dry-run` (zero DB writes).
 *   - Pass `--apply` explicitly to persist decomposed items & recompile cells.
 *   - Supports `--client=<name|uuid>` and `--include-archived`.
 *   - Enforces 0.00p `runPureRelationalCalculation` Cash parity across ALL rows
 *     and ALL horizon months before writing a single row per client.
 * ============================================================================
 */

import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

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
  const verbose = argv.includes("--verbose");
  const clientFlag = argv.find((a) => a.startsWith("--client="));
  const clientFilter = clientFlag ? clientFlag.slice("--client=".length).trim() : "";
  return { apply, dryRun: !apply, includeArchived, verbose, clientFilter };
}

async function main() {
  loadEnvLocal();
  const { apply, includeArchived, verbose, clientFilter } = parseArgs(process.argv.slice(2));

  const { getSupabaseAdmin, fetchAllPagedRows } = await import("../services/supabaseClient.js");
  const { redisClient } = await import("../services/redisClient.js");
  const { checkCashAdjustmentsSchemaStatus } = await import(
    "../services/cashAdjustmentsSchemaStatus.js"
  );
  const {
    CASH_COMPOSABLE_CATEGORIES,
    resolveComposableCategoryMeta,
    compileCategoryMonthProjection,
  } = await import("../services/cashAdjustmentsCompiler.js");
  const {
    buildClientCategoryTermDictionary,
    decomposeMultiTermArithmeticItem,
    decomposeAutoCommissionItem,
  } = await import("../services/cashAdjustmentsDecomposer.js");
  const { recompileClientCashCells } = await import("../services/cashAdjustmentsService.js");
  const { loadPureRelationalInputs, runPureRelationalCalculation } = await import(
    "../services/calcEngine/pureRelationalCalcEngine.js"
  );
  const { computeDualFyCalendars, computeFyCalendar, loadTenantKeyInfo } = await import(
    "../services/tenantKeyInfoService.js"
  );
  const { invalidatePmaClientCache } = await import("../services/cacheService.js");

  const supabase = getSupabaseAdmin();
  const schema = await checkCashAdjustmentsSchemaStatus(supabase, { forceRefresh: true });
  if (!schema.schemaReady) {
    console.error("ABORT: Migration 0056 has not been applied yet.");
    process.exit(1);
  }
  if (apply && !schema.itemsMetadataReady) {
    console.error("ABORT: Migration 0057 (metadata & commission_auto) is required before --apply.");
    process.exit(1);
  }

  const adjRowNums = CASH_COMPOSABLE_CATEGORIES.flatMap((c) => [c.primaryAdjRow, c.secondaryAdjRow]);
  let clientsQuery = supabase
    .from("clients")
    .select("id, client_name, client_sheet_id, master_sheet_id, status")
    .order("client_name", { ascending: true });
  if (!includeArchived) {
    clientsQuery = clientsQuery.eq("status", "live");
  }
  const { data: clients, error: cErr } = await clientsQuery;
  if (cErr) throw new Error(`Failed loading clients: ${cErr.message}`);

  const targets = (clients || []).filter((c) => {
    if (!clientFilter) return true;
    return (
      String(c.id).toLowerCase() === clientFilter.toLowerCase() ||
      String(c.client_name || "").toLowerCase().includes(clientFilter.toLowerCase())
    );
  });

  console.log(
    `Mode: ${apply ? "APPLY (WRITING TO SUPABASE)" : "DRY-RUN (READ-ONLY)"} | Clients: ${targets.length} | 0057 ready: ${schema.itemsMetadataReady}`
  );

  let totalMultiTermSplit = 0;
  let totalMultiTermNewItems = 0;
  let totalCommPureNormalized = 0;
  let totalCommCompoundSplit = 0;
  let totalParityDiffs = 0;

  const itemSelectCols = schema.itemsMetadataReady
    ? "id, client_id, client_name, schedule_id, target_row_key, period_ym, pipeline_scope, effect_mode, source_kind, leg_role, amount, formula_expr, semantic_formula, title, client_note, internal_note, is_active, sort_order, metadata"
    : "id, client_id, client_name, schedule_id, target_row_key, period_ym, pipeline_scope, effect_mode, source_kind, leg_role, amount, formula_expr, semantic_formula, title, client_note, internal_note, is_active, sort_order";

  for (const client of targets) {
    const [itemsRes, rawAdjsRes] = await Promise.all([
      fetchAllPagedRows(() =>
        supabase
          .from("pulse_cash_adjustment_items")
          .select(itemSelectCols)
          .eq("client_id", client.id)
          .order("id", { ascending: true })
      ),
      fetchAllPagedRows(() =>
        supabase
          .from("pulse_cash_adjustments")
          .select(
            "id, client_id, client_name, sheet_row_num, sheet_col_idx, period_ym, line_key, numeric_value, raw_value, formula, semantic_formula, cell_note, managed_by_tax_bills"
          )
          .eq("client_id", client.id)
          .in("sheet_row_num", adjRowNums)
          .order("id", { ascending: true })
      ),
    ]);

    if (itemsRes?.error) throw new Error(`Failed loading pulse_cash_adjustment_items for ${client.client_name}: ${itemsRes.error.message || itemsRes.error}`);
    if (rawAdjsRes?.error) throw new Error(`Failed loading pulse_cash_adjustments for ${client.client_name}: ${rawAdjsRes.error.message || rawAdjsRes.error}`);

    const items = itemsRes?.data || [];
    const rawAdjs = (rawAdjsRes?.data || []).filter((r) => r && r.managed_by_tax_bills !== true);
    if (items.length === 0) continue;

    const rawByRowYm = new Map();
    for (const r of rawAdjs) {
      rawByRowYm.set(`${Number(r.sheet_row_num)}::${String(r.period_ym || "").trim()}`, r);
    }

    // Build cross-month term dictionary for this client
    const dictEntries = [];
    for (const it of items) {
      const meta = resolveComposableCategoryMeta(it.target_row_key);
      if (!meta) continue;
      const rn = it.pipeline_scope === "incl_only" ? meta.secondaryAdjRow : meta.primaryAdjRow;
      const raw = rawByRowYm.get(`${rn}::${it.period_ym}`);
      dictEntries.push({
        targetRowKey: it.target_row_key,
        rawFormula: raw?.formula || it.formula_expr || "",
        noteText: raw?.cell_note || it.client_note || "",
      });
    }
    const termDictionary = buildClientCategoryTermDictionary(dictEntries);

    // Count items per `(target_row_key, period_ym)` so already-split slots are skipped safely
    const slotCountMap = new Map();
    for (const it of items) {
      const slot = `${it.target_row_key}::${it.period_ym}::${it.pipeline_scope}`;
      slotCountMap.set(slot, (slotCountMap.get(slot) || 0) + 1);
    }

    const inPlaceUpdates = [];
    const replacements = []; // { oldId, newItems, kind, pair }
    const affectedPairMap = new Map();
    const recordPair = (targetRowKey, periodYm) => {
      affectedPairMap.set(`${targetRowKey}::${periodYm}`, { targetRowKey, periodYm });
    };

    let cMultiSplit = 0;
    let cMultiNew = 0;
    let cCommPure = 0;
    let cCommCompound = 0;

    for (const it of items) {
      const meta = resolveComposableCategoryMeta(it.target_row_key);
      if (!meta) continue;
      const slot = `${it.target_row_key}::${it.period_ym}::${it.pipeline_scope}`;
      const isSingleItemSlot = (slotCountMap.get(slot) || 0) === 1;
      const rn = it.pipeline_scope === "incl_only" ? meta.secondaryAdjRow : meta.primaryAdjRow;
      const raw = rawByRowYm.get(`${rn}::${it.period_ym}`);
      const rawFormula = String(raw?.formula || it.formula_expr || "").trim();
      const rawSemFormula = String(raw?.semantic_formula || it.semantic_formula || "").trim();
      const noteText = String(it.client_note || raw?.cell_note || "");

      // 1) Check Auto Commission Cash marker first
      const commPlan = decomposeAutoCommissionItem({
        item: it,
        rawFormula,
        rawSemFormula,
        noteText,
        categoryMeta: meta,
      });
      if (commPlan?.action === "update_in_place") {
        inPlaceUpdates.push({ id: it.id, patch: commPlan.patch });
        recordPair(it.target_row_key, it.period_ym);
        cCommPure++;
        continue;
      }
      if (commPlan?.action === "replace") {
        replacements.push({
          oldId: it.id,
          newItems: commPlan.items,
          kind: "comm_compound",
          pair: { targetRowKey: it.target_row_key, periodYm: it.period_ym },
        });
        recordPair(it.target_row_key, it.period_ym);
        cCommCompound++;
        if (verbose) {
          console.log(
            `    [COMM] ${client.client_name} | ${it.target_row_key} | ${it.period_ym}: ${rawFormula || it.amount} -> ${commPlan.items.map((x) => `${x.effect_mode}:${x.amount}(${x.title})`).join(" + ")}`
          );
        }
        continue;
      }

      // 2) Check multi-term arithmetic formula (only on unsplit single-item slots)
      if (!isSingleItemSlot) continue;
      const arithItems = decomposeMultiTermArithmeticItem({
        item: it,
        rawFormula,
        noteText,
        termDictionary,
        categoryMeta: meta,
      });
      if (arithItems && arithItems.length >= 1) {
        replacements.push({
          oldId: it.id,
          newItems: arithItems,
          kind: "multi_term",
          pair: { targetRowKey: it.target_row_key, periodYm: it.period_ym },
        });
        recordPair(it.target_row_key, it.period_ym);
        cMultiSplit++;
        cMultiNew += arithItems.length;
        if (verbose) {
          console.log(
            `    [SPLIT] ${client.client_name} | ${it.target_row_key} | ${it.period_ym}: ${rawFormula} -> ${arithItems.map((x) => `${x.amount}(${x.title})`).join(" + ")}`
          );
        }
      }
    }

    if (inPlaceUpdates.length === 0 && replacements.length === 0) {
      continue;
    }

    // Build simulated post-decomposition items list for 0.00p Cash parity gate
    const replacedOldIds = new Set(replacements.map((r) => r.oldId));
    const updateById = new Map(inPlaceUpdates.map((u) => [u.id, u.patch]));
    const simItems = [];
    for (const it of items) {
      if (replacedOldIds.has(it.id)) continue;
      const patch = updateById.get(it.id);
      simItems.push(patch ? { ...it, ...patch } : it);
    }
    for (const r of replacements) {
      for (const ni of r.newItems) simItems.push(ni);
    }

    // Verify 0.00p Cash parity across all Cash rows and horizon months
    let clientDiffs = 0;
    const baseInputs = await loadPureRelationalInputs(supabase, client.id);
    const baseRes = runPureRelationalCalculation(baseInputs);
    const tki = await loadTenantKeyInfo(client.id, { supabase }).catch(() => null);
    let dualCal = null;
    if (tki?.fy_start_date) {
      try {
        dualCal = computeDualFyCalendars(tki);
      } catch {
        dualCal = null;
      }
    }
    const fyCalendar =
      dualCal?.pulseFyCalendar ||
      (tki?.fy_start_date
        ? computeFyCalendar(tki.fy_start_date, { fyCount: Math.max(3, Number(tki?.fy_count) || 3) })
        : null);
    const bridgeFyCalendar = dualCal?.bridgeFyCalendar || fyCalendar;
    const bridgeYmToColIdx = new Map();
    const bMonths = Array.isArray(bridgeFyCalendar?.months) ? bridgeFyCalendar.months : [];
    for (let i = 0; i < Math.min(36, bMonths.length); i++) {
      if (bMonths[i]?.ym) bridgeYmToColIdx.set(bMonths[i].ym, i + 1);
    }
    const pulseYmToColIdx = new Map();
    const pMonths = Array.isArray(fyCalendar?.months) ? fyCalendar.months : [];
    for (let i = 0; i < Math.min(240, pMonths.length); i++) {
      if (pMonths[i]?.ym) pulseYmToColIdx.set(pMonths[i].ym, i + 1);
    }

    const simByPair = new Map();
    for (const si of simItems) {
      const k = `${si.target_row_key}::${si.period_ym}`;
      if (!simByPair.has(k)) simByPair.set(k, []);
      simByPair.get(k).push(si);
    }

    const nextAdjs = (baseInputs.cashAdjustments || []).map((a) => ({ ...a }));
    for (const { targetRowKey, periodYm } of affectedPairMap.values()) {
      const k = `${targetRowKey}::${periodYm}`;
      const comp = compileCategoryMonthProjection({
        targetRowKey,
        periodYm,
        activeItems: simByPair.get(k) || [],
        bridgeColIdx: bridgeYmToColIdx.get(periodYm) ?? null,
        pulseColIdx: pulseYmToColIdx.get(periodYm) ?? null,
      });
      const replaceRow = (rn, proj) => {
        const idx = nextAdjs.findIndex(
          (a) => Number(a.sheet_row_num) === rn && String(a.period_ym || "").trim() === periodYm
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
      if (comp.hasScopedSplit) {
        replaceRow(comp.meta.secondaryAdjRow, comp.secondary);
      }
    }

    const testRes = runPureRelationalCalculation({
      ...baseInputs,
      cashAdjustments: nextAdjs,
    });
    const baseCash = baseRes?.cashResult?.rows || {};
    const testCash = testRes?.cashResult?.rows || {};
    const firstDiffSamples = [];
    for (const rKey of Object.keys(baseCash)) {
      const bArr = baseCash[rKey] || [];
      const tArr = testCash[rKey] || [];
      for (let i = 0; i < Math.min(bArr.length, tArr.length); i++) {
        const bv = typeof bArr[i] === "number" ? bArr[i] : 0;
        const tv = typeof tArr[i] === "number" ? tArr[i] : 0;
        if (Math.abs(bv - tv) > 1e-6) {
          clientDiffs++;
          if (firstDiffSamples.length < 3) {
            firstDiffSamples.push(`${rKey}[m${i}]: ${bv.toFixed(2)} vs ${tv.toFixed(2)}`);
          }
        }
      }
    }

    totalMultiTermSplit += cMultiSplit;
    totalMultiTermNewItems += cMultiNew;
    totalCommPureNormalized += cCommPure;
    totalCommCompoundSplit += cCommCompound;
    totalParityDiffs += clientDiffs;

    console.log(
      `  [${apply ? "APPLY" : "PLAN"}] ${client.client_name}: multiTerm=${cMultiSplit} (->${cMultiNew} items) | commPure=${cCommPure} | commCompound=${cCommCompound} | parityDiffs=${clientDiffs}${firstDiffSamples.length ? ` (${firstDiffSamples.join(", ")})` : ""}`
    );

    if (apply && clientDiffs === 0) {
      // 1) Pure commission updates in place (stable UUIDs)
      for (const u of inPlaceUpdates) {
        const { error: uErr } = await supabase
          .from("pulse_cash_adjustment_items")
          .update(u.patch)
          .eq("client_id", client.id)
          .eq("id", u.id);
        if (uErr) throw new Error(`Failed updating commission item ${u.id}: ${uErr.message}`);
      }

      // 2) Replacements: insert new items first, then delete superseded single item
      const allNewRows = replacements.flatMap((r) => r.newItems);
      if (allNewRows.length > 0) {
        for (let i = 0; i < allNewRows.length; i += 200) {
          const { error: iErr } = await supabase
            .from("pulse_cash_adjustment_items")
            .insert(allNewRows.slice(i, i + 200));
          if (iErr) {
            throw new Error(`Failed inserting decomposed items for ${client.client_name}: ${iErr.message}`);
          }
        }
      }
      const oldIds = replacements.map((r) => r.oldId);
      for (let i = 0; i < oldIds.length; i += 200) {
        const { error: dErr } = await supabase
          .from("pulse_cash_adjustment_items")
          .delete()
          .eq("client_id", client.id)
          .in("id", oldIds.slice(i, i + 200));
        if (dErr) {
          throw new Error(`Failed deleting superseded legacy items for ${client.client_name}: ${dErr.message}`);
        }
      }

      // 3) Recompile affected `pulse_cash_adjustments` cells (maintains L10 compiler equivalence)
      const affectedPairs = [...affectedPairMap.values()];
      await recompileClientCashCells({
        supabase,
        sbCtx: { clientId: client.id, clientName: client.client_name },
        pairs: affectedPairs,
        commitEngine: false,
      });

      // 4) Invalidate client caches
      try {
        await invalidatePmaClientCache(
          client.client_sheet_id || client.id,
          client.master_sheet_id || null,
          ["cash", "views", "all"]
        );
        if (client.client_sheet_id && redisClient?.isOpen) {
          await redisClient.del(`pulse:portal:cash:${client.client_sheet_id}`).catch(() => {});
        }
      } catch {
        // Non-fatal cache invalidation error
      }
    } else if (apply && clientDiffs > 0) {
      console.warn(`  [HOLD] ${client.client_name}: skipped write due to ${clientDiffs} parity diff(s).`);
    }
  }

  console.log(
    `Done. multiTermCellsSplit=${totalMultiTermSplit} (newItems=${totalMultiTermNewItems}) | commPureNormalized=${totalCommPureNormalized} | commCompoundSplit=${totalCommCompoundSplit} | Total parity diffs: ${totalParityDiffs}`
  );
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
