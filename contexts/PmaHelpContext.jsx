import React, { createContext, useContext, useState, useEffect, useCallback, useMemo } from "react";
import dynamic from "next/dynamic";

const HelpDrawer = dynamic(() => import("../components/help/HelpDrawer"), { ssr: false });

const PmaHelpContext = createContext(null);

let _pmaHelpContentMod = null;
let _pmaHelpContentPromise = null;
function loadPmaHelpContent_() {
  if (_pmaHelpContentMod) return Promise.resolve(_pmaHelpContentMod);
  if (!_pmaHelpContentPromise) {
    _pmaHelpContentPromise = import("../config/pmaHelpContent")
      .then((mod) => {
        _pmaHelpContentMod = mod;
        return mod;
      })
      .catch((err) => {
        _pmaHelpContentPromise = null;
        throw err;
      });
  }
  return _pmaHelpContentPromise;
}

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
  const [hasOpenedOnce, setHasOpenedOnce] = useState(false);
  const [helpMod, setHelpMod] = useState(() => _pmaHelpContentMod);
  const [initialArticleId, setInitialArticleId] = useState("");
  const [initialQuery, setInitialQuery] = useState("");
  const [adminTechNotes, setAdminTechNotes] = useState(() => (isAdmin && _cachedAdminTechNotes ? _cachedAdminTechNotes : {}));

  useEffect(() => {
    if (!drawerOpen || helpMod) return undefined;
    let active = true;
    loadPmaHelpContent_()
      .then((mod) => {
        if (active) setHelpMod(mod);
      })
      .catch(() => {});
    return () => {
      active = false;
    };
  }, [drawerOpen, helpMod]);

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
    setHasOpenedOnce(true);
    setInitialArticleId(articleId || "");
    setInitialQuery(query || "");
    setDrawerOpen(true);
    if (!_pmaHelpContentMod) {
      loadPmaHelpContent_()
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

  const categories = useMemo(() => (helpMod ? helpMod.getPmaVisibleCategories({ isAdmin }) : []), [helpMod, isAdmin]);
  const articles = useMemo(() => (helpMod ? helpMod.getPmaVisibleArticles({ isAdmin }) : []), [helpMod, isAdmin]);
  const settingsList = useMemo(() => (helpMod ? helpMod.getPmaVisibleSettings({ isAdmin }) : []), [helpMod, isAdmin]);
  const contextualArticles = useMemo(
    () => (helpMod ? helpMod.getPmaContextualArticles(context, { isAdmin }) : []),
    [helpMod, context, isAdmin]
  );
  const contextLabel = useMemo(() => (helpMod ? helpMod.getPmaContextLabel(context) : ""), [helpMod, context]);

  const handleSearch = useCallback(
    (q) => (helpMod ? helpMod.searchPmaHelp(q, { isAdmin }) : { articles: [], settings: [] }),
    [helpMod, isAdmin]
  );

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
      {(drawerOpen || hasOpenedOnce) && (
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
      )}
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
