import { hasActiveCrmIntegration, isCrmDrivenTab, isCrmDeal } from "./helpers.js";

export const CRM_OVERRIDE_GRACE_DAYS = 14;

export const CRM_OVERRIDE_FIELD_LABELS = Object.freeze({
  client: "Client",
  jobName: "Job name",
  projectCode: "Project code",
  revenue: "Revenue",
  directCosts: "Direct costs",
  externalCosts: "External costs",
  contractorCosts: "Contractor costs",
  directContractorCosts: "Direct contractor costs",
  directPassthroughCosts: "Direct pass-through costs",
  startDate: "Start date",
  endDate: "End date",
  likelihood: "% likelihood",
  leadSrc: "Lead source",
  prodLine: "Product line",
  projectRetainer: "Type",
  dateConf: "Date added",
  vat: "VAT?",
  status: "Status",
});

export const CRM_EXTRA_FIELD_SPECS = Object.freeze([
  {
    key: "prodLine",
    mappingKey: "productLine",
    flagKey: "productLineMismatch",
    settingKey: "product_line_mismatch",
    ruleLabel: "Product line mismatch?",
    displayName: "Product line",
    regex: /product\s*line/i,
    col: "AK",
    pipeOnly: false,
    confAlertOnly: false,
  },
  {
    key: "leadSrc",
    mappingKey: "leadSource",
    flagKey: "leadSourceMismatch",
    settingKey: "lead_source_mismatch",
    ruleLabel: "Lead source mismatch?",
    displayName: "Lead source",
    regex: /lead\s*source/i,
    col: "E",
    pipeOnly: false,
    confAlertOnly: false,
  },
  {
    key: "projectRetainer",
    mappingKey: "projectRetainer",
    flagKey: "projectRetainerMismatch",
    settingKey: "project_retainer_mismatch",
    ruleLabel: "Project / retainer mismatch?",
    displayName: "Project / retainer",
    regex: /project\s*\/?\s*retainer/i,
    col: "AJ",
    pipeOnly: false,
    confAlertOnly: true,
  },
  {
    key: "dateConf",
    mappingKey: "dateAddedToPipeline",
    flagKey: "dateAddedMismatch",
    settingKey: "date_added_mismatch",
    ruleLabel: "Date added mismatch?",
    displayName: "Date added",
    regex: /date\s*added/i,
    col: "D",
    pipeOnly: true,
    confAlertOnly: false,
  },
]);

export function isCrmExtraFieldMapped(
  crmFieldMappings,
  mappingKey,
  { productLineMappings = null, leadSourceMappings = null, crmRawHeaders = null } = {}
) {
  if (!crmFieldMappings || typeof crmFieldMappings !== "object") return false;
  let entry = null;
  if (Array.isArray(crmFieldMappings)) {
    entry = crmFieldMappings.find((m) => m && m.key === mappingKey) || null;
  } else {
    entry = crmFieldMappings[mappingKey] || null;
  }
  if (!entry || typeof entry !== "object") return false;
  const crmField = String(entry.crmField || "").trim();
  if (!crmField) return false;
  if (Array.isArray(crmRawHeaders) && crmRawHeaders.length > 0) {
    const targetLower = crmField.toLowerCase();
    const headerExists = crmRawHeaders.some((h) => String(h ?? "").trim().toLowerCase() === targetLower);
    if (!headerExists) return false;
  }
  const formatRule = String(entry.formatRule || "").trim().toLowerCase();
  if (mappingKey === "productLine" && formatRule === "mapped" && Array.isArray(productLineMappings)) {
    return productLineMappings.some(
      (m) => String(m?.crmProductLine || "").trim() !== "" && String(m?.mappedTo || "").trim() !== ""
    );
  }
  if (mappingKey === "leadSource" && formatRule === "mapped" && Array.isArray(leadSourceMappings)) {
    return leadSourceMappings.some(
      (m) => String(m?.crmSource || "").trim() !== "" && String(m?.mappedTo || "").trim() !== ""
    );
  }
  return true;
}

const VALID_CRM_RULE_ACTIONS = new Set(["Include", "Exclude", "Ignore"]);

function normalizeCrmRuleAction_(val, fallback = "Include") {
  const raw = String(val || "").trim().toLowerCase();
  if (raw === "include") return "Include";
  if (raw === "exclude") return "Exclude";
  if (raw === "ignore") return "Ignore";
  return VALID_CRM_RULE_ACTIONS.has(fallback) ? fallback : "Include";
}

export function encodeCrmRulePair(gasAction = "Include", pmaAction = "Include") {
  return `${normalizeCrmRuleAction_(gasAction, "Include")}|${normalizeCrmRuleAction_(pmaAction, "Include")}`;
}

export function decodeCrmRulePair(pairStr = "Include|Include") {
  const [rawGas, rawPma] = String(pairStr || "").split("|");
  return {
    gasAction: normalizeCrmRuleAction_(rawGas, "Include"),
    pmaAction: normalizeCrmRuleAction_(rawPma, "Include"),
  };
}

export function getCrmRuleModeOptions({
  kind = "field",
  currentPair = "Include|Include",
  isAlertOnlyConfirmed = false,
} = {}) {
  let options;
  if (kind === "missingInPulse") {
    options = [
      { value: "Include|Include", label: "Auto-create in Pulse" },
      { value: "Exclude|Include", label: "Do not auto-create (alert in PMA)" },
      { value: "Ignore|Ignore", label: "Ignore (do not create or alert)" },
    ];
  } else if (kind === "missingInCrm") {
    options = [
      { value: "Exclude|Include", label: "Keep in Pulse & alert" },
      { value: "Include|Include", label: "Auto-remove from Pulse & alert" },
      { value: "Include|Ignore", label: "Auto-remove from Pulse (no alert)" },
      { value: "Ignore|Ignore", label: "Keep in Pulse (no alert)" },
    ];
  } else {
    options = [
      ...(!isAlertOnlyConfirmed ? [{ value: "Include|Include", label: "Auto-sync from CRM" }] : []),
      { value: "Exclude|Include", label: "Hold job & alert" },
      { value: "Ignore|Include", label: "Keep Pulse value & alert" },
      { value: "Ignore|Ignore", label: "Managed in Pulse (no alert)" },
    ];
  }

  const normCurrent = currentPair ? encodeCrmRulePair(...Object.values(decodeCrmRulePair(currentPair))) : "";
  if (normCurrent && !options.some((o) => o.value === normCurrent)) {
    const legacyLabels = {
      "Include|Include": kind === "field" && isAlertOnlyConfirmed
        ? "Auto-sync from CRM (clamped to hold on confirmed)"
        : kind === "missingInCrm"
          ? "Auto-remove from Pulse & alert"
          : "Auto-sync from CRM",
      "Include|Ignore": kind === "missingInPulse"
        ? "Auto-create in Pulse (no alert)"
        : kind === "missingInCrm"
          ? "Auto-remove from Pulse (no alert)"
          : "Auto-sync from CRM (no alert)",
      "Exclude|Ignore": kind === "missingInPulse"
        ? "Do not auto-create (no alert)"
        : kind === "missingInCrm"
          ? "Keep in Pulse (hold, no alert)"
          : "Hold job (no alert)",
      "Ignore|Include": kind === "missingInPulse"
        ? "Do not auto-create (ignore auto, alert in PMA)"
        : kind === "missingInCrm"
          ? "Keep in Pulse (ignore auto, alert in PMA)"
          : "Keep Pulse value & alert",
    };
    options.push({
      value: normCurrent,
      label: legacyLabels[normCurrent] || normCurrent.replace("|", " / "),
    });
  }
  return options;
}

export function getActiveCrmRuleStages(crmDrives = "") {
  const norm = String(crmDrives || "").trim().toLowerCase();
  if (norm === "pipeline" || norm === "na" || norm === "none") return ["Pipeline"];
  if (norm === "confirmed") return ["Confirmed"];
  if (norm === "pipeandconf") return ["Pipeline", "Confirmed"];
  return ["Pipeline", "Confirmed"];
}

export const CRM_STAGE_RULE_CATALOG = Object.freeze([
  {
    fieldKey: "client",
    storedLabel: "Client mismatch?",
    displayLabel: "Client",
    regex: /client/i,
    defaultIdx: 1,
    pipeOnly: false,
    confOnly: false,
    confAlertOnly: false,
    noteKey: "",
    mappingKey: "",
  },
  {
    fieldKey: "jobName",
    storedLabel: "Job name mismatch?",
    displayLabel: "Job name",
    regex: /job\s*name/i,
    defaultIdx: 2,
    pipeOnly: false,
    confOnly: false,
    confAlertOnly: false,
    noteKey: "",
    mappingKey: "",
  },
  {
    fieldKey: "revenue",
    storedLabel: "Revenue mismatch?",
    displayLabel: "Revenue",
    regex: /revenue/i,
    defaultIdx: 3,
    pipeOnly: false,
    confOnly: false,
    confAlertOnly: false,
    noteKey: "",
    mappingKey: "",
  },
  {
    fieldKey: "directCosts",
    storedLabel: "Direct costs mismatch?",
    displayLabel: "Direct costs",
    jobCostingDisplayLabel: "External costs",
    regex: /(?:direct|external)\s*cost/i,
    defaultIdx: 4,
    pipeOnly: false,
    confOnly: false,
    confAlertOnly: false,
    noteKey: "",
    mappingKey: "directCosts",
  },
  {
    fieldKey: "startDate",
    storedLabel: "Start date mismatch?",
    displayLabel: "Start date",
    regex: /start\s*date/i,
    defaultIdx: 5,
    pipeOnly: false,
    confOnly: false,
    confAlertOnly: false,
    noteKey: "",
    mappingKey: "",
  },
  {
    fieldKey: "endDate",
    storedLabel: "End date mismatch?",
    displayLabel: "End date",
    regex: /end\s*date/i,
    defaultIdx: 6,
    pipeOnly: false,
    confOnly: false,
    confAlertOnly: false,
    noteKey: "",
    mappingKey: "",
  },
  {
    fieldKey: "likelihood",
    storedLabel: "% likel. mismatch",
    displayLabel: "% likelihood",
    confirmedDisplayLabel: "Stage transition (deal no longer won in CRM)",
    regex: /likel/i,
    defaultIdx: 7,
    pipeOnly: false,
    confOnly: false,
    confAlertOnly: false,
    noteKey: "automation.crm.row.likelihoodMismatch",
    mappingKey: "",
  },
  {
    fieldKey: "prodLine",
    storedLabel: "Product line mismatch?",
    displayLabel: "Product line",
    regex: /product\s*line/i,
    defaultIdx: -1,
    pipeOnly: false,
    confOnly: false,
    confAlertOnly: false,
    noteKey: "",
    mappingKey: "productLine",
  },
  {
    fieldKey: "leadSrc",
    storedLabel: "Lead source mismatch?",
    displayLabel: "Lead source",
    regex: /lead\s*source/i,
    defaultIdx: -1,
    pipeOnly: false,
    confOnly: false,
    confAlertOnly: false,
    noteKey: "",
    mappingKey: "leadSource",
  },
  {
    fieldKey: "projectRetainer",
    storedLabel: "Project / retainer mismatch?",
    displayLabel: "Project / retainer",
    regex: /project\s*\/?\s*retainer/i,
    defaultIdx: -1,
    pipeOnly: false,
    confOnly: false,
    confAlertOnly: true,
    noteKey: "",
    mappingKey: "projectRetainer",
  },
  {
    fieldKey: "dateConf",
    storedLabel: "Date added mismatch?",
    displayLabel: "Date added",
    regex: /date\s*added/i,
    defaultIdx: -1,
    pipeOnly: true,
    confOnly: false,
    confAlertOnly: false,
    noteKey: "",
    mappingKey: "dateAddedToPipeline",
  },
]);

function buildCanonicalBaseRulesForBucket_(bucketKey) {
  const isPipe = bucketKey === "dashPipe" || bucketKey === "crmPipe";
  const isLeft = bucketKey === "dashPipe" || bucketKey === "dashConf";
  return [
    { label: "Missing job?", gasAction: isLeft ? "Include" : "Exclude", pmaAction: "Include" },
    { label: "Client mismatch?", gasAction: "Include", pmaAction: "Include" },
    { label: "Job name mismatch?", gasAction: "Include", pmaAction: "Include" },
    { label: "Revenue mismatch?", gasAction: "Include", pmaAction: "Include" },
    { label: "Direct costs mismatch?", gasAction: "Include", pmaAction: "Include" },
    { label: "Start date mismatch?", gasAction: "Include", pmaAction: "Include" },
    { label: "End date mismatch?", gasAction: "Include", pmaAction: "Include" },
    { label: "% likel. mismatch", gasAction: "Include", pmaAction: "Include" },
  ].filter((r) => isPipe || r.label !== "__none__");
}

function hydrateFullRuleListForBucket_(bucketKey, storedList, crmDrives = "") {
  const raw = Array.isArray(storedList) && storedList.length > 0
    ? storedList.filter((r) => r && typeof r === "object").map((r) => ({ ...r }))
    : buildCanonicalBaseRulesForBucket_(bucketKey);
  return resolveEffectiveCrmRuleList(bucketKey, raw, { crmDrives });
}

function findStageRuleEntry_(ruleList, regex, fallbackIdx = -1, defaultGas = "Include", defaultPma = "Include") {
  const list = Array.isArray(ruleList) ? ruleList : [];
  let matched = list.find((r) => r && regex.test(String(r.label || "")));
  if (!matched && fallbackIdx >= 0 && fallbackIdx < list.length) {
    const hasAnyLabel = list.some((r) => r && String(r.label || "").trim() !== "");
    if (!hasAnyLabel) matched = list[fallbackIdx];
  }
  return {
    gasAction: normalizeCrmRuleAction_(matched?.gasAction, defaultGas),
    pmaAction: normalizeCrmRuleAction_(matched?.pmaAction, defaultPma),
  };
}

export function buildUnifiedCrmStageRuleViewModel(
  stageName,
  crmRules = {},
  {
    crmDrives = "",
    crmFieldMappings = null,
    productLineMappings = null,
    leadSourceMappings = null,
    availableCrmHeaders = null,
    isJobCosting = false,
  } = {}
) {
  const isConfirmed = String(stageName || "Pipeline").trim().toLowerCase() === "confirmed";
  const dashBucket = isConfirmed ? "dashConf" : "dashPipe";
  const crmBucket = isConfirmed ? "crmConf" : "crmPipe";

  const dashList = hydrateFullRuleListForBucket_(dashBucket, crmRules?.[dashBucket], crmDrives);
  const crmList = hydrateFullRuleListForBucket_(crmBucket, crmRules?.[crmBucket], crmDrives);

  const missingInPulseRule = findStageRuleEntry_(dashList, /missing\s*job/i, 0, "Include", "Include");
  const missingInCrmRule = findStageRuleEntry_(crmList, /missing\s*job/i, 0, "Exclude", "Include");

  const hasMappingsConfigured = hasExplicitCrmFieldMappings_(crmFieldMappings);

  const fieldRows = [];
  let hasAnyDirectionalOverride = false;

  for (const spec of CRM_STAGE_RULE_CATALOG) {
    if (isConfirmed && spec.pipeOnly) continue;
    const isAlertOnlyConfirmed = Boolean(isConfirmed && spec.confAlertOnly);

    const dashRule = findStageRuleEntry_(dashList, spec.regex, spec.defaultIdx, "Include", "Include");
    const crmRule = findStageRuleEntry_(crmList, spec.regex, spec.defaultIdx, "Include", "Include");

    const effDashGas = isAlertOnlyConfirmed && dashRule.gasAction === "Include" ? "Exclude" : dashRule.gasAction;
    const effCrmGas = isAlertOnlyConfirmed && crmRule.gasAction === "Include" ? "Exclude" : crmRule.gasAction;

    const dashPair = encodeCrmRulePair(effDashGas, dashRule.pmaAction);
    const crmPair = encodeCrmRulePair(effCrmGas, crmRule.pmaAction);
    const isSymmetric = dashPair === crmPair;
    if (!isSymmetric) hasAnyDirectionalOverride = true;

    const isUnmappedInCrm = Boolean(
      spec.mappingKey &&
      (hasMappingsConfigured || (isJobCosting && spec.fieldKey === "directCosts")) &&
      !isCrmExtraFieldMapped(crmFieldMappings, spec.mappingKey, {
        productLineMappings,
        leadSourceMappings,
        crmRawHeaders: availableCrmHeaders,
      })
    );

    const resolvedDisplayLabel =
      isJobCosting && spec.jobCostingDisplayLabel
        ? spec.jobCostingDisplayLabel
        : isConfirmed && spec.confirmedDisplayLabel
          ? spec.confirmedDisplayLabel
          : spec.displayLabel;

    fieldRows.push({
      fieldKey: spec.fieldKey,
      storedLabel: spec.storedLabel,
      displayLabel: resolvedDisplayLabel,
      noteKey: spec.noteKey,
      dashPair,
      crmPair,
      unifiedPair: dashPair,
      isSymmetric,
      isAlertOnlyConfirmed,
      isUnmappedInCrm,
      isManagedByJobCosting: false,
    });
  }

  return {
    stageName: isConfirmed ? "Confirmed" : "Pipeline",
    dashBucket,
    crmBucket,
    missingInPulseRow: {
      target: "missingInPulse",
      storedLabel: "Missing job?",
      displayLabel: "New deal in CRM (missing in Pulse)",
      pair: encodeCrmRulePair(missingInPulseRule.gasAction, missingInPulseRule.pmaAction),
      noteKey: "automation.crm.row.missingInPulse",
    },
    missingInCrmRow: {
      target: "missingInCrm",
      storedLabel: "Missing job?",
      displayLabel: "Job in Pulse missing from CRM",
      pair: encodeCrmRulePair(missingInCrmRule.gasAction, missingInCrmRule.pmaAction),
      noteKey: "automation.crm.row.crmMissingJob",
    },
    fieldRows,
    hasAnyDirectionalOverride,
  };
}

export function applyUnifiedCrmStageRuleEdit(
  prevRules = {},
  {
    stageName = "Pipeline",
    crmDrives = "",
    target = "field",
    fieldKey = "",
    storedLabel = "",
    nextPair = "Include|Include",
    side = "both",
  } = {}
) {
  const isConfirmed = String(stageName || "Pipeline").trim().toLowerCase() === "confirmed";
  const dashBucket = isConfirmed ? "dashConf" : "dashPipe";
  const crmBucket = isConfirmed ? "crmConf" : "crmPipe";

  const nextRules = {
    dashPipe: Array.isArray(prevRules?.dashPipe) ? prevRules.dashPipe.map((r) => ({ ...r })) : hydrateFullRuleListForBucket_("dashPipe", [], crmDrives),
    dashConf: Array.isArray(prevRules?.dashConf) ? prevRules.dashConf.map((r) => ({ ...r })) : hydrateFullRuleListForBucket_("dashConf", [], crmDrives),
    crmPipe: Array.isArray(prevRules?.crmPipe) ? prevRules.crmPipe.map((r) => ({ ...r })) : hydrateFullRuleListForBucket_("crmPipe", [], crmDrives),
    crmConf: Array.isArray(prevRules?.crmConf) ? prevRules.crmConf.map((r) => ({ ...r })) : hydrateFullRuleListForBucket_("crmConf", [], crmDrives),
  };

  nextRules[dashBucket] = hydrateFullRuleListForBucket_(dashBucket, nextRules[dashBucket], crmDrives);
  nextRules[crmBucket] = hydrateFullRuleListForBucket_(crmBucket, nextRules[crmBucket], crmDrives);

  const decoded = decodeCrmRulePair(nextPair);

  const patchBucket = (bucketKey, regex, fallbackLabel, fallbackIdx, isAlertOnlyConfirmed) => {
    const arr = nextRules[bucketKey];
    const effGas = isAlertOnlyConfirmed && decoded.gasAction === "Include" ? "Exclude" : decoded.gasAction;
    const effPma = decoded.pmaAction;
    const hasAnyLabel = arr.some((r) => r && String(r.label || "").trim() !== "");
    let idx = arr.findIndex((r) => r && regex.test(String(r.label || "")));
    if (idx === -1 && !hasAnyLabel && fallbackIdx >= 0 && fallbackIdx < arr.length) {
      idx = fallbackIdx;
    }
    if (idx >= 0) {
      arr[idx] = {
        ...arr[idx],
        label: arr[idx].label || fallbackLabel,
        gasAction: effGas,
        pmaAction: effPma,
      };
    } else {
      arr.push({
        label: fallbackLabel,
        gasAction: effGas,
        pmaAction: effPma,
      });
    }
  };

  if (target === "missingInPulse") {
    patchBucket(dashBucket, /missing\s*job/i, "Missing job?", 0, false);
    return nextRules;
  }

  if (target === "missingInCrm") {
    patchBucket(crmBucket, /missing\s*job/i, "Missing job?", 0, false);
    return nextRules;
  }

  const spec =
    CRM_STAGE_RULE_CATALOG.find((s) => s.fieldKey === fieldKey) ||
    CRM_STAGE_RULE_CATALOG.find((s) => storedLabel && s.regex.test(String(storedLabel))) ||
    null;
  if (!spec) return nextRules;

  const isAlertOnlyConfirmed = Boolean(isConfirmed && spec.confAlertOnly);
  if (side === "both" || side === "left") {
    patchBucket(dashBucket, spec.regex, spec.storedLabel, spec.defaultIdx, isAlertOnlyConfirmed);
  }
  if (side === "both" || side === "right") {
    patchBucket(crmBucket, spec.regex, spec.storedLabel, spec.defaultIdx, isAlertOnlyConfirmed);
  }

  return nextRules;
}

export function getDefaultExtraCrmRulesForBucket(bucketKey, crmDrives = "") {
  const isPipe = bucketKey === "dashPipe" || bucketKey === "crmPipe";
  const drivesNorm = String(crmDrives || "").trim().toLowerCase();
  const isConfDriven = drivesNorm === "pipeandconf" || drivesNorm === "confirmed";
  const out = [];
  for (const spec of CRM_EXTRA_FIELD_SPECS) {
    if (!isPipe && spec.pipeOnly) continue;
    if (isPipe) {
      out.push({ label: spec.ruleLabel, gasAction: "Include", pmaAction: "Include" });
    } else if (!isConfDriven) {
      out.push({ label: spec.ruleLabel, gasAction: "Ignore", pmaAction: "Ignore" });
    } else if (spec.confAlertOnly) {
      out.push({ label: spec.ruleLabel, gasAction: "Exclude", pmaAction: "Include" });
    } else {
      out.push({ label: spec.ruleLabel, gasAction: "Include", pmaAction: "Include" });
    }
  }
  return out;
}

export function resolveEffectiveCrmRuleList(bucketKey, storedList, { crmDrives = "" } = {}) {
  const base = Array.isArray(storedList)
    ? storedList.filter((r) => r && typeof r === "object").map((r) => ({ ...r }))
    : [];
  const defaults = getDefaultExtraCrmRulesForBucket(bucketKey, crmDrives);
  for (const def of defaults) {
    const spec = CRM_EXTRA_FIELD_SPECS.find((s) => s.ruleLabel === def.label);
    const exists = spec
      ? base.some((r) => spec.regex.test(String(r?.label || "")))
      : base.some((r) => String(r?.label || "").trim().toLowerCase() === def.label.toLowerCase());
    if (!exists) {
      base.push({ ...def });
    }
  }
  return base;
}

const FIELD_RULE_SPEC = Object.freeze({
  client: { regex: /client/i, defaultIdx: 1, pipeOnly: false },
  jobName: { regex: /job\s*name/i, defaultIdx: 2, pipeOnly: false },
  revenue: { regex: /revenue/i, defaultIdx: 3, pipeOnly: false },
  directCosts: { regex: /(?:direct|external)\s*cost/i, defaultIdx: 4, pipeOnly: false },
  startDate: { regex: /start\s*date/i, defaultIdx: 5, pipeOnly: false },
  endDate: { regex: /end\s*date/i, defaultIdx: 6, pipeOnly: false },
  likelihood: { regex: /likel/i, defaultIdx: 7, pipeOnly: true },
  prodLine: { regex: /product\s*line/i, defaultIdx: -1, pipeOnly: false },
  leadSrc: { regex: /lead\s*source/i, defaultIdx: -1, pipeOnly: false },
  projectRetainer: { regex: /project\s*\/?\s*retainer/i, defaultIdx: -1, pipeOnly: false },
  dateConf: { regex: /date\s*added/i, defaultIdx: -1, pipeOnly: true },
});

const CRM_RULE_ROW_INDEX = Object.freeze({
  client: 0,
  jobName: 1,
  revenue: 2,
  directCosts: 3,
  startDate: 4,
  endDate: 5,
  likelihood: 6,
});

export function canUserOverrideCrm(user) {
  if (!user || user.isReadOnly) return false;
  return Boolean(user.isAdmin || user.role === "Admin" || user.role === "ClientManager");
}

export function normalizeOverrideProjectCode(code) {
  return String(code ?? "").trim().toUpperCase();
}

function findRuleInList_(ruleList, fieldKey, isCrmSide = false) {
  if (!Array.isArray(ruleList) || ruleList.length === 0) return null;
  const spec = FIELD_RULE_SPEC[fieldKey];
  if (!spec) return null;

  const byLabel = ruleList.find((r) => r && spec.regex.test(String(r.label || "")));
  if (byLabel) return byLabel;

  const hasAnyLabel = ruleList.some((r) => r && String(r.label || "").trim() !== "");
  if (hasAnyLabel) return null;

  const idx = isCrmSide ? CRM_RULE_ROW_INDEX[fieldKey] : spec.defaultIdx;
  if (idx === undefined || idx < 0 || idx >= ruleList.length) return null;
  return ruleList[idx];
}

function isRuleAutoIgnore_(rule) {
  if (!rule || typeof rule !== "object") return false;
  return String(rule.gasAction || "").trim().toLowerCase() === "ignore";
}

function isBothSidesAutoIgnored_(dashList, crmList, fieldKey) {
  if (!Array.isArray(dashList) || !Array.isArray(crmList)) return false;
  const dashRule = findRuleInList_(dashList, fieldKey, false);
  const crmRule = findRuleInList_(crmList, fieldKey, true);
  if (!dashRule || !crmRule) return false;
  return isRuleAutoIgnore_(dashRule) && isRuleAutoIgnore_(crmRule);
}

function hasExplicitCrmFieldMappings_(crmFieldMappings) {
  if (!crmFieldMappings || typeof crmFieldMappings !== "object") return false;
  return Array.isArray(crmFieldMappings)
    ? crmFieldMappings.length > 0
    : Object.keys(crmFieldMappings).length > 0;
}

function getFieldMappingEntry_(crmFieldMappings, key) {
  if (!crmFieldMappings || typeof crmFieldMappings !== "object") return null;
  if (Array.isArray(crmFieldMappings)) {
    return crmFieldMappings.find((m) => m && m.key === key) || null;
  }
  return crmFieldMappings[key] || null;
}

export function extractCrmFieldMappingsFromTki(tki) {
  if (!tki || typeof tki !== "object") return null;
  const direct = tki.crm_field_mappings;
  if (hasExplicitCrmFieldMappings_(direct)) return direct;
  const legacy = tki.automation_config?.crm?.fieldMappings;
  if (hasExplicitCrmFieldMappings_(legacy)) return legacy;
  return null;
}

function hasMapping_(crmFieldMappings, key) {
  if (!hasExplicitCrmFieldMappings_(crmFieldMappings)) return true;
  const entry = getFieldMappingEntry_(crmFieldMappings, key);
  if (!entry || typeof entry !== "object") return false;
  return String(entry.crmField || "").trim() !== "";
}

function isProjectRetainerLocked_(crmFieldMappings) {
  if (!hasExplicitCrmFieldMappings_(crmFieldMappings)) return true;
  const entry = getFieldMappingEntry_(crmFieldMappings, "projectRetainer");
  if (!entry || typeof entry !== "object") return false;
  if (String(entry.crmField || "").trim() !== "") return true;
  const fmt = String(entry.formatRule || "").trim().toLowerCase();
  return Boolean(fmt && fmt !== "from crm");
}

export function resolveCrmTabFieldLocks({
  crmTool = undefined,
  crmDrives = undefined,
  crmFieldMappings = null,
  crmRules = null,
  tabName = "Confirmed",
  isJobCosting = false,
} = {}) {
  const isConfirmedTab = String(tabName || "Confirmed").trim().toLowerCase() === "confirmed";
  const crmDriven = Boolean(hasActiveCrmIntegration(crmTool) && isCrmDrivenTab(tabName, crmDrives));

  if (!crmDriven) {
    return {
      isCrmDrivenTab: false,
      lockedFields: {
        client: false,
        jobName: false,
        projectCode: false,
        revenue: false,
        directCosts: false,
        directContractorCosts: false,
        directPassthroughCosts: false,
        contractorCosts: false,
        externalCosts: false,
        startDate: false,
        endDate: false,
        likelihood: false,
        vat: false,
        dateConf: false,
        leadSrc: false,
        prodLine: false,
        projectRetainer: false,
        rechargedExpenses: false,
        status: false,
      },
    };
  }

  const dashBucket = isConfirmedTab ? "dashConf" : "dashPipe";
  const crmBucket = isConfirmedTab ? "crmConf" : "crmPipe";
  const rawDashList = crmRules?.[dashBucket];
  const rawCrmList = crmRules?.[crmBucket];
  const dashList = Array.isArray(rawDashList) ? resolveEffectiveCrmRuleList(dashBucket, rawDashList, { crmDrives }) : rawDashList;
  const crmList = Array.isArray(rawCrmList) ? resolveEffectiveCrmRuleList(crmBucket, rawCrmList, { crmDrives }) : rawCrmList;

  const lockedFields = {
    client: !isBothSidesAutoIgnored_(dashList, crmList, "client"),
    jobName: !isBothSidesAutoIgnored_(dashList, crmList, "jobName"),
    projectCode: true,
    revenue: !isBothSidesAutoIgnored_(dashList, crmList, "revenue"),
    directCosts: Boolean(isJobCosting) ? false : !isBothSidesAutoIgnored_(dashList, crmList, "directCosts"),
    contractorCosts: Boolean(isJobCosting) ? false : !isBothSidesAutoIgnored_(dashList, crmList, "directCosts"),
    directContractorCosts: Boolean(isJobCosting) ? false : !isBothSidesAutoIgnored_(dashList, crmList, "directCosts"),
    externalCosts: Boolean(
      isJobCosting &&
      hasExplicitCrmFieldMappings_(crmFieldMappings) &&
      hasMapping_(crmFieldMappings, "directCosts") &&
      !isBothSidesAutoIgnored_(dashList, crmList, "directCosts")
    ),
    directPassthroughCosts: Boolean(isJobCosting)
      ? Boolean(
          hasExplicitCrmFieldMappings_(crmFieldMappings) &&
          hasMapping_(crmFieldMappings, "directCosts") &&
          !isBothSidesAutoIgnored_(dashList, crmList, "directCosts")
        )
      : !isBothSidesAutoIgnored_(dashList, crmList, "directCosts"),
    startDate: !isBothSidesAutoIgnored_(dashList, crmList, "startDate"),
    endDate: !isBothSidesAutoIgnored_(dashList, crmList, "endDate"),
    likelihood: isConfirmedTab ? false : !isBothSidesAutoIgnored_(dashList, crmList, "likelihood"),
    vat: false,
    dateConf: isConfirmedTab ? false : (hasMapping_(crmFieldMappings, "dateAddedToPipeline") && !isBothSidesAutoIgnored_(dashList, crmList, "dateConf")),
    leadSrc: hasMapping_(crmFieldMappings, "leadSource") && !isBothSidesAutoIgnored_(dashList, crmList, "leadSrc"),
    prodLine: hasMapping_(crmFieldMappings, "productLine") && !isBothSidesAutoIgnored_(dashList, crmList, "prodLine"),
    projectRetainer: isProjectRetainerLocked_(crmFieldMappings) && !isBothSidesAutoIgnored_(dashList, crmList, "projectRetainer"),
    rechargedExpenses: false,
    status: true,
  };

  return {
    isCrmDrivenTab: true,
    lockedFields,
  };
}

export function resolveCrmFieldLocksForClient({
  crmTool = undefined,
  crmDrives = undefined,
  crmFieldMappings = null,
  crmRules = null,
  isJobCosting = false,
} = {}) {
  return {
    Confirmed: resolveCrmTabFieldLocks({
      crmTool,
      crmDrives,
      crmFieldMappings,
      crmRules,
      tabName: "Confirmed",
      isJobCosting,
    }),
    Pipeline: resolveCrmTabFieldLocks({
      crmTool,
      crmDrives,
      crmFieldMappings,
      crmRules,
      tabName: "Pipeline",
      isJobCosting,
    }),
  };
}

export function resolveCrmFieldKeyForCol(tabName, colLetters) {
  const c = String(colLetters || "").trim().toUpperCase();
  const isConfirmedTab = String(tabName || "Confirmed").trim().toLowerCase() === "confirmed";
  switch (c) {
    case "A":
      return "client";
    case "B":
      return "jobName";
    case "C":
      return "projectCode";
    case "D":
      return "dateConf";
    case "E":
      return "leadSrc";
    case "F":
    case "AL":
      return "startDate";
    case "G":
    case "AM":
      return "endDate";
    case "I":
    case "AG":
    case "AE":
      return "revenue";
    case "K":
      return "contractorCosts";
    case "AH":
      return "directCosts";
    case "Q":
      return "externalCosts";
    case "R":
      return isConfirmedTab ? "rechargedExpenses" : "other";
    case "AI":
      return "vat";
    case "AJ":
      return "projectRetainer";
    case "AK":
      return "prodLine";
    case "J":
    case "AN":
      return "likelihood";
    case "DD":
      return "status";
    default:
      return "other";
  }
}

export function isCrmJobFieldLocked(job, fieldKey, { crmTool = undefined, crmDrives = undefined, crmFieldLocks = null } = {}) {
  if (!job || !isCrmDeal(job, crmTool, crmDrives)) return false;

  const rawTab = String(job?.tabName || job?.status || job?.type || job?.rows?.[0]?.tabName || "Confirmed")
    .trim()
    .toLowerCase();
  const tabKey = rawTab === "pipeline" || rawTab.includes("pipe") ? "Pipeline" : "Confirmed";

  if (fieldKey === "rechargedExpenses" && tabKey === "Confirmed") return false;
  if (fieldKey === "vat") return false;
  if (fieldKey === "dateConf" && tabKey === "Confirmed") return false;
  if (fieldKey === "likelihood" && tabKey === "Confirmed") return false;

  const lockedMap = crmFieldLocks?.[tabKey]?.lockedFields || null;
  if (fieldKey === "contractorCosts" || fieldKey === "directContractorCosts") {
    if (Boolean(job?.isJobCosting || job?.rows?.[0]?.isJobCosting)) return false;
    if (lockedMap && Object.prototype.hasOwnProperty.call(lockedMap, fieldKey)) {
      return Boolean(lockedMap[fieldKey]);
    }
    if (lockedMap && Object.prototype.hasOwnProperty.call(lockedMap, "contractorCosts")) {
      return Boolean(lockedMap.contractorCosts);
    }
    if (lockedMap && Object.prototype.hasOwnProperty.call(lockedMap, "directCosts")) {
      return Boolean(lockedMap.directCosts);
    }
    return false;
  }
  if (fieldKey === "directPassthroughCosts") {
    if (lockedMap && Object.prototype.hasOwnProperty.call(lockedMap, "directPassthroughCosts")) {
      return Boolean(lockedMap.directPassthroughCosts);
    }
    const fallbackKey = Boolean(job?.isJobCosting || job?.rows?.[0]?.isJobCosting) ? "externalCosts" : "directCosts";
    if (lockedMap && Object.prototype.hasOwnProperty.call(lockedMap, fallbackKey)) {
      return Boolean(lockedMap[fallbackKey]);
    }
    return false;
  }
  if (lockedMap && Object.prototype.hasOwnProperty.call(lockedMap, fieldKey)) {
    return Boolean(lockedMap[fieldKey]);
  }
  if (fieldKey === "externalCosts") {
    return false;
  }
  return true;
}

export function getAccountingRuleModeOptions({ kind = "accountingField", currentVal = "Include" } = {}) {
  const norm = normalizeCrmRuleAction_(currentVal, "Include");
  let options;
  if (kind === "unmatched") {
    options = [
      { value: "Include", label: "Auto-match using handling method" },
      { value: "Exclude", label: "Hold for triage & alert" },
      { value: "Ignore", label: "Ignore (do not match or alert)" },
    ];
  } else if (kind === "duplicate") {
    options = [
      { value: "Ignore", label: "Allow other updates to sync" },
      { value: "Exclude", label: "Hold item & alert" },
      { value: "Include", label: "Auto-sync despite duplicate" },
    ];
  } else if (kind === "labelField") {
    options = [
      { value: "Include", label: "Auto-sync from accounting" },
      { value: "Exclude", label: "Hold item & alert" },
      { value: "Ignore", label: "Managed in Pulse (no alert)" },
    ];
  } else {
    options = [
      { value: "Include", label: "Auto-sync from accounting" },
      { value: "Exclude", label: "Hold item & alert" },
    ];
    if (norm === "Ignore") {
      options.push({ value: "Ignore", label: "Managed in Pulse (no alert)" });
    }
  }
  return options;
}

export const INVOICE_SYNC_RULE_CATALOG = Object.freeze([
  { key: "missingInvoice", displayLabel: "Unmatched invoice in accounting", kind: "unmatched", defaultAction: "Include", cell: "DataChgAlert!B39", noteKey: "automation.inv.missingInvoice" },
  { key: "duplicateInvNo", displayLabel: "Duplicate invoice number", kind: "duplicate", defaultAction: "Ignore", cell: "DataChgAlert!B43", noteKey: "automation.inv.duplicateInvNo" },
  { key: "clientMismatch", displayLabel: "Client name", kind: "labelField", defaultAction: "Include", cell: "DataChgAlert!B40", noteKey: "automation.inv.clientMismatch" },
  { key: "invAmtMismatch", displayLabel: "Invoice amount", kind: "accountingField", defaultAction: "Include", cell: "DataChgAlert!B41", noteKey: "automation.inv.invAmtMismatch", badge: "5p safety check" },
  { key: "sentDateMismatch", displayLabel: "Sent date", kind: "accountingField", defaultAction: "Include", cell: "DataChgAlert!B42", noteKey: "automation.inv.sentDateMismatch" },
  { key: "fullyPaidMismatch", displayLabel: "Fully paid date", kind: "accountingField", defaultAction: "Include", cell: "DataChgAlert!B44", noteKey: "automation.inv.fullyPaidMismatch" },
  { key: "statusMismatch", displayLabel: "Payment status", kind: "accountingField", defaultAction: "Include", cell: "DataChgAlert!B45", noteKey: "automation.inv.statusMismatch" },
]);

export const EXPENSE_SYNC_RULE_CATALOG = Object.freeze([
  { key: "missingCost", displayLabel: "Unmatched cost in accounting", kind: "unmatched", defaultAction: "Include", cell: "DataChgAlert!B111", noteKey: "automation.exp.missingCost" },
  { key: "duplicateAppId", displayLabel: "Duplicate accounting ID", kind: "duplicate", defaultAction: "Ignore", cell: "DataChgAlert!B112", noteKey: "automation.exp.duplicateAppId" },
  { key: "descrMismatch", displayLabel: "Description", kind: "labelField", defaultAction: "Include", cell: "DataChgAlert!B113", noteKey: "automation.exp.descrMismatch" },
  { key: "amountMismatch", displayLabel: "Net amount", kind: "accountingField", defaultAction: "Include", cell: "DataChgAlert!B114", noteKey: "automation.exp.amountMismatch" },
  { key: "vatMismatch", displayLabel: "VAT", kind: "accountingField", defaultAction: "Include", cell: "DataChgAlert!B115", noteKey: "automation.exp.vatMismatch" },
  { key: "recDateMismatch", displayLabel: "Received date", kind: "accountingField", defaultAction: "Include", cell: "DataChgAlert!B116", noteKey: "automation.exp.recDateMismatch" },
  { key: "payDateMismatch", displayLabel: "Paid date", kind: "accountingField", defaultAction: "Include", cell: "DataChgAlert!B117", noteKey: "automation.exp.payDateMismatch" },
  { key: "statusMismatch", displayLabel: "Payment status", kind: "accountingField", defaultAction: "Include", cell: "DataChgAlert!B118", noteKey: "automation.exp.statusMismatch" },
]);
