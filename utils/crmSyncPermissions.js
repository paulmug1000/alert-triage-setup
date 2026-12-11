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

const FIELD_RULE_SPEC = Object.freeze({
  client: { regex: /client/i, defaultIdx: 1, pipeOnly: false },
  jobName: { regex: /job\s*name/i, defaultIdx: 2, pipeOnly: false },
  revenue: { regex: /revenue/i, defaultIdx: 3, pipeOnly: false },
  directCosts: { regex: /direct\s*cost/i, defaultIdx: 4, pipeOnly: false },
  startDate: { regex: /start\s*date/i, defaultIdx: 5, pipeOnly: false },
  endDate: { regex: /end\s*date/i, defaultIdx: 6, pipeOnly: false },
  likelihood: { regex: /likel/i, defaultIdx: 7, pipeOnly: true },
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
  return idx !== undefined && idx >= 0 && idx < ruleList.length ? ruleList[idx] : null;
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

function hasMapping_(crmFieldMappings, key) {
  if (!crmFieldMappings || typeof crmFieldMappings !== "object") return true;
  const entry = crmFieldMappings[key];
  if (!entry || typeof entry !== "object") return false;
  return String(entry.crmField || "").trim() !== "";
}

function isProjectRetainerLocked_(crmFieldMappings) {
  if (!crmFieldMappings || typeof crmFieldMappings !== "object") return true;
  const entry = crmFieldMappings.projectRetainer;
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

  const dashList = isConfirmedTab ? crmRules?.dashConf : crmRules?.dashPipe;
  const crmList = isConfirmedTab ? crmRules?.crmConf : crmRules?.crmPipe;

  const lockedFields = {
    client: !isBothSidesAutoIgnored_(dashList, crmList, "client"),
    jobName: !isBothSidesAutoIgnored_(dashList, crmList, "jobName"),
    projectCode: true,
    revenue: !isBothSidesAutoIgnored_(dashList, crmList, "revenue"),
    directCosts: Boolean(isJobCosting) ? false : !isBothSidesAutoIgnored_(dashList, crmList, "directCosts"),
    startDate: !isBothSidesAutoIgnored_(dashList, crmList, "startDate"),
    endDate: !isBothSidesAutoIgnored_(dashList, crmList, "endDate"),
    likelihood: isConfirmedTab ? false : !isBothSidesAutoIgnored_(dashList, crmList, "likelihood"),
    vat: false,
    dateConf: isConfirmedTab ? false : hasMapping_(crmFieldMappings, "dateAddedToPipeline"),
    leadSrc: hasMapping_(crmFieldMappings, "leadSource"),
    prodLine: hasMapping_(crmFieldMappings, "productLine"),
    projectRetainer: isProjectRetainerLocked_(crmFieldMappings),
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
    case "I":
    case "AG":
    case "AE":
      return "revenue";
    case "K":
    case "AH":
      return "directCosts";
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

  const lockedMap = crmFieldLocks?.[tabKey]?.lockedFields || null;
  if (lockedMap && Object.prototype.hasOwnProperty.call(lockedMap, fieldKey)) {
    return Boolean(lockedMap[fieldKey]);
  }
  return true;
}
