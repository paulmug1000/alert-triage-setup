/**
 * ============================================================================
 * PULSE: MATERIALISE EOMONTH INVOICE SEND DATES & REPAIR GET BETTER ALIGNMENT
 * ============================================================================
 * 1. Repairs Get Better's two drifted EOMONTH retainers (Five Create LTD R1624
 *    and Studio 10 R1731), deletes the 2 spurious Jul/Aug 28 child rows added
 *    at 10:50 UTC on 12 Dec 2026, and restores the 7 displaced Confirmed jobs
 *    to their exact Google Sheet row numbers.
 * 2. Replaces remaining `=EOMONTH(...)` invoice send-date formulas across ALL
 *    live clients with their concrete evaluated dates (leaving all non-EOMONTH
 *    formulas such as `=$AG12/2` untouched).
 * 3. Repacks layout maps, recomputes pure-relational financials, and runs
 *    `checkAndSyncClientSheetBridge(..., { direction: "both", force: true })`.
 *
 * Security (AGENTS.md Rule 15): Defaults to `--dry-run` (zero DB/Sheet writes).
 * Pass `--apply` explicitly to persist changes and sync Google Sheets.
 * ============================================================================
 */

import { getSupabaseAdmin, fetchAllPagedRows } from "../services/supabaseClient.js";
import { resolveSupabaseSheetContext, invalidateSheetContextCache } from "../services/masterEngineCore.js";
import { invalidateMasterEngineCache } from "../services/masterEngineService.js";
import { repackClientBridgeLayoutMap } from "../services/phase8BridgeLayoutService.js";
import { recalculateClientPureRelational } from "../services/calcEngine/pureRelationalCalcEngine.js";
import { checkAndSyncClientSheetBridge } from "../services/clientSheetBridgeService.js";
import { ymdToSerial } from "../services/utils/sheetPrimitives.js";

const MONTHS_SHORT = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"];
const EOMONTH_REGEX = /\bEOMONTH\s*\(/i;

const GET_BETTER_FIVE_CREATE_JOB_ID = "4b9ef303-4243-494a-ac87-5c98ad05f384";
const GET_BETTER_STUDIO_10_JOB_ID = "5b29fe80-d01e-41a6-a033-f3c8d03f3f56";
const GET_BETTER_DISPLACED_JOBS = [
  { id: "59228672-ff49-47a3-bf05-7bbea4947062", customer: "Rebecca Crawforth", fromRow: 1648, toRow: 1646 },
  { id: "28a8753f-4127-4c29-b145-ae6c1f1173e6", customer: "LYMA LIFE LIMITED", fromRow: 1649, toRow: 1647 },
  { id: "7da1933f-e609-48f7-85eb-a27158b3c52e", customer: "DEVONCRAFT UK LIMITED", fromRow: 1650, toRow: 1648 },
  { id: "0c7212f4-f884-4394-ac31-9a3498a61ad4", customer: "Home Garden Direct", fromRow: 1651, toRow: 1650 },
  { id: "a494f7bf-8bb2-4e98-91cf-774f3030f389", customer: "Stone Creek Coffee", fromRow: 1673, toRow: 1672 },
  { id: "2b8bef3b-607d-49a7-8588-420416fc9555", customer: "THE OXFORD BOYS LIMITED", fromRow: 1696, toRow: 1695 },
  { id: "25488081-b1e1-4d63-8f25-0c00245472af", customer: "SWANKY GROUP LIMITED", fromRow: 1718, toRow: 1717 },
];

function formatShortSendDate(year, month1, day) {
  const yy = String(year).slice(-2);
  return `${day}-${MONTHS_SHORT[month1 - 1]}-${yy}`;
}

function addMonthsYmd(startYear, startMonth1, day, offsetMonths) {
  const zeroBased = (startYear * 12 + (startMonth1 - 1)) + offsetMonths;
  const year = Math.floor(zeroBased / 12);
  const month1 = (zeroBased % 12) + 1;
  const maxDay = new Date(Date.UTC(year, month1, 0)).getUTCDate();
  const effDay = Math.min(day, maxDay);
  const periodYm = `${year}-${String(month1).padStart(2, "0")}`;
  return {
    year,
    month1,
    day: effDay,
    periodYm,
    sendDate: formatShortSendDate(year, month1, effDay),
    serial: ymdToSerial(year, month1, effDay),
  };
}

function buildUpdatedRawCells(rawCells, valueForCol2) {
  if (Array.isArray(rawCells)) {
    const next = [...rawCells];
    while (next.length < 3) next.push("");
    next[2] = valueForCol2;
    return next;
  }
  if (rawCells && typeof rawCells === "object") {
    return { ...rawCells, 2: valueForCol2 };
  }
  return ["", "", valueForCol2];
}

function stripEomonthSendDateFormulas(inv) {
  const nextCf = inv.custom_formulas && typeof inv.custom_formulas === "object" ? { ...inv.custom_formulas } : {};
  const nextFf = inv.field_formulas && typeof inv.field_formulas === "object" ? { ...inv.field_formulas } : {};
  const nextSf = inv.semantic_formulas && typeof inv.semantic_formulas === "object" ? { ...inv.semantic_formulas } : {};
  let changed = false;

  if (typeof nextCf["2"] === "string" && EOMONTH_REGEX.test(nextCf["2"])) {
    delete nextCf["2"];
    changed = true;
  }
  if (typeof nextCf["fg:2"] === "string" && (EOMONTH_REGEX.test(nextCf["fg:2"]) || typeof nextCf["2"] === "string" && EOMONTH_REGEX.test(nextCf["2"]))) {
    delete nextCf["fg:2"];
    changed = true;
  } else if (typeof inv.custom_formulas?.["2"] === "string" && EOMONTH_REGEX.test(inv.custom_formulas["2"]) && Object.prototype.hasOwnProperty.call(nextCf, "fg:2")) {
    delete nextCf["fg:2"];
    changed = true;
  }
  if (typeof nextFf.send_date === "string" && EOMONTH_REGEX.test(nextFf.send_date)) {
    delete nextFf.send_date;
    changed = true;
  }
  if (typeof nextSf.send_date === "string" && EOMONTH_REGEX.test(nextSf.send_date)) {
    delete nextSf.send_date;
    changed = true;
  }
  return { changed, custom_formulas: nextCf, field_formulas: nextFf, semantic_formulas: nextSf };
}

function parseSendDateToSerialIfPossible(sendDate) {
  const m = String(sendDate || "").trim().match(/^(\d{1,2})-([A-Za-z]{3})-(\d{2,4})$/);
  if (!m) return null;
  const day = parseInt(m[1], 10);
  const mIdx = MONTHS_SHORT.findIndex((mon) => mon.toLowerCase() === m[2].toLowerCase());
  if (mIdx < 0) return null;
  let year = parseInt(m[3], 10);
  if (m[3].length === 2) year += year < 50 ? 2000 : 1900;
  return ymdToSerial(year, mIdx + 1, day);
}

async function run() {
  const args = new Set(process.argv.slice(2));
  const apply = args.has("--apply");
  const supabase = getSupabaseAdmin();
  if (!supabase) throw new Error("Supabase admin client not configured.");

  const { data: liveClients, error: clientsErr } = await supabase
    .from("clients")
    .select("id, client_name, status, client_sheet_id, metadata")
    .eq("status", "live")
    .order("client_name");
  if (clientsErr) throw clientsErr;

  const clientById = new Map((liveClients || []).map((c) => [c.id, c]));
  const clientByName = new Map((liveClients || []).map((c) => [c.client_name, c]));
  const gbClient = clientByName.get("Get Better");
  if (!gbClient) throw new Error('Client "Get Better" not found.');

  // --------------------------------------------------------------------------
  // 1. Inspect & plan Get Better repair
  // --------------------------------------------------------------------------
  const [fiveJobRes, studioJobRes, displacedRes] = await Promise.all([
    supabase.from("pulse_jobs").select("id, sheet_row_num, sheet_child_row_count").eq("id", GET_BETTER_FIVE_CREATE_JOB_ID).single(),
    supabase.from("pulse_jobs").select("id, sheet_row_num, sheet_child_row_count").eq("id", GET_BETTER_STUDIO_10_JOB_ID).single(),
    supabase.from("pulse_jobs").select("id, customer_name, sheet_row_num, sheet_child_row_count").in("id", GET_BETTER_DISPLACED_JOBS.map((j) => j.id)),
  ]);
  if (fiveJobRes.error) throw fiveJobRes.error;
  if (studioJobRes.error) throw studioJobRes.error;
  if (displacedRes.error) throw displacedRes.error;

  const displacedMap = new Map((displacedRes.data || []).map((j) => [j.id, j]));
  for (const spec of GET_BETTER_DISPLACED_JOBS) {
    const row = displacedMap.get(spec.id);
    if (!row) throw new Error(`Get Better displaced job missing: ${spec.id} (${spec.customer})`);
    if (Number(row.sheet_row_num) !== spec.fromRow && Number(row.sheet_row_num) !== spec.toRow) {
      throw new Error(`Unexpected sheet_row_num for ${spec.customer}: got ${row.sheet_row_num}, expected ${spec.fromRow} (or already ${spec.toRow})`);
    }
  }

  const [fiveInvsRes, fivePerRes, studioInvsRes, studioPerRes] = await Promise.all([
    supabase.from("pulse_job_invoices").select("*").eq("job_id", GET_BETTER_FIVE_CREATE_JOB_ID).order("row_offset").order("slot_index"),
    supabase.from("pulse_retainer_periods").select("*").eq("job_id", GET_BETTER_FIVE_CREATE_JOB_ID).order("period_index"),
    supabase.from("pulse_job_invoices").select("*").eq("job_id", GET_BETTER_STUDIO_10_JOB_ID).order("row_offset").order("slot_index"),
    supabase.from("pulse_retainer_periods").select("*").eq("job_id", GET_BETTER_STUDIO_10_JOB_ID).order("period_index"),
  ]);
  if (fiveInvsRes.error) throw fiveInvsRes.error;
  if (fivePerRes.error) throw fivePerRes.error;
  if (studioInvsRes.error) throw studioInvsRes.error;
  if (studioPerRes.error) throw studioPerRes.error;

  const fiveInvs = fiveInvsRes.data || [];
  const fivePeriods = fivePerRes.data || [];
  const studioInvs = studioInvsRes.data || [];
  const studioPeriods = studioPerRes.data || [];

  const fiveDeleteInvs = fiveInvs.filter((x) => Number(x.row_offset) > 21);
  const fiveKeepInvs = fiveInvs.filter((x) => Number(x.row_offset) >= 1 && Number(x.row_offset) <= 21);
  const fiveDeletePeriods = fivePeriods.filter((p) => Number(p.period_index) >= 21);
  const fiveKeepPeriods = fivePeriods.filter((p) => Number(p.period_index) >= 0 && Number(p.period_index) <= 20);

  if (fiveKeepInvs.length !== 21 || fiveKeepPeriods.length !== 21) {
    throw new Error(`Unexpected Five Create LTD keep counts: invs=${fiveKeepInvs.length}, periods=${fiveKeepPeriods.length}`);
  }
  if (studioInvs.length !== 19 || studioPeriods.length !== 19) {
    throw new Error(`Unexpected Studio 10 counts: invs=${studioInvs.length}, periods=${studioPeriods.length}`);
  }

  const gbPlan = {
    fiveCreateTrimmedInvIds: fiveDeleteInvs.map((x) => x.id),
    fiveCreateTrimmedPeriodIds: fiveDeletePeriods.map((p) => p.id),
    fiveCreateUpdatedInvs: [],
    fiveCreateUpdatedPeriods: [],
    studioUpdatedInvs: [],
    studioUpdatedPeriods: [],
    displacedJobsToRestore: [],
  };

  for (const inv of fiveKeepInvs) {
    const off = Number(inv.row_offset);
    const target = addMonthsYmd(2026, 10, 12, off - 1);
    const stripped = stripEomonthSendDateFormulas(inv);
    if (Object.prototype.hasOwnProperty.call(stripped.custom_formulas, "fg:2")) {
      delete stripped.custom_formulas["fg:2"];
    }
    gbPlan.fiveCreateUpdatedInvs.push({
      id: inv.id,
      row_offset: off,
      oldSendDate: inv.send_date,
      newSendDate: target.sendDate,
      patch: {
        send_date: target.sendDate,
        raw_cells: buildUpdatedRawCells(inv.raw_cells, target.serial),
        custom_formulas: stripped.custom_formulas,
        field_formulas: stripped.field_formulas,
        semantic_formulas: stripped.semantic_formulas,
      },
    });
  }
  for (const per of fiveKeepPeriods) {
    const idx = Number(per.period_index);
    const target = addMonthsYmd(2026, 10, 12, idx);
    gbPlan.fiveCreateUpdatedPeriods.push({
      id: per.id,
      oldYm: per.period_ym,
      newYm: target.periodYm,
    });
  }
  for (const inv of studioInvs) {
    const off = Number(inv.row_offset);
    const target = addMonthsYmd(2027, 3, 1, off - 1);
    const stripped = stripEomonthSendDateFormulas(inv);
    if (Object.prototype.hasOwnProperty.call(stripped.custom_formulas, "fg:2")) {
      delete stripped.custom_formulas["fg:2"];
    }
    gbPlan.studioUpdatedInvs.push({
      id: inv.id,
      row_offset: off,
      oldSendDate: inv.send_date,
      newSendDate: target.sendDate,
      patch: {
        send_date: target.sendDate,
        raw_cells: buildUpdatedRawCells(inv.raw_cells, target.serial),
        custom_formulas: stripped.custom_formulas,
        field_formulas: stripped.field_formulas,
        semantic_formulas: stripped.semantic_formulas,
      },
    });
  }
  for (const per of studioPeriods) {
    const idx = Number(per.period_index);
    const target = addMonthsYmd(2027, 3, 1, idx);
    gbPlan.studioUpdatedPeriods.push({
      id: per.id,
      oldYm: per.period_ym,
      newYm: target.periodYm,
    });
  }
  for (const spec of GET_BETTER_DISPLACED_JOBS) {
    const row = displacedMap.get(spec.id);
    if (Number(row.sheet_row_num) !== spec.toRow) {
      gbPlan.displacedJobsToRestore.push(spec);
    }
  }

  // --------------------------------------------------------------------------
  // 2. Fleet scan for all remaining EOMONTH invoice send-date formulas
  // --------------------------------------------------------------------------
  const { data: allLiveInvoices, error: invFetchErr } = await fetchAllPagedRows(() =>
    supabase
      .from("pulse_job_invoices")
      .select("id, client_id, client_name, job_id, row_offset, slot_index, send_date, raw_cells, custom_formulas, field_formulas, semantic_formulas")
      .order("id")
  );
  if (invFetchErr) throw invFetchErr;

  const gbHandledInvIds = new Set([
    ...fiveInvs.map((x) => x.id),
    ...studioInvs.map((x) => x.id),
  ]);

  const remainingEomPatchesByClientId = new Map();
  for (const inv of allLiveInvoices || []) {
    const cl = clientById.get(inv.client_id);
    if (!cl) continue;
    if (gbHandledInvIds.has(inv.id)) continue;
    const stripped = stripEomonthSendDateFormulas(inv);
    if (!stripped.changed) continue;
    const trimmedSendDate = String(inv.send_date ?? "").trim();
    if (!trimmedSendDate) {
      throw new Error(`Refusing to strip EOMONTH formula on invoice ${inv.id} (${cl.client_name}) because send_date is blank.`);
    }
    const serial = parseSendDateToSerialIfPossible(trimmedSendDate);
    const rc2 = Array.isArray(inv.raw_cells) ? inv.raw_cells[2] : inv.raw_cells?.["2"];
    const nextRawCells =
      typeof rc2 === "string" && rc2.trim().startsWith("=")
        ? buildUpdatedRawCells(inv.raw_cells, serial ?? trimmedSendDate)
        : (rc2 === undefined || rc2 === null || rc2 === "")
          ? buildUpdatedRawCells(inv.raw_cells, serial ?? trimmedSendDate)
          : inv.raw_cells;
    if (!remainingEomPatchesByClientId.has(cl.id)) remainingEomPatchesByClientId.set(cl.id, []);
    remainingEomPatchesByClientId.get(cl.id).push({
      id: inv.id,
      job_id: inv.job_id,
      send_date: trimmedSendDate,
      oldCustom2: inv.custom_formulas?.["2"] || inv.field_formulas?.send_date || inv.semantic_formulas?.send_date || "",
      patch: {
        raw_cells: nextRawCells,
        custom_formulas: stripped.custom_formulas,
        field_formulas: stripped.field_formulas,
        semantic_formulas: stripped.semantic_formulas,
      },
    });
  }

  const touchedJobIds = new Set([
    GET_BETTER_FIVE_CREATE_JOB_ID,
    GET_BETTER_STUDIO_10_JOB_ID,
    ...GET_BETTER_DISPLACED_JOBS.map((j) => j.id),
  ]);
  for (const list of remainingEomPatchesByClientId.values()) {
    for (const p of list) {
      if (p.job_id) touchedJobIds.add(p.job_id);
    }
  }
  const { data: touchedJobsRows } = await supabase
    .from("pulse_jobs")
    .select("id, client_id, tab_type")
    .in("id", [...touchedJobIds]);
  const touchedTabsByClientId = new Map();
  for (const j of touchedJobsRows || []) {
    if (!touchedTabsByClientId.has(j.client_id)) touchedTabsByClientId.set(j.client_id, new Set());
    touchedTabsByClientId.get(j.client_id).add(String(j.tab_type || "").toLowerCase() === "pipeline" ? "Pipeline" : "Confirmed");
  }

  const perClientSummary = [];
  const touchedClientIds = new Set([gbClient.id, ...remainingEomPatchesByClientId.keys()]);
  for (const cid of touchedClientIds) {
    const cl = clientById.get(cid);
    const extraPatches = remainingEomPatchesByClientId.get(cid) || [];
    perClientSummary.push({
      clientName: cl.client_name,
      bridgeMode: cl.metadata?.sheet_bridge_mode || "off",
      tabsToRepack: [...(touchedTabsByClientId.get(cid) || [])],
      extraEomInvoicesToStrip: extraPatches.length,
      extraSample: extraPatches.slice(0, 3).map((x) => ({ id: x.id, sd: x.send_date, oldF: x.oldCustom2, keptOtherFormulas: x.patch.custom_formulas })),
      ...(cid === gbClient.id ? {
        getBetterRepair: {
          fiveCreateTrimmedChildRows: gbPlan.fiveCreateTrimmedInvIds.length,
          fiveCreateUpdatedDates: gbPlan.fiveCreateUpdatedInvs.length,
          studioUpdatedDates: gbPlan.studioUpdatedInvs.length,
          displacedJobsRestored: gbPlan.displacedJobsToRestore.map((d) => `${d.customer} (${d.fromRow}->${d.toRow})`),
        },
      } : {}),
    });
  }

  if (!apply) {
    console.log(JSON.stringify({ mode: "dry-run", perClientSummary }, null, 2));
    return;
  }

  // --------------------------------------------------------------------------
  // 3. Apply Get Better repairs
  // --------------------------------------------------------------------------
  if (gbPlan.fiveCreateTrimmedInvIds.length > 0) {
    const { error } = await supabase.from("pulse_job_invoices").delete().in("id", gbPlan.fiveCreateTrimmedInvIds).eq("client_id", gbClient.id);
    if (error) throw error;
  }
  if (gbPlan.fiveCreateTrimmedPeriodIds.length > 0) {
    const { error } = await supabase.from("pulse_retainer_periods").delete().in("id", gbPlan.fiveCreateTrimmedPeriodIds).eq("client_id", gbClient.id);
    if (error) throw error;
  }
  {
    const { error } = await supabase.from("pulse_jobs").update({ sheet_child_row_count: 21 }).eq("id", GET_BETTER_FIVE_CREATE_JOB_ID).eq("client_id", gbClient.id);
    if (error) throw error;
  }

  for (const u of [...gbPlan.fiveCreateUpdatedInvs, ...gbPlan.studioUpdatedInvs]) {
    const { error } = await supabase.from("pulse_job_invoices").update(u.patch).eq("id", u.id).eq("client_id", gbClient.id);
    if (error) throw error;
  }
  for (const p of [...gbPlan.fiveCreateUpdatedPeriods, ...gbPlan.studioUpdatedPeriods]) {
    const { error } = await supabase.from("pulse_retainer_periods").update({ period_ym: p.newYm }).eq("id", p.id).eq("client_id", gbClient.id);
    if (error) throw error;
  }
  for (const spec of gbPlan.displacedJobsToRestore) {
    const { error } = await supabase.from("pulse_jobs").update({ sheet_row_num: spec.toRow }).eq("id", spec.id).eq("client_id", gbClient.id);
    if (error) throw error;
  }
  // Clear stale bridge layout rows for repaired Get Better jobs so repack writes exact rows cleanly
  const gbClearJobIds = [
    GET_BETTER_FIVE_CREATE_JOB_ID,
    GET_BETTER_STUDIO_10_JOB_ID,
    ...GET_BETTER_DISPLACED_JOBS.map((j) => j.id),
  ];
  await supabase.from("pulse_sheet_bridge_layout_map").delete().eq("client_id", gbClient.id).in("entity_id", gbClearJobIds);
  await supabase.from("pulse_sheet_bridge_layout_map").delete().eq("client_id", gbClient.id).in("parent_entity_id", gbClearJobIds);

  // --------------------------------------------------------------------------
  // 4. Apply remaining EOMONTH strips across all live clients
  // --------------------------------------------------------------------------
  for (const [cid, list] of remainingEomPatchesByClientId.entries()) {
    for (const item of list) {
      const { error } = await supabase.from("pulse_job_invoices").update(item.patch).eq("id", item.id).eq("client_id", cid);
      if (error) throw error;
    }
  }

  // --------------------------------------------------------------------------
  // 5. Repack layout maps, recompute, and sync Google Sheet Bridge per client
  // --------------------------------------------------------------------------
  const applyResults = [];
  for (const cid of touchedClientIds) {
    const cl = clientById.get(cid);
    invalidateSheetContextCache(cl.client_name);
    invalidateMasterEngineCache(cl.client_name, "client");
    const ctx = await resolveSupabaseSheetContext({ clientName: cl.client_name });
    const tabs = [...(touchedTabsByClientId.get(cid) || ["Confirmed"])];
    const repackRes = await repackClientBridgeLayoutMap(ctx, {
      tabNames: tabs,
      recompute: false,
      autoRecordInsertOps: false,
    });
    const calcRes = await recalculateClientPureRelational({
      clientId: cl.id,
      clientName: cl.client_name,
      persist: true,
    });
    invalidateMasterEngineCache(cl.client_name, "client", null, { invalidateSheetContext: false });
    const bridgeRes = await checkAndSyncClientSheetBridge(cl.client_name, {
      direction: "both",
      force: true,
    });
    applyResults.push({
      clientName: cl.client_name,
      repackSuccess: repackRes?.success,
      repackedJobs: repackRes?.repackedJobs,
      calcPersisted: Boolean(calcRes?.success !== false),
      bridgeSummary: bridgeRes?.summary || null,
      bridgeSkipped: Boolean(bridgeRes?.skipped),
      bridgeError: bridgeRes?.error || bridgeRes?.reason || null,
    });
  }

  console.log(JSON.stringify({ mode: "apply", perClientSummary, applyResults }, null, 2));
}

run()
  .then(() => process.exit(0))
  .catch((err) => {
    console.error(err);
    process.exit(1);
  });
