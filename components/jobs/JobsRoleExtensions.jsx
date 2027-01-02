import React, { useState } from "react";
import { createPortal } from "react-dom";
import CrmOverrideUnlockModal from "../CrmOverrideUnlockModal";
import ExternalSheetLinkModal, { ExternalSheetSyncIcon } from "../ExternalSheetLinkModal";
import FormulaOverrideConfirmModal from "../FormulaOverrideConfirmModal";
import Spinner from "../Spinner";
import { MODAL_ESCAPE_PRIORITY, useModalEscape } from "../../hooks/useModalEscape";
import { normalizeOverrideProjectCode } from "../../utils/crmSyncPermissions";
import { sanitizeSpreadsheetTerms } from "../../utils/helpers";
import { formatClientNameDisplay } from "../../utils/noClientNameHelpers";

/**
 * Compact CRM override/conflict pills rendered on table rows and mobile cards
 * for Admins and Client Managers.
 */
export function CrmRowStatusPills({
  canManageAdvanced = true,
  override = null,
}) {
  if (!canManageAdvanced || !override) return null;
  const fieldEntries = Object.entries(override.fieldOverrides || {});
  const hasStageOv = Boolean(override.stageOverride?.forcedStage);
  const hasConflict = Boolean(override.conflictState?.kind);
  const isStale = Boolean(
    override.stageOverride?.isStale || fieldEntries.some(([, v]) => Boolean(v?.isStale))
  );
  if (!hasConflict && !hasStageOv && fieldEntries.length === 0) return null;

  const badgeStyle = (variant) => {
    if (variant === "conflict") {
      return {
        background: "#fef2f2",
        color: "#b91c1c",
        border: "1px solid #fecaca",
      };
    }
    return {
      background: "#fffbeb",
      color: "#b45309",
      border: "1px solid #fde68a",
    };
  };

  const label = hasConflict
    ? "Sync conflict"
    : isStale
      ? "Override stale"
      : "Overridden";

  const style = badgeStyle(hasConflict ? "conflict" : "override");
  const titleParts = [];
  if (override.stageOverride?.forcedStage) {
    titleParts.push(`Stage forced to ${override.stageOverride.forcedStage}`);
  }
  fieldEntries.forEach(([fk, fv]) => {
    titleParts.push(`${fv?.fieldLabel || fk}: ${String(fv?.forcedValue ?? "")}`);
  });
  if (override.conflictState?.message) {
    titleParts.push(override.conflictState.message);
  }

  return (
    <span
      title={titleParts.join(" • ")}
      style={{
        ...style,
        fontSize: "var(--pma-text-2xs, 10px)",
        fontWeight: "600",
        padding: "1px 6px",
        borderRadius: "4px",
        whiteSpace: "nowrap",
        display: "inline-flex",
        alignItems: "center",
      }}
    >
      {label}
    </span>
  );
}

/**
 * Edit-modal banner showing CRM lock unlock toggle, override grace countdown,
 * conflict state, and Extend 14 days / Revert to CRM actions.
 */
export function CrmModalOverrideBanner({
  canManageAdvanced = false,
  canOverrideCrm,
  isCrmDeal = false,
  crmDisplayName = "CRM",
  isUnlocked = false,
  override = null,
  projectCode = "",
  clientId = "",
  clientName = "",
  onRequestUnlock,
  onRelock,
  onAfterResolve,
  onError,
}) {
  const [resolving, setResolving] = useState(false);
  const effectiveCanOverride = canOverrideCrm !== undefined ? Boolean(canOverrideCrm) : Boolean(canManageAdvanced);

  if (!effectiveCanOverride || !isCrmDeal) return null;

  const fieldList = Object.entries(override?.fieldOverrides || {});
  const stageOv = override?.stageOverride || null;
  const conflict = override?.conflictState || null;
  const hasActiveOverride = Boolean(fieldList.length > 0 || stageOv?.forcedStage || conflict?.kind);
  const cleanCode = String(projectCode || "").trim();

  const handleResolve = async (payload) => {
    if (!clientId || !normalizeOverrideProjectCode(cleanCode) || resolving) return;
    setResolving(true);
    try {
      const res = await fetch("/api/portal/resolve-crm-override", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          clientId,
          clientName,
          projectCode: cleanCode,
          ...payload,
        }),
      });
      const data = await res.json().catch(() => ({}));
      if (!res.ok || !data?.success) {
        throw new Error(data?.error || "Failed to update CRM override.");
      }
      if (typeof onAfterResolve === "function") await onAfterResolve(payload);
    } catch (err) {
      if (typeof onError === "function") onError(err?.message || "Failed to update CRM override.");
    } finally {
      setResolving(false);
    }
  };

  return (
    <div style={{ display: "flex", flexDirection: "column", gap: "8px", marginBottom: "12px" }}>
      <div
        style={{
          background: isUnlocked ? "#fffbeb" : "#f8fafc",
          border: `1px solid ${isUnlocked ? "#fde68a" : "#e2e8f0"}`,
          borderRadius: "8px",
          padding: "8px 12px",
          fontSize: "var(--pma-text-sm, 12px)",
          color: isUnlocked ? "#92400e" : "#475569",
          display: "flex",
          alignItems: "center",
          justifyContent: "space-between",
          gap: "10px",
          flexWrap: "wrap",
        }}
      >
        <span>
          {isUnlocked
            ? `Manual override active: ${crmDisplayName}-synced fields are unlocked for a 14-day grace period.`
            : `Synced with ${crmDisplayName}: CRM-managed fields are locked by default.`}
        </span>
        {isUnlocked ? (
          <button
            type="button"
            onClick={() => onRelock?.()}
            style={{
              padding: "4px 10px",
              borderRadius: "6px",
              border: "1px solid #d97706",
              background: "#ffffff",
              color: "#92400e",
              fontSize: "var(--pma-text-xs, 11.5px)",
              fontWeight: "600",
              cursor: "pointer",
            }}
          >
            Re-lock fields
          </button>
        ) : (
          <button
            type="button"
            onClick={() => onRequestUnlock?.()}
            style={{
              padding: "4px 10px",
              borderRadius: "6px",
              border: "1px solid #f59e0b",
              background: "#fffbeb",
              color: "#b45309",
              fontSize: "var(--pma-text-xs, 11.5px)",
              fontWeight: "600",
              cursor: "pointer",
            }}
          >
            Unlock CRM fields
          </button>
        )}
      </div>

      {hasActiveOverride && (
        <div
          style={{
            background: conflict?.kind ? "#fef2f2" : "#fffbeb",
            border: `1px solid ${conflict?.kind ? "#fecaca" : "#fde68a"}`,
            borderRadius: "8px",
            padding: "9px 12px",
            fontSize: "var(--pma-text-sm, 12px)",
            color: conflict?.kind ? "#991b1b" : "#92400e",
            display: "flex",
            flexDirection: "column",
            gap: "5px",
          }}
        >
          <div style={{ display: "flex", justifyContent: "space-between", alignItems: "center", gap: "8px", flexWrap: "wrap" }}>
            <strong>
              {conflict?.kind
                ? `Sync conflict — overridden in Pulse awaiting ${crmDisplayName} update`
                : `Overridden in Pulse — awaiting ${crmDisplayName} update`}
            </strong>
            <div style={{ display: "flex", gap: "6px", flexWrap: "wrap" }}>
              {(fieldList.length > 0 || stageOv?.forcedStage) && (
                <button
                  type="button"
                  disabled={resolving}
                  onClick={() =>
                    handleResolve({ mode: "extend", includeStage: Boolean(stageOv?.forcedStage) })
                  }
                  style={{
                    padding: "3px 9px",
                    borderRadius: "5px",
                    border: "1px solid #d97706",
                    background: "#ffffff",
                    color: "#b45309",
                    fontSize: "var(--pma-text-xs, 11px)",
                    fontWeight: "600",
                    cursor: resolving ? "wait" : "pointer",
                  }}
                >
                  {resolving ? "Updating..." : "Extend 14 days"}
                </button>
              )}
              {conflict?.kind !== "delete_blocked_actuals" && (
                <button
                  type="button"
                  disabled={resolving}
                  onClick={() =>
                    handleResolve({
                      mode: "revert",
                      fieldKey: "ALL",
                      includeStage: Boolean(stageOv?.forcedStage),
                      clearConflict: true,
                    })
                  }
                  style={{
                    padding: "3px 9px",
                    borderRadius: "5px",
                    border: "1px solid #fecaca",
                    background: "#ffffff",
                    color: "#b91c1c",
                    fontSize: "var(--pma-text-xs, 11px)",
                    fontWeight: "600",
                    cursor: resolving ? "wait" : "pointer",
                  }}
                >
                  Revert to CRM
                </button>
              )}
            </div>
          </div>

          {stageOv?.forcedStage && (
            <div>
              Stage forced to <strong>{stageOv.forcedStage === "confirmed" ? "Confirmed" : "Pipeline"}</strong> (
              {stageOv.isStale ? "overdue" : `${stageOv.daysRemaining}d left`})
              {stageOv.note ? ` — "${stageOv.note}"` : ""}
            </div>
          )}

          {fieldList.map(([fk, fv]) => (
            <div key={fk}>
              <strong>{fv.fieldLabel || fk}:</strong> {String(fv.forcedValue ?? "—")} (was{" "}
              {String(fv.crmBaselineValue ?? "—")} in {crmDisplayName},{" "}
              {fv.isStale ? "overdue" : `${fv.daysRemaining}d left`})
              {fv.note ? ` — "${fv.note}"` : ""}
            </div>
          ))}
        </div>
      )}
    </div>
  );
}

/**
 * Per-field trigger icon & action to link/edit/inspect an external Google Sheet link.
 */
export function ExternalSheetFieldTrigger({
  canManageAdvanced = false,
  externalSheetLinkingEnabled = false,
  link = null,
  isSysAdmin = false,
  fieldLabel = "value",
  onClick,
  compact = false,
}) {
  if (!canManageAdvanced || !externalSheetLinkingEnabled) return null;

  const isLinked = Boolean(link);
  const status = !isLinked ? "unlinked" : link.lastStatus === "error" ? "error" : "ok";
  const tipParts = isLinked
    ? [
        `Linked to external source (${link.lastStatus === "error" ? "sync error" : "synced"})`,
        ...(canManageAdvanced && link.sheetName && link.cellRef ? [`${link.sheetName}!${link.cellRef}`] : []),
        ...(link.lastError ? [isSysAdmin ? link.lastError : sanitizeSpreadsheetTerms(link.lastError)] : []),
      ]
    : [`Link ${fieldLabel.toLowerCase()} to external Google Sheet`];

  return (
    <button
      type="button"
      onClick={(e) => {
        e.stopPropagation();
        onClick?.();
      }}
      title={tipParts.join(" — ")}
      style={{
        display: "inline-flex",
        alignItems: "center",
        gap: "4px",
        padding: compact ? "0" : "2px 6px",
        border: compact ? "none" : `1px solid ${status === "error" ? "#fca5a5" : isLinked ? "#7dd3fc" : "#cbd5e1"}`,
        borderRadius: "5px",
        background: compact ? "transparent" : status === "error" ? "#fef2f2" : isLinked ? "#f0f9ff" : "#ffffff",
        color: status === "error" ? "#dc2626" : isLinked ? "#0369a1" : "#475569",
        fontSize: "var(--pma-text-2xs, 10.5px)",
        fontWeight: "600",
        cursor: "pointer",
        flexShrink: 0,
      }}
    >
      <ExternalSheetSyncIcon size={compact ? 11 : 12} status={status} title={tipParts.join(" — ")} />
      {!compact && <span>{isLinked ? (status === "error" ? "Link error" : "Linked") : "Link"}</span>}
    </button>
  );
}

/**
 * Header summary pill showing external link status for the editing job.
 */
export function ExternalSheetModalToggle({
  canManageAdvanced = false,
  externalSheetLinkingEnabled = false,
  externalSheetLinks = null,
  onLinkField,
}) {
  if (!canManageAdvanced || !externalSheetLinkingEnabled) return null;
  const hasRev = Boolean(externalSheetLinks?.revenue);
  const hasDc = Boolean(externalSheetLinks?.directCosts);
  if (!hasRev && !hasDc) {
    return (
      <button
        type="button"
        onClick={() => onLinkField?.("revenue")}
        style={{
          padding: "4px 9px",
          borderRadius: "6px",
          border: "1px solid #cbd5e1",
          background: "#f8fafc",
          color: "#475569",
          fontSize: "var(--pma-text-xs, 11px)",
          fontWeight: "600",
          cursor: "pointer",
          display: "inline-flex",
          alignItems: "center",
          gap: "5px",
        }}
      >
        <ExternalSheetSyncIcon size={11} status="unlinked" />
        Link external Google Sheet
      </button>
    );
  }
  const hasError = externalSheetLinks?.revenue?.lastStatus === "error" || externalSheetLinks?.directCosts?.lastStatus === "error";
  return (
    <button
      type="button"
      onClick={() => onLinkField?.(hasRev ? "revenue" : "directCosts")}
      style={{
        padding: "4px 9px",
        borderRadius: "6px",
        border: `1px solid ${hasError ? "#fca5a5" : "#7dd3fc"}`,
        background: hasError ? "#fef2f2" : "#e0f2fe",
        color: hasError ? "#b91c1c" : "#0369a1",
        fontSize: "var(--pma-text-xs, 11px)",
        fontWeight: "600",
        cursor: "pointer",
        display: "inline-flex",
        alignItems: "center",
        gap: "5px",
      }}
    >
      <ExternalSheetSyncIcon size={11} status={hasError ? "error" : "ok"} />
      {hasError ? "External link error" : "External link active"}
    </button>
  );
}

/**
 * Pipeline footer action allowing Admins and Client Managers to mark a
 * pipeline deal as already confirmed without creating a duplicate job.
 */
export function MarkPipelineAlreadyConfirmedButton({
  canManageAdvanced = false,
  canMarkAlreadyConfirmed,
  isPipelineJob = false,
  isNewJob = false,
  isCrmLocked = false,
  isCrmUnlocked = false,
  crmDisplayName = "CRM",
  crmOverrideNote = "",
  clientId = "",
  clientName = "",
  job = null,
  disabled = false,
  zIndex = 10050,
  onSuccess,
  onError,
  onRequireUnlock,
}) {
  const overlayZIndex = Math.max(10050, Number(zIndex) || 10050);
  const [confirmOpen, setConfirmOpen] = useState(false);
  const [busy, setBusy] = useState(false);

  useModalEscape(Boolean(confirmOpen), () => !busy && setConfirmOpen(false), {
    isSaving: busy,
    priority: MODAL_ESCAPE_PRIORITY.CONFIRM,
  });

  const effectiveCanMark =
    canMarkAlreadyConfirmed !== undefined ? Boolean(canMarkAlreadyConfirmed) : Boolean(canManageAdvanced);

  if (!effectiveCanMark || !isPipelineJob || isNewJob || !job) return null;

  const handleClick = () => {
    if (isCrmLocked && !isCrmUnlocked) {
      if (typeof onRequireUnlock === "function") onRequireUnlock();
      return;
    }
    setConfirmOpen(true);
  };

  const handleConfirm = async () => {
    if (busy || !clientId) return;
    setBusy(true);
    try {
      const res = await fetch("/api/portal/mark-pipeline-already-confirmed", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          clientId,
          clientName,
          jobName: job.jobName || "",
          endClientName: job.client || "",
          rowNum: job.rowNumber,
          ...(job.jobUuid ? { jobUuid: job.jobUuid } : {}),
          updates: [],
          ...(isCrmUnlocked
            ? {
                crmOverride: true,
                ...(crmOverrideNote ? { crmOverrideNote } : {}),
              }
            : {}),
        }),
      });
      const data = await res.json().catch(() => ({}));
      if (!res.ok || !data?.success) {
        throw new Error(data?.error || "Failed to mark job as already confirmed.");
      }
      setConfirmOpen(false);
      if (typeof onSuccess === "function") await onSuccess();
    } catch (err) {
      if (typeof onError === "function") {
        onError(err?.message || "Failed to mark job as already confirmed.");
      }
    } finally {
      setBusy(false);
    }
  };

  return (
    <>
      <button
        type="button"
        disabled={disabled || busy}
        onClick={handleClick}
        title={
          isCrmLocked && !isCrmUnlocked
            ? `Synced with ${crmDisplayName} — unlock CRM fields first`
            : "Mark this pipeline deal as already confirmed without duplicating it"
        }
        style={{
          padding: "7px 12px",
          borderRadius: "7px",
          border: "1px solid #cbd5e1",
          background: "#ffffff",
          color: "#334155",
          fontSize: "var(--pma-text-sm, 12.5px)",
          fontWeight: "600",
          cursor: disabled || busy ? "not-allowed" : "pointer",
          whiteSpace: "nowrap",
        }}
      >
        Mark as already confirmed
      </button>

      {confirmOpen && (() => {
        const confirmOverlay = (
          <div
            style={{
              position: "fixed",
              inset: 0,
              background: "rgba(15, 23, 42, 0.55)",
              zIndex: overlayZIndex,
              display: "flex",
              alignItems: "center",
              justifyContent: "center",
              padding: "calc(16px + env(safe-area-inset-top, 0px)) calc(16px + env(safe-area-inset-right, 0px)) calc(16px + env(safe-area-inset-bottom, 0px)) calc(16px + env(safe-area-inset-left, 0px))", boxSizing: "border-box",
            }}
            onClick={(e) => {
              if (e.target === e.currentTarget && !busy) setConfirmOpen(false);
            }}
          >
            <div
              role="dialog"
              aria-modal="true"
              aria-labelledby="mark-already-confirmed-title"
              style={{
                background: "#ffffff",
                borderRadius: "12px",
                padding: "22px 24px",
                width: "min(92vw, 440px)",
                maxHeight: "min(90dvh, 100%)",
                overflowY: "auto",
                WebkitOverflowScrolling: "touch",
                boxShadow: "0 20px 60px rgba(15, 23, 42, 0.3)",
                border: "1px solid #e2e8f0",
              }}
            >
              <h3 id="mark-already-confirmed-title" style={{ margin: "0 0 8px", fontSize: "var(--pma-text-lg, 15.5px)", fontWeight: "700", color: "#0f172a" }}>
                Mark as already confirmed?
              </h3>
              <p style={{ margin: "0 0 18px", fontSize: "var(--pma-text-base, 13px)", color: "#475569", lineHeight: "1.5" }}>
                This marks <strong>{formatClientNameDisplay(job.client)} - {job.jobName || "this deal"}</strong> as already confirmed (100% likelihood) and hides it from the pipeline without creating a new confirmed entry.
              </p>
              <div style={{ display: "flex", justifyContent: "flex-end", gap: "8px" }}>
                <button
                  type="button"
                  disabled={busy}
                  onClick={() => setConfirmOpen(false)}
                  style={{
                    padding: "8px 14px",
                    borderRadius: "6px",
                    border: "1px solid #cbd5e1",
                    background: "#ffffff",
                    color: "#334155",
                    fontSize: "var(--pma-text-base, 13px)",
                    fontWeight: "600",
                    cursor: busy ? "not-allowed" : "pointer",
                  }}
                >
                  Cancel
                </button>
                <button
                  type="button"
                  disabled={busy}
                  onClick={handleConfirm}
                  style={{
                    padding: "8px 15px",
                    borderRadius: "6px",
                    border: "none",
                    background: "#0284c7",
                    color: "#ffffff",
                    fontSize: "var(--pma-text-base, 13px)",
                    fontWeight: "600",
                    cursor: busy ? "wait" : "pointer",
                    display: "inline-flex",
                    alignItems: "center",
                    gap: "6px",
                  }}
                >
                  {busy ? <Spinner size={13} color="#ffffff" /> : null}
                  {busy ? "Updating..." : "Mark as already confirmed"}
                </button>
              </div>
            </div>
          </div>
        );
        return typeof document !== "undefined" ? createPortal(confirmOverlay, document.body) : confirmOverlay;
      })()}
    </>
  );
}

/**
 * Admin-only row number diagnostic badge inside the Delete job modal.
 */
export function AdminDeleteJobDiagnostics({ isSysAdmin = false, rowNumber = null, childRowNumbers = [] }) {
  if (!isSysAdmin || !rowNumber) return null;
  const childCount = Array.isArray(childRowNumbers) ? childRowNumbers.length : 0;
  return (
    <div
      style={{
        marginTop: "6px",
        padding: "5px 9px",
        borderRadius: "6px",
        background: "#f8fafc",
        border: "1px solid #e2e8f0",
        fontSize: "var(--pma-text-xs, 11px)",
        color: "#475569",
      }}
    >
      Row #{rowNumber}
      {childCount > 0 ? ` (+${childCount} continuation row${childCount === 1 ? "" : "s"})` : ""}
    </div>
  );
}

/**
 * Admin-only checkbox to confirm deleting a CRM-linked job via crmOverride.
 */
export function AdminCrmDeleteOverrideCheckbox({
  isSysAdmin = false,
  isCrmDeal = false,
  crmDisplayName = "CRM",
  checked = false,
  onChange,
}) {
  if (!isSysAdmin || !isCrmDeal) return null;
  return (
    <label
      style={{
        display: "flex",
        alignItems: "flex-start",
        gap: "8px",
        marginTop: "10px",
        padding: "8px 10px",
        borderRadius: "7px",
        background: "#fef2f2",
        border: "1px solid #fecaca",
        fontSize: "var(--pma-text-sm, 12px)",
        color: "#991b1b",
        cursor: "pointer",
      }}
    >
      <input
        type="checkbox"
        checked={Boolean(checked)}
        onChange={(e) => onChange?.(Boolean(e.target.checked))}
        style={{ marginTop: "2px", accentColor: "#dc2626" }}
      />
      <span>
        Admin CRM override: force delete this {crmDisplayName}-linked job from Pulse anyway.
      </span>
    </label>
  );
}

/**
 * Hosts CRM Unlock, External Google Sheet Link, and Formula Override dialogs
 * outside `components/portal/`.
 */
export function RoleModalExtensionsHost({
  crmUnlockPrompt = null,
  onCancelCrmUnlock,
  onConfirmCrmUnlock,
  extLinkModalTarget = null,
  clientId = "",
  clientName = "",
  currencySymbol = "£",
  isSysAdmin = false,
  onCloseExtLinkModal,
  onSavedExtLink,
  formulaOverridePrompt = null,
  formulaOverrideSaving = false,
  subModalZIndex = 10050,
  onCancelFormulaOverride,
  onConfirmFormulaOverride,
}) {
  const resolvedSubModalZIndex = Math.max(10050, Number(subModalZIndex) || 10050);
  return (
    <>
      <CrmOverrideUnlockModal
        isOpen={Boolean(crmUnlockPrompt)}
        crmDisplayName={crmUnlockPrompt?.crmDisplayName || "CRM"}
        jobLabel={crmUnlockPrompt?.jobLabel || ""}
        isConfirmed={Boolean(crmUnlockPrompt?.isConfirmed)}
        zIndex={resolvedSubModalZIndex}
        onCancel={onCancelCrmUnlock}
        onConfirm={onConfirmCrmUnlock}
      />

      {extLinkModalTarget && clientId && (
        <ExternalSheetLinkModal
          isOpen={Boolean(extLinkModalTarget)}
          onClose={onCloseExtLinkModal}
          clientId={clientId}
          clientName={clientName}
          jobUuid={extLinkModalTarget.jobUuid || null}
          retainerPeriodId={extLinkModalTarget.retainerPeriodId || null}
          periodYm={extLinkModalTarget.periodYm || ""}
          tabName={extLinkModalTarget.tabName || "Confirmed"}
          rowNum={extLinkModalTarget.rowNum}
          jobLabel={extLinkModalTarget.jobLabel || ""}
          fieldType={extLinkModalTarget.fieldType || "revenue"}
          currentLink={extLinkModalTarget.currentLink || null}
          currencySymbol={currencySymbol}
          isAdmin={Boolean(isSysAdmin)}
          zIndex={resolvedSubModalZIndex}
          onSaved={onSavedExtLink}
        />
      )}

      <FormulaOverrideConfirmModal
        isOpen={Boolean(formulaOverridePrompt)}
        conflicts={formulaOverridePrompt?.conflicts || []}
        message={formulaOverridePrompt?.message || ""}
        isAdmin={Boolean(isSysAdmin)}
        saving={Boolean(formulaOverrideSaving)}
        zIndex={resolvedSubModalZIndex}
        onCancel={onCancelFormulaOverride}
        onConfirm={onConfirmFormulaOverride}
      />
    </>
  );
}
