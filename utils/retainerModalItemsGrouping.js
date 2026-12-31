/**
 * Pure helper utilities for grouping retainer invoices and direct expenses
 * by calendar month (`YYYY-MM`) and partitioning them into a compact
 * semi-collapsed 3-month window (`previous month`, `current month`, `next month`).
 *
 * Zero server-only imports and zero internal terminology (`AGENTS.md` Rule 13).
 */

const YM_RE = /^\d{4}-\d{2}$/;
const MONTH_SHORT = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"];
const MONTH_IDX_BY_SHORT = {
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
};

/**
 * Resolves the active calendar month (`YYYY-MM`) from `todayYmd` or London time.
 * @param {string} [todayYmd]
 * @returns {string}
 */
export function resolveCurrentModalYm(todayYmd = "") {
  const s = String(todayYmd || "").trim();
  if (s.length >= 7 && YM_RE.test(s.slice(0, 7))) return s.slice(0, 7);
  const now = new Date();
  try {
    const parts = new Intl.DateTimeFormat("en-GB", {
      timeZone: "Europe/London",
      year: "numeric",
      month: "2-digit",
    }).formatToParts(now);
    const y = parts.find((p) => p.type === "year")?.value;
    const m = parts.find((p) => p.type === "month")?.value;
    if (y && m) return `${y}-${m}`;
  } catch {
    // ignore Intl fallback
  }
  return `${now.getUTCFullYear()}-${String(now.getUTCMonth() + 1).padStart(2, "0")}`;
}

/**
 * Shifts a `YYYY-MM` key by `deltaMonths`.
 * @param {string} ym
 * @param {number} deltaMonths
 * @returns {string}
 */
export function shiftYm(ym, deltaMonths) {
  const m = /^(\d{4})-(\d{2})$/.exec(String(ym || "").trim());
  if (!m) return "";
  const total = Number(m[1]) * 12 + (Number(m[2]) - 1) + (Math.trunc(Number(deltaMonths)) || 0);
  const y = Math.floor(total / 12);
  const mo = ((total % 12) + 12) % 12;
  return `${y}-${String(mo + 1).padStart(2, "0")}`;
}

/**
 * Formats `"2026-12"` -> `"Dec 26"`, `""` -> `"Unscheduled"`.
 * @param {string} ym
 * @returns {string}
 */
export function formatSubtleMonthDividerLabel(ym) {
  const m = /^(\d{4})-(\d{2})$/.exec(String(ym || "").trim());
  if (!m) return "Unscheduled";
  const moIdx = Number(m[2]) - 1;
  return `${MONTH_SHORT[moIdx] || m[2]} ${m[1].slice(-2)}`;
}

function parseDateStrToYm_(raw, parseDateFn = null) {
  if (!raw) return "";
  const s = String(raw).trim();
  if (!s) return "";
  const isoM = /^(\d{4})-(\d{2})/.exec(s);
  if (isoM) return `${isoM[1]}-${isoM[2]}`;
  const namedM = /^\d{1,2}[-\s/]([A-Za-z]{3})[a-z]*[-\s/](\d{2,4})$/.exec(s);
  if (namedM) {
    const mo = MONTH_IDX_BY_SHORT[namedM[1].toLowerCase()];
    if (mo) {
      const yRaw = Number(namedM[2]);
      const y = yRaw < 100 ? 2000 + yRaw : yRaw;
      return `${y}-${String(mo).padStart(2, "0")}`;
    }
  }
  const ukM = /^\d{1,2}\/(\d{1,2})\/(\d{2,4})$/.exec(s);
  if (ukM) {
    const mo = Number(ukM[1]);
    if (mo >= 1 && mo <= 12) {
      const yRaw = Number(ukM[2]);
      const y = yRaw < 100 ? 2000 + yRaw : yRaw;
      return `${y}-${String(mo).padStart(2, "0")}`;
    }
  }
  if (typeof parseDateFn === "function") {
    try {
      const dt = parseDateFn(s);
      if (dt instanceof Date && !Number.isNaN(dt.getTime())) {
        return `${dt.getFullYear()}-${String(dt.getMonth() + 1).padStart(2, "0")}`;
      }
    } catch {
      // ignore unparseable date
    }
  }
  return "";
}

/**
 * Builds lookup maps (`periodYmById`, `periodYmByRowOffset`) from `editingJob`.
 * @param {any} editingJob
 */
export function buildRetainerItemMonthLookups(editingJob) {
  const periodYmById = new Map();
  const periodYmByRowOffset = new Map();
  const periods = editingJob?.retainerLifecycle?.compiled?.periods;
  if (Array.isArray(periods)) {
    for (const p of periods) {
      const ym = String(p?.periodYm || "").trim();
      if (!YM_RE.test(ym)) continue;
      if (p?.existingPeriodId) periodYmById.set(p.existingPeriodId, ym);
      if (Number.isInteger(p?.periodIndex) && p.periodIndex >= 0) {
        const off = p.periodIndex + 1;
        if (!periodYmByRowOffset.has(off)) periodYmByRowOffset.set(off, ym);
      }
    }
  }
  for (const ovMap of [editingJob?.periodRevenueOverrides, editingJob?.periodDirectCostOverrides]) {
    if (!ovMap || typeof ovMap !== "object") continue;
    for (const ov of Object.values(ovMap)) {
      if (!ov || typeof ov !== "object") continue;
      const ym = String(ov.ym || "").trim();
      if (!YM_RE.test(ym)) continue;
      if (ov.retainerPeriodId && !periodYmById.has(ov.retainerPeriodId)) {
        periodYmById.set(ov.retainerPeriodId, ym);
      }
      const ro = Number(ov.rowOffset);
      if (Number.isInteger(ro) && ro >= 1 && !periodYmByRowOffset.has(ro)) {
        periodYmByRowOffset.set(ro, ym);
      }
    }
  }
  return { periodYmById, periodYmByRowOffset };
}

/**
 * Resolves the authoritative `YYYY-MM` period key for a display invoice or expense card.
 * @param {any} displayItem
 * @param {{ isInvoice?: boolean, lookups?: { periodYmById?: Map<string, string>, periodYmByRowOffset?: Map<number, string> }, parseDateFn?: Function | null }} [opts]
 * @returns {string}
 */
export function resolveRetainerDisplayItemYm(
  displayItem,
  { isInvoice = true, lookups = null, parseDateFn = null } = {}
) {
  if (!displayItem || typeof displayItem !== "object") return "";
  const src = displayItem.isComposite
    ? (isInvoice
        ? (displayItem.receivedTranches?.[0] ?? displayItem.balanceTranche)
        : (displayItem.paidTranches?.[0] ?? displayItem.balanceTranche))
    : displayItem;
  if (!src) return "";

  const directYm = String(src.retainerPeriodYm || "").trim();
  if (YM_RE.test(directYm)) return directYm;

  const pId = String(src.retainerPeriodId || "").trim();
  if (pId && lookups?.periodYmById?.has(pId)) {
    return lookups.periodYmById.get(pId) || "";
  }

  const mk = String(src.monthKey || "").trim();
  if (YM_RE.test(mk)) return mk;

  const ro = Number(src.rowOffset);
  if (!pId && Number.isInteger(ro) && ro >= 1 && lookups?.periodYmByRowOffset?.has(ro)) {
    return lookups.periodYmByRowOffset.get(ro) || "";
  }

  return parseDateStrToYm_(isInvoice ? src.sendDate : src.recDate, parseDateFn);
}

function getItemOriginalIndices_(displayItem, isInvoice) {
  if (!displayItem) return [];
  if (displayItem.isComposite) {
    const arr = isInvoice ? displayItem.receivedTranches : displayItem.paidTranches;
    const out = [];
    for (const t of Array.isArray(arr) ? arr : []) {
      if (Number.isInteger(t?.originalIndex)) out.push(t.originalIndex);
    }
    if (Number.isInteger(displayItem.balanceTranche?.originalIndex)) {
      out.push(displayItem.balanceTranche.originalIndex);
    }
    return out;
  }
  return Number.isInteger(displayItem.originalIndex) ? [displayItem.originalIndex] : [];
}

/**
 * Partitions retainer invoice or direct cost display items into a compact
 * 3-month window (`[prevYm, currentYm, nextYm]`) unless `showAll` is true,
 * and groups visible items chronologically by calendar month.
 *
 * @param {any[]} displayItems
 * @param {{
 *   isInvoice?: boolean,
 *   todayYmd?: string,
 *   showAll?: boolean,
 *   lookups?: { periodYmById?: Map<string, string>, periodYmByRowOffset?: Map<number, string> } | null,
 *   parseDateFn?: Function | null,
 *   pinnedOriginalIndices?: Set<number> | null,
 * }} [opts]
 */
export function partitionRetainerDisplayItems(
  displayItems,
  {
    isInvoice = true,
    todayYmd = "",
    showAll = false,
    lookups = null,
    parseDateFn = null,
    pinnedOriginalIndices = null,
  } = {}
) {
  const list = Array.isArray(displayItems) ? displayItems : [];
  const currentYm = resolveCurrentModalYm(todayYmd);
  const prevYm = shiftYm(currentYm, -1);
  const nextYm = shiftYm(currentYm, 1);

  let earlierCount = 0;
  let laterCount = 0;
  const visibleEntries = [];

  for (let i = 0; i < list.length; i++) {
    const item = list[i];
    const monthYm = resolveRetainerDisplayItemYm(item, { isInvoice, lookups, parseDateFn });
    const isEarlier = Boolean(monthYm && monthYm < prevYm);
    const isLater = Boolean(monthYm && monthYm > nextYm);
    if (isEarlier) earlierCount += 1;
    if (isLater) laterCount += 1;

    const isPinned =
      pinnedOriginalIndices instanceof Set &&
      pinnedOriginalIndices.size > 0 &&
      getItemOriginalIndices_(item, isInvoice).some((origIdx) => pinnedOriginalIndices.has(origIdx));

    if (showAll || !monthYm || isPinned || (!isEarlier && !isLater)) {
      visibleEntries.push({ item, displayIdx: i, monthYm });
    }
  }

  const groupMap = new Map();
  for (const entry of visibleEntries) {
    const k = entry.monthYm || "__unscheduled__";
    if (!groupMap.has(k)) {
      groupMap.set(k, {
        key: k,
        monthYm: entry.monthYm,
        monthLabel: formatSubtleMonthDividerLabel(entry.monthYm),
        isCurrentMonth: Boolean(entry.monthYm && entry.monthYm === currentYm),
        items: [],
      });
    }
    groupMap.get(k).items.push(entry);
  }

  const monthGroups = [...groupMap.values()].sort((a, b) => {
    if (!a.monthYm && !b.monthYm) return 0;
    if (!a.monthYm) return 1;
    if (!b.monthYm) return -1;
    return a.monthYm.localeCompare(b.monthYm);
  });

  const hiddenCount = earlierCount + laterCount;
  const hiddenParts = [];
  if (earlierCount > 0) hiddenParts.push(`${earlierCount} earlier`);
  if (laterCount > 0) hiddenParts.push(`${laterCount} later`);

  return {
    currentYm,
    prevYm,
    nextYm,
    prevLabel: formatSubtleMonthDividerLabel(prevYm),
    nextLabel: formatSubtleMonthDividerLabel(nextYm),
    totalCount: list.length,
    earlierCount,
    laterCount,
    hiddenCount,
    hiddenSuffix: hiddenParts.length > 0 ? `(${hiddenParts.join(", ")})` : "",
    monthGroups,
  };
}
