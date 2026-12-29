import { resolveLiveSessionUser, checkRateLimit, getTrustedClientIp } from "../../../services/authService.js";
import { installApi500TelemetryHook } from "../../../services/apiErrorTelemetryService.js";
import { installSheetIdBoundary } from "../../../services/sheetTokenService.js";
import { resolveClientRecordByName, isReadOnlySession } from "../../../services/userPermissions.js";
import { canUserManageSelfServeOnboarding } from "../../../services/workspaceMembershipService.js";
import { loadTenantKeyInfo, invalidateTenantKeyInfoCache } from "../../../services/tenantKeyInfoService.js";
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

  const access = await canUserManageSelfServeOnboarding(sessionUser, clientId);
  if (!access.allowed || !access.clientRow) {
    return res.status(access.status || 403).json({ success: false, error: "Access denied for this workspace." });
  }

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
        employees: Array.isArray(empRes.data)
          ? empRes.data.map((e) => ({
              id: e.id,
              name: e.employee_name,
              role: e.role_title || "",
              fteSalary: Number(e.fte_salary) || 0,
              deliveryPct: Number(e.delivery_pct) || 0,
              isDirector: Boolean(e.metadata?.isDirector || /\bdirector\b/i.test(`${e.role_title || ""} ${e.employee_name || ""}`)),
            }))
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
      const updates = Array.isArray(payload.employees) ? payload.employees.slice(0, 100) : [];
      for (const emp of updates) {
        if (!emp?.id) continue;
        const pct = Math.max(0, Math.min(100, Number(emp.deliveryPct) || 0));
        const sal = Math.max(0, Math.min(2000000, Number(emp.fteSalary) || 0));
        const { error: empErr } = await sb
          .from("pulse_employees")
          .update({ delivery_pct: pct, fte_salary: sal, updated_at: new Date().toISOString() })
          .eq("id", String(emp.id))
          .eq("client_id", clientId);
        if (empErr) throw new Error(empErr.message);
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
    } else if (section === "retainers_and_budget") {
      nextChecklist.retainersAndBudget = true;
    } else if (section === "crm_refinement") {
      const safeDrives = payload.crmDrives === "PipeAndConf" ? "PipeAndConf" : "Pipeline";
      await saveClientSettings({
        clientName: resolvedName,
        masterSheetId,
        settings: { crm: { crmDrives: safeDrives } },
      });
      if (!access.isSandboxTest) {
        const { error: schedErr } = await sb
          .from("sync_schedules")
          .update({ crm_freq: "Daily", updated_at: new Date().toISOString() })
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
      error: sanitizeSpreadsheetTerms(err?.message || "Could not save forecast setup changes."),
    });
  }
}
