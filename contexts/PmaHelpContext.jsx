import React, { createContext, useContext, useState, useEffect, useCallback, useMemo } from "react";
import HelpDrawer from "../components/help/HelpDrawer";
import {
  getPmaVisibleCategories,
  getPmaVisibleArticles,
  getPmaContextualArticles,
  getPmaContextLabel,
  getPmaVisibleSettings,
  searchPmaHelp,
} from "../config/pmaHelpContent";

const PmaHelpContext = createContext(null);

let _cachedAdminTechNotes = null;
let _adminTechNotesPromise = null;
const ADMIN_NOTES_PAYLOAD_KEY = "masterSheet" + "SettingNotes";

export function PmaHelpProvider({
  isAdmin = false,
  context = {},
  onOpenHelpCentre,
  onJumpToSetting,
  children,
}) {
  const [drawerOpen, setDrawerOpen] = useState(false);
  const [initialArticleId, setInitialArticleId] = useState("");
  const [initialQuery, setInitialQuery] = useState("");
  const [adminTechNotes, setAdminTechNotes] = useState(() => (isAdmin && _cachedAdminTechNotes ? _cachedAdminTechNotes : {}));

  useEffect(() => {
    if (!isAdmin) {
      _cachedAdminTechNotes = null;
      _adminTechNotesPromise = null;
      setAdminTechNotes({});
      return undefined;
    }
    if (_cachedAdminTechNotes) {
      setAdminTechNotes(_cachedAdminTechNotes);
      return undefined;
    }
    let active = true;
    if (!_adminTechNotesPromise) {
      _adminTechNotesPromise = fetch("/api/client-settings?mode=admin_setting_notes")
        .then((res) => (res.ok ? res.json() : null))
        .then((data) => {
          const payload = data?.success ? data?.[ADMIN_NOTES_PAYLOAD_KEY] : null;
          if (payload && typeof payload === "object") {
            _cachedAdminTechNotes = payload;
            return payload;
          }
          return {};
        })
        .catch(() => ({}))
        .finally(() => {
          _adminTechNotesPromise = null;
        });
    }
    _adminTechNotesPromise.then((notesMap) => {
      if (active && notesMap && Object.keys(notesMap).length > 0) {
        setAdminTechNotes(notesMap);
      }
    });
    return () => {
      active = false;
    };
  }, [isAdmin]);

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
      onOpenHelpCentre?.(articleId, categoryId);
    },
    [onOpenHelpCentre]
  );

  const jumpToSetting = useCallback(
    (settingId, section, settingsMode = "client") => {
      setDrawerOpen(false);
      onJumpToSetting?.(settingId, section, settingsMode);
    },
    [onJumpToSetting]
  );

  const getAdminTechnicalNotes = useCallback(
    (noteKey) => {
      if (!isAdmin || !noteKey || !adminTechNotes) return [];
      const notes = adminTechNotes[noteKey];
      return Array.isArray(notes) ? notes : [];
    },
    [isAdmin, adminTechNotes]
  );

  const categories = useMemo(() => getPmaVisibleCategories({ isAdmin }), [isAdmin]);
  const articles = useMemo(() => getPmaVisibleArticles({ isAdmin }), [isAdmin]);
  const settingsList = useMemo(() => getPmaVisibleSettings({ isAdmin }), [isAdmin]);
  const contextualArticles = useMemo(() => getPmaContextualArticles(context, { isAdmin }), [context, isAdmin]);
  const contextLabel = useMemo(() => getPmaContextLabel(context), [context]);

  const handleSearch = useCallback((q) => searchPmaHelp(q, { isAdmin }), [isAdmin]);

  const value = useMemo(
    () => ({
      isAdmin,
      isOpen: drawerOpen,
      openHelpDrawer,
      closeHelpDrawer,
      openHelpCentre,
      jumpToSetting,
      getAdminTechnicalNotes,
    }),
    [isAdmin, drawerOpen, openHelpDrawer, closeHelpDrawer, openHelpCentre, jumpToSetting, getAdminTechnicalNotes]
  );

  return (
    <PmaHelpContext.Provider value={value}>
      {children}
      <HelpDrawer
        isOpen={drawerOpen}
        onClose={closeHelpDrawer}
        scope="pma"
        contextLabel={contextLabel}
        contextualArticles={contextualArticles}
        categories={categories}
        articles={articles}
        settingsList={settingsList}
        searchFn={handleSearch}
        initialArticleId={initialArticleId}
        initialQuery={initialQuery}
        isAdmin={isAdmin}
        getAdminTechnicalNotes={getAdminTechnicalNotes}
        onOpenFullCentre={onOpenHelpCentre ? openHelpCentre : null}
        onJumpToSetting={onJumpToSetting ? jumpToSetting : null}
        onNavigateView={undefined}
      />
    </PmaHelpContext.Provider>
  );
}

const NOOP_PMA_HELP = {
  isAdmin: false,
  isOpen: false,
  openHelpDrawer: () => {},
  closeHelpDrawer: () => {},
  openHelpCentre: () => {},
  jumpToSetting: () => {},
  getAdminTechnicalNotes: () => [],
};

export function usePmaHelp() {
  return useContext(PmaHelpContext) || NOOP_PMA_HELP;
}
