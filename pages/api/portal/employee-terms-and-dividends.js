import { resolveLiveSessionUser, checkRateLimit, getTrustedClientIp } from "../../../services/authService.js";
import {
  resolveAuthorizedApiTenant,
  canViewSalariesAndDividends,
  isReadOnlySession,
} from "../../../services/userPermissions.js";
import { installSheetIdBoundary } from "../../../services/sheetTokenService.js";
import { assertClientPortalLive, assertPortalBudgetAllowed } from "../../../services/setupService.js";
import {
  listClientEmployeeTerms,
  saveEmployeeTerm,
  deleteEmployeeTerm,
  saveEmployeeNiSettings,
} from "../../../services/employeeTermsService.js";
import {
  getClientDirectorDividends,
  saveDirectorDividendSchedule,
  saveDirectorDividendItemCell,
  deleteDirectorDividendSchedule,
} from "../../../services/directorDividendsService.js";
import { assertTrustedOrigin, sanitizeSpreadsheetTerms } from "../../../utils/helpers.js";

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
    req.method === "GET" ? "portal-emp-terms-read" : "portal-emp-terms-write",
    sessionUser.email || getTrustedClientIp(req),
    req.method === "GET" ? 90 : 40,
    60
  );
  if (!rl.allowed) {
    return res.status(429).json({ success: false, error: "Too many requests. Please try again shortly." });
  }

  if (!canViewSalariesAndDividends(sessionUser)) {
    return res.status(403).json({
      success: false,
      error: "Forbidden: Senior users cannot access or modify salaries or dividends.",
    });
  }

  const isSysAdmin = Boolean(!sessionUser.isReadOnly && (sessionUser.isAdmin || sessionUser.role === "Admin"));
  const body = req.method === "POST" ? req.body || {} : {};
  const reqClientId = String((req.method === "GET" ? req.query?.clientId : body.clientId) || "").trim();
  const reqClientName = String((req.method === "GET" ? req.query?.clientName : body.clientName) || "").trim();

  if (!reqClientId) {
    return res.status(400).json({ success: false, error: "Missing required clientId." });
  }

  const auth = await resolveAuthorizedApiTenant(sessionUser, {
    clientId: reqClientId,
    clientName: reqClientName,
  });
  if (!auth.authorized) {
    return res.status(auth.status || 403).json({
      success: false,
      error: isSysAdmin ? auth.error : sanitizeSpreadsheetTerms(auth.error || "Access denied."),
    });
  }

  const verifiedClientName = auth.clientName || reqClientName || "Client";
  const liveGate = await assertClientPortalLive(sessionUser, verifiedClientName, res);
  if (!liveGate.allowed) return;

  try {
    if (req.method === "GET") {
      const [termsRes, divsRes] = await Promise.all([
        listClientEmployeeTerms({ clientId: auth.clientId, clientName: verifiedClientName }),
        getClientDirectorDividends({ clientId: auth.clientId, clientName: verifiedClientName }),
      ]);
      return res.status(200).json({
        success: true,
        termsSchemaReady: termsRes.schemaReady,
        employeeColsReady: termsRes.employeeColsReady,
        termsByEmployeeId: termsRes.termsByEmployeeId,
        dividendsTablesReady: divsRes.dividendsTablesReady,
        dividendSchedules: divsRes.schedules,
        dividendItemsByScheduleId: divsRes.itemsByScheduleId,
        compiledDividends: divsRes.compiled,
        horizonYms: divsRes.horizonYms,
      });
    }

    if (isReadOnlySession(sessionUser)) {
      return res.status(403).json({
        success: false,
        error: "Pulse is read-only when logged in with a one-time password.",
      });
    }

    const action = String(body.action || "").trim();
    const wantsBudgetSync = body.alsoSyncBudget !== false;
    let canSyncBudget = false;
    if (wantsBudgetSync) {
      const budgetGate = await assertPortalBudgetAllowed(sessionUser, {
        clientId: auth.clientId || reqClientId,
        clientName: verifiedClientName,
      }).catch(() => ({ allowed: false }));
      canSyncBudget = Boolean(budgetGate?.allowed);
    }
    if (action === "save_employee_term") {
      const result = await saveEmployeeTerm({
        clientId: auth.clientId,
        clientName: verifiedClientName,
        employeeId: body.employeeId,
        termId: body.termId || null,
        termData: body.termData || {},
        alsoSyncBudget: canSyncBudget,
        sessionUser,
      });
      return res.status(200).json(result);
    }

    if (action === "delete_employee_term") {
      const result = await deleteEmployeeTerm({
        clientId: auth.clientId,
        clientName: verifiedClientName,
        employeeId: body.employeeId,
        termId: body.termId,
        alsoSyncBudget: canSyncBudget,
        sessionUser,
      });
      return res.status(200).json(result);
    }

    if (action === "save_employee_ni_settings") {
      const result = await saveEmployeeNiSettings({
        clientId: auth.clientId,
        clientName: verifiedClientName,
        employeeId: body.employeeId,
        niCalculationMethod: body.niCalculationMethod,
        directorAppointedDate: body.directorAppointedDate || "",
        alsoSyncBudget: canSyncBudget,
        sessionUser,
      });
      return res.status(200).json(result);
    }

    if (action === "save_dividend_schedule") {
      const result = await saveDirectorDividendSchedule({
        clientId: auth.clientId,
        clientName: verifiedClientName,
        scheduleId: body.scheduleId || null,
        scheduleData: body.scheduleData || {},
        items: Array.isArray(body.items) ? body.items : null,
        generateSchedule: Boolean(body.generateSchedule),
        alsoSyncBudget: canSyncBudget,
        sessionUser,
      });
      return res.status(200).json(result);
    }

    if (action === "save_dividend_item_cell") {
      const result = await saveDirectorDividendItemCell({
        clientId: auth.clientId,
        clientName: verifiedClientName,
        scheduleId: body.scheduleId,
        periodYm: body.periodYm,
        amount: body.amount,
        status: body.status || "planned",
        notes: body.notes || "",
        alsoSyncBudget: canSyncBudget,
        sessionUser,
      });
      return res.status(200).json(result);
    }

    if (action === "delete_dividend_schedule") {
      const result = await deleteDirectorDividendSchedule({
        clientId: auth.clientId,
        clientName: verifiedClientName,
        scheduleId: body.scheduleId,
        alsoSyncBudget: canSyncBudget,
        sessionUser,
      });
      return res.status(200).json(result);
    }

    return res.status(400).json({ success: false, error: `Unknown action: ${action}` });
  } catch (err) {
    const status = Number.isInteger(err?.statusCode) && err.statusCode >= 400 && err.statusCode < 600 ? err.statusCode : 500;
    return res.status(status).json({
      success: false,
      error: isSysAdmin
        ? err?.message || "Failed to update employee terms or dividends."
        : sanitizeSpreadsheetTerms(err?.message || "Failed to update employee terms or dividends."),
    });
  }
}
