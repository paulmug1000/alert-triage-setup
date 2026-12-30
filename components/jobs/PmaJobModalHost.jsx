import React, { useState, useEffect, useMemo, useRef, useCallback } from "react";
import { createPortal } from "react-dom";
import dynamic from "next/dynamic";
import { PulseNotesProvider } from "../../contexts/PulseNotesContext";
import { useAuth } from "../../hooks/useAuth";
import { useOptionalAppGlobals } from "../../hooks/useAppGlobals";
import { MODAL_ESCAPE_PRIORITY, useModalEscape } from "../../hooks/useModalEscape";
import { COMMISSION_DOWNSTREAM_CACHE_TYPES } from "../../hooks/useClientCommissions";
import { buildJobDetailModalTarget } from "../../utils/jobItemsHelpers";
import { sanitizeSpreadsheetTerms } from "../../utils/helpers";
import { hydratePortalKeyDataPayload } from "../../utils/portalPayloadCompact";

const PortalJobsModalHost = dynamic(() => import("../portal/PortalJobsView"), {
  loading: () => null,
});

const unwrapJobsPayload = (raw) => {
  if (!raw || typeof raw !== "object") return null;
  if (raw.jobs && typeof raw.jobs === "object") return hydratePortalKeyDataPayload(raw);
  if (raw.data && typeof raw.data === "object" && raw.data.jobs) return hydratePortalKeyDataPayload(raw.data);
  return null;
};

/**
 * Drop-in unified PMA job detail modal host powered by PortalJobsView (`modalOnly`),
 * replacing the legacy `JobDetailModal` across non-Jobs PMA screens.
 */
export default function PmaJobModalHost({
  isOpen = true,
  target = null,
  isAdmin: propIsAdmin,
  onClose = null,
  onJobSaved = null,
  onJobDeleted = null,
  onMarkPullPending = null,
  onViewInJobs = null,
  modalZIndex = 9999,
}) {
  const auth = useAuth();
  const {
    allClientsMap,
    getCachedClientData,
    setCachedClientData,
    getCacheEpoch,
    invalidateCachedClientData,
  } = useOptionalAppGlobals();

  const isReadOnly = Boolean(auth?.user?.isReadOnly);
  const isSysAdmin = Boolean(
    !isReadOnly &&
      (auth?.user?.role === "Admin" || (auth?.user?.isAdmin && auth?.user?.role !== "ClientManager"))
  );
  const isSeniorRestricted = Boolean(
    auth?.user?.isSenior ||
      String(auth?.user?.role || "").toLowerCase().includes("senior")
  );
  const effectiveIsAdmin = propIsAdmin !== undefined ? Boolean(propIsAdmin) : isSysAdmin;

  const matchedTenantClient = useMemo(() => {
    if (!target || !allClientsMap || typeof allClientsMap !== "object") return null;
    const rawId = String(target.clientId || target.client?.clientId || "").trim();
    const rawName = String(
      target.clientName ||
        (target.client && typeof target.client === "object" ? target.client.clientName || target.client.name : "") ||
        ""
    )
      .trim()
      .toLowerCase();
    const values = Object.values(allClientsMap);
    if (rawId) {
      const byId = values.find((c) => c && String(c.clientId || "").trim() === rawId);
      if (byId) return byId;
    }
    if (rawName) {
      return (
        values.find(
          (c) => c && String(c.clientName || c.name || "").trim().toLowerCase() === rawName
        ) || null
      );
    }
    return null;
  }, [target, allClientsMap]);

  const resolvedJobDetailTarget = useMemo(
    () => (target ? buildJobDetailModalTarget(target, matchedTenantClient) : null),
    [target, matchedTenantClient]
  );

  const resolvedClientId = String(
    resolvedJobDetailTarget?.clientId || matchedTenantClient?.clientId || ""
  ).trim();
  const resolvedClientName = String(
    matchedTenantClient?.clientName ||
      matchedTenantClient?.name ||
      resolvedJobDetailTarget?.clientName ||
      target?.clientName ||
      ""
  ).trim();

  const targetKey = useMemo(
    () => ({
      retainerSeriesId: resolvedJobDetailTarget?.retainerSeriesId || "",
      jobUuid: resolvedJobDetailTarget?.jobUuid || "",
      projectCode: resolvedJobDetailTarget?.projectCode || "",
      jobName: resolvedJobDetailTarget?.jobName || "",
      rowNum: resolvedJobDetailTarget?.rowNum ?? "",
      tabName: resolvedJobDetailTarget?.tabName || "Confirmed",
      clientId: resolvedClientId,
    }),
    [resolvedJobDetailTarget, resolvedClientId]
  );

  const externalTarget = useMemo(() => {
    if (!isOpen || !resolvedJobDetailTarget || !resolvedClientId) return null;
    const rawCode = String(targetKey.projectCode || "").trim();
    const cleanCode = ["-", "n/a", "none"].includes(rawCode.toLowerCase()) ? "" : rawCode;
    const stageNorm = String(targetKey.tabName || "Confirmed").toLowerCase().includes("pipe")
      ? "Pipeline"
      : "Confirmed";
    const requestKey = [
      resolvedClientId,
      targetKey.retainerSeriesId,
      targetKey.jobUuid,
      cleanCode,
      stageNorm,
      targetKey.rowNum,
      targetKey.jobName,
    ].join("|");
    return {
      requestKey,
      retainerSeriesId: targetKey.retainerSeriesId || null,
      jobId: targetKey.jobUuid || null,
      jobUuid: targetKey.jobUuid || null,
      projectCode: cleanCode,
      customerName:
        resolvedJobDetailTarget.endClientName ||
        resolvedJobDetailTarget.client ||
        (target?.clientName && resolvedClientName && target.clientName.trim().toLowerCase() !== resolvedClientName.toLowerCase() ? target.clientName : ""),
      endClientName:
        resolvedJobDetailTarget.endClientName ||
        resolvedJobDetailTarget.client ||
        (target?.clientName && resolvedClientName && target.clientName.trim().toLowerCase() !== resolvedClientName.toLowerCase() ? target.clientName : ""),
      jobName: targetKey.jobName || "",
      rawJobName: targetKey.jobName || "",
      stage: stageNorm,
      tabName: stageNorm,
      rowNum: targetKey.rowNum || null,
    };
  }, [isOpen, resolvedJobDetailTarget, resolvedClientId, resolvedClientName, target?.clientName, targetKey]);

  const [jobsKeyData, setJobsKeyData] = useState(null);
  const [loading, setLoading] = useState(false);
  const [loadError, setLoadError] = useState(null);
  const latestReqIdRef = useRef(0);
  const didMutateRef = useRef(false);
  const commissionsSavedRef = useRef(false);
  const jobsKeyDataRef = useRef(null);
  jobsKeyDataRef.current = jobsKeyData;
  const loadErrorRef = useRef(null);
  loadErrorRef.current = loadError;

  const formatErrorForRole = useCallback(
    (msg) => {
      const text = String(msg || "Unable to load job details.");
      return effectiveIsAdmin && isSysAdmin ? text : sanitizeSpreadsheetTerms(text);
    },
    [effectiveIsAdmin, isSysAdmin]
  );

  const loadModalJobs = useCallback(
    async (bypassCache = false, silent = false) => {
      if (!isOpen || !resolvedClientId) return;
      const reqId = ++latestReqIdRef.current;

      if (!bypassCache && typeof getCachedClientData === "function") {
        const primary = getCachedClientData(resolvedClientId, "jobs_All");
        const primaryPayload = unwrapJobsPayload(primary?.data);
        const portalCached = !primaryPayload
          ? getCachedClientData(resolvedClientId, "portal_key_data")
          : null;
        const cachedPayload = primaryPayload || unwrapJobsPayload(portalCached?.data);
        const isStale = primaryPayload ? Boolean(primary?.isStale) : Boolean(portalCached?.isStale);
        if (
          cachedPayload?.jobs &&
          (cachedPayload._jobsOnlyV || cachedPayload.formOptions || cachedPayload.clientInfo)
        ) {
          setLoadError(null);
          setJobsKeyData(cachedPayload);
          setLoading(false);
          if (!isStale) return;
        }
      }

      if (!silent) {
        setLoading(true);
      }
      setLoadError(null);
      const fetchEpoch = typeof getCacheEpoch === "function" ? getCacheEpoch() : null;

      try {
        const res = await fetch(
          `/api/portal/key-data?clientId=${encodeURIComponent(resolvedClientId)}${
            resolvedClientName ? `&clientName=${encodeURIComponent(resolvedClientName)}` : ""
          }&type=jobs${bypassCache ? `&bypassCache=true&_t=${Date.now()}` : ""}`
        );
        const rawText = await res.text();
        let d;
        try {
          d = JSON.parse(rawText);
        } catch {
          throw new Error(`Request timed out or returned status ${res.status}. Please retry.`);
        }
        if (!res.ok || d?.success === false) {
          throw new Error(d?.error || `Failed to load jobs (HTTP ${res.status}).`);
        }
        const payload = unwrapJobsPayload(d);
        if (!payload?.jobs) {
          throw new Error("Invalid jobs payload returned by server. Please retry.");
        }
        if (latestReqIdRef.current !== reqId) return;
        if (typeof setCachedClientData === "function") {
          setCachedClientData(resolvedClientId, "jobs_All", payload, fetchEpoch);
        }
        setJobsKeyData(payload);
        setLoadError(null);
      } catch (err) {
        if (latestReqIdRef.current !== reqId) return;
        setLoadError(formatErrorForRole(err?.message || "Failed to load job details."));
      } finally {
        if (latestReqIdRef.current === reqId) {
          setLoading(false);
        }
      }
    },
    [
      isOpen,
      resolvedClientId,
      resolvedClientName,
      getCachedClientData,
      setCachedClientData,
      getCacheEpoch,
      formatErrorForRole,
    ]
  );

  useEffect(() => {
    if (!isOpen || !target || typeof document === "undefined") return;
    const active = document.activeElement;
    if (
      active instanceof HTMLElement &&
      /^(INPUT|TEXTAREA|SELECT)$/i.test(String(active.tagName || "")) &&
      !active.closest?.(".portal-job-modal-overlay") &&
      typeof active.blur === "function"
    ) {
      active.blur();
    }
  }, [isOpen, target]);

  useEffect(() => {
    didMutateRef.current = false;
    commissionsSavedRef.current = false;
    if (!isOpen || !target || !resolvedClientId) {
      setJobsKeyData(null);
      setLoading(false);
      setLoadError(null);
      return;
    }
    setJobsKeyData(null);
    loadModalJobs(false, false);
  }, [
    isOpen,
    resolvedClientId,
    target,
    targetKey.retainerSeriesId,
    targetKey.jobUuid,
    targetKey.rowNum,
    targetKey.jobName,
    targetKey.tabName,
    loadModalJobs,
  ]);

  const handleClose = useCallback(() => {
    onClose?.(didMutateRef.current, { commissionsSaved: commissionsSavedRef.current });
  }, [onClose]);

  const handleRefreshOrMutated = useCallback(() => {
    if (!resolvedClientId) return;
    if (!jobsKeyDataRef.current || loadErrorRef.current) {
      loadModalJobs(true, false);
      return;
    }
    if (isReadOnly) return;
    didMutateRef.current = true;
    invalidateCachedClientData?.(resolvedClientId);
    onMarkPullPending?.({
      clientId: resolvedClientId,
      clientName: resolvedClientName,
    });
    loadModalJobs(true, true);
    onJobSaved?.({ saved: true });
  }, [
    resolvedClientId,
    resolvedClientName,
    isReadOnly,
    invalidateCachedClientData,
    onMarkPullPending,
    loadModalJobs,
    onJobSaved,
  ]);

  const handleCommissionsChanged = useCallback(
    (savedPayload) => {
      if (!resolvedClientId || isReadOnly) return;
      commissionsSavedRef.current = true;
      invalidateCachedClientData?.(resolvedClientId, COMMISSION_DOWNSTREAM_CACHE_TYPES);
      loadModalJobs(true, true);
      onJobSaved?.({
        commissionsOnly: true,
        commissionsSaved: true,
        commissionsPayload: savedPayload || null,
      });
    },
    [resolvedClientId, isReadOnly, invalidateCachedClientData, loadModalJobs, onJobSaved]
  );

  const handleJobDeleted = useCallback(() => {
    if (isReadOnly) return;
    didMutateRef.current = true;
    onJobDeleted?.();
  }, [isReadOnly, onJobDeleted]);

  const showMissingClientError = Boolean(isOpen && target && !resolvedClientId);
  useModalEscape(showMissingClientError, handleClose, {
    priority: MODAL_ESCAPE_PRIORITY.MODAL,
  });

  if (!isOpen || !target) return null;

  const missingClientName =
    resolvedClientName ||
    target?.endClientName ||
    (typeof target?.client === "string" ? target.client : "") ||
    "this client";
  const missingClientMessage = isSysAdmin
    ? `Client spreadsheet not found for "${missingClientName}".`
    : `Client record not found for "${missingClientName}".`;

  const currencySymbol =
    jobsKeyData?.currencySymbol ||
    jobsKeyData?.clientInfo?.currencySymbol ||
    matchedTenantClient?.currencySymbol ||
    "£";
  const thousandsSeparator =
    jobsKeyData?.thousandsSeparator ||
    jobsKeyData?.clientInfo?.thousandsSeparator ||
    matchedTenantClient?.thousandsSeparator ||
    (currencySymbol === "EUR" || currencySymbol === "€" ? "." : ",");
  const rawMode =
    jobsKeyData?.mode || jobsKeyData?.clientInfo?.mode || matchedTenantClient?.mode || "Revenue";
  const rawDirectCostsMode =
    jobsKeyData?.directCostsMode ||
    jobsKeyData?.jobs?.directCostsMode ||
    matchedTenantClient?.directCostsMode ||
    "";
  const isPassThroughClient = Boolean(
    rawMode === "Income" ||
      String(rawDirectCostsMode).toLowerCase().includes("pass") ||
      jobsKeyData?.clientInfo?.outgoingsMode === "passthrough" ||
      matchedTenantClient?.outgoingsMode === "passthrough"
  );

  const content = showMissingClientError ? (
    <div
      role="dialog"
      aria-modal="true"
      aria-label="Unable to open job details"
      onClick={(e) => {
        if (e.target === e.currentTarget) handleClose();
      }}
      style={{
        position: "fixed",
        inset: 0,
        zIndex: modalZIndex,
        background: "rgba(15, 23, 42, 0.52)",
        display: "flex",
        alignItems: "center",
        justifyContent: "center",
        padding: "calc(16px + env(safe-area-inset-top, 0px)) calc(16px + env(safe-area-inset-right, 0px)) calc(16px + env(safe-area-inset-bottom, 0px)) calc(16px + env(safe-area-inset-left, 0px))", boxSizing: "border-box",
      }}
    >
      <div
        style={{
          background: "#ffffff",
          borderRadius: "10px",
          padding: "20px 24px",
          maxWidth: "440px",
          width: "100%",
          boxShadow: "0 20px 40px rgba(15, 23, 42, 0.25)",
          border: "1px solid #fecaca",
          color: "#991b1b",
        }}
      >
        <h4 style={{ margin: "0 0 8px 0", fontSize: "var(--pma-text-lg, 15px)", fontWeight: 700 }}>
          Unable to open job details
        </h4>
        <p style={{ margin: "0 0 14px 0", fontSize: "var(--pma-text-base, 13px)", color: "#475569", lineHeight: 1.45 }}>
          {missingClientMessage}
        </p>
        <div style={{ display: "flex", justifyContent: "flex-end" }}>
          <button
            type="button"
            onClick={handleClose}
            style={{
              padding: "6px 14px",
              borderRadius: "6px",
              border: "none",
              background: "#0047AB",
              color: "#ffffff",
              fontSize: "var(--pma-text-sm, 12.5px)",
              fontWeight: 600,
              cursor: "pointer",
            }}
          >
            Close
          </button>
        </div>
      </div>
    </div>
  ) : (
    <PulseNotesProvider
      clientId={resolvedClientId}
      clientName={resolvedClientName}
      user={auth?.user}
      isReadOnly={isReadOnly}
    >
      <PortalJobsModalHost
        key={`pmaJobModal:${resolvedClientId}`}
        modalOnly={true}
        embedded={true}
        syncUrl={false}
        showKpis={false}
        surface="pma"
        user={auth?.user}
        isAdmin={effectiveIsAdmin}
        isSysAdmin={isSysAdmin}
        isReadOnly={isReadOnly}
        isSeniorRestricted={isSeniorRestricted}
        isPassThroughMode={isPassThroughClient}
        commissionsEnabled={Boolean(jobsKeyData?.commissionsEnabled)}
        clientId={resolvedClientId}
        clientName={resolvedClientName}
        data={jobsKeyData}
        currencySymbol={currencySymbol}
        thousandsSeparator={thousandsSeparator}
        isLoading={loading}
        error={loadError}
        externalOpenJobTarget={externalTarget}
        onCloseExternalJobModal={handleClose}
        modalZIndex={modalZIndex}
        onRefresh={handleRefreshOrMutated}
        onAfterCrmSync={handleRefreshOrMutated}
        onCommissionsChanged={handleCommissionsChanged}
        onJobDeleted={handleJobDeleted}
        onViewInJobs={onViewInJobs}
        getViewInJobsHref={
          typeof onViewInJobs === "function"
            ? () =>
                `/pma?nav=jobs${
                  resolvedClientName ? `&client=${encodeURIComponent(resolvedClientName)}` : ""
                }`
            : null
        }
      />
    </PulseNotesProvider>
  );

  if (typeof document !== "undefined" && document.body) {
    return createPortal(content, document.body);
  }
  return content;
}
