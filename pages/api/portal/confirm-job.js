import { resolveZeroSafeDaysToPay } from "../../../utils/daysToPayHelpers.js";
import { installSheetIdBoundary } from "../../../services/sheetTokenService.js";
import { resolveLiveSessionUser, checkRateLimit, getTrustedClientIp } from "../../../services/authService.js";
import { getSheetsClient, withRetry } from "../../../services/sheetsClient.js";
import { resolveAuthorizedApiTenant, sanitizeJobSlice, escapeJobSliceTextColsForSheet, isReadOnlySession } from "../../../services/userPermissions.js";
import { assertClientPortalLive } from "../../../services/setupService.js";
import { redisClient } from "../../../services/redisClient.js";
import { memoryCache, invalidatePmaClientCache } from "../../../services/cacheService.js";
import { logPulseActivity } from "../../../services/pulseLogger.js";
import {
  hasActiveCrmIntegration,
  isCrmDrivenTab,
  getCrmDisplayName,
  isPlaceholderInvoice,
  NO_END_DATE_SHEET_VALUE,
  isNoEndDateSentinel,
  isJobCostingStyle,
  isJobCostingColJLikelihoodFormula,
  rewriteRowFormulasToTargetRow,
  assertTrustedOrigin,
  sanitizeSpreadsheetTerms,
  parseVariableRetainerTag,
  resolveEditableJobSheetMeta,
  isContiguousJobChildRow,
} from "../../../utils/helpers.js";
import { buildRetainerChildRowsWritePlan, createVariableRetainerSeries_ } from "../../../services/retainers.js";
import { getToleranceValues } from "../../../services/sharedHelpers.js";
import { resolveMasterSheetIdForClient_ } from "../../../services/workspaces.js";
import { flushImmediateAndScheduleBackgroundClientRecomputes } from "../../../services/masterEngineService.js";
import { resolveAuthoritativeJobAnchor, getClientRelationalJobsLookup, getRecentReconciledJobUuid } from "../../../services/relationalJobsService.js";
import { relinkNotesForJobChange } from "../../../services/pulseNotesService.js";
import { confirmPortalJobDirect } from "../../../services/relationalPortalJobsService.js";
import { canUserOverrideCrm } from "../../../utils/crmSyncPermissions.js";
import { buildJobNoteKey, buildJobNoteLabel } from "../../../utils/pulseNotesKeys.js";

function colToLetter(colIndex) {
  let temp, letter = "";
  let c = colIndex + 1;
  while (c > 0) {
    temp = (c - 1) % 26;
    letter = String.fromCharCode(65 + temp) + letter;
    c = Math.floor((c - temp - 1) / 26);
  }
  return letter;
}

export default async function handler(req, res) {
  if (req.method !== "POST") {
    return res.status(405).json({ success: false, error: "Method not allowed. Use POST." });
  }
  if (!assertTrustedOrigin(req, res)) return;

  const sessionUser = await resolveLiveSessionUser(req, res);
  if (!sessionUser) {
    return res.status(401).json({ success: false, error: "Unauthorized: Active session required" });
  }

  installSheetIdBoundary(req, res, sessionUser);
  if (isReadOnlySession(sessionUser)) {
    return res.status(403).json({
      success: false,
      error: "Pulse is read-only when logged in with a one-time password.",
    });
  }

  const rl = await checkRateLimit("portal-confirm-job", sessionUser.email || getTrustedClientIp(req), 40, 60);
  if (!rl.allowed) {
    return res.status(429).json({ success: false, error: "Too many requests. Please wait a moment and try again." });
  }

  const { clientId: reqClientId = "", clientSheetId: rawClientSheetId = "", clientName, pipelineRow, jobUuid } = req.body || {};

  const isPortalAdmin = Boolean(!sessionUser?.isReadOnly && (sessionUser?.isAdmin || sessionUser?.role === "Admin"));
  const canOverrideCrm = canUserOverrideCrm(sessionUser);
  const allowAdminCrmOverride = Boolean((canOverrideCrm || isPortalAdmin) && req.body?.crmOverride === true);
  const crmOverrideNote = String(req.body?.crmOverrideNote || "").slice(0, 300);
  const parsedPRow = parseInt(pipelineRow, 10);
  if ((!String(reqClientId || "").trim() && !String(rawClientSheetId || "").trim()) || (!jobUuid && (isNaN(parsedPRow) || parsedPRow < 2))) {
    return res.status(400).json({
      success: false,
      error: isPortalAdmin ? "Valid clientId and jobUuid/pipelineRow are required" : "Missing required job identifier.",
    });
  }

  let didFlushImmediate = false;
  let flushClientName = "";
  let sheets = null;
  const ensureSheets = async () => {
    if (!sheets) sheets = await getSheetsClient();
    return sheets;
  };
  try {
    // Universal Fail-Closed Authorization Guard: Supabase-first, defer getSheetsClient() to fallback
    let auth = await resolveAuthorizedApiTenant(sessionUser, {
      clientId: reqClientId,
      clientSheetId: rawClientSheetId,
      clientName,
      sheets: null,
    });
    if (!auth.authorized && auth.status === 403) {
      auth = await resolveAuthorizedApiTenant(sessionUser, {
        clientId: reqClientId,
        clientSheetId: rawClientSheetId,
        clientName,
        sheets: await ensureSheets(),
      });
    }
    if (!auth.authorized) {
      return res.status(auth.status || 403).json({
        success: false,
        error: isPortalAdmin ? auth.error : sanitizeSpreadsheetTerms(auth.error || "Access denied."),
      });
    }
    const clientSheetId = auth.clientSheetId;
    const verifiedClientName = auth.clientName;
    flushClientName = verifiedClientName || "";
    const liveGate = await assertClientPortalLive(sessionUser, verifiedClientName, res);
    if (!liveGate.allowed) return;

    const directConfRes = await confirmPortalJobDirect({
      clientSheetId,
      clientName: verifiedClientName || clientName || "",
      pipelineRow: !isNaN(parsedPRow) && parsedPRow >= 2 ? parsedPRow : null,
      jobUuid: jobUuid || null,
      isAdmin: isPortalAdmin,
      canOverrideCrm,
      crmOverride: allowAdminCrmOverride,
      crmOverrideNote,
      userEmail: sessionUser.email || "",
      userRole: sessionUser.role || (isPortalAdmin ? "Admin" : ""),
    });
    if (directConfRes?.handled) {
      const confRes = /** @type {any} */ (directConfRes);
      if (!confRes.success) {
        const rawErr = confRes.error || "Failed to confirm job";
        return res.status(confRes.statusCode || 400).json({
          success: false,
          error: isPortalAdmin ? rawErr : sanitizeSpreadsheetTerms(rawErr),
        });
      }
      didFlushImmediate = true;
      await invalidatePmaClientCache(
        clientSheetId,
        confRes.masterSheetId || null,
        ["jobs", "invoices", "outgoings", "retainers", "cash", "views"]
      ).catch(() => { });
      if (!confRes.isVariableRetainer) {
        logPulseActivity(sheets, {
          clientName: confRes.clientName || verifiedClientName || clientName || confRes.parentClient || "Client",
          category: "JOB",
          action: "JOB_CONFIRMED",
          summary: `Confirmed job: "${confRes.parentJobName || "Job"}"${confRes.pipelineRow && confRes.confirmedRow ? ` (Pipeline row ${confRes.pipelineRow} → Confirmed row ${confRes.confirmedRow})` : ""}${confRes.crmOverrideUsed ? " (CRM override)" : ""}`,
          details: {
            jobName: confRes.parentJobName,
            client: confRes.parentClient,
            pipelineRow: confRes.pipelineRow,
            confirmedRow: confRes.confirmedRow,
            childRowsCount: (confRes.childRows || []).length,
            ...(confRes.crmOverrideUsed ? { crmOverride: true, ...(isPortalAdmin ? { adminCrmOverride: true } : {}) } : {}),
          },
          user: sessionUser.name || sessionUser.email,
        }).catch((logErr) => console.warn("⚠️ Failed to log confirm-job activity:", logErr.message));
      }
      return res.status(200).json({
        success: true,
        ...(isPortalAdmin ? { confirmedRow: confRes.confirmedRow, childRows: confRes.childRows || [] } : {}),
        ...(confRes.confirmedJobUuid ? { confirmedJobUuid: confRes.confirmedJobUuid } : {}),
        ...(confRes.isVariableRetainer ? { isVariableRetainer: true } : {}),
        backgroundProvisioning: false,
        message: isPortalAdmin ? (confRes.message || "Successfully confirmed job") : sanitizeSpreadsheetTerms(confRes.message || "Successfully confirmed job"),
      });
    }

    const [relationalAnchor, metaResp] = await Promise.all([
      resolveAuthoritativeJobAnchor({
        spreadsheetId: clientSheetId,
        clientName: verifiedClientName,
        jobUuid,
        expectedTabName: "Pipeline",
        fallbackRowNum: !isNaN(parsedPRow) && parsedPRow >= 2 ? parsedPRow : null,
      }),
      ensureSheets().then((s) => withRetry(() =>
        s.spreadsheets.get({
          spreadsheetId: clientSheetId,
          fields: "sheets(properties,rowGroups)",
        })
      )),
    ]);
    const pRow = relationalAnchor?.rowNum;
    if (isNaN(pRow) || pRow < 2) {
      return res.status(400).json({
        success: false,
        error: isPortalAdmin ? "Valid clientSheetId and pipelineRow (>= 2) are required" : "Missing required job identifier.",
      });
    }

    // 1. Get sheet metadata
    const sheetMetaList = metaResp.data?.sheets || [];
    const pipelineSheetObj = resolveEditableJobSheetMeta(sheetMetaList, "pipeline");
    const confirmedSheetObj = resolveEditableJobSheetMeta(sheetMetaList, "confirmed");

    if (!pipelineSheetObj || !confirmedSheetObj) {
      throw new Error("Could not find Pipeline or Confirmed sheets in the spreadsheet");
    }

    const pipelineSheetName = pipelineSheetObj.properties.title;
    const confirmedSheetName = confirmedSheetObj.properties.title;
    const confirmedSheetId = confirmedSheetObj.properties.sheetId;

    const anchorRowSet = new Set(
      Array.isArray(relationalAnchor?.rowNums)
        ? relationalAnchor.rowNums.map((n) => Number(n)).filter((n) => Number.isFinite(n) && n >= 2)
        : []
    );
    const fetchEndRow = Math.max(
      pRow + 60,
      ...(anchorRowSet.size > 0 ? Array.from(anchorRowSet) : [pRow])
    );

    // 2. Read parent + potential child rows from Pipeline, Pipeline headers, and Confirmed rows in parallel
    const [pipelineWindowResp, confDataResp, pHeaderResp] = await Promise.all([
      withRetry(() =>
        sheets.spreadsheets.values.get({
          spreadsheetId: clientSheetId,
          range: `${pipelineSheetName}!A${pRow}:DH${fetchEndRow}`,
          valueRenderOption: "FORMULA",
        })
      ),
      withRetry(() =>
        sheets.spreadsheets.values.get({
          spreadsheetId: clientSheetId,
          range: `${confirmedSheetName}!A:BJ`,
          valueRenderOption: "FORMATTED_VALUE",
        })
      ),
      withRetry(() =>
        sheets.spreadsheets.values.get({
          spreadsheetId: clientSheetId,
          range: `${pipelineSheetName}!1:1`,
          valueRenderOption: "FORMATTED_VALUE",
        })
      ).catch(() => null),
    ]);
    const pipelineWindowRows = pipelineWindowResp.data?.values || [];
    const parentData = pipelineWindowRows[0] || [];
    const parentClient = String(parentData[0] ?? "").trim();
    const parentJobName = String(parentData[1] ?? "").trim();

    if (!parentClient && !parentJobName) {
      throw new Error(`Pipeline row ${pRow} does not contain client or job name`);
    }

    // Guard: Prevent manual promotion of CRM-originated pipeline deals (unless unlocked by admin)
    let legacyCrmOverrideUsed = false;
    const parentProjectCode = String(parentData[2] ?? "").trim();
    if (parentProjectCode) {
      let crmTool = "None";
      let crmDrives = "NA";
      try {
        const kiResp = await withRetry(() =>
          sheets.spreadsheets.values.get({
            spreadsheetId: clientSheetId,
            range: "KeyInfo!Q8:Q9",
            valueRenderOption: "FORMATTED_VALUE",
          })
        );
        const kiRows = kiResp.data?.values || [];
        if (kiRows[0]?.[0]) crmTool = String(kiRows[0][0]).trim();
        if (kiRows[1]?.[0]) crmDrives = String(kiRows[1][0]).trim();
      } catch (kiErr) {
        if (redisClient?.isOpen && verifiedClientName) {
          try {
            const normKey = String(verifiedClientName).trim().toLowerCase().replace(/[^a-z0-9_-]/g, "_");
            const rawCfg = await redisClient.get(`pulse:setup:${normKey}`);
            if (rawCfg) {
              const parsed = JSON.parse(rawCfg);
              if (parsed.crmTool) crmTool = parsed.crmTool;
              if (parsed.crmDrives) crmDrives = parsed.crmDrives;
            }
          } catch (e) { }
        }
      }

      if (hasActiveCrmIntegration(crmTool) && isCrmDrivenTab("pipeline", crmDrives)) {
        if (allowAdminCrmOverride) {
          legacyCrmOverrideUsed = true;
        } else {
          return res.status(400).json({
            success: false,
            error: `Cannot manually promote a CRM pipeline deal. Please update the deal status directly in ${getCrmDisplayName(crmTool)}.`,
          });
        }
      }
    }

    // 3. Find child rows in Pipeline (from already-loaded window)
    const allConfRows = confDataResp.data?.values || [];
    const isJobCosting = isJobCostingStyle({ headers: allConfRows[0] });
    const pipeIsJobCosting = isJobCostingStyle({ headers: pHeaderResp?.data?.values?.[0] || allConfRows[0] });
    const childRows = [];
    const childRowsData = [];
    const nextRows = pipelineWindowRows.slice(1);

    for (let i = 0; i < nextRows.length; i++) {
      const r = nextRows[i] || [];
      const candidateRowNum = pRow + 1 + i;
      if (
        isContiguousJobChildRow({
          row: r,
          candidateRowNum,
          parentClient,
          parentJobName,
          isConfirmedTab: false,
          isJobCosting: pipeIsJobCosting,
          anchorRowSet,
        })
      ) {
        childRows.push(candidateRowNum);
        childRowsData.push(r);
      } else {
        break;
      }
    }

    const totalRowsNeeded = 1 + childRows.length;

    // 4. Find last job row in Confirmed sheet
    let lastJobRow = 1;
    for (let r = allConfRows.length - 1; r >= 0; r--) {
      const rowData = allConfRows[r] || [];
      const hasDataA = rowData.slice(0, 39).some((v) => v !== undefined && String(v).trim() !== "");
      const hasDataB = rowData.slice(41, 62).some((v) => v !== undefined && String(v).trim() !== "");
      if (hasDataA || hasDataB) {
        lastJobRow = Math.max(lastJobRow, r + 1);
        break;
      }
    }

    const isRetainer = String(parentData[35] || "").trim().toLowerCase().includes("retainer");
    const varRetMeta = isRetainer ? parseVariableRetainerTag(parentData[30]) : null;
    if (varRetMeta) {
      const parseNum = (v) => parseFloat(String(v ?? "").replace(/[£$€,\s]/g, "")) || 0;
      const initialInvoices = [];
      for (const base of [41, 48, 55]) {
        const amt = parentData[base];
        const ref = String(parentData[base + 1] || "").trim();
        const sent = parentData[base + 2];
        const days = parentData[base + 3];
        const st = String(parentData[base + 4] || "").trim();
        if (ref && !isPlaceholderInvoice(ref, st)) {
          initialInvoices.push({ amount: amt, ref, sendDate: sent, days, status: st });
        }
      }
      const varRes = await createVariableRetainerSeries_(sheets, {
        clientSheetId,
        clientName: verifiedClientName || clientName || "",
        client: parentClient,
        jobName: varRetMeta.seriesName || parentJobName,
        projectCode: parentProjectCode,
        leadSource: String(parentData[4] || "").trim(),
        productLine: String(parentData[36] || "").trim(),
        baseRevenue: varRetMeta.baseRev || parseNum(parentData[32]),
        baseDirectCosts: varRetMeta.baseDC || parseNum(parentData[33]),
        vat: String(parentData[34] || "Yes").trim(),
        startDate: parentData[37] || (isJobCosting ? parentData[5] : ""),
        endDate: varRetMeta.endDate || parentData[38] || (isJobCosting ? parentData[6] : ""),
        noEndDate: varRetMeta.noEndDate,
        invoiceSendDay: varRetMeta.sendDay,
        initialInvoices,
        setDateConf: true,
      });
      if (!varRes.success) {
        const rawErr = varRes.error || "Failed to confirm variable retainer";
        return res.status(400).json({
          success: false,
          error: isPortalAdmin ? rawErr : sanitizeSpreadsheetTerms(rawErr),
        });
      }
      let likelihoodCol = "AN";
      let copiedStatusCol = "DD";
      const pHeaderRows = pHeaderResp?.data?.values || [];
      const hRow = pHeaderRows[0] || [];
      const lIdx = hRow.findIndex((h) => ["% likel.", "% likelihood", "% likely", "likelihood"].includes(String(h || "").trim().toLowerCase()));
      if (lIdx !== -1) likelihoodCol = colToLetter(lIdx);
      const cIdx = hRow.findIndex((h) => { const s = String(h || "").trim().toLowerCase(); return s.includes("copied") || s.includes("conf?"); });
      if (cIdx !== -1) copiedStatusCol = colToLetter(cIdx);

      const updateLikelihoodCol =
        isJobCosting && likelihoodCol === "AN" && isJobCostingColJLikelihoodFormula(parentData[39])
          ? "J"
          : likelihoodCol;

      await withRetry(() =>
        sheets.spreadsheets.values.batchUpdate({
          spreadsheetId: clientSheetId,
          _deferBackgroundRecompute: true,
          requestBody: {
            valueInputOption: "USER_ENTERED",
            data: [
              { range: `${pipelineSheetName}!${updateLikelihoodCol}${pRow}`, values: [["100%"]] },
              { range: `${pipelineSheetName}!${copiedStatusCol}${pRow}`, values: [["Yes"]] },
            ],
          },
        })
      );
      const confirmSbCtx = await resolveMasterSheetIdForClient_(sheets, clientSheetId, verifiedClientName || clientName || "").catch(() => null);
      await flushImmediateAndScheduleBackgroundClientRecomputes(sheets, verifiedClientName || clientName || "");
      didFlushImmediate = true;
      await invalidatePmaClientCache(clientSheetId, confirmSbCtx || null, ["jobs", "invoices", "outgoings", "retainers", "cash", "views"]).catch(() => { });
      return res.status(200).json({
        success: true,
        confirmedRow: varRes.firstRowNum,
        childRows: [],
        isVariableRetainer: true,
        backgroundProvisioning: false,
        message: "Successfully confirmed variable retainer",
      });
    }

    const shouldProvisionRetainer = isRetainer && childRowsData.length === 0;

    // Place new retainer parent row at lastJobRow + 1; keep existing placement for standard jobs
    const targetParentRow = shouldProvisionRetainer ? lastJobRow + 1 : lastJobRow + 2;

    // 5. Copy safe column ranges from Pipeline to Confirmed
    // Safe ranges: A:AM (1-39), AP:BH (42-60), BX:CR (76-96)
    // Formula columns (BI:BW revenue and CS:DC direct costs) are NEVER written to!
    const confirmedBatchData = [];

    // Parent row A:AM (cols 1-39, index 0-38)
    let parentA_AM = parentData.slice(0, 39);
    while (parentA_AM.length < 39) parentA_AM.push("");
    parentA_AM = rewriteRowFormulasToTargetRow(
      parentA_AM,
      pRow,
      targetParentRow,
      confirmedSheetName,
      isJobCosting,
      true
    ).slice(0, 39);
    // Set Date Confirmed (Column 4, index 3) to today's date formatted d-MMM-yy (e.g. 7-Aug-26)
    const now = new Date();
    const months = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"];
    const todayStr = `${now.getDate()}-${months[now.getMonth()]}-${String(now.getFullYear()).slice(-2)}`;
    parentA_AM[3] = todayStr;
    if (isRetainer) {
      if (!String(parentA_AM[38] || "").trim() || isNoEndDateSentinel(parentA_AM[38])) {
        parentA_AM[38] = NO_END_DATE_SHEET_VALUE;
      }
    }

    parentA_AM = escapeJobSliceTextColsForSheet(
      sanitizeJobSlice(parentA_AM, { isJobCosting, isPrimaryRange: true }),
      { rangeKind: "primary" }
    );

    confirmedBatchData.push({
      range: `${confirmedSheetName}!A${targetParentRow}:AM${targetParentRow}`,
      values: [parentA_AM],
    });

    // Col 40 (% likel., Col AN) is blank in Confirmed
    confirmedBatchData.push({
      range: `${confirmedSheetName}!AN${targetParentRow}`,
      values: [[""]],
    });

    // Extract any real invoices from Pipeline parent row if promoting a Retainer
    const initialRetainerInvoices = [];
    let hasQuarterlyPlaceholderOnPipe = false;
    if (shouldProvisionRetainer) {
      const slotBases = [41, 48, 55];
      for (const base of slotBases) {
        const amt = parentData[base];
        const ref = String(parentData[base + 1] || "").trim();
        const sent = parentData[base + 2];
        const days = parentData[base + 3];
        const st = String(parentData[base + 4] || "").trim();
        const rechgd = parentData[base + 5];
        const costMonth = parentData[base + 6];
        if (/^PLACE-INV-QTR/i.test(ref)) {
          hasQuarterlyPlaceholderOnPipe = true;
        }
        if (ref && !isPlaceholderInvoice(ref, st)) {
          initialRetainerInvoices.push({ amount: amt, ref, sendDate: sent, days, status: st, ofWhichRechgd: rechgd, costMonth });
        }
      }
    }

    // Parent row AP:BJ (cols 42-62, index 41-61)
    // For Retainers whose child rows are provisioned in background, keep parent AP:BJ empty
    const parentAP_BJ = escapeJobSliceTextColsForSheet(
      sanitizeJobSlice(shouldProvisionRetainer ? new Array(21).fill("") : parentData.slice(41, 62)),
      { rangeKind: "invoices" }
    );
    while (parentAP_BJ.length < 21) parentAP_BJ.push("");
    confirmedBatchData.push({
      range: `${confirmedSheetName}!AP${targetParentRow}:BJ${targetParentRow}`,
      values: [parentAP_BJ],
    });

    // Parent row BX:CR (cols 76-96, index 75-95)
    const parentBX_CR = escapeJobSliceTextColsForSheet(
      sanitizeJobSlice(parentData.slice(75, 96)),
      { rangeKind: "expenses" }
    );
    while (parentBX_CR.length < 21) parentBX_CR.push("");
    confirmedBatchData.push({
      range: `${confirmedSheetName}!BX${targetParentRow}:CR${targetParentRow}`,
      values: [parentBX_CR],
    });

    // 6. Copy child rows to Confirmed in safe ranges
    const confirmedChildRows = [];
    for (let i = 0; i < childRowsData.length; i++) {
      const targetChildRow = targetParentRow + 1 + i;
      const childData = childRowsData[i];

      let childA_AM = childData.slice(0, 39);
      while (childA_AM.length < 39) childA_AM.push("");
      // Child row inheritance
      childA_AM[0] = parentClient;
      childA_AM[1] = parentJobName;
      childA_AM[3] = "";
      if (isJobCosting) {
        for (const c of [5, 6, 7, 8, 9, 11, 15, 16, 17, 18, 19, 20, 21, 22, 23, 24, 25, 26, 27, 28, 29, 31, 32, 37, 38]) {
          childA_AM[c] = "";
        }
        childA_AM = rewriteRowFormulasToTargetRow(
          childA_AM,
          pRow + 1 + i,
          targetChildRow,
          confirmedSheetName,
          isJobCosting,
          false
        ).slice(0, 39);
      } else {
        childA_AM[32] = ""; // Blank revenue
        childA_AM[33] = ""; // Blank direct costs
      }

      confirmedBatchData.push({
        range: `${confirmedSheetName}!A${targetChildRow}:AM${targetChildRow}`,
        values: [escapeJobSliceTextColsForSheet(sanitizeJobSlice(childA_AM, { isJobCosting, isPrimaryRange: true }), { rangeKind: "primary" })],
      });

      confirmedBatchData.push({
        range: `${confirmedSheetName}!AN${targetChildRow}`,
        values: [[""]],
      });

      const childAP_BJ = escapeJobSliceTextColsForSheet(sanitizeJobSlice(childData.slice(41, 62)), { rangeKind: "invoices" });
      while (childAP_BJ.length < 21) childAP_BJ.push("");
      confirmedBatchData.push({
        range: `${confirmedSheetName}!AP${targetChildRow}:BJ${targetChildRow}`,
        values: [childAP_BJ],
      });

      const childBX_CR = escapeJobSliceTextColsForSheet(sanitizeJobSlice(childData.slice(75, 96)), { rangeKind: "expenses" });
      while (childBX_CR.length < 21) childBX_CR.push("");
      confirmedBatchData.push({
        range: `${confirmedSheetName}!BX${targetChildRow}:CR${targetChildRow}`,
        values: [childBX_CR],
      });

      confirmedChildRows.push(targetChildRow);
    }

    if (shouldProvisionRetainer) {
      let tolerance = null;
      try {
        const resolvedMasterId = await resolveMasterSheetIdForClient_(
          sheets,
          clientSheetId,
          verifiedClientName || clientName || ""
        );
        tolerance = await getToleranceValues(sheets, resolvedMasterId || clientSheetId);
      } catch (_) { }

      const retainerPlan = buildRetainerChildRowsWritePlan({
        parentRowNum: targetParentRow,
        client: parentClient,
        jobName: parentJobName,
        monthlyRevenue: parentData[32] || (isJobCosting ? parentData[8] : ""),
        vat: parentData[34] || "No",
        startDate: parentData[37] || (isJobCosting ? parentData[5] : ""),
        endDate: (parentA_AM[38] || (isJobCosting ? parentA_AM[6] : "")) || NO_END_DATE_SHEET_VALUE,
        invoiceFrequency: hasQuarterlyPlaceholderOnPipe ? "quarterly" : "monthly",
        b51TargetDay: tolerance?.retainerInvoiceDay || 28,
        defaultDaysToPay: resolveZeroSafeDaysToPay(tolerance?.defaultDaysToPay, 30),
        initialInvoices: initialRetainerInvoices,
        confirmedTabTitle: confirmedSheetName,
      });
      if (retainerPlan.writeData.length > 0) {
        confirmedBatchData.push(...retainerPlan.writeData);
        confirmedChildRows.push(...retainerPlan.childRowNums);
      }
    }

    // 7. Format Date Confirmed cell (Column D) and group child rows in Confirmed BEFORE values.batchUpdate
    // so structural spreadsheets.batchUpdate executes while the sheet is idle (<1s) rather than waiting
    // behind Google Sheets' 2-3 minute formula recalculation lock triggered by values.batchUpdate.
    try {
      /** @type {any[]} */
      const preWriteStructReqs = [
        {
          updateDimensionProperties: {
            range: {
              sheetId: confirmedSheetId,
              dimension: "ROWS",
              startIndex: targetParentRow - 1,
              endIndex: targetParentRow,
            },
            properties: { hiddenByUser: false },
            fields: "hiddenByUser",
          },
        },
        {
          repeatCell: {
            range: {
              sheetId: confirmedSheetId,
              startRowIndex: targetParentRow - 1,
              endRowIndex: targetParentRow,
              startColumnIndex: 3,
              endColumnIndex: 4,
            },
            cell: {
              userEnteredFormat: {
                numberFormat: {
                  type: "DATE",
                  pattern: "d-mmm-yy",
                },
                textFormat: {
                  italic: true,
                },
              },
            },
            fields: "userEnteredFormat.numberFormat,userEnteredFormat.textFormat.italic",
          },
        },
      ];

      if (confirmedChildRows.length > 0) {
        const childStartIndex = confirmedChildRows[0] - 1; // 0-based inclusive
        const childEndIndex = confirmedChildRows[confirmedChildRows.length - 1]; // 0-based exclusive
        const existingConfGroups = confirmedSheetObj.rowGroups || [];
        const overlappingGroups = existingConfGroups.filter(
          (g) => g.range && g.range.startIndex < childEndIndex && g.range.endIndex > childStartIndex
        );
        const exactMatch = overlappingGroups.find(
          (g) => g.range.startIndex === childStartIndex && g.range.endIndex === childEndIndex
        );

        if (!exactMatch) {
          for (const g of overlappingGroups) {
            preWriteStructReqs.push({
              deleteDimensionGroup: {
                range: {
                  sheetId: confirmedSheetId,
                  dimension: "ROWS",
                  startIndex: g.range.startIndex,
                  endIndex: g.range.endIndex,
                },
              },
            });
          }
          preWriteStructReqs.push({
            addDimensionGroup: {
              range: {
                sheetId: confirmedSheetId,
                dimension: "ROWS",
                startIndex: childStartIndex,
                endIndex: childEndIndex,
              },
            },
          });
          if (isRetainer) {
            preWriteStructReqs.push(
              {
                updateDimensionGroup: {
                  dimensionGroup: {
                    range: {
                      sheetId: confirmedSheetId,
                      dimension: "ROWS",
                      startIndex: childStartIndex,
                      endIndex: childEndIndex,
                    },
                    depth: 1,
                    collapsed: true,
                  },
                  fields: "collapsed",
                },
              },
              {
                updateDimensionProperties: {
                  range: {
                    sheetId: confirmedSheetId,
                    dimension: "ROWS",
                    startIndex: childStartIndex,
                    endIndex: childEndIndex,
                  },
                  properties: { hiddenByUser: true },
                  fields: "hiddenByUser",
                },
              }
            );
          } else {
            preWriteStructReqs.push({
              updateDimensionProperties: {
                range: {
                  sheetId: confirmedSheetId,
                  dimension: "ROWS",
                  startIndex: childStartIndex,
                  endIndex: childEndIndex,
                },
                properties: { hiddenByUser: false },
                fields: "hiddenByUser",
              },
            });
          }
        }
      }

      const activeSheets = await ensureSheets();
      await activeSheets.spreadsheets.batchUpdate(
        {
          spreadsheetId: clientSheetId,
          requestBody: { requests: preWriteStructReqs },
          _skipFormulaRecompute: true,
        },
        { timeout: 10000, retry: false }
      );
    } catch (structErr) {
      console.warn("⚠️ Pre-write formatting/grouping in Confirmed warning (non-fatal):", structErr.message);
    }

    // 8. Update Pipeline row: set % likelihood to 100% and Copied to Conf? to "Yes" in the same batchUpdate
    let likelihoodCol = "AN";
    let copiedStatusCol = "DD";
    try {
      const rows = pHeaderResp?.data?.values || [];
      const headerRow = rows[0] || [];
      const lIdx = headerRow.findIndex((h) => {
        const s = String(h || "").trim().toLowerCase();
        return s === "% likel." || s === "% likelihood" || s === "% likely" || s === "likelihood";
      });
      if (lIdx !== -1) {
        likelihoodCol = colToLetter(lIdx);
      }
      const cIdx = headerRow.findIndex((h) => {
        const s = String(h || "").trim().toLowerCase();
        return s.includes("copied") || s.includes("conf?");
      });
      if (cIdx !== -1) {
        copiedStatusCol = colToLetter(cIdx);
      }
    } catch (e) {
      console.warn("⚠️ Failed to detect pipeline header columns, falling back to AN & DD:", e.message);
    }

    const updateLikelihoodCol =
      isJobCosting && likelihoodCol === "AN" && isJobCostingColJLikelihoodFormula(parentData[39])
        ? "J"
        : likelihoodCol;

    confirmedBatchData.push(
      {
        range: `${pipelineSheetName}!${updateLikelihoodCol}${pRow}`,
        values: [["100%"]],
      },
      {
        range: `${pipelineSheetName}!${copiedStatusCol}${pRow}`,
        values: [["Yes"]],
      }
    );

    await withRetry(() =>
      sheets.spreadsheets.values.batchUpdate({
        spreadsheetId: clientSheetId,
        _deferBackgroundRecompute: true,
        requestBody: {
          valueInputOption: "USER_ENTERED",
          data: confirmedBatchData,
        },
      })
    );

    // 9. Flush immediate recomputes BEFORE invalidating caches so Portal/PMA reads reflect the promoted job immediately
    await flushImmediateAndScheduleBackgroundClientRecomputes(sheets, verifiedClientName || clientName || "");
    didFlushImmediate = true;

    // 10. Invalidate In-Memory and Redis caches across both Portal and PMA
    try {
      const confirmMasterId = await resolveMasterSheetIdForClient_(sheets, clientSheetId, verifiedClientName || clientName || "").catch(() => null);
      await invalidatePmaClientCache(clientSheetId, confirmMasterId || null, ["jobs", "invoices", "outgoings", "retainers", "cash", "views"]);
    } catch (cacheErr) {
      console.warn("⚠️ Cache invalidation warning:", cacheErr.message);
    }

    // 10. Log Activity (non-blocking)
    logPulseActivity(sheets, {
      clientName: verifiedClientName || clientName || parentClient || "Client",
      category: "JOB",
      action: "JOB_CONFIRMED",
      summary: `Confirmed job: "${parentJobName || "Job"}" (Pipeline row ${pRow} → Confirmed row ${targetParentRow})${legacyCrmOverrideUsed ? " (admin CRM override)" : ""}`,
      details: {
        jobName: parentJobName,
        client: parentClient,
        pipelineRow: pRow,
        confirmedRow: targetParentRow,
        childRowsCount: childRows.length,
        ...(legacyCrmOverrideUsed ? { adminCrmOverride: true } : {}),
      },
      user: sessionUser.name || sessionUser.email
    }).catch((logErr) => console.warn("⚠️ Failed to log confirm-job activity:", logErr.message));

    const movedJobKey = buildJobNoteKey({
      client: parentClient,
      jobName: parentJobName,
      projectCode: parentProjectCode,
      rowNumber: targetParentRow,
    });
    const prevPipelineJobKey = buildJobNoteKey({
      client: parentClient,
      jobName: parentJobName,
      projectCode: parentProjectCode,
      rowNumber: pRow,
    });
    relinkNotesForJobChange({
      clientName: verifiedClientName || clientName || parentClient || "",
      oldJobKey: prevPipelineJobKey,
      newJobKey: movedJobKey,
      newJobLabel: buildJobNoteLabel({ client: parentClient, jobName: parentJobName }),
    }).catch(() => { });

    let confirmedJobUuid = getRecentReconciledJobUuid(
      verifiedClientName || clientName || parentClient || "",
      confirmedSheetName,
      targetParentRow
    );
    if (!confirmedJobUuid && relationalAnchor?.isRelational) {
      try {
        const relLookup = await getClientRelationalJobsLookup(verifiedClientName || clientName || parentClient || "");
        confirmedJobUuid = relLookup?.jobsByTabAndRow?.get(`confirmed:${targetParentRow}`)?.id || null;
      } catch (_) { }
    }

    return res.status(200).json({
      success: true,
      ...(isPortalAdmin ? { confirmedRow: targetParentRow, childRows: confirmedChildRows } : {}),
      ...(confirmedJobUuid ? { confirmedJobUuid } : {}),
      backgroundProvisioning: false,
      message: "Successfully confirmed job",
    });
  } catch (err) {
    console.error("❌ /api/portal/confirm-job error:", err);
    const status = err?.statusCode || 500;
    return res.status(status).json({
      success: false,
      error: isPortalAdmin ? err.message : sanitizeSpreadsheetTerms(err.message || "Request failed.")
    });
  } finally {
    if (!didFlushImmediate && flushClientName) {
      await flushImmediateAndScheduleBackgroundClientRecomputes(null, flushClientName).catch(() => { });
    }
  }
}
