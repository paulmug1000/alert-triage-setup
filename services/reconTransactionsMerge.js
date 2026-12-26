/**
 * ============================================================================
 * RECON TRANSACTIONS MERGE UTILITY (services/reconTransactionsMerge.js)
 * ============================================================================
 * 
 * Clean, lightweight delta merge for bank transactions:
 * - When an unreconciled item gets reconciled in QuickBooks/Xero:
 *     1. Updates the item in the bank transactions list with any incoming API info
 *     2. Strictly keeps the EXISTING Column Q category from the bank transactions list
 *     3. Shades the reconciled item green (isNew: true)
 *     4. Removes the item from the unreconciled transactions list (CD4:CN)
 * - Keeps unreconciled items in the bank transactions list until they clear.
 */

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
  "Other"
];

const VALID_RECON_CAT_MAP = new Map(
  VALID_RECON_CATEGORIES.map((cat) => [cat.toLowerCase(), cat])
);

function isSplitCat_(rawCat) {
  return String(rawCat || "").trim().toLowerCase() === "[split]";
}

export function normalizeValidReconCategory(rawCat) {
  const s = String(rawCat || "").trim().toLowerCase();
  return VALID_RECON_CAT_MAP.get(s) || "";
}

const MONTH_NAMES_SHORT = [
  "Jan", "Feb", "Mar", "Apr", "May", "Jun",
  "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"
];

const MONTH_MAP = {
  jan: "01", january: "01",
  feb: "02", february: "02",
  mar: "03", march: "03",
  apr: "04", april: "04",
  may: "05",
  jun: "06", june: "06",
  jul: "07", july: "07",
  aug: "08", august: "08",
  sep: "09", sept: "09", september: "09",
  oct: "10", october: "10",
  nov: "11", november: "11",
  dec: "12", december: "12"
};

export function parseAmount(val) {
  if (val == null || val === "") return 0;
  if (typeof val === "number") return isNaN(val) ? 0 : val;
  const clean = String(val).replace(/[£$€,\s()]/g, "");
  const isParen = /^\(.*\)$/.test(String(val).trim());
  const num = parseFloat(clean);
  if (isNaN(num)) return 0;
  return isParen ? -num : num;
}

export function normalizeDateStr(d) {
  if (!d) return "";
  if (d instanceof Date && !isNaN(d.getTime())) {
    const year = d.getFullYear();
    const month = String(d.getMonth() + 1).padStart(2, "0");
    const day = String(d.getDate()).padStart(2, "0");
    return `${year}-${month}-${day}`;
  }
  const s = String(d).trim();
  if (!s) return "";

  // 0. Excel serial number: e.g. 46316
  const num = Number(s);
  if (!isNaN(num) && num >= 35000 && num <= 60000) {
    const utcDays = num - 25569;
    const date = new Date(utcDays * 86400 * 1000);
    const year = date.getUTCFullYear();
    const month = String(date.getUTCMonth() + 1).padStart(2, "0");
    const day = String(date.getUTCDate()).padStart(2, "0");
    return `${year}-${month}-${day}`;
  }

  // 1. ISO format: YYYY-MM-DD or YYYY-MM-DDTHH:mm:ss
  const mIso = s.match(/^(\d{4})[\/\-](\d{1,2})[\/\-](\d{1,2})/);
  if (mIso) {
    const year = mIso[1];
    const month = mIso[2].padStart(2, "0");
    const day = mIso[3].padStart(2, "0");
    return `${year}-${month}-${day}`;
  }

  // 2. Textual DD-MMM-YY(YY) or DD MMM YY(YY): e.g. "1-Oct-26", "01 Oct 2026", "1st Oct 2026"
  const mAlpha = s.match(/^(\d{1,2})(?:st|nd|rd|th)?[\s\-/.]([a-zA-Z]{3,9})[\s\-/.](?:'?)(\d{2,4})$/);
  if (mAlpha) {
    const day = mAlpha[1].padStart(2, "0");
    const monKey = mAlpha[2].toLowerCase();
    const month = MONTH_MAP[monKey] || (MONTH_NAMES_SHORT.findIndex(mn => monKey.startsWith(mn.toLowerCase())) !== -1
      ? String(MONTH_NAMES_SHORT.findIndex(mn => monKey.startsWith(mn.toLowerCase())) + 1).padStart(2, "0")
      : null);
    let year = mAlpha[3];
    if (year.length === 2) year = `20${year}`;
    if (month) {
      return `${year}-${month}-${day}`;
    }
  }

  // 3. Textual MMM DD, YYYY or MMM DD YYYY
  const mAlphaFirst = s.match(/^([a-zA-Z]{3,9})[\s\-/.](?:'?)(\d{1,2})(?:st|nd|rd|th)?,?[\s\-/.](?:'?)(\d{2,4})$/);
  if (mAlphaFirst) {
    const monKey = mAlphaFirst[1].toLowerCase();
    const month = MONTH_MAP[monKey];
    const day = mAlphaFirst[2].padStart(2, "0");
    let year = mAlphaFirst[3];
    if (year.length === 2) year = `20${year}`;
    if (month) {
      return `${year}-${month}-${day}`;
    }
  }

  // 4. Numeric UK format: DD/MM/YYYY or DD-MM-YYYY or DD.MM.YYYY
  const mDigits = s.match(/^(\d{1,2})[\/\-\.](\d{1,2})[\/\-\.](\d{2,4})$/);
  if (mDigits) {
    const day = mDigits[1].padStart(2, "0");
    const month = mDigits[2].padStart(2, "0");
    let year = mDigits[3];
    if (year.length === 2) year = `20${year}`;
    return `${year}-${month}-${day}`;
  }

  // 5. Native Date parse fallback
  const parsed = new Date(s);
  if (!isNaN(parsed.getTime())) {
    const year = parsed.getFullYear();
    if (year >= 2000 && year <= 2099) {
      const month = String(parsed.getMonth() + 1).padStart(2, "0");
      const day = String(parsed.getDate()).padStart(2, "0");
      return `${year}-${month}-${day}`;
    }
  }

  return s.slice(0, 10);
}

export const PAYMENT_PROCESSOR_KEYWORDS = [
  "gocardless",
  "stripe",
  "paypal",
  "sumup",
  "worldpay",
  "izettle",
  "zettle",
  "amex",
  "american express",
  "bacs",
  "direct debit",
  "dd",
  "standing order",
  "so",
  "transferwise",
  "wise"
];

const WORD_BOUNDARY_PROCESSOR_KEYWORDS = new Set(["dd", "so", "bacs", "wise", "amex"]);

export function isPaymentProcessorText(str) {
  if (!str) return false;
  const rawLower = String(str).toLowerCase();
  const s = rawLower.replace(/[^a-z0-9]/g, "");
  return PAYMENT_PROCESSOR_KEYWORDS.some(kw => {
    if (WORD_BOUNDARY_PROCESSOR_KEYWORDS.has(kw)) {
      return new RegExp(`(?:^|[^a-z0-9])${kw}(?:[^a-z0-9]|$)`, "i").test(rawLower);
    }
    const cleanKw = kw.replace(/[^a-z0-9]/g, "");
    return s.includes(cleanKw);
  });
}

export function isUnreconCompatibleWithTx_(un, tx, isNonCashPass = null) {
  const txIsNonCash = isNonCashPass !== null ? Boolean(isNonCashPass) : Boolean(tx?.isNonCash);
  if (typeof un?.isNonCash === "boolean" && txIsNonCash !== un.isNonCash) {
    return false;
  }
  if (un?.isNonCash === true && !txIsNonCash) {
    return false;
  }
  if (txIsNonCash && un?.isNonCash === false && String(un?.accountName || "").trim()) {
    const txAcc = String(tx?.accountName || "").trim().toLowerCase();
    const unAcc = String(un.accountName || "").trim().toLowerCase();
    if (!txAcc || txAcc !== unAcc) {
      return false;
    }
  }
  return true;
}

export function matchAndRemoveFromUnreconPool(tx, unreconPool, options = {}) {
  const minScoreThreshold = options.minScore ?? 40;
  const isNonCashPass = options.isNonCashPass ?? null;
  const requireTextOrProcessor = Boolean(options.requireTextOrProcessor);
  const maxDateDiffDays = options.maxDateDiffDays ?? null;
  const allowSplitMatch = options.allowSplitMatch !== false;
  const o = parseAmount(tx.outAmount || tx.outAmt);
  const i = parseAmount(tx.inAmount || tx.inAmt);
  const txTotal = o > 0 ? o : i;
  const isCredit = i > 0;
  const txDate = normalizeDateStr(tx.date);
  const cleanStr = (s) => String(s || "").toLowerCase().replace(/[^a-z0-9]/g, "");
  const txRawTxt = `${tx.payee || ""} ${tx.particulars || ""} ${tx.reference || ""}`;
  const txTxt = cleanStr(txRawTxt);
  const txIsProcessor = isPaymentProcessorText(txRawTxt);

  let bestIdx = -1;
  let bestScore = 0;

  unreconPool.forEach((un, unIdx) => {
    if (!isUnreconCompatibleWithTx_(un, tx, isNonCashPass)) return;
    const unO = parseAmount(un.outAmount || un.outAmt || un.amount);
    const unI = parseAmount(un.inAmount || un.inAmt);
    const unTotal = unO > 0 ? unO : unI;
    const unCredit = unI > 0;

    if (isCredit !== unCredit) return;
    if (Math.abs(txTotal - unTotal) > 0.01) return;

    let score = 15;
    const unDate = normalizeDateStr(un.date);
    let dateMatched = false;

    if (txDate && unDate) {
      const diffDays = txDate === unDate
        ? 0
        : Math.abs(new Date(txDate).getTime() - new Date(unDate).getTime()) / (1000 * 60 * 60 * 24);
      if (maxDateDiffDays !== null && diffDays > maxDateDiffDays) {
        return;
      }
      if (txDate === unDate) {
        score += 35;
        dateMatched = true;
      } else if (diffDays <= 3) {
        score += 25;
        dateMatched = true;
      } else if (diffDays <= 5) {
        score += 15;
        dateMatched = true;
      } else if (txDate.slice(0, 7) === unDate.slice(0, 7)) {
        score += 10;
      }
    }

    const unRawTxt = `${un.payee || ""} ${un.particulars || ""} ${un.reference || ""}`;
    const unTxt = cleanStr(unRawTxt);
    const unIsProcessor = isPaymentProcessorText(unRawTxt);
    const isProcessorPair = txIsProcessor || unIsProcessor;
    const hasTextMatch = Boolean(txTxt && unTxt && (txTxt.includes(unTxt) || unTxt.includes(txTxt)));
    const hasProcessorDateMatch = Boolean(!hasTextMatch && isProcessorPair && dateMatched);

    if (hasTextMatch) {
      score += 30;
    } else if (hasProcessorDateMatch) {
      // Payment processor alias bonus: When one side is a payment processor (GoCardless/Stripe/etc)
      // and the other is the merchant/vendor name, an amount + date match represents a high-confidence match
      score += 25;
    }

    if (requireTextOrProcessor && !hasTextMatch && !hasProcessorDateMatch) {
      return;
    }

    if (score > bestScore && score >= minScoreThreshold) {
      bestScore = score;
      bestIdx = unIdx;
    }
  });

  if (bestIdx !== -1) {
    const matched = unreconPool[bestIdx];
    unreconPool.splice(bestIdx, 1);
    return matched;
  }

  // Pass 2: Multi-item split match: check if txTotal matches the sum of 2 items in unreconPool
  if (allowSplitMatch && unreconPool.length >= 2 && txTotal > 0) {
    for (let a = 0; a < unreconPool.length; a++) {
      const unA = unreconPool[a];
      if (!isUnreconCompatibleWithTx_(unA, tx, isNonCashPass)) continue;
      const unOA = parseAmount(unA.outAmount || unA.outAmt || unA.amount);
      const unIA = parseAmount(unA.inAmount || unA.inAmt);
      const totalA = unOA > 0 ? unOA : unIA;
      const creditA = unIA > 0;
      if (creditA !== isCredit) continue;

      for (let b = a + 1; b < unreconPool.length; b++) {
        const unB = unreconPool[b];
        if (!isUnreconCompatibleWithTx_(unB, tx, isNonCashPass)) continue;
        const unOB = parseAmount(unB.outAmount || unB.outAmt || unB.amount);
        const unIB = parseAmount(unB.inAmount || unB.inAmt);
        const totalB = unOB > 0 ? unOB : unIB;
        const creditB = unIB > 0;
        if (creditB !== isCredit) continue;

        if (Math.abs(txTotal - (totalA + totalB)) <= 0.02) {
          const dateA = normalizeDateStr(unA.date);
          const dateB = normalizeDateStr(unB.date);
          const isDateClose = (d) => {
            if (!txDate || !d) return true;
            const diffDays = Math.abs(new Date(txDate).getTime() - new Date(d).getTime()) / (1000 * 60 * 60 * 24);
            return diffDays <= 7;
          };
          if (isDateClose(dateA) || isDateClose(dateB)) {
            // Matched 2-to-1 split! Remove both (higher index first)
            const matchedItems = [unreconPool[b], unreconPool[a]];
            unreconPool.splice(b, 1);
            unreconPool.splice(a, 1);
            return matchedItems[0];
          }
        }
      }
    }
  }

  return null;
}

const SPLIT_NOISE_TOKENS = new Set([
  "ltd", "limited", "inc", "plc", "llc", "llp", "gmbh", "co", "uk",
  "the", "and", "for", "trading", "faster", "payments", "payment", "out",
  "master", "card", "mastercard", "visa", "direct", "debit", "bacs",
  "bank", "transfer", "standing", "order", "from", "with"
]);

function extractReverseSplitTokens_(un) {
  const rawPayeeTokens = `${un.payee || ""} ${un.particulars || ""}`
    .toLowerCase()
    .replace(/[^a-z0-9\s]/g, " ")
    .split(/\s+/)
    .filter(t => t.length >= 4 && !SPLIT_NOISE_TOKENS.has(t) && !/^\d+$/.test(t));

  const payeeTokenSet = new Set();
  for (const t of rawPayeeTokens) {
    payeeTokenSet.add(t);
    if (t.length >= 5 && t.endsWith("s") && !/(ss|us|is|ies)$/.test(t)) {
      const stem = t.slice(0, -1);
      if (stem.length >= 4 && !SPLIT_NOISE_TOKENS.has(stem)) {
        payeeTokenSet.add(stem);
      }
    }
  }

  const rawRefParts = `${un.particulars || ""} ${un.reference || ""}`
    .toLowerCase()
    .replace(/[^a-z0-9\s]/g, " ")
    .split(/\s+/);

  const refTokens = new Set(
    rawRefParts.filter(t => t.length >= 3 && !SPLIT_NOISE_TOKENS.has(t))
  );

  const numericRefTokens = new Set(
    rawRefParts
      .filter(t => /^\d{2,}$/.test(t) && !/^20[2-3]\d$/.test(t))
      .map(t => t.replace(/^0+/, ""))
      .filter(t => t.length >= 2)
  );

  return { payeeTokens: [...payeeTokenSet], refTokens, numericRefTokens };
}

function findBestReverseSplitSubset_(eligible, unTotal, unDate) {
  const unDateMs = unDate ? new Date(unDate).getTime() : 0;
  const maxK = Math.min(5, eligible.length);

  for (let k = 2; k <= maxK; k++) {
    let bestCombo = null;
    let bestDateCost = Infinity;
    let bestTextScore = -1;

    const chosen = [];
    const search = (startIdx, sum, dateCost, textScore, minDateMs, maxDateMs, allHaveIdentity) => {
      if (chosen.length === k) {
        if (Math.abs(sum - unTotal) > 0.02) return;
        if (!allHaveIdentity && minDateMs !== Infinity && maxDateMs !== -Infinity) {
          const spreadDays = (maxDateMs - minDateMs) / (1000 * 60 * 60 * 24);
          if (spreadDays > 2) return;
        }
        if (
          dateCost < bestDateCost - 0.001 ||
          (Math.abs(dateCost - bestDateCost) <= 0.001 && textScore > bestTextScore)
        ) {
          bestDateCost = dateCost;
          bestTextScore = textScore;
          bestCombo = [...chosen];
        }
        return;
      }

      const remainingNeeded = k - chosen.length;
      if (sum > unTotal + 0.02) return;

      for (let i = startIdx; i <= eligible.length - remainingNeeded; i++) {
        const cand = eligible[i];
        const nextMinMs = cand.dateMs ? Math.min(minDateMs, cand.dateMs) : minDateMs;
        const nextMaxMs = cand.dateMs ? Math.max(maxDateMs, cand.dateMs) : maxDateMs;
        const candDateCost = unDateMs && cand.dateMs ? cand.diffDays : 0;
        chosen.push(cand);
        search(
          i + 1,
          sum + cand.txTotal,
          dateCost + candDateCost,
          textScore + cand.textScore,
          nextMinMs,
          nextMaxMs,
          allHaveIdentity && cand.hasIdentityMatch
        );
        chosen.pop();
      }
    };

    search(0, 0, 0, 0, Infinity, -Infinity, true);
    if (bestCombo) return bestCombo;
  }

  return null;
}

/**
 * Matches a single lump-sum unreconciled statement item against 2..5 smaller
 * reconciled transactions (e.g. a batch payment split across multiple bills/invoices),
 * removing matched items from unreconPool and returning the matched candidate indices.
 */
export function matchReverseSplitTransactionsToUnreconPool(candidateTxns = [], unreconPool = [], options = {}) {
  if (!Array.isArray(candidateTxns) || candidateTxns.length < 2 || !Array.isArray(unreconPool) || unreconPool.length === 0) {
    return [];
  }

  const claimed = new Set(options.excludedIndices || []);
  const isNonCashPass = options.isNonCashPass ?? null;
  const cleanStr = (s) => String(s || "").toLowerCase().replace(/[^a-z0-9]/g, "");
  const matches = [];

  let uIdx = 0;
  while (uIdx < unreconPool.length) {
    const un = unreconPool[uIdx];
    const unOut = parseAmount(un.outAmount || un.outAmt || un.amount);
    const unIn = parseAmount(un.inAmount || un.inAmt);
    const unTotal = unOut > 0 ? unOut : unIn;
    const unIsCredit = unIn > 0;

    if (unTotal <= 0) {
      uIdx++;
      continue;
    }

    const unDate = normalizeDateStr(un.date);
    const unPayeeClean = cleanStr(un.payee || "");
    const unRawTxt = `${un.payee || ""} ${un.particulars || ""} ${un.reference || ""}`;
    const unIsProcessor = isPaymentProcessorText(unRawTxt);
    const { payeeTokens, refTokens, numericRefTokens } = extractReverseSplitTokens_(un);

    const eligible = [];
    for (let txIdx = 0; txIdx < candidateTxns.length; txIdx++) {
      if (claimed.has(txIdx)) continue;
      const tx = candidateTxns[txIdx];
      if (!isUnreconCompatibleWithTx_(un, tx, isNonCashPass)) continue;
      const txOut = parseAmount(tx.outAmount || tx.outAmt);
      const txIn = parseAmount(tx.inAmount || tx.inAmt);
      const txTotal = txOut > 0 ? txOut : txIn;
      const txIsCredit = txIn > 0;

      if (txIsCredit !== unIsCredit) continue;
      if (txTotal <= 0 || txTotal >= unTotal - 0.005) continue;

      const txDate = normalizeDateStr(tx.date);
      const txDateMs = txDate ? new Date(txDate).getTime() : 0;
      const diffDays = (txDate && unDate)
        ? Math.abs(txDateMs - new Date(unDate).getTime()) / (1000 * 60 * 60 * 24)
        : 0;

      const txPayeeClean = cleanStr(tx.payee || "");
      const txRawTxt = `${tx.payee || ""} ${tx.particulars || ""} ${tx.reference || ""}`;
      const txClean = cleanStr(txRawTxt);
      const hasDirectPayeeMatch = Boolean(
        txPayeeClean.length >= 4 &&
        unPayeeClean.length >= 4 &&
        (txPayeeClean.includes(unPayeeClean) || unPayeeClean.includes(txPayeeClean))
      );
      const hasTokenMatch = payeeTokens.some(tok => txClean.includes(tok));

      const txRefRaw = String(tx.reference || tx.invoiceNumber || "").trim().toLowerCase();
      const txRefSplit = txRefRaw ? txRefRaw.split(/[^a-z0-9]+/) : [];
      const txRefParts = txRefRaw
        ? [cleanStr(txRefRaw), ...txRefSplit.filter(t => t.length >= 3)]
        : [];
      const hasRefMatch = txRefParts.some(part => part && refTokens.has(part));

      const txNumericParts = txRefSplit
        .filter(t => /^\d{2,}$/.test(t) && !/^20[2-3]\d$/.test(t))
        .map(t => t.replace(/^0+/, ""))
        .filter(t => t.length >= 2);
      const hasNumericRefMatch = txNumericParts.some(part => numericRefTokens.has(part));

      const hasStrongIdentityMatch = hasDirectPayeeMatch || hasTokenMatch || hasRefMatch;
      const hasIdentityMatch = hasStrongIdentityMatch || hasNumericRefMatch;
      const isProcessorPair = unIsProcessor || isPaymentProcessorText(txRawTxt);

      if (txDate && unDate) {
        if (hasStrongIdentityMatch) {
          if (diffDays > 5) continue;
        } else if (hasNumericRefMatch) {
          const maxNumDays = isProcessorPair ? 3 : 2;
          if (diffDays > maxNumDays) continue;
        } else if (isProcessorPair) {
          if (diffDays > 3) continue;
        } else {
          continue;
        }
      } else if (!hasIdentityMatch && !isProcessorPair) {
        continue;
      }

      const textScore = (hasDirectPayeeMatch ? 30 : 0) + (hasRefMatch ? 25 : 0) + (hasNumericRefMatch ? 20 : 0) + (hasTokenMatch ? 15 : 0) + (isProcessorPair ? 5 : 0);
      eligible.push({
        txIdx,
        tx,
        txTotal,
        dateMs: txDateMs,
        diffDays,
        hasIdentityMatch,
        textScore,
        sortScore: textScore - diffDays
      });
    }

    if (eligible.length < 2) {
      uIdx++;
      continue;
    }

    eligible.sort((a, b) => (a.diffDays - b.diffDays) || (b.textScore - a.textScore));
    const capped = eligible.slice(0, 25);

    const bestCombo = findBestReverseSplitSubset_(capped, unTotal, unDate);
    if (bestCombo) {
      unreconPool.splice(uIdx, 1);
      const matchedIndices = bestCombo.map(c => c.txIdx);
      matchedIndices.forEach(idx => claimed.add(idx));
      matches.push({
        unreconItem: un,
        matchedIndices,
        matchedTxns: bestCombo.map(c => c.tx)
      });
      continue;
    }

    uIdx++;
  }

  return matches;
}

export function performTransactionsUpdate({
  currentBankTxns = [],
  currentUnreconItems = [],
  incomingApiTxns = [],
  incomingNonCashTxns = [],
  defaultAccount = ""
}) {
  let updatedCount = 0;
  let deletedCount = 0;
  let newAddedCount = 0;
  let matchedFromUnreconCount = 0;
  let matchedNonCashCount = 0;

  let unreconPool = [...currentUnreconItems];
  const matchedIncomingIndices = new Set();
  const matchedExistingIndices = new Set();
  const apiToExistingMap = new Map();
  const nextBankTxns = [];
  const fallbackAddedTxns = [];
  const alreadyUnreconMatchedBankIndices = new Set();
  const newlyAddedBankIndices = new Set();
  const alreadyUnreconMatchedNonCashIndices = new Set();

  const getAmt = (t) => {
    const o = parseAmount(t.outAmount || t.outAmt);
    const i = parseAmount(t.inAmount || t.inAmt);
    return { outVal: o, inVal: i, total: o > 0 ? o : i, isCredit: i > 0 };
  };

  const cleanStr = (s) => String(s || "").toLowerCase().replace(/[^a-z0-9]/g, "");

  // Pass 1: Match by sourceId
  incomingApiTxns.forEach((apiTx, apiIdx) => {
    if (!apiTx.sourceId) return;
    const existIdx = currentBankTxns.findIndex((ex, idx) => !matchedExistingIndices.has(idx) && ex.sourceId === apiTx.sourceId);
    if (existIdx !== -1) {
      matchedIncomingIndices.add(apiIdx);
      matchedExistingIndices.add(existIdx);
      apiToExistingMap.set(apiIdx, existIdx);
    }
  });

  // Pass 2: Match by signature (exact amount + direction + date + payee/ref)
  incomingApiTxns.forEach((apiTx, apiIdx) => {
    if (matchedIncomingIndices.has(apiIdx)) return;
    const apiA = getAmt(apiTx);

    let bestIdx = -1;
    let bestScore = 0;

    currentBankTxns.forEach((ex, exIdx) => {
      if (matchedExistingIndices.has(exIdx)) return;
      const exA = getAmt(ex);

      if (apiA.isCredit !== exA.isCredit) return;
      if (Math.abs(apiA.total - exA.total) > 0.01) return;

      let score = 10;
      const apiDate = normalizeDateStr(apiTx.date);
      const exDate = normalizeDateStr(ex.date);
      let dateMatched = false;

      if (apiDate && exDate) {
        if (apiDate === exDate) {
          score += 20;
          dateMatched = true;
        } else {
          const diffMs = Math.abs(new Date(apiDate).getTime() - new Date(exDate).getTime());
          const diffDays = diffMs / (1000 * 60 * 60 * 24);
          if (diffDays <= 3) {
            score += 15;
            dateMatched = true;
          } else if (diffDays <= 5) {
            score += 10;
            dateMatched = true;
          }
        }
      }

      const apiRawTxt = `${apiTx.payee || ""} ${apiTx.particulars || ""} ${apiTx.reference || ""}`;
      const exRawTxt = `${ex.payee || ""} ${ex.particulars || ""} ${ex.reference || ""}`;
      const apiTxt = cleanStr(apiRawTxt);
      const exTxt = cleanStr(exRawTxt);
      const isProcessor = isPaymentProcessorText(apiRawTxt) || isPaymentProcessorText(exRawTxt);
      const apiPayeeClean = cleanStr(apiTx.payee || "");
      const exPayeeClean = cleanStr(ex.payee || "");
      const hasPayeeMatch = Boolean(
        apiPayeeClean && exPayeeClean &&
        (apiPayeeClean === exPayeeClean || apiPayeeClean.includes(exPayeeClean) || exPayeeClean.includes(apiPayeeClean))
      );

      if ((apiTxt && exTxt && (apiTxt.includes(exTxt) || exTxt.includes(apiTxt))) || hasPayeeMatch) {
        score += 30;
      } else if (isProcessor && dateMatched) {
        // Payment processor alias bonus: When one side is a payment processor (GoCardless/Stripe/etc)
        // and the other is the merchant/vendor name, an amount + date match represents a high-confidence match
        score += 20;
      }

      if (score > bestScore && score >= 20) {
        bestScore = score;
        bestIdx = exIdx;
      }
    });

    if (bestIdx !== -1) {
      matchedIncomingIndices.add(apiIdx);
      matchedExistingIndices.add(bestIdx);
      apiToExistingMap.set(apiIdx, bestIdx);
    }
  });

  // Pass 2b: Match by reference / particulars / payee when amount has changed (e.g. multi-currency conversion update)
  incomingApiTxns.forEach((apiTx, apiIdx) => {
    if (matchedIncomingIndices.has(apiIdx)) return;
    const apiA = getAmt(apiTx);
    const apiRef = cleanStr(apiTx.reference || apiTx.invoiceNumber || "");
    const apiParticulars = cleanStr(apiTx.particulars || "");
    const apiPayee = cleanStr(apiTx.payee || "");
    const apiDate = normalizeDateStr(apiTx.date);

    let bestIdx = -1;
    let bestScore = 0;

    currentBankTxns.forEach((ex, exIdx) => {
      if (matchedExistingIndices.has(exIdx)) return;
      const exA = getAmt(ex);

      // Must be same direction (both inflow or both outflow)
      if (apiA.isCredit !== exA.isCredit) return;

      const exRef = cleanStr(ex.reference || "");
      const exParticulars = cleanStr(ex.particulars || "");
      const exPayee = cleanStr(ex.payee || "");
      const exDate = normalizeDateStr(ex.date);

      let score = 0;

      // 1. Reference match (e.g. invoice RV-1206)
      if (apiRef && exRef && (apiRef === exRef || apiRef.includes(exRef) || exRef.includes(apiRef))) {
        score += 40;
      }

      // 2. Particulars match (e.g. "Invoice RV-1206 payment")
      if (apiParticulars && exParticulars && (apiParticulars === exParticulars || apiParticulars.includes(exParticulars) || exParticulars.includes(apiParticulars))) {
        score += 35;
      }

      // 3. Payee match
      if (apiPayee && exPayee && (apiPayee === exPayee || apiPayee.includes(exPayee) || exPayee.includes(apiPayee))) {
        score += 25;
      }

      // 4. Date match
      if (apiDate && exDate) {
        if (apiDate === exDate) {
          score += 25;
        } else {
          const diffMs = Math.abs(new Date(apiDate).getTime() - new Date(exDate).getTime());
          const diffDays = diffMs / (1000 * 60 * 60 * 24);
          if (diffDays <= 3) {
            score += 15;
          } else if (diffDays <= 7) {
            score += 10;
          }
        }
      }

      // High confidence threshold for amount-mismatched updates (must have matching ref or particulars + close date/payee)
      if (score > bestScore && score >= 55) {
        bestScore = score;
        bestIdx = exIdx;
      }
    });

    if (bestIdx !== -1) {
      matchedIncomingIndices.add(apiIdx);
      matchedExistingIndices.add(bestIdx);
      apiToExistingMap.set(apiIdx, bestIdx);
    }
  });

  const apiResultsByIdx = new Array(incomingApiTxns.length);
  const unreconMatchedApiIndices = new Set();
  const newlyAddedApiIndices = new Set();

  // Step 1: Process matched pairs (Update fields, STRICTLY keep existing Column Q category)
  matchedIncomingIndices.forEach(apiIdx => {
    const apiTx = incomingApiTxns[apiIdx];
    let matchedExIdx = apiToExistingMap.has(apiIdx) ? apiToExistingMap.get(apiIdx) : -1;
    if (matchedExIdx === -1) {
      matchedExIdx = currentBankTxns.findIndex((ex, idx) => matchedExistingIndices.has(idx) && ex.sourceId === apiTx.sourceId);
    }
    if (matchedExIdx === -1) {
      matchedExIdx = currentBankTxns.findIndex((ex, idx) => {
        if (!matchedExistingIndices.has(idx)) return false;
        const apiA = getAmt(apiTx);
        const exA = getAmt(ex);
        return apiA.isCredit === exA.isCredit && Math.abs(apiA.total - exA.total) < 0.01;
      });
    }

    const exTx = matchedExIdx !== -1 ? currentBankTxns[matchedExIdx] : null;

    // Check if this matched transaction was an unreconciled item
    const exWasUnreconciled = Boolean(exTx && (exTx.isReconciled === false || exTx.source === "unreconciled_pasted"));
    const matchedUn = exWasUnreconciled
      ? matchAndRemoveFromUnreconPool(apiTx, unreconPool, { minScore: 40, isNonCashPass: false })
      : matchAndRemoveFromUnreconPool(apiTx, unreconPool, {
          minScore: 70,
          isNonCashPass: false,
          maxDateDiffDays: 0,
          requireTextOrProcessor: true,
          allowSplitMatch: false,
        });
    const wasUnreconciled = Boolean(matchedUn || (exTx && exTx.isReconciled === false));

    if (wasUnreconciled) {
      matchedFromUnreconCount++;
    }

    // Keep existing Column Q category already sitting against the transaction in Column Q
    // Preserve "[Split]" allocations when the transaction amount has not changed.
    const isCredit = parseAmount(apiTx.inAmount || apiTx.inAmt) > 0;
    const defaultCat = isCredit ? "Revenue" : "Outgoings";
    const exOutNum = parseAmount(exTx?.outAmount);
    const apiOutNum = parseAmount(apiTx.outAmount);
    const exInNum = parseAmount(exTx?.inAmount);
    const apiInNum = parseAmount(apiTx.inAmount);
    const amountsUnchanged = Math.abs((exInNum - exOutNum) - (apiInNum - apiOutNum)) <= 0.01;
    const exIsSplit = isSplitCat_(exTx?.category) && amountsUnchanged;
    const apiIsSplit = isSplitCat_(apiTx.category) && Array.isArray(apiTx.splits) && apiTx.splits.length >= 2;
    const existingValidCat = normalizeValidReconCategory(exTx?.category || exTx?.suggestedCategory);
    const apiValidCat = normalizeValidReconCategory(apiTx.category || apiTx.suggestedCategory);
    const assignedCategory = exIsSplit
      ? "[Split]"
      : existingValidCat || (apiIsSplit ? "[Split]" : apiValidCat || defaultCat);
    const preservedSplits = exIsSplit
      ? (Array.isArray(exTx?.splits) ? exTx.splits : undefined)
      : (assignedCategory === "[Split]" && apiIsSplit ? apiTx.splits : undefined);

    if (exTx) {
      const exOut = parseAmount(exTx.outAmount);
      const apiOut = parseAmount(apiTx.outAmount);
      const exIn = parseAmount(exTx.inAmount);
      const apiIn = parseAmount(apiTx.inAmount);
      const exPayee = String(exTx.payee || "").trim();
      const apiPayee = String(apiTx.payee || "").trim();
      const exParticulars = String(exTx.particulars || "").trim();
      const apiParticulars = String(apiTx.particulars || "").trim();
      const exDateNorm = normalizeDateStr(exTx.date);
      const apiDateNorm = normalizeDateStr(apiTx.date);
      if (
        Math.abs(exOut - apiOut) > 0.005 ||
        Math.abs(exIn - apiIn) > 0.005 ||
        exPayee !== apiPayee ||
        exParticulars !== apiParticulars ||
        exDateNorm !== apiDateNorm
      ) {
        updatedCount++;
      }
    }

    const effectiveIsNew = Boolean(wasUnreconciled || exTx?.isNew);
    if (wasUnreconciled) {
      unreconMatchedApiIndices.add(apiIdx);
    }

    apiResultsByIdx[apiIdx] = {
      ...(exTx || {}),
      ...apiTx,
      id: exTx?.id || apiTx.id,
      rowNum: exTx?.rowNum || apiTx.rowNum,
      category: assignedCategory,
      suggestedCategory: assignedCategory,
      splits: preservedSplits || undefined,
      accountName: apiTx.accountName || exTx?.accountName || defaultAccount,
      isReconciled: true,
      isNew: effectiveIsNew, // Shaded green if newly reconciled or unreviewed
      source: apiTx.source || "quickbooks"
    };
  });

  // Step 2: Unmatched incoming API transactions
  // Reconciled transactions from the accounting platform (Xero / QuickBooks) are valid bank transactions
  incomingApiTxns.forEach((apiTx, apiIdx) => {
    if (matchedIncomingIndices.has(apiIdx)) return;

    // Check if this incoming transaction matches an unreconciled statement item (minScore: 40)
    const matchedUn = matchAndRemoveFromUnreconPool(apiTx, unreconPool, { minScore: 40, isNonCashPass: false });
    if (matchedUn) {
      matchedFromUnreconCount++;
    }

    newAddedCount++;

    const isCredit = parseAmount(apiTx.inAmount || apiTx.inAmt) > 0;
    const defaultCat = isCredit ? "Revenue" : "Outgoings";
    // Only inherit matchedUn.category if it is an approved cashflow category or "[Split]"
    const unreconIsSplit = Boolean(matchedUn && isSplitCat_(matchedUn.category) && Array.isArray(matchedUn.splits) && matchedUn.splits.length >= 2);
    const apiIsSplit = Boolean(isSplitCat_(apiTx.category) && Array.isArray(apiTx.splits) && apiTx.splits.length >= 2);
    const unreconValidCat = normalizeValidReconCategory(matchedUn?.category);
    const apiValidCat = normalizeValidReconCategory(apiTx.category || apiTx.suggestedCategory);
    const assignedCategory = unreconIsSplit
      ? "[Split]"
      : (unreconValidCat && unreconValidCat !== "Outgoings")
        ? unreconValidCat
        : (apiIsSplit ? "[Split]" : apiValidCat || defaultCat);
    const preservedSplits = unreconIsSplit
      ? matchedUn.splits
      : (assignedCategory === "[Split]" && apiIsSplit ? apiTx.splits : undefined);

    const newTx = {
      ...apiTx,
      category: assignedCategory,
      suggestedCategory: assignedCategory,
      splits: preservedSplits || undefined,
      accountName: apiTx.accountName || defaultAccount,
      isReconciled: true,
      isNew: Boolean(matchedUn), // Shaded green if it was recovered from unreconciled list
      source: apiTx.source || "quickbooks"
    };

    newlyAddedApiIndices.add(apiIdx);
    if (matchedUn) {
      unreconMatchedApiIndices.add(apiIdx);
    }

    apiResultsByIdx[apiIdx] = newTx;
    if (matchedUn) {
      fallbackAddedTxns.push({
        ...newTx,
        unreconPayee: matchedUn.payee,
        unreconDate: matchedUn.date,
        unreconAmount: matchedUn.amount,
        unreconCategory: matchedUn.category
      });
    }
  });

  // Assemble nextBankTxns in unified incomingApiTxns index order so Step 1 & Step 2 items keep deterministic same-day positions across runs
  for (let apiIdx = 0; apiIdx < incomingApiTxns.length; apiIdx++) {
    const built = apiResultsByIdx[apiIdx];
    if (!built) continue;
    const idxInNext = nextBankTxns.length;
    if (unreconMatchedApiIndices.has(apiIdx)) {
      alreadyUnreconMatchedBankIndices.add(idxInNext);
    }
    if (newlyAddedApiIndices.has(apiIdx)) {
      newlyAddedBankIndices.add(idxInNext);
    }
    nextBankTxns.push(built);
  }

  // Step 2c: Reverse 1-to-N split match (1 lump-sum unreconciled item reconciled across 2+ bank transactions)
  if (unreconPool.length > 0 && nextBankTxns.length >= 2) {
    const reverseSplitMatches = matchReverseSplitTransactionsToUnreconPool(
      nextBankTxns,
      unreconPool,
      { excludedIndices: alreadyUnreconMatchedBankIndices, isNonCashPass: false }
    );
    for (const match of reverseSplitMatches) {
      matchedFromUnreconCount++;
      const matchedUn = match.unreconItem;
      const unreconValidCat = normalizeValidReconCategory(matchedUn?.category);

      for (const idx of match.matchedIndices) {
        const tx = nextBankTxns[idx];
        if (!tx) continue;
        tx.isNew = true;
        if (newlyAddedBankIndices.has(idx)) {
          if (unreconValidCat && unreconValidCat !== "Outgoings") {
            tx.category = unreconValidCat;
            tx.suggestedCategory = unreconValidCat;
          }
          fallbackAddedTxns.push({
            ...tx,
            unreconPayee: matchedUn.payee,
            unreconDate: matchedUn.date,
            unreconAmount: matchedUn.amount,
            unreconCategory: matchedUn.category
          });
        }
      }
    }
  }

  // Step 2b: Non-Cash API Transactions matched against unreconciled items
  incomingNonCashTxns.forEach((ncTx, ncIdx) => {
    const matchedUn = matchAndRemoveFromUnreconPool(ncTx, unreconPool, { minScore: 40, isNonCashPass: true });
    if (matchedUn) {
      matchedNonCashCount++;
      alreadyUnreconMatchedNonCashIndices.add(ncIdx);
    }
  });
  if (unreconPool.length > 0 && incomingNonCashTxns.length >= 2) {
    const ncSplitMatches = matchReverseSplitTransactionsToUnreconPool(
      incomingNonCashTxns,
      unreconPool,
      { excludedIndices: alreadyUnreconMatchedNonCashIndices, isNonCashPass: true }
    );
    matchedNonCashCount += ncSplitMatches.length;
  }

  // Step 3: Existing bank transactions not matched by API feed
  // Unreconciled transactions remain in the list until they are reconciled!
  currentBankTxns.forEach((ex, exIdx) => {
    if (matchedExistingIndices.has(exIdx)) return;
    if (ex.isNonCash === true) return;

    // Check if this existing transaction is in the unreconciled list
    const normMatchTxt_ = (v) => String(v || "").toLowerCase().replace(/[^a-z0-9]/g, "");
    const exTextTokens = [ex.payee, ex.particulars, ex.reference].map(normMatchTxt_).filter((s) => s.length >= 2);
    const isInUnreconList = unreconPool.some((un) => {
      const unO = parseAmount(un.outAmount || un.amount);
      const unI = parseAmount(un.inAmount);
      const isCredit = unI > 0;
      const unAmt = isCredit ? unI : unO;
      const exO = parseAmount(ex.outAmount || ex.outAmt);
      const exI = parseAmount(ex.inAmount || ex.inAmt);
      const exAmt = isCredit ? exI : exO;
      const amtMatch = Math.abs(exAmt - unAmt) < 0.01;
      if (!amtMatch) return false;
      const exNorm = normalizeDateStr(ex.date);
      const unNorm = normalizeDateStr(un.date);
      let dateMatch = true;
      if (exNorm && unNorm) {
        if (exNorm === unNorm) {
          dateMatch = true;
        } else {
          const diffDays = Math.abs(new Date(exNorm).getTime() - new Date(unNorm).getTime()) / (1000 * 60 * 60 * 24);
          dateMatch = diffDays <= 4;
        }
      }
      if (!dateMatch) return false;
      const exAcc = normMatchTxt_(ex.accountName);
      const unAcc = normMatchTxt_(un.accountName);
      if (exAcc && unAcc && exAcc !== unAcc) return false;
      const unTextTokens = [un.payee, un.particulars, un.reference].map(normMatchTxt_).filter((s) => s.length >= 2);
      if (exTextTokens.length === 0 || unTextTokens.length === 0) return false;
      return exTextTokens.some((et) => unTextTokens.some((ut) => et === ut || (et.length >= 4 && ut.length >= 4 && (et.includes(ut) || ut.includes(et)))));
    });

    const isPendingUnrecon = ex.isReconciled === false || ex.source === "unreconciled_pasted" || isInUnreconList;

    if (isPendingUnrecon) {
      const wasReplaced = nextBankTxns.some(t => t.id === ex.id);
      if (!wasReplaced) {
        nextBankTxns.push({
          ...ex,
          isReconciled: false,
          isNew: false
        });
      }
    } else {
      // Reconciled API transaction was deleted / reversed in accounting platform
      deletedCount++;
    }
  });

  nextBankTxns.sort((a, b) => {
    const bNorm = normalizeDateStr(b.date) || String(b.date || "");
    const aNorm = normalizeDateStr(a.date) || String(a.date || "");
    return bNorm.localeCompare(aNorm);
  });

  return {
    nextBankTxns,
    nextUnreconItems: unreconPool,
    newAddedCount,
    matchedFromUnreconCount,
    matchedNonCashCount,
    updatedCount,
    deletedCount,
    fallbackAddedTxns
  };
}

const MAX_EXPECTED_TX_STR_LEN = 300;

function sanitizeExpectedStr_(val) {
  if (val == null || typeof val === "object") return "";
  return String(val).trim().slice(0, MAX_EXPECTED_TX_STR_LEN);
}

function toCentsSafe_(val) {
  return Math.round(Math.abs(parseAmount(val)) * 100);
}

/**
 * Validates and normalizes an optional client-supplied `expectedTx` fingerprint
 * before matching against persisted Recon rows.
 */
export function sanitizeExpectedBankTxn(raw) {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return null;
  const date = sanitizeExpectedStr_(raw.date);
  const accountName = sanitizeExpectedStr_(raw.accountName);
  const payee = sanitizeExpectedStr_(raw.payee);
  const particulars = sanitizeExpectedStr_(raw.particulars);
  const reference = sanitizeExpectedStr_(raw.reference);
  const previousCategory = sanitizeExpectedStr_(raw.previousCategory);
  const hasPrecomputedOutCents = Number.isInteger(raw.outCents) && raw.outCents >= 0;
  const hasPrecomputedInCents = Number.isInteger(raw.inCents) && raw.inCents >= 0;
  const outAmount = typeof raw.outAmount === "number" || typeof raw.outAmount === "string" ? raw.outAmount : 0;
  const inAmount = typeof raw.inAmount === "number" || typeof raw.inAmount === "string" ? raw.inAmount : 0;
  const outCents = hasPrecomputedOutCents ? raw.outCents : toCentsSafe_(outAmount);
  const inCents = hasPrecomputedInCents ? raw.inCents : toCentsSafe_(inAmount);

  if (!date && !payee && outCents === 0 && inCents === 0) {
    return null;
  }

  return {
    date,
    accountName,
    payee,
    particulars,
    reference,
    previousCategory,
    outCents,
    inCents,
  };
}

function extractRowTxnFields_(rowArr) {
  if (!Array.isArray(rowArr)) return null;
  const hasAny = Boolean(
    rowArr[0] || rowArr[1] || rowArr[3] || rowArr[4] || rowArr[8] || rowArr[9]
  );
  if (!hasAny) return null;

  const rawDate = rowArr[1] !== "" && rowArr[1] !== null && rowArr[1] !== undefined ? rowArr[1] : rowArr[0];
  const rawRef = rowArr[6] || rowArr[5] || "";
  const rawPayee = rowArr[3] || rowArr[4] || "";
  const rawParticulars = rowArr[4] || "";
  const rawAccount = rowArr[2] || "";
  const rawCat = rowArr[16] || "";

  return {
    normDate: normalizeDateStr(rawDate),
    normAccount: String(rawAccount).trim().toLowerCase(),
    normPayee: String(rawPayee).trim().toLowerCase(),
    normParticulars: String(rawParticulars).trim().toLowerCase(),
    rawRef: String(rawRef).trim(),
    normRef: String(rawRef).trim().toLowerCase(),
    outCents: toCentsSafe_(rowArr[8]),
    inCents: toCentsSafe_(rowArr[9]),
    normCat: String(rawCat).trim().toLowerCase(),
  };
}

function refsMatchRecon_(rowRef, rowNormRef, expectedRef) {
  const expStr = String(expectedRef || "").trim();
  if (!rowRef || !expStr) return true;
  if (rowNormRef === expStr.toLowerCase()) return true;
  // Handle legacy Excel serials stored for date-like references (e.g. "46295" vs "30/09/2026")
  const rDate = normalizeDateStr(rowRef);
  const eDate = normalizeDateStr(expStr);
  if (/^\d{4}-\d{2}-\d{2}$/.test(rDate) && rDate === eDate) return true;
  return false;
}

/**
 * Checks whether a persisted 17-column Recon transaction row (`A..Q`) matches `expectedTx`.
 */
export function isBankTxnRowMatch(rowArr, expectedTx) {
  const cleanExp = expectedTx && typeof expectedTx.outCents === "number"
    ? expectedTx
    : sanitizeExpectedBankTxn(expectedTx);
  if (!cleanExp) return false;

  const fields = extractRowTxnFields_(rowArr);
  if (!fields) return false;

  if (fields.outCents !== cleanExp.outCents || fields.inCents !== cleanExp.inCents) {
    return false;
  }

  const expDate = normalizeDateStr(cleanExp.date);
  if (expDate && fields.normDate && fields.normDate !== expDate) {
    return false;
  }

  const expPayee = cleanExp.payee.toLowerCase();
  if (expPayee && fields.normPayee !== expPayee) {
    return false;
  }

  const expAccount = cleanExp.accountName.toLowerCase();
  if (expAccount && fields.normAccount && fields.normAccount !== expAccount) {
    return false;
  }

  const expPart = cleanExp.particulars.toLowerCase();
  if (expPart && fields.normParticulars && fields.normParticulars !== expPart) {
    return false;
  }

  if (!refsMatchRecon_(fields.rawRef, fields.normRef, cleanExp.reference)) {
    return false;
  }

  return true;
}

function buildRowIdentitySignature_(rowArr) {
  const f = extractRowTxnFields_(rowArr);
  if (!f) return "";
  return [
    f.normDate,
    f.normAccount,
    f.normPayee,
    f.normParticulars,
    f.normRef,
    f.outCents,
    f.inCents,
    f.normCat,
  ].join("\u0000");
}

/**
 * Resolves the target 1-based sheet row for a single-row category update,
 * verifying `expectedTx` against `requestedRowNum` and relocating unambiguously
 * if background sorting shifted row positions.
 */
export function resolveTargetBankTxnRow(
  gridRows,
  requestedRowNum,
  expectedTx,
  { startRowNum = 1, minRowNum = 3 } = {}
) {
  const cleanExp = sanitizeExpectedBankTxn(expectedTx);
  if (!cleanExp) {
    return {
      rowNum: requestedRowNum,
      rowOrderChanged: false,
      verified: false,
      conflict: false,
    };
  }

  const rows = Array.isArray(gridRows) ? gridRows : [];
  const requestedIdx = requestedRowNum - startRowNum;
  if (requestedIdx >= 0 && requestedIdx < rows.length && isBankTxnRowMatch(rows[requestedIdx], cleanExp)) {
    return {
      rowNum: requestedRowNum,
      rowOrderChanged: false,
      verified: true,
      conflict: false,
    };
  }

  const matches = [];
  for (let i = 0; i < rows.length; i++) {
    const rowNum = i + startRowNum;
    if (rowNum < minRowNum) continue;
    const rowArr = rows[i];
    if (isBankTxnRowMatch(rowArr, cleanExp)) {
      matches.push({ rowNum, rowArr });
    }
  }

  if (matches.length === 0) {
    return { conflict: true, reason: "not_found", candidateCount: 0 };
  }

  if (matches.length === 1) {
    return {
      rowNum: matches[0].rowNum,
      rowOrderChanged: matches[0].rowNum !== requestedRowNum,
      verified: true,
      conflict: false,
    };
  }

  let pool = matches;
  if (cleanExp.previousCategory) {
    const normPrevCat = (
      normalizeValidReconCategory(cleanExp.previousCategory) || cleanExp.previousCategory
    ).toLowerCase();
    const catMatches = matches.filter(
      (m) => String(m.rowArr?.[16] || "").trim().toLowerCase() === normPrevCat
    );
    if (catMatches.length > 0) {
      pool = catMatches;
    }
  }

  if (pool.length === 1) {
    return {
      rowNum: pool[0].rowNum,
      rowOrderChanged: pool[0].rowNum !== requestedRowNum,
      verified: true,
      conflict: false,
    };
  }

  // Allow resolving genuinely identical duplicate lines (e.g. same-day identical £17.00 debits)
  const firstSig = buildRowIdentitySignature_(pool[0].rowArr);
  const allIdentical = Boolean(firstSig) && pool.every((m) => buildRowIdentitySignature_(m.rowArr) === firstSig);
  if (allIdentical) {
    let picked = pool[0];
    let bestDist = Math.abs(picked.rowNum - requestedRowNum);
    for (let i = 1; i < pool.length; i++) {
      const dist = Math.abs(pool[i].rowNum - requestedRowNum);
      if (dist < bestDist) {
        bestDist = dist;
        picked = pool[i];
      }
    }
    return {
      rowNum: picked.rowNum,
      rowOrderChanged: picked.rowNum !== requestedRowNum,
      verified: true,
      conflict: false,
    };
  }

  return { conflict: true, reason: "ambiguous", candidateCount: pool.length };
}
