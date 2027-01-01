import React, { useState, useEffect, useCallback, useMemo, useRef } from "react";
import UnassignedItemsModal from "./UnassignedItemsModal";
import PortalInvoiceDetailModal from "../portal/PortalInvoiceDetailModal";
import PortalDirectCostDetailModal from "../portal/PortalDirectCostDetailModal";
import InvoicesNewJobModal from "../InvoicesNewJobModal";
import PmaJobModalHost from "../jobs/PmaJobModalHost";
import { PulseNotesProvider } from "../../contexts/PulseNotesContext";
import { useAppGlobals } from "../../hooks/useAppGlobals";
import { useAuth } from "../../hooks/useAuth";
import { hydratePortalInvoicesPayload, hydratePortalDirectCostsPayload } from "../../utils/portalPayloadCompact";

/**
 * Lightweight host mounted from the Alerts screen when clicking "Assign invoices",
 * "Assign contractor costs", or "Assign pass-through costs".
 * Pauses background preloadClientData queue ticks while open and fetches ONLY the single
 * relevant endpoint (zero full-page tables, zero Pulse toolbar icons, zero backdrop blur).
 */
export default function AlertUnassignedModalHost({
  mode = "contractors", // "invoices" | "contractors" | "passthrough"
  client = null,
  isAdmin = false,
  onClose,
}) {
  const auth = useAuth();
  const isReadOnly = Boolean(auth?.user?.isReadOnly);
  const isSysAdmin = Boolean(!isReadOnly && (isAdmin || auth?.user?.isAdmin || auth?.user?.role === "Admin"));
  const {
    getCachedClientData,
    setCachedClientData,
    invalidateCachedClientData,
    getInFlightPrefetch,
    resolveClientCacheKey,
    pauseBackgroundPreload,
    resumeBackgroundPreload,
  } = useAppGlobals();

  const clientId = resolveClientCacheKey ? resolveClientCacheKey(client) : String(client?.clientId || "").trim();
  const clientName = String(client?.clientName || "").trim();
  const cacheType = mode === "invoices" ? "portal_invoices" : "portal_direct_costs";

  const [payload, setPayload] = useState(() => {
    if (!clientId) return null;
    const cached = getCachedClientData?.(clientId, cacheType);
    const raw = cached?.data;
    if (!raw) return null;
    return raw?.data && typeof raw.data === "object" && (Array.isArray(raw.data.items) || Array.isArray(raw.data.invoices))
      ? raw.data
      : raw;
  });
  const [loading, setLoading] = useState(!payload);
  const [detailRef, setDetailRef] = useState(null);
  const [newJobModalInv, setNewJobModalInv] = useState(null);
  const [openJobTarget, setOpenJobTarget] = useState(null);
  const seqRef = useRef(0);

  // Pause background preloader while this modal is open to avoid cursor flicker / CPU spikes
  useEffect(() => {
    pauseBackgroundPreload?.();
    return () => {
      resumeBackgroundPreload?.();
    };
  }, [pauseBackgroundPreload, resumeBackgroundPreload]);

  const fetchModalData = useCallback(
    async ({ bypass = false } = {}) => {
      if (!clientId) return;
      const seq = ++seqRef.current;
      if (!bypass) {
        const cached = getCachedClientData?.(clientId, cacheType);
        const raw = cached?.data;
        const unwrapped =
          raw?.data && typeof raw.data === "object" && (Array.isArray(raw.data.items) || Array.isArray(raw.data.invoices))
            ? raw.data
            : raw;
        if (unwrapped) {
          setPayload(unwrapped);
          if (!cached?.isStale) {
            setLoading(false);
            return;
          }
        }
      }
      setLoading(true);
      try {
        if (!bypass && typeof getInFlightPrefetch === "function") {
          const prefetchKey = mode === "invoices" ? `portal_invoices_${clientId}` : `portal_direct_costs_${clientId}`;
          const inFlight = getInFlightPrefetch(prefetchKey);
          if (inFlight) {
            try {
              await inFlight;
              if (seq !== seqRef.current) return;
              const freshRaw = getCachedClientData?.(clientId, cacheType)?.data;
              const freshUnwrapped =
                freshRaw?.data && typeof freshRaw.data === "object" && (Array.isArray(freshRaw.data.items) || Array.isArray(freshRaw.data.invoices))
                  ? freshRaw.data
                  : freshRaw;
              if (freshUnwrapped) {
                setPayload(freshUnwrapped);
                return;
              }
            } catch {}
          }
        }
        const cachedKd = getCachedClientData?.(clientId, "portal_key_data")?.data || getCachedClientData?.(clientId, "jobs_All")?.data;
        const fallbackJobs = cachedKd?.jobs
          ? [...(cachedKd.jobs.confirmed || []), ...(cachedKd.jobs.pipeline || [])]
          : null;
        const omitMap = Boolean(fallbackJobs && fallbackJobs.length > 0);
        const q = new URLSearchParams({ clientId });
        if (clientName) q.set("clientName", clientName);
        if (omitMap) q.set("omitJobsMap", "1");
        if (bypass) q.set("bypassCache", "true");
        const endpoint = mode === "invoices" ? "/api/portal/invoices" : "/api/portal/direct-costs";
        const res = await fetch(`${endpoint}?${q.toString()}`);
        const json = await res.json().catch(() => ({}));
        if (seq !== seqRef.current) return;
        const unwrappedRaw = json?.data && typeof json.data === "object" ? json.data : json;
        if (res.ok && unwrappedRaw && json?.success !== false) {
          const unwrapped = mode === "invoices"
            ? hydratePortalInvoicesPayload(unwrappedRaw, { fallbackJobs })
            : hydratePortalDirectCostsPayload(unwrappedRaw, { fallbackJobs });
          setPayload(unwrapped);
          setCachedClientData?.(clientId, cacheType, unwrapped);
        }
      } finally {
        if (seq === seqRef.current) setLoading(false);
      }
    },
    [clientId, clientName, mode, cacheType, getCachedClientData, setCachedClientData, getInFlightPrefetch]
  );

  useEffect(() => {
    fetchModalData({ bypass: false });
  }, [fetchModalData]);

  const unassignedItems = useMemo(() => {
    if (!payload) return [];
    if (mode === "invoices") {
      return (Array.isArray(payload.invoices) ? payload.invoices : []).filter(
        (inv) => Boolean(inv?.isUnassigned && !inv?.isPrePulse)
      );
    }
    const baseList = Array.isArray(payload.items) ? payload.items : [];
    if (mode === "contractors") {
      const fromItems = baseList.filter((it) => Boolean(it?.isUnassigned && !it?.isPrePulse));
      if (fromItems.length > 0) return fromItems;
      return (Array.isArray(payload.unassignedContractorItems) ? payload.unassignedContractorItems : []).filter(
        (it) => Boolean(it?.isUnassigned && !it?.isPrePulse)
      );
    }
    return baseList.filter(
      (it) => Boolean(it?.isUnassigned && (!it?.isPrePulse || Boolean(it?.isWithinPassThroughLookback)))
    );
  }, [payload, mode]);

  const allItemsById = useMemo(() => {
    const map = new Map();
    const list = mode === "invoices" ? payload?.invoices || [] : payload?.items || [];
    for (const it of list) {
      if (it?.id) map.set(it.id, it);
    }
    return map;
  }, [payload, mode]);

  const handleMutated = useCallback(async () => {
    if (clientId) {
      invalidateCachedClientData?.(clientId);
    }
    await fetchModalData({ bypass: true });
  }, [clientId, invalidateCachedClientData, fetchModalData]);

  const handleOpenAttachedJob = useCallback(
    (attJob) => {
      if (!attJob) return;
      const rawCode = String(attJob.projectCode || "").trim();
      const cleanCode = ["-", "n/a", "none"].includes(rawCode.toLowerCase()) ? "" : rawCode;
      setDetailRef(null);
      setOpenJobTarget({
        clientId,
        clientName,
        client: attJob.client || "",
        endClientName: attJob.client || "",
        jobName: attJob.jobName || attJob.displayJobName || "",
        projectCode: cleanCode,
        jobUuid: attJob.jobUuid || null,
        retainerSeriesId: attJob.retainerSeriesId || null,
        rowNum: attJob.rowNumber || null,
        tabName: String(attJob.type || "").toLowerCase().includes("pipe") ? "Pipeline" : "Confirmed",
      });
    },
    [clientId, clientName]
  );

  const currencySymbol = payload?.currencySymbol || client?.currencySymbol || "£";
  const thousandsSeparator = payload?.thousandsSeparator || client?.thousandsSeparator || ",";
  const selectedDetailItem = detailRef?.id ? allItemsById.get(detailRef.id) || unassignedItems.find((x) => x.id === detailRef.id) || null : null;

  return (
    <PulseNotesProvider clientId={clientId} clientName={clientName} user={auth?.user} isReadOnly={isReadOnly} onNavigateToView={null}>
      <UnassignedItemsModal
        isOpen={true}
        domain={mode}
        items={unassignedItems}
        ignoredItems={Array.isArray(payload?.ignoredItems) ? payload.ignoredItems : []}
        jobsById={payload?.jobsById || {}}
        allItemsById={allItemsById}
        monthlyContractors={payload?.monthlyContractors || []}
        availableContractorMonths={payload?.availableContractorMonths || []}
        crmTool={payload?.crmTool || "None"}
        crmDrives={payload?.crmDrives || "NA"}
        clientId={clientId}
        clientName={clientName}
        currencySymbol={currencySymbol}
        thousandsSeparator={thousandsSeparator}
        isLoading={loading}
        isSysAdmin={isSysAdmin}
        isReadOnly={isReadOnly}
        learnedMatchingBundle={payload?.learnedMatchingBundle || null}
        smartMatchingEnabled={payload?.smartMatchingEnabled !== false}
        onClose={onClose}
        onOpenItemDetails={(it) => setDetailRef({ id: it.id })}
        onCreateNewJob={mode === "invoices" ? (inv) => setNewJobModalInv(inv) : null}
        onMutated={handleMutated}
      />

      {mode === "invoices" && selectedDetailItem && (
        <PortalInvoiceDetailModal
          isOpen={true}
          invoice={selectedDetailItem}
          allInvoicesById={allItemsById}
          jobsById={payload?.jobsById || {}}
          clientId={clientId}
          clientName={clientName}
          currencySymbol={currencySymbol}
          thousandsSeparator={thousandsSeparator}
          hasAccountingIntegration={Boolean(payload?.hasAccountingIntegration)}
          isReadOnly={isReadOnly}
          canAssign={!isReadOnly && (isSysAdmin || auth?.user?.role === "ClientManager")}
          isSysAdmin={isSysAdmin}
          onClose={() => setDetailRef(null)}
          onSelectInvoice={(sib) => setDetailRef({ id: sib.id })}
          viewInJobsLabel="Open job →"
          onViewInJobs={handleOpenAttachedJob}
          onMutated={handleMutated}
        />
      )}

      {mode !== "invoices" && selectedDetailItem && (
        <PortalDirectCostDetailModal
          isOpen={true}
          item={selectedDetailItem}
          allItemsById={allItemsById}
          jobsById={payload?.jobsById || {}}
          monthlyContractors={payload?.monthlyContractors || []}
          availableContractorMonths={payload?.availableContractorMonths || []}
          directCostsMode={payload?.directCostsMode || (mode === "passthrough" ? "Pass-through" : "Contractors")}
          clientId={clientId}
          clientName={clientName}
          currencySymbol={currencySymbol}
          thousandsSeparator={thousandsSeparator}
          hasAccountingIntegration={Boolean(payload?.hasAccountingIntegration)}
          isReadOnly={isReadOnly}
          isAdmin={isSysAdmin}
          canAssign={!isReadOnly && (isSysAdmin || auth?.user?.role === "ClientManager")}
          isSysAdmin={isSysAdmin}
          onClose={() => setDetailRef(null)}
          onSelectItem={(sib) => setDetailRef({ id: sib.id })}
          viewInJobsLabel="Open job →"
          onViewInJobs={handleOpenAttachedJob}
          onMutated={handleMutated}
        />
      )}

      {!isReadOnly && mode === "invoices" && newJobModalInv && (
        <InvoicesNewJobModal
          newJobData={{
            inv: {
              invoiceNo: newJobModalInv.rawAccountingInvoiceNo || newJobModalInv.invoiceNo || "",
              client: newJobModalInv.client || clientName || "",
              job: newJobModalInv.accountingJobHint || newJobModalInv.reference || "",
              amount: newJobModalInv.netAmount,
              vatAmount: newJobModalInv.vatAmount,
              sentDate: newJobModalInv.sendDate ? newJobModalInv.sendDate : "",
              dueDate: newJobModalInv.accountingDueDate || "",
              daysToPay: newJobModalInv.daysToPay ?? 30,
              status: newJobModalInv.status || "",
              isCreditNote: Boolean(newJobModalInv.isCreditNote),
              detectedRechargedAmount: newJobModalInv.rechargedAmount || 0,
            },
          }}
          invoicesClient={{
            clientId,
            clientName,
            defaultDaysToPay: 30,
          }}
          surface="pma"
          currencySymbol={currencySymbol}
          onClose={() => setNewJobModalInv(null)}
          onMarkPullPending={() => {}}
          onSuccess={async () => {
            setNewJobModalInv(null);
            await handleMutated();
          }}
        />
      )}

      {openJobTarget && (
        <PmaJobModalHost
          isOpen={true}
          target={openJobTarget}
          isAdmin={isSysAdmin}
          modalZIndex={10070}
          onClose={(didMutate) => {
            setOpenJobTarget(null);
            if (didMutate) handleMutated();
          }}
          onJobSaved={handleMutated}
          onJobDeleted={handleMutated}
        />
      )}
    </PulseNotesProvider>
  );
}
