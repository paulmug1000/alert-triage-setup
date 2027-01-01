/**
 * Pure client-safe helpers for CRM field mapping & live preview alignment.
 */

const MONTH_NAMES = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"];

/**
 * Builds a case-insensitive first-match Map from positional CRM header array to column index.
 * Preserves blank header positions so downstream column indices stay aligned with rawCrmRows.
 */
export function buildCrmHeaderIndexMap(headers = []) {
  const map = new Map();
  const list = Array.isArray(headers) ? headers : [];
  list.forEach((h, idx) => {
    const key = String(h ?? "").trim().toLowerCase();
    if (key && !map.has(key)) {
      map.set(key, idx);
    }
  });
  return map;
}

/**
 * Finds the first positional column index matching fieldName (case-insensitive), or -1 if absent.
 */
export function findCrmHeaderIndex(headers = [], fieldName = "") {
  if (!fieldName || !Array.isArray(headers)) return -1;
  const target = String(fieldName).trim().toLowerCase();
  if (!target) return -1;
  for (let idx = 0; idx < headers.length; idx++) {
    if (String(headers[idx] ?? "").trim().toLowerCase() === target) {
      return idx;
    }
  }
  return -1;
}

/**
 * Resolves the positional CRM header list (preserving blank header slots) from settings.crm.
 */
export function resolvePositionalCrmHeaders(crmObj) {
  if (Array.isArray(crmObj?.rawCrmHeaders) && crmObj.rawCrmHeaders.length > 0) {
    return crmObj.rawCrmHeaders;
  }
  return Array.isArray(crmObj?.availableCrmHeaders) ? crmObj.availableCrmHeaders : [];
}

/**
 * Parses Excel serial numbers, timestamps, or common date strings into a JS Date.
 */
export function parseDateToJsDate(val) {
  if (val === undefined || val === null) return null;
  const str = String(val).trim();
  if (!str) return null;

  // 1. Check for numeric Excel serial number (30000 to 60000) or epoch ms/seconds
  const num = parseFloat(str);
  if (!isNaN(num) && /^\d+(\.\d+)?$/.test(str)) {
    if (num > 30000 && num < 60000) {
      return new Date(Math.round((num - 25569) * 86400 * 1000));
    }
    if (num > 1000000000000 && num < 2500000000000) {
      return new Date(num);
    }
    if (num > 1000000000 && num < 2500000000) {
      return new Date(num * 1000);
    }
  }

  // 2. Separate date part from time part if present (e.g. "15/04/2026 15:33", "2026-04-15 15:33:00", "2026-04-15T15:33:00.000Z")
  let datePart = str;
  if (str.includes("T")) {
    datePart = str.split("T")[0];
  } else if (str.includes(" ")) {
    datePart = str.split(" ")[0];
  }

  // 3. Try DD/MM/YYYY or DD-MM-YYYY or YYYY-MM-DD
  const parts = datePart.split(/[\/\-\.]/);
  if (parts.length === 3) {
    const p0 = parseInt(parts[0], 10);
    const p1 = parseInt(parts[1], 10);
    const p2Str = parts[2];
    const p0Str = parts[0];

    if (p0Str.length === 4) {
      const year = p0;
      const month = p1 - 1;
      const day = parseInt(p2Str, 10);
      if (month >= 0 && month <= 11 && day >= 1 && day <= 31) {
        const testDate = new Date(Date.UTC(year, month, day));
        if (!isNaN(testDate.getTime()) && testDate.getUTCFullYear() === year && testDate.getUTCMonth() === month && testDate.getUTCDate() === day) return testDate;
      }
    } else {
      const day = p0;
      const month = p1 - 1;
      const year = parseInt(p2Str.length === 2 ? "20" + p2Str : p2Str, 10);
      if (month >= 0 && month <= 11 && day >= 1 && day <= 31) {
        const testDate = new Date(Date.UTC(year, month, day));
        if (!isNaN(testDate.getTime()) && testDate.getUTCFullYear() === year && testDate.getUTCMonth() === month && testDate.getUTCDate() === day) return testDate;
      }
    }
  }

  // 4. Try month name format: e.g. 15-Apr-2026, 15-Apr-26, 15 Apr 2026
  const monthNameMatch = str.match(/^(\d{1,2})[-\s/]([A-Za-z]{3,})[-\s/](\d{2,4})/);
  if (monthNameMatch) {
    const day = parseInt(monthNameMatch[1], 10);
    const mStr = monthNameMatch[2].slice(0, 3).toLowerCase();
    const months = ["jan", "feb", "mar", "apr", "may", "jun", "jul", "aug", "sep", "oct", "nov", "dec"];
    const month = months.indexOf(mStr);
    const yStr = monthNameMatch[3];
    const year = parseInt(yStr.length === 2 ? "20" + yStr : yStr, 10);
    if (month !== -1 && day >= 1 && day <= 31) {
      const testDate = new Date(Date.UTC(year, month, day));
      if (!isNaN(testDate.getTime()) && testDate.getUTCFullYear() === year && testDate.getUTCMonth() === month && testDate.getUTCDate() === day) return testDate;
    }
  }

  const d = new Date(str);
  if (!isNaN(d.getTime())) return d;
  return null;
}

/**
 * Formats a JS Date into "d-MMM-yy" display format.
 */
export function formatJsDate(date) {
  if (!date || isNaN(date.getTime())) return "";
  const d = date.getUTCDate();
  const m = MONTH_NAMES[date.getUTCMonth()];
  const y = String(date.getUTCFullYear()).slice(-2);
  return `${d}-${m}-${y}`;
}

/**
 * Emulates Google Sheets EDATE(date, months).
 */
export function edate(date, months) {
  const d = new Date(date.getTime());
  const wholeMonths = Math.trunc(Number(months) || 0);
  const targetMonth = d.getUTCMonth() + wholeMonths;
  d.setUTCMonth(targetMonth);
  const expectedMonth = ((targetMonth % 12) + 12) % 12;
  if (d.getUTCMonth() !== expectedMonth) {
    d.setUTCDate(0);
  }
  return d;
}

/**
 * Formats an Excel serial or date string using parseDateToJsDate + formatJsDate.
 */
export function formatExcelOrStringDate(raw) {
  if (raw === undefined || raw === null || raw === "") return "";
  const parsed = parseDateToJsDate(raw);
  if (parsed) return formatJsDate(parsed);
  return String(raw).trim();
}

/**
 * Extracts Wave 10 mapped direct contractor and pass-through cost strings
 * from a raw positional CRM row without altering `transformCrmRows` positional indices.
 */
export function extractMappedCrmDirectCostValues(rawRow = [], fieldMappings = [], headerIndexMap = null) {
  if (!Array.isArray(rawRow) || !Array.isArray(fieldMappings)) {
    return { directContractorCosts: "", directPassthroughCosts: "" };
  }
  const readByKey = (fieldKey) => {
    const mapping = fieldMappings.find((m) => m?.key === fieldKey);
    const fieldHeader = mapping?.crmField ? String(mapping.crmField).trim().toLowerCase() : "";
    if (!fieldHeader || !headerIndexMap) return "";
    const idx = headerIndexMap instanceof Map
      ? headerIndexMap.get(fieldHeader)
      : headerIndexMap[fieldHeader];
    if (idx === undefined || idx === -1) return "";
    const val = rawRow[idx];
    return val !== undefined && val !== null ? String(val).trim() : "";
  };
  return {
    directContractorCosts: readByKey("directContractorCosts"),
    directPassthroughCosts: readByKey("directPassthroughCosts"),
  };
}

/**
 * Transforms raw positional CRM rows into mapped, confirmed, and pipeline preview arrays.
 */
export function transformCrmRows({
  headers = [],
  rawRows = [],
  fieldMappings = [],
  jobDefinitions = {},
  crmStatusMappings = [],
  leadSourceMappings = [],
  productLineMappings = []
}) {
  if (!Array.isArray(rawRows) || rawRows.length === 0) {
    return { mappedJobs: [], confirmedJobs: [], pipelineJobs: [] };
  }

  const colIndexMap = buildCrmHeaderIndexMap(headers);

  const getRawVal = (row, fieldHeader) => {
    if (!fieldHeader) return "";
    const idx = colIndexMap.get(String(fieldHeader).trim().toLowerCase());
    if (idx === undefined || idx === -1) return "";
    return row[idx] !== undefined && row[idx] !== null ? String(row[idx]).trim() : "";
  };

  const statusLookup = Object.create(null);
  (crmStatusMappings || []).forEach(m => {
    if (m?.status) statusLookup[String(m.status).trim().toLowerCase()] = m;
  });

  const leadLookup = Object.create(null);
  (leadSourceMappings || []).forEach(m => {
    const raw = String(m?.crmSource || m?.crmValue || "").trim().toLowerCase();
    if (raw) leadLookup[raw] = m.mappedTo || m.mappedSource || "";
  });

  const productLookup = Object.create(null);
  (productLineMappings || []).forEach(m => {
    const raw = String(m?.crmProductLine || m?.crmValue || "").trim().toLowerCase();
    if (raw) productLookup[raw] = m.mappedTo || m.productLine || "";
  });

  const getMappingForField = (fieldKey, defaultFormat) => {
    const found = fieldMappings.find(m => m.key === fieldKey);
    return {
      crmField: found?.crmField || "",
      formatRule: found?.formatRule !== undefined ? found.formatRule : defaultFormat
    };
  };

  const mClient = getMappingForField("client", "Other");
  const mJob = getMappingForField("job", "");
  const mProjCode = getMappingForField("projectCode", "");
  const mRevenue = getMappingForField("revenue", "Actual");
  const mCosts = getMappingForField("directCosts", "");
  const mStartDate = getMappingForField("startDate", "Actual");
  const mEndDate = getMappingForField("endDate", "Actual");
  const mLikelihood = getMappingForField("likelihood", "Actual");
  const mStatus = getMappingForField("status", "");
  const mProjRet = getMappingForField("projectRetainer", "From CRM");
  const mLead = getMappingForField("leadSource", "Mapped");
  const mDateAdded = getMappingForField("dateAddedToPipeline", "");
  const mProdLine = getMappingForField("productLine", "Mapped");

  const mappedJobs = [];

  for (let r = 0; r < rawRows.length; r++) {
    const row = rawRows[r];
    if (!row || !row.some(cell => String(cell).trim() !== "")) continue;

    // Field 1: Client
    let clientVal = getRawVal(row, mClient.crmField);
    if (mClient.formatRule === "String") {
      const parts = clientVal.split('"');
      if (parts.length >= 8) clientVal = parts[7] || clientVal;
    }

    // Field 2: Job
    const jobVal = getRawVal(row, mJob.crmField);
    if (!clientVal && !jobVal) continue;

    // Field 3: Project code
    const projCodeVal = getRawVal(row, mProjCode.crmField);

    // Field 4: Revenue
    let revVal = getRawVal(row, mRevenue.crmField);
    if (mRevenue.formatRule === "Strip value") {
      const cleanedRev = String(revVal || "").replace(/,/g, "");
      const match = cleanedRev.match(/(-?\d*\.?\d+)/);
      if (match) revVal = match[1];
    }

    // Field 5: Direct costs
    let costVal = getRawVal(row, mCosts.crmField);
    if (!revVal) {
      costVal = "";
    } else if (!costVal) {
      costVal = "0.00";
    }

    // Field 9: Status
    const statusVal = getRawVal(row, mStatus.crmField);

    // Field 6: Start date
    let rawStart = getRawVal(row, mStartDate.crmField);
    let startDateObj = null;
    if (mStartDate.formatRule === "Actual OR by Status") {
      if (!rawStart && statusVal) {
        const found = statusLookup[statusVal.toLowerCase()];
        const offsetMonths = found?.startDateRule ? (parseInt(found.startDateRule, 10) || 0) : 0;
        const now = new Date();
        startDateObj = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth() + offsetMonths, 1));
      } else {
        startDateObj = parseDateToJsDate(rawStart);
      }
    } else if (mStartDate.formatRule === "Convert US") {
      const parts = rawStart.split(/[\/,]/);
      if (parts.length >= 3) {
        const m = parseInt(parts[0], 10) - 1;
        const d = parseInt(parts[1], 10);
        const y = parseInt(parts[2].length === 2 ? "20" + parts[2] : parts[2], 10);
        startDateObj = new Date(Date.UTC(y, m, d));
      } else {
        startDateObj = parseDateToJsDate(rawStart);
      }
    } else {
      startDateObj = parseDateToJsDate(rawStart);
    }
    const startVal = startDateObj ? formatJsDate(startDateObj) : (rawStart ? formatExcelOrStringDate(rawStart) : "");

    // Field 10: Project / Retainer
    let rawProjRet = getRawVal(row, mProjRet.crmField);
    let projRetVal = rawProjRet;
    const prRule = mProjRet.formatRule || "From CRM";
    if (prRule === "All project") projRetVal = "Project";
    else if (prRule === "All retainer") projRetVal = "Retainer";
    else if (prRule === "FromCRMOrAllProject") projRetVal = rawProjRet || "Project";
    else if (prRule === "FromCRMOrAllRetainer") projRetVal = rawProjRet || "Retainer";
    else if (prRule === "FromCRMConvertOrAllProject") {
      const lower = rawProjRet.toLowerCase();
      if (!rawProjRet) projRetVal = "Project";
      else if (lower.includes("retain")) projRetVal = "Retainer";
      else if (lower.includes("proj")) projRetVal = "Project";
    } else if (prRule === "FromCRMConvertOrAllRetainer") {
      const lower = rawProjRet.toLowerCase();
      if (!rawProjRet) projRetVal = "Retainer";
      else if (lower.includes("retain")) projRetVal = "Retainer";
      else if (lower.includes("proj")) projRetVal = "Project";
      else projRetVal = "Retainer";
    }

    // Field 7: End date
    let endVal = "";
    const rawEnd = getRawVal(row, mEndDate.crmField);
    const endRule = mEndDate.formatRule || "Actual";

    if (startDateObj) {
      const parseRawEndDate = () => {
        const parsed = parseDateToJsDate(rawEnd);
        return parsed ? formatJsDate(parsed) : "";
      };

      const monthsNum = parseFloat(rawEnd);
      const hasValidMonths = !isNaN(monthsNum) && monthsNum > 0;

      const edateMinusOneStr = (m) => {
        const ed = edate(startDateObj, m);
        ed.setUTCDate(ed.getUTCDate() - 1);
        return formatJsDate(ed);
      };

      const edateStr = (m) => {
        return formatJsDate(edate(startDateObj, m));
      };

      const isRetainer = projRetVal === "Retainer";

      switch (endRule) {
        case "Actual":
          endVal = rawEnd ? parseRawEndDate() : "";
          break;
        case "Months":
          endVal = (rawEnd && hasValidMonths) ? edateMinusOneStr(monthsNum) : "";
          break;
        case "AddRetEnd":
          if (!rawEnd && isRetainer) {
            endVal = "No end date";
          } else {
            endVal = rawEnd ? parseRawEndDate() : "";
          }
          break;
        case "2MonthsForAll":
          endVal = edateStr(2);
          break;
        case "3MonthsForAll":
          endVal = edateStr(3);
          break;
        case "4MonthsForAll":
          endVal = edateStr(4);
          break;
        case "ActualOr2MonthsForAll":
          endVal = rawEnd ? parseRawEndDate() : edateStr(2);
          break;
        case "ActualOr3MonthsForAll":
          endVal = rawEnd ? parseRawEndDate() : edateStr(3);
          break;
        case "ActualOr4MonthsForAll":
          endVal = rawEnd ? parseRawEndDate() : edateStr(4);
          break;
        case "MonthsOr2MonthsForAll":
          endVal = (rawEnd && hasValidMonths) ? edateMinusOneStr(monthsNum) : edateStr(2);
          break;
        case "MonthsOr3MonthsForAll":
          endVal = (rawEnd && hasValidMonths) ? edateMinusOneStr(monthsNum) : edateStr(3);
          break;
        case "MonthsOr4MonthsForAll":
          endVal = (rawEnd && hasValidMonths) ? edateMinusOneStr(monthsNum) : edateStr(4);
          break;
        case "2MonthsProj6MonthsRet":
          endVal = isRetainer ? edateStr(6) : edateStr(2);
          break;
        case "ActualOrAddRetEndOr2MonthsProj":
          if (!rawEnd) {
            endVal = isRetainer ? "No end date" : edateStr(2);
          } else {
            endVal = parseRawEndDate();
          }
          break;
        case "ActualOrAddRetEndOr3MonthsProj":
          if (!rawEnd) {
            endVal = isRetainer ? "No end date" : edateStr(3);
          } else {
            endVal = parseRawEndDate();
          }
          break;
        case "ActualOrAddRetEndOr4MonthsProj":
          if (!rawEnd) {
            endVal = isRetainer ? "No end date" : edateStr(4);
          } else {
            endVal = parseRawEndDate();
          }
          break;
        default:
          endVal = rawEnd ? parseRawEndDate() : "";
          break;
      }
      if (/^(31[-/\s]Dec[-/\s](?:20)?50|2050-12-31|31\/12\/(?:20)?50)$/i.test(String(endVal || "").trim())) {
        endVal = "No end date";
      }
    }

    // Field 8: Likelihood
    let rawLike = getRawVal(row, mLikelihood.crmField);
    let likeVal = rawLike;
    const lkRule = mLikelihood.formatRule || "Actual";
    if (lkRule === "Mapped") {
      const found = statusLookup[rawLike.toLowerCase()] || statusLookup[statusVal.toLowerCase()];
      if (found?.likelihood) likeVal = found.likelihood;
    } else if (lkRule === "Divide by 100") {
      const num = parseFloat(String(rawLike).replace("%", ""));
      if (!isNaN(num)) {
        const pct = Math.round((num / 100) * 10000) / 100;
        likeVal = `${pct}%`;
      }
    } else if (lkRule === "ActualOrMappedByStatus") {
      if (!rawLike) {
        const found = statusLookup[statusVal.toLowerCase()];
        if (found?.likelihood) likeVal = found.likelihood;
      }
    }

    // Field 11: Lead source
    let leadVal = getRawVal(row, mLead.crmField);
    if (mLead.formatRule === "Mapped" && leadVal) {
      leadVal = leadLookup[leadVal.toLowerCase()] || leadVal;
    }

    // Field 12: Date added
    const rawDateAdded = getRawVal(row, mDateAdded.crmField);
    const dateAddedObj = parseDateToJsDate(rawDateAdded);
    const dateAddedVal = dateAddedObj ? formatJsDate(dateAddedObj) : (rawDateAdded ? formatExcelOrStringDate(rawDateAdded) : "");

    // Field 13: Product line
    let prodLineVal = getRawVal(row, mProdLine.crmField);
    if (mProdLine.formatRule === "Mapped" && prodLineVal) {
      prodLineVal = productLookup[prodLineVal.toLowerCase()] || prodLineVal;
    }

    mappedJobs.push([
      clientVal,
      jobVal,
      projCodeVal,
      revVal,
      costVal,
      startVal,
      endVal,
      likeVal,
      statusVal,
      projRetVal,
      leadVal,
      dateAddedVal,
      prodLineVal,
      r
    ]);
  }

  // Classification for Confirmed and Pipeline
  const confirmedJobs = [];
  const pipelineJobs = [];

  const jobDefs = /** @type {any} */ (jobDefinitions);
  const confStatusList = (jobDefs.confirmedStatus || "")
    .split(/[,;\n]+/)
    .map(s => s.trim().toLowerCase())
    .filter(Boolean);

  const exclStatusList = (jobDefs.pipelineExcludedStatuses || "")
    .split(/[,;\n]+/)
    .map(s => s.trim().toLowerCase())
    .filter(Boolean);

  const require100 = jobDefs.confirmedLikelihood === "Likelihood 100%";
  const operator = jobDefs.confirmedOperator || "Or";

  for (const deal of mappedJobs) {
    // Master Sheet CA4 logic: deals require both Start date and End date to be classified as Confirmed or Pipeline
    if (!deal[5] || !deal[6]) continue;

    const likeStr = String(deal[7] || "").trim();
    const statStr = String(deal[8] || "").trim().toLowerCase();

    const cleanLike = likeStr.replace(/%/g, "").trim();
    let numLike = cleanLike !== "" ? Number(cleanLike) : NaN;
    if (!isNaN(numLike) && likeStr.includes("%")) numLike = numLike / 100;
    else if (!isNaN(numLike) && numLike > 1) numLike = numLike / 100;

    const is100 = !isNaN(numLike) && numLike >= 1;
    // Case-insensitive "status includes" check
    const hasConfStatus = confStatusList.length > 0 && confStatusList.some(s => statStr.includes(s));

    let isConfirmed = false;
    if (operator === "And") {
      isConfirmed = (require100 ? is100 : true) && (confStatusList.length > 0 ? hasConfStatus : true);
    } else {
      isConfirmed = (require100 && is100) || (confStatusList.length > 0 && hasConfStatus);
    }

    if (isConfirmed) {
      confirmedJobs.push(deal);
    } else {
      const passesPipelineLike = require100 ? (!isNaN(numLike) && numLike < 1) : true;
      const passesPipelineStatusExcl = confStatusList.length > 0 ? !hasConfStatus : true;
      const isExcluded = exclStatusList.length > 0 && exclStatusList.some(s => statStr.includes(s));
      if (passesPipelineLike && passesPipelineStatusExcl && !isExcluded) {
        pipelineJobs.push(deal);
      }
    }
  }

  // Sort confirmed and pipeline jobs by job start date (earliest first), maintaining stable sheet order on date tie
  const sortByStartDate = (list) => {
    return [...list].sort((a, b) => {
      const dateA = parseDateToJsDate(a[5]);
      const dateB = parseDateToJsDate(b[5]);
      const timeA = dateA && !isNaN(dateA.getTime()) ? dateA.getTime() : Infinity;
      const timeB = dateB && !isNaN(dateB.getTime()) ? dateB.getTime() : Infinity;
      if (timeA !== timeB) return timeA - timeB;
      const idxA = typeof a[13] === "number" ? a[13] : 0;
      const idxB = typeof b[13] === "number" ? b[13] : 0;
      return idxA - idxB;
    });
  };

  return {
    mappedJobs,
    confirmedJobs: sortByStartDate(confirmedJobs),
    pipelineJobs: sortByStartDate(pipelineJobs)
  };
}
