/**
 * ============================================================================
 * UNIFIED CRM SOURCE / PIPELINE PICKER SERVICE
 * ============================================================================
 * Server-only discovery, validation, persistence, and OAuth-callback gating
 * for all 11 non-spreadsheet OAuth CRM integrations in Pulse:
 *   - Container-required (5): monday, clickup, asana, airtable, notion
 *   - Pipeline-filter / default-all (6): attio, hubspot, pipedrive, close,
 *     capsule, zoho
 *
 * Security invariants (AGENTS.md Rule 15):
 *   - Strictly server-only (`typeof window !== "undefined"` throws).
 *   - Every outbound `fetch()` sets `redirect: "manual"` and rejects 3xx.
 *   - Strict ID validation prevents GraphQL/URL/path injection and SSRF.
 *   - Preserves zero-disruption compatibility for existing live tenants.
 * ============================================================================
 */

import { resolveBrokerTokenInProcess } from "./brokerTokenService.js";
import { getIntegrationTokens, saveIntegrationTokens, invalidateIntegrationsCache, INTEGRATIONS_STATUS_CACHE_KEY } from "./vaultService.js";
import { loadTenantKeyInfo, upsertTenantKeyInfo, invalidateTenantKeyInfoCache } from "./tenantKeyInfoService.js";
import { getSupabaseAdmin, isSupabaseControlPlaneActive } from "./supabaseClient.js";
import { redisClient, ensureRedisConnected } from "./redisClient.js";
import { unwrapSheetId } from "./sheetTokenService.js";
import { assertValidMondayBoardId } from "./nativeConnectorUtils.js";
import {
  assertValidAttioIdentifier,
  extractNotionDatabaseId,
  parseAirtableSourceConfig,
  extractAsanaProjectGid,
} from "./nativeCrmConnectorsExpanded.js";
import { assertValidZohoApiDomain } from "./zohoService.js";
import { NOTION_API_VERSION } from "./notionService.js";
import { sanitizeFormulaInput, mapWithConcurrency } from "../utils/helpers.js";
import { notifyStaffOnClientConnection } from "./connectionNotifier.js";

if (typeof window !== "undefined") {
  throw new Error("SECURITY VIOLATION: services/crmSourcePickerService.js must never run in browser code.");
}

export const CRM_PICKER_TOOLS = Object.freeze([
  "monday",
  "clickup",
  "asana",
  "airtable",
  "notion",
  "attio",
  "hubspot",
  "pipedrive",
  "close",
  "capsule",
  "zoho",
]);

export const CRM_PICKER_TOOL_SET = new Set(CRM_PICKER_TOOLS);

export const CONTAINER_REQUIRED_CRM_TOOLS = new Set([
  "monday",
  "clickup",
  "asana",
  "airtable",
  "notion",
]);

const CLICKUP_ID_RE = /^[A-Za-z0-9_-]{1,64}$/;
const PIPELINE_ID_RE = /^[A-Za-z0-9_:-]{1,128}$/;
const ZOHO_PIPELINE_RE = /^[^\r\n\0]{1,160}$/;

/**
 * Normalizes and checks whether a tool key uses the unified CRM source picker.
 */
export function isCrmPickerTool(toolKey) {
  const clean = String(toolKey || "").trim().toLowerCase();
  return CRM_PICKER_TOOL_SET.has(clean);
}

/**
 * Strips control characters and caps length for stored display names.
 */
function sanitizeDisplayName_(raw, maxLen = 160) {
  return String(raw ?? "")
    .replace(/[\r\n\t\0]/g, " ")
    .replace(/\s+/g, " ")
    .trim()
    .slice(0, maxLen);
}

function normalizeSetupKey_(clientName) {
  return String(clientName || "")
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9_-]/g, "_");
}

/**
 * Determines whether a CRM integration has a linked container/source selection.
 * - Container-required CRMs (monday, clickup, asana, airtable, notion) MUST
 *   have their container ID(s) stored in `crm_connection_config` or Vault `metadata`.
 * - Default-all / pipeline-filter CRMs (attio, hubspot, pipedrive, close,
 *   capsule, zoho) remain `true` for existing live clients and only return
 *   `false` when `metadata.awaitingSourceSelection === true`.
 */
export function hasLinkedCrmSourceConfig({
  toolKey = "",
  crmConn = /** @type {Record<string, any>} */ ({}),
  metadata = /** @type {Record<string, any>} */ ({}),
} = {}) {
  const clean = String(toolKey || "").trim().toLowerCase();
  const c = crmConn && typeof crmConn === "object" ? crmConn : {};
  const m = metadata && typeof metadata === "object" ? metadata : {};

  switch (clean) {
    case "monday":
      return Boolean(String(c.mondayBoardId || m.mondayBoardId || "").trim());
    case "clickup":
      return Boolean(
        String(c.clickUpListId || c.clickUpViewId || m.clickUpListId || m.clickUpViewId || "").trim()
      );
    case "asana":
      return Boolean(String(c.asanaProjectGid || m.asanaProjectGid || "").trim());
    case "airtable": {
      const rawBase = String(c.airtableBaseId || m.airtableBaseId || "").trim();
      const rawTable = String(c.airtableTableId || m.airtableTableId || "").trim();
      if (!rawBase) return false;
      try {
        const parsed = parseAirtableSourceConfig({ baseIdInput: rawBase, tableIdInput: rawTable });
        return Boolean(parsed.baseId && parsed.tableId);
      } catch {
        return Boolean(rawBase && rawTable);
      }
    }
    case "notion":
      return Boolean(String(c.notionDatabaseId || m.notionDatabaseId || "").trim());
    case "attio":
    case "hubspot":
    case "pipedrive":
    case "close":
    case "capsule":
    case "zoho":
      return m.awaitingSourceSelection === true ? false : true;
    default:
      return true;
  }
}

/**
 * Returns a concise human-readable label describing the active CRM source or pipeline.
 */
export function describeConfiguredCrmSource({
  toolKey = "",
  crmConn = /** @type {Record<string, any>} */ ({}),
  metadata = /** @type {Record<string, any>} */ ({}),
} = {}) {
  const clean = String(toolKey || "").trim().toLowerCase();
  const c = crmConn && typeof crmConn === "object" ? crmConn : {};
  const m = metadata && typeof metadata === "object" ? metadata : {};

  switch (clean) {
    case "monday": {
      const id = String(c.mondayBoardId || m.mondayBoardId || "").trim();
      const name = sanitizeDisplayName_(c.mondayBoardName || m.mondayBoardName || "");
      if (!id) return "";
      return name ? `Board: ${name}` : `Board ID: ${id}`;
    }
    case "clickup": {
      const listId = String(c.clickUpListId || m.clickUpListId || "").trim();
      const listName = sanitizeDisplayName_(c.clickUpListName || m.clickUpListName || "");
      const viewId = String(c.clickUpViewId || m.clickUpViewId || "").trim();
      const viewName = sanitizeDisplayName_(c.clickUpViewName || m.clickUpViewName || "");
      if (!listId && !viewId) return "";
      const listPart = listName ? `List: ${listName}` : listId ? `List ID: ${listId}` : "";
      const viewPart = viewName ? `View: ${viewName}` : viewId ? `View ID: ${viewId}` : "All tasks";
      if (listPart) return `${listPart} · ${viewPart}`;
      return viewPart;
    }
    case "asana": {
      const gid = String(c.asanaProjectGid || m.asanaProjectGid || "").trim();
      const name = sanitizeDisplayName_(c.asanaProjectName || m.asanaProjectName || "");
      if (!gid) return "";
      return name ? `Project: ${name}` : `Project GID: ${gid}`;
    }
    case "airtable": {
      const baseId = String(c.airtableBaseId || m.airtableBaseId || "").trim();
      const baseName = sanitizeDisplayName_(c.airtableBaseName || m.airtableBaseName || "");
      const tableId = String(c.airtableTableId || m.airtableTableId || "").trim();
      const tableName = sanitizeDisplayName_(c.airtableTableName || m.airtableTableName || "");
      if (!baseId || !tableId) return "";
      return `${baseName || baseId} / ${tableName || tableId}`;
    }
    case "notion": {
      const dbId = String(c.notionDatabaseId || m.notionDatabaseId || "").trim();
      const dbName = sanitizeDisplayName_(c.notionDatabaseName || m.notionDatabaseName || "");
      if (!dbId) return "";
      return dbName ? `Database: ${dbName}` : `Database: ${dbId.slice(0, 8)}...`;
    }
    case "attio": {
      const listId = String(c.attioListId || m.attioListId || "").trim();
      const listName = sanitizeDisplayName_(c.attioListName || m.attioListName || "");
      if (!listId) return "Standard deals object";
      return `List: ${listName || listId}`;
    }
    case "hubspot": {
      const pId = String(c.hubspotPipelineId || m.hubspotPipelineId || "").trim();
      const pName = sanitizeDisplayName_(c.hubspotPipelineName || m.hubspotPipelineName || "");
      if (!pId) return "All deal pipelines";
      return `Pipeline: ${pName || pId}`;
    }
    case "pipedrive": {
      const pId = String(c.pipedrivePipelineId || m.pipedrivePipelineId || "").trim();
      const pName = sanitizeDisplayName_(c.pipedrivePipelineName || m.pipedrivePipelineName || "");
      if (!pId) return "All pipelines";
      return `Pipeline: ${pName || pId}`;
    }
    case "close": {
      const pId = String(c.closePipelineId || m.closePipelineId || "").trim();
      const pName = sanitizeDisplayName_(c.closePipelineName || m.closePipelineName || "");
      if (!pId) return "All pipelines";
      return `Pipeline: ${pName || pId}`;
    }
    case "capsule": {
      const pId = String(c.capsulePipelineId || m.capsulePipelineId || "").trim();
      const pName = sanitizeDisplayName_(c.capsulePipelineName || m.capsulePipelineName || "");
      if (!pId) return "All pipelines";
      return `Pipeline: ${pName || pId}`;
    }
    case "zoho": {
      const pName = sanitizeDisplayName_(c.zohoPipelineName || m.zohoPipelineName || "");
      const pLabel = sanitizeDisplayName_(c.zohoPipelineLabel || m.zohoPipelineLabel || "");
      if (!pName) return "All deal pipelines";
      if (pName.startsWith("layout:")) return `Layout: ${pLabel || pName.slice(7)}`;
      return `Pipeline: ${pLabel || pName}`;
    }
    default:
      return "";
  }
}

/**
 * Shared OAuth callback helper for all 11 picker-enabled CRM tools.
 * Preserves existing Vault metadata on reconnects and determines whether the
 * post-OAuth source picker modal should open immediately.
 */
export async function prepareCrmOAuthCallbackMetadata({
  clientKey,
  masterSheetId = "",
  tool,
  initiatorEmail = "",
  newMetadata = /** @type {Record<string, any>} */ ({}),
}) {
  const cleanTool = String(tool || "").trim().toLowerCase();
  const unwrappedMaster = masterSheetId ? unwrapSheetId(masterSheetId) : "";
  const effectiveMasterSheetId =
    unwrappedMaster && unwrappedMaster !== "__INVALID_WS_TOKEN__" && unwrappedMaster !== "__RAW_SHEET_ID_FORBIDDEN__"
      ? unwrappedMaster
      : "";
  const [existingGrant, tki] = await Promise.all([
    getIntegrationTokens({ clientKey, masterSheetId: effectiveMasterSheetId, tool: cleanTool }).catch(() => null),
    loadTenantKeyInfo(clientKey).catch(() => null),
  ]);

  const prevMeta = existingGrant?.metadata && typeof existingGrant.metadata === "object" ? existingGrant.metadata : {};
  const crmConn = tki?.crm_connection_config && typeof tki.crm_connection_config === "object" ? tki.crm_connection_config : {};
  const isContainerRequired = CONTAINER_REQUIRED_CRM_TOOLS.has(cleanTool);

  const alreadyConfigured = isContainerRequired
    ? hasLinkedCrmSourceConfig({ toolKey: cleanTool, crmConn, metadata: prevMeta })
    : Boolean(existingGrant?.tokens?.accessToken && prevMeta.awaitingSourceSelection !== true);

  const cleanInitiator = String(initiatorEmail || "").trim().toLowerCase();
  const merged = {
    ...prevMeta,
    ...(newMetadata && typeof newMetadata === "object" ? newMetadata : {}),
    ...(cleanInitiator ? { authorizedByPulseEmail: cleanInitiator } : {}),
    awaitingSourceSelection: !alreadyConfigured,
  };

  if (alreadyConfigured) {
    const summary = describeConfiguredCrmSource({ toolKey: cleanTool, crmConn, metadata: merged });
    if (summary) merged.sourceSummary = summary;
  }

  return {
    metadata: merged,
    openPicker: !alreadyConfigured,
  };
}

/**
 * Safe outbound JSON fetcher that enforces `redirect: "manual"` and rejects 3xx redirects.
 */
async function fetchJsonNoRedirect_(url, options = {}, label = "CRM API", fetchImpl = fetch) {
  const reqOpts = { ...options, redirect: /** @type {RequestRedirect} */ ("manual") };
  const res = fetchImpl === fetch ? await fetch(url, reqOpts) : await fetchImpl(url, reqOpts);
  if (res.status >= 300 && res.status < 400) {
    throw new Error(`${label} returned an unexpected redirect.`);
  }
  const text = await res.text().catch(() => "");
  let json = null;
  if (text) {
    try {
      json = JSON.parse(text);
    } catch {
      json = null;
    }
  }
  return { ok: res.ok, status: res.status, json, text };
}

function getCurrentSelectionForTool_(tool, crmConn = /** @type {Record<string, any>} */ ({}), meta = /** @type {Record<string, any>} */ ({})) {
  switch (tool) {
    case "monday":
      return {
        primaryId: String(crmConn.mondayBoardId || meta.mondayBoardId || "").trim(),
        primaryName: sanitizeDisplayName_(crmConn.mondayBoardName || meta.mondayBoardName || ""),
        secondaryId: "",
        secondaryName: "",
      };
    case "clickup":
      return {
        primaryId: String(crmConn.clickUpListId || meta.clickUpListId || "").trim(),
        primaryName: sanitizeDisplayName_(crmConn.clickUpListName || meta.clickUpListName || ""),
        secondaryId: String(crmConn.clickUpViewId || meta.clickUpViewId || "").trim(),
        secondaryName: sanitizeDisplayName_(crmConn.clickUpViewName || meta.clickUpViewName || ""),
      };
    case "asana":
      return {
        primaryId: String(crmConn.asanaProjectGid || meta.asanaProjectGid || "").trim(),
        primaryName: sanitizeDisplayName_(crmConn.asanaProjectName || meta.asanaProjectName || ""),
        secondaryId: "",
        secondaryName: "",
      };
    case "airtable":
      return {
        primaryId: String(crmConn.airtableBaseId || meta.airtableBaseId || "").trim(),
        primaryName: sanitizeDisplayName_(crmConn.airtableBaseName || meta.airtableBaseName || ""),
        secondaryId: String(crmConn.airtableTableId || meta.airtableTableId || "").trim(),
        secondaryName: sanitizeDisplayName_(crmConn.airtableTableName || meta.airtableTableName || ""),
      };
    case "notion":
      return {
        primaryId: String(crmConn.notionDatabaseId || meta.notionDatabaseId || "").trim(),
        primaryName: sanitizeDisplayName_(crmConn.notionDatabaseName || meta.notionDatabaseName || ""),
        secondaryId: "",
        secondaryName: "",
      };
    case "attio":
      return {
        primaryId: String(crmConn.attioListId || meta.attioListId || "").trim(),
        primaryName: sanitizeDisplayName_(crmConn.attioListName || meta.attioListName || ""),
        secondaryId: "",
        secondaryName: "",
      };
    case "hubspot":
      return {
        primaryId: String(crmConn.hubspotPipelineId || meta.hubspotPipelineId || "").trim(),
        primaryName: sanitizeDisplayName_(crmConn.hubspotPipelineName || meta.hubspotPipelineName || ""),
        secondaryId: "",
        secondaryName: "",
      };
    case "pipedrive":
      return {
        primaryId: String(crmConn.pipedrivePipelineId || meta.pipedrivePipelineId || "").trim(),
        primaryName: sanitizeDisplayName_(crmConn.pipedrivePipelineName || meta.pipedrivePipelineName || ""),
        secondaryId: "",
        secondaryName: "",
      };
    case "close":
      return {
        primaryId: String(crmConn.closePipelineId || meta.closePipelineId || "").trim(),
        primaryName: sanitizeDisplayName_(crmConn.closePipelineName || meta.closePipelineName || ""),
        secondaryId: "",
        secondaryName: "",
      };
    case "capsule":
      return {
        primaryId: String(crmConn.capsulePipelineId || meta.capsulePipelineId || "").trim(),
        primaryName: sanitizeDisplayName_(crmConn.capsulePipelineName || meta.capsulePipelineName || ""),
        secondaryId: "",
        secondaryName: "",
      };
    case "zoho":
      return {
        primaryId: String(crmConn.zohoPipelineName || meta.zohoPipelineName || "").trim(),
        primaryName: sanitizeDisplayName_(
          crmConn.zohoPipelineLabel || meta.zohoPipelineLabel || crmConn.zohoPipelineName || meta.zohoPipelineName || ""
        ),
        secondaryId: "",
        secondaryName: "",
      };
    default:
      return { primaryId: "", primaryName: "", secondaryId: "", secondaryName: "" };
  }
}

async function fetchClickUpViews_(accessToken, listId, fetchImpl) {
  const cleanListId = String(listId || "").trim();
  if (!CLICKUP_ID_RE.test(cleanListId)) {
    throw new Error("Invalid ClickUp list ID.");
  }
  const cleanToken = String(accessToken || "").replace(/^Bearer\s+/i, "");
  const res = await fetchJsonNoRedirect_(
    `https://api.clickup.com/api/v2/list/${encodeURIComponent(cleanListId)}/view`,
    { headers: { Authorization: cleanToken, Accept: "application/json" } },
    "ClickUp views",
    fetchImpl
  );
  if (!res.ok) {
    throw new Error(res.json?.err || res.json?.error || `Failed to load ClickUp views (HTTP ${res.status}).`);
  }
  const views = Array.isArray(res.json?.views) ? res.json.views : [];
  return [
    { id: "", name: "All tasks in list (default)", subtitle: "Syncs every task in the selected list" },
    ...views.map((v) => ({
      id: String(v?.id || ""),
      name: String(v?.name || v?.id || "Untitled view"),
      subtitle: v?.type ? `${String(v.type)} view` : "",
    })),
  ].filter((v) => v.id === "" || v.name);
}

async function fetchAirtableTables_(accessToken, baseId, fetchImpl) {
  const { baseId: safeBaseId } = parseAirtableSourceConfig({ baseIdInput: baseId });
  if (!safeBaseId) {
    throw new Error("Invalid Airtable base ID.");
  }
  const res = await fetchJsonNoRedirect_(
    `https://api.airtable.com/v0/meta/bases/${encodeURIComponent(safeBaseId)}/tables`,
    { headers: { Authorization: `Bearer ${accessToken}`, Accept: "application/json" } },
    "Airtable tables",
    fetchImpl
  );
  if (!res.ok) {
    throw new Error(res.json?.error?.message || res.json?.error || `Failed to load Airtable tables (HTTP ${res.status}).`);
  }
  const tables = Array.isArray(res.json?.tables) ? res.json.tables : [];
  return tables.map((t) => ({
    id: String(t?.id || ""),
    name: String(t?.name || t?.id || "Untitled table"),
    subtitle: Array.isArray(t?.fields) ? `${t.fields.length} fields` : "",
  }));
}

/**
 * Lists live boards, lists, projects, databases, bases/tables, or pipelines
 * from the authenticated CRM provider for a client.
 */
export async function listCrmSourcesForClient({
  clientId = "",
  clientName,
  masterSheetId = "",
  tool,
  parentId = "",
  fetchImpl = fetch,
}) {
  const cleanTool = String(tool || "").trim().toLowerCase();
  if (!isCrmPickerTool(cleanTool)) {
    return { ok: false, status: 400, error: `Unsupported CRM tool: ${cleanTool || "unknown"}` };
  }

  const cleanMasterSheetId = masterSheetId ? unwrapSheetId(masterSheetId) : "";
  const effectiveMasterSheetId =
    cleanMasterSheetId && cleanMasterSheetId !== "__INVALID_WS_TOKEN__" && cleanMasterSheetId !== "__RAW_SHEET_ID_FORBIDDEN__"
      ? cleanMasterSheetId
      : "";

  const brokerRes = await resolveBrokerTokenInProcess({ clientName, masterSheetId: effectiveMasterSheetId }, cleanTool);
  if (!brokerRes || brokerRes.status !== 200 || !brokerRes.body?.accessToken) {
    return {
      ok: false,
      status: brokerRes?.status || 400,
      reconnectRequired: Boolean(brokerRes?.body?.reconnectRequired),
      error: brokerRes?.body?.error || `No active ${cleanTool} connection found.`,
    };
  }

  const accessToken = brokerRes.body.accessToken;
  const [tki, grant] = await Promise.all([
    loadTenantKeyInfo(clientId || clientName).catch(() => null),
    getIntegrationTokens({ clientKey: clientName, masterSheetId: effectiveMasterSheetId, tool: cleanTool }).catch(() => null),
  ]);
  const crmConn = tki?.crm_connection_config && typeof tki.crm_connection_config === "object" ? tki.crm_connection_config : {};
  const meta = grant?.metadata && typeof grant.metadata === "object" ? grant.metadata : {};
  const currentSelection = getCurrentSelectionForTool_(cleanTool, crmConn, meta);
  const cleanParent = String(parentId || "").trim();

  // Fast cascading secondary-item fetches
  if (cleanParent && cleanTool === "clickup") {
    const secondaryItems = await fetchClickUpViews_(accessToken, cleanParent, fetchImpl);
    return { ok: true, tool: cleanTool, secondaryItems, currentSelection };
  }
  if (cleanParent && cleanTool === "airtable") {
    const secondaryItems = await fetchAirtableTables_(accessToken, cleanParent, fetchImpl);
    return { ok: true, tool: cleanTool, secondaryItems, currentSelection };
  }

  switch (cleanTool) {
    case "monday": {
      const res = await fetchJsonNoRedirect_(
        "https://api.monday.com/v2",
        {
          method: "POST",
          headers: { Authorization: accessToken, "Content-Type": "application/json" },
          body: JSON.stringify({
            query: "query { boards (limit: 100, state: active) { id name board_kind workspace { name } } }",
          }),
        },
        "Monday.com boards",
        fetchImpl
      );
      if (res.json?.errors) {
        throw new Error(`Monday.com error: ${res.json.errors[0]?.message || "Could not load boards."}`);
      }
      if (!res.ok) {
        throw new Error(`Failed to load Monday.com boards (HTTP ${res.status}).`);
      }
      const boards = Array.isArray(res.json?.data?.boards) ? res.json.data.boards : [];
      const items = boards.map((b) => ({
        id: String(b?.id || ""),
        name: String(b?.name || b?.id || "Untitled board"),
        group: String(b?.workspace?.name || "Main workspace"),
        subtitle: b?.board_kind ? String(b.board_kind).replace(/_/g, " ") : "",
      }));
      return {
        ok: true,
        tool: cleanTool,
        required: true,
        hasSecondary: false,
        secondaryRequired: false,
        primaryLabel: "Monday.com board",
        secondaryLabel: "",
        items,
        secondaryItems: [],
        currentSelection,
        emptyHint: "No active Monday.com boards were found for this account. Ensure the authorised user can access your pipeline board.",
      };
    }

    case "clickup": {
      const cleanToken = String(accessToken || "").replace(/^Bearer\s+/i, "");
      const headers = { Authorization: cleanToken, Accept: "application/json" };
      const teamsRes = await fetchJsonNoRedirect_(
        "https://api.clickup.com/api/v2/team",
        { headers },
        "ClickUp workspaces",
        fetchImpl
      );
      if (!teamsRes.ok) {
        throw new Error(teamsRes.json?.err || teamsRes.json?.error || `Failed to load ClickUp workspaces (HTTP ${teamsRes.status}).`);
      }
      const teams = (Array.isArray(teamsRes.json?.teams) ? teamsRes.json.teams : []).slice(0, 5);
      const spaces = [];
      await mapWithConcurrency(teams, 3, async (team) => {
        const spRes = await fetchJsonNoRedirect_(
          `https://api.clickup.com/api/v2/team/${encodeURIComponent(String(team.id))}/space?archived=false`,
          { headers },
          "ClickUp spaces",
          fetchImpl
        );
        if (spRes.ok && Array.isArray(spRes.json?.spaces)) {
          for (const sp of spRes.json.spaces) {
            spaces.push({ ...sp, teamName: team.name || "" });
          }
        }
      });

      const items = [];
      await mapWithConcurrency(spaces, 4, async (sp) => {
        const spaceName = String(sp?.name || "Space");
        const [foldersRes, listsRes] = await Promise.all([
          fetchJsonNoRedirect_(
            `https://api.clickup.com/api/v2/space/${encodeURIComponent(String(sp.id))}/folder?archived=false`,
            { headers },
            "ClickUp folders",
            fetchImpl
          ).catch(() => ({ ok: false, json: null })),
          fetchJsonNoRedirect_(
            `https://api.clickup.com/api/v2/space/${encodeURIComponent(String(sp.id))}/list?archived=false`,
            { headers },
            "ClickUp lists",
            fetchImpl
          ).catch(() => ({ ok: false, json: null })),
        ]);

        if (foldersRes.ok && Array.isArray(foldersRes.json?.folders)) {
          for (const folder of foldersRes.json.folders) {
            const folderName = String(folder?.name || "");
            for (const list of Array.isArray(folder?.lists) ? folder.lists : []) {
              items.push({
                id: String(list?.id || ""),
                name: String(list?.name || list?.id || "Untitled list"),
                group: folderName ? `${spaceName} / ${folderName}` : spaceName,
                subtitle: typeof list?.task_count === "number" ? `${list.task_count} tasks` : "",
              });
            }
          }
        }
        if (listsRes.ok && Array.isArray(listsRes.json?.lists)) {
          for (const list of listsRes.json.lists) {
            items.push({
              id: String(list?.id || ""),
              name: String(list?.name || list?.id || "Untitled list"),
              group: spaceName,
              subtitle: typeof list?.task_count === "number" ? `${list.task_count} tasks` : "",
            });
          }
        }
      });

      const preselectListId = currentSelection.primaryId || (items.length === 1 ? items[0].id : "");
      let secondaryItems = [];
      if (preselectListId && CLICKUP_ID_RE.test(preselectListId)) {
        secondaryItems = await fetchClickUpViews_(accessToken, preselectListId, fetchImpl).catch(() => [
          { id: "", name: "All tasks in list (default)", subtitle: "Syncs every task in the selected list" },
        ]);
      }

      return {
        ok: true,
        tool: cleanTool,
        required: true,
        hasSecondary: true,
        secondaryRequired: false,
        primaryLabel: "ClickUp list",
        secondaryLabel: "ClickUp view (optional)",
        items,
        secondaryItems,
        currentSelection,
        emptyHint: "No ClickUp lists were found in the authorised workspace. Check that your ClickUp user has access to the pipeline space.",
      };
    }

    case "asana": {
      const headers = { Authorization: `Bearer ${accessToken}`, Accept: "application/json" };
      const wsRes = await fetchJsonNoRedirect_(
        "https://app.asana.com/api/1.0/workspaces?opt_fields=gid,name",
        { headers },
        "Asana workspaces",
        fetchImpl
      );
      if (!wsRes.ok) {
        throw new Error(wsRes.json?.errors?.[0]?.message || `Failed to load Asana workspaces (HTTP ${wsRes.status}).`);
      }
      const workspaces = (Array.isArray(wsRes.json?.data) ? wsRes.json.data : []).slice(0, 10);
      const items = [];
      await mapWithConcurrency(workspaces, 4, async (ws) => {
        const prRes = await fetchJsonNoRedirect_(
          `https://app.asana.com/api/1.0/workspaces/${encodeURIComponent(String(ws.gid))}/projects?archived=false&limit=100&opt_fields=gid,name`,
          { headers },
          "Asana projects",
          fetchImpl
        );
        if (prRes.ok && Array.isArray(prRes.json?.data)) {
          for (const p of prRes.json.data) {
            items.push({
              id: String(p?.gid || ""),
              name: String(p?.name || p?.gid || "Untitled project"),
              group: String(ws?.name || "Workspace"),
            });
          }
        }
      });
      return {
        ok: true,
        tool: cleanTool,
        required: true,
        hasSecondary: false,
        secondaryRequired: false,
        primaryLabel: "Asana project",
        secondaryLabel: "",
        items,
        secondaryItems: [],
        currentSelection,
        emptyHint: "No active Asana projects were found for this account.",
      };
    }

    case "airtable": {
      const res = await fetchJsonNoRedirect_(
        "https://api.airtable.com/v0/meta/bases",
        { headers: { Authorization: `Bearer ${accessToken}`, Accept: "application/json" } },
        "Airtable bases",
        fetchImpl
      );
      if (!res.ok) {
        throw new Error(res.json?.error?.message || res.json?.error || `Failed to load Airtable bases (HTTP ${res.status}).`);
      }
      const bases = Array.isArray(res.json?.bases) ? res.json.bases : [];
      const items = bases.map((b) => ({
        id: String(b?.id || ""),
        name: String(b?.name || b?.id || "Untitled base"),
        subtitle: b?.permissionLevel ? `Access: ${String(b.permissionLevel)}` : "",
      }));
      const preselectBaseId = currentSelection.primaryId || (items.length === 1 ? items[0].id : "");
      let secondaryItems = [];
      if (preselectBaseId) {
        secondaryItems = await fetchAirtableTables_(accessToken, preselectBaseId, fetchImpl).catch(() => []);
      }
      return {
        ok: true,
        tool: cleanTool,
        required: true,
        hasSecondary: true,
        secondaryRequired: true,
        primaryLabel: "Airtable base",
        secondaryLabel: "Airtable table",
        items,
        secondaryItems,
        currentSelection,
        emptyHint: "No Airtable bases were shared with Pulse. Re-authorise Airtable and select the base containing your pipeline.",
      };
    }

    case "notion": {
      const cleanToken = String(accessToken || "").startsWith("Bearer ") ? accessToken : `Bearer ${accessToken}`;
      const fetchNotionDbs_ = async () => {
        const res = await fetchJsonNoRedirect_(
          "https://api.notion.com/v1/search",
          {
            method: "POST",
            headers: {
              Authorization: cleanToken,
              "Notion-Version": NOTION_API_VERSION,
              "Content-Type": "application/json",
            },
            body: JSON.stringify({
              filter: { value: "database", property: "object" },
              page_size: 100,
            }),
          },
          "Notion databases",
          fetchImpl
        );
        if (!res.ok) {
          throw new Error(res.json?.message || `Failed to load Notion databases (HTTP ${res.status}).`);
        }
        const results = Array.isArray(res.json?.results) ? res.json.results : [];
        return results
          .filter((r) => r?.object === "database" && r?.id && !r.archived && !r.in_trash)
          .map((db) => {
            const title = (Array.isArray(db.title) ? db.title : [])
              .map((t) => String(t?.plain_text || ""))
              .join("")
              .trim();
            return {
              id: String(db.id),
              name: title || "Untitled database",
            };
          });
      };
      let items = await fetchNotionDbs_();
      if (items.length === 0 && fetchImpl === fetch) {
        // Notion search can be briefly eventually-consistent right after OAuth page sharing.
        await new Promise((r) => setTimeout(r, 1500));
        items = await fetchNotionDbs_();
      }
      return {
        ok: true,
        tool: cleanTool,
        required: true,
        hasSecondary: false,
        secondaryRequired: false,
        primaryLabel: "Notion database",
        secondaryLabel: "",
        items,
        secondaryItems: [],
        currentSelection,
        emptyHint:
          "No shared Notion databases were found. In Notion, open your pipeline database, click the ... menu, select Connections, and add Pulse, then click Refresh list.",
      };
    }

    case "attio": {
      const items = [
        { id: "", name: "Standard deals object (default)", subtitle: "Syncs records from Attio deals" },
      ];
      try {
        const res = await fetchJsonNoRedirect_(
          "https://api.attio.com/v2/lists",
          { headers: { Authorization: `Bearer ${accessToken}`, Accept: "application/json" } },
          "Attio lists",
          fetchImpl
        );
        if (res.ok && Array.isArray(res.json?.data)) {
          for (const l of res.json.data) {
            const slugOrId = String(l?.api_slug || l?.id?.list_id || "").trim();
            if (!slugOrId) continue;
            items.push({
              id: slugOrId,
              name: String(l?.name || slugOrId),
              subtitle: l?.api_slug ? `Custom list (${l.api_slug})` : "Custom list",
            });
          }
        }
      } catch {
        // Older tokens without list scope gracefully fall back to the standard Deals object.
      }
      return {
        ok: true,
        tool: cleanTool,
        required: false,
        hasSecondary: false,
        secondaryRequired: false,
        primaryLabel: "Attio pipeline source",
        secondaryLabel: "",
        items,
        secondaryItems: [],
        currentSelection,
        emptyHint: "",
      };
    }

    case "hubspot": {
      const res = await fetchJsonNoRedirect_(
        "https://api.hubapi.com/crm/v3/pipelines/deals",
        { headers: { Authorization: `Bearer ${accessToken}`, Accept: "application/json" } },
        "HubSpot pipelines",
        fetchImpl
      );
      if (!res.ok) {
        throw new Error(res.json?.message || `Failed to load HubSpot deal pipelines (HTTP ${res.status}).`);
      }
      const pipelines = Array.isArray(res.json?.results) ? res.json.results : [];
      const items = [
        { id: "", name: "All deal pipelines (default)", subtitle: "Syncs deals across every pipeline" },
        ...pipelines.map((p) => ({
          id: String(p?.id || ""),
          name: String(p?.label || p?.id || "Untitled pipeline"),
          subtitle: Array.isArray(p?.stages) ? `${p.stages.length} stages` : "",
        })),
      ];
      return {
        ok: true,
        tool: cleanTool,
        required: false,
        hasSecondary: false,
        secondaryRequired: false,
        primaryLabel: "HubSpot deal pipeline",
        secondaryLabel: "",
        items,
        secondaryItems: [],
        currentSelection,
        emptyHint: "",
      };
    }

    case "pipedrive": {
      const res = await fetchJsonNoRedirect_(
        "https://api.pipedrive.com/v1/pipelines",
        { headers: { Authorization: `Bearer ${accessToken}`, Accept: "application/json" } },
        "Pipedrive pipelines",
        fetchImpl
      );
      if (!res.ok) {
        throw new Error(res.json?.error || `Failed to load Pipedrive pipelines (HTTP ${res.status}).`);
      }
      const pipelines = (Array.isArray(res.json?.data) ? res.json.data : []).filter(
        (p) => p && p.active !== false
      );
      const items = [
        { id: "", name: "All pipelines (default)", subtitle: "Syncs deals across every pipeline" },
        ...pipelines.map((p) => ({
          id: String(p?.id || ""),
          name: String(p?.name || p?.id || "Untitled pipeline"),
        })),
      ];
      return {
        ok: true,
        tool: cleanTool,
        required: false,
        hasSecondary: false,
        secondaryRequired: false,
        primaryLabel: "Pipedrive pipeline",
        secondaryLabel: "",
        items,
        secondaryItems: [],
        currentSelection,
        emptyHint: "",
      };
    }

    case "close": {
      const res = await fetchJsonNoRedirect_(
        "https://api.close.com/api/v1/pipeline/",
        { headers: { Authorization: `Bearer ${accessToken}`, Accept: "application/json" } },
        "Close pipelines",
        fetchImpl
      );
      if (!res.ok) {
        throw new Error(res.json?.error || `Failed to load Close pipelines (HTTP ${res.status}).`);
      }
      const pipelines = Array.isArray(res.json?.data) ? res.json.data : [];
      const items = [
        { id: "", name: "All pipelines (default)", subtitle: "Syncs opportunities across every pipeline" },
        ...pipelines.map((p) => ({
          id: String(p?.id || ""),
          name: String(p?.name || p?.id || "Untitled pipeline"),
          subtitle: Array.isArray(p?.statuses) ? `${p.statuses.length} statuses` : "",
        })),
      ];
      return {
        ok: true,
        tool: cleanTool,
        required: false,
        hasSecondary: false,
        secondaryRequired: false,
        primaryLabel: "Close opportunity pipeline",
        secondaryLabel: "",
        items,
        secondaryItems: [],
        currentSelection,
        emptyHint: "",
      };
    }

    case "capsule": {
      const headers = { Authorization: `Bearer ${accessToken}`, Accept: "application/json" };
      let pipelines = [];
      const res = await fetchJsonNoRedirect_(
        "https://api.capsulecrm.com/api/v2/pipelines",
        { headers },
        "Capsule pipelines",
        fetchImpl
      ).catch(() => ({ ok: false, status: 0, json: null }));

      if (res.ok && Array.isArray(res.json?.pipelines)) {
        pipelines = res.json.pipelines;
      } else {
        const msRes = await fetchJsonNoRedirect_(
          "https://api.capsulecrm.com/api/v2/milestones",
          { headers },
          "Capsule milestones",
          fetchImpl
        );
        if (msRes.ok && Array.isArray(msRes.json?.milestones)) {
          const seen = new Map();
          for (const m of msRes.json.milestones) {
            if (m?.pipeline?.id && !seen.has(String(m.pipeline.id))) {
              seen.set(String(m.pipeline.id), m.pipeline);
            }
          }
          pipelines = Array.from(seen.values());
        }
      }

      const items = [
        { id: "", name: "All pipelines (default)", subtitle: "Syncs opportunities across every pipeline" },
        ...pipelines.map((p) => ({
          id: String(p?.id || ""),
          name: String(p?.name || p?.id || "Untitled pipeline"),
        })),
      ];
      return {
        ok: true,
        tool: cleanTool,
        required: false,
        hasSecondary: false,
        secondaryRequired: false,
        primaryLabel: "Capsule pipeline",
        secondaryLabel: "",
        items,
        secondaryItems: [],
        currentSelection,
        emptyHint: "",
      };
    }

    case "zoho": {
      const safeApiDomain = assertValidZohoApiDomain(meta?.apiDomain || "");
      const cleanToken = String(accessToken || "").replace(/^(?:Zoho-oauthtoken|Bearer)\s+/i, "");
      const headers = { Authorization: `Zoho-oauthtoken ${cleanToken}`, Accept: "application/json" };
      const items = [
        { id: "", name: "All deal pipelines (default)", subtitle: "Syncs deals across every pipeline" },
      ];
      const seenValues = new Set();

      const fieldsRes = await fetchJsonNoRedirect_(
        `${safeApiDomain}/crm/v7/settings/fields?module=Deals`,
        { headers },
        "Zoho Deal fields",
        fetchImpl
      ).catch(() => ({ ok: false, json: null }));
      if (fieldsRes.ok && Array.isArray(fieldsRes.json?.fields)) {
        const pipeField = fieldsRes.json.fields.find((f) => f?.api_name === "Pipeline");
        for (const opt of Array.isArray(pipeField?.pick_list_values) ? pipeField.pick_list_values : []) {
          const val = String(opt?.display_value || opt?.actual_value || "").trim();
          if (!val || val === "-None-" || seenValues.has(val.toLowerCase())) continue;
          seenValues.add(val.toLowerCase());
          items.push({ id: val, name: val, subtitle: "Deal pipeline" });
        }
      }

      if (items.length === 1) {
        const layoutsRes = await fetchJsonNoRedirect_(
          `${safeApiDomain}/crm/v7/settings/layouts?module=Deals`,
          { headers },
          "Zoho Deal layouts",
          fetchImpl
        ).catch(() => ({ ok: false, json: null }));
        const layouts = layoutsRes.ok && Array.isArray(layoutsRes.json?.layouts) ? layoutsRes.json.layouts : [];
        if (layouts.length > 1) {
          for (const l of layouts) {
            if (!l?.id) continue;
            items.push({
              id: `layout:${String(l.id)}`,
              name: `Layout: ${String(l?.name || l.id)}`,
              subtitle: "Deal layout",
            });
          }
        }
      }

      return {
        ok: true,
        tool: cleanTool,
        required: false,
        hasSecondary: false,
        secondaryRequired: false,
        primaryLabel: "Zoho CRM deal pipeline",
        secondaryLabel: "",
        items,
        secondaryItems: [],
        currentSelection,
        emptyHint: "",
      };
    }

    default:
      return { ok: false, status: 400, error: `Unsupported CRM tool: ${cleanTool}` };
  }
}

/**
 * Validates, persists, and finalises the user's CRM source/pipeline selection
 * in both `tenant_key_info.crm_connection_config` and encrypted Vault metadata.
 */
export async function normalizeAndMergeCrmConnectionConfig_({
  crm = /** @type {Record<string, any>} */ ({}),
  prevConn = /** @type {Record<string, any>} */ ({}),
  candidateSheetUrl = undefined,
  nextExcel = /** @type {Record<string, any>} */ ({}),
} = {}) {
  const sTrim = (v) => String(v ?? "").trim();
  const clearStale = (idChanged, explicitName, prevName) =>
    idChanged ? (explicitName !== undefined ? sTrim(explicitName) : "") : (explicitName !== undefined ? sTrim(explicitName) : sTrim(prevName));
  const nextMonday = crm.mondayBoardId !== undefined ? sTrim(crm.mondayBoardId) : sTrim(prevConn.mondayBoardId);
  const nextCuList = crm.clickUpListId !== undefined ? sTrim(crm.clickUpListId) : sTrim(prevConn.clickUpListId);
  const nextCuView = crm.clickUpViewId !== undefined ? sTrim(crm.clickUpViewId) : sTrim(prevConn.clickUpViewId);
  const rawAttio = crm.attioListId !== undefined ? sTrim(crm.attioListId) : sTrim(prevConn.attioListId);
  const nextAttio = rawAttio && crm.attioListId !== undefined ? assertValidAttioIdentifier(rawAttio) : rawAttio;
  const rawNotion = crm.notionDatabaseId !== undefined ? sTrim(crm.notionDatabaseId) : sTrim(prevConn.notionDatabaseId);
  const nextNotion = rawNotion && crm.notionDatabaseId !== undefined ? extractNotionDatabaseId(rawNotion) : rawNotion;
  let nextAtBase = crm.airtableBaseId !== undefined ? sTrim(crm.airtableBaseId) : sTrim(prevConn.airtableBaseId);
  let nextAtTable = crm.airtableTableId !== undefined ? sTrim(crm.airtableTableId) : sTrim(prevConn.airtableTableId);
  if ((crm.airtableBaseId !== undefined || crm.airtableTableId !== undefined) && (nextAtBase || nextAtTable)) {
    const p = parseAirtableSourceConfig({ baseIdInput: nextAtBase, tableIdInput: nextAtTable });
    nextAtBase = p.baseId;
    nextAtTable = p.tableId;
  }
  const rawAsana = crm.asanaProjectGid !== undefined ? sTrim(crm.asanaProjectGid) : sTrim(prevConn.asanaProjectGid);
  const nextAsana = rawAsana && crm.asanaProjectGid !== undefined ? extractAsanaProjectGid(rawAsana) : rawAsana;
  const nextHs = crm.hubspotPipelineId !== undefined ? sTrim(crm.hubspotPipelineId) : sTrim(prevConn.hubspotPipelineId);
  const nextPd = crm.pipedrivePipelineId !== undefined ? sTrim(crm.pipedrivePipelineId) : sTrim(prevConn.pipedrivePipelineId);
  const nextCl = crm.closePipelineId !== undefined ? sTrim(crm.closePipelineId) : sTrim(prevConn.closePipelineId);
  const nextCap = crm.capsulePipelineId !== undefined ? sTrim(crm.capsulePipelineId) : sTrim(prevConn.capsulePipelineId);
  const nextZo = crm.zohoPipelineName !== undefined ? sTrim(crm.zohoPipelineName) : sTrim(prevConn.zohoPipelineName);
  return {
    ...prevConn,
    googleSheetUrl: candidateSheetUrl !== undefined ? (candidateSheetUrl || "") : sTrim(prevConn.googleSheetUrl),
    googleSheetTab: crm.googleSheetTab !== undefined ? sTrim(crm.googleSheetTab) : sTrim(prevConn.googleSheetTab),
    googleSheetKeyHeaders: crm.googleSheetKeyHeaders !== undefined ? sTrim(crm.googleSheetKeyHeaders) : sTrim(prevConn.googleSheetKeyHeaders),
    googleSheetHeaderRow: crm.googleSheetHeaderRow !== undefined ? sTrim(crm.googleSheetHeaderRow) : sTrim(prevConn.googleSheetHeaderRow),
    clickUpListId: nextCuList,
    clickUpListName: clearStale(nextCuList !== sTrim(prevConn.clickUpListId), crm.clickUpListName, prevConn.clickUpListName),
    clickUpViewId: nextCuView,
    clickUpViewName: clearStale(nextCuView !== sTrim(prevConn.clickUpViewId), crm.clickUpViewName, prevConn.clickUpViewName),
    mondayBoardId: nextMonday,
    mondayBoardName: clearStale(nextMonday !== sTrim(prevConn.mondayBoardId), crm.mondayBoardName, prevConn.mondayBoardName),
    attioListId: nextAttio,
    attioListName: clearStale(nextAttio !== sTrim(prevConn.attioListId), crm.attioListName, prevConn.attioListName),
    notionDatabaseId: nextNotion,
    notionDatabaseName: clearStale(nextNotion !== sTrim(prevConn.notionDatabaseId), crm.notionDatabaseName, prevConn.notionDatabaseName),
    airtableBaseId: nextAtBase,
    airtableBaseName: clearStale(nextAtBase !== sTrim(prevConn.airtableBaseId), crm.airtableBaseName, prevConn.airtableBaseName),
    airtableTableId: nextAtTable,
    airtableTableName: clearStale(nextAtTable !== sTrim(prevConn.airtableTableId), crm.airtableTableName, prevConn.airtableTableName),
    asanaProjectGid: nextAsana,
    asanaProjectName: clearStale(nextAsana !== sTrim(prevConn.asanaProjectGid), crm.asanaProjectName, prevConn.asanaProjectName),
    hubspotPipelineId: nextHs,
    hubspotPipelineName: clearStale(nextHs !== sTrim(prevConn.hubspotPipelineId), crm.hubspotPipelineName, prevConn.hubspotPipelineName),
    pipedrivePipelineId: nextPd,
    pipedrivePipelineName: clearStale(nextPd !== sTrim(prevConn.pipedrivePipelineId), crm.pipedrivePipelineName, prevConn.pipedrivePipelineName),
    closePipelineId: nextCl,
    closePipelineName: clearStale(nextCl !== sTrim(prevConn.closePipelineId), crm.closePipelineName, prevConn.closePipelineName),
    capsulePipelineId: nextCap,
    capsulePipelineName: clearStale(nextCap !== sTrim(prevConn.capsulePipelineId), crm.capsulePipelineName, prevConn.capsulePipelineName),
    zohoPipelineName: nextZo,
    zohoPipelineLabel: clearStale(nextZo !== sTrim(prevConn.zohoPipelineName), crm.zohoPipelineLabel, prevConn.zohoPipelineLabel),
    excel: nextExcel,
  };
}

export async function syncCrmConnectionToVaultMetadata({
  clientName,
  masterSheetId = "",
  crmTool = "",
  crmConnectionConfig = /** @type {Record<string, any>} */ ({}),
}) {
  const toolKeyNorm = String(crmTool || "").trim().toLowerCase().replace(/\s+crm$/i, "").replace(/\.com$/i, "");
  if (!isCrmPickerTool(toolKeyNorm)) return;
  const existingGrant = await getIntegrationTokens({
    clientKey: clientName,
    masterSheetId,
    tool: toolKeyNorm,
    bypassL1: true,
  }).catch(() => null);
  if (!existingGrant?.tokens?.accessToken) return;
  const prevMeta = existingGrant.metadata && typeof existingGrant.metadata === "object" ? existingGrant.metadata : {};
  const linked = hasLinkedCrmSourceConfig({ toolKey: toolKeyNorm, crmConn: crmConnectionConfig, metadata: { ...prevMeta, awaitingSourceSelection: false } });
  const summary = describeConfiguredCrmSource({ toolKey: toolKeyNorm, crmConn: crmConnectionConfig, metadata: prevMeta });
  await saveIntegrationTokens({
    clientKey: clientName,
    clientName: existingGrant.clientName || clientName,
    masterSheetId: masterSheetId || existingGrant.masterSheetId || "",
    tool: toolKeyNorm,
    tokens: { ...existingGrant.tokens, ...(existingGrant.expiresAt ? { expiresAt: existingGrant.expiresAt } : {}) },
    metadata: { ...prevMeta, awaitingSourceSelection: !linked, sourceConfigured: linked, ...(summary ? { sourceSummary: summary } : {}) },
  });
  await invalidateIntegrationsCache().catch(() => {});
}

export async function saveCrmSourceSelection({
  clientId = "",
  clientName,
  masterSheetId: rawMasterSheetId = "",
  tool,
  primaryId = "",
  primaryName = "",
  secondaryId = "",
  secondaryName = "",
  userEmail = "",
}) {
  const cleanTool = String(tool || "").trim().toLowerCase();
  const unwrappedMaster = rawMasterSheetId ? unwrapSheetId(rawMasterSheetId) : "";
  const masterSheetId =
    unwrappedMaster && unwrappedMaster !== "__INVALID_WS_TOKEN__" && unwrappedMaster !== "__RAW_SHEET_ID_FORBIDDEN__"
      ? unwrappedMaster
      : "";
  if (!isCrmPickerTool(cleanTool)) {
    throw new Error(`Unsupported CRM tool: ${cleanTool || "unknown"}`);
  }

  const rawPrimaryId = String(primaryId ?? "").trim();
  const rawSecondaryId = String(secondaryId ?? "").trim();
  const safePrimaryName = sanitizeDisplayName_(primaryName);
  const safeSecondaryName = sanitizeDisplayName_(secondaryName);

  /** @type {Record<string, any>} */
  const connPatch = {};
  /** @type {Record<string, any>} */
  const metaPatch = {};

  switch (cleanTool) {
    case "monday": {
      const boardId = assertValidMondayBoardId(rawPrimaryId);
      connPatch.mondayBoardId = boardId;
      connPatch.mondayBoardName = safePrimaryName;
      metaPatch.mondayBoardId = boardId;
      metaPatch.mondayBoardName = safePrimaryName;
      break;
    }
    case "clickup": {
      if (!rawPrimaryId && !rawSecondaryId) {
        throw new Error("Please select a ClickUp list.");
      }
      if (rawPrimaryId && !CLICKUP_ID_RE.test(rawPrimaryId)) {
        throw new Error("Invalid ClickUp list ID.");
      }
      if (rawSecondaryId && !CLICKUP_ID_RE.test(rawSecondaryId)) {
        throw new Error("Invalid ClickUp view ID.");
      }
      connPatch.clickUpListId = rawPrimaryId;
      connPatch.clickUpListName = safePrimaryName;
      connPatch.clickUpViewId = rawSecondaryId;
      connPatch.clickUpViewName = rawSecondaryId ? safeSecondaryName : "";
      metaPatch.clickUpListId = rawPrimaryId;
      metaPatch.clickUpListName = safePrimaryName;
      metaPatch.clickUpViewId = rawSecondaryId;
      metaPatch.clickUpViewName = rawSecondaryId ? safeSecondaryName : "";
      break;
    }
    case "asana": {
      const gid = extractAsanaProjectGid(rawPrimaryId);
      if (!gid) throw new Error("Please select an Asana project.");
      connPatch.asanaProjectGid = gid;
      connPatch.asanaProjectName = safePrimaryName;
      metaPatch.asanaProjectGid = gid;
      metaPatch.asanaProjectName = safePrimaryName;
      break;
    }
    case "airtable": {
      const parsed = parseAirtableSourceConfig({
        baseIdInput: rawPrimaryId,
        tableIdInput: rawSecondaryId,
      });
      if (!parsed.baseId) throw new Error("Please select an Airtable base.");
      if (!parsed.tableId) throw new Error("Please select an Airtable table.");
      connPatch.airtableBaseId = parsed.baseId;
      connPatch.airtableBaseName = safePrimaryName;
      connPatch.airtableTableId = parsed.tableId;
      connPatch.airtableTableName = safeSecondaryName;
      metaPatch.airtableBaseId = parsed.baseId;
      metaPatch.airtableBaseName = safePrimaryName;
      metaPatch.airtableTableId = parsed.tableId;
      metaPatch.airtableTableName = safeSecondaryName;
      break;
    }
    case "notion": {
      const dbId = extractNotionDatabaseId(rawPrimaryId);
      if (!dbId) throw new Error("Please select a Notion database.");
      connPatch.notionDatabaseId = dbId;
      connPatch.notionDatabaseName = safePrimaryName;
      metaPatch.notionDatabaseId = dbId;
      metaPatch.notionDatabaseName = safePrimaryName;
      break;
    }
    case "attio": {
      const listId = rawPrimaryId ? assertValidAttioIdentifier(rawPrimaryId) : "";
      connPatch.attioListId = listId;
      connPatch.attioListName = listId ? safePrimaryName : "";
      metaPatch.attioListId = listId;
      metaPatch.attioListName = listId ? safePrimaryName : "";
      break;
    }
    case "hubspot": {
      if (rawPrimaryId && !PIPELINE_ID_RE.test(rawPrimaryId)) {
        throw new Error("Invalid HubSpot pipeline ID.");
      }
      connPatch.hubspotPipelineId = rawPrimaryId;
      connPatch.hubspotPipelineName = rawPrimaryId ? safePrimaryName : "";
      metaPatch.hubspotPipelineId = rawPrimaryId;
      metaPatch.hubspotPipelineName = rawPrimaryId ? safePrimaryName : "";
      break;
    }
    case "pipedrive": {
      if (rawPrimaryId && !PIPELINE_ID_RE.test(rawPrimaryId)) {
        throw new Error("Invalid Pipedrive pipeline ID.");
      }
      connPatch.pipedrivePipelineId = rawPrimaryId;
      connPatch.pipedrivePipelineName = rawPrimaryId ? safePrimaryName : "";
      metaPatch.pipedrivePipelineId = rawPrimaryId;
      metaPatch.pipedrivePipelineName = rawPrimaryId ? safePrimaryName : "";
      break;
    }
    case "close": {
      if (rawPrimaryId && !PIPELINE_ID_RE.test(rawPrimaryId)) {
        throw new Error("Invalid Close pipeline ID.");
      }
      connPatch.closePipelineId = rawPrimaryId;
      connPatch.closePipelineName = rawPrimaryId ? safePrimaryName : "";
      metaPatch.closePipelineId = rawPrimaryId;
      metaPatch.closePipelineName = rawPrimaryId ? safePrimaryName : "";
      break;
    }
    case "capsule": {
      if (rawPrimaryId && !PIPELINE_ID_RE.test(rawPrimaryId)) {
        throw new Error("Invalid Capsule pipeline ID.");
      }
      connPatch.capsulePipelineId = rawPrimaryId;
      connPatch.capsulePipelineName = rawPrimaryId ? safePrimaryName : "";
      metaPatch.capsulePipelineId = rawPrimaryId;
      metaPatch.capsulePipelineName = rawPrimaryId ? safePrimaryName : "";
      break;
    }
    case "zoho": {
      if (rawPrimaryId && !ZOHO_PIPELINE_RE.test(rawPrimaryId)) {
        throw new Error("Invalid Zoho CRM pipeline value.");
      }
      connPatch.zohoPipelineName = rawPrimaryId;
      connPatch.zohoPipelineLabel = rawPrimaryId ? safePrimaryName : "";
      metaPatch.zohoPipelineName = rawPrimaryId;
      metaPatch.zohoPipelineLabel = rawPrimaryId ? safePrimaryName : "";
      break;
    }
    default:
      break;
  }

  let resolvedClientId = String(clientId || "").trim();
  const existingTki = await loadTenantKeyInfo(resolvedClientId || clientName, { bypassCache: true }).catch(() => null);
  if (!resolvedClientId && existingTki?.client_id) {
    resolvedClientId = String(existingTki.client_id);
  }
  if (!resolvedClientId) {
    const sb = getSupabaseAdmin();
    if (sb && clientName) {
      const escapedClientName = String(clientName).trim().replace(/[\\%_]/g, "\\$&");
      const { data: row } = await sb
        .from("clients")
        .select("id")
        .ilike("client_name", escapedClientName)
        .limit(1)
        .maybeSingle();
      if (row?.id) resolvedClientId = String(row.id);
    }
  }

  const prevConn = existingTki?.crm_connection_config && typeof existingTki.crm_connection_config === "object"
    ? existingTki.crm_connection_config
    : {};
  const nextConn = {
    ...prevConn,
    ...connPatch,
  };

  if (resolvedClientId) {
    await upsertTenantKeyInfo(
      { clientId: resolvedClientId, clientName },
      { crm_connection_config: nextConn }
    );
    invalidateTenantKeyInfoCache(clientName, resolvedClientId);
  }

  // Legacy non-Supabase Master Sheet sync for Monday / ClickUp cells
  if (!isSupabaseControlPlaneActive() && masterSheetId && (cleanTool === "monday" || cleanTool === "clickup")) {
    try {
      const { getSheetsClient } = await import("./sheetsClient.js");
      const sheets = await getSheetsClient();
      if (cleanTool === "monday") {
        await sheets.spreadsheets.values.update({
          spreadsheetId: masterSheetId,
          range: "KeyInfo!X24",
          valueInputOption: "USER_ENTERED",
          requestBody: { values: [[sanitizeFormulaInput(connPatch.mondayBoardId || "")]] },
        });
      } else if (cleanTool === "clickup") {
        await sheets.spreadsheets.values.update({
          spreadsheetId: masterSheetId,
          range: "KeyInfo!X16:X17",
          valueInputOption: "USER_ENTERED",
          requestBody: {
            values: [
              [sanitizeFormulaInput(connPatch.clickUpListId || "")],
              [sanitizeFormulaInput(connPatch.clickUpViewId || "")],
            ],
          },
        });
      }
    } catch (sheetErr) {
      console.warn(`Legacy KeyInfo sync note for ${cleanTool}:`, sheetErr.message);
    }
  }

  const existingGrant = await getIntegrationTokens({
    clientKey: clientName,
    masterSheetId,
    tool: cleanTool,
    bypassL1: true,
  });
  const prevMeta = existingGrant?.metadata && typeof existingGrant.metadata === "object" ? existingGrant.metadata : {};
  const wasAwaitingSelection = prevMeta.awaitingSourceSelection === true;
  const sourceSummary = describeConfiguredCrmSource({
    toolKey: cleanTool,
    crmConn: nextConn,
    metadata: { ...prevMeta, ...metaPatch },
  });

  if (existingGrant?.tokens?.accessToken) {
    await saveIntegrationTokens({
      clientKey: clientName,
      clientName: existingGrant.clientName || clientName,
      masterSheetId: masterSheetId || existingGrant.masterSheetId || "",
      tool: cleanTool,
      tokens: {
        ...existingGrant.tokens,
        ...(existingGrant.expiresAt ? { expiresAt: existingGrant.expiresAt } : {}),
      },
      metadata: {
        ...prevMeta,
        ...metaPatch,
        awaitingSourceSelection: false,
        sourceConfigured: true,
        sourceSummary,
      },
    });
  }

  // Invalidate setup, integrations, and client-settings caches
  await ensureRedisConnected().catch(() => {});
  if (redisClient?.isOpen) {
    await Promise.all([
      redisClient.del(`pulse:setup:${normalizeSetupKey_(clientName)}`).catch(() => {}),
      redisClient.del(INTEGRATIONS_STATUS_CACHE_KEY).catch(() => {}),
    ]);
  }
  await invalidateIntegrationsCache().catch(() => {});
  await import("./clientSettingsService.js")
    .then(({ invalidateClientSettingsOnlyCache }) => invalidateClientSettingsOnlyCache(clientName))
    .catch(() => {});

  // Auto-complete Setup task p2_connect_crm
  try {
    const { updateClientChecklistTask } = await import("./setupService.js");
    const { getSheetsClient } = await import("./sheetsClient.js");
    const sheets = await getSheetsClient().catch(() => null);
    await updateClientChecklistTask(sheets, {
      clientName,
      taskId: "p2_connect_crm",
      isCompleted: true,
      metadata: sourceSummary ? `${cleanTool} linked (${sourceSummary})` : `${cleanTool} linked`,
      userEmail: userEmail || "System",
    });
  } catch (taskErr) {
    console.warn("Note updating p2_connect_crm task:", taskErr.message);
  }

  // Notify staff once when completing initial post-OAuth source selection
  if (wasAwaitingSelection) {
    notifyStaffOnClientConnection({
      clientName,
      tool: cleanTool,
      tenantName: sourceSummary || prevMeta.workspaceName || prevMeta.companyName || prevMeta.accountName || clientName,
      masterSheetId,
    }).catch((err) => console.error("Notification email error:", err.message));
  }

  return {
    ok: true,
    tool: cleanTool,
    sourceSummary,
    crmConnectionConfig: nextConn,
  };
}
