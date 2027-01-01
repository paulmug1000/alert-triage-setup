import React, { useEffect, useMemo, useState, useCallback, useRef } from "react";
import { createPortal } from "react-dom";
import Spinner from "./Spinner";
import { useOptionalAppGlobals } from "../hooks/useAppGlobals";
import { useMobileVisualViewport, getSafeAreaOverlayPadding } from "../hooks/useMobileVisualViewport";
import { useModalEscape } from "../hooks/useModalEscape";
import { sanitizeSpreadsheetTerms, getExpenseSourceTypeInfo } from "../utils/helpers";

let _pdfJsPromise = null;

/**
 * Lazily loads the vendored `pdf.js` module and configures its local worker once per tab.
 */
async function loadPdfJs() {
  if (typeof window === "undefined") {
    throw new Error("PDF preview is only available in the browser.");
  }
  if (window.pdfjsLib?.getDocument) {
    return window.pdfjsLib;
  }
  if (_pdfJsPromise) return _pdfJsPromise;
  _pdfJsPromise = (async () => {
    try {
      const pdfjsUrl = "/vendor/pdfjs/pdf.min.mjs";
    const mod = await import(/* webpackIgnore: true */ pdfjsUrl);
      const pdfjsLib = mod?.getDocument ? mod : (mod?.default || window.pdfjsLib);
      if (!pdfjsLib?.getDocument) {
        throw new Error("Local PDF renderer failed to initialize.");
      }
      pdfjsLib.GlobalWorkerOptions.workerSrc = "/vendor/pdfjs/pdf.worker.min.mjs";
      window.pdfjsLib = pdfjsLib;
      return pdfjsLib;
    } catch (err) {
      _pdfJsPromise = null;
      throw err;
    }
  })();
  return _pdfJsPromise;
}

const MAX_INLINE_PDF_PAGES = 25;

/**
 * Renders PDF attachment bytes onto HTML `<canvas>` pages using local `pdf.js`,
 * avoiding CSP `frame-src` / `object-src` blocks on `blob:` PDF iframes.
 */
function PdfCanvasPreview({ bytes, fileName, zoom = 1, onPageCount, onDownload }) {
  const scrollRef = useRef(null);
  const hostRef = useRef(null);
  const onPageCountRef = useRef(onPageCount);
  onPageCountRef.current = onPageCount;

  const [renderStatus, setRenderStatus] = useState("loading"); // "loading" | "ready" | "error"
  const [renderError, setRenderError] = useState("");
  const [totalPages, setTotalPages] = useState(0);

  useEffect(() => {
    const hostEl = hostRef.current;
    if (!bytes || !hostEl) return undefined;

    let cancelled = false;
    let activePdfDoc = null;
    let activeRenderTask = null;

    setRenderStatus("loading");
    setRenderError("");
    hostEl.innerHTML = "";

    (async () => {
      try {
        const pdfjsLib = await loadPdfJs();
        if (cancelled) return;
        // Clone byte array so Worker transfer never detaches caller's Uint8Array across zoom changes
        const loadingTask = pdfjsLib.getDocument({
          data: bytes.slice(),
          isEvalSupported: false,
        });
        const pdfDoc = await loadingTask.promise;
        activePdfDoc = pdfDoc;
        if (cancelled) {
          await pdfDoc.destroy().catch(() => { });
          return;
        }

        const numPages = Number(pdfDoc.numPages) || 0;
        setTotalPages(numPages);
        if (typeof onPageCountRef.current === "function") {
          onPageCountRef.current(numPages);
        }

        const containerWidth = scrollRef.current?.clientWidth || 640;
        const baseWidth = Math.max(320, Math.min(640, containerWidth - 24));
        const dpr = Math.min(window.devicePixelRatio || 1, 2);
        const pageLimit = Math.min(numPages, MAX_INLINE_PDF_PAGES);

        for (let pageNum = 1; pageNum <= pageLimit; pageNum++) {
          if (cancelled) break;
          const page = await pdfDoc.getPage(pageNum);
          if (cancelled) break;

          const baseViewport = page.getViewport({ scale: 1 });
          const fitScale = baseViewport.width > 0 ? baseWidth / baseViewport.width : 1;
          const viewport = page.getViewport({ scale: fitScale * zoom });

          const canvas = document.createElement("canvas");
          canvas.width = Math.max(1, Math.floor(viewport.width * dpr));
          canvas.height = Math.max(1, Math.floor(viewport.height * dpr));
          canvas.style.width = `${Math.floor(viewport.width)}px`;
          canvas.style.height = `${Math.floor(viewport.height)}px`;
          canvas.style.display = "block";
          canvas.style.margin = pageNum < pageLimit ? "0 auto 10px auto" : "0 auto";
          canvas.style.background = "#ffffff";
          canvas.style.boxShadow = "0 1px 3px rgba(15, 23, 42, 0.14)";
          canvas.style.borderRadius = "3px";
          canvas.setAttribute("aria-label", `${fileName || "PDF document"} page ${pageNum}`);

          const ctx = canvas.getContext("2d");
          ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
          hostEl.appendChild(canvas);

          activeRenderTask = page.render({ canvasContext: ctx, viewport });
          await activeRenderTask.promise;
          activeRenderTask = null;
        }

        if (!cancelled) {
          setRenderStatus("ready");
        }
      } catch (err) {
        if (cancelled || err?.name === "RenderingCancelledException") return;
        setRenderError(
          err?.message || "Unable to render inline preview for this PDF. Use Download to open it locally."
        );
        setRenderStatus("error");
      }
    })();

    return () => {
      cancelled = true;
      try {
        activeRenderTask?.cancel();
      } catch { }
      if (activePdfDoc) {
        activePdfDoc.destroy().catch(() => { });
      }
      if (hostEl) {
        hostEl.innerHTML = "";
      }
    };
  }, [bytes, zoom, fileName]);

  return (
    <div
      ref={scrollRef}
      style={{
        maxHeight: "480px",
        overflowY: "auto",
        overflowX: "auto",
        background: "#e2e8f0",
        padding: "12px",
      }}
    >
      {renderStatus === "loading" && (
        <div style={{ padding: "20px 12px", textAlign: "center", fontSize: "var(--pma-text-sm, 12.5px)", color: "#475569" }}>
          Rendering PDF preview...
        </div>
      )}

      {renderStatus === "error" ? (
        <div
          style={{
            padding: "20px 14px",
            textAlign: "center",
            background: "#ffffff",
            borderRadius: "6px",
            border: "1px solid #cbd5e1",
          }}
        >
          <div style={{ fontSize: "var(--pma-text-sm, 12.5px)", color: "#334155", marginBottom: "10px" }}>
            Unable to render inline preview for this PDF. Use Download to open it locally.
          </div>
          {renderError && (
            <div style={{ fontSize: "var(--pma-text-xs, 11px)", color: "#64748b", marginBottom: "10px" }}>
              {renderError}
            </div>
          )}
          {typeof onDownload === "function" && (
            <button
              type="button"
              onClick={onDownload}
              style={{
                padding: "5px 12px",
                borderRadius: "5px",
                border: "1px solid #cbd5e1",
                background: "#f8fafc",
                color: "#0f172a",
                fontSize: "var(--pma-text-sm, 12px)",
                fontWeight: "600",
                cursor: "pointer",
              }}
            >
              Download
            </button>
          )}
        </div>
      ) : (
        <div ref={hostRef} />
      )}

      {renderStatus === "ready" && totalPages > MAX_INLINE_PDF_PAGES && (
        <div
          style={{
            marginTop: "10px",
            padding: "8px 10px",
            background: "#f8fafc",
            border: "1px solid #cbd5e1",
            borderRadius: "6px",
            fontSize: "var(--pma-text-xs, 11.5px)",
            color: "#475569",
            textAlign: "center",
          }}
        >
          Showing first {MAX_INLINE_PDF_PAGES} of {totalPages} pages. Download the file to view all pages.
        </div>
      )}
    </div>
  );
}

function getCurrencySymbol(currencyCode) {
  const code = String(currencyCode || "GBP").trim().toUpperCase();
  if (code === "GBP") return "£";
  if (code === "USD") return "$";
  if (code === "EUR") return "€";
  if (code === "AUD") return "A$";
  if (code === "CAD") return "C$";
  return `${code} `;
}

function formatMoney(amount, currencyCode = "GBP") {
  const n = Number(amount);
  if (!Number.isFinite(n)) return "—";
  const abs = Math.abs(n);
  const sym = getCurrencySymbol(currencyCode);
  const formatted = abs.toLocaleString("en-GB", { minimumFractionDigits: 2, maximumFractionDigits: 2 });
  return n < 0 ? `-${sym}${formatted}` : `${sym}${formatted}`;
}

function formatGbp(amount) {
  return formatMoney(amount, "GBP");
}

function formatBytes(bytes) {
  const n = Number(bytes);
  if (!Number.isFinite(n) || n <= 0) return "";
  if (n < 1024) return `${n} B`;
  if (n < 1024 * 1024) return `${(n / 1024).toFixed(1)} KB`;
  return `${(n / (1024 * 1024)).toFixed(1)} MB`;
}

function getStatusBadgeStyle(status) {
  const s = String(status || "").trim().toLowerCase();
  if (s === "paid" || s.includes("paid in full")) {
    return { backgroundColor: "#dcfce7", color: "#166534", border: "1px solid #bbf7d0" };
  }
  if (s === "draft") {
    return { backgroundColor: "#ffedd5", color: "#9a3412", border: "1px solid #fed7aa" };
  }
  if (s === "authorised" || s === "authorized" || s === "received" || s === "unpaid" || s === "open") {
    return { backgroundColor: "#e0f2fe", color: "#0369a1", border: "1px solid #bae6fd" };
  }
  if (s.includes("part-paid") || s.includes("part paid") || s.includes("partpaid")) {
    return { backgroundColor: "#fef3c7", color: "#92400e", border: "1px solid #fde68a" };
  }
  if (s === "voided" || s === "deleted") {
    return { backgroundColor: "#fee2e2", color: "#991b1b", border: "1px solid #fecaca" };
  }
  return { backgroundColor: "#f1f5f9", color: "#475569", border: "1px solid #e2e8f0" };
}

function formatCostTypeLabel(costType) {
  const ct = String(costType || "").trim().toLowerCase();
  if (ct === "pass_through" || ct === "passthrough") return "Pass-through";
  if (ct === "contractor") return "Contractor";
  if (ct === "overhead") return "Overhead";
  return "";
}

function isPreviewableMime(mimeType, fileName = "") {
  const m = String(mimeType || "").trim().toLowerCase();
  if (m === "application/pdf" || m.startsWith("image/")) return true;
  const f = String(fileName || "").trim().toLowerCase();
  return /\.(pdf|png|jpe?g|gif|webp)$/i.test(f);
}

export function ExpenseDetailsContent({
  expenseId,
  reference = "",
  description = "",
  clientId = "",
  clientName,
  fallbackSummary = null,
  surface = "pma",
  isAdmin: propIsAdmin,
  embedded = false,
}) {
  const { allClientsMap } = useOptionalAppGlobals();
  const isAdmin = useMemo(() => {
    if (propIsAdmin !== undefined) return Boolean(propIsAdmin);
    if (typeof window !== "undefined" && window.__PULSE_SESSION_USER__) {
      const u = window.__PULSE_SESSION_USER__;
      return Boolean(!u.isReadOnly && (u.isAdmin || u.role === "Admin"));
    }
    return false;
  }, [propIsAdmin]);

  const resolvedIds = useMemo(() => {
    const cName = String(clientName || fallbackSummary?.tenantClientName || "").trim();
    const cNameLower = cName.toLowerCase();
    const directClientId = String(clientId || "").trim();
    let matchedKey = "";
    let matchedClient = null;
    if (allClientsMap && typeof allClientsMap === "object") {
      if (cName && allClientsMap[cName]) {
        matchedKey = cName;
        matchedClient = allClientsMap[cName];
      } else {
        for (const [k, v] of Object.entries(allClientsMap)) {
          if (!v || typeof v !== "object") continue;
          const vNameLower = String(v.clientName || k || "").trim().toLowerCase();
          if (cNameLower && (vNameLower === cNameLower || String(k).trim().toLowerCase() === cNameLower)) {
            matchedKey = v.clientName || k;
            matchedClient = v;
            break;
          }
          if (directClientId && v.clientId === directClientId) {
            matchedKey = v.clientName || k;
            matchedClient = v;
            break;
          }
        }
      }
    }
    return {
      clientId: directClientId || matchedClient?.clientId || "",
      clientName: cName || matchedClient?.clientName || matchedKey || "",
    };
  }, [clientId, clientName, fallbackSummary?.tenantClientName, allClientsMap]);

  const cleanExpId = useMemo(() => String(expenseId || "").replace(/^#/, "").trim(), [expenseId]);
  const cleanRef = useMemo(() => String(reference || fallbackSummary?.reference || "").trim(), [reference, fallbackSummary?.reference]);
  const cleanDesc = useMemo(() => String(description || fallbackSummary?.description || "").trim(), [description, fallbackSummary?.description]);

  const isPortalSurface = surface === "portal";
  const hasLookupContext = isPortalSurface
    ? Boolean((cleanExpId || cleanRef) && resolvedIds.clientId)
    : Boolean((cleanExpId || cleanRef) && (resolvedIds.clientId || resolvedIds.clientName));

  const [loading, setLoading] = useState(false);
  const [error, setError] = useState("");
  const [result, setResult] = useState(null);

  const [attBusyId, setAttBusyId] = useState("");
  const [attError, setAttError] = useState("");
  const [previewState, setPreviewState] = useState(null); // { attachmentId, url, mimeType, fileName, isPdf, bytes }
  const [previewZoom, setPreviewZoom] = useState(1);
  const [pdfPageCount, setPdfPageCount] = useState(null);
  const blobUrlsRef = useRef([]);

  const triggerDownloadUrl = useCallback((url, fileName) => {
    if (!url) return;
    const a = document.createElement("a");
    a.href = url;
    a.download = fileName || "attachment";
    document.body.appendChild(a);
    a.click();
    document.body.removeChild(a);
  }, []);

  const revokeAllBlobs = useCallback(() => {
    for (const url of blobUrlsRef.current) {
      try {
        URL.revokeObjectURL(url);
      } catch { }
    }
    blobUrlsRef.current = [];
  }, []);

  useEffect(() => {
    return () => {
      revokeAllBlobs();
    };
  }, [revokeAllBlobs]);

  useEffect(() => {
    let active = true;
    revokeAllBlobs();
    setPreviewState(null);
    setAttError("");
    setAttBusyId("");

    if (!hasLookupContext) {
      setLoading(false);
      setError("");
      setResult(null);
      return;
    }

    setLoading(true);
    setError("");

    const endpoint = isPortalSurface ? "/api/portal/expense-details" : "/api/triage";
    const payload = isPortalSurface
      ? {
        ...(resolvedIds.clientId ? { clientId: resolvedIds.clientId } : {}),
        clientName: resolvedIds.clientName || undefined,
        expenseId: cleanExpId || undefined,
        reference: cleanRef || undefined,
        description: cleanDesc || undefined,
      }
      : {
        action: "get_expense_details",
        ...(resolvedIds.clientId ? { clientId: resolvedIds.clientId } : {}),
        clientName: resolvedIds.clientName || undefined,
        expenseId: cleanExpId || undefined,
        reference: cleanRef || undefined,
        description: cleanDesc || undefined,
      };

    fetch(endpoint, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(payload),
    })
      .then((res) => res.json())
      .then((data) => {
        if (!active) return;
        if (!data.success) {
          const msg = data.error || "Unable to load expense details.";
          setError(isAdmin ? msg : sanitizeSpreadsheetTerms(msg));
          setResult(null);
        } else {
          setResult(data);
        }
      })
      .catch((err) => {
        if (!active) return;
        const msg = err?.message || "Unable to load expense details.";
        setError(isAdmin ? msg : sanitizeSpreadsheetTerms(msg));
        setResult(null);
      })
      .finally(() => {
        if (active) setLoading(false);
      });

    return () => {
      active = false;
    };
  }, [
    hasLookupContext,
    isPortalSurface,
    cleanExpId,
    cleanRef,
    cleanDesc,
    resolvedIds.clientId,
    resolvedIds.clientName,
    isAdmin,
    revokeAllBlobs,
  ]);

  const detail = result?.detail || null;
  const foundInAccounting = Boolean(result?.foundInAccounting && detail);

  const fetchAttachmentBlob = useCallback(
    async (att, mode) => {
      if (!att?.attachmentId || !detail?.externalId) return;
      setAttError("");
      setAttBusyId(`${att.attachmentId}:${mode}`);
      try {
        const endpoint = isPortalSurface ? "/api/portal/expense-attachment" : "/api/pma/expense-attachment";
        const resp = await fetch(endpoint, {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({
            ...(resolvedIds.clientId ? { clientId: resolvedIds.clientId } : {}),
            clientName: resolvedIds.clientName || undefined,
            expenseId: detail.externalId,
            attachmentId: att.attachmentId,
            disposition: mode === "preview" ? "inline" : "attachment",
          }),
        });
        if (!resp.ok) {
          const errJson = await resp.json().catch(() => ({}));
          const rawErr = errJson?.error || `Unable to load attachment (HTTP ${resp.status}).`;
          setAttError(isAdmin ? rawErr : sanitizeSpreadsheetTerms(rawErr));
          return;
        }
        const arrayBuffer = await resp.arrayBuffer();
        const resolvedMime = (resp.headers.get("content-type") || att.mimeType || "application/octet-stream")
          .split(";")[0]
          .trim()
          .toLowerCase();
        const blob = new Blob([arrayBuffer], { type: resolvedMime });
        const url = URL.createObjectURL(blob);
        blobUrlsRef.current.push(url);
        const safeName = att.fileName || resp.headers.get("X-Pulse-Attachment-Filename") || "attachment";
        const isPdf = resolvedMime === "application/pdf" || safeName.toLowerCase().endsWith(".pdf");
        if (mode === "preview") {
          setPreviewZoom(1);
          setPdfPageCount(null);
          setPreviewState({
            attachmentId: att.attachmentId,
            url,
            mimeType: resolvedMime,
            fileName: safeName,
            isPdf,
            bytes: isPdf ? new Uint8Array(arrayBuffer) : null,
          });
        } else {
          triggerDownloadUrl(url, safeName);
        }
      } catch (err) {
        const rawErr = err?.message || "Failed to fetch attachment.";
        setAttError(isAdmin ? rawErr : sanitizeSpreadsheetTerms(rawErr));
      } finally {
        setAttBusyId("");
      }
    },
    [detail?.externalId, isPortalSurface, resolvedIds.clientId, resolvedIds.clientName, isAdmin, triggerDownloadUrl]
  );

  const displayCurrency = String(detail?.currencyCode || fallbackSummary?.currencyCode || "GBP").toUpperCase();
  const isForeignCurrency = displayCurrency !== "GBP" && Number(detail?.currencyRate || 1) > 0;
  const displaySupplier = detail?.supplierName || fallbackSummary?.supplierName || "";
  const displayStatus = detail?.status || fallbackSummary?.status || "";
  const typeInfo = getExpenseSourceTypeInfo(detail?.entityType || fallbackSummary?.sourceType, detail?.provider);
  const isNonBill = typeInfo.isNonBill;
  const displayTypeLabel = isNonBill ? typeInfo.badgeLabel : typeInfo.label;
  const displayCostType = formatCostTypeLabel(detail?.costType);
  const displayRef = detail?.reference || detail?.invoiceNumber || cleanRef || "";
  const displayBillNo = detail?.invoiceNumber && detail.invoiceNumber !== displayRef ? detail.invoiceNumber : "";
  const displayAccount =
    detail?.accountCode && detail?.accountName && !detail.accountName.startsWith(detail.accountCode)
      ? `${detail.accountCode} · ${detail.accountName}`
      : detail?.accountName || detail?.accountCode || fallbackSummary?.accountName || "";
  const displayJobName = fallbackSummary?.jobName || "";
  const displayTxnDate = detail?.txnDate || fallbackSummary?.date || "";
  const displayDueDate = detail?.dueDate || fallbackSummary?.dueDate || "";
  const displayPaidDate = detail?.paidDate || fallbackSummary?.datePaid || "";

  const lineItems = useMemo(() => {
    if (Array.isArray(detail?.lineItems) && detail.lineItems.length > 0) {
      return detail.lineItems;
    }
    return [];
  }, [detail]);

  const lineItemsTotalGbp = useMemo(
    () =>
      Math.round(
        lineItems.reduce((sum, li) => sum + (Number(li?.amountGbp ?? li?.amount) || 0), 0) * 100
      ) / 100,
    [lineItems]
  );

  const lineItemsTotalNative = useMemo(
    () =>
      Math.round(
        lineItems.reduce((sum, li) => sum + (Number(li?.amount ?? li?.amountGbp) || 0), 0) * 100
      ) / 100,
    [lineItems]
  );

  const fallbackNet = fallbackSummary?.amount !== undefined && fallbackSummary?.amount !== "" ? Number(fallbackSummary.amount) : null;
  const fallbackVat = fallbackSummary?.vatAmount !== undefined && fallbackSummary?.vatAmount !== "" ? Number(fallbackSummary.vatAmount) : null;
  const fallbackGross = fallbackSummary?.grossAmount !== undefined && fallbackSummary?.grossAmount !== "" ? Number(fallbackSummary.grossAmount) : null;

  const totalsSource = detail?.parentTotals?.isParentBillTotal ? detail.parentTotals : detail?.lineAmounts;
  const isShowingParentTotal = Boolean(detail?.parentTotals?.isParentBillTotal);

  const summaryCards = foundInAccounting && totalsSource
    ? [
      {
        label: isShowingParentTotal
          ? (isNonBill ? "Transaction subtotal (excl. VAT)" : "Bill subtotal (excl. VAT)")
          : "Net amount (excl. VAT)",
        value: formatMoney(totalsSource.subTotal ?? totalsSource.net, displayCurrency),
        sub: isForeignCurrency ? `${formatGbp(totalsSource.subTotalGbp ?? totalsSource.netGbp)} GBP` : null,
      },
      {
        label: "VAT / tax",
        value: formatMoney(totalsSource.taxTotal ?? totalsSource.vat, displayCurrency),
        sub: isForeignCurrency ? `${formatGbp(totalsSource.taxTotalGbp ?? totalsSource.vatGbp)} GBP` : null,
      },
      {
        label: isShowingParentTotal
          ? (isNonBill ? "Transaction total (incl. VAT)" : "Bill total (incl. VAT)")
          : "Total (incl. VAT)",
        value: formatMoney(totalsSource.total ?? totalsSource.gross, displayCurrency),
        sub: isForeignCurrency ? `${formatGbp(totalsSource.totalGbp ?? totalsSource.grossGbp)} GBP` : null,
        highlight: true,
      },
      {
        label: "Amount paid",
        value: formatMoney(totalsSource.amountPaid, displayCurrency),
        sub: isForeignCurrency ? `${formatGbp(totalsSource.amountPaidGbp)} GBP` : null,
      },
      {
        label: "Amount due",
        value: formatMoney(totalsSource.amountDue, displayCurrency),
        sub: isForeignCurrency ? `${formatGbp(totalsSource.amountDueGbp)} GBP` : null,
        accent: Number(totalsSource.amountDue) > 0.01 ? "#b45309" : "#15803d",
      },
    ]
    : [
      ...(Number.isFinite(fallbackNet)
        ? [{ label: "Net amount (excl. VAT)", value: formatGbp(fallbackNet), highlight: !Number.isFinite(fallbackGross) }]
        : []),
      ...(Number.isFinite(fallbackVat) ? [{ label: "VAT / tax", value: formatGbp(fallbackVat) }] : []),
      ...(Number.isFinite(fallbackGross) ? [{ label: "Total (incl. VAT)", value: formatGbp(fallbackGross), highlight: true }] : []),
    ];

  const tags = detail?.tags || {};
  const tagPills = [
    tags.className ? { label: "Class", value: tags.className } : null,
    tags.department ? { label: "Department", value: tags.department } : null,
    tags.itemName ? { label: "Item", value: tags.itemName } : null,
    tags.quantity !== null && tags.quantity !== undefined && tags.unitPrice !== null && tags.unitPrice !== undefined
      ? { label: "Qty × rate", value: `${tags.quantity} × ${formatMoney(tags.unitPrice, displayCurrency)}` }
      : null,
    ...(Array.isArray(tags.tracking)
      ? tags.tracking.map((t) => ({ label: t.name || "Tracking", value: t.option }))
      : []),
  ].filter((p) => p && p.value);

  const attachments = Array.isArray(detail?.attachments) ? detail.attachments : [];
  const attachmentsState = detail?.attachmentsState || "unavailable";
  const showAttachmentsCard = embedded
    ? attachments.length > 0 || (attachmentsState === "scope_missing" && detail?.hasAttachments === true)
    : foundInAccounting;
  const showBreakdownCard = !embedded || loading || lineItems.length > 0 || foundInAccounting;

  return (
    <div style={{ display: "flex", flexDirection: "column", gap: embedded ? "10px" : "14px" }}>
      {/* Header badges (standalone only — omitted when embedded in a parent modal) */}
      {!embedded && (
        <div
          style={{
            display: "flex",
            justifyContent: "space-between",
            alignItems: "center",
            flexWrap: "wrap",
            gap: "8px",
            padding: "10px 12px",
            background: "#f8fafc",
            border: "1px solid #e2e8f0",
            borderRadius: "8px",
          }}
        >
          <div style={{ display: "flex", alignItems: "center", gap: "8px", flexWrap: "wrap" }}>
            <span style={{ fontSize: "var(--pma-text-lg, 15px)", fontWeight: "700", color: "#0f172a" }}>
              {displaySupplier || (displayRef ? `Ref ${displayRef}` : "Expense")}
            </span>
            {displayStatus && (
              <span
                style={{
                  ...getStatusBadgeStyle(displayStatus),
                  padding: "2px 8px",
                  borderRadius: "12px",
                  fontSize: "var(--pma-text-xs, 11px)",
                  fontWeight: "600",
                }}
              >
                {displayStatus}
              </span>
            )}
            {displayTypeLabel && (
              <span
                title={isNonBill ? typeInfo.whereToFindHint : undefined}
                style={{
                  padding: "2px 8px",
                  borderRadius: "12px",
                  fontSize: "var(--pma-text-xs, 11px)",
                  fontWeight: isNonBill ? "700" : "600",
                  background: isNonBill ? "#fef3c7" : "#f1f5f9",
                  color: isNonBill ? "#92400e" : "#475569",
                  border: `1px solid ${isNonBill ? "#fcd34d" : "#cbd5e1"}`,
                }}
              >
                {displayTypeLabel}
              </span>
            )}
            {displayCostType && (
              <span
                style={{
                  padding: "2px 8px",
                  borderRadius: "12px",
                  fontSize: "var(--pma-text-xs, 11px)",
                  fontWeight: "600",
                  background: "#f5f3ff",
                  color: "#6d28d9",
                  border: "1px solid #ddd6fe",
                }}
              >
                {displayCostType}
              </span>
            )}
            {isForeignCurrency && (
              <span
                style={{
                  padding: "2px 8px",
                  borderRadius: "12px",
                  fontSize: "var(--pma-text-xs, 11px)",
                  fontWeight: "600",
                  background: "#eef2ff",
                  color: "#3730a3",
                  border: "1px solid #c7d2fe",
                }}
              >
                {displayCurrency} (rate {Number(detail.currencyRate).toFixed(4)})
              </span>
            )}
          </div>
          {cleanExpId && (
            <span style={{ fontSize: "var(--pma-text-xs, 11px)", color: "#64748b", fontWeight: "600" }}>
              ID: {cleanExpId}
            </span>
          )}
        </div>
      )}

      {isNonBill && typeInfo.whereToFindHint && (
        <div
          style={{
            padding: "9px 12px",
            borderRadius: "8px",
            background: "#fef3c7",
            border: "1px solid #fcd34d",
            color: "#78350f",
            fontSize: "var(--pma-text-sm, 12px)",
            lineHeight: "1.45",
          }}
        >
          <strong style={{ color: "#92400e" }}>{typeInfo.badgeLabel}:</strong> {typeInfo.whereToFindHint}
        </div>
      )}

      {/* Loading / error notice */}
      {loading && (
        <div
          style={{
            display: "flex",
            alignItems: "center",
            gap: "8px",
            padding: "10px 12px",
            background: "#eff6ff",
            border: "1px solid #bfdbfe",
            borderRadius: "8px",
            color: "#1e40af",
            fontSize: "var(--pma-text-sm, 12.5px)",
            fontWeight: "600",
          }}
        >
          <Spinner size={14} color="#2563eb" />
          <span>Loading expense details...</span>
        </div>
      )}

      {!loading && error && (
        <div
          style={{
            padding: "10px 12px",
            background: "#fef2f2",
            border: "1px solid #fecaca",
            borderRadius: "8px",
            color: "#991b1b",
            fontSize: "var(--pma-text-sm, 12.5px)",
          }}
        >
          {error}
        </div>
      )}

      {/* Key metadata (standalone only — omitted when embedded in a parent modal) */}
      {!embedded && (
        <div
          style={{
            display: "grid",
            gridTemplateColumns: "repeat(auto-fit, minmax(155px, 1fr))",
            gap: "10px",
            padding: "12px",
            background: "#ffffff",
            border: "1px solid #e2e8f0",
            borderRadius: "8px",
          }}
        >
          {!displaySupplier && (
            <div>
              <div style={{ fontSize: "var(--pma-text-xs, 11px)", fontWeight: "600", color: "#64748b", marginBottom: "2px" }}>Supplier</div>
              <div style={{ fontSize: "var(--pma-text-base, 13px)", fontWeight: "600", color: "#0f172a", wordBreak: "break-word" }}>—</div>
            </div>
          )}
          <div>
            <div style={{ fontSize: "var(--pma-text-xs, 11px)", fontWeight: "600", color: "#64748b", marginBottom: "2px" }}>
              {isNonBill ? "Reference" : "Bill / ref number"}
            </div>
            <div style={{ fontSize: "var(--pma-text-base, 13px)", fontWeight: "600", color: "#0f172a", wordBreak: "break-word" }}>
              {displayRef || "—"}
            </div>
          </div>
          {displayBillNo && (
            <div>
              <div style={{ fontSize: "var(--pma-text-xs, 11px)", fontWeight: "600", color: "#64748b", marginBottom: "2px" }}>Bill number</div>
              <div style={{ fontSize: "var(--pma-text-base, 13px)", color: "#334155", wordBreak: "break-word" }}>{displayBillNo}</div>
            </div>
          )}
          {displayJobName && (
            <div>
              <div style={{ fontSize: "var(--pma-text-xs, 11px)", fontWeight: "600", color: "#64748b", marginBottom: "2px" }}>Job</div>
              <div style={{ fontSize: "var(--pma-text-base, 13px)", fontWeight: "600", color: "#0f172a", wordBreak: "break-word" }}>
                {displayJobName}
              </div>
            </div>
          )}
          <div>
            <div style={{ fontSize: "var(--pma-text-xs, 11px)", fontWeight: "600", color: "#64748b", marginBottom: "2px" }}>Account / category</div>
            <div style={{ fontSize: "var(--pma-text-base, 13px)", color: "#334155", wordBreak: "break-word" }}>{displayAccount || "—"}</div>
          </div>
          <div>
            <div style={{ fontSize: "var(--pma-text-xs, 11px)", fontWeight: "600", color: "#64748b", marginBottom: "2px" }}>
              {isNonBill ? "Transaction date" : "Bill date"}
            </div>
            <div style={{ fontSize: "var(--pma-text-base, 13px)", color: "#0f172a" }}>{displayTxnDate || "—"}</div>
          </div>
          <div>
            <div style={{ fontSize: "var(--pma-text-xs, 11px)", fontWeight: "600", color: "#64748b", marginBottom: "2px" }}>Due date</div>
            <div style={{ fontSize: "var(--pma-text-base, 13px)", color: "#0f172a" }}>{displayDueDate || "—"}</div>
          </div>
          {displayPaidDate && (
            <div>
              <div style={{ fontSize: "var(--pma-text-xs, 11px)", fontWeight: "600", color: "#64748b", marginBottom: "2px" }}>Paid date</div>
              <div style={{ fontSize: "var(--pma-text-base, 13px)", fontWeight: "600", color: "#15803d" }}>{displayPaidDate}</div>
            </div>
          )}
          {detail?.paymentTerms && (
            <div>
              <div style={{ fontSize: "var(--pma-text-xs, 11px)", fontWeight: "600", color: "#64748b", marginBottom: "2px" }}>Payment terms</div>
              <div style={{ fontSize: "var(--pma-text-base, 13px)", color: "#334155" }}>{detail.paymentTerms}</div>
            </div>
          )}
        </div>
      )}

      {/* Accounting tags */}
      {tagPills.length > 0 && (
        <div
          style={{
            display: "flex",
            flexWrap: "wrap",
            gap: "6px",
            padding: "10px 12px",
            background: "#f8fafc",
            border: "1px solid #e2e8f0",
            borderRadius: "8px",
          }}
        >
          {tagPills.map((tp, i) => (
            <span
              key={`${tp.label}-${i}`}
              style={{
                fontSize: "var(--pma-text-xs, 11.5px)",
                padding: "3px 9px",
                borderRadius: "6px",
                background: "#ffffff",
                border: "1px solid #cbd5e1",
                color: "#334155",
              }}
            >
              <span style={{ color: "#64748b", fontWeight: "600" }}>{tp.label}: </span>
              <span style={{ fontWeight: "600", color: "#0f172a" }}>{tp.value}</span>
            </span>
          ))}
        </div>
      )}

      {/* Bill memo / notes */}
      {detail?.memo && (
        <div
          style={{
            padding: "10px 12px",
            background: "#fffbeb",
            border: "1px solid #fde68a",
            borderRadius: "8px",
            fontSize: "var(--pma-text-sm, 12.5px)",
            color: "#78350f",
            lineHeight: "1.45",
          }}
        >
          <div style={{ fontSize: "var(--pma-text-xs, 11px)", fontWeight: "700", color: "#92400e", marginBottom: "2px" }}>
            {isNonBill ? "Transaction memo / note" : "Bill memo / note"}
          </div>
          <div>{detail.memo}</div>
        </div>
      )}

      {/* Totals strip (standalone only — omitted when embedded in a parent modal) */}
      {!embedded && summaryCards.length > 0 && (
        <div
          style={{
            display: "grid",
            gridTemplateColumns: "repeat(auto-fit, minmax(110px, 1fr))",
            gap: "8px",
          }}
        >
          {summaryCards.map((card) => (
            <div
              key={card.label}
              style={{
                padding: "9px 10px",
                background: card.highlight ? "#f0f9ff" : "#f8fafc",
                border: `1px solid ${card.highlight ? "#bae6fd" : "#e2e8f0"}`,
                borderRadius: "7px",
              }}
            >
              <div style={{ fontSize: "var(--pma-text-2xs, 10.5px)", fontWeight: "600", color: "#64748b", marginBottom: "3px" }}>
                {card.label}
              </div>
              <div
                style={{
                  fontSize: "var(--pma-text-md, 14px)",
                  fontWeight: "700",
                  color: card.accent || (card.highlight ? "#0369a1" : "#0f172a"),
                }}
              >
                {card.value}
              </div>
              {card.sub && <div style={{ fontSize: "var(--pma-text-2xs, 10.5px)", color: "#64748b", marginTop: "2px" }}>{card.sub}</div>}
            </div>
          ))}
        </div>
      )}

      {/* Line-by-line breakdown */}
      {showBreakdownCard && (
      <div
        style={{
          background: "#ffffff",
          border: "1px solid #e2e8f0",
          borderRadius: "8px",
          overflow: "hidden",
        }}
      >
        <div
          style={{
            display: "flex",
            justifyContent: "space-between",
            alignItems: "center",
            padding: "8px 12px",
            background: "#f8fafc",
            borderBottom: "1px solid #e2e8f0",
          }}
        >
          <span style={{ fontSize: "var(--pma-text-sm, 12.5px)", fontWeight: "700", color: "#0f172a" }}>
            Line-by-line breakdown
          </span>
          {lineItems.length > 0 && (
            <span style={{ fontSize: "var(--pma-text-xs, 11px)", color: "#64748b" }}>
              {lineItems.length} {lineItems.length === 1 ? "line" : "lines"}
            </span>
          )}
        </div>

        {lineItems.length > 0 ? (
          <>
            <div style={{ overflowX: "auto", WebkitOverflowScrolling: "touch" }}>
              <table style={{ width: "100%", minWidth: "460px", borderCollapse: "collapse", fontSize: "var(--pma-text-xs, 12px)", textAlign: "left" }}>
                <thead>
                  <tr style={{ background: "#f8fafc", borderBottom: "1px solid #e2e8f0", color: "#64748b", fontSize: "var(--pma-text-xs, 11px)" }}>
                    <th style={{ padding: "7px 10px", width: "28px", fontWeight: "600" }}>#</th>
                    <th style={{ padding: "7px 10px", fontWeight: "600" }}>Description</th>
                    <th style={{ padding: "7px 10px", fontWeight: "600" }}>Account / category</th>
                    <th style={{ padding: "7px 10px", textAlign: "right", fontWeight: "600", whiteSpace: "nowrap" }}>
                      Amount (excl. VAT)
                    </th>
                  </tr>
                </thead>
                <tbody>
                  {lineItems.map((li, idx) => {
                    const lineAmtGbp = Number(li.amountGbp ?? li.amount) || 0;
                    const lineAmtNative = Number(li.amount ?? li.amountGbp) || 0;
                    const acctLabel =
                      li.accountCode && li.accountName && !li.accountName.startsWith(li.accountCode)
                        ? `${li.accountCode} · ${li.accountName}`
                        : li.accountName || li.accountCode || "—";
                    const subMeta = [
                      li.itemName ? `Item: ${li.itemName}` : null,
                      li.quantity !== null && li.quantity !== undefined && li.unitPrice !== null && li.unitPrice !== undefined
                        ? `${li.quantity} × ${formatMoney(li.unitPrice, displayCurrency)}`
                        : null,
                      li.customerName ? `Customer: ${li.customerName}` : null,
                      li.className ? `Class: ${li.className}` : null,
                      ...(Array.isArray(li.tracking) ? li.tracking.map((t) => `${t.name}: ${t.option}`) : []),
                    ].filter(Boolean);
                    const emptyDescLabel = detail?.provider === "quickbooks"
                      ? "(No line description entered in QuickBooks)"
                      : detail?.provider === "xero"
                        ? "(No line description entered in Xero)"
                        : detail?.provider === "freeagent"
                          ? "(No line description entered in FreeAgent)"
                          : detail?.provider === "sage"
                            ? "(No line description entered in Sage)"
                            : "(No line description)";

                    return (
                      <tr
                        key={idx}
                        style={{
                          borderBottom: idx === lineItems.length - 1 ? "none" : "1px solid #f1f5f9",
                          background: li.isCurrentLine && lineItems.length > 1 ? "#f8fbff" : "#ffffff",
                        }}
                      >
                        <td style={{ padding: "8px 10px", color: "#94a3b8", verticalAlign: "top" }}>{idx + 1}</td>
                        <td style={{ padding: "8px 10px", color: "#0f172a", verticalAlign: "top", wordBreak: "break-word" }}>
                          <div style={{ fontWeight: "500", color: li.description ? "#0f172a" : "#94a3b8", fontStyle: li.description ? "normal" : "italic" }}>
                            {li.description || emptyDescLabel}
                          </div>
                          {subMeta.length > 0 && (
                            <div style={{ fontSize: "var(--pma-text-2xs, 10.5px)", color: "#64748b", marginTop: "2px" }}>
                              {subMeta.join(" · ")}
                            </div>
                          )}
                          {li.isCurrentLine && lineItems.length > 1 && (
                            <span
                              style={{
                                display: "inline-block",
                                marginTop: "3px",
                                padding: "1px 6px",
                                borderRadius: "10px",
                                fontSize: "var(--pma-text-2xs, 10px)",
                                fontWeight: "600",
                                background: "#dbeafe",
                                color: "#1d4ed8",
                              }}
                            >
                              This item
                            </span>
                          )}
                        </td>
                        <td style={{ padding: "8px 10px", color: "#64748b", verticalAlign: "top", fontSize: "var(--pma-text-xs, 11.5px)" }}>
                          {acctLabel}
                        </td>
                        <td style={{ padding: "8px 10px", textAlign: "right", fontWeight: "600", color: "#0f172a", verticalAlign: "top", whiteSpace: "nowrap" }}>
                          {isForeignCurrency && li.amount !== undefined ? (
                            <div>
                              <div>{formatMoney(lineAmtNative, displayCurrency)}</div>
                              <div style={{ fontSize: "var(--pma-text-2xs, 10.5px)", color: "#64748b", fontWeight: "500" }}>
                                {formatGbp(lineAmtGbp)} GBP
                              </div>
                            </div>
                          ) : (
                            formatGbp(lineAmtGbp)
                          )}
                        </td>
                      </tr>
                    );
                  })}
                </tbody>
                {lineItems.length > 1 && (
                  <tfoot>
                    <tr style={{ background: "#f8fafc", borderTop: "1px solid #e2e8f0" }}>
                      <td colSpan={3} style={{ padding: "8px 10px", fontWeight: "700", color: "#334155", textAlign: "right" }}>
                        Line items total (excl. VAT)
                      </td>
                      <td style={{ padding: "8px 10px", textAlign: "right", fontWeight: "700", color: "#0f172a", whiteSpace: "nowrap" }}>
                        {isForeignCurrency ? (
                          <div>
                            <div>{formatMoney(lineItemsTotalNative, displayCurrency)}</div>
                            <div style={{ fontSize: "var(--pma-text-2xs, 10.5px)", color: "#64748b", fontWeight: "600" }}>
                              {formatGbp(lineItemsTotalGbp)} GBP
                            </div>
                          </div>
                        ) : (
                          formatGbp(lineItemsTotalGbp)
                        )}
                      </td>
                    </tr>
                  </tfoot>
                )}
              </table>
            </div>
            {detail?.lineBreakdownTruncated && (
              <div style={{ padding: "6px 12px", background: "#f8fafc", borderTop: "1px solid #e2e8f0", fontSize: "var(--pma-text-xs, 11px)", color: "#64748b" }}>
                {isNonBill ? "Showing the first 40 line items for this transaction." : "Showing the first 40 line items for this bill."}
              </div>
            )}
          </>
        ) : !loading ? (
          <div style={{ padding: embedded ? "10px 12px" : "18px 14px", fontSize: "var(--pma-text-sm, 12.5px)", color: "#64748b", textAlign: "center", lineHeight: "1.5" }}>
            {foundInAccounting
              ? "Line-by-line breakdown is not available for this expense yet. It will populate after the next accounting sync."
              : hasLookupContext
                ? "No additional accounting breakdown was found for this expense. It may be a manual entry or outside the accounting sync window."
                : "Accounting sync details are not available for this expense."}
          </div>
        ) : null}
      </div>
      )}

      {/* Supplier attachments (Tier 3) */}
      {showAttachmentsCard && (
        <div
          style={{
            background: "#ffffff",
            border: "1px solid #e2e8f0",
            borderRadius: "8px",
            overflow: "hidden",
          }}
        >
          <div
            style={{
              display: "flex",
              justifyContent: "space-between",
              alignItems: "center",
              padding: "10px 12px",
              background: "#f8fafc",
              borderBottom: "1px solid #e2e8f0",
            }}
          >
            <span style={{ fontSize: "var(--pma-text-sm, 12.5px)", fontWeight: "700", color: "#0f172a" }}>
              Supplier attachments
            </span>
            {attachments.length > 0 && (
              <span style={{ fontSize: "var(--pma-text-xs, 11px)", color: "#64748b" }}>
                {attachments.length} {attachments.length === 1 ? "file" : "files"}
              </span>
            )}
          </div>

          <div style={{ padding: "12px" }}>
            {attError && (
              <div
                style={{
                  padding: "8px 10px",
                  marginBottom: "10px",
                  background: "#fef2f2",
                  border: "1px solid #fecaca",
                  borderRadius: "6px",
                  color: "#991b1b",
                  fontSize: "var(--pma-text-sm, 12px)",
                }}
              >
                {attError}
              </div>
            )}

            {attachments.length > 0 ? (
              <div style={{ display: "flex", flexDirection: "column", gap: "8px" }}>
                {attachments.map((att, idx) => {
                  const canPreview = att.downloadable && isPreviewableMime(att.mimeType, att.fileName);
                  const previewBusy = attBusyId === `${att.attachmentId}:preview`;
                  const downloadBusy = attBusyId === `${att.attachmentId}:download`;
                  const sizeLabel = formatBytes(att.sizeBytes);
                  if (att.isNoteOnly) {
                    return (
                      <div
                        key={att.attachmentId || idx}
                        style={{
                          padding: "8px 10px",
                          background: "#f8fafc",
                          border: "1px solid #e2e8f0",
                          borderRadius: "6px",
                          fontSize: "var(--pma-text-sm, 12px)",
                          color: "#334155",
                        }}
                      >
                        <div style={{ fontSize: "var(--pma-text-xs, 11px)", fontWeight: "600", color: "#64748b", marginBottom: "2px" }}>
                          {att.fileName || "Attached note"}
                        </div>
                        <div>{att.note}</div>
                      </div>
                    );
                  }
                  return (
                    <div
                      key={att.attachmentId || idx}
                      style={{
                        display: "flex",
                        justifyContent: "space-between",
                        alignItems: "center",
                        flexWrap: "wrap",
                        gap: "8px",
                        padding: "8px 10px",
                        background: "#f8fafc",
                        border: "1px solid #e2e8f0",
                        borderRadius: "6px",
                      }}
                    >
                      <div style={{ display: "flex", alignItems: "center", gap: "8px", minWidth: 0, flex: "1 1 200px" }}>
                        <svg width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="#475569" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" style={{ flexShrink: 0 }}>
                          <path d="M21.44 11.05l-9.19 9.19a6 6 0 0 1-8.49-8.49l9.19-9.19a4 4 0 0 1 5.66 5.66l-9.2 9.19a2 2 0 0 1-2.83-2.83l8.49-8.48" />
                        </svg>
                        <div style={{ minWidth: 0 }}>
                          <div style={{ fontSize: "var(--pma-text-sm, 12.5px)", fontWeight: "600", color: "#0f172a", overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap" }}>
                            {att.fileName}
                          </div>
                          {(sizeLabel || att.note) && (
                            <div style={{ fontSize: "var(--pma-text-xs, 11px)", color: "#64748b" }}>
                              {[sizeLabel, att.note].filter(Boolean).join(" · ")}
                            </div>
                          )}
                        </div>
                      </div>
                      {att.downloadable && (
                        <div style={{ display: "flex", alignItems: "center", gap: "6px" }}>
                          {canPreview && (
                            <button
                              type="button"
                              disabled={Boolean(attBusyId)}
                              onClick={() => fetchAttachmentBlob(att, "preview")}
                              style={{
                                padding: "4px 10px",
                                borderRadius: "5px",
                                border: "1px solid #93c5fd",
                                background: "#eff6ff",
                                color: "#1d4ed8",
                                fontSize: "var(--pma-text-xs, 11.5px)",
                                fontWeight: "600",
                                cursor: attBusyId ? "wait" : "pointer",
                              }}
                            >
                              {previewBusy ? "Loading..." : "Preview"}
                            </button>
                          )}
                          <button
                            type="button"
                            disabled={Boolean(attBusyId)}
                            onClick={() => fetchAttachmentBlob(att, "download")}
                            style={{
                              padding: "4px 10px",
                              borderRadius: "5px",
                              border: "1px solid #cbd5e1",
                              background: "#ffffff",
                              color: "#334155",
                              fontSize: "var(--pma-text-xs, 11.5px)",
                              fontWeight: "600",
                              cursor: attBusyId ? "wait" : "pointer",
                            }}
                          >
                            {downloadBusy ? "Downloading..." : "Download"}
                          </button>
                        </div>
                      )}
                    </div>
                  );
                })}

                {previewState && (
                  <div
                    style={{
                      marginTop: "6px",
                      border: "1px solid #cbd5e1",
                      borderRadius: "8px",
                      overflow: "hidden",
                      background: "#ffffff",
                    }}
                  >
                    <div
                      style={{
                        display: "flex",
                        justifyContent: "space-between",
                        alignItems: "center",
                        flexWrap: "wrap",
                        padding: "7px 10px",
                        background: "#f1f5f9",
                        borderBottom: "1px solid #e2e8f0",
                        gap: "8px",
                      }}
                    >
                      <div style={{ display: "flex", alignItems: "center", gap: "8px", minWidth: 0, flex: "1 1 180px" }}>
                        <span style={{ fontSize: "var(--pma-text-sm, 12px)", fontWeight: "600", color: "#0f172a", overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap" }}>
                          Preview: {previewState.fileName}
                        </span>
                        {previewState.isPdf && Number(pdfPageCount) > 0 && (
                          <span style={{ fontSize: "var(--pma-text-xs, 11px)", color: "#64748b", flexShrink: 0 }}>
                            ({pdfPageCount} {pdfPageCount === 1 ? "page" : "pages"})
                          </span>
                        )}
                      </div>
                      <div style={{ display: "flex", alignItems: "center", gap: "6px", flexShrink: 0 }}>
                        {previewState.isPdf ? (
                          <>
                            <button
                              type="button"
                              onClick={() => setPreviewZoom((z) => Math.max(0.75, Math.round((z - 0.25) * 100) / 100))}
                              disabled={previewZoom <= 0.75}
                              aria-label="Zoom out"
                              style={{
                                padding: "2px 7px",
                                borderRadius: "4px",
                                border: "1px solid #cbd5e1",
                                background: "#ffffff",
                                color: "#334155",
                                fontSize: "var(--pma-text-xs, 11px)",
                                fontWeight: "600",
                                cursor: previewZoom <= 0.75 ? "not-allowed" : "pointer",
                                opacity: previewZoom <= 0.75 ? 0.5 : 1,
                              }}
                            >
                              −
                            </button>
                            <span style={{ fontSize: "var(--pma-text-xs, 11px)", color: "#475569", minWidth: "38px", textAlign: "center", fontWeight: "600" }}>
                              {Math.round(previewZoom * 100)}%
                            </span>
                            <button
                              type="button"
                              onClick={() => setPreviewZoom((z) => Math.min(2.0, Math.round((z + 0.25) * 100) / 100))}
                              disabled={previewZoom >= 2.0}
                              aria-label="Zoom in"
                              style={{
                                padding: "2px 7px",
                                borderRadius: "4px",
                                border: "1px solid #cbd5e1",
                                background: "#ffffff",
                                color: "#334155",
                                fontSize: "var(--pma-text-xs, 11px)",
                                fontWeight: "600",
                                cursor: previewZoom >= 2.0 ? "not-allowed" : "pointer",
                                opacity: previewZoom >= 2.0 ? 0.5 : 1,
                              }}
                            >
                              +
                            </button>
                            <button
                              type="button"
                              onClick={() => triggerDownloadUrl(previewState.url, previewState.fileName)}
                              style={{
                                padding: "2px 8px",
                                borderRadius: "4px",
                                border: "1px solid #cbd5e1",
                                background: "#ffffff",
                                color: "#1d4ed8",
                                fontSize: "var(--pma-text-xs, 11px)",
                                fontWeight: "600",
                                cursor: "pointer",
                              }}
                            >
                              Download
                            </button>
                          </>
                        ) : (
                          <a
                            href={previewState.url}
                            target="_blank"
                            rel="noopener noreferrer"
                            style={{ fontSize: "var(--pma-text-xs, 11.5px)", fontWeight: "600", color: "#1d4ed8", textDecoration: "none" }}
                          >
                            Open in new tab
                          </a>
                        )}
                        <button
                          type="button"
                          onClick={() => {
                            setPreviewState(null);
                            setPdfPageCount(null);
                            setPreviewZoom(1);
                          }}
                          style={{
                            padding: "2px 8px",
                            borderRadius: "4px",
                            border: "1px solid #cbd5e1",
                            background: "#ffffff",
                            color: "#475569",
                            fontSize: "var(--pma-text-xs, 11px)",
                            fontWeight: "600",
                            cursor: "pointer",
                          }}
                        >
                          Close preview
                        </button>
                      </div>
                    </div>
                    {previewState.isPdf ? (
                      <PdfCanvasPreview
                        bytes={previewState.bytes}
                        fileName={previewState.fileName}
                        zoom={previewZoom}
                        onPageCount={setPdfPageCount}
                        onDownload={() => triggerDownloadUrl(previewState.url, previewState.fileName)}
                      />
                    ) : (
                      <div style={{ padding: "12px", textAlign: "center", background: "#f8fafc", maxHeight: "420px", overflow: "auto" }}>
                        {/* eslint-disable-next-line @next/next/no-img-element */}
                        <img
                          src={previewState.url}
                          alt={previewState.fileName}
                          style={{ maxWidth: "100%", maxHeight: "390px", borderRadius: "4px" }}
                        />
                      </div>
                    )}
                  </div>
                )}
              </div>
            ) : attachmentsState === "scope_missing" ? (
              <div
                style={{
                  padding: "10px 12px",
                  background: "#f0f9ff",
                  border: "1px solid #bae6fd",
                  borderRadius: "6px",
                  color: "#0369a1",
                  fontSize: "var(--pma-text-sm, 12px)",
                  lineHeight: "1.45",
                }}
              >
                {detail?.hasAttachments === true
                  ? isAdmin
                    ? detail?.isSharedXeroGrant
                      ? "A supplier attachment is present in Xero, but the central advisor Xero connection needs to be re-authorised once under Integrations to view attachments."
                      : "A supplier attachment is present in Xero, but this Xero connection was authorised before bill attachment access was enabled. Reconnecting Xero in Integrations will unlock it."
                    : "A supplier attachment is present in Xero, but attachment access has not yet been enabled for this connection."
                  : isAdmin
                    ? detail?.isSharedXeroGrant
                      ? "Attachment lookup is not yet enabled on the central advisor Xero connection. Re-authorise it once under Integrations to check for attached supplier bills."
                      : "Attachment lookup is not enabled on this Xero connection."
                    : "Attachment access is not yet enabled for this connection."}
              </div>
            ) : attachmentsState === "none" || detail?.hasAttachments === false ? (
              <div style={{ fontSize: "var(--pma-text-sm, 12.5px)", color: "#64748b", textAlign: "center", padding: "6px 0" }}>
                {isNonBill ? "No files attached to this transaction." : "No files attached to this bill."}
              </div>
            ) : (
              <div style={{ fontSize: "var(--pma-text-sm, 12.5px)", color: "#64748b", textAlign: "center", padding: "6px 0" }}>
                Attachment preview is unavailable for this entry.
              </div>
            )}
          </div>
        </div>
      )}
    </div>
  );
}

export default function ExpenseDetailsModal({
  isOpen,
  target,
  expensesClient = undefined,
  surface = "pma",
  isAdmin,
  zIndex = 10100,
  onClose,
}) {
  const overlayZIndex = Math.max(10100, Number(zIndex) || 10100);
  const mobileViewport = useMobileVisualViewport(Boolean(isOpen));
  const bodyRef = useRef(null);
  const close = useCallback(() => {
    if (typeof onClose === "function") onClose();
  }, [onClose]);

  useModalEscape(Boolean(isOpen && target), close);

  if (!isOpen || !target) return null;

  const expId = String(target.expenseId || target.transactionId || target.appId || "").replace(/^#/, "").trim();
  const ref = String(target.reference || target.fallbackSummary?.reference || "").trim();
  const desc = String(target.description || target.fallbackSummary?.description || "").trim();
  const effectiveSurface = target.surface || surface || "pma";

  const modalContent = (
    <div
      role="dialog"
      aria-modal="true"
      aria-label={`Expense details${expId ? ` · #${expId}` : ""}`}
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
      onClick={(e) => {
        if (e.target === e.currentTarget) close();
      }}
    >
      <div
        style={{
          background: "#fff",
          borderRadius: "12px",
          width: mobileViewport ? "100%" : "min(94vw, 720px)",
          maxWidth: mobileViewport ? "100%" : "720px",
          maxHeight: mobileViewport ? "100%" : "min(90dvh, 100%)",
          display: "flex",
          flexDirection: "column",
          overflow: "hidden",
          boxShadow: "0 20px 60px rgba(0,0,0,0.3)",
        }}
      >
        <div style={{ display: "flex", justifyContent: "space-between", alignItems: "flex-start", padding: mobileViewport ? "14px 16px 12px" : "20px 24px 14px", borderBottom: "1px solid #f1f5f9", flexShrink: 0 }}>
          <div>
            <h3 style={{ margin: 0, fontSize: "var(--pma-text-lg, 16px)", fontWeight: "700", color: "#1e293b" }}>
              Expense details{expId ? ` · #${expId}` : ""}
            </h3>
            {target.fallbackSummary?.client && (
              <div style={{ fontSize: "var(--pma-text-sm, 12px)", color: "#64748b", marginTop: "2px" }}>
                Client: <strong>{target.fallbackSummary.client}</strong>
              </div>
            )}
          </div>
          <button
            type="button"
            onClick={close}
            aria-label="Close"
            style={{ background: "none", border: "none", fontSize: "22px", cursor: "pointer", color: "#94a3b8" }}
          >
            ×
          </button>
        </div>

        <div ref={bodyRef} style={{ flex: 1, minHeight: 0, overflowY: "auto", padding: mobileViewport ? "14px 16px" : "16px 24px", overscrollBehavior: "contain" }}>
        <ExpenseDetailsContent
          expenseId={expId}
          reference={ref}
          description={desc}
          clientId={target.clientId || expensesClient?.clientId}
          clientName={target.clientName || expensesClient?.clientName || expensesClient?.name}
          fallbackSummary={target.fallbackSummary}
          surface={effectiveSurface}
          isAdmin={isAdmin}
        />
        </div>

        <div style={{ display: "flex", justifyContent: "flex-end", padding: mobileViewport ? "12px 16px" : "14px 24px 20px", borderTop: "1px solid #f1f5f9", background: "#fff", flexShrink: 0 }}>
          <button
            type="button"
            onClick={close}
            style={{
              padding: "8px 18px",
              background: "#f1f5f9",
              border: "1px solid #cbd5e1",
              borderRadius: "6px",
              cursor: "pointer",
              fontSize: "var(--pma-text-base, 13px)",
              fontWeight: "600",
              color: "#334155",
            }}
          >
            Close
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

