import React, { useEffect, useState } from "react";
import { cleanUserFacingText, sanitizeSpreadsheetTerms } from "../../utils/helpers";

function buildInitialEntry_(item) {
  const existing = Array.isArray(item?.existingOptions) ? item.existingOptions : [];
  const curLower = String(item?.currentPulseValue || "").trim().toLowerCase();
  const curMatch = curLower
    ? existing.find(
        (opt) =>
          String(opt?.value || "").trim().toLowerCase() === curLower ||
          String(opt?.name || "").trim().toLowerCase() === curLower
      )
    : null;
  const defaultMode = existing.length > 0 ? "existing" : item?.canCreateNew ? "create" : "existing";
  const defaultMappedTo = curMatch?.value || existing[0]?.value || "";
  return {
    mode: defaultMode,
    mappedTo: defaultMappedTo,
    newName: String(item?.rawCrmValue || "").trim(),
    updateJob: true,
  };
}

function buildInitialEntries_(items) {
  const map = {};
  for (const item of items || []) {
    if (!item?.fieldType) continue;
    map[item.fieldType] = buildInitialEntry_(item);
  }
  return map;
}

function resolvePreviewTarget_(item, entry) {
  if (!item || !entry) return "";
  if (entry.mode === "existing") {
    return String(entry.mappedTo || "").trim();
  }
  const stripped = String(entry.newName || "").trim().replace(/^PL\d+\s*[-–—]\s*/i, "").trim();
  if (!stripped) return "";
  if (item.fieldType === "productLine") {
    const existingHit = (item.existingOptions || []).find(
      (opt) => String(opt?.name || "").trim().toLowerCase() === stripped.toLowerCase()
    );
    if (existingHit) return existingHit.value;
    return `PL${item.nextPlIndex || (item.existingOptions?.length || 0) + 1} - ${stripped}`;
  }
  const leadHit = (item.existingOptions || []).find(
    (opt) => String(opt?.value || "").trim().toLowerCase() === stripped.toLowerCase()
  );
  return leadHit ? leadHit.value : stripped;
}

export default function UnmappedCrmValueMappingCard({
  alert,
  option,
  optionIdx = 0,
  targetClientId = "",
  targetClientName = "",
  sessionId = "",
  disabled = false,
  onSuccess,
}) {
  const config = option?.unmappedMappingConfig || {};
  const items = Array.isArray(config.items) ? config.items : [];
  const canUpdateJob = Boolean(config.canUpdateJob);

  const [entriesByField, setEntriesByField] = useState(() => buildInitialEntries_(items));
  const [isSaving, setIsSaving] = useState(false);
  const [errorMsg, setErrorMsg] = useState("");

  const alertResetKey = `${alert?.fingerprintHash || ""}:${alert?.rowNumber || ""}:${items
    .map((i) => `${i.fieldType}=${i.rawCrmValue}`)
    .join("|")}`;

  useEffect(() => {
    setEntriesByField(buildInitialEntries_(items));
    setErrorMsg("");
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [alertResetKey]);

  const updateEntry = (fieldType, patch) => {
    setErrorMsg("");
    setEntriesByField((prev) => ({
      ...prev,
      [fieldType]: {
        ...(prev[fieldType] || {}),
        ...patch,
      },
    }));
  };

  const handleSubmit = async () => {
    if (isSaving || disabled) return;
    setErrorMsg("");

    const payloadMappings = [];
    for (const item of items) {
      const entry = entriesByField[item.fieldType] || buildInitialEntry_(item);
      if (entry.mode === "existing") {
        if (!String(entry.mappedTo || "").trim()) {
          setErrorMsg(`Please select an existing ${item.fieldLabel.toLowerCase()} for "${item.rawCrmValue}".`);
          return;
        }
        payloadMappings.push({
          fieldType: item.fieldType,
          mode: "existing",
          rawCrmValue: item.rawCrmValue,
          mappedTo: entry.mappedTo,
          updateJob: canUpdateJob ? entry.updateJob !== false : false,
        });
      } else {
        const cleanNew =
          item.fieldType === "productLine"
            ? String(entry.newName || "").trim().replace(/^PL\d+\s*[-–—]\s*/i, "").trim()
            : String(entry.newName || "").trim();
        if (!cleanNew) {
          setErrorMsg(`Please enter a name for the new ${item.fieldLabel.toLowerCase()}.`);
          return;
        }
        payloadMappings.push({
          fieldType: item.fieldType,
          mode: "create",
          rawCrmValue: item.rawCrmValue,
          newName: cleanNew,
          updateJob: canUpdateJob ? entry.updateJob !== false : false,
        });
      }
    }

    setIsSaving(true);
    try {
      const res = await fetch("/api/triage", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          action: "map_unmapped_crm_value",
          alert,
          option,
          mappings: payloadMappings,
          ...(sessionId ? { sessionId } : {}),
          ...(targetClientId || alert?.clientId ? { clientId: targetClientId || alert?.clientId } : {}),
          ...(targetClientName || alert?.clientName ? { clientName: targetClientName || alert?.clientName } : {}),
        }),
      });
      const data = await res.json().catch(() => null);
      if (!res.ok || !data?.success) {
        setErrorMsg(sanitizeSpreadsheetTerms(data?.error || "Could not save mapping. Please try again."));
        return;
      }
      if (typeof onSuccess === "function") {
        onSuccess(data);
      }
    } catch (err) {
      setErrorMsg(sanitizeSpreadsheetTerms(err?.message || "Network error while saving mapping."));
    } finally {
      setIsSaving(false);
    }
  };

  if (items.length === 0) return null;

  const anyCreate = items.some((it) => (entriesByField[it.fieldType]?.mode || "existing") === "create");
  const anyJobUpdate =
    canUpdateJob &&
    items.some((it) => {
      const entry = entriesByField[it.fieldType];
      if (!entry || entry.updateJob === false) return false;
      const resolved = resolvePreviewTarget_(it, entry);
      return resolved && resolved.toLowerCase() !== String(it.currentPulseValue || "").trim().toLowerCase();
    });

  const submitLabel = isSaving
    ? "Saving mapping..."
    : anyCreate
      ? anyJobUpdate
        ? `Create ${items.length === 1 ? items[0].fieldLabel.toLowerCase() : "values"}, save mapping, and update job`
        : `Create ${items.length === 1 ? items[0].fieldLabel.toLowerCase() : "values"} and save mapping`
      : anyJobUpdate
        ? "Save mapping and update job"
        : "Save mapping";

  return (
    <div
      style={{
        background: "#ffffff",
        border: "1.5px solid #cbd5e1",
        borderLeft: "4px solid #7c3aed",
        borderRadius: "10px",
        padding: "16px",
        marginBottom: "16px",
        boxShadow: "0 1px 3px rgba(0,0,0,0.03)",
      }}
    >
      <div
        style={{
          fontSize: "var(--pma-text-lg, 15px)",
          fontWeight: "700",
          color: "#0f172a",
          lineHeight: "1.4",
          marginBottom: "6px",
        }}
      >
        <span style={{ color: "#475569", fontWeight: "600", marginRight: "4px" }}>
          Action {optionIdx + 1}:
        </span>
        {cleanUserFacingText(option?.title || "Map unmapped CRM value")}
      </div>

      {option?.explanation && (
        <div
          style={{
            marginBottom: "12px",
            padding: "10px 14px",
            backgroundColor: "#f5f3ff",
            border: "1px solid #ddd6fe",
            borderLeft: "3px solid #7c3aed",
            borderRadius: "6px",
            fontSize: "var(--pma-text-base, 13px)",
            lineHeight: "1.5",
            color: "#4c1d95",
          }}
        >
          {cleanUserFacingText(option.explanation)}
        </div>
      )}

      <div style={{ display: "flex", flexDirection: "column", gap: "12px" }}>
        {items.map((item) => {
          const entry = entriesByField[item.fieldType] || buildInitialEntry_(item);
          const resolvedPreview = resolvePreviewTarget_(item, entry);
          const matchesPulse = Boolean(
            resolvedPreview &&
              item.currentPulseValue &&
              resolvedPreview.toLowerCase() === String(item.currentPulseValue).trim().toLowerCase()
          );
          const existingList = Array.isArray(item.existingOptions) ? item.existingOptions : [];
          const strippedNew =
            item.fieldType === "productLine"
              ? String(entry.newName || "").trim().replace(/^PL\d+\s*[-–—]\s*/i, "").trim()
              : String(entry.newName || "").trim();
          const duplicateHit =
            entry.mode === "create" && strippedNew
              ? existingList.find((o) => {
                  const cmp = item.fieldType === "productLine" ? o.name : o.value;
                  return String(cmp || "").trim().toLowerCase() === strippedNew.toLowerCase();
                })
              : null;

          return (
            <div
              key={item.fieldType}
              style={{
                border: "1px solid #e2e8f0",
                borderRadius: "8px",
                padding: "12px",
                backgroundColor: "#f8fafc",
              }}
            >
              <div
                style={{
                  display: "flex",
                  justifyContent: "space-between",
                  alignItems: "center",
                  flexWrap: "wrap",
                  gap: "8px",
                  marginBottom: "10px",
                }}
              >
                <div style={{ fontSize: "var(--pma-text-base, 13px)", fontWeight: "700", color: "#0f172a" }}>
                  {item.fieldLabel}:{" "}
                  <span style={{ color: "#6d28d9" }}>&ldquo;{item.rawCrmValue}&rdquo;</span>
                </div>
                <div style={{ fontSize: "var(--pma-text-sm, 12px)", color: "#475569" }}>
                  Current Pulse value:{" "}
                  <strong>{item.currentPulseValue || "(blank)"}</strong>
                </div>
              </div>

              <div style={{ display: "flex", flexWrap: "wrap", gap: "8px", marginBottom: "10px" }}>
                <button
                  type="button"
                  disabled={existingList.length === 0 || isSaving || disabled}
                  onClick={() => updateEntry(item.fieldType, { mode: "existing" })}
                  style={{
                    padding: "6px 12px",
                    borderRadius: "6px",
                    fontSize: "var(--pma-text-sm, 12px)",
                    fontWeight: "600",
                    cursor: existingList.length === 0 || isSaving || disabled ? "not-allowed" : "pointer",
                    border: entry.mode === "existing" ? "1.5px solid #7c3aed" : "1px solid #cbd5e1",
                    backgroundColor: entry.mode === "existing" ? "#ede9fe" : "#ffffff",
                    color: entry.mode === "existing" ? "#5b21b6" : "#475569",
                    opacity: existingList.length === 0 ? 0.5 : 1,
                  }}
                >
                  Map to existing
                </button>
                <button
                  type="button"
                  disabled={!item.canCreateNew || isSaving || disabled}
                  onClick={() => updateEntry(item.fieldType, { mode: "create" })}
                  style={{
                    padding: "6px 12px",
                    borderRadius: "6px",
                    fontSize: "var(--pma-text-sm, 12px)",
                    fontWeight: "600",
                    cursor: !item.canCreateNew || isSaving || disabled ? "not-allowed" : "pointer",
                    border: entry.mode === "create" ? "1.5px solid #7c3aed" : "1px solid #cbd5e1",
                    backgroundColor: entry.mode === "create" ? "#ede9fe" : "#ffffff",
                    color: entry.mode === "create" ? "#5b21b6" : "#475569",
                    opacity: !item.canCreateNew ? 0.5 : 1,
                  }}
                >
                  Create new {item.fieldLabel.toLowerCase()}
                </button>
                {!item.canCreateNew && (
                  <span style={{ fontSize: "var(--pma-text-xs, 11px)", color: "#b45309", alignSelf: "center" }}>
                    Maximum of {item.maxCount} reached
                  </span>
                )}
              </div>

              {entry.mode === "existing" ? (
                <div>
                  <label
                    style={{
                      display: "block",
                      fontSize: "var(--pma-text-sm, 12px)",
                      fontWeight: "600",
                      color: "#334155",
                      marginBottom: "4px",
                    }}
                  >
                    Map CRM value &ldquo;{item.rawCrmValue}&rdquo; to
                  </label>
                  <select
                    value={entry.mappedTo || ""}
                    disabled={isSaving || disabled}
                    onChange={(e) => updateEntry(item.fieldType, { mappedTo: e.target.value })}
                    style={{
                      width: "100%",
                      padding: "8px 10px",
                      borderRadius: "6px",
                      border: "1px solid #cbd5e1",
                      backgroundColor: "#ffffff",
                      fontSize: "var(--pma-text-input, 13px)",
                      color: "#0f172a",
                      boxSizing: "border-box",
                    }}
                  >
                    {existingList.map((opt) => (
                      <option key={opt.value} value={opt.value}>
                        {opt.label}
                      </option>
                    ))}
                  </select>
                </div>
              ) : (
                <div>
                  <label
                    style={{
                      display: "block",
                      fontSize: "var(--pma-text-sm, 12px)",
                      fontWeight: "600",
                      color: "#334155",
                      marginBottom: "4px",
                    }}
                  >
                    New {item.fieldLabel.toLowerCase()} name
                  </label>
                  <input
                    type="text"
                    value={entry.newName || ""}
                    disabled={isSaving || disabled}
                    onChange={(e) => updateEntry(item.fieldType, { newName: e.target.value })}
                    placeholder={
                      item.fieldType === "productLine"
                        ? "e.g. Facilitation"
                        : "e.g. WBF - Website benchmark form"
                    }
                    style={{
                      width: "100%",
                      padding: "8px 10px",
                      borderRadius: "6px",
                      border: "1px solid #cbd5e1",
                      backgroundColor: "#ffffff",
                      fontSize: "var(--pma-text-input, 13px)",
                      color: "#0f172a",
                      boxSizing: "border-box",
                    }}
                  />
                  {item.fieldType === "productLine" ? (
                    <div style={{ fontSize: "var(--pma-text-sm, 12px)", color: "#475569", marginTop: "4px" }}>
                      {duplicateHit ? (
                        <span>
                          Already exists in Pulse as <strong>{duplicateHit.value}</strong> — will map to that.
                        </span>
                      ) : resolvedPreview ? (
                        <span>
                          Will be added as <strong>{resolvedPreview}</strong>
                        </span>
                      ) : (
                        <span>Enter a name to add this product line.</span>
                      )}
                    </div>
                  ) : (
                    <div style={{ fontSize: "var(--pma-text-sm, 12px)", color: "#475569", marginTop: "4px" }}>
                      {duplicateHit ? (
                        <span>
                          Already exists in Pulse as <strong>{duplicateHit.value}</strong> — will map to that.
                        </span>
                      ) : (
                        <span>
                          Added to this client&apos;s lead sources (e.g. using your 3-letter prefix like WBF - Name).
                        </span>
                      )}
                    </div>
                  )}
                </div>
              )}

              {canUpdateJob && (
                <div style={{ marginTop: "10px", paddingTop: "8px", borderTop: "1px solid #e2e8f0" }}>
                  {matchesPulse ? (
                    <div style={{ fontSize: "var(--pma-text-sm, 12px)", fontWeight: "600", color: "#15803d" }}>
                      Matches current Pulse value — no job update needed
                    </div>
                  ) : (
                    <label
                      style={{
                        display: "inline-flex",
                        alignItems: "center",
                        gap: "6px",
                        fontSize: "var(--pma-text-sm, 12px)",
                        color: "#334155",
                        cursor: isSaving || disabled ? "not-allowed" : "pointer",
                      }}
                    >
                      <input
                        type="checkbox"
                        checked={entry.updateJob !== false}
                        disabled={isSaving || disabled}
                        onChange={(e) => updateEntry(item.fieldType, { updateJob: e.target.checked })}
                      />
                      <span>
                        Update this job&apos;s {item.fieldLabel.toLowerCase()} in Pulse to{" "}
                        <strong>{resolvedPreview || "..."}</strong>
                      </span>
                    </label>
                  )}
                </div>
              )}
            </div>
          );
        })}
      </div>

      {errorMsg && (
        <div
          style={{
            marginTop: "10px",
            padding: "8px 12px",
            borderRadius: "6px",
            backgroundColor: "#fef2f2",
            border: "1px solid #fecaca",
            color: "#b91c1c",
            fontSize: "var(--pma-text-sm, 12px)",
            fontWeight: "600",
          }}
        >
          {errorMsg}
        </div>
      )}

      <button
        type="button"
        className="triage-btn no-click-spinner"
        disabled={isSaving || disabled}
        onClick={handleSubmit}
        style={{
          marginTop: "14px",
          width: "100%",
          padding: "10px 16px",
          borderRadius: "6px",
          fontSize: "var(--pma-text-md, 14px)",
          fontWeight: "600",
          cursor: isSaving || disabled ? "not-allowed" : "pointer",
          backgroundColor: "#7c3aed",
          border: "1px solid #6d28d9",
          color: "#ffffff",
          opacity: isSaving || disabled ? 0.65 : 1,
        }}
      >
        {submitLabel}
      </button>
    </div>
  );
}
