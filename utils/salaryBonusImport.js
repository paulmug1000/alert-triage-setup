/**
 * Shared pure-JS utilities for PMA One-off Employee Bonuses:
 *   - Managed `[One-off bonus]` cell-note composition & stripping
 *   - Fuzzy & alias employee name matching
 *   - Deterministic pasted-table & Excel/CSV parsing (picking `paid` over `hours`)
 *   - UK PAYE / NIC / Student Loan / Pension marginal cost preview
 *
 * Safe for both browser (`components/`) and server (`services/`) imports.
 */

export const ONE_OFF_BONUS_NOTE_MARKER = "[One-off bonus]";

const TITLE_STOPWORDS = new Set(["mr", "mrs", "ms", "miss", "mx", "dr", "prof"]);
const TOTAL_ROW_RE = /^(?:grand\s+|sub\s*)?totals?$/i;

function round2(n) {
  const r = Math.round((Number(n) || 0) * 100) / 100;
  return r === 0 ? 0 : r;
}

function fmtCurrency2(n, symbol = "£") {
  const val = round2(n);
  const sign = val < 0 ? "-" : "";
  return `${sign}${symbol || "£"}${Math.abs(val).toLocaleString("en-GB", {
    minimumFractionDigits: 2,
    maximumFractionDigits: 2,
  })}`;
}

/**
 * Strips any `[One-off bonus]` lines from a cell note while preserving unrelated user notes.
 */
export function stripManagedBonusNoteLines(noteStr) {
  const raw = String(noteStr ?? "");
  if (!raw.trim()) return "";
  const kept = raw
    .split(/\r?\n/)
    .filter((line) => !line.trim().startsWith(ONE_OFF_BONUS_NOTE_MARKER));
  return kept.join("\n").trim();
}

/**
 * Composes an updated cell note containing any user note plus a clean `[One-off bonus]` breakdown line.
 */
export function composeBonusCellNote(existingNote, { baseSalary = 0, bonusItems = [], currencySymbol = "£" } = {}) {
  const userNote = stripManagedBonusNoteLines(existingNote);
  const items = Array.isArray(bonusItems) ? bonusItems.filter((b) => Number(b?.amount) > 0) : [];
  if (items.length === 0) return userNote;

  const sym = currencySymbol || "£";
  const parts = items.map((b) => {
    const lbl = String(b?.label || "").trim();
    const note = String(b?.note || "").trim();
    const tag = lbl && note ? `${lbl} — ${note}` : lbl || note;
    return `${fmtCurrency2(b.amount, sym)}${tag ? ` (${tag})` : ""}`;
  });
  const managedLine = `${ONE_OFF_BONUS_NOTE_MARKER} Base ${fmtCurrency2(baseSalary, sym)} + ${parts.join(" + ")}`;
  return userNote ? `${userNote}\n${managedLine}` : managedLine;
}

/**
 * Normalizes a person name for matching (lowercased, accents stripped, punctuation collapsed).
 */
export function normalizePersonNameKey(str) {
  const raw = String(str ?? "")
    .normalize("NFD")
    .replace(/[\u0300-\u036f]/g, "")
    .toLowerCase()
    .replace(/['’`]/g, "")
    .replace(/[^a-z0-9\s]/g, " ")
    .replace(/\s+/g, " ")
    .trim();
  if (!raw) return "";
  const tokens = raw.split(" ").filter((t) => t && !TITLE_STOPWORDS.has(t));
  return tokens.join(" ");
}

function levenshteinDistance(a, b) {
  const s = String(a || "");
  const t = String(b || "");
  if (s === t) return 0;
  if (!s.length) return t.length;
  if (!t.length) return s.length;
  const prev = new Array(t.length + 1);
  const curr = new Array(t.length + 1);
  for (let j = 0; j <= t.length; j++) prev[j] = j;
  for (let i = 1; i <= s.length; i++) {
    curr[0] = i;
    for (let j = 1; j <= t.length; j++) {
      const cost = s[i - 1] === t[j - 1] ? 0 : 1;
      curr[j] = Math.min(prev[j] + 1, curr[j - 1] + 1, prev[j - 1] + cost);
    }
    for (let j = 0; j <= t.length; j++) prev[j] = curr[j];
  }
  return prev[t.length];
}

/**
 * Matches a raw person name (full name, nickname, first name, or slight typo) against active client employees.
 */
export function matchBonusNameToEmployees(rawName, employees = [], aliasMap = {}) {
  const normRaw = normalizePersonNameKey(rawName);
  if (!normRaw) {
    return {
      matchedEmployeeId: null,
      matchedEmployeeName: "",
      confidence: "none",
      status: "unmatched",
      matchReason: "empty",
      candidates: [],
    };
  }

  const cleanEmployees = (Array.isArray(employees) ? employees : [])
    .filter((e) => e && !e.isSystemCommissionRow && !e.raw_scalars?._isSystemCommissionRow)
    .map((e) => {
      const id = String(e.id || e.employeeUuid || "").trim();
      const name = String(e.employee_name ?? e.name ?? "").trim();
      const normFull = normalizePersonNameKey(name);
      const tokens = normFull ? normFull.split(" ") : [];
      return {
        id,
        name,
        normFull,
        tokens,
        firstToken: tokens[0] || "",
      };
    })
    .filter((e) => e.id && e.normFull);

  if (cleanEmployees.length === 0) {
    return {
      matchedEmployeeId: null,
      matchedEmployeeName: "",
      confidence: "none",
      status: "unmatched",
      matchReason: "no_employees",
      candidates: [],
    };
  }

  const byId = new Map(cleanEmployees.map((e) => [e.id, e]));

  // 1. Exact normalized full name
  const exactFull = cleanEmployees.filter((e) => e.normFull === normRaw);
  if (exactFull.length === 1) {
    return {
      matchedEmployeeId: exactFull[0].id,
      matchedEmployeeName: exactFull[0].name,
      confidence: "high",
      status: "matched",
      matchReason: "exact_name",
      candidates: [],
    };
  }

  // 2. Saved alias map (client-level learned nickname mapping)
  if (aliasMap && typeof aliasMap === "object" && Object.prototype.hasOwnProperty.call(aliasMap, normRaw)) {
    const aliasEmpId = String(aliasMap[normRaw] || "").trim();
    const hit = byId.get(aliasEmpId);
    if (hit) {
      return {
        matchedEmployeeId: hit.id,
        matchedEmployeeName: hit.name,
        confidence: "high",
        status: "matched",
        matchReason: "saved_alias",
        candidates: [],
      };
    }
  }

  const rawTokens = normRaw.split(" ").filter(Boolean);
  const rawFirst = rawTokens[0] || "";

  // 3. Multi-token match (all input tokens present in employee tokens)
  if (rawTokens.length >= 2) {
    const tokenHits = cleanEmployees.filter((e) => rawTokens.every((rt) => e.tokens.includes(rt)));
    if (tokenHits.length === 1) {
      return {
        matchedEmployeeId: tokenHits[0].id,
        matchedEmployeeName: tokenHits[0].name,
        confidence: "high",
        status: "matched",
        matchReason: "name_tokens",
        candidates: [],
      };
    }
    if (tokenHits.length > 1) {
      return {
        matchedEmployeeId: null,
        matchedEmployeeName: "",
        confidence: "low",
        status: "ambiguous",
        matchReason: "ambiguous_tokens",
        candidates: tokenHits.map((c) => ({ id: c.id, name: c.name })),
      };
    }
  }

  // 4. Unique exact first-name match
  const exactFirstHits = cleanEmployees.filter((e) => e.firstToken === rawFirst);
  if (exactFirstHits.length === 1) {
    return {
      matchedEmployeeId: exactFirstHits[0].id,
      matchedEmployeeName: exactFirstHits[0].name,
      confidence: "high",
      status: "matched",
      matchReason: "unique_first_name",
      candidates: [],
    };
  }
  if (exactFirstHits.length > 1) {
    return {
      matchedEmployeeId: null,
      matchedEmployeeName: "",
      confidence: "low",
      status: "ambiguous",
      matchReason: "ambiguous_first_name",
      candidates: exactFirstHits.map((c) => ({ id: c.id, name: c.name })),
    };
  }

  // 5. Unique Levenshtein <= 1 first-name typo match (e.g. Niambh <-> Niamh)
  if (rawFirst.length >= 4) {
    const typoHits = cleanEmployees.filter(
      (e) => e.firstToken.length >= 4 && levenshteinDistance(rawFirst, e.firstToken) <= 1
    );
    if (typoHits.length === 1) {
      return {
        matchedEmployeeId: typoHits[0].id,
        matchedEmployeeName: typoHits[0].name,
        confidence: "medium",
        status: "matched",
        matchReason: "fuzzy_name",
        candidates: [],
      };
    }
    if (typoHits.length > 1) {
      return {
        matchedEmployeeId: null,
        matchedEmployeeName: "",
        confidence: "low",
        status: "ambiguous",
        matchReason: "ambiguous_fuzzy_name",
        candidates: typoHits.map((c) => ({ id: c.id, name: c.name })),
      };
    }
  }

  // 6. Unique >= 3-char first-name prefix match (e.g. "Iz" -> no, "Izz" -> "Izzie")
  if (rawFirst.length >= 3) {
    const prefixHits = cleanEmployees.filter(
      (e) =>
        e.firstToken.length >= 3 &&
        (e.firstToken.startsWith(rawFirst) || rawFirst.startsWith(e.firstToken))
    );
    if (prefixHits.length === 1) {
      return {
        matchedEmployeeId: prefixHits[0].id,
        matchedEmployeeName: prefixHits[0].name,
        confidence: "medium",
        status: "matched",
        matchReason: "prefix_first_name",
        candidates: [],
      };
    }
    if (prefixHits.length > 1) {
      return {
        matchedEmployeeId: null,
        matchedEmployeeName: "",
        confidence: "low",
        status: "ambiguous",
        matchReason: "ambiguous_prefix_name",
        candidates: prefixHits.map((c) => ({ id: c.id, name: c.name })),
      };
    }
  }

  return {
    matchedEmployeeId: null,
    matchedEmployeeName: "",
    confidence: "none",
    status: "unmatched",
    matchReason: "no_match",
    candidates: [],
  };
}

/**
 * Parses a bonus numeric string (`171`, `£171.00`, `1,250.50`, `1.500,25`) or returns null if blank/non-numeric.
 * Rejects formula strings starting with `=`.
 */
export function parseBonusAmountNumber(raw, thousandsSeparator = ",") {
  if (raw === null || raw === undefined) return null;
  if (typeof raw === "number") {
    return Number.isFinite(raw) ? round2(raw) : null;
  }
  const str = String(raw).trim();
  if (!str || str === "-" || str === "—" || str === "£-" || str === "$-" || str === "€-") {
    return null;
  }
  if (str.startsWith("=")) return null;
  const isParenNeg = str.startsWith("(") && str.endsWith(")");
  let cleaned = str.replace(/[£$€\s()]/g, "").trim();
  if (!cleaned || cleaned === "-") return null;
  if (cleaned.startsWith("+")) cleaned = cleaned.slice(1);
  if (!cleaned || cleaned === "-") return null;
  if (cleaned.includes(".") && cleaned.includes(",")) {
    if (cleaned.lastIndexOf(",") > cleaned.lastIndexOf(".")) {
      cleaned = cleaned.replace(/\./g, "").replace(",", ".");
    } else {
      cleaned = cleaned.replace(/,/g, "");
    }
  } else if (cleaned.includes(",") && !cleaned.includes(".")) {
    const commaCount = (cleaned.match(/,/g) || []).length;
    if ((thousandsSeparator === "." && commaCount === 1) || (commaCount === 1 && /^-?\d+,\d{1,2}$/.test(cleaned))) {
      cleaned = cleaned.replace(",", ".");
    } else {
      cleaned = cleaned.replace(/,/g, "");
    }
  } else if (cleaned.includes(".") && thousandsSeparator === "." && /^-?\d{1,3}(?:\.\d{3})+$/.test(cleaned)) {
    cleaned = cleaned.replace(/\./g, "");
  }
  if (isParenNeg && !cleaned.startsWith("-")) cleaned = `-${cleaned}`;
  if (!/^-?\d+(?:\.\d+)?$/.test(cleaned)) return null;
  const num = Number(cleaned);
  return Number.isFinite(num) ? round2(num) : null;
}

function splitCsvLine(line, delimiter) {
  const cells = [];
  let cur = "";
  let inQuotes = false;
  for (let i = 0; i < line.length; i++) {
    const ch = line[i];
    if (ch === '"') {
      if (inQuotes && line[i + 1] === '"') {
        cur += '"';
        i++;
      } else {
        inQuotes = !inQuotes;
      }
      continue;
    }
    if (ch === delimiter && !inQuotes) {
      cells.push(cur.trim());
      cur = "";
      continue;
    }
    cur += ch;
  }
  cells.push(cur.trim());
  return cells;
}

function splitTextIntoRows(rawText) {
  const lines = String(rawText || "")
    .replace(/\r\n/g, "\n")
    .replace(/\r/g, "\n")
    .split("\n")
    .filter((l) => l.trim() !== "");
  if (lines.length === 0) return { isTabular: false, rows2D: [] };

  const countTab = lines.filter((l) => l.includes("\t")).length;
  const countPipe = lines.filter((l) => l.includes("|")).length;
  const countSemi = lines.filter((l) => l.includes(";")).length;
  const countComma = lines.filter((l) => l.includes(",")).length;

  let delimiter = null;
  if (countTab >= Math.max(1, Math.floor(lines.length * 0.5))) delimiter = "\t";
  else if (countPipe >= Math.max(2, Math.floor(lines.length * 0.6))) delimiter = "|";
  else if (countSemi >= Math.max(2, Math.floor(lines.length * 0.6))) delimiter = ";";
  else if (countComma >= Math.max(2, Math.floor(lines.length * 0.6))) delimiter = ",";

  if (delimiter) {
    const rows2D = lines.map((l) => {
      const cells = splitCsvLine(l, delimiter);
      if (delimiter === "|" && cells.length >= 2 && cells[0] === "" && cells[cells.length - 1] === "") {
        return cells.slice(1, -1);
      }
      return cells;
    });
    const maxCols = rows2D.reduce((m, r) => Math.max(m, r.length), 0);
    return { isTabular: maxCols >= 2 && rows2D.length >= 1, rows2D };
  }

  // Fallback: consistent 2+ space column separation (e.g. copied from plain-text tables)
  const multiSpaceRows = lines.map((l) => l.trim().split(/\s{2,}/).map((c) => c.trim()));
  const multiSpaceCount = multiSpaceRows.filter((r) => r.length >= 2).length;
  if (lines.length >= 2 && multiSpaceCount >= Math.ceil(lines.length * 0.7)) {
    return { isTabular: true, rows2D: multiSpaceRows };
  }

  return { isTabular: false, rows2D: [] };
}

function isCurrencyString(val) {
  return /[£$€]/.test(String(val ?? ""));
}

function scoreAmountHeader(headerText) {
  const h = String(headerText || "").toLowerCase().trim();
  let score = 0;
  if (/\b(paid|payout|bonus|bonuses|amount|gross|net|payment|commission)\b/.test(h)) score += 12;
  if (/\b(pay|total|value|fee|award)\b/.test(h)) score += 7;
  if (/[£$€]/.test(h)) score += 8;
  if (/\b(hours?|hrs?|days?|rate|hourly|qty|quantity|units?|count|id|ref|code)\b/.test(h)) score -= 12;
  if (/%|\b(pct|percent|percentage)\b/.test(h)) score -= 8;
  return score;
}

function scoreNameHeader(headerText) {
  const h = String(headerText || "").toLowerCase().trim();
  let score = 0;
  if (/\b(employee|staff|name|person|worker|member|team)\b/.test(h)) score += 12;
  if (/\b(first|full)\b/.test(h)) score += 4;
  return score;
}

function scoreNoteHeader(headerText) {
  const h = String(headerText || "").toLowerCase().trim();
  if (/\b(note|notes|comment|comments|reason|detail|details|description|desc|memo)\b/.test(h)) return 10;
  return 0;
}

const HEADER_KEYWORDS_RE = /\b(name|employee|staff|hours?|hrs?|paid|pay|bonus|bonuses|amount|gross|total|rate|note|notes|reason|description)\b/i;

/**
 * Extracts structured bonus rows + candidate numeric columns from a 2D table grid.
 */
export function parseBonusRows2D(rows2D = []) {
  const cleanRows = (Array.isArray(rows2D) ? rows2D : [])
    .map((r) => (Array.isArray(r) ? r.map((c) => String(c ?? "").trim()) : []))
    .filter((r) => r.some((c) => c !== ""));

  if (cleanRows.length === 0) {
    return {
      isTabular: false,
      headerDetected: false,
      columns: [],
      nameColIdx: 0,
      selectedAmountColIdx: -1,
      noteColIdx: -1,
      rawRows: [],
    };
  }

  const colCount = cleanRows.reduce((m, r) => Math.max(m, r.length), 0);
  if (colCount < 2) {
    return {
      isTabular: false,
      headerDetected: false,
      columns: [],
      nameColIdx: 0,
      selectedAmountColIdx: -1,
      noteColIdx: -1,
      rawRows: [],
    };
  }

  const firstRow = cleanRows[0];
  const secondRow = cleanRows[1] || [];
  const firstRowNonEmpty = firstRow.filter((c) => c !== "");
  const firstRowNums = firstRow.filter((c) => parseBonusAmountNumber(c) !== null).length;
  const secondRowNums = secondRow.filter((c) => parseBonusAmountNumber(c) !== null).length;
  const hasHeaderKeywords = firstRowNonEmpty.some((c) => HEADER_KEYWORDS_RE.test(c));
  const headerDetected =
    cleanRows.length >= 2 &&
    ((hasHeaderKeywords && firstRowNums === 0) || (firstRowNums === 0 && secondRowNums > 0));

  const dataRows = headerDetected ? cleanRows.slice(1) : cleanRows;
  const columns = Array.from({ length: colCount }, (_, idx) => {
    const rawHdr = headerDetected ? String(firstRow[idx] || "").trim() : "";
    const label = rawHdr || `Column ${idx + 1}`;
    let numCount = 0;
    let textCount = 0;
    let currencyCount = 0;
    for (const r of dataRows) {
      const cell = String(r[idx] ?? "").trim();
      if (!cell) continue;
      if (parseBonusAmountNumber(cell) !== null) {
        numCount += 1;
        if (isCurrencyString(cell)) currencyCount += 1;
      } else {
        textCount += 1;
      }
    }
    return {
      colIdx: idx,
      label,
      hasExplicitHeader: Boolean(rawHdr),
      isNumeric: numCount > 0 && numCount >= textCount,
      numCount,
      textCount,
      currencyCount,
    };
  });

  // Determine name column
  let nameColIdx = 0;
  let bestNameScore = -Infinity;
  for (const col of columns) {
    let score = col.textCount * 2 - col.numCount * 3;
    if (headerDetected) score += scoreNameHeader(col.label);
    if (col.colIdx === 0) score += 2;
    if (score > bestNameScore) {
      bestNameScore = score;
      nameColIdx = col.colIdx;
    }
  }

  // Determine amount column (prioritize paid/bonus/amount over hours/days/rate)
  const numericCols = columns.filter((c) => c.colIdx !== nameColIdx && c.numCount > 0);
  let selectedAmountColIdx = -1;
  let bestAmtScore = -Infinity;
  for (const col of numericCols) {
    let score = col.numCount + col.currencyCount * 4;
    if (headerDetected) score += scoreAmountHeader(col.label);
    // Slight tie-break toward rightmost numeric column (e.g. `hours | paid` -> `paid`)
    score += col.colIdx * 0.05;
    if (score > bestAmtScore) {
      bestAmtScore = score;
      selectedAmountColIdx = col.colIdx;
    }
  }

  if (selectedAmountColIdx === -1) {
    return {
      isTabular: false,
      headerDetected,
      columns,
      nameColIdx,
      selectedAmountColIdx: -1,
      noteColIdx: -1,
      rawRows: [],
    };
  }

  // Optional note column
  let noteColIdx = -1;
  if (headerDetected) {
    let bestNoteScore = 0;
    for (const col of columns) {
      if (col.colIdx === nameColIdx || col.colIdx === selectedAmountColIdx) continue;
      const sc = scoreNoteHeader(col.label);
      if (sc > bestNoteScore) {
        bestNoteScore = sc;
        noteColIdx = col.colIdx;
      }
    }
  }

  const secondaryCols = columns.filter(
    (c) =>
      c.colIdx !== nameColIdx &&
      c.colIdx !== selectedAmountColIdx &&
      c.colIdx !== noteColIdx &&
      c.hasExplicitHeader
  );

  const rawRows = [];
  for (let i = 0; i < dataRows.length; i++) {
    const r = dataRows[i];
    const cells = Array.from({ length: colCount }, (_, c) => String(r[c] ?? "").trim());
    const rawName = cells[nameColIdx] || "";
    if (!rawName || TOTAL_ROW_RE.test(rawName)) continue;

    const amount = parseBonusAmountNumber(cells[selectedAmountColIdx]);
    let note = noteColIdx >= 0 ? cells[noteColIdx] || "" : "";
    if (!note && secondaryCols.length > 0) {
      const ctxParts = [];
      for (const sc of secondaryCols) {
        const v = cells[sc.colIdx];
        if (v) ctxParts.push(`${v} ${sc.label}`);
      }
      if (ctxParts.length > 0) note = ctxParts.join(", ");
    }

    rawRows.push({
      rowIndex: i + (headerDetected ? 2 : 1),
      rawName,
      amount: amount === null ? 0 : amount,
      hasNumericAmount: amount !== null,
      note,
      cells,
    });
  }

  return {
    isTabular: rawRows.length > 0,
    headerDetected,
    columns,
    nameColIdx,
    selectedAmountColIdx,
    noteColIdx,
    rawRows,
  };
}

/**
 * Parses pasted spreadsheet / email / Slack text into structured bonus rows if tabular.
 */
export function parsePastedBonusTable(rawText) {
  const { isTabular, rows2D } = splitTextIntoRows(rawText);
  if (!isTabular) {
    return {
      isTabular: false,
      headerDetected: false,
      columns: [],
      nameColIdx: 0,
      selectedAmountColIdx: -1,
      noteColIdx: -1,
      rawRows: [],
    };
  }
  return parseBonusRows2D(rows2D);
}

/**
 * Parses an uploaded .xlsx / .xls / .csv ArrayBuffer using SheetJS cleanly.
 */
export async function parseBonusWorkbookBuffer(arrayBuffer, { sheetName = null } = {}) {
  const xlsxMod = await import("xlsx");
  const XLSX = xlsxMod?.default?.read ? xlsxMod.default : xlsxMod;
  const workbook = XLSX.read(new Uint8Array(arrayBuffer), {
    type: "array",
    cellFormula: false,
    cellHTML: false,
    sheetRows: 5000,
  });
  const sheetNames = Array.isArray(workbook.SheetNames) ? workbook.SheetNames : [];
  if (sheetNames.length === 0) {
    throw new Error("The file contains no readable data.");
  }
  const selectedSheet = sheetName && sheetNames.includes(sheetName) ? sheetName : sheetNames[0];
  const worksheet = workbook.Sheets[selectedSheet];
  const rows2D = XLSX.utils.sheet_to_json(worksheet, { header: 1, raw: true, defval: "" });
  const parsed = parseBonusRows2D(rows2D);
  return { sheetNames, selectedSheet, parsed };
}

function computeTaxesVerbatim(
  monthlySalary,
  { hasStudentLoan = false, hasPension = true, niCalculationMethod = "standard", niExempt = false } = {},
  tbl = null
) {
  const salary = Number.isFinite(Number(monthlySalary)) ? Number(monthlySalary) : 0;
  if (!tbl || salary <= 0) {
    return { salary, ee_nic: 0, er_nic: 0, student_loan: 0, ee_pension: 0, er_pension: 0, paye: 0 };
  }

  const isNiExempt = niCalculationMethod === "ni_exempt" || niExempt === true;
  let ee_nic = 0;
  if (!isNiExempt && salary >= tbl.eeNicPrimaryThreshold) {
    if (salary > tbl.eeNicUel) {
      ee_nic = tbl.eeNicMaxMain + (salary - tbl.eeNicUel) * tbl.eeNicRateAboveUel;
    } else {
      ee_nic = (salary - tbl.eeNicPrimaryThreshold) * tbl.eeNicRateMain;
    }
  }

  const er_nic =
    isNiExempt || salary < tbl.erNicSecondaryThreshold
      ? 0
      : (salary - tbl.erNicSecondaryThreshold) * tbl.erNicRateAboveSt;

  const student_loan =
    hasStudentLoan && salary > tbl.studentLoanThreshold ? (salary - tbl.studentLoanThreshold) * tbl.studentLoanRate : 0;

  let ee_pension = 0;
  let er_pension = 0;
  if (hasPension && salary >= tbl.pensionMinThreshold) {
    const band =
      salary > tbl.pensionMaxThreshold
        ? tbl.pensionMaxThreshold - tbl.pensionMinThreshold
        : salary - tbl.pensionMinThreshold;
    ee_pension = band * tbl.pensionEeRate;
    er_pension = band * tbl.pensionErRate;
  }

  let payeBand = 0;
  if (salary >= tbl.payePersonalAllowance) {
    if (salary < tbl.payeBasicLimit) {
      payeBand = (salary - tbl.payePersonalAllowance) * tbl.payeBasicRate;
    } else if (salary < tbl.payeHigherLimit) {
      payeBand = tbl.payeBasicTaxMax + (salary - tbl.payeBasicLimit) * tbl.payeHigherRate;
    } else {
      payeBand = tbl.payeBasicTaxMax + tbl.payeHigherTaxMax + (salary - tbl.payeHigherLimit) * tbl.payeAdditionalRate;
    }
  }

  let payeTaper = 0;
  if (salary >= tbl.payeTaperStart) {
    if (salary < tbl.payeTaperEnd) {
      payeTaper = (salary - tbl.payeTaperStart) * tbl.payeTaperRate * tbl.payeHigherRate;
    } else {
      payeTaper = tbl.payeTaperMaxReduction * tbl.payeHigherRate;
    }
  }

  return {
    salary,
    ee_nic,
    er_nic,
    student_loan,
    ee_pension,
    er_pension,
    paye: payeBand + payeTaper,
  };
}

/**
 * Computes marginal UK PAYE / NIC / Student Loan / Pension / Employer Cost delta
 * when adding a pensionable `newBonus` on top of `baseSalary + existingBonus`.
 */
export function computeBonusTaxImpactPreview({
  baseSalary = 0,
  existingBonus = 0,
  newBonus = 0,
  hasStudentLoan = false,
  hasPension = true,
  taxTable = null,
  niCalculationMethod = "standard",
  niExempt = false,
} = {}) {
  const beforeGross = round2(Math.max(0, Number(baseSalary) || 0) + Math.max(0, Number(existingBonus) || 0));
  const bonus = round2(Math.max(0, Number(newBonus) || 0));
  const afterGross = round2(beforeGross + bonus);

  const before = computeTaxesVerbatim(beforeGross, { hasStudentLoan, hasPension, niCalculationMethod, niExempt }, taxTable);
  const after = computeTaxesVerbatim(afterGross, { hasStudentLoan, hasPension, niCalculationMethod, niExempt }, taxTable);

  const deltaEeNic = round2(after.ee_nic - before.ee_nic);
  const deltaErNic = round2(after.er_nic - before.er_nic);
  const deltaStudentLoan = round2(after.student_loan - before.student_loan);
  const deltaEePension = round2(after.ee_pension - before.ee_pension);
  const deltaErPension = round2(after.er_pension - before.er_pension);
  const deltaPaye = round2(after.paye - before.paye);
  const deltaNetPay = round2(bonus - deltaEeNic - deltaStudentLoan - deltaEePension - deltaPaye);
  const deltaEmployerCost = round2(bonus + deltaErNic + deltaErPension);

  return {
    beforeGross,
    afterGross,
    before,
    after,
    deltaEeNic,
    deltaErNic,
    deltaStudentLoan,
    deltaEePension,
    deltaErPension,
    deltaPaye,
    deltaNetPay,
    deltaEmployerCost,
  };
}
