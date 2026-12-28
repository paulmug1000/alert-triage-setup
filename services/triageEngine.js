/**
 * Re-export barrel for triageEngine.js.
 * Split into focused sub-modules to keep every file well below 512 KB.
 */
export { logClaudeUsage_ } from "./systemConfig.js";
export { formulaAddsCellRef_, applyFormulaPreservingUpdates_ } from "./relationalTriageService.js";
export {
  resolveInvoiceJobRowsForVat_,
  evaluateJobVatScope_,
  PRECOMPUTED_KEY,
  PRECOMPUTED_META_KEY,
  PRECOMPUTED_INDEX_KEY,
  PRECOMPUTED_CLIENT_PREFIX,
  normalizePrecomputedClientSlug,
  getPrecomputedClientShardKey,
  readPrecomputedCache,
  writePrecomputedClientShard,
  writePrecomputedMetaKey_,
  PRECOMPUTED_MAX_AGE_MS,
  PMA_TRIAGE_REFRESH_STATUS_KEY,
  getTriageRefreshStatus,
  setTriageRefreshStatus,
  PRECOMPUTED_VER_KEY,
  invalidatePrecomputedMemoryCache,
  bumpPrecomputedCacheVersion,
  writePrecomputedCache,
  removeAlertFingerprintFromPrecomputed,
  getExcludedClientNamesSet,
  FLAG_NAMES,
  matchesExpenseCategoryEntry,
  classifyExpenseCategory,
  parseAutomationTime_,
  evaluateAutomationStatus_,
  isValidFrequency,
  readAutoUpdatesClientRows_,
  buildInvCompSummary,
  buildDirCompSummary,
  AUTOLOG_TYPE_PATTERNS,
  readRecentAutoLogEntries_,
  handleGetPrecomputed,
  fuzzyClientMatch_,
  parseSheetOrJsDate_,
  monthsWithinTolerance_,
} from "./triageShared.js";
export {
  scanLiveConfirmedMatchesForInvoice_,
  scanLiveExpenseMatchesForAppId_,
  buildDeleteExtraJobAndAdjustAmountOptions_,
  analyzeRechargedExpenseDiscrepancy_,
  handleAnalyzeAlert,
} from "./triageAnalyzerService.js";
export {
  resolveVerifiedDeleteParentRowIdx_,
  handleAcceptOption,
  handleDeleteJob,
  handleMapUnmappedCrmValue,
} from "./triageActionsService.js";
export {
  handleAnalyzeNoActionFlag,
  handleCheckOutgoingsCell,
} from "./triageNoActionService.js";
export {
  getBaseUrlFromReq,
  dispatchAsyncChainStep,
  runBackgroundTriageRefresh,
  readInvCompAlerts,
  readDirCompAlerts,
  readCRMCompAlerts,
  handleDebugTriageState,
  handleCleanupAlertMemory,
  handleRehashAlertMemory,
  handleRehashIgnoredAlerts,
  handleStorePrecomputed,
  isInvoicePlaceholderStillActive_,
  isExpensePlaceholderStillActive_,
  handleRunFlagSweep,
  handleBuildCachedAlertOptions,
} from "./triageSweepService.js";
