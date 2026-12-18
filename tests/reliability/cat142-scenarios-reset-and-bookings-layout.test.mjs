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
