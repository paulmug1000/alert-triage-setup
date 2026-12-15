import React from "react";
import { createPortal } from "react-dom";
import Spinner from "./Spinner";
import DateInput from "./DateInput";
import { validateDateRange, sanitizeSpreadsheetTerms } from "../utils/helpers";
import { useMobileVisualViewport, scrollFieldIntoViewOnMobile } from "../hooks/useMobileVisualViewport";
import { useModalEscape } from "../hooks/useModalEscape";

export default function CreateRetainerModal({
  clientName: agencyClientName,
  clientId,
  currencySymbol = "£",
  defaultVat = "Yes",
  existingClients = [],
  onClose,
  onCreated,
}) {
  const mobileViewport = useMobileVisualViewport(true);
  const bodyRef = React.useRef(null);
  const [endClientName, setEndClientName] = React.useState("");
  const [jobName, setJobName] = React.useState("");
  const [monthlyRevenue, setMonthlyRevenue] = React.useState("");
  const [monthlyDirectCosts, setMonthlyDirectCosts] = React.useState("");
  const [vat, setVat] = React.useState(defaultVat || "Yes");
  const [startDate, setStartDate] = React.useState("");
  const [endDate, setEndDate] = React.useState("");
  const [noEndDate, setNoEndDate] = React.useState(false);
  const [invoiceFrequency, setInvoiceFrequency] = React.useState("monthly");
  const [retainerMode, setRetainerMode] = React.useState("fixed");
  const [invoiceSendDay, setInvoiceSendDay] = React.useState("");
  const [saving, setSaving] = React.useState(false);
  const [savingMessage, setSavingMessage] = React.useState("");
  const [error, setError] = React.useState("");

  const close = () => { if (!saving) onClose(); };

  const initialRetainerRef = React.useRef({
    endClientName: "",
    jobName: "",
    monthlyRevenue: "",
    monthlyDirectCosts: "",
    vat: defaultVat || "Yes",
    startDate: "",
    endDate: "",
    noEndDate: false,
    invoiceFrequency: "monthly",
    retainerMode: "fixed",
    invoiceSendDay: "",
  });

  const hasUnsavedChanges =
    endClientName !== initialRetainerRef.current.endClientName ||
    jobName !== initialRetainerRef.current.jobName ||
    monthlyRevenue !== initialRetainerRef.current.monthlyRevenue ||
    monthlyDirectCosts !== initialRetainerRef.current.monthlyDirectCosts ||
    vat !== initialRetainerRef.current.vat ||
    startDate !== initialRetainerRef.current.startDate ||
    endDate !== initialRetainerRef.current.endDate ||
    noEndDate !== initialRetainerRef.current.noEndDate ||
    invoiceFrequency !== initialRetainerRef.current.invoiceFrequency ||
    retainerMode !== initialRetainerRef.current.retainerMode ||
    invoiceSendDay !== initialRetainerRef.current.invoiceSendDay;

  useModalEscape(true, close, {
    isSaving: Boolean(saving),
    hasUnsavedChanges,
  });

  const inputStyle = { width: "100%", padding: "7px 9px", border: "1px solid #ddd", borderRadius: "5px", fontSize: "16px", boxSizing: "border-box" };
  const labelStyle = { display: "block", fontSize: "11px", fontWeight: "600", color: "#666", marginBottom: "3px" };

  const handleCreate = async () => {
    setError("");
    if (!endClientName.trim()) { setError("Please enter the end client's name."); return; }
    if (!jobName.trim()) { setError("Please enter a job name."); return; }
    const revenue = parseFloat(monthlyRevenue);
    if (!monthlyRevenue || isNaN(revenue) || revenue <= 0) { setError("Please enter a monthly revenue amount greater than zero."); return; }
    const directCosts = monthlyDirectCosts === "" ? 0 : parseFloat(monthlyDirectCosts);
    if (isNaN(directCosts) || directCosts < 0) { setError("Direct costs must be zero or a positive number."); return; }
    const dateCheck = validateDateRange(startDate, endDate, {
      allowNoEndDate: noEndDate,
      requireStart: true,
      requireEnd: !noEndDate,
    });
    if (!dateCheck.valid) {
      setError(noEndDate ? "Please enter a valid start date." : (dateCheck.error || "Please enter valid dates."));
      return;
    }
    let sendDay = null;
    if (invoiceSendDay !== "") {
      sendDay = parseInt(invoiceSendDay, 10);
      const maxSendDay = retainerMode === "variable" ? 28 : 31;
      if (isNaN(sendDay) || sendDay < 1 || sendDay > maxSendDay) {
        setError(
          retainerMode === "variable"
            ? "Please enter a valid day of the month (1-28) for variable retainer invoices."
            : "Please enter a valid day of the month (1-31) for invoices to be sent on."
        );
        return;
      }
    }

    const months = ["Jan","Feb","Mar","Apr","May","Jun","Jul","Aug","Sep","Oct","Nov","Dec"];
    const isoToSheetDate = (iso) => {
      const [y, m, d] = iso.split("-").map(Number);
      return `${d}-${months[m-1]}-${y}`;
    };

    setSaving(true);
    setSavingMessage("Creating retainer...");
    try {
      const res = await fetch("/api/triage", {
        method: "POST", headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          action: "create_retainer_job",
          clientId,
          clientName: agencyClientName || "",
          client: endClientName.trim(), jobName: jobName.trim(),
          monthlyRevenue: revenue, monthlyDirectCosts: directCosts, vat,
          startDate: isoToSheetDate(startDate),
          endDate: noEndDate ? "31-Dec-2050" : (endDate ? isoToSheetDate(endDate) : ""),
          noEndDate,
          invoiceFrequency: retainerMode === "variable" ? "monthly" : invoiceFrequency,
          invoiceSendDay: sendDay,
          retainerMode,
        }),
      });
      const data = await res.json();
      if (!data.success) { setError(sanitizeSpreadsheetTerms(data.error || "Failed to create retainer")); setSaving(false); setSavingMessage(""); return; }
      onClose();
      if (onCreated) onCreated(data);
    } catch (e) { setError(sanitizeSpreadsheetTerms(e.message || "Failed to create retainer")); setSaving(false); setSavingMessage(""); }
  };

  const modalContent = (
    <div
      role="dialog"
      aria-modal="true"
      aria-label={`Create retainer - ${agencyClientName}`}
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
      <div style={{
        background: "#fff",
        borderRadius: "12px",
        width: mobileViewport ? "100%" : "min(92vw, 520px)",
        maxWidth: mobileViewport ? "100%" : "520px",
        maxHeight: mobileViewport ? "100%" : "min(88dvh, calc(100vh - 32px))",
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
          <h3 style={{ margin: 0, fontSize: "15px", fontWeight: "700" }}>Create retainer - {agencyClientName}</h3>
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

        {saving ? (
          <div style={{ padding: "30px 10px", display: "flex", flexDirection: "column", alignItems: "center", gap: "14px", textAlign: "center" }}>
            <Spinner size={32} color="#7c3aed" />
            <div style={{ fontSize: "14px", color: "#5b21b6", fontWeight: "600" }}>{savingMessage || "Saving..."}</div>
            <div style={{ fontSize: "12px", color: "#999" }}>Please don&apos;t close this window until it&apos;s done.</div>
          </div>
        ) : (
          <>
            <div style={{ display: "grid", gap: "12px" }}>
              <div>
                <label style={labelStyle}>End client name</label>
                <input
                  style={inputStyle}
                  list="create-retainer-existing-clients"
                  value={endClientName}
                  onChange={e => setEndClientName(e.target.value)}
                  placeholder="e.g. Acme Ltd"
                />
                {Array.isArray(existingClients) && existingClients.length > 0 && (
                  <datalist id="create-retainer-existing-clients">
                    {existingClients.map((c) => (
                      <option key={c} value={c} />
                    ))}
                  </datalist>
                )}
              </div>
              <div>
                <label style={labelStyle}>Job name</label>
                <input style={inputStyle} value={jobName} onChange={e => setJobName(e.target.value)} placeholder="e.g. Campaign retainer" />
              </div>
              <div>
                <label style={labelStyle}>Retainer type</label>
                <div style={{ display: "grid", gridTemplateColumns: "1fr 1fr", gap: "8px" }}>
                  <button
                    type="button"
                    onClick={() => setRetainerMode("fixed")}
                    style={{
                      padding: "8px 10px",
                      borderRadius: "6px",
                      border: retainerMode === "fixed" ? "2px solid #7c3aed" : "1px solid #ddd",
                      background: retainerMode === "fixed" ? "#f5f3ff" : "#fff",
                      color: retainerMode === "fixed" ? "#5b21b6" : "#475569",
                      fontSize: "12px",
                      fontWeight: "600",
                      cursor: "pointer",
                      textAlign: "left"
                    }}
                  >
                    <div>Fixed monthly</div>
                    <div style={{ fontSize: "10px", fontWeight: "400", color: "#64748b", marginTop: "2px" }}>Same fee every period</div>
                  </button>
                  <button
                    type="button"
                    onClick={() => { setRetainerMode("variable"); setInvoiceFrequency("monthly"); }}
                    style={{
                      padding: "8px 10px",
                      borderRadius: "6px",
                      border: retainerMode === "variable" ? "2px solid #0284c7" : "1px solid #ddd",
                      background: retainerMode === "variable" ? "#f0f9ff" : "#fff",
                      color: retainerMode === "variable" ? "#0369a1" : "#475569",
                      fontSize: "12px",
                      fontWeight: "600",
                      cursor: "pointer",
                      textAlign: "left"
                    }}
                  >
                    <div>Variable (base level)</div>
                    <div style={{ fontSize: "10px", fontWeight: "400", color: "#64748b", marginTop: "2px" }}>Monthly amounts can vary from base</div>
                  </button>
                </div>
                {retainerMode === "variable" && (
                  <div style={{ marginTop: "6px", fontSize: "11px", color: "#0369a1", background: "#f0f9ff", border: "1px solid #bae6fd", borderRadius: "6px", padding: "7px 9px", lineHeight: 1.4 }}>
                    Each month tracks independently from your base revenue and direct costs, with support for multiple bills and automatic updates from actual invoices.
                  </div>
                )}
              </div>
              <div style={{ display: "grid", gridTemplateColumns: "1fr 1fr", gap: "10px" }}>
                <div>
                  <label style={labelStyle}>{retainerMode === "variable" ? `Base monthly revenue (${currencySymbol})` : `Monthly revenue (${currencySymbol})`}</label>
                  <input type="number" step="0.01" style={inputStyle} value={monthlyRevenue} onChange={e => setMonthlyRevenue(e.target.value)} />
                </div>
                <div>
                  <label style={labelStyle}>{retainerMode === "variable" ? `Base monthly direct costs (${currencySymbol})` : `Monthly direct costs (${currencySymbol})`}</label>
                  <input type="number" step="0.01" style={inputStyle} value={monthlyDirectCosts} onChange={e => setMonthlyDirectCosts(e.target.value)} placeholder="0" />
                </div>
              </div>
              <div style={{ display: "grid", gridTemplateColumns: "1fr 1fr", gap: "10px" }}>
                <div>
                  <label style={labelStyle}>VAT?</label>
                  <select style={inputStyle} value={vat} onChange={e => setVat(e.target.value)}>
                    <option value="No">No</option>
                    <option value="Yes">Yes</option>
                  </select>
                </div>
                <div>
                  <label style={labelStyle}>Invoicing frequency</label>
                  <select
                    style={{ ...inputStyle, ...(retainerMode === "variable" ? { background: "#f8fafc", color: "#64748b", cursor: "not-allowed" } : {}) }}
                    value={retainerMode === "variable" ? "monthly" : invoiceFrequency}
                    disabled={retainerMode === "variable"}
                    onChange={e => setInvoiceFrequency(e.target.value)}
                  >
                    <option value="monthly">Monthly</option>
                    {retainerMode !== "variable" && <option value="quarterly">Quarterly</option>}
                  </select>
                </div>
              </div>
              <div style={{ display: "grid", gridTemplateColumns: "1fr 1fr", gap: "10px" }}>
                <div>
                  <label style={labelStyle}>Start date</label>
                  <DateInput outputFormat="iso" style={inputStyle} value={startDate} onChange={e => setStartDate(e.target.value)} />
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
              <div>
                <label style={labelStyle}>
                  Day of the month invoices are sent ({retainerMode === "variable" ? "1-28" : "1-31"})
                </label>
                <input
                  type="number"
                  min="1"
                  max={retainerMode === "variable" ? 28 : 31}
                  style={inputStyle}
                  value={invoiceSendDay}
                  onChange={e => setInvoiceSendDay(e.target.value)}
                  placeholder={retainerMode === "variable" ? "e.g. 1 or 28" : "e.g. 1 or 28"}
                />
              </div>
            </div>

            {error && <div style={{ fontSize: "12px", color: "#d32f2f", background: "#fff5f5", padding: "8px", borderRadius: "4px", marginTop: "12px" }}>{error}</div>}

            <div style={{ display: "flex", gap: "8px", marginTop: "20px", justifyContent: "flex-end" }}>
              <button onClick={close} disabled={saving}
                style={{ padding: "8px 16px", background: "#f5f5f5", border: "1px solid #ddd", borderRadius: "6px", cursor: "pointer", fontSize: "13px" }}>Cancel</button>
              <button onClick={handleCreate} disabled={saving}
                style={{ padding: "8px 22px", background: saving ? "#4caf50" : "#0066cc", color: "#fff", border: "none", borderRadius: "6px", cursor: saving ? "default" : "pointer", fontSize: "13px", fontWeight: "600", opacity: saving ? 0.8 : 1 }}>
                {saving ? "Creating..." : "Create retainer"}
              </button>
            </div>
          </>
        )}
        </div>
      </div>
    </div>
  );

  if (typeof document !== "undefined") {
    return createPortal(modalContent, document.body);
  }
  return modalContent;
}