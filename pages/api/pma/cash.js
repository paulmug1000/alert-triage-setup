import { resolveLiveSessionUser, getTrustedClientIp, checkRateLimit } from "../../../services/authService.js";
import { fetchCashData, saveCashBatch, saveCashCellNote, saveCashBankBreakdown } from "../../../services/cashEditService.js";
import { resolveSupabaseSheetContext } from "../../../services/masterEngineService.js";
import { assertSetupClientSheetBinding, canAccessPma, isReadOnlySession, getCanonicalAcSheetId } from "../../../services/userPermissions.js";
import { installSheetIdBoundary } from "../../../services/sheetTokenService.js";
import { assertTrustedOrigin, sanitizeSpreadsheetTerms } from "../../../utils/helpers.js";
import { flushImmediateAndScheduleBackgroundClientRecomputes } from "../../../services/masterEngineService.js";

export default async function handler(req, res) {
  // 1. Authenticate user
  const sessionUser = await resolveLiveSessionUser(req, res);
  if (!sessionUser) {
    return res.status(401).json({ success: false, error: "Active session required." });
  }

  if (!canAccessPma(sessionUser)) {
    return res.status(403).json({ success: false, error: "Forbidden: Access restricted to Pulse Portal" });
  }

  installSheetIdBoundary(req, res, sessionUser);

  const rl = await checkRateLimit("pma-view", sessionUser.email || getTrustedClientIp(req), 120, 60);
  if (!rl.allowed) {
    return res.status(429).json({ success: false, error: "Too many requests. Please retry shortly." });
  }

  // 2. GET: Fetch Cash Edit Data (36 Months)
  if (req.method === "GET") {
    let { clientId = "", clientName, clientSheetId, bypassCache } = req.query;

    if (!clientId && !clientSheetId && clientName) {
      try {
        const sbCtx = await resolveSupabaseSheetContext({ clientName });
        if (sbCtx?.clientSheetId) clientSheetId = sbCtx.clientSheetId;
      } catch (e) {
        console.warn("Failed to resolve client sheet in GET /api/pma/cash:", e);
      }
    }

    if (!clientId && !clientSheetId) {
      return res.status(400).json({
        success: false,
        error: "Missing required clientId or clientSheetId parameter.",
      });
    }

    const binding = await assertSetupClientSheetBinding(sessionUser, {
      clientId,
      clientName: clientName || "",
      clientSheetId: clientSheetId || "",
    });
    if (!binding.authorized) {
      return res.status(binding.status || 403).json({
        success: false,
        error: sessionUser.isAdmin ? (binding.error || "Access denied to this client.") : "Access denied to this client."
      });
    }
    clientName = binding.clientName || clientName;
    clientSheetId = clientSheetId || binding.clientSheetId;
    if (!clientSheetId) {
      return res.status(400).json({
        success: false,
        error: "Missing required clientSheetId parameter.",
      });
    }

    try {
      const data = await fetchCashData(
        clientName || "Client",
        clientSheetId,
        bypassCache === "true" || bypassCache === true,
        { minBypassAgeMs: sessionUser.isAdmin ? 0 : 15000 }
      );
      if (!sessionUser.isAdmin && data) {
        const stripFormulas = (rows) => (rows || []).map(({ sheetRow: _r, ...row }) => ({
          ...row,
          cells: (row.cells || []).map(({ formula, cellRef, colLetter, colIdx: _ci, sheetRow: _cr, rawVal, ...rest }) => ({
            ...rest,
            formula: "",
          })),
        }));
        const prevMonthCol = (data.monthCols || []).find((m) => m.colIdx === data.previousMonthColIdx);
        const { previousMonthColIdx: _pmIdx, ...restData } = data;
        return res.status(200).json({
          ...restData,
          ...(prevMonthCol?.monthKey ? { previousMonthKey: prevMonthCol.monthKey } : {}),
          monthCols: (data.monthCols || []).map(({ colLetter: _cl, colIdx: _ci, ...m }) => m),
          table1Rows: stripFormulas(data.table1Rows),
          table2Rows: stripFormulas(data.table2Rows),
        });
      }
      return res.status(200).json(data);
    } catch (err) {
      console.error("Error in GET /api/pma/cash:", err);
      return res.status(500).json({
        success: false,
        error: sessionUser.isAdmin ? (err.message || "Failed to load cash data") : sanitizeSpreadsheetTerms(err.message || "Failed to load cash data")
      });
    }
  }

  // 3. POST: Save Changes (Batch of cells, Note, or Bank Breakdown)
  if (req.method === "POST") {
    if (!assertTrustedOrigin(req, res)) return;
    if (isReadOnlySession(sessionUser)) {
      return res.status(403).json({ success: false, error: "Read-only session cannot modify cash data." });
    }
    let {
      action,
      clientId = "",
      clientName,
      clientSheetId,
      updates,
      cellNotes,
      sheetRow,
      colIdx,
      colLetter,
      note,
      monthKey,
      accounts,
      clear,
    } = req.body || {};
    const automationCommanderSheetId = getCanonicalAcSheetId();

    if (!clientId && !clientSheetId && clientName) {
      try {
        const sbCtx = await resolveSupabaseSheetContext({ clientName });
        if (sbCtx?.clientSheetId) clientSheetId = sbCtx.clientSheetId;
      } catch (e) {
        console.warn("Failed to resolve client sheet in POST /api/pma/cash:", e);
      }
    }

    if (!clientId && !clientSheetId) {
      return res.status(400).json({ success: false, error: "Missing required clientId or clientSheetId." });
    }

    const binding = await assertSetupClientSheetBinding(sessionUser, {
      clientId,
      clientName: clientName || "",
      clientSheetId: clientSheetId || "",
    });
    if (!binding.authorized) {
      return res.status(binding.status || 403).json({
        success: false,
        error: sessionUser.isAdmin ? (binding.error || "Access denied to this client.") : "Access denied to this client."
      });
    }
    clientName = binding.clientName || clientName;
    clientSheetId = clientSheetId || binding.clientSheetId;
    if (!clientSheetId) {
      return res.status(400).json({ success: false, error: "Missing required clientSheetId." });
    }

    try {
      if (action === "save_note") {
        const lineKey = req.body?.lineKey || null;
        const rowKey = req.body?.rowKey || null;
        if (!sheetRow && !rowKey && !lineKey) return res.status(400).json({ success: false, error: "rowKey or lineKey is required" });
        const result = await saveCashCellNote({
          clientName: clientName || "Client",
          clientSheetId,
          sheetRow,
          rowKey,
          colIdx,
          colLetter,
          lineKey,
          monthKey: monthKey || null,
          note,
          userEmail: sessionUser.email,
          automationCommanderSheetId,
        });
        if (!sessionUser.isAdmin && result && typeof result === "object") {
          const { cellRef: _cr, sheetRow: _sr, colIdx: _ci, ...safeResult } = result;
          return res.status(200).json(safeResult);
        }
        if (!sessionUser.isAdmin && result && typeof result === "object") {
          const { colIdx: _ci, ...safeResult } = result;
          return res.status(200).json(safeResult);
        }
        return res.status(200).json(result);
      }

      if (action === "save_bank_breakdown") {
        if (!monthKey || !/^\d{4}-\d{2}$/.test(String(monthKey).trim())) {
          return res.status(400).json({ success: false, error: "Valid monthKey (YYYY-MM) is required." });
        }
        if (!clear) {
          if (!Array.isArray(accounts) || accounts.length === 0) {
            return res.status(400).json({ success: false, error: "At least one bank account balance is required." });
          }
          if (accounts.length > 30) {
            return res.status(400).json({ success: false, error: "Too many bank accounts in request (max 30)." });
          }
        }
        const result = await saveCashBankBreakdown({
          clientName: clientName || "Client",
          clientSheetId,
          monthKey: String(monthKey).trim(),
          accounts: Array.isArray(accounts) ? accounts : [],
          clear: Boolean(clear),
          userEmail: sessionUser.email,
          automationCommanderSheetId,
        });
        if (!sessionUser.isAdmin && result && typeof result === "object") {
          const { colIdx: _ci, ...safeResult } = result;
          return res.status(200).json(safeResult);
        }
        return res.status(200).json(result);
      }

      if (Array.isArray(updates) && updates.length > 500) {
        return res.status(400).json({ success: false, error: "Too many cell updates in batch (max 500)." });
      }
      if (Array.isArray(cellNotes) && cellNotes.length > 500) {
        return res.status(400).json({ success: false, error: "Too many cell notes in batch (max 500)." });
      }

      // Default action: save_batch
      if (!action || action === "save_batch") {
        const result = await saveCashBatch({
          clientName: clientName || "Client",
          clientSheetId,
          updates: Array.isArray(updates) ? updates : [],
          cellNotes: Array.isArray(cellNotes) ? cellNotes : [],
          userEmail: sessionUser.email,
          automationCommanderSheetId,
          isAdmin: Boolean(sessionUser.isAdmin),
          isSysAdmin: Boolean(!sessionUser?.isReadOnly && (sessionUser?.isAdmin || sessionUser?.role === "Admin")),
          confirmFormulaOverride: Boolean(req.body?.confirmFormulaOverride),
        });
        if (result?.requiresFormulaOverride) {
          return res.status(result.statusCode || 409).json(result);
        }
        if (!sessionUser.isAdmin && result && typeof result === "object") {
          const { colIdx: _ci, ...safeResult } = result;
          return res.status(200).json(safeResult);
        }
        return res.status(200).json(result);
      }
      return res.status(400).json({ success: false, error: `Unknown cash action: ${action}` });
    } catch (err) {
      console.error("Error in POST /api/pma/cash:", err);
      return res.status(500).json({
        success: false,
        error: sessionUser.isAdmin ? (err.message || "Failed to save cash changes") : sanitizeSpreadsheetTerms(err.message || "Failed to save cash changes")
      });
    } finally {
      await flushImmediateAndScheduleBackgroundClientRecomputes().catch(() => { });
    }
  }

  return res.status(405).json({ success: false, error: "Method not allowed" });
}
