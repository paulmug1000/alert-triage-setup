import React, { useState, useEffect, useMemo, useRef } from "react";
import { createPortal } from "react-dom";
import Spinner from "./Spinner";
import { useAuth } from "../hooks/useAuth";
import { sanitizeSpreadsheetTerms } from "../utils/helpers";
import { useMobileVisualViewport, scrollFieldIntoViewOnMobile, getSafeAreaOverlayPadding } from "../hooks/useMobileVisualViewport";
import { useModalEscape } from "../hooks/useModalEscape";
import {
  isContractorCategoryHeader,
  resolveContractorCategoryName,
} from "../utils/contractorCategoriesHelpers";

export default function ContractorCategoriesModal({
  isOpen = true,
  surface = "portal", // 'portal' | 'pma'
  clientId = null,
  clientName = "",
  fyStartYm = "",
  categories = [],
  contractors = [],
  isReadOnly = false,
  user: userProp = null,
  onClose,
  onChanged,
}) {
  const auth = /** @type {any} */ (useAuth?.() || {});
  const user = userProp || auth?.user || null;
  const isSysAdmin = Boolean(!user?.isReadOnly && (user?.isAdmin || user?.role === "Admin"));
  const effectiveReadOnly = Boolean(isReadOnly || user?.isReadOnly);

  const [newCategoryName, setNewCategoryName] = useState("");
  const [editingId, setEditingId] = useState(null);
  const [editingName, setEditingName] = useState("");
  const [deletingCategory, setDeletingCategory] = useState(null);
  const [reassignTarget, setReassignTarget] = useState("");
  const [busyKey, setBusyKey] = useState("");
  const [error, setError] = useState("");
  const mobileViewport = useMobileVisualViewport(Boolean(isOpen));
  const bodyRef = useRef(null);

  useEffect(() => {
    if (!isOpen) {
      setNewCategoryName("");
      setEditingId(null);
      setEditingName("");
      setDeletingCategory(null);
      setReassignTarget("");
      setBusyKey("");
      setError("");
    }
  }, [isOpen]);

  useModalEscape(Boolean(isOpen), () => onClose?.(), {
    isSaving: Boolean(busyKey),
    hasUnsavedChanges: () => {
      if (effectiveReadOnly) return false;
      if (newCategoryName.trim() !== "") return true;
      if (editingId) {
        const origName = categories.find((c) => c.id === editingId)?.name || "";
        if (editingName.trim() !== origName) return true;
      }
      return false;
    },
    onBeforeEscape: () => {
      if (deletingCategory) {
        setDeletingCategory(null);
        setReassignTarget("");
        return true;
      }
      return false;
    },
  });

  const memberCountByLower = useMemo(() => {
    const map = new Map();
    for (const c of contractors || []) {
      if (!c || isContractorCategoryHeader(c)) continue;
      if (!String(c.name || "").trim()) continue;
      const cat = resolveContractorCategoryName(c).toLowerCase();
      if (!cat) continue;
      map.set(cat, (map.get(cat) || 0) + 1);
    }
    return map;
  }, [contractors]);

  if (!isOpen) return null;

  const callCategoryApi = async (payload) => {
    if (surface === "portal") {
      const res = await fetch("/api/portal/contractor-categories", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          ...(clientId ? { clientId } : {}),
          clientName,
          ...payload,
        }),
      });
      const data = await res.json().catch(() => ({}));
      if (!res.ok || !data?.success) {
        throw new Error(data?.error || "Failed to update categories.");
      }
      return data;
    }

    const { action: subAction, ...rest } = payload;
    const res = await fetch("/api/triage", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        action: "manage_contractor_categories",
        subAction,
        ...(clientId ? { clientId } : {}),
        clientName,
        ...rest,
      }),
    });
    const data = await res.json().catch(() => ({}));
    if (!res.ok || !data?.success) {
      throw new Error(data?.error || "Failed to update categories.");
    }
    return data;
  };

  const formatErr = (err) => {
    const raw = err?.message || "Failed to update categories.";
    return isSysAdmin ? raw : sanitizeSpreadsheetTerms(raw);
  };

  const handleCreate = async (e) => {
    e?.preventDefault();
    if (effectiveReadOnly || busyKey) return;
    const clean = newCategoryName.trim();
    if (!clean) {
      setError("Please enter a category name.");
      return;
    }
    setBusyKey("create");
    setError("");
    try {
      const res = await callCategoryApi({
        action: "create",
        name: clean,
        ...(fyStartYm ? { fyStartYm } : {}),
      });
      setNewCategoryName("");
      await onChanged?.(res);
    } catch (err) {
      setError(formatErr(err));
    } finally {
      setBusyKey("");
    }
  };

  const handleSaveRename = async (cat) => {
    if (effectiveReadOnly || busyKey) return;
    const clean = editingName.trim();
    if (!clean) {
      setError("Please enter a category name.");
      return;
    }
    if (clean === cat.name) {
      setEditingId(null);
      setEditingName("");
      return;
    }
    setBusyKey(`rename:${cat.outgoingItemUuid}`);
    setError("");
    try {
      const res = await callCategoryApi({
        action: "rename",
        categoryUuid: cat.outgoingItemUuid,
        newName: clean,
      });
      setEditingId(null);
      setEditingName("");
      await onChanged?.(res);
    } catch (err) {
      setError(formatErr(err));
    } finally {
      setBusyKey("");
    }
  };

  const handleMove = async (idx, dir) => {
    if (effectiveReadOnly || busyKey) return;
    const targetIdx = idx + dir;
    if (targetIdx < 0 || targetIdx >= categories.length) return;
    const reordered = [...categories];
    const [moved] = reordered.splice(idx, 1);
    reordered.splice(targetIdx, 0, moved);
    const orderedUuids = reordered.map((c) => c.outgoingItemUuid).filter(Boolean);
    if (orderedUuids.length !== categories.length) {
      setError("Some categories cannot be reordered until data finishes refreshing.");
      return;
    }
    setBusyKey(`move:${moved.outgoingItemUuid}`);
    setError("");
    try {
      const res = await callCategoryApi({
        action: "reorder",
        orderedCategoryUuids: orderedUuids,
      });
      await onChanged?.(res);
    } catch (err) {
      setError(formatErr(err));
    } finally {
      setBusyKey("");
    }
  };

  const handleConfirmDelete = async (cat, overrideReassign = null) => {
    if (effectiveReadOnly || busyKey) return;
    setBusyKey(`delete:${cat.outgoingItemUuid}`);
    setError("");
    try {
      const res = await callCategoryApi({
        action: "delete",
        categoryUuid: cat.outgoingItemUuid,
        reassignToCategoryName: overrideReassign !== null ? overrideReassign : reassignTarget,
      });
      setDeletingCategory(null);
      setReassignTarget("");
      await onChanged?.(res);
    } catch (err) {
      setError(formatErr(err));
    } finally {
      setBusyKey("");
    }
  };

  const modalContent = (
    <div
      role="dialog"
      aria-modal="true"
      aria-label="Manage contractor categories"
      style={{
        position: "fixed",
        top: mobileViewport ? `${mobileViewport.offsetTop}px` : 0,
        left: 0,
        right: 0,
        bottom: mobileViewport ? "auto" : 0,
        height: mobileViewport ? `${mobileViewport.height}px` : undefined,
        zIndex: 2550,
        display: "flex",
        alignItems: mobileViewport ? "stretch" : "center",
        justifyContent: "center",
        padding: getSafeAreaOverlayPadding(mobileViewport, 8, 16),
        boxSizing: "border-box",
        overscrollBehavior: "contain",
        fontFamily: "var(--font-pulse-sans)",
      }}
    >
      <div
        aria-hidden="true"
        onClick={() => {
          if (!busyKey) onClose?.();
        }}
        style={{
          position: "absolute",
          inset: 0,
          backgroundColor: "rgba(15, 23, 42, 0.55)",
          backdropFilter: "blur(3px)",
          WebkitBackdropFilter: "blur(3px)",
          zIndex: 0,
        }}
      />
      <div
        style={{
          position: "relative",
          zIndex: 1,
          background: "#ffffff",
          borderRadius: "12px",
          width: mobileViewport ? "100%" : "min(94vw, 520px)",
          maxWidth: mobileViewport ? "100%" : "520px",
          maxHeight: mobileViewport ? "100%" : "min(88dvh, calc(100vh - 32px))",
          display: "flex",
          flexDirection: "column",
          boxShadow: "0 20px 50px rgba(0, 0, 0, 0.25)",
          border: "1px solid #e2e8f0",
          overflow: "hidden",
        }}
      >
        <div
          style={{
            display: "flex",
            justifyContent: "space-between",
            alignItems: "center",
            padding: mobileViewport ? "14px 16px" : "18px 22px",
            borderBottom: "1px solid #f1f5f9",
            background: "#f8fafc",
            flexShrink: 0,
          }}
        >
          <div>
            <h3 style={{ margin: 0, fontSize: "var(--pma-text-lg, 16px)", fontWeight: 700, color: "#0f172a" }}>
              Manage contractor categories
            </h3>
            <p style={{ margin: "2px 0 0", fontSize: "var(--pma-text-sm, 12px)", color: "#64748b" }}>
              Group contractors into sections with live subtotals.
            </p>
          </div>
          <button
            type="button"
            onClick={onClose}
            disabled={Boolean(busyKey)}
            aria-label="Close"
            style={{
              background: "none",
              border: "none",
              fontSize: "22px",
              color: "#94a3b8",
              cursor: busyKey ? "not-allowed" : "pointer",
              lineHeight: 1,
              padding: "4px",
            }}
          >
            ×
          </button>
        </div>

        <div
          ref={bodyRef}
          onFocusCapture={(e) => scrollFieldIntoViewOnMobile(e.target, bodyRef.current)}
          style={{
            flex: 1,
            minHeight: 0,
            overflowY: "auto",
            padding: mobileViewport ? "14px 16px" : "18px 22px",
            display: "flex",
            flexDirection: "column",
            gap: "16px",
            overscrollBehavior: "contain",
          }}
        >
          {error && (
            <div
              style={{
                background: "#fef2f2",
                border: "1px solid #fecaca",
                borderRadius: "6px",
                padding: "8px 12px",
                color: "#b91c1c",
                fontSize: "var(--pma-text-sm, 12.5px)",
              }}
            >
              {error}
            </div>
          )}

          {!effectiveReadOnly && (
            <form onSubmit={handleCreate} style={{ display: "flex", gap: "8px", alignItems: "center" }}>
              <input
                type="text"
                value={newCategoryName}
                onChange={(e) => setNewCategoryName(e.target.value)}
                placeholder="New category name (e.g. Developers)"
                disabled={Boolean(busyKey)}
                style={{
                  flex: 1,
                  minWidth: 0,
                  padding: "8px 11px",
                  border: "1px solid #cbd5e1",
                  borderRadius: "6px",
                  fontSize: "var(--pma-text-input, 13px)",
                  color: "#0f172a",
                  outline: "none",
                }}
              />
              <button
                type="submit"
                disabled={Boolean(busyKey) || !newCategoryName.trim()}
                style={{
                  padding: "8px 14px",
                  background: Boolean(busyKey) || !newCategoryName.trim() ? "#94a3b8" : "#0047AB",
                  color: "#ffffff",
                  border: "none",
                  borderRadius: "6px",
                  fontSize: "var(--pma-text-base, 13px)",
                  fontWeight: 600,
                  cursor: Boolean(busyKey) || !newCategoryName.trim() ? "not-allowed" : "pointer",
                  whiteSpace: "nowrap",
                  display: "inline-flex",
                  alignItems: "center",
                  gap: "6px",
                }}
              >
                {busyKey === "create" ? <Spinner size={13} color="#ffffff" /> : null}
                <span>Add category</span>
              </button>
            </form>
          )}

          <div style={{ display: "flex", flexDirection: "column", gap: "8px" }}>
            {categories.length === 0 ? (
              <div
                style={{
                  padding: "24px 16px",
                  textAlign: "center",
                  background: "#f8fafc",
                  border: "1px dashed #cbd5e1",
                  borderRadius: "8px",
                  color: "#64748b",
                  fontSize: "var(--pma-text-base, 13px)",
                }}
              >
                No contractor categories created yet.
              </div>
            ) : (
              categories.map((cat, idx) => {
                const count = memberCountByLower.get(String(cat.name || "").toLowerCase()) || 0;
                const isEditingThis = editingId === (cat.outgoingItemUuid || cat.name);
                const isDeletingThis = deletingCategory?.outgoingItemUuid === cat.outgoingItemUuid;
                const canMutateThis = Boolean(cat.outgoingItemUuid) && !effectiveReadOnly;

                return (
                  <div
                    key={cat.outgoingItemUuid || cat.name || idx}
                    style={{
                      border: "1px solid #e2e8f0",
                      borderRadius: "8px",
                      padding: "10px 12px",
                      background: "#ffffff",
                      display: "flex",
                      flexDirection: "column",
                      gap: "8px",
                    }}
                  >
                    <div style={{ display: "flex", alignItems: "center", justifyContent: "space-between", gap: "8px" }}>
                      {isEditingThis ? (
                        <div style={{ display: "flex", alignItems: "center", gap: "6px", flex: 1, minWidth: 0 }}>
                          <input
                            type="text"
                            value={editingName}
                            onChange={(e) => setEditingName(e.target.value)}
                            autoFocus
                            disabled={Boolean(busyKey)}
                            onKeyDown={(e) => {
                              if (e.key === "Enter") {
                                e.preventDefault();
                                handleSaveRename(cat);
                              } else if (e.key === "Escape") {
                                e.preventDefault();
                                e.stopPropagation();
                                setEditingId(null);
                                setEditingName("");
                              }
                            }}
                            style={{
                              flex: 1,
                              minWidth: 0,
                              padding: "5px 8px",
                              border: "1px solid #0047AB",
                              borderRadius: "5px",
                              fontSize: "var(--pma-text-input, 13px)",
                            }}
                          />
                          <button
                            type="button"
                            onClick={() => handleSaveRename(cat)}
                            disabled={Boolean(busyKey)}
                            style={{
                              padding: "5px 10px",
                              background: "#16a34a",
                              color: "#ffffff",
                              border: "none",
                              borderRadius: "5px",
                              fontSize: "var(--pma-text-sm, 12px)",
                              fontWeight: 600,
                              cursor: "pointer",
                            }}
                          >
                            Save
                          </button>
                          <button
                            type="button"
                            onClick={() => {
                              setEditingId(null);
                              setEditingName("");
                            }}
                            disabled={Boolean(busyKey)}
                            style={{
                              padding: "5px 9px",
                              background: "#f1f5f9",
                              color: "#475569",
                              border: "1px solid #cbd5e1",
                              borderRadius: "5px",
                              fontSize: "var(--pma-text-sm, 12px)",
                              fontWeight: 600,
                              cursor: "pointer",
                            }}
                          >
                            Cancel
                          </button>
                        </div>
                      ) : (
                        <>
                          <div style={{ display: "flex", alignItems: "center", gap: "8px", minWidth: 0, flex: 1 }}>
                            <span
                              style={{
                                fontWeight: 700,
                                fontSize: "var(--pma-text-base, 13.5px)",
                                color: "#0f172a",
                                overflow: "hidden",
                                textOverflow: "ellipsis",
                                whiteSpace: "nowrap",
                              }}
                            >
                              {cat.name}
                            </span>
                            <span
                              style={{
                                fontSize: "var(--pma-text-xs, 11px)",
                                fontWeight: 600,
                                color: "#475569",
                                background: "#f1f5f9",
                                padding: "1px 7px",
                                borderRadius: "999px",
                                flexShrink: 0,
                              }}
                            >
                              {count} {count === 1 ? "contractor" : "contractors"}
                            </span>
                          </div>

                          {canMutateThis && (
                            <div style={{ display: "flex", alignItems: "center", gap: "4px", flexShrink: 0 }}>
                              <button
                                type="button"
                                onClick={() => handleMove(idx, -1)}
                                disabled={idx === 0 || Boolean(busyKey)}
                                title="Move up"
                                aria-label={`Move ${cat.name} up`}
                                style={{
                                  padding: "4px 7px",
                                  background: "#f8fafc",
                                  border: "1px solid #e2e8f0",
                                  borderRadius: "5px",
                                  color: idx === 0 ? "#cbd5e1" : "#334155",
                                  cursor: idx === 0 || busyKey ? "not-allowed" : "pointer",
                                  display: "inline-flex",
                                  alignItems: "center",
                                }}
                              >
                                <svg width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.2" strokeLinecap="round" strokeLinejoin="round">
                                  <polyline points="18 15 12 9 6 15" />
                                </svg>
                              </button>
                              <button
                                type="button"
                                onClick={() => handleMove(idx, 1)}
                                disabled={idx === categories.length - 1 || Boolean(busyKey)}
                                title="Move down"
                                aria-label={`Move ${cat.name} down`}
                                style={{
                                  padding: "4px 7px",
                                  background: "#f8fafc",
                                  border: "1px solid #e2e8f0",
                                  borderRadius: "5px",
                                  color: idx === categories.length - 1 ? "#cbd5e1" : "#334155",
                                  cursor: idx === categories.length - 1 || busyKey ? "not-allowed" : "pointer",
                                  display: "inline-flex",
                                  alignItems: "center",
                                }}
                              >
                                <svg width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.2" strokeLinecap="round" strokeLinejoin="round">
                                  <polyline points="6 9 12 15 18 9" />
                                </svg>
                              </button>
                              <button
                                type="button"
                                onClick={() => {
                                  setEditingId(cat.outgoingItemUuid || cat.name);
                                  setEditingName(cat.name);
                                  setDeletingCategory(null);
                                }}
                                disabled={Boolean(busyKey)}
                                style={{
                                  padding: "4px 9px",
                                  background: "#ffffff",
                                  border: "1px solid #cbd5e1",
                                  borderRadius: "5px",
                                  fontSize: "var(--pma-text-sm, 12px)",
                                  fontWeight: 600,
                                  color: "#334155",
                                  cursor: busyKey ? "not-allowed" : "pointer",
                                }}
                              >
                                Rename
                              </button>
                              <button
                                type="button"
                                onClick={() => {
                                  if (count === 0) {
                                    handleConfirmDelete(cat, "");
                                  } else {
                                    setDeletingCategory(cat);
                                    setReassignTarget("");
                                    setEditingId(null);
                                  }
                                }}
                                disabled={Boolean(busyKey)}
                                style={{
                                  padding: "4px 9px",
                                  background: "#fef2f2",
                                  border: "1px solid #fecaca",
                                  borderRadius: "5px",
                                  fontSize: "var(--pma-text-sm, 12px)",
                                  fontWeight: 600,
                                  color: "#b91c1c",
                                  cursor: busyKey ? "not-allowed" : "pointer",
                                }}
                              >
                                Delete
                              </button>
                            </div>
                          )}
                        </>
                      )}
                    </div>

                    {isDeletingThis && (
                      <div
                        style={{
                          background: "#fff7ed",
                          border: "1px solid #fed7aa",
                          borderRadius: "6px",
                          padding: "10px",
                          display: "flex",
                          flexDirection: "column",
                          gap: "8px",
                          fontSize: "var(--pma-text-sm, 12px)",
                        }}
                      >
                        <div style={{ color: "#9a3412", fontWeight: 600 }}>
                          Move {count} {count === 1 ? "contractor" : "contractors"} from {cat.name} to:
                        </div>
                        <select
                          value={reassignTarget}
                          onChange={(e) => setReassignTarget(e.target.value)}
                          disabled={Boolean(busyKey)}
                          style={{
                            width: "100%",
                            padding: "6px 8px",
                            borderRadius: "5px",
                            border: "1px solid #cbd5e1",
                            background: "#ffffff",
                            fontSize: "var(--pma-text-sm, 12.5px)",
                          }}
                        >
                          <option value="">Uncategorised</option>
                          {categories
                            .filter((other) => other.outgoingItemUuid !== cat.outgoingItemUuid)
                            .map((other) => (
                              <option key={other.outgoingItemUuid || other.name} value={other.name}>
                                {other.name}
                              </option>
                            ))}
                        </select>
                        <div style={{ display: "flex", justifyContent: "flex-end", gap: "6px" }}>
                          <button
                            type="button"
                            onClick={() => {
                              setDeletingCategory(null);
                              setReassignTarget("");
                            }}
                            disabled={Boolean(busyKey)}
                            style={{
                              padding: "5px 10px",
                              background: "#ffffff",
                              border: "1px solid #cbd5e1",
                              borderRadius: "5px",
                              fontSize: "var(--pma-text-sm, 12px)",
                              fontWeight: 600,
                              color: "#475569",
                              cursor: "pointer",
                            }}
                          >
                            Cancel
                          </button>
                          <button
                            type="button"
                            onClick={() => handleConfirmDelete(cat)}
                            disabled={Boolean(busyKey)}
                            style={{
                              padding: "5px 12px",
                              background: "#dc2626",
                              border: "none",
                              borderRadius: "5px",
                              fontSize: "var(--pma-text-sm, 12px)",
                              fontWeight: 600,
                              color: "#ffffff",
                              cursor: "pointer",
                            }}
                          >
                            Confirm delete
                          </button>
                        </div>
                      </div>
                    )}
                  </div>
                );
              })
            )}
          </div>
        </div>

        <div
          style={{
            display: "flex",
            justifyContent: "flex-end",
            padding: mobileViewport ? "12px 16px" : "14px 22px",
            borderTop: "1px solid #f1f5f9",
            background: "#ffffff",
            flexShrink: 0,
          }}
        >
          <button
            type="button"
            onClick={onClose}
            disabled={Boolean(busyKey)}
            style={{
              padding: "7px 18px",
              background: "#f1f5f9",
              border: "1px solid #cbd5e1",
              borderRadius: "6px",
              fontSize: "var(--pma-text-base, 13px)",
              fontWeight: 600,
              color: "#334155",
              cursor: busyKey ? "not-allowed" : "pointer",
            }}
          >
            Done
          </button>
        </div>
      </div>
    </div>
  );

  if (typeof document !== "undefined") {
    return createPortal(modalContent, document.body);
  }
  return modalContent;
}
