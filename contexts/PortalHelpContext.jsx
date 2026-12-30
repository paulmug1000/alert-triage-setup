import React, { createContext, useContext, useState, useEffect, useCallback, useMemo } from "react";
import dynamic from "next/dynamic";

const HelpDrawer = dynamic(() => import("../components/help/HelpDrawer"), { ssr: false });

const PortalHelpContext = createContext(null);

let _portalHelpContentMod = null;
let _portalHelpContentPromise = null;
function loadPortalHelpContent_() {
  if (_portalHelpContentMod) return Promise.resolve(_portalHelpContentMod);
  if (!_portalHelpContentPromise) {
    _portalHelpContentPromise = import("../config/portalHelpContent")
      .then((mod) => {
        _portalHelpContentMod = mod;
        return mod;
      })
      .catch((err) => {
        _portalHelpContentPromise = null;
        throw err;
      });
  }
  return _portalHelpContentPromise;
}

export function PortalHelpProvider({
  activeView = "month",
  capabilities = {},
  onSelectView,
  onOpenHelpCentre,
  children,
}) {
  const [drawerOpen, setDrawerOpen] = useState(false);
  const [hasOpenedOnce, setHasOpenedOnce] = useState(false);
  const [helpMod, setHelpMod] = useState(() => _portalHelpContentMod);
  const [initialArticleId, setInitialArticleId] = useState("");
  const [initialQuery, setInitialQuery] = useState("");

  useEffect(() => {
    if (!drawerOpen || helpMod) return undefined;
    let active = true;
    loadPortalHelpContent_()
      .then((mod) => {
        if (active) setHelpMod(mod);
      })
      .catch(() => {});
    return () => {
      active = false;
    };
  }, [drawerOpen, helpMod]);

  const openHelpDrawer = useCallback(({ articleId = "", query = "" } = {}) => {
    setHasOpenedOnce(true);
    setInitialArticleId(articleId || "");
    setInitialQuery(query || "");
    setDrawerOpen(true);
    if (!_portalHelpContentMod) {
      loadPortalHelpContent_()
        .then((mod) => setHelpMod(mod))
        .catch(() => {});
    }
  }, []);

  const closeHelpDrawer = useCallback(() => {
    setDrawerOpen(false);
  }, []);

  const openHelpCentre = useCallback(
    (articleId = "", categoryId = "") => {
      setDrawerOpen(false);
      if (typeof onOpenHelpCentre === "function") {
        onOpenHelpCentre(articleId, categoryId);
        return;
      }
      onSelectView?.("help");
    },
    [onOpenHelpCentre, onSelectView]
  );

  const categories = useMemo(
    () => (helpMod ? helpMod.getPortalVisibleCategories(capabilities) : []),
    [helpMod, capabilities]
  );
  const articles = useMemo(
    () => (helpMod ? helpMod.getPortalVisibleArticles(capabilities) : []),
    [helpMod, capabilities]
  );
  const contextualArticles = useMemo(
    () => (helpMod ? helpMod.getPortalContextualArticles(activeView, capabilities) : []),
    [helpMod, activeView, capabilities]
  );
  const contextLabel = useMemo(
    () => (helpMod ? helpMod.getPortalContextLabel(activeView) : ""),
    [helpMod, activeView]
  );

  const handleSearch = useCallback(
    (q) => (helpMod ? helpMod.searchPortalHelp(q, capabilities) : { articles: [], settings: [] }),
    [helpMod, capabilities]
  );

  const value = useMemo(
    () => ({
      capabilities,
      isOpen: drawerOpen,
      openHelpDrawer,
      closeHelpDrawer,
      openHelpCentre,
    }),
    [capabilities, drawerOpen, openHelpDrawer, closeHelpDrawer, openHelpCentre]
  );

  return (
    <PortalHelpContext.Provider value={value}>
      {children}
      {(drawerOpen || hasOpenedOnce) && (
        <HelpDrawer
          isOpen={drawerOpen}
          onClose={closeHelpDrawer}
          scope="portal"
          contextLabel={contextLabel}
          contextualArticles={contextualArticles}
          categories={categories}
          articles={articles}
          settingsList={[]}
          searchFn={handleSearch}
          initialArticleId={initialArticleId}
          initialQuery={initialQuery}
          isAdmin={false}
          onOpenFullCentre={(onOpenHelpCentre || onSelectView) ? openHelpCentre : null}
          onJumpToSetting={undefined}
          onNavigateView={onSelectView || null}
        />
      )}
    </PortalHelpContext.Provider>
  );
}

const NOOP_PORTAL_HELP = {
  capabilities: {},
  isOpen: false,
  openHelpDrawer: () => {},
  closeHelpDrawer: () => {},
  openHelpCentre: () => {},
};

export function usePortalHelp() {
  return useContext(PortalHelpContext) || NOOP_PORTAL_HELP;
}
