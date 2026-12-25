/**
 * Pure deterministic helpers for Beyond the Blueprint (BtB) client-specific tasks.
 * Safe for both browser bundles, Node tests, and server services (zero server/Sheets imports).
 */

export const BTB_CLIENT_NAME = "Beyond the Blueprint";
export const DEFAULT_BTB_CONVERSATIONS_CELL = "Delivered!D81";

const SHORT_MONTHS = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"];
const FULL_MONTHS = [
  "January",
  "February",
  "March",
  "April",
  "May",
  "June",
  "July",
  "August",
  "September",
  "October",
  "November",
  "December",
];
const MONTH_INDEX_BY_PREFIX = new Map(SHORT_MONTHS.map((m, i) => [m.toLowerCase(), i]));

export const BTB_PARTNERS = [
  {
    key: "patrick",
    name: "Patrick",
    emailOrder: 0,
    dashNosEarningsRow: 20,
    dashNosWinFeeRow: 30,
    bdFeeCol: "L",
    bdPaidCol: "R",
    bdPaidHeader: "Patrick paid?",
    xeroContacts: ["FutureSmart Media Ltd"],
    defaultTaxType: "INPUT2",
  },
  {
    key: "gareth",
    name: "Gareth",
    emailOrder: 1,
    dashNosEarningsRow: 19,
    dashNosWinFeeRow: 29,
    bdFeeCol: "M",
    bdPaidCol: "S",
    bdPaidHeader: "Gareth paid?",
    xeroContacts: ["Tune In Limited"],
    defaultTaxType: "INPUT2",
  },
  {
    key: "charli",
    name: "Charli",
    emailOrder: 2,
    dashNosEarningsRow: 17,
    dashNosWinFeeRow: 27,
    bdFeeCol: "O",
    bdPaidCol: "U",
    bdPaidHeader: "Charli paid?",
    xeroContacts: ["Charli Kumar"],
    defaultTaxType: "REVERSECHARGES",
  },
  {
    key: "will",
    name: "Will",
    emailOrder: 3,
    dashNosEarningsRow: 18,
    dashNosWinFeeRow: 28,
    bdFeeCol: "N",
    bdPaidCol: "T",
    bdPaidHeader: "Will paid?",
    xeroContacts: ["Growth Perspective Ltd", "Growth Perspective"],
    defaultTaxType: "INPUT2",
  },
];

export const BTB_DASHNOS_PARTNERS = [
  BTB_PARTNERS.find((p) => p.key === "charli"),
  BTB_PARTNERS.find((p) => p.key === "will"),
  BTB_PARTNERS.find((p) => p.key === "gareth"),
  BTB_PARTNERS.find((p) => p.key === "patrick"),
];

export const BTB_PARTNER_MAP = new Map(BTB_PARTNERS.map((p) => [p.key, p]));

const CELL_REF_RE = /^([A-Z]{1,3})([1-9][0-9]{0,3})$/;

export function colLetterToIdx0(letters) {
  const clean = String(letters || "").trim().toUpperCase();
  if (!/^[A-Z]{1,3}$/.test(clean)) return -1;
  let num = 0;
  for (let i = 0; i < clean.length; i++) {
    num = num * 26 + (clean.charCodeAt(i) - 64);
  }
  return num - 1;
}

export function idx0ToColLetter(col0) {
  if (!Number.isInteger(col0) || col0 < 0) return "";
  let n = col0 + 1;
  let out = "";
  while (n > 0) {
    const rem = (n - 1) % 26;
    out = String.fromCharCode(65 + rem) + out;
    n = Math.floor((n - 1) / 26);
  }
  return out;
}

/**
 * Validates and parses a Google Sheet cell destination such as `Delivered!D81`
 * (or bare `D81`, defaulting the tab to `Delivered`).
 */
export function parseBtbConversationsCell(rawInput = DEFAULT_BTB_CONVERSATIONS_CELL) {
  const raw = String(rawInput ?? "").trim();
  if (!raw) {
    return parseBtbConversationsCell(DEFAULT_BTB_CONVERSATIONS_CELL);
  }
  if (/^[=+\-@]/.test(raw) || /[\r\n\0]/.test(raw)) {
    return { ok: false, error: "Invalid destination cell coordinate." };
  }

  let tabName = "Delivered";
  let cellPart = raw;
  const bangIdx = raw.lastIndexOf("!");
  if (bangIdx !== -1) {
    tabName = raw.slice(0, bangIdx).trim();
    cellPart = raw.slice(bangIdx + 1).trim();
    if (tabName.startsWith("'") && tabName.endsWith("'") && tabName.length >= 2) {
      tabName = tabName.slice(1, -1).replace(/''/g, "'").trim();
    }
  }

  if (!tabName || tabName.length > 100 || /[\r\n\0]/.test(tabName) || /^[=+\-@]/.test(tabName)) {
    return { ok: false, error: "Invalid sheet tab name." };
  }

  const cleanedCell = cellPart.toUpperCase().replace(/\$/g, "");
  const m = CELL_REF_RE.exec(cleanedCell);
  if (!m) {
    return { ok: false, error: "Enter a single cell reference such as Delivered!D81." };
  }

  const colLetter = m[1];
  const row1 = Number(m[2]);
  const col0 = colLetterToIdx0(colLetter);
  const row0 = row1 - 1;
  if (!Number.isInteger(row0) || row0 < 0 || row0 >= 1000 || !Number.isInteger(col0) || col0 < 0 || col0 >= 100) {
    return { ok: false, error: "Cell coordinate must be within rows 1–1000 and columns A–CV." };
  }

  const safeTabPrefix = /^[A-Za-z0-9_]+$/.test(tabName)
    ? tabName
    : `'${tabName.replace(/'/g, "''")}'`;

  return {
    ok: true,
    tabName,
    cellRef: `${colLetter}${row1}`,
    fullRef: `${tabName}!${colLetter}${row1}`,
    quotedRange: `${safeTabPrefix}!${colLetter}${row1}`,
    row0,
    col0,
    row1,
    colLetter,
  };
}

export function resolvePartnerKeyFromName(rawName) {
  const s = String(rawName || "").trim().toLowerCase();
  if (!s) return "other";
  if (s.includes("patrick") || s.includes("futuresmart")) return "patrick";
  if (s.includes("gareth") || s.includes("tune in")) return "gareth";
  if (s.includes("charli")) return "charli";
  if (s.includes("will") || s.includes("growth perspective")) return "will";
  return "other";
}

export function getLondonDateParts(nowDate = new Date()) {
  const parts = new Intl.DateTimeFormat("en-CA", {
    timeZone: "Europe/London",
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
  }).formatToParts(nowDate);
  const year = Number(parts.find((p) => p.type === "year")?.value || nowDate.getUTCFullYear());
  const month1 = Number(parts.find((p) => p.type === "month")?.value || nowDate.getUTCMonth() + 1);
  const day = Number(parts.find((p) => p.type === "day")?.value || nowDate.getUTCDate());
  return { year, month1, day };
}

export function getCurrentMonthYm(nowDate = new Date()) {
  const { year, month1 } = getLondonDateParts(nowDate);
  return `${year}-${String(month1).padStart(2, "0")}`;
}

export function getPreviousMonthYm(nowDate = new Date()) {
  const { year, month1 } = getLondonDateParts(nowDate);
  const dt = new Date(Date.UTC(year, month1 - 2, 1));
  return `${dt.getUTCFullYear()}-${String(dt.getUTCMonth() + 1).padStart(2, "0")}`;
}

export function shiftMonthYm(monthYm, deltaMonths) {
  const m = /^(\d{4})-(\d{2})$/.exec(String(monthYm || "").trim());
  if (!m) return "";
  const dt = new Date(Date.UTC(Number(m[1]), Number(m[2]) - 1 + Number(deltaMonths || 0), 1));
  return `${dt.getUTCFullYear()}-${String(dt.getUTCMonth() + 1).padStart(2, "0")}`;
}

export function getMonthStartYmd(monthYm) {
  const m = /^(\d{4})-(\d{2})$/.exec(String(monthYm || "").trim());
  if (!m) return "";
  return `${m[1]}-${m[2]}-01`;
}

export function getMonthEndYmd(monthYm) {
  const m = /^(\d{4})-(\d{2})$/.exec(String(monthYm || "").trim());
  if (!m) return "";
  const y = Number(m[1]);
  const mo = Number(m[2]);
  const lastDay = new Date(Date.UTC(y, mo, 0)).getUTCDate();
  return `${m[1]}-${m[2]}-${String(lastDay).padStart(2, "0")}`;
}

export function ymdToExcelSerial(ymd) {
  const m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(String(ymd || "").trim());
  if (!m) return null;
  const ms = Date.UTC(Number(m[1]), Number(m[2]) - 1, Number(m[3]));
  if (!Number.isFinite(ms)) return null;
  return Math.round(ms / 86400000) + 25569;
}

export function excelSerialToYmd(serial) {
  const n = Number(serial);
  if (!Number.isFinite(n) || n < 20000 || n > 100000) return "";
  const dt = new Date(Math.round((n - 25569) * 86400000));
  if (Number.isNaN(dt.getTime())) return "";
  return `${dt.getUTCFullYear()}-${String(dt.getUTCMonth() + 1).padStart(2, "0")}-${String(dt.getUTCDate()).padStart(2, "0")}`;
}

export function formatUkOrdinalDate(ymd) {
  const m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(String(ymd || "").trim());
  if (!m) return "";
  const year = Number(m[1]);
  const monthIdx = Number(m[2]) - 1;
  const day = Number(m[3]);
  if (monthIdx < 0 || monthIdx > 11 || day < 1 || day > 31) return "";
  const mod100 = day % 100;
  let suffix = "th";
  if (mod100 < 11 || mod100 > 13) {
    if (day % 10 === 1) suffix = "st";
    else if (day % 10 === 2) suffix = "nd";
    else if (day % 10 === 3) suffix = "rd";
  }
  return `${day}${suffix} ${FULL_MONTHS[monthIdx]} ${year}`;
}

export function formatNumberTabAsOfText(monthYm) {
  const endYmd = getMonthEndYmd(monthYm);
  const ord = formatUkOrdinalDate(endYmd);
  return ord ? `As of ${ord}` : "";
}

export function formatFullMonthYear(monthYm) {
  const m = /^(\d{4})-(\d{2})$/.exec(String(monthYm || "").trim());
  if (!m) return String(monthYm || "");
  const monthIdx = Number(m[2]) - 1;
  return monthIdx >= 0 && monthIdx <= 11 ? `${FULL_MONTHS[monthIdx]} ${m[1]}` : monthYm;
}

export function formatFullMonthName(monthYm) {
  const m = /^(\d{4})-(\d{2})$/.exec(String(monthYm || "").trim());
  if (!m) return String(monthYm || "");
  const monthIdx = Number(m[2]) - 1;
  return monthIdx >= 0 && monthIdx <= 11 ? FULL_MONTHS[monthIdx] : monthYm;
}

export function formatBdFeesMonthHeader(monthYm) {
  const m = /^(\d{4})-(\d{2})$/.exec(String(monthYm || "").trim());
  if (!m) return String(monthYm || "");
  const monthIdx = Number(m[2]) - 1;
  return monthIdx >= 0 && monthIdx <= 11 ? `${SHORT_MONTHS[monthIdx]}-${m[1].slice(-2)}` : monthYm;
}

export function formatBdFeesInvoiceDate(ymd) {
  const m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(String(ymd || "").trim());
  if (!m) return String(ymd || "");
  const monthIdx = Number(m[2]) - 1;
  return monthIdx >= 0 && monthIdx <= 11 ? `${m[3]} ${SHORT_MONTHS[monthIdx]} ${m[1]}` : ymd;
}

export function formatShortSlashDate(ymd) {
  const m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(String(ymd || "").trim());
  if (!m) return "";
  return `${Number(m[3])}/${Number(m[2])}/${m[1].slice(-2)}`;
}

export function parseMonthYmFromSheetHeader(cellVal) {
  if (cellVal === null || cellVal === undefined || cellVal === "") return "";
  if (typeof cellVal === "number" && Number.isFinite(cellVal) && cellVal > 20000 && cellVal < 100000) {
    const ymd = excelSerialToYmd(cellVal);
    return ymd ? ymd.slice(0, 7) : "";
  }
  const s = String(cellVal).trim();
  if (!s) return "";
  if (/^\d{5}$/.test(s)) {
    const ymd = excelSerialToYmd(Number(s));
    return ymd ? ymd.slice(0, 7) : "";
  }
  const m1 = /^([A-Za-z]{3,9})[\s\-']+([0-9]{2,4})$/.exec(s);
  if (m1) {
    const idx = MONTH_INDEX_BY_PREFIX.get(m1[1].toLowerCase().slice(0, 3));
    if (idx !== undefined) {
      let yr = Number(m1[2]);
      if (yr < 100) yr += 2000;
      return `${yr}-${String(idx + 1).padStart(2, "0")}`;
    }
  }
  const iso = /^(\d{4})-(\d{2})(?:-\d{2})?$/.exec(s);
  if (iso) return `${iso[1]}-${iso[2]}`;
  return "";
}

export function findDashNosMonthColumn(row14Values = [], targetMonthYm) {
  for (let c = 0; c < (row14Values || []).length; c++) {
    const ym = parseMonthYmFromSheetHeader(row14Values[c]);
    if (ym && ym === targetMonthYm) {
      return { col0: c, colLetter: idx0ToColLetter(c) };
    }
  }
  return null;
}

export function round2(n) {
  return Math.round((Number(n) || 0) * 100) / 100;
}

function formatNumToken(n) {
  const r = round2(n);
  return Number.isInteger(r) ? String(r) : String(r);
}

/**
 * Builds a clean scalar or `=a+b+c` sheet value from finite non-negative numbers.
 */
export function buildSafePositiveSumFormula(numbers = []) {
  const clean = (Array.isArray(numbers) ? numbers : [])
    .map((n) => Number(n))
    .filter((n) => Number.isFinite(n) && Math.abs(n) > 0.0001)
    .map((n) => round2(n));

  if (clean.length === 0) return 0;
  if (clean.length === 1) return clean[0];
  return `=${clean.map((n, idx) => (idx === 0 || n < 0 ? formatNumToken(n) : `+${formatNumToken(n)}`)).join("")}`;
}

/**
 * Builds `=-a-b-c` (for liability rows like Number!D173 where positive liabilities
 * are stored negated on the sheet). Negative input items (credits/refunds) become `+abs`.
 */
export function buildSafeNegatedSumFormula(numbers = []) {
  const clean = (Array.isArray(numbers) ? numbers : [])
    .map((n) => Number(n))
    .filter((n) => Number.isFinite(n) && Math.abs(n) > 0.0001)
    .map((n) => round2(n));

  if (clean.length === 0) return 0;
  if (clean.length === 1) return round2(-clean[0]);
  return `=${clean
    .map((n) => {
      const negated = round2(-n);
      return negated < 0 ? `-${formatNumToken(Math.abs(negated))}` : `+${formatNumToken(negated)}`;
    })
    .join("")}`;
}

export function formatGbpEmailAmount(amount) {
  const r = round2(amount);
  const abs = Math.abs(r);
  const hasPence = Math.round((abs % 1) * 100) !== 0;
  const formatted = abs.toLocaleString("en-GB", {
    minimumFractionDigits: hasPence ? 2 : 0,
    maximumFractionDigits: 2,
  });
  return `${r < 0 ? "-" : ""}£${formatted}`;
}

/**
 * Builds column J label and K:P formulas for a single `BD fees` row.
 */
export function buildBdFeesRowFormulas(sheetRowNum, { ratePct = 10, partnerKeys = [], customSplits = null } = {}) {
  const r = Number(sheetRowNum);
  const rateDec = Math.round((Number(ratePct) || 0) * 10000) / 1000000;
  const colKFormula = rateDec > 0 ? `=F${r}*${rateDec}` : 0;

  const uniqueKeys = [...new Set((partnerKeys || []).filter((k) => ["patrick", "gareth", "will", "charli", "other"].includes(k)))];
  const displayNames = uniqueKeys.map((k) => {
    if (k === "other") return "Other";
    return BTB_PARTNER_MAP.get(k)?.name || k;
  });
  const colJ =
    ratePct && Number(ratePct) !== 10 && displayNames.length > 0
      ? `${displayNames.join(" + ")} (${Number(ratePct)}%)`
      : displayNames.join(" + ");

  const partnerFormulas = { L: "", M: "", N: "", O: "", P: "" };
  const colByKey = { patrick: "L", gareth: "M", will: "N", charli: "O", other: "P" };

  if (rateDec > 0 && uniqueKeys.length > 0) {
    const hasCustom =
      customSplits &&
      typeof customSplits === "object" &&
      uniqueKeys.some((k) => Number.isFinite(Number(customSplits[k])) && Number(customSplits[k]) > 0);
    if (hasCustom) {
      for (const k of uniqueKeys) {
        const col = colByKey[k];
        const amt = round2(Number(customSplits[k]) || 0);
        if (col && amt > 0) partnerFormulas[col] = amt;
      }
    } else if (uniqueKeys.length === 1) {
      const col = colByKey[uniqueKeys[0]];
      if (col) partnerFormulas[col] = `=K${r}`;
    } else {
      for (const k of uniqueKeys) {
        const col = colByKey[k];
        if (col) partnerFormulas[col] = `=$K${r}/${uniqueKeys.length}`;
      }
    }
  }

  return { colJ, colKFormula, partnerFormulas };
}

export function computeBdFeesRowAllocations({ netFeeExclRecharged = 0, ratePct = 10, partnerKeys = [], customSplits = null } = {}) {
  const net = round2(netFeeExclRecharged);
  const rate = Number(ratePct) || 0;
  const totalWinFee = rate > 0 ? round2(net * (rate / 100)) : 0;
  const uniqueKeys = [...new Set((partnerKeys || []).filter((k) => ["patrick", "gareth", "will", "charli", "other"].includes(k)))];
  const byPartner = { patrick: 0, gareth: 0, will: 0, charli: 0, other: 0 };

  if (totalWinFee > 0 && uniqueKeys.length > 0) {
    const hasCustom =
      customSplits &&
      typeof customSplits === "object" &&
      uniqueKeys.some((k) => Number.isFinite(Number(customSplits[k])) && Number(customSplits[k]) > 0);
    if (hasCustom) {
      for (const k of uniqueKeys) {
        byPartner[k] = round2(Number(customSplits[k]) || 0);
      }
    } else {
      const share = round2(totalWinFee / uniqueKeys.length);
      for (const k of uniqueKeys) {
        byPartner[k] = share;
      }
    }
  }

  return { totalWinFee, byPartner };
}

export function buildWinFeesEmailText({
  monthYm = undefined,
  rows = [],
  deadlineText = "by COB on Thursday (10th)",
} = {}) {
  const monthName = formatFullMonthName(monthYm);
  const partnerOrder = ["patrick", "gareth", "charli", "will", "other"];
  const linesByPartner = new Map(partnerOrder.map((k) => [k, []]));

  for (const row of rows || []) {
    if (row?.included === false) continue;
    const alloc = computeBdFeesRowAllocations(row);
    const clientLabel = String(row.displayClientName || row.customerName || "").trim();
    const jobLabel = String(row.displayJobName || row.jobName || row.description || "").trim();
    const labelParts = [clientLabel, jobLabel].filter(Boolean);
    const fullLabel = labelParts.join(" - ");

    for (const pKey of partnerOrder) {
      const amt = round2(alloc.byPartner[pKey] || 0);
      if (amt > 0.005) {
        linesByPartner.get(pKey).push(`${formatGbpEmailAmount(amt)} - ${fullLabel}`);
      }
    }
  }

  const sections = [];
  for (const pKey of partnerOrder) {
    const lines = linesByPartner.get(pKey) || [];
    if (lines.length === 0) continue;
    const header = pKey === "other" ? "Other" : BTB_PARTNER_MAP.get(pKey)?.name || pKey;
    sections.push(`${header}\n${lines.join("\n")}`);
  }

  const deadlineSuffix = String(deadlineText || "").trim();
  const bodyBlocks = [
    "Hi all",
    `Here's the overview of win fees that are now invoiceable to BtB, based on the invoices that we sent to clients during ${monthName}:`,
    ...sections,
    `Please send me your invoices to cover these win fees${deadlineSuffix ? ` ${deadlineSuffix}` : ""}.`,
    "Let me know if you have any questions.",
    "Thanks,\nPaul",
  ];

  return bodyBlocks.join("\n\n");
}

export function buildPotentialInvoiceDefaultLine({
  customerName = "",
  jobName = "",
  amount = 0,
  jobRevenue = 0,
  priorInvoicedTotal = 0,
  totalSlotsForJob = 1,
  slotIndex = 0,
  draftInvoiceNumber = "",
} = {}) {
  const amt = round2(amount);
  const rev = round2(jobRevenue);
  const prior = round2(priorInvoicedTotal);
  const amtText = formatGbpEmailAmount(amt);

  let phaseText = `invoice for ${amtText}`;
  if (rev > 0) {
    const ratio = amt / rev;
    if (Math.abs(amt - rev) <= 1 || (totalSlotsForJob === 1 && ratio >= 0.98)) {
      phaseText = `full ${amtText} revenue`;
    } else if (Math.abs(ratio - 0.5) <= 0.03) {
      if (prior > 1 || slotIndex > 0) {
        phaseText = `final 50% invoice for ${amtText}`;
      } else {
        phaseText = `first 50% invoice for ${amtText}`;
      }
    } else if (prior > 1 && Math.abs(prior + amt - rev) <= 1) {
      phaseText = `final invoice for ${amtText}`;
    } else {
      phaseText = `invoice for ${amtText}`;
    }
  }

  const prefix = [String(customerName || "").trim(), String(jobName || "").trim()].filter(Boolean).join(" - ");
  const draftSuffix = draftInvoiceNumber
    ? ` (invoice ${String(draftInvoiceNumber).replace(/^INV-/i, "").trim()} still a draft in Xero)`
    : "";

  return `${prefix} - ${phaseText}${draftSuffix}`;
}

export function buildPotentialInvoicesEmailText({ items = [] } = {}) {
  const bullets = (items || [])
    .filter((it) => it && it.included !== false && String(it.lineText || "").trim())
    .map((it) => `- ${String(it.lineText).trim()}`);

  const listText = bullets.length > 0 ? bullets.join("\n") : "- (No candidate invoices selected)";
  return [
    "Hi both",
    "Here's the list of invoices we could potentially send at the end of the month:",
    listText,
    "Let me know your thoughts.",
    "Thanks,\nPaul",
  ].join("\n\n");
}
