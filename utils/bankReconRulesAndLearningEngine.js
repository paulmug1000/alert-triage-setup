// @ts-check
/**
 * ============================================================================
 * BANK RECON RULES, HMRC DISAMBIGUATOR, SPLITS & CONTEXTUAL LEARNING ENGINE
 * ============================================================================
 * Pure, side-effect-free module shared by server services, backfill CLI, and
 * React UI components. Zero DB/Sheets imports, zero user-supplied RegExp
 * compilation (strictly constant-time string matching to prevent ReDoS).
 * ============================================================================
 */

export const SPLIT_RECON_CATEGORY = "[Split]";
export const MAX_SPLITS_PER_ITEM = 20;
export const MAX_RULES_PER_CLIENT = 200;
export const MAX_CONTEXTUAL_MONTHS = 12;
export const CONTEXTUAL_RECENCY_DECAY = 0.88;

export const ALLOWED_RECON_RULE_DIRECTIONS = Object.freeze(["any", "outflow", "inflow"]);
export const ALLOWED_PAYEE_MATCH_MODES = Object.freeze(["any", "exact", "contains", "prefix"]);
export const ALLOWED_REF_MATCH_MODES = Object.freeze([
  "any",
  "exact",
  "contains",
  "prefix",
  "hmrc_vat",
  "hmrc_paye",
  "hmrc_corp_tax",
]);
export const ALLOWED_RULE_ACTION_MODES = Object.freeze(["single", "split"]);
export const ALLOWED_LEARNING_PATTERN_KINDS = Object.freeze([
  "payee_account_dir",
  "payee_ref_dir",
  "payee_dir",
  "token",
]);

export const DEFAULT_VALID_RECON_CATEGORIES = Object.freeze([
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
]);

const VALID_INFLOW_LEARN_CATS = new Set([
  "Revenue",
  "Transfer",
  "Non-operating income",
  "Other",
]);

const PROTOTYPE_KEYS = new Set(["__proto__", "constructor", "prototype"]);

const MONTH_NAMES_SHORT_MAP = Object.freeze({
  jan: 1,
  feb: 2,
  mar: 3,
  apr: 4,
  may: 5,
  jun: 6,
  jul: 7,
  aug: 8,
  sep: 9,
  oct: 10,
  nov: 11,
  dec: 12,
});

// Fixed constant-time HMRC reference patterns (no nested quantifiers, zero ReDoS).
const HMRC_AO_PAYE_RE = /\b\d{3}p[a-z]\d{7}[0-9x](?:\d{4})?\b/i;
const HMRC_PAYE_TEXT_RE = /\b(?:hmrc\s*paye|paye\s*\/?\s*nic|hmrc\s*cumbernauld\s*paye)\b/i;
const HMRC_CORP_TAX_REF_RE = /\b\d{10}a001\d{2}[a-z0-9]\b/i;
const HMRC_CORP_TAX_TEXT_RE = /\b(?:hmrc\s*(?:corp(?:oration)?\s*tax|ct)|ct600|corporation\s*tax)\b/i;
const HMRC_VAT_VRN_RE = /\b(?:gb)?\d{9}\b/i;
const HMRC_VAT_TEXT_RE = /\b(?:hmrc\s*vat|vat\s*return|hmrc\s*ndds\s*vat)\b/i;
const HMRC_GENERAL_CONTEXT_RE = /\b(?:hmrc|hm\s*revenue|customs|cumbernauld|shipley|ndds|sdds)\b/i;
const HMRC_VAT_WORD_RE = /\bvat\b/i;
const HMRC_SDDS_WORD_RE = /\bsdds\b/i;
const HMRC_REFUND_WORD_RE = /\b(?:refund|repayment|rebate)\b/i;

/**
 * @param {any} n
 * @returns {number}
 */
export function round2(n) {
  const r = Math.round((Number(n) || 0) * 100) / 100;
  return Object.is(r, -0) || r === 0 ? 0 : r;
}

/**
 * @param {any} v
 * @returns {number}
 */
export function parseMoneySafe(v) {
  if (v === null || v === undefined || v === "") return 0;
  if (typeof v === "number") return Number.isFinite(v) ? v : 0;
  const s = String(v).trim();
  if (!s) return 0;
  const isParen = /^\(.*\)$/.test(s);
  const cleaned = s.replace(/[£$€,\s()]/g, "");
  const n = parseFloat(cleaned);
  if (!Number.isFinite(n)) return 0;
  return isParen ? -Math.abs(n) : n;
}

/**
 * @param {any} cat
 * @returns {boolean}
 */
export function isSplitReconCategory(cat) {
  return String(cat || "").trim().toLowerCase() === "[split]";
}

/**
 * @param {any} val
 * @param {number} [maxLen=500]
 * @returns {string}
 */
export function normalizeRuleText(val, maxLen = 500) {
  return String(val ?? "")
    .toLowerCase()
    .replace(/\s+/g, " ")
    .trim()
    .slice(0, maxLen);
}

/**
 * @param {any} val
 * @returns {string}
 */
export function normalizeCompactEntityKey(val) {
  return String(val ?? "")
    .toLowerCase()
    .replace(/\b(ltd|limited|inc|plc|llp|llc|uk|co|company|corp|corporation|the)\b/g, " ")
    .replace(/[^a-z0-9]/g, "")
    .trim()
    .slice(0, 80);
}

/**
 * @param {any} ref
 * @returns {string}
 */
export function extractReferencePrefixKey(ref) {
  const raw = String(ref ?? "")
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "")
    .trim();
  if (!raw || raw.length < 3) return "";
  // Preserve HMRC 13-char Accounts Office ref stem (first 13 chars before optional YYMM).
  if (/^\d{3}p[a-z]\d{7}[0-9x]/.test(raw)) {
    return raw.slice(0, 13);
  }
  // Preserve HMRC CT UTR stem (first 14 chars including A001).
  if (/^\d{10}a001/.test(raw)) {
    return raw.slice(0, 14);
  }
  // Alpha prefix followed by digits (e.g. "INV-2049" -> "inv", "STRIPE-9921" -> "stripe").
  const alphaLead = /^([a-z]{3,12})\d+/.exec(raw);
  if (alphaLead) {
    return alphaLead[1];
  }
  return raw.slice(0, 12);
}

/**
 * @param {any} tx
 * @returns {number}
 */
export function getTxSignedAmountSafe(tx) {
  if (!tx || typeof tx !== "object") return 0;
  const outVal = parseMoneySafe(tx.outAmount ?? tx.outAmt ?? tx.out_amount);
  const inVal = parseMoneySafe(tx.inAmount ?? tx.inAmt ?? tx.in_amount);
  if (Math.abs(inVal) > 0 || Math.abs(outVal) > 0) {
    return round2(Math.abs(inVal) - Math.abs(outVal));
  }
  const rawAmt = parseMoneySafe(tx.amount);
  if (tx.isNegative !== undefined) {
    return round2(tx.isNegative ? -Math.abs(rawAmt) : Math.abs(rawAmt));
  }
  return round2(rawAmt);
}

/**
 * Deterministic day-of-month parser (1..31 or null). Never invokes Date() on free text.
 * @param {any} dateVal
 * @returns {number | null}
 */
export function extractTxnDayOfMonth(dateVal) {
  if (dateVal === null || dateVal === undefined || dateVal === "") return null;
  if (typeof dateVal === "number" || /^\d{5}$/.test(String(dateVal).trim())) {
    const serial = Number(dateVal);
    if (serial >= 35000 && serial <= 60000) {
      const d = new Date((serial - 25569) * 86400 * 1000);
      const day = d.getUTCDate();
      return day >= 1 && day <= 31 ? day : null;
    }
  }
  const s = String(dateVal).trim();
  const iso = /^(\d{4})[-/.](\d{1,2})[-/.](\d{1,2})/.exec(s);
  if (iso) {
    const day = parseInt(iso[3], 10);
    return day >= 1 && day <= 31 ? day : null;
  }
  const uk = /^(\d{1,2})[-/.](\d{1,2})[-/.](\d{2,4})$/.exec(s);
  if (uk) {
    const day = parseInt(uk[1], 10);
    return day >= 1 && day <= 31 ? day : null;
  }
  const txt = /^(\d{1,2})[\s\-/.]([a-zA-Z]{3,})[\s\-/.]'?(\d{2,4})$/.exec(s);
  if (txt) {
    const mn = txt[2].toLowerCase().slice(0, 3);
    if (MONTH_NAMES_SHORT_MAP[mn]) {
      const day = parseInt(txt[1], 10);
      return day >= 1 && day <= 31 ? day : null;
    }
  }
  return null;
}

/**
 * Built-in UK HMRC & tax reference disambiguator.
 * @param {any} tx
 * @returns {{ taxKind: "hmrc_vat" | "hmrc_paye" | "hmrc_corp_tax", category: "VAT" | "PAYE" | "Corp tax", confidence: number, reason: string, provenance: "hmrc_ref", isRefundLike: boolean } | null}
 */
export function detectHmrcTaxReference(tx) {
  if (!tx || typeof tx !== "object") return null;
  const combined = `${tx.payee || ""} ${tx.particulars || ""} ${tx.reference || ""}`.replace(/\s+/g, " ").trim().slice(0, 600);
  if (!combined) return null;
  const isRefundLike = HMRC_REFUND_WORD_RE.test(combined);

  // 1. PAYE Accounts Office reference (13 or 17 chars: 123PA00123456[YYMM])
  if (HMRC_AO_PAYE_RE.test(combined) || HMRC_PAYE_TEXT_RE.test(combined)) {
    return {
      taxKind: "hmrc_paye",
      category: "PAYE",
      confidence: 0.99,
      reason: "HMRC ref: PAYE",
      provenance: "hmrc_ref",
      isRefundLike,
    };
  }

  // 2. Corporation Tax payslip reference (17 chars: 10-digit UTR + A001 + 2-digit period + check char)
  if (HMRC_CORP_TAX_REF_RE.test(combined) || HMRC_CORP_TAX_TEXT_RE.test(combined)) {
    return {
      taxKind: "hmrc_corp_tax",
      category: "Corp tax",
      confidence: 0.99,
      reason: "HMRC ref: Corp tax",
      provenance: "hmrc_ref",
      isRefundLike,
    };
  }

  // 3. VAT 9-digit VRN with HMRC/VAT context or explicit HMRC VAT / VAT Return wording
  const hasHmrcContext = HMRC_GENERAL_CONTEXT_RE.test(combined) || HMRC_VAT_WORD_RE.test(combined);
  if (HMRC_VAT_TEXT_RE.test(combined) || (hasHmrcContext && HMRC_VAT_VRN_RE.test(combined))) {
    return {
      taxKind: "hmrc_vat",
      category: "VAT",
      confidence: 0.99,
      reason: "HMRC ref: VAT",
      provenance: "hmrc_ref",
      isRefundLike,
    };
  }

  // 4. HMRC + SDDS without VAT/CT tokens -> PAYE
  if (HMRC_GENERAL_CONTEXT_RE.test(combined) && HMRC_SDDS_WORD_RE.test(combined)) {
    return {
      taxKind: "hmrc_paye",
      category: "PAYE",
      confidence: 0.98,
      reason: "HMRC ref: PAYE",
      provenance: "hmrc_ref",
      isRefundLike,
    };
  }

  return null;
}

/**
 * Computes net and VAT portions from a signed gross amount.
 * @param {any} signedGross
 * @param {any} vatApplies
 * @returns {{ gross: number, net: number, vat: number, vatApplies: "Yes" | "No" }}
 */
export function computeSplitLegNetAndVat(signedGross, vatApplies) {
  const gross = round2(signedGross);
  const isVat = String(vatApplies || "No").trim().toLowerCase() === "yes";
  if (isVat) {
    const net = round2(gross / 1.2);
    const vat = round2(gross - net);
    return { gross, net, vat, vatApplies: "Yes" };
  }
  return { gross, net: gross, vat: 0, vatApplies: "No" };
}

/**
 * Expands a rule `split_template` for a parent transaction's signed gross amount.
 * Returns null if the template is invalid or fixed legs fail to balance within £0.05
 * without a remainder leg.
 * @param {any} parentSignedGrossRaw
 * @param {any[]} templateLegs
 * @returns {Array<{ split_index: number, cash_category: string, pl_category: string, vat_applies: "Yes" | "No", net_amount: number, vat_amount: number, gross_amount: number, note: string }> | null}
 */
export function expandSplitTemplateForSignedAmount(parentSignedGrossRaw, templateLegs = []) {
  const parentSignedGross = round2(parentSignedGrossRaw);
  if (!Array.isArray(templateLegs) || templateLegs.length < 2 || templateLegs.length > MAX_SPLITS_PER_ITEM) {
    return null;
  }

  const defaultSign = parentSignedGross > 0 ? 1 : -1;
  let remainderIdx = -1;
  let allocated = 0;
  /** @type {Array<{ leg: any, gross: number | null }>} */
  const staged = [];

  for (let i = 0; i < templateLegs.length; i++) {
    const leg = templateLegs[i];
    if (!leg || typeof leg !== "object") return null;
    const cat = String(leg.cashCategory || leg.cash_category || "").trim();
    if (!cat || isSplitReconCategory(cat)) return null;
    const mode = String(leg.allocationMode || leg.allocation_mode || "fixed").trim().toLowerCase();
    if (mode === "remainder") {
      if (remainderIdx !== -1) return null;
      remainderIdx = i;
      staged.push({ leg, gross: null });
    } else if (mode === "percent") {
      const pct = Number(leg.value);
      if (!Number.isFinite(pct) || pct <= 0 || pct > 1000) return null;
      const g = round2(parentSignedGross * (pct / 100));
      allocated = round2(allocated + g);
      staged.push({ leg, gross: g });
    } else {
      const rawVal = Number(leg.value);
      if (!Number.isFinite(rawVal) || rawVal === 0) return null;
      const legDir = String(leg.direction || "").trim().toLowerCase();
      const sign = legDir === "inflow" ? 1 : legDir === "outflow" ? -1 : defaultSign;
      const g = round2(sign * Math.abs(rawVal));
      allocated = round2(allocated + g);
      staged.push({ leg, gross: g });
    }
  }

  if (remainderIdx !== -1) {
    const rem = round2(parentSignedGross - allocated);
    if (Math.abs(rem) < 0.005) {
      if (staged.length <= 1) return null;
      staged.splice(remainderIdx, 1);
    } else {
      const remLegDir = String(staged[remainderIdx].leg?.direction || "").trim().toLowerCase();
      const explicitOpposite =
        (parentSignedGross > 0 && remLegDir === "outflow") ||
        (parentSignedGross < 0 && remLegDir === "inflow");
      if (!explicitOpposite && parentSignedGross !== 0 && (rem > 0) !== (parentSignedGross > 0)) {
        return null;
      }
      staged[remainderIdx].gross = rem;
    }
  } else {
    const diff = round2(parentSignedGross - allocated);
    if (Math.abs(diff) > 0.05) {
      return null;
    }
    if (Math.abs(diff) > 0) {
      const last = staged[staged.length - 1];
      last.gross = round2((last.gross || 0) + diff);
    }
  }

  return staged.map((entry, idx) => {
    const leg = entry.leg;
    const parts = computeSplitLegNetAndVat(entry.gross || 0, leg.vatApplies ?? leg.vat_applies ?? "No");
    return {
      split_index: idx,
      cash_category: String(leg.cashCategory || leg.cash_category || "").trim(),
      pl_category: String(leg.plCategory ?? leg.pl_category ?? "").trim().slice(0, 160),
      vat_applies: parts.vatApplies,
      net_amount: parts.net,
      vat_amount: parts.vat,
      gross_amount: parts.gross,
      note: String(leg.note ?? leg.label ?? "").trim().slice(0, 300),
    };
  });
}

/**
 * Validates and normalizes user-submitted split legs against parent transaction total.
 * @param {any} parentSignedGrossRaw
 * @param {any[]} rawSplits
 * @param {readonly string[]} [validCategories=DEFAULT_VALID_RECON_CATEGORIES]
 * @returns {Array<{ split_index: number, cash_category: string, pl_category: string, vat_applies: "Yes" | "No", net_amount: number, vat_amount: number, gross_amount: number, note: string }>}
 */
export function validateAndNormalizeItemSplits(
  parentSignedGrossRaw,
  rawSplits = [],
  validCategories = DEFAULT_VALID_RECON_CATEGORIES
) {
  const parentSignedGross = round2(parentSignedGrossRaw);
  if (!Array.isArray(rawSplits) || rawSplits.length < 2) {
    throw new Error("A split transaction requires at least 2 allocation lines.");
  }
  if (rawSplits.length > MAX_SPLITS_PER_ITEM) {
    throw new Error(`A split transaction cannot exceed ${MAX_SPLITS_PER_ITEM} allocation lines.`);
  }

  const validMap = new Map(
    (validCategories || DEFAULT_VALID_RECON_CATEGORIES).map((c) => [String(c).toLowerCase(), String(c)])
  );

  let sumGross = 0;
  const out = rawSplits.map((raw, idx) => {
    if (!raw || typeof raw !== "object") {
      throw new Error(`Split line ${idx + 1} is invalid.`);
    }
    const rawCat = String(raw.cash_category ?? raw.cashCategory ?? "").trim();
    if (!rawCat || isSplitReconCategory(rawCat)) {
      throw new Error(`Split line ${idx + 1} must select a valid category.`);
    }
    const canonicalCat = validMap.get(rawCat.toLowerCase());
    if (!canonicalCat) {
      throw new Error(`Split line ${idx + 1} has an unrecognised category "${rawCat}".`);
    }
    const grossVal = parseMoneySafe(raw.gross_amount ?? raw.grossAmount ?? raw.amount);
    if (!Number.isFinite(grossVal) || Math.abs(grossVal) < 0.005) {
      throw new Error(`Split line ${idx + 1} must have a non-zero amount.`);
    }
    const parts = computeSplitLegNetAndVat(grossVal, raw.vat_applies ?? raw.vatApplies ?? "No");
    sumGross = round2(sumGross + parts.gross);
    return {
      split_index: idx,
      cash_category: canonicalCat,
      pl_category: String(raw.pl_category ?? raw.plCategory ?? "").trim().slice(0, 160),
      vat_applies: parts.vatApplies,
      net_amount: parts.net,
      vat_amount: parts.vat,
      gross_amount: parts.gross,
      note: String(raw.note ?? "").trim().slice(0, 300),
    };
  });

  const diff = round2(parentSignedGross - sumGross);
  if (Math.abs(diff) >= 0.005) {
    throw new Error(
      `Split lines must total ${parentSignedGross.toFixed(2)} exactly (currently ${sumGross.toFixed(2)}, remaining ${diff.toFixed(2)}).`
    );
  }
  return out;
}

/**
 * Constant-time text comparison helper (no dynamic RegExp).
 * @param {string} haystack
 * @param {string} needle
 * @param {string} mode
 * @returns {boolean}
 */
function matchStringMode_(haystack, needle, mode) {
  if (mode === "any" || !needle) return true;
  if (!haystack) return false;
  if (mode === "exact") return haystack === needle;
  if (mode === "prefix") return haystack.startsWith(needle);
  return haystack.includes(needle);
}

/**
 * Evaluates a single `pulse_bank_recon_rules` row against a bank transaction.
 * @param {any} tx
 * @param {any} rule
 * @returns {boolean}
 */
export function matchesBankReconRule(tx, rule) {
  if (!tx || !rule || rule.is_active === false) return false;

  const dir = String(rule.direction || "any").trim().toLowerCase();
  const accountMatch = normalizeRuleText(rule.account_name_match);
  const payeeMode = String(rule.payee_match_mode || "contains").trim().toLowerCase();
  const payeePattern = normalizeRuleText(rule.payee_pattern);
  const refMode = String(rule.reference_match_mode || "any").trim().toLowerCase();
  const refPattern = normalizeRuleText(rule.reference_pattern);
  const particularsPattern = normalizeRuleText(rule.particulars_pattern);

  const hasAmtMin = rule.amount_min !== null && rule.amount_min !== undefined && String(rule.amount_min).trim() !== "";
  const hasAmtMax = rule.amount_max !== null && rule.amount_max !== undefined && String(rule.amount_max).trim() !== "";
  const hasDayMin = rule.day_of_month_min !== null && rule.day_of_month_min !== undefined && String(rule.day_of_month_min).trim() !== "";
  const hasDayMax = rule.day_of_month_max !== null && rule.day_of_month_max !== undefined && String(rule.day_of_month_max).trim() !== "";
  const isHmrcRefMode = refMode === "hmrc_vat" || refMode === "hmrc_paye" || refMode === "hmrc_corp_tax";

  // Guard: require at least one non-trivial criterion so blank rules cannot hijack everything.
  const hasCriterion = Boolean(
    dir !== "any" ||
      accountMatch ||
      (payeeMode !== "any" && payeePattern) ||
      isHmrcRefMode ||
      (refMode !== "any" && refPattern) ||
      particularsPattern ||
      hasAmtMin ||
      hasAmtMax ||
      hasDayMin ||
      hasDayMax
  );
  if (!hasCriterion) return false;

  const signedAmt = getTxSignedAmountSafe(tx);
  const absAmt = Math.abs(signedAmt);
  if (dir === "outflow" && !(signedAmt < -0.004)) return false;
  if (dir === "inflow" && !(signedAmt > 0.004)) return false;

  // Direction safety when rule leaves direction='any' and sets single Revenue category.
  if (
    dir === "any" &&
    String(rule.action_mode || "single").toLowerCase() === "single" &&
    String(rule.target_cash_category || "").trim() === "Revenue" &&
    signedAmt < -0.004
  ) {
    return false;
  }

  if (accountMatch) {
    const txAcc = normalizeRuleText(tx.accountName ?? tx.account_name);
    if (!txAcc.includes(accountMatch)) return false;
  }

  if (payeeMode !== "any" && payeePattern) {
    const txPayee = normalizeRuleText(tx.payee || tx.particulars);
    if (!matchStringMode_(txPayee, payeePattern, payeeMode)) return false;
  }

  if (isHmrcRefMode) {
    const hmrc = detectHmrcTaxReference(tx);
    if (!hmrc || hmrc.taxKind !== refMode) return false;
  } else if (refMode !== "any" && refPattern) {
    const txRef =
      refMode === "contains"
        ? normalizeRuleText(`${tx.reference || ""} ${tx.particulars || ""}`)
        : normalizeRuleText(tx.reference || "");
    if (!matchStringMode_(txRef, refPattern, refMode)) return false;
  }

  if (particularsPattern) {
    const txPart = normalizeRuleText(`${tx.particulars || ""} ${tx.payee || ""}`);
    if (!txPart.includes(particularsPattern)) return false;
  }

  if (hasAmtMin) {
    const minVal = Number(rule.amount_min);
    if (Number.isFinite(minVal) && absAmt + 0.004 < minVal) return false;
  }
  if (hasAmtMax) {
    const maxVal = Number(rule.amount_max);
    if (Number.isFinite(maxVal) && absAmt - 0.004 > maxVal) return false;
  }

  if (hasDayMin || hasDayMax) {
    const day = extractTxnDayOfMonth(tx.date ?? tx.txn_date);
    if (day === null) return false;
    if (hasDayMin) {
      const dMin = Number(rule.day_of_month_min);
      if (Number.isFinite(dMin) && day < dMin) return false;
    }
    if (hasDayMax) {
      const dMax = Number(rule.day_of_month_max);
      if (Number.isFinite(dMax) && day > dMax) return false;
    }
  }

  return true;
}

/**
 * Evaluates ordered active `pulse_bank_recon_rules` against a bank transaction.
 * @param {any} tx
 * @param {any[]} rules
 * @returns {any | null}
 */
export function evaluateBankReconRules(tx, rules = []) {
  if (!tx || !Array.isArray(rules) || rules.length === 0) return null;
  const sorted = [...rules]
    .filter((r) => r && r.is_active !== false)
    .sort((a, b) => {
      const pa = Number.isFinite(Number(a.priority)) ? Number(a.priority) : 100;
      const pb = Number.isFinite(Number(b.priority)) ? Number(b.priority) : 100;
      if (pa !== pb) return pa - pb;
      const ca = String(a.created_at || "");
      const cb = String(b.created_at || "");
      if (ca !== cb) return ca.localeCompare(cb);
      return String(a.id || "").localeCompare(String(b.id || ""));
    });

  const signedAmt = getTxSignedAmountSafe(tx);
  for (const rule of sorted) {
    if (!matchesBankReconRule(tx, rule)) continue;
    const actionMode = String(rule.action_mode || "single").trim().toLowerCase();
    if (actionMode === "split") {
      const expanded = expandSplitTemplateForSignedAmount(signedAmt, rule.split_template || []);
      if (!expanded) continue;
      if (expanded.length === 1) {
        const single = expanded[0];
        return {
          matched: true,
          rule,
          ruleId: rule.id || null,
          ruleName: String(rule.rule_name || "Rule"),
          category: String(single.cash_category || "").trim(),
          plCategory: String(single.pl_category || "").trim(),
          vatApplies: String(single.vat_applies || "").trim(),
          splits: null,
          confidence: 1.0,
          reason: `Rule: ${rule.rule_name || "Split"} (collapsed single leg)`,
          provenance: "rule_split_collapsed",
        };
      }
      return {
        matched: true,
        rule,
        ruleId: rule.id || null,
        ruleName: String(rule.rule_name || "Rule"),
        category: SPLIT_RECON_CATEGORY,
        plCategory: "",
        vatApplies: "",
        splits: expanded,
        confidence: 1.0,
        reason: `Rule: ${rule.rule_name || "Split"} (split)`,
        provenance: "rule_split",
      };
    }

    const targetCat = String(rule.target_cash_category || "").trim();
    if (!targetCat) continue;
    return {
      matched: true,
      rule,
      ruleId: rule.id || null,
      ruleName: String(rule.rule_name || "Rule"),
      category: targetCat,
      plCategory: String(rule.target_pl_category || "").trim(),
      vatApplies: String(rule.target_vat_applies || "").trim(),
      splits: null,
      confidence: 1.0,
      reason: `Rule: ${rule.rule_name || targetCat}`,
      provenance: "rule",
    };
  }

  return null;
}

/**
 * Helper to create composite lookup key inside `learningMap`.
 * @param {string} kind
 * @param {string} direction
 * @param {string} accountName
 * @param {string} pattern
 * @returns {string}
 */
export function buildContextualMapKey(kind, direction, accountName, pattern) {
  return `__ctx__::${kind}::${direction}::${accountName || ""}::${pattern}`;
}

/**
 * Builds contextual phrase + P&L/VAT learning rows across up to 12 completed months
 * with exponential recency weighting (`0.88 ^ mIdx`).
 *
 * @param {Object} params
 * @param {string} params.clientId
 * @param {string} params.clientName
 * @param {string[]} params.completedMonthKeys
 * @param {any[]} [params.reconciledItems=[]]
 * @param {any[]} [params.unreconciledItems=[]]
 * @param {readonly string[]} [params.validCategories=DEFAULT_VALID_RECON_CATEGORIES]
 * @param {number} [params.maxMonths=MAX_CONTEXTUAL_MONTHS]
 * @param {number} [params.decayFactor=CONTEXTUAL_RECENCY_DECAY]
 * @param {string} [params.nowIso]
 * @returns {any[]}
 */
export function buildContextualLearningRows({
  clientId,
  clientName,
  completedMonthKeys = [],
  reconciledItems = [],
  unreconciledItems = [],
  validCategories = DEFAULT_VALID_RECON_CATEGORIES,
  maxMonths = MAX_CONTEXTUAL_MONTHS,
  decayFactor = CONTEXTUAL_RECENCY_DECAY,
  nowIso = new Date().toISOString(),
}) {
  const validSet = new Set(validCategories || DEFAULT_VALID_RECON_CATEGORIES);
  const validLowerMap = new Map(
    (validCategories || DEFAULT_VALID_RECON_CATEGORIES).map((c) => [c.toLowerCase(), c])
  );
  const sortedMonths = [...new Set((completedMonthKeys || []).filter((m) => /^\d{4}$/.test(String(m || ""))))]
    .sort((a, b) => String(b).localeCompare(String(a)))
    .slice(0, maxMonths);

  const monthWeight = new Map();
  sortedMonths.forEach((m, idx) => {
    monthWeight.set(m, Math.pow(decayFactor, idx));
  });

  /**
   * bucketKey -> { kind, direction, accountName, pattern, count, totalWeight, cats: Map, pls: Map, vatYes: number, vatNo: number }
   */
  const buckets = new Map();
  const getBucket_ = (kind, direction, accountName, pattern) => {
    const k = `${kind}::${direction}::${accountName}::${pattern}`;
    if (!buckets.has(k)) {
      buckets.set(k, {
        kind,
        direction,
        accountName,
        pattern,
        count: 0,
        totalWeight: 0,
        catWeights: new Map(),
        plWeights: new Map(),
        vatYesWeight: 0,
        vatNoWeight: 0,
      });
    }
    return buckets.get(k);
  };

  const recordObs_ = (kind, direction, accountName, pattern, weight, { cat = "", plCat = "", vatApplies = "" }) => {
    const b = getBucket_(kind, direction, accountName, pattern);
    b.count += 1;
    if (cat) {
      b.totalWeight += weight;
      b.catWeights.set(cat, (b.catWeights.get(cat) || 0) + weight);
    }
    if (plCat) {
      b.plWeights.set(plCat, (b.plWeights.get(plCat) || 0) + weight);
    }
    const vatLower = String(vatApplies || "").trim().toLowerCase();
    if (vatLower === "yes") b.vatYesWeight += weight;
    else if (vatLower === "no") b.vatNoWeight += weight;
  };

  const getItemStr_ = (typed, rawVal) => String(typed !== undefined && typed !== null && typed !== "" ? typed : rawVal ?? "").trim();

  for (const it of reconciledItems || []) {
    const mk = String(it?.month_key || "").trim();
    if (!monthWeight.has(mk)) continue;
    if (it.item_type && it.item_type !== "reconciled") continue;
    const raw = Array.isArray(it.raw_row) ? it.raw_row : [];
    const cat = getItemStr_(it.category, raw.length > 16 ? raw[16] : "");
    if (!cat || isSplitReconCategory(cat) || !validSet.has(cat)) continue;

    const rawOut = raw.length > 8 && raw[8] !== "" && raw[8] !== undefined ? parseMoneySafe(raw[8]) : 0;
    const rawIn = raw.length > 9 && raw[9] !== "" && raw[9] !== undefined ? parseMoneySafe(raw[9]) : 0;
    const outVal = it.out_amount !== undefined && it.out_amount !== null && Number(it.out_amount) !== 0 ? Math.abs(Number(it.out_amount)) : Math.abs(rawOut);
    const inVal = it.in_amount !== undefined && it.in_amount !== null && Number(it.in_amount) !== 0 ? Math.abs(Number(it.in_amount)) : Math.abs(rawIn);
    if (outVal === 0 && inVal === 0) continue;

    const isOutflow = outVal > 0 && inVal === 0;
    const isInflow = inVal > 0 && outVal === 0;
    if (isOutflow && cat === "Revenue") continue;
    if (isInflow && !VALID_INFLOW_LEARN_CATS.has(cat)) continue;
    const direction = isInflow ? "inflow" : "outflow";

    const payee = getItemStr_(it.payee, raw[3]);
    const particulars = getItemStr_(it.particulars, raw[4]);
    const ref = `${getItemStr_(it.reference, raw[6])} ${raw[5] || ""}`.trim();
    const account = getItemStr_(it.account_name, raw[2]);

    const payeeKey = normalizeCompactEntityKey(payee || particulars);
    if (!payeeKey || payeeKey.length < 3 || PROTOTYPE_KEYS.has(payeeKey)) continue;
    const accountKey = normalizeCompactEntityKey(account);
    const refKey = extractReferencePrefixKey(ref);
    const w = monthWeight.get(mk) || 0.25;

    if (accountKey) {
      recordObs_("payee_account_dir", direction, accountKey, `pa:${payeeKey}`, w, { cat });
    }
    if (refKey) {
      recordObs_("payee_ref_dir", direction, "", `pr:${payeeKey}|${refKey}`, w, { cat });
    }
    recordObs_("payee_dir", direction, "", `pd:${payeeKey}`, w, { cat });
  }

  for (const it of unreconciledItems || []) {
    const mk = String(it?.month_key || "").trim();
    if (!monthWeight.has(mk)) continue;
    if (it.item_type && it.item_type !== "unreconciled") continue;
    const raw = Array.isArray(it.raw_row) ? it.raw_row : [];
    const rawCat = getItemStr_(it.category, raw[9]);
    if (!rawCat || isSplitReconCategory(rawCat)) continue;

    const outVal = Math.abs(Number(it.out_amount) || 0);
    const inVal = Math.abs(Number(it.in_amount) || 0);
    if (outVal === 0 && inVal === 0) continue;
    const direction = inVal > outVal ? "inflow" : "outflow";

    const canonicalCashCat = validLowerMap.get(rawCat.toLowerCase()) || "";
    const plCat = canonicalCashCat ? "" : rawCat;
    const catForLearning = canonicalCashCat || (direction === "outflow" ? "Outgoings" : "");
    const vatApplies = getItemStr_(it.vat_applies, raw[10]);

    const payee = getItemStr_(it.payee, raw[3]);
    const particulars = getItemStr_(it.particulars, raw[4]);
    const account = getItemStr_(it.account_name, raw[0]);
    const payeeKey = normalizeCompactEntityKey(payee || particulars);
    if (!payeeKey || payeeKey.length < 3 || PROTOTYPE_KEYS.has(payeeKey)) continue;
    const accountKey = normalizeCompactEntityKey(account);
    const w = monthWeight.get(mk) || 0.25;

    if (accountKey && (plCat || catForLearning)) {
      recordObs_("payee_account_dir", direction, accountKey, `pa:${payeeKey}`, w, {
        cat: plCat ? "" : catForLearning,
        plCat,
        vatApplies,
      });
    }
    if (plCat || catForLearning) {
      recordObs_("payee_dir", direction, "", `pd:${payeeKey}`, w, {
        cat: plCat ? "" : catForLearning,
        plCat,
        vatApplies,
      });
    }
  }

  const rows = [];
  for (const b of buckets.values()) {
    const minProb = b.kind === "payee_dir" ? 0.65 : 0.68;
    let bestCat = "";
    let bestCatW = 0;
    for (const [cat, cw] of b.catWeights.entries()) {
      if (cw > bestCatW) {
        bestCatW = cw;
        bestCat = cat;
      }
    }

    let bestPl = "";
    let bestPlW = 0;
    let totalPlW = 0;
    for (const [pl, pw] of b.plWeights.entries()) {
      totalPlW += pw;
      if (pw > bestPlW) {
        bestPlW = pw;
        bestPl = pl;
      }
    }
    const resolvedPl = bestPl && totalPlW > 0 && bestPlW / totalPlW >= 0.6 ? bestPl : "";

    const totalVatW = b.vatYesWeight + b.vatNoWeight;
    const resolvedVat =
      totalVatW > 0
        ? b.vatYesWeight / totalVatW >= 0.6
          ? "Yes"
          : b.vatNoWeight / totalVatW >= 0.6
            ? "No"
            : ""
        : "";

    if (bestCat && b.totalWeight > 0 && b.count >= 2) {
      const prob = bestCatW / b.totalWeight;
      if (prob >= minProb) {
        rows.push({
          client_id: clientId,
          client_name: clientName,
          pattern_kind: b.kind,
          direction: b.direction,
          account_name: b.accountName,
          match_pattern: b.pattern,
          category: bestCat,
          pl_category: resolvedPl,
          vat_applies: resolvedVat,
          confidence_count: Math.max(1, Math.round(bestCatW * 10) / 10 >= 1 ? Math.round(bestCatW) : 1),
          total_occurrences: b.count,
          probability: Math.round(prob * 10000) / 10000,
          updated_at: nowIso,
        });
      }
    } else if (resolvedPl && b.count >= 1) {
      const plProb = totalPlW > 0 ? bestPlW / totalPlW : 1;
      rows.push({
        client_id: clientId,
        client_name: clientName,
        pattern_kind: b.kind,
        direction: b.direction,
        account_name: b.accountName,
        match_pattern: b.pattern,
        category: "Outgoings",
        pl_category: resolvedPl,
        vat_applies: resolvedVat,
        confidence_count: Math.max(1, Math.round(bestPlW)),
        total_occurrences: b.count,
        probability: Math.round(plProb * 10000) / 10000,
        updated_at: nowIso,
      });
    }
  }

  return rows;
}

/**
 * Indexes `bank_recon_learning_map` rows and optional explicit rules into a
 * backward-compatible Map (`map.get(word)` still works for token callers!).
 * @param {any[]} [rows=[]]
 * @param {any[]} [rules=[]]
 * @returns {Map<string, any> & { __explicitRules?: any[], __hasContextual?: boolean }}
 */
export function indexLearningRowsIntoMap(rows = [], rules = []) {
  /** @type {Map<string, any> & { __explicitRules?: any[], __hasContextual?: boolean }} */
  const map = new Map();
  let hasContextual = false;

  for (const r of rows || []) {
    if (!r || !r.match_pattern) continue;
    const kind = String(r.pattern_kind || "token").trim() || "token";
    const entry = {
      category: r.category,
      probability: Number(r.probability) || 1,
      patternKind: kind,
      direction: String(r.direction || "any"),
      accountName: String(r.account_name || ""),
      plCategory: String(r.pl_category || ""),
      vatApplies: String(r.vat_applies || ""),
      totalOccurrences: Number(r.total_occurrences) || 1,
    };
    if (kind === "token") {
      map.set(r.match_pattern, entry);
    } else {
      hasContextual = true;
      const ck = buildContextualMapKey(kind, entry.direction, entry.accountName, r.match_pattern);
      map.set(ck, entry);
    }
  }

  map.__explicitRules = Array.isArray(rules) ? rules : [];
  map.__hasContextual = hasContextual;
  return map;
}

/**
 * Looks up the highest-specificity contextual phrase match for `tx`.
 * Priority: `payee_account_dir` > `payee_ref_dir` > `payee_dir`.
 * @param {any} tx
 * @param {Map<string, any>} learningMap
 * @returns {{ category: string, plCategory: string, vatApplies: string, confidence: number, reason: string, provenance: string } | null}
 */
export function lookupContextualLearningMatch(tx, learningMap) {
  if (!tx || !(learningMap instanceof Map) || !Object.getOwnPropertyDescriptor(learningMap, "__hasContextual")?.value) {
    return null;
  }

  const signedAmt = getTxSignedAmountSafe(tx);
  const direction = signedAmt > 0.004 ? "inflow" : "outflow";
  const isOutflow = direction === "outflow";
  const isInflow = direction === "inflow";

  const payeeKey = normalizeCompactEntityKey(tx.payee || tx.particulars);
  if (!payeeKey || payeeKey.length < 3) return null;
  const accountKey = normalizeCompactEntityKey(tx.accountName ?? tx.account_name);
  const refKey = extractReferencePrefixKey(tx.reference || "");

  const candidates = [];
  if (accountKey) {
    candidates.push({
      key: buildContextualMapKey("payee_account_dir", direction, accountKey, `pa:${payeeKey}`),
      label: "Learned: Payee + account",
      provenance: "learned_payee_account",
      minProb: 0.68,
    });
  }
  if (refKey) {
    candidates.push({
      key: buildContextualMapKey("payee_ref_dir", direction, "", `pr:${payeeKey}|${refKey}`),
      label: "Learned: Payee + ref",
      provenance: "learned_payee_ref",
      minProb: 0.68,
    });
  }
  candidates.push({
    key: buildContextualMapKey("payee_dir", direction, "", `pd:${payeeKey}`),
    label: "Learned: Payee",
    provenance: "learned_payee",
    minProb: 0.65,
  });

  for (const c of candidates) {
    const hit = learningMap.get(c.key);
    if (!hit || !hit.category) continue;
    if (isOutflow && hit.category === "Revenue") continue;
    if (isInflow && !VALID_INFLOW_LEARN_CATS.has(hit.category)) continue;
    const prob = Number(hit.probability) || 0;
    if (prob < c.minProb) continue;
    return {
      category: hit.category,
      plCategory: hit.plCategory || "",
      vatApplies: hit.vatApplies || "",
      confidence: prob,
      reason: `${c.label} (${Math.round(prob * 100)}%)`,
      provenance: c.provenance,
    };
  }

  return null;
}

/**
 * Formats a compact human-readable summary of a `pulse_bank_recon_rules` row.
 * @param {any} rule
 * @returns {string}
 */
export function summarizeBankReconRuleConditions(rule) {
  if (!rule || typeof rule !== "object") return "";
  const parts = [];
  if (rule.direction === "outflow") parts.push("Money out");
  else if (rule.direction === "inflow") parts.push("Money in");
  if (rule.account_name_match) parts.push(`Account: ${rule.account_name_match}`);
  if (rule.payee_match_mode && rule.payee_match_mode !== "any" && rule.payee_pattern) {
    const verb =
      rule.payee_match_mode === "exact"
        ? "is"
        : rule.payee_match_mode === "prefix"
          ? "starts with"
          : "contains";
    parts.push(`Payee ${verb} "${rule.payee_pattern}"`);
  }
  if (rule.reference_match_mode === "hmrc_vat") parts.push("Ref: HMRC VAT");
  else if (rule.reference_match_mode === "hmrc_paye") parts.push("Ref: HMRC PAYE");
  else if (rule.reference_match_mode === "hmrc_corp_tax") parts.push("Ref: HMRC Corp tax");
  else if (rule.reference_match_mode && rule.reference_match_mode !== "any" && rule.reference_pattern) {
    parts.push(`Ref ${rule.reference_match_mode} "${rule.reference_pattern}"`);
  }
  if (rule.particulars_pattern) parts.push(`Description contains "${rule.particulars_pattern}"`);
  if (rule.amount_min !== null && rule.amount_min !== undefined && String(rule.amount_min) !== "") {
    parts.push(`Min £${Number(rule.amount_min).toFixed(2)}`);
  }
  if (rule.amount_max !== null && rule.amount_max !== undefined && String(rule.amount_max) !== "") {
    parts.push(`Max £${Number(rule.amount_max).toFixed(2)}`);
  }
  if (rule.day_of_month_min || rule.day_of_month_max) {
    const dMin = rule.day_of_month_min || 1;
    const dMax = rule.day_of_month_max || 31;
    parts.push(`Day ${dMin}–${dMax}`);
  }
  return parts.join(" · ") || "No conditions";
}
