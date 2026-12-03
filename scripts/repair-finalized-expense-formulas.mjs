/**
 * ============================================================================
 * REPAIR STALE FORECAST FORMULAS ON FINALIZED P&L EXPENSE CELLS
 * ============================================================================
 * Finds expense rows (126-224) in `pulse_outgoing_items` where a finalized
 * month (`bank_recon_periods` CR2=true) still carries a stale user forecast
 * formula (`custom_formulas` / `field_formulas`) whose evaluated arithmetic
 * value diverges (> £0.01) from the finalized P&L actual stored in
 * `monthly_amounts` / `monthly_ym_amounts`.
 *
 * Clears ONLY the mismatched finalized-month formula keys (preserving all
 * future/other-month formulas and stored P&L actuals) and runs
 * `commitDirectRelationalProjectionToEngine_(ctx, ["Outgoings"])` + cache
 * invalidation.
 *
 * Defaults to `--dry-run` (zero DB writes). Pass `--apply` to execute.
 *
 * Usage:
 *   node scripts/repair-finalized-expense-formulas.mjs
 *   node scripts/repair-finalized-expense-formulas.mjs --apply
 *   node scripts/repair-finalized-expense-formulas.mjs --clients "Get Better,Eleven" --apply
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

function parseCliArgs(argv) {
  let clients = ["Get Better", "Eleven"];
  let apply = false;
  for (let i = 2; i < argv.length; i++) {
    const a = argv[i];
    if (a === "--apply") apply = true;
    else if (a === "--dry-run") apply = false;
    else if (a === "--clients" && i + 1 < argv.length) {
      clients = String(argv[++i] || "")
        .split(",")
        .map((s) => s.trim())
        .filter(Boolean);
    } else if (a.startsWith("--clients=")) {
      clients = String(a.slice("--clients=".length) || "")
        .split(",")
        .map((s) => s.trim())
        .filter(Boolean);
    }
  }
  return { clients, apply };
}

loadEnvLocalIfNeeded();

const { getSupabaseAdmin } = await import("../services/supabaseClient.js");
const { evalSafeArithmeticFormula_ } = await import("../services/calcEngine/outgoingsCalc.js");
const { parseHeaderDate_ } = await import("../services/nativeOutgoingsSyncService.js");
const { resolveSupabaseSheetContext } = await import("../services/masterEngineService.js");
const { commitDirectRelationalProjectionToEngine_ } = await import("../services/masterEngineRecomputeService.js");
const { invalidateClientNativeCalcCache } = await import("../services/nativeClientCalcService.js");
const { invalidatePmaClientCache } = await import("../services/cacheService.js");
const { redisClient } = await import("../services/redisClient.js");

const { clients: targetClients, apply } = parseCliArgs(process.argv);
const sb = getSupabaseAdmin();
if (!sb) {
  console.error("Supabase admin client not configured.");
  process.exit(1);
}

const MONTHLY_COLS = [
  6, 7, 8, 9, 10, 11, 12, 13, 14, 15, 16, 17,
  21, 22, 23, 24, 25, 26, 27, 28, 29, 30, 31, 32,
  36, 37, 38, 39, 40, 41, 42, 43, 44, 45, 46, 47,
];

function buildHeaderLookup(headerRowObj = {}) {
  const ymToCol = new Map();
  const colToYm = new Map();
  for (const colIdx of MONTHLY_COLS) {
    const raw = headerRowObj?.[String(colIdx)];
    const d = parseHeaderDate_(raw);
    if (!d) continue;
    const ym = `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, "0")}`;
    ymToCol.set(ym, colIdx);
    colToYm.set(colIdx, ym);
  }
  return { ymToCol, colToYm };
}

function summarizeExpenseTotalsForCol(allItems, colStr, ym) {
  let delSum = 0;
  let nonDelSum = 0;
  for (const it of allItems || []) {
    if (it.section !== "expense" && it.section !== "system") continue;
    const raw = it.monthly_ym_amounts?.[ym] ?? it.monthly_amounts?.[colStr];
    const v = Number(raw || 0) || 0;
    const d = Number(it.delivery_pct || 0) || 0;
    delSum += v * d;
    nonDelSum += v * (1 - d);
  }
  return {
    delSum: Math.round(delSum * 100) / 100,
    nonDelSum: Math.round(nonDelSum * 100) / 100,
  };
}

let totalMismatches = 0;
let totalRepaired = 0;

try {
  console.log(`Mode: ${apply ? "APPLY (live writes enabled)" : "DRY-RUN (read-only)"}`);
  console.log(`Target clients: ${targetClients.join(", ")}\n`);

  for (const clientName of targetClients) {
    const { data: cl, error: clErr } = await sb
      .from("clients")
      .select("id, client_name, client_sheet_id, master_sheet_id, phase9_calc_mode")
      .eq("client_name", clientName)
      .limit(1)
      .maybeSingle();

    if (clErr || !cl) {
      console.error(`Skipping "${clientName}": ${clErr?.message || "client not found"}`);
      continue;
    }

    const [{ data: reconRows, error: recErr }, { data: nbRow, error: nbErr }, { data: outItems, error: outErr }] =
      await Promise.all([
        sb
          .from("bank_recon_periods")
          .select("month_key, is_complete, raw_cr2")
          .eq("client_id", cl.id)
          .limit(500),
        sb
          .from("pulse_nb_to_find")
          .select("outgoings_rollups")
          .eq("client_id", cl.id)
          .maybeSingle(),
        sb
          .from("pulse_outgoing_items")
          .select("id, sheet_row_num, section, name, delivery_pct, monthly_amounts, monthly_ym_amounts, custom_formulas, field_formulas")
          .eq("client_id", cl.id)
          .in("section", ["expense", "system"])
          .limit(500),
      ]);

    if (recErr) throw new Error(`bank_recon_periods error for ${clientName}: ${recErr.message}`);
    if (nbErr) throw new Error(`pulse_nb_to_find error for ${clientName}: ${nbErr.message}`);
    if (outErr) throw new Error(`pulse_outgoing_items error for ${clientName}: ${outErr.message}`);

    const finalizedYmSet = new Set();
    for (const rp of reconRows || []) {
      const rawCr2 = rp.raw_cr2 && typeof rp.raw_cr2 === "object" ? rp.raw_cr2.value : rp.raw_cr2;
      const isRec = Boolean(
        rp.is_complete === true ||
          rawCr2 === true ||
          String(rawCr2 || "").trim().toUpperCase() === "TRUE"
      );
      if (!isRec) continue;
      const mk = String(rp.month_key || "").trim();
      if (!/^\d{4}$/.test(mk)) continue;
      const yy = parseInt(mk.slice(0, 2), 10);
      const mm = mk.slice(2, 4);
      finalizedYmSet.add(`${yy < 50 ? 2000 + yy : 1900 + yy}-${mm}`);
    }

    const { ymToCol } = buildHeaderLookup(nbRow?.outgoings_rollups?.rows?.["0"] || {});
    const patches = [];
    const affectedMonths = new Map();

    for (const it of outItems || []) {
      const rowNum = Number(it.sheet_row_num);
      if (it.section !== "expense" || rowNum < 126 || rowNum > 224) continue;
      const cf = it.custom_formulas && typeof it.custom_formulas === "object" ? { ...it.custom_formulas } : {};
      const ff = it.field_formulas && typeof it.field_formulas === "object" ? { ...it.field_formulas } : {};
      const ma = it.monthly_amounts || {};
      const ymMap = it.monthly_ym_amounts || {};

      const clearedCols = [];
      for (const ym of finalizedYmSet) {
        const colIdx = ymToCol.get(ym);
        const colStr = colIdx !== undefined ? String(colIdx) : null;
        const fYmKey = `ym:${ym}`;
        const fYm = ff[fYmKey];
        const fCol = colStr ? cf[colStr] : undefined;
        const formulaStr =
          typeof fYm === "string" && fYm.startsWith("=")
            ? fYm
            : typeof fCol === "string" && fCol.startsWith("=")
              ? fCol
              : null;
        if (!formulaStr) continue;

        const evalVal = evalSafeArithmeticFormula_(formulaStr);
        const rawStored = ymMap[ym] ?? (colStr ? ma[colStr] : undefined);
        const storedNum = Number(rawStored);
        if (evalVal === null || !Number.isFinite(storedNum)) continue;
        if (Math.abs(evalVal - storedNum) <= 0.01) continue;

        totalMismatches++;
        clearedCols.push({ ym, colStr, formulaStr, evalVal, storedNum });
        if (colStr && Object.prototype.hasOwnProperty.call(cf, colStr)) {
          delete cf[colStr];
        }
        if (Object.prototype.hasOwnProperty.call(ff, fYmKey)) {
          delete ff[fYmKey];
        }
        if (colStr) affectedMonths.set(ym, colStr);
      }

      if (clearedCols.length > 0) {
        patches.push({
          id: it.id,
          sheetRow: rowNum,
          name: it.name,
          clearedCols,
          nextCustomFormulas: cf,
          nextFieldFormulas: ff,
        });
      }
    }

    console.log(`=== ${cl.client_name} (${cl.phase9_calc_mode}) ===`);
    if (patches.length === 0) {
      console.log("  No finalized expense formula/scalar mismatches found.\n");
      continue;
    }

    for (const p of patches) {
      for (const c of p.clearedCols) {
        console.log(
          `  [${apply ? "REPAIR" : "WOULD REPAIR"}] row=${p.sheetRow} (${p.name}) ${c.ym} (col ${c.colStr}): ` +
            `clear stale formula ${JSON.stringify(c.formulaStr)} (eval=${c.evalVal}) -> keep P&L actual ${c.storedNum}`
        );
      }
    }

    if (apply) {
      for (const p of patches) {
        const { error: upErr } = await sb
          .from("pulse_outgoing_items")
          .update({
            custom_formulas: p.nextCustomFormulas,
            field_formulas: p.nextFieldFormulas,
          })
          .eq("id", p.id)
          .eq("client_id", cl.id);
        if (upErr) throw new Error(`Failed updating row ${p.sheetRow} for ${cl.client_name}: ${upErr.message}`);
        totalRepaired += p.clearedCols.length;
      }

      const ctx = await resolveSupabaseSheetContext({
        clientName: cl.client_name,
        spreadsheetId: cl.client_sheet_id,
      });
      await commitDirectRelationalProjectionToEngine_(ctx, ["Outgoings"], {
        skipPrimaryRelationalInputsSync: true,
      });
      invalidateClientNativeCalcCache(ctx.clientName);
      await invalidatePmaClientCache(cl.client_sheet_id, cl.master_sheet_id);

      const [{ data: afterStmts }, { data: afterNb }, { data: afterItems }] = await Promise.all([
        sb
          .from("pulse_financial_statements")
          .select("statement_type, row_index, raw_row")
          .eq("client_id", cl.id)
          .in("statement_type", ["dashboard", "performance"])
          .in("row_index", [13, 24, 30, 41])
          .limit(20),
        sb
          .from("pulse_nb_to_find")
          .select("outgoings_rollups")
          .eq("client_id", cl.id)
          .maybeSingle(),
        sb
          .from("pulse_outgoing_items")
          .select("sheet_row_num, section, delivery_pct, monthly_amounts, monthly_ym_amounts")
          .eq("client_id", cl.id)
          .in("section", ["expense", "system"])
          .limit(500),
      ]);

      for (const [ym, colStr] of affectedMonths.entries()) {
        const sums = summarizeExpenseTotalsForCol(afterItems, colStr, ym);
        const stmtVal = (stType, rIdx) => {
          const hit = (afterStmts || []).find(
            (r) => String(r.statement_type).toLowerCase() === stType && Number(r.row_index) === rIdx
          );
          return Number(hit?.raw_row?.[Number(colStr)] ?? NaN);
        };
        const dashDel = stmtVal("dashboard", 13);
        const dashNonDel = stmtVal("dashboard", 24);
        const perfDel = stmtVal("performance", 30);
        const perfNonDel = stmtVal("performance", 41);
        const outgDel = Number(afterNb?.outgoings_rollups?.rows?.["226"]?.[colStr] ?? NaN);
        const outgNonDel = Number(afterNb?.outgoings_rollups?.rows?.["227"]?.[colStr] ?? NaN);
        console.log(`  [POST-RECOMPUTE ${ym} col=${colStr}]`);
        console.log(
          `    Delivery expenses:     sum=${sums.delSum} | Outgoings!227=${outgDel} | Perf!30=${perfDel} | Dash!13=${dashDel} | drift=${(perfDel - sums.delSum).toFixed(2)}`
        );
        console.log(
          `    Non-delivery expenses: sum=${sums.nonDelSum} | Outgoings!228=${outgNonDel} | Perf!41=${perfNonDel} | Dash!24=${dashNonDel} | drift=${(perfNonDel - sums.nonDelSum).toFixed(2)}`
        );
      }
    }
    console.log("");
  }

  console.log(`Summary: mismatchesFound=${totalMismatches}, cellsRepaired=${totalRepaired}`);
} finally {
  await redisClient.quit().catch(() => {});
}
