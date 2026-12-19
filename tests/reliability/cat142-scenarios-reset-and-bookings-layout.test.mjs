import fs from "node:fs";
import path from "node:path";
import test from "node:test";
import assert from "node:assert/strict";

const appRoot = fs.existsSync(path.join(process.cwd(), "utils"))
  ? process.cwd()
  : path.join(process.cwd(), "pulse-management-system");
const readRel = (rel) => fs.readFileSync(path.join(appRoot, rel), "utf8");

test("Cat142.1: ScenariosView moves Reset scenario to ScenariosSavedToolbar and renders confirmation modal", () => {
  const scenariosSrc = readRel("components/portal/ScenariosView.jsx");
  const panelsSrc = readRel("components/portal/ScenariosHorizonPanels.jsx");

  // Top header must not contain Reset scenario button
  const headerStart = scenariosSrc.indexOf('className="portal-page-header"');
  const toolbarCallIdx = scenariosSrc.indexOf("<ScenariosSavedToolbar");
  assert.ok(headerStart !== -1 && toolbarCallIdx > headerStart, "ScenariosView must render .portal-page-header before <ScenariosSavedToolbar>");
  const headerSlice = scenariosSrc.slice(headerStart, toolbarCallIdx);
  assert.ok(!headerSlice.includes("Reset scenario"), "ScenariosView top header must not contain Reset scenario button");

  // ScenariosView passes onResetScenario to ScenariosSavedToolbar and wires Escape + confirmation modal
  assert.match(
    scenariosSrc,
    /<ScenariosSavedToolbar[\s\S]*?onResetScenario=\{\(\)\s*=>\s*setConfirmResetOpen\(true\)\}/,
    "ScenariosView must pass onResetScenario={() => setConfirmResetOpen(true)} to ScenariosSavedToolbar"
  );
  assert.match(
    scenariosSrc,
    /import\s*\{\s*useModalEscape,\s*MODAL_ESCAPE_PRIORITY\s*\}\s*from\s*"\.\.\/\.\.\/hooks\/useModalEscape"/,
    "ScenariosView must import useModalEscape and MODAL_ESCAPE_PRIORITY"
  );
  assert.match(
    scenariosSrc,
    /useModalEscape\(Boolean\(confirmResetOpen\),\s*\(\)\s*=>\s*setConfirmResetOpen\(false\),\s*\{\s*priority:\s*MODAL_ESCAPE_PRIORITY\.CONFIRM,?\s*\}\)/,
    "ScenariosView must wire confirmResetOpen to useModalEscape with CONFIRM priority"
  );

  // Confirmation modal markup + Rule 11 & Rule 13 checks
  const modalIdx = scenariosSrc.indexOf("{confirmResetOpen && (() => {");
  assert.ok(modalIdx !== -1, "ScenariosView must render confirmResetOpen confirmation modal");
  const modalSlice = scenariosSrc.slice(modalIdx, scenariosSrc.indexOf("<style jsx>", modalIdx));
  assert.ok(modalSlice.includes('role="dialog"') && modalSlice.includes('aria-modal="true"'), "Reset confirmation modal must have dialog semantics");
  assert.ok(modalSlice.includes('aria-labelledby="scenarios-reset-confirm-title"'), "Reset confirmation modal must label dialog title");
  assert.ok(modalSlice.includes("Are you sure you want to reset this scenario?"), "Reset confirmation modal must ask for confirmation");
  assert.ok(modalSlice.includes(">\n                    Cancel\n") || modalSlice.includes("Cancel"), "Reset confirmation modal must include Cancel button");
  assert.ok(modalSlice.includes("Reset scenario"), "Reset confirmation modal must include Reset scenario confirm button");
  assert.ok(modalSlice.includes("handleResetScenarios()"), "Reset confirmation modal must call handleResetScenarios on confirm");
  assert.equal(/[\u{1F300}-\u{1FAFF}]/u.test(modalSlice), false, "Reset confirmation modal must contain zero decorative emojis");
  assert.equal(
    /\b(spreadsheet|google sheet|sheet|tab|cell|row|column|workbook)\b/i.test(modalSlice),
    false,
    "Reset confirmation modal must contain zero Rule 13 spreadsheet jargon"
  );

  // ScenariosSavedToolbar places Reset scenario right after Save scenario / Save or update and before Delete
  const toolbarStart = panelsSrc.indexOf("export function ScenariosSavedToolbar");
  const toolbarEnd = panelsSrc.indexOf("export function ScenariosMultiYearPlanners");
  const toolbarSlice = panelsSrc.slice(toolbarStart, toolbarEnd);
  assert.ok(toolbarSlice.includes("onResetScenario,"), "ScenariosSavedToolbar must accept onResetScenario prop");
  const saveBtnIdx = toolbarSlice.indexOf('{activeScenarioId ? "Save or update" : "Save scenario"}');
  const resetBtnIdx = toolbarSlice.indexOf("Reset scenario");
  const deleteBtnIdx = toolbarSlice.indexOf("onDeleteScenario(activeScenarioId)");
  assert.ok(
    saveBtnIdx !== -1 && resetBtnIdx > saveBtnIdx && deleteBtnIdx > resetBtnIdx,
    "ScenariosSavedToolbar must place Reset scenario to the right of Save scenario and before Delete"
  );
  assert.ok(
    toolbarSlice.includes('typeof onResetScenario === "function"'),
    "ScenariosSavedToolbar must gate Reset scenario button on typeof onResetScenario === 'function'"
  );
});

test("Cat142.2: LeadSourceAnalysisView places controls bar directly beneath KPI cards in all modes", () => {
  const src = readRel("components/portal/LeadSourceAnalysisView.jsx");

  const headerIdx = src.indexOf('className="portal-page-header"');
  const trendsKpiIdx = src.indexOf("<PipelineTrendsKpiStrip");
  const summaryKpiIdx = src.indexOf('className="portal-kpi-grid"');
  const controlsIdx = src.indexOf('className="portal-subbar-row ls-controls-row"');
  const trendsChartIdx = src.indexOf("<PipelineTrendsMainChart");
  const chartsAreaIdx = src.indexOf("{/* Charts Area */}");

  assert.ok(headerIdx !== -1, "LeadSourceAnalysisView must render .portal-page-header");
  assert.ok(trendsKpiIdx > headerIdx, "PipelineTrendsKpiStrip must render after .portal-page-header");
  assert.ok(summaryKpiIdx > trendsKpiIdx, "Summary KPI strip must render after .portal-page-header");
  assert.ok(controlsIdx > summaryKpiIdx, ".portal-subbar-row.ls-controls-row must render after KPI cards");
  assert.ok(trendsChartIdx > controlsIdx, "PipelineTrendsMainChart must render after .portal-subbar-row.ls-controls-row");
  assert.ok(chartsAreaIdx > trendsChartIdx, "Charts Area must render after .portal-subbar-row.ls-controls-row");

  const headerSlice = src.slice(headerIdx, trendsKpiIdx);
  assert.ok(!headerSlice.includes("ls-controls-row"), ".portal-page-header must not contain ls-controls-row");

  const controlsEndIdx = src.indexOf('{metric === "trends" && trendsView ? (', controlsIdx);
  assert.ok(controlsEndIdx > controlsIdx, "Controls bar must precede main chart/table branches");
  const controlsSlice = src.slice(controlsIdx, controlsEndIdx);

  assert.ok(controlsSlice.includes('justifyContent: "space-between"'), "Controls bar must split left and right groups with space-between");
  const weeksIdx = controlsSlice.indexOf('aria-label="Weeks window"');
  const periodIdx = controlsSlice.indexOf('id="ls-period-select"');
  const bookingsBtnIdx = controlsSlice.indexOf('{ id: "bookings", label: "Bookings" }');
  const trendsBtnIdx = controlsSlice.indexOf('{ id: "trends", label: "Pipeline over time" }');
  const upToIdx = controlsSlice.indexOf('htmlFor="ls-end-month-select"');
  const upToTextIdx = controlsSlice.indexOf("Up to:");
  const endMonthIdx = controlsSlice.indexOf('id="ls-end-month-select"');
  const chartViewIdx = controlsSlice.indexOf('{ id: "both", label: "Both" }');

  assert.ok(
    weeksIdx !== -1 && periodIdx > weeksIdx && bookingsBtnIdx > periodIdx,
    "Time period selectors must be left-most before the Bookings / Pipeline toggle"
  );
  assert.ok(
    trendsBtnIdx !== -1 && upToIdx > trendsBtnIdx && upToTextIdx > upToIdx && endMonthIdx > upToTextIdx && chartViewIdx > endMonthIdx,
    "Right group must render 'Up to:' + ending month selector immediately to the left of the Both / Per month / By source toggle"
  );
});

test("Cat142.3: ScenariosView places saved-scenario toolbar on the same row as the FY selector, right-aligned, and Performance/Cashflow switcher on its own row above the table", () => {
  const scenariosSrc = readRel("components/portal/ScenariosView.jsx");
  const panelsSrc = readRel("components/portal/ScenariosHorizonPanels.jsx");

  // Single ScenariosSavedToolbar call inside .portal-subbar-row with FY selector via leftContent
  const matches = scenariosSrc.match(/<ScenariosSavedToolbar\b/g) || [];
  assert.equal(matches.length, 1, "ScenariosView must render exactly one <ScenariosSavedToolbar>");

  const subbarIdx = scenariosSrc.indexOf('className="portal-subbar-row"');
  const toolbarIdx = scenariosSrc.indexOf("<ScenariosSavedToolbar");
  const modeRowIdx = scenariosSrc.indexOf('className="scenarios-mode-row"');
  const modeSwitcherViewIdx = scenariosSrc.indexOf('className="scenarios-mode-switcher"');
  const runwayBranchIdx = scenariosSrc.indexOf('{viewMode === "runway" && (');
  const pnlBranchIdx = scenariosSrc.indexOf('{viewMode === "pnl" && (', runwayBranchIdx);
  assert.ok(
    subbarIdx !== -1 && toolbarIdx > subbarIdx && modeRowIdx > toolbarIdx && modeSwitcherViewIdx > modeRowIdx && runwayBranchIdx > modeSwitcherViewIdx && pnlBranchIdx > runwayBranchIdx,
    "ScenariosView must render <ScenariosSavedToolbar> inside .portal-subbar-row, then .scenarios-mode-row/.scenarios-mode-switcher on its own row directly before runway/pnl branches"
  );
  const subbarSlice = scenariosSrc.slice(subbarIdx, modeRowIdx);
  assert.ok(subbarSlice.includes("leftContent={"), "ScenariosView must pass the FY selector into ScenariosSavedToolbar via leftContent");
  assert.ok(
    subbarSlice.includes('aria-label="Previous year"') && subbarSlice.includes('aria-label="Next year"'),
    "ScenariosView leftContent must include the FY prev/next selector"
  );

  const modeRowSlice = scenariosSrc.slice(modeRowIdx, runwayBranchIdx);
  assert.ok(
    modeRowSlice.includes('label: "Performance"') && modeRowSlice.includes('label: "Cashflow"'),
    "ScenariosView .scenarios-mode-row must render the Performance / Cashflow switcher"
  );

  // ScenariosSavedToolbar layout structure: flat .scenarios-saved-row with left FY slot and right-aligned saved-scenario controls (without mode switcher)
  const toolbarStart = panelsSrc.indexOf("export function ScenariosSavedToolbar");
  const toolbarEnd = panelsSrc.indexOf("export function ScenariosMultiYearPlanners");
  const toolbarSlice = panelsSrc.slice(toolbarStart, toolbarEnd);

  assert.ok(toolbarSlice.includes("leftContent = null"), "ScenariosSavedToolbar must accept leftContent = null prop");
  assert.ok(toolbarSlice.includes('className="scenarios-saved-row"'), "ScenariosSavedToolbar must render flat .scenarios-saved-row");
  assert.ok(!toolbarSlice.includes('className="scenarios-saved-card"'), "ScenariosSavedToolbar must not wrap the single row in .scenarios-saved-card");
  assert.ok(!toolbarSlice.includes("scenarios-mode-switcher"), "ScenariosSavedToolbar must not render .scenarios-mode-switcher");
  assert.ok(toolbarSlice.includes('justifyContent: "space-between"'), "ScenariosSavedToolbar row must use space-between alignment");

  const fySlotIdx = toolbarSlice.indexOf('className="scenarios-fy-slot"');
  const controlsIdx = toolbarSlice.indexOf('className="scenarios-saved-controls"');
  const selectGroupIdx = toolbarSlice.indexOf('className="scenarios-saved-select-group"');
  const saveFormIdx = toolbarSlice.indexOf("{showSaveForm && (");
  const errorIdx = toolbarSlice.indexOf("{scenarioError && (");

  assert.ok(
    fySlotIdx !== -1 && controlsIdx > fySlotIdx && selectGroupIdx > controlsIdx,
    "ScenariosSavedToolbar must render .scenarios-fy-slot on the left and .scenarios-saved-controls (.scenarios-saved-select-group) on the right"
  );
  assert.ok(
    saveFormIdx > selectGroupIdx && errorIdx > saveFormIdx,
    "Expandable showSaveForm and scenarioError banner must render beneath .scenarios-saved-row"
  );

  const controlsSlice = toolbarSlice.slice(controlsIdx, selectGroupIdx);
  assert.ok(
    controlsSlice.includes('marginLeft: "auto"') && controlsSlice.includes('justifyContent: "flex-end"'),
    ".scenarios-saved-controls must right-align using marginLeft: auto and justifyContent: flex-end"
  );

  assert.equal(/[\u{1F300}-\u{1FAFF}]/u.test(toolbarSlice), false, "ScenariosSavedToolbar must contain zero decorative emojis");
  assert.equal(
    /\b(spreadsheet|google sheet|sheet|tab|cell|workbook)\b/i.test(toolbarSlice),
    false,
    "ScenariosSavedToolbar must contain zero Rule 13 spreadsheet jargon"
  );
  assert.equal(/[\u{1F300}-\u{1FAFF}]/u.test(modeRowSlice), false, "ScenariosView mode row must contain zero decorative emojis");
  assert.equal(
    /\b(spreadsheet|google sheet|sheet|tab|cell|workbook)\b/i.test(modeRowSlice.replace(/\btab\b/g, "")),
    false,
    "ScenariosView mode row must contain zero Rule 13 spreadsheet jargon"
  );
});
