import React, { useState, useEffect, useCallback, useMemo, useRef } from "react";
import { compileSearchQuery, matchesCompiledSearchQuery } from "../../utils/searchHelpers";
import {
  useMobileVisualViewport,
  scrollFieldIntoViewOnMobile,
  getSafeAreaOverlayPadding,
} from "../../hooks/useMobileVisualViewport";
import { useModalEscape } from "../../hooks/useModalEscape";
import { navigateToIntegrationConnect } from "../../utils/capacitorBridge";

const TOOL_META = {
  monday: {
    name: "Monday.com",
    color: "#ff3d57",
    intro: "Choose the board that holds your sales pipeline or client jobs.",
  },
  clickup: {
    name: "ClickUp",
    color: "#7b68ee",
    intro: "Choose the list containing your pipeline tasks, and optionally narrow it to a specific view.",
  },
  asana: {
    name: "Asana",
    color: "#f06a6a",
    intro: "Choose the project containing your pipeline tasks and stages.",
  },
  airtable: {
    name: "Airtable",
    color: "#0ea5e9",
    intro: "Choose the base and data collection containing your pipeline records.",
  },
  notion: {
    name: "Notion",
    color: "#1f2937",
    intro: "Choose the shared database containing your pipeline deals.",
  },
  attio: {
    name: "Attio",
    color: "#111827",
    intro: "Keep the standard deals object or choose a custom list to sync into Pulse.",
  },
  hubspot: {
    name: "HubSpot",
    color: "#ff7a59",
    intro: "Sync all deal pipelines or limit Pulse to a single sales pipeline.",
  },
  pipedrive: {
    name: "Pipedrive",
    color: "#26292c",
    intro: "Sync all pipelines or limit Pulse to a single sales pipeline.",
  },
  close: {
    name: "Close",
    color: "#1f3b58",
    intro: "Sync all opportunity pipelines or limit Pulse to a single pipeline.",
  },
  capsule: {
    name: "Capsule",
    color: "#1e3a8a",
    intro: "Sync all pipelines or limit Pulse to a single pipeline.",
  },
  zoho: {
    name: "Zoho CRM",
    color: "#e42527",
    intro: "Sync all deal pipelines or limit Pulse to a single pipeline or layout.",
  },
};

export default function CrmSourcePickerModal({
  isOpen,
  onClose,
  toolKey = "",
  clientName = "",
  clientId = "",
  connectedAccount = "",
  redirectBack = "",
  isClientView = false,
  onSuccess = null,
}) {
  const cleanTool = String(toolKey || "").trim().toLowerCase();
  const meta = TOOL_META[cleanTool] || {
    name: cleanTool ? cleanTool.charAt(0).toUpperCase() + cleanTool.slice(1) : "CRM",
    color: "#0047AB",
    intro: "Choose the pipeline source to sync into Pulse.",
  };

  const mobileViewport = useMobileVisualViewport(Boolean(isOpen));
  const scrollBodyRef = useRef(null);
  const [loading, setLoading] = useState(false);
  const [secondaryLoading, setSecondaryLoading] = useState(false);
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState("");
  const [reconnectRequired, setReconnectRequired] = useState(false);

  const [required, setRequired] = useState(true);
  const [hasSecondary, setHasSecondary] = useState(false);
  const [secondaryRequired, setSecondaryRequired] = useState(false);
  const [primaryLabel, setPrimaryLabel] = useState("Pipeline source");
  const [secondaryLabel, setSecondaryLabel] = useState("");
  const [emptyHint, setEmptyHint] = useState("");

  const [items, setItems] = useState([]);
  const [secondaryItems, setSecondaryItems] = useState([]);
  const [primaryId, setPrimaryId] = useState("");
  const [secondaryId, setSecondaryId] = useState("");
  const [searchQuery, setSearchQuery] = useState("");

  const handleClose = useCallback(() => {
    if (saving) return;
    onClose?.();
  }, [saving, onClose]);

  useModalEscape(Boolean(isOpen), handleClose, { isSaving: saving });

  const listReqSeqRef = useRef(0);
  const secondaryReqSeqRef = useRef(0);

  const loadSources = useCallback(async () => {
    if (!isOpen || !cleanTool || (!clientName && !clientId)) return;
    const reqSeq = ++listReqSeqRef.current;
    setLoading(true);
    setError("");
    setReconnectRequired(false);
    try {
      const res = await fetch("/api/integrations/crm-sources", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          action: "list",
          clientId: clientId || "",
          clientKey: clientName || "",
          tool: cleanTool,
        }),
      });
      const data = await res.json();
      if (listReqSeqRef.current !== reqSeq) return;
      if (!res.ok || !data.success) {
        setReconnectRequired(Boolean(data.reconnectRequired));
        setError(data.error || `Could not load options from ${meta.name}.`);
        setItems([]);
        setSecondaryItems([]);
        return;
      }

      const nextItems = Array.isArray(data.items) ? data.items : [];
      const nextSecondary = Array.isArray(data.secondaryItems) ? data.secondaryItems : [];
      setRequired(Boolean(data.required));
      setHasSecondary(Boolean(data.hasSecondary));
      setSecondaryRequired(Boolean(data.secondaryRequired));
      setPrimaryLabel(data.primaryLabel || `${meta.name} source`);
      setSecondaryLabel(data.secondaryLabel || "");
      setEmptyHint(data.emptyHint || "");
      setItems(nextItems);
      setSecondaryItems(nextSecondary);

      const savedPrimary = String(data.currentSelection?.primaryId || "");
      const savedSecondary = String(data.currentSelection?.secondaryId || "");

      let chosenPrimary = "";
      if (savedPrimary && nextItems.some((item) => String(item.id) === savedPrimary)) {
        chosenPrimary = savedPrimary;
      } else if (!data.required && nextItems.some((item) => String(item.id) === "")) {
        chosenPrimary = "";
      } else if (data.required && nextItems.length === 1) {
        chosenPrimary = String(nextItems[0].id);
      }
      setPrimaryId(chosenPrimary);

      if (data.hasSecondary) {
        if (savedSecondary && nextSecondary.some((item) => String(item.id) === savedSecondary)) {
          setSecondaryId(savedSecondary);
        } else if (!data.secondaryRequired && nextSecondary.some((item) => String(item.id) === "")) {
          setSecondaryId("");
        } else if (data.secondaryRequired && nextSecondary.length === 1) {
          setSecondaryId(String(nextSecondary[0].id));
        } else {
          setSecondaryId("");
        }
      } else {
        setSecondaryId("");
      }
    } catch (err) {
      if (listReqSeqRef.current !== reqSeq) return;
      setError(err?.message || `Could not load options from ${meta.name}.`);
    } finally {
      if (listReqSeqRef.current === reqSeq) setLoading(false);
    }
  }, [isOpen, cleanTool, clientId, clientName, meta.name]);

  useEffect(() => {
    if (isOpen) {
      setSearchQuery("");
      loadSources();
    }
  }, [isOpen, loadSources]);

  const handlePrimaryChange = async (nextId) => {
    setPrimaryId(nextId);
    setError("");
    if (!hasSecondary) return;
    setSecondaryId("");
    if (!nextId) {
      setSecondaryItems([]);
      return;
    }

    const reqSeq = ++secondaryReqSeqRef.current;
    setSecondaryLoading(true);
    try {
      const res = await fetch("/api/integrations/crm-sources", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          action: "list",
          clientId: clientId || "",
          clientKey: clientName || "",
          tool: cleanTool,
          parentId: nextId,
        }),
      });
      const data = await res.json();
      if (secondaryReqSeqRef.current !== reqSeq) return;
      if (!res.ok || !data.success) {
        setError(data.error || `Could not load ${secondaryLabel || "secondary options"}.`);
        setSecondaryItems([]);
        return;
      }
      const nextSec = Array.isArray(data.secondaryItems) ? data.secondaryItems : [];
      setSecondaryItems(nextSec);
      if (!secondaryRequired && nextSec.some((item) => String(item.id) === "")) {
        setSecondaryId("");
      } else if (secondaryRequired && nextSec.length === 1) {
        setSecondaryId(String(nextSec[0].id));
      }
    } catch (err) {
      if (secondaryReqSeqRef.current !== reqSeq) return;
      setError(err?.message || `Could not load ${secondaryLabel || "secondary options"}.`);
    } finally {
      if (secondaryReqSeqRef.current === reqSeq) setSecondaryLoading(false);
    }
  };

  const filteredItems = useMemo(() => {
    const parsedSearch = compileSearchQuery(searchQuery);
    if (parsedSearch.isEmpty) return items;
    return items.filter((item) =>
      matchesCompiledSearchQuery([item.name, item.group, item.subtitle], parsedSearch)
    );
  }, [items, searchQuery]);

  const handleReconnect = () => {
    const q = new URLSearchParams({
      clientName: clientName || "",
      clientKey: clientName || "",
      redirectBack: redirectBack || (typeof window !== "undefined" ? window.location.pathname + window.location.search : "/pulse"),
    });
    if (clientId) q.set("clientId", clientId);
    if (isClientView) q.set("mode", "dedicated");
    navigateToIntegrationConnect(`/api/integrations/${encodeURIComponent(cleanTool)}/connect?${q.toString()}`);
  };

  const canSubmit = useMemo(() => {
    if (loading || saving || secondaryLoading) return false;
    if (required && !primaryId) return false;
    if (hasSecondary && secondaryRequired && !secondaryId) return false;
    return true;
  }, [loading, saving, secondaryLoading, required, primaryId, hasSecondary, secondaryRequired, secondaryId]);

  const handleSave = async (e) => {
    e?.preventDefault?.();
    if (!canSubmit) return;
    setSaving(true);
    setError("");
    try {
      const selectedPrimary = items.find((i) => String(i.id) === String(primaryId));
      const selectedSecondary = secondaryItems.find((i) => String(i.id) === String(secondaryId));

      const res = await fetch("/api/integrations/crm-sources", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          action: "link",
          clientId: clientId || "",
          clientKey: clientName || "",
          tool: cleanTool,
          primaryId: String(primaryId || ""),
          primaryName: selectedPrimary ? String(selectedPrimary.name || "") : "",
          secondaryId: String(secondaryId || ""),
          secondaryName: selectedSecondary ? String(selectedSecondary.name || "") : "",
        }),
      });
      const data = await res.json();
      if (!res.ok || !data.success) {
        setError(data.error || "Could not save selection. Please try again.");
        return;
      }
      if (typeof onSuccess === "function") {
        await onSuccess(data);
      }
      onClose?.();
    } catch (err) {
      setError(err?.message || "Could not save selection. Please try again.");
    } finally {
      setSaving(false);
    }
  };

  if (!isOpen) return null;

  return (
    <div
      style={{
        position: "fixed",
        inset: 0,
        ...(mobileViewport
          ? {
              top: `${mobileViewport.offsetTop}px`,
              height: `${mobileViewport.height}px`,
              bottom: "auto",
            }
          : {}),
        backgroundColor: "rgba(15, 23, 42, 0.62)",
        backdropFilter: "blur(4px)",
        display: "flex",
        alignItems: mobileViewport ? "stretch" : "center",
        justifyContent: "center",
        zIndex: 10000,
        padding: getSafeAreaOverlayPadding(mobileViewport, 8, 16),
        boxSizing: "border-box",
      }}
      onClick={handleClose}
    >
      <div
        role="dialog"
        aria-modal="true"
        aria-labelledby="crm-source-picker-title"
        style={{
          background: "#ffffff",
          borderRadius: "14px",
          width: "100%",
          maxWidth: mobileViewport ? "100%" : "540px",
          height: mobileViewport ? "100%" : undefined,
          maxHeight: mobileViewport ? "100%" : "min(90dvh, 100%)",
          display: "flex",
          flexDirection: "column",
          boxShadow: "0 20px 25px -5px rgba(0, 0, 0, 0.18), 0 10px 10px -5px rgba(0, 0, 0, 0.05)",
          border: "1px solid #e2e8f0",
          overflow: "hidden",
        }}
        onClick={(e) => e.stopPropagation()}
      >
        {/* Header */}
        <div
          style={{
            padding: "16px 20px",
            borderBottom: "1px solid #e2e8f0",
            background: "#f8fafc",
            display: "flex",
            alignItems: "flex-start",
            justifyContent: "space-between",
            gap: "12px",
            flexShrink: 0,
          }}
        >
          <div>
            <h2
              id="crm-source-picker-title"
              style={{
                margin: 0,
                fontSize: "16px",
                fontWeight: 700,
                color: "#0f172a",
              }}
            >
              Select {meta.name} pipeline source
            </h2>
            <p
              style={{
                margin: "4px 0 0",
                fontSize: "12.5px",
                color: "#475569",
                lineHeight: 1.45,
              }}
            >
              {meta.intro}
            </p>
            {connectedAccount && (
              <div style={{ marginTop: "6px", fontSize: "11.5px", color: "#0f766e", fontWeight: 600 }}>
                Authorised account: {connectedAccount}
              </div>
            )}
          </div>
          <button
            type="button"
            onClick={handleClose}
            disabled={saving}
            aria-label="Close modal"
            style={{
              background: "none",
              border: "none",
              color: "#64748b",
              fontSize: "18px",
              cursor: saving ? "not-allowed" : "pointer",
              padding: "2px 6px",
              lineHeight: 1,
            }}
          >
            ×
          </button>
        </div>

        {/* Body */}
        <form
          onSubmit={handleSave}
          style={{
            display: "flex",
            flexDirection: "column",
            flex: 1,
            minHeight: 0,
            overflow: "hidden",
          }}
        >
          <div
            ref={scrollBodyRef}
            style={{
              padding: "16px 20px",
              overflowY: "auto",
              overflowX: "hidden",
              minHeight: 0,
              flex: 1,
              WebkitOverflowScrolling: "touch",
              overscrollBehavior: "contain",
            }}
          >
            {error && (
              <div
                style={{
                  marginBottom: "14px",
                  padding: "10px 12px",
                  borderRadius: "8px",
                  background: "#fef2f2",
                  border: "1px solid #fecaca",
                  color: "#991b1b",
                  fontSize: "12.5px",
                  lineHeight: 1.45,
                }}
              >
                <div>{error}</div>
                {reconnectRequired && (
                  <button
                    type="button"
                    onClick={handleReconnect}
                    style={{
                      marginTop: "8px",
                      padding: "6px 12px",
                      borderRadius: "6px",
                      border: "none",
                      background: "#dc2626",
                      color: "#ffffff",
                      fontSize: "12px",
                      fontWeight: 600,
                      cursor: "pointer",
                    }}
                  >
                    Re-authorise {meta.name}
                  </button>
                )}
              </div>
            )}

            {loading ? (
              <div
                style={{
                  padding: "28px 12px",
                  textAlign: "center",
                  color: "#64748b",
                  fontSize: "13px",
                }}
              >
                Loading available options from {meta.name}...
              </div>
            ) : (
              <>
                <div
                  style={{
                    display: "flex",
                    alignItems: "center",
                    justifyContent: "space-between",
                    gap: "8px",
                    marginBottom: "8px",
                  }}
                >
                  <label
                    style={{
                      fontSize: "12.5px",
                      fontWeight: 600,
                      color: "#1e293b",
                    }}
                  >
                    {primaryLabel}
                    {required ? " *" : ""}
                  </label>
                  <button
                    type="button"
                    onClick={loadSources}
                    disabled={loading || saving}
                    style={{
                      background: "#ffffff",
                      border: "1px solid #cbd5e1",
                      borderRadius: "6px",
                      padding: "4px 9px",
                      fontSize: "11.5px",
                      fontWeight: 600,
                      color: "#334155",
                      cursor: "pointer",
                    }}
                  >
                    Refresh list
                  </button>
                </div>

                {items.length > 6 && (
                  <input
                    type="text"
                    value={searchQuery}
                    onChange={(e) => setSearchQuery(e.target.value)}
                    onFocus={(e) => scrollFieldIntoViewOnMobile(e.currentTarget, scrollBodyRef.current)}
                    placeholder="Filter options..."
                    style={{
                      width: "100%",
                      padding: "7px 10px",
                      borderRadius: "7px",
                      border: "1px solid #cbd5e1",
                      fontSize: "12.5px",
                      marginBottom: "10px",
                      boxSizing: "border-box",
                      color: "#0f172a",
                    }}
                  />
                )}

                {items.length === 0 ? (
                  <div
                    style={{
                      padding: "14px",
                      borderRadius: "8px",
                      background: "#fffbeb",
                      border: "1px solid #fde68a",
                      color: "#92400e",
                      fontSize: "12.5px",
                      lineHeight: 1.5,
                    }}
                  >
                    {emptyHint || `No available options were found in ${meta.name}.`}
                  </div>
                ) : filteredItems.length === 0 ? (
                  <div
                    style={{
                      padding: "14px",
                      borderRadius: "8px",
                      background: "#f8fafc",
                      border: "1px solid #e2e8f0",
                      color: "#64748b",
                      fontSize: "12.5px",
                    }}
                  >
                    No options match &ldquo;{searchQuery}&rdquo;.
                  </div>
                ) : (
                  <div
                    style={{
                      display: "flex",
                      flexDirection: "column",
                      gap: "6px",
                      maxHeight: hasSecondary ? "210px" : "290px",
                      overflowY: "auto",
                      paddingRight: "2px",
                    }}
                  >
                    {filteredItems.map((item) => {
                      const val = String(item.id);
                      const isSelected = String(primaryId) === val;
                      return (
                        <label
                          key={val || "__default__"}
                          style={{
                            display: "flex",
                            alignItems: "flex-start",
                            gap: "10px",
                            padding: "9px 12px",
                            borderRadius: "8px",
                            border: isSelected ? `1.5px solid ${meta.color}` : "1px solid #e2e8f0",
                            background: isSelected ? "#f0f9ff" : "#ffffff",
                            cursor: "pointer",
                            transition: "border-color 0.12s ease, background 0.12s ease",
                          }}
                        >
                          <input
                            type="radio"
                            name="crm-primary-source"
                            value={val}
                            checked={isSelected}
                            onChange={() => handlePrimaryChange(val)}
                            style={{ marginTop: "2px", accentColor: meta.color }}
                          />
                          <div style={{ minWidth: 0, flex: 1 }}>
                            <div
                              style={{
                                display: "flex",
                                alignItems: "center",
                                gap: "6px",
                                flexWrap: "wrap",
                              }}
                            >
                              <span
                                style={{
                                  fontSize: "13px",
                                  fontWeight: isSelected ? 700 : 600,
                                  color: "#0f172a",
                                  wordBreak: "break-word",
                                }}
                              >
                                {item.name}
                              </span>
                              {item.group && (
                                <span
                                  style={{
                                    fontSize: "10.5px",
                                    fontWeight: 600,
                                    color: "#475569",
                                    background: "#f1f5f9",
                                    border: "1px solid #e2e8f0",
                                    borderRadius: "999px",
                                    padding: "1px 7px",
                                  }}
                                >
                                  {item.group}
                                </span>
                              )}
                            </div>
                            {item.subtitle && (
                              <div style={{ fontSize: "11.5px", color: "#64748b", marginTop: "2px" }}>
                                {item.subtitle}
                              </div>
                            )}
                          </div>
                        </label>
                      );
                    })}
                  </div>
                )}

                {hasSecondary && primaryId && (
                  <div style={{ marginTop: "16px" }}>
                    <label
                      style={{
                        display: "block",
                        fontSize: "12.5px",
                        fontWeight: 600,
                        color: "#1e293b",
                        marginBottom: "6px",
                      }}
                    >
                      {secondaryLabel || "Additional filter"}
                      {secondaryRequired ? " *" : ""}
                    </label>
                    {secondaryLoading ? (
                      <div style={{ fontSize: "12.5px", color: "#64748b", padding: "6px 0" }}>
                        Loading options...
                      </div>
                    ) : (
                      <select
                        value={secondaryId}
                        onChange={(e) => setSecondaryId(e.target.value)}
                        onFocus={(e) => scrollFieldIntoViewOnMobile(e.currentTarget, scrollBodyRef.current)}
                        style={{
                          width: "100%",
                          padding: "8px 10px",
                          borderRadius: "7px",
                          border: "1px solid #cbd5e1",
                          background: "#ffffff",
                          color: "#0f172a",
                          fontSize: "13px",
                          boxSizing: "border-box",
                        }}
                      >
                        {secondaryRequired && (
                          <option value="">Select an option...</option>
                        )}
                        {secondaryItems.map((sec) => (
                          <option key={String(sec.id) || "__all__"} value={String(sec.id)}>
                            {sec.name}
                            {sec.subtitle ? ` (${sec.subtitle})` : ""}
                          </option>
                        ))}
                      </select>
                    )}
                  </div>
                )}
              </>
            )}
          </div>

          {/* Footer */}
          <div
            style={{
              padding: "12px 20px",
              borderTop: "1px solid #e2e8f0",
              background: "#f8fafc",
              display: "flex",
              alignItems: "center",
              justifyContent: "space-between",
              gap: "10px",
              flexWrap: "wrap",
              flexShrink: 0,
            }}
          >
            <button
              type="button"
              onClick={handleReconnect}
              disabled={saving}
              style={{
                background: "none",
                border: "none",
                padding: "4px 2px",
                fontSize: "12px",
                fontWeight: 600,
                color: "#475569",
                cursor: "pointer",
                textDecoration: "underline",
              }}
            >
              Re-authorise account
            </button>

            <div style={{ display: "flex", alignItems: "center", gap: "8px" }}>
              <button
                type="button"
                onClick={handleClose}
                disabled={saving}
                style={{
                  padding: "8px 14px",
                  borderRadius: "7px",
                  border: "1px solid #cbd5e1",
                  background: "#ffffff",
                  color: "#334155",
                  fontSize: "12.5px",
                  fontWeight: 600,
                  cursor: saving ? "not-allowed" : "pointer",
                }}
              >
                Cancel
              </button>
              <button
                type="submit"
                disabled={!canSubmit}
                style={{
                  padding: "8px 16px",
                  borderRadius: "7px",
                  border: "none",
                  background: !canSubmit ? "#94a3b8" : meta.color,
                  color: "#ffffff",
                  fontSize: "12.5px",
                  fontWeight: 600,
                  cursor: !canSubmit ? "not-allowed" : "pointer",
                }}
              >
                {saving ? "Saving..." : "Save selection"}
              </button>
            </div>
          </div>
        </form>
      </div>
    </div>
  );
}
