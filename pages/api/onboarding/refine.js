import { resolveLiveSessionUser, checkRateLimit, getTrustedClientIp } from "../../../services/authService.js";
import { installApi500TelemetryHook } from "../../../services/apiErrorTelemetryService.js";
import { installSheetIdBoundary } from "../../../services/sheetTokenService.js";
import { resolveClientRecordByName, isReadOnlySession, isUuidString, canViewSalariesAndDividends, matchesClientName } from "../../../services/userPermissions.js";
import { canUserManageSelfServeOnboarding } from "../../../services/workspaceMembershipService.js";
import { loadTenantKeyInfo, invalidateTenantKeyInfoCache } from "../../../services/tenantKeyInfoService.js";
import { loadTenantConnectorConfig } from "../../../services/stage6SchemaStatus.js";
import {
  SELF_SERVE_DEFAULT_FREQUENCIES,
  buildSelfServeCrmAutomationConfig,
} from "../../../services/selfServeOnboardingService.js";
import { saveClientSettings } from "../../../services/clientSettingsService.js";
import { recalculateClientPureRelational } from "../../../services/calcEngine/pureRelationalCalcEngine.js";
import { invalidatePmaClientCache } from "../../../services/cacheService.js";
import { invalidateSalariesCache } from "../../../services/salariesService.js";
import { invalidateClientRelationalFinancialsCache } from "../../../services/relationalFinancialsService.js";
import { getSupabaseAdmin } from "../../../services/supabaseClient.js";
import { redisClient } from "../../../services/redisClient.js";
import { assertTrustedOrigin, sanitizeSpreadsheetTerms } from "../../../utils/helpers.js";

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

  const rl = await checkRateLimit("onboarding-refine", sessionUser.email || getTrustedClientIp(req), 60, 60);
  if (!rl.allowed) return res.status(429).json({ success: false, error: "Too many requests. Please retry shortly." });

  const src = req.method === "GET" ? req.query || {} : req.body || {};
  let clientId = String(src.clientId || "").trim();
  const clientName = String(src.clientName || "").trim();
  if (!clientId && clientName) {
    const rec = await resolveClientRecordByName(clientName).catch(() => null);
    clientId = rec?.clientId || "";
  }
  if (!clientId) return res.status(400).json({ success: false, error: "clientId is required." });

  const access = await canUserManageSelfServeOnboarding(sessionUser, clientId, {
    allowReadOnly: req.method === "GET",
  });
  if (!access.allowed || !access.clientRow) {
    return res.status(access.status || 403).json({ success: false, error: "Access denied for this workspace." });
  }
  if (clientName && !matchesClientName(clientName, access.clientRow.client_name)) {
    return res.status(403).json({ success: false, error: "Workspace identifier mismatch." });
  }

  const canViewSalaries = canViewSalariesAndDividends(sessionUser);

  const sb = getSupabaseAdmin();
  if (!sb) return res.status(503).json({ success: false, error: "Database unavailable." });

  const clientRow = access.clientRow;
  const resolvedName = clientRow.client_name;
  const masterSheetId = clientRow.master_sheet_id || `sb-master-${clientRow.normalized_key}`;

  try {
    if (req.method === "GET") {
      const [tki, empRes, retRes] = await Promise.all([
        loadTenantKeyInfo(clientId, { supabase: sb, includeConnectorState: false }).catch(() => null),
        sb
          .from("pulse_employees")
          .select("id, employee_name, role_title, fte_salary, delivery_pct, metadata")
          .eq("client_id", clientId)
          .order("sort_order", { ascending: true })
          .limit(200),
        sb
          .from("pulse_retainer_series")
          .select("id, customer_name, series_name, series_type, base_revenue, billing_interval_months, start_date, end_date, no_end_date")
          .eq("client_id", clientId)
          .order("created_at", { ascending: true })
          .limit(100),
      ]);
      const meta = clientRow.metadata && typeof clientRow.metadata === "object" ? clientRow.metadata : {};
      return res.status(200).json({
        success: true,
        clientId,
        clientName: resolvedName,
        revenueOrIncomeMode: tki?.revenue_or_income_mode || "Revenue",
        directCostsMode: tki?.direct_costs_mode || "Contractors",
        chartOfAccounts: Array.isArray(tki?.chart_of_accounts) ? tki.chart_of_accounts : [],
        contractorCategories: Array.isArray(tki?.contractor_categories) ? tki.contractor_categories : [],
        canViewSalaries,
        employees: Array.isArray(empRes.data)
          ? empRes.data.map((e) => {
              const rawDel = Number(e.delivery_pct) || 0;
              const uiDeliveryPct = rawDel <= 1 ? Math.round(rawDel * 10000) / 100 : Math.min(100, Math.round(rawDel * 100) / 100);
              return {
                id: e.id,
                name: e.employee_name,
                role: e.role_title || "",
                fteSalary: canViewSalaries ? (Number(e.fte_salary) || 0) : null,
                deliveryPct: uiDeliveryPct,
                isDirector: Boolean(e.metadata?.isDirector || /\bdirector\b/i.test(`${e.role_title || ""} ${e.employee_name || ""}`)),
              };
            })
          : [],
        retainers: Array.isArray(retRes.data) ? retRes.data : [],
        crmTool: meta.crmTool || tki?.crm_tool || "None",
        crmDrives: meta.crmDrives || tki?.crm_drives || "Pipeline",
        tier2Checklist: meta.tier2Checklist || {
          topLineMode: false,
          categoriesAndContractors: false,
          teamAndDelivery: false,
          retainersAndBudget: false,
          crmRefinement: false,
        },
        tier2Dismissed: meta.tier2Dismissed === true,
      });
    }

    if (isReadOnlySession(sessionUser)) {
      return res.status(403).json({ success: false, error: "Read-only sessions cannot update forecast setup." });
    }

    const { section = "", payload = {} } = req.body || {};
    const prevMeta = clientRow.metadata && typeof clientRow.metadata === "object" ? clientRow.metadata : {};
    const nextChecklist = {
      ...(prevMeta.tier2Checklist && typeof prevMeta.tier2Checklist === "object" ? prevMeta.tier2Checklist : {}),
    };

    if (section === "top_line_mode") {
      const mode = payload.revenueOrIncomeMode === "Income" ? "Income" : "Revenue";
      const dcMode = mode === "Income" ? "Pass-through" : payload.directCostsMode === "Pass-through" ? "Pass-through" : "Contractors";
      await saveClientSettings({
        clientName: resolvedName,
        masterSheetId,
        settings: {
          customisation: {
            revenueFocus: mode,
            directCostsMode: dcMode,
          },
        },
      });
      await recalculateClientPureRelational({ clientId, clientName: resolvedName, persist: true });
      invalidateClientRelationalFinancialsCache(resolvedName);
      await invalidatePmaClientCache(
        clientRow.client_sheet_id || clientId,
        masterSheetId,
        ["performance", "dashboard", "budget", "outgoings", "jobs", "views", "all"]
      ).catch(() => { });
      nextChecklist.topLineMode = true;
    } else if (section === "categories_and_contractors") {
      const contractors = Array.isArray(payload.contractorCategories)
        ? payload.contractorCategories.map((c) => String(c || "").trim()).filter(Boolean).slice(0, 19)
        : [];
      await saveClientSettings({
        clientName: resolvedName,
        masterSheetId,
        settings: {
          accounting: {
            contractorsManual: contractors,
          },
        },
      });
      await recalculateClientPureRelational({ clientId, clientName: resolvedName, persist: true });
      invalidateClientRelationalFinancialsCache(resolvedName);
      await invalidatePmaClientCache(
        clientRow.client_sheet_id || clientId,
        masterSheetId,
        ["outgoings", "performance", "dashboard", "views", "all"]
      ).catch(() => { });
      nextChecklist.categoriesAndContractors = true;
    } else if (section === "team_and_delivery") {
      if (!canViewSalaries) {
        return res.status(403).json({ success: false, error: "You do not have permission to update team salaries." });
      }
      const updates = Array.isArray(payload.employees) ? payload.employees.slice(0, 100) : [];
      const validIds = updates.map((e) => String(e?.id || "").trim()).filter((id) => isUuidString(id));
      const existingById = new Map();
      if (validIds.length > 0) {
        const { data: existingRows } = await sb
          .from("pulse_employees")
          .select("id, raw_scalars")
          .eq("client_id", clientId)
          .in("id", validIds);
        for (const row of existingRows || []) {
          existingById.set(String(row.id), row.raw_scalars && typeof row.raw_scalars === "object" ? row.raw_scalars : {});
        }
      }
      for (const emp of updates) {
        const empId = String(emp?.id || "").trim();
        if (!isUuidString(empId)) continue;
        const pctUi = Math.max(0, Math.min(100, Number(emp.deliveryPct) || 0));
        const delFrac = Math.round(pctUi * 10000) / 1000000;
        const sal = Math.max(0, Math.min(2000000, Number(emp.fteSalary) || 0));
        const prevScalars = existingById.get(empId) || {};
        const { error: empErr } = await sb
          .from("pulse_employees")
          .update({
            delivery_pct: delFrac,
            fte_salary: sal,
            raw_scalars: { ...prevScalars, "2": sal, "6": delFrac },
            updated_at: new Date().toISOString(),
          })
          .eq("id", empId)
          .eq("client_id", clientId);
        if (empErr) throw new Error(empErr.message);
        const { error: termsErr } = await sb
          .from("pulse_employee_terms")
          .update({ fte_salary: sal, delivery_pct: delFrac, updated_at: new Date().toISOString() })
          .eq("client_id", clientId)
          .eq("employee_id", empId);
        if (termsErr) console.warn("[onboarding/refine] update pulse_employee_terms warning:", termsErr.message);
      }
      await recalculateClientPureRelational({ clientId, clientName: resolvedName, persist: true });
      invalidateClientRelationalFinancialsCache(resolvedName);
      await invalidateSalariesCache(masterSheetId, clientRow.client_sheet_id || clientId).catch(() => { });
      await invalidatePmaClientCache(
        clientRow.client_sheet_id || clientId,
        masterSheetId,
        ["salaries", "performance", "dashboard", "budget", "views", "all"]
      ).catch(() => { });
      nextChecklist.teamAndDelivery = true;
    } else if (section === "retainers_reviewed" || section === "retainers_and_budget") {
      nextChecklist.retainersReviewed = true;
      nextChecklist.retainersAndBudget = true;
    } else if (section === "crm_refinement") {
      const safeDrives = payload.crmDrives === "PipeAndConf" ? "PipeAndConf" : "Pipeline";
      const [tkiBeforeRefine, connCfg] = await Promise.all([
        loadTenantKeyInfo(clientId, { supabase: sb, bypassCache: true }).catch(() => null),
        loadTenantConnectorConfig({ clientId, clientName: resolvedName }, { supabase: sb }).catch(() => null),
      ]);
      const nextCrmAuto = buildSelfServeCrmAutomationConfig({
        prevCrm: tkiBeforeRefine?.automation_config?.crm || {},
        crmDrives: safeDrives,
        crmFieldMappings: tkiBeforeRefine?.crm_field_mappings || null,
        availableCrmHeaders: connCfg?.crm_raw_headers || null,
        pipelineAddJobsToConf: "Yes",
      });
      await saveClientSettings({
        clientName: resolvedName,
        masterSheetId,
        settings: {
          crm: { crmDrives: safeDrives },
          automation: { crm: nextCrmAuto },
        },
      });
      const { data: freshForCrm } = await sb.from("clients").select("metadata").eq("id", clientId).maybeSingle();
      const freshCrmMeta = freshForCrm?.metadata && typeof freshForCrm.metadata === "object" ? freshForCrm.metadata : prevMeta;
      if (
        !access.isSandboxTest &&
        freshCrmMeta.pulseLive === true &&
        freshCrmMeta.crmTool &&
        freshCrmMeta.crmTool !== "None" &&
        Boolean(freshCrmMeta.crmSetupCompletedAt)
      ) {
        const nowIso = new Date().toISOString();
        const existingTki = await loadTenantKeyInfo(clientId, {
          supabase: sb,
          bypassCache: true,
          includeConnectorState: false,
        }).catch(() => null);
        const prevAuto = existingTki?.automation_config && typeof existingTki.automation_config === "object" ? existingTki.automation_config : {};
        const prevFreqs = prevAuto.frequencies && typeof prevAuto.frequencies === "object" ? prevAuto.frequencies : {};
        const { error: tkiCrmErr } = await sb
          .from("tenant_key_info")
          .update({
            automation_config: { ...prevAuto, frequencies: { ...prevFreqs, crm: SELF_SERVE_DEFAULT_FREQUENCIES.crm } },
            updated_at: nowIso,
          })
          .eq("client_id", clientId);
        if (tkiCrmErr) console.warn("[onboarding/refine] enable crm tenant_key_info warning:", tkiCrmErr.message);
        const { error: schedErr } = await sb
          .from("sync_schedules")
          .update({ crm_freq: SELF_SERVE_DEFAULT_FREQUENCIES.crm, updated_at: nowIso })
          .eq("client_id", clientId);
        if (schedErr) console.warn("[onboarding/refine] enable crm sync_schedules warning:", schedErr.message);
      }
      await invalidatePmaClientCache(
        clientRow.client_sheet_id || clientId,
        masterSheetId,
        ["jobs", "views", "all"]
      ).catch(() => { });
      nextChecklist.crmRefinement = true;
    } else if (section === "dismiss") {
      const { data: freshCl } = await sb.from("clients").select("metadata").eq("id", clientId).maybeSingle();
      const latestMeta =
        freshCl?.metadata && typeof freshCl.metadata === "object" ? freshCl.metadata : prevMeta;
      const { error: disErr } = await sb
        .from("clients")
        .update({ metadata: { ...latestMeta, tier2Dismissed: Boolean(payload.dismissed) }, updated_at: new Date().toISOString() })
        .eq("id", clientId);
      if (disErr) throw new Error(disErr.message);
      if (redisClient?.isOpen && clientRow.normalized_key) {
        await redisClient.del(`pulse:setup:${clientRow.normalized_key}`).catch(() => { });
      }
      return res.status(200).json({ success: true, tier2Dismissed: Boolean(payload.dismissed) });
    } else {
      return res.status(400).json({ success: false, error: "Unknown refinement section." });
    }

    const { data: freshCl } = await sb.from("clients").select("metadata").eq("id", clientId).maybeSingle();
    const latestMeta =
      freshCl?.metadata && typeof freshCl.metadata === "object" ? freshCl.metadata : prevMeta;

    const { error: metaErr } = await sb
      .from("clients")
      .update({
        metadata: {
          ...latestMeta,
          ...(section === "crm_refinement" ? { crmDrives: payload.crmDrives === "PipeAndConf" ? "PipeAndConf" : "Pipeline" } : {}),
          tier2Checklist: nextChecklist,
        },
        updated_at: new Date().toISOString(),
      })
      .eq("id", clientId);
    if (metaErr) throw new Error(metaErr.message);

    invalidateTenantKeyInfoCache(resolvedName, clientId);
    if (redisClient?.isOpen && clientRow.normalized_key) {
      await redisClient.del(`pulse:setup:${clientRow.normalized_key}`).catch(() => { });
    }
    return res.status(200).json({ success: true, tier2Checklist: nextChecklist });
  } catch (err) {
    return res.status(500).json({
      success: false,
      error: sessionUser.isAdmin
        ? sanitizeSpreadsheetTerms(err?.message || "Could not save forecast setup changes.")
        : "Could not save forecast setup changes. Please try again.",
    });
  }
}
