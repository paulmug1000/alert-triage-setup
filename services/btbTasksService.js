// @ts-check
/**
 * ============================================================================
 * BEYOND THE BLUEPRINT (BTB) ADMIN TASKS SERVICE (`services/btbTasksService.js`)
 * ============================================================================
 * Orchestrates the guided monthly close, BD fees payment tracking, Xero draft
 * accrual bill creation, month-end potential invoices email, and configurable
 * active conversations destination cell for Beyond the Blueprint.
 *
 * Strictly admin-only and server-only (`AGENTS.md` Rules 13, 14, 15).
 * ============================================================================
 */

import { getSupabaseAdmin, fetchAllPagedRows } from "./supabaseClient.js";
import { resolveSupabaseSheetContext } from "./masterEngineService.js";
import { getSheetsClient, getPrimaryRawGoogleClients, withRetry, getSheetGid } from "./sheetsClient.js";
import { resolveBrokerTokenInProcess } from "./brokerTokenService.js";
import { fetchXeroWithRetry_ } from "./nativeConnectorUtils.js";
import { parseXeroDate } from "./xeroService.js";
import { fetchVatData } from "./vatService.js";
import { logPmaActivity } from "./pmaLogger.js";
import { getCanonicalAcSheetId } from "./userPermissions.js";
import {
  extractBeyondTheBlueprintConversationsFromGrid,
  syncBeyondTheBlueprintConversations_,
} from "./masterSyncEngine.js";
import { loadExternalCrmGrid } from "./nativeCrmPullService.js";
import { loadEstateConnectorConfigsMap } from "./stage6SchemaStatus.js";
import { checkStage4SchemaStatus } from "./stage4SchemaStatus.js";
import { sanitizeFormulaInput } from "../utils/helpers.js";
import {
  BTB_CLIENT_NAME,
  BTB_DASHNOS_PARTNERS,
  BTB_PARTNER_MAP,
  BTB_PARTNERS,
  DEFAULT_BTB_CONVERSATIONS_CELL,
  buildBdFeesRowFormulas,
  buildPotentialInvoiceDefaultLine,
  buildPotentialInvoicesEmailText,
  buildSafeNegatedSumFormula,
  buildSafePositiveSumFormula,
  buildWinFeesEmailText,
  computeBdFeesRowAllocations,
  excelSerialToYmd,
  findDashNosMonthColumn,
  formatBdFeesInvoiceDate,
  formatBdFeesMonthHeader,
  formatFullMonthYear,
  formatNumberTabAsOfText,
  formatShortSlashDate,
  getCurrentMonthYm,
  getMonthEndYmd,
  getMonthStartYmd,
  getPreviousMonthYm,
  idx0ToColLetter,
  parseBtbConversationsCell,
  parseMonthYmFromSheetHeader,
  resolvePartnerKeyFromName,
  round2,
  shiftMonthYm,
  ymdToExcelSerial,
} from "../utils/btbTasksHelpers.js";

if (typeof window !== "undefined") {
  throw new Error("SECURITY VIOLATION: services/btbTasksService.js must never run in browser code.");
}

const YM_RE = /^\d{4}-\d{2}$/;
const YMD_RE = /^\d{4}-\d{2}-\d{2}$/;
const BTB_STATE_KEY_PREFIX = "btb_monthly_close:";

function assertValidYm(monthYm) {
  const s = String(monthYm || "").trim();
  if (!YM_RE.test(s)) {
    throw Object.assign(new Error("Invalid month format. Expected YYYY-MM."), { statusCode: 400 });
  }
  const mo = Number(s.slice(5, 7));
  if (mo < 1 || mo > 12) {
    throw Object.assign(new Error("Invalid calendar month."), { statusCode: 400 });
  }
  return s;
}

function parseReportNumber(raw) {
  if (raw === null || raw === undefined || raw === "") return 0;
  if (typeof raw === "number") return Number.isFinite(raw) ? round2(raw) : 0;
  let s = String(raw).trim();
  if (!s) return 0;
  const isParenNeg = /^\(.*\)$/.test(s);
  s = s.replace(/[(),£$€,\s]/g, "");
  const n = Number(s);
  if (!Number.isFinite(n)) return 0;
  return round2(isParenNeg ? -Math.abs(n) : n);
}

function parseFlexibleSheetDateToYmd(val) {
  if (val === null || val === undefined || val === "") return "";
  if (typeof val === "number" && Number.isFinite(val) && val > 20000 && val < 100000) {
    return excelSerialToYmd(val);
  }
  const s = String(val).trim();
  if (!s) return "";
  if (/^\d{5}$/.test(s)) return excelSerialToYmd(Number(s));
  if (YMD_RE.test(s)) return s;
  const ddmmyyyy = /^(\d{1,2})\/(\d{1,2})\/(\d{2,4})$/.exec(s);
  if (ddmmyyyy) {
    let yr = Number(ddmmyyyy[3]);
    if (yr < 100) yr += 2000;
    return `${yr}-${String(Number(ddmmyyyy[2])).padStart(2, "0")}-${String(Number(ddmmyyyy[1])).padStart(2, "0")}`;
  }
  const dMmmY = /^(\d{1,2})[\s-]+([A-Za-z]{3,9})[\s-]+(\d{2,4})$/.exec(s);
  if (dMmmY) {
    const months = ["jan", "feb", "mar", "apr", "may", "jun", "jul", "aug", "sep", "oct", "nov", "dec"];
    const mIdx = months.indexOf(dMmmY[2].toLowerCase().slice(0, 3));
    if (mIdx !== -1) {
      let yr = Number(dMmmY[3]);
      if (yr < 100) yr += 2000;
      return `${yr}-${String(mIdx + 1).padStart(2, "0")}-${String(Number(dMmmY[1])).padStart(2, "0")}`;
    }
  }
  return "";
}

async function resolveBtbContextAndSheets() {
  const ctx = await resolveSupabaseSheetContext({ clientName: BTB_CLIENT_NAME });
  if (!ctx?.clientId || !ctx?.clientSheetId) {
    throw new Error("Beyond the Blueprint workspace or Google Sheet ID could not be resolved.");
  }
  await getSheetsClient();
  const { rawSheets } = getPrimaryRawGoogleClients();
  if (!rawSheets) {
    throw new Error("Google Sheets service account client is unavailable.");
  }
  const supabase = getSupabaseAdmin();
  if (!supabase) {
    throw new Error("Supabase admin client is unavailable.");
  }
  return { ctx, rawSheets, supabase };
}

async function getBtbXeroAuth(ctx) {
  const tok = await resolveBrokerTokenInProcess(ctx, "xero");
  if (!tok || tok.status !== 200 || !tok.body?.accessToken || !tok.body?.tenantId) {
    throw new Error(tok?.body?.error || "Beyond the Blueprint Xero connection is unavailable or needs reconnecting.");
  }
  return {
    accessToken: tok.body.accessToken,
    tenantId: tok.body.tenantId,
    headers: {
      Authorization: `Bearer ${tok.body.accessToken}`,
      "Xero-tenant-id": tok.body.tenantId,
      Accept: "application/json",
    },
  };
}

/**
 * Fetches live Xero Balance Sheet as of `asOfYmd` including bank accounts,
 * AR, AP, Intercompany Loan, Directors' Loan Account, VAT, and Corp Tax.
 */
export async function fetchXeroFullBalanceSheetAsOf(ctx, asOfYmd) {
  if (!YMD_RE.test(String(asOfYmd || ""))) {
    throw new Error("Invalid Balance Sheet date.");
  }
  const { headers } = await getBtbXeroAuth(ctx);
  const url = `https://api.xero.com/api.xro/2.0/Reports/BalanceSheet?date=${encodeURIComponent(asOfYmd)}`;
  const res = await fetchXeroWithRetry_(url, { method: "GET", headers }, { label: "BtB Xero BalanceSheet" });
  if (!res.ok) {
    throw new Error(`Xero Balance Sheet request failed (${res.status}).`);
  }

  const report = res.json?.Reports?.[0];
  const bankAccounts = [];
  let arTotal = 0;
  let apTotal = 0;
  let intercompanyLoan = 0;
  let directorsLoanAccount = 0;
  let vatLiability = 0;
  let corpTaxLiability = 0;
  const rawLines = [];

  const walk = (rows, section = "") => {
    for (const r of rows || []) {
      if (!r) continue;
      if (r.RowType === "Section") {
        walk(r.Rows, String(r.Title || section || "").trim());
      } else if (r.RowType === "Row") {
        const cells = r.Cells || [];
        const label = String(cells[0]?.Value || "").trim();
        if (!label || /^total\b/i.test(label)) continue;
        const val = parseReportNumber(cells[1]?.Value);
        rawLines.push({ section, label, value: val });
        const secLow = section.toLowerCase();
        const lblLow = label.toLowerCase();
        if (secLow === "bank" || secLow.includes("bank")) {
          bankAccounts.push({ name: label, balance: val });
        } else if (lblLow === "accounts receivable" || lblLow === "trade debtors") {
          arTotal = round2(arTotal + val);
        } else if (lblLow === "accounts payable" || lblLow === "trade creditors") {
          apTotal = round2(apTotal + val);
        } else if (lblLow.includes("intercompany loan")) {
          intercompanyLoan = round2(intercompanyLoan + val);
        } else if (lblLow.includes("director") && lblLow.includes("loan")) {
          directorsLoanAccount = round2(directorsLoanAccount + val);
        } else if (lblLow === "vat") {
          vatLiability = round2(vatLiability + val);
        } else if (lblLow.includes("corporation tax")) {
          corpTaxLiability = round2(corpTaxLiability + val);
        }
      }
    }
  };
  walk(report?.Rows);

  const bankTotal = round2(bankAccounts.reduce((s, b) => s + b.balance, 0));
  return {
    asOfDate: asOfYmd,
    bankAccounts,
    bankTotal,
    arTotal,
    apTotal,
    intercompanyLoan,
    directorsLoanAccount,
    vatLiability,
    corpTaxLiability,
    rawLines,
  };
}

/**
 * Fetches paginated Xero Invoices (ACCREC or ACCPAY) with full LineItems.
 */
export async function fetchXeroInvoicesWithLines(ctx, whereClause, label = "BtB Xero Invoices") {
  const { headers } = await getBtbXeroAuth(ctx);
  const all = [];
  const seenIds = new Set();
  for (let page = 1; page <= 10; page++) {
    const url = `https://api.xero.com/api.xro/2.0/Invoices?where=${encodeURIComponent(whereClause)}&page=${page}`;
    const res = await fetchXeroWithRetry_(url, { method: "GET", headers }, { label: `${label} p${page}` });
    if (!res.ok) {
      throw new Error(`${label} failed (${res.status}).`);
    }
    const batch = Array.isArray(res.json?.Invoices) ? res.json.Invoices : [];
    for (const inv of batch) {
      if (!inv || inv.Status === "DELETED" || inv.Status === "VOIDED") continue;
      if (inv.InvoiceID && seenIds.has(inv.InvoiceID)) continue;
      if (inv.InvoiceID) seenIds.add(inv.InvoiceID);
      all.push({
        invoiceId: inv.InvoiceID || "",
        type: inv.Type || "",
        status: inv.Status || "",
        invoiceNumber: String(inv.InvoiceNumber || "").trim(),
        reference: String(inv.Reference || "").trim(),
        contactId: inv.Contact?.ContactID || "",
        contactName: String(inv.Contact?.Name || "").trim(),
        dateYmd: parseXeroDate(inv.Date, inv.DateString),
        dueDateYmd: parseXeroDate(inv.DueDate, inv.DueDateString),
        paidDateYmd: inv.FullyPaidOnDate ? parseXeroDate(inv.FullyPaidOnDate, "") : "",
        subTotal: round2(Number(inv.SubTotal) || 0),
        totalTax: round2(Number(inv.TotalTax) || 0),
        total: round2(Number(inv.Total) || 0),
        amountPaid: round2(Number(inv.AmountPaid) || 0),
        amountDue: round2(Number(inv.AmountDue) || 0),
        lineAmountTypes: inv.LineAmountTypes || "Exclusive",
        lineItems: (inv.LineItems || []).map((li) => ({
          accountCode: String(li?.AccountCode || "").trim(),
          taxType: String(li?.TaxType || "").trim(),
          description: String(li?.Description || "").trim(),
          quantity: Number(li?.Quantity) || 1,
          unitAmount: round2(Number(li?.UnitAmount) || 0),
          lineAmount: round2(Number(li?.LineAmount) || 0),
        })),
      });
    }
    if (batch.length < 100) break;
  }
  return all;
}

async function resolveXeroPartnerContactsMap(ctx, xeroPartnerBills = []) {
  const map = new Map();
  for (const bill of xeroPartnerBills || []) {
    const pKey = resolvePartnerKeyFromName(bill.contactName);
    if (pKey !== "other" && bill.contactId && !map.has(pKey)) {
      map.set(pKey, { contactId: bill.contactId, contactName: bill.contactName });
    }
  }
  if (map.size >= 4) return map;

  try {
    const { headers } = await getBtbXeroAuth(ctx);
    const where = BTB_PARTNERS.flatMap((p) => p.xeroContacts)
      .map((nm) => `Name=="${nm.replace(/"/g, '\\"')}"`)
      .join(" OR ");
    const res = await fetchXeroWithRetry_(
      `https://api.xero.com/api.xro/2.0/Contacts?where=${encodeURIComponent(where)}`,
      { method: "GET", headers },
      { label: "BtB Xero Contacts" }
    );
    if (res.ok && Array.isArray(res.json?.Contacts)) {
      for (const c of res.json.Contacts) {
        const pKey = resolvePartnerKeyFromName(c?.Name);
        if (pKey !== "other" && c?.ContactID && !map.has(pKey)) {
          map.set(pKey, { contactId: c.ContactID, contactName: c.Name });
        }
      }
    }
  } catch { }
  return map;
}

/**
 * Extracts Pulse VAT & Corporation Tax estimations for `Number!D173` as of `monthYm`.
 */
async function buildPulseTaxEstimationsForMonth(ctx, monthYm) {
  const vatData = await fetchVatData(ctx.clientName, ctx.clientSheetId, false).catch(() => null);
  const items = [];
  const reference = {
    vatScheme: vatData?.vatScheme || "",
    vatQuarters: vatData?.vatQuarters || "",
    vatMonthsThroughTarget: [],
    vatQuartersSummary: [],
    corpTaxPeriods: [],
  };

  if (!vatData) {
    return { items, reference };
  }

  // 1. Monthly VAT breakdown from primary active section
  const primarySection = Array.isArray(vatData.sections) ? vatData.sections[0] : null;
  const owedRow = (primarySection?.rows || []).find((r) => /vat owed to hmrc/i.test(String(r?.label || "")));
  const monthlyVatByYm = new Map();
  if (owedRow?.fyData) {
    for (const fyObj of Object.values(owedRow.fyData)) {
      for (const m of fyObj?.months || []) {
        const parsedYm = parseMonthYmFromSheetHeader(m?.label);
        if (parsedYm) {
          monthlyVatByYm.set(parsedYm, round2(Number(m.value) || 0));
        }
      }
    }
  }

  // 2. Unpaid completed VAT quarters & current in-progress VAT quarter through monthYm
  const vatBills = Array.isArray(vatData.taxBills?.vatBills) ? vatData.taxBills.vatBills : [];
  for (const b of vatBills) {
    if (!b?.periodStartYm || !b?.periodEndYm) continue;
    const isPaid = b.existingBill?.status === "paid" || b.syncStatus === "paid";
    const fullQuarterAmt = round2(
      b.existingBill?.actualAmount !== undefined && b.existingBill?.actualAmount !== null
        ? b.existingBill.actualAmount
        : Number(b.modelledAmount || 0)
    );
    reference.vatQuartersSummary.push({
      periodKey: b.periodKey,
      periodLabel: b.periodLabel,
      defaultDueYm: b.defaultDueYm,
      modelledAmount: round2(Number(b.modelledAmount || 0)),
      actualAmount: b.existingBill?.actualAmount ?? null,
      status: b.existingBill?.status || b.syncStatus || "unconfirmed",
    });

    if (b.periodStartYm > monthYm || isPaid) continue;

    if (b.periodEndYm <= monthYm) {
      // Quarter ended on or before target month; include if due AFTER target month (i.e. not yet paid as of monthYm)
      if (!b.defaultDueYm || b.defaultDueYm > monthYm || b.existingBill?.status === "confirmed") {
        items.push({
          id: `vat:${b.periodKey}`,
          category: "vat_quarter",
          label: `VAT quarter (${b.periodLabel})`,
          amount: fullQuarterAmt,
          sourceDetail: `Pulse VAT (${vatData.vatScheme || "Cash"}) — due ${b.defaultDueLabel || b.defaultDueYm}`,
          included: Math.abs(fullQuarterAmt) > 0.005,
        });
      }
    } else {
      // In-progress VAT quarter covering monthYm: sum monthly VAT owed from periodStartYm..monthYm
      const monthParts = [];
      let cur = b.periodStartYm;
      let accruedSum = 0;
      while (cur && cur <= monthYm && monthParts.length < 4) {
        const val = round2(monthlyVatByYm.get(cur) || 0);
        accruedSum = round2(accruedSum + val);
        monthParts.push({ ym: cur, amount: val });
        cur = shiftMonthYm(cur, 1);
      }
      reference.vatMonthsThroughTarget = monthParts;
      items.push({
        id: `vat_accrued:${b.periodStartYm}..${monthYm}`,
        category: "vat_accrued",
        label: `VAT accrued (${monthParts.map((p) => formatFullMonthYear(p.ym).split(" ")[0].slice(0, 3)).join("–")} ${monthYm.slice(2, 4)})`,
        amount: accruedSum,
        sourceDetail: `Pulse monthly VAT owed through ${formatFullMonthYear(monthYm)} (full Qtr est: £${fullQuarterAmt.toLocaleString("en-GB", { minimumFractionDigits: 2, maximumFractionDigits: 2 })})`,
        included: Math.abs(accruedSum) > 0.005,
      });
    }
  }

  // 3. Unpaid Corporation Tax periods (including BtB's Sep-Dec 2025 + Jan-Dec 2026 periods)
  const ctBills = Array.isArray(vatData.taxBills?.corpTaxBills) ? vatData.taxBills.corpTaxBills : [];
  const actualCtSection = (vatData.corpTax?.sections || []).find((s) => /actual/i.test(String(s?.title || s?.sectionKey || "")));
  const actualCtRow = (actualCtSection?.rows || []).find((r) => /corporation tax/i.test(String(r?.label || "")));

  for (const ct of ctBills) {
    if (!ct?.periodStartYm || !ct?.periodEndYm) continue;
    if (ct.periodStartYm > monthYm) continue;
    const isPaid = ct.existingBill?.status === "paid" || ct.syncStatus === "paid";
    const fyActualSummary = ct.fyId && actualCtRow?.fyData?.[ct.fyId] ? round2(Number(actualCtRow.fyData[ct.fyId].total || 0)) : null;
    const candidateAmt = round2(
      ct.existingBill?.actualAmount !== undefined && ct.existingBill?.actualAmount !== null
        ? ct.existingBill.actualAmount
        : fyActualSummary !== null && fyActualSummary !== 0
          ? fyActualSummary
          : Number(ct.ukTieredAmount ?? ct.modelledAmount ?? 0)
    );
    reference.corpTaxPeriods.push({
      periodKey: ct.periodKey,
      periodLabel: ct.periodLabel,
      defaultDueYm: ct.defaultDueYm,
      modelledAmount: ct.modelledAmount ?? null,
      ukTieredAmount: ct.ukTieredAmount ?? null,
      actualRateRowTotal: fyActualSummary,
      existingActual: ct.existingBill?.actualAmount ?? null,
      status: ct.existingBill?.status || ct.syncStatus || "unconfirmed",
    });

    if (isPaid) continue;
    if (ct.isYear0 && Math.abs(candidateAmt) < 0.005 && !ct.existingBill) continue;

    // Include unpaid prior/current FYs if positive liability (user can toggle/edit any)
    items.push({
      id: `ct:${ct.periodKey}`,
      category: "corp_tax",
      label: `Corp tax (${ct.periodLabel})`,
      amount: candidateAmt,
      sourceDetail: `Pulse Corp tax — due ${ct.defaultDueLabel || ct.defaultDueYm}`,
      included: candidateAmt > 0.005,
    });
  }

  return { items, reference };
}

async function readSheetValuesAndNotes(rawSheets, spreadsheetId, ranges = [], noteRanges = []) {
  const [fmtRes, formRes, noteRes] = await Promise.all([
    withRetry(() =>
      rawSheets.spreadsheets.values.batchGet({
        spreadsheetId,
        ranges,
        valueRenderOption: "FORMATTED_VALUE",
      })
    ),
    withRetry(() =>
      rawSheets.spreadsheets.values.batchGet({
        spreadsheetId,
        ranges,
        valueRenderOption: "FORMULA",
      })
    ),
    noteRanges.length > 0
      ? withRetry(() =>
          rawSheets.spreadsheets.get({
            spreadsheetId,
            ranges: noteRanges,
            fields: "sheets(properties.title,data(startRow,startColumn,rowData(values(note))))",
          })
        ).catch(() => null)
      : Promise.resolve(null),
  ]);

  const notesByTabCell = {};
  for (const s of noteRes?.data?.sheets || []) {
    const tName = s?.properties?.title || "";
    notesByTabCell[tName] = notesByTabCell[tName] || {};
    for (const d of s?.data || []) {
      const sr = (d.startRow || 0) + 1;
      const sc = d.startColumn || 0;
      (d.rowData || []).forEach((rd, ri) => {
        (rd.values || []).forEach((cell, ci) => {
          if (cell?.note) {
            const cellA1 = `${idx0ToColLetter(sc + ci)}${sr + ri}`;
            notesByTabCell[tName][cellA1] = cell.note;
          }
        });
      });
    }
  }

  return {
    formatted: fmtRes?.data?.valueRanges || [],
    formulas: formRes?.data?.valueRanges || [],
    notesByTabCell,
  };
}

/**
 * Parses `BD fees` A1:V600 into month blocks and line rows.
 */
export function parseBdFeesSheetGrid(formattedValues = [], formulaValues = []) {
  const blocks = [];
  let currentBlock = null;
  let lastNonEmptyRow1 = 1;

  for (let r = 0; r < Math.max(formattedValues.length, formulaValues.length); r++) {
    const fv = formattedValues[r] || [];
    const fm = formulaValues[r] || [];
    const row1 = r + 1;
    if (fv.some((x) => String(x ?? "").trim() !== "") || fm.some((x) => String(x ?? "").trim() !== "")) {
      lastNonEmptyRow1 = row1;
    }

    const colA = String(fv[0] ?? "").trim();
    const colK = String(fv[10] ?? "").trim();
    const parsedMonthYm = colA ? parseMonthYmFromSheetHeader(colA) : "";

    // Month header row: e.g. A="Nov-26" with empty F/K
    if (parsedMonthYm && !String(fv[5] ?? "").trim() && !colK) {
      currentBlock = {
        monthYm: parsedMonthYm,
        headerLabel: colA,
        headerRow1: row1,
        columnHeaderRow1: null,
        rows: [],
        totalRow1: null,
        totals: null,
      };
      blocks.push(currentBlock);
      continue;
    }

    if (/total proposal success fee/i.test(colK) && currentBlock) {
      currentBlock.columnHeaderRow1 = row1;
      continue;
    }

    if (row1 < 7) continue;

    // Invoice row: col A has date and col B/C/F has invoice info
    const invDateYmd = parseFlexibleSheetDateToYmd(fm[0] ?? fv[0]);
    const invAmt = parseReportNumber(fm[5] ?? fv[5]);
    const clientDesc = String(fv[2] ?? "").trim();
    if (invDateYmd && (clientDesc || invAmt > 0)) {
      const feesByPartner = {
        patrick: parseReportNumber(fv[11]),
        gareth: parseReportNumber(fv[12]),
        will: parseReportNumber(fv[13]),
        charli: parseReportNumber(fv[14]),
        other: parseReportNumber(fv[15]),
      };
      const paidStatusByPartner = {
        patrick: String(fv[17] ?? "").trim(),
        gareth: String(fv[18] ?? "").trim(),
        will: String(fv[19] ?? "").trim(),
        charli: String(fv[20] ?? "").trim(),
        other: String(fv[21] ?? "").trim(),
      };
      const rowObj = {
        row1,
        blockMonthYm: currentBlock?.monthYm || invDateYmd.slice(0, 7),
        blockLabel: currentBlock?.headerLabel || formatBdFeesMonthHeader(invDateYmd.slice(0, 7)),
        dateDisplay: String(fv[0] ?? "").trim(),
        dateYmd: invDateYmd,
        type: String(fv[1] ?? "Receivable Invoice").trim(),
        description: clientDesc,
        reference: String(fv[3] ?? "").trim(),
        amountExclVat: invAmt,
        amountInclVat: parseReportNumber(fm[7] ?? fv[7]),
        totalWinFee: parseReportNumber(fv[10]),
        splitLabel: String(fv[9] ?? "").trim(),
        feesByPartner,
        paidStatusByPartner,
      };
      if (currentBlock) currentBlock.rows.push(rowObj);
      else {
        currentBlock = {
          monthYm: rowObj.blockMonthYm,
          headerLabel: rowObj.blockLabel,
          headerRow1: row1,
          columnHeaderRow1: null,
          rows: [rowObj],
          totalRow1: null,
          totals: null,
        };
        blocks.push(currentBlock);
      }
      continue;
    }

    // Total row in current block
    if (currentBlock && currentBlock.rows.length > 0 && !invDateYmd && colK && !currentBlock.totalRow1) {
      currentBlock.totalRow1 = row1;
      currentBlock.totals = {
        totalWinFee: parseReportNumber(fv[10]),
        patrick: parseReportNumber(fv[11]),
        gareth: parseReportNumber(fv[12]),
        will: parseReportNumber(fv[13]),
        charli: parseReportNumber(fv[14]),
        other: parseReportNumber(fv[15]),
      };
    }
  }

  return { blocks, lastNonEmptyRow1 };
}

function extractNumbersFromFormulaOrValue(rawFormula, rawFormatted) {
  const f = String(rawFormula ?? "").trim();
  if (f.startsWith("=")) {
    const nums = [];
    const re = /[-+]?\d+(?:\.\d+)?/g;
    let m;
    while ((m = re.exec(f.slice(1))) !== null) {
      const n = Number(m[0]);
      if (Number.isFinite(n) && Math.abs(n) > 0.001) nums.push(round2(Math.abs(n)));
    }
    return nums;
  }
  const n = parseReportNumber(rawFormatted);
  return Math.abs(n) > 0.001 ? [round2(Math.abs(n))] : [];
}

async function loadMonthlyCloseRecord(supabase, monthYm) {
  const key = `${BTB_STATE_KEY_PREFIX}${monthYm}`;
  const { data } = await supabase.from("system_config").select("value, updated_by, updated_at").eq("key", key).maybeSingle();
  return data?.value && typeof data.value === "object" ? data.value : {};
}

async function saveMonthlyClosePatch(supabase, monthYm, patch, userEmail = "Admin") {
  const key = `${BTB_STATE_KEY_PREFIX}${monthYm}`;
  const prev = await loadMonthlyCloseRecord(supabase, monthYm);
  const next = {
    ...prev,
    ...patch,
    updatedAt: new Date().toISOString(),
    updatedBy: userEmail || "Admin",
  };
  const { error } = await supabase.from("system_config").upsert(
    {
      key,
      value: next,
      description: `Beyond the Blueprint monthly close workflow state for ${monthYm}`,
      updated_by: userEmail || "Admin",
    },
    { onConflict: "key" }
  );
  if (error) {
    throw new Error(`Failed saving Beyond the Blueprint monthly close state: ${error.message}`);
  }
  return next;
}

async function loadActiveBtbConversationsState(supabase, ctx) {
  let grid = null;
  const s4 = await checkStage4SchemaStatus({ supabase }).catch(() => null);
  if (s4?.externalCrmRowsReady && ctx?.clientId) {
    const extGrid = await loadExternalCrmGrid(supabase, ctx.clientId, "excel_copy").catch(() => []);
    if (Array.isArray(extGrid) && extGrid.length > 0) grid = extGrid;
  }
  if ((!Array.isArray(grid) || grid.length === 0) && ctx?.clientId) {
    const estateMap = await loadEstateConnectorConfigsMap(supabase, [BTB_CLIENT_NAME]).catch(() => new Map());
    const cfg = estateMap.get(BTB_CLIENT_NAME);
    if (Array.isArray(cfg?.crm_excel_copy_grid) && cfg.crm_excel_copy_grid.length > 0) {
      grid = cfg.crm_excel_copy_grid;
    }
  }
  const extracted = Array.isArray(grid) && grid.length > 0
    ? extractBeyondTheBlueprintConversationsFromGrid(grid)
    : { count: null, items: [] };

  const { data: clientRow } = await supabase
    .from("clients")
    .select("metadata")
    .eq("id", ctx.clientId)
    .maybeSingle();

  const meta = clientRow?.metadata || ctx.metadata || {};
  const parsedDest = parseBtbConversationsCell(meta.btb_conversations_cell || DEFAULT_BTB_CONVERSATIONS_CELL);
  const dest = parsedDest.ok ? parsedDest : parseBtbConversationsCell(DEFAULT_BTB_CONVERSATIONS_CELL);

  return {
    targetCell: dest.fullRef,
    quotedRange: dest.quotedRange,
    tabName: dest.tabName,
    cellRef: dest.cellRef,
    storedCount: meta.btb_conversations_count ?? null,
    liveCrmCount: extracted.count,
    updatedAt: meta.btb_conversations_updated_at || null,
    items: extracted.items,
  };
}

/**
 * Loads full BtB workspace state for a target close month (`YYYY-MM`).
 */
export async function getBtbWorkspaceState({ monthYm = "", deadlineText = "" } = {}) {
  const targetMonthYm = assertValidYm(monthYm || getPreviousMonthYm());
  const prevMonthYm = shiftMonthYm(targetMonthYm, -1);
  const nextMonthYm = shiftMonthYm(targetMonthYm, 1);
  const monthStartYmd = getMonthStartYmd(targetMonthYm);
  const monthEndYmd = getMonthEndYmd(targetMonthYm);

  const { ctx, rawSheets, supabase } = await resolveBtbContextAndSheets();
  const conversations = await loadActiveBtbConversationsState(supabase, ctx);

  const [
    savedState,
    sheetData,
    xeroBs,
    pulseTax,
    xeroSalesInvs,
    xeroPartnerBills,
    pulseJobsRes,
    pulseJobInvsRes,
    pulseJobCommsRes,
  ] = await Promise.all([
    loadMonthlyCloseRecord(supabase, targetMonthYm),
    readSheetValuesAndNotes(
      rawSheets,
      ctx.clientSheetId,
      [
        "Delivered!A5:A5",
        conversations.quotedRange,
        "Number!A165:F178",
        "DashNos!A14:AK35",
        "'BD fees'!A1:V5000",
      ],
      ["Number!D165:E178", "DashNos!A14:AK35"]
    ),
    fetchXeroFullBalanceSheetAsOf(ctx, monthEndYmd).catch((err) => ({ error: err?.message || "Failed to load Xero Balance Sheet." })),
    buildPulseTaxEstimationsForMonth(ctx, targetMonthYm).catch((err) => ({ items: [], reference: {}, error: err?.message || "Failed to load Pulse tax estimations." })),
    fetchXeroInvoicesWithLines(
      ctx,
      `Type=="ACCREC" AND Date>=DateTime(${Number(targetMonthYm.slice(0, 4))},${Number(targetMonthYm.slice(5, 7))},1) AND Date<=DateTime(${Number(monthEndYmd.slice(0, 4))},${Number(monthEndYmd.slice(5, 7))},${Number(monthEndYmd.slice(8, 10))})`,
      "BtB Xero Sales Invoices"
    ).catch(() => []),
    fetchXeroInvoicesWithLines(
      ctx,
      `Type=="ACCPAY" AND Date>=DateTime(${Number(prevMonthYm.slice(0, 4))},${Number(prevMonthYm.slice(5, 7))},1) AND Date<=DateTime(${Number(getMonthEndYmd(nextMonthYm).slice(0, 4))},${Number(getMonthEndYmd(nextMonthYm).slice(5, 7))},${Number(getMonthEndYmd(nextMonthYm).slice(8, 10))})`,
      "BtB Xero Supplier Bills"
    ).catch(() => []),
    fetchAllPagedRows(() =>
      supabase
        .from("pulse_jobs")
        .select("id, tab_type, sheet_row_num, customer_name, job_name, revenue, lead_source")
        .eq("client_id", ctx.clientId)
        .eq("tab_type", "confirmed")
        .order("id", { ascending: true })
    ),
    fetchAllPagedRows(() =>
      supabase
        .from("pulse_job_invoices")
        .select("id, job_id, slot_index, amount, invoice_ref, send_date, status, of_which_recharged, is_placeholder")
        .eq("client_id", ctx.clientId)
        .order("id", { ascending: true })
    ),
    fetchAllPagedRows(() =>
      supabase
        .from("pulse_job_commissions")
        .select("id, job_id, payee_display_name, calc_basis, rate_pct, fixed_amount, source, notes")
        .eq("client_id", ctx.clientId)
        .order("id", { ascending: true })
    ),
  ]);

  const pulseJobs = Array.isArray(pulseJobsRes?.data) ? pulseJobsRes.data : [];
  const pulseJobInvs = Array.isArray(pulseJobInvsRes?.data) ? pulseJobInvsRes.data : [];
  const pulseJobComms = Array.isArray(pulseJobCommsRes?.data) ? pulseJobCommsRes.data : [];

  const fmtRanges = sheetData.formatted;
  const formRanges = sheetData.formulas;
  const deliveredA5Fmt = String(fmtRanges[0]?.values?.[0]?.[0] ?? "");
  const deliveredA5Raw = formRanges[0]?.values?.[0]?.[0] ?? "";
  const convCellVal = fmtRanges[1]?.values?.[0]?.[0] ?? "";
  const numberFmt = fmtRanges[2]?.values || [];
  const numberForm = formRanges[2]?.values || [];
  const dashFmt = fmtRanges[3]?.values || [];
  const dashForm = formRanges[3]?.values || [];
  const bdFmt = fmtRanges[4]?.values || [];
  const bdForm = formRanges[4]?.values || [];

  // Step 1: Dates
  const step1 = {
    completedAt: savedState.step1?.completedAt || null,
    currentDeliveredA5: deliveredA5Fmt,
    currentDeliveredA5Ymd: parseFlexibleSheetDateToYmd(deliveredA5Raw),
    proposedDeliveredA5Ymd: monthStartYmd,
    proposedDeliveredA5Label: formatFullMonthYear(targetMonthYm),
    currentNumberA165: String(numberFmt[0]?.[0] ?? ""),
    proposedNumberA165: formatNumberTabAsOfText(targetMonthYm),
  };

  // Step 2: Balance Sheet & Tax Accruals
  const currentD167 = parseReportNumber(numberFmt[2]?.[3]);
  const currentE168 = parseReportNumber(numberFmt[3]?.[4]);
  const currentD169 = parseReportNumber(numberFmt[4]?.[3]);
  const currentD172 = parseReportNumber(numberFmt[7]?.[3]);
  const currentD173 = parseReportNumber(numberFmt[8]?.[3]);
  const currentD174 = parseReportNumber(numberFmt[9]?.[3]);
  const currentD173Note = sheetData.notesByTabCell?.Number?.D173 || "";

  const bsError = xeroBs && "error" in xeroBs ? xeroBs.error : null;
  const bsData = xeroBs && !bsError ? /** @type {any} */ (xeroBs) : null;
  const bsOk = Boolean(bsData);
  const step2 = {
    completedAt: savedState.step2?.completedAt || null,
    xeroError: bsError || null,
    currentSheet: {
      cashInBank: currentD167,
      cashInBankFormula: String(numberForm[2]?.[3] ?? ""),
      directorsLoan: currentE168,
      accountsReceivable: currentD169,
      accountsPayable: currentD172,
      taxAccruals: currentD173,
      taxAccrualsFormula: String(numberForm[8]?.[3] ?? ""),
      taxAccrualsNote: currentD173Note,
      overheadsForFy: currentD174,
    },
    proposed: {
      cashParts: bsOk ? bsData.bankAccounts : [],
      cashTotal: bsOk ? bsData.bankTotal : currentD167,
      xeroIntercompanyLoan: bsOk ? bsData.intercompanyLoan : null,
      xeroDirectorsLoanAccount: bsOk ? bsData.directorsLoanAccount : null,
      directorsLoan: bsOk ? bsData.intercompanyLoan : currentE168,
      accountsReceivable: bsOk ? bsData.arTotal : currentD169,
      accountsPayable: bsOk ? round2(-Math.abs(bsData.apTotal)) : currentD172,
      taxAccrualItems: pulseTax.items || [],
      taxAccrualNote: currentD173Note || "Est corp tax plus accrued VAT",
      xeroVatLiability: bsOk ? bsData.vatLiability : null,
      xeroCorpTaxLiability: bsOk ? bsData.corpTaxLiability : null,
      pulseTaxReference: pulseTax.reference || {},
    },
  };

  // Step 3: BD fees rows (join Xero ACCREC invoices -> pulse_job_invoices -> pulse_jobs -> pulse_job_commissions)
  const parsedBdFees = parseBdFeesSheetGrid(bdFmt, bdForm);
  const existingBdBlock = parsedBdFees.blocks.find((b) => b.monthYm === targetMonthYm) || null;

  const jobById = new Map((pulseJobs || []).map((j) => [j.id, j]));
  const invsByRef = new Map();
  for (const ji of pulseJobInvs || []) {
    if (ji?.is_placeholder || !jobById.has(ji?.job_id)) continue;
    const cleanRef = String(ji.invoice_ref || "").replace(/^INV-/i, "").trim().toLowerCase();
    if (!cleanRef) continue;
    if (!invsByRef.has(cleanRef)) invsByRef.set(cleanRef, []);
    invsByRef.get(cleanRef).push(ji);
  }
  const commsByJobId = new Map();
  for (const c of pulseJobComms || []) {
    if (!commsByJobId.has(c.job_id)) commsByJobId.set(c.job_id, []);
    commsByJobId.get(c.job_id).push(c);
  }

  const candidateBdRows = [];
  for (const xInv of (xeroSalesInvs || []).sort((a, b) => a.dateYmd.localeCompare(b.dateYmd))) {
    if (xInv.status === "DRAFT") continue;
    const cleanNum = xInv.invoiceNumber.replace(/^INV-/i, "").trim().toLowerCase();
    const rawSlices = invsByRef.get(cleanNum) || [];
    // Aggregate part-paid tranches belonging to the same Confirmed job
    const aggByJob = new Map();
    for (const ji of rawSlices) {
      if (!aggByJob.has(ji.job_id)) {
        aggByJob.set(ji.job_id, {
          job_id: ji.job_id,
          amount: round2(Number(ji.amount) || 0),
          of_which_recharged: round2(Number(ji.of_which_recharged) || 0),
        });
      } else {
        const cur = aggByJob.get(ji.job_id);
        cur.amount = round2(cur.amount + (Number(ji.amount) || 0));
        cur.of_which_recharged = round2(cur.of_which_recharged + (Number(ji.of_which_recharged) || 0));
      }
    }
    const matchedSlices = Array.from(aggByJob.values());
    const sliceEntries = matchedSlices.length > 0 ? matchedSlices : [null];
    const baseInvId = xInv.invoiceId || xInv.invoiceNumber;
    for (const matchedJi of sliceEntries) {
      const matchedJob = matchedJi ? jobById.get(matchedJi.job_id) || null : null;
      const recharged = round2(Number(matchedJi?.of_which_recharged) || 0);
      const isPartialSingle =
        matchedSlices.length === 1 &&
        matchedJi &&
        xInv.subTotal > 0.02 &&
        Math.abs(matchedJi.amount - xInv.subTotal) > 0.02;
      const sliceAmt =
        (matchedSlices.length > 1 || isPartialSingle) && matchedJi
          ? round2(Number(matchedJi.amount) || 0)
          : xInv.subTotal;
      const sliceRatio = xInv.subTotal > 0.005 ? Math.max(0, Math.min(1, sliceAmt / xInv.subTotal)) : 1;
      const netFee = round2(sliceAmt < 0 ? sliceAmt - recharged : Math.max(0, sliceAmt - recharged));

      // Identify partner commissions from CRM-sourced or non-backfilled manual commissions
      const rawComms = matchedJob ? commsByJobId.get(matchedJob.id) || [] : [];
      const activeComms = rawComms.filter((c) => !(c.notes || "").toLowerCase().includes("backfilled"));
      const effectiveComms = activeComms.length > 0 ? activeComms : rawComms;

      const partnerSet = new Set();
      let totalRatePct = 0;
      for (const c of effectiveComms) {
        const pKey = resolvePartnerKeyFromName(c.payee_display_name);
        if (pKey !== "other") partnerSet.add(pKey);
        if (c.calc_basis === "pct_gross_margin" || c.calc_basis === "pct_revenue") {
          const pct = Number(c.rate_pct) || 0;
          totalRatePct += pct <= 1 ? pct * 100 : pct;
        }
      }
      const partnerKeys = [...partnerSet];
      const resolvedRatePct = totalRatePct > 0 ? Math.round(totalRatePct * 100) / 100 : 10;

      const alreadyInBdBlock = Boolean(
        existingBdBlock?.rows?.some(
          (br) =>
            (xInv.reference && br.reference && br.reference.toLowerCase() === xInv.reference.toLowerCase()) ||
            (Math.abs(br.amountExclVat - netFee) < 0.05 && br.dateYmd === xInv.dateYmd)
        )
      );

      const displayClientName = matchedJob?.customer_name || xInv.contactName;
      const displayJobName = matchedJob?.job_name || xInv.lineItems?.[0]?.description || xInv.reference;

      candidateBdRows.push({
        id: sliceEntries.length > 1 && matchedJi ? `${baseInvId}:${matchedJi.job_id}` : baseInvId,
        invoiceNumber: xInv.invoiceNumber,
        dateYmd: xInv.dateYmd,
        dateDisplay: formatBdFeesInvoiceDate(xInv.dateYmd),
        type: "Receivable Invoice",
        xeroContactName: xInv.contactName,
        displayClientName,
        displayJobName,
        description: `${displayClientName} - ${displayJobName}`,
        reference: xInv.reference || xInv.invoiceNumber,
        invoiceSubTotal: sliceAmt,
        rechargedAmount: recharged,
        netFeeExclRecharged: netFee,
        amountInclVat: round2(xInv.total * sliceRatio),
        vatAmount: round2(xInv.totalTax * sliceRatio),
        ratePct: matchedJob && effectiveComms.length === 0 ? 0 : resolvedRatePct,
        partnerKeys,
        included: true,
        alreadyInBdFees: alreadyInBdBlock,
      });
    }
  }

  // Build Xero Contact map and existing 403 bills for Step 3b (Xero draft accrual bills)
  const partnerContactMap = await resolveXeroPartnerContactsMap(ctx, xeroPartnerBills);
  const xeroWinFeeBillsInWindow = (xeroPartnerBills || []).filter((b) =>
    (b.lineItems || []).some((li) => li.accountCode === "403" || /win\s*fee/i.test(li.description)) ||
    /win\s*fee/i.test(b.invoiceNumber)
  );

  const step3 = {
    completedAt: savedState.step3?.completedAt || null,
    existingMonthBlock: existingBdBlock,
    nextAppendRow1: parsedBdFees.lastNonEmptyRow1 + 2,
    rows: savedState.step3?.rows?.length ? savedState.step3.rows : candidateBdRows,
    freshCandidateRows: candidateBdRows,
    createdXeroBills: savedState.step3?.xeroBills || [],
    partnerContacts: Object.fromEntries(partnerContactMap.entries()),
    existingXeroWinFeeBills: xeroWinFeeBillsInWindow.map((b) => ({
      invoiceId: b.invoiceId,
      invoiceNumber: b.invoiceNumber,
      contactName: b.contactName,
      partnerKey: resolvePartnerKeyFromName(b.contactName),
      dateYmd: b.dateYmd,
      status: b.status,
      subTotal: b.subTotal,
    })),
  };

  // Step 4: DashNos (Rows 17..20 earnings & Rows 27..30 win fees)
  const row14Fmt = dashFmt[0] || [];
  const row14Form = dashForm[0] || [];
  const row14Merged = row14Form.map((v, i) => (v !== "" && v !== undefined && !String(v).startsWith("=") ? v : row14Fmt[i]));
  const targetCol = findDashNosMonthColumn(row14Merged, targetMonthYm);
  const prevCol = findDashNosMonthColumn(row14Merged, prevMonthYm);

  const prevMonthEarningsNumsByPartner = {};
  const currentDashEarningsByPartner = {};
  const currentDashWinFeesByPartner = {};
  for (const p of BTB_DASHNOS_PARTNERS) {
    const eRowIdx = p.dashNosEarningsRow - 14;
    const wRowIdx = p.dashNosWinFeeRow - 14;
    if (prevCol) {
      prevMonthEarningsNumsByPartner[p.key] = extractNumbersFromFormulaOrValue(
        dashForm[eRowIdx]?.[prevCol.col0],
        dashFmt[eRowIdx]?.[prevCol.col0]
      );
    } else {
      prevMonthEarningsNumsByPartner[p.key] = [];
    }
    if (targetCol) {
      const eCellA1 = `${targetCol.colLetter}${p.dashNosEarningsRow}`;
      const wCellA1 = `${targetCol.colLetter}${p.dashNosWinFeeRow}`;
      currentDashEarningsByPartner[p.key] = {
        formatted: String(dashFmt[eRowIdx]?.[targetCol.col0] ?? ""),
        formula: String(dashForm[eRowIdx]?.[targetCol.col0] ?? ""),
        value: parseReportNumber(dashFmt[eRowIdx]?.[targetCol.col0]),
        note: sheetData.notesByTabCell?.DashNos?.[eCellA1] || "",
      };
      currentDashWinFeesByPartner[p.key] = {
        formatted: String(dashFmt[wRowIdx]?.[targetCol.col0] ?? ""),
        formula: String(dashForm[wRowIdx]?.[targetCol.col0] ?? ""),
        value: parseReportNumber(dashFmt[wRowIdx]?.[targetCol.col0]),
        note: sheetData.notesByTabCell?.DashNos?.[wCellA1] || "",
      };
    }
  }

  // Group Xero 325 delivery bills by partner across prevMonth..nextMonth
  const candidateEarningsBillsByPartner = { charli: [], will: [], gareth: [], patrick: [] };
  for (const b of (xeroPartnerBills || []).sort((a, b2) => a.dateYmd.localeCompare(b2.dateYmd))) {
    const pKey = resolvePartnerKeyFromName(b.contactName);
    if (!candidateEarningsBillsByPartner[pKey]) continue;
    const deliveryLines = (b.lineItems || []).filter((li) => li.accountCode === "325");
    if (deliveryLines.length === 0) continue;
    const deliveryAmt = round2(deliveryLines.reduce((s, li) => s + (Number(li.lineAmount) || 0), 0));
    const netAmt = b.lineAmountTypes === "Inclusive" && b.total > 0 && b.subTotal > 0
      ? round2(deliveryAmt * (b.subTotal / b.total))
      : deliveryAmt;

    const prevNums = prevMonthEarningsNumsByPartner[pKey] || [];
    const usedInPrevMonth = prevNums.some((n) => Math.abs(n - netAmt) < 0.05);
    const invYm = b.dateYmd.slice(0, 7);
    const day = Number(b.dateYmd.slice(8, 10));
    // Default heuristic: bills dated >=15th of targetMonth or <=14th of nextMonth (and not already in prevMonth)
    const defaultSelected =
      !usedInPrevMonth &&
      ((invYm === targetMonthYm && day >= 15) || (invYm === nextMonthYm && day <= 14));

    candidateEarningsBillsByPartner[pKey].push({
      invoiceId: b.invoiceId,
      invoiceNumber: b.invoiceNumber,
      contactName: b.contactName,
      dateYmd: b.dateYmd,
      status: b.status,
      amount: netAmt,
      description: deliveryLines.map((l) => l.description).filter(Boolean).join("; "),
      usedInPrevMonth,
      selected: defaultSelected,
    });
  }

  // Default win fees per partner from Step 3 rows (or existing BD fees block totals)
  const step3RowsForTotals = step3.rows || [];
  const winFeeItemsByPartner = { charli: [], will: [], gareth: [], patrick: [] };
  for (const row of step3RowsForTotals) {
    if (row.included === false) continue;
    const alloc = computeBdFeesRowAllocations(row);
    for (const pKey of ["charli", "will", "gareth", "patrick"]) {
      const amt = round2(alloc.byPartner[pKey] || 0);
      if (amt > 0.005) {
        winFeeItemsByPartner[pKey].push({
          label: `${row.displayClientName} - ${row.displayJobName}`,
          amount: amt,
        });
      }
    }
  }

  const step4 = {
    completedAt: savedState.step4?.completedAt || null,
    targetCol,
    currentEarnings: currentDashEarningsByPartner,
    currentWinFees: currentDashWinFeesByPartner,
    candidateEarningsBillsByPartner,
    defaultWinFeeItemsByPartner: winFeeItemsByPartner,
  };

  // Step 5: Partner win fees email
  const defaultDeadline = savedState.step5?.deadlineText || deadlineText || "by COB on Thursday (10th)";
  const step5 = {
    completedAt: savedState.step5?.completedAt || null,
    deadlineText: defaultDeadline,
    emailText: buildWinFeesEmailText({
      monthYm: targetMonthYm,
      rows: step3RowsForTotals,
      deadlineText: defaultDeadline,
    }),
  };

  return {
    clientName: BTB_CLIENT_NAME,
    clientSheetUrl: `https://docs.google.com/spreadsheets/d/${ctx.clientSheetId}/edit`,
    monthYm: targetMonthYm,
    monthLabel: formatFullMonthYear(targetMonthYm),
    conversations: {
      ...conversations,
      sheetCellValue: convCellVal,
    },
    step1,
    step2,
    step3,
    step4,
    step5,
    savedState,
  };
}

/**
 * Step 1: Writes `Delivered!A5` (1st of month serial) and `Number!A165` text string.
 */
export async function applyStep1Dates({ monthYm, deliveredDateYmd, numberAsOfText, userEmail = "Admin" }) {
  const targetYm = assertValidYm(monthYm);
  const dateYmd = YMD_RE.test(String(deliveredDateYmd || "")) ? String(deliveredDateYmd).trim() : getMonthStartYmd(targetYm);
  const serial = ymdToExcelSerial(dateYmd);
  if (!serial) {
    throw Object.assign(new Error("Invalid date for Delivered!A5."), { statusCode: 400 });
  }
  const asOfText = sanitizeFormulaInput(String(numberAsOfText || formatNumberTabAsOfText(targetYm)).trim());
  if (!asOfText) {
    throw Object.assign(new Error("As-of text for Number!A165 is required."), { statusCode: 400 });
  }

  const { ctx, rawSheets, supabase } = await resolveBtbContextAndSheets();
  await withRetry(() =>
    rawSheets.spreadsheets.values.batchUpdate({
      spreadsheetId: ctx.clientSheetId,
      requestBody: {
        valueInputOption: "USER_ENTERED",
        data: [
          { range: "Delivered!A5", values: [[serial]] },
          { range: "Number!A165", values: [[asOfText]] },
        ],
      },
    })
  );

  await saveMonthlyClosePatch(
    supabase,
    targetYm,
    {
      step1: {
        completedAt: new Date().toISOString(),
        deliveredDateYmd: dateYmd,
        numberAsOfText: asOfText,
        updatedBy: userEmail,
      },
    },
    userEmail
  );

  logPmaActivity({
    automationCommanderSheetId: getCanonicalAcSheetId(),
    clientName: BTB_CLIENT_NAME,
    category: "BTB_TASKS",
    action: "BtB Step 1: Updated reporting dates",
    summary: `Updated Delivered!A5 (${dateYmd}) and Number!A165 ("${asOfText}")`,
    userEmail,
  }).catch(() => { });

  return { success: true, deliveredDateYmd: dateYmd, numberAsOfText: asOfText };
}

/**
 * Step 2: Updates `Number!D167:D173` editable rows (preserving formula rows D170, D174, D175, D177)
 * plus optional cell note on `Number!D173`.
 */
export async function applyStep2BalanceSheet({
  monthYm,
  cashParts = [],
  cashOverride = null,
  directorsLoan = null,
  updateDirectorsLoan = true,
  accountsReceivable = 0,
  accountsPayable = 0,
  taxAccrualItems = [],
  taxAccrualNote = "",
  userEmail = "Admin",
}) {
  const targetYm = assertValidYm(monthYm);
  const { ctx, rawSheets, supabase } = await resolveBtbContextAndSheets();

  const cashVal =
    cashOverride !== null && cashOverride !== undefined && cashOverride !== ""
      ? round2(Number(cashOverride) || 0)
      : buildSafePositiveSumFormula((cashParts || []).map((p) => Number(p?.balance ?? p)));

  const arVal = round2(Number(accountsReceivable) || 0);
  const apVal = round2(-Math.abs(Number(accountsPayable) || 0));

  const includedTaxNums = (Array.isArray(taxAccrualItems) ? taxAccrualItems : [])
    .filter((it) => it && it.included !== false && Number.isFinite(Number(it.amount)))
    .map((it) => Number(it.amount));
  const taxVal = buildSafeNegatedSumFormula(includedTaxNums);

  const updates = [
    { range: "Number!D167", values: [[cashVal]] },
    { range: "Number!D169", values: [[arVal]] },
    { range: "Number!D172", values: [[apVal]] },
    { range: "Number!D173", values: [[taxVal]] },
  ];
  if (updateDirectorsLoan && directorsLoan !== null && directorsLoan !== undefined && directorsLoan !== "") {
    updates.push({ range: "Number!E168", values: [[round2(Number(directorsLoan) || 0)]] });
  }

  await withRetry(() =>
    rawSheets.spreadsheets.values.batchUpdate({
      spreadsheetId: ctx.clientSheetId,
      requestBody: {
        valueInputOption: "USER_ENTERED",
        data: updates,
      },
    })
  );

  const cleanNote = String(taxAccrualNote || "").trim().slice(0, 500);
  const numberSheetId = await getSheetGid(rawSheets, ctx.clientSheetId, "Number").catch(() => null);
  if (numberSheetId !== null) {
    await withRetry(() =>
      rawSheets.spreadsheets.batchUpdate({
        spreadsheetId: ctx.clientSheetId,
        requestBody: {
          requests: [
            {
              updateCells: {
                range: {
                  sheetId: numberSheetId,
                  startRowIndex: 172,
                  endRowIndex: 173,
                  startColumnIndex: 3,
                  endColumnIndex: 4,
                },
                rows: [{ values: [{ note: cleanNote }] }],
                fields: "note",
              },
            },
          ],
        },
      })
    );
  }

  await saveMonthlyClosePatch(
    supabase,
    targetYm,
    {
      step2: {
        completedAt: new Date().toISOString(),
        cashVal,
        directorsLoan: updateDirectorsLoan ? round2(Number(directorsLoan) || 0) : null,
        arVal,
        apVal,
        taxVal,
        taxAccrualNote: cleanNote,
        updatedBy: userEmail,
      },
    },
    userEmail
  );

  logPmaActivity({
    automationCommanderSheetId: getCanonicalAcSheetId(),
    clientName: BTB_CLIENT_NAME,
    category: "BTB_TASKS",
    action: "BtB Step 2: Updated Number balance sheet",
    summary: `Updated Number!D167:D173 for ${targetYm} (AR £${arVal}, AP £${apVal})`,
    userEmail,
  }).catch(() => { });

  return { success: true };
}

/**
 * Step 3: Appends the monthly win fees block to `'BD fees'` with exact headers & formulas.
 */
export async function applyStep3BdFees({
  monthYm,
  rows = [],
  allowDuplicateMonth = false,
  userEmail = "Admin",
}) {
  const targetYm = assertValidYm(monthYm);
  const activeRows = (Array.isArray(rows) ? rows : []).filter((r) => r && r.included !== false).slice(0, 100);
  if (activeRows.length === 0) {
    throw Object.assign(new Error("Select at least one invoice row to append to BD fees."), { statusCode: 400 });
  }

  const { ctx, rawSheets, supabase } = await resolveBtbContextAndSheets();
  const [fmtRes, formRes] = await Promise.all([
    withRetry(() =>
      rawSheets.spreadsheets.values.get({
        spreadsheetId: ctx.clientSheetId,
        range: "'BD fees'!A1:V5000",
        valueRenderOption: "FORMATTED_VALUE",
      })
    ),
    withRetry(() =>
      rawSheets.spreadsheets.values.get({
        spreadsheetId: ctx.clientSheetId,
        range: "'BD fees'!A1:V5000",
        valueRenderOption: "FORMULA",
      })
    ),
  ]);

  const parsed = parseBdFeesSheetGrid(fmtRes?.data?.values || [], formRes?.data?.values || []);
  if (!allowDuplicateMonth && parsed.blocks.some((b) => b.monthYm === targetYm)) {
    throw Object.assign(
      new Error(`A ${formatBdFeesMonthHeader(targetYm)} section already exists in the BD fees tab. Enable "Allow duplicate append" if you really want to add another block.`),
      { statusCode: 409 }
    );
  }

  const monthHeaderRow1 = Math.max(7, parsed.lastNonEmptyRow1 + 4);
  const colHeaderRow1 = monthHeaderRow1 + 1;
  const firstDataRow1 = colHeaderRow1 + 1;
  const lastDataRow1 = firstDataRow1 + activeRows.length - 1;
  const totalRow1 = lastDataRow1 + 1;

  const matrix = [];
  // Month header row
  matrix.push([formatBdFeesMonthHeader(targetYm), ...Array(21).fill("")]);
  // Column header row (K:V matching existing blocks)
  const colHdr = Array(22).fill("");
  colHdr[10] = "Total proposal success fee";
  colHdr[11] = "Owed to Patrick";
  colHdr[12] = "Owed to Gareth";
  colHdr[13] = "Owed to Will";
  colHdr[14] = "Owed to Charli";
  colHdr[15] = "Owed to other";
  colHdr[17] = "Patrick paid?";
  colHdr[18] = "Gareth paid?";
  colHdr[19] = "Will paid?";
  colHdr[20] = "Charli paid?";
  colHdr[21] = "Other paid?";
  matrix.push(colHdr);

  let runningCumulative = 0;
  activeRows.forEach((r, idx) => {
    const row1 = firstDataRow1 + idx;
    const netAmt = round2(Number(r.netFeeExclRecharged ?? r.amountExclVat) || 0);
    runningCumulative = round2(runningCumulative + netAmt);
    const inclVat = round2(Number(r.amountInclVat) || netAmt * 1.2);
    const vatAmt = round2(Number(r.vatAmount) || inclVat - netAmt);
    const formulas = buildBdFeesRowFormulas(row1, {
      ratePct: r.ratePct,
      partnerKeys: r.partnerKeys,
      customSplits: r.customSplits,
    });

    const sheetRow = Array(22).fill("");
    sheetRow[0] = sanitizeFormulaInput(formatBdFeesInvoiceDate(r.dateYmd) || r.dateDisplay || "");
    sheetRow[1] = sanitizeFormulaInput(r.type || "Receivable Invoice");
    sheetRow[2] = sanitizeFormulaInput(r.description || `${r.displayClientName || ""} - ${r.displayJobName || ""}`);
    sheetRow[3] = sanitizeFormulaInput(r.reference || "");
    sheetRow[4] = 0;
    sheetRow[5] = netAmt;
    sheetRow[6] = runningCumulative;
    sheetRow[7] = inclVat;
    sheetRow[8] = vatAmt;
    sheetRow[9] = sanitizeFormulaInput(formulas.colJ);
    sheetRow[10] = formulas.colKFormula;
    sheetRow[11] = formulas.partnerFormulas.L;
    sheetRow[12] = formulas.partnerFormulas.M;
    sheetRow[13] = formulas.partnerFormulas.N;
    sheetRow[14] = formulas.partnerFormulas.O;
    sheetRow[15] = formulas.partnerFormulas.P;
    matrix.push(sheetRow);
  });

  // Totals row
  const totRow = Array(22).fill("");
  for (let c = 10; c <= 15; c++) {
    const colL = idx0ToColLetter(c);
    totRow[c] = `=SUM(${colL}${firstDataRow1}:${colL}${lastDataRow1})`;
  }
  matrix.push(totRow);

  await withRetry(() =>
    rawSheets.spreadsheets.values.update({
      spreadsheetId: ctx.clientSheetId,
      range: `'BD fees'!A${monthHeaderRow1}:V${totalRow1}`,
      valueInputOption: "USER_ENTERED",
      requestBody: { values: matrix },
    })
  );

  // Format header bold & currency columns K:P
  const bdSheetId = await getSheetGid(rawSheets, ctx.clientSheetId, "BD fees").catch(() => null);
  if (bdSheetId !== null) {
    await withRetry(() =>
      rawSheets.spreadsheets.batchUpdate({
        spreadsheetId: ctx.clientSheetId,
        requestBody: {
          requests: [
            {
              repeatCell: {
                range: { sheetId: bdSheetId, startRowIndex: monthHeaderRow1 - 1, endRowIndex: colHeaderRow1, startColumnIndex: 0, endColumnIndex: 22 },
                cell: { userEnteredFormat: { textFormat: { bold: true } } },
                fields: "userEnteredFormat.textFormat.bold",
              },
            },
            {
              repeatCell: {
                range: { sheetId: bdSheetId, startRowIndex: firstDataRow1 - 1, endRowIndex: totalRow1, startColumnIndex: 5, endColumnIndex: 9 },
                cell: { userEnteredFormat: { numberFormat: { type: "NUMBER", pattern: "#,##0.00" } } },
                fields: "userEnteredFormat.numberFormat",
              },
            },
            {
              repeatCell: {
                range: { sheetId: bdSheetId, startRowIndex: firstDataRow1 - 1, endRowIndex: totalRow1, startColumnIndex: 10, endColumnIndex: 16 },
                cell: { userEnteredFormat: { numberFormat: { type: "CURRENCY", pattern: "£#,##0.00" } } },
                fields: "userEnteredFormat.numberFormat",
              },
            },
            {
              repeatCell: {
                range: { sheetId: bdSheetId, startRowIndex: totalRow1 - 1, endRowIndex: totalRow1, startColumnIndex: 10, endColumnIndex: 16 },
                cell: { userEnteredFormat: { textFormat: { bold: true } } },
                fields: "userEnteredFormat.textFormat.bold",
              },
            },
          ],
        },
      })
    ).catch(() => { });
  }

  await saveMonthlyClosePatch(
    supabase,
    targetYm,
    {
      step3: {
        completedAt: new Date().toISOString(),
        monthHeaderRow1,
        firstDataRow1,
        lastDataRow1,
        totalRow1,
        rows: activeRows,
        updatedBy: userEmail,
      },
    },
    userEmail
  );

  logPmaActivity({
    automationCommanderSheetId: getCanonicalAcSheetId(),
    clientName: BTB_CLIENT_NAME,
    category: "BTB_TASKS",
    action: "BtB Step 3: Appended BD fees block",
    summary: `Appended ${activeRows.length} win fee row(s) for ${formatBdFeesMonthHeader(targetYm)} at rows ${monthHeaderRow1}:${totalRow1}`,
    userEmail,
  }).catch(() => { });

  return { success: true, monthHeaderRow1, totalRow1, rowCount: activeRows.length };
}

/**
 * Step 3b: Creates DRAFT supplier win-fee accrual bills (AccountCode 403) in Xero.
 */
export async function createXeroWinFeeDraftBills({
  monthYm,
  bills = [],
  updateBdFeesStatuses = true,
  userEmail = "Admin",
}) {
  const targetYm = assertValidYm(monthYm);
  const activeBills = (Array.isArray(bills) ? bills : []).filter((b) => b && b.included !== false).slice(0, 20);
  if (activeBills.length === 0) {
    throw Object.assign(new Error("Select at least one partner bill to create in Xero."), { statusCode: 400 });
  }

  const { ctx, rawSheets, supabase } = await resolveBtbContextAndSheets();
  const { headers } = await getBtbXeroAuth(ctx);
  const prevSaved = await loadMonthlyCloseRecord(supabase, targetYm);

  const monthEnd = getMonthEndYmd(targetYm);
  const nextMonthEnd = getMonthEndYmd(shiftMonthYm(targetYm, 1));
  const existingBills = await fetchXeroInvoicesWithLines(
    ctx,
    `Type=="ACCPAY" AND Date>=DateTime(${Number(targetYm.slice(0, 4))},${Number(targetYm.slice(5, 7))},1) AND Date<=DateTime(${Number(nextMonthEnd.slice(0, 4))},${Number(nextMonthEnd.slice(5, 7))},${Number(nextMonthEnd.slice(8, 10))})`,
    "BtB Xero Duplicate Check"
  ).catch(() => []);
  const contactMap = await resolveXeroPartnerContactsMap(ctx, existingBills);

  const created = [];
  const errors = [];

  for (const bill of activeBills) {
    const pKey = resolvePartnerKeyFromName(bill.partnerKey || bill.partnerName || bill.contactName);
    const partnerMeta = BTB_PARTNER_MAP.get(pKey);
    const contactId = String(bill.contactId || contactMap.get(pKey)?.contactId || "").trim();
    if (!contactId) {
      errors.push({ partnerKey: pKey, error: `Could not resolve Xero Contact ID for ${partnerMeta?.name || pKey}.` });
      continue;
    }

    const lineItems = (Array.isArray(bill.lines) ? bill.lines : [])
      .map((l) => ({
        Description: String(l.description || "").trim().slice(0, 500),
        Quantity: 1,
        UnitAmount: round2(Number(l.amount) || 0),
        AccountCode: "403",
        TaxType: String(bill.taxType || partnerMeta?.defaultTaxType || "INPUT2").trim(),
      }))
      .filter((l) => l.Description && l.UnitAmount > 0);

    if (lineItems.length === 0) {
      errors.push({ partnerKey: pKey, error: "No positive line items for bill." });
      continue;
    }

    const invNum = String(bill.invoiceNumber || `Win fees - ${formatBdFeesMonthHeader(targetYm)}`).trim().slice(0, 50);
    const dup = existingBills.find(
      (eb) =>
        resolvePartnerKeyFromName(eb.contactName) === pKey &&
        (eb.invoiceNumber.toLowerCase() === invNum.toLowerCase() ||
          (eb.lineItems || []).some((li) => li.accountCode === "403") &&
            Math.abs(eb.subTotal - lineItems.reduce((s, li) => s + li.UnitAmount, 0)) < 0.05)
    );
    if (dup && !bill.allowDuplicate) {
      errors.push({
        partnerKey: pKey,
        error: `Matching Xero 403 bill already exists (#${dup.invoiceNumber}, ${dup.status}).`,
      });
      continue;
    }

    const billDate = YMD_RE.test(String(bill.dateYmd || "")) ? bill.dateYmd : monthEnd;
    const dueDate = YMD_RE.test(String(bill.dueDateYmd || "")) ? bill.dueDateYmd : monthEnd;

    const payload = {
      Invoices: [
        {
          Type: "ACCPAY",
          Status: "DRAFT",
          Contact: { ContactID: contactId },
          Date: billDate,
          DueDate: dueDate,
          InvoiceNumber: invNum,
          Reference: String(bill.reference || "").trim().slice(0, 255),
          LineAmountTypes: "Exclusive",
          LineItems: lineItems,
        },
      ],
    };

    const postRes = await fetchXeroWithRetry_(
      "https://api.xero.com/api.xro/2.0/Invoices",
      {
        method: "POST",
        headers: { ...headers, "Content-Type": "application/json" },
        body: JSON.stringify(payload),
      },
      { label: `Create BtB Xero Draft Bill (${pKey})` }
    );

    const createdInv = postRes.json?.Invoices?.[0];
    if (!postRes.ok || !createdInv?.InvoiceID) {
      const msg =
        postRes.json?.Elements?.[0]?.ValidationErrors?.map((v) => v.Message).join("; ") ||
        postRes.json?.Message ||
        `Xero returned HTTP ${postRes.status}`;
      errors.push({ partnerKey: pKey, error: msg });
      continue;
    }

    created.push({
      partnerKey: pKey,
      partnerName: partnerMeta?.name || pKey,
      invoiceId: createdInv.InvoiceID,
      invoiceNumber: createdInv.InvoiceNumber || invNum,
      subTotal: round2(Number(createdInv.SubTotal) || lineItems.reduce((s, l) => s + l.UnitAmount, 0)),
      status: createdInv.Status || "DRAFT",
      createdAt: new Date().toISOString(),
    });
  }

  // Optionally mark blank BD fees R:V cells for this month as "No (bill created)"
  let bdUpdatedCount = 0;
  if (updateBdFeesStatuses && created.length > 0) {
    try {
      const fmtRes = await withRetry(() =>
        rawSheets.spreadsheets.values.get({
          spreadsheetId: ctx.clientSheetId,
          range: "'BD fees'!A1:V5000",
          valueRenderOption: "FORMATTED_VALUE",
        })
      );
      const parsed = parseBdFeesSheetGrid(fmtRes?.data?.values || [], []);
      const block = parsed.blocks.find((b) => b.monthYm === targetYm);
      if (block) {
        const createdSet = new Set(created.map((c) => c.partnerKey));
        const cellUpdates = [];
        for (const r of block.rows) {
          for (const p of BTB_PARTNERS) {
            if (!createdSet.has(p.key)) continue;
            if ((r.feesByPartner[p.key] || 0) > 0.005 && !r.paidStatusByPartner[p.key]) {
              cellUpdates.push({
                range: `'BD fees'!${p.bdPaidCol}${r.row1}`,
                values: [["No (bill created)"]],
              });
            }
          }
        }
        if (cellUpdates.length > 0) {
          await withRetry(() =>
            rawSheets.spreadsheets.values.batchUpdate({
              spreadsheetId: ctx.clientSheetId,
              requestBody: { valueInputOption: "RAW", data: cellUpdates },
            })
          );
          bdUpdatedCount = cellUpdates.length;
        }
      }
    } catch { }
  }

  const prevBills = Array.isArray(prevSaved.step3?.xeroBills) ? prevSaved.step3.xeroBills : [];
  await saveMonthlyClosePatch(
    supabase,
    targetYm,
    {
      step3: {
        ...(prevSaved.step3 || {}),
        xeroBills: [...prevBills, ...created],
      },
    },
    userEmail
  );

  if (created.length > 0) {
    logPmaActivity({
      automationCommanderSheetId: getCanonicalAcSheetId(),
      clientName: BTB_CLIENT_NAME,
      category: "BTB_TASKS",
      action: "BtB Step 3: Created Xero draft win-fee bills",
      summary: `Created ${created.length} DRAFT Xero 403 bill(s) for ${targetYm}: ${created.map((c) => `${c.partnerName} £${c.subTotal}`).join(", ")}`,
      userEmail,
    }).catch(() => { });
  }

  if (created.length === 0 && errors.length > 0) {
    return {
      success: false,
      error: errors.map((e) => `${e.partnerKey}: ${e.error}`).join("; "),
      created,
      errors,
      bdUpdatedCount,
    };
  }
  return { success: true, created, errors, bdUpdatedCount };
}

/**
 * Step 4: Updates `DashNos` rows 17:20 (earnings) & 27:30 (win fees) in the month's column.
 */
export async function applyStep4DashNos({
  monthYm,
  earningsByPartner = {},
  winFeesByPartner = {},
  userEmail = "Admin",
}) {
  const targetYm = assertValidYm(monthYm);
  const { ctx, rawSheets, supabase } = await resolveBtbContextAndSheets();

  const [fmtRes, formRes] = await Promise.all([
    withRetry(() =>
      rawSheets.spreadsheets.values.get({
        spreadsheetId: ctx.clientSheetId,
        range: "DashNos!A14:AK14",
        valueRenderOption: "FORMATTED_VALUE",
      })
    ),
    withRetry(() =>
      rawSheets.spreadsheets.values.get({
        spreadsheetId: ctx.clientSheetId,
        range: "DashNos!A14:AK14",
        valueRenderOption: "FORMULA",
      })
    ),
  ]);
  const r14Fmt = fmtRes?.data?.values?.[0] || [];
  const r14Form = formRes?.data?.values?.[0] || [];
  const merged = r14Form.map((v, i) => (v !== "" && v !== undefined && !String(v).startsWith("=") ? v : r14Fmt[i]));
  const colMatch = findDashNosMonthColumn(merged, targetYm);
  if (!colMatch) {
    throw Object.assign(new Error(`Could not locate column for ${formatFullMonthYear(targetYm)} in DashNos row 14.`), { statusCode: 400 });
  }

  const valueUpdates = [];
  const noteRequests = [];
  const dashSheetId = await getSheetGid(rawSheets, ctx.clientSheetId, "DashNos").catch(() => null);

  for (const p of BTB_DASHNOS_PARTNERS) {
    const eSpec = earningsByPartner[p.key];
    if (eSpec) {
      const eNums = Array.isArray(eSpec.amounts) ? eSpec.amounts : [];
      const eVal =
        eSpec.manualOverride !== null && eSpec.manualOverride !== undefined && eSpec.manualOverride !== ""
          ? round2(Number(eSpec.manualOverride) || 0)
          : buildSafePositiveSumFormula(eNums);
      valueUpdates.push({
        range: `DashNos!${colMatch.colLetter}${p.dashNosEarningsRow}`,
        values: [[eVal]],
      });
      if (dashSheetId !== null && eSpec.note !== undefined) {
        noteRequests.push({
          updateCells: {
            range: {
              sheetId: dashSheetId,
              startRowIndex: p.dashNosEarningsRow - 1,
              endRowIndex: p.dashNosEarningsRow,
              startColumnIndex: colMatch.col0,
              endColumnIndex: colMatch.col0 + 1,
            },
            rows: [{ values: [{ note: String(eSpec.note || "").trim().slice(0, 500) }] }],
            fields: "note",
          },
        });
      }
    }

    const wSpec = winFeesByPartner[p.key];
    if (wSpec) {
      const wNums = Array.isArray(wSpec.amounts) ? wSpec.amounts : [];
      const wVal =
        wSpec.manualOverride !== null && wSpec.manualOverride !== undefined && wSpec.manualOverride !== ""
          ? round2(Number(wSpec.manualOverride) || 0)
          : buildSafePositiveSumFormula(wNums);
      valueUpdates.push({
        range: `DashNos!${colMatch.colLetter}${p.dashNosWinFeeRow}`,
        values: [[wVal]],
      });
      if (dashSheetId !== null && wSpec.note !== undefined) {
        noteRequests.push({
          updateCells: {
            range: {
              sheetId: dashSheetId,
              startRowIndex: p.dashNosWinFeeRow - 1,
              endRowIndex: p.dashNosWinFeeRow,
              startColumnIndex: colMatch.col0,
              endColumnIndex: colMatch.col0 + 1,
            },
            rows: [{ values: [{ note: String(wSpec.note || "").trim().slice(0, 500) }] }],
            fields: "note",
          },
        });
      }
    }
  }

  if (valueUpdates.length > 0) {
    await withRetry(() =>
      rawSheets.spreadsheets.values.batchUpdate({
        spreadsheetId: ctx.clientSheetId,
        requestBody: { valueInputOption: "USER_ENTERED", data: valueUpdates },
      })
    );
  }
  if (noteRequests.length > 0) {
    await withRetry(() =>
      rawSheets.spreadsheets.batchUpdate({
        spreadsheetId: ctx.clientSheetId,
        requestBody: { requests: noteRequests },
      })
    ).catch(() => { });
  }

  await saveMonthlyClosePatch(
    supabase,
    targetYm,
    {
      step4: {
        completedAt: new Date().toISOString(),
        colLetter: colMatch.colLetter,
        updatedBy: userEmail,
      },
    },
    userEmail
  );

  logPmaActivity({
    automationCommanderSheetId: getCanonicalAcSheetId(),
    clientName: BTB_CLIENT_NAME,
    category: "BTB_TASKS",
    action: "BtB Step 4: Updated DashNos",
    summary: `Updated DashNos column ${colMatch.colLetter} (${formatFullMonthYear(targetYm)}) partner earnings & win fees`,
    userEmail,
  }).catch(() => { });

  return { success: true, colLetter: colMatch.colLetter, cellsUpdated: valueUpdates.length };
}

export async function markStep5EmailDone({ monthYm, deadlineText = "", userEmail = "Admin" }) {
  const targetYm = assertValidYm(monthYm);
  const supabase = getSupabaseAdmin();
  if (!supabase) throw new Error("Supabase unavailable.");
  await saveMonthlyClosePatch(
    supabase,
    targetYm,
    {
      step5: {
        completedAt: new Date().toISOString(),
        deadlineText: String(deadlineText || "").trim(),
        updatedBy: userEmail,
      },
    },
    userEmail
  );
  return { success: true };
}

/**
 * Tab 2: Scans `BD fees` rows & reconciles R:V payment statuses against Xero 403 bills.
 */
export async function getBdFeesPaymentTracker({ includePaidRecent = false } = {}) {
  const { ctx, rawSheets } = await resolveBtbContextAndSheets();
  const [fmtRes, formRes, xeroBills] = await Promise.all([
    withRetry(() =>
      rawSheets.spreadsheets.values.get({
        spreadsheetId: ctx.clientSheetId,
        range: "'BD fees'!A1:V5000",
        valueRenderOption: "FORMATTED_VALUE",
      })
    ),
    withRetry(() =>
      rawSheets.spreadsheets.values.get({
        spreadsheetId: ctx.clientSheetId,
        range: "'BD fees'!A1:V5000",
        valueRenderOption: "FORMULA",
      })
    ),
    fetchXeroInvoicesWithLines(
      ctx,
      `Type=="ACCPAY" AND Date>=DateTime(2026,1,1)`,
      "BtB Xero Win Fee Payment Tracker"
    ).catch(() => []),
  ]);

  const parsed = parseBdFeesSheetGrid(fmtRes?.data?.values || [], formRes?.data?.values || []);
  const winFeeBills = (xeroBills || []).filter(
    (b) =>
      (b.lineItems || []).some((li) => li.accountCode === "403") ||
      /win\s*fee/i.test(`${b.invoiceNumber} ${b.reference} ${(b.lineItems || []).map((l) => l.description).join(" ")}`)
  );

  const items = [];
  for (const block of parsed.blocks) {
    if (block.monthYm < "2026-01") continue;
    for (const r of block.rows) {
      for (const p of BTB_PARTNERS) {
        const feeAmt = round2(r.feesByPartner[p.key] || 0);
        if (feeAmt <= 0.005) continue;
        const curStatus = String(r.paidStatusByPartner[p.key] || "").trim();
        const isAlreadyYes = /^yes\b/i.test(curStatus);
        if (isAlreadyYes && !includePaidRecent) continue;

        const partnerBills = winFeeBills.filter((b) => resolvePartnerKeyFromName(b.contactName) === p.key);
        const blockMonthTotal = round2(block.totals?.[p.key] || 0);
        const blockStartYmd = getMonthStartYmd(block.monthYm);
        // Match by normalized excl-VAT line item amount, bill total, or consolidated monthly win-fee bill
        const candidateBills = partnerBills
          .map((b) => {
            const inclRatio = b.lineAmountTypes === "Inclusive" && b.total > 0 && b.subTotal > 0 ? b.subTotal / b.total : 1;
            const lineMatch = (b.lineItems || []).find((li) => {
              const liExcl = round2((Number(li.lineAmount) || 0) * inclRatio);
              return Math.abs(liExcl - feeAmt) <= 0.05 || Math.abs((Number(li.lineAmount) || 0) - feeAmt) <= 0.05;
            });
            const totalMatch = Math.abs(b.subTotal - feeAmt) <= 0.05;
            const consolidatedMonthMatch =
              blockMonthTotal > 0.05 &&
              Math.abs(b.subTotal - blockMonthTotal) <= 0.05 &&
              b.dateYmd >= blockStartYmd;
            const descMatch = r.description && (b.lineItems || []).some((li) =>
              li.description && r.description.toLowerCase().includes(li.description.toLowerCase().slice(0, 20))
            );
            let score = 0;
            if (lineMatch) score += 3;
            if (totalMatch) score += 2;
            if (consolidatedMonthMatch) score += 2;
            if (descMatch) score += 2;
            if (b.dateYmd >= r.dateYmd) score += 1;
            return { bill: b, score };
          })
          .filter((x) => x.score >= 2)
          .sort((a, b) => b.score - a.score || b.bill.dateYmd.localeCompare(a.bill.dateYmd));

        const matchedBill = candidateBills[0]?.bill || null;
        let proposedStatus = curStatus;
        if (matchedBill) {
          const cleanInv = matchedBill.invoiceNumber.replace(/^Win fees\s*-\s*[^(]*\(([^)]+)\)/i, "$1").trim() || matchedBill.invoiceNumber;
          if (matchedBill.status === "PAID") {
            const paidStr = matchedBill.paidDateYmd ? ` - ${formatShortSlashDate(matchedBill.paidDateYmd)}` : "";
            proposedStatus = `Yes${paidStr} (inv ${cleanInv})`;
          } else if (matchedBill.status === "AUTHORISED") {
            proposedStatus = `No (invoice received - ${cleanInv})`;
          } else if (matchedBill.status === "DRAFT") {
            proposedStatus = "No (bill created)";
          }
        }

        items.push({
          id: `${r.row1}:${p.key}`,
          row1: r.row1,
          colLetter: p.bdPaidCol,
          monthYm: block.monthYm,
          blockLabel: block.headerLabel,
          invoiceDate: r.dateDisplay,
          description: r.description,
          reference: r.reference,
          invoiceAmountExclVat: r.amountExclVat,
          invoiceAmountInclVat: r.amountInclVat,
          totalWinFee: r.totalWinFee,
          splitLabel: r.splitLabel,
          partnerKey: p.key,
          partnerName: p.name,
          feeAmount: feeAmt,
          currentStatus: curStatus,
          proposedStatus,
          matchedBill: matchedBill
            ? {
                invoiceNumber: matchedBill.invoiceNumber,
                status: matchedBill.status,
                dateYmd: matchedBill.dateYmd,
                paidDateYmd: matchedBill.paidDateYmd,
                subTotal: matchedBill.subTotal,
                total: matchedBill.total,
                reference: matchedBill.reference,
                contactName: matchedBill.contactName,
                lineCount: (matchedBill.lineItems || []).length,
              }
            : null,
          changed: proposedStatus !== curStatus && Boolean(proposedStatus),
        });
      }
    }
  }

  return {
    items: items.reverse(),
    totalBlocksScanned: parsed.blocks.length,
  };
}

export async function applyBdFeesPaymentStatuses({ updates = [], userEmail = "Admin" }) {
  const list = (Array.isArray(updates) ? updates : []).slice(0, 200);
  if (list.length === 0) {
    throw Object.assign(new Error("No payment status updates selected."), { statusCode: 400 });
  }
  const validCols = new Set(BTB_PARTNERS.map((p) => p.bdPaidCol));
  validCols.add("V");

  const data = [];
  for (const u of list) {
    const row1 = Number(u?.row1);
    const col = String(u?.colLetter || "").trim().toUpperCase();
    const statusText = sanitizeFormulaInput(String(u?.statusText ?? "").trim().slice(0, 160));
    if (!Number.isInteger(row1) || row1 < 7 || row1 > 1000 || !validCols.has(col)) {
      throw Object.assign(new Error("Invalid BD fees cell coordinate."), { statusCode: 400 });
    }
    data.push({
      range: `'BD fees'!${col}${row1}`,
      values: [[statusText]],
    });
  }

  const { ctx, rawSheets } = await resolveBtbContextAndSheets();
  await withRetry(() =>
    rawSheets.spreadsheets.values.batchUpdate({
      spreadsheetId: ctx.clientSheetId,
      requestBody: { valueInputOption: "RAW", data },
    })
  );

  logPmaActivity({
    automationCommanderSheetId: getCanonicalAcSheetId(),
    clientName: BTB_CLIENT_NAME,
    category: "BTB_TASKS",
    action: "BtB BD fees payment statuses updated",
    summary: `Updated ${data.length} payment status cell(s) in BD fees columns R:V`,
    userEmail,
  }).catch(() => { });

  return { success: true, updatedCount: data.length };
}

/**
 * Tab 3: Month-end potential invoices email preview.
 */
export async function getPotentialInvoicesPreview({ monthYm = "", includeEndingUninvoiced = false } = {}) {
  const targetYm = assertValidYm(monthYm || getCurrentMonthYm());
  const { ctx, supabase } = await resolveBtbContextAndSheets();

  const [jobsRes, jobInvsRes, draftXeroInvs] = await Promise.all([
    fetchAllPagedRows(() =>
      supabase
        .from("pulse_jobs")
        .select("id, sheet_row_num, customer_name, job_name, start_date, end_date, revenue")
        .eq("client_id", ctx.clientId)
        .eq("tab_type", "confirmed")
        .order("sheet_row_num", { ascending: true })
    ),
    fetchAllPagedRows(() =>
      supabase
        .from("pulse_job_invoices")
        .select("id, job_id, slot_index, amount, invoice_ref, send_date, status, is_placeholder")
        .eq("client_id", ctx.clientId)
        .order("slot_index", { ascending: true })
    ),
    fetchXeroInvoicesWithLines(ctx, `Type=="ACCREC" AND Status=="DRAFT"`, "BtB Xero Draft Sales Invoices").catch(() => []),
  ]);

  const jobs = Array.isArray(jobsRes?.data) ? jobsRes.data : [];
  const jobInvs = Array.isArray(jobInvsRes?.data) ? jobInvsRes.data : [];

  const jobById = new Map((jobs || []).map((j) => [j.id, j]));
  const invsByJobId = new Map();
  for (const inv of jobInvs || []) {
    if (!invsByJobId.has(inv.job_id)) invsByJobId.set(inv.job_id, []);
    invsByJobId.get(inv.job_id).push(inv);
  }

  const matchedDraftIds = new Set();
  const items = [];

  for (const inv of jobInvs || []) {
    const job = jobById.get(inv.job_id);
    if (!job || !job.customer_name) continue;
    const statusLow = String(inv.status || "").trim().toLowerCase();
    if (statusLow === "paid" || statusLow === "sent") continue;
    const sendYm = parseFlexibleSheetDateToYmd(inv.send_date).slice(0, 7);
    if (sendYm !== targetYm && statusLow !== "draft") continue;

    // Match any live Xero DRAFT ACCREC invoice by invoice_ref or contact+amount
    const cleanRef = String(inv.invoice_ref || "").replace(/^INV-/i, "").trim().toLowerCase();
    const matchedDraft = draftXeroInvs.find((d) => {
      const dNum = d.invoiceNumber.replace(/^INV-/i, "").trim().toLowerCase();
      if (cleanRef && dNum && cleanRef === dNum) return true;
      const sameClient =
        d.contactName.toLowerCase().includes(job.customer_name.toLowerCase().split(" ")[0]) ||
        job.customer_name.toLowerCase().includes(d.contactName.toLowerCase().split(" ")[0]);
      return sameClient && Math.abs(d.subTotal - (Number(inv.amount) || 0)) <= 1;
    });
    if (matchedDraft) matchedDraftIds.add(matchedDraft.invoiceId);

    const siblingInvs = invsByJobId.get(job.id) || [];
    const priorSentSum = siblingInvs
      .filter((s) => s.id !== inv.id && ["sent", "paid"].includes(String(s.status || "").toLowerCase()))
      .reduce((acc, s) => acc + (Number(s.amount) || 0), 0);

    const lineText = buildPotentialInvoiceDefaultLine({
      customerName: job.customer_name,
      jobName: job.job_name,
      amount: Number(inv.amount) || 0,
      jobRevenue: Number(job.revenue) || 0,
      priorInvoicedTotal: priorSentSum,
      totalSlotsForJob: siblingInvs.length,
      slotIndex: Number(inv.slot_index) || 0,
      draftInvoiceNumber: matchedDraft?.invoiceNumber || (statusLow === "draft" ? inv.invoice_ref : ""),
    });

    items.push({
      id: `slot:${inv.id}`,
      source: matchedDraft ? "xero_draft" : "placeholder",
      customerName: job.customer_name,
      jobName: job.job_name,
      sendDate: inv.send_date,
      amount: round2(Number(inv.amount) || 0),
      jobRevenue: round2(Number(job.revenue) || 0),
      draftInvoiceNumber: matchedDraft?.invoiceNumber || "",
      lineText,
      included: true,
    });
  }

  // Add any remaining unmatched Xero DRAFT invoices
  for (const d of draftXeroInvs) {
    if (matchedDraftIds.has(d.invoiceId)) continue;
    const desc = d.reference || d.lineItems?.[0]?.description || "";
    const lineText = buildPotentialInvoiceDefaultLine({
      customerName: d.contactName,
      jobName: desc,
      amount: d.subTotal,
      jobRevenue: d.subTotal,
      draftInvoiceNumber: d.invoiceNumber,
    });
    items.push({
      id: `draft:${d.invoiceId}`,
      source: "xero_draft",
      customerName: d.contactName,
      jobName: desc,
      sendDate: d.dateYmd,
      amount: d.subTotal,
      jobRevenue: d.subTotal,
      draftInvoiceNumber: d.invoiceNumber,
      lineText,
      included: true,
    });
  }

  // Optional: Confirmed jobs ending in targetYm with zero invoice slots
  if (includeEndingUninvoiced) {
    for (const job of jobs || []) {
      if (!job.customer_name || (Number(job.revenue) || 0) <= 0) continue;
      const endYm = parseFlexibleSheetDateToYmd(job.end_date).slice(0, 7);
      if (endYm !== targetYm) continue;
      const slots = invsByJobId.get(job.id) || [];
      if (slots.length > 0) continue;
      items.push({
        id: `uninvoiced:${job.id}`,
        source: "ending_uninvoiced",
        customerName: job.customer_name,
        jobName: job.job_name,
        sendDate: job.end_date,
        amount: round2(Number(job.revenue) || 0),
        jobRevenue: round2(Number(job.revenue) || 0),
        draftInvoiceNumber: "",
        lineText: buildPotentialInvoiceDefaultLine({
          customerName: job.customer_name,
          jobName: job.job_name,
          amount: Number(job.revenue) || 0,
          jobRevenue: Number(job.revenue) || 0,
        }),
        included: false,
      });
    }
  }

  return {
    monthYm: targetYm,
    monthLabel: formatFullMonthYear(targetYm),
    items,
    emailText: buildPotentialInvoicesEmailText({ items }),
  };
}

/**
 * Updates `btb_conversations_cell` in `clients.metadata` and optionally triggers a live sync.
 */
export async function updateConversationsConfig({ targetCell = "", syncNow = false, userEmail = "Admin" }) {
  const { ctx, rawSheets, supabase } = await resolveBtbContextAndSheets();
  const parsed = parseBtbConversationsCell(targetCell || DEFAULT_BTB_CONVERSATIONS_CELL);
  if (!parsed.ok) {
    throw Object.assign(new Error(parsed.error), { statusCode: 400 });
  }

  const { data: curClient, error: curErr } = await supabase
    .from("clients")
    .select("metadata")
    .eq("id", ctx.clientId)
    .maybeSingle();
  if (curErr || !curClient) {
    throw new Error("Could not load Beyond the Blueprint client metadata.");
  }

  const prevMeta = curClient.metadata && typeof curClient.metadata === "object" ? curClient.metadata : {};
  const { error: updErr } = await supabase
    .from("clients")
    .update({
      metadata: {
        ...prevMeta,
        btb_conversations_cell: parsed.fullRef,
      },
    })
    .eq("id", ctx.clientId);
  if (updErr) {
    throw new Error(`Failed updating Beyond the Blueprint conversations cell: ${updErr.message}`);
  }

  if (syncNow) {
    await syncBeyondTheBlueprintConversations_({
      ctx: { ...ctx, metadata: { ...prevMeta, btb_conversations_cell: parsed.fullRef } },
      sheets: rawSheets,
    });
  }

  logPmaActivity({
    automationCommanderSheetId: getCanonicalAcSheetId(),
    clientName: BTB_CLIENT_NAME,
    category: "BTB_TASKS",
    action: syncNow ? "BtB active conversations synced" : "BtB conversations cell updated",
    summary: `Destination cell set to ${parsed.fullRef}${syncNow ? " and synced" : ""}`,
    userEmail,
  }).catch(() => { });

  return await loadActiveBtbConversationsState(supabase, ctx);
}
