/**
 * Service for scanning and applying blank-Project-code matches between connected CRM deals
 * (Excel, Google Sheets, or OAuth CRMs) and existing rows on the Client Sheet Pipeline tab.
 */

import { getSheetsClient, withRetry, extractSheetIdFromUrl } from "./sheetsClient.js";
import { unwrapSheetId } from "./sheetTokenService.js";
import { resolveSupabaseSheetContext, scheduleDeferredBgTask_ } from "./masterEngineService.js";
import { recomputeClientComparisonsInSupabase } from "./masterSyncEngine.js";
import { updateClientChecklistTask } from "./setupService.js";
import { logPmaActivity } from "./pmaLogger.js";
import { resolveMasterSheetIdByClientName } from "./userPermissions.js";
import { invalidatePmaClientCache } from "./cacheService.js";
import { applyBlankCodePipelineMatchesDirect } from "./relationalViewsService.js";
import { preloadClientRelationalMasterBundle, reconstructRelationalMasterTabFromBundle } from "./relationalMasterService.js";
import { preloadClientRelationalJobsBundle, buildRelationalFormattedTabRowsFromBundle } from "./relationalJobsService.js";
import { buildTypedJobReadRecordsFromBundle, buildCompatRowArrayFromTypedRecords } from "./relationalJobReadService.js";
import { loadTenantKeyInfo } from "./tenantKeyInfoService.js";
import { isSupabaseControlPlaneActive } from "./supabaseClient.js";
import { sanitizeFormulaInput } from "../utils/helpers.js";
import {
  findBlankCodePipelineMatches,
  parseComparableDateYmd,
  parseComparableNumber,
  parseComparableLikelihood,
} from "../utils/crmPipelineMatcher.js";

function colIndexToLetter(idx0) {
  let temp = idx0 + 1;
  let letter = "";
  while (temp > 0) {
    const mod = (temp - 1) % 26;
    letter = String.fromCharCode(65 + mod) + letter;
    temp = Math.floor((temp - mod) / 26);
  }
  return letter;
}

function normHdr(h) {
  return String(h || "").toLowerCase().replace(/[^a-z0-9]/g, "");
}

function findHeaderCol(headers, candidates, fallback = -1) {
  const normalized = (headers || []).map(normHdr);
  for (const cand of candidates) {
    const idx = normalized.indexOf(normHdr(cand));
    if (idx !== -1) return idx;
  }
  return fallback;
}

function extractCrmDeals({ crmCompRows, dataFromCrmRows, crmListMappedHeaders }) {
  const byCode = new Map();

  // 1. Prefer CRMComp!A6:M when populated (already transformed through CRMList)
  if (Array.isArray(crmCompRows) && crmCompRows.length > 1) {
    const h = crmCompRows[0] || [];
    const cIdx = findHeaderCol(h, ["Client"], 0);
    const jIdx = findHeaderCol(h, ["Job", "Job name"], 1);
    const idIdx = findHeaderCol(h, ["Project code", "Code"], 2);
    const rIdx = findHeaderCol(h, ["Revenue"], 3);
    const sIdx = findHeaderCol(h, ["Start date"], 5);
    const eIdx = findHeaderCol(h, ["End date"], 6);
    const lIdx = findHeaderCol(h, ["Likelihood", "% likel."], 7);
    const stIdx = findHeaderCol(h, ["Status"], 8);

    for (let i = 1; i < crmCompRows.length; i++) {
      const row = crmCompRows[i] || [];
      const projectCode = String(row[idIdx] ?? "").trim();
      const client = String(row[cIdx] ?? "").trim();
      const job = String(row[jIdx] ?? "").trim();
      if (!projectCode || (!client && !job)) continue;
      byCode.set(projectCode.toUpperCase(), {
        source: "CRMComp",
        projectCode,
        client,
        job,
        revenue: row[rIdx] ?? "",
        startDate: row[sIdx] ?? "",
        endDate: row[eIdx] ?? "",
        likelihood: row[lIdx] ?? "",
        status: row[stIdx] ?? "",
      });
    }
  }

  // 2. Fallback / supplement from DataFromCRM!A1:ZZ using CRMList!AB2:AN2 or header heuristics
  if (Array.isArray(dataFromCrmRows) && dataFromCrmRows.length > 1) {
    const rawHeaders = (dataFromCrmRows[0] || []).map((x) => String(x || "").trim());
    const mapped = Array.isArray(crmListMappedHeaders) ? crmListMappedHeaders : [];
    const findMappedOrHeuristic = (mappedPos, names, regex) => {
      const mHdr = String(mapped[mappedPos] || "").trim();
      if (mHdr) {
        const idx = rawHeaders.findIndex((x) => normHdr(x) === normHdr(mHdr));
        if (idx !== -1) return idx;
      }
      const exactIdx = findHeaderCol(rawHeaders, names, -1);
      if (exactIdx !== -1) return exactIdx;
      return regex ? rawHeaders.findIndex((x) => regex.test(normHdr(x))) : -1;
    };

    const cIdx = findMappedOrHeuristic(0, ["Client name", "Client", "Organization", "Company", "Customer"], /^(client|org|company|customer)/i);
    const jIdx = findMappedOrHeuristic(1, ["Job name", "Job", "Deal name", "Opportunity name", "Task name", "Title", "Name"], /^(job|deal|opportunity|task|title)/i);
    const idIdx = findMappedOrHeuristic(2, ["System ID (Do Not Edit)", "Project code", "Code", "Deal ID", "ID"], /(systemid|projectcode|dealid)/i);
    const rIdx = findMappedOrHeuristic(3, ["Revenue", "Value", "Deal value", "Amount"], /^(revenue|value|amount|fee)/i);
    const sIdx = findMappedOrHeuristic(5, ["Est. start date", "Start date", "Start"], /^(est)?start/i);
    const eIdx = findMappedOrHeuristic(6, ["Est. end date", "End date", "Close date", "End"], /^(est)?end/i);
    const lIdx = findMappedOrHeuristic(7, ["% likelihood", "Likelihood", "Probability"], /(likel|prob)/i);
    const stIdx = findMappedOrHeuristic(8, ["Status", "Stage", "Deal stage"], /^(status|stage)/i);

    if (idIdx !== -1) {
      for (let i = 1; i < dataFromCrmRows.length; i++) {
        const row = dataFromCrmRows[i] || [];
        const projectCode = String(row[idIdx] ?? "").trim();
        const client = cIdx !== -1 ? String(row[cIdx] ?? "").trim() : "";
        const job = jIdx !== -1 ? String(row[jIdx] ?? "").trim() : "";
        if (!projectCode || (!client && !job)) continue;
        if (!byCode.has(projectCode.toUpperCase())) {
          byCode.set(projectCode.toUpperCase(), {
            source: "DataFromCRM",
            projectCode,
            client,
            job,
            revenue: rIdx !== -1 ? (row[rIdx] ?? "") : "",
            startDate: sIdx !== -1 ? (row[sIdx] ?? "") : "",
            endDate: eIdx !== -1 ? (row[eIdx] ?? "") : "",
            likelihood: lIdx !== -1 ? (row[lIdx] ?? "") : "",
            status: stIdx !== -1 ? (row[stIdx] ?? "") : "",
          });
        }
      }
    }
  }

  return Array.from(byCode.values());
}

function extractPipelineRows(pipeValues, jobUuidByRowNum = null) {
  if (!Array.isArray(pipeValues) || pipeValues.length < 2) return { codeColIdx: 2, rows: [] };
  const headers = pipeValues[0] || [];
  const cIdx = findHeaderCol(headers, ["Client"], 0);
  const jIdx = findHeaderCol(headers, ["Job name", "Job"], 1);
  const idIdx = findHeaderCol(headers, ["Project code", "Code", "Job ID"], 2);
  const revIdx = findHeaderCol(headers, ["Revenue (Proj total / Ongoing pm) - excl VAT", "Revenue", "Job revenue"], 32);
  const startIdx = findHeaderCol(headers, ["Start date", "Date job will start"], 37);
  const endIdx = findHeaderCol(headers, ["End date", "Date job will end"], 38);
  const likelIdx = findHeaderCol(headers, ["% likel.", "Likelihood"], 39);

  const rows = [];
  for (let r = 1; r < pipeValues.length; r++) {
    const row = pipeValues[r] || [];
    const client = String(row[cIdx] ?? "").trim();
    const job = String(row[jIdx] ?? "").trim();
    const projectCode = String(row[idIdx] ?? "").trim();
    if (!client && !job && !projectCode) continue;
    const mappedJobUuid = jobUuidByRowNum instanceof Map ? (jobUuidByRowNum.get(r + 1) || null) : null;
    rows.push({
      rowNum: r + 1,
      ...(mappedJobUuid ? { jobUuid: mappedJobUuid } : {}),
      client,
      job,
      projectCode,
      revenue: revIdx !== -1 ? (row[revIdx] ?? "") : "",
      startDate: startIdx !== -1 ? (row[startIdx] ?? "") : "",
      endDate: endIdx !== -1 ? (row[endIdx] ?? "") : "",
      likelihood: likelIdx !== -1 ? (row[likelIdx] ?? "") : "",
    });
  }
  return { codeColIdx: idIdx, rows };
}

function formatPreviewRow(deal) {
  return {
    client: deal.client || "",
    job: deal.job || "",
    projectCode: deal.projectCode || "",
    rowNum: deal.rowNum || null,
    ...(deal.jobUuid ? { jobUuid: deal.jobUuid } : {}),
    revenue: parseComparableNumber(deal.revenue),
    startDate: parseComparableDateYmd(deal.startDate),
    endDate: parseComparableDateYmd(deal.endDate),
    likelihood: parseComparableLikelihood(deal.likelihood),
  };
}

export async function scanBlankCodePipelineMatches({ clientName, masterSheetId }) {
  const rawMasterId = unwrapSheetId(extractSheetIdFromUrl(masterSheetId) || masterSheetId);
  if (rawMasterId === "__INVALID_WS_TOKEN__") {
    throw new Error("Invalid workspace token");
  }
  const supaCtx = await resolveSupabaseSheetContext({ clientName, spreadsheetId: rawMasterId });
  const cleanClientName = supaCtx?.clientName || clientName;
  let cleanMasterId = supaCtx?.masterSheetId || (rawMasterId && rawMasterId !== "__INVALID_WS_TOKEN__" ? rawMasterId : "");

  const isRelMaster = Boolean(
    supaCtx?.clientId &&
    (supaCtx.masterMode === "supabase" ||
      supaCtx.masterReadMode === "relational" ||
      supaCtx.gridStorageRetired ||
      supaCtx.phase9CalcMode === "pure_relational")
  );
  const isRelJobs = Boolean(
    supaCtx?.clientId &&
    (supaCtx.jobsReadMode === "relational" ||
      supaCtx.clientMode === "supabase" ||
      supaCtx.gridStorageRetired ||
      supaCtx.phase9CalcMode === "pure_relational")
  );

  let sheets = null;
  const ensureSheets = async () => {
    if (!sheets) sheets = await getSheetsClient();
    return sheets;
  };

  if (!cleanMasterId && !(isRelMaster && supaCtx?.clientId)) {
    cleanMasterId = await resolveMasterSheetIdByClientName(await ensureSheets(), cleanClientName);
  }
  if (!cleanMasterId && !(isRelMaster && supaCtx?.clientId)) {
    throw new Error(`Could not resolve workspace configuration for "${cleanClientName}".`);
  }

  let crmTool = "None";
  let crmDrives = "NA";
  let crmListMappedHeaders = [];
  let dataFromCrmRows = [];
  let crmCompRows = [];
  let cleanClientId = supaCtx?.clientSheetId || "";

  if (isRelMaster) {
    const [tki, masterBundle] = await Promise.all([
      loadTenantKeyInfo(supaCtx.clientId).catch(() => null),
      preloadClientRelationalMasterBundle(supaCtx, { source: "db", tabs: ["DataFromCRM", "CRMList", "CRMComp"] }),
    ]);
    crmTool = String(tki?.crm_tool || "").trim() || "None";
    crmDrives = String(tki?.crm_drives || "").trim() || "NA";
    const [dfcGrid, crmListGrid, crmCompGrid] = await Promise.all([
      reconstructRelationalMasterTabFromBundle(masterBundle, "DataFromCRM", supaCtx),
      reconstructRelationalMasterTabFromBundle(masterBundle, "CRMList", supaCtx),
      reconstructRelationalMasterTabFromBundle(masterBundle, "CRMComp", supaCtx),
    ]);
    dataFromCrmRows = Array.isArray(dfcGrid) ? dfcGrid : [];
    crmListMappedHeaders = Array.isArray(crmListGrid?.[1]) ? crmListGrid[1].slice(27, 40) : [];
    crmCompRows = Array.isArray(crmCompGrid)
      ? crmCompGrid.slice(4).map((r) => (Array.isArray(r) ? r.slice(0, 13) : []))
      : [];
  } else {
    const activeSheets = await ensureSheets();
    const masterResp = await withRetry(() =>
      activeSheets.spreadsheets.values.batchGet({
        spreadsheetId: cleanMasterId,
        valueRenderOption: "UNFORMATTED_VALUE",
        ranges: [
          "KeyInfo!Q8:X45",
          "CRMList!AB2:AN2",
          "DataFromCRM!A1:ZZ500",
          "CRMComp!A5:M500",
        ],
      })
    );
    const vRanges = masterResp.data?.valueRanges || [];
    const kiRows = vRanges[0]?.values || [];
    crmTool = String(kiRows[0]?.[0] || "").trim() || "None"; // KeyInfo!Q8
    crmDrives = String(kiRows[1]?.[0] || "").trim() || "NA"; // KeyInfo!Q9
    const clientSheetUrlOrId = String(kiRows[20]?.[7] || "").trim(); // KeyInfo!X28
    cleanClientId = cleanClientId || extractSheetIdFromUrl(clientSheetUrlOrId) || clientSheetUrlOrId;
    crmListMappedHeaders = vRanges[1]?.values?.[0] || [];
    dataFromCrmRows = vRanges[2]?.values || [];
    crmCompRows = vRanges[3]?.values || [];
  }

  if (!cleanClientId && !(isRelJobs && supaCtx?.clientId)) {
    throw new Error(`Could not locate Client dashboard workspace for "${cleanClientName}".`);
  }

  let rawPipeGrid = [];
  const jobUuidByRowNum = new Map();
  if (isRelJobs) {
    const jobsBundle = await preloadClientRelationalJobsBundle(supaCtx, { source: "db" });
    rawPipeGrid =
      supaCtx?.stage1ReadMode === "pure_entity"
        ? buildCompatRowArrayFromTypedRecords(
          buildTypedJobReadRecordsFromBundle(jobsBundle, "Pipeline", { maxColLimit: 107 })
        )
        : buildRelationalFormattedTabRowsFromBundle(jobsBundle, "Pipeline")?.rows || [];
    const tabMap = jobsBundle?.relLookup?.jobsByTabAndRow;
    if (tabMap instanceof Map) {
      for (const [k, j] of tabMap.entries()) {
        if (String(k).startsWith("pipeline:") && j?.id) {
          const rn = parseInt(String(k).slice(9), 10);
          if (Number.isInteger(rn) && rn >= 2) jobUuidByRowNum.set(rn, j.id);
        }
      }
    }
  } else {
    const activeSheets = await ensureSheets();
    const pipeResp = await withRetry(() =>
      activeSheets.spreadsheets.values.get({
        spreadsheetId: cleanClientId,
        range: "Pipeline!A1:DP2000",
        valueRenderOption: "UNFORMATTED_VALUE",
      })
    );
    rawPipeGrid = pipeResp.data?.values || [];
  }

  const crmDeals = extractCrmDeals({
    crmCompRows,
    dataFromCrmRows,
    crmListMappedHeaders,
  });

  const { rows: pipelineRows } = extractPipelineRows(rawPipeGrid, jobUuidByRowNum);
  const result = findBlankCodePipelineMatches({ crmDeals, pipelineRows });

  const blankCodePipelineOptions = pipelineRows
    .filter((r) => !String(r.projectCode || "").trim() && (r.client || r.job))
    .map(formatPreviewRow);

  return {
    success: true,
    clientName: cleanClientName,
    masterMode: supaCtx?.masterMode || "sheet",
    crmTool,
    crmDrives,
    crmDealsCount: crmDeals.length,
    blankCodePipelineCount: result.eligiblePipeCount,
    alreadyLinkedCount: result.alreadyLinked.length,
    clearMatches: result.clearMatches.map((m) => ({
      crmDeal: formatPreviewRow(m.crmDeal),
      pipelineRow: formatPreviewRow(m.pipelineRow),
      score: m.score,
      confidence: m.confidence,
      reasons: m.reasons,
    })),
    possibleMatches: result.possibleMatches.map((m) => ({
      crmDeal: formatPreviewRow(m.crmDeal),
      pipelineRow: formatPreviewRow(m.pipelineRow),
      score: m.score,
      confidence: m.confidence,
      reasons: m.reasons,
    })),
    unmatchedCrmDeals: result.unmatchedCrmDeals.map(formatPreviewRow),
    blankCodePipelineOptions,
  };
}

export async function applyBlankCodePipelineMatches({
  clientName,
  masterSheetId,
  matches = [],
  userEmail = "Admin",
}) {
  if (!Array.isArray(matches) || matches.length === 0) {
    throw new Error("No matches were selected to apply.");
  }
  if (matches.length > 500) {
    throw new Error("Too many pipeline matches in a single request (max 500).");
  }

  let sheets = null;
  const ensureSheets = async () => {
    if (!sheets) sheets = await getSheetsClient();
    return sheets;
  };
  const rawMasterId = unwrapSheetId(extractSheetIdFromUrl(masterSheetId) || masterSheetId);
  if (rawMasterId === "__INVALID_WS_TOKEN__") {
    throw new Error("Invalid workspace token");
  }
  const supaCtx = await resolveSupabaseSheetContext({ clientName, spreadsheetId: rawMasterId });
  const cleanClientName = supaCtx?.clientName || clientName;
  let cleanMasterId = supaCtx?.masterSheetId || (rawMasterId && rawMasterId !== "__INVALID_WS_TOKEN__" ? rawMasterId : "");
  if (!cleanMasterId && !supaCtx?.clientId) {
    cleanMasterId = await resolveMasterSheetIdByClientName(await ensureSheets(), cleanClientName);
  }
  let cleanClientId = supaCtx?.clientSheetId || "";
  if (!cleanClientId && cleanMasterId && !cleanMasterId.startsWith("sb-")) {
    const activeSheets = await ensureSheets();
    const kiResp = await withRetry(() =>
      activeSheets.spreadsheets.values.get({
        spreadsheetId: cleanMasterId,
        range: "KeyInfo!X28",
      })
    );
    cleanClientId =
      extractSheetIdFromUrl(kiResp.data?.values?.[0]?.[0] || "") ||
      String(kiResp.data?.values?.[0]?.[0] || "").trim();
  }

  if (!cleanClientId && !supaCtx?.clientId) {
    throw new Error(`Could not resolve workspace ID for "${cleanClientName}".`);
  }

  let appliedCount = 0;
  let skipped = [];

  const directRes = await applyBlankCodePipelineMatchesDirect({
    clientSheetId: cleanClientId || null,
    clientId: supaCtx?.clientId || null,
    clientName: cleanClientName,
    matches,
  });

  if (directRes?.handled) {
    appliedCount = directRes.appliedCount || 0;
    skipped = directRes.skipped || [];
  } else {
    const activeSheets = await ensureSheets();
    const pipeCheckResp = await withRetry(() =>
      activeSheets.spreadsheets.values.get({
        spreadsheetId: cleanClientId,
        range: "Pipeline!A1:F2000",
        valueRenderOption: "UNFORMATTED_VALUE",
      })
    );
    const pipeVals = pipeCheckResp.data?.values || [];
    const pipeHeaders = pipeVals[0] || [];
    const codeColIdx = findHeaderCol(pipeHeaders, ["Project code", "Code", "Job ID"], 2);
    const codeColLetter = colIndexToLetter(codeColIdx);

    const updates = [];
    const seenRows = new Set();
    const seenCodes = new Set();

    const maxAllowedRow = Math.min(5000, Math.max(pipeVals.length + 50, 200));

    for (const item of matches) {
      const rowNum = parseInt(item?.pipelineRow, 10);
      const projectCode = String(item?.projectCode || "").trim();
      if (!Number.isInteger(rowNum) || rowNum < 2 || rowNum > maxAllowedRow || !projectCode) continue;
      if (seenRows.has(rowNum) || seenCodes.has(projectCode.toUpperCase())) {
        skipped.push({ rowNum, projectCode, reason: "Duplicate selection in request" });
        continue;
      }

      const existingCode = String(pipeVals[rowNum - 1]?.[codeColIdx] ?? "").trim();
      if (existingCode) {
        skipped.push({ rowNum, projectCode, reason: `Row already has code "${existingCode}"` });
        continue;
      }

      seenRows.add(rowNum);
      seenCodes.add(projectCode.toUpperCase());
      updates.push({
        range: `Pipeline!${codeColLetter}${rowNum}`,
        values: [[sanitizeFormulaInput(projectCode)]],
      });
    }

    appliedCount = updates.length;
    if (updates.length > 0) {
      await withRetry(() =>
        activeSheets.spreadsheets.values.batchUpdate({
          spreadsheetId: cleanClientId,
          requestBody: {
            valueInputOption: "RAW",
            data: updates,
          },
        })
      );
    }

    if (supaCtx?.masterMode === "supabase") {
      scheduleDeferredBgTask_(
        () =>
          recomputeClientComparisonsInSupabase(activeSheets, cleanClientName).catch((err) => {
            console.warn(`[crmPipelineMatchService] Supabase recompute warning for ${cleanClientName}:`, err.message);
          }),
        350
      );
    }
  }

  await invalidatePmaClientCache(cleanClientId, supaCtx?.masterSheetId || cleanMasterId || null, ["jobs", "views"]).catch(() => { });

  const supaControlPlane = await isSupabaseControlPlaneActive().catch(() => false);
  const logSheets = supaControlPlane ? null : await ensureSheets();

  await updateClientChecklistTask(logSheets, {
    clientName: cleanClientName,
    taskId: "p4_review_crm",
    isCompleted: true,
    metadata: `Linked ${appliedCount} existing Pipeline job(s)`,
    userEmail,
  }).catch(() => { });

  await logPmaActivity(logSheets, {
    clientName: cleanClientName,
    category: "SETUP",
    action: "CRM_PIPELINE_CODES_LINKED",
    summary: `Linked ${appliedCount} existing Pipeline job(s) to CRM Project codes for ${cleanClientName}`,
    details: { appliedCount, skipped },
    userEmail,
  }).catch(() => { });

  return {
    success: true,
    clientName: cleanClientName,
    appliedCount,
    skipped,
  };
}
