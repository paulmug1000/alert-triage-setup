import React, { createContext, useContext, useState, useCallback, useMemo } from "react";
import HelpDrawer from "../components/help/HelpDrawer";
import {
  getPortalVisibleCategories,
  getPortalVisibleArticles,
  getPortalContextualArticles,
  getPortalContextLabel,
  searchPortalHelp,
} from "../config/portalHelpContent";

const PortalHelpContext = createContext(null);

export function PortalHelpProvider({
  activeView = "month",
  capabilities = {},
  onSelectView,
  onOpenHelpCentre,
  children,
}) {
  const [drawerOpen, setDrawerOpen] = useState(false);
  const [initialArticleId, setInitialArticleId] = useState("");
  const [initialQuery, setInitialQuery] = useState("");

  const openHelpDrawer = useCallback(({ articleId = "", query = "" } = {}) => {
    setInitialArticleId(articleId || "");
    setInitialQuery(query || "");
    setDrawerOpen(true);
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

  const categories = useMemo(() => getPortalVisibleCategories(capabilities), [capabilities]);
  const articles = useMemo(() => getPortalVisibleArticles(capabilities), [capabilities]);
  const contextualArticles = useMemo(
    () => getPortalContextualArticles(activeView, capabilities),
    [activeView, capabilities]
  );
  const contextLabel = useMemo(() => getPortalContextLabel(activeView), [activeView]);

  const handleSearch = useCallback((q) => searchPortalHelp(q, capabilities), [capabilities]);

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
