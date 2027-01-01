import {
  EXPENSE_SYNC_RULE_CATALOG,
  INVOICE_SYNC_RULE_CATALOG,
  applyUnifiedCrmStageRuleEdit,
  buildUnifiedCrmStageRuleViewModel,
  decodeCrmRulePair,
  getActiveCrmRuleStages,
} from "./crmSyncPermissions.js";

const NONE_VALUES = new Set(["", "none", "na", "n/a"]);
const SPREADSHEET_OR_BOARD_CRM_TOOLS = new Set([
  "excel",
  "google sheet",
  "googlesheet",
  "google_sheet",
  "clickup",
  "monday",
  "notion",
  "airtable",
  "asana",
]);

function norm_(val) {
  return String(val ?? "").trim().toLowerCase();
}

export function isCrmConnectedForPresets({ crmTool = "", crmDrives = "" } = {}) {
  return !NONE_VALUES.has(norm_(crmTool)) && !NONE_VALUES.has(norm_(crmDrives));
}

export function isSpreadsheetOrBoardCrmTool(crmTool = "") {
  return SPREADSHEET_OR_BOARD_CRM_TOOLS.has(norm_(crmTool));
}

function normRuleVal_(val, fallback = "Include") {
  const n = norm_(val);
  if (n === "include") return "Include";
  if (n === "exclude") return "Exclude";
  if (n === "ignore") return "Ignore";
  return fallback;
}

// ============================================================================
// 1. INVOICE AUTOMATION PRESETS
// ============================================================================

export const INVOICE_AUTOMATION_PRESETS = Object.freeze([
  {
    id: "forecast_protected",
    title: "Forecast-protected",
    summary:
      "Only updates planned invoice slots when amounts agree; holds new invoices and amount changes over 5p in Triage.",
    handlingMethod: "Look for slot",
    autoMatchDrafts: "Exact match only",
    discrepancies: Object.freeze({
      missingInvoice: "Exclude",
      clientMismatch: "Include",
      invAmtMismatch: "Exclude",
      sentDateMismatch: "Include",
      duplicateInvNo: "Ignore",
      fullyPaidMismatch: "Include",
      statusMismatch: "Include",
      selectDuplicateOverride: "Yes",
    }),
  },
  {
    id: "slot_review_amounts",
    title: "Auto-slot invoices, review amount changes",
    summary:
      "Automatically slots incoming invoices into matching Confirmed jobs, but holds in Triage if an invoice amount differs by more than 5p.",
    handlingMethod: "Look for slot",
    autoMatchDrafts: "Yes",
    discrepancies: Object.freeze({
      missingInvoice: "Include",
      clientMismatch: "Include",
      invAmtMismatch: "Exclude",
      sentDateMismatch: "Include",
      duplicateInvNo: "Ignore",
      fullyPaidMismatch: "Include",
      statusMismatch: "Include",
      selectDuplicateOverride: "Yes",
    }),
  },
  {
    id: "accounting_led_slots",
    title: "Accounting-led on existing jobs",
    summary:
      "Automatically slots incoming invoices into matching Confirmed jobs and syncs amount, date, and payment updates from accounting.",
    handlingMethod: "Look for slot",
    autoMatchDrafts: "Yes",
    discrepancies: Object.freeze({
      missingInvoice: "Include",
      clientMismatch: "Include",
      invAmtMismatch: "Include",
      sentDateMismatch: "Include",
      duplicateInvNo: "Ignore",
      fullyPaidMismatch: "Include",
      statusMismatch: "Include",
      selectDuplicateOverride: "Yes",
    }),
  },
  {
    id: "auto_create_jobs",
    title: "Auto-create jobs from unmatched invoices",
    summary:
      "Matches to an existing Confirmed job slot first, or creates a new Confirmed job automatically when no matching slot exists.",
    handlingMethod: "Look then create",
    autoMatchDrafts: "Exact match only",
    discrepancies: Object.freeze({
      missingInvoice: "Include",
      clientMismatch: "Include",
      invAmtMismatch: "Exclude",
      sentDateMismatch: "Include",
      duplicateInvNo: "Ignore",
      fullyPaidMismatch: "Include",
      statusMismatch: "Include",
      selectDuplicateOverride: "Yes",
    }),
  },
]);

export function applyInvoicePreset(prevInvoices = {}, presetId) {
  const preset = INVOICE_AUTOMATION_PRESETS.find((p) => p.id === presetId);
  if (!preset) return prevInvoices;
  return {
    ...(prevInvoices || {}),
    handlingMethod: preset.handlingMethod,
    autoMatchDrafts: preset.autoMatchDrafts,
    discrepancies: {
      ...(prevInvoices?.discrepancies || {}),
      ...preset.discrepancies,
    },
  };
}

export function detectActiveInvoicePreset(invoicesCfg = {}) {
  const curMethod = String(invoicesCfg?.handlingMethod || "Look for slot").trim();
  const curDisc = invoicesCfg?.discrepancies || {};

  let bestMatch = null;
  for (const preset of INVOICE_AUTOMATION_PRESETS) {
    const diffs = [];
    const expectedMissing = normRuleVal_(preset.discrepancies.missingInvoice, "Include");
    const methodMatches =
      curMethod === preset.handlingMethod ||
      (expectedMissing === "Exclude" &&
        preset.handlingMethod === "Look for slot" &&
        (curMethod === "Look for slot" || curMethod === "None"));
    if (!methodMatches) {
      diffs.push("Handling method");
    }

    for (const item of INVOICE_SYNC_RULE_CATALOG) {
      const expected = preset.discrepancies[item.key];
      const actual = normRuleVal_(curDisc[item.key], item.defaultAction || "Include");
      if (actual !== expected) {
        diffs.push(item.displayLabel);
      }
    }

    if (diffs.length === 0) {
      return {
        activePresetId: preset.id,
        closestPresetId: preset.id,
        diffCount: 0,
        diffLabels: [],
      };
    }

    if (!bestMatch || diffs.length < bestMatch.diffCount) {
      bestMatch = {
        activePresetId: null,
        closestPresetId: preset.id,
        diffCount: diffs.length,
        diffLabels: diffs,
      };
    }
  }

  return bestMatch || { activePresetId: null, closestPresetId: null, diffCount: 0, diffLabels: [] };
}

export function recommendInvoicePreset(context = {}, automation = {}) {
  if (context?.isJobCosting) {
    return {
      presetId: "forecast_protected",
      reason:
        "Recommended for job costing setups so planned billing schedules and amounts are reviewed in Triage before changing.",
    };
  }

  const crmConnected = isCrmConnectedForPresets(context);
  const autoCopyToConf = String(automation?.crm?.pipelineAddJobsToConf || "Yes").trim().toLowerCase();
  if (!crmConnected || autoCopyToConf === "no") {
    return {
      presetId: "auto_create_jobs",
      reason: !crmConnected
        ? "Recommended when no CRM is connected so accounting invoices without a pre-planned job can create Confirmed jobs automatically."
        : "Recommended because won pipeline deals are not auto-copied to Confirmed, allowing unmatched invoices to create Confirmed jobs.",
    };
  }

  const drivesNorm = norm_(context?.crmDrives);
  return {
    presetId: "accounting_led_slots",
    reason:
      drivesNorm === "pipeandconf"
        ? "Recommended when CRM drives Confirmed jobs: slots invoices into existing jobs without creating duplicate Confirmed jobs."
        : "Recommended when won CRM deals populate Confirmed jobs: slots incoming invoices into existing jobs and keeps invoiced figures in sync.",
  };
}

// ============================================================================
// 2. EXPENSE AUTOMATION PRESETS
// ============================================================================

export const EXPENSE_AUTOMATION_PRESETS = Object.freeze([
  {
    id: "accounting_led",
    title: "Accounting-led",
    summary:
      "Automatically matches bills and direct costs to planned job or contractor slots and syncs amounts, VAT, dates, and payment status.",
    handlingMethod: "Look for slot",
    discrepancies: Object.freeze({
      missingCost: "Include",
      duplicateAppId: "Ignore",
      descrMismatch: "Include",
      amountMismatch: "Include",
      vatMismatch: "Include",
      recDateMismatch: "Include",
      payDateMismatch: "Include",
      statusMismatch: "Include",
    }),
  },
  {
    id: "supervised_costs",
    title: "Supervised costs",
    summary:
      "Syncs dates, VAT, and payment status on matched items, but holds unmatched bills and net amount changes in Triage for review.",
    handlingMethod: "Look for slot",
    discrepancies: Object.freeze({
      missingCost: "Exclude",
      duplicateAppId: "Ignore",
      descrMismatch: "Include",
      amountMismatch: "Exclude",
      vatMismatch: "Include",
      recDateMismatch: "Include",
      payDateMismatch: "Include",
      statusMismatch: "Include",
    }),
  },
  {
    id: "auto_create_expenses",
    title: "Auto-create expenses from unmatched expenses",
    summary:
      "Matches bills into planned job or contractor slots first, or lands them into an existing contractor's month or a new contractor entry when unmatched, while auto-syncing amounts, VAT, dates, and payment status.",
    handlingMethod: "Look then create",
    discrepancies: Object.freeze({
      missingCost: "Include",
      duplicateAppId: "Ignore",
      descrMismatch: "Include",
      amountMismatch: "Include",
      vatMismatch: "Include",
      recDateMismatch: "Include",
      payDateMismatch: "Include",
      statusMismatch: "Include",
    }),
  },
]);

export function applyExpensePreset(prevExpenses = {}, presetId) {
  const preset = EXPENSE_AUTOMATION_PRESETS.find((p) => p.id === presetId);
  if (!preset) return prevExpenses;
  return {
    ...(prevExpenses || {}),
    handlingMethod: preset.handlingMethod,
    discrepancies: {
      ...(prevExpenses?.discrepancies || {}),
      ...preset.discrepancies,
    },
  };
}

export function detectActiveExpensePreset(expensesCfg = {}) {
  const curMethod = String(expensesCfg?.handlingMethod || "Look for slot").trim();
  const curDisc = expensesCfg?.discrepancies || {};

  let bestMatch = null;
  for (const preset of EXPENSE_AUTOMATION_PRESETS) {
    const diffs = [];
    const expectedMissing = normRuleVal_(preset.discrepancies.missingCost, "Include");
    const methodMatches =
      curMethod === preset.handlingMethod ||
      (expectedMissing === "Exclude" &&
        preset.handlingMethod === "Look for slot" &&
        (curMethod === "Look for slot" || curMethod === "None"));
    if (!methodMatches) {
      diffs.push("Handling method");
    }

    for (const item of EXPENSE_SYNC_RULE_CATALOG) {
      const expected = preset.discrepancies[item.key];
      const actual = normRuleVal_(curDisc[item.key], item.defaultAction || "Include");
      if (actual !== expected) {
        diffs.push(item.displayLabel);
      }
    }

    if (diffs.length === 0) {
      return {
        activePresetId: preset.id,
        closestPresetId: preset.id,
        diffCount: 0,
        diffLabels: [],
      };
    }

    if (!bestMatch || diffs.length < bestMatch.diffCount) {
      bestMatch = {
        activePresetId: null,
        closestPresetId: preset.id,
        diffCount: diffs.length,
        diffLabels: diffs,
      };
    }
  }

  return bestMatch || { activePresetId: null, closestPresetId: null, diffCount: 0, diffLabels: [] };
}

export function recommendExpensePreset(context = {}) {
  const isPassThrough =
    norm_(context?.directCostsMode).includes("pass") || norm_(context?.revenueFocus) === "income";
  return {
    presetId: "accounting_led",
    reason: isPassThrough
      ? "Recommended default for automatic bill matching (choose Supervised costs if pass-through bills need margin review in Triage before landing)."
      : "Recommended for contractor and direct cost workflows: matches incoming bills to planned slots and keeps amounts, VAT, and payment dates synced.",
  };
}

// ============================================================================
// 3. CRM AUTOMATION PRESETS
// ============================================================================

export const CRM_AUTOMATION_PRESETS = Object.freeze([
  {
    id: "crm_led_protected_confirmed",
    title: "CRM-led pipeline, protected confirmed jobs",
    summary:
      "Syncs pipeline deals with CRM and promotes won deals, while holding confirmed revenue changes and missing jobs in Triage.",
  },
  {
    id: "clean_pipeline_protected_confirmed",
    title: "Clean pipeline mirror, protected confirmed jobs",
    summary:
      "Protects confirmed jobs and auto-removes open pipeline deals deleted from CRM (won 100% and lost 0% pipeline history is always kept).",
  },
  {
    id: "full_crm_mirror",
    title: "Full CRM mirror",
    summary:
      "Auto-syncs all mapped fields across Pipeline and Confirmed — including confirmed revenue changes — while keeping missing jobs for Triage review.",
  },
  {
    id: "supervised_sync",
    title: "Supervised sync",
    summary:
      "Syncs dates and likelihood automatically, but holds new or missing jobs, renames, and commercial figure changes in Triage.",
  },
]);

export function getAvailableCrmPresets(context = {}) {
  const activeStages = getActiveCrmRuleStages(context?.crmDrives);
  if (activeStages.includes("Confirmed")) {
    return CRM_AUTOMATION_PRESETS;
  }
  return CRM_AUTOMATION_PRESETS.filter((p) => p.id !== "full_crm_mirror");
}

function getExpectedCrmFieldPair_(presetId, stageName, row) {
  if (row.isManagedByJobCosting || row.isUnmappedInCrm) {
    return "Ignore|Ignore";
  }
  if (stageName === "Confirmed" && row.isAlertOnlyConfirmed) {
    return "Exclude|Include";
  }
  if (presetId === "crm_led_protected_confirmed" || presetId === "clean_pipeline_protected_confirmed") {
    if (stageName === "Confirmed" && (row.fieldKey === "revenue" || row.fieldKey === "directCosts")) {
      return "Exclude|Include";
    }
    return "Include|Include";
  }
  if (presetId === "full_crm_mirror") {
    return "Include|Include";
  }
  if (presetId === "supervised_sync") {
    if (["client", "jobName", "revenue", "directCosts", "projectRetainer"].includes(row.fieldKey)) {
      return "Exclude|Include";
    }
    return "Include|Include";
  }
  return "Include|Include";
}

function getExpectedCrmLifecyclePairs_(presetId, stageName) {
  const missingInPulse = presetId === "supervised_sync" ? "Exclude|Include" : "Include|Include";
  const missingInCrm =
    presetId === "clean_pipeline_protected_confirmed" && stageName === "Pipeline"
      ? "Include|Include"
      : "Exclude|Include";
  return { missingInPulse, missingInCrm };
}

export function applyCrmPreset(prevCrm = {}, presetId, context = {}) {
  const available = getAvailableCrmPresets(context);
  const preset =
    available.find((p) => p.id === presetId) ||
    CRM_AUTOMATION_PRESETS.find((p) => p.id === presetId);
  if (!preset) return prevCrm;

  const crmDrives = context?.crmDrives || "";
  const activeStages = getActiveCrmRuleStages(crmDrives);
  let nextRules = { ...(prevCrm?.rules || {}) };

  for (const stageName of activeStages) {
    const vm = buildUnifiedCrmStageRuleViewModel(stageName, nextRules, {
      crmDrives,
      crmFieldMappings: context?.crmFieldMappings,
      productLineMappings: context?.productLineMappings,
      leadSourceMappings: context?.leadSourceMappings,
      availableCrmHeaders: context?.availableCrmHeaders,
      isJobCosting: Boolean(context?.isJobCosting),
    });

    const { missingInPulse, missingInCrm } = getExpectedCrmLifecyclePairs_(preset.id, stageName);
    nextRules = applyUnifiedCrmStageRuleEdit(nextRules, {
      stageName,
      crmDrives,
      target: "missingInPulse",
      nextPair: missingInPulse,
    });
    nextRules = applyUnifiedCrmStageRuleEdit(nextRules, {
      stageName,
      crmDrives,
      target: "missingInCrm",
      nextPair: missingInCrm,
    });

    for (const row of vm.fieldRows) {
      const nextPair = getExpectedCrmFieldPair_(preset.id, stageName, row);
      nextRules = applyUnifiedCrmStageRuleEdit(nextRules, {
        stageName,
        crmDrives,
        target: "field",
        fieldKey: row.fieldKey,
        storedLabel: row.storedLabel,
        nextPair,
        side: "both",
      });
    }
  }

  return {
    ...(prevCrm || {}),
    pipelineAddJobsToConf: preset.id === "supervised_sync" ? "No" : "Yes",
    rules: nextRules,
  };
}

export function detectActiveCrmPreset(crmCfg = {}, context = {}) {
  const available = getAvailableCrmPresets(context);
  const crmDrives = context?.crmDrives || "";
  const activeStages = getActiveCrmRuleStages(crmDrives);
  const hasConfirmedStage = activeStages.includes("Confirmed");
  const curAddToConf = String(crmCfg?.pipelineAddJobsToConf || "Yes").trim().toLowerCase();

  let bestMatch = null;
  for (const preset of available) {
    const diffs = [];
    if (!hasConfirmedStage) {
      const expectedCopy = preset.id === "supervised_sync" ? "no" : "yes";
      if (curAddToConf !== expectedCopy) {
        diffs.push("Copy won pipeline jobs to confirmed");
      }
    }

    for (const stageName of activeStages) {
      const vm = buildUnifiedCrmStageRuleViewModel(stageName, crmCfg?.rules || {}, {
        crmDrives,
        crmFieldMappings: context?.crmFieldMappings,
        productLineMappings: context?.productLineMappings,
        leadSourceMappings: context?.leadSourceMappings,
        availableCrmHeaders: context?.availableCrmHeaders,
        isJobCosting: Boolean(context?.isJobCosting),
      });
      const { missingInPulse, missingInCrm } = getExpectedCrmLifecyclePairs_(preset.id, stageName);
      if (vm.missingInPulseRow.pair !== missingInPulse) {
        diffs.push(`${stageName}: ${vm.missingInPulseRow.displayLabel}`);
      }
      if (vm.missingInCrmRow.pair !== missingInCrm) {
        diffs.push(`${stageName}: ${vm.missingInCrmRow.displayLabel}`);
      }
      for (const row of vm.fieldRows) {
        if (row.isManagedByJobCosting || row.isUnmappedInCrm) continue;
        const expectedPair = getExpectedCrmFieldPair_(preset.id, stageName, row);
        if (!row.isSymmetric || row.unifiedPair !== expectedPair) {
          diffs.push(`${stageName}: ${row.displayLabel}`);
        }
      }
    }

    if (diffs.length === 0) {
      return {
        activePresetId: preset.id,
        closestPresetId: preset.id,
        diffCount: 0,
        diffLabels: [],
      };
    }

    if (!bestMatch || diffs.length < bestMatch.diffCount) {
      bestMatch = {
        activePresetId: null,
        closestPresetId: preset.id,
        diffCount: diffs.length,
        diffLabels: diffs,
      };
    }
  }

  return bestMatch || { activePresetId: null, closestPresetId: null, diffCount: 0, diffLabels: [] };
}

export function recommendCrmPreset(context = {}) {
  if (!isCrmConnectedForPresets(context)) {
    return {
      presetId: null,
      reason: "No CRM tool is connected for this client.",
    };
  }

  const toolLabel = String(context?.crmTool || "CRM").trim() || "CRM";
  const hasConfirmedStage = getActiveCrmRuleStages(context?.crmDrives).includes("Confirmed");

  if (isSpreadsheetOrBoardCrmTool(context?.crmTool)) {
    return {
      presetId: "crm_led_protected_confirmed",
      reason: `Recommended for ${toolLabel}: syncs pipeline updates and promotes won deals while keeping removed rows in Triage so won (100%) and lost (0%) pipeline history is never lost.`,
    };
  }

  if (hasConfirmedStage) {
    return {
      presetId: "crm_led_protected_confirmed",
      reason:
        "Recommended when CRM drives Confirmed jobs: keeps pipeline and dates synced while holding confirmed revenue changes and missing jobs in Triage.",
    };
  }

  return {
    presetId: "crm_led_protected_confirmed",
    reason: `Recommended for ${toolLabel}: syncs pipeline deals automatically, promotes won deals to Confirmed, and preserves permanent pipeline history.`,
  };
}

// ============================================================================
// 4. BATCH APPLY & RECOMMENDED CHECKS
// ============================================================================

export function applyAllRecommendedPresets(prevAutomation = {}, context = {}) {
  const crmConnected = isCrmConnectedForPresets(context);
  let nextCrm = prevAutomation?.crm || {};
  if (crmConnected) {
    const crmRec = recommendCrmPreset(context);
    if (crmRec?.presetId) {
      nextCrm = applyCrmPreset(nextCrm, crmRec.presetId, context);
    }
  }

  const invRec = recommendInvoicePreset(context, { ...(prevAutomation || {}), crm: nextCrm });
  const expRec = recommendExpensePreset(context);

  return {
    ...(prevAutomation || {}),
    crm: nextCrm,
    invoices: invRec?.presetId
      ? applyInvoicePreset(prevAutomation?.invoices || {}, invRec.presetId)
      : prevAutomation?.invoices || {},
    expenses: expRec?.presetId
      ? applyExpensePreset(prevAutomation?.expenses || {}, expRec.presetId)
      : prevAutomation?.expenses || {},
  };
}

export function areAllRecommendedPresetsActive(automation = {}, context = {}) {
  const invRec = recommendInvoicePreset(context, automation);
  const expRec = recommendExpensePreset(context);
  const invDet = detectActiveInvoicePreset(automation?.invoices || {});
  const expDet = detectActiveExpensePreset(automation?.expenses || {});
  if (invRec?.presetId && invDet.activePresetId !== invRec.presetId) return false;
  if (expRec?.presetId && expDet.activePresetId !== expRec.presetId) return false;

  if (isCrmConnectedForPresets(context)) {
    const crmRec = recommendCrmPreset(context);
    const crmDet = detectActiveCrmPreset(automation?.crm || {}, context);
    if (crmRec?.presetId && crmDet.activePresetId !== crmRec.presetId) return false;
  }

  return true;
}

// ============================================================================
// 5. LIVE PLAIN-ENGLISH SCENARIO DESCRIPTORS ("WHAT HAPPENS IN PRACTICE")
// ============================================================================

function formatList_(items = []) {
  if (items.length === 0) return "";
  if (items.length === 1) return items[0];
  if (items.length === 2) return `${items[0]} and ${items[1]}`;
  return `${items.slice(0, -1).join(", ")}, and ${items[items.length - 1]}`;
}

export function describeInvoiceAutomationBehaviour(invoicesCfg = {}, context = {}) {
  const disc = invoicesCfg?.discrepancies || {};
  const handlingMethod = String(invoicesCfg?.handlingMethod || "Look for slot").trim();
  const missingRule = normRuleVal_(disc.missingInvoice, "Include");
  const amtRule = normRuleVal_(disc.invAmtMismatch, "Include");
  const dupRule = normRuleVal_(disc.duplicateInvNo, "Ignore");
  const clientRule = normRuleVal_(disc.clientMismatch, "Include");
  const sentRule = normRuleVal_(disc.sentDateMismatch, "Include");
  const paidRule = normRuleVal_(disc.fullyPaidMismatch, "Include");
  const statusRule = normRuleVal_(disc.statusMismatch, "Include");
  const autoDrafts = String(invoicesCfg?.autoMatchDrafts || "Yes").trim();

  let newInvOutcome;
  if (missingRule === "Ignore") {
    newInvOutcome =
      "Ignored automatically — unmatched accounting invoices are skipped with no Triage alert.";
  } else if (missingRule === "Exclude" || handlingMethod === "None") {
    newInvOutcome =
      "Held in Triage for manual matching against a Confirmed job (no jobs or slots are created automatically).";
  } else if (handlingMethod === "Look then create") {
    newInvOutcome =
      "Matches into a planned billing slot on an existing Confirmed job first, or creates a new 1-month Confirmed job automatically when no slot matches.";
  } else if (handlingMethod === "Create new job") {
    newInvOutcome = "Creates a new Confirmed job directly from the unmatched invoice.";
  } else {
    newInvOutcome =
      "Automatically searches for an empty billing slot on an existing Confirmed job; if none matches, holds the invoice in Triage without creating duplicate jobs.";
  }

  let amtOutcome;
  if (amtRule === "Include") {
    amtOutcome =
      "Syncs the accounting invoice amount automatically onto the matched Pulse slot.";
  } else if (amtRule === "Ignore") {
    amtOutcome = "Keeps the Pulse amount without raising a Triage alert.";
  } else {
    amtOutcome =
      "Updates within 5p auto-apply for rounding, while differences over 5p hold the invoice in Triage for review.";
  }

  const syncPieces = [];
  if (sentRule === "Include") syncPieces.push("sent dates");
  if (paidRule === "Include") syncPieces.push("fully paid dates");
  if (statusRule === "Include") syncPieces.push("payment statuses");
  if (clientRule === "Include") syncPieces.push("client names");

  const draftText =
    autoDrafts === "No"
      ? "Draft invoices wait in Triage until authorised."
      : autoDrafts === "Exact match only"
        ? "Draft invoices only auto-match when client, job, and amount match a planned slot cleanly."
        : "Draft invoices can auto-match into planned slots.";

  const splitText =
    dupRule === "Ignore"
      ? norm_(context?.invoiceMethod) === "lines"
        ? "Split line-item invoices keep their Pulse slot amounts while payment updates still sync."
        : "Duplicate invoice references keep their split amounts while allowing other updates to sync."
      : dupRule === "Exclude"
        ? "Duplicate invoice numbers are held in Triage for review."
        : "Duplicate invoice numbers continue through normal sync rules.";

  const metaOutcome = `${
    syncPieces.length > 0 ? `Auto-syncs ${formatList_(syncPieces)}.` : "Holds date and status changes in Triage."
  } ${draftText} ${splitText}`;

  return [
    { scenario: "When a new invoice arrives from accounting", outcome: newInvOutcome },
    { scenario: "When an invoice amount differs from forecast (>5p)", outcome: amtOutcome },
    { scenario: "Dates, payment status, and draft invoices", outcome: metaOutcome },
  ];
}

export function describeExpenseAutomationBehaviour(expensesCfg = {}) {
  const disc = expensesCfg?.discrepancies || {};
  const handlingMethod = String(expensesCfg?.handlingMethod || "Look for slot").trim();
  const missingRule = normRuleVal_(disc.missingCost, "Include");
  const amtRule = normRuleVal_(disc.amountMismatch, "Include");
  const vatRule = normRuleVal_(disc.vatMismatch, "Include");
  const recRule = normRuleVal_(disc.recDateMismatch, "Include");
  const payRule = normRuleVal_(disc.payDateMismatch, "Include");
  const statusRule = normRuleVal_(disc.statusMismatch, "Include");
  const descrRule = normRuleVal_(disc.descrMismatch, "Include");

  let newCostOutcome;
  if (missingRule === "Ignore") {
    newCostOutcome =
      "Ignored automatically — unmatched accounting bills are skipped with no Triage alert.";
  } else if (missingRule === "Exclude" || handlingMethod === "None") {
    newCostOutcome =
      "Held in Triage for manual placement against a job direct-cost or contractor forecast slot.";
  } else if (handlingMethod === "Look then create") {
    newCostOutcome =
      "Matches into a planned direct-cost or contractor slot first, lands into an existing contractor's month when unforecasted, or creates a new contractor entry in Expenses when no match exists.";
  } else {
    newCostOutcome =
      "Automatically matches incoming bills to planned direct-cost or contractor forecast slots; unmatched costs wait in Triage.";
  }

  let amtOutcome;
  if (amtRule === "Include") {
    amtOutcome = "Auto-syncs the net amount from Xero/QuickBooks onto the matched cost slot.";
  } else if (amtRule === "Ignore") {
    amtOutcome = "Preserves the Pulse forecast cost without alerting.";
  } else {
    amtOutcome = "Holds the bill in Triage whenever the net amount differs from forecast.";
  }

  const autoFields = [];
  if (vatRule === "Include") autoFields.push("VAT");
  if (recRule === "Include") autoFields.push("received dates");
  if (payRule === "Include") autoFields.push("paid dates");
  if (statusRule === "Include") autoFields.push("payment statuses");
  if (descrRule === "Include") autoFields.push("descriptions");

  const heldFields = [];
  if (vatRule === "Exclude") heldFields.push("VAT");
  if (recRule === "Exclude") heldFields.push("received dates");
  if (payRule === "Exclude") heldFields.push("paid dates");
  if (statusRule === "Exclude") heldFields.push("payment statuses");
  if (descrRule === "Exclude") heldFields.push("descriptions");

  let metaOutcome =
    autoFields.length > 0
      ? `Auto-syncs ${formatList_(autoFields)} from accounting.`
      : "No auxiliary fields auto-sync from accounting.";
  if (heldFields.length > 0) {
    metaOutcome += ` Holds ${formatList_(heldFields)} differences in Triage.`;
  }
  if (descrRule === "Ignore") {
    metaOutcome += " Keeps Pulse descriptions managed manually with no alert.";
  }

  return [
    { scenario: "When a new bill or direct cost arrives", outcome: newCostOutcome },
    { scenario: "When a bill amount differs from forecast", outcome: amtOutcome },
    { scenario: "VAT, dates, and payment status", outcome: metaOutcome },
  ];
}

export function describeCrmAutomationBehaviour(crmCfg = {}, context = {}) {
  if (!isCrmConnectedForPresets(context)) {
    return [
      {
        scenario: "CRM sync status",
        outcome: "No CRM tool is connected — Pipeline and Confirmed jobs are managed directly inside Pulse.",
      },
    ];
  }

  const crmDrives = context?.crmDrives || "";
  const activeStages = getActiveCrmRuleStages(crmDrives);
  const hasPipe = activeStages.includes("Pipeline");
  const hasConf = activeStages.includes("Confirmed");
  const copyToConf = String(crmCfg?.pipelineAddJobsToConf || "Yes").trim().toLowerCase() === "yes";

  const pipeVm = hasPipe
    ? buildUnifiedCrmStageRuleViewModel("Pipeline", crmCfg?.rules || {}, {
        crmDrives,
        crmFieldMappings: context?.crmFieldMappings,
        productLineMappings: context?.productLineMappings,
        leadSourceMappings: context?.leadSourceMappings,
        availableCrmHeaders: context?.availableCrmHeaders,
        isJobCosting: Boolean(context?.isJobCosting),
      })
    : null;
  const confVm = hasConf
    ? buildUnifiedCrmStageRuleViewModel("Confirmed", crmCfg?.rules || {}, {
        crmDrives,
        crmFieldMappings: context?.crmFieldMappings,
        productLineMappings: context?.productLineMappings,
        leadSourceMappings: context?.leadSourceMappings,
        availableCrmHeaders: context?.availableCrmHeaders,
        isJobCosting: Boolean(context?.isJobCosting),
      })
    : null;

  // 1. New deal
  let newDealOutcome = "";
  const primaryVm = pipeVm || confVm;
  const missingPulsePair = primaryVm?.missingInPulseRow?.pair || "Include|Include";
  if (missingPulsePair === "Include|Include") {
    newDealOutcome = hasPipe && hasConf
      ? "Automatically created in Pipeline (or directly in Confirmed once won) with mapped fields copied from CRM."
      : hasConf
        ? "Automatically created in Confirmed with mapped fields copied from CRM."
        : "Automatically created in Pipeline with mapped fields copied from CRM.";
  } else if (missingPulsePair === "Exclude|Include") {
    newDealOutcome = "Not created automatically — raised in Triage so you can review and add it manually.";
  } else {
    newDealOutcome = "Ignored — new CRM deals are not auto-created or flagged in Triage.";
  }

  // 2. Field edits
  const summarizeStageHolds = (vm) => {
    if (!vm) return { autoCount: 0, held: [], managed: [] };
    let autoCount = 0;
    const held = [];
    const managed = [];
    for (const row of vm.fieldRows) {
      if (row.isManagedByJobCosting || row.isUnmappedInCrm) continue;
      if (!row.isSymmetric || row.unifiedPair === "Exclude|Include" || row.unifiedPair === "Ignore|Include") {
        held.push(row.displayLabel.toLowerCase());
      } else if (row.unifiedPair === "Ignore|Ignore") {
        managed.push(row.displayLabel.toLowerCase());
      } else {
        autoCount++;
      }
    }
    return { autoCount, held, managed };
  };

  const pipeSummary = summarizeStageHolds(pipeVm);
  const confSummary = summarizeStageHolds(confVm);
  const detailParts = [];
  if (pipeVm) {
    if (pipeSummary.held.length === 0 && pipeSummary.managed.length === 0) {
      detailParts.push("Pipeline auto-syncs all mapped CRM fields.");
    } else {
      const pieces = [];
      if (pipeSummary.autoCount > 0) pieces.push("syncs standard mapped fields");
      if (pipeSummary.held.length > 0) pieces.push(`holds ${formatList_(pipeSummary.held)} changes in Triage`);
      if (pipeSummary.managed.length > 0) pieces.push(`keeps ${formatList_(pipeSummary.managed)} managed in Pulse`);
      detailParts.push(`Pipeline ${formatList_(pieces)}.`);
    }
  }
  if (confVm) {
    const pieces = [];
    if (confSummary.autoCount > 0) pieces.push("auto-syncs allowed CRM updates");
    if (confSummary.held.length > 0) pieces.push(`holds ${formatList_(confSummary.held)} changes in Triage`);
    if (confSummary.managed.length > 0) pieces.push(`keeps ${formatList_(confSummary.managed)} managed in Pulse`);
    detailParts.push(`Confirmed ${pieces.length > 0 ? formatList_(pieces) : "is protected from automatic overwrites"}.`);
  }

  // 3. Won / lost outcome
  let wonLostOutcome;
  if (!hasPipe && hasConf) {
    wonLostOutcome =
      "Deals enter Confirmed once they meet your CRM won criteria; jobs that drop out of won criteria are flagged or updated per your stage-transition rule.";
  } else {
    wonLostOutcome = copyToConf
      ? "Won (100%) pipeline deals are automatically promoted to Confirmed, while both 100% won and 0% lost pipeline jobs remain in Pipeline permanently as your historical source of truth."
      : "Won pipeline deals stay on Pipeline until copied over manually in Triage; 100% won and 0% lost jobs remain in Pipeline permanently as your historical record.";
  }

  // 4. Disappears from CRM
  const pipeMissingCrm = pipeVm ? decodeCrmRulePair(pipeVm.missingInCrmRow.pair) : null;
  const confMissingCrm = confVm ? decodeCrmRulePair(confVm.missingInCrmRow.pair) : null;
  const pipeAutoRemove = pipeMissingCrm?.gasAction === "Include";
  const confAutoRemove = confMissingCrm?.gasAction === "Include";

  let missingOutcome;
  if (!pipeAutoRemove && !confAutoRemove) {
    const allSilent =
      (!pipeMissingCrm || pipeMissingCrm.pmaAction === "Ignore") &&
      (!confMissingCrm || confMissingCrm.pmaAction === "Ignore");
    missingOutcome = allSilent
      ? "Kept permanently in Pulse with no Triage alert."
      : "Kept in Pulse and raised in Triage so you can confirm whether the deal was lost, won, or deleted intentionally.";
    if (isSpreadsheetOrBoardCrmTool(context?.crmTool)) {
      missingOutcome +=
        " Especially important for table/board CRMs so removed rows do not wipe Pipeline history.";
    }
  } else {
    const parts = [];
    if (pipeVm) {
      if (pipeAutoRemove) {
        const alertNote = pipeMissingCrm.pmaAction === "Ignore" ? "silently" : "with an info-only alert";
        parts.push(
          `Open pipeline deals removed from CRM are auto-deleted ${alertNote}, while 0% lost, 100% promoted, and invoice/bill-linked jobs are always kept`
        );
      } else {
        parts.push(
          pipeMissingCrm.pmaAction === "Ignore"
            ? "Pipeline keeps missing deals silently"
            : "Pipeline keeps missing deals and alerts in Triage"
        );
      }
    }
    if (confVm) {
      if (confAutoRemove) {
        parts.push("Confirmed auto-removes missing deals that have no linked invoices or bills");
      } else {
        parts.push(
          confMissingCrm.pmaAction === "Ignore"
            ? "Confirmed keeps missing jobs silently"
            : "Confirmed keeps missing jobs and alerts in Triage"
        );
      }
    }
    missingOutcome = `${parts.join("; ")}.`;
  }

  return [
    { scenario: "When a new deal is added in CRM", outcome: newDealOutcome },
    { scenario: "When deal details or revenue change in CRM", outcome: detailParts.join(" ") },
    { scenario: "When a pipeline deal is won (100%) or lost (0%)", outcome: wonLostOutcome },
    { scenario: "When a deal disappears from CRM", outcome: missingOutcome },
  ];
}
