import { useMobileVisualViewport, scrollFieldIntoViewOnMobile, getSafeAreaOverlayPadding } from "../../hooks/useMobileVisualViewport";
import React, { useState, useEffect, useRef } from "react";
import { useModalEscape } from "../../hooks/useModalEscape";
import { navigateToIntegrationConnect } from "../../utils/capacitorBridge";
import { sanitizeSpreadsheetTerms } from "../../utils/sanitizeSpreadsheetTerms";

export default function ExcelLinkModal({
  isOpen,
  onClose,
  client = undefined,
  pulseClientId,
  clientName,
  currentConfig = undefined,
  onSuccess,
  isClientView = false,
  isSysAdmin = false,
  redirectBack = "/pma?nav=integrations",
  initialError = null,
  initialUrl = ""
}) {
  const mobileViewport = useMobileVisualViewport(Boolean(isOpen));
  const resolvedPulseClientId = client?.clientId || pulseClientId || "";
  const resolvedClientName = client?.clientName || clientName || "";
  const pendingUrlStorageScope = String(
    resolvedClientName || resolvedPulseClientId || ""
  )
    .trim()
    .toLowerCase();
  const pendingUrlStorageKey = pendingUrlStorageScope
    ? `pulse_pending_excel_url:${pendingUrlStorageScope}`
    : "";

  const clearPendingExcelUrl = () => {
    if (typeof window === "undefined") return;
    try {
      window.sessionStorage.removeItem("pulse_pending_excel_url");
      if (pendingUrlStorageKey) {
        window.sessionStorage.removeItem(pendingUrlStorageKey);
      }
    } catch { }
  };

  const [excelUrl, setExcelUrl] = useState(() => {
    if (initialUrl) return initialUrl;
    if (typeof window !== "undefined") {
      const pUrl = new URLSearchParams(window.location.search).get("url");
      if (pUrl) return pUrl;
    }
    if (currentConfig?.metadata?.url) return currentConfig.metadata.url;
    if (currentConfig?.url) return currentConfig.url;
    if (client?.integrations?.excel?.metadata?.url) return client.integrations.excel.metadata.url;
    if (typeof window !== "undefined" && pendingUrlStorageKey) {
      try {
        window.sessionStorage.removeItem("pulse_pending_excel_url");
        const cached = window.sessionStorage.getItem(pendingUrlStorageKey);
        if (cached) return cached;
      } catch { }
    }
    return "";
  });
  const isReconnectRequired = Boolean(
    currentConfig?.reconnectRequired ||
    client?.integrations?.excel?.reconnectRequired ||
    currentConfig?.status === "reconnect_required" ||
    client?.integrations?.excel?.status === "reconnect_required"
  );
  const [isLinkSubmitted, setIsLinkSubmitted] = useState(() => {
    const hasConfigUrl = Boolean(
      currentConfig?.metadata?.url ||
      currentConfig?.url ||
      client?.integrations?.excel?.metadata?.url
    );
    const hasQueryUrl = Boolean(initialUrl) || (typeof window !== "undefined" && Boolean(new URLSearchParams(window.location.search).get("url")));
    return (hasConfigUrl && (Boolean(currentConfig?.connected || client?.integrations?.excel?.connected) || isReconnectRequired)) || hasQueryUrl;
  });
  const [driveId, setDriveId] = useState(currentConfig?.metadata?.driveId || currentConfig?.driveId || "");
  const [fileId, setFileId] = useState(currentConfig?.metadata?.fileId || currentConfig?.fileId || "");
  const [sheetName, setSheetName] = useState(currentConfig?.metadata?.sheetName || currentConfig?.sheetName || "");
  const [rangeAddress, setRangeAddress] = useState(currentConfig?.metadata?.rangeAddress || currentConfig?.rangeAddress || "");
  const [headerRowNum, setHeaderRowNum] = useState(
    currentConfig?.metadata?.headerRowNum ? String(currentConfig.metadata.headerRowNum) : ""
  );
  const [clientCol, setClientCol] = useState("");
  const [jobCol, setJobCol] = useState("");
  const [valueCol, setValueCol] = useState("");
  const [startDateCol, setStartDateCol] = useState("");
  const [endDateCol, setEndDateCol] = useState("");
  const [statusCol, setStatusCol] = useState("");
  const [inspecting, setInspecting] = useState(false);
  const [inspectionData, setInspectionData] = useState(null);
  const [linking, setLinking] = useState(false);
  const baselineRef = useRef(null);
  const getDraftSnapshot = () => ({
    excelUrl,
    driveId,
    fileId,
    sheetName,
    rangeAddress,
    headerRowNum,
    clientCol,
    jobCol,
    valueCol,
    startDateCol,
    endDateCol,
    statusCol,
  });
  const [error, setError] = useState(() => {
    if (initialError) return initialError;
    if (typeof window !== "undefined") {
      const p = new URLSearchParams(window.location.search);
      const isExcel = p.get("integration") === "excel" || p.get("tool") === "excel";
      if (isExcel && p.get("status") === "error") {
        return p.get("message") || p.get("error") || null;
      }
    }
    return null;
  });

  const handleSubmitLink = (e) => {
    if (e && e.preventDefault) e.preventDefault();
    const trimmed = (excelUrl || "").trim();
    if (!trimmed) {
      setError("Please paste your Excel workbook link.");
      return;
    }
    if (trimmed.includes("docs.google.com")) {
      setError("This looks like a Google Sheet link. Please use the Google Sheet CRM integration instead.");
      return;
    }
    if (!trimmed.startsWith("http://") && !trimmed.startsWith("https://")) {
      setError("Please enter a valid web link starting with https://");
      return;
    }
    setError(null);
    if (typeof window !== "undefined" && pendingUrlStorageKey) {
      window.sessionStorage.setItem(pendingUrlStorageKey, trimmed);
    }
    setIsLinkSubmitted(true);
    if (isConnected && !isClientView) {
      handleInspect();
    }
  };

  const isConnected =
    !isReconnectRequired &&
    Boolean(
      currentConfig?.connected ||
      client?.integrations?.excel?.connected ||
      client?.crmStatus?.connected ||
      currentConfig?.metadata?.userEmail ||
      client?.integrations?.excel?.metadata?.userEmail
    );
  const connectedEmail =
    currentConfig?.metadata?.userEmail ||
    client?.integrations?.excel?.metadata?.userEmail ||
    currentConfig?.tenantName ||
    client?.tenantName ||
    "Microsoft 365 Account";

  const inspectSeqRef = useRef(0);

  useEffect(() => {
    inspectSeqRef.current++;
    if (!isOpen) return;
    const cfgUrl =
      initialUrl ||
      currentConfig?.metadata?.url ||
      currentConfig?.url ||
      client?.integrations?.excel?.metadata?.url ||
      "";
    setExcelUrl(cfgUrl);
    setDriveId(currentConfig?.metadata?.driveId || currentConfig?.driveId || "");
    setFileId(currentConfig?.metadata?.fileId || currentConfig?.fileId || "");
    setSheetName(currentConfig?.metadata?.sheetName || currentConfig?.sheetName || "");
    setRangeAddress(currentConfig?.metadata?.rangeAddress || currentConfig?.rangeAddress || "");
    setHeaderRowNum(
      currentConfig?.metadata?.headerRowNum ? String(currentConfig.metadata.headerRowNum) : ""
    );
    setIsLinkSubmitted(Boolean(cfgUrl && (currentConfig?.connected || client?.integrations?.excel?.connected || isReconnectRequired)));
    setInspectionData(null);
    setError(initialError || null);
  // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [isOpen, resolvedPulseClientId, resolvedClientName]);

  const handleInspect = async (overrideSheet, overrideRow) => {
    if (!driveId.trim() && !fileId.trim() && !excelUrl.trim()) {
      setError("Please enter your Excel workbook URL.");
      return;
    }
    const seq = ++inspectSeqRef.current;
    setError(null);
    setInspecting(true);

    const sheetToUse = overrideSheet !== undefined ? overrideSheet : sheetName;
    const rowToUse = overrideRow !== undefined ? overrideRow : (headerRowNum || undefined);

    try {
      const res = await fetch("/api/integrations/excel/inspect", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          url: excelUrl.trim() || undefined,
          driveId: driveId.trim() || undefined,
          fileId: fileId.trim() || undefined,
          sheetName: sheetToUse.trim(),
          headerRowNum: rowToUse || undefined,
          ...(resolvedPulseClientId ? { pulseClientId: resolvedPulseClientId } : {}),
          clientKey: resolvedClientName
        })
      });
      const data = await res.json();
      if (seq !== inspectSeqRef.current) return;
      if (!data.success) {
        throw new Error(data.error || "Failed to inspect Excel workbook");
      }
      setInspectionData(data);
      if (data.driveId) setDriveId(data.driveId);
      if (data.fileId) setFileId(data.fileId);
      const chosenSheet = sheetToUse.trim() || data.defaultWorksheet || "Sheet1";
      setSheetName(chosenSheet);
      setHeaderRowNum(String(data.candidateHeaderRow || 1));

      if (data.rangeAddress) {
        setRangeAddress(data.rangeAddress);
      }

      if (data.suggestedMapping) {
        setClientCol(data.suggestedMapping.clientCol || "");
        setJobCol(data.suggestedMapping.jobCol || "");
        setValueCol(data.suggestedMapping.revCol || "");
        setStartDateCol(data.suggestedMapping.startCol || "");
        setEndDateCol(data.suggestedMapping.endCol || "");
        setStatusCol(data.suggestedMapping.likeCol || "");
      }
      if (!baselineRef.current?.inspected && !baselineRef.current?.urlChanged) {
        baselineRef.current = {
          inspected: true,
          urlChanged: false,
          snapshot: JSON.stringify({
            excelUrl,
            driveId: data.driveId || driveId,
            fileId: data.fileId || fileId,
            sheetName: chosenSheet,
            rangeAddress: data.rangeAddress || rangeAddress,
            headerRowNum: String(data.candidateHeaderRow || 1),
            clientCol: data.suggestedMapping?.clientCol || "",
            jobCol: data.suggestedMapping?.jobCol || "",
            valueCol: data.suggestedMapping?.revCol || "",
            startDateCol: data.suggestedMapping?.startCol || "",
            endDateCol: data.suggestedMapping?.endCol || "",
            statusCol: data.suggestedMapping?.likeCol || "",
          }),
        };
      }
    } catch (err) {
      if (seq !== inspectSeqRef.current) return;
      setError(isSysAdmin ? err.message : sanitizeSpreadsheetTerms(err.message));
    } finally {
      if (seq === inspectSeqRef.current) setInspecting(false);
    }
  };

  const handleClientSave = async () => {
    if (!excelUrl.trim() && (!driveId.trim() || !fileId.trim())) {
      setError("Please enter your Excel workbook web link or OneDrive link.");
      return;
    }
    setError(null);
    setLinking(true);

    try {
      // 1. Inspect workbook behind the scenes to verify access, default worksheet, candidate header row & suggested columns
      const inspectRes = await fetch("/api/integrations/excel/inspect", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          url: excelUrl.trim() || undefined,
          driveId: driveId.trim() || undefined,
          fileId: fileId.trim() || undefined,
          ...(resolvedPulseClientId ? { pulseClientId: resolvedPulseClientId } : {}),
          clientKey: resolvedClientName
        })
      });
      const inspectData = await inspectRes.json();
      if (!inspectData.success) {
        throw new Error(inspectData.error || "Could not access Excel workbook. Please verify the link and authorization.");
      }

      const defaultSheet = inspectData.defaultWorksheet || inspectData.worksheets?.[0]?.name || "Sheet1";
      const candidateRow = inspectData.candidateHeaderRow || 1;
      const suggested = inspectData.suggestedMapping || {};
      const keyHeaders = [
        suggested.clientCol || "Client",
        suggested.jobCol || "Job",
        suggested.revCol || "None",
        suggested.startCol || "None",
        suggested.endCol || "None",
        suggested.likeCol || "None"
      ].join(", ");

      // 2. Link Excel workbook to Master Sheet KeyInfo and Central Vault
      const linkRes = await fetch("/api/integrations/excel/link", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          ...(resolvedPulseClientId ? { pulseClientId: resolvedPulseClientId } : {}),
          clientKey: resolvedClientName,
          url: excelUrl.trim() || undefined,
          driveId: inspectData.driveId || driveId.trim(),
          fileId: inspectData.fileId || fileId.trim(),
          sheetName: defaultSheet,
          rangeAddress: inspectData.rangeAddress || "",
          headerRowNum: String(candidateRow),
          keyHeaders
        })
      });
      const linkData = await linkRes.json();
      if (!linkData.success) {
        throw new Error(linkData.error || "Failed to link Excel workbook");
      }

      clearPendingExcelUrl();
      onSuccess?.(linkData);
      onClose();
    } catch (err) {
      setError(isSysAdmin ? err.message : sanitizeSpreadsheetTerms(err.message));
    } finally {
      setLinking(false);
    }
  };

  const handleSheetChange = (e) => {
    const newSheet = e.target.value;
    setSheetName(newSheet);
    handleInspect(newSheet, undefined);
  };

  const handleHeaderRowChange = (e) => {
    setHeaderRowNum(e.target.value);
  };

  const handleReinspectRow = () => {
    handleInspect(sheetName, headerRowNum);
  };

  const handleSaveLink = async () => {
    if (!driveId.trim() && !fileId.trim() && !excelUrl.trim()) {
      setError("Please enter your Excel workbook URL.");
      return;
    }
    if (!sheetName.trim()) {
      setError("Please select a worksheet.");
      return;
    }
    if (!clientCol.trim() || !jobCol.trim()) {
      setError("Please select the required columns for client name and job or project name.");
      return;
    }
    setError(null);
    setLinking(true);

    const keyHeaders = [
      clientCol.trim(),
      jobCol.trim(),
      valueCol.trim() || "None",
      startDateCol.trim() || "None",
      endDateCol.trim() || "None",
      statusCol.trim() || "None"
    ].join(", ");

    try {
      const res = await fetch("/api/integrations/excel/link", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          ...(resolvedPulseClientId ? { pulseClientId: resolvedPulseClientId } : {}),
          clientKey: resolvedClientName,
          url: excelUrl.trim() || undefined,
          driveId: driveId.trim() || undefined,
          fileId: fileId.trim() || undefined,
          sheetName: sheetName.trim(),
          rangeAddress: rangeAddress.trim() || "",
          headerRowNum: parseInt(headerRowNum, 10) || 1,
          keyHeaders
        })
      });
      const data = await res.json();
      if (!data.success) {
        throw new Error(data.error || "Failed to link Excel workbook");
      }
      clearPendingExcelUrl();
      onSuccess?.(data);
      onClose();
    } catch (err) {
      setError(isSysAdmin ? err.message : sanitizeSpreadsheetTerms(err.message));
    } finally {
      setLinking(false);
    }
  };

  const handleExcelUrlChange = (newUrl) => {
    setExcelUrl(newUrl);
    if (baselineRef.current) baselineRef.current.urlChanged = true;
    if (typeof window !== "undefined" && pendingUrlStorageKey) {
      window.sessionStorage.setItem(pendingUrlStorageKey, newUrl);
    }
  };

  React.useEffect(() => {
    if (isOpen) {
      baselineRef.current = { inspected: false, urlChanged: false, snapshot: JSON.stringify(getDraftSnapshot()) };
    } else {
      baselineRef.current = null;
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [isOpen]);

  React.useEffect(() => {
    if (typeof window !== "undefined") {
      const p = new URLSearchParams(window.location.search);
      const isExcel = p.get("integration") === "excel" || p.get("tool") === "excel";
      if (isExcel && p.get("status") === "error") {
        const msg = p.get("message") || p.get("error");
        if (msg) setError(msg);
        const queryUrl = p.get("url");
        if (queryUrl && !excelUrl) {
          setExcelUrl(queryUrl);
          setIsLinkSubmitted(true);
        }
      }
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [isOpen]);

  React.useEffect(() => {
    if (isLinkSubmitted && isConnected && excelUrl && excelUrl.trim() && !inspectionData && !inspecting && !isClientView) {
      handleInspect();
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [isLinkSubmitted, isConnected]);

  const handleOAuthConnect = () => {
    if (!excelUrl.trim()) {
      setError("Please enter your Excel workbook URL above before signing in.");
      return;
    }
    if (typeof window !== "undefined" && pendingUrlStorageKey) {
      window.sessionStorage.setItem(pendingUrlStorageKey, excelUrl.trim());
    }
    const q = new URLSearchParams({
      ...(resolvedPulseClientId ? { pulseClientId: resolvedPulseClientId } : {}),
      clientKey: resolvedClientName,
      clientName: resolvedClientName,
      url: excelUrl.trim(),
      redirectBack
    });
    navigateToIntegrationConnect(`/api/integrations/excel/connect?${q.toString()}`);
  };

  const availableHeaders = inspectionData?.headers || [];

  const isWaitingForInspection =
    !isClientView &&
    !inspectionData &&
    (inspecting || (isConnected && isLinkSubmitted && Boolean(excelUrl?.trim()) && !error));

  const hasUnsavedChanges = Boolean(
    isOpen &&
    resolvedClientName &&
    baselineRef.current?.snapshot &&
    JSON.stringify(getDraftSnapshot()) !== baselineRef.current.snapshot
  );

  useModalEscape(Boolean(isOpen && resolvedClientName), onClose, {
    isSaving: Boolean(linking || inspecting),
    hasUnsavedChanges,
  });

  if (!isOpen || !resolvedClientName) return null;

  return (
    <div
      style={{
        position: "fixed",
        overscrollBehavior: "contain",
        inset: 0,
        ...(mobileViewport ? { top: `${mobileViewport.offsetTop}px`, height: `${mobileViewport.height}px`, bottom: "auto" } : {}),
        backgroundColor: "rgba(15, 23, 42, 0.6)",
        backdropFilter: "blur(4px)",
        display: "flex",
        alignItems: "center",
        justifyContent: "center",
        zIndex: 9999,
        padding: getSafeAreaOverlayPadding(mobileViewport, 8, 16),
        boxSizing: "border-box"
      }}
      onClick={onClose}
    >
      <div
        style={{
          background: "#ffffff",
          borderRadius: "16px",
          width: "100%",
          maxWidth: "620px",
          maxHeight: mobileViewport ? "100%" : "min(90vh, 100%)",
          display: "flex",
          flexDirection: "column",
          boxShadow: "0 20px 25px -5px rgba(0, 0, 0, 0.1), 0 10px 10px -5px rgba(0, 0, 0, 0.04)",
          border: "1px solid #e2e8f0",
          overflow: "hidden"
        }}
        onClick={(e) => e.stopPropagation()}
      >
        {/* Header */}
        <div
          style={{
            padding: "18px 24px",
            borderBottom: "1px solid #f1f5f9",
            display: "flex",
            alignItems: "center",
            justifyContent: "space-between",
            background: "#f8fafc"
          }}
        >
          <div style={{ display: "flex", alignItems: "center", gap: "10px" }}>
            {!isClientView && (
              <div
                style={{
                  width: "36px",
                  height: "36px",
                  borderRadius: "8px",
                  background: "rgba(15, 108, 189, 0.12)",
                  color: "#0f6cbd",
                  display: "flex",
                  alignItems: "center",
                  justifyContent: "center",
                  fontWeight: "700",
                  fontSize: "var(--pma-text-lg, 15px)"
                }}
              >
                XL
              </div>
            )}
            <div>
              <h3 style={{ margin: 0, fontSize: "var(--pma-text-lg, 16px)", fontWeight: "700", color: "#0f172a" }}>
                {isClientView ? "Connect Microsoft Excel" : "Connect Microsoft Excel CRM"}
              </h3>
              <span style={{ fontSize: "var(--pma-text-sm, 12px)", color: "#64748b" }}>
                For {resolvedClientName}
              </span>
            </div>
          </div>
          <button
            type="button"
            onClick={onClose}
            style={{
              background: "none",
              border: "none",
              fontSize: "var(--pma-text-xl, 18px)",
              color: "#94a3b8",
              cursor: "pointer",
              padding: "4px 8px"
            }}
          >
            ✕
          </button>
        </div>

        {/* Content Body */}
        <div onFocusCapture={(e) => scrollFieldIntoViewOnMobile(e.target, e.currentTarget)} style={{ padding: "20px 24px", overflowY: "auto", flex: 1 }}>
          {/* Informational badge for PMA admin view only */}
          {!isClientView && (
            <div
              style={{
                background: "#f0f9ff",
                border: "1px solid #bae6fd",
                borderRadius: "8px",
                padding: "12px 14px",
                marginBottom: "18px",
                fontSize: "var(--pma-text-sm, 12.5px)",
                color: "#0369a1",
                lineHeight: "1.5"
              }}
            >
              <strong>Cloud workbook sync:</strong> Pulse connects to Microsoft Excel files on SharePoint or OneDrive via Microsoft Graph API and reconciles deal records automatically.
            </div>
          )}

          {(error || isReconnectRequired) && (
            <div
              style={{
                background: "#fef2f2",
                border: "1px solid #fecaca",
                borderRadius: "8px",
                padding: "10px 14px",
                marginBottom: "16px",
                fontSize: "var(--pma-text-sm, 12px)",
                color: "#991b1b"
              }}
            >
              {error || "Your Microsoft 365 authorisation has expired or been revoked. Please sign in again below to re-authorise access."}
            </div>
          )}

          {/* 1. Excel Workbook URL (Initial Entry) */}
          {!isLinkSubmitted && (
            <div style={{ marginBottom: "20px" }}>
              {!isClientView && (
                <label style={{ display: "block", fontSize: "var(--pma-text-xs, 11px)", fontWeight: "700", textTransform: "uppercase", letterSpacing: "0.5px", color: "#64748b", marginBottom: "8px" }}>
                  1. Paste link to your Excel workbook
                </label>
              )}
              <p style={{ margin: "0 0 12px 0", fontSize: isClientView ? "var(--pma-text-md, 14px)" : "var(--pma-text-sm, 12.5px)", color: isClientView ? "#1e293b" : "#475569", lineHeight: "1.5", fontWeight: isClientView ? 500 : 400 }}>
                {isClientView
                  ? "To start, please enter the OneDrive or SharePoint URL of your CRM Excel spreadsheet:"
                  : "Paste the OneDrive or SharePoint web link to your Excel workbook."}
              </p>
              <form onSubmit={handleSubmitLink} style={{ display: "flex", flexDirection: "column", gap: "12px" }}>
                <input
                  type="text"
                  value={excelUrl}
                  onChange={(e) => handleExcelUrlChange(e.target.value)}
                  placeholder="https://...sharepoint.com/:x:/... or OneDrive link"
                  style={{
                    width: "100%",
                    padding: "10px 14px",
                    borderRadius: "8px",
                    border: "1px solid #cbd5e1",
                    fontSize: "var(--pma-text-input, 13.5px)",
                    boxSizing: "border-box"
                  }}
                />
                {excelUrl.trim() && excelUrl.includes("docs.google.com") && (
                  <div style={{ fontSize: "var(--pma-text-xs, 11.5px)", color: "#b91c1c" }}>
                    This looks like a Google Sheet link. Please use the Google Sheet CRM integration instead.
                  </div>
                )}
                <div>
                  <button
                    type="submit"
                    disabled={!excelUrl.trim()}
                    style={{
                      padding: "10px 20px",
                      borderRadius: "8px",
                      border: "none",
                      background: "#0f6cbd",
                      color: "#ffffff",
                      fontSize: "var(--pma-text-base, 13px)",
                      fontWeight: "600",
                      cursor: !excelUrl.trim() ? "not-allowed" : "pointer",
                      opacity: !excelUrl.trim() ? 0.6 : 1,
                      boxShadow: "0 1px 2px rgba(0,0,0,0.05)"
                    }}
                  >
                    Submit link
                  </button>
                </div>
              </form>
            </div>
          )}

          {/* Step 1 Confirmed & Step 2 Authorisation (Revealed only after link is submitted) */}
          {isLinkSubmitted && (
            <>
              {/* Confirmed Step 1 */}
              <div
                style={{
                  marginBottom: "20px",
                  background: "#f8fafc",
                  border: "1px solid #e2e8f0",
                  borderRadius: "8px",
                  padding: "12px 14px"
                }}
              >
                <div style={{ display: "flex", alignItems: "center", justifyContent: "space-between", gap: "8px" }}>
                  <div style={{ flex: 1, minWidth: 0 }}>
                    <div style={{ fontSize: "var(--pma-text-xs, 11px)", fontWeight: "700", textTransform: "uppercase", letterSpacing: "0.5px", color: "#0369a1", display: "flex", alignItems: "center", gap: "6px" }}>
                      <span>✓</span>
                      <span>{isClientView ? "Spreadsheet link submitted" : "1. Excel workbook link submitted"}</span>
                    </div>
                    <div style={{ fontSize: "var(--pma-text-sm, 12px)", color: "#0f172a", marginTop: "4px", overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap", fontFamily: "monospace" }}>
                      {excelUrl}
                    </div>
                  </div>
                  <button
                    type="button"
                    onClick={() => setIsLinkSubmitted(false)}
                    style={{
                      background: "none",
                      border: "1px solid #cbd5e1",
                      borderRadius: "6px",
                      padding: "5px 10px",
                      color: "#475569",
                      fontSize: "var(--pma-text-xs, 11.5px)",
                      fontWeight: "600",
                      cursor: "pointer",
                      whiteSpace: "nowrap"
                    }}
                  >
                    Change link
                  </button>
                </div>
              </div>

              {/* 2. Microsoft 365 Account Authorisation */}
              <div style={{ marginBottom: isClientView ? "16px" : "20px" }}>
                {!isClientView ? (
                  <label style={{ display: "block", fontSize: "var(--pma-text-xs, 11px)", fontWeight: "700", textTransform: "uppercase", letterSpacing: "0.5px", color: "#64748b", marginBottom: "8px" }}>
                    2. Microsoft 365 account authorisation
                  </label>
                ) : (
                  <label style={{ display: "block", fontSize: "var(--pma-text-base, 13px)", fontWeight: "600", color: "#1e293b", marginBottom: "6px" }}>
                    Authorise access with Microsoft 365
                  </label>
                )}
                {isConnected ? (
                  <div
                    style={{
                      background: "#eff6ff",
                      border: "1px solid #bfdbfe",
                      borderRadius: "8px",
                      padding: "12px 14px",
                      display: "flex",
                      alignItems: "center",
                      justifyContent: "space-between"
                    }}
                  >
                    <div style={{ display: "flex", alignItems: "center", gap: "10px" }}>
                      <span style={{ color: "#1d4ed8", fontSize: "var(--pma-text-lg, 16px)", fontWeight: "700" }}>✓</span>
                      <div>
                        <div style={{ fontSize: "var(--pma-text-base, 13px)", color: "#1d4ed8", fontWeight: "600" }}>
                          Connected to {connectedEmail}
                        </div>
                        <div style={{ fontSize: "var(--pma-text-sm, 12px)", color: "#2563eb", marginTop: "2px" }}>
                          {isClientView ? "Authorised via Microsoft. Ready to complete connection below." : "Ready to inspect workbook and map columns."}
                        </div>
                      </div>
                    </div>
                    <button
                      type="button"
                      onClick={handleOAuthConnect}
                      style={{
                        background: "none",
                        border: "none",
                        color: "#2563eb",
                        fontSize: "var(--pma-text-xs, 11.5px)",
                        fontWeight: "600",
                        textDecoration: "underline",
                        cursor: "pointer",
                        whiteSpace: "nowrap"
                      }}
                    >
                      Switch account
                    </button>
                  </div>
                ) : (
                  <div style={{ background: "#f8fafc", border: "1px solid #e2e8f0", borderRadius: "8px", padding: "14px" }}>
                    <p style={{ margin: "0 0 12px 0", fontSize: isClientView ? "var(--pma-text-base, 13px)" : "var(--pma-text-sm, 12px)", color: "#475569", lineHeight: "1.4" }}>
                      {isClientView
                        ? "Sign in with your Microsoft 365 account to grant Pulse secure, read-only access to this spreadsheet."
                        : "Sign in to grant Pulse read-only access to your OneDrive or SharePoint Excel workbook."}
                    </p>
                    <button
                      type="button"
                      onClick={handleOAuthConnect}
                      style={{
                        width: "100%",
                        padding: "10px 14px",
                        borderRadius: "8px",
                        border: "1px solid #cbd5e1",
                        background: "#ffffff",
                        color: "#1e293b",
                        fontSize: "var(--pma-text-base, 13px)",
                        fontWeight: "600",
                        cursor: "pointer",
                        display: "flex",
                        alignItems: "center",
                        justifyContent: "center",
                        gap: "8px",
                        boxShadow: "0 1px 2px rgba(0,0,0,0.05)"
                      }}
                    >
                      <svg width="16" height="16" viewBox="0 0 23 23">
                        <path fill="#f35325" d="M1 1h10v10H1z" />
                        <path fill="#81bc06" d="M12 1h10v10H12z" />
                        <path fill="#05a6f0" d="M1 12h10v10H1z" />
                        <path fill="#ffba08" d="M12 12h10v10H12z" />
                      </svg>
                      <span>Authorise with Microsoft 365</span>
                    </button>
                  </div>
                )}
              </div>

              {/* Client View: Primary Save Button */}
              {isClientView && isConnected && (
                <div style={{ marginBottom: "16px" }}>
                  <button
                    type="button"
                    onClick={handleClientSave}
                    disabled={linking || !excelUrl.trim()}
                    style={{
                      width: "100%",
                      padding: "11px 16px",
                      borderRadius: "8px",
                      border: "none",
                      background: "#0f6cbd",
                      color: "#ffffff",
                      fontSize: "var(--pma-text-base, 13.5px)",
                      fontWeight: "600",
                      cursor: linking || !excelUrl.trim() ? "not-allowed" : "pointer",
                      boxShadow: "0 1px 2px rgba(0,0,0,0.05)",
                      opacity: !excelUrl.trim() ? 0.6 : 1
                    }}
                  >
                    {linking ? "Saving..." : "Complete connection"}
                  </button>
                </div>
              )}
            </>
          )}

          {/* Loading Spreadsheet Structure (PMA View) */}
          {isWaitingForInspection && (
            <div
              style={{
                background: "#f8fafc",
                border: "1px solid #e2e8f0",
                borderRadius: "10px",
                padding: "28px 16px",
                marginBottom: "18px",
                display: "flex",
                flexDirection: "column",
                alignItems: "center",
                justifyContent: "center",
                gap: "10px",
                textAlign: "center"
              }}
            >
              <div
                style={{
                  width: "28px",
                  height: "28px",
                  border: "3px solid #cbd5e1",
                  borderTopColor: "#0f6cbd",
                  borderRadius: "50%",
                  animation: "spin 0.8s linear infinite"
                }}
              />
              <div>
                <div style={{ fontSize: "var(--pma-text-base, 13.5px)", fontWeight: "600", color: "#0f172a", marginBottom: "4px" }}>
                  Reading spreadsheet structure...
                </div>
                <div style={{ fontSize: "var(--pma-text-sm, 12px)", color: "#64748b", maxWidth: "400px", lineHeight: "1.4" }}>
                  Accessing worksheets, discovering header columns, and preparing field mapping suggestions.
                </div>
              </div>
            </div>
          )}

          {/* Worksheet Selection and Column Mapping */}
          {!isClientView && inspectionData && (
            <div style={{ background: "#f8fafc", borderRadius: "10px", padding: "16px", border: "1px solid #e2e8f0", marginBottom: "18px" }}>
              <h4 style={{ margin: "0 0 12px 0", fontSize: "var(--pma-text-base, 13px)", fontWeight: "700", color: "#0f172a" }}>
                Choose sheet
              </h4>
              <div style={{ display: "grid", gridTemplateColumns: "2fr 1fr", gap: "10px", marginBottom: "14px" }}>
                <div>
                  <label style={{ display: "block", fontSize: "var(--pma-text-xs, 11.5px)", fontWeight: "600", color: "#475569", marginBottom: "4px" }}>
                    Select pipeline worksheet
                  </label>
                  {inspectionData?.worksheets ? (
                    <select
                      value={sheetName}
                      onChange={handleSheetChange}
                      style={{ width: "100%", padding: "8px 10px", borderRadius: "6px", border: "1px solid #cbd5e1", fontSize: "var(--pma-text-sm, 12.5px)", background: "#fff" }}
                    >
                      {inspectionData.worksheets.map((w) => (
                        <option key={w.name} value={w.name}>
                          {w.name}
                        </option>
                      ))}
                    </select>
                  ) : (
                    <input
                      type="text"
                      value={sheetName}
                      onChange={(e) => setSheetName(e.target.value)}
                      placeholder="e.g. Pipeline or Sheet1"
                      style={{ width: "100%", padding: "8px 10px", borderRadius: "6px", border: "1px solid #cbd5e1", fontSize: "var(--pma-text-sm, 12.5px)", boxSizing: "border-box" }}
                    />
                  )}
                </div>

                <div>
                  <label style={{ display: "block", fontSize: "var(--pma-text-xs, 11.5px)", fontWeight: "600", color: "#475569", marginBottom: "4px" }}>
                    Header row number
                  </label>
                  <div style={{ display: "flex", gap: "6px" }}>
                    <input
                      type="number"
                      min="1"
                      value={headerRowNum}
                      onChange={handleHeaderRowChange}
                      style={{ width: "100%", padding: "8px 10px", borderRadius: "6px", border: "1px solid #cbd5e1", fontSize: "var(--pma-text-sm, 12.5px)", boxSizing: "border-box" }}
                    />
                    <button
                      type="button"
                      onClick={handleReinspectRow}
                      disabled={inspecting}
                      title="Re-read headers from specified row number"
                      style={{
                        padding: "8px 10px",
                        borderRadius: "6px",
                        border: "1px solid #cbd5e1",
                        background: "#ffffff",
                        fontSize: "var(--pma-text-xs, 11px)",
                        fontWeight: "600",
                        color: inspecting ? "#94a3b8" : "#475569",
                        cursor: inspecting ? "wait" : "pointer",
                        whiteSpace: "nowrap"
                      }}
                    >
                      {inspecting ? "Reading..." : "Update"}
                    </button>
                  </div>
                </div>
              </div>

              {/* 6 CRM Column Mapping Selectors */}
              <div style={{ marginTop: "14px", borderTop: "1px solid #e2e8f0", paddingTop: "14px" }}>
                <span style={{ fontSize: "var(--pma-text-sm, 12px)", fontWeight: "700", color: "#0f172a", display: "block", marginBottom: "8px" }}>
                  Map key CRM columns
                </span>
                <p style={{ margin: "0 0 12px 0", fontSize: "var(--pma-text-xs, 11.5px)", color: "#64748b" }}>
                  Pulse maps your deal tracking to these standard fields. Only client and job name are required.
                </p>

                <div style={{ display: "grid", gridTemplateColumns: "1fr 1fr", gap: "10px" }}>
                  {/* Client name (Required) */}
                  <div>
                    <label style={{ display: "block", fontSize: "var(--pma-text-xs, 11px)", fontWeight: "600", color: "#334155", marginBottom: "3px" }}>
                      Client name *
                    </label>
                    <select
                      value={clientCol}
                      onChange={(e) => setClientCol(e.target.value)}
                      style={{
                        width: "100%",
                        padding: "7px 9px",
                        borderRadius: "6px",
                        border: clientCol ? "1px solid #cbd5e1" : "1px solid #f87171",
                        fontSize: "var(--pma-text-sm, 12px)",
                        background: "#ffffff"
                      }}
                    >
                      <option value="">-- Select column --</option>
                      {availableHeaders.map((h, i) => (
                        <option key={i} value={h}>
                          {h}
                        </option>
                      ))}
                    </select>
                  </div>

                  {/* Job or project name (Required) */}
                  <div>
                    <label style={{ display: "block", fontSize: "var(--pma-text-xs, 11px)", fontWeight: "600", color: "#334155", marginBottom: "3px" }}>
                      Job or project name *
                    </label>
                    <select
                      value={jobCol}
                      onChange={(e) => setJobCol(e.target.value)}
                      style={{
                        width: "100%",
                        padding: "7px 9px",
                        borderRadius: "6px",
                        border: jobCol ? "1px solid #cbd5e1" : "1px solid #f87171",
                        fontSize: "var(--pma-text-sm, 12px)",
                        background: "#ffffff"
                      }}
                    >
                      <option value="">-- Select column --</option>
                      {availableHeaders.map((h, i) => (
                        <option key={i} value={h}>
                          {h}
                        </option>
                      ))}
                    </select>
                  </div>

                  {/* Deal value or revenue (Optional) */}
                  <div>
                    <label style={{ display: "block", fontSize: "var(--pma-text-xs, 11px)", fontWeight: "600", color: "#334155", marginBottom: "3px" }}>
                      Deal value or revenue (optional)
                    </label>
                    <select
                      value={valueCol}
                      onChange={(e) => setValueCol(e.target.value)}
                      style={{
                        width: "100%",
                        padding: "7px 9px",
                        borderRadius: "6px",
                        border: "1px solid #cbd5e1",
                        fontSize: "var(--pma-text-sm, 12px)",
                        background: "#ffffff"
                      }}
                    >
                      <option value="">-- None / not in sheet --</option>
                      {availableHeaders.map((h, i) => (
                        <option key={i} value={h}>
                          {h}
                        </option>
                      ))}
                    </select>
                  </div>

                  {/* Start date */}
                  <div>
                    <label style={{ display: "block", fontSize: "var(--pma-text-xs, 11px)", fontWeight: "600", color: "#334155", marginBottom: "3px" }}>
                      Start date
                    </label>
                    <select
                      value={startDateCol}
                      onChange={(e) => setStartDateCol(e.target.value)}
                      style={{
                        width: "100%",
                        padding: "7px 9px",
                        borderRadius: "6px",
                        border: "1px solid #cbd5e1",
                        fontSize: "var(--pma-text-sm, 12px)",
                        background: "#ffffff"
                      }}
                    >
                      <option value="">-- None / not in sheet --</option>
                      {availableHeaders.map((h, i) => (
                        <option key={i} value={h}>
                          {h}
                        </option>
                      ))}
                    </select>
                  </div>

                  {/* End date */}
                  <div>
                    <label style={{ display: "block", fontSize: "var(--pma-text-xs, 11px)", fontWeight: "600", color: "#334155", marginBottom: "3px" }}>
                      End date
                    </label>
                    <select
                      value={endDateCol}
                      onChange={(e) => setEndDateCol(e.target.value)}
                      style={{
                        width: "100%",
                        padding: "7px 9px",
                        borderRadius: "6px",
                        border: "1px solid #cbd5e1",
                        fontSize: "var(--pma-text-sm, 12px)",
                        background: "#ffffff"
                      }}
                    >
                      <option value="">-- None / not in sheet --</option>
                      {availableHeaders.map((h, i) => (
                        <option key={i} value={h}>
                          {h}
                        </option>
                      ))}
                    </select>
                  </div>

                  {/* Stage or probability */}
                  <div>
                    <label style={{ display: "block", fontSize: "var(--pma-text-xs, 11px)", fontWeight: "600", color: "#334155", marginBottom: "3px" }}>
                      Stage or probability
                    </label>
                    <select
                      value={statusCol}
                      onChange={(e) => setStatusCol(e.target.value)}
                      style={{
                        width: "100%",
                        padding: "7px 9px",
                        borderRadius: "6px",
                        border: "1px solid #cbd5e1",
                        fontSize: "var(--pma-text-sm, 12px)",
                        background: "#ffffff"
                      }}
                    >
                      <option value="">-- None / not in sheet --</option>
                      {availableHeaders.map((h, i) => (
                        <option key={i} value={h}>
                          {h}
                        </option>
                      ))}
                    </select>
                  </div>
                </div>
              </div>
            </div>
          )}

          {/* Action Button - Admin / Manager Only */}
          {!isClientView && inspectionData && (
            <button
              type="button"
              onClick={handleSaveLink}
              disabled={linking}
              style={{
                width: "100%",
                padding: "11px",
                borderRadius: "8px",
                border: "none",
                background: "#0f6cbd",
                color: "#ffffff",
                fontSize: "var(--pma-text-base, 13px)",
                fontWeight: "700",
                cursor: linking ? "wait" : "pointer"
              }}
            >
              {linking ? "Linking CRM source..." : `Link "${sheetName || "Workbook"}" as CRM source`}
            </button>
          )}
        </div>
      </div>
    </div>
  );
}
