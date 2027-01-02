import React, { useState, useMemo, useEffect } from "react";
import { compileSearchQuery, matchesCompiledSearchQuery } from "../../utils/searchHelpers";
import { sanitizeSpreadsheetTerms } from "../../utils/helpers";
import { formatClientNameDisplay } from "../../utils/noClientNameHelpers";
import Spinner from "../Spinner";
import DeferredSearchInput from "../DeferredSearchInput";
import {
  fmtCrossCheckMoney,
  fmtCrossCheckSigned,
  StepStatusBadge,
  QuickLinkChip,
  InlineSignoffForm,
} from "./EomCrossCheckDetailModal";

const REASON_TAG_OPTIONS = [
  { value: "", label: "Select reason..." },
  { value: "Revenue phasing", label: "Revenue phasing" },
  { value: "Accrual / unbilled WIP", label: "Accrual / unbilled WIP" },
  { value: "Commission", label: "Commission" },
  { value: "Currency / FX difference", label: "Currency / FX difference" },
  { value: "Missing invoice in accounting", label: "Missing invoice in accounting" },
  { value: "Draft invoice in accounting", label: "Draft invoice in accounting" },
  { value: "Unbilled retainer", label: "Unbilled retainer" },
  { value: "Cancelled / removed job", label: "Cancelled / removed job" },
  { value: "Deposit / milestone timing", label: "Deposit / milestone timing" },
  { value: "Accrual", label: "Accrual" },
  { value: "Other", label: "Other" },
];

export default function EomCrossCheckStep1Revenue({
  selectedClient,
  resetKey,
  targetMonthLabel,
  accountingTool = "accounting",
  currencySymbol = "£",
  revenueStep,
  filterMode,
  setFilterMode,
  searchQuery,
  setSearchQuery,
  notesEdits,
  onEditNoteField,
  onSaveNote,
  aiExplaining,
  aiExplanations,
  onDismissAi,
  onExplainVariancesWithAi,
  onApplyAiSuggestion,
  liveRevInspect,
  onInspectLiveEntries,
  savingSignoff,
  isReadOnly = false,
  onSaveSignoff,
  onClearSignoff,
  onOpenInvoice,
  onOpenJob,
  onNextStep,
}) {
  const [showSyncDetails, setShowSyncDetails] = useState(false);
  const [showPhasingGroup, setShowPhasingGroup] = useState(false);
  const [showMatchedGroup, setShowMatchedGroup] = useState(false);

  useEffect(() => {
    setShowSyncDetails(false);
    setShowPhasingGroup(false);
    setShowMatchedGroup(false);
  }, [resetKey, targetMonthLabel]);

  const invoicePlSync = revenueStep?.invoicePlSync || {};
  const comparison = revenueStep?.customerComparison || null;
  const completedJobIssues = useMemo(
    () => (Array.isArray(revenueStep?.completedJobIssues) ? revenueStep.completedJobIssues : []),
    [revenueStep?.completedJobIssues]
  );

  const syncAligned = invoicePlSync.status === "aligned" || invoicePlSync.status === "signed_off";
  const hasSyncMissing = invoicePlSync.status === "missing";

  const tableRows = useMemo(() => {
    if (!comparison) return [];
    const rows = [];
    const cd = comparison.comparisonData || {};

    (cd.clientVariances || []).forEach((v) => {
      const itemKey = v.itemKey || v.id || `var-${v.clientName}`;
      const localEdit = notesEdits[itemKey] || {};
      const acctTot = v.totalAccounting != null ? Number(v.totalAccounting) : Number(v.appTotal || 0);
      const pulseTot = v.totalPulse != null ? Number(v.totalPulse) : Number(v.dashTotal || 0);
      const diff = v.difference != null ? Number(v.difference) : (pulseTot - acctTot);
      rows.push({
        id: itemKey,
        itemKey,
        type: "variance",
        clientName: v.clientName,
        accountingItems: v.accounting || [],
        accountingTotal: acctTot,
        pulseItems: v.pulse || [],
        pulseTotal: pulseTot,
        difference: diff,
        isMatched: false,
        phasingCategory: v.phasingCategory || "discrepancy",
        discrepancyKind: v.discrepancyKind || "",
        discrepancyBadge: v.discrepancyBadge || "Needs review",
        phasingExplanation: v.phasingExplanation || "",
        linkedPhasingInvoices: v.linkedPhasingInvoices || [],
        linkedPhasingJobs: v.linkedPhasingJobs || [],
        reasonTag: localEdit.reasonTag !== undefined ? localEdit.reasonTag : (v.reasonTag || ""),
        noteText: localEdit.noteText !== undefined ? localEdit.noteText : (v.noteText || ""),
      });
    });

    (cd.unmatchedAccounting || []).forEach((a) => {
      const itemKey = a.itemKey || `unrec-acct-${a.id}`;
      const localEdit = notesEdits[itemKey] || {};
      const recognisedAmt = a.isDraft ? 0 : Number(a.amount || 0);
      rows.push({
        id: itemKey,
        itemKey,
        type: "unmatched_accounting",
        clientName: a.clientName,
        accountingItems: [a],
        accountingTotal: recognisedAmt,
        pulseItems: [],
        pulseTotal: 0,
        difference: -recognisedAmt,
        isMatched: false,
        phasingCategory: a.phasingCategory || "discrepancy",
        discrepancyKind: a.discrepancyKind || "",
        discrepancyBadge: a.discrepancyBadge || (a.isDraft ? "Unposted draft" : "Needs review"),
        phasingExplanation: a.phasingExplanation || "",
        linkedPhasingInvoices: a.linkedPhasingInvoices || [],
        linkedPhasingJobs: a.linkedPhasingJobs || [],
        reasonTag: localEdit.reasonTag !== undefined ? localEdit.reasonTag : (a.reasonTag || ""),
        noteText: localEdit.noteText !== undefined ? localEdit.noteText : (a.noteText || ""),
      });
    });

    (cd.unmatchedPulse || []).forEach((p) => {
      const itemKey = p.itemKey || `unrec-pulse-${p.id}`;
      const localEdit = notesEdits[itemKey] || {};
      rows.push({
        id: itemKey,
        itemKey,
        type: "unmatched_pulse",
        clientName: p.clientName,
        accountingItems: [],
        accountingTotal: 0,
        pulseItems: [p],
        pulseTotal: Number(p.amount || 0),
        difference: Number(p.amount || 0),
        isMatched: false,
        phasingCategory: p.phasingCategory || "discrepancy",
        discrepancyKind: p.discrepancyKind || "pulse_job_not_in_accounting",
        discrepancyBadge: p.discrepancyBadge || "In Pulse — no invoice in accounting",
        phasingExplanation: p.phasingExplanation || "",
        linkedPhasingInvoices: p.linkedPhasingInvoices || [],
        linkedPhasingJobs: p.linkedPhasingJobs || [],
        reasonTag: localEdit.reasonTag !== undefined ? localEdit.reasonTag : (p.reasonTag || ""),
        noteText: localEdit.noteText !== undefined ? localEdit.noteText : (p.noteText || ""),
      });
    });

    (cd.matchedPairs || []).forEach((m, idx) => {
      const itemKey = m.itemKey || m.id || `matched-${m.clientName}-${idx}`;
      const localEdit = notesEdits[itemKey] || {};
      const acctTot = (m.accounting || []).reduce((s, a) => s + (parseFloat(a.amount) || 0), 0) || Number(m.totalAmount || 0);
      const pulseTot = (m.pulse || []).reduce((s, p) => s + (parseFloat(p.amount) || 0), 0) || Number(m.totalAmount || 0);
      rows.push({
        id: itemKey,
        itemKey,
        type: "matched",
        clientName: m.clientName,
        accountingItems: m.accounting || [],
        accountingTotal: acctTot,
        pulseItems: m.pulse || [],
        pulseTotal: pulseTot,
        difference: pulseTot - acctTot,
        isMatched: true,
        phasingCategory: "matched",
        discrepancyKind: "",
        discrepancyBadge: "Matched",
        phasingExplanation: "",
        linkedPhasingInvoices: [],
        linkedPhasingJobs: [],
        reasonTag: localEdit.reasonTag !== undefined ? localEdit.reasonTag : (m.reasonTag || ""),
        noteText: localEdit.noteText !== undefined ? localEdit.noteText : (m.noteText || ""),
      });
    });

    return rows;
  }, [comparison, notesEdits]);

  const parsedSearch = useMemo(() => compileSearchQuery(searchQuery), [searchQuery]);
  const matchesSearch = (r) => {
    if (parsedSearch.isEmpty) return true;
    const fields = [
      formatClientNameDisplay(r.clientName),
      ...r.accountingItems.flatMap((a) => [a.invoiceNumber, a.description]),
      ...r.pulseItems.flatMap((p) => [p.jobName, p.projectCode]),
    ];
    return matchesCompiledSearchQuery(fields, parsedSearch);
  };

  const discrepancyRows = useMemo(
    () => tableRows.filter((r) => !r.isMatched && r.phasingCategory === "discrepancy" && matchesSearch(r)),
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [tableRows, parsedSearch]
  );
  const phasingRows = useMemo(
    () => tableRows.filter((r) => !r.isMatched && r.phasingCategory === "explained_phasing" && matchesSearch(r)),
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [tableRows, parsedSearch]
  );
  const matchedRows = useMemo(
    () => tableRows.filter((r) => r.isMatched && matchesSearch(r)),
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [tableRows, parsedSearch]
  );

  const totalDiscrepancies = tableRows.filter((r) => !r.isMatched && r.phasingCategory === "discrepancy").length;
  const totalPhasing = tableRows.filter((r) => !r.isMatched && r.phasingCategory === "explained_phasing").length;
  const totalMatched = tableRows.filter((r) => r.isMatched).length;

  const renderRevenueRow = (row) => {
    const local = notesEdits[row.itemKey] || {};
    const currentReason = local.reasonTag !== undefined ? local.reasonTag : row.reasonTag;
    const currentNote = local.noteText !== undefined ? local.noteText : row.noteText;
    const isDirty = Boolean(local.dirty);
    const isSaving = Boolean(local.saving);
    const isPhasing = row.phasingCategory === "explained_phasing";
    const borderCol = row.isMatched ? "#22c55e" : isPhasing ? "#0284c7" : "#dc2626";

    return (
      <tr
        key={row.id}
        style={{
          borderBottom: "1px solid #f1f5f9",
          background: row.isMatched ? "#ffffff" : isPhasing ? "#f8fbff" : "#fffdfb",
          borderLeft: `3px solid ${borderCol}`,
        }}
      >
        <td style={{ padding: "9px 12px", verticalAlign: "top" }}>
          {row.accountingItems.length > 0 ? (
            <div style={{ display: "grid", gap: "4px" }}>
              <div style={{ display: "flex", justifyContent: "space-between", gap: "8px", alignItems: "baseline" }}>
                <span style={{ fontWeight: 600, color: "#0f172a" }}>{formatClientNameDisplay(row.clientName)}</span>
                <span style={{ fontWeight: 700, fontVariantNumeric: "tabular-nums", whiteSpace: "nowrap" }}>
                  {fmtCrossCheckMoney(row.accountingTotal, currencySymbol)}
                </span>
              </div>
              {row.accountingItems.map((a, idx) => (
                <div key={a.id || `${row.id}-a-${idx}`} style={{ display: "flex", flexWrap: "wrap", alignItems: "center", gap: "5px", fontSize: "11.5px", color: "#475569" }}>
                  {a.isDraft && (
                    <span style={{ padding: "1px 5px", borderRadius: "4px", fontSize: "10px", fontWeight: 700, background: "#fef3c7", color: "#92400e", border: "1px solid #fde68a" }}>
                      {a.status || "Draft"}
                    </span>
                  )}
                  <QuickLinkChip
                    label={a.invoiceNumber || (a.isDraft ? "Draft invoice" : "Invoice")}
                    title={`Inspect ${a.invoiceNumber || "invoice"} details`}
                    tone={a.isDraft ? "amber" : "blue"}
                    onClick={() =>
                      onOpenInvoice?.({
                        invoiceNo: a.invoiceNumber,
                        clientName: selectedClient,
                        fallbackSummary: {
                          client: row.clientName,
                          invoiceNo: a.invoiceNumber,
                          amount: a.isDraft ? a.draftAmount : a.amount,
                          date: a.date,
                          status: a.status,
                        },
                      })
                    }
                  />
                  {a.date && <span>{a.date.split(" ")[0]}</span>}
                  {a.isDraft ? (
                    <span style={{ color: "#b45309", fontWeight: 600 }}>({fmtCrossCheckMoney(a.draftAmount, currencySymbol)} unposted)</span>
                  ) : row.accountingItems.length > 1 ? (
                    <span style={{ fontWeight: 600 }}>{fmtCrossCheckMoney(a.amount, currencySymbol)}</span>
                  ) : null}
                </div>
              ))}
            </div>
          ) : (
            <div style={{ display: "grid", gap: "4px" }}>
              <div style={{ fontSize: "12px", color: "#94a3b8", fontStyle: "italic" }}>No invoice dated in {targetMonthLabel}</div>
              {isPhasing && row.linkedPhasingInvoices.length > 0 && (
                <div style={{ display: "flex", flexWrap: "wrap", gap: "4px", alignItems: "center" }}>
                  <span style={{ fontSize: "11px", color: "#0369a1" }}>Backed by:</span>
                  {row.linkedPhasingInvoices.map((li, idx) => (
                    <QuickLinkChip
                      key={`${li.invoiceNumber}-${idx}`}
                      label={`${li.invoiceNumber} (${li.issueYm})`}
                      tone="blue"
                      onClick={() =>
                        onOpenInvoice?.({
                          invoiceNo: li.invoiceNumber,
                          clientName: selectedClient,
                          fallbackSummary: { client: row.clientName, invoiceNo: li.invoiceNumber, amount: li.amount },
                        })
                      }
                    />
                  ))}
                </div>
              )}
            </div>
          )}
        </td>

        <td style={{ padding: "9px 12px", verticalAlign: "top" }}>
          {row.pulseItems.length > 0 ? (
            <div style={{ display: "grid", gap: "4px" }}>
              <div style={{ display: "flex", justifyContent: "space-between", gap: "8px", alignItems: "baseline" }}>
                <span style={{ fontWeight: 600, color: "#0f172a" }}>{formatClientNameDisplay(row.clientName)}</span>
                <span style={{ fontWeight: 700, fontVariantNumeric: "tabular-nums", whiteSpace: "nowrap" }}>
                  {fmtCrossCheckMoney(row.pulseTotal, currencySymbol)}
                </span>
              </div>
              {row.pulseItems.map((p, idx) => (
                <div key={p.jobUuid || p.id || `${row.id}-p-${idx}`} style={{ display: "flex", flexWrap: "wrap", alignItems: "center", gap: "5px", fontSize: "11.5px", color: "#475569" }}>
                  {p.jobUuid ? (
                    <QuickLinkChip
                      label={p.jobName || "View job"}
                      title="Open job details"
                      tone="slate"
                      onClick={() =>
                        onOpenJob?.({
                          jobUuid: p.jobUuid,
                          clientName: selectedClient,
                          endClientName: p.clientName,
                          jobName: p.jobName,
                          projectCode: p.projectCode,
                          tabName: "Confirmed",
                        })
                      }
                    />
                  ) : (
                    <span>{p.jobName || "Recognised revenue"}</span>
                  )}
                  {p.type && <span style={{ color: "#64748b" }}>{p.type}</span>}
                  {row.pulseItems.length > 1 && <span style={{ fontWeight: 600 }}>{fmtCrossCheckMoney(p.amount, currencySymbol)}</span>}
                </div>
              ))}
            </div>
          ) : (
            <div style={{ display: "grid", gap: "4px" }}>
              <div style={{ fontSize: "12px", color: "#94a3b8", fontStyle: "italic" }}>No recognised job in {targetMonthLabel}</div>
              {isPhasing && row.linkedPhasingJobs.length > 0 && (
                <div style={{ display: "flex", flexWrap: "wrap", gap: "4px", alignItems: "center" }}>
                  <span style={{ fontSize: "11px", color: "#0369a1" }}>Linked job:</span>
                  {row.linkedPhasingJobs.map((lj) => (
                    <QuickLinkChip
                      key={lj.jobUuid || lj.jobName}
                      label={lj.jobName}
                      tone="slate"
                      onClick={() =>
                        onOpenJob?.({
                          jobUuid: lj.jobUuid,
                          clientName: selectedClient,
                          endClientName: lj.customerName,
                          jobName: lj.jobName,
                          projectCode: lj.projectCode,
                          tabName: "Confirmed",
                        })
                      }
                    />
                  ))}
                </div>
              )}
            </div>
          )}
        </td>

        <td style={{ padding: "9px 12px", verticalAlign: "top", textAlign: "left" }}>
          <div style={{ display: "flex", flexDirection: "column", gap: "4px", alignItems: "flex-start" }}>
            <span
              style={{
                padding: "2px 8px",
                borderRadius: "999px",
                fontSize: "11.5px",
                fontWeight: 700,
                fontVariantNumeric: "tabular-nums",
                background: row.isMatched ? "#dcfce7" : isPhasing ? "#e0f2fe" : "#fee2e2",
                color: row.isMatched ? "#166534" : isPhasing ? "#0369a1" : "#991b1b",
              }}
            >
              {row.isMatched ? fmtCrossCheckMoney(0, currencySymbol) : fmtCrossCheckSigned(row.difference, currencySymbol)}
            </span>
            {!row.isMatched && (
              <span
                style={{
                  fontSize: "10.5px",
                  fontWeight: 600,
                  color: isPhasing ? "#0369a1" : "#991b1b",
                }}
              >
                {row.discrepancyBadge}
              </span>
            )}
            {row.phasingExplanation && (
              <div style={{ fontSize: "11px", color: "#475569", lineHeight: 1.35 }}>
                {row.phasingExplanation}
              </div>
            )}
          </div>
        </td>

        <td style={{ padding: "9px 12px", verticalAlign: "top" }}>
          <div style={{ display: "flex", flexDirection: "column", gap: "4px" }}>
            <select
              value={currentReason}
              disabled={isReadOnly}
              onChange={(e) => onEditNoteField(row.itemKey, "reasonTag", e.target.value)}
              style={{ fontSize: "11.5px", padding: "3px 6px", borderRadius: "4px", border: "1px solid #cbd5e1", background: "#ffffff", width: "100%" }}
            >
              {REASON_TAG_OPTIONS.map((opt) => (
                <option key={opt.value} value={opt.value}>{opt.label}</option>
              ))}
            </select>
            <div style={{ display: "flex", gap: "4px" }}>
              <input
                type="text"
                value={currentNote}
                disabled={isReadOnly}
                onChange={(e) => onEditNoteField(row.itemKey, "noteText", e.target.value)}
                placeholder="Add note..."
                style={{ fontSize: "11.5px", padding: "3px 6px", borderRadius: "4px", border: "1px solid #cbd5e1", flex: 1, minWidth: 0 }}
              />
              {isDirty && !isReadOnly && (
                <button
                  type="button"
                  disabled={isSaving}
                  onClick={() => onSaveNote(row.itemKey, currentReason, currentNote)}
                  style={{ padding: "3px 8px", fontSize: "11px", fontWeight: 600, background: "#0047AB", color: "#fff", border: "none", borderRadius: "4px", cursor: isSaving ? "wait" : "pointer" }}
                >
                  {isSaving ? "..." : "Save"}
                </button>
              )}
            </div>
          </div>
        </td>
      </tr>
    );
  };

  const renderTableShell = (rows, emptyMsg) => (
    <div style={{ overflowX: "auto" }}>
      <table style={{ width: "100%", borderCollapse: "collapse", fontSize: "12.5px", minWidth: "740px" }}>
        <thead>
          <tr style={{ background: "#f8fafc", borderBottom: "1px solid #e2e8f0" }}>
            <th style={{ textAlign: "left", padding: "8px 12px", width: "28%", fontWeight: 600, color: "#475569", fontSize: "11.5px" }}>{accountingTool}</th>
            <th style={{ textAlign: "left", padding: "8px 12px", width: "26%", fontWeight: 600, color: "#475569", fontSize: "11.5px" }}>Pulse recognised</th>
            <th style={{ textAlign: "left", padding: "8px 12px", width: "24%", fontWeight: 600, color: "#475569", fontSize: "11.5px" }}>Difference &amp; verification</th>
            <th style={{ textAlign: "left", padding: "8px 12px", width: "22%", fontWeight: 600, color: "#475569", fontSize: "11.5px" }}>Review note</th>
          </tr>
        </thead>
        <tbody>
          {rows.length === 0 ? (
            <tr>
              <td colSpan={4} style={{ padding: "20px 14px", textAlign: "center", color: "#64748b", fontSize: "12.5px" }}>{emptyMsg}</td>
            </tr>
          ) : (
            rows.map(renderRevenueRow)
          )}
        </tbody>
      </table>
    </div>
  );

  return (
    <div style={{ display: "grid", gap: "16px" }}>
      {/* Part A: Invoice vs Accounting P&L Income Sync */}
      <div style={{ background: "#ffffff", border: "1px solid #e2e8f0", borderRadius: "10px", padding: "16px 18px" }}>
        <div style={{ display: "flex", justifyContent: "space-between", alignItems: "flex-start", gap: "12px", flexWrap: "wrap" }}>
          <div>
            <div style={{ display: "flex", alignItems: "center", gap: "8px", flexWrap: "wrap" }}>
              <h2 style={{ margin: 0, fontSize: "15px", fontWeight: 700, color: "#0f172a" }}>
                1A. Invoiced revenue vs {accountingTool} P&amp;L income
              </h2>
              <StepStatusBadge status={invoicePlSync.status} />
            </div>
            <p style={{ margin: "4px 0 0", fontSize: "12.5px", color: "#475569", lineHeight: 1.45 }}>
              {hasSyncMissing
                ? `No P&L report data is synced yet for ${targetMonthLabel}. Click "Sync & run check" above.`
                : syncAligned
                  ? `All confirmed invoices and ${accountingTool} P&L income for ${targetMonthLabel} align within ${currencySymbol}1.00.`
                  : `There is a ${fmtCrossCheckSigned(invoicePlSync.variance, currencySymbol)} difference between Pulse confirmed invoices (${fmtCrossCheckMoney(invoicePlSync.pulseAmount, currencySymbol)}) and ${accountingTool} P&L income (${fmtCrossCheckMoney(invoicePlSync.accountingAmount, currencySymbol)}). Review the unmatched items below before moving on.`}
            </p>
          </div>
          {!hasSyncMissing && syncAligned && (
            <button
              type="button"
              onClick={() => setShowSyncDetails((v) => !v)}
              style={{ padding: "5px 10px", fontSize: "12px", fontWeight: 600, background: "#f8fafc", color: "#334155", border: "1px solid #cbd5e1", borderRadius: "6px", cursor: "pointer" }}
            >
              {showSyncDetails ? "Hide details" : "Show details"}
            </button>
          )}
        </div>

        {!hasSyncMissing && (!syncAligned || showSyncDetails) && (
          <div style={{ marginTop: "12px", display: "grid", gap: "10px", fontSize: "12.5px" }}>
            <div style={{ display: "grid", gridTemplateColumns: "repeat(auto-fit, minmax(150px, 1fr))", gap: "8px" }}>
              <div style={{ padding: "8px 10px", borderRadius: "6px", background: "#f8fafc", border: "1px solid #e2e8f0" }}>
                <div style={{ fontSize: "11px", color: "#64748b" }}>Pulse confirmed invoices</div>
                <div style={{ fontWeight: 700, fontVariantNumeric: "tabular-nums" }}>{fmtCrossCheckMoney(invoicePlSync.pulseInvoicedNet, currencySymbol)}</div>
              </div>
              <div style={{ padding: "8px 10px", borderRadius: "6px", background: "#f8fafc", border: "1px solid #e2e8f0" }}>
                <div style={{ fontSize: "11px", color: "#64748b" }}>{accountingTool} invoices</div>
                <div style={{ fontWeight: 700, fontVariantNumeric: "tabular-nums" }}>{fmtCrossCheckMoney(invoicePlSync.accountingInvoicesNet, currencySymbol)}</div>
              </div>
              <div style={{ padding: "8px 10px", borderRadius: "6px", background: "#f8fafc", border: "1px solid #e2e8f0" }}>
                <div style={{ fontSize: "11px", color: "#64748b" }}>{accountingTool} P&amp;L income</div>
                <div style={{ fontWeight: 700, fontVariantNumeric: "tabular-nums" }}>{fmtCrossCheckMoney(invoicePlSync.accountingPlRevenue, currencySymbol)}</div>
              </div>
              <div style={{ padding: "8px 10px", borderRadius: "6px", background: Math.abs(invoicePlSync.nonInvoicePlRevenue || 0) > 1 ? "#fef2f2" : "#f8fafc", border: `1px solid ${Math.abs(invoicePlSync.nonInvoicePlRevenue || 0) > 1 ? "#fecaca" : "#e2e8f0"}` }}>
                <div style={{ fontSize: "11px", color: "#64748b" }}>Non-invoice P&amp;L entries</div>
                <div style={{ fontWeight: 700, fontVariantNumeric: "tabular-nums" }}>{fmtCrossCheckSigned(invoicePlSync.nonInvoicePlRevenue, currencySymbol)}</div>
              </div>
            </div>

            {(invoicePlSync.accountingOnlyInvoices || []).length > 0 && (
              <div>
                <div style={{ fontWeight: 700, fontSize: "12px", color: "#991b1b", marginBottom: "4px" }}>
                  In {accountingTool}, missing from Pulse
                </div>
                <div style={{ display: "flex", flexWrap: "wrap", gap: "6px" }}>
                  {invoicePlSync.accountingOnlyInvoices.map((ai, idx) => (
                    <QuickLinkChip
                      key={ai.id || `${ai.invoiceNo}-${idx}`}
                      tone={ai.isIgnoredInPulse ? "slate" : "amber"}
                      label={`${ai.invoiceNo} · ${ai.contactName} (${fmtCrossCheckMoney(ai.amountHome, currencySymbol)})${ai.isIgnoredInPulse ? " · Ignored" : ""}`}
                      onClick={() =>
                        onOpenInvoice?.({
                          invoiceNo: ai.invoiceNo,
                          clientName: selectedClient,
                          fallbackSummary: { client: ai.contactName, invoiceNo: ai.invoiceNo, amount: ai.amountHome, date: ai.issueDate, status: ai.status },
                        })
                      }
                    />
                  ))}
                </div>
              </div>
            )}

            {(invoicePlSync.pulseOnlyInvoices || []).length > 0 && (
              <div>
                <div style={{ fontWeight: 700, fontSize: "12px", color: "#991b1b", marginBottom: "4px" }}>
                  In Pulse, missing from {accountingTool}
                </div>
                <div style={{ display: "flex", flexWrap: "wrap", gap: "6px" }}>
                  {invoicePlSync.pulseOnlyInvoices.map((pi, idx) => (
                    <QuickLinkChip
                      key={`${pi.invoiceRef}-${idx}`}
                      tone="amber"
                      label={`${pi.invoiceRef} · ${formatClientNameDisplay(pi.customerName)} (${fmtCrossCheckMoney(pi.amount, currencySymbol)})`}
                      onClick={() =>
                        pi.job?.jobUuid
                          ? onOpenJob?.({ ...pi.job, clientName: selectedClient, endClientName: pi.job.customerName })
                          : onOpenInvoice?.({ invoiceNo: pi.invoiceRef, clientName: selectedClient, fallbackSummary: { client: pi.customerName, invoiceNo: pi.invoiceRef, amount: pi.amount } })
                      }
                    />
                  ))}
                </div>
              </div>
            )}

            {(invoicePlSync.amountMismatches || []).length > 0 && (
              <div>
                <div style={{ fontWeight: 700, fontSize: "12px", color: "#991b1b", marginBottom: "4px" }}>
                  Invoice amount mismatches
                </div>
                <div style={{ display: "flex", flexWrap: "wrap", gap: "6px" }}>
                  {invoicePlSync.amountMismatches.map((mm, idx) => (
                    <QuickLinkChip
                      key={`${mm.invoiceNumber}-${idx}`}
                      tone="amber"
                      label={`${mm.invoiceNumber} · diff ${fmtCrossCheckSigned(mm.variance, currencySymbol)}`}
                      onClick={() =>
                        onOpenInvoice?.({
                          invoiceNo: mm.invoiceNo || mm.invoiceNumber,
                          clientName: selectedClient,
                          fallbackSummary: { client: mm.contactName, invoiceNo: mm.invoiceNumber, amount: mm.accountingAmount },
                        })
                      }
                    />
                  ))}
                </div>
              </div>
            )}

            {Math.abs(invoicePlSync.nonInvoicePlRevenue || 0) > 1 && (
              <div>
                <button
                  type="button"
                  disabled={liveRevInspect?.loading}
                  onClick={onInspectLiveEntries}
                  style={{ padding: "5px 10px", fontSize: "12px", fontWeight: 600, background: "#eff6ff", color: "#1d4ed8", border: "1px solid #bfdbfe", borderRadius: "6px", cursor: liveRevInspect?.loading ? "wait" : "pointer" }}
                >
                  {liveRevInspect?.loading ? "Checking accounting entries..." : "Inspect live non-invoice entries"}
                </button>
                {liveRevInspect?.error && (
                  <div style={{ marginTop: "6px", fontSize: "12px", color: "#b91c1c" }}>{sanitizeSpreadsheetTerms(liveRevInspect.error)}</div>
                )}
                {liveRevInspect?.data?.entries?.length > 0 && (
                  <div style={{ marginTop: "8px", border: "1px solid #e2e8f0", borderRadius: "6px", overflowX: "auto" }}>
                    <table style={{ width: "100%", borderCollapse: "collapse", fontSize: "11.5px" }}>
                      <thead>
                        <tr style={{ background: "#f8fafc", borderBottom: "1px solid #e2e8f0" }}>
                          <th style={{ padding: "5px 8px", textAlign: "left" }}>Date</th>
                          <th style={{ padding: "5px 8px", textAlign: "left" }}>Account</th>
                          <th style={{ padding: "5px 8px", textAlign: "left" }}>Description</th>
                          <th style={{ padding: "5px 8px", textAlign: "right" }}>Amount</th>
                        </tr>
                      </thead>
                      <tbody>
                        {liveRevInspect.data.entries.slice(0, 20).map((e, idx) => (
                          <tr key={e.id || `live-rev-${idx}`} style={{ borderBottom: "1px solid #f1f5f9" }}>
                            <td style={{ padding: "5px 8px", whiteSpace: "nowrap", color: "#64748b" }}>{e.date || "—"}</td>
                            <td style={{ padding: "5px 8px" }}>{e.accountName || e.source || "—"}</td>
                            <td style={{ padding: "5px 8px" }}>{e.description || e.contactName || "—"}</td>
                            <td style={{ padding: "5px 8px", textAlign: "right", fontWeight: 600, fontVariantNumeric: "tabular-nums" }}>{fmtCrossCheckMoney(e.amount, currencySymbol)}</td>
                          </tr>
                        ))}
                      </tbody>
                    </table>
                  </div>
                )}
              </div>
            )}

            {Math.abs(invoicePlSync.variance || 0) > 1 && (
              <InlineSignoffForm
                title="Sign off invoice vs P&L difference"
                signoff={invoicePlSync.signoff}
                saving={savingSignoff}
                isReadOnly={isReadOnly}
                currencySymbol={currencySymbol}
                onSave={(tag, note) =>
                  onSaveSignoff?.({
                    checkDomain: "pnl_line",
                    itemKey: "invoiced_vs_acct_revenue",
                    pulseAmount: invoicePlSync.pulseAmount,
                    accountingAmount: invoicePlSync.accountingAmount,
                    reasonTag: tag,
                    noteText: note,
                  })
                }
                onClear={() => onClearSignoff?.({ checkDomain: "pnl_line", itemKey: "invoiced_vs_acct_revenue" })}
              />
            )}
          </div>
        )}
      </div>

      {/* Part B: Customer & Job Recognised Revenue Check (with strict phasing separation) */}
      <div style={{ background: "#ffffff", border: "1px solid #e2e8f0", borderRadius: "10px", overflow: "hidden" }}>
        <div style={{ padding: "14px 18px", borderBottom: "1px solid #e2e8f0", background: "#f8fafc", display: "flex", justifyContent: "space-between", alignItems: "center", flexWrap: "wrap", gap: "10px" }}>
          <div>
            <h2 style={{ margin: 0, fontSize: "15px", fontWeight: 700, color: "#0f172a" }}>
              1B. Customer &amp; job revenue check (phasing verified automatically)
            </h2>
            <div style={{ fontSize: "12px", color: "#475569", marginTop: "2px" }}>
              Only differences backed by real synced {accountingTool} invoices are marked explained by phasing. Any Pulse job without a real accounting invoice stays in Discrepancies.
            </div>
          </div>
          {totalDiscrepancies > 0 && !isReadOnly && (
            <button
              type="button"
              disabled={aiExplaining}
              onClick={onExplainVariancesWithAi}
              style={{ padding: "6px 12px", fontSize: "12px", fontWeight: 600, background: "#eff6ff", color: "#1e40af", border: "1px solid #bfdbfe", borderRadius: "6px", cursor: aiExplaining ? "wait" : "pointer", display: "inline-flex", alignItems: "center", gap: "6px" }}
            >
              {aiExplaining && <Spinner size={12} color="#1e40af" />}
              <span>{aiExplaining ? "Analysing discrepancies..." : "Explain discrepancies with AI"}</span>
            </button>
          )}
        </div>

        {aiExplanations && (
          <div style={{ margin: "12px 18px 0", padding: "12px 14px", borderRadius: "8px", background: "#f8fafc", border: "1px solid #bfdbfe" }}>
            <div style={{ display: "flex", justifyContent: "space-between", alignItems: "center", marginBottom: "6px" }}>
              <strong style={{ fontSize: "13px", color: "#1e3a8a" }}>AI variance summary</strong>
              <button type="button" onClick={onDismissAi} style={{ background: "none", border: "none", color: "#64748b", fontSize: "12px", fontWeight: 600, cursor: "pointer" }}>Dismiss</button>
            </div>
            {aiExplanations.summary && <p style={{ margin: "0 0 8px", fontSize: "12.5px", color: "#334155" }}>{aiExplanations.summary}</p>}
            {(aiExplanations.explanations || []).map((sug) => (
              <div key={sug.itemKey} style={{ background: "#ffffff", border: "1px solid #e2e8f0", borderRadius: "6px", padding: "8px 10px", marginTop: "6px", display: "flex", justifyContent: "space-between", gap: "10px", alignItems: "flex-start", flexWrap: "wrap" }}>
                <div style={{ flex: "1 1 280px", fontSize: "12px" }}>
                  <strong>{sug.clientName || sug.itemKey}</strong> · <span style={{ color: "#1d4ed8", fontWeight: 600 }}>{sug.reasonTag}</span>
                  <div style={{ color: "#475569", marginTop: "2px" }}>{sug.likelyCause}</div>
                </div>
                <button
                  type="button"
                  disabled={Boolean(notesEdits[sug.itemKey]?.saving)}
                  onClick={() => onApplyAiSuggestion?.(sug)}
                  style={{ padding: "4px 9px", fontSize: "11.5px", fontWeight: 600, background: "#ffffff", color: "#1d4ed8", border: "1px solid #93c5fd", borderRadius: "5px", cursor: "pointer" }}
                >
                  Apply to note
                </button>
              </div>
            ))}
          </div>
        )}

        {/* Filter pills & search */}
        <div style={{ padding: "12px 18px", borderBottom: "1px solid #e2e8f0", display: "flex", justifyContent: "space-between", alignItems: "center", flexWrap: "wrap", gap: "10px" }}>
          <div style={{ display: "inline-flex", flexWrap: "wrap", gap: "4px", background: "#e2e8f0", padding: "3px", borderRadius: "7px" }}>
            {[
              { id: "discrepancies", label: `Discrepancies (${totalDiscrepancies})` },
              { id: "phasing", label: `Explained by phasing (${totalPhasing})` },
              { id: "matched", label: `Matched (${totalMatched})` },
              { id: "all", label: `All (${tableRows.length})` },
            ].map((pill) => (
              <button
                key={pill.id}
                type="button"
                onClick={() => setFilterMode(pill.id)}
                style={{
                  padding: "4px 10px",
                  fontSize: "11.5px",
                  fontWeight: 600,
                  border: "none",
                  borderRadius: "5px",
                  cursor: "pointer",
                  background: filterMode === pill.id ? "#ffffff" : "transparent",
                  color: filterMode === pill.id ? (pill.id === "discrepancies" && totalDiscrepancies > 0 ? "#991b1b" : "#0f172a") : "#475569",
                }}
              >
                {pill.label}
              </button>
            ))}
          </div>

          <DeferredSearchInput
            resetKey={resetKey ?? (selectedClient || "")}
            type="text"
            value={searchQuery}
            onChange={(e) => setSearchQuery(e.target.value)}
            placeholder="Search customer, job, invoice..."
            showClearButton
            spinnerSize={11}
            spinnerRight="6px"
            style={{ fontSize: "12px", padding: "4px 8px", borderRadius: "6px", border: "1px solid #cbd5e1", width: "210px" }}
          />
        </div>

        {/* Rows grouped cleanly by filter mode */}
        {(filterMode === "discrepancies" || filterMode === "all") && (
          <div>
            {filterMode === "all" && (
              <div style={{ padding: "8px 18px", background: totalDiscrepancies > 0 ? "#fef2f2" : "#ecfdf5", fontSize: "12px", fontWeight: 700, color: totalDiscrepancies > 0 ? "#991b1b" : "#047857", borderBottom: "1px solid #e2e8f0" }}>
                Discrepancies to review ({discrepancyRows.length})
              </div>
            )}
            {renderTableShell(discrepancyRows, "No non-phasing revenue discrepancies found for this month.")}
          </div>
        )}

        {(filterMode === "phasing" || (filterMode === "all" && totalPhasing > 0)) && (
          <div style={{ borderTop: "1px solid #e2e8f0" }}>
            {filterMode === "all" && (
              <button
                type="button"
                onClick={() => setShowPhasingGroup((v) => !v)}
                style={{ width: "100%", textAlign: "left", padding: "9px 18px", background: "#f0f9ff", border: "none", borderBottom: showPhasingGroup ? "1px solid #bae6fd" : "none", fontSize: "12px", fontWeight: 700, color: "#0369a1", cursor: "pointer", display: "flex", justifyContent: "space-between", alignItems: "center" }}
              >
                <span>Explained by job phasing ({phasingRows.length}) — verified against real {accountingTool} invoices</span>
                <span>{showPhasingGroup ? "Hide" : "Show"}</span>
              </button>
            )}
            {(filterMode === "phasing" || showPhasingGroup) && renderTableShell(phasingRows, "No rows verified as multi-month job phasing.")}
          </div>
        )}

        {(filterMode === "matched" || (filterMode === "all" && totalMatched > 0)) && (
          <div style={{ borderTop: "1px solid #e2e8f0" }}>
            {filterMode === "all" && (
              <button
                type="button"
                onClick={() => setShowMatchedGroup((v) => !v)}
                style={{ width: "100%", textAlign: "left", padding: "9px 18px", background: "#f0fdf4", border: "none", borderBottom: showMatchedGroup ? "1px solid #bbf7d0" : "none", fontSize: "12px", fontWeight: 700, color: "#166534", cursor: "pointer", display: "flex", justifyContent: "space-between", alignItems: "center" }}
              >
                <span>Matched in-month ({matchedRows.length})</span>
                <span>{showMatchedGroup ? "Hide" : "Show"}</span>
              </button>
            )}
            {(filterMode === "matched" || showMatchedGroup) && renderTableShell(matchedRows, "No in-month exact matches.")}
          </div>
        )}
      </div>

      {/* Completed jobs lifetime check (when applicable) */}
      {completedJobIssues.length > 0 && (
        <div style={{ background: "#ffffff", border: "1px solid #e2e8f0", borderRadius: "10px", padding: "14px 18px" }}>
          <h3 style={{ margin: "0 0 6px", fontSize: "14px", fontWeight: 700, color: "#0f172a" }}>
            Completed jobs ending on or before {targetMonthLabel} with lifetime mismatch ({completedJobIssues.length})
          </h3>
          <div style={{ overflowX: "auto" }}>
            <table style={{ width: "100%", borderCollapse: "collapse", fontSize: "12px" }}>
              <thead>
                <tr style={{ background: "#f8fafc", borderBottom: "1px solid #e2e8f0" }}>
                  <th style={{ padding: "6px 8px", textAlign: "left" }}>Job</th>
                  <th style={{ padding: "6px 8px", textAlign: "right" }}>Recognised</th>
                  <th style={{ padding: "6px 8px", textAlign: "right" }}>Invoiced</th>
                  <th style={{ padding: "6px 8px", textAlign: "right" }}>Variance</th>
                  <th style={{ padding: "6px 8px", textAlign: "left" }}>Status</th>
                </tr>
              </thead>
              <tbody>
                {completedJobIssues.map((ji) => (
                  <tr key={ji.jobUuid || ji.jobId} style={{ borderBottom: "1px solid #f1f5f9" }}>
                    <td style={{ padding: "6px 8px" }}>
                      <QuickLinkChip
                        label={`${formatClientNameDisplay(ji.customerName)} — ${ji.jobName}`}
                        tone="slate"
                        onClick={() =>
                          onOpenJob?.({
                            jobUuid: ji.jobUuid || ji.jobId,
                            clientName: selectedClient,
                            endClientName: ji.customerName,
                            jobName: ji.jobName,
                            projectCode: ji.projectCode,
                            tabName: "Confirmed",
                          })
                        }
                      />
                    </td>
                    <td style={{ padding: "6px 8px", textAlign: "right", fontVariantNumeric: "tabular-nums" }}>{fmtCrossCheckMoney(ji.lifetimeRecognised, currencySymbol)}</td>
                    <td style={{ padding: "6px 8px", textAlign: "right", fontVariantNumeric: "tabular-nums" }}>{fmtCrossCheckMoney(ji.lifetimeInvoicedFee, currencySymbol)}</td>
                    <td style={{ padding: "6px 8px", textAlign: "right", fontWeight: 700, color: "#b91c1c", fontVariantNumeric: "tabular-nums" }}>{fmtCrossCheckSigned(ji.variance, currencySymbol)}</td>
                    <td style={{ padding: "6px 8px" }}><StepStatusBadge status={ji.status} /></td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        </div>
      )}

      {/* Footer nav */}
      <div style={{ display: "flex", justifyContent: "flex-end" }}>
        <button
          type="button"
          onClick={onNextStep}
          style={{ padding: "8px 16px", fontSize: "13px", fontWeight: 600, background: "#0047AB", color: "#ffffff", border: "none", borderRadius: "7px", cursor: "pointer" }}
        >
          Continue to Step 2: Direct costs →
        </button>
      </div>
    </div>
  );
}
