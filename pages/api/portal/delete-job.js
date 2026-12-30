import { installSheetIdBoundary } from "../../../services/sheetTokenService.js";
import { waitUntil } from "@vercel/functions";
import { resolveLiveSessionUser, checkRateLimit, getTrustedClientIp } from "../../../services/authService.js";
import { getSheetsClient, withRetry } from "../../../services/sheetsClient.js";
import { resolveAuthorizedApiTenant, isReadOnlySession } from "../../../services/userPermissions.js";
import { canUserOverrideCrm } from "../../../utils/crmSyncPermissions.js";
import { assertClientPortalLive } from "../../../services/setupService.js";
import { memoryCache, invalidatePmaClientCache } from "../../../services/cacheService.js";
import { logPulseActivity } from "../../../services/pulseLogger.js";
import {
  isPlaceholderInvoice,
  isPlaceholderExpense,
  isJobCostingStyle,
  buildJobRowClearAndRestorePlan,
  assertTrustedOrigin,
  sanitizeSpreadsheetTerms,
  parseVariableRetainerTag,
  resolveEditableJobSheetMeta,
  rowHasJobSlotData,
  isContiguousJobChildRow,
  hasActiveCrmIntegration,
  isCrmDrivenTab,
} from "../../../utils/helpers.js";
import { flushImmediateAndScheduleBackgroundClientRecomputes, resolveSupabaseSheetContext } from "../../../services/masterEngineService.js";
import { resolveAuthoritativeJobAnchor } from "../../../services/relationalJobsService.js";
import { deleteJobDirect, deleteVariableRetainerSeriesDirect } from "../../../services/relationalWorkspaceService.js";
import { reopenUnassignedAlertsInMemory } from "../../../services/alertState.js";
import { captureJobBookingSnapshot, captureVariableRetainerSeriesSnapshot, reconcileJobBookingOnDelete } from "../../../services/bookingAdjustmentsService.js";
import { getSupabaseAdmin } from "../../../services/supabaseClient.js";
import { loadTenantKeyInfo } from "../../../services/tenantKeyInfoService.js";

function normalizeNameKey(val) {
  return String(val ?? "").trim().toLowerCase();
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

  const rl = await checkRateLimit("portal-delete-job", sessionUser.email || getTrustedClientIp(req), 30, 60);
  if (!rl.allowed) {
    return res.status(429).json({ success: false, error: "Too many requests. Please wait a moment and try again." });
  }

  const {
    clientId: reqClientId = "",
    clientSheetId: rawClientSheetId = "",
    clientName,
    tabName,
    rowNumber,
    jobUuid,
    jobName,
    endClientName,
    isVariableRetainerSeries,
    seriesName,
    crmOverride = false,
    bookingOptions = null,
  } = req.body || {};

  const parsedRow = parseInt(rowNumber, 10);
  const requestedTab = String(tabName || "").trim().toLowerCase();
  if ((!String(reqClientId || "").trim() && !String(rawClientSheetId || "").trim()) || (requestedTab !== "confirmed" && requestedTab !== "pipeline")) {
    return res.status(400).json({ success: false, error: "Valid clientId and job status are required" });
  }
  if (!jobUuid && (isNaN(parsedRow) || parsedRow < 2)) {
    return res.status(400).json({ success: false, error: "Valid job identifier is required" });
  }

  let sheets = null;
  const ensureSheets = async () => {
    if (!sheets) sheets = await getSheetsClient();
    return sheets;
  };
  let verifiedClientName = "";
  let directHandled = false;
  const isPortalAdmin = Boolean(!sessionUser?.isReadOnly && (sessionUser?.isAdmin || sessionUser?.role === "Admin"));
  const allowAdminCrmOverride = Boolean(
    (isPortalAdmin || canUserOverrideCrm(sessionUser)) && !isReadOnlySession(sessionUser) && crmOverride === true
  );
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
    verifiedClientName = auth.clientName;
    const liveGate = await assertClientPortalLive(sessionUser, verifiedClientName, res);
    if (!liveGate.allowed) return;

    const expectedTabCanonical = requestedTab === "confirmed" ? "Confirmed" : "Pipeline";
    const delSb = getSupabaseAdmin();
    const delTki = auth?.clientId && expectedTabCanonical === "Confirmed"
      ? await loadTenantKeyInfo(auth.clientId, { supabase: delSb }).catch(() => ({}))
      : {};
    let resolvedJobUuidForBooking = jobUuid || null;
    if (!resolvedJobUuidForBooking && delSb && auth?.clientId && !isNaN(parsedRow) && parsedRow >= 2 && expectedTabCanonical === "Confirmed") {
      const { data: rowLookup } = await delSb
        .from("pulse_jobs")
        .select("id")
        .eq("client_id", auth.clientId)
        .eq("tab_type", "confirmed")
        .eq("sheet_row_num", parsedRow)
        .maybeSingle();
      if (rowLookup?.id) resolvedJobUuidForBooking = rowLookup.id;
    }
    let beforeDelBookingSnap = null;
    if (delSb && auth?.clientId && expectedTabCanonical === "Confirmed" && resolvedJobUuidForBooking) {
      if (Boolean(isVariableRetainerSeries)) {
        const { data: vrRow } = await delSb
          .from("pulse_jobs")
          .select("retainer_series_id")
          .eq("client_id", auth.clientId)
          .eq("id", resolvedJobUuidForBooking)
          .maybeSingle();
        if (vrRow?.retainer_series_id) {
          beforeDelBookingSnap = await captureVariableRetainerSeriesSnapshot(delSb, auth.clientId, vrRow.retainer_series_id, { tenantKeyInfo: delTki || {} }).catch(() => null);
        }
      }
      if (!beforeDelBookingSnap) {
        beforeDelBookingSnap = await captureJobBookingSnapshot(delSb, auth.clientId, resolvedJobUuidForBooking, { tenantKeyInfo: delTki || {} }).catch(() => null);
      }
    }
    if (!Boolean(isVariableRetainerSeries)) {
      const directDel = await deleteJobDirect({
        clientSheetId,
        clientName: verifiedClientName,
        targetTab: expectedTabCanonical,
        jobUuid: jobUuid || null,
        rowNum: !isNaN(parsedRow) && parsedRow >= 2 ? parsedRow : null,
        ...(allowAdminCrmOverride ? { checkCrmGuard: false } : { checkCrmGuard: true }),
        expectedEndClientName: endClientName || "",
        expectedJobName: jobName || "",
        sessionUser,
        sourceOrigin: "portal",
        bookingOptions,
      });
      if (directDel?.blockedByCrmGuard) {
        const rawBlocked = directDel.error || "Cannot delete a CRM-linked job directly.";
        return res.status(directDel.statusCode || 409).json({
          success: false,
          error: isPortalAdmin ? rawBlocked : sanitizeSpreadsheetTerms(rawBlocked),
        });
      }
      if (directDel?.statusCode && !directDel?.success) {
        const rawErr = directDel.error || "Could not delete job.";
        return res.status(directDel.statusCode).json({
          success: false,
          error: isPortalAdmin ? rawErr : sanitizeSpreadsheetTerms(rawErr),
        });
      }
      if (directDel?.handled) {
        directHandled = true;
        if (!directDel.bookingReconciled && beforeDelBookingSnap && delSb && auth?.clientId) {
          await reconcileJobBookingOnDelete({
            supabase: delSb,
            sbCtx: { clientId: auth.clientId, clientName: verifiedClientName, clientSheetId, masterSheetId: directDel.masterSheetId || "" },
            beforeSnapshot: beforeDelBookingSnap,
            tenantKeyInfo: delTki || {},
            sessionUser,
            sourceOrigin: "portal",
            bookingOptions,
          }).catch(() => {});
        }
        const delCacheKey = `deleted_job_rows:${clientSheetId}:${expectedTabCanonical.toLowerCase()}`;
        const prevDel = memoryCache.get(delCacheKey) || [];
        const newSigs = (directDel.rowsToClear || []).map(
          (r) => `${Number(r)}:${normalizeNameKey(directDel.endClient)}:${normalizeNameKey(directDel.jobName)}`
        );
        memoryCache.set(delCacheKey, Array.from(new Set([...prevDel, ...newSigs])), 15);

        await invalidatePmaClientCache(
          clientSheetId,
          directDel.masterSheetId || null,
          ["jobs", "invoices", "outgoings", "retainers", "cash", "views"]
        ).catch(() => { });

        if (expectedTabCanonical === "Confirmed" && (verifiedClientName || clientName)) {
          const delInvNos = (directDel.unassignedInvoices || []).map((u) => u?.invoiceNo).filter(Boolean);
          const delExpIds = (directDel.unassignedExpenses || []).map((u) => u?.appId).filter(Boolean);
          if (delInvNos.length > 0 || delExpIds.length > 0) {
            await reopenUnassignedAlertsInMemory(sheets, {
              clientName: verifiedClientName || clientName,
              clientSheetId,
              invoiceNos: delInvNos,
              expenseIds: delExpIds,
            }).catch(() => { });
          }
        }

        logPulseActivity(sheets, {
          clientName: verifiedClientName || clientName || directDel.endClient || "Client",
          category: "JOB",
          action: "JOB_DELETED",
          summary: `Deleted job "${directDel.endClient ? `${directDel.endClient} - ` : ""}${directDel.jobName || "Job"}" from ${expectedTabCanonical} (${directDel.clearedRowsCount} row(s))`,
          details: {
            jobName: directDel.jobName,
            endClientName: directDel.endClient,
            tabName: expectedTabCanonical,
            clearedRows: directDel.rowsToClear,
            jobUuid: directDel.jobUuid,
          },
          user: sessionUser.name || sessionUser.email,
        }).catch(() => { });

        return res.status(200).json({
          success: true,
          ...(isPortalAdmin ? { deletedRowNumber: directDel.deletedRowNumber } : {}),
          clearedRowsCount: directDel.clearedRowsCount,
          unassignedInvoices: isPortalAdmin
            ? directDel.unassignedInvoices
            : (Array.isArray(directDel.unassignedInvoices)
                ? directDel.unassignedInvoices.map(({ rowNum: _rn, slotNum: _sn, ...rest }) => rest)
                : []),
        });
      }
    } else if (Boolean(isVariableRetainerSeries) && requestedTab === "confirmed") {
      try {
        const directVarDel = await deleteVariableRetainerSeriesDirect({
          clientSheetId,
          clientName: verifiedClientName,
          jobUuid: jobUuid || null,
          rowNum: !isNaN(parsedRow) && parsedRow >= 2 ? parsedRow : null,
          seriesName: seriesName || jobName || "",
          endClientName: endClientName || "",
          ...(allowAdminCrmOverride ? { checkCrmGuard: false } : { checkCrmGuard: true }),
          sessionUser,
          sourceOrigin: "portal",
          bookingOptions,
        });
        if (directVarDel?.blockedByCrmGuard) {
          const rawBlocked = directVarDel.error || "Cannot delete a CRM-linked retainer directly.";
          return res.status(directVarDel.statusCode || 409).json({
            success: false,
            error: isPortalAdmin ? rawBlocked : sanitizeSpreadsheetTerms(rawBlocked),
          });
        }
        if (directVarDel?.handled) {
          directHandled = true;
          if (directVarDel.invalidSeries) {
            return res.status(400).json({ success: false, error: "Could not identify variable retainer series to delete." });
          }
          if (directVarDel.notFound) {
            return res.status(404).json({ success: false, error: "Variable retainer job not found." });
          }
          if (!directVarDel.bookingReconciled && beforeDelBookingSnap && delSb && auth?.clientId) {
            await reconcileJobBookingOnDelete({
              supabase: delSb,
              sbCtx: { clientId: auth.clientId, clientName: verifiedClientName, clientSheetId, masterSheetId: directVarDel.masterSheetId || "" },
              beforeSnapshot: beforeDelBookingSnap,
              tenantKeyInfo: delTki || {},
              sessionUser,
              sourceOrigin: "portal",
              bookingOptions,
            }).catch(() => {});
          }
          const delCacheKey = `deleted_job_rows:${clientSheetId}:${expectedTabCanonical.toLowerCase()}`;
          const prevDel = memoryCache.get(delCacheKey) || [];
          const newSigs = (directVarDel.rowsToClear || []).map(
            (r) => `${Number(r)}:${normalizeNameKey(directVarDel.endClient || endClientName)}:${normalizeNameKey(directVarDel.seriesName || seriesName || jobName)}`
          );
          memoryCache.set(delCacheKey, Array.from(new Set([...prevDel, ...newSigs])), 15);

          await invalidatePmaClientCache(
            clientSheetId,
            directVarDel.masterSheetId || null,
            ["jobs", "invoices", "outgoings", "retainers", "cash", "views"]
          ).catch(() => { });

          logPulseActivity(sheets, {
            clientName: verifiedClientName || clientName || directVarDel.endClient || "Client",
            category: "JOB",
            action: "JOB_DELETED",
            summary: `Deleted variable retainer "${directVarDel.seriesName || seriesName || jobName || "Job"}" (${directVarDel.clearedRowsCount} row(s))`,
            details: {
              jobName: directVarDel.seriesName || seriesName || jobName || "",
              endClientName: directVarDel.endClient || endClientName || "",
              tabName: "Confirmed",
              clearedRows: directVarDel.rowsToClear,
            },
            user: sessionUser.name || sessionUser.email,
          }).catch(() => { });

          return res.status(200).json({
            success: true,
            ...(isPortalAdmin ? { deletedRowNumber: directVarDel.rowsToClear?.[0] ?? (!isNaN(parsedRow) ? parsedRow : null) } : {}),
            clearedRowsCount: directVarDel.clearedRowsCount,
            unassignedInvoices: [],
          });
        }
      } catch (varErr) {
        if (varErr?.statusCode === 400) {
          return res.status(400).json({
            success: false,
            error: isPortalAdmin ? (varErr.detailError || varErr.message) : sanitizeSpreadsheetTerms(varErr.message),
          });
        }
        throw varErr;
      }
    }

    await ensureSheets();
    const metaResp = await withRetry(() =>
      sheets.spreadsheets.get({
        spreadsheetId: clientSheetId,
        fields: "sheets(properties.sheetId,properties.title,rowGroups)",
      })
    );
    const sheetMetaList = metaResp.data?.sheets || [];
    const targetSheetObj = resolveEditableJobSheetMeta(sheetMetaList, requestedTab);

    if (!targetSheetObj) {
      throw new Error(`Could not find ${requestedTab === "confirmed" ? "Confirmed" : "Pipeline"} tab in spreadsheet`);
    }

    const sheetName = targetSheetObj.properties.title;
    const sheetId = targetSheetObj.properties.sheetId;

    // Enforce CRM sync lock check in legacy sheet fallback path as well
    if (!allowAdminCrmOverride && auth?.clientId) {
      const legacyCrmTool = String(delTki?.crm_tool || "None").trim();
      const legacyCrmDrives = String(delTki?.crm_drives || "NA").trim();
      if (hasActiveCrmIntegration(legacyCrmTool) && isCrmDrivenTab(requestedTab, legacyCrmDrives)) {
        return res.status(409).json({
          success: false,
          error: isPortalAdmin
            ? `Cannot delete a CRM-linked job directly while ${legacyCrmTool} drives ${expectedTabCanonical}.`
            : `This job is synced from ${legacyCrmTool} and cannot be deleted directly.`,
        });
      }
    }

    // Branch A: Variable Retainer Series (clears all monthly series rows & children if no actuals exist)
    if (Boolean(isVariableRetainerSeries) && requestedTab === "confirmed") {
      const [relationalAnchor, resp] = await Promise.all([
        resolveAuthoritativeJobAnchor({
          spreadsheetId: clientSheetId,
          clientName: verifiedClientName,
          jobUuid,
          expectedTabName: expectedTabCanonical,
          fallbackRowNum: !isNaN(parsedRow) && parsedRow >= 2 ? parsedRow : null,
        }),
        withRetry(() =>
          sheets.spreadsheets.values.get({
            spreadsheetId: clientSheetId,
            range: `${sheetName}!A1:CR5000`,
            valueRenderOption: "UNFORMATTED_VALUE",
          })
        ),
      ]);
      const allRows = resp.data?.values || [];
      const resolvedAnchorNum = Number(relationalAnchor?.rowNum);
      const anchorRowNum =
        Number.isInteger(resolvedAnchorNum) && resolvedAnchorNum >= 2
          ? resolvedAnchorNum
          : !isNaN(parsedRow) && parsedRow >= 2
            ? parsedRow
            : 2;
      const anchorRow = allRows[anchorRowNum - 1] || [];
      const anchorMeta = parseVariableRetainerTag(anchorRow[30] || relationalAnchor?.jobRecord?.uneven_split);
      const targetSeriesLower = normalizeNameKey(anchorMeta?.seriesName || seriesName || jobName);
      const targetClientLower = normalizeNameKey(anchorRow[0] || relationalAnchor?.jobRecord?.customer_name || endClientName);

      if (!targetSeriesLower) {
        return res.status(400).json({ success: false, error: "Could not identify variable retainer series to delete." });
      }

      const allSeriesRowsToClear = [];
      let ri = 1;
      while (ri < allRows.length) {
        const r = allRows[ri] || [];
        const rc = String(r[0] || "").trim();
        const rj = String(r[1] || "").trim();
        const rMeta = parseVariableRetainerTag(r[30]);
        if (
          normalizeNameKey(rc) === targetClientLower &&
          rMeta &&
          normalizeNameKey(rMeta.seriesName) === targetSeriesLower
        ) {
          allSeriesRowsToClear.push(ri + 1);
          let cj = ri + 1;
          while (cj < allRows.length) {
            const nx = allRows[cj] || [];
            const nxClient = String(nx[0] || "").trim();
            const nxJob = String(nx[1] || "").trim();
            const isNamedChild =
              nxClient !== "" &&
              normalizeNameKey(nxClient) === normalizeNameKey(rc) &&
              normalizeNameKey(nxJob) === normalizeNameKey(rj);
            const isUnnamedChild =
              nxClient === "" &&
              nxJob === "" &&
              rowHasJobSlotData(nx, true);
            if (
              (isNamedChild || isUnnamedChild) &&
              !String(nx[32] || "").trim() &&
              !String(nx[37] || "").trim() &&
              !String(nx[35] || "").trim()
            ) {
              allSeriesRowsToClear.push(cj + 1);
              cj++;
            } else {
              break;
            }
          }
          ri = cj;
        } else {
          ri++;
        }
      }

      if (allSeriesRowsToClear.length === 0) {
        return res.status(404).json({ success: false, error: "Variable retainer job not found." });
      }

      for (const rNum of allSeriesRowsToClear) {
        const rData = allRows[rNum - 1] || [];
        const invSlots = [
          { ref: rData[42], status: rData[45] },
          { ref: rData[49], status: rData[52] },
          { ref: rData[56], status: rData[59] },
        ];
        for (const s of invSlots) {
          const ref = String(s.ref || "").trim();
          const st = String(s.status || "").trim().toLowerCase();
          if ((ref && !isPlaceholderInvoice(ref, st)) || st.includes("sent") || st.includes("paid")) {
            return res.status(400).json({
              success: false,
              error: "Cannot delete this variable retainer because it has actual invoices or expenses assigned to it.",
            });
          }
        }
        const expSlots = [
          { desc: rData[75], status: rData[80], id: rData[81] },
          { desc: rData[82], status: rData[87], id: rData[88] },
          { desc: rData[89], status: rData[94], id: rData[95] },
        ];
        for (const s of expSlots) {
          const id = String(s.id || "").trim();
          const desc = String(s.desc || "").trim();
          const st = String(s.status || "").trim().toLowerCase();
          if ((id && !isPlaceholderExpense(id, desc, st)) || st === "paid" || st === "received") {
            return res.status(400).json({
              success: false,
              error: "Cannot delete this variable retainer because it has actual invoices or expenses assigned to it.",
            });
          }
        }
      }

      const cleanupRequests = [];
      const rowSet = new Set(allSeriesRowsToClear);
      for (const g of targetSheetObj.rowGroups || []) {
        const startRow = (g.range?.startIndex ?? -1) + 1;
        const endRow = g.range?.endIndex ?? -1;
        let overlaps = false;
        for (let rNum = startRow; rNum <= endRow; rNum++) {
          if (rowSet.has(rNum)) {
            overlaps = true;
            break;
          }
        }
        if (overlaps && g.range) {
          cleanupRequests.push(
            {
              deleteDimensionGroup: {
                range: {
                  sheetId,
                  dimension: "ROWS",
                  startIndex: g.range.startIndex,
                  endIndex: g.range.endIndex,
                },
              },
            },
            {
              updateDimensionProperties: {
                range: {
                  sheetId,
                  dimension: "ROWS",
                  startIndex: g.range.startIndex,
                  endIndex: g.range.endIndex,
                },
                properties: { hiddenByUser: false },
                fields: "hiddenByUser",
              },
            }
          );
        }
      }
      for (const rNum of allSeriesRowsToClear) {
        cleanupRequests.push({
          updateDimensionProperties: {
            range: {
              sheetId,
              dimension: "ROWS",
              startIndex: rNum - 1,
              endIndex: rNum,
            },
            properties: { hiddenByUser: false },
            fields: "hiddenByUser",
          },
        });
      }
      if (cleanupRequests.length > 0) {
        await withRetry(() =>
          sheets.spreadsheets.batchUpdate({
            spreadsheetId: clientSheetId,
            requestBody: { requests: cleanupRequests },
            _skipFormulaRecompute: true,
          })
        ).catch(() => { });
      }

      const isJobCosting = isJobCostingStyle({ headers: allRows[0] || [] });
      const { clearRanges, restoreData } = buildJobRowClearAndRestorePlan({
        sheetName,
        rowNums: allSeriesRowsToClear,
        isJobCosting,
        includeCopiedCol: false,
      });

      if (clearRanges.length > 0) {
        await withRetry(() =>
          sheets.spreadsheets.values.batchClear({
            spreadsheetId: clientSheetId,
            _skipFormulaRecompute: restoreData.length > 0,
            _deferBackgroundRecompute: restoreData.length === 0,
            requestBody: { ranges: clearRanges },
          })
        );
      }
      if (restoreData.length > 0) {
        await withRetry(() =>
          sheets.spreadsheets.values.batchUpdate({
            spreadsheetId: clientSheetId,
            _deferBackgroundRecompute: true,
            requestBody: { valueInputOption: "USER_ENTERED", data: restoreData },
          })
        );
      }

      const delCacheKey = `deleted_job_rows:${clientSheetId}:${expectedTabCanonical.toLowerCase()}`;
      const prevDel = memoryCache.get(delCacheKey) || [];
      const newSigs = allSeriesRowsToClear.map((r) => `${Number(r)}:${targetClientLower}:${normalizeNameKey(seriesName || jobName)}`);
      memoryCache.set(delCacheKey, Array.from(new Set([...prevDel, ...newSigs])), 15);

      const delVarSbCtx = await resolveSupabaseSheetContext({
        clientName: verifiedClientName || clientName || "",
        spreadsheetId: clientSheetId,
      }).catch(() => null);
      if (beforeDelBookingSnap && delSb && auth?.clientId) {
        await reconcileJobBookingOnDelete({
          supabase: delSb,
          sbCtx: { clientId: auth.clientId, clientName: verifiedClientName, clientSheetId, masterSheetId: delVarSbCtx?.masterSheetId || "" },
          beforeSnapshot: beforeDelBookingSnap,
          tenantKeyInfo: delTki || {},
          sessionUser,
          sourceOrigin: "portal",
          bookingOptions,
        }).catch(() => {});
      }
      await flushImmediateAndScheduleBackgroundClientRecomputes(sheets, verifiedClientName || clientName || "").catch(() => { });
      await invalidatePmaClientCache(clientSheetId, delVarSbCtx?.masterSheetId || null, ["jobs", "invoices", "outgoings", "retainers", "cash", "views"]).catch(() => { });
      if (expectedTabCanonical === "Confirmed" && (verifiedClientName || clientName)) {
        const compPromise = import("../../../services/masterSyncEngine.js")
          .then(({ recomputeClientComparisonsInSupabase }) =>
            recomputeClientComparisonsInSupabase(sheets, verifiedClientName || clientName)
          )
          .catch(() => { });
        try { waitUntil(compPromise); } catch (_) { }
      }

      logPulseActivity(sheets, {
        clientName: verifiedClientName || clientName || anchorRow[0] || "Client",
        category: "JOB",
        action: "JOB_DELETED",
        summary: `Deleted variable retainer "${anchorMeta?.seriesName || seriesName || jobName || "Job"}" (${allSeriesRowsToClear.length} row(s))`,
        details: {
          jobName: anchorMeta?.seriesName || seriesName || jobName || "",
          endClientName: anchorRow[0] || endClientName || "",
          tabName: sheetName,
          clearedRows: allSeriesRowsToClear,
        },
        user: sessionUser.name || sessionUser.email,
      }).catch(() => { });

      return res.status(200).json({
        success: true,
        ...(isPortalAdmin ? { deletedRowNumber: allSeriesRowsToClear[0] } : {}),
        clearedRowsCount: allSeriesRowsToClear.length,
        unassignedInvoices: [],
      });
    }

    // Branch B: Standard Job (Project or Fixed Retainer, Confirmed or Pipeline)
    const relationalAnchor = await resolveAuthoritativeJobAnchor({
      spreadsheetId: clientSheetId,
      clientName: verifiedClientName,
      jobUuid,
      expectedTabName: expectedTabCanonical,
      fallbackRowNum: !isNaN(parsedRow) && parsedRow >= 2 ? parsedRow : null,
    });
    const parentRow = relationalAnchor?.rowNum;
    if (!parentRow || isNaN(parentRow) || parentRow < 2) {
      return res.status(400).json({ success: false, error: "Could not locate the job to delete." });
    }

    const anchorRowSet = new Set(
      Array.isArray(relationalAnchor?.rowNums)
        ? relationalAnchor.rowNums.map((n) => Number(n)).filter((n) => Number.isFinite(n) && n >= 2)
        : []
    );
    const fetchEndRow = Math.max(
      parentRow + 60,
      ...(anchorRowSet.size > 0 ? Array.from(anchorRowSet) : [parentRow])
    );

    const [headerResp, windowResp] = await Promise.all([
      withRetry(() =>
        sheets.spreadsheets.values.get({
          spreadsheetId: clientSheetId,
          range: `${sheetName}!A1:M1`,
          valueRenderOption: "FORMATTED_VALUE",
        })
      ),
      withRetry(() =>
        sheets.spreadsheets.values.get({
          spreadsheetId: clientSheetId,
          range: `${sheetName}!A${parentRow}:CR${fetchEndRow}`,
          valueRenderOption: "FORMULA",
        })
      ),
    ]);

    const headers = headerResp.data?.values?.[0] || [];
    const isJobCosting = isJobCostingStyle({ headers });
    const windowRows = windowResp.data?.values || [];
    const parentData = windowRows[0] || [];
    const actualClient = String(parentData[0] ?? "").trim();
    const actualJobName = String(parentData[1] ?? "").trim();

    if (!actualClient && !actualJobName) {
      return res.status(404).json({ success: false, error: "Job not found or already deleted." });
    }

    if (jobName && actualJobName && normalizeNameKey(jobName) !== normalizeNameKey(actualJobName)) {
      return res.status(409).json({
        success: false,
        error: "Job data has changed since it was opened. Please refresh and try again.",
      });
    }
    if (endClientName && actualClient && normalizeNameKey(endClientName) !== normalizeNameKey(actualClient)) {
      return res.status(409).json({
        success: false,
        error: "Job data has changed since it was opened. Please refresh and try again.",
      });
    }

    const rowsToClear = [parentRow];
    const nextRows = windowRows.slice(1);
    const isConfirmedTab = expectedTabCanonical === "Confirmed";
    for (let i = 0; i < nextRows.length; i++) {
      const r = nextRows[i] || [];
      const candidateRowNum = parentRow + 1 + i;
      if (
        isContiguousJobChildRow({
          row: r,
          candidateRowNum,
          parentClient: actualClient,
          parentJobName: actualJobName,
          isConfirmedTab,
          isJobCosting,
          anchorRowSet,
        })
      ) {
        rowsToClear.push(candidateRowNum);
      } else {
        break;
      }
    }

    // Collect real invoices present on the cleared rows for response metadata
    const unassignedInvoices = [];
    for (let idx = 0; idx < rowsToClear.length; idx++) {
      const rowVals = windowRows[idx] || [];
      const rNum = rowsToClear[idx];
      for (let s = 1; s <= 3; s++) {
        const base = s === 1 ? 41 : s === 2 ? 48 : 55;
        const a = rowVals[base];
        const ref = String(rowVals[base + 1] || "").trim();
        const sent = rowVals[base + 2];
        const st = String(rowVals[base + 4] || "").trim();
        if (ref && !isPlaceholderInvoice(ref, st)) {
          unassignedInvoices.push({
            invoiceNo: ref,
            amount: parseFloat(String(a ?? "").replace(/[£$€,\s]/g, "")) || 0,
            sentDate: sent || "",
            status: st || "",
            ...(isPortalAdmin ? { slotNum: s, rowNum: rNum } : {}),
          });
        }
      }
    }

    // 1. Clean up dimension groups and unhide rows FIRST while sheet is idle
    const cleanupRequests = [];
    if (rowsToClear.length > 1 && targetSheetObj.rowGroups) {
      const childStartIndex = rowsToClear[1] - 1;
      const childEndIndex = rowsToClear[rowsToClear.length - 1];
      const matchingGroup = (targetSheetObj.rowGroups || []).find(
        (g) => g.range?.startIndex <= childStartIndex && g.range?.endIndex >= childEndIndex
      );
      if (matchingGroup) {
        cleanupRequests.push(
          {
            deleteDimensionGroup: {
              range: {
                sheetId,
                dimension: "ROWS",
                startIndex: matchingGroup.range.startIndex,
                endIndex: matchingGroup.range.endIndex,
              },
            },
          },
          {
            updateDimensionProperties: {
              range: {
                sheetId,
                dimension: "ROWS",
                startIndex: matchingGroup.range.startIndex,
                endIndex: matchingGroup.range.endIndex,
              },
              properties: { hiddenByUser: false },
              fields: "hiddenByUser",
            },
          }
        );
      }
    }
    for (const rNum of rowsToClear) {
      cleanupRequests.push({
        updateDimensionProperties: {
          range: {
            sheetId,
            dimension: "ROWS",
            startIndex: rNum - 1,
            endIndex: rNum,
          },
          properties: { hiddenByUser: false },
          fields: "hiddenByUser",
        },
      });
    }
    if (cleanupRequests.length > 0) {
      await withRetry(() =>
        sheets.spreadsheets.batchUpdate({
          spreadsheetId: clientSheetId,
          requestBody: { requests: cleanupRequests },
          _skipFormulaRecompute: true,
        })
      ).catch(() => { });
    }

    // 2. Clear cells while preserving formulas
    const { clearRanges, restoreData } = buildJobRowClearAndRestorePlan({
      sheetName,
      rowNums: rowsToClear,
      isJobCosting,
      includeCopiedCol: true,
    });

    if (clearRanges.length > 0) {
      await withRetry(() =>
        sheets.spreadsheets.values.batchClear({
          spreadsheetId: clientSheetId,
          _skipFormulaRecompute: restoreData.length > 0,
          _deferBackgroundRecompute: restoreData.length === 0,
          requestBody: { ranges: clearRanges },
        })
      );
    }
    if (restoreData.length > 0) {
      await withRetry(() =>
        sheets.spreadsheets.values.batchUpdate({
          spreadsheetId: clientSheetId,
          _deferBackgroundRecompute: true,
          requestBody: {
            valueInputOption: "USER_ENTERED",
            data: restoreData,
          },
        })
      );
    }

    const delCacheKey = `deleted_job_rows:${clientSheetId}:${expectedTabCanonical.toLowerCase()}`;
    const prevDel = memoryCache.get(delCacheKey) || [];
    const newSigs = rowsToClear.map((r) => `${Number(r)}:${normalizeNameKey(actualClient)}:${normalizeNameKey(actualJobName)}`);
    memoryCache.set(delCacheKey, Array.from(new Set([...prevDel, ...newSigs])), 15);

    const delSbCtx = await resolveSupabaseSheetContext({
      clientName: verifiedClientName || clientName || "",
      spreadsheetId: clientSheetId,
    }).catch(() => null);
    if (beforeDelBookingSnap && delSb && auth?.clientId) {
      await reconcileJobBookingOnDelete({
        supabase: delSb,
        sbCtx: { clientId: auth.clientId, clientName: verifiedClientName, clientSheetId, masterSheetId: delSbCtx?.masterSheetId || "" },
        beforeSnapshot: beforeDelBookingSnap,
        tenantKeyInfo: delTki || {},
        sessionUser,
        sourceOrigin: "portal",
        bookingOptions,
      }).catch(() => {});
    }
    await flushImmediateAndScheduleBackgroundClientRecomputes(sheets, verifiedClientName || clientName || "").catch(() => { });
    await invalidatePmaClientCache(clientSheetId, delSbCtx?.masterSheetId || null, ["jobs", "invoices", "outgoings", "retainers", "cash", "views"]).catch(() => { });
    if (expectedTabCanonical === "Confirmed" && (verifiedClientName || clientName)) {
      const legacyDelInvNos = unassignedInvoices.map((u) => u?.invoiceNo).filter(Boolean);
      const legacyDelExpIds = [];
      for (let idx = 0; idx < rowsToClear.length; idx++) {
        const rowVals = windowRows[idx] || [];
        for (const baseCol of [75, 82, 89]) {
          const extId = String(rowVals[baseCol + 6] || "").trim();
          if (extId && !isPlaceholderExpense(extId, String(rowVals[baseCol] || ""), String(rowVals[baseCol + 5] || ""))) {
            legacyDelExpIds.push(extId);
          }
        }
      }
      if (legacyDelInvNos.length > 0 || legacyDelExpIds.length > 0) {
        await reopenUnassignedAlertsInMemory(sheets, {
          clientName: verifiedClientName || clientName,
          clientSheetId,
          invoiceNos: legacyDelInvNos,
          expenseIds: legacyDelExpIds,
        }).catch(() => { });
      }
      const compPromise = import("../../../services/masterSyncEngine.js")
        .then(({ recomputeClientComparisonsInSupabase }) =>
          recomputeClientComparisonsInSupabase(sheets, verifiedClientName || clientName)
        )
        .catch(() => { });
      try { waitUntil(compPromise); } catch (_) { }
    }

    logPulseActivity(sheets, {
      clientName: verifiedClientName || clientName || actualClient || "Client",
      category: "JOB",
      action: "JOB_DELETED",
      summary: `Deleted job "${actualClient ? `${actualClient} - ` : ""}${actualJobName || "Job"}" from ${expectedTabCanonical} (${rowsToClear.length} row(s))`,
      details: {
        jobName: actualJobName,
        endClientName: actualClient,
        tabName: sheetName,
        clearedRows: rowsToClear,
      },
      user: sessionUser.name || sessionUser.email,
    }).catch(() => { });

    return res.status(200).json({
      success: true,
      ...(isPortalAdmin ? { deletedRowNumber: parentRow } : {}),
      clearedRowsCount: rowsToClear.length,
      unassignedInvoices,
    });
  } catch (err) {
    console.error("❌ /api/portal/delete-job error:", err);
    const status = err?.statusCode || 500;
    return res.status(status).json({
      success: false,
      error: isPortalAdmin ? err.message : sanitizeSpreadsheetTerms(err.message || "Request failed."),
    });
  } finally {
    if (!directHandled) {
      await flushImmediateAndScheduleBackgroundClientRecomputes(sheets, verifiedClientName || clientName || "").catch(() => { });
    }
  }
}
