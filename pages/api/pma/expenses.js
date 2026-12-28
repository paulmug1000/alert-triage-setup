import { resolveLiveSessionUser, getTrustedClientIp, checkRateLimit } from "../../../services/authService.js";
import {
  fetchExpensesData,
  fetchBudgetExpensesData,
  saveExpenseMetadata,
  toggleExpenseDelivery,
  saveExpenseAmount,
  saveExpenseBatch,
  addExpenseCategory,
  importExpensesFySpreadsheet,
} from "../../../services/expensesService.js";
import { setOutgoingItemsFyVisibilityDirect } from "../../../services/outgoingFyVisibilityService.js";
import { getClients } from "../../../services/workspaces.js";
import { verifyUserAuthorizedForSheet, assertSetupClientSheetBinding, canAccessPma, isReadOnlySession } from "../../../services/userPermissions.js";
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

  // 2. GET Request: Fetch Expenses
  if (req.method === "GET") {
    let { clientId = "", clientName, clientSheetId, bypassCache } = req.query;

    if (!clientId && !clientSheetId && clientName) {
      try {
        const all = await getClients();
        const match = all.find((c) => c.clientName?.toLowerCase() === clientName.toLowerCase().trim());
        if (match) clientSheetId = match.clientSheetId;
      } catch (e) {
        console.warn("Failed to resolve client sheet in GET /api/pma/expenses:", e);
      }
    }

    if (!clientId && !clientSheetId) {
      return res.status(400).json({
        success: false,
        error: "Missing required clientId or clientSheetId parameter.",
      });
    }

    const bindAuth = await assertSetupClientSheetBinding(sessionUser, {
      clientId,
      clientName,
      clientSheetId,
    });
    if (!bindAuth.authorized) {
      return res.status(bindAuth.status || 403).json({
        success: false,
        error: sessionUser.isAdmin ? (bindAuth.error || "Access denied to this client.") : "Access denied to this client."
      });
    }
    clientName = bindAuth.clientName || clientName;
    clientSheetId = clientSheetId || bindAuth.clientSheetId;
    if (!clientSheetId) {
      return res.status(400).json({
        success: false,
        error: "Missing required clientSheetId parameter.",
      });
    }

    try {
      const mode = String(req.query.mode || "").trim().toLowerCase();
      if (mode === "budget") {
        const budgetData = await fetchBudgetExpensesData(
          clientName || "Client",
          clientSheetId,
          bypassCache === "true" || bypassCache === true,
          { minBypassAgeMs: sessionUser.isAdmin ? 0 : 15000 }
        );
        if (!sessionUser.isAdmin && budgetData) {
          const cleanBudget = {
            ...budgetData,
            fyConfigs: Array.isArray(budgetData.fyConfigs)
              ? budgetData.fyConfigs.map((fyRest) => ({
                  ...fyRest,
                  monthCols: Array.isArray(fyRest.monthCols)
                    ? fyRest.monthCols.map(({ tabName: _tn, ...mRest }) => mRest)
                    : fyRest.monthCols,
                }))
              : budgetData.fyConfigs,
          };
          return res.status(200).json(cleanBudget);
        }
        return res.status(200).json(budgetData);
      }

      const data = await fetchExpensesData(
        clientName || "Client",
        clientSheetId,
        bypassCache === "true" || bypassCache === true,
        { minBypassAgeMs: sessionUser.isAdmin ? 0 : 15000 }
      );
      if (!sessionUser.isAdmin && data) {
        const stripMonthTabNames = (months) =>
          Array.isArray(months) ? months.map(({ tabName: _tn, ...mRest }) => mRest) : months;
        const cleanData = {
          ...data,
          months: stripMonthTabNames(data.months),
          fyConfigs: Array.isArray(data.fyConfigs)
            ? data.fyConfigs.map((fyRest) => ({
                ...fyRest,
                monthCols: stripMonthTabNames(fyRest.monthCols),
              }))
            : data.fyConfigs,
        };
        delete cleanData.reconSheetId;
        return res.status(200).json(cleanData);
      }
      return res.status(200).json(data);
    } catch (err) {
      console.error("Error in GET /api/pma/expenses:", err);
      return res.status(500).json({
        success: false,
        error: sessionUser.isAdmin ? (err.message || "Failed to load expenses data") : sanitizeSpreadsheetTerms(err.message || "Failed to load expenses data")
      });
    }
  }

  // 3. POST Request: Save changes
  if (req.method === "POST") {
    if (!assertTrustedOrigin(req, res)) return;
    if (isReadOnlySession(sessionUser)) {
      return res.status(403).json({ success: false, error: "Read-only session cannot modify expenses." });
    }
    let {
      action,
      clientId = "",
      clientName,
      clientSheetId,
      sheetRow,
      category,
      vat,
      deliveryPct,
      cashScheduleMode,
      cashScheduleConfig,
      effectiveVatRate,
      targetDelivery,
      monthlyAmounts,
    } = req.body || {};

    if (!clientId && !clientSheetId && clientName) {
      try {
        const all = await getClients();
        const match = all.find((c) => c.clientName?.toLowerCase() === clientName.toLowerCase().trim());
        if (match) clientSheetId = match.clientSheetId;
      } catch (e) {
        console.warn("Failed to resolve client sheet in POST /api/pma/expenses:", e);
      }
    }

    if (!clientId && !clientSheetId) {
      return res.status(400).json({ success: false, error: "Missing required clientId or clientSheetId." });
    }

    const bindAuth = await assertSetupClientSheetBinding(sessionUser, {
      clientId,
      clientName,
      clientSheetId,
    });
    if (!bindAuth.authorized) {
      return res.status(bindAuth.status || 403).json({
        success: false,
        error: sessionUser.isAdmin ? (bindAuth.error || "Access denied to this client.") : "Access denied to this client."
      });
    }
    clientName = bindAuth.clientName || clientName;
    clientSheetId = clientSheetId || bindAuth.clientSheetId;
    if (!clientSheetId) {
      return res.status(400).json({ success: false, error: "Missing required clientSheetId." });
    }

    try {
      const outgoingItemUuid = req.body?.outgoingItemUuid || null;
      const sanitizeExpResult = (r) => {
        if (sessionUser.isAdmin || !r || typeof r !== "object") return r;
        const out = { ...r };
        if (typeof out.message === "string") out.message = sanitizeSpreadsheetTerms(out.message);
        if (typeof out.error === "string") out.error = sanitizeSpreadsheetTerms(out.error);
        return out;
      };
      // Action: save_metadata (Category, VAT, Delivery %)
      if (action === "save_metadata") {
        if (!sheetRow && !outgoingItemUuid) return res.status(400).json({ success: false, error: "row identifier is required" });
        const result = await saveExpenseMetadata({
          clientName: clientName || "Client",
          clientSheetId,
          sheetRow,
          outgoingItemUuid,
          category,
          vat,
          deliveryPct,
          ...(cashScheduleMode !== undefined ? { cashScheduleMode } : {}),
          ...(cashScheduleConfig !== undefined ? { cashScheduleConfig } : {}),
          ...(effectiveVatRate !== undefined ? { effectiveVatRate } : {}),
          userEmail: sessionUser.email,
        });
        return res.status(200).json(sanitizeExpResult(result));
      }

      // Action: toggle_delivery (move between delivery and non-delivery)
      if (action === "toggle_delivery") {
        if (!sheetRow && !outgoingItemUuid) return res.status(400).json({ success: false, error: "row identifier is required" });
        const result = await toggleExpenseDelivery({
          clientName: clientName || "Client",
          clientSheetId,
          sheetRow,
          outgoingItemUuid,
          targetDelivery,
          userEmail: sessionUser.email,
        });
        return res.status(200).json(sanitizeExpResult(result));
      }

      // Action: save_amounts (update monthly expense amounts)
      if (action === "save_amounts") {
        if (!sheetRow && !outgoingItemUuid) return res.status(400).json({ success: false, error: "row identifier is required" });
        const result = await saveExpenseAmount({
          clientName: clientName || "Client",
          clientSheetId,
          sheetRow,
          outgoingItemUuid,
          monthlyAmounts,
          cellNotes: req.body?.cellNotes,
          userEmail: sessionUser.email,
          confirmFormulaOverride: Boolean(req.body?.confirmFormulaOverride),
          isSysAdmin: Boolean(!sessionUser?.isReadOnly && (sessionUser?.isAdmin || sessionUser?.role === "Admin")),
        });
        if (result?.requiresFormulaOverride) {
          return res.status(result.statusCode || 409).json(sanitizeExpResult(result));
        }
        return res.status(200).json(sanitizeExpResult(result));
      }

      // Action: save_batch (batch update amounts and notes across rows/columns)
      if (action === "save_batch") {
        const updates = Array.isArray(req.body?.updates) ? req.body.updates : [];
        const cellNotes = Array.isArray(req.body?.cellNotes) ? req.body.cellNotes : [];
        const newCategories = Array.isArray(req.body?.newCategories) ? req.body.newCategories : [];
        if (updates.length > 1500 || cellNotes.length > 1500) {
          return res.status(400).json({ success: false, error: "Batch update size exceeds maximum limit (1500)." });
        }
        if (newCategories.length > 99) {
          return res.status(400).json({ success: false, error: "Cannot create more than 99 expense categories in one request." });
        }
        for (const nc of newCategories) {
          if (
            (Array.isArray(nc?.monthlyEntries) && nc.monthlyEntries.length > 36) ||
            (nc?.monthlyAmounts && typeof nc.monthlyAmounts === "object" && Object.keys(nc.monthlyAmounts).length > 36)
          ) {
            return res.status(400).json({ success: false, error: "Monthly entries per category cannot exceed 36." });
          }
        }
        const result = await saveExpenseBatch({
          clientName: clientName || "Client",
          clientSheetId,
          updates,
          cellNotes,
          newCategories,
          fyStartYm: String(req.body?.fyStartYm || "").trim(),
          userEmail: sessionUser.email,
          confirmFormulaOverride: Boolean(req.body?.confirmFormulaOverride),
          isSysAdmin: Boolean(!sessionUser?.isReadOnly && (sessionUser?.isAdmin || sessionUser?.role === "Admin")),
        });
        if (result?.requiresFormulaOverride) {
          return res.status(result.statusCode || 409).json(sanitizeExpResult(result));
        }
        return res.status(200).json(sanitizeExpResult(result));
      }

      // Action: add_expense (add into first available empty row)
      if (action === "add_expense") {
        if (!category || !String(category).trim()) {
          return res.status(400).json({ success: false, error: "Category name is required" });
        }
        const result = await addExpenseCategory({
          clientName: clientName || "Client",
          clientSheetId,
          category,
          vat,
          deliveryPct,
          ...(cashScheduleMode !== undefined ? { cashScheduleMode } : {}),
          ...(cashScheduleConfig !== undefined ? { cashScheduleConfig } : {}),
          ...(effectiveVatRate !== undefined ? { effectiveVatRate } : {}),
          fyStartYm: String(req.body?.fyStartYm || "").trim(),
          monthlyAmounts,
          userEmail: sessionUser.email,
        });
        return res.status(200).json(sanitizeExpResult(result));
      }

      // Action: set_fy_visibility (pin or hide £0 expense rows for a specific FY)
      if (action === "set_fy_visibility") {
        const fyStartYm = String(req.body?.fyStartYm || "").trim();
        const visibility = String(req.body?.visibility || "pinned").trim().toLowerCase();
        const items = Array.isArray(req.body?.items) ? req.body.items : [];
        if (items.length === 0 || items.length > 250) {
          return res.status(400).json({
            success: false,
            error: "items must contain between 1 and 250 entries.",
          });
        }
        const result = await setOutgoingItemsFyVisibilityDirect({
          clientId,
          clientSheetId,
          clientName: clientName || "Client",
          fyStartYm,
          visibility,
          items,
        });
        return res.status(200).json(sanitizeExpResult(result));
      }

      // Action: import_expenses_spreadsheet (import parsed FY expenses from Excel/CSV)
      if (action === "import_expenses_spreadsheet") {
        const fyIdx = req.body?.fyIdx ?? 0;
        const mode = req.body?.mode === "fill_zeros_only" ? "fill_zeros_only" : "overwrite";
        const clearUnlisted = Boolean(req.body?.clearUnlisted);
        const syncMetadata = Boolean(req.body?.syncMetadata);
        const matchedMonthIndices = Array.isArray(req.body?.matchedMonthIndices)
          ? req.body.matchedMonthIndices
          : null;
        const items = Array.isArray(req.body?.items) ? req.body.items : [];
        if (items.length === 0) {
          return res.status(400).json({ success: false, error: "At least one expense row is required to import." });
        }
        if (items.length > 99) {
          return res.status(400).json({ success: false, error: "Cannot import more than 99 expense categories in one request." });
        }
        if (matchedMonthIndices && matchedMonthIndices.length > 12) {
          return res.status(400).json({ success: false, error: "matchedMonthIndices cannot exceed 12 months." });
        }
        for (const it of items) {
          if (Array.isArray(it?.months) && it.months.length > 12) {
            return res.status(400).json({ success: false, error: "Monthly values per category cannot exceed 12." });
          }
        }
        const result = await importExpensesFySpreadsheet({
          clientName: clientName || "Client",
          clientSheetId,
          fyIdx,
          mode,
          clearUnlisted,
          syncMetadata,
          matchedMonthIndices,
          items,
          userEmail: sessionUser.email || "",
          confirmFormulaOverride: Boolean(req.body?.confirmFormulaOverride),
          isSysAdmin: Boolean(!sessionUser?.isReadOnly && (sessionUser?.isAdmin || sessionUser?.role === "Admin")),
        });
        if (result?.requiresFormulaOverride) {
          return res.status(result.statusCode || 409).json(sanitizeExpResult(result));
        }
        return res.status(200).json(sanitizeExpResult(result));
      }

      return res.status(400).json({ success: false, error: `Unknown action: ${action}` });
    } catch (err) {
      console.error("Error in POST /api/pma/expenses:", err);
      const status = Number.isInteger(err?.statusCode) ? err.statusCode : 500;
      return res.status(status).json({
        success: false,
        error: sessionUser.isAdmin ? (err.message || "Failed to save expenses") : sanitizeSpreadsheetTerms(err.message || "Failed to save expenses")
      });
    } finally {
      if (clientName) {
        await flushImmediateAndScheduleBackgroundClientRecomputes(null, clientName).catch(() => { });
      }
    }
  }

  res.setHeader("Allow", ["GET", "POST"]);
  return res.status(405).json({ success: false, error: `Method ${req.method} Not Allowed` });
}
