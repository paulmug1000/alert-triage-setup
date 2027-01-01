/**
 * ============================================================================
 * PULSE PORTAL DIRECT COSTS SERVICE
 * ============================================================================
 * Server-only builder for `/api/portal/direct-costs`.
 * Assembles unified, deduplicated direct cost rows from Confirmed jobs,
 * Pipeline jobs (real bills only), and relational `accounting_direct_costs`
 * (including unassigned bills matching the tenant's direct costs mode), while
 * excluding bills already assigned to Monthly contractors on Outgoings.
 * ============================================================================
 */

import { resolveSupabaseSheetContext } from "./masterEngineService.js";
import { preloadClientRelationalJobsBundle } from "./relationalJobsService.js";
import { buildPortalJobsDirectFromBundle } from "./relationalJobReadService.js";
import { preloadClientRelationalMasterBundle } from "./relationalMasterService.js";
import { preloadClientRelationalInputsBundle } from "./relationalInputsService.js";
import { buildClientHeaderYmLookups } from "./phase8BridgeLayoutService.js";
import { loadTenantKeyInfo, computeFyCalendar } from "./tenantKeyInfoService.js";
import { getExternalSheetLinksMapForClient } from "./externalSheetLinksService.js";
import { resolveDirectCostsSettings, isWave10DirectCostsV2Active } from "./calcEngine/wave10DirectCostsVersion.js";
import { loadIgnoredAccountingItemsForClient } from "./ignoredAccountingItemsService.js";
import { getSupabaseAdmin, isSupabaseConfigured } from "./supabaseClient.js";
import { hasActiveAccountingIntegration, getTodayLocalIsoDate, isJobCostingStyle, isPlaceholderExpense, parseStalePushDays, DEFAULT_STALE_PUSH_DAYS } from "../utils/helpers.js";
import {
  assembleUnifiedPortalDirectCosts,
  computeCurrentFyBounds,
  normalizeDirectCostAppIdKey,
  parseInvoiceDateToYmd,
} from "../utils/portalDirectCostsHelpers.js";
import {
  deriveLegacyContractorCategories,
  isContractorCategoryHeader,
  resolveContractorCategoryName,
} from "../utils/contractorCategoriesHelpers.js";
import { extractOutgoingFyVisibility } from "../utils/outgoingFyVisibilityHelpers.js";
import { extractApPaymentRunConfig } from "./apTimingAndAllocationsSchemaStatus.js";
import { loadClientPaymentTranchesBundle } from "./paymentTranchesSchemaStatus.js";
import { loadClientMatchingLearningBundle } from "./matchingLearningService.js";
import { isSmartMatchingEnabled, serializeLearnedMatchingBundleForClient } from "../utils/matchingLearningEngine.js";
import { isSettledTranche } from "../utils/paymentTranchesEngine.js";

if (typeof window !== "undefined") {
  throw new Error(
    "SECURITY VIOLATION: services/portalDirectCostsService.js must never run in browser code."
  );
}

const MONTH_NAMES_SHORT = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"];
const UUID_WITH_OPT_SUFFIX_REGEX = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}(?:-L[a-zA-Z0-9_]+|-\d{1,3}|-part\d+)?$/i;
const QB_ID_WITH_OPT_SUFFIX_REGEX = /^\d{1,30}(?:-L[a-zA-Z0-9_]+|-\d{1,3}|-part\d+)?$/i;

function round2(n) {
  return Math.round((Number(n) || 0) * 100) / 100;
}

function parseNum(val, fallback = 0) {
  if (typeof val === "number") return Number.isFinite(val) ? val : fallback;
  const s = String(val ?? "").replace(/[£$€,\s]/g, "").trim();
  if (!s) return fallback;
  const n = parseFloat(s);
  return Number.isFinite(n) ? n : fallback;
}

function normalizeBillDetailsObj(rawBd) {
  if (!rawBd) return null;
  if (typeof rawBd === "string") {
    try {
      const parsed = JSON.parse(rawBd);
      return parsed && typeof parsed === "object" && !Array.isArray(parsed) ? parsed : null;
    } catch {
      return null;
    }
  }
  return typeof rawBd === "object" && !Array.isArray(rawBd) ? rawBd : null;
}

function summarizeBillLines(billLines = [], fallbackLineDesc = "") {
  if (Array.isArray(billLines) && billLines.length > 0) {
    const seen = new Set();
    const parts = [];
    for (const li of billLines) {
      const desc = String(li?.description || "").replace(/\s+/g, " ").trim();
      if (!desc) continue;
      const key = desc.toLowerCase();
      if (seen.has(key)) continue;
      seen.add(key);
      parts.push(desc);
      if (parts.length >= 3) break;
    }
    const joined = parts.join(" · ");
    if (joined) {
      return joined.length > 140 ? `${joined.slice(0, 137)}...` : joined;
    }
  }
  const cleanFallback = String(fallbackLineDesc || "").replace(/\s+/g, " ").trim();
  return cleanFallback.length > 140 ? `${cleanFallback.slice(0, 137)}...` : cleanFallback;
}

function resolveCurrencyMeta(tki) {
  const rawCurr = String(tki?.primary_currency || "").trim().toUpperCase();
  const rawSym = String(tki?.currency_symbol || "").trim();

  let currencySymbol = rawSym || "£";
  if (currencySymbol.toUpperCase() === "EUR" || currencySymbol === "€") currencySymbol = "€";
  else if (currencySymbol.toUpperCase() === "USD" || currencySymbol === "$") currencySymbol = "$";
  else if (currencySymbol.toUpperCase() === "GBP" || currencySymbol === "£") currencySymbol = "£";
  else if (rawCurr === "EUR") currencySymbol = "€";
  else if (rawCurr === "USD") currencySymbol = "$";
  else if (rawCurr === "GBP") currencySymbol = "£";

  const currencyCode =
    rawCurr ||
    (currencySymbol === "€" ? "EUR" : currencySymbol === "$" ? "USD" : "GBP");

  const thousandsSeparator =
    String(tki?.thousands_separator || "").trim() ||
    (currencySymbol === "€" ? "." : ",");

  return { currencySymbol, currencyCode, thousandsSeparator };
}

function normalizeProviderForCost(accountingTool = "", externalId = "", billDetails = null) {
  const fromBd = String(billDetails?.provider || "").trim().toLowerCase();
  if (fromBd === "xero" || fromBd === "quickbooks" || fromBd === "freeagent" || fromBd === "sage") return fromBd;
  const t = String(accountingTool || "").trim().toLowerCase();
  if (t.includes("xero")) return "xero";
  if (t.includes("quickbooks") || t === "qb") return "quickbooks";
  if (t.includes("freeagent")) return "freeagent";
  if (t.includes("sage")) return "sage";
  const ext = String(externalId || "").replace(/^'/, "").trim();
  if (/^FA[-_]/i.test(ext)) return "freeagent";
  if (/^SAGE[-_]/i.test(ext)) return "sage";
  if (UUID_WITH_OPT_SUFFIX_REGEX.test(ext)) return "xero";
  if (QB_ID_WITH_OPT_SUFFIX_REGEX.test(ext)) return "quickbooks";
  return "";
}

function normalizeAccountingDirectCostDbRow(rec, accountingTool = "", baseCurrency = "GBP") {
  const bd = normalizeBillDetailsObj(rec?.bill_details) || {};
  const externalId = String(rec?.external_id ?? "").replace(/^'/, "").trim();
  const provider = normalizeProviderForCost(accountingTool, externalId, bd);
  const isQuickBooks = provider === "quickbooks";

  const rateRaw = parseNum(bd.parentTotals?.currencyRate ?? rec?.currency_rate, 1);
  const currencyRate = rateRaw > 0 ? rateRaw : 1;
  const currencyCode =
    String(bd.parentTotals?.currencyCode || rec?.currency_code || baseCurrency)
      .replace(/^'/, "")
      .trim()
      .toUpperCase() || baseCurrency;

  // QB ExchangeRate is GBP-per-foreign-unit (native * rate = GBP) and table stores native;
  // Xero CurrencyRate is foreign-units-per-GBP (native / rate = GBP) and table stores GBP.
  const toGbp = (val) =>
    isQuickBooks ? round2((Number(val) || 0) * currencyRate) : round2((Number(val) || 0) / currencyRate);
  const toNativeFromGbp = (val) =>
    currencyRate === 1
      ? round2(val)
      : isQuickBooks
        ? round2((Number(val) || 0) / currencyRate)
        : round2((Number(val) || 0) * currencyRate);

  const rawNet = round2(parseNum(rec?.net_amount, 0));
  const rawVat = round2(parseNum(rec?.vat_amount, 0));
  const rawGross = round2(parseNum(rec?.gross_amount, 0) || rawNet + rawVat);
  const rawPaid = round2(parseNum(rec?.amount_paid, 0));
  const rawDue = round2(parseNum(rec?.amount_due, 0));

  const netAmountGbp = isQuickBooks ? toGbp(rawNet) : rawNet;
  const vatAmountGbp = isQuickBooks ? toGbp(rawVat) : rawVat;
  const grossAmountGbp = isQuickBooks ? toGbp(rawGross) : rawGross;
  const amountPaidGbp = isQuickBooks ? toGbp(rawPaid) : rawPaid;
  const amountDueGbp = isQuickBooks ? toGbp(rawDue) : rawDue;

  const nativeNetAmount = isQuickBooks ? rawNet : toNativeFromGbp(rawNet);
  const nativeGrossAmount = isQuickBooks ? rawGross : toNativeFromGbp(rawGross);

  const bdLines = Array.isArray(bd.billLines) ? bd.billLines : [];
  const lineSummary = summarizeBillLines(bdLines, bd.lineDescription || "");
  const entityType = String(bd.entityType || rec?.source_type || "").trim().toUpperCase();
  const isCreditNote = Boolean(
    entityType.includes("CREDIT") ||
    netAmountGbp < -0.005 ||
    grossAmountGbp < -0.005
  );

  return {
    id: rec.id,
    externalId,
    costType: String(rec.cost_type || "").trim(),
    sourceType: String(bd.entityType || rec?.source_type || "").trim(),
    supplierName: String(
      bd.supplierName ||
      (String(rec.supplier_name || "").trim() !== String(rec.description || "").trim() ? rec.supplier_name : "") ||
      ""
    ).replace(/^'/, "").trim(),
    description: String(rec.description || "").replace(/^'/, "").trim(),
    accountCode: String(rec.account_code || "").replace(/^'/, "").trim(),
    accountName: String(rec.account_name || "").replace(/^'/, "").trim(),
    txnDate: String(rec.txn_date || "").replace(/^'/, "").trim(),
    dueDate: String(rec.due_date || "").replace(/^'/, "").trim(),
    paidDate: String(rec.paid_date || "").replace(/^'/, "").trim(),
    status: String(rec.status || "").replace(/^'/, "").trim(),
    reference: String(rec.reference || "").replace(/^'/, "").trim(),
    currencyCode,
    currencyRate,
    netAmountGbp,
    vatAmountGbp,
    grossAmountGbp,
    amountPaidGbp,
    amountDueGbp,
    nativeNetAmount,
    nativeGrossAmount,
    lineSummary,
    lineCount: bdLines.length,
    billLines: bdLines.map((li) => ({
      lineId: String(li?.lineId || li?.LineItemID || li?.Id || "").trim(),
      description: String(li?.description || "").trim(),
      accountCode: String(li?.accountCode || "").trim(),
      accountName: String(li?.accountName || "").trim(),
      amountGbp: li?.amountGbp !== undefined && li?.amountGbp !== null ? round2(parseNum(li.amountGbp, 0)) : toGbp(parseNum(li?.amount, 0)),
      taxAmountGbp: li?.taxAmountGbp !== undefined && li?.taxAmountGbp !== null ? round2(parseNum(li.taxAmountGbp, 0)) : toGbp(parseNum(li?.taxAmount, 0)),
    })),
    overridePaymentDate: String(rec?.override_payment_date || "").trim(),
    overrideNote: String(rec?.override_note || "").trim(),
    overrideStatus: String(rec?.override_status || "").trim(),
    hasAttachment: Boolean(
      bd.hasAttachments ||
      bd.hasAttachment ||
      (Array.isArray(bd.attachments) && bd.attachments.length > 0)
    ),
    isCreditNote,
  };
}

export function parseOutgoingsBlocksLocal(rawNote) {
  const s = String(rawNote || "").trim();
  if (!s) return [];
  const out = [];

  // 1. Canonical OutgNotes curly-brace block syntax:
  // {App ID: ...}{Amt: ...}{Status: ...}{Rec date: ...}{Pay date: ...}{Description: ...}
  if (/\{App\s*ID:/i.test(s)) {
    const rawBlocks = s.split(/(?=\{App\s*ID:)/i).map((c) => c.trim()).filter(Boolean);
    const getTag = (chunk, key) => {
      const m = chunk.match(new RegExp(`\\{${key}:\\s*([^}]*)\\}`, "i"));
      return m ? m[1].trim() : "";
    };
    for (const chunk of rawBlocks) {
      if (!/\{App\s*ID:/i.test(chunk)) continue;
      const appId = getTag(chunk, "App\\s*ID");
      const amount = getTag(chunk, "Amt") || getTag(chunk, "Amount");
      const status = getTag(chunk, "Status");
      const recDate = getTag(chunk, "Rec\\s*date") || getTag(chunk, "Date");
      const payDate = getTag(chunk, "Pay\\s*date") || getTag(chunk, "Paid\\s*date");
      const description = getTag(chunk, "Description") || getTag(chunk, "Desc");
      if (amount || description || appId || status) {
        out.push({
          amount,
          description,
          appId,
          status,
          recDate,
          payDate,
          paidDate: payDate,
        });
      }
    }
    if (out.length > 0) return out;
  }

  // 2. Fallback legacy line-based key: value syntax
  const chunks = s.split(/\n\s*\n/).map((c) => c.trim()).filter(Boolean);
  const linesList = chunks.length > 0 ? chunks : [s];
  for (const chunk of linesList) {
    const lines = chunk.split(/\r?\n/).map((l) => l.trim()).filter(Boolean);
    if (lines.length === 0) continue;
    let amount = "";
    let description = "";
    let appId = "";
    let status = "";
    let recDate = "";
    let paidDate = "";
    for (const line of lines) {
      const mAmt = line.match(/^(?:Amount|Amt):\s*(.+)$/i);
      if (mAmt) { amount = mAmt[1].trim(); continue; }
      const mDesc = line.match(/^(?:Description|Desc):\s*(.+)$/i);
      if (mDesc) { description = mDesc[1].trim(); continue; }
      const mId = line.match(/^(?:App\s*ID|Transaction\s*ID|ID):\s*(.+)$/i);
      if (mId) { appId = mId[1].trim(); continue; }
      const mSt = line.match(/^Status:\s*(.+)$/i);
      if (mSt) { status = mSt[1].trim(); continue; }
      const mRec = line.match(/^(?:Rec\s*date|Received\s*date|Date):\s*(.+)$/i);
      if (mRec) { recDate = mRec[1].trim(); continue; }
      const mPaid = line.match(/^(?:Paid\s*Date|Pay\s*date|Date\s*Paid):\s*(.+)$/i);
      if (mPaid) { paidDate = mPaid[1].trim(); continue; }
    }
    if (amount || description || appId || status) {
      out.push({ amount, description, appId, status, recDate, payDate: paidDate, paidDate });
    }
  }
  return out;
}

function formatYmLabel(ym) {
  const m = String(ym || "").match(/^(\d{4})-(\d{2})$/);
  if (!m) return String(ym || "");
  const mo = parseInt(m[2], 10);
  const yr = m[1].slice(-2);
  return `${MONTH_NAMES_SHORT[mo - 1] || m[2]} ${yr}`;
}

function extractOutgoingsAndMonthlyContractors(inputsBundle, tki, reconRows = []) {
  const outgoingsAppIdSet = new Set();
  const ymLookups = inputsBundle
    ? buildClientHeaderYmLookups({ rollups: inputsBundle.rollups, inputsBundle })
    : null;

  const colToYm = new Map();
  if (ymLookups?.Outgoings?.colToYm instanceof Map && ymLookups.Outgoings.colToYm.size > 0) {
    for (const [cIdx, ym] of ymLookups.Outgoings.colToYm.entries()) {
      colToYm.set(Number(cIdx), String(ym));
    }
  }

  // Reconciled YYYY-MM lookup
  const reconciledYmSet = new Set();
  for (const r of reconRows || []) {
    const tab = String(r?.month_key || "").trim();
    if (!/^\d{4}$/.test(tab)) continue;
    const rawCr2Val = r.raw_cr2 && typeof r.raw_cr2 === "object" ? r.raw_cr2.value : r.raw_cr2;
    const isRecon = Boolean(
      r.is_complete === true ||
      String(r.completion_value || "").trim().toUpperCase() === "TRUE" ||
      rawCr2Val === true ||
      String(rawCr2Val || "").trim().toUpperCase() === "TRUE"
    );
    if (!isRecon) continue;
    const yy = parseInt(tab.slice(0, 2), 10);
    const mm = tab.slice(2, 4);
    reconciledYmSet.add(`${yy < 50 ? 2000 + yy : 1900 + yy}-${mm}`);
  }

  // Build available 36-month list in calendar order and annotate with fyIndex / fyLabel
  const rawContractorMonths = [];
  const seenYms = new Set();
  if (colToYm.size > 0) {
    const sortedEntries = Array.from(colToYm.entries()).sort((a, b) => a[0] - b[0]);
    for (const [, ym] of sortedEntries) {
      if (!/^\d{4}-\d{2}$/.test(ym) || seenYms.has(ym)) continue;
      seenYms.add(ym);
      rawContractorMonths.push({
        ym,
        label: formatYmLabel(ym),
        isReconciled: reconciledYmSet.has(ym),
      });
    }
  } else {
    const cal = computeFyCalendar(tki?.fy_start_date);
    for (const m of cal?.months || []) {
      if (!m?.ym || seenYms.has(m.ym)) continue;
      seenYms.add(m.ym);
      rawContractorMonths.push({
        ym: m.ym,
        label: m.label || formatYmLabel(m.ym),
        isReconciled: reconciledYmSet.has(m.ym),
      });
    }
  }

  const availableContractorMonths = [];
  for (let i = 0; i < rawContractorMonths.length; i += 12) {
    const band = rawContractorMonths.slice(i, i + 12);
    const fyIndex = Math.floor(i / 12) + 1;
    const lastYm = band[band.length - 1]?.ym || "";
    const fyMatch = String(lastYm).match(/^(\d{4})-/);
    const fyLabel = fyMatch ? `FY${fyMatch[1].slice(-2)}` : `FY${fyIndex}`;
    for (const m of band) {
      availableContractorMonths.push({
        ...m,
        fyIndex,
        fyLabel,
      });
    }
  }

  const contractorItemsMap = new Map();
  const itemById = new Map();
  const itemByRow = new Map();
  const contractorEntries = inputsBundle?.contractorEntries || [];

  const rawContractorItems = [];
  for (const it of inputsBundle?.outgoingItems || []) {
    if (!it) continue;
    if (it.id) itemById.set(it.id, it);
    const hasValidRow = it.sheet_row_num != null && it.sheet_row_num !== "" && Number.isInteger(Number(it.sheet_row_num));
    const rowNum = hasValidRow ? Number(it.sheet_row_num) : null;
    if (rowNum !== null) itemByRow.set(rowNum, it);

    const secLow = String(it.section || "").trim().toLowerCase();
    if (rowNum === 111 || secLow === "making_up_cos") continue;
    const isContractorRow =
      secLow === "contractor" || (rowNum !== null && rowNum >= 13 && rowNum <= 110);
    if (!isContractorRow) continue;
    rawContractorItems.push(it);
  }

  rawContractorItems.sort((a, b) => {
    const ra = a.sheet_row_num != null && Number.isInteger(Number(a.sheet_row_num)) ? Number(a.sheet_row_num) : 999999;
    const rb = b.sheet_row_num != null && Number.isInteger(Number(b.sheet_row_num)) ? Number(b.sheet_row_num) : 999999;
    if (ra !== rb) return ra - rb;
    return (Number(a.sort_order ?? 0)) - (Number(b.sort_order ?? 0));
  });
  const hasExplicitTypes = rawContractorItems.some((it) => it.row_type !== undefined);
  const normalizedContractorItems = hasExplicitTypes
    ? rawContractorItems
    : deriveLegacyContractorCategories(rawContractorItems);

  for (const it of normalizedContractorItems) {
    const hasValidRow = it.sheet_row_num != null && it.sheet_row_num !== "" && Number.isInteger(Number(it.sheet_row_num));
    const rowNum = hasValidRow ? Number(it.sheet_row_num) : null;
    if (isContractorCategoryHeader(it)) continue;

    const cName = String(it.name || it.raw_scalars?.["0"] || "").trim();
    if (!cName) continue;

    const amountsByYm = Object.create(null);
    if (it.monthly_amounts && typeof it.monthly_amounts === "object") {
      for (const [colKey, rawVal] of Object.entries(it.monthly_amounts)) {
        const ym = colToYm.get(Number(colKey));
        if (ym && rawVal !== "" && rawVal !== null && rawVal !== undefined) {
          amountsByYm[ym] = round2(parseNum(rawVal, 0));
        }
      }
    }
    if (it.monthly_ym_amounts && typeof it.monthly_ym_amounts === "object") {
      for (const [ym, rawVal] of Object.entries(it.monthly_ym_amounts)) {
        if (/^\d{4}-\d{2}$/.test(ym) && rawVal !== "" && rawVal !== null && rawVal !== undefined) {
          amountsByYm[ym] = round2(parseNum(rawVal, 0));
        }
      }
    }

    contractorItemsMap.set(it.id || `row:${rowNum}`, {
      outgoingItemUuid: it.id || "",
      name: cName,
      categoryName: resolveContractorCategoryName(it),
      vat: String(it.vat_applicable ?? it.vat_yn ?? it.raw_scalars?.["1"] ?? "Yes").trim() || "Yes",
      invTiming: String(it.invoice_timing ?? it.inv_timing ?? it.raw_scalars?.["2"] ?? "").trim(),
      payTiming: String(it.payment_timing ?? it.pay_timing ?? it.raw_scalars?.["3"] ?? "").trim(),
      fyVisibility: extractOutgoingFyVisibility(it),
      amountsByYm,
      blocksByYm: Object.create(null),
    });
  }

  // Primary source: normalized pulse_contractor_entries
  for (const ce of contractorEntries) {
    const hasCeRow = ce?.sheet_row_num != null && ce.sheet_row_num !== "" && Number.isInteger(Number(ce.sheet_row_num));
    const ceRow = hasCeRow ? Number(ce.sheet_row_num) : null;
    const parentItem =
      (ce.outgoing_item_id && itemById.get(ce.outgoing_item_id)) ||
      (ceRow !== null && itemByRow.get(ceRow)) ||
      null;
    const parentSecLow = String(parentItem?.section || "").trim().toLowerCase();
    if (ceRow === 111 || parentSecLow === "making_up_cos") continue;

    const ym = String(ce.period_ym || "").trim() || colToYm.get(Number(ce.sheet_col_idx)) || "";
    const blks = parseOutgoingsBlocksLocal(ce.raw_block).map((blk) => ({
      ...blk,
      ...(ce.id ? { id: ce.id, entryId: ce.id } : {}),
    }));
    const parentKey = parentItem?.id || (ceRow !== null ? `row:${ceRow}` : "");
    const targetEntry = parentKey ? contractorItemsMap.get(parentKey) : null;

    if (blks.length > 0) {
      if (targetEntry && ym) {
        targetEntry.blocksByYm[ym] = [...(targetEntry.blocksByYm[ym] || []), ...blks];
      }
      for (const blk of blks) {
        const idKey = normalizeDirectCostAppIdKey(blk.appId);
        if (idKey) outgoingsAppIdSet.add(idKey);
      }
    } else {
      const extAppId = String(ce.external_app_id || "").trim();
      const ceAmtNum = parseNum(ce.amount, 0);
      const ceDesc = String(ce.description || "").trim();
      const ceStatus = String(ce.status || "").trim();
      const isDbPlaceholder =
        ce.is_placeholder === true ||
        isPlaceholderExpense(extAppId, ceDesc, ceStatus);
      if (extAppId) {
        const idKey = normalizeDirectCostAppIdKey(extAppId);
        if (idKey) outgoingsAppIdSet.add(idKey);
      }
      if (targetEntry && ym && (extAppId || (isDbPlaceholder && Math.abs(ceAmtNum) > 0.004))) {
        const recDateVal = String(ce.received_date || "").trim();
        const payDateVal = String(ce.payment_date ?? ce.paid_date ?? "").trim();
        targetEntry.blocksByYm[ym] = [
          ...(targetEntry.blocksByYm[ym] || []),
          {
            ...(ce.id ? { id: ce.id, entryId: ce.id } : {}),
            amount: ce.amount !== undefined && ce.amount !== null ? String(ce.amount) : "",
            description: ceDesc || (isDbPlaceholder ? `Placeholder Entry - ${targetEntry.name}` : ""),
            appId: extAppId || `PLACE-EXP-DB-${String(ce.id || ym).slice(0, 8)}`,
            status: ceStatus || (isDbPlaceholder ? "Placeholder" : ""),
            recDate: recDateVal,
            payDate: payDateVal,
            paidDate: payDateVal,
          },
        ];
      }
    }
  }

  // Per-(item, ym) fallback: hydrate cell_notes / field_notes for any month without normalized blocks
  for (const it of normalizedContractorItems) {
    if (isContractorCategoryHeader(it)) continue;
    const hasValidRow = it.sheet_row_num != null && it.sheet_row_num !== "" && Number.isInteger(Number(it.sheet_row_num));
    const rowNum = hasValidRow ? Number(it.sheet_row_num) : null;
    const targetEntry = contractorItemsMap.get(it.id || `row:${rowNum}`);
    if (!targetEntry) continue;

    const notesObj = it.cell_notes && typeof it.cell_notes === "object" ? it.cell_notes : {};
    for (const [colKey, noteVal] of Object.entries(notesObj)) {
      const cIdx = Number(colKey);
      if (!Number.isInteger(cIdx)) continue;
      const ym = colToYm.get(cIdx) || "";
      const blks = parseOutgoingsBlocksLocal(noteVal);
      if (ym && blks.length > 0 && !(targetEntry.blocksByYm[ym]?.length > 0)) {
        targetEntry.blocksByYm[ym] = blks;
      }
      for (const blk of blks) {
        const idKey = normalizeDirectCostAppIdKey(blk.appId);
        if (idKey) outgoingsAppIdSet.add(idKey);
      }
    }
    const fieldNotes = it.field_notes && typeof it.field_notes === "object" ? it.field_notes : {};
    for (const [fKey, noteVal] of Object.entries(fieldNotes)) {
      if (!fKey.startsWith("ym:")) continue;
      const ym = fKey.slice(3).trim();
      const blks = parseOutgoingsBlocksLocal(noteVal);
      if (ym && blks.length > 0 && !(targetEntry.blocksByYm[ym]?.length > 0)) {
        targetEntry.blocksByYm[ym] = blks;
      }
      for (const blk of blks) {
        const idKey = normalizeDirectCostAppIdKey(blk.appId);
        if (idKey) outgoingsAppIdSet.add(idKey);
      }
    }
  }

  for (const entry of contractorItemsMap.values()) {
    for (const [ym, blks] of Object.entries(entry.blocksByYm)) {
      if (
        !Object.prototype.hasOwnProperty.call(entry.amountsByYm, ym) &&
        Array.isArray(blks) &&
        blks.length > 0
      ) {
        entry.amountsByYm[ym] = round2(blks.reduce((s, b) => s + parseNum(b?.amount, 0), 0));
      }
    }
  }

  return {
    outgoingsAppIdSet,
    monthlyContractors: Array.from(contractorItemsMap.values()),
    availableContractorMonths,
  };
}

export async function buildPortalDirectCostsPayload({
  sheets,
  clientSheetId,
  clientName = "",
}) {
  const sbCtx = await resolveSupabaseSheetContext({
    spreadsheetId: clientSheetId,
    clientName,
  }).catch(() => null);

  let confirmedJobs = [];
  let pipelineJobs = [];
  let accountingDirectCosts = [];
  let excludeDeleted = true;
  let tki = null;
  let outgoingsAppIdSet = new Set();
  let monthlyContractors = [];
  let availableContractorMonths = [];
  let ignoredDirectCosts = [];
  let tranchesBundleRes = { byJobExpenseId: new Map(), byContractorEntryId: new Map() };
  let learnedBundle = null;

  const canUseRelationalJobs = Boolean(
    sbCtx?.clientId && sbCtx?.jobsMode === "relational" && sbCtx?.jobsReadMode === "relational"
  );

  if (sbCtx?.clientId) {
    const supabase = isSupabaseConfigured() ? getSupabaseAdmin() : null;
    const [tkiRes, relBundleRes, extLinksRes, masterBundleRes, inputsBundleRes, reconRes, ignoredDcRes, trRes, lmRes] = await Promise.all([
      loadTenantKeyInfo(sbCtx.clientId, { includeConnectorState: false }).catch(() => null),
      canUseRelationalJobs
        ? preloadClientRelationalJobsBundle(sbCtx, { includeConfirmed: true, includePipeline: true }).catch(() => null)
        : Promise.resolve(null),
      getExternalSheetLinksMapForClient(sbCtx.clientId).catch(() => ({ byJobId: {}, byTabRow: {} })),
      preloadClientRelationalMasterBundle(sbCtx, { tables: ["directCosts"] }).catch(() => null),
      preloadClientRelationalInputsBundle(sbCtx, { includeOutgoings: true, includeOutgNotes: true }).catch(() => null),
      supabase
        ? supabase
            .from("bank_recon_periods")
            .select("month_key, is_complete, raw_cr2, completion_value")
            .eq("client_id", sbCtx.clientId)
            .then((r) => r?.data || [])
            .catch(() => [])
        : Promise.resolve([]),
      loadIgnoredAccountingItemsForClient(sbCtx.clientId, { itemType: "direct_cost" }).catch(() => []),
      supabase
        ? loadClientPaymentTranchesBundle(supabase, sbCtx.clientId).catch(() => ({ byJobExpenseId: new Map(), byContractorEntryId: new Map() }))
        : Promise.resolve({ byJobExpenseId: new Map(), byContractorEntryId: new Map() }),
      loadClientMatchingLearningBundle(null, { clientId: sbCtx.clientId }).catch(() => null),
    ]);
    tranchesBundleRes = trRes || { byJobExpenseId: new Map(), byContractorEntryId: new Map() };

    tki = tkiRes;
    learnedBundle = isSmartMatchingEnabled(tkiRes) ? lmRes : null;
    ignoredDirectCosts = Array.isArray(ignoredDcRes) ? ignoredDcRes : [];

    if (relBundleRes) {
      const hasConf = Boolean(
        relBundleRes.tabHeaders?.Confirmed || (relBundleRes.jobsByTab?.Confirmed || []).length > 0
      );
      const hasPipe = Boolean(
        relBundleRes.tabHeaders?.Pipeline || (relBundleRes.jobsByTab?.Pipeline || []).length > 0
      );
      const isJobCosting = isJobCostingStyle({
        keyInfoD11: tki?.job_costing_style || "",
        headers: [],
      });
      confirmedJobs = hasConf
        ? buildPortalJobsDirectFromBundle(relBundleRes, "Confirmed", {
            isJobCosting,
            extLinksMap: extLinksRes,
          })
        : [];
      pipelineJobs = hasPipe
        ? buildPortalJobsDirectFromBundle(relBundleRes, "Pipeline", {
            isJobCosting,
            extLinksMap: extLinksRes,
          })
        : [];
    } else if (sheets && clientSheetId) {
      const { buildPortalKeyDataPayload } = await import("../pages/api/portal/key-data.js");
      const kd = await buildPortalKeyDataPayload({ sheets, clientSheetId, clientName });
      confirmedJobs = kd?.jobs?.confirmed || [];
      pipelineJobs = kd?.jobs?.pipeline || [];
    }

    const accountingTool = String(tki?.accounting_tool || "None").trim() || "None";
    const { currencyCode } = resolveCurrencyMeta(tki);

    if (masterBundleRes) {
      const cfg = masterBundleRes.config || {};
      const rawCa1Excl =
        cfg?.dir_comp_controls?.ca1Excl ??
        cfg?.jnl_app_list_meta?.headerRows?.[0]?.[78] ??
        "Yes";
      excludeDeleted = String(rawCa1Excl).trim().toLowerCase() !== "no";

      const rawAcctRows = Array.isArray(masterBundleRes.accountingDirectCosts)
        ? masterBundleRes.accountingDirectCosts
        : [];
      accountingDirectCosts = rawAcctRows.map((rec) =>
        normalizeAccountingDirectCostDbRow(rec, accountingTool, currencyCode)
      );
    }

    const extracted = extractOutgoingsAndMonthlyContractors(inputsBundleRes, tki, reconRes);
    outgoingsAppIdSet = extracted.outgoingsAppIdSet;
    monthlyContractors = extracted.monthlyContractors;
    availableContractorMonths = extracted.availableContractorMonths;

    // Enrich placed monthly contractor blocks with synced accounting bill metadata for expandable month details
    if (accountingDirectCosts.length > 0 && monthlyContractors.length > 0) {
      const acctByAppIdKey = new Map();
      for (const acct of accountingDirectCosts) {
        const key = normalizeDirectCostAppIdKey(acct?.externalId || acct?.appId);
        if (key && !acctByAppIdKey.has(key)) {
          acctByAppIdKey.set(key, acct);
        }
      }
      if (acctByAppIdKey.size > 0) {
        monthlyContractors = monthlyContractors.map((c) => {
          const blocksByYm = c?.blocksByYm;
          if (!blocksByYm || typeof blocksByYm !== "object") return c;
          let changed = false;
          const nextBlocksByYm = Object.create(null);
          for (const [ym, blks] of Object.entries(blocksByYm)) {
            if (!Array.isArray(blks) || blks.length === 0) {
              nextBlocksByYm[ym] = blks;
              continue;
            }
            nextBlocksByYm[ym] = blks.map((b) => {
              const key = normalizeDirectCostAppIdKey(b?.appId);
              const acct = key ? acctByAppIdKey.get(key) : null;
              if (!acct) return b;
              changed = true;
              return {
                ...b,
                supplier: String(acct.supplierName || b?.supplier || "").trim(),
                reference: String(acct.reference || b?.reference || "").trim(),
                accountName: String(acct.accountName || b?.accountName || "").trim(),
                vatAmount: Number.isFinite(Number(acct.vatAmountGbp)) ? Number(acct.vatAmountGbp) : null,
                grossAmount: Number.isFinite(Number(acct.grossAmountGbp)) ? Number(acct.grossAmountGbp) : null,
                dueDate: String(acct.dueDate || b?.dueDate || "").trim(),
                currencyCode: String(acct.currencyCode || currencyCode || "GBP").trim(),
                hasAttachment: Boolean(acct.hasAttachment),
              };
            });
          }
          return changed ? { ...c, blocksByYm: nextBlocksByYm } : c;
        });
      }
    }
  } else if (sheets && clientSheetId) {
    const { buildPortalKeyDataPayload } = await import("../pages/api/portal/key-data.js");
    const kd = await buildPortalKeyDataPayload({ sheets, clientSheetId, clientName });
    confirmedJobs = kd?.jobs?.confirmed || [];
    pipelineJobs = kd?.jobs?.pipeline || [];

    if (kd?.outgoings) {
      const monthYmsMap = kd.outgoings.monthYms || {};
      const headersMap = kd.outgoings.headers || {};
      const recsMap = kd.outgoings.reconciledMonths || {};
      const fyLabelsMap = kd.outgoings.fyLabels || {};
      const sortedYears = Object.keys(monthYmsMap)
        .map((k) => Number(k))
        .filter((n) => Number.isInteger(n) && n >= 1)
        .sort((a, b) => a - b);

      const seenFallbackYms = new Set();
      const fallbackMonths = [];
      for (const yr of sortedYears) {
        const yms = Array.isArray(monthYmsMap[yr]) ? monthYmsMap[yr] : [];
        const hdrs = Array.isArray(headersMap[yr]) ? headersMap[yr] : [];
        const recs = Array.isArray(recsMap[yr]) ? recsMap[yr] : [];
        const lastYm = yms[yms.length - 1] || "";
        const fyMatch = String(lastYm).match(/^(\d{4})-/);
        const fyLabel = fyLabelsMap[yr] || (fyMatch ? `FY${fyMatch[1].slice(-2)}` : `FY${yr}`);
        yms.forEach((ym, idx) => {
          if (!/^\d{4}-\d{2}$/.test(String(ym || "")) || seenFallbackYms.has(ym)) return;
          seenFallbackYms.add(ym);
          fallbackMonths.push({
            ym,
            label: hdrs[idx] || formatYmLabel(ym),
            isReconciled: Boolean(recs[idx]),
            fyIndex: yr,
            fyLabel,
          });
        });
      }
      availableContractorMonths = fallbackMonths;

      const rawContractors = Array.isArray(kd.outgoings.contractors) ? kd.outgoings.contractors : [];
      monthlyContractors = rawContractors
        .filter((c) => c && !isContractorCategoryHeader(c) && String(c.name || "").trim())
        .map((c) => {
          const amountsByYm = Object.create(null);
          const blocksByYm = Object.create(null);
          for (const yr of sortedYears) {
            const yms = Array.isArray(monthYmsMap[yr]) ? monthYmsMap[yr] : [];
            const rawVals = c.rawAllocations?.[yr] || c.allocations?.[yr] || [];
            const yrBlocks = c.monthlyBlocks?.[yr] || [];
            yms.forEach((ym, idx) => {
              if (!/^\d{4}-\d{2}$/.test(String(ym || ""))) return;
              if (rawVals[idx] !== undefined && rawVals[idx] !== null && rawVals[idx] !== "") {
                amountsByYm[ym] = round2(parseNum(rawVals[idx], 0));
              }
              const blks = Array.isArray(yrBlocks[idx]) ? yrBlocks[idx] : [];
              if (blks.length > 0) {
                blocksByYm[ym] = blks.map((b) => ({
                  appId: String(b?.appId || "").trim(),
                  amount: String(b?.netAmount ?? b?.amount ?? 0),
                  status: String(b?.status || "").trim(),
                  recDate: String(b?.recDate || "").trim(),
                  payDate: String(b?.payDate || b?.paidDate || "").trim(),
                  paidDate: String(b?.paidDate || b?.payDate || "").trim(),
                  description: String(b?.rawDesc || b?.description || "").trim(),
                }));
              }
            });
          }
          return {
            outgoingItemUuid: c.outgoingItemUuid || "",
            name: String(c.name || "").trim(),
            categoryName: resolveContractorCategoryName(c),
            vat: String(c.vat || "Yes").trim() || "Yes",
            invTiming: String(c.invTiming || "").trim(),
            payTiming: String(c.payTiming || "").trim(),
            fyVisibility: c.fyVisibility || null,
            amountsByYm,
            blocksByYm,
          };
        });
    }
  }

  const accountingTool = String(tki?.accounting_tool || "None").trim() || "None";
  const { currencySymbol, currencyCode, thousandsSeparator } = resolveCurrencyMeta(tki);
  const tenantVatRate =
    tki?.vat_rate !== null && tki?.vat_rate !== undefined && Number.isFinite(Number(tki.vat_rate))
      ? Number(tki.vat_rate)
      : 0.2;
  const todayYmd = getTodayLocalIsoDate();
  const pulseStartYmd = parseInvoiceDateToYmd(tki?.fy_start_date || tki?.sheet_fy_start_date || "");
  const fyBounds = computeCurrentFyBounds(tki?.fy_start_date || tki?.sheet_fy_start_date || "", todayYmd);

  const mode = String(tki?.revenue_or_income_mode || "Revenue").trim() || "Revenue";
  const rawDcMode = String(tki?.direct_costs_mode || "Contractors").trim();
  const directCostsMode =
    mode === "Income" || rawDcMode.toLowerCase().includes("pass")
      ? "Pass-through"
      : "Contractors";

  const contractorCategories = Array.isArray(tki?.contractor_categories) ? tki.contractor_categories : [];
  const passThroughCategories = Array.isArray(tki?.passthrough_categories) ? tki.passthrough_categories : [];

  const apPaymentRunConfig = extractApPaymentRunConfig(tki);
  const stalePushDays = parseStalePushDays(
    tki?.automation_config?.invoices?.stalePushDays,
    DEFAULT_STALE_PUSH_DAYS
  );
  const isWave10 = isWave10DirectCostsV2Active(tki);
  const dcCfg = resolveDirectCostsSettings(tki);
  const assembled = assembleUnifiedPortalDirectCosts({
    confirmedJobs,
    pipelineJobs,
    accountingDirectCosts,
    outgoingsAppIdSet,
    directCostsMode,
    contractorCategories,
    passThroughCategories,
    excludeDeleted,
    tenantVatRate,
    tenantCurrencyCode: currencyCode,
    thousandsSeparator,
    todayYmd,
    pulseStartYmd,
    ignoredDirectCosts,
    apPaymentRunConfig,
    stalePushDays,
  });

  const jobsById = Object.create(null);
  for (const j of [...confirmedJobs, ...pipelineJobs]) {
    if (j?.id && !Object.prototype.hasOwnProperty.call(jobsById, j.id)) {
      jobsById[j.id] = j;
    }
  }

  const trByExpId = tranchesBundleRes?.byJobExpenseId instanceof Map ? tranchesBundleRes.byJobExpenseId : new Map();
  const trByCeId = tranchesBundleRes?.byContractorEntryId instanceof Map ? tranchesBundleRes.byContractorEntryId : new Map();
  const attachTrSummary = (row, trList) => {
    if (!Array.isArray(trList) || trList.length === 0) return row;
    const allSlotUuids = Array.from(
      new Set([
        row?.primaryExpenseUuid,
        ...(Array.isArray(row?.attachedJobs)
          ? row.attachedJobs.flatMap((aj) => [
              aj?.expenseUuid,
              ...(Array.isArray(aj?.slotUuids) ? aj.slotUuids : []),
            ])
          : []),
      ].filter(Boolean))
    );
    const isMultiSlot =
      Boolean(row?.isMultiJobSplit) ||
      allSlotUuids.length > 1 ||
      (Array.isArray(row?.attachedJobs) && row.attachedJobs.length > 1) ||
      String(row?.status || "").toLowerCase().includes("part-paid");
    const settledLegs = trList.filter(isSettledTranche);
    const openLegs = trList.filter((t) => !isSettledTranche(t));
    const paidNet = Math.round(settledLegs.reduce((s, t) => s + (Number(t.amount_net) || 0), 0) * 100) / 100;
    const balNet = Math.round(openLegs.reduce((s, t) => s + (Number(t.amount_net) || 0), 0) * 100) / 100;
    const paidGross = Math.round(settledLegs.reduce((s, t) => s + (Number(t.amount_gross ?? (Number(t.amount_net) || 0) + (Number(t.amount_vat) || 0)) || 0), 0) * 100) / 100;
    const balGross = Math.round(openLegs.reduce((s, t) => s + (Number(t.amount_gross ?? (Number(t.amount_net) || 0) + (Number(t.amount_vat) || 0)) || 0), 0) * 100) / 100;
    const totalNet = Math.abs(Math.round((paidNet + balNet) * 100) / 100);
    const totalGross = Math.abs(Math.round((paidGross + balGross) * 100) / 100);
    const pctPaid = totalNet > 0.005
      ? Math.max(0, Math.min(100, Math.round((paidNet / totalNet) * 100)))
      : totalGross > 0.005
        ? Math.max(0, Math.min(100, Math.round((paidGross / totalGross) * 100)))
        : 0;
    const nextOpenLeg = [...openLegs]
      .sort((a, b) => String(a.override_payment_date || a.expected_or_paid_date || "9999-99-99").localeCompare(String(b.override_payment_date || b.expected_or_paid_date || "9999-99-99")))[0] || null;
    const nextOpenDate = nextOpenLeg
      ? String(nextOpenLeg.override_payment_date || nextOpenLeg.expected_or_paid_date || "").trim()
      : "";
    if (isMultiSlot) {
      return {
        ...row,
        ...(nextOpenDate && Object.prototype.hasOwnProperty.call(row, "paymentDate") ? { paymentDate: nextOpenDate } : {}),
        paymentTranches: trList,
        trancheCount: trList.length,
        openTrancheCount: openLegs.length,
      };
    }
    const derivedStatus = openLegs.length === 0 && settledLegs.length > 0
      ? "Paid"
      : settledLegs.length > 0 && openLegs.length > 0
        ? "Part-paid"
        : row.status;
    return {
      ...row,
      status: derivedStatus,
      ...(nextOpenDate && Object.prototype.hasOwnProperty.call(row, "paymentDate") ? { paymentDate: nextOpenDate } : {}),
      ...(Object.prototype.hasOwnProperty.call(row, "paidGrossAmount") ? { paidGrossAmount: paidGross, balanceGrossAmount: balGross, percentPaid: pctPaid } : {}),
      paymentTranches: trList,
      trancheCount: trList.length,
      openTrancheCount: openLegs.length,
      paidNetAmount: paidNet,
      balanceNetAmount: balNet,
    };
  };
  const keepDualUnassigned =
    isWave10 &&
    String(mode || "").trim().toLowerCase() === "income" &&
    dcCfg.useDirectContractorCosts &&
    dcCfg.useDirectPassthroughCosts &&
    Array.isArray(assembled.unassignedContractorItems) &&
    assembled.unassignedContractorItems.length > 0;
  const mergedAssembledItems = keepDualUnassigned
    ? [
        ...(assembled.items || []),
        ...assembled.unassignedContractorItems.filter(
          (ci) => ci && !(assembled.items || []).some((it) => it?.id && it.id === ci.id)
        ),
      ]
    : assembled.items || [];
  const enrichedItems = mergedAssembledItems.map((item) =>
    item?.primaryExpenseUuid ? attachTrSummary(item, trByExpId.get(item.primaryExpenseUuid)) : item
  );
  const enrichedContractors = (monthlyContractors || []).map((c) => {
    const blocksByYm = c?.blocksByYm;
    if (!blocksByYm || typeof blocksByYm !== "object" || trByCeId.size === 0) return c;
    const nextBlocksByYm = {};
    for (const [ym, blks] of Object.entries(blocksByYm)) {
      nextBlocksByYm[ym] = Array.isArray(blks)
        ? blks.map((b) => {
            const trKey = b?.entryId || b?.id || "";
            return trKey && trByCeId.has(trKey) ? attachTrSummary(b, trByCeId.get(trKey)) : b;
          })
        : blks;
    }
    return { ...c, blocksByYm: nextBlocksByYm };
  });

  return {
    _schemaV: 2,
    _cachedAt: new Date().toISOString(),
    mode,
    directCostsMode,
    isDualDirectCostsV2: isWave10,
    useDirectContractorCosts: dcCfg.useDirectContractorCosts,
    useDirectPassthroughCosts: dcCfg.useDirectPassthroughCosts,
    jobContractorEntriesCount: assembled.jobContractorEntriesCount ?? assembled.jobEntriesCount,
    apPaymentRunConfig,
    accountingTool,
    hasAccountingIntegration: hasActiveAccountingIntegration(accountingTool),
    crmTool: String(tki?.crm_tool || "None").trim() || "None",
    crmDrives: String(tki?.crm_drives || "NA").trim() || "NA",
    currencySymbol,
    currencyCode,
    thousandsSeparator,
    vatRate: tenantVatRate,
    pulseStartYmd,
    hasPrePulseItems: assembled.hasPrePulseItems,
    fyStartYmd: fyBounds.fyStartYmd,
    fyEndYmd: fyBounds.fyEndYmd,
    todayYmd,
    items: enrichedItems,
    unassignedContractorItems: assembled.unassignedContractorItems || [],
    ignoredItems: ignoredDirectCosts,
    jobEntriesCount: assembled.jobEntriesCount,
    unassignedCount: assembled.unassignedCount,
    jobsById,
    monthlyContractors: enrichedContractors,
    availableContractorMonths,
    smartMatchingEnabled: isSmartMatchingEnabled(tki),
    learnedMatchingBundle: serializeLearnedMatchingBundleForClient(learnedBundle),
  };
}
