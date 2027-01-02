import React, { useState, useEffect, useMemo, useRef } from "react";
import Spinner from "../../Spinner";
import { toast } from "../../../utils/toastManager";
import { sanitizeSpreadsheetTerms, stripCurrency } from "../../../utils/helpers";
import { formatClientNameDisplay } from "../../../utils/noClientNameHelpers";

const ROUND2 = (n) => Math.round((Number(n) || 0) * 100) / 100;

const fmtAmt2 = (n) => ROUND2(Number(n) || 0).toFixed(2);

function createEmptyLeg(billNet, billVatApp = "Yes", defaultCostCategory = "contractor") {
  return {
    localId: `leg_${Math.random().toString(36).slice(2, 10)}`,
    targetDomain: "job_expense",
    jobUuid: "",
    outgoingItemUuid: "",
    periodYm: new Date().toISOString().slice(0, 7),
    netAmount: billNet > 0 ? fmtAmt2(billNet) : "",
    vatApplicable: billVatApp,
    costCategory: defaultCostCategory === "passthrough" ? "passthrough" : "contractor",
    description: "",
    accountingLineIds: [],
    addToOverheadForecast: false,
  };
}

export default function BillLineSplitterPanel({
  clientId,
  clientName,
  accountingDirectCostId = null,
  externalAppId = "",
  billNetAmount = 0,
  billVatApplicable = "Yes",
  billLines = [],
  jobsList = [],
  currencySymbol = "£",
  thousandsSeparator = ",",
  isReadOnly = false,
  canAssign = false,
  onMutated,
}) {
  const [open, setOpen] = useState(false);
  const [loadingCtx, setLoadingCtx] = useState(false);
  const [contractors, setContractors] = useState([]);
  const [overheadCategories, setOverheadCategories] = useState([]);
  const [useDirectContractorCosts, setUseDirectContractorCosts] = useState(true);
  const [useDirectPassthroughCosts, setUseDirectPassthroughCosts] = useState(false);
  const [defaultCostCategory, setDefaultCostCategory] = useState("contractor");
  const [legs, setLegs] = useState([]);
  const [replaceExisting, setReplaceExisting] = useState(true);
  const [saving, setSaving] = useState(false);
  const [errorMsg, setErrorMsg] = useState("");

  const netTotal = useMemo(() => ROUND2(Number(billNetAmount) || 0), [billNetAmount]);
  const initDefaultsRef = useRef({ billLines, netTotal, billVatApplicable });
  initDefaultsRef.current = { billLines, netTotal, billVatApplicable };

  useEffect(() => {
    if (!open || (!accountingDirectCostId && !externalAppId)) return;
    let cancelled = false;
    const controller = new AbortController();
    setLoadingCtx(true);
    setErrorMsg("");
    const qs = new URLSearchParams({
      clientId: clientId || "",
      clientName: clientName || "",
      accountingDirectCostId: accountingDirectCostId || "",
      externalAppId: externalAppId || "",
    });
    fetch(`/api/portal/split-direct-cost?${qs.toString()}`, { signal: controller.signal })
      .then((r) => r.json())
      .then((json) => {
        if (cancelled) return;
        if (!json?.success) throw new Error(json?.error || "Failed loading split targets.");
        const { billLines: initLines, netTotal: initNetTotal, billVatApplicable: initVat } = initDefaultsRef.current;
        setContractors(Array.isArray(json.contractors) ? json.contractors : []);
        setOverheadCategories(Array.isArray(json.overheadCategories) ? json.overheadCategories : []);
        const nextUseContr = json.useDirectContractorCosts !== undefined ? Boolean(json.useDirectContractorCosts) : true;
        const nextUsePt = Boolean(json.useDirectPassthroughCosts);
        const nextDefaultCat = json.defaultCostCategory === "passthrough" ? "passthrough" : (nextUseContr ? "contractor" : nextUsePt ? "passthrough" : "contractor");
        setUseDirectContractorCosts(nextUseContr);
        setUseDirectPassthroughCosts(nextUsePt);
        setDefaultCostCategory(nextDefaultCat);
        const existingAllocs = Array.isArray(json.existingAllocations) ? json.existingAllocations : [];
        if (existingAllocs.length > 0) {
          setLegs(
            existingAllocs.map((a, idx) => {
              const targetDomain = String(a.target_domain || "outgoing_overhead");
              const rawCat = String(a.costCategory || a.cost_category || nextDefaultCat).trim().toLowerCase();
              return {
                localId: a.id ? `alloc_${a.id}` : `alloc_${idx}`,
                targetDomain,
                jobUuid: targetDomain === "job_expense" ? String(a.jobId || a.job_id || "") : "",
                outgoingItemUuid: targetDomain !== "job_expense" ? String(a.outgoing_item_id || "") : "",
                periodYm: String(a.period_ym || new Date().toISOString().slice(0, 7)).slice(0, 7),
                netAmount: fmtAmt2(a.net_amount),
                vatApplicable: a.vat_applicable || (Math.abs(Number(a.vat_amount) || 0) > 0.005 ? "Yes" : "No"),
                costCategory: rawCat === "passthrough" ? "passthrough" : "contractor",
                description: String(a.description || "").slice(0, 140),
                accountingLineIds: Array.isArray(a.accounting_line_ids) ? a.accounting_line_ids.map(String) : [],
                addToOverheadForecast: false,
              };
            })
          );
        } else if (Array.isArray(initLines) && initLines.length >= 2) {
          setLegs(
            initLines.slice(0, 10).map((li, idx) => ({
              localId: `line_${li.lineId || idx}`,
              targetDomain: "job_expense",
              jobUuid: "",
              outgoingItemUuid: "",
              periodYm: new Date().toISOString().slice(0, 7),
              netAmount: fmtAmt2(li.amountGbp ?? li.amount ?? 0),
              vatApplicable: Math.abs(Number(li.taxAmountGbp ?? li.taxAmount ?? 0)) > 0.005 ? "Yes" : "No",
              costCategory: nextDefaultCat,
              description: String(li.description || "").slice(0, 140),
              accountingLineIds: li.lineId ? [String(li.lineId)] : [],
              addToOverheadForecast: false,
            }))
          );
        } else {
          const half = ROUND2(initNetTotal / 2);
          setLegs([
            createEmptyLeg(half, initVat, nextDefaultCat),
            createEmptyLeg(ROUND2(initNetTotal - half), initVat, nextDefaultCat),
          ]);
        }
      })
      .catch((err) => {
        if (err?.name === "AbortError") return;
        if (!cancelled) setErrorMsg(sanitizeSpreadsheetTerms(err?.message || "Failed loading split targets."));
      })
      .finally(() => {
        if (!cancelled) setLoadingCtx(false);
      });
    return () => {
      cancelled = true;
      controller.abort();
    };
  }, [open, clientId, clientName, accountingDirectCostId, externalAppId]);

  const confirmedJobs = useMemo(
    () => (jobsList || []).filter((j) => j && String(j.type || j.tabType || "Confirmed").toLowerCase() === "confirmed" && (j.jobUuid || j.id)),
    [jobsList]
  );

  const allocatedSum = useMemo(
    () => ROUND2(legs.reduce((s, l) => s + (parseFloat(stripCurrency(l.netAmount, thousandsSeparator)) || 0), 0)),
    [legs, thousandsSeparator]
  );
  const remainder = ROUND2(netTotal - allocatedSum);

  if (isReadOnly || !canAssign || (!accountingDirectCostId && !externalAppId)) return null;

  const updateLeg = (localId, patch) => {
    setLegs((prev) => prev.map((l) => (l.localId === localId ? { ...l, ...patch } : l)));
  };

  const removeLeg = (localId) => {
    setLegs((prev) => (prev.length > 1 ? prev.filter((l) => l.localId !== localId) : prev));
  };

  const handleSubmit = async () => {
    setErrorMsg("");
    setSaving(true);
    try {
      const payloadLegs = legs.map((l) => ({
        targetDomain: l.targetDomain,
        jobUuid: l.targetDomain === "job_expense" ? l.jobUuid : null,
        outgoingItemUuid: l.targetDomain !== "job_expense" ? l.outgoingItemUuid : null,
        periodYm: l.periodYm,
        netAmount: parseFloat(stripCurrency(l.netAmount, thousandsSeparator)) || 0,
        vatApplicable: l.vatApplicable,
        ...(l.targetDomain === "job_expense" ? { costCategory: l.costCategory || defaultCostCategory } : {}),
        description: l.description,
        accountingLineIds: l.accountingLineIds || [],
        addToOverheadForecast: Boolean(l.addToOverheadForecast),
      }));
      const resp = await fetch("/api/portal/split-direct-cost", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          clientId: clientId || "",
          clientName: clientName || "",
          accountingDirectCostId: accountingDirectCostId || null,
          externalAppId: externalAppId || "",
          allocations: payloadLegs,
          replaceExistingAllocations: replaceExisting,
        }),
      });
      const json = await resp.json().catch(() => ({}));
      if (!resp.ok || !json?.success) {
        throw new Error(json?.error || "Could not save supplier bill split.");
      }
      toast.success(`Split saved across ${json.legsCreated} ${json.legsCreated === 1 ? "target" : "targets"}.`);
      setOpen(false);
      if (typeof onMutated === "function") await onMutated(json);
    } catch (err) {
      setErrorMsg(sanitizeSpreadsheetTerms(err?.message || "Could not save supplier bill split."));
    } finally {
      setSaving(false);
    }
  };

  return (
    <div style={{ marginTop: "10px" }}>
      {!open ? (
        <button
          type="button"
          onClick={() => setOpen(true)}
          style={{
            border: "1px solid #cbd5e1",
            background: "#ffffff",
            color: "#0f172a",
            borderRadius: "6px",
            padding: "5px 10px",
            fontSize: "var(--pma-text-sm, 12px)",
            fontWeight: 500,
            cursor: "pointer",
          }}
        >
          Split across jobs, contractors or overheads
        </button>
      ) : (
        <div
          style={{
            border: "1px solid #cbd5e1",
            borderRadius: "8px",
            padding: "12px",
            background: "#ffffff",
          }}
        >
          <div style={{ display: "flex", justifyContent: "space-between", alignItems: "center", gap: "8px", marginBottom: "8px" }}>
            <div style={{ fontSize: "var(--pma-text-sm, 12.5px)", fontWeight: 600, color: "#0f172a" }}>
              Split bill across targets
            </div>
            <button
              type="button"
              onClick={() => setOpen(false)}
              style={{ border: "none", background: "none", color: "#64748b", fontSize: "var(--pma-text-sm, 12px)", cursor: "pointer" }}
            >
              Close
            </button>
          </div>

          {loadingCtx ? (
            <div style={{ padding: "12px 0", display: "flex", alignItems: "center", gap: "8px", fontSize: "var(--pma-text-sm, 12px)", color: "#64748b" }}>
              <Spinner size={14} /> Loading available targets...
            </div>
          ) : (
            <div style={{ display: "flex", flexDirection: "column", gap: "8px" }}>
              {legs.map((leg) => (
                <div
                  key={leg.localId}
                  style={{
                    border: "1px solid #e2e8f0",
                    borderRadius: "6px",
                    padding: "8px",
                    background: "#f8fafc",
                    display: "flex",
                    flexDirection: "column",
                    gap: "6px",
                  }}
                >
                  <div style={{ display: "flex", flexWrap: "wrap", gap: "6px", alignItems: "center" }}>
                    <select
                      value={leg.targetDomain}
                      onChange={(e) => updateLeg(leg.localId, { targetDomain: e.target.value, jobUuid: "", outgoingItemUuid: "" })}
                      style={{ fontSize: "var(--pma-text-sm, 12px)", padding: "4px 6px", borderRadius: "5px", border: "1px solid #cbd5e1", background: "#fff" }}
                    >
                      <option value="job_expense">Confirmed job</option>
                      <option value="contractor_entry">Monthly contractor</option>
                      <option value="outgoing_overhead">Overhead category</option>
                    </select>

                    {leg.targetDomain === "job_expense" && (
                      <>
                        <select
                          value={leg.jobUuid}
                          onChange={(e) => updateLeg(leg.localId, { jobUuid: e.target.value })}
                          style={{ fontSize: "var(--pma-text-sm, 12px)", padding: "4px 6px", borderRadius: "5px", border: "1px solid #cbd5e1", background: "#fff", flex: "1 1 180px" }}
                        >
                          <option value="">Select job...</option>
                          {confirmedJobs.map((j) => (
                            <option key={j.jobUuid || j.id} value={j.jobUuid || j.id}>
                              {formatClientNameDisplay(j.client)} — {j.jobName}
                            </option>
                          ))}
                        </select>
                        {useDirectContractorCosts && useDirectPassthroughCosts && (
                          <select
                            aria-label="Category"
                            value={leg.costCategory || defaultCostCategory}
                            onChange={(e) => updateLeg(leg.localId, { costCategory: e.target.value })}
                            style={{ fontSize: "var(--pma-text-sm, 12px)", padding: "4px 6px", borderRadius: "5px", border: "1px solid #cbd5e1", background: "#fff" }}
                          >
                            <option value="contractor">Contractor</option>
                            <option value="passthrough">Pass-through</option>
                          </select>
                        )}
                      </>
                    )}

                    {leg.targetDomain === "contractor_entry" && (
                      <>
                        <select
                          value={leg.outgoingItemUuid}
                          onChange={(e) => updateLeg(leg.localId, { outgoingItemUuid: e.target.value })}
                          style={{ fontSize: "var(--pma-text-sm, 12px)", padding: "4px 6px", borderRadius: "5px", border: "1px solid #cbd5e1", background: "#fff", flex: "1 1 160px" }}
                        >
                          <option value="">Select contractor...</option>
                          {contractors.map((c) => (
                            <option key={c.id} value={c.id}>{c.name}</option>
                          ))}
                        </select>
                        <input
                          type="month"
                          value={leg.periodYm}
                          onChange={(e) => updateLeg(leg.localId, { periodYm: e.target.value })}
                          style={{ fontSize: "var(--pma-text-sm, 12px)", padding: "4px 6px", borderRadius: "5px", border: "1px solid #cbd5e1", background: "#fff" }}
                        />
                      </>
                    )}

                    {leg.targetDomain === "outgoing_overhead" && (
                      <>
                        <select
                          value={leg.outgoingItemUuid}
                          onChange={(e) => updateLeg(leg.localId, { outgoingItemUuid: e.target.value })}
                          style={{ fontSize: "var(--pma-text-sm, 12px)", padding: "4px 6px", borderRadius: "5px", border: "1px solid #cbd5e1", background: "#fff", flex: "1 1 160px" }}
                        >
                          <option value="">Select category...</option>
                          {overheadCategories.map((c) => (
                            <option key={c.id} value={c.id}>{c.name}</option>
                          ))}
                        </select>
                        <input
                          type="month"
                          value={leg.periodYm}
                          onChange={(e) => updateLeg(leg.localId, { periodYm: e.target.value })}
                          style={{ fontSize: "var(--pma-text-sm, 12px)", padding: "4px 6px", borderRadius: "5px", border: "1px solid #cbd5e1", background: "#fff" }}
                        />
                      </>
                    )}

                    <input
                      type="text"
                      inputMode="decimal"
                      value={leg.netAmount}
                      onChange={(e) => updateLeg(leg.localId, { netAmount: e.target.value })}
                      onBlur={(e) => {
                        const raw = stripCurrency(e.target.value, thousandsSeparator);
                        if (!raw) return;
                        const num = parseFloat(raw);
                        if (Number.isFinite(num)) updateLeg(leg.localId, { netAmount: fmtAmt2(num) });
                      }}
                      placeholder="Net amount"
                      style={{ width: "100px", fontSize: "var(--pma-text-sm, 12px)", padding: "4px 6px", borderRadius: "5px", border: "1px solid #cbd5e1", background: "#fff" }}
                    />
                    {legs.length > 1 && (
                      <button
                        type="button"
                        onClick={() => removeLeg(leg.localId)}
                        style={{ border: "none", background: "none", color: "#dc2626", fontSize: "var(--pma-text-sm, 12px)", cursor: "pointer" }}
                      >
                        Remove
                      </button>
                    )}
                  </div>
                  <input
                    type="text"
                    value={leg.description}
                    onChange={(e) => updateLeg(leg.localId, { description: e.target.value })}
                    placeholder="Description (optional)"
                    style={{ fontSize: "var(--pma-text-sm, 12px)", padding: "4px 6px", borderRadius: "5px", border: "1px solid #e2e8f0", background: "#fff" }}
                  />
                </div>
              ))}

              <div style={{ display: "flex", flexWrap: "wrap", justifyContent: "space-between", alignItems: "center", gap: "8px", fontSize: "var(--pma-text-sm, 12px)" }}>
                <button
                  type="button"
                  onClick={() => setLegs((prev) => [...prev, createEmptyLeg(Math.max(0, remainder), billVatApplicable, defaultCostCategory)])}
                  style={{ border: "1px dashed #94a3b8", background: "#fff", color: "#334155", borderRadius: "6px", padding: "4px 9px", fontSize: "var(--pma-text-sm, 12px)", cursor: "pointer" }}
                >
                  + Add leg
                </button>
                <span style={{ color: Math.abs(remainder) > 0.02 ? "#b45309" : "#15803d", fontWeight: 600 }}>
                  Allocated {currencySymbol}{allocatedSum.toFixed(2)} / {currencySymbol}{netTotal.toFixed(2)}
                  {Math.abs(remainder) > 0.02 ? ` (${currencySymbol}${remainder.toFixed(2)} remaining)` : ""}
                </span>
              </div>

              <label style={{ fontSize: "var(--pma-text-xs, 11.5px)", color: "#475569", display: "inline-flex", alignItems: "center", gap: "6px" }}>
                <input
                  type="checkbox"
                  checked={replaceExisting}
                  onChange={(e) => setReplaceExisting(e.target.checked)}
                />
                Replace any existing allocations for this bill
              </label>

              {errorMsg && <div style={{ fontSize: "var(--pma-text-sm, 12px)", color: "#b91c1c" }}>{errorMsg}</div>}

              <div style={{ display: "flex", gap: "8px", alignItems: "center" }}>
                <button
                  type="button"
                  disabled={saving}
                  onClick={handleSubmit}
                  style={{
                    border: "none",
                    background: "#2563eb",
                    color: "#ffffff",
                    borderRadius: "6px",
                    padding: "5px 12px",
                    fontSize: "var(--pma-text-sm, 12px)",
                    fontWeight: 600,
                    cursor: saving ? "not-allowed" : "pointer",
                    display: "inline-flex",
                    alignItems: "center",
                    gap: "6px",
                  }}
                >
                  {saving ? <Spinner size={12} /> : null}
                  Save split
                </button>
              </div>
            </div>
          )}
        </div>
      )}
    </div>
  );
}
