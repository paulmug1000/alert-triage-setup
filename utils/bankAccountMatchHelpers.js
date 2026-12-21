/**
 * Shared pure helper for matching configured bank accounts (Xero / QuickBooks)
 * against saved monthly closing balance breakdowns (`pulse_cash_bank_balances`).
 *
 * Pure JS: safe for both Node services and browser React components.
 * Zero server imports, zero spreadsheet coordinates.
 */

const NOISE_TOKENS = new Set([
  "bank",
  "banking",
  "account",
  "accounts",
  "ac",
  "acct",
  "limited",
  "ltd",
]);

function normalizeId_(raw) {
  return String(raw || "").trim().toLowerCase();
}

export function normalizeBankAccountKey(name) {
  return String(name || "")
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9]/g, "");
}

function tokenizeCore_(name) {
  return String(name || "")
    .toLowerCase()
    .split(/[^a-z0-9]+/)
    .filter((tok) => tok && !NOISE_TOKENS.has(tok));
}

export function normalizeBankAccountCoreKey(name) {
  return tokenizeCore_(name).join("");
}

function normalizeRole_(role) {
  const r = String(role || "").trim().toLowerCase();
  if (r === "tax_reserve" || r === "savings" || r === "operating") return r;
  return "";
}

function isRoleCompatibleForFuzzy_(cfgRole, savedRole) {
  const cTax = cfgRole === "tax_reserve";
  const sTax = savedRole === "tax_reserve";
  return cTax === sTax;
}

function normalizeConfigured_(list = []) {
  if (!Array.isArray(list)) return [];
  const out = [];
  for (let i = 0; i < list.length; i++) {
    const raw = list[i];
    if (typeof raw === "string") {
      const name = raw.trim();
      if (!name) continue;
      out.push({
        origIdx: i,
        name,
        accountId: "",
        accountRole: "operating",
      });
      continue;
    }
    if (!raw || typeof raw !== "object") continue;
    const name = String(raw.name ?? raw.accountName ?? "").trim();
    const accountId = String(raw.accountId ?? raw.id ?? "").trim();
    if (!name && !accountId) continue;
    out.push({
      origIdx: i,
      name: name || accountId,
      accountId,
      accountRole: normalizeRole_(raw.accountRole) || "operating",
    });
  }
  return out;
}

function normalizeSaved_(list = []) {
  if (!Array.isArray(list)) return [];
  const out = [];
  for (let i = 0; i < list.length; i++) {
    const raw = list[i];
    if (!raw || typeof raw !== "object") continue;
    const name = String(raw.name ?? raw.accountName ?? "").trim();
    const accountId = String(raw.accountId ?? raw.id ?? "").trim();
    if (!name && !accountId) continue;
    const rawAmt = typeof raw.amount === "string"
      ? raw.amount.replace(/[£$€,\s]/g, "")
      : raw.amount;
    const num = Number(rawAmt);
    const amount = Number.isFinite(num) ? Math.round(num * 100) / 100 : 0;
    out.push({
      origIdx: i,
      name: name || accountId,
      accountId,
      accountRole: normalizeRole_(raw.accountRole) || "",
      amount,
      raw,
    });
  }
  return out;
}

/**
 * Reconciles configured accounts (from Client settings / Xero / QuickBooks)
 * against saved monthly breakdown entries (`pulse_cash_bank_balances`).
 *
 * Matching order:
 *  1. Authoritative non-empty `accountId` match (wins even if account renamed).
 *  2. Exact normalized name match (ONLY when IDs do not conflict).
 *  3. Legacy blank-ID (`!saved.accountId`) core-key equality or unique
 *     distinctive token-subset match with compatible tax-reserve role.
 *  4. Legacy blank-ID single-operating-account fallback (e.g. "Main", "Balance", "HSBC").
 *
 * Unmatched saved entries are preserved in `unmatchedSavedRows` so balances are
 * never silently dropped or overwritten with 0.
 */
export function reconcileConfiguredAndSavedBankAccounts({
  configuredAccounts = [],
  savedAccounts = [],
  singleCellFallbackAmount = null,
} = {}) {
  const configured = normalizeConfigured_(configuredAccounts);
  const saved = normalizeSaved_(savedAccounts);

  const matchedCfgToSaved = new Map(); // cfgIdx -> savedIdx
  const usedSaved = new Set();

  // Pass 1: Authoritative Xero/QB accountId match
  for (let ci = 0; ci < configured.length; ci++) {
    const cId = normalizeId_(configured[ci].accountId);
    if (!cId) continue;
    for (let si = 0; si < saved.length; si++) {
      if (usedSaved.has(si)) continue;
      const sId = normalizeId_(saved[si].accountId);
      if (sId && sId === cId) {
        matchedCfgToSaved.set(ci, si);
        usedSaved.add(si);
        break;
      }
    }
  }

  // Pass 2: Exact normalized name match (only when non-empty IDs do not conflict)
  for (let ci = 0; ci < configured.length; ci++) {
    if (matchedCfgToSaved.has(ci)) continue;
    const cId = normalizeId_(configured[ci].accountId);
    const cKey = normalizeBankAccountKey(configured[ci].name);
    if (!cKey) continue;
    for (let si = 0; si < saved.length; si++) {
      if (usedSaved.has(si)) continue;
      const sId = normalizeId_(saved[si].accountId);
      if (cId && sId && cId !== sId) continue;
      const sKey = normalizeBankAccountKey(saved[si].name);
      if (sKey && sKey === cKey) {
        matchedCfgToSaved.set(ci, si);
        usedSaved.add(si);
        break;
      }
    }
  }

  // Pass 3a: Legacy blank-ID core-key equality (strips "bank", "account", etc.)
  for (let ci = 0; ci < configured.length; ci++) {
    if (matchedCfgToSaved.has(ci)) continue;
    const cCore = normalizeBankAccountCoreKey(configured[ci].name);
    if (!cCore) continue;
    for (let si = 0; si < saved.length; si++) {
      if (usedSaved.has(si)) continue;
      if (normalizeId_(saved[si].accountId)) continue;
      if (!isRoleCompatibleForFuzzy_(configured[ci].accountRole, saved[si].accountRole)) continue;
      const sCore = normalizeBankAccountCoreKey(saved[si].name);
      if (sCore && sCore === cCore) {
        matchedCfgToSaved.set(ci, si);
        usedSaved.add(si);
        break;
      }
    }
  }

  // Pass 3b: Legacy blank-ID unambiguous distinctive token-subset match
  for (let si = 0; si < saved.length; si++) {
    if (usedSaved.has(si)) continue;
    if (normalizeId_(saved[si].accountId)) continue;
    const sTokens = tokenizeCore_(saved[si].name).filter((t) => t.length >= 3);
    if (sTokens.length === 0) continue;
    const candidateCfgIdxs = [];
    for (let ci = 0; ci < configured.length; ci++) {
      if (matchedCfgToSaved.has(ci)) continue;
      if (!isRoleCompatibleForFuzzy_(configured[ci].accountRole, saved[si].accountRole)) continue;
      const cTokenSet = new Set(tokenizeCore_(configured[ci].name));
      if (sTokens.every((tok) => cTokenSet.has(tok))) {
        candidateCfgIdxs.push(ci);
      }
    }
    if (candidateCfgIdxs.length === 1) {
      matchedCfgToSaved.set(candidateCfgIdxs[0], si);
      usedSaved.add(si);
    }
  }

  // Pass 4: Legacy blank-ID single-operating-account fallback ("Main", "Balance", "HSBC")
  const nonTaxCfgIdxs = configured
    .map((c, idx) => (c.accountRole !== "tax_reserve" ? idx : -1))
    .filter((idx) => idx >= 0);
  const nonTaxSavedIdxs = saved
    .map((s, idx) => (s.accountRole !== "tax_reserve" ? idx : -1))
    .filter((idx) => idx >= 0);
  if (
    nonTaxCfgIdxs.length === 1 &&
    nonTaxSavedIdxs.length === 1 &&
    !matchedCfgToSaved.has(nonTaxCfgIdxs[0]) &&
    !usedSaved.has(nonTaxSavedIdxs[0]) &&
    !normalizeId_(saved[nonTaxSavedIdxs[0]].accountId)
  ) {
    matchedCfgToSaved.set(nonTaxCfgIdxs[0], nonTaxSavedIdxs[0]);
    usedSaved.add(nonTaxSavedIdxs[0]);
  }

  const hasSingleFallback =
    saved.length === 0 &&
    configured.length === 1 &&
    singleCellFallbackAmount !== null &&
    singleCellFallbackAmount !== undefined &&
    singleCellFallbackAmount !== "" &&
    Number.isFinite(Number(singleCellFallbackAmount));

  const matchedByConfigIndex = Object.create(null);
  const matchedRows = configured.map((cfg, ci) => {
    const si = matchedCfgToSaved.has(ci) ? matchedCfgToSaved.get(ci) : -1;
    const matchedSaved = si >= 0 ? saved[si] : null;
    const hasSavedAmount = Boolean(matchedSaved) || hasSingleFallback;
    const amount = matchedSaved
      ? matchedSaved.amount
      : hasSingleFallback
        ? Math.round(Number(singleCellFallbackAmount) * 100) / 100
        : null;
    const row = {
      name: cfg.name,
      accountId: cfg.accountId,
      accountRole: matchedSaved?.accountRole || cfg.accountRole || "operating",
      matchedSaved: matchedSaved
        ? {
            name: matchedSaved.name,
            accountId: matchedSaved.accountId,
            accountRole: matchedSaved.accountRole || cfg.accountRole || "operating",
            amount: matchedSaved.amount,
          }
        : null,
      hasSavedAmount,
      amount,
    };
    matchedByConfigIndex[ci] = row;
    return row;
  });

  const unmatchedSavedRows = [];
  for (let si = 0; si < saved.length; si++) {
    if (usedSaved.has(si)) continue;
    const s = saved[si];
    unmatchedSavedRows.push({
      name: s.name,
      accountId: s.accountId,
      accountRole: s.accountRole || "operating",
      amount: s.amount,
      isLegacyUnmatched: true,
    });
  }

  return {
    matchedRows,
    unmatchedSavedRows,
    matchedByConfigIndex,
  };
}

/**
 * Stamps authoritative Xero/QuickBooks `accountId` and `accountRole` from
 * `configuredAccounts` onto saved breakdown entries whenever an entry lacks an
 * `accountId` and unambiguously matches a configured account.
 */
export function enrichBreakdownAccountsWithConfiguredIds(accounts = [], configuredAccounts = []) {
  if (!Array.isArray(accounts) || accounts.length === 0) return [];
  const configured = normalizeConfigured_(configuredAccounts);
  if (configured.length === 0) return accounts.map((a) => ({ ...a }));

  const rec = reconcileConfiguredAndSavedBankAccounts({
    configuredAccounts: configured,
    savedAccounts: accounts,
  });

  const saved = normalizeSaved_(accounts);
  const enrichBySavedNormOrIdx = new Map();
  // Match back matchedRows -> saved index via matchedSaved properties
  const usedSavedIdx = new Set();
  for (const row of rec.matchedRows) {
    if (!row.matchedSaved) continue;
    const ms = row.matchedSaved;
    const si = saved.findIndex(
      (s, idx) =>
        !usedSavedIdx.has(idx) &&
        s.name === ms.name &&
        s.accountId === ms.accountId &&
        s.amount === ms.amount
    );
    if (si >= 0) {
      usedSavedIdx.add(si);
      enrichBySavedNormOrIdx.set(saved[si].origIdx, {
        accountId: saved[si].accountId || row.accountId || "",
        accountRole: saved[si].accountRole || row.accountRole || "operating",
      });
    }
  }

  return accounts.map((raw, origIdx) => {
    if (!raw || typeof raw !== "object") return raw;
    const enrich = enrichBySavedNormOrIdx.get(origIdx);
    if (!enrich) return { ...raw };
    const existingId = String(raw.accountId ?? raw.id ?? "").trim();
    const existingRole = normalizeRole_(raw.accountRole);
    const next = { ...raw };
    if (!existingId && enrich.accountId) next.accountId = enrich.accountId;
    if (!existingRole && enrich.accountRole) next.accountRole = enrich.accountRole;
    return next;
  });
}
