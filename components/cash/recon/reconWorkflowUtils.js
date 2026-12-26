import { cashRowNumToKey } from "../../../utils/cashRowKeys.js";

export const SPLIT_RECON_CATEGORY = "[Split]";

export function isSplitTx(tx) {
  return Boolean(
    tx &&
      String(tx.category || tx.cashflowCategory || "").trim().toLowerCase() === "[split]"
  );
}

export const VALID_RECON_CATEGORIES = [
  "Revenue",
  "Outgoings",
  "Contractors",
  "Direct costs",
  "Dividends",
  "Salaries",
  "PAYE",
  "Pension",
  "Transfer",
  "Corp tax",
  "VAT",
  "Non-operating income",
  "Non-operating expenses",
  "Other",
];

export const RECON_TYPE_TO_COMPOSABLE_KEY = {
  confirmed_cash: "cash_incoming_adjustment",
  salaries: "salaries_adjustment",
  dividends: "dividends_adjustment",
  contractors: "contractors_adjustment",
  direct_costs: "direct_costs_adjustment",
  other_expenses: "other_expenses_adjustment",
  corporation_tax: "corporation_tax_adjustment",
  vat: "vat_adjustment",
  tax_transfer: "vat_adjustment",
  non_operating_income: "non_operating_income_adjustment",
  non_operating_expenses: "non_operating_expenses_adjustment",
  other_cash_movements: "other_adjustments",
};

export const DEFAULT_RECON_ADJ_ROW_KEY_BY_TYPE = {
  confirmed_cash: cashRowNumToKey(7),
  salaries: cashRowNumToKey(9),
  dividends: cashRowNumToKey(11),
  contractors: cashRowNumToKey(13),
  direct_costs: cashRowNumToKey(15),
  other_expenses: cashRowNumToKey(17),
  corporation_tax: cashRowNumToKey(20),
  vat: cashRowNumToKey(22),
  non_operating_income: cashRowNumToKey(25),
  non_operating_expenses: cashRowNumToKey(27),
  other_cash_movements: cashRowNumToKey(30),
};

export function round2(n) {
  return Math.round((Number(n) || 0) * 100) / 100;
}

export function parseReconMoney(val) {
  if (val == null || val === "") return 0;
  if (typeof val === "number") return Number.isFinite(val) ? val : 0;
  const str = String(val).trim();
  if (!str) return 0;
  const isParen = /^\(.*\)$/.test(str);
  const clean = str.replace(/[£$€,\s()]/g, "");
  const num = parseFloat(clean);
  if (!Number.isFinite(num)) return 0;
  return isParen ? -num : num;
}

export function formatReconGBP(num, currencySymbol = "£") {
  if (num == null || Number.isNaN(Number(num))) return `${currencySymbol}0.00`;
  const val = Number(num);
  const sign = val < 0 ? "-" : "";
  return `${sign}${currencySymbol}${Math.abs(val).toLocaleString("en-GB", {
    minimumFractionDigits: 2,
    maximumFractionDigits: 2,
  })}`;
}

export function formatSignedReconGBP(num, currencySymbol = "£") {
  if (num == null || Number.isNaN(Number(num))) return `${currencySymbol}0.00`;
  const val = Number(num);
  const sign = val > 0 ? "+" : val < 0 ? "-" : "";
  return `${sign}${currencySymbol}${Math.abs(val).toLocaleString("en-GB", {
    minimumFractionDigits: 2,
    maximumFractionDigits: 2,
  })}`;
}

export function getReconRowKey(rowOrObj) {
  if (!rowOrObj) return "";
  if (rowOrObj.rowKey) return rowOrObj.rowKey;
  if (rowOrObj.sheetRow) return cashRowNumToKey(rowOrObj.sheetRow) || `t1_recon_${rowOrObj.sheetRow}`;
  return "";
}

export function getReconTargetAdjRowKey(row) {
  if (!row) return null;
  if (row.targetAdjustmentRowKey) return row.targetAdjustmentRowKey;
  if (row.targetAdjustmentRow) {
    return cashRowNumToKey(row.targetAdjustmentRow) || `t1_recon_${row.targetAdjustmentRow}`;
  }
  return null;
}

export function getTxSignedAmount(tx) {
  if (!tx) return 0;
  const outVal = parseReconMoney(tx.outAmount);
  const inVal = parseReconMoney(tx.inAmount);
  if (Math.abs(inVal) > 0 || Math.abs(outVal) > 0) {
    return round2(Math.abs(inVal) - Math.abs(outVal));
  }
  const rawAmt = parseReconMoney(tx.amount);
  const isNeg = tx.isNegative !== undefined ? Boolean(tx.isNegative) : rawAmt < 0;
  return round2(isNeg ? -Math.abs(rawAmt) : Math.abs(rawAmt));
}

export function getResolvedTxCategory(tx) {
  if (!tx) return "";
  const direct = String(tx.category || tx.cashflowCategory || tx.suggestedCategory || "").trim();
  if (direct) return direct;
  return "";
}

export function normalizePayeeKey(payee) {
  return String(payee || "")
    .toLowerCase()
    .replace(/\b(ltd|limited|plc|llp|inc|llc|uk)\b/g, "")
    .replace(/[^a-z0-9]+/g, " ")
    .trim();
}

export function isNonCashAccountName(accName, nonCashList = []) {
  const clean = String(accName || "").trim().toLowerCase();
  if (!clean) return false;
  return (nonCashList || []).some(
    (nc) => String(nc?.name || nc || "").trim().toLowerCase() === clean
  );
}

function addSignedToActuals_(buckets, rawCat, netVal) {
  const cat = String(rawCat || "").trim().toLowerCase();
  if (cat.includes("non-operating income")) buckets.nonOperatingIncome += netVal;
  else if (cat.includes("non-operating expense")) buckets.nonOperatingExpenses += netVal;
  else if (cat === "revenue") buckets.revenue += netVal;
  else if (
    cat === "salaries" ||
    cat === "salary" ||
    cat === "paye" ||
    cat === "pension" ||
    cat === "payroll" ||
    cat === "wages"
  ) {
    buckets.salaries += netVal;
  } else if (cat === "dividends" || cat === "dividend") buckets.dividends += netVal;
  else if (cat === "contractors" || cat === "contractor") buckets.contractors += netVal;
  else if (cat === "direct costs" || cat === "direct cost") buckets.directCosts += netVal;
  else if (cat === "outgoings" || cat === "outgoing") buckets.outgoings += netVal;
  else if (cat === "vat" || cat.includes("vat")) buckets.vat += netVal;
  else if (cat === "corp tax" || cat === "corporation tax" || cat.includes("corp")) buckets.corpTax += netVal;
  else if (cat === "transfer" || cat.includes("transfer")) buckets.transfer += netVal;
  else if (cat === "other" || cat.includes("other")) buckets.other += netVal;
}

export function computeLiveSignedCategoryActuals(bankTxns = []) {
  const buckets = {
    revenue: 0,
    salaries: 0,
    dividends: 0,
    contractors: 0,
    directCosts: 0,
    outgoings: 0,
    vat: 0,
    corpTax: 0,
    transfer: 0,
    nonOperatingIncome: 0,
    nonOperatingExpenses: 0,
    other: 0,
  };

  for (const tx of bankTxns || []) {
    if (!tx || tx.isNonCash) continue;
    if (Array.isArray(tx.splits) && tx.splits.length > 0) {
      for (const leg of tx.splits) {
        addSignedToActuals_(buckets, leg?.cash_category || leg?.cashCategory, Number(leg?.gross_amount ?? leg?.grossAmount) || 0);
      }
      continue;
    }
    const cat = getResolvedTxCategory(tx);
    const netVal = getTxSignedAmount(tx);
    addSignedToActuals_(buckets, cat, netVal);
  }

  return {
    revenue: round2(buckets.revenue),
    salaries: round2(buckets.salaries),
    dividends: round2(buckets.dividends),
    contractors: round2(buckets.contractors),
    directCosts: round2(buckets.directCosts),
    outgoings: round2(buckets.outgoings),
    vat: round2(buckets.vat),
    corpTax: round2(buckets.corpTax),
    transfer: round2(buckets.transfer),
    nonOperatingIncome: round2(buckets.nonOperatingIncome),
    nonOperatingExpenses: round2(buckets.nonOperatingExpenses),
    other: round2(buckets.other),
  };
}

export function getActualForMappedType(actuals, mappedItemType, combinedTransferActual = 0) {
  if (!actuals) return 0;
  switch (mappedItemType) {
    case "tax_transfer":
      return round2(combinedTransferActual);
    case "confirmed_cash":
      return round2(actuals.revenue);
    case "salaries":
      return round2(actuals.salaries);
    case "dividends":
      return round2(actuals.dividends);
    case "contractors":
      return round2(actuals.contractors);
    case "direct_costs":
      return round2(actuals.directCosts);
    case "other_expenses":
      return round2(actuals.outgoings);
    case "corporation_tax":
      return round2(actuals.corpTax);
    case "vat":
      return round2(actuals.vat);
    case "non_operating_income":
      return round2(actuals.nonOperatingIncome);
    case "non_operating_expenses":
      return round2(actuals.nonOperatingExpenses);
    case "other_cash_movements":
      return round2(actuals.other);
    default:
      return 0;
  }
}

export function formatReconCombinedNote(internalText, clientText) {
  const g = String(internalText || "").trim();
  const p = String(clientText || "").trim();
  if (p && g) return `[Note: ${p}]\n[Pulse internal]\n${g}`;
  if (p) return `[Note: ${p}]`;
  if (g) return `[Pulse internal]\n${g}`;
  return "";
}

export function parseReconNoteParts(rawNote = "") {
  const raw = String(rawNote || "").replace(/\r\n/g, "\n").trim();
  if (!raw) return { internalNote: "", clientNote: "" };
  const bulletLineRe = /^\s*•\s+.+:\s*(?:set to|[+-]?[£$€]|custom formula)/i;
  const markerRe = /(?:^|\n)\s*\[(?:pulse\s+internal|internal(?:\s+note)?)\s*:?\s*\]\s*/i;
  const markerMatch = markerRe.exec(raw);
  if (markerMatch) {
    let clientPart = raw.slice(0, markerMatch.index).trim();
    const fullWrap = /^\[Note:\s*([\s\S]*?)\]$/i.exec(clientPart);
    if (fullWrap) clientPart = String(fullWrap[1] || "").trim();
    const internalPart = raw.slice(markerMatch.index + markerMatch[0].length).trim();
    return { internalNote: internalPart, clientNote: clientPart };
  }
  if (/\[Note:\s*[\s\S]*?\]/i.test(raw)) {
    const clientParts = [];
    const noteRe = /\[Note:\s*([\s\S]*?)\]/gi;
    let m;
    while ((m = noteRe.exec(raw)) !== null) {
      const inner = String(m[1] || "").trim();
      if (inner) clientParts.push(inner);
    }
    const internalLines = raw
      .replace(/\[Note:\s*[\s\S]*?\]/gi, "")
      .split("\n")
      .map((l) => l.trim())
      .filter((l) => l && !bulletLineRe.test(l));
    return {
      internalNote: internalLines.join("\n"),
      clientNote: clientParts.join("; "),
    };
  }
  const cleanLines = raw
    .split("\n")
    .map((l) => l.trim())
    .filter((l) => l && !bulletLineRe.test(l));
  return { internalNote: cleanLines.join("\n"), clientNote: "" };
}

function rawCatMatchesMappedType_(rawCat, mappedItemType) {
  const cat = String(rawCat || "").trim().toLowerCase();
  switch (mappedItemType) {
    case "confirmed_cash":
      return cat === "revenue";
    case "salaries":
      return cat === "salaries" || cat === "salary" || cat === "paye" || cat === "pension" || cat === "payroll" || cat === "wages";
    case "dividends":
      return cat === "dividends" || cat === "dividend";
    case "contractors":
      return cat === "contractors" || cat === "contractor";
    case "direct_costs":
      return cat === "direct costs" || cat === "direct cost";
    case "other_expenses":
      return cat === "outgoings" || cat === "outgoing";
    case "corporation_tax":
      return cat === "corp tax" || cat === "corporation tax" || cat.includes("corp");
    case "vat":
      return cat === "vat" || cat.includes("vat");
    case "tax_transfer":
      return cat === "transfer" || cat === "vat" || cat === "corp tax" || cat.includes("corp") || cat.includes("vat") || cat.includes("transfer");
    case "non_operating_income":
      return cat.includes("non-operating income");
    case "non_operating_expenses":
      return cat.includes("non-operating expense");
    case "other_cash_movements":
      return cat === "other";
    default:
      return false;
  }
}

export function txMatchesMappedType(tx, mappedItemType) {
  if (!tx || tx.isNonCash) return false;
  if (Array.isArray(tx.splits) && tx.splits.length > 0) {
    return tx.splits.some((leg) =>
      rawCatMatchesMappedType_(leg?.cash_category || leg?.cashCategory, mappedItemType)
    );
  }
  return rawCatMatchesMappedType_(getResolvedTxCategory(tx), mappedItemType);
}

export function isReconPinActiveForCategory(adjCell, compEntry) {
  if (compEntry?.hasReconPin) return true;
  if (!adjCell) return false;
  return Boolean(adjCell.hasFormula && adjCell.reconMatchedTargetAmount !== null && adjCell.reconMatchedTargetAmount !== undefined);
}

export function buildNextMonthIsoDate(nextMonthKey, preferredDay = 15) {
  const m = /^(\d{4})-(0[1-9]|1[0-2])$/.exec(String(nextMonthKey || "").trim());
  if (!m) return "";
  const yr = Number(m[1]);
  const mo = Number(m[2]);
  const maxDay = new Date(Date.UTC(yr, mo, 0)).getUTCDate();
  const safeDay = Math.max(1, Math.min(maxDay, Number(preferredDay) || 15));
  return `${m[1]}-${m[2]}-${String(safeDay).padStart(2, "0")}`;
}

export function assignReconciledRowNums(txns = []) {
  let recRow = 3;
  return (txns || []).map((t) => {
    if (t && t.isReconciled !== false && !t.unreconRowNum && t.source !== "unreconciled_pasted") {
      return { ...t, rowNum: recRow++ };
    }
    return t;
  });
}

export function getUnassignedOutgoingsCount(cashTxns = [], nonCashItems = []) {
  const cashCount = (cashTxns || []).filter((t) => {
    if (!t || t.isReconciled !== false) return false;
    if (Array.isArray(t.splits) && t.splits.length > 0) {
      return t.splits.some(
        (leg) =>
          String(leg?.cash_category || leg?.cashCategory || "").trim() === "Outgoings" &&
          !String(leg?.pl_category || leg?.plCategory || "").trim()
      );
    }
    const cat = getResolvedTxCategory(t) || (parseReconMoney(t.outAmount) > 0 ? "Outgoings" : "Revenue");
    return cat === "Outgoings" && !String(t.plCategory || "").trim();
  }).length;
  const nonCashCount = (nonCashItems || []).filter(
    (u) => u && !String(u.plCategory || "").trim()
  ).length;
  return cashCount + nonCashCount;
}

export function buildGuidedCategoryRows({
  reconData,
  targetCol,
  nextCol,
  liveActuals,
  combinedTransferActual = 0,
  isTransfersMode = false,
  liveSettlementVariances = /** @type {any} */ ({}),
}) {
  if (!reconData?.rows || !targetCol) return [];
  const selectedCols = reconData.selectedCols || [];
  const tIdx = selectedCols.findIndex((c) => c.colIdx === targetCol.colIdx);
  const nIdx = nextCol ? selectedCols.findIndex((c) => c.colIdx === nextCol.colIdx) : -1;
  if (tIdx === -1) return [];

  const rows = reconData.rows;
  const composableMap = reconData.composableByPair || {};
  const carryoverMap = reconData.carryoverByPair || {};

  const numOf = (cell) => {
    if (!cell) return 0;
    if (cell.numVal !== undefined && cell.numVal !== null && Number.isFinite(Number(cell.numVal))) {
      return Number(cell.numVal);
    }
    return parseReconMoney(cell.v);
  };

  const baseRows = rows.filter((r) => r.mappedItemType && !r.isAdjustmentRow);
  const findAdjRow = (baseRow) => {
    const targetKey = getReconTargetAdjRowKey(baseRow);
    return targetKey ? rows.find((r) => getReconRowKey(r) === targetKey) || null : null;
  };

  const elements = [];
  let transferEmitted = false;

  for (const baseRow of baseRows) {
    const mt = baseRow.mappedItemType;
    if (isTransfersMode && (mt === "corporation_tax" || mt === "vat")) {
      if (transferEmitted) continue;
      transferEmitted = true;
      const corpBaseRow = baseRows.find((r) => r.mappedItemType === "corporation_tax") || null;
      const vatBaseRow = baseRows.find((r) => r.mappedItemType === "vat") || null;
      const corpAdjRow = corpBaseRow ? findAdjRow(corpBaseRow) : null;
      const vatAdjRow = vatBaseRow ? findAdjRow(vatBaseRow) : null;

      const corpBase = numOf(corpBaseRow?.cells?.[tIdx]);
      const corpAdj = numOf(corpAdjRow?.cells?.[tIdx]);
      const vatBase = numOf(vatBaseRow?.cells?.[tIdx]);
      const vatAdj = numOf(vatAdjRow?.cells?.[tIdx]);

      const modelled = round2(corpBase + corpAdj + vatBase + vatAdj);
      const baseOnly = round2(corpBase + corpAdj + vatBase);
      const bankActual = round2(combinedTransferActual);
      const variance = round2(bankActual - modelled);

      const compKey = "vat_adjustment";
      const compEntry = targetCol.monthKey ? composableMap[`${compKey}::${targetCol.monthKey}`] || null : null;
      const inboundCarry = targetCol.monthKey ? carryoverMap[`${compKey}::${targetCol.monthKey}`] || null : null;
      const outboundCarry = nextCol?.monthKey ? carryoverMap[`${compKey}::${nextCol.monthKey}`] || null : null;

      const isMatched = Math.abs(variance) < 0.05;
      const isPinned = isReconPinActiveForCategory(vatAdjRow?.cells?.[tIdx], compEntry);

      elements.push({
        id: "tax_transfer",
        title: "Tax transfers (corporation tax & VAT)",
        mappedItemType: "tax_transfer",
        composableKey: compKey,
        isCombinedTransfer: true,
        baseRow: vatBaseRow,
        adjRow: vatAdjRow,
        corpBaseRow,
        corpAdjRow,
        vatBaseRow,
        vatAdjRow,
        baseCell: vatBaseRow?.cells?.[tIdx] || null,
        adjCell: vatAdjRow?.cells?.[tIdx] || null,
        nextAdjCell: nIdx !== -1 ? vatAdjRow?.cells?.[nIdx] || null : null,
        baseVal: baseOnly,
        adjVal: vatAdj,
        modelled,
        bankActual,
        variance,
        isMatched,
        isPinned,
        status: isMatched ? (isPinned ? "reconciled" : "matched") : "variance",
        isZeroActivity:
          Math.abs(modelled) < 0.005 &&
          Math.abs(bankActual) < 0.005 &&
          !compEntry?.totalStackCount &&
          !inboundCarry,
        compEntry,
        inboundCarry,
        outboundCarry,
        settlementVariance: liveSettlementVariances?.tax_transfer || null,
      });
      continue;
    }

    const adjRow = findAdjRow(baseRow);
    const baseCell = baseRow.cells?.[tIdx] || null;
    const adjCell = adjRow?.cells?.[tIdx] || null;
    const nextAdjCell = nIdx !== -1 ? adjRow?.cells?.[nIdx] || null : null;

    const baseVal = round2(numOf(baseCell));
    const adjVal = round2(numOf(adjCell));
    const modelled = round2(baseVal + adjVal);
    const bankActual = getActualForMappedType(liveActuals, mt, combinedTransferActual);
    const variance = round2(bankActual - modelled);

    const compKey = RECON_TYPE_TO_COMPOSABLE_KEY[mt] || "";
    const compEntry = compKey && targetCol.monthKey ? composableMap[`${compKey}::${targetCol.monthKey}`] || null : null;
    const inboundCarry = compKey && targetCol.monthKey ? carryoverMap[`${compKey}::${targetCol.monthKey}`] || null : null;
    const outboundCarry = compKey && nextCol?.monthKey ? carryoverMap[`${compKey}::${nextCol.monthKey}`] || null : null;

    const isMatched = Math.abs(variance) < 0.05;
    const isPinned = isReconPinActiveForCategory(adjCell, compEntry);

    elements.push({
      id: getReconRowKey(baseRow) || mt,
      title: baseRow.label || mt,
      mappedItemType: mt,
      composableKey: compKey,
      isCombinedTransfer: false,
      baseRow,
      adjRow,
      baseCell,
      adjCell,
      nextAdjCell,
      baseVal,
      adjVal,
      modelled,
      bankActual,
      variance,
      isMatched,
      isPinned,
      status: isMatched ? (isPinned ? "reconciled" : "matched") : "variance",
      isZeroActivity:
        Math.abs(modelled) < 0.005 &&
        Math.abs(bankActual) < 0.005 &&
        !compEntry?.totalStackCount &&
        !inboundCarry,
      compEntry,
      inboundCarry,
      outboundCarry,
      settlementVariance: liveSettlementVariances?.[mt] || null,
    });
  }

  return elements;
}

export function normalizeLoadedUnreconItems(
  items = [],
  { nonCashAccounts = [], defaultAccount = /** @type {any} */ ("") } = {}
) {
  if (!Array.isArray(items)) return [];
  const defaultAccStr = String(defaultAccount?.name || defaultAccount || "").trim();
  return items.map((u, idx) => {
    if (!u || typeof u !== "object") return u;
    const itemIsNonCash = Boolean(
      u.isNonCash || isNonCashAccountName(u.accountName, nonCashAccounts)
    );
    const rawCat = String(u.category || "").trim();
    const existingPl = String(u.plCategory || "").trim();
    let category = rawCat;
    let cashflowCategory = String(u.cashflowCategory || "").trim();
    let plCategory = existingPl;

    if (itemIsNonCash) {
      const lowerRaw = rawCat.toLowerCase();
      plCategory =
        existingPl ||
        (rawCat && lowerRaw !== "outgoings" && lowerRaw !== "revenue" ? rawCat : "");
      cashflowCategory = "";
      category = plCategory || rawCat;
    } else if (isSplitTx(u)) {
      cashflowCategory = SPLIT_RECON_CATEGORY;
      category = SPLIT_RECON_CATEGORY;
      plCategory = "";
    } else {
      const canonicalNonOutgoing = VALID_RECON_CATEGORIES.find(
        (c) => c.toLowerCase() === rawCat.toLowerCase() && c.toLowerCase() !== "outgoings"
      );
      if (canonicalNonOutgoing) {
        cashflowCategory = canonicalNonOutgoing;
        category = canonicalNonOutgoing;
        plCategory = existingPl;
      } else if (rawCat) {
        const isOut = rawCat.toLowerCase() === "outgoings";
        cashflowCategory = "Outgoings";
        category = "Outgoings";
        plCategory = existingPl || (isOut ? "" : rawCat);
      } else {
        const inferred = getTxSignedAmount(u) > 0 ? "Revenue" : "Outgoings";
        cashflowCategory = cashflowCategory || inferred;
        category = cashflowCategory;
        plCategory = existingPl;
      }
    }

    return {
      ...u,
      id: u.id || (u.rowNum ? `unrec_${u.rowNum}` : `unrec_${idx}`),
      rowNum: Number(u.rowNum) >= 4 ? Number(u.rowNum) : idx + 4,
      accountName: String(u.accountName || "").trim() || (itemIsNonCash ? "" : defaultAccStr),
      isNonCash: itemIsNonCash,
      category,
      cashflowCategory,
      plCategory,
      vatApplies: u.vatApplies || "No",
      isReconciled: false,
    };
  });
}

export function serializeUnreconItemsForSave(items = []) {
  if (!Array.isArray(items)) return [];
  return items.map((u) => {
    if (!u || typeof u !== "object") return u;
    if (isSplitTx(u)) {
      return {
        ...u,
        category: SPLIT_RECON_CATEGORY,
      };
    }
    const isNonCash = Boolean(u.isNonCash);
    const cfCat = String(u.cashflowCategory || u.category || "").trim();
    const plCat = String(u.plCategory || "").trim();
    let backendCategory = cfCat;
    if (isNonCash) {
      backendCategory = plCat || String(u.category || "").trim();
    } else if (cfCat.toLowerCase() === "outgoings" && plCat) {
      backendCategory = plCat;
    }
    return {
      ...u,
      category: backendCategory,
    };
  });
}
