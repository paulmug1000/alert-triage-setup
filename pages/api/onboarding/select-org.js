import { resolveLiveSessionUser, checkRateLimit, getTrustedClientIp } from "../../../services/authService.js";
import { installApi500TelemetryHook } from "../../../services/apiErrorTelemetryService.js";
import { installSheetIdBoundary } from "../../../services/sheetTokenService.js";
import { isReadOnlySession } from "../../../services/userPermissions.js";
import { canUserManageSelfServeOnboarding } from "../../../services/workspaceMembershipService.js";
import { getIntegrationTokens, saveIntegrationTokens } from "../../../services/vaultService.js";
import { persistMasterAccountingOrgIdDirect, invalidateTenantKeyInfoCache } from "../../../services/tenantKeyInfoService.js";
import { resolveSupabaseSheetContext } from "../../../services/masterEngineService.js";
import { saveClientSettings } from "../../../services/clientSettingsService.js";
import { saveCrmSourceSelection, isCrmPickerTool } from "../../../services/crmSourcePickerService.js";
import { assertValidSageBusinessId } from "../../../services/sageService.js";
import { normalizeIntegrationToolKey } from "../../../services/setupService.js";
import { listCrmContainersForSelfServe } from "../../../services/selfServeOnboardingService.js";
import { SANDBOX_MULTI_ORGS } from "../../../services/onboardingSandboxSimulatorService.js";
import { getSupabaseAdmin } from "../../../services/supabaseClient.js";
import { redisClient } from "../../../services/redisClient.js";
import { assertTrustedOrigin, sanitizeSpreadsheetTerms } from "../../../utils/helpers.js";

const XERO_UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export default async function handler(req, res) {
  installApi500TelemetryHook(req, res);
  res.setHeader("Cache-Control", "private, no-store");

  if (req.method !== "GET" && req.method !== "POST") {
    return res.status(405).json({ success: false, error: "Method not allowed." });
  }
  if (req.method === "POST" && !assertTrustedOrigin(req, res)) return;

  const sessionUser = await resolveLiveSessionUser(req, res);
  if (!sessionUser) return res.status(401).json({ success: false, error: "Active session required." });
  installSheetIdBoundary(req, res, sessionUser);

  if (req.method === "POST" && isReadOnlySession(sessionUser)) {
    return res.status(403).json({ success: false, error: "Read-only sessions cannot update organisation bindings." });
  }

  const rl = await checkRateLimit("onboarding-select-org", sessionUser.email || getTrustedClientIp(req), 40, 60);
  if (!rl.allowed) return res.status(429).json({ success: false, error: "Too many requests. Please retry shortly." });

  const src = req.method === "GET" ? req.query || {} : req.body || {};
  const clientId = String(src.clientId || "").trim();
  const tool = String(src.tool || "xero").trim().toLowerCase();
  const isAccountingOrgTool = tool === "xero" || tool === "sage";
  if (!clientId) return res.status(400).json({ success: false, error: "clientId is required." });

  const access = await canUserManageSelfServeOnboarding(sessionUser, clientId, {
    allowReadOnly: req.method === "GET",
    requiredScope: req.method === "POST" ? (isAccountingOrgTool ? "accounting" : "crm") : "",
  });
  if (!access.allowed || !access.clientRow) {
    return res.status(access.status || 403).json({ success: false, error: "Access denied for this workspace." });
  }

  const clientRow = access.clientRow;
  const clientName = clientRow.client_name;
  const masterSheetId = clientRow.master_sheet_id || `sb-master-${clientRow.normalized_key}`;

  const invalidateSetupCache_ = async () => {
    invalidateTenantKeyInfoCache(clientName, clientId);
    if (redisClient?.isOpen && clientRow.normalized_key) {
      await redisClient.del(`pulse:setup:${clientRow.normalized_key}`).catch(() => { });
    }
  };

  try {
    if (req.method === "GET") {
      if (isAccountingOrgTool) {
        if (access.isSandboxTest && clientRow.metadata?.sandboxMultiOrgPending) {
          return res.status(200).json({
            success: true,
            tool,
            items: SANDBOX_MULTI_ORGS.map((o) => ({ id: o.tenantId, name: o.tenantName })),
          });
        }
        const rec = await getIntegrationTokens({ clientKey: clientName, masterSheetId, tool });
        if (!rec || rec.isSharedGrant) {
          return res.status(200).json({ success: true, tool, items: [] });
        }
        const avail = Array.isArray(rec.metadata?.availableTenants) ? rec.metadata.availableTenants : [];
        return res.status(200).json({
          success: true,
          tool,
          items: avail.map((t) => ({ id: String(t.tenantId || t.id || ""), name: String(t.tenantName || t.name || t.tenantId || "") })),
        });
      }

      const containers = await listCrmContainersForSelfServe({ clientRow, tool });
      return res.status(200).json({ success: true, ...containers });
    }

    const {
      tenantId = "",
      tenantName = "",
      businessId = "",
      companyName = "",
      containerId = "",
      containerName = "",
      secondaryContainerId = "",
      secondaryContainerName = "",
    } = req.body || {};

    if (isAccountingOrgTool) {
      const cleanTenantId = String(tenantId || businessId || "").trim();
      const cleanTenantName = String(tenantName || companyName || "").trim();
      if (tool === "xero" && !XERO_UUID_RE.test(cleanTenantId)) {
        return res.status(400).json({ success: false, error: "Please select a valid Xero organisation." });
      }
      if (tool === "sage") {
        if (!cleanTenantId) {
          return res.status(400).json({ success: false, error: "Please select a valid Sage business." });
        }
        if (!access.isSandboxTest) {
          try {
            assertValidSageBusinessId(cleanTenantId);
          } catch {
            return res.status(400).json({ success: false, error: "Please select a valid Sage business." });
          }
        }
      }
      if (access.isSandboxTest && clientRow.metadata?.sandboxMultiOrgPending) {
        const matched = SANDBOX_MULTI_ORGS.find((o) => o.tenantId.toLowerCase() === cleanTenantId.toLowerCase());
        if (!matched) {
          return res.status(403).json({ success: false, error: "Selected organisation is not available in this sandbox." });
        }
        const sb = getSupabaseAdmin();
        if (sb) {
          const { data: freshCl } = await sb.from("clients").select("metadata").eq("id", clientId).maybeSingle();
          const baseMeta = freshCl?.metadata && typeof freshCl.metadata === "object" ? freshCl.metadata : (clientRow.metadata || {});
          const { error } = await sb
            .from("clients")
            .update({
              metadata: {
                ...baseMeta,
                sandboxMultiOrgPending: false,
                sandboxSelectedTenantId: matched.tenantId,
                sandboxSelectedTenantName: matched.tenantName,
              },
            })
            .eq("id", clientId);
          if (error) throw new Error(error.message);
        }
        await invalidateSetupCache_();
        return res.status(200).json({ success: true, tenantId: matched.tenantId, tenantName: matched.tenantName });
      }

      const rec = await getIntegrationTokens({ clientKey: clientName, masterSheetId, tool });
      if (!rec || !rec.tokens || rec.isSharedGrant) {
        return res.status(403).json({
          success: false,
          error: `No dedicated ${tool === "sage" ? "Sage" : "Xero"} connection found for this workspace.`,
        });
      }
      const avail = Array.isArray(rec.metadata?.availableTenants) ? rec.metadata.availableTenants : [];
      const match = avail.find((t) => String(t?.tenantId || t?.id || "").toLowerCase() === cleanTenantId.toLowerCase());
      if (!match) {
        return res.status(403).json({
          success: false,
          error: `Selected organisation is not authorised on your ${tool === "sage" ? "Sage" : "Xero"} connection.`,
        });
      }
      const chosenName = String(cleanTenantName || match.tenantName || match.name || cleanTenantId);
      await saveIntegrationTokens({
        clientKey: clientName,
        clientName,
        masterSheetId,
        tool,
        tokens: rec.tokens,
        metadata: {
          ...(rec.metadata || {}),
          isSharedGrant: false,
          status: "connected",
          tenantId: cleanTenantId,
          tenantName: chosenName,
          ...(tool === "sage" ? { businessId: cleanTenantId, companyName: chosenName } : {}),
        },
      });
      const sbCtx = await resolveSupabaseSheetContext({ clientName, spreadsheetId: masterSheetId }).catch(() => null);
      if (sbCtx?.clientId) {
        await persistMasterAccountingOrgIdDirect(
          sbCtx,
          tool === "sage" ? { sageBusinessId: cleanTenantId } : { xeroTenantId: cleanTenantId }
        );
      }
      await invalidateSetupCache_();
      return res.status(200).json({ success: true, tenantId: cleanTenantId, tenantName: chosenName });
    }

    const cleanContainerId = String(containerId || "").trim();
    if (!cleanContainerId) {
      return res.status(400).json({ success: false, error: "Please select a board, list, or view." });
    }
    const normalizedCrmTool = normalizeIntegrationToolKey(tool);
    if (isCrmPickerTool(normalizedCrmTool)) {
      if (access.isSandboxTest && (normalizedCrmTool === "monday" || normalizedCrmTool === "clickup")) {
        await saveClientSettings({
          clientName,
          masterSheetId,
          settings: {
            crm:
              normalizedCrmTool === "monday"
                ? { mondayBoardId: cleanContainerId }
                : { clickUpViewId: cleanContainerId, clickUpListId: cleanContainerId },
          },
        });
      } else {
        await saveCrmSourceSelection({
          clientId,
          clientName,
          masterSheetId,
          tool: normalizedCrmTool,
          primaryId: cleanContainerId,
          primaryName: String(containerName || "").trim(),
          secondaryId: String(secondaryContainerId || "").trim(),
          secondaryName: String(secondaryContainerName || "").trim(),
          userEmail: sessionUser.email || "SelfServeOwner",
        });
      }
      await invalidateSetupCache_();
      return res.status(200).json({ success: true, containerId: cleanContainerId });
    }
    return res.status(400).json({ success: false, error: "Unsupported tool selection." });
  } catch (err) {
    return res.status(500).json({
      success: false,
      error: sessionUser.isAdmin
        ? sanitizeSpreadsheetTerms(err?.message || "Could not update organisation selection.")
        : "Could not update organisation selection. Please try again.",
    });
  }
}
