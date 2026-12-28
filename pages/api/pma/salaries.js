import { resolveLiveSessionUser, getTrustedClientIp, checkRateLimit } from "../../../services/authService.js";
import { toOptionalInt } from "../../../utils/rowNumHelpers.js";
import {
  getSalariesData,
  saveEmployeeData,
  deleteEmployeeData,
  saveLiveSalaryIncreaseRules,
  previewPullBudgetSalaryIncreaseRules,
  saveSalaryAmountOverride,
  saveSalaryActualsBatch,
  copySalaryMonth,
  saveSalaryForecastOverride,
  saveDividendsData,
  saveProfitShareRelease,
  saveEmploymentAllowanceActual,
  saveEmploymentAllowanceOpeningBalance,
} from "../../../services/salariesService.js";
import { getClients } from "../../../services/workspaces.js";
import { assertSetupClientSheetBinding, canAccessPma, isReadOnlySession } from "../../../services/userPermissions.js";
import { installSheetIdBoundary } from "../../../services/sheetTokenService.js";
import { assertTrustedOrigin, sanitizeSpreadsheetTerms } from "../../../utils/helpers.js";
import { flushImmediateAndScheduleBackgroundClientRecomputes, resolveSupabaseSheetContext } from "../../../services/masterEngineService.js";
import { loadClientContinuousMetricSeries, extendSalariesDataFromSeries } from "../../../services/metricSeriesService.js";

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

  // 2. GET Request: Fetch Salaries & Dividends
  if (req.method === "GET") {
    let { clientId = "", clientName, masterSheetId, clientSheetId, bypassCache } = req.query;

    if (!clientId && !clientSheetId && clientName) {
      try {
        const all = await getClients();
        const match = all.find((c) => c.clientName?.toLowerCase() === clientName.toLowerCase().trim());
        if (match) {
          masterSheetId = masterSheetId || match.masterSheetId;
          clientSheetId = clientSheetId || match.clientSheetId;
        }
      } catch (e) {
        console.warn("Failed to resolve client sheets in GET /api/pma/salaries:", e);
      }
    }

    if (!clientId && !clientSheetId && !masterSheetId) {
      return res.status(400).json({
        success: false,
        error: "Missing required clientId or clientSheetId parameter.",
      });
    }

    const bindAuth = await assertSetupClientSheetBinding(sessionUser, {
      clientId,
      clientName,
      masterSheetId,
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
    masterSheetId = masterSheetId || bindAuth.masterSheetId;

    try {
      const shouldBypass = (bypassCache === "true" || bypassCache === true) && !isReadOnlySession(sessionUser);
      const data = await getSalariesData({
        clientName: clientName || "Client",
        masterSheetId,
        clientSheetId,
        bypassCache: shouldBypass,
        minBypassAgeMs: sessionUser.isAdmin ? 0 : 15000,
      });

      let enriched = data;
      try {
        const sbCtx = await resolveSupabaseSheetContext({
          spreadsheetId: clientSheetId || masterSheetId,
          clientId: clientId || bindAuth.clientId || "",
          clientName: clientName || "",
        }).catch(() => null);
        if (
          sbCtx?.clientId &&
          (sbCtx.phase9CalcMode === "pure_relational" ||
            sbCtx.gridStorageRetired === true ||
            (sbCtx.inputsMode === "relational" && sbCtx.inputsReadMode === "relational"))
        ) {
          const series = await loadClientContinuousMetricSeries(sbCtx, {
            includeInputs: false,
            bypassCache: shouldBypass,
          }).catch(() => null);
          if (series) {
            enriched = extendSalariesDataFromSeries(series, data);
          }
        }
      } catch {
        // Keep base 3-FY salaries payload if series extension is unavailable
      }

      if (!sessionUser.isAdmin && enriched) {
        const { masterSheetId: _msId, clientSheetId: _csId, ...safeData } = enriched;
        return res.status(200).json(safeData);
      }

      return res.status(200).json(enriched);
    } catch (err) {
      console.error("Error in GET /api/pma/salaries:", err);
      return res.status(500).json({
        success: false,
        error: sessionUser.isAdmin ? (err.message || "Failed to load salaries data") : sanitizeSpreadsheetTerms(err.message || "Failed to load salaries data")
      });
    }
  }

  // 3. POST Request: Save modifications
  if (req.method === "POST") {
    if (!assertTrustedOrigin(req, res)) return;
    let { action, clientId = "", clientName, masterSheetId, clientSheetId } = req.body || {};
    const isReadPreview = action === "preview_pull_budget_salary_increase_rules";
    if (!isReadPreview && isReadOnlySession(sessionUser)) {
      return res.status(403).json({ success: false, error: "Read-only session cannot modify salaries." });
    }

    if (!clientId && !masterSheetId && !clientSheetId) {
      return res.status(400).json({
        success: false,
        error: "Missing required clientId, masterSheetId or clientSheetId parameter.",
      });
    }

    const bindAuth = await assertSetupClientSheetBinding(sessionUser, {
      clientId,
      clientName,
      masterSheetId,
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
    masterSheetId = masterSheetId || bindAuth.masterSheetId;

    try {
      if (action === "save_employee") {
        const { sheetRow, employeeUuid, employeeData } = req.body;
        const result = await saveEmployeeData({
          masterSheetId,
          clientSheetId,
          clientName: clientName || "Client",
          sheetRow: sheetRow !== undefined && sheetRow !== null ? parseInt(sheetRow, 10) : null,
          employeeUuid: employeeUuid || null,
          employeeData,
          sessionUser,
        });
        return res.status(200).json(result);
      }

      if (action === "delete_employee") {
        const { sheetRow, employeeUuid } = req.body || {};
        const result = await deleteEmployeeData({
          masterSheetId,
          clientSheetId,
          clientName: clientName || "Client",
          sheetRow: sheetRow !== undefined && sheetRow !== null ? parseInt(sheetRow, 10) : null,
          employeeUuid: employeeUuid || null,
          sessionUser,
        });
        return res.status(200).json(result);
      }

      if (action === "save_salary_increase_rules") {
        const rules = Array.isArray(req.body?.rules) ? req.body.rules : null;
        if (!rules || rules.length > 200) {
          return res.status(400).json({ success: false, error: "rules must be an array of at most 200 items." });
        }
        const result = await saveLiveSalaryIncreaseRules({
          masterSheetId,
          clientSheetId,
          clientName: clientName || "Client",
          rules,
          alsoApplyToBudget: Boolean(req.body?.alsoApplyToBudget),
          alsoApplyToBudgetFyStartYms: Array.isArray(req.body?.alsoApplyToBudgetFyStartYms)
            ? req.body.alsoApplyToBudgetFyStartYms
            : [],
          sessionUser,
        });
        return res.status(200).json(result);
      }

      if (action === "preview_pull_budget_salary_increase_rules") {
        const rawFyStartYm = String(req.body?.fyStartYm || "").trim();
        const rawFyIdx = req.body?.fyIdx;
        const result = await previewPullBudgetSalaryIncreaseRules({
          masterSheetId,
          clientSheetId,
          clientName: clientName || "Client",
          fyStartYm: /^\d{4}-\d{2}$/.test(rawFyStartYm) ? rawFyStartYm : "",
          fyIdx: toOptionalInt(rawFyIdx, { min: 0 }),
        });
        return res.status(200).json(result);
      }

      if (action === "save_amount_override") {
        const { sheetRow, employeeUuid, employeeName, colLetterStart, monthKey, amounts } = req.body;
        const amtCount = Array.isArray(amounts)
          ? amounts.length
          : (amounts && typeof amounts === "object" ? Object.keys(amounts).length : 0);
        if (amtCount > 500) {
          return res.status(400).json({ success: false, error: "Too many salary override entries (max 500)." });
        }
        const result = await saveSalaryAmountOverride({
          masterSheetId,
          clientSheetId,
          clientName: clientName || "Client",
          sheetRow: sheetRow !== undefined && sheetRow !== null ? parseInt(sheetRow, 10) : null,
          employeeUuid: employeeUuid || null,
          employeeName: employeeName || "",
          colLetterStart,
          monthKey: monthKey || null,
          amounts,
          sessionUser,
          confirmFormulaOverride: Boolean(req.body?.confirmFormulaOverride),
          isSysAdmin: Boolean(!sessionUser?.isReadOnly && (sessionUser?.isAdmin || sessionUser?.role === "Admin")),
        });
        if (result?.requiresFormulaOverride) {
          return res.status(result.statusCode || 409).json(result);
        }
        return res.status(200).json(result);
      }

      if (action === "save_actuals_batch") {
        const { monthKey, colLetterStart, monthLabel, entries } = req.body;
        if (!Array.isArray(entries) || entries.length < 1 || entries.length > 50) {
          return res.status(400).json({
            success: false,
            error: "Please provide between 1 and 50 employee actual entries.",
          });
        }
        const result = await saveSalaryActualsBatch({
          masterSheetId,
          clientSheetId,
          clientName: clientName || "Client",
          monthKey: monthKey || null,
          colLetterStart: colLetterStart || null,
          monthLabel: monthLabel || "",
          entries,
          sessionUser,
          confirmFormulaOverride: Boolean(req.body?.confirmFormulaOverride),
          isSysAdmin: Boolean(!sessionUser?.isReadOnly && (sessionUser?.isAdmin || sessionUser?.role === "Admin")),
        });
        if (result?.requiresFormulaOverride) {
          return res.status(result.statusCode || 409).json(result);
        }
        return res.status(200).json(result);
      }

      if (action === "copy_salary_month") {
        const { sourceMonthKey, targetMonthKey, sourceLabel, targetLabel, clearTargetOnlyEmployees } = req.body || {};
        const ymRe = /^\d{4}-\d{2}$/;
        if (!ymRe.test(String(sourceMonthKey || "").trim()) || !ymRe.test(String(targetMonthKey || "").trim())) {
          return res.status(400).json({
            success: false,
            error: "Valid sourceMonthKey and targetMonthKey (YYYY-MM) are required.",
          });
        }
        if (String(sourceMonthKey).trim() === String(targetMonthKey).trim()) {
          return res.status(400).json({
            success: false,
            error: "Source month and target month must be different.",
          });
        }
        const result = await copySalaryMonth({
          masterSheetId,
          clientSheetId,
          clientName: clientName || "Client",
          sourceMonthKey: String(sourceMonthKey).trim(),
          targetMonthKey: String(targetMonthKey).trim(),
          sourceLabel: String(sourceLabel || "").trim(),
          targetLabel: String(targetLabel || "").trim(),
          clearTargetOnlyEmployees: Boolean(clearTargetOnlyEmployees),
          sessionUser,
          confirmFormulaOverride: Boolean(req.body?.confirmFormulaOverride),
          isSysAdmin: Boolean(!sessionUser?.isReadOnly && (sessionUser?.isAdmin || sessionUser?.role === "Admin")),
        });
        if (result?.requiresFormulaOverride) {
          return res.status(result.statusCode || 409).json(result);
        }
        return res.status(200).json(result);
      }

      if (action === "save_forecast_override") {
        const { sheetRow, employeeUuid, employeeName, monthKey, monthKeys, salaryAmount, clear } = req.body;
        const resolvedMonthKeys = Array.isArray(monthKeys) ? monthKeys : (monthKey ? [monthKey] : []);
        if (resolvedMonthKeys.length < 1 || resolvedMonthKeys.length > 36) {
          return res.status(400).json({ success: false, error: "Please select between 1 and 36 months." });
        }
        const result = await saveSalaryForecastOverride({
          masterSheetId,
          clientSheetId,
          clientName: clientName || "Client",
          sheetRow: sheetRow !== undefined && sheetRow !== null ? parseInt(sheetRow, 10) : null,
          employeeUuid: employeeUuid || null,
          employeeName: employeeName || "",
          monthKeys: resolvedMonthKeys,
          salaryAmount,
          clear: Boolean(clear),
          sessionUser,
        });
        return res.status(200).json(result);
      }

      if (action === "save_dividends") {
        const { sheetRow, outgoingItemUuid, deliveryPct, monthlyAmounts, description } = req.body;
        const divCount = Array.isArray(monthlyAmounts)
          ? monthlyAmounts.length
          : (monthlyAmounts && typeof monthlyAmounts === "object" ? Object.keys(monthlyAmounts).length : 0);
        if (divCount > 500) {
          return res.status(400).json({ success: false, error: "Too many monthly dividend entries (max 500)." });
        }
        const result = await saveDividendsData({
          clientSheetId,
          masterSheetId,
          clientName: clientName || "Client",
          sheetRow: parseInt(sheetRow || 118, 10),
          outgoingItemUuid: outgoingItemUuid || null,
          deliveryPct,
          monthlyAmounts,
          description,
          sessionUser,
          confirmFormulaOverride: Boolean(req.body?.confirmFormulaOverride),
          isSysAdmin: Boolean(!sessionUser?.isReadOnly && (sessionUser?.isAdmin || sessionUser?.role === "Admin")),
        });
        if (result?.requiresFormulaOverride) {
          return res.status(result.statusCode || 409).json(result);
        }
        return res.status(200).json(result);
      }

      if (action === "save_profit_share_release") {
        const { monthKey, amount, clear } = req.body || {};
        if (!monthKey || !/^\d{4}-\d{2}$/.test(String(monthKey).trim())) {
          return res.status(400).json({ success: false, error: "Valid monthKey (YYYY-MM) is required." });
        }
        const result = await saveProfitShareRelease({
          masterSheetId,
          clientSheetId,
          clientName: clientName || "Client",
          monthKey: String(monthKey).trim(),
          amount,
          clear: Boolean(clear),
          sessionUser,
        });
        return res.status(200).json(result);
      }

      if (action === "save_ea_actual") {
        const { monthKey, amount, source, clear } = req.body || {};
        const cleanYm = String(monthKey || "").trim();
        if (!/^\d{4}-\d{2}$/.test(cleanYm)) {
          return res.status(400).json({ success: false, error: "Valid monthKey (YYYY-MM) is required." });
        }
        const isClearing = Boolean(clear);
        if (!isClearing) {
          const parsed = Number(typeof amount === "string" ? amount.replace(/[£$€,\s]/g, "").trim() : amount);
          if (amount === "" || amount === null || amount === undefined || !Number.isFinite(parsed) || parsed < 0 || parsed > 100_000) {
            return res.status(400).json({ success: false, error: "Actual Employment Allowance amount must be between 0 and 100,000." });
          }
        }
        const result = await saveEmploymentAllowanceActual({
          masterSheetId,
          clientSheetId,
          clientName: clientName || "Client",
          monthKey: cleanYm,
          amount,
          source: String(source || "manual").trim().slice(0, 60) || "manual",
          clear: isClearing,
          sessionUser,
        });
        return res.status(200).json(result);
      }

      if (action === "save_ea_opening_balance") {
        const { amount, clear } = req.body || {};
        const isClearing = Boolean(clear) || amount === "" || amount === null || amount === undefined;
        if (!isClearing) {
          const parsed = Number(typeof amount === "string" ? amount.replace(/[£$€,\s]/g, "").trim() : amount);
          if (!Number.isFinite(parsed) || parsed < 0 || parsed > 100_000) {
            return res.status(400).json({ success: false, error: "Opening Employment Allowance balance must be between 0 and 100,000." });
          }
        }
        const result = await saveEmploymentAllowanceOpeningBalance({
          masterSheetId,
          clientSheetId,
          clientName: clientName || "Client",
          amount,
          clear: isClearing,
          sessionUser,
        });
        return res.status(200).json(result);
      }

      return res.status(400).json({ success: false, error: `Unknown action: ${action}` });
    } catch (err) {
      console.error(`Error in POST /api/pma/salaries (action=${action}):`, err);
      const status = Number.isInteger(err?.statusCode) ? err.statusCode : 500;
      return res.status(status).json({
        success: false,
        error: sessionUser.isAdmin ? (err.message || "Failed to save salaries data") : sanitizeSpreadsheetTerms(err.message || "Failed to save salaries data")
      });
    } finally {
      if (clientName) {
        await flushImmediateAndScheduleBackgroundClientRecomputes(null, clientName).catch(() => { });
      }
    }
  }

  return res.status(405).json({ success: false, error: "Method not allowed. Use GET or POST." });
}
