export function formatCrmAlertDisplayTitle(displayClient, displayJob) {
  const c = String(displayClient ?? "").trim();
  const j = String(displayJob ?? "").trim();
  if (c && j) return `${c} - ${j}`;
  return c || j || "(Untitled job)";
}

export function computeInlineStringDiffSegments(aStr, bStr) {
  const a = typeof aStr === "string" ? aStr : String(aStr ?? "");
  const b = typeof bStr === "string" ? bStr : String(bStr ?? "");
  if (a === b) {
    return { prefix: a, aMid: "", bMid: "", suffix: "", hasDiff: false };
  }
  const minLen = Math.min(a.length, b.length);
  let prefixLen = 0;
  while (prefixLen < minLen && a.charCodeAt(prefixLen) === b.charCodeAt(prefixLen)) {
    prefixLen += 1;
  }
  if (prefixLen > 0) {
    const prevCode = a.charCodeAt(prefixLen - 1);
    if (prevCode >= 0xd800 && prevCode <= 0xdbff) {
      prefixLen -= 1;
    }
  }
  let suffixLen = 0;
  while (
    suffixLen < minLen - prefixLen &&
    a.charCodeAt(a.length - 1 - suffixLen) === b.charCodeAt(b.length - 1 - suffixLen)
  ) {
    suffixLen += 1;
  }
  if (suffixLen > 0) {
    const tailCode = a.charCodeAt(a.length - suffixLen);
    if (tailCode >= 0xdc00 && tailCode <= 0xdfff) {
      suffixLen -= 1;
    }
  }
  return {
    prefix: a.slice(0, prefixLen),
    aMid: a.slice(prefixLen, a.length - suffixLen),
    bMid: b.slice(prefixLen, b.length - suffixLen),
    suffix: suffixLen > 0 ? a.slice(a.length - suffixLen) : "",
    hasDiff: true,
  };
}

export function shouldSkipInlineDiff(text) {
  if (typeof text !== "string") return true;
  if (!text || text === "—" || text === "(blank)") return true;
  if (text.startsWith("Unmapped CRM value (")) return true;
  return false;
}
