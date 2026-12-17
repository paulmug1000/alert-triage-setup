import { getSupabaseAdmin } from "../services/supabaseClient.js";
import { getClientSettings, saveClientSettings } from "../services/clientSettingsService.js";
import { applyUnifiedCrmStageRuleEdit, buildUnifiedCrmStageRuleViewModel } from "../utils/crmSyncPermissions.js";
import { ensureRedisConnected, redisClient } from "../services/redisClient.js";

const applyMode = process.argv.includes("--apply");
const TARGET_CLIENT = "Beyond the Blueprint";

async function main() {
  console.log("==================================================================");
  console.log(`UPDATE BTB MISSING-IN-CRM RULES [${applyMode ? "APPLY MODE" : "DRY-RUN MODE"}]`);
  console.log("==================================================================");

  const sb = getSupabaseAdmin();
  if (!sb) throw new Error("Supabase admin client unavailable");

  const { data: clients, error } = await sb
    .from("clients")
    .select("id, client_name, master_sheet_id, client_sheet_id")
    .eq("client_name", TARGET_CLIENT)
    .limit(5);
  if (error) throw new Error(`Failed loading ${TARGET_CLIENT}: ${error.message}`);
  const client = (clients || [])[0];
  if (!client) throw new Error(`Client "${TARGET_CLIENT}" not found`);

  const curSettings = await getClientSettings({
    clientName: client.client_name,
    masterSheetId: client.master_sheet_id,
    clientSheetId: client.client_sheet_id,
    bypassCache: true,
  });

  const crmDrives = curSettings.crm?.crmDrives || "PipeAndConf";
  const prevRules = curSettings.automation?.crm?.rules || {};

  const prevPipeVm = buildUnifiedCrmStageRuleViewModel("Pipeline", prevRules, { crmDrives });
  const prevConfVm = buildUnifiedCrmStageRuleViewModel("Confirmed", prevRules, { crmDrives });
  console.log(`Before -> Pipeline missingInCrm: ${prevPipeVm.missingInCrmRow.pair}`);
  console.log(`Before -> Confirmed missingInCrm: ${prevConfVm.missingInCrmRow.pair}`);

  let nextRules = applyUnifiedCrmStageRuleEdit(prevRules, {
    stageName: "Pipeline",
    crmDrives,
    target: "missingInCrm",
    nextPair: "Include|Include",
  });
  nextRules = applyUnifiedCrmStageRuleEdit(nextRules, {
    stageName: "Confirmed",
    crmDrives,
    target: "missingInCrm",
    nextPair: "Exclude|Include",
  });

  const nextPipeVm = buildUnifiedCrmStageRuleViewModel("Pipeline", nextRules, { crmDrives });
  const nextConfVm = buildUnifiedCrmStageRuleViewModel("Confirmed", nextRules, { crmDrives });
  console.log(`After  -> Pipeline missingInCrm: ${nextPipeVm.missingInCrmRow.pair}`);
  console.log(`After  -> Confirmed missingInCrm: ${nextConfVm.missingInCrmRow.pair}`);

  if (nextPipeVm.missingInCrmRow.pair !== "Include|Include") {
    throw new Error(`Expected Pipeline missingInCrm Include|Include, got ${nextPipeVm.missingInCrmRow.pair}`);
  }
  if (nextConfVm.missingInCrmRow.pair !== "Exclude|Include") {
    throw new Error(`Expected Confirmed missingInCrm Exclude|Include, got ${nextConfVm.missingInCrmRow.pair}`);
  }

  if (!applyMode) {
    console.log("Dry-run complete. Re-run with --apply to save.");
    return;
  }

  const nextPayload = {
    ...curSettings,
    automation: {
      ...(curSettings.automation || {}),
      crm: {
        ...(curSettings.automation?.crm || {}),
        rules: nextRules,
      },
    },
  };

  await saveClientSettings({
    clientName: client.client_name,
    masterSheetId: client.master_sheet_id,
    clientSheetId: client.client_sheet_id,
    settings: nextPayload,
  });

  const verifySettings = await getClientSettings({
    clientName: client.client_name,
    masterSheetId: client.master_sheet_id,
    clientSheetId: client.client_sheet_id,
    bypassCache: true,
  });
  const verifyPipeVm = buildUnifiedCrmStageRuleViewModel("Pipeline", verifySettings.automation?.crm?.rules || {}, { crmDrives });
  const verifyConfVm = buildUnifiedCrmStageRuleViewModel("Confirmed", verifySettings.automation?.crm?.rules || {}, { crmDrives });
  console.log(`Verified saved -> Pipeline=${verifyPipeVm.missingInCrmRow.pair}, Confirmed=${verifyConfVm.missingInCrmRow.pair}`);
}

main()
  .catch((err) => {
    console.error("FATAL:", err);
    process.exitCode = 1;
  })
  .finally(async () => {
    try {
      await ensureRedisConnected(200).catch(() => false);
      if (redisClient?.isOpen) await redisClient.quit();
    } catch { }
  });
