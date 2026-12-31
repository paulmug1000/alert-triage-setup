import { resolveLiveSessionUser, getTrustedClientIp, checkRateLimit } from "../../../services/authService.js";
import {
  listClientCashAdjustments,
  saveOneOffCashAdjustment,
  saveTimingShiftCashAdjustment,
  saveRecurringCashAdjustment,
  toggleCashAdjustmentActive,
  deleteCashAdjustment,
  retireReconCarryoverAdjustment,
} from "../../../services/cashAdjustmentsService.js";
import { fetchCashData, saveCashBankBreakdown } from "../../../services/cashEditService.js";
import { loadClientTaxBillsSchedule, computeTaxPotAdequacySummary } from "../../../services/taxBillsService.js";
import { loadClientTaxPotTransfers } from "../../../services/taxTransfersService.js";
import { flushImmediateAndScheduleBackgroundClientRecomputes, resolveSupabaseSheetContext } from "../../../services/masterEngineService.js";
import { getClients } from "../../../services/workspaces.js";
import { assertSetupClientSheetBinding, canAccessPma, isReadOnlySession, getCanonicalAcSheetId } from "../../../services/userPermissions.js";
import { installSheetIdBoundary, unwrapSheetId } from "../../../services/sheetTokenService.js";
import { assertTrustedOrigin, sanitizeSpreadsheetTerms } from "../../../utils/helpers.js";
import { getSupabaseAdmin } from "../../../services/supabaseClient.js";
import { loadTenantKeyInfo, upsertTenantKeyInfo } from "../../../services/tenantKeyInfoService.js";
import { invalidatePmaClientCache } from "../../../services/cacheService.js";
import {
  normalizeCashReserveConfig,
  VALID_BANK_ACCOUNT_ROLES,
  formatPulseMonthYm,
  summarizeBankAccountsByRole,
} from "../../../utils/cashflowHorizonAndBasisHelper.js";

if (typeof window !== "undefined") {
  throw new Error(
    "SECURITY VIOLATION: pages/api/pma/cash-adjustments.js must never run in browser code."
  );
}

function sanitizeAdjustmentItemForManager(item, isAdmin) {
  if (!item || isAdmin) return item;
  return {
    ...item,
    title: sanitizeSpreadsheetTerms(item.title || ""),
    clientNote: sanitizeSpreadsheetTerms(item.clientNote || ""),
    internalNote: sanitizeSpreadsheetTerms(item.internalNote || ""),
    formulaExpr: "",
    semanticFormula: "",
  };
}

function sanitizeScheduleForManager(sched, isAdmin) {
  if (!sched || isAdmin) return sched;
  return {
    ...sched,
    title: sanitizeSpreadsheetTerms(sched.title || ""),
    clientNote: sanitizeSpreadsheetTerms(sched.clientNote || ""),
    internalNote: sanitizeSpreadsheetTerms(sched.internalNote || ""),
  };
}

function extractBankBreakdownsByMonth(cashData) {
  const out = Object.create(null);
  if (cashData?.bankBreakdownsByMonth && typeof cashData.bankBreakdownsByMonth === "object") {
    for (const [mk, bd] of Object.entries(cashData.bankBreakdownsByMonth)) {
      if (/^\d{4}-\d{2}$/.test(mk) && bd && typeof bd === "object") {
        out[mk] = bd;
      }
    }
  }
  const monthCols = Array.isArray(cashData?.monthCols) ? cashData.monthCols : [];
  const t1Rows = Array.isArray(cashData?.table1Rows) ? cashData.table1Rows : [];
  const actualRow =
    t1Rows.find((r) => r?.rowKey === "t1_actual_closing_balance") ||
    t1Rows.find((r) => Number(r?.sheetRow) === 36) ||
    null;
  if (actualRow && Array.isArray(actualRow.cells)) {
    for (let i = 0; i < monthCols.length; i++) {
      const mk = String(monthCols[i]?.monthKey || "").trim();
      if (!/^\d{4}-\d{2}$/.test(mk)) continue;
      const bd = actualRow.cells[i]?.bankBreakdown;
      if (bd && Array.isArray(bd.accounts) && bd.accounts.length > 0) {
        out[mk] = bd;
      }
    }
  }
  return out;
}

function buildActualClosingByMonth(cashData, bankBreakdownsByMonth = {}) {
  const map = Object.create(null);
  const monthCols = Array.isArray(cashData?.monthCols) ? cashData.monthCols : [];
  const t1Rows = Array.isArray(cashData?.table1Rows) ? cashData.table1Rows : [];
  const actualRow =
    t1Rows.find((r) => r?.rowKey === "t1_actual_closing_balance") ||
    t1Rows.find((r) => Number(r?.sheetRow) === 36) ||
    null;
  if (!actualRow || !Array.isArray(actualRow.cells)) return map;
  for (let i = 0; i < monthCols.length; i++) {
    const mk = String(monthCols[i]?.monthKey || "").trim();
    if (!/^\d{4}-\d{2}$/.test(mk)) continue;
    const cell = actualRow.cells[i];
    if (!cell) continue;
    const numVal =
      cell.numericValue !== undefined &&
      cell.numericValue !== null &&
      cell.numericValue !== "" &&
      Number.isFinite(Number(cell.numericValue))
        ? Number(cell.numericValue)
        : null;
    const fmtVal = String(cell.formattedValue || cell.displayValue || "").trim();
    const hasBreakdown =
      Array.isArray(bankBreakdownsByMonth?.[mk]?.accounts) &&
      bankBreakdownsByMonth[mk].accounts.length > 0;
    const hasActualValue = Boolean(numVal !== null || fmtVal !== "" || hasBreakdown);
    map[mk] = {
      monthKey: mk,
      monthLabel: formatPulseMonthYm(mk),
      numericValue: numVal,
      formattedValue: fmtVal,
      hasActualValue,
      isPreviousMonth: Boolean(monthCols[i]?.isPreviousMonth),
      isCurrentMonth: Boolean(monthCols[i]?.isCurrentMonth),
      isActual: hasActualValue,
    };
  }
  return map;
}

function sanitizeTaxScheduleForManager(taxSchedule, isAdmin) {
  if (!taxSchedule || isAdmin) return taxSchedule;
  const redactList = (list = []) =>
    (list || []).map((b) => ({
      ...b,
      periodLabel: sanitizeSpreadsheetTerms(b.periodLabel || ""),
      existingBill: b.existingBill
        ? {
            ...b.existingBill,
            notes: sanitizeSpreadsheetTerms(b.existingBill.notes || ""),
          }
        : null,
    }));
  return {
    ...taxSchedule,
    vatBills: redactList(taxSchedule.vatBills),
    corpTaxBills: redactList(taxSchedule.corpTaxBills),
  };
}

export default async function handler(req, res) {
  const sessionUser = await resolveLiveSessionUser(req, res);
  if (!sessionUser) {
    return res.status(401).json({ success: false, error: "Active session required." });
  }
  if (!canAccessPma(sessionUser)) {
    return res.status(403).json({
      success: false,
      error: "Only administrators and client managers can manage cashflow adjustments.",
    });
  }

  installSheetIdBoundary(req, res, sessionUser);

  if (req.method === "GET") {
    const rl = await checkRateLimit("pma-view", sessionUser.email || getTrustedClientIp(req), 120, 60);
    if (!rl.allowed) {
      return res.status(429).json({ success: false, error: "Too many requests. Please retry shortly." });
    }

    let { clientId = "", clientName = "", clientSheetId = "" } = req.query;
    if (!clientId && !clientSheetId && clientName) {
      try {
        const all = await getClients();
        const match = all.find(
          (c) => c.clientName?.toLowerCase() === String(clientName).toLowerCase().trim()
        );
        if (match) clientId = match.clientId || match.id || "";
      } catch {}
    }
    if (!clientId && !clientSheetId) {
      return res.status(400).json({ success: false, error: "Missing required clientId parameter." });
    }

    const bindAuth = await assertSetupClientSheetBinding(sessionUser, {
      clientId,
      clientName,
      clientSheetId,
    });
    if (!bindAuth.authorized) {
      return res.status(bindAuth.status || 403).json({
        success: false,
        error: sessionUser.isAdmin
          ? bindAuth.error || "Access denied to this client."
          : "Access denied to this client.",
      });
    }
    const resolvedClientId = bindAuth.clientId || clientId;
    const resolvedClientName = bindAuth.clientName || clientName;
    let resolvedSheetId = clientSheetId || bindAuth.clientSheetId || "";
    if (!resolvedSheetId) {
      const sbCtx = await resolveSupabaseSheetContext({
        clientId: resolvedClientId,
        clientName: resolvedClientName,
      }).catch(() => null);
      resolvedSheetId = sbCtx?.clientSheetId || "";
    }

    try {
      const [adjRes, taxSchedule, cashData, tkiInfo] = await Promise.all([
        listClientCashAdjustments({
          clientId: resolvedClientId,
          clientName: resolvedClientName,
          clientSheetId: resolvedSheetId,
        }),
        loadClientTaxBillsSchedule({
          clientId: resolvedClientId,
          clientName: resolvedClientName,
          clientSheetId: resolvedSheetId,
        }).catch(() => null),
        resolvedSheetId
          ? fetchCashData(resolvedClientName || "Client", resolvedSheetId, false, {
              minBypassAgeMs: sessionUser.isAdmin ? 0 : 15000,
            }).catch(() => null)
          : Promise.resolve(null),
        resolvedClientId
          ? loadTenantKeyInfo(resolvedClientId, { bypassCache: true }).catch(() => null)
          : Promise.resolve(null),
      ]);

      const bankBreakdownsByMonth = extractBankBreakdownsByMonth(cashData);
      const trackedTaxReserveAccounts = Array.isArray(tkiInfo?.key_info_extra?.trackedTaxReserveAccounts)
        ? tkiInfo.key_info_extra.trackedTaxReserveAccounts
        : [];
      const rawConfiguredBanks =
        Array.isArray(cashData?.configuredBankAccounts) && cashData.configuredBankAccounts.length > 0
          ? cashData.configuredBankAccounts
          : Array.isArray(cashData?.bankAccounts)
            ? cashData.bankAccounts
            : [];
      const configuredBankAccounts = rawConfiguredBanks
        .map((b) => {
          if (typeof b === "string") {
            const nm = b.trim();
            return nm ? { name: nm, accountId: "", accountRole: "operating" } : null;
          }
          if (!b || typeof b !== "object") return null;
          const nm = String(b.name || b.accountName || "").trim();
          if (!nm) return null;
          return {
            ...b,
            name: nm,
            accountId: String(b.accountId || b.id || "").trim(),
            accountRole: String(b.accountRole || "operating").trim() || "operating",
          };
        })
        .filter(Boolean);
      const seenCfgIds = new Set(configuredBankAccounts.map((b) => String(b?.accountId || b?.id || "").toLowerCase()).filter(Boolean));
      const seenCfgNames = new Set(configuredBankAccounts.map((b) => String(b?.name || "").toLowerCase().replace(/[^a-z0-9]/g, "")).filter(Boolean));
      for (const tr of trackedTaxReserveAccounts) {
        if (!tr?.name) continue;
        const tid = String(tr.accountId || tr.id || "").trim().toLowerCase();
        const tnm = String(tr.name).toLowerCase().replace(/[^a-z0-9]/g, "");
        if ((tid && seenCfgIds.has(tid)) || (tnm && seenCfgNames.has(tnm))) continue;
        if (tid) seenCfgIds.add(tid);
        if (tnm) seenCfgNames.add(tnm);
        configuredBankAccounts.push({
          name: String(tr.name).trim(),
          accountId: String(tr.accountId || tr.id || "").trim(),
          accountRole: "tax_reserve",
        });
      }
      const isTransfersMode = String(taxSchedule?.taxPaymentMethod || tkiInfo?.tax_payment_method || "Standard")
        .trim()
        .toLowerCase()
        .startsWith("transfer");
      const bdMonths = Object.keys(bankBreakdownsByMonth || {}).sort();
      const latestBdYm = bdMonths.length > 0 ? bdMonths[bdMonths.length - 1] : "";
      const latestBdAccounts = latestBdYm ? (bankBreakdownsByMonth[latestBdYm]?.accounts || []) : [];
      const potStats = summarizeBankAccountsByRole(latestBdAccounts, configuredBankAccounts);
      const hasTaxReserveAccount =
        trackedTaxReserveAccounts.length > 0 ||
        Math.abs(potStats.taxReserveCash || 0) > 0.005 ||
        configuredBankAccounts.some((b) => String(b?.accountRole || "").toLowerCase() === "tax_reserve");
      let taxPotTransfers = null;
      if (isTransfersMode && hasTaxReserveAccount && taxSchedule) {
        const effectiveTrackedTaxReserve = (() => {
          const out = [];
          const seenIds = new Set();
          const seenNames = new Set();
          const pushAcc = (raw) => {
            if (!raw) return;
            const isObj = typeof raw === "object";
            const nm = String(isObj ? raw.name || raw.accountName || "" : raw).trim();
            const id = isObj ? String(raw.id || raw.accountId || "").trim() : "";
            const idKey = id.toLowerCase();
            const nmKey = nm.toLowerCase().replace(/[^a-z0-9]/g, "");
            if (!idKey && !nmKey) return;
            if ((idKey && seenIds.has(idKey)) || (nmKey && seenNames.has(nmKey))) return;
            if (idKey) seenIds.add(idKey);
            if (nmKey) seenNames.add(nmKey);
            out.push({ name: nm || id, id });
          };
          for (const a of trackedTaxReserveAccounts || []) pushAcc(a);
          for (const a of configuredBankAccounts || []) {
            if (String(a?.accountRole || "").toLowerCase() === "tax_reserve") pushAcc(a);
          }
          for (const a of latestBdAccounts || []) {
            if (String(a?.accountRole || "").toLowerCase() === "tax_reserve") pushAcc(a);
          }
          return out;
        })();
        const currentMonthYm = (() => {
          const parts = new Intl.DateTimeFormat("en-CA", {
            timeZone: "Europe/London",
            year: "numeric",
            month: "2-digit",
          }).formatToParts(new Date());
          const y = parts.find((p) => p.type === "year")?.value || "";
          const m = parts.find((p) => p.type === "month")?.value || "";
          return /^\d{4}$/.test(y) && /^\d{2}$/.test(m) ? `${y}-${m}` : new Date().toISOString().slice(0, 7);
        })();
        let expectedCurrentMonthTransfer = null;
        const mCols = Array.isArray(cashData?.monthCols) ? cashData.monthCols : [];
        const curColIdx = mCols.findIndex((mc) => String(mc?.monthKey || "").trim() === currentMonthYm);
        const t1Rows = Array.isArray(cashData?.table1Rows) ? cashData.table1Rows : [];
        if (curColIdx >= 0 && t1Rows.length > 0) {
          const readRowNum = (rn) => {
            const row = t1Rows.find((r) => Number(r?.sheetRow) === rn);
            const cell = row?.cells?.[curColIdx];
            const n = Number(cell?.numericValue);
            return Number.isFinite(n) ? n : 0;
          };
          const r19 = readRowNum(19);
          const r20 = readRowNum(20);
          const r21 = readRowNum(21);
          const r22 = readRowNum(22);
          const total = Math.round(-(r19 + r20 + r21 + r22) * 100) / 100;
          if (total > 0.005) {
            expectedCurrentMonthTransfer = {
              transferYm: currentMonthYm,
              sourceYm: latestBdYm,
              sourceMonthLabel: "",
              amount: total,
              vatAmount: Math.round(-(r21 + r22) * 100) / 100,
              corpTaxAmount: Math.round(-(r19 + r20) * 100) / 100,
            };
          }
        }
        taxPotTransfers = await loadClientTaxPotTransfers({
          clientId: adjRes.clientId || resolvedClientId,
          clientName: adjRes.clientName || resolvedClientName,
          masterSheetId: bindAuth.masterSheetId || "",
          asOfYm: latestBdYm,
          configuredTaxReserveAccounts: effectiveTrackedTaxReserve,
          isTransfersMode: true,
          expectedCurrentMonthTransfer,
        }).catch(() => null);
      }
      const taxPotAdequacy =
        isTransfersMode && hasTaxReserveAccount && taxSchedule
          ? computeTaxPotAdequacySummary({
              taxSchedule,
              asOfYm: latestBdYm,
              taxReserveCash: potStats.taxReserveCash,
              hasTaxReserveAccount,
              postAsOfTransfersTotal: taxPotTransfers?.total || 0,
              pendingTransferTotal: taxPotTransfers?.pendingTotal || 0,
            })
          : null;
      const actualClosingByMonth = buildActualClosingByMonth(cashData, bankBreakdownsByMonth);
      const cashReserveConfig = normalizeCashReserveConfig(tkiInfo?.key_info_extra?.cashReserveConfig);
      const paymentDayProfile =
        tkiInfo?.key_info_extra?.paymentDayProfile && typeof tkiInfo.key_info_extra.paymentDayProfile === "object"
          ? tkiInfo.key_info_extra.paymentDayProfile
          : {};

      return res.status(200).json({
        success: true,
        schemaReady: Boolean(adjRes.schemaReady),
        clientId: adjRes.clientId || resolvedClientId,
        clientName: adjRes.clientName || resolvedClientName,
        items: (adjRes.items || []).map((it) => sanitizeAdjustmentItemForManager(it, sessionUser.isAdmin)),
        schedules: (adjRes.schedules || []).map((s) => sanitizeScheduleForManager(s, sessionUser.isAdmin)),
        categories: adjRes.categories || [],
        taxSchedule: sanitizeTaxScheduleForManager(taxSchedule, sessionUser.isAdmin),
        bankBreakdownsByMonth,
        configuredBankAccounts,
        actualClosingByMonth,
        cashReserveConfig,
        paymentDayProfile,
        currencySymbol: taxSchedule?.currencySymbol || cashData?.currencySymbol || "£",
        thousandsSeparator: taxSchedule?.thousandsSeparator || cashData?.thousandsSeparator || ",",
        taxPaymentMethod: taxSchedule?.taxPaymentMethod || "Standard",
        isTransfersMode,
        taxPotAdequacy,
        horizonMonths: Array.isArray(taxSchedule?.horizonMonths)
          ? taxSchedule.horizonMonths.map((m) => ({
              ...m,
              label: formatPulseMonthYm(m?.ym || m?.monthKey || m?.label || ""),
            }))
          : [],
      });
    } catch (err) {
      console.error("Error in GET /api/pma/cash-adjustments:", err);
      return res.status(500).json({
        success: false,
        error: sessionUser.isAdmin
          ? err.message || "Failed to load cash adjustments."
          : sanitizeSpreadsheetTerms(err.message || "Failed to load cash adjustments."),
      });
    }
  }

  if (req.method !== "POST") {
    return res.status(405).json({ success: false, error: "Method not allowed" });
  }

  if (!assertTrustedOrigin(req, res)) return;
  if (isReadOnlySession(sessionUser)) {
    return res.status(403).json({ success: false, error: "Read-only session cannot modify cash adjustments." });
  }

  const rl = await checkRateLimit("pma-edit", sessionUser.email || getTrustedClientIp(req), 60, 60);
  if (!rl.allowed) {
    return res.status(429).json({ success: false, error: "Too many requests. Please retry shortly." });
  }

  const body = req.body || {};
  const action = String(body.action || "").trim();
  let clientId = String(body.clientId || "").trim();
  let clientName = String(body.clientName || "").trim();
  let clientSheetId = String(body.clientSheetId || "").trim();

  if (!clientId && !clientSheetId && clientName) {
    try {
      const all = await getClients();
      const match = all.find((c) => c.clientName?.toLowerCase() === clientName.toLowerCase().trim());
      if (match) clientId = match.clientId || match.id || "";
    } catch {}
  }
  if (!clientId && !clientSheetId) {
    return res.status(400).json({ success: false, error: "Missing required clientId parameter." });
  }

  const bindAuth = await assertSetupClientSheetBinding(sessionUser, {
    clientId,
    clientName,
    clientSheetId,
  });
  if (!bindAuth.authorized) {
    return res.status(bindAuth.status || 403).json({
      success: false,
      error: sessionUser.isAdmin
        ? bindAuth.error || "Access denied to this client."
        : "Access denied to this client.",
    });
  }
  clientId = bindAuth.clientId || clientId;
  clientName = bindAuth.clientName || clientName;
  clientSheetId = clientSheetId || bindAuth.clientSheetId || "";
  if (!clientSheetId) {
    const sbCtx = await resolveSupabaseSheetContext({ clientId, clientName }).catch(() => null);
    clientSheetId = sbCtx?.clientSheetId || "";
  }

  const userEmail = sessionUser.email || "PMA User";
  const automationCommanderSheetId = getCanonicalAcSheetId();

  try {
    /** @type {any} */
    let result = null;
    if (action === "save_one_off") {
      result = await saveOneOffCashAdjustment({
        clientId,
        clientName,
        clientSheetId,
        payload: {
          id: body.id,
          targetRowKey: body.targetRowKey,
          categoryKey: body.categoryKey,
          periodYm: body.periodYm || body.monthKey,
          expectedDateYmd: body.expectedDateYmd,
          effectMode: body.effectMode,
          amount: body.amount,
          pipelineScope: body.pipelineScope,
          title: body.title,
          clientNote: body.clientNote,
          internalNote: body.internalNote,
          isActive: body.isActive,
        },
        userEmail,
      });
    } else if (action === "save_timing_shift") {
      result = await saveTimingShiftCashAdjustment({
        clientId,
        clientName,
        clientSheetId,
        payload: {
          scheduleId: body.scheduleId,
          targetRowKey: body.targetRowKey,
          categoryKey: body.categoryKey,
          fromYm: body.fromYm,
          toYm: body.toYm,
          fromDateYmd: body.fromDateYmd,
          toDateYmd: body.toDateYmd,
          amount: body.amount,
          shiftDirection: body.shiftDirection,
          pipelineScope: body.pipelineScope,
          title: body.title,
          clientNote: body.clientNote,
          internalNote: body.internalNote,
          isActive: body.isActive,
        },
        userEmail,
      });
    } else if (action === "save_recurring") {
      result = await saveRecurringCashAdjustment({
        clientId,
        clientName,
        clientSheetId,
        payload: {
          scheduleId: body.scheduleId,
          targetRowKey: body.targetRowKey,
          categoryKey: body.categoryKey,
          frequency: body.frequency,
          startYm: body.startYm,
          endYm: body.endYm,
          dayOfMonth: body.dayOfMonth,
          amount: body.amount ?? body.defaultAmount,
          pipelineScope: body.pipelineScope,
          title: body.title,
          clientNote: body.clientNote,
          internalNote: body.internalNote,
          isActive: body.isActive,
        },
        userEmail,
      });
    } else if (action === "toggle_active") {
      result = await toggleCashAdjustmentActive({
        clientId,
        clientName,
        clientSheetId,
        id: body.id,
        scheduleId: body.scheduleId,
        isActive: body.isActive,
        userEmail,
      });
    } else if (action === "delete") {
      result = await deleteCashAdjustment({
        clientId,
        clientName,
        clientSheetId,
        id: body.id,
        scheduleId: body.scheduleId,
        deleteScope: body.deleteScope,
        userEmail,
      });
    } else if (action === "retire_recon_carryover") {
      result = await retireReconCarryoverAdjustment({
        clientId,
        clientName,
        clientSheetId,
        itemId: body.itemId || body.id,
        newAmount: body.newAmount,
        userEmail,
      });
    } else if (action === "save_bank_breakdown") {
      if (!clientSheetId) {
        return res.status(400).json({ success: false, error: "Client workspace could not be resolved." });
      }
      const bankRes = await saveCashBankBreakdown({
        clientName: clientName || "Client",
        clientSheetId,
        monthKey: body.monthKey,
        accounts: Array.isArray(body.accounts) ? body.accounts : [],
        clear: Boolean(body.clear),
        userEmail,
        automationCommanderSheetId,
      });
      if (!sessionUser.isAdmin && bankRes && typeof bankRes === "object") {
        const { colIdx: _ci, cellRef: _cr, ...safeBankRes } = bankRes;
        return res.status(200).json(safeBankRes);
      }
      return res.status(200).json(bankRes);
    } else if (action === "save_treasury_settings") {
      const sb = getSupabaseAdmin();
      const existing = await loadTenantKeyInfo(clientId, { bypassCache: true, supabase: sb });
      const nextExtra = {
        ...(existing?.key_info_extra && typeof existing.key_info_extra === "object"
          ? existing.key_info_extra
          : {}),
      };
      if (body.cashReserveConfig !== undefined) {
        nextExtra.cashReserveConfig = normalizeCashReserveConfig(body.cashReserveConfig);
      }
      if (body.paymentDayProfile && typeof body.paymentDayProfile === "object") {
        const cleanProf = {};
        for (const k of ["netPayDay", "payeNicDay", "pensionDay", "vatDdDay", "corpTaxDay", "dividendsDay"]) {
          const n = parseInt(String(body.paymentDayProfile[k] ?? ""), 10);
          if (Number.isInteger(n) && n >= 1 && n <= 28) cleanProf[k] = n;
        }
        nextExtra.paymentDayProfile = cleanProf;
      }
      const patch = { key_info_extra: nextExtra };
      if (body.accountRolesByAccount && typeof body.accountRolesByAccount === "object") {
        const roleMap = body.accountRolesByAccount;
        const currBanks = Array.isArray(existing?.bank_account_details) ? existing.bank_account_details : [];
        patch.bank_account_details = currBanks.map((b) => {
          if (!b || typeof b !== "object") return b;
          const idKey = String(b.accountId || b.id || "").trim();
          const nameKey = String(b.name || "").trim();
          const rawRole = (idKey && Object.prototype.hasOwnProperty.call(roleMap, idKey) ? roleMap[idKey] : undefined)
            ?? (nameKey && Object.prototype.hasOwnProperty.call(roleMap, nameKey) ? roleMap[nameKey] : undefined);
          if (rawRole !== undefined) {
            const cleanRole = String(rawRole || "").trim().toLowerCase();
            if (VALID_BANK_ACCOUNT_ROLES.has(cleanRole)) {
              return { ...b, accountRole: cleanRole };
            }
          }
          return b;
        });
      }
      const upRes = await upsertTenantKeyInfo(
        {
          clientId,
          clientName: clientName || existing?.client_name || "",
        },
        patch,
        { supabase: sb }
      );
      if (!upRes?.ok) {
        throw new Error("Failed to save reserve target.");
      }
      const sbCtx = await resolveSupabaseSheetContext({
        clientId,
        spreadsheetId: clientSheetId ? unwrapSheetId(clientSheetId) : undefined,
        clientName: clientName || existing?.client_name || undefined,
      }).catch(() => null);
      const rawSheetIdForCache = sbCtx?.clientSheetId || (clientSheetId ? unwrapSheetId(clientSheetId) : "");
      const cashAdjScopes = ["cash", "views", "settings", "keyinfo", "all"];
      if (sbCtx?.clientId && body.accountRolesByAccount) {
        const { markClientRelationalInputsDirty } = await import(
          "../../../services/calcEngine/pureRelationalCalcEngine.js"
        );
        const { scheduleOrRunInteractivePureRecalc } = await import(
          "../../../services/deferredCommitAndRecalcCoordinator.js"
        );
        await markClientRelationalInputsDirty(sbCtx.clientId);
        await scheduleOrRunInteractivePureRecalc({
          clientId: sbCtx.clientId,
          clientName: sbCtx.clientName || clientName || existing?.client_name || "",
          dirtyDomains: ["keyinfo", "cash"],
          onPersisted: () => invalidatePmaClientCache(rawSheetIdForCache || clientId, sbCtx?.masterSheetId || null, cashAdjScopes).catch(() => {}),
        });
      }
      await invalidatePmaClientCache(
        rawSheetIdForCache || clientId,
        sbCtx?.masterSheetId || null,
        cashAdjScopes
      ).catch(() => {});
      return res.status(200).json({
        success: true,
        cashReserveConfig: normalizeCashReserveConfig(nextExtra.cashReserveConfig),
        paymentDayProfile: nextExtra.paymentDayProfile || {},
      });
    } else {
      return res.status(400).json({ success: false, error: `Unknown action: ${action || "none"}` });
    }

    return res.status(200).json({
      ...result,
      ...(result.item ? { item: sanitizeAdjustmentItemForManager(result.item, sessionUser.isAdmin) } : {}),
      ...(result.schedule ? { schedule: sanitizeScheduleForManager(result.schedule, sessionUser.isAdmin) } : {}),
      items: (result.items || []).map((it) => sanitizeAdjustmentItemForManager(it, sessionUser.isAdmin)),
      schedules: (result.schedules || []).map((s) => sanitizeScheduleForManager(s, sessionUser.isAdmin)),
    });
  } catch (err) {
    console.error(`Error in POST /api/pma/cash-adjustments (${action}):`, err);
    return res.status(400).json({
      success: false,
      error: sessionUser.isAdmin
        ? err.message || "Failed to save cash adjustment."
        : sanitizeSpreadsheetTerms(err.message || "Failed to save cash adjustment."),
    });
  } finally {
    await flushImmediateAndScheduleBackgroundClientRecomputes(null, clientName || clientSheetId).catch(() => {});
  }
}
