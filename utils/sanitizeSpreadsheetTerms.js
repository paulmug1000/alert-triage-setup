/**
 * Pure string sanitizer extracted from `utils/helpers.js` so root shell
 * components (`ErrorBoundary.jsx`, `_app.jsx`) do not pull the full 329 KB
 * helpers/jobs/tax barrel into every page bundle.
 */

export function stripRowInfo(text) {
  if (!text || typeof text !== "string") return text || "";
  return text
    .replace(/\s*\(\s*(?:Confirmed|Pipeline|Outgoings)?\s*(?:sheet\s+|tab\s+)?rows?\s+\d+(?:\s*[-–—]\s*\d+)?(?:,\s*(?:(?:(?:exp(?:ense)?|inv(?:oice)?)\s*)?slots?\s*\d+|cells?\s+[A-Z]{1,3}\d+|cols?\s+[A-Z]{1,3}))?\s*\)/gi, "")
    .replace(/\s*\(\s*(?:(?:exp(?:ense)?|inv(?:oice)?)\s*)?slots?\s*\d+,\s*(?:Confirmed|Pipeline|Outgoings)?\s*(?:sheet\s+|tab\s+)?rows?\s+\d+\s*\)/gi, "")
    .replace(/\(\s*(?:Confirmed|Pipeline|Outgoings)?\s*(?:sheet\s+|tab\s+)?rows?\s+\d+\s*[-–—:]\s*/gi, "(")
    .replace(/\s*\(\s*(?:(?:exp(?:ense)?|inv(?:oice)?)\s*)?slots?\s*\d+\s*\)/gi, "")
    .replace(/\s*\(\s*Outgoings\s+Cells?\s+[A-Z]{1,3}\d+\s*\)/gi, "")
    .replace(/\s*\(\s*cells?\s+[A-Z]{1,3}\d+\s*\)/gi, "")
    .replace(/\s*\(\s*(?:Confirmed|Pipeline|Outgoings)?\s*(?:sheet\s+|tab\s+)?rows?\s+\d+(?:\s*[-–—]\s*\d+)?\s*\)/gi, "")
    .replace(/\(\s*(?:sheet\s+)?rows?\s+\d+,\s*/gi, "(")
    .replace(/\(\s*(?:Confirmed|Pipeline|Outgoings)?\s*(?:sheet\s+|tab\s+)?rows?\s+\d+,\s*/gi, "(")
    .replace(/\b(?:Confirmed|Pipeline|Outgoings)?\s*(?:Sheet\s+|Tab\s+)?Row\s+\d+\s*\((?:parent|child)\)\s*:?\s*/gi, "")
    .replace(/\b(?:Confirmed|Pipeline|Outgoings)?\s*(?:Sheet\s+|Tab\s+)?Row\s+\d+,\s*/gi, "")
    .replace(/\b(Confirmed|Pipeline|Outgoings)\s+(?:sheet\s+|tab\s+)?rows?\s+\d+\b/gi, "$1")
    .replace(/\bchild\s+rows?\s+\d+\b/gi, "child entry")
    .replace(/\bchild\s+rows?\b/gi, "child entries")
    .replace(/\bparent\s+rows?\b/gi, "parent job")
    .replace(/\s*-\s*(?:sheet\s+)?rows?\s+\d+:\s*/gi, ": ")
    .replace(/\b(?:sheet\s+)?rows?\s+\d+:\s*/gi, "")
    .replace(/\b(?:in|into|on|at)\s+cells?\s+[A-Z]{1,3}\d+(?:\s*,\s*[A-Z]{1,3}\d+)*\b/gi, "")
    .replace(/,\s*cells?\s+[A-Z]{1,3}\d+\b/gi, "")
    .replace(/\bcells?\s+[A-Z]{1,3}\d+\b/gi, "")
    .replace(/\(\s*\$?[A-Z]{1,3}\$?\d{1,5}\s*\)/g, "")
    .replace(/\b[Cc][Oo][Ll](?:[Uu][Mm][Nn])?[Ss]?\s+[A-Z]{1,3}\b/g, "")
    .replace(/\b(?:in|into|on|at)\s+(?:(?:exp(?:ense)?|inv(?:oice)?)\s*)?slots?\s*\d+\b/gi, "")
    .replace(/\b(?:in|into|on|at)\s+(?:sheet\s+)?rows?\s+\d+\b/gi, "")
    .replace(/\s*-\s*(?:sheet\s+)?rows?\s+\d+\b/gi, "")
    .replace(/\b(?:sheet\s+)?rows?\s+\d+\b/gi, "this entry")
    .replace(/\b(?:(?:exp(?:ense)?|inv(?:oice)?)\s*)?slots?\s*\d+\b/gi, "")
    .replace(/\bslot\s+amount\b/gi, "expected amount")
    .replace(/\b(?:invoice|expense)\s+slots?\b/gi, "entry")
    .replace(/\bslots?\b/gi, "entries")
    .replace(/\bmulti-row\b/gi, "recurring")
    .replace(/\bnew\s+row\b/gi, "new entry")
    .replace(/\bempty\s+slots?\b/gi, "unbilled entries")
    .replace(/Mismatched rows:/gi, "Mismatched entries:")
    .replace(/\bConfirmed\s+(?:tab|sheet)\b/gi, "Confirmed jobs")
    .replace(/\bPipeline\s+(?:tab|sheet)\b/gi, "Pipeline jobs")
    .replace(/\bOutgoings\s+(?:tab|sheet)\b/gi, "Outgoings")
    .replace(/\bBudget\s+(?:tab|sheet)\b/gi, "Budget")
    .replace(/\bNBtoFind\s+(?:tab|sheet)\b/gi, "NB to Find")
    .replace(/\bPerformance\s+(?:tab|sheet)\b/gi, "Performance")
    .replace(/\bDashboard\s+(?:tab|sheet)\b/gi, "Dashboard")
    .replace(/\bCash\s+(?:tab|sheet)\b/gi, "Cashflow")
    .replace(/\b(?:in|on)\s+the\s+(?:live\s+)?(?:client\s+|master\s+)?(?:spreadsheet|sheet)\b/gi, "in Pulse")
    .replace(/\bfrom\s+the\s+(?:live\s+)?(?:client\s+|master\s+)?(?:spreadsheet|sheet)\b/gi, "from Pulse")
    .replace(/\b(?:in|on)\s+(?:the\s+)?sheet\b/gi, "in Pulse")
    .replace(/\b(?:client|master)\s+(?:spreadsheet|sheet)\b/gi, "Pulse")
    .replace(/\bspreadsheet\b/gi, "Pulse")
    .replace(/\s*-\s*-\s*/g, " - ")
    .replace(/\s*,\s*,/g, ",")
    .replace(/,\s*-\s*/g, " - ")
    .replace(/\b(?:on|in|at)\s*$/gi, "")
    .replace(/\b(?:on|in|at)\s+([.,;:!?])/gi, "$1")
    .replace(/\s{2,}/g, " ")
    .replace(/\s+([.,;:!?])/g, "$1")
    .replace(/\(\s*\)/g, "")
    .trim();
}

export function cleanUserFacingText(text) {
  return stripRowInfo(text);
}

/**
 * Sanitizes any internal spreadsheet/tab/cell terminology from dynamic text before displaying to non-admin users (Rule 13).
 */
export function sanitizeSpreadsheetTerms(text) {
  if (!text || typeof text !== "string") return text || "";
  return stripRowInfo(text)
    .replace(/[a-zA-Z0-9._%+-]+@[a-zA-Z0-9.-]+\.iam\.gserviceaccount\.com/gi, "system service")
    .replace(/\blinked\s+Google\s+Sheets?\s+cells?\b/gi, "linked data source")
    .replace(/\bGoogle\s+Sheets?\s+cells?\b/gi, "linked data source")
    .replace(/\bMaster\s+Sheet\s+bridge\b/gi, "Pulse data sync")
    .replace(/\bstatic\s+(?:spreadsheet|sheet|workbook)s?\b/gi, "cloud snapshot")
    .replace(/\b(?:Master|Client|Recon|Backup)\s+(?:spreadsheet|sheet|workbook|tab)s?\b/gi, "Pulse")
    .replace(/\b(?:Confirmed|Pipeline|Outgoings|Salaries|Performance|Dashboard|Budget|Cash|Delivered|Monthly|Calcs|ErrorCheck|Recon|Taxes|Setup|Tools|Alerts)\s+(?:tab|sheet)s?\b/gi, (m) =>
      m.replace(/\s+(?:tab|sheet)s?$/i, "")
    )
    .replace(/\bNBtoFind(?:\s+(?:tab|sheet))?\b/gi, "NB to Find")
    .replace(/\bStarterPL(?:\s+(?:tab|sheet))?\b/gi, "Opening P&L")
    .replace(/\b(?:KeyInfo|PLComp|InvComp|DirComp|CRMComp|TimeComp|DataFromCRM|CRMList|DataChgAlert|AutoUpdates|OutgNotes|ConfCalcs|PipeCalcs|AppData|PLAdds|Year0Data|GPbyPL|RevenueConf|RevenuePipe|InvoicesSent|CashIncomingConf|CashIncomingPipe|ContrPayments|DataFromTime|ProjectsFromTime|InvFromApp|InvAppList|InvDashList|JnlsFromApp|JnlAppList|DirDashList|PLFromApp|Year0PLFromApp|RevComp|MgmtRep|StarterInv|GasExecLogs|AutoLog|AlertMemory|SweepSchedule|RepControl|ChartRefs)(?:!\$?[A-Za-z]{1,3}\$?\d+(?::\$?[A-Za-z]{1,3}\$?\d*)?)?\b/gi, "Pulse configuration")
    .replace(/\b(?:master_sheet_grids|pulse_client_tab_blueprints|pulse_master_sync_configs|pulse_recon_configs|pulse_financial_configs)\b/g, "Pulse data store")
    .replace(/\bGoogle\s+Sheets?\b/gi, "linked data source")
    .replace(/\bGoogle\s+Apps\s+Script\b/gi, "Pulse automation")
    .replace(/\bdatabase\s+migration\s*\(\d+\)/gi, "system update")
    .replace(/\s*\(\s*00\d{2}\s*\)/g, "")
    .replace(/!\$?[A-Za-z]{1,3}\$?\d+(?::\$?[A-Za-z]{1,3}\$?\d*)?/g, "")
    .replace(/\bStale UNRECON-GAP expense(?:s)?\b/gi, "Stale placeholder expenses")
    .replace(/\bUNRECON-GAP\b/gi, "unreconciled balance")
    .replace(/\bIMPORTRANGE\b/gi, "data link")
    .replace(/\b(?:spreadsheet|workbook)s?\b/gi, "Pulse")
    .replace(/\s{2,}/g, " ")
    .trim();
}

const RAW_CLIENT_CACHE_KEYS = [
  "clientSheetId",
  "masterSheetId",
  "reconSheetId",
  "reconSheetUrl",
  "scriptId",
  "webAppUrl",
];

/**
 * Clones a client record and removes raw sheet IDs/script URLs for non-admin sessions.
 */
export function stripRawSheetFieldsFromClient(client) {
  if (!client || typeof client !== "object") return client;
  const clean = { ...client };
  for (const key of RAW_CLIENT_CACHE_KEYS) delete clean[key];
  return clean;
}
