// @ts-check
/**
 * ============================================================================
 * PURE MATCHING & TRIAGE LEARNING ENGINE (BROWSER-SAFE)
 * ============================================================================
 * Shared pure-JS normalization, bundle compilation, tier computation, and
 * affinity evaluators across Domains A-D:
 *   - A: invoice_contact_to_client
 *   - B: supplier_to_contractor
 *   - C: supplier_to_destination, supplier_to_job_target,
 *        supplier_phrase_to_target
 *   - D: invoice_line_to_target, party_vat_default, recurring_alert_ignore
 *
 * Strictly side-effect-free and browser-safe (zero DB/server imports, zero
 * dynamic RegExp compilation on untrusted input, prototype-safe maps).
 * ============================================================================
 */

import { sanitizeSpreadsheetTerms } from "./helpers.js";

export const AFFINITY_KINDS = Object.freeze({
  INVOICE_CONTACT_TO_CLIENT: "invoice_contact_to_client",
  SUPPLIER_TO_CONTRACTOR: "supplier_to_contractor",
  SUPPLIER_TO_DESTINATION: "supplier_to_destination",
  SUPPLIER_TO_JOB_TARGET: "supplier_to_job_target",
  SUPPLIER_PHRASE_TO_TARGET: "supplier_phrase_to_target",
  INVOICE_LINE_TO_TARGET: "invoice_line_to_target",
  PARTY_VAT_DEFAULT: "party_vat_default",
  RECURRING_ALERT_IGNORE: "recurring_alert_ignore",
});

export const TARGET_KINDS = Object.freeze({
  PULSE_CLIENT: "pulse_client",
  OUTGOING_CONTRACTOR: "outgoing_contractor",
  EXPENSE_DESTINATION: "expense_destination",
  RETAINER_SERIES: "retainer_series",
  VAR_RETAINER_SERIES: "var_retainer_series",
  PULSE_CLIENT_JOB: "pulse_client_job",
  VAT_APPLICABLE: "vat_applicable",
  IGNORE_POLICY: "ignore_policy",
});

export const ALL_AFFINITY_KINDS = Object.freeze(Object.values(AFFINITY_KINDS));
export const ALL_TARGET_KINDS = Object.freeze(Object.values(TARGET_KINDS));

const PROTOTYPE_KEYS = new Set(["__proto__", "constructor", "prototype"]);

const LEGAL_SUFFIX_WORDS = new Set([
  "ltd", "limited", "inc", "incorporated", "llp", "llc", "plc",
  "gmbh", "sarl", "sas", "bv", "nv", "ab", "ag", "pty",
  "corp", "corporation", "company", "co", "holdings", "holding",
  "group", "uk", "usa", "intl", "international", "the",
]);

const NOISE_CONTEXT_WORDS = new Set([
  "the", "a", "an", "and", "or", "of", "for", "with", "at", "by", "in", "on", "to", "from",
  "jan", "feb", "mar", "apr", "may", "jun", "jul", "aug", "sep", "sept", "oct", "nov", "dec",
  "january", "february", "march", "april", "june", "july", "august", "september",
  "october", "november", "december",
  "q1", "q2", "q3", "q4", "fy",
  "bill", "invoice", "inv", "ref", "po", "hours", "hour", "hrs", "hr", "days", "day",
  "rate", "work", "services", "service", "fee", "fees", "monthly", "weekly", "daily",
  "final", "part", "instalment", "installment", "balance", "payment", "retainer",
  "delivery", "support", "freelance", "contract", "contractor", "additional", "extra",
  "st", "nd", "rd", "th",
]);

const MONTH_WORDS_RE =
  /\b(?:jan(?:uary)?|feb(?:ruary)?|mar(?:ch)?|apr(?:il)?|may|jun(?:e)?|jul(?:y)?|aug(?:ust)?|sep(?:t(?:ember)?)?|oct(?:ober)?|nov(?:ember)?|dec(?:ember)?)\b/gi;
const YEAR_RE = /\b20\d{2}\b/g;
const DATE_DMY_TEXT_RE = /\b\d{1,2}(?:st|nd|rd|th)?[\s/-]+(?:jan|feb|mar|apr|may|jun|jul|aug|sep|sept|oct|nov|dec)[a-z]*(?:[\s/-]+\d{2,4})?\b/gi;
const DATE_NUMERIC_RE = /\b\d{1,4}[/-]\d{1,2}(?:[/-]\d{1,4})?\b/g;
const INSTALMENT_RE = /\b(?:instalment|installment|part|milestone|tranche)\s+\d+(?:\s+of\s+\d+)?\b/gi;
const HOURS_DAYS_RE = /\b\d+(?:\.\d+)?\s*(?:hours?|hrs?|days?|x)\b/gi;
const PO_INV_NUM_RE = /\b(?:po|inv|ref|no|bill)[\s:#-]{0,4}([a-z0-9-]{1,32})\b/gi;
const LONG_DIGITS_RE = /\b\d{3,}\b/g;
const PLACEHOLDER_PARTY_KEYS = new Set(["unknown", "no reference", "blank", "n a", "na", "tbc", "none", "no client name", "no client"]);
const NON_CODE_PREFIXES = new Set([
  "PO", "INV", "REF", "NO", "FY", "CN", "CR", "GB", "UK", "US", "VAT", "PAYE",
  "JAN", "FEB", "MAR", "APR", "MAY", "JUN", "JUL", "AUG", "SEP", "SEPT", "OCT", "NOV", "DEC",
  "Q1", "Q2", "Q3", "Q4", "BILL", "TX", "TXN", "EXP", "DOC", "INC", "IN", "OC",
]);

function stripPoInvTokens_(text) {
  return String(text || "").replace(PO_INV_NUM_RE, (full, tok) => (/\d/.test(tok) ? " " : full));
}

function hasTokenBoundaryMatch_(haystack, needle) {
  if (!haystack || !needle) return false;
  const h = ` ${haystack} `;
  const n = ` ${needle} `;
  return h.includes(n);
}

/**
 * Checks whether smart matching & learning is enabled for a tenant.
 * Default is ON (`true`) unless explicitly set to `false` or `"No"`.
 * @param {any} tkiOrAutoCfg
 * @returns {boolean}
 */
export function isSmartMatchingEnabled(tkiOrAutoCfg) {
  if (!tkiOrAutoCfg || typeof tkiOrAutoCfg !== "object") return true;
  const raw =
    tkiOrAutoCfg.automation_config && typeof tkiOrAutoCfg.automation_config === "object"
      ? tkiOrAutoCfg.automation_config.smartMatchingEnabled
      : tkiOrAutoCfg.smartMatchingEnabled;
  if (raw === undefined || raw === null || raw === "") return true;
  if (typeof raw === "boolean") return raw;
  const s = String(raw).trim().toLowerCase();
  if (s === "false" || s === "no" || s === "off" || s === "0") return false;
  return true;
}

/**
 * Normalizes a party name (accounting contact, Pulse client, supplier, contractor)
 * into a canonical, stable lookup key.
 * Strips parenthetical tags, trailing multi-space tags (e.g. "Hayley Goodlich   ANRPR freelance"),
 * punctuation, and legal suffixes.
 * @param {any} raw
 * @returns {string}
 */
export function normalizeLearningPartyKey(raw) {
  let s = String(raw ?? "").trim();
  if (!s) return "";
  // Strip trailing annotations after 2+ spaces (e.g. "Hayley Goodlich   ANRPR freelance")
  const multiSpaceParts = s.split(/\s{2,}/);
  if (multiSpaceParts[0] && multiSpaceParts[0].trim().length >= 3) {
    s = multiSpaceParts[0].trim();
  }
  // Remove leading/inline parenthetical notes if there is text before them
  const parenIdx = s.indexOf("(");
  if (parenIdx > 0) {
    const beforeParen = s.slice(0, parenIdx).trim();
    if (beforeParen.length >= 2) s = beforeParen;
  }
  // Also strip " - ref:" / trailing "ref:"
  const refIdx = s.toLowerCase().indexOf(" ref:");
  if (refIdx > 2) s = s.slice(0, refIdx).trim();

  const cleaned = s
    .toLowerCase()
    .replace(/['’`"]/g, "")
    .replace(/&/g, " and ")
    .replace(/[^a-z0-9\s]/g, " ")
    .replace(/\s+/g, " ")
    .trim();
  if (!cleaned) return "";

  const tokens = cleaned.split(" ").filter(Boolean);
  const filtered = tokens.filter((t) => !LEGAL_SUFFIX_WORDS.has(t));
  const finalStr = (filtered.length > 0 ? filtered : tokens).join(" ").trim().slice(0, 120);
  if (PLACEHOLDER_PARTY_KEYS.has(cleaned) || PLACEHOLDER_PARTY_KEYS.has(finalStr)) return "";
  return finalStr;
}

/**
 * Normalizes a short series/client/phrase token key safely.
 * @param {any} raw
 * @param {number} [maxLen=120]
 * @returns {string}
 */
export function normalizeSimpleKey(raw, maxLen = 120) {
  return String(raw ?? "")
    .toLowerCase()
    .replace(/['’`"]/g, "")
    .replace(/&/g, " and ")
    .replace(/[^a-z0-9\s]/g, " ")
    .replace(/\s+/g, " ")
    .trim()
    .slice(0, maxLen);
}

function normalizeBracketContextPhrase_(rawText) {
  const innerRaw = String(rawText ?? "").trim();
  if (!innerRaw) return "";
  const stripped = stripPoInvTokens_(innerRaw
    .replace(DATE_DMY_TEXT_RE, " ")
    .replace(DATE_NUMERIC_RE, " ")
    .replace(HOURS_DAYS_RE, " ")
    .replace(MONTH_WORDS_RE, " ")
    .replace(YEAR_RE, " "));
  const normTokens = normalizeSimpleKey(stripped, 200)
    .split(" ")
    .filter((t) => t.length >= 2 && !NOISE_CONTEXT_WORDS.has(t) && !/^\d+$/.test(t));
  if (normTokens.length === 0) return "";
  const compactPhrase = normTokens.slice(0, 4).join(" ");
  return compactPhrase.length >= 3 ? compactPhrase : "";
}

/**
 * Normalizes an explicit `supplier_phrase_to_target` rule input (e.g. "SEO retainer",
 * "Channel 4", "The Body Shop", or "YG-2607") into the exact `context_key` matched
 * at runtime by `extractSupplierStemAndContext`.
 * @param {any} rawContextDisplay
 * @returns {string}
 */
export function normalizeSupplierContextRuleKey(rawContextDisplay) {
  const s = String(rawContextDisplay ?? "").slice(0, 300).trim();
  if (!s) return "";
  const uuidStripped = s.replace(/\b[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\b/gi, " ");
  const codeRe = /\b([A-Za-z]{2,5})[-_](\d{2,6})(?:[-_](\d{1,4}))?\b/g;
  let cm;
  while ((cm = codeRe.exec(uuidStripped)) !== null) {
    const pfxUpper = cm[1].toUpperCase();
    const numPart = cm[2] || "";
    const trailingChar = uuidStripped[cm.index + cm[0].length] || "";
    if (trailingChar === "-" || trailingChar === "_") continue;
    if (/^20\d{2}$/.test(numPart) && !cm[3]) continue;
    if (NON_CODE_PREFIXES.has(pfxUpper)) continue;
    return `prefix:${pfxUpper.toLowerCase()}`;
  }
  const compactPhrase = normalizeBracketContextPhrase_(s);
  if (!compactPhrase) return "";
  const key = `phrase:${compactPhrase}`.slice(0, 100);
  return PROTOTYPE_KEYS.has(key) ? "" : key;
}

/**
 * Extracts clean supplier stem, meaningful bracketed/context phrases, and
 * deterministic ticket/project code prefixes (e.g. "YG2607-09" -> "prefix:yg")
 * from an accounting direct cost.
 * @param {any} supplierRaw
 * @param {any} descriptionRaw
 * @param {any} [referenceRaw=""]
 * @returns {{ supplierKey: string, supplierDisplay: string, contextPhrases: string[], codePrefixes: string[], allContextKeys: Array<{ key: string, display: string }> }}
 */
export function extractSupplierStemAndContext(supplierRaw, descriptionRaw, referenceRaw = "") {
  const supText = String(supplierRaw ?? "").slice(0, 500).trim();
  const descText = String(descriptionRaw ?? "").slice(0, 500).trim();
  const refText = String(referenceRaw ?? "").slice(0, 300).trim();

  let rawStem = supText;
  if (!rawStem && descText) {
    const parenIdx = descText.indexOf("(");
    rawStem = parenIdx > 0 ? descText.slice(0, parenIdx).trim() : descText;
  }
  const supplierKey = normalizeLearningPartyKey(rawStem || descText);
  const supplierDisplay = (rawStem.split(/\s{2,}/)[0] || rawStem || descText).trim().slice(0, 120);

  const combinedMeta = `${descText} ${refText}`.trim();
  const phraseSet = new Set();
  const contextEntries = [];
  const pushContext = (key, display) => {
    const k = String(key || "").trim().slice(0, 100);
    if (!k || k.length < 3 || PROTOTYPE_KEYS.has(k) || phraseSet.has(k)) return;
    phraseSet.add(k);
    contextEntries.push({ key: k, display: String(display || k).trim().slice(0, 120) });
  };

  // Extract bracketed phrases e.g. "(Yondr)", "(Luma Marketing)", "(Channel 4 Commercial Transformation)"
  const bracketRe = /\(([^)]{2,160})\)/g;
  let bm;
  while ((bm = bracketRe.exec(descText)) !== null) {
    const innerRaw = String(bm[1] || "").trim();
    if (!innerRaw) continue;
    const compactPhrase = normalizeBracketContextPhrase_(innerRaw);
    if (compactPhrase) {
      pushContext(`phrase:${compactPhrase}`, compactPhrase);
      const normTokens = compactPhrase.split(" ").filter(Boolean);
      // Also push first 2-token phrase when longer (helps match recurring client prefix inside long notes)
      if (normTokens.length >= 3) {
        const shortPhrase = normTokens.slice(0, 2).join(" ");
        if (shortPhrase.length >= 4) pushContext(`phrase:${shortPhrase}`, shortPhrase);
      }
    }
  }

  // Extract project/ticket code prefixes like CRM-1885 -> prefix:crm, YG-2607 -> prefix:yg
  // Requires an explicit separator (`-` or `_`) and rejects UUID segments and 4-digit years.
  const codePrefixes = [];
  const seenPrefixes = new Set();
  const uuidStripped = combinedMeta.replace(/\b[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\b/gi, " ");
  const codeRe = /\b([A-Za-z]{2,5})[-_](\d{2,6})(?:[-_](\d{1,4}))?\b/g;
  let cm;
  while ((cm = codeRe.exec(uuidStripped)) !== null) {
    const pfxUpper = cm[1].toUpperCase();
    const numPart = cm[2] || "";
    const trailingChar = uuidStripped[cm.index + cm[0].length] || "";
    if (trailingChar === "-" || trailingChar === "_") continue;
    if (/^20\d{2}$/.test(numPart) && !cm[3]) continue;
    if (NON_CODE_PREFIXES.has(pfxUpper)) continue;
    const pfxKey = `prefix:${pfxUpper.toLowerCase()}`;
    if (!seenPrefixes.has(pfxKey)) {
      seenPrefixes.add(pfxKey);
      codePrefixes.push(pfxKey);
      pushContext(pfxKey, pfxUpper);
    }
  }

  return {
    supplierKey,
    supplierDisplay,
    contextPhrases: contextEntries.filter((e) => e.key.startsWith("phrase:")).map((e) => e.key),
    codePrefixes,
    allContextKeys: contextEntries,
  };
}

/**
 * Normalizes an invoice line-item description into a period-agnostic stem
 * for D1 recurring multi-line split learning.
 * e.g. "SEO Retainer - September 2026 (Part 1)" -> "seo retainer"
 * @param {any} descriptionRaw
 * @returns {string}
 */
export function normalizeInvoiceLineStem(descriptionRaw) {
  let s = String(descriptionRaw ?? "").slice(0, 500).trim();
  if (!s) return "";
  s = stripPoInvTokens_(s
    .replace(DATE_DMY_TEXT_RE, " ")
    .replace(DATE_NUMERIC_RE, " ")
    .replace(INSTALMENT_RE, " ")
    .replace(MONTH_WORDS_RE, " ")
    .replace(YEAR_RE, " "))
    .replace(LONG_DIGITS_RE, " ")
    .replace(/£\s*[\d,.]+/g, " ");
  const norm = normalizeSimpleKey(s, 140);
  const tokens = norm.split(" ").filter((t) => t.length >= 2 && !/^\d+$/.test(t));
  if (tokens.length === 0) return "";
  return tokens.slice(0, 8).join(" ").slice(0, 100);
}

/**
 * Extracts a variable retainer series name from uneven_split tag or job metadata.
 * @param {any} job
 * @returns {string}
 */
export function extractVarRetainerSeriesName(job) {
  if (!job || typeof job !== "object") return "";
  const explicit = String(job.varRetainerMeta?.seriesName || job.varRetainerMeta?.series || job.seriesName || "").trim();
  if (explicit) return explicit;
  const tag = String(job.uneven_split || job.splitStr || "").trim();
  if (tag.startsWith("[VarRetainer]")) {
    const rest = tag.slice("[VarRetainer]".length).trim();
    const first = rest.split("|")[0]?.trim() || "";
    if (first && !first.includes(":")) return first;
    const m = /series\s*:\s*([^|]+)/i.exec(rest);
    if (m?.[1]) return m[1].trim();
  }
  const jn = String(job.job_name || job.jobName || "").trim();
  if (job.isVariableRetainer || job.isVariableRetainerSeries) {
    return jn.replace(/\s*-\s*[A-Za-z]{3}\s+\d{4}$/, "").trim();
  }
  return "";
}

/**
 * Derives the durable learning target for a Pulse job row (fixed retainer series,
 * variable retainer series, or standalone job).
 * @param {any} job
 * @returns {{ targetKind: string, targetKey: string, targetDisplay: string, targetJobId: string | null, targetRetainerSeriesId: string | null, targetClientName: string, targetSeriesName: string } | null}
 */
export function deriveJobLearningTarget(job) {
  if (!job || typeof job !== "object") return null;
  const clientName = String(job.customer_name || job.client || job.clientName || "").trim();
  const jobName = String(job.job_name || job.jobName || "").trim();
  const jobId = String(job.id || job.jobUuid || "").trim() || null;
  const seriesId = String(job.retainer_series_id || job.retainerSeriesId || job.series_id || "").trim() || null;
  const varSeriesName = extractVarRetainerSeriesName(job);
  const clientKey = normalizeLearningPartyKey(clientName);

  if (varSeriesName) {
    const seriesNorm = normalizeSimpleKey(varSeriesName, 80);
    return {
      targetKind: TARGET_KINDS.VAR_RETAINER_SERIES,
      targetKey: `var_series:${clientKey}||${seriesNorm}`,
      targetDisplay: clientName ? `${clientName} | ${varSeriesName}` : varSeriesName,
      targetJobId: jobId,
      targetRetainerSeriesId: seriesId,
      targetClientName: clientName,
      targetSeriesName: varSeriesName,
    };
  }

  if (seriesId) {
    return {
      targetKind: TARGET_KINDS.RETAINER_SERIES,
      targetKey: `retainer_series:${seriesId}`,
      targetDisplay: clientName && jobName ? `${clientName} | ${jobName}` : (jobName || seriesId),
      targetJobId: jobId,
      targetRetainerSeriesId: seriesId,
      targetClientName: clientName,
      targetSeriesName: jobName,
    };
  }

  const jobTypeLower = String(job.job_type || job.projectRetainer || "").trim().toLowerCase();
  if (jobTypeLower.includes("retainer") && jobName) {
    const cleanRetName = jobName.replace(/\s*\([^)]*\d{2,4}[^)]*\)\s*$/, "").trim() || jobName;
    return {
      targetKind: TARGET_KINDS.RETAINER_SERIES,
      targetKey: `retainer_name:${clientKey}||${normalizeSimpleKey(cleanRetName, 80)}`,
      targetDisplay: clientName ? `${clientName} | ${cleanRetName}` : cleanRetName,
      targetJobId: jobId,
      targetRetainerSeriesId: null,
      targetClientName: clientName,
      targetSeriesName: cleanRetName,
    };
  }

  if (!jobId && !jobName) return null;
  return {
    targetKind: TARGET_KINDS.PULSE_CLIENT_JOB,
    targetKey: jobId ? `job:${jobId}` : `job_name:${clientKey}||${normalizeSimpleKey(jobName, 80)}`,
    targetDisplay: clientName && jobName ? `${clientName} | ${jobName}` : (jobName || clientName),
    targetJobId: jobId,
    targetRetainerSeriesId: null,
    targetClientName: clientName,
    targetSeriesName: "",
  };
}

/**
 * Checks whether a Pulse job matches a compiled affinity row.
 * @param {any} row
 * @param {any} job
 * @returns {boolean}
 */
export function jobMatchesAffinityTarget(row, job) {
  if (!row || !job) return false;
  const targetKind = String(row.target_kind || "");
  const jobId = String(job.id || job.jobUuid || "").trim();
  const seriesId = String(job.retainer_series_id || job.retainerSeriesId || job.series_id || "").trim();
  const jobClientName = String(job.customer_name || job.client || job.clientName || "").trim();
  const jobClientKey = normalizeLearningPartyKey(jobClientName);
  const jobName = String(job.job_name || job.jobName || "").trim();

  if (targetKind === TARGET_KINDS.VAR_RETAINER_SERIES) {
    const isVarRet = Boolean(
      job.isVariableRetainer ||
      job.isVariableRetainerSeries ||
      job.varRetainerMeta ||
      String(job.uneven_split || job.splitStr || "").trim().startsWith("[VarRetainer]")
    );
    if (!isVarRet) return false;
    const targetClientKey = normalizeLearningPartyKey(row.target_client_name || "");
    const targetSeriesNorm = normalizeSimpleKey(row.target_series_name || "", 80);
    if (targetClientKey && jobClientKey && targetClientKey !== jobClientKey) return false;
    const jobVarSeries = normalizeSimpleKey(extractVarRetainerSeriesName(job), 80);
    if (targetSeriesNorm && jobVarSeries && jobVarSeries === targetSeriesNorm) return true;
    const jobNameNorm = normalizeSimpleKey(jobName, 120);
    if (targetSeriesNorm && targetSeriesNorm.length >= 3 && hasTokenBoundaryMatch_(jobNameNorm, targetSeriesNorm)) return true;
    if (row.target_retainer_series_id && seriesId && row.target_retainer_series_id === seriesId) return true;
    return false;
  }

  if (targetKind === TARGET_KINDS.RETAINER_SERIES) {
    if (row.target_retainer_series_id && seriesId && row.target_retainer_series_id === seriesId) return true;
    const jobTypeLower = String(job.job_type || job.projectRetainer || "").trim().toLowerCase();
    const isRet = Boolean(seriesId || jobTypeLower.includes("retainer"));
    if (!isRet) return false;
    const targetClientKey = normalizeLearningPartyKey(row.target_client_name || "");
    const targetSeriesNorm = normalizeSimpleKey(row.target_series_name || "", 80);
    if (targetClientKey && jobClientKey && targetClientKey !== jobClientKey) return false;
    if (targetSeriesNorm) {
      const jobNorm = normalizeSimpleKey(jobName, 120);
      if (jobNorm === targetSeriesNorm) return true;
      if (targetSeriesNorm.length >= 3 && hasTokenBoundaryMatch_(jobNorm, targetSeriesNorm)) return true;
    }
    return false;
  }

  if (targetKind === TARGET_KINDS.PULSE_CLIENT_JOB) {
    if (row.target_job_id && jobId && row.target_job_id === jobId) return true;
    const rowJobKey = String(row.target_key || "");
    if (rowJobKey.startsWith("job:") && jobId && rowJobKey.slice(4) === jobId) return true;
    const targetClientKey = normalizeLearningPartyKey(row.target_client_name || "");
    if (targetClientKey && jobClientKey && targetClientKey === jobClientKey) {
      const rawDispJob = String(row.target_display || "").split("|").slice(1).join("|").trim();
      const targetJobNorm = normalizeSimpleKey(rawDispJob || row.target_series_name || "", 80);
      const jobNorm = normalizeSimpleKey(jobName, 80);
      if (targetJobNorm && jobNorm && targetJobNorm === jobNorm) return true;
    }
    return false;
  }

  if (targetKind === TARGET_KINDS.PULSE_CLIENT) {
    const tKey = normalizeLearningPartyKey(row.target_key || row.target_client_name || row.target_display);
    return Boolean(tKey && jobClientKey && tKey === jobClientKey);
  }

  return false;
}

/**
 * Computes graduated confidence tier for a single affinity row given peer positive total.
 * @param {any} row
 * @param {number} peerPositiveTotal
 * @returns {{ netPositive: number, consistency: number, tier: "confirmed" | "high" | "emerging" | "suppressed" }}
 */
export function computeAffinityTier(row, peerPositiveTotal) {
  if (!row || row.is_active === false) {
    return { netPositive: 0, consistency: 0, tier: "suppressed" };
  }
  const pos = Math.max(0, Number(row.positive_count) || 0);
  const neg = Math.max(0, Number(row.negative_count) || 0);
  const netPositive = Math.max(0, pos - neg * 2);
  const denom = Math.max(1, Number(peerPositiveTotal) || pos);
  const consistency = Math.round((pos / denom) * 1000) / 1000;

  if (row.is_pinned) {
    return { netPositive: Math.max(netPositive, 1), consistency: Math.max(consistency, 1), tier: "confirmed" };
  }
  if (netPositive >= 3 && neg === 0 && consistency >= 0.9) {
    return { netPositive, consistency, tier: "confirmed" };
  }
  if (netPositive >= 2 && consistency >= 0.75) {
    return { netPositive, consistency, tier: "high" };
  }
  if (netPositive >= 1 && consistency >= 0.25) {
    return { netPositive, consistency, tier: "emerging" };
  }
  return { netPositive, consistency, tier: "suppressed" };
}

const TIER_RANK = Object.freeze({ suppressed: 0, emerging: 1, high: 2, confirmed: 3 });

function addMapList(map, key, item) {
  if (!key || PROTOTYPE_KEYS.has(key)) return;
  if (!map[key]) map[key] = [];
  map[key].push(item);
}

/**
 * Builds an empty disabled learning bundle.
 * @param {boolean} [enabled=false]
 */
export function createEmptyLearnedMatchingBundle(enabled = false) {
  return {
    enabled: Boolean(enabled),
    rows: [],
    byKindSource: Object.create(null),
    byKindSourceContext: Object.create(null),
    rowCount: 0,
  };
}

/**
 * Compiles raw `pulse_matching_affinities` rows into indexed prototype-safe maps
 * with computed `tier`, `consistency`, and `netPositive`.
 * @param {any[]} [rawRows=[]]
 * @param {{ enabled?: boolean }} [opts]
 */
export function compileLearnedMatchingBundle(rawRows = [], { enabled = true } = {}) {
  if (!enabled) return createEmptyLearnedMatchingBundle(false);
  const activeRows = (Array.isArray(rawRows) ? rawRows : []).filter(
    (r) => r && r.is_active !== false && r.affinity_kind && r.source_key && r.target_key
  );
  if (activeRows.length === 0) return createEmptyLearnedMatchingBundle(true);

  /** @type {Record<string, number>} */
  const peerPositiveTotals = Object.create(null);
  for (const r of activeRows) {
    const groupKey = `${r.affinity_kind}||${r.source_key}||${r.context_key || ""}`;
    if (PROTOTYPE_KEYS.has(groupKey)) continue;
    peerPositiveTotals[groupKey] = (peerPositiveTotals[groupKey] || 0) + Math.max(0, Number(r.positive_count) || 0);
  }

  const byKindSource = Object.create(null);
  const byKindSourceContext = Object.create(null);
  const compiledRows = [];

  for (const r of activeRows) {
    const groupKey = `${r.affinity_kind}||${r.source_key}||${r.context_key || ""}`;
    const peerTotal = peerPositiveTotals[groupKey] || Math.max(0, Number(r.positive_count) || 0);
    const stats = computeAffinityTier(r, peerTotal);
    const entry = {
      id: r.id || "",
      affinity_kind: String(r.affinity_kind),
      source_key: String(r.source_key),
      source_display: String(r.source_display || r.source_key),
      context_key: String(r.context_key || ""),
      context_display: String(r.context_display || ""),
      target_kind: String(r.target_kind),
      target_key: String(r.target_key),
      target_display: String(r.target_display || r.target_key),
      target_job_id: r.target_job_id || null,
      target_retainer_series_id: r.target_retainer_series_id || null,
      target_outgoing_item_id: r.target_outgoing_item_id || null,
      target_client_name: String(r.target_client_name || ""),
      target_series_name: String(r.target_series_name || ""),
      positive_count: Math.max(0, Number(r.positive_count) || 0),
      negative_count: Math.max(0, Number(r.negative_count) || 0),
      is_pinned: Boolean(r.is_pinned),
      is_active: r.is_active !== false,
      origin: String(r.origin || "learned"),
      metadata: r.metadata && typeof r.metadata === "object" ? r.metadata : {},
      netPositive: stats.netPositive,
      consistency: stats.consistency,
      tier: stats.tier,
      peerPositiveTotal: peerTotal,
    };
    compiledRows.push(entry);
    if (entry.tier === "suppressed") continue;
    addMapList(byKindSource, `${entry.affinity_kind}||${entry.source_key}`, entry);
    if (entry.context_key) {
      addMapList(byKindSourceContext, `${entry.affinity_kind}||${entry.source_key}||${entry.context_key}`, entry);
    }
  }

  // Sort lists deterministically: pinned/confirmed first, then netPositive desc, consistency desc
  const cmp = (a, b) =>
    (TIER_RANK[b.tier] - TIER_RANK[a.tier]) ||
    ((b.is_pinned ? 1 : 0) - (a.is_pinned ? 1 : 0)) ||
    (b.netPositive - a.netPositive) ||
    (b.consistency - a.consistency) ||
    String(a.target_key).localeCompare(String(b.target_key));
  for (const list of Object.values(byKindSource)) list.sort(cmp);
  for (const list of Object.values(byKindSourceContext)) list.sort(cmp);

  return {
    enabled: true,
    rows: compiledRows,
    byKindSource,
    byKindSourceContext,
    rowCount: compiledRows.length,
  };
}

const CLIENT_MODAL_AFFINITY_KINDS = new Set([
  AFFINITY_KINDS.INVOICE_CONTACT_TO_CLIENT,
  AFFINITY_KINDS.SUPPLIER_TO_CONTRACTOR,
  AFFINITY_KINDS.SUPPLIER_TO_JOB_TARGET,
  AFFINITY_KINDS.SUPPLIER_PHRASE_TO_TARGET,
  AFFINITY_KINDS.INVOICE_LINE_TO_TARGET,
]);

/**
 * Compact JSON-serializable representation sent to browser assignment modals.
 * Filters strictly to modal-relevant kinds, strips internal `metadata`, and
 * sanitizes display fields for non-SysAdmin callers (`AGENTS.md` Rule 13).
 * @param {any} bundle
 * @param {{ sanitizeForNonAdmin?: boolean }} [opts]
 */
export function serializeLearnedMatchingBundleForClient(bundle, { sanitizeForNonAdmin = true } = {}) {
  if (!bundle || !bundle.enabled) {
    return { enabled: false, rows: [] };
  }
  const cleanDisp = (v) => (sanitizeForNonAdmin ? sanitizeSpreadsheetTerms(String(v || "")) : String(v || ""));
  const rows = (Array.isArray(bundle.rows) ? bundle.rows : [])
    .filter((r) => r && r.is_active !== false && r.tier !== "suppressed" && CLIENT_MODAL_AFFINITY_KINDS.has(r.affinity_kind))
    .map((r) => ({
      id: r.id || "",
      affinity_kind: r.affinity_kind,
      source_key: r.source_key,
      source_display: cleanDisp(r.source_display),
      context_key: r.context_key || "",
      context_display: cleanDisp(r.context_display),
      target_kind: r.target_kind,
      target_key: r.target_key,
      target_display: cleanDisp(r.target_display),
      target_job_id: r.target_job_id || null,
      target_retainer_series_id: r.target_retainer_series_id || null,
      target_outgoing_item_id: r.target_outgoing_item_id || null,
      target_client_name: cleanDisp(r.target_client_name),
      target_series_name: cleanDisp(r.target_series_name),
      positive_count: r.positive_count,
      negative_count: r.negative_count,
      is_pinned: Boolean(r.is_pinned),
      is_active: true,
      origin: r.origin || "learned",
    }));
  return { enabled: true, rows };
}

/**
 * Re-hydrates a serialized client bundle into indexed maps safely.
 * @param {any} payload
 */
export function hydrateLearnedMatchingBundle(payload) {
  if (!payload || typeof payload !== "object") return createEmptyLearnedMatchingBundle(false);
  if (payload.byKindSource && typeof payload.byKindSource === "object") return payload;
  if (payload.enabled === false) return createEmptyLearnedMatchingBundle(false);
  return compileLearnedMatchingBundle(payload.rows || [], { enabled: payload.enabled !== false });
}

function getBucket(bundle, kind, sourceKey, contextKey = "") {
  if (!bundle || !bundle.enabled || !sourceKey) return [];
  if (contextKey) {
    const k = `${kind}||${sourceKey}||${contextKey}`;
    return !PROTOTYPE_KEYS.has(k) && Array.isArray(bundle.byKindSourceContext?.[k])
      ? bundle.byKindSourceContext[k]
      : [];
  }
  const k = `${kind}||${sourceKey}`;
  return !PROTOTYPE_KEYS.has(k) && Array.isArray(bundle.byKindSource?.[k])
    ? bundle.byKindSource[k]
    : [];
}

/**
 * Domain A: Evaluates learned accounting contact -> Pulse client alias match.
 * Supports 1:1 aliases and 1:N umbrella billing contacts (e.g. Lazy Tan -> TRIP DRINK & Comsource).
 * @param {any} bundle
 * @param {any} invoiceOrClient
 * @param {any} jobOrClientName
 */
export function evaluateLearnedInvoiceClientMatch(bundle, invoiceOrClient, jobOrClientName) {
  const noMatch = {
    matched: false,
    tier: "suppressed",
    scoreBoost: 0,
    modalPts: 0,
    isUmbrellaCandidate: false,
    positiveCount: 0,
    consistency: 0,
    reason: "",
    sourceDisplay: "",
    targetDisplay: "",
    isPinned: false,
  };
  if (!bundle || !bundle.enabled) return noMatch;

  const invClientRaw =
    typeof invoiceOrClient === "string"
      ? invoiceOrClient
      : (invoiceOrClient?.client || invoiceOrClient?.contactName || "");
  const jobClientRaw =
    typeof jobOrClientName === "string"
      ? jobOrClientName
      : (jobOrClientName?.customer_name || jobOrClientName?.client || jobOrClientName?.clientName || "");

  const srcKey = normalizeLearningPartyKey(invClientRaw);
  const tgtKey = normalizeLearningPartyKey(jobClientRaw);
  if (!srcKey || !tgtKey) return noMatch;

  const candidates = getBucket(bundle, AFFINITY_KINDS.INVOICE_CONTACT_TO_CLIENT, srcKey);
  if (candidates.length === 0) return noMatch;

  const hit = candidates.find((r) => {
    const rTgtKey = normalizeLearningPartyKey(r.target_key || r.target_client_name || r.target_display);
    return rTgtKey === tgtKey;
  });
  if (!hit) return noMatch;

  const isUmbrella = candidates.length > 1;
  const isConfirmed = hit.tier === "confirmed";
  const isHigh = hit.tier === "high";
  const scoreBoost = isConfirmed ? 90 : isHigh ? 80 : 65;
  const modalPts = isConfirmed ? 48 : isHigh ? 42 : (isUmbrella ? 40 : 32);

  return {
    matched: true,
    tier: hit.tier,
    scoreBoost,
    modalPts,
    isUmbrellaCandidate: isUmbrella,
    positiveCount: hit.positive_count,
    consistency: hit.consistency,
    isPinned: Boolean(hit.is_pinned),
    sourceDisplay: hit.source_display || String(invClientRaw).trim(),
    targetDisplay: hit.target_display || String(jobClientRaw).trim(),
    reason: hit.is_pinned
      ? `Pinned billing contact for ${hit.target_display || jobClientRaw}`
      : `Known billing contact for ${hit.target_display || jobClientRaw} (${hit.positive_count} prior ${hit.positive_count === 1 ? "match" : "matches"})`,
  };
}

/**
 * Wraps a base client-name scorer with learned `invoice_contact_to_client` aliases
 * so multi-job guards and slot matchers see jobs reachable via confirmed aliases.
 * @param {(src: any, tgt: any) => any} baseScoreFn
 * @param {any} learnedBundle
 * @param {{ minTier?: "emerging" | "high" | "confirmed" }} [opts]
 */
export function buildLearnedAwareClientScorer(baseScoreFn, learnedBundle, { minTier = "confirmed" } = {}) {
  if (!learnedBundle?.enabled || typeof baseScoreFn !== "function") return baseScoreFn;
  const minRank = TIER_RANK[minTier] ?? 3;
  return (src, tgt) => {
    const base = baseScoreFn(src, tgt);
    if ((Number(base?.score) || 0) > 0) return base;
    const lc = evaluateLearnedInvoiceClientMatch(learnedBundle, src, tgt);
    if (lc.matched && (TIER_RANK[lc.tier] ?? 0) >= minRank) {
      return {
        score: lc.tier === "confirmed" ? 85 : lc.tier === "high" ? 75 : 65,
        isExact: false,
        isLearnedAlias: true,
        isUmbrellaCandidate: lc.isUmbrellaCandidate,
      };
    }
    return base;
  };
}

function parseYmMonthIdx_(raw) {
  if (raw instanceof Date && !Number.isNaN(raw.getTime())) {
    return raw.getFullYear() * 12 + raw.getMonth();
  }
  const s = String(raw || "").trim();
  if (!s) return null;
  const months = { jan: 0, feb: 1, mar: 2, apr: 3, may: 4, jun: 5, jul: 6, aug: 7, sep: 8, oct: 9, nov: 10, dec: 11 };
  let m = s.match(/^(\d{4})-(\d{2})/);
  if (m) return Number(m[1]) * 12 + (Number(m[2]) - 1);
  m = s.match(/^(\d{1,2})[-/\s](\d{1,2})[-/\s](\d{2,4})$/);
  if (m) {
    const mo = Number(m[2]) - 1;
    let y = Number(m[3]);
    if (y < 100) y += y >= 70 ? 1900 : 2000;
    if (mo >= 0 && mo <= 11) return y * 12 + mo;
  }
  m = s.match(/^(\d{1,2})[-/\s]([A-Za-z]{3,9})[-/\s](\d{2,4})$/);
  if (m) {
    const mo = months[m[2].slice(0, 3).toLowerCase()];
    let y = Number(m[3]);
    if (y < 100) y += y >= 70 ? 1900 : 2000;
    if (mo !== undefined) return y * 12 + mo;
  }
  m = s.match(/^([A-Za-z]{3,9})[-/\s](\d{2,4})$/);
  if (m) {
    const mo = months[m[1].slice(0, 3).toLowerCase()];
    let y = Number(m[2]);
    if (y < 100) y += y >= 70 ? 1900 : 2000;
    if (mo !== undefined) return y * 12 + mo;
  }
  return null;
}

/**
 * Domain D1: Matches an invoice line item description against learned
 * `(contact_key, normalized_line_stem) -> target job/series`.
 * @param {any} bundle
 * @param {any} contactName
 * @param {any} lineDescription
 * @param {any[]} candidateJobs
 * @param {{ minTier?: "emerging" | "high" | "confirmed", sentDate?: any, lineAmount?: number | null }} [opts]
 */
export function evaluateLearnedInvoiceLineTarget(
  bundle,
  contactName,
  lineDescription,
  candidateJobs = [],
  { minTier = "emerging", sentDate = "", lineAmount = null } = {}
) {
  if (!bundle || !bundle.enabled || !Array.isArray(candidateJobs) || candidateJobs.length === 0) return null;
  const srcKey = normalizeLearningPartyKey(contactName);
  const lineStem = normalizeInvoiceLineStem(lineDescription);
  if (!srcKey || !lineStem) return null;

  const hasLineAmt = typeof lineAmount === "number" && Number.isFinite(lineAmount) && Math.abs(lineAmount) > 0.01;
  const sentYmIdx = sentDate ? parseYmMonthIdx_(sentDate) : null;
  const fitsCapacity = (job) => {
    if (!hasLineAmt || job.uninvoicedRevenue === undefined || job.uninvoicedRevenue === null) return true;
    const rem = Number(job.uninvoicedRevenue);
    if (!Number.isFinite(rem)) return true;
    if (lineAmount < 0) return true;
    return lineAmount <= rem + 5.05;
  };

  const minRank = TIER_RANK[minTier] ?? 1;
  const hits = getBucket(bundle, AFFINITY_KINDS.INVOICE_LINE_TO_TARGET, srcKey, lineStem);
  for (const row of hits) {
    if ((TIER_RANK[row.tier] ?? 0) < minRank) continue;
    const matchingJobs = candidateJobs.filter((job) => jobMatchesAffinityTarget(row, job) && fitsCapacity(job));
    if (matchingJobs.length === 1) {
      return {
        matchedJob: matchingJobs[0],
        tier: row.tier,
        matchedBy: "learned_line_mapping",
        positiveCount: row.positive_count,
        isPinned: Boolean(row.is_pinned),
        reason: row.is_pinned
          ? `Pinned line mapping (${row.positive_count} prior)`
          : `Matched previously (${row.positive_count} prior)`,
        affinity: row,
      };
    }
    if (matchingJobs.length > 1) {
      const openPool = matchingJobs.filter((j) => (Number(j.uninvoicedRevenue) || 0) > 0.01);
      const pool = openPool.length > 0 ? openPool : matchingJobs;
      if (pool.length === 1) {
        return {
          matchedJob: pool[0],
          tier: row.tier,
          matchedBy: "learned_line_mapping",
          positiveCount: row.positive_count,
          isPinned: Boolean(row.is_pinned),
          reason: `Matched previously (${row.positive_count} prior)`,
          affinity: row,
        };
      }
      if (sentYmIdx !== null) {
        const ranked = pool
          .map((j) => {
            const jYm = parseYmMonthIdx_(j.startDate || j.start_date || j.periodYm || "");
            const mDiff = jYm !== null ? Math.abs(jYm - sentYmIdx) : 999;
            const rem = Number(j.uninvoicedRevenue);
            const amtDiff = hasLineAmt && Number.isFinite(rem) ? Math.abs(rem - lineAmount) : 999999;
            return { j, mDiff, amtDiff };
          })
          .sort((a, b) => a.mDiff - b.mDiff || a.amtDiff - b.amtDiff);
        if (ranked[0].mDiff <= 2 && (ranked.length === 1 || ranked[0].mDiff < ranked[1].mDiff || ranked[0].amtDiff + 5 < ranked[1].amtDiff)) {
          return {
            matchedJob: ranked[0].j,
            tier: row.tier,
            matchedBy: "learned_line_mapping",
            positiveCount: row.positive_count,
            isPinned: Boolean(row.is_pinned),
            reason: `Matched previously (${row.positive_count} prior)`,
            affinity: row,
          };
        }
      }
    }
  }
  return null;
}

/**
 * Domain B: Evaluates learned supplier -> Outgoings monthly contractor alias.
 * Matches UUID-first (`outgoing_item_id`), then normalized contractor name.
 * @param {any} bundle
 * @param {any} billItem
 * @param {any} contractorItem
 */
export function evaluateLearnedSupplierContractorMatch(bundle, billItem, contractorItem) {
  const noMatch = { matched: false, tier: "suppressed", modalScore: 0, positiveCount: 0, isPinned: false, reason: "" };
  if (!bundle || !bundle.enabled || !billItem || !contractorItem) return noMatch;

  const { supplierKey, allContextKeys } = extractSupplierStemAndContext(
    billItem.supplier || billItem.supplierName || billItem.contactName || "",
    billItem.description || billItem.displayDescription || "",
    billItem.reference || ""
  );
  if (!supplierKey) return noMatch;

  const cId = String(contractorItem.id || contractorItem.outgoingItemUuid || contractorItem.outgoing_item_id || "").trim();
  const cNameKey = normalizeLearningPartyKey(contractorItem.name || contractorItem.vendorName || "");

  const matchesContractor = (row) => {
    if (row.target_outgoing_item_id && cId && row.target_outgoing_item_id === cId) return true;
    if (String(row.target_key || "").startsWith("contractor:") && cId && row.target_key.slice(11) === cId) return true;
    const rNameKey = normalizeLearningPartyKey(row.target_display || row.target_series_name || "");
    return Boolean(cNameKey && rNameKey && cNameKey === rNameKey);
  };

  // Prefer contextual phrase match first (handles mixed suppliers like Lucidity -> own marketing)
  for (const ctx of allContextKeys) {
    const ctxRows = getBucket(bundle, AFFINITY_KINDS.SUPPLIER_PHRASE_TO_TARGET, supplierKey, ctx.key);
    const hit = ctxRows.find((r) => r.target_kind === TARGET_KINDS.OUTGOING_CONTRACTOR && matchesContractor(r));
    if (hit) {
      return {
        matched: true,
        tier: hit.tier,
        modalScore: hit.tier === "confirmed" ? 96 : hit.tier === "high" ? 88 : 74,
        positiveCount: hit.positive_count,
        isPinned: Boolean(hit.is_pinned),
        reason: hit.is_pinned
          ? `Pinned contractor rule ("${ctx.display}")`
          : `Matched previously for "${ctx.display}" (${hit.positive_count})`,
      };
    }
  }

  const rows = getBucket(bundle, AFFINITY_KINDS.SUPPLIER_TO_CONTRACTOR, supplierKey);
  const hit = rows.find(matchesContractor);
  if (!hit) return noMatch;

  return {
    matched: true,
    tier: hit.tier,
    modalScore: hit.tier === "confirmed" ? 94 : hit.tier === "high" ? 86 : 72,
    positiveCount: hit.positive_count,
    isPinned: Boolean(hit.is_pinned),
    reason: hit.is_pinned
      ? `Pinned contractor alias`
      : `Matched previously (${hit.positive_count} prior ${hit.positive_count === 1 ? "bill" : "bills"})`,
  };
}

/**
 * Domain C1: Returns preferred destination for a supplier (`outgoings_contractor` vs `confirmed_job`).
 * @param {any} bundle
 * @param {any} billItem
 * @returns {{ preferredDestination: "outgoings_contractor" | "confirmed_job" | null, tier: string, consistency: number, positiveCount: number }}
 */
export function evaluateLearnedExpenseDestination(bundle, billItem) {
  const none = { preferredDestination: null, tier: "suppressed", consistency: 0, positiveCount: 0 };
  if (!bundle || !bundle.enabled || !billItem) return none;
  const { supplierKey } = extractSupplierStemAndContext(
    billItem.supplier || billItem.supplierName || billItem.contactName || "",
    billItem.description || billItem.displayDescription || "",
    billItem.reference || ""
  );
  if (!supplierKey) return none;
  const rows = getBucket(bundle, AFFINITY_KINDS.SUPPLIER_TO_DESTINATION, supplierKey);
  if (rows.length === 0) return none;
  const top = rows[0];
  const dest =
    top.target_key === "outgoings_contractor" || top.target_key === "confirmed_job"
      ? top.target_key
      : null;
  if (!dest) return none;
  return {
    preferredDestination: dest,
    tier: top.tier,
    consistency: top.consistency,
    positiveCount: top.positive_count,
  };
}

/**
 * Domain C2/C3: Evaluates learned supplier(+phrase/prefix) -> Confirmed job / retainer series.
 * Checks higher-specificity `supplier_phrase_to_target` first, then `supplier_to_job_target`.
 * @param {any} bundle
 * @param {any} billItem
 * @param {any} job
 */
export function evaluateLearnedExpenseJobMatch(bundle, billItem, job) {
  const noMatch = {
    matched: false,
    tier: "suppressed",
    modalPts: 0,
    positiveCount: 0,
    isPinned: false,
    matchedVia: "",
    reason: "",
    contextDisplay: "",
  };
  if (!bundle || !bundle.enabled || !billItem || !job) return noMatch;

  const { supplierKey, allContextKeys } = extractSupplierStemAndContext(
    billItem.supplier || billItem.supplierName || billItem.contactName || "",
    billItem.description || billItem.displayDescription || "",
    billItem.reference || ""
  );
  if (!supplierKey) return noMatch;

  // 1. Phrase / ticket-prefix specificity first (solves mixed suppliers like Lucidity)
  for (const ctx of allContextKeys) {
    const ctxRows = getBucket(bundle, AFFINITY_KINDS.SUPPLIER_PHRASE_TO_TARGET, supplierKey, ctx.key);
    const hit = ctxRows.find(
      (r) =>
        r.target_kind !== TARGET_KINDS.OUTGOING_CONTRACTOR &&
        jobMatchesAffinityTarget(r, job)
    );
    if (hit) {
      return {
        matched: true,
        tier: hit.tier,
        modalPts: hit.tier === "confirmed" ? 68 : hit.tier === "high" ? 58 : 42,
        positiveCount: hit.positive_count,
        isPinned: Boolean(hit.is_pinned),
        matchedVia: "supplier_phrase",
        contextDisplay: ctx.display,
        affinity: hit,
        targetKind: hit.target_kind,
        reason: hit.is_pinned
          ? `Pinned rule for "${ctx.display}"`
          : `Matched previously for "${ctx.display}" (${hit.positive_count} prior)`,
      };
    }
  }

  // 2. Dedicated supplier -> job / retainer series affinity (solves zero-hint bills like Time For Copywriters)
  const supRows = getBucket(bundle, AFFINITY_KINDS.SUPPLIER_TO_JOB_TARGET, supplierKey);
  const hit = supRows.find((r) => jobMatchesAffinityTarget(r, job));
  if (!hit) return noMatch;

  return {
    matched: true,
    tier: hit.tier,
    modalPts: hit.tier === "confirmed" ? 62 : hit.tier === "high" ? 52 : 36,
    positiveCount: hit.positive_count,
    isPinned: Boolean(hit.is_pinned),
    matchedVia: "supplier_job",
    contextDisplay: "",
    affinity: hit,
    targetKind: hit.target_kind,
    reason: hit.is_pinned
      ? `Pinned supplier routing`
      : `Matched previously (${hit.positive_count} prior ${hit.positive_count === 1 ? "bill" : "bills"})`,
  };
}

/**
 * Domain D2: Learned per-party VAT applicability default (`"Yes"` / `"No"`).
 * @param {any} bundle
 * @param {"inv_contact" | "exp_supplier"} kind
 * @param {any} partyName
 */
export function evaluateLearnedPartyVatDefault(bundle, kind, partyName) {
  const none = { vatApplicable: null, tier: "suppressed", positiveCount: 0, isPinned: false };
  if (!bundle || !bundle.enabled || !partyName) return none;
  const partyKey = normalizeLearningPartyKey(partyName);
  if (!partyKey) return none;
  const sourceKey = `${kind}:${partyKey}`;
  const rows = getBucket(bundle, AFFINITY_KINDS.PARTY_VAT_DEFAULT, sourceKey);
  if (rows.length === 0) return none;
  const top = rows[0];
  const v = String(top.target_key || "").trim().toLowerCase();
  const vatApplicable = v === "yes" ? "Yes" : v === "no" ? "No" : null;
  if (!vatApplicable) return none;
  return {
    vatApplicable,
    tier: top.tier,
    positiveCount: top.positive_count,
    isPinned: Boolean(top.is_pinned),
  };
}

/**
 * Derives a stable recurring alert ignore key for Domain D3.
 * Supports missing-in-CRM alerts (`crmPipeAppDiscr`, `crmConfAppDiscr`) and
 * draft invoice alerts (`invoiceDashboardDiscr` with Draft status).
 * @param {any} alert
 * @returns {{ sourceKey: string, sourceDisplay: string, contextKey: string, contextDisplay: string } | null}
 */
export function deriveRecurringAlertIgnoreDescriptor(alert) {
  if (!alert || typeof alert !== "object") return null;
  const rawAlertType = String(alert.alertType || "").trim();
  const rawFlagType = String(alert.flagType || "").trim();
  const alertType =
    (!rawAlertType || rawAlertType === "crm" || rawAlertType === "invoice") && rawFlagType
      ? rawFlagType
      : (rawAlertType || rawFlagType || String(alert.type || "").trim());
  const flags = Array.isArray(alert.data?.flags) ? alert.data.flags : null;

  if (alertType === "crmPipeAppDiscr" || alertType === "crmConfAppDiscr") {
    const subType = String(alert.subType || alert.summary?.subType || "").trim().toLowerCase();
    if (subType === "field_mismatch") return null;
    if (flags && flags.length > 0 && String(flags[0] || "").trim() !== "1") return null;
    const isPipe = alertType === "crmPipeAppDiscr";
    const sheetData = Array.isArray(alert.data?.sheetData) ? alert.data.sheetData : [];
    const endClient = String(alert.crmEndClient || alert.summary?.client || alert.client || sheetData[0] || "").trim();
    const jobName = String(alert.crmJobName || alert.summary?.job || alert.summary?.jobName || sheetData[1] || "").trim();
    const clientKey = normalizeLearningPartyKey(endClient);
    const jobKey = normalizeSimpleKey(jobName, 80);
    if (!clientKey && !jobKey) return null;
    // Prefer scoping to client+job for precision; if user pins client-level via drawer it uses empty context_key
    return {
      sourceKey: `${isPipe ? "crm_pipe" : "crm_conf"}:${clientKey || jobKey}`,
      sourceDisplay: endClient || jobName,
      contextKey: clientKey && jobKey ? `job:${jobKey}` : "",
      contextDisplay: jobName,
    };
  }

  if (alertType === "invoiceDashboardDiscr" || alertType === "invoice") {
    const statusStr = String(
      alert.summary?.status || alert.status || alert.data?.accounting?.[9] || ""
    ).trim().toLowerCase();
    const isDraft = statusStr === "draft";
    if (!isDraft) return null;
    if (flags && flags.length > 0) {
      if (String(flags[0] || "").trim() !== "1") return null;
      if (flags.slice(1, 8).some((f) => String(f || "").trim() === "1")) return null;
    }
    const contact = String(alert.summary?.client || alert.client || alert.data?.accounting?.[0] || "").trim();
    const contactKey = normalizeLearningPartyKey(contact);
    if (!contactKey) return null;
    return {
      sourceKey: `inv_draft_contact:${contactKey}`,
      sourceDisplay: contact,
      contextKey: "",
      contextDisplay: "Draft invoices",
    };
  }

  return null;
}

/**
 * Domain D3: Evaluates whether an alert matches a learned recurring ignore rule.
 * @param {any} bundle
 * @param {any} alert
 */
export function evaluateLearnedRecurringIgnore(bundle, alert) {
  const none = {
    matched: false,
    tier: "suppressed",
    shouldAutoIgnore: false,
    ignoreReason: "",
    positiveCount: 0,
    isPinned: false,
    sourceDisplay: "",
  };
  if (!bundle || !bundle.enabled || !alert) return none;
  const desc = deriveRecurringAlertIgnoreDescriptor(alert);
  if (!desc) return none;

  let hits = desc.contextKey
    ? getBucket(bundle, AFFINITY_KINDS.RECURRING_ALERT_IGNORE, desc.sourceKey, desc.contextKey)
    : [];
  if (hits.length === 0) {
    hits = getBucket(bundle, AFFINITY_KINDS.RECURRING_ALERT_IGNORE, desc.sourceKey);
  }
  if (hits.length === 0) return none;
  const top = hits[0];
  const ignoreReason =
    String(top.metadata?.ignoreReason || top.target_display || "Ignored by learned rule").trim();

  return {
    matched: true,
    tier: top.tier,
    shouldAutoIgnore: top.tier === "confirmed",
    ignoreReason,
    positiveCount: top.positive_count,
    isPinned: Boolean(top.is_pinned),
    sourceDisplay: top.source_display || desc.sourceDisplay,
  };
}

/**
 * Formats a concise sentence-case explainability pill label for assignment modals.
 * Returns empty string if no learned match applies.
 * @param {"invoice" | "directCost" | "contractor"} itemType
 * @param {any} item
 * @param {any} target
 * @param {any} learnedBundle
 * @returns {string}
 */
export function describeLearnedCandidateBadge(itemType, item, target, learnedBundle) {
  const bundle = hydrateLearnedMatchingBundle(learnedBundle);
  if (!bundle.enabled || !item || !target) return "";
  if (itemType === "invoice") {
    const res = evaluateLearnedInvoiceClientMatch(bundle, item, target);
    if (!res.matched) return "";
    return res.isPinned ? "Pinned billing contact" : `Known billing contact (${res.positiveCount})`;
  }
  if (itemType === "contractor") {
    const res = evaluateLearnedSupplierContractorMatch(bundle, item, target);
    if (!res.matched) return "";
    return res.isPinned ? "Pinned supplier alias" : `Matched previously (${res.positiveCount})`;
  }
  const res = evaluateLearnedExpenseJobMatch(bundle, item, target);
  if (!res.matched) return "";
  return res.isPinned
    ? "Pinned supplier rule"
    : res.contextDisplay
      ? `Matched "${res.contextDisplay}" (${res.positiveCount})`
      : `Matched previously (${res.positiveCount})`;
}
