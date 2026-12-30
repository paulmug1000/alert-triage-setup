/**
 * ============================================================================
 * PMA BUDGET API: /api/pma/budget
 * ============================================================================
 * High-performance batched endpoints for BudgetView:
 *   POST action:
 *     - save_batch
 *     - add_expense_category
 *     - save_salary_increase_rules
 *     - preview_pull_employees
 *     - apply_pull_employees
 *     - preview_pull_expenses
 *     - preview_pull_prev_fy_expenses
 *     - apply_pull_expenses
 * ============================================================================
 */

import { resolveLiveSessionUser, getTrustedClientIp, checkRateLimit } from "../../../services/authService.js";
import { installSheetIdBoundary } from "../../../services/sheetTokenService.js";
import {
  assertSetupClientSheetBinding,
  canAccessPma,
  canViewSalariesAndDividends,
  isReadOnlySession,
} from "../../../services/userPermissions.js";
import { getClients } from "../../../services/workspaces.js";
import { getSupabaseAdmin } from "../../../services/supabaseClient.js";
import { BUDGET_PAYROLL_DIVIDEND_METRIC_KEYS } from "../../../utils/budgetRowKeys.js";
import { flushImmediateAndScheduleBackgroundClientRecomputes } from "../../../services/masterEngineService.js";
import {
  saveBudgetBatch,
  addBudgetExpenseCategory,
  deleteBudgetExpenseCategory,
  reorderBudgetExpenseRows,
  reorderBudgetSalaryRows,
  addBudgetSalaryEmployee,
  deleteBudgetSalaryEmployee,
  addBudgetContractor,
  deleteBudgetContractor,
  importBudgetFySpreadsheet,
  saveBudgetSalaryIncreaseRules,
  previewPullLatestEmployees,
  applyPullLatestEmployees,
  previewPullLiveSalaryIncreaseRules,
  previewPullCurrentExpenses,
  previewPullPrevFyActualExpenses,
  applyPullExpensesToBudget,
  previewCopyBudgetSectionFromPrevFy,
  copyBudgetSectionFromPrevFy,
  saveClientTargets,
  saveBudgetAssumedDirectCosts,
  saveBudgetCommissionsAssumptions,
  saveBudgetPlannedBonuses,
  previewPullLivePlannedBonuses,
  saveBudgetNonOperatingItems,
  setBudgetFyLockState,
  revertBudgetFyToApprovedSnapshot,
  setBudgetFySalaryLiveSync,
} from "../../../services/budgetPmaService.js";
import { redactBelowOperatingProfitForRestrictedUser } from "../../../utils/corpTaxCalcHelper.js";
import { ISO_YM_RE, PROTOTYPE_KEYS as TARGET_PROTOTYPE_KEYS, parseFiniteTargetNumber } from "../../../utils/clientTargetsHelper.js";
import { assertTrustedOrigin, sanitizeSpreadsheetTerms } from "../../../utils/helpers.js";

function sanitizeBudgetResultForSession(result, sessionUser, isSysAdmin) {
  if (!result || typeof result !== "object") return result;
  let out = result;
  if (!canViewSalariesAndDividends(sessionUser)) {
    const safeMeta = {};
    if (out.budgetItemMetaByRow && typeof out.budgetItemMetaByRow === "object") {
      for (const [rk, rv] of Object.entries(out.budgetItemMetaByRow)) {
        const rn = Number(rk);
        if (rv?.section === "salary" || rv?.section === "dividend" || (Number.isInteger(rn) && rn >= 58 && rn <= 120)) continue;
        safeMeta[rk] = rv;
      }
    }
    const safeMetaByFyAndRow = {};
    if (out.budgetItemMetaByFyAndRow && typeof out.budgetItemMetaByFyAndRow === "object") {
      for (const [fyKey, fyMap] of Object.entries(out.budgetItemMetaByFyAndRow)) {
        if (!fyMap || typeof fyMap !== "object") continue;
        const cleanFyMap = {};
        for (const [rk, rv] of Object.entries(fyMap)) {
          const rn = Number(rk);
          if (rv?.section === "salary" || rv?.section === "dividend" || (Number.isInteger(rn) && rn >= 58 && rn <= 120)) continue;
          cleanFyMap[rk] = rv;
        }
        safeMetaByFyAndRow[fyKey] = cleanFyMap;
      }
    }
    const {
      payrollTaxTables: _pts,
      employmentAllowanceConfig: _eac,
      statutoryRecoveryConfig: _src,
      ...restOut
    } = out;
    const redactedLocksByFy =
      restOut.budgetLocksByFy && typeof restOut.budgetLocksByFy === "object"
        ? Object.fromEntries(
            Object.entries(restOut.budgetLocksByFy).map(([k, v]) => {
              if (!v || typeof v !== "object") return [k, v];
              const { frozenConfig: _fc, ...safeLock } = v;
              return [k, safeLock];
            })
          )
        : undefined;
    const redactedTypedBudget =
      restOut.typedBudget && typeof restOut.typedBudget === "object"
        ? {
            ...restOut.typedBudget,
            ...(restOut.typedBudget.unpinnedItems && typeof restOut.typedBudget.unpinnedItems === "object"
              ? {
                  unpinnedItems: {
                    ...restOut.typedBudget.unpinnedItems,
                    salaries: [],
                    dividends: [],
                  },
                }
              : {}),
          }
        : undefined;
    out = {
      ...restOut,
      salaryIncreaseRules: [],
      temporaryAdjustments: [],
      plannedBonuses: [],
      ...(redactedTypedBudget ? { typedBudget: redactedTypedBudget } : {}),
      ...(redactedLocksByFy ? { budgetLocksByFy: redactedLocksByFy } : {}),
      ...(Object.prototype.hasOwnProperty.call(restOut, "salarySyncByFy") ? { salarySyncByFy: {} } : {}),
      ...(Array.isArray(out.belowOperatingProfitByFy)
        ? { belowOperatingProfitByFy: out.belowOperatingProfitByFy.map((b) => redactBelowOperatingProfitForRestrictedUser(b)) }
        : {}),
      budgetItemMetaByRow: safeMeta,
      ...(out.budgetItemMetaByFyAndRow ? { budgetItemMetaByFyAndRow: safeMetaByFyAndRow } : {}),
      ...(Array.isArray(out.updatedMatrix)
        ? {
            updatedMatrix: out.updatedMatrix.map((row, idx) => {
              const rn = idx + 1;
              if (rn >= 58 && rn <= 120) {
                return Array.isArray(row) ? row.map((c, ci) => (ci === 0 ? c : null)) : row;
              }
              return row;
            }),
          }
        : {}),
    };
  }
  if (!isSysAdmin) {
    out = { ...out };
    if (typeof out.message === "string") out.message = sanitizeSpreadsheetTerms(out.message);
    if (typeof out.error === "string") out.error = sanitizeSpreadsheetTerms(out.error);
  }
  return out;
}

export default async function handler(req, res) {
  if (req.method !== "POST") {
    return res.status(405).json({ success: false, error: "Method not allowed." });
  }

  const sessionUser = await resolveLiveSessionUser(req, res);
  if (!sessionUser) {
    return res.status(401).json({ success: false, error: "Active session required." });
  }

  if (!canAccessPma(sessionUser)) {
    return res.status(403).json({ success: false, error: "Forbidden: PMA access required." });
  }

  installSheetIdBoundary(req, res, sessionUser);

  if (!assertTrustedOrigin(req, res)) {
    return;
  }

  const rl = await checkRateLimit("pma-budget", sessionUser.email || getTrustedClientIp(req), 120, 60);
  if (!rl.allowed) {
    return res.status(429).json({ success: false, error: "Too many requests. Please retry shortly." });
  }

  const isSysAdmin = Boolean(!sessionUser.isReadOnly && (sessionUser.isAdmin || sessionUser.role === "Admin"));
  const body = req.body || {};
  const action = String(body.action || "").trim();
  const isReadPreview =
    action === "preview_pull_employees" ||
    action === "preview_pull_live_salary_increase_rules" ||
    action === "preview_pull_expenses" ||
    action === "preview_pull_prev_fy_expenses" ||
    action === "preview_copy_budget_section_from_prev_fy" ||
    action === "preview_pull_live_bonuses";

  if (!isReadPreview && isReadOnlySession(sessionUser)) {
    return res.status(403).json({ success: false, error: "Read-only session cannot modify Budget." });
  }

  let { clientId = "", clientName = "", clientSheetId = "", masterSheetId = "" } = body;
  if (!clientId && !clientSheetId && !masterSheetId && clientName) {
    try {
      const all = await getClients();
      const match = (all || []).find((c) => c.clientName?.toLowerCase() === String(clientName).toLowerCase().trim());
      if (match) {
        clientSheetId = match.clientSheetId || "";
        masterSheetId = match.masterSheetId || "";
      }
    } catch { }
  }

  if (!clientId && !clientSheetId && !masterSheetId) {
    return res.status(400).json({ success: false, error: "Missing required workspace identifier." });
  }

  const bindAuth = await assertSetupClientSheetBinding(sessionUser, {
    clientId,
    clientName,
    clientSheetId,
    masterSheetId,
  });
  if (!bindAuth.authorized) {
    return res.status(bindAuth.status || 403).json({
      success: false,
      error: isSysAdmin ? (bindAuth.error || "Access denied to this client.") : "Access denied to this client.",
    });
  }
  clientName = bindAuth.clientName || clientName;
  clientSheetId = clientSheetId || bindAuth.clientSheetId;
  masterSheetId = masterSheetId || bindAuth.masterSheetId;

  const salaryActions = new Set([
    "preview_pull_employees",
    "apply_pull_employees",
    "preview_pull_live_salary_increase_rules",
    "save_salary_increase_rules",
    "save_planned_bonuses",
    "preview_pull_live_bonuses",
    "add_salary_employee",
    "delete_salary_employee",
    "reorder_salary_rows",
    "set_budget_salary_live_sync",
    "revert_budget_fy_snapshot",
  ]);
  if (salaryActions.has(action) && !canViewSalariesAndDividends(sessionUser)) {
    return res.status(403).json({ success: false, error: "Forbidden: Salary access restricted." });
  }

  try {
    if (action === "save_batch") {
      const updates = Array.isArray(body.updates) ? body.updates : [];
      const cellNotes = Array.isArray(body.cellNotes) ? body.cellNotes : [];
      if (updates.length > 1500 || cellNotes.length > 1500) {
        return res.status(400).json({ success: false, error: "Batch update size exceeds maximum limit (1500)." });
      }
      if (!canViewSalariesAndDividends(sessionUser)) {
        const isSemanticRestrictedEntry = (entry) => {
          const sec = String(entry?.section || "").trim().toLowerCase();
          if (sec === "salary" || sec === "dividend") return true;
          const fld = String(entry?.field || "").trim();
          if (fld === "fteSalary" || fld === "fte" || fld === "pensionOptIn" || fld === "equivSalary") return true;
          const mk = String(entry?.metricKey || "").trim();
          if (mk && BUDGET_PAYROLL_DIVIDEND_METRIC_KEYS.has(mk)) return true;
          const rn = Number(entry?.sheetRow);
          return Number.isInteger(rn) && rn >= 58 && rn <= 120;
        };
        let touchesRestricted =
          updates.some(isSemanticRestrictedEntry) ||
          cellNotes.some(isSemanticRestrictedEntry);

        if (!touchesRestricted) {
          const suppliedUuids = [...new Set(
            [...updates, ...cellNotes]
              .map((entry) => String(entry?.budgetItemUuid || entry?.itemId || "").trim())
              .filter(Boolean)
          )];
          if (suppliedUuids.length > 0) {
            if (suppliedUuids.length > 200) {
              return res.status(400).json({ success: false, error: "Too many item identifiers in batch request." });
            }
            if (!bindAuth.clientId) {
              return res.status(403).json({ success: false, error: "Forbidden: Client verification required for item updates." });
            }
            const sb = getSupabaseAdmin();
            if (!sb) {
              return res.status(403).json({ success: false, error: "Forbidden: Cannot verify item permissions." });
            }
            const { data: itemRows, error: itemErr } = await sb
              .from("pulse_budget_items")
              .select("id, section")
              .eq("client_id", bindAuth.clientId)
              .in("id", suppliedUuids)
              .limit(200);
            if (itemErr) {
              return res.status(403).json({ success: false, error: "Forbidden: Could not verify item permissions." });
            }
            touchesRestricted = (itemRows || []).some((row) => {
              const sec = String(row?.section || "").trim().toLowerCase();
              return sec === "salary" || sec === "dividend";
            });
          }
        }
        if (touchesRestricted) {
          return res.status(403).json({ success: false, error: "Forbidden: You do not have permission to modify salary or dividend figures." });
        }
      }
      const result = await saveBudgetBatch({
        clientName,
        clientSheetId,
        masterSheetId,
        fyIdx: body.fyIdx ?? null,
        fyStartYm: body.fyStartYm || "",
        updates,
        cellNotes,
        confirmFormulaOverride: Boolean(body.confirmFormulaOverride),
        isSysAdmin,
        userEmail: sessionUser.email || "",
      });
      if (result?.requiresFormulaOverride) {
        return res.status(result.statusCode || 409).json(sanitizeBudgetResultForSession(result, sessionUser, isSysAdmin));
      }
      return res.status(200).json(sanitizeBudgetResultForSession(result, sessionUser, isSysAdmin));
    }

    if (action === "add_expense_category") {
      const result = await addBudgetExpenseCategory({
        clientName,
        clientSheetId,
        masterSheetId,
        fyIdx: body.fyIdx ?? 0,
        fyStartYm: body.fyStartYm || "",
        category: body.category,
        deliveryPct: body.deliveryPct,
        userEmail: sessionUser.email || "",
      });
      return res.status(200).json(sanitizeBudgetResultForSession(result, sessionUser, isSysAdmin));
    }

    if (action === "reorder_expense_rows") {
      const orderedSheetRows = Array.isArray(body.orderedSheetRows) ? body.orderedSheetRows : null;
      const orderedBudgetItemUuids = Array.isArray(body.orderedBudgetItemUuids) ? body.orderedBudgetItemUuids : null;
      if (!orderedSheetRows && !orderedBudgetItemUuids) {
        return res.status(400).json({
          success: false,
          error: "orderedBudgetItemUuids or orderedSheetRows must contain at least 2 expense rows.",
        });
      }
      if (orderedSheetRows && (orderedSheetRows.length < 2 || orderedSheetRows.length > 103)) {
        return res.status(400).json({
          success: false,
          error: "orderedSheetRows must contain between 2 and 103 expense rows.",
        });
      }
      if (orderedBudgetItemUuids && (orderedBudgetItemUuids.length < 2 || orderedBudgetItemUuids.length > 500)) {
        return res.status(400).json({
          success: false,
          error: "orderedBudgetItemUuids must contain between 2 and 500 expense rows.",
        });
      }
      const result = await reorderBudgetExpenseRows({
        clientName,
        clientSheetId,
        masterSheetId,
        fyIdx: body.fyIdx ?? 0,
        fyStartYm: body.fyStartYm || "",
        orderedSheetRows: orderedSheetRows || [],
        orderedBudgetItemUuids: orderedBudgetItemUuids || [],
        userEmail: sessionUser.email || "",
      });
      return res.status(200).json(sanitizeBudgetResultForSession(result, sessionUser, isSysAdmin));
    }

    if (action === "reorder_salary_rows") {
      const orderedSheetRows = Array.isArray(body.orderedSheetRows) ? body.orderedSheetRows : null;
      const orderedBudgetItemUuids = Array.isArray(body.orderedBudgetItemUuids) ? body.orderedBudgetItemUuids : null;
      if (!orderedSheetRows && !orderedBudgetItemUuids) {
        return res.status(400).json({
          success: false,
          error: "orderedBudgetItemUuids or orderedSheetRows must contain at least 2 salary rows.",
        });
      }
      if (orderedSheetRows && (orderedSheetRows.length < 2 || orderedSheetRows.length > 55)) {
        return res.status(400).json({
          success: false,
          error: "orderedSheetRows must contain between 2 and 55 salary rows.",
        });
      }
      if (orderedBudgetItemUuids && (orderedBudgetItemUuids.length < 2 || orderedBudgetItemUuids.length > 500)) {
        return res.status(400).json({
          success: false,
          error: "orderedBudgetItemUuids must contain between 2 and 500 salary rows.",
        });
      }
      const result = await reorderBudgetSalaryRows({
        clientName,
        clientSheetId,
        masterSheetId,
        fyIdx: body.fyIdx ?? 0,
        fyStartYm: body.fyStartYm || "",
        orderedSheetRows: orderedSheetRows || [],
        orderedBudgetItemUuids: orderedBudgetItemUuids || [],
        userEmail: sessionUser.email || "",
      });
      return res.status(200).json(sanitizeBudgetResultForSession(result, sessionUser, isSysAdmin));
    }

    if (action === "preview_pull_live_salary_increase_rules") {
      const result = await previewPullLiveSalaryIncreaseRules({
        clientName,
        clientSheetId,
        masterSheetId,
        fyIdx: body.fyIdx ?? 0,
        fyStartYm: body.fyStartYm || "",
      });
      return res.status(200).json(sanitizeBudgetResultForSession(result, sessionUser, isSysAdmin));
    }

    if (action === "add_salary_employee") {
      const result = await addBudgetSalaryEmployee({
        clientName,
        clientSheetId,
        masterSheetId,
        fyIdx: body.fyIdx ?? 0,
        fyStartYm: body.fyStartYm || "",
        name: body.name,
        equivSalary: body.equivSalary,
        fteSalary: body.fteSalary,
        fte: body.fte,
        pensionOptIn: body.pensionOptIn,
        startDate: body.startDate,
        endDate: body.endDate,
        deliveryPct: body.deliveryPct,
        userEmail: sessionUser.email || "",
      });
      return res.status(200).json(sanitizeBudgetResultForSession(result, sessionUser, isSysAdmin));
    }

    if (action === "delete_salary_employee") {
      const result = await deleteBudgetSalaryEmployee({
        clientName,
        clientSheetId,
        masterSheetId,
        fyIdx: body.fyIdx ?? 0,
        fyStartYm: body.fyStartYm || "",
        sheetRow: body.sheetRow,
        budgetItemUuid: body.budgetItemUuid || null,
        userEmail: sessionUser.email || "",
      });
      return res.status(200).json(sanitizeBudgetResultForSession(result, sessionUser, isSysAdmin));
    }

    if (action === "add_contractor") {
      const result = await addBudgetContractor({
        clientName,
        clientSheetId,
        masterSheetId,
        fyIdx: body.fyIdx ?? 0,
        fyStartYm: body.fyStartYm || "",
        name: body.name,
        deliveryPct: body.deliveryPct,
        userEmail: sessionUser.email || "",
      });
      return res.status(200).json(sanitizeBudgetResultForSession(result, sessionUser, isSysAdmin));
    }

    if (action === "delete_expense_category") {
      const result = await deleteBudgetExpenseCategory({
        clientName,
        clientSheetId,
        masterSheetId,
        sheetRow: body.sheetRow,
        budgetItemUuid: body.budgetItemUuid || null,
        fyIdx: body.fyIdx ?? 0,
        fyStartYm: body.fyStartYm || "",
        scope: body.scope === "fy" ? "fy" : "all",
        userEmail: sessionUser.email || "",
      });
      return res.status(200).json(sanitizeBudgetResultForSession(result, sessionUser, isSysAdmin));
    }

    if (action === "delete_contractor") {
      const result = await deleteBudgetContractor({
        clientName,
        clientSheetId,
        masterSheetId,
        sheetRow: body.sheetRow,
        budgetItemUuid: body.budgetItemUuid || null,
        fyIdx: body.fyIdx ?? 0,
        fyStartYm: body.fyStartYm || "",
        scope: body.scope === "fy" ? "fy" : "all",
        userEmail: sessionUser.email || "",
      });
      return res.status(200).json(sanitizeBudgetResultForSession(result, sessionUser, isSysAdmin));
    }

    if (action === "import_budget_spreadsheet") {
      const result = await importBudgetFySpreadsheet({
        clientName,
        clientSheetId,
        masterSheetId,
        fyIdx: body.fyIdx ?? 0,
        fyStartYm: body.fyStartYm || "",
        mode:
          body.mode === "fill_zeros_only"
            ? "fill_zeros_only"
            : body.mode === "replace"
              ? "replace"
              : "overwrite",
        clearUnlisted: Boolean(body.clearUnlisted),
        payload: body.payload && typeof body.payload === "object" ? body.payload : {},
        canViewSalaries: canViewSalariesAndDividends(sessionUser),
        userEmail: sessionUser.email || "",
      });
      return res.status(200).json(sanitizeBudgetResultForSession(result, sessionUser, isSysAdmin));
    }

    if (action === "save_salary_increase_rules") {
      const rules = Array.isArray(body.rules) ? body.rules : null;
      if (!rules || rules.length > 200) {
        return res.status(400).json({ success: false, error: "rules must be an array of at most 200 items." });
      }
      const result = await saveBudgetSalaryIncreaseRules({
        clientName,
        clientSheetId,
        masterSheetId,
        fyIdx: body.fyIdx ?? 0,
        fyStartYm: body.fyStartYm || "",
        rules,
        alsoApplyToLive: Boolean(body.alsoApplyToLive),
        userEmail: sessionUser.email || "",
      });
      return res.status(200).json(sanitizeBudgetResultForSession(result, sessionUser, isSysAdmin));
    }

    if (action === "preview_pull_employees") {
      const result = await previewPullLatestEmployees({
        clientName,
        clientSheetId,
        masterSheetId,
        selectedFyIdx: body.selectedFyIdx ?? body.fyIdx ?? 0,
        fyStartYm: body.fyStartYm || "",
      });
      return res.status(200).json(sanitizeBudgetResultForSession(result, sessionUser, isSysAdmin));
    }

    if (action === "apply_pull_employees") {
      const overwriteAll = Boolean(body.overwriteAll);
      const updates = Array.isArray(body.updates) ? body.updates : [];
      const additions = Array.isArray(body.additions) ? body.additions : [];
      const removeSheetRows = Array.isArray(body.removeSheetRows) ? body.removeSheetRows : [];
      const removeBudgetItemUuids = Array.isArray(body.removeBudgetItemUuids) ? body.removeBudgetItemUuids : [];
      if (updates.length > 100 || additions.length > 100 || removeSheetRows.length > 100 || removeBudgetItemUuids.length > 100) {
        return res.status(400).json({ success: false, error: "Employee sync payload exceeds maximum limit (100)." });
      }
      const result = await applyPullLatestEmployees({
        clientName,
        clientSheetId,
        masterSheetId,
        selectedFyIdx: body.selectedFyIdx ?? body.fyIdx ?? 0,
        fyStartYm: body.fyStartYm || "",
        overwriteAll,
        updates,
        additions,
        removeSheetRows,
        removeBudgetItemUuids,
        userEmail: sessionUser.email || "",
      });
      return res.status(200).json(sanitizeBudgetResultForSession(result, sessionUser, isSysAdmin));
    }

    if (action === "preview_pull_expenses") {
      const result = await previewPullCurrentExpenses({
        clientName,
        clientSheetId,
        masterSheetId,
        selectedFyIdx: body.selectedFyIdx ?? body.fyIdx ?? 0,
        fyStartYm: body.fyStartYm || "",
      });
      return res.status(200).json(sanitizeBudgetResultForSession(result, sessionUser, isSysAdmin));
    }

    if (action === "preview_pull_prev_fy_expenses") {
      const result = await previewPullPrevFyActualExpenses({
        clientName,
        clientSheetId,
        masterSheetId,
        selectedFyIdx: body.selectedFyIdx ?? body.fyIdx ?? 0,
        fyStartYm: body.fyStartYm || "",
      });
      return res.status(200).json(sanitizeBudgetResultForSession(result, sessionUser, isSysAdmin));
    }

    if (action === "apply_pull_expenses") {
      const items = Array.isArray(body.items) ? body.items : null;
      if (!items || items.length > 150) {
        return res.status(400).json({ success: false, error: "items must be an array of at most 150 items." });
      }
      let targetMonthIndices = null;
      if (body.targetMonthIndices !== undefined && body.targetMonthIndices !== null) {
        if (
          !Array.isArray(body.targetMonthIndices) ||
          body.targetMonthIndices.length === 0 ||
          body.targetMonthIndices.length > 12 ||
          !body.targetMonthIndices.every((idx) => Number.isInteger(idx) && idx >= 0 && idx <= 11)
        ) {
          return res.status(400).json({
            success: false,
            error: "targetMonthIndices must be a non-empty array of integers between 0 and 11.",
          });
        }
        targetMonthIndices = body.targetMonthIndices;
      }
      const targetMonthLabel = typeof body.targetMonthLabel === "string" ? body.targetMonthLabel.trim().slice(0, 40) : "";
      const result = await applyPullExpensesToBudget({
        clientName,
        clientSheetId,
        masterSheetId,
        selectedFyIdx: body.selectedFyIdx ?? body.fyIdx ?? 0,
        fyStartYm: body.fyStartYm || "",
        targetMonthIndices,
        targetMonthLabel,
        items,
        overwriteMode: body.overwriteMode === "zero-only" ? "zero-only" : "overwrite",
        updateDeliveryPct: body.updateDeliveryPct !== false,
        zeroUnlistedCategories: Boolean(body.zeroUnlistedCategories),
        removeUnusedUnlistedCategories: Boolean(body.removeUnusedUnlistedCategories),
        preserveUncheckedNames: Array.isArray(body.preserveUncheckedNames)
          ? body.preserveUncheckedNames.slice(0, 150)
          : [],
        userEmail: sessionUser.email || "",
      });
      return res.status(200).json(sanitizeBudgetResultForSession(result, sessionUser, isSysAdmin));
    }

    if (action === "preview_copy_budget_section_from_prev_fy") {
      const section = String(body.section || "").trim().toLowerCase();
      if (!["salary", "contractor", "expense"].includes(section)) {
        return res.status(400).json({ success: false, error: "section must be salary, contractor, or expense." });
      }
      if (section === "salary" && !canViewSalariesAndDividends(sessionUser)) {
        return res.status(403).json({ success: false, error: "Forbidden: Salary access restricted." });
      }
      const result = await previewCopyBudgetSectionFromPrevFy({
        clientName,
        clientSheetId,
        masterSheetId,
        section,
        targetFyIdx: body.targetFyIdx ?? body.fyIdx ?? 1,
        sourceFyIdx: body.sourceFyIdx ?? null,
      });
      return res.status(200).json(sanitizeBudgetResultForSession(result, sessionUser, isSysAdmin));
    }

    if (action === "copy_budget_section_from_prev_fy") {
      const section = String(body.section || "").trim().toLowerCase();
      if (!["salary", "contractor", "expense", "non_operating"].includes(section)) {
        return res.status(400).json({ success: false, error: "section must be salary, contractor, expense, or non_operating." });
      }
      if (section === "salary" && !canViewSalariesAndDividends(sessionUser)) {
        return res.status(403).json({ success: false, error: "Forbidden: Salary access restricted." });
      }
      const result = await copyBudgetSectionFromPrevFy({
        clientName,
        clientSheetId,
        masterSheetId,
        section,
        targetFyIdx: body.targetFyIdx ?? body.fyIdx ?? 1,
        sourceFyIdx: body.sourceFyIdx ?? null,
        copySalaryIncreaseRules: Boolean(body.copySalaryIncreaseRules),
        copyTemporaryAdjustments: Boolean(body.copyTemporaryAdjustments),
        copyPlannedBonuses: Boolean(body.copyPlannedBonuses),
        copyNonOperating: Boolean(body.copyNonOperating),
        includeMonthlyAmounts: body.includeMonthlyAmounts !== false,
        excludeHistoricalLeavers: body.excludeHistoricalLeavers !== false,
        replaceExisting: body.replaceExisting !== false,
        userEmail: sessionUser.email || "",
      });
      return res.status(200).json(sanitizeBudgetResultForSession(result, sessionUser, isSysAdmin));
    }

    if (action === "save_targets") {
      const fyStartYm = String(body.fyStartYm || "").trim();
      if (!ISO_YM_RE.test(fyStartYm)) {
        return res.status(400).json({ success: false, error: "Invalid financial year start month (expected YYYY-MM)." });
      }
      let monthlyTargetsByYm;
      if (body.monthlyTargetsByYm !== undefined) {
        if (!body.monthlyTargetsByYm || typeof body.monthlyTargetsByYm !== "object" || Array.isArray(body.monthlyTargetsByYm)) {
          return res.status(400).json({ success: false, error: "monthlyTargetsByYm must be a map of YYYY-MM to number." });
        }
        const entries = Object.entries(body.monthlyTargetsByYm);
        if (entries.length > 60) {
          return res.status(400).json({ success: false, error: "Too many monthly target entries (max 60)." });
        }
        monthlyTargetsByYm = {};
        for (const [k, v] of entries) {
          if (TARGET_PROTOTYPE_KEYS.has(k) || !ISO_YM_RE.test(k)) {
            return res.status(400).json({ success: false, error: "Invalid month key in monthlyTargetsByYm." });
          }
          const num = parseFiniteTargetNumber(v);
          if (num === null) {
            return res.status(400).json({ success: false, error: "Target amounts must be valid finite numbers." });
          }
          monthlyTargetsByYm[k] = num;
        }
      }
      let spreadAnnualTotal;
      if (body.spreadAnnualTotal !== undefined && body.spreadAnnualTotal !== null) {
        const num = parseFiniteTargetNumber(body.spreadAnnualTotal);
        if (num === null) {
          return res.status(400).json({ success: false, error: "spreadAnnualTotal must be a valid finite number." });
        }
        spreadAnnualTotal = num;
      }
      const result = await saveClientTargets({
        clientName,
        clientSheetId,
        masterSheetId,
        fyStartYm,
        fyIdx: Number.isInteger(Number(body.fyIdx)) ? Number(body.fyIdx) : 0,
        useBudget: typeof body.useBudget === "boolean" ? body.useBudget : undefined,
        monthlyTargetsByYm,
        spreadAnnualTotal,
        userEmail: sessionUser.email || "",
      });
      return res.status(200).json(sanitizeBudgetResultForSession(result, sessionUser, isSysAdmin));
    }

    if (action === "save_assumed_direct_costs") {
      const result = await saveBudgetAssumedDirectCosts({
        clientName,
        clientSheetId,
        masterSheetId,
        fyIdx: body.fyIdx ?? 0,
        fyStartYm: body.fyStartYm || "",
        config: body.config,
        userEmail: sessionUser.email || "",
      });
      return res.status(200).json(sanitizeBudgetResultForSession(result, sessionUser, isSysAdmin));
    }

    if (action === "save_budget_commissions") {
      const result = await saveBudgetCommissionsAssumptions({
        clientName,
        clientSheetId,
        masterSheetId,
        fyIdx: body.fyIdx ?? 0,
        fyStartYm: body.fyStartYm || "",
        config: body.config,
        userEmail: sessionUser.email || "",
      });
      return res.status(200).json(sanitizeBudgetResultForSession(result, sessionUser, isSysAdmin));
    }

    if (action === "save_planned_bonuses") {
      const result = await saveBudgetPlannedBonuses({
        clientName,
        clientSheetId,
        masterSheetId,
        fyIdx: body.fyIdx ?? 0,
        fyStartYm: body.fyStartYm || "",
        bonuses: body.bonuses,
        alsoApplyToLive: Boolean(body.alsoApplyToLive),
        userEmail: sessionUser.email || "",
      });
      return res.status(200).json(sanitizeBudgetResultForSession(result, sessionUser, isSysAdmin));
    }

    if (action === "preview_pull_live_bonuses") {
      const result = await previewPullLivePlannedBonuses({
        clientName,
        clientSheetId,
        masterSheetId,
        fyIdx: body.fyIdx ?? 0,
        fyStartYm: body.fyStartYm || "",
      });
      return res.status(200).json(sanitizeBudgetResultForSession(result, sessionUser, isSysAdmin));
    }

    if (action === "save_non_operating_items") {
      const result = await saveBudgetNonOperatingItems({
        clientName,
        clientSheetId,
        masterSheetId,
        fyIdx: body.fyIdx ?? 0,
        fyStartYm: body.fyStartYm || "",
        config: body.config,
        userEmail: sessionUser.email || "",
      });
      return res.status(200).json(sanitizeBudgetResultForSession(result, sessionUser, isSysAdmin));
    }

    if (action === "set_budget_fy_lock") {
      const targetLocked = Boolean(body.locked);
      const absorbLive = !targetLocked && Boolean(body.absorbLiveSalariesOnUnlock);
      if (absorbLive && !canViewSalariesAndDividends(sessionUser)) {
        return res.status(403).json({ success: false, error: "Forbidden: Salary access restricted." });
      }
      const result = await setBudgetFyLockState({
        clientName,
        clientSheetId,
        masterSheetId,
        fyIdx: body.fyIdx ?? 0,
        fyStartYm: body.fyStartYm || "",
        locked: targetLocked,
        note: body.note || "",
        absorbLiveSalariesOnUnlock: absorbLive,
        userEmail: sessionUser.email || "",
      });
      return res.status(200).json(sanitizeBudgetResultForSession(result, sessionUser, isSysAdmin));
    }

    if (action === "revert_budget_fy_snapshot") {
      const result = await revertBudgetFyToApprovedSnapshot({
        clientName,
        clientSheetId,
        masterSheetId,
        fyIdx: body.fyIdx ?? 0,
        fyStartYm: body.fyStartYm || "",
        userEmail: sessionUser.email || "",
      });
      return res.status(200).json(sanitizeBudgetResultForSession(result, sessionUser, isSysAdmin));
    }

    if (action === "set_budget_salary_live_sync") {
      const result = await setBudgetFySalaryLiveSync({
        clientName,
        clientSheetId,
        masterSheetId,
        fyIdx: body.fyIdx ?? 0,
        fyStartYm: body.fyStartYm || "",
        enabled: Boolean(body.enabled),
        userEmail: sessionUser.email || "",
      });
      return res.status(200).json(sanitizeBudgetResultForSession(result, sessionUser, isSysAdmin));
    }

    return res.status(400).json({ success: false, error: "Invalid budget action specified." });
  } catch (err) {
    console.error("POST /api/pma/budget error:", err);
    const status = Number.isInteger(err?.statusCode) && err.statusCode >= 400 && err.statusCode < 600
      ? err.statusCode
      : 500;
    const msg = isSysAdmin
      ? err.message || "Budget operation failed."
      : sanitizeSpreadsheetTerms(err.message || "Budget operation failed.");
    return res.status(status).json({ success: false, error: msg });
  } finally {
    if (clientName) {
      await flushImmediateAndScheduleBackgroundClientRecomputes(null, clientName).catch(() => {});
    }
  }
}
