import { resolveLiveSessionUser, getTrustedClientIp, checkRateLimit } from "../../../services/authService.js";
import {
  assertSetupClientSheetBinding,
  canAccessPma,
  canViewSalariesAndDividends,
  isReadOnlySession,
} from "../../../services/userPermissions.js";
import { installSheetIdBoundary } from "../../../services/sheetTokenService.js";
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
    return res.status(401).json({ success: false, error: "Active session required." });
  }

  if (!canAccessPma(sessionUser)) {
    return res.status(403).json({ success: false, error: "Forbidden: Access restricted to Pulse Portal." });
  }

  if (!canViewSalariesAndDividends(sessionUser)) {
    return res.status(403).json({
      success: false,
      error: "Forbidden: Senior users cannot access or modify salaries or dividends.",
    });
  }

  installSheetIdBoundary(req, res, sessionUser);

  const rl = await checkRateLimit(
    req.method === "GET" ? "pma-emp-terms-read" : "pma-emp-terms-write",
    sessionUser.email || getTrustedClientIp(req),
    req.method === "GET" ? 120 : 60,
    60
  );
  if (!rl.allowed) {
    return res.status(429).json({ success: false, error: "Too many requests. Please retry shortly." });
  }

  const isSysAdmin = Boolean(!sessionUser.isReadOnly && (sessionUser.isAdmin || sessionUser.role === "Admin"));
  const body = req.method === "POST" ? req.body || {} : {};
  const src = req.method === "GET" ? req.query || {} : body;
  const reqClientId = String(src.clientId || "").trim();
  const reqClientName = String(src.clientName || "").trim();

  if (!reqClientId && !reqClientName) {
    return res.status(400).json({ success: false, error: "Missing required clientId." });
  }

  const bindAuth = await assertSetupClientSheetBinding(sessionUser, {
    clientId: reqClientId,
    clientName: reqClientName,
    clientSheetId: String(src.clientSheetId || "").trim(),
    masterSheetId: String(src.masterSheetId || "").trim(),
  });
  if (!bindAuth.authorized) {
    return res.status(bindAuth.status || 403).json({
      success: false,
      error: isSysAdmin ? bindAuth.error || "Access denied to this client." : "Access denied to this client.",
    });
  }
  const verifiedClientId = bindAuth.clientId || reqClientId;
  const verifiedClientName = bindAuth.clientName || reqClientName || "Client";

  try {
    if (req.method === "GET") {
      const [termsRes, divsRes] = await Promise.all([
        listClientEmployeeTerms({ clientId: verifiedClientId, clientName: verifiedClientName }),
        getClientDirectorDividends({ clientId: verifiedClientId, clientName: verifiedClientName }),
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
      return res.status(403).json({ success: false, error: "Read-only session cannot modify salaries or dividends." });
    }

    const action = String(body.action || "").trim();
    if (action === "save_employee_term") {
      return res.status(200).json(
        await saveEmployeeTerm({
          clientId: verifiedClientId,
          clientName: verifiedClientName,
          employeeId: body.employeeId,
          termId: body.termId || null,
          termData: body.termData || {},
          alsoSyncBudget: body.alsoSyncBudget !== false,
          sessionUser,
        })
      );
    }

    if (action === "delete_employee_term") {
      return res.status(200).json(
        await deleteEmployeeTerm({
          clientId: verifiedClientId,
          clientName: verifiedClientName,
          employeeId: body.employeeId,
          termId: body.termId,
          alsoSyncBudget: body.alsoSyncBudget !== false,
          sessionUser,
        })
      );
    }

    if (action === "save_employee_ni_settings") {
      return res.status(200).json(
        await saveEmployeeNiSettings({
          clientId: verifiedClientId,
          clientName: verifiedClientName,
          employeeId: body.employeeId,
          niCalculationMethod: body.niCalculationMethod,
          directorAppointedDate: body.directorAppointedDate || "",
          alsoSyncBudget: body.alsoSyncBudget !== false,
          sessionUser,
        })
      );
    }

    if (action === "save_dividend_schedule") {
      return res.status(200).json(
        await saveDirectorDividendSchedule({
          clientId: verifiedClientId,
          clientName: verifiedClientName,
          scheduleId: body.scheduleId || null,
          scheduleData: body.scheduleData || {},
          items: Array.isArray(body.items) ? body.items : null,
          generateSchedule: Boolean(body.generateSchedule),
          alsoSyncBudget: body.alsoSyncBudget !== false,
          sessionUser,
        })
      );
    }

    if (action === "save_dividend_item_cell") {
      return res.status(200).json(
        await saveDirectorDividendItemCell({
          clientId: verifiedClientId,
          clientName: verifiedClientName,
          scheduleId: body.scheduleId,
          periodYm: body.periodYm,
          amount: body.amount,
          status: body.status || "planned",
          notes: body.notes || "",
          alsoSyncBudget: body.alsoSyncBudget !== false,
          sessionUser,
        })
      );
    }

    if (action === "delete_dividend_schedule") {
      return res.status(200).json(
        await deleteDirectorDividendSchedule({
          clientId: verifiedClientId,
          clientName: verifiedClientName,
          scheduleId: body.scheduleId,
          alsoSyncBudget: body.alsoSyncBudget !== false,
          sessionUser,
        })
      );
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
