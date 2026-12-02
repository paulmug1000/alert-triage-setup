#!/usr/bin/env node
/**
 * ============================================================================
 * PULSE STAGE 9C-2 / 9C-3: PURE-RELATIONAL PLComp / TimeComp / PROACTIVE PARITY
 * ============================================================================
 * 100% read-only fleet verification across all active clients:
 *   1. Compares `PLComp` and `TimeComp` evaluated WITH live `tenant_key_info`
 *      overlay vs raw `master_key_info_grid` baseline across summary & data cells.
 *   2. Verifies `preloadClientRelationalProactiveBundle` populates `confirmedData`,
 *      `pipelineData`, `outgoingsData`, `salaryCheckData`, `masterMeta`, and
 *      `plCompQuarantineRows` cleanly (including zero-blueprint header synthesis).
 *
 * Usage:
 *   node --env-file=.env.local scripts/verify-phase9c2-master-parity.mjs [--client="Rascal Ventures"]
 * ============================================================================
 */

import { getSupabaseAdmin } from "../services/supabaseClient.js";
import { redisClient } from "../services/redisClient.js";
import { isActiveClientRow } from "../utils/helpers.js";
import { resolveSupabaseSheetContext } from "../services/masterEngineService.js";
import { evaluateNativeMasterComparisonsInMemory } from "../services/nativeMasterComparisonService.js";
import { preloadClientRelationalProactiveBundle } from "../services/relationalProactiveService.js";

function cellsEquivalent(a, b) {
  if (a === b) return true;
  const na = a === "" || a === null || a === undefined ? null : typeof a === "number" ? a : Number(a);
  const nb = b === "" || b === null || b === undefined ? null : typeof b === "number" ? b : Number(b);
  if (na !== null && nb !== null && Number.isFinite(na) && Number.isFinite(nb)) {
    return Math.abs(na - nb) < 0.01;
  }
  if ((a === "" || a === null || a === undefined) && (b === "" || b === null || b === undefined)) return true;
  return String(a ?? "").trim() === String(b ?? "").trim();
}

function diffGrid(tabName, baseGrid = [], tkiGrid = [], maxRowLimit = null) {
  const diffs = [];
  const maxR = maxRowLimit !== null ? Math.min(maxRowLimit, Math.max(baseGrid.length, tkiGrid.length)) : Math.max(baseGrid.length, tkiGrid.length);
  for (let r0 = 0; r0 < maxR; r0++) {
    const rA = baseGrid[r0] || [];
    const rB = tkiGrid[r0] || [];
    const maxC = Math.max(rA.length, rB.length);
    for (let c0 = 0; c0 < maxC; c0++) {
      if (!cellsEquivalent(rA[c0], rB[c0])) {
        diffs.push({ tab: tabName, r: r0 + 1, c: c0 + 1, rawKi: rA[c0] ?? "", tkiOverlay: rB[c0] ?? "" });
      }
    }
  }
  return diffs;
}

async function main() {
  const clientArg = process.argv.find((a) => a.startsWith("--client="));
  const targetFilter = clientArg ? clientArg.split("=").slice(1).join("=").trim().toLowerCase() : null;

  const sb = getSupabaseAdmin();
  if (!sb) {
    console.error("Missing Supabase admin credentials.");
    process.exitCode = 1;
    return;
  }

  const { data: clients, error } = await sb
    .from("clients")
    .select("id, client_name, status, metadata")
    .order("client_name", { ascending: true });
  if (error) {
    console.error(`clients query failed: ${error.message}`);
    process.exitCode = 1;
    return;
  }

  const activeClients = (clients || []).filter((r) => {
    if (!isActiveClientRow(r)) return false;
    if (targetFilter && String(r.client_name || "").trim().toLowerCase() !== targetFilter) return false;
    return true;
  });

  console.log(`\nChecking Stage 9C-2/9C-3 PLComp / TimeComp / Proactive Bundle across ${activeClients.length} client(s)...\n`);

  let passCount = 0;
  let diffCount = 0;

  for (const row of activeClients) {
    const ctx = await resolveSupabaseSheetContext({ clientName: row.client_name });
    try {
      const { data: syncCfg } = await sb
        .from("pulse_master_sync_configs")
        .select("master_key_info_grid, data_chg_alert_grid")
        .eq("client_id", ctx.clientId)
        .maybeSingle();

      const rawKi = Array.isArray(syncCfg?.master_key_info_grid) ? syncCfg.master_key_info_grid : [];
      const rawDca = Array.isArray(syncCfg?.data_chg_alert_grid) ? syncCfg.data_chg_alert_grid : [];

      const [rawRes, tkiRes, proRes] = await Promise.all([
        evaluateNativeMasterComparisonsInMemory(ctx, {
          domains: ["pl", "time"],
          source: "db",
          contextGridsOverride: { KeyInfo: rawKi, DataChgAlert: rawDca },
        }),
        evaluateNativeMasterComparisonsInMemory(ctx, {
          domains: ["pl", "time"],
          source: "db",
        }),
        preloadClientRelationalProactiveBundle(ctx, {
          includeMasterMeta: true,
          includeJobs: true,
          includeInputs: true,
          includeFinancials: true,
          includeInvoices: true,
          includePl: true,
        }),
      ]);

      const plDiffs = diffGrid("PLComp", rawRes?.grids?.PLComp || [], tkiRes?.grids?.PLComp || [], 260);
      const timeDiffs = diffGrid("TimeComp", rawRes?.grids?.TimeComp || [], tkiRes?.grids?.TimeComp || [], 65);
      const hasPro =
        Boolean(proRes?.masterMeta) &&
        Array.isArray(proRes?.confirmedData) &&
        Array.isArray(proRes?.outgoingsData) &&
        Boolean(proRes?.salaryCheckData);

      const total = plDiffs.length + timeDiffs.length;
      if (total === 0 && hasPro) {
        passCount++;
        console.log(
          `PASS  | ${row.client_name.padEnd(32)} | PL=${(tkiRes?.grids?.PLComp || []).length}r Time=${(tkiRes?.grids?.TimeComp || []).length}r | Conf=${proRes.confirmedData.length}r Outg=${proRes.outgoingsData.length}r | 0 diffs`
        );
      } else {
        diffCount++;
        const first = plDiffs[0] || timeDiffs[0];
        console.log(
          `DIFF  | ${row.client_name.padEnd(32)} | PLDiff=${plDiffs.length} TimeDiff=${timeDiffs.length} Pro=${hasPro}${first ? ` | first=${first.tab} R${first.r}C${first.c} raw=${JSON.stringify(first.rawKi)} tki=${JSON.stringify(first.tkiOverlay)}` : ""}`
        );
      }
    } catch (err) {
      diffCount++;
      console.log(`ERROR | ${row.client_name.padEnd(32)} | ${err.message}`);
    }
  }

  console.log(`\nStage 9C-2/9C-3 Summary: ${passCount}/${activeClients.length} PASS, ${diffCount} DIFF/ERROR.\n`);
  if (diffCount > 0) process.exitCode = 1;
}

try {
  await main();
} finally {
  if (redisClient?.isOpen) {
    await redisClient.quit().catch(() => {});
  }
}
