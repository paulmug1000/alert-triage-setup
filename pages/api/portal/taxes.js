/**
 * ============================================================================
 * PORTAL TAXES API: /api/portal/taxes
 * ============================================================================
 * Client Portal endpoint for the Taxes view (VAT + Corporation tax + Transfers
 * mode tax savings account summary).
 *
 * Security & Multi-Tenant Hardening (`AGENTS.md` Rules 13 & 15):
 *   - GET only (`405` otherwise)
 *   - `resolveLiveSessionUser`
 *   - `installSheetIdBoundary`
 *   - `checkRateLimit`
 *   - `resolveAuthorizedApiTenant` + `assertClientPortalLive`
 *   - Always clones cached payloads before redacting for non-admin /
 *     non-ClientManager / Senior (Restricted) roles
 * ============================================================================
 */

import { resolveLiveSessionUser, checkRateLimit, getTrustedClientIp } from "../../../services/authService.js";
import { getSheetsClient } from "../../../services/sheetsClient.js";
import {
  resolveAuthorizedApiTenant,
  canAccessPma,
  canViewSalariesAndDividends,
  isReadOnlySession,
} from "../../../services/userPermissions.js";
import { installSheetIdBoundary } from "../../../services/sheetTokenService.js";
import { assertClientPortalLive } from "../../../services/setupService.js";
import { isSupabaseControlPlaneActive } from "../../../services/supabaseClient.js";
import { loadTenantKeyInfo } from "../../../services/tenantKeyInfoService.js";
import { fetchVatData } from "../../../services/vatService.js";
import { redactBelowOperatingProfitForRestrictedUser } from "../../../utils/corpTaxCalcHelper.js";
import { sanitizeSpreadsheetTerms } from "../../../utils/helpers.js";
import { redactTaxesPayloadForNonAdmin } from "../pma/vat.js";

const PORTAL_TAXES_HIDDEN_COORD_KEYS = new Set([
  "masterSheetId",
  "clientSheetId",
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
  "rateRow",
]);

function stripSheetCoordinatesDeep(value) {
  if (Array.isArray(value)) {
    return value.map(stripSheetCoordinatesDeep);
  }
  if (!value || typeof value !== "object") return value;
  const out = {};
  for (const [k, v] of Object.entries(value)) {
    if (PORTAL_TAXES_HIDDEN_COORD_KEYS.has(k)) continue;
    out[k] = v && typeof v === "object" ? stripSheetCoordinatesDeep(v) : v;
  }
  return out;
}

function clonePayload_(data) {
  if (typeof structuredClone === "function") {
    return structuredClone(data);
  }
  return JSON.parse(JSON.stringify(data));
}

export function redactPortalTaxesPayloadForUser(data, sessionUser) {
  if (!data || typeof data !== "object") return data;

  const isReadOnly = isReadOnlySession(sessionUser);
  const isSysAdmin = Boolean(!isReadOnly && (sessionUser?.isAdmin || sessionUser?.role === "Admin"));
  const hasPmaAccess = Boolean(!isReadOnly && canAccessPma(sessionUser));
  const canViewDividends = canViewSalariesAndDividends(sessionUser);

  let out = clonePayload_(data);

  if (!isSysAdmin) {
    out = redactTaxesPayloadForNonAdmin(out);
    delete out.clientSheetId;
    delete out.masterSheetId;
  }

  if (!canViewDividends && out.corpTax && typeof out.corpTax === "object") {
    const DIVIDEND_ROW_RE = /dividend|retained\s*\/\s*net\s*profit\s*incl/i;
    const nextUnified = out.corpTax.unifiedByFy && typeof out.corpTax.unifiedByFy === "object" ? {} : null;
    if (nextUnified) {
      for (const [k, entry] of Object.entries(out.corpTax.unifiedByFy)) {
        nextUnified[k] = entry && typeof entry === "object"
          ? redactBelowOperatingProfitForRestrictedUser(entry)
          : entry;
      }
    }
    const nextSections = Array.isArray(out.corpTax.sections)
      ? out.corpTax.sections.map((sec) => ({
          ...sec,
          rows: Array.isArray(sec?.rows)
            ? sec.rows.filter((r) => !DIVIDEND_ROW_RE.test(String(r?.label || "")))
            : sec?.rows,
        }))
      : out.corpTax.sections;
    out = {
      ...out,
      corpTax: {
        ...out.corpTax,
        ...(nextUnified ? { unifiedByFy: nextUnified } : {}),
        ...(Array.isArray(nextSections) ? { sections: nextSections } : {}),
      },
    };
  }

  if (!hasPmaAccess) {
    const rawSections = Array.isArray(out.sections) ? out.sections : [];
    const totalOnly = rawSections.filter((sec) => sec?.key === "total");
    const visibleSections = totalOnly.length > 0 ? totalOnly : rawSections.slice(-1);

    let sanitizedPot = null;
    if (out.isTransfersMode && out.taxPotSummary) {
      sanitizedPot = { ...out.taxPotSummary };
      if (sanitizedPot.currentMonthTransfers && typeof sanitizedPot.currentMonthTransfers === "object") {
        sanitizedPot.currentMonthTransfers = {
          ...sanitizedPot.currentMonthTransfers,
          items: (sanitizedPot.currentMonthTransfers.items || []).map(({ notes: _n, recordedBy: _rb, ...rest }) => rest),
        };
      }
    }

    out = stripSheetCoordinatesDeep({
      ...out,
      sections: visibleSections,
      otherSections: [],
      otherScheme: "",
      taxBills: null,
      taxPotSummary: sanitizedPot,
    });
  } else if (!out.isTransfersMode) {
    out = {
      ...out,
      taxPotSummary: null,
    };
  }

  return out;
}

export default async function handler(req, res) {
  res.setHeader("Cache-Control", "no-store, no-cache, must-revalidate, proxy-revalidate");

  if (req.method !== "GET") {
    res.setHeader("Allow", ["GET"]);
    return res.status(405).json({ success: false, error: "Method not allowed. Use GET." });
  }

  const sessionUser = await resolveLiveSessionUser(req, res);
  if (!sessionUser) {
    return res.status(401).json({ success: false, error: "Unauthorized: Active session required." });
  }

  installSheetIdBoundary(req, res, sessionUser);

  const rl = await checkRateLimit("portal-taxes-read", sessionUser.email || getTrustedClientIp(req), 90, 60);
  if (!rl.allowed) {
    return res.status(429).json({ success: false, error: "Too many requests. Please wait a moment and try again." });
  }

  const reqClientId = String(req.query?.clientId || "").trim();
  const reqClientSheetId = String(req.query?.clientSheetId || "").trim();
  const reqClientName = String(req.query?.clientName || "").trim();
  const bypassRequested = req.query?.bypassCache === "true" || req.query?.bypassCache === true;

  if (!reqClientId && !reqClientSheetId) {
    return res.status(400).json({ success: false, error: "Missing required clientId." });
  }

  const isReadOnly = isReadOnlySession(sessionUser);
  const isSysAdmin = Boolean(!isReadOnly && (sessionUser.isAdmin || sessionUser.role === "Admin"));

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

    const tki = await loadTenantKeyInfo(auth.clientId || verifiedClientName, { includeConnectorState: false }).catch(() => null);
    const taxesEnabled =
      String(tki?.portal_feature_flags?.showTaxes || "No").trim().toLowerCase() === "yes";
    if (!taxesEnabled) {
      return res.status(403).json({
        success: false,
        enabled: false,
        error: "Taxes is not enabled in the Pulse portal for this client.",
      });
    }

    const data = await fetchVatData(
      verifiedClientName,
      cleanClientSheetId,
      Boolean(bypassRequested && !isReadOnly),
      { minBypassAgeMs: isSysAdmin ? 0 : 15000 }
    );

    return res.status(200).json(redactPortalTaxesPayloadForUser(data, sessionUser));
  } catch (err) {
    console.error("Error in GET /api/portal/taxes:", err);
    const status = Number.isInteger(err?.statusCode) && err.statusCode >= 400 && err.statusCode < 600 ? err.statusCode : 500;
    return res.status(status).json({
      success: false,
      error: isSysAdmin
        ? (err.message || "Failed to load taxes data.")
        : sanitizeSpreadsheetTerms(err.message || "Failed to load taxes data."),
    });
  }
}
