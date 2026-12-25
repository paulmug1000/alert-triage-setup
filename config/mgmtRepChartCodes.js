/**
 * Client-safe canonical registry of `[Chart:<Code>]` speaker notes tags
 * for Management Report Google Slides chart routing.
 *
 * Uses a colon-namespaced format so chart tags never collide with table
 * speaker-notes codes (e.g. `[Cashflow]`, `[Bookings12]`) or Narrative
 * Workbench `chartCode` extraction (`/\[[A-Za-z0-9_]+\]/`).
 */

export const CHART_SPEAKER_NOTE_CODES = Object.freeze([
  Object.freeze({
    code: "[Chart:MonthSparklines]",
    key: "monthsparklines",
    chartId: null,
    sparklineGroup: "month",
    chartType: "Sparklines (5)",
    label: "Month snapshot sparklines",
  }),
  Object.freeze({
    code: "[Chart:QuarterSparklines]",
    key: "quartersparklines",
    chartId: null,
    sparklineGroup: "quarter",
    chartType: "Sparklines (5)",
    label: "Quarter snapshot sparklines",
  }),
  Object.freeze({
    code: "[Chart:MonthRevenuePie]",
    key: "monthrevenuepie",
    chartId: 937912976,
    chartType: "Pie",
    label: "Revenue / income by client for the month",
    aliases: ["monthincomepie", "incomebyclientmonth", "revenuebyclientmonth"],
  }),
  Object.freeze({
    code: "[Chart:YtdRevenuePie]",
    key: "ytdrevenuepie",
    chartId: 2003233270,
    chartType: "Pie",
    label: "YTD / FY revenue breakdown by client",
    aliases: ["ytdincomepie", "fyrevenuepie", "fyincomepie"],
  }),
  Object.freeze({
    code: "[Chart:YtdRevenueByClient]",
    key: "ytdrevenuebyclient",
    chartId: 218419526,
    chartType: "Stacked bar",
    label: "YTD / FY revenue breakdown by client by month",
    aliases: ["ytdrevenuestacked", "ytdincomebyclient", "fyrevenuebyclient", "fyincomebyclient"],
  }),
  Object.freeze({
    code: "[Chart:RevenueProfitTrend]",
    key: "revenueprofittrend",
    chartId: 891278136,
    chartType: "Line",
    label: "Revenue and profit over time",
    aliases: ["incomeprofittrend"],
  }),
  Object.freeze({
    code: "[Chart:TargetsVsActual]",
    key: "targetsvsactual",
    chartId: 1834105746,
    chartType: "Clustered bar",
    label: "Targets vs actual",
    aliases: ["targets"],
  }),
  Object.freeze({
    code: "[Chart:CashflowForecast]",
    key: "cashflowforecast",
    chartId: 1922083043,
    chartType: "Line",
    label: "Cashflow forecast",
    aliases: ["cashflow"],
  }),
  Object.freeze({
    code: "[Chart:BookingsPerMonth12m]",
    key: "bookingspermonth12m",
    chartId: 854929283,
    chartType: "Stacked bar",
    label: "Bookings per month (12m)",
  }),
  Object.freeze({
    code: "[Chart:BookingsPerMonth6m]",
    key: "bookingspermonth6m",
    chartId: 661522736,
    chartType: "Stacked bar",
    label: "Bookings per month (6m)",
  }),
  Object.freeze({
    code: "[Chart:BookingsPerMonth3m]",
    key: "bookingspermonth3m",
    chartId: 757133711,
    chartType: "Stacked bar",
    label: "Bookings per month (3m)",
  }),
  Object.freeze({
    code: "[Chart:BookingsPerMonth1m]",
    key: "bookingspermonth1m",
    chartId: 1748368202,
    chartType: "Stacked bar",
    label: "Bookings per month (1m)",
  }),
  Object.freeze({
    code: "[Chart:BookingsBySource12m]",
    key: "bookingsbysource12m",
    chartId: 1829375263,
    chartType: "Pie",
    label: "Bookings by source (12m)",
  }),
  Object.freeze({
    code: "[Chart:BookingsBySource6m]",
    key: "bookingsbysource6m",
    chartId: 1757937705,
    chartType: "Pie",
    label: "Bookings by source (6m)",
  }),
  Object.freeze({
    code: "[Chart:BookingsBySource3m]",
    key: "bookingsbysource3m",
    chartId: 905909944,
    chartType: "Pie",
    label: "Bookings by source (3m)",
  }),
  Object.freeze({
    code: "[Chart:BookingsBySource1m]",
    key: "bookingsbysource1m",
    chartId: 1102489229,
    chartType: "Pie",
    label: "Bookings by source (1m)",
  }),
  Object.freeze({
    code: "[Chart:PipelinePerMonth12m]",
    key: "pipelinepermonth12m",
    chartId: 591554962,
    chartType: "Stacked bar",
    label: "Pipeline additions per month (12m)",
  }),
  Object.freeze({
    code: "[Chart:PipelinePerMonth6m]",
    key: "pipelinepermonth6m",
    chartId: 1243978213,
    chartType: "Stacked bar",
    label: "Pipeline additions per month (6m)",
  }),
  Object.freeze({
    code: "[Chart:PipelinePerMonth3m]",
    key: "pipelinepermonth3m",
    chartId: 289470252,
    chartType: "Stacked bar",
    label: "Pipeline additions per month (3m)",
  }),
  Object.freeze({
    code: "[Chart:PipelinePerMonth1m]",
    key: "pipelinepermonth1m",
    chartId: 107213514,
    chartType: "Stacked bar",
    label: "Pipeline additions per month (1m)",
  }),
  Object.freeze({
    code: "[Chart:PipelineBySource12m]",
    key: "pipelinebysource12m",
    chartId: 1403245524,
    chartType: "Pie",
    label: "Pipeline additions by source (12m)",
  }),
  Object.freeze({
    code: "[Chart:PipelineBySource6m]",
    key: "pipelinebysource6m",
    chartId: 612915003,
    chartType: "Pie",
    label: "Pipeline additions by source (6m)",
  }),
  Object.freeze({
    code: "[Chart:PipelineBySource3m]",
    key: "pipelinebysource3m",
    chartId: 80464875,
    chartType: "Pie",
    label: "Pipeline additions by source (3m)",
  }),
  Object.freeze({
    code: "[Chart:PipelineBySource1m]",
    key: "pipelinebysource1m",
    chartId: 488146559,
    chartType: "Pie",
    label: "Pipeline additions by source (1m)",
  }),
]);

function normalizeChartCodeKey_(raw) {
  return String(raw || "")
    .toLowerCase()
    .replace(/[^a-z0-9]/g, "");
}

const CHART_CODE_LOOKUP_MAP = new Map();
for (const entry of CHART_SPEAKER_NOTE_CODES) {
  CHART_CODE_LOOKUP_MAP.set(normalizeChartCodeKey_(entry.key), entry);
  const aliases = /** @type {any} */ (entry).aliases;
  if (Array.isArray(aliases)) {
    for (const alias of aliases) {
      CHART_CODE_LOOKUP_MAP.set(normalizeChartCodeKey_(alias), entry);
    }
  }
}

/**
 * Parses all valid `[Chart:<Code>]` tags from slide speaker notes in order of appearance.
 * Uses a bounded character class regex to remain linear-time and ReDoS-safe.
 */
export function parseChartSpeakerNoteCodes(notesText = "") {
  const text = String(notesText || "");
  if (!text) return [];
  const matches = [];
  const rx = /\[chart\s*:\s*([a-z0-9_\-\s]{1,64})\]/gi;
  let m;
  while ((m = rx.exec(text)) !== null) {
    const normalized = normalizeChartCodeKey_(m[1]);
    const entry = CHART_CODE_LOOKUP_MAP.get(normalized);
    if (entry) {
      matches.push(entry);
    }
  }
  return matches;
}

/**
 * Removes `[Chart:...]` tags from speaker notes so table/narrative parsers
 * never treat a chart code as a slide table `chartCode`.
 */
export function stripChartSpeakerNoteCodes(notesText = "") {
  return String(notesText || "").replace(/\[chart\s*:[^\]]{1,80}\]/gi, " ");
}
