/**
 * Shared browser- and server-safe alert entity identity helpers.
 * Prefers stable relational IDs (`id`, `subjectKey`/`subject_key`, `alertKey`,
 * `fingerprintHash`) and falls back to legacy sheet coordinates only when no
 * relational identity is present.
 */

const normalizeStr = (v) => (v === null || v === undefined ? "" : String(v).trim());

/**
 * Returns a stable identity key for a discrepancy alert.
 */
export function getDiscrepancyAlertIdentityKey(alert, fallbackIdx = null) {
  if (!alert || typeof alert !== "object") {
    return fallbackIdx !== null && fallbackIdx !== undefined ? `alert-${fallbackIdx}` : "";
  }
  const id = normalizeStr(alert.id);
  if (id) return id;

  const subjectKey = normalizeStr(alert.subjectKey || alert.subject_key);
  const typeTag = normalizeStr(alert.flagType || alert.alertType || alert.type);
  if (subjectKey) {
    return typeTag ? `${typeTag}|${subjectKey}` : subjectKey;
  }

  const fp = normalizeStr(alert.fingerprintHash);
  if (fp) return fp;

  const sheetName = normalizeStr(alert.sheetName);
  const rowNum = alert.rowNumber ?? fallbackIdx ?? "";
  return `${typeTag || "alert"}-${sheetName}-${rowNum}`;
}

/**
 * Returns a stable identity key for a proactive alert card/action.
 */
export function getProactiveAlertIdentityKey(alert, fallbackIdx = null) {
  if (!alert || typeof alert !== "object") {
    return fallbackIdx !== null && fallbackIdx !== undefined ? `proactive-${fallbackIdx}` : "";
  }
  const id = normalizeStr(alert.id);
  if (id) return id;

  const subjectKey = normalizeStr(alert.subjectKey || alert.subject_key);
  const typeTag = normalizeStr(alert.alertType || alert.flagType || alert.type);
  if (subjectKey) {
    return `${typeTag || "proactive"}|${subjectKey}`;
  }

  const alertKey = normalizeStr(alert.alertKey);
  if (alertKey) return alertKey;

  const fp = normalizeStr(alert.fingerprintHash);
  if (fp) return fp;

  if (alert.rowIndex !== null && alert.rowIndex !== undefined) {
    return `row-${alert.rowIndex}`;
  }
  return `proactive-${fallbackIdx !== null && fallbackIdx !== undefined ? fallbackIdx : "0"}`;
}

/**
 * Checks whether two alert objects refer to the same logical alert entity.
 */
export function alertsShareIdentity(a, b) {
  if (!a || !b) return false;
  if (a === b) return true;

  const idA = normalizeStr(a.id);
  const idB = normalizeStr(b.id);
  if (idA && idB) return idA === idB;

  const clientA = normalizeStr(a.clientName).toLowerCase();
  const clientB = normalizeStr(b.clientName).toLowerCase();
  const clientCompatible = !clientA || !clientB || clientA === clientB;

  const skA = normalizeStr(a.subjectKey || a.subject_key);
  const skB = normalizeStr(b.subjectKey || b.subject_key);
  if (skA && skB) {
    const typeA = normalizeStr(a.alertType || a.flagType || a.type);
    const typeB = normalizeStr(b.alertType || b.flagType || b.type);
    if (skA === skB && (!typeA || !typeB || typeA === typeB) && clientCompatible) {
      return true;
    }
    return false;
  }

  const fpA = normalizeStr(a.fingerprintHash);
  const fpB = normalizeStr(b.fingerprintHash);
  if (fpA && fpB) return fpA === fpB;

  const keysA = new Set(
    [a.alertKey, a.legacyAlertKey, a.metadata?.legacyAlertKey].map(normalizeStr).filter(Boolean)
  );
  const keysB = [b.alertKey, b.legacyAlertKey, b.metadata?.legacyAlertKey].map(normalizeStr).filter(Boolean);
  if (keysA.size > 0 && keysB.length > 0 && keysB.some((k) => keysA.has(k))) {
    return true;
  }

  // Legacy coordinate fallbacks when neither side carries stable relational keys
  if (
    clientCompatible &&
    normalizeStr(a.sheetName) &&
    normalizeStr(b.sheetName) &&
    a.rowNumber !== null &&
    a.rowNumber !== undefined &&
    b.rowNumber !== null &&
    b.rowNumber !== undefined
  ) {
    return (
      normalizeStr(a.sheetName) === normalizeStr(b.sheetName) &&
      String(a.rowNumber) === String(b.rowNumber)
    );
  }

  if (
    clientCompatible &&
    a.rowIndex !== null &&
    a.rowIndex !== undefined &&
    b.rowIndex !== null &&
    b.rowIndex !== undefined
  ) {
    return String(a.rowIndex) === String(b.rowIndex);
  }

  return false;
}

/**
 * Builds deduplicated removal IDs for session/precomputed cache pruning.
 */
export function buildAlertRemovalIds(alert) {
  if (!alert || typeof alert !== "object") return [];
  const sk = normalizeStr(alert.subjectKey || alert.subject_key);
  const typeTag = normalizeStr(alert.flagType || alert.alertType || alert.type);
  const sheetName = normalizeStr(alert.sheetName);
  const hasRowNum = alert.rowNumber !== null && alert.rowNumber !== undefined && String(alert.rowNumber) !== "";

  const candidates = [
    alert.id,
    sk,
    sk && typeTag ? `${typeTag}|${sk}` : null,
    alert.fingerprintHash,
    alert.alertKey,
    alert.legacyAlertKey,
    sheetName && hasRowNum ? `${sheetName}-${alert.rowNumber}` : null,
  ];

  const out = [];
  const seen = new Set();
  for (const c of candidates) {
    const s = normalizeStr(c);
    if (s && !seen.has(s)) {
      seen.add(s);
      out.push(s);
    }
  }
  return out;
}
