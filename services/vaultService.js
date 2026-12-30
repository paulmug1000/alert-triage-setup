/**
 * ============================================================================
 * VAULT SERVICE - CENTRAL OAUTH ENCRYPTION & TOKEN REPOSITORY
 * ============================================================================
 * 
 * Provides industry-grade AES-256-GCM encryption at rest for third-party OAuth
 * tokens (Xero, QuickBooks, ClickUp, etc.) stored in persistent Redis.
 * 
 * Features:
 * - AES-256-GCM with 96-bit random IVs and 128-bit authentication tags.
 * - Additional Authenticated Data (AAD) binding to prevent cross-tenant token substitution.
 * - Dual-indexing (by clientName/workspaceId and by masterSheetId) for rapid GAS broker queries.
 * - Complete audit logging for token lifecycle events (creation, refresh, revocation).
 * - Sensitive credentials (client secrets & refresh tokens) never exposed outside Pulse backend.
 */

import crypto from "crypto";
import { redisClient, ensureRedisConnected } from "./redisClient.js";
import { memoryCache } from "./cacheService.js";
import { unwrapSheetId } from "./sheetTokenService.js";
import { resolveClientNameBySheetId } from "./userPermissions.js";
import { getSupabaseAdmin, isSupabaseConfigured } from "./supabaseClient.js";

function normalizeVaultMasterSheetId_(rawId) {
  const s = String(rawId || "").trim();
  if (!s) return "";
  const u = unwrapSheetId(s);
  if (!u || u === "__INVALID_WS_TOKEN__" || u === "__RAW_SHEET_ID_FORBIDDEN__") {
    return "";
  }
  return u;
}

const MAX_VAULT_L1 = 200;
const VAULT_L1_TTL_MS = 15000;
const _vaultL1Cache = new Map();

function getVaultL1_(key) {
  if (!key) return null;
  const entry = _vaultL1Cache.get(key);
  if (!entry) return null;
  if (Date.now() > entry.expiresAt) {
    _vaultL1Cache.delete(key);
    return null;
  }
  return entry.raw;
}

function setVaultL1_(key, raw) {
  if (!key || !raw) return;
  if (_vaultL1Cache.size >= MAX_VAULT_L1) {
    const oldest = _vaultL1Cache.keys().next().value;
    if (oldest !== undefined) _vaultL1Cache.delete(oldest);
  }
  _vaultL1Cache.set(key, { raw, expiresAt: Date.now() + VAULT_L1_TTL_MS });
}

function clearVaultL1_(key) {
  if (!key) return;
  _vaultL1Cache.delete(key);
}

async function syncVaultRecordToSupabase(clientKey, tool, record) {
  if (!isSupabaseConfigured()) return;
  try {
    const sb = getSupabaseAdmin();
    if (!sb) return;
    let clientId = null;
    if (clientKey && clientKey !== "__shared_xero__") {
      const norm = normalizeKey(clientKey);
      let clientRow = null;
      if (norm) {
        const { data } = await sb
          .from("clients")
          .select("id")
          .eq("normalized_key", norm)
          .maybeSingle();
        clientRow = data;
      }
      if (!clientRow && record?.masterSheetId) {
        const { data } = await sb
          .from("clients")
          .select("id")
          .eq("master_sheet_id", record.masterSheetId)
          .limit(1)
          .maybeSingle();
        clientRow = data;
      }
      clientId = clientRow?.id || null;
    }
    const { error } = await sb.from("tenant_integrations").upsert({
      client_id: clientId,
      client_key: clientKey,
      tool,
      master_sheet_id: record.masterSheetId || "",
      encrypted_payload: JSON.stringify(record),
      tenant_org_id: record.tenantId || record.realmId || "",
      tenant_org_name: record.tenantName || record.companyName || "",
      status: record.status || "connected",
    }, { onConflict: "client_key,tool" });
    if (error) {
      console.warn("⚠️ Vault Supabase dual-write warning:", error.message);
    }
  } catch (err) {
    console.warn("⚠️ Vault Supabase dual-write warning:", err.message);
  }
}

async function loadVaultRecordFromSupabase_({ clientKey, masterSheetId = undefined, tool }) {
  if (!isSupabaseConfigured()) return null;
  try {
    const sb = getSupabaseAdmin();
    if (!sb) return null;
    const cleanTool = normalizeKey(tool);
    let row = null;
    if (clientKey) {
      const cleanClient = clientKey === "__shared_xero__" ? "__shared_xero__" : normalizeKey(clientKey);
      const { data } = await sb
        .from("tenant_integrations")
        .select("client_key, master_sheet_id, encrypted_payload")
        .eq("client_key", cleanClient)
        .eq("tool", cleanTool)
        .maybeSingle();
      row = data;
    }
    if (!row && masterSheetId) {
      const { data } = await sb
        .from("tenant_integrations")
        .select("client_key, master_sheet_id, encrypted_payload")
        .eq("master_sheet_id", masterSheetId)
        .eq("tool", cleanTool)
        .limit(1)
        .maybeSingle();
      if (data?.encrypted_payload) {
        if (clientKey && clientKey !== "__shared_xero__") {
          try {
            const candidate = JSON.parse(data.encrypted_payload);
            const rowKey = normalizeKey(data.client_key || candidate?.clientKey || "");
            if (rowKey && rowKey !== normalizeKey(clientKey)) {
              return null;
            }
          } catch {
            return null;
          }
        }
        row = data;
      }
    }
    if (!row?.encrypted_payload) return null;
    const parsed = JSON.parse(row.encrypted_payload);
    if (redisClient?.isOpen) {
      const targetRedisKey =
        row.client_key === "__shared_xero__"
          ? SHARED_XERO_KEY
          : getVaultRedisKey(row.client_key || parsed.clientKey, cleanTool);
      await redisClient.set(targetRedisKey, row.encrypted_payload).catch(() => { });
      setVaultL1_(targetRedisKey, row.encrypted_payload);
      const mId = masterSheetId || row.master_sheet_id || parsed.masterSheetId;
      if (mId && row.client_key !== "__shared_xero__") {
        const sIdxKey = getSheetIndexRedisKey(mId, cleanTool);
        await redisClient.set(sIdxKey, targetRedisKey).catch(() => { });
        setVaultL1_(sIdxKey, targetRedisKey);
      }
    }
    return parsed;
  } catch (err) {
    console.warn("⚠️ Vault Supabase read-through warning:", err.message);
    return null;
  }
}

const ALGORITHM = "aes-256-gcm";
const IV_LENGTH = 12; // 96 bits recommended for GCM

/**
 * Derives a 32-byte Buffer key from the environment variable.
 * Throws in production if INTEGRATION_ENCRYPTION_KEY is missing.
 */
function getEncryptionKey() {
  const envKey = String(process.env.INTEGRATION_ENCRYPTION_KEY || process.env.PULSE_VAULT_MASTER_KEY || "").trim();
  if (!envKey) {
    if (
      process.env.NODE_ENV === "production" ||
      process.env.UPSTASH_REDIS_REST_URL ||
      process.env.REDIS_URL ||
      isSupabaseConfigured()
    ) {
      throw new Error("CRITICAL: INTEGRATION_ENCRYPTION_KEY environment variable is not configured while connected to a persistent or production store.");
    }
    // Ephemeral fallback key for isolated local in-memory development only (never static)
    if (!globalThis.__pulseDevVaultKey) {
      globalThis.__pulseDevVaultKey = crypto.randomBytes(32);
    }
    return globalThis.__pulseDevVaultKey;
  }

  // If hex string (64 characters = 32 bytes)
  if (envKey.length === 64 && /^[0-9a-fA-F]+$/.test(envKey)) {
    return Buffer.from(envKey, "hex");
  }

  if (process.env.NODE_ENV === "production" && envKey.length < 32) {
    throw new Error("CRITICAL: INTEGRATION_ENCRYPTION_KEY must be at least 32 characters (or 64 hex chars) in production.");
  }

  // Otherwise SHA-256 hash arbitrary secret string into 32 bytes
  return crypto.createHash("sha256").update(envKey).digest();
}

/**
 * Encrypts arbitrary plaintext (string or object) with AES-256-GCM.
 * @param {string|Object} payload 
 * @param {string} aad Optional Additional Authenticated Data (e.g. tenant binding)
 * @returns {string} Serialized string: enc:v1:<ivHex>:<tagHex>:<cipherHex>
 */
export function encryptPayload(payload, aad = "") {
  const key = getEncryptionKey();
  const iv = crypto.randomBytes(IV_LENGTH);
  const cipher = crypto.createCipheriv(ALGORITHM, key, iv);

  if (aad) {
    cipher.setAAD(Buffer.from(String(aad), "utf8"));
  }

  const rawText = typeof payload === "string" ? payload : JSON.stringify(payload);
  const encrypted = Buffer.concat([cipher.update(rawText, "utf8"), cipher.final()]);
  const authTag = cipher.getAuthTag();

  return `enc:v1:${iv.toString("hex")}:${authTag.toString("hex")}:${encrypted.toString("hex")}`;
}

/**
 * Decrypts an encrypted payload string with AES-256-GCM.
 * @param {string} encryptedString 
 * @param {string} aad Optional Additional Authenticated Data (must match encryption AAD)
 * @returns {any} Decrypted string or parsed JSON object
 */
export function decryptPayload(encryptedString, aad = "") {
  if (!encryptedString || !encryptedString.startsWith("enc:v1:")) {
    throw new Error("Invalid or unsupported ciphertext format.");
  }

  const parts = encryptedString.split(":");
  if (parts.length !== 5) {
    throw new Error("Malformed ciphertext structure.");
  }

  const iv = Buffer.from(parts[2], "hex");
  const authTag = Buffer.from(parts[3], "hex");
  const ciphertext = Buffer.from(parts[4], "hex");

  if (iv.length !== IV_LENGTH || authTag.length !== 16) {
    throw new Error("Malformed IV or authentication tag length.");
  }

  const key = getEncryptionKey();
  const decipher = crypto.createDecipheriv(ALGORITHM, key, iv, { authTagLength: 16 });

  if (aad) {
    decipher.setAAD(Buffer.from(String(aad), "utf8"));
  }

  decipher.setAuthTag(authTag);

  const decrypted = Buffer.concat([decipher.update(ciphertext), decipher.final()]).toString("utf8");

  try {
    return JSON.parse(decrypted);
  } catch {
    return decrypted;
  }
}

/**
 * Normalizes a client/workspace key for Redis.
 */
function normalizeKey(str) {
  return String(str || "").trim().toLowerCase().replace(/[^a-z0-9_-]/g, "_");
}

/**
 * Builds standard Redis storage keys.
 */
function getVaultRedisKey(clientKey, tool) {
  return `pulse:vault:client:${normalizeKey(clientKey)}:${normalizeKey(tool)}`;
}

function getSheetIndexRedisKey(masterSheetId, tool) {
  return `pulse:vault:sheet:${String(masterSheetId).trim()}:${normalizeKey(tool)}`;
}

export const SHARED_XERO_KEY = "pulse:vault:shared:xero";
export const INTEGRATIONS_STATUS_CACHE_KEY = "pulse:integrations:status_all";

/**
 * Invalidates the multi-client integrations status cache in Redis
 * whenever any credential, connection status, or tenant mapping changes.
 */
export async function invalidateIntegrationsCache() {
  _vaultL1Cache.clear();
  memoryCache.del(INTEGRATIONS_STATUS_CACHE_KEY);
  try {
    if (!redisClient?.isOpen) {
      await ensureRedisConnected(500).catch(() => {});
    }
    if (redisClient?.isOpen) {
      await redisClient.del(INTEGRATIONS_STATUS_CACHE_KEY);
      console.log("🧹 Vault: Invalidated integrations status cache.");
    }
  } catch (err) {
    console.warn("⚠️ Vault: Failed to invalidate integrations cache:", err.message);
  }
}

/**
 * Fuzzy matches a Pulse client identifier (name, slug, or sheet ID)
 * to an organisation in a list of Xero available tenants.
 */
export function matchTenantToClient(clientIdentifier, availableTenants = []) {
  if (!clientIdentifier || !Array.isArray(availableTenants) || availableTenants.length === 0) {
    return null;
  }
  const cleanId = String(clientIdentifier).toLowerCase().trim();
  const cleanAlpha = cleanId.replace(/[^a-z0-9]/g, "");
  if (!cleanAlpha || cleanAlpha === "client" || cleanAlpha === "apptest") {
    return null;
  }

  // 1. Exact match by tenantId if clientIdentifier is a UUID
  if (/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(cleanId)) {
    const byId = availableTenants.find(t => String(t.tenantId).toLowerCase() === cleanId);
    if (byId) return byId;
  }

  // 2. Exact match on cleaned tenant name
  const exact = availableTenants.find(t => {
    const tClean = String(t.tenantName || "").toLowerCase().replace(/[^a-z0-9]/g, "");
    return tClean === cleanAlpha;
  });
  if (exact) return exact;

  // 3. Substring inclusion (guard minimum length so empty/tiny names never match)
  const sub = availableTenants.find(t => {
    const tClean = String(t.tenantName || "").toLowerCase().replace(/[^a-z0-9]/g, "");
    return tClean.length >= 4 && cleanAlpha.length >= 4 && (tClean.includes(cleanAlpha) || cleanAlpha.includes(tClean));
  });
  if (sub) return sub;

  // 4. Word-based intersection (guard tWords.length > 0 to avoid [].every() vacuous truth)
  const stopWords = new Set(["ltd", "limited", "the", "and", "co", "uk", "group", "holdings"]);
  const targetWords = cleanId.replace(/[^a-z0-9 ]/g, " ").split(/\s+/).filter(w => w.length > 2 && !stopWords.has(w));
  if (targetWords.length > 0) {
    const wordMatch = availableTenants.find(t => {
      const tWords = String(t.tenantName || "").toLowerCase().replace(/[^a-z0-9 ]/g, " ").split(/\s+/).filter(w => w.length > 2 && !stopWords.has(w));
      return tWords.length > 0 && (targetWords.every(w => tWords.includes(w)) || tWords.every(w => targetWords.includes(w)));
    });
    if (wordMatch) return wordMatch;
  }

  return null;
}

const UUID_REGEX = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/**
 * Strictly resolves an explicitly bound Xero organisation UUID against sharedGrant.availableTenants.
 * Never performs fuzzy name matching for credential access.
 */
async function resolveExplicitSharedXeroTenant_({ record, clientKey, masterSheetId, availableTenants = [] }) {
  if (!Array.isArray(availableTenants) || availableTenants.length === 0) return null;
  const cleanMasterId = normalizeVaultMasterSheetId_(masterSheetId);
  const directTenantId = String(record?.tenantId || "").trim();
  if (UUID_REGEX.test(directTenantId)) {
    const byId = availableTenants.find((t) => String(t.tenantId || "").trim().toLowerCase() === directTenantId.toLowerCase());
    if (byId) return byId;
  }

  if (isSupabaseConfigured() && (clientKey || cleanMasterId)) {
    try {
      const sb = getSupabaseAdmin();
      if (sb) {
        let targetName = record?.clientName || clientKey || "";
        if (!targetName && cleanMasterId) {
          const { data: cRow } = await sb
            .from("clients")
            .select("client_name")
            .eq("master_sheet_id", String(cleanMasterId).trim())
            .limit(1)
            .maybeSingle();
          targetName = cRow?.client_name || "";
        }
        if (targetName) {
          let x2Val = "";
          let { data: tkiRow } = await sb
            .from("tenant_key_info")
            .select("key_info_extra")
            .eq("client_name", targetName)
            .limit(1)
            .maybeSingle();
          if (!tkiRow) {
            const normTarget = normalizeKey(targetName);
            const { data: normClient } = await sb
              .from("clients")
              .select("id, client_name")
              .eq("normalized_key", normTarget)
              .limit(1)
              .maybeSingle();
            if (normClient?.id) {
              const { data: tkiById } = await sb
                .from("tenant_key_info")
                .select("key_info_extra")
                .eq("client_id", normClient.id)
                .limit(1)
                .maybeSingle();
              if (tkiById) tkiRow = tkiById;
            }
          }
          // Never auto-reconnect a client that explicitly disconnected Xero (while preserving active shared grants)
          if (!record && tkiRow?.key_info_extra?.xeroDisconnected === true) {
            return null;
          }
          const extraTenantId = String(tkiRow?.key_info_extra?.xeroTenantId || "").trim();
          if (UUID_REGEX.test(extraTenantId)) {
            x2Val = extraTenantId;
          } else {
            // Fallback to tenant_integrations.tenant_org_id if key_info_extra is not yet backfilled
            const { data: tiRow } = await sb
              .from("tenant_integrations")
              .select("tenant_org_id")
              .eq("client_key", normalizeKey(targetName))
              .eq("tool", "xero")
              .limit(1)
              .maybeSingle();
            const tiOrgId = String(tiRow?.tenant_org_id || "").trim();
            if (UUID_REGEX.test(tiOrgId)) x2Val = tiOrgId;
          }
          if (UUID_REGEX.test(x2Val)) {
            const matched = availableTenants.find((t) => String(t.tenantId || "").trim().toLowerCase() === x2Val.toLowerCase());
            if (matched) return matched;
          }
        }
      }
    } catch (_) { }
  }
  return null;
}

/**
 * Stores the Central/Shared Advisor Xero Grant in Redis.
 * Encrypts sensitive tokens under AAD "shared:xero".
 */
export async function saveSharedXeroGrant({ tokens, availableTenants = [], connectedBy = "advisor" }) {
  if (!tokens || !tokens.accessToken) {
    throw new Error("Missing valid tokens for saveSharedXeroGrant");
  }

  // Only store organisations verified directly from getXeroConnections on this token grant.
  // Historical unverified tenants must not be merged in, as this token lacks access to them.
  const verifiedTenants = (availableTenants || []).filter(t => t && t.tenantId);

  const aad = "shared:xero";
  const now = Date.now();
  const expiresInMs = (tokens.expiresIn || 1800) * 1000;
  const expiresAt = tokens.expiresAt || (now + expiresInMs);

  const sensitiveBundle = {
    accessToken: tokens.accessToken || "",
    refreshToken: tokens.refreshToken || "",
    idToken: tokens.idToken || "",
    scope: tokens.scope || ""
  };

  const encryptedTokens = encryptPayload(sensitiveBundle, aad);

  const record = {
    tool: "xero",
    isSharedGrant: true,
    connectedBy: connectedBy || "advisor",
    status: "connected",
    scope: tokens.scope || "",
    expiresAt,
    encryptedTokens,
    availableTenants: verifiedTenants.map(t => ({
      tenantId: t.tenantId,
      tenantName: t.tenantName,
      createdDateUtc: t.createdDateUtc || ""
    })),
    createdAt: new Date(now).toISOString(),
    updatedAt: new Date(now).toISOString(),
    lastRefreshedAt: new Date(now).toISOString()
  };

  await redisClient.set(SHARED_XERO_KEY, JSON.stringify(record));
  setVaultL1_(SHARED_XERO_KEY, JSON.stringify(record));
  await syncVaultRecordToSupabase("__shared_xero__", "xero", record);
  await invalidateIntegrationsCache();
  console.log(`🔒 Vault: Successfully stored central shared Xero grant with ${verifiedTenants.length} organisations.`);
  return record;
}

/**
 * Retrieves the Central/Shared Advisor Xero Grant and decrypts its tokens.
 */
export async function getSharedXeroGrant({ bypassL1 = false } = {}) {
  let rawJson = bypassL1 ? null : getVaultL1_(SHARED_XERO_KEY);
  if (!rawJson) {
    rawJson = await redisClient.get(SHARED_XERO_KEY);
    if (rawJson) setVaultL1_(SHARED_XERO_KEY, rawJson);
  }
  let record = null;
  if (rawJson) {
    try {
      record = JSON.parse(rawJson);
    } catch { }
  }
  if (!record) {
    record = await loadVaultRecordFromSupabase_({ clientKey: "__shared_xero__", tool: "xero" });
  }
  if (!record) return null;
  try {
    const aad = "shared:xero";
    const decryptedBundle = decryptPayload(record.encryptedTokens, aad);
    return {
      ...record,
      tokens: decryptedBundle
    };
  } catch (err) {
    console.error("🚨 Vault: Failed to decrypt shared Xero grant:", err.message);
    return null;
  }
}

/**
 * Updates the Central/Shared Advisor Xero Grant tokens after a refresh.
 */
export async function updateSharedXeroGrantTokens(tokens) {
  let rawJson = await redisClient.get(SHARED_XERO_KEY);
  if (!rawJson) {
    const sbRecord = await loadVaultRecordFromSupabase_({ clientKey: "__shared_xero__", tool: "xero" });
    if (sbRecord) rawJson = JSON.stringify(sbRecord);
  }
  if (!rawJson) {
    throw new Error("No shared Xero grant found in Vault to update.");
  }
  const record = JSON.parse(rawJson);
  const aad = "shared:xero";

  let existingBundle = {};
  try {
    existingBundle = decryptPayload(record.encryptedTokens, aad);
  } catch { }

  const mergedBundle = {
    ...existingBundle,
    accessToken: tokens.accessToken || existingBundle.accessToken,
    refreshToken: tokens.refreshToken || existingBundle.refreshToken,
    idToken: tokens.idToken || existingBundle.idToken,
    ...(tokens.scope ? { scope: tokens.scope } : {})
  };
  if (tokens.scope) {
    record.scope = tokens.scope;
  } else if (!record.scope && mergedBundle.scope) {
    record.scope = mergedBundle.scope;
  }

  const wasConnected = record.status === "connected" && !record.reconnectRequired;
  const now = Date.now();
  const expiresInMs = (tokens.expiresIn || 1800) * 1000;
  record.expiresAt = tokens.expiresAt || (now + expiresInMs);
  record.encryptedTokens = encryptPayload(mergedBundle, aad);
  record.lastRefreshedAt = new Date(now).toISOString();
  record.updatedAt = new Date(now).toISOString();
  record.status = "connected";
  record.reconnectRequired = false;

  await redisClient.set(SHARED_XERO_KEY, JSON.stringify(record));
  setVaultL1_(SHARED_XERO_KEY, JSON.stringify(record));
  await syncVaultRecordToSupabase("__shared_xero__", "xero", record);
  if (!wasConnected) {
    await invalidateIntegrationsCache();
  }
  console.log(`🔄 Vault: Central Shared Xero grant refreshed. Fresh for ${Math.round(expiresInMs / 60000)}m.`);
  return record;
}

/**
 * Links a specific client to the Central Shared Xero Grant.
 */
export async function linkClientToSharedXero({
  clientKey,
  clientName,
  masterSheetId,
  tenantId,
  tenantName,
  availableTenants = []
}) {
  const cleanClient = normalizeKey(clientKey);
  const cleanMasterId = normalizeVaultMasterSheetId_(masterSheetId);
  const redisKey = getVaultRedisKey(cleanClient, "xero");

  const now = Date.now();
  const record = {
    tool: "xero",
    clientKey: cleanClient,
    clientName: clientName || cleanClient,
    masterSheetId: cleanMasterId,
    tenantId: tenantId || "",
    tenantName: tenantName || "",
    status: "connected",
    isSharedGrant: true,
    metadata: {
      isSharedGrant: true,
      tenantId: tenantId || "",
      tenantName: tenantName || "",
      availableTenants: availableTenants.map(t => ({
        tenantId: t.tenantId,
        tenantName: t.tenantName
      }))
    },
    updatedAt: new Date(now).toISOString(),
    lastRefreshedAt: new Date(now).toISOString()
  };

  await redisClient.set(redisKey, JSON.stringify(record));
  setVaultL1_(redisKey, JSON.stringify(record));
  await syncVaultRecordToSupabase(cleanClient, "xero", record);

  if (cleanMasterId) {
    const sheetKey = getSheetIndexRedisKey(cleanMasterId, "xero");
    await redisClient.set(sheetKey, redisKey);
    setVaultL1_(sheetKey, redisKey);
  }

  console.log(`🔗 Vault: Linked ${cleanClient} to shared Xero tenant: "${tenantName}" (${tenantId})`);
  await invalidateIntegrationsCache();
  return record;
}

/**
 * Saves or updates integration credentials in the Vault.
 * 
 * @param {Object} params
 * @param {string} params.clientKey Unique client identifier (name or workspace slug)
 * @param {string} params.clientName Human-readable client name
 * @param {string} params.masterSheetId Client's master spreadsheet ID
 * @param {string} params.tool Integration name (e.g., 'xero', 'quickbooks', 'clickup')
 * @param {Object} [params.tokens] Token bundle { accessToken, refreshToken, idToken, expiresIn }
 * @param {Object} params.metadata Metadata { tenantId, tenantName, scopes, ... }
 * @returns {Promise<Object>} Summary of stored connection
 */
export async function saveIntegrationTokens({
  clientKey,
  clientName,
  masterSheetId,
  tool,
  tokens = null,
  metadata = {}
}) {
  if (!clientKey || !tool) {
    throw new Error("Missing required parameters for saveIntegrationTokens");
  }

  const cleanClient = normalizeKey(clientKey);
  const cleanTool = normalizeKey(tool);
  const cleanMasterId = normalizeVaultMasterSheetId_(masterSheetId);
  const aad = `${cleanClient}:${cleanTool}`;

  // If this is a client link to a shared grant, tokens can be null
  const isSharedGrant = Boolean(metadata.isSharedGrant);
  if (!tokens && !isSharedGrant) {
    throw new Error("Missing tokens parameter for saveIntegrationTokens (non-shared grant)");
  }

  // Calculate expiry timestamp (preserve existing expiresAt on metadata-only re-saves with the same accessToken)
  const now = Date.now();
  let preservedExpiresAt = 0;
  if ((!tokens || (!tokens.expiresAt && !tokens.expiresIn)) && tokens?.accessToken) {
    try {
      const existingRaw = await redisClient.get(getVaultRedisKey(cleanClient, cleanTool));
      if (existingRaw) {
        const existingRec = JSON.parse(existingRaw);
        if (existingRec?.encryptedTokens && existingRec.expiresAt > 0) {
          const existingDec = decryptPayload(existingRec.encryptedTokens, aad);
          if (existingDec?.accessToken && existingDec.accessToken === tokens.accessToken) {
            preservedExpiresAt = Number(existingRec.expiresAt);
          }
        }
      }
    } catch { }
  }
  const expiresInMs = ((tokens && tokens.expiresIn) || 1800) * 1000;
  const expiresAt = (tokens && tokens.expiresAt) || preservedExpiresAt || (now + expiresInMs);

  let encryptedTokens = "";
  if (tokens) {
    const sensitiveBundle = {
      accessToken: tokens.accessToken || "",
      refreshToken: tokens.refreshToken || "",
      idToken: tokens.idToken || "",
      scope: tokens.scope || metadata.scope || "",
      ...(tokens.azureClientSecret ? { azureClientSecret: tokens.azureClientSecret } : {}),
    };
    encryptedTokens = encryptPayload(sensitiveBundle, aad);
  }

  const tenantId = metadata.tenantId || metadata.realmId || "";
  const tenantName = metadata.tenantName || metadata.companyName || "";
  const realmId = metadata.realmId || metadata.tenantId || "";
  const companyName = metadata.companyName || metadata.tenantName || "";

  // Store non-sensitive metadata alongside ciphertext
  const record = {
    tool: cleanTool,
    clientKey: cleanClient,
    clientName: clientName || cleanClient,
    masterSheetId: cleanMasterId,
    tenantId,
    tenantName,
    realmId,
    companyName,
    status: metadata.status === "tenant_selection_required" && !tenantId ? "tenant_selection_required" : "connected",
    scope: (tokens && tokens.scope) || metadata.scope || "",
    isSharedGrant,
    expiresAt,
    encryptedTokens,
    metadata,
    createdAt: metadata.createdAt || new Date(now).toISOString(),
    updatedAt: new Date(now).toISOString(),
    lastRefreshedAt: new Date(now).toISOString(),
    lastUsedAt: null
  };

  const redisKey = getVaultRedisKey(cleanClient, cleanTool);
  const recordJson = JSON.stringify(record);
  await redisClient.set(redisKey, recordJson);
  setVaultL1_(redisKey, recordJson);
  await syncVaultRecordToSupabase(cleanClient, cleanTool, record);

  // If masterSheetId is provided, maintain secondary lookup index for GAS Token Broker
  if (cleanMasterId) {
    const sheetKey = getSheetIndexRedisKey(cleanMasterId, cleanTool);
    await redisClient.set(sheetKey, redisKey);
    setVaultL1_(sheetKey, redisKey);
  }

  console.log(`🔒 Vault: Successfully stored credentials for ${cleanClient} [${cleanTool}]. Shared: ${isSharedGrant}, Tenant: ${companyName || tenantName || realmId || tenantId || "N/A"}`);
  await invalidateIntegrationsCache();

  return {
    success: true,
    tool: cleanTool,
    clientKey: cleanClient,
    clientName: record.clientName,
    tenantId: record.tenantId,
    tenantName: record.tenantName,
    realmId: record.realmId,
    companyName: record.companyName,
    status: record.status,
    isSharedGrant,
    expiresAt: record.expiresAt
  };
}

/**
 * Retrieves integration credentials, resolving via clientKey or masterSheetId.
 * Automatically decrypts tokens and seamlessly falls back to the Central Shared Xero Grant.
 * 
 * @param {Object} params
 * @param {string} [params.clientKey]
 * @param {string} [params.masterSheetId]
 * @param {string} params.tool
 * @returns {Promise<Object|null>}
 */
export async function getIntegrationTokens(arg1, arg2, arg3) {
  let clientKey = null;
  let masterSheetId = null;
  let tool = null;
  let bypassL1 = false;

  if (typeof arg1 === "object" && arg1 !== null) {
    clientKey = arg1.clientKey;
    masterSheetId = normalizeVaultMasterSheetId_(arg1.masterSheetId);
    tool = arg1.tool;
    bypassL1 = Boolean(arg1.bypassL1);
  } else {
    clientKey = arg1;
    tool = arg2;
    masterSheetId = normalizeVaultMasterSheetId_(arg3);
  }

  const cleanTool = normalizeKey(tool);
  let redisKey = null;

  if (clientKey) {
    redisKey = getVaultRedisKey(clientKey, cleanTool);
  } else if (masterSheetId) {
    const sheetIndexKey = getSheetIndexRedisKey(masterSheetId, cleanTool);
    redisKey = bypassL1 ? null : getVaultL1_(sheetIndexKey);
    if (!redisKey) {
      redisKey = await redisClient.get(sheetIndexKey);
      if (redisKey) setVaultL1_(sheetIndexKey, redisKey);
    }

    // Fallback: If sheet index is missing in Redis, resolve clientName from Supabase directory
    if (!redisKey) {
      try {
        const resolvedName = await resolveClientNameBySheetId(null, masterSheetId);
        if (resolvedName) {
          const fallbackKey = getVaultRedisKey(resolvedName, cleanTool);
          const rawCheck = (bypassL1 ? null : getVaultL1_(fallbackKey)) || await redisClient.get(fallbackKey);
          if (rawCheck) {
            setVaultL1_(fallbackKey, rawCheck);
            redisKey = fallbackKey;
            await redisClient.set(sheetIndexKey, fallbackKey);
            setVaultL1_(sheetIndexKey, fallbackKey);
            console.log(`🔗 Vault: Auto-healed sheet index for "${resolvedName}" [${cleanTool}] -> ${masterSheetId}`);
          }
        }
      } catch (fallbackErr) {
        console.warn("⚠️ Vault sheet fallback resolution note:", fallbackErr.message);
      }
    }
  }

  let record = null;
  if (redisKey) {
    let rawJson = bypassL1 ? null : getVaultL1_(redisKey);
    if (!rawJson) {
      rawJson = await redisClient.get(redisKey);
      if (rawJson) setVaultL1_(redisKey, rawJson);
    }
    if (rawJson) {
      try {
        record = JSON.parse(rawJson);
      } catch { }
    }
  }
  if (!record) {
    record = await loadVaultRecordFromSupabase_({ clientKey, masterSheetId, tool: cleanTool });
  }

  if (record && clientKey && clientKey !== "__shared_xero__") {
    const recClientKey = normalizeKey(record.clientKey || "");
    const expectedClientKey = normalizeKey(clientKey);
    if (recClientKey && expectedClientKey && recClientKey !== expectedClientKey) {
      console.warn(`⚠️ Vault clientKey mismatch for tool ${cleanTool}: expected "${expectedClientKey}", got "${recClientKey}"`);
      record = null;
    }
  }

  // 1. If tool is Xero: Check if client uses or should use the Central Shared Xero Grant
  if (cleanTool === "xero") {
    // If the record exists and is dedicated (has encryptedTokens and is NOT marked isSharedGrant)
    const isDedicated = Boolean(record && !record.isSharedGrant && record.encryptedTokens);
    if (isDedicated) {
      let decryptedBundle = null;
      let decryptFailed = false;
      try {
        const expectedAadKey =
          clientKey && clientKey !== "__shared_xero__"
            ? normalizeKey(clientKey)
            : normalizeKey(record.clientKey);
        const aad = `${expectedAadKey}:${cleanTool}`;
        decryptedBundle = decryptPayload(record.encryptedTokens, aad);
      } catch (err) {
        decryptFailed = true;
        console.warn(`Dedicated Xero token decrypt failed for ${record.clientKey}:`, err.message);
      }
      return {
        tool: record.tool,
        clientKey: record.clientKey,
        clientName: record.clientName,
        masterSheetId: record.masterSheetId,
        tenantId: record.tenantId || "",
        tenantName: record.tenantName || "",
        status: decryptFailed ? "reconnect_required" : record.status,
        reconnectRequired: Boolean(decryptFailed || record.reconnectRequired || record.status === "reconnect_required"),
        lastError: decryptFailed ? "Vault token decryption failed" : (record.lastError || null),
        expiresAt: record.expiresAt,
        tokens: decryptedBundle,
        scope: decryptedBundle?.scope || record.scope || record.metadata?.scope || "",
        isSharedGrant: false,
        metadata: record.metadata || {},
        updatedAt: record.updatedAt,
        lastRefreshedAt: record.lastRefreshedAt
      };
    }

    // Otherwise, check Central Shared Xero Grant strictly by explicit bound tenantId UUID (never fuzzy client name)
    const sharedGrant = await getSharedXeroGrant({ bypassL1 });
    if (sharedGrant && sharedGrant.status === "connected" && sharedGrant.tokens) {
      const matchedTenant = await resolveExplicitSharedXeroTenant_({
        record,
        clientKey,
        masterSheetId,
        availableTenants: sharedGrant.availableTenants
      });

      if (matchedTenant) {
        const tenantId = matchedTenant.tenantId;
        const tenantName = matchedTenant.tenantName;
        const cleanClient = normalizeKey(clientKey || record?.clientKey || tenantName);
        const displayName = record?.clientName || clientKey || tenantName;

        return {
          tool: "xero",
          clientKey: cleanClient,
          clientName: displayName,
          masterSheetId: masterSheetId || record?.masterSheetId || "",
          tenantId,
          tenantName,
          status: "connected",
          expiresAt: sharedGrant.expiresAt,
          tokens: sharedGrant.tokens,
          scope: sharedGrant.tokens?.scope || sharedGrant.scope || "",
          isSharedGrant: true,
          metadata: {
            isSharedGrant: true,
            tenantId,
            tenantName,
            availableTenants: sharedGrant.availableTenants
          },
          updatedAt: sharedGrant.updatedAt,
          lastRefreshedAt: sharedGrant.lastRefreshedAt
        };
      }
    }

    // Client is neither in shared grant nor has a valid connected dedicated grant
    return null;
  }

  if (!record) return null;

  try {
    const expectedAadKey =
      clientKey && clientKey !== "__shared_xero__"
        ? normalizeKey(clientKey)
        : normalizeKey(record.clientKey);
    const aad = `${expectedAadKey}:${cleanTool}`;
    const decryptedBundle = record.encryptedTokens ? decryptPayload(record.encryptedTokens, aad) : null;

    return {
      tool: record.tool,
      clientKey: record.clientKey,
      clientName: record.clientName,
      masterSheetId: record.masterSheetId,
      tenantId: record.tenantId || record.realmId || "",
      tenantName: record.tenantName || record.companyName || "",
      realmId: record.realmId || record.tenantId || "",
      companyName: record.companyName || record.tenantName || "",
      status: record.status,
      reconnectRequired: Boolean(record.reconnectRequired || record.status === "reconnect_required"),
      lastError: record.lastError || null,
      expiresAt: record.expiresAt,
      tokens: decryptedBundle,
      scope: decryptedBundle?.scope || record.scope || record.metadata?.scope || "",
      isSharedGrant: Boolean(record.isSharedGrant),
      metadata: record.metadata || {},
      updatedAt: record.updatedAt,
      lastRefreshedAt: record.lastRefreshedAt
    };
  } catch (err) {
    console.error(`🚨 Vault decryption failure for key ${redisKey}:`, err.message);
    throw new Error(`Vault decryption failed: ${err.message}`);
  }
}

/**
 * Updates tokens in-place (e.g. after automated refresh) without wiping metadata.
 * Automatically synchronizes with Central Shared Xero Grant when applicable.
 */
export async function updateRefreshedTokens({ clientKey, masterSheetId = "", tool, tokens, newTenantId = null }) {
  const cleanClient = normalizeKey(clientKey);
  const cleanTool = normalizeKey(tool);
  const cleanMasterId = normalizeVaultMasterSheetId_(masterSheetId);
  let redisKey = cleanClient ? getVaultRedisKey(cleanClient, cleanTool) : null;
  if (!redisKey && cleanMasterId) {
    const sheetIndexKey = getSheetIndexRedisKey(cleanMasterId, cleanTool);
    redisKey = await redisClient.get(sheetIndexKey);
  }
  let rawJson = redisKey ? await redisClient.get(redisKey) : null;

  // If no client-specific record in Redis, fall back to Supabase before giving up:
  if (!rawJson) {
    if (cleanTool === "xero" && (cleanClient === "advisor" || cleanClient === "shared")) {
      return await updateSharedXeroGrantTokens(tokens);
    }
    const sbRecord = await loadVaultRecordFromSupabase_({
      clientKey: cleanClient,
      masterSheetId: cleanMasterId,
      tool: cleanTool,
    });
    if (sbRecord) {
      rawJson = JSON.stringify(sbRecord);
    } else {
      throw new Error(`Cannot update tokens: No existing integration record found for ${cleanClient || cleanMasterId}:${cleanTool}`);
    }
  }

  const record = JSON.parse(rawJson);
  const effectiveClient = cleanClient || normalizeKey(record.clientKey);
  const effectiveRedisKey = effectiveClient ? getVaultRedisKey(effectiveClient, cleanTool) : redisKey;

  // CRITICAL ISOLATION RULE:
  // ONLY update the Central Shared Advisor Grant if this specific client record is EXPLICITLY marked as isSharedGrant!
  // Dedicated client connections (e.g. The Anteroom) MUST NEVER touch, overwrite, or synchronize with the Shared Grant.
  if (cleanTool === "xero" && record.isSharedGrant) {
    await updateSharedXeroGrantTokens(tokens);
  }

  const wasConnected = record.status === "connected" && !record.reconnectRequired && (!newTenantId || record.tenantId === newTenantId);
  const now = Date.now();
  const expiresInMs = (tokens.expiresIn || 1800) * 1000;
  record.expiresAt = tokens.expiresAt || (now + expiresInMs);
  record.lastRefreshedAt = new Date(now).toISOString();
  record.updatedAt = new Date(now).toISOString();
  record.status = "connected";
  record.reconnectRequired = false;
  record.lastError = null;

  if (newTenantId) {
    record.tenantId = newTenantId;
  }

  if (!record.isSharedGrant && record.encryptedTokens && effectiveClient) {
    const aad = `${effectiveClient}:${cleanTool}`;
    let existingBundle = {};
    try {
      existingBundle = decryptPayload(record.encryptedTokens, aad);
    } catch { }

    const mergedBundle = {
      ...existingBundle,
      accessToken: tokens.accessToken || existingBundle.accessToken,
      refreshToken: tokens.refreshToken || existingBundle.refreshToken,
      idToken: tokens.idToken || existingBundle.idToken,
      ...(tokens.scope ? { scope: tokens.scope } : {})
    };
    if (tokens.scope) {
      record.scope = tokens.scope;
    } else if (!record.scope && mergedBundle.scope) {
      record.scope = mergedBundle.scope;
    }
    record.encryptedTokens = encryptPayload(mergedBundle, aad);
  }

  const recordJson = JSON.stringify(record);
  if (effectiveRedisKey) {
    await redisClient.set(effectiveRedisKey, recordJson);
    setVaultL1_(effectiveRedisKey, recordJson);
  }
  if (effectiveClient) {
    await syncVaultRecordToSupabase(effectiveClient, cleanTool, record);
  }
  if (!wasConnected) {
    await invalidateIntegrationsCache();
  }
  console.log(`🔄 Vault: Refreshed tokens persisted for ${effectiveClient || cleanMasterId} [${cleanTool}]. Dedicated: ${!record.isSharedGrant}, Expires in ${Math.round(expiresInMs / 60000)}m.`);
  return record;
}

/**
 * Returns non-sensitive connection status (for UI display or status checks).
 * Does not decrypt tokens. Seamlessly resolves Shared Xero Grant status.
 */
export async function getIntegrationStatus({
  clientKey,
  masterSheetId = undefined,
  tool,
  preloadedSharedXeroGrant = undefined,
}) {
  const cleanTool = normalizeKey(tool);
  const cleanMasterId = normalizeVaultMasterSheetId_(masterSheetId);
  let redisKey = null;

  if (clientKey) {
    redisKey = getVaultRedisKey(clientKey, cleanTool);
  } else if (cleanMasterId) {
    const sheetIndexKey = getSheetIndexRedisKey(cleanMasterId, cleanTool);
    redisKey = await redisClient.get(sheetIndexKey);

    // Fallback: If sheet index is missing in Redis, resolve clientName from Supabase directory
    if (!redisKey) {
      try {
        const resolvedName = await resolveClientNameBySheetId(null, cleanMasterId);
        if (resolvedName) {
          const fallbackKey = getVaultRedisKey(resolvedName, cleanTool);
          const rawCheck = await redisClient.get(fallbackKey);
          if (rawCheck) {
            redisKey = fallbackKey;
            await redisClient.set(sheetIndexKey, fallbackKey);
            console.log(`🔗 Vault: Auto-healed status index for "${resolvedName}" [${cleanTool}] -> ${cleanMasterId}`);
          }
        }
      } catch (fallbackErr) {
        console.warn("⚠️ Vault status sheet fallback resolution note:", fallbackErr.message);
      }
    }
  }

  let record = null;
  if (redisKey) {
    const rawJson = await redisClient.get(redisKey);
    if (rawJson) {
      try {
        record = JSON.parse(rawJson);
      } catch { }
    }
  }
  if (!record) {
    record = await loadVaultRecordFromSupabase_({ clientKey, masterSheetId: cleanMasterId, tool: cleanTool });
  }

  // 1. For Xero: Handle dedicated client grants vs Central Shared Advisor Grant
  if (cleanTool === "xero") {
    // If dedicated non-shared record exists:
    if (record && !record.isSharedGrant) {
      const isReconnectRequired = record.status === "reconnect_required" || Boolean(record.reconnectRequired);
      const needsTenantSelection = !record.tenantId && record.status === "tenant_selection_required";
      const isConnected = record.status === "connected" && !isReconnectRequired && !needsTenantSelection;
      const isExpired = record.expiresAt && Date.now() > record.expiresAt;

      return {
        connected: isConnected,
        tool: "xero",
        clientKey: record.clientKey,
        clientName: record.clientName,
        tenantId: record.tenantId || "",
        tenantName: record.tenantName || "",
        status: isReconnectRequired
          ? "reconnect_required"
          : needsTenantSelection
            ? "tenant_selection_required"
            : record.status,
        reconnectRequired: isReconnectRequired,
        isExpired,
        expiresAt: record.expiresAt,
        isSharedGrant: false,
        lastRefreshedAt: record.lastRefreshedAt,
        updatedAt: record.updatedAt,
        lastError: record.lastError || null,
        availableTenants: record.metadata?.availableTenants || [],
        metadata: record.metadata || {}
      };
    }

    const sharedGrant =
      preloadedSharedXeroGrant !== undefined
        ? preloadedSharedXeroGrant
        : await getSharedXeroGrant();
    const isSharedClient = Boolean(record?.isSharedGrant);

    if (isSharedClient || (!record && sharedGrant)) {
      if (!sharedGrant || sharedGrant.status !== "connected" || sharedGrant.reconnectRequired) {
        return {
          connected: false,
          tool: "xero",
          clientKey: record?.clientKey || clientKey || "",
          clientName: record?.clientName || clientKey || "",
          tenantId: record?.tenantId || "",
          tenantName: record?.tenantName || "",
          status: "reconnect_required",
          reconnectRequired: true,
          isSharedGrant: true,
          error: "Central Advisor Xero Account requires re-authorisation."
        };
      }

      // Shared grant is active: require explicit bound tenantId UUID (fuzzy match used only as UI suggestion)
      const matchedTenant = await resolveExplicitSharedXeroTenant_({
        record,
        clientKey,
        masterSheetId: cleanMasterId,
        availableTenants: sharedGrant.availableTenants
      });
      const suggestedTenant =
        !matchedTenant && (clientKey || record?.clientKey || record?.clientName)
          ? matchTenantToClient(record?.clientName || clientKey || record?.clientKey, sharedGrant.availableTenants)
          : null;

      if (matchedTenant) {
        const tenantId = matchedTenant.tenantId;
        const tenantName = matchedTenant.tenantName;
        const isExpired = sharedGrant.expiresAt && Date.now() > sharedGrant.expiresAt;

        return {
          connected: true,
          tool: "xero",
          clientKey: record?.clientKey || normalizeKey(clientKey || tenantName),
          clientName: record?.clientName || clientKey || tenantName,
          tenantId,
          tenantName,
          status: "connected",
          reconnectRequired: false,
          isExpired,
          expiresAt: sharedGrant.expiresAt,
          isSharedGrant: true,
          availableTenants: sharedGrant.availableTenants || [],
          lastRefreshedAt: sharedGrant.lastRefreshedAt,
          updatedAt: sharedGrant.updatedAt,
          metadata: {
            isSharedGrant: true,
            tenantId,
            tenantName,
            availableTenants: sharedGrant.availableTenants || []
          }
        };
      } else if (!record?.tenantId) {
        return {
          connected: false,
          tool: "xero",
          clientKey: clientKey || record?.clientKey || "",
          clientName: record?.clientName || clientKey || "",
          tenantId: "",
          tenantName: "",
          status: "tenant_selection_required",
          reconnectRequired: false,
          isSharedGrant: true,
          suggestedTenant: suggestedTenant ? { tenantId: suggestedTenant.tenantId, tenantName: suggestedTenant.tenantName } : null,
          availableTenants: sharedGrant.availableTenants || []
        };
      } else {
        // Shared grant is active, but THIS client's organisation is NOT authorized in Xero!
        return {
          connected: false,
          tool: "xero",
          clientKey: clientKey || record?.clientKey || "",
          clientName: record?.clientName || clientKey || "",
          tenantId: record?.tenantId || "",
          tenantName: record?.tenantName || "",
          status: "not_connected",
          reconnectRequired: true,
          isSharedGrant: true,
          notInAdvisorGrant: true,
          error: `Organisation "${record?.tenantName || record?.tenantId || clientKey}" is not authorized under the Central Advisor Account.`,
          availableTenants: sharedGrant.availableTenants || []
        };
      }
    }
  }

  if (!record) {
    return { connected: false, tool: cleanTool };
  }

  try {
    const isExpired = record.expiresAt && Date.now() > record.expiresAt;
    const isReconnectRequired = record.status === "reconnect_required" || Boolean(record.reconnectRequired);
    const isConnected = record.status === "connected" && !isReconnectRequired;

    return {
      connected: isConnected,
      tool: record.tool,
      clientKey: record.clientKey,
      clientName: record.clientName,
      tenantId: record.tenantId || record.realmId || "",
      tenantName: record.tenantName || record.companyName || "",
      realmId: record.realmId || record.tenantId || "",
      companyName: record.companyName || record.tenantName || "",
      status: record.status,
      reconnectRequired: isReconnectRequired,
      isExpired,
      expiresAt: record.expiresAt,
      isSharedGrant: Boolean(record.isSharedGrant),
      lastRefreshedAt: record.lastRefreshedAt,
      updatedAt: record.updatedAt,
      lastError: record.lastError || null,
      availableTenants: record.metadata?.availableTenants || [],
      metadata: record.metadata || {}
    };
  } catch (err) {
    return { connected: false, tool: cleanTool, error: err.message };
  }
}

/**
 * Marks an integration as reconnect_required when token refresh fails with invalid_grant.
 */
export async function markIntegrationReconnectRequired({ clientKey, masterSheetId = undefined, tool, error = "", isSharedGrant = false }) {
  const cleanTool = normalizeKey(tool);
  const cleanMasterId = normalizeVaultMasterSheetId_(masterSheetId);

  let redisKey = null;
  if (clientKey) {
    redisKey = getVaultRedisKey(clientKey, cleanTool);
  } else if (cleanMasterId) {
    const sheetIndexKey = getSheetIndexRedisKey(cleanMasterId, cleanTool);
    redisKey = await redisClient.get(sheetIndexKey);
  }

  let record = null;
  if (redisKey) {
    const rawJson = await redisClient.get(redisKey);
    if (rawJson) {
      try {
        record = JSON.parse(rawJson);
      } catch (err) {
        console.error(`Failed to parse cached vault record for ${redisKey}:`, err);
      }
    }
  }
  if (!record) {
    record = await loadVaultRecordFromSupabase_({
      clientKey: clientKey ? normalizeKey(clientKey) : "",
      masterSheetId: cleanMasterId,
      tool: cleanTool,
    }).catch(() => null);
  }

  if (record) {
    try {
      const effectiveKey = record.clientKey ? normalizeKey(record.clientKey) : normalizeKey(clientKey || "");
      const targetRedisKey = redisKey || (effectiveKey ? getVaultRedisKey(effectiveKey, cleanTool) : null);
      record.status = "reconnect_required";
      record.reconnectRequired = true;
      record.lastError = String(error || "");
      record.updatedAt = new Date().toISOString();
      if (targetRedisKey) {
        await redisClient.set(targetRedisKey, JSON.stringify(record));
        clearVaultL1_(targetRedisKey);
      }
      if (effectiveKey) {
        await syncVaultRecordToSupabase(effectiveKey, cleanTool, record);
      }
      console.log(`⚠️ Vault: Marked ${effectiveKey || cleanMasterId} [${cleanTool}] as reconnect_required.`);
    } catch (err) {
      console.error(`Failed to mark reconnect_required for ${redisKey || cleanMasterId}:`, err);
    }
  }

  // ONLY mark shared grant as reconnect_required if the failing connection was explicitly using the shared grant!
  if (cleanTool === "xero" && (isSharedGrant || record?.isSharedGrant)) {
    const rawShared = await redisClient.get(SHARED_XERO_KEY);
    let sharedRec = null;
    if (rawShared) {
      try { sharedRec = JSON.parse(rawShared); } catch { }
    } else {
      sharedRec = await loadVaultRecordFromSupabase_({ clientKey: "__shared_xero__", tool: "xero" }).catch(() => null);
    }
    if (sharedRec) {
      try {
        sharedRec.status = "reconnect_required";
        sharedRec.reconnectRequired = true;
        sharedRec.lastError = String(error || "");
        sharedRec.updatedAt = new Date().toISOString();
        await redisClient.set(SHARED_XERO_KEY, JSON.stringify(sharedRec));
        clearVaultL1_(SHARED_XERO_KEY);
        await syncVaultRecordToSupabase("__shared_xero__", "xero", sharedRec);
        console.log("⚠️ Vault: Marked central shared Xero grant as reconnect_required.");
      } catch { }
    }
  }

  await invalidateIntegrationsCache();
  return record;
}

/**
 * Deletes integration credentials (Disconnect / Revoke).
 */
export async function deleteIntegrationTokens(arg1, arg2, arg3) {
  let clientKey = null;
  let masterSheetId = null;
  let tool = null;

  if (typeof arg1 === "object" && arg1 !== null) {
    clientKey = arg1.clientKey;
    masterSheetId = normalizeVaultMasterSheetId_(arg1.masterSheetId);
    tool = arg1.tool;
  } else {
    clientKey = arg1;
    tool = arg2;
    masterSheetId = normalizeVaultMasterSheetId_(arg3);
  }

  const cleanTool = normalizeKey(tool);
  let redisKey = null;
  let sheetKey = null;

  if (clientKey) {
    redisKey = getVaultRedisKey(clientKey, cleanTool);
  }

  if (masterSheetId) {
    sheetKey = getSheetIndexRedisKey(masterSheetId, cleanTool);
    if (!redisKey) {
      redisKey = await redisClient.get(sheetKey);
    }
  }

  if (redisKey) {
    const raw = await redisClient.get(redisKey);
    if (raw) {
      try {
        const parsed = JSON.parse(raw);
        if (parsed.masterSheetId && !sheetKey) {
          sheetKey = getSheetIndexRedisKey(parsed.masterSheetId, cleanTool);
        }
      } catch { }
    }
    await redisClient.del(redisKey);
    clearVaultL1_(redisKey);
  }

  if (sheetKey) {
    await redisClient.del(sheetKey);
    clearVaultL1_(sheetKey);
  }

  if (isSupabaseConfigured()) {
    const sb = getSupabaseAdmin();
    if (sb) {
      if (clientKey) {
        const cleanClient = normalizeKey(clientKey);
        const { error: delByClientErr } = await sb.from("tenant_integrations").delete().eq("client_key", cleanClient).eq("tool", cleanTool);
        if (delByClientErr) {
          throw new Error(`Vault failed deleting integration tokens for ${cleanClient} [${cleanTool}]: ${delByClientErr.message}`);
        }
      }
      if (masterSheetId) {
        const { error: delBySheetErr } = await sb.from("tenant_integrations").delete().eq("master_sheet_id", masterSheetId).eq("tool", cleanTool);
        if (delBySheetErr) {
          throw new Error(`Vault failed deleting integration tokens for sheet ${masterSheetId} [${cleanTool}]: ${delBySheetErr.message}`);
        }
      }
    }
  }

  await invalidateIntegrationsCache();
  console.log(`🗑️ Vault: Deleted integration tokens for ${clientKey || masterSheetId} [${cleanTool}].`);
  return { success: true };
}

export const removeIntegrationTokens = deleteIntegrationTokens;

/**
 * Deletes the Central Shared Xero Advisor grant from L1 memory cache, Redis, and Supabase.
 */
export async function deleteSharedXeroGrant() {
  if (redisClient?.isOpen) {
    await redisClient.del(SHARED_XERO_KEY).catch(() => { });
  }
  clearVaultL1_(SHARED_XERO_KEY);

  if (isSupabaseConfigured()) {
    const sb = getSupabaseAdmin();
    if (sb) {
      const { error: delSharedErr } = await sb.from("tenant_integrations").delete().eq("client_key", "__shared_xero__").eq("tool", "xero");
      if (delSharedErr) {
        throw new Error(`Vault failed deleting shared Xero grant: ${delSharedErr.message}`);
      }
    }
  }

  await invalidateIntegrationsCache();
  console.log("🗑️ Vault: Deleted central shared Xero advisor grant.");
  return { success: true };
}

// Module-level in-flight refresh mutex to prevent local container concurrent refresh token collisions
const inFlightRefreshes = new Map();

/**
 * Distributed concurrency mutex using Redis SET NX EX, backed by in-memory deduplication.
 * Prevents single-use refresh token collisions across multiple serverless containers and background workers.
 */
export async function refreshWithConcurrencyLock(lockKey, refreshFn, getLatestTokenFn, options = {}) {
  const redisLockKey = `pulse:lock:refresh:${lockKey}`;
  const bypassLocalCoalescePredicate =
    typeof options?.bypassLocalCoalescePredicate === "function"
      ? options.bypassLocalCoalescePredicate
      : null;
  const effectiveTtlSecs = Math.max(
    25,
    Number(options?.lockTtlSecs) || (lockKey === "xero:shared" ? 45 : 25)
  );
  const minFreshSeconds = Math.max(
    1,
    Number(options?.minFreshSeconds) || (String(lockKey || "").startsWith("sage:") ? 60 : 300)
  );

  // 1. Fast in-process check for local container deduplication (loop until no active waiter or bypass)
  while (inFlightRefreshes.has(lockKey)) {
    const activePromise = inFlightRefreshes.get(lockKey);
    console.log(`⏳ Token Broker: Local refresh already in-flight for "${lockKey}". Awaiting active promise...`);
    const coalesced = await activePromise;
    if (!bypassLocalCoalescePredicate || !bypassLocalCoalescePredicate(coalesced)) {
      return coalesced;
    }
    if (inFlightRefreshes.get(lockKey) === activePromise) {
      break;
    }
    console.log(`🔄 Token Broker: Coalesced result bypassed for forced refresh on "${lockKey}". Running fresh attempt...`);
  }

  const promise = (async () => {
    let hasRedisLock = false;
    const lockToken = crypto.randomUUID();
    try {
      await ensureRedisConnected(500).catch(() => false);
      if (redisClient?.isOpen) {
        // Try to acquire distributed Redis lock (default 25s, 45s for xero:shared)
        const acquired = await redisClient.set(redisLockKey, lockToken, { NX: true, EX: effectiveTtlSecs });
        if (!acquired) {
          console.log(`🔒 Token Broker: Another worker holds distributed lock for "${lockKey}". Waiting for fresh token...`);
          // Spin-wait for up to ~18 seconds for the active worker to finish and persist fresh tokens
          for (let attempt = 0; attempt < 60; attempt++) {
            await new Promise(r => setTimeout(r, 300));
            if (getLatestTokenFn) {
              const fresh = await getLatestTokenFn();
              if (fresh && fresh.expiresIn >= minFreshSeconds) {
                console.log(`✅ Token Broker: Obtained fresh token refreshed by concurrent worker for "${lockKey}".`);
                return fresh;
              }
            }
          }
          // Try once more to claim the lock in case the prior holder exited after releasing it
          const retryAcquired = await redisClient.set(redisLockKey, lockToken, { NX: true, EX: effectiveTtlSecs });
          if (!retryAcquired) {
            if (getLatestTokenFn) {
              const freshFinal = await getLatestTokenFn();
              if (freshFinal && freshFinal.expiresIn >= minFreshSeconds) {
                return freshFinal;
              }
            }
            console.warn(`⚠️ Token Broker: Distributed lock wait timeout for "${lockKey}". Refusing unlocked concurrent refresh.`);
            const contentionErr = new Error(`OAuth token refresh already in progress for "${lockKey}"; retry shortly.`);
            contentionErr.code = "TOKEN_REFRESH_CONTENTION";
            contentionErr.retryable = true;
            throw contentionErr;
          }
          hasRedisLock = true;
        } else {
          hasRedisLock = true;
        }
      }

      return await refreshFn();
    } finally {
      if (hasRedisLock && redisClient?.isOpen) {
        try {
          if (typeof redisClient.eval === "function") {
            await redisClient.eval(
              "if redis.call('get', KEYS[1]) == ARGV[1] then return redis.call('del', KEYS[1]) else return 0 end",
              { keys: [redisLockKey], arguments: [lockToken] }
            );
          } else {
            const current = await redisClient.get(redisLockKey);
            if (current === lockToken) await redisClient.del(redisLockKey);
          }
        } catch (_) { }
      }
      if (inFlightRefreshes.get(lockKey) === promise) {
        inFlightRefreshes.delete(lockKey);
      }
    }
  })();

  inFlightRefreshes.set(lockKey, promise);
  return await promise;
}

/**
 * Returns true if an OAuth refresh error indicates the stored grant/refresh token
 * is invalid, expired, revoked, or otherwise requires interactive re-authorisation.
 */
export function isOAuthReconnectError(errOrMessage) {
  const status = Number(errOrMessage?.status || errOrMessage?.statusCode || 0);
  if (status === 429 || (status >= 500 && status <= 599)) {
    return false;
  }
  const msg = String(errOrMessage?.message || errOrMessage || "").toLowerCase();
  const hasExplicitGrantRevocation =
    msg.includes("invalid_grant") ||
    msg.includes("invalid_client") ||
    msg.includes("revoked") ||
    msg.includes("consumed");
  if (!hasExplicitGrantRevocation) {
    if (
      /\b(?:http\s*\/?\s*|status\s*:?\s*)(?:429|50[0-4])\b/.test(msg) ||
      msg.includes("too many requests") ||
      msg.includes("bad gateway") ||
      msg.includes("service unavailable") ||
      msg.includes("gateway timeout") ||
      msg.includes("econnreset") ||
      msg.includes("etimedout") ||
      msg.includes("enotfound") ||
      msg.includes("fetch failed")
    ) {
      return false;
    }
  }
  return (
    status === 401 ||
    status === 403 ||
    msg.includes("invalid_grant") ||
    msg.includes("invalid_client") ||
    msg.includes("invalid_token") ||
    msg.includes("unauthorized") ||
    msg.includes("revoked") ||
    msg.includes("consumed") ||
    msg.includes("expired") ||
    msg.includes("re-authorize") ||
    msg.includes("re-authorise") ||
    msg.includes("aadsts") ||
    msg.includes("no refresh token")
  );
}

/**
 * Concurrency-safe OAuth refresh helper for stored Vault integrations.
 * Acquires the distributed Redis/in-memory lock, re-checks token freshness,
 * invokes `refreshFn(latestRecord)`, persists new tokens, and marks the Vault
 * record as `reconnect_required` if an OAuth grant failure occurs.
 */
export async function refreshStoredIntegrationToken({
  clientKey,
  masterSheetId = "",
  tool,
  refreshFn,
  bufferSeconds = 300,
  forceRefresh = false,
  markOnAuthFailure = true
}) {
  const cleanTool = normalizeKey(tool);
  const cleanMasterId = normalizeVaultMasterSheetId_(masterSheetId);
  const initialRecord = await getIntegrationTokens({ clientKey, masterSheetId: cleanMasterId, tool: cleanTool });
  if (!initialRecord?.tokens?.accessToken) {
    throw new Error(`No active ${cleanTool} connection found for this client.`);
  }

  const initialAccessToken = String(initialRecord.tokens.accessToken || "");
  const resolvedClientKey = initialRecord.clientKey || normalizeKey(clientKey);
  const isSharedXero = Boolean(initialRecord.isSharedGrant && cleanTool === "xero");
  const lockKey = isSharedXero ? "xero:shared" : `${cleanTool}:${resolvedClientKey}`;

  const getLatest = async (bypassL1 = false) => {
    const latest = await getIntegrationTokens({
      clientKey: resolvedClientKey,
      masterSheetId: cleanMasterId || initialRecord.masterSheetId,
      tool: cleanTool,
      bypassL1
    });
    if (!latest?.tokens?.accessToken) return null;
    const latestExpiresIn = Math.max(0, Math.round(((latest.expiresAt || 0) - Date.now()) / 1000));
    return {
      ...latest,
      accessToken: latest.tokens.accessToken,
      expiresIn: latestExpiresIn
    };
  };

  try {
    return await refreshWithConcurrencyLock(
      lockKey,
      async () => {
        const latest = await getLatest(true);
        if (!latest) {
          throw new Error(`No active ${cleanTool} connection found for this client.`);
        }
        if (!forceRefresh && latest.expiresIn >= bufferSeconds) {
          return {
            accessToken: latest.accessToken,
            expiresIn: latest.expiresIn
          };
        }
        if (
          forceRefresh &&
          String(latest.accessToken || "") !== initialAccessToken &&
          latest.expiresIn >= Math.max(15, Math.min(bufferSeconds, 300))
        ) {
          return {
            accessToken: latest.accessToken,
            expiresIn: latest.expiresIn
          };
        }
        if (!latest.tokens?.refreshToken) {
          throw new Error(`No refresh token available for ${cleanTool} connection. Please re-authorise in Pulse.`);
        }
        const refreshed = await refreshFn(latest);
        if (isSharedXero || latest.isSharedGrant) {
          await updateSharedXeroGrantTokens(refreshed);
        } else {
          await updateRefreshedTokens({
            clientKey: resolvedClientKey,
            tool: cleanTool,
            tokens: refreshed
          });
        }
        return {
          accessToken: refreshed.accessToken,
          expiresIn: refreshed.expiresIn || 3600
        };
      },
      async () => {
        const latest = await getLatest(true);
        if (!latest) return null;
        if (forceRefresh && String(latest.accessToken || "") === initialAccessToken) {
          return null;
        }
        return { accessToken: latest.accessToken, expiresIn: latest.expiresIn };
      },
      {
        lockTtlSecs: isSharedXero ? 45 : 30,
        minFreshSeconds: Math.max(15, Math.min(bufferSeconds, 300)),
        bypassLocalCoalescePredicate: forceRefresh
          ? (res) => !res?.accessToken || String(res.accessToken) === initialAccessToken
          : null,
      }
    );
  } catch (err) {
    if (markOnAuthFailure && isOAuthReconnectError(err)) {
      try {
        await markIntegrationReconnectRequired({
          clientKey: resolvedClientKey,
          masterSheetId: cleanMasterId || initialRecord.masterSheetId,
          tool: cleanTool,
          error: err.message,
          isSharedGrant: isSharedXero
        });
      } catch (_) { }
    }
    throw err;
  }
}

