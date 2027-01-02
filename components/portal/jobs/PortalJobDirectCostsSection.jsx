import React from "react";
import { formatMoney, parseMoney } from "../../../utils/formatMoney.js";
import { ExternalSheetFieldTrigger } from "../../jobs/JobsRoleExtensions";

/**
 * Wave 10 Unified Dual Direct Costs section for `PortalJobEditModal.jsx`.
 * Sentence case only (`Rule 11`), zero spreadsheet jargon for non-admins (`Rule 13`),
 * uses `formatMoney` / `parseMoney` (`Rule 21`).
 */
export default function PortalJobModalDirectCostsSection({
  editingJob,
  updateJobCostingField,
  setEditingJob,
  formLabelStyle,
  formInputStyle,
  getFieldInputStyle,
  getFieldLockTitle,
  isEditFieldLocked,
  isReadOnly = false,
  isSysAdmin = false,
  pmaMode: _pmaMode = false,
  currencySymbol = "£",
  thousandsSeparator = ",",
  showRechRow = false,
  showRechargedToggle = false,
  isRechargedOn = false,
  onToggleRecharged = null,
  isRetainerRow3 = false,
  isVarRetainerRow3 = false,
  jcRevDisabled = false,
  jcRevLockedTitle = "",
  dcDisabled = false,
  dcLockedTitle = "",
  contrDisabled = undefined,
  contrLockedTitle = undefined,
  ptDisabled = undefined,
  ptLockedTitle = undefined,
  isPersistedEditingJob = false,
  canManageAdvanced = false,
  externalSheetLinkingEnabled = false,
  onOpenExternalFieldLink = null,
  applyRechargedSmartAllocation,
  editingJobInvoiceMatchInfo,
  editingJobCostMatchInfo,
  totalBillableFormatted = "",
  phasingSection = null,
}) {
  const effectiveDcDisabled = Boolean(isReadOnly || dcDisabled);
  const effectiveDcTitle = dcLockedTitle || undefined;
  const revExtLink = editingJob?.externalSheetLinks?.revenue || null;
  const legacyDcExtLink = editingJob?.externalSheetLinks?.directCosts || null;
  const contrExtLink = editingJob?.externalSheetLinks?.directContractorCosts || null;
  const ptExtLink = editingJob?.externalSheetLinks?.directPassthroughCosts || null;
  const useContr = Boolean(editingJob?.useDirectContractorCosts);
  const usePt = Boolean(editingJob?.useDirectPassthroughCosts);
  const jcPct = Number(editingJob?.jobCostingPct) || 0;
  const optOut = Boolean(editingJob?.jobCostingOptOut);
  const revNum = parseMoney(editingJob?.revenue, thousandsSeparator) || 0;
  const contrStr = String(editingJob?.contractorCosts ?? "").trim();
  const ptStr = String(editingJob?.externalCosts ?? "").trim();
  const ptNum = ptStr !== "" ? (parseMoney(ptStr, thousandsSeparator) || 0) : 0;
  const autoPreview = Math.round(Math.max(0, revNum - Math.max(0, ptNum)) * jcPct * 100) / 100;
  const contrNum = contrStr !== ""
    ? (parseMoney(contrStr, thousandsSeparator) || 0)
    : (useContr && jcPct > 0 && !optOut ? autoPreview : 0);
  const totalDc = Math.round((contrNum + ptNum) * 100) / 100;
  const fmt = (n) => formatMoney(n, 2, currencySymbol, thousandsSeparator);

  const showContr = Boolean(useContr || contrNum > 0.005);
  const showPt = Boolean(usePt || ptNum > 0.005);
  const showBoth = showContr && showPt;
  const contrUsesLegacyLink = Boolean(!showBoth && showContr && !contrExtLink?.linked && legacyDcExtLink?.linked);
  const ptUsesLegacyLink = Boolean(!showBoth && showPt && !ptExtLink?.linked && legacyDcExtLink?.linked);
  const effectiveContrExtLink = contrUsesLegacyLink ? legacyDcExtLink : contrExtLink;
  const effectiveContrLinkFieldType = contrUsesLegacyLink ? "directCosts" : "directContractorCosts";
  const effectivePtExtLink = ptUsesLegacyLink ? legacyDcExtLink : ptExtLink;
  const effectivePtLinkFieldType = ptUsesLegacyLink ? "directCosts" : "directPassthroughCosts";
  const effectiveContrDisabled = Boolean(isReadOnly || (contrDisabled !== undefined ? contrDisabled : dcDisabled) || contrUsesLegacyLink);
  const effectiveContrTitle = ((contrLockedTitle !== undefined ? contrLockedTitle : dcLockedTitle) || (contrUsesLegacyLink ? "Synced with linked source" : "")) || undefined;
  const effectivePtDisabled = Boolean(isReadOnly || (ptDisabled !== undefined ? ptDisabled : dcDisabled) || ptUsesLegacyLink);
  const effectivePtTitle = ((ptLockedTitle !== undefined ? ptLockedTitle : dcLockedTitle) || (ptUsesLegacyLink ? "Synced with linked source" : "")) || undefined;
  const isIncomeMode = String(editingJob?.revenueOrIncomeMode || "").trim().toLowerCase() === "income";
  const gridCols = showBoth ? "2fr 2fr 2fr" : "1fr";
  const row3GridCols = showRechRow
    ? (showRechargedToggle ? "2fr 1.8fr 1.8fr 0.85fr minmax(108px, 0.95fr)" : "2fr 2fr 2fr 1fr")
    : (showRechargedToggle ? "2fr 1fr minmax(120px, 1fr)" : "2fr 1fr");

  return (
    <div style={{ display: "flex", flexDirection: "column", gap: "0.75rem", background: "#f8fafc", border: "1px solid #e2e8f0", borderRadius: "8px", padding: "0.85rem" }}>
      <div className="modal-form-row modal-form-row-3" style={{ display: "grid", gridTemplateColumns: row3GridCols, gap: "0.75rem" }}>
        <div title={jcRevLockedTitle}>
          <div className="modal-row3-label-wrap" style={{ display: "flex", alignItems: "center", justifyContent: "space-between", gap: "6px" }}>
            <label style={formLabelStyle} title="Compulsory field">
              {isVarRetainerRow3
                ? "Base monthly revenue (excl. VAT) *"
                : isRetainerRow3
                  ? (isIncomeMode ? (showPt ? "Monthly gross fee / revenue (excl. VAT) *" : "Monthly income (excl. VAT) *") : "Monthly revenue (excl. VAT) *")
                  : (isIncomeMode ? (showPt ? "Gross fee / revenue (excl. VAT) *" : "Income (excl. VAT) *") : "Revenue (excl. VAT) *")}
            </label>
            {isPersistedEditingJob && !isRetainerRow3 && !isVarRetainerRow3 && typeof onOpenExternalFieldLink === "function" && (
              <ExternalSheetFieldTrigger
                canManageAdvanced={canManageAdvanced}
                externalSheetLinkingEnabled={externalSheetLinkingEnabled}
                isSysAdmin={isSysAdmin}
                fieldLabel="revenue"
                link={revExtLink}
                compact
                onClick={() => onOpenExternalFieldLink("revenue", revExtLink)}
              />
            )}
          </div>
          <input
            type="text"
            required
            disabled={jcRevDisabled}
            readOnly={jcRevDisabled}
            title={jcRevLockedTitle}
            value={editingJob.revenue ?? ""}
            onChange={(e) => {
              if (jcRevDisabled) return;
              updateJobCostingField({ revenue: e.target.value }, { formatRevenue: false });
            }}
            onBlur={(e) => {
              if (jcRevDisabled) return;
              const n = parseMoney(e.target.value, thousandsSeparator);
              if (Number.isFinite(n)) updateJobCostingField({ revenue: fmt(n) }, { formatRevenue: true });
            }}
            style={getFieldInputStyle("revenue", false)}
          />
          <div className="modal-row3-help-wrap">
          {editingJobInvoiceMatchInfo?.isConfirmed && !isRetainerRow3 && !isVarRetainerRow3 && editingJobInvoiceMatchInfo.liveComp && (
            <div style={{ marginTop: "4px", display: "flex", alignItems: "center", gap: "6px", flexWrap: "wrap", fontSize: "11px" }}>
              <span style={{ color: "#475569", fontWeight: 600 }}>
                Left to inv: {fmt(editingJobInvoiceMatchInfo.liveComp.leftToInvoice)}
              </span>
              {editingJobInvoiceMatchInfo.matchInvoicedTarget && !jcRevDisabled && (
                <button
                  type="button"
                  onClick={() => updateJobCostingField({ revenue: fmt(editingJobInvoiceMatchInfo.matchInvoicedTarget.targetRevenue) }, { formatRevenue: true })}
                  style={{ padding: "2px 8px", borderRadius: "6px", border: "1px solid #93c5fd", background: "#eff6ff", color: "#1d4ed8", fontSize: "11px", fontWeight: 600, cursor: "pointer" }}
                >
                  Match invoiced ({fmt(editingJobInvoiceMatchInfo.matchInvoicedTarget.targetRevenue)})
                </button>
              )}
            </div>
          )}
          </div>
        </div>
        {showRechRow && (
          <>
            <div>
              <div className="modal-row3-label-wrap">
                <label style={formLabelStyle}>Recharged expenses (excl. VAT)</label>
              </div>
              <input
                type="text"
                disabled={isReadOnly}
                value={editingJob.rechargedExpenses || ""}
                placeholder={`${currencySymbol}0`}
                onChange={(e) => updateJobCostingField({ rechargedExpenses: e.target.value })}
                onBlur={(e) => setEditingJob((prev) => applyRechargedSmartAllocation(prev, e.target.value))}
                style={formInputStyle}
              />
              <div className="modal-row3-help-wrap" />
            </div>
            <div>
              <div className="modal-row3-label-wrap">
                <label style={formLabelStyle}>Total billable (excl. VAT)</label>
              </div>
              <input
                type="text"
                readOnly
                disabled
                value={totalBillableFormatted}
                style={{ ...formInputStyle, background: "#f1f5f9", color: "#334155", fontWeight: 600, cursor: "not-allowed" }}
              />
              <div className="modal-row3-help-wrap" />
            </div>
          </>
        )}
        <div title={getFieldLockTitle("vat")}>
          <div className="modal-row3-label-wrap">
            <label style={formLabelStyle} title="Compulsory field">VAT? *</label>
          </div>
          <select
            value={editingJob.vat || "Yes"}
            disabled={isEditFieldLocked("vat")}
            title={getFieldLockTitle("vat")}
            onChange={(e) => setEditingJob({ ...editingJob, vat: e.target.value })}
            style={getFieldInputStyle("vat", true)}
          >
            <option value="Yes">Yes</option>
            <option value="No">No</option>
          </select>
          <div className="modal-row3-help-wrap" />
        </div>
        {showRechargedToggle && (
          <div>
            <div className="modal-row3-label-wrap">
              <label
                style={formLabelStyle}
                title="Costs incurred on behalf of clients and added to invoices (excluded from revenue)"
              >
                Recharged expenses?
              </label>
            </div>
            <label
              title="Costs incurred on behalf of clients and added to invoices (excluded from revenue)"
              style={{
                height: "36px",
                boxSizing: "border-box",
                display: "flex",
                alignItems: "center",
                gap: "7px",
                padding: "0 10px",
                borderRadius: "6px",
                border: isRechargedOn ? "1px solid #93c5fd" : "1px solid #cbd5e1",
                background: isRechargedOn ? "#eff6ff" : "#ffffff",
                color: isRechargedOn ? "#0047AB" : "#334155",
                fontSize: "var(--pma-text-sm, 12.5px)",
                fontWeight: 600,
                cursor: isReadOnly ? "not-allowed" : "pointer",
                userSelect: "none",
                whiteSpace: "nowrap",
              }}
            >
              <input
                type="checkbox"
                checked={Boolean(isRechargedOn)}
                disabled={isReadOnly}
                onChange={(e) => onToggleRecharged?.(e.target.checked)}
                style={{ margin: 0, cursor: isReadOnly ? "not-allowed" : "pointer" }}
              />
              <span>{isRechargedOn ? "Yes" : "No"}</span>
            </label>
            <div className="modal-row3-help-wrap" />
          </div>
        )}
      </div>

      {(showContr || showPt) && (
        <div className="modal-form-row modal-form-row-jc" style={{ display: "grid", gridTemplateColumns: gridCols, gap: "0.75rem" }}>
          {showContr && (
            <div title={effectiveContrTitle}>
              <div style={{ display: "flex", justifyContent: "space-between", alignItems: "center", gap: "6px", marginBottom: "2px" }}>
                <label style={formLabelStyle}>
                  Contractor costs
                </label>
                <div style={{ display: "inline-flex", alignItems: "center", gap: "6px" }}>
                  {jcPct > 0 && !effectiveContrDisabled && (
                    <label style={{ display: "inline-flex", alignItems: "center", gap: "4px", fontSize: "11px", color: "#475569", cursor: "pointer" }}>
                      <input
                        type="checkbox"
                        checked={!optOut}
                        onChange={(e) => updateJobCostingField({ jobCostingOptOut: !e.target.checked })}
                      />
                      Apply {(jcPct * 100).toFixed(2).replace(/\.00$/, "")}%
                    </label>
                  )}
                  {isPersistedEditingJob && !isRetainerRow3 && !isVarRetainerRow3 && typeof onOpenExternalFieldLink === "function" && (
                    <ExternalSheetFieldTrigger
                      canManageAdvanced={canManageAdvanced}
                      externalSheetLinkingEnabled={externalSheetLinkingEnabled}
                      isSysAdmin={isSysAdmin}
                      fieldLabel="contractor costs"
                      link={effectiveContrExtLink}
                      compact
                      onClick={() => onOpenExternalFieldLink(effectiveContrLinkFieldType, effectiveContrExtLink)}
                    />
                  )}
                </div>
              </div>
              <input
                type="text"
                disabled={effectiveContrDisabled}
                readOnly={effectiveContrDisabled}
                title={effectiveContrTitle}
                value={editingJob.contractorCosts ?? ""}
                placeholder={jcPct > 0 && !optOut ? `Auto: ${fmt(autoPreview)}` : `${currencySymbol}0`}
                onChange={(e) => {
                  if (effectiveContrDisabled) return;
                  updateJobCostingField({ contractorCosts: e.target.value });
                }}
                style={{
                  ...formInputStyle,
                  ...(effectiveContrDisabled ? { background: "#f1f5f9", color: "#64748b", cursor: "not-allowed" } : {}),
                }}
              />
              {editingJobCostMatchInfo?.isConfirmed && !isRetainerRow3 && !isVarRetainerRow3 && (
                <div style={{ marginTop: "4px", display: "flex", flexDirection: "column", gap: "4px" }}>
                  <label style={{ display: "inline-flex", alignItems: "center", gap: "6px", fontSize: "11px", fontWeight: 600, color: effectiveContrDisabled ? "#94a3b8" : "#334155", cursor: effectiveContrDisabled ? "not-allowed" : "pointer" }}>
                    <input
                      type="checkbox"
                      disabled={effectiveContrDisabled}
                      checked={Boolean(editingJob.matchContractorToBills)}
                      onChange={(e) => updateJobCostingField({ matchContractorToBills: e.target.checked })}
                    />
                    Auto-match attached bills
                  </label>
                  {!effectiveContrDisabled && !editingJob.matchContractorToBills && editingJobCostMatchInfo.contractorMatchTarget && (
                    <button
                      type="button"
                      onClick={() => updateJobCostingField({ contractorCosts: fmt(editingJobCostMatchInfo.contractorMatchTarget.targetContractorCosts), matchContractorToBills: false })}
                      style={{ alignSelf: "flex-start", padding: "2px 8px", borderRadius: "6px", border: "1px solid #93c5fd", background: "#eff6ff", color: "#1d4ed8", fontSize: "11px", fontWeight: 600, cursor: "pointer" }}
                    >
                      Match billed ({fmt(editingJobCostMatchInfo.contractorMatchTarget.targetContractorCosts)})
                    </button>
                  )}
                </div>
              )}
            </div>
          )}

          {showPt && (
            <div title={effectivePtTitle}>
              <div style={{ display: "flex", justifyContent: "space-between", alignItems: "center", gap: "6px", marginBottom: "2px" }}>
                <label style={formLabelStyle}>
                  Pass-through costs
                </label>
                {isPersistedEditingJob && !isRetainerRow3 && !isVarRetainerRow3 && typeof onOpenExternalFieldLink === "function" && (
                  <ExternalSheetFieldTrigger
                    canManageAdvanced={canManageAdvanced}
                    externalSheetLinkingEnabled={externalSheetLinkingEnabled}
                    isSysAdmin={isSysAdmin}
                    fieldLabel="pass-through costs"
                    link={effectivePtExtLink}
                    compact
                    onClick={() => onOpenExternalFieldLink(effectivePtLinkFieldType, effectivePtExtLink)}
                  />
                )}
              </div>
              <input
                type="text"
                disabled={effectivePtDisabled}
                readOnly={effectivePtDisabled}
                title={effectivePtTitle}
                value={editingJob.externalCosts ?? ""}
                placeholder={`${currencySymbol}0`}
                onChange={(e) => {
                  if (effectivePtDisabled) return;
                  updateJobCostingField({ externalCosts: e.target.value });
                }}
                style={{
                  ...formInputStyle,
                  ...(effectivePtDisabled ? { background: "#f1f5f9", color: "#64748b", cursor: "not-allowed" } : {}),
                }}
              />
              {!showBoth && editingJobCostMatchInfo?.isConfirmed && !isRetainerRow3 && !isVarRetainerRow3 && !effectivePtDisabled && editingJobCostMatchInfo.directCostsMatchTarget && (
                <button
                  type="button"
                  onClick={() => updateJobCostingField({ externalCosts: fmt(editingJobCostMatchInfo.directCostsMatchTarget.targetDirectCosts) })}
                  style={{ marginTop: "4px", alignSelf: "flex-start", padding: "2px 8px", borderRadius: "6px", border: "1px solid #93c5fd", background: "#eff6ff", color: "#1d4ed8", fontSize: "11px", fontWeight: 600, cursor: "pointer" }}
                >
                  Match billed ({fmt(editingJobCostMatchInfo.directCostsMatchTarget.targetDirectCosts)})
                </button>
              )}
            </div>
          )}

          {showBoth && (
            <div title={effectiveDcTitle}>
              <div style={{ display: "flex", justifyContent: "space-between", alignItems: "center", gap: "6px", marginBottom: "2px" }}>
                <label style={formLabelStyle}>
                  {isRetainerRow3 ? "Total monthly direct costs (excl. VAT)" : "Total direct costs (excl. VAT)"}
                </label>
              </div>
              <input
                type="text"
                readOnly
                disabled
                value={fmt(totalDc)}
                style={{ ...formInputStyle, background: "#f1f5f9", color: "#334155", fontWeight: 600, cursor: "not-allowed" }}
              />
            </div>
          )}
        </div>
      )}
      {phasingSection}
    </div>
  );
}
