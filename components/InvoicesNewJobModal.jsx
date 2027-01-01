import React, { useState, useMemo, useEffect, useRef } from "react";
import { createPortal } from "react-dom";
import { useMobileVisualViewport, scrollFieldIntoViewOnMobile, getSafeAreaOverlayPadding } from "../hooks/useMobileVisualViewport";
import { useModalEscape } from "../hooks/useModalEscape";
import InvoiceCostMonthControl from "./InvoiceCostMonthControl";
import { extractSplitMonths } from "../services/splitHelper";
import Spinner from "./Spinner";
import { stripCurrency, parseSheetDate, toSheetDateFormat, calculatePaymentDate, validateDateRange, sanitizeSpreadsheetTerms } from "../utils/helpers";
import { useAuth } from "../hooks/useAuth";
import { useOptionalAppGlobals } from "../hooks/useAppGlobals";
import { resolveDirectCostsUiState } from "../utils/directCostsUiVisibility";
import DateInput from "./DateInput";
import { useCustomerPaymentStatsHint } from "../utils/useCustomerPaymentStatsHint";

export default function InvoicesNewJobModal({
  newJobData,
  invoicesClient,
  onClose,
  onSuccess = undefined,
  onMarkPullPending,
  surface = "pma",
  currencySymbol = "£",
  stageOnly = false,
  onStage = null,
  initialDraft = null,
  zIndex = 10050,
}) {
  const overlayZIndex = Math.max(10050, Number(zIndex) || 10050);
  const auth = /** @type {any} */ (useAuth?.() || {});
  const isReadOnly = Boolean(auth.user?.isReadOnly);
  const isAdmin = Boolean(surface !== "portal" && !auth.user?.isReadOnly && (auth.user?.isAdmin || auth.user?.role === "Admin"));
  const mobileViewport = useMobileVisualViewport(true);
  const bodyRef = useRef(null);
  const { inv } = newJobData;
  const appGlobals = useOptionalAppGlobals();
  const fullClientRecord = useMemo(() => {
    const map = appGlobals?.allClientsMap;
    if (!map || !invoicesClient) return invoicesClient || null;
    const byName = invoicesClient.clientName ? map[invoicesClient.clientName] : null;
    const byId = !byName && invoicesClient.clientId
      ? Object.values(map).find((c) => c?.clientId === invoicesClient.clientId)
      : null;
    const base = byName || byId || null;
    return base ? { ...base, ...invoicesClient } : invoicesClient;
  }, [appGlobals?.allClientsMap, invoicesClient]);
  const { showJobDirectCosts: showNewJobDc, jobDirectCostsLabel: newJobDcLabel } = useMemo(
    () => resolveDirectCostsUiState(fullClientRecord || {}),
    [fullClientRecord]
  );
  const invAmountNum = parseFloat(stripCurrency(inv?.amount)) || 0;

  const defaultDaysFallback = typeof invoicesClient?.defaultDaysToPay === "number" && !isNaN(invoicesClient.defaultDaysToPay)
    ? invoicesClient.defaultDaysToPay
    : 30;

  const { calculatedDays, hasExplicitOrDiff } = useMemo(() => {
    if (inv.daysToPay !== undefined && inv.daysToPay !== null && inv.daysToPay !== "") {
      const s = String(inv.daysToPay).trim();
      if (!/^[0-9]{4}[-/]/.test(s) && !/[A-Za-z]{3}/.test(s)) {
        const p = parseInt(s.replace(/[^\d-]/g, ""), 10);
        if (!isNaN(p) && p >= 0 && p <= 365) return { calculatedDays: p, hasExplicitOrDiff: true };
      }
    }
    if (inv.sentDate && inv.dueDate) {
      const s = parseSheetDate(inv.sentDate);
      const d = parseSheetDate(inv.dueDate);
      if (s && d) {
        const diff = Math.round((d.getTime() - s.getTime()) / 86400000);
        if (!isNaN(diff) && diff > 0) return { calculatedDays: diff, hasExplicitOrDiff: true };
        if (!isNaN(diff) && inv.status?.toLowerCase() === "paid") return { calculatedDays: 0, hasExplicitOrDiff: true };
      }
    }
    return { calculatedDays: defaultDaysFallback, hasExplicitOrDiff: false };
  }, [inv, defaultDaysFallback]);

  const { initialStartDate, initialEndDate } = useMemo(() => {
    if (inv.sentDate) {
      const s = parseSheetDate(inv.sentDate);
      if (s) {
        const y = s.getFullYear();
        const m = s.getMonth();
        const firstDay = new Date(y, m, 1);
        const lastDay = new Date(y, m + 1, 0);
        return {
          initialStartDate: toSheetDateFormat(firstDay),
          initialEndDate: toSheetDateFormat(lastDay),
        };
      }
    }
    return {
      initialStartDate: inv.sentDate || "",
      initialEndDate: inv.dueDate || "",
    };
  }, [inv.sentDate, inv.dueDate]);

  const isCreditNote = Boolean(
    inv?.isCreditNote ||
    String(inv?.invoiceType || "").toUpperCase() === "ACCRECCREDIT" ||
    String(inv?.invoiceType || "").toUpperCase() === "CREDITMEMO" ||
    invAmountNum < -0.005
  );
  const detectedRechInit = useMemo(() => {
    const gross = invAmountNum;
    const raw = parseFloat(inv.detectedRechargedAmount ?? inv.rechargedAmount ?? 0) || 0;
    if (gross < -0.005) {
      const signed = -Math.abs(raw);
      return Math.abs(raw) > 0.005 ? Math.max(gross, Math.round(signed * 100) / 100) : 0;
    }
    return raw > 0.005 ? Math.min(Math.round(raw * 100) / 100, gross > 0 ? gross : raw) : 0;
  }, [invAmountNum, inv.detectedRechargedAmount, inv.rechargedAmount]);

  const [jobName, setJobName] = useState(() => (initialDraft?.jobName !== undefined ? initialDraft.jobName : (inv.job || "")));
  const [projectCode, setProjectCode] = useState(() => (initialDraft?.projectCode !== undefined ? initialDraft.projectCode : (inv.projectCode || "")));
  const [revenue, setRevenue] = useState(() => {
    if (initialDraft?.revenue !== undefined && initialDraft?.revenue !== null && initialDraft?.revenue !== "") {
      return Number(initialDraft.revenue).toFixed(2);
    }
    const gross = invAmountNum;
    if (gross < -0.005) return "0.00";
    return gross > 0 ? Math.max(0, Math.round((gross - detectedRechInit) * 100) / 100).toFixed(2) : "";
  });
  const [revenueManuallyEdited, setRevenueManuallyEdited] = useState(() => Boolean(initialDraft?.revenueManuallyEdited));
  const [hasRechargedExpenses, setHasRechargedExpenses] = useState(() =>
    initialDraft?.hasRechargedExpenses !== undefined
      ? Boolean(initialDraft.hasRechargedExpenses)
      : Math.abs(detectedRechInit) > 0.005
  );
  const [ofWhichRechgd, setOfWhichRechgd] = useState(() => {
    if (initialDraft?.hasRechargedExpenses && Math.abs(Number(initialDraft.ofWhichRechgd) || 0) > 0.005) {
      return Number(initialDraft.ofWhichRechgd).toFixed(2);
    }
    return Math.abs(detectedRechInit) > 0.005 ? detectedRechInit.toFixed(2) : "";
  });
  const [costMonth, setCostMonth] = useState(() => String(initialDraft?.costMonth || ""));
  const [directCosts, setDirectCosts] = useState(() =>
    initialDraft?.directCosts !== undefined ? Number(initialDraft.directCosts || 0).toFixed(2) : "0.00"
  );
  const [vatYesNo, setVatYesNo] = useState(() => initialDraft?.vatYesNo || (inv.vatAmount > 0 ? "Yes" : "No"));
  const [projectType, setProjectType] = useState(() => initialDraft?.projectType || "Project");
  const [startDate, setStartDate] = useState(() => (initialDraft?.startDate !== undefined ? initialDraft.startDate : initialStartDate));
  const [endDate, setEndDate] = useState(() => {
    if (initialDraft?.noEndDate) return "";
    return initialDraft?.endDate !== undefined ? initialDraft.endDate : initialEndDate;
  });
  const [noEndDate, setNoEndDate] = useState(() => Boolean(initialDraft?.noEndDate));
  const [daysToPay, setDaysToPay] = useState(() =>
    initialDraft?.daysToPay !== undefined && initialDraft?.daysToPay !== null ? initialDraft.daysToPay : calculatedDays
  );
  const { stat: customerPayStat } = useCustomerPaymentStatsHint({
    enabled: Boolean(invoicesClient?.clientId || invoicesClient?.clientName),
    clientId: invoicesClient?.clientId || "",
    clientName: invoicesClient?.clientName || "",
    customerName: inv?.contact || inv?.customer || "",
  });
  const [clientDefaultDays, setClientDefaultDays] = useState(defaultDaysFallback);
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState("");
  const defaultDaysSyncedRef = useRef(false);
  const baselineRef = useRef("");

  const serializeNewJobFromInv = (dDays = daysToPay) =>
    JSON.stringify({
      jobName,
      projectCode,
      revenue,
      hasRechargedExpenses,
      ofWhichRechgd,
      costMonth,
      directCosts,
      vatYesNo,
      projectType,
      startDate,
      endDate,
      noEndDate,
      daysToPay: dDays,
    });

  if (!baselineRef.current) {
    baselineRef.current = serializeNewJobFromInv(calculatedDays);
  }

  // Fetch client's default days to pay from DataChgAlert!B52 (Master Sheet)
  useEffect(() => {
    if (surface === "portal") return;
    if (typeof invoicesClient?.defaultDaysToPay === "number" && !isNaN(invoicesClient.defaultDaysToPay)) {
      return;
    }
    let isMounted = true;
    const fetchDefaultDays = async () => {
      if (!invoicesClient?.clientId) return;
      try {
        const res = await fetch("/api/triage", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({
            action: "get_default_days_to_pay",
            clientId: invoicesClient.clientId,
            clientName: invoicesClient?.clientName || invoicesClient?.name || "",
          }),
        });
        const data = await res.json();
        if (isMounted && data?.success && typeof data.defaultDaysToPay === "number") {
          setClientDefaultDays(data.defaultDaysToPay);
          if (!hasExplicitOrDiff) {
            defaultDaysSyncedRef.current = true;
            setDaysToPay(data.defaultDaysToPay);
          }
        }
      } catch (e) {
        console.warn("Could not fetch client default days to pay:", e.message);
      }
    };
    fetchDefaultDays();
    return () => { isMounted = false; };
  }, [invoicesClient, hasExplicitOrDiff, surface]);

  useEffect(() => {
    if (defaultDaysSyncedRef.current) {
      defaultDaysSyncedRef.current = false;
      try {
        const parsed = JSON.parse(baselineRef.current || "{}");
        baselineRef.current = JSON.stringify({ ...parsed, daysToPay: String(daysToPay ?? "") });
      } catch {
        baselineRef.current = serializeNewJobFromInv(daysToPay);
      }
    }
  });

  const close = () => { if (!saving) onClose(); };

  useModalEscape(true, close, {
    isSaving: Boolean(saving),
    hasUnsavedChanges: () => serializeNewJobFromInv() !== baselineRef.current,
  });

  const save = async () => {
    if (!jobName.trim()) { setError("Please enter a job name"); return; }
    const grossAmt = invAmountNum;
    const rawRechNum = hasRechargedExpenses ? (Math.round((parseFloat(ofWhichRechgd) || 0) * 100) / 100) : 0;
    const rechNum = grossAmt < -0.005 && rawRechNum > 0 ? -Math.abs(rawRechNum) : rawRechNum;
    if (hasRechargedExpenses) {
      if (grossAmt < -0.005) {
        if (Math.abs(rechNum) > Math.abs(grossAmt) + 0.01) {
          setError(`Of which recharged cannot exceed credit note amount (${currencySymbol}${grossAmt.toFixed(2)}).`);
          return;
        }
      } else if (rechNum > grossAmt + 0.01) {
        setError(`Of which recharged (${currencySymbol}${rechNum.toFixed(2)}) cannot exceed invoice amount (${currencySymbol}${grossAmt.toFixed(2)}).`);
        return;
      }
    }
    if (hasRechargedExpenses && Math.abs(rechNum) > 0.005 && String(costMonth || "").trim().toLowerCase().startsWith("[split]")) {
      const entries = extractSplitMonths(costMonth);
      const splitSum = entries.reduce((s, e) => s + (Number(e.amount) || 0), 0);
      if (Math.abs(splitSum - Math.abs(rechNum)) > 0.02) {
        setError(`Split cost months (${currencySymbol}${splitSum.toFixed(2)}) must add up to recharged amount (${currencySymbol}${Math.abs(rechNum).toFixed(2)}).`);
        return;
      }
    }
    const isRetainerNoEnd = projectType === "Retainer" && noEndDate;
    const dateCheck = validateDateRange(startDate, endDate, {
      allowNoEndDate: isRetainerNoEnd,
      requireStart: false,
      requireEnd: projectType === "Retainer" && !isRetainerNoEnd,
    });
    if (!dateCheck.valid) {
      setError(dateCheck.error || "Please enter valid dates.");
      return;
    }

    const parsedDays = parseInt(String(daysToPay).replace(/[^\d-]/g, ""), 10);
    const safeDaysToPay = !isNaN(parsedDays) && parsedDays >= 0 && parsedDays <= 365 ? parsedDays : clientDefaultDays;

    if (stageOnly && typeof onStage === "function") {
      const stagedDraft = {
        stagedId: initialDraft?.stagedId || `new_${Date.now()}_${Math.random().toString(36).slice(2, 7)}`,
        client: inv.client || "",
        jobName: jobName.trim(),
        projectCode: projectCode.trim(),
        revenue: parseFloat(revenue) || 0,
        revenueManuallyEdited: Boolean(revenueManuallyEdited),
        directCosts: showNewJobDc ? (parseFloat(directCosts) || 0) : 0,
        hasRechargedExpenses: Boolean(hasRechargedExpenses && Math.abs(rechNum) > 0.005),
        rechargedExpenses: hasRechargedExpenses && Math.abs(rechNum) > 0.005 ? rechNum : 0,
        ofWhichRechgd: hasRechargedExpenses && Math.abs(rechNum) > 0.005 ? rechNum : 0,
        costMonth: hasRechargedExpenses && Math.abs(rechNum) > 0.005 ? String(costMonth || "").trim() : "",
        vatYesNo,
        projectType,
        startDate,
        endDate: isRetainerNoEnd ? "31-Dec-2050" : endDate,
        noEndDate: isRetainerNoEnd,
        daysToPay: safeDaysToPay,
      };
      onStage(stagedDraft);
      onClose();
      return;
    }

    setSaving(true);
    setError("");
    const targetEndpoint = surface === "portal" ? "/api/portal/create-job-from-invoice" : "/api/triage";
    try {

      const res = await fetch(targetEndpoint, {
        method: "POST", headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          ...(surface === "portal" ? {} : { action: "create_job_from_invoice" }),
          ...(invoicesClient?.clientId ? { clientId: invoicesClient.clientId } : {}),
          clientName: invoicesClient?.clientName || invoicesClient?.name || "",
          jobName: jobName.trim(), projectCode: projectCode.trim(),
          revenue: parseFloat(revenue) || 0, directCosts: showNewJobDc ? (parseFloat(directCosts) || 0) : 0,
          rechargedExpenses: hasRechargedExpenses && Math.abs(rechNum) > 0.005 ? rechNum : 0,
          vatYesNo, projectType, startDate,
          endDate: isRetainerNoEnd ? "31-Dec-2050" : endDate,
          noEndDate: isRetainerNoEnd,
          daysToPay: safeDaysToPay,
          invoice: {
            ...inv,
            daysToPay: safeDaysToPay,
            ofWhichRechgd: hasRechargedExpenses && Math.abs(rechNum) > 0.005 ? rechNum : "",
            costMonth: hasRechargedExpenses && Math.abs(rechNum) > 0.005 ? String(costMonth || "").trim() : "",
          },
        }),
      });
      const data = await res.json();
      if (!res.ok || !data?.success) {
        const rawErr = data?.error || "Failed to create job";
        setError(isAdmin ? rawErr : sanitizeSpreadsheetTerms(rawErr));
        setSaving(false);
        return;
      }

      if (invoicesClient?.clientId) {
        onMarkPullPending(invoicesClient.clientId);
      }

      const createdJobSummary = {
        rowNum: data.newRowNum,
        jobUuid: data.jobUuid || null,
        client: inv.client || "",
        jobName: jobName.trim(),
        projectCode: projectCode.trim(),
        revenue: parseFloat(revenue) || 0,
        directCosts: showNewJobDc ? (parseFloat(directCosts) || 0) : 0,
        rechargedExpenses: hasRechargedExpenses && Math.abs(rechNum) > 0.005 ? rechNum : 0,
        ofWhichRechgd: hasRechargedExpenses && Math.abs(rechNum) > 0.005 ? rechNum : "",
        costMonth: hasRechargedExpenses && Math.abs(rechNum) > 0.005 ? String(costMonth || "").trim() : "",
        vatYesNo,
        projectType,
        startDate,
        endDate: isRetainerNoEnd ? "No end date" : endDate,
        daysToPay: safeDaysToPay,
      };

      onClose();
      // Trigger all the state updates back in the parent component
      if (typeof onSuccess === "function") {
        await onSuccess(inv, createdJobSummary);
      }
    } catch (e) {
      const rawErr = e?.message || "Failed to create job";
      setError(isAdmin ? rawErr : sanitizeSpreadsheetTerms(rawErr));
      setSaving(false);
    }
  };

  const inputStyle = { width: "100%", padding: "7px 9px", border: "1px solid #ddd", borderRadius: "5px", fontSize: "var(--pma-text-input, 13px)", boxSizing: "border-box" };
  const labelStyle = { display: "block", fontSize: "var(--pma-text-xs, 11px)", fontWeight: "600", color: "#666", marginBottom: "3px" };

  const modalContent = (
    <div
      role="dialog"
      aria-modal="true"
      aria-label="Create new job"
      style={{
        position: "fixed",
        top: mobileViewport ? `${mobileViewport.offsetTop}px` : 0,
        left: 0,
        right: 0,
        bottom: mobileViewport ? "auto" : 0,
        height: mobileViewport ? `${mobileViewport.height}px` : undefined,
        background: "rgba(0,0,0,0.5)",
        zIndex: overlayZIndex,
        display: "flex",
        alignItems: mobileViewport ? "stretch" : "center",
        justifyContent: "center",
        padding: getSafeAreaOverlayPadding(mobileViewport, 8, 16),
        boxSizing: "border-box",
        overscrollBehavior: "contain",
      }}
      onClick={e => { if (e.target === e.currentTarget) close(); }}>
      <div style={{
        background: "#fff",
        borderRadius: "12px",
        width: mobileViewport ? "100%" : "min(92vw, 480px)",
        maxWidth: mobileViewport ? "100%" : "480px",
        maxHeight: mobileViewport ? "100%" : "min(85dvh, 100%)",
        display: "flex",
        flexDirection: "column",
        overflow: "hidden",
        boxShadow: "0 20px 60px rgba(0,0,0,0.3)",
      }}>
        <div style={{
          display: "flex",
          justifyContent: "space-between",
          alignItems: "center",
          padding: mobileViewport ? "14px 16px 12px" : "20px 24px 14px",
          borderBottom: "1px solid #f1f5f9",
          flexShrink: 0,
        }}>
          <h3 style={{ margin: 0, fontSize: "var(--pma-text-lg, 15px)", fontWeight: "700" }}>Create new job</h3>
          <button onClick={close} style={{ background: "none", border: "none", fontSize: "22px", cursor: "pointer", color: "#999" }}>×</button>
        </div>
        <div
          ref={bodyRef}
          onFocusCapture={(e) => scrollFieldIntoViewOnMobile(e.target, bodyRef.current)}
          style={{
            flex: 1,
            minHeight: 0,
            overflowY: "auto",
            padding: mobileViewport ? "14px 16px" : "16px 24px",
            overscrollBehavior: "contain",
          }}
        >
        <div style={{ fontSize: "var(--pma-text-sm, 12px)", color: isCreditNote ? "#9f1239" : "#888", background: isCreditNote ? "#fff1f2" : "#f8f8f8", borderRadius: "6px", padding: "10px", marginBottom: "16px", border: isCreditNote ? "1px solid #fecdd3" : "none" }}>
          <strong>{isCreditNote ? "Credit note to place:" : "Invoice to place:"}</strong> {String(inv.invoiceNo || "").replace(/^#/, "")} - {invAmountNum < -0.004 ? `-${currencySymbol}${Math.abs(invAmountNum).toFixed(2)}` : `${currencySymbol}${invAmountNum.toFixed(2)}`}
          {isCreditNote && (
            <span style={{ marginLeft: "6px", fontSize: "var(--pma-text-2xs, 10px)", fontWeight: "700", padding: "1px 5px", borderRadius: "4px", background: "#fee2e2", color: "#991b1b" }}>
              Credit note
            </span>
          )}
          <br />
          {inv.client}{inv.job ? ` - ${inv.job}` : ""} · {inv.sentDate}
        </div>

        <div style={{ display: "grid", gap: "12px" }}>
          <div>
            <label style={labelStyle}>Client{isAdmin ? " (col A)" : ""}</label>
            <input style={{ ...inputStyle, background: "#f5f5f5", color: "#888" }} value={inv.client || ""} disabled />
          </div>
          <div>
            <label style={labelStyle}>Job name{isAdmin ? " (col B)" : ""} *</label>
            <input style={inputStyle} value={jobName} onChange={e => setJobName(e.target.value)} autoFocus />
          </div>
          <div>
            <label style={labelStyle}>Project code{isAdmin ? " (col C)" : ""}</label>
            <input style={inputStyle} value={projectCode} onChange={e => setProjectCode(e.target.value)} />
          </div>
          <div style={{ display: "grid", gridTemplateColumns: showNewJobDc ? "1fr 1fr" : "1fr", gap: "10px" }}>
            <div>
              <label style={labelStyle}>
                {hasRechargedExpenses ? `Fee revenue (${currencySymbol}${isAdmin ? ", col AG" : ""})` : `Revenue (${currencySymbol}${isAdmin ? ", col AG" : ""})`}
              </label>
              <input
                style={inputStyle}
                type="number"
                step="0.01"
                value={revenue}
                onChange={(e) => {
                  setRevenueManuallyEdited(true);
                  setRevenue(e.target.value);
                }}
                onBlur={(e) => {
                  const s = String(e.target.value ?? "").trim();
                  if (s !== "" && !isNaN(parseFloat(s))) setRevenue(parseFloat(s).toFixed(2));
                }}
              />
              <div style={{ fontSize: "var(--pma-text-xs, 11px)", color: "#64748b", marginTop: "3px" }}>
                For retainers, enter the monthly amount
              </div>
            </div>
            {showNewJobDc && (
            <div>
              <label style={labelStyle}>{newJobDcLabel} ({currencySymbol}{isAdmin ? ", col AH" : ""})</label>
              <input
                style={inputStyle}
                type="number"
                step="0.01"
                value={directCosts}
                onChange={e => setDirectCosts(e.target.value)}
                onBlur={(e) => {
                  const s = String(e.target.value ?? "").trim();
                  if (s !== "" && !isNaN(parseFloat(s))) setDirectCosts(parseFloat(s).toFixed(2));
                }}
              />
            </div>
            )}
          </div>
          <div style={{ display: "grid", gridTemplateColumns: "1fr 1fr", gap: "10px" }}>
            <div>
              <label style={labelStyle}>VAT?{isAdmin ? " (col AI)" : ""}</label>
              <select style={inputStyle} value={vatYesNo} onChange={e => setVatYesNo(e.target.value)}>
                <option value="No">No</option>
                <option value="Yes">Yes</option>
              </select>
            </div>
            <div>
              <label style={labelStyle}>Type{isAdmin ? " (col AJ)" : ""}</label>
              <select
                style={inputStyle}
                value={projectType}
                onChange={e => {
                  const nextType = e.target.value;
                  setProjectType(nextType);
                  if (nextType === "Retainer" && endDate === initialEndDate) {
                    setEndDate("");
                  } else if (nextType === "Project") {
                    setNoEndDate(false);
                    if (!endDate && initialEndDate) setEndDate(initialEndDate);
                  }
                }}
              >
                <option value="Project">Project</option>
                <option value="Retainer">Retainer</option>
              </select>
            </div>
          </div>
          <div style={{ display: "grid", gridTemplateColumns: "1fr 1fr", gap: "10px" }}>
            <div>
              <label style={labelStyle}>Start date{isAdmin ? " (col AL)" : ""}</label>
              <DateInput style={inputStyle} value={startDate} onChange={e => setStartDate(e.target.value)} />
            </div>
            <div>
              <div style={{ display: "flex", justifyContent: "space-between", alignItems: "center", marginBottom: "3px" }}>
                <label style={{ ...labelStyle, marginBottom: 0 }}>End date{isAdmin ? " (col AM)" : ""}</label>
                {projectType === "Retainer" && (
                  <label style={{ display: "inline-flex", alignItems: "center", gap: "4px", fontSize: "var(--pma-text-xs, 11px)", fontWeight: "600", color: "#475569", cursor: "pointer", userSelect: "none" }}>
                    <input
                      type="checkbox"
                      checked={noEndDate}
                      onChange={e => setNoEndDate(e.target.checked)}
                      style={{ margin: 0, cursor: "pointer" }}
                    />
                    No end date
                  </label>
                )}
              </div>
              {projectType === "Retainer" && noEndDate ? (
                <input
                  type="text"
                  style={{ ...inputStyle, background: "#f8fafc", color: "#64748b", cursor: "not-allowed" }}
                  value="No end date"
                  disabled
                />
              ) : (
                <DateInput style={inputStyle} value={endDate} onChange={e => setEndDate(e.target.value)} min={startDate || undefined} />
              )}
            </div>
          </div>
          <div>
            <label style={labelStyle}>Days to pay{isAdmin ? " (col AS)" : ""}</label>
            <input
              style={inputStyle}
              type="number"
              min="0"
              max="365"
              step="1"
              value={daysToPay}
              onChange={e => setDaysToPay(e.target.value)}
            />
            {calculatePaymentDate(inv.sentDate, daysToPay) && (
              <div style={{ fontSize: "var(--pma-text-xs, 11px)", color: "#64748b", marginTop: "4px" }}>
                Payment date: <strong style={{ color: "#0f172a", fontWeight: "600" }}>{calculatePaymentDate(inv.sentDate, daysToPay)}</strong>
              </div>
            )}
            {customerPayStat && customerPayStat.sampleCount >= 2 && (
              <div style={{ fontSize: "var(--pma-text-xs, 11px)", color: "#64748b", marginTop: "3px", display: "flex", alignItems: "center", gap: "6px", flexWrap: "wrap" }}>
                <span>
                  Typical payment: {customerPayStat.medianDaysToPay} days (75th pct {customerPayStat.p75DaysToPay}d · {customerPayStat.sampleCount} paid invoices)
                </span>
                {String(daysToPay) !== String(customerPayStat.medianDaysToPay) && (
                  <button
                    type="button"
                    onClick={() => setDaysToPay(String(customerPayStat.medianDaysToPay))}
                    style={{
                      background: "#f1f5f9",
                      border: "1px solid #cbd5e1",
                      borderRadius: "4px",
                      padding: "1px 6px",
                      fontSize: "var(--pma-text-2xs, 10.5px)",
                      fontWeight: 600,
                      color: "#0047AB",
                      cursor: "pointer",
                    }}
                  >
                    Use {customerPayStat.medianDaysToPay}d
                  </button>
                )}
              </div>
            )}
          </div>
        </div>

        {/* Recharged expenses option */}
        <div style={{ marginTop: "12px", padding: "10px 12px", background: "#f8fafc", border: "1px solid #cbd5e1", borderRadius: "6px" }}>
          <label style={{ display: "inline-flex", alignItems: "center", gap: "8px", fontSize: "var(--pma-text-sm, 12px)", fontWeight: "600", color: "#0f172a", cursor: "pointer" }}>
            <input
              type="checkbox"
              checked={hasRechargedExpenses}
              onChange={(e) => {
                const checked = e.target.checked;
                setHasRechargedExpenses(checked);
                const gross = invAmountNum;
                if (!checked) {
                  setOfWhichRechgd("");
                  setCostMonth("");
                  if (!revenueManuallyEdited) {
                    setRevenue(invAmountNum.toFixed(2));
                  }
                } else if (!revenueManuallyEdited) {
                  const rech = parseFloat(ofWhichRechgd) || 0;
                  setRevenue(Math.max(0, Math.round((gross - rech) * 100) / 100).toFixed(2));
                }
              }}
            />
            Recharged expenses?
          </label>
          {hasRechargedExpenses && (
            <div style={{ marginTop: "10px", display: "flex", flexDirection: "column", gap: "8px" }}>
              <div>
                <label style={labelStyle}>
                  Of which recharged (excl. VAT{isAdmin ? ", col R & invoice" : ""})
                </label>
                <input
                  style={inputStyle}
                  type="number"
                  step="0.01"
                  placeholder="0.00"
                  value={ofWhichRechgd}
                  onChange={(e) => {
                    const nextVal = e.target.value;
                    setOfWhichRechgd(nextVal);
                    if (!revenueManuallyEdited) {
                      const gross = invAmountNum;
                      const rech = parseFloat(nextVal) || 0;
                      setRevenue(Math.max(0, Math.round((gross - rech) * 100) / 100).toFixed(2));
                    }
                  }}
                />
              </div>
              {Math.abs(parseFloat(ofWhichRechgd) || 0) > 0.004 && (
                <InvoiceCostMonthControl
                  value={costMonth}
                  onChange={setCostMonth}
                  totalAmount={Math.abs(parseFloat(ofWhichRechgd) || 0)}
                  invoiceSentDate={inv.sentDate}
                  jobStartDate={startDate}
                  currencySymbol={currencySymbol}
                  compact={true}
                />
              )}
            </div>
          )}
        </div>

        {error && <div style={{ fontSize: "var(--pma-text-sm, 12px)", color: "#d32f2f", background: "#fff5f5", padding: "8px", borderRadius: "4px", marginTop: "12px" }}>{error}</div>}
        <p style={{ fontSize: "var(--pma-text-xs, 11px)", color: "#999", margin: "12px 0 0" }}>
          {stageOnly
            ? "This new job will be created and attached when you apply your invoice allocations."
            : isAdmin
              ? "A new job will be added to Pulse confirmed jobs, and this invoice will be written into slot 1."
              : "A new job will be added to Pulse confirmed jobs, and this invoice will be attached to it."}
        </p>
        </div>
        <div style={{
          display: "flex",
          gap: "8px",
          padding: mobileViewport ? "12px 16px" : "14px 24px 20px",
          borderTop: "1px solid #f1f5f9",
          background: "#fff",
          justifyContent: "flex-end",
          flexShrink: 0,
        }}>
          <button onClick={close} disabled={saving}
            style={{ padding: "8px 16px", background: "#f5f5f5", border: "1px solid #ddd", borderRadius: "6px", cursor: "pointer", fontSize: "var(--pma-text-base, 13px)" }}>Cancel</button>
          <button onClick={save} disabled={isReadOnly || saving || !jobName.trim()}
            style={{ padding: "8px 22px", background: saving ? "#4caf50" : "#0066cc", color: "#fff", border: "none", borderRadius: "6px", cursor: (isReadOnly || saving) ? "not-allowed" : "pointer", fontSize: "var(--pma-text-base, 13px)", fontWeight: "600", opacity: (isReadOnly || saving) ? 0.65 : 1, display: "inline-flex", alignItems: "center", gap: "6px" }}>
            {saving
              ? <><Spinner size={12} color="#fff" /> Creating...</>
              : stageOnly
                ? (initialDraft ? "Update staged job" : "Stage new job")
                : "Create job"}
          </button>
        </div>
      </div>
    </div>
  );

  if (typeof document !== "undefined") {
    return createPortal(modalContent, document.body);
  }
  return modalContent;
}