import React, { useState, useEffect, useCallback, useImperativeHandle, forwardRef } from "react";
import CashAdjustmentModal from "./CashAdjustmentModal";
import CashAdjustmentsDrawer from "./CashAdjustmentsDrawer";
import ActualTaxBillModal from "../ActualTaxBillModal";
import CashBankBreakdownModal from "../CashBankBreakdownModal";
import { broadcastClientDataChanged } from "../../utils/clientDataSync";

const CashRoleExtensions = forwardRef(function CashRoleExtensions(
  {
    user,
    clientId = "",
    clientName = "",
    currencySymbol = "£",
    thousandsSeparator = ",",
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
    taxPaymentMethod: "Standard",
    horizonMonths: [],
  });
  const [loading, setLoading] = useState(false);

  const [drawerOpen, setDrawerOpen] = useState(false);
  const [adjModalState, setAdjModalState] = useState({ isOpen: false });
  const [taxModalState, setTaxModalState] = useState({ isOpen: false, billContext: null });
  const [bankModalState, setBankModalState] = useState({ isOpen: false, monthKey: "", monthLabel: "" });
  const [bankSaving, setBankSaving] = useState(false);
  const [bankError, setBankError] = useState("");

  const loadMeta = useCallback(async () => {
    if (!canManageCash || (!clientId && !clientName)) return;
    setLoading(true);
    try {
      const qs = new URLSearchParams();
      if (clientId) qs.set("clientId", clientId);
      if (clientName) qs.set("clientName", clientName);
      const resp = await fetch(`/api/pma/cash-adjustments?${qs.toString()}`);
      const json = await resp.json().catch(() => ({}));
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
          taxPaymentMethod: json.taxPaymentMethod || "Standard",
          horizonMonths: Array.isArray(json.horizonMonths) ? json.horizonMonths : [],
        };
        setMeta(nextMeta);
        onMetaLoaded?.(nextMeta);
      }
    } catch {
      // Silently tolerate transient network issues
    } finally {
      setLoading(false);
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
      const fallbackMk =
        monthKey ||
        Object.keys(meta.actualClosingByMonth || {}).sort().reverse()[0] ||
        meta.horizonMonths?.[0]?.ym ||
        "";
      const info = meta.actualClosingByMonth?.[fallbackMk];
      setBankError("");
      setBankModalState({
        isOpen: true,
        monthKey: fallbackMk,
        monthLabel: monthLabel || info?.monthLabel || fallbackMk,
      });
    },
    [meta.actualClosingByMonth, meta.horizonMonths]
  );

  useImperativeHandle(
    ref,
    () => ({
      reload: loadMeta,
      openDrawer: () => setDrawerOpen(true),
      openAddAdjustment,
      openEditItem,
      openTaxBillForMonth,
      openBankBreakdown,
      activeCount: meta.items.filter((i) => i.isActive !== false).length,
      loading,
      items: meta.items,
      schemaReady: meta.schemaReady,
    }),
    [loadMeta, openAddAdjustment, openEditItem, openTaxBillForMonth, openBankBreakdown, meta.items, meta.schemaReady, loading]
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
      setBankError(err.message || "Failed to save bank balances.");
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
      setBankError(err.message || "Failed to clear bank balances.");
    } finally {
      setBankSaving(false);
    }
  };

  const handleAnySaved = async () => {
    await loadMeta();
    onRefresh?.();
  };

  const currentBankInfo = bankModalState.monthKey
    ? meta.actualClosingByMonth?.[bankModalState.monthKey] || null
    : null;

  return (
    <>
      <CashAdjustmentsDrawer
        isOpen={drawerOpen}
        onClose={() => setDrawerOpen(false)}
        clientId={clientId}
        clientName={clientName}
        currencySymbol={currencySymbol}
        schemaReady={meta.schemaReady}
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
        onSaved={handleAnySaved}
      />

      <CashBankBreakdownModal
        isOpen={bankModalState.isOpen}
        monthLabel={bankModalState.monthLabel}
        monthKey={bankModalState.monthKey}
        isSysAdmin={Boolean(user?.isAdmin || user?.role === "Admin")}
        currencySymbol={currencySymbol}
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
    </>
  );
});

export default CashRoleExtensions;
