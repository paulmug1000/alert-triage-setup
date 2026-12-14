/**
 * ============================================================================
 * COMMISSIONS PERSISTENCE, PROJECTION & REDACTION SERVICE
 * (`services/commissionsService.js`)
 * ============================================================================
 * Manages:
 *   1. Agreement & instalment CRUD (`pulse_job_commissions`,
 *      `pulse_job_commission_instalments`, `pulse_commission_payee_aliases`).
 *   2. Self-healing Pipeline -> Confirmed promotion (`autoPromoteCopiedPipelineCommissions_`
 *      & `relinkCommissionsForJobTransition`).
 *   3. Idempotent downstream projection into:
 *        - `pulse_employees` (`Salaries` forecast overrides + hover notes,
 *          skipping actual payroll months so payslips never double-count)
 *        - `pulse_outgoing_items` + `pulse_contractor_entries` (`Outgoings`
 *          & `OutgNotes` `PLACE-COMM-...` blocks + single-block cashflow guard)
 *   4. Pre-`0050` safe degradation (`checkCommissionsSchemaStatus`) and cache-safe
 *      `Senior (Restricted)` redaction (`redactCommissionsPayloadForUser`).
 *
 * Strictly server-only (`AGENTS.md` Rules 13, 14, 15).
 * Zero `sheetsClient` / `googleapis` imports.
 * ============================================================================
 */

import { getSupabaseAdmin, fetchAllPagedRows, isSupabaseConfigured } from "./supabaseClient.js";
import { checkCommissionsSchemaStatus, isMissingCommissionsSchemaError } from "./commissionsSchemaStatus.js";
import { loadTenantKeyInfo, upsertTenantKeyInfo, computeFyCalendar } from "./tenantKeyInfoService.js";
import { loadTenantConnectorConfig } from "./stage6SchemaStatus.js";
import { computePayrollTaxesForMonthlySalary, isEmployeeActiveInMonth } from "./calcEngine/salariesCalc.js";
import { loadClientYmLookups_, computeOutgoingFyTotals_ } from "./relationalWorkspaceInputsService.js";
import {
  applyNormalizedCellWrite_,
  parseDeliveryFraction_,
  tryAllocateTemplateSheetRow,
} from "./relationalWorkspaceCore.js";
import {
  convertColMapToYmMap,
  convertSalariesColMapToSemanticMap,
  convertSalariesSemanticMapToColMap,
  convertYmMapToColMap,
} from "./phase8BridgeLayoutService.js";
import { checkContractorCategoriesSchemaStatus } from "./contractorCategoriesSchemaStatus.js";
import {
  planOutgoingsContractorCategoryLayout_,
  applyContractorCategoryLayoutUpdates_,
} from "./contractorCategoriesService.js";
import { isContractorHeaderByLegacySignals } from "../utils/contractorCategoriesHelpers.js";
import { canViewSalariesAndDividends } from "./userPermissions.js";
import { resolveSupabaseSheetContext } from "./masterEngineCore.js";
import { clearPortalFeatureFlagsMemoryCache } from "./portalDataService.js";
import { isPlaceholderExpense, sanitizeFormulaInput, sanitizeSpreadsheetTerms } from "../utils/helpers.js";
import { formatGasDate } from "./utils/sheetValueUtils.js";
import { parseDateToExcelSerial } from "./calcEngine/jobVectors.js";
import {
  VALID_CALC_BASES,
  VALID_PAYEE_TYPES,
  VALID_PAYMENT_TRIGGERS,
  VALID_RETAINER_DURATION_MODES,
  VALID_SPREAD_ANCHORS,
  VALID_TIMING_OVERRIDE_MODES,
  addMonthsToYm,
  computeCommissionAgreementTotal,
  computeJobFeeAndMarginForCommission,
  generateCommissionInstalments,
  getMonthEndYmd,
  getTodayLondonYmd,
  isCopiedToConfirmedFlag,
  isPrototypeSafeKey,
  isRetainerJobRow,
  normalizeClientCommissionsConfig,
  normalizeLikelihoodPct,
  normalizePayeeAliasKey,
  normalizePercentRate,
  parseCrmCommissionRateOrAmount,
  parseCrmCommissionTerms,
  round2,
  sanitizeCommissionNoteSegment,
  toIsoYmdFromAny,
  toNum,
} from "./commissionsScheduleEngine.js";

if (typeof window !== "undefined") {
  throw new Error("SECURITY VIOLATION: services/commissionsService.js must never run in browser code.");
}

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const ISO_YM_RE = /^\d{4}-\d{2}$/;
const SALARIES_SUBCOL_KEYS = ["salary", "ee_nic", "er_nic", "student_loan", "ee_pension", "er_pension", "paye"];
const COMMISSION_NOTE_MARKER = "[Auto Commission]";

function normText(v) {
  return String(v ?? "").trim().toLowerCase();
}

function parseOutgoingsFyInfo(colIdx) {
  if (colIdx >= 6 && colIdx <= 17) return { fyIndex: 1, monthIndex: colIdx - 6 };
  if (colIdx >= 21 && colIdx <= 32) return { fyIndex: 2, monthIndex: colIdx - 21 };
  if (colIdx >= 36 && colIdx <= 47) return { fyIndex: 3, monthIndex: colIdx - 36 };
  return { fyIndex: 1, monthIndex: 0 };
}

function formatShortDdMmmYy(ymdOrDate, fallback = "") {
  const iso = toIsoYmdFromAny(ymdOrDate);
  if (!iso) return fallback;
  const [y, m, d] = iso.split("-").map(Number);
  const dt = new Date(Date.UTC(y, m - 1, d));
  if (Number.isNaN(dt.getTime())) return fallback;
  return formatGasDate(dt, "UTC", "dd-MMM-yy");
}

function buildPlaceCommAppId(instalmentId) {
  const clean = String(instalmentId || "")
    .replace(/[^a-zA-Z0-9]/g, "")
    .slice(0, 12)
    .toUpperCase();
  return `PLACE-COMM-${clean || "ITEM"}`;
}

function buildPlaceCommBaseAppId(outgoingItemId, ym) {
  const idPart = String(outgoingItemId || "")
    .replace(/[^a-zA-Z0-9]/g, "")
    .slice(0, 8)
    .toUpperCase();
  const ymPart = String(ym || "").replace(/[^0-9]/g, "");
  return `PLACE-EXP-COMMBASE-${idPart}-${ymPart}`;
}

function buildCommissionOutgNotesBlock({
  appId,
  amount,
  recDate,
  payDate,
  description,
  status = "",
}) {
  const safeId = sanitizeCommissionNoteSegment(appId);
  const safeAmt = round2(amount).toFixed(2);
  const safeStatus = sanitizeCommissionNoteSegment(status);
  const safeRec = sanitizeCommissionNoteSegment(recDate);
  const safePay = sanitizeCommissionNoteSegment(payDate);
  const safeDesc = sanitizeCommissionNoteSegment(description);
  return `{App ID: ${safeId}}{Amt: ${safeAmt}}{Status: ${safeStatus}}{Rec date: ${safeRec}}{Pay date: ${safePay}}{Description: ${safeDesc}}`;
}

function stripAutoCommissionSalaryNote(existingNote) {
  const raw = String(existingNote || "");
  if (!raw) return "";
  const lines = raw
    .split(/\r?\n/)
    .filter((ln) => !ln.includes(COMMISSION_NOTE_MARKER));
  return lines.join("\n").trim();
}

function appendAutoCommissionSalaryNote(existingNote, commSummaryLine) {
  const cleaned = stripAutoCommissionSalaryNote(existingNote);
  if (!commSummaryLine) return cleaned;
  const tagLine = `${COMMISSION_NOTE_MARKER} ${commSummaryLine}`;
  return cleaned ? `${cleaned}\n${tagLine}` : tagLine;
}

function resolveEmployeeMonthlyBaseSalaryForecast(emp, mInfo) {
  if (!emp || !mInfo || !isEmployeeActiveInMonth(emp, mInfo)) return 0;
  const fteSalary = toNum(emp.fte_salary ?? emp.raw_scalars?.["2"], 0);
  const rawFte = emp.fte ?? emp.raw_scalars?.["3"];
  const fte =
    typeof rawFte === "string" && rawFte.trim().endsWith("%")
      ? toNum(rawFte, 100) / 100
      : toNum(rawFte, 1);
  if (fteSalary <= 0 || fte <= 0) return 0;
  const baseMonthly = (fteSalary * fte) / 12;
  const startSerial = parseDateToExcelSerial(emp.start_date ?? emp.raw_scalars?.["4"]);
  const endSerial = parseDateToExcelSerial(emp.end_date ?? emp.raw_scalars?.["5"]);
  const mStart = mInfo.startSerial;
  const mEnd = mInfo.endSerial;
  const daysInM = mInfo.daysInMonth || (mEnd - mStart + 1);

  if (startSerial === null || startSerial > mEnd) return 0;
  if (startSerial <= mStart && (endSerial === null || endSerial >= mEnd)) return round2(baseMonthly);
  if (startSerial < mStart && endSerial !== null && endSerial < mEnd) {
    return round2(baseMonthly * ((endSerial - mStart + 1) / daysInM));
  }
  if (startSerial > mStart && (endSerial === null || endSerial > mEnd)) {
    return round2(baseMonthly * ((mEnd - startSerial + 1) / daysInM));
  }
  if (endSerial !== null && endSerial >= startSerial) {
    return round2(baseMonthly * ((endSerial - startSerial + 1) / daysInM));
  }
  return round2(baseMonthly);
}

function isEmployeeForecastOverrideMap(rawScalars) {
  const out = {};
  const src = rawScalars && typeof rawScalars === "object" ? rawScalars._forecastOverrideMonths : null;
  if (!src || typeof src !== "object" || Array.isArray(src)) return out;
  for (const [k, v] of Object.entries(src)) {
    if (isPrototypeSafeKey(k) && ISO_YM_RE.test(k) && v && typeof v === "object" && !Array.isArray(v)) {
      out[k] = { ...v };
    }
  }
  return out;
}

function readCommissionForecastByYmMap(rawScalars) {
  const out = {};
  const src = rawScalars && typeof rawScalars === "object" ? rawScalars._commissionForecastByYm : null;
  if (!src || typeof src !== "object" || Array.isArray(src)) return out;
  for (const [k, v] of Object.entries(src)) {
    if (isPrototypeSafeKey(k) && ISO_YM_RE.test(k) && v && typeof v === "object" && !Array.isArray(v)) {
      out[k] = { ...v };
    }
  }
  return out;
}

function readCommissionProjectedByYmMap(rawScalars) {
  const out = {};
  const src = rawScalars && typeof rawScalars === "object" ? rawScalars._commissionProjectedByYm : null;
  if (!src || typeof src !== "object" || Array.isArray(src)) return out;
  for (const [k, v] of Object.entries(src)) {
    if (isPrototypeSafeKey(k) && ISO_YM_RE.test(k)) {
      const n = Number(v);
      if (Number.isFinite(n)) out[k] = round2(n);
    }
  }
  return out;
}

function sanitizeJsonStringField(val) {
  return String(sanitizeFormulaInput(String(val ?? "")) || "").trim();
}

// ============================================================================
// SELF-HEALING PIPELINE -> CONFIRMED PROMOTION & RELINKING
// ============================================================================

/**
 * Updates `pulse_job_commissions` and `pulse_job_commission_instalments`
 * when a Pipeline job is promoted (or unconfirmed) into a Confirmed job or
 * Retainer series. Non-blocking when schema `0050` is not yet applied.
 */
export async function relinkCommissionsForJobTransition({
  supabase = null,
  clientId,
  fromJobId,
  toJobId = null,
  toRetainerSeriesId = null,
  toTabType = "confirmed",
} = {}) {
  if (!clientId || !fromJobId || !UUID_RE.test(String(clientId)) || !UUID_RE.test(String(fromJobId))) {
    return { handled: false, updated: 0 };
  }
  const sb = supabase || (isSupabaseConfigured() ? getSupabaseAdmin() : null);
  if (!sb) return { handled: false, updated: 0 };

  const status = await checkCommissionsSchemaStatus(sb);
  if (!status.schemaReady) return { handled: false, updated: 0 };

  const { data: matchingAgreements, error: findErr } = await sb
    .from("pulse_job_commissions")
    .select("id, job_id, retainer_series_id, tab_type")
    .eq("client_id", clientId)
    .eq("job_id", fromJobId);
  if (findErr) {
    if (isMissingCommissionsSchemaError(findErr)) return { handled: false, updated: 0 };
    throw new Error(`Failed loading commissions for job relink: ${findErr.message}`);
  }
  if (!matchingAgreements || matchingAgreements.length === 0) {
    return { handled: true, updated: 0 };
  }

  const nextTab = String(toTabType || "confirmed").toLowerCase() === "pipeline" ? "pipeline" : "confirmed";
  const agreementIds = matchingAgreements.map((a) => a.id);

  const patch = {
    tab_type: nextTab,
    ...(toJobId && UUID_RE.test(String(toJobId)) ? { job_id: toJobId } : {}),
    ...(toRetainerSeriesId && UUID_RE.test(String(toRetainerSeriesId))
      ? { retainer_series_id: toRetainerSeriesId }
      : {}),
  };

  const { error: updErr } = await sb
    .from("pulse_job_commissions")
    .update(patch)
    .eq("client_id", clientId)
    .in("id", agreementIds);
  if (updErr) throw new Error(`Failed relinking commission agreements: ${updErr.message}`);

  if (toJobId && UUID_RE.test(String(toJobId)) && toJobId !== fromJobId) {
    const { error: instErr } = await sb
      .from("pulse_job_commission_instalments")
      .update({ job_id: toJobId })
      .eq("client_id", clientId)
      .in("commission_id", agreementIds);
    if (instErr) throw new Error(`Failed relinking commission instalments: ${instErr.message}`);
  }

  return { handled: true, updated: agreementIds.length };
}

async function autoPromoteCopiedPipelineCommissions_({
  supabase,
  clientId,
  agreements,
  jobs,
  retainerSeries,
}) {
  const jobsById = new Map((jobs || []).map((j) => [j.id, j]));
  const confirmedJobs = (jobs || []).filter((j) => normText(j.tab_type) === "confirmed");
  const confirmedSeries = (retainerSeries || []).filter((s) => normText(s.tab_type) === "confirmed");

  let promotedAny = false;
  for (const agr of agreements || []) {
    if (normText(agr.tab_type) !== "pipeline") continue;
    const srcJob = agr.job_id ? jobsById.get(agr.job_id) : null;
    if (!srcJob || !isCopiedToConfirmedFlag(srcJob.copied_to_confirmed)) continue;

    const codeNorm = normText(srcJob.project_code);
    const custNorm = normText(srcJob.customer_name);
    const nameNorm = normText(srcJob.job_name);

    let matchedJob = null;
    let matchedSeries = null;

    if (codeNorm) {
      matchedSeries = confirmedSeries.find((s) => normText(s.project_code) === codeNorm) || null;
      matchedJob = confirmedJobs.find((j) => normText(j.project_code) === codeNorm) || null;
    }
    if (!matchedSeries && custNorm && nameNorm) {
      matchedSeries =
        confirmedSeries.find((s) => normText(s.customer_name) === custNorm && normText(s.series_name) === nameNorm) ||
        null;
    }
    if (!matchedJob && custNorm && nameNorm) {
      matchedJob =
        confirmedJobs.find((j) => normText(j.customer_name) === custNorm && normText(j.job_name) === nameNorm) || null;
    }

    if (!matchedJob && !matchedSeries) continue;

    const nextPatch = {
      tab_type: "confirmed",
      job_id: matchedJob ? matchedJob.id : agr.job_id,
      retainer_series_id: matchedSeries ? matchedSeries.id : matchedJob?.retainer_series_id || agr.retainer_series_id,
    };

    const { error: updErr } = await supabase
      .from("pulse_job_commissions")
      .update(nextPatch)
      .eq("client_id", clientId)
      .eq("id", agr.id);
    if (!updErr) {
      agr.tab_type = "confirmed";
      agr.job_id = nextPatch.job_id;
      agr.retainer_series_id = nextPatch.retainer_series_id;
      promotedAny = true;
    }
  }
  return promotedAny;
}

// ============================================================================
// DOWNSTREAM PROJECTION: SALARIES & OUTGOINGS CONTRACTORS
// ============================================================================

async function projectEmployeeCommissionsToSalaries_({
  supabase,
  clientId,
  employees,
  instalments,
  agreementsById,
  jobsById,
  tenantKeyInfo,
  ymLookups,
}) {
  const fyCalendar = tenantKeyInfo?.fy_start_date
    ? computeFyCalendar(tenantKeyInfo.fy_start_date, { fyCount: Math.max(3, Number(tenantKeyInfo?.fy_count) || 3) })
    : null;
  const salLookup = ymLookups?.Salaries || { colToKey: new Map(), keyToCol: new Map(), baseYmToCol: new Map() };

  // Group active employee commission instalments by (employee_id, scheduled_ym)
  const targetByEmpYm = new Map();
  for (const inst of instalments || []) {
    if (!inst || inst.status === "cancelled") continue;
    const amt = round2(toNum(inst.effective_amount, 0));
    if (amt <= 0) continue;
    const agr = agreementsById.get(inst.commission_id);
    if (!agr || agr.payee_type !== "employee" || !agr.employee_id) continue;
    const ym =
      inst.status === "paid" && ISO_YM_RE.test(String(inst.paid_month_ym || "").trim())
        ? String(inst.paid_month_ym).trim()
        : String(inst.scheduled_ym || "").trim();
    if (!ISO_YM_RE.test(ym)) continue;

    const empKey = String(agr.employee_id);
    if (!targetByEmpYm.has(empKey)) targetByEmpYm.set(empKey, new Map());
    const ymMap = targetByEmpYm.get(empKey);
    if (!ymMap.has(ym)) ymMap.set(ym, { total: 0, items: [] });
    const bucket = ymMap.get(ym);
    bucket.total = round2(bucket.total + amt);

    const job = inst.job_id ? jobsById.get(inst.job_id) : null;
    const jobTag = job ? [job.customer_name, job.job_name].filter(Boolean).join(" - ") : "Commission";
    const pipeTag = inst.status === "pipeline" ? ` (Pipeline ${Math.round(toNum(inst.likelihood_pct, 1) * 100)}%)` : "";
    bucket.items.push(`£${amt.toFixed(2)} ${jobTag}${pipeTag}`);
  }

  let employeesChanged = false;
  const nowIso = new Date().toISOString();

  for (const emp of employees || []) {
    if (!emp?.id) continue;
    const empTargetMap = targetByEmpYm.get(String(emp.id)) || new Map();
    const rawScalars = emp.raw_scalars && typeof emp.raw_scalars === "object" ? { ...emp.raw_scalars } : {};
    const prevCommMap = readCommissionForecastByYmMap(rawScalars);

    const touchedYms = new Set([...empTargetMap.keys(), ...Object.keys(prevCommMap)]);
    if (touchedYms.size === 0) continue;

    const forecastMap = isEmployeeForecastOverrideMap(rawScalars);
    const monthlyYmOverrides =
      emp.monthly_ym_overrides && typeof emp.monthly_ym_overrides === "object"
        ? { ...emp.monthly_ym_overrides }
        : {};
    const colOverrides =
      emp.monthly_overrides && typeof emp.monthly_overrides === "object" ? { ...emp.monthly_overrides } : {};
    const fieldNotes = emp.field_notes && typeof emp.field_notes === "object" ? { ...emp.field_notes } : {};
    const cellNotes = emp.cell_notes && typeof emp.cell_notes === "object" ? { ...emp.cell_notes } : {};
    const hasStudentLoan = String(emp.student_loan_plan ?? "").trim().toLowerCase() === "yes";
    const hasPension = String(emp.pension_pct ?? "").trim().toLowerCase() !== "no";

    let rowChanged = false;

    for (const ym of [...touchedYms].sort()) {
      const targetBucket = empTargetMap.get(ym) || null;
      const commAmt = targetBucket ? round2(targetBucket.total) : 0;
      const prevRec = prevCommMap[ym] || null;

      // Determine whether actual payroll overrides already occupy this month
      const hasAnyYmOverride = SALARIES_SUBCOL_KEYS.some((sub) => {
        const v = monthlyYmOverrides[`${ym}:${sub}`];
        return v !== undefined && v !== null && String(v).trim() !== "";
      });
      const startColIdx = salLookup?.baseYmToCol?.get(ym);
      const hasAnyColOverride =
        Number.isInteger(startColIdx) &&
        SALARIES_SUBCOL_KEYS.some((_, k) => {
          const v = colOverrides[String(startColIdx + k)];
          return v !== undefined && v !== null && String(v).trim() !== "";
        });

      const isForecastEntry = Boolean(forecastMap[ym]);
      if ((hasAnyYmOverride || hasAnyColOverride) && !isForecastEntry) {
        // Actual payroll imported — do NOT overwrite real payslip numbers; strip stale commission metadata/note
        let clearedActualMeta = false;
        if (prevRec) {
          delete prevCommMap[ym];
          clearedActualMeta = true;
        }
        const curFieldNote = String(fieldNotes[`ym:${ym}:salary`] || "");
        const strippedFieldNote = stripAutoCommissionSalaryNote(curFieldNote);
        if (strippedFieldNote !== curFieldNote) {
          if (strippedFieldNote) fieldNotes[`ym:${ym}:salary`] = strippedFieldNote;
          else delete fieldNotes[`ym:${ym}:salary`];
          if (Number.isInteger(startColIdx) && startColIdx >= 11) {
            if (strippedFieldNote) cellNotes[String(startColIdx)] = strippedFieldNote;
            else delete cellNotes[String(startColIdx)];
          }
          clearedActualMeta = true;
        }
        if (clearedActualMeta) rowChanged = true;
        continue;
      }

      const mInfo = fyCalendar?.monthByYm?.get(ym) || null;
      const ukTaxYearCode = mInfo?.ukTaxYearCode || "";

      // Resolve the user's pre-commission manual forecast override if one existed
      let manualBase = null;
      if (forecastMap[ym]) {
        if (forecastMap[ym].manualBaseSalary !== undefined && forecastMap[ym].manualBaseSalary !== null) {
          manualBase = toNum(forecastMap[ym].manualBaseSalary, null);
        } else if (!forecastMap[ym].managedByCommissions && forecastMap[ym].salary !== undefined) {
          manualBase = toNum(forecastMap[ym].salary, null);
        }
      }

      if (commAmt > 0) {
        const autoBase = mInfo ? resolveEmployeeMonthlyBaseSalaryForecast(emp, mInfo) : 0;
        const baseSalary = manualBase !== null ? manualBase : autoBase;
        const combinedSalary = round2(baseSalary + commAmt);

        const prevProjectedTotal = prevRec ? round2(toNum(prevRec.baseSalary, 0) + toNum(prevRec.commissionAmount, 0)) : null;
        const currentStoredSal = toNum(monthlyYmOverrides[`${ym}:salary`], NaN);
        const noteLine = `Base £${baseSalary.toFixed(2)} + Commission £${commAmt.toFixed(2)} (${targetBucket.items.join("; ")})`;
        const nextNote = appendAutoCommissionSalaryNote(fieldNotes[`ym:${ym}:salary`], noteLine);

        if (
          prevRec &&
          round2(prevRec.commissionAmount) === commAmt &&
          round2(prevRec.baseSalary) === round2(baseSalary) &&
          Number.isFinite(currentStoredSal) &&
          round2(currentStoredSal) === combinedSalary &&
          String(fieldNotes[`ym:${ym}:salary`] || "") === nextNote
        ) {
          continue;
        }

        const taxRes = computePayrollTaxesForMonthlySalary(
          combinedSalary,
          { hasStudentLoan, hasPension },
          tenantKeyInfo?.payroll_tax_tables || {},
          ukTaxYearCode
        );
        const vals7 = SALARIES_SUBCOL_KEYS.map((k) => round2(taxRes[k] || 0));

        for (let k = 0; k < SALARIES_SUBCOL_KEYS.length; k++) {
          const subKey = SALARIES_SUBCOL_KEYS[k];
          monthlyYmOverrides[`${ym}:${subKey}`] = vals7[k];
          if (Number.isInteger(startColIdx) && startColIdx >= 11) {
            colOverrides[String(startColIdx + k)] = vals7[k];
          }
        }

        fieldNotes[`ym:${ym}:salary`] = nextNote;
        if (Number.isInteger(startColIdx) && startColIdx >= 11) {
          cellNotes[String(startColIdx)] = nextNote;
        }

        forecastMap[ym] = {
          salary: combinedSalary,
          ...(manualBase !== null ? { manualBaseSalary: manualBase } : {}),
          commissionAmount: commAmt,
          managedByCommissions: true,
          updatedAt: nowIso,
        };
        prevCommMap[ym] = {
          commissionAmount: commAmt,
          baseSalary: round2(baseSalary),
          prevProjectedTotal,
          summary: noteLine.slice(0, 240),
        };
        rowChanged = true;
      } else if (prevRec || forecastMap[ym]?.managedByCommissions) {
        // Commission removed or moved away from `ym`: restore manual base or clear forecast override
        if (manualBase !== null) {
          const taxRes = computePayrollTaxesForMonthlySalary(
            manualBase,
            { hasStudentLoan, hasPension },
            tenantKeyInfo?.payroll_tax_tables || {},
            ukTaxYearCode
          );
          const vals7 = SALARIES_SUBCOL_KEYS.map((k) => round2(taxRes[k] || 0));
          for (let k = 0; k < SALARIES_SUBCOL_KEYS.length; k++) {
            monthlyYmOverrides[`${ym}:${SALARIES_SUBCOL_KEYS[k]}`] = vals7[k];
            if (Number.isInteger(startColIdx) && startColIdx >= 11) {
              colOverrides[String(startColIdx + k)] = vals7[k];
            }
          }
          forecastMap[ym] = {
            salary: manualBase,
            updatedAt: nowIso,
          };
        } else {
          for (let k = 0; k < SALARIES_SUBCOL_KEYS.length; k++) {
            delete monthlyYmOverrides[`${ym}:${SALARIES_SUBCOL_KEYS[k]}`];
            if (Number.isInteger(startColIdx) && startColIdx >= 11) {
              delete colOverrides[String(startColIdx + k)];
            }
          }
          delete forecastMap[ym];
        }

        const restoredNote = stripAutoCommissionSalaryNote(fieldNotes[`ym:${ym}:salary`]);
        if (restoredNote) {
          fieldNotes[`ym:${ym}:salary`] = restoredNote;
          if (Number.isInteger(startColIdx) && startColIdx >= 11) cellNotes[String(startColIdx)] = restoredNote;
        } else {
          delete fieldNotes[`ym:${ym}:salary`];
          if (Number.isInteger(startColIdx) && startColIdx >= 11) delete cellNotes[String(startColIdx)];
        }

        delete prevCommMap[ym];
        rowChanged = true;
      }
    }

    if (!rowChanged) continue;

    if (Object.keys(forecastMap).length > 0) rawScalars._forecastOverrideMonths = forecastMap;
    else delete rawScalars._forecastOverrideMonths;

    if (Object.keys(prevCommMap).length > 0) rawScalars._commissionForecastByYm = prevCommMap;
    else delete rawScalars._commissionForecastByYm;

    const mergedSemFromCols = convertSalariesColMapToSemanticMap(colOverrides, salLookup);
    const nextMonthlyYmOverrides = { ...mergedSemFromCols, ...monthlyYmOverrides };
    // Ensure cleared keys in `monthlyYmOverrides` are not resurrected from stale `colOverrides`
    for (const ym of touchedYms) {
      if (!empTargetMap.has(ym) && prevCommMap[ym] === undefined && !forecastMap[ym]) {
        for (const sub of SALARIES_SUBCOL_KEYS) {
          if (!Object.prototype.hasOwnProperty.call(monthlyYmOverrides, `${ym}:${sub}`)) {
            delete nextMonthlyYmOverrides[`${ym}:${sub}`];
          }
        }
      }
    }
    const nextMonthlyOverrides = {
      ...colOverrides,
      ...convertSalariesSemanticMapToColMap(nextMonthlyYmOverrides, salLookup),
    };

    const { error: empUpdErr } = await supabase
      .from("pulse_employees")
      .update({
        monthly_ym_overrides: nextMonthlyYmOverrides,
        monthly_overrides: nextMonthlyOverrides,
        raw_scalars: rawScalars,
        field_notes: fieldNotes,
        cell_notes: cellNotes,
      })
      .eq("client_id", clientId)
      .eq("id", emp.id);

    if (empUpdErr) {
      throw new Error(`Failed projecting commission to employee ${emp.id}: ${empUpdErr.message}`);
    }
    employeesChanged = true;
  }

  return { employeesChanged };
}

async function projectContractorCommissionsToOutgoings_({
  supabase,
  clientId,
  clientName,
  outgoingItems,
  contractorEntries,
  instalments,
  agreementsById,
  jobsById,
  ymLookups,
}) {
  const outLookup = ymLookups?.Outgoings || { ymToCol: new Map(), colToYm: new Map() };
  const ymToCol = outLookup?.ymToCol instanceof Map ? outLookup.ymToCol : new Map();

  // Group active contractor commission instalments (skip those already matched to a real Xero/QBO bill)
  const targetByItemYm = new Map();
  for (const inst of instalments || []) {
    if (!inst || inst.status === "cancelled") continue;
    if (inst.accounting_direct_cost_id) continue;
    const amt = round2(toNum(inst.effective_amount, 0));
    if (amt <= 0) continue;
    const agr = agreementsById.get(inst.commission_id);
    if (!agr || agr.payee_type !== "contractor" || !agr.outgoing_item_id) continue;
    const ym = String(inst.scheduled_ym || "").trim();
    if (!ISO_YM_RE.test(ym)) continue;

    const itemKey = String(agr.outgoing_item_id);
    if (!targetByItemYm.has(itemKey)) targetByItemYm.set(itemKey, new Map());
    const ymMap = targetByItemYm.get(itemKey);
    if (!ymMap.has(ym)) ymMap.set(ym, []);
    ymMap.get(ym).push(inst);
  }

  // Group existing contractor entries by (outgoing_item_id, ym)
  const entriesByItemYm = new Map();
  for (const e of contractorEntries || []) {
    if (!e?.outgoing_item_id) continue;
    let ym = String(e.period_ym || "").trim();
    if (!ISO_YM_RE.test(ym) && Number.isInteger(Number(e.sheet_col_idx)) && outLookup?.colToYm instanceof Map) {
      ym = outLookup.colToYm.get(Number(e.sheet_col_idx)) || "";
    }
    if (!ISO_YM_RE.test(ym)) continue;
    const key = `${e.outgoing_item_id}\0${ym}`;
    if (!entriesByItemYm.has(key)) entriesByItemYm.set(key, []);
    entriesByItemYm.get(key).push(e);
  }

  let contractorsChanged = false;
  const contractors = (outgoingItems || []).filter(
    (it) => it && (it.section === "contractor" || (Number(it.sheet_row_num) >= 13 && Number(it.sheet_row_num) <= 110))
  );

  for (const item of contractors) {
    if (!item?.id) continue;
    const itemTargetMap = targetByItemYm.get(String(item.id)) || new Map();
    const rawScalars = item.raw_scalars && typeof item.raw_scalars === "object" ? { ...item.raw_scalars } : {};
    const prevProjectedMap = readCommissionProjectedByYmMap(rawScalars);

    const touchedYms = new Set([...itemTargetMap.keys(), ...Object.keys(prevProjectedMap)]);
    if (touchedYms.size === 0) continue;

    const monthlyYmAmounts =
      item.monthly_ym_amounts && typeof item.monthly_ym_amounts === "object" ? { ...item.monthly_ym_amounts } : {};
    const colMap = convertYmMapToColMap(monthlyYmAmounts, ymToCol);
    const monthlyAmounts = {
      ...(item.monthly_amounts && typeof item.monthly_amounts === "object" ? item.monthly_amounts : {}),
      ...colMap,
    };
    const fieldNotes = item.field_notes && typeof item.field_notes === "object" ? { ...item.field_notes } : {};
    const cellNotes = item.cell_notes && typeof item.cell_notes === "object" ? { ...item.cell_notes } : {};

    let itemChanged = false;
    const entryIdsToDelete = [];
    const entryRowsToInsert = [];

    for (const ym of [...touchedYms].sort()) {
      const targetInsts = (itemTargetMap.get(ym) || []).sort(
        (a, b) => (Number(a.instalment_index) || 0) - (Number(b.instalment_index) || 0)
      );
      const newCommSum = round2(targetInsts.reduce((acc, i) => acc + toNum(i.effective_amount, 0), 0));
      const prevCommSum = round2(prevProjectedMap[ym] || 0);

      const colIdx = ymToCol.get(ym);
      const existingRawCell =
        Object.prototype.hasOwnProperty.call(monthlyYmAmounts, ym)
          ? monthlyYmAmounts[ym]
          : Number.isInteger(colIdx)
            ? monthlyAmounts[String(colIdx)]
            : undefined;
      const cellEntries = entriesByItemYm.get(`${item.id}\0${ym}`) || [];
      const nonCommEntries = cellEntries.filter(
        (e) =>
          !e.managed_by_commissions &&
          !String(e.external_app_id || "").startsWith("PLACE-COMM-") &&
          !String(e.external_app_id || "").startsWith("PLACE-EXP-COMMBASE-")
      );
      const realSyncedSum = round2(
        nonCommEntries
          .filter((e) => e?.external_app_id && !isPlaceholderExpense(e.external_app_id))
          .reduce((s, e) => s + Math.max(0, toNum(e.amount, 0)), 0)
      );
      const curTotal = toNum(existingRawCell, 0);
      const nonCommBase = round2(Math.max(realSyncedSum, curTotal - prevCommSum));
      const nextTotal = round2(nonCommBase + newCommSum);
      const existingManagedEntries = cellEntries.filter(
        (e) =>
          e.managed_by_commissions ||
          String(e.external_app_id || "").startsWith("PLACE-COMM-") ||
          String(e.external_app_id || "").startsWith("PLACE-EXP-COMMBASE-")
      );

      // Desired blocks for this cell
      const desiredManagedBlocks = [];
      const hasNonCommStructured = nonCommEntries.some(
        (e) => String(e.external_app_id || "").trim() !== "" || String(e.raw_block || "").includes("{App ID:")
      );

      if (newCommSum > 0 && nonCommBase > 0.005 && !hasNonCommStructured) {
        // Single-block cashflow guard: preserve non-commission base cashflow timing alongside commissions
        const baseRec = getMonthEndYmd(ym);
        const basePay =
          String(item.payment_timing || "").trim().toLowerCase() === "next"
            ? getMonthEndYmd(`${ym.slice(0, 4)}-${String(Number(ym.slice(5, 7))).padStart(2, "0")}`)
            : baseRec;
        const payYmResolved =
          String(item.payment_timing || "").trim().toLowerCase() === "next"
            ? (() => {
                const [yy, mm] = ym.split("-").map(Number);
                const tot = yy * 12 + (mm - 1) + 1;
                return getMonthEndYmd(`${Math.floor(tot / 12)}-${String((tot % 12) + 1).padStart(2, "0")}`);
              })()
            : basePay;
        const baseRecFmt = formatShortDdMmmYy(baseRec, ym);
        const basePayFmt = formatShortDdMmmYy(payYmResolved, ym);
        const baseAppId = buildPlaceCommBaseAppId(item.id, ym);
        const baseDesc = `Regular contractor forecast - ${item.name || "Contractor"}`;
        desiredManagedBlocks.push({
          commission_instalment_id: null,
          external_app_id: baseAppId,
          amount: nonCommBase,
          received_date: baseRecFmt,
          payment_date: basePayFmt,
          description: baseDesc,
          raw_block: buildCommissionOutgNotesBlock({
            appId: baseAppId,
            amount: nonCommBase,
            recDate: baseRecFmt,
            payDate: basePayFmt,
            description: baseDesc,
          }),
        });
      }

      for (const inst of targetInsts) {
        const job = inst.job_id ? jobsById.get(inst.job_id) : null;
        const jobTag = job ? [job.customer_name, job.job_name].filter(Boolean).join(" - ") : "Commission";
        const pipeTag =
          inst.status === "pipeline" ? ` [Pipeline ${Math.round(toNum(inst.likelihood_pct, 1) * 100)}%]` : "";
        const appId = buildPlaceCommAppId(inst.id);
        const recFmt = formatShortDdMmmYy(inst.trigger_date || `${ym}-01`, ym);
        const payFmt = formatShortDdMmmYy(inst.payment_date || getMonthEndYmd(ym), ym);
        const desc = `[Commission] ${jobTag}${pipeTag}`.slice(0, 220);
        const amt = round2(inst.effective_amount);
        desiredManagedBlocks.push({
          commission_instalment_id: inst.id,
          external_app_id: appId,
          amount: amt,
          received_date: recFmt,
          payment_date: payFmt,
          description: desc,
          raw_block: buildCommissionOutgNotesBlock({
            appId,
            amount: amt,
            recDate: recFmt,
            payDate: payFmt,
            description: desc,
            status: inst.status === "payable" ? "Payable" : "",
          }),
        });
      }

      const prevManagedSig = existingManagedEntries
        .sort((a, b) => (Number(a.block_order) || 0) - (Number(b.block_order) || 0))
        .map((e) => `${e.commission_instalment_id || ""}|${e.raw_block || ""}`)
        .join("\n");
      const nextManagedSig = desiredManagedBlocks
        .map((b) => `${b.commission_instalment_id || ""}|${b.raw_block || ""}`)
        .join("\n");

      const amountChanged =
        round2(curTotal) !== nextTotal || round2(prevCommSum) !== newCommSum || (newCommSum === 0 && prevCommSum > 0);
      const entriesChanged = prevManagedSig !== nextManagedSig;

      if (!amountChanged && !entriesChanged) continue;

      if (nextTotal > 0) {
        monthlyYmAmounts[ym] = nextTotal;
        if (Number.isInteger(colIdx)) monthlyAmounts[String(colIdx)] = nextTotal;
      } else if (nonCommBase === 0 && newCommSum === 0) {
        delete monthlyYmAmounts[ym];
        if (Number.isInteger(colIdx)) delete monthlyAmounts[String(colIdx)];
      } else {
        monthlyYmAmounts[ym] = nonCommBase;
        if (Number.isInteger(colIdx)) monthlyAmounts[String(colIdx)] = nonCommBase;
      }

      if (newCommSum > 0) {
        prevProjectedMap[ym] = newCommSum;
      } else {
        delete prevProjectedMap[ym];
      }

      for (const oldEnt of existingManagedEntries) {
        if (oldEnt?.id) entryIdsToDelete.push(oldEnt.id);
      }

      const sortedNonComm = [...nonCommEntries].sort((a, b) => (Number(a.block_order) || 0) - (Number(b.block_order) || 0));
      let nextOrder = sortedNonComm.length > 0 ? Math.max(...sortedNonComm.map((e) => Number(e.block_order) || 0)) + 1 : 0;
      const effCol = Number.isInteger(colIdx) ? colIdx : -1;
      const { fyIndex, monthIndex } = Number.isInteger(colIdx) ? parseOutgoingsFyInfo(colIdx) : { fyIndex: 1, monthIndex: 0 };

      for (const blk of desiredManagedBlocks) {
        entryRowsToInsert.push({
          client_id: clientId,
          client_name: clientName || item.client_name || "",
          outgoing_item_id: item.id,
          accounting_direct_cost_id: null,
          entry_type: "placeholder",
          sheet_row_num: item.sheet_row_num != null ? Number(item.sheet_row_num) : 0,
          sheet_col_idx: effCol,
          fy_index: fyIndex,
          month_index: monthIndex,
          period_ym: ym,
          block_order: nextOrder++,
          external_app_id: blk.external_app_id,
          amount: blk.amount,
          status: "",
          received_date: blk.received_date,
          payment_date: blk.payment_date,
          description: blk.description,
          is_placeholder: true,
          raw_block: blk.raw_block,
          custom_formula: "",
          managed_by_commissions: true,
          commission_instalment_id: blk.commission_instalment_id,
        });
      }

      // Sync hover cell notes on Outgoings (`field_notes["ym:YYYY-MM"]` + `cell_notes[colIdx]`)
      const combinedNoteBlocks = [
        ...sortedNonComm.map((e) => String(e.raw_block || "").trim()).filter(Boolean),
        ...desiredManagedBlocks.map((b) => String(b.raw_block || "").trim()).filter(Boolean),
      ].join("");

      if (combinedNoteBlocks) {
        fieldNotes[`ym:${ym}`] = combinedNoteBlocks;
        if (Number.isInteger(colIdx)) cellNotes[String(colIdx)] = combinedNoteBlocks;
      } else {
        delete fieldNotes[`ym:${ym}`];
        if (Number.isInteger(colIdx)) delete cellNotes[String(colIdx)];
      }

      itemChanged = true;
    }

    if (!itemChanged) continue;

    if (entryIdsToDelete.length > 0) {
      for (let i = 0; i < entryIdsToDelete.length; i += 200) {
        const chunk = entryIdsToDelete.slice(i, i + 200);
        const { error: delErr } = await supabase
          .from("pulse_contractor_entries")
          .delete()
          .eq("client_id", clientId)
          .in("id", chunk);
        if (delErr) throw new Error(`Failed clearing obsolete commission entries: ${delErr.message}`);
      }
    }

    if (entryRowsToInsert.length > 0) {
      for (let i = 0; i < entryRowsToInsert.length; i += 200) {
        const chunk = entryRowsToInsert.slice(i, i + 200);
        const { error: insErr } = await supabase.from("pulse_contractor_entries").insert(chunk);
        if (insErr) throw new Error(`Failed inserting commission contractor entries: ${insErr.message}`);
      }
    }

    if (Object.keys(prevProjectedMap).length > 0) rawScalars._commissionProjectedByYm = prevProjectedMap;
    else delete rawScalars._commissionProjectedByYm;

    const mergedYmAmounts = { ...convertColMapToYmMap(monthlyAmounts, outLookup?.colToYm), ...monthlyYmAmounts };
    for (const ym of touchedYms) {
      if (!Object.prototype.hasOwnProperty.call(monthlyYmAmounts, ym)) {
        delete mergedYmAmounts[ym];
      }
    }
    const nextMonthlyAmounts = {
      ...monthlyAmounts,
      ...convertYmMapToColMap(mergedYmAmounts, ymToCol),
    };
    for (const ym of touchedYms) {
      const c = ymToCol.get(ym);
      if (Number.isInteger(c) && !Object.prototype.hasOwnProperty.call(mergedYmAmounts, ym)) {
        delete nextMonthlyAmounts[String(c)];
      }
    }
    const nextFyTotals = computeOutgoingFyTotals_(nextMonthlyAmounts, item.fy_totals, item.sheet_row_num);

    const { error: itemUpdErr } = await supabase
      .from("pulse_outgoing_items")
      .update({
        monthly_ym_amounts: mergedYmAmounts,
        monthly_amounts: nextMonthlyAmounts,
        fy_totals: nextFyTotals,
        raw_scalars: rawScalars,
        field_notes: fieldNotes,
        cell_notes: cellNotes,
      })
      .eq("client_id", clientId)
      .eq("id", item.id);

    if (itemUpdErr) throw new Error(`Failed updating contractor commission amounts: ${itemUpdErr.message}`);
    contractorsChanged = true;
  }

  return { contractorsChanged };
}

// ============================================================================
// CORE SYNC ORCHESTRATOR (CALLED BEFORE CALC ENGINE PERSIST OR ON MUTATION)
// ============================================================================

/**
 * Rebuilds commission instalments for a client and projects them into
 * `pulse_employees` and `pulse_outgoing_items`/`pulse_contractor_entries`.
 * Never runs writes when Migration `0050` is not yet applied.
 */
export async function syncClientCommissionsBeforeRecalc(supabase, clientId, { clientName = "" } = {}) {
  if (!supabase || !clientId) return { ok: true, skipped: true, reason: "missing_args", dirtyDomains: [] };
  const schema = await checkCommissionsSchemaStatus(supabase);
  if (!schema.schemaReady) {
    return { ok: true, skipped: true, reason: "schema_not_ready", dirtyDomains: [] };
  }

  // Lightweight fast-path check: skip full load if client has zero agreements and zero prior projections
  const [agrRes, empFastRes, contrFastRes] = await Promise.all([
    supabase.from("pulse_job_commissions").select("*").eq("client_id", clientId).order("sort_order", { ascending: true }),
    supabase.from("pulse_employees").select("id, raw_scalars").eq("client_id", clientId),
    supabase.from("pulse_outgoing_items").select("id, raw_scalars").eq("client_id", clientId).eq("section", "contractor"),
  ]);
  if (agrRes.error) {
    if (isMissingCommissionsSchemaError(agrRes.error)) {
      return { ok: true, skipped: true, reason: "schema_not_ready", dirtyDomains: [] };
    }
    throw new Error(`Failed loading job commissions: ${agrRes.error.message}`);
  }

  const agreements = agrRes.data || [];
  const hasPrevSalProj = (empFastRes.data || []).some(
    (e) => e?.raw_scalars?._commissionForecastByYm && Object.keys(e.raw_scalars._commissionForecastByYm).length > 0
  );
  const hasPrevContrProj = (contrFastRes.data || []).some(
    (o) => o?.raw_scalars?._commissionProjectedByYm && Object.keys(o.raw_scalars._commissionProjectedByYm).length > 0
  );

  if (agreements.length === 0 && !hasPrevSalProj && !hasPrevContrProj) {
    return { ok: true, skipped: true, reason: "no_commissions", dirtyDomains: [] };
  }

  const [
    tenantKeyInfo,
    ymLookups,
    jobsRes,
    invoicesRes,
    seriesRes,
    periodsRes,
    accInvRes,
    instRes,
    empFullRes,
    outgFullRes,
    contrEntriesRes,
  ] = await Promise.all([
    loadTenantKeyInfo(clientId, { supabase }).catch(() => null),
    loadClientYmLookups_({ clientId, clientName }, supabase).catch(() => null),
    fetchAllPagedRows(() => supabase.from("pulse_jobs").select("*").eq("client_id", clientId)),
    fetchAllPagedRows(() => supabase.from("pulse_job_invoices").select("*").eq("client_id", clientId)),
    supabase.from("pulse_retainer_series").select("*").eq("client_id", clientId),
    fetchAllPagedRows(() => supabase.from("pulse_retainer_periods").select("*").eq("client_id", clientId)),
    fetchAllPagedRows(() =>
      supabase
        .from("accounting_invoices")
        .select("id, status, total, amount_due, amount_paid, issue_date, due_date, fully_paid_date")
        .eq("client_id", clientId)
    ),
    fetchAllPagedRows(() =>
      supabase
        .from("pulse_job_commission_instalments")
        .select("*")
        .eq("client_id", clientId)
        .order("instalment_index", { ascending: true })
    ),
    supabase.from("pulse_employees").select("*").eq("client_id", clientId),
    supabase.from("pulse_outgoing_items").select("*").eq("client_id", clientId),
    fetchAllPagedRows(() =>
      supabase.from("pulse_contractor_entries").select("*").eq("client_id", clientId)
    ),
  ]);

  if (jobsRes.error) throw new Error(`Failed loading jobs for commissions: ${jobsRes.error.message}`);
  if (instRes.error) throw new Error(`Failed loading commission instalments: ${instRes.error.message}`);

  const jobs = jobsRes.data || [];
  const invoices = invoicesRes.data || [];
  const retainerSeries = seriesRes.data || [];
  const retainerPeriods = periodsRes.data || [];
  const accountingInvoices = accInvRes.data || [];
  const existingInstalments = instRes.data || [];
  const employees = empFullRes.data || [];
  const outgoingItems = outgFullRes.data || [];
  const contractorEntries = contrEntriesRes.data || [];

  await autoPromoteCopiedPipelineCommissions_({
    supabase,
    clientId,
    agreements,
    jobs,
    retainerSeries,
  });

  const clientConfig = normalizeClientCommissionsConfig(tenantKeyInfo?.key_info_extra?.commissions);
  const jobsById = new Map(jobs.map((j) => [j.id, j]));
  const seriesById = new Map(retainerSeries.map((s) => [s.id, s]));
  const outgoingById = new Map(outgoingItems.map((o) => [o.id, o]));
  const accInvById = new Map(accountingInvoices.map((ai) => [ai.id, ai]));

  const invoicesByJobId = new Map();
  for (const inv of invoices) {
    if (!inv?.job_id) continue;
    if (!invoicesByJobId.has(inv.job_id)) invoicesByJobId.set(inv.job_id, []);
    invoicesByJobId.get(inv.job_id).push(inv);
  }

  const periodsBySeriesId = new Map();
  for (const p of retainerPeriods) {
    if (!p?.retainer_series_id) continue;
    if (!periodsBySeriesId.has(p.retainer_series_id)) periodsBySeriesId.set(p.retainer_series_id, []);
    periodsBySeriesId.get(p.retainer_series_id).push(p);
  }

  const jobsBySeriesId = new Map();
  for (const j of jobs) {
    if (!j?.retainer_series_id) continue;
    if (!jobsBySeriesId.has(j.retainer_series_id)) jobsBySeriesId.set(j.retainer_series_id, []);
    jobsBySeriesId.get(j.retainer_series_id).push(j);
  }

  const existingInstByCommId = new Map();
  for (const inst of existingInstalments) {
    if (!existingInstByCommId.has(inst.commission_id)) existingInstByCommId.set(inst.commission_id, []);
    existingInstByCommId.get(inst.commission_id).push(inst);
  }

  const todayYmd = getTodayLondonYmd();
  const nextAllInstalments = [];
  const instIdsToDelete = [];
  const instRowsToUpdate = [];
  const instRowsToInsert = [];

  for (const agr of agreements) {
    const job = agr.job_id ? jobsById.get(agr.job_id) || null : null;
    const series = agr.retainer_series_id
      ? seriesById.get(agr.retainer_series_id) || null
      : job?.retainer_series_id
        ? seriesById.get(job.retainer_series_id) || null
        : null;
    const seriesPeriods = series ? periodsBySeriesId.get(series.id) || [] : [];
    const seriesJobs = series ? jobsBySeriesId.get(series.id) || [] : [];
    const jobInvs = job ? invoicesByJobId.get(job.id) || [] : [];
    const contractorItem = agr.outgoing_item_id ? outgoingById.get(agr.outgoing_item_id) || null : null;
    const prevInsts = existingInstByCommId.get(agr.id) || [];

    const computed = generateCommissionInstalments({
      agreement: agr,
      job,
      retainerSeries: series,
      retainerPeriods: seriesPeriods,
      seriesJobs,
      invoices: jobInvs,
      invoicesByJobId,
      accountingInvoicesById: accInvById,
      existingInstalments: prevInsts,
      clientConfig,
      contractorItem,
      tenantKeyInfo: tenantKeyInfo || {},
      todayYmd,
    });

    const prevById = new Map(prevInsts.map((i) => [i.id, i]));
    const keptIds = new Set();

    for (const c of computed) {
      if (c.id && prevById.has(c.id)) {
        keptIds.add(c.id);
        const old = prevById.get(c.id);
        const changed =
          old.job_id !== c.job_id ||
          old.retainer_period_id !== c.retainer_period_id ||
          old.job_invoice_id !== c.job_invoice_id ||
          Number(old.instalment_index) !== Number(c.instalment_index) ||
          old.status !== c.status ||
          old.trigger_date !== c.trigger_date ||
          old.scheduled_ym !== c.scheduled_ym ||
          old.payment_date !== c.payment_date ||
          round2(old.unweighted_amount) !== round2(c.unweighted_amount) ||
          Number(old.likelihood_pct) !== Number(c.likelihood_pct) ||
          round2(old.effective_amount) !== round2(c.effective_amount) ||
          old.description !== c.description;
        if (changed && !c.is_locked) {
          instRowsToUpdate.push({
            id: c.id,
            patch: {
              job_id: c.job_id,
              retainer_period_id: c.retainer_period_id,
              job_invoice_id: c.job_invoice_id,
              instalment_index: c.instalment_index,
              status: c.status,
              trigger_date: c.trigger_date,
              scheduled_ym: c.scheduled_ym,
              payment_date: c.payment_date,
              unweighted_amount: c.unweighted_amount,
              likelihood_pct: c.likelihood_pct,
              effective_amount: c.effective_amount,
              description: c.description,
            },
          });
        }
        nextAllInstalments.push(c);
      } else {
        instRowsToInsert.push({
          client_id: clientId,
          client_name: clientName || agr.client_name || "",
          commission_id: agr.id,
          job_id: c.job_id,
          retainer_period_id: c.retainer_period_id,
          job_invoice_id: c.job_invoice_id,
          accounting_direct_cost_id: c.accounting_direct_cost_id || null,
          instalment_index: c.instalment_index,
          status: c.status,
          trigger_date: c.trigger_date,
          scheduled_ym: c.scheduled_ym,
          payment_date: c.payment_date,
          unweighted_amount: c.unweighted_amount,
          likelihood_pct: c.likelihood_pct,
          effective_amount: c.effective_amount,
          is_manual_override: Boolean(c.is_manual_override),
          override_ym: c.override_ym || "",
          override_payment_date: c.override_payment_date || "",
          override_amount: c.override_amount ?? null,
          paid_month_ym: c.paid_month_ym || "",
          paid_date: c.paid_date || "",
          external_bill_id: c.external_bill_id || "",
          description: c.description || "",
        });
      }
    }

    for (const old of prevInsts) {
      if (!keptIds.has(old.id)) instIdsToDelete.push(old.id);
    }
  }

  // Delete orphan instalments whose commission agreement no longer exists
  const activeCommIds = new Set(agreements.map((a) => a.id));
  for (const old of existingInstalments) {
    if (!activeCommIds.has(old.commission_id)) instIdsToDelete.push(old.id);
  }

  if (instIdsToDelete.length > 0) {
    for (let i = 0; i < instIdsToDelete.length; i += 200) {
      const chunk = instIdsToDelete.slice(i, i + 200);
      await supabase
        .from("pulse_contractor_entries")
        .delete()
        .eq("client_id", clientId)
        .in("commission_instalment_id", chunk);
      const { error: delInstErr } = await supabase
        .from("pulse_job_commission_instalments")
        .delete()
        .eq("client_id", clientId)
        .in("id", chunk);
      if (delInstErr) throw new Error(`Failed deleting obsolete commission instalments: ${delInstErr.message}`);
    }
  }

  for (const upd of instRowsToUpdate) {
    const { error: updErr } = await supabase
      .from("pulse_job_commission_instalments")
      .update(upd.patch)
      .eq("client_id", clientId)
      .eq("id", upd.id);
    if (updErr) throw new Error(`Failed updating commission instalment ${upd.id}: ${updErr.message}`);
  }

  if (instRowsToInsert.length > 0) {
    for (let i = 0; i < instRowsToInsert.length; i += 200) {
      const chunk = instRowsToInsert.slice(i, i + 200);
      const { data: insertedRows, error: insErr } = await supabase
        .from("pulse_job_commission_instalments")
        .insert(chunk)
        .select("*");
      if (insErr) throw new Error(`Failed inserting commission instalments: ${insErr.message}`);
      if (Array.isArray(insertedRows)) nextAllInstalments.push(...insertedRows);
    }
  }

  const agreementsById = new Map(agreements.map((a) => [a.id, a]));
  const [{ employeesChanged }, { contractorsChanged }] = await Promise.all([
    projectEmployeeCommissionsToSalaries_({
      supabase,
      clientId,
      employees,
      instalments: nextAllInstalments,
      agreementsById,
      jobsById,
      tenantKeyInfo,
      ymLookups,
    }),
    projectContractorCommissionsToOutgoings_({
      supabase,
      clientId,
      clientName,
      outgoingItems,
      contractorEntries,
      instalments: nextAllInstalments,
      agreementsById,
      jobsById,
      ymLookups,
    }),
  ]);

  const dirtyDomains = [];
  if (employeesChanged) dirtyDomains.push("salaries");
  if (contractorsChanged) dirtyDomains.push("outgoings");

  return {
    ok: true,
    skipped: false,
    employeesChanged,
    contractorsChanged,
    dirtyDomains,
  };
}

// ============================================================================
// READ PAYLOADS & JOB TOTALS
// ============================================================================

function computeJobTotalsByJobId(agreements = [], instalments = []) {
  const byJob = {};
  const agrById = new Map(agreements.map((a) => [a.id, a]));

  for (const inst of instalments || []) {
    if (!inst || inst.status === "cancelled") continue;
    const agr = agrById.get(inst.commission_id);
    const jobId = inst.job_id || agr?.job_id || null;
    if (!jobId) continue;
    if (!byJob[jobId]) {
      byJob[jobId] = {
        totalUnweightedCommission: 0,
        totalEffectiveCommission: 0,
        payableCommission: 0,
        paidCommission: 0,
        scheduledCommission: 0,
        pipelineCommission: 0,
        agreementCount: 0,
      };
    }
    const u = round2(toNum(inst.unweighted_amount, 0));
    const e = round2(toNum(inst.effective_amount, 0));
    byJob[jobId].totalUnweightedCommission = round2(byJob[jobId].totalUnweightedCommission + u);
    byJob[jobId].totalEffectiveCommission = round2(byJob[jobId].totalEffectiveCommission + e);
    if (inst.status === "payable") byJob[jobId].payableCommission = round2(byJob[jobId].payableCommission + e);
    else if (inst.status === "paid" || inst.status === "invoiced") byJob[jobId].paidCommission = round2(byJob[jobId].paidCommission + e);
    else if (inst.status === "pipeline") byJob[jobId].pipelineCommission = round2(byJob[jobId].pipelineCommission + e);
    else byJob[jobId].scheduledCommission = round2(byJob[jobId].scheduledCommission + e);
  }

  for (const agr of agreements || []) {
    if (!agr?.job_id) continue;
    if (!byJob[agr.job_id]) {
      byJob[agr.job_id] = {
        totalUnweightedCommission: 0,
        totalEffectiveCommission: 0,
        payableCommission: 0,
        paidCommission: 0,
        scheduledCommission: 0,
        pipelineCommission: 0,
        agreementCount: 0,
      };
    }
    byJob[agr.job_id].agreementCount += 1;
  }

  return byJob;
}

function computeSeriesTotalsBySeriesId(agreements = [], instalments = []) {
  const bySeries = {};
  const agrById = new Map((agreements || []).map((a) => [a.id, a]));

  const ensureEntry = (sid) => {
    if (!bySeries[sid]) {
      bySeries[sid] = {
        totalUnweightedCommission: 0,
        totalEffectiveCommission: 0,
        payableCommission: 0,
        paidCommission: 0,
        scheduledCommission: 0,
        pipelineCommission: 0,
        agreementCount: 0,
      };
    }
    return bySeries[sid];
  };

  for (const inst of instalments || []) {
    if (!inst || inst.status === "cancelled") continue;
    const agr = agrById.get(inst.commission_id);
    const seriesId = agr?.retainer_series_id || null;
    if (!seriesId) continue;
    const target = ensureEntry(seriesId);
    const u = round2(toNum(inst.unweighted_amount, 0));
    const e = round2(toNum(inst.effective_amount, 0));
    target.totalUnweightedCommission = round2(target.totalUnweightedCommission + u);
    target.totalEffectiveCommission = round2(target.totalEffectiveCommission + e);
    if (inst.status === "payable") target.payableCommission = round2(target.payableCommission + e);
    else if (inst.status === "paid" || inst.status === "invoiced") target.paidCommission = round2(target.paidCommission + e);
    else if (inst.status === "pipeline") target.pipelineCommission = round2(target.pipelineCommission + e);
    else target.scheduledCommission = round2(target.scheduledCommission + e);
  }

  for (const agr of agreements || []) {
    if (!agr?.retainer_series_id) continue;
    ensureEntry(agr.retainer_series_id).agreementCount += 1;
  }

  return bySeries;
}

export async function loadClientJobCommissionTotalsMap({ clientId, supabase: supabaseOverride = null } = {}) {
  const supabase = supabaseOverride || (isSupabaseConfigured() ? getSupabaseAdmin() : null);
  if (!clientId || !supabase) return { schemaReady: false, jobTotalsByJobId: {}, seriesTotalsBySeriesId: {} };
  const schema = await checkCommissionsSchemaStatus(supabase);
  if (!schema.schemaReady) return { schemaReady: false, jobTotalsByJobId: {}, seriesTotalsBySeriesId: {} };

  const [agrRes, instRes] = await Promise.all([
    supabase.from("pulse_job_commissions").select("id, job_id, retainer_series_id").eq("client_id", clientId),
    fetchAllPagedRows(() =>
      supabase
        .from("pulse_job_commission_instalments")
        .select("id, commission_id, job_id, status, unweighted_amount, effective_amount")
        .eq("client_id", clientId)
    ),
  ]);
  if (agrRes.error || instRes.error) {
    return { schemaReady: false, jobTotalsByJobId: {}, seriesTotalsBySeriesId: {} };
  }
  const agrRows = agrRes.data || [];
  const instRows = instRes.data || [];
  return {
    schemaReady: true,
    jobTotalsByJobId: computeJobTotalsByJobId(agrRows, instRows),
    seriesTotalsBySeriesId: computeSeriesTotalsBySeriesId(agrRows, instRows),
  };
}

export async function loadClientCommissionsPayload({ clientId, clientName = "", supabase: supabaseOverride = null } = {}) {
  const supabase = supabaseOverride || (isSupabaseConfigured() ? getSupabaseAdmin() : null);
  if (!clientId || !supabase) {
    return {
      schemaReady: false,
      settings: normalizeClientCommissionsConfig({}),
      agreements: [],
      instalments: [],
      aliases: [],
      employees: [],
      contractors: [],
      jobTotalsByJobId: {},
      seriesTotalsBySeriesId: {},
      deals: [],
      summary: { totalPayable: 0, totalScheduled: 0, totalPipelineWeighted: 0, totalPaid: 0, unlinkedCount: 0 },
    };
  }
  const [schema, tenantKeyInfo, empRes, outgRes, syncCfg] = await Promise.all([
    checkCommissionsSchemaStatus(supabase),
    loadTenantKeyInfo(clientId, { supabase }).catch(() => null),
    supabase.from("pulse_employees").select("id, employee_name, role_title, delivery_pct").eq("client_id", clientId),
    supabase
      .from("pulse_outgoing_items")
      .select("id, name, section, row_type, category_name, vat_applicable, delivery_pct")
      .eq("client_id", clientId)
      .eq("section", "contractor"),
    loadTenantConnectorConfig({ clientId, clientName }, { supabase }).catch(() => null),
  ]);

  const availableCrmHeaders = Array.from(
    new Set((Array.isArray(syncCfg?.crm_raw_headers) ? syncCfg.crm_raw_headers : []).map((h) => String(h ?? "").trim()).filter(Boolean))
  );
  const availableLeadSourcesSeed = Array.from(
    new Set(
      [
        ...(Array.isArray(tenantKeyInfo?.lead_sources) ? tenantKeyInfo.lead_sources : []),
        ...(Array.isArray(tenantKeyInfo?.standard_lead_sources) ? tenantKeyInfo.standard_lead_sources : []),
        ...(Array.isArray(tenantKeyInfo?.key_info_extra?.clientLeadSources) ? tenantKeyInfo.key_info_extra.clientLeadSources : []),
      ]
        .map((s) => String(s ?? "").trim())
        .filter(Boolean)
    )
  );

  const settings = normalizeClientCommissionsConfig(tenantKeyInfo?.key_info_extra?.commissions);
  const employees = (empRes.data || [])
    .filter((e) => String(e?.employee_name || "").trim())
    .map((e) => ({
      id: e.id,
      name: String(e.employee_name || "").trim(),
      roleTitle: String(e.role_title || "").trim(),
      deliveryPct: toNum(e.delivery_pct, 0),
    }));
  const contractors = (outgRes.data || [])
    .filter((c) => c?.row_type !== "header" && String(c?.name || "").trim() && normText(c.name) !== "hide")
    .map((c) => ({
      id: c.id,
      name: String(c.name || "").trim(),
      categoryName: String(c.category_name || "").trim(),
      vatApplicable: String(c.vat_applicable || "No").trim(),
      deliveryPct: toNum(c.delivery_pct, 1),
    }));

  if (!schema.schemaReady) {
    return {
      schemaReady: false,
      settings,
      agreements: [],
      instalments: [],
      aliases: [],
      employees,
      contractors,
      jobTotalsByJobId: {},
      seriesTotalsBySeriesId: {},
      deals: [],
      availableCrmHeaders,
      availableLeadSources: availableLeadSourcesSeed,
      summary: { totalPayable: 0, totalScheduled: 0, totalPipelineWeighted: 0, totalPaid: 0, unlinkedCount: 0 },
    };
  }

  const [agrRes, instRes, aliasRes, jobsRes, seriesRes] = await Promise.all([
    supabase.from("pulse_job_commissions").select("*").eq("client_id", clientId).order("sort_order", { ascending: true }),
    fetchAllPagedRows(() =>
      supabase
        .from("pulse_job_commission_instalments")
        .select("*")
        .eq("client_id", clientId)
        .order("scheduled_ym", { ascending: true })
    ),
    supabase.from("pulse_commission_payee_aliases").select("*").eq("client_id", clientId).order("alias_normalized", { ascending: true }),
    fetchAllPagedRows(() =>
      supabase
        .from("pulse_jobs")
        .select("id, tab_type, customer_name, job_name, project_code, lead_source, revenue, direct_costs, recharged_expenses, likelihood_pct, job_type, uneven_split, retainer_series_id, copied_to_confirmed")
        .eq("client_id", clientId)
    ),
    supabase
      .from("pulse_retainer_series")
      .select("id, tab_type, series_type, customer_name, series_name, project_code, base_revenue, base_direct_costs")
      .eq("client_id", clientId),
  ]);

  if (agrRes.error) throw new Error(`Failed loading commission agreements: ${agrRes.error.message}`);
  if (instRes.error) throw new Error(`Failed loading commission instalments: ${instRes.error.message}`);
  if (aliasRes.error) throw new Error(`Failed loading commission payee aliases: ${aliasRes.error.message}`);

  const agreements = agrRes.data || [];
  const instalments = instRes.data || [];
  const aliases = aliasRes.data || [];
  const jobsById = new Map((jobsRes.data || []).map((j) => [j.id, j]));
  const seriesById = new Map((seriesRes.data || []).map((s) => [s.id, s]));
  const empById = new Map(employees.map((e) => [e.id, e]));
  const contrById = new Map(contractors.map((c) => [c.id, c]));

  const instsByAgrId = new Map();
  for (const inst of instalments) {
    if (!instsByAgrId.has(inst.commission_id)) instsByAgrId.set(inst.commission_id, []);
    instsByAgrId.get(inst.commission_id).push(inst);
  }

  let totalPayable = 0;
  let totalScheduled = 0;
  let totalPipelineWeighted = 0;
  let totalPaid = 0;
  let unlinkedCount = 0;

  for (const agr of agreements) {
    if (agr.payee_type === "unlinked") unlinkedCount += 1;
  }
  for (const inst of instalments) {
    const amt = round2(toNum(inst.effective_amount, 0));
    if (inst.status === "payable") totalPayable = round2(totalPayable + amt);
    else if (inst.status === "scheduled") totalScheduled = round2(totalScheduled + amt);
    else if (inst.status === "pipeline") totalPipelineWeighted = round2(totalPipelineWeighted + amt);
    else if (inst.status === "paid" || inst.status === "invoiced") totalPaid = round2(totalPaid + amt);
  }

  const enrichedAgreements = agreements.map((agr) => {
    const job = agr.job_id ? jobsById.get(agr.job_id) || null : null;
    const series = agr.retainer_series_id ? seriesById.get(agr.retainer_series_id) || null : null;
    const emp = agr.employee_id ? empById.get(agr.employee_id) || null : null;
    const contr = agr.outgoing_item_id ? contrById.get(agr.outgoing_item_id) || null : null;
    const agrInsts = instsByAgrId.get(agr.id) || [];
    const feeCtx = computeJobFeeAndMarginForCommission(job);
    const calculatedTotal = series
      ? computeCommissionAgreementTotal({
          agreement: agr,
          feeRevenue: toNum(series.base_revenue, 0),
          grossMargin: round2(toNum(series.base_revenue, 0) - toNum(series.base_direct_costs, 0)),
        })
      : computeCommissionAgreementTotal({ agreement: agr, feeRevenue: feeCtx.feeRevenue, grossMargin: feeCtx.grossMargin });

    return {
      id: agr.id,
      clientId: agr.client_id,
      jobId: agr.job_id,
      retainerSeriesId: agr.retainer_series_id,
      tabType: agr.tab_type,
      payeeType: agr.payee_type,
      employeeId: agr.employee_id,
      outgoingItemId: agr.outgoing_item_id,
      payeeDisplayName: emp?.name || contr?.name || agr.payee_display_name || "Unlinked payee",
      calcBasis: agr.calc_basis,
      ratePct: toNum(agr.rate_pct, 0),
      fixedAmount: toNum(agr.fixed_amount, 0),
      calculatedTotal,
      paymentTrigger: agr.payment_trigger,
      spreadMonths: Number(agr.spread_months) || 1,
      spreadAnchor: agr.spread_anchor || "confirmation",
      retainerDurationMode: agr.retainer_duration_mode || "ongoing",
      retainerDurationMonths: agr.retainer_duration_months ?? null,
      timingOverrideMode: agr.timing_override_mode || "inherit",
      timingCutoffDay: agr.timing_cutoff_day ?? null,
      timingLagDays: agr.timing_lag_days ?? null,
      customSchedule: Array.isArray(agr.custom_schedule) ? agr.custom_schedule : [],
      source: agr.source || "manual",
      crmLocked: Boolean(agr.crm_locked),
      crmRawPayee: agr.crm_raw_payee || "",
      crmRawRate: agr.crm_raw_rate || "",
      crmRawTerms: agr.crm_raw_terms || "",
      notes: agr.notes || "",
      customerName: job?.customer_name || series?.customer_name || "",
      jobName: job?.job_name || series?.series_name || "",
      projectCode: job?.project_code || series?.project_code || "",
      instalmentCount: agrInsts.length,
      updatedAt: agr.updated_at,
    };
  });

  const agrMap = new Map(enrichedAgreements.map((a) => [a.id, a]));
  const enrichedInstalments = instalments.map((inst) => {
    const agr = agrMap.get(inst.commission_id) || null;
    const job = inst.job_id ? jobsById.get(inst.job_id) || null : null;
    return {
      id: inst.id,
      commissionId: inst.commission_id,
      jobId: inst.job_id,
      retainerPeriodId: inst.retainer_period_id,
      jobInvoiceId: inst.job_invoice_id,
      accountingDirectCostId: inst.accounting_direct_cost_id,
      instalmentIndex: Number(inst.instalment_index) || 0,
      status: inst.status,
      triggerDate: inst.trigger_date || "",
      scheduledYm: inst.scheduled_ym || "",
      paymentDate: inst.payment_date || "",
      unweightedAmount: round2(toNum(inst.unweighted_amount, 0)),
      likelihoodPct: toNum(inst.likelihood_pct, 1),
      effectiveAmount: round2(toNum(inst.effective_amount, 0)),
      isManualOverride: Boolean(inst.is_manual_override),
      overrideYm: inst.override_ym || "",
      overridePaymentDate: inst.override_payment_date || "",
      overrideAmount: inst.override_amount ?? null,
      paidMonthYm: inst.paid_month_ym || "",
      paidDate: inst.paid_date || "",
      externalBillId: inst.external_bill_id || "",
      description: inst.description || "",
      payeeType: agr?.payeeType || "contractor",
      payeeDisplayName: agr?.payeeDisplayName || "",
      customerName: job?.customer_name || agr?.customerName || "",
      jobName: job?.job_name || agr?.jobName || "",
    };
  });

  const deals = [];
  const addedSeriesIds = new Set();
  for (const s of seriesRes.data || []) {
    if (!s?.id) continue;
    addedSeriesIds.add(s.id);
    const serTab = normText(s.tab_type) === "pipeline" ? "pipeline" : "confirmed";
    const feeRev = round2(toNum(s.base_revenue, 0));
    const directCosts = round2(toNum(s.base_direct_costs, 0));
    const firstSeriesJob = (jobsRes.data || []).find((j) => j.retainer_series_id === s.id) || null;
    deals.push({
      dealKey: `series:${s.id}`,
      jobId: firstSeriesJob?.id || null,
      retainerSeriesId: s.id,
      tabType: serTab,
      isRetainer: true,
      isVariableRetainer: normText(s.series_type) === "variable",
      customerName: String(s.customer_name || "").trim(),
      jobName: String(s.series_name || "").trim(),
      projectCode: String(s.project_code || "").trim(),
      feeRevenue: feeRev,
      rechargedExpenses: 0,
      directCosts,
      grossMargin: round2(feeRev - directCosts),
      likelihoodPct: serTab === "pipeline" ? normalizeLikelihoodPct(firstSeriesJob?.likelihood_pct ?? 0.5, "pipeline") : 1,
    });
  }
  for (const j of jobsRes.data || []) {
    if (!j?.id) continue;
    if (j.retainer_series_id && addedSeriesIds.has(j.retainer_series_id)) continue;
    const jTab = normText(j.tab_type) === "pipeline" ? "pipeline" : "confirmed";
    if (jTab === "pipeline" && isCopiedToConfirmedFlag(j.copied_to_confirmed)) continue;
    const feeCtx = computeJobFeeAndMarginForCommission(j);
    const isVarTag = normText(j.uneven_split).startsWith("[varretainer]");
    const isRet = Boolean(j.retainer_series_id || isVarTag || isRetainerJobRow(j));
    deals.push({
      dealKey: `job:${j.id}`,
      jobId: j.id,
      retainerSeriesId: j.retainer_series_id || null,
      tabType: jTab,
      isRetainer: isRet,
      isVariableRetainer: isVarTag,
      customerName: String(j.customer_name || "").trim(),
      jobName: String(j.job_name || "").trim(),
      projectCode: String(j.project_code || "").trim(),
      feeRevenue: feeCtx.feeRevenue,
      rechargedExpenses: round2(toNum(j.recharged_expenses, 0)),
      directCosts: feeCtx.directCosts,
      grossMargin: feeCtx.grossMargin,
      likelihoodPct: jTab === "pipeline" ? normalizeLikelihoodPct(j.likelihood_pct, "pipeline") : 1,
    });
  }

  const availableLeadSources = Array.from(
    new Set([
      ...availableLeadSourcesSeed,
      ...(jobsRes.data || []).map((j) => String(j?.lead_source || "").trim()).filter(Boolean),
    ])
  ).sort((a, b) => a.localeCompare(b));

  return {
    schemaReady: true,
    clientId,
    clientName: clientName || tenantKeyInfo?.client_name || "",
    settings,
    availableCrmHeaders,
    availableLeadSources,
    agreements: enrichedAgreements,
    instalments: enrichedInstalments,
    aliases: aliases.map((al) => ({
      id: al.id,
      aliasRaw: al.alias_raw,
      aliasNormalized: al.alias_normalized,
      payeeType: al.payee_type,
      employeeId: al.employee_id,
      outgoingItemId: al.outgoing_item_id,
    })),
    employees,
    contractors,
    deals,
    jobTotalsByJobId: computeJobTotalsByJobId(agreements, instalments),
    seriesTotalsBySeriesId: computeSeriesTotalsBySeriesId(agreements, instalments),
    summary: {
      totalPayable,
      totalScheduled,
      totalPipelineWeighted,
      totalPaid,
      unlinkedCount,
    },
  };
}

// ============================================================================
// MUTATIONS (CRUD, OVERRIDES, INLINE CONTRACTOR CREATION, SETTINGS, ALIASES)
// ============================================================================

async function createInlineCommissionContractor_({
  supabase,
  clientId,
  clientName,
  vendorName,
  vatFlag = "No",
  invTiming = "Curr",
  payTiming = "Curr",
  deliveryPct = 1,
  categoryName = "Commissions",
}) {
  const cleanName = String(vendorName || "").trim();
  if (!cleanName) throw Object.assign(new Error("Contractor name is required."), { statusCode: 400 });

  const [{ schemaReady: catSchemaReady }, { data: contractorsRaw, error: fetchErr }] = await Promise.all([
    checkContractorCategoriesSchemaStatus(supabase),
    supabase.from("pulse_outgoing_items").select("*").eq("client_id", clientId),
  ]);
  if (fetchErr) throw new Error(`Failed loading contractors: ${fetchErr.message}`);

  const contractors = (contractorsRaw || []).filter(
    (row) => row?.section === "contractor" || (Number(row?.sheet_row_num) >= 13 && Number(row?.sheet_row_num) <= 110)
  );
  const existingMatch = contractors.find(
    (c) => c?.row_type !== "header" && normText(c?.name) === cleanName.toLowerCase()
  );
  if (existingMatch?.id) return existingMatch;

  const sbCtx = await resolveSupabaseSheetContext({ clientId, clientName }).catch(() => ({
    clientId,
    clientName,
  }));

  let newRow = null;
  let sortOrder = 111;
  let resolvedCategoryName = "";

  const hasAnyHeaders = contractors.some(
    (row) => row?.row_type === "header" || (!row?.row_type && isContractorHeaderByLegacySignals(row))
  );
  if (catSchemaReady && (hasAnyHeaders || categoryName)) {
    const plan = planOutgoingsContractorCategoryLayout_({
      existingRows: contractors,
      operation: { type: "add_contractor", categoryName: String(categoryName || "Commissions").trim() },
    });
    newRow = plan.targetRow;
    sortOrder = plan.sortOrder;
    resolvedCategoryName = plan.resolvedCategoryName;
    if (plan.rowMoves.length > 0 || plan.itemUpdates.length > 0 || plan.obsoleteEmptyRowIds.length > 0) {
      await applyContractorCategoryLayoutUpdates_({
        supabase,
        sbCtx,
        rowMoves: plan.rowMoves,
        itemUpdates: plan.itemUpdates,
        obsoleteEmptyRowIds: plan.obsoleteEmptyRowIds,
        reordered: plan.reordered,
      });
    }
  } else {
    newRow = await tryAllocateTemplateSheetRow(sbCtx, "outgoings", 13, 110);
    if (newRow !== null) {
      sortOrder = newRow;
    } else {
      const maxSort = contractors.reduce((m, c) => Math.max(m, Number(c?.sort_order) || 110), 110);
      sortOrder = maxSort + 1;
    }
  }

  const cleanDelPct = Math.max(0, Math.min(1, toNum(deliveryPct, 1)));
  const pctStr = `${Math.round(cleanDelPct * 10000) / 100}%`;
  const rawScalars = {};
  const customFormulas = {};
  const r0 = newRow !== null ? newRow - 1 : 12;

  applyNormalizedCellWrite_(rawScalars, customFormulas, "0", "Outgoings", r0, 0, sanitizeFormulaInput(cleanName));
  applyNormalizedCellWrite_(rawScalars, customFormulas, "1", "Outgoings", r0, 1, sanitizeFormulaInput(String(vatFlag || "No")));
  applyNormalizedCellWrite_(rawScalars, customFormulas, "2", "Outgoings", r0, 2, sanitizeFormulaInput(String(invTiming || "Curr")));
  applyNormalizedCellWrite_(rawScalars, customFormulas, "3", "Outgoings", r0, 3, sanitizeFormulaInput(String(payTiming || "Curr")));
  applyNormalizedCellWrite_(rawScalars, customFormulas, "4", "Outgoings", r0, 4, pctStr);

  const insertPayload = {
    client_id: clientId,
    client_name: clientName || sbCtx.clientName || "",
    section: "contractor",
    ...(catSchemaReady ? { row_type: "item", category_name: resolvedCategoryName } : {}),
    sort_order: sortOrder,
    sheet_row_num: newRow,
    name: cleanName,
    vat_applicable: String(vatFlag || "No").trim() || "No",
    invoice_timing: String(invTiming || "Curr").trim() || "Curr",
    payment_timing: String(payTiming || "Curr").trim() || "Curr",
    delivery_pct: parseDeliveryFraction_(pctStr, 1),
    is_hidden: false,
    is_system_row: false,
    monthly_amounts: {},
    monthly_ym_amounts: {},
    fy_totals: {},
    raw_scalars: rawScalars,
    custom_formulas: customFormulas,
    cell_notes: {},
    field_formulas: {},
    field_notes: {},
  };

  const { data: inserted, error: insErr } = await supabase
    .from("pulse_outgoing_items")
    .insert(insertPayload)
    .select("*")
    .single();
  if (insErr) throw new Error(`Failed creating inline commission contractor: ${insErr.message}`);
  return inserted;
}

export async function upsertClientJobCommission({
  clientId,
  clientName = "",
  payload = {},
  userEmail = "",
  supabase: supabaseOverride = null,
} = {}) {
  if (!clientId || !UUID_RE.test(String(clientId))) {
    throw Object.assign(new Error("Valid clientId UUID is required."), { statusCode: 400 });
  }
  const supabase = supabaseOverride || getSupabaseAdmin();
  const schema = await checkCommissionsSchemaStatus(supabase);
  if (!schema.schemaReady) {
    throw Object.assign(new Error("Commissions database migration (0050) has not been applied yet."), {
      statusCode: 503,
    });
  }

  const tenantKeyInfo = await loadTenantKeyInfo(clientId, { supabase }).catch(() => null);
  const clientConfig = normalizeClientCommissionsConfig(tenantKeyInfo?.key_info_extra?.commissions);

  const commissionId = payload.id && UUID_RE.test(String(payload.id)) ? String(payload.id) : null;
  const jobId = payload.jobId && UUID_RE.test(String(payload.jobId)) ? String(payload.jobId) : null;
  const retainerSeriesId =
    payload.retainerSeriesId && UUID_RE.test(String(payload.retainerSeriesId)) ? String(payload.retainerSeriesId) : null;

  if (!jobId && !retainerSeriesId) {
    throw Object.assign(new Error("Either jobId or retainerSeriesId is required."), { statusCode: 400 });
  }

  // Verify job / retainer series belongs to this clientId
  let resolvedTabType = String(payload.tabType || "confirmed").trim().toLowerCase() === "pipeline" ? "pipeline" : "confirmed";
  if (jobId) {
    const { data: jobRow, error: jobErr } = await supabase
      .from("pulse_jobs")
      .select("id, tab_type, retainer_series_id")
      .eq("client_id", clientId)
      .eq("id", jobId)
      .maybeSingle();
    if (jobErr || !jobRow) throw Object.assign(new Error("Job not found for this client."), { statusCode: 404 });
    resolvedTabType = normText(jobRow.tab_type) === "pipeline" ? "pipeline" : "confirmed";
  } else if (retainerSeriesId) {
    const { data: serRow, error: serErr } = await supabase
      .from("pulse_retainer_series")
      .select("id, tab_type")
      .eq("client_id", clientId)
      .eq("id", retainerSeriesId)
      .maybeSingle();
    if (serErr || !serRow) throw Object.assign(new Error("Retainer series not found for this client."), { statusCode: 404 });
    resolvedTabType = normText(serRow.tab_type) === "pipeline" ? "pipeline" : "confirmed";
  }

  let payeeType = String(payload.payeeType || "contractor").trim().toLowerCase();
  if (!VALID_PAYEE_TYPES.has(payeeType)) {
    throw Object.assign(new Error("Invalid payeeType."), { statusCode: 400 });
  }

  let employeeId = payload.employeeId && UUID_RE.test(String(payload.employeeId)) ? String(payload.employeeId) : null;
  let outgoingItemId =
    payload.outgoingItemId && UUID_RE.test(String(payload.outgoingItemId)) ? String(payload.outgoingItemId) : null;
  let payeeDisplayName = sanitizeJsonStringField(payload.payeeDisplayName || "");

  if (payeeType === "employee") {
    if (!employeeId) throw Object.assign(new Error("employeeId is required for employee commissions."), { statusCode: 400 });
    const { data: empRow, error: empErr } = await supabase
      .from("pulse_employees")
      .select("id, employee_name")
      .eq("client_id", clientId)
      .eq("id", employeeId)
      .maybeSingle();
    if (empErr || !empRow) throw Object.assign(new Error("Selected employee was not found."), { statusCode: 404 });
    payeeDisplayName = empRow.employee_name || payeeDisplayName;
    outgoingItemId = null;
  } else if (payeeType === "contractor") {
    if (!outgoingItemId && payload.newContractorName) {
      const created = await createInlineCommissionContractor_({
        supabase,
        clientId,
        clientName,
        vendorName: payload.newContractorName,
        vatFlag: payload.newContractorVat || "No",
        invTiming: payload.newContractorInvTiming || "Curr",
        payTiming: payload.newContractorPayTiming || "Curr",
        deliveryPct: payload.newContractorDeliveryPct ?? clientConfig.defaultPayeeDeliveryPct,
        categoryName: payload.newContractorCategory || clientConfig.defaultContractorCategory,
      });
      outgoingItemId = created.id;
      payeeDisplayName = created.name;
    } else {
      if (!outgoingItemId) {
        throw Object.assign(new Error("outgoingItemId or newContractorName is required for contractor commissions."), {
          statusCode: 400,
        });
      }
      const { data: contrRow, error: contrErr } = await supabase
        .from("pulse_outgoing_items")
        .select("id, name, section")
        .eq("client_id", clientId)
        .eq("id", outgoingItemId)
        .maybeSingle();
      if (contrErr || !contrRow || contrRow.section !== "contractor") {
        throw Object.assign(new Error("Selected contractor was not found."), { statusCode: 404 });
      }
      payeeDisplayName = contrRow.name || payeeDisplayName;
    }
    employeeId = null;
  } else {
    employeeId = null;
    outgoingItemId = null;
  }

  const calcBasis = String(payload.calcBasis || "pct_fee_revenue").trim();
  if (!VALID_CALC_BASES.has(calcBasis)) {
    throw Object.assign(new Error("Invalid calcBasis."), { statusCode: 400 });
  }
  const ratePct = calcBasis === "fixed_amount" ? 0 : Math.max(0, Math.min(1, normalizePercentRate(payload.ratePct)));
  const fixedAmount =
    calcBasis === "fixed_amount" ? round2(Math.max(0, Math.min(10_000_000, toNum(payload.fixedAmount, 0)))) : 0;

  const paymentTrigger = String(payload.paymentTrigger || clientConfig.defaultPaymentTrigger).trim();
  if (!VALID_PAYMENT_TRIGGERS.has(paymentTrigger)) {
    throw Object.assign(new Error("Invalid paymentTrigger."), { statusCode: 400 });
  }
  const spreadMonths = Math.max(1, Math.min(120, Math.trunc(toNum(payload.spreadMonths, 1))));
  const spreadAnchor = VALID_SPREAD_ANCHORS.has(String(payload.spreadAnchor || "").trim())
    ? String(payload.spreadAnchor).trim()
    : "confirmation";

  const retainerDurationMode = VALID_RETAINER_DURATION_MODES.has(String(payload.retainerDurationMode || "").trim())
    ? String(payload.retainerDurationMode).trim()
    : "ongoing";
  const retainerDurationMonths =
    retainerDurationMode === "first_x_months"
      ? Math.max(1, Math.min(120, Math.trunc(toNum(payload.retainerDurationMonths, 12))))
      : null;

  const timingOverrideMode = VALID_TIMING_OVERRIDE_MODES.has(String(payload.timingOverrideMode || "").trim())
    ? String(payload.timingOverrideMode).trim()
    : "inherit";
  const timingCutoffDay =
    timingOverrideMode === "cutoff_day" && payload.timingCutoffDay != null
      ? Math.max(1, Math.min(31, Math.trunc(toNum(payload.timingCutoffDay, clientConfig.employeePayrollCutoffDay))))
      : null;
  const timingLagDays =
    timingOverrideMode === "days_after_trigger" && payload.timingLagDays != null
      ? Math.max(0, Math.min(365, Math.trunc(toNum(payload.timingLagDays, 0))))
      : null;

  const customSchedule = Array.isArray(payload.customSchedule)
    ? payload.customSchedule.slice(0, 48).map((m) => ({
        label: sanitizeJsonStringField(m?.label || ""),
        sharePct: m?.sharePct !== undefined && m?.sharePct !== "" ? toNum(m.sharePct, 0) : undefined,
        fixedAmount: m?.fixedAmount !== undefined && m?.fixedAmount !== "" ? round2(toNum(m.fixedAmount, 0)) : undefined,
        targetYm: ISO_YM_RE.test(String(m?.targetYm || "").trim()) ? String(m.targetYm).trim() : "",
        paymentDate: toIsoYmdFromAny(m?.paymentDate, ""),
      }))
    : [];

  const existingAgreement =
    commissionId
      ? (
          await supabase
            .from("pulse_job_commissions")
            .select("id, source, crm_locked")
            .eq("client_id", clientId)
            .eq("id", commissionId)
            .maybeSingle()
        )?.data || null
      : null;

  const resolvedCrmLocked =
    payload.crmLocked !== undefined
      ? Boolean(payload.crmLocked)
      : existingAgreement && existingAgreement.source && existingAgreement.source !== "manual"
        ? true
        : Boolean(existingAgreement?.crm_locked);

  const rowPayload = {
    client_id: clientId,
    client_name: clientName || tenantKeyInfo?.client_name || "",
    job_id: jobId,
    retainer_series_id: retainerSeriesId,
    tab_type: resolvedTabType,
    payee_type: payeeType,
    employee_id: employeeId,
    outgoing_item_id: outgoingItemId,
    payee_display_name: payeeDisplayName,
    calc_basis: calcBasis,
    rate_pct: ratePct,
    fixed_amount: fixedAmount,
    payment_trigger: paymentTrigger,
    spread_months: spreadMonths,
    spread_anchor: spreadAnchor,
    retainer_duration_mode: retainerDurationMode,
    retainer_duration_months: retainerDurationMonths,
    timing_override_mode: timingOverrideMode,
    timing_cutoff_day: timingCutoffDay,
    timing_lag_days: timingLagDays,
    custom_schedule: customSchedule,
    notes: sanitizeJsonStringField(payload.notes || "").slice(0, 500),
    crm_locked: resolvedCrmLocked,
    ...(commissionId ? {} : { source: "manual", created_by: String(userEmail || "").trim() }),
  };

  let savedId = commissionId;
  if (commissionId) {
    const { data: updated, error: updErr } = await supabase
      .from("pulse_job_commissions")
      .update(rowPayload)
      .eq("client_id", clientId)
      .eq("id", commissionId)
      .select("id")
      .maybeSingle();
    if (updErr) throw new Error(`Failed updating commission agreement: ${updErr.message}`);
    if (!updated) throw Object.assign(new Error("Commission agreement not found."), { statusCode: 404 });
  } else {
    const { data: inserted, error: insErr } = await supabase
      .from("pulse_job_commissions")
      .insert(rowPayload)
      .select("id")
      .single();
    if (insErr) throw new Error(`Failed creating commission agreement: ${insErr.message}`);
    savedId = inserted.id;
  }

  const syncRes = await syncClientCommissionsBeforeRecalc(supabase, clientId, { clientName });
  return {
    success: true,
    commissionId: savedId,
    syncRes,
  };
}

export async function deleteClientJobCommission({ clientId, clientName = "", commissionId, supabase: supabaseOverride = null } = {}) {
  if (!clientId || !UUID_RE.test(String(clientId)) || !commissionId || !UUID_RE.test(String(commissionId))) {
    throw Object.assign(new Error("Valid clientId and commissionId UUIDs are required."), { statusCode: 400 });
  }
  const supabase = supabaseOverride || getSupabaseAdmin();
  const schema = await checkCommissionsSchemaStatus(supabase);
  if (!schema.schemaReady) {
    throw Object.assign(new Error("Commissions database migration (0050) has not been applied yet."), {
      statusCode: 503,
    });
  }

  const { data: existingInsts } = await fetchAllPagedRows(() =>
    supabase
      .from("pulse_job_commission_instalments")
      .select("id")
      .eq("client_id", clientId)
      .eq("commission_id", commissionId)
  );
  const instIds = (existingInsts || []).map((i) => i.id).filter(Boolean);
  if (instIds.length > 0) {
    await supabase
      .from("pulse_contractor_entries")
      .delete()
      .eq("client_id", clientId)
      .in("commission_instalment_id", instIds);
  }

  const { error: delErr } = await supabase
    .from("pulse_job_commissions")
    .delete()
    .eq("client_id", clientId)
    .eq("id", commissionId);
  if (delErr) throw new Error(`Failed deleting commission agreement: ${delErr.message}`);

  const syncRes = await syncClientCommissionsBeforeRecalc(supabase, clientId, { clientName });
  return { success: true, deletedId: commissionId, syncRes };
}

export async function overrideClientCommissionInstalments({
  clientId,
  clientName = "",
  overrides = [],
  supabase: supabaseOverride = null,
} = {}) {
  if (!clientId || !UUID_RE.test(String(clientId))) {
    throw Object.assign(new Error("Valid clientId UUID is required."), { statusCode: 400 });
  }
  if (!Array.isArray(overrides) || overrides.length === 0 || overrides.length > 100) {
    throw Object.assign(new Error("Between 1 and 100 instalment updates are required."), { statusCode: 400 });
  }
  const supabase = supabaseOverride || getSupabaseAdmin();
  const schema = await checkCommissionsSchemaStatus(supabase);
  if (!schema.schemaReady) {
    throw Object.assign(new Error("Commissions database migration (0050) has not been applied yet."), {
      statusCode: 503,
    });
  }

  const VALID_STATUSES = new Set(["pipeline", "scheduled", "payable", "invoiced", "paid", "cancelled"]);

  for (const ov of overrides) {
    const instId = ov?.id && UUID_RE.test(String(ov.id)) ? String(ov.id) : null;
    if (!instId) throw Object.assign(new Error("Valid instalment id UUID is required."), { statusCode: 400 });

    const patch = {};
    if (ov.resetOverride === true) {
      patch.is_manual_override = false;
      patch.override_ym = "";
      patch.override_payment_date = "";
      patch.override_amount = null;
    } else {
      if (ov.overrideYm !== undefined) {
        const cleanYm = String(ov.overrideYm || "").trim();
        if (cleanYm && !ISO_YM_RE.test(cleanYm)) {
          throw Object.assign(new Error("overrideYm must be YYYY-MM."), { statusCode: 400 });
        }
        patch.override_ym = cleanYm;
        if (cleanYm) {
          patch.scheduled_ym = cleanYm;
          patch.payment_date = getMonthEndYmd(cleanYm);
        }
        patch.is_manual_override = true;
      }
      if (ov.overridePaymentDate !== undefined) {
        const cleanDate = toIsoYmdFromAny(ov.overridePaymentDate, "");
        patch.override_payment_date = cleanDate;
        if (cleanDate) patch.payment_date = cleanDate;
        patch.is_manual_override = true;
      }
      if (ov.overrideAmount !== undefined) {
        patch.override_amount =
          ov.overrideAmount === null || ov.overrideAmount === ""
            ? null
            : round2(Math.max(0, toNum(ov.overrideAmount, 0)));
        patch.is_manual_override = true;
      }
      if (ov.status !== undefined) {
        const st = String(ov.status || "").trim().toLowerCase();
        if (!VALID_STATUSES.has(st)) {
          throw Object.assign(new Error(`Invalid instalment status: ${st}`), { statusCode: 400 });
        }
        patch.status = st;
        if (st === "paid") {
          patch.paid_date = toIsoYmdFromAny(ov.paidDate, getTodayLondonYmd());
          patch.paid_month_ym = ISO_YM_RE.test(String(ov.paidMonthYm || "")) ? ov.paidMonthYm : patch.paid_date.slice(0, 7);
        }
      }
    }

    if (Object.keys(patch).length > 0) {
      const { error: updErr } = await supabase
        .from("pulse_job_commission_instalments")
        .update(patch)
        .eq("client_id", clientId)
        .eq("id", instId);
      if (updErr) throw new Error(`Failed updating commission instalment: ${updErr.message}`);
    }
  }

  const syncRes = await syncClientCommissionsBeforeRecalc(supabase, clientId, { clientName });
  return { success: true, updatedCount: overrides.length, syncRes };
}

export async function saveClientCommissionsSettings({
  clientId,
  clientName = "",
  settings = {},
  supabase: supabaseOverride = null,
} = {}) {
  if (!clientId || !UUID_RE.test(String(clientId))) {
    throw Object.assign(new Error("Valid clientId UUID is required."), { statusCode: 400 });
  }
  const supabase = supabaseOverride || getSupabaseAdmin();
  const existingTki = await loadTenantKeyInfo(clientId, { supabase });
  if (!existingTki) throw Object.assign(new Error("Tenant settings not found."), { statusCode: 404 });

  const existingCommSettings =
    existingTki.key_info_extra?.commissions && typeof existingTki.key_info_extra.commissions === "object"
      ? existingTki.key_info_extra.commissions
      : {};
  const normalized = normalizeClientCommissionsConfig({
    ...existingCommSettings,
    ...(settings && typeof settings === "object" ? settings : {}),
  });
  const nextExtra = {
    ...(existingTki.key_info_extra && typeof existingTki.key_info_extra === "object" ? existingTki.key_info_extra : {}),
    commissions: normalized,
  };
  const nextPortalFlags = {
    ...(existingTki.portal_feature_flags && typeof existingTki.portal_feature_flags === "object"
      ? existingTki.portal_feature_flags
      : {}),
    commissions:
      normalized.portalMenuVisible === "yes" || normalized.portalMenuVisible === "true"
        ? "Yes"
        : normalized.portalMenuVisible === "no" || normalized.portalMenuVisible === "false"
          ? "No"
          : "Auto",
  };

  await upsertTenantKeyInfo(
    clientId,
    clientName || existingTki.client_name,
    {
      key_info_extra: nextExtra,
      portal_feature_flags: nextPortalFlags,
    },
    { supabase }
  );

  const sbCtx = await resolveSupabaseSheetContext({ clientId, clientName }).catch(() => null);
  clearPortalFeatureFlagsMemoryCache(clientId);
  if (sbCtx?.clientSheetId) clearPortalFeatureFlagsMemoryCache(sbCtx.clientSheetId);

  const syncRes = await syncClientCommissionsBeforeRecalc(supabase, clientId, { clientName });
  return { success: true, settings: normalized, syncRes };
}

export async function upsertClientCommissionPayeeAlias({
  clientId,
  clientName = "",
  aliasRaw,
  payeeType,
  employeeId = null,
  outgoingItemId = null,
  newContractorName = "",
  newContractorVat = "No",
  newContractorDeliveryPct = null,
  newContractorCategory = "",
  userEmail = "",
  supabase: supabaseOverride = null,
} = {}) {
  if (!clientId || !UUID_RE.test(String(clientId))) {
    throw Object.assign(new Error("Valid clientId UUID is required."), { statusCode: 400 });
  }
  const supabase = supabaseOverride || getSupabaseAdmin();
  const schema = await checkCommissionsSchemaStatus(supabase);
  if (!schema.schemaReady) {
    throw Object.assign(new Error("Commissions database migration (0050) has not been applied yet."), {
      statusCode: 503,
    });
  }

  const cleanRaw = sanitizeJsonStringField(aliasRaw || "").slice(0, 160);
  const aliasNorm = normalizePayeeAliasKey(cleanRaw);
  if (!aliasNorm) throw Object.assign(new Error("Alias name is required."), { statusCode: 400 });

  const cleanType = String(payeeType || "").trim().toLowerCase();
  if (cleanType !== "employee" && cleanType !== "contractor") {
    throw Object.assign(new Error("payeeType must be employee or contractor."), { statusCode: 400 });
  }
  const tenantKeyInfo = await loadTenantKeyInfo(clientId, { supabase }).catch(() => null);
  const clientConfig = normalizeClientCommissionsConfig(tenantKeyInfo?.key_info_extra?.commissions);

  let empId = cleanType === "employee" && UUID_RE.test(String(employeeId || "")) ? String(employeeId) : null;
  let outId = cleanType === "contractor" && UUID_RE.test(String(outgoingItemId || "")) ? String(outgoingItemId) : null;
  let resolvedDisplayName = cleanRaw;

  if (cleanType === "employee") {
    if (!empId) {
      throw Object.assign(new Error("Valid target employeeId is required."), { statusCode: 400 });
    }
    const { data: empRow, error: empErr } = await supabase
      .from("pulse_employees")
      .select("id, employee_name")
      .eq("client_id", clientId)
      .eq("id", empId)
      .maybeSingle();
    if (empErr || !empRow) {
      throw Object.assign(new Error("Selected employee was not found."), { statusCode: 404 });
    }
    resolvedDisplayName = String(empRow.employee_name || cleanRaw).trim();
  } else {
    if (!outId && String(newContractorName || "").trim()) {
      const created = await createInlineCommissionContractor_({
        supabase,
        clientId,
        clientName,
        vendorName: newContractorName,
        vatFlag: newContractorVat || "No",
        deliveryPct: newContractorDeliveryPct ?? clientConfig.defaultPayeeDeliveryPct,
        categoryName: newContractorCategory || clientConfig.defaultContractorCategory,
      });
      outId = created.id;
      resolvedDisplayName = String(created.name || newContractorName).trim();
    } else if (outId) {
      const { data: contrRow, error: contrErr } = await supabase
        .from("pulse_outgoing_items")
        .select("id, name, section")
        .eq("client_id", clientId)
        .eq("id", outId)
        .maybeSingle();
      if (contrErr || !contrRow || contrRow.section !== "contractor") {
        throw Object.assign(new Error("Selected contractor was not found."), { statusCode: 404 });
      }
      resolvedDisplayName = String(contrRow.name || cleanRaw).trim();
    } else {
      throw Object.assign(new Error("Valid target outgoingItemId or newContractorName is required."), { statusCode: 400 });
    }
  }

  const { data: saved, error: upErr } = await supabase
    .from("pulse_commission_payee_aliases")
    .upsert(
      {
        client_id: clientId,
        client_name: clientName || "",
        alias_normalized: aliasNorm,
        alias_raw: cleanRaw,
        payee_type: cleanType,
        employee_id: empId,
        outgoing_item_id: outId,
        created_by: String(userEmail || "").trim(),
      },
      { onConflict: "client_id,alias_normalized" }
    )
    .select("*")
    .single();
  if (upErr) throw new Error(`Failed saving payee alias: ${upErr.message}`);

  // Backfill any unlinked commission agreements matching this alias
  const { data: unlinkedRows } = await supabase
    .from("pulse_job_commissions")
    .select("id, payee_display_name, crm_raw_payee")
    .eq("client_id", clientId)
    .eq("payee_type", "unlinked");

  const matchedIds = (unlinkedRows || [])
    .filter((row) => normalizePayeeAliasKey(row.crm_raw_payee || row.payee_display_name) === aliasNorm)
    .map((row) => row.id)
    .filter(Boolean);

  let syncRes = null;
  if (matchedIds.length > 0) {
    const { error: relinkErr } = await supabase
      .from("pulse_job_commissions")
      .update({
        payee_type: cleanType,
        employee_id: empId,
        outgoing_item_id: outId,
        payee_display_name: resolvedDisplayName,
      })
      .eq("client_id", clientId)
      .in("id", matchedIds);
    if (relinkErr) throw new Error(`Failed re-linking unlinked commission agreements: ${relinkErr.message}`);
    syncRes = await syncClientCommissionsBeforeRecalc(supabase, clientId, { clientName });
  }

  return {
    success: true,
    alias: saved,
    aliasNormalized: aliasNorm,
    relinkedAgreementCount: matchedIds.length,
    resolvedPayeeName: resolvedDisplayName,
    syncRes,
  };
}

export async function deleteClientCommissionPayeeAlias({ clientId, aliasId, supabase: supabaseOverride = null } = {}) {
  if (!clientId || !UUID_RE.test(String(clientId)) || !aliasId || !UUID_RE.test(String(aliasId))) {
    throw Object.assign(new Error("Valid clientId and aliasId UUIDs are required."), { statusCode: 400 });
  }
  const supabase = supabaseOverride || getSupabaseAdmin();
  const schema = await checkCommissionsSchemaStatus(supabase);
  if (!schema.schemaReady) {
    throw Object.assign(new Error("Commissions database migration (0050) has not been applied yet."), {
      statusCode: 503,
    });
  }
  const { error: delErr } = await supabase
    .from("pulse_commission_payee_aliases")
    .delete()
    .eq("client_id", clientId)
    .eq("id", aliasId);
  if (delErr) throw new Error(`Failed deleting payee alias: ${delErr.message}`);
  return { success: true, deletedId: aliasId };
}

// ============================================================================
// CACHE-SAFE REDACTION (RULE 13 & RULE 15)
// ============================================================================

/**
 * Clones `payload` before applying role-based redaction:
 *   - `Senior (Restricted)`: strips all agreements, instalments, payees, rates,
 *     and aliases; preserves ONLY aggregate `jobTotalsByJobId` (`totalUnweightedCommission`,
 *     `totalEffectiveCommission`).
 *   - Non-admin users: passes text fields through `sanitizeSpreadsheetTerms()`.
 */
export function redactCommissionsPayloadForUser(payload, sessionUser) {
  if (!payload || typeof payload !== "object") return payload;
  const cloned = structuredClone(payload);
  const isAdmin = Boolean(!sessionUser?.isReadOnly && (sessionUser?.isAdmin || sessionUser?.role === "Admin"));
  const canViewDetails = canViewSalariesAndDividends(sessionUser);

  if (!canViewDetails) {
    const pickTotals = (mapObj) => {
      const clean = {};
      for (const [k, tot] of Object.entries(mapObj || {})) {
        if (!isPrototypeSafeKey(k) || !tot) continue;
        clean[k] = {
          totalUnweightedCommission: round2(toNum(tot.totalUnweightedCommission, 0)),
          totalEffectiveCommission: round2(toNum(tot.totalEffectiveCommission, 0)),
        };
      }
      return clean;
    };
    return {
      schemaReady: Boolean(cloned.schemaReady),
      restricted: true,
      jobTotalsByJobId: pickTotals(cloned.jobTotalsByJobId),
      seriesTotalsBySeriesId: pickTotals(cloned.seriesTotalsBySeriesId),
    };
  }

  if (isAdmin) return cloned;

  if (cloned.settings && typeof cloned.settings === "object") {
    if (cloned.settings.defaultContractorCategory) {
      cloned.settings.defaultContractorCategory = sanitizeSpreadsheetTerms(cloned.settings.defaultContractorCategory);
    }
    if (Array.isArray(cloned.settings.leadSourceRules)) {
      cloned.settings.leadSourceRules = cloned.settings.leadSourceRules.map((r) => ({
        ...r,
        leadSource: sanitizeSpreadsheetTerms(r.leadSource || ""),
        payeeDisplayName: sanitizeSpreadsheetTerms(r.payeeDisplayName || ""),
      }));
    }
  }
  if (Array.isArray(cloned.availableLeadSources)) {
    cloned.availableLeadSources = cloned.availableLeadSources.map((s) => sanitizeSpreadsheetTerms(s || ""));
  }
  if (Array.isArray(cloned.deals)) {
    cloned.deals = cloned.deals.map((d) => ({
      ...d,
      customerName: sanitizeSpreadsheetTerms(d.customerName || ""),
      jobName: sanitizeSpreadsheetTerms(d.jobName || ""),
    }));
  }
  if (Array.isArray(cloned.agreements)) {
    cloned.agreements = cloned.agreements.map((a) => ({
      ...a,
      payeeDisplayName: sanitizeSpreadsheetTerms(a.payeeDisplayName || ""),
      crmRawPayee: sanitizeSpreadsheetTerms(a.crmRawPayee || ""),
      crmRawTerms: sanitizeSpreadsheetTerms(a.crmRawTerms || ""),
      notes: sanitizeSpreadsheetTerms(a.notes || ""),
    }));
  }
  if (Array.isArray(cloned.instalments)) {
    cloned.instalments = cloned.instalments.map((inst) => ({
      ...inst,
      payeeDisplayName: sanitizeSpreadsheetTerms(inst.payeeDisplayName || ""),
      description: sanitizeSpreadsheetTerms(inst.description || ""),
    }));
  }
  return cloned;
}


// ============================================================================
// STAGE 3 AUTOMATOR & EOM RECONCILIATION ENTRYPOINTS
// ============================================================================

const STAGE3_MONTH_SHORT = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"];

function formatYmShortLabel(ym) {
  if (!ISO_YM_RE.test(String(ym || "").trim())) return String(ym || "");
  const [y, m] = String(ym).trim().split("-").map(Number);
  return `${STAGE3_MONTH_SHORT[(m - 1) % 12] || m} ${y}`;
}

function formatGbpSimple(amount) {
  const n = round2(toNum(amount, 0));
  return `£${n.toLocaleString("en-GB", { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`;
}

/**
 * Reconciles invoice payment / issuance triggers across all commissions for a client.
 * Called automatically at the end of `pureInvoiceAutomatorService` runs (`dryRun` safe).
 * Detects `scheduled`/`pipeline` -> `payable` transitions (and payout month shifts due to
 * updated invoice / payment dates + cutoff/lag rules) and persists updated instalments &
 * downstream Salaries / Outgoings projections when `!dryRun`.
 */
export async function reconcileClientInvoiceCommissionTriggers({
  clientId,
  clientName = "",
  dryRun = false,
  supabase: supabaseOverride = null,
} = {}) {
  if (!clientId || !UUID_RE.test(String(clientId))) {
    return { ok: true, skipped: true, reason: "invalid_client", transitionedCount: 0, transitions: [], logs: [], dirtyDomains: [] };
  }
  const supabase = supabaseOverride || (isSupabaseConfigured() ? getSupabaseAdmin() : null);
  if (!supabase) {
    return { ok: true, skipped: true, reason: "supabase_unavailable", transitionedCount: 0, transitions: [], logs: [], dirtyDomains: [] };
  }

  const schema = await checkCommissionsSchemaStatus(supabase);
  if (!schema.schemaReady) {
    return { ok: true, skipped: true, reason: "schema_not_ready", transitionedCount: 0, transitions: [], logs: [], dirtyDomains: [] };
  }

  const { data: agrRows, error: agrErr } = await supabase
    .from("pulse_job_commissions")
    .select("*")
    .eq("client_id", clientId)
    .order("sort_order", { ascending: true });
  if (agrErr) {
    if (isMissingCommissionsSchemaError(agrErr)) {
      return { ok: true, skipped: true, reason: "schema_not_ready", transitionedCount: 0, transitions: [], logs: [], dirtyDomains: [] };
    }
    throw new Error(`Failed loading commission agreements for invoice trigger check: ${agrErr.message}`);
  }
  const agreements = agrRows || [];
  if (agreements.length === 0) {
    return { ok: true, skipped: true, reason: "no_commissions", transitionedCount: 0, transitions: [], logs: [], dirtyDomains: [] };
  }

  const [
    tenantKeyInfo,
    jobsRes,
    invoicesRes,
    seriesRes,
    periodsRes,
    accInvRes,
    instRes,
    empRes,
    outgRes,
  ] = await Promise.all([
    loadTenantKeyInfo(clientId, { supabase }).catch(() => null),
    fetchAllPagedRows(() => supabase.from("pulse_jobs").select("*").eq("client_id", clientId)),
    fetchAllPagedRows(() => supabase.from("pulse_job_invoices").select("*").eq("client_id", clientId)),
    supabase.from("pulse_retainer_series").select("*").eq("client_id", clientId),
    fetchAllPagedRows(() => supabase.from("pulse_retainer_periods").select("*").eq("client_id", clientId)),
    fetchAllPagedRows(() =>
      supabase
        .from("accounting_invoices")
        .select("id, status, total, amount_due, amount_paid, issue_date, due_date, fully_paid_date")
        .eq("client_id", clientId)
    ),
    fetchAllPagedRows(() =>
      supabase
        .from("pulse_job_commission_instalments")
        .select("*")
        .eq("client_id", clientId)
        .order("instalment_index", { ascending: true })
    ),
    supabase.from("pulse_employees").select("id, employee_name").eq("client_id", clientId),
    supabase.from("pulse_outgoing_items").select("*").eq("client_id", clientId),
  ]);

  if (jobsRes.error) throw new Error(`Failed loading jobs for invoice commission triggers: ${jobsRes.error.message}`);
  if (instRes.error) throw new Error(`Failed loading commission instalments for invoice triggers: ${instRes.error.message}`);

  const jobs = jobsRes.data || [];
  const invoices = invoicesRes.data || [];
  const retainerSeries = seriesRes.data || [];
  const retainerPeriods = periodsRes.data || [];
  const accountingInvoices = accInvRes.data || [];
  const existingInstalments = instRes.data || [];
  const employees = empRes.data || [];
  const outgoingItems = outgRes.data || [];

  const clientConfig = normalizeClientCommissionsConfig(tenantKeyInfo?.key_info_extra?.commissions);
  const jobsById = new Map(jobs.map((j) => [j.id, j]));
  const seriesById = new Map(retainerSeries.map((s) => [s.id, s]));
  const empById = new Map(employees.map((e) => [e.id, e]));
  const outgoingById = new Map(outgoingItems.map((o) => [o.id, o]));
  const accInvById = new Map(accountingInvoices.map((ai) => [ai.id, ai]));

  const invoicesByJobId = new Map();
  for (const inv of invoices) {
    if (!inv?.job_id) continue;
    if (!invoicesByJobId.has(inv.job_id)) invoicesByJobId.set(inv.job_id, []);
    invoicesByJobId.get(inv.job_id).push(inv);
  }
  const periodsBySeriesId = new Map();
  for (const p of retainerPeriods) {
    if (!p?.retainer_series_id) continue;
    if (!periodsBySeriesId.has(p.retainer_series_id)) periodsBySeriesId.set(p.retainer_series_id, []);
    periodsBySeriesId.get(p.retainer_series_id).push(p);
  }
  const jobsBySeriesId = new Map();
  for (const j of jobs) {
    if (!j?.retainer_series_id) continue;
    if (!jobsBySeriesId.has(j.retainer_series_id)) jobsBySeriesId.set(j.retainer_series_id, []);
    jobsBySeriesId.get(j.retainer_series_id).push(j);
  }
  const existingInstByCommId = new Map();
  for (const inst of existingInstalments) {
    if (!existingInstByCommId.has(inst.commission_id)) existingInstByCommId.set(inst.commission_id, []);
    existingInstByCommId.get(inst.commission_id).push(inst);
  }

  const todayYmd = getTodayLondonYmd();
  const transitions = [];
  const logs = [];

  for (const agr of agreements) {
    const job = agr.job_id ? jobsById.get(agr.job_id) || null : null;
    const series = agr.retainer_series_id
      ? seriesById.get(agr.retainer_series_id) || null
      : job?.retainer_series_id
        ? seriesById.get(job.retainer_series_id) || null
        : null;
    const prevInsts = existingInstByCommId.get(agr.id) || [];
    const prevById = new Map(prevInsts.filter((p) => p?.id).map((p) => [p.id, p]));
    const prevByIdx = new Map(prevInsts.map((p) => [Number(p?.instalment_index) || 0, p]));

    const computed = generateCommissionInstalments({
      agreement: agr,
      job,
      retainerSeries: series,
      retainerPeriods: series ? periodsBySeriesId.get(series.id) || [] : [],
      seriesJobs: series ? jobsBySeriesId.get(series.id) || [] : [],
      invoices: job ? invoicesByJobId.get(job.id) || [] : [],
      invoicesByJobId,
      accountingInvoicesById: accInvById,
      existingInstalments: prevInsts,
      clientConfig,
      contractorItem: agr.outgoing_item_id ? outgoingById.get(agr.outgoing_item_id) || null : null,
      tenantKeyInfo: tenantKeyInfo || {},
      todayYmd,
    });

    const payeeName =
      (agr.employee_id ? empById.get(agr.employee_id)?.employee_name : "") ||
      (agr.outgoing_item_id ? outgoingById.get(agr.outgoing_item_id)?.name : "") ||
      agr.payee_display_name ||
      "Payee";
    const customerName = job?.customer_name || series?.customer_name || "";
    const jobName = job?.job_name || series?.series_name || "Job";
    const dealLabel = [customerName, jobName].filter(Boolean).join(" | ");

    for (const c of computed) {
      if (c.is_locked) continue;
      const old =
        (c.id && prevById.get(c.id)) ||
        (c.job_invoice_id
          ? prevInsts.find((p) => p.job_invoice_id === c.job_invoice_id && (p.status === "scheduled" || p.status === "pipeline"))
          : null) ||
        prevByIdx.get(Number(c.instalment_index) || 0) ||
        null;

      const prevStatus = old ? String(old.status || "").toLowerCase() : "";
      const nextStatus = String(c.status || "").toLowerCase();
      const prevYm = old ? String(old.scheduled_ym || "").trim() : "";
      const nextYm = String(c.scheduled_ym || "").trim();

      const becamePayable =
        nextStatus === "payable" &&
        (prevStatus === "scheduled" || prevStatus === "pipeline" || !old);
      const payoutMonthShifted =
        Boolean(old) &&
        prevYm !== "" &&
        nextYm !== "" &&
        prevYm !== nextYm &&
        (nextStatus === "payable" || nextStatus === "scheduled");

      if (becamePayable) {
        const entry = {
          commissionId: agr.id,
          payeeDisplayName: payeeName,
          payeeType: agr.payee_type,
          customerName,
          jobName,
          prevStatus: prevStatus || "new",
          nextStatus,
          prevYm,
          nextYm,
          amount: round2(c.effective_amount),
          description: c.description || "",
        };
        transitions.push(entry);
        const fromLabel = prevStatus === "pipeline" ? "Pipeline" : prevStatus === "scheduled" ? "Scheduled" : "New";
        logs.push(
          `[Commissions] Payable triggered: ${payeeName} — ${formatGbpSimple(entry.amount)} for ${dealLabel} (${fromLabel} -> Payable, payout ${formatYmShortLabel(nextYm)})`
        );
      } else if (payoutMonthShifted) {
        const entry = {
          commissionId: agr.id,
          payeeDisplayName: payeeName,
          payeeType: agr.payee_type,
          customerName,
          jobName,
          prevStatus,
          nextStatus,
          prevYm,
          nextYm,
          amount: round2(c.effective_amount),
          description: c.description || "",
        };
        transitions.push(entry);
        logs.push(
          `[Commissions] Payout month updated: ${payeeName} — ${formatGbpSimple(entry.amount)} for ${dealLabel} (${formatYmShortLabel(prevYm)} -> ${formatYmShortLabel(nextYm)})`
        );
      }
    }
  }

  let dirtyDomains = [];
  if (!dryRun) {
    const syncRes = await syncClientCommissionsBeforeRecalc(supabase, clientId, { clientName });
    dirtyDomains = syncRes?.dirtyDomains || [];
  }

  return {
    ok: true,
    skipped: false,
    transitionedCount: transitions.length,
    transitions,
    logs,
    dirtyDomains,
  };
}

/**
 * Reconciles contractor commission instalments against matched/imported Xero or QuickBooks bills:
 *   - Links absorbed `PLACE-COMM-*` blocks (from `pureExpenseAutomatorService`) and matching
 *     unlinked real contractor bills on the same payee row within +-1 month (+-5.00 GBP tolerance)
 *     to `pulse_job_commission_instalments` (`accounting_direct_cost_id`, `external_bill_id`,
 *     `status = 'invoiced' | 'paid'`).
 *   - Upgrades existing `status = 'invoiced'` instalments to `status = 'paid'` once the linked
 *     bill becomes `PAID` in `accounting_direct_costs` or `pulse_contractor_entries`.
 */
export async function reconcileClientContractorCommissionBills({
  clientId,
  clientName = "",
  absorbedMatches = [],
  dryRun = false,
  supabase: supabaseOverride = null,
} = {}) {
  if (!clientId || !UUID_RE.test(String(clientId))) {
    return { ok: true, skipped: true, matchedCount: 0, paidUpgradeCount: 0, logs: [], dirtyDomains: [] };
  }
  const supabase = supabaseOverride || (isSupabaseConfigured() ? getSupabaseAdmin() : null);
  if (!supabase) {
    return { ok: true, skipped: true, matchedCount: 0, paidUpgradeCount: 0, logs: [], dirtyDomains: [] };
  }

  const schema = await checkCommissionsSchemaStatus(supabase);
  if (!schema.schemaReady) {
    return { ok: true, skipped: true, matchedCount: 0, paidUpgradeCount: 0, logs: [], dirtyDomains: [] };
  }

  const { data: agrRows, error: agrErr } = await supabase
    .from("pulse_job_commissions")
    .select("id, client_id, payee_type, outgoing_item_id, payee_display_name, job_id, retainer_series_id")
    .eq("client_id", clientId)
    .eq("payee_type", "contractor");
  if (agrErr) {
    if (isMissingCommissionsSchemaError(agrErr)) {
      return { ok: true, skipped: true, matchedCount: 0, paidUpgradeCount: 0, logs: [], dirtyDomains: [] };
    }
    throw new Error(`Failed loading contractor commissions: ${agrErr.message}`);
  }
  const agreements = agrRows || [];
  if (agreements.length === 0) {
    return { ok: true, skipped: true, matchedCount: 0, paidUpgradeCount: 0, logs: [], dirtyDomains: [] };
  }

  const [instRes, outgRes, entriesRes, accCostRes] = await Promise.all([
    fetchAllPagedRows(() =>
      supabase
        .from("pulse_job_commission_instalments")
        .select("*")
        .eq("client_id", clientId)
        .order("instalment_index", { ascending: true })
    ),
    supabase.from("pulse_outgoing_items").select("id, name").eq("client_id", clientId).eq("section", "contractor"),
    fetchAllPagedRows(() =>
      supabase
        .from("pulse_contractor_entries")
        .select("id, outgoing_item_id, period_ym, external_app_id, amount, status, received_date, payment_date, managed_by_commissions, commission_instalment_id")
        .eq("client_id", clientId)
    ),
    fetchAllPagedRows(() =>
      supabase
        .from("accounting_direct_costs")
        .select("id, external_id, status, net_amount, txn_date, paid_date, supplier_name, description")
        .eq("client_id", clientId)
    ),
  ]);

  if (instRes.error) throw new Error(`Failed loading contractor commission instalments: ${instRes.error.message}`);

  const agrById = new Map(agreements.map((a) => [a.id, a]));
  const outById = new Map((outgRes.data || []).map((o) => [o.id, o]));
  const instalments = (instRes.data || []).filter((i) => agrById.has(i.commission_id));
  const contractorEntries = entriesRes.data || [];
  const accCosts = accCostRes.data || [];

  const accById = new Map(accCosts.map((c) => [c.id, c]));
  const accByExtId = new Map();
  for (const c of accCosts) {
    const ext = String(c?.external_id || "").trim();
    if (ext && !accByExtId.has(ext)) accByExtId.set(ext, c);
  }

  const entriesByItemId = new Map();
  const entryByExtId = new Map();
  for (const e of contractorEntries) {
    if (e?.outgoing_item_id) {
      if (!entriesByItemId.has(e.outgoing_item_id)) entriesByItemId.set(e.outgoing_item_id, []);
      entriesByItemId.get(e.outgoing_item_id).push(e);
    }
    const ext = String(e?.external_app_id || "").trim();
    if (ext && !isPlaceholderExpense(ext) && !entryByExtId.has(ext)) {
      entryByExtId.set(ext, e);
    }
  }

  const instByPlaceCommId = new Map();
  const alreadyLinkedBillIds = new Set();
  for (const inst of instalments) {
    instByPlaceCommId.set(buildPlaceCommAppId(inst.id), inst);
    if (inst.external_bill_id) alreadyLinkedBillIds.add(String(inst.external_bill_id).trim());
    if (inst.accounting_direct_cost_id) {
      const ac = accById.get(inst.accounting_direct_cost_id);
      if (ac?.external_id) alreadyLinkedBillIds.add(String(ac.external_id).trim());
    }
  }

  const isPaidBillStatus = (rawSt) => {
    const s = String(rawSt || "").trim().toLowerCase();
    return s === "paid" || s === "complete" || s.includes("part-paid (paid)");
  };

  const todayYmd = getTodayLondonYmd();
  const matchedInstIds = new Set();
  const logs = [];
  let matchedCount = 0;
  let paidUpgradeCount = 0;

  const linkInstalmentToBill = async (inst, { externalBillId, accCost = null, billStatus = "", billPaidDate = "", billDate = "" }) => {
    const agr = agrById.get(inst.commission_id);
    const payeeName = outById.get(agr?.outgoing_item_id)?.name || agr?.payee_display_name || "Contractor";
    const resolvedStatusStr = billStatus || accCost?.status || "";
    const isPaid = isPaidBillStatus(resolvedStatusStr);
    const nextStatus = isPaid ? "paid" : "invoiced";
    const paidYmd = isPaid
      ? toIsoYmdFromAny(billPaidDate || accCost?.paid_date || billDate || accCost?.txn_date) || todayYmd
      : "";
    const paidYm = paidYmd ? paidYmd.slice(0, 7) : "";

    if (!dryRun) {
      const patch = {
        status: nextStatus,
        external_bill_id: String(externalBillId || "").trim().slice(0, 120),
        accounting_direct_cost_id: accCost?.id || null,
        ...(isPaid ? { paid_date: paidYmd, paid_month_ym: paidYm } : {}),
      };
      const { error: updErr } = await supabase
        .from("pulse_job_commission_instalments")
        .update(patch)
        .eq("client_id", clientId)
        .eq("id", inst.id);
      if (updErr) throw new Error(`Failed linking contractor commission bill: ${updErr.message}`);

      await supabase
        .from("pulse_contractor_entries")
        .delete()
        .eq("client_id", clientId)
        .eq("commission_instalment_id", inst.id);
    }

    matchedInstIds.add(inst.id);
    if (externalBillId) alreadyLinkedBillIds.add(String(externalBillId).trim());
    matchedCount++;
    logs.push(
      `[Commissions] Matched contractor bill ${externalBillId || accCost?.id || ""} to ${payeeName} — ${formatGbpSimple(inst.effective_amount)} (${nextStatus === "paid" ? "Paid" : "Bill received"})`
    );
  };

  // Pass A1: Explicit PLACE-COMM-* absorptions reported by pureExpenseAutomatorService
  for (const m of absorbedMatches || []) {
    const placeId = String(m?.placeCommAppId || "").trim().toUpperCase();
    const extId = String(m?.externalBillId || "").trim();
    if (!placeId || !extId) continue;
    const inst = instByPlaceCommId.get(placeId);
    if (!inst || matchedInstIds.has(inst.id)) continue;
    if (inst.accounting_direct_cost_id || inst.external_bill_id) continue;
    const accCost = accByExtId.get(extId) || null;
    await linkInstalmentToBill(inst, {
      externalBillId: extId,
      accCost,
      billStatus: m.billStatus || accCost?.status || "",
      billPaidDate: m.billPaidDate || accCost?.paid_date || "",
      billDate: m.billDate || accCost?.txn_date || "",
    });
  }

  // Pass A2: Auto-match remaining unlinked open contractor instalments against unlinked real bills on same payee
  for (const inst of instalments) {
    if (matchedInstIds.has(inst.id)) continue;
    if (inst.accounting_direct_cost_id || inst.external_bill_id) continue;
    if (inst.status !== "payable" && inst.status !== "scheduled") continue;
    const agr = agrById.get(inst.commission_id);
    if (!agr?.outgoing_item_id) continue;

    const instAmt = round2(toNum(inst.effective_amount, 0));
    if (instAmt <= 0) continue;

    const validYms = new Set(
      [addMonthsToYm(inst.scheduled_ym, -1), inst.scheduled_ym, addMonthsToYm(inst.scheduled_ym, 1)].filter(Boolean)
    );
    const rowEntries = entriesByItemId.get(agr.outgoing_item_id) || [];
    let bestCand = null;
    let bestScore = Infinity;

    for (const ent of rowEntries) {
      const extId = String(ent?.external_app_id || "").trim();
      if (!extId || isPlaceholderExpense(extId) || alreadyLinkedBillIds.has(extId)) continue;
      const entYm = String(ent?.period_ym || "").trim();
      if (inst.scheduled_ym && entYm && !validYms.has(entYm)) continue;
      const diff = Math.abs(toNum(ent.amount, 0) - instAmt);
      if (diff > 5.0) continue;
      const monthDist = entYm === inst.scheduled_ym ? 0 : 10;
      const score = monthDist + diff;
      if (score < bestScore) {
        bestScore = score;
        bestCand = { ent, extId };
      }
    }

    if (bestCand) {
      const accCost = accByExtId.get(bestCand.extId) || null;
      await linkInstalmentToBill(inst, {
        externalBillId: bestCand.extId,
        accCost,
        billStatus: bestCand.ent.status || accCost?.status || "",
        billPaidDate: bestCand.ent.payment_date || accCost?.paid_date || "",
        billDate: bestCand.ent.received_date || accCost?.txn_date || "",
      });
    }
  }

  // Pass B: Upgrade existing `invoiced` instalments -> `paid` once the accounting bill is settled
  for (const inst of instalments) {
    if (inst.status !== "invoiced") continue;
    const extId = String(inst.external_bill_id || "").trim();
    const accCost =
      (inst.accounting_direct_cost_id ? accById.get(inst.accounting_direct_cost_id) : null) ||
      (extId ? accByExtId.get(extId) : null) ||
      null;
    const matchedEntry = extId ? entryByExtId.get(extId) || null : null;
    const currentStatus = accCost?.status || matchedEntry?.status || "";
    if (!isPaidBillStatus(currentStatus)) continue;

    const paidYmd =
      toIsoYmdFromAny(accCost?.paid_date || matchedEntry?.payment_date || accCost?.txn_date) || todayYmd;
    const paidYm = paidYmd ? paidYmd.slice(0, 7) : "";

    if (!dryRun) {
      const { error: updErr } = await supabase
        .from("pulse_job_commission_instalments")
        .update({
          status: "paid",
          paid_date: paidYmd,
          paid_month_ym: paidYm,
          ...(accCost?.id && !inst.accounting_direct_cost_id ? { accounting_direct_cost_id: accCost.id } : {}),
        })
        .eq("client_id", clientId)
        .eq("id", inst.id);
      if (updErr) throw new Error(`Failed upgrading contractor commission status to paid: ${updErr.message}`);
    }

    const agr = agrById.get(inst.commission_id);
    const payeeName = outById.get(agr?.outgoing_item_id)?.name || agr?.payee_display_name || "Contractor";
    paidUpgradeCount++;
    logs.push(
      `[Commissions] Contractor commission bill paid: ${payeeName} — ${formatGbpSimple(inst.effective_amount)} (${extId || accCost?.id || ""})`
    );
  }

  let dirtyDomains = [];
  if (!dryRun && (matchedCount > 0 || paidUpgradeCount > 0)) {
    const syncRes = await syncClientCommissionsBeforeRecalc(supabase, clientId, { clientName });
    dirtyDomains = syncRes?.dirtyDomains || [];
  }

  return {
    ok: true,
    skipped: false,
    matchedCount,
    paidUpgradeCount,
    logs,
    dirtyDomains,
  };
}

/**
 * Loads employee commissions due / paid in a payroll import target month (plus prior-month
 * carry-forward `payable` instalments) so Payroll Import can prompt the user to mark them
 * paid or defer them before double-counting or missing payouts.
 * Returns `null` when schema `0050` is unavailable or no employee commissions match.
 */
export async function loadClientPayrollCommissionsPromptForMonth({
  clientId,
  clientName = "",
  monthKey,
  monthLabel = "",
  importedEmployees = [],
  supabase: supabaseOverride = null,
} = {}) {
  if (!clientId || !UUID_RE.test(String(clientId)) || !ISO_YM_RE.test(String(monthKey || "").trim())) {
    return null;
  }
  const cleanYm = String(monthKey).trim();
  const supabase = supabaseOverride || (isSupabaseConfigured() ? getSupabaseAdmin() : null);
  if (!supabase) return null;

  const schema = await checkCommissionsSchemaStatus(supabase);
  if (!schema.schemaReady) return null;

  const { data: agrRows, error: agrErr } = await supabase
    .from("pulse_job_commissions")
    .select("*")
    .eq("client_id", clientId)
    .eq("payee_type", "employee");
  if (agrErr || !agrRows || agrRows.length === 0) return null;

  const [instRes, empRes, jobsRes, seriesRes, tenantKeyInfo] = await Promise.all([
    fetchAllPagedRows(() =>
      supabase
        .from("pulse_job_commission_instalments")
        .select("*")
        .eq("client_id", clientId)
        .order("scheduled_ym", { ascending: true })
    ),
    supabase.from("pulse_employees").select("*").eq("client_id", clientId),
    fetchAllPagedRows(() =>
      supabase.from("pulse_jobs").select("id, customer_name, job_name, retainer_series_id").eq("client_id", clientId)
    ),
    supabase.from("pulse_retainer_series").select("id, customer_name, series_name").eq("client_id", clientId),
    loadTenantKeyInfo(clientId, { supabase }).catch(() => null),
  ]);
  if (instRes.error) return null;

  const agrById = new Map(agrRows.map((a) => [a.id, a]));
  const empById = new Map((empRes.data || []).map((e) => [e.id, e]));
  const jobsById = new Map((jobsRes.data || []).map((j) => [j.id, j]));
  const seriesById = new Map((seriesRes.data || []).map((s) => [s.id, s]));

  const relevantInsts = (instRes.data || []).filter((inst) => {
    if (!inst || !agrById.has(inst.commission_id)) return false;
    const st = String(inst.status || "").toLowerCase();
    if (st === "cancelled" || st === "pipeline") return false;
    const schYm = String(inst.scheduled_ym || "").trim();
    const paidYm = String(inst.paid_month_ym || "").trim();
    if (st === "paid") {
      return paidYm ? paidYm === cleanYm : schYm === cleanYm;
    }
    if (schYm === cleanYm && (st === "payable" || st === "scheduled")) return true;
    if (st === "payable" && schYm !== "" && schYm < cleanYm) return true;
    return false;
  });

  if (relevantInsts.length === 0) return null;

  const importedByNormName = new Map();
  for (const imp of importedEmployees || []) {
    const nm = normText(imp?.name || imp?.mappedName);
    if (nm && !importedByNormName.has(nm)) importedByNormName.set(nm, imp);
  }

  const fyCal = tenantKeyInfo?.fy_start_date
    ? computeFyCalendar(tenantKeyInfo.fy_start_date, { fyCount: Math.max(3, Number(tenantKeyInfo?.fy_count) || 3) })
    : null;
  const mInfo = fyCal?.monthByYm?.get(cleanYm) || null;

  const groupedByEmp = new Map();
  for (const inst of relevantInsts) {
    const agr = agrById.get(inst.commission_id);
    if (!agr?.employee_id) continue;
    const empId = String(agr.employee_id);
    const empRow = empById.get(empId) || null;
    const empName = String(empRow?.employee_name || agr.payee_display_name || "Employee").trim();
    if (!groupedByEmp.has(empId)) {
      const imp = importedByNormName.get(normText(empName)) || null;
      const baseForecast = empRow && mInfo ? resolveEmployeeMonthlyBaseSalaryForecast(empRow, mInfo) : 0;
      groupedByEmp.set(empId, {
        employeeId: empId,
        employeeName: empName,
        baseSalaryForecast: round2(baseForecast),
        importedGrossPay: imp ? round2(toNum(imp.salary ?? imp.grossPay, 0)) : null,
        unsettledTotal: 0,
        paidTotal: 0,
        expectedCombinedGross: round2(baseForecast),
        instalments: [],
      });
    }

    const bucket = groupedByEmp.get(empId);
    const amt = round2(toNum(inst.effective_amount, 0));
    const st = String(inst.status || "").toLowerCase();
    const job = inst.job_id ? jobsById.get(inst.job_id) || null : null;
    const ser = agr.retainer_series_id ? seriesById.get(agr.retainer_series_id) || null : null;

    if (st === "paid") bucket.paidTotal = round2(bucket.paidTotal + amt);
    else bucket.unsettledTotal = round2(bucket.unsettledTotal + amt);

    bucket.expectedCombinedGross = round2(bucket.baseSalaryForecast + bucket.unsettledTotal + bucket.paidTotal);
    bucket.instalments.push({
      id: inst.id,
      commissionId: inst.commission_id,
      customerName: job?.customer_name || ser?.customer_name || "",
      jobName: job?.job_name || ser?.series_name || "",
      description: inst.description || "",
      scheduledYm: inst.scheduled_ym || "",
      scheduledLabel: formatYmShortLabel(inst.scheduled_ym || ""),
      amount: amt,
      status: st,
      isCarryForward: Boolean(st !== "paid" && inst.scheduled_ym && inst.scheduled_ym < cleanYm),
    });
  }

  const employeesList = [...groupedByEmp.values()].filter((e) => e.instalments.length > 0);
  if (employeesList.length === 0) return null;

  let totalPayableAmount = 0;
  let totalPaidAmount = 0;
  let unsettledCount = 0;
  for (const e of employeesList) {
    totalPayableAmount = round2(totalPayableAmount + e.unsettledTotal);
    totalPaidAmount = round2(totalPaidAmount + e.paidTotal);
    unsettledCount += e.instalments.filter((i) => i.status !== "paid").length;
  }

  const nextMonthYm = addMonthsToYm(cleanYm, 1);
  return {
    clientId,
    clientName: clientName || "",
    monthKey: cleanYm,
    monthLabel: monthLabel || formatYmShortLabel(cleanYm),
    nextMonthYm,
    nextMonthLabel: formatYmShortLabel(nextMonthYm),
    totalPayableAmount,
    totalPaidAmount,
    unsettledCount,
    allSettled: unsettledCount === 0,
    employees: employeesList,
  };
}

/**
 * Loads summary counts/totals of unsettled employee commissions up to `monthKey`
 * grouped by `client_name`, for EoM Overview task pills.
 */
export async function loadEomPayableCommissionsSummaryByClient({
  monthKey,
  supabase: supabaseOverride = null,
} = {}) {
  if (!ISO_YM_RE.test(String(monthKey || "").trim())) return {};
  const cleanYm = String(monthKey).trim();
  const supabase = supabaseOverride || (isSupabaseConfigured() ? getSupabaseAdmin() : null);
  if (!supabase) return {};

  const schema = await checkCommissionsSchemaStatus(supabase);
  if (!schema.schemaReady) return {};

  const { data: agrRows, error: agrErr } = await supabase
    .from("pulse_job_commissions")
    .select("id, client_id, client_name")
    .eq("payee_type", "employee");
  if (agrErr || !agrRows || agrRows.length === 0) return {};

  const instRes = await fetchAllPagedRows(() =>
    supabase
      .from("pulse_job_commission_instalments")
      .select("id, commission_id, status, scheduled_ym, effective_amount")
      .in("status", ["payable", "scheduled"])
      .lte("scheduled_ym", cleanYm)
  );
  if (instRes.error || !instRes.data) return {};

  const agrById = new Map(agrRows.map((a) => [a.id, a]));
  const out = {};

  for (const inst of instRes.data) {
    const agr = agrById.get(inst?.commission_id);
    if (!agr?.client_name) continue;
    const cName = String(agr.client_name).trim();
    if (!cName || !isPrototypeSafeKey(cName)) continue;
    const schYm = String(inst.scheduled_ym || "").trim();
    const st = String(inst.status || "").toLowerCase();
    // Scheduled (not yet payable) is only included for the current target month; prior-month only if `payable`
    if (st === "scheduled" && schYm < cleanYm) continue;
    const amt = round2(toNum(inst.effective_amount, 0));
    if (amt <= 0) continue;

    if (!out[cName]) {
      out[cName] = {
        count: 0,
        payableCount: 0,
        totalAmount: 0,
        targetMonthKey: cleanYm,
      };
    }
    out[cName].count += 1;
    if (st === "payable") out[cName].payableCount += 1;
    out[cName].totalAmount = round2(out[cName].totalAmount + amt);
  }

  return out;
}

// ============================================================================
// STAGE 4 AUTOMATED CRM COMMISSION & LEAD-SOURCE RULE RECONCILER
// ============================================================================

function normalizeCrmDealMatchKey_(customerName, jobName) {
  const c = String(customerName || "").trim().toLowerCase().replace(/\s+/g, " ");
  const j = String(jobName || "").trim().toLowerCase().replace(/\s+/g, " ");
  if (!c && !j) return "";
  return `${c}:::${j}`;
}

function readCrmDealPayloadField_(crmDeal, columnName, headerIndexMap = null) {
  const col = String(columnName || "").trim();
  if (!col || !crmDeal) return "";
  const payload = crmDeal.raw_payload && typeof crmDeal.raw_payload === "object" ? crmDeal.raw_payload : null;
  if (payload && isPrototypeSafeKey(col)) {
    if (Object.hasOwn(payload, col) && payload[col] !== undefined && payload[col] !== null) {
      return String(payload[col]).trim();
    }
    const lowerTarget = col.toLowerCase();
    for (const [k, v] of Object.entries(payload)) {
      if (!isPrototypeSafeKey(k)) continue;
      if (String(k).trim().toLowerCase() === lowerTarget && v !== undefined && v !== null) {
        return String(v).trim();
      }
    }
    if (headerIndexMap instanceof Map && headerIndexMap.has(lowerTarget)) {
      const idx = headerIndexMap.get(lowerTarget);
      const colKey = `Col_${idx + 1}`;
      if (Object.hasOwn(payload, colKey) && payload[colKey] !== undefined && payload[colKey] !== null) {
        return String(payload[colKey]).trim();
      }
    }
  }
  return "";
}

function crmAgreementFieldsDiffer_(existing, desired) {
  if (!existing) return true;
  if (String(existing.source || "manual") !== String(desired.source)) return true;
  if (String(existing.tab_type || "confirmed") !== String(desired.tab_type)) return true;
  if (String(existing.payee_type || "") !== String(desired.payee_type)) return true;
  if ((existing.employee_id || null) !== (desired.employee_id || null)) return true;
  if ((existing.outgoing_item_id || null) !== (desired.outgoing_item_id || null)) return true;
  if (String(existing.payee_display_name || "") !== String(desired.payee_display_name || "")) return true;
  if (String(existing.calc_basis || "") !== String(desired.calc_basis)) return true;
  if (Math.abs(toNum(existing.rate_pct, 0) - toNum(desired.rate_pct, 0)) > 0.000001) return true;
  if (Math.abs(round2(toNum(existing.fixed_amount, 0)) - round2(toNum(desired.fixed_amount, 0))) > 0.005) return true;
  if (String(existing.payment_trigger || "") !== String(desired.payment_trigger)) return true;
  if (Number(existing.spread_months || 1) !== Number(desired.spread_months || 1)) return true;
  if (String(existing.spread_anchor || "confirmation") !== String(desired.spread_anchor || "confirmation")) return true;
  if (String(existing.retainer_duration_mode || "ongoing") !== String(desired.retainer_duration_mode || "ongoing")) return true;
  if ((existing.retainer_duration_months ?? null) !== (desired.retainer_duration_months ?? null)) return true;
  if (String(existing.crm_raw_payee || "") !== String(desired.crm_raw_payee || "")) return true;
  if (String(existing.crm_raw_rate || "") !== String(desired.crm_raw_rate || "")) return true;
  if (String(existing.crm_raw_terms || "") !== String(desired.crm_raw_terms || "")) return true;
  return false;
}

/**
 * Reconciles explicit CRM commission columns (`crm_deals_raw.raw_payload`) and
 * client `leadSourceRules` into `pulse_job_commissions`, resolving payees via
 * `pulse_commission_payee_aliases` / employee / contractor names (or `'unlinked'`),
 * while preserving all `source = 'manual'` and `crm_locked = true` agreements.
 */
export async function reconcileClientCrmCommissions({
  clientId,
  clientName = "",
  dryRun = false,
  supabase: supabaseOverride = null,
} = {}) {
  const empty = {
    createdCount: 0,
    updatedCount: 0,
    linkedCount: 0,
    unlinkedCount: 0,
    logs: [],
    dirtyDomains: [],
  };
  if (!clientId || !UUID_RE.test(String(clientId))) return empty;
  const supabase = supabaseOverride || (isSupabaseConfigured() ? getSupabaseAdmin() : null);
  if (!supabase) return empty;

  const schema = await checkCommissionsSchemaStatus(supabase);
  if (!schema.schemaReady) return empty;

  const tenantKeyInfo = await loadTenantKeyInfo(clientId, { supabase }).catch(() => null);
  const clientConfig = normalizeClientCommissionsConfig(tenantKeyInfo?.key_info_extra?.commissions);
  if (!clientConfig.enabled) return empty;

  const cfm = clientConfig.crmFieldMappings || {};
  const hasCrmMappings = Boolean(cfm.commissionPayee || cfm.commissionRateOrAmount);
  const activeLeadRules = (clientConfig.leadSourceRules || []).filter((r) => r.enabled && r.leadSource);

  const { data: existingCommData, error: existingErr } = await supabase
    .from("pulse_job_commissions")
    .select(
      "id, client_id, client_name, job_id, retainer_series_id, tab_type, payee_type, employee_id, outgoing_item_id, payee_display_name, calc_basis, rate_pct, fixed_amount, payment_trigger, spread_months, spread_anchor, retainer_duration_mode, retainer_duration_months, source, crm_locked, crm_raw_payee, crm_raw_rate, crm_raw_terms"
    )
    .eq("client_id", clientId);
  if (existingErr) throw new Error(`Failed loading commissions for CRM reconcile: ${existingErr.message}`);
  const existingAgreements = existingCommData || [];

  const hasUnlinkedExisting = existingAgreements.some((a) => a.payee_type === "unlinked");
  if (!hasCrmMappings && activeLeadRules.length === 0 && !hasUnlinkedExisting) {
    return empty;
  }

  let syncCfg = null;
  if (hasCrmMappings) {
    try {
      syncCfg = await loadTenantConnectorConfig({ clientId, clientName }, { supabase });
    } catch {
      syncCfg = null;
    }
  }

  const [jobsRes, seriesRes, aliasRes, empRes, outgRes, crmDealsRes] = await Promise.all([
    fetchAllPagedRows(() =>
      supabase
        .from("pulse_jobs")
        .select("id, tab_type, customer_name, job_name, project_code, lead_source, job_type, uneven_split, retainer_series_id, copied_to_confirmed")
        .eq("client_id", clientId)
    ),
    supabase
      .from("pulse_retainer_series")
      .select("id, tab_type, customer_name, series_name, project_code")
      .eq("client_id", clientId),
    supabase
      .from("pulse_commission_payee_aliases")
      .select("id, alias_normalized, alias_raw, payee_type, employee_id, outgoing_item_id")
      .eq("client_id", clientId),
    supabase.from("pulse_employees").select("id, employee_name, end_date").eq("client_id", clientId),
    supabase
      .from("pulse_outgoing_items")
      .select("id, name, section, row_type")
      .eq("client_id", clientId)
      .eq("section", "contractor"),
    hasCrmMappings
      ? fetchAllPagedRows(() =>
          supabase
            .from("crm_deals_raw")
            .select("id, external_id, deal_name, company_name, project_code, lead_source, matched_job_id, raw_payload")
            .eq("client_id", clientId)
        )
      : Promise.resolve({ data: [] }),
  ]);

  const jobs = jobsRes.data || [];
  const seriesList = seriesRes.data || [];
  const aliases = aliasRes.data || [];
  const empRows = empRes.data || [];
  const contrRows = (outgRes.data || []).filter((c) => c?.row_type !== "header" && String(c?.name || "").trim());
  const crmDeals = crmDealsRes.data || [];

  const empById = new Map();
  const employeesByNorm = new Map();
  for (const e of empRows) {
    if (!e?.id) continue;
    empById.set(e.id, e);
    const k = normalizePayeeAliasKey(e.employee_name);
    if (!k) continue;
    const prev = employeesByNorm.get(k);
    if (!prev || (!e.end_date && prev.end_date)) {
      employeesByNorm.set(k, e);
    }
  }

  const contrById = new Map();
  const contractorsByNorm = new Map();
  for (const c of contrRows) {
    if (!c?.id) continue;
    contrById.set(c.id, c);
    const k = normalizePayeeAliasKey(c.name);
    if (k && !contractorsByNorm.has(k)) contractorsByNorm.set(k, c);
  }

  const aliasesByNorm = new Map();
  for (const al of aliases) {
    if (al?.alias_normalized) aliasesByNorm.set(al.alias_normalized, al);
  }

  const resolvePayee = (rawName) => {
    const clean = sanitizeJsonStringField(rawName || "").slice(0, 160);
    const norm = normalizePayeeAliasKey(clean);
    if (!norm) {
      return {
        payeeType: "unlinked",
        employeeId: null,
        outgoingItemId: null,
        payeeDisplayName: "Unassigned CRM payee",
      };
    }
    const alias = aliasesByNorm.get(norm);
    if (alias) {
      if (alias.payee_type === "employee" && alias.employee_id && empById.has(alias.employee_id)) {
        const emp = empById.get(alias.employee_id);
        return {
          payeeType: "employee",
          employeeId: emp.id,
          outgoingItemId: null,
          payeeDisplayName: String(emp.employee_name || clean).trim(),
        };
      }
      if (alias.payee_type === "contractor" && alias.outgoing_item_id && contrById.has(alias.outgoing_item_id)) {
        const contr = contrById.get(alias.outgoing_item_id);
        return {
          payeeType: "contractor",
          employeeId: null,
          outgoingItemId: contr.id,
          payeeDisplayName: String(contr.name || clean).trim(),
        };
      }
    }
    if (employeesByNorm.has(norm)) {
      const emp = employeesByNorm.get(norm);
      return {
        payeeType: "employee",
        employeeId: emp.id,
        outgoingItemId: null,
        payeeDisplayName: String(emp.employee_name || clean).trim(),
      };
    }
    if (contractorsByNorm.has(norm)) {
      const contr = contractorsByNorm.get(norm);
      return {
        payeeType: "contractor",
        employeeId: null,
        outgoingItemId: contr.id,
        payeeDisplayName: String(contr.name || clean).trim(),
      };
    }
    return {
      payeeType: "unlinked",
      employeeId: null,
      outgoingItemId: null,
      payeeDisplayName: clean,
    };
  };

  let createdCount = 0;
  let updatedCount = 0;
  let linkedCount = 0;
  const logs = [];

  // Pass 1: Self-heal any previously unlinked agreements if a matching employee/contractor/alias now exists
  for (const agr of existingAgreements) {
    if (agr.payee_type !== "unlinked") continue;
    const rawCandidate = agr.crm_raw_payee || agr.payee_display_name || "";
    const resolved = resolvePayee(rawCandidate);
    if (resolved.payeeType === "employee" || resolved.payeeType === "contractor") {
      if (!dryRun) {
        const { error: updErr } = await supabase
          .from("pulse_job_commissions")
          .update({
            payee_type: resolved.payeeType,
            employee_id: resolved.employeeId,
            outgoing_item_id: resolved.outgoingItemId,
            payee_display_name: resolved.payeeDisplayName,
          })
          .eq("client_id", clientId)
          .eq("id", agr.id);
        if (updErr) throw new Error(`Failed self-healing unlinked commission payee: ${updErr.message}`);
      }
      agr.payee_type = resolved.payeeType;
      agr.employee_id = resolved.employeeId;
      agr.outgoing_item_id = resolved.outgoingItemId;
      agr.payee_display_name = resolved.payeeDisplayName;
      linkedCount++;
      logs.push(`[Commissions] Linked payee '${rawCandidate}' -> ${resolved.payeeDisplayName} (${resolved.payeeType}).`);
    }
  }

  if (!hasCrmMappings && activeLeadRules.length === 0) {
    if (linkedCount > 0 && !dryRun) {
      const syncRes = await syncClientCommissionsBeforeRecalc(supabase, clientId, { clientName });
      return {
        createdCount: 0,
        updatedCount: 0,
        linkedCount,
        unlinkedCount: existingAgreements.filter((a) => a.payee_type === "unlinked").length,
        logs,
        dirtyDomains: syncRes.dirtyDomains || ["salaries", "outgoings"],
      };
    }
    return {
      ...empty,
      linkedCount,
      unlinkedCount: existingAgreements.filter((a) => a.payee_type === "unlinked").length,
      logs,
    };
  }

  // Index CRM deals
  const headerIndexMap = new Map();
  if (Array.isArray(syncCfg?.crm_raw_headers)) {
    syncCfg.crm_raw_headers.forEach((h, idx) => {
      const cleanH = String(h ?? "").trim().toLowerCase();
      if (cleanH && !headerIndexMap.has(cleanH)) headerIndexMap.set(cleanH, idx);
    });
  }

  const crmByMatchedJobId = new Map();
  const crmByProjectCode = new Map();
  const crmByNamePair = new Map();
  for (const cd of crmDeals) {
    if (cd?.matched_job_id) crmByMatchedJobId.set(cd.matched_job_id, cd);
    const codeKey = normText(cd?.project_code);
    if (codeKey && !crmByProjectCode.has(codeKey)) crmByProjectCode.set(codeKey, cd);
    const pairKey = normalizeCrmDealMatchKey_(cd?.company_name, cd?.deal_name);
    if (pairKey && !crmByNamePair.has(pairKey)) crmByNamePair.set(pairKey, cd);
  }

  // Group jobs by retainer series
  const jobsBySeriesId = new Map();
  for (const j of jobs) {
    if (j?.retainer_series_id) {
      if (!jobsBySeriesId.has(j.retainer_series_id)) jobsBySeriesId.set(j.retainer_series_id, []);
      jobsBySeriesId.get(j.retainer_series_id).push(j);
    }
  }

  // Canonical deal targets
  const dealTargets = [];
  const handledSeriesIds = new Set();
  for (const s of seriesList) {
    if (!s?.id) continue;
    handledSeriesIds.add(s.id);
    const serJobs = jobsBySeriesId.get(s.id) || [];
    const leadSource = serJobs.find((j) => String(j?.lead_source || "").trim())?.lead_source || "";
    dealTargets.push({
      jobId: null,
      retainerSeriesId: s.id,
      tabType: normText(s.tab_type) === "pipeline" ? "pipeline" : "confirmed",
      customerName: String(s.customer_name || "").trim(),
      jobName: String(s.series_name || "").trim(),
      projectCode: String(s.project_code || "").trim(),
      leadSource: String(leadSource || "").trim(),
      memberJobIds: serJobs.map((j) => j.id).filter(Boolean),
    });
  }
  for (const j of jobs) {
    if (!j?.id) continue;
    if (j.retainer_series_id && handledSeriesIds.has(j.retainer_series_id)) continue;
    const jTab = normText(j.tab_type) === "pipeline" ? "pipeline" : "confirmed";
    if (jTab === "pipeline" && isCopiedToConfirmedFlag(j.copied_to_confirmed)) continue;
    dealTargets.push({
      jobId: j.id,
      retainerSeriesId: null,
      tabType: jTab,
      customerName: String(j.customer_name || "").trim(),
      jobName: String(j.job_name || "").trim(),
      projectCode: String(j.project_code || "").trim(),
      leadSource: String(j.lead_source || "").trim(),
      memberJobIds: [j.id],
    });
  }

  const agreementsByDealKey = new Map();
  for (const agr of existingAgreements) {
    const dk = agr.retainer_series_id ? `series:${agr.retainer_series_id}` : `job:${agr.job_id || ""}`;
    if (!agreementsByDealKey.has(dk)) agreementsByDealKey.set(dk, []);
    agreementsByDealKey.get(dk).push(agr);
  }

  for (const deal of dealTargets) {
    const dk = deal.retainerSeriesId ? `series:${deal.retainerSeriesId}` : `job:${deal.jobId}`;
    const existingForDeal = agreementsByDealKey.get(dk) || [];

    // Find matching crm_deals_raw row
    let matchedCrm = null;
    for (const jid of deal.memberJobIds) {
      if (crmByMatchedJobId.has(jid)) {
        matchedCrm = crmByMatchedJobId.get(jid);
        break;
      }
    }
    if (!matchedCrm && deal.projectCode) {
      matchedCrm = crmByProjectCode.get(normText(deal.projectCode)) || null;
    }
    if (!matchedCrm) {
      const pk = normalizeCrmDealMatchKey_(deal.customerName, deal.jobName);
      if (pk) matchedCrm = crmByNamePair.get(pk) || null;
    }

    const effectiveLeadSource = String(deal.leadSource || matchedCrm?.lead_source || "").trim();
    const matchingLeadRules = effectiveLeadSource
      ? activeLeadRules.filter((r) => normalizePayeeAliasKey(r.leadSource) === normalizePayeeAliasKey(effectiveLeadSource))
      : [];

    const rawPayee = matchedCrm ? readCrmDealPayloadField_(matchedCrm, cfm.commissionPayee, headerIndexMap) : "";
    const rawRate = matchedCrm ? readCrmDealPayloadField_(matchedCrm, cfm.commissionRateOrAmount, headerIndexMap) : "";
    const rawTerms = matchedCrm ? readCrmDealPayloadField_(matchedCrm, cfm.commissionTerms, headerIndexMap) : "";

    const parsedRate =
      hasCrmMappings && matchedCrm
        ? parseCrmCommissionRateOrAmount(rawRate, {
            headerHint: cfm.commissionRateOrAmount,
            rawTerms,
          })
        : null;

    const desiredSpecs = [];

    if (parsedRate) {
      const parsedTerms = parseCrmCommissionTerms(rawTerms, clientConfig.defaultPaymentTrigger);
      let resolvedPayee;
      if (rawPayee) {
        resolvedPayee = resolvePayee(rawPayee);
      } else if (matchingLeadRules.length > 0) {
        const r = matchingLeadRules[0];
        if (r.payeeType === "employee" && r.employeeId && empById.has(r.employeeId)) {
          const emp = empById.get(r.employeeId);
          resolvedPayee = {
            payeeType: "employee",
            employeeId: emp.id,
            outgoingItemId: null,
            payeeDisplayName: String(emp.employee_name || r.payeeDisplayName || "").trim(),
          };
        } else if (r.payeeType === "contractor" && r.outgoingItemId && contrById.has(r.outgoingItemId)) {
          const contr = contrById.get(r.outgoingItemId);
          resolvedPayee = {
            payeeType: "contractor",
            employeeId: null,
            outgoingItemId: contr.id,
            payeeDisplayName: String(contr.name || r.payeeDisplayName || "").trim(),
          };
        } else {
          resolvedPayee = resolvePayee(r.payeeDisplayName);
        }
      } else {
        resolvedPayee = resolvePayee("");
      }

      desiredSpecs.push({
        client_id: clientId,
        client_name: clientName || tenantKeyInfo?.client_name || "",
        job_id: deal.jobId,
        retainer_series_id: deal.retainerSeriesId,
        tab_type: deal.tabType,
        payee_type: resolvedPayee.payeeType,
        employee_id: resolvedPayee.employeeId,
        outgoing_item_id: resolvedPayee.outgoingItemId,
        payee_display_name: resolvedPayee.payeeDisplayName,
        calc_basis: parsedRate.calcBasis,
        rate_pct: parsedRate.ratePct,
        fixed_amount: parsedRate.fixedAmount,
        payment_trigger: parsedTerms.paymentTrigger,
        spread_months: parsedTerms.spreadMonths,
        spread_anchor: parsedTerms.spreadAnchor,
        retainer_duration_mode: deal.retainerSeriesId ? parsedTerms.retainerDurationMode : "ongoing",
        retainer_duration_months: deal.retainerSeriesId ? parsedTerms.retainerDurationMonths : null,
        timing_override_mode: "inherit",
        source: "crm",
        crm_locked: false,
        crm_raw_payee: sanitizeJsonStringField(rawPayee).slice(0, 160),
        crm_raw_rate: sanitizeJsonStringField(rawRate).slice(0, 160),
        crm_raw_terms: sanitizeJsonStringField(rawTerms).slice(0, 240),
        notes: "",
      });
    } else if (matchingLeadRules.length > 0) {
      // Only apply lead-source rules if no manual or explicit CRM agreement exists on the deal
      const hasHigherPriorityAgr = existingForDeal.some(
        (a) => a.source === "manual" || a.source === "crm" || Boolean(a.crm_locked)
      );
      if (!hasHigherPriorityAgr) {
        for (const r of matchingLeadRules) {
          const hasRate = r.calcBasis === "fixed_amount" ? r.fixedAmount > 0 : r.ratePct > 0;
          if (!hasRate) continue;
          let resolvedPayee = null;
          if (r.payeeType === "employee" && r.employeeId && empById.has(r.employeeId)) {
            const emp = empById.get(r.employeeId);
            resolvedPayee = {
              payeeType: "employee",
              employeeId: emp.id,
              outgoingItemId: null,
              payeeDisplayName: String(emp.employee_name || r.payeeDisplayName || "").trim(),
            };
          } else if (r.payeeType === "contractor" && r.outgoingItemId && contrById.has(r.outgoingItemId)) {
            const contr = contrById.get(r.outgoingItemId);
            resolvedPayee = {
              payeeType: "contractor",
              employeeId: null,
              outgoingItemId: contr.id,
              payeeDisplayName: String(contr.name || r.payeeDisplayName || "").trim(),
            };
          } else {
            resolvedPayee = resolvePayee(r.payeeDisplayName);
          }

          desiredSpecs.push({
            client_id: clientId,
            client_name: clientName || tenantKeyInfo?.client_name || "",
            job_id: deal.jobId,
            retainer_series_id: deal.retainerSeriesId,
            tab_type: deal.tabType,
            payee_type: resolvedPayee.payeeType,
            employee_id: resolvedPayee.employeeId,
            outgoing_item_id: resolvedPayee.outgoingItemId,
            payee_display_name: resolvedPayee.payeeDisplayName,
            calc_basis: r.calcBasis,
            rate_pct: r.ratePct,
            fixed_amount: r.fixedAmount,
            payment_trigger: r.paymentTrigger,
            spread_months: r.spreadMonths,
            spread_anchor: r.spreadAnchor,
            retainer_duration_mode: deal.retainerSeriesId ? r.retainerDurationMode : "ongoing",
            retainer_duration_months: deal.retainerSeriesId ? r.retainerDurationMonths : null,
            timing_override_mode: "inherit",
            source: "lead_source_rule",
            crm_locked: false,
            crm_raw_payee: sanitizeJsonStringField(resolvedPayee.payeeDisplayName).slice(0, 160),
            crm_raw_rate: "",
            crm_raw_terms: sanitizeJsonStringField(`Lead source: ${r.leadSource}`).slice(0, 240),
            notes: "",
          });
        }
      }
    }

    for (const desired of desiredSpecs) {
      if (desired.source === "crm") {
        const existingAuto = existingForDeal.find(
          (a) => a.source === "crm" || a.source === "lead_source_rule"
        );
        if (existingAuto) {
          if (existingAuto.crm_locked) continue;
          if (!crmAgreementFieldsDiffer_(existingAuto, desired)) continue;
          if (!dryRun) {
            const { error: updErr } = await supabase
              .from("pulse_job_commissions")
              .update(desired)
              .eq("client_id", clientId)
              .eq("id", existingAuto.id);
            if (updErr) throw new Error(`Failed updating CRM commission agreement: ${updErr.message}`);
          }
          Object.assign(existingAuto, desired);
          updatedCount++;
          logs.push(
            `[Commissions] Updated CRM commission on ${deal.customerName || "Client"} — ${deal.jobName || "Job"} (${desired.payee_display_name}).`
          );
          continue;
        }
        // Skip inserting if manual agreement already exists for the exact same resolved payee
        const duplicateManual = existingForDeal.find(
          (a) =>
            a.source === "manual" &&
            ((desired.employee_id && a.employee_id === desired.employee_id) ||
              (desired.outgoing_item_id && a.outgoing_item_id === desired.outgoing_item_id))
        );
        if (duplicateManual) continue;
      } else if (desired.source === "lead_source_rule") {
        const existingRule = existingForDeal.find(
          (a) =>
            a.source === "lead_source_rule" &&
            ((desired.employee_id && a.employee_id === desired.employee_id) ||
              (desired.outgoing_item_id && a.outgoing_item_id === desired.outgoing_item_id) ||
              normalizePayeeAliasKey(a.payee_display_name) === normalizePayeeAliasKey(desired.payee_display_name))
        );
        if (existingRule) {
          if (existingRule.crm_locked) continue;
          if (!crmAgreementFieldsDiffer_(existingRule, desired)) continue;
          if (!dryRun) {
            const { error: updErr } = await supabase
              .from("pulse_job_commissions")
              .update(desired)
              .eq("client_id", clientId)
              .eq("id", existingRule.id);
            if (updErr) throw new Error(`Failed updating lead-source commission: ${updErr.message}`);
          }
          Object.assign(existingRule, desired);
          updatedCount++;
          logs.push(
            `[Commissions] Updated lead-source rule commission on ${deal.customerName || "Client"} — ${deal.jobName || "Job"} (${desired.payee_display_name}).`
          );
          continue;
        }
      }

      if (!dryRun) {
        const { data: inserted, error: insErr } = await supabase
          .from("pulse_job_commissions")
          .insert(desired)
          .select("id")
          .single();
        if (insErr) throw new Error(`Failed creating CRM commission agreement: ${insErr.message}`);
        existingForDeal.push({ ...desired, id: inserted?.id });
      }
      createdCount++;
      logs.push(
        `[Commissions] Attached ${desired.source === "crm" ? "CRM" : "lead-source"} commission on ${deal.customerName || "Client"} — ${deal.jobName || "Job"} (${desired.payee_display_name}${desired.payee_type === "unlinked" ? " — unlinked" : ""}).`
      );
    }
  }

  let dirtyDomains = [];
  if (!dryRun && (createdCount > 0 || updatedCount > 0 || linkedCount > 0)) {
    const syncRes = await syncClientCommissionsBeforeRecalc(supabase, clientId, { clientName });
    dirtyDomains = syncRes.dirtyDomains || ["salaries", "outgoings"];
  }

  const unlinkedCount = existingAgreements.filter((a) => a.payee_type === "unlinked").length;
  return {
    createdCount,
    updatedCount,
    linkedCount,
    unlinkedCount,
    logs,
    dirtyDomains,
  };
}
