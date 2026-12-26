// @ts-check
/**
 * ============================================================================
 * COMPOSABLE CASH ADJUSTMENTS DECOMPOSER (`services/cashAdjustmentsDecomposer.js`)
 * ============================================================================
 * Pure, deterministic decomposition helpers to split legacy 1-to-1
 * `pulse_cash_adjustment_items` records into clean, named individual items:
 *   1. Multi-term arithmetic formulas (`=a+b-c`) into one `delta` item per
 *      effective term, matched against per-line notes and a cross-month
 *      per-`(client, targetRowKey)` term dictionary (`+ VAT`, `k` shorthand,
 *      shared multi-amount descriptions, and explicit `"MOVING TO"` /
 *      `"REMOVED THIS"` scratchpad cancellation).
 *   2. `[Auto Commission Cash: ±X]` records:
 *        - Pure commission items -> normalized `source_kind: 'commission_auto'`
 *        - Compound `delta + commission` -> base `delta` + `commission_auto`
 *        - Compound `pin_total + commission` formula -> `pin_total` +
 *          `commission_auto` `delta` (exact 0.00p compiler equivalence).
 *
 * Strictly server-only (`AGENTS.md` Rules 13, 15).
 * ============================================================================
 */

import {
  round2,
  resolveComposableCategoryMeta,
  sanitizeNoteLineText_,
} from "./cashAdjustmentsCompiler.js";

if (typeof window !== "undefined") {
  throw new Error(
    "SECURITY VIOLATION: services/cashAdjustmentsDecomposer.js must never run in browser code."
  );
}

const PURE_ARITH_FORMULA_RE = /^=\s*[-+]?\d+(?:\.\d+)?(?:\s*[-+]\s*\d+(?:\.\d+)?)+$/;
const TERM_TOKEN_RE = /([-+])\s*(\d+(?:\.\d+)?)/g;
const AUTO_COMM_MARKER_RE = /\[Auto Commission Cash:\s*([+-]?\d+(?:\.\d+)?)\]/i;
const AUTO_COMM_STRIP_RE = /(?:\r?\n)?\[Auto Commission Cash:\s*[+-]?\d+(?:\.\d+)?\]/gi;
const AUTO_NOTE_LINE_RE = /^\[Note:.*\]$/i;
const DATE_PREFIX_RE = /^(?:\d{1,2}[-\s](?:Jan|Feb|Mar|Apr|May|Jun|Jul|Aug|Sep|Sept|Oct|Nov|Dec)[a-z]*\.?:?\s*)+/i;
const STANDALONE_DATE_RE = /^\d{1,2}[-\s](?:Jan|Feb|Mar|Apr|May|Jun|Jul|Aug|Sep|Sept|Oct|Nov|Dec)[a-z]*\.?:?$/i;
const AMOUNT_MATCH_RE = /(?:([+-])\s*)?£?\s*(\d{1,3}(?:,\d{3})+|\d+)(?:\.(\d+))?\s*(k)?/gi;

function cleanTitleText_(raw, fallback = "Forecast adjustment", maxLen = 80) {
  let s = String(raw ?? "")
    .replace(AUTO_COMM_STRIP_RE, "")
    .replace(/\[Note:\s*/gi, "")
    .replace(/\]\s*$/g, "")
    .replace(/[\r\n]+/g, " ")
    .replace(DATE_PREFIX_RE, "")
    .replace(/^[•\-*\s]+/, "")
    .replace(/\s+/g, " ")
    .trim();
  // Remove leading/trailing separator punctuation (including stray periods)
  s = s.replace(/^[\s.,;:–—-]+/, "").replace(/[\s\-–—:,;]+$/g, "").trim();
  if (!s) return fallback;
  const safe = sanitizeNoteLineText_(s, maxLen);
  if (!safe) return fallback;
  return safe.length > maxLen ? `${safe.slice(0, maxLen - 3).trim()}...` : safe;
}

function stripLeadingAmountsFromLabel_(raw) {
  let s = String(raw ?? "")
    .replace(DATE_PREFIX_RE, "")
    .replace(/^(?:plus|minus)\s+/i, "")
    .replace(/^\d+\s*[x×]\s*/i, "")
    .trim();
  // Strip one or more leading signed currency amounts (plus optional "+ VAT")
  const leadRe =
    /^(?:[-+•*\s]*£?\s*(?:\d{1,3}(?:,\d{3})+|\d+)(?:\.\d+)?k?(?:\s*\+\s*vat)?(?:\s*\([^)]*\))?(?:\s*\+\s*)?)+/i;
  const m = leadRe.exec(s);
  if (m && m[0].length > 0 && m[0].length < s.length) {
    const rest = s.slice(m[0].length).replace(/^[\s\-–—:,;]+/, "").trim();
    if (rest.length >= 3) {
      s = rest;
    }
  }
  // Remove redundant leading/trailing hyphens or punctuation
  s = s.replace(/^[\s.,;:–—-]+/, "").replace(/[\s\-–—:,;]+$/, "").trim();
  return s;
}

function extractNumericValuesFromSegment_(segment) {
  const results = [];
  const text = String(segment || "");
  if (!text) return results;
  const hasVat = /\+\s*vat\b/i.test(text);
  AMOUNT_MATCH_RE.lastIndex = 0;
  let m;
  while ((m = AMOUNT_MATCH_RE.exec(text)) !== null) {
    const signStr = m[1] || "";
    const intPart = String(m[2] || "").replace(/,/g, "");
    const decPart = m[3] !== undefined ? `.${m[3]}` : "";
    const hasK = Boolean(m[4]);
    const rawNum = Number(`${intPart}${decPart}`);
    if (!Number.isFinite(rawNum) || rawNum <= 0) continue;
    // Handle typo like "£3,042.87k" where value >= 100 with decimals is already in £, not £k
    const looksLikeThousands = hasK && !(rawNum >= 100 && m[3] !== undefined);
    const val = round2(looksLikeThousands ? rawNum * 1000 : rawNum);
    // Skip bare date numbers like "2-Jul", "26-Aug", "30th", "1st"
    const before = text.slice(Math.max(0, m.index - 2), m.index);
    const after = text.slice(m.index + m[0].length, m.index + m[0].length + 6);
    if (/^(?:st|nd|rd|th)\b/i.test(after)) continue;
    if (/^[-\s]*(?:Jan|Feb|Mar|Apr|May|Jun|Jul|Aug|Sep|Oct|Nov|Dec)/i.test(after) && !text[m.index].includes("£")) {
      continue;
    }
    if (/[a-zA-Z]/.test(before) && !/£\s*$/.test(before) && !/\s$/.test(before) && before.length > 0) {
      continue;
    }
    results.push({
      absVal: val,
      hasSign: Boolean(signStr),
      sign: signStr === "-" ? -1 : 1,
      hasVat,
      raw: m[0],
    });
    if (hasVat) {
      results.push({
        absVal: round2(val * 1.2),
        hasSign: Boolean(signStr),
        sign: signStr === "-" ? -1 : 1,
        hasVat: true,
        isVatGrossed: true,
        raw: `${m[0]} + VAT`,
      });
    }
  }
  return results;
}

/**
 * Parses pure signed arithmetic sum/difference formulas (`=a+b-c`).
 * Requires at least 2 numeric terms.
 */
export function parseSignedArithmeticTerms(formulaStr) {
  const f = String(formulaStr ?? "").trim();
  if (!PURE_ARITH_FORMULA_RE.test(f)) {
    return { isMultiTerm: false, terms: [], sum: 0 };
  }
  let body = f.slice(1).trim();
  if (!body.startsWith("+") && !body.startsWith("-")) {
    body = `+${body}`;
  }
  const terms = [];
  TERM_TOKEN_RE.lastIndex = 0;
  let m;
  while ((m = TERM_TOKEN_RE.exec(body)) !== null) {
    const sign = m[1] === "-" ? -1 : 1;
    const mag = Number(m[2]);
    if (!Number.isFinite(mag)) return { isMultiTerm: false, terms: [], sum: 0 };
    terms.push(round2(sign * mag));
  }
  if (terms.length < 2) {
    return { isMultiTerm: false, terms: [], sum: 0 };
  }
  const sum = round2(terms.reduce((acc, v) => acc + v, 0));
  return { isMultiTerm: true, terms, sum };
}

function splitNoteIntoSegments_(noteText, targetTermCount = 0) {
  const raw = String(noteText ?? "")
    .replace(AUTO_COMM_STRIP_RE, "")
    .trim();
  if (!raw) return { segments: [], removedAmounts: new Set(), movingToAmounts: new Set() };

  const paragraphs = raw.split(/\r?\n\s*\r?\n/);
  const lines = [];
  const removedAmounts = new Set();
  const movingToAmounts = new Set();

  for (const para of paragraphs) {
    const pClean = para.trim();
    if (!pClean) continue;
    const isRemovedBlock = /\bremoved\s+this\b/i.test(pClean);
    const isMovingToBlock = /\bmoving\s+to\b/i.test(pClean);

    if (isRemovedBlock || isMovingToBlock) {
      const nums = extractNumericValuesFromSegment_(pClean);
      for (const n of nums) {
        if (isRemovedBlock) removedAmounts.add(n.absVal.toFixed(2));
        if (isMovingToBlock) movingToAmounts.add(n.absVal.toFixed(2));
      }
      if (isRemovedBlock) continue;
    }

    for (const rawLine of pClean.split(/\r?\n/)) {
      const line = rawLine.trim();
      if (!line) continue;
      if (line === "---") continue;
      if (AUTO_NOTE_LINE_RE.test(line)) {
        // Keep `[Note: ...]` multiplier lines (e.g. "2 x £1,755.09") for Pass 1b when no other line explains it
        if (!/\d+\s*[x×]\s*£?\s*\d/i.test(line)) continue;
      }
      if (STANDALONE_DATE_RE.test(line)) continue;
      if (/^moving\s+to\s+(?:jan|feb|mar|apr|may|jun|jul|aug|sep|oct|nov|dec)/i.test(line)) {
        continue;
      }
      lines.push(line);
    }
  }

  let segments = [...lines];

  // Further split inline multi-item lines when we have fewer segments than formula terms
  if (targetTermCount > 0 && segments.length < targetTermCount) {
    const expanded = [];
    for (const seg of segments) {
      // Split on ellipsis ("... ") separating distinct notes
      if (seg.includes("...")) {
        const parts = seg.split(/\.\.\.+\s*/).map((p) => p.trim()).filter(Boolean);
        if (parts.length > 1) {
          expanded.push(...parts);
          continue;
        }
      }
      // Split on ". " followed by a currency/capitalized vendor clause when the line has >= 2 amounts
      const segNums = extractNumericValuesFromSegment_(seg);
      if (segNums.length >= 2 && /\.\s+(?=[A-Z£+-])/.test(seg)) {
        const parts = seg.split(/\.\s+(?=[A-Z£+-])/).map((p) => p.trim()).filter(Boolean);
        if (parts.length > 1) {
          expanded.push(...parts);
          continue;
        }
      }
      // Split on ", but " contrasting two distinct invoice/tax amounts
      if (segNums.length >= 2 && /,\s+but\s+/i.test(seg)) {
        const parts = seg.split(/,\s+but\s+/i).map((p) => p.trim()).filter(Boolean);
        if (parts.length > 1) {
          expanded.push(...parts);
          continue;
        }
      }
      expanded.push(seg);
    }
    segments = expanded;
  }

  return { segments, removedAmounts, movingToAmounts };
}

function singularizeLoanLabel_(label) {
  const s = String(label || "").trim();
  if (/^bounce\s+back\s+loans$/i.test(s)) return "Bounce Back Loan payment";
  if (/^loans$/i.test(s)) return "Loan payment";
  return s;
}

/**
 * Builds a cross-month dictionary `Map<"${targetRowKey}::${absAmt.toFixed(2)}", string>`
 * from all `(targetRowKey, rawFormula, noteText)` entries for a single client.
 */
export function buildClientCategoryTermDictionary(entries = []) {
  const dict = new Map();
  for (const entry of entries || []) {
    const trk = String(entry?.targetRowKey || "").trim();
    const noteText = String(entry?.noteText || "").trim();
    if (!trk || !noteText) continue;
    const { segments } = splitNoteIntoSegments_(noteText, 0);
    for (const seg of segments) {
      const nums = extractNumericValuesFromSegment_(seg);
      if (nums.length === 0) continue;
      const baseLabel = singularizeLoanLabel_(stripLeadingAmountsFromLabel_(seg));
      const title = cleanTitleText_(baseLabel, "", 72);
      if (!title || title.length < 3) continue;
      // Only learn unambiguous labels (ignore vague scratchpad lines containing "moving to" / "removed")
      if (/\b(?:moving\s+to|removed\s+this|actual\s+vat\s+return\s+is)\b/i.test(seg)) continue;
      for (const n of nums) {
        if (n.absVal < 1) continue;
        const key = `${trk}::${n.absVal.toFixed(2)}`;
        if (!dict.has(key)) {
          dict.set(key, title);
        }
      }
    }
  }
  return dict;
}

function cancelExplicitScratchpadPairs_(terms, { movingToAmounts, removedAmounts }) {
  const cancellable = new Set([...movingToAmounts, ...removedAmounts]);
  if (cancellable.size === 0) return terms;
  const used = new Array(terms.length).fill(false);
  for (let i = 0; i < terms.length; i++) {
    if (used[i]) continue;
    const t = terms[i];
    const key = Math.abs(t).toFixed(2);
    if (!cancellable.has(key)) continue;
    for (let j = i + 1; j < terms.length; j++) {
      if (used[j]) continue;
      if (Math.abs(terms[i] + terms[j]) < 0.005) {
        used[i] = true;
        used[j] = true;
        break;
      }
    }
  }
  const remaining = terms.filter((_, idx) => !used[idx]);
  return remaining.length >= 1 ? remaining : terms;
}

function doesSegmentMatchTerm_(seg, term) {
  const absT = Math.abs(term);
  const termSign = term < 0 ? -1 : 1;
  const nums = extractNumericValuesFromSegment_(seg);
  for (const n of nums) {
    if (Math.abs(n.absVal - absT) <= 0.02) {
      return { matched: true, signMatch: n.hasSign ? n.sign === termSign : true, hasSign: n.hasSign };
    }
    if (n.isVatGrossed && Math.abs(n.absVal - absT) <= 0.05) {
      return { matched: true, signMatch: n.hasSign ? n.sign === termSign : true, hasSign: n.hasSign };
    }
  }
  return { matched: false, signMatch: false, hasSign: false };
}

function formatLabelForTermSegment_(seg, fallbackLabel) {
  const cleaned = singularizeLoanLabel_(stripLeadingAmountsFromLabel_(seg));
  return cleanTitleText_(cleaned || seg, fallbackLabel, 80);
}

/**
 * Decomposes a single multi-term arithmetic `legacy_backfill` item (`=a+b-c`)
 * into one individual `delta` item per effective term.
 * Returns `null` if the item is not eligible or already decomposed.
 */
/**
 * Decomposes a single multi-term arithmetic `legacy_backfill` item (`=a+b-c`)
 * into one individual `delta` item per effective term.
 * Returns `null` if the item is not eligible or already decomposed.
 * @param {object} [params]
 * @param {any} [params.item]
 * @param {string} [params.rawFormula]
 * @param {string} [params.noteText]
 * @param {any} [params.termDictionary]
 * @param {any} [params.categoryMeta]
 */
export function decomposeMultiTermArithmeticItem({
  item = null,
  rawFormula = "",
  noteText = "",
  termDictionary = null,
  categoryMeta = null,
} = {}) {
  if (!item || typeof item !== "object") return null;
  if (item.source_kind !== "legacy_backfill" && item.sourceKind !== "legacy_backfill") return null;
  if ((item.effect_mode || item.effectMode) !== "delta") return null;
  const meta = categoryMeta || resolveComposableCategoryMeta(item.target_row_key || item.targetRowKey);
  if (!meta) return null;

  const parsed = parseSignedArithmeticTerms(rawFormula);
  if (!parsed.isMultiTerm) return null;

  const itemAmt = round2(item.amount ?? 0);
  if (Math.abs(parsed.sum - itemAmt) > 0.005) return null;

  const cleanNote = String(noteText ?? item.client_note ?? item.clientNote ?? "").trim();
  const { segments, removedAmounts, movingToAmounts } = splitNoteIntoSegments_(cleanNote, parsed.terms.length);
  const hasExplicitCancel =
    /\b(?:moving\s+to|removed\s+this)\b/i.test(cleanNote) &&
    (movingToAmounts.size > 0 || removedAmounts.size > 0);
  const effectiveTerms = hasExplicitCancel
    ? cancelExplicitScratchpadPairs_(parsed.terms, { movingToAmounts, removedAmounts })
    : parsed.terms;

  // Double-check exact zero-drift sum after optional scratchpad cancellation
  const effSum = round2(effectiveTerms.reduce((acc, v) => acc + v, 0));
  if (Math.abs(effSum - itemAmt) > 0.005) return null;

  const titles = new Array(effectiveTerms.length).fill("");
  const consumedSegs = new Array(segments.length).fill(false);

  // Special variance pattern: 2 terms (+forecast, -actual) with single "Actual <X> is £<abs(t2)>" note
  if (
    effectiveTerms.length === 2 &&
    effectiveTerms[0] > 0 &&
    effectiveTerms[1] < 0 &&
    segments.length === 1 &&
    /^actual\s+(.+?)\s+is\s+£?\s*[\d,]+(?:\.\d+)?/i.test(segments[0])
  ) {
    const m = /^actual\s+(.+?)\s+is\s+/i.exec(segments[0]);
    const noun = cleanTitleText_(m ? m[1] : meta.label, meta.label, 50);
    titles[0] = cleanTitleText_(`Reverse modelled ${meta.label.toLowerCase()} forecast`, "Reverse forecast", 80);
    titles[1] = cleanTitleText_(`Actual ${noun}`, `Actual ${meta.label.toLowerCase()}`, 80);
    consumedSegs[0] = true;
  }

  // Pass 1: Match each term to an unconsumed note segment containing its exact (or +VAT / k) amount.
  // Allow shared multi-amount segments (e.g. "£898.56 + £331.39 - Bounce Back Loans" or "PLUS £1,500 + £1,300 paid in by Peter")
  // to name all amounts mentioned on that segment.
  const segMatchCounts = new Array(segments.length).fill(0);
  const segCapacity = segments.map((s) => Math.max(1, extractNumericValuesFromSegment_(s).length));
  for (let i = 0; i < effectiveTerms.length; i++) {
    if (titles[i]) continue;
    const t = effectiveTerms[i];
    // Prefer sign-matched unconsumed single-amount segment first
    let hitIdx = -1;
    let bestScore = -1;
    for (let sIdx = 0; sIdx < segments.length; sIdx++) {
      if (consumedSegs[sIdx] || segMatchCounts[sIdx] >= segCapacity[sIdx]) continue;
      const mInfo = doesSegmentMatchTerm_(segments[sIdx], t);
      if (!mInfo.matched) continue;
      const score = (mInfo.hasSign && mInfo.signMatch ? 4 : mInfo.signMatch ? 2 : 0) + (segCapacity[sIdx] === 1 ? 1 : 0);
      if (score > bestScore) {
        bestScore = score;
        hitIdx = sIdx;
      }
    }
    if (hitIdx >= 0) {
      titles[i] = formatLabelForTermSegment_(segments[hitIdx], `${meta.label} adjustment`);
      segMatchCounts[hitIdx] += 1;
      if (segMatchCounts[hitIdx] >= segCapacity[hitIdx]) {
        consumedSegs[hitIdx] = true;
      }
    }
  }

  // Pass 1b: Handle repeated identical amounts described as "2 x £1,755.09"
  for (let i = 0; i < effectiveTerms.length; i++) {
    if (titles[i]) continue;
    const absT = Math.abs(effectiveTerms[i]);
    const multIdx = segments.findIndex((s) => {
      if (!/[x×]/i.test(s)) return false;
      return doesSegmentMatchTerm_(s, absT).matched;
    });
    if (multIdx >= 0) {
      titles[i] = formatLabelForTermSegment_(segments[multIdx], `${meta.label} adjustment`);
    }
  }

  // Pass 2: Positional / minor-typo match when remaining unmatched terms == remaining unconsumed segments
  const unmatchedTermIdxs = [];
  for (let i = 0; i < effectiveTerms.length; i++) {
    if (!titles[i]) unmatchedTermIdxs.push(i);
  }
  const unusedSegIdxs = [];
  for (let sIdx = 0; sIdx < segments.length; sIdx++) {
    if (!consumedSegs[sIdx] && segMatchCounts[sIdx] === 0) unusedSegIdxs.push(sIdx);
  }
  if (unmatchedTermIdxs.length > 0 && unmatchedTermIdxs.length === unusedSegIdxs.length) {
    for (let k = 0; k < unmatchedTermIdxs.length; k++) {
      const ti = unmatchedTermIdxs[k];
      const si = unusedSegIdxs[k];
      titles[ti] = formatLabelForTermSegment_(segments[si], `${meta.label} adjustment`);
      consumedSegs[si] = true;
    }
  }

  // Pass 3: Cross-month client/category term dictionary lookup
  if (termDictionary instanceof Map) {
    for (let i = 0; i < effectiveTerms.length; i++) {
      if (titles[i]) continue;
      const key = `${meta.targetRowKey}::${Math.abs(effectiveTerms[i]).toFixed(2)}`;
      if (termDictionary.has(key)) {
        titles[i] = cleanTitleText_(termDictionary.get(key), `${meta.label} adjustment`, 80);
      }
    }
  }

  // Pass 4: Clean descriptive fallback
  for (let i = 0; i < effectiveTerms.length; i++) {
    if (!titles[i]) {
      titles[i] = `${meta.label} adjustment (${i + 1})`;
    }
  }

  const baseMeta =
    item.metadata && typeof item.metadata === "object" && !Array.isArray(item.metadata)
      ? item.metadata
      : {};
  const clientId = item.client_id || item.clientId;
  const clientName = item.client_name || item.clientName || "";
  const periodYm = item.period_ym || item.periodYm;
  const pipelineScope = item.pipeline_scope || item.pipelineScope || "both";
  const internalNote = item.internal_note ?? item.internalNote ?? "";

  return effectiveTerms.map((amt, idx) => ({
    client_id: clientId,
    client_name: clientName,
    schedule_id: null,
    target_row_key: meta.targetRowKey,
    period_ym: periodYm,
    pipeline_scope: pipelineScope,
    effect_mode: "delta",
    source_kind: "legacy_backfill",
    leg_role: null,
    amount: round2(amt),
    formula_expr: "",
    semantic_formula: "",
    title: titles[idx],
    client_note: "",
    internal_note: internalNote,
    is_active: item.is_active !== false && item.isActive !== false,
    sort_order: idx,
    created_by: "decompose_cli",
    updated_by: "decompose_cli",
    metadata: {
      ...baseMeta,
      decomposedFromLegacyId: item.id,
      originalFormula: String(rawFormula).trim(),
      ...(cleanNote && idx === 0 ? { originalCellNote: cleanNote.slice(0, 600) } : {}),
    },
  }));
}

function parsePinBaseExpression_(expr, meta = null, periodYm = "", opts = {}) {
  const s = String(expr || "").trim();
  if (!s.startsWith("=")) return null;
  const matchesOwnBase_ = (refToken) => {
    if (!meta) return true;
    const tok = String(refToken || "").trim();
    const semMatch = /^@\{(cash\.[^:}]+)(?::([^}]+))?\}$/i.exec(tok);
    if (semMatch) {
      const refKey = semMatch[1].toLowerCase();
      const refPeriod = semMatch[2] ? String(semMatch[2]).trim() : "";
      if (periodYm && refPeriod && refPeriod !== periodYm) return false;
      const allowedKeys = [meta.primaryBaseSemanticKey, meta.secondaryBaseSemanticKey]
        .filter(Boolean)
        .map((k) => `cash.${String(k).toLowerCase()}`);
      return allowedKeys.includes(refKey);
    }
    const cellMatch = /^\$?([A-Z]{1,3})\$?(\d+)$/i.exec(tok);
    if (cellMatch) {
      const refRow = Number(cellMatch[2]);
      const allowedRows = [meta.primaryBaseRow, meta.secondaryBaseRow].filter(Boolean).map(Number);
      if (!allowedRows.includes(refRow)) return false;
      const expectedCol = opts?.expectedColLetter ? String(opts.expectedColLetter).toUpperCase() : "";
      if (expectedCol && cellMatch[1].toUpperCase() !== expectedCol) return false;
      return true;
    }
    if (
      Number(meta?.secondaryIncludesPipelineRow) === 48 &&
      (/^\(\s*@\{cash\.secondary\.confirmed_cash_incoming(?::[^}]+)?\}\s*\+\s*@\{cash\.secondary\.pipeline_cash_incoming(?::[^}]+)?\}\s*\)$/i.test(tok) ||
        /^\(\s*\$?[A-Z]{1,3}\$?47\s*\+\s*\$?[A-Z]{1,3}\$?48\s*\)$/i.test(tok))
    ) {
      return true;
    }
    return false;
  };
  const pinAtom = "(\\([^)]+\\)|@\\{cash\\.[^}]+\\}|\\$?[A-Z]{1,3}\\$?\\d+)";
  // Pattern 1: =TARGET - REF   (e.g. =-5906.86-T16 or =-5906.86-@{cash.primary.other_expenses_outgoing:2026-10})
  const m1 = new RegExp(`^=\\s*([+-]?\\d+(?:\\.\\d+)?)\\s*-\\s*${pinAtom}$`, "i").exec(s);
  if (m1) return matchesOwnBase_(m1[2]) ? round2(parseFloat(m1[1])) : null;
  // Pattern 2: =-REF +/- TARGET (e.g. =-P16-3175.46 or =-@{cash.primary.other_expenses_outgoing:2026-06}-3175.46)
  const m2 = new RegExp(`^=\\s*-\\s*${pinAtom}\\s*([+-]\\s*\\d+(?:\\.\\d+)?)$`, "i").exec(s);
  if (m2) return matchesOwnBase_(m2[1]) ? round2(parseFloat(m2[2].replace(/\s+/g, ""))) : null;
  // Pattern 3: =-REF (target = 0)
  const m3 = new RegExp(`^=\\s*-\\s*${pinAtom}$`, "i").exec(s);
  if (m3) return matchesOwnBase_(m3[1]) ? 0 : null;
  return null;
}

/**
 * Normalizes or decomposes an item carrying an `[Auto Commission Cash: ±X]` marker.
 * Returns:
 *   - `{ action: 'update_in_place', patch }` for pure commission items
 *   - `{ action: 'replace', items }` for compound `delta + commission` or `pin_total + commission`
 *   - `null` when no action is needed (already clean / idempotent)
 * @param {object} [params]
 * @param {any} [params.item]
 * @param {string} [params.rawFormula]
 * @param {string} [params.rawSemFormula]
 * @param {string} [params.noteText]
 * @param {any} [params.categoryMeta]
 */
export function decomposeAutoCommissionItem({
  item = null,
  rawFormula = "",
  rawSemFormula = "",
  noteText = undefined,
  categoryMeta = null,
} = {}) {
  if (!item || typeof item !== "object") return null;
  const meta = categoryMeta || resolveComposableCategoryMeta(item.target_row_key || item.targetRowKey);
  if (!meta) return null;

  const combinedNote = String(noteText ?? item.client_note ?? item.clientNote ?? "");
  const m = AUTO_COMM_MARKER_RE.exec(combinedNote);
  if (!m) return null;

  const commAmt = round2(Number(m[1]));
  const strippedNote = combinedNote.replace(AUTO_COMM_STRIP_RE, "").trim();
  const effectMode = String(item.effect_mode || item.effectMode || "delta");
  const itemAmt = round2(item.amount ?? 0);
  const formulaStr = String(rawFormula || item.formula_expr || item.formulaExpr || "").trim();
  const semFormulaStr = String(rawSemFormula || item.semantic_formula || item.semanticFormula || "").trim();

  const clientId = item.client_id || item.clientId;
  const clientName = item.client_name || item.clientName || "";
  const periodYm = item.period_ym || item.periodYm;
  const pipelineScope = item.pipeline_scope || item.pipelineScope || "both";
  const baseMeta =
    item.metadata && typeof item.metadata === "object" && !Array.isArray(item.metadata)
      ? item.metadata
      : {};

  // Subcase 1: Pure commission item
  if (
    !formulaStr &&
    !semFormulaStr &&
    !strippedNote &&
    Math.abs(itemAmt - commAmt) < 0.01
  ) {
    const srcKind = item.source_kind || item.sourceKind;
    if (
      srcKind === "commission_auto" &&
      effectMode === "delta" &&
      String(item.client_note ?? item.clientNote ?? "") === "" &&
      item.title === "Commission payout timing adjustment"
    ) {
      return null;
    }
    return {
      action: "update_in_place",
      patch: {
        source_kind: "commission_auto",
        effect_mode: "delta",
        title: "Commission payout timing adjustment",
        client_note: "",
        sort_order: 50,
        updated_by: "decompose_cli",
        metadata: {
          ...baseMeta,
          normalizedFromLegacyId: item.id,
        },
      },
    };
  }

  // Subcase 2: Compound delta + commission (no formula)
  if (
    effectMode === "delta" &&
    !formulaStr &&
    !semFormulaStr &&
    (strippedNote.length > 0 || Math.abs(itemAmt - commAmt) >= 0.01)
  ) {
    const baseDelta = round2(itemAmt - commAmt);
    const baseTitle = cleanTitleText_(strippedNote, "Forecast adjustment", 80);
    const items = [];
    if (Math.abs(baseDelta) >= 0.005 || strippedNote.length > 0) {
      items.push({
        client_id: clientId,
        client_name: clientName,
        schedule_id: null,
        target_row_key: meta.targetRowKey,
        period_ym: periodYm,
        pipeline_scope: pipelineScope,
        effect_mode: "delta",
        source_kind: "legacy_backfill",
        leg_role: null,
        amount: baseDelta,
        formula_expr: "",
        semantic_formula: "",
        title: baseTitle,
        client_note: strippedNote.length > 80 ? sanitizeNoteLineText_(strippedNote, 400) : "",
        internal_note: item.internal_note ?? item.internalNote ?? "",
        is_active: item.is_active !== false && item.isActive !== false,
        sort_order: 0,
        created_by: "decompose_cli",
        updated_by: "decompose_cli",
        metadata: {
          ...baseMeta,
          decomposedFromLegacyId: item.id,
        },
      });
    }
    items.push({
      client_id: clientId,
      client_name: clientName,
      schedule_id: null,
      target_row_key: meta.targetRowKey,
      period_ym: periodYm,
      pipeline_scope: pipelineScope,
      effect_mode: "delta",
      source_kind: "commission_auto",
      leg_role: null,
      amount: commAmt,
      formula_expr: "",
      semantic_formula: "",
      title: "Commission payout timing adjustment",
      client_note: "",
      internal_note: "",
      is_active: item.is_active !== false && item.isActive !== false,
      sort_order: 50,
      created_by: "decompose_cli",
      updated_by: "decompose_cli",
      metadata: {
        ...baseMeta,
        decomposedFromLegacyId: item.id,
      },
    });
    return { action: "replace", items };
  }

  // Subcase 3: Compound pin_total + commission formula (e.g. =-5906.86-T16+(609.37) or =-P16-3175.46+(475))
  if (effectMode === "formula" && (semFormulaStr || formulaStr) && meta.primaryBaseRow) {
    const candidateExpr = semFormulaStr.startsWith("=") ? semFormulaStr : formulaStr;
    const tailMatch = /([+-])\s*\(\s*(\d+(?:\.\d+)?)\s*\)\s*$/.exec(candidateExpr);
    if (!tailMatch) return null;
    const tailSigned = round2((tailMatch[1] === "-" ? -1 : 1) * Number(tailMatch[2]));
    if (Math.abs(tailSigned - commAmt) > 0.01) return null;
    const baseExpr = candidateExpr.slice(0, tailMatch.index).trim();
    const pinTarget = parsePinBaseExpression_(baseExpr, meta, periodYm);
    if (pinTarget === null) return null;

    const pinTitle = strippedNote
      ? cleanTitleText_(strippedNote, `Reconciled ${meta.label.toLowerCase()} total`, 80)
      : `Reconciled ${meta.label.toLowerCase()} total`;

    return {
      action: "replace",
      items: [
        {
          client_id: clientId,
          client_name: clientName,
          schedule_id: null,
          target_row_key: meta.targetRowKey,
          period_ym: periodYm,
          pipeline_scope: pipelineScope,
          effect_mode: "pin_total",
          source_kind: "legacy_backfill",
          leg_role: null,
          amount: pinTarget,
          formula_expr: "",
          semantic_formula: "",
          title: pinTitle,
          client_note: strippedNote.length > 80 ? sanitizeNoteLineText_(strippedNote, 400) : "",
          internal_note: item.internal_note ?? item.internalNote ?? "",
          is_active: item.is_active !== false && item.isActive !== false,
          sort_order: 0,
          created_by: "decompose_cli",
          updated_by: "decompose_cli",
          metadata: {
            ...baseMeta,
            decomposedFromLegacyId: item.id,
            originalFormula: formulaStr,
          },
        },
        {
          client_id: clientId,
          client_name: clientName,
          schedule_id: null,
          target_row_key: meta.targetRowKey,
          period_ym: periodYm,
          pipeline_scope: pipelineScope,
          effect_mode: "delta",
          source_kind: "commission_auto",
          leg_role: null,
          amount: commAmt,
          formula_expr: "",
          semantic_formula: "",
          title: "Commission payout timing adjustment",
          client_note: "",
          internal_note: "",
          is_active: item.is_active !== false && item.isActive !== false,
          sort_order: 50,
          created_by: "decompose_cli",
          updated_by: "decompose_cli",
          metadata: {
            ...baseMeta,
            decomposedFromLegacyId: item.id,
            originalFormula: formulaStr,
          },
        },
      ],
    };
  }

  return null;
}
