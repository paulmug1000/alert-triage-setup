import React, { useState, useEffect, useCallback, useImperativeHandle, useRef, forwardRef } from "react";
import { useModalEscape } from "../../hooks/useModalEscape";
import { useMobileVisualViewport, scrollFieldIntoViewOnMobile, getSafeAreaOverlayPadding } from "../../hooks/useMobileVisualViewport";
import CashAdjustmentModal from "./CashAdjustmentModal";
import CashAdjustmentsDrawer from "./CashAdjustmentsDrawer";
import ActualTaxBillModal from "../ActualTaxBillModal";
import CashBankBreakdownModal from "../CashBankBreakdownModal";
import { broadcastClientDataChanged } from "../../utils/clientDataSync";
import { formatPulseMonthYm } from "../../utils/cashflowHorizonAndBasisHelper";
import { sanitizeSpreadsheetTerms } from "../../utils/sanitizeSpreadsheetTerms";
import { getLondonCurrentYm } from "../../utils/londonDate";

function getCurrentAndPrevYm() {
  const currentYm = getLondonCurrentYm();
  const [y, m] = currentYm.split("-").map(Number);
  const py = m === 1 ? y - 1 : y;
  const pm = m === 1 ? 12 : m - 1;
  const prevYm = `${py}-${String(pm).padStart(2, "0")}`;
  return { currentYm, prevYm };
}

function hasActualEntryForMonth(info, bankBreakdownsByMonth, mk) {
  if (!mk) return false;
  if (info?.hasActualValue) return true;
  if (info?.numericValue !== null && info?.numericValue !== undefined && info?.numericValue !== "") {
    return true;
  }
  if (info?.formattedValue && String(info.formattedValue).trim() !== "") {
    return true;
  }
  return Boolean(
    Array.isArray(bankBreakdownsByMonth?.[mk]?.accounts) &&
      bankBreakdownsByMonth[mk].accounts.length > 0
  );
}

function resolveLatestClosedYm(actualClosingByMonth = {}, bankBreakdownsByMonth = {}) {
  const { currentYm } = getCurrentAndPrevYm();
  const keys = Array.from(
    new Set([
      ...Object.keys(actualClosingByMonth || {}),
      ...Object.keys(bankBreakdownsByMonth || {}),
    ])
  )
    .filter((mk) => /^\d{4}-\d{2}$/.test(mk) && mk <= currentYm)
    .sort()
    .reverse();
  for (const mk of keys) {
    if (hasActualEntryForMonth(actualClosingByMonth?.[mk], bankBreakdownsByMonth, mk)) {
      return mk;
    }
  }
  return "";
}

const CashRoleExtensions = forwardRef(function CashRoleExtensions(
  {
    user,
    clientId = "",
    clientName = "",
    currencySymbol = "£",
    thousandsSeparator = ",",
    usesNbToFind = true,
    onRefresh,
    onMetaLoaded,
  },
  ref
) {
  const canManageCash = Boolean(
    user &&
      !user.isReadOnly &&
      (user.isAdmin || user.role === "Admin" || user.role === "ClientManager")
  );

  const [meta, setMeta] = useState({
    schemaReady: false,
    items: [],
    schedules: [],
    taxSchedule: null,
    bankBreakdownsByMonth: {},
    configuredBankAccounts: [],
    actualClosingByMonth: {},
    latestClosedYm: "",
    taxPaymentMethod: "Standard",
    isTransfersMode: false,
    taxPotAdequacy: null,
    horizonMonths: [],
    cashReserveConfig: { mode: "none", value: 0 },
  });
  const [loading, setLoading] = useState(false);

  const [drawerOpen, setDrawerOpen] = useState(false);
  const [drawerFilterOpts, setDrawerFilterOpts] = useState({
    periodFilter: "forecast",
    categoryFilter: "all",
    nonce: 0,
  });
  const [adjModalState, setAdjModalState] = useState({ isOpen: false });
  const [taxModalState, setTaxModalState] = useState({ isOpen: false, billContext: null });
  const [bankModalState, setBankModalState] = useState({ isOpen: false, monthKey: "", monthLabel: "" });
  const [bankSaving, setBankSaving] = useState(false);
  const [bankError, setBankError] = useState("");
  const [reserveModalOpen, setReserveModalOpen] = useState(false);
  const mobileViewport = useMobileVisualViewport(Boolean(reserveModalOpen));
  const [reserveModeDraft, setReserveModeDraft] = useState("none");
  const [reserveValueDraft, setReserveValueDraft] = useState("");
  const [reserveSaving, setReserveSaving] = useState(false);
  const [reserveError, setReserveError] = useState("");
  const metaReqSeqRef = useRef(0);

  useModalEscape(Boolean(reserveModalOpen), () => setReserveModalOpen(false), {
    isSaving: Boolean(reserveSaving),
  });

  useEffect(() => {
    setMeta({
      schemaReady: false,
      items: [],
      schedules: [],
      taxSchedule: null,
      bankBreakdownsByMonth: {},
      configuredBankAccounts: [],
      actualClosingByMonth: {},
      latestClosedYm: "",
      taxPaymentMethod: "Standard",
      isTransfersMode: false,
      taxPotAdequacy: null,
      horizonMonths: [],
      cashReserveConfig: { mode: "none", value: 0 },
    });
  }, [clientId, clientName]);

  const loadMeta = useCallback(async () => {
    if (!canManageCash || (!clientId && !clientName)) return;
    const seq = ++metaReqSeqRef.current;
    setLoading(true);
    try {
      const qs = new URLSearchParams();
      if (clientId) qs.set("clientId", clientId);
      if (clientName) qs.set("clientName", clientName);
      const resp = await fetch(`/api/pma/cash-adjustments?${qs.toString()}`);
      const json = await resp.json().catch(() => ({}));
      if (seq !== metaReqSeqRef.current) return;
      if (resp.ok && json.success) {
        const nextMeta = {
          schemaReady: Boolean(json.schemaReady),
          items: Array.isArray(json.items) ? json.items : [],
          schedules: Array.isArray(json.schedules) ? json.schedules : [],
          taxSchedule: json.taxSchedule || null,
          bankBreakdownsByMonth: json.bankBreakdownsByMonth || {},
          configuredBankAccounts: Array.isArray(json.configuredBankAccounts)
            ? json.configuredBankAccounts
            : [],
          actualClosingByMonth: json.actualClosingByMonth || {},
          latestClosedYm: resolveLatestClosedYm(
            json.actualClosingByMonth || {},
            json.bankBreakdownsByMonth || {}
          ),
          taxPaymentMethod: json.taxPaymentMethod || "Standard",
          isTransfersMode: Boolean(json.isTransfersMode),
          taxPotAdequacy: json.taxPotAdequacy || null,
          horizonMonths: Array.isArray(json.horizonMonths) ? json.horizonMonths : [],
          cashReserveConfig: json.cashReserveConfig || { mode: "none", value: 0 },
        };
        setMeta(nextMeta);
        onMetaLoaded?.(nextMeta);
      }
    } catch {
      // Silently tolerate transient network issues
    } finally {
      if (seq === metaReqSeqRef.current) setLoading(false);
    }
  }, [canManageCash, clientId, clientName, onMetaLoaded]);

  useEffect(() => {
    loadMeta();
  }, [loadMeta]);

  const openAddAdjustment = useCallback(
    ({ categoryKey = "", targetRowKey = "", monthKey = "", mode = "one_off" } = {}) => {
      setAdjModalState({
        isOpen: true,
        initialMode: mode,
        initialCategoryKey: categoryKey,
        initialTargetRowKey: targetRowKey,
        initialMonthKey: monthKey,
        initialItem: null,
        initialSchedule: null,
      });
    },
    []
  );

  const openEditItem = useCallback((item) => {
    if (!item) return;
    if (item.sourceKind === "tax_bill") {
      const taxList =
        item.taxType === "vat"
          ? meta.taxSchedule?.vatBills || []
          : meta.taxSchedule?.corpTaxBills || [];
      const match = taxList.find((b) => b.periodKey === item.periodKey) || null;
      if (match) setTaxModalState({ isOpen: true, billContext: match });
      return;
    }
    if (item.sourceKind === "timing_shift" && item.scheduleId) {
      const sched = meta.schedules.find((s) => s.id === item.scheduleId) || null;
      if (sched) {
        setAdjModalState({
          isOpen: true,
          initialMode: "timing_shift",
          initialItem: null,
          initialSchedule: sched,
        });
        return;
      }
    }
    setAdjModalState({
      isOpen: true,
      initialMode: "one_off",
      initialItem: item,
      initialSchedule: null,
    });
  }, [meta.schedules, meta.taxSchedule]);

  const openTaxBillForMonth = useCallback(
    (ddType, monthKey) => {
      const taxList =
        ddType === "vatCash"
          ? meta.taxSchedule?.vatBills || []
          : meta.taxSchedule?.corpTaxBills || [];
      const match =
        taxList.find((b) => b.defaultDueYm === monthKey) ||
        taxList.find((b) =>
          (b.existingBill?.paymentSchedule || []).some((p) => p.payment_ym === monthKey)
        ) ||
        taxList[0] ||
        null;
      if (match) {
        setTaxModalState({ isOpen: true, billContext: match });
      }
    },
    [meta.taxSchedule]
  );

  const openBankBreakdown = useCallback(
    (monthKey = "", monthLabel = "") => {
      const { currentYm, prevYm } = getCurrentAndPrevYm();
      const validExplicit = /^\d{4}-\d{2}$/.test(String(monthKey || "").trim())
        ? String(monthKey).trim()
        : "";
      const latestClosed = resolveLatestClosedYm(
        meta.actualClosingByMonth,
        meta.bankBreakdownsByMonth
      );
      const flaggedPrev = Object.keys(meta.actualClosingByMonth || {}).find(
        (mk) => /^\d{4}-\d{2}$/.test(mk) && meta.actualClosingByMonth[mk]?.isPreviousMonth
      );
      const fallbackMk =
        validExplicit ||
        latestClosed ||
        flaggedPrev ||
        (meta.actualClosingByMonth?.[prevYm] ? prevYm : "") ||
        (meta.actualClosingByMonth?.[currentYm] ? currentYm : "") ||
        prevYm;
      setBankError("");
      setBankModalState({
        isOpen: true,
        monthKey: fallbackMk,
        monthLabel: formatPulseMonthYm(fallbackMk || monthLabel),
      });
    },
    [meta.actualClosingByMonth, meta.bankBreakdownsByMonth]
  );

  const openReserveSettings = useCallback(() => {
    const cfg = meta.cashReserveConfig || { mode: "none", value: 0 };
    setReserveModeDraft(cfg.mode || "none");
    setReserveValueDraft(cfg.value > 0 ? String(cfg.value) : "");
    setReserveError("");
    setReserveModalOpen(true);
  }, [meta.cashReserveConfig]);

  useImperativeHandle(
    ref,
    () => ({
      reload: loadMeta,
      openDrawer: (opts = {}) => {
        const optsAny = /** @type {any} */ (opts);
        const nextPeriod = optsAny && typeof optsAny === "object" && optsAny.periodFilter ? optsAny.periodFilter : "forecast";
        const nextCategory = optsAny && typeof optsAny === "object" && optsAny.categoryFilter ? optsAny.categoryFilter : "all";
        setDrawerFilterOpts((prev) => ({
          periodFilter: nextPeriod,
          categoryFilter: nextCategory,
          nonce: (prev?.nonce || 0) + 1,
        }));
        setDrawerOpen(true);
      },
      openAddAdjustment,
      openEditItem,
      openTaxBillForMonth,
      openBankBreakdown,
      openReserveSettings,
      activeCount: meta.items.filter(
        (i) =>
          i.isActive !== false &&
          (!meta.latestClosedYm || String(i.periodYm || "") > meta.latestClosedYm)
      ).length,
      loading,
      items: meta.items,
      schemaReady: meta.schemaReady,
    }),
    [loadMeta, openAddAdjustment, openEditItem, openTaxBillForMonth, openBankBreakdown, openReserveSettings, meta.items, meta.latestClosedYm, meta.schemaReady, loading]
  );

  if (!canManageCash) return null;

  const handleSaveBankBreakdown = async (accounts) => {
    setBankSaving(true);
    setBankError("");
    try {
      const resp = await fetch("/api/pma/cash-adjustments", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          action: "save_bank_breakdown",
          clientId,
          clientName,
          monthKey: bankModalState.monthKey,
          accounts,
          clear: false,
        }),
      });
      const json = await resp.json().catch(() => ({}));
      if (!resp.ok || !json.success) {
        throw new Error(json.error || "Failed to save bank balances.");
      }
      broadcastClientDataChanged({
        clientId,
        clientName,
        scopes: ["cash"],
        source: "cash_bank_balances",
      });
      setBankModalState({ isOpen: false, monthKey: "", monthLabel: "" });
      await loadMeta();
      onRefresh?.();
    } catch (err) {
      const msg = err.message || "Failed to save bank balances.";
      setBankError(isSysAdmin ? msg : sanitizeSpreadsheetTerms(msg));
    } finally {
      setBankSaving(false);
    }
  };

  const handleClearBankBreakdown = async () => {
    setBankSaving(true);
    setBankError("");
    try {
      const resp = await fetch("/api/pma/cash-adjustments", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          action: "save_bank_breakdown",
          clientId,
          clientName,
          monthKey: bankModalState.monthKey,
          accounts: [],
          clear: true,
        }),
      });
      const json = await resp.json().catch(() => ({}));
      if (!resp.ok || !json.success) {
        throw new Error(json.error || "Failed to clear bank balances.");
      }
      broadcastClientDataChanged({
        clientId,
        clientName,
        scopes: ["cash"],
        source: "cash_bank_balances",
      });
      setBankModalState({ isOpen: false, monthKey: "", monthLabel: "" });
      await loadMeta();
      onRefresh?.();
    } catch (err) {
      const msg = err.message || "Failed to clear bank balances.";
      setBankError(isSysAdmin ? msg : sanitizeSpreadsheetTerms(msg));
    } finally {
      setBankSaving(false);
    }
  };

  const handleSaveReserveSettings = async (e) => {
    e?.preventDefault();
    setReserveSaving(true);
    setReserveError("");
    try {
      const valNum = reserveModeDraft === "none" ? 0 : Number(reserveValueDraft);
      if (reserveModeDraft !== "none" && (!Number.isFinite(valNum) || valNum <= 0)) {
        throw new Error("Enter a positive reserve value.");
      }
      const resp = await fetch("/api/pma/cash-adjustments", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          action: "save_treasury_settings",
          clientId,
          clientName,
          cashReserveConfig: {
            mode: reserveModeDraft,
            value: reserveModeDraft === "none" ? 0 : valNum,
          },
        }),
      });
      const json = await resp.json().catch(() => ({}));
      if (!resp.ok || !json.success) {
        throw new Error(json.error || "Failed to save reserve target.");
      }
      if (json.cashReserveConfig) {
        setMeta((prev) => {
          const next = { ...prev, cashReserveConfig: json.cashReserveConfig };
          onMetaLoaded?.(next);
          return next;
        });
      }
      broadcastClientDataChanged({
        clientId,
        clientName,
        scopes: ["cash"],
        source: "cash_reserve_config",
      });
      setReserveModalOpen(false);
      await loadMeta();
      onRefresh?.();
    } catch (err) {
      const msg = err?.message || "Failed to save reserve target.";
      setReserveError(isSysAdmin ? msg : sanitizeSpreadsheetTerms(msg));
    } finally {
      setReserveSaving(false);
    }
  };

  const handleAnySaved = async () => {
    await loadMeta();
    onRefresh?.();
  };

  const currentBankInfo = bankModalState.monthKey
    ? meta.actualClosingByMonth?.[bankModalState.monthKey] || null
    : null;
  const { currentYm: bankCurrentYm } = getCurrentAndPrevYm();
  const availableBankMonths = Array.from(
    new Set([
      ...Object.keys(meta.actualClosingByMonth || {}),
      ...(meta.horizonMonths || []).map((m) => m?.ym || ""),
    ])
  )
    .filter((mk) => {
      if (!/^\d{4}-\d{2}$/.test(mk)) return false;
      return (
        mk <= bankCurrentYm ||
        hasActualEntryForMonth(meta.actualClosingByMonth?.[mk], meta.bankBreakdownsByMonth, mk)
      );
    })
    .sort()
    .map((mk) => ({
      monthKey: mk,
      monthLabel: formatPulseMonthYm(mk),
      hasActualValue: hasActualEntryForMonth(
        meta.actualClosingByMonth?.[mk],
        meta.bankBreakdownsByMonth,
        mk
      ),
    }));

  const isSysAdmin = Boolean(
    user &&
      !user.isReadOnly &&
      user.authProvider !== "EmailOTP" &&
      (user.isAdmin || user.role === "Admin") &&
      user.role !== "ClientManager"
  );

  return (
    <>
      <CashAdjustmentsDrawer
        isOpen={drawerOpen}
        onClose={() => setDrawerOpen(false)}
        clientId={clientId}
        clientName={clientName}
        currencySymbol={currencySymbol}
        schemaReady={meta.schemaReady}
        isReadOnly={Boolean(user?.isReadOnly)}
        isSysAdmin={isSysAdmin}
        latestClosedYm={meta.latestClosedYm || ""}
        initialPeriodFilter={drawerFilterOpts.periodFilter}
        initialCategoryFilter={drawerFilterOpts.categoryFilter}
        filterNonce={drawerFilterOpts.nonce}
        items={meta.items}
        schedules={meta.schedules}
        onAdd={() => {
          setDrawerOpen(false);
          openAddAdjustment();
        }}
        onEditItem={(item) => {
          setDrawerOpen(false);
          openEditItem(item);
        }}
        onEditSchedule={(sched) => {
          setDrawerOpen(false);
          setAdjModalState({
            isOpen: true,
            initialMode: sched.scheduleType === "timing_shift" ? "timing_shift" : "recurring",
            initialItem: null,
            initialSchedule: sched,
          });
        }}
        onManageTaxBill={(it) => {
          setDrawerOpen(false);
          openEditItem(it);
        }}
        onChanged={handleAnySaved}
      />

      <CashAdjustmentModal
        isOpen={adjModalState.isOpen}
        onClose={() => setAdjModalState({ isOpen: false })}
        clientId={clientId}
        clientName={clientName}
        currencySymbol={currencySymbol}
        horizonMonths={meta.horizonMonths}
        initialMode={adjModalState.initialMode || "one_off"}
        initialItem={adjModalState.initialItem || null}
        initialSchedule={adjModalState.initialSchedule || null}
        initialTargetRowKey={adjModalState.initialTargetRowKey || ""}
        initialCategoryKey={adjModalState.initialCategoryKey || ""}
        initialMonthKey={adjModalState.initialMonthKey || ""}
        usesNbToFind={usesNbToFind}
        onSaved={handleAnySaved}
      />

      <ActualTaxBillModal
        isOpen={taxModalState.isOpen}
        onClose={() => setTaxModalState({ isOpen: false, billContext: null })}
        clientId={clientId}
        clientName={clientName}
        billContext={taxModalState.billContext}
        taxPaymentMethod={meta.taxPaymentMethod}
        currencySymbol={currencySymbol}
        thousandsSeparator={thousandsSeparator}
        horizonMonths={meta.horizonMonths}
        isSysAdmin={isSysAdmin}
        onSaved={handleAnySaved}
      />

      <CashBankBreakdownModal
        isOpen={bankModalState.isOpen}
        monthLabel={bankModalState.monthLabel}
        monthKey={bankModalState.monthKey}
        availableMonths={availableBankMonths}
        onSelectMonth={(mk) => openBankBreakdown(mk)}
        isSysAdmin={isSysAdmin}
        isTransfersMode={Boolean(meta.isTransfersMode)}
        taxPotAdequacy={meta.taxPotAdequacy || null}
        currencySymbol={currencySymbol}
        thousandsSeparator={thousandsSeparator}
        configuredBankAccounts={meta.configuredBankAccounts}
        initialBreakdown={meta.bankBreakdownsByMonth?.[bankModalState.monthKey] || null}
        currentCellNumericValue={currentBankInfo?.numericValue ?? null}
        currentFormattedValue={currentBankInfo?.formattedValue || ""}
        saving={bankSaving}
        error={bankError}
        onSave={handleSaveBankBreakdown}
        onClear={handleClearBankBreakdown}
        onClose={() => setBankModalState({ isOpen: false, monthKey: "", monthLabel: "" })}
      />

      {reserveModalOpen && (
        <div
          role="dialog"
          aria-modal="true"
          aria-label="Minimum cash reserve target"
          onClick={() => !reserveSaving && setReserveModalOpen(false)}
          style={{
            position: "fixed",
            inset: 0,
            ...(mobileViewport ? { top: `${mobileViewport.offsetTop}px`, height: `${mobileViewport.height}px`, bottom: "auto" } : {}),
            background: "rgba(15, 23, 42, 0.5)",
            display: "flex",
            alignItems: "center",
            justifyContent: "center",
            zIndex: 10000,
            padding: getSafeAreaOverlayPadding(mobileViewport, 8, 16),
            boxSizing: "border-box",
            overscrollBehavior: "contain",
          }}
        >
          <div
            onClick={(e) => e.stopPropagation()}
            onFocusCapture={(e) => scrollFieldIntoViewOnMobile(e.target, e.currentTarget)}
            style={{
              background: "#ffffff",
              borderRadius: "12px",
              padding: "20px 22px",
              width: "100%",
              maxWidth: "400px",
              maxHeight: mobileViewport ? "100%" : "min(90dvh, 100%)",
              overflowY: "auto",
              WebkitOverflowScrolling: "touch",
              boxShadow: "0 18px 40px rgba(15, 23, 42, 0.22)",
            }}
          >
            <h3 style={{ margin: "0 0 12px", fontSize: "var(--pma-text-lg, 16px)", fontWeight: 700, color: "#0f172a" }}>
              Minimum cash reserve target
            </h3>
            <form onSubmit={handleSaveReserveSettings} style={{ display: "flex", flexDirection: "column", gap: "12px" }}>
              <div>
                <label style={{ display: "block", fontSize: "var(--pma-text-sm, 12px)", fontWeight: 700, color: "#334155", marginBottom: "4px" }}>
                  Reserve rule
                </label>
                <select
                  value={reserveModeDraft}
                  onChange={(e) => setReserveModeDraft(e.target.value)}
                  style={{
                    width: "100%",
                    padding: "7px 10px",
                    fontSize: "var(--pma-text-input, 13px)",
                    borderRadius: "6px",
                    border: "1px solid #cbd5e1",
                    background: "#ffffff",
                  }}
                >
                  <option value="none">No reserve line</option>
                  <option value="fixed">Fixed cash buffer ({currencySymbol})</option>
                  <option value="months_of_overheads">Multiple of monthly outgoings</option>
                </select>
              </div>
              {reserveModeDraft !== "none" && (
                <div>
                  <label style={{ display: "block", fontSize: "var(--pma-text-sm, 12px)", fontWeight: 700, color: "#334155", marginBottom: "4px" }}>
                    {reserveModeDraft === "fixed" ? `Minimum buffer (${currencySymbol})` : "Multiple of monthly outgoings (months)"}
                  </label>
                  <input
                    type="number"
                    step={reserveModeDraft === "fixed" ? "100" : "0.1"}
                    min="0"
                    value={reserveValueDraft}
                    onChange={(e) => setReserveValueDraft(e.target.value)}
                    placeholder={reserveModeDraft === "fixed" ? "75000" : "2.0"}
                    style={{
                      width: "100%",
                      boxSizing: "border-box",
                      padding: "7px 10px",
                      fontSize: "var(--pma-text-input, 13px)",
                      borderRadius: "6px",
                      border: "1px solid #cbd5e1",
                    }}
                  />
                </div>
              )}
              {reserveError && (
                <div style={{ padding: "8px 10px", borderRadius: "6px", background: "#fef2f2", border: "1px solid #fecaca", color: "#b91c1c", fontSize: "var(--pma-text-sm, 12px)" }}>
                  {reserveError}
                </div>
              )}
              <div style={{ display: "flex", justifyContent: "flex-end", gap: "8px", marginTop: "4px" }}>
                <button
                  type="button"
                  disabled={reserveSaving}
                  onClick={() => setReserveModalOpen(false)}
                  style={{
                    padding: "6px 12px",
                    borderRadius: "6px",
                    border: "1px solid #cbd5e1",
                    background: "#f8fafc",
                    color: "#334155",
                    fontSize: "var(--pma-text-sm, 12.5px)",
                    fontWeight: 600,
                    cursor: "pointer",
                  }}
                >
                  Cancel
                </button>
                <button
                  type="submit"
                  disabled={reserveSaving}
                  style={{
                    padding: "6px 14px",
                    borderRadius: "6px",
                    border: "none",
                    background: reserveSaving ? "#94a3b8" : "#0047AB",
                    color: "#ffffff",
                    fontSize: "var(--pma-text-sm, 12.5px)",
                    fontWeight: 600,
                    cursor: "pointer",
                  }}
                >
                  {reserveSaving ? "Saving..." : "Save target"}
                </button>
              </div>
            </form>
          </div>
        </div>
      )}
    </>
  );
});

export default CashRoleExtensions;
