import { resolveLiveSessionUser, getTrustedClientIp, checkRateLimit } from "../../../services/authService.js";
import {
  fetchNBToFindData,
  saveNBToFindSettings,
  saveNBToFindMonthlyValues,
} from "../../../services/nbToFindService.js";
import { getClients } from "../../../services/workspaces.js";
import { assertSetupClientSheetBinding, canAccessPma, isReadOnlySession } from "../../../services/userPermissions.js";
import { installSheetIdBoundary } from "../../../services/sheetTokenService.js";
import { assertTrustedOrigin, sanitizeSpreadsheetTerms } from "../../../utils/helpers.js";
import { flushImmediateAndScheduleBackgroundClientRecomputes } from "../../../services/masterEngineService.js";

function sanitizeNbPostResponse_(result, isSysAdmin) {
  if (!result || typeof result !== "object" || isSysAdmin) return result;
  const out = { ...result };
  if (typeof out.message === "string") out.message = sanitizeSpreadsheetTerms(out.message);
  if (typeof out.error === "string") out.error = sanitizeSpreadsheetTerms(out.error);
  if (Array.isArray(out.formulaConflicts)) {
    out.formulaConflicts = out.formulaConflicts.map((c) => {
      if (!c || typeof c !== "object") return c;
      const { cellRef: _ccr, formula: _cf, ...cRest } = c;
      return {
        ...cRest,
        ...(typeof cRest.fieldName === "string" ? { fieldName: sanitizeSpreadsheetTerms(cRest.fieldName) } : {}),
        ...(typeof cRest.message === "string" ? { message: sanitizeSpreadsheetTerms(cRest.message) } : {}),
      };
    });
  }
  return out;
}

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

  // 2. GET Request: Fetch NBtoFind data
  if (req.method === "GET") {
    let { clientId = "", clientName, clientSheetId, bypassCache } = req.query;

    if (!clientId && !clientSheetId && clientName) {
      try {
        const all = await getClients();
        const match = all.find((c) => c.clientName?.toLowerCase() === clientName.toLowerCase().trim());
        if (match) clientSheetId = match.clientSheetId;
      } catch (e) {
        console.warn("Failed to resolve client sheet in GET /api/pma/nbtofind:", e);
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

    try {
      const data = await fetchNBToFindData(
        clientName || "Client",
        clientSheetId,
        bypassCache === "true" || bypassCache === true,
        { minBypassAgeMs: sessionUser.isAdmin ? 0 : 15000 }
      );
      if (!sessionUser.isAdmin && data && typeof data === "object") {
        const { inputsReadMode: _irm, masterSheetId: _msId, clientSheetId: _csId, ...safeData } = data;
        if (safeData.sections && typeof safeData.sections === "object") {
          const cleanSections = { ...safeData.sections };
          for (const [sk, sv] of Object.entries(cleanSections)) {
            if (!sv || typeof sv !== "object" || !sv.fyData) continue;
            const cleanFyData = { ...sv.fyData };
            for (const [fk, fv] of Object.entries(cleanFyData)) {
              if (!fv || !Array.isArray(fv.months)) continue;
              cleanFyData[fk] = {
                ...fv,
                months: fv.months.map((m) =>
                  m && typeof m === "object" && typeof m.note === "string"
                    ? { ...m, note: sanitizeSpreadsheetTerms(m.note) }
                    : m
                ),
              };
            }
            cleanSections[sk] = { ...sv, fyData: cleanFyData };
          }
          safeData.sections = cleanSections;
        }
        return res.status(200).json(safeData);
      }
      return res.status(200).json(data);
    } catch (err) {
      console.error("Error in GET /api/pma/nbtofind:", err);
      return res.status(500).json({
        success: false,
        error: sessionUser.isAdmin ? (err.message || "Failed to load NB to find data") : sanitizeSpreadsheetTerms(err.message || "Failed to load NB to find data")
      });
    }
  }

  // 3. POST Request: Save changes
  if (req.method === "POST") {
    if (!assertTrustedOrigin(req, res)) return;
    if (isReadOnlySession(sessionUser)) {
      return res.status(403).json({ success: false, error: "Read-only session cannot modify NB to find data." });
    }
    let {
      action,
      clientId = "",
      clientName,
      clientSheetId,
      sheetRow,
      fieldKey,
      useTargets,
      useBudgetForIncomeTargets,
      fyStartYm,
      directCostsPercentage,
      directContractorCostsPct,
      directPassthroughCostsPct,
      monthlyValues,
    } = req.body || {};

    if (!clientId && !clientSheetId && clientName) {
      try {
        const all = await getClients();
        const match = all.find((c) => c.clientName?.toLowerCase() === clientName.toLowerCase().trim());
        if (match) clientSheetId = match.clientSheetId;
      } catch (e) {
        console.warn("Failed to resolve client sheet in POST /api/pma/nbtofind:", e);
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

    try {
      // Action: save_settings (Cells A9, A12, and A21)
      if (action === "save_settings") {
        const isSysAdmin = Boolean(!sessionUser?.isReadOnly && (sessionUser?.isAdmin || sessionUser?.role === "Admin"));
        const cleanFyStartYm = typeof fyStartYm === "string" && /^\d{4}-(0[1-9]|1[0-2])$/.test(fyStartYm.trim())
          ? fyStartYm.trim()
          : "";
        const result = await saveNBToFindSettings({
          clientName: clientName || "Client",
          clientSheetId,
          useTargets,
          useBudgetForIncomeTargets,
          fyStartYm: cleanFyStartYm,
          directCostsPercentage,
          directContractorCostsPct,
          directPassthroughCostsPct,
          userEmail: sessionUser.email,
        });
        return res.status(200).json(sanitizeNbPostResponse_(result, isSysAdmin));
      }

      // Action: save_monthly_values (Row 3, Row 5, Row 10, or Row 25)
      if (action === "save_monthly_values") {
        if (!sheetRow && !fieldKey) return res.status(400).json({ success: false, error: "sheetRow or fieldKey is required" });
        const valCount = Array.isArray(monthlyValues)
          ? monthlyValues.length
          : (monthlyValues && typeof monthlyValues === "object" ? Object.keys(monthlyValues).length : 0);
        const noteCount = Array.isArray(req.body?.cellNotes)
          ? req.body.cellNotes.length
          : (req.body?.cellNotes && typeof req.body?.cellNotes === "object" ? Object.keys(req.body.cellNotes).length : 0);
        if (valCount > 500 || noteCount > 500) {
          return res.status(400).json({ success: false, error: "Too many monthly values or cell notes in request (max 500)." });
        }
        const isSysAdmin = Boolean(!sessionUser?.isReadOnly && (sessionUser?.isAdmin || sessionUser?.role === "Admin"));
        const result = await saveNBToFindMonthlyValues({
          clientName: clientName || "Client",
          clientSheetId,
          sheetRow,
          fieldKey: fieldKey || null,
          monthlyValues,
          cellNotes: req.body?.cellNotes,
          userEmail: sessionUser.email,
          confirmFormulaOverride: Boolean(req.body?.confirmFormulaOverride),
          isSysAdmin,
        });
        const cleanResult = sanitizeNbPostResponse_(result, isSysAdmin);
        if (cleanResult?.requiresFormulaOverride) {
          return res.status(cleanResult.statusCode || 409).json(cleanResult);
        }
        return res.status(200).json(cleanResult);
      }

      return res.status(400).json({ success: false, error: `Unknown action: ${action}` });
    } catch (err) {
      console.error("Error in POST /api/pma/nbtofind:", err);
      return res.status(500).json({
        success: false,
        error: sessionUser.isAdmin ? (err.message || "Failed to save NB to find data") : sanitizeSpreadsheetTerms(err.message || "Failed to save NB to find data")
      });
    } finally {
      if (clientName) {
        await flushImmediateAndScheduleBackgroundClientRecomputes(null, clientName).catch(() => {});
      }
    }
  }

  res.setHeader("Allow", ["GET", "POST"]);
  return res.status(405).json({ success: false, error: `Method ${req.method} Not Allowed` });
}
