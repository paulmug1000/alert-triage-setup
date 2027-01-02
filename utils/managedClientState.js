function areShallowEqualPlainObjects(a, b) {
  if (a === b) return true;
  if (!a || !b || typeof a !== "object" || typeof b !== "object") return false;
  if (Array.isArray(a) || Array.isArray(b)) return false;
  const keysA = Object.keys(a);
  const keysB = Object.keys(b);
  if (keysA.length !== keysB.length) return false;
  for (const k of keysA) {
    if (!Object.prototype.hasOwnProperty.call(b, k)) return false;
    if (!Object.is(a[k], b[k])) return false;
  }
  return true;
}

function findMatchingClientInMap(allClientsMap, trimmedName, trimmedId) {
  if (!allClientsMap || typeof allClientsMap !== "object") return null;
  if (trimmedName && Object.prototype.hasOwnProperty.call(allClientsMap, trimmedName)) {
    const exact = allClientsMap[trimmedName];
    if (exact && typeof exact === "object" && !Array.isArray(exact)) return exact;
  }
  const lowerName = trimmedName ? trimmedName.toLowerCase() : "";
  for (const entry of Object.values(allClientsMap)) {
    if (!entry || typeof entry !== "object" || Array.isArray(entry)) continue;
    if (trimmedId && String(entry.clientId || "").trim() === trimmedId) return entry;
    if (lowerName && String(entry.clientName || "").trim().toLowerCase() === lowerName) {
      return entry;
    }
  }
  return null;
}

/**
 * Resolves the next `managedClient` value for `setManagedClient`.
 * Supports functional updaters `(prev) => next`, string client names,
 * client objects, and `null`/falsy clears while rejecting empty or nameless
 * objects (e.g. a mistakenly spread function).
 */
export function resolveNextManagedClient(prev, clientOrUpdater, allClientsMap = null) {
  const rawNext =
    typeof clientOrUpdater === "function"
      ? clientOrUpdater(prev ?? null)
      : clientOrUpdater;

  if (!rawNext) return null;

  let clientObj;
  if (typeof rawNext === "string") {
    const trimmed = rawNext.trim();
    if (!trimmed) return null;
    clientObj = { clientName: trimmed };
  } else if (typeof rawNext === "object" && !Array.isArray(rawNext)) {
    clientObj = { ...rawNext };
  } else {
    return null;
  }

  const trimmedName =
    typeof clientObj.clientName === "string" ? clientObj.clientName.trim() : "";
  const trimmedId =
    typeof clientObj.clientId === "string" ? clientObj.clientId.trim() : "";

  if (!trimmedName && !trimmedId) return null;
  if (trimmedName) clientObj.clientName = trimmedName;

  const matched = findMatchingClientInMap(allClientsMap, trimmedName, trimmedId);
  if (matched) {
    clientObj = { ...matched, ...clientObj };
    if (typeof clientObj.clientName === "string") {
      clientObj.clientName = clientObj.clientName.trim();
    }
  }

  if (typeof clientObj.clientName !== "string" || clientObj.clientName.trim().length === 0) {
    return null;
  }

  if (areShallowEqualPlainObjects(prev, clientObj)) {
    return prev;
  }
  return clientObj;
}
