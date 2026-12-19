import React, { useState, useMemo, useEffect, useCallback } from "react";
import Spinner from "../Spinner";
import DeferredSearchInput from "../DeferredSearchInput";
import PlaceholderChoiceModal from "../PlaceholderChoiceModal";
import { isAutoPlaceholder } from "../PlaceholderPill";
import { useModalEscape, MODAL_ESCAPE_PRIORITY } from "../../hooks/useModalEscape";
import { useOptionalAppGlobals } from "../../hooks/useAppGlobals";
import { useTriage } from "../../contexts/TriageContext";
import { formatMoney as formatDeepMoney, parseMoney } from "../../services/deepDiveHelper";
import { isPlaceholderExpense, isPlaceholderInvoice, sanitizeSpreadsheetTerms } from "../../utils/helpers";
import { formatInvoiceDateDdMmmYy } from "../../utils/portalInvoicesHelpers";
import { toast } from "../../utils/toastManager";

const ROUND2 = (n) => Math.round((Number(n) || 0) * 100) / 100;

function formatPulseShortDate(val) {
  const f = formatInvoiceDateDdMmmYy(val);
  if (!f || f === "—") return "";
  return f.replace(/^0(\d-)/, "$1");
}

function formatJobDatesCompact(job) {
  const start = formatPulseShortDate(job?.startDate);
  const rawEnd = String(job?.endDate || "").trim();
  const isNoEnd = Boolean(job?.noEndDate || /^no\s+end\s+date$/i.test(rawEnd));
  const end = isNoEnd ? "No end date" : formatPulseShortDate(rawEnd);
  if (start && end) return `${start} – ${end}`;
  return start || end || "—";
}

function resolveJobTypeBadge(job) {
  const pr = String(job?.projectRetainer || "").trim().toLowerCase();
  const isVar = Boolean(job?.isVariableRetainer || job?.isVariableRetainerSeries);
  if (isVar) return { label: "Retainer (var)", bg: "#f3e8ff", color: "#6b21a8", border: "#d8b4fe" };
  if (pr.includes("retainer") || job?.isRetainer) return { label: "Retainer", bg: "#eff6ff", color: "#1d4ed8", border: "#bfdbfe" };
  return { label: "Project", bg: "#f1f5f9", color: "#475569", border: "#cbd5e1" };
}

export function scoreOptionAJobCandidate(itemType, item, job) {
  if (!item || !job) return 0;
  if (itemType === "invoice") {
    const allocs = Array.isArray(item.allocatedInvoiceNumbers) ? item.allocatedInvoiceNumbers : [];
    if (allocs.length > 0 && Array.isArray(job.invoices)) {
      const allocLower = new Set(allocs.map((x) => String(x || "").replace(/^#/, "").trim().toLowerCase()).filter(Boolean));
      const matched = job.invoices.some((inv) => {
        const rf = String(inv?.ref || "").replace(/^#/, "").trim().toLowerCase();
        return rf && allocLower.has(rf);
      });
      if (matched) return 100;
    }
    const invClient = String(item.client || "").trim().toLowerCase();
    const jobClient = String(job.client || "").trim().toLowerCase();
    const invHint = `${item.accountingJobHint || ""} ${item.reference || ""} ${item.displayDescription || ""}`.toLowerCase();
    const jobName = String(job.jobName || "").trim().toLowerCase();
    const jobCode = String(job.projectCode || "").trim().toLowerCase();
    let score = 0;
    if (invClient && jobClient) {
      if (invClient === jobClient) score += 70;
      else if (invClient.includes(jobClient) || jobClient.includes(invClient)) score += 45;
    }
    if (jobCode && jobCode !== "-" && invHint.includes(jobCode)) score += 30;
    else if (jobName && invHint.includes(jobName)) score += 20;
    if (job.isVariableRetainer && item.sendDate && job.startDate && String(item.sendDate).slice(0, 7) === String(job.startDate).slice(0, 7)) {
      score += 25;
    }
    return Math.min(100, score);
  }

  const hay = `${item.supplier || ""} ${item.displayDescription || ""} ${item.reference || ""}`.toLowerCase();
  const jobClient = String(job.client || "").trim().toLowerCase();
  const jobName = String(job.jobName || "").trim().toLowerCase();
  const jobCode = String(job.projectCode || "").trim().toLowerCase();
  let score = 0;
  if (jobCode && jobCode !== "-" && hay.includes(jobCode)) score += 60;
  if (jobName && hay.includes(jobName)) score += 35;
  if (jobClient && hay.includes(jobClient)) score += 25;
  if (job.isVariableRetainer && item.recDate && job.startDate && String(item.recDate).slice(0, 7) === String(job.startDate).slice(0, 7)) {
    score += 25;
  }
  return Math.min(100, score);
}

export function findTopOptionAJobMatch(itemType, item, jobsById = {}) {
  const jobs = Object.values(jobsById || {}).filter((j) => j && j.type === "Confirmed" && !j.isCompleted);
  let bestJob = null;
  let bestScore = 0;
  for (const job of jobs) {
    const score = scoreOptionAJobCandidate(itemType, item, job);
    if (score > bestScore) {
      bestScore = score;
      bestJob = job;
    }
  }
  return bestScore >= 60 && bestJob ? { job: bestJob, score: bestScore } : null;
}

function getManualPlaceholdersForJob(itemType, job, thousandsSeparator = ",") {
  if (!job) return [];
  if (itemType === "invoice") {
    const slots = Array.isArray(job.invoices) ? job.invoices : [];
    return slots
      .filter((s) => {
        if (!s) return false;
        const ref = String(s.ref || "").trim();
        const st = String(s.status || "").trim();
        const amt = parseMoney(s.amount, thousandsSeparator) || 0;
        const isAuto = isAutoPlaceholder(ref);
        if (isAuto) return false;
        const isManualPh =
          isPlaceholderInvoice(ref, st) ||
          ref.toUpperCase().startsWith("MANUAL") ||
          (!ref && Math.abs(amt) >= 0.005);
        const isBlankStatusForecast = Boolean(ref && !st);
        return isManualPh || isBlankStatusForecast;
      })
      .map((s) => {
        const ref = String(s.ref || "").trim();
        const st = String(s.status || "").trim();
        return {
          ...s,
          _isBlankStatusRef: Boolean(ref && !isAutoPlaceholder(ref) && !st),
        };
      });
  }
  const slots = Array.isArray(job.directExpenses) ? job.directExpenses : [];
  return slots.filter((s) => {
    if (!s) return false;
    const appId = String(s.appId || "").trim();
    const desc = String(s.desc ?? s.description ?? "").trim();
    const st = String(s.status || "").trim();
    const amt = parseMoney(s.amount, thousandsSeparator) || 0;
    const isAuto = isAutoPlaceholder(appId) || (!appId && /^placeholder/i.test(desc));
    if (isAuto) return false;
    return isPlaceholderExpense(appId, desc, st) || (!appId && Math.abs(amt) >= 0.005);
  });
}

function resolveJobInvoicedExclDrafts(job, thousandsSep = ",") {
  let total = 0;
  for (const inv of job?.invoices || []) {
    if (!inv) continue;
    const ref = String(inv.ref || "").trim();
    const st = String(inv.status || "").trim().toLowerCase();
    if (ref && !isPlaceholderInvoice(ref, st) && st !== "draft") {
      total += parseMoney(inv.amount, thousandsSep) || 0;
    }
  }
  return ROUND2(total);
}

function resolveJobCommittedDirectCosts(job, thousandsSep = ",") {
  let total = 0;
  for (const exp of job?.directExpenses || []) {
    if (!exp) continue;
    const appId = String(exp.appId || "").trim();
    const desc = String(exp.desc ?? exp.description ?? "").trim();
    const st = String(exp.status || "").trim();
    if (!isPlaceholderExpense(appId, desc, st) && st.toLowerCase() !== "draft") {
      total += parseMoney(exp.amount, thousandsSep) || 0;
    }
  }
  return ROUND2(total);
}

export default function OptionAJobAssignModal({
  isOpen,
  itemType = "invoice",
  items = [],
  preselectedJob = null,
  jobsById = {},
  clientId = "",
  clientName = "",
  currencySymbol = "£",
  thousandsSeparator = ",",
  isSysAdmin = false,
  onClose,
  onAssigned,
  onCreateNewJob = null,
}) {
  const appGlobals = useOptionalAppGlobals();
  const triageCtx = useTriage();

  const [searchTerm, setSearchTerm] = useState("");
  const [showCompleted, setShowCompleted] = useState(false);
  const [showZeroRemaining, setShowZeroRemaining] = useState(false);
  const [saving, setSaving] = useState(false);
  const [errorMsg, setErrorMsg] = useState("");
  const [placeholderPrompt, setPlaceholderPrompt] = useState(null);
  const [overrunPrompt, setOverrunPrompt] = useState(null);
  const [rechargeModalCtx, setRechargeModalCtx] = useState(null);
  const [rechargedDraftByKey, setRechargedDraftByKey] = useState({});

  useModalEscape(
    Boolean(isOpen && !placeholderPrompt),
    () => {
      if (!saving) onClose?.();
    },
    { priority: MODAL_ESCAPE_PRIORITY.MODAL }
  );

  const normalizedItems = useMemo(() => {
    return (Array.isArray(items) ? items : []).map((it) => ({
      ...it,
      amount: it.netAmount ?? it.amount ?? 0,
      invoiceNo: it.rawAccountingInvoiceNo || it.invoiceNo || "",
      description: it.displayDescription || it.description || it.supplier || "",
    }));
  }, [items]);

  const itemsNetTotal = useMemo(() => {
    return ROUND2(normalizedItems.reduce((sum, it) => sum + (Number(it.amount) || 0), 0));
  }, [normalizedItems]);

  const getItemAssignKey = useCallback(
    (it) => {
      if (itemType === "invoice") {
        return String(it.rawAccountingInvoiceNo || it.invoiceNo || it.accountingInvoiceId || "").trim();
      }
      return String(it.appId || it.accountingDirectCostId || "").trim();
    },
    [itemType]
  );

  const resetModalInternalState = useCallback(() => {
    setSearchTerm("");
    setShowCompleted(false);
    setShowZeroRemaining(false);
    setSaving(false);
    setErrorMsg("");
    setPlaceholderPrompt(null);
    setOverrunPrompt(null);
    setRechargeModalCtx(null);
    const nextDraft = {};
    for (const it of normalizedItems) {
      const k = getItemAssignKey(it);
      if (!k) continue;
      if (itemType === "invoice" && Math.abs(Number(it.rechargedAmount) || 0) > 0.005) {
        nextDraft[k] = {
          ofWhichRechgd: String(ROUND2(it.rechargedAmount)),
          costMonth: String(it.sendDate || "").slice(0, 7),
        };
      }
    }
    setRechargedDraftByKey(nextDraft);
  }, [normalizedItems, getItemAssignKey, itemType]);

  useEffect(() => {
    if (!isOpen) return;
    resetModalInternalState();
  }, [isOpen, resetModalInternalState]);

  const { candidateJobs, hiddenZeroRemainingCount } = useMemo(() => {
    const q = searchTerm.trim().toLowerCase();
    const primaryItem = normalizedItems[0] || null;
    let hiddenZeroCount = 0;

    const mapped = Object.values(jobsById || {})
      .filter((j) => {
        if (!j || j.type !== "Confirmed") return false;
        if (!showCompleted && j.isCompleted && !q) return false;
        if (q) {
          const hay = `${j.client || ""} ${j.jobName || ""} ${j.displayJobName || ""} ${j.projectCode || ""} ${j.startDate || ""}`.toLowerCase();
          if (!hay.includes(q)) return false;
        }
        return true;
      })
      .map((job) => {
        const score = primaryItem ? scoreOptionAJobCandidate(itemType, primaryItem, job) : 0;
        if (itemType === "invoice") {
          const limitAmount = parseMoney(job.revenue, thousandsSeparator) || 0;
          const committedAmount = resolveJobInvoicedExclDrafts(job, thousandsSeparator);
          const remainingAmount = ROUND2(limitAmount - committedAmount);
          return {
            job,
            score,
            limitAmount,
            committedAmount,
            remainingAmount,
          };
        }
        const limitAmount = parseMoney(job.directCosts, thousandsSeparator) || 0;
        const committedAmount = resolveJobCommittedDirectCosts(job, thousandsSeparator);
        const remainingAmount = ROUND2(limitAmount - committedAmount);
        return {
          job,
          score,
          limitAmount,
          committedAmount,
          remainingAmount,
        };
      });

    const filtered = mapped.filter((entry) => {
      if (showZeroRemaining) return true;
      if (entry.remainingAmount > 0.005) return true;
      hiddenZeroCount += 1;
      return false;
    });

    filtered.sort((a, b) => {
      if (b.score !== a.score) return b.score - a.score;
      const ca = String(a.job.client || "");
      const cb = String(b.job.client || "");
      const cmp = ca.localeCompare(cb);
      if (cmp !== 0) return cmp;
      return String(a.job.jobName || "").localeCompare(String(b.job.jobName || ""));
    });

    return { candidateJobs: filtered, hiddenZeroRemainingCount: hiddenZeroCount };
  }, [jobsById, searchTerm, showCompleted, showZeroRemaining, normalizedItems, itemType, thousandsSeparator]);

  const executeBatchAssign = useCallback(
    async ({
      job,
      replacePlaceholderSlot = null,
      keepManualPlaceholders = false,
      updateOverrun = false,
      projectedTotal = null,
      customRecharged = null,
    }) => {
      if (!job || !clientId || normalizedItems.length === 0) return;
      setSaving(true);
      setErrorMsg("");

      const activeRecharged = customRecharged || rechargedDraftByKey;
      const assignItems = normalizedItems
        .map((it) => {
          const key = getItemAssignKey(it);
          if (!key) return null;
          const baseDate = itemType === "invoice" ? it.sendDate : it.recDate;
          const monthKey = /^\d{4}-\d{2}/.test(String(baseDate || "")) ? String(baseDate).slice(0, 7) : "";
          const rc = itemType === "invoice" ? activeRecharged[key] : null;
          return {
            key,
            monthKey,
            ...(rc && rc.ofWhichRechgd !== undefined && rc.ofWhichRechgd !== ""
              ? { ofWhichRechgd: Number(rc.ofWhichRechgd) || 0, costMonth: rc.costMonth || monthKey }
              : {}),
          };
        })
        .filter(Boolean);

      const controller = new AbortController();
      const timeoutId = setTimeout(() => controller.abort(), 45000);
      try {
        const res = await fetch("/api/portal/assign-job-items", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          signal: controller.signal,
          body: JSON.stringify({
            action: "batch_assign",
            clientId,
            clientName,
            itemType,
            targetJob: {
              jobUuid: job.jobUuid || null,
              rowNumber: job.rowNumber,
              client: job.client || "",
              jobName: job.jobName || "",
              projectCode: job.projectCode || "",
            },
            assignItems,
            unassignKeys: [],
            updateJobRevenue: itemType === "invoice" && Boolean(updateOverrun),
            ...(itemType === "invoice" && updateOverrun && Number.isFinite(projectedTotal)
              ? { newJobRevenue: projectedTotal }
              : {}),
            updateJobBudget: itemType === "directCost" && Boolean(updateOverrun),
            ...(itemType === "directCost" && updateOverrun && Number.isFinite(projectedTotal)
              ? { newJobBudget: projectedTotal }
              : {}),
            ...(replacePlaceholderSlot ? { replacePlaceholderSlot } : {}),
            ...(keepManualPlaceholders ? { keepManualPlaceholders: true } : {}),
          }),
        });
        const json = await res.json().catch(() => ({}));
        if (!res.ok || !json.success) {
          throw new Error(json?.error || "Failed to assign items to job.");
        }

        const assignedIdList = normalizedItems
          .map((it) => (itemType === "invoice" ? it.invoiceNo || it.reference : it.appId))
          .filter(Boolean);
        const lowerSet = new Set(assignedIdList.map((v) => String(v).trim().toLowerCase()));

        if (appGlobals) {
          assignedIdList.forEach((idStr) => {
            appGlobals.addAssignedAppId?.(idStr, clientName);
          });
          appGlobals.invalidateCachedClientData?.(clientId);
        }
        if (triageCtx) {
          const targetLower = String(clientName || "").trim().toLowerCase();
          if (typeof triageCtx.setClientAlerts === "function") {
            triageCtx.setClientAlerts((prev) =>
              Array.isArray(prev)
                ? prev.filter((a) => {
                    const aId = String(itemType === "invoice" ? a.invoiceNo || a.reference : a.appId || "").trim().toLowerCase();
                    if (!aId || !lowerSet.has(aId)) return true;
                    return itemType === "invoice"
                      ? !(a.alertType === "invoice" || a.alertType === "invoiceDashboardDiscr")
                      : !(a.alertType === "expenseDashboardDiscr" || a.alertType === "contractorsDashboardDiscr" || a.alertType === "passThroughDashboardDiscr");
                  })
                : prev
            );
          }
          if (typeof triageCtx.setClientsWithFlags === "function" && targetLower) {
            triageCtx.setClientsWithFlags((prev) =>
              Array.isArray(prev)
                ? prev.map((c) => {
                    if (String(c?.clientName || "").trim().toLowerCase() !== targetLower) return c;
                    const counts = { ...(c.alertCounts || {}) };
                    const flags = { ...(c.flags || {}) };
                    if (itemType === "invoice") {
                      const nextInv = Math.max(0, (counts.invoiceDashboardDiscr || 0) - assignedIdList.length);
                      counts.invoiceDashboardDiscr = nextInv;
                      if (nextInv === 0) flags.invoiceDashboardDiscr = false;
                    } else {
                      const nextExp = Math.max(0, (counts.expenseDashboardDiscr || 0) - assignedIdList.length);
                      counts.expenseDashboardDiscr = nextExp;
                      if (nextExp === 0) flags.expenseDashboardDiscr = false;
                    }
                    return { ...c, alertCounts: counts, flags };
                  })
                : prev
            );
          }
          if (triageCtx.outgoingsPullPendingRef) {
            triageCtx.outgoingsPullPendingRef.current = { clientId, clientName };
          }
        }

        toast.success(
          `Assigned ${normalizedItems.length} ${normalizedItems.length === 1 ? (itemType === "invoice" ? "invoice" : "bill") : itemType === "invoice" ? "invoices" : "bills"} to ${job.jobName || job.client || "job"}`,
          { id: `option-a-assign-${itemType}`, duration: 3000 }
        );
        onAssigned?.(json, job);
      } catch (err) {
        const rawMsg = err?.name === "AbortError" ? "Assignment request timed out. Please try again." : err?.message || "Failed to assign items.";
        const cleanMsg = isSysAdmin ? rawMsg : sanitizeSpreadsheetTerms(rawMsg);
        setErrorMsg(cleanMsg);
        toast.error(cleanMsg, { id: `option-a-assign-err-${itemType}` });
      } finally {
        clearTimeout(timeoutId);
        setSaving(false);
      }
    },
    [clientId, clientName, normalizedItems, getItemAssignKey, itemType, rechargedDraftByKey, appGlobals, triageCtx, isSysAdmin, onAssigned]
  );

  const continueAfterPlaceholderStep = useCallback(
    (job, replacePlaceholderSlot, keepManualPlaceholders, customRecharged = null) => {
      if (!job) return;
      if (!job.isRetainer && itemsNetTotal > 0) {
        if (itemType === "invoice") {
          const billable = parseMoney(job.revenue, thousandsSeparator) || 0;
          const invoicedSoFar = resolveJobInvoicedExclDrafts(job, thousandsSeparator);
          const projected = ROUND2(invoicedSoFar + itemsNetTotal);
          if (billable >= 0 && projected > billable + 0.01) {
            setOverrunPrompt({
              job,
              replacePlaceholderSlot,
              keepManualPlaceholders,
              customRecharged,
              currentLimit: billable,
              committedSoFar: invoicedSoFar,
              projectedTotal: projected,
            });
            return;
          }
        } else {
          const budget = parseMoney(job.directCosts, thousandsSeparator) || 0;
          const committedSoFar = resolveJobCommittedDirectCosts(job, thousandsSeparator);
          const projected = ROUND2(committedSoFar + itemsNetTotal);
          if (budget >= 0 && projected > budget + 0.01) {
            setOverrunPrompt({
              job,
              replacePlaceholderSlot,
              keepManualPlaceholders,
              customRecharged,
              currentLimit: budget,
              committedSoFar,
              projectedTotal: projected,
            });
            return;
          }
        }
      }
      executeBatchAssign({
        job,
        replacePlaceholderSlot,
        keepManualPlaceholders,
        updateOverrun: false,
        customRecharged,
      });
    },
    [itemsNetTotal, itemType, thousandsSeparator, executeBatchAssign]
  );

  const handlePickJob = useCallback(
    (job) => {
      if (!job || saving) return;
      setErrorMsg("");
      const manualPhs = getManualPlaceholdersForJob(itemType, job, thousandsSeparator);
      const hasRecharged = itemType === "invoice" && Object.keys(rechargedDraftByKey).length > 0;

      const startPlaceholderOrOverrun = (customRecharged = null) => {
        if (manualPhs.length > 0) {
          setPlaceholderPrompt({
            job,
            manualPlaceholders: manualPhs,
            customRecharged,
          });
          return;
        }
        continueAfterPlaceholderStep(job, null, false, customRecharged);
      };

      if (hasRecharged) {
        setRechargeModalCtx({
          job,
          onConfirmRecharged: (draftMap) => {
            setRechargeModalCtx(null);
            setRechargedDraftByKey(draftMap);
            startPlaceholderOrOverrun(draftMap);
          },
        });
        return;
      }

      startPlaceholderOrOverrun(null);
    },
    [saving, itemType, thousandsSeparator, rechargedDraftByKey, continueAfterPlaceholderStep]
  );

  useEffect(() => {
    if (isOpen && preselectedJob && normalizedItems.length > 0) {
      handlePickJob(preselectedJob);
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [isOpen, preselectedJob]);

  if (!isOpen) return null;

  const isInvoice = itemType === "invoice";

  return (
    <>
      <div
        role="dialog"
        aria-modal="true"
        aria-label={`Assign ${isInvoice ? "invoices" : "bills"} to job`}
        style={{
          position: "fixed",
          inset: 0,
          background: "rgba(15, 23, 42, 0.55)",
          zIndex: 10040,
          display: "flex",
          alignItems: "center",
          justifyContent: "center",
          padding: "16px",
          fontFamily: "var(--font-pulse-sans)",
        }}
        onClick={() => !saving && onClose?.()}
      >
        <div
          style={{
            background: "#ffffff",
            borderRadius: "12px",
            width: "min(96vw, 980px)",
            maxHeight: "min(88vh, 780px)",
            display: "flex",
            flexDirection: "column",
            overflow: "hidden",
            boxShadow: "0 24px 50px rgba(15, 23, 42, 0.28)",
            border: "1px solid #cbd5e1",
          }}
          onClick={(e) => e.stopPropagation()}
        >
          {/* Header */}
          <div
            style={{
              padding: "16px 20px",
              background: "#0047AB",
              color: "#ffffff",
              display: "flex",
              justifyContent: "space-between",
              alignItems: "center",
              gap: "12px",
            }}
          >
            <div>
              <h3 style={{ margin: 0, fontSize: "16px", fontWeight: 700 }}>
                Assign {normalizedItems.length} {normalizedItems.length === 1 ? (isInvoice ? "invoice" : "bill") : isInvoice ? "invoices" : "bills"} to a job
              </h3>
              <div style={{ fontSize: "12.5px", opacity: 0.9, marginTop: "2px" }}>
                Total net: {formatDeepMoney(itemsNetTotal, 2, currencySymbol, thousandsSeparator)}
                {normalizedItems.length === 1 && (() => {
                  const rawDate = isInvoice ? normalizedItems[0]?.sendDate : (normalizedItems[0]?.recDate || normalizedItems[0]?.txnDate);
                  const dFmt = formatPulseShortDate(rawDate);
                  return dFmt ? ` · ${dFmt}` : "";
                })()}
              </div>
            </div>
            <button
              type="button"
              disabled={saving}
              onClick={() => onClose?.()}
              aria-label="Close modal"
              style={{
                background: "rgba(255,255,255,0.16)",
                border: "none",
                borderRadius: "6px",
                color: "#ffffff",
                fontSize: "16px",
                width: "30px",
                height: "30px",
                cursor: saving ? "not-allowed" : "pointer",
              }}
            >
              ✕
            </button>
          </div>

          {errorMsg && (
            <div style={{ margin: "12px 20px 0", padding: "10px 12px", borderRadius: "6px", background: "#fef2f2", border: "1px solid #fecaca", color: "#b91c1c", fontSize: "12.5px", fontWeight: 600 }}>
              {errorMsg}
            </div>
          )}

          {/* Overrun inline confirmation */}
          {overrunPrompt && (
            <div style={{ padding: "20px", display: "flex", flexDirection: "column", gap: "14px" }}>
              <div style={{ background: "#fffbeb", border: "1px solid #fde68a", borderRadius: "8px", padding: "14px 16px" }}>
                <div style={{ fontSize: "14px", fontWeight: 700, color: "#92400e", marginBottom: "6px" }}>
                  {isInvoice ? "Job revenue overrun" : "Direct costs budget overrun"}
                </div>
                <div style={{ fontSize: "13px", color: "#78350f", lineHeight: 1.45 }}>
                  Assigning this {normalizedItems.length === 1 ? (isInvoice ? "invoice" : "bill") : "batch"} to{" "}
                  <strong>{overrunPrompt.job.client} — {overrunPrompt.job.jobName}</strong> brings total committed{" "}
                  {isInvoice ? "invoicing" : "direct costs"} to{" "}
                  <strong>{formatDeepMoney(overrunPrompt.projectedTotal, 2, currencySymbol, thousandsSeparator)}</strong>, which exceeds the current{" "}
                  {isInvoice ? "job revenue" : "direct costs budget"} of{" "}
                  <strong>{formatDeepMoney(overrunPrompt.currentLimit, 2, currencySymbol, thousandsSeparator)}</strong>.
                </div>
              </div>
              <div style={{ display: "flex", gap: "8px", flexWrap: "wrap", justifyContent: "flex-end" }}>
                <button
                  type="button"
                  disabled={saving}
                  onClick={() => setOverrunPrompt(null)}
                  style={{ padding: "8px 14px", borderRadius: "6px", border: "1px solid #cbd5e1", background: "#ffffff", color: "#475569", fontSize: "13px", fontWeight: 600, cursor: "pointer" }}
                >
                  Back
                </button>
                <button
                  type="button"
                  disabled={saving}
                  onClick={() =>
                    executeBatchAssign({
                      job: overrunPrompt.job,
                      replacePlaceholderSlot: overrunPrompt.replacePlaceholderSlot,
                      keepManualPlaceholders: overrunPrompt.keepManualPlaceholders,
                      updateOverrun: false,
                      customRecharged: overrunPrompt.customRecharged,
                    })
                  }
                  style={{ padding: "8px 14px", borderRadius: "6px", border: "1px solid #cbd5e1", background: "#f8fafc", color: "#1e293b", fontSize: "13px", fontWeight: 600, cursor: "pointer" }}
                >
                  Keep current {isInvoice ? "job revenue" : "budget"}
                </button>
                <button
                  type="button"
                  disabled={saving}
                  onClick={() =>
                    executeBatchAssign({
                      job: overrunPrompt.job,
                      replacePlaceholderSlot: overrunPrompt.replacePlaceholderSlot,
                      keepManualPlaceholders: overrunPrompt.keepManualPlaceholders,
                      updateOverrun: true,
                      projectedTotal: overrunPrompt.projectedTotal,
                      customRecharged: overrunPrompt.customRecharged,
                    })
                  }
                  style={{ padding: "8px 16px", borderRadius: "6px", border: "none", background: "#0047AB", color: "#ffffff", fontSize: "13px", fontWeight: 700, cursor: "pointer", display: "inline-flex", alignItems: "center", gap: "6px" }}
                >
                  {saving ? <><Spinner size={12} color="#ffffff" /> Saving...</> : `Update ${isInvoice ? "revenue" : "budget"} to ${formatDeepMoney(overrunPrompt.projectedTotal, 2, currencySymbol, thousandsSeparator)}`}
                </button>
              </div>
            </div>
          )}

          {/* Optional recharged expenses confirmation */}
          {!overrunPrompt && rechargeModalCtx && (
            <div style={{ padding: "20px", display: "flex", flexDirection: "column", gap: "14px", overflowY: "auto" }}>
              <div style={{ fontSize: "13.5px", fontWeight: 700, color: "#1e293b" }}>
                Confirm included recharged expenses for {rechargeModalCtx.job.client} — {rechargeModalCtx.job.jobName}
              </div>
              <div style={{ display: "flex", flexDirection: "column", gap: "10px" }}>
                {normalizedItems.map((it) => {
                  const k = getItemAssignKey(it);
                  const draft = rechargedDraftByKey[k];
                  if (!draft) return null;
                  return (
                    <div key={k} style={{ padding: "10px 12px", borderRadius: "8px", border: "1px solid #e2e8f0", background: "#f8fafc", display: "flex", justifyContent: "space-between", alignItems: "center", gap: "12px", flexWrap: "wrap" }}>
                      <div style={{ fontSize: "12.5px", fontWeight: 600, color: "#0f172a" }}>
                        Invoice #{it.invoiceNo} ({formatDeepMoney(it.amount, 2, currencySymbol, thousandsSeparator)})
                      </div>
                      <div style={{ display: "flex", alignItems: "center", gap: "8px", flexWrap: "wrap" }}>
                        <label style={{ fontSize: "12px", color: "#475569" }}>
                          Recharged amount ({currencySymbol})
                          <input
                            type="number"
                            step="0.01"
                            value={draft.ofWhichRechgd}
                            onChange={(e) =>
                              setRechargedDraftByKey((prev) => ({
                                ...prev,
                                [k]: { ...prev[k], ofWhichRechgd: e.target.value },
                              }))
                            }
                            style={{ marginLeft: "6px", width: "90px", padding: "4px 6px", border: "1px solid #cbd5e1", borderRadius: "4px", fontSize: "12px" }}
                          />
                        </label>
                        <label style={{ fontSize: "12px", color: "#475569" }}>
                          Cost month
                          <input
                            type="month"
                            value={draft.costMonth}
                            onChange={(e) =>
                              setRechargedDraftByKey((prev) => ({
                                ...prev,
                                [k]: { ...prev[k], costMonth: e.target.value },
                              }))
                            }
                            style={{ marginLeft: "6px", padding: "4px 6px", border: "1px solid #cbd5e1", borderRadius: "4px", fontSize: "12px" }}
                          />
                        </label>
                      </div>
                    </div>
                  );
                })}
              </div>
              <div style={{ display: "flex", justifyContent: "flex-end", gap: "8px" }}>
                <button
                  type="button"
                  onClick={() => setRechargeModalCtx(null)}
                  style={{ padding: "8px 14px", borderRadius: "6px", border: "1px solid #cbd5e1", background: "#ffffff", color: "#475569", fontSize: "13px", fontWeight: 600, cursor: "pointer" }}
                >
                  Back
                </button>
                <button
                  type="button"
                  onClick={() => rechargeModalCtx.onConfirmRecharged(rechargedDraftByKey)}
                  style={{ padding: "8px 16px", borderRadius: "6px", border: "none", background: "#0047AB", color: "#ffffff", fontSize: "13px", fontWeight: 700, cursor: "pointer" }}
                >
                  Continue
                </button>
              </div>
            </div>
          )}

          {/* Searchable Confirmed jobs list */}
          {!overrunPrompt && !rechargeModalCtx && (
            <>
              <div style={{ padding: "12px 20px", borderBottom: "1px solid #e2e8f0", display: "flex", alignItems: "center", justifyContent: "space-between", gap: "10px", flexWrap: "wrap", background: "#f8fafc" }}>
                <DeferredSearchInput
                  value={searchTerm}
                  onChange={(e) => setSearchTerm(e.target.value)}
                  showClearButton
                  autoFocus
                  placeholder="Search client, job name or project code..."
                  style={{ flex: "1 1 260px", padding: "8px 10px", borderRadius: "6px", border: "1px solid #cbd5e1", fontSize: "13px" }}
                />
                <label style={{ display: "inline-flex", alignItems: "center", gap: "6px", fontSize: "12.5px", color: "#475569", cursor: "pointer", whiteSpace: "nowrap" }}>
                  <input
                    type="checkbox"
                    checked={showZeroRemaining}
                    onChange={(e) => setShowZeroRemaining(e.target.checked)}
                    style={{ margin: 0 }}
                  />
                  <span>{`Show jobs with ${currencySymbol}0 remaining`}</span>
                </label>
                <label style={{ display: "inline-flex", alignItems: "center", gap: "6px", fontSize: "12.5px", color: "#475569", cursor: "pointer", whiteSpace: "nowrap" }}>
                  <input
                    type="checkbox"
                    checked={showCompleted}
                    onChange={(e) => setShowCompleted(e.target.checked)}
                    style={{ margin: 0 }}
                  />
                  <span>Show completed jobs</span>
                </label>
                {isInvoice && normalizedItems.length === 1 && typeof onCreateNewJob === "function" && (
                  <button
                    type="button"
                    disabled={saving}
                    onClick={() => onCreateNewJob(normalizedItems[0])}
                    style={{
                      padding: "7px 12px",
                      borderRadius: "6px",
                      border: "1px solid #0047AB",
                      background: "#ffffff",
                      color: "#0047AB",
                      fontSize: "12.5px",
                      fontWeight: 700,
                      cursor: "pointer",
                    }}
                  >
                    + Create new job
                  </button>
                )}
              </div>

              <div style={{ flex: "1 1 auto", overflowY: "auto", padding: "0 0 8px" }}>
                {saving && (
                  <div style={{ display: "flex", alignItems: "center", gap: "8px", margin: "12px 20px 0", padding: "10px 12px", borderRadius: "6px", background: "#eff6ff", color: "#0047AB", fontSize: "13px", fontWeight: 600 }}>
                    <Spinner size={14} color="#0047AB" /> Assigning to job...
                  </div>
                )}

                {candidateJobs.length === 0 ? (
                  <div style={{ padding: "36px 20px", textAlign: "center", color: "#64748b", fontSize: "13px", display: "flex", flexDirection: "column", alignItems: "center", gap: "10px" }}>
                    <span>
                      {isInvoice
                        ? "No confirmed jobs with uninvoiced revenue remaining match your filter."
                        : "No confirmed jobs with unassigned direct costs remaining match your filter."}
                    </span>
                    {!showZeroRemaining && hiddenZeroRemainingCount > 0 && (
                      <button
                        type="button"
                        onClick={() => setShowZeroRemaining(true)}
                        style={{
                          padding: "6px 12px",
                          borderRadius: "6px",
                          border: "1px solid #cbd5e1",
                          background: "#ffffff",
                          color: "#0047AB",
                          fontSize: "12.5px",
                          fontWeight: 600,
                          cursor: "pointer",
                        }}
                      >
                        {`Show jobs with ${currencySymbol}0 remaining (${hiddenZeroRemainingCount})`}
                      </button>
                    )}
                  </div>
                ) : (
                  <div style={{ overflowX: "auto", width: "100%" }}>
                    <table style={{ width: "100%", borderCollapse: "collapse", fontSize: "12.5px" }}>
                      <thead>
                        <tr style={{ background: "#0047AB", color: "#ffffff", position: "sticky", top: 0, zIndex: 2 }}>
                          <th style={{ padding: "9px 12px", textAlign: "left", fontWeight: 700, fontSize: "11.5px", whiteSpace: "nowrap" }}>Client</th>
                          <th style={{ padding: "9px 12px", textAlign: "left", fontWeight: 700, fontSize: "11.5px" }}>Job name</th>
                          <th style={{ padding: "9px 10px", textAlign: "left", fontWeight: 700, fontSize: "11.5px", whiteSpace: "nowrap" }}>Dates</th>
                          <th style={{ padding: "9px 10px", textAlign: "right", fontWeight: 700, fontSize: "11.5px", whiteSpace: "nowrap" }}>
                            {isInvoice ? "Revenue" : "Direct costs"}
                          </th>
                          <th style={{ padding: "9px 10px", textAlign: "right", fontWeight: 700, fontSize: "11.5px", whiteSpace: "nowrap" }}>
                            {isInvoice ? "Invoiced" : "Assigned"}
                          </th>
                          <th style={{ padding: "9px 10px", textAlign: "right", fontWeight: 700, fontSize: "11.5px", whiteSpace: "nowrap" }}>
                            {isInvoice ? "Left to invoice" : "Unassigned"}
                          </th>
                          <th style={{ padding: "9px 12px", textAlign: "right", fontWeight: 700, fontSize: "11.5px", whiteSpace: "nowrap" }}>Action</th>
                        </tr>
                      </thead>
                      <tbody>
                        {candidateJobs.map(({ job, score, limitAmount, committedAmount, remainingAmount }, idx) => {
                          const typeBadge = resolveJobTypeBadge(job);
                          const isMatch = score >= 60;
                          const rowBg = isMatch ? "#f0f7ff" : idx % 2 === 0 ? "#ffffff" : "#fbfcfe";
                          return (
                            <tr
                              key={job.id || job.jobUuid || `${job.client}-${job.jobName}`}
                              onClick={() => !saving && handlePickJob(job)}
                              style={{
                                background: rowBg,
                                borderBottom: "1px solid #e2e8f0",
                                cursor: saving ? "wait" : "pointer",
                              }}
                            >
                              <td style={{ padding: "9px 12px", fontWeight: 600, color: "#0f172a", verticalAlign: "top", whiteSpace: "nowrap" }}>
                                {job.client || "—"}
                              </td>
                              <td style={{ padding: "9px 12px", color: "#1e293b", verticalAlign: "top" }}>
                                <div style={{ display: "flex", alignItems: "center", gap: "6px", flexWrap: "wrap" }}>
                                  <span style={{ fontWeight: 600 }}>{job.displayJobName || job.jobName || "—"}</span>
                                  <span
                                    style={{
                                      fontSize: "10px",
                                      fontWeight: 700,
                                      padding: "1px 6px",
                                      borderRadius: "999px",
                                      background: typeBadge.bg,
                                      color: typeBadge.color,
                                      border: `1px solid ${typeBadge.border}`,
                                      whiteSpace: "nowrap",
                                    }}
                                  >
                                    {typeBadge.label}
                                  </span>
                                  {isMatch && (
                                    <span style={{ fontSize: "10px", fontWeight: 700, padding: "1px 6px", borderRadius: "999px", background: "#dbeafe", color: "#1d4ed8", border: "1px solid #93c5fd", whiteSpace: "nowrap" }}>
                                      Potential match
                                    </span>
                                  )}
                                  {job.projectCode && job.projectCode !== "-" && (
                                    <span style={{ fontSize: "10.5px", fontWeight: 600, color: "#64748b", whiteSpace: "nowrap" }}>
                                      [{job.projectCode}]
                                    </span>
                                  )}
                                  {job.isCompleted && (
                                    <span style={{ fontSize: "10px", fontWeight: 600, padding: "1px 5px", borderRadius: "4px", background: "#f1f5f9", color: "#475569", whiteSpace: "nowrap" }}>
                                      Completed
                                    </span>
                                  )}
                                </div>
                              </td>
                              <td style={{ padding: "9px 10px", color: "#475569", whiteSpace: "nowrap", fontSize: "12px", verticalAlign: "top" }}>
                                {formatJobDatesCompact(job)}
                              </td>
                              <td style={{ padding: "9px 10px", textAlign: "right", color: "#334155", fontVariantNumeric: "tabular-nums", whiteSpace: "nowrap", verticalAlign: "top" }}>
                                {formatDeepMoney(limitAmount, 0, currencySymbol, thousandsSeparator)}
                              </td>
                              <td style={{ padding: "9px 10px", textAlign: "right", color: "#475569", fontVariantNumeric: "tabular-nums", whiteSpace: "nowrap", verticalAlign: "top" }}>
                                {formatDeepMoney(committedAmount, 0, currencySymbol, thousandsSeparator)}
                              </td>
                              <td
                                style={{
                                  padding: "9px 10px",
                                  textAlign: "right",
                                  fontWeight: 700,
                                  color: remainingAmount > 0.005 ? "#0047AB" : "#64748b",
                                  fontVariantNumeric: "tabular-nums",
                                  whiteSpace: "nowrap",
                                  verticalAlign: "top",
                                }}
                              >
                                {formatDeepMoney(remainingAmount, 0, currencySymbol, thousandsSeparator)}
                              </td>
                              <td style={{ padding: "9px 12px", textAlign: "right", whiteSpace: "nowrap", verticalAlign: "top" }}>
                                <button
                                  type="button"
                                  disabled={saving}
                                  onClick={(e) => {
                                    e.stopPropagation();
                                    handlePickJob(job);
                                  }}
                                  style={{
                                    padding: "4px 10px",
                                    borderRadius: "5px",
                                    border: "1px solid #0047AB",
                                    background: isMatch ? "#0047AB" : "#ffffff",
                                    color: isMatch ? "#ffffff" : "#0047AB",
                                    fontSize: "11.5px",
                                    fontWeight: 700,
                                    cursor: saving ? "wait" : "pointer",
                                  }}
                                >
                                  Assign →
                                </button>
                              </td>
                            </tr>
                          );
                        })}
                      </tbody>
                    </table>
                  </div>
                )}
              </div>
            </>
          )}
        </div>
      </div>

      {placeholderPrompt && (
        <PlaceholderChoiceModal
          isOpen={true}
          type={isInvoice ? "invoice" : "expense"}
          job={placeholderPrompt.job}
          itemToPlace={normalizedItems[0]}
          itemsToPlace={normalizedItems}
          manualPlaceholders={placeholderPrompt.manualPlaceholders}
          onReplaceManual={(chosen) => {
            const ctx = placeholderPrompt;
            setPlaceholderPrompt(null);
            continueAfterPlaceholderStep(
              ctx.job,
              {
                slotNum: chosen.slotNumber || chosen.slotNum || 1,
                rowNumber: chosen.rowNumber || chosen.rowNum || null,
                ref: chosen.ref || "",
                appId: chosen.appId || "",
                desc: chosen.desc || chosen.description || "",
                amount: chosen.amount,
                allowReplaceBlankStatusRef: Boolean(chosen._isBlankStatusRef),
              },
              true,
              ctx.customRecharged
            );
          }}
          onUseAuto={() => {
            const ctx = placeholderPrompt;
            setPlaceholderPrompt(null);
            continueAfterPlaceholderStep(ctx.job, null, true, ctx.customRecharged);
          }}
          onClose={() => setPlaceholderPrompt(null)}
        />
      )}
    </>
  );
}
