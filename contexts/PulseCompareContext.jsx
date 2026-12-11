import React, {
  createContext,
  useContext,
  useState,
  useEffect,
  useCallback,
  useRef,
} from "react";
import PulseCompareBar from "../components/portal/PulseCompareBar";
import PulseCompareDrawer from "../components/portal/PulseCompareDrawer";
import {
  rehydrateFigureSnapshot,
  buildQuickComparePresets,
} from "../services/figureComparisonHelper";

const PulseCompareContext = createContext(null);
const MAX_PINNED_FIGURES = 12;

export function PulseCompareProvider({
  clientName = "",
  clientId = "",
  performanceData = null,
  budgetData = null,
  cashflowData = null,
  keyData = null,
  hasBudget = false,
  isSenior = false,
  currencySymbol = "£",
  thousandsSeparator = ",",
  onEnsureKeyData = null,
  onEnsureBudget = null,
  children,
}) {
  const [isCompareMode, setIsCompareMode] = useState(false);
  const [selectedFigures, setSelectedFigures] = useState([]);
  const [isDrawerOpen, setIsDrawerOpen] = useState(false);
  const [pendingBudgetPreset, setPendingBudgetPreset] = useState(null);

  const clientScopeKey = `${clientName}::${clientId}`;
  const prevClientScopeRef = useRef(clientScopeKey);

  // Strict cross-tenant reset whenever switching clients
  useEffect(() => {
    if (prevClientScopeRef.current !== clientScopeKey) {
      prevClientScopeRef.current = clientScopeKey;
      setSelectedFigures([]);
      setIsCompareMode(false);
      setIsDrawerOpen(false);
      setPendingBudgetPreset(null);
    }
  }, [clientScopeKey]);

  // Escape key exits compare mode when drawer is closed
  useEffect(() => {
    if (!isCompareMode || isDrawerOpen) return undefined;
    const onKeyDown = (e) => {
      if (e.key === "Escape") {
        setIsCompareMode(false);
      }
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [isCompareMode, isDrawerOpen]);

  // Rehydrate pinned snapshots whenever keyData or budgetData arrives
  useEffect(() => {
    if (!keyData && !budgetData) return;
    setSelectedFigures((prev) => {
      if (prev.length === 0) return prev;
      let changed = false;
      const next = prev.map((snap) => {
        if ((snap.entities?.length || 0) > 0) return snap;
        const updated = rehydrateFigureSnapshot(snap, { keyData, budgetData, isSenior });
        if ((updated.entities?.length || 0) > (snap.entities?.length || 0)) {
          changed = true;
        }
        return updated;
      });
      return changed ? next : prev;
    });
  }, [keyData, budgetData, isSenior]);

  // Complete lazy Budget preset once budgetData finishes loading
  useEffect(() => {
    if (!pendingBudgetPreset || !budgetData) return;
    const { anchorSnapshot } = pendingBudgetPreset;
    setPendingBudgetPreset(null);
    const presets = buildQuickComparePresets(anchorSnapshot, {
      performanceData,
      budgetData,
      cashflowData,
      keyData,
      hasBudget,
      isSenior,
      currencySymbol,
      thousandsSeparator,
    });
    const resolved = presets.find((p) => p.id === "vs_budget" && p.targetSnapshot);
    if (resolved?.targetSnapshot) {
      setSelectedFigures([resolved.targetSnapshot, anchorSnapshot]);
      setIsCompareMode(false);
      setIsDrawerOpen(true);
    }
  }, [
    pendingBudgetPreset,
    budgetData,
    performanceData,
    cashflowData,
    keyData,
    hasBudget,
    isSenior,
    currencySymbol,
    thousandsSeparator,
  ]);

  const toggleCompareMode = useCallback(() => {
    setIsCompareMode((prev) => {
      const next = !prev;
      if (next && !keyData && typeof onEnsureKeyData === "function") {
        onEnsureKeyData();
      }
      return next;
    });
  }, [keyData, onEnsureKeyData]);

  const toggleFigure = useCallback(
    (snapshot) => {
      if (!snapshot || !snapshot.id) return;
      if (!keyData && typeof onEnsureKeyData === "function") {
        onEnsureKeyData();
      }
      setSelectedFigures((prev) => {
        const idx = prev.findIndex((f) => f.id === snapshot.id);
        if (idx !== -1) {
          return prev.filter((f) => f.id !== snapshot.id);
        }
        if (prev.length >= MAX_PINNED_FIGURES) {
          return [...prev.slice(1), snapshot];
        }
        return [...prev, snapshot];
      });
    },
    [keyData, onEnsureKeyData]
  );

  const removeFigure = useCallback((id) => {
    setSelectedFigures((prev) => prev.filter((f) => f.id !== id));
  }, []);

  const clearFigures = useCallback(() => {
    setSelectedFigures([]);
    setIsCompareMode(false);
    setIsDrawerOpen(false);
    setPendingBudgetPreset(null);
  }, []);

  const swapPairOrder = useCallback(() => {
    setSelectedFigures((prev) => (prev.length === 2 ? [prev[1], prev[0]] : prev));
  }, []);

  const comparePairImmediately = useCallback(
    (snapA, snapB) => {
      if (!snapA || !snapB) return;
      if (!keyData && typeof onEnsureKeyData === "function") {
        onEnsureKeyData();
      }
      setSelectedFigures([snapA, snapB]);
      setIsCompareMode(false);
      setIsDrawerOpen(true);
    },
    [keyData, onEnsureKeyData]
  );

  const pinAndStartPicking = useCallback(
    (snapA) => {
      if (!snapA) return;
      if (!keyData && typeof onEnsureKeyData === "function") {
        onEnsureKeyData();
      }
      setSelectedFigures((prev) => {
        if (prev.some((f) => f.id === snapA.id)) return prev;
        if (prev.length >= MAX_PINNED_FIGURES) return [...prev.slice(1), snapA];
        return [...prev, snapA];
      });
      setIsCompareMode(true);
      setIsDrawerOpen(false);
    },
    [keyData, onEnsureKeyData]
  );

  const getSelectionOrder = useCallback(
    (id) => {
      if (!id) return 0;
      const idx = selectedFigures.findIndex((f) => f.id === id);
      return idx === -1 ? 0 : idx + 1;
    },
    [selectedFigures]
  );

  const shouldInterceptCellClick = useCallback(
    (e) => Boolean(isCompareMode || e?.shiftKey || e?.metaKey || e?.ctrlKey),
    [isCompareMode]
  );

  const buildPresetsForSnapshot = useCallback(
    (snapshot) =>
      buildQuickComparePresets(snapshot, {
        performanceData,
        budgetData,
        cashflowData,
        keyData,
        hasBudget,
        isSenior,
        currencySymbol,
        thousandsSeparator,
      }),
    [
      performanceData,
      budgetData,
      cashflowData,
      keyData,
      hasBudget,
      isSenior,
      currencySymbol,
      thousandsSeparator,
    ]
  );

  const triggerQuickPreset = useCallback(
    (anchorSnapshot, preset) => {
      if (!anchorSnapshot || !preset) return;
      if (preset.requiresBudgetFetch) {
        setPendingBudgetPreset({ anchorSnapshot });
        if (typeof onEnsureBudget === "function") {
          onEnsureBudget();
        }
        return;
      }
      if (preset.targetSnapshot) {
        comparePairImmediately(preset.targetSnapshot, anchorSnapshot);
      }
    },
    [comparePairImmediately, onEnsureBudget]
  );

  const openCompareDrawer = useCallback(() => {
    if (selectedFigures.length >= 2) {
      setIsDrawerOpen(true);
    }
  }, [selectedFigures.length]);

  const closeCompareDrawer = useCallback(() => {
    setIsDrawerOpen(false);
  }, []);

  const handleAddMoreFromDrawer = useCallback(() => {
    setIsDrawerOpen(false);
    setIsCompareMode(true);
  }, []);

  return (
    <PulseCompareContext.Provider
      value={{
        isCompareMode,
        setIsCompareMode,
        toggleCompareMode,
        selectedFigures,
        isDrawerOpen,
        openCompareDrawer,
        closeCompareDrawer,
        toggleFigure,
        removeFigure,
        clearFigures,
        swapPairOrder,
        comparePairImmediately,
        pinAndStartPicking,
        getSelectionOrder,
        shouldInterceptCellClick,
        buildPresetsForSnapshot,
        triggerQuickPreset,
      }}
    >
      {children}

      {!isDrawerOpen && (
        <PulseCompareBar
          isCompareMode={isCompareMode}
          selectedFigures={selectedFigures}
          currencySymbol={currencySymbol}
          thousandsSeparator={thousandsSeparator}
          isSenior={isSenior}
          loadingBudgetPreset={Boolean(pendingBudgetPreset)}
          onToggleCompareMode={toggleCompareMode}
          onRemoveFigure={removeFigure}
          onClearFigures={clearFigures}
          onOpenDrawer={openCompareDrawer}
        />
      )}

      <PulseCompareDrawer
        isOpen={isDrawerOpen}
        selectedFigures={selectedFigures}
        currencySymbol={currencySymbol}
        thousandsSeparator={thousandsSeparator}
        isSenior={isSenior}
        onClose={closeCompareDrawer}
        onSwapPair={swapPairOrder}
        onRemoveFigure={removeFigure}
        onAddMore={handleAddMoreFromDrawer}
        onClear={clearFigures}
      />
    </PulseCompareContext.Provider>
  );
}

export function usePulseCompare() {
  const ctx = useContext(PulseCompareContext);
  if (!ctx) {
    throw new Error("usePulseCompare must be used inside PulseCompareProvider");
  }
  return ctx;
}

export function usePulseCompareOptional() {
  return useContext(PulseCompareContext);
}
