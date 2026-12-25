/**
 * ============================================================================
 * STARTER P&L SETUP API: /api/setup/starter-pl
 * ============================================================================
 *
 * POST: action = "pull_and_analyse" | "push_to_outgoings" | "assign_category_mapping"
 */

import { resolveLiveSessionUser, checkRateLimit, getTrustedClientIp } from "../../../services/authService.js";
import { installSheetIdBoundary } from "../../../services/sheetTokenService.js";
import {
  isUserAuthorizedForClient,
  assertSetupClientSheetBinding,
  canAccessPma,
  isReadOnlySession,
} from "../../../services/userPermissions.js";
import { getSheetsClient } from "../../../services/sheetsClient.js";
import { isSupabaseControlPlaneActive } from "../../../services/supabaseClient.js";
import {
  pullAndBuildStarterPlData,
  pushStarterPlSetup,
  assignStarterPlCategoryMapping,
} from "../../../services/starterPlService.js";
import { getClientSetupConfig } from "../../../services/setupService.js";
import { assertTrustedOrigin } from "../../../utils/helpers.js";

export const config = {
  maxDuration: 120,
  api: {
    bodyParser: {
      sizeLimit: "6mb",
    },
  },
};

export default async function handler(req, res) {
  if (req.method !== "POST") {
    return res.status(405).json({ success: false, error: "Method not allowed." });
  }

  const sessionUser = await resolveLiveSessionUser(req, res);
  if (!sessionUser) {
    return res.status(401).json({ success: false, error: "Active session required." });
  }

  installSheetIdBoundary(req, res, sessionUser);

  if (!canAccessPma(sessionUser)) {
    return res.status(403).json({ success: false, error: "Access denied: PMA configuration requires staff privileges." });
  }

  if (!assertTrustedOrigin(req)) {
    return res.status(403).json({ success: false, error: "Untrusted request origin." });
  }

  if (isReadOnlySession(sessionUser)) {
    return res.status(403).json({ success: false, error: "Read-only session cannot modify StarterPL setup." });
  }

  const rl = await checkRateLimit("setup-starter-pl", sessionUser.email || getTrustedClientIp(req), 20, 60);
  if (!rl.allowed) {
    return res.status(429).json({ success: false, error: "Too many requests. Please wait a moment and try again." });
  }

  const isAdmin = Boolean(!sessionUser.isReadOnly && (sessionUser.isAdmin || sessionUser.role === "Admin"));
  let {
    clientId = "",
    clientName = "",
    masterSheetId = "",
    action,
    checkedMonthKeys,
    outgoingsMonths,
    expenseItems,
    depreciationItem,
    depreciationTreatment,
    nonOpIncomeItems,
    nonOpExpenseItems,
    contractors,
    salaryEmployees,
    dividends,
    combineSalariesAsSingleRow,
    categoryName,
    targetSection,
  } = req.body || {};

  if (!String(clientId || "").trim() && !clientName) {
    return res.status(400).json({ success: false, error: "Missing required clientId or clientName parameter." });
  }

  const sheets = (await isSupabaseControlPlaneActive()) ? null : await getSheetsClient();
  const binding = await assertSetupClientSheetBinding(sessionUser, {
    clientId,
    clientName,
    masterSheetId,
    sheets,
  });
  if (!binding.authorized) {
    return res.status(binding.status || 403).json({ success: false, error: binding.error || "Access denied to this client." });
  }
  clientName = binding.clientName || clientName;

  let resolvedMasterId = masterSheetId || binding.masterSheetId || "";
  if (!resolvedMasterId) {
    const cfg = await getClientSetupConfig({ clientName }).catch(() => null);
    resolvedMasterId = cfg?.masterSheetId || "";
  }
  if (!resolvedMasterId) {
    return res.status(400).json({ success: false, error: "No Master workspace configured for this client." });
  }

  try {
    if (action === "pull_and_analyse") {
      const data = await pullAndBuildStarterPlData({
        clientName,
        masterSheetId: resolvedMasterId,
      });
      /** @type {any} */
      let safeData = data;
      if (!isAdmin && data && typeof data === "object") {
        const { keyInfoTaxGrid, ...rest } = data;
        safeData = {
          ...rest,
          outgoingsMonths: Array.isArray(data.outgoingsMonths)
            ? data.outgoingsMonths.map(({ col0, colLetter, ...m }) => m)
            : data.outgoingsMonths,
        };
      }
      return res.status(200).json({ success: true, ...safeData });
    }

    if (action === "push_to_outgoings") {
      const boundedArrays = [
        { name: "checkedMonthKeys", val: checkedMonthKeys, max: 48 },
        { name: "outgoingsMonths", val: outgoingsMonths, max: 48 },
        { name: "expenseItems", val: expenseItems, max: 300 },
        { name: "nonOpIncomeItems", val: nonOpIncomeItems, max: 200 },
        { name: "nonOpExpenseItems", val: nonOpExpenseItems, max: 200 },
        { name: "contractors", val: contractors, max: 300 },
        { name: "salaryEmployees", val: salaryEmployees, max: 300 },
      ];
      for (const { name, val, max } of boundedArrays) {
        if (val !== undefined && (!Array.isArray(val) || val.length > max)) {
          return res.status(400).json({ success: false, error: `${name} must be an array of at most ${max} items.` });
        }
      }
      if (dividends !== undefined) {
        if (!dividends || typeof dividends !== "object" || Array.isArray(dividends)) {
          return res.status(400).json({ success: false, error: "dividends must be a valid object." });
        }
        if (dividends.monthlyByKey !== undefined) {
          if (!dividends.monthlyByKey || typeof dividends.monthlyByKey !== "object" || Array.isArray(dividends.monthlyByKey)) {
            return res.status(400).json({ success: false, error: "dividends.monthlyByKey must be an object." });
          }
          const divKeys = Object.keys(dividends.monthlyByKey);
          if (divKeys.length > 60) {
            return res.status(400).json({ success: false, error: "dividends.monthlyByKey may contain at most 60 months." });
          }
          for (const k of divKeys) {
            const v = dividends.monthlyByKey[k];
            if (typeof k !== "string" || k.length > 24 || (v !== null && v !== undefined && typeof v !== "number" && typeof v !== "string")) {
              return res.status(400).json({ success: false, error: "dividends.monthlyByKey contains an invalid entry." });
            }
          }
        }
      }
      const result = await pushStarterPlSetup({
        clientName,
        masterSheetId: resolvedMasterId,
        checkedMonthKeys,
        outgoingsMonths,
        expenseItems,
        depreciationItem,
        ...(depreciationTreatment && typeof depreciationTreatment === "object" && !Array.isArray(depreciationTreatment)
          ? { depreciationTreatment }
          : {}),
        nonOpIncomeItems,
        nonOpExpenseItems,
        contractors,
        salaryEmployees,
        dividends,
        combineSalariesAsSingleRow,
      });
      return res.status(200).json({ success: true, ...result });
    }

    if (action === "assign_category_mapping") {
      const mapped = await assignStarterPlCategoryMapping({
        clientName,
        masterSheetId: resolvedMasterId,
        categoryName,
        targetSection,
      });
      return res.status(200).json({
        success: true,
        categoryName: mapped.categoryName,
        targetSection: mapped.targetSection,
        sectionLabel: mapped.sectionLabel,
        ...(isAdmin ? { targetBaRow: mapped.targetBaRow } : {}),
      });
    }

    return res.status(400).json({ success: false, error: "Invalid action specified." });
  } catch (err) {
    console.error("POST /api/setup/starter-pl error:", err);
    const msg = isAdmin ? err.message : "Failed to process StarterPL setup.";
    return res.status(500).json({ success: false, error: msg });
  }
}
