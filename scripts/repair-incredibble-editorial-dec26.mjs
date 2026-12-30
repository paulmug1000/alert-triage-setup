/**
 * ============================================================================
 * PULSE CLI — REPAIR INCREDIBBLE `Yondr | Editorial — Editorial work` (DEC 26)
 * ============================================================================
 * Strictly defaults to `--dry-run` (read-only, zero DB/Sheet writes).
 * Pass `--apply` explicitly ONLY after user reviews and approves the preview.
 *
 * Repairs:
 *   1. Moves `T305879590` (£4,195.88, 29-Dec-26, Sent) from Jan 2027
 *      (`row_offset=15`) onto Dec 2026 (`row_offset=14`), clears Dec 2026's
 *      stale-roll note, and updates Dec 2026 period revenue £2,140 -> £4,195.88.
 *   2. Restores Jan 2027 (`row_offset=15`) to a clean unsent placeholder
 *      (£4,170.00, 31-Jan-27, status='', is_placeholder=true).
 *   3. Clears leftover `[26-Dec 14:30]` stale-date notes from 2027-2028
 *      placeholder invoices (`row_offset >= 16`).
 *   4. Normalizes `slot_order` chronologically (`0..N-1` by `row_offset ASC,
 *      slot_index ASC`) across all invoices & expenses on the job.
 *
 * Usage:
 *   cd pulse-management-system
 *   node scripts/repair-incredibble-editorial-dec26.mjs --dry-run
 *   node scripts/repair-incredibble-editorial-dec26.mjs --apply
 * ============================================================================
 */

import fs from "node:fs";
import path from "node:path";

const CLIENT_NAME = "Incredibble";
const JOB_ID = "2d24fa06-5c3f-4c84-b726-f451b85e30c0";
const DEC_PERIOD_ID = "47c4104e-caff-450c-9f93-af9a5f53db3a";
const JAN_PERIOD_ID = "d853aae1-6a25-4b6c-ad75-2b673b7b0ddb";
const TARGET_REF = "T305879590";
const TARGET_AMT = 4195.88;
const JAN_BASE_AMT = 4170;
const ROUND2 = (n) => Math.round((Number(n) || 0) * 100) / 100;
const STALE_DEC26_NOTE_RE = /\[26-Dec 14:30\]\s*Send date of stale unsent invoice changed from[^\n]*\n?/gi;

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

function stripDec26StaleNote_(text) {
  const s = String(text || "");
  if (!STALE_DEC26_NOTE_RE.test(s)) return { changed: false, value: s };
  STALE_DEC26_NOTE_RE.lastIndex = 0;
  const cleaned = s.replace(STALE_DEC26_NOTE_RE, "").trim();
  return { changed: cleaned !== s.trim(), value: cleaned };
}

function diffCalcMonthly_(before, after, fyStartDate) {
  const diffs = [];
  const rawFy = String(fyStartDate || "").trim();
  const isoMatch = /^(\d{4})-(\d{2})/.exec(rawFy);
  let startY = 2025;
  let startM0 = 6;
  if (isoMatch) {
    startY = Number(isoMatch[1]);
    startM0 = Number(isoMatch[2]) - 1;
  } else {
    const dt = new Date(Date.parse(rawFy || "2025-07-01"));
    if (!Number.isNaN(dt.getTime())) {
      startY = dt.getFullYear();
      startM0 = dt.getMonth();
    }
  }
  const fmtYm = (mIdx) => {
    const d = new Date(Date.UTC(startY, startM0 + mIdx, 1));
    return `${d.getUTCFullYear()}-${String(d.getUTCMonth() + 1).padStart(2, "0")}`;
  };

  for (const [scope, bObj, aObj] of [
    ["perf", before?.performanceResult?.rows || {}, after?.performanceResult?.rows || {}],
    ["dash", before?.dashboardResult?.rows || {}, after?.dashboardResult?.rows || {}],
    ["cash", before?.cashResult?.rows || {}, after?.cashResult?.rows || {}],
    ["vat", before?.vatResult?.rows || {}, after?.vatResult?.rows || {}],
  ]) {
    for (const k of Object.keys({ ...bObj, ...aObj })) {
      const bArr = bObj[k];
      const aArr = aObj[k];
      if (!Array.isArray(bArr) || !Array.isArray(aArr)) continue;
      if (typeof (bArr[0] ?? aArr[0]) === "object") continue;
      const len = Math.max(bArr.length, aArr.length);
      for (let i = 0; i < len; i++) {
        const vb = Number(bArr[i]) || 0;
        const va = Number(aArr[i]) || 0;
        if (Math.abs(va - vb) > 0.01) {
          diffs.push({ label: `${scope}.${k}`, ym: fmtYm(i), idx: i, before: ROUND2(vb), after: ROUND2(va), delta: ROUND2(va - vb) });
        }
      }
    }
  }
  return diffs;
}

async function main() {
  loadEnvLocalIfNeeded();
  const apply = process.argv.includes("--apply");

  const [
    { getSupabaseAdmin },
    { resolveSupabaseSheetContext },
    { loadPureRelationalInputs, runPureRelationalCalculation, markClientRelationalInputsDirty, recalculateClientPureRelational },
    { repackClientBridgeLayoutMap },
    { pushSupabaseClientToSheet, verifyBridgedClientsParity },
    { invalidatePmaClientCache },
  ] = await Promise.all([
    import("../services/supabaseClient.js"),
    import("../services/masterEngineService.js"),
    import("../services/calcEngine/pureRelationalCalcEngine.js"),
    import("../services/phase8BridgeLayoutService.js"),
    import("../services/clientSheetBridgeService.js"),
    import("../services/cacheService.js"),
  ]);

  const supabase = getSupabaseAdmin();
  if (!supabase) throw new Error("Supabase admin client unavailable.");
  const ctx = await resolveSupabaseSheetContext({ clientName: CLIENT_NAME });
  if (!ctx?.clientId) throw new Error(`Context unavailable for ${CLIENT_NAME}.`);

  console.log(`[Repair Incredibble Editorial work Dec 26] mode=${apply ? "APPLY" : "DRY-RUN"}`);

  const [
    { data: periods, error: pErr },
    { data: invoices, error: iErr },
    { data: expenses, error: eErr },
    inputs,
  ] = await Promise.all([
    supabase.from("pulse_retainer_periods").select("*").eq("client_id", ctx.clientId).eq("job_id", JOB_ID).order("period_index", { ascending: true }),
    supabase.from("pulse_job_invoices").select("*").eq("client_id", ctx.clientId).eq("job_id", JOB_ID).order("row_offset", { ascending: true }).order("slot_index", { ascending: true }),
    supabase.from("pulse_job_expenses").select("*").eq("client_id", ctx.clientId).eq("job_id", JOB_ID).order("row_offset", { ascending: true }).order("slot_index", { ascending: true }),
    loadPureRelationalInputs(supabase, ctx.clientId),
  ]);
  if (pErr) throw new Error(`Failed loading periods: ${pErr.message}`);
  if (iErr) throw new Error(`Failed loading invoices: ${iErr.message}`);
  if (eErr) throw new Error(`Failed loading expenses: ${eErr.message}`);

  const decPeriod = (periods || []).find((p) => p.id === DEC_PERIOD_ID && p.period_ym === "2026-12");
  const janPeriod = (periods || []).find((p) => p.id === JAN_PERIOD_ID && p.period_ym === "2027-01");
  if (!decPeriod || !janPeriod) {
    throw new Error("Precondition failed: expected Dec 2026 or Jan 2027 period not found.");
  }

  const decInv = (invoices || []).find((i) => i.retainer_period_id === DEC_PERIOD_ID && Number(i.row_offset) === 14 && Number(i.slot_index) === 0);
  const janInv = (invoices || []).find((i) => i.retainer_period_id === JAN_PERIOD_ID && Number(i.row_offset) === 15 && Number(i.slot_index) === 0);
  if (!decInv || !janInv) {
    throw new Error("Precondition failed: expected Dec 2026 (off=14) or Jan 2027 (off=15) invoice slot not found.");
  }
  if (String(decInv.invoice_ref || "").trim() !== "") {
    throw new Error(`Precondition failed: Dec 2026 slot already has ref '${decInv.invoice_ref}'.`);
  }
  if (String(janInv.invoice_ref || "").trim() !== TARGET_REF || Math.abs((Number(janInv.amount) || 0) - TARGET_AMT) > 0.01) {
    throw new Error(`Precondition failed: Jan 2027 slot has ref='${janInv.invoice_ref}' amt=${janInv.amount} (expected ${TARGET_REF} / ${TARGET_AMT}).`);
  }

  // Build updated Dec 2026 & Jan 2027 invoice patches (preserving row UUIDs & period bindings)
  const decFieldNotes = janInv.field_notes && typeof janInv.field_notes === "object" ? JSON.parse(JSON.stringify(janInv.field_notes)) : {};
  delete decFieldNotes.send_date;
  delete decFieldNotes._sendTiming;
  const decCellNotes = janInv.cell_notes && typeof janInv.cell_notes === "object" ? JSON.parse(JSON.stringify(janInv.cell_notes)) : {};
  delete decCellNotes["2"];

  const decInvPatch = {
    invoice_ref: TARGET_REF,
    amount: TARGET_AMT,
    of_which_recharged: Number(janInv.of_which_recharged) || 0,
    send_date: janInv.send_date || "29-Dec-26",
    days_to_pay: janInv.days_to_pay ?? 30,
    status: janInv.status || "Sent",
    is_placeholder: false,
    accounting_invoice_id: janInv.accounting_invoice_id || null,
    terms_due_date: janInv.terms_due_date || "",
    terms_days_to_pay: janInv.terms_days_to_pay ?? null,
    predicted_payment_date: janInv.predicted_payment_date || "",
    predicted_days_to_pay: janInv.predicted_days_to_pay ?? null,
    override_payment_date: janInv.override_payment_date || "",
    override_note: janInv.override_note || "",
    override_status: janInv.override_status || "",
    override_set_by: janInv.override_set_by || "",
    override_set_at: janInv.override_set_at || null,
    payment_date_source: janInv.payment_date_source || "",
    raw_cells: [TARGET_AMT, TARGET_REF, janInv.send_date || "29-Dec-26", janInv.days_to_pay ?? 30, janInv.status || "Sent", Number(janInv.of_which_recharged) || 0, ""],
    field_notes: decFieldNotes,
    cell_notes: decCellNotes,
  };

  const janInvPatch = {
    invoice_ref: "",
    amount: JAN_BASE_AMT,
    of_which_recharged: 0,
    send_date: "31-Jan-27",
    days_to_pay: 30,
    status: "",
    is_placeholder: true,
    accounting_invoice_id: null,
    terms_due_date: "",
    terms_days_to_pay: null,
    predicted_payment_date: "",
    predicted_days_to_pay: null,
    override_payment_date: "",
    override_note: "",
    override_status: "",
    override_set_by: "",
    override_set_at: null,
    payment_date_source: "",
    raw_cells: [JAN_BASE_AMT, "", "31-Jan-27", 30, "", 0, ""],
    field_notes: {},
    cell_notes: {},
  };

  const decPeriodPatch = {
    revenue: TARGET_AMT,
    is_manual_override: true,
    metadata: {
      ...(decPeriod.metadata && typeof decPeriod.metadata === "object" ? decPeriod.metadata : {}),
      revenueOverridden: true,
    },
  };

  // Clear leftover [26-Dec 14:30] stale-date notes from future placeholders (row_offset >= 16)
  const noteCleanPatches = [];
  for (const inv of invoices || []) {
    if (Number(inv.row_offset) < 16) continue;
    const fn = inv.field_notes && typeof inv.field_notes === "object" ? { ...inv.field_notes } : {};
    const cn = inv.cell_notes && typeof inv.cell_notes === "object" ? { ...inv.cell_notes } : {};
    let changed = false;
    if (fn.send_date) {
      const res = stripDec26StaleNote_(fn.send_date);
      if (res.changed) {
        changed = true;
        if (res.value) fn.send_date = res.value;
        else delete fn.send_date;
      }
    }
    if (cn["2"]) {
      const res = stripDec26StaleNote_(cn["2"]);
      if (res.changed) {
        changed = true;
        if (res.value) cn["2"] = res.value;
        else delete cn["2"];
      }
    }
    if (changed) {
      noteCleanPatches.push({ id: inv.id, row_offset: inv.row_offset, field_notes: fn, cell_notes: cn });
    }
  }

  // Chronological slot_order normalization (0..N-1 by row_offset ASC, slot_index ASC)
  const invOrderPatches = [];
  const sortedInvs = [...(invoices || [])].sort(
    (a, b) => (Number(a.row_offset) || 0) - (Number(b.row_offset) || 0) || (Number(a.slot_index) || 0) - (Number(b.slot_index) || 0)
  );
  sortedInvs.forEach((inv, idx) => {
    if (Number(inv.slot_order) !== idx) {
      invOrderPatches.push({ id: inv.id, row_offset: inv.row_offset, from: inv.slot_order, to: idx });
    }
  });

  const expOrderPatches = [];
  const sortedExps = [...(expenses || [])].sort(
    (a, b) => (Number(a.row_offset) || 0) - (Number(b.row_offset) || 0) || (Number(a.slot_index) || 0) - (Number(b.slot_index) || 0)
  );
  sortedExps.forEach((exp, idx) => {
    if (Number(exp.slot_order) !== idx) {
      expOrderPatches.push({ id: exp.id, row_offset: exp.row_offset, from: exp.slot_order, to: idx });
    }
  });

  console.log("  Planned changes:");
  console.log(`    1. Dec 2026 (off=14, ${decInv.id}): blank £${decInv.amount} (${decInv.send_date}) -> ${TARGET_REF} £${TARGET_AMT} (${decInvPatch.send_date}, Sent)`);
  console.log(`       Dec 2026 period revenue: £${decPeriod.revenue} -> £${TARGET_AMT}`);
  console.log(`    2. Jan 2027 (off=15, ${janInv.id}): ${TARGET_REF} £${janInv.amount} (${janInv.send_date}, Sent) -> blank placeholder £${JAN_BASE_AMT} (31-Jan-27)`);
  console.log(`    3. Clear leftover [26-Dec 14:30] stale-date notes: ${noteCleanPatches.length} placeholder invoice(s) (offsets: ${noteCleanPatches.map((p) => p.row_offset).join(", ") || "none"})`);
  console.log(`    4. Normalize slot_order: invoices=${invOrderPatches.length}/${sortedInvs.length}, expenses=${expOrderPatches.length}/${sortedExps.length}`);

  // In-memory calculation diff preview
  const simPeriods = (inputs.retainerPeriods || []).map((p) =>
    p.id === DEC_PERIOD_ID ? { ...p, ...decPeriodPatch } : p
  );
  const simInvoices = (inputs.invoices || []).map((i) => {
    if (i.id === decInv.id) return { ...i, ...decInvPatch };
    if (i.id === janInv.id) return { ...i, ...janInvPatch };
    return i;
  });

  const beforeCalc = runPureRelationalCalculation({ ...inputs, _dagState: null, _dagStateStale: true });
  const afterCalc = runPureRelationalCalculation({
    ...inputs,
    _dagState: null,
    _dagStateStale: true,
    retainerPeriods: simPeriods,
    invoices: simInvoices,
  });
  const monthlyDiffs = diffCalcMonthly_(beforeCalc, afterCalc, inputs.tenantKeyInfo?.fy_start_date);
  console.log(`\n  In-memory calculation impact (${monthlyDiffs.length} changed metric-month cells):`);
  for (const d of monthlyDiffs.slice(0, 30)) {
    console.log(`    - ${d.label.padEnd(20)} ${d.ym}: £${d.before.toFixed(2)} -> £${d.after.toFixed(2)} (delta £${d.delta >= 0 ? "+" : ""}${d.delta.toFixed(2)})`);
  }
  if (monthlyDiffs.length > 30) {
    console.log(`    ... and ${monthlyDiffs.length - 30} more cell(s).`);
  }

  if (!apply) {
    console.log("\nDRY-RUN complete. Re-run with --apply ONLY after explicit user sign-off.");
    process.exit(0);
  }

  // Apply DB updates
  const { error: dpErr } = await supabase
    .from("pulse_retainer_periods")
    .update(decPeriodPatch)
    .eq("client_id", ctx.clientId)
    .eq("id", DEC_PERIOD_ID);
  if (dpErr) throw new Error(`Failed updating Dec 2026 period: ${dpErr.message}`);

  const { error: diErr } = await supabase
    .from("pulse_job_invoices")
    .update(decInvPatch)
    .eq("client_id", ctx.clientId)
    .eq("id", decInv.id);
  if (diErr) throw new Error(`Failed updating Dec 2026 invoice: ${diErr.message}`);

  const { error: jiErr } = await supabase
    .from("pulse_job_invoices")
    .update(janInvPatch)
    .eq("client_id", ctx.clientId)
    .eq("id", janInv.id);
  if (jiErr) throw new Error(`Failed updating Jan 2027 invoice: ${jiErr.message}`);

  for (const np of noteCleanPatches) {
    const { error: npErr } = await supabase
      .from("pulse_job_invoices")
      .update({ field_notes: np.field_notes, cell_notes: np.cell_notes })
      .eq("client_id", ctx.clientId)
      .eq("id", np.id);
    if (npErr) throw new Error(`Failed clearing note on invoice ${np.id}: ${npErr.message}`);
  }

  for (const op of invOrderPatches) {
    const { error: opErr } = await supabase
      .from("pulse_job_invoices")
      .update({ slot_order: op.to })
      .eq("client_id", ctx.clientId)
      .eq("id", op.id);
    if (opErr) throw new Error(`Failed updating invoice slot_order ${op.id}: ${opErr.message}`);
  }

  for (const op of expOrderPatches) {
    const { error: opErr } = await supabase
      .from("pulse_job_expenses")
      .update({ slot_order: op.to })
      .eq("client_id", ctx.clientId)
      .eq("id", op.id);
    if (opErr) throw new Error(`Failed updating expense slot_order ${op.id}: ${opErr.message}`);
  }

  await repackClientBridgeLayoutMap(ctx, { tabNames: ["Confirmed"], recompute: false, forceForOffBridge: true });
  await markClientRelationalInputsDirty(ctx.clientId).catch(() => {});
  await recalculateClientPureRelational({ clientId: ctx.clientId, clientName: CLIENT_NAME, persist: true });
  await invalidatePmaClientCache(ctx.clientSheetId || ctx.clientId, ctx.masterSheetId, ["jobs", "invoices", "retainers", "cash", "views"]).catch(() => {});

  await pushSupabaseClientToSheet(CLIENT_NAME, { tabNames: ["Confirmed"], waitForLockMs: 30000 });
  const parity = await verifyBridgedClientsParity({ clientName: CLIENT_NAME, settleOnMismatch: true });
  const pr = parity.results?.[0];
  console.log(
    `\nPOST-REPAIR PARITY: matched=${parity.matchedClientsCount}/${parity.clientsChecked} mismatches=${parity.mismatchClientsCount} errors=${parity.errorClientsCount} totalMismatchCount=${pr?.totalMismatchCount ?? "?"}`
  );
  process.exit(parity.matchedClientsCount === 1 && (pr?.totalMismatchCount || 0) === 0 ? 0 : 1);
}

main().catch((err) => {
  console.error("repair-incredibble-editorial-dec26 failed:", err);
  process.exit(1);
});
