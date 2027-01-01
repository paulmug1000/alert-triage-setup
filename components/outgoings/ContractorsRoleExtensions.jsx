import React, { useState, useEffect } from "react";
import { createPortal } from "react-dom";
import Spinner from "../Spinner";
import { useModalEscape, MODAL_ESCAPE_PRIORITY } from "../../hooks/useModalEscape";
import { useMobileVisualViewport, getSafeAreaOverlayPadding } from "../../hooks/useMobileVisualViewport";
import { isPlaceholderExpense, sanitizeSpreadsheetTerms, toSheetDateFormat } from "../../utils/helpers";
import { toast } from "../../utils/toastManager";

const ROUND2 = (n) => Math.round((Number(n) || 0) * 100) / 100;

function parseContractorMoney(val, thousandsSeparator = ",") {
  if (typeof val === "number") return Number.isFinite(val) ? val : 0;
  let s = String(val ?? "").replace(/[£$€\s]/g, "").trim();
  if (!s) return 0;
  if (thousandsSeparator === ".") {
    s = s.replace(/\./g, "").replace(",", ".");
  } else {
    s = s.replace(/,/g, "");
  }
  const n = parseFloat(s);
  return Number.isFinite(n) ? n : 0;
}

function isCommissionBlockLocal(b) {
  return String(b?.appId || "").trim().toUpperCase().startsWith("PLACE-COMM-");
}

function isPlaceholderBlockLocal(b) {
  if (!b || isCommissionBlockLocal(b)) return false;
  return isPlaceholderExpense(b?.appId, b?.description, b?.status);
}

function buildSyntheticPlaceholderBlock(contractor, periodYm, monthLabel, amount) {
  const cleanName = String(contractor?.name || "Contr").trim().replace(/[^a-zA-Z0-9]/g, "");
  const shortCode = cleanName.slice(0, 5) || "Vend";
  const mMatch = String(monthLabel || "").match(/([a-zA-Z]{3})[\s\-]*(\d{2,4})/);
  const ymClean = String(periodYm || "").replace(/[^0-9]/g, "");
  const dateTag = mMatch ? `${mMatch[1]}-${mMatch[2].slice(-2)}` : ymClean || "Est";
  return {
    appId: `PLACE-EXP-${dateTag}-${shortCode}-EST`,
    amount: ROUND2(amount),
    status: "Placeholder",
    recDate: "",
    payDate: "",
    description: `Placeholder entry - ${contractor?.name || "Contractor"}`,
    vat: String(contractor?.vat || contractor?.vatFlag || "Yes").trim() || "Yes",
    _syntheticForecast: true,
  };
}

/**
 * Resolves effective blocks & placeholder forecast state for a contractor month.
 * If the month has a numeric forecast (amountsByYm / cellAmount) with no blocks or
 * a positive gap above existing blocks, synthesizes a placeholder block so the
 * 3-way Replace / Use up / Add alongside prompt always triggers instead of silently
 * overwriting the forecast.
 */
export function resolveEffectiveContractorMonthState(
  contractor,
  periodYm,
  monthLabel = "",
  thousandsSeparator = ",",
  explicitExistingBlocks = null,
  explicitCellAmount = null
) {
  const rawBlocks = Array.isArray(explicitExistingBlocks)
    ? explicitExistingBlocks
    : Array.isArray(contractor?.blocksByYm?.[periodYm])
      ? contractor.blocksByYm[periodYm]
      : [];
  const baseBlocks = rawBlocks.filter(Boolean);

  let cellAmount = 0;
  if (explicitCellAmount !== null && explicitCellAmount !== undefined) {
    cellAmount = ROUND2(parseContractorMoney(explicitCellAmount, thousandsSeparator));
  } else if (
    contractor?.amountsByYm &&
    periodYm &&
    Object.prototype.hasOwnProperty.call(contractor.amountsByYm, periodYm)
  ) {
    cellAmount = ROUND2(parseContractorMoney(contractor.amountsByYm[periodYm], thousandsSeparator));
  }

  const nonPlaceholderBlocks = baseBlocks.filter((b) => !isPlaceholderBlockLocal(b));
  const realPlaceholderBlocks = baseBlocks.filter((b) => isPlaceholderBlockLocal(b));
  const blocksSum = ROUND2(
    baseBlocks.reduce((s, b) => s + parseContractorMoney(b?.amount, thousandsSeparator), 0)
  );
  const realBillsTotal = ROUND2(
    nonPlaceholderBlocks.reduce((s, b) => s + parseContractorMoney(b?.amount, thousandsSeparator), 0)
  );
  const existingPhTotal = ROUND2(
    realPlaceholderBlocks.reduce((s, b) => s + parseContractorMoney(b?.amount, thousandsSeparator), 0)
  );

  const syntheticPlaceholders = [];
  if (realPlaceholderBlocks.length === 0 && nonPlaceholderBlocks.length === 0 && cellAmount > 0.004) {
    syntheticPlaceholders.push(
      buildSyntheticPlaceholderBlock(contractor, periodYm, monthLabel, cellAmount)
    );
  } else if (cellAmount > blocksSum + 0.01) {
    const gap = ROUND2(cellAmount - blocksSum);
    if (gap > 0.01) {
      syntheticPlaceholders.push(
        buildSyntheticPlaceholderBlock(contractor, periodYm, monthLabel, gap)
      );
    }
  }

  const placeholderBlocks = [...realPlaceholderBlocks, ...syntheticPlaceholders];
  const effectiveBlocks = [...baseBlocks, ...syntheticPlaceholders];
  const placeholderTotal = ROUND2(
    existingPhTotal +
      syntheticPlaceholders.reduce((s, b) => s + parseContractorMoney(b?.amount, thousandsSeparator), 0)
  );
  const currentMonthTotal = ROUND2(realBillsTotal + placeholderTotal);
  const hasPlaceholder = placeholderBlocks.length > 0 || placeholderTotal > 0.004;

  return {
    effectiveBlocks,
    placeholderBlocks,
    nonPlaceholderBlocks,
    placeholderTotal,
    realBillsTotal,
    currentMonthTotal,
    hasPlaceholder,
    cellAmount,
  };
}

/**
 * Ensures any contractor array (including PortalOutgoingsView itemsList fallback while
 * directCostsData is still loading) exposes consistent amountsByYm and blocksByYm maps.
 */
export function normalizeMonthlyContractorsList(
  contractors = [],
  outgoingsData = null,
  thousandsSeparator = ","
) {
  const monthYmsMap = outgoingsData?.monthYms || {};
  const sortedYears = Object.keys(monthYmsMap)
    .map((k) => Number(k))
    .filter((n) => Number.isInteger(n) && n >= 1)
    .sort((a, b) => a - b);

  return (Array.isArray(contractors) ? contractors : [])
    .filter((c) => c && !c.isCategoryHeader && c.rowType !== "header" && String(c.name || "").trim())
    .map((c) => {
      const hasAmountsByYm = c.amountsByYm && typeof c.amountsByYm === "object" && Object.keys(c.amountsByYm).length > 0;
      const hasBlocksByYm = c.blocksByYm && typeof c.blocksByYm === "object" && Object.keys(c.blocksByYm).length > 0;
      if (hasAmountsByYm && hasBlocksByYm) return c;

      const amountsByYm = hasAmountsByYm ? { ...c.amountsByYm } : Object.create(null);
      const blocksByYm = hasBlocksByYm ? { ...c.blocksByYm } : Object.create(null);

      for (const yr of sortedYears) {
        const yms = Array.isArray(monthYmsMap[yr]) ? monthYmsMap[yr] : [];
        const rawVals = c.rawAllocations?.[yr] || c.allocations?.[yr] || [];
        const yrBlocks = c.monthlyBlocks?.[yr] || [];
        yms.forEach((ym, idx) => {
          if (!/^\d{4}-\d{2}$/.test(String(ym || ""))) return;
          if (!hasAmountsByYm && rawVals[idx] !== undefined && rawVals[idx] !== null && rawVals[idx] !== "") {
            amountsByYm[ym] = ROUND2(parseContractorMoney(rawVals[idx], thousandsSeparator));
          }
          if (!hasBlocksByYm && Array.isArray(yrBlocks[idx]) && yrBlocks[idx].length > 0) {
            blocksByYm[ym] = yrBlocks[idx].map((b) => ({
              appId: String(b?.appId || "").trim(),
              amount: String(b?.netAmount ?? b?.amount ?? 0),
              status: String(b?.status || "").trim(),
              recDate: String(b?.recDate || "").trim(),
              payDate: String(b?.payDate || b?.paidDate || "").trim(),
              paidDate: String(b?.paidDate || b?.payDate || "").trim(),
              description: String(b?.rawDesc || b?.description || "").trim(),
            }));
          }
        });
      }

      return {
        ...c,
        amountsByYm,
        blocksByYm,
      };
    });
}

export function doesContractorMatchSelectedBills(contractor, selectedBills = []) {
  if (!contractor?.name || !Array.isArray(selectedBills) || selectedBills.length === 0) return false;
  const contrLower = String(contractor.name || "").trim().toLowerCase();
  if (!contrLower) return false;
  const contrWords = contrLower.replace(/[()]/g, " ").split(/\s+/).filter((w) => w.length > 3);
  return selectedBills.some((b) => {
    const hay = `${b.supplier || ""} ${b.displayDescription || ""} ${b.accountName || ""}`.toLowerCase();
    return hay.includes(contrLower) || contrWords.some((w) => hay.includes(w));
  });
}

export function checkVendorMismatchForPlacement(contractorName = "", bills = []) {
  const contrWords = String(contractorName || "")
    .toLowerCase()
    .replace(/[()]/g, " ")
    .split(/\s+/)
    .filter((w) => w.length > 3);
  if (contrWords.length === 0) return [];
  return (Array.isArray(bills) ? bills : []).filter((b) => {
    const hay = `${b.supplier || ""} ${b.displayDescription || ""} ${b.accountName || ""}`.toLowerCase();
    return !contrWords.some((w) => hay.includes(w));
  });
}

function buildBillBlockDescription(bill) {
  const sup = String(bill?.supplier || "").trim();
  const desc = String(bill?.rawDescription || bill?.displayDescription || "").trim();
  if (sup && desc && desc.toLowerCase().startsWith(sup.toLowerCase())) return desc;
  if (sup && desc) return `${sup} - ${desc}`;
  return desc || sup || bill?.accountName || "Contractor bill";
}

export async function executeMonthlyContractorBillPlacement({
  clientId,
  clientName,
  contractor,
  periodYm,
  existingBlocks = [],
  bills = [],
  mode = "add",
  thousandsSeparator = ",",
  appGlobals = null,
  triageCtx = null,
  isSysAdmin = false,
  showLoadingToast = true,
  rememberMapping = false,
}) {
  if ((!clientId && !clientName) || !contractor?.outgoingItemUuid || !periodYm || !Array.isArray(bills) || bills.length === 0) {
    const errMsg = "Missing contractor placement details. Please close and re-open the assignment modal.";
    toast.error(errMsg, { id: "contractor-bill-place" });
    return { success: false, error: errMsg };
  }

  const placedTotal = ROUND2(bills.reduce((s, b) => s + parseContractorMoney(b.netAmount ?? b.amount, thousandsSeparator), 0));
  const newBlocks = bills.map((bill) => ({
    appId: bill.rawAppId || bill.appId,
    amount: ROUND2(parseContractorMoney(bill.netAmount ?? bill.amount ?? 0, thousandsSeparator)),
    status: String(bill.status || "").trim().toLowerCase() === "paid" ? "Paid" : "Received",
    recDate: bill.recDate ? toSheetDateFormat(bill.recDate) || bill.recDate : "",
    payDate: bill.paidDate ? toSheetDateFormat(bill.paidDate) || bill.paidDate : "",
    description: buildBillBlockDescription(bill),
    vat: Math.abs(Number(bill.vatAmount) || 0) > 0.005 ? "Yes" : "No",
  }));

  const isCommBlock = (b) => String(b?.appId || "").trim().toUpperCase().startsWith("PLACE-COMM-");
  const isPlaceholder = (b) =>
    !isCommBlock(b) && isPlaceholderExpense(b?.appId, b?.description, b?.status);

  const nonPlaceholderBlocks = (existingBlocks || []).filter((b) => !isPlaceholder(b));
  const placeholderBlocks = (existingBlocks || []).filter((b) => isPlaceholder(b));

  let finalBlocks = [];
  if (mode === "replace") {
    finalBlocks = [...nonPlaceholderBlocks, ...newBlocks];
  } else if (mode === "use_up") {
    let remainingToDeduct = placedTotal;
    const adjustedPlaceholders = [];
    for (const pb of placeholderBlocks) {
      const pbAmt = ROUND2(parseContractorMoney(pb?.amount, thousandsSeparator));
      if (remainingToDeduct > 0.004) {
        if (pbAmt > remainingToDeduct + 0.004) {
          adjustedPlaceholders.push({ ...pb, amount: ROUND2(pbAmt - remainingToDeduct) });
          remainingToDeduct = 0;
        } else {
          remainingToDeduct = ROUND2(remainingToDeduct - pbAmt);
        }
      } else {
        adjustedPlaceholders.push(pb);
      }
    }
    finalBlocks = [...nonPlaceholderBlocks, ...adjustedPlaceholders, ...newBlocks];
  } else {
    finalBlocks = [...(existingBlocks || []), ...newBlocks];
  }

  const controller = new AbortController();
  const timeoutId = setTimeout(() => controller.abort(), 45000);
  try {
    if (showLoadingToast) {
      toast.loading(
        `Saving ${bills.length === 1 ? "bill" : `${bills.length} bills`} on ${contractor.name}...`,
        { id: "contractor-bill-place" }
      );
    }
    const res = await fetch("/api/portal/update-outgoing-note", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      signal: controller.signal,
      body: JSON.stringify({
        clientId,
        clientName,
        contractorName: contractor.name,
        outgoingItemUuid: contractor.outgoingItemUuid,
        periodYm,
        blocks: finalBlocks,
        ...(rememberMapping ? { rememberMapping: true } : {}),
      }),
    });
    const json = await res.json().catch(() => ({}));
    if (!res.ok || !json.success) {
      throw new Error(json?.error || "Failed to place bill onto contractor month.");
    }

    const placedIds = new Set(bills.map((b) => String(b.rawAppId || b.appId || "").trim().toLowerCase()).filter(Boolean));
    if (appGlobals) {
      bills.forEach((b) => {
        if (b.appId) appGlobals.addAssignedAppId?.(b.appId, clientName);
      });
      if (clientId || clientName) {
        appGlobals.invalidateCachedClientData?.(clientId || clientName);
      }
    }
    if (triageCtx) {
      if (typeof triageCtx.setClientAlerts === "function") {
        triageCtx.setClientAlerts((prev) =>
          Array.isArray(prev)
            ? prev.filter((a) => {
                const aId = String(a?.appId || "").trim().toLowerCase();
                return !(aId && placedIds.has(aId));
              })
            : prev
        );
      }
      const targetLower = String(clientName || "").trim().toLowerCase();
      if (typeof triageCtx.setClientsWithFlags === "function" && targetLower) {
        triageCtx.setClientsWithFlags((prev) =>
          Array.isArray(prev)
            ? prev.map((c) => {
                if (String(c?.clientName || "").trim().toLowerCase() !== targetLower) return c;
                const counts = { ...(c.alertCounts || {}) };
                const flags = { ...(c.flags || {}) };
                const nextCount = Math.max(0, (counts.expenseDashboardDiscr || 0) - bills.length);
                counts.expenseDashboardDiscr = nextCount;
                if (nextCount === 0) flags.expenseDashboardDiscr = false;
                return { ...c, alertCounts: counts, flags };
              })
            : prev
        );
      }
      if (triageCtx.outgoingsPullPendingRef) {
        triageCtx.outgoingsPullPendingRef.current = { clientId, clientName };
      }
    }

    toast.success(`Placed ${bills.length} ${bills.length === 1 ? "bill" : "bills"} on ${contractor.name}`, {
      id: "contractor-bill-place",
      duration: 2800,
    });
    return { success: true, data: json };
  } catch (err) {
    const rawMsg = err?.name === "AbortError" ? "Placement timed out. Please try again." : err?.message || "Failed to place bill.";
    const cleanMsg = isSysAdmin ? rawMsg : sanitizeSpreadsheetTerms(rawMsg);
    toast.error(cleanMsg, { id: "contractor-bill-place" });
    return { success: false, error: cleanMsg };
  } finally {
    clearTimeout(timeoutId);
  }
}

export function VendorMismatchConfirmModal({ prompt, saving = false, onCancel, onConfirm }) {
  const mobileViewport = useMobileVisualViewport(Boolean(prompt));
  useModalEscape(Boolean(prompt), () => {
    if (!saving) onCancel?.();
  }, { priority: MODAL_ESCAPE_PRIORITY.CONFIRM });

  if (!prompt) return null;

  const modalContent = (
    <div
      role="dialog"
      aria-modal="true"
      aria-label="Vendor mismatch"
      style={{
        position: "fixed",
        top: mobileViewport ? `${mobileViewport.offsetTop}px` : 0,
        left: 0,
        right: 0,
        bottom: mobileViewport ? "auto" : 0,
        height: mobileViewport ? `${mobileViewport.height}px` : undefined,
        background: "rgba(15, 23, 42, 0.55)",
        zIndex: 10070,
        display: "flex",
        alignItems: mobileViewport ? "flex-end" : "center",
        justifyContent: "center",
        padding: getSafeAreaOverlayPadding(mobileViewport, 8, 16),
        fontFamily: "var(--font-pulse-sans)",
        boxSizing: "border-box",
      }}
      onClick={() => !saving && onCancel?.()}
    >
      <div
        style={{
          background: "#ffffff",
          borderRadius: mobileViewport ? "14px" : "10px",
          padding: mobileViewport ? "16px" : "20px 22px",
          width: mobileViewport ? "100%" : "min(94vw, 440px)",
          maxHeight: mobileViewport ? "100%" : "min(88vh, 100%)",
          overflowY: "auto",
          boxShadow: "0 20px 45px rgba(0,0,0,0.24)",
          border: "1px solid #cbd5e1",
          boxSizing: "border-box",
        }}
        onClick={(e) => e.stopPropagation()}
      >
        <h3 style={{ margin: "0 0 8px", fontSize: "var(--pma-text-lg, 16px)", fontWeight: 700, color: "#92400e" }}>
          Supplier name mismatch
        </h3>
        <p style={{ margin: "0 0 12px", fontSize: "var(--pma-text-base, 13px)", color: "#475569", lineHeight: 1.45 }}>
          You are placing {prompt.bills.length === 1 ? "a bill" : `${prompt.bills.length} bills`} onto{" "}
          <strong>{prompt.contractor?.name}</strong> ({prompt.monthLabel}), which may be a different supplier:
        </p>
        <ul style={{ margin: "0 0 16px", paddingLeft: "18px", fontSize: "var(--pma-text-sm, 12px)", color: "#334155" }}>
          {prompt.mismatchedBills.slice(0, 4).map((b) => (
            <li key={b.id}>{b.supplier || b.displayDescription}</li>
          ))}
        </ul>
        <div style={{ display: "flex", justifyContent: "flex-end", gap: "8px" }}>
          <button
            type="button"
            disabled={saving}
            onClick={() => onCancel?.()}
            style={{ padding: "7px 14px", borderRadius: "6px", border: "1px solid #cbd5e1", background: "#ffffff", color: "#475569", fontSize: "var(--pma-text-sm, 12.5px)", fontWeight: 600, cursor: "pointer" }}
          >
            Cancel
          </button>
          <button
            type="button"
            disabled={saving}
            onClick={() => onConfirm?.()}
            style={{
              padding: "7px 16px",
              borderRadius: "6px",
              border: "none",
              background: "#b45309",
              color: "#ffffff",
              fontSize: "var(--pma-text-sm, 12.5px)",
              fontWeight: 700,
              cursor: saving ? "wait" : "pointer",
              display: "inline-flex",
              alignItems: "center",
              gap: "6px",
              opacity: saving ? 0.85 : 1,
            }}
          >
            {saving ? (
              <>
                <Spinner size={12} color="#ffffff" />
                <span>Saving...</span>
              </>
            ) : (
              "Place anyway"
            )}
          </button>
        </div>
      </div>
    </div>
  );

  if (typeof document !== "undefined" && document.body) {
    return createPortal(modalContent, document.body);
  }
  return modalContent;
}

export function ContractorPlaceholderReplaceModal({
  prompt,
  currencySymbol = "£",
  thousandsSeparator = ",",
  saving = false,
  error = "",
  onSelectMode,
  onCancel,
}) {
  const mobileViewport = useMobileVisualViewport(Boolean(prompt));
  const [selectedMode, setSelectedMode] = useState("");
  const [submitError, setSubmitError] = useState("");
  const promptKey = prompt
    ? `${prompt.contractor?.outgoingItemUuid || prompt.contractor?.name || ""}::${prompt.periodYm || ""}`
    : "";
  useEffect(() => {
    setSelectedMode("");
    setSubmitError("");
  }, [promptKey]);
  useModalEscape(Boolean(prompt), () => {
    if (!saving) onCancel?.();
  }, { priority: MODAL_ESCAPE_PRIORITY.CONFIRM });

  if (!prompt) return null;

  const placedTotal = ROUND2(
    (prompt.bills || []).reduce((s, b) => s + parseContractorMoney(b.netAmount ?? b.amount, thousandsSeparator), 0)
  );
  const placeholderTotal = ROUND2(prompt.placeholderTotal || 0);
  const existingBlocks = Array.isArray(prompt.existingBlocks) ? prompt.existingBlocks : [];
  const realExistingTotal = ROUND2(
    existingBlocks
      .filter((b) => b && !isPlaceholderBlockLocal(b))
      .reduce((s, b) => s + parseContractorMoney(b?.amount, thousandsSeparator), 0)
  );
  const isPartialUseUp = placedTotal > 0 && placedTotal < placeholderTotal - 0.004;
  const remainder = ROUND2(Math.max(0, placeholderTotal - placedTotal));
  const overage = ROUND2(Math.max(0, placedTotal - placeholderTotal));
  const totalAfterReplace = ROUND2(realExistingTotal + placedTotal);
  const totalAfterUseUp = isPartialUseUp
    ? ROUND2(realExistingTotal + placeholderTotal)
    : ROUND2(realExistingTotal + placedTotal);
  const totalAfterAdd = ROUND2(realExistingTotal + placeholderTotal + placedTotal);
  const locale = thousandsSeparator === "." ? "de-DE" : "en-GB";
  const fmt = (n) => {
    const abs = Math.abs(n);
    const hasPence = Math.abs(abs - Math.round(abs)) > 0.004;
    const str = abs.toLocaleString(locale, {
      minimumFractionDigits: hasPence ? 2 : 0,
      maximumFractionDigits: hasPence ? 2 : 0,
    });
    return n < -0.004 ? `-${currencySymbol}${str}` : `${currencySymbol}${str}`;
  };

  const displayError = String(error || submitError || "").trim();

  const handleConfirm = async () => {
    if (!selectedMode || saving) return;
    setSubmitError("");
    try {
      const res = await onSelectMode?.(selectedMode);
      if (res && res.success === false && res.error) {
        setSubmitError(res.error);
      }
    } catch (err) {
      setSubmitError(err?.message || "Failed to place bill.");
    }
  };

  const options = [];
  if (placeholderTotal > 0.004 && placedTotal > 0) {
    options.push({
      mode: "use_up",
      title: "Use up placeholder",
      titleColor: "#15803d",
      bg: "#f0fdf4",
      description: isPartialUseUp
        ? `Deduct ${fmt(placedTotal)} from the ${fmt(placeholderTotal)} placeholder (${fmt(remainder)} remaining) — month total stays ${fmt(totalAfterUseUp)}`
        : `Consume the full ${fmt(placeholderTotal)} placeholder (${fmt(0)} remaining)${overage > 0.004 ? ` — extra ${fmt(overage)} brings month total to ${fmt(totalAfterUseUp)}` : ` — month total stays ${fmt(totalAfterUseUp)}`}`,
    });
  }
  options.push({
    mode: "replace",
    title: "Replace placeholder",
    titleColor: "#0047AB",
    bg: "#eff6ff",
    description: `Remove the ${fmt(placeholderTotal)} forecast placeholder and record the bill(s) — month total becomes ${fmt(totalAfterReplace)}`,
  });
  options.push({
    mode: "add",
    title: "Add alongside",
    titleColor: "#334155",
    bg: "#f8fafc",
    description: `Keep the ${fmt(placeholderTotal)} forecast placeholder on top of the bill(s) — month total becomes ${fmt(totalAfterAdd)}`,
  });

  const modalContent = (
    <div
      role="dialog"
      aria-modal="true"
      aria-label="Placeholder choice"
      style={{
        position: "fixed",
        top: mobileViewport ? `${mobileViewport.offsetTop}px` : 0,
        left: 0,
        right: 0,
        bottom: mobileViewport ? "auto" : 0,
        height: mobileViewport ? `${mobileViewport.height}px` : undefined,
        background: "rgba(15, 23, 42, 0.58)",
        zIndex: 10075,
        display: "flex",
        alignItems: mobileViewport ? "flex-end" : "center",
        justifyContent: "center",
        padding: getSafeAreaOverlayPadding(mobileViewport, 8, 16),
        fontFamily: "var(--font-pulse-sans)",
        boxSizing: "border-box",
      }}
      onClick={() => !saving && onCancel?.()}
    >
      <div
        style={{
          background: "#ffffff",
          borderRadius: mobileViewport ? "14px" : "10px",
          padding: mobileViewport ? "16px" : "20px 22px",
          width: mobileViewport ? "100%" : "min(94vw, 490px)",
          maxHeight: mobileViewport ? "100%" : "min(88vh, 100%)",
          overflowY: "auto",
          boxShadow: "0 20px 45px rgba(0,0,0,0.24)",
          border: "1px solid #cbd5e1",
          boxSizing: "border-box",
        }}
        onClick={(e) => e.stopPropagation()}
      >
        <h3 style={{ margin: "0 0 6px", fontSize: "var(--pma-text-lg, 16px)", fontWeight: 700, color: "#0f172a" }}>
          Existing forecast placeholder ({fmt(placeholderTotal)})
        </h3>
        <p style={{ margin: "0 0 14px", fontSize: "var(--pma-text-base, 13px)", color: "#475569", lineHeight: 1.45 }}>
          <strong>{prompt.contractor?.name}</strong> ({prompt.monthLabel}) already has a forecast placeholder of{" "}
          <strong>{fmt(placeholderTotal)}</strong>. The full{" "}
          <strong>{fmt(placedTotal)}</strong> bill will always be recorded — choose how to handle the forecast:
        </p>

        {saving && (
          <div
            role="status"
            aria-live="polite"
            style={{
              display: "flex",
              alignItems: "center",
              gap: "8px",
              padding: "9px 12px",
              marginBottom: "12px",
              borderRadius: "7px",
              background: "#eff6ff",
              border: "1px solid #bfdbfe",
              color: "#0047AB",
              fontSize: "var(--pma-text-base, 13px)",
              fontWeight: 700,
            }}
          >
            <Spinner size={14} color="#0047AB" />
            <span>Saving...</span>
          </div>
        )}

        {displayError && (
          <div
            role="alert"
            style={{
              padding: "9px 12px",
              marginBottom: "12px",
              borderRadius: "7px",
              background: "#fef2f2",
              border: "1px solid #fecaca",
              color: "#b91c1c",
              fontSize: "var(--pma-text-sm, 12.5px)",
              fontWeight: 600,
              lineHeight: 1.4,
            }}
          >
            {displayError}
          </div>
        )}

        <div
          role="radiogroup"
          aria-label="Forecast placeholder options"
          style={{ display: "flex", flexDirection: "column", gap: "8px", marginBottom: "16px" }}
        >
          {options.map((opt) => {
            const isSelected = selectedMode === opt.mode;
            return (
              <button
                key={opt.mode}
                type="button"
                role="radio"
                aria-checked={isSelected}
                data-testid={`contractor-placeholder-option-${opt.mode}`}
                disabled={saving}
                onClick={() => {
                  setSelectedMode(opt.mode);
                  setSubmitError("");
                }}
                style={{
                  textAlign: "left",
                  padding: "11px 13px",
                  minHeight: "48px",
                  borderRadius: "8px",
                  border: isSelected ? "2.5px solid #0f172a" : "1.5px solid #cbd5e1",
                  boxShadow: isSelected ? "0 0 0 1px #0f172a, 0 4px 12px rgba(15, 23, 42, 0.12)" : "none",
                  background: isSelected ? opt.bg : "#f8fafc",
                  color: "#0f172a",
                  cursor: saving ? "wait" : "pointer",
                  opacity: saving && !isSelected ? 0.55 : 1,
                  display: "flex",
                  alignItems: "flex-start",
                  gap: "10px",
                }}
              >
                <span
                  aria-hidden="true"
                  style={{
                    width: "18px",
                    height: "18px",
                    borderRadius: "50%",
                    border: isSelected ? "1.5px solid #0f172a" : "1.5px solid #94a3b8",
                    background: isSelected ? "#0f172a" : "#ffffff",
                    display: "inline-flex",
                    alignItems: "center",
                    justifyContent: "center",
                    flexShrink: 0,
                    marginTop: "1px",
                    boxSizing: "border-box",
                  }}
                >
                  {isSelected && (
                    <span
                      style={{
                        width: "6px",
                        height: "6px",
                        borderRadius: "50%",
                        background: "#ffffff",
                      }}
                    />
                  )}
                </span>
                <div style={{ flex: 1, minWidth: 0 }}>
                  <div style={{ display: "flex", alignItems: "center", justifyContent: "space-between", gap: "8px" }}>
                    <span style={{ fontSize: "var(--pma-text-base, 13px)", fontWeight: 700, color: opt.titleColor }}>
                      {opt.title}
                    </span>
                    {isSelected && (
                      <span
                        style={{
                          background: "#0f172a",
                          color: "#ffffff",
                          fontSize: "var(--pma-text-2xs, 10.5px)",
                          fontWeight: 700,
                          padding: "2px 7px",
                          borderRadius: "999px",
                          lineHeight: 1.2,
                          flexShrink: 0,
                        }}
                      >
                        Selected
                      </span>
                    )}
                  </div>
                  <div style={{ fontSize: "var(--pma-text-xs, 11.5px)", color: "#334155", marginTop: "3px", lineHeight: 1.35 }}>
                    {opt.description}
                  </div>
                </div>
              </button>
            );
          })}
        </div>

        <div style={{ display: "flex", justifyContent: "flex-end", gap: "8px" }}>
          <button
            type="button"
            disabled={saving}
            onClick={() => !saving && onCancel?.()}
            style={{
              padding: "8px 16px",
              minHeight: "38px",
              borderRadius: "6px",
              border: "1px solid #cbd5e1",
              background: "#ffffff",
              color: "#475569",
              fontSize: "var(--pma-text-sm, 12.5px)",
              fontWeight: 600,
              cursor: saving ? "not-allowed" : "pointer",
            }}
          >
            Cancel
          </button>
          <button
            type="button"
            data-testid="contractor-placeholder-confirm-btn"
            disabled={!selectedMode || saving}
            onClick={handleConfirm}
            style={{
              padding: "8px 18px",
              minHeight: "38px",
              borderRadius: "6px",
              border: "none",
              background: !selectedMode ? "#94a3b8" : "#0047AB",
              color: "#ffffff",
              fontSize: "var(--pma-text-sm, 12.5px)",
              fontWeight: 700,
              cursor: !selectedMode ? "not-allowed" : saving ? "wait" : "pointer",
              display: "inline-flex",
              alignItems: "center",
              justifyContent: "center",
              gap: "6px",
            }}
          >
            {saving ? (
              <>
                <Spinner size={12} color="#ffffff" />
                <span>Saving...</span>
              </>
            ) : (
              "Confirm"
            )}
          </button>
        </div>
      </div>
    </div>
  );

  if (typeof document !== "undefined" && document.body) {
    return createPortal(modalContent, document.body);
  }
  return modalContent;
}

export function MakingUpCosInlineTargetEditor({
  clientId,
  clientName,
  targetPctLabel = "0%",
  isReadOnly = false,
  isSysAdmin = false,
  onUpdated,
}) {
  const [editingPct, setEditingPct] = useState(false);
  const [pctDraft, setPctDraft] = useState("");
  const [saving, setSaving] = useState(false);

  useEffect(() => {
    const num = parseFloat(String(targetPctLabel || "0").replace(/[^0-9.]/g, ""));
    const clean = Number.isFinite(num) ? String(Math.round(num * 100) / 100) : "0";
    setPctDraft(clean);
  }, [targetPctLabel]);

  const handleSaveTarget = async () => {
    if (!clientId || saving || isReadOnly) return;
    setSaving(true);
    try {
      const res = await fetch("/api/portal/making-up-cos", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          action: "set_target",
          clientId,
          clientName,
          targetPct: pctDraft,
        }),
      });
      const json = await res.json().catch(() => ({}));
      if (!res.ok || !json.success) throw new Error(json?.error || "Failed to update Making up CoS target.");
      setEditingPct(false);
      toast.success(`Updated Making up CoS target to ${json.targetPct}`, { id: "making-up-cos-save", duration: 2500 });
      onUpdated?.();
    } catch (err) {
      const msg = err?.message || "Failed to update target.";
      toast.error(isSysAdmin ? msg : sanitizeSpreadsheetTerms(msg), { id: "making-up-cos-err" });
    } finally {
      setSaving(false);
    }
  };

  if (editingPct && !isReadOnly) {
    return (
      <span style={{ display: "inline-flex", alignItems: "center", gap: "4px", flexWrap: "nowrap" }}>
        <input
          type="number"
          min="0"
          max="100"
          value={pctDraft}
          onChange={(e) => setPctDraft(e.target.value)}
          onKeyDown={(e) => {
            if (e.key === "Enter") handleSaveTarget();
            if (e.key === "Escape") setEditingPct(false);
          }}
          style={{ width: "44px", padding: "1px 4px", border: "1px solid #94a3b8", borderRadius: "4px", fontSize: "var(--pma-text-xs, 10.5px)" }}
        />
        <span style={{ fontSize: "var(--pma-text-2xs, 10.5px)", color: "#475569" }}>%</span>
        <button
          type="button"
          disabled={saving}
          onClick={handleSaveTarget}
          style={{ padding: "1px 5px", borderRadius: "4px", border: "none", background: "#0047AB", color: "#ffffff", fontSize: "var(--pma-text-2xs, 10px)", fontWeight: 700, cursor: "pointer" }}
        >
          {saving ? <Spinner size={9} color="#ffffff" /> : "Save"}
        </button>
        <button
          type="button"
          disabled={saving}
          onClick={() => setEditingPct(false)}
          style={{ padding: "1px 4px", borderRadius: "4px", border: "1px solid #cbd5e1", background: "#ffffff", color: "#475569", fontSize: "var(--pma-text-2xs, 10px)", fontWeight: 600, cursor: "pointer" }}
        >
          Cancel
        </button>
      </span>
    );
  }

  return (
    <span style={{ display: "inline-flex", alignItems: "center", gap: "4px" }}>
      <span
        data-testid="making-up-cos-target-pct"
        style={{
          display: "inline-flex",
          alignItems: "center",
          background: "#eff6ff",
          border: "1px solid #bfdbfe",
          borderRadius: "4px",
          padding: "0px 5px",
          fontSize: "var(--pma-text-2xs, 10.5px)",
          fontWeight: 700,
          color: "#1d4ed8",
          lineHeight: 1.4,
        }}
      >
        {targetPctLabel}
      </span>
      {!isReadOnly && (
        <button
          type="button"
          onClick={() => setEditingPct(true)}
          style={{
            background: "transparent",
            border: "none",
            padding: "0 2px",
            color: "#0047AB",
            fontSize: "var(--pma-text-2xs, 10.5px)",
            fontWeight: 600,
            cursor: "pointer",
            textDecoration: "underline",
          }}
        >
          Edit
        </button>
      )}
    </span>
  );
}

export function MakingUpCosZeroMonthsTableRow({
  clientId,
  clientName,
  currencySymbol = "£",
  showDeliveryPct = false,
  months = [],
  isReadOnly = false,
  isSysAdmin = false,
  onUpdated,
}) {
  const [savingYm, setSavingYm] = useState("");

  const handleToggleZeroMonth = async (m) => {
    if (!clientId || !m?.periodYm || savingYm || isReadOnly || m?.isReconciled) return;
    setSavingYm(m.periodYm);
    try {
      const nextZero = !Boolean(m.isZeroed);
      const res = await fetch("/api/portal/making-up-cos", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          action: "set_zero",
          clientId,
          clientName,
          updates: [{ periodYm: m.periodYm, zero: nextZero }],
        }),
      });
      const json = await res.json().catch(() => ({}));
      if (!res.ok || !json.success) throw new Error(json?.error || "Failed to update month override.");
      toast.success(nextZero ? `Zeroed ${m.label}` : `Restored ${m.label}`, { id: "making-up-cos-save", duration: 2200 });
      onUpdated?.();
    } catch (err) {
      const msg = err?.message || "Failed to update month override.";
      toast.error(isSysAdmin ? msg : sanitizeSpreadsheetTerms(msg), { id: "making-up-cos-err" });
    } finally {
      setSavingYm("");
    }
  };

  const zeroedCount = months.filter((m) => Boolean(m?.isZeroed)).length;

  return (
    <tr
      className="making-up-cos-zero-months-row"
      style={{
        background: "#f8fafc",
        borderBottom: "1px solid #e2e8f0",
      }}
    >
      <td
        title={`Tick months where Making up CoS should be forced to ${currencySymbol}0`}
        style={{
          padding: "5px 8px",
          position: "sticky",
          left: 0,
          background: "#f8fafc",
          zIndex: 5,
          borderRight: "1px solid #e2e8f0",
          fontSize: "var(--pma-text-2xs, 10.5px)",
          fontWeight: 600,
          color: "#64748b",
          whiteSpace: "nowrap",
        }}
      >
        Making up CoS zero months
      </td>
      {showDeliveryPct && <td style={{ background: "#f8fafc" }} />}
      {months.map((m, idx) => {
        const disabled = isReadOnly || Boolean(savingYm) || !m.periodYm || Boolean(m.isReconciled);
        const isZeroed = Boolean(m.isZeroed);
        return (
          <td
            key={m.periodYm || m.label || idx}
            style={{
              padding: "4px 4px",
              textAlign: "right",
              background: "#f8fafc",
              verticalAlign: "middle",
            }}
          >
            <button
              type="button"
              disabled={disabled}
              aria-pressed={isZeroed}
              aria-label={isZeroed ? `Restore Making up CoS for ${m.label}` : `Set Making up CoS to zero for ${m.label}`}
              title={
                m.isReconciled
                  ? `Reconciled month (${m.label})`
                  : isZeroed
                    ? `Click to restore Making up CoS for ${m.label}`
                    : `Click to set Making up CoS to ${currencySymbol}0 for ${m.label}`
              }
              onClick={() => handleToggleZeroMonth(m)}
              style={{
                display: "inline-flex",
                alignItems: "center",
                justifyContent: "center",
                gap: "3px",
                minWidth: "28px",
                padding: "1px 5px",
                borderRadius: "4px",
                border: isZeroed
                  ? "1px solid #fca5a5"
                  : m.isReconciled
                    ? "1px solid #e2e8f0"
                    : "1px solid #cbd5e1",
                background: isZeroed
                  ? "#fee2e2"
                  : m.isReconciled
                    ? "#f1f5f9"
                    : "#ffffff",
                color: isZeroed
                  ? "#991b1b"
                  : m.isReconciled
                    ? "#94a3b8"
                    : "#475569",
                fontSize: "var(--pma-text-2xs, 10px)",
                fontWeight: isZeroed ? 700 : 500,
                cursor: disabled ? "not-allowed" : "pointer",
                opacity: m.isReconciled ? 0.65 : 1,
              }}
            >
              {savingYm === m.periodYm ? (
                <Spinner size={9} color={isZeroed ? "#991b1b" : "#0047AB"} />
              ) : isZeroed ? (
                `${currencySymbol}0`
              ) : (
                "—"
              )}
            </button>
          </td>
        );
      })}
      <td
        style={{
          padding: "5px 8px",
          textAlign: "right",
          fontSize: "var(--pma-text-2xs, 10.5px)",
          fontWeight: 600,
          color: zeroedCount > 0 ? "#991b1b" : "#94a3b8",
          background: "#f8fafc",
          whiteSpace: "nowrap",
        }}
      >
        {zeroedCount > 0 ? `${zeroedCount} zeroed` : "—"}
      </td>
    </tr>
  );
}

export function MakingUpCosAdminBar({
  clientId,
  clientName,
  targetPct = "0%",
  onUpdated,
  isSysAdmin = false,
  isReadOnly = false,
}) {
  const [editingPct, setEditingPct] = useState(false);
  const [pctDraft, setPctDraft] = useState("");
  const [saving, setSaving] = useState(false);

  useEffect(() => {
    const num = parseFloat(String(targetPct || "0").replace(/[^0-9.]/g, ""));
    const clean = Number.isFinite(num) ? String(Math.round(num * 100) / 100) : "0";
    setPctDraft(clean);
  }, [targetPct]);

  const handleSaveTarget = async () => {
    if (!clientId || saving || isReadOnly) return;
    setSaving(true);
    try {
      const res = await fetch("/api/portal/making-up-cos", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          action: "set_target",
          clientId,
          clientName,
          targetPct: pctDraft,
        }),
      });
      const json = await res.json().catch(() => ({}));
      if (!res.ok || !json.success) throw new Error(json?.error || "Failed to update Making up CoS target.");
      setEditingPct(false);
      toast.success(`Updated Making up CoS target to ${json.targetPct}`, { id: "making-up-cos-save", duration: 2500 });
      onUpdated?.();
    } catch (err) {
      const msg = err?.message || "Failed to update target.";
      toast.error(isSysAdmin ? msg : sanitizeSpreadsheetTerms(msg), { id: "making-up-cos-err" });
    } finally {
      setSaving(false);
    }
  };

  return (
    <div
      style={{
        display: "flex",
        alignItems: "center",
        justifyContent: "space-between",
        flexWrap: "wrap",
        gap: "10px 14px",
        padding: "8px 14px",
        background: "#f8fafc",
        border: "1px solid #cbd5e1",
        borderRadius: "8px",
        fontSize: "var(--pma-text-sm, 12px)",
      }}
    >
      <div style={{ display: "flex", alignItems: "center", gap: "8px", flexWrap: "wrap" }}>
        <span style={{ fontWeight: 700, color: "#0047AB" }}>Making up CoS target:</span>
        {editingPct ? (
          <span style={{ display: "inline-flex", alignItems: "center", gap: "6px" }}>
            <input
              type="number"
              min="0"
              max="100"
              value={pctDraft}
              onChange={(e) => setPctDraft(e.target.value)}
              onKeyDown={(e) => {
                if (e.key === "Enter") handleSaveTarget();
                if (e.key === "Escape") setEditingPct(false);
              }}
              style={{ width: "62px", padding: "3px 6px", border: "1px solid #94a3b8", borderRadius: "4px", fontSize: "var(--pma-text-sm, 12px)" }}
            />
            <span>%</span>
            <button
              type="button"
              disabled={saving}
              onClick={handleSaveTarget}
              style={{ padding: "3px 8px", borderRadius: "4px", border: "none", background: "#0047AB", color: "#ffffff", fontSize: "var(--pma-text-xs, 11.5px)", fontWeight: 700, cursor: "pointer" }}
            >
              {saving ? <Spinner size={10} color="#ffffff" /> : "Save"}
            </button>
            <button
              type="button"
              disabled={saving}
              onClick={() => setEditingPct(false)}
              style={{ padding: "3px 8px", borderRadius: "4px", border: "1px solid #cbd5e1", background: "#ffffff", color: "#475569", fontSize: "var(--pma-text-xs, 11.5px)", fontWeight: 600, cursor: "pointer" }}
            >
              Cancel
            </button>
          </span>
        ) : (
          <button
            type="button"
            disabled={isReadOnly}
            onClick={() => { if (!isReadOnly) setEditingPct(true); }}
            style={{
              padding: "3px 8px",
              borderRadius: "5px",
              border: "1px solid #bfdbfe",
              background: "#eff6ff",
              color: isReadOnly ? "#94a3b8" : "#0047AB",
              fontSize: "var(--pma-text-sm, 12px)",
              fontWeight: 700,
              cursor: isReadOnly ? "not-allowed" : "pointer",
              opacity: isReadOnly ? 0.6 : 1,
            }}
          >
            {targetPct || "0%"}{!isReadOnly ? " · Edit" : ""}
          </button>
        )}
      </div>
    </div>
  );
}
