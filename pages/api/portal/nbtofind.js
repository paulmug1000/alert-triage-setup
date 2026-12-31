import { resolveLiveSessionUser, checkRateLimit, getTrustedClientIp } from "../../../services/authService.js";
import { getSheetsClient } from "../../../services/sheetsClient.js";
import {
  resolveAuthorizedApiTenant,
  sanitizeFormulaInput,
  isReadOnlySession,
  canAccessPma,
} from "../../../services/userPermissions.js";
import { installSheetIdBoundary } from "../../../services/sheetTokenService.js";
import { assertClientPortalLive } from "../../../services/setupService.js";
import { invalidatePmaClientCache } from "../../../services/cacheService.js";
import {
  fetchNBToFindData,
  saveNBToFindSettings,
  saveNBToFindMonthlyValues,
} from "../../../services/nbToFindService.js";
import { isSupabaseControlPlaneActive } from "../../../services/supabaseClient.js";
import { flushImmediateAndScheduleBackgroundClientRecomputes } from "../../../services/masterEngineService.js";
import { assertTrustedOrigin, sanitizeSpreadsheetTerms } from "../../../utils/helpers.js";

const ALLOWED_FIELD_KEYS = new Set([
  "manual_revenue_targets",
  "manual_direct_costs",
  "total_income_targets",
  "use_nb_flags",
]);

const STANDARD_PORTAL_HIDDEN_COORD_KEYS = new Set([
  "masterSheetId",
  "clientSheetId",
  "inputsReadMode",
  "sheetRow",
  "sheet_row_num",
  "colLetter",
  "colIdx",
  "startCol",
  "totalCol",
  "colStartLetter",
  "colEndLetter",
  "colStartIdx",
  "totalColLetter",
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

function sanitizeNotesDeep(value) {
  if (Array.isArray(value)) return value.map(sanitizeNotesDeep);
  if (!value || typeof value !== "object") return value;
  const out = {};
  for (const [k, v] of Object.entries(value)) {
    if (k === "note" && typeof v === "string") {
      out[k] = sanitizeSpreadsheetTerms(v);
    } else if (v && typeof v === "object") {
      out[k] = sanitizeNotesDeep(v);
    } else {
      out[k] = v;
    }
  }
  return out;
}

function redactNbToFindPayloadForRole(payload, { isSysAdmin = false, hasPmaAccess = false } = {}) {
  if (!payload || typeof payload !== "object" || isSysAdmin) return payload;
  if (hasPmaAccess) {
    const { masterSheetId: _ms, clientSheetId: _cs, inputsReadMode: _irm, ...rest } = payload;
    return sanitizeNotesDeep(rest);
  }
  return sanitizeNotesDeep(stripSheetCoordinatesDeep(payload));
}

function sanitizeNbPostResponse(result, isSysAdmin) {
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
  const { sheetRow: _sr, ...rest } = out;
  return rest;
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
    req.method === "GET" ? "portal-nbtofind-read" : "portal-nbtofind",
    sessionUser.email || getTrustedClientIp(req),
    req.method === "GET" ? 90 : 40,
    60
  );
  if (!rl.allowed) {
    return res.status(429).json({ success: false, error: "Too many requests. Please wait a moment and try again." });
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

      const data = await fetchNBToFindData(
        verifiedClientName,
        cleanClientSheetId,
        Boolean(bypassRequested && !isReadOnlySession(sessionUser)),
        { minBypassAgeMs: isSysAdmin ? 0 : 15000 }
      );

      return res.status(200).json(
        redactNbToFindPayloadForRole(data, { isSysAdmin, hasPmaAccess })
      );
    } catch (err) {
      console.error("❌ GET /api/portal/nbtofind error:", err);
      const status = Number.isInteger(err?.statusCode) && err.statusCode >= 400 && err.statusCode < 600 ? err.statusCode : 500;
      return res.status(status).json({
        success: false,
        error: isSysAdmin
          ? err.message || "Failed to load new business to find data."
          : sanitizeSpreadsheetTerms(err.message || "Failed to load new business to find data."),
      });
    }
  }

  // POST: Strictly gated to Admin & ClientManager (never Standard/Senior/OTP)
  if (isReadOnlySession(sessionUser) || !canAccessPma(sessionUser)) {
    return res.status(403).json({
      success: false,
      error: "Forbidden: Only Admins and Client Managers can modify new business targets.",
    });
  }

  const body = req.body || {};
  const action = String(body.action || "").trim();
  const reqClientId = String(body.clientId || "").trim();
  const reqClientSheetId = String(body.clientSheetId || "").trim();
  const reqClientName = String(body.clientName || "").trim();

  if (!reqClientId && !reqClientSheetId) {
    return res.status(400).json({ success: false, error: "Missing required clientId." });
  }

  let verifiedClientName = "";
  let cleanClientSheetId = "";
  let cleanMasterSheetId = null;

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

    verifiedClientName = auth.clientName || reqClientName || "Client";
    cleanClientSheetId = auth.clientSheetId;
    cleanMasterSheetId = auth.masterSheetId || null;

    const liveGate = await assertClientPortalLive(sessionUser, verifiedClientName, res);
    if (!liveGate.allowed) return;

    const invalidateAllCaches = async () => {
      await invalidatePmaClientCache(cleanClientSheetId, cleanMasterSheetId, [
        "nbtofind",
        "budget",
        "views",
        "dashboard",
        "performance",
        "cash",
        "jobs",
      ]).catch(() => {});
    };

    if (action === "save_settings") {
      const {
        useTargets,
        useBudgetForIncomeTargets,
        fyStartYm,
        directCostsPercentage,
        directContractorCostsPct,
        directPassthroughCostsPct,
      } = body;
      const cleanFyStartYm =
        typeof fyStartYm === "string" && /^\d{4}-(0[1-9]|1[0-2])$/.test(fyStartYm.trim())
          ? fyStartYm.trim()
          : "";
      const result = await saveNBToFindSettings({
        clientName: verifiedClientName,
        clientSheetId: cleanClientSheetId,
        useTargets,
        useBudgetForIncomeTargets,
        fyStartYm: cleanFyStartYm,
        directCostsPercentage,
        directContractorCostsPct,
        directPassthroughCostsPct,
        userEmail: sessionUser.email,
      });
      await invalidateAllCaches();
      return res.status(200).json(sanitizeNbPostResponse(result, isSysAdmin));
    }

    if (action === "save_monthly_values") {
      const fieldKey = String(body.fieldKey || "").trim();
      const monthlyValues = body.monthlyValues;
      const rawCellNotes = body.cellNotes;
      const confirmFormulaOverride = Boolean(body.confirmFormulaOverride);

      if (!ALLOWED_FIELD_KEYS.has(fieldKey)) {
        return res.status(400).json({ success: false, error: "Invalid or unsupported fieldKey specified." });
      }

      const valCount =
        monthlyValues && typeof monthlyValues === "object" && !Array.isArray(monthlyValues)
          ? Object.keys(monthlyValues).length
          : 0;
      const noteCount =
        rawCellNotes && typeof rawCellNotes === "object" && !Array.isArray(rawCellNotes)
          ? Object.keys(rawCellNotes).length
          : 0;
      if (valCount > 500 || noteCount > 500) {
        return res.status(400).json({ success: false, error: "Too many monthly values or cell notes in request (max 500)." });
      }

      const sanitizedMonthlyValues =
        monthlyValues && typeof monthlyValues === "object" && !Array.isArray(monthlyValues)
          ? Object.fromEntries(
              Object.entries(monthlyValues).map(([k, v]) => [
                k,
                isSysAdmin ? v : sanitizeFormulaInput(String(v ?? "")),
              ])
            )
          : monthlyValues;

      const sanitizedCellNotes =
        rawCellNotes && typeof rawCellNotes === "object" && !Array.isArray(rawCellNotes)
          ? Object.fromEntries(
              Object.entries(rawCellNotes).map(([k, v]) => [
                k,
                sanitizeFormulaInput(String(v ?? "")),
              ])
            )
          : rawCellNotes;

      const result = await saveNBToFindMonthlyValues({
        clientName: verifiedClientName,
        clientSheetId: cleanClientSheetId,
        sheetRow: null,
        fieldKey,
        monthlyValues: sanitizedMonthlyValues,
        cellNotes: sanitizedCellNotes,
        userEmail: sessionUser.email,
        confirmFormulaOverride,
        isSysAdmin,
      });

      const cleanResult = sanitizeNbPostResponse(result, isSysAdmin);
      if (cleanResult?.requiresFormulaOverride) {
        return res.status(cleanResult.statusCode || 409).json(cleanResult);
      }

      await invalidateAllCaches();
      return res.status(200).json(cleanResult);
    }

    return res.status(400).json({ success: false, error: "Invalid action specified." });
  } catch (err) {
    console.error(`❌ POST /api/portal/nbtofind (action=${action}) error:`, err);
    const status = Number.isInteger(err?.statusCode) && err.statusCode >= 400 && err.statusCode < 600 ? err.statusCode : 500;
    return res.status(status).json({
      success: false,
      error: isSysAdmin
        ? err.message || "Failed to save new business to find data."
        : sanitizeSpreadsheetTerms(err.message || "Failed to save new business to find data."),
    });
  } finally {
    if (verifiedClientName) {
      await flushImmediateAndScheduleBackgroundClientRecomputes(null, verifiedClientName).catch(() => {});
    }
  }
}
