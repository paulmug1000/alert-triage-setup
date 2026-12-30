/**
 * ============================================================================
 * OUTGOING PER-FY VISIBILITY & RELEVANCE HELPERS
 * (`utils/outgoingFyVisibilityHelpers.js`)
 * ============================================================================
 * Pure JS, zero server-only imports — safe for browser components, API routes,
 * and Node services.
 * ============================================================================
 */

export const ISO_FY_YM_RE = /^\d{4}-\d{2}$/;
export const PROTOTYPE_KEYS = new Set(["__proto__", "constructor", "prototype"]);

export function sanitizeFyVisibilityMap(raw) {
  const out = {};
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return out;
  for (const [k, v] of Object.entries(raw)) {
    const key = String(k || "").trim();
    if (!ISO_FY_YM_RE.test(key) || PROTOTYPE_KEYS.has(key)) continue;
    const val = String(v || "").trim().toLowerCase();
    if (val === "pinned" || val === "hidden") {
      out[key] = val;
    }
  }
  return out;
}

export function extractOutgoingFyVisibility(item) {
  if (!item || typeof item !== "object") return {};
  const fromRaw = sanitizeFyVisibilityMap(item?.raw_scalars?._fyVisibility);
  const fromSnake = sanitizeFyVisibilityMap(item?.fy_visibility);
  const fromCamel = sanitizeFyVisibilityMap(item?.fyVisibility);
  return {
    ...fromRaw,
    ...fromSnake,
    ...fromCamel,
  };
}

export function applyFyVisibilityPatch(existingMap = {}, fyStartYms = [], visibility = "pinned") {
  const cleanVis = String(visibility || "").trim().toLowerCase() === "hidden" ? "hidden" : "pinned";
  const next = sanitizeFyVisibilityMap(existingMap);
  const list = Array.isArray(fyStartYms) ? fyStartYms : [fyStartYms];
  for (const rawYm of list) {
    const ym = String(rawYm || "").trim();
    if (!ISO_FY_YM_RE.test(ym) || PROTOTYPE_KEYS.has(ym)) continue;
    next[ym] = cleanVis;
  }
  return next;
}

export function isOutgoingPinnedInFy(item, fyStartYm = "", optimisticMap = null) {
  const ym = String(fyStartYm || "").trim();
  if (!ISO_FY_YM_RE.test(ym) || PROTOTYPE_KEYS.has(ym)) return false;
  if (optimisticMap && typeof optimisticMap === "object" && Object.prototype.hasOwnProperty.call(optimisticMap, ym)) {
    return String(optimisticMap[ym] || "").trim().toLowerCase() === "pinned";
  }
  const map = extractOutgoingFyVisibility(item);
  return map[ym] === "pinned";
}

export function normalizeOutgoingMatchName(name) {
  return String(name || "")
    .trim()
    .toLowerCase()
    .replace(/\s+/g, " ");
}

export function normalizeTxnCatKey(s) {
  return String(s || "")
    .replace(/^\d+\s*[-–]\s*/, "")
    .trim()
    .toLowerCase();
}

export function parseOutgoingCellAmount(val, thousandsSeparator = ",") {
  if (val === null || val === undefined || val === "") {
    return { num: 0, isFormula: false };
  }
  if (typeof val === "number") {
    return { num: Number.isFinite(val) ? val : 0, isFormula: false };
  }
  const s = String(val).trim();
  if (!s || s === "-" || s === "—" || s === "£-" || s === "$-" || s === "€-") {
    return { num: 0, isFormula: false };
  }
  if (s.startsWith("=")) {
    return { num: 0, isFormula: true };
  }
  const isNeg = (s.startsWith("(") && s.endsWith(")")) || s.startsWith("-");
  let body = s.replace(/[£$€\s()]/g, "");
  if (thousandsSeparator === ".") {
    if (/^-?\d{1,3}(?:\.\d{3})+(?:,\d+)?$/.test(body) || /^-?\d+,\d+$/.test(body)) {
      body = body.replace(/\./g, "").replace(",", ".");
    } else {
      body = body.replace(/,/g, "");
    }
  } else {
    body = body.replace(/,/g, "");
  }
  const parsed = Number(body);
  if (!Number.isFinite(parsed)) {
    return { num: 0, isFormula: false };
  }
  return {
    num: isNeg ? -Math.abs(parsed) : parsed,
    isFormula: false,
  };
}

/**
 * Evaluates whether a PMA Expenses item should be shown for the given FY config.
 * Hard financial rule: non-zero amount, formula, note, or reconciled txn match is ALWAYS visible.
 */
export function evaluatePmaExpenseFyRelevance(
  exp,
  fyConfig,
  { txnCategorySetForFy = null, optimisticVis = null, thousandsSeparator = "," } = {}
) {
  const fyId = fyConfig?.id || "";
  const fyStartYm = String(fyConfig?.fyStartYm || fyConfig?.monthCols?.[0]?.isoMonth || "").trim();
  const fyEntry = fyId ? exp?.fyData?.[fyId] : null;
  const months = Array.isArray(fyEntry?.months) ? fyEntry.months : [];

  let hasActivity = false;
  for (const m of months) {
    if (!m) continue;
    if (String(m.note || "").trim() !== "") {
      hasActivity = true;
      break;
    }
    const { num, isFormula } = parseOutgoingCellAmount(m.value, thousandsSeparator);
    if (isFormula || Math.abs(num) >= 0.005) {
      hasActivity = true;
      break;
    }
  }

  if (!hasActivity && fyEntry?.total !== undefined && fyEntry?.total !== null) {
    const { num: totNum, isFormula: totFormula } = parseOutgoingCellAmount(fyEntry.total, thousandsSeparator);
    if (totFormula || Math.abs(totNum) >= 0.005) {
      hasActivity = true;
    }
  }

  if (!hasActivity && !exp?.isSystemRow && txnCategorySetForFy instanceof Set && txnCategorySetForFy.size > 0) {
    const normCat = normalizeTxnCatKey(exp?.category || exp?.name || "");
    if (normCat && txnCategorySetForFy.has(normCat)) {
      hasActivity = true;
    }
  }

  const isPinned = Boolean(fyStartYm && isOutgoingPinnedInFy(exp, fyStartYm, optimisticVis));
  const isRelevant = hasActivity || isPinned;

  return {
    fyStartYm,
    hasActivity,
    isPinned,
    isRelevant,
    canHide: !hasActivity && isPinned && !exp?.isSystemRow,
    canPin: !hasActivity && !isPinned && !exp?.isSystemRow,
  };
}

/**
 * Partitions PMA Outgoings `months` into 12-month FY bands and identifies which bands
 * overlap the currently visible 7-month sliding window.
 */
export function resolvePmaOutgoingsOverlappedFys(allMonths = [], visibleMonths = [], now = new Date()) {
  const list = Array.isArray(allMonths) ? allMonths : [];
  const visibleSet = new Set(
    (Array.isArray(visibleMonths) ? visibleMonths : [])
      .map((m) => m?.colLetter || m?.isoMonth)
      .filter(Boolean)
  );

  const bands = [];
  for (let idx = 0; idx < list.length; idx += 12) {
    const bandMonths = list.slice(idx, idx + 12);
    if (bandMonths.length === 0) continue;
    const fyStartYm = String(bandMonths[0]?.isoMonth || "").trim();
    const colLetters = bandMonths.map((m) => m?.colLetter).filter(Boolean);
    const isoMonths = bandMonths.map((m) => m?.isoMonth).filter(Boolean);
    bands.push({
      fyIdx: Math.floor(idx / 12),
      fyStartYm,
      months: bandMonths,
      colLetters,
      isoMonths,
    });
  }

  const overlappedBands = bands.filter((b) =>
    b.months.some((m) => visibleSet.has(m?.colLetter) || (m?.isoMonth && visibleSet.has(m.isoMonth)))
  );
  const activeBands = overlappedBands.length > 0 ? overlappedBands : bands.slice(0, 1);

  const curCalYm = `${now.getFullYear()}-${String(now.getMonth() + 1).padStart(2, "0")}`;
  const currentBand =
    activeBands.find((b) => b.isoMonths.includes(curCalYm)) ||
    activeBands[0] ||
    bands[0] ||
    null;

  return {
    allBands: bands,
    overlappedBands: activeBands,
    primaryFyStartYm: currentBand?.fyStartYm || "",
    overlappedFyStartYms: activeBands.map((b) => b.fyStartYm).filter(Boolean),
  };
}

/**
 * Evaluates whether a PMA Contractors row is relevant across any FY overlapped by
 * the visible 7-month sliding window.
 */
export function evaluatePmaContractorWindowRelevance(
  contractor,
  overlappedBands = [],
  { optimisticVis = null, pendingCellKeys = null } = {}
) {
  const bands = Array.isArray(overlappedBands) ? overlappedBands : [];
  const overlappedFyStartYms = bands.map((b) => b?.fyStartYm).filter((ym) => ISO_FY_YM_RE.test(String(ym || "")));

  let hasActivity = false;
  for (const band of bands) {
    for (const m of band?.months || []) {
      const colLetter = m?.colLetter || m?.monthKey || m?.isoMonth || m?.ym;
      if (!colLetter) continue;
      if (
        pendingCellKeys instanceof Set &&
        (pendingCellKeys.has(`${contractor?.sheetRow}_${colLetter}`) ||
          (contractor?.outgoingItemUuid && pendingCellKeys.has(`${contractor.outgoingItemUuid}_${colLetter}`)))
      ) {
        hasActivity = true;
        break;
      }
      const cell = contractor?.cells?.[colLetter] ?? (m?.isoMonth ? contractor?.cells?.[m.isoMonth] : undefined);
      if (!cell) continue;
      if (Array.isArray(cell.blocks) && cell.blocks.length > 0) {
        hasActivity = true;
        break;
      }
      if (String(cell.topNote || cell.note || "").trim() !== "") {
        hasActivity = true;
        break;
      }
      if (typeof cell.numericValue === "number" && Number.isFinite(cell.numericValue) && Math.abs(cell.numericValue) >= 0.005) {
        hasActivity = true;
        break;
      }
      const { num, isFormula } = parseOutgoingCellAmount(cell.value);
      if (isFormula || Math.abs(num) >= 0.005) {
        hasActivity = true;
        break;
      }
    }
    if (hasActivity) break;
  }

  let isPinned = false;
  for (const fyStartYm of overlappedFyStartYms) {
    if (isOutgoingPinnedInFy(contractor, fyStartYm, optimisticVis)) {
      isPinned = true;
      break;
    }
  }

  const isRelevant = hasActivity || isPinned;
  return {
    hasActivity,
    isPinned,
    isRelevant,
    overlappedFyStartYms,
    canHide: !hasActivity && isPinned,
    canPin: !hasActivity && !isPinned,
  };
}

/**
 * Matches a dormant/unused contractor against currently selected inbox expenses so
 * operators never create duplicate vendors during bill triage.
 */
export function doesContractorMatchInboxBills(contractor, activeInboxBills = []) {
  if (!contractor || !Array.isArray(activeInboxBills) || activeInboxBills.length === 0) return false;
  const contrNorm = normalizeOutgoingMatchName(contractor?.name);
  if (!contrNorm) return false;
  const contrTokens = contrNorm
    .replace(/[()[\]]/g, " ")
    .split(/\s+/)
    .filter((w) => w.length > 3);

  for (const exp of activeInboxBills) {
    if (!exp || typeof exp !== "object") continue;
    const rawHaystack = [exp.vendor, exp.contactName, exp.description, exp.accountName]
      .filter(Boolean)
      .join(" ")
      .toLowerCase();
    if (!rawHaystack) continue;
    if (rawHaystack.includes(contrNorm)) return true;
    const contactClean = normalizeOutgoingMatchName(String(exp.vendor || exp.contactName || "").split(/[(\[]/)[0]);
    if (contactClean && (contrNorm.includes(contactClean) || contactClean.includes(contrNorm))) {
      return true;
    }
    if (contrTokens.some((tok) => rawHaystack.includes(tok))) {
      return true;
    }
  }
  return false;
}

/**
 * Evaluates whether a Portal Contractors or Portal Expenses item is relevant for `selectedYear`.
 */
export function evaluatePortalOutgoingFyRelevance(
  item,
  {
    category = "expenses",
    selectedYear = 1,
    fyStartYm = "",
    allocations = null,
    rawAllocations = null,
    totalVal = null,
    monthlyBlocksForYear = null,
    hasNoteActivity = false,
    txnCategorySetForYear = null,
    optimisticVis = null,
    thousandsSeparator = ",",
  } = {}
) {
  const cleanFyStartYm = String(fyStartYm || "").trim();
  const allocList = Array.isArray(allocations)
    ? allocations
    : Array.isArray(item?.allocations?.[selectedYear])
      ? item.allocations[selectedYear]
      : Array.isArray(item?.monthlyAllocations)
        ? item.monthlyAllocations
        : [];
  const rawList = Array.isArray(rawAllocations)
    ? rawAllocations
    : Array.isArray(item?.rawAllocations?.[selectedYear])
      ? item.rawAllocations[selectedYear]
      : null;

  let hasActivity = Boolean(hasNoteActivity);

  if (!hasActivity) {
    for (let i = 0; i < allocList.length; i++) {
      const { num, isFormula } = parseOutgoingCellAmount(allocList[i], thousandsSeparator);
      if (isFormula || Math.abs(num) >= 0.005) {
        hasActivity = true;
        break;
      }
      if (rawList && typeof rawList[i] === "number" && Math.abs(rawList[i]) >= 0.005) {
        hasActivity = true;
        break;
      }
    }
  }

  if (!hasActivity) {
    const resolvedTotal = totalVal !== null && totalVal !== undefined ? totalVal : item?.totals?.[selectedYear];
    const { num: totNum, isFormula: totFormula } = parseOutgoingCellAmount(resolvedTotal, thousandsSeparator);
    if (totFormula || Math.abs(totNum) >= 0.005) {
      hasActivity = true;
    }
  }

  if (!hasActivity && category === "contractors") {
    const blocksSource =
      monthlyBlocksForYear ||
      item?.monthlyBlocks?.[selectedYear] ||
      [];
    if (Array.isArray(blocksSource)) {
      if (blocksSource.some((arr) => Array.isArray(arr) && arr.length > 0)) {
        hasActivity = true;
      }
    } else if (blocksSource && typeof blocksSource === "object") {
      if (Object.values(blocksSource).some((arr) => Array.isArray(arr) && arr.length > 0)) {
        hasActivity = true;
      }
    }
  }

  if (!hasActivity && category === "expenses" && txnCategorySetForYear instanceof Set && txnCategorySetForYear.size > 0) {
    const normName = normalizeTxnCatKey(item?.name || item?.category || "");
    if (normName && txnCategorySetForYear.has(normName)) {
      hasActivity = true;
    }
  }

  const isPinned = Boolean(cleanFyStartYm && isOutgoingPinnedInFy(item, cleanFyStartYm, optimisticVis));
  const isRelevant = hasActivity || isPinned;

  return {
    fyStartYm: cleanFyStartYm,
    hasActivity,
    isPinned,
    isRelevant,
    canHide: !hasActivity && isPinned && !item?.isSystemRow,
    canPin: !hasActivity && !isPinned && !item?.isSystemRow,
  };
}

/**
 * Matches auto-managed Commission phasing outgoing expense categories
 * (`Commission phasing` and `Commission phasing (Non-delivery)`).
 * Client- and server-safe so both UI grids and backend engines stay aligned.
 */
export function isCommissionPhasingExpenseLabel(name) {
  const s = String(name || "").trim();
  if (!s) return false;
  return /^commission phasing(?:\s*\(non-delivery\))?$/i.test(s);
}

/**
 * Returns true if an outgoing/expense row is an auto-managed Commission phasing system row.
 */
export function isCommissionPhasingOutgoingRow(row) {
  if (!row || typeof row !== "object") return false;
  const rs = row.raw_scalars && typeof row.raw_scalars === "object" ? row.raw_scalars : {};
  if (row._isCommissionPhasingRow || rs._isCommissionPhasingRow || rs._commissionPhasingBucket) {
    return true;
  }
  return isCommissionPhasingExpenseLabel(row.category ?? row.name ?? "");
}

/**
 * Matches auto-managed Employee commissions outgoing expense categories
 * (`Employee commissions` and `Employee commissions (non-delivery)`).
 * Client- and server-safe so both UI grids and backend engines stay aligned.
 */
export function isEmployeeCommissionExpenseLabel(name) {
  const s = String(name || "").trim();
  if (!s) return false;
  return /^employee commissions(?:\s*\((?:non-delivery|delivery)\))?$/i.test(s);
}

/**
 * Returns true if an outgoing/expense row is an auto-managed Employee commissions system row.
 */
export function isEmployeeCommissionOutgoingRow(row) {
  if (!row || typeof row !== "object") return false;
  const rs = row.raw_scalars && typeof row.raw_scalars === "object" ? row.raw_scalars : {};
  if (row._isEmployeeCommissionExpenseRow || rs._isEmployeeCommissionExpenseRow || rs._employeeCommissionBucket) {
    return true;
  }
  return isEmployeeCommissionExpenseLabel(row.category ?? row.name ?? "");
}

/**
 * Matches any auto-managed commission outgoing expense category
 * (`Commission phasing*` or `Employee commissions*`).
 */
export function isSystemManagedCommissionExpenseLabel(name) {
  return isCommissionPhasingExpenseLabel(name) || isEmployeeCommissionExpenseLabel(name);
}

/**
 * Returns true if an outgoing/expense row is any auto-managed commission system row
 * (`Commission phasing*` or `Employee commissions*`).
 */
export function isSystemManagedCommissionOutgoingRow(row) {
  return isCommissionPhasingOutgoingRow(row) || isEmployeeCommissionOutgoingRow(row);
}
