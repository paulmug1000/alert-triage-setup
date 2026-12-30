// @ts-check
/**
 * ============================================================================
 * PULSE PHASE 4 (0076) — VERBATIM RESTORATION OF INCREDIBBLE `Editorial work`
 *                        FROM GOOGLE DRIVE REVISION 14062
 * ============================================================================
 * Strictly defaults to `--dry-run` (read-only, zero DB/Sheet writes).
 * Pass `--apply` explicitly after confirming £0.00 drift and full UUID match.
 *
 * Usage:
 *   cd pulse-management-system
 *   node scripts/restore-incredibble-editorial-retainer.mjs --dry-run
 *   node scripts/restore-incredibble-editorial-retainer.mjs --apply
 * ============================================================================
 */

import fs from "node:fs";
import path from "node:path";
import crypto from "node:crypto";
import { toSheetDateFormat } from "../utils/helpers.js";
import { ymToStartEndDates } from "../utils/retainerLifecycleEngine.js";
import { parseJobDateToYmdParts } from "../utils/jobRecognitionScheduleEngine.js";

const CLIENT_NAME = "Incredibble";
const REVISION_ID = "14062";
const CANONICAL_JOB_ID = "2d24fa06-5c3f-4c84-b726-f451b85e30c0";
const ORPHAN_JOB_ID = "32c91fd9-0536-4cc9-b8d3-4efb5df1be79";
const SERIES_ID = "70d04366-1a6c-45dc-a8a8-fa8e78678c2f";
const BASE_REV = 4170;
const BASE_DC = 2250;
const DRIFT_TOL = 0.01;
const ROUND2 = (n) => Math.round((Number(n) || 0) * 100) / 100;

function loadEnvLocalIfNeeded() {
  if (process.env.SUPABASE_URL && process.env.SUPABASE_SERVICE_ROLE_KEY) return;
  const candidates = [
    path.join(process.cwd(), ".env.local"),
    path.join(process.cwd(), "pulse-management-system", ".env.local"),
  ];
  for (const envPath of candidates) {
    if (!fs.existsSync(envPath)) continue;
    const raw = fs.readFileSync(envPath, "utf8");
    for (const line of raw.split(/\r?\n/)) {
      const m = /^\s*([A-Z0-9_]+)\s*=\s*(.*)\s*$/.exec(line);
      if (!m) continue;
      let val = m[2].trim();
      if ((val.startsWith('"') && val.endsWith('"')) || (val.startsWith("'") && val.endsWith("'"))) {
        val = val.slice(1, -1);
      }
      if (!process.env[m[1]]) process.env[m[1]] = val;
    }
    break;
  }
}

function excelSerialToSheetDate_(val) {
  if (val === null || val === undefined || val === "") return "";
  if (typeof val === "number" && Number.isFinite(val) && val > 20000 && val < 90000) {
    const dt = new Date(Date.UTC(1899, 11, 30) + Math.round(val) * 86400000);
    return toSheetDateFormat(dt) || "";
  }
  return toSheetDateFormat(val) || String(val).trim();
}

function num_(val, fallback = 0) {
  if (val === null || val === undefined || val === "") return fallback;
  const n = Number(val);
  return Number.isFinite(n) ? n : fallback;
}

function compareCalcResults_(before, after) {
  let maxDiff = 0;
  let worstMetric = "";
  const cmpVec = (label, a, b) => {
    if (!Array.isArray(a) || !Array.isArray(b)) return;
    const len = Math.max(a.length, b.length);
    for (let i = 0; i < len; i++) {
      const va = Number(a[i]) || 0;
      const vb = Number(b[i]) || 0;
      const d = Math.abs(va - vb);
      if (d > maxDiff) {
        maxDiff = d;
        worstMetric = `${label}[${i}]: ${va.toFixed(2)} -> ${vb.toFixed(2)}`;
      }
    }
  };
  for (const [scope, bObj, aObj] of [
    ["perf", before?.performanceResult?.rows || {}, after?.performanceResult?.rows || {}],
    ["dash", before?.dashboardResult?.rows || {}, after?.dashboardResult?.rows || {}],
    ["cash", before?.cashResult?.rows || {}, after?.cashResult?.rows || {}],
    ["vat", before?.vatResult?.rows || {}, after?.vatResult?.rows || {}],
    ["outg", before?.outgoingsResult || {}, after?.outgoingsResult || {}],
  ]) {
    for (const k of Object.keys({ ...bObj, ...aObj })) {
      if (Array.isArray(bObj[k]) && Array.isArray(aObj[k]) && typeof (bObj[k][0] ?? aObj[k][0]) !== "object") {
        cmpVec(`${scope}.${k}`, bObj[k], aObj[k]);
      }
    }
  }
  return { maxDiff: ROUND2(maxDiff), worstMetric, ok: maxDiff <= DRIFT_TOL };
}

function normRefTail_(ref) {
  const s = String(ref || "").trim().toUpperCase();
  if (!s) return "";
  const m = s.match(/(\d{4,})$/);
  return m ? m[1].slice(-4) : s;
}

async function main() {
  loadEnvLocalIfNeeded();
  const apply = process.argv.includes("--apply");

  const [
    { fetchAllPagedRows, getSupabaseAdmin },
    { resolveSupabaseSheetContext },
    { getPrimaryRawGoogleClients },
    {
      loadPureRelationalInputs,
      runPureRelationalCalculation,
      markClientRelationalInputsDirty,
      recalculateClientPureRelational,
    },
    { repackClientBridgeLayoutMap },
    { pushSupabaseClientToSheet, verifyBridgedClientsParity },
    xlsxMod,
  ] = await Promise.all([
    import("../services/supabaseClient.js"),
    import("../services/masterEngineService.js"),
    import("../services/sheetsClient.js"),
    import("../services/calcEngine/pureRelationalCalcEngine.js"),
    import("../services/phase8BridgeLayoutService.js"),
    import("../services/clientSheetBridgeService.js"),
    import("xlsx"),
  ]);
  const XLSX = xlsxMod.default || xlsxMod;

  const supabase = getSupabaseAdmin();
  if (!supabase) throw new Error("Supabase admin client unavailable.");
  const ctx = await resolveSupabaseSheetContext({ clientName: CLIENT_NAME });
  if (!ctx?.clientId || !ctx?.clientSheetId) throw new Error("Incredibble context unavailable.");
  const { rawDrive, rawSheets } = getPrimaryRawGoogleClients();
  if (!rawDrive || !rawSheets) throw new Error("Google Drive/Sheets clients unavailable.");

  console.log(`[Restore Incredibble Editorial work] mode=${apply ? "APPLY" : "DRY-RUN"} revision=${REVISION_ID}`);

  // 1. Export Drive Revision 14062 in memory (cached under conversation scratch if present for fast dry-run -> apply)
  const cachePath = process.env.INCREDIBBLE_REV_CACHE_PATH || "";
  let buf;
  if (cachePath && fs.existsSync(cachePath)) {
    buf = fs.readFileSync(cachePath);
    console.log(`  Loaded cached revision ${REVISION_ID} (${buf.length} bytes)`);
  } else {
    const tokenRes = await rawDrive.context._options.auth.getAccessToken();
    const token = typeof tokenRes === "string" ? tokenRes : tokenRes?.token;
    const url = `https://docs.google.com/spreadsheets/export?id=${ctx.clientSheetId}&revision=${REVISION_ID}&exportFormat=xlsx`;
    let resp = await fetch(url, {
      headers: { Authorization: `Bearer ${token}` },
      redirect: "manual",
    });
    if (resp.status >= 300 && resp.status < 400) {
      const loc = resp.headers.get("location") || "";
      const nextUrl = loc ? new URL(loc, url) : null;
      const allowedHost =
        nextUrl &&
        nextUrl.protocol === "https:" &&
        (nextUrl.hostname === "docs.google.com" || nextUrl.hostname.endsWith(".googleusercontent.com"));
      if (!allowedHost) {
        throw new Error(`Blocked unexpected redirect host exporting revision ${REVISION_ID}: ${nextUrl?.hostname || "unknown"}`);
      }
      resp = await fetch(nextUrl.toString(), { redirect: "manual" });
    }
    if (!resp.ok) throw new Error(`Failed exporting revision ${REVISION_ID}: HTTP ${resp.status}`);
    buf = Buffer.from(await resp.arrayBuffer());
    if (cachePath) {
      fs.mkdirSync(path.dirname(cachePath), { recursive: true });
      fs.writeFileSync(cachePath, buf);
      console.log(`  Cached revision ${REVISION_ID} (${buf.length} bytes)`);
    }
  }
  const wb = XLSX.read(buf, { cellFormula: true, cellNF: true, cellDates: false });
  const ws = wb.Sheets["Confirmed"];
  if (!ws) throw new Error("Confirmed sheet missing in revision 14062.");
  const yondrI202Raw = wb.Sheets["Yondr"]?.["I202"]?.v;
  const yondrI202Val = Number.isFinite(Number(yondrI202Raw)) ? ROUND2(Number(yondrI202Raw)) : 1085;
  console.log(`  Yondr!I202 evaluated value from rev ${REVISION_ID}: £${yondrI202Val.toFixed(2)}`);

  const cellV = (r1, c0) => {
    const c = ws[XLSX.utils.encode_cell({ r: r1 - 1, c: c0 })];
    return c ? c.v ?? "" : "";
  };
  const cellF = (r1, c0) => {
    const c = ws[XLSX.utils.encode_cell({ r: r1 - 1, c: c0 })];
    return c && c.f ? `=${c.f}` : "";
  };

  // 2. Load current DB state for matching UUIDs & accounting refs
  const [
    { data: existingJob, error: ejErr },
    { data: existingSeries, error: esErr },
    { data: existingTiers, error: etErr },
    { data: existingPeriods, error: epErr },
    { data: existingInvs, error: eiErr },
    { data: existingExps, error: eeErr },
    { data: acctInvs, error: aiErr },
    inputs,
  ] = await Promise.all([
    supabase.from("pulse_jobs").select("*").eq("client_id", ctx.clientId).eq("id", CANONICAL_JOB_ID).single(),
    supabase.from("pulse_retainer_series").select("*").eq("client_id", ctx.clientId).eq("id", SERIES_ID).maybeSingle(),
    supabase.from("pulse_retainer_rate_tiers").select("*").eq("client_id", ctx.clientId).eq("retainer_series_id", SERIES_ID),
    supabase.from("pulse_retainer_periods").select("*").eq("client_id", ctx.clientId).eq("job_id", CANONICAL_JOB_ID),
    fetchAllPagedRows((from, to) =>
      supabase.from("pulse_job_invoices").select("*").eq("client_id", ctx.clientId).in("job_id", [CANONICAL_JOB_ID, ORPHAN_JOB_ID]).order("id", { ascending: true }).range(from, to)
    ),
    fetchAllPagedRows((from, to) =>
      supabase.from("pulse_job_expenses").select("*").eq("client_id", ctx.clientId).in("job_id", [CANONICAL_JOB_ID, ORPHAN_JOB_ID]).order("id", { ascending: true }).range(from, to)
    ),
    fetchAllPagedRows((from, to) =>
      supabase.from("accounting_invoices").select("invoice_number, issue_date, contact_name").eq("client_id", ctx.clientId).ilike("contact_name", "%Yondr%").order("id", { ascending: true }).range(from, to)
    ),
    loadPureRelationalInputs(supabase, ctx.clientId),
  ]);
  for (const [lbl, err] of [["job", ejErr], ["series", esErr], ["tiers", etErr], ["periods", epErr], ["invs", eiErr], ["exps", eeErr], ["acctInvs", aiErr]]) {
    if (err) throw new Error(`Failed loading ${lbl}: ${err.message}`);
  }

  const prevJobSeriesId = existingJob?.retainer_series_id && existingJob.retainer_series_id !== SERIES_ID
    ? existingJob.retainer_series_id
    : null;
  if (!existingSeries) {
    console.log(`  Series ${SERIES_ID} missing (job currently references ${existingJob?.retainer_series_id || "none"}) — will restore in --apply.`);
  }
  const baseTierId = (existingTiers || [])[0]?.id || "00000000-0000-4000-8000-0000000070d0";
  if (!(existingTiers || [])[0]?.id) {
    console.log(`  Rate tier missing for series ${SERIES_ID} — using synthetic ID for dry-run and will upsert baseline tier in --apply.`);
  }

  const fullRefByTail = new Map();
  for (const ai of acctInvs || []) {
    const tail = normRefTail_(ai.invoice_number);
    if (tail && String(ai.invoice_number || "").trim()) {
      fullRefByTail.set(tail, String(ai.invoice_number).trim());
    }
  }

  // 3. Parse R40..R72 into 29 monthly clusters verbatim
  const clusters = [];
  let cur = null;
  for (let r1 = 40; r1 <= 72; r1++) {
    const a = String(cellV(r1, 0) || "").trim();
    const b = String(cellV(r1, 1) || "").trim();
    const aj = String(cellV(r1, 35) || "").trim();
    if (!a && !b && !aj) continue;
    if (aj === "Retainer") {
      cur = { primaryRow1: r1, rows1: [r1] };
      clusters.push(cur);
    } else if (cur) {
      cur.rows1.push(r1);
    }
  }
  if (clusters.length !== 29) {
    throw new Error(`Expected 29 clusters in R40..R72 of rev ${REVISION_ID}, got ${clusters.length}`);
  }

  const existingPeriodByYm = new Map((existingPeriods || []).map((p) => [String(p.period_ym || "").trim(), p]));
  const availableInvs = [...(existingInvs || [])];
  const usedInvIds = new Set();
  const availableExps = [...(existingExps || [])];
  const usedExpIds = new Set();

  const matchExistingInv_ = (fullRef, amount, sendDate, status) => {
    const tail = normRefTail_(fullRef);
    if (tail) {
      const byRef = availableInvs.find((i) => !usedInvIds.has(i.id) && normRefTail_(i.invoice_ref) === tail);
      if (byRef) { usedInvIds.add(byRef.id); return byRef; }
    }
    const byAmtDate = availableInvs.find(
      (i) =>
        !usedInvIds.has(i.id) &&
        !String(i.invoice_ref || "").trim() &&
        Math.abs(num_(i.amount) - amount) < 0.02 &&
        String(i.send_date || "").trim() === sendDate
    );
    if (byAmtDate) { usedInvIds.add(byAmtDate.id); return byAmtDate; }
    const byPlaceholder = availableInvs.find(
      (i) => !usedInvIds.has(i.id) && !String(i.invoice_ref || "").trim() && Math.abs(num_(i.amount)) < 0.02
    );
    if (byPlaceholder) { usedInvIds.add(byPlaceholder.id); return byPlaceholder; }
    const byAnyEmpty = availableInvs.find((i) => !usedInvIds.has(i.id) && String(i.status || "") === status && Math.abs(num_(i.amount) - amount) < 0.02);
    if (byAnyEmpty) { usedInvIds.add(byAnyEmpty.id); return byAnyEmpty; }
    return null;
  };

  const matchExistingExp_ = (desc, amount, recDate) => {
    const dLow = String(desc || "").trim().toLowerCase();
    const exact = availableExps.find(
      (e) =>
        !usedExpIds.has(e.id) &&
        Math.abs(num_(e.amount) - amount) < 0.02 &&
        String(e.received_date || "").trim() === recDate &&
        String(e.description || "").trim().toLowerCase() === dLow
    );
    if (exact) { usedExpIds.add(exact.id); return exact; }
    const byAmtDate = availableExps.find(
      (e) =>
        !usedExpIds.has(e.id) &&
        Math.abs(num_(e.amount) - amount) < 0.02 &&
        String(e.received_date || "").trim() === recDate
    );
    if (byAmtDate) { usedExpIds.add(byAmtDate.id); return byAmtDate; }
    const byAmt = availableExps.find(
      (e) => !usedExpIds.has(e.id) && Math.abs(num_(e.amount) - amount) < 0.02
    );
    if (byAmt) { usedExpIds.add(byAmt.id); return byAmt; }
    return null;
  };

  const invSlots = [41, 48, 55];
  const expSlots = [75, 82, 89];

  const restoredPeriods = [];
  const restoredInvs = [];
  const restoredExps = [];
  const legacyBaselineJobs = [];
  const legacyBaselineInvs = [];
  const legacyBaselineExps = [];
  const canonicalCustomFormulas = {};
  let nextOff = 1;
  let overrideCount = 0;

  for (let pIdx = 0; pIdx < clusters.length; pIdx++) {
    const cl = clusters[pIdx];
    const pr = cl.primaryRow1;
    const rawRev = num_(cellV(pr, 32), BASE_REV);
    const dcFormula = cellF(pr, 33);
    const rawDc = dcFormula && dcFormula.toUpperCase().includes("YONDR!I202")
      ? yondrI202Val
      : num_(cellV(pr, 33), BASE_DC);
    const startSheetDate = excelSerialToSheetDate_(cellV(pr, 37));
    const endSheetDate = excelSerialToSheetDate_(cellV(pr, 38));
    const periodYm = parseJobDateToYmdParts(startSheetDate)?.ym || "";
    const { startSheetDate: fbS, endSheetDate: fbE } = ymToStartEndDates(periodYm);
    const effStart = startSheetDate || fbS;
    const effEnd = endSheetDate || fbE;
    const revOv = Math.abs(rawRev - BASE_REV) > 0.005;
    const dcOv = Math.abs(rawDc - BASE_DC) > 0.005;
    const isOv = revOv || dcOv;
    if (isOv) overrideCount++;

    const exPeriod = existingPeriodByYm.get(periodYm) || null;
    const pId = exPeriod?.id || crypto.randomUUID();
    const sheetCellFormulas = {};
    if (dcFormula && dcFormula.includes("!")) {
      sheetCellFormulas["33"] = dcFormula;
    }

    const rowInvs = [];
    const rowExps = [];
    for (const r1 of cl.rows1) {
      for (const sc of invSlots) {
        const amtRaw = cellV(r1, sc);
        const refRaw = String(cellV(r1, sc + 1) ?? "").trim();
        const sendRaw = cellV(r1, sc + 2);
        const dtpRaw = cellV(r1, sc + 3);
        const stRaw = String(cellV(r1, sc + 4) ?? "").trim();
        const rechRaw = cellV(r1, sc + 5);
        const cmRaw = String(cellV(r1, sc + 6) ?? "").trim();
        if (amtRaw === "" && !refRaw && sendRaw === "" && !stRaw) continue;
        const amt = ROUND2(num_(amtRaw, 0));
        const sendDate = excelSerialToSheetDate_(sendRaw);
        const daysToPay = Number.isFinite(Number(dtpRaw)) && dtpRaw !== "" ? Math.round(Number(dtpRaw)) : 30;
        const fullRef = refRaw ? (fullRefByTail.get(normRefTail_(refRaw)) || refRaw) : "";
        rowInvs.push({ amt, fullRef, refRaw, sendDate, daysToPay, status: stRaw, rech: ROUND2(num_(rechRaw, 0)), costMonth: cmRaw });
      }
      for (const sc of expSlots) {
        const descRaw = String(cellV(r1, sc) ?? "").trim();
        const amtRaw = cellV(r1, sc + 1);
        const vatRaw = String(cellV(r1, sc + 2) ?? "").trim();
        const recRaw = cellV(r1, sc + 3);
        const dtpRaw = cellV(r1, sc + 4);
        const stRaw = String(cellV(r1, sc + 5) ?? "").trim();
        const appIdRaw = String(cellV(r1, sc + 6) ?? "").trim();
        if (!descRaw && amtRaw === "" && recRaw === "" && !stRaw && !appIdRaw) continue;
        const amt = ROUND2(num_(amtRaw, 0));
        const recDate = excelSerialToSheetDate_(recRaw);
        const daysToPay = Number.isFinite(Number(dtpRaw)) && dtpRaw !== "" ? Math.round(Number(dtpRaw)) : 30;
        rowExps.push({ desc: descRaw, amt, vat: vatRaw || "Yes", recDate, daysToPay, status: stRaw, appId: appIdRaw });
      }
    }

    const rowSpan = Math.max(1, Math.ceil(Math.max(rowInvs.length, rowExps.length) / 3));
    if (dcFormula && dcFormula.includes("!")) {
      canonicalCustomFormulas[`${nextOff}:33`] = dcFormula;
    }

    restoredPeriods.push({
      id: pId,
      client_id: ctx.clientId,
      client_name: CLIENT_NAME,
      tab_type: "confirmed",
      retainer_series_id: SERIES_ID,
      job_id: CANONICAL_JOB_ID,
      period_index: pIdx,
      period_ym: periodYm,
      customer_name: "Yondr | Editorial",
      job_name: "Editorial work",
      project_code: "",
      start_date: effStart,
      end_date: effEnd,
      revenue: ROUND2(rawRev),
      direct_costs: ROUND2(rawDc),
      vat_applicable: "Yes",
      job_type: "Retainer",
      product_line: String(existingJob.product_line || ""),
      likelihood_pct: null,
      rate_tier_id: baseTierId,
      period_status: "active",
      is_manual_override: isOv,
      billing_group_key: "",
      field_formulas: {},
      field_notes: {},
      metadata: {
        sourceRowOffset: nextOff,
        childCols: {
          "0": "Yondr | Editorial",
          "1": "Editorial work",
          "34": "Yes",
        },
        unifiedPeriodAnchor: true,
        ...(revOv ? { revenueOverridden: true } : {}),
        ...(dcOv ? { directCostOverridden: true } : {}),
        ...(Object.keys(sheetCellFormulas).length > 0 ? { sheetCellFormulas } : {}),
      },
    });

    const legJobId = `leg_vr_${pIdx}`;
    legacyBaselineJobs.push({
      ...existingJob,
      id: legJobId,
      job_name: String(cellV(pr, 1) || `Editorial work - ${periodYm}`),
      uneven_split: String(cellV(pr, 30) || ""),
      revenue: ROUND2(rawRev),
      direct_costs: ROUND2(rawDc),
      start_date: effStart,
      end_date: effEnd,
      no_end_date: false,
      date_confirmed: "",
    });

    rowInvs.forEach((ri, idx) => {
      const matched = matchExistingInv_(ri.fullRef, ri.amt, ri.sendDate, ri.status);
      const id = matched?.id || crypto.randomUUID();
      const ro = nextOff + Math.floor(idx / 3);
      const si = idx % 3;
      const rec = {
        id,
        client_id: ctx.clientId,
        client_name: CLIENT_NAME,
        job_id: CANONICAL_JOB_ID,
        retainer_period_id: pId,
        row_offset: ro,
        slot_index: si,
        slot_order: ro * 3 + si,
        invoice_ref: ri.fullRef || matched?.invoice_ref || "",
        amount: ri.amt,
        of_which_recharged: ri.rech,
        send_date: ri.sendDate,
        days_to_pay: ri.daysToPay,
        status: ri.status || matched?.status || "",
        cost_month: ri.costMonth || matched?.cost_month || "",
        is_placeholder: !ri.fullRef && !String(ri.status || "").toLowerCase().includes("paid") && !String(ri.status || "").toLowerCase().includes("sent"),
        raw_cells: [ri.amt, ri.fullRef, ri.sendDate, ri.daysToPay, ri.status, ri.rech, ri.costMonth],
        field_formulas: {},
        field_notes: matched?.field_notes || {},
        semantic_formulas: {},
        cell_notes: matched?.cell_notes || {},
        custom_formulas: {},
      };
      restoredInvs.push(rec);
      legacyBaselineInvs.push({ ...rec, job_id: legJobId, retainer_period_id: null, row_offset: Math.floor(idx / 3), slot_index: idx % 3 });
    });

    rowExps.forEach((re, idx) => {
      const matched = matchExistingExp_(re.desc, re.amt, re.recDate);
      const id = matched?.id || crypto.randomUUID();
      const ro = nextOff + Math.floor(idx / 3);
      const si = idx % 3;
      const rec = {
        id,
        client_id: ctx.clientId,
        client_name: CLIENT_NAME,
        job_id: CANONICAL_JOB_ID,
        retainer_period_id: pId,
        row_offset: ro,
        slot_index: si,
        slot_order: ro * 3 + si,
        description: re.desc || matched?.description || "",
        amount: re.amt,
        vat_applicable: re.vat || matched?.vat_applicable || "Yes",
        received_date: re.recDate || matched?.received_date || "",
        days_to_pay: re.daysToPay,
        status: re.status || matched?.status || "",
        external_app_id: re.appId || matched?.external_app_id || "",
        accounting_direct_cost_id: matched?.accounting_direct_cost_id || null,
        raw_cells: [re.desc, re.amt, re.vat, re.recDate, re.daysToPay, re.status, re.appId],
        field_formulas: {},
        field_notes: matched?.field_notes || {},
        semantic_formulas: {},
        cell_notes: matched?.cell_notes || {},
        custom_formulas: {},
      };
      restoredExps.push(rec);
      legacyBaselineExps.push({ ...rec, job_id: legJobId, retainer_period_id: null, row_offset: Math.floor(idx / 3), slot_index: idx % 3 });
    });

    nextOff += rowSpan;
  }

  const totalChildRows = nextOff - 1;
  const leftoverInvIds = availableInvs.filter((i) => !usedInvIds.has(i.id)).map((i) => i.id);
  const leftoverExpIds = availableExps.filter((e) => !usedExpIds.has(e.id)).map((e) => e.id);
  console.log(
    `  Parsed from rev ${REVISION_ID}: periods=${restoredPeriods.length} overrides=${overrideCount} childRows=${totalChildRows} invoices=${restoredInvs.length} (reused=${usedInvIds.size}, new=${restoredInvs.length - usedInvIds.size}, leftover=${leftoverInvIds.length}) expenses=${restoredExps.length} (reused=${usedExpIds.size}, new=${restoredExps.length - usedExpIds.size}, leftover=${leftoverExpIds.length})`
  );

  // 4. Zero-drift calculation check vs pre-Phase-4 29-row baseline
  const baseOtherJobs = (inputs.jobs || []).filter((j) => j.id !== CANONICAL_JOB_ID && j.id !== ORPHAN_JOB_ID);
  const baseOtherInvs = (inputs.invoices || []).filter((i) => i.job_id !== CANONICAL_JOB_ID && i.job_id !== ORPHAN_JOB_ID);
  const baseOtherExps = (inputs.expenses || []).filter((e) => e.job_id !== CANONICAL_JOB_ID && e.job_id !== ORPHAN_JOB_ID);
  const baseOtherPeriods = (inputs.retainerPeriods || []).filter((p) => p.job_id !== CANONICAL_JOB_ID && p.job_id !== ORPHAN_JOB_ID);

  const canonicalExtraFields = {};
  for (let off = 1; off <= totalChildRows; off++) {
    canonicalExtraFields[`${off}:0`] = "Yondr | Editorial";
    canonicalExtraFields[`${off}:1`] = "Editorial work";
    canonicalExtraFields[`${off}:34`] = "Yes";
  }

  const canonicalRestoredJob = {
    ...existingJob,
    job_name: "Editorial work",
    uneven_split: "",
    revenue: BASE_REV,
    direct_costs: BASE_DC,
    start_date: "1-Feb-26",
    end_date: "31-Dec-2050",
    no_end_date: true,
    sheet_row_num: 40,
    sheet_child_row_count: totalChildRows,
    retainer_series_id: SERIES_ID,
    extra_fields: canonicalExtraFields,
    custom_formulas: canonicalCustomFormulas,
    raw_scalars: {
      ...(existingJob.raw_scalars && typeof existingJob.raw_scalars === "object" ? existingJob.raw_scalars : {}),
      "0": "Yondr | Editorial",
      "1": "Editorial work",
      "30": "",
      "32": BASE_REV,
      "33": BASE_DC,
      "34": "Yes",
      "35": "Retainer",
      "37": "1-Feb-26",
      "38": "31-Dec-2050",
    },
  };

  const beforeCalc = runPureRelationalCalculation({
    ...inputs,
    _dagState: null,
    _dagStateStale: true,
    jobs: [...baseOtherJobs, ...legacyBaselineJobs],
    invoices: [...baseOtherInvs, ...legacyBaselineInvs],
    expenses: [...baseOtherExps, ...legacyBaselineExps],
    retainerPeriods: baseOtherPeriods,
  });
  const afterCalc = runPureRelationalCalculation({
    ...inputs,
    _dagState: null,
    _dagStateStale: true,
    jobs: [...baseOtherJobs, canonicalRestoredJob],
    invoices: [...baseOtherInvs, ...restoredInvs],
    expenses: [...baseOtherExps, ...restoredExps],
    retainerPeriods: [...baseOtherPeriods, ...restoredPeriods],
  });

  const cmp = compareCalcResults_(beforeCalc, afterCalc);
  console.log(`  Zero-drift check vs rev ${REVISION_ID}: maxAbsDiff=£${cmp.maxDiff.toFixed(2)}${cmp.worstMetric ? ` [${cmp.worstMetric}]` : ""}`);
  if (!cmp.ok) {
    throw new Error(`Zero-drift guard FAILED: maxAbsDiff=£${cmp.maxDiff.toFixed(2)} (${cmp.worstMetric})`);
  }
  if (restoredInvs.length !== 29 || restoredExps.length !== 69) {
    throw new Error(`Unexpected counts: invoices=${restoredInvs.length} (expected 29), expenses=${restoredExps.length} (expected 69)`);
  }

  if (!apply) {
    console.log("  DRY-RUN complete. Re-run with --apply to restore Supabase + live Google Sheet.");
    process.exit(0);
  }

  // 5. APPLY restoration to Supabase (series -> rate tier -> job -> periods -> invs/exps -> cleanup orphan series)
  const { error: upSerErr } = await supabase
    .from("pulse_retainer_series")
    .upsert(
      {
        id: SERIES_ID,
        client_id: ctx.clientId,
        client_name: CLIENT_NAME,
        tab_type: "confirmed",
        series_type: "fixed",
        series_key: "vr::yondr | editorial::editorial work",
        customer_name: "Yondr | Editorial",
        series_name: "Editorial work",
        project_code: String(existingJob.project_code || ""),
        lead_source: String(existingJob.lead_source || ""),
        product_line: String(existingJob.product_line || ""),
        vat_applicable: "Yes",
        base_revenue: BASE_REV,
        base_direct_costs: BASE_DC,
        billing_interval_months: 1,
        invoice_send_day: 26,
        start_date: "1-Feb-26",
        end_date: "31-Dec-2050",
        no_end_date: true,
        metadata: { ...(existingSeries?.metadata || {}), source: "phase4_consolidated_variable_retainer" },
      },
      { onConflict: "id" }
    );
  if (upSerErr) throw new Error(`Upsert series failed: ${upSerErr.message}`);

  const { data: upTierRow, error: upTierErr } = await supabase
    .from("pulse_retainer_rate_tiers")
    .upsert(
      {
        ...(existingTiers?.[0]?.id ? { id: existingTiers[0].id } : {}),
        client_id: ctx.clientId,
        client_name: CLIENT_NAME,
        retainer_series_id: SERIES_ID,
        effective_from_ym: "2026-02",
        monthly_revenue: BASE_REV,
        monthly_direct_costs: BASE_DC,
        product_line: String(existingJob.product_line || ""),
        billing_interval_months: 1,
        billing_timing: "arrears",
        invoice_send_day: 26,
        tier_status: "active",
      },
      { onConflict: "client_id,retainer_series_id,effective_from_ym" }
    )
    .select("id")
    .single();
  if (upTierErr || !upTierRow?.id) throw new Error(`Upsert baseline rate tier failed: ${upTierErr?.message || "missing id"}`);
  const realTierId = upTierRow.id;
  for (const p of restoredPeriods) {
    p.rate_tier_id = realTierId;
  }

  const { error: upJobErr } = await supabase
    .from("pulse_jobs")
    .update({
      job_name: canonicalRestoredJob.job_name,
      uneven_split: "",
      revenue: BASE_REV,
      direct_costs: BASE_DC,
      start_date: "1-Feb-26",
      end_date: "31-Dec-2050",
      no_end_date: true,
      sheet_row_num: 40,
      sheet_child_row_count: totalChildRows,
      retainer_series_id: SERIES_ID,
      extra_fields: canonicalExtraFields,
      custom_formulas: canonicalCustomFormulas,
      raw_scalars: canonicalRestoredJob.raw_scalars,
    })
    .eq("client_id", ctx.clientId)
    .eq("id", CANONICAL_JOB_ID);
  if (upJobErr) throw new Error(`Update canonical job failed: ${upJobErr.message}`);

  // Temporarily detach FK pointers on existing invoices/expenses so onConflict(job_id, period_index)
  // can reassign period UUIDs cleanly when existing periods were scrambled by a prior sync.
  const { error: detachInvErr } = await supabase
    .from("pulse_job_invoices")
    .update({ retainer_period_id: null })
    .eq("client_id", ctx.clientId)
    .eq("job_id", CANONICAL_JOB_ID);
  if (detachInvErr) throw new Error(`Detach invoice retainer_period_id failed: ${detachInvErr.message}`);

  const { error: detachExpErr } = await supabase
    .from("pulse_job_expenses")
    .update({ retainer_period_id: null })
    .eq("client_id", ctx.clientId)
    .eq("job_id", CANONICAL_JOB_ID);
  if (detachExpErr) throw new Error(`Detach expense retainer_period_id failed: ${detachExpErr.message}`);

  const { error: upPerErr } = await supabase
    .from("pulse_retainer_periods")
    .upsert(restoredPeriods, { onConflict: "job_id,period_index" });
  if (upPerErr) throw new Error(`Upsert 29 periods failed: ${upPerErr.message}`);

  const { error: delExtraPerErr } = await supabase
    .from("pulse_retainer_periods")
    .delete()
    .eq("client_id", ctx.clientId)
    .eq("job_id", CANONICAL_JOB_ID)
    .gte("period_index", restoredPeriods.length);
  if (delExtraPerErr) throw new Error(`Prune extra periods failed: ${delExtraPerErr.message}`);

  if (prevJobSeriesId) {
    const { data: stillRefs, error: srErr } = await supabase
      .from("pulse_jobs")
      .select("id")
      .eq("client_id", ctx.clientId)
      .eq("retainer_series_id", prevJobSeriesId);
    if (!srErr && (!stillRefs || stillRefs.length === 0)) {
      const { error: delOldSerErr } = await supabase
        .from("pulse_retainer_series")
        .delete()
        .eq("client_id", ctx.clientId)
        .eq("id", prevJobSeriesId);
      if (delOldSerErr) throw new Error(`Delete orphan replacement series failed: ${delOldSerErr.message}`);
      console.log(`  Removed unreferenced replacement series ${prevJobSeriesId}.`);
    }
  }

  const { error: upInvErr } = await supabase
    .from("pulse_job_invoices")
    .upsert(restoredInvs, { onConflict: "id" });
  if (upInvErr) throw new Error(`Upsert 29 invoices failed: ${upInvErr.message}`);

  const { error: upExpErr } = await supabase
    .from("pulse_job_expenses")
    .upsert(restoredExps, { onConflict: "id" });
  if (upExpErr) throw new Error(`Upsert 69 expenses failed: ${upExpErr.message}`);

  if (leftoverInvIds.length > 0) {
    const { error: diErr } = await supabase.from("pulse_job_invoices").delete().eq("client_id", ctx.clientId).in("id", leftoverInvIds);
    if (diErr) throw new Error(`Delete leftover duplicate invoices failed: ${diErr.message}`);
  }
  if (leftoverExpIds.length > 0) {
    const { error: deErr } = await supabase.from("pulse_job_expenses").delete().eq("client_id", ctx.clientId).in("id", leftoverExpIds);
    if (deErr) throw new Error(`Delete leftover duplicate expenses failed: ${deErr.message}`);
  }

  const { error: delLmErr } = await supabase
    .from("pulse_sheet_bridge_layout_map")
    .delete()
    .eq("client_id", ctx.clientId)
    .eq("entity_id", ORPHAN_JOB_ID);
  if (delLmErr) throw new Error(`Delete orphan layout map failed: ${delLmErr.message}`);

  const { error: delOrphErr } = await supabase
    .from("pulse_jobs")
    .delete()
    .eq("client_id", ctx.clientId)
    .eq("id", ORPHAN_JOB_ID);
  if (delOrphErr) throw new Error(`Delete orphan job failed: ${delOrphErr.message}`);

  await repackClientBridgeLayoutMap(ctx, { tabNames: ["Confirmed"], recompute: false, forceForOffBridge: true });
  await markClientRelationalInputsDirty(ctx.clientId).catch(() => {});
  await recalculateClientPureRelational({ clientId: ctx.clientId, clientName: CLIENT_NAME, persist: true });

  // 6. Clear stale input-band formulas/values ONLY in R40:R73 on Incredibble's Confirmed tab
  await rawSheets.spreadsheets.values.batchClear({
    spreadsheetId: ctx.clientSheetId,
    requestBody: {
      ranges: [
        "Confirmed!A40:D73",
        "Confirmed!AE40:AE73",
        "Confirmed!AG40:AN73",
        "Confirmed!AP40:BI73",
        "Confirmed!BX40:CR73",
      ],
    },
  });

  // Wait >2s so baseline.updatedAt >= latestSourceMs + 2000ms (cron skips cleanly as idle)
  await new Promise((r) => setTimeout(r, 3000));

  await pushSupabaseClientToSheet(CLIENT_NAME, { tabNames: ["Confirmed"], waitForLockMs: 30000 });
  const parity = await verifyBridgedClientsParity({ clientName: CLIENT_NAME, settleOnMismatch: true });
  const pr = parity.results?.[0];
  console.log(
    `  POST-RESTORE PARITY: matched=${parity.matchedClientsCount}/${parity.clientsChecked} mismatches=${parity.mismatchClientsCount} errors=${parity.errorClientsCount} totalMismatchCount=${pr?.totalMismatchCount ?? "?"} dashboardMismatchCount=${pr?.dashboardMismatchCount ?? "?"} cashMismatchCount=${pr?.cashMismatchCount ?? "?"}`
  );
  if (pr?.sampleMismatches?.length) {
    console.log("  Sample mismatches:", JSON.stringify(pr.sampleMismatches.slice(0, 5), null, 2));
  }
  process.exit(parity.matchedClientsCount === 1 && (pr?.totalMismatchCount || 0) === 0 ? 0 : 1);
}

main().catch((err) => {
  console.error("Restore Incredibble failed:", err);
  process.exit(1);
});
