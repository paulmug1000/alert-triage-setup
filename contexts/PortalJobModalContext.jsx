import React, { createContext, useContext, useMemo } from "react";

const NOOP_PORTAL_JOB_MODAL = Object.freeze({
  openJobModal: null,
  buildViewInJobsHref: null,
});

const PortalJobModalContext = createContext(NOOP_PORTAL_JOB_MODAL);

export function PortalJobModalProvider({
  openJobModal = null,
  buildViewInJobsHref = null,
  children,
}) {
  const value = useMemo(
    () => ({
      openJobModal: typeof openJobModal === "function" ? openJobModal : null,
      buildViewInJobsHref: typeof buildViewInJobsHref === "function" ? buildViewInJobsHref : null,
    }),
    [openJobModal, buildViewInJobsHref]
  );

  return (
    <PortalJobModalContext.Provider value={value}>
      {children}
    </PortalJobModalContext.Provider>
  );
}

export function usePortalJobModal() {
  return useContext(PortalJobModalContext) || NOOP_PORTAL_JOB_MODAL;
}
