/**
 * ============================================================================
 * BACKFILL: RETAINER AUTOMATIC PLACEHOLDER INVOICE REFS
 * ============================================================================
 * Upgrades unedited Confirmed fixed-schedule retainer Slot 1 placeholder
 * invoices (currently `invoice_ref === ""`) to canonical `PLACE-INV-Mon-YY-####`
 * (or `PLACE-INV-QTR-Mon-YY-####` for quarterly retainers).
 *
 * Strictly preserves any placeholder whose amount differs from the expected
 * scheduled period fee (keeps those as manual `invoice_ref === ""`), and leaves
 * Slot 2/3 blank-ref placeholders untouched.
 *
 * Defaults to `--dry-run`. Pass `--apply` to persist changes, recompute `inv`
 * discrepancies, sync the bidirectional Google Sheet Bridge (`Confirmed`), and
 * invalidate client caches.
 *
 * Usage:
 *   node --env-file=.env.local scripts/backfill-retainer-auto-placeholder-refs.mjs
 *   node --env-file=.env.local scripts/backfill-retainer-auto-placeholder-refs.mjs --client "APPTEST" --apply
 *   node --env-file=.env.local scripts/backfill-retainer-auto-placeholder-refs.mjs --apply
 * ============================================================================
 */

import fs from "node:fs";
import path from "node:path";
import { fetchAllPagedRowsOrThrow, isClientActiveFromRow } from "./lib/cliSafetyHarness.mjs";
import { getSupabaseAdmin } from "../services/supabaseClient.js";
import {
  buildCompatRawCellsForInvoice,
  generateRetainerPlaceholderInvoiceRef,
  isFixedScheduleRetainerEntity,
  retDetectIntervalMonths,
} from "../services/domain/jobItemsDomainService.js";
import { healMissingRetainerPeriodPlaceholders } from "../services/utils/retainerPeriodPlaceholderHealer.js";
import {
  computeInclusiveRetainerMonths,
  isNoEndDateSentinel,
  parseSheetDate,
  resolveFixedRetainerPeriodTargetRevenue,
} from "../utils/helpers.js";
import { resolveSupabaseSheetContext } from "../services/masterEngineService.js";
import { computeAndPersistRelationalDiscrepancies } from "../services/relationalComparisonPersistenceService.js";
import { markClientRelationalInputsDirty, recalculateClientPureRelational } from "../services/calcEngine/pureRelationalCalcEngine.js";
import { checkAndSyncClientSheetBridge, waitForPendingOutboundSheetBridge } from "../services/clientSheetBridgeService.js";
import { invalidatePmaClientCache } from "../services/cacheService.js";

function loadEnvLocalIfNeeded() {
  if (process.env.SUPABASE_URL && process.env.SUPABASE_SERVICE_ROLE_KEY) return;
  for (const filePath of [
    path.join(process.cwd(), ".env.local"),
    path.join(process.cwd(), "pulse-management-system", ".env.local"),
  ]) {
    if (!fs.existsSync(filePath)) continue;
    for (const line of fs.readFileSync(filePath, "utf8").split(/\r?\n/)) {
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
  let apply = false;
  let client = null;
  let forceRecalc = false;
  let skipBridgeSync = false;
  for (let i = 0; i < argv.length; i++) {
    if (argv[i] === "--apply") apply = true;
    else if (argv[i] === "--dry-run") apply = false;
    else if (argv[i] === "--force-recalc") forceRecalc = true;
    else if (argv[i] === "--skip-bridge-sync") skipBridgeSync = true;
    else if (argv[i] === "--client" && argv[i + 1]) client = String(argv[++i]).trim();
  }
  return { apply, client, forceRecalc, skipBridgeSync };
}

function resolveTierForYm(tiers, ym) {
  if (!Array.isArray(tiers) || tiers.length === 0 || !ym) return null;
  const matches = tiers
    .filter((t) => {
      const fromYm = String(t?.effective_from_ym || "").trim();
      const toYm = String(t?.effective_to_ym || "").trim();
      return (!fromYm || ym >= fromYm) && (!toYm || ym <= toYm);
    })
    .sort((a, b) => String(b?.effective_from_ym || "").localeCompare(String(a?.effective_from_ym || "")));
  return matches[0] || null;
}

async function run() {
  loadEnvLocalIfNeeded();
  const { apply, client: clientFilter, forceRecalc, skipBridgeSync } = parseArgs(process.argv.slice(2));
  const supabase = getSupabaseAdmin();
  if (!supabase) throw new Error("Supabase admin client unavailable.");

  const { data: allClients, error: cErr } = await supabase
    .from("clients")
    .select("id, client_name, status, metadata")
    .order("client_name", { ascending: true });
  if (cErr) throw new Error(`Failed loading clients: ${cErr.message}`);

  let targets = (allClients || []).filter(isClientActiveFromRow);
  if (clientFilter) {
    targets = targets.filter(
      (c) => String(c.client_name || "").trim().toLowerCase() === clientFilter.toLowerCase()
    );
  }
  if (targets.length === 0) {
    throw new Error(clientFilter ? `Active client not found: ${clientFilter}` : "No active clients found.");
  }

  console.log(
    `\n${apply ? "APPLY" : "DRY-RUN"}: Retainer automatic placeholder ref backfill (${targets.length} active client(s))\n`
  );

  let totalEligible = 0;
  let totalRestore = 0;
  let totalSkippedManual = 0;
  let totalUpdated = 0;
  let totalInserted = 0;
  let totalErrors = 0;

  for (const c of targets) {
    const clientId = c.id;
    const clientName = c.client_name;
    const isLiveBridge = String(c.metadata?.sheet_bridge_mode || "").trim().toLowerCase() === "live";

    if (apply && isLiveBridge && !skipBridgeSync) {
      await checkAndSyncClientSheetBridge(clientName, {
        direction: "inbound",
        dirtyTabsHint: ["Confirmed"],
      });
    }

    const [jobs, seriesRows, tierRows, periodRows, invRows, expRows] = await Promise.all([
      fetchAllPagedRowsOrThrow(
        (from, to) =>
          supabase
            .from("pulse_jobs")
            .select("*")
            .eq("client_id", clientId)
            .eq("tab_type", "confirmed")
            .order("id", { ascending: true })
            .range(from, to),
        { label: `pulse_jobs(${clientName})` }
      ),
      fetchAllPagedRowsOrThrow(
        (from, to) =>
          supabase
            .from("pulse_retainer_series")
            .select("*")
            .eq("client_id", clientId)
            .order("id", { ascending: true })
            .range(from, to),
        { label: `pulse_retainer_series(${clientName})` }
      ),
      fetchAllPagedRowsOrThrow(
        (from, to) =>
          supabase
            .from("pulse_retainer_rate_tiers")
            .select("*")
            .eq("client_id", clientId)
            .order("id", { ascending: true })
            .range(from, to),
        { label: `pulse_retainer_rate_tiers(${clientName})` }
      ),
      fetchAllPagedRowsOrThrow(
        (from, to) =>
          supabase
            .from("pulse_retainer_periods")
            .select("*")
            .eq("client_id", clientId)
            .order("id", { ascending: true })
            .range(from, to),
        { label: `pulse_retainer_periods(${clientName})` }
      ),
      fetchAllPagedRowsOrThrow(
        (from, to) =>
          supabase
            .from("pulse_job_invoices")
            .select("*")
            .eq("client_id", clientId)
            .order("id", { ascending: true })
            .range(from, to),
        { label: `pulse_job_invoices(${clientName})` }
      ),
      fetchAllPagedRowsOrThrow(
        (from, to) =>
          supabase
            .from("pulse_job_expenses")
            .select("id, job_id, row_offset, slot_index, retainer_period_id, description, received_date, amount, status, is_placeholder")
            .eq("client_id", clientId)
            .order("id", { ascending: true })
            .range(from, to),
        { label: `pulse_job_expenses(${clientName})` }
      ),
    ]);

    const seriesById = new Map(seriesRows.map((s) => [s.id, s]));
    const tiersBySeries = new Map();
    for (const t of tierRows) {
      if (!tiersBySeries.has(t.retainer_series_id)) tiersBySeries.set(t.retainer_series_id, []);
      tiersBySeries.get(t.retainer_series_id).push(t);
    }
    const periodsByJob = new Map();
    const periodById = new Map();
    for (const p of periodRows) {
      periodById.set(p.id, p);
      if (!periodsByJob.has(p.job_id)) periodsByJob.set(p.job_id, []);
      periodsByJob.get(p.job_id).push(p);
    }
    const invsByJob = new Map();
    for (const inv of invRows) {
      if (!invsByJob.has(inv.job_id)) invsByJob.set(inv.job_id, []);
      invsByJob.get(inv.job_id).push(inv);
    }
    const expsByJob = new Map();
    for (const exp of expRows) {
      if (!expsByJob.has(exp.job_id)) expsByJob.set(exp.job_id, []);
      expsByJob.get(exp.job_id).push(exp);
    }

    const toUpdate = [];
    const toInsert = [];
    const skippedManual = [];

    for (const job of jobs) {
      const seriesRec = job.retainer_series_id ? seriesById.get(job.retainer_series_id) || null : null;
      if (!isFixedScheduleRetainerEntity(job, seriesRec)) continue;

      const jobInvs = [...(invsByJob.get(job.id) || [])].sort(
        (a, b) => (Number(a.row_offset) || 0) - (Number(b.row_offset) || 0) || (Number(a.slot_index) || 0) - (Number(b.slot_index) || 0)
      );
      const jobExps = expsByJob.get(job.id) || [];
      const jobPeriods = [...(periodsByJob.get(job.id) || [])].sort(
        (a, b) => (Number(a.period_index) || 0) - (Number(b.period_index) || 0)
      );
      const periodByOff = new Map();
      for (const p of jobPeriods) {
        const metaOff = Number(p?.metadata?.sourceRowOffset);
        const off = Number.isInteger(metaOff) && metaOff >= 1 ? metaOff : (Number(p.period_index) || 0) + 1;
        periodByOff.set(off, p);
      }

      const isUnifiedAnchor = jobPeriods.some((p) => p?.metadata?.unifiedPeriodAnchor === true);
      const childDates = jobInvs
        .filter((i) => (Number(i.row_offset) || 0) >= 1 && (Number(i.slot_index) || 0) === 0)
        .map((i) => parseSheetDate(i.send_date))
        .filter(Boolean);
      const childAmounts = jobInvs
        .filter((i) => (Number(i.row_offset) || 0) >= 1 && (Number(i.slot_index) || 0) === 0)
        .map((i) => Number(i.amount) || 0)
        .filter((a) => a > 0);
      const seriesInterval = Number(seriesRec?.billing_interval_months) || 0;
      const detectedInterval =
        seriesInterval > 0
          ? seriesInterval
          : retDetectIntervalMonths(childDates, job.job_type || "Retainer", {
              monthlyFee: Number(job.revenue) || 0,
              childAmounts,
            }) || 1;
      const seriesTiers = job.retainer_series_id ? tiersBySeries.get(job.retainer_series_id) || [] : [];

      for (const inv of jobInvs) {
        const rOff = Number(inv.row_offset) || 0;
        const sIdx = Number(inv.slot_index) || 0;
        const isChildOrPeriod = rOff >= 1 || Boolean(inv.retainer_period_id);
        if (!isChildOrPeriod || sIdx !== 0) continue;
        if (inv.accounting_invoice_id) continue;
        if (String(inv.invoice_ref || "").trim() !== "") continue;
        if (String(inv.status || "").trim() !== "") continue;
        if (Math.abs(Number(inv.of_which_recharged) || 0) >= 0.005) continue;

        const period =
          (inv.retainer_period_id && periodById.get(inv.retainer_period_id)) ||
          (rOff >= 1 ? periodByOff.get(rOff) : null) ||
          null;
        const pIdx = period && Number.isInteger(Number(period.period_index)) ? Number(period.period_index) : Math.max(0, rOff - 1);
        const pYm = String(period?.period_ym || "").trim();
        const activeTier = isUnifiedAnchor ? resolveTierForYm(seriesTiers, pYm) : null;
        const effInterval = activeTier
          ? Math.max(1, Number(activeTier.billing_interval_months) || detectedInterval)
          : detectedInterval;
        const baseMonthly = activeTier
          ? activeTier.tier_status === "paused"
            ? 0
            : Number(activeTier.monthly_revenue) || 0
          : Number(job.revenue) || 0;

        const bgKey = String(period?.billing_group_key || "").trim();
        const bgCount =
          isUnifiedAnchor && bgKey
            ? jobPeriods.filter((p) => String(p?.billing_group_key || "").trim() === bgKey).length
            : 0;
        const rowInterval = isUnifiedAnchor ? (bgCount > 1 ? bgCount : effInterval) : detectedInterval;

        const revTarget = resolveFixedRetainerPeriodTargetRevenue({
          baseMonthlyRevenue: baseMonthly,
          rowInterval,
          period,
          jobExtraFields: job.extra_fields,
          periodIndex: pIdx,
          rowOffset: rOff,
          periodYm: pYm,
        });
        const expectedFee = Math.round((Number(revTarget.targetRevenue) || 0) * 100) / 100;
        const actualAmt = Math.round((Number(inv.amount) || 0) * 100) / 100;

        if (actualAmt > 0.005 && Math.abs(actualAmt - expectedFee) <= 0.01) {
          const nextRef = generateRetainerPlaceholderInvoiceRef({
            sendDate: inv.send_date || "",
            periodYm: pYm,
            intervalMonths: effInterval,
          });
          toUpdate.push({ inv, nextRef, jobName: job.job_name, customer: job.customer_name, actualAmt, expectedFee });
        } else {
          skippedManual.push({
            invId: inv.id,
            jobName: job.job_name,
            customer: job.customer_name,
            sendDate: inv.send_date,
            actualAmt,
            expectedFee,
          });
        }
      }

      if (jobPeriods.length > 0) {
        const startD = job.start_date ? parseSheetDate(job.start_date) : null;
        const endD =
          job.no_end_date || isNoEndDateSentinel(job.end_date) || !job.end_date
            ? null
            : parseSheetDate(job.end_date);
        const isFiniteEnd = Boolean(startD && endD && !Number.isNaN(endD.getTime()) && endD.getFullYear() < 2035);
        const safeDur = isFiniteEnd ? computeInclusiveRetainerMonths(startD, endD) : 999;
        const effEndYmVal = isFiniteEnd
          ? startD.getFullYear() * 12 + startD.getMonth() + safeDur - 1
          : 2050 * 12 + 11;
        const validDays = jobInvs
          .filter((i) => (Number(i.row_offset) || 0) >= 1 && Number.isFinite(Number(i.days_to_pay)))
          .map((i) => Number(i.days_to_pay));
        const defaultDaysToPay = validDays.length > 0 ? validDays[validDays.length - 1] : 30;
        const sendDay =
          (childDates.length > 0 ? childDates[childDates.length - 1].getDate() : 0) ||
          Number(seriesRec?.invoice_send_day) ||
          28;
        const healed = healMissingRetainerPeriodPlaceholders({
          clientId,
          clientName,
          job,
          periods: jobPeriods,
          existingInvoices: jobInvs,
          existingExpenses: jobExps,
          rateTiers: seriesTiers,
          intervalMonths: detectedInterval,
          sendDay,
          defaultDaysToPay,
          effectiveEndYmVal: effEndYmVal,
        });
        for (const hInv of healed) {
          toInsert.push(hInv);
        }
      }
    }

    totalEligible += toUpdate.length;
    totalRestore += toInsert.length;
    totalSkippedManual += skippedManual.length;

    const hasWork = toUpdate.length > 0 || toInsert.length > 0 || forceRecalc;
    if (!hasWork && skippedManual.length === 0) continue;

    console.log(
      `  ${clientName}: eligible_update=${toUpdate.length}, eligible_restore=${toInsert.length}, skipped_manual=${skippedManual.length}` +
        (forceRecalc ? " [force recalc]" : "") +
        (isLiveBridge ? " [live bridge]" : "")
    );
    if (!apply && skippedManual.length > 0) {
      for (const s of skippedManual.slice(0, 5)) {
        console.log(
          `    SKIP (manual): ${s.customer} | ${s.jobName} (${s.sendDate || "no date"}) amt=${s.actualAmt} expected=${s.expectedFee}`
        );
      }
      if (skippedManual.length > 5) {
        console.log(`    ... and ${skippedManual.length - 5} more manual slot(s) kept blank.`);
      }
    }

    if (!apply || !hasWork) continue;

    for (const item of toUpdate) {
      const nextRow = { ...item.inv, invoice_ref: item.nextRef, is_placeholder: true };
      const rawCells = buildCompatRawCellsForInvoice(nextRow, true);
      const { error: uErr } = await supabase
        .from("pulse_job_invoices")
        .update({ invoice_ref: item.nextRef, is_placeholder: true, raw_cells: rawCells })
        .eq("id", item.inv.id)
        .eq("client_id", clientId);
      if (uErr) {
        totalErrors++;
        console.error(`    ERROR updating invoice ${item.inv.id} (${clientName}): ${uErr.message}`);
      } else {
        totalUpdated++;
      }
    }

    for (let idx = 0; idx < toInsert.length; idx += 200) {
      const chunk = toInsert.slice(idx, idx + 200);
      const { error: insErr } = await supabase.from("pulse_job_invoices").insert(chunk);
      if (insErr) {
        totalErrors++;
        console.error(`    ERROR inserting restored retainer placeholders (${clientName}): ${insErr.message}`);
      } else {
        totalInserted += chunk.length;
      }
    }

    await markClientRelationalInputsDirty(clientId).catch(() => {});
    const recalcRes = await recalculateClientPureRelational({ clientId, clientName, persist: true });
    await computeAndPersistRelationalDiscrepancies(clientName, { domains: ["inv"] });
    const bridgeTabs = new Set(["Confirmed"]);
    if (toInsert.length > 0 || forceRecalc) {
      for (const t of ["Cash", "Performance", "Dashboard", "VAT"]) bridgeTabs.add(t);
    }
    for (const dom of recalcRes?.commSyncDirtyDomains || []) {
      if (dom === "salaries") bridgeTabs.add("Salaries");
      if (dom === "outgoings") {
        bridgeTabs.add("Outgoings");
        bridgeTabs.add("OutgNotes");
      }
      if (dom === "cash") bridgeTabs.add("Cash");
    }
    if (isLiveBridge && !skipBridgeSync) {
      const bridgeRes = await checkAndSyncClientSheetBridge(clientName, {
        direction: "both",
        dirtyTabsHint: [...bridgeTabs],
      });
      await waitForPendingOutboundSheetBridge(clientName);
      if (bridgeRes?.inboundChanged) {
        await markClientRelationalInputsDirty(clientId).catch(() => {});
        await recalculateClientPureRelational({ clientId, clientName, persist: true });
        await checkAndSyncClientSheetBridge(clientName, {
          direction: "outbound",
          dirtyTabsHint: [...bridgeTabs],
        });
        await waitForPendingOutboundSheetBridge(clientName);
      }
    }
    const ctx = await resolveSupabaseSheetContext({ clientName }).catch(() => null);
    await invalidatePmaClientCache(ctx?.clientSheetId || clientId, ctx?.masterSheetId || null, [
      "jobs",
      "invoices",
      "retainers",
      "outgoings",
      "salaries",
      "commissions",
      "cash",
      "views",
    ]).catch(() => {});
  }

  console.log(
    `\nSummary (${apply ? "APPLY" : "DRY-RUN"}): eligible_update=${totalEligible}, eligible_restore=${totalRestore}, skipped_manual=${totalSkippedManual}` +
      (apply ? `, updated=${totalUpdated}, inserted=${totalInserted}, errors=${totalErrors}` : "")
  );
  if (totalErrors > 0) process.exit(1);
  process.exit(0);
}

run().catch((err) => {
  console.error("Backfill failed:", err);
  process.exit(1);
});
