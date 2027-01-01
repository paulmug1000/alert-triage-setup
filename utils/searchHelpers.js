import { createBoundedMap } from "./boundedLruMap.js";

const ALNUM_CHAR_RE = /[\p{L}\p{N}]/u;
const PRE_QUOTE_BREAK_RE = /[\s([:+\-=]/;
const COMPILED_QUERY_CACHE = createBoundedMap(250);
const EMPTY_COMPILED_QUERY = Object.freeze({
  raw: "",
  rawLower: "",
  phrases: Object.freeze([]),
  tokens: Object.freeze([]),
  terms: Object.freeze([]),
  hasQuotes: false,
  isEmpty: true,
});

function isOpeningQuote(ch) {
  return ch === '"' || ch === "\u201C";
}

function isEffectiveOpeningQuote(str, idx) {
  const ch = str[idx];
  if (isOpeningQuote(ch)) return true;
  if (ch === "\u201D" && idx + 1 < str.length && ALNUM_CHAR_RE.test(str[idx + 1])) {
    for (let k = idx + 1; k < str.length; k++) {
      if (str[k] === "\u201D" || str[k] === '"') return true;
    }
  }
  return false;
}

function isClosingQuoteFor(openCh, ch) {
  if (openCh === '"') return ch === '"';
  return ch === "\u201D" || ch === '"';
}

function isQuoteChar(ch) {
  return ch === '"' || ch === "\u201C" || ch === "\u201D";
}

function filterStandalonePunctuationTokens(tokens) {
  if (!Array.isArray(tokens) || tokens.length === 0) return [];
  const meaningful = tokens.filter((tok) => ALNUM_CHAR_RE.test(tok));
  return meaningful;
}

/**
 * Parses a search query into quoted exact phrases and unquoted tokens.
 * - Straight (`"..."`) and curly (`“...”`) double quotes denote exact phrases.
 * - An unclosed opening quote at the start of a token is treated as an in-progress phrase.
 * - Single quotes / apostrophes and mid-word inch marks (e.g. `12"`) are preserved verbatim.
 * - Standalone punctuation separators outside quotes are dropped when at least one
 *   phrase or alphanumeric token is present (falling back to raw tokens if punctuation-only).
 *
 * @param {any} query
 * @param {{ preserveCase?: boolean }} [options]
 * @returns {{
 *   raw: string,
 *   rawLower: string,
 *   phrases: string[],
 *   tokens: string[],
 *   terms: string[],
 *   hasQuotes: boolean,
 *   isEmpty: boolean,
 * }}
 */
export function parseSearchQuery(query, { preserveCase = false } = {}) {
  const raw = String(query ?? "").trim();
  const rawLower = raw.toLowerCase();
  if (!raw) {
    return {
      raw: "",
      rawLower: "",
      phrases: [],
      tokens: [],
      terms: [],
      hasQuotes: false,
      isEmpty: true,
    };
  }

  const src = preserveCase ? raw : rawLower;
  const len = src.length;
  const phrases = [];
  const rawUnquotedTokens = [];
  let hasQuotes = false;
  let i = 0;

  while (i < len) {
    while (i < len && /\s/.test(src[i])) i++;
    if (i >= len) break;

    if (isEffectiveOpeningQuote(src, i)) {
      hasQuotes = true;
      const openCh = src[i];
      i++;
      const start = i;
      while (i < len && !isClosingQuoteFor(openCh, src[i])) {
        i++;
      }
      const phrase = src.slice(start, i).trim();
      if (phrase) phrases.push(phrase);
      if (i < len && isClosingQuoteFor(openCh, src[i])) {
        i++;
      }
      continue;
    }

    const start = i;
    while (i < len && !/\s/.test(src[i])) {
      if (isEffectiveOpeningQuote(src, i) && i > start && PRE_QUOTE_BREAK_RE.test(src[i - 1])) {
        break;
      }
      i++;
    }
    const tok = src.slice(start, i).trim();
    if (tok) {
      // Ignore stray lone closing curly quote token
      if (tok.length === 1 && isQuoteChar(tok)) {
        hasQuotes = true;
      } else {
        rawUnquotedTokens.push(tok);
      }
    }
  }

  const meaningfulTokens = filterStandalonePunctuationTokens(rawUnquotedTokens);
  let tokens;
  if (phrases.length > 0 || meaningfulTokens.length > 0) {
    tokens = meaningfulTokens;
  } else {
    tokens = rawUnquotedTokens;
  }

  const terms = [...phrases, ...tokens];
  const isEmpty = terms.length === 0;

  return {
    raw,
    rawLower,
    phrases,
    tokens,
    terms,
    hasQuotes,
    isEmpty,
  };
}

/**
 * Compiles and caches a lowercased parsed search query.
 * @param {any} query
 */
export function compileSearchQuery(query) {
  if (
    query &&
    typeof query === "object" &&
    Array.isArray(query.phrases) &&
    Array.isArray(query.tokens) &&
    typeof query.isEmpty === "boolean"
  ) {
    return query;
  }
  const key = String(query ?? "").trim();
  if (!key) {
    return EMPTY_COMPILED_QUERY;
  }
  const cached = COMPILED_QUERY_CACHE.get(key);
  if (cached) return cached;
  const parsed = parseSearchQuery(key, { preserveCase: false });
  Object.freeze(parsed.phrases);
  Object.freeze(parsed.tokens);
  Object.freeze(parsed.terms);
  Object.freeze(parsed);
  COMPILED_QUERY_CACHE.set(key, parsed);
  return parsed;
}

/**
 * Splits a search query into effective search terms (quoted phrases + unquoted tokens),
 * dropping standalone punctuation separator tokens when alphanumeric tokens or phrases exist.
 * @param {any} query
 * @param {{ preserveCase?: boolean }} [options]
 * @returns {string[]}
 */
export function tokenizeJobSearchQuery(query, { preserveCase = false } = {}) {
  return parseSearchQuery(query, { preserveCase }).terms;
}

/**
 * Finds the first index of `phraseLower` in `textLower` respecting alphanumeric edge
 * boundaries (pure `indexOf` loop — no regex lookbehind, zero ReDoS risk).
 * @param {string} textLower
 * @param {string} phraseLower
 * @param {number} [fromIndex]
 * @returns {number}
 */
export function findExactPhraseIndex(textLower, phraseLower, fromIndex = 0) {
  if (!textLower || !phraseLower) return -1;
  const pLen = phraseLower.length;
  const tLen = textLower.length;
  if (pLen === 0 || pLen > tLen) return -1;

  const checkLeft = ALNUM_CHAR_RE.test(phraseLower[0]);
  const checkRight = ALNUM_CHAR_RE.test(phraseLower[pLen - 1]);
  let pos = Math.max(0, fromIndex);

  while (pos <= tLen - pLen) {
    const idx = textLower.indexOf(phraseLower, pos);
    if (idx === -1) return -1;

    const leftOk = !checkLeft || idx === 0 || !ALNUM_CHAR_RE.test(textLower[idx - 1]);
    const endIdx = idx + pLen;
    const rightOk = !checkRight || endIdx >= tLen || !ALNUM_CHAR_RE.test(textLower[endIdx]);

    if (leftOk && rightOk) return idx;
    pos = idx + 1;
  }
  return -1;
}

/**
 * Returns true if `textLower` contains `phraseLower` respecting alphanumeric edge boundaries.
 * @param {string} textLower
 * @param {string} phraseLower
 * @returns {boolean}
 */
export function textContainsExactPhrase(textLower, phraseLower) {
  return findExactPhraseIndex(textLower, phraseLower, 0) !== -1;
}

function normalizeHaystack(haystackOrFields) {
  if (Array.isArray(haystackOrFields)) {
    const parts = [];
    for (let i = 0; i < haystackOrFields.length; i++) {
      const val = haystackOrFields[i];
      if (val === null || val === undefined) continue;
      const s = String(val).trim();
      if (s) parts.push(s.toLowerCase());
    }
    return parts.join("\n");
  }
  if (haystackOrFields === null || haystackOrFields === undefined) return "";
  return String(haystackOrFields).toLowerCase();
}

function matchesNumericAmount(token, numericAmounts) {
  if (!Array.isArray(numericAmounts) || numericAmounts.length === 0) return false;
  let s = String(token || "").trim();
  if (!s) return false;
  const isParenNeg = s.startsWith("(") && s.endsWith(")");
  s = s.replaceAll("£", "").replaceAll("$", "").replaceAll("€", "").replace(/\s+/g, "");
  if (isParenNeg) s = s.slice(1, -1);
  const isNeg = isParenNeg || s.startsWith("-") || s.startsWith("\u2212");
  if (s.startsWith("-") || s.startsWith("\u2212")) s = s.slice(1);
  if (!s || !/^\d[\d.,]*$/.test(s)) return false;

  const lastComma = s.lastIndexOf(",");
  const lastDot = s.lastIndexOf(".");
  let normalized = "";
  if (lastComma !== -1 && lastDot !== -1) {
    normalized = lastComma > lastDot ? s.replaceAll(".", "").replace(",", ".") : s.replaceAll(",", "");
  } else if (lastComma !== -1) {
    const afterComma = s.slice(lastComma + 1);
    const commaCount = (s.match(/,/g) || []).length;
    if (commaCount === 1 && /^\d{1,2}$/.test(afterComma)) {
      normalized = s.replace(",", ".");
    } else if (/^\d{1,3}(?:,\d{3})+$/.test(s)) {
      normalized = s.replaceAll(",", "");
    } else {
      return false;
    }
  } else if (lastDot !== -1) {
    const dotCount = (s.match(/\./g) || []).length;
    if (dotCount > 1) {
      if (/^\d{1,3}(?:\.\d{3})+$/.test(s)) normalized = s.replaceAll(".", "");
      else return false;
    } else if (/^\d{1,2}$/.test(s.slice(lastDot + 1))) {
      normalized = s;
    } else {
      return false;
    }
  } else {
    normalized = s;
  }
  if (!/^\d+(?:\.\d{1,2})?$/.test(normalized)) return false;
  const absVal = parseFloat(normalized);
  if (!Number.isFinite(absVal)) return false;
  const signedVal = isNeg ? -absVal : absVal;
  for (let i = 0; i < numericAmounts.length; i++) {
    const amt = Number(numericAmounts[i]);
    if (!Number.isFinite(amt) || amt === 0) continue;
    if (isNeg ? Math.abs(amt - signedVal) < 0.009 : Math.abs(Math.abs(amt) - absVal) < 0.009) {
      return true;
    }
  }
  return false;
}

/**
 * Evaluates a pre-compiled search query against a haystack string or array of field values.
 * @param {string | any[]} haystackOrFields
 * @param {any} parsed
 * @param {{ matchAll?: boolean, emptyReturnsFalse?: boolean, numericAmounts?: number[] | null }} [options]
 * @returns {boolean}
 */
export function matchesCompiledSearchQuery(
  haystackOrFields,
  parsed,
  { matchAll = true, emptyReturnsFalse = false, numericAmounts = null } = {}
) {
  const compiled = compileSearchQuery(parsed);
  if (compiled.isEmpty) {
    return !emptyReturnsFalse;
  }
  const haystack = normalizeHaystack(haystackOrFields);
  if (!haystack) return false;

  const { phrases, tokens } = compiled;
  if (matchAll) {
    for (let i = 0; i < phrases.length; i++) {
      if (!textContainsExactPhrase(haystack, phrases[i])) return false;
    }
    for (let i = 0; i < tokens.length; i++) {
      const tok = tokens[i];
      if (!haystack.includes(tok) && !matchesNumericAmount(tok, numericAmounts)) {
        return false;
      }
    }
    return true;
  }

  for (let i = 0; i < phrases.length; i++) {
    if (textContainsExactPhrase(haystack, phrases[i])) return true;
  }
  for (let i = 0; i < tokens.length; i++) {
    const tok = tokens[i];
    if (haystack.includes(tok) || matchesNumericAmount(tok, numericAmounts)) {
      return true;
    }
  }
  return false;
}

/**
 * Evaluates a raw search query against a haystack string or array of field values.
 * @param {string | any[]} haystackOrFields
 * @param {any} query
 * @param {{ matchAll?: boolean, emptyReturnsFalse?: boolean, numericAmounts?: number[] | null }} [options]
 * @returns {boolean}
 */
export function matchesSearchQuery(haystackOrFields, query, options = {}) {
  return matchesCompiledSearchQuery(haystackOrFields, compileSearchQuery(query), options);
}

/**
 * Finds the earliest character offset matching any exact phrase or token in `textLower`.
 * @param {string} textLower
 * @param {any} queryOrParsed
 * @returns {number}
 */
export function findFirstSearchMatchIndex(textLower, queryOrParsed) {
  if (!textLower) return -1;
  const parsed = compileSearchQuery(queryOrParsed);
  if (parsed.isEmpty) return -1;

  let bestIdx = -1;
  for (let i = 0; i < parsed.phrases.length; i++) {
    const idx = findExactPhraseIndex(textLower, parsed.phrases[i], 0);
    if (idx !== -1 && (bestIdx === -1 || idx < bestIdx)) bestIdx = idx;
  }
  for (let i = 0; i < parsed.tokens.length; i++) {
    const idx = textLower.indexOf(parsed.tokens[i]);
    if (idx !== -1 && (bestIdx === -1 || idx < bestIdx)) bestIdx = idx;
  }
  return bestIdx;
}

/**
 * Returns sorted, non-overlapping `[start, end]` highlight ranges for `text`.
 * Exact quoted phrases are matched with alphanumeric edge boundaries; unquoted tokens
 * are matched as case-insensitive substrings.
 * @param {any} text
 * @param {any} query
 * @returns {Array<[number, number]>}
 */
export function findSearchHighlightRanges(text, query) {
  const str = text !== null && text !== undefined ? String(text) : "";
  if (!str) return [];
  const parsed = compileSearchQuery(query);
  if (parsed.isEmpty) return [];

  const lower = str.toLowerCase();
  let lowerToOrigStart = null;
  let lowerToOrigEnd = null;
  if (lower.length !== str.length) {
    lowerToOrigStart = new Int32Array(lower.length);
    lowerToOrigEnd = new Int32Array(lower.length);
    let lPos = 0;
    for (let oIdx = 0; oIdx < str.length; ) {
      const cp = str.codePointAt(oIdx);
      const ch = String.fromCodePoint(cp);
      const oEnd = oIdx + ch.length;
      const chLower = ch.toLowerCase();
      for (let k = 0; k < chLower.length && lPos + k < lower.length; k++) {
        lowerToOrigStart[lPos + k] = oIdx;
        lowerToOrigEnd[lPos + k] = oEnd;
      }
      lPos += chLower.length;
      oIdx = oEnd;
    }
  }
  /** @type {Array<[number, number]>} */
  const rawRanges = [];
  const pushRange = (lStart, lEnd) => {
    if (lowerToOrigStart && lowerToOrigEnd) {
      rawRanges.push([lowerToOrigStart[lStart], lowerToOrigEnd[lEnd - 1]]);
    } else {
      rawRanges.push([lStart, lEnd]);
    }
  };

  for (let i = 0; i < parsed.phrases.length; i++) {
    const phrase = parsed.phrases[i];
    if (!phrase) continue;
    let pos = 0;
    while (pos <= lower.length - phrase.length) {
      const idx = findExactPhraseIndex(lower, phrase, pos);
      if (idx === -1) break;
      pushRange(idx, idx + phrase.length);
      pos = idx + phrase.length;
    }
  }

  for (let i = 0; i < parsed.tokens.length; i++) {
    const tok = parsed.tokens[i];
    if (!tok) continue;
    let pos = 0;
    while (pos <= lower.length - tok.length) {
      const idx = lower.indexOf(tok, pos);
      if (idx === -1) break;
      pushRange(idx, idx + tok.length);
      pos = idx + tok.length;
    }
  }

  if (rawRanges.length === 0) return [];
  rawRanges.sort((a, b) => (a[0] !== b[0] ? a[0] - b[0] : b[1] - a[1]));

  const merged = [rawRanges[0]];
  for (let i = 1; i < rawRanges.length; i++) {
    const curr = rawRanges[i];
    const prev = merged[merged.length - 1];
    if (curr[0] <= prev[1]) {
      if (curr[1] > prev[1]) prev[1] = curr[1];
    } else {
      merged.push(curr);
    }
  }
  return merged;
}
