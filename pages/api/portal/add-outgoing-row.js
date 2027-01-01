import { installSheetIdBoundary } from "../../../services/sheetTokenService.js";
import { resolveLiveSessionUser, checkRateLimit, getTrustedClientIp } from "../../../services/authService.js";
import { getSheetsClient, withRetry } from "../../../services/sheetsClient.js";
import { resolveAuthorizedApiTenant, sanitizeFormulaInput, formatTextForSheetUserEntered, isReadOnlySession, isRestrictedPayrollOrDividendCategory } from "../../../services/userPermissions.js";
import { assertClientPortalLive } from "../../../services/setupService.js";
import { redisClient } from "../../../services/redisClient.js";
import { memoryCache, invalidatePmaClientCache, del2TierCache } from "../../../services/cacheService.js";
import { logPulseActivity } from "../../../services/pulseLogger.js";
import { assertTrustedOrigin, sanitizeSpreadsheetTerms } from "../../../utils/helpers.js";
import { ISO_FY_YM_RE, PROTOTYPE_KEYS as FY_VIS_PROTOTYPE_KEYS } from "../../../utils/outgoingFyVisibilityHelpers.js";
import { flushImmediateAndScheduleBackgroundClientRecomputes } from "../../../services/masterEngineService.js";
import { loadTenantKeyInfo } from "../../../services/tenantKeyInfoService.js";
import { recordVatResolutionFeedback } from "../../../services/matchingLearningFeedbackHooks.js";
import {
  createOutgoingsVendorDirect,
  createOutgoingExpenseCategoryDirect,
} from "../../../services/relationalWorkspaceService.js";

export default async function handler(req, res) {
  if (req.method !== "POST") {
    return res.status(405).json({ success: false, error: "Method not allowed. Use POST." });
  }
  if (!assertTrustedOrigin(req, res)) return;

  const sessionUser = await resolveLiveSessionUser(req, res);
  if (!sessionUser) {
    return res.status(401).json({ success: false, error: "Unauthorized: Active session required" });
  }

  installSheetIdBoundary(req, res, sessionUser);
  if (isReadOnlySession(sessionUser)) {
    return res.status(403).json({
      success: false,
      error: "Pulse is read-only when logged in with a one-time password.",
    });
  }

  const rl = await checkRateLimit("portal-add-outgoing", sessionUser.email || getTrustedClientIp(req), 40, 60);
  if (!rl.allowed) {
    return res.status(429).json({ success: false, error: "Too many requests. Please wait a moment and try again." });
  }

  const {
    clientId: reqClientId = "",
    clientSheetId: rawClientSheetId = "",
    clientName,
    section = "contractor", // 'contractor' | 'expense'
    name,
    vat = "Yes",
    invoiceTiming = "Curr",
    paymentTiming = "Curr",
    deliveryPct = "100%",
    isDelivery = true,
    categoryName = "",
    fyStartYm = "",
    cashScheduleMode,
    cashScheduleConfig,
    effectiveVatRate,
  } = req.body || {};

  if ((!String(reqClientId || "").trim() && !String(rawClientSheetId || "").trim()) || !name || !String(name).trim()) {
    return res.status(400).json({
      success: false,
      error: "clientId and name are required",
    });
  }

  let flushClientName = "";
  let sheets = null;
  const ensureSheets = async () => {
    if (!sheets) sheets = await getSheetsClient();
    return sheets;
  };
  try {
    // Universal Fail-Closed Authorization Guard: Supabase-first, defer getSheetsClient() to fallback
    let auth = await resolveAuthorizedApiTenant(sessionUser, {
      clientId: reqClientId,
      clientSheetId: rawClientSheetId,
      clientName,
      sheets: null,
    });
    if (!auth.authorized && auth.status === 403) {
      auth = await resolveAuthorizedApiTenant(sessionUser, {
        clientId: reqClientId,
        clientSheetId: rawClientSheetId,
        clientName,
        sheets: await ensureSheets(),
      });
    }
    if (!auth.authorized) {
      return res.status(auth.status || 403).json({
        success: false,
        error: sessionUser?.isAdmin ? auth.error : sanitizeSpreadsheetTerms(auth.error || "Access denied."),
      });
    }
    const clientSheetId = auth.clientSheetId;
    const verifiedClientName = auth.clientName;
    flushClientName = verifiedClientName || "";
    const liveGate = await assertClientPortalLive(sessionUser, verifiedClientName, res);
    if (!liveGate.allowed) return;

    const isSenior = sessionUser.isSenior ||
      sessionUser.role === "Senior (Restricted)" ||
      String(sessionUser.role || "").toLowerCase().includes("senior");

    const secLower = String(section || "").toLowerCase();
    if (isSenior && (secLower.includes("divid") || secLower.includes("salar"))) {
      return res.status(403).json({
        success: false,
        error: "Forbidden: Senior users cannot modify salaries or dividends",
      });
    }

    const isContractor = secLower.includes("contractor");
    const nameClean = sanitizeFormulaInput(String(name).trim());
    const cleanCategoryName = String(categoryName || "").trim();
    if (
      isSenior &&
      (isRestrictedPayrollOrDividendCategory(nameClean) ||
        (cleanCategoryName && isRestrictedPayrollOrDividendCategory(cleanCategoryName)))
    ) {
      return res.status(403).json({
        success: false,
        error: "Forbidden: Senior users cannot modify salaries or dividends",
      });
    }
    const vatClean = String(vat || "").toLowerCase() === "no" ? "No" : "Yes";
    const invClean = String(invoiceTiming || "").toLowerCase().startsWith("next") ? "Next" : "Curr";
    const payClean = String(paymentTiming || "").toLowerCase().startsWith("next") ? "Next" : "Curr";

    let pctClean = deliveryPct;
    if (pctClean === undefined || pctClean === null || pctClean === "") {
      pctClean = isDelivery ? "100%" : "0%";
    } else {
      const pctNum = parseFloat(String(pctClean).replace(/%/g, "").trim());
      pctClean = Number.isFinite(pctNum) ? `${Math.max(0, Math.min(100, pctNum))}%` : (isDelivery ? "100%" : "0%");
    }

    const cleanFyStartYm = String(fyStartYm || "").trim();
    const validFyStartYm = ISO_FY_YM_RE.test(cleanFyStartYm) && !FY_VIS_PROTOTYPE_KEYS.has(cleanFyStartYm) ? cleanFyStartYm : "";
    const directRes = isContractor
      ? await createOutgoingsVendorDirect({
        clientSheetId,
        clientName: verifiedClientName || clientName,
        vendorName: nameClean,
        vatFlag: vatClean,
        invTiming: invClean,
        payTiming: payClean,
        deliveryPct: pctClean,
        categoryName: String(categoryName || "").trim(),
        fyStartYm: validFyStartYm,
      })
      : await createOutgoingExpenseCategoryDirect({
        clientSheetId,
        clientName: verifiedClientName || clientName,
        category: nameClean,
        vat: vatClean,
        deliveryPct: pctClean,
        fyStartYm: validFyStartYm,
        ...(cashScheduleMode !== undefined ? { cashScheduleMode } : {}),
        ...(cashScheduleConfig !== undefined ? { cashScheduleConfig } : {}),
        ...(effectiveVatRate !== undefined ? { effectiveVatRate } : {}),
      });

    let targetRow = directRes?.handled ? directRes.sheetRow : null;
    const outgoingItemUuid = directRes?.handled ? (directRes.outgoingItemUuid || null) : null;

    if (!directRes?.handled) {
      // Determine row range in Outgoings tab (rows 225 & 226 are reserved system rows)
      const startRow = isContractor ? 13 : 126;
      const endRow = isContractor ? 110 : 224;
      const range = `Outgoings!A${startRow}:A${endRow}`;

      await ensureSheets();
      const checkResp = await withRetry(() =>
        sheets.spreadsheets.values.get({
          spreadsheetId: clientSheetId,
          range,
        })
      );

      const rows = checkResp.data.values || [];
      const maxRows = endRow - startRow + 1;

      for (let i = 0; i < maxRows; i++) {
        const cellVal = rows[i]?.[0];
        if (!cellVal || String(cellVal).trim() === "") {
          targetRow = startRow + i;
          break;
        }
      }

      if (!targetRow || targetRow > endRow) {
        return res.status(400).json({
          success: false,
          error: `${isContractor ? "Contractors" : "Expenses"} list is full.`,
        });
      }

      // Write columns A to E in Outgoings tab
      await withRetry(() =>
        sheets.spreadsheets.values.update({
          spreadsheetId: clientSheetId,
          range: `Outgoings!A${targetRow}:E${targetRow}`,
          valueInputOption: "USER_ENTERED",
          _deferBackgroundRecompute: true,
          requestBody: {
            values: [[formatTextForSheetUserEntered(nameClean), vatClean, invClean, payClean, pctClean]],
          },
        })
      );

      // Flush immediate recomputes BEFORE invalidating caches so subsequent reads see recalculated data
      await flushImmediateAndScheduleBackgroundClientRecomputes(sheets, verifiedClientName || clientName || "").catch(() => { });
    }

    // Invalidate caches for this client across both Portal and PMA (skip when direct commit already invalidated)
    if (!directRes?.handled) {
      try {
        const sbCtx = await import("../../../services/masterEngineService.js")
          .then(({ resolveSupabaseSheetContext }) =>
            resolveSupabaseSheetContext({ clientName: verifiedClientName || clientName || "", spreadsheetId: clientSheetId })
          )
          .catch(() => null);
        await invalidatePmaClientCache(clientSheetId, sbCtx?.masterSheetId || null, ["outgoings", "expenses", "views", "cash"]);
      } catch (cacheErr) {
        console.warn("⚠️ Cache invalidation warning:", cacheErr.message);
      }
    }

    // Log Activity asynchronously without blocking response
    logPulseActivity(sheets, {
      clientName: verifiedClientName || clientName || "Client",
      category: isContractor ? "CONTRACTORS" : "EXPENSES",
      action: isContractor ? "CONTRACTOR_CREATED" : "EXPENSE_CREATED",
      summary: `Added new ${isContractor ? "contractor" : "expense category"} '${nameClean}'${targetRow ? ` (Row ${targetRow})` : ""}`,
      details: {
        name: nameClean,
        vat: vatClean,
        invoiceTiming: invClean,
        paymentTiming: payClean,
        deliveryPct: pctClean,
        row: targetRow,
        clientName: verifiedClientName || clientName,
      },
      user: sessionUser.name || sessionUser.email,
    }).catch((logErr) => {
      console.warn("⚠️ Failed to log outgoing row creation:", logErr.message);
    });

    const effectiveName = isContractor
      ? (directRes?.vendor?.name || nameClean)
      : (directRes?.cleanCategory || nameClean);
    const effectiveVat = isContractor
      ? (directRes?.vendor?.vatFlag || vatClean)
      : (directRes?.cleanVat || vatClean);
    const effectiveDelPct = isContractor
      ? (directRes?.vendor?.deliveryPct || pctClean)
      : (directRes?.cleanDelPct || pctClean);
    const isDeliveryBool = effectiveDelPct === "100%" || (parseFloat(effectiveDelPct) || 0) > 0;
    const tkiOut = auth?.clientId ? await loadTenantKeyInfo(auth.clientId).catch(() => null) : null;
    const rawSym = String(tkiOut?.currency_symbol || "£").trim();
    const zeroStr = `${rawSym === "EUR" ? "€" : rawSym === "USD" ? "$" : rawSym === "GBP" ? "£" : rawSym || "£"}0`;
    const resolvedFyVisibility =
      directRes?.vendor?.fyVisibility ||
      directRes?.fyVisibility ||
      (validFyStartYm ? { [validFyStartYm]: "pinned" } : {});

    if (isContractor && !directRes?.alreadyExisted) {
      await recordVatResolutionFeedback({
        clientId: auth?.clientId || "",
        clientName: verifiedClientName || "",
        partyScope: "exp_supplier",
        partyName: effectiveName,
        vatApplicable: effectiveVat,
        userEmail: sessionUser?.email || "",
      }).catch(() => {});
    }

    return res.status(200).json({
      success: true,
      alreadyExisted: Boolean(directRes?.alreadyExisted),
      rowNumber: targetRow,
      ...(outgoingItemUuid ? { id: outgoingItemUuid, outgoingItemUuid } : {}),
      item: {
        id: outgoingItemUuid || effectiveName,
        rowNumber: targetRow,
        ...(outgoingItemUuid ? { outgoingItemUuid } : {}),
        name: effectiveName,
        vat: effectiveVat,
        invoiceTiming: isContractor ? (directRes?.vendor?.invTiming || invClean) : invClean,
        paymentTiming: isContractor ? (directRes?.vendor?.payTiming || payClean) : payClean,
        deliveryPct: effectiveDelPct,
        isDelivery: isDeliveryBool,
        fyVisibility: resolvedFyVisibility,
        ...(isContractor
          ? {
              categoryName: directRes?.vendor?.categoryName || String(categoryName || "").trim(),
              rowType: "item",
              isCategoryHeader: false,
            }
          : {}),
        allocations: {
          1: new Array(12).fill(zeroStr),
          2: new Array(12).fill(zeroStr),
          3: new Array(12).fill(zeroStr),
        },
        totals: { 1: 0, 2: 0, 3: 0 },
        monthlyAllocations: new Array(12).fill(zeroStr),
        totalAnnual: 0,
      },
    });
  } catch (err) {
    console.error("❌ /api/portal/add-outgoing-row error:", err);
    return res.status(err?.statusCode || 500).json({ success: false, error: sessionUser?.isAdmin ? err.message : sanitizeSpreadsheetTerms(err.message || "Request failed.") });
  } finally {
    if (flushClientName) {
      await flushImmediateAndScheduleBackgroundClientRecomputes(null, flushClientName).catch(() => { });
    }
  }
}
