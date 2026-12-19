import { resolveLiveSessionUser, getTrustedClientIp, checkRateLimit } from "../../../services/authService.js";
import {
  listClientCashAdjustments,
  saveOneOffCashAdjustment,
  saveTimingShiftCashAdjustment,
  saveRecurringCashAdjustment,
  toggleCashAdjustmentActive,
  deleteCashAdjustment,
  retireReconCarryoverAdjustment,
} from "../../../services/cashAdjustmentsService.js";
import { fetchCashData, saveCashBankBreakdown } from "../../../services/cashEditService.js";
import { loadClientTaxBillsSchedule } from "../../../services/taxBillsService.js";
import { flushImmediateAndScheduleBackgroundClientRecomputes, resolveSupabaseSheetContext } from "../../../services/masterEngineService.js";
import { getClients } from "../../../services/workspaces.js";
import { assertSetupClientSheetBinding, canAccessPma, isReadOnlySession, getCanonicalAcSheetId } from "../../../services/userPermissions.js";
import { installSheetIdBoundary } from "../../../services/sheetTokenService.js";
import { assertTrustedOrigin, sanitizeSpreadsheetTerms } from "../../../utils/helpers.js";

if (typeof window !== "undefined") {
  throw new Error(
    "SECURITY VIOLATION: pages/api/pma/cash-adjustments.js must never run in browser code."
  );
}

function sanitizeAdjustmentItemForManager(item, isAdmin) {
  if (!item || isAdmin) return item;
  return {
    ...item,
    title: sanitizeSpreadsheetTerms(item.title || ""),
    clientNote: sanitizeSpreadsheetTerms(item.clientNote || ""),
    internalNote: sanitizeSpreadsheetTerms(item.internalNote || ""),
    formulaExpr: "",
    semanticFormula: "",
  };
}

function sanitizeScheduleForManager(sched, isAdmin) {
  if (!sched || isAdmin) return sched;
  return {
    ...sched,
    title: sanitizeSpreadsheetTerms(sched.title || ""),
    clientNote: sanitizeSpreadsheetTerms(sched.clientNote || ""),
    internalNote: sanitizeSpreadsheetTerms(sched.internalNote || ""),
  };
}

function buildActualClosingByMonth(cashData) {
  const map = Object.create(null);
  const monthCols = Array.isArray(cashData?.monthCols) ? cashData.monthCols : [];
  const t1Rows = Array.isArray(cashData?.table1Rows) ? cashData.table1Rows : [];
  const actualRow =
    t1Rows.find((r) => r?.rowKey === "t1_actual_closing_balance") ||
    t1Rows.find((r) => Number(r?.sheetRow) === 36) ||
    null;
  if (!actualRow || !Array.isArray(actualRow.cells)) return map;
  for (let i = 0; i < monthCols.length; i++) {
    const mk = String(monthCols[i]?.monthKey || "").trim();
    if (!/^\d{4}-\d{2}$/.test(mk)) continue;
    const cell = actualRow.cells[i];
    if (!cell) continue;
    map[mk] = {
      monthKey: mk,
      monthLabel: monthCols[i]?.label || mk,
      numericValue:
        cell.numericValue !== undefined && cell.numericValue !== null && Number.isFinite(Number(cell.numericValue))
          ? Number(cell.numericValue)
          : null,
      formattedValue: String(cell.formattedValue || cell.displayValue || "").trim(),
      isActual: Boolean(monthCols[i]?.isActual),
    };
  }
  return map;
}

function sanitizeTaxScheduleForManager(taxSchedule, isAdmin) {
  if (!taxSchedule || isAdmin) return taxSchedule;
  const redactList = (list = []) =>
    (list || []).map((b) => ({
      ...b,
      periodLabel: sanitizeSpreadsheetTerms(b.periodLabel || ""),
      existingBill: b.existingBill
        ? {
            ...b.existingBill,
            notes: sanitizeSpreadsheetTerms(b.existingBill.notes || ""),
          }
        : null,
    }));
  return {
    ...taxSchedule,
    vatBills: redactList(taxSchedule.vatBills),
    corpTaxBills: redactList(taxSchedule.corpTaxBills),
  };
}

export default async function handler(req, res) {
  const sessionUser = await resolveLiveSessionUser(req, res);
  if (!sessionUser) {
    return res.status(401).json({ success: false, error: "Active session required." });
  }
  if (!canAccessPma(sessionUser)) {
    return res.status(403).json({
      success: false,
      error: "Only administrators and client managers can manage cashflow adjustments.",
    });
  }

  installSheetIdBoundary(req, res, sessionUser);

  if (req.method === "GET") {
    const rl = await checkRateLimit("pma-view", sessionUser.email || getTrustedClientIp(req), 120, 60);
    if (!rl.allowed) {
      return res.status(429).json({ success: false, error: "Too many requests. Please retry shortly." });
    }

    let { clientId = "", clientName = "", clientSheetId = "" } = req.query;
    if (!clientId && !clientSheetId && clientName) {
      try {
        const all = await getClients();
        const match = all.find(
          (c) => c.clientName?.toLowerCase() === String(clientName).toLowerCase().trim()
        );
        if (match) clientId = match.clientId || match.id || "";
      } catch {}
    }
    if (!clientId && !clientSheetId) {
      return res.status(400).json({ success: false, error: "Missing required clientId parameter." });
    }

    const bindAuth = await assertSetupClientSheetBinding(sessionUser, {
      clientId,
      clientName,
      clientSheetId,
    });
    if (!bindAuth.authorized) {
      return res.status(bindAuth.status || 403).json({
        success: false,
        error: sessionUser.isAdmin
          ? bindAuth.error || "Access denied to this client."
          : "Access denied to this client.",
      });
    }
    const resolvedClientId = bindAuth.clientId || clientId;
    const resolvedClientName = bindAuth.clientName || clientName;
    let resolvedSheetId = clientSheetId || bindAuth.clientSheetId || "";
    if (!resolvedSheetId) {
      const sbCtx = await resolveSupabaseSheetContext({
        clientId: resolvedClientId,
        clientName: resolvedClientName,
      }).catch(() => null);
      resolvedSheetId = sbCtx?.clientSheetId || "";
    }

    try {
      const [adjRes, taxSchedule, cashData] = await Promise.all([
        listClientCashAdjustments({
          clientId: resolvedClientId,
          clientName: resolvedClientName,
          clientSheetId: resolvedSheetId,
        }),
        loadClientTaxBillsSchedule({
          clientId: resolvedClientId,
          clientName: resolvedClientName,
          clientSheetId: resolvedSheetId,
        }).catch(() => null),
        resolvedSheetId
          ? fetchCashData(resolvedClientName || "Client", resolvedSheetId, false, {
              minBypassAgeMs: sessionUser.isAdmin ? 0 : 15000,
            }).catch(() => null)
          : Promise.resolve(null),
      ]);

      const bankBreakdownsByMonth =
        cashData?.bankBreakdownsByMonth && typeof cashData.bankBreakdownsByMonth === "object"
          ? cashData.bankBreakdownsByMonth
          : {};
      const configuredBankAccounts = Array.isArray(cashData?.configuredBankAccounts)
        ? cashData.configuredBankAccounts
        : [];
      const actualClosingByMonth = buildActualClosingByMonth(cashData);

      return res.status(200).json({
        success: true,
        schemaReady: Boolean(adjRes.schemaReady),
        clientId: adjRes.clientId || resolvedClientId,
        clientName: adjRes.clientName || resolvedClientName,
        items: (adjRes.items || []).map((it) => sanitizeAdjustmentItemForManager(it, sessionUser.isAdmin)),
        schedules: (adjRes.schedules || []).map((s) => sanitizeScheduleForManager(s, sessionUser.isAdmin)),
        categories: adjRes.categories || [],
        taxSchedule: sanitizeTaxScheduleForManager(taxSchedule, sessionUser.isAdmin),
        bankBreakdownsByMonth,
        configuredBankAccounts,
        actualClosingByMonth,
        currencySymbol: taxSchedule?.currencySymbol || cashData?.currencySymbol || "£",
        thousandsSeparator: taxSchedule?.thousandsSeparator || cashData?.thousandsSeparator || ",",
        taxPaymentMethod: taxSchedule?.taxPaymentMethod || "Standard",
        horizonMonths: Array.isArray(taxSchedule?.horizonMonths) ? taxSchedule.horizonMonths : [],
      });
    } catch (err) {
      console.error("Error in GET /api/pma/cash-adjustments:", err);
      return res.status(500).json({
        success: false,
        error: sessionUser.isAdmin
          ? err.message || "Failed to load cash adjustments."
          : sanitizeSpreadsheetTerms(err.message || "Failed to load cash adjustments."),
      });
    }
  }

  if (req.method !== "POST") {
    return res.status(405).json({ success: false, error: "Method not allowed" });
  }

  if (!assertTrustedOrigin(req, res)) return;
  if (isReadOnlySession(sessionUser)) {
    return res.status(403).json({ success: false, error: "Read-only session cannot modify cash adjustments." });
  }

  const rl = await checkRateLimit("pma-edit", sessionUser.email || getTrustedClientIp(req), 60, 60);
  if (!rl.allowed) {
    return res.status(429).json({ success: false, error: "Too many requests. Please retry shortly." });
  }

  const body = req.body || {};
  const action = String(body.action || "").trim();
  let clientId = String(body.clientId || "").trim();
  let clientName = String(body.clientName || "").trim();
  let clientSheetId = String(body.clientSheetId || "").trim();

  if (!clientId && !clientSheetId && clientName) {
    try {
      const all = await getClients();
      const match = all.find((c) => c.clientName?.toLowerCase() === clientName.toLowerCase().trim());
      if (match) clientId = match.clientId || match.id || "";
    } catch {}
  }
  if (!clientId && !clientSheetId) {
    return res.status(400).json({ success: false, error: "Missing required clientId parameter." });
  }

  const bindAuth = await assertSetupClientSheetBinding(sessionUser, {
    clientId,
    clientName,
    clientSheetId,
  });
  if (!bindAuth.authorized) {
    return res.status(bindAuth.status || 403).json({
      success: false,
      error: sessionUser.isAdmin
        ? bindAuth.error || "Access denied to this client."
        : "Access denied to this client.",
    });
  }
  clientId = bindAuth.clientId || clientId;
  clientName = bindAuth.clientName || clientName;
  clientSheetId = clientSheetId || bindAuth.clientSheetId || "";
  if (!clientSheetId) {
    const sbCtx = await resolveSupabaseSheetContext({ clientId, clientName }).catch(() => null);
    clientSheetId = sbCtx?.clientSheetId || "";
  }

  const userEmail = sessionUser.email || "PMA User";
  const automationCommanderSheetId = getCanonicalAcSheetId();

  try {
    let result = null;
    if (action === "save_one_off") {
      result = await saveOneOffCashAdjustment({
        clientId,
        clientName,
        clientSheetId,
        payload: {
          id: body.id,
          targetRowKey: body.targetRowKey,
          categoryKey: body.categoryKey,
          periodYm: body.periodYm || body.monthKey,
          effectMode: body.effectMode,
          amount: body.amount,
          pipelineScope: body.pipelineScope,
          title: body.title,
          clientNote: body.clientNote,
          internalNote: body.internalNote,
          isActive: body.isActive,
        },
        userEmail,
      });
    } else if (action === "save_timing_shift") {
      result = await saveTimingShiftCashAdjustment({
        clientId,
        clientName,
        clientSheetId,
        payload: {
          scheduleId: body.scheduleId,
          targetRowKey: body.targetRowKey,
          categoryKey: body.categoryKey,
          fromYm: body.fromYm,
          toYm: body.toYm,
          amount: body.amount,
          shiftDirection: body.shiftDirection,
          pipelineScope: body.pipelineScope,
          title: body.title,
          clientNote: body.clientNote,
          internalNote: body.internalNote,
          isActive: body.isActive,
        },
        userEmail,
      });
    } else if (action === "save_recurring") {
      result = await saveRecurringCashAdjustment({
        clientId,
        clientName,
        clientSheetId,
        payload: {
          scheduleId: body.scheduleId,
          targetRowKey: body.targetRowKey,
          categoryKey: body.categoryKey,
          frequency: body.frequency,
          startYm: body.startYm,
          endYm: body.endYm,
          amount: body.amount ?? body.defaultAmount,
          pipelineScope: body.pipelineScope,
          title: body.title,
          clientNote: body.clientNote,
          internalNote: body.internalNote,
          isActive: body.isActive,
        },
        userEmail,
      });
    } else if (action === "toggle_active") {
      result = await toggleCashAdjustmentActive({
        clientId,
        clientName,
        clientSheetId,
        id: body.id,
        scheduleId: body.scheduleId,
        isActive: body.isActive,
        userEmail,
      });
    } else if (action === "delete") {
      result = await deleteCashAdjustment({
        clientId,
        clientName,
        clientSheetId,
        id: body.id,
        scheduleId: body.scheduleId,
        deleteScope: body.deleteScope,
        userEmail,
      });
    } else if (action === "retire_recon_carryover") {
      result = await retireReconCarryoverAdjustment({
        clientId,
        clientName,
        clientSheetId,
        itemId: body.itemId || body.id,
        newAmount: body.newAmount,
        userEmail,
      });
    } else if (action === "save_bank_breakdown") {
      if (!clientSheetId) {
        return res.status(400).json({ success: false, error: "Client workspace could not be resolved." });
      }
      const bankRes = await saveCashBankBreakdown({
        clientName: clientName || "Client",
        clientSheetId,
        monthKey: body.monthKey,
        accounts: Array.isArray(body.accounts) ? body.accounts : [],
        clear: Boolean(body.clear),
        userEmail,
        automationCommanderSheetId,
      });
      if (!sessionUser.isAdmin && bankRes && typeof bankRes === "object") {
        const { colIdx: _ci, cellRef: _cr, ...safeBankRes } = bankRes;
        return res.status(200).json(safeBankRes);
      }
      return res.status(200).json(bankRes);
    } else {
      return res.status(400).json({ success: false, error: `Unknown action: ${action || "none"}` });
    }

    return res.status(200).json({
      ...result,
      ...(result.item ? { item: sanitizeAdjustmentItemForManager(result.item, sessionUser.isAdmin) } : {}),
      ...(result.schedule ? { schedule: sanitizeScheduleForManager(result.schedule, sessionUser.isAdmin) } : {}),
      items: (result.items || []).map((it) => sanitizeAdjustmentItemForManager(it, sessionUser.isAdmin)),
      schedules: (result.schedules || []).map((s) => sanitizeScheduleForManager(s, sessionUser.isAdmin)),
    });
  } catch (err) {
    console.error(`Error in POST /api/pma/cash-adjustments (${action}):`, err);
    return res.status(400).json({
      success: false,
      error: sessionUser.isAdmin
        ? err.message || "Failed to save cash adjustment."
        : sanitizeSpreadsheetTerms(err.message || "Failed to save cash adjustment."),
    });
  } finally {
    await flushImmediateAndScheduleBackgroundClientRecomputes(null, clientName || clientSheetId).catch(() => {});
  }
}
