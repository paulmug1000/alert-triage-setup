import React, {
  createContext,
  useContext,
  useState,
  useEffect,
  useCallback,
  useRef,
  useMemo,
} from "react";
import dynamic from "next/dynamic";

const PulseCompareBar = dynamic(() => import("../components/portal/PulseCompareBar"), { ssr: false });
const PulseCompareDrawer = dynamic(() => import("../components/portal/PulseCompareDrawer"), { ssr: false });

let _figCompMod = null;
let _figCompPromise = null;
function loadFigCompMod_() {
  if (_figCompMod) return Promise.resolve(_figCompMod);
  if (!_figCompPromise) {
    _figCompPromise = import("../services/figureComparisonHelper")
      .then((m) => {
        _figCompMod = m;
        return m;
      })
      .catch((err) => {
        _figCompPromise = null;
        throw err;
      });
  }
  return _figCompPromise;
}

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
  const [figCompMod, setFigCompMod] = useState(() => _figCompMod);

  const clientScopeKey = `${clientName}::${clientId}`;
  const prevClientScopeRef = useRef(clientScopeKey);
  const selectedFiguresRef = useRef(selectedFigures);
  selectedFiguresRef.current = selectedFigures;

  const dragStateRef = useRef({
    active: false,
    mode: "add",
    startId: null,
    movedCrossCell: false,
    visitedIds: new Set(),
    justHandledId: null,
    suppressUntil: 0,
  });

  // Strict cross-tenant reset whenever switching clients
  useEffect(() => {
    if (prevClientScopeRef.current !== clientScopeKey) {
      prevClientScopeRef.current = clientScopeKey;
      dragStateRef.current.active = false;
      dragStateRef.current.movedCrossCell = false;
      dragStateRef.current.justHandledId = null;
      setSelectedFigures([]);
      setIsCompareMode(false);
      setIsDrawerOpen(false);
      setPendingBudgetPreset(null);
    }
  }, [clientScopeKey]);

  const clearFigures = useCallback(() => {
    dragStateRef.current.active = false;
    dragStateRef.current.movedCrossCell = false;
    dragStateRef.current.justHandledId = null;
    setSelectedFigures([]);
    setIsCompareMode(false);
    setIsDrawerOpen(false);
    setPendingBudgetPreset(null);
  }, []);

  // Escape key cancels compare mode / clears selection completely when no modal/popover is open
  useEffect(() => {
    if (isDrawerOpen || (!isCompareMode && selectedFigures.length === 0 && !pendingBudgetPreset)) {
      return undefined;
    }
    const onKeyDown = (e) => {
      if (e.key !== "Escape") return;
      if (typeof document !== "undefined" && document.querySelector('.deep-dive-box, [role="dialog"]')) {
        return;
      }
      e.preventDefault();
      clearFigures();
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [isCompareMode, isDrawerOpen, selectedFigures.length, pendingBudgetPreset, clearFigures]);

  // Global mouseup / blur / post-drag click suppression while compare mode is active
  useEffect(() => {
    if (!isCompareMode) {
      dragStateRef.current.active = false;
      return undefined;
    }
    const endDrag = () => {
      if (dragStateRef.current.active) {
        dragStateRef.current.active = false;
        dragStateRef.current.suppressUntil = Date.now() + 180;
      }
    };
    const onCaptureClick = (e) => {
      if (dragStateRef.current.movedCrossCell && Date.now() < dragStateRef.current.suppressUntil) {
        e.stopPropagation();
        e.preventDefault();
        dragStateRef.current.movedCrossCell = false;
      }
    };
    window.addEventListener("mouseup", endDrag, true);
    window.addEventListener("blur", endDrag);
    window.addEventListener("click", onCaptureClick, true);
    return () => {
      window.removeEventListener("mouseup", endDrag, true);
      window.removeEventListener("blur", endDrag);
      window.removeEventListener("click", onCaptureClick, true);
    };
  }, [isCompareMode]);

  // Rehydrate pinned snapshots whenever keyData or budgetData arrives
  useEffect(() => {
    if (!keyData && !budgetData) return;
    if (!figCompMod) return;
    setSelectedFigures((prev) => {
      if (prev.length === 0) return prev;
      let changed = false;
      const next = prev.map((snap) => {
        const needsTimelineHydration = Boolean(
          keyData &&
            snap.cashBridgeTimeline?.months?.some((m) =>
              (m.lines || []).some((l) => l.ddType && (!l.entities || l.entities.length === 0))
            )
        );
        if ((snap.entities?.length || 0) > 0 && !needsTimelineHydration) return snap;
        const updated = figCompMod.rehydrateFigureSnapshot(snap, { keyData, budgetData, isSenior });
        if (
          (updated.entities?.length || 0) > (snap.entities?.length || 0) ||
          (needsTimelineHydration && updated.cashBridgeTimeline !== snap.cashBridgeTimeline)
        ) {
          changed = true;
        }
        return updated;
      });
      return changed ? next : prev;
    });
  }, [figCompMod, keyData, budgetData, isSenior]);

  // Complete lazy Budget preset once budgetData finishes loading
  useEffect(() => {
    if (!pendingBudgetPreset || !budgetData || !figCompMod) return;
    const { anchorSnapshot } = pendingBudgetPreset;
    setPendingBudgetPreset(null);
    const presets = figCompMod.buildQuickComparePresets(anchorSnapshot, {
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
    figCompMod,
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

  const isComparisonActive = Boolean(
    isCompareMode || selectedFigures.length > 0 || isDrawerOpen || pendingBudgetPreset
  );

  useEffect(() => {
    if (!isComparisonActive || figCompMod) return undefined;
    let active = true;
    loadFigCompMod_()
      .then((m) => {
        if (active) setFigCompMod(m);
      })
      .catch(() => {});
    return () => {
      active = false;
    };
  }, [isComparisonActive, figCompMod]);

  const toggleCompareMode = useCallback(() => {
    setIsCompareMode((prev) => {
      const next = !prev;
      if (next && !keyData && typeof onEnsureKeyData === "function") {
        onEnsureKeyData();
      }
      return next;
    });
  }, [keyData, onEnsureKeyData]);

  const handleToolbarCompareClick = useCallback(() => {
    if (
      isCompareMode ||
      selectedFiguresRef.current.length > 0 ||
      isDrawerOpen ||
      pendingBudgetPreset
    ) {
      clearFigures();
      return;
    }
    setIsCompareMode(true);
    if (!keyData && typeof onEnsureKeyData === "function") {
      onEnsureKeyData();
    }
  }, [isCompareMode, isDrawerOpen, pendingBudgetPreset, clearFigures, keyData, onEnsureKeyData]);

  const toggleFigure = useCallback(
    (snapshot) => {
      if (!snapshot || !snapshot.id) return;
      if (
        dragStateRef.current.justHandledId === snapshot.id &&
        Date.now() < dragStateRef.current.suppressUntil
      ) {
        dragStateRef.current.justHandledId = null;
        return;
      }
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

  const handleCompareMouseDown = useCallback(
    (e, snapshot) => {
      if (!isCompareMode || !snapshot || !snapshot.id || e?.button !== 0) return;
      e.preventDefault();
      e.stopPropagation();
      if (!keyData && typeof onEnsureKeyData === "function") {
        onEnsureKeyData();
      }
      const alreadySelected = selectedFiguresRef.current.some((f) => f.id === snapshot.id);
      const mode = alreadySelected ? "remove" : "add";
      dragStateRef.current = {
        active: true,
        mode,
        startId: snapshot.id,
        movedCrossCell: false,
        visitedIds: new Set([snapshot.id]),
        justHandledId: snapshot.id,
        suppressUntil: Date.now() + 800,
      };
      setSelectedFigures((prev) => {
        if (mode === "remove") {
          return prev.filter((f) => f.id !== snapshot.id);
        }
        if (prev.some((f) => f.id === snapshot.id)) return prev;
        if (prev.length >= MAX_PINNED_FIGURES) return prev;
        return [...prev, snapshot];
      });
    },
    [isCompareMode, keyData, onEnsureKeyData]
  );

  const handleCompareMouseEnter = useCallback(
    (e, snapshot) => {
      const ds = dragStateRef.current;
      if (!isCompareMode || !ds.active || !snapshot || !snapshot.id) return;
      if (typeof e?.buttons === "number" && (e.buttons & 1) === 0) {
        ds.active = false;
        return;
      }
      if (snapshot.id !== ds.startId) {
        ds.movedCrossCell = true;
      }
      if (ds.visitedIds.has(snapshot.id)) return;
      ds.visitedIds.add(snapshot.id);
      ds.justHandledId = snapshot.id;
      ds.suppressUntil = Date.now() + 400;
      const mode = ds.mode;
      setSelectedFigures((prev) => {
        if (mode === "remove") {
          return prev.filter((f) => f.id !== snapshot.id);
        }
        if (prev.some((f) => f.id === snapshot.id)) return prev;
        if (prev.length >= MAX_PINNED_FIGURES) return prev;
        return [...prev, snapshot];
      });
    },
    [isCompareMode]
  );

  const removeFigure = useCallback((id) => {
    setSelectedFigures((prev) => prev.filter((f) => f.id !== id));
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
    (snapshot) => {
      if (!figCompMod) {
        if (!_figCompMod && typeof queueMicrotask === "function") {
          queueMicrotask(() => {
            loadFigCompMod_()
              .then((m) => setFigCompMod(m))
              .catch(() => {});
          });
        }
        return [];
      }
      return figCompMod.buildQuickComparePresets(snapshot, {
        performanceData,
        budgetData,
        cashflowData,
        keyData,
        hasBudget,
        isSenior,
        currencySymbol,
        thousandsSeparator,
      });
    },
    [
      figCompMod,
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

  const contextValue = useMemo(
    () => ({
      isCompareMode,
      isComparisonActive,
      setIsCompareMode,
      toggleCompareMode,
      handleToolbarCompareClick,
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
      handleCompareMouseDown,
      handleCompareMouseEnter,
      buildPresetsForSnapshot,
      triggerQuickPreset,
    }),
    [
      isCompareMode,
      isComparisonActive,
      toggleCompareMode,
      handleToolbarCompareClick,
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
      handleCompareMouseDown,
      handleCompareMouseEnter,
      buildPresetsForSnapshot,
      triggerQuickPreset,
    ]
  );

  return (
    <PulseCompareContext.Provider value={contextValue}>
      {children}

      {!isDrawerOpen && (isCompareMode || selectedFigures.length > 0 || Boolean(pendingBudgetPreset)) && (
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

      {isDrawerOpen && (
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
      )}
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
