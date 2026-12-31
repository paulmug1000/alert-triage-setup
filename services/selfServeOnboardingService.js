/**
 * Self-serve 2-tier onboarding orchestration service.
 * Reuses Pulse's pure-relational provisioning, accounting suggestions, Year 0,
 * Initial Invoices, StarterPL, Budget Setup, CRM suggestions, and calculation engine.
 *
 * Security invariants:
 * - Zero spreadsheet terms exposed to non-admin callers (`sanitizeSpreadsheetTerms`).
 * - `revenue_or_income_mode = "Revenue"`, `direct_costs_mode = "Contractors"` in Tier 1.
 * - Directors remain in NON-cost of sales (`nonCosStaffCosts`, `deliveryPct = 0`).
 * - All non-director staff default to `deliveryPct = 100`.
 * - CRM defaults to `Pipeline` only in Tier 1.
 * - Cashflow forecasting stays disabled (`showCashMenu = "No"`, `showTaxes = "No"`).
 */

import { getSupabaseAdmin, isSupabaseConfigured } from "./supabaseClient.js";
import {
  provisionNewClientSystem,
  updateClientSetupOverviewRow,
  invalidatePortalLiveGateCache,
  normalizeIntegrationToolKey,
} from "./setupService.js";
import { upsertWorkspaceMembership, isMissingOnboardingSchemaError_ } from "./workspaceMembershipService.js";
import {
  suggestAccountingSettings,
  applyAccountingSettings,
  suggestCategoryMappings,
  applyCategoryMappings,
} from "./accountingSuggestionsService.js";
import { detectContractorCoaAccounts } from "./selfServeContractorClassifier.js";
import { saveClientSettings } from "./clientSettingsService.js";
import { pullYear0PL } from "./year0SetupService.js";
import {
  importAndAnalyseInitialInvoices,
  computeRemainingInvoices,
  createInitialRetainerJobs,
  createInitialProjectJobs,
} from "./initialInvoicesService.js";
import { pullAndBuildStarterPlData, pushStarterPlSetup } from "./starterPlService.js";
import { suggestCrmMappings, applyCrmMappings } from "./crmSuggestionsService.js";
import { recalculateClientPureRelational } from "./calcEngine/pureRelationalCalcEngine.js";
import { invalidateClientRelationalFinancialsCache } from "./relationalFinancialsService.js";
import { loadTenantKeyInfo, invalidateTenantKeyInfoCache } from "./tenantKeyInfoService.js";
import { getGlobalNewClientDefaults } from "./globalSettingsService.js";
import { getIntegrationStatus } from "./vaultService.js";
import {
  refreshNativeChartOfAccountsDirect,
  pullNativeAccountingInvoices,
  pullNativeAccountingDirectCosts,
} from "./nativeAccountingPullService.js";
import {
  listCrmSourcesForClient,
  isCrmPickerTool,
  hasLinkedCrmSourceConfig,
} from "./crmSourcePickerService.js";
import { resolveSupabaseSheetContext } from "./masterEngineService.js";
import { loadTenantConnectorConfig } from "./stage6SchemaStatus.js";
import { applyCrmPreset } from "../utils/automationPresets.js";
import { applyUnifiedCrmStageRuleEdit } from "../utils/crmSyncPermissions.js";
import { pullNativeCrmDeals } from "./nativeCrmPullService.js";
import { runNativeCrmSequenceDirect } from "./nativeCrmAutomatorService.js";
import { invalidateAllClientsRedisKeys, invalidatePmaClientCache } from "./cacheService.js";
import { clearAllClientsMemoryCache } from "./workspaces.js";
import { clearSsrClientsMemoryCache } from "./ssrSession.js";
import { redisClient } from "./redisClient.js";
import { sanitizeSpreadsheetTerms, sanitizeFormulaInput } from "../utils/helpers.js";
import {
  createOrUpdateUser,
  getAllUsers,
  getCanonicalAcSheetId,
  matchesClientName,
} from "./userPermissions.js";
import {
  applySandboxAccountingFixtures,
  SANDBOX_MONDAY_BOARDS,
  SANDBOX_CLICKUP_VIEWS,
} from "./onboardingSandboxSimulatorService.js";

if (typeof window !== "undefined") {
  throw new Error("SECURITY VIOLATION: services/selfServeOnboardingService.js must never run in browser code.");
}

function createHttpError_(message, statusCode = 400) {
  return Object.assign(new Error(message), { statusCode });
}

function normalizeKeyLocal_(name) {
  return String(name || "").trim().toLowerCase().replace(/[^a-z0-9_-]/g, "_");
}

function safeUserError_(err, fallback = "Something went wrong. Please try again.") {
  const msg = String(err?.message || "").trim();
  if (!msg) return fallback;
  return sanitizeSpreadsheetTerms(msg).slice(0, 300);
}

/**
 * Checks whether an employee record represents a Director (kept out of CoS delivery).
 */
export function isDirectorEmployee_(emp) {
  if (!emp || typeof emp !== "object") return false;
  if (emp.isDirector === true || emp.is_director === true) return true;
  const text = `${String(emp.role || emp.role_title || "")} ${String(emp.name || emp.employee_name || "")}`.toLowerCase();
  return /\bdirector\b/.test(text);
}

/**
 * Applies Tier 1 delivery defaults: 100% for all non-director staff, 0% for directors.
 */
export function applyTier1DeliveryDefaultsToEmployees(employees = []) {
  return (Array.isArray(employees) ? employees : []).map((emp) => {
    const isDir = isDirectorEmployee_(emp);
    return {
      ...emp,
      deliveryPct: isDir ? 0 : 100,
    };
  });
}

/**
 * Creates a pure-relational, cashflow-free self-serve workspace and binds the creator as `owner`.
 */
const RESERVED_SELF_SERVE_KEYS = new Set([
  "advisor",
  "advisor_account",
  "advisor account",
  "central_advisor",
  "central advisor",
  "central_advisor_account",
  "central advisor account",
  "admin",
  "system",
  "multi_client",
  "multi-client",
  "unregistered",
]);

export async function createSelfServeWorkspace({
  companyName,
  ownerEmail,
  ownerName = "",
  isSandboxTest = false,
  isAdmin = false,
  isSandboxTester = false,
}) {
  const rawName = String(companyName || "").trim().replace(/\s+/g, " ");
  if (/[,\*\r\n\t\x00-\x1f]/.test(rawName)) {
    throw createHttpError_("Company name cannot contain commas, asterisks, or control characters.", 400);
  }
  const cleanName = sanitizeFormulaInput(rawName);
  if (cleanName.length < 2 || cleanName.length > 100 || !/(?:.*[a-z0-9]){2}/i.test(cleanName)) {
    throw createHttpError_("Please enter a company name between 2 and 100 characters.", 400);
  }
  const norm = normalizeKeyLocal_(cleanName);
  if (RESERVED_SELF_SERVE_KEYS.has(norm) || RESERVED_SELF_SERVE_KEYS.has(cleanName.toLowerCase())) {
    throw createHttpError_("That workspace name is reserved. Please enter your company name.", 400);
  }

  const cleanEmail = String(ownerEmail || "").trim().toLowerCase();
  if (!cleanEmail || !cleanEmail.includes("@")) {
    throw createHttpError_("A valid email address is required.", 400);
  }

  const sb = getSupabaseAdmin();
  if (!sb || !isSupabaseConfigured()) {
    throw new Error("Workspace storage is temporarily unavailable.");
  }

  // Only Admins or ephemeral sandbox testers may enable sandbox simulation
  const effectiveSandbox = Boolean(isSandboxTest && (isAdmin || isSandboxTester));

  // Cap self-serve workspaces per regular user (prevent abuse)
  if (!isAdmin && !isSandboxTester) {
    const { data: existingOwned } = await sb
      .from("client_workspace_memberships")
      .select("client_id")
      .eq("user_email", cleanEmail)
      .eq("membership_role", "owner");
    if (Array.isArray(existingOwned) && existingOwned.length >= 5) {
      throw createHttpError_("You have reached the maximum number of self-serve workspaces for this account.", 429);
    }
  }

  // Exact collision guard: never auto-merge into another tenant
  const { data: existingClient } = await sb
    .from("clients")
    .select("id, client_name")
    .eq("normalized_key", norm)
    .maybeSingle();
  if (existingClient) {
    throw createHttpError_(
      `A workspace named "${existingClient.client_name}" already exists. Please add a differentiator (for example, "${cleanName} UK").`,
      409
    );
  }

  // Provision pure-relational, cashflow-free workspace (Rule 17 Sheet Bridge compatible)
  const provisioned = await provisionNewClientSystem({
    clientName: cleanName,
    createClientGoogleSheet: false,
    accountingTool: "None",
    crmTool: "None",
    crmDrives: "NA",
    isSelfServe: true,
    isSandboxTest: effectiveSandbox,
    userEmail: cleanEmail,
  });

  // Resolve client UUID reliably
  let clientId = provisioned.clientId || "";
  if (!clientId) {
    const { data: created } = await sb
      .from("clients")
      .select("id")
      .eq("normalized_key", norm)
      .maybeSingle();
    clientId = created?.id || "";
  }
  if (!clientId) {
    throw new Error("Workspace was created but its identifier could not be resolved.");
  }

  // Ensure owner user exists in public.users and is assigned this workspace (fail closed on directory error)
  const existingUsers = await getAllUsers(null, getCanonicalAcSheetId(), true, { throwOnDirectoryError: true });
  const existingUser = existingUsers.find((u) => u.email === cleanEmail);
  if (existingUser && existingUser.status === "Suspended") {
    throw createHttpError_("This account is currently suspended.", 403);
  }
  const targetRole = existingUser?.role || "ClientUser";
  const currentAssigned = Array.isArray(existingUser?.assignedClients)
    ? existingUser.assignedClients.filter((c) => c && c !== "*")
    : [];
  const nextAssigned =
    targetRole === "Admin"
      ? ["*"]
      : currentAssigned.some((c) => matchesClientName(c, cleanName))
        ? currentAssigned
        : [...currentAssigned, cleanName];

  await createOrUpdateUser(null, {
    email: cleanEmail,
    name: existingUser?.name || ownerName || cleanEmail.split("@")[0],
    role: targetRole,
    assignedClients: nextAssigned,
    status: "Active",
    dailyAlertsEmail: existingUser?.dailyAlertsEmail || "No",
  });

  await upsertWorkspaceMembership({
    clientId,
    userEmail: cleanEmail,
    membershipRole: "owner",
    invitedBy: cleanEmail,
  });

  if (effectiveSandbox) {
    const { error: schedErr } = await sb
      .from("sync_schedules")
      .update({
        automation_enabled: false,
        inv_freq: "",
        crm_freq: "",
        exp_freq: "",
        updated_at: new Date().toISOString(),
      })
      .eq("client_id", clientId);
    if (schedErr) console.warn("[selfServeOnboarding] sandbox sync_schedules warning:", schedErr.message);
  }

  await recalculateClientPureRelational({ clientId, clientName: cleanName, persist: true });
  invalidateClientRelationalFinancialsCache(cleanName);

  invalidatePortalLiveGateCache(cleanName);
  await invalidateAllClientsRedisKeys().catch(() => { });
  clearAllClientsMemoryCache();
  clearSsrClientsMemoryCache();

  return {
    clientId,
    clientName: cleanName,
    isSandboxTest: effectiveSandbox,
    masterSheetId: provisioned.masterSheetId,
    clientSheetId: provisioned.clientSheetId,
  };
}

/**
 * Updates or creates an `onboarding_ingestion_runs` checkpoint record.
 */
async function upsertIngestionRun_(sb, {
  runId = null,
  clientId,
  phase,
  status,
  currentStage = "",
  checkpoints = {},
  summary = {},
  errorCode = "",
  errorMessageSafe = "",
}) {
  const nowIso = new Date().toISOString();
  const basePayload = {
    status,
    current_stage: currentStage,
    checkpoints_json: checkpoints,
    summary_json: summary,
    error_code: errorCode,
    error_message_safe: errorMessageSafe,
    updated_at: nowIso,
    ...(status === "completed" || status === "failed" ? { completed_at: nowIso } : {}),
  };

  if (runId) {
    const { data, error } = await sb
      .from("onboarding_ingestion_runs")
      .update(basePayload)
      .eq("id", runId)
      .eq("client_id", clientId)
      .select("*")
      .maybeSingle();
    if (error && !isMissingOnboardingSchemaError_(error)) {
      throw new Error(`Failed updating ingestion run: ${error.message}`);
    }
    return data || { id: runId, ...basePayload };
  }

  const { data, error } = await sb
    .from("onboarding_ingestion_runs")
    .insert({
      client_id: clientId,
      phase,
      started_at: nowIso,
      ...basePayload,
    })
    .select("*")
    .maybeSingle();
  if (error && !isMissingOnboardingSchemaError_(error)) {
    throw new Error(`Failed creating ingestion run: ${error.message}`);
  }
  return data || { id: "", client_id: clientId, phase, ...basePayload };
}

export async function getLatestIngestionRuns(clientId) {
  if (!clientId || !isSupabaseConfigured()) return {};
  const sb = getSupabaseAdmin();
  if (!sb) return {};
  const { data, error } = await sb
    .from("onboarding_ingestion_runs")
    .select("*")
    .eq("client_id", clientId)
    .order("created_at", { ascending: false })
    .limit(10);
  if (error) {
    if (isMissingOnboardingSchemaError_(error)) return {};
    console.warn("[selfServeOnboarding] getLatestIngestionRuns warning:", error.message);
    return {};
  }
  const byPhase = {};
  for (const row of data || []) {
    if (!byPhase[row.phase]) byPhase[row.phase] = row;
  }
  return byPhase;
}

/**
 * Runs the checkpointed Tier 1 accounting backfill (idempotent across retries).
 * Uses sandbox simulator fixtures strictly when `clientRow.metadata.isSandboxTest === true`
 * and `sandboxPreset` is supplied; otherwise calls real Pulse accounting services verbatim.
 */
export async function runSelfServeAccountingSetup({
  clientRow,
  sandboxPreset = "",
  manualRevenueAccounts = [],
  existingRunId = null,
}) {
  const sb = getSupabaseAdmin();
  if (!sb) throw new Error("Supabase is not configured.");
  const clientId = clientRow.id;
  const clientName = clientRow.client_name;
  const masterSheetId = clientRow.master_sheet_id || `sb-master-${clientRow.normalized_key}`;
  const isSandbox = clientRow.metadata?.isSandboxTest === true;

  let runId = existingRunId || null;
  const checkpoints = {};
  /** @type {Record<string, any>} */
  let summary = {};

  const recordStage = async (stage, status = "running", extra = {}) => {
    const res = await upsertIngestionRun_(sb, {
      runId,
      clientId,
      phase: "accounting_backfill",
      status,
      currentStage: stage,
      checkpoints: { ...checkpoints },
      summary: { ...summary },
      errorCode: extra.errorCode || "",
      errorMessageSafe: extra.errorMessageSafe || "",
    });
    if (res?.id && !runId) runId = res.id;
    return res;
  };

  try {
    // Sandbox simulated path (strictly double-gated to sandbox test workspaces)
    if (isSandbox && sandboxPreset) {
      await recordStage("Checking your organisation settings");
      const simRes = await applySandboxAccountingFixtures({
        clientRow,
        preset: sandboxPreset,
        manualRevenueAccounts: Array.isArray(manualRevenueAccounts) ? manualRevenueAccounts : [],
      });
      if (!simRes.ok) {
        if (simRes.blockedCode === "REVENUE_CATEGORY_REQUIRED") {
          checkpoints.preflight = true;
          checkpoints.awaiting_revenue_pick = true;
        } else {
          checkpoints.preflight_blocked = true;
        }
        summary = {
          preset: sandboxPreset,
          ...(Array.isArray(simRes.candidateAccounts) ? { candidateAccounts: simRes.candidateAccounts } : {}),
        };
        return await recordStage(
          simRes.blockedCode === "REVENUE_CATEGORY_REQUIRED" ? "Please confirm your revenue accounts" : "Action needed",
          "action_required",
          {
            errorCode: simRes.blockedCode,
            errorMessageSafe: simRes.message,
          }
        );
      }
      checkpoints.preflight = true;
      checkpoints.coa_and_categories = true;
      checkpoints.historical_pl_and_invoices = true;
      checkpoints.team_contractors_and_budget = true;
      summary = simRes.summary;

      const { data: freshSandboxCl } = await sb.from("clients").select("metadata").eq("id", clientId).maybeSingle();
      const baseSandboxMeta = freshSandboxCl?.metadata && typeof freshSandboxCl.metadata === "object"
        ? freshSandboxCl.metadata
        : (clientRow.metadata || {});
      const nextMeta = {
        ...baseSandboxMeta,
        sandboxAccountingPreset: sandboxPreset,
        accountingBackfillCompletedAt: new Date().toISOString(),
      };
      const { error: metaErr } = await sb.from("clients").update({ metadata: nextMeta }).eq("id", clientId);
      if (metaErr) throw new Error(`Failed saving sandbox accounting metadata: ${metaErr.message}`);

      return await recordStage("Accounting setup complete", "completed");
    }

    // Live connected accounting path
    await recordStage("Checking your organisation settings");
    const accSuggestions = await suggestAccountingSettings({
      clientName,
      masterSheetId,
      isAdmin: false,
    });

    if (accSuggestions?.flatRateWarning) {
      checkpoints.preflight_blocked = true;
      return await recordStage("Action needed", "action_required", {
        errorCode: "UNSUPPORTED_FLAT_RATE_VAT",
        errorMessageSafe:
          "Pulse currently supports Cash and Accrual VAT schemes, and your accounting tool appears to use the Flat Rate scheme. Please switch to a supported organisation or contact support.",
      });
    }

    const currency = String(accSuggestions?.suggestions?.primaryCurrency || "GBP").toUpperCase();
    if (currency && currency !== "GBP") {
      checkpoints.preflight_blocked = true;
      return await recordStage("Action needed", "action_required", {
        errorCode: "UNSUPPORTED_CURRENCY",
        errorMessageSafe: `Early access self-serve onboarding supports UK businesses reporting in GBP (detected ${currency}).`,
      });
    }

    await applyAccountingSettings({
      clientName,
      masterSheetId,
      settings: accSuggestions.suggestions,
    });
    checkpoints.preflight = true;
    summary.fyStartDate = accSuggestions.suggestions?.startDate || "";
    summary.vatScheme = accSuggestions.suggestions?.vatScheme || "Accrual";
    summary.payeCycle = accSuggestions.suggestions?.payeCycle || "Monthly";
    summary.primaryCurrency = currency || "GBP";

    await recordStage("Mapping revenue, staff, and contractor categories");
    await refreshNativeChartOfAccountsDirect({
      clientId,
      clientName,
      masterSheetId,
    }).catch(() => null);

    const catSuggestions = await suggestCategoryMappings({
      clientName,
      masterSheetId,
      isAdmin: false,
    });
    const tkiAfterCoa = await loadTenantKeyInfo(clientId, { supabase: sb }).catch(() => null);
    const contractorDetection = detectContractorCoaAccounts(
      tkiAfterCoa?.chart_of_accounts || [],
      tkiAfterCoa?.pl_categories || []
    );

    const suggestedMap = { ...(catSuggestions?.suggested || {}) };
    if (Array.isArray(manualRevenueAccounts) && manualRevenueAccounts.length > 0) {
      suggestedMap.revenue = manualRevenueAccounts.map((v) => String(v || "").trim()).filter(Boolean);
    }

    if (!Array.isArray(suggestedMap.revenue) || suggestedMap.revenue.length === 0) {
      checkpoints.awaiting_revenue_pick = true;
      summary.candidateAccounts = tkiAfterCoa?.chart_of_accounts || tkiAfterCoa?.pl_categories || [];
      return await recordStage("Please confirm your revenue accounts", "action_required", {
        errorCode: "REVENUE_CATEGORY_REQUIRED",
        errorMessageSafe: "We could not automatically identify which account(s) represent your sales revenue. Please select them below to continue.",
      });
    }

    // Directors remain strictly in nonCosStaffCosts (default from suggestCategoryMappings verbatim)
    await applyCategoryMappings({
      clientName,
      masterSheetId,
      mappings: suggestedMap,
    });

    if (contractorDetection.matchedAccounts.length > 0) {
      await saveClientSettings({
        clientName,
        masterSheetId,
        settings: {
          accounting: {
            contractorsManual: contractorDetection.matchedAccounts,
          },
        },
      });
    }
    checkpoints.coa_and_categories = true;
    summary.contractorAccounts = contractorDetection.matchedAccounts;
    summary.ambiguousDirectCostAccounts = contractorDetection.ambiguousDirectCostAccounts;
    summary.contractorConfidence = contractorDetection.confidence;

    await recordStage("Downloading historical P&L and invoices");
    await pullYear0PL({ clientName, masterSheetId });

    const invAnalysis = await importAndAnalyseInitialInvoices({ clientName, masterSheetId });
    const retainersToCreate = Array.isArray(invAnalysis?.suggestedRetainers)
      ? invAnalysis.suggestedRetainers
      : [];
    const assignedNos = new Set();
    for (const r of retainersToCreate) {
      for (const mInv of r?.matchedInvoices || []) {
        for (const candidate of [mInv?.invoiceNoKey, mInv?.formattedInvoiceNo, mInv?.invoiceNo, mInv?.rawInvoiceNo]) {
          const ref = String(candidate || "").trim().toLowerCase();
          if (ref) assignedNos.add(ref);
        }
      }
    }
    const projectInvs = computeRemainingInvoices(invAnalysis?.invoices || [], {
      assignedRetainerInvoiceNos: assignedNos,
      cutoff3m: invAnalysis?.cutoff3mIso,
    });

    const retCreated = await createInitialRetainerJobs({
      clientName,
      masterSheetId,
      retainers: retainersToCreate,
    });
    const projCreated = await createInitialProjectJobs({
      clientName,
      masterSheetId,
      invoices: projectInvs,
    });
    checkpoints.historical_pl_and_invoices = true;
    summary.retainersCount =
      (retCreated?.createdCount || 0) +
      (Array.isArray(invAnalysis?.existingRetainers) ? invAnalysis.existingRetainers.length : 0);
    summary.recentProjectsCount =
      (projCreated?.createdCount || 0) + (Number(invAnalysis?.existingProjectJobsCount) || 0);

    await recordStage("Analysing team costs, overheads, and contractor forecast");
    const starterData = await pullAndBuildStarterPlData({ clientName, masterSheetId });
    const defaultedEmployees = applyTier1DeliveryDefaultsToEmployees(starterData?.salaryEmployees || []);
    await pushStarterPlSetup({
      clientName,
      masterSheetId,
      checkedMonthKeys: starterData?.defaultCheckedMonthKeys || [],
      outgoingsMonths: starterData?.outgoingsMonths || [],
      expenseItems: starterData?.expenseCategories || [],
      depreciationItem: starterData?.depreciationItem || null,
      depreciationTreatment: starterData?.depreciationTreatment || null,
      nonOpIncomeItems: starterData?.nonOpIncomeCategories || [],
      nonOpExpenseItems: starterData?.nonOpExpenseCategories || [],
      contractors: starterData?.contractors || [],
      salaryEmployees: defaultedEmployees,
      dividends: starterData?.dividends || {},
    });

    // Populate Dashboard & Performance financial statements (no budget seeded for self-serve workspaces)
    await recalculateClientPureRelational({ clientId, clientName, persist: true });
    invalidateClientRelationalFinancialsCache(clientName);

    // Best-effort Day-1 native accounting catalog pulls so Portal Invoices & Contractors show line details immediately
    const liveCtx = await resolveSupabaseSheetContext({ clientId, clientName, spreadsheetId: masterSheetId }).catch(() => null);
    if (liveCtx) {
      await Promise.allSettled([
        pullNativeAccountingInvoices(liveCtx),
        pullNativeAccountingDirectCosts(liveCtx),
      ]);
    }
    checkpoints.team_contractors_and_budget = true;
    summary.detectedEmployeesCount = defaultedEmployees.length;
    summary.directorExcludedFromCos = true;
    summary.staffDefaultDeliveryPct = 100;

    const { data: freshAccCl } = await sb.from("clients").select("metadata").eq("id", clientId).maybeSingle();
    const baseAccMeta = freshAccCl?.metadata && typeof freshAccCl.metadata === "object"
      ? freshAccCl.metadata
      : (clientRow.metadata || {});
    const nextMeta = {
      ...baseAccMeta,
      accountingBackfillCompletedAt: new Date().toISOString(),
    };
    const { error: metaErr } = await sb.from("clients").update({ metadata: nextMeta }).eq("id", clientId);
    if (metaErr) throw new Error(`Failed saving accounting completion metadata: ${metaErr.message}`);

    return await recordStage("Accounting setup complete", "completed");
  } catch (err) {
    console.error("[selfServeOnboarding] runSelfServeAccountingSetup error:", err);
    return await recordStage("Setup paused", "failed", {
      errorCode: "BACKFILL_ERROR",
      errorMessageSafe: safeUserError_(err, "Could not complete accounting setup. Please retry."),
    });
  }
}

export async function listCrmContainersForSelfServe({ clientRow, tool }) {
  const cleanTool = String(tool || "").trim().toLowerCase();
  const isSandbox = clientRow?.metadata?.isSandboxTest === true;
  if (isSandbox) {
    if (cleanTool.includes("monday")) return { tool: "monday", items: [...SANDBOX_MONDAY_BOARDS] };
    if (cleanTool.includes("clickup")) return { tool: "clickup", items: [...SANDBOX_CLICKUP_VIEWS] };
    return { tool: cleanTool, items: [] };
  }
  const clientName = clientRow.client_name;
  const masterSheetId = clientRow.master_sheet_id || `sb-master-${clientRow.normalized_key}`;
  const normTool = normalizeIntegrationToolKey(cleanTool);
  if (!isCrmPickerTool(normTool)) {
    return { tool: normTool || cleanTool, items: [] };
  }
  const res = await listCrmSourcesForClient({
    clientId: clientRow.id,
    clientName,
    masterSheetId,
    tool: normTool,
  });
  if (!res.ok) {
    throw new Error(
      safeUserError_(
        new Error(res.error || "Could not load CRM options."),
        "Could not load available boards or lists from your CRM."
      )
    );
  }
  return {
    tool: normTool,
    primaryLabel: res.primaryLabel || "",
    secondaryLabel: res.secondaryLabel || "",
    allowAllOption: false,
    items: (Array.isArray(res.items) ? res.items : []).map((it) => ({
      id: String(it.id),
      name: String(it.name || it.id),
    })),
    secondaryItems: (Array.isArray(res.secondaryItems) ? res.secondaryItems : []).map((it) => ({
      id: String(it.id),
      name: String(it.name || it.id),
    })),
  };
}

export async function inspectSelfServeCrm({ clientRow }) {
  const clientName = clientRow.client_name;
  const masterSheetId = clientRow.master_sheet_id || `sb-master-${clientRow.normalized_key}`;
  const crmTool = String(clientRow.metadata?.crmTool || "None").trim();
  const isSandbox = clientRow.metadata?.isSandboxTest === true;

  if (!isSandbox) {
    const ctx = await resolveSupabaseSheetContext({ clientId: clientRow.id, clientName }).catch(() => null);
    if (ctx) {
      let pullRes;
      try {
        pullRes = await pullNativeCrmDeals(ctx, { forceOverwrite: true });
      } catch (pullErr) {
        throw new Error(
          safeUserError_(
            pullErr,
            "Could not read deals from your CRM. Please check your connection and try again."
          )
        );
      }
      if (pullRes && pullRes.success === false && !pullRes.skipped) {
        throw new Error(
          safeUserError_(
            new Error(pullRes.lastError || ""),
            "Could not read deals from your CRM. Please check your connection and try again."
          )
        );
      }
    }
  }

  const suggestions = await suggestCrmMappings({ clientName, masterSheetId });
  return {
    crmTool,
    crmDrives: "Pipeline",
    detectedCrmTool: suggestions.detectedCrmTool || crmTool,
    totalRecordsAnalysed: suggestions.totalRecordsAnalysed || 0,
    availableHeaders: suggestions.availableHeaders || [],
    uniqueStatusOptions: suggestions.uniqueStatusOptions || [],
    fieldMappings: suggestions.fieldMappings || {},
    jobDefinitions: suggestions.jobDefinitions || {},
  };
}

export const SELF_SERVE_DEFAULT_FREQUENCIES = Object.freeze({
  invoices: "2 hrs",
  crm: "1 hr",
  expenses: "2 hrs",
});

/**
 * Builds the canonical self-serve CRM automation config:
 * - Starts from `clean_pipeline_protected_confirmed` (auto-syncs mapped Pipeline fields, marks unmapped fields Ignore|Ignore).
 * - Sets Pipeline missingInCrm to Include|Ignore (auto-deletes open Pipeline deals removed from CRM without PMA alerts).
 * - When `crmDrives === "PipeAndConf"`, sets Confirmed missingInCrm and revenue/directCosts/projectRetainer to Ignore|Ignore
 *   so Confirmed figures stay protected without stranding items in an unreachable PMA Triage queue.
 */
export function buildSelfServeCrmAutomationConfig({
  prevCrm = {},
  crmDrives = "Pipeline",
  crmFieldMappings = null,
  availableCrmHeaders = null,
  pipelineAddJobsToConf = "Yes",
  preOnboardingWonCodes = undefined,
} = {}) {
  let next = applyCrmPreset(prevCrm, "clean_pipeline_protected_confirmed", {
    crmDrives,
    crmFieldMappings,
    availableCrmHeaders,
    isJobCosting: false,
  });

  next.rules = applyUnifiedCrmStageRuleEdit(next.rules, {
    stageName: "Pipeline",
    crmDrives,
    target: "missingInCrm",
    nextPair: "Include|Ignore",
  });

  if (crmDrives === "PipeAndConf") {
    next.rules = applyUnifiedCrmStageRuleEdit(next.rules, {
      stageName: "Confirmed",
      crmDrives,
      target: "missingInCrm",
      nextPair: "Ignore|Ignore",
    });
    for (const [fieldKey, storedLabel] of [
      ["revenue", "Revenue mismatch?"],
      ["directCosts", "Direct costs mismatch?"],
      ["projectRetainer", "Project / retainer mismatch?"],
    ]) {
      next.rules = applyUnifiedCrmStageRuleEdit(next.rules, {
        stageName: "Confirmed",
        crmDrives,
        target: "field",
        fieldKey,
        storedLabel,
        nextPair: "Ignore|Ignore",
        side: "both",
      });
    }
  }

  const prevCrmObj = /** @type {Record<string, any>} */ (prevCrm && typeof prevCrm === "object" ? prevCrm : {});
  return {
    ...prevCrmObj,
    ...next,
    monthsToCompare: String(prevCrmObj.monthsToCompare || "6"),
    monthsForOthers: String(prevCrmObj.monthsForOthers || "6"),
    pipelineAddJobsToConf,
    ...(preOnboardingWonCodes !== undefined ? { preOnboardingWonCodes } : {}),
  };
}

export async function applySelfServeCrm({
  clientRow,
  fieldMappings,
  jobDefinitions,
  crmDrives = "Pipeline",
  userEmail = "SelfServeOnboarding",
}) {
  const sb = getSupabaseAdmin();
  if (!sb) throw new Error("Supabase is not configured.");
  const clientId = clientRow.id;
  const clientName = clientRow.client_name;
  const masterSheetId = clientRow.master_sheet_id || `sb-master-${clientRow.normalized_key}`;
  const isSandbox = clientRow.metadata?.isSandboxTest === true;
  const safeDrives = crmDrives === "PipeAndConf" ? "PipeAndConf" : "Pipeline";

  await applyCrmMappings({
    clientName,
    masterSheetId,
    fieldMappings,
    jobDefinitions,
  });

  const [freshTkiBeforeSeq, connCfg] = await Promise.all([
    loadTenantKeyInfo(clientId, { supabase: sb, bypassCache: true }).catch(() => null),
    loadTenantConnectorConfig({ clientId, clientName }, { supabase: sb }).catch(() => null),
  ]);

  const preSeqCrmAuto = buildSelfServeCrmAutomationConfig({
    prevCrm: freshTkiBeforeSeq?.automation_config?.crm || {},
    crmDrives: safeDrives,
    crmFieldMappings: freshTkiBeforeSeq?.crm_field_mappings || fieldMappings,
    availableCrmHeaders: connCfg?.crm_raw_headers || null,
    pipelineAddJobsToConf: safeDrives === "Pipeline" ? "No" : "Yes",
    preOnboardingWonCodes: [],
  });

  await saveClientSettings({
    clientName,
    masterSheetId,
    settings: {
      crm: {
        crmDrives: safeDrives,
      },
      automation: {
        crm: preSeqCrmAuto,
      },
    },
  });

  const ctx = await resolveSupabaseSheetContext({ clientName }).catch(() => null);
  let seqRes = null;
  if (ctx) {
    try {
      seqRes = await runNativeCrmSequenceDirect(ctx, {
        skipPull: Boolean(isSandbox),
        allowCrmSwingOverride: true,
        userEmail,
      });
      if (seqRes && seqRes.success === false) {
        console.warn("[selfServeOnboarding] CRM sequence returned unsuccessful:", seqRes.message || seqRes.logs);
      }
    } catch (seqErr) {
      console.warn("[selfServeOnboarding] CRM sequence warning:", seqErr?.message || seqErr);
    }
  }

  const preOnboardingWonCodes =
    safeDrives === "Pipeline"
      ? (Array.isArray(seqRes?.confirmedDealCodes) ? seqRes.confirmedDealCodes : [])
      : [];

  await saveClientSettings({
    clientName,
    masterSheetId,
    settings: {
      automation: {
        crm: {
          ...preSeqCrmAuto,
          pipelineAddJobsToConf: "Yes",
          preOnboardingWonCodes,
        },
      },
    },
  });

  const isAlreadyLive = clientRow.metadata?.pulseLive === true;
  if (!isSandbox && isAlreadyLive) {
    const [existingTki, globalNewDefaults] = await Promise.all([
      loadTenantKeyInfo(clientId, {
        supabase: sb,
        bypassCache: true,
        includeConnectorState: false,
      }).catch(() => null),
      getGlobalNewClientDefaults(sb).catch(() => null),
    ]);
    const selfServeFreqs =
      globalNewDefaults?.selfServe?.automation?.frequencies || SELF_SERVE_DEFAULT_FREQUENCIES;
    const prevAuto = existingTki?.automation_config && typeof existingTki.automation_config === "object" ? existingTki.automation_config : {};
    const prevFreqs = prevAuto.frequencies && typeof prevAuto.frequencies === "object" ? prevAuto.frequencies : {};
    const nowIso = new Date().toISOString();
    const { error: tkiFreqErr } = await sb
      .from("tenant_key_info")
      .update({
        automation_config: { ...prevAuto, frequencies: { ...prevFreqs, crm: selfServeFreqs.crm } },
        updated_at: nowIso,
      })
      .eq("client_id", clientId);
    if (tkiFreqErr) console.warn("[selfServeOnboarding] enable CRM tki frequency warning:", tkiFreqErr.message);
    const { error: schedCrmErr } = await sb
      .from("sync_schedules")
      .update({ crm_freq: selfServeFreqs.crm, updated_at: nowIso })
      .eq("client_id", clientId);
    if (schedCrmErr) console.warn("[selfServeOnboarding] enable CRM sync_schedules warning:", schedCrmErr.message);
  }

  await recalculateClientPureRelational({ clientId, clientName, persist: true }).catch(() => null);
  invalidateTenantKeyInfoCache(clientName, clientId);
  invalidateClientRelationalFinancialsCache(clientName);

  const { data: freshCrmCl } = await sb.from("clients").select("metadata").eq("id", clientId).maybeSingle();
  const baseCrmMeta = freshCrmCl?.metadata && typeof freshCrmCl.metadata === "object"
    ? freshCrmCl.metadata
    : (clientRow.metadata || {});
  const nextMeta = {
    ...baseCrmMeta,
    crmDrives: safeDrives,
    crmSetupCompletedAt: new Date().toISOString(),
  };
  const { error: metaErr } = await sb.from("clients").update({ metadata: nextMeta }).eq("id", clientId);
  if (metaErr) throw new Error(`Failed saving CRM completion state: ${metaErr.message}`);

  return { ok: true, crmDrives: safeDrives };
}

export async function finalizeSelfServeGoLive({ clientRow, userEmail = "SelfServeOwner" }) {
  const sb = getSupabaseAdmin();
  if (!sb) throw new Error("Supabase is not configured.");
  const clientId = clientRow.id;
  const clientName = clientRow.client_name;
  const nowIso = new Date().toISOString();

  const { data: freshCl } = await sb.from("clients").select("metadata").eq("id", clientId).maybeSingle();
  const freshMeta = freshCl?.metadata && typeof freshCl.metadata === "object"
    ? freshCl.metadata
    : (clientRow.metadata || {});
  const isSandboxTest = freshMeta.isSandboxTest === true;

  let hasCompletedAccounting = Boolean(freshMeta.accountingBackfillCompletedAt);
  if (!hasCompletedAccounting) {
    const { data: doneRun } = await sb
      .from("onboarding_ingestion_runs")
      .select("id")
      .eq("client_id", clientId)
      .eq("phase", "accounting_backfill")
      .eq("status", "completed")
      .limit(1)
      .maybeSingle();
    hasCompletedAccounting = Boolean(doneRun?.id);
  }
  if (!hasCompletedAccounting) {
    throw createHttpError_("Please complete your accounting import before launching your workspace.", 400);
  }

  await recalculateClientPureRelational({ clientId, clientName, persist: true });
  invalidateClientRelationalFinancialsCache(clientName);

  const hasCrm = Boolean(
    freshMeta.crmTool &&
    freshMeta.crmTool !== "None" &&
    freshMeta.crmDrives !== "NA" &&
    (freshMeta.crmSetupCompletedAt || freshMeta.sandboxCrmConnected)
  );
  const nextMeta = {
    ...freshMeta,
    setupMode: false,
    pulseLive: true,
    tier1CompletedAt: nowIso,
    goLiveBy: userEmail,
    ...(hasCrm ? {} : { crmTool: "None", crmDrives: "NA" }),
  };
  const { error: clientErr } = await sb
    .from("clients")
    .update({ metadata: nextMeta, updated_at: nowIso })
    .eq("id", clientId);
  if (clientErr) throw new Error(`Failed updating workspace live state: ${clientErr.message}`);

  await updateClientSetupOverviewRow(null, {
    clientName,
    status: "LIVE",
    progressPercent: 100,
    completedAt: nowIso,
  }).catch(() => { });

  const [existingTki, globalNewDefaults] = await Promise.all([
    loadTenantKeyInfo(clientId, { supabase: sb, includeConnectorState: false }).catch(() => null),
    getGlobalNewClientDefaults(sb).catch(() => null),
  ]);
  const selfServeFreqs =
    globalNewDefaults?.selfServe?.automation?.frequencies || SELF_SERVE_DEFAULT_FREQUENCIES;
  const prevAuto = existingTki?.automation_config && typeof existingTki.automation_config === "object" ? existingTki.automation_config : {};
  const nextFreqs = isSandboxTest
    ? { invoices: "", crm: "", expenses: "" }
    : {
        invoices: selfServeFreqs.invoices,
        crm: hasCrm ? selfServeFreqs.crm : "",
        expenses: selfServeFreqs.expenses,
      };

  const { error: tkiErr } = await sb
    .from("tenant_key_info")
    .update({
      automation_config: { ...prevAuto, frequencies: nextFreqs },
      ...(hasCrm ? {} : { crm_tool: "None", crm_drives: "NA" }),
      updated_at: nowIso,
    })
    .eq("client_id", clientId);
  if (tkiErr) console.warn("[selfServeOnboarding] update tki frequencies warning:", tkiErr.message);

  const { error: schedErr } = await sb
    .from("sync_schedules")
    .update({
      automation_enabled: !isSandboxTest,
      inv_freq: nextFreqs.invoices,
      crm_freq: nextFreqs.crm,
      exp_freq: nextFreqs.expenses,
      updated_at: nowIso,
    })
    .eq("client_id", clientId);
  if (schedErr) console.warn("[selfServeOnboarding] enable sync_schedules warning:", schedErr.message);

  invalidatePortalLiveGateCache(clientName);
  invalidateTenantKeyInfoCache(clientName, clientId);
  clearAllClientsMemoryCache();
  clearSsrClientsMemoryCache();
  await invalidateAllClientsRedisKeys().catch(() => { });
  await invalidatePmaClientCache(
    clientRow.client_sheet_id || clientId,
    clientRow.master_sheet_id || "",
    ["all", "setup", "views", "performance", "budget"]
  ).catch(() => { });
  if (redisClient?.isOpen) {
    await redisClient.set(
      `pulse:setup:${clientRow.normalized_key}`,
      JSON.stringify({
        clientName,
        masterSheetId: clientRow.master_sheet_id || "",
        clientSheetId: clientRow.client_sheet_id || "",
        setupMode: false,
        pulseLive: true,
        accountingTool: nextMeta.accountingTool || "None",
        crmTool: hasCrm ? (nextMeta.crmTool || "None") : "None",
        crmDrives: hasCrm ? (nextMeta.crmDrives || "Pipeline") : "NA",
        updatedAt: nowIso,
      })
    ).catch(() => { });
  }

  return {
    ok: true,
    live: true,
    redirectTo: `/pulse?client=${encodeURIComponent(clientName)}`,
  };
}

export async function getSanitizedOnboardingState(clientRow, membershipRole = "owner") {
  const meta = clientRow?.metadata && typeof clientRow.metadata === "object" ? clientRow.metadata : {};
  const clientId = clientRow.id;
  const clientName = clientRow.client_name;
  const masterSheetId = clientRow.master_sheet_id || `sb-master-${clientRow.normalized_key}`;

  const [runsByPhase, tki] = await Promise.all([
    getLatestIngestionRuns(clientId),
    loadTenantKeyInfo(clientId, { includeConnectorState: false }).catch(() => null),
  ]);
  const accToolName = meta.accountingTool || tki?.accounting_tool || "None";
  const crmToolName = meta.crmTool || tki?.crm_tool || "None";
  const accKey = accToolName !== "None" ? normalizeIntegrationToolKey(accToolName) : "";
  const crmKey = crmToolName !== "None" ? normalizeIntegrationToolKey(crmToolName) : "";
  const [accStatusRaw, crmStatusRaw] = await Promise.all([
    accKey && !meta.isSandboxTest
      ? getIntegrationStatus({ clientKey: clientName, masterSheetId, tool: accKey }).catch(() => ({ connected: false }))
      : Promise.resolve({ connected: Boolean(meta.accountingBackfillCompletedAt || meta.sandboxAccountingPreset) }),
    crmKey && !meta.isSandboxTest
      ? getIntegrationStatus({ clientKey: clientName, masterSheetId, tool: crmKey }).catch(() => ({ connected: false }))
      : Promise.resolve({ connected: Boolean(meta.sandboxCrmConnected || meta.crmSetupCompletedAt) }),
  ]);
  /** @type {Record<string, any>} */
  const accStatus = accStatusRaw && typeof accStatusRaw === "object" ? accStatusRaw : {};
  /** @type {Record<string, any>} */
  const crmStatus = crmStatusRaw && typeof crmStatusRaw === "object" ? crmStatusRaw : {};
  const crmHasLinkedSource =
    !crmKey || meta.isSandboxTest || !isCrmPickerTool(crmKey)
      ? true
      : hasLinkedCrmSourceConfig({
          toolKey: crmKey,
          crmConn: tki?.crm_connection_config || {},
          metadata: crmStatus?.metadata || {},
        });

  const sb = getSupabaseAdmin();
  let pendingInvites = [];
  if (sb) {
    const { data: invData, error: invErr } = await sb
      .from("workspace_onboarding_invites")
      .select("id, invited_email, invited_name, scope, status, expires_at, created_at")
      .eq("client_id", clientId)
      .order("created_at", { ascending: false })
      .limit(20);
    if (!invErr && Array.isArray(invData)) {
      pendingInvites = invData;
    }
  }

  return {
    clientId,
    clientName,
    membershipRole,
    selfServeEdition: meta.selfServeEdition === true,
    isSandboxTest: meta.isSandboxTest === true,
    setupMode: meta.setupMode === true,
    pulseLive: meta.pulseLive === true || meta.setupMode !== true,
    accountingTool: accToolName,
    crmTool: crmToolName,
    crmDrives: meta.crmDrives || "Pipeline",
    accountingConnected: Boolean(accStatus?.connected || meta.sandboxAccountingPreset),
    accountingTenantSelectionRequired: accStatus?.status === "tenant_selection_required",
    availableTenants: Array.isArray(accStatus?.availableTenants) ? accStatus.availableTenants : [],
    crmConnected: Boolean((crmStatus?.connected && crmHasLinkedSource) || meta.sandboxCrmConnected),
    tier1CompletedAt: meta.tier1CompletedAt || null,
    tier2Checklist: meta.tier2Checklist || {
      topLineMode: false,
      categoriesAndContractors: false,
      teamAndDelivery: false,
      retainersAndBudget: false,
      crmRefinement: false,
    },
    tier2Dismissed: meta.tier2Dismissed === true,
    revenueOrIncomeMode: tki?.revenue_or_income_mode || "Revenue",
    directCostsMode: tki?.direct_costs_mode || "Contractors",
    useDirectContractorCosts: tki?.use_direct_contractor_costs || tki?.key_info_extra?.use_direct_contractor_costs || "No",
    useDirectPassthroughCosts: tki?.use_direct_passthrough_costs || tki?.key_info_extra?.use_direct_passthrough_costs || "No",
    jobCostingPct: Number(tki?.job_costing_pct ?? tki?.key_info_extra?.job_costing_pct ?? 0) || 0,
    runs: runsByPhase,
    invites: pendingInvites,
  };
}
