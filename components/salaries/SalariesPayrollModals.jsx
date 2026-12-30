import { useMobileVisualViewport, scrollFieldIntoViewOnMobile, getSafeAreaOverlayPadding } from "../../hooks/useMobileVisualViewport";
import React, { useState, useEffect, useMemo, useRef } from "react";
import Spinner from "../Spinner";
import FormulaOverrideConfirmModal from "../FormulaOverrideConfirmModal";
import { useModalEscape } from "../../hooks/useModalEscape";
import { handleAlwaysRenderedGridKeyDown } from "../../utils/spreadsheetNav";
import { parseSalaryNum, formatSignedCurrency } from "../../utils/salariesPeriodUtils";
import { sanitizeSpreadsheetTerms, parseLocaleNumberInput } from "../../utils/helpers";
import { toast } from "../../utils/toastManager";

export const ACTUAL_FIELD_LABELS = ["Salary", "Ee NICs", "Er NICs", "Stud. loan", "Ee pens.", "Er pens.", "PAYE"];

export const getEmpKey = (emp, idx = 0) =>
  emp?.employeeUuid || (emp?.sheetRow ? `row_${emp.sheetRow}` : `idx_${emp?.employeeIndex ?? emp?.index ?? idx}`);

/**
 * Clears a single employee-month forecast override via /api/portal/salaries or /api/pma/salaries.
 */
export async function resetSalaryForecastOverrideRequest({ clientId, clientName, employeeAmount, month, surface = "pma" }) {
  const endpoint = surface === "portal" ? "/api/portal/salaries" : "/api/pma/salaries";
  const res = await fetch(endpoint, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({
      action: "save_forecast_override",
      clientId,
      clientName,
      sheetRow: employeeAmount?.sheetRow ?? null,
      employeeUuid: employeeAmount?.employeeUuid || null,
      monthKey: month?.isoMonth,
      clear: true,
    }),
  });
  const json = await res.json().catch(() => ({}));
  if (!res.ok || !json?.success) {
    throw new Error(json?.error || "Failed to reset forecast override.");
  }
  return json;
}

const formatEditableAmount = (rawVal) => {
  const n = parseSalaryNum(rawVal);
  const rounded = Math.round(n * 100) / 100;
  return rounded === 0 ? "0" : rounded.toFixed(2);
};

const parseActualInput = (rawStr, thousandsSeparator = ",") => {
  if (rawStr === null || rawStr === undefined) return { ok: true, value: 0 };
  const s = String(rawStr).trim();
  if (!s) return { ok: true, value: 0 };
  if (/^\s*=/.test(s)) return { ok: false, error: "Formulas are not allowed" };
  const n = parseLocaleNumberInput(s, thousandsSeparator);
  if (!Number.isFinite(n) || Math.abs(n) > 10_000_000) {
    return { ok: false, error: "Enter a valid number" };
  }
  const rounded = Math.round(n * 100) / 100;
  return { ok: true, value: rounded === 0 ? 0 : rounded };
};

const getCurrentCalendarYm = () => {
  const now = new Date();
  return `${now.getFullYear()}-${String(now.getMonth() + 1).padStart(2, "0")}`;
};

const hasMonthAmounts = (ea) => {
  if (!ea?.name || !String(ea.name).trim()) return false;
  if (ea.isForecastOverride) return true;
  return (
    parseSalaryNum(ea.salary) !== 0 ||
    parseSalaryNum(ea.eeNic) !== 0 ||
    parseSalaryNum(ea.erNic) !== 0 ||
    parseSalaryNum(ea.studentLoan) !== 0 ||
    parseSalaryNum(ea.eePension) !== 0 ||
    parseSalaryNum(ea.erPension) !== 0 ||
    parseSalaryNum(ea.paye) !== 0
  );
};

/**
 * Hosts PayrollActualsModal, ForecastSalaryOverrideModal, CopySalaryMonthModal,
 * MonthPayrollSummaryPopover, and FormulaOverrideConfirmModal for Admin & ClientManager.
 */
export default function SalariesPayrollModals({
  clientId = "",
  clientName = "",
  salariesData = null,
  currencySymbol = "£",
  thousandsSeparator = ",",
  isSysAdmin = false,
  surface = "pma",
  canManagePayroll = false,
  actualsConfig = null, // { month, focusEmployee }
  forecastConfig = null, // { month, employee }
  copyMonthOpen = false,
  monthSummaryConfig = null, // { month }
  onCloseActuals,
  onCloseForecast,
  onCloseCopyMonth,
  onCloseMonthSummary,
  onOpenActualsFromSummary,
  onOpenCopyMonthFromSummary,
  onOpenTempAdjustments,
  onOpenOneOffBonuses,
  onSaved,
}) {
  const salariesApiUrl = surface === "portal" ? "/api/portal/salaries" : "/api/pma/salaries";
  const adjustmentsApiUrl = surface === "portal" ? "/api/portal/salaries" : "/api/pma/salary-adjustments";
  const anyModalOpen = Boolean(actualsConfig || forecastConfig || copyMonthOpen || monthSummaryConfig);
  const mobileViewport = useMobileVisualViewport(anyModalOpen);
  const allMonths = useMemo(() => salariesData?.months || [], [salariesData?.months]);
  const [formulaOverridePrompt, setFormulaOverridePrompt] = useState(null);

  // ── 1. Payroll Actuals Batch Draft ────────────────────────────────────────
  const [draftActuals, setDraftActuals] = useState(null);
  const [savingActuals, setSavingActuals] = useState(false);
  const [actualsError, setActualsError] = useState("");
  const actualsInputRefs = useRef({});

  useEffect(() => {
    if (!actualsConfig?.month) {
      setDraftActuals(null);
      setActualsError("");
      return;
    }
    const m = actualsConfig.month;
    const focusEmp = actualsConfig.focusEmployee || null;
    const focusKey = focusEmp ? getEmpKey(focusEmp, focusEmp.employeeIndex) : null;
    const populated = (m.employeeAmounts || []).filter((ea) => ea?.name && ea.name.trim() !== "");
    const rows = [];
    for (const ea of populated) {
      const rowKey = getEmpKey(ea, ea.employeeIndex);
      if (!hasMonthAmounts(ea) && !ea.isActual && rowKey !== focusKey) continue;
      const initialValues = [ea.salary, ea.eeNic, ea.erNic, ea.studentLoan, ea.eePension, ea.erPension, ea.paye].map(
        formatEditableAmount
      );
      rows.push({
        rowKey,
        employeeUuid: ea.employeeUuid || null,
        sheetRow: ea.sheetRow ?? null,
        employeeIndex: ea.employeeIndex,
        name: ea.name,
        wasActual: Boolean(ea.isActual),
        wasForecastOverride: Boolean(ea.isForecastOverride),
        wasAdded: false,
        initialValues,
        values: [...initialValues],
        isDirty: false,
        isCleared: false,
      });
    }
    const isoMonth = m.isoMonth || "";
    const isFutureMonth = Boolean(isoMonth && isoMonth > getCurrentCalendarYm() && !m.isActualMonth);
    setActualsError("");
    setDraftActuals({
      month: m,
      monthLabel: m.label,
      isoMonth,
      colStartLetter: m.colStartLetter || "",
      isFutureMonth,
      focusRowKey: focusKey,
      addEmployeeKey: "",
      rows,
    });
  }, [actualsConfig]);

  useEffect(() => {
    if (!draftActuals?.focusRowKey) return;
    const el = actualsInputRefs.current[`${draftActuals.focusRowKey}:0`];
    if (el && typeof el.focus === "function") {
      setTimeout(() => {
        el.focus();
        el.select?.();
      }, 30);
    }
  }, [draftActuals?.focusRowKey]);

  const actualsDirty = Boolean(draftActuals?.rows?.some((r) => r.isCleared || r.isDirty || r.wasAdded));
  useModalEscape(Boolean(draftActuals), () => onCloseActuals?.(), {
    isSaving: savingActuals,
    hasUnsavedChanges: actualsDirty,
  });

  const handleSaveActualsBatch = async (confirmFormulaOverride = false) => {
    if (!canManagePayroll || !draftActuals || !clientName) return;
    const dirtyRows = (draftActuals.rows || []).filter((r) => r.isCleared || r.isDirty || r.wasAdded);
    if (dirtyRows.length === 0) return;

    const entries = [];
    for (const row of dirtyRows) {
      if (row.isCleared) {
        entries.push({
          ...(row.employeeUuid ? { employeeUuid: row.employeeUuid } : {}),
          ...(row.sheetRow ? { sheetRow: row.sheetRow } : {}),
          employeeName: row.name,
          clear: true,
        });
        continue;
      }
      const parsedAmounts = [];
      for (let i = 0; i < 7; i += 1) {
        const res = parseActualInput(row.values[i], thousandsSeparator);
        if (!res.ok) {
          setActualsError(`${row.name} — ${ACTUAL_FIELD_LABELS[i]}: ${res.error}.`);
          return;
        }
        parsedAmounts.push(res.value);
      }
      entries.push({
        ...(row.employeeUuid ? { employeeUuid: row.employeeUuid } : {}),
        ...(row.sheetRow ? { sheetRow: row.sheetRow } : {}),
        employeeName: row.name,
        amounts: parsedAmounts,
      });
    }

    setSavingActuals(true);
    setActualsError("");
    try {
      const res = await fetch(salariesApiUrl, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          action: "save_actuals_batch",
          clientName,
          clientId,
          ...(draftActuals.isoMonth ? { monthKey: draftActuals.isoMonth } : {}),
          ...(draftActuals.colStartLetter ? { colLetterStart: draftActuals.colStartLetter } : {}),
          monthLabel: draftActuals.monthLabel,
          entries,
          ...(confirmFormulaOverride === true ? { confirmFormulaOverride: true } : {}),
        }),
      });
      const data = await res.json().catch(() => ({}));
      if (data?.requiresFormulaOverride && confirmFormulaOverride !== true) {
        setFormulaOverridePrompt({
          conflicts: data.formulaConflicts || [],
          message: isSysAdmin ? (data.error || "") : sanitizeSpreadsheetTerms(data.error || ""),
          onConfirmAction: () => handleSaveActualsBatch(true),
        });
        return;
      }
      if (!res.ok || !data?.success) {
        throw new Error(data?.error || "Failed to save salary actuals");
      }
      const updatedCount = Number(data.updatedCount || 0);
      const clearedCount = Number(data.clearedCount || 0);
      if (clearedCount > 0 && updatedCount === 0) {
        toast(`Cleared actuals for ${clearedCount} employee${clearedCount === 1 ? "" : "s"} in ${draftActuals.monthLabel}.`, "success");
      } else if (clearedCount > 0) {
        toast(`Updated ${updatedCount} and cleared ${clearedCount} employee actuals for ${draftActuals.monthLabel}.`, "success");
      } else {
        toast(`Updated salary actuals for ${updatedCount} employee${updatedCount === 1 ? "" : "s"} in ${draftActuals.monthLabel}.`, "success");
      }
      onCloseActuals?.();
      onSaved?.();
    } catch (err) {
      const msg = err?.message || "Failed to save salary actuals";
      setActualsError(isSysAdmin ? msg : sanitizeSpreadsheetTerms(msg));
    } finally {
      setSavingActuals(false);
    }
  };

  // ── 2. Forecast Override Draft ────────────────────────────────────────────
  const [forecastDraft, setForecastDraft] = useState(null);
  const [savingForecast, setSavingForecast] = useState(false);
  const [forecastError, setForecastError] = useState("");

  useEffect(() => {
    if (!forecastConfig?.month || !forecastConfig?.employee) {
      setForecastDraft(null);
      setForecastError("");
      return;
    }
    const { month, employee } = forecastConfig;
    const mIdx = Math.max(0, allMonths.findIndex((m) => m.isoMonth === month.isoMonth));
    const seedVal = formatEditableAmount(employee.salary);
    setForecastError("");
    setForecastDraft({
      employee,
      month,
      monthIndex: mIdx,
      endMonthIndex: mIdx,
      monthLabel: month.label,
      isoMonth: month.isoMonth || "",
      initialSalary: seedVal,
      salaryInput: seedVal,
      applyScope: "single",
    });
  }, [forecastConfig, allMonths]);

  useModalEscape(Boolean(forecastDraft), () => onCloseForecast?.(), {
    isSaving: savingForecast,
    hasUnsavedChanges: Boolean(
      forecastDraft &&
        (forecastDraft.salaryInput !== forecastDraft.initialSalary || forecastDraft.applyScope !== "single")
    ),
  });

  const resolveForecastKeys = (draft) => {
    if (!draft) return [];
    const startIdx = Math.max(0, Number(draft.monthIndex ?? 0));
    if (draft.applyScope === "range") {
      const endIdx = Math.max(startIdx, Math.min(allMonths.length - 1, Number(draft.endMonthIndex ?? startIdx)));
      return allMonths.slice(startIdx, endIdx + 1).map((m) => m.isoMonth).filter(Boolean);
    }
    if (draft.applyScope === "onwards") {
      return allMonths.slice(startIdx).map((m) => m.isoMonth).filter(Boolean);
    }
    return draft.isoMonth ? [draft.isoMonth] : [];
  };

  const handleSaveForecastOverride = async ({ clear = false } = {}) => {
    if (!canManagePayroll || !forecastDraft?.employee || !clientName) return;
    const emp = forecastDraft.employee;
    const monthKeys = resolveForecastKeys(forecastDraft);
    if (monthKeys.length === 0) {
      setForecastError("Could not determine the selected month(s).");
      return;
    }
    setSavingForecast(true);
    setForecastError("");
    let salaryAmountPayload = undefined;
    if (!clear) {
      const parsedAmt = parseLocaleNumberInput(forecastDraft.salaryInput, thousandsSeparator);
      if (!Number.isFinite(parsedAmt) || parsedAmt < 0) {
        setSavingForecast(false);
        setForecastError("Please enter a valid non-negative salary amount.");
        return;
      }
      salaryAmountPayload = Math.round(parsedAmt * 100) / 100;
    }
    try {
      const res = await fetch(salariesApiUrl, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          action: "save_forecast_override",
          clientName,
          clientId,
          ...(emp.sheetRow != null ? { sheetRow: emp.sheetRow } : {}),
          ...(emp.employeeUuid ? { employeeUuid: emp.employeeUuid } : {}),
          employeeName: emp.name || "",
          monthKeys,
          ...(clear ? { clear: true } : { salaryAmount: salaryAmountPayload }),
        }),
      });
      const data = await res.json().catch(() => ({}));
      if (!res.ok || !data?.success) {
        throw new Error(data?.error || "Failed to update salary forecast");
      }
      const updatedCount = Array.isArray(data.updatedMonths) ? data.updatedMonths.length : monthKeys.length;
      toast(
        clear
          ? `Reset salary forecast for ${emp.name} across ${updatedCount} month${updatedCount === 1 ? "" : "s"}.`
          : `Updated salary forecast for ${emp.name} across ${updatedCount} month${updatedCount === 1 ? "" : "s"}.`,
        "success"
      );
      onCloseForecast?.();
      onSaved?.();
    } catch (err) {
      const msg = err?.message || "Failed to update salary forecast";
      setForecastError(isSysAdmin ? msg : sanitizeSpreadsheetTerms(msg));
    } finally {
      setSavingForecast(false);
    }
  };

  // ── 3. Copy Salary Month Draft ────────────────────────────────────────────
  const [copyDraft, setCopyDraft] = useState(null);
  const [copyingMonth, setCopyingMonth] = useState(false);
  const [copyError, setCopyError] = useState("");
  const copyBaselineRef = useRef("");

  useEffect(() => {
    if (!copyMonthOpen) {
      setCopyDraft(null);
      setCopyError("");
      return;
    }
    const selectable = allMonths.filter((m) => Boolean(m?.isoMonth));
    if (selectable.length < 2) return;
    const latestActual = [...selectable].reverse().find((m) => (m.employeeAmounts || []).some((ea) => ea.isActual));
    const defaultSource = latestActual?.isoMonth || selectable[0].isoMonth;
    const srcIdx = selectable.findIndex((m) => m.isoMonth === defaultSource);
    const defaultTarget =
      selectable[srcIdx + 1]?.isoMonth || selectable.find((m) => m.isoMonth !== defaultSource)?.isoMonth || "";
    const init = {
      sourceMonthKey: defaultSource,
      targetMonthKey: defaultTarget,
      clearTargetOnlyEmployees: false,
    };
    copyBaselineRef.current = JSON.stringify(init);
    setCopyError("");
    setCopyDraft(init);
  }, [copyMonthOpen, allMonths]);

  useModalEscape(Boolean(copyDraft), () => onCloseCopyMonth?.(), {
    isSaving: copyingMonth,
    hasUnsavedChanges: Boolean(copyDraft && JSON.stringify(copyDraft) !== copyBaselineRef.current),
  });

  const handleCopyMonthSubmit = async (confirmFormulaOverride = false) => {
    if (!canManagePayroll || !copyDraft || copyingMonth || !clientName) return;
    const { sourceMonthKey, targetMonthKey, clearTargetOnlyEmployees } = copyDraft;
    if (!sourceMonthKey || !targetMonthKey || sourceMonthKey === targetMonthKey) {
      setCopyError("Please choose two different months.");
      return;
    }
    const srcObj = allMonths.find((m) => m?.isoMonth === sourceMonthKey);
    const tgtObj = allMonths.find((m) => m?.isoMonth === targetMonthKey);
    setCopyingMonth(true);
    setCopyError("");
    try {
      const res = await fetch(salariesApiUrl, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          action: "copy_salary_month",
          clientName,
          clientId,
          sourceMonthKey,
          targetMonthKey,
          sourceLabel: srcObj?.label || sourceMonthKey,
          targetLabel: tgtObj?.label || targetMonthKey,
          clearTargetOnlyEmployees: Boolean(clearTargetOnlyEmployees),
          ...(confirmFormulaOverride === true ? { confirmFormulaOverride: true } : {}),
        }),
      });
      const data = await res.json().catch(() => ({}));
      if (data?.requiresFormulaOverride && confirmFormulaOverride !== true) {
        setFormulaOverridePrompt({
          conflicts: data.formulaConflicts || [],
          message: isSysAdmin ? (data.error || "") : sanitizeSpreadsheetTerms(data.error || ""),
          onConfirmAction: () => handleCopyMonthSubmit(true),
        });
        return;
      }
      if (!res.ok || !data?.success) {
        throw new Error(data?.error || "Failed to copy salary month");
      }
      toast(
        data.message || `Copied salary figures from ${srcObj?.label || sourceMonthKey} to ${tgtObj?.label || targetMonthKey}.`,
        "success"
      );
      onCloseCopyMonth?.();
      onSaved?.();
    } catch (err) {
      const msg = err?.message || "Failed to copy salary month";
      setCopyError(isSysAdmin ? msg : sanitizeSpreadsheetTerms(msg));
    } finally {
      setCopyingMonth(false);
    }
  };

  // ── 4. Month Payroll Summary Popover (EA / Stat Recovery / Profit Share) ───
  const [eaEditorOpen, setEaEditorOpen] = useState(false);
  const [eaInput, setEaInput] = useState("");
  const [eaSaving, setEaSaving] = useState(false);
  const [eaOpeningEditorOpen, setEaOpeningEditorOpen] = useState(false);
  const [eaOpeningInput, setEaOpeningInput] = useState("");
  const [statRecovEditorOpen, setStatRecovEditorOpen] = useState(false);
  const [statRecovInput, setStatRecovInput] = useState("");
  const [statRecovSaving, setStatRecovSaving] = useState(false);
  const [psInput, setPsInput] = useState("");
  const [psSaving, setPsSaving] = useState(false);
  const [summaryError, setSummaryError] = useState("");

  useEffect(() => {
    setEaEditorOpen(false);
    setEaOpeningEditorOpen(false);
    setStatRecovEditorOpen(false);
    setSummaryError("");
    const m = monthSummaryConfig?.month;
    if (m?.profitShare) {
      const relSeed = Number(m.profitShare.releasedInMonth);
      const sugSeed = Number(m.profitShare.suggestedReleaseAmount);
      setPsInput(
        Number.isFinite(relSeed) && relSeed > 0
          ? (Math.round(relSeed * 100) / 100).toFixed(2)
          : Number.isFinite(sugSeed) && sugSeed > 0
            ? (Math.round(sugSeed * 100) / 100).toFixed(2)
            : ""
      );
    } else {
      setPsInput("");
    }
  }, [monthSummaryConfig]);

  useModalEscape(Boolean(monthSummaryConfig?.month), () => onCloseMonthSummary?.(), {
    isSaving: eaSaving || statRecovSaving || psSaving,
  });

  const submitEaActual = async ({ clear = false } = {}) => {
    const m = monthSummaryConfig?.month;
    if (!canManagePayroll || !m?.isoMonth) return;
    setSummaryError("");
    let parsedAmt = 0;
    if (!clear) {
      const parsed = parseLocaleNumberInput(eaInput, thousandsSeparator);
      parsedAmt = parsed;
      if (String(eaInput || "").trim() === "" || !Number.isFinite(parsedAmt) || parsedAmt < 0 || parsedAmt > 100_000) {
        setSummaryError("Enter an Employment Allowance amount between 0 and 100,000.");
        return;
      }
    }
    setEaSaving(true);
    try {
      const res = await fetch(salariesApiUrl, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          action: "save_ea_actual",
          clientId,
          clientName,
          monthKey: m.isoMonth,
          amount: parsedAmt,
          source: "manual",
          clear: Boolean(clear),
        }),
      });
      const json = await res.json().catch(() => ({}));
      if (!res.ok || !json?.success) throw new Error(json?.error || "Failed to update Employment Allowance actual.");
      toast(clear ? "Reverted Employment Allowance to modelled calculation." : `Saved ${formatSignedCurrency(json.amount, currencySymbol)} Employment Allowance actual.`, "success");
      setEaEditorOpen(false);
      onSaved?.();
    } catch (err) {
      const msg = err?.message || "Failed to update Employment Allowance.";
      setSummaryError(isSysAdmin ? msg : sanitizeSpreadsheetTerms(msg));
    } finally {
      setEaSaving(false);
    }
  };

  const submitEaOpeningBalance = async ({ clear = false } = {}) => {
    if (!canManagePayroll) return;
    setSummaryError("");
    let parsedAmt = null;
    if (!clear) {
      const parsed = parseLocaleNumberInput(eaOpeningInput, thousandsSeparator);
      parsedAmt = parsed;
      if (String(eaOpeningInput || "").trim() === "" || !Number.isFinite(parsedAmt) || parsedAmt < 0 || parsedAmt > 100_000) {
        setSummaryError("Enter an opening Employment Allowance balance between 0 and 100,000.");
        return;
      }
    }
    setEaSaving(true);
    try {
      const res = await fetch(salariesApiUrl, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          action: "save_ea_opening_balance",
          clientId,
          clientName,
          amount: clear ? null : parsedAmt,
          clear: Boolean(clear),
        }),
      });
      const json = await res.json().catch(() => ({}));
      if (!res.ok || !json?.success) throw new Error(json?.error || "Failed to update Employment Allowance opening balance.");
      toast(clear ? "Cleared Employment Allowance opening balance." : "Saved Employment Allowance opening balance.", "success");
      setEaOpeningEditorOpen(false);
      onSaved?.();
    } catch (err) {
      const msg = err?.message || "Failed to update opening balance.";
      setSummaryError(isSysAdmin ? msg : sanitizeSpreadsheetTerms(msg));
    } finally {
      setEaSaving(false);
    }
  };

  const submitStatRecovActual = async ({ clear = false } = {}) => {
    const m = monthSummaryConfig?.month;
    if (!canManagePayroll || !m?.isoMonth) return;
    setSummaryError("");
    let parsedAmt = 0;
    if (!clear) {
      const parsed = parseLocaleNumberInput(statRecovInput, thousandsSeparator);
      parsedAmt = parsed;
      if (String(statRecovInput || "").trim() === "" || !Number.isFinite(parsedAmt) || parsedAmt < 0 || parsedAmt > 1_000_000) {
        setSummaryError("Enter a statutory pay recovery amount between 0 and 1,000,000.");
        return;
      }
    }
    setStatRecovSaving(true);
    try {
      const res = await fetch(adjustmentsApiUrl, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          action: "save_statutory_recovery_actual",
          clientId,
          clientName,
          monthKey: m.isoMonth,
          amount: parsedAmt,
          source: "manual",
          clear: Boolean(clear),
        }),
      });
      const json = await res.json().catch(() => ({}));
      if (!res.ok || !json?.success) throw new Error(json?.error || "Failed to update statutory recovery actual.");
      toast(clear ? "Reverted statutory pay recovery to modelled recovery." : `Saved ${formatSignedCurrency(json.amount, currencySymbol)} statutory pay recovery actual.`, "success");
      setStatRecovEditorOpen(false);
      onSaved?.();
    } catch (err) {
      const msg = err?.message || "Failed to update statutory recovery.";
      setSummaryError(isSysAdmin ? msg : sanitizeSpreadsheetTerms(msg));
    } finally {
      setStatRecovSaving(false);
    }
  };

  const submitPsRelease = async ({ clear = false } = {}) => {
    const m = monthSummaryConfig?.month;
    if (!canManagePayroll || !m?.isoMonth) return;
    setSummaryError("");
    let parsedAmt = 0;
    if (!clear) {
      const parsed = parseLocaleNumberInput(psInput, thousandsSeparator);
      parsedAmt = parsed;
      if (!String(psInput || "").trim() || !Number.isFinite(parsedAmt) || parsedAmt < 0 || parsedAmt > 10_000_000) {
        setSummaryError("Enter a valid profit share release amount.");
        return;
      }
    }
    setPsSaving(true);
    try {
      const res = await fetch(salariesApiUrl, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          action: "save_profit_share_release",
          clientId,
          clientName,
          monthKey: m.isoMonth,
          amount: parsedAmt,
          clear: Boolean(clear),
        }),
      });
      const json = await res.json().catch(() => ({}));
      if (!res.ok || !json?.success) throw new Error(json?.error || "Failed to update profit share release.");
      toast(clear ? "Cleared profit share accrual release." : `Saved ${formatSignedCurrency(json.amount, currencySymbol)} profit share release.`, "success");
      onSaved?.();
    } catch (err) {
      const msg = err?.message || "Failed to update profit share release.";
      setSummaryError(isSysAdmin ? msg : sanitizeSpreadsheetTerms(msg));
    } finally {
      setPsSaving(false);
    }
  };

  const updateActualRowInDraft = (rowKey, updater) => {
    setActualsError("");
    setDraftActuals((prev) =>
      prev ? { ...prev, rows: prev.rows.map((r) => (r.rowKey === rowKey ? updater(r) : r)) } : prev
    );
  };

  return (
    <>
      {/* ── MODAL: EDIT MONTHLY ACTUALS ── */}
      {draftActuals && (() => {
        const draftRows = draftActuals.rows || [];
        const activeDraftKeys = new Set(draftRows.map((r) => r.rowKey));
        const availableToAdd = (draftActuals.month?.employeeAmounts || [])
          .filter((ea) => ea?.name && ea.name.trim() !== "")
          .filter((ea) => !activeDraftKeys.has(getEmpKey(ea, ea.employeeIndex)));

        const colSums = [0, 0, 0, 0, 0, 0, 0];
        let totalNetPay = 0;
        let hasInvalidInputs = false;
        let dirtyUpdateCount = 0;
        let dirtyClearCount = 0;

        for (const r of draftRows) {
          if (r.isCleared) {
            dirtyClearCount += 1;
            continue;
          }
          if (r.isDirty || r.wasAdded) dirtyUpdateCount += 1;
          const rowNums = [0, 0, 0, 0, 0, 0, 0];
          for (let i = 0; i < 7; i += 1) {
            const p = parseActualInput(r.values[i], thousandsSeparator);
            if (!p.ok) {
              if (r.isDirty || r.wasAdded) hasInvalidInputs = true;
            } else {
              rowNums[i] = p.value;
              colSums[i] += p.value;
            }
          }
          totalNetPay += rowNums[0] - rowNums[1] - rowNums[3] - rowNums[4] - rowNums[6];
        }

        const totalDirtyCount = dirtyUpdateCount + dirtyClearCount;
        const clearableActualRows = draftRows.filter((r) => r.wasActual);
        const unclearedActualCount = clearableActualRows.filter((r) => !r.isCleared).length;
        const employerCost = colSums[0] + colSums[2] + colSums[5];
        const dueToHmrc = colSums[1] + colSums[2] + colSums[3] + colSums[6];
        const totalPension = colSums[4] + colSums[5];

        return (
          <div
            style={{ position: "fixed",
        inset: 0,
        overscrollBehavior: "contain",
        ...(mobileViewport ? { top: `${mobileViewport.offsetTop}px`, height: `${mobileViewport.height}px`, bottom: "auto" } : {}),
        background: "rgba(15, 23, 42, 0.5)", display: "flex", alignItems: "center", justifyContent: "center", zIndex: 1050, padding: getSafeAreaOverlayPadding(mobileViewport, 8, 16), boxSizing: "border-box" }}
            onClick={() => !savingActuals && onCloseActuals?.()}
          >
            <div
              role="dialog"
              aria-modal="true"
              aria-labelledby="edit-actuals-modal-title"
              style={{ background: "#ffffff", borderRadius: "10px", boxShadow: "0 20px 45px rgba(15, 23, 42, 0.25)", border: "1px solid #cbd5e1", width: "min(96vw, 1120px)", maxHeight: mobileViewport ? "100%" : "min(88vh, 100%)", display: "flex", flexDirection: "column", overflow: "hidden" }}
              onClick={(e) => e.stopPropagation()}
            >
              <div style={{ padding: "16px 20px", borderBottom: "1px solid #e2e8f0", background: "#f8fafc", display: "flex", justifyContent: "space-between", alignItems: "flex-start", gap: "12px" }}>
                <div>
                  <h3 id="edit-actuals-modal-title" style={{ margin: 0, fontSize: "var(--pma-text-lg, 16px)", fontWeight: 700, color: "#0f172a" }}>
                    Edit actuals — {draftActuals.monthLabel}
                  </h3>
                  <div style={{ marginTop: "3px", fontSize: "var(--pma-text-sm, 12px)", color: "#475569" }}>
                    Enter actual payroll figures for each employee. Net payment and totals update automatically. Only modified employees are saved.
                  </div>
                </div>
                <div style={{ display: "flex", alignItems: "center", gap: "8px", flexShrink: 0 }}>
                  {clearableActualRows.length > 0 && (
                    unclearedActualCount > 0 ? (
                      <button
                        type="button"
                        disabled={savingActuals}
                        onClick={() => {
                          setActualsError("");
                          setDraftActuals((prev) =>
                            prev ? { ...prev, rows: prev.rows.map((r) => (r.wasActual ? { ...r, isCleared: true } : r)) } : prev
                          );
                        }}
                        style={{ padding: "5px 10px", fontSize: "var(--pma-text-sm, 12px)", fontWeight: 600, borderRadius: "6px", border: "1px solid #fca5a5", background: "#fef2f2", color: "#b91c1c", cursor: savingActuals ? "default" : "pointer" }}
                      >
                        Clear all
                      </button>
                    ) : (
                      <button
                        type="button"
                        disabled={savingActuals}
                        onClick={() => {
                          setActualsError("");
                          setDraftActuals((prev) =>
                            prev ? { ...prev, rows: prev.rows.map((r) => (r.wasActual ? { ...r, isCleared: false } : r)) } : prev
                          );
                        }}
                        style={{ padding: "5px 10px", fontSize: "var(--pma-text-sm, 12px)", fontWeight: 600, borderRadius: "6px", border: "1px solid #cbd5e1", background: "#ffffff", color: "#334155", cursor: savingActuals ? "default" : "pointer" }}
                      >
                        Undo clear all
                      </button>
                    )
                  )}
                  <button
                    type="button"
                    disabled={savingActuals}
                    onClick={() => onCloseActuals?.()}
                    aria-label="Close modal"
                    style={{ background: "none", border: "none", fontSize: "var(--pma-text-xl, 18px)", color: "#64748b", cursor: savingActuals ? "default" : "pointer", lineHeight: 1, padding: "2px 4px" }}
                  >
                    ✕
                  </button>
                </div>
              </div>

              {draftActuals.isFutureMonth && (
                <div style={{ padding: "8px 20px", background: "#fffbeb", borderBottom: "1px solid #fde68a", fontSize: "var(--pma-text-sm, 12px)", color: "#92400e" }}>
                  {draftActuals.monthLabel} is a future month. Saving actuals here will override the salary forecast until cleared.
                </div>
              )}
              {actualsError && (
                <div style={{ padding: "8px 20px", background: "#fef2f2", borderBottom: "1px solid #fecaca", fontSize: "var(--pma-text-sm, 12.5px)", color: "#b91c1c", fontWeight: 600, display: "flex", justifyContent: "space-between", alignItems: "center" }}>
                  <span>{actualsError}</span>
                  <button type="button" onClick={() => setActualsError("")} style={{ background: "none", border: "none", color: "#b91c1c", cursor: "pointer", fontSize: "var(--pma-text-base, 13px)" }}>✕</button>
                </div>
              )}

              <div style={{ overflow: "auto", flex: 1 }}>
                <table style={{ width: "100%", borderCollapse: "collapse", fontSize: "var(--pma-text-xs, 12px)", textAlign: "right" }}>
                  <thead>
                    <tr style={{ background: "#f1f5f9", position: "sticky", top: 0, zIndex: 10, borderBottom: "1px solid #cbd5e1" }}>
                      <th style={{ padding: "8px 12px", textAlign: "left", fontWeight: 700, color: "#475569", minWidth: "140px" }}>Employee</th>
                      {ACTUAL_FIELD_LABELS.map((lbl) => (
                        <th key={lbl} style={{ padding: "8px 6px", fontWeight: 700, color: "#475569", minWidth: "82px", whiteSpace: "nowrap" }}>{lbl}</th>
                      ))}
                      <th style={{ padding: "8px 10px", fontWeight: 700, color: "#475569", borderLeft: "1px solid #e2e8f0", minWidth: "96px", whiteSpace: "nowrap" }}>Net payment</th>
                      <th style={{ padding: "8px 8px", textAlign: "center", fontWeight: 700, color: "#475569", minWidth: "96px" }}>Status</th>
                      <th style={{ padding: "8px 10px", textAlign: "center", fontWeight: 700, color: "#475569", minWidth: "135px" }}>Actions</th>
                    </tr>
                  </thead>
                  <tbody>
                    {draftRows.length === 0 ? (
                      <tr>
                        <td colSpan={11} style={{ textAlign: "center", padding: "26px", color: "#64748b", fontStyle: "italic" }}>
                          No employees currently have figures for {draftActuals.monthLabel}. Use &ldquo;Add employee&rdquo; below to enter actuals.
                        </td>
                      </tr>
                    ) : (
                      draftRows.map((row, rIdx) => {
                        const rowVals = row.values.map((v) => parseActualInput(v, thousandsSeparator));
                        const rowNet = row.isCleared
                          ? 0
                          : (rowVals[0].ok ? rowVals[0].value : 0) -
                            (rowVals[1].ok ? rowVals[1].value : 0) -
                            (rowVals[3].ok ? rowVals[3].value : 0) -
                            (rowVals[4].ok ? rowVals[4].value : 0) -
                            (rowVals[6].ok ? rowVals[6].value : 0);

                        const statusLabel = row.isCleared ? "Reverting" : row.wasAdded ? "New actual" : row.isDirty ? "Modified" : row.wasActual ? "Actual" : row.wasForecastOverride ? "Edited forecast" : "Forecast";
                        const statusPalette = row.isCleared ? { bg: "#fef3c7", color: "#92400e" } : row.wasAdded || row.isDirty ? { bg: "#e0e7ff", color: "#3730a3" } : row.wasActual ? { bg: "#dcfce7", color: "#166534" } : row.wasForecastOverride ? { bg: "#e0e7ff", color: "#3730a3" } : { bg: "#eff6ff", color: "#2563eb" };

                        return (
                          <tr key={row.rowKey} style={{ background: row.isCleared ? "#fffbeb" : row.isDirty || row.wasAdded ? "#eff6ff" : rIdx % 2 === 0 ? "#ffffff" : "#fafafa", borderBottom: "1px solid #f1f5f9" }}>
                            <td style={{ padding: "6px 12px", textAlign: "left", fontWeight: 600, color: row.isCleared ? "#92400e" : "#1e293b", textDecoration: row.isCleared ? "line-through" : "none", whiteSpace: "nowrap" }}>
                              {row.name}
                            </td>
                            {row.isCleared ? (
                              <td colSpan={7} style={{ padding: "7px 10px", textAlign: "center", color: "#92400e", fontStyle: "italic", fontSize: "var(--pma-text-xs, 11.5px)" }}>
                                Will revert to default forecast on save
                              </td>
                            ) : (
                              row.values.map((val, fIdx) => {
                                const parsedItem = rowVals[fIdx];
                                const isInvalid = !parsedItem.ok;
                                return (
                                  <td key={fIdx} style={{ padding: "5px 4px" }}>
                                    <input
                                      ref={(el) => { actualsInputRefs.current[`${row.rowKey}:${fIdx}`] = el; }}
                                      data-grid-id="sal-actuals"
                                      data-grid-row={rIdx}
                                      data-grid-col={fIdx}
                                      type="text"
                                      inputMode="decimal"
                                      disabled={savingActuals}
                                      value={val}
                                      onFocus={(e) => e.target.select()}
                                      onKeyDown={(e) => {
                                        handleAlwaysRenderedGridKeyDown(e, {
                                          row: rIdx,
                                          col: fIdx,
                                          rowCount: draftRows.length,
                                          colCount: 7,
                                          gridId: "sal-actuals",
                                        });
                                      }}
                                      onChange={(e) => {
                                        const nextStr = e.target.value;
                                        updateActualRowInDraft(row.rowKey, (cur) => {
                                          const nextVals = [...cur.values];
                                          nextVals[fIdx] = nextStr;
                                          const changedFromInit = nextVals.some((v, idx) => v !== cur.initialValues[idx]);
                                          return { ...cur, values: nextVals, isDirty: cur.wasAdded || changedFromInit || !cur.wasActual };
                                        });
                                      }}
                                      aria-label={`${row.name} ${ACTUAL_FIELD_LABELS[fIdx]}`}
                                      style={{ width: "100%", minWidth: "72px", padding: "4px 6px", fontSize: "var(--pma-text-input, 13px)", fontWeight: fIdx === 0 ? 700 : 500, textAlign: "right", borderRadius: "4px", border: isInvalid ? "1.5px solid #dc2626" : "1px solid #cbd5e1", background: isInvalid ? "#fef2f2" : "#ffffff", color: "#0f172a", boxSizing: "border-box", outline: "none" }}
                                      title={isInvalid ? parsedItem.error : undefined}
                                    />
                                  </td>
                                );
                              })
                            )}
                            <td style={{ padding: "6px 10px", fontWeight: 700, color: row.isCleared ? "#94a3b8" : "#0f172a", borderLeft: "1px solid #e2e8f0", whiteSpace: "nowrap" }}>
                              {row.isCleared ? "—" : formatSignedCurrency(rowNet, currencySymbol)}
                            </td>
                            <td style={{ padding: "6px 8px", textAlign: "center", whiteSpace: "nowrap" }}>
                              <span style={{ display: "inline-block", padding: "2px 7px", borderRadius: "10px", fontSize: "var(--pma-text-2xs, 10px)", fontWeight: 700, background: statusPalette.bg, color: statusPalette.color }}>{statusLabel}</span>
                            </td>
                            <td style={{ padding: "6px 10px", textAlign: "center", whiteSpace: "nowrap" }}>
                              <div style={{ display: "inline-flex", alignItems: "center", gap: "4px" }}>
                                {row.isCleared ? (
                                  <button type="button" disabled={savingActuals} onClick={() => updateActualRowInDraft(row.rowKey, (cur) => ({ ...cur, isCleared: false }))} style={{ padding: "2px 7px", fontSize: "var(--pma-text-xs, 11px)", fontWeight: 600, borderRadius: "4px", border: "1px solid #cbd5e1", background: "#ffffff", color: "#334155", cursor: savingActuals ? "default" : "pointer" }}>
                                    Undo
                                  </button>
                                ) : (
                                  <>
                                    {!row.wasActual && !row.wasAdded && !row.isDirty && (
                                      <button type="button" disabled={savingActuals} onClick={() => updateActualRowInDraft(row.rowKey, (cur) => ({ ...cur, isDirty: true }))} style={{ padding: "2px 7px", fontSize: "var(--pma-text-xs, 11px)", fontWeight: 600, borderRadius: "4px", border: "1px solid #93c5fd", background: "#eff6ff", color: "#0047AB", cursor: savingActuals ? "default" : "pointer" }}>
                                        Use forecast
                                      </button>
                                    )}
                                    <button type="button" disabled={savingActuals} onClick={() => updateActualRowInDraft(row.rowKey, (cur) => ({ ...cur, values: ["0", "0", "0", "0", "0", "0", "0"], isDirty: true, isCleared: false }))} style={{ padding: "2px 7px", fontSize: "var(--pma-text-xs, 11px)", fontWeight: 600, borderRadius: "4px", border: "1px solid #cbd5e1", background: "#f8fafc", color: "#334155", cursor: savingActuals ? "default" : "pointer" }}>
                                      Zero
                                    </button>
                                    {row.wasAdded ? (
                                      <button type="button" disabled={savingActuals} onClick={() => setDraftActuals((prev) => (prev ? { ...prev, rows: prev.rows.filter((x) => x.rowKey !== row.rowKey) } : prev))} style={{ padding: "2px 7px", fontSize: "var(--pma-text-xs, 11px)", fontWeight: 600, borderRadius: "4px", border: "1px solid #fca5a5", background: "#fef2f2", color: "#b91c1c", cursor: savingActuals ? "default" : "pointer" }}>
                                        Remove
                                      </button>
                                    ) : (
                                      <>
                                        {row.isDirty && (
                                          <button type="button" disabled={savingActuals} onClick={() => updateActualRowInDraft(row.rowKey, (cur) => ({ ...cur, values: [...cur.initialValues], isDirty: false }))} style={{ padding: "2px 7px", fontSize: "var(--pma-text-xs, 11px)", fontWeight: 600, borderRadius: "4px", border: "1px solid #cbd5e1", background: "#ffffff", color: "#475569", cursor: savingActuals ? "default" : "pointer" }}>
                                            Reset
                                          </button>
                                        )}
                                        {row.wasActual && (
                                          <button type="button" disabled={savingActuals} onClick={() => updateActualRowInDraft(row.rowKey, (cur) => ({ ...cur, isCleared: true }))} style={{ padding: "2px 7px", fontSize: "var(--pma-text-xs, 11px)", fontWeight: 600, borderRadius: "4px", border: "1px solid #fca5a5", background: "#fef2f2", color: "#b91c1c", cursor: savingActuals ? "default" : "pointer" }}>
                                            Clear
                                          </button>
                                        )}
                                      </>
                                    )}
                                  </>
                                )}
                              </div>
                            </td>
                          </tr>
                        );
                      })
                    )}
                  </tbody>
                  <tfoot style={{ background: "#f8fafc", borderTop: "2px solid #cbd5e1" }}>
                    <tr style={{ fontWeight: 700, color: "#0f172a" }}>
                      <td style={{ padding: "8px 12px", textAlign: "left" }}>Total (all)</td>
                      {colSums.map((sum, idx) => (
                        <td key={idx} style={{ padding: "8px 6px", whiteSpace: "nowrap" }}>{formatSignedCurrency(sum, currencySymbol)}</td>
                      ))}
                      <td style={{ padding: "8px 10px", borderLeft: "1px solid #e2e8f0", whiteSpace: "nowrap" }}>{formatSignedCurrency(totalNetPay, currencySymbol)}</td>
                      <td colSpan={2} style={{ padding: "8px 10px", textAlign: "center", fontSize: "var(--pma-text-xs, 11px)", color: "#475569", fontWeight: 600 }}>
                        Employer cost: {formatSignedCurrency(employerCost, currencySymbol)} · Due to HMRC: {formatSignedCurrency(dueToHmrc, currencySymbol)} · Total pension: {formatSignedCurrency(totalPension, currencySymbol)} · Net payroll: {formatSignedCurrency(totalNetPay, currencySymbol)}
                      </td>
                    </tr>
                  </tfoot>
                </table>
              </div>

              <div style={{ padding: "12px 20px", borderTop: "1px solid #e2e8f0", background: "#ffffff", display: "flex", alignItems: "center", justifyContent: "space-between", flexWrap: "wrap", gap: "10px" }}>
                <div style={{ display: "flex", alignItems: "center", gap: "8px" }}>
                  {availableToAdd.length > 0 && (
                    <>
                      <select
                        value={draftActuals.addEmployeeKey}
                        disabled={savingActuals}
                        onChange={(e) => setDraftActuals((prev) => (prev ? { ...prev, addEmployeeKey: e.target.value } : prev))}
                        style={{ padding: "6px 8px", borderRadius: "6px", border: "1px solid #cbd5e1", fontSize: "var(--pma-text-input, 13px)", color: "#334155", background: "#fff", maxWidth: "220px" }}
                      >
                        <option value="">Add employee...</option>
                        {availableToAdd.map((ea) => {
                          const k = getEmpKey(ea, ea.employeeIndex);
                          return <option key={k} value={k}>{ea.name}</option>;
                        })}
                      </select>
                      <button
                        type="button"
                        disabled={savingActuals || !draftActuals.addEmployeeKey}
                        onClick={() => {
                          const targetKey = draftActuals.addEmployeeKey;
                          const emp = availableToAdd.find((ea) => getEmpKey(ea, ea.employeeIndex) === targetKey);
                          if (!emp) return;
                          const zeroVals = ["0", "0", "0", "0", "0", "0", "0"];
                          setDraftActuals((prev) =>
                            prev
                              ? {
                                  ...prev,
                                  addEmployeeKey: "",
                                  focusRowKey: targetKey,
                                  rows: [
                                    ...prev.rows,
                                    {
                                      rowKey: targetKey,
                                      employeeUuid: emp.employeeUuid || null,
                                      sheetRow: emp.sheetRow ?? null,
                                      employeeIndex: emp.employeeIndex,
                                      name: emp.name,
                                      wasActual: false,
                                      wasForecastOverride: false,
                                      wasAdded: true,
                                      initialValues: [...zeroVals],
                                      values: [...zeroVals],
                                      isDirty: true,
                                      isCleared: false,
                                    },
                                  ],
                                }
                              : prev
                          );
                        }}
                        style={{ padding: "6px 10px", borderRadius: "6px", border: "1px solid #cbd5e1", background: "#f8fafc", fontSize: "var(--pma-text-sm, 12px)", fontWeight: 600, color: !draftActuals.addEmployeeKey || savingActuals ? "#94a3b8" : "#0047AB", cursor: !draftActuals.addEmployeeKey || savingActuals ? "default" : "pointer" }}
                      >
                        Add
                      </button>
                    </>
                  )}
                </div>

                <div style={{ display: "flex", alignItems: "center", gap: "10px", marginLeft: "auto" }}>
                  {totalDirtyCount > 0 && (
                    <span style={{ fontSize: "var(--pma-text-sm, 12px)", color: "#475569" }}>
                      {dirtyUpdateCount > 0 && `${dirtyUpdateCount} to update`}
                      {dirtyUpdateCount > 0 && dirtyClearCount > 0 && " · "}
                      {dirtyClearCount > 0 && `${dirtyClearCount} to clear`}
                    </span>
                  )}
                  <button type="button" disabled={savingActuals} onClick={() => onCloseActuals?.()} style={{ padding: "7px 14px", borderRadius: "6px", border: "1px solid #cbd5e1", background: "#f8fafc", fontSize: "var(--pma-text-sm, 12.5px)", fontWeight: 600, color: "#475569", cursor: savingActuals ? "default" : "pointer" }}>
                    Cancel
                  </button>
                  <button
                    type="button"
                    disabled={savingActuals || totalDirtyCount === 0 || hasInvalidInputs}
                    onClick={() => handleSaveActualsBatch(false)}
                    style={{ padding: "7px 16px", borderRadius: "6px", border: "none", background: savingActuals || totalDirtyCount === 0 || hasInvalidInputs ? "#94a3b8" : "#0047AB", color: "#ffffff", fontSize: "var(--pma-text-sm, 12.5px)", fontWeight: 600, cursor: savingActuals || totalDirtyCount === 0 || hasInvalidInputs ? "not-allowed" : "pointer", display: "inline-flex", alignItems: "center", gap: "6px" }}
                  >
                    {savingActuals ? <><Spinner size={12} color="#fff" /> Saving...</> : "Save actuals"}
                  </button>
                </div>
              </div>
            </div>
          </div>
        );
      })()}

      {/* ── MODAL: EDIT SALARY FORECAST ── */}
      {forecastDraft && (
        <div
          style={{ position: "fixed",
        inset: 0,
        overscrollBehavior: "contain",
        ...(mobileViewport ? { top: `${mobileViewport.offsetTop}px`, height: `${mobileViewport.height}px`, bottom: "auto" } : {}),
        background: "rgba(0, 0, 0, 0.45)", display: "flex", alignItems: "center", justifyContent: "center", zIndex: 1050, padding: getSafeAreaOverlayPadding(mobileViewport, 8, 20), boxSizing: "border-box" }}
          onClick={() => !savingForecast && onCloseForecast?.()}
        >
          <div
            role="dialog"
            aria-modal="true"
            style={{ background: "#ffffff", borderRadius: "10px", boxShadow: "0 20px 25px -5px rgba(0, 0, 0, 0.2)", width: "100%", maxWidth: "430px", maxHeight: "100%", overflowY: "auto", padding: "22px", position: "relative" }}
            onClick={(e) => e.stopPropagation()}
          >
            <div style={{ display: "flex", justifyContent: "space-between", alignItems: "flex-start", marginBottom: "14px" }}>
              <div>
                <h3 style={{ margin: 0, fontSize: "var(--pma-text-lg, 16px)", fontWeight: 700, color: "#1e293b" }}>Edit salary forecast</h3>
                <div style={{ fontSize: "var(--pma-text-base, 13px)", fontWeight: 600, color: "#0047AB", marginTop: "3px" }}>
                  {forecastDraft.employee.name} · {forecastDraft.monthLabel}
                </div>
                <div style={{ fontSize: "var(--pma-text-xs, 11.5px)", color: "#64748b", marginTop: "2px" }}>
                  Default forecast: {forecastDraft.employee.defaultForecastSalary || formatSignedCurrency(0, currencySymbol)}
                </div>
              </div>
              <button type="button" disabled={savingForecast} onClick={() => onCloseForecast?.()} style={{ background: "none", border: "none", fontSize: "var(--pma-text-xl, 18px)", color: "#64748b", cursor: "pointer" }}>
                ✕
              </button>
            </div>

            <form
              onSubmit={(e) => {
                e.preventDefault();
                handleSaveForecastOverride({ clear: false });
              }}
            >
              {forecastDraft.employee?.hasTemporaryAdjustment && (
                <div style={{ marginBottom: "12px", padding: "9px 11px", borderRadius: "6px", background: "#fffbeb", border: "1px solid #fcd34d", color: "#92400e", fontSize: "var(--pma-text-sm, 12px)", lineHeight: 1.45, display: "flex", flexDirection: "column", gap: "6px" }}>
                  <span>
                    Temporary adjustment active: <strong>{forecastDraft.employee.temporaryAdjustmentSummary || "Statutory or temporary adjustment"}</strong>. Saving a manual forecast override here will supersede the modelled adjustment for the selected month(s).
                  </span>
                  {typeof onOpenTempAdjustments === "function" && (
                    <div>
                      <button
                        type="button"
                        onClick={() => {
                          const empId = forecastDraft.employee?.employeeUuid || "";
                          onCloseForecast?.();
                          onOpenTempAdjustments({ initialTab: "list", initialEmployeeId: empId });
                        }}
                        style={{ padding: "3px 9px", borderRadius: "5px", border: "1px solid #f59e0b", background: "#ffffff", color: "#92400e", fontSize: "var(--pma-text-xs, 11.5px)", fontWeight: 600, cursor: "pointer" }}
                      >
                        Manage temporary adjustments
                      </button>
                    </div>
                  )}
                </div>
              )}

              {forecastDraft.employee?.hasOneOffBonus && (
                <div style={{ marginBottom: "12px", padding: "9px 11px", borderRadius: "6px", background: "#ecfdf5", border: "1px solid #a7f3d0", color: "#065f46", fontSize: "var(--pma-text-sm, 12px)", lineHeight: 1.45, display: "flex", flexDirection: "column", gap: "6px" }}>
                  <span>
                    This month includes <strong>{forecastDraft.employee.bonusFormatted}</strong> in one-off bonuses. Changes here update the base forecast; one-off bonuses stay added on top.
                  </span>
                  {typeof onOpenOneOffBonuses === "function" && (
                    <div>
                      <button
                        type="button"
                        onClick={() => {
                          const ym = forecastDraft.isoMonth || "";
                          onCloseForecast?.();
                          onOpenOneOffBonuses({ initialTab: "existing", initialMonthKey: ym });
                        }}
                        style={{ padding: "3px 9px", borderRadius: "5px", border: "1px solid #6ee7b7", background: "#ffffff", color: "#065f46", fontSize: "var(--pma-text-xs, 11.5px)", fontWeight: 600, cursor: "pointer" }}
                      >
                        Manage bonuses
                      </button>
                    </div>
                  )}
                </div>
              )}

              <div style={{ marginBottom: "14px" }}>
                <label style={{ display: "block", fontSize: "var(--pma-text-sm, 12px)", fontWeight: 600, color: "#475569", marginBottom: "4px" }}>
                  Monthly salary ({currencySymbol})
                </label>
                <input
                  type="text"
                  autoFocus
                  required
                  value={forecastDraft.salaryInput}
                  onChange={(e) => setForecastDraft({ ...forecastDraft, salaryInput: e.target.value })}
                  style={{ width: "100%", padding: "8px 10px", fontSize: "var(--pma-text-input, 13px)", fontWeight: 600, borderRadius: "6px", border: "1px solid #cbd5e1", boxSizing: "border-box" }}
                  placeholder="e.g. 3500"
                />
              </div>

              <div style={{ marginBottom: "12px" }}>
                <label style={{ display: "block", fontSize: "var(--pma-text-sm, 12px)", fontWeight: 600, color: "#475569", marginBottom: "6px" }}>
                  Apply to
                </label>
                <div style={{ display: "flex", flexDirection: "column", gap: "6px", fontSize: "var(--pma-text-sm, 12.5px)", color: "#334155" }}>
                  <label style={{ display: "flex", alignItems: "center", gap: "8px", cursor: "pointer" }}>
                    <input type="radio" name="forecastApplyScope" checked={forecastDraft.applyScope === "single"} onChange={() => setForecastDraft({ ...forecastDraft, applyScope: "single" })} />
                    <span>This month only ({forecastDraft.monthLabel})</span>
                  </label>
                  <label style={{ display: "flex", alignItems: "center", gap: "8px", cursor: "pointer" }}>
                    <input
                      type="radio"
                      name="forecastApplyScope"
                      checked={forecastDraft.applyScope === "range"}
                      onChange={() =>
                        setForecastDraft({
                          ...forecastDraft,
                          applyScope: "range",
                          endMonthIndex: Math.max(forecastDraft.monthIndex, forecastDraft.endMonthIndex ?? forecastDraft.monthIndex),
                        })
                      }
                    />
                    <span>Date range</span>
                  </label>
                  {forecastDraft.applyScope === "range" && (
                    <div style={{ marginLeft: "22px", display: "flex", alignItems: "center", gap: "8px" }}>
                      <span style={{ fontSize: "var(--pma-text-sm, 12px)", color: "#64748b" }}>Through month:</span>
                      <select
                        value={forecastDraft.endMonthIndex}
                        onChange={(e) => setForecastDraft({ ...forecastDraft, endMonthIndex: parseInt(e.target.value, 10) })}
                        style={{ padding: "4px 8px", borderRadius: "5px", border: "1px solid #cbd5e1", fontSize: "var(--pma-text-input, 13px)", fontWeight: 600, color: "#0f172a", background: "#fff" }}
                      >
                        {allMonths.slice(forecastDraft.monthIndex).map((m, offset) => {
                          const idx = forecastDraft.monthIndex + offset;
                          return <option key={m.label + idx} value={idx}>{m.label}</option>;
                        })}
                      </select>
                    </div>
                  )}
                  <label style={{ display: "flex", alignItems: "center", gap: "8px", cursor: "pointer" }}>
                    <input type="radio" name="forecastApplyScope" checked={forecastDraft.applyScope === "onwards"} onChange={() => setForecastDraft({ ...forecastDraft, applyScope: "onwards" })} />
                    <span>This month onwards ({forecastDraft.monthLabel} – {allMonths[allMonths.length - 1]?.label || ""})</span>
                  </label>
                </div>
              </div>

              <div style={{ background: "#f8fafc", border: "1px solid #e2e8f0", borderRadius: "6px", padding: "8px 10px", fontSize: "var(--pma-text-xs, 11.5px)", color: "#475569", lineHeight: 1.45, marginBottom: "14px" }}>
                Employee NIC, employer NIC, student loan, pension, and PAYE recalculate automatically. Any months with actuals or where the employee is inactive are skipped. Imported payroll actuals will replace this forecast automatically.
              </div>

              {forecastError && (
                <div style={{ marginBottom: "12px", padding: "8px 10px", background: "#fef2f2", border: "1px solid #fecaca", color: "#b91c1c", borderRadius: "6px", fontSize: "var(--pma-text-sm, 12px)" }}>
                  {forecastError}
                </div>
              )}

              <div style={{ display: "flex", justifyContent: "space-between", alignItems: "center", gap: "8px" }}>
                {forecastDraft.employee.isForecastOverride || forecastDraft.applyScope !== "single" ? (
                  <button type="button" disabled={savingForecast} onClick={() => handleSaveForecastOverride({ clear: true })} style={{ padding: "7px 11px", borderRadius: "6px", border: "1px solid #c7d2fe", background: "#eef2ff", color: "#3730a3", fontSize: "var(--pma-text-sm, 12px)", fontWeight: 600, cursor: savingForecast ? "default" : "pointer" }}>
                    Reset to default
                  </button>
                ) : (
                  <span />
                )}
                <div style={{ display: "flex", gap: "8px" }}>
                  <button type="button" disabled={savingForecast} onClick={() => onCloseForecast?.()} style={{ padding: "7px 12px", borderRadius: "6px", border: "1px solid #cbd5e1", background: "#f8fafc", fontSize: "var(--pma-text-sm, 12.5px)", fontWeight: 600, color: "#475569", cursor: "pointer" }}>
                    Cancel
                  </button>
                  <button type="submit" disabled={savingForecast} style={{ padding: "7px 14px", borderRadius: "6px", border: "none", background: "#0047AB", color: "#fff", fontSize: "var(--pma-text-sm, 12.5px)", fontWeight: 600, cursor: savingForecast ? "default" : "pointer", display: "inline-flex", alignItems: "center", gap: "6px" }}>
                    {savingForecast ? <><Spinner size={12} color="#fff" /> Saving...</> : "Save forecast"}
                  </button>
                </div>
              </div>
            </form>
          </div>
        </div>
      )}

      {/* ── MODAL: COPY SALARY MONTH ── */}
      {copyDraft && (() => {
        const selectableMonths = allMonths.filter((m) => Boolean(m?.isoMonth));
        const srcObj = selectableMonths.find((m) => m.isoMonth === copyDraft.sourceMonthKey) || null;
        const tgtObj = selectableMonths.find((m) => m.isoMonth === copyDraft.targetMonthKey) || null;
        const srcActuals = (srcObj?.employeeAmounts || []).filter((ea) => ea.isActual);
        const tgtActuals = (tgtObj?.employeeAmounts || []).filter((ea) => ea.isActual);
        const srcEmpKeys = new Set(srcActuals.map((ea) => String(ea.employeeUuid || ea.sheetRow || ea.name || "").toLowerCase()));
        const targetOnlyActuals = tgtActuals.filter((ea) => !srcEmpKeys.has(String(ea.employeeUuid || ea.sheetRow || ea.name || "").toLowerCase()));
        const isTargetFuture = Boolean(tgtObj?.isoMonth && tgtObj.isoMonth > getCurrentCalendarYm() && !tgtObj.isActualMonth);
        const canSubmit = Boolean(copyDraft.sourceMonthKey && copyDraft.targetMonthKey && copyDraft.sourceMonthKey !== copyDraft.targetMonthKey && srcActuals.length > 0 && !copyingMonth);

        return (
          <div
            onClick={() => !copyingMonth && onCloseCopyMonth?.()}
            style={{ position: "fixed",
        inset: 0,
        overscrollBehavior: "contain",
        ...(mobileViewport ? { top: `${mobileViewport.offsetTop}px`, height: `${mobileViewport.height}px`, bottom: "auto" } : {}),
        background: "rgba(15, 23, 42, 0.55)", display: "flex", alignItems: "center", justifyContent: "center", zIndex: 9999, padding: getSafeAreaOverlayPadding(mobileViewport, 8, 16), boxSizing: "border-box" }}
          >
            <div onClick={(e) => e.stopPropagation()} style={{ background: "#ffffff", borderRadius: "10px", boxShadow: "0 20px 40px rgba(0, 0, 0, 0.22)", width: "100%", maxWidth: "520px", maxHeight: "100%", overflowY: "auto", border: "1px solid #cbd5e1" }}>
              <div style={{ padding: "14px 20px", background: "#0047AB", color: "#ffffff", display: "flex", justifyContent: "space-between", alignItems: "center" }}>
                <div>
                  <h3 style={{ margin: 0, fontSize: "var(--pma-text-lg, 16px)", fontWeight: 700 }}>Copy salary data to another month</h3>
                  <div style={{ fontSize: "var(--pma-text-sm, 12px)", color: "#dbeafe", marginTop: "2px" }}>
                    Copies gross salary, NICs, pensions, student loan, and PAYE actuals across all matching staff.
                  </div>
                </div>
                <button type="button" disabled={copyingMonth} onClick={() => onCloseCopyMonth?.()} style={{ background: "none", border: "none", color: "#ffffff", fontSize: "var(--pma-text-xl, 18px)", cursor: "pointer" }}>
                  ✕
                </button>
              </div>

              <div style={{ padding: "18px 20px", display: "flex", flexDirection: "column", gap: "14px", fontSize: "var(--pma-text-base, 13px)" }}>
                <div style={{ display: "grid", gridTemplateColumns: "1fr 1fr", gap: "12px" }}>
                  <div>
                    <label style={{ display: "block", fontSize: "var(--pma-text-sm, 12px)", fontWeight: 600, color: "#334155", marginBottom: "5px" }}>Copy from month</label>
                    <select
                      value={copyDraft.sourceMonthKey}
                      onChange={(e) => {
                        setCopyError("");
                        setCopyDraft((prev) => (prev ? { ...prev, sourceMonthKey: e.target.value } : prev));
                      }}
                      disabled={copyingMonth}
                      style={{ width: "100%", padding: "7px 8px", borderRadius: "6px", border: "1px solid #cbd5e1", fontSize: "var(--pma-text-input, 13px)", background: "#fff" }}
                    >
                      {selectableMonths.map((m) => {
                        const cnt = (m.employeeAmounts || []).filter((ea) => ea.isActual).length;
                        return <option key={m.isoMonth} value={m.isoMonth}>{m.label} ({cnt} actual{cnt === 1 ? "" : "s"})</option>;
                      })}
                    </select>
                  </div>
                  <div>
                    <label style={{ display: "block", fontSize: "var(--pma-text-sm, 12px)", fontWeight: 600, color: "#334155", marginBottom: "5px" }}>Paste onto month</label>
                    <select
                      value={copyDraft.targetMonthKey}
                      onChange={(e) => {
                        setCopyError("");
                        setCopyDraft((prev) => (prev ? { ...prev, targetMonthKey: e.target.value } : prev));
                      }}
                      disabled={copyingMonth}
                      style={{ width: "100%", padding: "7px 8px", borderRadius: "6px", border: "1px solid #cbd5e1", fontSize: "var(--pma-text-input, 13px)", background: "#fff" }}
                    >
                      {selectableMonths.map((m) => {
                        const cnt = (m.employeeAmounts || []).filter((ea) => ea.isActual).length;
                        return <option key={m.isoMonth} value={m.isoMonth}>{m.label} ({cnt > 0 ? `${cnt} actual${cnt === 1 ? "" : "s"}` : "forecast"})</option>;
                      })}
                    </select>
                  </div>
                </div>

                <div style={{ padding: "10px 12px", borderRadius: "8px", background: "#f8fafc", border: "1px solid #e2e8f0", color: "#334155", fontSize: "var(--pma-text-sm, 12.5px)" }}>
                  {srcActuals.length === 0 ? (
                    <span style={{ color: "#b91c1c", fontWeight: 600 }}>No actual salary entries found in {srcObj?.label || "source month"}. Choose a month with entered actuals.</span>
                  ) : (
                    <>
                      <div>Ready to copy actual figures for <strong>{srcActuals.length}</strong> employee{srcActuals.length === 1 ? "" : "s"} from <strong>{srcObj?.label}</strong> into <strong>{tgtObj?.label}</strong>.</div>
                      <div onFocusCapture={(e) => scrollFieldIntoViewOnMobile(e.target, e.currentTarget)} style={{ marginTop: "6px", fontSize: "var(--pma-text-xs, 11.5px)", color: "#64748b", maxHeight: "70px", overflowY: "auto" }}>
                        Staff: {srcActuals.map((ea) => ea.name).filter(Boolean).join(", ")}
                      </div>
                    </>
                  )}
                </div>

                {tgtActuals.length > 0 && copyDraft.sourceMonthKey !== copyDraft.targetMonthKey && (
                  <div style={{ padding: "9px 12px", borderRadius: "6px", background: "#fffbeb", border: "1px solid #fde68a", color: "#92400e", fontSize: "var(--pma-text-sm, 12px)" }}>
                    <strong>{tgtObj?.label}</strong> already has actual figures for {tgtActuals.length} employee{tgtActuals.length === 1 ? "" : "s"}. Matching employees will be overwritten.
                  </div>
                )}

                {isTargetFuture && (
                  <div style={{ padding: "9px 12px", borderRadius: "6px", background: "#eff6ff", border: "1px solid #bfdbfe", color: "#1e40af", fontSize: "var(--pma-text-sm, 12px)" }}>
                    <strong>{tgtObj?.label}</strong> is a future forecast month. Copying actuals here will override its forecast until cleared.
                  </div>
                )}

                {targetOnlyActuals.length > 0 && (
                  <label style={{ display: "flex", alignItems: "flex-start", gap: "8px", fontSize: "var(--pma-text-sm, 12.5px)", color: "#334155", cursor: "pointer" }}>
                    <input type="checkbox" checked={Boolean(copyDraft.clearTargetOnlyEmployees)} onChange={(e) => setCopyDraft((prev) => (prev ? { ...prev, clearTargetOnlyEmployees: e.target.checked } : prev))} style={{ marginTop: "2px" }} />
                    <span>Clear existing actuals for {targetOnlyActuals.length} employee{targetOnlyActuals.length === 1 ? "" : "s"} only present in {tgtObj?.label} ({targetOnlyActuals.map((e) => e.name).join(", ")})</span>
                  </label>
                )}

                {copyError && (
                  <div style={{ padding: "8px 10px", background: "#fef2f2", border: "1px solid #fecaca", color: "#b91c1c", borderRadius: "6px", fontSize: "var(--pma-text-sm, 12px)" }}>
                    {copyError}
                  </div>
                )}
              </div>

              <div style={{ padding: "12px 20px", borderTop: "1px solid #e2e8f0", background: "#f8fafc", display: "flex", justifyContent: "flex-end", gap: "10px" }}>
                <button type="button" disabled={copyingMonth} onClick={() => onCloseCopyMonth?.()} style={{ padding: "7px 14px", borderRadius: "6px", border: "1px solid #cbd5e1", background: "#ffffff", color: "#475569", fontSize: "var(--pma-text-sm, 12.5px)", fontWeight: 600, cursor: "pointer" }}>
                  Cancel
                </button>
                <button
                  type="button"
                  disabled={!canSubmit}
                  onClick={() => handleCopyMonthSubmit(false)}
                  style={{ padding: "7px 16px", borderRadius: "6px", border: "none", background: canSubmit ? "#0047AB" : "#94a3b8", color: "#ffffff", fontSize: "var(--pma-text-sm, 12.5px)", fontWeight: 600, cursor: canSubmit ? "pointer" : "not-allowed", display: "inline-flex", alignItems: "center", gap: "6px" }}
                >
                  {copyingMonth && <Spinner size={13} color="#ffffff" />}
                  <span>Copy {srcActuals.length} {srcActuals.length === 1 ? "employee" : "employees"} to {tgtObj?.label || "target"}</span>
                </button>
              </div>
            </div>
          </div>
        );
      })()}

      {/* ── MODAL: MONTH PAYROLL SUMMARY POPOVER ── */}
      {monthSummaryConfig?.month && (() => {
        const m = monthSummaryConfig.month;
        const sum = m.summary || {};
        const psConfig = salariesData?.profitShareConfig;
        const monthPs = m.profitShare || null;
        const eaConfig = salariesData?.employmentAllowanceConfig;
        const showPsPanel = Boolean(psConfig?.enabled || (monthPs?.releasedInMonth || 0) > 0);

        return (
          <div
            onClick={() => onCloseMonthSummary?.()}
            style={{ position: "fixed",
        inset: 0,
        overscrollBehavior: "contain",
        ...(mobileViewport ? { top: `${mobileViewport.offsetTop}px`, height: `${mobileViewport.height}px`, bottom: "auto" } : {}),
        background: "rgba(15, 23, 42, 0.5)", display: "flex", alignItems: "center", justifyContent: "center", zIndex: 9998, padding: getSafeAreaOverlayPadding(mobileViewport, 8, 16), boxSizing: "border-box" }}
          >
            <div
              role="dialog"
              aria-modal="true"
              onClick={(e) => e.stopPropagation()}
              style={{ background: "#ffffff", borderRadius: "12px", boxShadow: "0 20px 44px rgba(15, 23, 42, 0.24)", border: "1px solid #cbd5e1", width: "100%", maxWidth: "700px", maxHeight: mobileViewport ? "100%" : "min(90vh, 100%)", overflowY: "auto" }}
            >
              <div style={{ padding: "14px 18px", background: "#f8fafc", borderBottom: "1px solid #e2e8f0", display: "flex", justifyContent: "space-between", alignItems: "center", gap: "12px" }}>
                <div>
                  <h3 style={{ margin: 0, fontSize: "var(--pma-text-lg, 16px)", fontWeight: 700, color: "#0f172a" }}>
                    Payroll &amp; bank outflow summary — {m.label}
                  </h3>
                  <div style={{ fontSize: "var(--pma-text-sm, 12px)", color: "#64748b", marginTop: 2 }}>
                    {m.isActualMonth ? "Actual payroll month" : "Forecast month"}
                  </div>
                </div>
                <div style={{ display: "flex", alignItems: "center", gap: "8px" }}>
                  {canManagePayroll && (
                    <>
                      <button
                        type="button"
                        onClick={() => {
                          onCloseMonthSummary?.();
                          onOpenActualsFromSummary?.(m);
                        }}
                        style={{ padding: "5px 10px", borderRadius: "6px", border: "1px solid #0047AB", background: "#0047AB", color: "#ffffff", fontSize: "var(--pma-text-sm, 12px)", fontWeight: 600, cursor: "pointer" }}
                      >
                        Edit actuals
                      </button>
                      <button
                        type="button"
                        onClick={() => {
                          onCloseMonthSummary?.();
                          onOpenCopyMonthFromSummary?.();
                        }}
                        style={{ padding: "5px 10px", borderRadius: "6px", border: "1px solid #cbd5e1", background: "#ffffff", color: "#1e293b", fontSize: "var(--pma-text-sm, 12px)", fontWeight: 600, cursor: "pointer" }}
                      >
                        Copy month
                      </button>
                    </>
                  )}
                  <button type="button" onClick={() => onCloseMonthSummary?.()} aria-label="Close" style={{ background: "none", border: "none", color: "#64748b", fontSize: "var(--pma-text-xl, 18px)", cursor: "pointer" }}>
                    ×
                  </button>
                </div>
              </div>

              <div style={{ padding: "16px 18px", display: "flex", flexDirection: "column", gap: "12px" }}>
                {summaryError && (
                  <div style={{ padding: "8px 10px", background: "#fef2f2", border: "1px solid #fecaca", color: "#b91c1c", borderRadius: "6px", fontSize: "var(--pma-text-sm, 12px)" }}>
                    {summaryError}
                  </div>
                )}

                <div style={{ display: "grid", gridTemplateColumns: "repeat(auto-fit, minmax(195px, 1fr))", gap: "10px" }}>
                  <div style={{ background: "#f8fafc", padding: "9px 12px", borderRadius: "6px", border: "1px solid #e2e8f0" }}>
                    <div style={{ fontSize: "var(--pma-text-xs, 11px)", color: "#64748b" }}>Total cost (before Employment Allowance)</div>
                    <div style={{ fontSize: "var(--pma-text-md, 14px)", fontWeight: 700, color: "#0f172a" }}>{sum.totalCostBeforeEA}</div>
                  </div>

                  <div style={{ background: "#f8fafc", padding: "9px 12px", borderRadius: "6px", border: "1px solid #e2e8f0" }}>
                    <div style={{ display: "flex", alignItems: "center", justifyContent: "space-between", gap: "6px" }}>
                      <span style={{ fontSize: "var(--pma-text-xs, 11px)", color: "#64748b" }}>Employment Allowance b/f</span>
                      {canManagePayroll && eaConfig?.eligible && !eaOpeningEditorOpen && (
                        <button
                          type="button"
                          onClick={() => {
                            setEaOpeningInput(
                              eaConfig?.openingBalance != null && Number.isFinite(Number(eaConfig.openingBalance))
                                ? (Math.round(Number(eaConfig.openingBalance) * 100) / 100).toFixed(2)
                                : ""
                            );
                            setEaOpeningEditorOpen(true);
                          }}
                          style={{ fontSize: "var(--pma-text-xs, 11px)", fontWeight: 600, color: "#2563eb", background: "none", border: "none", padding: 0, cursor: "pointer" }}
                        >
                          Opening
                        </button>
                      )}
                    </div>
                    <div style={{ fontSize: "var(--pma-text-md, 14px)", fontWeight: 600, color: "#334155" }}>{sum.employmentAllowanceBf}</div>
                    {canManagePayroll && eaOpeningEditorOpen && (
                      <div style={{ marginTop: "6px", display: "flex", alignItems: "center", gap: "4px", flexWrap: "wrap" }}>
                        <input type="number" step="0.01" min="0" value={eaOpeningInput} onChange={(e) => setEaOpeningInput(e.target.value)} style={{ width: "80px", padding: "3px 5px", border: "1px solid #cbd5e1", borderRadius: "4px", fontSize: "var(--pma-text-input, 13px)" }} />
                        <button type="button" disabled={eaSaving} onClick={() => submitEaOpeningBalance({ clear: false })} style={{ padding: "3px 7px", fontSize: "var(--pma-text-xs, 11px)", fontWeight: 600, background: "#2563eb", color: "#fff", border: "none", borderRadius: "4px", cursor: "pointer" }}>Save</button>
                        <button type="button" disabled={eaSaving} onClick={() => submitEaOpeningBalance({ clear: true })} style={{ padding: "3px 6px", fontSize: "var(--pma-text-xs, 11px)", color: "#475569", background: "#fff", border: "1px solid #cbd5e1", borderRadius: "4px", cursor: "pointer" }}>Clear</button>
                        <button type="button" onClick={() => setEaOpeningEditorOpen(false)} style={{ padding: "3px 5px", fontSize: "var(--pma-text-xs, 11px)", color: "#64748b", background: "none", border: "none", cursor: "pointer" }}>Cancel</button>
                      </div>
                    )}
                  </div>

                  <div style={{ background: "#f8fafc", padding: "9px 12px", borderRadius: "6px", border: "1px solid #e2e8f0" }}>
                    <div style={{ display: "flex", alignItems: "center", justifyContent: "space-between", gap: "6px" }}>
                      <span style={{ fontSize: "var(--pma-text-xs, 11px)", color: "#64748b" }}>
                        Employment Allowance usage ({m.eaActualMeta?.isActual ? "Actual" : "Modelled"})
                      </span>
                      {canManagePayroll && m.isoMonth && !eaEditorOpen && (
                        <button
                          type="button"
                          onClick={() => {
                            const seed = m.eaActualMeta?.isActual ? Number(m.eaActualMeta.amount ?? 0) : Number(m.summaryNum?.employmentAllowanceUsage ?? 0);
                            setEaInput(Number.isFinite(seed) ? seed.toFixed(2) : "0.00");
                            setEaEditorOpen(true);
                          }}
                          style={{ fontSize: "var(--pma-text-xs, 11px)", fontWeight: 600, color: "#2563eb", background: "none", border: "none", padding: 0, cursor: "pointer" }}
                        >
                          Edit
                        </button>
                      )}
                    </div>
                    <div style={{ fontSize: "var(--pma-text-md, 14px)", fontWeight: 600, color: "#166534" }}>{sum.employmentAllowanceUsage}</div>
                    {canManagePayroll && eaEditorOpen && (
                      <div style={{ marginTop: "6px", display: "flex", alignItems: "center", gap: "4px", flexWrap: "wrap" }}>
                        <input type="number" step="0.01" min="0" value={eaInput} onChange={(e) => setEaInput(e.target.value)} style={{ width: "80px", padding: "3px 5px", border: "1px solid #cbd5e1", borderRadius: "4px", fontSize: "var(--pma-text-input, 13px)" }} />
                        <button type="button" disabled={eaSaving} onClick={() => submitEaActual({ clear: false })} style={{ padding: "3px 7px", fontSize: "var(--pma-text-xs, 11px)", fontWeight: 600, background: "#2563eb", color: "#fff", border: "none", borderRadius: "4px", cursor: "pointer" }}>Save</button>
                        {m.eaActualMeta?.isActual && (
                          <button type="button" disabled={eaSaving} onClick={() => submitEaActual({ clear: true })} style={{ padding: "3px 6px", fontSize: "var(--pma-text-xs, 11px)", color: "#475569", background: "#fff", border: "1px solid #cbd5e1", borderRadius: "4px", cursor: "pointer" }}>Revert to modelled</button>
                        )}
                        <button type="button" onClick={() => setEaEditorOpen(false)} style={{ padding: "3px 5px", fontSize: "var(--pma-text-xs, 11px)", color: "#64748b", background: "none", border: "none", cursor: "pointer" }}>Cancel</button>
                      </div>
                    )}
                  </div>

                  {(parseSalaryNum(sum.statutoryRecovery) > 0.005 || m.statutoryRecoveryMeta?.isActual || (salariesData?.temporaryAdjustmentsActiveCount || 0) > 0) && (
                    <div style={{ background: "#f8fafc", padding: "9px 12px", borderRadius: "6px", border: "1px solid #e2e8f0" }}>
                      <div style={{ display: "flex", alignItems: "center", justifyContent: "space-between", gap: "6px" }}>
                        <span style={{ fontSize: "var(--pma-text-xs, 11px)", color: "#64748b" }}>
                          Statutory pay recovery ({m.statutoryRecoveryMeta?.isActual ? "Actual" : "Modelled"})
                        </span>
                        {canManagePayroll && m.isoMonth && !statRecovEditorOpen && (
                          <button
                            type="button"
                            onClick={() => {
                              const seed = m.statutoryRecoveryMeta?.isActual ? Number(m.statutoryRecoveryMeta.amount ?? 0) : Number(m.summaryNum?.statutoryRecovery ?? 0);
                              setStatRecovInput(Number.isFinite(seed) ? seed.toFixed(2) : "0.00");
                              setStatRecovEditorOpen(true);
                            }}
                            style={{ fontSize: "var(--pma-text-xs, 11px)", fontWeight: 600, color: "#2563eb", background: "none", border: "none", padding: 0, cursor: "pointer" }}
                          >
                            Edit
                          </button>
                        )}
                      </div>
                      <div style={{ fontSize: "var(--pma-text-md, 14px)", fontWeight: 600, color: "#0f766e" }}>{sum.statutoryRecovery || formatSignedCurrency(0, currencySymbol)}</div>
                      {canManagePayroll && statRecovEditorOpen && (
                        <div style={{ marginTop: "6px", display: "flex", alignItems: "center", gap: "4px", flexWrap: "wrap" }}>
                          <input type="number" step="0.01" min="0" value={statRecovInput} onChange={(e) => setStatRecovInput(e.target.value)} style={{ width: "80px", padding: "3px 5px", border: "1px solid #cbd5e1", borderRadius: "4px", fontSize: "var(--pma-text-input, 13px)" }} />
                          <button type="button" disabled={statRecovSaving} onClick={() => submitStatRecovActual({ clear: false })} style={{ padding: "3px 7px", fontSize: "var(--pma-text-xs, 11px)", fontWeight: 600, background: "#2563eb", color: "#fff", border: "none", borderRadius: "4px", cursor: "pointer" }}>Save</button>
                          {m.statutoryRecoveryMeta?.isActual && (
                            <button type="button" disabled={statRecovSaving} onClick={() => submitStatRecovActual({ clear: true })} style={{ padding: "3px 6px", fontSize: "var(--pma-text-xs, 11px)", color: "#475569", background: "#fff", border: "1px solid #cbd5e1", borderRadius: "4px", cursor: "pointer" }}>Revert to modelled</button>
                          )}
                          <button type="button" onClick={() => setStatRecovEditorOpen(false)} style={{ padding: "3px 5px", fontSize: "var(--pma-text-xs, 11px)", color: "#64748b", background: "none", border: "none", cursor: "pointer" }}>Cancel</button>
                        </div>
                      )}
                    </div>
                  )}

                  <div style={{ background: "#f8fafc", padding: "9px 12px", borderRadius: "6px", border: "1px solid #e2e8f0" }}>
                    <div style={{ fontSize: "var(--pma-text-xs, 11px)", color: "#64748b" }}>Adjusted Er NICs for month</div>
                    <div style={{ fontSize: "var(--pma-text-md, 14px)", fontWeight: 600, color: "#334155" }}>{sum.adjustedErNic}</div>
                  </div>
                  <div style={{ background: "#f8fafc", padding: "9px 12px", borderRadius: "6px", border: "1px solid #e2e8f0" }}>
                    <div style={{ fontSize: "var(--pma-text-xs, 11px)", color: "#64748b" }}>Delivery staff cost (post-EA)</div>
                    <div style={{ fontSize: "var(--pma-text-md, 14px)", fontWeight: 700, color: "#166534" }}>{sum.totalDeliveryStaffCostPostEA}</div>
                  </div>
                  <div style={{ background: "#f8fafc", padding: "9px 12px", borderRadius: "6px", border: "1px solid #e2e8f0" }}>
                    <div style={{ fontSize: "var(--pma-text-xs, 11px)", color: "#64748b" }}>Non-delivery staff cost (post-EA)</div>
                    <div style={{ fontSize: "var(--pma-text-md, 14px)", fontWeight: 600, color: "#475569" }}>{sum.totalNonDeliveryStaffCostPostEA}</div>
                  </div>
                  <div style={{ background: "#eff6ff", padding: "9px 12px", borderRadius: "6px", border: "1px solid #bfdbfe" }}>
                    <div style={{ fontSize: "var(--pma-text-xs, 11px)", color: "#1e40af" }}>Total due to HMRC for month</div>
                    <div style={{ fontSize: "var(--pma-text-md, 14px)", fontWeight: 700, color: "#1d4ed8" }}>{sum.totalDueHmrc}</div>
                  </div>
                  <div style={{ background: "#fdf4ff", padding: "9px 12px", borderRadius: "6px", border: "1px solid #f0abfc" }}>
                    <div style={{ fontSize: "var(--pma-text-xs, 11px)", color: "#86198f" }}>Bank outflow: payroll</div>
                    <div style={{ fontSize: "var(--pma-text-md, 14px)", fontWeight: 700, color: "#a21caf" }}>{sum.totalLeavingBankPayroll}</div>
                  </div>
                  <div style={{ background: "#f8fafc", padding: "9px 12px", borderRadius: "6px", border: "1px solid #e2e8f0" }}>
                    <div style={{ fontSize: "var(--pma-text-xs, 11px)", color: "#64748b" }}>Bank outflow: HMRC (prev period)</div>
                    <div style={{ fontSize: "var(--pma-text-md, 14px)", fontWeight: 600, color: "#334155" }}>{sum.totalLeavingBankHmrc}</div>
                  </div>
                  <div style={{ background: "#f8fafc", padding: "9px 12px", borderRadius: "6px", border: "1px solid #e2e8f0" }}>
                    <div style={{ fontSize: "var(--pma-text-xs, 11px)", color: "#64748b" }}>Bank outflow: pension</div>
                    <div style={{ fontSize: "var(--pma-text-md, 14px)", fontWeight: 600, color: "#334155" }}>{sum.totalLeavingBankPension}</div>
                  </div>
                  <div style={{ background: "#f0fdf4", padding: "9px 12px", borderRadius: "6px", border: "1px solid #bbf7d0" }}>
                    <div style={{ fontSize: "var(--pma-text-xs, 11px)", color: "#166534", fontWeight: 600 }}>Total leaving bank account this month</div>
                    <div style={{ fontSize: "var(--pma-text-lg, 15px)", fontWeight: 800, color: "#15803d" }}>{sum.totalLeavingBankMonth}</div>
                  </div>
                </div>

                {showPsPanel && (
                  <div style={{ background: (monthPs?.releasedInMonth || 0) > 0 ? "#f0fdf4" : "#eef2ff", border: `1px solid ${(monthPs?.releasedInMonth || 0) > 0 ? "#bbf7d0" : "#c7d2fe"}`, borderRadius: "8px", padding: "11px 14px", display: "flex", flexDirection: "column", gap: "8px" }}>
                    <div style={{ display: "flex", alignItems: "center", justifyContent: "space-between", flexWrap: "wrap", gap: "8px" }}>
                      <span style={{ fontSize: "var(--pma-text-sm, 12.5px)", fontWeight: 700, color: "#0f172a" }}>Profit share accrual release</span>
                      {monthPs?.sourceFyLabel && (monthPs?.priorFyAccruedTotal || 0) > 0 && (
                        <span style={{ fontSize: "var(--pma-text-xs, 11.5px)", color: "#334155" }}>
                          {monthPs.sourceFyLabel} accrued: <strong>{formatSignedCurrency(monthPs.priorFyAccruedTotal, currencySymbol)}</strong>
                        </span>
                      )}
                    </div>
                    <div style={{ fontSize: "var(--pma-text-xs, 11.5px)", color: "#475569" }}>
                      Released in {m.label}: <strong>{formatSignedCurrency(monthPs?.releasedInMonth || 0, currencySymbol)}</strong>
                    </div>
                    {(monthPs?.releasedInMonth || 0) > 0 && (
                      <div style={{ fontSize: "var(--pma-text-xs, 11.5px)", color: "#166534" }}>
                        Net staff cost (after profit share release):{" "}
                        <strong>
                          {formatSignedCurrency(
                            (Number(m.summaryNum?.totalDeliveryStaffCostPostEA) || 0) +
                              (Number(m.summaryNum?.totalNonDeliveryStaffCostPostEA) || 0) -
                              (Number(monthPs?.releasedInMonth) || 0),
                            currencySymbol
                          )}
                        </strong>
                      </div>
                    )}
                    {canManagePayroll && (
                      <div style={{ display: "flex", alignItems: "center", gap: "8px", flexWrap: "wrap" }}>
                        <input type="number" step="0.01" min="0" value={psInput} onChange={(e) => setPsInput(e.target.value)} style={{ width: "120px", padding: "5px 8px", borderRadius: "6px", border: "1px solid #cbd5e1", fontSize: "var(--pma-text-input, 13px)", fontWeight: 600 }} placeholder="0.00" />
                        <button type="button" disabled={psSaving} onClick={() => submitPsRelease({ clear: false })} style={{ padding: "5px 12px", background: "#2563eb", color: "#fff", border: "none", borderRadius: "6px", fontSize: "var(--pma-text-sm, 12px)", fontWeight: 600, cursor: psSaving ? "wait" : "pointer" }}>
                          {psSaving ? "Saving..." : (monthPs?.releasedInMonth || 0) > 0 ? "Update release" : "Save release"}
                        </button>
                        {(monthPs?.releasedInMonth || 0) > 0 && (
                          <button type="button" disabled={psSaving} onClick={() => submitPsRelease({ clear: true })} style={{ padding: "5px 10px", background: "#fff", color: "#b91c1c", border: "1px solid #fca5a5", borderRadius: "6px", fontSize: "var(--pma-text-sm, 12px)", fontWeight: 600, cursor: psSaving ? "wait" : "pointer" }}>
                            Clear
                          </button>
                        )}
                      </div>
                    )}
                  </div>
                )}
              </div>
            </div>
          </div>
        );
      })()}

      <FormulaOverrideConfirmModal
        isOpen={Boolean(formulaOverridePrompt)}
        conflicts={formulaOverridePrompt?.conflicts || []}
        message={formulaOverridePrompt?.message || ""}
        isAdmin={isSysAdmin}
        saving={savingActuals || copyingMonth}
        onCancel={() => setFormulaOverridePrompt(null)}
        onConfirm={() => {
          const actionFn = formulaOverridePrompt?.onConfirmAction;
          setFormulaOverridePrompt(null);
          if (typeof actionFn === "function") actionFn();
        }}
      />
    </>
  );
}
