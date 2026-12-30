/**
 * ============================================================================
 * STANDALONE SUPPLIER CREDIT NOTE PULL HELPERS
 * (`services/utils/supplierCreditPullHelpers.js`)
 * ============================================================================
 * Ingests Xero `ACCPAYCREDIT` and QuickBooks `VendorCredit` documents into
 * `accounting_direct_costs` (`JnlsFromApp`) as negative direct-cost rows
 * **without double-counting** credits already subtracted from fetched bills:
 *   - Xero `ACCPAY` bills already net `inv.AmountCredited`.
 *   - QuickBooks `Bill` rows already net linked `VendorCredit` amounts.
 * Only the standalone / unapplied / cash-refunded / pre-cutoff-bill remainder
 * (`absTotal - alreadyNettedOnFetchedBills`) is emitted as negative rows.
 *   - Xero rows store **home currency** (`native / currencyRate`).
 *   - QuickBooks rows store **native transaction currency** (`currencyRate`
 *     saved alongside so downstream QBO consumers multiply by `currencyRate`).
 * ============================================================================
 */

function round2_(n) {
  return Math.round((Number(n) || 0) * 100) / 100;
}

function finiteNumOrNull_(val) {
  if (val === null || val === undefined || val === "") return null;
  const n = Number(val);
  return Number.isFinite(n) ? n : null;
}

function parseXeroDateToYmd_(raw, timeZone, formatDateYmdTz, parseDateSafe) {
  if (!raw) return "";
  const s = String(raw).trim();
  if (/^\d{4}-\d{2}-\d{2}/.test(s)) return s.slice(0, 10);
  const msMatch = s.match(/\/Date\((\d+)/);
  if (msMatch && typeof formatDateYmdTz === "function") {
    return formatDateYmdTz(new Date(parseInt(msMatch[1], 10)), timeZone);
  }
  const parsed = typeof parseDateSafe === "function" ? parseDateSafe(s) : new Date(s);
  if (parsed && !Number.isNaN(parsed.getTime()) && typeof formatDateYmdTz === "function") {
    return formatDateYmdTz(parsed, timeZone);
  }
  return "";
}

/**
 * Queries Xero `CreditNotes` (`Type=="ACCPAYCREDIT"`) and returns negative
 * direct-cost rows ONLY for the portion NOT already netted on `fetchedBillIdSet`.
 *
 * @param {object} params
 * @returns {Promise<Array<any[]>>}
 */
export async function fetchAndMapXeroSupplierCreditCostRows_({
  fetchedBillIdSet,
  accountNameMap,
  targetCodes,
  fetchAllExpenses = true,
  xeroCutoffDtExpr,
  headers,
  timeZone,
  legacyParentIds,
  rowMetaWeakMap,
  fetchXeroWithRetry,
  parseXeroAmounts,
  resolveCostLineId,
  formatDateYmdTz,
  parseDateSafe,
  fetchImpl,
  sleepImpl,
}) {
  const outRows = [];
  const sleeper = typeof sleepImpl === "function" ? sleepImpl : (ms) => new Promise((r) => setTimeout(r, ms));
  const cnWhere = xeroCutoffDtExpr
    ? `Type=="ACCPAYCREDIT" AND Status!="DELETED" AND Status!="VOIDED" AND Status!="DRAFT" AND (Status=="AUTHORISED" OR Date>=${xeroCutoffDtExpr})`
    : `Type=="ACCPAYCREDIT" AND Status!="DELETED" AND Status!="VOIDED" AND Status!="DRAFT"`;

  let page = 1;
  let keepFetching = true;
  while (keepFetching) {
    const cnUrl = `https://api.xero.com/api.xro/2.0/CreditNotes?where=${encodeURIComponent(cnWhere)}&page=${page}`;
    if (page > 1) await sleeper(350);
    const cnResp = await fetchXeroWithRetry(
      cnUrl,
      { headers },
      { label: `Xero ACCPAYCREDIT p${page}`, fetchImpl, sleepImpl: sleeper }
    );
    if (cnResp?.status === 404) break;
    if (!cnResp?.ok) {
      throw new Error(`Xero Supplier CreditNotes API Error (HTTP ${cnResp?.status}) on page ${page}: ${cnResp?.text?.slice(0, 300) || ""}`);
    }
    const creditNotes = Array.isArray(cnResp?.json?.CreditNotes) ? cnResp.json.CreditNotes : [];
    if (creditNotes.length === 0) break;

    for (const cn of creditNotes) {
      const statusUpper = String(cn?.Status || "").trim().toUpperCase();
      if (statusUpper === "DRAFT" || statusUpper === "SUBMITTED" || statusUpper === "DELETED" || statusUpper === "VOIDED") {
        continue;
      }
      const absTotal = Math.abs(parseFloat(cn?.Total) || 0);
      if (absTotal <= 0.005) continue;

      let alreadyNetted = 0;
      const allocations = Array.isArray(cn?.Allocations) ? cn.Allocations : [];
      for (const alloc of allocations) {
        const invId = String(alloc?.Invoice?.InvoiceID || "").trim();
        if (invId && fetchedBillIdSet instanceof Set && fetchedBillIdSet.has(invId)) {
          alreadyNetted += Math.abs(parseFloat(alloc?.Amount) || 0);
        }
      }
      const standaloneGrossNative = Math.max(0, round2_(absTotal - alreadyNetted));
      if (standaloneGrossNative <= 0.005) continue;

      const standaloneRatio = standaloneGrossNative / absTotal;
      const rawRem = cn?.RemainingCredit !== undefined && cn?.RemainingCredit !== null && cn?.RemainingCredit !== ""
        ? Math.max(0, parseFloat(cn.RemainingCredit) || 0)
        : 0;
      const remCredit = Math.min(standaloneGrossNative, rawRem);
      const settledStandalone = Math.max(0, round2_(standaloneGrossNative - remCredit));

      let datePaid = "";
      let maxMs = 0;
      const payments = Array.isArray(cn?.Payments) ? cn.Payments : [];
      for (const p of payments) {
        if (String(p?.Status || "").toUpperCase() === "DELETED") continue;
        const ymd = parseXeroDateToYmd_(p?.DateString || p?.Date, timeZone, formatDateYmdTz, parseDateSafe);
        const ms = ymd ? Date.parse(`${ymd}T00:00:00Z`) : 0;
        if (ms > maxMs) {
          maxMs = ms;
          datePaid = ymd;
        }
      }
      if (!datePaid && remCredit <= 0.005) {
        for (const alloc of allocations) {
          const invId = String(alloc?.Invoice?.InvoiceID || "").trim();
          if (invId && fetchedBillIdSet instanceof Set && fetchedBillIdSet.has(invId)) continue;
          const ymd = parseXeroDateToYmd_(alloc?.DateString || alloc?.Date, timeZone, formatDateYmdTz, parseDateSafe);
          const ms = ymd ? Date.parse(`${ymd}T00:00:00Z`) : 0;
          if (ms > maxMs) {
            maxMs = ms;
            datePaid = ymd;
          }
        }
      }

      const status = remCredit <= 0.005 ? "PAID" : (cn?.Status || "AUTHORISED");
      const currencyCode = String(cn?.CurrencyCode || "").trim();
      const rateRaw = parseFloat(cn?.CurrencyRate);
      const currencyRate = Number.isFinite(rateRaw) && rateRaw > 0 ? rateRaw : 1;
      const convFactor = currencyRate > 0 && currencyRate !== 1 ? 1 / currencyRate : 1;
      const cnDateRaw = cn?.DateString || cn?.Date || "";
      const cnDateYmd = parseXeroDateToYmd_(cnDateRaw, timeZone, formatDateYmdTz, parseDateSafe) || cnDateRaw;
      const supplier = String(cn?.Contact?.Name || "").trim();
      const rawLines = Array.isArray(cn?.LineItems) ? cn.LineItems : [];
      const lineCount = Math.max(1, rawLines.length);

      for (const line of rawLines) {
        const shouldInclude = fetchAllExpenses
          ? accountNameMap.has(line?.AccountCode)
          : Array.isArray(targetCodes) && targetCodes.includes(line?.AccountCode);
        if (!shouldInclude) continue;

        const accName = line?.AccountName || accountNameMap.get(line?.AccountCode) || "";
        const { net: rawLineNet, vat: rawLineVat, gross: rawLineGross } = parseXeroAmounts(line, cn?.LineAmountTypes);
        const baseNet = -Math.abs(round2_(rawLineNet * standaloneRatio * convFactor));
        const baseVat = -Math.abs(round2_(rawLineVat * standaloneRatio * convFactor));
        const baseGross = round2_(baseNet + baseVat);
        if (Math.abs(baseGross) < 0.005 && Math.abs(baseNet) < 0.005) continue;

        const lineShare = absTotal > 0 ? Math.abs(rawLineGross) / absTotal : 1 / lineCount;
        const baseDue = remCredit > 0.005 ? -Math.abs(round2_(remCredit * lineShare * convFactor)) : 0;
        const basePaid = settledStandalone > 0.005 ? -Math.abs(round2_(settledStandalone * lineShare * convFactor)) : 0;

        const rawDesc = String(line?.Description || "Supplier credit note").replace(/[\r\n]+/g, " - ").trim();
        const desc = supplier && rawDesc.toLowerCase().startsWith(supplier.toLowerCase())
          ? rawDesc
          : supplier
            ? `${supplier} (${rawDesc})`
            : rawDesc;

        const parentId = String(cn?.CreditNoteID || "").trim();
        const extId = resolveCostLineId({
          parentId,
          stableLineId: line?.LineItemID,
          legacyParentIds,
        });

        const rowArr = [
          cnDateRaw,
          desc,
          baseNet,
          baseVat,
          baseGross,
          cn?.Reference || cn?.CreditNoteNumber || "",
          `${line?.AccountCode} - ${accName}`,
          status,
          extId,
          datePaid,
          currencyCode,
          currencyRate,
          baseDue,
          basePaid,
          cnDateYmd,
        ];

        if (rowMetaWeakMap) {
          const toGbp = (n) => round2_((Number(n) || 0) * convFactor);
          rowMetaWeakMap.set(rowArr, {
            entityType: "ACCPAYCREDIT",
            parentId,
            accountCode: String(line?.AccountCode || "").trim(),
            billDetails: {
              provider: "xero",
              entityType: "ACCPAYCREDIT",
              parentId,
              lineId: String(line?.LineItemID || "").trim(),
              supplierName: supplier,
              lineDescription: rawDesc,
              memo: "",
              invoiceNumber: String(cn?.CreditNoteNumber || "").trim(),
              reference: String(cn?.Reference || "").trim(),
              accountCode: String(line?.AccountCode || "").trim(),
              accountName: accName,
              itemName: String(line?.ItemCode || "").trim(),
              quantity: finiteNumOrNull_(line?.Quantity),
              unitPrice: finiteNumOrNull_(line?.UnitAmount),
              taxType: String(line?.TaxType || "").trim(),
              tracking: Array.isArray(line?.Tracking)
                ? line.Tracking.map((t) => ({ name: String(t?.Name || "").trim(), option: String(t?.Option || "").trim() })).filter((t) => t.name || t.option)
                : [],
              hasAttachments: typeof cn?.HasAttachments === "boolean" ? cn.HasAttachments : null,
              payments: payments
                .filter((p) => p && String(p.Status || "").toUpperCase() !== "DELETED")
                .map((p) => ({
                  paymentId: String(p.PaymentID || "").trim(),
                  date: parseXeroDateToYmd_(p.DateString || p.Date, timeZone, formatDateYmdTz, parseDateSafe),
                  amount: -Math.abs(round2_(Number(p.Amount) || 0)),
                  currencyRate: Number(p.CurrencyRate || currencyRate || 1) || 1,
                }))
                .filter((p) => Math.abs(p.amount) > 0.005),
              parentTotals: {
                subTotal: -Math.abs(round2_(parseFloat(cn?.SubTotal) || 0)),
                taxTotal: -Math.abs(round2_(parseFloat(cn?.TotalTax) || 0)),
                total: -Math.abs(round2_(absTotal)),
                amountPaid: settledStandalone > 0.005 ? -settledStandalone : 0,
                amountDue: remCredit > 0.005 ? -remCredit : 0,
                amountCredited: 0,
                currencyCode: currencyCode || "GBP",
                currencyRate,
              },
              billLines: rawLines.slice(0, 40).map((l) => {
                const parsed = parseXeroAmounts(l, cn?.LineAmountTypes);
                const lNet = -Math.abs(round2_(parsed.net * standaloneRatio));
                const lTax = -Math.abs(round2_(parsed.vat * standaloneRatio));
                const lCode = String(l?.AccountCode || "").trim();
                return {
                  lineId: String(l?.LineItemID || "").trim(),
                  description: String(l?.Description || "").replace(/[\r\n]+/g, " - ").trim(),
                  accountCode: lCode,
                  accountName: accountNameMap.get(lCode) || l?.AccountName || "",
                  amount: lNet,
                  taxAmount: lTax,
                  amountGbp: toGbp(lNet),
                  taxAmountGbp: toGbp(lTax),
                  isCurrentLine: l === line || (Boolean(l?.LineItemID) && l.LineItemID === line?.LineItemID),
                };
              }),
              billLinesTruncated: rawLines.length > 40,
            },
          });
        }
        outRows.push(rowArr);
      }
    }

    if (creditNotes.length >= 100 && page >= 200) {
      throw new Error("Xero ACCPAYCREDIT pagination exceeded 200 pages (truncated); aborting pull to prevent partial overwrite.");
    }
    if (creditNotes.length < 100) keepFetching = false;
    else page++;
  }

  return outRows;
}

/**
 * Queries QuickBooks `VendorCredit` entities and returns negative direct-cost rows
 * ONLY for the portion NOT already subtracted from `bills` via `LinkedTxn`.
 * Preserves native transaction currency in row columns (Rule 22).
 *
 * @param {object} params
 * @returns {Promise<Array<any[]>>}
 */
export async function fetchAndMapQBSupplierCreditCostRows_({
  bills = [],
  billsById = new Map(),
  queryPaginatedQbEntity,
  accountMap,
  itemExpenseAccountMap,
  taxCodeRateMap,
  targetCodes,
  fetchAllExpenses = true,
  cutoffYmd,
  legacyParentIds,
  rowMetaWeakMap,
  formatQBStableLineId,
  resolveCostLineId,
}) {
  const outRows = [];
  const nettedOnFetchedBillsByVcId = new Map();
  for (const bill of bills || []) {
    for (const txn of bill?.LinkedTxn || []) {
      if (txn?.TxnType === "VendorCredit") {
        const vcId = String(txn.TxnId || "").trim();
        if (vcId) {
          nettedOnFetchedBillsByVcId.set(vcId, round2_((nettedOnFetchedBillsByVcId.get(vcId) || 0) + Math.abs(parseFloat(txn.Amount) || 0)));
        }
      }
    }
  }

  const safeQuery_ = async (whereClause) => {
    try {
      return await queryPaginatedQbEntity("VendorCredit", whereClause);
    } catch (err) {
      if (/HTTP 404/i.test(String(err?.message || ""))) return [];
      throw err;
    }
  };

  const [recentVcs, updatedVcs, openVcs] = await Promise.all([
    safeQuery_(`TxnDate >= '${cutoffYmd}'`),
    safeQuery_(`MetaData.LastUpdatedTime >= '${cutoffYmd}'`),
    safeQuery_("Balance > '0'").catch(() => []),
  ]);

  const vcsById = new Map();
  for (const vc of [...recentVcs, ...updatedVcs, ...openVcs]) {
    const id = String(vc?.Id || "").trim();
    if (id && !vcsById.has(id)) vcsById.set(id, vc);
  }

  for (const vc of vcsById.values()) {
    const vcId = String(vc?.Id || "").trim();
    const absTotal = Math.abs(parseFloat(vc?.TotalAmt) || 0);
    if (absTotal <= 0.005) continue;

    let linkedToFetchedOnVc = 0;
    let linkedToOtherOnVc = 0;
    for (const txn of vc?.LinkedTxn || []) {
      const tAmt = Math.abs(parseFloat(txn?.Amount) || 0);
      if (txn?.TxnType === "Bill" && billsById instanceof Map && billsById.has(String(txn?.TxnId || "").trim())) {
        linkedToFetchedOnVc += tAmt;
      } else if (tAmt > 0) {
        linkedToOtherOnVc += tAmt;
      }
    }
    const alreadyNetted = Math.max(nettedOnFetchedBillsByVcId.get(vcId) || 0, linkedToFetchedOnVc);
    const standaloneGrossNative = Math.max(0, round2_(absTotal - alreadyNetted));
    if (standaloneGrossNative <= 0.005) continue;

    const standaloneRatio = standaloneGrossNative / absTotal;
    const hasBalance = vc?.Balance !== undefined && vc?.Balance !== null && vc?.Balance !== "";
    const remCredit = hasBalance
      ? Math.min(standaloneGrossNative, Math.max(0, parseFloat(vc.Balance) || 0))
      : Math.max(0, round2_(standaloneGrossNative - linkedToOtherOnVc));
    const settledStandalone = Math.max(0, round2_(standaloneGrossNative - remCredit));
    const status = remCredit <= 0.005 ? "PAID" : "UNPAID";
    const datePaid = status === "PAID" ? String(vc?.TxnDate || "").slice(0, 10) : "";

    const qbCurrencyCode = String(vc?.CurrencyRef?.value || "").trim();
    const rateRaw = parseFloat(vc?.ExchangeRate);
    const qbCurrencyRate = Number.isFinite(rateRaw) && rateRaw > 0 ? rateRaw : 1;
    const toGbp = (n) => round2_((Number(n) || 0) * qbCurrencyRate);
    const vendorName = String(vc?.VendorRef?.name || vc?.EntityRef?.name || "").trim();
    const totalTaxAbs = Math.abs(parseFloat(vc?.TxnTaxDetail?.TotalTax) || 0);
    const allLines = Array.isArray(vc?.Line) ? vc.Line : [];

    const totalLineNetAbs = allLines.reduce((sum, l) => {
      if (l?.DetailType === "AccountBasedExpenseLineDetail" || l?.DetailType === "ItemBasedExpenseLineDetail") {
        return sum + Math.abs(parseFloat(l.Amount) || 0);
      }
      return sum;
    }, 0);

    const parsedLines = [];
    for (const line of allLines) {
      let acctRef = null;
      let isItemBased = false;
      if (line?.DetailType === "AccountBasedExpenseLineDetail") {
        acctRef = line.AccountBasedExpenseLineDetail?.AccountRef || null;
      } else if (line?.DetailType === "ItemBasedExpenseLineDetail") {
        const itemId = String(line.ItemBasedExpenseLineDetail?.ItemRef?.value || "");
        const mapped = itemId && itemExpenseAccountMap instanceof Map ? itemExpenseAccountMap.get(itemId) : null;
        acctRef = mapped?.value ? mapped : line.ItemBasedExpenseLineDetail?.ItemRef || null;
        isItemBased = !mapped?.value;
      }
      if (!acctRef?.value) continue;

      const matchedCode = accountMap.get(String(acctRef.value)) || acctRef.name;
      const shouldInclude = fetchAllExpenses || (Array.isArray(targetCodes) && targetCodes.includes(matchedCode)) || isItemBased;
      if (!shouldInclude) continue;

      const rawAmtAbs = Math.abs(parseFloat(line?.Amount) || 0);
      const net = -Math.abs(round2_(rawAmtAbs * standaloneRatio));
      const lineTaxCodeId = String(
        line?.AccountBasedExpenseLineDetail?.TaxCodeRef?.value ||
        line?.ItemBasedExpenseLineDetail?.TaxCodeRef?.value ||
        line?.TaxCodeRef?.value ||
        ""
      ).trim();

      let vatAbs = 0;
      if (totalTaxAbs > 0) {
        if (lineTaxCodeId && taxCodeRateMap && taxCodeRateMap[lineTaxCodeId] !== undefined) {
          vatAbs = round2_(Math.abs(net) * taxCodeRateMap[lineTaxCodeId]);
        } else if (totalLineNetAbs > 0) {
          vatAbs = round2_((rawAmtAbs / totalLineNetAbs) * totalTaxAbs * standaloneRatio);
        }
      }
      const vat = vatAbs > 0 ? -vatAbs : 0;
      const gross = round2_(net + vat);
      if (Math.abs(gross) < 0.005 && Math.abs(net) < 0.005) continue;

      const cleanMatchedCode = String(matchedCode || "").trim();
      const cleanAcctName = String(acctRef.name || "").trim();
      const displayAccName = isItemBased
        ? `[Item] ${cleanAcctName}`
        : cleanMatchedCode && cleanAcctName && cleanMatchedCode !== cleanAcctName && !cleanAcctName.startsWith(`${cleanMatchedCode} - `)
          ? `${cleanMatchedCode} - ${cleanAcctName}`
          : cleanAcctName || cleanMatchedCode;
      const rawDesc = String(line?.Description || vc?.PrivateNote || "Vendor credit").replace(/[\r\n]+/g, " - ").trim();
      const fullDesc = vendorName && rawDesc.toLowerCase().startsWith(vendorName.toLowerCase())
        ? rawDesc
        : vendorName
          ? `${vendorName} (${rawDesc})`
          : rawDesc;

      parsedLines.push({ line, matchedCode: cleanMatchedCode, cleanAcctName, displayAccName, fullDesc, rawDesc, net, vat, gross });
    }

    const absGrossSum = parsedLines.reduce((s, p) => s + Math.abs(p.gross), 0) || standaloneGrossNative || 1;
    let remDueAbs = remCredit;
    let remPaidAbs = settledStandalone;
    for (let li = 0; li < parsedLines.length; li++) {
      const pl = parsedLines[li];
      let lineDueAbs;
      let linePaidAbs;
      if (li === parsedLines.length - 1) {
        lineDueAbs = round2_(remDueAbs);
        linePaidAbs = round2_(remPaidAbs);
      } else {
        const share = Math.abs(pl.gross) / absGrossSum;
        lineDueAbs = round2_(remCredit * share);
        linePaidAbs = round2_(settledStandalone * share);
        remDueAbs = round2_(remDueAbs - lineDueAbs);
        remPaidAbs = round2_(remPaidAbs - linePaidAbs);
      }
      const stableCostLineId = formatQBStableLineId(vcId, pl.line?.Id);
      const rowArr = [
        vc?.TxnDate || "",
        pl.fullDesc,
        pl.net,
        pl.vat,
        pl.gross,
        vc?.DocNumber || "",
        pl.displayAccName,
        status,
        resolveCostLineId({ parentId: vcId, stableLineId: stableCostLineId, legacyParentIds }),
        datePaid,
        qbCurrencyCode,
        qbCurrencyRate,
        lineDueAbs > 0.005 ? -Math.abs(lineDueAbs) : 0,
        linePaidAbs > 0.005 ? -Math.abs(linePaidAbs) : 0,
        String(vc?.TxnDate || "").slice(0, 10),
      ];
      if (rowMetaWeakMap) {
        rowMetaWeakMap.set(rowArr, {
          entityType: "VendorCredit",
          parentId: vcId,
          accountCode: pl.matchedCode,
          billDetails: {
            provider: "quickbooks",
            entityType: "VendorCredit",
            parentId: vcId,
            lineId: String(pl.line?.Id || "").trim(),
            supplierName: vendorName,
            lineDescription: pl.rawDesc,
            memo: String(vc?.PrivateNote || "").trim(),
            invoiceNumber: String(vc?.DocNumber || "").trim(),
            reference: String(vc?.DocNumber || "").trim(),
            accountCode: pl.matchedCode,
            accountName: pl.cleanAcctName,
            payments: [],
            parentTotals: {
              subTotal: -Math.abs(round2_(absTotal - totalTaxAbs)),
              taxTotal: -Math.abs(round2_(totalTaxAbs)),
              total: -Math.abs(round2_(absTotal)),
              amountPaid: settledStandalone > 0.005 ? -settledStandalone : 0,
              amountDue: remCredit > 0.005 ? -remCredit : 0,
              currencyCode: qbCurrencyCode || "GBP",
              currencyRate: qbCurrencyRate,
            },
            billLines: parsedLines.map((b, bi) => ({
              lineId: String(b.line?.Id || "").trim(),
              description: b.rawDesc,
              accountCode: b.matchedCode,
              accountName: b.cleanAcctName,
              amount: b.net,
              taxAmount: b.vat,
              amountGbp: toGbp(b.net),
              taxAmountGbp: toGbp(b.vat),
              isCurrentLine: bi === li,
            })),
            billLinesTruncated: false,
          },
        });
      }
      outRows.push(rowArr);
    }
  }

  return outRows;
}
