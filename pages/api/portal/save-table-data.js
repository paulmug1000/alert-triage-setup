import { installSheetIdBoundary } from "../../../services/sheetTokenService.js";
import { resolveLiveSessionUser, checkRateLimit, getTrustedClientIp } from "../../../services/authService.js";
import { getSheetsClient, withRetry, colLetterToNum } from "../../../services/sheetsClient.js";
import { resolveAuthorizedApiTenant, isUuidString, sanitizeFormulaInput, formatTextForSheetUserEntered, isReadOnlySession, isRestrictedPayrollOrDividendCategory, canAccessPma } from "../../../services/userPermissions.js";
import { assertClientPortalLive } from "../../../services/setupService.js";
import { redisClient } from "../../../services/redisClient.js";
import { memoryCache, invalidatePmaClientCache, del2TierCache } from "../../../services/cacheService.js";
import { logPulseActivity } from "../../../services/pulseLogger.js";
import { assertTrustedOrigin, sanitizeSpreadsheetTerms, normalizeLocalizedNumericString_ } from "../../../utils/helpers.js";
import { flushImmediateAndScheduleBackgroundClientRecomputes } from "../../../services/masterEngineService.js";
import { fetchOutgoingsReconciledColLetters } from "../../../services/expensesService.js";
import { saveTableDataDirect, commitTableDataBatchDirect } from "../../../services/relationalWorkspaceService.js";
import { isSupabaseControlPlaneActive } from "../../../services/supabaseClient.js";
import { loadTenantKeyInfo } from "../../../services/tenantKeyInfoService.js";

function colIdxToLetter_(idx) {
  let c = Number(idx) + 1;
  let letter = "";
  while (c > 0) {
    const rem = (c - 1) % 26;
    letter = String.fromCharCode(65 + rem) + letter;
    c = Math.floor((c - rem - 1) / 26);
  }
  return letter;
}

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

  const rl = await checkRateLimit("portal-save-table", sessionUser.email || getTrustedClientIp(req), 40, 60);
  if (!rl.allowed) {
    return res.status(429).json({ success: false, error: "Too many requests. Please wait a moment and try again." });
  }

  const {
    clientId: reqClientId = "",
    clientSheetId = "",
    clientName,
    sheetName,
    section,
    updates = [],
    entityWrites = [],
  } = req.body || {};

  const effSectionName = sheetName || section || "";
  const hasUpdates = Array.isArray(updates) && updates.length > 0;
  const hasEntityWrites = Array.isArray(entityWrites) && entityWrites.length > 0;
  if ((!String(reqClientId || "").trim() && !String(clientSheetId || "").trim()) || !effSectionName || (!hasUpdates && !hasEntityWrites)) {
    return res.status(400).json({
      success: false,
      error: "clientId, section, and non-empty updates or entityWrites array are required",
    });
  }
  if ((Array.isArray(updates) ? updates.length : 0) + (Array.isArray(entityWrites) ? entityWrites.length : 0) > 500) {
    return res.status(400).json({
      success: false,
      error: "Batch update exceeds maximum limit of 500 ranges.",
    });
  }

  const ALLOWED_SHEETS = {
    outgoings: "Outgoings",
    salaries: "Salaries",
    nbtofind: "NBtoFind",
    "nb to find": "NBtoFind",
  };
  const canonicalSheetName = ALLOWED_SHEETS[String(effSectionName || "").trim().toLowerCase()];
  if (!canonicalSheetName) {
    return res.status(400).json({
      success: false,
      error: "Invalid section specified.",
    });
  }

  let sheets = null;
  const ensureSheets = async () => {
    if (!sheets) sheets = await getSheetsClient();
    return sheets;
  };
  let verifiedClientName = "";
  let cleanClientSheetId = "";

  try {
    // Universal Fail-Closed Authorization Guard: Supabase-first, defer getSheetsClient() strictly to non-Supabase fallback
    let auth = await resolveAuthorizedApiTenant(sessionUser, {
      clientId: reqClientId,
      clientSheetId,
      clientName,
      sheets: null,
    });
    if (!auth.authorized && auth.status === 403 && !(await isSupabaseControlPlaneActive().catch(() => false))) {
      const sheetsClient = await ensureSheets();
      auth = await resolveAuthorizedApiTenant(sessionUser, {
        clientId: reqClientId,
        clientSheetId,
        clientName,
        sheets: sheetsClient,
      });
    }
    if (!auth.authorized) {
      return res.status(auth.status || 403).json({
        success: false,
        error: sessionUser?.isAdmin ? auth.error : sanitizeSpreadsheetTerms(auth.error || "Access denied."),
      });
    }
    verifiedClientName = auth.clientName;
    cleanClientSheetId = auth.clientSheetId;
    const liveGate = await assertClientPortalLive(sessionUser, verifiedClientName, res);
    if (!liveGate.allowed) return;

    if (canonicalSheetName === "NBtoFind" && !canAccessPma(sessionUser)) {
      return res.status(403).json({
        success: false,
        error: "Forbidden: Only Admin and Client Manager accounts can edit NB to find.",
      });
    }

    const isSenior = sessionUser.isSenior || sessionUser.role === "Senior (Restricted)" || String(sessionUser.role || "").toLowerCase().includes("senior");
    if (isSenior) {
      const sLower = String(effSectionName || "").toLowerCase();
      if (sLower.includes("salar") || sLower.includes("divid")) {
        return res.status(403).json({ success: false, error: "Forbidden: Senior users cannot modify salaries or dividends" });
      }
    }

    const reconciledColLetters =
      canonicalSheetName === "Outgoings"
        ? await fetchOutgoingsReconciledColLetters(verifiedClientName, cleanClientSheetId)
        : new Set();

    const tkiPortal = auth?.clientId ? await loadTenantKeyInfo(auth.clientId).catch(() => null) : null;
    const tenantThousandsSep =
      tkiPortal?.thousands_separator || (String(tkiPortal?.currency_symbol || "").trim() === "€" ? "." : ",");

    function sanitizeCell(v) {
      if (Array.isArray(v)) return v.map(sanitizeCell);
      return sanitizeFormulaInput(v, tenantThousandsSep);
    }

    function normalizeCellForSave(v) {
      if (Array.isArray(v)) return v.map(normalizeCellForSave);
      if (typeof v === "string" && tenantThousandsSep === ".") {
        const s = v.trim();
        if (s && !s.startsWith("=") && !s.startsWith("'")) {
          const conv = normalizeLocalizedNumericString_(s, tenantThousandsSep);
          return sanitizeFormulaInput(conv, tenantThousandsSep);
        }
      }
      return sanitizeCell(v);
    }

    // Prepare batch update data with formula injection neutralization and strict cell range validation
    const restrictedOutgoingsRowNums = new Set();
    if (isSenior && canonicalSheetName === "Outgoings" && auth.clientId && Array.isArray(updates) && updates.length > 0) {
      const targetRowSet = new Set();
      for (const u of updates) {
        const rawCoord = String(u?.range || "").trim();
        const coordPart = rawCoord.includes("!") ? rawCoord.split("!").pop().trim() : rawCoord;
        const m = coordPart.toUpperCase().match(/^([A-Z]{1,2})(\d{1,4})(?::([A-Z]{1,2})(\d{1,4}))?$/);
        if (!m) continue;
        const sRow = parseInt(m[2], 10);
        const eRow = m[4] ? parseInt(m[4], 10) : sRow;
        const lo = Math.max(2, Math.min(sRow, eRow));
        const hi = Math.min(224, Math.max(sRow, eRow));
        for (let r = lo; r <= hi; r++) targetRowSet.add(r);
      }
      if (targetRowSet.size > 0) {
        const { getSupabaseAdmin } = await import("../../../services/supabaseClient.js");
        const sbCoord = getSupabaseAdmin();
        if (sbCoord) {
          const { data: coordItems } = await sbCoord
            .from("pulse_outgoing_items")
            .select("id, section, name, sheet_row_num")
            .eq("client_id", auth.clientId)
            .in("sheet_row_num", Array.from(targetRowSet));
          for (const it of coordItems || []) {
            if (
              it?.section === "dividend" ||
              it?.section === "salary" ||
              isRestrictedPayrollOrDividendCategory(it?.name)
            ) {
              const rn = Number(it?.sheet_row_num);
              if (Number.isInteger(rn) && rn > 0) restrictedOutgoingsRowNums.add(rn);
            }
          }
        }
      }
    }

    const data = [];
    const directCellWrites = [];
    for (const u of updates) {
      const rawCoord = String(u.range || "").trim();
      const coordPart = rawCoord.includes("!") ? rawCoord.split("!").pop().trim() : rawCoord;
      if (rawCoord.includes("!")) {
        const prefixTab = rawCoord.split("!")[0].replace(/^'|'$/g, "").trim().toLowerCase();
        if (ALLOWED_SHEETS[prefixTab] !== canonicalSheetName) {
          return res.status(400).json({
            success: false,
            error: sessionUser?.isAdmin ? "Cross-sheet range override is not permitted." : "Invalid update target.",
          });
        }
      }
      const rangeMatch = coordPart.toUpperCase().match(/^([A-Z]{1,2})(\d{1,4})(?::([A-Z]{1,2})(\d{1,4}))?$/);
      if (!rangeMatch) {
        return res.status(400).json({
          success: false,
          error: sessionUser?.isAdmin ? `Invalid cell coordinate: ${coordPart}` : "Invalid field coordinate.",
        });
      }
      const startCol = rangeMatch[1];
      const startRow = parseInt(rangeMatch[2], 10);
      const endCol = rangeMatch[3] || startCol;
      const endRow = rangeMatch[4] ? parseInt(rangeMatch[4], 10) : startRow;

      const startColIdx = colLetterToNum(startCol) - 1;
      const endColIdx = colLetterToNum(endCol) - 1;
      const minRow = Math.min(startRow, endRow);
      const maxRow = Math.max(startRow, endRow);
      const minColIdx = Math.min(startColIdx, endColIdx);
      const maxColIdx = Math.max(startColIdx, endColIdx);

      const rawValues = Array.isArray(u.values) ? u.values : [[u.value]];
      const normalizedRows = rawValues.map((row) => (Array.isArray(row) ? row : [row]));
      const expectedRowCount = maxRow - minRow + 1;
      const expectedColCount = maxColIdx - minColIdx + 1;
      if (normalizedRows.length !== expectedRowCount || normalizedRows.some((r) => r.length !== expectedColCount)) {
        return res.status(400).json({ success: false, error: "Payload dimensions do not match target coordinate bounds." });
      }

      if (minRow < 2) {
        return res.status(400).json({
          success: false,
          error: sessionUser?.isAdmin ? "Header row cannot be modified." : "Header cannot be modified.",
        });
      }
      if (canonicalSheetName === "Outgoings") {
        const overlapsDividends = minRow <= 123 && maxRow >= 115;
        const overlapsSalaries = (minRow <= 7 && maxRow >= 6) || (minRow <= 238 && maxRow >= 230);
        if (isSenior && (overlapsDividends || overlapsSalaries)) {
          return res.status(403).json({
            success: false,
            error: sessionUser?.isAdmin
              ? "Forbidden: Senior users cannot modify salary or dividend rows"
              : "Forbidden: Senior users cannot modify salaries or dividends.",
          });
        }
        for (let r = minRow; r <= maxRow; r++) {
          const isContractorRow = r >= 13 && r <= 110;
          const isDividendRow = !isSenior && (r === 118 || r === 119);
          const isExpenseRow = r >= 126 && r <= 224;
          if (!isContractorRow && !isDividendRow && !isExpenseRow) {
            return res.status(403).json({
              success: false,
              error: sessionUser?.isAdmin ? "This row is not within an editable section." : "This entry cannot be modified.",
            });
          }
        }
        if (isSenior) {
          if (minColIdx === 0 && normalizedRows.some((r) => isRestrictedPayrollOrDividendCategory(r?.[0]))) {
            return res.status(403).json({
              success: false,
              error: "Forbidden: Senior users cannot modify salaries or dividends.",
            });
          }
          if (restrictedOutgoingsRowNums.size > 0) {
            for (let r = minRow; r <= maxRow; r++) {
              if (restrictedOutgoingsRowNums.has(r)) {
                return res.status(403).json({
                  success: false,
                  error: "Forbidden: Senior users cannot modify salaries or dividends.",
                });
              }
            }
          }
        }
        for (let cIdx = minColIdx; cIdx <= maxColIdx; cIdx++) {
          const isEditableCol =
            (cIdx >= 0 && cIdx <= 5) ||
            (cIdx >= 6 && cIdx <= 17) ||
            (cIdx >= 21 && cIdx <= 32) ||
            (cIdx >= 36 && cIdx <= 47);
          if (!isEditableCol) {
            return res.status(403).json({
              success: false,
              error: sessionUser?.isAdmin ? "Formula and total columns cannot be modified." : "Calculated totals cannot be modified.",
            });
          }
          if (maxRow >= 126 && minRow <= 224 && reconciledColLetters.has(colIdxToLetter_(cIdx))) {
            return res.status(403).json({ success: false, error: "Cannot modify expenses for a reconciled month." });
          }
        }
      } else if (canonicalSheetName === "Salaries") {
        if (minRow < 4 || maxRow > 53) {
          return res.status(403).json({ success: false, error: "This entry is not within an editable Salaries range." });
        }
        for (let cIdx = minColIdx; cIdx <= maxColIdx; cIdx++) {
          if (cIdx < 0 || cIdx > 8) {
            return res.status(403).json({ success: false, error: "Calculated totals cannot be modified." });
          }
        }
      } else if (canonicalSheetName === "NBtoFind") {
        const ALLOWED_NB_MONTHLY_ROWS = new Set([3, 5, 10, 25]);
        const ALLOWED_NB_SETTING_ROWS = new Set([9, 12, 21]);
        const isThreeYearMonthCol = (cIdx) =>
          (cIdx >= 6 && cIdx <= 17) ||
          (cIdx >= 21 && cIdx <= 32) ||
          (cIdx >= 36 && cIdx <= 47);
        for (let r = minRow; r <= maxRow; r++) {
          const isMonthlyRow = ALLOWED_NB_MONTHLY_ROWS.has(r);
          const isSettingRow = ALLOWED_NB_SETTING_ROWS.has(r);
          if (!isMonthlyRow && !isSettingRow) {
            return res.status(403).json({ success: false, error: "This entry is not within an editable NB to find range." });
          }
          for (let cIdx = minColIdx; cIdx <= maxColIdx; cIdx++) {
            const validMonthly = isMonthlyRow && isThreeYearMonthCol(cIdx);
            const validSetting = isSettingRow && cIdx === 0;
            if (!validMonthly && !validSetting) {
              return res.status(403).json({ success: false, error: "Field is outside the editable NB to find range." });
            }
          }
        }
      }
      const boundedStartCol = colIdxToLetter_(minColIdx);
      const boundedEndCol = colIdxToLetter_(maxColIdx);
      const fullRange = `${canonicalSheetName}!${boundedStartCol}${minRow}:${boundedEndCol}${maxRow}`;
      const sanitizedRows = normalizedRows.map((row) => row.map(normalizeCellForSave));
      const sheetRowsForUserEntered = sanitizedRows.map((row, rOffset) =>
        row.map((cell, cOffset) => {
          const absR = minRow + rOffset;
          const absC = minColIdx + cOffset;
          const isTextCol =
            (canonicalSheetName === "Outgoings" && absR >= 2 && absC >= 0 && absC <= 3) ||
            (canonicalSheetName === "Salaries" && absR >= 4 && (absC === 0 || absC === 1));
          return isTextCol ? formatTextForSheetUserEntered(cell) : cell;
        })
      );
      data.push({
        range: fullRange,
        values: sheetRowsForUserEntered,
      });
      directCellWrites.push({
        tabName: canonicalSheetName,
        minRow,
        maxRow,
        minColIdx,
        maxColIdx,
        values: sanitizedRows,
      });
    }

    const directRes = hasUpdates
      ? await saveTableDataDirect({
          clientSheetId: cleanClientSheetId,
          clientName: verifiedClientName,
          cellWrites: directCellWrites,
          confirmFormulaOverride: Boolean(req.body?.confirmFormulaOverride),
          isSysAdmin: Boolean(sessionUser?.isAdmin),
          thousandsSeparator: tenantThousandsSep,
          skipCommit: hasEntityWrites,
        })
      : { handled: true };
    if (directRes?.requiresFormulaOverride || directRes?.success === false) {
      return res.status(directRes.statusCode || 409).json(directRes);
    }

    let entityWriteCount = 0;
    const batchCommitTabs = new Set(Array.isArray(directRes?.affectedTabs) ? directRes.affectedTabs : []);
    const batchNotesChangedTabs = new Set();
    const batchAllowClearAllNotesTabs = new Set();
    let entityDirectWritten = false;
    if (hasEntityWrites) {
      if (canonicalSheetName === "Outgoings") {
        const {
          saveExpenseAmountDirect,
          saveDividendsDataDirect,
          loadClientYmLookups_,
        } = await import("../../../services/relationalWorkspaceInputsService.js");
        const { getSupabaseAdmin } = await import("../../../services/supabaseClient.js");
        const sb = getSupabaseAdmin();
        const ymLookups = sb ? await loadClientYmLookups_({ clientId: auth.clientId || null, clientName: verifiedClientName, clientSheetId: cleanClientSheetId }, sb).catch(() => null) : null;
        const colToYm = ymLookups?.Outgoings?.colToYm;
        const reconciledYms = new Set();
        if (colToYm instanceof Map) {
          for (const [cIdx, ym] of colToYm.entries()) {
            if (reconciledColLetters.has(colIdxToLetter_(cIdx))) reconciledYms.add(ym);
          }
        }
        const submittedUuids = entityWrites.map((ew) => String(ew?.outgoingItemUuid || "").trim()).filter(Boolean);
        for (const cleanUuid of submittedUuids) {
          if (!isUuidString(cleanUuid)) {
            return res.status(400).json({ success: false, error: "Invalid outgoingItemUuid in entityWrites." });
          }
        }
        if (isSenior && submittedUuids.length > 0) {
          if (!sb || !auth.clientId) {
            return res.status(403).json({ success: false, error: "Forbidden: Senior users cannot modify salaries or dividends." });
          }
          const { data: itemSecs } = await sb
            .from("pulse_outgoing_items")
            .select("id, section, name")
            .eq("client_id", auth.clientId)
            .in("id", submittedUuids);
          if (
            (itemSecs || []).length !== new Set(submittedUuids).size ||
            (itemSecs || []).some(
              (it) =>
                it?.section === "dividend" ||
                it?.section === "salary" ||
                isRestrictedPayrollOrDividendCategory(it?.name)
            ) ||
            entityWrites.some((ew) => isRestrictedPayrollOrDividendCategory(ew?.name || ew?.label || ""))
          ) {
            return res.status(403).json({ success: false, error: "Forbidden: Senior users cannot modify salaries or dividends." });
          }
        }
        for (const ew of entityWrites) {
          const cleanUuid = String(ew?.outgoingItemUuid || "").trim();
          const isDividendOrDelPctWrite = Boolean(ew?.isDividend || ew?.deliveryPct !== undefined);
          const safeMonthly = {};
          for (const [k, rawV] of Object.entries(ew?.monthlyYmValues || ew?.monthlyValues || {})) {
            const cleanKey = String(k || "").trim();
            if (!/^\d{4}-\d{2}$/.test(cleanKey)) continue;
            if ((!sessionUser.isAdmin || !isDividendOrDelPctWrite) && reconciledYms.has(cleanKey)) {
              return res.status(403).json({ success: false, error: "Cannot modify expenses for a reconciled month." });
            }
            safeMonthly[cleanKey] = normalizeCellForSave(rawV);
          }
          if (isSenior && (ew?.isDividend || ew?.deliveryPct !== undefined)) {
            return res.status(403).json({ success: false, error: "Forbidden: Senior users cannot modify salaries or dividends." });
          }
          if (ew?.isDividend || ew?.deliveryPct !== undefined) {
            const divRes = await saveDividendsDataDirect({
              clientSheetId: cleanClientSheetId,
              clientName: verifiedClientName,
              outgoingItemUuid: cleanUuid,
              ...(ew.dividendSlot !== undefined ? { dividendSlot: ew.dividendSlot } : {}),
              ...(ew.deliveryPct !== undefined ? { deliveryPct: sanitizeCell(ew.deliveryPct) } : {}),
              ...(Object.keys(safeMonthly).length > 0 ? { monthlyAmounts: safeMonthly } : {}),
              confirmFormulaOverride: Boolean(req.body?.confirmFormulaOverride),
              isSysAdmin: Boolean(sessionUser?.isAdmin),
              thousandsSeparator: tenantThousandsSep,
              returnGrid: false,
              skipCommit: true,
            });
            if (divRes?.requiresFormulaOverride || divRes?.success === false) {
              return res.status(divRes.statusCode || 409).json(divRes);
            }
            if (divRes?.handled) {
              entityDirectWritten = true;
              batchCommitTabs.add("Outgoings");
            }
            entityWriteCount += Math.max(1, Object.keys(safeMonthly).length + (ew.deliveryPct !== undefined ? 1 : 0));
          } else if (Object.keys(safeMonthly).length > 0) {
            const expRes = await saveExpenseAmountDirect({
              clientSheetId: cleanClientSheetId,
              clientName: verifiedClientName,
              outgoingItemUuid: cleanUuid,
              monthlyAmounts: safeMonthly,
              reconciledColLetters,
              reconciledMonths: reconciledYms,
              confirmFormulaOverride: Boolean(req.body?.confirmFormulaOverride),
              isSysAdmin: Boolean(sessionUser?.isAdmin),
              thousandsSeparator: tenantThousandsSep,
              skipCommit: true,
            });
            if (expRes?.requiresFormulaOverride || expRes?.success === false) {
              return res.status(expRes.statusCode || 409).json(expRes);
            }
            if (expRes?.handled) {
              entityDirectWritten = true;
              batchCommitTabs.add("Outgoings");
              if (expRes.notesChanged) batchNotesChangedTabs.add("Outgoings");
              if (expRes.allowClearAllNotes) batchAllowClearAllNotesTabs.add("Outgoings");
            }
            entityWriteCount += Object.keys(safeMonthly).length;
          }
        }
      } else if (canonicalSheetName === "Salaries") {
        const { saveEmployeeDataDirect } = await import("../../../services/relationalWorkspaceInputsService.js");
        for (const ew of entityWrites) {
          const empUuid = ew?.employeeUuid ? String(ew.employeeUuid).trim() : null;
          if (empUuid && !isUuidString(empUuid)) {
            return res.status(400).json({ success: false, error: "Invalid employeeUuid in entityWrites." });
          }
          const rawEmp = ew?.employeeData && typeof ew.employeeData === "object" ? ew.employeeData : ew;
          const cleanEmp = {
            name: sanitizeCell(rawEmp?.name ?? ""),
            role: sanitizeCell(rawEmp?.role ?? ""),
            fteSalary: normalizeCellForSave(rawEmp?.fteSalary ?? ""),
            fte: normalizeCellForSave(rawEmp?.fte ?? ""),
            startDate: sanitizeCell(rawEmp?.startDate ?? ""),
            endDate: sanitizeCell(rawEmp?.endDate ?? ""),
            deliveryPct: sanitizeCell(rawEmp?.deliveryPct ?? ""),
            studentLoan: sanitizeCell(rawEmp?.studentLoan ?? rawEmp?.student_loan ?? "No"),
            pension: sanitizeCell(rawEmp?.pension ?? "No"),
            ...(rawEmp?.notes && typeof rawEmp.notes === "object" ? { notes: rawEmp.notes } : {}),
          };
          const empRes = await saveEmployeeDataDirect({
            clientSheetId: cleanClientSheetId,
            clientName: verifiedClientName,
            employeeUuid: empUuid,
            employeeData: cleanEmp,
            thousandsSeparator: tenantThousandsSep,
            skipCommit: true,
          });
          if (!empRes?.handled) {
            return res.status(400).json({ success: false, error: "Salaries entityWrites requires relational storage." });
          }
          entityDirectWritten = true;
          batchCommitTabs.add("Salaries");
          if (empRes.notesChanged) batchNotesChangedTabs.add("Salaries");
          if (empRes.allowClearAllNotes) batchAllowClearAllNotesTabs.add("Salaries");
          entityWriteCount += 1;
        }
      } else if (canonicalSheetName === "NBtoFind") {
        const { saveNBToFindMonthlyValues, saveNBToFindSettings } = await import("../../../services/nbToFindService.js");
        for (const ew of entityWrites) {
          if (ew?.settings && typeof ew.settings === "object") {
            await saveNBToFindSettings({
              clientName: verifiedClientName,
              clientSheetId: cleanClientSheetId,
              useTargets: ew.settings.useTargets,
              useBudgetForIncomeTargets: ew.settings.useBudgetForIncomeTargets,
              directCostsPercentage: ew.settings.directCostsPercentage,
              userEmail: sessionUser.email || sessionUser.name,
              skipCommit: true,
            });
            entityDirectWritten = true;
            batchCommitTabs.add("NBtoFind");
            batchCommitTabs.add("Dashboard");
            entityWriteCount += 1;
          } else if (ew?.settingKey) {
            await saveNBToFindSettings({
              clientName: verifiedClientName,
              clientSheetId: cleanClientSheetId,
              ...(ew.settingKey === "useTargets" ? { useTargets: ew.value } : {}),
              ...(ew.settingKey === "useBudgetForIncomeTargets" ? { useBudgetForIncomeTargets: ew.value } : {}),
              ...(ew.settingKey === "directCostsPercentage" ? { directCostsPercentage: ew.value } : {}),
              userEmail: sessionUser.email || sessionUser.name,
              skipCommit: true,
            });
            entityDirectWritten = true;
            batchCommitTabs.add("NBtoFind");
            batchCommitTabs.add("Dashboard");
            entityWriteCount += 1;
          } else if (ew?.fieldKey) {
            const safeMonthly = {};
            const sourceMap = ew?.monthlyValues || (ew?.periodYm ? { [ew.periodYm]: ew.value } : {});
            for (const [ym, rawV] of Object.entries(sourceMap || {})) {
              const cleanYm = String(ym || "").trim();
              if (!/^\d{4}-\d{2}$/.test(cleanYm)) continue;
              safeMonthly[cleanYm] = normalizeCellForSave(rawV);
            }
            if (Object.keys(safeMonthly).length > 0) {
              const nbRes = await saveNBToFindMonthlyValues({
                clientName: verifiedClientName,
                clientSheetId: cleanClientSheetId,
                fieldKey: String(ew.fieldKey).trim(),
                monthlyValues: safeMonthly,
                userEmail: sessionUser.email || sessionUser.name,
                confirmFormulaOverride: Boolean(req.body?.confirmFormulaOverride),
                isSysAdmin: Boolean(sessionUser?.isAdmin),
                skipCommit: true,
              });
              if (nbRes?.requiresFormulaOverride || nbRes?.success === false) {
                return res.status(nbRes.statusCode || 409).json(nbRes);
              }
              entityDirectWritten = true;
              for (const t of nbRes?.affectedTabs || ["NBtoFind"]) batchCommitTabs.add(t);
              if (nbRes?.notesChanged) batchNotesChangedTabs.add("NBtoFind");
              if (nbRes?.allowClearAllNotes) batchAllowClearAllNotesTabs.add("NBtoFind");
              entityWriteCount += Object.keys(safeMonthly).length;
            }
          }
        }
      } else {
        return res.status(400).json({ success: false, error: "Unsupported section for entityWrites." });
      }
    }

    let didCommitInvalidate = false;
    if ((entityDirectWritten || (hasUpdates && hasEntityWrites && directRes?.handled)) && batchCommitTabs.size > 0) {
      await commitTableDataBatchDirect({
        clientSheetId: cleanClientSheetId,
        clientName: verifiedClientName,
        tabs: [...batchCommitTabs],
        notesChangedTabs: [...batchNotesChangedTabs],
        allowClearAllNotesTabs: [...batchAllowClearAllNotesTabs],
        skipPrimaryRelationalInputsSync:
          canonicalSheetName === "Outgoings" || canonicalSheetName === "NBtoFind",
      });
      didCommitInvalidate = true;
    } else if (hasUpdates && directRes?.handled && !hasEntityWrites) {
      didCommitInvalidate = true;
    }

    if (!directRes?.handled && hasUpdates) {
      const sheetsForLegacy = await ensureSheets();
      await withRetry(() =>
        sheetsForLegacy.spreadsheets.values.batchUpdate({
          spreadsheetId: cleanClientSheetId,
          _deferBackgroundRecompute: true,
          requestBody: {
            valueInputOption: "USER_ENTERED",
            data,
          },
        })
      );

      // Flush immediate recomputes BEFORE invalidating caches so subsequent reads see recalculated data
      await flushImmediateAndScheduleBackgroundClientRecomputes(sheets, verifiedClientName);
    }

    // Invalidate caches for this client across both Portal and PMA (skip when direct commit already invalidated)
    if (!didCommitInvalidate) {
      try {
        const sbCtx = await import("../../../services/masterEngineService.js")
          .then(({ resolveSupabaseSheetContext }) =>
            resolveSupabaseSheetContext({ clientName: verifiedClientName, spreadsheetId: cleanClientSheetId })
          )
          .catch(() => null);
        await invalidatePmaClientCache(cleanClientSheetId, sbCtx?.masterSheetId || null, [
          "outgoings",
          "expenses",
          "salaries",
          "nbtofind",
          "budget",
          "views",
          "dashboard",
          "performance",
          "cash",
          "jobs",
        ]);
      } catch (cacheErr) {
        console.warn("⚠️ Cache invalidation warning:", cacheErr.message);
      }
    }

    // Log Activity asynchronously without blocking response
    const sLower = String(effSectionName || "").toLowerCase();
    let category = "OUTGOINGS";
    let action = "OUTGOINGS_MODIFIED";
    if (sLower.includes("salar")) {
      category = "SALARIES";
      action = "SALARIES_MODIFIED";
    } else if (sLower.includes("divid")) {
      category = "DIVIDENDS";
      action = "DIVIDENDS_MODIFIED";
    } else if (sLower.includes("nb to find") || sLower.includes("nbtofind")) {
      category = "NB_TO_FIND";
      action = "NB_TO_FIND_MODIFIED";
    }

    const totalUpdatedCount = data.length + entityWriteCount;
    const summary = `Updated ${effSectionName} (${totalUpdatedCount} cell${totalUpdatedCount > 1 ? "s" : ""} updated)`;

    logPulseActivity(sheets, {
      clientName: verifiedClientName || clientName || "Client",
      category,
      action,
      summary,
      details: {
        sheetName: canonicalSheetName,
        clientName: verifiedClientName || clientName,
        cellCount: totalUpdatedCount,
      },
      user: sessionUser.name || sessionUser.email
    }).catch((logErr) => {
      console.warn("⚠️ Failed to log table update activity:", logErr.message);
    });

    return res.status(200).json({
      success: true,
      updatedCount: totalUpdatedCount,
    });
  } catch (err) {
    console.error("❌ /api/portal/save-table-data error:", err);
    return res.status(500).json({
      success: false,
      error: sessionUser.isAdmin ? err.message : sanitizeSpreadsheetTerms(err.message || "Failed to save data")
    });
  } finally {
    if (verifiedClientName) {
      await flushImmediateAndScheduleBackgroundClientRecomputes(sheets, verifiedClientName).catch(() => { });
    }
  }
}
