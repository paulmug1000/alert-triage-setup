import { hasActiveCrmIntegration, isCrmDrivenTab, isCrmDeal } from "./helpers.js";

export const CRM_OVERRIDE_GRACE_DAYS = 14;

export const CRM_OVERRIDE_FIELD_LABELS = Object.freeze({
  client: "Client",
  jobName: "Job name",
  projectCode: "Project code",
  revenue: "Revenue",
  directCosts: "Direct costs",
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
  directCosts: { regex: /direct\s*cost/i, defaultIdx: 4, pipeOnly: false },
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
  crmTool,
  crmDrives,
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
        fixedVariable: false,
        contractorCosts: false,
        externalCosts: false,
        propSuccFeePct: false,
        propSuccFeeRec: false,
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
    fixedVariable: false,
    contractorCosts: Boolean(isJobCosting) ? false : !isBothSidesAutoIgnored_(dashList, crmList, "directCosts"),
    externalCosts: false,
    propSuccFeePct: false,
    propSuccFeeRec: false,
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
  crmTool,
  crmDrives,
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
    case "H":
      return "fixedVariable";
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
    case "T":
      return "propSuccFeePct";
    case "V":
      return "propSuccFeeRec";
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

export function isCrmJobFieldLocked(job, fieldKey, { crmTool, crmDrives, crmFieldLocks = null } = {}) {
  if (!job || !isCrmDeal(job, crmTool, crmDrives)) return false;

  const rawTab = String(job?.tabName || job?.status || job?.type || job?.rows?.[0]?.tabName || "Confirmed")
    .trim()
    .toLowerCase();
  const tabKey = rawTab === "pipeline" || rawTab.includes("pipe") ? "Pipeline" : "Confirmed";

  if (fieldKey === "rechargedExpenses" && tabKey === "Confirmed") return false;
  if (fieldKey === "vat") return false;
  if (fieldKey === "dateConf" && tabKey === "Confirmed") return false;
  if (fieldKey === "likelihood" && tabKey === "Confirmed") return false;
  if (
    fieldKey === "fixedVariable" ||
    fieldKey === "externalCosts" ||
    fieldKey === "propSuccFeePct" ||
    fieldKey === "propSuccFeeRec"
  ) {
    return false;
  }

  const lockedMap = crmFieldLocks?.[tabKey]?.lockedFields || null;
  if (fieldKey === "contractorCosts") {
    if (Boolean(job?.isJobCosting || job?.rows?.[0]?.isJobCosting)) return false;
    if (lockedMap && Object.prototype.hasOwnProperty.call(lockedMap, "contractorCosts")) {
      return Boolean(lockedMap.contractorCosts);
    }
    if (lockedMap && Object.prototype.hasOwnProperty.call(lockedMap, "directCosts")) {
      return Boolean(lockedMap.directCosts);
    }
    return true;
  }
  if (lockedMap && Object.prototype.hasOwnProperty.call(lockedMap, fieldKey)) {
    return Boolean(lockedMap[fieldKey]);
  }
  return true;
}
