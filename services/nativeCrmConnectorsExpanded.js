/**
 * ============================================================================
 * EXPANDED NATIVE CRM CONNECTORS & PREFLIGHT PROBES
 * ============================================================================
 * Server-only pull engines, URL/ID validators, and lightweight preflight
 * fingerprinting for Attio, Zoho CRM, Notion, Airtable, and Asana.
 */

import crypto from "crypto";
import {
  sanitizeSheetMatrix_,
  fetchConnectorWithRetry_,
  defaultSleepMs,
} from "./nativeConnectorUtils.js";
import { assertValidZohoApiDomain } from "./zohoService.js";
import { NOTION_API_VERSION } from "./notionService.js";

if (typeof window !== "undefined") {
  throw new Error("SECURITY VIOLATION: services/nativeCrmConnectorsExpanded.js must never run in browser code.");
}

// ============================================================================
// 1. SHARED HELPERS & STRICT URL/ID VALIDATORS
// ============================================================================

function isCrmTextHeader_(header, colIdx0, forcedTextCols0 = []) {
  if (Array.isArray(forcedTextCols0) && forcedTextCols0.includes(colIdx0)) return true;
  const hl = String(header || "").trim().toLowerCase();
  if (!hl) return false;
  if (/\b(date|amount|value|revenue|cost|price|total|fee|prob|probability|likelihood|percent|days|count|hours|qty|quantity|rate|budget|forecast|created|updated|closed|modified|start|end|due|paid)\b|%/.test(hl)) {
    return false;
  }
  return /\b(id|uid|uuid|key|name|client|customer|company|org|organisation|organization|account|contact|title|job|project|code|stage|status|section|owner|assignee|lead|source|desc|description|ref|reference|tag|tags|email|note|notes|pipeline|board|group|list|line|product|type|category)\b/.test(hl);
}

function buildTextColsSet_(headers = [], forcedTextCols0 = []) {
  const s = new Set(Array.isArray(forcedTextCols0) ? forcedTextCols0 : []);
  for (let i = 0; i < headers.length; i++) {
    if (isCrmTextHeader_(headers[i], i, forcedTextCols0)) s.add(i);
  }
  return s;
}

function formatEnGbDateOnly_(d, tz = "Europe/London") {
  if (!d) return "";
  if (typeof d === "string") {
    const m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(d.trim());
    if (m) return `${m[3]}/${m[2]}/${m[1]}`;
  }
  try {
    const dt = d instanceof Date ? d : new Date(d);
    if (isNaN(dt.getTime())) return "";
    return dt.toLocaleDateString("en-GB", { timeZone: tz || "Europe/London" });
  } catch {
    return "";
  }
}

function formatEnGbDateTime_(d, tz = "Europe/London") {
  if (!d) return "";
  try {
    const dt = d instanceof Date ? d : new Date(d);
    if (isNaN(dt.getTime())) return "";
    return dt.toLocaleString("en-GB", {
      day: "2-digit",
      month: "2-digit",
      year: "numeric",
      hour: "2-digit",
      minute: "2-digit",
      timeZone: tz || "Europe/London",
    });
  } catch {
    return "";
  }
}

function sha256Short_(input) {
  return crypto.createHash("sha256").update(String(input ?? "")).digest("hex").slice(0, 24);
}

export function assertValidAttioIdentifier(raw = "") {
  const clean = String(raw || "").trim();
  if (!clean) return "";
  if (!/^[A-Za-z0-9_-]{1,120}$/.test(clean)) {
    throw new Error("Invalid Attio list ID or slug format.");
  }
  return clean;
}

function formatUuid32_(hex32) {
  const h = String(hex32 || "").toLowerCase();
  return `${h.slice(0, 8)}-${h.slice(8, 12)}-${h.slice(12, 16)}-${h.slice(16, 20)}-${h.slice(20, 32)}`;
}

export function extractNotionDatabaseId(raw = "") {
  const clean = String(raw || "").trim();
  if (!clean) return "";

  const hyphenated = clean.match(/\b([0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12})\b/);
  if (hyphenated) {
    return hyphenated[1].toLowerCase();
  }

  const raw32 = clean.match(/^([0-9a-fA-F]{32})$/);
  if (raw32) {
    return formatUuid32_(raw32[1]);
  }

  // Extract 32-hex ID from notion.so URLs (before ?v=... query string)
  try {
    const parsed = new URL(clean);
    const pathMatch = parsed.pathname.match(/([0-9a-fA-F]{32})(?:\/|$)/);
    if (pathMatch) {
      return formatUuid32_(pathMatch[1]);
    }
  } catch {
    // not a URL
  }

  throw new Error("Invalid Notion database URL or ID.");
}

export function parseAirtableSourceConfig({ baseIdInput = "", tableIdInput = "" } = {}) {
  let rawBase = String(baseIdInput || "").trim();
  let rawTable = String(tableIdInput || "").trim();

  const tryExtractUrl = (str) => {
    if (!/^https?:\/\//i.test(str)) return null;
    try {
      const u = new URL(str);
      if (!/airtable\.com$/i.test(u.hostname) && !/\.airtable\.com$/i.test(u.hostname)) {
        return null;
      }
      const parts = u.pathname.split("/").filter(Boolean);
      const bMatch = parts.find((p) => /^app[A-Za-z0-9]{8,30}$/.test(p)) || "";
      const tMatch = parts.find((p) => /^tbl[A-Za-z0-9]{8,30}$/.test(p)) || "";
      return { baseId: bMatch, tableId: tMatch };
    } catch {
      return null;
    }
  };

  const fromBaseUrl = tryExtractUrl(rawBase);
  if (fromBaseUrl) {
    rawBase = fromBaseUrl.baseId;
    if (!rawTable && fromBaseUrl.tableId) rawTable = fromBaseUrl.tableId;
  } else if (rawBase && !/^app[A-Za-z0-9]{8,30}$/.test(rawBase)) {
    throw new Error("Invalid Airtable base ID or URL (expected app... ID or airtable.com URL).");
  }

  const fromTableUrl = tryExtractUrl(rawTable);
  if (fromTableUrl) {
    if (!rawBase && fromTableUrl.baseId) rawBase = fromTableUrl.baseId;
    rawTable = fromTableUrl.tableId;
  } else if (rawTable && (/[/?#\\]/.test(rawTable) || rawTable.length > 150)) {
    throw new Error("Invalid Airtable table ID or name.");
  }

  return {
    baseId: rawBase,
    tableId: rawTable,
  };
}

export function extractAsanaProjectGid(raw = "") {
  const clean = String(raw || "").trim();
  if (!clean) return "";

  if (/^\d{4,30}$/.test(clean)) {
    return clean;
  }

  try {
    const parsed = new URL(clean);
    if (/asana\.com$/i.test(parsed.hostname) || /\.asana\.com$/i.test(parsed.hostname)) {
      const v1Match = parsed.pathname.match(/\/project\/(\d{4,30})(?:\/|$)/);
      if (v1Match) return v1Match[1];
      const v0Match = parsed.pathname.match(/\/0\/(\d{4,30})(?:\/|$)/);
      if (v0Match) return v0Match[1];
    }
  } catch {
    // not a URL
  }

  throw new Error("Invalid Asana project URL or GID (expected numeric GID or app.asana.com project URL).");
}

// ============================================================================
// 2. ATTIO CRM CONNECTOR (Standard Deals Object & Optional Custom List Mode)
// ============================================================================

function unwrapAttioValue_(valArr, { companiesMap = new Map(), membersMap = new Map(), timeZone = "Europe/London" } = {}) {
  if (!Array.isArray(valArr) || valArr.length === 0) return "";
  const parts = [];
  for (const entry of valArr) {
    if (!entry || typeof entry !== "object") continue;
    const type = String(entry.attribute_type || "").toLowerCase();
    if (entry.currency_value !== undefined && entry.currency_value !== null && entry.currency_value !== "") {
      parts.push(Number(entry.currency_value));
    } else if (entry.status && typeof entry.status === "object") {
      parts.push(String(entry.status.title || entry.status.name || ""));
    } else if (entry.option && typeof entry.option === "object") {
      parts.push(String(entry.option.title || entry.option.name || ""));
    } else if (entry.target_record_id) {
      const tid = String(entry.target_record_id);
      parts.push(companiesMap.get(tid) || tid);
    } else if (entry.referenced_actor_id) {
      const aid = String(entry.referenced_actor_id);
      parts.push(membersMap.get(aid) || aid);
    } else if (type === "date" && entry.value) {
      parts.push(formatEnGbDateOnly_(entry.value, timeZone) || String(entry.value));
    } else if (type === "timestamp" && entry.value) {
      parts.push(formatEnGbDateTime_(entry.value, timeZone) || String(entry.value));
    } else if (entry.email_address) {
      parts.push(String(entry.email_address));
    } else if (entry.domain) {
      parts.push(String(entry.domain));
    } else if (entry.full_name) {
      parts.push(String(entry.full_name));
    } else if (entry.value !== undefined && entry.value !== null) {
      if (typeof entry.value === "number" || typeof entry.value === "boolean") {
        parts.push(entry.value);
      } else if (typeof entry.value === "string") {
        parts.push(entry.value);
      } else if (entry.value?.title) {
        parts.push(String(entry.value.title));
      } else {
        parts.push(JSON.stringify(entry.value));
      }
    }
  }
  const filtered = parts.filter((p) => p !== "" && p !== null && p !== undefined);
  if (filtered.length === 0) return "";
  if (filtered.length === 1) return filtered[0];
  return filtered.map((p) => String(p)).join(", ");
}

function extractAttioRecordTitle_(valuesObj = {}) {
  const nameVal = unwrapAttioValue_(valuesObj?.name || valuesObj?.deal_name || []);
  return nameVal !== "" ? String(nameVal) : "";
}

async function loadAttioMembersMap_(headers, fetchImpl) {
  const map = new Map();
  const res = await fetchConnectorWithRetry_(
    "https://api.attio.com/v2/workspace_members",
    { method: "GET", headers },
    { label: "Attio Workspace Members", fetchImpl }
  ).catch(() => ({ ok: false, json: null }));
  if (res.ok && Array.isArray(res.json?.data)) {
    for (const m of res.json.data) {
      const id = String(m?.id?.workspace_member_id || "");
      const name = [m?.first_name, m?.last_name].filter(Boolean).join(" ").trim() || String(m?.email_address || "");
      if (id && name) map.set(id, name);
    }
  }
  return map;
}

async function loadAttioCompaniesMap_(headers, fetchImpl, sleeper) {
  const map = new Map();
  const limit = 500;
  for (let page = 0; page < 50; page++) {
    const res = await fetchConnectorWithRetry_(
      "https://api.attio.com/v2/objects/companies/records/query",
      {
        method: "POST",
        headers,
        body: JSON.stringify({ limit, offset: page * limit }),
      },
      { label: "Attio Companies", fetchImpl, sleepImpl: sleeper }
    ).catch(() => ({ ok: false, json: null }));
    if (!res.ok || !Array.isArray(res.json?.data)) break;
    const batch = res.json.data;
    for (const rec of batch) {
      const rid = String(rec?.id?.record_id || "");
      const title = extractAttioRecordTitle_(rec?.values || {});
      if (rid && title) map.set(rid, title);
    }
    if (batch.length < limit) break;
    await sleeper(100);
  }
  return map;
}

async function loadAttioObjectRecordsMap_(objectSlug, headers, fetchImpl, sleeper) {
  const map = new Map();
  const limit = 500;
  const safeSlug = assertValidAttioIdentifier(objectSlug) || "deals";
  for (let page = 0; page < 50; page++) {
    const res = await fetchConnectorWithRetry_(
      `https://api.attio.com/v2/objects/${encodeURIComponent(safeSlug)}/records/query`,
      {
        method: "POST",
        headers,
        body: JSON.stringify({ limit, offset: page * limit }),
      },
      { label: `Attio Object (${safeSlug})`, fetchImpl, sleepImpl: sleeper }
    ).catch(() => ({ ok: false, json: null }));
    if (!res.ok || !Array.isArray(res.json?.data)) break;
    const batch = res.json.data;
    for (const rec of batch) {
      const rid = String(rec?.id?.record_id || "");
      if (rid) map.set(rid, rec);
    }
    if (batch.length < limit) break;
    await sleeper(100);
  }
  return map;
}

export async function fetchAttioCrm_({ accessToken, crmConn = /** @type {Record<string, any>} */ ({}), fetchImpl, sleepImpl, timeZone = "Europe/London" }) {
  const sleeper = typeof sleepImpl === "function" ? sleepImpl : defaultSleepMs;
  const cleanToken = String(accessToken || "").startsWith("Bearer ") ? accessToken : `Bearer ${accessToken}`;
  const headers = {
    Authorization: cleanToken,
    "Content-Type": "application/json",
    Accept: "application/json",
  };
  const listId = assertValidAttioIdentifier(crmConn?.attioListId || "");

  const [membersMap, companiesMap] = await Promise.all([
    loadAttioMembersMap_(headers, fetchImpl),
    loadAttioCompaniesMap_(headers, fetchImpl, sleeper),
  ]);

  if (listId) {
    const listMetaRes = await fetchConnectorWithRetry_(
      `https://api.attio.com/v2/lists/${encodeURIComponent(listId)}`,
      { method: "GET", headers },
      { label: "Attio List Metadata", fetchImpl }
    );
    if (!listMetaRes.ok) {
      throw new Error(`Attio list metadata error: ${listMetaRes.json?.message || listMetaRes.text || listMetaRes.status}`);
    }
    const parentObject = Array.isArray(listMetaRes.json?.data?.parent_object)
      ? listMetaRes.json.data.parent_object[0]
      : (listMetaRes.json?.data?.parent_object || "deals");

    const [attrsRes, parentMap] = await Promise.all([
      fetchConnectorWithRetry_(
        `https://api.attio.com/v2/lists/${encodeURIComponent(listId)}/attributes`,
        { method: "GET", headers },
        { label: "Attio List Attributes", fetchImpl }
      ).catch(() => ({ ok: false, json: null })),
      loadAttioObjectRecordsMap_(parentObject, headers, fetchImpl, sleeper),
    ]);

    const attrTitleMap = new Map();
    if (attrsRes.ok && Array.isArray(attrsRes.json?.data)) {
      for (const a of attrsRes.json.data) {
        if (a?.api_slug && !a?.is_archived) {
          attrTitleMap.set(a.api_slug, a.title || a.api_slug);
        }
      }
    }

    const entries = [];
    const limit = 500;
    for (let page = 0; page < 50; page++) {
      const res = await fetchConnectorWithRetry_(
        `https://api.attio.com/v2/lists/${encodeURIComponent(listId)}/entries/query`,
        {
          method: "POST",
          headers,
          body: JSON.stringify({ limit, offset: page * limit }),
        },
        { label: "Attio List Entries", fetchImpl, sleepImpl: sleeper }
      );
      if (!res.ok) {
        throw new Error(`Attio list entries error: ${res.json?.message || res.text || res.status}`);
      }
      const batch = Array.isArray(res.json?.data) ? res.json.data : [];
      entries.push(...batch);
      if (batch.length < limit) break;
      await sleeper(100);
    }

    if (entries.length === 0) {
      return {
        toolLabel: "Attio",
        incomingCount: 0,
        emptyMessage: true,
        headers: [],
        rows: [],
        idColIdx: 0,
        textColsSet: new Set([0]),
      };
    }

    const dynamicTitles = new Set();
    const rowsObj = entries.map((entry) => {
      const parentRec = parentMap.get(String(entry?.parent_record_id || "")) || null;
      const pv = parentRec?.values || {};
      const ev = entry?.entry_values || {};
      const obj = Object.create(null);

      obj["Entry ID"] = String(entry?.id?.entry_id || "");
      obj["Deal Name"] = extractAttioRecordTitle_(pv);
      const assocCompany = unwrapAttioValue_(pv.associated_company || [], { companiesMap, membersMap, timeZone });
      obj["Associated Company"] =
        assocCompany ||
        (parentObject === "companies"
          ? obj["Deal Name"]
          : parentObject === "people"
            ? unwrapAttioValue_(pv.company || [], { companiesMap, membersMap, timeZone })
            : "");
      obj["Stage"] = unwrapAttioValue_(ev.stage || ev.status || pv.stage || [], { companiesMap, membersMap, timeZone });
      obj["Deal Value"] = unwrapAttioValue_(ev.value || pv.value || [], { companiesMap, membersMap, timeZone });
      obj["Owner"] = unwrapAttioValue_(ev.owner || pv.owner || [], { companiesMap, membersMap, timeZone });
      obj["Created At"] = entry?.created_at ? formatEnGbDateTime_(entry.created_at, timeZone) : "";

      const skipKeys = new Set([
        "name",
        "deal_name",
        "associated_company",
        "stage",
        "status",
        "value",
        "owner",
        "record_id",
        "parent_record_id",
        "entry_id",
        "created_at",
      ]);
      for (const [slug, valArr] of Object.entries(ev)) {
        if (skipKeys.has(slug)) continue;
        const label = attrTitleMap.get(slug) || slug;
        if (label in obj) continue;
        dynamicTitles.add(label);
        obj[label] = unwrapAttioValue_(valArr, { companiesMap, membersMap, timeZone });
      }
      for (const [slug, valArr] of Object.entries(pv)) {
        if (skipKeys.has(slug)) continue;
        if (slug in ev) continue;
        const label = attrTitleMap.get(slug) || slug;
        if (label in obj) continue;
        dynamicTitles.add(label);
        obj[label] = unwrapAttioValue_(valArr, { companiesMap, membersMap, timeZone });
      }
      return obj;
    });

    const staticHeaders = ["Entry ID", "Deal Name", "Associated Company", "Stage", "Deal Value", "Owner", "Created At"];
    const allHeaders = [...staticHeaders, ...Array.from(dynamicTitles).sort()];
    const rawRows = rowsObj.map((o) => allHeaders.map((h) => o[h] ?? ""));
    const safeHeaders = sanitizeSheetMatrix_([allHeaders])[0];
    const safeRows = sanitizeSheetMatrix_(rawRows);

    return {
      toolLabel: "Attio",
      incomingCount: safeRows.length,
      headers: safeHeaders,
      rows: safeRows,
      idColIdx: 0,
      textColsSet: buildTextColsSet_(safeHeaders, [0]),
    };
  }

  // Standard Deals object mode
  const attrsRes = await fetchConnectorWithRetry_(
    "https://api.attio.com/v2/objects/deals/attributes",
    { method: "GET", headers },
    { label: "Attio Deals Attributes", fetchImpl }
  ).catch(() => ({ ok: false, json: null }));

  const attrTitleMap = new Map();
  if (attrsRes.ok && Array.isArray(attrsRes.json?.data)) {
    for (const a of attrsRes.json.data) {
      if (a?.api_slug && !a?.is_archived) {
        attrTitleMap.set(a.api_slug, a.title || a.api_slug);
      }
    }
  }

  const rawDeals = [];
  const limit = 500;
  for (let page = 0; page < 20; page++) {
    const res = await fetchConnectorWithRetry_(
      "https://api.attio.com/v2/objects/deals/records/query",
      {
        method: "POST",
        headers,
        body: JSON.stringify({ limit, offset: page * limit }),
      },
      { label: "Attio Deals", fetchImpl, sleepImpl: sleeper }
    );
    if (!res.ok) {
      throw new Error(`Attio deals error: ${res.json?.message || res.text || res.status}`);
    }
    const batch = Array.isArray(res.json?.data) ? res.json.data : [];
    rawDeals.push(...batch);
    if (batch.length < limit) break;
    await sleeper(100);
  }

  if (rawDeals.length === 0) {
    return {
      toolLabel: "Attio",
      incomingCount: 0,
      emptyMessage: true,
      headers: [],
      rows: [],
      idColIdx: 0,
      textColsSet: new Set([0]),
    };
  }

  const customTitles = new Set();
  const skipSlugs = new Set(["record_id", "name", "deal_name", "associated_company", "stage", "value", "owner", "created_at"]);

  const dealObjs = rawDeals.map((rec) => {
    const v = rec?.values || {};
    const obj = Object.create(null);
    obj["Deal ID"] = String(rec?.id?.record_id || "");
    obj["Deal Name"] = extractAttioRecordTitle_(v);
    obj["Associated Company"] = unwrapAttioValue_(v.associated_company || [], { companiesMap, membersMap, timeZone });
    obj["Stage"] = unwrapAttioValue_(v.stage || [], { companiesMap, membersMap, timeZone });
    obj["Deal Value"] = unwrapAttioValue_(v.value || [], { companiesMap, membersMap, timeZone });
    obj["Owner"] = unwrapAttioValue_(v.owner || [], { companiesMap, membersMap, timeZone });
    obj["Created At"] = rec?.created_at ? formatEnGbDateTime_(rec.created_at, timeZone) : "";

    for (const [slug, valArr] of Object.entries(v)) {
      if (skipSlugs.has(slug)) continue;
      const title = attrTitleMap.get(slug) || slug;
      if (title in obj) continue;
      customTitles.add(title);
      obj[title] = unwrapAttioValue_(valArr, { companiesMap, membersMap, timeZone });
    }
    return obj;
  });

  const staticHeaders = ["Deal ID", "Deal Name", "Associated Company", "Stage", "Deal Value", "Owner", "Created At"];
  const allHeaders = [...staticHeaders, ...Array.from(customTitles).sort()];
  const rawRows = dealObjs.map((o) => allHeaders.map((h) => o[h] ?? ""));
  const safeHeaders = sanitizeSheetMatrix_([allHeaders])[0];
  const safeRows = sanitizeSheetMatrix_(rawRows);

  return {
    toolLabel: "Attio",
    incomingCount: safeRows.length,
    headers: safeHeaders,
    rows: safeRows,
    idColIdx: 0,
    textColsSet: buildTextColsSet_(safeHeaders, [0]),
  };
}

// ============================================================================
// 3. ZOHO CRM CONNECTOR (Multi-DC, >50 Field Chunking, page_token Pagination)
// ============================================================================

const ZOHO_STANDARD_FIELDS = [
  { apiName: "id", header: "Deal ID" },
  { apiName: "Deal_Name", header: "Deal Name" },
  { apiName: "Account_Name", header: "Account Name" },
  { apiName: "Stage", header: "Stage" },
  { apiName: "Amount", header: "Amount" },
  { apiName: "Probability", header: "Probability (%)" },
  { apiName: "Closing_Date", header: "Closing Date" },
  { apiName: "Type", header: "Type" },
  { apiName: "Pipeline", header: "Pipeline" },
  { apiName: "Lead_Source", header: "Lead Source" },
  { apiName: "Owner", header: "Owner" },
  { apiName: "Created_Time", header: "Created Time" },
  { apiName: "Modified_Time", header: "Modified Time" },
];

function unwrapZohoFieldValue_(val, { dataType = "", timeZone = "Europe/London" } = {}) {
  if (val === null || val === undefined) return "";
  if (typeof val === "number" || typeof val === "boolean") return val;
  if (Array.isArray(val)) {
    return val
      .map((item) => {
        if (item && typeof item === "object") return item.name || item.display_value || item.id || "";
        return String(item ?? "");
      })
      .filter(Boolean)
      .join(", ");
  }
  if (typeof val === "object") {
    return String(val.name || val.display_value || val.email || val.id || "");
  }
  const s = String(val);
  if (dataType === "date" && s) {
    return formatEnGbDateOnly_(s, timeZone) || s;
  }
  if (dataType === "datetime" && s) {
    return formatEnGbDateTime_(s, timeZone) || s;
  }
  return s;
}

export async function fetchZohoCrm_({
  accessToken,
  tokenMetadata = /** @type {Record<string, any>} */ ({}),
  crmConn = /** @type {Record<string, any>} */ ({}),
  fetchImpl,
  sleepImpl,
  timeZone = "Europe/London",
}) {
  const sleeper = typeof sleepImpl === "function" ? sleepImpl : defaultSleepMs;
  const safeApiDomain = assertValidZohoApiDomain(tokenMetadata?.apiDomain || "");
  const cleanToken = String(accessToken || "").replace(/^(?:Zoho-oauthtoken|Bearer)\s+/i, "");
  const headers = {
    Authorization: `Zoho-oauthtoken ${cleanToken}`,
    Accept: "application/json",
  };

  const fieldsRes = await fetchConnectorWithRetry_(
    `${safeApiDomain}/crm/v7/settings/fields?module=Deals`,
    { method: "GET", headers },
    { label: "Zoho CRM Deal Fields", fetchImpl }
  );

  const standardApiSet = new Set(ZOHO_STANDARD_FIELDS.map((f) => f.apiName));
  const fieldTypeMap = new Map();
  const customFields = [];
  if (fieldsRes.ok && Array.isArray(fieldsRes.json?.fields)) {
    for (const f of fieldsRes.json.fields) {
      const apiName = String(f?.api_name || "").trim();
      if (!apiName) continue;
      fieldTypeMap.set(apiName, String(f?.data_type || "").toLowerCase());
      if (standardApiSet.has(apiName)) continue;
      if (f?.visible === false) continue;
      const label = String(f?.display_label || f?.field_label || apiName).trim();
      customFields.push({ apiName, header: label });
    }
  }

  // Chunk fields into groups <= 48 (always including "id" to stay under Zoho's 50-field cap)
  const zohoPipelineFilter = String(crmConn?.zohoPipelineName || "").trim();
  const zohoLayoutFilter = zohoPipelineFilter.startsWith("layout:") ? zohoPipelineFilter.slice(7) : "";
  const nonIdApiNames = [
    ...ZOHO_STANDARD_FIELDS.filter((f) => f.apiName !== "id").map((f) => f.apiName),
    ...(zohoLayoutFilter ? ["Layout"] : []),
    ...customFields.map((f) => f.apiName),
  ];
  const chunks = [];
  const CHUNK_SIZE = 48;
  for (let i = 0; i < nonIdApiNames.length; i += CHUNK_SIZE) {
    chunks.push(["id", ...nonIdApiNames.slice(i, i + CHUNK_SIZE)]);
  }
  if (chunks.length === 0) chunks.push(ZOHO_STANDARD_FIELDS.map((f) => f.apiName));

  const dealsById = new Map();
  for (let cIdx = 0; cIdx < chunks.length; cIdx++) {
    const fieldParam = chunks[cIdx].join(",");
    let pageToken = null;
    let hasMore = true;
    let pages = 0;
    const seenTokens = new Set();

    while (hasMore && pages < 50) {
      const url = new URL(`${safeApiDomain}/crm/v7/Deals`);
      url.searchParams.set("fields", fieldParam);
      url.searchParams.set("per_page", "200");
      if (pageToken) {
        url.searchParams.set("page_token", pageToken);
      }

      const res = await fetchConnectorWithRetry_(
        url.toString(),
        { method: "GET", headers },
        { label: `Zoho CRM Deals (chunk ${cIdx + 1})`, fetchImpl, sleepImpl: sleeper }
      );

      // Zoho returns HTTP 204 No Content when 0 records exist
      if (res.status === 204) {
        hasMore = false;
        break;
      }
      if (!res.ok) {
        throw new Error(`Zoho CRM Deals error: ${res.json?.message || res.text || res.status}`);
      }

      const dataRows = Array.isArray(res.json?.data) ? res.json.data : [];
      for (const d of dataRows) {
        const id = String(d?.id || "");
        if (!id) continue;
        const existing = dealsById.get(id) || {};
        dealsById.set(id, { ...existing, ...d });
      }

      pages += 1;
      const info = res.json?.info || {};
      const nextToken = info.next_page_token ? String(info.next_page_token) : null;
      if (info.more_records === true && nextToken && !seenTokens.has(nextToken)) {
        seenTokens.add(nextToken);
        pageToken = nextToken;
        await sleeper(100);
      } else {
        hasMore = false;
      }
    }
  }

  const rawAllDeals = Array.from(dealsById.values());
  const allDeals = zohoPipelineFilter
    ? rawAllDeals.filter((deal) => {
        if (zohoLayoutFilter) {
          return String(deal?.Layout?.id || "") === zohoLayoutFilter;
        }
        const pipeVal = String(
          typeof deal?.Pipeline === "object" && deal?.Pipeline !== null
            ? deal.Pipeline.name || deal.Pipeline.display_value || ""
            : deal?.Pipeline || ""
        )
          .trim()
          .toLowerCase();
        return pipeVal === zohoPipelineFilter.toLowerCase();
      })
    : rawAllDeals;
  if (allDeals.length === 0) {
    return {
      toolLabel: "Zoho CRM",
      incomingCount: 0,
      emptyMessage: true,
      headers: [],
      rows: [],
      idColIdx: 0,
      textColsSet: new Set([0]),
    };
  }

  const usedHeaders = new Set(ZOHO_STANDARD_FIELDS.map((f) => f.header));
  const uniqueCustomFields = [];
  for (const cf of customFields) {
    let hdr = cf.header;
    if (usedHeaders.has(hdr)) {
      hdr = `${hdr} (${cf.apiName})`;
    }
    usedHeaders.add(hdr);
    uniqueCustomFields.push({ ...cf, header: hdr });
  }

  const allFieldSpecs = [...ZOHO_STANDARD_FIELDS, ...uniqueCustomFields];
  const allHeaders = allFieldSpecs.map((f) => f.header);
  const rawRows = allDeals.map((deal) =>
    allFieldSpecs.map((spec) => {
      if (spec.apiName === "id") return String(deal.id || "");
      const dt =
        spec.apiName === "Closing_Date"
          ? "date"
          : spec.apiName === "Created_Time" || spec.apiName === "Modified_Time"
            ? "datetime"
            : fieldTypeMap.get(spec.apiName) || "";
      return unwrapZohoFieldValue_(deal[spec.apiName], { dataType: dt, timeZone });
    })
  );

  const safeHeaders = sanitizeSheetMatrix_([allHeaders])[0];
  const safeRows = sanitizeSheetMatrix_(rawRows);
  return {
    toolLabel: "Zoho CRM",
    incomingCount: safeRows.length,
    headers: safeHeaders,
    rows: safeRows,
    idColIdx: 0,
    textColsSet: buildTextColsSet_(safeHeaders, [0]),
  };
}

// ============================================================================
// 4. NOTION DATABASES CONNECTOR (Auto-discovery + Relation Title Resolution)
// ============================================================================

function extractNotionPageTitle_(pageObj) {
  const props = pageObj?.properties || {};
  for (const prop of Object.values(props)) {
    if (prop?.type === "title" && Array.isArray(prop.title)) {
      const txt = prop.title.map((t) => t?.plain_text || "").join("").trim();
      if (txt) return txt;
    }
  }
  return "";
}

function unwrapNotionProperty_(prop, { relationTitlesMap = new Map(), timeZone = "Europe/London" } = {}) {
  if (!prop || typeof prop !== "object") return "";
  switch (prop.type) {
    case "title":
      return Array.isArray(prop.title) ? prop.title.map((t) => t?.plain_text || "").join("") : "";
    case "rich_text":
      return Array.isArray(prop.rich_text) ? prop.rich_text.map((t) => t?.plain_text || "").join("") : "";
    case "number":
      return prop.number === null || prop.number === undefined ? "" : prop.number;
    case "select":
      return prop.select?.name || "";
    case "multi_select":
      return Array.isArray(prop.multi_select) ? prop.multi_select.map((o) => o?.name || "").filter(Boolean).join(", ") : "";
    case "status":
      return prop.status?.name || "";
    case "date":
      if (!prop.date?.start) return "";
      return formatEnGbDateOnly_(prop.date.start, timeZone) || prop.date.start;
    case "checkbox":
      return prop.checkbox ? "Yes" : "No";
    case "url":
      return prop.url || "";
    case "email":
      return prop.email || "";
    case "phone_number":
      return prop.phone_number || "";
    case "people":
      return Array.isArray(prop.people) ? prop.people.map((p) => p?.name || p?.person?.email || "").filter(Boolean).join(", ") : "";
    case "unique_id": {
      if (!prop.unique_id) return "";
      const num = prop.unique_id.number ?? "";
      return prop.unique_id.prefix ? `${prop.unique_id.prefix}-${num}` : String(num);
    }
    case "formula": {
      const f = prop.formula;
      if (!f || typeof f !== "object") return "";
      if (f.type === "number") return f.number ?? "";
      if (f.type === "string") return f.string || "";
      if (f.type === "boolean") return f.boolean ? "Yes" : "No";
      if (f.type === "date" && f.date?.start) return formatEnGbDateOnly_(f.date.start, timeZone) || f.date.start;
      return "";
    }
    case "rollup": {
      const r = prop.rollup;
      if (!r || typeof r !== "object") return "";
      if (r.type === "number") return r.number ?? "";
      if (r.type === "date" && r.date?.start) return formatEnGbDateOnly_(r.date.start, timeZone) || r.date.start;
      if (r.type === "array" && Array.isArray(r.array)) {
        return r.array
          .map((item) => unwrapNotionProperty_(item, { relationTitlesMap, timeZone }))
          .filter((v) => v !== "" && v !== null && v !== undefined)
          .join(", ");
      }
      return "";
    }
    case "relation":
      if (!Array.isArray(prop.relation)) return "";
      return prop.relation
        .map((rel) => relationTitlesMap.get(rel?.id) || rel?.id || "")
        .filter(Boolean)
        .join(", ");
    case "created_time":
      return prop.created_time ? formatEnGbDateTime_(prop.created_time, timeZone) : "";
    case "last_edited_time":
      return prop.last_edited_time ? formatEnGbDateTime_(prop.last_edited_time, timeZone) : "";
    case "created_by":
      return prop.created_by?.name || "";
    case "last_edited_by":
      return prop.last_edited_by?.name || "";
    default:
      return "";
  }
}

async function resolveNotionDatabaseId_(headers, crmConn, fetchImpl) {
  const configured = extractNotionDatabaseId(crmConn?.notionDatabaseId || "");
  if (configured) return configured;

  const searchRes = await fetchConnectorWithRetry_(
    "https://api.notion.com/v1/search",
    {
      method: "POST",
      headers,
      body: JSON.stringify({
        filter: { value: "database", property: "object" },
        page_size: 20,
      }),
    },
    { label: "Notion Database Discovery", fetchImpl }
  );
  if (!searchRes.ok) {
    throw new Error(`Notion search failed: ${searchRes.json?.message || searchRes.text || searchRes.status}`);
  }
  const activeDbs = (Array.isArray(searchRes.json?.results) ? searchRes.json.results : []).filter(
    (d) => d && !d.archived && !d.in_trash
  );
  if (activeDbs.length === 1) {
    return String(activeDbs[0].id);
  }
  if (activeDbs.length === 0) {
    throw new Error("No Notion database shared with Pulse. Please share your pipeline database during Notion authorization or set the database URL/ID in Client settings.");
  }
  throw new Error(`Multiple Notion databases are shared with Pulse (${activeDbs.length}). Please enter the specific Notion database URL or ID in Client settings.`);
}

export async function fetchNotionCrm_({ accessToken, crmConn = /** @type {Record<string, any>} */ ({}), fetchImpl, sleepImpl, timeZone = "Europe/London" }) {
  const sleeper = typeof sleepImpl === "function" ? sleepImpl : defaultSleepMs;
  const cleanToken = String(accessToken || "").startsWith("Bearer ") ? accessToken : `Bearer ${accessToken}`;
  const headers = {
    Authorization: cleanToken,
    "Content-Type": "application/json",
    Accept: "application/json",
    "Notion-Version": NOTION_API_VERSION,
  };

  const dbId = await resolveNotionDatabaseId_(headers, crmConn, fetchImpl);
  const metaRes = await fetchConnectorWithRetry_(
    `https://api.notion.com/v1/databases/${encodeURIComponent(dbId)}`,
    { method: "GET", headers },
    { label: "Notion Database Schema", fetchImpl }
  );
  if (!metaRes.ok) {
    throw new Error(`Notion database error: ${metaRes.json?.message || metaRes.text || metaRes.status}`);
  }

  const schemaProps = metaRes.json?.properties || {};
  const titleCols = [];
  const otherCols = [];
  let hasRelationCol = false;
  for (const [colName, colDef] of Object.entries(schemaProps)) {
    if (colDef?.type === "relation") hasRelationCol = true;
    if (colDef?.type === "title") titleCols.push(colName);
    else otherCols.push(colName);
  }
  const orderedSchemaCols = [...titleCols, ...otherCols.sort()];

  const pages = [];
  let startCursor = null;
  let hasMore = true;
  let pageCount = 0;
  while (hasMore && pageCount < 50) {
    const bodyObj = { page_size: 100 };
    if (startCursor) bodyObj.start_cursor = startCursor;
    const qRes = await fetchConnectorWithRetry_(
      `https://api.notion.com/v1/databases/${encodeURIComponent(dbId)}/query`,
      {
        method: "POST",
        headers,
        body: JSON.stringify(bodyObj),
      },
      { label: "Notion Database Query", fetchImpl, sleepImpl: sleeper }
    );
    if (!qRes.ok) {
      throw new Error(`Notion query error: ${qRes.json?.message || qRes.text || qRes.status}`);
    }
    const batch = (Array.isArray(qRes.json?.results) ? qRes.json.results : []).filter(
      (p) => p && !p.archived && !p.in_trash
    );
    pages.push(...batch);
    pageCount += 1;
    if (qRes.json?.has_more && qRes.json?.next_cursor) {
      startCursor = qRes.json.next_cursor;
      await sleeper(150);
    } else {
      hasMore = false;
    }
  }

  if (pages.length === 0) {
    return {
      toolLabel: "Notion",
      incomingCount: 0,
      emptyMessage: true,
      headers: [],
      rows: [],
      idColIdx: 0,
      textColsSet: new Set([0]),
    };
  }

  const relationTitlesMap = new Map();
  if (hasRelationCol) {
    const relSearchRes = await fetchConnectorWithRetry_(
      "https://api.notion.com/v1/search",
      {
        method: "POST",
        headers,
        body: JSON.stringify({
          filter: { value: "page", property: "object" },
          page_size: 100,
        }),
      },
      { label: "Notion Relation Search", fetchImpl }
    ).catch(() => ({ ok: false, json: null }));
    if (relSearchRes.ok && Array.isArray(relSearchRes.json?.results)) {
      for (const p of relSearchRes.json.results) {
        const title = extractNotionPageTitle_(p);
        if (p?.id && title) relationTitlesMap.set(p.id, title);
      }
    }

    const missingIds = [];
    const seenMissing = new Set();
    for (const pg of pages) {
      for (const prop of Object.values(pg?.properties || {})) {
        if (prop?.type !== "relation" || !Array.isArray(prop.relation)) continue;
        for (const r of prop.relation) {
          const rid = String(r?.id || "");
          if (rid && !relationTitlesMap.has(rid) && !seenMissing.has(rid)) {
            seenMissing.add(rid);
            missingIds.push(rid);
          }
        }
      }
    }

    const bounded = missingIds.slice(0, 40);
    for (const rid of bounded) {
      const pRes = await fetchConnectorWithRetry_(
        `https://api.notion.com/v1/pages/${encodeURIComponent(rid)}`,
        { method: "GET", headers },
        { label: "Notion Relation Page", fetchImpl }
      ).catch(() => ({ ok: false, json: null }));
      if (pRes.ok && pRes.json) {
        const title = extractNotionPageTitle_(pRes.json);
        if (title) relationTitlesMap.set(rid, title);
      }
    }
  }

  const allHeaders = ["Page ID", ...orderedSchemaCols, "Created Time", "Last Edited Time"];
  const rawRows = pages.map((pg) => {
    const props = pg?.properties || {};
    return [
      String(pg?.id || ""),
      ...orderedSchemaCols.map((colName) =>
        unwrapNotionProperty_(props[colName], { relationTitlesMap, timeZone })
      ),
      pg?.created_time ? formatEnGbDateTime_(pg.created_time, timeZone) : "",
      pg?.last_edited_time ? formatEnGbDateTime_(pg.last_edited_time, timeZone) : "",
    ];
  });

  const safeHeaders = sanitizeSheetMatrix_([allHeaders])[0];
  const safeRows = sanitizeSheetMatrix_(rawRows);
  return {
    toolLabel: "Notion",
    incomingCount: safeRows.length,
    headers: safeHeaders,
    rows: safeRows,
    idColIdx: 0,
    textColsSet: buildTextColsSet_(safeHeaders, [0]),
  };
}

// ============================================================================
// 5. AIRTABLE CONNECTOR (Base/Table Discovery + Linked Record Name Lookup)
// ============================================================================

function formatAirtableCellValue_(val, { linkedMaps = new Map(), fieldName = "", timeZone = "Europe/London" } = {}) {
  if (val === null || val === undefined) return "";
  if (typeof val === "number" || typeof val === "boolean") return val;
  if (typeof val === "string") {
    if (/^\d{4}-\d{2}-\d{2}$/.test(val)) {
      return formatEnGbDateOnly_(val, timeZone) || val;
    }
    if (/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}/.test(val)) {
      return formatEnGbDateTime_(val, timeZone) || val;
    }
    return val;
  }
  if (Array.isArray(val)) {
    const linkMap = linkedMaps.get(fieldName);
    return val
      .map((item) => {
        if (typeof item === "string") {
          return linkMap?.get(item) || item;
        }
        if (item && typeof item === "object") {
          return item.name || item.email || item.filename || item.url || "";
        }
        return String(item ?? "");
      })
      .filter(Boolean)
      .join(", ");
  }
  if (typeof val === "object") {
    if (val.specialValue || val.error) return "";
    return String(val.name || val.email || val.url || JSON.stringify(val));
  }
  return String(val);
}

async function resolveAirtableTarget_(headers, crmConn, fetchImpl) {
  let { baseId, tableId } = parseAirtableSourceConfig({
    baseIdInput: crmConn?.airtableBaseId || "",
    tableIdInput: crmConn?.airtableTableId || "",
  });

  if (!baseId) {
    const basesRes = await fetchConnectorWithRetry_(
      "https://api.airtable.com/v0/meta/bases",
      { method: "GET", headers },
      { label: "Airtable Bases Discovery", fetchImpl }
    );
    if (!basesRes.ok) {
      throw new Error(`Airtable bases lookup failed: ${basesRes.json?.error?.message || basesRes.text || basesRes.status}`);
    }
    const bases = Array.isArray(basesRes.json?.bases) ? basesRes.json.bases : [];
    if (bases.length === 1 && bases[0]?.id) {
      baseId = String(bases[0].id);
    } else if (bases.length === 0) {
      throw new Error("No Airtable bases authorized for Pulse. Please reconnect Airtable and grant access to your CRM base.");
    } else {
      throw new Error(`Multiple Airtable bases are authorized (${bases.length}). Please specify the Airtable base ID or table URL in Client settings.`);
    }
  }

  const tablesRes = await fetchConnectorWithRetry_(
    `https://api.airtable.com/v0/meta/bases/${encodeURIComponent(baseId)}/tables`,
    { method: "GET", headers },
    { label: "Airtable Tables Schema", fetchImpl }
  );
  if (!tablesRes.ok) {
    throw new Error(`Airtable tables lookup failed: ${tablesRes.json?.error?.message || tablesRes.text || tablesRes.status}`);
  }
  const tables = Array.isArray(tablesRes.json?.tables) ? tablesRes.json.tables : [];
  if (tables.length === 0) {
    throw new Error("No tables found in the configured Airtable base.");
  }

  let matchedTable = null;
  if (tableId) {
    const lowerTarget = tableId.toLowerCase();
    matchedTable = tables.find(
      (t) => String(t?.id || "") === tableId || String(t?.name || "").trim().toLowerCase() === lowerTarget
    ) || null;
    if (!matchedTable) {
      const names = tables.slice(0, 8).map((t) => t?.name || t?.id).join(", ");
      throw new Error(`Airtable table "${tableId}" not found in base. Available tables: ${names}`);
    }
  } else if (tables.length === 1) {
    matchedTable = tables[0];
  } else {
    const names = tables.slice(0, 8).map((t) => t?.name || t?.id).join(", ");
    throw new Error(`Multiple tables found in Airtable base. Please specify the table ID or name in Client settings. Available: ${names}`);
  }

  return {
    baseId,
    table: matchedTable,
    tablesById: new Map(tables.map((t) => [String(t.id), t])),
  };
}

export async function fetchAirtableCrm_({ accessToken, crmConn = /** @type {Record<string, any>} */ ({}), fetchImpl, sleepImpl, timeZone = "Europe/London" }) {
  const sleeper = typeof sleepImpl === "function" ? sleepImpl : defaultSleepMs;
  const cleanToken = String(accessToken || "").startsWith("Bearer ") ? accessToken : `Bearer ${accessToken}`;
  const headers = {
    Authorization: cleanToken,
    Accept: "application/json",
  };

  const { baseId, table, tablesById } = await resolveAirtableTarget_(headers, crmConn, fetchImpl);
  const schemaFields = Array.isArray(table?.fields) ? table.fields : [];
  const fieldNames = schemaFields.map((f) => String(f?.name || "")).filter(Boolean);

  // Resolve primary-field names for up to 10 multipleRecordLinks columns
  const linkedMaps = new Map();
  const linkCols = schemaFields
    .filter((f) => f?.type === "multipleRecordLinks" && f?.options?.linkedTableId)
    .slice(0, 10);
  for (const col of linkCols) {
    const linkedTable = tablesById.get(String(col.options.linkedTableId));
    if (!linkedTable) continue;
    const primaryFieldId = linkedTable.primaryFieldId;
    const primaryField = (linkedTable.fields || []).find((f) => f.id === primaryFieldId) || linkedTable.fields?.[0];
    const primaryFieldName = primaryField?.name || "";
    if (!primaryFieldName) continue;

    const map = new Map();
    let offset = null;
    for (let page = 0; page < 30; page++) {
      const url = new URL(`https://api.airtable.com/v0/${encodeURIComponent(baseId)}/${encodeURIComponent(linkedTable.id)}`);
      url.searchParams.set("pageSize", "100");
      url.searchParams.append("fields[]", primaryFieldName);
      if (offset) url.searchParams.set("offset", offset);
      const lRes = await fetchConnectorWithRetry_(
        url.toString(),
        { method: "GET", headers },
        { label: `Airtable Linked Table (${linkedTable.name})`, fetchImpl, sleepImpl: sleeper }
      ).catch(() => ({ ok: false, json: null }));
      if (!lRes.ok || !Array.isArray(lRes.json?.records)) break;
      for (const rec of lRes.json.records) {
        const display = rec?.fields?.[primaryFieldName];
        if (rec?.id && display !== undefined && display !== null && String(display).trim() !== "") {
          map.set(rec.id, String(display).trim());
        }
      }
      if (lRes.json?.offset) {
        offset = lRes.json.offset;
        await sleeper(150);
      } else {
        break;
      }
    }
    if (map.size > 0) linkedMaps.set(col.name, map);
  }

  const records = [];
  let offset = null;
  for (let page = 0; page < 50; page++) {
    const url = new URL(`https://api.airtable.com/v0/${encodeURIComponent(baseId)}/${encodeURIComponent(table.id)}`);
    url.searchParams.set("pageSize", "100");
    if (offset) url.searchParams.set("offset", offset);
    const res = await fetchConnectorWithRetry_(
      url.toString(),
      { method: "GET", headers },
      { label: "Airtable Records", fetchImpl, sleepImpl: sleeper }
    );
    if (!res.ok) {
      throw new Error(`Airtable records error: ${res.json?.error?.message || res.text || res.status}`);
    }
    const batch = Array.isArray(res.json?.records) ? res.json.records : [];
    records.push(...batch);
    if (res.json?.offset) {
      offset = res.json.offset;
      await sleeper(200);
    } else {
      break;
    }
  }

  if (records.length === 0) {
    return {
      toolLabel: "Airtable",
      incomingCount: 0,
      emptyMessage: true,
      headers: [],
      rows: [],
      idColIdx: 0,
      textColsSet: new Set([0]),
    };
  }

  const allHeaders = ["Record ID", ...fieldNames, "Created Time"];
  const rawRows = records.map((rec) => {
    const fields = rec?.fields || {};
    return [
      String(rec?.id || ""),
      ...fieldNames.map((fn) => formatAirtableCellValue_(fields[fn], { linkedMaps, fieldName: fn, timeZone })),
      rec?.createdTime ? formatEnGbDateTime_(rec.createdTime, timeZone) : "",
    ];
  });

  const safeHeaders = sanitizeSheetMatrix_([allHeaders])[0];
  const safeRows = sanitizeSheetMatrix_(rawRows);
  return {
    toolLabel: "Airtable",
    incomingCount: safeRows.length,
    headers: safeHeaders,
    rows: safeRows,
    idColIdx: 0,
    textColsSet: buildTextColsSet_(safeHeaders, [0]),
  };
}

// ============================================================================
// 6. ASANA PROJECT CONNECTOR (Kanban Section Stage + Custom Field Values)
// ============================================================================

export async function fetchAsanaCrm_({ accessToken, crmConn = /** @type {Record<string, any>} */ ({}), fetchImpl, sleepImpl, timeZone = "Europe/London" }) {
  const sleeper = typeof sleepImpl === "function" ? sleepImpl : defaultSleepMs;
  const projectGid = extractAsanaProjectGid(crmConn?.asanaProjectGid || "");
  if (!projectGid) {
    throw new Error("Missing Asana project URL or GID. Please configure it in Client settings.");
  }

  const cleanToken = String(accessToken || "").startsWith("Bearer ") ? accessToken : `Bearer ${accessToken}`;
  const headers = {
    Authorization: cleanToken,
    Accept: "application/json",
  };

  const projRes = await fetchConnectorWithRetry_(
    `https://app.asana.com/api/1.0/projects/${encodeURIComponent(projectGid)}?opt_fields=name,custom_field_settings.custom_field.name,custom_field_settings.custom_field.resource_subtype`,
    { method: "GET", headers },
    { label: "Asana Project Metadata", fetchImpl }
  );
  if (!projRes.ok) {
    throw new Error(`Asana project error: ${projRes.json?.errors?.[0]?.message || projRes.text || projRes.status}`);
  }

  const customFieldOrder = [];
  const seenCf = new Set();
  for (const s of projRes.json?.data?.custom_field_settings || []) {
    const cfName = String(s?.custom_field?.name || "").trim();
    if (cfName && !seenCf.has(cfName)) {
      seenCf.add(cfName);
      customFieldOrder.push(cfName);
    }
  }

  const tasks = [];
  let offset = null;
  const optFields =
    "gid,name,completed,completed_at,created_at,modified_at,start_on,due_on,assignee.name,memberships.project.gid,memberships.section.name,tags.name,custom_fields.name,custom_fields.resource_subtype,custom_fields.display_value,custom_fields.number_value,custom_fields.date_value";
  for (let page = 0; page < 50; page++) {
    const url = new URL(`https://app.asana.com/api/1.0/projects/${encodeURIComponent(projectGid)}/tasks`);
    url.searchParams.set("limit", "100");
    url.searchParams.set("opt_fields", optFields);
    if (offset) url.searchParams.set("offset", offset);

    const res = await fetchConnectorWithRetry_(
      url.toString(),
      { method: "GET", headers },
      { label: "Asana Project Tasks", fetchImpl, sleepImpl: sleeper }
    );
    if (!res.ok) {
      throw new Error(`Asana tasks error: ${res.json?.errors?.[0]?.message || res.text || res.status}`);
    }
    const batch = Array.isArray(res.json?.data) ? res.json.data : [];
    tasks.push(...batch);
    const nextOffset = res.json?.next_page?.offset || null;
    if (nextOffset) {
      offset = nextOffset;
      await sleeper(150);
    } else {
      break;
    }
  }

  if (tasks.length === 0) {
    return {
      toolLabel: "Asana",
      incomingCount: 0,
      emptyMessage: true,
      headers: [],
      rows: [],
      idColIdx: 0,
      textColsSet: new Set([0]),
    };
  }

  for (const t of tasks) {
    for (const cf of t?.custom_fields || []) {
      const cfName = String(cf?.name || "").trim();
      if (cfName && !seenCf.has(cfName)) {
        seenCf.add(cfName);
        customFieldOrder.push(cfName);
      }
    }
  }

  const staticHeaders = [
    "Task ID",
    "Task Name",
    "Section (Stage)",
    "Assignee",
    "Start Date",
    "Due Date",
    "Completed",
    "Tags",
    "Created At",
    "Modified At",
  ];
  const allHeaders = [...staticHeaders, ...customFieldOrder];

  const rawRows = tasks.map((t) => {
    const memberships = Array.isArray(t?.memberships) ? t.memberships : [];
    const projMembership = memberships.find((m) => String(m?.project?.gid || "") === projectGid) || memberships[0] || null;
    const sectionName = String(projMembership?.section?.name || "");
    const tagsStr = Array.isArray(t?.tags) ? t.tags.map((tg) => tg?.name || "").filter(Boolean).join(", ") : "";

    const cfValues = Object.create(null);
    for (const cf of t?.custom_fields || []) {
      const cfName = String(cf?.name || "").trim();
      if (!cfName || cfName === "__proto__" || cfName === "constructor" || cfName === "prototype") continue;
      if (cf?.resource_subtype === "number" && typeof cf?.number_value === "number") {
        cfValues[cfName] = cf.number_value;
      } else if (cf?.resource_subtype === "date" && cf?.date_value) {
        const dv = cf.date_value.date || cf.date_value.date_time || (typeof cf.date_value === "string" ? cf.date_value : "");
        cfValues[cfName] = dv
          ? (/^\d{4}-\d{2}-\d{2}$/.test(dv) ? formatEnGbDateOnly_(dv, timeZone) : formatEnGbDateTime_(dv, timeZone)) || String(dv)
          : (cf?.display_value != null ? String(cf.display_value) : "");
      } else if (cf?.display_value !== null && cf?.display_value !== undefined) {
        cfValues[cfName] = String(cf.display_value);
      } else {
        cfValues[cfName] = "";
      }
    }

    return [
      String(t?.gid || ""),
      String(t?.name || ""),
      sectionName,
      String(t?.assignee?.name || ""),
      t?.start_on ? formatEnGbDateOnly_(t.start_on, timeZone) || t.start_on : "",
      t?.due_on ? formatEnGbDateOnly_(t.due_on, timeZone) || t.due_on : "",
      t?.completed ? "Yes" : "No",
      tagsStr,
      t?.created_at ? formatEnGbDateTime_(t.created_at, timeZone) : "",
      t?.modified_at ? formatEnGbDateTime_(t.modified_at, timeZone) : "",
      ...customFieldOrder.map((cfName) => cfValues[cfName] ?? ""),
    ];
  });

  const safeHeaders = sanitizeSheetMatrix_([allHeaders])[0];
  const safeRows = sanitizeSheetMatrix_(rawRows);
  return {
    toolLabel: "Asana",
    incomingCount: safeRows.length,
    headers: safeHeaders,
    rows: safeRows,
    idColIdx: 0,
    textColsSet: buildTextColsSet_(safeHeaders, [0]),
  };
}

// ============================================================================
// 7. LIGHTWEIGHT PREFLIGHT FINGERPRINTING (FAIL-OPEN)
// ============================================================================

export async function probeExpandedCrmFingerprint_({
  toolKey,
  accessToken,
  tokenMetadata = /** @type {Record<string, any>} */ ({}),
  crmConn = /** @type {Record<string, any>} */ ({}),
  fetchJsonFn,
}) {
  if (toolKey === "zoho") {
    const safeApiDomain = assertValidZohoApiDomain(tokenMetadata?.apiDomain || "");
    const cleanToken = String(accessToken || "").replace(/^(?:Zoho-oauthtoken|Bearer)\s+/i, "");
    const headers = { Authorization: `Zoho-oauthtoken ${cleanToken}`, Accept: "application/json" };
    const [topRes, countRes] = await Promise.all([
      fetchJsonFn(`${safeApiDomain}/crm/v7/Deals?fields=id,Modified_Time&sort_by=Modified_Time&sort_order=desc&per_page=1`, {
        method: "GET",
        headers,
      }),
      fetchJsonFn(`${safeApiDomain}/crm/v7/Deals/actions/count`, {
        method: "GET",
        headers,
      }).catch(() => ({ ok: false, status: 0, data: null })),
    ]);
    if (topRes.status === 204) {
      return { ok: true, tool: "Zoho CRM", isSpreadsheetSource: false, fingerprint: "zoho:count=0:top=none" };
    }
    if (!topRes.ok || !topRes.data) {
      return { ok: false, reason: `zoho_http_${topRes.status}` };
    }
    const top = Array.isArray(topRes.data.data) ? topRes.data.data[0] : null;
    const countVal = countRes.ok ? (countRes.data?.count ?? "na") : "na";
    const pipeFilter = String(crmConn?.zohoPipelineName || "").trim();
    return {
      ok: true,
      tool: "Zoho CRM",
      isSpreadsheetSource: false,
      fingerprint: pipeFilter
        ? `zoho:pipe=${pipeFilter}:count=${countVal}:top=${top?.id || "none"}:${top?.Modified_Time || ""}`
        : `zoho:count=${countVal}:top=${top?.id || "none"}:${top?.Modified_Time || ""}`,
    };
  }

  if (toolKey === "notion") {
    const dbId = extractNotionDatabaseId(crmConn?.notionDatabaseId || "");
    if (!dbId) return { ok: false, reason: "notion_missing_db_id" };
    const cleanToken = String(accessToken || "").startsWith("Bearer ") ? accessToken : `Bearer ${accessToken}`;
    const res = await fetchJsonFn(`https://api.notion.com/v1/databases/${encodeURIComponent(dbId)}/query`, {
      method: "POST",
      headers: {
        Authorization: cleanToken,
        "Content-Type": "application/json",
        "Notion-Version": NOTION_API_VERSION,
      },
      body: JSON.stringify({ page_size: 100 }),
    });
    if (!res.ok || !res.data) {
      return { ok: false, reason: `notion_http_${res.status}` };
    }
    if (res.data.has_more === true) {
      return { ok: false, reason: "notion_multipage_db" };
    }
    const sig = (Array.isArray(res.data.results) ? res.data.results : [])
      .filter((p) => p && !p.archived && !p.in_trash)
      .map((p) => `${p.id}@${p.last_edited_time || ""}`)
      .sort()
      .join(",");
    return {
      ok: true,
      tool: "Notion",
      isSpreadsheetSource: false,
      fingerprint: `notion:db=${dbId}:h=${sha256Short_(sig)}`,
    };
  }

  if (toolKey === "attio") {
    const listId = assertValidAttioIdentifier(crmConn?.attioListId || "");
    const cleanToken = String(accessToken || "").startsWith("Bearer ") ? accessToken : `Bearer ${accessToken}`;
    const endpoint = listId
      ? `https://api.attio.com/v2/lists/${encodeURIComponent(listId)}/entries/query`
      : "https://api.attio.com/v2/objects/deals/records/query";
    const res = await fetchJsonFn(endpoint, {
      method: "POST",
      headers: {
        Authorization: cleanToken,
        "Content-Type": "application/json",
        Accept: "application/json",
      },
      body: JSON.stringify({ limit: 500, offset: 0 }),
    });
    if (!res.ok || !Array.isArray(res.data?.data)) {
      return { ok: false, reason: `attio_http_${res.status}` };
    }
    if (res.data.data.length >= 500) {
      return { ok: false, reason: "attio_multipage" };
    }
    return {
      ok: true,
      tool: "Attio",
      isSpreadsheetSource: false,
      fingerprint: `attio:target=${listId || "deals"}:n=${res.data.data.length}:h=${sha256Short_(JSON.stringify(res.data.data))}`,
    };
  }

  if (toolKey === "airtable") {
    const { baseId, tableId } = parseAirtableSourceConfig({
      baseIdInput: crmConn?.airtableBaseId || "",
      tableIdInput: crmConn?.airtableTableId || "",
    });
    if (!baseId || !tableId) return { ok: false, reason: "airtable_missing_ids" };
    const cleanToken = String(accessToken || "").startsWith("Bearer ") ? accessToken : `Bearer ${accessToken}`;
    const res = await fetchJsonFn(
      `https://api.airtable.com/v0/${encodeURIComponent(baseId)}/${encodeURIComponent(tableId)}?pageSize=100`,
      {
        method: "GET",
        headers: { Authorization: cleanToken, Accept: "application/json" },
      }
    );
    if (!res.ok || !Array.isArray(res.data?.records)) {
      return { ok: false, reason: `airtable_http_${res.status}` };
    }
    if (res.data.offset) {
      return { ok: false, reason: "airtable_multipage" };
    }
    return {
      ok: true,
      tool: "Airtable",
      isSpreadsheetSource: false,
      fingerprint: `airtable:${baseId}:${tableId}:n=${res.data.records.length}:h=${sha256Short_(JSON.stringify(res.data.records))}`,
    };
  }

  if (toolKey === "asana") {
    const projectGid = extractAsanaProjectGid(crmConn?.asanaProjectGid || "");
    if (!projectGid) return { ok: false, reason: "asana_missing_project_gid" };
    const cleanToken = String(accessToken || "").startsWith("Bearer ") ? accessToken : `Bearer ${accessToken}`;
    const res = await fetchJsonFn(
      `https://app.asana.com/api/1.0/projects/${encodeURIComponent(projectGid)}/tasks?limit=100&opt_fields=gid,modified_at`,
      {
        method: "GET",
        headers: { Authorization: cleanToken, Accept: "application/json" },
      }
    );
    if (!res.ok || !Array.isArray(res.data?.data)) {
      return { ok: false, reason: `asana_http_${res.status}` };
    }
    if (res.data.next_page) {
      return { ok: false, reason: "asana_multipage_project" };
    }
    const sig = res.data.data
      .map((t) => `${t.gid}@${t.modified_at || ""}`)
      .sort()
      .join(",");
    return {
      ok: true,
      tool: "Asana",
      isSpreadsheetSource: false,
      fingerprint: `asana:proj=${projectGid}:h=${sha256Short_(sig)}`,
    };
  }

  return { ok: false, reason: `unhandled_tool_${toolKey}` };
}
