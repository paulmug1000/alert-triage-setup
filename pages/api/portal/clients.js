import { resolveLiveSessionUser, checkRateLimit, getTrustedClientIp } from "../../../services/authService.js";
import { getSheetsClient, withRetry } from "../../../services/sheetsClient.js";
import { getCanonicalAcSheetId, matchesClientName, isPulseOnlyUser, canAccessPma, installSheetIdBoundary } from "../../../services/userPermissions.js";
import { isSysAdminUser } from "../../../services/sheetTokenService.js";
import { getClientSetupStatusForPortal } from "../../../services/setupService.js";
import { getSupabaseAdmin, isSupabaseControlPlaneActive } from "../../../services/supabaseClient.js";
import { memoryCache } from "../../../services/cacheService.js";
import { redisClient, ensureRedisConnected } from "../../../services/redisClient.js";
import { assertTrustedOrigin, sanitizeSpreadsheetTerms } from "../../../utils/helpers.js";
import { extractPortalMenuFlagsFromFeatureFlags } from "../../../utils/portalMenuFlags.js";

function extractSheetIdFromUrl(url) {
  if (!url) return "";
  const match = String(url).match(/\/d\/([a-zA-Z0-9-_]+)/);
  if (match) return match[1];
  if (/^[a-zA-Z0-9-_]{20,}$/.test(String(url).trim())) return String(url).trim();
  return "";
}

export default async function handler(req, res) {
  if (req.method !== "GET" && req.method !== "POST") {
    return res.status(405).json({ success: false, error: "Method not allowed" });
  }
  if (req.method === "POST" && !assertTrustedOrigin(req, res)) return;

  const sessionUser = await resolveLiveSessionUser(req, res);
  if (!sessionUser) {
    return res.status(401).json({ success: false, error: "Unauthorized: Active session required" });
  }
  installSheetIdBoundary(req, res, sessionUser);

  const rl = await checkRateLimit("portal-clients", sessionUser.email || getTrustedClientIp(req), 120, 60);
  if (!rl.allowed) {
    return res.status(429).json({ success: false, error: "Too many requests. Please retry shortly." });
  }

  try {
    const acId = getCanonicalAcSheetId();
    const bypassCache =
      !sessionUser.isReadOnly &&
      (req.query.bypassCache === "true" || req.body?.bypassCache === true);
    const cacheKey = `pulse:portal:allClients:${acId}`;

    const loadFreshAllClients = async () => {
      let fresh = null;
      if (await isSupabaseControlPlaneActive()) {
        try {
          const sb = getSupabaseAdmin();
          if (sb) {
            const [{ data: dbClients, error: sbErr }, kiRows] = await Promise.all([
              sb
                .from("clients")
                .select("id, client_name, normalized_key, status, metadata, client_sheet_id, master_sheet_id, client_sheet_url")
                .order("client_name", { ascending: true }),
              (async () => {
                try {
                  const { data, error } = await sb
                    .from("tenant_key_info")
                    .select("client_id, client_name, normalized_key, portal_feature_flags");
                  if (error) return [];
                  return Array.isArray(data) ? data : [];
                } catch {
                  return [];
                }
              })(),
            ]);
            if (!sbErr && Array.isArray(dbClients) && dbClients.length > 0) {
              const kiById = new Map();
              const kiByNorm = new Map();
              const kiByName = new Map();
              for (const k of kiRows) {
                if (k.client_id) kiById.set(String(k.client_id), k);
                if (k.normalized_key) kiByNorm.set(String(k.normalized_key).trim().toLowerCase(), k);
                if (k.client_name) kiByName.set(String(k.client_name).trim().toLowerCase(), k);
              }
              fresh = [];
              for (const c of dbClients) {
                const effectiveStatus = String(c?.metadata?.statusOverride || c?.status || "live").trim().toLowerCase();
                if (["inactive", "archived", "suspended"].includes(effectiveStatus)) continue;
                const clientName = String(c.client_name || "").trim();
                const normKey = String(
                  c.normalized_key || clientName.toLowerCase().replace(/[^a-z0-9_-]/g, "_")
                ).trim();
                const clientSheetId =
                  extractSheetIdFromUrl(c.client_sheet_url || c.client_sheet_id) ||
                  String(c.client_sheet_id || "").trim() ||
                  (normKey ? `sb-client-${normKey}` : "");
                const masterSheetId =
                  extractSheetIdFromUrl(c.master_sheet_id) ||
                  String(c.master_sheet_id || "").trim() ||
                  (normKey ? `sb-master-${normKey}` : "");
                if (!clientName) continue;
                if (!clientSheetId && !masterSheetId) continue;
                const metaSetupMode = Boolean(c?.metadata?.setupMode);
                const metaPulseLive = !metaSetupMode || Boolean(c?.metadata?.pulseLive);
                const metaSelfServe = c?.metadata?.selfServeEdition === true;
                const ki =
                  kiById.get(String(c.id)) ||
                  kiByNorm.get(normKey.toLowerCase()) ||
                  kiByName.get(clientName.toLowerCase()) ||
                  null;
                const menuFlags = extractPortalMenuFlagsFromFeatureFlags(ki?.portal_feature_flags, {
                  selfServeEdition: metaSelfServe,
                });
                fresh.push({
                  clientId: c.id,
                  clientName,
                  clientSheetId,
                  masterSheetId,
                  _metaSetupMode: metaSetupMode,
                  _metaPulseLive: metaPulseLive,
                  _metaSelfServe: metaSelfServe,
                  hasCash: menuFlags.hasCash,
                  hasBudget: menuFlags.hasBudget,
                  hasTaxes: menuFlags.hasTaxes,
                  hasLeadSourceAnalysis: menuFlags.hasLeadSourceAnalysis,
                });
              }
            }
          }
        } catch (sbLoadErr) {
          console.warn("⚠️ Portal clients Supabase load fallback to sheet:", sbLoadErr.message);
        }
      }

      if (!fresh) {
        const sheets = await getSheetsClient();
        const resp = await withRetry(() =>
          sheets.spreadsheets.values.get({
            spreadsheetId: acId,
            range: "AutoUpdates!A2:N500",
          })
        );

        const rows = resp.data.values || [];
        fresh = [];

        for (const row of rows) {
          const clientName = String(row[0] || "").trim();
          const clientSheetUrl = row[11];
          const masterSheetUrl = row[12];

          if (!clientName || !clientSheetUrl) continue;
          if (clientName.toLowerCase() === "client" || clientName.toLowerCase() === "client name") continue;

          const clientSheetId = extractSheetIdFromUrl(clientSheetUrl);
          const masterSheetId = extractSheetIdFromUrl(masterSheetUrl);

          if (!clientSheetId && !masterSheetId) continue;

          fresh.push({
            clientName,
            clientSheetId,
            masterSheetId,
          });
        }
      }

      memoryCache.set(cacheKey, fresh, 300);
      if (redisClient?.isOpen) {
        redisClient.set(cacheKey, JSON.stringify(fresh), { EX: 86400 }).catch(() => { });
      }
      return fresh;
    };

    const hasValidPortalCacheShape = (list) =>
      Array.isArray(list) &&
      list.every(
        (c) =>
          Boolean(c?.clientId) &&
          (typeof c?._metaSelfServe === "boolean" || typeof c?.selfServeEdition === "boolean") &&
          typeof c?.hasCash === "boolean"
      );
    let usedCache = false;
    let allClients = !bypassCache ? memoryCache.get(cacheKey) : null;
    if (hasValidPortalCacheShape(allClients)) {
      usedCache = true;
    } else {
      allClients = null;
      if (!bypassCache) {
        await ensureRedisConnected(500);
        if (redisClient?.isOpen) {
          try {
            const rawCached = await redisClient.get(cacheKey);
            if (rawCached) {
              const parsedCached = JSON.parse(rawCached);
              if (hasValidPortalCacheShape(parsedCached)) {
                allClients = parsedCached;
                memoryCache.set(cacheKey, allClients, 300);
                usedCache = true;
              }
            }
          } catch (_) { }
        }
      }
    }

    if (!allClients) {
      allClients = await loadFreshAllClients();
    }

    // Role-based scoping:
    // Only Admin can see ALL clients.
    // ClientManager and ClientUser only see their assigned clients.
    const filterAuthorized = (list) => {
      if (sessionUser.isAdmin) return list;
      const assignedList = Array.isArray(sessionUser.assignedClients) ? sessionUser.assignedClients : [];
      return list.filter((c) =>
        assignedList.some((assigned) => matchesClientName(assigned, c.clientName))
      );
    };

    let authorizedClients = filterAuthorized(allClients);

    // Self-heal stale cache: if a non-admin user has assigned clients missing from the cached list, refresh live once
    if (usedCache && !sessionUser.isAdmin) {
      const assignedList = (Array.isArray(sessionUser.assignedClients) ? sessionUser.assignedClients : [])
        .map((a) => String(a || "").trim())
        .filter((a) => a && a !== "*");
      const missingAssigned = assignedList.some(
        (assigned) => !authorizedClients.some((c) => matchesClientName(assigned, c.clientName))
      );
      if (missingAssigned) {
        allClients = await loadFreshAllClients();
        authorizedClients = filterAuthorized(allClients);
      }
    }

    authorizedClients.sort((a, b) => a.clientName.localeCompare(b.clientName));

    // Attach setupMode & pulseLive booleans (and full setupStatus when holding gate applies) so Portal never flashes before SetupHoldingGate
    let setupFlags = authorizedClients.map((c) => {
      const setupMode = Boolean(c._metaSetupMode);
      const pulseLive = setupMode ? Boolean(c._metaPulseLive) : true;
      return { setupMode, pulseLive };
    });
    let setupStatuses = [];
    if (authorizedClients.length > 0) {
      if (redisClient?.isOpen) {
        try {
          const keys = authorizedClients.map(
            (c) => `pulse:setup:${String(c.clientName || "").trim().toLowerCase().replace(/[^a-z0-9_-]/g, "_")}`
          );
          const rawList = await redisClient.mGet(keys);
          setupFlags = rawList.map((raw, idx) => {
            if (!raw) return setupFlags[idx];
            try {
              const parsed = JSON.parse(raw);
              const setupMode = Boolean(parsed?.setupMode);
              const pulseLive = !setupMode || Boolean(parsed?.pulseLive);
              return { setupMode, pulseLive };
            } catch {
              return setupFlags[idx];
            }
          });
        } catch (_) { }
      }
      setupStatuses = await Promise.all(
        authorizedClients.map(async (c, idx) => {
          const flags = setupFlags[idx];
          if (!flags?.setupMode || flags?.pulseLive) return null;
          try {
            return await getClientSetupStatusForPortal({
              clientName: c.clientName,
              masterSheetId: c.masterSheetId,
              clientSheetId: c.clientSheetId,
              sessionUser,
            });
          } catch {
            return null;
          }
        })
      );
    }

    const staffCanAccessPma = canAccessPma(sessionUser);
    const sysAdmin = isSysAdminUser(sessionUser);
    const hideSheetIds = !sysAdmin || isPulseOnlyUser(sessionUser);
    const isSeniorCaller = Boolean(
      sessionUser.isSenior ||
        sessionUser.role === "Senior (Restricted)" ||
        String(sessionUser.role || "").toLowerCase().includes("senior")
    );
    let selfServeMembershipByClientId = new Map();
    if (
      !staffCanAccessPma &&
      !isSeniorCaller &&
      !sessionUser.isReadOnly &&
      authorizedClients.some((c) => c._metaSelfServe || c.selfServeEdition)
    ) {
      try {
        const { listUserWorkspaceMemberships } = await import("../../../services/workspaceMembershipService.js");
        const memberships = await listUserWorkspaceMemberships(sessionUser.email);
        for (const m of memberships || []) {
          if (m?.client_id && (m.membership_role === "owner" || m.membership_role === "collaborator")) {
            selfServeMembershipByClientId.set(String(m.client_id), m.membership_role);
          }
        }
      } catch { }
    }
    const safeClients = authorizedClients.map((c, idx) => {
      const { _metaSetupMode, _metaPulseLive, _metaSelfServe, ...cleanClient } = c;
      const rawSetupMode = Boolean(setupFlags[idx]?.setupMode);
      const pulseLive = setupFlags[idx] ? Boolean(setupFlags[idx].pulseLive) : !rawSetupMode;
      const setupMode = staffCanAccessPma ? rawSetupMode : (rawSetupMode && !pulseLive);
      const setupStatus = setupStatuses[idx] || null;
      const selfServeEdition = Boolean(_metaSelfServe || cleanClient.selfServeEdition || setupStatus?.selfServeEdition);
      const canSelfManageAccounting = Boolean(
        !sessionUser.isReadOnly &&
          !isSeniorCaller &&
          (staffCanAccessPma ||
            (selfServeEdition && selfServeMembershipByClientId.has(String(cleanClient.clientId || ""))))
      );
      const menuFlagFields = {
        ...(typeof cleanClient.hasCash === "boolean" ? { hasCash: cleanClient.hasCash } : {}),
        ...(typeof cleanClient.hasBudget === "boolean" ? { hasBudget: cleanClient.hasBudget } : {}),
        ...(typeof cleanClient.hasTaxes === "boolean" ? { hasTaxes: cleanClient.hasTaxes } : {}),
        ...(typeof cleanClient.hasLeadSourceAnalysis === "boolean" ? { hasLeadSourceAnalysis: cleanClient.hasLeadSourceAnalysis } : {}),
      };
      return hideSheetIds
        ? {
            clientId: cleanClient.clientId,
            clientName: cleanClient.clientName,
            setupMode,
            pulseLive,
            ...menuFlagFields,
            ...(selfServeEdition ? { selfServeEdition: true, canSelfManageAccounting } : {}),
            ...(setupStatus ? { setupStatus } : {}),
          }
        : {
            ...cleanClient,
            setupMode,
            pulseLive,
            ...menuFlagFields,
            ...(selfServeEdition ? { selfServeEdition: true, canSelfManageAccounting } : {}),
            ...(setupStatus ? { setupStatus } : {}),
          };
    });

    return res.status(200).json({
      success: true,
      user: {
        email: sessionUser.email,
        name: sessionUser.name,
        role: sessionUser.role,
        isAdmin: sessionUser.isAdmin,
      },
      clients: safeClients,
    });
  } catch (err) {
    console.error("❌ /api/portal/clients error:", err);
    return res.status(500).json({ success: false, error: sessionUser?.isAdmin ? err.message : sanitizeSpreadsheetTerms(err.message || "Request failed.") });
  }
}
