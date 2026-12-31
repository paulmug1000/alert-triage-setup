import React, { useState, useEffect, useMemo, useCallback, useRef } from "react";
import { sanitizeSpreadsheetTerms, parseLocaleNumberInput } from "../../utils/helpers";
import { useModalEscape } from "../../hooks/useModalEscape";
import { useMobileVisualViewport, scrollFieldIntoViewOnMobile, getSafeAreaOverlayPadding } from "../../hooks/useMobileVisualViewport";
import { toast } from "../../utils/toastManager";

const inputStyle = {
  width: "100%",
  minWidth: 0,
  boxSizing: "border-box",
  padding: "6px 8px",
  borderRadius: "6px",
  border: "1px solid #cbd5e1",
  fontSize: "var(--pma-text-sm, 12.5px)",
  background: "#ffffff",
  color: "#0f172a",
  fontFamily: "inherit",
};

const labelStyle = {
  display: "block",
  fontSize: "var(--pma-text-xs, 11.5px)",
  fontWeight: 600,
  color: "#475569",
  marginBottom: "3px",
};

function fmtMoney(val, sym = "£") {
  const n = Number(val) || 0;
  return `${sym}${n.toLocaleString("en-GB", { minimumFractionDigits: 0, maximumFractionDigits: 0 })}`;
}

function fmtYmLabel(ym) {
  const m = /^(\d{4})-(\d{2})$/.exec(String(ym || ""));
  if (!m) return ym || "";
  const names = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"];
  return `${names[parseInt(m[2], 10) - 1] || m[2]} ${m[1].slice(-2)}`;
}

function toPctStr(val) {
  const n = Number(val);
  if (!Number.isFinite(n)) return "0";
  const pct = n <= 1 && n >= 0 ? n * 100 : n;
  return String(Math.round(pct * 100) / 100);
}

export default function DirectorDividendsPanel({
  clientId,
  clientName = "",
  surface = "portal",
  dividendsMeta = null,
  employees = [],
  fyMonthsByYear = null,
  fyLabels = {},
  selectedYear = 1,
  onSelectYear,
  currencySymbol = "£",
  thousandsSeparator = ",",
  isReadOnly = false,
  isSysAdmin = false,
  onRefresh,
  onSchedulesChange = null,
  children,
}) {
  const cleanErr = useCallback((msg) => (isSysAdmin ? String(msg ?? "") : sanitizeSpreadsheetTerms(String(msg ?? ""))), [isSysAdmin]);
  const cleanErrRef = useRef(cleanErr);
  cleanErrRef.current = cleanErr;
  const onSchedulesChangeRef = useRef(onSchedulesChange);
  onSchedulesChangeRef.current = onSchedulesChange;
  const dividendsMetaRef = useRef(dividendsMeta);
  dividendsMetaRef.current = dividendsMeta;
  const apiUrl =
    surface === "pma"
      ? "/api/pma/employee-terms-and-dividends"
      : "/api/portal/employee-terms-and-dividends";

  const [schedules, setSchedules] = useState(() => (Array.isArray(dividendsMeta?.schedules) ? dividendsMeta.schedules : []));
  const [itemsBySched, setItemsBySched] = useState(() =>
    dividendsMeta?.itemsByScheduleId && typeof dividendsMeta.itemsByScheduleId === "object"
      ? dividendsMeta.itemsByScheduleId
      : {}
  );
  const [horizonYms, setHorizonYms] = useState(() =>
    Array.isArray(dividendsMeta?.horizonYms) ? dividendsMeta.horizonYms : []
  );
  const [viewMode, setViewMode] = useState(() =>
    Array.isArray(dividendsMeta?.schedules) && dividendsMeta.schedules.length > 0 ? "schedules" : "grid"
  );
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState("");
  const [modalOpen, setModalOpen] = useState(false);
  const mobileViewport = useMobileVisualViewport(Boolean(modalOpen));
  useModalEscape(Boolean(modalOpen), () => setModalOpen(false), { isSaving: Boolean(saving) });
  const [editingSchedId, setEditingSchedId] = useState(null);
  const [editingCell, setEditingCell] = useState(null); // { scheduleId, ym, value }

  const [draft, setDraft] = useState({
    directorName: "",
    employeeId: "",
    deliveryPct: "0",
    frequency: "monthly",
    defaultAmount: "",
    startYm: "",
    endYm: "",
    notes: "",
    generateSchedule: true,
  });

  const loadDivSeqRef = useRef(0);
  const loadDividends = useCallback(async () => {
    const reqSeq = ++loadDivSeqRef.current;
    if (!clientId) return;
    const qs = new URLSearchParams({ clientId });
    if (clientName) qs.set("clientName", clientName);
    try {
      const res = await fetch(`${apiUrl}?${qs.toString()}`);
      const json = await res.json();
      if (loadDivSeqRef.current !== reqSeq) return;
      if (!res.ok || !json?.success) {
        setError(cleanErrRef.current(json?.error || "Failed to load director dividends."));
        return;
      }
      const nextScheds = Array.isArray(json.dividendSchedules) ? json.dividendSchedules : [];
      setSchedules(nextScheds);
      onSchedulesChangeRef.current?.(nextScheds);
      setItemsBySched(json.dividendItemsByScheduleId || {});
      setHorizonYms(Array.isArray(json.horizonYms) ? json.horizonYms : []);
    } catch (err) {
      if (loadDivSeqRef.current !== reqSeq) return;
      setError(cleanErrRef.current(err?.message || "Failed to load director dividends."));
    }
  }, [clientId, clientName, apiUrl]);

  const hasFyMonthsProp = Boolean(
    fyMonthsByYear && Object.values(fyMonthsByYear).some((arr) => Array.isArray(arr) && arr.length > 0)
  );
  const fetchedHorizonForRef = useRef("");

  useEffect(() => {
    const meta = dividendsMetaRef.current;
    const hasMeta = Boolean(meta && Array.isArray(meta.schedules));
    const metaScheds = hasMeta ? meta.schedules : [];
    const metaItems = hasMeta && meta.itemsByScheduleId && typeof meta.itemsByScheduleId === "object" ? meta.itemsByScheduleId : {};
    const metaYms = hasMeta && Array.isArray(meta.horizonYms) ? meta.horizonYms : [];
    setError("");
    setModalOpen(false);
    setEditingCell(null);
    if (hasMeta) {
      setSchedules(metaScheds);
      onSchedulesChangeRef.current?.(metaScheds);
      setItemsBySched(metaItems);
      setHorizonYms(metaYms);
      if (metaScheds.length > 0 && !hasFyMonthsProp && metaYms.length === 0) {
        fetchedHorizonForRef.current = `${clientId}|${clientName}|${apiUrl}`;
        loadDividends();
      } else {
        fetchedHorizonForRef.current = "";
      }
      return;
    }
    setSchedules([]);
    setItemsBySched({});
    setHorizonYms([]);
    fetchedHorizonForRef.current = `${clientId}|${clientName}|${apiUrl}`;
    loadDividends();
  }, [clientId, clientName, apiUrl, hasFyMonthsProp, loadDividends]);

  useEffect(() => {
    if (viewMode !== "schedules" || hasFyMonthsProp || horizonYms.length > 0 || !clientId) return;
    const key = `${clientId}|${clientName}|${apiUrl}`;
    if (fetchedHorizonForRef.current === key) return;
    fetchedHorizonForRef.current = key;
    loadDividends();
  }, [viewMode, hasFyMonthsProp, horizonYms.length, clientId, clientName, apiUrl, loadDividends]);

  const activeFyYms = useMemo(() => {
    if (fyMonthsByYear && Array.isArray(fyMonthsByYear[selectedYear]) && fyMonthsByYear[selectedYear].length > 0) {
      return fyMonthsByYear[selectedYear];
    }
    const idxStart = Math.max(0, (Number(selectedYear) - 1) * 12);
    return horizonYms.slice(idxStart, idxStart + 12);
  }, [fyMonthsByYear, selectedYear, horizonYms]);

  const totals = useMemo(() => {
    const totalByYm = {};
    const delByYm = {};
    const nonDelByYm = {};
    for (const ym of activeFyYms) {
      totalByYm[ym] = 0;
      delByYm[ym] = 0;
      nonDelByYm[ym] = 0;
    }
    for (const s of schedules) {
      if (s?.is_active === false) continue;
      const list = itemsBySched[s.id] || [];
      for (const it of list) {
        if (!Object.prototype.hasOwnProperty.call(totalByYm, it.period_ym)) continue;
        const amt = Number(it.amount) || 0;
        const dp = Number(it.delivery_pct ?? s.delivery_pct ?? 0);
        totalByYm[it.period_ym] += amt;
        delByYm[it.period_ym] += amt * dp;
        nonDelByYm[it.period_ym] += amt * (1 - dp);
      }
    }
    const sumVals = (obj) => Object.values(obj).reduce((a, b) => a + (Number(b) || 0), 0);
    return {
      totalByYm,
      delByYm,
      nonDelByYm,
      totalFy: sumVals(totalByYm),
      delFy: sumVals(delByYm),
      nonDelFy: sumVals(nonDelByYm),
    };
  }, [schedules, itemsBySched, activeFyYms]);

  const openNewScheduleModal = () => {
    setEditingSchedId(null);
    setDraft({
      directorName: "",
      employeeId: "",
      deliveryPct: "0",
      frequency: "monthly",
      defaultAmount: "",
      startYm: activeFyYms[0] || "",
      endYm: "",
      notes: "",
      generateSchedule: true,
    });
    setModalOpen(true);
  };

  const openEditScheduleModal = (sched) => {
    setEditingSchedId(sched.id);
    setDraft({
      directorName: sched.director_name || "",
      employeeId: sched.employee_id || "",
      deliveryPct: toPctStr(sched.delivery_pct),
      frequency: sched.frequency || "monthly",
      defaultAmount: String(sched.default_amount ?? ""),
      startYm: sched.start_ym || "",
      endYm: sched.end_ym || "",
      notes: sched.notes || "",
      generateSchedule: false,
    });
    setModalOpen(true);
  };

  const handleSaveSchedule = async (e) => {
    e.preventDefault();
    if (isReadOnly) return;
    setSaving(true);
    setError("");
    try {
      const res = await fetch(apiUrl, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          action: "save_dividend_schedule",
          clientId,
          clientName,
          scheduleId: editingSchedId || null,
          generateSchedule: Boolean(draft.generateSchedule),
          scheduleData: {
            director_name: draft.directorName,
            employee_id: draft.employeeId || null,
            delivery_pct: `${draft.deliveryPct}%`,
            frequency: draft.frequency,
            default_amount: draft.defaultAmount || 0,
            start_ym: draft.startYm,
            end_ym: draft.endYm,
            is_active: true,
            notes: draft.notes,
          },
        }),
      });
      const json = await res.json();
      if (!res.ok || !json?.success) throw new Error(json?.error || "Failed to save director dividend schedule.");
      const nextScheds = Array.isArray(json.schedules) ? json.schedules : [];
      setSchedules(nextScheds);
      onSchedulesChangeRef.current?.(nextScheds);
      setItemsBySched(json.itemsByScheduleId || {});
      setModalOpen(false);
      setViewMode("schedules");
      toast.success("Director dividend schedule saved.");
      onRefresh?.();
    } catch (err) {
      setError(sanitizeSpreadsheetTerms(err?.message || "Failed to save director dividend schedule."));
    } finally {
      setSaving(false);
    }
  };

  const handleDeleteSchedule = async (scheduleId) => {
    if (isReadOnly || !scheduleId) return;
    setSaving(true);
    setError("");
    try {
      const res = await fetch(apiUrl, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          action: "delete_dividend_schedule",
          clientId,
          clientName,
          scheduleId,
        }),
      });
      const json = await res.json();
      if (!res.ok || !json?.success) throw new Error(json?.error || "Failed to delete director dividend schedule.");
      const nextScheds = Array.isArray(json.schedules) ? json.schedules : [];
      setSchedules(nextScheds);
      onSchedulesChangeRef.current?.(nextScheds);
      setItemsBySched(json.itemsByScheduleId || {});
      toast.success("Director dividend schedule removed.");
      onRefresh?.();
    } catch (err) {
      setError(sanitizeSpreadsheetTerms(err?.message || "Failed to delete director dividend schedule."));
    } finally {
      setSaving(false);
    }
  };

  const handleCommitCell = async (scheduleId, ym, rawVal) => {
    setEditingCell(null);
    if (isReadOnly) return;
    const rawStr = String(rawVal ?? "").trim();
    const num = rawStr === "" ? 0 : parseLocaleNumberInput(rawStr, thousandsSeparator);
    if (!Number.isFinite(num) || num < 0) return;
    try {
      const res = await fetch(apiUrl, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          action: "save_dividend_item_cell",
          clientId,
          clientName,
          scheduleId,
          periodYm: ym,
          amount: num,
        }),
      });
      const json = await res.json();
      if (!res.ok || !json?.success) throw new Error(json?.error || "Failed to save dividend amount.");
      setSchedules(Array.isArray(json.schedules) ? json.schedules : []);
      setItemsBySched(json.itemsByScheduleId || {});
      onRefresh?.();
    } catch (err) {
      toast.error(sanitizeSpreadsheetTerms(err?.message || "Failed to save dividend amount."));
    }
  };

  return (
    <div style={{ width: "100%" }}>
      <div
        style={{
          display: "flex",
          justifyContent: "space-between",
          alignItems: "center",
          flexWrap: "wrap",
          gap: "10px",
          background: "#ffffff",
          border: "1px solid #e2e8f0",
          borderBottom: viewMode === "schedules" ? "none" : "1px solid #e2e8f0",
          borderRadius: viewMode === "schedules" ? "8px 8px 0 0" : "8px",
          padding: "10px 14px",
          marginBottom: viewMode === "schedules" ? 0 : "8px",
        }}
      >
        <div style={{ display: "flex", alignItems: "center", gap: "8px", flexWrap: "wrap" }}>
          <span style={{ fontSize: "var(--pma-text-md, 14px)", fontWeight: 700, color: "#0047AB" }}>
            Director dividends
          </span>
          <div style={{ display: "inline-flex", borderRadius: "6px", border: "1px solid #cbd5e1", overflow: "hidden" }}>
            <button
              type="button"
              onClick={() => setViewMode("schedules")}
              style={{
                padding: "4px 10px",
                fontSize: "var(--pma-text-sm, 12px)",
                fontWeight: 600,
                border: "none",
                cursor: "pointer",
                background: viewMode === "schedules" ? "#0047AB" : "#f8fafc",
                color: viewMode === "schedules" ? "#ffffff" : "#475569",
              }}
            >
              Director schedules ({schedules.length})
            </button>
            <button
              type="button"
              onClick={() => setViewMode("grid")}
              style={{
                padding: "4px 10px",
                fontSize: "var(--pma-text-sm, 12px)",
                fontWeight: 600,
                border: "none",
                cursor: "pointer",
                background: viewMode === "grid" ? "#0047AB" : "#f8fafc",
                color: viewMode === "grid" ? "#ffffff" : "#475569",
              }}
            >
              Compiled monthly grid
            </button>
          </div>
        </div>
        <div style={{ display: "flex", alignItems: "center", gap: "8px", flexWrap: "wrap" }}>
          {viewMode === "schedules" && onSelectYear && Object.keys(fyLabels || {}).length > 0 && (
            <div style={{ display: "inline-flex", gap: "4px" }}>
              {Object.entries(fyLabels).map(([yrKey, lbl]) => {
                const yrNum = Number(yrKey);
                return (
                  <button
                    key={yrKey}
                    type="button"
                    onClick={() => onSelectYear(yrNum)}
                    style={{
                      padding: "4px 8px",
                      fontSize: "var(--pma-text-xs, 11.5px)",
                      fontWeight: 600,
                      borderRadius: "5px",
                      border: "1px solid #cbd5e1",
                      background: Number(selectedYear) === yrNum ? "#e0e7ff" : "#ffffff",
                      color: Number(selectedYear) === yrNum ? "#1e3a8a" : "#475569",
                      cursor: "pointer",
                    }}
                  >
                    {lbl}
                  </button>
                );
              })}
            </div>
          )}
          {!isReadOnly && (
            <button
              type="button"
              onClick={openNewScheduleModal}
              style={{
                padding: "5px 11px",
                borderRadius: "6px",
                border: "none",
                background: "#0047AB",
                color: "#ffffff",
                fontSize: "var(--pma-text-sm, 12px)",
                fontWeight: 600,
                cursor: "pointer",
              }}
            >
              Add director schedule
            </button>
          )}
        </div>
      </div>

      {viewMode === "schedules" ? (
        <div
          style={{
            background: "#ffffff",
            border: "1px solid #e2e8f0",
            borderRadius: "0 0 8px 8px",
            overflowX: "auto",
            padding: "12px 14px",
          }}
        >
          {error && (
            <div style={{ marginBottom: "10px", padding: "8px 10px", background: "#fef2f2", border: "1px solid #fecaca", color: "#b91c1c", borderRadius: "6px", fontSize: "var(--pma-text-sm, 12px)" }}>
              {error}
            </div>
          )}
          {schedules.length === 0 ? (
            <div style={{ fontSize: "var(--pma-text-sm, 12.5px)", color: "#64748b", padding: "12px 0" }}>
              No named director schedules created yet. Use &ldquo;Add director schedule&rdquo; to track dividends per director with independent delivery % splits, or edit directly in the compiled monthly grid.
            </div>
          ) : (
            <table style={{ width: "100%", borderCollapse: "collapse", fontSize: "var(--pma-text-xs, 12px)", minWidth: "780px" }}>
              <thead>
                <tr style={{ background: "#f8fafc", borderBottom: "1px solid #cbd5e1", color: "#334155" }}>
                  <th style={{ textAlign: "left", padding: "7px 8px", fontWeight: 700, minWidth: "160px" }}>Director</th>
                  <th style={{ textAlign: "right", padding: "7px 6px", fontWeight: 700 }}>Delivery %</th>
                  {activeFyYms.map((ym) => (
                    <th key={ym} style={{ textAlign: "right", padding: "7px 5px", fontWeight: 600 }}>
                      {fmtYmLabel(ym)}
                    </th>
                  ))}
                  <th style={{ textAlign: "right", padding: "7px 8px", fontWeight: 700 }}>FY total</th>
                  {!isReadOnly && <th style={{ textAlign: "center", padding: "7px 6px", width: "90px" }}>Actions</th>}
                </tr>
              </thead>
              <tbody>
                {schedules.map((s) => {
                  const list = itemsBySched[s.id] || [];
                  const byYm = new Map(list.map((it) => [it.period_ym, it]));
                  const fySum = activeFyYms.reduce((acc, ym) => acc + (Number(byYm.get(ym)?.amount) || 0), 0);
                  return (
                    <tr key={s.id} style={{ borderBottom: "1px solid #f1f5f9" }}>
                      <td style={{ padding: "6px 8px", fontWeight: 600, color: "#0f172a" }}>
                        <div>{s.director_name}</div>
                        <div style={{ fontSize: "var(--pma-text-xs, 11px)", color: "#64748b", fontWeight: 400 }}>
                          {s.frequency || "monthly"}
                          {Number(s.default_amount) > 0 ? ` · ${fmtMoney(s.default_amount, currencySymbol)}` : ""}
                        </div>
                      </td>
                      <td style={{ textAlign: "right", padding: "6px", color: "#475569" }}>
                        {toPctStr(s.delivery_pct)}%
                      </td>
                      {activeFyYms.map((ym) => {
                        const it = byYm.get(ym);
                        const val = Number(it?.amount) || 0;
                        const isEd = editingCell?.scheduleId === s.id && editingCell?.ym === ym;
                        return (
                          <td
                            key={`${s.id}_${ym}`}
                            onClick={() => {
                              if (!isReadOnly && !isEd) {
                                setEditingCell({ scheduleId: s.id, ym, value: val > 0 ? String(val) : "" });
                              }
                            }}
                            style={{
                              textAlign: "right",
                              padding: "4px 5px",
                              cursor: isReadOnly ? "default" : "pointer",
                              color: val > 0 ? "#0f172a" : "#94a3b8",
                            }}
                          >
                            {isEd ? (
                              <input
                                type="text"
                                autoFocus
                                value={editingCell.value}
                                onChange={(e) => setEditingCell((p) => ({ ...p, value: e.target.value }))}
                                onBlur={() => handleCommitCell(s.id, ym, editingCell.value)}
                                onKeyDown={(e) => {
                                  if (e.key === "Enter") handleCommitCell(s.id, ym, editingCell.value);
                                  if (e.key === "Escape") setEditingCell(null);
                                }}
                                style={{ ...inputStyle, padding: "2px 4px", textAlign: "right", fontSize: "var(--pma-text-sm, 11.5px)", width: "68px" }}
                              />
                            ) : (
                              <span>{val > 0 ? fmtMoney(val, currencySymbol) : "—"}</span>
                            )}
                          </td>
                        );
                      })}
                      <td style={{ textAlign: "right", padding: "6px 8px", fontWeight: 700, color: "#0f172a" }}>
                        {fmtMoney(fySum, currencySymbol)}
                      </td>
                      {!isReadOnly && (
                        <td style={{ textAlign: "center", padding: "6px" }}>
                          <button
                            type="button"
                            onClick={() => openEditScheduleModal(s)}
                            style={{ background: "none", border: "none", color: "#0047AB", fontSize: "var(--pma-text-xs, 11.5px)", fontWeight: 600, cursor: "pointer", marginRight: "6px" }}
                          >
                            Edit
                          </button>
                          <button
                            type="button"
                            disabled={saving}
                            onClick={() => handleDeleteSchedule(s.id)}
                            style={{ background: "none", border: "none", color: "#dc2626", fontSize: "var(--pma-text-xs, 11.5px)", fontWeight: 600, cursor: "pointer" }}
                          >
                            Remove
                          </button>
                        </td>
                      )}
                    </tr>
                  );
                })}
                <tr style={{ background: "#f8fafc", borderTop: "2px solid #cbd5e1", fontWeight: 700, color: "#0f172a" }}>
                  <td style={{ padding: "6px 8px" }}>Total dividends</td>
                  <td />
                  {activeFyYms.map((ym) => (
                    <td key={`tot_${ym}`} style={{ textAlign: "right", padding: "6px 5px" }}>
                      {fmtMoney(totals.totalByYm[ym] || 0, currencySymbol)}
                    </td>
                  ))}
                  <td style={{ textAlign: "right", padding: "6px 8px" }}>{fmtMoney(totals.totalFy, currencySymbol)}</td>
                  {!isReadOnly && <td />}
                </tr>
                <tr style={{ background: "#f8fafc", fontSize: "var(--pma-text-xs, 11.5px)", color: "#475569" }}>
                  <td style={{ padding: "4px 8px" }}>Delivery dividends</td>
                  <td />
                  {activeFyYms.map((ym) => (
                    <td key={`del_${ym}`} style={{ textAlign: "right", padding: "4px 5px" }}>
                      {fmtMoney(totals.delByYm[ym] || 0, currencySymbol)}
                    </td>
                  ))}
                  <td style={{ textAlign: "right", padding: "4px 8px", fontWeight: 600 }}>{fmtMoney(totals.delFy, currencySymbol)}</td>
                  {!isReadOnly && <td />}
                </tr>
                <tr style={{ background: "#f8fafc", fontSize: "var(--pma-text-xs, 11.5px)", color: "#475569" }}>
                  <td style={{ padding: "4px 8px" }}>Non-delivery dividends</td>
                  <td />
                  {activeFyYms.map((ym) => (
                    <td key={`nd_${ym}`} style={{ textAlign: "right", padding: "4px 5px" }}>
                      {fmtMoney(totals.nonDelByYm[ym] || 0, currencySymbol)}
                    </td>
                  ))}
                  <td style={{ textAlign: "right", padding: "4px 8px", fontWeight: 600 }}>{fmtMoney(totals.nonDelFy, currencySymbol)}</td>
                  {!isReadOnly && <td />}
                </tr>
              </tbody>
            </table>
          )}
        </div>
      ) : (
        <div>
          {schedules.length >= 2 && (
            <div style={{ marginBottom: "8px", padding: "8px 12px", background: "#eff6ff", border: "1px solid #bfdbfe", color: "#1e40af", borderRadius: "6px", fontSize: "var(--pma-text-sm, 12px)" }}>
              Compiled automatically from {schedules.length} active director schedules. Edit individual directors in the Director schedules view.
            </div>
          )}
          {children}
        </div>
      )}

      {modalOpen && (
        <div
          role="dialog"
          aria-modal="true"
          onClick={() => !saving && setModalOpen(false)}
          style={{
            position: "fixed",
            inset: 0,
            ...(mobileViewport ? { top: `${mobileViewport.offsetTop}px`, height: `${mobileViewport.height}px`, bottom: "auto" } : {}),
            background: "rgba(15, 23, 42, 0.55)",
            display: "flex",
            alignItems: "center",
            justifyContent: "center",
            zIndex: 10030,
            padding: getSafeAreaOverlayPadding(mobileViewport, 8, 16),
            boxSizing: "border-box",
            overscrollBehavior: "contain",
          }}
        >
          <div
            onClick={(e) => e.stopPropagation()}
            onFocusCapture={(e) => scrollFieldIntoViewOnMobile(e.target, e.currentTarget)}
            style={{
              background: "#ffffff",
              borderRadius: "10px",
              width: "100%",
              maxWidth: "480px",
              maxHeight: mobileViewport ? "100%" : "min(90dvh, 100%)",
              border: "1px solid #cbd5e1",
              boxShadow: "0 20px 35px rgba(15, 23, 42, 0.25)",
              overflowY: "auto",
              WebkitOverflowScrolling: "touch",
            }}
          >
            <div style={{ padding: "12px 18px", background: "#0047AB", color: "#ffffff", display: "flex", justifyContent: "space-between", alignItems: "center" }}>
              <h3 style={{ margin: 0, fontSize: "var(--pma-text-lg, 15px)", fontWeight: 700 }}>
                {editingSchedId ? "Edit director dividend schedule" : "Add director dividend schedule"}
              </h3>
              <button type="button" onClick={() => setModalOpen(false)} style={{ background: "none", border: "none", color: "#ffffff", fontSize: "var(--pma-text-xl, 18px)", cursor: "pointer" }}>
                ✕
              </button>
            </div>
            <form onSubmit={handleSaveSchedule} style={{ padding: "16px 18px", display: "flex", flexDirection: "column", gap: "10px" }}>
              {error && (
                <div style={{ padding: "8px 10px", background: "#fef2f2", border: "1px solid #fecaca", color: "#b91c1c", borderRadius: "6px", fontSize: "var(--pma-text-sm, 12px)" }}>
                  {error}
                </div>
              )}
              <div>
                <label style={labelStyle}>Director name *</label>
                <input
                  type="text"
                  required
                  value={draft.directorName}
                  onChange={(e) => setDraft((p) => ({ ...p, directorName: e.target.value }))}
                  placeholder="e.g. Jane Smith"
                  style={inputStyle}
                />
              </div>
              <div style={{ display: "grid", gridTemplateColumns: "1fr 1fr", gap: "10px" }}>
                <div>
                  <label style={labelStyle}>Link employee (optional)</label>
                  <select
                    value={draft.employeeId}
                    onChange={(e) => setDraft((p) => ({ ...p, employeeId: e.target.value }))}
                    style={inputStyle}
                  >
                    <option value="">Not linked</option>
                    {(employees || [])
                      .filter((emp) => emp?.employeeUuid || emp?.id)
                      .map((emp) => {
                        const eid = emp.employeeUuid || emp.id;
                        const nm = emp.name || emp.cells?.[0] || "Employee";
                        return (
                          <option key={eid} value={eid}>
                            {nm}
                          </option>
                        );
                      })}
                  </select>
                </div>
                <div>
                  <label style={labelStyle}>Delivery %</label>
                  <input
                    type="text"
                    value={draft.deliveryPct}
                    onChange={(e) => setDraft((p) => ({ ...p, deliveryPct: e.target.value }))}
                    placeholder="50"
                    style={inputStyle}
                  />
                </div>
                <div>
                  <label style={labelStyle}>Frequency</label>
                  <select
                    value={draft.frequency}
                    onChange={(e) => setDraft((p) => ({ ...p, frequency: e.target.value }))}
                    style={inputStyle}
                  >
                    <option value="monthly">Monthly</option>
                    <option value="quarterly">Quarterly</option>
                    <option value="annual">Annual</option>
                    <option value="custom">Custom</option>
                  </select>
                </div>
                <div>
                  <label style={labelStyle}>Default amount ({currencySymbol})</label>
                  <input
                    type="text"
                    value={draft.defaultAmount}
                    onChange={(e) => setDraft((p) => ({ ...p, defaultAmount: e.target.value }))}
                    placeholder="2000"
                    style={inputStyle}
                  />
                </div>
                <div>
                  <label style={labelStyle}>Start month (YYYY-MM)</label>
                  <input
                    type="text"
                    value={draft.startYm}
                    onChange={(e) => setDraft((p) => ({ ...p, startYm: e.target.value }))}
                    placeholder="2026-04"
                    style={inputStyle}
                  />
                </div>
                <div>
                  <label style={labelStyle}>End month (optional)</label>
                  <input
                    type="text"
                    value={draft.endYm}
                    onChange={(e) => setDraft((p) => ({ ...p, endYm: e.target.value }))}
                    placeholder="2028-03"
                    style={inputStyle}
                  />
                </div>
              </div>
              <label style={{ display: "inline-flex", alignItems: "center", gap: "6px", fontSize: "var(--pma-text-sm, 12px)", color: "#334155", cursor: "pointer" }}>
                <input
                  type="checkbox"
                  checked={draft.generateSchedule}
                  onChange={(e) => setDraft((p) => ({ ...p, generateSchedule: e.target.checked }))}
                />
                <span>Generate planned monthly amounts across the horizon</span>
              </label>
              <div style={{ display: "flex", justifyContent: "flex-end", gap: "8px", marginTop: "8px" }}>
                <button
                  type="button"
                  disabled={saving}
                  onClick={() => setModalOpen(false)}
                  style={{ padding: "7px 14px", borderRadius: "6px", border: "1px solid #cbd5e1", background: "#ffffff", color: "#334155", fontSize: "var(--pma-text-sm, 12.5px)", fontWeight: 600, cursor: "pointer" }}
                >
                  Cancel
                </button>
                <button
                  type="submit"
                  disabled={saving}
                  style={{ padding: "7px 16px", borderRadius: "6px", border: "none", background: "#0047AB", color: "#ffffff", fontSize: "var(--pma-text-sm, 12.5px)", fontWeight: 600, cursor: saving ? "wait" : "pointer" }}
                >
                  {saving ? "Saving..." : "Save schedule"}
                </button>
              </div>
            </form>
          </div>
        </div>
      )}
    </div>
  );
}
