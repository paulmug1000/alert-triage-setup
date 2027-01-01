export const MASTER_SHEET_SETTING_NOTES = {
  // ── 1. MAIN SETTINGS ────────────────────────────────────────────────────────
  "main.pulseStartDate": [
    {
      source: "KeyInfo!B2",
      text: "Master sheet setting cell for the Pulse financial year start date."
    }
  ],
  "main.primaryCurrency": [
    {
      source: "KeyInfo!B17",
      text: "Master sheet setting cell."
    }
  ],
  "main.vatQuarters": [
    {
      source: "KeyInfo!B6",
      text: "Master sheet setting cell."
    }
  ],
  "main.vatPaymentScheme": [
    {
      source: "KeyInfo!B8",
      text: "Master sheet setting cell."
    },
    {
      source: "Calcs!X1",
      text: "Calcs!X (Accrual Output VAT on Invoices for the Month)\nSums Invoice 1 VAT (ConfCalcs!GE) for all rows where the invoice sent month (ConfCalcs!GF to GG) matches this calendar month. Because GG is locked to the invoice issue month, this records output VAT in the exact month the invoice was raised."
    }
  ],
  "main.vatRate": [
    {
      source: "KeyInfo!B9",
      text: "Stores the default standard VAT rate (for example, 20%) used for tax/VAT estimates and configuration."
    }
  ],
  "main.payeCycle": [
    {
      source: "KeyInfo!B12",
      text: "Master sheet setting cell."
    }
  ],
  "main.employmentAllowanceEligible": [
    {
      source: "KeyInfo!B18",
      text: "Master sheet setting cell."
    }
  ],
  "main.employmentAllowanceAmount": [
    {
      source: "KeyInfo!B19",
      text: "Master sheet setting cell."
    }
  ],
  "main.contractorsHandling": [
    {
      source: "KeyInfo!B20",
      text: "Controls how contractor payments flow into Cashflow. \"Notes metadata\" uses transaction pay dates stored in Outgoings notes (rows 243 / 247, default); \"Cell values\" uses the monthly Outgoings cell values directly (rows 242 / 246)."
    }
  ],
  "main.useGrossProfitMethod": [
    {
      source: "KeyInfo!B16",
      text: "Controls whether delivery salaries, direct costs, and delivery expenses are split into Cost of Sales (\"Yes\") or rolled into Overheads (\"No\") across Performance, Budget, Starter P&L, Year 0, and Outgoings."
    }
  ],
  "main.revenueSpreadMethod": [
    {
      source: "KeyInfo!D15",
      text: "Controls how project revenue is spread across active months (\"EvenByMonth\", \"EvenByDay\", or \"EvenByDayFlatMonths\"). In legacy spreadsheets, only \"EvenByMonth\" was enabled due to Calcs tab speed constraints."
    }
  ],
  "main.unevenSplit": [
    {
      source: "KeyInfo!D16",
      text: "Enables or disables custom [SPLIT] uneven monthly revenue allocations on Confirmed and Pipeline jobs."
    }
  ],
  "main.hoursPerWorkday": [
    {
      source: "KeyInfo!B22",
      text: "Standard working hours per day (7, 7.5, or 8) used in time tracking and capacity calculations."
    }
  ],
  "main.externalSheetLinking": [
    {
      source: "KeyInfo!I3",
      text: "Master sheet setting cell."
    }
  ],
  "main.revenueFocus": [
    {
      source: "KeyInfo!B15",
      text: "Master sheet setting cell."
    },
    {
      source: "KeyInfo!C9",
      text: "Direct costs in the Confirmed tab CANNOT be treated as \"contractors\" when in Income mode. If this combination is selected, cell D9 will show a \"NOT ALLOWED\" warning."
    },
    {
      source: "Performance!A7",
      text: "In INCOME focus, client only inputs a single income figure per month in the \"NBtoFind\" tab. This is then captured here (in revenue line) but with zero pass-through costs, meaning the \"new business to find - income\" row is the same as the revenue figure."
    },
    {
      source: "Year0Data!A3",
      text: "This section will show REVENUE captured in the accounting app for Year Zero, regardless of whether there is an income or a revenue focus in this sheet"
    }
  ],
  "main.useDirectContractorCosts": [
    {
      source: "KeyInfo!D8",
      text: "Master sheet setting cell."
    }
  ],
  "main.useDirectPassthroughCosts": [
    {
      source: "KeyInfo!D11",
      text: "Master sheet setting cell."
    }
  ],
  "jobs.jobCostingPct": [
    {
      source: "KeyInfo!D12",
      text: "Master sheet setting cell."
    }
  ],
  "main.directCostsMode": [
    {
      source: "KeyInfo!D8",
      text: "Master sheet setting cell."
    },
    {
      source: "KeyInfo!C8",
      text: "Determines whether the direct costs column in the Confirmed tab is treated as \"Contractors\" or \"Pass-through costs\".\nManually managed expenses for either category is determined in column AS of this tab."
    },
    {
      source: "KeyInfo!C9",
      text: "Direct costs in the Confirmed tab CANNOT be treated as \"contractors\" when in Income mode. If this combination is selected, cell D9 will show a \"NOT ALLOWED\" warning."
    }
  ],
  "main.taxPaymentMethod": [
    {
      source: "KeyInfo!B10",
      text: "Master sheet setting cell."
    },
    {
      source: "Cash!B21",
      text: "If transfers, insert amount related to previous month"
    }
  ],
  "main.currencySymbol": [
    {
      source: "KeyInfo!D4",
      text: "Used by the applyGlobalCurrencyFormat function (in the client sheet) to format the ranges contained in cell D6 with the currency unit selected in this drop-down, AND used by the Pulse app to correctly format all areas of the app with the currency unit selected in this drop-down."
    },
    {
      source: "KeyInfo!D6",
      text: "Run function applyGlobalCurrencyFormat from the CLIENT sheet, to update all ranges contained in this cell to the correct currency."
    }
  ],
  "main.thousandsSeparator": [
    {
      source: "KeyInfo!D5",
      text: "This is only used within the Pulse app to format everything with the correct separator. To make the change within the spreadsheets, the locale needs to be changed within settings - but this will ALSO change how dates are formatted (i.e. using the foreign language month names) and so is best avoided."
    }
  ],
  "main.invoiceMethod": [
    {
      source: "KeyInfo!F8",
      text: "Legacy KeyInfo!F8 setting (\"Lines\" ingestion mode retired in Migration 0069). All clients ingest canonical whole documents (\"Whole\", one row per invoice or credit note) while automatically inspecting individual line_items and accounting_line_ids for line-level matching, multi-job auto-splitting, and credit-adjusted retainer matching."
    }
  ],
  "main.profitSharePercent": [
    {
      source: "KeyInfo!F11",
      text: "Master sheet setting cell."
    },
    {
      source: "Outgoings!G237",
      text: "Calculating pre-profit share operating profit based ONLY ON CONFIRMED WORK:\n\n(\nTotal revenue / income\nminus\nDirect costs\nminus\nOther expenses - delivery\nminus\nOther expenses - non-delivery\nminus\nSalaries - delivery\nminus\nSalaries - non-delivery\nminus\n** Contractors - delivery  (excluding \nminus\n** Contractors - non delivery\nminus\nDividends - total\nminus\n** Contractors - CONFIRMED ONLY MAKING UP COS (i.e. row 245)\n\n)\n\nMULTIPLIED BY\n\nProfit share % (KeyInfo cell F11)"
    },
    {
      source: "Outgoings!G233",
      text: "Calculating pre-profit share operating profit:\n\nTotal revenue / income\nminus\nDirect costs\nminus\nOther expenses - delivery\nminus\nOther expenses - non-delivery\nminus\nSalaries - delivery\nminus\nSalaries - non-delivery\n\nminus\n\nContractors - delivery\n\nminus\n\nContractors - non delivery\n\nminus\n\nDividends - total"
    }
  ],
  "main.profitShareAccrual": [
    {
      source: "KeyInfo!F12",
      text: "Master sheet setting cell."
    },
    {
      source: "Outgoings!G120",
      text: "13-Mar-26: Includes profit share accrual in here, which won't be included in monthly cashflow (only when profit share scheme is due to pay out)"
    }
  ],
  "main.profitSharePayment": [
    {
      source: "KeyInfo!F13",
      text: "Master sheet setting cell."
    },
    {
      source: "Cash!A8",
      text: "Includes any profit share payments due - see Outgoings row 8"
    },
    {
      source: "Cash!B8",
      text: "13-Mar: Determine any profit-share payments from previous financial year that will be paid during first FY of dashboard"
    }
  ],
  "main.standardChargeOutRate": [
    {
      source: "KeyInfo!D12",
      text: "Master sheet setting cell."
    }
  ],
  "main.contractorDayRate": [
    {
      source: "KeyInfo!D13",
      text: "Master sheet setting cell."
    }
  ],
  "accounting.rechargedExpenses": [
    {
      source: "KeyInfo!D21",
      text: "Master sheet setting cell."
    },
    {
      source: "Outgoings!E225:E226",
      text: "Controls Outgoings!E226 (=IF(KeyInfo!$D$21=\"\", 1, KeyInfo!$D$21)) and Outgoings!E225 (=E226). Set to 100% (1) when pass-through recharged expenses are coded to Cost of Sales in accounting software, or 0% (0) when they sit inside Overhead expense categories."
    }
  ],
  "KeyInfo!D21": [
    {
      source: "KeyInfo!D21",
      text: "Master sheet setting cell."
    },
    {
      source: "Outgoings!E225:E226",
      text: "Controls Outgoings!E226 (=IF(KeyInfo!$D$21=\"\", 1, KeyInfo!$D$21)) and Outgoings!E225 (=E226). Set to 100% (1) when pass-through recharged expenses are coded to Cost of Sales in accounting software, or 0% (0) when they sit inside Overhead expense categories."
    }
  ],
  "main.jobTableStyle": [
    {
      source: "KeyInfo!D11",
      text: "Chooses the job table setup style - \"JobCosting\" is the BTB approach of having contractor costs determined by the amounts configured below - i.e. standard charge-out rates and a standard contractor day rate."
    }
  ],
  "main.accountingTool": [
    {
      source: "KeyInfo!Q4",
      text: "Master sheet setting cell."
    }
  ],
  "main.crmInUse": [
    {
      source: "KeyInfo!Q8",
      text: "If \"None\" is selected here, the CRM automation sequence will still run (based on the frequency setting in DataChgAlert), but without importing data from an external tool."
    }
  ],
  "main.crmDrives": [
    {
      source: "KeyInfo!Q9",
      text: "Master sheet setting cell."
    },
    {
      source: "DataChgAlert!F71",
      text: "Change these [Confirmed: CRM compare PMA alerts] to \"Ignore\" if CRM is NOT managing pipeline"
    },
    {
      source: "DataChgAlert!D82",
      text: "Select \"Yes\" here [Pipeline mode - add jobs to Conf? (B82)] to have approved jobs added to the Confirmed tab, even if in CRM pipeline only mode"
    }
  ],
  "main.googleSheetUrl": [
    {
      source: "KeyInfo!X11",
      text: "Master sheet setting cell for the external Google Sheet CRM URL."
    }
  ],
  "main.googleSheetTab": [
    {
      source: "KeyInfo!X12",
      text: "Master sheet setting cell for the external Google Sheet CRM tab name."
    }
  ],
  "main.googleSheetKeyHeaders": [
    {
      source: "KeyInfo!X13",
      text: "Master sheet setting cell for Google Sheet CRM key headers."
    },
    {
      source: "KeyInfo!W41",
      text: "Comma-separated column headers (Client, Job, Revenue, Start date, End date, Likelihood) used to match rows; requires an exact Client and Job match plus two of the remaining four."
    }
  ],
  "main.googleSheetHeaderRow": [
    {
      source: "KeyInfo!X14",
      text: "Master sheet setting cell for the external Google Sheet CRM header row number."
    }
  ],
  "main.clickUpListId": [
    {
      source: "KeyInfo!X16",
      text: "Master sheet setting cell."
    }
  ],
  "main.clickUpViewId": [
    {
      source: "KeyInfo!X17",
      text: "Master sheet setting cell."
    }
  ],
  "main.mondayBoardId": [
    {
      source: "KeyInfo!X24",
      text: "Master sheet setting cell."
    }
  ],
  "main.keyHeaders": [
    {
      source: "KeyInfo!X41",
      text: "Master sheet setting cell for Excel key headers (Google Sheet CRM uses KeyInfo!X13)."
    },
    {
      source: "KeyInfo!W41",
      text: "Excel Key Headers\n\nThis cell should contain the headers for the following columns, separated by columns (in this order!):\nClient\nJob\nRevenue\nStart date\nEnd date\nLikelihood\n\nFor a match, the automation requires an EXACT client and job match, plus TWO of the remaining FOUR."
    }
  ],
  "main.excelAzureAuth": [
    {
      source: "KeyInfo!X33:X35",
      text: "Master sheet setting cells: Azure tenant ID (KeyInfo!X33), Azure client ID (KeyInfo!X34), Azure client secret (KeyInfo!X35)."
    },
    {
      source: "KeyInfo!W33",
      text: "Configure Tenant ID, Client ID, and Client Secret via the Excel integration setup in PMA Integrations / Settings (see EXCEL PIPELINE AZURE SETUP). Drive ID and File ID can be linked directly through Microsoft OAuth or retrieved via Microsoft Graph Explorer."
    }
  ],
  "main.excelDriveAndFileId": [
    {
      source: "KeyInfo!X36:X37",
      text: "Master sheet setting cells: Drive ID (KeyInfo!X36), File ID (KeyInfo!X37)."
    },
    {
      source: "KeyInfo!W36",
      text: "Link the Excel file via PMA Integrations / Settings (Microsoft OAuth) to populate Drive ID and File ID automatically.\n\nManual fallback:\n\nStep 1: Generate the API URL in your Browser\nOpen a new tab in your web browser (Chrome, Edge, Firefox, etc.), press F12 to open Developer Tools, click Console, and run:\n\nconst url = \"    INSERT URL OF FILE      \";\nconst encoded = \"u!\" + btoa(url).replace(/=/g, '').replace(/\\//g, '_').replace(/\\+/g, '-');\nconsole.log(\"https://graph.microsoft.com/v1.0/shares/\" + encoded + \"/driveItem\");\n\nStep 2: Fetch the IDs using Microsoft Graph Explorer\nSign in to Microsoft Graph Explorer with your Microsoft/SharePoint account, set HTTP method to GET, paste the printed URL, and click Run query.\n\nStep 3: Read your IDs\nIn the JSON response:\n- \"id\": \"...\" is your File ID.\n- \"parentReference.driveId\": \"...\" is your Drive ID."
    }
  ],
  "main.excelWorksheetName": [
    {
      source: "KeyInfo!X38",
      text: "Master sheet setting cell."
    }
  ],
  "main.excelRange": [
    {
      source: "KeyInfo!X39",
      text: "Master sheet setting cell."
    }
  ],
  "main.excelColumnRow": [
    {
      source: "KeyInfo!X40",
      text: "Master sheet setting cell."
    }
  ],
  "main.invFrequency": [
    {
      source: "DataChgAlert!Y2",
      text: "Master sheet setting cell."
    }
  ],
  "main.crmFrequency": [
    {
      source: "DataChgAlert!Y3",
      text: "Master sheet setting cell."
    },
    {
      source: "KeyInfo!Q8",
      text: "If \"None\" is selected here [CRM in use], the CRM automation sequence will still run (based on the frequency setting in DataChgAlert), but without importing data from an external tool."
    }
  ],
  "main.expensesFrequency": [
    {
      source: "DataChgAlert!Y4",
      text: "Master sheet setting cell."
    },
    {
      source: "DataChgAlert!X4",
      text: "Not currently used"
    }
  ],

  // ── 2. CUSTOMISATION ────────────────────────────────────────────────────────
  "customisation.makingUpCos": [
    {
      source: "Client Outgoings!A112",
      text: "Adjust this percentage to add a \"Making up CoS\" row and amounts"
    },
    {
      source: "Client Outgoings!D112",
      text: "If the word \"ZERO\" is entered into any month column, that column's \"making up CoS\" row will be hard coded to zero regardless of the actual outcome of the calculation."
    },
    {
      source: "Budget!B142",
      text: "Enter the desired Cost of Sale (NOT required gross profit) for the calculations from column G onwards"
    },
    {
      source: "Budget!G142",
      text: "This formula calculates an amount to make total CoS 50% (i.e. on top of delivery salaries and delivery dividends in lieu of salaries and direct costs (if revenue focus)"
    },
    {
      source: "Outgoings!G245",
      text: "This row calculates the \"making up COS\" based ONLY on confirmed work (whereas the row at the very bottom of the Contractors section above calculates it based on confirmed + pipeline + nb to find)\n\nIf revenue for the month * AO111 %\nMinus dashboard AO13 and AO14 \nMinus AO6 (delivery salaries)\nMinus delivery contractors (excluding the “making up figure)\nMinus delivery dividends\nMinus profit share (see below)\nIs less than zero, insert zero.\nOtherwise, insert the value of the \"if\" calculation.\n\n---\nOne section in here does this:\n\nCalculating pre-profit share operating profit based ONLY ON CONFIRMED WORK:\n\n(Confirmed-only revenue / income\n x\nMaking up CoS %)\n\nminus\n\nDirect costs\nminus\nOther expenses - delivery (DEDUCTING BOTH ROWS 13 AND 14 EVEN IF IN INCOME MODE, AS ROW 14 WILL JUST BE BLANK IN THAT CASE - SO REMOVES THE NEED FOR AN IF STATEMENT)\n\nminus\n\nSalaries - delivery\n\nminus\n\n** Contractors - delivery  (excluding the existing \"making up CoS row\" which includes confirmed AND pipeline)\n\nminus\n\nDividends - delivery only\n\nminus\n\nProfit share - confirmed only (i.e. row 237) & delivery only (multiplying row 237 by proportion of salaries that are delivery)"
    }
  ],

  "customisation.kpiColouring": [
    {
      source: "KeyInfo!A120:B140",
      text: "Master sheet KPI threshold cells:\nGross profit: Green above KeyInfo!B123, Orange above / red below KeyInfo!B124\nOverheads: Red above KeyInfo!B128, Orange below / green above KeyInfo!B129\nOperating profit: Green above KeyInfo!B133, Orange above / red below KeyInfo!B134\nStaff costs ratio: Red above KeyInfo!B138, Orange above KeyInfo!B139, Green above / orange below KeyInfo!B140"
    }
  ],
  "customisation.kpi.grossProfit": [
    {
      source: "KeyInfo!B123:B124",
      text: "Green is above: KeyInfo!B123. Orange is above / red below: KeyInfo!B124."
    }
  ],
  "customisation.kpi.overheads": [
    {
      source: "KeyInfo!B128:B129",
      text: "Red is above: KeyInfo!B128. Orange below, green above: KeyInfo!B129."
    }
  ],
  "customisation.kpi.operatingProfit": [
    {
      source: "KeyInfo!B133:B134",
      text: "Green is above: KeyInfo!B133. Orange above, red below: KeyInfo!B134."
    }
  ],
  "customisation.kpi.staffCostsRatio": [
    {
      source: "KeyInfo!B138:B140",
      text: "Red is above: KeyInfo!B138. Orange is above: KeyInfo!B139. Green above, orange below: KeyInfo!B140."
    }
  ],

  // ── 3. ACCOUNTING ───────────────────────────────────────────────────────────
  "accounting.cashBankAccounts": [
    {
      source: "KeyInfo!H12:I21",
      text: "Master sheet range: bank account names in KeyInfo!H12:H21 (rows 12–21, max 10); accounting tool IDs in KeyInfo!I12:I21."
    },
    {
      source: "KeyInfo!H11",
      text: "List the bank accounts that make up the cash balance we want to track on the Cash tab.\nThese names will be used by the Triage System as part of its \"closing cash balance\" functionality.\n\nNote: At this stage the names do NOT have to exactly match what's in Xero / QB"
    }
  ],
  "accounting.nonCashBankAccounts": [
    {
      source: "KeyInfo!H23:I28",
      text: "Master sheet range: non-cash bank account names in KeyInfo!H23:H28 (rows 23–28, max 6); accounting tool IDs in KeyInfo!I23:I28."
    }
  ],
  "accounting.invoiceNumberFormatting": [
    {
      source: "InvAppList!F1",
      text: "Display rule stored in automation_config.invoiceNumberFormatting (InvAppList!F1 kept at Full)."
    },
    {
      source: "InvAppList!N4",
      text: "Formula forces the string to text, even if (for QB imports with line items) the resulting output (eg 2001-1) might be initially interpreted as a date."
    }
  ],
  "accounting.manualCategoryTracking": [
    {
      source: "KeyInfo!AT4:AT40",
      text: "Master sheet range: Contractors in KeyInfo!AT4:AT22; Other pass-through in KeyInfo!AT24:AT40."
    },
    {
      source: "KeyInfo!AW1",
      text: "Use the \"Fetch updated chart of accounts\" button in PMA Settings to refresh this list natively from the accounting integration."
    },
    {
      source: "KeyInfo!C8",
      text: "Determines whether the direct costs column in the Confirmed tab is treated as \"Contractors\" or \"Pass-through costs\".\nManually managed expenses for either category is determined in column AS of this tab."
    }
  ],
  "accounting.manualContractors": [
    {
      source: "KeyInfo!AT4:AT22",
      text: "Master sheet range for manual contractor tracking categories."
    }
  ],
  "accounting.manualPassthrough": [
    {
      source: "KeyInfo!AT24:AT40",
      text: "Master sheet range for manual other pass-through tracking categories."
    }
  ],
  "accounting.categoryMappingRules": [
    {
      source: "KeyInfo!BA2:BA180",
      text: "Master sheet P&L category mapping ranges:\nRevenue: KeyInfo!BA2:BA17\nCoS staff costs: KeyInfo!BA19:BA28\nNon-CoS staff costs: KeyInfo!BA35:BA43\nCorporation tax: KeyInfo!BA50:BA52\nDepreciation: KeyInfo!BA54:BA56\nOther costs of sale: KeyInfo!BA59:BA78\nNon-operating income: KeyInfo!BA81:BA93\nNon-operating expenses: KeyInfo!BA101:BA110\nIgnore / exclude: KeyInfo!BA128:BA180\nCategories remaining: KeyInfo!BG2:BG"
    },
    {
      source: "KeyInfo!BA1",
      text: "This mapping is used for the Year 0 and Starter P&L tabs.\n\nIt's not currently used for the PLComp tab, but could be extended to that in future (but that tab would need to be rebuilt)."
    },
    {
      source: "KeyInfo!BE2",
      text: "Collects all categories from P&L pull and Year 0 pull"
    }
  ],
  "accounting.plRevenue": [
    {
      source: "KeyInfo!BA2:BA17",
      text: "Master sheet range for Revenue P&L categories."
    }
  ],
  "accounting.cosStaffCosts": [
    {
      source: "KeyInfo!BA19:BA28",
      text: "Master sheet range for CoS staff costs P&L categories."
    },
    {
      source: "PLComp!B2",
      text: "This list is pulled from the master setup on the KeyInfo tab, column BA."
    }
  ],
  "accounting.nonCosStaffCosts": [
    {
      source: "KeyInfo!BA35:BA43",
      text: "Master sheet range for Non-CoS staff costs P&L categories."
    }
  ],
  "accounting.corporationTax": [
    {
      source: "KeyInfo!BA50:BA52",
      text: "Master sheet range for Corporation tax P&L categories."
    }
  ],
  "accounting.depreciation": [
    {
      source: "KeyInfo!BA54:BA56",
      text: "Master sheet range for Depreciation P&L categories."
    },
    {
      source: "Outgoings!A250",
      text: "Excludes depreciation expense"
    }
  ],
  "accounting.otherCostOfSale": [
    {
      source: "KeyInfo!BA59:BA78",
      text: "Master sheet range for Other costs of sale P&L categories."
    }
  ],
  "accounting.nonOperatingIncome": [
    {
      source: "KeyInfo!BA81:BA93",
      text: "Master sheet range for Non-operating income P&L categories."
    }
  ],
  "accounting.nonOperatingExpenses": [
    {
      source: "KeyInfo!BA101:BA110",
      text: "Master sheet range for Non-operating expenses P&L categories."
    }
  ],
  "accounting.ignoreCategories": [
    {
      source: "KeyInfo!BA128:BA180",
      text: "Master sheet range for ignored / excluded P&L categories."
    }
  ],
  "accounting.remainingCategories": [
    {
      source: "KeyInfo!BG2:BG",
      text: "Master sheet range listing unmapped P&L categories treated as non-delivery expenses."
    }
  ],

  // ── 4. CRM ──────────────────────────────────────────────────────────────────
  "crm.pullCrmData": [
    {
      source: "DataFromCRM!A1:ZZ",
      text: "Master sheet tab holding raw pulled CRM headers and deal rows."
    }
  ],
  "crm.fieldMappings": [
    {
      source: "CRMList!AB2:AN3 · CRMList!A2:M3",
      text: "Selected CRM headers in CRMList!AB2:AN3; mapped output columns & transformation rules in CRMList!A2:M3.\nColumn mapping (Output / Raw CRM):\nClient: A / AB\nJob: B / AC\nProject code: C / AD\nRevenue: D / AE\nDirect costs: E / AF (Direct contractor costs: K / AF; Direct pass-through costs: Q / AF)\nStart date: F / AG\nEnd date: G / AH\nLikelihood: H / AI\nStatus: I / AJ\nProject / retainer: J / AK\nLead source: K / AL\nDate added to pipeline: L / AM\nProduct line: M / AN"
    }
  ],
  "crm.field.startDate": [
    {
      source: "CRMList!F2 / AG2",
      text: "Start date transformation rule (F2) and mapped CRM header (AG2)."
    },
    {
      source: "KeyInfo!N32",
      text: "Use this column [Start date rule in CRM status mapping] to choose the \"assumed start date\" (i.e. number of months into the future) when \"Actual or by Status\" is chosen in CRMList F2"
    }
  ],
  "crm.field.endDate": [
    {
      source: "CRMList!G2 / AH2",
      text: "End date output column G / mapped CRM header column AH."
    },
    {
      source: "CRMList!G2",
      text: "If \"End date\" column AH contains a \"number of months\" project length rather than an end date, choose \"Months\". If it's a date, choose \"Actual\". If retainer end dates are left blank, choose \"AddRetEnd\" to include a fictional end date."
    }
  ],
  "crm.field.likelihood": [
    {
      source: "CRMList!H2 / AI2",
      text: "Likelihood output column H / mapped CRM header column AI."
    },
    {
      source: "CRMList!H2",
      text: "Actual - whatever is in column AI\n\nDivide by 100 - whatever is in column AI divided by 100\n\nMapped - takes whatever is in column AI (NOTE THIS IS THE LIKELIHOOD COLUMN - SO IT WILL NEED TO BE SET TO PULL EG A STATUS) and maps it to a percentage based on KeyInfo L32:N75\n\nActualOrMappedByStatus - uses value in column AI if present, or maps value in column AJ (NOTE THIS IS THE STATUS COLUMN) using the same KeyInfo cells as previous option."
    }
  ],
  "crm.field.projectRetainer": [
    {
      source: "CRMList!J2 / AK2",
      text: "Project / retainer output column J / mapped CRM header column AK."
    },
    {
      source: "CRMList!J2",
      text: "Options self-explanatory.\n\nCRM Convert options: Find close matches for Project and Retainer, and convert them to the correct terms."
    }
  ],
  "crm.jobDefinitions": [
    {
      source: "CRMList!DD2, DF2, DH2, EE2",
      text: "Confirmed definition rules: Likelihood criteria (CRMList!DD2), Status includes (CRMList!DF2), Logic operator (CRMList!DH2); Confirmed output range CRMList!CZ4:DL.\nPipeline additional status exclusions: CRMList!EE2; Pipeline output range CRMList!DU4:EG."
    }
  ],
  "crm.def.confirmedCard": [
    {
      source: "CRMList!CZ4:DL",
      text: "Confirmed deals output range (rules in CRMList!DD2, DF2, DH2)."
    }
  ],
  "crm.def.confirmedLikelihood": [
    {
      source: "CRMList!DD2",
      text: "Master sheet setting cell for Confirmed likelihood criteria."
    }
  ],
  "crm.def.confirmedOperator": [
    {
      source: "CRMList!DH2",
      text: "If DF2 is left blank, this must be set to \"And\" to avoid EVERYTHING being considered \"Confirmed\" !!"
    }
  ],
  "crm.def.confirmedStatus": [
    {
      source: "CRMList!DF2",
      text: "This can be a comma-separated list of statuses to INCLUDE"
    }
  ],
  "crm.def.pipelineCard": [
    {
      source: "CRMList!DU4:EG",
      text: "Pipeline deals output range."
    },
    {
      source: "CRMList!DY2",
      text: "These cells are auto-populated based on the definition of Confirmed (to the left), to ensure that the two lists are always mutually exclusive.\nAdditional status exclusions can be added to cell EE2"
    },
    {
      source: "CRMList!EC2",
      text: "This needs to always be set to \"And\", even if DH2 is set to \"Or\"."
    }
  ],
  "crm.def.pipelineExcludedStatuses": [
    {
      source: "CRMList!EE2",
      text: "Optional additional statuses to exclude from the \"Pipeline\" view (eg to restrict pipeline to the more likely statuses)"
    }
  ],
  "crm.statusMapping": [
    {
      source: "KeyInfo!L32:N75",
      text: "Master sheet range: CRM status names in KeyInfo!L32:L75, Likelihood % in KeyInfo!M32:M75, Start date rules in KeyInfo!N32:N75."
    }
  ],
  "crm.statusTable.likelihood": [
    {
      source: "KeyInfo!M32",
      text: "Insert a % likelihood to assign to any CRM pipeline jobs that have the corresponding status in column L"
    }
  ],
  "crm.statusTable.startDateRule": [
    {
      source: "KeyInfo!N32",
      text: "Use this column to choose the \"assumed start date\" (i.e. number of months into the future) when \"Actual or by Status\" is chosen in CRMList F2"
    }
  ],

  // ── 5. JOBS ─────────────────────────────────────────────────────────────────
  "jobs.dateAdjustment": [
    {
      source: "KeyInfo!F15:F19, KeyInfo!D18",
      text: "Master sheet cells: Project start (F15), Project end (F16), Retainer dates (F17), Retainer duration (F18), Move CRM dates if in past (F19), No-end-date retainer months (D18)."
    }
  ],
  "jobs.projectStartDate": [
    {
      source: "KeyInfo!F15",
      text: "Master sheet setting cell."
    },
    {
      source: "KeyInfo!E15",
      text: "Adjusted start month (ConfCalcs and PipeCalcs column EQ)\n\nProject\nUse the setting in KeyInfo F15 to determine what to do with the raw date:\n- Raw dates - use the raw date, and adjust to first day of the month\n- 5-day adjust - if raw start date is within the last five days of the month, make the adjusted start date the first day of the following month\n- 10-day adjust - same but with 10 days\n- 15-day adjust - same but with 15 days"
    }
  ],
  "jobs.projectEndDate": [
    {
      source: "KeyInfo!F16",
      text: "Master sheet setting cell."
    },
    {
      source: "KeyInfo!E16",
      text: "Adjusted project end month (ConfCalcs and PipeCalcs column ER)\n\nProject\nUse the setting in KeyInfo F16 to determine what to do with the raw date:\n- Raw dates - make the adjusted end month the last day of the month in the raw end date\n- 5-day adjust - if raw end date is within the first 5 days of a month, make the adjusted end date the last day of the previous month\n- 10-day adjust - same but within first 10 days\n- 15-day adjust - same but within first 15 days"
    },
    {
      source: "ConfCalcs!ER1",
      text: "Includes safety check so that if calculated end date is BEFORE the start date, the end date is shifted to be AFTER it."
    }
  ],
  "jobs.retainerDates": [
    {
      source: "KeyInfo!F17",
      text: "Master sheet setting cell."
    },
    {
      source: "KeyInfo!E17",
      text: "Adjusted start month (retainer) - ConfCalcs and PipeCalcs column EQ\n\nUse the setting in KeyInfo F17 to determine what to do with the raw retainer start date:\n- Raw dates - use the raw date, and adjust to first day of the month\n- 10-day min - if at least 10 days of the start month are included, count that month as part of the retainer - i.e. make the adjusted start date the first of the month - otherwise make the adjusted start date the 1st of the NEXT month\n- 15-day min - same, but at least 15 days included\n- 20-day min - same, but at least 20 days included"
    },
    {
      source: "ConfCalcs!ER1",
      text: "Retainer\nThe adjusted end date will be the adjusted start date plus the “number of months” calculated based on “retainer duration” (in column ES)\n\nIncludes safety check so that if calculated end date is BEFORE the start date, the end date is shifted to be AFTER it."
    }
  ],
  "jobs.retainerDur": [
    {
      source: "KeyInfo!F18",
      text: "Master sheet setting cell."
    },
    {
      source: "KeyInfo!E18",
      text: "Number of months (ConfCalcs and PipeCalcs column ES)\n\nProject\nBase number of months on the adjusted Start month and End month dates in columns EQ and ER.\n\nRetainer\nBase number of months on the original raw dates, taking into account the setting in KeyInfo F18 regarding what to do if the dates aren't a round number of months (eg always round up, always round down, etc etc):\n- Raw date rounding - calculate duration based on raw dates, and simply round to nearest number of months\n- Any day down bias - if duration based on raw dates is a number of months plus ANY number of days, round DOWN to the next number of months\n- 25-day down bias - if duration based on raw dates is a number of months plus 25 days or less, round DOWN to the next number of months\n- 20-day down bias - same but 20 days or less\n- 10-day up bias - if duration based on raw dates is a number of months plus 10 days or more, round UP to the next number of months\n- 5-day up bias - same but 5 days or more\n- Any day up bias - if duration based on raw dates is a number of months plus ANY number of days, round UP to the next number of months"
    },
    {
      source: "ConfCalcs!ES1",
      text: "Includes safety check so that if calculation ever ends up being zero, it becomes 1."
    }
  ],
  "jobs.moveCrmDatesIfPast": [
    {
      source: "KeyInfo!F19",
      text: "Master sheet setting cell."
    },
    {
      source: "KeyInfo!E19",
      text: "Option chosen here automatically shifts dates in the PipeCalcs tab - i.e. you do NOT need to do anything with CRMComp once option has been chosen."
    }
  ],
  "jobs.noEndDateRetainerMonths": [
    {
      source: "KeyInfo!D18",
      text: "Master sheet setting cell."
    },
    {
      source: "KeyInfo!C18",
      text: "If a retainer has no end date (i.e. stored as 31-Dec-2050), calculations of how much total revenue / income to count for a job (eg in \"Bookings\" or \"Added to pipeline\" calculations in MgmtRep tab) will be based on the number of months included in cell D18."
    }
  ],
  "jobs.productLines": [
    {
      source: "KeyInfo!B23:B37",
      text: "Master sheet range for product line names (up to 15)."
    },
    {
      source: "KeyInfo!B23",
      text: "Insert up to four product lines into these cells"
    },
    {
      source: "KeyInfo!B27",
      text: "11-Jun:\nOnly the first four PLs are currently captured in the Product Line summary of the Dashboard tab - need to add the others."
    },
    {
      source: "Calcs!IB1",
      text: "5. Calcs!IB, ID, IF, IH, IJ, IL, IN, IP (Product Lines 1–4 Monthly Breakdown)\nSubtotals monthly revenue and income by product line:\nIB & ID: Product Line 1 (PL1) Revenue & Income\nIF & IH: Product Line 2 (PL2) Revenue & Income\nIJ & IL: Product Line 3 (PL3) Revenue & Income\nIN & IP: Product Line 4 (PL4) Revenue & Income\nEach column applies the same four-stream logic as Calcs!K and Calcs!L, filtered by ConfCalcs!HU = target_pl. Because child invoice rows inherit the parent’s product line in HU, child invoice revenue is properly attributed to that specific division."
    }
  ],
  "jobs.productLineMappings": [
    {
      source: "KeyInfo!E23:F62",
      text: "Master sheet range for CRM product line mappings."
    },
    {
      source: "KeyInfo!E23",
      text: "Copy and paste initial unique values into this cell to overwrite the formula, so that product lines mappings are hard-coded.\nAny new product lines from CRM will then need to be individually mapped."
    },
    {
      source: "KeyInfo!E21",
      text: "Once initial product lines are hard coded below, this cell will list any that are missing - as a way of highlighting if there are any new ones that need to be mapped.\nNOTE: It often says \"1 missing\" even when none are missing."
    }
  ],
  "jobs.leadSources": [
    {
      source: "KeyInfo!G63:G72",
      text: "Master sheet range for client-specific lead sources."
    },
    {
      source: "KeyInfo!G63",
      text: "Insert client-specific lead sources from here"
    },
    {
      source: "KeyInfo!G72",
      text: "Cannot go any lower than this, as Calcs tab only calculates totals for lead sources up to here."
    }
  ],
  "jobs.leadSourceMappings": [
    {
      source: "KeyInfo!I32:J75",
      text: "Master sheet range for CRM lead source mappings."
    },
    {
      source: "KeyInfo!I32",
      text: "Copy and paste initial unique values into this cell to overwrite the formula, so that lead source mappings are hard-coded.\nAny new lead sources from CRM will then need to be individually mapped."
    },
    {
      source: "KeyInfo!I29",
      text: "Once initial lead sources are hard coded below, this cell will list any that are missing - as a way of highlighting if there are any new ones that need to be mapped.\nNOTE: It often says \"1 missing\" even when none are missing."
    }
  ],

  // ── 6. AUTOMATIONS ──────────────────────────────────────────────────────────
  "automation.inv.monthsToCompare": [
    {
      source: "DataChgAlert!B32",
      text: "Master sheet setting cell."
    },
    {
      source: "DataChgAlert!D32",
      text: "This is the number of months cell A2 of InvComp will be set to initially (options: 1,3,6,7,12,13)"
    }
  ],
  "automation.inv.monthsForOthers": [
    {
      source: "DataChgAlert!D33",
      text: "This is the number of months cell A2 of InvComp will be set to for reporting remaining \"non-simple\" discrepancies (options: 1,3,6,7,12,13)"
    }
  ],
  "automation.inv.handlingMethod": [
    {
      source: "DataChgAlert!D39",
      text: "Master sheet setting cell."
    }
  ],
  "automation.inv.monthTolerance": [
    {
      source: "DataChgAlert!F39",
      text: "If \"look for slot\" is selected in D39, the script will look for a matching invoice with an exact client and amount match, and an invoice date within THIS number of months."
    }
  ],
  "automation.inv.includeHalfThird": [
    {
      source: "DataChgAlert!H39",
      text: "Master sheet setting cell."
    },
    {
      source: "DataChgAlert!I39",
      text: "If \"Yes\" is selected here (and \"look for slot\"  or \"look then create\" is selected) the script will also look for invoices exactly a half and a third of the total job amount, and add details if other conditions also match. The script will also create blank invoice details in slots 2 and 3 for any amount still to be invoiced as appropriate."
    }
  ],
  "automation.inv.defaultProjectInvoicing": [
    {
      source: "DataChgAlert!B50",
      text: "Master sheet setting cell."
    },
    {
      source: "DataChgAlert!D50",
      text: "This is the default project invoicing structure. Note that \"even split\" will split revenue evenly across the months of the project."
    }
  ],
  "automation.inv.defaultRetainerInvoiceDate": [
    {
      source: "DataChgAlert!B51",
      text: "Master sheet setting cell."
    },
    {
      source: "DataChgAlert!D51",
      text: "This is the day of the month retainer invoices should be created (0 for no invoice), OR the date of the month that \"evenly split\" project invoices will be sent"
    }
  ],
  "automation.inv.defaultDaysToPay": [
    {
      source: "DataChgAlert!B52",
      text: "Master sheet setting cell."
    },
    {
      source: "DataChgAlert!D52",
      text: "This is the default payment terms - i.e. number of days to pay - for any automatically created invoices"
    }
  ],
  "automation.inv.updateDaysToPayNewMonth": [
    {
      source: "DataChgAlert!B47",
      text: "Master sheet setting cell."
    },
    {
      source: "DataChgAlert!D47",
      text: "If \"Yes\" is selected here, already-sent or part-paid invoices and received direct costs whose expected payment date is in the past will have \"days to pay\" extended so expected payment moves forward to today + the configured push days (for cashflow purposes)"
    }
  ],
  "automation.inv.stalePushDays": [
    {
      source: "Automation setting",
      text: "Number of days forward from today (default 10; set 0 to disable) to push stale unsent invoices, automatic placeholders, and overdue sent payment dates. Also controls the delay (in days) after a manual invoice date is first pushed before raising a stale unsent invoice alert in PMA."
    }
  ],
  "automation.inv.autoMatchDrafts": [
    {
      source: "Automation setting",
      text: "Controls whether draft invoices from the accounting system are matched automatically. Yes: auto-match draft invoices using standard matching rules. Exact match only: only auto-match a draft invoice when the amount matches within £5 and the job or slot is corroborated, leaving loose or uncorroborated drafts for Triage. No: never auto-match draft invoices; leave them in Triage until sent or approved."
    }
  ],
  "automation.inv.createInvoiceRowsRetainers": [
    {
      source: "DataChgAlert!B48",
      text: "Master sheet setting cell."
    },
    {
      source: "DataChgAlert!D48",
      text: "If \"Yes\" is selected here, the invoice update automation will check for any Retainer jobs in the Confirmed tab that don't have any invoice rows created, and will then create them"
    }
  ],
  "automation.inv.discrepancies": [
    {
      source: "DataChgAlert!B39:B45",
      text: "Master sheet invoice sync rule cells:\nUnmatched invoice: B39\nClient name: B40\nInvoice amount: B41\nSent date: B42\nDuplicate invoice number: B43\nFully paid date: B44\nPayment status: B45"
    }
  ],
  "automation.inv.missingInvoice": [
    {
      source: "DataChgAlert!B39",
      text: "Master sheet setting cell."
    }
  ],
  "automation.inv.clientMismatch": [
    {
      source: "DataChgAlert!B40",
      text: "Master sheet setting cell."
    }
  ],
  "automation.inv.sentDateMismatch": [
    {
      source: "DataChgAlert!B42",
      text: "Master sheet setting cell."
    }
  ],
  "automation.inv.fullyPaidMismatch": [
    {
      source: "DataChgAlert!B44",
      text: "Master sheet setting cell."
    }
  ],
  "automation.inv.statusMismatch": [
    {
      source: "DataChgAlert!B45",
      text: "Master sheet setting cell."
    }
  ],
  "automation.inv.selectDuplicateOverride": [
    {
      source: "DataChgAlert!B46",
      text: "Master sheet setting cell."
    },
    {
      source: "DataChgAlert!D46",
      text: "This selects what to do if there are invoice amount mismatches with duplicate invoice numbers. Selecting \"Yes\" will override any \"inv amt mismatch\" above - but invoice amounts will NOT change (just dates and statuses, etc)."
    }
  ],
  "automation.inv.invAmtMismatch": [
    {
      source: "DataChgAlert!B41",
      text: "Master sheet setting cell."
    },
    {
      source: "InvComp!U5",
      text: "Includes a 2p tolerance to account for rounding"
    },
    {
      source: "DataChgAlert!D46",
      text: "Select rows with invoice mismatches if duplicate invoice number? (B46): This selects what to do if there are invoice amount mismatches with duplicate invoice numbers. Selecting \"yes\" will override any \"inv amt mismatch\" above - but invoice amounts will NOT change (just dates and statuses, etc)"
    }
  ],
  "automation.inv.duplicateInvNo": [
    {
      source: "DataChgAlert!B43",
      text: "Master sheet setting cell."
    },
    {
      source: "DataChgAlert!D46",
      text: "Select rows with invoice mismatches if duplicate invoice number? (B46): This selects what to do if there are invoice amount mismatches with duplicate invoice numbers. Selecting \"yes\" will override any \"inv amt mismatch\" above - but invoice amounts will NOT change (just dates and statuses, etc)"
    }
  ],
  "automation.exp.monthsToCompare": [
    {
      source: "DataChgAlert!B101",
      text: "Master sheet setting cell."
    }
  ],
  "automation.exp.defaultDirectCostDetails": [
    {
      source: "DataChgAlert!B105",
      text: "Master sheet setting cell."
    },
    {
      source: "DataChgAlert!D105",
      text: "This is the default direct cost invoicing approach - i.e. how the expenses \"gap\" automation assumes the expense invoices will be received. Note that \"even split\" will split direct costs evenly across the months of the project."
    }
  ],
  "automation.exp.defaultRetainerExpenseDate": [
    {
      source: "DataChgAlert!B106",
      text: "Master sheet setting cell."
    },
    {
      source: "DataChgAlert!D106",
      text: "This is the day of the month retainer expenses should have their \"receive date\" set, OR the date of the month that \"evenly split\" project invoices will be sent"
    }
  ],
  "automation.exp.handlingMethod": [
    {
      source: "DataChgAlert!H111",
      text: "Master sheet setting cell."
    }
  ],
  "automation.exp.monthTolerance": [
    {
      source: "DataChgAlert!J111",
      text: "If \"look for slot\" is selected in I111, the script will look for a matching expense with a received date within this number of months"
    }
  ],
  "automation.exp.discrepancies": [
    {
      source: "DataChgAlert!B111:B118",
      text: "Master sheet expense sync rule cells:\nUnmatched cost: B111\nDuplicate accounting ID: B112\nDescription: B113\nNet amount: B114\nVAT: B115\nReceived date: B116\nPaid date: B117\nPayment status: B118"
    }
  ],
  "automation.exp.missingCost": [
    {
      source: "DataChgAlert!B111",
      text: "Master sheet setting cell."
    }
  ],
  "automation.exp.duplicateAppId": [
    {
      source: "DataChgAlert!B112",
      text: "Master sheet setting cell."
    }
  ],
  "automation.exp.descrMismatch": [
    {
      source: "DataChgAlert!B113",
      text: "Master sheet setting cell."
    }
  ],
  "automation.exp.amountMismatch": [
    {
      source: "DataChgAlert!B114",
      text: "Master sheet setting cell."
    },
    {
      source: "DirComp!FM5",
      text: "Amount mismatch and VAT mismatch will be ignored if the App ID is a duplicate. These mismatches will be picked up in the left-hand Dashboard Compare section."
    }
  ],
  "automation.exp.vatMismatch": [
    {
      source: "DataChgAlert!B115",
      text: "Master sheet setting cell."
    },
    {
      source: "DirComp!FM5",
      text: "Amount mismatch and VAT mismatch will be ignored if the App ID is a duplicate. These mismatches will be picked up in the left-hand Dashboard Compare section."
    }
  ],
  "automation.exp.recDateMismatch": [
    {
      source: "DataChgAlert!B116",
      text: "Master sheet setting cell."
    }
  ],
  "automation.exp.payDateMismatch": [
    {
      source: "DataChgAlert!B117",
      text: "Master sheet setting cell."
    }
  ],
  "automation.exp.statusMismatch": [
    {
      source: "DataChgAlert!B118",
      text: "Master sheet setting cell."
    }
  ],
  "automation.exp.stalePushDays": [
    {
      source: "Automation setting",
      text: "Number of days forward from today (default 10; set 0 to disable) to push stale unreceived confirmed direct costs, automatic placeholders, and overdue received payment dates. Also controls the delay (in days) after an unreceived expense date is first pushed before raising a stale unreceived expense alert in PMA."
    }
  ],
  "automation.exp.defaultDirectCostVat": [
    {
      source: "Automation setting",
      text: "Default VAT treatment applied when automatic direct-cost placeholders are created for new jobs or gap-filled by automation ('Match job VAT', 'Yes', or 'No'). Copied and renewed jobs always inherit the source job's direct cost VAT first."
    }
  ],
  "automation.exp.amountAndVatMismatch": [
    {
      source: "DataChgAlert!B114:B115",
      text: "Master sheet setting cells: Net amount (B114), VAT (B115)."
    },
    {
      source: "DirComp!FM5",
      text: "Amount mismatch and VAT mismatch will be ignored if the App ID is a duplicate. These mismatches will be picked up in the left-hand Dashboard Compare section."
    }
  ],
  "automation.crm.monthsToCompare": [
    {
      source: "DataChgAlert!B55",
      text: "Master sheet setting cell."
    },
    {
      source: "DataChgAlert!D55",
      text: "This is the number of months cell A2 of CRMComp will be set to initially (options: 1,3,6,7,12,13)"
    }
  ],
  "automation.crm.pipelineAddJobsToConf": [
    {
      source: "DataChgAlert!B82",
      text: "Master sheet setting cell."
    },
    {
      source: "DataChgAlert!D82",
      text: "Select \"Yes\" here to have approved jobs added to the Confirmed tab, even if in CRM pipeline only mode"
    }
  ],
  "automation.crm.table.pipe": [
    {
      source: "DataChgAlert!A59:C79",
      text: "Master sheet range storing Pipeline CRM sync rules."
    }
  ],
  "automation.crm.table.crmConf": [
    {
      source: "DataChgAlert!D59:F79",
      text: "Master sheet range storing Confirmed CRM sync rules."
    },
    {
      source: "DataChgAlert!E58:F79",
      text: "Only shown in the UI when CRM drives includes Confirmed jobs. Stores left (dashConf) and right (crmConf) Confirmed sync rules."
    }
  ],
  "automation.crm.col.gasAutomation": [
    {
      source: "DataChgAlert!B58 / C58",
      text: "Stores dual actions per field (gasAction | pmaAction): Auto-sync from CRM = Include|Include, Hold job & alert = Exclude|Include, Keep Pulse value & alert = Ignore|Include, Managed in Pulse (no alert) = Ignore|Ignore.\n\nWhen gasAction is Ignore, CRMComp outputs \"<IGNORE>\" so updates to other fields leave the Pulse value untouched after initial job creation."
    }
  ],
  "automation.crm.col.pmaAlerts": [
    {
      source: "DataChgAlert!C58",
      text: "Controls whether differences for a field raise an alert in PMA Triage (Include) or are suppressed (Ignore)."
    }
  ],
  "automation.crm.row.crmMissingJob": [
    {
      source: "DataChgAlert!B72:C72 & E72:F72",
      text: "Keep in Pulse & alert = Exclude|Include. Auto-remove from Pulse & alert = Include|Include (deletes CRM-coded missing jobs and emits Deleted Job (Missing from CRM) -> crmCopiedConfDelete info alert). Auto-remove (no alert) = Include|Ignore. Safety guards block deletion for blank-code manual jobs, linked actuals, split codes, active overrides, and 0%/Won Pipeline history."
    }
  ],
  "automation.crm.row.likelihoodMismatch": [
    {
      source: "CRMComp!FL5",
      text: "In Confirmed setting, this column will show a \"1\" if the  matched job in the CRM does NOT meet the definition of \"confirmed\" as defined in CRMList cells DD2, DF2 and DH2.\nIf the column includes a \"1\" it will trigger the item being deleted from the Confirmed tab, via the \"DELETE\" entry in column HC.\n\nIn Pipeline setting, this column will show a \"1\" if the matched job in the CRM DOES meet the definition of confirmed. Then, the formula in column HC will output a \"Yes\" if the CRM job matches the definition of pipeline, meaning that the \"copied to confirmed?\" box will have a \"Yes\" and the job will NOT be counted within pipeline."
    },
    {
      source: "CRMComp!HC5",
      text: "Copied to confirmed tab?:\nIn Confirmed setting, this column will show \"DELETE\" if column FL includes a \"1\", as that would mean that the job no longer meets the definition of \"Confirmed\" and should be removed.\n\nIn Pipeline setting, this column will show a \"Yes\" if the matched job in the CRM meets the definition of confirmed, meaning that the \"copied to confirmed?\" box will have a \"Yes\" and the job will NOT be counted within pipeline."
    }
  ],

  // ── 7. PULSE PORTAL FEATURES ────────────────────────────────────────────────
  "pulse.showStaffCostsRatio": [
    {
      source: "KeyInfo!B143",
      text: "Master sheet setting cell."
    }
  ],
  "pulse.showCashMenu": [
    {
      source: "KeyInfo!B144",
      text: "Master sheet setting cell."
    }
  ],
  "pulse.showBudget": [
    {
      source: "KeyInfo!B145",
      text: "Master sheet setting cell."
    }
  ],
  "pulse.showCashflowChart": [
    {
      source: "KeyInfo!B146",
      text: "Master sheet setting cell."
    }
  ],
  "pulse.showLast12MonthsChart": [
    {
      source: "KeyInfo!B147",
      text: "Master sheet setting cell."
    }
  ],
  "pulse.showTrendlines": [
    {
      source: "KeyInfo!B148",
      text: "Master sheet setting cell."
    }
  ]
};
