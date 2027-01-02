import { installSheetIdBoundary } from "../../../services/sheetTokenService.js";
import { waitUntil } from "@vercel/functions";
import { resolveLiveSessionUser, checkRateLimit, getTrustedClientIp } from "../../../services/authService.js";
import { getSheetsClient } from "../../../services/sheetsClient.js";
import {
  resolveAuthorizedApiTenant,
  isUuidString,
  isReadOnlySession,
  getCanonicalAcSheetId,
} from "../../../services/userPermissions.js";
import { canUserSelfManageAccountingOnWorkspace } from "../../../services/workspaceMembershipService.js";
import { assertClientPortalLive } from "../../../services/setupService.js";
import { assertSeniorOutgoingsMutationAllowed } from "../../../services/outgoingFyVisibilityService.js";
import { handleUpdateOutgoingNote, parseOutgoingsNoteParts_ } from "../../../services/workspaces.js";
import { getOutgoingsCellDirect, loadClientYmLookups_ } from "../../../services/relationalWorkspaceInputsService.js";
import { getSupabaseAdmin } from "../../../services/supabaseClient.js";
import { fetchOutgoingsReconciledColLetters } from "../../../services/expensesService.js";
import { logPulseActivity } from "../../../services/pulseLogger.js";
import { assertTrustedOrigin, isPlaceholderExpense, sanitizeSpreadsheetTerms } from "../../../utils/helpers.js";
import { flushImmediateAndScheduleBackgroundClientRecomputes } from "../../../services/masterEngineService.js";
import { recordOutgoingsContractorBillFeedback } from "../../../services/matchingLearningFeedbackHooks.js";

function colLetterToIdx0_(letters) {
  const clean = String(letters || "").trim().toUpperCase();
  if (!clean) return -1;
  let num = 0;
  for (let i = 0; i < clean.length; i++) {
    num = num * 26 + (clean.charCodeAt(i) - 64);
  }
  return num - 1;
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

  const rl = await checkRateLimit("portal-update-outgoing-note", sessionUser.email || getTrustedClientIp(req), 60, 60);
  if (!rl.allowed) {
    return res.status(429).json({ success: false, error: "Too many requests. Please wait a moment and try again." });
  }

  const {
    clientId: reqClientId = "",
    clientSheetId = "",
    masterSheetId: reqMasterSheetId = "",
    clientName,
    contractorName,
    sheetRow,
    outgoingItemId,
    outgoingItemUuid,
    colLetter,
    periodYm,
    monthKey,
    blocks,
  } = req.body || {};

  const effItemUuid = outgoingItemUuid || outgoingItemId || null;
  const effPeriodYm = String(periodYm || monthKey || "").trim();
  if ((!String(reqClientId || "").trim() && !String(clientSheetId || "").trim() && !String(clientName || "").trim()) || (!sheetRow && !effItemUuid) || (!colLetter && !effPeriodYm)) {
    return res.status(400).json({ success: false, error: "Missing required fields" });
  }
  if (blocks !== undefined && (!Array.isArray(blocks) || blocks.length > 200)) {
    return res.status(400).json({ success: false, error: "Invalid contractor expense items payload (max 200)." });
  }

  let verifiedClientName = String(clientName || "").trim();
  try {
    const sheets = await getSheetsClient();
    const auth = await resolveAuthorizedApiTenant(sessionUser, {
      clientId: reqClientId,
      clientSheetId,
      masterSheetId: String(reqMasterSheetId || "").trim(),
      clientName,
      sheets,
    });
    if (!auth.authorized) {
      return res.status(auth.status || 403).json({
        success: false,
        error: sessionUser?.isAdmin ? auth.error : sanitizeSpreadsheetTerms(auth.error || "Access denied."),
      });
    }
    verifiedClientName = auth.clientName;

    const liveGate = await assertClientPortalLive(sessionUser, verifiedClientName, res);
    if (!liveGate.allowed) return;

    const cleanSheetId = auth.clientSheetId;
    const directCellInfo = await getOutgoingsCellDirect({
      clientSheetId: cleanSheetId,
      clientName: verifiedClientName,
      sheetRow,
      outgoingItemUuid: effItemUuid,
      colLetter,
      periodYm: effPeriodYm,
    }).catch(() => ({ handled: false }));

    const cellInfo = /** @type {any} */ (directCellInfo);
    const resolvedRow = cellInfo?.handled && cellInfo.sheetRow ? cellInfo.sheetRow : parseInt(sheetRow, 10);
    const seniorGate = await assertSeniorOutgoingsMutationAllowed(sessionUser, {
      clientId: auth.clientId || reqClientId,
      clientSheetId: cleanSheetId,
      clientName: verifiedClientName,
      outgoingItemUuid: effItemUuid,
      sheetRow: Number.isInteger(resolvedRow) ? resolvedRow : null,
      candidateNames: [contractorName, cellInfo?.item?.name, cellInfo?.item?.category_name],
    });
    if (!seniorGate.allowed) {
      return res.status(seniorGate.status || 403).json({ success: false, error: seniorGate.error });
    }
    const resolvedColLetter =
      cellInfo?.handled && cellInfo.colLetter
        ? cellInfo.colLetter
        : String(colLetter || "").trim().toUpperCase();
    const parsedRow = resolvedRow;
    const cleanColLetter = resolvedColLetter;
    const isSemanticHandled = Boolean(
      cellInfo?.handled &&
      isUuidString(String(effItemUuid || "")) &&
      /^\d{4}-\d{2}$/.test(effPeriodYm)
    );

    if (
      cellInfo?.handled &&
      cellInfo?.item?.section &&
      String(cellInfo.item.section).trim().toLowerCase() !== "contractor"
    ) {
      return res.status(400).json({
        success: false,
        error: sessionUser?.isAdmin ? "Target outgoingItemUuid is not in the contractor section." : "Invalid contractor entry.",
      });
    }

    if (!isSemanticHandled) {
      if (isNaN(parsedRow) || parsedRow < 13 || parsedRow > 110 || !/^[E-Z]$|^A[A-Z]$/.test(cleanColLetter)) {
        return res.status(400).json({
          success: false,
          error: sessionUser?.isAdmin ? "Invalid contractor row or column" : "Invalid contractor entry.",
        });
      }
      const colIdx0 = colLetterToIdx0_(cleanColLetter);
      const isMonthlyCol =
        (colIdx0 >= 6 && colIdx0 <= 17) ||
        (colIdx0 >= 21 && colIdx0 <= 32) ||
        (colIdx0 >= 36 && colIdx0 <= 47);
      if (!isMonthlyCol) {
        return res.status(400).json({
          success: false,
          error: sessionUser?.isAdmin ? "Invalid monthly column" : "Invalid month selection.",
        });
      }
    } else {
      if (!isNaN(parsedRow) && (parsedRow < 13 || parsedRow > 110)) {
        return res.status(400).json({
          success: false,
          error: sessionUser?.isAdmin ? "Invalid contractor row" : "Invalid contractor entry.",
        });
      }
      if (cleanColLetter) {
        if (!/^[E-Z]$|^A[A-Z]$/.test(cleanColLetter)) {
          return res.status(400).json({
            success: false,
            error: sessionUser?.isAdmin ? "Invalid contractor column" : "Invalid month selection.",
          });
        }
        const colIdx0 = colLetterToIdx0_(cleanColLetter);
        const isMonthlyCol =
          (colIdx0 >= 6 && colIdx0 <= 17) ||
          (colIdx0 >= 21 && colIdx0 <= 32) ||
          (colIdx0 >= 36 && colIdx0 <= 47);
        if (!isMonthlyCol) {
          return res.status(400).json({
            success: false,
            error: sessionUser?.isAdmin ? "Invalid monthly column" : "Invalid month selection.",
          });
        }
      }
    }

    if (!sessionUser.isAdmin) {
      const reconciledCols = await fetchOutgoingsReconciledColLetters(verifiedClientName, cleanSheetId);
      let isReconciledMonth = Boolean(cleanColLetter && reconciledCols.has(cleanColLetter));
      if (!isReconciledMonth && effPeriodYm && reconciledCols.size > 0) {
        const sb = getSupabaseAdmin();
        const ymLookups = sb
          ? await loadClientYmLookups_({ clientId: auth.clientId || null, clientName: verifiedClientName, clientSheetId: cleanSheetId }, sb).catch(() => null)
          : null;
        const colToYm = ymLookups?.Outgoings?.colToYm;
        if (colToYm instanceof Map) {
          for (const [cIdx, ym] of colToYm.entries()) {
            if (ym === effPeriodYm) {
              // Convert 0-based colIdx to colLetter
              let temp, letter = "", c = cIdx + 1;
              while (c > 0) {
                temp = (c - 1) % 26;
                letter = String.fromCharCode(65 + temp) + letter;
                c = Math.floor((c - temp - 1) / 26);
              }
              if (reconciledCols.has(letter)) {
                isReconciledMonth = true;
                break;
              }
            }
          }
        }
      }
      if (isReconciledMonth) {
        return res.status(403).json({
          success: false,
          error: "Forbidden: Cannot modify contractor expenses in a reconciled month.",
        });
      }
    }

    let validatedBlocks = blocks;
    let existingBlocks = [];
    if (Array.isArray(blocks)) {
      existingBlocks = [];
      if (cellInfo?.handled) {
        existingBlocks = Array.isArray(cellInfo.blocks) ? cellInfo.blocks : [];
      } else {
        const existingNoteResp = await sheets.spreadsheets
          .get({
            spreadsheetId: cleanSheetId,
            ranges: [`Outgoings!${cleanColLetter}${parsedRow}`],
            includeGridData: true,
            fields: "sheets.data.rowData.values.note",
          })
          .catch(() => null);
        const existingNoteStr =
          existingNoteResp?.data?.sheets?.[0]?.data?.[0]?.rowData?.[0]?.values?.[0]?.note || "";
        existingBlocks = parseOutgoingsNoteParts_(existingNoteStr).blocks;
      }

      const lockedExistingByAppId = new Map();
      for (const eb of existingBlocks) {
        if (!eb?.appId) continue;
        const isPl = isPlaceholderExpense(eb.appId, eb.description, eb.status);
        const isPaidExisting = String(eb.status || "").trim().toLowerCase() === "paid";
        if (!isPl || isPaidExisting) {
          lockedExistingByAppId.set(String(eb.appId).trim(), { block: eb, isSynced: !isPl, isPaid: isPaidExisting });
        }
      }

      const canManageAccountingBills = await canUserSelfManageAccountingOnWorkspace(sessionUser, {
        clientId: auth.clientId || reqClientId,
        clientName: verifiedClientName,
      });

      if (Array.isArray(blocks) && !canManageAccountingBills) {
        for (const nb of blocks) {
          const idStr = String(nb?.appId || "").trim();
          if (!idStr || idStr.toUpperCase().startsWith("PLACE-COMM-")) continue;
          const isPlIncoming = isPlaceholderExpense(idStr, nb?.description, nb?.status);
          if (!isPlIncoming && !lockedExistingByAppId.has(idStr)) {
            return res.status(403).json({
              success: false,
              error: "Forbidden: Only admins and client managers can assign contractor bills.",
            });
          }
        }
      }

      if (lockedExistingByAppId.size > 0) {
        const incomingByAppId = new Map();
        for (const nb of blocks) {
          const idStr = String(nb?.appId || "").trim();
          if (idStr) incomingByAppId.set(idStr, nb);
        }
        if (!canManageAccountingBills) {
          for (const [lockedId] of lockedExistingByAppId.entries()) {
            if (!incomingByAppId.has(lockedId)) {
              return res.status(403).json({
                success: false,
                error: "Forbidden: Synced or paid contractor bills cannot be deleted from Pulse.",
              });
            }
          }
        }
        validatedBlocks = blocks.map((nb) => {
          const idStr = String(nb?.appId || "").trim();
          const lockInfo = idStr ? lockedExistingByAppId.get(idStr) : null;
          if (!lockInfo) return nb;
          const eb = lockInfo.block;
          return {
            ...nb,
            appId: eb.appId,
            amount: eb.amount,
            status: eb.status,
            recDate: eb.recDate,
            description: eb.description,
            payDate: lockInfo.isPaid ? eb.payDate : nb.payDate,
          };
        });
      }
    }

    req.resolvedUser = sessionUser;
    req.body = {
      ...req.body,
      clientSheetId: cleanSheetId,
      masterSheetId: auth.masterSheetId || "",
      clientName: verifiedClientName,
      automationCommanderSheetId: getCanonicalAcSheetId(),
      sheetRow: Number.isInteger(parsedRow) ? parsedRow : null,
      colLetter: cleanColLetter || "",
      ...(effItemUuid ? { outgoingItemUuid: effItemUuid } : {}),
      ...(effPeriodYm ? { periodYm: effPeriodYm } : {}),
      ...(validatedBlocks !== undefined ? { blocks: validatedBlocks } : {}),
    };

    await handleUpdateOutgoingNote(req, res, sheets);

    if (res.statusCode >= 200 && res.statusCode < 300) {
      const itemCount = Array.isArray(validatedBlocks) ? validatedBlocks.length : 0;
      const activityPromise = logPulseActivity(sheets, {
        clientName: verifiedClientName || "Client",
        category: "CONTRACTORS",
        action: "CONTRACTOR_EXPENSE_UPDATED",
        summary: `Updated contractor expense entries${contractorName ? ` for '${String(contractorName).trim()}'` : ""} (${itemCount} item(s))`,
        details: {
          contractorName: contractorName || "",
          itemCount,
          clientName: verifiedClientName,
        },
        user: sessionUser.name || sessionUser.email,
      }).catch(() => { });
      try { waitUntil(activityPromise); } catch (_) { }
      if (contractorName) {
        const pinExplicit = Boolean(req.body?.rememberMapping);
        const existingAppIds = new Set(
          (Array.isArray(existingBlocks) ? existingBlocks : [])
            .map((b) => String(b?.appId || "").trim())
            .filter(Boolean)
        );
        const nextAppIds = new Set(
          (Array.isArray(validatedBlocks) ? validatedBlocks : [])
            .map((b) => String(b?.appId || "").trim())
            .filter(Boolean)
        );
        const addedBlocks = (Array.isArray(validatedBlocks) ? validatedBlocks : []).filter((b) => {
          const aid = String(b?.appId || "").trim();
          return aid && !existingAppIds.has(aid) && !isPlaceholderExpense(aid, b?.description || "", b?.status || "");
        });
        const removedBlocks = (Array.isArray(existingBlocks) ? existingBlocks : []).filter((b) => {
          const aid = String(b?.appId || "").trim();
          return aid && !nextAppIds.has(aid) && !isPlaceholderExpense(aid, b?.description || "", b?.status || "");
        });
        if (addedBlocks.length > 0 || removedBlocks.length > 0) {
          try {
            const { recordManualTriageSlotFeedback } = await import("../../../services/matchingLearningFeedbackHooks.js");
            waitUntil(recordManualTriageSlotFeedback({
              action: "update_outgoing_note",
              body: {
                clientId: auth?.clientId || "",
                clientName: verifiedClientName || "",
                contractorName: String(contractorName).trim(),
                outgoingItemUuid: effItemUuid || null,
                rememberMapping: pinExplicit,
                blocks: validatedBlocks,
                addedBlocks,
                removedBlocks,
              },
              userEmail: sessionUser?.email || "",
            }));
          } catch (_) { }
        }
      }
    }
    return;
  } catch (err) {
    console.error("❌ /api/portal/update-outgoing-note error:", err);
    if (!res.headersSent) {
      const rawMsg = err.message || "Failed to update contractor expense";
      return res.status(500).json({
        success: false,
        error: sessionUser.isAdmin ? rawMsg : sanitizeSpreadsheetTerms(rawMsg),
      });
    }
  } finally {
    await flushImmediateAndScheduleBackgroundClientRecomputes(null, verifiedClientName || "").catch(() => { });
  }
}
