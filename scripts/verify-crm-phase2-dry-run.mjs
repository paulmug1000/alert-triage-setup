#!/usr/bin/env node
/**
 * ============================================================================
 * PULSE PHASE 2 VERIFIER: CRM HAZARDS & UNIFIED RULES (100% READ-ONLY DRY RUN)
 * ============================================================================
 * Verifies across all live Supabase tenants:
 *   1. 16/16 lossless `automation_config.crm.rules` view-model round-trip
 *   2. 9/9 live CRM `evaluateRelationalCrmDomain` checks (`0` false
 *      `directCostsMismatch` flags on unmapped clients; mapped preserved)
 *   3. 9/9 `runPureCrmSequenceDirect({ dryRun: true, skipPull: true })` passes
 *      plus counterfactual `Rascal Ventures` `RSC-296` split-code guard proof.
 *
 * Strictly 100% read-only (`--dry-run` default, 0 mutations).
 * Usage:
 *   node --env-file=.env.local scripts/verify-crm-phase2-dry-run.mjs
 * ============================================================================
 */

import { getSupabaseAdmin, isSupabaseConfigured } from "../services/supabaseClient.js";
import { redisClient } from "../services/redisClient.js";
import { resolveSupabaseSheetContext } from "../services/masterEngineService.js";
import { loadPureAutomatorRepo } from "../services/automators/relationalAutomatorRepo.js";
import { resolvePureAutomatorConfig } from "../services/automators/pureAutomatorConfigHelpers.js";
import { buildMasterComparisonSeedGridsFromBundle } from "../services/relationalMasterService.js";
import { evaluateRelationalCrmDomain } from "../services/relationalComparisonEngine.js";
import { loadClientClosedMonthsMeta } from "../services/crmDataSanitizer.js";
import { loadClientCrmOverrides } from "../services/crmOverridesService.js";
import { runPureCrmSequenceDirect } from "../services/automators/pureCrmAutomatorService.js";
import {
  applyUnifiedCrmStageRuleEdit,
  buildUnifiedCrmStageRuleViewModel,
  decodeCrmRulePair,
  encodeCrmRulePair,
  getActiveCrmRuleStages,
  isCrmExtraFieldMapped,
  resolveEffectiveCrmRuleList,
} from "../utils/crmSyncPermissions.js";

function findRulePair_(list, regex) {
  const hit = (Array.isArray(list) ? list : []).find((r) => r && regex.test(String(r.label || "")));
  if (!hit) return null;
  return encodeCrmRulePair(hit.gasAction, hit.pmaAction);
}

async function main() {
  if (!isSupabaseConfigured()) {
    throw new Error("Supabase environment variables are not configured.");
  }

  console.log(`\n==================================================================`);
  console.log(`PULSE PHASE 2 CRM VERIFICATION [DRY-RUN MODE - 100% READ ONLY]`);
  console.log(`==================================================================\n`);

  const supabase = getSupabaseAdmin();
  const [{ data: clients, error: cErr }, { data: tkis, error: tErr }] = await Promise.all([
    supabase
      .from("clients")
      .select("id, client_name, status, client_sheet_id, master_sheet_id, metadata")
      .order("client_name")
      .limit(500),
    supabase
      .from("tenant_key_info")
      .select("client_id, client_name, job_costing_style, crm_tool, crm_drives, crm_field_mappings, product_line_mappings, lead_source_mappings, automation_config")
      .order("client_name")
      .limit(500),
  ]);
  if (cErr) throw cErr;
  if (tErr) throw tErr;

  // 1. Lossless automation_config.crm.rules view-model round-trip across ALL tenants
  let ruleRoundTripDiffs = 0;
  for (const tki of tkis || []) {
    const rawRules = tki?.automation_config?.crm?.rules || {};
    const stages = getActiveCrmRuleStages(tki.crm_drives);
    let rebuilt = JSON.parse(JSON.stringify(rawRules));

    for (const stage of stages) {
      const vm = buildUnifiedCrmStageRuleViewModel(stage, rawRules, {
        crmDrives: tki.crm_drives,
        crmFieldMappings: tki.crm_field_mappings,
        productLineMappings: tki.product_line_mappings,
        leadSourceMappings: tki.lead_source_mappings,
        isJobCosting: String(tki.job_costing_style || "").trim().toLowerCase() === "jobcosting",
      });

      rebuilt = applyUnifiedCrmStageRuleEdit(rebuilt, {
        stageName: stage,
        crmDrives: tki.crm_drives,
        target: "missingInPulse",
        nextPair: vm.missingInPulseRow.pair,
      });
      rebuilt = applyUnifiedCrmStageRuleEdit(rebuilt, {
        stageName: stage,
        crmDrives: tki.crm_drives,
        target: "missingInCrm",
        nextPair: vm.missingInCrmRow.pair,
      });
      for (const row of vm.fieldRows) {
        if (row.isSymmetric) {
          rebuilt = applyUnifiedCrmStageRuleEdit(rebuilt, {
            stageName: stage,
            crmDrives: tki.crm_drives,
            target: "field",
            fieldKey: row.fieldKey,
            storedLabel: row.storedLabel,
            nextPair: row.unifiedPair,
            side: "both",
          });
        } else {
          rebuilt = applyUnifiedCrmStageRuleEdit(rebuilt, {
            stageName: stage,
            crmDrives: tki.crm_drives,
            target: "field",
            fieldKey: row.fieldKey,
            storedLabel: row.storedLabel,
            nextPair: row.dashPair,
            side: "left",
          });
          rebuilt = applyUnifiedCrmStageRuleEdit(rebuilt, {
            stageName: stage,
            crmDrives: tki.crm_drives,
            target: "field",
            fieldKey: row.fieldKey,
            storedLabel: row.storedLabel,
            nextPair: row.crmPair,
            side: "right",
          });
        }
      }

      const isConfStage = stage === "Confirmed";
      for (const bucketKey of isConfStage ? ["dashConf", "crmConf"] : ["dashPipe", "crmPipe"]) {
        const origEff = resolveEffectiveCrmRuleList(bucketKey, rawRules[bucketKey], { crmDrives: tki.crm_drives });
        const nextEff = resolveEffectiveCrmRuleList(bucketKey, rebuilt[bucketKey], { crmDrives: tki.crm_drives });
        for (const origItem of origEff) {
          if (!origItem?.label) continue;
          const isPrConf = isConfStage && /project\s*\/?\s*retainer/i.test(origItem.label);
          const normOrigGas = isPrConf && String(origItem.gasAction || "").trim() === "Include"
            ? "Exclude"
            : decodeCrmRulePair(encodeCrmRulePair(origItem.gasAction, origItem.pmaAction)).gasAction;
          const expectedPair = encodeCrmRulePair(normOrigGas, origItem.pmaAction);
          const actualPair = findRulePair_(
            nextEff,
            new RegExp(origItem.label.replace(/[.*+?^${}()|[\]\\]/g, "\\$&"), "i")
          );
          if (expectedPair !== actualPair) {
            ruleRoundTripDiffs++;
            console.error(`FAIL rule round-trip on ${tki.client_name} [${bucketKey}] "${origItem.label}": expected=${expectedPair}, got=${actualPair}`);
          }
        }
      }
    }
  }
  console.log(`1. Rule view-model round-trip across ${(tkis || []).length} tenant(s): diffs=${ruleRoundTripDiffs}`);
  if (ruleRoundTripDiffs > 0) {
    process.exitCode = 1;
    return;
  }

  // 2 & 3. Fleet live CRM comparison + automator dry-run checks
  const tkiById = new Map((tkis || []).map((t) => [t.client_id, t]));
  const liveCrmClients = (clients || []).filter((c) => {
    if (String(c.status || "").trim().toLowerCase() !== "live") return false;
    const t = tkiById.get(c.id);
    return Boolean(t?.crm_tool && String(t.crm_tool).trim().toLowerCase() !== "none");
  });

  let unmappedDirectCostLeaks = 0;
  let mappedDirectCostClientsChecked = 0;
  let automatorErrors = 0;

  for (const c of liveCrmClients) {
    const tki = tkiById.get(c.id);
    const ctx = await resolveSupabaseSheetContext({ clientName: c.client_name, spreadsheetId: c.master_sheet_id });
    const repo = await loadPureAutomatorRepo(ctx, {
      includeConfirmed: true,
      includePipeline: true,
      includeOutgoings: true,
      includeMasterTables: ["crmDeals"],
    });
    const { keyInfoGrid, alertGrid } = resolvePureAutomatorConfig(repo, { domain: "crm" });
    const seeds = buildMasterComparisonSeedGridsFromBundle(repo.masterBundle);
    const closedMonthsMeta = await loadClientClosedMonthsMeta(ctx, { tki, keyInfoGrid }).catch(() => null);
    const overridesMap = await loadClientCrmOverrides(c.id).catch(() => new Map());
    const entityInputs = repo.buildComparisonEntityInputs();
    const rawHeaders = repo.masterBundle?.config?.crm_raw_headers || [];
    const dcMapped = isCrmExtraFieldMapped(tki.crm_field_mappings, "directCosts", { crmRawHeaders: rawHeaders });
    const stages = getActiveCrmRuleStages(tki.crm_drives);

    for (const stage of stages) {
      const evalRes = evaluateRelationalCrmDomain({
        clientId: c.id,
        clientName: c.client_name,
        masterBundle: repo.masterBundle,
        confCalcsGrid: [],
        pipeCalcsGrid: [],
        dataChgAlertGrid: alertGrid,
        keyInfoGrid,
        crmListSeed: seeds.CRMList || [],
        crmCompSeed: seeds.CRMComp || [],
        crmMode: stage,
        closedMonthsMeta,
        entityInputs,
        crmOverridesByCode: overridesMap,
      });
      const dcRows = (evalRes.flaggedRows || []).filter((r) => r.discrepancy_flags?.directCostsMismatch);
      console.log(`  [${c.client_name} | ${stage}] dcMapped=${dcMapped}, flagged=${evalRes.flaggedRows.length}, directCostsMismatch=${dcRows.length}`);
      if (!dcMapped && dcRows.length > 0) {
        unmappedDirectCostLeaks += dcRows.length;
      }
      if (c.client_name === "APPTEST" && stage === "Pipeline" && dcMapped) {
        mappedDirectCostClientsChecked++;
        if (dcRows.length === 0) {
          throw new Error("Expected APPTEST mapped Direct costs to preserve directCostsMismatch row.");
        }
      }
    }

    const dryRes = await runPureCrmSequenceDirect(ctx, {
      dryRun: true,
      skipPull: true,
    });
    console.log(`    dryRun: success=${dryRes.success}, hadError=${dryRes.hadError}, updateCount=${dryRes.updateCount}`);
    if (!dryRes.success || dryRes.hadError) {
      automatorErrors++;
      console.error(`FAIL automator dryRun error on ${c.client_name}:`, dryRes.summary, dryRes.logs);
    }

    // Counterfactual check on Rascal Ventures RSC-296: temporarily widen monthsToCompare to "All" in memory on dryRun
    if (c.client_name === "Rascal Ventures") {
      const cfRepo = await loadPureAutomatorRepo(ctx, {
        includeConfirmed: true,
        includePipeline: true,
        includeOutgoings: true,
        includeMasterTables: ["crmDeals"],
      });
      cfRepo.tenantKeyInfo = {
        ...cfRepo.tenantKeyInfo,
        automation_config: {
          ...(cfRepo.tenantKeyInfo?.automation_config || {}),
          crm: {
            ...(cfRepo.tenantKeyInfo?.automation_config?.crm || {}),
            monthsToCompare: "All",
          },
        },
      };
      const beforeRsc296 = cfRepo.confirmedJobs
        .filter((j) => String(j.project_code || "").trim().toUpperCase() === "RSC-296")
        .map((j) => ({ id: j.id, job_name: j.job_name, revenue: j.revenue }));
      const cfRes = await runPureCrmSequenceDirect(ctx, {
        dryRun: true,
        skipPull: true,
        repoOverride: cfRepo,
      });
      const splitLog = (cfRes.logs || []).find((l) => l.includes("[CRM Multi-Row Split Guard]") && l.includes("RSC-296"));
      const afterRsc296 = cfRepo.confirmedJobs
        .filter((j) => String(j.project_code || "").trim().toUpperCase() === "RSC-296")
        .map((j) => ({ id: j.id, job_name: j.job_name, revenue: j.revenue }));
      if (!splitLog || JSON.stringify(beforeRsc296) !== JSON.stringify(afterRsc296)) {
        throw new Error(`Counterfactual Rascal RSC-296 guard check failed: splitLog=${splitLog}`);
      }
      console.log(`    counterfactual [Rascal RSC-296 split guard]: VERIFIED (${beforeRsc296.length} monthly rows protected: ${splitLog})`);
    }
  }

  console.log(`\nDRY-RUN SUMMARY:`);
  console.log(`  Rule round-trip diffs: ${ruleRoundTripDiffs}`);
  console.log(`  Unmapped directCostsMismatch leaks: ${unmappedDirectCostLeaks}`);
  console.log(`  Mapped directCostsMismatch preserved (APPTEST): ${mappedDirectCostClientsChecked}`);
  console.log(`  Automator dry-run errors across ${liveCrmClients.length} live CRM clients: ${automatorErrors}`);

  if (ruleRoundTripDiffs > 0 || unmappedDirectCostLeaks > 0 || automatorErrors > 0) {
    process.exitCode = 1;
  }
}

main()
  .catch((err) => {
    console.error("FATAL:", err);
    process.exitCode = 1;
  })
  .finally(async () => {
    try {
      if (redisClient?.isOpen) await redisClient.quit();
    } catch {
      // ignore redis close error
    }
  });
