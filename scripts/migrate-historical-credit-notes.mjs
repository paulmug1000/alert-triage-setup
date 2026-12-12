/**
 * One-off audit & upgrade script (Option 1) for historical first-class Credit Notes.
 *
 * Default mode: `--dry-run` (100% read-only against DB & Sheets).
 * Write mode:   `--apply` (explicit opt-in only).
 * Optional flags:
 *   --client="<name>"         Restrict to a single live client (case-insensitive substring/exact)
 *   --scope=fy|invcomp|all    Filter C/N scope (default: "fy" = from min(InvComp effectiveStart, fy_start_date) onward;
 *                             "invcomp" = InvComp lookback window only; "all" = every pulled CN back to fy_start_date - 12m)
 *
 * Usage:
 *   cd pulse-management-system
 *   node --env-file=.env.local scripts/migrate-historical-credit-notes.mjs
 *   node --env-file=.env.local scripts/migrate-historical-credit-notes.mjs --client="Eleven"
 *   node --env-file=.env.local scripts/migrate-historical-credit-notes.mjs --apply --scope=invcomp
 */

import fs from "node:fs";
import path from "node:path";
import { getSupabaseAdmin, fetchAllPagedRows } from "../services/supabaseClient.js";
import { redisClient } from "../services/redisClient.js";
import { loadTenantKeyInfo } from "../services/tenantKeyInfoService.js";
import {
  preloadClientRelationalMasterBundle,
  buildMasterComparisonSeedGridsFromBundle,
} from "../services/relationalMasterService.js";
import { pullNativeAccountingInvoices } from "../services/nativeAccountingPullService.js";
import { formatInvoiceNoByRule_ } from "../services/invoiceMatchingHelpers.js";
import {
  resolveSupabaseSheetContext,
  flushImmediateAndScheduleBackgroundClientRecomputes,
} from "../services/masterEngineService.js";
import { updateInvoiceSlotDirect } from "../services/relationalWorkspaceJobsCoreService.js";
import { assignInvoiceToJobDirect } from "../services/relationalWorkspaceCatalogService.js";
import { computeAndPersistNativeMasterComparisons } from "../services/nativeMasterComparisonService.js";
import { logPmaActivity } from "../services/pmaLogger.js";
import { isPlaceholderInvoice, parseSheetDate, toSheetDateFormat } from "../utils/helpers.js";
import { canonicalizeInvoiceStatus } from "../utils/helpers.js";

const APPLY = process.argv.includes("--apply");
const clientArg = (process.argv.find((a) => a.startsWith("--client=")) || "").slice(9).trim();
const excludeArg = (process.argv.find((a) => a.startsWith("--exclude-client=")) || "").slice(17).trim();
const excludedClients = excludeArg
  ? excludeArg.split(",").map((s) => s.trim().toLowerCase()).filter(Boolean)
  : [];
const scopeArgRaw = (process.argv.find((a) => a.startsWith("--scope=")) || "--scope=fy").slice(8).trim().toLowerCase();
const SCOPE = ["invcomp", "fy", "all"].includes(scopeArgRaw) ? scopeArgRaw : "fy";

function round2(n) {
  return Math.round((Number(n) || 0) * 100) / 100;
}

function parseMoney(v) {
  if (typeof v === "number") return Number.isFinite(v) ? v : 0;
  const s = String(v ?? "").replace(/[£$€,\s]/g, "").trim();
  const n = parseFloat(s);
  return Number.isFinite(n) ? n : 0;
}

function parseAnyToIso(raw) {
  if (raw === null || raw === undefined || raw === "") return "";
  if (typeof raw === "number" && Number.isFinite(raw) && raw > 25000 && raw < 90000) {
    const dt = new Date(Date.UTC(1899, 11, 30) + Math.round(raw) * 86400000);
    return dt.toISOString().slice(0, 10);
  }
  const s = String(raw).trim();
  if (/^\d{4}-\d{2}-\d{2}/.test(s)) return s.slice(0, 10);
  if (/^\d+(\.\d+)?$/.test(s)) {
    const num = Number(s);
    if (num > 25000 && num < 90000) {
      const dt = new Date(Date.UTC(1899, 11, 30) + Math.round(num) * 86400000);
      return dt.toISOString().slice(0, 10);
    }
  }
  const parsed = parseSheetDate(s);
  if (parsed instanceof Date && !Number.isNaN(parsed.getTime())) {
    const y = parsed.getFullYear();
    const m = String(parsed.getMonth() + 1).padStart(2, "0");
    const d = String(parsed.getDate()).padStart(2, "0");
    return `${y}-${m}-${d}`;
  }
  return "";
}

function isoToExcelSerial(iso) {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(String(iso || ""))) return null;
  const [y, m, d] = iso.split("-").map(Number);
  const utcMs = Date.UTC(y, m - 1, d);
  const epochMs = Date.UTC(1899, 11, 30);
  return Math.round((utcMs - epochMs) / 86400000);
}

function edateIso(iso, monthsDelta) {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(String(iso || ""))) return "";
  const [y, m, d] = iso.split("-").map(Number);
  const targetMonthZero = y * 12 + (m - 1) + monthsDelta;
  const ny = Math.floor(targetMonthZero / 12);
  const nm = ((targetMonthZero % 12) + 12) % 12;
  const maxDay = new Date(Date.UTC(ny, nm + 1, 0)).getUTCDate();
  const nd = Math.min(d, maxDay);
  return `${ny}-${String(nm + 1).padStart(2, "0")}-${String(nd).padStart(2, "0")}`;
}

function buildRefVariants(rawNo, formatRule = "Full", invType = "") {
  const out = new Set();
  const add = (v) => {
    const clean = String(v ?? "").replace(/^'/, "").trim().toLowerCase().replace(/^#/, "");
    if (clean) out.add(clean);
  };
  add(rawNo);
  const formatted = formatInvoiceNoByRule_(rawNo, formatRule, invType);
  add(formatted);
  const base = String(rawNo ?? "").replace(/^'/, "").trim().toLowerCase().replace(/^#/, "");
  if (base) {
    add(base.replace(/^0+(?=\d)/, ""));
    const noInv = base.replace(/^inv[-_:\s]*/i, "");
    if (noInv) add(noInv);
  }
  return out;
}

function parseNextGridRows(nextGrid, { isQbTool, formatRule }) {
  if (!Array.isArray(nextGrid) || nextGrid.length < 2) return [];
  const rows = [];
  for (let r = 1; r < nextGrid.length; r++) {
    const row = nextGrid[r];
    if (!Array.isArray(row) || row.length === 0) continue;
    const extId = String(row[0] ?? "").replace(/^'/, "").trim();
    const contactName = String(row[1] ?? "").replace(/^'/, "").trim();
    const invNo = String(row[2] ?? "").replace(/^'/, "").trim();
    const reference = String(row[3] ?? "").replace(/^'/, "").trim();
    const invType = String(row[4] ?? "").replace(/^'/, "").trim();
    const typeUpper = invType.toUpperCase();
    const issueIso = parseAnyToIso(row[5]);
    const dueIso = parseAnyToIso(row[6]);
    const status = String(row[7] ?? "").replace(/^'/, "").trim();
    const paidIso = parseAnyToIso(row[11]);
    const subTotal = round2(parseMoney(row[13]));
    const rateRaw = parseFloat(row[16]);
    const rate = Number.isFinite(rateRaw) && rateRaw > 0 ? rateRaw : 1;
    const homeSub = round2(isQbTool ? subTotal * rate : subTotal / rate);
    const homeRech = round2((parseMoney(row[17])) / (isQbTool ? 1 / rate : rate));

    let meta = null;
    if (row[19]) {
      try {
        const s = String(row[19]).replace(/^'/, "").trim();
        if (s.startsWith("{")) meta = JSON.parse(s);
      } catch {
        meta = null;
      }
    }
    const isCreditNote = Boolean(
      typeUpper === "ACCRECCREDIT" ||
      typeUpper === "CREDITMEMO" ||
      meta?.isCreditNote ||
      subTotal < -0.004
    );
    const allocatedInvoiceNumbers = Array.isArray(meta?.allocatedInvoiceNumbers)
      ? meta.allocatedInvoiceNumbers.map((x) => String(x || "").trim()).filter(Boolean)
      : [];
    const formattedRef = formatInvoiceNoByRule_(invNo, formatRule, invType);
    const statusUpper = status.toUpperCase();
    const isDraftOrVoid =
      statusUpper === "DRAFT" ||
      statusUpper === "DELETED" ||
      statusUpper === "VOIDED" ||
      statusUpper === "SUBMITTED";

    rows.push({
      extId,
      contactName,
      invNo,
      formattedRef,
      reference,
      invType,
      isCreditNote,
      isDraftOrVoid,
      allocatedInvoiceNumbers,
      issueIso,
      dueIso,
      paidIso,
      status,
      subTotal,
      homeSub,
      homeRech,
      currencyCode: String(row[15] ?? "GBP").replace(/^'/, "").trim() || "GBP",
      currencyRate: rate,
      refVariants: buildRefVariants(invNo, formatRule, invType),
    });
  }
  return rows;
}

async function main() {
  const supabase = getSupabaseAdmin();
  if (!supabase) {
    throw new Error("Supabase admin client is not configured.");
  }

  console.log(`\n=== Historical Credit Note Audit / Upgrade (${APPLY ? "APPLY MODE — LIVE WRITES ENABLED" : "DRY-RUN READ-ONLY"}) ===`);
  console.log(`Scope filter: --scope=${SCOPE}${clientArg ? ` | Client filter: "${clientArg}"` : ""}${excludedClients.length ? ` | Excluded: ${excludedClients.join(", ")}` : ""}\n`);

  const todayIso = new Date().toISOString().slice(0, 10);

  const [clientsRes, tkisRes] = await Promise.all([
    fetchAllPagedRows(() =>
      supabase
        .from("clients")
        .select("id, client_name, master_sheet_id, client_sheet_id, status")
        .eq("status", "live")
        .order("client_name", { ascending: true })
    ),
    fetchAllPagedRows(() =>
      supabase
        .from("tenant_key_info")
        .select("client_id, client_name, accounting_tool, fy_start_date, invoice_method")
        .order("client_name", { ascending: true })
    ),
  ]);

  const clientsRows = clientsRes?.data || [];
  const tkisRows = tkisRes?.data || [];
  const tkiById = new Map(tkisRows.map((t) => [t.client_id, t]));
  const targetClients = clientsRows.filter((c) => {
    const low = String(c.client_name || "").toLowerCase();
    if (excludedClients.some((ex) => low === ex || low.includes(ex))) return false;
    if (!clientArg) return true;
    return low.includes(clientArg.toLowerCase());
  });

  const report = {
    generatedAt: new Date().toISOString(),
    mode: APPLY ? "apply" : "dry-run",
    scope: SCOPE,
    clients: [],
    totals: {
      clientsScanned: 0,
      clientsWithErrors: 0,
      liveCreditNotesAllPulled: 0,
      liveCreditNotesInScope: 0,
      nettedPairUpgrades: 0,
      nettedPairCnCount: 0,
      alreadyPlacedCns: 0,
      alreadyGrossUnplacedCns: 0,
      fullyCreditedUnplacedPairs: 0,
      partialCreditUnplacedInvs: 0,
      multiSliceManualReview: 0,
      unallocatedCns: 0,
      existingDbInvoicesBecomingGross: 0,
      appliedInvoiceUpdates: 0,
      appliedCreditNotePlacements: 0,
    },
  };

  for (const client of targetClients) {
    const tki = tkiById.get(client.id) || (await loadTenantKeyInfo(client.id, { supabase }).catch(() => null)) || {};
    const accountingTool = String(tki.accounting_tool || "None").trim();
    const isQbTool = /^(quickbooks|qb|qbo)$/i.test(accountingTool);

    const resolvedCtx = await resolveSupabaseSheetContext({
      clientId: client.id,
      clientName: client.client_name,
    }).catch(() => null);
    const ctx = resolvedCtx || {
      clientId: client.id,
      clientName: client.client_name,
      masterSheetId: client.master_sheet_id,
      clientSheetId: client.client_sheet_id,
      connectorPullMode: "native",
      masterComputeMode: "native",
      comparisonExecMode: "relational",
      jobsWriteMode: "dual",
    };

    if (!accountingTool || /^none$/i.test(accountingTool)) {
      console.log(`- ${client.client_name}: skipped (accounting_tool=${accountingTool})`);
      continue;
    }

    report.totals.clientsScanned++;

    // Determine InvComp window & formatting rule
    const bundle = await preloadClientRelationalMasterBundle(ctx, { source: "db", tables: [] }).catch(() => null);
    const seeds = bundle ? buildMasterComparisonSeedGridsFromBundle(bundle) : {};
    const a2Raw = seeds?.InvComp?.[1]?.[0];
    const monthsOffset = String(a2Raw || "").trim().toLowerCase() === "all" ? -720 : -(Number(a2Raw) || 12);
    const d2StartIso = edateIso(todayIso, monthsOffset);
    const fyStartIso = parseAnyToIso(tki.fy_start_date) || "";
    const preStartFloorIso = fyStartIso ? edateIso(fyStartIso, -3) : "";
    const invCompEffectiveStartIso =
      preStartFloorIso && d2StartIso
        ? (preStartFloorIso > d2StartIso ? preStartFloorIso : d2StartIso)
        : (preStartFloorIso || d2StartIso || "");
    const formatRule = String(seeds?.InvAppList?.[0]?.[5] || "Full").trim() || "Full";

    let pullRes;
    console.log(`→ Fetching live invoices/credit notes for ${client.client_name} (${accountingTool})...`);
    try {
      pullRes = await pullNativeAccountingInvoices(ctx, {
        persistToDb: false,
        ...(!APPLY ? { existingGridOverride: [] } : {}),
      });
    } catch (err) {
      pullRes = { success: false, lastError: err?.message || String(err) };
    }
    if (!pullRes?.success) {
      report.totals.clientsWithErrors++;
      console.log(`! ${client.client_name} (${accountingTool}): pull failed — ${pullRes?.lastError || "unknown error"}`);
      report.clients.push({
        clientName: client.client_name,
        accountingTool,
        error: pullRes?.lastError || "Pull failed",
      });
      continue;
    }

    const [existingAcctInvsRes, confirmedJobsRes, pulseJobInvsRes] = await Promise.all([
      fetchAllPagedRows(() =>
        supabase
          .from("accounting_invoices")
          .select("id, external_id, invoice_number, invoice_type, issue_date, sub_total, currency_code, currency_rate, record_kind")
          .eq("client_id", client.id)
          .eq("record_kind", "invoice")
          .order("id", { ascending: true })
      ),
      fetchAllPagedRows(() =>
        supabase
          .from("pulse_jobs")
          .select("id, tab_type, sheet_row_num, customer_name, job_name, job_type, revenue, recharged_expenses")
          .eq("client_id", client.id)
          .eq("tab_type", "confirmed")
          .order("sheet_row_num", { ascending: true })
      ),
      fetchAllPagedRows(() =>
        supabase
          .from("pulse_job_invoices")
          .select("id, job_id, accounting_invoice_id, row_offset, slot_index, invoice_ref, amount, send_date, status, days_to_pay, of_which_recharged, cost_month, is_placeholder")
          .eq("client_id", client.id)
          .order("id", { ascending: true })
      ),
    ]);
    const existingAcctInvs = existingAcctInvsRes?.data || [];
    const confirmedJobs = confirmedJobsRes?.data || [];
    const pulseJobInvs = pulseJobInvsRes?.data || [];

    const jobById = new Map((confirmedJobs || []).map((j) => [j.id, j]));
    const liveRows = parseNextGridRows(pullRes.nextGrid, { isQbTool, formatRule }).filter((r) => !r.isDraftOrVoid);
    const liveInvoices = liveRows.filter((r) => !r.isCreditNote);
    const liveCreditNotes = liveRows.filter((r) => r.isCreditNote);

    const existingAcctByExtId = new Map(
      (existingAcctInvs || []).filter((r) => r.external_id).map((r) => [String(r.external_id), r])
    );

    const dbRowsBecomingGross = [];
    for (const inv of liveInvoices) {
      const old = existingAcctByExtId.get(inv.extId);
      if (!old) continue;
      const oldSub = round2(parseMoney(old.sub_total));
      if (inv.subTotal > oldSub + 0.05) {
        dbRowsBecomingGross.push({
          invNo: inv.invNo,
          issueDate: inv.issueIso,
          oldStoredSubTotal: oldSub,
          newGrossSubTotal: inv.subTotal,
          delta: round2(inv.subTotal - oldSub),
        });
      }
    }

    // Build index of placed non-placeholder Confirmed Pulse invoice slots
    const realPulseSlots = (pulseJobInvs || []).filter((s) => {
      const job = jobById.get(s.job_id);
      if (!job) return false;
      const ref = String(s.invoice_ref || "").trim();
      const st = String(s.status || "").trim().toLowerCase();
      if (s.is_placeholder || isPlaceholderInvoice(ref, st)) return false;
      if (st.includes("draft") || st.includes("unsent") || st.includes("void") || st.includes("deleted")) return false;
      return true;
    });

    const findPulseMatchesByRef = (refSet, { negativeOnly = null } = {}) => {
      return realPulseSlots.filter((s) => {
        const ref = String(s.invoice_ref || "").replace(/^#/, "").trim().toLowerCase();
        const amt = round2(parseMoney(s.amount));
        if (negativeOnly === true && amt >= -0.004) return false;
        if (negativeOnly === false && amt < -0.004) return false;
        if (ref && refSet.has(ref)) return true;
        if (ref) {
          const stripped = ref.replace(/^0+(?=\d)/, "");
          if (stripped && refSet.has(stripped)) return true;
        }
        return false;
      });
    };

    const inSelectedScope = (issueIso) => {
      if (SCOPE === "all") return true;
      if (!issueIso) return true;
      if (SCOPE === "invcomp") {
        return !invCompEffectiveStartIso || issueIso >= invCompEffectiveStartIso;
      }
      // SCOPE === "fy": cover everything in InvComp window OR from FY1 start onward
      const floor =
        fyStartIso && invCompEffectiveStartIso
          ? (fyStartIso < invCompEffectiveStartIso ? fyStartIso : invCompEffectiveStartIso)
          : (fyStartIso || invCompEffectiveStartIso || "");
      return !floor || issueIso >= floor;
    };

    // Index live gross invoices by ref variants so allocated CNs resolve to parent invoice
    const findLiveInvoiceByAllocNo = (allocNo) => {
      const clean = String(allocNo || "").trim().toLowerCase().replace(/^#/, "");
      const noZero = clean.replace(/^0+(?=\d)/, "");
      return (
        liveInvoices.find((inv) => inv.refVariants.has(clean) || (noZero && inv.refVariants.has(noZero))) || null
      );
    };

    // Group in-scope credit notes by their parent invoice key (or mark unallocated)
    const groupedByParent = new Map();
    const unallocatedCns = [];
    const alreadyPlacedCns = [];
    const scopedCreditNotes = [];

    for (const cn of liveCreditNotes) {
      const inInvCompWindow = !invCompEffectiveStartIso || !cn.issueIso || cn.issueIso >= invCompEffectiveStartIso;
      const inFyWindow = !fyStartIso || !cn.issueIso || cn.issueIso >= fyStartIso;
      if (!inSelectedScope(cn.issueIso)) continue;
      scopedCreditNotes.push({ ...cn, inInvCompWindow, inFyWindow });

      // Check if CN already placed as first-class negative row in Pulse
      const existingCnSlots = findPulseMatchesByRef(cn.refVariants, { negativeOnly: true });
      if (existingCnSlots.length > 0) {
        alreadyPlacedCns.push({
          cnNo: cn.invNo,
          cnIssueDate: cn.issueIso,
          cnHomeAmt: cn.homeSub,
          jobName: jobById.get(existingCnSlots[0].job_id)?.job_name || "",
        });
        continue;
      }

      if (!cn.allocatedInvoiceNumbers || cn.allocatedInvoiceNumbers.length === 0) {
        unallocatedCns.push({
          cnNo: cn.invNo,
          formattedCnRef: cn.formattedRef,
          cnIssueDate: cn.issueIso,
          cnHomeAmt: cn.homeSub,
          contactName: cn.contactName,
          status: cn.status,
          inInvCompWindow,
        });
        continue;
      }

      // Usually allocated to 1 invoice; if multi, attach to first found live invoice (or primary alloc ref)
      let parentLive = null;
      for (const allocNo of cn.allocatedInvoiceNumbers) {
        parentLive = findLiveInvoiceByAllocNo(allocNo);
        if (parentLive) break;
      }
      const primaryAlloc = cn.allocatedInvoiceNumbers[0];
      const groupKey = parentLive ? `ext:${parentLive.extId}` : `ref:${primaryAlloc.toLowerCase()}`;
      if (!groupedByParent.has(groupKey)) {
        groupedByParent.set(groupKey, {
          parentLive,
          allocNo: primaryAlloc,
          cns: [],
        });
      }
      groupedByParent.get(groupKey).cns.push({ ...cn, inInvCompWindow, inFyWindow });
    }

    const nettedPairUpgrades = [];
    const alreadyGrossUnplacedCns = [];
    const fullyCreditedUnplacedPairs = [];
    const partialCreditUnplacedInvs = [];
    const multiSliceManualReview = [];

    for (const grp of groupedByParent.values()) {
      const parentLive = grp.parentLive;
      const searchSet = parentLive
        ? parentLive.refVariants
        : buildRefVariants(grp.allocNo, formatRule, isQbTool ? "Invoice" : "ACCREC");
      const matchedSlots = findPulseMatchesByRef(searchSet, { negativeOnly: false });
      const sumCnHome = round2(grp.cns.reduce((s, c) => s + c.homeSub, 0));
      const parentGrossHome = parentLive ? parentLive.homeSub : null;

      if (matchedSlots.length > 1) {
        multiSliceManualReview.push({
          allocInvNo: parentLive?.invNo || grp.allocNo,
          slotCount: matchedSlots.length,
          pulseSum: round2(matchedSlots.reduce((s, m) => s + parseMoney(m.amount), 0)),
          parentGrossHome,
          sumCnHome,
          cns: grp.cns.map((c) => ({ cnNo: c.invNo, cnHomeAmt: c.homeSub, cnIssueDate: c.issueIso })),
        });
        continue;
      }

      if (matchedSlots.length === 1 && parentGrossHome !== null) {
        const slot = matchedSlots[0];
        const job = jobById.get(slot.job_id);
        const pulseAmt = round2(parseMoney(slot.amount));
        const expectedNet = round2(parentGrossHome + sumCnHome);
        const matchesNetted = Math.abs(pulseAmt - expectedNet) <= 1.0 && Math.abs(pulseAmt - parentGrossHome) > 0.05;
        const matchesGross = Math.abs(pulseAmt - parentGrossHome) <= 1.0;

        if (matchesNetted) {
          nettedPairUpgrades.push({
            jobId: job.id,
            jobName: job.job_name,
            customerName: job.customer_name,
            jobType: job.job_type,
            jobSheetRowNum: job.sheet_row_num,
            invoiceUuid: slot.id,
            rowOffset: Number(slot.row_offset || 0),
            slotIndex: Number(slot.slot_index || 1),
            invRef: slot.invoice_ref,
            accountingInvNo: parentLive.invNo,
            invIssueDate: parentLive.issueIso,
            invSendDate: slot.send_date || parentLive.issueIso,
            daysToPay: slot.days_to_pay ?? 30,
            invStatus: slot.status || parentLive.status || "Paid",
            ofWhichRecharged: slot.of_which_recharged,
            costMonth: slot.cost_month || "",
            currentPulseAmt: pulseAmt,
            targetGrossAmt: parentGrossHome,
            cns: grp.cns.map((c) => ({
              cnNo: c.invNo,
              formattedCnRef: c.formattedRef,
              cnIssueDate: c.issueIso,
              cnDueDate: c.dueIso || c.issueIso,
              cnStatus: canonicalizeInvoiceStatus(c.status) || "Paid",
              cnHomeAmt: c.homeSub,
              inInvCompWindow: c.inInvCompWindow,
              inFyWindow: c.inFyWindow,
            })),
          });
        } else if (matchesGross) {
          alreadyGrossUnplacedCns.push({
            jobName: job.job_name,
            invRef: slot.invoice_ref,
            pulseAmt,
            parentGrossHome,
            cns: grp.cns.map((c) => ({ cnNo: c.invNo, cnHomeAmt: c.homeSub, cnIssueDate: c.issueIso, inInvCompWindow: c.inInvCompWindow })),
          });
        } else {
          multiSliceManualReview.push({
            allocInvNo: parentLive.invNo,
            jobName: job.job_name,
            pulseAmt,
            parentGrossHome,
            expectedNet,
            sumCnHome,
            note: "Placed amount matches neither gross nor expected net",
            cns: grp.cns.map((c) => ({ cnNo: c.invNo, cnHomeAmt: c.homeSub, cnIssueDate: c.issueIso })),
          });
        }
        continue;
      }

      // Parent invoice NOT placed in Pulse
      if (parentGrossHome !== null && Math.abs(parentGrossHome + sumCnHome) <= 1.0) {
        fullyCreditedUnplacedPairs.push({
          allocInvNo: parentLive.invNo,
          invIssueDate: parentLive.issueIso,
          parentGrossHome,
          sumCnHome,
          inInvCompWindow: !invCompEffectiveStartIso || !parentLive.issueIso || parentLive.issueIso >= invCompEffectiveStartIso,
          cns: grp.cns.map((c) => ({ cnNo: c.invNo, cnHomeAmt: c.homeSub, cnIssueDate: c.issueIso, inInvCompWindow: c.inInvCompWindow })),
        });
      } else {
        partialCreditUnplacedInvs.push({
          allocInvNo: parentLive?.invNo || grp.allocNo,
          invIssueDate: parentLive?.issueIso || "",
          parentGrossHome,
          sumCnHome,
          cns: grp.cns.map((c) => ({ cnNo: c.invNo, cnHomeAmt: c.homeSub, cnIssueDate: c.issueIso, inInvCompWindow: c.inInvCompWindow })),
        });
      }
    }

    const clientSummary = {
      clientName: client.client_name,
      accountingTool,
      fyStartIso,
      invCompEffectiveStartIso,
      formatRule,
      liveInvoicesCount: liveInvoices.length,
      liveCreditNotesAllPulled: liveCreditNotes.length,
      liveCreditNotesInScope: scopedCreditNotes.length,
      dbRowsBecomingGrossCount: dbRowsBecomingGross.length,
      nettedPairUpgradesCount: nettedPairUpgrades.length,
      nettedPairCnCount: nettedPairUpgrades.reduce((s, u) => s + u.cns.length, 0),
      alreadyPlacedCount: alreadyPlacedCns.length,
      alreadyGrossUnplacedCnCount: alreadyGrossUnplacedCns.length,
      fullyCreditedUnplacedPairCount: fullyCreditedUnplacedPairs.length,
      partialCreditUnplacedInvCount: partialCreditUnplacedInvs.length,
      multiSliceManualReviewCount: multiSliceManualReview.length,
      unallocatedCnCount: unallocatedCns.length,
      nettedPairUpgrades,
      alreadyPlacedCns,
      alreadyGrossUnplacedCns,
      fullyCreditedUnplacedPairs,
      partialCreditUnplacedInvs,
      multiSliceManualReview,
      unallocatedCns,
      dbRowsBecomingGross,
    };

    if (APPLY && (dbRowsBecomingGross.length > 0 || liveCreditNotes.length > 0 || nettedPairUpgrades.length > 0)) {
      const livePersistRes = await pullNativeAccountingInvoices(ctx, { persistToDb: true });
      if (!livePersistRes?.success) {
        clientSummary.applyError = livePersistRes?.lastError || "Failed persisting accounting_invoices";
      } else {
        let appliedInvUpd = 0;
        let appliedCnPlace = 0;
        const applyErrors = [];

        for (const upg of nettedPairUpgrades) {
          const baseRowNum = Number(upg.jobSheetRowNum) >= 2 ? Number(upg.jobSheetRowNum) : 2;
          const slotRowNum = baseRowNum + (Number(upg.rowOffset) || 0);
          try {
            const updRes = await updateInvoiceSlotDirect({
              clientSheetId: ctx.clientSheetId,
              masterSheetId: ctx.masterSheetId,
              clientName: ctx.clientName,
              targetTab: "Confirmed",
              jobUuid: upg.jobId,
              invoiceUuid: upg.invoiceUuid,
              rowNum: slotRowNum,
              slotNum: upg.slotIndex || 1,
              keepJobRevenue: true,
              updateJobRevenue: false,
              invoice: {
                invoiceNo: upg.invRef,
                amount: upg.targetGrossAmt,
                sentDate: toSheetDateFormat(upg.invSendDate) || upg.invSendDate,
                daysToPay: upg.daysToPay ?? 30,
                status: upg.invStatus || "Paid",
                ...(upg.ofWhichRecharged !== null && upg.ofWhichRecharged !== undefined
                  ? { ofWhichRechgd: upg.ofWhichRecharged, costMonth: upg.costMonth || "" }
                  : {}),
              },
            });
            if (!updRes?.handled) {
              applyErrors.push(`updateInvoiceSlotDirect returned handled:false for ${upg.invRef}`);
              continue;
            }
            appliedInvUpd++;
          } catch (err) {
            applyErrors.push(`Failed restoring ${upg.invRef} on ${upg.jobName}: ${err?.message || err}`);
            continue;
          }

          for (const cn of upg.cns) {
            try {
              const placeRes = await assignInvoiceToJobDirect({
                clientSheetId: ctx.clientSheetId,
                masterSheetId: ctx.masterSheetId,
                clientName: ctx.clientName,
                jobUuid: upg.jobId,
                rowNum: slotRowNum,
                keepJobRevenue: true,
                updateJobRevenue: false,
                fromTriage: true,
                invoices: [
                  {
                    invoiceNo: cn.formattedCnRef || cn.cnNo,
                    amount: cn.cnHomeAmt,
                    sentDate: toSheetDateFormat(cn.cnIssueDate) || cn.cnIssueDate,
                    dueDate: toSheetDateFormat(cn.cnDueDate) || cn.cnDueDate,
                    status: cn.cnStatus || "Paid",
                  },
                ],
              });
              if (!placeRes?.handled) {
                applyErrors.push(`assignInvoiceToJobDirect returned handled:false for ${cn.cnNo}`);
              } else {
                appliedCnPlace++;
              }
            } catch (err) {
              applyErrors.push(`Failed placing ${cn.cnNo} onto ${upg.jobName}: ${err?.message || err}`);
            }
          }
        }

        await computeAndPersistNativeMasterComparisons(ctx, { domains: ["inv"] }).catch(() => {});
        await flushImmediateAndScheduleBackgroundClientRecomputes(null, ctx.clientName).catch(() => {});
        await logPmaActivity({
          clientName: ctx.clientName,
          category: "INVOICES",
          userEmail: "migration-script",
          action: "MIGRATE_FIRST_CLASS_CREDIT_NOTES",
          summary: `Upgraded ${appliedInvUpd} netted invoice(s) to gross and placed ${appliedCnPlace} first-class credit note(s)`,
          details: { scope: SCOPE, applyErrors },
        }).catch(() => {});

        clientSummary.appliedInvoiceUpdates = appliedInvUpd;
        clientSummary.appliedCreditNotePlacements = appliedCnPlace;
        if (applyErrors.length > 0) clientSummary.applyErrors = applyErrors;
        report.totals.appliedInvoiceUpdates += appliedInvUpd;
        report.totals.appliedCreditNotePlacements += appliedCnPlace;
      }
    }

    report.totals.liveCreditNotesAllPulled += clientSummary.liveCreditNotesAllPulled;
    report.totals.liveCreditNotesInScope += clientSummary.liveCreditNotesInScope;
    report.totals.nettedPairUpgrades += clientSummary.nettedPairUpgradesCount;
    report.totals.nettedPairCnCount += clientSummary.nettedPairCnCount;
    report.totals.alreadyPlacedCns += clientSummary.alreadyPlacedCount;
    report.totals.alreadyGrossUnplacedCns += clientSummary.alreadyGrossUnplacedCnCount;
    report.totals.fullyCreditedUnplacedPairs += clientSummary.fullyCreditedUnplacedPairCount;
    report.totals.partialCreditUnplacedInvs += clientSummary.partialCreditUnplacedInvCount;
    report.totals.multiSliceManualReview += clientSummary.multiSliceManualReviewCount;
    report.totals.unallocatedCns += clientSummary.unallocatedCnCount;
    report.totals.existingDbInvoicesBecomingGross += clientSummary.dbRowsBecomingGrossCount;
    report.clients.push(clientSummary);

    console.log(
      `• ${client.client_name} (${accountingTool}, rule=${formatRule}, InvComp>=${invCompEffectiveStartIso}): ` +
        `CNs(pulled=${clientSummary.liveCreditNotesAllPulled}, inScope=${clientSummary.liveCreditNotesInScope}) | ` +
        `nettedPairs=${clientSummary.nettedPairUpgradesCount} | ` +
        `alreadyGrossUnplaced=${clientSummary.alreadyGrossUnplacedCnCount} | ` +
        `fullyCreditedUnplaced=${clientSummary.fullyCreditedUnplacedPairCount} | ` +
        `unallocated=${clientSummary.unallocatedCnCount} | ` +
        `manualReview=${clientSummary.multiSliceManualReviewCount} | ` +
        `dbGrossBumps=${clientSummary.dbRowsBecomingGrossCount}`
    );
  }

  const outPath = path.resolve(process.cwd(), "scratch", "credit-note-migration-dry-run.json");
  fs.mkdirSync(path.dirname(outPath), { recursive: true });
  fs.writeFileSync(outPath, JSON.stringify(report, null, 2), "utf8");

  console.log("\n=== TOTALS ===");
  console.log(JSON.stringify(report.totals, null, 2));
  console.log(`Detailed report saved to: ${outPath}\n`);
}

main()
  .catch((err) => {
    console.error("Migration script failed:", err);
    process.exitCode = 1;
  })
  .finally(async () => {
    try {
      if (redisClient?.isOpen) await redisClient.quit();
    } catch {}
    process.exit(process.exitCode || 0);
  });
