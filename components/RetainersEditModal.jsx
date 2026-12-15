import React from "react";
import { createPortal } from "react-dom";
import Spinner from "./Spinner";
import { useMobileVisualViewport, scrollFieldIntoViewOnMobile } from "../hooks/useMobileVisualViewport";
import { useModalEscape } from "../hooks/useModalEscape";
import DateInput from "./DateInput";
import ConvertVariableRetainerModal from "./ConvertVariableRetainerModal";
import FormulaOverrideConfirmModal from "./FormulaOverrideConfirmModal";
import { useAuth } from "../hooks/useAuth";
import {
  isPlaceholderInvoice,
  NO_END_DATE_SHEET_VALUE,
  isNoEndDateSentinel,
  getRetainerRowMonthLabel,
  stripCurrency,
  validateDateRange,
  MIN_INPUT_MONTH,
  MAX_INPUT_MONTH,
  evaluateVariableRetainerConversionEligibility,
  extractJobRawSlotsForEligibility,
  sanitizeSpreadsheetTerms,
} from "../utils/helpers";

// Converts a sheet-formatted date string like "15-Mar-26" (or a few other common
// shapes) to ISO "YYYY-MM-DD" for use with a native <input type="date">.
const RET_MONTHS = { jan: 0, feb: 1, mar: 2, apr: 3, may: 4, jun: 5, jul: 6, aug: 7, sep: 8, oct: 9, nov: 10, dec: 11 };

function sheetDateToISO(val) {
  if (!val) return "";
  const s = String(val).trim();
  const m = s.match(/^(\d{1,2})-([A-Za-z]{3})-(\d{2,4})$/);
  if (m) {
    const mi = RET_MONTHS[m[2].toLowerCase()];
    if (mi === undefined) return "";
    let yr;
    if (m[3].length === 2) {
      const twoDigit = parseInt(m[3], 10);
      yr = (twoDigit <= 69 ? 2000 : 1900) + twoDigit;
    } else {
      yr = parseInt(m[3], 10);
    }
    const dd = String(parseInt(m[1], 10)).padStart(2, "0");
    const mm = String(mi + 1).padStart(2, "0");
    return `${yr}-${mm}-${dd}`;
  }
  const d = new Date(s);
  if (isNaN(d.getTime())) return "";
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, "0")}-${String(d.getDate()).padStart(2, "0")}`;
}

// Converts ISO "YYYY-MM-DD" back to the sheet's "DD-Mon-YY" display format
function isoToSheetDate(iso) {
  if (!iso) return "";
  const [y, m, d] = iso.split("-").map(Number);
  if (!y || !m || !d) return "";
  const months = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"];
  return `${d}-${months[m - 1]}-${y}`;
}

export default function RetainersEditModal({
  job,
  clientName,
  clientId,
  currencySymbol = "£",
  thousandsSeparator = ",",
  onOpenChangeSendDates = null,
  onClose,
  onRenamedInPlace,
  onNeedsReload,
}) {
  const mobileViewport = useMobileVisualViewport(true);
  const bodyRef = React.useRef(null);
  const auth = useAuth();
  const isSysAdmin = Boolean(!auth?.user?.isReadOnly && (auth?.user?.isAdmin || auth?.user?.role === "Admin"));
  const fmtErr = (msg) => (isSysAdmin ? msg : sanitizeSpreadsheetTerms(msg));
  const currentJobNameRef = React.useRef(job?.jobName || "");
  React.useEffect(() => {
    currentJobNameRef.current = job?.jobName || "";
  }, [job?.jobName]);
  const isReadOnly = Boolean(auth?.user?.isReadOnly);
  const isVarRet = Boolean(job?.isVariableRetainer);
  const [showConvertVarModal, setShowConvertVarModal] = React.useState(false);
  const initialNoEndDate = isVarRet
    ? Boolean(job.noEndDate || isNoEndDateSentinel(job.endDate))
    : isNoEndDateSentinel(job.rows[0]?.endDate);
  const jobStartISO = sheetDateToISO(isVarRet ? (job.startDate || job.rows[0]?.startDate) : job.rows[0]?.startDate);
  const jobEndISO = initialNoEndDate ? "" : sheetDateToISO(isVarRet ? (job.endDate || job.rows[0]?.endDate) : job.rows[0]?.endDate);

  const hasRealInvoices = React.useMemo(() => {
    if (!job || !job.rows) return false;
    return job.rows.some(r =>
      (r.invoiceSlots || []).some(s => {
        const ref = String(s.ref || "").trim();
        const status = String(s.status || "").trim().toLowerCase();
        return (ref && !isPlaceholderInvoice(ref)) || status.includes("sent") || status.includes("paid");
      })
    );
  }, [job]);

  const { minSplitMonth, latestInvoicedMonthLabel, minSplitMonthLabel } = React.useMemo(() => {
    const monthNames = [
      "January", "February", "March", "April", "May", "June",
      "July", "August", "September", "October", "November", "December",
    ];
    const fmtMonthLabel = (ym) => {
      if (!ym) return "";
      const [y, m] = ym.split("-").map(Number);
      if (!y || !m) return ym;
      return `${monthNames[m - 1]} ${y}`;
    };

    let latestMonth = jobStartISO ? jobStartISO.slice(0, 7) : "";
    let latestSentMonth = "";
    if (job?.rows) {
      for (const r of job.rows) {
        for (const s of (r.invoiceSlots || [])) {
          const ref = String(s.ref || "").trim();
          const status = String(s.status || "").trim().toLowerCase();
          if ((ref && !isPlaceholderInvoice(ref)) || status.includes("sent") || status.includes("paid")) {
            const sentISO = sheetDateToISO(s.sentDate);
            if (sentISO) {
              const ym = sentISO.slice(0, 7);
              if (ym > latestMonth) latestMonth = ym;
              if (ym > latestSentMonth) latestSentMonth = ym;
            }
          }
        }
      }
    }
    if (!latestMonth) {
      return { minSplitMonth: "", latestInvoicedMonthLabel: "", minSplitMonthLabel: "" };
    }
    const [y, m] = latestMonth.split("-").map(Number);
    const nextDate = new Date(y, m, 1);
    const computedMin = `${nextDate.getFullYear()}-${String(nextDate.getMonth() + 1).padStart(2, "0")}`;
    return {
      minSplitMonth: computedMin,
      latestInvoicedMonthLabel: fmtMonthLabel(latestSentMonth),
      minSplitMonthLabel: fmtMonthLabel(computedMin),
    };
  }, [job, jobStartISO]);

  const currentRevenueClean = String(job.revenue || "").replace(/[^\d.-]/g, "");
  const initialDirectCostsClean = String(job.directCosts ?? job.rows?.[0]?.directCosts ?? "0").replace(/[^\d.-]/g, "") || "0";
  const initialVat = String(job.vat || job.rows?.[0]?.vat || "Yes").trim() || "Yes";
  const initialProjectCode = String(job.projectCode || "").trim();

  const [jobName, setJobName] = React.useState(job.jobName || "");
  const [projectCode, setProjectCode] = React.useState(initialProjectCode);
  const [directCosts, setDirectCosts] = React.useState(initialDirectCostsClean);
  const [vat, setVat] = React.useState(initialVat);
  const [startDate, setStartDate] = React.useState(jobStartISO);
  const [endDate, setEndDate] = React.useState(jobEndISO);
  const [noEndDate, setNoEndDate] = React.useState(initialNoEndDate);
  const [wholeRetainerAmount, setWholeRetainerAmount] = React.useState(currentRevenueClean);

  const [changingAmount, setChangingAmount] = React.useState(false);
  const [newAmount, setNewAmount] = React.useState("");
  const [changeMonth, setChangeMonth] = React.useState("");
  const [saving, setSaving] = React.useState(false);
  const [deleting, setDeleting] = React.useState(false);
  const [confirmDelete, setConfirmDelete] = React.useState(false);
  const [savingMessage, setSavingMessage] = React.useState("");
  const [error, setError] = React.useState("");

  // Variable retainer editing state
  const [varTab, setVarTab] = React.useState("series");
  const [varBaseRev, setVarBaseRev] = React.useState(String(job.baseRevenue ?? (currentRevenueClean || "")));
  const [varBaseDc, setVarBaseDc] = React.useState(String(job.baseDirectCosts ?? (String(job.directCosts || "0").replace(/[^\d.-]/g, "") || "0")));
  const [varSendDay, setVarSendDay] = React.useState(String(job.sendDay || 28));
  const [varEffectiveMonth, setVarEffectiveMonth] = React.useState(() => {
    const now = new Date();
    return `${now.getFullYear()}-${String(now.getMonth() + 1).padStart(2, "0")}`;
  });
  const [monthDrafts, setMonthDrafts] = React.useState(() => {
    const init = {};
    (job.rows || []).forEach((mr) => {
      init[mr.rowNum] = {
        revenue: String(parseFloat(stripCurrency(mr.revenue)) || 0),
        directCosts: String(parseFloat(stripCurrency(mr.directCosts)) || 0),
      };
    });
    return init;
  });
  const [savingMonthRow, setSavingMonthRow] = React.useState(null);
  const [formulaOverridePrompt, setFormulaOverridePrompt] = React.useState(null);

  const close = () => { if (!saving && !deleting) onClose(); };

  const baselineStateRef = React.useRef({
    jobName: job.jobName || "",
    projectCode: initialProjectCode,
    directCosts: initialDirectCostsClean,
    vat: initialVat,
    startDate: jobStartISO,
    endDate: jobEndISO,
    noEndDate: initialNoEndDate,
    wholeRetainerAmount: currentRevenueClean,
    changingAmount: false,
    newAmount: "",
    changeMonth: "",
    varBaseRev: String(job.baseRevenue ?? (currentRevenueClean || "")),
    varBaseDc: String(job.baseDirectCosts ?? (String(job.directCosts || "0").replace(/[^\d.-]/g, "") || "0")),
    varSendDay: String(job.sendDay || 28),
    monthDrafts: (() => {
      const init = {};
      (job.rows || []).forEach((mr) => {
        init[mr.rowNum] = {
          revenue: String(parseFloat(stripCurrency(mr.revenue)) || 0),
          directCosts: String(parseFloat(stripCurrency(mr.directCosts)) || 0),
        };
      });
      return init;
    })(),
  });

  const hasUnsavedChanges = () => {
    const b = baselineStateRef.current;
    return (
      jobName !== b.jobName ||
      projectCode !== b.projectCode ||
      directCosts !== b.directCosts ||
      vat !== b.vat ||
      startDate !== b.startDate ||
      endDate !== b.endDate ||
      noEndDate !== b.noEndDate ||
      wholeRetainerAmount !== b.wholeRetainerAmount ||
      changingAmount !== b.changingAmount ||
      newAmount !== b.newAmount ||
      changeMonth !== b.changeMonth ||
      varBaseRev !== b.varBaseRev ||
      varBaseDc !== b.varBaseDc ||
      varSendDay !== b.varSendDay ||
      JSON.stringify(monthDrafts) !== JSON.stringify(b.monthDrafts)
    );
  };

  useModalEscape(true, close, {
    isSaving: Boolean(saving || deleting || savingMonthRow !== null),
    hasUnsavedChanges,
    onBeforeEscape: () => {
      if (confirmDelete) {
        setConfirmDelete(false);
        return true;
      }
      return false;
    },
  });

  const executeDeleteRetainer = async () => {
    if (hasRealInvoices) {
      setError("Cannot delete retainer: Job has real invoices.");
      return;
    }

    setError("");
    setConfirmDelete(false);
    setDeleting(true);
    setSavingMessage("Deleting retainer...");

    try {
      const res = await fetch("/api/triage", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          action: "delete_retainer",
          clientId,
          parentRowNum: job.parentRowNum || job.rows?.[0]?.rowNum,
          ...(job.jobUuid ? { jobUuid: job.jobUuid } : {}),
          ...(job.retainerSeriesId ? { retainerSeriesId: job.retainerSeriesId } : {}),
          jobName: job.jobName,
          clientName: clientName || job.client,
        }),
      });
      const data = await res.json();
      if (!data.success) {
        throw new Error(data.error || "Failed to delete retainer");
      }
      onNeedsReload();
      onClose();
    } catch (err) {
      console.error("Delete retainer error:", err);
      setError(fmtErr(err.message));
    } finally {
      setDeleting(false);
      setSavingMessage("");
    }
  };

  const saveNameAndDate = async (confirmFormulaOverride = false) => {
    const isConfirmedOverride = confirmFormulaOverride === true;
    setError("");
    const activeJobName = currentJobNameRef.current || job.jobName;
    const nameChanged = jobName.trim() !== activeJobName;
    const startChanged = startDate !== jobStartISO;
    const endChanged = (noEndDate !== initialNoEndDate) || (!noEndDate && endDate !== jobEndISO);
    const effectiveNewEndSheet = noEndDate ? NO_END_DATE_SHEET_VALUE : isoToSheetDate(endDate);

    const parsedWholeAmount = parseFloat(wholeRetainerAmount);
    const originalRevenueNum = parseFloat(currentRevenueClean) || 0;
    const amountChanged = !hasRealInvoices && !isNaN(parsedWholeAmount) && parsedWholeAmount > 0 && Math.abs(parsedWholeAmount - originalRevenueNum) > 0.001;

    const parsedDirectCosts = directCosts === "" ? 0 : parseFloat(directCosts);
    const originalDirectCostsNum = parseFloat(initialDirectCostsClean) || 0;
    const directCostsChanged = !isNaN(parsedDirectCosts) && Math.abs(parsedDirectCosts - originalDirectCostsNum) > 0.001;
    const vatChanged = String(vat || "Yes").trim() !== initialVat;
    const projectCodeChanged = projectCode.trim() !== initialProjectCode;
    const extraFieldsChanged = directCostsChanged || vatChanged || projectCodeChanged;

    if (!jobName.trim()) { setError("Job name cannot be blank."); return; }
    if (isNaN(parsedDirectCosts) || parsedDirectCosts < 0) {
      setError("Monthly direct costs must be zero or greater.");
      return;
    }
    const dateCheck = validateDateRange(startDate, endDate, {
      allowNoEndDate: noEndDate,
      requireStart: true,
      requireEnd: !noEndDate,
    });
    if (!dateCheck.valid) {
      setError(noEndDate ? "Please enter a valid start date." : (dateCheck.error || "Please enter valid dates."));
      return;
    }
    if (!hasRealInvoices && (!wholeRetainerAmount || isNaN(parsedWholeAmount) || parsedWholeAmount <= 0)) {
      setError("Please enter a valid monthly amount greater than zero.");
      return;
    }

    if (!nameChanged && !startChanged && !endChanged && !amountChanged && !extraFieldsChanged) {
      onClose();
      return;
    }

    setSaving(true);
    try {
      let latestJobName = activeJobName;
      if (nameChanged) {
        setSavingMessage("Renaming job...");
        const res = await fetch("/api/triage", {
          method: "POST", headers: { "Content-Type": "application/json" },
          body: JSON.stringify({
            action: "rename_retainer_job",
            clientName: clientName || "",
            clientId, oldClient: job.client, oldJobName: activeJobName, newJobName: jobName.trim(),
            parentRowNum: job.parentRowNum,
            ...(job.jobUuid ? { jobUuid: job.jobUuid } : {}),
            ...(job.retainerSeriesId ? { retainerSeriesId: job.retainerSeriesId } : {}),
          }),
        });
        const data = await res.json().catch(() => ({}));
        if (!res.ok || !data?.success) { setError(fmtErr(data?.error || "Failed to rename job")); setSaving(false); setSavingMessage(""); return; }
        latestJobName = jobName.trim();
        currentJobNameRef.current = latestJobName;
        if (onRenamedInPlace) onRenamedInPlace(latestJobName);
      }

      if (extraFieldsChanged) {
        setSavingMessage("Updating retainer details...");
        const pRow = job.parentRowNum || job.rows?.[0]?.rowNum;
        const updates = [];
        if (projectCodeChanged) {
          updates.push({
            colLetter: "C",
            rowNum: pRow,
            cellRef: `C${pRow}`,
            fieldName: "Project Code",
            value: projectCode.trim(),
          });
        }
        if (directCostsChanged) {
          updates.push({
            colLetter: "AH",
            rowNum: pRow,
            cellRef: `AH${pRow}`,
            fieldName: "Direct Costs",
            value: parsedDirectCosts,
          });
        }
        if (vatChanged) {
          updates.push({
            colLetter: "AI",
            rowNum: pRow,
            cellRef: `AI${pRow}`,
            fieldName: "VAT",
            value: vat,
          });
          (job.rows || []).slice(1).forEach((childRow) => {
            updates.push({
              colLetter: "AI",
              rowNum: childRow.rowNum,
              cellRef: `AI${childRow.rowNum}`,
              fieldName: "VAT",
              value: vat,
            });
          });
        }

        const fieldsRes = await fetch("/api/triage", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({
            action: "update_job_fields",
            clientId,
            clientName: clientName || "",
            tabName: "Confirmed",
            rowNum: pRow,
            ...(job.jobUuid ? { jobUuid: job.jobUuid } : {}),
            endClientName: job.client,
            jobName: latestJobName,
            isRetainer: true,
            updates,
            ...(isConfirmedOverride ? { confirmFormulaOverride: true } : {}),
          }),
        });
        const fieldsData = await fieldsRes.json().catch(() => ({}));
        if (fieldsData?.requiresFormulaOverride) {
          setFormulaOverridePrompt({
            mode: "fixedFields",
            conflicts: fieldsData.formulaConflicts || [],
            message: fmtErr(fieldsData.error || ""),
          });
          setSaving(false);
          setSavingMessage("");
          return;
        }
        if (!fieldsRes.ok || !fieldsData?.success) {
          setError(fmtErr(fieldsData?.error || "Failed to update retainer details."));
          setSaving(false);
          setSavingMessage("");
          return;
        }
      }

      if (startChanged) {
        setSavingMessage("Updating start date and adjusting billing periods...");
        const res = await fetch("/api/triage", {
          method: "POST", headers: { "Content-Type": "application/json" },
          body: JSON.stringify({
            action: "change_retainer_start_date",
            clientName: clientName || "",
            clientId,
            client: job.client, jobName: latestJobName, parentRowNum: job.parentRowNum,
            ...(job.jobUuid ? { jobUuid: job.jobUuid } : {}),
            ...(job.retainerSeriesId ? { retainerSeriesId: job.retainerSeriesId } : {}),
            newStartDate: isoToSheetDate(startDate),
            newEndDate: endChanged ? effectiveNewEndSheet : undefined,
            noEndDate,
            newMonthlyAmount: amountChanged ? parsedWholeAmount : undefined,
          }),
        });
        const data = await res.json().catch(() => ({}));
        if (!res.ok || !data?.success) { setError(fmtErr(data?.error || "Failed to change start date")); setSaving(false); setSavingMessage(""); return; }
        onClose();
        if (onNeedsReload) onNeedsReload();
        return;
      }

      if (endChanged) {
        setSavingMessage("Updating end date - this can take a little while if billing periods need to be added or removed...");
        const res = await fetch("/api/triage", {
          method: "POST", headers: { "Content-Type": "application/json" },
          body: JSON.stringify({
            action: "change_retainer_end_date",
            clientName: clientName || "",
            clientId,
            client: job.client, jobName: latestJobName, parentRowNum: job.parentRowNum,
            ...(job.jobUuid ? { jobUuid: job.jobUuid } : {}),
            ...(job.retainerSeriesId ? { retainerSeriesId: job.retainerSeriesId } : {}),
            newEndDate: effectiveNewEndSheet,
            noEndDate,
          }),
        });
        const data = await res.json().catch(() => ({}));
        if (!res.ok || !data?.success) { setError(fmtErr(data?.error || (data?.blocked ? data.error : "Failed to change end date"))); setSaving(false); setSavingMessage(""); return; }
      }

      if (amountChanged && !startChanged) {
        setSavingMessage("Updating monthly amount for the retainer...");
        const res = await fetch("/api/triage", {
          method: "POST", headers: { "Content-Type": "application/json" },
          body: JSON.stringify({
            action: "change_retainer_monthly_amount",
            clientName: clientName || "",
            clientId, client: job.client, jobName: latestJobName, parentRowNum: job.parentRowNum,
            ...(job.jobUuid ? { jobUuid: job.jobUuid } : {}),
            ...(job.retainerSeriesId ? { retainerSeriesId: job.retainerSeriesId } : {}),
            changeWholeRetainer: true,
            newMonthlyAmount: parsedWholeAmount,
          }),
        });
        const data = await res.json().catch(() => ({}));
        if (!res.ok || !data?.success) { setError(fmtErr(data?.error || "Failed to change monthly amount")); setSaving(false); setSavingMessage(""); return; }
      }

      if (endChanged || amountChanged || extraFieldsChanged) {
        onClose();
        if (onNeedsReload) onNeedsReload();
        return;
      }

      onClose();
    } catch (e) { setError(fmtErr(e.message)); setSaving(false); setSavingMessage(""); }
  };

  const saveAmountChange = async () => {
    setError("");
    if (!changeMonth) { setError("Please select the month the change takes effect."); return; }
    const parsedAmount = parseFloat(newAmount);
    if (!newAmount || isNaN(parsedAmount) || parsedAmount <= 0) { setError("Please enter a new monthly amount greater than zero."); return; }
    if (minSplitMonth && changeMonth < minSplitMonth) {
      setError(`The change month must be ${minSplitMonth} or later. To change the whole retainer amount from the beginning, use the previous screen.`);
      return;
    }
    if (jobEndISO && changeMonth > jobEndISO.slice(0, 7)) {
      setError("The change month is after the job's current end date - please pick an earlier month, or extend the end date first.");
      return;
    }
    setSaving(true);
    try {
      setSavingMessage("Splitting the retainer at the new amount - this can take a little while...");
      const [yr, mo] = changeMonth.split("-").map(Number);
      const res = await fetch("/api/triage", {
        method: "POST", headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          action: "change_retainer_monthly_amount",
          clientName: clientName || "",
          clientId, client: job.client, jobName: job.jobName, parentRowNum: job.parentRowNum,
          ...(job.jobUuid ? { jobUuid: job.jobUuid } : {}),
          ...(job.retainerSeriesId ? { retainerSeriesId: job.retainerSeriesId } : {}),
          changeMonth: mo - 1, changeYear: yr, newMonthlyAmount: parsedAmount,
        }),
      });
      const data = await res.json().catch(() => ({}));
      if (!res.ok || !data?.success) { setError(fmtErr(data?.error || "Failed to change monthly amount")); setSaving(false); setSavingMessage(""); return; }
      onClose();
      if (onNeedsReload) onNeedsReload();
    } catch (e) { setError(fmtErr(e.message)); setSaving(false); setSavingMessage(""); }
  };

  const saveVariableSeriesSettings = async () => {
    setError("");
    if (!jobName.trim()) { setError("Job name cannot be blank."); return; }
    const parsedRev = parseFloat(varBaseRev);
    const parsedDc = varBaseDc === "" ? 0 : parseFloat(varBaseDc);
    const parsedSendDay = parseInt(varSendDay, 10) || 28;
    if (isNaN(parsedRev) || parsedRev <= 0) { setError("Base monthly revenue must be greater than zero."); return; }
    if (isNaN(parsedDc) || parsedDc < 0) { setError("Base monthly direct costs cannot be negative."); return; }
    if (parsedSendDay < 1 || parsedSendDay > 28) { setError("Invoice send day must be between 1 and 28."); return; }
    const varDateCheck = validateDateRange(jobStartISO, endDate, {
      allowNoEndDate: noEndDate,
      requireStart: false,
      requireEnd: !noEndDate,
    });
    if (!varDateCheck.valid) {
      setError(varDateCheck.error || "Please enter a valid end date or tick 'No end date'.");
      return;
    }

    setSaving(true);
    try {
      const activeJobName = currentJobNameRef.current || job.jobName;
      const nameChanged = jobName.trim() !== activeJobName;
      let latestSeriesName = activeJobName;
      if (nameChanged) {
        setSavingMessage("Renaming variable retainer series...");
        const renameRes = await fetch("/api/triage", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({
            action: "rename_retainer_job",
            clientName: clientName || "",
            clientId,
            oldClient: job.client,
            oldJobName: activeJobName,
            newJobName: jobName.trim(),
            parentRowNum: job.parentRowNum,
            ...(job.jobUuid ? { jobUuid: job.jobUuid } : {}),
            ...(job.retainerSeriesId ? { retainerSeriesId: job.retainerSeriesId } : {}),
          }),
        });
        const renameData = await renameRes.json().catch(() => ({}));
        if (!renameRes.ok || !renameData?.success) {
          setError(fmtErr(renameData?.error || "Failed to rename series."));
          setSaving(false);
          setSavingMessage("");
          return;
        }
        latestSeriesName = jobName.trim();
        currentJobNameRef.current = latestSeriesName;
        if (onRenamedInPlace) onRenamedInPlace(latestSeriesName);
      }

      setSavingMessage("Updating base forecasts and runway...");
      const [effY, effM] = String(varEffectiveMonth || "").split("-").map(Number);
      const effectiveEnd = noEndDate ? NO_END_DATE_SHEET_VALUE : isoToSheetDate(endDate);
      const baseRes = await fetch("/api/triage", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          action: "update_variable_retainer_base",
          clientName: clientName || "",
          clientId,
          client: job.client,
          seriesName: latestSeriesName,
          ...(job.jobUuid ? { jobUuid: job.jobUuid } : {}),
          ...(job.retainerSeriesId ? { retainerSeriesId: job.retainerSeriesId } : {}),
          effectiveYear: effY || undefined,
          effectiveMonth: effM ? effM - 1 : undefined,
          baseRevenue: parsedRev,
          baseDirectCosts: parsedDc,
          sendDay: parsedSendDay,
          endDate: effectiveEnd,
          noEndDate,
        }),
      });
      const baseData = await baseRes.json().catch(() => ({}));
      if (!baseRes.ok || !baseData?.success) {
        setError(fmtErr(baseData?.error || "Failed to update base forecasts."));
        setSaving(false);
        setSavingMessage("");
        return;
      }
      onClose();
      if (onNeedsReload) onNeedsReload();
    } catch (e) {
      setError(fmtErr(e.message));
      setSaving(false);
      setSavingMessage("");
    }
  };

  const saveVariableMonthOverride = async (mr, resetToBase = false, confirmFormulaOverride = false) => {
    const isConfirmedOverride = confirmFormulaOverride === true;
    setError("");
    const draft = monthDrafts[mr.rowNum] || {};
    const revVal = parseFloat(draft.revenue);
    const dcVal = parseFloat(draft.directCosts);
    if (!resetToBase && (isNaN(revVal) || revVal < 0 || isNaN(dcVal) || dcVal < 0)) {
      setError("Monthly revenue and direct costs must be zero or greater.");
      return;
    }
    setSavingMonthRow(mr.rowNum);
    try {
      const res = await fetch("/api/triage", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          action: "update_variable_retainer_month",
          clientName: clientName || "",
          clientId,
          rowNum: mr.rowNum,
          ...(mr.jobUuid || job.jobUuid ? { jobUuid: mr.jobUuid || job.jobUuid } : {}),
          ...(mr.retainerSeriesId || job.retainerSeriesId ? { retainerSeriesId: mr.retainerSeriesId || job.retainerSeriesId } : {}),
          ...(mr.retainerPeriodId ? { retainerPeriodId: mr.retainerPeriodId } : {}),
          revenue: resetToBase ? undefined : revVal,
          directCosts: resetToBase ? undefined : dcVal,
          resetToBase,
          ...(isConfirmedOverride ? { confirmFormulaOverride: true } : {}),
        }),
      });
      const data = await res.json().catch(() => ({}));
      if (data?.requiresFormulaOverride) {
        setFormulaOverridePrompt({
          conflicts: data.formulaConflicts || [],
          message: fmtErr(data.error || ""),
          mr,
          resetToBase,
        });
        return;
      }
      if (!res.ok || !data?.success) {
        setError(fmtErr(data?.error || "Failed to update month."));
        return;
      }
      const savedRowDraft = {
        revenue: String(data.revenue ?? revVal),
        directCosts: String(data.directCosts ?? dcVal),
      };
      baselineStateRef.current = {
        ...baselineStateRef.current,
        monthDrafts: {
          ...baselineStateRef.current.monthDrafts,
          [mr.rowNum]: savedRowDraft,
        },
      };
      setMonthDrafts((prev) => ({
        ...prev,
        [mr.rowNum]: savedRowDraft,
      }));
      if (onNeedsReload) onNeedsReload();
    } catch (e) {
      setError(fmtErr(e.message));
    } finally {
      setSavingMonthRow(null);
    }
  };

  const inputStyle = { width: "100%", padding: "7px 9px", border: "1px solid #ddd", borderRadius: "5px", fontSize: "14px", boxSizing: "border-box" };
  const labelStyle = { display: "block", fontSize: "11px", fontWeight: "600", color: "#666", marginBottom: "3px" };

  const modalContent = (
    <div
      role="dialog"
      aria-modal="true"
      aria-label={`Edit retainer - ${job.client}`}
      style={{
        position: "fixed",
        top: mobileViewport ? `${mobileViewport.offsetTop}px` : 0,
        left: 0,
        right: 0,
        bottom: mobileViewport ? "auto" : 0,
        height: mobileViewport ? `${mobileViewport.height}px` : undefined,
        background: "rgba(0,0,0,0.5)",
        zIndex: 1000,
        display: "flex",
        alignItems: mobileViewport ? "stretch" : "center",
        justifyContent: "center",
        padding: mobileViewport ? "8px" : "16px",
        boxSizing: "border-box",
      }}
      onClick={e => { if (e.target === e.currentTarget) close(); }}>
      <div
        className="retainers-edit-modal-card"
        style={{
          background: "#fff",
          borderRadius: "12px",
          width: mobileViewport ? "100%" : (isVarRet ? "min(94vw, 680px)" : "min(92vw, 520px)"),
          maxWidth: mobileViewport ? "100%" : (isVarRet ? "680px" : "520px"),
          height: mobileViewport ? "100%" : undefined,
          maxHeight: mobileViewport ? "100%" : "min(88dvh, calc(100vh - 32px))",
          display: "flex",
          flexDirection: "column",
          overflow: "hidden",
          boxShadow: "0 20px 60px rgba(0,0,0,0.3)",
        }}
      >
        <div style={{
          display: "flex",
          justifyContent: "space-between",
          alignItems: "center",
          padding: mobileViewport ? "14px 16px 12px" : "20px 24px 14px",
          borderBottom: "1px solid #f1f5f9",
          flexShrink: 0,
        }}>
          <div style={{ display: "flex", alignItems: "center", gap: "8px" }}>
            <h3 style={{ margin: 0, fontSize: "15px", fontWeight: "700" }}>Edit retainer - {job.client}</h3>
            {isVarRet && (
              <span style={{ fontSize: "10px", padding: "2px 7px", borderRadius: "999px", background: "#e0f2fe", color: "#0369a1", border: "1px solid #bae6fd", fontWeight: "600" }}>
                Variable
              </span>
            )}
          </div>
          {!saving && <button onClick={close} style={{ background: "none", border: "none", fontSize: "22px", cursor: "pointer", color: "#999" }}>×</button>}
        </div>

        <div
          ref={bodyRef}
          onFocusCapture={(e) => scrollFieldIntoViewOnMobile(e.target, bodyRef.current)}
          style={{
            flex: 1,
            minHeight: 0,
            overflowY: "auto",
            padding: mobileViewport ? "14px 16px 18px" : "16px 24px 24px",
            overscrollBehavior: "contain",
          }}
        >
        {isVarRet ? (
          saving ? (
            <div style={{ padding: "30px 10px", display: "flex", flexDirection: "column", alignItems: "center", gap: "14px", textAlign: "center" }}>
              <Spinner size={32} color="#0284c7" />
              <div style={{ fontSize: "14px", color: "#0369a1", fontWeight: "600" }}>{savingMessage || "Saving..."}</div>
              <div style={{ fontSize: "12px", color: "#999" }}>Please don&apos;t close this window until it&apos;s done.</div>
            </div>
          ) : (
            <>
              <div style={{ display: "flex", gap: "8px", marginBottom: "14px", borderBottom: "1px solid #e2e8f0", paddingBottom: "8px" }}>
                <button
                  type="button"
                  onClick={() => { setVarTab("series"); setError(""); }}
                  style={{
                    padding: "6px 12px",
                    borderRadius: "6px",
                    border: "none",
                    background: varTab === "series" ? "#e0f2fe" : "transparent",
                    color: varTab === "series" ? "#0369a1" : "#64748b",
                    fontSize: "12.5px",
                    fontWeight: "600",
                    cursor: "pointer"
                  }}
                >
                  Series settings
                </button>
                <button
                  type="button"
                  onClick={() => { setVarTab("months"); setError(""); }}
                  style={{
                    padding: "6px 12px",
                    borderRadius: "6px",
                    border: "none",
                    background: varTab === "months" ? "#e0f2fe" : "transparent",
                    color: varTab === "months" ? "#0369a1" : "#64748b",
                    fontSize: "12.5px",
                    fontWeight: "600",
                    cursor: "pointer"
                  }}
                >
                  Monthly overrides ({(job.rows || []).length})
                </button>
              </div>

              {varTab === "series" ? (
                <>
                  <div style={{ display: "grid", gap: "12px" }}>
                    <div>
                      <label style={labelStyle}>Job name</label>
                      <input style={inputStyle} value={jobName} onChange={e => setJobName(e.target.value)} />
                    </div>
                    <div style={{ display: "grid", gridTemplateColumns: "1fr 1fr", gap: "10px" }}>
                      <div>
                        <label style={labelStyle}>Start date</label>
                        <DateInput outputFormat="iso" style={{ ...inputStyle, background: "#f9fafb", color: "#64748b", cursor: "not-allowed" }} value={jobStartISO} disabled />
                      </div>
                      <div>
                        <div style={{ display: "flex", justifyContent: "space-between", alignItems: "center", marginBottom: "3px" }}>
                          <label style={{ ...labelStyle, marginBottom: 0 }}>End date</label>
                          <label style={{ display: "inline-flex", alignItems: "center", gap: "4px", fontSize: "11px", fontWeight: "600", color: "#475569", cursor: "pointer", userSelect: "none" }}>
                            <input type="checkbox" checked={noEndDate} onChange={e => setNoEndDate(e.target.checked)} style={{ margin: 0, cursor: "pointer" }} />
                            No end date
                          </label>
                        </div>
                        {noEndDate ? (
                          <input type="text" style={{ ...inputStyle, background: "#f8fafc", color: "#64748b", cursor: "not-allowed" }} value="No end date" disabled />
                        ) : (
                          <DateInput outputFormat="iso" style={inputStyle} value={endDate} onChange={e => setEndDate(e.target.value)} min={jobStartISO || undefined} />
                        )}
                      </div>
                    </div>
                  </div>

                  <div style={{ marginTop: "14px", padding: "14px", background: "#f0f9ff", borderRadius: "8px", border: "1px solid #bae6fd" }}>
                    <div style={{ fontSize: "13px", fontWeight: "600", color: "#0369a1", marginBottom: "8px" }}>Base forecasts from selected month onward</div>
                    <div style={{ display: "grid", gridTemplateColumns: "1fr 1fr", gap: "10px" }}>
                      <div>
                        <label style={labelStyle}>Base monthly revenue ({currencySymbol})</label>
                        <input type="number" step="0.01" style={inputStyle} value={varBaseRev} onChange={e => setVarBaseRev(e.target.value)} />
                      </div>
                      <div>
                        <label style={labelStyle}>Base monthly direct costs ({currencySymbol})</label>
                        <input type="number" step="0.01" style={inputStyle} value={varBaseDc} onChange={e => setVarBaseDc(e.target.value)} />
                      </div>
                      <div>
                        <label style={labelStyle}>Update base rates from</label>
                        <input type="month" min={MIN_INPUT_MONTH} max={MAX_INPUT_MONTH} style={inputStyle} value={varEffectiveMonth} onChange={e => setVarEffectiveMonth(e.target.value)} />
                      </div>
                      <div>
                        <label style={labelStyle}>Invoice send day (1–28)</label>
                        <input type="number" min="1" max="28" style={inputStyle} value={varSendDay} onChange={e => setVarSendDay(e.target.value)} />
                      </div>
                    </div>
                    <div style={{ fontSize: "11px", color: "#475569", marginTop: "8px", lineHeight: 1.4 }}>
                      Applies to uninvoiced, non-overridden months from the selected month onward. Months with sent invoices or manual overrides keep their values.
                    </div>
                  </div>

                  {error && <div style={{ fontSize: "12px", color: "#d32f2f", background: "#fff5f5", padding: "8px", borderRadius: "4px", marginTop: "12px" }}>{error}</div>}

                  <div style={{ display: "flex", gap: "8px", marginTop: "18px", alignItems: "center", justifyContent: "space-between", flexWrap: "wrap" }}>
                    {!hasRealInvoices && (
                      confirmDelete ? (
                        <div style={{ display: "inline-flex", alignItems: "center", gap: "6px", flexWrap: "wrap", background: "#fef2f2", border: "1px solid #fecaca", padding: "6px 10px", borderRadius: "6px" }}>
                          <span style={{ fontSize: "12px", fontWeight: "600", color: "#991b1b" }}>Delete this retainer?</span>
                          <button type="button" onClick={() => setConfirmDelete(false)} disabled={deleting} style={{ padding: "4px 8px", borderRadius: "4px", border: "1px solid #cbd5e1", background: "#fff", color: "#475569", fontSize: "11.5px", cursor: "pointer" }}>
                            Cancel
                          </button>
                          <button type="button" onClick={executeDeleteRetainer} disabled={deleting} style={{ padding: "4px 10px", borderRadius: "4px", border: "none", background: "#dc2626", color: "#fff", fontSize: "11.5px", fontWeight: "600", cursor: "pointer" }}>
                            {deleting ? "Deleting..." : "Confirm delete"}
                          </button>
                        </div>
                      ) : (
                        <button
                          type="button"
                          onClick={() => setConfirmDelete(true)}
                          disabled={saving || deleting}
                          style={{
                            padding: "8px 14px",
                            background: "#fff",
                            border: "1px solid #fca5a5",
                            color: "#dc2626",
                            borderRadius: "6px",
                            cursor: saving || deleting ? "not-allowed" : "pointer",
                            fontSize: "13px",
                            fontWeight: "600",
                          }}
                        >
                          Delete retainer
                        </button>
                      )
                    )}
                    <div style={{ marginLeft: !hasRealInvoices ? "0" : "auto", display: "flex", gap: "8px" }}>
                      <button onClick={close} disabled={saving || deleting}
                        style={{ padding: "8px 16px", background: "#f5f5f5", border: "1px solid #ddd", borderRadius: "6px", cursor: "pointer", fontSize: "13px" }}>Cancel</button>
                      <button onClick={saveVariableSeriesSettings} disabled={saving || deleting}
                        style={{ padding: "8px 20px", background: "#0284c7", color: "#fff", border: "none", borderRadius: "6px", cursor: "pointer", fontSize: "13px", fontWeight: "600" }}>
                        Save changes
                      </button>
                    </div>
                  </div>
                </>
              ) : (
                <>
                  <div style={{ maxHeight: "420px", overflowY: "auto", display: "flex", flexDirection: "column", gap: "8px" }}>
                    {(job.rows || []).map((mr, mIdx) => {
                      const monthLabel = getRetainerRowMonthLabel(mr, mIdx, job);
                      const draft = monthDrafts[mr.rowNum] || { revenue: "0", directCosts: "0" };
                      const isRowSaving = savingMonthRow === mr.rowNum;
                      const isOverridden = Boolean(mr.isRevOverridden || mr.isDcOverridden);
                      const hasRealInv = (mr.invoiceSlots || []).some((s) => {
                        const r = String(s.ref || "").trim();
                        const st = String(s.status || "").trim().toLowerCase();
                        return (r && !isPlaceholderInvoice(r, st)) || st.includes("sent") || st.includes("paid");
                      });
                      const realBills = (mr.expenseSlots || []).filter((es) => {
                        const amt = parseFloat(stripCurrency(es.amount)) || 0;
                        const desc = String(es.description || "").trim().toLowerCase();
                        const tid = String(es.transactionId || "").trim().toLowerCase();
                        const st = String(es.status || "").trim().toLowerCase();
                        return amt > 0 && ((!tid.startsWith("place-exp") && !desc.startsWith("placeholder")) || st === "paid" || st === "received");
                      });
                      return (
                        <div key={mr.rowNum || mIdx} style={{ padding: "10px 12px", borderRadius: "8px", border: "1px solid #e2e8f0", background: "#f8fafc", display: "grid", gridTemplateColumns: "110px 1fr 1fr auto", gap: "8px", alignItems: "center" }}>
                          <div>
                            <div style={{ fontSize: "12.5px", fontWeight: "700", color: "#0f172a" }}>{monthLabel}</div>
                            <div style={{ fontSize: "10px", color: hasRealInv ? "#15803d" : (isOverridden ? "#b45309" : "#64748b"), fontWeight: "600" }}>
                              {hasRealInv ? "Invoiced" : (isOverridden ? "Overridden" : "Base forecast")}
                            </div>
                            {realBills.length > 0 && (
                              <div style={{ fontSize: "10px", color: "#64748b" }}>{realBills.length} {realBills.length === 1 ? "bill" : "bills"}</div>
                            )}
                          </div>
                          <div>
                            <label style={{ ...labelStyle, marginBottom: "2px" }}>Revenue ({currencySymbol})</label>
                            <input
                              type="number"
                              step="0.01"
                              style={{ ...inputStyle, fontSize: "13px", padding: "5px 7px" }}
                              value={draft.revenue}
                              disabled={isRowSaving}
                              onChange={e => setMonthDrafts(prev => ({ ...prev, [mr.rowNum]: { ...draft, revenue: e.target.value } }))}
                            />
                          </div>
                          <div>
                            <label style={{ ...labelStyle, marginBottom: "2px" }}>Direct costs ({currencySymbol})</label>
                            <input
                              type="number"
                              step="0.01"
                              style={{ ...inputStyle, fontSize: "13px", padding: "5px 7px" }}
                              value={draft.directCosts}
                              disabled={isRowSaving}
                              onChange={e => setMonthDrafts(prev => ({ ...prev, [mr.rowNum]: { ...draft, directCosts: e.target.value } }))}
                            />
                          </div>
                          <div style={{ display: "flex", flexDirection: "column", gap: "4px", marginTop: "14px" }}>
                            <button
                              type="button"
                              disabled={isRowSaving}
                              onClick={() => saveVariableMonthOverride(mr, false)}
                              style={{ padding: "5px 10px", borderRadius: "5px", border: "none", background: "#0284c7", color: "#fff", fontSize: "11px", fontWeight: "600", cursor: "pointer" }}
                            >
                              {isRowSaving ? "Saving..." : "Save"}
                            </button>
                            {isOverridden && (
                              <button
                                type="button"
                                disabled={isRowSaving}
                                onClick={() => saveVariableMonthOverride(mr, true)}
                                style={{ padding: "3px 8px", borderRadius: "5px", border: "1px solid #cbd5e1", background: "#fff", color: "#475569", fontSize: "10px", fontWeight: "600", cursor: "pointer" }}
                              >
                                Reset to base
                              </button>
                            )}
                          </div>
                        </div>
                      );
                    })}
                  </div>
                  {error && <div style={{ fontSize: "12px", color: "#d32f2f", background: "#fff5f5", padding: "8px", borderRadius: "4px", marginTop: "10px" }}>{error}</div>}
                  <div style={{ display: "flex", justifyContent: "flex-end", marginTop: "16px" }}>
                    <button onClick={close} style={{ padding: "8px 16px", background: "#f5f5f5", border: "1px solid #ddd", borderRadius: "6px", cursor: "pointer", fontSize: "13px" }}>Close</button>
                  </div>
                </>
              )}
            </>
          )
        ) : saving ? (
          <div style={{ padding: "30px 10px", display: "flex", flexDirection: "column", alignItems: "center", gap: "14px", textAlign: "center" }}>
            <Spinner size={32} color="#7c3aed" />
            <div style={{ fontSize: "14px", color: "#5b21b6", fontWeight: "600" }}>{savingMessage || "Saving..."}</div>
            <div style={{ fontSize: "12px", color: "#999" }}>Please don&apos;t close this window until it&apos;s done.</div>
          </div>
        ) : !changingAmount ? (
          <>
            <div style={{ display: "grid", gap: "12px" }}>
              <div>
                <label style={labelStyle}>Job name</label>
                <input style={inputStyle} value={jobName} onChange={e => setJobName(e.target.value)} />
              </div>
              <div style={{ display: "grid", gridTemplateColumns: "1fr 1fr 1fr", gap: "10px" }}>
                <div>
                  <label style={labelStyle}>Monthly direct costs ({currencySymbol})</label>
                  <input type="number" step="0.01" style={inputStyle} value={directCosts} onChange={e => setDirectCosts(e.target.value)} />
                </div>
                <div>
                  <label style={labelStyle}>VAT?</label>
                  <select style={inputStyle} value={vat} onChange={e => setVat(e.target.value)}>
                    <option value="No">No</option>
                    <option value="Yes">Yes</option>
                  </select>
                </div>
                <div>
                  <label style={labelStyle}>Project code</label>
                  <input style={inputStyle} value={projectCode} onChange={e => setProjectCode(e.target.value)} placeholder="Optional" />
                </div>
              </div>
              <div>
                <label style={labelStyle}>Start date</label>
                <DateInput
                  outputFormat="iso"
                  style={inputStyle}
                  value={startDate}
                  onChange={e => setStartDate(e.target.value)}
                  max={endDate || undefined}
                />
              </div>
              <div>
                <div style={{ display: "flex", justifyContent: "space-between", alignItems: "center", marginBottom: "3px" }}>
                  <label style={{ ...labelStyle, marginBottom: 0 }}>End date</label>
                  <label style={{ display: "inline-flex", alignItems: "center", gap: "4px", fontSize: "11px", fontWeight: "600", color: "#475569", cursor: "pointer", userSelect: "none" }}>
                    <input
                      type="checkbox"
                      checked={noEndDate}
                      onChange={e => setNoEndDate(e.target.checked)}
                      style={{ margin: 0, cursor: "pointer" }}
                    />
                    No end date
                  </label>
                </div>
                {noEndDate ? (
                  <input
                    type="text"
                    style={{ ...inputStyle, background: "#f8fafc", color: "#64748b", cursor: "not-allowed" }}
                    value="No end date"
                    disabled
                  />
                ) : (
                  <DateInput outputFormat="iso" style={inputStyle} value={endDate} onChange={e => setEndDate(e.target.value)} min={startDate || undefined} />
                )}
              </div>
            </div>

            <div style={{ marginTop: "16px", padding: "14px", background: "#f5f3ff", borderRadius: "8px", border: "1px solid #ddd6fe" }}>
              <div style={{ display: "flex", justifyContent: "space-between", alignItems: "center", gap: "8px", marginBottom: "6px", flexWrap: "wrap" }}>
                <div style={{ fontSize: "13px", fontWeight: "600", color: "#5b21b6" }}>Monthly amount</div>
                {typeof onOpenChangeSendDates === "function" && !isReadOnly && (
                  <button
                    type="button"
                    onClick={() => onOpenChangeSendDates(job)}
                    style={{
                      padding: "4px 10px",
                      borderRadius: "6px",
                      border: "1px solid #c4b5fd",
                      background: "#ffffff",
                      color: "#5b21b6",
                      fontSize: "11.5px",
                      fontWeight: "600",
                      cursor: "pointer",
                    }}
                  >
                    Change expected send dates
                  </button>
                )}
              </div>
              {!hasRealInvoices ? (
                <div>
                  <div style={{ display: "flex", alignItems: "center", gap: "8px", marginBottom: "6px" }}>
                    <span style={{ fontSize: "15px", fontWeight: "600", color: "#374151" }}>{currencySymbol}</span>
                    <input
                      type="number"
                      step="0.01"
                      style={{ ...inputStyle, width: "160px", padding: "6px 8px" }}
                      value={wholeRetainerAmount}
                      onChange={e => setWholeRetainerAmount(e.target.value)}
                    />
                    <span style={{ fontSize: "13px", color: "#6b7280" }}>/month</span>
                  </div>
                  <div style={{ fontSize: "11px", color: "#6b7280", marginBottom: "10px" }}>
                    Applies to the whole retainer since no invoices have been sent yet.
                  </div>
                  <button
                    type="button"
                    onClick={() => { setChangingAmount(true); setError(""); }}
                    style={{ background: "none", border: "none", color: "#7c3aed", fontSize: "12px", fontWeight: "600", cursor: "pointer", padding: 0, textDecoration: "underline" }}
                  >
                    Or split / change from a future month →
                  </button>
                </div>
              ) : (
                <div>
                  <div style={{ fontSize: "13px", color: "#333", marginBottom: "8px" }}>
                    Current: {/^[£$€]/.test(String(job.revenue)) ? job.revenue : `${currencySymbol}${job.revenue}`}/month
                  </div>
                  <button
                    onClick={() => { setChangingAmount(true); setError(""); }}
                    style={{ padding: "7px 14px", background: "#fff", border: "1px solid #7c3aed", color: "#7c3aed", borderRadius: "6px", cursor: "pointer", fontSize: "13px", fontWeight: "600" }}
                  >
                    Change monthly amount (split at future month)…
                  </button>
                </div>
              )}
            </div>

            {(() => {
              const slotDataForVar = extractJobRawSlotsForEligibility(job);
              const varConvertEligibility = evaluateVariableRetainerConversionEligibility({
                isVariableRetainer: isVarRet,
                isVariableRetainerSeries: false,
                isPipeline: false,
                isReadOnly,
                isCrmDeal: false,
                hasExternalSheetLinks: Boolean(
                  job?.externalSheetLinks?.revenue?.spreadsheetId ||
                  job?.externalSheetLinks?.directCosts?.spreadsheetId ||
                  job?.rows?.[0]?.externalSheetLinks?.revenue?.spreadsheetId ||
                  job?.rows?.[0]?.externalSheetLinks?.directCosts?.spreadsheetId
                ),
                invoices: slotDataForVar.invoices,
                expenses: slotDataForVar.expenses,
                isAdmin: isSysAdmin,
              });
              return (
                <div style={{ marginTop: "12px", padding: "12px 14px", background: "#f0f9ff", borderRadius: "8px", border: "1px solid #bae6fd" }}>
                  <div style={{ display: "flex", justifyContent: "space-between", alignItems: "center", gap: "10px", flexWrap: "wrap" }}>
                    <div>
                      <div style={{ fontSize: "12.5px", fontWeight: "600", color: "#0369a1" }}>Variable-rate retainer</div>
                      <div style={{ fontSize: "11px", color: "#475569", marginTop: "2px" }}>
                        {varConvertEligibility.eligible
                          ? "Track each month independently from your base rates."
                          : varConvertEligibility.reason}
                      </div>
                    </div>
                    <button
                      type="button"
                      disabled={!varConvertEligibility.eligible || saving || deleting}
                      title={varConvertEligibility.eligible ? "Convert to variable-rate retainer" : varConvertEligibility.reason}
                      onClick={() => {
                        if (varConvertEligibility.eligible) setShowConvertVarModal(true);
                      }}
                      style={{
                        padding: "6px 12px",
                        borderRadius: "6px",
                        border: `1px solid ${varConvertEligibility.eligible ? "#0284c7" : "#cbd5e1"}`,
                        background: varConvertEligibility.eligible ? "#ffffff" : "#f1f5f9",
                        color: varConvertEligibility.eligible ? "#0284c7" : "#94a3b8",
                        fontSize: "12px",
                        fontWeight: "600",
                        cursor: varConvertEligibility.eligible ? "pointer" : "not-allowed",
                        whiteSpace: "nowrap",
                      }}
                    >
                      Convert to variable rate
                    </button>
                  </div>
                </div>
              );
            })()}

            {error && <div style={{ fontSize: "12px", color: "#d32f2f", background: "#fff5f5", padding: "8px", borderRadius: "4px", marginTop: "12px" }}>{error}</div>}

            <div style={{ display: "flex", gap: "8px", marginTop: "20px", alignItems: "center", justifyContent: "space-between", flexWrap: "wrap" }}>
              {!hasRealInvoices && (
                confirmDelete ? (
                  <div style={{ display: "inline-flex", alignItems: "center", gap: "6px", flexWrap: "wrap", background: "#fef2f2", border: "1px solid #fecaca", padding: "6px 10px", borderRadius: "6px" }}>
                    <span style={{ fontSize: "12px", fontWeight: "600", color: "#991b1b" }}>Delete this retainer and all entries?</span>
                    <button
                      type="button"
                      onClick={() => setConfirmDelete(false)}
                      disabled={deleting}
                      style={{ padding: "4px 8px", borderRadius: "4px", border: "1px solid #cbd5e1", background: "#fff", color: "#475569", fontSize: "11.5px", cursor: "pointer" }}
                    >
                      Cancel
                    </button>
                    <button
                      type="button"
                      onClick={executeDeleteRetainer}
                      disabled={deleting}
                      style={{ padding: "4px 10px", borderRadius: "4px", border: "none", background: "#dc2626", color: "#fff", fontSize: "11.5px", fontWeight: "600", cursor: "pointer" }}
                    >
                      {deleting ? "Deleting..." : "Confirm delete"}
                    </button>
                  </div>
                ) : (
                  <button
                    type="button"
                    onClick={() => setConfirmDelete(true)}
                    disabled={saving || deleting}
                    style={{
                      padding: "8px 14px",
                      background: "#fff",
                      border: "1px solid #fca5a5",
                      color: "#dc2626",
                      borderRadius: "6px",
                      cursor: saving || deleting ? "not-allowed" : "pointer",
                      fontSize: "13px",
                      fontWeight: "600",
                      display: "inline-flex",
                      alignItems: "center",
                      gap: "6px",
                      transition: "all 0.15s ease"
                    }}
                    title="Delete this retainer (only available when there are no real invoices)"
                  >
                    {deleting ? <><Spinner size={12} color="#dc2626" /> Deleting...</> : "Delete retainer"}
                  </button>
                )
              )}
              <div style={{ marginLeft: !hasRealInvoices ? "0" : "auto", display: "flex", gap: "8px" }}>
                <button onClick={close} disabled={saving || deleting}
                  style={{ padding: "8px 16px", background: "#f5f5f5", border: "1px solid #ddd", borderRadius: "6px", cursor: "pointer", fontSize: "13px" }}>Cancel</button>
                <button onClick={() => saveNameAndDate(false)} disabled={saving || deleting}
                  style={{ padding: "8px 22px", background: saving ? "#4caf50" : "#0066cc", color: "#fff", border: "none", borderRadius: "6px", cursor: saving || deleting ? "default" : "pointer", fontSize: "13px", fontWeight: "600", opacity: saving || deleting ? 0.8 : 1 }}>
                  {saving ? "Saving..." : "Save changes"}
                </button>
              </div>
            </div>
          </>
        ) : (
          <>
            <div style={{ fontSize: "13px", color: "#666", marginBottom: "14px" }}>
              This will end the current retainer at the end of the month before your chosen month, and start a new retainer job from that month at the new amount.
            </div>
            <div style={{ display: "grid", gap: "12px" }}>
              <div>
                <label style={labelStyle}>Month the change takes effect</label>
                <input
                  type="month"
                  style={inputStyle}
                  value={changeMonth}
                  onChange={e => setChangeMonth(e.target.value)}
                  min={minSplitMonth || MIN_INPUT_MONTH}
                  max={jobEndISO ? jobEndISO.slice(0, 7) : MAX_INPUT_MONTH}
                />
                {latestInvoicedMonthLabel && minSplitMonthLabel ? (
                  <div style={{ fontSize: "11px", color: "#6b7280", marginTop: "5px", lineHeight: 1.4 }}>
                    Note: Months up to and including <strong>{latestInvoicedMonthLabel}</strong> cannot be selected because an invoice has already been sent for {latestInvoicedMonthLabel}. The earliest month you can split from is <strong>{minSplitMonthLabel}</strong>.
                  </div>
                ) : minSplitMonthLabel ? (
                  <div style={{ fontSize: "11px", color: "#6b7280", marginTop: "5px", lineHeight: 1.4 }}>
                    Note: Splitting takes effect from <strong>{minSplitMonthLabel}</strong> onwards. To change the monthly amount from the very start of the retainer, go back and edit the monthly amount directly.
                  </div>
                ) : null}
              </div>
              <div>
                <label style={labelStyle}>New monthly amount ({currencySymbol})</label>
                <input type="number" step="0.01" style={inputStyle} value={newAmount} onChange={e => setNewAmount(e.target.value)} />
              </div>
            </div>

            {error && <div style={{ fontSize: "12px", color: "#d32f2f", background: "#fff5f5", padding: "8px", borderRadius: "4px", marginTop: "12px" }}>{error}</div>}

            <div style={{ display: "flex", gap: "8px", marginTop: "20px", justifyContent: "space-between" }}>
              <button onClick={() => { setChangingAmount(false); setError(""); }} disabled={saving}
                style={{ padding: "8px 16px", background: "#f5f5f5", border: "1px solid #ddd", borderRadius: "6px", cursor: "pointer", fontSize: "13px" }}>← Back</button>
              <button onClick={saveAmountChange} disabled={saving}
                style={{ padding: "8px 22px", background: saving ? "#4caf50" : "#7c3aed", color: "#fff", border: "none", borderRadius: "6px", cursor: saving ? "default" : "pointer", fontSize: "13px", fontWeight: "600", opacity: saving ? 0.8 : 1 }}>
                {saving ? "Applying..." : "Apply change"}
              </button>
            </div>
          </>
        )}
        </div>
      </div>
      {showConvertVarModal && !isVarRet && (() => {
        const slotDataForVar = extractJobRawSlotsForEligibility(job);
        const varConvertEligibility = evaluateVariableRetainerConversionEligibility({
          isVariableRetainer: isVarRet,
          isVariableRetainerSeries: false,
          isPipeline: false,
          isReadOnly,
          isCrmDeal: false,
          hasExternalSheetLinks: Boolean(
            job?.externalSheetLinks?.revenue?.spreadsheetId ||
            job?.externalSheetLinks?.directCosts?.spreadsheetId ||
            job?.rows?.[0]?.externalSheetLinks?.revenue?.spreadsheetId ||
            job?.rows?.[0]?.externalSheetLinks?.directCosts?.spreadsheetId
          ),
          invoices: slotDataForVar.invoices,
          expenses: slotDataForVar.expenses,
          isAdmin: isSysAdmin,
        });
        return (
          <ConvertVariableRetainerModal
            job={job}
            tabName="Confirmed"
            clientName={clientName || ""}
            clientId={clientId || ""}
            eligibility={varConvertEligibility}
            isAdmin={isSysAdmin}
            onClose={() => setShowConvertVarModal(false)}
            onConverted={() => {
              if (typeof onNeedsReload === "function") onNeedsReload();
              if (typeof onClose === "function") onClose();
            }}
          />
        );
      })()}
      <FormulaOverrideConfirmModal
        isOpen={Boolean(formulaOverridePrompt)}
        conflicts={formulaOverridePrompt?.conflicts || []}
        message={formulaOverridePrompt?.message || ""}
        isAdmin={isSysAdmin}
        saving={savingMonthRow !== null}
        onCancel={() => setFormulaOverridePrompt(null)}
        onConfirm={() => {
          const prompt = formulaOverridePrompt;
          setFormulaOverridePrompt(null);
          if (prompt?.mode === "fixedFields") {
            saveNameAndDate(true);
          } else if (prompt?.mr) {
            saveVariableMonthOverride(prompt.mr, Boolean(prompt.resetToBase), true);
          }
        }}
      />
    </div>
  );

  if (typeof document !== "undefined") {
    return createPortal(modalContent, document.body);
  }
  return modalContent;
}