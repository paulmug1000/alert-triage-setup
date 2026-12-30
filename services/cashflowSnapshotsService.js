/**
 * ============================================================================
 * CASHFLOW FORECAST SNAPSHOTS & VARIANCE SERVICE
 * (`services/cashflowSnapshotsService.js`)
 * ============================================================================
 * Phase 2 of the Cashflow Forecasting overhaul:
 *   - Captures immutable `month_start` (cron days 1-5) and `pre_recon`
 *     (automatically before first EoM recon pin or Row 36 actual balance)
 *     forecast baselines in `public.pulse_cashflow_snapshots`.
 *   - Builds coordinate-free, role-redacted Forecast vs Actuals variance
 *     reports comparing Start-of-month vs Pre-recon vs Bank actual / current.
 *
 * Pre-`0057` cutover safe: probes `checkCashflowSnapshotsSchemaStatus` and
 * degrades cleanly with zero errors before Migration 0057 is applied.
 *
 * Strictly zero `sheetsClient` / `googleapis` imports and strictly server-only.
 * ============================================================================
 */

import { getSupabaseAdmin, isSupabaseConfigured } from "./supabaseClient.js";
import { checkCashflowSnapshotsSchemaStatus } from "./cashflowSnapshotsSchemaStatus.js";
import {
  CASH_COMPOSABLE_CATEGORIES,
  YM_RE,
  round2,
  SENSITIVE_TARGET_ROW_KEYS,
} from "./cashAdjustmentsCompiler.js";
import { listClientCashAdjustments } from "./cashAdjustmentsService.js";
import {
  loadPureRelationalInputs,
  runPureRelationalCalculation,
} from "./calcEngine/pureRelationalCalcEngine.js";
import { computeDualFyCalendars, computeFyCalendar } from "./tenantKeyInfoService.js";
import { resolveSupabaseSheetContext } from "./masterEngineService.js";
import { unwrapSheetId } from "./sheetTokenService.js";
import { extractSheetIdFromUrl } from "./sheetUtils.js";
import { getLondonDateTimeParts } from "./pipelineSnapshotsService.js";

if (typeof window !== "undefined") {
  throw new Error(
    "SECURITY VIOLATION: services/cashflowSnapshotsService.js must never run in browser code."
  );
}

const VALID_SNAPSHOT_KINDS = new Set(["month_start", "pre_recon"]);
const INACTIVE_STATUSES = new Set(["archived", "inactive", "suspended"]);

function toNum_(val) {
  if (typeof val === "number") return Number.isFinite(val) ? val : 0;
  if (val === "" || val === null || val === undefined) return 0;
  const s = String(val).replace(/[£$€,\s]/g, "").trim();
  const n = Number(s);
  return Number.isFinite(n) ? n : 0;
}

function isNumericVal_(val) {
  if (val === "" || val === null || val === undefined) return false;
  if (typeof val === "number") return Number.isFinite(val);
  const s = String(val).replace(/[£$€,\s]/g, "").trim();
  if (!s) return false;
  return Number.isFinite(Number(s));
}

function addOneMonthYm_(ym) {
  const m = /^(\d{4})-(\d{2})$/.exec(String(ym || "").trim());
  if (!m) return "";
  const dt = new Date(Date.UTC(Number(m[1]), Number(m[2]) - 1 + 1, 1));
  return `${dt.getUTCFullYear()}-${String(dt.getUTCMonth() + 1).padStart(2, "0")}`;
}

function resolveCalendarForInputs_(inputs, calcResult) {
  const tki = inputs?.tenantKeyInfo || {};
  let dual = null;
  if (tki?.fy_start_date) {
    try {
      dual = computeDualFyCalendars(tki);
    } catch {
      dual = null;
    }
  }
  return (
    calcResult?.fyCalendar ||
    dual?.pulseFyCalendar ||
    (tki?.fy_start_date
      ? computeFyCalendar(tki.fy_start_date, { fyCount: Math.max(3, Number(tki?.fy_count) || 3) })
      : null)
  );
}

function extractCashflowMonthSnapshotPayload_(calcResult, fyCalendar, periodYm) {
  const months = Array.isArray(fyCalendar?.months) ? fyCalendar.months : [];
  const mIdx = months.findIndex((m) => m?.ym === periodYm);
  if (mIdx < 0) return null;

  const cashRows = calcResult?.cashResult?.rows || calcResult?.cash?.rows || {};
  const categoryBreakdown = {};
  for (const cat of CASH_COMPOSABLE_CATEGORIES) {
    const baseVal = cat.primaryBaseRow ? toNum_(cashRows[`R${cat.primaryBaseRow}`]?.[mIdx]) : 0;
    const adjVal = toNum_(cashRows[`R${cat.primaryAdjRow}`]?.[mIdx]);
    categoryBreakdown[cat.targetRowKey] = {
      baseTotal: round2(baseVal),
      adjTotal: round2(adjVal),
      total: round2(baseVal + adjVal),
    };
  }

  const r36Raw = cashRows.R36?.[mIdx];
  return {
    opening_balance_excl: round2(toNum_(cashRows.R4?.[mIdx])),
    net_movement_excl: round2(toNum_(cashRows.R32?.[mIdx])),
    closing_balance_excl: round2(toNum_(cashRows.R34?.[mIdx])),
    opening_balance_incl: round2(toNum_(cashRows.R45?.[mIdx])),
    net_movement_incl: round2(toNum_(cashRows.R74?.[mIdx])),
    closing_balance_incl: round2(toNum_(cashRows.R76?.[mIdx])),
    actual_bank_closing: isNumericVal_(r36Raw) ? round2(toNum_(r36Raw)) : null,
    category_breakdown: categoryBreakdown,
  };
}

/**
 * Determines whether the monthly `month_start` cashflow snapshot cron sweep
 * should run (days 1-5 of the month, after 02:00 Europe/London time).
 */
export function evaluateMonthlyCashflowSnapshotDue({
  londonParts = getLondonDateTimeParts(),
  lastCapturedYm = "",
  force = false,
} = {}) {
  const currentYm = `${String(londonParts.year).padStart(4, "0")}-${String(londonParts.month1).padStart(2, "0")}`;
  if (!YM_RE.test(currentYm)) {
    return { due: false, reason: "invalid_date", currentYm: "" };
  }
  if (force) {
    return { due: true, reason: "forced", currentYm };
  }
  if (String(lastCapturedYm || "").trim() === currentYm) {
    return { due: false, reason: "already_captured", currentYm };
  }
  if (Number(londonParts.day) <= 5 && Number(londonParts.hour) >= 2) {
    return { due: true, reason: "month_start_window", currentYm };
  }
  return { due: false, reason: "outside_window", currentYm };
}

/**
 * Captures a single `month_start` or `pre_recon` cashflow forecast snapshot
 * for `(clientId, periodYm, snapshotKind)`.
 */
export async function captureClientCashflowSnapshot({
  supabase = undefined,
  clientId = undefined,
  clientName = "",
  periodYm = undefined,
  snapshotKind = undefined,
  capturedBy = "system",
  overwrite = false,
  inputs = null,
  calcResult = null,
} = {}) {
  if (!supabase || !clientId) return { ok: false, skipped: true, reason: "missing_args" };
  const cleanYm = String(periodYm || "").trim();
  if (!YM_RE.test(cleanYm)) return { ok: false, skipped: true, reason: "invalid_period_ym" };
  const cleanKind = String(snapshotKind || "").trim();
  if (!VALID_SNAPSHOT_KINDS.has(cleanKind)) {
    return { ok: false, skipped: true, reason: "invalid_snapshot_kind" };
  }

  const schema = await checkCashflowSnapshotsSchemaStatus(supabase);
  if (!schema.snapshotsTableReady) {
    return { ok: true, skipped: true, reason: "schema_not_ready" };
  }

  if (!overwrite) {
    const { data: existing, error: exErr } = await supabase
      .from("pulse_cashflow_snapshots")
      .select("id, captured_at")
      .eq("client_id", clientId)
      .eq("period_ym", cleanYm)
      .eq("snapshot_kind", cleanKind)
      .maybeSingle();
    if (!exErr && existing?.id) {
      return { ok: true, skipped: true, reason: "already_exists", id: existing.id };
    }
  }

  const loadedInputs = inputs || (await loadPureRelationalInputs(supabase, clientId));
  const loadedCalc = calcResult || runPureRelationalCalculation(loadedInputs);
  const fyCalendar = resolveCalendarForInputs_(loadedInputs, loadedCalc);
  const extracted = extractCashflowMonthSnapshotPayload_(loadedCalc, fyCalendar, cleanYm);
  if (!extracted) {
    return { ok: true, skipped: true, reason: "period_outside_horizon" };
  }

  const nowIso = new Date().toISOString();
  const payload = {
    client_id: clientId,
    client_name: clientName || loadedInputs?.tenantKeyInfo?.client_name || "",
    period_ym: cleanYm,
    snapshot_kind: cleanKind,
    opening_balance_excl: extracted.opening_balance_excl,
    net_movement_excl: extracted.net_movement_excl,
    closing_balance_excl: extracted.closing_balance_excl,
    opening_balance_incl: extracted.opening_balance_incl,
    net_movement_incl: extracted.net_movement_incl,
    closing_balance_incl: extracted.closing_balance_incl,
    category_breakdown: extracted.category_breakdown,
    captured_by: String(capturedBy || "system").slice(0, 120),
    captured_at: nowIso,
    updated_at: nowIso,
  };

  const { data: saved, error: upErr } = await supabase
    .from("pulse_cashflow_snapshots")
    .upsert(payload, { onConflict: "client_id,period_ym,snapshot_kind" })
    .select("*")
    .single();
  if (upErr) throw new Error(`Failed capturing cashflow snapshot: ${upErr.message}`);

  return { ok: true, skipped: false, snapshot: saved };
}

/**
 * Best-effort automatic capture of `pre_recon` snapshot right before the
 * first EoM reconciliation override or Row 36 actual closing balance write.
 * Never throws or blocks reconciliation when Migration 0057 is not yet live.
 */
export async function ensurePreReconCashflowSnapshot({
  supabase = undefined,
  clientId = undefined,
  clientName = "",
  periodYm = undefined,
  capturedBy = "eom_recon",
} = {}) {
  try {
    if (!supabase || !clientId || !YM_RE.test(String(periodYm || "").trim())) {
      return { ok: true, skipped: true, reason: "missing_args" };
    }
    return await captureClientCashflowSnapshot({
      supabase,
      clientId,
      clientName,
      periodYm: String(periodYm).trim(),
      snapshotKind: "pre_recon",
      capturedBy,
      overwrite: false,
    });
  } catch (err) {
    console.warn("[CashflowSnapshots] Non-fatal pre_recon capture warning:", err?.message || err);
    return { ok: false, skipped: true, reason: "capture_error" };
  }
}

/**
 * Captures `month_start` snapshots across all active live non-setup clients.
 */
export async function runMonthlyCashflowSnapshotSweep({
  supabase = null,
  targetYm = "",
  capturedBy = "cron_month_start",
  force = false,
} = {}) {
  const sb = supabase || getSupabaseAdmin();
  if (!sb) return { ok: false, skipped: true, reason: "no_supabase", errors: [] };

  const schema = await checkCashflowSnapshotsSchemaStatus(sb);
  if (!schema.snapshotsTableReady) {
    return { ok: true, skipped: true, reason: "schema_not_ready", errors: [] };
  }

  const lp = getLondonDateTimeParts();
  const ym = YM_RE.test(String(targetYm || "").trim())
    ? String(targetYm).trim()
    : `${String(lp.year).padStart(4, "0")}-${String(lp.month1).padStart(2, "0")}`;

  const [clientsRes, setupRes] = await Promise.all([
    sb.from("clients").select("id, client_name, status, metadata").order("client_name", { ascending: true }),
    sb.from("client_setup_state").select("client_name, setup_status"),
  ]);
  if (clientsRes.error) throw new Error(`Failed loading clients: ${clientsRes.error.message}`);
  if (setupRes.error) throw new Error(`Snapshot sweep failed loading setup states: ${setupRes.error.message}`);

  const setupInProgress = new Set();
  for (const s of setupRes?.data || []) {
    if (String(s?.setup_status || "").toLowerCase() === "in_progress") {
      setupInProgress.add(String(s.client_name || "").trim().toLowerCase());
    }
  }

  const activeClients = (clientsRes.data || []).filter((c) => {
    const effStatus = String(c?.metadata?.statusOverride || c?.status || "live").trim().toLowerCase();
    if (INACTIVE_STATUSES.has(effStatus) || effStatus !== "live") return false;
    const key = String(c.client_name || "").trim().toLowerCase();
    return Boolean(key) && !setupInProgress.has(key);
  });

  let captured = 0;
  let skippedExisting = 0;
  const errors = [];

  for (const c of activeClients) {
    try {
      const res = await captureClientCashflowSnapshot({
        supabase: sb,
        clientId: c.id,
        clientName: c.client_name,
        periodYm: ym,
        snapshotKind: "month_start",
        capturedBy,
        overwrite: Boolean(force),
      });
      if (res?.skipped) skippedExisting++;
      else if (res?.ok) captured++;
    } catch (err) {
      errors.push({ clientName: c.client_name, error: err?.message || String(err) });
    }
  }

  return {
    ok: errors.length === 0,
    skipped: false,
    periodYm: ym,
    clientsChecked: activeClients.length,
    snapshotsCaptured: captured,
    skippedExisting,
    errors,
  };
}

/**
 * Builds the coordinate-free, role-redacted Forecast Accuracy variance report
 * comparing Start-of-month forecast vs Pre-recon forecast vs Actual / current.
 */
export async function buildClientCashflowVarianceReport({
  supabase = null,
  clientId = "",
  clientName = "",
  clientSheetId = "",
  periodYm = "",
  canViewSensitive = true,
} = {}) {
  if (!isSupabaseConfigured()) {
    throw new Error("Database is not configured.");
  }
  const sb = supabase || getSupabaseAdmin();
  const cleanYm = String(periodYm || "").trim();
  if (!YM_RE.test(cleanYm)) {
    throw new Error("periodYm must be in YYYY-MM format.");
  }

  const cleanSheetId = clientSheetId
    ? unwrapSheetId(extractSheetIdFromUrl(clientSheetId) || String(clientSheetId).trim())
    : "";
  const sbCtx = clientId
    ? { clientId, clientName }
    : await resolveSupabaseSheetContext({
        clientId: String(clientId || "").trim(),
        spreadsheetId: cleanSheetId,
        clientName: String(clientName || "").trim(),
      });
  if (!sbCtx?.clientId) {
    throw new Error("Client could not be resolved.");
  }

  const schema = await checkCashflowSnapshotsSchemaStatus(sb);
  const nextYm = addOneMonthYm_(cleanYm);

  const [inputs, adjData, snapRes] = await Promise.all([
    loadPureRelationalInputs(sb, sbCtx.clientId),
    listClientCashAdjustments({ supabase: sb, clientId: sbCtx.clientId, clientName: sbCtx.clientName }),
    schema.snapshotsTableReady
      ? sb
          .from("pulse_cashflow_snapshots")
          .select("*")
          .eq("client_id", sbCtx.clientId)
          .eq("period_ym", cleanYm)
          .limit(10)
      : Promise.resolve({ data: [], error: null }),
  ]);

  const calcResult = runPureRelationalCalculation(inputs);
  const fyCalendar = resolveCalendarForInputs_(inputs, calcResult);
  const currentMonth = extractCashflowMonthSnapshotPayload_(calcResult, fyCalendar, cleanYm);
  const currencySymbol = String(inputs?.tenantKeyInfo?.currency_symbol || "£").trim() || "£";

  const snaps = Array.isArray(snapRes?.data) ? snapRes.data : [];
  const monthStartSnap = snaps.find((s) => s.snapshot_kind === "month_start") || null;
  const preReconSnap = snaps.find((s) => s.snapshot_kind === "pre_recon") || null;

  const allItems = Array.isArray(adjData?.items) ? adjData.items : [];
  const targetItemsByCat = new Map();
  const carryoverByCat = new Map();
  let totalCarryoverToNextMonth = 0;

  for (const it of allItems) {
    if (!it) continue;
    if (it.periodYm === cleanYm) {
      if (!targetItemsByCat.has(it.targetRowKey)) targetItemsByCat.set(it.targetRowKey, []);
      targetItemsByCat.get(it.targetRowKey).push(it);
    } else if (it.periodYm === nextYm && it.isActive !== false) {
      const isCarry =
        it.sourceKind === "recon_carryover" ||
        (it.sourceKind === "recon_override" &&
          it.effectMode === "delta" &&
          /^carry-?over from\b/i.test(String(it.title || "").trim()));
      const srcYm = String(it.metadata?.sourcePeriodYm || "").trim();
      if (isCarry && (!srcYm || srcYm === cleanYm)) {
        const amt = round2(Number(it.amount) || 0);
        carryoverByCat.set(it.targetRowKey, round2((carryoverByCat.get(it.targetRowKey) || 0) + amt));
        if (canViewSensitive || !SENSITIVE_TARGET_ROW_KEYS.has(it.targetRowKey)) {
          totalCarryoverToNextMonth = round2(totalCarryoverToNextMonth + amt);
        }
      }
    }
  }

  let anyReconPin = false;
  const categories = [];
  for (const cat of CASH_COMPOSABLE_CATEGORIES) {
    if (!canViewSensitive && SENSITIVE_TARGET_ROW_KEYS.has(cat.targetRowKey)) {
      continue;
    }
    const catItems = targetItemsByCat.get(cat.targetRowKey) || [];
    const hasReconPin = catItems.some((it) => it.isActive !== false && it.effectMode === "recon_pin");
    if (hasReconPin) anyReconPin = true;

    const msCat = monthStartSnap?.category_breakdown?.[cat.targetRowKey] || null;
    const prCat = preReconSnap?.category_breakdown?.[cat.targetRowKey] || null;
    const curCat = currentMonth?.category_breakdown?.[cat.targetRowKey] || {
      baseTotal: 0,
      adjTotal: 0,
      total: 0,
    };

    const monthStartTotal = msCat ? round2(toNum_(msCat.total)) : null;
    const preReconTotal = prCat ? round2(toNum_(prCat.total)) : null;
    const currentTotal = round2(toNum_(curCat.total));
    const inMonthForecastDelta =
      monthStartTotal !== null && preReconTotal !== null
        ? round2(preReconTotal - monthStartTotal)
        : null;
    const reconVarianceVsPreRecon =
      preReconTotal !== null
        ? round2(currentTotal - preReconTotal)
        : monthStartTotal !== null
          ? round2(currentTotal - monthStartTotal)
          : null;
    const carryoverToNextMonth = round2(carryoverByCat.get(cat.targetRowKey) || 0);
    const unexplainedVariance =
      reconVarianceVsPreRecon !== null
        ? round2(reconVarianceVsPreRecon + carryoverToNextMonth)
        : null;

    categories.push({
      targetRowKey: cat.targetRowKey,
      categoryKey: cat.categoryKey,
      label: cat.label,
      monthStartTotal,
      preReconTotal,
      currentTotal,
      inMonthForecastDelta,
      reconVarianceVsPreRecon,
      carryoverToNextMonth,
      unexplainedVariance,
      hasReconPin,
      items: catItems.map((it) => ({
        id: it.id,
        title: it.title,
        amount: round2(it.amount ?? 0),
        effectMode: it.effectMode,
        sourceKind: it.sourceKind,
        isActive: it.isActive !== false,
        supersededByRecon: Boolean(it.supersededByRecon),
        clientNote: it.clientNote || "",
      })),
    });
  }

  const formatSnapMeta = (snap) =>
    snap
      ? {
          id: snap.id,
          snapshotKind: snap.snapshot_kind,
          capturedAt: snap.captured_at,
          capturedBy: snap.captured_by || "system",
          openingBalanceExcl: round2(toNum_(snap.opening_balance_excl)),
          netMovementExcl: round2(toNum_(snap.net_movement_excl)),
          closingBalanceExcl: round2(toNum_(snap.closing_balance_excl)),
        }
      : null;

  return {
    success: true,
    schemaReady: schema.snapshotsTableReady,
    periodYm: cleanYm,
    nextPeriodYm: nextYm,
    currencySymbol,
    isActualClosed: Boolean(currentMonth?.actual_bank_closing !== null || anyReconPin),
    actualBankClosing: currentMonth?.actual_bank_closing ?? null,
    snapshots: {
      monthStart: formatSnapMeta(monthStartSnap),
      preRecon: formatSnapMeta(preReconSnap),
    },
    summary: {
      monthStartClosingExcl: monthStartSnap ? round2(toNum_(monthStartSnap.closing_balance_excl)) : null,
      preReconClosingExcl: preReconSnap ? round2(toNum_(preReconSnap.closing_balance_excl)) : null,
      currentClosingExcl: currentMonth ? currentMonth.closing_balance_excl : null,
      actualBankClosing: currentMonth?.actual_bank_closing ?? null,
      netMovementMonthStart: monthStartSnap ? round2(toNum_(monthStartSnap.net_movement_excl)) : null,
      netMovementPreRecon: preReconSnap ? round2(toNum_(preReconSnap.net_movement_excl)) : null,
      netMovementCurrent: currentMonth ? currentMonth.net_movement_excl : null,
      totalCarryoverToNextMonth,
    },
    categories,
  };
}
