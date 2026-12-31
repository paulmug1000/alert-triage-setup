import { withRetry } from "./sheetsClient.js";
import { isQuickBooksAccountingTool } from "../utils/accountingProviderRegistry.js";
import { memoryCache } from "./cacheService.js";
import {
  canonicalizeInvoiceStatus,
  canonicalizeExpenseStatus,
  DEFAULT_DIRECT_COST_VAT,
  parseDefaultDirectCostVat,
  formatInvoiceRefForDisplay,
} from "../utils/helpers.js";
import { resolveSupabaseSheetContext } from "./masterEngineService.js";
import { recomputeCrmComparisonInSupabase } from "./masterSyncEngine.js";
import { getSupabaseAdmin, isSupabaseConfigured } from "./supabaseClient.js";
import { loadTenantKeyInfo } from "./tenantKeyInfoService.js";
import { loadTenantConnectorConfig } from "./stage6SchemaStatus.js";
import { readRelationalSequenceLocksForClient } from "./automators/sequenceLockService.js";
import { extractCreditNoteMetaFromInvoiceRow } from "./phase12SchemaStatus.js";

function hasNonZeroMoney_(val) {
  if (val === undefined || val === null || val === "") return false;
  if (typeof val === "number") return Math.abs(val) > 0.001;
  const s = String(val).trim();
  if (!s) return false;
  const n = parseFloat(s.replace(/[£$€,\s]/g, ""));
  return !isNaN(n) && Math.abs(n) > 0.001;
}

export async function getToleranceValues(sheets, masterSheetId, { clientName = "", clientId = "" } = {}) {
  const cleanId = masterSheetId
    ? String(masterSheetId).replace(/.*\/d\/([a-zA-Z0-9-_]+).*/, "$1")
    : "";
  const cacheKey = cleanId ? `pulse:tolerance:${cleanId}` : clientName ? `pulse:tolerance:c:${clientName.toLowerCase()}` : "";
  if (cacheKey) {
    const cached = memoryCache.get(cacheKey);
    if (cached) return cached;
  }
  const defaultResult = {
    invoiceMonthsTolerance: 2,
    expenseMonthsTolerance: 1,
    defaultDaysToPay: 30,
    invoiceLogicMode: "50-50",
    retainerInvoiceDay: 28,
    expenseLogicMode: "100 at start",
    retainerExpenseDay: 28,
    retainerDurationMode: "Raw date rounding",
    defaultDirectCostVat: DEFAULT_DIRECT_COST_VAT,
  };
  try {
    const sbCtx = (cleanId || clientName || clientId)
      ? await resolveSupabaseSheetContext({
          spreadsheetId: cleanId || "",
          clientName: clientName || "",
          clientId: clientId || "",
        }).catch(() => null)
      : null;
    if (sbCtx?.clientId && sbCtx.masterMode === "supabase" && isSupabaseConfigured()) {
      const supabase = getSupabaseAdmin();
      if (supabase) {
        const tki = await loadTenantKeyInfo(sbCtx.clientId, { supabase }).catch(() => null);
        if (tki) {
          const inv = tki.automation_config?.invoices || {};
          const exp = tki.automation_config?.expenses || {};
          const adj = tki.date_adjustment_rules || {};
          const b52Val = parseInt(inv.defaultDaysToPay, 10);
          const b51Val = parseInt(inv.defaultRetainerInvoiceDate, 10);
          const b106Val = parseInt(exp.defaultRetainerExpenseDate, 10);
          const invTol = Number(inv.monthTolerance);
          const expTol = Number(exp.monthTolerance);
          const relResult = {
            invoiceMonthsTolerance: Number.isFinite(invTol) ? invTol : (inv.monthTolerance || 2),
            expenseMonthsTolerance: Number.isFinite(expTol) ? expTol : (exp.monthTolerance || 1),
            defaultDaysToPay: !isNaN(b52Val) && b52Val >= 0 && b52Val <= 365 ? b52Val : 30,
            invoiceLogicMode: String(inv.defaultProjectInvoiceDetails || "50-50").trim(),
            retainerInvoiceDay: !isNaN(b51Val) && b51Val > 0 ? b51Val : 28,
            expenseLogicMode: String(exp.defaultDirectCostDetails || "100 at start").trim(),
            retainerExpenseDay: !isNaN(b106Val) && b106Val > 0 ? b106Val : 28,
            retainerDurationMode: String(adj.retainerDur || "Raw date rounding").trim() || "Raw date rounding",
            defaultDirectCostVat: parseDefaultDirectCostVat(exp.defaultDirectCostVat, DEFAULT_DIRECT_COST_VAT),
          };
          if (cacheKey) {
            memoryCache.set(cacheKey, relResult, 300);
          }
          return relResult;
        }
      }
    }
    if (!sheets || !masterSheetId) return defaultResult;

    const response = await sheets.spreadsheets.values.batchGet(
      {
        spreadsheetId: masterSheetId,
        ranges: [
          "DataChgAlert!F39",
          "DataChgAlert!J111",
          "DataChgAlert!B52",
          "DataChgAlert!B50",
          "DataChgAlert!B51",
          "DataChgAlert!B105",
          "DataChgAlert!B106",
          "KeyInfo!F18"
        ],
        valueRenderOption: "UNFORMATTED_VALUE",
      },
      { timeout: 3500, retry: false }
    );
    const ranges = response.data.valueRanges || [];
    const b52Val = parseInt(ranges[2]?.values?.[0]?.[0], 10);
    const b51Val = parseInt(ranges[4]?.values?.[0]?.[0], 10);
    const b106Val = parseInt(ranges[6]?.values?.[0]?.[0], 10);
    const retainerDurationMode = String(ranges[7]?.values?.[0]?.[0] || "Raw date rounding").trim() || "Raw date rounding";
    const result = {
      invoiceMonthsTolerance: ranges[0]?.values?.[0]?.[0] || 2,
      expenseMonthsTolerance: ranges[1]?.values?.[0]?.[0] || 1,
      defaultDaysToPay: !isNaN(b52Val) && b52Val >= 0 && b52Val <= 365 ? b52Val : 30,
      invoiceLogicMode: String(ranges[3]?.values?.[0]?.[0] || "50-50").trim(),
      retainerInvoiceDay: !isNaN(b51Val) && b51Val > 0 ? b51Val : 28,
      expenseLogicMode: String(ranges[5]?.values?.[0]?.[0] || "100 at start").trim(),
      retainerExpenseDay: !isNaN(b106Val) && b106Val > 0 ? b106Val : 28,
      retainerDurationMode,
    };
    if (cacheKey) {
      memoryCache.set(cacheKey, result, 300);
    }
    return result;
  } catch (err) {
    console.log("⚠️ Using default tolerance values");
    return defaultResult;
  }
}

export async function getCRMMatchingMode(sheets, masterSheetId, { clientName = "", clientId = "" } = {}) {
  try {
    const cleanId = masterSheetId
      ? String(masterSheetId).replace(/.*\/d\/([a-zA-Z0-9-_]+).*/, "$1")
      : "";
    if (cleanId || clientName || clientId) {
      const sbCtx = await resolveSupabaseSheetContext({
        spreadsheetId: cleanId || "",
        clientName: clientName || "",
        clientId: clientId || "",
      }).catch(() => null);
      if (sbCtx?.clientId && sbCtx.masterMode === "supabase" && isSupabaseConfigured()) {
        const supabase = getSupabaseAdmin();
        const [tki, cfgData] = await Promise.all([
          loadTenantKeyInfo(sbCtx.clientId, { supabase }).catch(() => null),
          supabase ? loadTenantConnectorConfig(sbCtx, { supabase }).catch(() => null) : Promise.resolve(null),
        ]);
        const mode = String(tki?.crm_drives || cfgData?.crm_comp_controls?.[1]?.[1] || "").trim();
        if (mode) {
          return mode === "Confirmed" ? "Confirmed" : "Pipeline";
        }
      }
    }
    if (!sheets || !masterSheetId) return "Confirmed";
    const response = await sheets.spreadsheets.values.get({
      spreadsheetId: masterSheetId,
      range: "CRMComp!B2:B2",
    });
    const mode = response.data.values?.[0]?.[0];
    return mode === "Confirmed" ? "Confirmed" : "Pipeline";
  } catch (err) {
    console.log("⚠️ Defaulting CRM mode to Confirmed");
    return "Confirmed";
  }
}

export async function setMasterSwitch(sheets, spreadsheetId, sheetName, value) {
  const supaCtx = spreadsheetId
    ? await resolveSupabaseSheetContext({ spreadsheetId }).catch(() => null)
    : null;
  if (supaCtx && supaCtx.masterMode === "supabase") {
    return;
  }
  if (value === true) {
    try {
      const currentResp = await sheets.spreadsheets.values.get({
        spreadsheetId,
        range: `${sheetName}!E2`,
      });
      const currentVal = currentResp.data.values?.[0]?.[0];
      const alreadyOn = (currentVal === true || String(currentVal).toUpperCase() === "TRUE");
      if (alreadyOn) {
        console.log(`  ✅ ${sheetName} switch already ON - skipping write and delay`);
        return;
      }
    } catch (e) {
      console.log(`  ⚠ Could not check ${sheetName} switch state: ${e.message} - proceeding with write`);
    }
    await sheets.spreadsheets.values.update({
      spreadsheetId,
      range: `${sheetName}!E2`,
      valueInputOption: "RAW",
      requestBody: { values: [[true]] },
    });
    await new Promise(r => setTimeout(r, 1000));
    return;
  }
  console.log(`  ⏭ ${sheetName} switch left ON (permanent mode - not turning off)`);
}

export async function setCRMMode(sheets, spreadsheetId, mode, currentMode = null) {
  if (currentMode !== null && String(currentMode).trim() === mode) {
    console.log(`  ✅ CRMComp!B2 already set to ${mode} - skipping write and delay`);
    return;
  }
  const supaCtx = await resolveSupabaseSheetContext({ spreadsheetId });
  if (supaCtx && supaCtx.masterMode === "supabase") {
    await recomputeCrmComparisonInSupabase(sheets, supaCtx.clientName, mode);
    return;
  }
  await sheets.spreadsheets.values.update({
    spreadsheetId,
    range: "CRMComp!B2",
    valueInputOption: "RAW",
    requestBody: {
      values: [[mode]],
    },
  });
  await new Promise(r => setTimeout(r, 1000));
}

export const GAS_LOCK_STALE_MS = 10 * 60 * 1000; // 10 minutes (GAS hard execution limit is 6m)
export const GAS_LOCK_FORCE_CLEAR_MS = 30 * 60 * 1000; // 30 minutes fallback clear if GAS trigger has not self-healed

export function parseGASLockTimestamp(tsRaw) {
  if (tsRaw === null || tsRaw === undefined || tsRaw === "") return null;
  if (tsRaw instanceof Date && !isNaN(tsRaw.getTime())) {
    return tsRaw;
  }
  // If it's a numeric serial date (e.g. 46329.3517 from Google Sheets)
  if (typeof tsRaw === "number" || (typeof tsRaw === "string" && /^\d+(\.\d+)?$/.test(tsRaw.trim()))) {
    const num = Number(tsRaw);
    if (!isNaN(num) && num > 30000 && num < 80000) {
      // Excel/Google Sheets serial date (days since Dec 30 1899)
      const ms = Math.round((num - 25569) * 86400 * 1000);
      return new Date(ms);
    }
  }
  if (typeof tsRaw !== "string") return null;
  const str = tsRaw.trim();
  if (!str) return null;

  // Format: "Tue 3-Nov 04:35" or "Wed 21-Oct 11:30" (missing year)
  const noYearMatch = str.match(/(?:[A-Za-z]{3}\s+)?(\d{1,2})-([A-Za-z]{3})\s+(\d{1,2}):(\d{2})/i);
  if (noYearMatch) {
    const currentYear = new Date().getFullYear();
    const day = noYearMatch[1];
    const mon = noYearMatch[2];
    const time = `${noYearMatch[3]}:${noYearMatch[4]}`;
    const candidate = new Date(`${day} ${mon} ${currentYear} ${time}`);
    if (!isNaN(candidate.getTime())) {
      return candidate;
    }
  }

  // Format: "dd/MM/yyyy HH:mm:ss" or "dd/MM/yyyy HH:mm" (UK format with time)
  const ukMatch = str.match(/^(\d{1,2})\/(\d{1,2})\/(\d{4})\s+(\d{1,2}):(\d{2})(?::(\d{2}))?/);
  if (ukMatch) {
    const day = ukMatch[1].padStart(2, "0");
    const mon = ukMatch[2].padStart(2, "0");
    const year = ukMatch[3];
    const time = `${ukMatch[4].padStart(2, "0")}:${ukMatch[5]}${ukMatch[6] ? `:${ukMatch[6]}` : ":00"}`;
    const isoCandidate = new Date(`${year}-${mon}-${day}T${time}`);
    if (!isNaN(isoCandidate.getTime())) return isoCandidate;
  }

  // If string contains NO time component (e.g. "03/11/2026", "2026-11-03", "3-Nov-2026"):
  // IT HAS NO MINUTE PRECISION. A date-only string MUST NOT be used for 10-minute timeout calculation!
  if (!str.includes(":") && !str.includes("T")) {
    // If it's a date from a previous calendar day, it is definitely stale (e.g. days/weeks old)
    const dateOnlyMatch = str.match(/^(\d{1,2})\/(\d{1,2})\/(\d{4})$/);
    if (dateOnlyMatch) {
      const day = parseInt(dateOnlyMatch[1], 10);
      const mon = parseInt(dateOnlyMatch[2], 10) - 1;
      const year = parseInt(dateOnlyMatch[3], 10);
      const endOfThatDay = new Date(Date.UTC(year, mon, day, 23, 59, 59));
      if (Date.now() - endOfThatDay.getTime() > 24 * 60 * 60 * 1000) {
        return endOfThatDay; // From a previous day, definitely stale
      }
    }
    return null; // Date is today without a time: cannot measure 10-minute lock lease safely!
  }

  // Standard ISO or Date.parse fallback
  const d = new Date(str);
  if (!isNaN(d.getTime())) {
    const yr = d.getFullYear();
    if (yr < 2020 || yr > 2050) return null;
    return d;
  }
  return null;
}

export async function checkAllGASLocks(sheets, masterSheetId, cachedData = null) {
  const result = { invoice: { locked: false }, expense: { locked: false }, crm: { locked: false } };
  if (!masterSheetId) return result;
  try {
    if (cachedData === null || cachedData === undefined) {
      const sbCtx = await resolveSupabaseSheetContext({ spreadsheetId: masterSheetId }).catch(() => null);
      if (sbCtx?.clientId && sbCtx.masterMode === "supabase") {
        const relLocks = await readRelationalSequenceLocksForClient(sbCtx);
        return {
          invoice: relLocks.invoice || { locked: false },
          expense: relLocks.expense || { locked: false },
          crm: relLocks.crm || { locked: false },
        };
      }
    }
    let row = [];
    if (cachedData) {
      row = Array.isArray(cachedData[0]) ? cachedData[0] : (Array.isArray(cachedData) ? cachedData : []);
    } else {
      const resp = await withRetry(() => sheets.spreadsheets.values.get({
        spreadsheetId: masterSheetId,
        range: "DataChgAlert!B4:I4",
      }));
      row = (resp.data.values || [[]])[0] || [];
    }
    const metaByType = {
      invoice: { category: "INVOICES", label: "Invoice Sequence" },
      expense: { category: "EXPENSES", label: "Expenses Sequence" },
      crm: { category: "CRM", label: "CRM Sequence" },
    };
    const check = async (fIdx, tIdx, name, fCell, tCell) => {
      const flag = String(row[fIdx] || "").trim().toUpperCase();
      const tsRaw = row[tIdx];
      if (flag !== "YES") return { locked: false };
      const tsDate = parseGASLockTimestamp(tsRaw);
      if (tsDate) {
        const ageMs = Date.now() - tsDate.getTime();
        if (ageMs > GAS_LOCK_STALE_MS) {
          const meta = metaByType[name] || { category: name.toUpperCase(), label: `${name} Sequence` };
          const startedIso = tsDate.toISOString();
          const staleTimeout = {
            category: meta.category,
            label: meta.label,
            startedAt: startedIso,
            summary: `Error: ${meta.label} Timeout`,
            errorText: `${meta.label} - Execution timed out or terminated unexpectedly (exceeded GAS 6-minute execution limit).`,
          };
          if (ageMs > GAS_LOCK_FORCE_CLEAR_MS) {
            console.log(`  ⚠️ GAS lock for ${name} is >30m stale - clearing in DataChgAlert`);
            try {
              await withRetry(() => sheets.spreadsheets.values.batchUpdate({
                spreadsheetId: masterSheetId,
                requestBody: {
                  data: [
                    { range: `DataChgAlert!${fCell}`, values: [["NO"]] },
                    { range: `DataChgAlert!${tCell}`, values: [[""]] },
                  ],
                  valueInputOption: "RAW"
                }
              }));
            } catch (e) { }
          } else {
            console.log(`  ⚠️ GAS lock for ${name} is >10m stale (${Math.round(ageMs / 60000)}m) - treating as timed out`);
          }
          return { locked: false, staleTimeout };
        }
      }
      return { locked: true, message: `The ${name} automation sequence is currently running for this client.` };
    };
    result.invoice = await check(0, 1, "invoice", "B4", "C4");
    result.expense = await check(4, 5, "expense", "F4", "G4");
    result.crm = await check(6, 7, "crm", "H4", "I4");
  } catch (e) {
    console.log(`  ⚠️ Could not read GAS locks: ${e.message} - proceeding anyway`);
  }
  return result;
}

export async function fetchJobRowsForDisplay(sheets, spreadsheetId, tabName, parentRowNum, highlightSlot, sharedData = null, opts = {}) {
  const { jobUuid = null, clientName = "" } = opts || {};
  if ((!spreadsheetId && !clientName) || (!parentRowNum && !jobUuid)) return null;
  try {
    let effectiveParentRowNum = parentRowNum ? Number(parentRowNum) : null;
    let rows = [];
    if (sharedData && tabName === "Confirmed" && sharedData.confirmedDataWide && effectiveParentRowNum) {
      rows = sharedData.confirmedDataWide;
    } else if (sharedData && tabName === "Pipeline" && sharedData.pipelineData && effectiveParentRowNum) {
      rows = sharedData.pipelineData;
    } else {
      const sbCtx = await resolveSupabaseSheetContext({
        spreadsheetId: spreadsheetId || "",
        clientName: clientName || "",
      }).catch(() => null);
      if (
        sbCtx?.clientId &&
        (sbCtx.phase9CalcMode === "pure_relational" || (sbCtx.jobsMode === "relational" && sbCtx.jobsReadMode === "relational"))
      ) {
        const { preloadClientRelationalJobsBundle, buildRelationalFormattedTabRowsFromBundle } = await import("./relationalJobsService.js");
        const relBundle = await preloadClientRelationalJobsBundle(sbCtx, {
          includeConfirmed: tabName === "Confirmed",
          includePipeline: tabName === "Pipeline",
        });
        if (relBundle) {
          if (sbCtx.stage1ReadMode === "pure_entity") {
            const { buildTypedJobReadRecordsFromBundle, buildCompatRowArrayFromTypedRecords } = await import("./relationalJobReadService.js");
            rows = buildCompatRowArrayFromTypedRecords(
              buildTypedJobReadRecordsFromBundle(relBundle, tabName, { maxColLimit: 107 })
            );
          } else {
            rows = buildRelationalFormattedTabRowsFromBundle(relBundle, tabName)?.rows || [];
          }
          if (!effectiveParentRowNum && jobUuid && relBundle.relLookup?.jobsByTabAndRow instanceof Map) {
            const prefix = `${String(tabName || "").toLowerCase()}:`;
            for (const [k, j] of relBundle.relLookup.jobsByTabAndRow.entries()) {
              if (k.startsWith(prefix) && j?.id === jobUuid) {
                const parsed = parseInt(k.slice(prefix.length), 10);
                if (Number.isInteger(parsed) && parsed >= 2) {
                  effectiveParentRowNum = parsed;
                  break;
                }
              }
            }
          }
        }
      } else if (sheets && spreadsheetId && effectiveParentRowNum) {
        const rangeEndCol = tabName === "Pipeline" ? "DD" : "CR";
        const resp = await withRetry(() => sheets.spreadsheets.values.get({
          spreadsheetId,
          range: `${tabName}!A1:${rangeEndCol}${effectiveParentRowNum + 30}`,
          valueRenderOption: "FORMATTED_VALUE",
        }));
        rows = resp.data.values || [];
      }
    }
    if (!effectiveParentRowNum) return null;
    let targetRowIndex = effectiveParentRowNum - 1;
    let targetRow = rows[targetRowIndex] || [];
    let curClient = String(targetRow[0] || "").trim();
    let curJob = String(targetRow[1] || "").trim();

    // If targetRow has empty client and jobName, it is a child row. Scan upwards to find the enclosing parent row.
    if (!curClient && !curJob) {
      let scanIdx = targetRowIndex - 1;
      while (scanIdx >= (tabName === "Pipeline" ? 5 : 1)) {
        const candidate = rows[scanIdx] || [];
        const candClient = String(candidate[0] || "").trim();
        const candJob = String(candidate[1] || "").trim();
        if (candClient || candJob) {
          curClient = candClient;
          curJob = candJob;
          targetRowIndex = scanIdx;
          targetRow = candidate;
          break;
        }
        scanIdx--;
      }
    }
    if (!curClient && !curJob) return null;

    // Check if targetRow is already the parent row
    const targetRev = String(targetRow[32] || "").trim();
    const targetRech = tabName === "Confirmed" && hasNonZeroMoney_(targetRow[17]);
    const targetType = String(targetRow[35] || "").trim();
    const targetStart = String(targetRow[37] || "").trim();
    const targetCode = String(targetRow[2] || "").trim();
    let trueParentIndex = targetRowIndex;

    // Only scan upwards if targetRow is NOT already a parent row
    if (!targetRev && !targetRech && !targetType && !targetStart && !targetCode) {
      let pIdx = targetRowIndex - 1;
      while (pIdx >= (tabName === "Pipeline" ? 5 : 1)) {
        const prev = rows[pIdx] || [];
        const prevClient = String(prev[0] || "").trim();
        const prevJob = String(prev[1] || "").trim();

        // Blank row means boundary of the job reached
        if (!prevClient && !prevJob) break;

        const matchesJob = (!prevClient || prevClient.toLowerCase() === curClient.toLowerCase()) &&
          (!prevJob || prevJob.toLowerCase() === curJob.toLowerCase());
        if (!matchesJob) break;

        trueParentIndex = pIdx;
        const pRevenue = String(prev[32] || "").trim();
        const pRech = tabName === "Confirmed" && hasNonZeroMoney_(prev[17]);
        const pBudget = parseFloat(String(prev[33] || "").replace(/[£$€,\s]/g, "")) || 0;
        const pStart = String(prev[37] || "").trim();
        const pType = String(prev[35] || "").trim();
        if (pRevenue || pRech || pBudget > 0 || pStart || pType) {
          break; // Reached the true parent row
        }
        pIdx--;
      }
    }

    const parentRow = rows[trueParentIndex] || [];
    const parentClient = String(parentRow[0] || curClient).trim();
    const parentJob = String(parentRow[1] || curJob).trim();

    const allRows = [{ rowNum: trueParentIndex + 1, row: parentRow, isParent: true }];
    for (let i = trueParentIndex + 1; i < rows.length; i++) {
      const r = rows[i] || [];
      const rc = String(r[0] || "").trim();
      const rj = String(r[1] || "").trim();
      const rRevenue = String(r[32] || "").trim();
      const rRech = tabName === "Confirmed" && hasNonZeroMoney_(r[17]);
      const rBudget = parseFloat(String(r[33] || "").replace(/[£$€,\s]/g, "")) || 0;
      const rStart = String(r[37] || "").trim();
      const rType = String(r[35] || "").trim();

      // If row is completely blank, stop
      if (!rc && !rj && !r[41] && !r[42] && !r[75] && !r[76]) break;

      const matchesClient = !rc || rc.toLowerCase() === parentClient.toLowerCase();
      const matchesJob = (rj && rj.toLowerCase() === parentJob.toLowerCase()) || (!rj && (r[41] || r[42] || r[75] || r[76]));

      if (matchesClient && matchesJob && !rRevenue && !rRech && !rBudget && !rStart && !rType) {
        allRows.push({ rowNum: i + 1, row: r, isParent: false });
      } else {
        break;
      }
    }

    const colVal = (row, idx) => row[idx] !== undefined ? row[idx] : "";
    const buildRowData = ({ rowNum, row, isParent }) => ({
      rowNum,
      tabName,
      isParent,
      client: colVal(row, 0),
      jobName: colVal(row, 1),
      projectCode: colVal(row, 2),
      unevenSplit: colVal(row, 30),
      rechargedExpenses: tabName === "Confirmed" ? colVal(row, 17) : null,
      revenue: colVal(row, 32),
      directCosts: colVal(row, 33),
      vat: colVal(row, 34),
      projectRetainer: colVal(row, 35),
      startDate: colVal(row, 37),
      endDate: colVal(row, 38),
      likelihood: tabName === "Pipeline" ? colVal(row, 39) : null,
      copiedToConf: tabName === "Pipeline" ? colVal(row, 107) : null,
      invoiceSlots: [
        {
          slotNum: 1, amount: colVal(row, 41), ref: colVal(row, 42), sentDate: colVal(row, 43), daysToPay: colVal(row, 44), status: canonicalizeInvoiceStatus(colVal(row, 45)),
          ofWhichRechgd: tabName === "Confirmed" ? colVal(row, 46) : null, costMonth: tabName === "Confirmed" ? colVal(row, 47) : null,
          highlighted: highlightSlot?.type === "invoice" && highlightSlot.slotNum === 1 && highlightSlot.rowNum === rowNum
        },
        {
          slotNum: 2, amount: colVal(row, 48), ref: colVal(row, 49), sentDate: colVal(row, 50), daysToPay: colVal(row, 51), status: canonicalizeInvoiceStatus(colVal(row, 52)),
          ofWhichRechgd: tabName === "Confirmed" ? colVal(row, 53) : null, costMonth: tabName === "Confirmed" ? colVal(row, 54) : null,
          highlighted: highlightSlot?.type === "invoice" && highlightSlot.slotNum === 2 && highlightSlot.rowNum === rowNum
        },
        {
          slotNum: 3, amount: colVal(row, 55), ref: colVal(row, 56), sentDate: colVal(row, 57), daysToPay: colVal(row, 58), status: canonicalizeInvoiceStatus(colVal(row, 59)),
          ofWhichRechgd: tabName === "Confirmed" ? colVal(row, 60) : null, costMonth: tabName === "Confirmed" ? colVal(row, 61) : null,
          highlighted: highlightSlot?.type === "invoice" && highlightSlot.slotNum === 3 && highlightSlot.rowNum === rowNum
        },
      ],
      expenseSlots: [
        {
          slotNum: 1, description: colVal(row, 75), amount: colVal(row, 76), vat: colVal(row, 77), date: colVal(row, 78), daysToPay: colVal(row, 79), status: canonicalizeExpenseStatus(colVal(row, 80)), transactionId: colVal(row, 81),
          highlighted: highlightSlot?.type === "expense" && highlightSlot.slotNum === 1 && highlightSlot.rowNum === rowNum
        },
        {
          slotNum: 2, description: colVal(row, 82), amount: colVal(row, 83), vat: colVal(row, 84), date: colVal(row, 85), daysToPay: colVal(row, 86), status: canonicalizeExpenseStatus(colVal(row, 87)), transactionId: colVal(row, 88),
          highlighted: highlightSlot?.type === "expense" && highlightSlot.slotNum === 2 && highlightSlot.rowNum === rowNum
        },
        {
          slotNum: 3, description: colVal(row, 89), amount: colVal(row, 90), vat: colVal(row, 91), date: colVal(row, 92), daysToPay: colVal(row, 93), status: canonicalizeExpenseStatus(colVal(row, 94)), transactionId: colVal(row, 95),
          highlighted: highlightSlot?.type === "expense" && highlightSlot.slotNum === 3 && highlightSlot.rowNum === rowNum
        },
      ],
    });

    let resultData = allRows.map(buildRowData);

    if (resultData.length > 8) {
      const parent = resultData[0];
      const targetIdx = resultData.findIndex(r =>
        r.invoiceSlots.some(s => s.highlighted) || r.expenseSlots.some(s => s.highlighted)
      );

      if (targetIdx > 0) {
        const start = Math.max(1, targetIdx - 2);
        const end = Math.min(resultData.length, targetIdx + 3);
        const subset = resultData.slice(start, end);
        const combined = [parent, ...subset];
        resultData = Array.from(new Map(combined.map(item => [item.rowNum, item])).values());
      } else {
        resultData = resultData.slice(0, 8);
      }
    }
    return resultData;
  } catch (e) {
    console.log(`  ⚠ fetchJobRowsForDisplay error: ${e.message}`);
    return null;
  }
}

/**
 * Builds a lookup index from InvFromApp!A1:S rows containing auto-detected
 * recharged amounts (col R) and line-item breakdowns (col S), converted to GBP
 * via CurrencyRate (col Q).
 */
export function buildInvFromAppMetaMap(invFromAppRows, invFormatRule = "", options = {}) {
  const exact = new Map();
  const derived = new Map();
  const fallbackDerived = new Map();
  if (!Array.isArray(invFromAppRows) || invFromAppRows.length < 2) {
    return { exact, derived };
  }

  const headers = (invFromAppRows[0] || []).map((h) => String(h || "").trim().toLowerCase());
  const findCol = (names, fallbackIdx) => {
    for (const n of names) {
      const idx = headers.indexOf(n);
      if (idx !== -1) return idx;
    }
    return fallbackIdx;
  };

  const typeIdx = findCol(["type", "invoicetype"], 4);
  const invIdx = findCol(["invoicenumber", "invoice number", "invoiceno"], 2);
  const rateIdx = findCol(["currencyrate", "currency rate"], 16);
  const rechIdx = findCol(["rechargedamount", "recharged amount"], 17);
  const bkIdx = findCol(["linebreakdown", "line breakdown"], 18);
  const cnMetaIdx = findCol(["creditnotemeta", "credit note meta"], 19);
  const rule = String(invFormatRule || "").trim().toLowerCase();

  for (let r = 1; r < invFromAppRows.length; r++) {
    const row = invFromAppRows[r];
    if (!Array.isArray(row) || row.length === 0) continue;
    const rawInvNo = String(row[invIdx] ?? "").replace(/^'/, "").trim();
    if (!rawInvNo) continue;

    const invType = String(row[typeIdx] ?? "").trim().toUpperCase();
    const isQbRow = invType === "INVOICE" || invType === "CREDITMEMO" || isQuickBooksAccountingTool(options?.accountingTool || "");
    const isCreditNoteType = invType === "ACCRECCREDIT" || invType === "CREDITMEMO";
    const rateRaw = parseFloat(String(row[rateIdx] ?? "").replace(/,/g, ""));
    const rate = (!isNaN(rateRaw) && rateRaw > 0) ? rateRaw : 1;
    const convToHome = (v) => Math.round(((isQbRow ? v * rate : v / rate)) * 100) / 100;
    const rawRech = parseFloat(String(row[rechIdx] ?? "").replace(/,/g, "")) || 0;
    const scaledRech = convToHome(rawRech);
    const rawBk = String(row[bkIdx] ?? "").replace(/^'/, "").trim();
    let lineItems = [];
    if (rawBk && rawBk.startsWith("[")) {
      try {
        const parsed = JSON.parse(rawBk);
        if (Array.isArray(parsed)) {
          lineItems = parsed.map((item) => {
            const rawLineId = String(item?.id || item?.lineId || item?.LineItemID || "").trim();
            return {
              ...(rawLineId ? { id: rawLineId, lineId: rawLineId } : {}),
              description: String(item?.d || "").trim(),
              amountGbp: convToHome(Number(item?.a) || 0),
              accountCode: String(item?.ac || "").trim(),
              accountName: String(item?.an || "").trim(),
              isRecharged: Boolean(item?.r),
              reason: String(item?.rr || "").trim(),
            };
          });
        }
      } catch (_) {
        lineItems = [];
      }
    }

    let creditNoteMeta = null;
    const rawCnMeta = String(row[cnMetaIdx] ?? "").replace(/^'/, "").trim();
    if (rawCnMeta && rawCnMeta.startsWith("{")) {
      try {
        const parsedMeta = JSON.parse(rawCnMeta);
        if (parsedMeta && typeof parsedMeta === "object") creditNoteMeta = parsedMeta;
      } catch (_) {
        creditNoteMeta = null;
      }
    }
    const isCreditNote = Boolean(isCreditNoteType || creditNoteMeta?.isCreditNote);
    const rechargedAmountGbp = reconcileInvoiceRechargedFromLines(scaledRech, lineItems, {
      isCreditNote,
      fxRate: rate,
      isQbRow,
    });

    if (Math.abs(rechargedAmountGbp) <= 0 && lineItems.length === 0 && !isCreditNote) continue;

    const entry = {
      rechargedAmountGbp,
      fxRate: rate,
      lineItems,
      invoiceType: invType || (isCreditNote ? "ACCRECCREDIT" : "ACCREC"),
      isCreditNote,
      allocatedInvoiceNumbers: Array.isArray(creditNoteMeta?.allocatedInvoiceNumbers) ? creditNoteMeta.allocatedInvoiceNumbers : [],
      allocatedInvoiceIds: Array.isArray(creditNoteMeta?.allocatedInvoiceIds) ? creditNoteMeta.allocatedInvoiceIds : [],
      hasCashRefund: Boolean(creditNoteMeta?.hasCashRefund),
      remainingCredit: Number(creditNoteMeta?.remainingCredit) || 0,
    };
    const lower = rawInvNo.toLowerCase();
    const strippedHash = lower.replace(/^#/, "");
    exact.set(lower, entry);
    if (strippedHash && !exact.has(strippedHash)) exact.set(strippedHash, entry);

    if (isCreditNote) {
      // Prefix credit note derived keys with cn- so they never collide with INV numbers
      const groups = strippedHash.match(/\d+/g);
      const digitsOnly = groups ? groups[groups.length - 1] : "";
      if (digitsOnly) {
        if (rule === "right3" || rule === "right4" || rule === "right5") {
          const n = parseInt(rule.replace("right", ""), 10);
          if (n > 0) {
            const cnTail = `cn-${digitsOnly.slice(-n)}`;
            if (!derived.has(cnTail)) derived.set(cnTail, entry);
          }
        }
      }
    } else {
      if (/^0+\d+$/.test(strippedHash)) {
        const noZeros = strippedHash.replace(/^0+(?=\d)/, "");
        if (!derived.has(noZeros)) derived.set(noZeros, entry);
      }
      if (rule === "strippre") {
        const sp = strippedHash.replace(/^[^-]+-/, "");
        if (sp && !derived.has(sp)) derived.set(sp, entry);
      } else if (rule === "right3" || rule === "right4" || rule === "right5") {
        const n = parseInt(rule.replace("right", ""), 10);
        if (n > 0 && strippedHash.length >= n) {
          const tail = strippedHash.slice(-n);
          if (!derived.has(tail)) derived.set(tail, entry);
        }
        const dispKey = String(
          formatInvoiceRefForDisplay(rawInvNo, invFormatRule, {
            invoiceType: invType,
            isCreditNote: false,
          }) || ""
        )
          .replace(/^['#]+/, "")
          .trim()
          .toLowerCase();
        if (dispKey && !fallbackDerived.has(dispKey)) {
          fallbackDerived.set(dispKey, entry);
        }
      }
    }
  }

  for (const [k, v] of fallbackDerived.entries()) {
    if (!derived.has(k)) derived.set(k, v);
  }

  return { exact, derived };
}

/**
 * Looks up enriched InvFromApp metadata for an invoice number.
 */
export function reconcileInvoiceRechargedFromLines(
  storedRecharged,
  lineItems,
  { isCreditNote = false, maxLinesCap = 500, fxRate = 1, isQbRow = false, preferHomeCurrency = true } = {}
) {
  const stored = Math.round((Number(storedRecharged) || 0) * 100) / 100;
  const base = isCreditNote ? stored : Math.max(0, stored);
  if (!Array.isArray(lineItems) || lineItems.length === 0 || lineItems.length >= maxLinesCap) {
    return base;
  }
  const fx = Number(fxRate);
  const hasFxScale = Number.isFinite(fx) && fx > 0 && Math.abs(fx - 1) > 1e-9;
  const rechargedAmts = [];
  let hasNegativeRecharged = false;
  for (const li of lineItems) {
    if (!li || typeof li !== "object") continue;
    const isRech = Boolean(li.isRecharged ?? (li.r === 1 || li.r === true || li.r === "1"));
    if (!isRech) continue;
    let amt;
    if (preferHomeCurrency) {
      const hasHomeAmt =
        (li.amountGbp !== undefined && li.amountGbp !== null && li.amountGbp !== "") ||
        (li.amountHome !== undefined && li.amountHome !== null && li.amountHome !== "");
      const rawAmt = Number(li.amountGbp ?? li.amountHome ?? li.amount ?? li.a ?? 0) || 0;
      amt = !hasHomeAmt && hasFxScale
        ? Math.round((isQbRow ? rawAmt * fx : rawAmt / fx) * 100) / 100
        : rawAmt;
    } else {
      amt = Number(li.amount ?? li.a ?? li.amountGbp ?? li.amountHome ?? 0) || 0;
    }
    rechargedAmts.push(amt);
    if (amt < -0.004) hasNegativeRecharged = true;
  }
  if (!isCreditNote && hasNegativeRecharged) {
    const netSum = Math.round(rechargedAmts.reduce((s, a) => s + a, 0) * 100) / 100;
    return Math.max(0, netSum);
  }
  return base;
}

export function lookupInvFromAppMeta(metaIndex, invoiceNo) {
  if (!metaIndex || !invoiceNo) return null;
  const raw = String(invoiceNo).trim().toLowerCase();
  if (!raw) return null;
  const clean = raw.replace(/^#/, "");
  if (metaIndex.exact instanceof Map) {
    if (metaIndex.exact.has(raw)) return metaIndex.exact.get(raw);
    if (metaIndex.exact.has(clean)) return metaIndex.exact.get(clean);
  }
  if (metaIndex.derived instanceof Map) {
    if (metaIndex.derived.has(clean)) return metaIndex.derived.get(clean);
    const noZeros = clean.replace(/^0+(?=\d)/, "");
    if (noZeros && metaIndex.derived.has(noZeros)) return metaIndex.derived.get(noZeros);
  }
  return null;
}

const INV_DETAIL_MONTHS = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"];
const INV_DETAIL_MONTHS_MAP = { jan: 0, feb: 1, mar: 2, apr: 3, may: 4, jun: 5, jul: 6, aug: 7, sep: 8, oct: 9, nov: 10, dec: 11 };

export function formatInvDetailDate_(rawVal) {
  if (rawVal === undefined || rawVal === null || rawVal === "") return "";
  if (typeof rawVal === "number" && rawVal > 20000 && rawVal < 90000) {
    const utc = new Date(Math.round((rawVal - 25569) * 86400 * 1000));
    return `${utc.getUTCDate()}-${INV_DETAIL_MONTHS[utc.getUTCMonth()]}-${String(utc.getUTCFullYear()).slice(-2)}`;
  }
  const s = String(rawVal).replace(/^'/, "").trim();
  if (!s) return "";
  if (/^\d{5}(?:\.\d+)?$/.test(s)) {
    const num = parseFloat(s);
    if (num > 20000 && num < 90000) {
      const utc = new Date(Math.round((num - 25569) * 86400 * 1000));
      return `${utc.getUTCDate()}-${INV_DETAIL_MONTHS[utc.getUTCMonth()]}-${String(utc.getUTCFullYear()).slice(-2)}`;
    }
  }
  const xeroMatch = s.match(/\/Date\((\d+)/);
  if (xeroMatch) {
    const d = new Date(parseInt(xeroMatch[1], 10));
    if (!isNaN(d.getTime())) {
      return `${d.getUTCDate()}-${INV_DETAIL_MONTHS[d.getUTCMonth()]}-${String(d.getUTCFullYear()).slice(-2)}`;
    }
  }
  const dmyMatch = s.match(/^(\d{1,2})[-\/]([A-Za-z]{3,})[-\/](\d{2,4})$/);
  if (dmyMatch) {
    const mNum = INV_DETAIL_MONTHS_MAP[dmyMatch[2].toLowerCase().slice(0, 3)];
    if (mNum !== undefined) {
      const yr = dmyMatch[3].length === 2 ? 2000 + parseInt(dmyMatch[3], 10) : parseInt(dmyMatch[3], 10);
      const d = new Date(yr, mNum, parseInt(dmyMatch[1], 10));
      return `${d.getDate()}-${INV_DETAIL_MONTHS[d.getMonth()]}-${String(d.getFullYear()).slice(-2)}`;
    }
  }
  const isoMatch = s.match(/^(\d{4})-(\d{1,2})-(\d{1,2})/);
  if (isoMatch) {
    const d = new Date(parseInt(isoMatch[1], 10), parseInt(isoMatch[2], 10) - 1, parseInt(isoMatch[3], 10));
    if (!isNaN(d.getTime())) {
      return `${d.getDate()}-${INV_DETAIL_MONTHS[d.getMonth()]}-${String(d.getFullYear()).slice(-2)}`;
    }
  }
  const parsed = new Date(s);
  if (!isNaN(parsed.getTime())) {
    return `${parsed.getDate()}-${INV_DETAIL_MONTHS[parsed.getMonth()]}-${String(parsed.getFullYear()).slice(-2)}`;
  }
  return s;
}

function parseInvDetailNum_(val, fallback = 0) {
  if (typeof val === "number") return Number.isFinite(val) ? val : fallback;
  const s = String(val ?? "").replace(/[£$€,\s]/g, "").trim();
  if (!s) return fallback;
  const n = parseFloat(s);
  return Number.isFinite(n) ? n : fallback;
}

/**
 * Finds the full accounting record and line-by-line breakdown for an invoice number
 * inside InvFromApp!A1:S rows using the optional InvAppList!F1 formatting rule.
 */
export function findInvoiceDetailInInvFromApp(invFromAppRows, invFormatRule = "", invoiceNo = "") {
  if (!Array.isArray(invFromAppRows) || invFromAppRows.length < 2 || !invoiceNo) {
    return null;
  }
  const rawQuery = String(invoiceNo).trim().toLowerCase();
  const cleanQuery = rawQuery.replace(/^#/, "");
  if (!cleanQuery) return null;
  const cleanQueryNoZeros = cleanQuery.replace(/^0+(?=\d)/, "");

  const headers = (invFromAppRows[0] || []).map((h) => String(h || "").trim().toLowerCase().replace(/\s+/g, ""));
  const findCol = (names, fallbackIdx) => {
    for (const n of names) {
      const idx = headers.indexOf(n);
      if (idx !== -1) return idx;
    }
    return fallbackIdx;
  };

  const cId = findCol(["invoiceid", "id"], 0);
  const cContact = findCol(["contactname", "client", "customer"], 1);
  const cInvNo = findCol(["invoicenumber", "invoiceno"], 2);
  const cRef = findCol(["reference", "ref"], 3);
  const cType = findCol(["type", "invoicetype"], 4);
  const cDate = findCol(["date", "issuedate"], 5);
  const cDue = findCol(["duedate"], 6);
  const cStatus = findCol(["status"], 7);
  const cAmtDue = findCol(["amountdue"], 8);
  const cAmtPaid = findCol(["amountpaid"], 9);
  const cTotal = findCol(["total", "gross"], 10);
  const cPaidDate = findCol(["fullypaidondate", "paiddate"], 11);
  const cSent = findCol(["senttocontact"], 12);
  const cSub = findCol(["subtotal", "net"], 13);
  const cTax = findCol(["totaltax", "taxtotal", "vat"], 14);
  const cCurr = findCol(["currencycode", "currency"], 15);
  const cRate = findCol(["currencyrate", "rate"], 16);
  const cRech = findCol(["rechargedamount"], 17);
  const cLines = findCol(["linebreakdown"], 18);
  const cCreditMeta = findCol(["creditnotemeta"], 19);

  const rule = String(invFormatRule || "").trim().toLowerCase();
  let exactMatchRow = null;
  let derivedMatchRow = null;
  let displayFallbackRow = null;

  for (let r = 1; r < invFromAppRows.length; r++) {
    const row = invFromAppRows[r];
    if (!Array.isArray(row) || row.length === 0) continue;
    const rawInvNo = String(row[cInvNo] ?? "").replace(/^'/, "").trim();
    if (!rawInvNo) continue;

    const lower = rawInvNo.toLowerCase();
    const strippedHash = lower.replace(/^#/, "");
    if (lower === rawQuery || strippedHash === cleanQuery) {
      exactMatchRow = row;
      break;
    }
    if (!derivedMatchRow) {
      const noZeros = strippedHash.replace(/^0+(?=\d)/, "");
      if (noZeros === cleanQueryNoZeros) {
        derivedMatchRow = row;
        continue;
      }
      if (rule === "strippre") {
        const sp = strippedHash.replace(/^[^-]+-/, "");
        const spNoZeros = sp.replace(/^0+(?=\d)/, "");
        if (sp === cleanQuery || spNoZeros === cleanQueryNoZeros) {
          derivedMatchRow = row;
          continue;
        }
      } else if (rule === "right3" || rule === "right4" || rule === "right5") {
        const n = parseInt(rule.replace("right", ""), 10);
        if (n > 0 && strippedHash.length >= n) {
          const tail = strippedHash.slice(-n);
          const tailNoZeros = tail.replace(/^0+(?=\d)/, "");
          if (tail === cleanQuery || tailNoZeros === cleanQueryNoZeros) {
            derivedMatchRow = row;
            continue;
          }
        }
        if (!displayFallbackRow) {
          const dispKey = String(
            formatInvoiceRefForDisplay(rawInvNo, invFormatRule, {
              invoiceType: row[cType] || "",
            }) || ""
          )
            .replace(/^['#]+/, "")
            .trim()
            .toLowerCase();
          if (dispKey && (dispKey === cleanQuery || dispKey.replace(/^0+(?=\d)/, "") === cleanQueryNoZeros)) {
            displayFallbackRow = row;
          }
        }
      }
    }
  }

  const row = exactMatchRow || derivedMatchRow || displayFallbackRow;
  if (!row) return null;

  const rawType = String(row[cType] ?? "").replace(/^'/, "").trim();
  const typeUpper = rawType.toUpperCase();
  const isQbRow = typeUpper === "INVOICE" || typeUpper === "CREDITMEMO";
  const rateRaw = parseInvDetailNum_(row[cRate], 1);
  const currencyRate = rateRaw > 0 ? rateRaw : 1;
  const currencyCode = String(row[cCurr] ?? "").replace(/^'/, "").trim().toUpperCase() || "GBP";
  const round2 = (n) => Math.round((Number(n) || 0) * 100) / 100;
  const toGbp = (n) => round2(isQbRow ? (Number(n) || 0) * currencyRate : (Number(n) || 0) / currencyRate);

  const subTotal = round2(parseInvDetailNum_(row[cSub], 0));
  const taxTotal = round2(parseInvDetailNum_(row[cTax], 0));
  const total = round2(parseInvDetailNum_(row[cTotal], 0));
  const amountPaid = round2(parseInvDetailNum_(row[cAmtPaid], 0));
  const amountDue = round2(parseInvDetailNum_(row[cAmtDue], 0));
  const rawCreditMetaStr = String(row[cCreditMeta] ?? "").replace(/^'/, "").trim();
  let creditNoteMeta = null;
  if (rawCreditMetaStr && rawCreditMetaStr.startsWith("{")) {
    try {
      const parsedMeta = JSON.parse(rawCreditMetaStr);
      if (parsedMeta && typeof parsedMeta === "object") creditNoteMeta = parsedMeta;
    } catch (_) {
      creditNoteMeta = null;
    }
  }
  const isCreditNote = Boolean(
    creditNoteMeta?.isCreditNote ||
    typeUpper === "ACCRECCREDIT" ||
    typeUpper === "CREDITMEMO" ||
    subTotal < -0.004
  );
  const rawRech = round2(parseInvDetailNum_(row[cRech], 0));
  const rawBk = String(row[cLines] ?? "").replace(/^'/, "").trim();
  let lineItems = [];
  if (rawBk && rawBk.startsWith("[")) {
    try {
      const parsed = JSON.parse(rawBk);
      if (Array.isArray(parsed)) {
        lineItems = parsed.map((item) => {
          const nativeAmt = round2(Number(item?.a) || 0);
          return {
            description: String(item?.d || "").trim(),
            amount: nativeAmt,
            amountGbp: toGbp(nativeAmt),
            accountCode: String(item?.ac || "").trim(),
            accountName: String(item?.an || "").trim(),
            isRecharged: Boolean(item?.r),
            reason: String(item?.rr || "").trim(),
          };
        });
      }
    } catch (_) {
      lineItems = [];
    }
  }
  const rechargedAmount = reconcileInvoiceRechargedFromLines(rawRech, lineItems, {
    isCreditNote,
    preferHomeCurrency: false,
  });

  return {
    invoiceId: String(row[cId] ?? "").replace(/^'/, "").trim(),
    invoiceNumber: String(row[cInvNo] ?? "").replace(/^'/, "").trim(),
    contactName: String(row[cContact] ?? "").replace(/^'/, "").trim(),
    reference: String(row[cRef] ?? "").replace(/^'/, "").trim(),
    type: String(row[cType] ?? "").replace(/^'/, "").trim() || "ACCREC",
    issueDate: formatInvDetailDate_(row[cDate]),
    dueDate: formatInvDetailDate_(row[cDue]),
    fullyPaidDate: formatInvDetailDate_(row[cPaidDate]),
    status: String(row[cStatus] ?? "").replace(/^'/, "").trim(),
    sentToContact: String(row[cSent] ?? "").replace(/^'/, "").trim(),
    currencyCode,
    currencyRate,
    subTotal,
    taxTotal,
    total,
    amountPaid,
    amountDue,
    subTotalGbp: toGbp(subTotal),
    taxTotalGbp: toGbp(taxTotal),
    totalGbp: toGbp(total),
    amountPaidGbp: toGbp(amountPaid),
    amountDueGbp: toGbp(amountDue),
    rechargedAmount,
    rechargedAmountGbp: toGbp(rechargedAmount),
    isCreditNote,
    allocatedInvoiceNumbers: Array.isArray(creditNoteMeta?.allocatedInvoiceNumbers) ? creditNoteMeta.allocatedInvoiceNumbers : [],
    allocatedInvoiceIds: Array.isArray(creditNoteMeta?.allocatedInvoiceIds) ? creditNoteMeta.allocatedInvoiceIds : [],
    hasCashRefund: Boolean(creditNoteMeta?.hasCashRefund),
    remainingCredit: Number(creditNoteMeta?.remainingCredit) || 0,
    lineItems,
    hasLineBreakdown: lineItems.length > 0,
    lineBreakdownTruncated: lineItems.length >= 25,
  };
}

/**
 * Resolves a human-entered or legacy display-formatted invoice reference
 * (e.g. "1034", "0054", or legacy "1034-1") back to its canonical
 * `accounting_invoices` record (`invoice_number`, e.g. "INV-01034") and UUID.
 *
 * Pass 1: exact case-insensitive match on `invoice_number` (ignoring leading `'` / `#`).
 * Pass 2: match against `formatInvoiceRefForDisplay(displayRule)`, `StripPre`,
 *         leading-zero-stripped variants, or base ref before legacy `-\d+` suffix.
 *         When multiple candidates match in Pass 2, disambiguate using client
 *         name (+20), net amount within £0.05 (+25), and issue date (+10).
 */
export function resolveCanonicalInvoiceMatch(
  rawInputRef,
  accountingInvoices = [],
  {
    displayRule = "",
    hintClient = "",
    hintAmount = null,
    hintSendDate = "",
    accountingTool = "",
  } = {}
) {
  const cleanRaw = String(rawInputRef ?? "").replace(/^['#]+/, "").trim();
  if (!cleanRaw || !Array.isArray(accountingInvoices) || accountingInvoices.length === 0) {
    return null;
  }
  const upper = cleanRaw.toUpperCase();
  if (upper.includes("PLACE-INV") || upper.includes("MANUAL-INV")) return null;

  const queryLower = cleanRaw.toLowerCase();
  const queryNoZeros = queryLower.replace(/^0+(?=\d)/, "");
  const suffixMatch = /^(.+)-([1-9]\d?)$/.exec(cleanRaw);
  const queryBase = suffixMatch ? suffixMatch[1].toLowerCase() : queryLower;
  const suffixOrdinal = suffixMatch ? parseInt(suffixMatch[2], 10) : null;
  const hasLegacySuffix = Boolean(suffixMatch && queryBase.length > 0);
  const queryBaseNoZeros = queryBase.replace(/^0+(?=\d)/, "");
  const hintClientNorm = String(hintClient || "").trim().toLowerCase().replace(/[^a-z0-9]/g, "");
  const hasHintAmt = hintAmount !== null && hintAmount !== undefined && hintAmount !== "" && Number.isFinite(Number(hintAmount));
  const hintAmtNum = hasHintAmt ? Number(hintAmount) : null;
  const isQb = /quickbooks/i.test(String(accountingTool || ""));

  const getNonZeroLines = (rec) => {
    let items = rec?.line_items;
    if (typeof items === "string" && items.trim()) {
      try {
        items = JSON.parse(items);
      } catch {
        items = [];
      }
    }
    if (!Array.isArray(items)) return [];
    return items
      .map((li) => {
        if (!li || typeof li !== "object") return null;
        const rawAmt = li.a ?? li.amount ?? li.lineAmount ?? li.LineAmount ?? 0;
        const amt = Number(rawAmt);
        if (!Number.isFinite(amt) || Math.abs(amt) <= 0.005) return null;
        return {
          lineId: String(li.id || li.lineId || li.LineItemID || li.line_id || "").trim(),
          amount: amt,
        };
      })
      .filter(Boolean);
  };

  const normalizeYmdQuick = (v) => {
    if (!v) return "";
    const s = String(v).trim();
    const iso = /^(\d{4})-(\d{2})-(\d{2})/.exec(s);
    if (iso) return `${iso[1]}-${iso[2]}-${iso[3]}`;
    const d = new Date(s);
    if (Number.isNaN(d.getTime())) return "";
    return `${d.getUTCFullYear()}-${String(d.getUTCMonth() + 1).padStart(2, "0")}-${String(d.getUTCDate()).padStart(2, "0")}`;
  };
  const hintYmd = normalizeYmdQuick(hintSendDate);

  const exactMatches = [];
  const fuzzyMatches = [];
  for (const r of accountingInvoices) {
    if (!r) continue;
    if (String(r.record_kind || "invoice").trim().toLowerCase() !== "invoice") continue;
    const rawInvNo = String(r.invoice_number ?? "").replace(/^'/, "").trim();
    if (!rawInvNo) continue;
    const invLower = rawInvNo.replace(/^#/, "").toLowerCase();
    if (invLower === queryLower) {
      exactMatches.push(r);
      continue;
    }

    const variants = new Set();
    const addVariant = (v) => {
      const s = String(v || "").replace(/^['#]+/, "").trim().toLowerCase();
      if (!s) return;
      variants.add(s);
      const nz = s.replace(/^0+(?=\d)/, "");
      if (nz) variants.add(nz);
    };
    addVariant(invLower);
    if (displayRule && String(displayRule).trim().toLowerCase() !== "full") {
      addVariant(formatInvoiceRefForDisplay(rawInvNo, displayRule, { invoiceType: r.invoice_type }));
    }
    addVariant(formatInvoiceRefForDisplay(rawInvNo, "StripPre", { invoiceType: r.invoice_type }));

    if (
      variants.has(queryLower) ||
      variants.has(queryNoZeros) ||
      (hasLegacySuffix && (variants.has(queryBase) || variants.has(queryBaseNoZeros)))
    ) {
      fuzzyMatches.push(r);
    }
  }

  const scoreCandidate = (r) => {
    let score = 0;
    const cNorm = String(r.contact_name || "").trim().toLowerCase().replace(/[^a-z0-9]/g, "");
    if (hintClientNorm && cNorm && (cNorm === hintClientNorm || cNorm.includes(hintClientNorm) || hintClientNorm.includes(cNorm))) {
      score += 20;
    }
    if (hintAmtNum !== null) {
      const rateRaw = Number(r.currency_rate);
      const rate = Number.isFinite(rateRaw) && rateRaw > 0 ? rateRaw : 1;
      const rawSub = Number(r.sub_total ?? r.total ?? 0);
      const baseSub = isQb ? rawSub * rate : rawSub / rate;
      let amtMatched = Math.abs(baseSub - hintAmtNum) <= 0.05 || Math.abs(rawSub - hintAmtNum) <= 0.05;
      if (!amtMatched && hasLegacySuffix && suffixOrdinal !== null) {
        const nzLines = getNonZeroLines(r);
        const ordLine = nzLines[suffixOrdinal - 1];
        if (ordLine) {
          const lineBase = isQb ? ordLine.amount * rate : ordLine.amount / rate;
          if (Math.abs(lineBase - hintAmtNum) <= 0.05 || Math.abs(ordLine.amount - hintAmtNum) <= 0.05) {
            amtMatched = true;
          }
        }
      }
      if (amtMatched) score += 25;
    }
    if (hintYmd) {
      const rYmd = normalizeYmdQuick(r.issue_date);
      if (rYmd && rYmd === hintYmd) score += 10;
    }
    return score;
  };

  const toResult = (rec, { viaLegacySuffix = false } = {}) => {
    let matchedLineIds = [];
    if (viaLegacySuffix && suffixOrdinal !== null) {
      const nzLines = getNonZeroLines(rec);
      if (suffixOrdinal >= 1 && suffixOrdinal <= nzLines.length && nzLines[suffixOrdinal - 1]?.lineId) {
        matchedLineIds = [nzLines[suffixOrdinal - 1].lineId];
      }
    }
    return {
      record: rec,
      canonicalRef: String(rec.invoice_number ?? "").replace(/^'/, "").trim(),
      accountingInvoiceId: rec.id || null,
      ...(viaLegacySuffix ? { matchedLineIds, legacySuffixOrdinal: suffixOrdinal } : {}),
    };
  };

  if (exactMatches.length === 1) return toResult(exactMatches[0], { viaLegacySuffix: false });
  if (exactMatches.length > 1) {
    const scored = exactMatches.map((r) => ({ r, score: scoreCandidate(r) })).sort((a, b) => b.score - a.score);
    return toResult(scored[0].r, { viaLegacySuffix: false });
  }

  if (fuzzyMatches.length === 1) return toResult(fuzzyMatches[0], { viaLegacySuffix: hasLegacySuffix });
  if (fuzzyMatches.length > 1) {
    const scored = fuzzyMatches.map((r) => ({ r, score: scoreCandidate(r) })).sort((a, b) => b.score - a.score);
    if (scored[0].score >= 20 && scored[0].score > scored[1].score) {
      return toResult(scored[0].r, { viaLegacySuffix: hasLegacySuffix });
    }
  }
  return null;
}

/**
 * Matches a candidate invoice row from a collection using exact, hash-stripped,
 * leading-zero, or InvAppList!F1 format rules (`strippre`, `right3`..`right5`).
 */
export function matchInvoiceRowByNumberAndRule(rows, invFormatRule = "", invoiceNo = "", getInvNo = (r) => r?.invoice_number) {
  if (!Array.isArray(rows) || rows.length === 0 || !invoiceNo) return null;
  const rawQuery = String(invoiceNo).trim().toLowerCase();
  const cleanQuery = rawQuery.replace(/^#/, "");
  if (!cleanQuery) return null;
  const cleanQueryNoZeros = cleanQuery.replace(/^0+(?=\d)/, "");
  const rule = String(invFormatRule || "").trim().toLowerCase();

  let derivedMatch = null;
  let displayFallback = null;
  for (const row of rows) {
    if (!row) continue;
    const rawInvNo = String(getInvNo(row) ?? "").replace(/^'/, "").trim();
    if (!rawInvNo) continue;

    const lower = rawInvNo.toLowerCase();
    const strippedHash = lower.replace(/^#/, "");
    if (lower === rawQuery || strippedHash === cleanQuery) {
      return row;
    }
    if (!derivedMatch) {
      const noZeros = strippedHash.replace(/^0+(?=\d)/, "");
      if (noZeros === cleanQueryNoZeros) {
        derivedMatch = row;
        continue;
      }
      if (rule === "strippre") {
        const sp = strippedHash.replace(/^[^-]+-/, "");
        const spNoZeros = sp.replace(/^0+(?=\d)/, "");
        if (sp === cleanQuery || spNoZeros === cleanQueryNoZeros) {
          derivedMatch = row;
          continue;
        }
      } else if (rule === "right3" || rule === "right4" || rule === "right5") {
        const n = parseInt(rule.replace("right", ""), 10);
        if (n > 0 && strippedHash.length >= n) {
          const tail = strippedHash.slice(-n);
          const tailNoZeros = tail.replace(/^0+(?=\d)/, "");
          if (tail === cleanQuery || tailNoZeros === cleanQueryNoZeros) {
            derivedMatch = row;
            continue;
          }
        }
        if (!displayFallback) {
          const dispKey = String(
            formatInvoiceRefForDisplay(rawInvNo, invFormatRule, {
              invoiceType: row?.invoice_type || row?.invoiceType || "",
              isCreditNote: Boolean(row?.isCreditNote),
            }) || ""
          )
            .replace(/^['#]+/, "")
            .trim()
            .toLowerCase();
          if (dispKey && (dispKey === cleanQuery || dispKey.replace(/^0+(?=\d)/, "") === cleanQueryNoZeros)) {
            displayFallback = row;
          }
        }
      }
    }
  }
  return derivedMatch || displayFallback;
}

/**
 * Converts an invoice amount from its document currency into the client's base currency.
 * QuickBooks stores foreign-currency invoices as native amounts with `currency_rate` as
 * home-per-foreign (`multiply`), whereas Xero stores foreign-per-home (`divide`).
 */
export function convertAccountingInvoiceAmountToBase(
  amount,
  { currencyCode = "GBP", baseCurrency = "GBP", currencyRate = 1, accountingTool = "", invoiceType = "" } = {}
) {
  const round2 = (n) => Math.round((Number(n) || 0) * 100) / 100;
  const val = Number(amount) || 0;
  const cCode = String(currencyCode ?? "GBP").replace(/^'/, "").trim().toUpperCase() || "GBP";
  const bCode = String(baseCurrency ?? "GBP").replace(/^'/, "").trim().toUpperCase() || "GBP";
  const rateRaw = parseInvDetailNum_(currencyRate, 1);
  const rate = rateRaw > 0 ? rateRaw : 1;
  if (rate === 1 || cCode === bCode) return round2(val);
  const upperType = String(invoiceType ?? "").replace(/^'/, "").trim().toUpperCase();
  const isQb =
    /quickbooks|\bqbo\b/i.test(String(accountingTool || "")) ||
    upperType === "INVOICE" ||
    upperType === "CREDITMEMO";
  return isQb ? round2(val * rate) : round2(val / rate);
}

/**
 * Normalizes a single `public.accounting_invoices` relational database row into the
 * full invoice detail payload shape used by the UI.
 */
export function normalizeAccountingInvoiceDbRow(row, { accountingTool = "", baseCurrency = "GBP" } = {}) {
  if (!row || typeof row !== "object") return null;
  const rateRaw = parseInvDetailNum_(row.currency_rate, 1);
  const currencyRate = rateRaw > 0 ? rateRaw : 1;
  const currencyCode = String(row.currency_code ?? "").replace(/^'/, "").trim().toUpperCase() || "GBP";
  const round2 = (n) => Math.round((Number(n) || 0) * 100) / 100;
  const rawType = String(row.invoice_type ?? "").replace(/^'/, "").trim();
  const upperType = rawType.toUpperCase();
  const toGbp = (n) =>
    convertAccountingInvoiceAmountToBase(n, {
      currencyCode,
      baseCurrency,
      currencyRate,
      accountingTool,
      invoiceType: rawType,
    });
  const isCreditNoteType = upperType === "ACCRECCREDIT" || upperType === "CREDITMEMO";
  const creditNoteMeta = extractCreditNoteMetaFromInvoiceRow(row);
  const isCreditNote = Boolean(isCreditNoteType || creditNoteMeta?.isCreditNote);

  const subTotal = round2(parseInvDetailNum_(row.sub_total, 0));
  const taxTotal = round2(parseInvDetailNum_(row.tax_total, 0));
  const total = round2(parseInvDetailNum_(row.total, 0));
  const amountPaid = round2(parseInvDetailNum_(row.amount_paid, 0));
  const amountDue = round2(parseInvDetailNum_(row.amount_due, 0));
  const rawRech = round2(parseInvDetailNum_(row.recharged_amount, 0));
  let rawLines = row.line_items;
  if (typeof rawLines === "string") {
    const trimmed = rawLines.replace(/^'/, "").trim();
    if (trimmed.startsWith("[")) {
      try {
        rawLines = JSON.parse(trimmed);
      } catch (_) {
        rawLines = [];
      }
    } else {
      rawLines = [];
    }
  }

  const lineItems = Array.isArray(rawLines)
    ? rawLines.map((item) => {
      const nativeAmt = round2(Number(item?.a ?? item?.amount ?? 0) || 0);
      return {
        description: String(item?.d ?? item?.description ?? "").trim(),
        amount: nativeAmt,
        amountGbp:
          item?.amountGbp !== undefined && item?.a === undefined
            ? round2(Number(item.amountGbp) || 0)
            : toGbp(nativeAmt),
        accountCode: String(item?.ac ?? item?.accountCode ?? "").trim(),
        accountName: String(item?.an ?? item?.accountName ?? "").trim(),
        isRecharged: Boolean(item?.r ?? item?.isRecharged),
        reason: String(item?.rr ?? item?.reason ?? "").trim(),
      };
    })
    : [];
  const rechargedAmount = reconcileInvoiceRechargedFromLines(rawRech, lineItems, {
    isCreditNote,
    preferHomeCurrency: false,
  });

  return {
    invoiceId: String(row.external_id ?? "").replace(/^'/, "").trim(),
    invoiceNumber: String(row.invoice_number ?? "").replace(/^'/, "").trim(),
    contactName: String(row.contact_name ?? "").replace(/^'/, "").trim(),
    reference: String(row.reference ?? row.description ?? "").replace(/^'/, "").trim(),
    type: String(row.invoice_type ?? "").replace(/^'/, "").trim() || "ACCREC",
    issueDate: formatInvDetailDate_(row.issue_date),
    dueDate: formatInvDetailDate_(row.due_date),
    fullyPaidDate: formatInvDetailDate_(row.fully_paid_date),
    status: String(row.status ?? "").replace(/^'/, "").trim(),
    sentToContact: String(row.sent_to_contact ?? "").replace(/^'/, "").trim(),
    currencyCode,
    currencyRate,
    subTotal,
    taxTotal,
    total,
    amountPaid,
    amountDue,
    subTotalGbp: toGbp(subTotal),
    taxTotalGbp: toGbp(taxTotal),
    totalGbp: toGbp(total),
    amountPaidGbp: toGbp(amountPaid),
    amountDueGbp: toGbp(amountDue),
    rechargedAmount,
    rechargedAmountGbp: toGbp(rechargedAmount),
    isCreditNote,
    allocatedInvoiceNumbers: Array.isArray(creditNoteMeta?.allocatedInvoiceNumbers) ? creditNoteMeta.allocatedInvoiceNumbers : [],
    allocatedInvoiceIds: Array.isArray(creditNoteMeta?.allocatedInvoiceIds) ? creditNoteMeta.allocatedInvoiceIds : [],
    hasCashRefund: Boolean(creditNoteMeta?.hasCashRefund),
    remainingCredit: Number(creditNoteMeta?.remainingCredit) || 0,
    lineItems,
    hasLineBreakdown: lineItems.length > 0,
    lineBreakdownTruncated: lineItems.length >= 25,
  };
}