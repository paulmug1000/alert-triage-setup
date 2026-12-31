/**
 * ============================================================================
 * RETAINER MATCHING, STALE-ROLL GRACE & ORIGINAL SCHEDULED DATE HELPERS
 * ============================================================================
 * Shared pure helpers extracted to keep legacy automator and write-engine
 * modules strictly below file-line ratchet limits.
 * Strictly server-only (`AGENTS.md` Rules 13, 15).
 * ============================================================================
 */

import { normalizePaymentDateYmd } from "../../utils/invoicePaymentDateEngine.js";
import { extractJobInvoiceOriginalSendDate } from "../invoiceTimingSchemaStatus.js";

if (typeof window !== "undefined") {
  throw new Error(
    "SECURITY VIOLATION: services/utils/retainerMatchingAndOriginalDateHelpers.js must never run in browser code."
  );
}

const cloneJson_ = (v) =>
  v && typeof v === "object" ? JSON.parse(JSON.stringify(v)) : v;

export function parseYmToMonthVal(ymStr) {
  const m = /^(\d{4})-(\d{2})(?:-\d{2})?$/.exec(String(ymStr || "").trim());
  if (!m) return null;
  const yr = parseInt(m[1], 10);
  const mo = parseInt(m[2], 10);
  if (!Number.isFinite(yr) || !Number.isFinite(mo) || mo < 1 || mo > 12) return null;
  return yr * 12 + (mo - 1);
}

export function resolveFirstUninvoicedChildYmVal({
  isFixedRetainer,
  firstUninvoicedChildIdx,
  headerMap,
  confirmedTab,
  firstUninvoicedChildDateRaw,
  effStart,
  firstUninvoicedChildOffset,
  intervalMonths,
}) {
  if (!isFixedRetainer || firstUninvoicedChildIdx === -1) return null;
  const s1DateIdx = headerMap["Inv 1 SEND date"];
  let ymVal = parseYmToMonthVal(confirmedTab?.getPeriodYm?.(firstUninvoicedChildIdx + 1));
  if (ymVal === null && s1DateIdx !== undefined) {
    ymVal = parseYmToMonthVal(
      confirmedTab?.getOriginalSendDate?.(firstUninvoicedChildIdx + 1, s1DateIdx + 1)
    );
  }
  if (ymVal === null && firstUninvoicedChildDateRaw !== null && firstUninvoicedChildDateRaw !== undefined && firstUninvoicedChildDateRaw !== "") {
    const fd = new Date(firstUninvoicedChildDateRaw);
    if (!Number.isNaN(fd.getTime())) ymVal = fd.getFullYear() * 12 + fd.getMonth();
  }
  if (ymVal === null && effStart instanceof Date && !Number.isNaN(effStart.getTime()) && firstUninvoicedChildOffset >= 0) {
    ymVal = effStart.getFullYear() * 12 + effStart.getMonth() + firstUninvoicedChildOffset * intervalMonths;
  }
  return ymVal;
}

export function shouldBlockRetainerPeriodLeapfrog({
  sourceDate,
  firstYmVal,
  confirmedTab,
  rowIdx,
  targetDateRaw,
  effectiveJobStart,
  childOffset,
  intervalMonths,
}) {
  const sourceYmVal = sourceDate.getFullYear() * 12 + sourceDate.getMonth();
  let candYmVal = parseYmToMonthVal(confirmedTab?.getPeriodYm?.(rowIdx + 1));
  if (candYmVal === null && targetDateRaw !== null && targetDateRaw !== undefined && targetDateRaw !== "") {
    const cd = new Date(targetDateRaw);
    if (!Number.isNaN(cd.getTime())) candYmVal = cd.getFullYear() * 12 + cd.getMonth();
  }
  if (candYmVal === null && effectiveJobStart instanceof Date && !Number.isNaN(effectiveJobStart.getTime()) && childOffset >= 0) {
    candYmVal = effectiveJobStart.getFullYear() * 12 + effectiveJobStart.getMonth() + childOffset * intervalMonths;
  }
  return Boolean(
    (firstYmVal !== null && sourceYmVal <= firstYmVal) ||
    (candYmVal !== null && sourceYmVal < candYmVal)
  );
}

export function buildConfirmedPeriodYmMaps(isFixedRetainer, periods) {
  const periodById = new Map();
  const periodYmByOff = new Map();
  if (isFixedRetainer && Array.isArray(periods)) {
    periods.forEach((p, pIdx) => {
      const ym = String(p?.period_ym || "").trim();
      if (p?.id) periodById.set(p.id, p);
      if (/^\d{4}-\d{2}$/.test(ym)) {
        const metaOff = Number(p?.metadata?.sourceRowOffset);
        if (Number.isInteger(metaOff) && metaOff >= 1) periodYmByOff.set(metaOff, ym);
        const idxOff = Number.isInteger(Number(p?.period_index)) ? Number(p.period_index) + 1 : pIdx + 1;
        if (!periodYmByOff.has(idxOff)) periodYmByOff.set(idxOff, ym);
      }
    });
  }
  return { periodById, periodYmByOff };
}

export function recordOriginalSendDateOnRoll(inv, sendDay) {
  const existingOrig = extractJobInvoiceOriginalSendDate(inv);
  const origYmd = existingOrig || normalizePaymentDateYmd(sendDay);
  if (origYmd) {
    inv.original_send_date = origYmd;
    if (!inv.field_notes || typeof inv.field_notes !== "object") inv.field_notes = {};
    inv.field_notes._sendTiming = { originalSendDate: origYmd };
  }
}

export function syncOriginalSendDateOnManualInvoiceSave({
  matchedPre,
  nextSendRaw,
  isPlaceholder,
  nextFieldNotes,
  dbPatch,
}) {
  if (!matchedPre) return;
  const prevYmd = normalizePaymentDateYmd(matchedPre.send_date);
  const nextYmd = normalizePaymentDateYmd(nextSendRaw);
  const changed = Boolean(nextYmd && prevYmd && nextYmd !== prevYmd);
  const cleared = !String(nextSendRaw ?? "").trim() || !nextYmd;
  if (!isPlaceholder || changed || cleared) {
    delete nextFieldNotes._sendTiming;
    if (matchedPre.original_send_date !== undefined) dbPatch.original_send_date = "";
  } else if (matchedPre.field_notes?._sendTiming && !nextFieldNotes._sendTiming) {
    nextFieldNotes._sendTiming = cloneJson_(matchedPre.field_notes._sendTiming);
  }
}

export function syncOriginalReceivedDateOnManualExpenseSave({
  matchedPre,
  nextRecRaw,
  isPlaceholder,
  fieldNotes,
}) {
  const dbPatch = {};
  if (!matchedPre) return { fieldNotes, dbPatch };
  const nextFn = fieldNotes && typeof fieldNotes === "object" ? { ...fieldNotes } : {};
  const prevYmd = normalizePaymentDateYmd(matchedPre.received_date);
  const nextYmd = normalizePaymentDateYmd(nextRecRaw);
  const changed = Boolean(nextYmd && prevYmd && nextYmd !== prevYmd);
  const cleared = !String(nextRecRaw ?? "").trim() || !nextYmd;
  if (!isPlaceholder || changed || cleared) {
    delete nextFn._receiveTiming;
    if (matchedPre.original_received_date !== undefined) dbPatch.original_received_date = "";
  } else if (matchedPre.field_notes?._receiveTiming && !nextFn._receiveTiming) {
    nextFn._receiveTiming = cloneJson_(matchedPre.field_notes._receiveTiming);
  }
  return { fieldNotes: nextFn, dbPatch };
}

export function clearOriginalSendDateOnSlot(inv) {
  if (!inv || typeof inv !== "object") return;
  inv.original_send_date = "";
  if (inv.field_notes && typeof inv.field_notes === "object" && inv.field_notes._sendTiming !== undefined) {
    delete inv.field_notes._sendTiming;
  }
}

export function buildConfirmedTabAdapter(rowMeta, getInvSendDateNoteText) {
  const getInv = (r1, c1) => {
    const m = rowMeta[r1 - 1];
    if (!m) return null;
    const slotIdx = c1 === 44 ? 0 : c1 === 51 ? 1 : c1 === 58 ? 2 : -1;
    return slotIdx < 0 ? null : m.invMap?.get(`${m.rowOffset}:${slotIdx}`) || null;
  };
  return {
    getNote: (r1, c1) => {
      const inv = getInv(r1, c1);
      return inv ? getInvSendDateNoteText(inv) : "";
    },
    getOriginalSendDate: (r1, c1) => {
      const inv = getInv(r1, c1);
      return inv ? extractJobInvoiceOriginalSendDate(inv) : "";
    },
    getPeriodYm: (r1) => rowMeta[r1 - 1]?.periodYm || "",
  };
}

export function checkStructuredOrNoteDateGrace(sourceDate, slotDateObj, noteText, toleranceMonths, originalDateYmd, noteRegex) {
  if (!(sourceDate instanceof Date) || Number.isNaN(sourceDate.getTime())) return false;
  if (!(slotDateObj instanceof Date) || Number.isNaN(slotDateObj.getTime())) return false;
  let earliestFromYm = parseYmToMonthVal(originalDateYmd);
  if (earliestFromYm === null && noteText && noteRegex) {
    noteRegex.lastIndex = 0;
    let match;
    while ((match = noteRegex.exec(String(noteText))) !== null) {
      const m = /^(\d{1,2})-([A-Za-z]{3})-(\d{2,4})$/.exec(String(match[1] || "").trim());
      if (!m) continue;
      const mons = ["jan", "feb", "mar", "apr", "may", "jun", "jul", "aug", "sep", "oct", "nov", "dec"];
      const mo = mons.indexOf(m[2].toLowerCase());
      if (mo < 0) continue;
      let yr = parseInt(m[3], 10);
      if (m[3].length === 2) yr += yr >= 70 ? 1900 : 2000;
      const ym = yr * 12 + mo;
      if (earliestFromYm === null || ym < earliestFromYm) earliestFromYm = ym;
    }
  }
  if (earliestFromYm === null) return false;
  const slotYm = slotDateObj.getFullYear() * 12 + slotDateObj.getMonth();
  const sourceYm = sourceDate.getFullYear() * 12 + sourceDate.getMonth();
  const tol = Number(toleranceMonths) || 0;
  return sourceYm >= Math.min(earliestFromYm, slotYm) - tol && sourceYm <= Math.max(earliestFromYm, slotYm) + tol;
}

export function clearInvoiceFieldFormulas_(inv, fieldKey, cellIdxKey) {
  if (!inv || typeof inv !== "object") return;
  if (inv.field_formulas && typeof inv.field_formulas === "object") {
    delete inv.field_formulas[fieldKey];
  }
  if (inv.custom_formulas && typeof inv.custom_formulas === "object") {
    delete inv.custom_formulas[cellIdxKey];
    delete inv.custom_formulas[`fg:${cellIdxKey}`];
    delete inv.custom_formulas[fieldKey];
  }
  if (inv.semantic_formulas && typeof inv.semantic_formulas === "object") {
    delete inv.semantic_formulas[fieldKey];
    if (inv.semantic_formulas._exact && typeof inv.semantic_formulas._exact === "object") {
      delete inv.semantic_formulas._exact[fieldKey];
    }
  }
}

export function clearInvoiceAmountFormulas_(inv) {
  clearInvoiceFieldFormulas_(inv, "amount", "0");
}

export function clearInvoiceSendDateFormulas_(inv) {
  clearInvoiceFieldFormulas_(inv, "send_date", "2");
}

export function clearInvoiceDaysToPayFormulas_(inv) {
  clearInvoiceFieldFormulas_(inv, "days_to_pay", "3");
}
