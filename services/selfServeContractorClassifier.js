/**
 * Pure deterministic classifier identifying contractor/freelancer nominal accounts
 * from a tenant's Chart of Accounts and P&L categories for Tier 1 self-serve onboarding.
 * Strictly excludes PAYE staff payroll, directors, overhead professional fees, and revenue.
 */

const CONTRACTOR_MATCH_RE =
  /\b(sub-?contractors?|freelancers?|freelance(?:\s+work|\s+costs?|\s+staff|\s+design|\s+dev(?:elopers?)?)?|contractors?|contract\s+(?:staff|labour|labor|costs?)|outsourced\s+(?:delivery|staff|services?|work|labour|labor)|external\s+(?:contractors?|freelancers?|developers?|designers?|delivery)|associates?)\b/i;

const CONTRACTOR_EXCLUDE_RE =
  /\b(salaries|salary|wages|employers?\s*'?s?\s*ni|employers?\s*'?s?\s*nic|national\s+insurance|pension|directors?|staff\s+(?:welfare|training|entertainment)|recruitment|accountancy|accounting|bookkeeping|audit|legal|solicitors?|insurance|bank\s+fees?|stripe\s+fees?|software|hosting|subscriptions?|rent|rates|travel|marketing|advertising|depreciation|amortisation|amortization|corporation\s+tax|dividends?|sales|revenue|income|turnover|fees?\s+received|recharges?|rebills?|billable\s+expenses?\s+income)\b/i;

const AMBIGUOUS_DIRECT_COST_RE =
  /\b(direct\s+(?:costs?|delivery|expenses?)|cost\s+of\s+(?:sales|goods\s+sold)|production\s+costs?|external\s+(?:partners?|costs?|support)|third[\s-]*party\s+(?:costs?|suppliers?)|delivery\s+costs?|agency\s+costs?)\b/i;

/**
 * Normalizes a Chart of Accounts entry (string or object) into a display label.
 * @param {string | { name?: string, code?: string, type?: string, accountType?: string }} entry
 */
function extractAccountLabel_(entry) {
  if (typeof entry === "string") return { label: entry.trim(), type: "" };
  if (!entry || typeof entry !== "object") return { label: "", type: "" };
  const code = String(entry.code || "").trim();
  const name = String(entry.name || "").trim();
  const type = String(entry.accountType || entry.type || "").trim().toUpperCase();
  const label = name ? (code && !name.startsWith(code) ? `${code} - ${name}` : name) : "";
  return { label, type };
}

function isRevenueType_(rawType) {
  return ["REVENUE", "INCOME", "SALES", "OTHERINCOME", "OTHER INCOME"].includes(rawType);
}

/**
 * Classifies contractor/freelancer nominal accounts (capped at 19 slots matching Pulse's
 * manual contractor tracking list) and flags ambiguous Cost of Sales lines for Tier 2 review.
 *
 * @param {Array<string | { name?: string, code?: string, type?: string, accountType?: string }>} chartOfAccounts
 * @param {Array<string>} [plCategories]
 */
export function detectContractorCoaAccounts(chartOfAccounts = [], plCategories = []) {
  const seen = new Set();
  const matchedAccounts = [];
  const ambiguousDirectCostAccounts = [];

  const candidates = [
    ...(Array.isArray(chartOfAccounts) ? chartOfAccounts : []),
    ...(Array.isArray(plCategories) ? plCategories : []),
  ];

  for (const raw of candidates) {
    const { label, type } = extractAccountLabel_(raw);
    if (!label) continue;
    const key = label.toLowerCase();
    if (seen.has(key)) continue;
    seen.add(key);

    if (isRevenueType_(type)) continue;

    const withoutCode = label.replace(/^\d+[\s\-_:]+/, "").trim();
    if (CONTRACTOR_EXCLUDE_RE.test(withoutCode) || CONTRACTOR_EXCLUDE_RE.test(label)) {
      continue;
    }

    if (CONTRACTOR_MATCH_RE.test(withoutCode) || CONTRACTOR_MATCH_RE.test(label)) {
      if (matchedAccounts.length < 19) {
        matchedAccounts.push(label);
      }
      continue;
    }

    if (
      type === "DIRECTCOSTS" ||
      type === "COST OF GOODS SOLD" ||
      AMBIGUOUS_DIRECT_COST_RE.test(withoutCode) ||
      AMBIGUOUS_DIRECT_COST_RE.test(label)
    ) {
      if (ambiguousDirectCostAccounts.length < 25) {
        ambiguousDirectCostAccounts.push(label);
      }
    }
  }

  return {
    matchedAccounts,
    ambiguousDirectCostAccounts,
    confidence:
      matchedAccounts.length > 0
        ? "high"
        : ambiguousDirectCostAccounts.length > 0
          ? "medium"
          : "none",
  };
}
