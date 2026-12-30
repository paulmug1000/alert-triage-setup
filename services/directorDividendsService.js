// @ts-check
/**
 * ============================================================================
 * PHASE 5 (0077) — PER-DIRECTOR DIVIDEND SCHEDULES SERVICE
 * (`services/directorDividendsService.js`)
 * ============================================================================
 * Manages named per-director dividend schedules & monthly items and compiles
 * them deterministically into `pulse_outgoing_items` Row 118 (and Row 119
 * when multiple directors have time-varying delivery % blends).
 *
 * Pre-migration safe: degrades cleanly to
 * `pulse_outgoing_items.raw_scalars._directorDividendSchedules` until `0077`
 * DDL is applied in Supabase.
 *
 * Strictly server-only (`AGENTS.md` Rules 13, 14, 15). Zero `sheetsClient` imports.
 * ============================================================================
 */

import crypto from "node:crypto";
import { getSupabaseAdmin } from "./supabaseClient.js";
import { resolveSupabaseSheetContext, commitDirectRelationalProjectionToEngine_ } from "./masterEngineService.js";
import {
  checkEmployeeTermsAndDividendsSchemaStatus,
  loadClientDirectorDividendsBundle,
} from "./employeeTermsAndDividendsSchemaStatus.js";
import { loadClientYmLookups_ } from "./relationalWorkspaceService.js";
import { convertYmMapToColMap, splitEntityFormulasAndNotes } from "./phase8BridgeLayoutService.js";
import { loadTenantKeyInfo, computeFyCalendar } from "./tenantKeyInfoService.js";
import { syncAlignedBudgetSalariesFromLive } from "./budgetSalarySyncService.js";
import { invalidatePmaClientCache } from "./cacheService.js";
import { sanitizeFormulaInput } from "./userPermissions.js";
import {
  VALID_DIVIDEND_FREQUENCIES,
  VALID_DIVIDEND_STATUSES,
  compileDirectorDividendSchedules,
  generateScheduleMonthlyItems,
  parseDeliveryFractionSafe,
} from "../utils/employeeTermsEngine.js";

if (typeof window !== "undefined") {
  throw new Error(
    "SECURITY VIOLATION: services/directorDividendsService.js must never run in browser code."
  );
}

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const YM_RE = /^\d{4}-\d{2}$/;
const round2 = (n) => Math.round((Number(n) || 0) * 100) / 100;

/**
 * @param {string} msg
 * @param {number} statusCode
 */
function makeErr_(msg, statusCode = 400) {
  const err = new Error(msg);
  /** @type {any} */ (err).statusCode = statusCode;
  return err;
}

/**
 * @param {{ clientId?: string, clientName?: string }} params
 */
async function resolveCtx_({ clientId = "", clientName = "" }) {
  const sbCtx = await resolveSupabaseSheetContext({
    clientId: String(clientId || "").trim() || undefined,
    clientName: String(clientName || "").trim() || undefined,
  });
  if (!sbCtx?.clientId) throw makeErr_("Client workspace not found.", 404);
  return sbCtx;
}

/**
 * @param {{ clientId: string, clientName?: string }} params
 */
export async function getClientDirectorDividends({ clientId, clientName = "" }) {
  const sbCtx = await resolveCtx_({ clientId, clientName });
  const supabase = getSupabaseAdmin();
  const [tki, outRes] = await Promise.all([
    loadTenantKeyInfo(sbCtx.clientId, { supabase }).catch(() => null),
    supabase
      .from("pulse_outgoing_items")
      .select("id, sheet_row_num, section, name, delivery_pct, monthly_ym_amounts, raw_scalars")
      .eq("client_id", sbCtx.clientId)
      .or("section.eq.dividend,sheet_row_num.in.(118,119)")
      .range(0, 20),
  ]);
  const bundle = await loadClientDirectorDividendsBundle(supabase, sbCtx.clientId, {
    outgoingItems: outRes.data || [],
  });
  const fyCount = Math.max(3, Number(tki?.fy_count || tki?.key_info_extra?.fy_count || 3) || 3);
  const fyCal = tki?.fy_start_date ? computeFyCalendar(tki.fy_start_date, { fyCount }) : null;
  const horizonYms = (fyCal?.months || []).map((m) => m.ym).filter(Boolean);
  const compiled = compileDirectorDividendSchedules({
    schedules: bundle.schedules,
    items: bundle.items,
    horizonYms,
    currencySymbol: tki?.currency_symbol || "£",
  });

  /** @type {Record<string, any[]>} */
  const itemsByScheduleId = {};
  for (const s of bundle.schedules) {
    if (s?.id) itemsByScheduleId[String(s.id)] = bundle.itemsByScheduleId.get(String(s.id)) || [];
  }

  return {
    success: true,
    dividendsTablesReady: bundle.dividendsTablesReady,
    schedules: bundle.schedules,
    itemsByScheduleId,
    compiled,
    horizonYms,
  };
}

/**
 * Deterministically compiles all active `pulse_director_dividend_schedules` +
 * `pulse_director_dividend_items` onto `pulse_outgoing_items` Row 118 (and Row 119
 * when delivery % varies across months).
 * @param {{
 *   supabase: any,
 *   sbCtx: any,
 *   alsoSyncBudget?: boolean,
 *   userEmail?: string,
 *   skipCommit?: boolean,
 * }} params
 */
export async function compileAndPersistDirectorDividendsToOutgoings({
  supabase,
  sbCtx,
  alsoSyncBudget = true,
  userEmail = "",
  skipCommit = false,
}) {
  const [tki, ymLookups, outRes] = await Promise.all([
    loadTenantKeyInfo(sbCtx.clientId, { supabase }).catch(() => null),
    loadClientYmLookups_(sbCtx, supabase),
    supabase
      .from("pulse_outgoing_items")
      .select("*")
      .eq("client_id", sbCtx.clientId)
      .in("sheet_row_num", [118, 119])
      .range(0, 10),
  ]);
  const outRows = Array.isArray(outRes.data) ? outRes.data : [];
  const ex118 = outRows.find((r) => Number(r.sheet_row_num) === 118) || null;
  const ex119 = outRows.find((r) => Number(r.sheet_row_num) === 119) || null;

  const bundle = await loadClientDirectorDividendsBundle(supabase, sbCtx.clientId, {
    outgoingItems: outRows,
  });
  const fyCount = Math.max(3, Number(tki?.fy_count || tki?.key_info_extra?.fy_count || 3) || 3);
  const fyCal = tki?.fy_start_date ? computeFyCalendar(tki.fy_start_date, { fyCount }) : null;
  const horizonYms = (fyCal?.months || []).map((m) => m.ym).filter(Boolean);
  const compiled = compileDirectorDividendSchedules({
    schedules: bundle.schedules,
    items: bundle.items,
    horizonYms,
    currencySymbol: tki?.currency_symbol || "£",
  });

  const persistRow_ = async (rowNum, exRow, spec) => {
    const monthlyYm = spec ? { ...spec.monthlyYmAmounts } : {};
    const monthlyAmounts = convertYmMapToColMap(monthlyYm, ymLookups.Outgoings.ymToCol);
    const cellNotes = {};
    const customFormulas = {};
    if (spec?.notesByYm) {
      for (const [ym, note] of Object.entries(spec.notesByYm)) {
        const cIdx = ymLookups.Outgoings.ymToCol.get(ym);
        if (Number.isInteger(cIdx) && note) cellNotes[String(cIdx)] = String(note);
      }
    }
    if (spec?.fieldFormulasByYm) {
      for (const [ym, fStr] of Object.entries(spec.fieldFormulasByYm)) {
        const cIdx = ymLookups.Outgoings.ymToCol.get(ym);
        if (Number.isInteger(cIdx) && typeof fStr === "string" && fStr.startsWith("=")) {
          customFormulas[String(cIdx)] = fStr;
        }
      }
    }
    const split = splitEntityFormulasAndNotes({
      entityType: "outgoing_item",
      record: {
        custom_formulas: customFormulas,
        cell_notes: cellNotes,
        field_formulas: {},
        field_notes: {},
      },
      tabName: "Outgoings",
      colToYm: ymLookups.Outgoings.colToYm,
    });
    if (spec?.fieldFormulasByYm) {
      for (const [ym, fStr] of Object.entries(spec.fieldFormulasByYm)) {
        if (typeof fStr === "string" && fStr.startsWith("=")) {
          split.fieldFormulas[`ym:${ym}`] = fStr;
        }
      }
    }
    const rawScalars =
      exRow?.raw_scalars && typeof exRow.raw_scalars === "object"
        ? { ...exRow.raw_scalars }
        : { 1: "No", 2: "Curr", 3: "Curr" };
    rawScalars["0"] = spec ? spec.name : "";
    rawScalars["1"] = rawScalars["1"] || "No";
    rawScalars["2"] = rawScalars["2"] || "Curr";
    rawScalars["3"] = rawScalars["3"] || "Curr";
    rawScalars["4"] = spec ? spec.deliveryPct : "";

    const sumFy = (startC, endC) => {
      let s = 0;
      for (let c = startC; c <= endC; c++) s += Number(monthlyAmounts[String(c)] || 0);
      return round2(s);
    };
    const fyTotals = {
      19: sumFy(6, 17),
      34: sumFy(21, 32),
      49: sumFy(36, 47),
    };
    for (let f = 3; f < fyCount; f++) {
      let s = 0;
      for (let m = 0; m < 12; m++) {
        const ym = horizonYms[f * 12 + m];
        if (ym && monthlyYm[ym] !== undefined) s += Number(monthlyYm[ym] || 0);
      }
      if (Math.abs(s) > 0.005) fyTotals[`fy:${f + 1}`] = round2(s);
    }

    const payload = {
      client_id: sbCtx.clientId,
      client_name: sbCtx.clientName,
      section: "dividend",
      sort_order: rowNum,
      sheet_row_num: rowNum,
      name: spec ? spec.name : "",
      vat_applicable: "No",
      invoice_timing: "Curr",
      payment_timing: "Curr",
      delivery_pct: spec ? spec.deliveryPct : 0,
      is_hidden: false,
      is_system_row: false,
      monthly_amounts: monthlyAmounts,
      monthly_ym_amounts: monthlyYm,
      fy_totals: fyTotals,
      raw_scalars: rawScalars,
      custom_formulas: customFormulas,
      cell_notes: cellNotes,
      field_formulas: split.fieldFormulas,
      field_notes: split.fieldNotes,
    };

    if (exRow?.id) {
      const { error } = await supabase
        .from("pulse_outgoing_items")
        .update(payload)
        .eq("client_id", sbCtx.clientId)
        .eq("id", exRow.id);
      if (error) throw makeErr_(`Failed updating Outgoings dividend row ${rowNum}: ${error.message}`, 500);
    } else if (spec) {
      const { error } = await supabase.from("pulse_outgoing_items").insert(payload);
      if (error) throw makeErr_(`Failed inserting Outgoings dividend row ${rowNum}: ${error.message}`, 500);
    }
  };

  if (bundle.schedules.length > 0) {
    await persistRow_(118, ex118, compiled.row118);
    if (compiled.row119) {
      await persistRow_(119, ex119, compiled.row119);
    } else if (ex119?.id) {
      const { error: delErr } = await supabase
        .from("pulse_outgoing_items")
        .delete()
        .eq("client_id", sbCtx.clientId)
        .eq("id", ex119.id);
      if (delErr) throw makeErr_(`Failed clearing dividend row 119: ${delErr.message}`, 500);
    }
  } else {
    // All schedules deleted: zero out rows 118 & 119 cleanly
    if (ex118?.id) {
      await persistRow_(118, ex118, {
        name: "Div in lieu of salary",
        deliveryPct: 0,
        monthlyYmAmounts: {},
        fieldFormulasByYm: {},
        notesByYm: {},
      });
    }
    if (ex119?.id) {
      const { error: delErr } = await supabase
        .from("pulse_outgoing_items")
        .delete()
        .eq("client_id", sbCtx.clientId)
        .eq("id", ex119.id);
      if (delErr) throw makeErr_(`Failed clearing dividend row 119: ${delErr.message}`, 500);
    }
  }

  if (alsoSyncBudget) {
    await syncAlignedBudgetSalariesFromLive(supabase, sbCtx.clientId, {
      clientName: sbCtx.clientName,
      userEmail: userEmail || "user",
    }).catch(() => null);
  }

  if (!skipCommit) {
    await commitDirectRelationalProjectionToEngine_(sbCtx, ["Outgoings"], {
      deferComparisonRecompute: true,
      notesChangedTabs: ["Outgoings"],
    });
  }

  await invalidatePmaClientCache(sbCtx.clientSheetId, sbCtx.masterSheetId, [
    "salaries",
    "outgoings",
    "budget",
    "views",
    "dashboard",
    "performance",
    "cash",
  ]).catch(() => null);

  return compiled;
}

/**
 * Creates or updates a director dividend schedule (and optionally generates/upserts items).
 * @param {{
 *   clientId: string,
 *   clientName?: string,
 *   scheduleId?: string | null,
 *   scheduleData: Record<string, any>,
 *   items?: any[] | null,
 *   generateSchedule?: boolean,
 *   alsoSyncBudget?: boolean,
 *   sessionUser?: any,
 * }} params
 */
export async function saveDirectorDividendSchedule({
  clientId,
  clientName = "",
  scheduleId = null,
  scheduleData = {},
  items = null,
  generateSchedule = false,
  alsoSyncBudget = true,
  sessionUser = null,
}) {
  const sbCtx = await resolveCtx_({ clientId, clientName });
  const supabase = getSupabaseAdmin();

  const directorName = sanitizeFormulaInput(
    String(scheduleData.director_name ?? scheduleData.directorName ?? "").trim()
  ).slice(0, 150);
  if (!directorName) throw makeErr_("Director name is required.", 400);

  const empIdRaw = String(scheduleData.employee_id ?? scheduleData.employeeId ?? "").trim();
  let employeeId = null;
  if (empIdRaw) {
    if (!UUID_RE.test(empIdRaw)) throw makeErr_("Invalid linked employee identifier.", 400);
    const { data: empCheck } = await supabase
      .from("pulse_employees")
      .select("id")
      .eq("client_id", sbCtx.clientId)
      .eq("id", empIdRaw)
      .maybeSingle();
    if (!empCheck?.id) throw makeErr_("Linked employee not found in this workspace.", 404);
    employeeId = empCheck.id;
  }

  const deliveryPct = parseDeliveryFractionSafe(scheduleData.delivery_pct ?? scheduleData.deliveryPct, 0);
  const freqRaw = String(scheduleData.frequency || "monthly").trim().toLowerCase();
  const frequency = VALID_DIVIDEND_FREQUENCIES.has(freqRaw) ? freqRaw : "monthly";
  const defaultAmount = Number(String(scheduleData.default_amount ?? scheduleData.defaultAmount ?? 0).replace(/[£$€,\s]/g, ""));
  if (!Number.isFinite(defaultAmount) || defaultAmount < 0 || defaultAmount > 10_000_000) {
    throw makeErr_("Default dividend amount must be between 0 and 10,000,000.", 400);
  }
  const startYm = String(scheduleData.start_ym ?? scheduleData.startYm ?? "").trim();
  const endYm = String(scheduleData.end_ym ?? scheduleData.endYm ?? "").trim();
  if (startYm && !YM_RE.test(startYm)) throw makeErr_("Start month must be YYYY-MM.", 400);
  if (endYm && !YM_RE.test(endYm)) throw makeErr_("End month must be YYYY-MM.", 400);
  if (startYm && endYm && endYm < startYm) throw makeErr_("End month cannot be before start month.", 400);
  const isActive = scheduleData.is_active !== false && scheduleData.isActive !== false;
  const notes = sanitizeFormulaInput(String(scheduleData.notes || "").trim()).slice(0, 500);
  const createdBy = String(sessionUser?.email || "user").trim().slice(0, 120);

  if (Array.isArray(items) && items.length > 360) {
    throw makeErr_("Too many dividend schedule items (max 360).", 400);
  }

  const [schemaSt, tki] = await Promise.all([
    checkEmployeeTermsAndDividendsSchemaStatus({ supabase }),
    loadTenantKeyInfo(sbCtx.clientId, { supabase }).catch(() => null),
  ]);
  const fyCount = Math.max(3, Number(tki?.fy_count || tki?.key_info_extra?.fy_count || 3) || 3);
  const fyCal = tki?.fy_start_date ? computeFyCalendar(tki.fy_start_date, { fyCount }) : null;
  const horizonYms = (fyCal?.months || []).map((m) => m.ym).filter(Boolean);

  const resolvedItemsInput = (() => {
    if (Array.isArray(items) && items.length > 0) return items;
    if (generateSchedule) {
      return generateScheduleMonthlyItems(
        {
          frequency,
          default_amount: defaultAmount,
          delivery_pct: deliveryPct,
          start_ym: startYm,
          end_ym: endYm,
        },
        horizonYms
      );
    }
    return null;
  })();

  let savedSchedId = scheduleId && UUID_RE.test(String(scheduleId)) ? String(scheduleId) : null;

  if (schemaSt.dividendsTablesReady) {
    const schedPayload = {
      client_id: sbCtx.clientId,
      client_name: sbCtx.clientName,
      director_name: directorName,
      employee_id: employeeId,
      delivery_pct: Number(deliveryPct.toFixed(6)),
      frequency,
      default_amount: round2(defaultAmount),
      start_ym: startYm,
      end_ym: endYm,
      is_active: isActive,
      notes,
      created_by: createdBy,
    };

    if (savedSchedId) {
      const { error: updErr } = await supabase
        .from("pulse_director_dividend_schedules")
        .update(schedPayload)
        .eq("client_id", sbCtx.clientId)
        .eq("id", savedSchedId);
      if (updErr) throw makeErr_(`Failed updating dividend schedule: ${updErr.message}`, 500);
    } else {
      const { data: inserted, error: insErr } = await supabase
        .from("pulse_director_dividend_schedules")
        .insert(schedPayload)
        .select("id")
        .single();
      if (insErr) throw makeErr_(`Failed creating dividend schedule: ${insErr.message}`, 500);
      savedSchedId = inserted?.id || null;
    }

    if (savedSchedId && resolvedItemsInput) {
      if (generateSchedule) {
        const { error: clearErr } = await supabase
          .from("pulse_director_dividend_items")
          .delete()
          .eq("client_id", sbCtx.clientId)
          .eq("schedule_id", savedSchedId)
          .eq("status", "planned");
        if (clearErr) throw makeErr_(`Failed resetting planned dividend items: ${clearErr.message}`, 500);
      }

      const upserts = [];
      for (const it of resolvedItemsInput) {
        const ym = String(it?.period_ym ?? it?.periodYm ?? "").trim();
        if (!YM_RE.test(ym)) continue;
        const amt = Number(String(it?.amount ?? 0).replace(/[£$€,\s]/g, ""));
        if (!Number.isFinite(amt) || amt < 0 || amt > 10_000_000) continue;
        const stRaw = String(it?.status || "planned").trim().toLowerCase();
        upserts.push({
          client_id: sbCtx.clientId,
          client_name: sbCtx.clientName,
          schedule_id: savedSchedId,
          period_ym: ym,
          amount: round2(amt),
          delivery_pct: Number(
            parseDeliveryFractionSafe(it?.delivery_pct ?? it?.deliveryPct ?? deliveryPct, deliveryPct).toFixed(6)
          ),
          status: VALID_DIVIDEND_STATUSES.has(stRaw) ? stRaw : "planned",
          notes: sanitizeFormulaInput(String(it?.notes || "").trim()).slice(0, 300),
        });
      }
      if (upserts.length > 0) {
        const { error: itemErr } = await supabase
          .from("pulse_director_dividend_items")
          .upsert(upserts, { onConflict: "client_id,schedule_id,period_ym" });
        if (itemErr) throw makeErr_(`Failed saving dividend schedule items: ${itemErr.message}`, 500);
      }
    }
  } else {
    // Pre-0077 fallback on Outgoings row 118 raw_scalars._directorDividendSchedules
    const { data: ex118 } = await supabase
      .from("pulse_outgoing_items")
      .select("id, raw_scalars")
      .eq("client_id", sbCtx.clientId)
      .eq("sheet_row_num", 118)
      .maybeSingle();
    const rawScalars = ex118?.raw_scalars && typeof ex118.raw_scalars === "object" ? { ...ex118.raw_scalars } : {};
    const fb = rawScalars._directorDividendSchedules && typeof rawScalars._directorDividendSchedules === "object"
      ? {
          schedules: Array.isArray(rawScalars._directorDividendSchedules.schedules) ? [...rawScalars._directorDividendSchedules.schedules] : [],
          items: Array.isArray(rawScalars._directorDividendSchedules.items) ? [...rawScalars._directorDividendSchedules.items] : [],
        }
      : { schedules: [], items: [] };

    if (!savedSchedId) savedSchedId = crypto.randomUUID();
    const schedObj = {
      id: savedSchedId,
      client_id: sbCtx.clientId,
      client_name: sbCtx.clientName,
      director_name: directorName,
      employee_id: employeeId,
      delivery_pct: Number(deliveryPct.toFixed(6)),
      frequency,
      default_amount: round2(defaultAmount),
      start_ym: startYm,
      end_ym: endYm,
      is_active: isActive,
      notes,
      metadata: {},
    };
    const si = fb.schedules.findIndex((s) => String(s.id) === savedSchedId);
    if (si >= 0) fb.schedules[si] = { ...fb.schedules[si], ...schedObj };
    else fb.schedules.push(schedObj);

    if (resolvedItemsInput) {
      if (generateSchedule) {
        fb.items = fb.items.filter(
          (i) => !(String(i.schedule_id) === savedSchedId && i.status === "planned")
        );
      }
      for (const it of resolvedItemsInput) {
        const ym = String(it?.period_ym ?? it?.periodYm ?? "").trim();
        if (!YM_RE.test(ym)) continue;
        const amt = round2(Number(String(it?.amount ?? 0).replace(/[£$€,\s]/g, "")) || 0);
        const stRaw = String(it?.status || "planned").trim().toLowerCase();
        const nextIt = {
          id: crypto.randomUUID(),
          schedule_id: savedSchedId,
          period_ym: ym,
          amount: amt,
          delivery_pct: Number(
            parseDeliveryFractionSafe(it?.delivery_pct ?? it?.deliveryPct ?? deliveryPct, deliveryPct).toFixed(6)
          ),
          status: VALID_DIVIDEND_STATUSES.has(stRaw) ? stRaw : "planned",
          notes: sanitizeFormulaInput(String(it?.notes || "").trim()).slice(0, 300),
        };
        const ii = fb.items.findIndex((x) => String(x.schedule_id) === savedSchedId && x.period_ym === ym);
        if (ii >= 0) fb.items[ii] = nextIt;
        else fb.items.push(nextIt);
      }
    }
    rawScalars._directorDividendSchedules = fb;
    if (ex118?.id) {
      const { error: updErr } = await supabase
        .from("pulse_outgoing_items")
        .update({ raw_scalars: rawScalars })
        .eq("client_id", sbCtx.clientId)
        .eq("id", ex118.id);
      if (updErr) throw makeErr_(`Failed saving fallback dividend schedule: ${updErr.message}`, 500);
    } else {
      const { error: insErr } = await supabase.from("pulse_outgoing_items").insert({
        client_id: sbCtx.clientId,
        client_name: sbCtx.clientName,
        section: "dividend",
        sort_order: 118,
        sheet_row_num: 118,
        name: directorName,
        vat_applicable: "No",
        invoice_timing: "Curr",
        payment_timing: "Curr",
        delivery_pct: Number(deliveryPct.toFixed(6)),
        raw_scalars: rawScalars,
      });
      if (insErr) throw makeErr_(`Failed inserting fallback dividend schedule row: ${insErr.message}`, 500);
    }
  }

  const compiled = await compileAndPersistDirectorDividendsToOutgoings({
    supabase,
    sbCtx,
    alsoSyncBudget,
    userEmail: createdBy,
  });

  const latest = await getClientDirectorDividends({ clientId: sbCtx.clientId, clientName: sbCtx.clientName });
  return {
    ...latest,
    scheduleId: savedSchedId,
    compiled,
    message: "Director dividend schedule saved.",
  };
}

/**
 * Updates a single monthly dividend item cell (or batch) and recompiles `Outgoings` R118–R119.
 * @param {{
 *   clientId: string,
 *   clientName?: string,
 *   scheduleId: string,
 *   periodYm: string,
 *   amount: number | string,
 *   status?: string,
 *   notes?: string,
 *   alsoSyncBudget?: boolean,
 *   sessionUser?: any,
 * }} params
 */
export async function saveDirectorDividendItemCell({
  clientId,
  clientName = "",
  scheduleId,
  periodYm,
  amount,
  status = "planned",
  notes = "",
  alsoSyncBudget = true,
  sessionUser = null,
}) {
  if (!scheduleId || !YM_RE.test(String(periodYm || "").trim())) {
    throw makeErr_("Valid scheduleId and periodYm (YYYY-MM) are required.", 400);
  }
  const sbCtx = await resolveCtx_({ clientId, clientName });
  const supabase = getSupabaseAdmin();
  const cleanYm = String(periodYm).trim();
  const cleanAmt = Number(String(amount ?? 0).replace(/[£$€,\s]/g, ""));
  if (!Number.isFinite(cleanAmt) || cleanAmt < 0 || cleanAmt > 10_000_000) {
    throw makeErr_("Dividend amount must be between 0 and 10,000,000.", 400);
  }
  const stRaw = String(status || "planned").trim().toLowerCase();
  const cleanStatus = VALID_DIVIDEND_STATUSES.has(stRaw) ? stRaw : "planned";
  const schemaSt = await checkEmployeeTermsAndDividendsSchemaStatus({ supabase });

  if (schemaSt.dividendsTablesReady) {
    const { data: sched, error: sErr } = await supabase
      .from("pulse_director_dividend_schedules")
      .select("id, delivery_pct")
      .eq("client_id", sbCtx.clientId)
      .eq("id", scheduleId)
      .maybeSingle();
    if (sErr) throw makeErr_(`Failed loading schedule: ${sErr.message}`, 500);
    if (!sched) throw makeErr_("Director dividend schedule not found.", 404);

    if (cleanAmt === 0) {
      const { error: delErr } = await supabase
        .from("pulse_director_dividend_items")
        .delete()
        .eq("client_id", sbCtx.clientId)
        .eq("schedule_id", scheduleId)
        .eq("period_ym", cleanYm);
      if (delErr) throw makeErr_(`Failed clearing dividend cell: ${delErr.message}`, 500);
    } else {
      const { error: upsErr } = await supabase
        .from("pulse_director_dividend_items")
        .upsert(
          {
            client_id: sbCtx.clientId,
            client_name: sbCtx.clientName,
            schedule_id: scheduleId,
            period_ym: cleanYm,
            amount: round2(cleanAmt),
            delivery_pct: sched.delivery_pct,
            status: cleanStatus,
            notes: sanitizeFormulaInput(String(notes || "").trim()).slice(0, 300),
          },
          { onConflict: "client_id,schedule_id,period_ym" }
        );
      if (upsErr) throw makeErr_(`Failed saving dividend cell: ${upsErr.message}`, 500);
    }
  } else {
    const { data: ex118 } = await supabase
      .from("pulse_outgoing_items")
      .select("id, raw_scalars")
      .eq("client_id", sbCtx.clientId)
      .eq("sheet_row_num", 118)
      .maybeSingle();
    if (!ex118?.id) throw makeErr_("Dividend schedule not found.", 404);
    const rawScalars = ex118.raw_scalars && typeof ex118.raw_scalars === "object" ? { ...ex118.raw_scalars } : {};
    const fb = rawScalars._directorDividendSchedules || { schedules: [], items: [] };
    const sched = (fb.schedules || []).find((s) => String(s.id) === String(scheduleId));
    if (!sched) throw makeErr_("Dividend schedule not found.", 404);
    fb.items = (fb.items || []).filter(
      (i) => !(String(i.schedule_id) === String(scheduleId) && i.period_ym === cleanYm)
    );
    if (cleanAmt > 0) {
      fb.items.push({
        id: crypto.randomUUID(),
        schedule_id: scheduleId,
        period_ym: cleanYm,
        amount: round2(cleanAmt),
        delivery_pct: sched.delivery_pct,
        status: cleanStatus,
        notes: sanitizeFormulaInput(String(notes || "").trim()).slice(0, 300),
      });
    }
    rawScalars._directorDividendSchedules = fb;
    const { error: updErr } = await supabase
      .from("pulse_outgoing_items")
      .update({ raw_scalars: rawScalars })
      .eq("client_id", sbCtx.clientId)
      .eq("id", ex118.id);
    if (updErr) throw makeErr_(`Failed saving fallback dividend cell: ${updErr.message}`, 500);
  }

  await compileAndPersistDirectorDividendsToOutgoings({
    supabase,
    sbCtx,
    alsoSyncBudget,
    userEmail: String(sessionUser?.email || "user"),
  });

  return getClientDirectorDividends({ clientId: sbCtx.clientId, clientName: sbCtx.clientName });
}

/**
 * Deletes a director dividend schedule (cascading monthly items) and recompiles Outgoings.
 * @param {{ clientId: string, clientName?: string, scheduleId: string, alsoSyncBudget?: boolean, sessionUser?: any }} params
 */
export async function deleteDirectorDividendSchedule({
  clientId,
  clientName = "",
  scheduleId,
  alsoSyncBudget = true,
  sessionUser = null,
}) {
  if (!scheduleId) throw makeErr_("scheduleId is required.", 400);
  const sbCtx = await resolveCtx_({ clientId, clientName });
  const supabase = getSupabaseAdmin();
  const schemaSt = await checkEmployeeTermsAndDividendsSchemaStatus({ supabase });

  if (schemaSt.dividendsTablesReady) {
    const { error: delErr } = await supabase
      .from("pulse_director_dividend_schedules")
      .delete()
      .eq("client_id", sbCtx.clientId)
      .eq("id", scheduleId);
    if (delErr) throw makeErr_(`Failed deleting dividend schedule: ${delErr.message}`, 500);
  } else {
    const { data: ex118 } = await supabase
      .from("pulse_outgoing_items")
      .select("id, raw_scalars")
      .eq("client_id", sbCtx.clientId)
      .eq("sheet_row_num", 118)
      .maybeSingle();
    if (ex118?.id) {
      const rawScalars = ex118.raw_scalars && typeof ex118.raw_scalars === "object" ? { ...ex118.raw_scalars } : {};
      const fb = rawScalars._directorDividendSchedules || { schedules: [], items: [] };
      fb.schedules = (fb.schedules || []).filter((s) => String(s.id) !== String(scheduleId));
      fb.items = (fb.items || []).filter((i) => String(i.schedule_id) !== String(scheduleId));
      rawScalars._directorDividendSchedules = fb;
      const { error: updErr } = await supabase
        .from("pulse_outgoing_items")
        .update({ raw_scalars: rawScalars })
        .eq("client_id", sbCtx.clientId)
        .eq("id", ex118.id);
      if (updErr) throw makeErr_(`Failed deleting fallback dividend schedule: ${updErr.message}`, 500);
    }
  }

  await compileAndPersistDirectorDividendsToOutgoings({
    supabase,
    sbCtx,
    alsoSyncBudget,
    userEmail: String(sessionUser?.email || "user"),
  });

  return getClientDirectorDividends({ clientId: sbCtx.clientId, clientName: sbCtx.clientName });
}

/**
 * When a client has exactly 1 active director dividend schedule and a user edits
 * Outgoings Row 118 directly in the compiled monthly grid, mirror changes into
 * `pulse_director_dividend_items` so both views stay synchronized.
 * @param {{ supabase: any, sbCtx: any, outgoingRow118: any }} params
 */
export async function syncSingleDirectorScheduleFromOutgoingsRow118_({ supabase, sbCtx, outgoingRow118 }) {
  if (!supabase || !sbCtx?.clientId || !outgoingRow118) return;
  const st = await checkEmployeeTermsAndDividendsSchemaStatus({ supabase }).catch(() => ({
    dividendsTablesReady: false,
  }));
  if (!st.dividendsTablesReady) return;
  const { data: scheds, error } = await supabase
    .from("pulse_director_dividend_schedules")
    .select("id, delivery_pct")
    .eq("client_id", sbCtx.clientId)
    .eq("is_active", true)
    .range(0, 10);
  if (error || !Array.isArray(scheds) || scheds.length !== 1) return;

  const sched = scheds[0];
  const delPct = parseDeliveryFractionSafe(outgoingRow118.delivery_pct, sched.delivery_pct);
  const { error: schedUpdErr } = await supabase
    .from("pulse_director_dividend_schedules")
    .update({ delivery_pct: Number(delPct.toFixed(6)) })
    .eq("client_id", sbCtx.clientId)
    .eq("id", sched.id);
  if (schedUpdErr) {
    console.warn(`[directorDividendsService] Single-schedule delivery_pct sync warning: ${schedUpdErr.message}`);
  }

  const existingItems = [];
  for (let from = 0; ; from += 1000) {
    const { data: page, error: pgErr } = await supabase
      .from("pulse_director_dividend_items")
      .select("id, period_ym, status, delivery_pct, notes")
      .eq("client_id", sbCtx.clientId)
      .eq("schedule_id", sched.id)
      .order("period_ym", { ascending: true })
      .order("id", { ascending: true })
      .range(from, from + 999);
    if (pgErr) throw new Error(`Failed loading dividend items: ${pgErr.message}`);
    const rows = Array.isArray(page) ? page : [];
    existingItems.push(...rows);
    if (rows.length < 1000) break;
  }
  const existingByYm = new Map();
  for (const it of existingItems) {
    if (it?.period_ym) existingByYm.set(String(it.period_ym), it);
  }

  const monthlyYm = { ...(outgoingRow118.monthly_ym_amounts || {}) };
  if (Object.keys(monthlyYm).length === 0 && outgoingRow118.monthly_amounts && typeof outgoingRow118.monthly_amounts === "object") {
    const { loadClientYmLookups_ } = await import("./relationalWorkspaceInputsService.js");
    const ymLookups = await loadClientYmLookups_(sbCtx, supabase).catch(() => null);
    const colToYm = ymLookups?.Outgoings?.colToYm || null;
    if (colToYm) {
      for (const [colKey, val] of Object.entries(outgoingRow118.monthly_amounts)) {
        const ym = colToYm.get(Number(colKey));
        if (ym && YM_RE.test(ym)) monthlyYm[ym] = val;
      }
    }
  }
  const upserts = [];
  const positiveYms = new Set();
  for (const [ym, rawVal] of Object.entries(monthlyYm)) {
    if (!YM_RE.test(ym)) continue;
    const amt = round2(Number(String(rawVal ?? 0).replace(/[£$€,\s]/g, "")) || 0);
    if (amt <= 0) continue;
    positiveYms.add(ym);
    const prev = existingByYm.get(ym);
    upserts.push({
      client_id: sbCtx.clientId,
      client_name: sbCtx.clientName,
      schedule_id: sched.id,
      period_ym: ym,
      amount: amt,
      delivery_pct: prev?.delivery_pct !== undefined && prev?.delivery_pct !== null ? Number(prev.delivery_pct) : Number(delPct.toFixed(6)),
      status: prev?.status && VALID_DIVIDEND_STATUSES.has(String(prev.status).toLowerCase()) ? String(prev.status).toLowerCase() : "planned",
      notes: typeof prev?.notes === "string" ? prev.notes : "",
    });
  }
  const deleteIds = (Array.isArray(existingItems) ? existingItems : [])
    .filter((it) => it?.id && YM_RE.test(String(it.period_ym || "")) && !positiveYms.has(String(it.period_ym)))
    .map((it) => it.id);
  if (deleteIds.length > 0) {
    const { error: delErr } = await supabase
      .from("pulse_director_dividend_items")
      .delete()
      .eq("client_id", sbCtx.clientId)
      .in("id", deleteIds);
    if (delErr) {
      console.warn(`[directorDividendsService] Single-schedule cleared items delete warning: ${delErr.message}`);
    }
  }
  if (upserts.length > 0) {
    const { error: itemErr } = await supabase
      .from("pulse_director_dividend_items")
      .upsert(upserts, { onConflict: "client_id,schedule_id,period_ym" });
    if (itemErr) {
      console.warn(`[directorDividendsService] Single-schedule items sync warning: ${itemErr.message}`);
    }
  }
}
