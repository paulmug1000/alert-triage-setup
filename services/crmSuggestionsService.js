/**
 * ============================================================================
 * CRM SUGGESTIONS SERVICE (services/crmSuggestionsService.js)
 * ============================================================================
 * 
 * Automates the CRM setup process:
 * 1. suggestCrmMappings:
 *    - Ingests 100+ sample deals from Master Sheet DataFromCRM!A1:ZZ.
 *    - Detects CRM tool from headers or KeyInfo!Q8.
 *    - Fuzzy matches 13 Pulse fields (CRMList!AB2:AN2) against standard and custom headers:
 *      * Client, Job, Project code, Revenue, Direct costs, Start date, End date,
 *      * Likelihood, Status, Project / retainer, Lead source, Date added to pipeline, Product line.
 *    - Inspects sample data formats to suggest transformation rules (CRMList!A2:M2):
 *      * Revenue: "Strip value" if currency symbols/commas present, else "Actual".
 *      * Likelihood: "Divide by 100" if decimal 0-1, else "Actual".
 *      * Start date: "Convert US" if US date format detected, else "Actual".
 *      * End date: "2MonthsForAll" if missing/blank, "Months" if numeric duration, else "Actual".
 *      * Project / Retainer: "From CRM" if column mapped, else "All project".
 *    - Derives Confirmed job definition (CRMList!DD2:DH2) and pipeline exclusions (CRMList!EE2):
 *      * Won status: Scans Status column for "Closed Won", "Won", "Signed", etc.
 *      * Likelihood: "100%", Operator: "Or".
 *      * Excluded statuses: Detects "Closed Lost", "Lost", "Archived", etc.
 * 2. applyCrmMappings:
 *    - Writes confirmed field mappings, transformation rules, and job definitions
 *      to Master Sheet CRMList!AB2:AN2, CRMList!A2:M2, CRMList!DD2:DH2, CRMList!EE2.
 */

import { getSheetsClient, withRetry, extractSheetIdFromUrl } from "./sheetsClient.js";
import { unwrapSheetId } from "./sheetTokenService.js";
import {
  CRM_PULSE_FIELDS,
  CRM_COMMISSION_OPTIONAL_FIELDS,
  saveClientSettings,
} from "./clientSettingsService.js";
import { normalizeClientCommissionsConfig } from "./commissionsScheduleEngine.js";
import { resolveSupabaseSheetContext } from "./masterEngineService.js";
import {
  preloadClientRelationalMasterBundle,
  reconstructRelationalMasterTabFromBundle,
} from "./relationalMasterService.js";
import { loadTenantKeyInfo, CRM_LIST_FIELD_KEYS_ORDER } from "./tenantKeyInfoService.js";

/**
 * Known standard headers across supported CRMs for high-confidence mapping.
 */
const CRM_KNOWN_FIELD_MATCHERS = {
  client: [
    /^client$/i,
    /^organization$/i,
    /^org_name$/i,
    /^account\s*name$/i,
    /^associated\s*company$/i,
    /^company$/i,
    /^customer$/i,
    /^client\s*\(party\)$/i,
    /^party\s*name$/i,
    /^lead\s*name$/i,
    /^account$/i,
    /^person$/i
  ],
  job: [
    /^deal\s*name$/i,
    /^title$/i,
    /^task\s*name$/i,
    /^opportunity\s*name$/i,
    /^job$/i,
    /^job\s*name$/i,
    /^name$/i
  ],
  projectCode: [
    /^project\s*code$/i,
    /^job\s*code$/i,
    /^custom\s*id$/i,
    /^code$/i,
    /^deal\s*id$/i,
    /^opportunity\s*id$/i,
    /^record\s*id$/i,
    /^page\s*id$/i,
    /^entry\s*id$/i,
    /^unique\s*id$/i,
    /^task\s*id$/i,
    /^id$/i
  ],
  revenue: [
    /^amount$/i,
    /^value$/i,
    /^deal\s*value$/i,
    /^expected\s*value$/i,
    /^revenue$/i,
    /^budget$/i,
    /^fee$/i,
    /^total$/i
  ],
  directCosts: [
    /^external\s*costs?$/i,
    /^ext(?:ernal)?\.?\s*(?:direct\s*)?costs?$/i,
    /^third[\s-]*party\s*costs?$/i,
    /^direct\s*costs?$/i,
    /^costs?$/i,
    /^cogs$/i,
    /^pass\s*through$/i,
    /^disbursements?$/i,
    /^expenses?$/i
  ],
  directContractorCosts: [
    /^direct\s*contractor\s*costs?$/i,
    /^contractor\s*costs?$/i,
    /^freelancer?\s*costs?$/i,
    /^sub[\s-]?contractor\s*costs?$/i,
  ],
  directPassthroughCosts: [
    /^direct\s*pass[\s-]?through\s*costs?$/i,
    /^pass[\s-]?through\s*costs?$/i,
    /^external\s*costs?$/i,
    /^third[\s-]*party\s*costs?$/i,
    /^disbursements?$/i,
  ],
  startDate: [
    /^start\s*date$/i,
    /^start\s*on$/i,
    /^closing\s*date$/i,
    /^won\s*time$/i,
    /^won\s*date$/i,
    /^closed\s*date$/i,
    /^close\s*date$/i,
    /^expected\s*close$/i,
    /^add\s*time$/i,
    /^created\s*date$/i,
    /^created\s*at$/i,
    /^date\s*created$/i,
    /^date$/i
  ],
  endDate: [
    /^end\s*date$/i,
    /^due\s*date$/i,
    /^due\s*on$/i,
    /^delivery\s*date$/i,
    /^completion\s*date$/i,
    /^finish\s*date$/i
  ],
  likelihood: [
    /^probability\s*%?$/i,
    /^probability\s*\(%\)$/i,
    /^likelihood$/i,
    /^confidence$/i,
    /^win\s*probability$/i,
    /^chance$/i
  ],
  status: [
    /^stage$/i,
    /^deal\s*stage$/i,
    /^status$/i,
    /^status\s*\(milestone\)$/i,
    /^section\s*\(stage\)$/i,
    /^section$/i,
    /^pipeline\s*stage$/i,
    /^state$/i
  ],
  projectRetainer: [
    /^project\s*\/?\s*retainer$/i,
    /^job\s*type$/i,
    /^type$/i,
    /^billing\s*type$/i,
    /^contract\s*type$/i,
    /^engagement\s*type$/i
  ],
  leadSource: [
    /^lead\s*source$/i,
    /^source$/i,
    /^original\s*source$/i,
    /^channel$/i,
    /^referral$/i,
    /^utm_source$/i
  ],
  dateAddedToPipeline: [
    /^date\s*added\s*to\s*pipeline$/i,
    /^add\s*time$/i,
    /^date\s*created$/i,
    /^created\s*date$/i,
    /^created\s*at$/i
  ],
  productLine: [
    /^product\s*line$/i,
    /^product$/i,
    /^line\s*of\s*business$/i,
    /^service$/i,
    /^offering$/i,
    /^category$/i
  ],
  commissionPayee: [
    /^commission\s*(?:payee|recipient|person|partner|owner|to)$/i,
    /^(?:commission\s*)?(?:referrer|introducer|finder|affiliate|brought\s*in\s*by)(?:\s*name)?$/i,
    /^sales\s*commission\s*(?:payee|owner|rep)$/i
  ],
  commissionRateOrAmount: [
    /^commission\s*(?:%|pct|percent|percentage|rate|amount|fee|value)$/i,
    /^(?:finder'?s?\s*fee|referral\s*(?:fee|%|rate|commission)|introducer\s*(?:fee|%|rate|commission)|commission)$/i
  ],
  commissionTerms: [
    /^commission\s*(?:terms|trigger|schedule|payment|basis|rule|notes)$/i,
    /^(?:referral|introducer|finder'?s?)\s*(?:commission\s*)?terms$/i
  ]
};

/**
 * Inspects a column's sample values to evaluate formatting and quality.
 */
function inspectColumnData(values) {
  const nonBlank = values.map(v => String(v || "").trim()).filter(Boolean);
  if (nonBlank.length === 0) {
    return { count: 0, hasCurrency: false, isNumeric: false, isDecimal0to1: false, isUSDate: false, uniqueValues: [] };
  }

  let currencyCount = 0;
  let numericCount = 0;
  let decimal0to1Count = 0;
  let usDateCount = 0;
  const uniqueSet = new Set();

  nonBlank.forEach(val => {
    uniqueSet.add(val);

    // Currency check (£, $, €, EUR, GBP, commas in numbers)
    if (/[£$€]|\b(eur|gbp|usd)\b/i.test(val) || (/^\s*[\d,]+\.\d{2}\s*$/.test(val) && val.includes(","))) {
      currencyCount++;
    }

    // Pure numeric check
    const cleanNum = val.replace(/[£$€,\s%]/g, "");
    const num = parseFloat(cleanNum);
    if (!isNaN(num)) {
      numericCount++;
      if (num > 0 && num <= 1.0) {
        decimal0to1Count++;
      }
    }

    // US Date pattern check (MM/DD/YYYY where MM <= 12 and DD > 12)
    const usDateMatch = val.match(/^(\d{1,2})[\/\-](\d{1,2})[\/\-](\d{2,4})/);
    if (usDateMatch) {
      const part1 = parseInt(usDateMatch[1], 10);
      const part2 = parseInt(usDateMatch[2], 10);
      if (part1 <= 12 && part2 > 12) {
        usDateCount++;
      }
    }
  });

  return {
    count: nonBlank.length,
    hasCurrency: currencyCount / nonBlank.length > 0.15,
    isNumeric: numericCount / nonBlank.length > 0.6,
    isDecimal0to1: decimal0to1Count / nonBlank.length > 0.5,
    isUSDate: usDateCount > 0,
    uniqueValues: Array.from(uniqueSet)
  };
}

/**
 * Scores how well an available CRM header matches a Pulse target field.
 */
function scoreHeaderMatch(header, targetFieldKey) {
  const matchers = CRM_KNOWN_FIELD_MATCHERS[targetFieldKey] || [];
  const cleanHeader = String(header || "").trim();

  for (let i = 0; i < matchers.length; i++) {
    if (matchers[i].test(cleanHeader)) {
      // Priority based on index in list (earlier is higher confidence)
      return 100 - i * 5;
    }
  }

  // Substring fuzzy matching
  const lowerHeader = cleanHeader.toLowerCase();
  const lowerKey = targetFieldKey.toLowerCase();
  if (lowerHeader.includes(lowerKey)) return 50;

  return 0;
}

/**
 * Suggests CRM field mappings, transformation rules, and confirmed job definitions.
 */
export async function suggestCrmMappings({ clientName, masterSheetId }) {
  if (!clientName || !masterSheetId) {
    throw new Error("Missing clientName or masterSheetId parameter.");
  }
  const unwrappedId = unwrapSheetId(String(masterSheetId).trim());
  const cleanMasterId = extractSheetIdFromUrl(unwrappedId) || unwrappedId;
  const supaCtx = await resolveSupabaseSheetContext({ clientName, spreadsheetId: cleanMasterId }).catch(() => null);
  const isPureRel = Boolean(
    supaCtx?.clientId &&
    (supaCtx.masterMode === "supabase" ||
      supaCtx.masterReadMode === "relational" ||
      supaCtx.gridStorageRetired ||
      supaCtx.phase9CalcMode === "pure_relational")
  );

  let rawRows = [];
  let existingMappedCols = [];
  let existingFormatRules = [];
  let existingConfirmedLikelihood = "";
  let existingConfirmedStatus = "";
  let existingConfirmedOperator = "Or";
  let existingPipelineExcluded = "";
  let cachedTki = null;

  if (isPureRel) {
    const [bundle, tki] = await Promise.all([
      preloadClientRelationalMasterBundle(supaCtx, { source: "db", tabs: ["DataFromCRM"] }),
      loadTenantKeyInfo(supaCtx.clientId).catch(() => null),
    ]);
    cachedTki = tki;
    const dfcGrid = await reconstructRelationalMasterTabFromBundle(bundle, "DataFromCRM", supaCtx);
    rawRows = Array.isArray(dfcGrid) ? dfcGrid.slice(0, 150) : [];

    const crmRow2 = bundle?.config?.crm_list_config?.headerRows?.[1];
    const hasTkiMappings = Boolean(
      tki?.crm_field_mappings &&
      typeof tki.crm_field_mappings === "object" &&
      Object.values(tki.crm_field_mappings).some((m) => String(m?.crmField || "").trim())
    );
    if (hasTkiMappings) {
      const fm = tki.crm_field_mappings;
      existingMappedCols = CRM_LIST_FIELD_KEYS_ORDER.map((k) => String(fm[k]?.crmField || "").trim());
      existingFormatRules = CRM_LIST_FIELD_KEYS_ORDER.map((k) => String(fm[k]?.formatRule || "").trim());
      const jd = tki.automation_config?.crmJobDefinitions || {};
      existingConfirmedLikelihood = String(jd.confirmedLikelihood || "").trim();
      existingConfirmedStatus = String(jd.confirmedStatus || "").trim();
      existingConfirmedOperator = String(jd.confirmedOperator || "Or").trim();
      existingPipelineExcluded = String(jd.pipelineExcludedStatuses || "").trim();
    } else if (Array.isArray(crmRow2)) {
      for (let c = 27; c <= 39; c++) existingMappedCols.push(String(crmRow2[c] || "").trim());
      for (let c = 0; c <= 12; c++) existingFormatRules.push(String(crmRow2[c] || "").trim());
      existingConfirmedLikelihood = String(crmRow2[107] || "").trim();
      existingConfirmedStatus = String(crmRow2[109] || "").trim();
      existingConfirmedOperator = String(crmRow2[111] || "Or").trim();
      existingPipelineExcluded = String(crmRow2[134] || "").trim();
    } else if (tki) {
      const fm = tki.crm_field_mappings && typeof tki.crm_field_mappings === "object" ? tki.crm_field_mappings : {};
      existingMappedCols = CRM_LIST_FIELD_KEYS_ORDER.map((k) => String(fm[k]?.crmField || "").trim());
      existingFormatRules = CRM_LIST_FIELD_KEYS_ORDER.map((k) => String(fm[k]?.formatRule || "").trim());
      const jd = tki.automation_config?.crmJobDefinitions || {};
      existingConfirmedLikelihood = String(jd.confirmedLikelihood || "").trim();
      existingConfirmedStatus = String(jd.confirmedStatus || "").trim();
      existingConfirmedOperator = String(jd.confirmedOperator || "Or").trim();
      existingPipelineExcluded = String(jd.pipelineExcludedStatuses || "").trim();
    }
  } else {
    const sheets = await getSheetsClient();

    // 1. Fetch available CRM headers and up to 150 rows of data from DataFromCRM!A1:ZZ150
    // Also read existing CRMList mappings (CRMList!AB2:AN2, CRMList!A2:M2, CRMList!DD2:DH2, CRMList!EE2)
    const [dataResp, crmListResp] = await Promise.all([
      withRetry(() => sheets.spreadsheets.values.get({
        spreadsheetId: cleanMasterId,
        range: "DataFromCRM!A1:ZZ150"
      })).catch(() => ({ data: { values: [] } })),
      withRetry(() => sheets.spreadsheets.values.batchGet({
        spreadsheetId: cleanMasterId,
        ranges: [
          "CRMList!AB2:AN2",
          "CRMList!A2:M2",
          "CRMList!DD2:DH2",
          "CRMList!EE2",
          "KeyInfo!D11"
        ]
      })).catch(() => ({ data: { valueRanges: [] } }))
    ]);

    rawRows = dataResp.data.values || [];
    const valRanges = crmListResp.data.valueRanges || [];
    existingMappedCols = (valRanges[0]?.values?.[0] || []).map(c => String(c || "").trim());
    existingFormatRules = (valRanges[1]?.values?.[0] || []).map(c => String(c || "").trim());
    const dd2dh2 = valRanges[2]?.values?.[0] || [];
    existingConfirmedLikelihood = String(dd2dh2[0] || "").trim();
    existingConfirmedStatus = String(dd2dh2[2] || "").trim();
    existingConfirmedOperator = String(dd2dh2[4] || "Or").trim();
    existingPipelineExcluded = String(valRanges[3]?.values?.[0]?.[0] || "").trim();
    const sheetJobCostingStyle = String(valRanges[4]?.values?.[0]?.[0] || "").trim();
    if (sheetJobCostingStyle) {
      cachedTki = { ...(cachedTki || {}), job_costing_style: sheetJobCostingStyle };
    }
  }

  if ((!cachedTki || !cachedTki.job_costing_style) && supaCtx?.clientId) {
    const loadedTki = await loadTenantKeyInfo(supaCtx.clientId).catch(() => null);
    if (loadedTki) cachedTki = loadedTki;
  }
  const isJobCosting = String(cachedTki?.job_costing_style || "").trim().toLowerCase() === "jobcosting";

  const rawHeaders = (rawRows[0] || []).map(h => String(h || "").trim());
  const sampleDataRows = rawRows.slice(1);

  // Available non-empty headers
  const availableHeaders = rawHeaders.filter(Boolean);

  // Column inspection cache (index in rawHeaders -> inspected details)
  const columnDataMap = new Map();
  rawHeaders.forEach((header, colIdx) => {
    if (!header) return;
    const colVals = sampleDataRows.map(row => row[colIdx]);
    columnDataMap.set(header, inspectColumnData(colVals));
  });

  // 2. Perform field matching for each of the 13 Pulse fields
  const assignedHeaders = new Set();
  const suggestedFieldMappings = [];

  CRM_PULSE_FIELDS.forEach((field, fieldIdx) => {
    let bestHeader = "";
    let highestScore = 0;

    // Check existing mapping first
    const existingHeader = existingMappedCols[fieldIdx];
    if (existingHeader && availableHeaders.includes(existingHeader)) {
      bestHeader = existingHeader;
      highestScore = 999; // Preserve current configuration if valid
    } else {
      availableHeaders.forEach(header => {
        if (assignedHeaders.has(header)) return;
        const score = scoreHeaderMatch(header, field.key);
        if (score > highestScore) {
          highestScore = score;
          bestHeader = header;
        }
      });
    }

    if (bestHeader && highestScore >= 40) {
      assignedHeaders.add(bestHeader);
    } else {
      bestHeader = "";
    }

    // Determine suggested format rule
    let formatRule = field.defaultFormat || "";
    const existingRule = existingFormatRules[fieldIdx];

    if (
      existingRule &&
      field.formatOptions.includes(existingRule) &&
      !(field.key === "projectRetainer" && !bestHeader && existingRule === "From CRM") &&
      !(field.key === "endDate" && !bestHeader && existingRule === "Actual")
    ) {
      formatRule = existingRule;
    } else if (bestHeader) {
      const colInfo = columnDataMap.get(bestHeader);

      if (field.key === "revenue") {
        if (colInfo?.hasCurrency) {
          formatRule = "Strip value";
        } else {
          formatRule = "Actual";
        }
      } else if (field.key === "likelihood") {
        if (colInfo?.isDecimal0to1) {
          formatRule = "Divide by 100";
        } else {
          formatRule = "Actual";
        }
      } else if (field.key === "startDate") {
        if (colInfo?.isUSDate) {
          formatRule = "Convert US";
        } else {
          formatRule = "Actual";
        }
      } else if (field.key === "endDate") {
        if (!colInfo || colInfo.count === 0) {
          formatRule = "2MonthsForAll";
        } else if (colInfo.isNumeric && !colInfo.hasCurrency) {
          formatRule = "Months";
        } else {
          formatRule = "Actual";
        }
      } else if (field.key === "projectRetainer") {
        formatRule = bestHeader ? "From CRM" : "All project";
      } else if (field.key === "leadSource" || field.key === "productLine") {
        formatRule = "Mapped";
      }
    } else if (field.key === "endDate") {
      formatRule = "2MonthsForAll";
    } else if (field.key === "projectRetainer") {
      formatRule = "All project";
    }

    suggestedFieldMappings.push({
      key: field.key,
      label: isJobCosting && field.key === "directCosts" ? "External costs" : field.label,
      crmField: bestHeader,
      formatRule,
      formatOptions: field.formatOptions,
      matchConfidence: highestScore >= 80 ? "high" : highestScore >= 50 ? "medium" : "low"
    });
  });

  // 2b. Suggest optional CRM commission field mappings (Commission payee, rate/amount, terms)
  const existingCommMappings = normalizeClientCommissionsConfig(
    cachedTki?.key_info_extra?.commissions
  ).crmFieldMappings;
  const suggestedCommissionMappings = {};
  const commissionFieldSuggestions = [];

  CRM_COMMISSION_OPTIONAL_FIELDS.forEach((field) => {
    let bestHeader = "";
    let highestScore = 0;
    const existingCol = existingCommMappings?.[field.key] || "";
    if (existingCol && availableHeaders.includes(existingCol)) {
      bestHeader = existingCol;
      highestScore = 999;
    } else {
      availableHeaders.forEach((header) => {
        if (assignedHeaders.has(header)) return;
        const score = scoreHeaderMatch(header, field.key);
        if (score > highestScore) {
          highestScore = score;
          bestHeader = header;
        }
      });
    }
    if (bestHeader && highestScore >= 60) {
      assignedHeaders.add(bestHeader);
    } else {
      bestHeader = "";
    }
    suggestedCommissionMappings[field.key] = bestHeader;
    commissionFieldSuggestions.push({
      key: field.key,
      label: field.label,
      crmField: bestHeader,
      matchConfidence: highestScore >= 80 ? "high" : highestScore >= 60 ? "medium" : "low",
    });
  });

  // 3. Inspect Status column for Confirmed Job Definition & Excluded Pipeline Statuses
  const statusMapping = suggestedFieldMappings.find(f => f.key === "status");
  const statusHeader = statusMapping?.crmField;
  const statusInfo = statusHeader ? columnDataMap.get(statusHeader) : null;
  const uniqueStatuses = statusInfo?.uniqueValues || [];

  let suggestedConfirmedStatus = existingConfirmedStatus || "";
  let suggestedConfirmedLikelihood = existingConfirmedLikelihood || "100%";
  let suggestedConfirmedOperator = existingConfirmedOperator || "Or";
  let suggestedPipelineExcluded = existingPipelineExcluded || "";

  if (!suggestedConfirmedStatus && uniqueStatuses.length > 0) {
    const wonStatus = uniqueStatuses.find(s => /^(closed won|won|signed|completed|active|confirmed|live)$/i.test(s.trim()))
      || uniqueStatuses.find(s => /won|signed/i.test(s));
    if (wonStatus) {
      suggestedConfirmedStatus = wonStatus;
    } else {
      suggestedConfirmedStatus = uniqueStatuses[0] || "Won";
    }
  }

  if (!suggestedPipelineExcluded && uniqueStatuses.length > 0) {
    const lostStatuses = uniqueStatuses.filter(s =>
      /^(closed lost|lost|archived|cancelled|dead|disqualified|rejected)$/i.test(s.trim()) ||
      /lost|dead|archive|cancel/i.test(s)
    );
    if (lostStatuses.length > 0) {
      suggestedPipelineExcluded = lostStatuses.join(", ");
    }
  }

  // Detect likely CRM tool
  let detectedCrmTool = "Custom / Google Sheets";
  const headerString = availableHeaders.join(" ").toLowerCase();
  if (headerString.includes("pipedrive") || (headerString.includes("deal id") && headerString.includes("won time"))) {
    detectedCrmTool = "Pipedrive";
  } else if (headerString.includes("hubspot") || (headerString.includes("deal name") && headerString.includes("deal stage"))) {
    detectedCrmTool = "HubSpot";
  } else if (headerString.includes("clickup") || (headerString.includes("task name") && headerString.includes("custom id"))) {
    detectedCrmTool = "ClickUp";
  } else if (headerString.includes("close") || (headerString.includes("lead name") && headerString.includes("expected value"))) {
    detectedCrmTool = "Close";
  } else if (headerString.includes("capsule") || headerString.includes("client (party)")) {
    detectedCrmTool = "Capsule";
  } else if (headerString.includes("monday")) {
    detectedCrmTool = "Monday.com";
  } else if (headerString.includes("attio") || (headerString.includes("entry id") && headerString.includes("associated company"))) {
    detectedCrmTool = "Attio";
  } else if (headerString.includes("zoho") || (headerString.includes("closing date") && headerString.includes("deal name"))) {
    detectedCrmTool = "Zoho CRM";
  } else if (headerString.includes("notion") || headerString.includes("page id")) {
    detectedCrmTool = "Notion";
  } else if (headerString.includes("airtable") || headerString.includes("record id")) {
    detectedCrmTool = "Airtable";
  } else if (headerString.includes("asana") || headerString.includes("section (stage)")) {
    detectedCrmTool = "Asana";
  }

  return {
    success: true,
    detectedCrmTool,
    totalRecordsAnalysed: sampleDataRows.length,
    availableHeaders,
    uniqueStatusOptions: uniqueStatuses,
    fieldMappings: suggestedFieldMappings,
    commissionFieldMappings: suggestedCommissionMappings,
    commissionFieldSuggestions,
    jobDefinitions: {
      confirmedLikelihood: suggestedConfirmedLikelihood,
      confirmedStatus: suggestedConfirmedStatus,
      confirmedOperator: suggestedConfirmedOperator,
      pipelineExcludedStatuses: suggestedPipelineExcluded
    }
  };
}

/**
 * Writes approved CRM field mappings, format rules, and job definitions to Master Sheet.
 */
export async function applyCrmMappings({
  clientName,
  masterSheetId,
  fieldMappings,
  jobDefinitions,
  commissionFieldMappings = null,
}) {
  if (!clientName || !masterSheetId) {
    throw new Error("Missing clientName or masterSheetId parameter.");
  }
  const unwrappedId = unwrapSheetId(String(masterSheetId).trim());
  const cleanMasterId = extractSheetIdFromUrl(unwrappedId) || unwrappedId;

  // Use saveClientSettings to update CRMList!AB2:AN2, CRMList!A2:M2, CRMList!DD2:DH2, CRMList!EE2
  await saveClientSettings({
    clientName,
    masterSheetId: cleanMasterId,
    settings: {
      crm: {
        fieldMappings,
        jobDefinitions,
        ...(commissionFieldMappings && typeof commissionFieldMappings === "object"
          ? { commissionFieldMappings }
          : {}),
      }
    }
  });

  return { success: true, message: "CRM field mappings and job definitions successfully applied to Pulse." };
}
