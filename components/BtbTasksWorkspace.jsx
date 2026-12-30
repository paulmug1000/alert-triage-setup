import React, { useState, useEffect, useCallback, useMemo, useRef } from "react";
import Spinner from "./Spinner";
import {
  BTB_DASHNOS_PARTNERS,
  BTB_PARTNERS,
  DEFAULT_BTB_CONVERSATIONS_CELL,
  buildPotentialInvoicesEmailText,
  buildWinFeesEmailText,
  computeBdFeesRowAllocations,
  formatBdFeesMonthHeader,
  formatFullMonthYear,
  getCurrentMonthYm,
  getMonthEndYmd,
  getPreviousMonthYm,
  round2,
  shiftMonthYm,
} from "../utils/btbTasksHelpers";
import { toast, dismissToast } from "../utils/toastManager";

function fmtGBP(val) {
  const n = Number(val);
  if (!Number.isFinite(n)) return "—";
  const sign = n < 0 ? "-" : "";
  return `${sign}£${Math.abs(n).toLocaleString("en-GB", { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`;
}

function fmtDateShort(iso) {
  if (!iso) return "";
  const dt = new Date(iso);
  if (Number.isNaN(dt.getTime())) return "";
  return dt.toLocaleString("en-GB", {
    day: "2-digit",
    month: "short",
    hour: "2-digit",
    minute: "2-digit",
  });
}

function addDaysYmd(ymd, days) {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(String(ymd || ""))) return "";
  const [y, m, d] = ymd.split("-").map(Number);
  const dt = new Date(Date.UTC(y, m - 1, d + days));
  return `${dt.getUTCFullYear()}-${String(dt.getUTCMonth() + 1).padStart(2, "0")}-${String(dt.getUTCDate()).padStart(2, "0")}`;
}

const cardStyle = {
  background: "#ffffff",
  border: "1px solid #e2e8f0",
  borderRadius: "10px",
  padding: "16px 20px",
  boxShadow: "0 1px 2px rgba(15, 23, 42, 0.04)",
};

const btnPrimary = {
  background: "#0047AB",
  color: "#ffffff",
  border: "1px solid #0047AB",
  borderRadius: "6px",
  padding: "7px 14px",
  fontSize: "13px",
  fontWeight: 600,
  cursor: "pointer",
  display: "inline-flex",
  alignItems: "center",
  gap: "6px",
};

const btnSecondary = {
  background: "#ffffff",
  color: "#1e293b",
  border: "1px solid #cbd5e1",
  borderRadius: "6px",
  padding: "6px 12px",
  fontSize: "12.5px",
  fontWeight: 600,
  cursor: "pointer",
  display: "inline-flex",
  alignItems: "center",
  gap: "6px",
};

const inputStyle = {
  padding: "6px 9px",
  fontSize: "12.5px",
  border: "1px solid #cbd5e1",
  borderRadius: "5px",
  color: "#0f172a",
  background: "#ffffff",
  boxSizing: "border-box",
};

export default function BtbTasksWorkspace({ onBack }) {
  const [activeTab, setActiveTab] = useState("monthly_close");
  const [closeMonthYm, setCloseMonthYm] = useState(() => getPreviousMonthYm());
  const [potentialMonthYm, setPotentialMonthYm] = useState(() => getCurrentMonthYm());
  const [activeStep, setActiveStep] = useState(1);

  const [workspace, setWorkspace] = useState(null);
  const [wsLoading, setWsLoading] = useState(false);
  const [busyAction, setBusyAction] = useState("");
  const [errorMsg, setErrorMsg] = useState("");
  const setBanner = useCallback((next) => {
    if (!next || !next.text) {
      dismissToast("btb-tasks");
      return;
    }
    const t = next.type === "warning" ? "warning" : next.type === "error" ? "error" : "success";
    toast[t](next.text, { id: "btb-tasks" });
  }, []);

  // Conversations utility card state
  const [editingConvCell, setEditingConvCell] = useState(false);
  const [convCellDraft, setConvCellDraft] = useState(DEFAULT_BTB_CONVERSATIONS_CELL);
  const [showConvList, setShowConvList] = useState(false);

  // Step 1 editable state
  const [s1DeliveredYmd, setS1DeliveredYmd] = useState("");
  const [s1NumberAsOf, setS1NumberAsOf] = useState("");

  // Step 2 editable state
  const [s2CashParts, setS2CashParts] = useState([]);
  const [s2CashOverride, setS2CashOverride] = useState("");
  const [s2LoanSource, setS2LoanSource] = useState("intercompany"); // intercompany | dla | manual | skip
  const [s2DirectorsLoan, setS2DirectorsLoan] = useState("");
  const [s2Ar, setS2Ar] = useState("");
  const [s2Ap, setS2Ap] = useState("");
  const [s2TaxItems, setS2TaxItems] = useState([]);
  const [s2TaxNote, setS2TaxNote] = useState("");
  const [showPulseTaxRef, setShowPulseTaxRef] = useState(false);

  // Step 3 & Step 3b editable state
  const [s3Rows, setS3Rows] = useState([]);
  const [s3AllowDuplicate, setS3AllowDuplicate] = useState(false);
  const [s3Bills, setS3Bills] = useState([]);
  const [s3UpdateBdOnCreate, setS3UpdateBdOnCreate] = useState(true);

  // Step 4 editable state
  const [s4BillsByPartner, setS4BillsByPartner] = useState({ charli: [], will: [], gareth: [], patrick: [] });
  const [s4EarningsManual, setS4EarningsManual] = useState({ charli: "", will: "", gareth: "", patrick: "" });
  const [s4EarningsNotes, setS4EarningsNotes] = useState({ charli: "", will: "", gareth: "", patrick: "" });
  const [s4WinFeesManual, setS4WinFeesManual] = useState({ charli: "", will: "", gareth: "", patrick: "" });
  const [s4WinFeesNotes, setS4WinFeesNotes] = useState({ charli: "", will: "", gareth: "", patrick: "" });

  // Step 5 editable state
  const [s5Deadline, setS5Deadline] = useState("by COB on Thursday (10th)");
  const [s5EmailText, setS5EmailText] = useState("");
  const [s5EmailDirty, setS5EmailDirty] = useState(false);
  const [copiedKey, setCopiedKey] = useState("");

  // Tab 2: Payment tracker state
  const [trackerItems, setTrackerItems] = useState([]);
  const [trackerLoading, setTrackerLoading] = useState(false);
  const [includePaidRecent, setIncludePaidRecent] = useState(false);
  const [trackerSelected, setTrackerSelected] = useState({});
  const [trackerDraftText, setTrackerDraftText] = useState({});

  // Tab 3: Potential invoices email state
  const [potentialItems, setPotentialItems] = useState([]);
  const [potentialLoading, setPotentialLoading] = useState(false);
  const [includeEndingUninvoiced, setIncludeEndingUninvoiced] = useState(false);
  const [potentialEmailText, setPotentialEmailText] = useState("");
  const [potentialEmailDirty, setPotentialEmailDirty] = useState(false);
  const [newManualLine, setNewManualLine] = useState("");

  const rebuildXeroDraftBillsFromRows = useCallback((rowsList, wsData) => {
    const ym = wsData?.monthYm || closeMonthYm;
    const monthEnd = getMonthEndYmd(ym);
    const dueEnd = addDaysYmd(monthEnd, 14);
    const hdr = formatBdFeesMonthHeader(ym);
    const existingXero = wsData?.step3?.existingXeroWinFeeBills || [];
    const contacts = wsData?.step3?.partnerContacts || {};

    const nextBills = BTB_PARTNERS.map((p) => {
      const lines = [];
      for (const r of rowsList || []) {
        if (r.included === false) continue;
        const alloc = computeBdFeesRowAllocations(r);
        const amt = round2(alloc.byPartner[p.key] || 0);
        if (amt > 0.005) {
          lines.push({
            description: `Win fees: ${r.displayClientName} - ${r.displayJobName}`,
            amount: amt,
          });
        }
      }
      const totalAmt = round2(lines.reduce((s, l) => s + l.amount, 0));
      const existingMatch = existingXero.find((eb) => eb.partnerKey === p.key);
      return {
        partnerKey: p.key,
        partnerName: p.name,
        contactId: contacts[p.key]?.contactId || "",
        contactName: contacts[p.key]?.contactName || p.xeroContacts[0],
        taxType: p.defaultTaxType,
        invoiceNumber: `Win fees - ${hdr}`,
        reference: `${hdr} win fees`,
        dateYmd: monthEnd,
        dueDateYmd: dueEnd,
        lines,
        totalAmt,
        existingMatch: existingMatch || null,
        included: totalAmt > 0.005 && !existingMatch,
      };
    }).filter((b) => b.lines.length > 0);
    setS3Bills(nextBills);
  }, [closeMonthYm]);

  const hydrateWorkspaceState = useCallback((data) => {
    setWorkspace(data);
    if (data.conversations?.targetCell) {
      setConvCellDraft(data.conversations.targetCell);
    }

    // Step 1
    setS1DeliveredYmd(data.step1?.proposedDeliveredA5Ymd || "");
    setS1NumberAsOf(data.step1?.proposedNumberA165 || "");

    // Step 2
    const p2 = data.step2?.proposed || {};
    setS2CashParts(p2.cashParts || []);
    setS2CashOverride("");
    if (p2.xeroIntercompanyLoan !== null && p2.xeroIntercompanyLoan !== undefined) {
      setS2LoanSource("intercompany");
      setS2DirectorsLoan(String(p2.xeroIntercompanyLoan));
    } else {
      setS2LoanSource("skip");
      setS2DirectorsLoan(String(data.step2?.currentSheet?.directorsLoan ?? ""));
    }
    setS2Ar(String(p2.accountsReceivable ?? 0));
    setS2Ap(String(Math.abs(Number(p2.accountsPayable ?? 0))));
    setS2TaxItems(p2.taxAccrualItems || []);
    setS2TaxNote(p2.taxAccrualNote || "");

    // Step 3
    const rows3 = (data.step3?.rows || []).map((r, i) => ({
      ...r,
      rowKey: r.id || `r_${i}`,
    }));
    setS3Rows(rows3);
    setS3AllowDuplicate(false);
    rebuildXeroDraftBillsFromRows(rows3, data);

    // Step 4
    setS4BillsByPartner(
      data.step4?.candidateEarningsBillsByPartner || { charli: [], will: [], gareth: [], patrick: [] }
    );
    const defaultWinMap = {};
    for (const p of BTB_DASHNOS_PARTNERS) {
      const list = data.step4?.defaultWinFeeItemsByPartner?.[p.key] || [];
      const sum = round2(list.reduce((acc, it) => acc + (Number(it.amount) || 0), 0));
      defaultWinMap[p.key] = sum > 0 ? String(sum) : "0";
    }
    setS4WinFeesManual(defaultWinMap);
    setS4EarningsManual({ charli: "", will: "", gareth: "", patrick: "" });
    setS4EarningsNotes({ charli: "", will: "", gareth: "", patrick: "" });
    setS4WinFeesNotes({ charli: "", will: "", gareth: "", patrick: "" });

    // Step 5
    const dl = data.step5?.deadlineText || "by COB on Thursday (10th)";
    setS5Deadline(dl);
    setS5EmailText(data.step5?.emailText || buildWinFeesEmailText({ monthYm: data.monthYm, rows: rows3, deadlineText: dl }));
    setS5EmailDirty(false);
  }, [rebuildXeroDraftBillsFromRows]);

  const wsReqSeqRef = useRef(0);
  const trackerReqSeqRef = useRef(0);
  const potentialReqSeqRef = useRef(0);

  const loadWorkspace = useCallback(async (monthYmOverride = closeMonthYm) => {
    const reqSeq = ++wsReqSeqRef.current;
    setWsLoading(true);
    setErrorMsg("");
    try {
      const params = new URLSearchParams({ mode: "workspace", monthYm: monthYmOverride });
      const res = await fetch(`/api/pma/btb-tasks?${params.toString()}`);
      const json = await res.json();
      if (wsReqSeqRef.current !== reqSeq) return;
      if (!res.ok || !json.success) {
        throw new Error(json.error || "Failed to load Beyond the Blueprint workspace.");
      }
      hydrateWorkspaceState(json);
    } catch (err) {
      if (wsReqSeqRef.current !== reqSeq) return;
      setErrorMsg(err?.message || "Failed to load Beyond the Blueprint workspace.");
    } finally {
      if (wsReqSeqRef.current === reqSeq) setWsLoading(false);
    }
  }, [closeMonthYm, hydrateWorkspaceState]);

  const loadPaymentTracker = useCallback(async (paidFlag = includePaidRecent) => {
    const reqSeq = ++trackerReqSeqRef.current;
    setTrackerLoading(true);
    setErrorMsg("");
    try {
      const params = new URLSearchParams({
        mode: "payment_tracker",
        includePaidRecent: paidFlag ? "1" : "0",
      });
      const res = await fetch(`/api/pma/btb-tasks?${params.toString()}`);
      const json = await res.json();
      if (trackerReqSeqRef.current !== reqSeq) return;
      if (!res.ok || !json.success) {
        throw new Error(json.error || "Failed to load BD fees payment tracker.");
      }
      const items = json.items || [];
      setTrackerItems(items);
      const sel = {};
      const drafts = {};
      for (const it of items) {
        sel[it.id] = Boolean(it.changed);
        drafts[it.id] = it.proposedStatus || it.currentStatus || "";
      }
      setTrackerSelected(sel);
      setTrackerDraftText(drafts);
    } catch (err) {
      if (trackerReqSeqRef.current !== reqSeq) return;
      setErrorMsg(err?.message || "Failed to load BD fees payment tracker.");
    } finally {
      if (trackerReqSeqRef.current === reqSeq) setTrackerLoading(false);
    }
  }, [includePaidRecent]);

  const loadPotentialInvoices = useCallback(async (ym = potentialMonthYm, includeUninv = includeEndingUninvoiced) => {
    const reqSeq = ++potentialReqSeqRef.current;
    setPotentialLoading(true);
    setErrorMsg("");
    try {
      const params = new URLSearchParams({
        mode: "potential_invoices",
        monthYm: ym,
        includeEndingUninvoiced: includeUninv ? "1" : "0",
      });
      const res = await fetch(`/api/pma/btb-tasks?${params.toString()}`);
      const json = await res.json();
      if (potentialReqSeqRef.current !== reqSeq) return;
      if (!res.ok || !json.success) {
        throw new Error(json.error || "Failed to load potential invoices.");
      }
      setPotentialItems(json.items || []);
      setPotentialEmailText(json.emailText || "");
      setPotentialEmailDirty(false);
    } catch (err) {
      if (potentialReqSeqRef.current !== reqSeq) return;
      setErrorMsg(err?.message || "Failed to load potential invoices.");
    } finally {
      if (potentialReqSeqRef.current === reqSeq) setPotentialLoading(false);
    }
  }, [potentialMonthYm, includeEndingUninvoiced]);

  useEffect(() => {
    loadWorkspace(closeMonthYm);
  }, [closeMonthYm, loadWorkspace]);

  useEffect(() => {
    if (activeTab === "payment_tracker" && trackerItems.length === 0 && !trackerLoading) {
      loadPaymentTracker(includePaidRecent);
    } else if (activeTab === "potential_invoices" && potentialItems.length === 0 && !potentialLoading) {
      loadPotentialInvoices(potentialMonthYm, includeEndingUninvoiced);
    }
  }, [activeTab, trackerItems.length, trackerLoading, includePaidRecent, loadPaymentTracker, potentialItems.length, potentialLoading, potentialMonthYm, includeEndingUninvoiced, loadPotentialInvoices]);

  // Keep Step 4 win fees and Step 5 email synced with Step 3 edits unless manually edited
  useEffect(() => {
    if (!workspace) return;
    if (!s5EmailDirty) {
      setS5EmailText(
        buildWinFeesEmailText({
          monthYm: workspace.monthYm || closeMonthYm,
          rows: s3Rows,
          deadlineText: s5Deadline,
        })
      );
    }
  }, [s3Rows, s5Deadline, s5EmailDirty, workspace, closeMonthYm]);

  const s3SummaryTotals = useMemo(() => {
    const totals = { total: 0, patrick: 0, gareth: 0, will: 0, charli: 0, other: 0 };
    for (const r of s3Rows) {
      if (r.included === false) continue;
      const alloc = computeBdFeesRowAllocations(r);
      totals.total = round2(totals.total + alloc.totalWinFee);
      totals.patrick = round2(totals.patrick + alloc.byPartner.patrick);
      totals.gareth = round2(totals.gareth + alloc.byPartner.gareth);
      totals.will = round2(totals.will + alloc.byPartner.will);
      totals.charli = round2(totals.charli + alloc.byPartner.charli);
      totals.other = round2(totals.other + alloc.byPartner.other);
    }
    return totals;
  }, [s3Rows]);

  const postAction = async (action, payload) => {
    setBusyAction(action);
    setErrorMsg("");
    dismissToast("btb-tasks-error");
    setBanner(null);
    try {
      const res = await fetch("/api/pma/btb-tasks", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ action, ...payload }),
      });
      const json = await res.json();
      if (!res.ok || json.success === false) {
        throw new Error(json.error || "Action failed.");
      }
      return json;
    } catch (err) {
      toast.error(err?.message || "Action failed.", { id: "btb-tasks-error" });
      return null;
    } finally {
      setBusyAction("");
    }
  };

  const handleCopyText = async (text, key) => {
    try {
      await navigator.clipboard.writeText(text);
      setCopiedKey(key);
      setTimeout(() => setCopiedKey(""), 2200);
    } catch {
      toast.error("Could not access clipboard. Select the text and copy manually.", { id: "btb-tasks-error" });
    }
  };

  // Conversations actions
  const handleSaveConvCell = async (syncNow = false) => {
    const res = await postAction("update_conversations_config", {
      targetCell: convCellDraft,
      syncNow,
    });
    if (res?.conversations) {
      setWorkspace((prev) => (prev ? { ...prev, conversations: res.conversations } : prev));
      setEditingConvCell(false);
      setBanner({
        type: "success",
        text: syncNow
          ? `Synced ${res.conversations.storedCount ?? ""} active conversations to ${res.conversations.targetCell}.`
          : `Updated active conversations destination cell to ${res.conversations.targetCell}.`,
      });
    }
  };

  // Step 1 submit
  const handleApplyStep1 = async () => {
    const res = await postAction("apply_step1_dates", {
      monthYm: closeMonthYm,
      deliveredDateYmd: s1DeliveredYmd,
      numberAsOfText: s1NumberAsOf,
    });
    if (res) {
      setBanner({ type: "success", text: `Updated Delivered!A5 and Number!A165 for ${formatFullMonthYear(closeMonthYm)}.` });
      await loadWorkspace(closeMonthYm);
      setActiveStep(2);
    }
  };

  // Step 2 live totals & submit
  const s2LiveTotals = useMemo(() => {
    const cashVal =
      s2CashOverride !== ""
        ? Number(s2CashOverride) || 0
        : (s2CashParts || []).reduce((s, p) => s + (Number(p.balance) || 0), 0);
    const loanVal = s2LoanSource === "skip" ? Number(workspace?.step2?.currentSheet?.directorsLoan || 0) : Number(s2DirectorsLoan) || 0;
    const arVal = Number(s2Ar) || 0;
    const subAssets = round2(cashVal + loanVal + arVal);

    const apVal = -Math.abs(Number(s2Ap) || 0);
    const taxVal = round2(
      (s2TaxItems || [])
        .filter((it) => it.included !== false)
        .reduce((s, it) => s - (Number(it.amount) || 0), 0)
    );
    const ovhVal = Number(workspace?.step2?.currentSheet?.overheadsForFy || 0);
    const subLiab = round2(apVal + taxVal + ovhVal);
    return { cashVal: round2(cashVal), loanVal: round2(loanVal), arVal: round2(arVal), subAssets, apVal: round2(apVal), taxVal, ovhVal, subLiab, netCash: round2(subAssets + subLiab) };
  }, [s2CashOverride, s2CashParts, s2LoanSource, s2DirectorsLoan, s2Ar, s2Ap, s2TaxItems, workspace]);

  const handleApplyStep2 = async () => {
    const res = await postAction("apply_step2_balance_sheet", {
      monthYm: closeMonthYm,
      cashParts: s2CashParts,
      cashOverride: s2CashOverride !== "" ? Number(s2CashOverride) : null,
      directorsLoan: s2LoanSource === "skip" ? null : Number(s2DirectorsLoan),
      updateDirectorsLoan: s2LoanSource !== "skip",
      accountsReceivable: Number(s2Ar) || 0,
      accountsPayable: Number(s2Ap) || 0,
      taxAccrualItems: s2TaxItems,
      taxAccrualNote: s2TaxNote,
    });
    if (res) {
      setBanner({ type: "success", text: "Updated Number balance sheet figures and tax accrual note." });
      await loadWorkspace(closeMonthYm);
      setActiveStep(3);
    }
  };

  // Step 3 submit
  const handleApplyStep3BdFees = async () => {
    const res = await postAction("apply_step3_bd_fees", {
      monthYm: closeMonthYm,
      rows: s3Rows,
      allowDuplicateMonth: s3AllowDuplicate,
    });
    if (res) {
      setBanner({
        type: "success",
        text: `Appended ${res.rowCount} win-fee row(s) to BD fees (rows ${res.monthHeaderRow1}–${res.totalRow1}).`,
      });
      await loadWorkspace(closeMonthYm);
    }
  };

  const handleCreateXeroBills = async () => {
    const res = await postAction("create_xero_win_fee_bills", {
      monthYm: closeMonthYm,
      bills: s3Bills,
      updateBdFeesStatuses: s3UpdateBdOnCreate,
    });
    if (res) {
      const msgParts = [];
      if (res.created?.length > 0) {
        msgParts.push(`Created ${res.created.length} draft bill(s) in Xero${res.bdUpdatedCount ? ` and marked ${res.bdUpdatedCount} BD fees cell(s)` : ""}.`);
      }
      if (res.errors?.length > 0) {
        msgParts.push(`Warnings: ${res.errors.map((e) => `${e.partnerKey}: ${e.error}`).join("; ")}`);
      }
      setBanner({ type: res.errors?.length ? "warning" : "success", text: msgParts.join(" ") || "Completed." });
      await loadWorkspace(closeMonthYm);
    }
  };

  // Step 4 submit
  const handleApplyStep4 = async () => {
    const earningsByPartner = {};
    const winFeesByPartner = {};
    for (const p of BTB_DASHNOS_PARTNERS) {
      const selectedAmts = (s4BillsByPartner[p.key] || [])
        .filter((b) => b.selected)
        .map((b) => b.amount);
      earningsByPartner[p.key] = {
        amounts: selectedAmts,
        manualOverride: s4EarningsManual[p.key] !== "" ? Number(s4EarningsManual[p.key]) : null,
        note: s4EarningsNotes[p.key],
      };
      winFeesByPartner[p.key] = {
        amounts: [],
        manualOverride: s4WinFeesManual[p.key] !== "" ? Number(s4WinFeesManual[p.key]) : 0,
        note: s4WinFeesNotes[p.key],
      };
    }
    const res = await postAction("apply_step4_dash_nos", {
      monthYm: closeMonthYm,
      earningsByPartner,
      winFeesByPartner,
    });
    if (res) {
      setBanner({ type: "success", text: `Updated DashNos column ${res.colLetter} (${res.cellsUpdated} cells).` });
      await loadWorkspace(closeMonthYm);
      setActiveStep(5);
    }
  };

  const handleMarkStep5Done = async () => {
    const res = await postAction("mark_step5_email_done", {
      monthYm: closeMonthYm,
      deadlineText: s5Deadline,
    });
    if (res) {
      setBanner({ type: "success", text: `Marked ${formatFullMonthYear(closeMonthYm)} monthly close email complete.` });
      await loadWorkspace(closeMonthYm);
    }
  };

  const handleApplyPaymentTracker = async () => {
    const updates = trackerItems
      .filter((it) => trackerSelected[it.id])
      .map((it) => ({
        row1: it.row1,
        colLetter: it.colLetter,
        statusText: trackerDraftText[it.id] ?? it.proposedStatus ?? "",
      }));
    const res = await postAction("apply_payment_statuses", { updates });
    if (res) {
      setBanner({ type: "success", text: `Updated ${res.updatedCount} BD fees payment status cell(s).` });
      await loadPaymentTracker(includePaidRecent);
    }
  };

  const updatePotentialItemsAndEmail = (nextItems) => {
    setPotentialItems(nextItems);
    if (!potentialEmailDirty) {
      setPotentialEmailText(buildPotentialInvoicesEmailText({ items: nextItems }));
    }
  };

  const stepsMeta = [
    { num: 1, title: "Reporting dates", sub: "Delivered!A5 & Number!A165", done: Boolean(workspace?.step1?.completedAt) },
    { num: 2, title: "Balance sheet & tax", sub: "Number!D167:D173", done: Boolean(workspace?.step2?.completedAt) },
    { num: 3, title: "Win fees & Xero bills", sub: "BD fees tab & Xero 403", done: Boolean(workspace?.step3?.completedAt) },
    { num: 4, title: "Partner numbers", sub: "DashNos rows 17–30", done: Boolean(workspace?.step4?.completedAt) },
    { num: 5, title: "Partner win-fee email", sub: "Summary & copy", done: Boolean(workspace?.step5?.completedAt) },
  ];

  const conv = workspace?.conversations || {};

  return (
    <div className="pma-page-container">
      {/* Header */}
      <div style={{ display: "flex", alignItems: "center", justifyContent: "space-between", flexWrap: "wrap", gap: "12px", marginBottom: "16px" }}>
        <div>
          <button
            type="button"
            onClick={onBack}
            style={{ background: "none", border: "none", padding: 0, color: "#0047AB", fontSize: "13px", fontWeight: 600, cursor: "pointer", marginBottom: "6px" }}
          >
            ← Back to client-specific tasks
          </button>
          <h1 style={{ margin: 0, fontSize: "22px", fontWeight: 700, color: "#0f172a" }}>
            Beyond the Blueprint
          </h1>
        </div>
        {workspace?.clientSheetUrl && (
          <a
            href={workspace.clientSheetUrl}
            target="_blank"
            rel="noopener noreferrer"
            style={{ ...btnSecondary, textDecoration: "none", color: "#0047AB", borderColor: "#93c5fd", background: "#eff6ff" }}
          >
            Open BtB Google Sheet ↗
          </a>
        )}
      </div>

      {/* Compact Active Conversations Sync Utility Card */}
      <div style={{ ...cardStyle, marginBottom: "16px", background: "#f8fafc" }}>
        <div style={{ display: "flex", alignItems: "center", justifyContent: "space-between", flexWrap: "wrap", gap: "12px" }}>
          <div style={{ display: "flex", alignItems: "center", gap: "14px", flexWrap: "wrap" }}>
            <div>
              <div style={{ fontSize: "11.5px", fontWeight: 700, color: "#64748b", textTransform: "uppercase", letterSpacing: "0.4px" }}>
                Active conversations sync
              </div>
              <div style={{ fontSize: "14px", fontWeight: 700, color: "#0f172a", marginTop: "2px" }}>
                {conv.storedCount ?? conv.liveCrmCount ?? "—"} conversations
                {conv.liveCrmCount !== null && conv.liveCrmCount !== undefined && conv.storedCount !== conv.liveCrmCount && (
                  <span style={{ marginLeft: "8px", fontSize: "12px", fontWeight: 600, color: "#b45309" }}>
                    (CRM count: {conv.liveCrmCount})
                  </span>
                )}
              </div>
            </div>
            <div style={{ fontSize: "12.5px", color: "#475569" }}>
              Destination cell: <code style={{ background: "#e2e8f0", padding: "2px 6px", borderRadius: "4px", fontWeight: 600 }}>{conv.targetCell || DEFAULT_BTB_CONVERSATIONS_CELL}</code>
              {conv.sheetCellValue !== undefined && conv.sheetCellValue !== "" && (
                <span style={{ marginLeft: "6px", color: "#64748b" }}>(Sheet value: {conv.sheetCellValue})</span>
              )}
              {conv.updatedAt && <span style={{ marginLeft: "8px", color: "#94a3b8" }}>Updated {fmtDateShort(conv.updatedAt)}</span>}
            </div>
          </div>

          <div style={{ display: "flex", alignItems: "center", gap: "8px", flexWrap: "wrap" }}>
            {editingConvCell ? (
              <>
                <input
                  type="text"
                  value={convCellDraft}
                  onChange={(e) => setConvCellDraft(e.target.value)}
                  placeholder="Delivered!D81"
                  style={{ ...inputStyle, width: "150px" }}
                />
                <button
                  type="button"
                  style={btnPrimary}
                  disabled={Boolean(busyAction)}
                  onClick={() => handleSaveConvCell(true)}
                >
                  {busyAction === "update_conversations_config" ? <Spinner size={12} color="#fff" /> : null}
                  Save &amp; sync
                </button>
                <button
                  type="button"
                  style={btnSecondary}
                  onClick={() => {
                    setEditingConvCell(false);
                    setConvCellDraft(conv.targetCell || DEFAULT_BTB_CONVERSATIONS_CELL);
                  }}
                >
                  Cancel
                </button>
              </>
            ) : (
              <>
                <button type="button" style={btnSecondary} onClick={() => setEditingConvCell(true)}>
                  Edit cell
                </button>
                <button
                  type="button"
                  style={btnPrimary}
                  disabled={Boolean(busyAction)}
                  onClick={() => handleSaveConvCell(true)}
                >
                  {busyAction === "update_conversations_config" ? <Spinner size={12} color="#fff" /> : null}
                  Sync now
                </button>
                {Array.isArray(conv.items) && conv.items.length > 0 && (
                  <button type="button" style={btnSecondary} onClick={() => setShowConvList((v) => !v)}>
                    {showConvList ? "Hide list" : `View counted (${conv.items.length})`}
                  </button>
                )}
              </>
            )}
          </div>
        </div>

        {showConvList && Array.isArray(conv.items) && (
          <div style={{ marginTop: "12px", maxHeight: "220px", overflowY: "auto", background: "#ffffff", border: "1px solid #e2e8f0", borderRadius: "6px" }}>
            <table style={{ width: "100%", borderCollapse: "collapse", fontSize: "12px" }}>
              <thead>
                <tr style={{ background: "#f1f5f9", borderBottom: "1px solid #e2e8f0" }}>
                  <th style={{ textAlign: "left", padding: "6px 10px" }}>Section</th>
                  <th style={{ textAlign: "left", padding: "6px 10px" }}>Client</th>
                  <th style={{ textAlign: "left", padding: "6px 10px" }}>Opportunity</th>
                </tr>
              </thead>
              <tbody>
                {conv.items.map((it, i) => (
                  <tr key={`${it.rowNum}_${i}`} style={{ borderBottom: "1px solid #f1f5f9" }}>
                    <td style={{ padding: "5px 10px", color: "#475569" }}>{it.section}</td>
                    <td style={{ padding: "5px 10px", fontWeight: 600 }}>{it.client}</td>
                    <td style={{ padding: "5px 10px", color: "#334155" }}>{it.deal || "—"}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        )}
      </div>

      {/* Banners */}
      {errorMsg && (
        <div style={{ background: "#fef2f2", border: "1px solid #fecaca", color: "#b91c1c", padding: "10px 14px", borderRadius: "8px", marginBottom: "14px", fontSize: "13px" }}>
          {errorMsg}
        </div>
      )}

      {/* Workspace Tabs */}
      <div style={{ display: "flex", gap: "8px", borderBottom: "1px solid #cbd5e1", marginBottom: "18px", overflowX: "auto" }}>
        {[
          { key: "monthly_close", label: "Monthly close" },
          { key: "payment_tracker", label: "Win fee payment tracker" },
          { key: "potential_invoices", label: "Potential invoices email" },
        ].map((t) => {
          const active = activeTab === t.key;
          return (
            <button
              key={t.key}
              type="button"
              onClick={() => setActiveTab(t.key)}
              style={{
                background: "none",
                border: "none",
                borderBottom: active ? "2px solid #0047AB" : "2px solid transparent",
                padding: "9px 14px",
                fontSize: "13.5px",
                fontWeight: active ? 700 : 500,
                color: active ? "#0047AB" : "#475569",
                cursor: "pointer",
                whiteSpace: "nowrap",
              }}
            >
              {t.label}
            </button>
          );
        })}
      </div>

      {/* ── TAB 1: MONTHLY CLOSE ──────────────────────────────────────────────── */}
      {activeTab === "monthly_close" && (
        <div>
          <div style={{ display: "flex", alignItems: "center", justifyContent: "space-between", flexWrap: "wrap", gap: "12px", marginBottom: "16px" }}>
            <div style={{ display: "flex", alignItems: "center", gap: "10px", flexWrap: "wrap" }}>
              <label style={{ fontSize: "13px", fontWeight: 600, color: "#334155" }}>
                Close month:
              </label>
              <button
                type="button"
                style={btnSecondary}
                onClick={() => setCloseMonthYm((m) => shiftMonthYm(m, -1))}
              >
                ← Prev
              </button>
              <input
                type="month"
                value={closeMonthYm}
                onChange={(e) => e.target.value && setCloseMonthYm(e.target.value)}
                style={inputStyle}
              />
              <button
                type="button"
                style={btnSecondary}
                onClick={() => setCloseMonthYm((m) => shiftMonthYm(m, 1))}
              >
                Next →
              </button>
              <span style={{ fontSize: "13px", fontWeight: 600, color: "#0047AB" }}>
                {formatFullMonthYear(closeMonthYm)}
              </span>
            </div>
            <button
              type="button"
              style={btnSecondary}
              disabled={wsLoading}
              onClick={() => loadWorkspace(closeMonthYm)}
            >
              {wsLoading ? <Spinner size={12} color="#0047AB" /> : null}
              Refresh from Xero &amp; sheet
            </button>
          </div>

          {/* 5-step guided stepper */}
          <div style={{ display: "grid", gridTemplateColumns: "repeat(auto-fit, minmax(175px, 1fr))", gap: "8px", marginBottom: "18px" }}>
            {stepsMeta.map((st) => {
              const isCur = activeStep === st.num;
              return (
                <button
                  key={st.num}
                  type="button"
                  onClick={() => setActiveStep(st.num)}
                  style={{
                    textAlign: "left",
                    padding: "10px 12px",
                    borderRadius: "8px",
                    cursor: "pointer",
                    background: isCur ? "#eff6ff" : "#ffffff",
                    border: isCur ? "1.5px solid #0047AB" : "1px solid #e2e8f0",
                  }}
                >
                  <div style={{ display: "flex", alignItems: "center", justifyContent: "space-between", marginBottom: "3px" }}>
                    <span style={{ fontSize: "11px", fontWeight: 700, color: isCur ? "#0047AB" : "#64748b" }}>
                      Step {st.num}
                    </span>
                    <span
                      style={{
                        fontSize: "10.5px",
                        fontWeight: 700,
                        padding: "1px 6px",
                        borderRadius: "999px",
                        background: st.done ? "#ecfdf5" : "#f1f5f9",
                        color: st.done ? "#047857" : "#64748b",
                      }}
                    >
                      {st.done ? "Done" : "Pending"}
                    </span>
                  </div>
                  <div style={{ fontSize: "13px", fontWeight: 700, color: "#0f172a" }}>{st.title}</div>
                  <div style={{ fontSize: "11px", color: "#64748b", marginTop: "2px" }}>{st.sub}</div>
                </button>
              );
            })}
          </div>

          {wsLoading && !workspace ? (
            <div style={{ ...cardStyle, textAlign: "center", padding: "40px" }}>
              <Spinner size={24} color="#0047AB" />
              <div style={{ marginTop: "10px", fontSize: "13px", color: "#64748b" }}>
                Loading Xero, Pulse, and BtB sheet data...
              </div>
            </div>
          ) : workspace && (
            <>
              {/* STEP 1 */}
              {activeStep === 1 && (
                <div style={cardStyle}>
                  <h2 style={{ margin: "0 0 6px 0", fontSize: "16px", fontWeight: 700, color: "#0f172a" }}>
                    Step 1: Reporting dates
                  </h2>
                  <p style={{ margin: "0 0 14px 0", fontSize: "13px", color: "#475569" }}>
                    Review and approve updates to <code>Delivered!A5</code> (1st of month) and <code>Number!A165</code> (last day of month).
                  </p>
                  <div style={{ overflowX: "auto" }}>
                    <table style={{ width: "100%", borderCollapse: "collapse", fontSize: "13px", marginBottom: "16px" }}>
                      <thead>
                        <tr style={{ background: "#f8fafc", borderBottom: "1px solid #e2e8f0" }}>
                          <th style={{ textAlign: "left", padding: "8px 10px" }}>Cell</th>
                          <th style={{ textAlign: "left", padding: "8px 10px" }}>Current sheet value</th>
                          <th style={{ textAlign: "left", padding: "8px 10px" }}>Proposed value</th>
                        </tr>
                      </thead>
                      <tbody>
                        <tr style={{ borderBottom: "1px solid #f1f5f9" }}>
                          <td style={{ padding: "8px 10px", fontWeight: 600 }}>Delivered!A5</td>
                          <td style={{ padding: "8px 10px", color: "#64748b" }}>{workspace.step1?.currentDeliveredA5 || "—"}</td>
                          <td style={{ padding: "8px 10px" }}>
                            <input
                              type="date"
                              value={s1DeliveredYmd}
                              onChange={(e) => setS1DeliveredYmd(e.target.value)}
                              style={inputStyle}
                            />
                          </td>
                        </tr>
                        <tr>
                          <td style={{ padding: "8px 10px", fontWeight: 600 }}>Number!A165</td>
                          <td style={{ padding: "8px 10px", color: "#64748b" }}>{workspace.step1?.currentNumberA165 || "—"}</td>
                          <td style={{ padding: "8px 10px" }}>
                            <input
                              type="text"
                              value={s1NumberAsOf}
                              onChange={(e) => setS1NumberAsOf(e.target.value)}
                              style={{ ...inputStyle, width: "260px" }}
                            />
                          </td>
                        </tr>
                      </tbody>
                    </table>
                  </div>
                  <div style={{ display: "flex", justifyContent: "flex-end", gap: "10px" }}>
                    <button
                      type="button"
                      style={btnPrimary}
                      disabled={Boolean(busyAction)}
                      onClick={handleApplyStep1}
                    >
                      {busyAction === "apply_step1_dates" ? <Spinner size={12} color="#fff" /> : null}
                      Approve &amp; update sheet
                    </button>
                  </div>
                </div>
              )}

              {/* STEP 2 */}
              {activeStep === 2 && (
                <div style={cardStyle}>
                  <h2 style={{ margin: "0 0 6px 0", fontSize: "16px", fontWeight: 700, color: "#0f172a" }}>
                    Step 2: Balance sheet &amp; tax accruals (Number!D167:D173)
                  </h2>
                  <p style={{ margin: "0 0 14px 0", fontSize: "13px", color: "#475569" }}>
                    Pulled from Xero Balance Sheet as of {getMonthEndYmd(closeMonthYm)} and Pulse tax estimations. Formula cells (Sub-totals, Overheads for FY, Total cash available) remain untouched.
                  </p>
                  {workspace.step2?.xeroError && (
                    <div style={{ background: "#fffbeb", border: "1px solid #fde68a", color: "#92400e", padding: "8px 12px", borderRadius: "6px", fontSize: "12.5px", marginBottom: "12px" }}>
                      {workspace.step2.xeroError}
                    </div>
                  )}

                  <div style={{ overflowX: "auto", marginBottom: "14px" }}>
                    <table style={{ width: "100%", borderCollapse: "collapse", fontSize: "13px" }}>
                      <thead>
                        <tr style={{ background: "#f8fafc", borderBottom: "1px solid #e2e8f0" }}>
                          <th style={{ textAlign: "left", padding: "8px 10px" }}>Row / cell</th>
                          <th style={{ textAlign: "right", padding: "8px 10px" }}>Current sheet</th>
                          <th style={{ textAlign: "left", padding: "8px 10px" }}>New value</th>
                        </tr>
                      </thead>
                      <tbody>
                        <tr style={{ borderBottom: "1px solid #f1f5f9" }}>
                          <td style={{ padding: "8px 10px" }}>
                            <div style={{ fontWeight: 600 }}>Cash in bank (D167)</div>
                            <div style={{ fontSize: "11.5px", color: "#64748b" }}>
                              {s2CashParts.map((b) => `${b.name}: ${fmtGBP(b.balance)}`).join(" + ") || "No Xero bank rows"}
                            </div>
                          </td>
                          <td style={{ padding: "8px 10px", textAlign: "right", color: "#64748b" }}>
                            {fmtGBP(workspace.step2?.currentSheet?.cashInBank)}
                          </td>
                          <td style={{ padding: "8px 10px" }}>
                            <div style={{ display: "flex", alignItems: "center", gap: "8px", flexWrap: "wrap" }}>
                              <span style={{ fontWeight: 700 }}>{fmtGBP(s2LiveTotals.cashVal)}</span>
                              <input
                                type="number"
                                step="0.01"
                                placeholder="Override total (optional)"
                                value={s2CashOverride}
                                onChange={(e) => setS2CashOverride(e.target.value)}
                                style={{ ...inputStyle, width: "175px" }}
                              />
                            </div>
                          </td>
                        </tr>

                        <tr style={{ borderBottom: "1px solid #f1f5f9" }}>
                          <td style={{ padding: "8px 10px" }}>
                            <div style={{ fontWeight: 600 }}>Directors loan (E168)</div>
                            <div style={{ fontSize: "11.5px", color: "#64748b" }}>
                              Xero Intercompany Loan: {fmtGBP(workspace.step2?.proposed?.xeroIntercompanyLoan)} · Xero DLA: {fmtGBP(workspace.step2?.proposed?.xeroDirectorsLoanAccount)}
                            </div>
                          </td>
                          <td style={{ padding: "8px 10px", textAlign: "right", color: "#64748b" }}>
                            {fmtGBP(workspace.step2?.currentSheet?.directorsLoan)}
                          </td>
                          <td style={{ padding: "8px 10px" }}>
                            <div style={{ display: "flex", alignItems: "center", gap: "8px", flexWrap: "wrap" }}>
                              <select
                                value={s2LoanSource}
                                onChange={(e) => {
                                  const val = e.target.value;
                                  setS2LoanSource(val);
                                  if (val === "intercompany") setS2DirectorsLoan(String(workspace.step2?.proposed?.xeroIntercompanyLoan ?? 0));
                                  else if (val === "dla") setS2DirectorsLoan(String(workspace.step2?.proposed?.xeroDirectorsLoanAccount ?? 0));
                                }}
                                style={inputStyle}
                              >
                                <option value="intercompany">Xero Intercompany Loan</option>
                                <option value="dla">Xero Directors&apos; Loan Account</option>
                                <option value="manual">Manual value</option>
                                <option value="skip">Keep existing sheet cell</option>
                              </select>
                              {s2LoanSource !== "skip" && (
                                <input
                                  type="number"
                                  step="0.01"
                                  value={s2DirectorsLoan}
                                  onChange={(e) => {
                                    setS2LoanSource("manual");
                                    setS2DirectorsLoan(e.target.value);
                                  }}
                                  style={{ ...inputStyle, width: "120px" }}
                                />
                              )}
                            </div>
                          </td>
                        </tr>

                        <tr style={{ borderBottom: "1px solid #f1f5f9" }}>
                          <td style={{ padding: "8px 10px", fontWeight: 600 }}>Accounts receivable (D169)</td>
                          <td style={{ padding: "8px 10px", textAlign: "right", color: "#64748b" }}>
                            {fmtGBP(workspace.step2?.currentSheet?.accountsReceivable)}
                          </td>
                          <td style={{ padding: "8px 10px" }}>
                            <input
                              type="number"
                              step="0.01"
                              value={s2Ar}
                              onChange={(e) => setS2Ar(e.target.value)}
                              style={{ ...inputStyle, width: "140px" }}
                            />
                          </td>
                        </tr>

                        <tr style={{ borderBottom: "1px solid #f1f5f9" }}>
                          <td style={{ padding: "8px 10px" }}>
                            <div style={{ fontWeight: 600 }}>Accounts payable (D172)</div>
                            <div style={{ fontSize: "11.5px", color: "#64748b" }}>Written as negative on sheet</div>
                          </td>
                          <td style={{ padding: "8px 10px", textAlign: "right", color: "#64748b" }}>
                            {fmtGBP(workspace.step2?.currentSheet?.accountsPayable)}
                          </td>
                          <td style={{ padding: "8px 10px" }}>
                            <input
                              type="number"
                              step="0.01"
                              value={s2Ap}
                              onChange={(e) => setS2Ap(e.target.value)}
                              style={{ ...inputStyle, width: "140px" }}
                            />
                            <span style={{ marginLeft: "8px", fontSize: "12px", color: "#64748b" }}>
                              (Sheet: {fmtGBP(s2LiveTotals.apVal)})
                            </span>
                          </td>
                        </tr>

                        <tr>
                          <td style={{ padding: "8px 10px", verticalAlign: "top" }}>
                            <div style={{ fontWeight: 600 }}>Tax accruals (D173)</div>
                            <div style={{ fontSize: "11.5px", color: "#64748b", marginTop: "2px" }}>
                              Pulse VAT + Corp tax estimates (written negated)
                            </div>
                            <button
                              type="button"
                              onClick={() => setShowPulseTaxRef((v) => !v)}
                              style={{ marginTop: "6px", background: "none", border: "none", padding: 0, fontSize: "12px", fontWeight: 600, color: "#0047AB", cursor: "pointer" }}
                            >
                              {showPulseTaxRef ? "Hide Xero & Pulse tax reference" : "View Xero & Pulse tax reference"}
                            </button>
                          </td>
                          <td style={{ padding: "8px 10px", textAlign: "right", verticalAlign: "top", color: "#64748b" }}>
                            <div>{fmtGBP(workspace.step2?.currentSheet?.taxAccruals)}</div>
                            {workspace.step2?.currentSheet?.taxAccrualsNote && (
                              <div style={{ fontSize: "11px", marginTop: "3px" }}>{workspace.step2.currentSheet.taxAccrualsNote}</div>
                            )}
                          </td>
                          <td style={{ padding: "8px 10px" }}>
                            <div style={{ display: "flex", flexDirection: "column", gap: "6px" }}>
                              {s2TaxItems.map((it, idx) => (
                                <div key={it.id || idx} style={{ display: "flex", alignItems: "center", gap: "8px", flexWrap: "wrap" }}>
                                  <input
                                    type="checkbox"
                                    checked={it.included !== false}
                                    onChange={(e) => {
                                      const next = [...s2TaxItems];
                                      next[idx] = { ...it, included: e.target.checked };
                                      setS2TaxItems(next);
                                    }}
                                  />
                                  <input
                                    type="text"
                                    value={it.label}
                                    onChange={(e) => {
                                      const next = [...s2TaxItems];
                                      next[idx] = { ...it, label: e.target.value };
                                      setS2TaxItems(next);
                                    }}
                                    style={{ ...inputStyle, width: "220px" }}
                                  />
                                  <input
                                    type="number"
                                    step="0.01"
                                    value={it.amount}
                                    onChange={(e) => {
                                      const next = [...s2TaxItems];
                                      next[idx] = { ...it, amount: e.target.value };
                                      setS2TaxItems(next);
                                    }}
                                    style={{ ...inputStyle, width: "115px" }}
                                  />
                                  <span style={{ fontSize: "11px", color: "#64748b" }}>{it.sourceDetail}</span>
                                </div>
                              ))}
                              <div>
                                <button
                                  type="button"
                                  style={btnSecondary}
                                  onClick={() =>
                                    setS2TaxItems((prev) => [
                                      ...prev,
                                      { id: `custom_${Date.now()}`, label: "Additional tax accrual", amount: 0, sourceDetail: "Manual", included: true },
                                    ])
                                  }
                                >
                                  + Add tax line
                                </button>
                              </div>
                              <div style={{ marginTop: "4px" }}>
                                <label style={{ fontSize: "11.5px", fontWeight: 600, color: "#475569", display: "block", marginBottom: "3px" }}>
                                  Cell note on Number!D173
                                </label>
                                <input
                                  type="text"
                                  value={s2TaxNote}
                                  onChange={(e) => setS2TaxNote(e.target.value)}
                                  style={{ ...inputStyle, width: "100%", maxWidth: "420px" }}
                                />
                              </div>
                            </div>
                          </td>
                        </tr>
                      </tbody>
                    </table>
                  </div>

                  {showPulseTaxRef && (
                    <div style={{ background: "#f8fafc", border: "1px solid #e2e8f0", borderRadius: "6px", padding: "12px", marginBottom: "14px", fontSize: "12px" }}>
                      <div style={{ fontWeight: 700, marginBottom: "6px" }}>Xero &amp; Pulse tax reference</div>
                      <div>
                        Xero Balance Sheet VAT: <strong>{fmtGBP(workspace.step2?.proposed?.xeroVatLiability)}</strong> · Xero Corp tax provision: <strong>{fmtGBP(workspace.step2?.proposed?.xeroCorpTaxLiability)}</strong>
                      </div>
                      {workspace.step2?.proposed?.pulseTaxReference?.vatMonthsThroughTarget?.length > 0 && (
                        <div style={{ marginTop: "4px" }}>
                          Monthly Pulse VAT owed: {workspace.step2.proposed.pulseTaxReference.vatMonthsThroughTarget.map((m) => `${m.ym}: ${fmtGBP(m.amount)}`).join(" | ")}
                        </div>
                      )}
                      {workspace.step2?.proposed?.pulseTaxReference?.corpTaxPeriods?.length > 0 && (
                        <div style={{ marginTop: "4px" }}>
                          Pulse Corp tax periods: {workspace.step2.proposed.pulseTaxReference.corpTaxPeriods.map((c) => `${c.periodLabel}: ${fmtGBP(c.actualRateRowTotal ?? c.ukTieredAmount ?? c.modelledAmount)} (${c.status})`).join(" | ")}
                        </div>
                      )}
                    </div>
                  )}

                  {/* Summary preview */}
                  <div style={{ background: "#f8fafc", border: "1px solid #e2e8f0", borderRadius: "8px", padding: "10px 14px", display: "flex", gap: "20px", flexWrap: "wrap", fontSize: "13px", marginBottom: "14px" }}>
                    <div>Assets sub-total (D170): <strong>{fmtGBP(s2LiveTotals.subAssets)}</strong></div>
                    <div>Tax accruals (D173): <strong>{fmtGBP(s2LiveTotals.taxVal)}</strong></div>
                    <div>Liabilities sub-total (D175): <strong>{fmtGBP(s2LiveTotals.subLiab)}</strong></div>
                    <div>Total cash available (D177): <strong style={{ color: "#0047AB" }}>{fmtGBP(s2LiveTotals.netCash)}</strong></div>
                  </div>

                  <div style={{ display: "flex", justifyContent: "flex-end" }}>
                    <button type="button" style={btnPrimary} disabled={Boolean(busyAction)} onClick={handleApplyStep2}>
                      {busyAction === "apply_step2_balance_sheet" ? <Spinner size={12} color="#fff" /> : null}
                      Approve &amp; update sheet
                    </button>
                  </div>
                </div>
              )}

              {/* STEP 3 */}
              {activeStep === 3 && (
                <div style={{ display: "flex", flexDirection: "column", gap: "16px" }}>
                  <div style={cardStyle}>
                    <div style={{ display: "flex", alignItems: "center", justifyContent: "space-between", flexWrap: "wrap", gap: "10px", marginBottom: "10px" }}>
                      <div>
                        <h2 style={{ margin: "0 0 4px 0", fontSize: "16px", fontWeight: 700, color: "#0f172a" }}>
                          Step 3: Win fees summary (BD fees tab)
                        </h2>
                        <p style={{ margin: 0, fontSize: "13px", color: "#475569" }}>
                          Invoices sent in {formatFullMonthYear(closeMonthYm)} from Xero, with recharged expenses subtracted from Pulse and partner splits from Commissions.
                        </p>
                      </div>
                      <button
                        type="button"
                        style={btnSecondary}
                        onClick={() => {
                          const fresh = (workspace.step3?.freshCandidateRows || []).map((r, i) => ({ ...r, rowKey: r.id || `r_${i}` }));
                          setS3Rows(fresh);
                          rebuildXeroDraftBillsFromRows(fresh, workspace);
                        }}
                      >
                        Reset from Xero &amp; Pulse
                      </button>
                    </div>

                    {workspace.step3?.existingMonthBlock && (
                      <div style={{ background: "#fffbeb", border: "1px solid #fde68a", color: "#92400e", padding: "9px 12px", borderRadius: "6px", fontSize: "12.5px", marginBottom: "12px", display: "flex", alignItems: "center", justifyContent: "space-between", flexWrap: "wrap", gap: "8px" }}>
                        <span>
                          A <strong>{workspace.step3.existingMonthBlock.headerLabel}</strong> section already exists on rows {workspace.step3.existingMonthBlock.headerRow1}–{workspace.step3.existingMonthBlock.totalRow1 || workspace.step3.existingMonthBlock.headerRow1} of BD fees.
                        </span>
                        <label style={{ display: "inline-flex", alignItems: "center", gap: "6px", fontWeight: 600 }}>
                          <input type="checkbox" checked={s3AllowDuplicate} onChange={(e) => setS3AllowDuplicate(e.target.checked)} />
                          Allow duplicate append
                        </label>
                      </div>
                    )}

                    <div style={{ overflowX: "auto", marginBottom: "12px" }}>
                      <table style={{ width: "100%", borderCollapse: "collapse", fontSize: "12.5px" }}>
                        <thead>
                          <tr style={{ background: "#f8fafc", borderBottom: "1px solid #e2e8f0" }}>
                            <th style={{ padding: "7px 8px", textAlign: "center" }}>Use</th>
                            <th style={{ padding: "7px 8px", textAlign: "left" }}>Date</th>
                            <th style={{ padding: "7px 8px", textAlign: "left" }}>Client &amp; job</th>
                            <th style={{ padding: "7px 8px", textAlign: "right" }}>Inv excl. VAT</th>
                            <th style={{ padding: "7px 8px", textAlign: "right" }}>Recharged</th>
                            <th style={{ padding: "7px 8px", textAlign: "right" }}>Net fee (Col F)</th>
                            <th style={{ padding: "7px 8px", textAlign: "right" }}>Rate %</th>
                            <th style={{ padding: "7px 8px", textAlign: "left" }}>Partners (Col J)</th>
                            <th style={{ padding: "7px 8px", textAlign: "right" }}>Win fee (Col K)</th>
                          </tr>
                        </thead>
                        <tbody>
                          {s3Rows.map((r, idx) => {
                            const alloc = computeBdFeesRowAllocations(r);
                            const updateRow = (patch) => {
                              const next = [...s3Rows];
                              next[idx] = { ...r, ...patch };
                              setS3Rows(next);
                              rebuildXeroDraftBillsFromRows(next, workspace);
                            };
                            return (
                              <tr key={r.rowKey || idx} style={{ borderBottom: "1px solid #f1f5f9", opacity: r.included === false ? 0.5 : 1 }}>
                                <td style={{ padding: "7px 8px", textAlign: "center" }}>
                                  <input
                                    type="checkbox"
                                    checked={r.included !== false}
                                    onChange={(e) => updateRow({ included: e.target.checked })}
                                  />
                                </td>
                                <td style={{ padding: "7px 8px", whiteSpace: "nowrap" }}>{r.dateDisplay}</td>
                                <td style={{ padding: "7px 8px", minWidth: "220px" }}>
                                  <input
                                    type="text"
                                    value={r.description}
                                    onChange={(e) => updateRow({ description: e.target.value })}
                                    style={{ ...inputStyle, width: "100%", marginBottom: "4px" }}
                                  />
                                  <div style={{ fontSize: "11px", color: "#64748b" }}>
                                    Inv {r.invoiceNumber} · Ref: {r.reference || "—"}
                                  </div>
                                </td>
                                <td style={{ padding: "7px 8px", textAlign: "right", whiteSpace: "nowrap" }}>
                                  {fmtGBP(r.invoiceSubTotal)}
                                </td>
                                <td style={{ padding: "7px 8px", textAlign: "right" }}>
                                  <input
                                    type="number"
                                    step="0.01"
                                    value={r.rechargedAmount}
                                    onChange={(e) => {
                                      const rech = Number(e.target.value) || 0;
                                      updateRow({
                                        rechargedAmount: rech,
                                        netFeeExclRecharged: round2(Math.max(0, (Number(r.invoiceSubTotal) || 0) - rech)),
                                      });
                                    }}
                                    style={{ ...inputStyle, width: "85px", textAlign: "right" }}
                                  />
                                </td>
                                <td style={{ padding: "7px 8px", textAlign: "right" }}>
                                  <input
                                    type="number"
                                    step="0.01"
                                    value={r.netFeeExclRecharged}
                                    onChange={(e) => updateRow({ netFeeExclRecharged: Number(e.target.value) || 0 })}
                                    style={{ ...inputStyle, width: "95px", textAlign: "right", fontWeight: 600 }}
                                  />
                                </td>
                                <td style={{ padding: "7px 8px", textAlign: "right" }}>
                                  <input
                                    type="number"
                                    step="0.5"
                                    value={r.ratePct}
                                    onChange={(e) => updateRow({ ratePct: Number(e.target.value) || 0 })}
                                    style={{ ...inputStyle, width: "62px", textAlign: "right" }}
                                  />
                                </td>
                                <td style={{ padding: "7px 8px" }}>
                                  <div style={{ display: "flex", gap: "4px", flexWrap: "wrap" }}>
                                    {BTB_PARTNERS.map((p) => {
                                      const active = (r.partnerKeys || []).includes(p.key);
                                      return (
                                        <button
                                          key={p.key}
                                          type="button"
                                          onClick={() => {
                                            const cur = new Set(r.partnerKeys || []);
                                            if (cur.has(p.key)) cur.delete(p.key);
                                            else cur.add(p.key);
                                            updateRow({ partnerKeys: [...cur] });
                                          }}
                                          style={{
                                            padding: "2px 7px",
                                            fontSize: "11px",
                                            fontWeight: 600,
                                            borderRadius: "999px",
                                            cursor: "pointer",
                                            background: active ? "#0047AB" : "#f1f5f9",
                                            color: active ? "#ffffff" : "#475569",
                                            border: active ? "1px solid #0047AB" : "1px solid #cbd5e1",
                                          }}
                                        >
                                          {p.name}
                                        </button>
                                      );
                                    })}
                                  </div>
                                </td>
                                <td style={{ padding: "7px 8px", textAlign: "right", fontWeight: 700, whiteSpace: "nowrap" }}>
                                  {fmtGBP(alloc.totalWinFee)}
                                </td>
                              </tr>
                            );
                          })}
                        </tbody>
                      </table>
                    </div>

                    <div style={{ display: "flex", alignItems: "center", justifyContent: "space-between", flexWrap: "wrap", gap: "12px" }}>
                      <div style={{ fontSize: "12.5px", color: "#334155", display: "flex", gap: "14px", flexWrap: "wrap" }}>
                        <span>Total: <strong>{fmtGBP(s3SummaryTotals.total)}</strong></span>
                        <span>Patrick: <strong>{fmtGBP(s3SummaryTotals.patrick)}</strong></span>
                        <span>Gareth: <strong>{fmtGBP(s3SummaryTotals.gareth)}</strong></span>
                        <span>Charli: <strong>{fmtGBP(s3SummaryTotals.charli)}</strong></span>
                        <span>Will: <strong>{fmtGBP(s3SummaryTotals.will)}</strong></span>
                      </div>
                      <button
                        type="button"
                        style={btnPrimary}
                        disabled={Boolean(busyAction)}
                        onClick={handleApplyStep3BdFees}
                      >
                        {busyAction === "apply_step3_bd_fees" ? <Spinner size={12} color="#fff" /> : null}
                        Approve &amp; append to BD fees
                      </button>
                    </div>
                  </div>

                  {/* Step 3b: Create draft accrual bills in Xero */}
                  <div style={cardStyle}>
                    <h3 style={{ margin: "0 0 6px 0", fontSize: "15px", fontWeight: 700, color: "#0f172a" }}>
                      Optional: Create partner win-fee draft accrual bills in Xero (code 403)
                    </h3>
                    <p style={{ margin: "0 0 12px 0", fontSize: "12.5px", color: "#475569" }}>
                      Creates one <code>DRAFT</code> supplier bill per partner on account <code>403</code> so accruals are ready in Xero when partner invoices arrive.
                    </p>

                    {s3Bills.length === 0 ? (
                      <div style={{ fontSize: "13px", color: "#64748b" }}>No positive partner win fees to create bills for.</div>
                    ) : (
                      <div style={{ display: "flex", flexDirection: "column", gap: "10px", marginBottom: "12px" }}>
                        {s3Bills.map((b, bIdx) => (
                          <div
                            key={b.partnerKey}
                            style={{ border: "1px solid #e2e8f0", borderRadius: "8px", padding: "10px 12px", background: b.included ? "#ffffff" : "#f8fafc" }}
                          >
                            <div style={{ display: "flex", alignItems: "center", justifyContent: "space-between", flexWrap: "wrap", gap: "8px", marginBottom: "8px" }}>
                              <label style={{ display: "inline-flex", alignItems: "center", gap: "8px", fontWeight: 700, fontSize: "13.5px" }}>
                                <input
                                  type="checkbox"
                                  checked={b.included}
                                  onChange={(e) => {
                                    const next = [...s3Bills];
                                    next[bIdx] = { ...b, included: e.target.checked };
                                    setS3Bills(next);
                                  }}
                                />
                                <span>{b.partnerName} ({b.contactName})</span>
                              </label>
                              <div style={{ display: "flex", alignItems: "center", gap: "8px", fontSize: "12.5px" }}>
                                {b.existingMatch && (
                                  <span style={{ background: "#fffbeb", color: "#b45309", border: "1px solid #fde68a", padding: "2px 8px", borderRadius: "999px", fontSize: "11px", fontWeight: 600 }}>
                                    Existing Xero bill: #{b.existingMatch.invoiceNumber} ({b.existingMatch.status})
                                  </span>
                                )}
                                <strong>{fmtGBP(b.totalAmt)}</strong>
                                <span style={{ color: "#64748b" }}>({b.taxType})</span>
                              </div>
                            </div>
                            <div style={{ display: "flex", gap: "10px", flexWrap: "wrap", marginBottom: "6px" }}>
                              <div>
                                <span style={{ fontSize: "11px", color: "#64748b", display: "block" }}>Bill number</span>
                                <input
                                  type="text"
                                  value={b.invoiceNumber}
                                  onChange={(e) => {
                                    const next = [...s3Bills];
                                    next[bIdx] = { ...b, invoiceNumber: e.target.value };
                                    setS3Bills(next);
                                  }}
                                  style={{ ...inputStyle, width: "175px" }}
                                />
                              </div>
                              <div>
                                <span style={{ fontSize: "11px", color: "#64748b", display: "block" }}>Bill date</span>
                                <input
                                  type="date"
                                  value={b.dateYmd}
                                  onChange={(e) => {
                                    const next = [...s3Bills];
                                    next[bIdx] = { ...b, dateYmd: e.target.value };
                                    setS3Bills(next);
                                  }}
                                  style={inputStyle}
                                />
                              </div>
                              <div>
                                <span style={{ fontSize: "11px", color: "#64748b", display: "block" }}>Due date</span>
                                <input
                                  type="date"
                                  value={b.dueDateYmd}
                                  onChange={(e) => {
                                    const next = [...s3Bills];
                                    next[bIdx] = { ...b, dueDateYmd: e.target.value };
                                    setS3Bills(next);
                                  }}
                                  style={inputStyle}
                                />
                              </div>
                            </div>
                            <ul style={{ margin: "4px 0 0 18px", padding: 0, fontSize: "12px", color: "#475569" }}>
                              {b.lines.map((l, li) => (
                                <li key={li}>{l.description}: <strong>{fmtGBP(l.amount)}</strong></li>
                              ))}
                            </ul>
                          </div>
                        ))}
                      </div>
                    )}

                    <div style={{ display: "flex", alignItems: "center", justifyContent: "space-between", flexWrap: "wrap", gap: "10px" }}>
                      <label style={{ display: "inline-flex", alignItems: "center", gap: "6px", fontSize: "12.5px", color: "#334155" }}>
                        <input
                          type="checkbox"
                          checked={s3UpdateBdOnCreate}
                          onChange={(e) => setS3UpdateBdOnCreate(e.target.checked)}
                        />
                        Also mark blank BD fees R:V cells as &quot;No (bill created)&quot;
                      </label>
                      <button
                        type="button"
                        style={btnPrimary}
                        disabled={Boolean(busyAction) || !s3Bills.some((b) => b.included)}
                        onClick={handleCreateXeroBills}
                      >
                        {busyAction === "create_xero_win_fee_bills" ? <Spinner size={12} color="#fff" /> : null}
                        Create draft bills in Xero
                      </button>
                    </div>
                  </div>
                </div>
              )}

              {/* STEP 4 */}
              {activeStep === 4 && (
                <div style={cardStyle}>
                  <div style={{ display: "flex", justifyContent: "space-between", alignItems: "center", flexWrap: "wrap", gap: "10px", marginBottom: "14px" }}>
                    <div>
                      <h2 style={{ margin: "0 0 4px 0", fontSize: "16px", fontWeight: 700, color: "#0f172a" }}>
                        Step 4: Partner earnings &amp; win fees (DashNos tab)
                      </h2>
                      <p style={{ margin: 0, fontSize: "13px", color: "#475569" }}>
                        Target column:{" "}
                        {workspace.step4?.targetCol ? (
                          <strong>
                            {workspace.step4.targetCol.colLetter} ({formatFullMonthYear(closeMonthYm)})
                          </strong>
                        ) : (
                          <span style={{ color: "#b91c1c" }}>Not found in DashNos row 14</span>
                        )}
                      </p>
                    </div>
                    <button
                      type="button"
                      style={btnSecondary}
                      onClick={() =>
                        setS4WinFeesManual({
                          charli: String(s3SummaryTotals.charli || 0),
                          will: String(s3SummaryTotals.will || 0),
                          gareth: String(s3SummaryTotals.gareth || 0),
                          patrick: String(s3SummaryTotals.patrick || 0),
                        })
                      }
                    >
                      Sync win fees from Step 3
                    </button>
                  </div>

                  <div style={{ display: "grid", gridTemplateColumns: "repeat(auto-fit, minmax(290px, 1fr))", gap: "14px", marginBottom: "16px" }}>
                    {BTB_DASHNOS_PARTNERS.map((p) => {
                      const bills = s4BillsByPartner[p.key] || [];
                      const selectedSum = round2(bills.filter((b) => b.selected).reduce((s, b) => s + (Number(b.amount) || 0), 0));
                      const curEarn = workspace.step4?.currentEarnings?.[p.key];
                      const curWin = workspace.step4?.currentWinFees?.[p.key];
                      return (
                        <div key={p.key} style={{ border: "1px solid #e2e8f0", borderRadius: "8px", padding: "12px" }}>
                          <div style={{ display: "flex", justifyContent: "space-between", alignItems: "center", marginBottom: "8px" }}>
                            <strong style={{ fontSize: "14.5px", color: "#0047AB" }}>{p.name}</strong>
                            <span style={{ fontSize: "11.5px", color: "#64748b" }}>Rows {p.dashNosEarningsRow} &amp; {p.dashNosWinFeeRow}</span>
                          </div>

                          <div style={{ fontSize: "12px", fontWeight: 700, color: "#334155", marginBottom: "4px" }}>
                            Earnings (Row {p.dashNosEarningsRow}) — current: {curEarn?.formatted || "£0"}
                          </div>
                          <div style={{ maxHeight: "170px", overflowY: "auto", border: "1px solid #f1f5f9", borderRadius: "6px", padding: "6px", marginBottom: "8px", background: "#f8fafc" }}>
                            {bills.length === 0 ? (
                              <div style={{ fontSize: "11.5px", color: "#94a3b8" }}>No Xero 325 bills found in window.</div>
                            ) : (
                              bills.map((b, bi) => (
                                <label
                                  key={b.invoiceId || bi}
                                  style={{ display: "flex", alignItems: "flex-start", gap: "6px", fontSize: "11.5px", marginBottom: "6px", cursor: "pointer" }}
                                >
                                  <input
                                    type="checkbox"
                                    checked={b.selected}
                                    onChange={(e) => {
                                      const nextList = [...bills];
                                      nextList[bi] = { ...b, selected: e.target.checked };
                                      setS4BillsByPartner((prev) => ({ ...prev, [p.key]: nextList }));
                                    }}
                                  />
                                  <div style={{ flex: 1 }}>
                                    <div>
                                      <strong>{fmtGBP(b.amount)}</strong> · {b.dateYmd} ({b.invoiceNumber})
                                      {b.usedInPrevMonth && (
                                        <span style={{ marginLeft: "5px", background: "#fef2f2", color: "#b91c1c", padding: "0 5px", borderRadius: "4px", fontSize: "10px", fontWeight: 600 }}>
                                          In prior month
                                        </span>
                                      )}
                                    </div>
                                    <div style={{ color: "#64748b", fontSize: "10.5px" }}>{b.description || "—"}</div>
                                  </div>
                                </label>
                              ))
                            )}
                          </div>

                          <div style={{ display: "flex", gap: "8px", marginBottom: "10px", flexWrap: "wrap" }}>
                            <div style={{ flex: 1, minWidth: "110px" }}>
                              <span style={{ fontSize: "11px", color: "#64748b", display: "block" }}>
                                Selected: {fmtGBP(selectedSum)} (override:)
                              </span>
                              <input
                                type="number"
                                step="0.01"
                                placeholder="Auto sum"
                                value={s4EarningsManual[p.key]}
                                onChange={(e) => setS4EarningsManual((prev) => ({ ...prev, [p.key]: e.target.value }))}
                                style={{ ...inputStyle, width: "100%" }}
                              />
                            </div>
                            <div style={{ flex: 1, minWidth: "110px" }}>
                              <span style={{ fontSize: "11px", color: "#64748b", display: "block" }}>Earnings note</span>
                              <input
                                type="text"
                                placeholder="Optional note"
                                value={s4EarningsNotes[p.key]}
                                onChange={(e) => setS4EarningsNotes((prev) => ({ ...prev, [p.key]: e.target.value }))}
                                style={{ ...inputStyle, width: "100%" }}
                              />
                            </div>
                          </div>

                          <div style={{ fontSize: "12px", fontWeight: 700, color: "#334155", marginBottom: "4px" }}>
                            Win fees (Row {p.dashNosWinFeeRow}) — current: {curWin?.formatted || "£0"}
                          </div>
                          <div style={{ display: "flex", gap: "8px", flexWrap: "wrap" }}>
                            <input
                              type="number"
                              step="0.01"
                              value={s4WinFeesManual[p.key]}
                              onChange={(e) => setS4WinFeesManual((prev) => ({ ...prev, [p.key]: e.target.value }))}
                              style={{ ...inputStyle, width: "110px" }}
                            />
                            <input
                              type="text"
                              placeholder="Optional note"
                              value={s4WinFeesNotes[p.key]}
                              onChange={(e) => setS4WinFeesNotes((prev) => ({ ...prev, [p.key]: e.target.value }))}
                              style={{ ...inputStyle, flex: 1 }}
                            />
                          </div>
                        </div>
                      );
                    })}
                  </div>

                  <div style={{ display: "flex", justifyContent: "flex-end" }}>
                    <button
                      type="button"
                      style={btnPrimary}
                      disabled={Boolean(busyAction) || !workspace.step4?.targetCol}
                      onClick={handleApplyStep4}
                    >
                      {busyAction === "apply_step4_dash_nos" ? <Spinner size={12} color="#fff" /> : null}
                      Approve &amp; update DashNos
                    </button>
                  </div>
                </div>
              )}

              {/* STEP 5 */}
              {activeStep === 5 && (
                <div style={cardStyle}>
                  <h2 style={{ margin: "0 0 6px 0", fontSize: "16px", fontWeight: 700, color: "#0f172a" }}>
                    Step 5: Partner win fees summary email
                  </h2>
                  <p style={{ margin: "0 0 12px 0", fontSize: "13px", color: "#475569" }}>
                    Generated from Step 3&apos;s approved win fees. Edit any details below and copy to clipboard.
                  </p>

                  <div style={{ display: "flex", alignItems: "center", gap: "10px", flexWrap: "wrap", marginBottom: "10px" }}>
                    <label style={{ fontSize: "12.5px", fontWeight: 600, color: "#334155" }}>
                      Invoice deadline phrase:
                    </label>
                    <input
                      type="text"
                      value={s5Deadline}
                      onChange={(e) => {
                        setS5Deadline(e.target.value);
                        setS5EmailDirty(false);
                      }}
                      style={{ ...inputStyle, width: "260px" }}
                    />
                    <button
                      type="button"
                      style={btnSecondary}
                      onClick={() => {
                        setS5EmailDirty(false);
                        setS5EmailText(
                          buildWinFeesEmailText({
                            monthYm: closeMonthYm,
                            rows: s3Rows,
                            deadlineText: s5Deadline,
                          })
                        );
                      }}
                    >
                      Regenerate from Step 3
                    </button>
                  </div>

                  <textarea
                    rows={18}
                    value={s5EmailText}
                    onChange={(e) => {
                      setS5EmailDirty(true);
                      setS5EmailText(e.target.value);
                    }}
                    style={{ ...inputStyle, width: "100%", fontFamily: "inherit", lineHeight: 1.5, marginBottom: "12px" }}
                  />

                  <div style={{ display: "flex", justifyContent: "flex-end", gap: "10px", flexWrap: "wrap" }}>
                    <button
                      type="button"
                      style={btnSecondary}
                      onClick={() => handleCopyText(s5EmailText, "win_fees_email")}
                    >
                      {copiedKey === "win_fees_email" ? "Copied to clipboard" : "Copy to clipboard"}
                    </button>
                    <button
                      type="button"
                      style={btnPrimary}
                      disabled={Boolean(busyAction)}
                      onClick={handleMarkStep5Done}
                    >
                      {busyAction === "mark_step5_email_done" ? <Spinner size={12} color="#fff" /> : null}
                      Mark step complete
                    </button>
                  </div>
                </div>
              )}
            </>
          )}
        </div>
      )}

      {/* ── TAB 2: WIN FEE PAYMENT TRACKER (BD FEES R:V) ───────────────────────── */}
      {activeTab === "payment_tracker" && (
        <div style={cardStyle}>
          <div style={{ display: "flex", alignItems: "center", justifyContent: "space-between", flexWrap: "wrap", gap: "10px", marginBottom: "14px" }}>
            <div>
              <h2 style={{ margin: "0 0 4px 0", fontSize: "16px", fontWeight: 700, color: "#0f172a" }}>
                Win fee payment tracker (BD fees columns R:V)
              </h2>
              <p style={{ margin: 0, fontSize: "13px", color: "#475569" }}>
                Matches unpaid BD fees entries against Xero 403 bills so invoicing and payment status stay up to date.
              </p>
            </div>
            <div style={{ display: "flex", alignItems: "center", gap: "10px", flexWrap: "wrap" }}>
              <label style={{ display: "inline-flex", alignItems: "center", gap: "6px", fontSize: "12.5px", color: "#334155" }}>
                <input
                  type="checkbox"
                  checked={includePaidRecent}
                  onChange={(e) => {
                    const next = e.target.checked;
                    setIncludePaidRecent(next);
                    loadPaymentTracker(next);
                  }}
                />
                Show already paid rows
              </label>
              <button type="button" style={btnSecondary} disabled={trackerLoading} onClick={() => loadPaymentTracker(includePaidRecent)}>
                {trackerLoading ? <Spinner size={12} color="#0047AB" /> : null}
                Refresh
              </button>
            </div>
          </div>

          {trackerLoading ? (
            <div style={{ textAlign: "center", padding: "32px" }}>
              <Spinner size={22} color="#0047AB" />
            </div>
          ) : trackerItems.length === 0 ? (
            <div style={{ fontSize: "13px", color: "#64748b", padding: "16px 0" }}>
              No open win fee rows need updating.
            </div>
          ) : (
            <>
              <div style={{ overflowX: "auto", marginBottom: "14px" }}>
                <table style={{ width: "100%", borderCollapse: "collapse", fontSize: "12.5px" }}>
                  <thead>
                    <tr style={{ background: "#f8fafc", borderBottom: "1px solid #e2e8f0" }}>
                      <th style={{ padding: "7px 8px", textAlign: "center" }}>Apply</th>
                      <th style={{ padding: "7px 8px", textAlign: "left" }}>Month</th>
                      <th style={{ padding: "7px 8px", textAlign: "left" }}>Client invoice</th>
                      <th style={{ padding: "7px 8px", textAlign: "right" }}>Invoice amount</th>
                      <th style={{ padding: "7px 8px", textAlign: "left" }}>Partner</th>
                      <th style={{ padding: "7px 8px", textAlign: "right" }}>Fee</th>
                      <th style={{ padding: "7px 8px", textAlign: "left" }}>Current (Col R:V)</th>
                      <th style={{ padding: "7px 8px", textAlign: "left" }}>Matched Xero bill</th>
                      <th style={{ padding: "7px 8px", textAlign: "left" }}>Proposed status</th>
                    </tr>
                  </thead>
                  <tbody>
                    {trackerItems.map((it) => {
                      const billStatusColors =
                        it.matchedBill?.status === "PAID"
                          ? { bg: "#ecfdf5", color: "#047857", border: "#a7f3d0" }
                          : it.matchedBill?.status === "AUTHORISED"
                            ? { bg: "#fffbeb", color: "#b45309", border: "#fde68a" }
                            : { bg: "#f1f5f9", color: "#475569", border: "#cbd5e1" };
                      const showInclVatSub =
                        Number(it.invoiceAmountInclVat) > 0 &&
                        Math.abs(Number(it.invoiceAmountInclVat) - Number(it.invoiceAmountExclVat || 0)) > 0.01;
                      const showBillInclSub =
                        it.matchedBill &&
                        Number(it.matchedBill.total) > Number(it.matchedBill.subTotal || 0) + 0.01;
                      const invMetaParts = [
                        it.invoiceDate || "",
                        it.reference ? `Ref: ${it.reference}` : "",
                        it.splitLabel ? `Split: ${it.splitLabel}` : "",
                      ].filter(Boolean);

                      return (
                        <tr key={it.id} style={{ borderBottom: "1px solid #f1f5f9", background: it.changed ? "#f0f9ff" : "#ffffff" }}>
                          <td style={{ padding: "7px 8px", textAlign: "center" }}>
                            <input
                              type="checkbox"
                              checked={Boolean(trackerSelected[it.id])}
                              onChange={(e) => setTrackerSelected((prev) => ({ ...prev, [it.id]: e.target.checked }))}
                            />
                          </td>
                          <td style={{ padding: "7px 8px", whiteSpace: "nowrap" }}>{it.blockLabel}</td>
                          <td style={{ padding: "7px 8px", maxWidth: "300px" }}>
                            <div style={{ color: "#0f172a", fontWeight: 500 }}>{it.description}</div>
                            {invMetaParts.length > 0 && (
                              <div style={{ fontSize: "11px", color: "#64748b", marginTop: "2px" }}>
                                {invMetaParts.join(" · ")}
                              </div>
                            )}
                          </td>
                          <td style={{ padding: "7px 8px", textAlign: "right", whiteSpace: "nowrap" }}>
                            <div style={{ fontWeight: 600, color: "#0f172a" }}>{fmtGBP(it.invoiceAmountExclVat)}</div>
                            {showInclVatSub && (
                              <div style={{ fontSize: "11px", color: "#64748b", marginTop: "2px" }}>
                                Incl. VAT: {fmtGBP(it.invoiceAmountInclVat)}
                              </div>
                            )}
                          </td>
                          <td style={{ padding: "7px 8px", fontWeight: 600, whiteSpace: "nowrap" }}>{it.partnerName} ({it.colLetter}{it.row1})</td>
                          <td style={{ padding: "7px 8px", textAlign: "right", fontWeight: 600, whiteSpace: "nowrap" }}>{fmtGBP(it.feeAmount)}</td>
                          <td style={{ padding: "7px 8px", color: "#64748b" }}>{it.currentStatus || "Blank"}</td>
                          <td style={{ padding: "7px 8px", fontSize: "11.5px", color: "#475569", minWidth: "180px" }}>
                            {it.matchedBill ? (
                              <div>
                                <div style={{ display: "flex", alignItems: "center", gap: "6px", flexWrap: "wrap" }}>
                                  <span style={{ fontWeight: 600, color: "#0f172a" }}>{it.matchedBill.invoiceNumber}</span>
                                  <span
                                    style={{
                                      fontSize: "10px",
                                      fontWeight: 700,
                                      padding: "1px 6px",
                                      borderRadius: "999px",
                                      background: billStatusColors.bg,
                                      color: billStatusColors.color,
                                      border: `1px solid ${billStatusColors.border}`,
                                    }}
                                  >
                                    {it.matchedBill.status}
                                  </span>
                                </div>
                                <div style={{ fontSize: "11px", color: "#64748b", marginTop: "2px" }}>
                                  {fmtGBP(it.matchedBill.subTotal)}
                                  {showBillInclSub ? ` (${fmtGBP(it.matchedBill.total)} incl.)` : ""}
                                  {it.matchedBill.dateYmd ? ` · Dated ${it.matchedBill.dateYmd}` : ""}
                                  {it.matchedBill.paidDateYmd ? ` · Paid ${it.matchedBill.paidDateYmd}` : ""}
                                </div>
                              </div>
                            ) : (
                              "No match"
                            )}
                          </td>
                          <td style={{ padding: "7px 8px" }}>
                            <input
                              type="text"
                              value={trackerDraftText[it.id] ?? ""}
                              onChange={(e) => {
                                setTrackerDraftText((prev) => ({ ...prev, [it.id]: e.target.value }));
                                setTrackerSelected((prev) => ({ ...prev, [it.id]: true }));
                              }}
                              style={{ ...inputStyle, width: "220px" }}
                            />
                          </td>
                        </tr>
                      );
                    })}
                  </tbody>
                </table>
              </div>
              <div style={{ display: "flex", justifyContent: "flex-end" }}>
                <button
                  type="button"
                  style={btnPrimary}
                  disabled={Boolean(busyAction) || !Object.values(trackerSelected).some(Boolean)}
                  onClick={handleApplyPaymentTracker}
                >
                  {busyAction === "apply_payment_statuses" ? <Spinner size={12} color="#fff" /> : null}
                  Approve &amp; update BD fees
                </button>
              </div>
            </>
          )}
        </div>
      )}

      {/* ── TAB 3: POTENTIAL INVOICES EMAIL ───────────────────────────────────── */}
      {activeTab === "potential_invoices" && (
        <div style={cardStyle}>
          <div style={{ display: "flex", alignItems: "center", justifyContent: "space-between", flexWrap: "wrap", gap: "10px", marginBottom: "14px" }}>
            <div style={{ display: "flex", alignItems: "center", gap: "10px", flexWrap: "wrap" }}>
              <label style={{ fontSize: "13px", fontWeight: 600, color: "#334155" }}>Target month:</label>
              <input
                type="month"
                value={potentialMonthYm}
                onChange={(e) => {
                  const next = e.target.value;
                  if (next) {
                    setPotentialMonthYm(next);
                    loadPotentialInvoices(next, includeEndingUninvoiced);
                  }
                }}
                style={inputStyle}
              />
              <label style={{ display: "inline-flex", alignItems: "center", gap: "6px", fontSize: "12.5px", color: "#334155" }}>
                <input
                  type="checkbox"
                  checked={includeEndingUninvoiced}
                  onChange={(e) => {
                    const next = e.target.checked;
                    setIncludeEndingUninvoiced(next);
                    loadPotentialInvoices(potentialMonthYm, next);
                  }}
                />
                Include uninvoiced jobs ending this month
              </label>
            </div>
            <button
              type="button"
              style={btnSecondary}
              disabled={potentialLoading}
              onClick={() => loadPotentialInvoices(potentialMonthYm, includeEndingUninvoiced)}
            >
              {potentialLoading ? <Spinner size={12} color="#0047AB" /> : null}
              Refresh
            </button>
          </div>

          {potentialLoading ? (
            <div style={{ textAlign: "center", padding: "32px" }}>
              <Spinner size={22} color="#0047AB" />
            </div>
          ) : (
            <>
              <div style={{ display: "flex", flexDirection: "column", gap: "8px", marginBottom: "14px" }}>
                {potentialItems.map((it, idx) => (
                  <div key={it.id} style={{ display: "flex", alignItems: "center", gap: "8px", flexWrap: "wrap" }}>
                    <input
                      type="checkbox"
                      checked={it.included !== false}
                      onChange={(e) => {
                        const next = [...potentialItems];
                        next[idx] = { ...it, included: e.target.checked };
                        updatePotentialItemsAndEmail(next);
                      }}
                    />
                    <input
                      type="text"
                      value={it.lineText}
                      onChange={(e) => {
                        const next = [...potentialItems];
                        next[idx] = { ...it, lineText: e.target.value };
                        updatePotentialItemsAndEmail(next);
                      }}
                      style={{ ...inputStyle, flex: 1, minWidth: "280px" }}
                    />
                    {it.source === "xero_draft" && (
                      <span style={{ fontSize: "11px", fontWeight: 600, padding: "2px 8px", borderRadius: "999px", background: "#fffbeb", color: "#b45309", border: "1px solid #fde68a" }}>
                        Draft in Xero
                      </span>
                    )}
                  </div>
                ))}

                <div style={{ display: "flex", gap: "8px", marginTop: "6px" }}>
                  <input
                    type="text"
                    placeholder="Add manual invoice bullet line..."
                    value={newManualLine}
                    onChange={(e) => setNewManualLine(e.target.value)}
                    style={{ ...inputStyle, flex: 1 }}
                  />
                  <button
                    type="button"
                    style={btnSecondary}
                    onClick={() => {
                      if (!newManualLine.trim()) return;
                      updatePotentialItemsAndEmail([
                        ...potentialItems,
                        { id: `manual_${Date.now()}`, source: "manual", lineText: newManualLine.trim(), included: true },
                      ]);
                      setNewManualLine("");
                    }}
                  >
                    Add line
                  </button>
                </div>
              </div>

              <textarea
                rows={14}
                value={potentialEmailText}
                onChange={(e) => {
                  setPotentialEmailDirty(true);
                  setPotentialEmailText(e.target.value);
                }}
                style={{ ...inputStyle, width: "100%", fontFamily: "inherit", lineHeight: 1.5, marginBottom: "12px" }}
              />

              <div style={{ display: "flex", justifyContent: "flex-end", gap: "10px" }}>
                <button
                  type="button"
                  style={btnSecondary}
                  onClick={() => {
                    setPotentialEmailDirty(false);
                    setPotentialEmailText(buildPotentialInvoicesEmailText({ items: potentialItems }));
                  }}
                >
                  Regenerate from list
                </button>
                <button
                  type="button"
                  style={btnPrimary}
                  onClick={() => handleCopyText(potentialEmailText, "potential_invoices_email")}
                >
                  {copiedKey === "potential_invoices_email" ? "Copied to clipboard" : "Copy to clipboard"}
                </button>
              </div>
            </>
          )}
        </div>
      )}
    </div>
  );
}
