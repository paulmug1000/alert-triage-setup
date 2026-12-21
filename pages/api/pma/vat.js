import { resolveLiveSessionUser, getTrustedClientIp, checkRateLimit } from "../../../services/authService.js";
import { fetchVatData, saveCorpTaxRate, saveCorpTaxConfig } from "../../../services/vatService.js";
import { flushImmediateAndScheduleBackgroundClientRecomputes } from "../../../services/masterEngineService.js";
import { getClients } from "../../../services/workspaces.js";
import { assertSetupClientSheetBinding, canAccessPma, isReadOnlySession } from "../../../services/userPermissions.js";
import { installSheetIdBoundary } from "../../../services/sheetTokenService.js";
import { assertTrustedOrigin, sanitizeSpreadsheetTerms } from "../../../utils/helpers.js";

function maskTaxErrorDisplay_(raw) {
  return /^#(?:REF!|NAME\?|VALUE!|DIV\/0!|NUM!|N\/A|ERROR!)(?:$|\s)/i.test(String(raw || "").trim())
    ? "Error"
    : raw;
}

function redactFyDataMap_(fyData = {}) {
  const out = {};
  for (const [fyId, fyVal] of Object.entries(fyData || {})) {
    if (!fyVal) continue;
    const { rawDisplay: totalRaw, ...fyRest } = fyVal;
    out[fyId] = {
      ...fyRest,
      ...(totalRaw !== undefined ? { rawDisplay: maskTaxErrorDisplay_(totalRaw) } : {}),
      months: (fyVal.months || []).map(({ rawDisplay, ...mRest }) => ({
        ...mRest,
        ...(rawDisplay !== undefined ? { rawDisplay: maskTaxErrorDisplay_(rawDisplay) } : {}),
      })),
    };
  }
  return out;
}

function redactVatSectionList_(sections = []) {
  return (sections || []).map((sec) => ({
    ...sec,
    rows: (sec.rows || []).map((rRest) => ({
      ...rRest,
      fyData: redactFyDataMap_(rRest.fyData),
    })),
  }));
}

export function redactTaxesPayloadForNonAdmin(data) {
  if (!data || typeof data !== "object") return data;
  return {
    ...data,
    sections: redactVatSectionList_(data.sections),
    otherSections: redactVatSectionList_(data.otherSections),
    ...(data.corpTax
      ? {
          corpTax: {
            ...data.corpTax,
            sections: (data.corpTax.sections || []).map((cSec) => ({
              ...cSec,
              ratesByFy: Object.fromEntries(
                Object.entries(cSec.ratesByFy || {}).map(([fyId, rateObj]) => {
                  if (!rateObj) return [fyId, rateObj];
                  const { rawDisplay, ...rateRest } = rateObj;
                  return [
                    fyId,
                    {
                      ...rateRest,
                      ...(rawDisplay !== undefined ? { rawDisplay: maskTaxErrorDisplay_(rawDisplay) } : {}),
                    },
                  ];
                })
              ),
              rows: (cSec.rows || []).map((rRest) => ({
                ...rRest,
                fyData: redactFyDataMap_(rRest.fyData),
              })),
            })),
            ...(data.corpTax.unifiedByFy && typeof data.corpTax.unifiedByFy === "object"
              ? {
                  unifiedByFy: Object.fromEntries(
                    Object.entries(data.corpTax.unifiedByFy).map(([k, entry]) => {
                      if (!entry || typeof entry !== "object") return [k, entry];
                      return [
                        k,
                        {
                          ...entry,
                          ...(entry.actualBill
                            ? {
                                actualBill: {
                                  ...entry.actualBill,
                                  reference: sanitizeSpreadsheetTerms(entry.actualBill.reference || ""),
                                },
                              }
                            : {}),
                        },
                      ];
                    })
                  ),
                }
              : {}),
          },
        }
      : {}),
    ...(data.taxBills
      ? {
          taxBills: {
            ...data.taxBills,
            vatBills: (data.taxBills.vatBills || []).map((b) => ({
              ...b,
              periodLabel: sanitizeSpreadsheetTerms(b.periodLabel || ""),
              existingBill: b.existingBill
                ? { ...b.existingBill, notes: sanitizeSpreadsheetTerms(b.existingBill.notes || "") }
                : null,
            })),
            corpTaxBills: (data.taxBills.corpTaxBills || []).map((b) => ({
              ...b,
              periodLabel: sanitizeSpreadsheetTerms(b.periodLabel || ""),
              existingBill: b.existingBill
                ? { ...b.existingBill, notes: sanitizeSpreadsheetTerms(b.existingBill.notes || "") }
                : null,
            })),
          },
        }
      : {}),
    ...(Array.isArray(data.paymentSchedule)
      ? {
          paymentSchedule: data.paymentSchedule.map((row) => ({
            ...row,
            periodLabel: sanitizeSpreadsheetTerms(row?.periodLabel || ""),
          })),
        }
      : {}),
    ...(data.taxPotSummary && typeof data.taxPotSummary === "object"
      ? {
          taxPotSummary: {
            ...data.taxPotSummary,
            configuredTaxReserveAccounts: (data.taxPotSummary.configuredTaxReserveAccounts || []).map((a) => ({
              ...a,
              name: sanitizeSpreadsheetTerms(a?.name || ""),
            })),
            accounts: (data.taxPotSummary.accounts || []).map((a) => ({
              ...a,
              name: sanitizeSpreadsheetTerms(a?.name || ""),
            })),
            ...(data.taxPotSummary.currentMonthTransfers && typeof data.taxPotSummary.currentMonthTransfers === "object"
              ? {
                  currentMonthTransfers: {
                    ...data.taxPotSummary.currentMonthTransfers,
                    items: (data.taxPotSummary.currentMonthTransfers.items || []).map((it) => ({
                      ...it,
                      accountName: sanitizeSpreadsheetTerms(it?.accountName || ""),
                      fromAccountName: sanitizeSpreadsheetTerms(it?.fromAccountName || ""),
                      reference: sanitizeSpreadsheetTerms(it?.reference || ""),
                      notes: sanitizeSpreadsheetTerms(it?.notes || ""),
                    })),
                  },
                }
              : {}),
            adequacy: data.taxPotSummary.adequacy
              ? {
                  ...data.taxPotSummary.adequacy,
                  accruedItems: (data.taxPotSummary.adequacy.accruedItems || []).map((it) => ({
                    ...it,
                    periodLabel: sanitizeSpreadsheetTerms(it?.periodLabel || ""),
                    basisLabel: sanitizeSpreadsheetTerms(it?.basisLabel || ""),
                  })),
                }
              : null,
          },
        }
      : {}),
  };
}

export default async function handler(req, res) {
  const sessionUser = await resolveLiveSessionUser(req, res);
  if (!sessionUser) {
    return res.status(401).json({ success: false, error: "Active session required." });
  }

  if (!canAccessPma(sessionUser)) {
    return res.status(403).json({ success: false, error: "Forbidden: Access restricted to Pulse Portal" });
  }

  installSheetIdBoundary(req, res, sessionUser);

  if (req.method === "GET") {
    const rl = await checkRateLimit("pma-view", sessionUser.email || getTrustedClientIp(req), 120, 60);
    if (!rl.allowed) {
      return res.status(429).json({ success: false, error: "Too many requests. Please retry shortly." });
    }

    let { clientId = "", clientName, clientSheetId, bypassCache } = req.query;

    if (!clientId && !clientSheetId && clientName) {
      try {
        const all = await getClients();
        const match = all.find((c) => c.clientName?.toLowerCase() === clientName.toLowerCase().trim());
        if (match) clientSheetId = match.clientSheetId;
      } catch (e) {
        console.warn("Failed to resolve client sheet in GET /api/pma/vat:", e);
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
      const data = await fetchVatData(
        clientName || "Client",
        clientSheetId,
        bypassCache === "true" || bypassCache === true,
        { minBypassAgeMs: sessionUser.isAdmin ? 0 : 15000 }
      );

      if (!sessionUser.isAdmin && data) {
        return res.status(200).json(redactTaxesPayloadForNonAdmin(data));
      }

      return res.status(200).json(data);
    } catch (err) {
      console.error("Error in GET /api/pma/vat:", err);
      return res.status(500).json({
        success: false,
        error: sessionUser.isAdmin
          ? (err.message || "Failed to load taxes data")
          : sanitizeSpreadsheetTerms(err.message || "Failed to load taxes data"),
      });
    }
  }

  if (req.method === "POST") {
    if (!assertTrustedOrigin(req, res)) return;

    if (isReadOnlySession(sessionUser)) {
      return res.status(403).json({ success: false, error: "Read-only session cannot modify tax settings." });
    }

    const canEditCorpTax = Boolean(
      !isReadOnlySession(sessionUser) &&
      (sessionUser.isAdmin || sessionUser.role === "Admin" || sessionUser.role === "ClientManager")
    );
    if (!canEditCorpTax) {
      return res.status(403).json({
        success: false,
        error: "Only administrators and client managers can update corporation tax rates.",
      });
    }

    const rl = await checkRateLimit("pma-edit", sessionUser.email || getTrustedClientIp(req), 60, 60);
    if (!rl.allowed) {
      return res.status(429).json({ success: false, error: "Too many requests. Please retry shortly." });
    }

    let { action, clientId = "", clientName, clientSheetId, section, fyId, fyLabel, ratePct } = req.body || {};

    if (!clientId && !clientSheetId && clientName) {
      try {
        const all = await getClients();
        const match = all.find((c) => c.clientName?.toLowerCase() === clientName.toLowerCase().trim());
        if (match) clientSheetId = match.clientSheetId;
      } catch (e) {
        console.warn("Failed to resolve client sheet in POST /api/pma/vat:", e);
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
      clientName: clientName || "",
      clientSheetId,
    });
    if (!bindAuth.authorized) {
      return res.status(bindAuth.status || 403).json({
        success: false,
        error: sessionUser.isAdmin
          ? (bindAuth.error || "Access denied to this client.")
          : "Access denied to this client.",
      });
    }
    clientName = bindAuth.clientName || clientName;
    clientSheetId = clientSheetId || bindAuth.clientSheetId;

    if (action === "update_corp_tax_config") {
      const {
        fyStartYm = "",
        rateMode = "auto_uk",
        manualRatePct = null,
        associatedCompaniesCount = undefined,
      } = req.body || {};
      const cleanFyId = String(fyId || "").trim().toLowerCase();
      const cleanFyStartYm = String(fyStartYm || "").trim();
      const cleanMode = String(rateMode || "auto_uk").trim().toLowerCase() === "manual" ? "manual" : "auto_uk";
      if (cleanMode === "manual") {
        const parsedManual = typeof manualRatePct === "number" ? manualRatePct : parseFloat(String(manualRatePct ?? "").trim());
        if (!Number.isFinite(parsedManual) || parsedManual < 0 || parsedManual > 100) {
          return res.status(400).json({
            success: false,
            error: "Manual corporation tax rate must be a percentage between 0 and 100.",
          });
        }
      }
      if (associatedCompaniesCount !== undefined && associatedCompaniesCount !== null && associatedCompaniesCount !== "") {
        const parsedAssoc = Number(associatedCompaniesCount);
        if (!Number.isFinite(parsedAssoc) || !Number.isInteger(parsedAssoc) || parsedAssoc < 0 || parsedAssoc > 50) {
          return res.status(400).json({
            success: false,
            error: "Associated companies count must be a whole number between 0 and 50.",
          });
        }
      }

      try {
        const result = await saveCorpTaxConfig({
          clientName: clientName || "Client",
          clientSheetId,
          fyId: cleanFyId,
          fyStartYm: cleanFyStartYm,
          fyLabel: String(fyLabel || "").trim(),
          rateMode: cleanMode,
          manualRatePct,
          associatedCompaniesCount,
          userEmail: sessionUser.email || "",
          isSysAdmin: Boolean(!sessionUser?.isReadOnly && (sessionUser?.isAdmin || sessionUser?.role === "Admin")),
        });
        return res.status(200).json({
          success: true,
          config: result.config,
          data: !sessionUser.isAdmin && result.data ? redactTaxesPayloadForNonAdmin(result.data) : result.data,
        });
      } catch (err) {
        console.error("Error in POST /api/pma/vat (update_corp_tax_config):", err);
        return res.status(500).json({
          success: false,
          error: sessionUser.isAdmin
            ? (err.message || "Failed to update corporation tax settings")
            : sanitizeSpreadsheetTerms(err.message || "Failed to update corporation tax settings"),
        });
      } finally {
        await flushImmediateAndScheduleBackgroundClientRecomputes(null, clientName || clientSheetId).catch(() => {});
      }
    }

    if (action !== "update_corp_tax_rate") {
      return res.status(400).json({ success: false, error: "Unsupported action." });
    }

    const cleanSection = String(section || "").trim();
    const cleanFyId = String(fyId || "").trim();
    const parsedRate = typeof ratePct === "number" ? ratePct : parseFloat(String(ratePct ?? "").trim());
    if (cleanSection !== "cashflow" && cleanSection !== "actual") {
      return res.status(400).json({ success: false, error: "Invalid corporation tax section." });
    }
    if (cleanFyId !== "fy1" && cleanFyId !== "fy2" && cleanFyId !== "fy3") {
      return res.status(400).json({ success: false, error: "Invalid financial year identifier." });
    }
    if (!Number.isFinite(parsedRate) || parsedRate < 0 || parsedRate > 100) {
      return res.status(400).json({
        success: false,
        error: "Corporation tax rate must be a percentage between 0 and 100.",
      });
    }

    try {
      const result = await saveCorpTaxRate({
        clientName: clientName || "Client",
        clientSheetId,
        section: cleanSection,
        fyId: cleanFyId,
        fyLabel: String(fyLabel || "").trim(),
        ratePct: parsedRate,
        userEmail: sessionUser.email || "",
        confirmFormulaOverride: Boolean(req.body?.confirmFormulaOverride),
        isSysAdmin: Boolean(!sessionUser?.isReadOnly && (sessionUser?.isAdmin || sessionUser?.role === "Admin")),
      });
      if (result?.requiresFormulaOverride) {
        return res.status(result.statusCode || 409).json(result);
      }

      return res.status(200).json({
        success: true,
        updated: result.updated,
        data: !sessionUser.isAdmin && result.data ? redactTaxesPayloadForNonAdmin(result.data) : result.data,
      });
    } catch (err) {
      console.error("Error in POST /api/pma/vat:", err);
      return res.status(500).json({
        success: false,
        error: sessionUser.isAdmin
          ? (err.message || "Failed to update corporation tax rate")
          : sanitizeSpreadsheetTerms(err.message || "Failed to update corporation tax rate"),
      });
    } finally {
      await flushImmediateAndScheduleBackgroundClientRecomputes(null, clientName || clientSheetId).catch(() => { });
    }
  }

  return res.status(405).json({ success: false, error: "Method not allowed" });
}
