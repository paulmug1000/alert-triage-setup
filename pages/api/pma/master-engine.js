import { waitUntil } from "@vercel/functions";
import { resolveLiveSessionUser, safeCompareSecret, getTrustedClientIp, checkRateLimit } from "../../../services/authService.js";
import { getSupabaseAdmin } from "../../../services/supabaseClient.js";
import { getSheetsClient } from "../../../services/sheetsClient.js";
import { getCanonicalAcSheetId } from "../../../services/userPermissions.js";
import { logPmaActivity } from "../../../services/pmaLogger.js";
import { invalidatePmaClientCache } from "../../../services/cacheService.js";
import { checkAndNotifyClientParity } from "../../../services/dailyAlertsNotifier.js";
import { assertTrustedOrigin } from "../../../utils/helpers.js";
import { invalidatePrecomputedMemoryCache, handleStorePrecomputed } from "../../../services/triageEngine.js";
import { getGlobalExecutionControls } from "../../../services/globalExecutionControlsService.js";
import {
  getStage2Status,
  migrateClientMasterAndReconToSupabase,
  setClientMasterMode,
  seedClientSheetToSupabase,
  setClientMode,
  materializeClientSheetFromMaster,
  restoreClientSheetImportranges,
  getVirtualTabForInspector,
  updateVirtualTabCellFromInspector,
  updateVirtualTabCellsFromInspector,
  getSupabaseClockStatusAndSyncConfig,
  setSupabaseClockEnabled,
  setSupabaseClockSchedule,
  triggerSupabaseClockNow,
  backfillNormalizedMirrorTablesFromVirtualGrids,
  clearPausedNormalizedMirrorTables,
  resolveSupabaseSheetContext,
  setClientStage1ReadMode,
  VALID_STAGE1_READ_MODES,
  setClientStage2WriteMode,
  VALID_STAGE2_WRITE_MODES,
  setClientStage3AutomatorMode,
  VALID_STAGE3_AUTOMATOR_MODES,
} from "../../../services/masterEngineService.js";
import {
  inspectRelationalDomain,
  inspectMasterComparisonDirect,
  inspectSheetBridgeDiagnostics,
  inspectExecutionLogsDirect,
} from "../../../services/relationalAdminInspectorService.js";
import {
  runNativeMasterSync,
  runNativeMasterAmdAction,
  ensureFreshMasterComparisons,
  recomputeClientComparisonsInSupabase,
} from "../../../services/masterSyncEngine.js";
import {
  listClientSnapshots,
  createClientSnapshot,
  restoreClientSnapshot,
  getSnapshotCompressedBase64ById,
  importLocalSnapshotToCloud,
  deleteClientSnapshot,
  updateBackupPolicy,
  runDailyAutoBackupSweep,
} from "../../../services/supabaseBackupService.js";
import {
  setClientSheetBridgeMode,
  checkAndSyncClientSheetBridge,
  pushSupabaseClientToSheet,
  verifyBridgedClientsParity,
  setClientBridgeCodecMode,
  VALID_BRIDGE_CODEC_MODES,
} from "../../../services/clientSheetBridgeService.js";
import {
  backfillClientRelationalJobs,
  backfillAllClientsRelationalJobs,
  verifyRelationalJobsParity,
  setClientJobsMode,
  verifyRelationalJobsReadParity,
  setClientJobsReadMode,
} from "../../../services/relationalJobsService.js";
import {
  backfillClientOperatingInputs,
  backfillAllClientsOperatingInputs,
  verifyRelationalInputsParity,
  setClientInputsMode,
  verifyRelationalInputsReadParity,
  setClientInputsReadMode,
} from "../../../services/relationalInputsService.js";
import {
  backfillClientMasterIngestion,
  backfillAllClientsMasterIngestion,
  verifyRelationalMasterParity,
  setClientMasterIngestionMode,
  verifyRelationalMasterReadParity,
  setClientMasterReadMode,
} from "../../../services/relationalMasterService.js";
import {
  backfillClientRecon,
  backfillAllClientsRecon,
  verifyRelationalReconParity,
  setClientReconMode,
  verifyRelationalReconReadParity,
  setClientReconReadMode,
} from "../../../services/relationalReconService.js";
import {
  backfillClientFinancials,
  backfillAllClientsFinancials,
  verifyRelationalFinancialsParity,
  setClientFinancialsMode,
  verifyRelationalFinancialsReadParity,
  setClientFinancialsReadMode,
} from "../../../services/relationalFinancialsService.js";
import {
  backfillClientNativeCalc,
  backfillAllClientsNativeCalc,
  verifyNativeClientCalcParity,
  setClientComputeMode,
  verifyRelationalAccountingInvariants,
} from "../../../services/nativeClientCalcService.js";
import {
  backfillClientNativeMasterComparisons,
  backfillAllClientsNativeMasterComparisons,
  verifyNativeMasterComparisonParity,
  setClientMasterComputeMode,
} from "../../../services/nativeMasterComparisonService.js";
import {
  backfillClientNativeConnectors,
  backfillAllClientsNativeConnectors,
  verifyNativeConnectorsStateParity,
  verifyNativeConnectorsMockReplayParity,
  setClientConnectorPullMode,
} from "../../../services/nativeConnectorsParityService.js";
import {
  backfillClientNativeSync,
  backfillAllClientsNativeSync,
  verifyNativeSyncStateParity,
  verifyNativeSyncReplayParity,
  setClientSyncOrchestratorMode,
} from "../../../services/nativeSyncOrchestratorService.js";
import {
  migrateSheetBridgeBaselinesToRelational,
  verifyZeroGridReadiness,
  retireClientGridStorage,
  retireAllClientsGridStorage,
} from "../../../services/gridRetirementService.js";
import {
  backfillRelationalDiscrepancies,
  verifyRelationalDiscrepanciesParity,
  setClientComparisonExecMode,
  pruneLegacyComparisonGridBlobs,
} from "../../../services/relationalComparisonEngine.js";
import {
  verifyDirectRelationalWriteParity,
  setClientJobsWriteMode,
} from "../../../services/relationalWorkspaceService.js";
import {
  verifyRelationalProactiveParity,
  setClientProactiveExecMode,
} from "../../../services/relationalProactiveService.js";
import {
  verifyRelationalCalcParity,
  setClientCalcExecMode,
  compactClientTabBlueprints,
} from "../../../services/relationalCalcService.js";
import {
  verifyPhase7eAutomatorParity,
  setClientAutomatorExecMode,
} from "../../../services/nativeOutgoingsSyncService.js";
import {
  backfillPhase8Foundation,
  verifyPhase8aFoundationParity,
  verifyPhase8bUuidReadiness,
  verifyPhase8cBridgeAndProactiveParity,
  verifyPhase8eInputsSemanticParity,
  verifyPhase8fFinalCutoverReadiness,
  promoteClientsToPureRelational,
  setClientPhase8Mode,
} from "../../../services/phase8BridgeLayoutService.js";
import { verifyPhase8dAutomatorParity } from "../../../services/phase8dParityService.js";

async function refreshPrecomputedAlerts_(sheets, acId) {
  invalidatePrecomputedMemoryCache();
  try {
    const mockReq = {
      body: {
        secret: (process.env.CRON_SECRET || "").trim(),
        automationCommanderSheetId: acId,
      },
      headers: {},
    };
    const mockRes = {
      status: () => ({ json: () => { } }),
    };
    await handleStorePrecomputed(mockReq, mockRes, sheets);
  } catch (err) {
    console.warn("[master-engine] refreshPrecomputedAlerts_ warning:", err.message);
  }
}

function scheduleBackgroundWork_(promise) {
  try {
    if (typeof waitUntil === "function") {
      waitUntil(promise);
    }
  } catch (_) {
    // Outside Vercel runtime, the unawaited promise continues in the event loop
  }
}

function scheduleAlertsRefreshInBackground_(sheets, acId) {
  invalidatePrecomputedMemoryCache();
  const job = refreshPrecomputedAlerts_(sheets, acId).catch((err) => {
    console.warn("[master-engine] background refreshPrecomputedAlerts_ warning:", err.message);
  });
  scheduleBackgroundWork_(job);
}

export const config = {
  maxDuration: 300,
  api: {
    bodyParser: {
      sizeLimit: "4mb",
    },
  },
};

const CRON_ALLOWED_ACTIONS = new Set([
  "status",
  "run_native_sync",
  "run_native_master_sync",
  "sync_sheet_bridge_inbound",
  "sync_sheet_bridge_outbound",
  "verify_sheet_bridge_parity",
  "run_parity_monitor_now",
  "run_daily_backup_sweep",
  "sync_clock_config",
  "trigger_clock_now",
]);

export default async function handler(req, res) {
  const cronSecret = process.env.CRON_SECRET?.trim();
  const authHeader = String(req.headers.authorization || "").trim();
  const headerSecret = String(req.headers["x-cron-secret"] || "").trim();
  const expectedBearer = `Bearer ${cronSecret}`;
  const providedSecret = String(req.body?.secret || headerSecret || authHeader || "").trim();
  const isCronAuth = Boolean(
    cronSecret &&
    providedSecret &&
    (safeCompareSecret(providedSecret, cronSecret) ||
      safeCompareSecret(providedSecret, expectedBearer) ||
      (headerSecret && safeCompareSecret(headerSecret, cronSecret)))
  );

  const sessionUser = isCronAuth ? null : await resolveLiveSessionUser(req, res);
  if (!isCronAuth && !sessionUser) {
    return res.status(401).json({
      success: false,
      error: "Active session required.",
    });
  }
  if (!isCronAuth && (!sessionUser.isAdmin || sessionUser.isReadOnly)) {
    return res.status(403).json({
      success: false,
      error: "Forbidden: System administrator access is required.",
    });
  }

  const rlKey = isCronAuth
    ? `cron:${getTrustedClientIp(req)}`
    : (sessionUser?.email || getTrustedClientIp(req));
  const rl = await checkRateLimit("pma-master-engine", rlKey, 120, 60);
  if (!rl.allowed) {
    return res.status(429).json({ success: false, error: "Too many master engine requests. Please retry shortly." });
  }

  try {
    if (req.method === "GET") {
      const targetClient = String(req.query?.clientName || "APPTEST").trim();
      const status = await getStage2Status(targetClient);
      return res.status(200).json({ success: true, ...status });
    }

    if (req.method !== "POST") {
      return res.status(405).json({ success: false, error: "Method not allowed." });
    }
    if (!isCronAuth && !assertTrustedOrigin(req, res)) return;

    const requestedAction = String(req.body?.action || "status").trim();
    if (isCronAuth && !CRON_ALLOWED_ACTIONS.has(requestedAction)) {
      return res.status(403).json({
        success: false,
        error: `Forbidden: Cron credentials cannot invoke action "${requestedAction}".`,
      });
    }

    const {
      action,
      clientName = "APPTEST",
      masterMode,
      clientMode,
      syncType = "all",
      sheetRole = "master",
      tabName = "KeyInfo",
      maxRows = 300,
      maxCols = 500,
      rowIndex0,
      colIndex0,
      value,
      automationCommanderSheetId,
    } = req.body || {};

    const cleanClient = String(clientName || "APPTEST").trim();
    const acId = automationCommanderSheetId || getCanonicalAcSheetId();

    if (!action || action === "status") {
      const status = await getStage2Status(cleanClient);
      return res.status(200).json({ success: true, ...status });
    }

    if (action === "migrate_client") {
      const sheets = await getSheetsClient();
      const summary = await migrateClientMasterAndReconToSupabase(sheets, cleanClient);
      await logPmaActivity(sheets, {
        automationCommanderSheetId: acId,
        clientName: cleanClient,
        category: "SYSTEM",
        action: "MASTER_RECON_MIGRATED_TO_SUPABASE",
        summary: `Migrated Master & Recon sheets for ${cleanClient} into Supabase (${summary.masterTabsSynced} master tabs, ${summary.reconTabsSynced} recon tabs)`,
        details: summary,
        userEmail: sessionUser?.email || (isCronAuth ? "System (Scheduled Sync)" : "Admin"),
      }).catch(() => { });
      const status = await getStage2Status(cleanClient);
      return res.status(200).json({ success: true, summary, status });
    }

    if (action === "set_master_mode") {
      if (masterMode !== "sheet" && masterMode !== "supabase") {
        return res.status(400).json({ success: false, error: "Invalid masterMode. Expected 'sheet' or 'supabase'." });
      }
      const sheets = await getSheetsClient();
      const updated = await setClientMasterMode(cleanClient, masterMode);
      await refreshPrecomputedAlerts_(sheets, acId);
      await logPmaActivity(sheets, {
        automationCommanderSheetId: acId,
        clientName: cleanClient,
        category: "SYSTEM",
        action: "CLIENT_MASTER_MODE_CHANGED",
        summary: `Switched ${cleanClient} master engine mode to "${masterMode}"`,
        details: { clientName: cleanClient, masterMode },
        userEmail: sessionUser?.email || (isCronAuth ? "System (Scheduled Sync)" : "Admin"),
      }).catch(() => { });
      const status = await getStage2Status(cleanClient);
      return res.status(200).json({ success: true, updated, status });
    }

    if (action === "seed_client_sheet") {
      const sheets = await getSheetsClient();
      const summary = await seedClientSheetToSupabase(sheets, cleanClient);
      await invalidatePmaClientCache(summary.clientSheetId, summary.masterSheetId, [
        "jobs",
        "invoices",
        "retainers",
        "outgoings",
        "views",
        "cash",
      ]).catch(() => { });
      await logPmaActivity(sheets, {
        automationCommanderSheetId: acId,
        clientName: cleanClient,
        category: "SYSTEM",
        action: "CLIENT_SHEET_SEEDED_TO_SUPABASE",
        summary: `Pushed Google Sheet data to Supabase for ${cleanClient} (${summary.clientTabsSynced} client tabs, ${summary.outgoingsNotesCount} outgoings notes)`,
        details: summary,
        userEmail: sessionUser?.email || (isCronAuth ? "System (Scheduled Sync)" : "Admin"),
      }).catch(() => { });
      const status = await getStage2Status(cleanClient);
      return res.status(200).json({ success: true, summary, status });
    }

    if (action === "push_supabase_to_client_sheet") {
      const sheets = await getSheetsClient();
      const summary = await pushSupabaseClientToSheet(cleanClient);
      await logPmaActivity(sheets, {
        automationCommanderSheetId: acId,
        clientName: cleanClient,
        category: "SYSTEM",
        action: "CLIENT_SUPABASE_PUSHED_TO_SHEET",
        summary: summary.summary || `Pushed Supabase data to Google Sheet for ${cleanClient}`,
        details: summary,
        userEmail: sessionUser?.email || (isCronAuth ? "System (Scheduled Sync)" : "Admin"),
      }).catch(() => { });
      const status = await getStage2Status(cleanClient);
      return res.status(200).json({ success: true, summary, status });
    }

    if (action === "set_client_mode") {
      if (clientMode !== "sheet" && clientMode !== "supabase") {
        return res.status(400).json({ success: false, error: "Invalid clientMode. Expected 'sheet' or 'supabase'." });
      }
      const sheets = await getSheetsClient();
      const updated = await setClientMode(cleanClient, clientMode);
      await refreshPrecomputedAlerts_(sheets, acId);
      await logPmaActivity(sheets, {
        automationCommanderSheetId: acId,
        clientName: cleanClient,
        category: "SYSTEM",
        action: "CLIENT_PORTAL_MODE_CHANGED",
        summary: `Switched ${cleanClient} client portal engine mode to "${clientMode}"`,
        details: { clientName: cleanClient, clientMode },
        userEmail: sessionUser?.email || (isCronAuth ? "System (Scheduled Sync)" : "Admin"),
      }).catch(() => { });
      const status = await getStage2Status(cleanClient);
      return res.status(200).json({ success: true, updated, status });
    }

    if (action === "set_sheet_bridge_mode") {
      const bridgeMode = String(req.body?.bridgeMode || "").trim().toLowerCase();
      if (!["off", "dry_run", "live"].includes(bridgeMode)) {
        return res.status(400).json({ success: false, error: "Invalid bridgeMode. Expected 'off', 'dry_run', or 'live'." });
      }
      const sheets = await getSheetsClient();
      const updated = await setClientSheetBridgeMode(sheets, cleanClient, bridgeMode);
      await logPmaActivity(sheets, {
        automationCommanderSheetId: acId,
        clientName: cleanClient,
        category: "SYSTEM",
        action: "CLIENT_SHEET_BRIDGE_MODE_CHANGED",
        summary: `Switched ${cleanClient} Google Sheet bridge mode to "${bridgeMode}"`,
        details: updated,
        userEmail: sessionUser?.email || (isCronAuth ? "System (Scheduled Sync)" : "Admin"),
      }).catch(() => { });
      const status = await getStage2Status(cleanClient);
      return res.status(200).json({ success: true, updated, status });
    }

    if (action === "sync_sheet_bridge_inbound") {
      const sheets = await getSheetsClient();
      const syncSummary = await checkAndSyncClientSheetBridge(cleanClient, {
        direction: "inbound",
        force: true,
        allowDryRunApplyInbound: Boolean(req.body?.applyInDryRun),
      });
      await logPmaActivity(sheets, {
        automationCommanderSheetId: acId,
        clientName: cleanClient,
        category: "SYSTEM",
        action: "CLIENT_SHEET_BRIDGE_INBOUND",
        summary: `Sheet bridge inbound check for ${cleanClient}: ${syncSummary.summary || syncSummary.reason || "complete"}`,
        details: syncSummary,
        userEmail: sessionUser?.email || (isCronAuth ? "System (Scheduled Sync)" : "Admin"),
      }).catch(() => { });
      const status = await getStage2Status(cleanClient);
      return res.status(200).json({ success: true, syncSummary, status });
    }

    if (action === "verify_sheet_bridge_parity") {
      const targetClientFilter = req.body?.allBridged ? null : cleanClient;
      const parityReport = await verifyBridgedClientsParity({ clientName: targetClientFilter });
      return res.status(200).json({ success: true, parityReport });
    }

    if (action === "run_parity_monitor_now") {
      const report = await checkAndNotifyClientParity({
        dryRunEmail: Boolean(req.body?.dryRunEmail),
      });
      return res.status(200).json({ success: true, report });
    }

    if (action === "backfill_relational_jobs") {
      const allClients = Boolean(req.body?.allClients);
      const summary = allClients
        ? await backfillAllClientsRelationalJobs()
        : await backfillClientRelationalJobs(cleanClient);
      const status = await getStage2Status(cleanClient);
      return res.status(200).json({ success: true, summary, status });
    }

    if (action === "verify_relational_jobs_parity") {
      const targetClientFilter = req.body?.allClients ? null : cleanClient;
      const source = String(req.body?.source || "auto").trim();
      const parityReport = await verifyRelationalJobsParity({
        clientName: targetClientFilter,
        source,
      });
      return res.status(200).json({ success: true, parityReport });
    }

    if (action === "set_client_jobs_mode") {
      const jobsMode = String(req.body?.jobsMode || "").trim().toLowerCase();
      if (jobsMode !== "grid" && jobsMode !== "relational") {
        return res.status(400).json({ success: false, error: "Invalid jobsMode. Expected 'grid' or 'relational'." });
      }
      const updated = await setClientJobsMode(cleanClient, jobsMode);
      const sheets = await getSheetsClient();
      await logPmaActivity(sheets, {
        automationCommanderSheetId: acId,
        clientName: cleanClient,
        category: "SYSTEM",
        action: "CLIENT_JOBS_MODE_CHANGED",
        summary: `Switched ${cleanClient} jobs engine mode to "${jobsMode}"`,
        details: updated,
        userEmail: sessionUser?.email || (isCronAuth ? "System (Scheduled Sync)" : "Admin"),
      }).catch(() => { });
      const status = await getStage2Status(cleanClient);
      return res.status(200).json({ success: true, updated, status });
    }

    if (action === "verify_relational_jobs_read_parity") {
      const targetClientFilter = req.body?.allClients ? null : cleanClient;
      const parityReport = await verifyRelationalJobsReadParity({
        clientName: targetClientFilter,
      });
      return res.status(200).json({ success: true, parityReport });
    }

    if (action === "set_client_jobs_read_mode") {
      const jobsReadMode = String(req.body?.jobsReadMode || "").trim().toLowerCase();
      if (jobsReadMode !== "grid" && jobsReadMode !== "relational") {
        return res.status(400).json({ success: false, error: "Invalid jobsReadMode. Expected 'grid' or 'relational'." });
      }
      const updated = await setClientJobsReadMode(cleanClient, jobsReadMode);
      const sheets = await getSheetsClient();
      await logPmaActivity(sheets, {
        automationCommanderSheetId: acId,
        clientName: cleanClient,
        category: "SYSTEM",
        action: "CLIENT_JOBS_READ_MODE_CHANGED",
        summary: `Switched ${cleanClient} jobs read source to "${jobsReadMode}"`,
        details: updated,
        userEmail: sessionUser?.email || (isCronAuth ? "System (Scheduled Sync)" : "Admin"),
      }).catch(() => { });
      const status = await getStage2Status(cleanClient);
      return res.status(200).json({ success: true, updated, status });
    }

    if (action === "backfill_relational_inputs") {
      const allClients = Boolean(req.body?.allClients);
      const summary = allClients
        ? await backfillAllClientsOperatingInputs()
        : await backfillClientOperatingInputs(cleanClient);
      const status = await getStage2Status(cleanClient);
      return res.status(200).json({ success: true, summary, status });
    }

    if (action === "verify_relational_inputs_parity") {
      const targetClientFilter = req.body?.allClients ? null : cleanClient;
      const source = String(req.body?.source || "auto").trim();
      const parityReport = await verifyRelationalInputsParity({
        clientName: targetClientFilter,
        source,
      });
      return res.status(200).json({ success: true, parityReport });
    }

    if (action === "set_client_inputs_mode") {
      const inputsMode = String(req.body?.inputsMode || "").trim().toLowerCase();
      if (inputsMode !== "grid" && inputsMode !== "relational") {
        return res.status(400).json({ success: false, error: "Invalid inputsMode. Expected 'grid' or 'relational'." });
      }
      const updated = await setClientInputsMode(cleanClient, inputsMode);
      const sheets = await getSheetsClient();
      await logPmaActivity(sheets, {
        automationCommanderSheetId: acId,
        clientName: cleanClient,
        category: "SYSTEM",
        action: "CLIENT_INPUTS_MODE_CHANGED",
        summary: `Switched ${cleanClient} operating inputs engine mode to "${inputsMode}"`,
        details: updated,
        userEmail: sessionUser?.email || (isCronAuth ? "System (Scheduled Sync)" : "Admin"),
      }).catch(() => { });
      const status = await getStage2Status(cleanClient);
      return res.status(200).json({ success: true, updated, status });
    }

    if (action === "verify_relational_inputs_read_parity") {
      const targetClientFilter = req.body?.allClients ? null : cleanClient;
      const parityReport = await verifyRelationalInputsReadParity({ clientName: targetClientFilter });
      return res.status(200).json({ success: true, parityReport });
    }

    if (action === "set_client_inputs_read_mode") {
      const inputsReadMode = String(req.body?.inputsReadMode || "").trim().toLowerCase();
      if (inputsReadMode !== "grid" && inputsReadMode !== "relational") {
        return res.status(400).json({ success: false, error: "Invalid inputsReadMode. Expected 'grid' or 'relational'." });
      }
      const updated = await setClientInputsReadMode(cleanClient, inputsReadMode);
      const sheets = await getSheetsClient();
      await logPmaActivity(sheets, {
        automationCommanderSheetId: acId,
        clientName: cleanClient,
        category: "SYSTEM",
        action: "CLIENT_INPUTS_READ_MODE_CHANGED",
        summary: `Switched ${cleanClient} operating inputs read source to "${inputsReadMode}"`,
        details: updated,
        userEmail: sessionUser?.email || (isCronAuth ? "System (Scheduled Sync)" : "Admin"),
      }).catch(() => { });
      const status = await getStage2Status(cleanClient);
      return res.status(200).json({ success: true, updated, status });
    }

    if (action === "backfill_relational_master") {
      const sheets = await getSheetsClient();
      const summary = req.body?.allClients
        ? await backfillAllClientsMasterIngestion()
        : await backfillClientMasterIngestion(cleanClient);
      await logPmaActivity(sheets, {
        automationCommanderSheetId: acId,
        clientName: req.body?.allClients ? "ALL CLIENTS" : cleanClient,
        category: "SYSTEM",
        action: "RELATIONAL_MASTER_BACKFILLED",
        summary: req.body?.allClients
          ? `Backfilled relational Master ingestion & comparison tables across ${summary.clientsProcessed || 0} client(s)`
          : `Backfilled relational Master ingestion & comparison tables for ${cleanClient}`,
        details: summary,
        userEmail: sessionUser?.email || (isCronAuth ? "System (Scheduled Sync)" : "Admin"),
      }).catch(() => { });
      const status = await getStage2Status(cleanClient);
      return res.status(200).json({ success: true, summary, status });
    }

    if (action === "verify_relational_master_parity") {
      const targetClientFilter = req.body?.allClients ? null : cleanClient;
      const source = req.body?.source || "auto";
      const parityReport = await verifyRelationalMasterParity({
        clientName: targetClientFilter,
        source,
      });
      return res.status(200).json({ success: true, parityReport });
    }

    if (action === "set_client_master_ingestion_mode") {
      const masterIngestionMode = String(req.body?.masterIngestionMode || "").trim().toLowerCase();
      if (masterIngestionMode !== "grid" && masterIngestionMode !== "relational") {
        return res.status(400).json({ success: false, error: "Invalid masterIngestionMode. Expected 'grid' or 'relational'." });
      }
      const updated = await setClientMasterIngestionMode(cleanClient, masterIngestionMode);
      const sheets = await getSheetsClient();
      await logPmaActivity(sheets, {
        automationCommanderSheetId: acId,
        clientName: cleanClient,
        category: "SYSTEM",
        action: "CLIENT_MASTER_INGESTION_MODE_CHANGED",
        summary: `Switched ${cleanClient} Master ingestion engine to "${masterIngestionMode}"`,
        details: updated,
        userEmail: sessionUser?.email || (isCronAuth ? "System (Scheduled Sync)" : "Admin"),
      }).catch(() => { });
      const status = await getStage2Status(cleanClient);
      return res.status(200).json({ success: true, updated, status });
    }

    if (action === "verify_relational_master_read_parity") {
      const targetClientFilter = req.body?.allClients ? null : cleanClient;
      const source = req.body?.source || "auto";
      const parityReport = await verifyRelationalMasterReadParity({
        clientName: targetClientFilter,
        source,
      });
      return res.status(200).json({ success: true, parityReport });
    }

    if (action === "set_client_master_read_mode") {
      const masterReadMode = String(req.body?.masterReadMode || "").trim().toLowerCase();
      if (masterReadMode !== "grid" && masterReadMode !== "relational") {
        return res.status(400).json({ success: false, error: "Invalid masterReadMode. Expected 'grid' or 'relational'." });
      }
      const updated = await setClientMasterReadMode(cleanClient, masterReadMode);
      const sheets = await getSheetsClient();
      await logPmaActivity(sheets, {
        automationCommanderSheetId: acId,
        clientName: cleanClient,
        category: "SYSTEM",
        action: "CLIENT_MASTER_READ_MODE_CHANGED",
        summary: `Switched ${cleanClient} Master comparison & ingestion read source to "${masterReadMode}"`,
        details: updated,
        userEmail: sessionUser?.email || (isCronAuth ? "System (Scheduled Sync)" : "Admin"),
      }).catch(() => { });
      const status = await getStage2Status(cleanClient);
      return res.status(200).json({ success: true, updated, status });
    }

    if (action === "backfill_relational_recon") {
      const sheets = await getSheetsClient();
      const summary = req.body?.allClients
        ? await backfillAllClientsRecon()
        : await backfillClientRecon(cleanClient);
      await logPmaActivity(sheets, {
        automationCommanderSheetId: acId,
        clientName: req.body?.allClients ? "ALL CLIENTS" : cleanClient,
        category: "SYSTEM",
        action: "RELATIONAL_RECON_BACKFILLED",
        summary: req.body?.allClients
          ? `Backfilled relational Bank Recon tables across ${summary.clientsProcessed || 0} client(s)`
          : `Backfilled relational Bank Recon tables for ${cleanClient}`,
        details: summary,
        userEmail: sessionUser?.email || (isCronAuth ? "System (Scheduled Sync)" : "Admin"),
      }).catch(() => { });
      const status = await getStage2Status(cleanClient);
      return res.status(200).json({ success: true, summary, status });
    }

    if (action === "verify_relational_recon_parity") {
      const targetClientFilter = req.body?.allClients ? null : cleanClient;
      const source = req.body?.source || "auto";
      const parityReport = await verifyRelationalReconParity({
        clientName: targetClientFilter,
        source,
      });
      return res.status(200).json({ success: true, parityReport });
    }

    if (action === "set_client_recon_mode") {
      const reconMode = String(req.body?.reconMode || "").trim().toLowerCase();
      if (reconMode !== "grid" && reconMode !== "relational") {
        return res.status(400).json({ success: false, error: "Invalid reconMode. Expected 'grid' or 'relational'." });
      }
      const updated = await setClientReconMode(cleanClient, reconMode);
      const sheets = await getSheetsClient();
      await logPmaActivity(sheets, {
        automationCommanderSheetId: acId,
        clientName: cleanClient,
        category: "SYSTEM",
        action: "CLIENT_RECON_MODE_CHANGED",
        summary: `Switched ${cleanClient} Bank Recon write engine to "${reconMode}"`,
        details: updated,
        userEmail: sessionUser?.email || (isCronAuth ? "System (Scheduled Sync)" : "Admin"),
      }).catch(() => { });
      const status = await getStage2Status(cleanClient);
      return res.status(200).json({ success: true, updated, status });
    }

    if (action === "verify_relational_recon_read_parity") {
      const targetClientFilter = req.body?.allClients ? null : cleanClient;
      const source = req.body?.source || "auto";
      const parityReport = await verifyRelationalReconReadParity({
        clientName: targetClientFilter,
        source,
      });
      return res.status(200).json({ success: true, parityReport });
    }

    if (action === "set_client_recon_read_mode") {
      const reconReadMode = String(req.body?.reconReadMode || "").trim().toLowerCase();
      if (reconReadMode !== "grid" && reconReadMode !== "relational") {
        return res.status(400).json({ success: false, error: "Invalid reconReadMode. Expected 'grid' or 'relational'." });
      }
      const updated = await setClientReconReadMode(cleanClient, reconReadMode);
      const sheets = await getSheetsClient();
      await logPmaActivity(sheets, {
        automationCommanderSheetId: acId,
        clientName: cleanClient,
        category: "SYSTEM",
        action: "CLIENT_RECON_READ_MODE_CHANGED",
        summary: `Switched ${cleanClient} Bank Recon read source to "${reconReadMode}"`,
        details: updated,
        userEmail: sessionUser?.email || (isCronAuth ? "System (Scheduled Sync)" : "Admin"),
      }).catch(() => { });
      const status = await getStage2Status(cleanClient);
      return res.status(200).json({ success: true, updated, status });
    }

    if (action === "backfill_relational_financials") {
      const sheets = await getSheetsClient();
      const summary = req.body?.allClients
        ? await backfillAllClientsFinancials()
        : await backfillClientFinancials(cleanClient);
      await logPmaActivity(sheets, {
        automationCommanderSheetId: acId,
        clientName: req.body?.allClients ? "ALL CLIENTS" : cleanClient,
        category: "SYSTEM",
        action: "RELATIONAL_FINANCIALS_BACKFILLED",
        summary: req.body?.allClients
          ? `Backfilled relational financial engine tables across ${summary.clientsProcessed || 0} client(s)`
          : `Backfilled relational financial engine tables for ${cleanClient}`,
        details: summary,
        userEmail: sessionUser?.email || (isCronAuth ? "System (Scheduled Sync)" : "Admin"),
      }).catch(() => { });
      const status = await getStage2Status(cleanClient);
      return res.status(200).json({ success: true, summary, status });
    }

    if (action === "verify_relational_financials_parity") {
      const targetClientFilter = req.body?.allClients ? null : cleanClient;
      const source = req.body?.source || "auto";
      const parityReport = await verifyRelationalFinancialsParity({
        clientName: targetClientFilter,
        source,
      });
      return res.status(200).json({ success: true, parityReport });
    }

    if (action === "set_client_financials_mode") {
      const financialsMode = String(req.body?.financialsMode || "").trim().toLowerCase();
      if (financialsMode !== "grid" && financialsMode !== "relational") {
        return res.status(400).json({ success: false, error: "Invalid financialsMode. Expected 'grid' or 'relational'." });
      }
      const updated = await setClientFinancialsMode(cleanClient, financialsMode);
      const sheets = await getSheetsClient();
      await logPmaActivity(sheets, {
        automationCommanderSheetId: acId,
        clientName: cleanClient,
        category: "SYSTEM",
        action: "CLIENT_FINANCIALS_MODE_CHANGED",
        summary: `Switched ${cleanClient} financial calculation write mode to "${financialsMode}"`,
        details: updated,
        userEmail: sessionUser?.email || (isCronAuth ? "System (Scheduled Sync)" : "Admin"),
      }).catch(() => { });
      const status = await getStage2Status(cleanClient);
      return res.status(200).json({ success: true, updated, status });
    }

    if (action === "verify_relational_financials_read_parity") {
      const targetClientFilter = req.body?.allClients ? null : cleanClient;
      const source = req.body?.source || "auto";
      const parityReport = await verifyRelationalFinancialsReadParity({
        clientName: targetClientFilter,
        source,
      });
      return res.status(200).json({ success: true, parityReport });
    }

    if (action === "set_client_financials_read_mode") {
      const financialsReadMode = String(req.body?.financialsReadMode || "").trim().toLowerCase();
      if (financialsReadMode !== "grid" && financialsReadMode !== "relational") {
        return res.status(400).json({ success: false, error: "Invalid financialsReadMode. Expected 'grid' or 'relational'." });
      }
      const updated = await setClientFinancialsReadMode(cleanClient, financialsReadMode);
      const sheets = await getSheetsClient();
      await logPmaActivity(sheets, {
        automationCommanderSheetId: acId,
        clientName: cleanClient,
        category: "SYSTEM",
        action: "CLIENT_FINANCIALS_READ_MODE_CHANGED",
        summary: `Switched ${cleanClient} financial calculation read source to "${financialsReadMode}"`,
        details: updated,
        userEmail: sessionUser?.email || (isCronAuth ? "System (Scheduled Sync)" : "Admin"),
      }).catch(() => { });
      const status = await getStage2Status(cleanClient);
      return res.status(200).json({ success: true, updated, status });
    }

    if (action === "backfill_native_client_calc") {
      const result = req.body?.allClients
        ? await backfillAllClientsNativeCalc()
        : await backfillClientNativeCalc(cleanClient);
      const status = await getStage2Status(cleanClient);
      return res.status(200).json({ success: true, result, status });
    }

    if (action === "verify_native_client_calc_parity") {
      const targetClientFilter = req.body?.allClients ? null : cleanClient;
      const source = req.body?.source || "auto";
      const parityReport = await verifyNativeClientCalcParity({
        clientName: targetClientFilter,
        source,
      });
      return res.status(200).json({ success: true, parityReport });
    }

    if (action === "set_client_compute_mode") {
      const clientComputeMode = String(req.body?.clientComputeMode || "").trim().toLowerCase();
      if (clientComputeMode !== "grid_gas" && clientComputeMode !== "shadow" && clientComputeMode !== "native") {
        return res.status(400).json({ success: false, error: "Invalid clientComputeMode. Expected 'grid_gas', 'shadow', or 'native'." });
      }
      const updated = await setClientComputeMode(cleanClient, clientComputeMode);
      const sheets = await getSheetsClient();
      await logPmaActivity(sheets, {
        automationCommanderSheetId: acId,
        clientName: cleanClient,
        category: "SYSTEM",
        action: "CLIENT_COMPUTE_MODE_CHANGED",
        summary: `Switched ${cleanClient} native client calculation engine mode to "${clientComputeMode}"`,
        details: updated,
        userEmail: sessionUser?.email || (isCronAuth ? "System (Scheduled Sync)" : "Admin"),
      }).catch(() => { });
      const status = await getStage2Status(cleanClient);
      return res.status(200).json({ success: true, updated, status });
    }

    if (action === "backfill_native_master_comparisons") {
      const result = req.body?.allClients
        ? await backfillAllClientsNativeMasterComparisons()
        : await backfillClientNativeMasterComparisons(cleanClient);
      const status = await getStage2Status(cleanClient);
      return res.status(200).json({ success: true, result, status });
    }

    if (action === "verify_native_master_comparisons_parity") {
      const targetClientFilter = req.body?.allClients ? null : cleanClient;
      const source = req.body?.source || "auto";
      const parityReport = await verifyNativeMasterComparisonParity({
        clientName: targetClientFilter,
        source,
      });
      return res.status(200).json({ success: true, parityReport });
    }

    if (action === "set_client_master_compute_mode") {
      const masterComputeMode = String(req.body?.masterComputeMode || "").trim().toLowerCase();
      if (masterComputeMode !== "grid_gas" && masterComputeMode !== "shadow" && masterComputeMode !== "native") {
        return res.status(400).json({ success: false, error: "Invalid masterComputeMode. Expected 'grid_gas', 'shadow', or 'native'." });
      }
      const updated = await setClientMasterComputeMode(cleanClient, masterComputeMode);
      const sheets = await getSheetsClient();
      await logPmaActivity(sheets, {
        automationCommanderSheetId: acId,
        clientName: cleanClient,
        category: "SYSTEM",
        action: "CLIENT_MASTER_COMPUTE_MODE_CHANGED",
        summary: `Switched ${cleanClient} native master comparison mode to "${masterComputeMode}"`,
        details: updated,
        userEmail: sessionUser?.email || (isCronAuth ? "System (Scheduled Sync)" : "Admin"),
      }).catch(() => { });
      const status = await getStage2Status(cleanClient);
      return res.status(200).json({ success: true, updated, status });
    }

    if (action === "verify_relational_accounting_invariants") {
      const targetClientFilter = req.body?.allClients ? null : cleanClient;
      const parityReport = await verifyRelationalAccountingInvariants({
        clientName: targetClientFilter,
      });
      return res.status(200).json({ success: true, parityReport });
    }

    if (action === "backfill_native_connectors") {
      const result = req.body?.allClients
        ? await backfillAllClientsNativeConnectors()
        : await backfillClientNativeConnectors(cleanClient);
      const sheets = await getSheetsClient();
      await logPmaActivity(sheets, {
        automationCommanderSheetId: acId,
        clientName: req.body?.allClients ? "ALL CLIENTS" : cleanClient,
        category: "SYSTEM",
        action: "NATIVE_CONNECTORS_BACKFILLED",
        summary: req.body?.allClients
          ? `Backfilled Phase 6C connector state across ${result.clientsProcessed || 0} client(s)`
          : `Backfilled Phase 6C connector state for ${cleanClient}`,
        details: result,
        userEmail: sessionUser?.email || (isCronAuth ? "System (Scheduled Sync)" : "Admin"),
      }).catch(() => { });
      const status = await getStage2Status(cleanClient);
      return res.status(200).json({ success: true, result, status });
    }

    if (action === "verify_native_connectors_parity") {
      const targetClientFilter = req.body?.allClients ? null : cleanClient;
      const stateReport = await verifyNativeConnectorsStateParity({ clientName: targetClientFilter });
      const mockReplayReport = req.body?.includeMockReplay !== false
        ? await verifyNativeConnectorsMockReplayParity()
        : null;
      return res.status(200).json({ success: true, parityReport: stateReport, mockReplayReport });
    }

    if (action === "set_client_connector_pull_mode") {
      const connectorPullMode = String(req.body?.connectorPullMode || "").trim().toLowerCase();
      if (connectorPullMode !== "grid_gas" && connectorPullMode !== "shadow" && connectorPullMode !== "native") {
        return res.status(400).json({ success: false, error: "Invalid connectorPullMode. Expected 'grid_gas', 'shadow', or 'native'." });
      }
      const updated = await setClientConnectorPullMode(cleanClient, connectorPullMode);
      const sheets = await getSheetsClient();
      await logPmaActivity(sheets, {
        automationCommanderSheetId: acId,
        clientName: cleanClient,
        category: "SYSTEM",
        action: "CLIENT_CONNECTOR_PULL_MODE_CHANGED",
        summary: `Switched ${cleanClient} native connector pull mode to "${connectorPullMode}"`,
        details: updated,
        userEmail: sessionUser?.email || (isCronAuth ? "System (Scheduled Sync)" : "Admin"),
      }).catch(() => { });
      const status = await getStage2Status(cleanClient);
      return res.status(200).json({ success: true, updated, status });
    }

    if (action === "backfill_native_sync") {
      const result = req.body?.allClients
        ? await backfillAllClientsNativeSync()
        : await backfillClientNativeSync(cleanClient);
      const sheets = await getSheetsClient();
      await logPmaActivity(sheets, {
        automationCommanderSheetId: acId,
        clientName: req.body?.allClients ? "ALL CLIENTS" : cleanClient,
        category: "SYSTEM",
        action: "NATIVE_SYNC_BACKFILLED",
        summary: req.body?.allClients
          ? `Backfilled Phase 6D sync logs and auxiliary state across ${result.clientsProcessed || 0} client(s)`
          : `Backfilled Phase 6D sync logs and auxiliary state for ${cleanClient}`,
        details: result,
        userEmail: sessionUser?.email || (isCronAuth ? "System (Scheduled Sync)" : "Admin"),
      }).catch(() => { });
      const status = await getStage2Status(cleanClient);
      return res.status(200).json({ success: true, result, status });
    }

    if (action === "verify_native_sync_parity") {
      const targetClientFilter = req.body?.allClients ? null : cleanClient;
      const stateReport = await verifyNativeSyncStateParity({ clientName: targetClientFilter });
      const replayReport = req.body?.includeReplay !== false
        ? await verifyNativeSyncReplayParity()
        : null;
      return res.status(200).json({ success: true, parityReport: stateReport, replayReport });
    }

    if (action === "set_client_sync_orchestrator_mode") {
      const syncOrchestratorMode = String(req.body?.syncOrchestratorMode || "").trim().toLowerCase();
      if (syncOrchestratorMode !== "grid_gas" && syncOrchestratorMode !== "shadow" && syncOrchestratorMode !== "native") {
        return res.status(400).json({
          success: false,
          error: "Invalid syncOrchestratorMode. Expected 'grid_gas', 'shadow', or 'native'.",
        });
      }
      const updated = await setClientSyncOrchestratorMode(cleanClient, syncOrchestratorMode);
      const sheets = await getSheetsClient();
      await logPmaActivity(sheets, {
        automationCommanderSheetId: acId,
        clientName: cleanClient,
        category: "SYSTEM",
        action: "CLIENT_SYNC_ORCHESTRATOR_MODE_CHANGED",
        summary: `Switched ${cleanClient} native sync orchestrator mode to "${syncOrchestratorMode}"`,
        details: updated,
        userEmail: sessionUser?.email || (isCronAuth ? "System (Scheduled Sync)" : "Admin"),
      }).catch(() => { });
      const status = await getStage2Status(cleanClient);
      return res.status(200).json({ success: true, updated, status });
    }

    if (action === "migrate_bridge_baselines") {
      const dryRun = req.body?.dryRun !== false;
      const result = await migrateSheetBridgeBaselinesToRelational({
        clientName: req.body?.allClients ? null : cleanClient,
        dryRun,
      });
      if (!dryRun) {
        const sheets = await getSheetsClient();
        await logPmaActivity(sheets, {
          automationCommanderSheetId: acId,
          clientName: req.body?.allClients ? "ALL CLIENTS" : cleanClient,
          category: "SYSTEM",
          action: "BRIDGE_BASELINES_MIGRATED",
          summary: `Migrated ${result.migratedCount || 0} Google Sheet bridge baseline(s) to pulse_master_sync_configs`,
          details: result,
          userEmail: sessionUser?.email || (isCronAuth ? "System (Scheduled Sync)" : "Admin"),
        }).catch(() => { });
      }
      const status = await getStage2Status(cleanClient);
      return res.status(200).json({ success: true, result, status });
    }

    if (action === "verify_grid_retirement_readiness") {
      const readinessReport = await verifyZeroGridReadiness({
        clientName: req.body?.allClients === false ? cleanClient : null,
      });
      return res.status(200).json({ success: true, readinessReport });
    }

    if (action === "retire_client_grid_storage") {
      const dryRun = req.body?.dryRun !== false;
      const createSafetyBackup = req.body?.createSafetyBackup !== false;
      const triggeredBy = sessionUser?.email || (isCronAuth ? "System (Scheduled Sync)" : "Admin");
      const result = req.body?.allClients
        ? await retireAllClientsGridStorage({ dryRun, createSafetyBackup, triggeredBy })
        : await retireClientGridStorage(cleanClient, { dryRun, createSafetyBackup, triggeredBy });
      if (!dryRun) {
        const sheets = await getSheetsClient();
        await logPmaActivity(sheets, {
          automationCommanderSheetId: acId,
          clientName: req.body?.allClients ? "ALL CLIENTS" : cleanClient,
          category: "SYSTEM",
          action: "GRID_STORAGE_RETIRED",
          summary: req.body?.allClients
            ? `Retired legacy grid storage across ${result.retiredCount || 0} client(s) (${result.totalPurgedOrEligibleRows || 0} rows purged)`
            : `Retired legacy grid storage for ${cleanClient} (${result.purgedGridRows || 0} rows purged)`,
          details: result,
          userEmail: triggeredBy,
        }).catch(() => { });
      }
      const status = await getStage2Status(cleanClient);
      return res.status(200).json({ success: true, result, status });
    }

    if (action === "backfill_relational_discrepancies") {
      const targetFilter = req.body?.allClients ? null : cleanClient;
      const result = await backfillRelationalDiscrepancies({
        clientName: targetFilter,
        onlyActive: Boolean(req.body?.onlyActive),
      });
      const sheets = await getSheetsClient();
      await logPmaActivity(sheets, {
        automationCommanderSheetId: acId,
        clientName: req.body?.allClients ? "ALL CLIENTS" : cleanClient,
        category: "SYSTEM",
        action: "PHASE7A_DISCREPANCIES_BACKFILLED",
        summary: req.body?.allClients
          ? `Backfilled Phase 7A relational discrepancies for ${result.succeededCount || 0} of ${result.clientsProcessed || 0} client(s)${result.errorCount ? ` (${result.errorCount} error(s))` : ""}`
          : `Backfilled Phase 7A relational discrepancies for ${cleanClient}${result.errorCount ? ` (${result.errorCount} error(s))` : ""}`,
        details: result,
        userEmail: sessionUser?.email || (isCronAuth ? "System (Scheduled Sync)" : "Admin"),
      }).catch(() => { });
      const status = await getStage2Status(cleanClient);
      return res.status(200).json({ success: true, result, status });
    }

    if (action === "verify_relational_discrepancies_parity") {
      const parityReport = await verifyRelationalDiscrepanciesParity({
        clientName: req.body?.allClients ? null : cleanClient,
        onlyActive: Boolean(req.body?.onlyActive),
      });
      return res.status(200).json({ success: true, parityReport });
    }

    if (action === "set_client_comparison_exec_mode") {
      const comparisonExecMode = String(req.body?.comparisonExecMode || "").trim().toLowerCase();
      if (comparisonExecMode !== "grid_virtual" && comparisonExecMode !== "shadow" && comparisonExecMode !== "relational") {
        return res.status(400).json({
          success: false,
          error: "Invalid comparisonExecMode. Expected 'grid_virtual', 'shadow', or 'relational'.",
        });
      }
      const updated = await setClientComparisonExecMode(cleanClient, comparisonExecMode);
      const sheets = await getSheetsClient();
      await logPmaActivity(sheets, {
        automationCommanderSheetId: acId,
        clientName: cleanClient,
        category: "SYSTEM",
        action: "CLIENT_COMPARISON_EXEC_MODE_CHANGED",
        summary: `Switched ${cleanClient} comparison execution mode to "${comparisonExecMode}"`,
        details: updated,
        userEmail: sessionUser?.email || (isCronAuth ? "System (Scheduled Sync)" : "Admin"),
      }).catch(() => { });
      const status = await getStage2Status(cleanClient);
      return res.status(200).json({ success: true, updated, status });
    }

    if (action === "prune_legacy_comparison_grids") {
      const dryRun = req.body?.dryRun !== false;
      const result = await pruneLegacyComparisonGridBlobs({
        clientName: req.body?.allClients ? null : cleanClient,
        dryRun,
      });
      if (!dryRun) {
        const sheets = await getSheetsClient();
        await logPmaActivity(sheets, {
          automationCommanderSheetId: acId,
          clientName: req.body?.allClients ? "ALL CLIENTS" : cleanClient,
          category: "SYSTEM",
          action: "PHASE7A_LEGACY_GRIDS_PRUNED",
          summary: `Pruned ${result.prunedCount || 0} legacy comparison grid row(s)`,
          details: result,
          userEmail: sessionUser?.email || (isCronAuth ? "System (Scheduled Sync)" : "Admin"),
        }).catch(() => { });
      }
      const status = await getStage2Status(cleanClient);
      return res.status(200).json({ success: true, result, status });
    }

    if (action === "verify_direct_writes_parity") {
      const parityReport = await verifyDirectRelationalWriteParity({
        clientName: req.body?.allClients ? null : cleanClient,
        onlyActive: Boolean(req.body?.onlyActive),
      });
      return res.status(200).json({ success: true, parityReport });
    }

    if (action === "set_client_jobs_write_mode") {
      const jobsWriteMode = String(req.body?.jobsWriteMode || "").trim().toLowerCase();
      if (jobsWriteMode !== "grid_virtual" && jobsWriteMode !== "relational_direct") {
        return res.status(400).json({
          success: false,
          error: "Invalid jobsWriteMode. Expected 'grid_virtual' or 'relational_direct'.",
        });
      }
      const updated = await setClientJobsWriteMode(cleanClient, jobsWriteMode);
      const sheets = await getSheetsClient();
      await logPmaActivity(sheets, {
        automationCommanderSheetId: acId,
        clientName: cleanClient,
        category: "SYSTEM",
        action: "CLIENT_JOBS_WRITE_MODE_CHANGED",
        summary: `Switched ${cleanClient} Phase 7B direct write mode to "${jobsWriteMode}"`,
        details: updated,
        userEmail: sessionUser?.email || (isCronAuth ? "System (Scheduled Sync)" : "Admin"),
      }).catch(() => { });
      const status = await getStage2Status(cleanClient);
      return res.status(200).json({ success: true, updated, status });
    }

    if (action === "verify_relational_proactive_parity") {
      const parityReport = await verifyRelationalProactiveParity({
        clientName: req.body?.allClients ? null : cleanClient,
        onlyActive: Boolean(req.body?.onlyActive),
      });
      return res.status(200).json({ success: true, parityReport });
    }

    if (action === "set_client_proactive_exec_mode") {
      const proactiveExecMode = String(req.body?.proactiveExecMode || "").trim().toLowerCase();
      if (!["grid_virtual", "shadow", "relational"].includes(proactiveExecMode)) {
        return res.status(400).json({
          success: false,
          error: "Invalid proactiveExecMode. Expected 'grid_virtual', 'shadow', or 'relational'.",
        });
      }
      const updated = await setClientProactiveExecMode(cleanClient, proactiveExecMode);
      const sheets = await getSheetsClient();
      await logPmaActivity(sheets, {
        automationCommanderSheetId: acId,
        clientName: cleanClient,
        category: "SYSTEM",
        action: "CLIENT_PROACTIVE_EXEC_MODE_CHANGED",
        summary: `Switched ${cleanClient} Phase 7C proactive mode to "${proactiveExecMode}"`,
        details: updated,
        userEmail: sessionUser?.email || (isCronAuth ? "System (Scheduled Sync)" : "Admin"),
      }).catch(() => { });
      const status = await getStage2Status(cleanClient);
      return res.status(200).json({ success: true, updated, status });
    }

    if (action === "verify_relational_calc_parity") {
      const parityReport = await verifyRelationalCalcParity({
        clientName: req.body?.allClients ? null : cleanClient,
        onlyActive: Boolean(req.body?.onlyActive),
      });
      return res.status(200).json({ success: true, parityReport });
    }

    if (action === "set_client_calc_exec_mode") {
      const calcExecMode = String(req.body?.calcExecMode || "").trim().toLowerCase();
      if (!["grid_virtual", "shadow", "relational"].includes(calcExecMode)) {
        return res.status(400).json({
          success: false,
          error: "Invalid calcExecMode. Expected 'grid_virtual', 'shadow', or 'relational'.",
        });
      }
      const updated = await setClientCalcExecMode(cleanClient, calcExecMode);
      const sheets = await getSheetsClient();
      await logPmaActivity(sheets, {
        automationCommanderSheetId: acId,
        clientName: cleanClient,
        category: "SYSTEM",
        action: "CLIENT_CALC_EXEC_MODE_CHANGED",
        summary: `Switched ${cleanClient} Phase 7D calc mode to "${calcExecMode}"`,
        details: updated,
        userEmail: sessionUser?.email || (isCronAuth ? "System (Scheduled Sync)" : "Admin"),
      }).catch(() => { });
      const status = await getStage2Status(cleanClient);
      return res.status(200).json({ success: true, updated, status });
    }

    if (action === "verify_phase7e_parity") {
      const parityReport = await verifyPhase7eAutomatorParity({
        clientName: req.body?.allClients ? null : cleanClient,
        onlyActive: Boolean(req.body?.onlyActive),
      });
      return res.status(200).json({ success: true, parityReport });
    }

    if (action === "set_client_automator_exec_mode") {
      const automatorExecMode = String(req.body?.automatorExecMode || "").trim().toLowerCase();
      if (automatorExecMode !== "native") {
        return res.status(400).json({
          success: false,
          error: "Legacy GAS VM was decommissioned in Phase 7E-5; only 'native' automator mode is supported.",
        });
      }
      const updated = await setClientAutomatorExecMode(cleanClient, automatorExecMode);
      const sheets = await getSheetsClient();
      await logPmaActivity(sheets, {
        automationCommanderSheetId: acId,
        clientName: cleanClient,
        category: "SYSTEM",
        action: "CLIENT_AUTOMATOR_EXEC_MODE_CHANGED",
        summary: `Switched ${cleanClient} Phase 7E automator mode to "${automatorExecMode}"`,
        details: updated,
        userEmail: sessionUser?.email || (isCronAuth ? "System (Scheduled Sync)" : "Admin"),
      }).catch(() => { });
      const status = await getStage2Status(cleanClient);
      return res.status(200).json({ success: true, updated, status });
    }

    if (action === "backfill_phase8_foundation") {
      const dryRun = req.body?.dryRun !== false;
      const result = await backfillPhase8Foundation({
        clientName: req.body?.allClients ? null : cleanClient,
        onlyActive: Boolean(req.body?.onlyActive),
        dryRun,
      });
      if (!dryRun) {
        const sheets = await getSheetsClient();
        await logPmaActivity(sheets, {
          automationCommanderSheetId: acId,
          clientName: req.body?.allClients ? "ALL CLIENTS" : cleanClient,
          category: "SYSTEM",
          action: "PHASE8A_FOUNDATION_BACKFILLED",
          summary: `Backfilled Phase 8A foundation (${result.totals?.layoutMapRows || 0} layout rows, ${result.totals?.retainerPeriodRows || 0} retainer periods across ${result.succeededCount || 0} client(s))`,
          details: result,
          userEmail: sessionUser?.email || (isCronAuth ? "System (Scheduled Sync)" : "Admin"),
        }).catch(() => { });
      }
      const status = await getStage2Status(cleanClient);
      return res.status(200).json({ success: true, result, status });
    }

    if (action === "verify_phase8a_parity") {
      const parityReport = await verifyPhase8aFoundationParity({
        clientName: req.body?.allClients ? null : cleanClient,
        onlyActive: Boolean(req.body?.onlyActive),
      });
      return res.status(200).json({ success: true, parityReport });
    }

    if (action === "verify_phase8b_parity") {
      const parityReport = await verifyPhase8bUuidReadiness({
        clientName: req.body?.allClients ? null : cleanClient,
        onlyActive: Boolean(req.body?.onlyActive),
      });
      return res.status(200).json({ success: true, parityReport });
    }

    if (action === "verify_phase8c_parity") {
      const parityReport = await verifyPhase8cBridgeAndProactiveParity({
        clientName: req.body?.allClients ? null : cleanClient,
        onlyActive: Boolean(req.body?.onlyActive),
      });
      return res.status(200).json({
        success: true,
        parityReport,
        mockReplayReport: parityReport?.mockReplayReport || null,
      });
    }

    if (action === "verify_phase8d_parity") {
      const parityReport = await verifyPhase8dAutomatorParity({
        clientName: req.body?.allClients ? null : cleanClient,
        onlyActive: Boolean(req.body?.onlyActive),
      });
      return res.status(200).json({
        success: true,
        parityReport,
        mockReplayReport: parityReport?.mockReplayReport || null,
      });
    }

    if (action === "verify_phase8e_parity") {
      const parityReport = await verifyPhase8eInputsSemanticParity({
        clientName: req.body?.allClients ? null : cleanClient,
        onlyActive: Boolean(req.body?.onlyActive),
      });
      return res.status(200).json({ success: true, parityReport });
    }

    if (action === "verify_phase8f_parity") {
      const parityReport = await verifyPhase8fFinalCutoverReadiness({
        clientName: req.body?.allClients ? null : cleanClient,
        onlyActive: Boolean(req.body?.onlyActive),
      });
      return res.status(200).json({ success: true, parityReport });
    }

    if (action === "promote_phase8_pure_relational") {
      const dryRun = req.body?.dryRun !== false;
      const result = await promoteClientsToPureRelational({
        clientName: req.body?.allClients ? null : cleanClient,
        allClients: Boolean(req.body?.allClients),
        onlyActive: Boolean(req.body?.onlyActive),
        dryRun,
      });
      if (!dryRun) {
        const sheets = await getSheetsClient();
        await logPmaActivity(sheets, {
          automationCommanderSheetId: acId,
          clientName: req.body?.allClients ? "ALL CLIENTS" : cleanClient,
          category: "SYSTEM",
          action: "PHASE8F_PURE_RELATIONAL_PROMOTED",
          summary: `Promoted ${result.promotedCount || 0} client(s) to pure_relational Phase 8 mode`,
          details: result,
          userEmail: sessionUser?.email || (isCronAuth ? "System (Scheduled Sync)" : "Admin"),
        }).catch(() => { });
      }
      const status = await getStage2Status(cleanClient);
      return res.status(200).json({ success: true, result, status });
    }

    if (action === "set_client_phase8_mode") {
      const phase8Mode = String(req.body?.phase8Mode || "").trim().toLowerCase();
      if (!["legacy_hybrid", "shadow", "pure_relational"].includes(phase8Mode)) {
        return res.status(400).json({
          success: false,
          error: "Invalid phase8Mode. Expected 'legacy_hybrid', 'shadow', or 'pure_relational'.",
        });
      }
      const updated = await setClientPhase8Mode(cleanClient, phase8Mode);
      const sheets = await getSheetsClient();
      await logPmaActivity(sheets, {
        automationCommanderSheetId: acId,
        clientName: cleanClient,
        category: "SYSTEM",
        action: "CLIENT_PHASE8_MODE_CHANGED",
        summary: `Switched ${cleanClient} Phase 8 mode to "${phase8Mode}"`,
        details: updated,
        userEmail: sessionUser?.email || (isCronAuth ? "System (Scheduled Sync)" : "Admin"),
      }).catch(() => { });
      const status = await getStage2Status(cleanClient);
      return res.status(200).json({ success: true, updated, status });
    }

    if (action === "compact_client_tab_blueprints") {
      const dryRun = req.body?.dryRun !== false;
      const result = await compactClientTabBlueprints({
        clientName: req.body?.allClients ? null : cleanClient,
        onlyActive: Boolean(req.body?.onlyActive),
        dryRun,
      });
      if (!dryRun) {
        const sheets = await getSheetsClient();
        await logPmaActivity(sheets, {
          automationCommanderSheetId: acId,
          clientName: req.body?.allClients ? "ALL CLIENTS" : cleanClient,
          category: "SYSTEM",
          action: "PHASE7D_BLUEPRINTS_COMPACTED",
          summary: `Compacted ${result.tabsUpdated || 0} client tab blueprint(s) to V2 (${result.origMB} MB -> ${result.compactedMB} MB, -${result.savedPct}%)`,
          details: result,
          userEmail: sessionUser?.email || (isCronAuth ? "System (Scheduled Sync)" : "Admin"),
        }).catch(() => { });
      }
      const status = await getStage2Status(cleanClient);
      return res.status(200).json({ success: true, result, status });
    }

    if (action === "sync_sheet_bridge_outbound") {
      const sheets = await getSheetsClient();
      const syncSummary = await checkAndSyncClientSheetBridge(cleanClient, {
        direction: "outbound",
        force: true,
      });
      await logPmaActivity(sheets, {
        automationCommanderSheetId: acId,
        clientName: cleanClient,
        category: "SYSTEM",
        action: "CLIENT_SHEET_BRIDGE_OUTBOUND",
        summary: `Sheet bridge outbound check for ${cleanClient}: ${syncSummary.summary || syncSummary.reason || "complete"}`,
        details: syncSummary,
        userEmail: sessionUser?.email || (isCronAuth ? "System (Scheduled Sync)" : "Admin"),
      }).catch(() => { });
      const status = await getStage2Status(cleanClient);
      return res.status(200).json({ success: true, syncSummary, status });
    }

    if (action === "materialize_client_sheet") {
      const sheets = await getSheetsClient();
      const result = await materializeClientSheetFromMaster(sheets, cleanClient);
      await logPmaActivity(sheets, {
        automationCommanderSheetId: acId,
        clientName: cleanClient,
        category: "SYSTEM",
        action: "CLIENT_SHEET_IMPORTRANGE_MATERIALIZED",
        summary: `Materialized ${result.materializedRangesCount} IMPORTRANGE ranges on ${cleanClient} Client Sheet`,
        details: result,
        userEmail: sessionUser?.email || (isCronAuth ? "System (Scheduled Sync)" : "Admin"),
      }).catch(() => { });
      const status = await getStage2Status(cleanClient);
      return res.status(200).json({ ...result, status });
    }

    if (action === "restore_client_importranges") {
      const sheets = await getSheetsClient();
      const result = await restoreClientSheetImportranges(sheets, cleanClient);
      await logPmaActivity(sheets, {
        automationCommanderSheetId: acId,
        clientName: cleanClient,
        category: "SYSTEM",
        action: "CLIENT_SHEET_IMPORTRANGE_RESTORED",
        summary: `Restored ${result.restoredRangesCount} IMPORTRANGE formulas on ${cleanClient} Client Sheet`,
        details: result,
        userEmail: sessionUser?.email || (isCronAuth ? "System (Scheduled Sync)" : "Admin"),
      }).catch(() => { });
      const status = await getStage2Status(cleanClient);
      return res.status(200).json({ ...result, status });
    }

    if (action === "run_native_sync" || action === "run_native_master_sync") {
      if (syncType !== "recompute") {
        const execControls = await getGlobalExecutionControls({ bypassCache: true });
        if (!execControls.automationsEnabled) {
          if (isCronAuth) {
            try {
              const sb = getSupabaseAdmin();
              if (sb) {
                const { data: sRow } = await sb
                  .from("sync_schedules")
                  .select("flags")
                  .eq("client_name", cleanClient)
                  .maybeSingle();
                const prevFlags = sRow?.flags && typeof sRow.flags === "object" ? sRow.flags : null;
                if (prevFlags && (prevFlags.in_flight_since || prevFlags.in_flight_seqs)) {
                  await sb
                    .from("sync_schedules")
                    .update({
                      flags: {
                        ...prevFlags,
                        in_flight_since: null,
                        in_flight_seqs: null,
                      },
                    })
                    .eq("client_name", cleanClient);
                }
              }
            } catch (_) { }
            return res.status(200).json({
              success: true,
              skipped: true,
              pausedByGlobalControl: true,
              message: "Automations are currently paused globally.",
            });
          }
          return res.status(409).json({
            success: false,
            pausedByGlobalControl: true,
            error: "Automations are currently paused globally. Switch the Automations toggle on from the Home page to run automation sequences.",
          });
        }
      }

      if (isCronAuth && req.body?.asyncDispatch === true && syncType !== "recompute") {
        const requestedTypes =
          Array.isArray(req.body?.types) && req.body.types.length > 0
            ? req.body.types.map((t) => String(t || "").toLowerCase()).filter(Boolean)
            : null;
        const userEmail = "System (Scheduled Sync)";
        const asyncPromise = (async () => {
          try {
            const sheets = await getSheetsClient("background");
            await runNativeMasterSync({
              sheets,
              clientName: cleanClient,
              syncType,
              types: requestedTypes,
              userEmail,
            });
            invalidatePrecomputedMemoryCache();
          } catch (asyncErr) {
            console.error(`❌ [master-engine asyncDispatch] ${cleanClient} failed:`, asyncErr?.message || asyncErr);
            try {
              const sb = getSupabaseAdmin();
              if (sb) {
                const { data: sRow } = await sb
                  .from("sync_schedules")
                  .select("flags")
                  .eq("client_name", cleanClient)
                  .maybeSingle();
                const prevFlags = sRow?.flags && typeof sRow.flags === "object" ? sRow.flags : {};
                await sb
                  .from("sync_schedules")
                  .update({
                    flags: {
                      ...prevFlags,
                      in_flight_since: null,
                      in_flight_seqs: null,
                    },
                  })
                  .eq("client_name", cleanClient);
              }
            } catch (_) { }
          }
        })();
        scheduleBackgroundWork_(asyncPromise);
        return res.status(202).json({
          success: true,
          accepted: true,
          asyncDispatch: true,
          clientName: cleanClient,
          types: requestedTypes,
        });
      }

      const sheets = await getSheetsClient();
      if (syncType === "recompute") {
        const comparisons = await recomputeClientComparisonsInSupabase(sheets, cleanClient);
        if (!req.body?.skipAlertsRefresh && !isCronAuth) {
          scheduleAlertsRefreshInBackground_(sheets, acId);
        } else {
          invalidatePrecomputedMemoryCache();
        }
        const status = await getStage2Status(cleanClient);
        return res.status(200).json({
          success: true,
          syncResult: { clientName: cleanClient, syncType: "recompute", comparisons },
          status,
        });
      }
      const syncResult = await runNativeMasterSync({
        sheets,
        clientName: cleanClient,
        syncType,
        types: req.body?.types || null,
        userEmail: sessionUser?.email || (isCronAuth ? "System (Scheduled Sync)" : "Admin"),
      });
      if (!req.body?.skipAlertsRefresh && !isCronAuth) {
        scheduleAlertsRefreshInBackground_(sheets, acId);
      } else {
        invalidatePrecomputedMemoryCache();
      }
      const status = await getStage2Status(cleanClient);
      return res.status(200).json({ success: true, syncResult, status });
    }

    if (action === "run_amd_action") {
      const amdAction = String(req.body?.amdAction || "").trim();
      if (!amdAction) {
        return res.status(400).json({ success: false, error: "amdAction is required." });
      }
      const sheets = await getSheetsClient();
      const userEmail = sessionUser?.email || (isCronAuth ? "System (Scheduled Sync)" : "Admin");
      const amdResult = await runNativeMasterAmdAction({
        sheets,
        clientName: cleanClient,
        amdAction,
        userEmail,
      });
      if (!req.body?.skipAlertsRefresh && !isCronAuth) {
        scheduleAlertsRefreshInBackground_(sheets, acId);
      } else {
        invalidatePrecomputedMemoryCache();
      }
      scheduleBackgroundWork_(
        logPmaActivity(sheets, {
          automationCommanderSheetId: acId,
          clientName: cleanClient,
          category: "SYSTEM",
          action: `AMD_ACTION_${amdAction.toUpperCase()}`,
          summary: `Executed AMD action "${amdResult.label}" on ${cleanClient} (${amdResult.durationMs}ms)`,
          details: amdResult,
          userEmail,
        }).catch(() => { })
      );
      const status = await getStage2Status(cleanClient);
      return res.status(200).json({ success: true, amdResult, status });
    }

    if (action === "backfill_normalized_mirrors") {
      const sheets = await getSheetsClient();
      const summary = await backfillNormalizedMirrorTablesFromVirtualGrids(cleanClient);
      scheduleBackgroundWork_(
        logPmaActivity(sheets, {
          automationCommanderSheetId: acId,
          clientName: cleanClient,
          category: "SYSTEM",
          action: "NORMALIZED_MIRROR_TABLES_BACKFILLED",
          summary: `Backfilled normalised SQL mirror tables for ${cleanClient}`,
          details: summary,
          userEmail: sessionUser?.email || (isCronAuth ? "System (Scheduled Sync)" : "Admin"),
        }).catch(() => { })
      );
      const status = await getStage2Status(cleanClient);
      return res.status(200).json({ success: true, summary, status });
    }

    if (action === "clear_paused_mirrors") {
      const sheets = await getSheetsClient();
      const summary = await clearPausedNormalizedMirrorTables({ force: Boolean(req.body?.force) });
      scheduleBackgroundWork_(
        logPmaActivity(sheets, {
          automationCommanderSheetId: acId,
          clientName: cleanClient,
          category: "SYSTEM",
          action: "PAUSED_MIRROR_TABLES_CLEARED",
          summary: `Cleared ${summary.totalDeleted || 0} stale row(s) across 14 paused SQL mirror tables`,
          details: summary,
          userEmail: sessionUser?.email || (isCronAuth ? "System (Scheduled Sync)" : "Admin"),
        }).catch(() => { })
      );
      const status = await getStage2Status(cleanClient);
      return res.status(200).json({ success: true, summary, status });
    }

    if (action === "get_tab_grid") {
      const LIVE_COMPARISON_TABS = new Set([
        "InvComp",
        "DirComp",
        "CRMComp",
        "PLComp",
        "InvDashList",
        "DirDashList",
        "CRMList",
        "InvAppList",
        "JnlAppList",
        "ConfCalcs",
        "PipeCalcs",
      ]);
      if (req.body?.ensureFresh && sheetRole === "master" && LIVE_COMPARISON_TABS.has(tabName)) {
        try {
          const sheets = await getSheetsClient();
          await ensureFreshMasterComparisons(sheets, { clientName: cleanClient, maxAgeMs: 15000 });
        } catch (_) { }
      }
      const gridData = await getVirtualTabForInspector({
        clientName: cleanClient,
        sheetRole,
        tabName,
        maxRows: Number(maxRows) || 300,
        maxCols: Number(maxCols) || 500,
        includeFormulas: req.body?.includeFormulas !== undefined ? Boolean(req.body.includeFormulas) : true,
        includeRawValues: Boolean(req.body?.includeRawValues),
        includeNotes: Boolean(req.body?.includeNotes),
        trimTrailingEmptyRows: Boolean(req.body?.trimTrailingEmptyRows),
        forceMasterSource: req.body?.forceMasterSource || null,
        forceReconSource: req.body?.forceReconSource || null,
        forceFinancialsSource: req.body?.forceFinancialsSource || null,
      });
      return res.status(200).json({ success: true, ...gridData });
    }

    if (action === "update_cell" || action === "update_cells") {
      const updatesList =
        action === "update_cells"
          ? req.body?.updates
          : rowIndex0 !== undefined && colIndex0 !== undefined
            ? [{ rowIndex0: Number(rowIndex0), colIndex0: Number(colIndex0), value: value ?? "" }]
            : null;
      if (!Array.isArray(updatesList) || updatesList.length === 0) {
        return res.status(400).json({
          success: false,
          error:
            action === "update_cells"
              ? "updates array is required."
              : "rowIndex0 and colIndex0 are required.",
        });
      }
      if (updatesList.length > 5000) {
        return res.status(400).json({
          success: false,
          error: "Too many cells in a single batch update (max 5000).",
        });
      }
      const sheets = await getSheetsClient();
      const updateRes =
        action === "update_cells"
          ? await updateVirtualTabCellsFromInspector({
            sheets,
            clientName: cleanClient,
            sheetRole,
            tabName,
            updates: updatesList,
          })
          : await updateVirtualTabCellFromInspector({
            sheets,
            clientName: cleanClient,
            sheetRole,
            tabName,
            rowIndex0: Number(rowIndex0),
            colIndex0: Number(colIndex0),
            value: value ?? "",
          });
      if (sheetRole === "client" && updateRes?.clientSheetId) {
        scheduleBackgroundWork_(
          invalidatePmaClientCache(updateRes.clientSheetId, updateRes.masterSheetId, [
            "jobs",
            "invoices",
            "retainers",
            "outgoings",
            "views",
            "cash",
          ]).catch(() => { })
        );
      }
      const rangeLabel = String(req.body?.rangeLabel || "").trim();
      const logSummary =
        updatesList.length === 1
          ? `Updated ${cleanClient} (${sheetRole}) ${tabName}!${updateRes.cellCoord} to "${updatesList[0]?.value ?? ""}"`
          : `Updated ${updatesList.length} cells in ${cleanClient} (${sheetRole}) ${tabName}${rangeLabel ? `!${rangeLabel}` : ""}`;
      scheduleBackgroundWork_(
        logPmaActivity(sheets, {
          automationCommanderSheetId: acId,
          clientName: cleanClient,
          category: "SYSTEM",
          action: updatesList.length === 1 ? "WORKBOOK_INSPECTOR_CELL_UPDATED" : "WORKBOOK_INSPECTOR_CELLS_UPDATED",
          summary: logSummary,
          details: updateRes,
          userEmail: sessionUser?.email || (isCronAuth ? "System (Scheduled Sync)" : "Admin"),
        }).catch(() => { })
      );
      if (req.body?.returnUpdatedGrid) {
        const gridData = await getVirtualTabForInspector({
          clientName: cleanClient,
          sheetRole,
          tabName,
          maxRows: Number(maxRows) || 300,
          maxCols: Number(maxCols) || 500,
          includeFormulas: req.body?.includeFormulas !== undefined ? Boolean(req.body.includeFormulas) : true,
          includeRawValues: Boolean(req.body?.includeRawValues ?? true),
          includeNotes: Boolean(req.body?.includeNotes ?? true),
          trimTrailingEmptyRows: Boolean(req.body?.trimTrailingEmptyRows),
        });
        return res.status(200).json({ ...updateRes, gridData });
      }
      return res.status(200).json(updateRes);
    }

    if (action === "sync_clock_config") {
      await getSupabaseClockStatusAndSyncConfig(sessionUser?.email || "Admin");
      const status = await getStage2Status(cleanClient);
      return res.status(200).json({ success: true, status });
    }

    if (action === "set_clock_enabled") {
      const enabled = Boolean(req.body?.enabled);
      await setSupabaseClockEnabled(enabled, sessionUser?.email || "Admin");
      const status = await getStage2Status(cleanClient);
      return res.status(200).json({ success: true, status });
    }

    if (action === "set_clock_schedule") {
      const rawSchedule = String(req.body?.schedule || "").trim();
      const normalizedSchedule = rawSchedule === "*/1 * * * *" ? "* * * * *" : rawSchedule;
      const ALLOWED_CLOCK_SCHEDULES = new Set([
        "* * * * *",
        "*/2 * * * *",
        "*/5 * * * *",
        "*/10 * * * *",
        "*/15 * * * *",
        "*/30 * * * *",
      ]);
      if (!ALLOWED_CLOCK_SCHEDULES.has(normalizedSchedule)) {
        return res.status(400).json({ success: false, error: "Invalid cron schedule selection." });
      }
      await setSupabaseClockSchedule(normalizedSchedule, sessionUser?.email || "Admin");
      const status = await getStage2Status(cleanClient);
      return res.status(200).json({ success: true, status });
    }

    if (action === "trigger_clock_now") {
      const triggerResult = await triggerSupabaseClockNow(sessionUser?.email || "Admin");
      const status = await getStage2Status(cleanClient);
      return res.status(200).json({ success: true, triggerResult, status });
    }

    if (action === "list_backups") {
      const allClients = Boolean(req.body?.allClients);
      const data = await listClientSnapshots({ clientName: allClients ? null : cleanClient });
      return res.status(200).json({ success: true, ...data });
    }

    if (action === "create_backup") {
      const label = String(req.body?.label || "").trim();
      const snapshot = await createClientSnapshot({
        clientName: cleanClient,
        triggerType: "manual",
        label,
        createdBy: sessionUser?.email || "Admin",
      });
      const sheets = await getSheetsClient();
      await logPmaActivity(sheets, {
        automationCommanderSheetId: acId,
        clientName: cleanClient,
        category: "SYSTEM",
        action: "SUPABASE_SNAPSHOT_CREATED",
        summary: `Created Supabase workbook snapshot for ${cleanClient}${label ? ` ("${label}")` : ""}`,
        details: snapshot,
        userEmail: sessionUser?.email || (isCronAuth ? "System (Scheduled Sync)" : "Admin"),
      }).catch(() => { });
      const backupList = await listClientSnapshots({ clientName: req.body?.allClients ? null : cleanClient });
      return res.status(200).json({ success: true, snapshot, ...backupList });
    }

    if (action === "download_backup") {
      const snapshotId = String(req.body?.snapshotId || "").trim();
      if (!snapshotId) {
        return res.status(400).json({ success: false, error: "snapshotId is required." });
      }
      const { entry, compressedBase64 } = await getSnapshotCompressedBase64ById(snapshotId);
      return res.status(200).json({ success: true, entry, compressedBase64 });
    }

    if (action === "restore_backup") {
      const snapshotId = String(req.body?.snapshotId || "").trim();
      const scope = String(req.body?.scope || "all").trim();
      const targetRole = req.body?.targetRole ? String(req.body.targetRole).trim() : null;
      const targetTabName = req.body?.targetTabName ? String(req.body.targetTabName).trim() : null;
      const createPreRestoreBackup = req.body?.createPreRestoreBackup !== false;

      const restoreResult = await restoreClientSnapshot({
        snapshotId,
        scope,
        targetRole,
        targetTabName,
        createPreRestoreBackup,
        restoredBy: sessionUser?.email || "Admin",
      });
      const sheets = await getSheetsClient();
      await refreshPrecomputedAlerts_(sheets, acId);
      await logPmaActivity(sheets, {
        automationCommanderSheetId: acId,
        clientName: restoreResult.clientName || cleanClient,
        category: "SYSTEM",
        action: "SUPABASE_SNAPSHOT_RESTORED",
        summary: `Restored ${restoreResult.restoredTabsCount} tab(s) (${scope === "single_tab" ? `${targetRole}:${targetTabName}` : scope}) for ${restoreResult.clientName || cleanClient} from snapshot ${snapshotId}`,
        details: restoreResult,
        userEmail: sessionUser?.email || (isCronAuth ? "System (Scheduled Sync)" : "Admin"),
      }).catch(() => { });
      const [status, backupList] = await Promise.all([
        getStage2Status(cleanClient),
        listClientSnapshots({ clientName: req.body?.allClients ? null : cleanClient }),
      ]);
      return res.status(200).json({ success: true, restoreResult, status, ...backupList });
    }

    if (action === "import_backup") {
      const uploadedCompressedBase64 = String(req.body?.uploadedCompressedBase64 || "").trim();
      if (!uploadedCompressedBase64) {
        return res.status(400).json({ success: false, error: "uploadedCompressedBase64 is required." });
      }
      const label = String(req.body?.label || "").trim();
      const restoreImmediately = Boolean(req.body?.restoreImmediately);
      const scope = String(req.body?.scope || "all").trim();
      const targetRole = req.body?.targetRole ? String(req.body.targetRole).trim() : null;
      const targetTabName = req.body?.targetTabName ? String(req.body.targetTabName).trim() : null;
      const createPreRestoreBackup = req.body?.createPreRestoreBackup !== false;

      const importedEntry = await importLocalSnapshotToCloud({
        uploadedCompressedBase64,
        clientNameOverride: req.body?.useSelectedClient ? cleanClient : null,
        labelOverride: label,
        importedBy: sessionUser?.email || "Admin",
      });

      let restoreResult = null;
      if (restoreImmediately) {
        restoreResult = await restoreClientSnapshot({
          snapshotId: importedEntry.id,
          scope,
          targetRole,
          targetTabName,
          createPreRestoreBackup,
          restoredBy: sessionUser?.email || "Admin",
        });
      }

      const sheets = await getSheetsClient();
      if (restoreImmediately) {
        await refreshPrecomputedAlerts_(sheets, acId);
      }
      await logPmaActivity(sheets, {
        automationCommanderSheetId: acId,
        clientName: importedEntry.clientName || cleanClient,
        category: "SYSTEM",
        action: restoreImmediately ? "SUPABASE_SNAPSHOT_IMPORTED_AND_RESTORED" : "SUPABASE_SNAPSHOT_IMPORTED",
        summary: restoreImmediately
          ? `Imported & restored ${restoreResult?.restoredTabsCount || 0} tab(s) for ${importedEntry.clientName}`
          : `Imported local snapshot file for ${importedEntry.clientName} into cloud backup catalogue`,
        details: { importedEntry, restoreResult },
        userEmail: sessionUser?.email || (isCronAuth ? "System (Scheduled Sync)" : "Admin"),
      }).catch(() => { });

      const [status, backupList] = await Promise.all([
        getStage2Status(cleanClient),
        listClientSnapshots({ clientName: req.body?.allClients ? null : cleanClient }),
      ]);
      return res.status(200).json({ success: true, importedEntry, restoreResult, status, ...backupList });
    }

    if (action === "delete_backup") {
      const snapshotId = String(req.body?.snapshotId || "").trim();
      const deleted = await deleteClientSnapshot({
        snapshotId,
        deletedBy: sessionUser?.email || "Admin",
      });
      const backupList = await listClientSnapshots({ clientName: req.body?.allClients ? null : cleanClient });
      return res.status(200).json({ success: true, ...deleted, ...backupList });
    }

    if (action === "update_backup_policy") {
      const policy = await updateBackupPolicy(
        {
          autoDailyEnabled: req.body?.autoDailyEnabled,
          retentionDays: req.body?.retentionDays,
        },
        sessionUser?.email || "Admin"
      );
      const backupList = await listClientSnapshots({ clientName: req.body?.allClients ? null : cleanClient });
      return res.status(200).json({ success: true, ...backupList, policy });
    }

    if (action === "run_daily_backup_sweep") {
      const sweepResult = await runDailyAutoBackupSweep({
        force: true,
        triggeredBy: sessionUser?.email || "Admin",
      });
      const backupList = await listClientSnapshots({ clientName: req.body?.allClients ? null : cleanClient });
      return res.status(200).json({ success: true, sweepResult, ...backupList });
    }

    if (action === "inspect_relational_domain") {
      const result = await inspectRelationalDomain({
        clientName: cleanClient,
        domainTable: req.body?.domainTable || "pulse_jobs",
        search: req.body?.search || "",
        limit: req.body?.limit ?? 50,
        offset: req.body?.offset ?? 0,
      });
      return res.status(200).json({ success: true, ...result });
    }

    if (action === "inspect_master_comparison_direct") {
      const result = await inspectMasterComparisonDirect({
        clientName: cleanClient,
        tabName: req.body?.tabName || "InvComp",
        maxRows: req.body?.maxRows ?? 200,
        maxCols: req.body?.maxCols ?? 60,
        refresh: Boolean(req.body?.refresh),
      });
      return res.status(200).json({ success: true, ...result });
    }

    if (action === "inspect_sheet_bridge_diagnostics") {
      const result = await inspectSheetBridgeDiagnostics({
        clientName: cleanClient,
        tabName: req.body?.tabName || "Confirmed",
        maxRows: req.body?.maxRows ?? 150,
        maxCols: req.body?.maxCols ?? 60,
        limit: req.body?.limit ?? 50,
        offset: req.body?.offset ?? 0,
      });
      return res.status(200).json({ success: true, ...result });
    }

    if (action === "inspect_execution_logs_direct") {
      const result = await inspectExecutionLogsDirect({
        clientName: cleanClient,
        logSource: req.body?.logSource || "execution",
        search: req.body?.search || "",
        limit: req.body?.limit ?? 50,
        offset: req.body?.offset ?? 0,
      });
      return res.status(200).json({ success: true, ...result });
    }

    if (action === "set_bridge_codec_mode") {
      const targetCodec = String(req.body?.bridgeCodecMode || "").trim().toLowerCase();
      if (!VALID_BRIDGE_CODEC_MODES.has(targetCodec)) {
        return res.status(400).json({
          success: false,
          error: "Invalid bridgeCodecMode. Expected 'legacy_virtual', 'shadow', or 'direct_sql'.",
        });
      }
      const updated = await setClientBridgeCodecMode(cleanClient, targetCodec);
      const status = await getStage2Status(cleanClient);
      return res.status(200).json({ success: true, updated, status });
    }

    if (action === "set_stage1_read_mode") {
      const targetStage1 = String(req.body?.stage1ReadMode || "").trim().toLowerCase();
      if (!VALID_STAGE1_READ_MODES.has(targetStage1)) {
        return res.status(400).json({
          success: false,
          error: "Invalid stage1ReadMode. Expected 'legacy_grid', 'shadow_entity', or 'pure_entity'.",
        });
      }
      const updated = await setClientStage1ReadMode(cleanClient, targetStage1);
      const status = await getStage2Status(cleanClient);
      return res.status(200).json({ success: true, updated, status });
    }

    if (action === "set_stage2_write_mode") {
      const targetStage2 = String(req.body?.stage2WriteMode || "").trim().toLowerCase();
      if (!VALID_STAGE2_WRITE_MODES.has(targetStage2)) {
        return res.status(400).json({
          success: false,
          error: "Invalid stage2WriteMode. Expected 'legacy_grid', 'shadow_entity', or 'pure_entity'.",
        });
      }
      const updated = await setClientStage2WriteMode(cleanClient, targetStage2);
      const status = await getStage2Status(cleanClient);
      return res.status(200).json({ success: true, updated, status });
    }

    if (action === "set_stage3_automator_mode") {
      const targetStage3 = String(req.body?.stage3AutomatorMode || "").trim().toLowerCase();
      if (!VALID_STAGE3_AUTOMATOR_MODES.has(targetStage3)) {
        return res.status(400).json({
          success: false,
          error: "Invalid stage3AutomatorMode. Expected 'legacy_grid', 'shadow_entity', or 'pure_entity'.",
        });
      }
      const updated = await setClientStage3AutomatorMode(cleanClient, targetStage3);
      const status = await getStage2Status(cleanClient);
      return res.status(200).json({ success: true, updated, status });
    }

    return res.status(400).json({ success: false, error: `Unknown action: ${action}` });
  } catch (err) {
    console.error("❌ /api/pma/master-engine error:", err.message);
    return res.status(500).json({
      success: false,
      error: err.message || "Internal server error",
    });
  }
}

