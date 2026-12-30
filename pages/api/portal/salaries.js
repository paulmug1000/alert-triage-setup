import { resolveLiveSessionUser, checkRateLimit, getTrustedClientIp } from "../../../services/authService.js";
import { toOptionalInt } from "../../../utils/rowNumHelpers.js";
import { getSheetsClient } from "../../../services/sheetsClient.js";
import {
  resolveAuthorizedApiTenant,
  isUuidString,
  sanitizeFormulaInput,
  isReadOnlySession,
  canAccessPma,
} from "../../../services/userPermissions.js";
import { installSheetIdBoundary } from "../../../services/sheetTokenService.js";
import { assertClientPortalLive, assertPortalBudgetAllowed } from "../../../services/setupService.js";
import { invalidatePmaClientCache, resolvePortalCache } from "../../../services/cacheService.js";
import { isSupabaseControlPlaneActive } from "../../../services/supabaseClient.js";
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
  saveProfitShareRelease,
  saveEmploymentAllowanceActual,
  saveEmploymentAllowanceOpeningBalance,
} from "../../../services/salariesService.js";
import { loadTenantKeyInfo } from "../../../services/tenantKeyInfoService.js";
import { flushImmediateAndScheduleBackgroundClientRecomputes, resolveSupabaseSheetContext } from "../../../services/masterEngineService.js";
import { loadClientContinuousMetricSeries, extendSalariesDataFromSeries } from "../../../services/metricSeriesService.js";
import {
  listClientEmployeeAdjustments,
  saveEmployeeAdjustment,
  deleteEmployeeAdjustment,
  toggleEmployeeAdjustment,
  saveClientDefaultMaternityPolicy,
  saveClientSmallEmployersRelief,
  saveStatutoryRecoveryActualDirect,
} from "../../../services/employeeAdjustmentsService.js";
import { assertTrustedOrigin, sanitizeSpreadsheetTerms, normalizeLocalizedNumericString_ } from "../../../utils/helpers.js";

function sanitizeAdjustmentsForPortal(list, isSysAdmin) {
  if (isSysAdmin || !Array.isArray(list)) return list;
  return list.map((adj) => {
    if (!adj || typeof adj !== "object") return adj;
    const { sheet_row_num: _srn, ...rest } = adj;
    return rest;
  });
}

function sanitizeRulesForPortal(rules, isSysAdmin) {
  if (isSysAdmin || !Array.isArray(rules)) return rules;
  return rules.map((r) => {
    if (!r || typeof r !== "object") return r;
    const { sheetRow: _sr, excludedSheetRows: _esr, ...rest } = r;
    return rest;
  });
}

function sanitizeFormulaConflictResponse(result, isSysAdmin) {
  if (isSysAdmin || !result || typeof result !== "object") return result;
  const conflicts = Array.isArray(result.formulaConflicts)
    ? result.formulaConflicts.map((c) => {
        if (!c || typeof c !== "object") return c;
        const {
          formula: _f,
          cellRef: _cr,
          sheetRow: _sr,
          colLetter: _cl,
          existingFormula: _ef,
          ...rest
        } = c;
        return {
          ...rest,
          ...(typeof rest.label === "string" ? { label: sanitizeSpreadsheetTerms(rest.label) } : {}),
          ...(typeof rest.message === "string" ? { message: sanitizeSpreadsheetTerms(rest.message) } : {}),
        };
      })
    : [];
  return {
    ...result,
    ...(typeof result.error === "string" ? { error: sanitizeSpreadsheetTerms(result.error) } : {}),
    formulaConflicts: conflicts,
  };
}

function sanitizeInboundRulesForPortal(rules, isSysAdmin) {
  if (isSysAdmin || !Array.isArray(rules)) return rules;
  return rules.map((r) => {
    if (!r || typeof r !== "object") return r;
    const { sheetRow: _sr, excludedSheetRows: _esr, ...rest } = r;
    return rest;
  });
}

const STANDARD_PORTAL_HIDDEN_COORD_KEYS = new Set([
  "masterSheetId",
  "clientSheetId",
  "inputsReadMode",
  "sheetRow",
  "sheet_row_num",
  "colLetter",
  "colStartLetter",
  "colEndLetter",
  "colStartIdx",
  "totalColLetter",
  "excludedSheetRows",
]);

function stripSheetCoordinatesDeep(value) {
  if (Array.isArray(value)) {
    return value.map(stripSheetCoordinatesDeep);
  }
  if (!value || typeof value !== "object") return value;
  const out = {};
  for (const [k, v] of Object.entries(value)) {
    if (STANDARD_PORTAL_HIDDEN_COORD_KEYS.has(k)) continue;
    out[k] = v && typeof v === "object" ? stripSheetCoordinatesDeep(v) : v;
  }
  return out;
}

function redactSalariesPayloadForRole(payload, { isSysAdmin = false, hasPmaAccess = false } = {}) {
  if (!payload || typeof payload !== "object" || isSysAdmin) return payload;
  if (hasPmaAccess) {
    const { masterSheetId: _ms, clientSheetId: _cs, ...rest } = payload;
    return rest;
  }
  return {
    ...stripSheetCoordinatesDeep(payload),
    salaryIncreaseRules: sanitizeRulesForPortal(payload.salaryIncreaseRules, false),
    temporaryAdjustments: sanitizeAdjustmentsForPortal(payload.temporaryAdjustments, false),
  };
}

export default async function handler(req, res) {
  if (req.method !== "GET" && req.method !== "POST") {
    res.setHeader("Allow", ["GET", "POST"]);
    return res.status(405).json({ success: false, error: "Method not allowed. Use GET or POST." });
  }
  if (req.method === "POST" && !assertTrustedOrigin(req, res)) return;

  const sessionUser = await resolveLiveSessionUser(req, res);
  if (!sessionUser) {
    return res.status(401).json({ success: false, error: "Unauthorized: Active session required." });
  }

  installSheetIdBoundary(req, res, sessionUser);

  const rl = await checkRateLimit(
    req.method === "GET" ? "portal-salaries-read" : "portal-salaries",
    sessionUser.email || getTrustedClientIp(req),
    req.method === "GET" ? 90 : 40,
    60
  );
  if (!rl.allowed) {
    return res.status(429).json({ success: false, error: "Too many requests. Please wait a moment and try again." });
  }

  const isSenior = Boolean(
    sessionUser.isSenior ||
      sessionUser.role === "Senior (Restricted)" ||
      String(sessionUser.role || "").toLowerCase().includes("senior")
  );
  if (isSenior) {
    return res.status(403).json({ success: false, error: "Forbidden: Senior users cannot access or modify salaries." });
  }

  const isSysAdmin = Boolean(!sessionUser.isReadOnly && (sessionUser.isAdmin || sessionUser.role === "Admin"));
  const hasPmaAccess = Boolean(!sessionUser.isReadOnly && canAccessPma(sessionUser));

  if (req.method === "GET") {
    const reqClientId = String(req.query?.clientId || "").trim();
    const reqClientSheetId = String(req.query?.clientSheetId || "").trim();
    const reqClientName = String(req.query?.clientName || "").trim();
    const bypassRequested = req.query?.bypassCache === "true" || req.query?.bypassCache === true;

    if (!reqClientId && !reqClientSheetId) {
      return res.status(400).json({ success: false, error: "Missing required clientId." });
    }

    try {
      let auth = await resolveAuthorizedApiTenant(sessionUser, {
        clientId: reqClientId,
        clientSheetId: reqClientSheetId,
        clientName: reqClientName,
        sheets: null,
      });
      if (!auth.authorized && auth.status === 403 && !(await isSupabaseControlPlaneActive().catch(() => false))) {
        const sheets = await getSheetsClient();
        auth = await resolveAuthorizedApiTenant(sessionUser, {
          clientId: reqClientId,
          clientSheetId: reqClientSheetId,
          clientName: reqClientName,
          sheets,
        });
      }
      if (!auth.authorized) {
        return res.status(auth.status || 403).json({
          success: false,
          error: isSysAdmin ? auth.error : sanitizeSpreadsheetTerms(auth.error || "Access denied."),
        });
      }
      const verifiedClientName = auth.clientName || reqClientName || "Client";
      const cleanClientSheetId = auth.clientSheetId;
      const liveGate = await assertClientPortalLive(sessionUser, verifiedClientName, res);
      if (!liveGate.allowed) return;

      res.setHeader("Cache-Control", "no-store, no-cache, must-revalidate, proxy-revalidate");

      const shouldBypass = Boolean(bypassRequested && !isReadOnlySession(sessionUser));
      const isAutoRefresh = req.query?.autoRefresh === "true";
      const cacheKey = `pulse:portal:salaries:${cleanClientSheetId}`;

      const result = await resolvePortalCache({
        cacheKey,
        bypassCache: shouldBypass,
        isAutoRefresh,
        isReadOnly: isReadOnlySession(sessionUser),
        minBypassAgeMs: isSysAdmin ? 0 : 15000,
        l1TtlSecs: 60,
        redisTtlSecs: 86400,
        isValidPayload: (p) => Boolean(p && Array.isArray(p.employees)),
        fetchFreshFn: async () => {
          const data = await getSalariesData({
            clientName: verifiedClientName,
            masterSheetId: auth.masterSheetId,
            clientSheetId: cleanClientSheetId,
            bypassCache: shouldBypass,
            minBypassAgeMs: isSysAdmin ? 0 : 15000,
          });

          let enriched = data;
          try {
            const sbCtx = await resolveSupabaseSheetContext({
              spreadsheetId: cleanClientSheetId,
              clientId: reqClientId || auth.clientId || "",
              clientName: verifiedClientName,
            }).catch(() => null);
            if (
              sbCtx?.clientId &&
              (sbCtx.phase9CalcMode === "pure_relational" ||
                sbCtx.gridStorageRetired === true ||
                (sbCtx.inputsMode === "relational" && sbCtx.inputsReadMode === "relational"))
            ) {
              const series = await loadClientContinuousMetricSeries(sbCtx, {
                includeInputs: true,
                bypassCache: shouldBypass,
              }).catch(() => null);
              if (series) {
                enriched = extendSalariesDataFromSeries(series, data);
              }
            }
          } catch {
            // Keep base 3-FY salaries payload if series extension is unavailable
          }
          return enriched;
        },
      });

      const redacted = redactSalariesPayloadForRole(structuredClone(result.data), { isSysAdmin, hasPmaAccess });
      return res.status(200).json({
        ...redacted,
        fromCache: Boolean(result.fromCache),
        staleRevalidating: Boolean(result.staleRevalidating),
      });
    } catch (err) {
      console.error("❌ GET /api/portal/salaries error:", err);
      const status = Number.isInteger(err?.statusCode) && err.statusCode >= 400 && err.statusCode < 600 ? err.statusCode : 500;
      return res.status(status).json({
        success: false,
        error: isSysAdmin ? err.message || "Failed to load salaries data." : sanitizeSpreadsheetTerms(err.message || "Failed to load salaries data."),
      });
    }
  }

  const body = req.body || {};
  const action = String(body.action || "").trim();
  const isReadPreview =
    action === "preview_pull_budget_salary_increase_rules" ||
    action === "list_temporary_adjustments";

  if (!isReadPreview && isReadOnlySession(sessionUser)) {
    return res.status(403).json({
      success: false,
      error: "Pulse is read-only when logged in with a one-time password.",
    });
  }

  const reqClientId = String(body.clientId || "").trim();
  const reqClientSheetId = String(body.clientSheetId || "").trim();
  const reqClientName = String(body.clientName || "").trim();

  if (!reqClientId && !reqClientSheetId) {
    return res.status(400).json({ success: false, error: "Missing required clientId." });
  }

  let sheets = null;
  let verifiedClientName = "";
  let cleanClientSheetId = "";

  try {
    let auth = await resolveAuthorizedApiTenant(sessionUser, {
      clientId: reqClientId,
      clientSheetId: reqClientSheetId,
      clientName: reqClientName,
      sheets: null,
    });
    if (!auth.authorized && auth.status === 403 && !(await isSupabaseControlPlaneActive().catch(() => false))) {
      sheets = await getSheetsClient();
      auth = await resolveAuthorizedApiTenant(sessionUser, {
        clientId: reqClientId,
        clientSheetId: reqClientSheetId,
        clientName: reqClientName,
        sheets,
      });
    }
    if (!auth.authorized) {
      return res.status(auth.status || 403).json({
        success: false,
        error: isSysAdmin ? auth.error : sanitizeSpreadsheetTerms(auth.error || "Access denied."),
      });
    }
    verifiedClientName = auth.clientName;
    cleanClientSheetId = auth.clientSheetId;
    const verifiedMasterSheetId = auth.masterSheetId || "";

    const liveGate = await assertClientPortalLive(sessionUser, verifiedClientName, res);
    if (!liveGate.allowed) return;

    const invalidateAllCaches = async () => {
      try {
        const sbCtx = await import("../../../services/masterEngineService.js")
          .then(({ resolveSupabaseSheetContext }) =>
            resolveSupabaseSheetContext({ clientName: verifiedClientName, spreadsheetId: cleanClientSheetId })
          )
          .catch(() => null);
        await invalidatePmaClientCache(cleanClientSheetId, sbCtx?.masterSheetId || null, [
          "outgoings",
          "expenses",
          "salaries",
          "nbtofind",
          "budget",
          "views",
          "dashboard",
          "performance",
          "cash",
          "jobs",
        ]);
      } catch (cacheErr) {
        console.warn("Cache invalidation warning:", cacheErr?.message);
      }
    };

    if (action === "add_employee") {
      const rawEmp = body.employeeData && typeof body.employeeData === "object" ? body.employeeData : null;
      if (!rawEmp) {
        return res.status(400).json({ success: false, error: "Employee details are required." });
      }
      const cleanName = sanitizeFormulaInput(String(rawEmp.name || "").trim());
      if (!cleanName) {
        return res.status(400).json({ success: false, error: "Employee name is required." });
      }
      if (cleanName.length > 150) {
        return res.status(400).json({ success: false, error: "Employee name must be 150 characters or fewer." });
      }
      const delRaw = String(rawEmp.deliveryPct ?? "0%").replace(/%/g, "").trim();
      const delNum = delRaw === "" ? 0 : Number(delRaw);
      if (!Number.isFinite(delNum) || delNum < 0 || delNum > 100) {
        return res.status(400).json({ success: false, error: "Delivery % must be between 0 and 100." });
      }

      const tki = auth.clientId ? await loadTenantKeyInfo(auth.clientId).catch(() => null) : null;
      const thousandsSep = tki?.thousands_separator || (String(tki?.currency_symbol || "").trim() === "€" ? "." : ",");
      const normalizeNumStr = (v) => {
        if (typeof v === "string" && thousandsSep === ".") {
          const s = v.trim();
          if (s && !s.startsWith("=") && !s.startsWith("'")) {
            return sanitizeFormulaInput(normalizeLocalizedNumericString_(s, thousandsSep), thousandsSep);
          }
        }
        return sanitizeFormulaInput(v ?? "", thousandsSep);
      };

      const cleanEmp = {
        name: cleanName,
        role: sanitizeFormulaInput(String(rawEmp.role || "").trim(), thousandsSep),
        fteSalary: normalizeNumStr(rawEmp.fteSalary ?? "0"),
        fte: normalizeNumStr(rawEmp.fte ?? "1.00"),
        startDate: sanitizeFormulaInput(String(rawEmp.startDate || "").trim(), thousandsSep),
        endDate: sanitizeFormulaInput(String(rawEmp.endDate || "").trim(), thousandsSep),
        deliveryPct: `${Math.round(delNum * 100) / 100}%`,
        studentLoan: String(rawEmp.studentLoan || "").toLowerCase().startsWith("y") ? "Yes" : "No",
        pension: String(rawEmp.pension || "").toLowerCase().startsWith("y") ? "Yes" : "No",
      };

      const result = await saveEmployeeData({
        clientSheetId: cleanClientSheetId,
        clientName: verifiedClientName,
        sheetRow: null,
        employeeUuid: null,
        employeeData: cleanEmp,
        sessionUser,
      });
      await invalidateAllCaches();
      return res.status(200).json({
        success: true,
        employeeUuid: result.employeeUuid || null,
        message: "Employee added successfully.",
      });
    }

    if (action === "delete_employee") {
      const empUuid = String(body.employeeUuid || "").trim();
      if (!empUuid || !isUuidString(empUuid)) {
        return res.status(400).json({ success: false, error: "A valid employee identifier is required." });
      }
      const result = await deleteEmployeeData({
        clientSheetId: cleanClientSheetId,
        clientName: verifiedClientName,
        sheetRow: null,
        employeeUuid: empUuid,
        sessionUser,
      });
      await invalidateAllCaches();
      return res.status(200).json({
        success: true,
        deletedName: result.deletedName || "Employee",
        message: result.message || "Employee removed.",
      });
    }

    if (action === "save_salary_increase_rules") {
      const rules = Array.isArray(body.rules) ? body.rules : null;
      if (!rules || rules.length > 200) {
        return res.status(400).json({ success: false, error: "rules must be an array of at most 200 items." });
      }
      const budgetGate = body.alsoApplyToBudget
        ? await assertPortalBudgetAllowed(sessionUser, { clientId: auth.clientId || reqClientId, clientName: verifiedClientName })
        : { allowed: false };
      const safeInbound = sanitizeInboundRulesForPortal(rules, isSysAdmin);
      const result = await saveLiveSalaryIncreaseRules({
        masterSheetId: verifiedMasterSheetId,
        clientSheetId: cleanClientSheetId,
        clientName: verifiedClientName,
        rules: safeInbound,
        alsoApplyToBudget: Boolean(body.alsoApplyToBudget && budgetGate.allowed),
        alsoApplyToBudgetFyStartYms:
          body.alsoApplyToBudget && budgetGate.allowed && Array.isArray(body.alsoApplyToBudgetFyStartYms)
            ? body.alsoApplyToBudgetFyStartYms
            : [],
        sessionUser,
      });
      await invalidateAllCaches();
      return res.status(200).json({
        success: true,
        salaryIncreaseRules: sanitizeRulesForPortal(result.salaryIncreaseRules, isSysAdmin),
      });
    }

    if (action === "preview_pull_budget_salary_increase_rules") {
      const budgetGate = await assertPortalBudgetAllowed(sessionUser, {
        clientId: auth.clientId || reqClientId,
        clientName: verifiedClientName,
      });
      if (!budgetGate.allowed) {
        return res.status(budgetGate.status || 403).json({
          success: false,
          error: budgetGate.error || "Budget functionality is not enabled for this workspace.",
        });
      }
      const rawFyStartYm = String(body.fyStartYm || "").trim();
      const rawFyIdx = body.fyIdx;
      const result = await previewPullBudgetSalaryIncreaseRules({
        masterSheetId: verifiedMasterSheetId,
        clientSheetId: cleanClientSheetId,
        clientName: verifiedClientName,
        fyStartYm: /^\d{4}-\d{2}$/.test(rawFyStartYm) ? rawFyStartYm : "",
        fyIdx: toOptionalInt(rawFyIdx, { min: 0 }),
      });
      return res.status(200).json({
        success: true,
        perFyListsEnabled: Boolean(result.perFyListsEnabled),
        availableFys: Array.isArray(result.availableFys) ? result.availableFys : [],
        selectedFyStartYm: result.selectedFyStartYm || "",
        sourceRules: sanitizeRulesForPortal(result.sourceRules, isSysAdmin),
        totalSourceCount: result.totalSourceCount,
      });
    }

    if (action === "save_amount_override") {
      const { sheetRow, employeeUuid, employeeName, colLetterStart, monthKey, amounts } = body;
      const amtCount = Array.isArray(amounts)
        ? amounts.length
        : (amounts && typeof amounts === "object" ? Object.keys(amounts).length : 0);
      if (amtCount > 500) {
        return res.status(400).json({ success: false, error: "Too many salary override entries (max 500)." });
      }
      const result = await saveSalaryAmountOverride({
        masterSheetId: verifiedMasterSheetId,
        clientSheetId: cleanClientSheetId,
        clientName: verifiedClientName,
        sheetRow: isSysAdmin && sheetRow !== undefined && sheetRow !== null ? parseInt(sheetRow, 10) : null,
        employeeUuid: employeeUuid || null,
        employeeName: employeeName || "",
        colLetterStart: isSysAdmin ? colLetterStart : null,
        monthKey: monthKey || null,
        amounts,
        sessionUser,
        confirmFormulaOverride: Boolean(body.confirmFormulaOverride),
        isSysAdmin,
      });
      if (result?.requiresFormulaOverride) {
        return res.status(result.statusCode || 409).json(sanitizeFormulaConflictResponse(result, isSysAdmin));
      }
      await invalidateAllCaches();
      return res.status(200).json(isSysAdmin ? result : stripSheetCoordinatesDeep(result));
    }

    if (action === "save_actuals_batch") {
      const { monthKey, colLetterStart, monthLabel, entries } = body;
      if (!Array.isArray(entries) || entries.length < 1 || entries.length > 50) {
        return res.status(400).json({
          success: false,
          error: "Please provide between 1 and 50 employee actual entries.",
        });
      }
      const safeEntries = isSysAdmin
        ? entries
        : entries.map((e) => (e && typeof e === "object" ? { ...e, sheetRow: null } : e));
      const result = await saveSalaryActualsBatch({
        masterSheetId: verifiedMasterSheetId,
        clientSheetId: cleanClientSheetId,
        clientName: verifiedClientName,
        monthKey: monthKey || null,
        colLetterStart: isSysAdmin ? (colLetterStart || null) : null,
        monthLabel: monthLabel || "",
        entries: safeEntries,
        sessionUser,
        confirmFormulaOverride: Boolean(body.confirmFormulaOverride),
        isSysAdmin,
      });
      if (result?.requiresFormulaOverride) {
        return res.status(result.statusCode || 409).json(sanitizeFormulaConflictResponse(result, isSysAdmin));
      }
      await invalidateAllCaches();
      return res.status(200).json(isSysAdmin ? result : stripSheetCoordinatesDeep(result));
    }

    if (action === "copy_salary_month") {
      const { sourceMonthKey, targetMonthKey, sourceLabel, targetLabel, clearTargetOnlyEmployees } = body;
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
        masterSheetId: verifiedMasterSheetId,
        clientSheetId: cleanClientSheetId,
        clientName: verifiedClientName,
        sourceMonthKey: String(sourceMonthKey).trim(),
        targetMonthKey: String(targetMonthKey).trim(),
        sourceLabel: String(sourceLabel || "").trim(),
        targetLabel: String(targetLabel || "").trim(),
        clearTargetOnlyEmployees: Boolean(clearTargetOnlyEmployees),
        sessionUser,
        confirmFormulaOverride: Boolean(body.confirmFormulaOverride),
        isSysAdmin,
      });
      if (result?.requiresFormulaOverride) {
        return res.status(result.statusCode || 409).json(sanitizeFormulaConflictResponse(result, isSysAdmin));
      }
      await invalidateAllCaches();
      return res.status(200).json(isSysAdmin ? result : stripSheetCoordinatesDeep(result));
    }

    if (action === "save_forecast_override") {
      const { sheetRow, employeeUuid, employeeName, monthKey, monthKeys, salaryAmount, clear } = body;
      const resolvedMonthKeys = Array.isArray(monthKeys) ? monthKeys : (monthKey ? [monthKey] : []);
      if (resolvedMonthKeys.length < 1 || resolvedMonthKeys.length > 36) {
        return res.status(400).json({ success: false, error: "Please select between 1 and 36 months." });
      }
      const result = await saveSalaryForecastOverride({
        masterSheetId: verifiedMasterSheetId,
        clientSheetId: cleanClientSheetId,
        clientName: verifiedClientName,
        sheetRow: isSysAdmin && sheetRow !== undefined && sheetRow !== null ? parseInt(sheetRow, 10) : null,
        employeeUuid: employeeUuid || null,
        employeeName: employeeName || "",
        monthKeys: resolvedMonthKeys,
        salaryAmount,
        clear: Boolean(clear),
        sessionUser,
      });
      await invalidateAllCaches();
      return res.status(200).json(isSysAdmin ? result : stripSheetCoordinatesDeep(result));
    }

    if (action === "save_profit_share_release") {
      const { monthKey, amount, clear } = body;
      if (!monthKey || !/^\d{4}-\d{2}$/.test(String(monthKey).trim())) {
        return res.status(400).json({ success: false, error: "Valid monthKey (YYYY-MM) is required." });
      }
      const result = await saveProfitShareRelease({
        masterSheetId: verifiedMasterSheetId,
        clientSheetId: cleanClientSheetId,
        clientName: verifiedClientName,
        monthKey: String(monthKey).trim(),
        amount,
        clear: Boolean(clear),
        sessionUser,
      });
      await invalidateAllCaches();
      return res.status(200).json(result);
    }

    if (action === "save_ea_actual") {
      const { monthKey, amount, source, clear } = body;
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
        masterSheetId: verifiedMasterSheetId,
        clientSheetId: cleanClientSheetId,
        clientName: verifiedClientName,
        monthKey: cleanYm,
        amount,
        source: String(source || "manual").trim().slice(0, 60) || "manual",
        clear: isClearing,
        sessionUser,
      });
      await invalidateAllCaches();
      return res.status(200).json(result);
    }

    if (action === "save_ea_opening_balance") {
      const { amount, clear } = body;
      const isClearing = Boolean(clear) || amount === "" || amount === null || amount === undefined;
      if (!isClearing) {
        const parsed = Number(typeof amount === "string" ? amount.replace(/[£$€,\s]/g, "").trim() : amount);
        if (!Number.isFinite(parsed) || parsed < 0 || parsed > 100_000) {
          return res.status(400).json({ success: false, error: "Opening Employment Allowance balance must be between 0 and 100,000." });
        }
      }
      const result = await saveEmploymentAllowanceOpeningBalance({
        masterSheetId: verifiedMasterSheetId,
        clientSheetId: cleanClientSheetId,
        clientName: verifiedClientName,
        amount,
        clear: isClearing,
        sessionUser,
      });
      await invalidateAllCaches();
      return res.status(200).json(result);
    }

    if (
      action === "list_temporary_adjustments" ||
      action === "save_temporary_adjustment" ||
      action === "delete_temporary_adjustment" ||
      action === "toggle_temporary_adjustment" ||
      action === "save_default_maternity_policy" ||
      action === "save_small_employers_relief" ||
      action === "save_statutory_recovery_actual"
    ) {
      const sbCtx = await resolveSupabaseSheetContext({
        clientId: auth.clientId || reqClientId,
        clientName: verifiedClientName,
        spreadsheetId: cleanClientSheetId,
      });
      if (!sbCtx?.clientId) {
        return res.status(404).json({ success: false, error: "Client workspace not found." });
      }

      if (action === "list_temporary_adjustments") {
        const data = await listClientEmployeeAdjustments({ sbCtx, scope: "live" });
        return res.status(200).json({
          success: true,
          ...data,
          adjustments: sanitizeAdjustmentsForPortal(data.adjustments, isSysAdmin),
        });
      }

      if (action === "save_temporary_adjustment") {
        const result = await saveEmployeeAdjustment({
          sbCtx,
          scope: "live",
          adjustmentId: body.adjustmentId || null,
          payload: body.adjustment && typeof body.adjustment === "object" ? body.adjustment : body,
          sessionUser,
        });
        await invalidateAllCaches();
        return res.status(200).json({
          ...result,
          adjustments: sanitizeAdjustmentsForPortal(result.adjustments, isSysAdmin),
        });
      }

      if (action === "delete_temporary_adjustment") {
        const result = await deleteEmployeeAdjustment({
          sbCtx,
          adjustmentId: body.adjustmentId,
          sessionUser,
        });
        await invalidateAllCaches();
        return res.status(200).json({
          ...result,
          adjustments: sanitizeAdjustmentsForPortal(result.adjustments, isSysAdmin),
        });
      }

      if (action === "toggle_temporary_adjustment") {
        const result = await toggleEmployeeAdjustment({
          sbCtx,
          adjustmentId: body.adjustmentId,
          enabled: body.enabled,
          sessionUser,
        });
        await invalidateAllCaches();
        return res.status(200).json({
          ...result,
          adjustments: sanitizeAdjustmentsForPortal(result.adjustments, isSysAdmin),
        });
      }

      if (action === "save_default_maternity_policy") {
        const result = await saveClientDefaultMaternityPolicy({
          sbCtx,
          policy: body.policy || {},
          sessionUser,
        });
        await invalidateAllCaches();
        return res.status(200).json(result);
      }

      if (action === "save_small_employers_relief") {
        const result = await saveClientSmallEmployersRelief({
          sbCtx,
          eligible: body.eligible,
          sessionUser,
        });
        await invalidateAllCaches();
        return res.status(200).json(result);
      }

      if (action === "save_statutory_recovery_actual") {
        const result = await saveStatutoryRecoveryActualDirect({
          sbCtx,
          monthKey: body.monthKey,
          amount: body.amount,
          source: body.source || "manual",
          clear: Boolean(body.clear),
          sessionUser,
        });
        await invalidateAllCaches();
        return res.status(200).json(result);
      }
    }

    return res.status(400).json({ success: false, error: "Invalid action specified." });
  } catch (err) {
    console.error(`❌ /api/portal/salaries (action=${action}) error:`, err);
    const status = Number.isInteger(err?.statusCode) && err.statusCode >= 400 && err.statusCode < 600 ? err.statusCode : 500;
    const msg = status < 500 || isSysAdmin
      ? (err.message || "Salaries request failed.")
      : "Salaries request failed.";
    return res.status(status).json({
      success: false,
      error: isSysAdmin ? msg : sanitizeSpreadsheetTerms(msg),
    });
  } finally {
    if (req.method === "POST" && verifiedClientName) {
      await flushImmediateAndScheduleBackgroundClientRecomputes(sheets, verifiedClientName).catch(() => {});
    }
  }
}
