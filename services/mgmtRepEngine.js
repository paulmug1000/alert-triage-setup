/**
 * PULSE NATIVE MGMTREP CALCULATION, STYLING & GOOGLE SLIDES ENGINE
 *
 * Eliminates the dependency on Google Master Sheets (MgmtRep, Calcs, MthlyClient)
 * and the legacy Reporting Control spreadsheet for EoM Management Reports:
 *  1. Dynamically computes the complete MgmtRep virtual grid from Client Sheet + Supabase Master grids.
 *  2. Applies 100% verbatim base styles & 61 conditional formatting rules for all 23 report tables.
 *  3. Rasterizes native SVG charts to 2x High-DPI PNGs via @resvg/resvg-js and updates Google Slides
 *     presentations directly via the Google Slides API + Supabase Storage.
 */

import fs from "fs";
import path from "path";
import { fileURLToPath } from "url";
import { Resvg } from "@resvg/resvg-js";
import { formatCellForDisplay } from "./utils/sheetValueUtils.js";
import { pickTypedOverRawValue } from "./utils/sheetPrimitives.js";
import { getSupabaseAdmin } from "./supabaseClient.js";
import { getSlidesClient, getSheetsClient } from "./sheetsClient.js";
import {
  resolveSupabaseSheetContext,
  isVirtualSupabaseSheetId,
} from "./masterEngineService.js";
import { unwrapSheetId } from "./sheetTokenService.js";
import { createBoundedMap } from "../utils/boundedLruMap.js";
import {
  renderMgmtRepChartsFromGrid,
  buildMgmtRepChartIdMapFromGrid,
  normalizeReportLabel,
} from "./mgmtRepChartRenderer.js";
import { isNBToFindLabel } from "./deepDiveHelper.js";
import { parseChartSpeakerNoteCodes } from "../config/mgmtRepChartCodes.js";
import {
  hasTimeCompIncludeColumn_,
  isTimeCompStaffRowIncluded_,
} from "./relationalMasterPlTimeService.js";

if (typeof window !== "undefined") {
  throw new Error("SECURITY VIOLATION: services/mgmtRepEngine.js must never run in browser code.");
}

const MGMT_REP_L1_TTL_MS = 5000;
const _mgmtRepL1Cache = createBoundedMap(15, {
  isExpired: (e) => !e || e.expiresAt <= Date.now(),
});

export function invalidateMgmtRepCache(clientName = "") {
  const clean = String(clientName || "").trim().toLowerCase();
  if (!clean) {
    _mgmtRepL1Cache.clear();
    return;
  }
  const prefix = `${clean}::`;
  for (const key of _mgmtRepL1Cache.keys()) {
    if (key.startsWith(prefix)) {
      _mgmtRepL1Cache.delete(key);
    }
  }
}

async function fetchAllMgmtRepPages_(buildPagedQuery) {
  const rows = [];
  const PAGE = 1000;
  for (let from = 0; ; from += PAGE) {
    const { data, error } = await buildPagedQuery(from, from + PAGE - 1);
    if (error) throw new Error(error.message || "Paginated MgmtRep query failed");
    if (Array.isArray(data) && data.length > 0) rows.push(...data);
    if (!Array.isArray(data) || data.length < PAGE) break;
  }
  return rows;
}

const MGMT_REP_YEAR_MONTH_BANDS = [
  { fyIndex: 1, startCol: 6, count: 12, totalCol: 19 },
  { fyIndex: 2, startCol: 21, count: 12, totalCol: 34 },
  { fyIndex: 3, startCol: 36, count: 12, totalCol: 49 },
];

export function buildStatementRawGrid_(rows, maxRows, maxCols, { year0 = false, statementKind = "dashboard" } = {}) {
  const grid = Array.from({ length: maxRows }, () => []);
  for (const r of rows || []) {
    const rowIdx = Number(r?.row_index);
    if (!Number.isInteger(rowIdx) || rowIdx < 1 || rowIdx > maxRows) continue;
    const r0 = rowIdx - 1;
    const rawArr = Array.isArray(r.raw_row) ? r.raw_row : [];
    const out = rawArr.slice(0, maxCols).map((v) => (v === undefined || v === null ? "" : v));
    const isHeaderRow = rowIdx <= 3;
    const setTyped = (c, v) => {
      if (c >= maxCols || v === undefined || v === null || v === "") return;
      while (out.length <= c) out.push("");
      if (isHeaderRow && out[c] !== "" && out[c] !== null && out[c] !== undefined) return;
      if (Number(v) === 0 && out[c] !== "" && out[c] !== null && out[c] !== undefined && Number.isNaN(Number(out[c]))) return;
      out[c] = v;
    };
    setTyped(0, r.line_label);
    if (year0) {
      if (Array.isArray(r.fy0_months)) {
        for (let m = 0; m < 12; m++) setTyped(6 + m, r.fy0_months[m]);
      }
      setTyped(19, r.fy0_total);
    } else if (statementKind === "cash") {
      if (Array.isArray(r.fy1_months)) {
        for (let m = 0; m < 12; m++) setTyped(1 + m, r.fy1_months[m]);
      }
      setTyped(13, r.fy1_total);
      if (Array.isArray(r.fy2_months)) {
        for (let m = 0; m < 12; m++) setTyped(14 + m, r.fy2_months[m]);
      }
      setTyped(26, r.fy2_total);
      if (Array.isArray(r.fy3_months)) {
        for (let m = 0; m < 12; m++) setTyped(27 + m, r.fy3_months[m]);
      }
      setTyped(39, r.fy3_total);
    } else {
      if (Array.isArray(r.fy1_months)) {
        for (let m = 0; m < 12; m++) setTyped(6 + m, r.fy1_months[m]);
      }
      setTyped(19, r.fy1_total);
      if (Array.isArray(r.fy2_months)) {
        for (let m = 0; m < 12; m++) setTyped(21 + m, r.fy2_months[m]);
      }
      setTyped(34, r.fy2_total);
      if (Array.isArray(r.fy3_months)) {
        for (let m = 0; m < 12; m++) setTyped(36 + m, r.fy3_months[m]);
      }
      setTyped(49, r.fy3_total);
    }
    grid[r0] = out;
  }
  return grid;
}

function sliceAndFormatMgmtRepGrid_(srcGrid, tabName, maxRows, maxCols, { formatted = true, notesGrid = {} } = {}) {
  const out = [];
  for (let r = 0; r < maxRows; r++) {
    const row = Array.isArray(srcGrid?.[r]) ? srcGrid[r] : [];
    const rowOut = [];
    for (let c = 0; c < maxCols; c++) {
      const val = c < row.length ? row[c] : "";
      if (val === undefined || val === null || val === "") {
        rowOut.push("");
      } else if (!formatted) {
        rowOut.push(val);
      } else {
        const disp = formatCellForDisplay("client", tabName, r, c, val, srcGrid, notesGrid);
        rowOut.push(disp !== "" ? disp : val === "" ? "" : String(val));
      }
    }
    let lastNonEmpty = rowOut.length - 1;
    while (lastNonEmpty >= 0 && (rowOut[lastNonEmpty] === "" || rowOut[lastNonEmpty] === null || rowOut[lastNonEmpty] === undefined)) {
      lastNonEmpty--;
    }
    out.push(lastNonEmpty >= 0 ? rowOut.slice(0, lastNonEmpty + 1) : []);
  }
  return out;
}

const MONTH_ABBR = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"];
const EOM_CHART_STORAGE_BUCKET = "eom-report-charts";
export const MGMT_REP_TEMPLATE_STYLES_KEY = "mgmt_rep_template_styles";
const TEMPLATE_STYLES_CACHE_TTL_MS = 30000;
const CURRENT_TEMPLATE_STYLE_DEFAULTS_VERSION = 3;
const SUBHEAD_WHITE_BG_RANGES = new Set([
  "A954:C954",
  "A983:B983",
  "A1016:C1016",
  "A1081:D1081",
  "A1112:D1112",
  "A1143:D1143",
]);
const SUBHEAD_WHITE_BG_COORDS = new Set([
  "953:0",
  "982:0",
  "1015:0",
  "1080:0",
  "1111:0",
  "1142:0",
]);
const PERF_TABLES_WITH_NB_ROW = new Set([
  "[businessperformance]",
  "[currmonth]",
  "[perfytd]",
  "[fyforecast]",
  "[nextfyforecast]",
]);

let _cachedTemplateStyles = null;
let _cachedSupabaseStylesPayload = null; // { styles, isCustomised, updatedAt }
let _cachedMgmtRepTemplateLabels = null;

export function getBundledMgmtRepTemplate_() {
  if (_cachedMgmtRepTemplateLabels) return _cachedMgmtRepTemplateLabels;
  const dir = path.dirname(fileURLToPath(import.meta.url));
  const candidates = [
    path.join(dir, "mgmtRepTemplateLabels.json"),
    path.join(process.cwd(), "services", "mgmtRepTemplateLabels.json"),
  ];
  for (const p of candidates) {
    if (fs.existsSync(/*turbopackIgnore: true*/ p)) {
      _cachedMgmtRepTemplateLabels = JSON.parse(fs.readFileSync(/*turbopackIgnore: true*/ p, "utf8"));
      return _cachedMgmtRepTemplateLabels;
    }
  }
  _cachedMgmtRepTemplateLabels = { values_grid: [], compact_formulas: {} };
  return _cachedMgmtRepTemplateLabels;
}
let _cachedSupabaseStylesAt = 0;

function cloneTemplateStylesObj_(stylesObj) {
  if (!stylesObj || typeof stylesObj !== "object") {
    return { blocks: [], conditionalFormats: [] };
  }
  try {
    return structuredClone(stylesObj);
  } catch {
    return JSON.parse(JSON.stringify(stylesObj));
  }
}

function applyTemplateStyleBaselinePatches_(stylesObj) {
  const patched = cloneTemplateStylesObj_(stylesObj);
  const version = Number(patched?.styleDefaultsVersion || 0);
  if (version < CURRENT_TEMPLATE_STYLE_DEFAULTS_VERSION && Array.isArray(patched.blocks)) {
    for (const blk of patched.blocks) {
      if (!blk || typeof blk !== "object") continue;
      const rng = String(blk.range || "").trim().toUpperCase();
      const coordKey = `${Number(blk.startRow)}:${Number(blk.startCol)}`;

      if (version < 2) {
        const row0 = Array.isArray(blk.rows?.[0]) ? blk.rows[0] : null;
        if (row0) {
          if (rng === "A643:T674" || coordKey === "642:0") {
            if (row0[13] && String(row0[13].bg || "").toLowerCase() === "#0000ff") {
              row0[13].fg = "#ffffff";
            }
            if (row0[15] && String(row0[15].bg || "").toLowerCase() === "#0000ff") {
              row0[15].fg = "#ffffff";
            }
            if (row0[17] && String(row0[17].bg || "").toLowerCase() === "#f3f3f3") {
              row0[17].bg = "#0000ff";
              row0[17].fg = "#ffffff";
            }
            for (const idx of [18, 19]) {
              const cell = row0[idx];
              if (
                cell &&
                String(cell.bg || "").toLowerCase() === "#f3f3f3" &&
                String(cell.fg || "").toLowerCase() === "#0047ab"
              ) {
                cell.bg = "#0000ff";
                cell.fg = "#ffffff";
              }
            }
          }

          if (SUBHEAD_WHITE_BG_RANGES.has(rng) || SUBHEAD_WHITE_BG_COORDS.has(coordKey)) {
            for (const cell of row0) {
              if (cell && String(cell.bg || "").toLowerCase() === "#f3f3f3") {
                cell.bg = "#ffffff";
              }
            }
          }
        }
      }

      if (
        version < 3 &&
        (rng === "A1223:J1244" ||
          coordKey === "1222:0" ||
          /^\[util\d*\]$/i.test(String(blk.code || "").trim()))
      ) {
        for (const rowArr of blk.rows || []) {
          if (!Array.isArray(rowArr)) continue;
          for (let cIdx = 1; cIdx < rowArr.length; cIdx++) {
            if (rowArr[cIdx] && typeof rowArr[cIdx] === "object") {
              rowArr[cIdx].align = "CENTER";
            }
          }
        }
      }
    }
    patched.styleDefaultsVersion = CURRENT_TEMPLATE_STYLE_DEFAULTS_VERSION;
  }
  return patched;
}

function getTemplateStyles_() {
  if (_cachedTemplateStyles) return cloneTemplateStylesObj_(_cachedTemplateStyles);
  try {
    const filePath = path.join(process.cwd(), "services", "mgmtRepTemplateStyles.json");
    const altPath = path.join(process.cwd(), "pulse-management-system", "services", "mgmtRepTemplateStyles.json");
    const target = fs.existsSync(filePath) ? filePath : altPath;
    _cachedTemplateStyles = JSON.parse(fs.readFileSync(target, "utf8"));
    return cloneTemplateStylesObj_(_cachedTemplateStyles);
  } catch (err) {
    console.warn("[mgmtRepEngine] Could not load mgmtRepTemplateStyles.json:", err?.message);
    return { blocks: [], conditionalFormats: [] };
  }
}

export function invalidateTemplateStylesCache() {
  _cachedSupabaseStylesPayload = null;
  _cachedSupabaseStylesAt = 0;
}

/**
 * Loads the active template styles (checking Supabase `system_config` override first,
 * falling back to the bundled `mgmtRepTemplateStyles.json`).
 */
export async function loadMgmtRepTemplateStyles({ withMeta = false } = {}) {
  if (_cachedSupabaseStylesPayload && Date.now() - _cachedSupabaseStylesAt < TEMPLATE_STYLES_CACHE_TTL_MS) {
    const cloned = {
      ..._cachedSupabaseStylesPayload,
      styles: cloneTemplateStylesObj_(_cachedSupabaseStylesPayload.styles),
    };
    return withMeta ? cloned : cloned.styles;
  }
  const bundled = getTemplateStyles_();
  const sb = getSupabaseAdmin();
  if (sb) {
    try {
      const { data, error } = await sb
        .from("system_config")
        .select("value, updated_at")
        .eq("key", MGMT_REP_TEMPLATE_STYLES_KEY)
        .maybeSingle();
      if (!error && data?.value && Array.isArray(data.value.blocks)) {
        const rawRemoteStyles = {
          blocks: data.value.blocks,
          conditionalFormats: Array.isArray(data.value.conditionalFormats)
            ? data.value.conditionalFormats
            : bundled.conditionalFormats || [],
          ...(data.value.styleDefaultsVersion != null
            ? { styleDefaultsVersion: Number(data.value.styleDefaultsVersion) }
            : {}),
        };
        const payload = {
          styles: applyTemplateStyleBaselinePatches_(rawRemoteStyles),
          isCustomised: true,
          updatedAt: data.value.updatedAt || data.updated_at || null,
        };
        _cachedSupabaseStylesPayload = payload;
        _cachedSupabaseStylesAt = Date.now();
        const cloned = { ...payload, styles: cloneTemplateStylesObj_(payload.styles) };
        return withMeta ? cloned : cloned.styles;
      }
    } catch (err) {
      console.warn("[mgmtRepEngine] Could not load Supabase template styles:", err?.message);
    }
  }
  const fallbackPayload = {
    styles: applyTemplateStyleBaselinePatches_(bundled),
    isCustomised: false,
    updatedAt: null,
  };
  _cachedSupabaseStylesPayload = fallbackPayload;
  _cachedSupabaseStylesAt = Date.now();
  const cloned = { ...fallbackPayload, styles: cloneTemplateStylesObj_(fallbackPayload.styles) };
  return withMeta ? cloned : cloned.styles;
}

function sanitizeTemplateHex_(val, fallback) {
  const s = String(val || "").trim();
  return /^#[0-9a-f]{6}$/i.test(s) ? s.toLowerCase() : fallback;
}

function sanitizeTemplateStylesPayload_(stylesObj, fallbackCond = []) {
  const rawBlocks = Array.isArray(stylesObj?.blocks) ? stylesObj.blocks.slice(0, 100) : [];
  const blocks = rawBlocks.map((blk) => {
    const rawRows = Array.isArray(blk?.rows) ? blk.rows.slice(0, 250) : [];
    const safeRows = rawRows.map((rowArr) =>
      (Array.isArray(rowArr) ? rowArr.slice(0, 60) : []).map((cell) => {
        const c = cell && typeof cell === "object" ? cell : {};
        return {
          bg: sanitizeTemplateHex_(c.bg, "#ffffff"),
          fg: sanitizeTemplateHex_(c.fg, "#000000"),
          bold: Boolean(c.bold),
          italic: Boolean(c.italic),
          underline: Boolean(c.underline),
          fontSize: Math.max(6, Math.min(36, Number(c.fontSize) || 10)),
          fontFamily: String(c.fontFamily || "Arial").slice(0, 60),
          align: ["LEFT", "CENTER", "RIGHT", ""].includes(String(c.align || "").toUpperCase())
            ? String(c.align || "").toUpperCase()
            : "",
          valign: ["TOP", "MIDDLE", "BOTTOM"].includes(String(c.valign || "").toUpperCase())
            ? String(c.valign || "").toUpperCase()
            : "MIDDLE",
        };
      })
    );
    return {
      ...(blk && typeof blk === "object" ? { code: String(blk.code || "").slice(0, 64), range: String(blk.range || "").slice(0, 64), startRow: Number(blk.startRow) || 0, startCol: Number(blk.startCol) || 0 } : { startRow: 0, startCol: 0 }),
      rows: safeRows,
    };
  });
  const conditionalFormats = Array.isArray(stylesObj?.conditionalFormats)
    ? stylesObj.conditionalFormats.slice(0, 200)
    : fallbackCond;
  return { blocks, conditionalFormats };
}

/**
 * Persists edited template styles to Supabase `system_config` so they take effect across
 * both localhost and serverless deployments.
 */
export async function saveMgmtRepTemplateStyles(stylesObj = {}) {
  const sb = getSupabaseAdmin();
  if (!sb) throw new Error("Supabase is not configured.");
  if (!Array.isArray(stylesObj?.blocks)) {
    throw new Error("Invalid template styles payload: blocks array is required.");
  }
  const bundled = getTemplateStyles_();
  const nowIso = new Date().toISOString();
  const sanitized = sanitizeTemplateStylesPayload_(stylesObj, bundled.conditionalFormats || []);
  const valueToSave = {
    styleDefaultsVersion: CURRENT_TEMPLATE_STYLE_DEFAULTS_VERSION,
    blocks: sanitized.blocks,
    conditionalFormats: sanitized.conditionalFormats,
    updatedAt: nowIso,
  };
  const { error } = await sb
    .from("system_config")
    .upsert(
      { key: MGMT_REP_TEMPLATE_STYLES_KEY, value: valueToSave, updated_at: nowIso },
      { onConflict: "key" }
    );
  if (error) {
    console.warn("[mgmtRepEngine] saveMgmtRepTemplateStyles error:", error.message);
    throw new Error("Failed to save template styles.");
  }
  invalidateTemplateStylesCache();
  return { styles: cloneTemplateStylesObj_(valueToSave), isCustomised: true, updatedAt: nowIso };
}

/**
 * Deletes the Supabase override so table formatting reverts to the bundled default snapshot.
 */
export async function resetMgmtRepTemplateStyles() {
  const sb = getSupabaseAdmin();
  if (!sb) throw new Error("Supabase is not configured.");
  const { error } = await sb
    .from("system_config")
    .delete()
    .eq("key", MGMT_REP_TEMPLATE_STYLES_KEY);
  if (error) {
    console.warn("[mgmtRepEngine] resetMgmtRepTemplateStyles error:", error.message);
    throw new Error("Failed to reset template styles.");
  }
  invalidateTemplateStylesCache();
  return { styles: getTemplateStyles_(), isCustomised: false, updatedAt: null };
}

// ============================================================================
// DATE, NUMBER & FORMATTING HELPERS
// ============================================================================

export function parseNumber(val) {
  if (val === null || val === undefined || val === "") return 0;
  if (typeof val === "number") return Number.isFinite(val) ? val : 0;
  const s = String(val).trim();
  if (!s || s === "-" || s === "—" || s.startsWith("#")) return 0;
  const isParenNeg = /^\(.*\)$/.test(s);
  const cleaned = s.replace(/[£$€,\s▲▼+]/g, "").replace(/%/g, "").replace(/^\((.*)\)$/, "$1");
  const n = Number(cleaned);
  if (!Number.isFinite(n)) return 0;
  return isParenNeg ? -Math.abs(n) : n;
}

export function hasNumericValue(val) {
  if (val === null || val === undefined || val === "") return false;
  if (typeof val === "number") return Number.isFinite(val);
  const s = String(val).trim();
  if (!s || s.startsWith("#")) return false;
  const cleaned = s.replace(/[£$€,\s▲▼+]/g, "").replace(/%/g, "").replace(/^\((.*)\)$/, "$1");
  return cleaned !== "" && Number.isFinite(Number(cleaned));
}

function roundCommercial_(n) {
  return n < 0 ? -Math.round(Math.abs(n)) : Math.round(n);
}

const YEAR0_SUMMARY_ROW_INDICES_0 = [3, 8, 11, 12, 15, 17, 22, 23, 25, 29];

function hasNonZeroYear0Summary_(grid) {
  if (!Array.isArray(grid) || grid.length === 0) return false;
  for (const r0 of YEAR0_SUMMARY_ROW_INDICES_0) {
    const row = grid[r0];
    if (!Array.isArray(row)) continue;
    for (let c0 = 6; c0 <= 17; c0++) {
      const v = row[c0];
      if (hasNumericValue(v) && Math.abs(parseNumber(v)) > 0.005) {
        return true;
      }
    }
  }
  return false;
}

function detectHasNBToFindForMgmtRep_(dashGrid = [], dashUnfmt = [], year0Grid = []) {
  let nbRow0 = 5;
  if (!isNBToFindLabel(dashGrid?.[5]?.[0])) {
    const foundIdx = Array.isArray(dashGrid)
      ? dashGrid.findIndex((r) => isNBToFindLabel(r?.[0]))
      : -1;
    nbRow0 = foundIdx >= 0 ? foundIdx : 5;
  }

  const rowHasNonZeroFromCol1_ = (rowArr) => {
    if (!Array.isArray(rowArr)) return false;
    for (let c0 = 1; c0 < rowArr.length; c0++) {
      const raw = rowArr[c0];
      if (typeof raw === "number") {
        if (Number.isFinite(raw) && Math.abs(raw) >= 0.005) return true;
      } else if (raw !== null && raw !== undefined && String(raw).trim() !== "") {
        if (hasNumericValue(raw) && Math.abs(parseNumber(raw)) >= 0.005) return true;
      }
    }
    return false;
  };

  let y0NbRow = null;
  if (Array.isArray(year0Grid) && year0Grid.length > 0) {
    if (isNBToFindLabel(year0Grid[5]?.[0])) {
      y0NbRow = year0Grid[5];
    } else {
      for (let r0 = 0; r0 < Math.min(year0Grid.length, 41); r0++) {
        if (isNBToFindLabel(year0Grid[r0]?.[0])) {
          y0NbRow = year0Grid[r0];
          break;
        }
      }
    }
  }
  if (y0NbRow && rowHasNonZeroFromCol1_(y0NbRow)) return true;

  if (rowHasNonZeroFromCol1_(dashUnfmt?.[nbRow0]) || rowHasNonZeroFromCol1_(dashGrid?.[nbRow0])) {
    return true;
  }

  return false;
}

export function formatCurrencyGBP(val, showZero = true) {
  if (val === null || val === undefined || val === "") return "";
  const n = typeof val === "number" ? val : parseNumber(val);
  if (!Number.isFinite(n)) return "";
  if (Math.abs(n) < 0.0001 && !showZero) return "";
  const rounded = roundCommercial_(n);
  if (rounded === 0) return "£0";
  const sign = rounded < 0 ? "-" : "";
  return `${sign}£${Math.abs(rounded).toLocaleString("en-GB")}`;
}

export function formatPercentWhole(val) {
  if (val === null || val === undefined || val === "") return "";
  let n;
  if (typeof val === "number") {
    n = val;
  } else {
    const s = String(val).trim();
    if (!s || s.startsWith("#")) return "";
    if (s.includes("%")) {
      n = parseNumber(s) / 100;
    } else {
      n = parseNumber(s);
    }
  }
  if (!Number.isFinite(n)) return "";
  return `${roundCommercial_(n * 100)}%`;
}

export function parseRatioValue(val) {
  if (val === null || val === undefined || val === "") return 0;
  if (typeof val === "number") return Number.isFinite(val) ? val : 0;
  const s = String(val).trim();
  if (!s || s.startsWith("#")) return 0;
  const n = parseNumber(s);
  return s.includes("%") ? n / 100 : n;
}

const OVERHEAD_PROTO_KEYS = new Set(["__proto__", "constructor", "prototype"]);

export function normalizeOverheadCategoryKey(name) {
  return String(name ?? "").trim().replace(/\s+/g, " ").toLowerCase();
}

export function buildOverheadCategoryAnchorKey(name, occurrenceIndex = 1) {
  const norm = normalizeOverheadCategoryKey(name);
  if (!norm) return "";
  const occ = Number(occurrenceIndex);
  return Number.isFinite(occ) && occ > 1 ? `${norm}::${Math.floor(occ)}` : norm;
}

export function parseAndNormalizeOverheadAnchorKey(raw) {
  const s = String(raw ?? "").trim();
  if (!s) return "";
  const m = s.match(/^(.*?)::(\d+)$/);
  if (m) {
    const baseNorm = normalizeOverheadCategoryKey(m[1]);
    const occ = parseInt(m[2], 10);
    return baseNorm ? buildOverheadCategoryAnchorKey(baseNorm, occ) : "";
  }
  return normalizeOverheadCategoryKey(s);
}

export function formatSnapshotDeltaArrow(pctVal) {
  if (pctVal === null || pctVal === undefined || pctVal === "") return "";
  const n = typeof pctVal === "number" ? pctVal : parseNumber(pctVal);
  if (!Number.isFinite(n)) return "";
  const roundedPct = roundCommercial_(n * 100);
  if (n >= 0) {
    return `▲ ${roundedPct}% `;
  }
  return `▼ ${roundedPct}% `;
}

export function parseMonthInfo(raw) {
  if (raw === null || raw === undefined || raw === "") return null;
  const s = String(raw).trim();
  const serialNum = typeof raw === "number" ? raw : (/^\d{5}(?:\.\d+)?$/.test(s) ? Number(s) : NaN);
  if (Number.isFinite(serialNum) && serialNum > 25000 && serialNum < 80000) {
    const utcMs = Math.round((serialNum - 25569) * 86400 * 1000);
    const d = new Date(utcMs);
    return { year: d.getUTCFullYear(), month: d.getUTCMonth() + 1 };
  }
  // YYYY-MM or ISO timestamp (e.g. YYYY-MM-DDTHH:mm:ssZ)
  let m = s.match(/^(\d{4})-(\d{1,2})(?:-\d{1,2})?(?:[T\s].*)?$/);
  if (m) return { year: Number(m[1]), month: Number(m[2]) };

  // UK slash dates DD/MM/YYYY or D/M/YY
  m = s.match(/^(\d{1,2})\/(\d{1,2})\/(\d{2,4})$/);
  if (m) {
    const mon = Number(m[2]);
    let yr = Number(m[3]);
    if (yr < 100) yr += 2000;
    if (mon >= 1 && mon <= 12) return { year: yr, month: mon };
  }

  // 1-Jan-2026 or 01-Oct-26
  m = s.match(/^(\d{1,2})[-\/\s]([A-Za-z]{3,9})[-\/\s](\d{2,4})$/);
  if (m) {
    const mIdx = MONTH_ABBR.findIndex((a) => a.toLowerCase() === m[2].slice(0, 3).toLowerCase());
    if (mIdx >= 0) {
      let yr = Number(m[3]);
      if (yr < 100) yr += 2000;
      return { year: yr, month: mIdx + 1 };
    }
  }

  // Oct 2026 or Oct 26 or October 2026
  m = s.match(/^([A-Za-z]{3,9})[\s\-\/](\d{2,4})$/);
  if (m) {
    const mIdx = MONTH_ABBR.findIndex((a) => a.toLowerCase() === m[1].slice(0, 3).toLowerCase());
    if (mIdx >= 0) {
      let yr = Number(m[2]);
      if (yr < 100) yr += 2000;
      return { year: yr, month: mIdx + 1 };
    }
  }
  return null;
}

export function monthIndex(ym) {
  if (!ym) return -1;
  return ym.year * 12 + (ym.month - 1);
}

export function addMonths(ym, delta) {
  const total = ym.year * 12 + (ym.month - 1) + delta;
  const year = Math.floor(total / 12);
  const month = (total % 12) + 1;
  return { year, month };
}

export function formatShortMonth(ym) {
  if (!ym) return "";
  return `${MONTH_ABBR[ym.month - 1]} ${String(ym.year).slice(-2)}`;
}

export function formatLongMonth(ym) {
  if (!ym) return "";
  return `${MONTH_ABBR[ym.month - 1]} ${ym.year}`;
}

export function formatDateDMonY(ym) {
  if (!ym) return "";
  return `1-${MONTH_ABBR[ym.month - 1]}-${ym.year}`;
}

/**
 * Formats a Google Sheets / Excel serial date number (e.g. 46296 or "46296") as "Oct 26" (or "Oct 2026" if useLong).
 * Leaves non-serial strings untouched.
 */
export function formatSerialDateIfNumeric(val, useLong = false) {
  if (val === null || val === undefined || val === "") return "";
  if (typeof val === "number") {
    if (Number.isFinite(val) && val > 25000 && val < 80000) {
      const ym = parseMonthInfo(val);
      if (ym) return useLong ? formatLongMonth(ym) : formatShortMonth(ym);
    }
    return String(val);
  }
  const s = String(val).trim();
  if (/^\d{5}(?:\.\d+)?$/.test(s)) {
    const num = Number(s);
    if (num > 25000 && num < 80000) {
      const ym = parseMonthInfo(num);
      if (ym) return useLong ? formatLongMonth(ym) : formatShortMonth(ym);
    }
  }
  return s;
}

export function ymToSerialFirstOfMonth(ym) {
  if (!ym) return 0;
  const utcMs = Date.UTC(ym.year, ym.month - 1, 1);
  return Math.round(utcMs / 86400000) + 25569;
}

export function ymToSerialEndOfMonth(ym) {
  if (!ym) return 0;
  const utcMs = Date.UTC(ym.year, ym.month, 0);
  return Math.round(utcMs / 86400000) + 25569;
}

export function parseA1RangeCoords(rangeA1 = "") {
  const clean = String(rangeA1 || "").replace(/^.*!/, "").trim();
  const m = clean.match(/^([A-Z]+)(\d+)(?::([A-Z]+)(\d+))?$/i);
  if (!m) return null;
  const colToIdx0 = (letters) => {
    let n = 0;
    for (const ch of letters.toUpperCase()) {
      n = n * 26 + (ch.charCodeAt(0) - 64);
    }
    return n - 1;
  };
  const startCol0 = colToIdx0(m[1]);
  const startRow0 = Number(m[2]) - 1;
  const endCol0 = m[3] ? colToIdx0(m[3]) : startCol0;
  const endRow0 = m[4] ? Number(m[4]) - 1 : startRow0;
  return { startRow0, endRow0, startCol0, endCol0 };
}

// ============================================================================
// CORE MGMTREP DYNAMIC GRID CALCULATOR
// ============================================================================

/**
 * Computes the complete MgmtRep 2D display grid (1-indexed rows up to 2620)
 * directly from Client Sheet tabs + Supabase Master grids.
 */
export async function computeNativeMgmtRepForClient({
  sheets,
  clientId = null,
  clientName = "",
  clientSheetId,
  masterSheetId = null,
  reportMonthKey = "",
  checkedCategoriesOverride = null,
  persistToSupabase = true,
  forceMode = null,
}) {
  const sb = getSupabaseAdmin();
  const cleanClientSheetIdInput = unwrapSheetId(clientSheetId || "");
  const cleanMasterSheetIdInput = unwrapSheetId(masterSheetId || "");

  // 1. Resolve client context in Supabase & enforce multi-parameter tenant binding
  const ctx = await resolveSupabaseSheetContext({
    clientName: clientName || undefined,
    spreadsheetId: cleanClientSheetIdInput || cleanMasterSheetIdInput || undefined,
  });
  if (ctx?.clientId) {
    if (clientId && String(clientId).trim() !== String(ctx.clientId).trim()) {
      throw new Error("Tenant mismatch: clientId does not match resolved client.");
    }
    if (clientName && ctx.clientName && String(clientName).trim().toLowerCase() !== String(ctx.clientName).trim().toLowerCase()) {
      throw new Error("Tenant mismatch: clientName does not match resolved client.");
    }
    if (cleanClientSheetIdInput && ctx.clientSheetId && !isVirtualSupabaseSheetId(cleanClientSheetIdInput) && !isVirtualSupabaseSheetId(ctx.clientSheetId) && cleanClientSheetIdInput !== unwrapSheetId(ctx.clientSheetId)) {
      throw new Error("Tenant mismatch: clientSheetId does not match resolved client.");
    }
    if (cleanMasterSheetIdInput && ctx.masterSheetId && !isVirtualSupabaseSheetId(cleanMasterSheetIdInput) && !isVirtualSupabaseSheetId(ctx.masterSheetId) && cleanMasterSheetIdInput !== unwrapSheetId(ctx.masterSheetId)) {
      throw new Error("Tenant mismatch: masterSheetId does not match resolved client.");
    }
  }
  const resolvedClientId = ctx?.clientId || clientId || null;
  const resolvedClientName = ctx?.clientName || clientName || "";
  const resolvedClientSheetId = ctx?.clientSheetId || cleanClientSheetIdInput;

  const l1CacheKey = resolvedClientName
    ? `${resolvedClientName.trim().toLowerCase()}::${String(reportMonthKey || "").trim()}`
    : "";
  if (l1CacheKey && !checkedCategoriesOverride && forceMode !== "grid") {
    const hit = _mgmtRepL1Cache.get(l1CacheKey);
    if (hit && hit.expiresAt > Date.now() && hit.value) {
      return {
        ...hit.value,
        mgmtGrid: hit.value.mgmtGrid.map((r) => (Array.isArray(r) ? [...r] : [])),
      };
    }
  }

  const useRelational =
    forceMode !== "grid" &&
    (forceMode === "relational" ||
      Boolean(
        ctx?.clientId &&
        (ctx.gridStorageRetired ||
          (ctx.clientMode === "supabase" &&
            (ctx.phase9CalcMode === "pure_relational" ||
              ctx.financialsReadMode === "relational")))
      ));
  const isNativeMasterCompute = Boolean(
    ctx &&
    (["native", "relational"].includes(ctx.masterComputeMode) ||
      ctx.gridStorageRetired ||
      ctx.phase9CalcMode === "pure_relational" ||
      useRelational)
  );

  // 2 & 3. Load Master tabs + Client Sheet tabs in parallel
  const clientRanges = [
    "Dashboard!A1:BO150",
    "Budget!A1:BO325",
    "Outgoings!A1:BC235",
    "Cash!A1:BS80",
    "Monthly!A1:O2800",
  ];

  const loadMasterPromise = (async () => {
    const mg = {};
    const savedOverheadPromise = (async () => {
      if (!sb || !resolvedClientName) return;
      try {
        const { data: eomCfg } = await sb
          .from("system_config")
          .select("value")
          .eq("key", "eom_reporting_control_state")
          .maybeSingle();
        const cfgMap = eomCfg?.value?.configsByClient;
        if (cfgMap && typeof cfgMap === "object" && !Array.isArray(cfgMap)) {
          const targetLower = String(resolvedClientName).trim().toLowerCase();
          for (const [k, conf] of Object.entries(cfgMap)) {
            if (OVERHEAD_PROTO_KEYS.has(k) || OVERHEAD_PROTO_KEYS.has(k.toLowerCase())) continue;
            if (String(k).trim().toLowerCase() === targetLower && conf && typeof conf === "object") {
              if (Array.isArray(conf.overheadCheckedCategories)) {
                mg._savedOverheadCheckedCategories = conf.overheadCheckedCategories;
              }
              break;
            }
          }
        }
      } catch (err) {
        console.warn("[mgmtRepEngine] Saved overhead selections load warning:", err?.message || err);
      }
    })();

    if (ctx && isNativeMasterCompute) {
      try {
        const {
          loadMasterContextTabFromConfig,
          loadPersistedOrEvaluateMasterComparisonTab,
        } = await import("./nativeMasterComparisonService.js");
        const [kiGrid, tcGrid] = await Promise.all([
          loadMasterContextTabFromConfig(ctx, "KeyInfo"),
          loadPersistedOrEvaluateMasterComparisonTab(ctx, "TimeComp"),
        ]);
        if (Array.isArray(kiGrid) && kiGrid.length > 0) mg.KeyInfo = kiGrid;
        if (Array.isArray(tcGrid) && tcGrid.length > 0) mg.TimeComp = tcGrid;
      } catch (err) {
        console.warn("[mgmtRepEngine] Native master tab load warning:", err?.message || err);
      }
    }

    // Load immutable bundled MgmtRep template labels (zero legacy master_mgmt_rep_grid reads)
    const tpl = getBundledMgmtRepTemplate_();
    if (Array.isArray(tpl?.values_grid)) {
      mg.MgmtRep = tpl.values_grid;
      mg._isTemplateMgmtRepFallback = true;
    }
    await savedOverheadPromise;
    return mg;
  })();

  let masterGrids;
  let dashGrid;
  let budgetGrid;
  let outgoingsGrid;
  let cashGrid;
  let monthlyGrid;
  let dashUnfmt;
  let budgetUnfmt;
  let outgoingsUnfmt;
  let cashUnfmt;
  let monthlyUnfmt;
  let confLeadCol;
  let confDatesVals;
  let pipeLeadCol;
  let pipeDatesVals;
  let relJobRecognitions = null;
  let relJobsBundle = null;
  let relTki = null;
  let relSheetFyStart = "";
  const outOverflowExpenseRows1 = [];
  const budOverflowExpenseRows1 = [];
  const mgmtRepEntities = {
    overheadTableRows: [],
    monthActiveClients: [],
    ytdActiveClients: [],
    bookingsByLeadSource: [],
    pipelineByLeadSource: [],
    staffUtilisationRows: [],
  };

  if (useRelational && ctx?.clientId) {
    const [
      tkiMod,
      jobsMod,
      jobVecMod,
      layoutMod,
      stage5Mod,
      stage6Mod,
      calcsMod,
    ] = await Promise.all([
      import("./tenantKeyInfoService.js"),
      import("./relationalJobsService.js"),
      import("./calcEngine/jobVectors.js"),
      import("./phase8BridgeLayoutService.js"),
      import("./stage5SchemaStatus.js"),
      import("./stage6SchemaStatus.js"),
      import("./calcEngine/outgoingsCalc.js"),
    ]);

    const [
      loadedMaster,
      tki,
      finMeta,
      stmtDashRows,
      cashRows,
      year0Rows,
      outgoingItems,
      budgetItems,
      nbRowRes,
      jobsBundle,
      s5Status,
    ] = await Promise.all([
      loadMasterPromise,
      tkiMod.loadTenantKeyInfo(ctx.clientId, { supabase: sb }).catch(() => null),
      stage6Mod.loadTenantFinancialTabMeta(ctx.clientId, { supabase: sb }).catch(() => ({ tab_meta: {} })),
      fetchAllMgmtRepPages_((from, to) =>
        sb
          .from("pulse_financial_statements")
          .select("row_index, line_label, fy1_months, fy1_total, fy2_months, fy2_total, fy3_months, fy3_total, raw_row")
          .eq("client_id", ctx.clientId)
          .eq("statement_type", "dashboard")
          .order("row_index", { ascending: true })
          .range(from, to)
      ),
      fetchAllMgmtRepPages_((from, to) =>
        sb
          .from("pulse_cashflow_lines")
          .select("row_index, line_label, raw_row")
          .eq("client_id", ctx.clientId)
          .order("row_index", { ascending: true })
          .range(from, to)
      ),
      fetchAllMgmtRepPages_((from, to) =>
        sb
          .from("pulse_year0_lines")
          .select("row_index, line_label, fy0_months, fy0_total, raw_row")
          .eq("client_id", ctx.clientId)
          .order("row_index", { ascending: true })
          .range(from, to)
      ),
      fetchAllMgmtRepPages_((from, to) =>
        sb
          .from("pulse_outgoing_items")
          .select("sheet_row_num, section, name, vat_applicable, invoice_timing, payment_timing, delivery_pct, monthly_amounts, monthly_ym_amounts, fy_totals, raw_scalars")
          .eq("client_id", ctx.clientId)
          .order("sheet_row_num", { ascending: true })
          .range(from, to)
      ),
      fetchAllMgmtRepPages_((from, to) =>
        sb
          .from("pulse_budget_items")
          .select("sheet_row_num, fy_start_ym, section, name, equiv_salary, start_date, end_date, delivery_pct, making_up_cos_pct, monthly_values, monthly_ym_values, fy_totals, raw_scalars")
          .eq("client_id", ctx.clientId)
          .order("sheet_row_num", { ascending: true })
          .range(from, to)
      ),
      sb
        .from("pulse_nb_to_find")
        .select("outgoings_rollups, budget_rollups")
        .eq("client_id", ctx.clientId)
        .maybeSingle(),
      jobsMod.preloadClientRelationalJobsBundle(ctx, {
        includeConfirmed: true,
        includePipeline: true,
      }),
      stage5Mod.checkStage5SchemaStatus({ supabase: sb }).catch(() => ({ stage5Ready: false })),
    ]);

    masterGrids = loadedMaster;
    relTki = tki;
    relJobsBundle = jobsBundle;
    if (tki) {
      relSheetFyStart = tkiMod.resolveSheetFyStartDate(tki) || "";
      masterGrids.KeyInfo = tkiMod.patchMasterGridsFromTenantKeyInfo(tki, {}).masterKeyInfoGrid;
    }

    const relYear0Grid = buildStatementRawGrid_(year0Rows, 205, 85, { year0: true });
    if (hasNonZeroYear0Summary_(relYear0Grid) || !Array.isArray(masterGrids.Year0Data) || masterGrids.Year0Data.length === 0) {
      masterGrids.Year0Data = relYear0Grid;
    }

    const dashNotes = finMeta?.tab_meta?.Dashboard?.notes_grid || {};
    const cashNotes = finMeta?.tab_meta?.Cash?.notes_grid || {};
    const rawDash = buildStatementRawGrid_(stmtDashRows, 150, 67, { statementKind: "dashboard" });
    const rawCash = buildStatementRawGrid_(cashRows, 80, 71, { statementKind: "cash" });

    const nbData = nbRowRes?.data || {};
    const ymLookups = layoutMod.buildClientHeaderYmLookups({
      rollups: {
        _outgoingsRollups: nbData?.outgoings_rollups,
        _budgetRollups: nbData?.budget_rollups,
      },
    });
    if (ymLookups && tki) {
      const fallbackCal = tki.bridgeFyCalendar || tki.fyCalendar;
      const fallbackMonths = Array.isArray(fallbackCal?.months) ? fallbackCal.months : [];
      for (const tabLook of [ymLookups.Outgoings, ymLookups.Budget]) {
        if (!tabLook || tabLook.colToYm.size > 0) continue;
        for (let m = 0; m < Math.min(36, fallbackMonths.length); m++) {
          const ym = String(fallbackMonths[m]?.ym || "").trim();
          if (!/^\d{4}-\d{2}$/.test(ym)) continue;
          const col0 = m < 12 ? 6 + m : m < 24 ? 21 + (m - 12) : 36 + (m - 24);
          tabLook.colToYm.set(col0, ym);
          if (!tabLook.ymToCol.has(ym)) tabLook.ymToCol.set(ym, col0);
        }
      }
    }
    const applySparse = (targetGrid, rowsObj) => {
      if (!rowsObj || typeof rowsObj !== "object") return;
      for (const [rKey, rowMap] of Object.entries(rowsObj)) {
        const r0 = parseInt(rKey, 10);
        if (!Number.isInteger(r0) || r0 < 0 || r0 >= targetGrid.length || !rowMap || typeof rowMap !== "object") continue;
        for (const [cKey, val] of Object.entries(rowMap)) {
          const c0 = parseInt(cKey, 10);
          if (Number.isInteger(c0) && c0 >= 0 && val !== undefined && val !== null && val !== "") {
            while (targetGrid[r0].length <= c0) targetGrid[r0].push("");
            targetGrid[r0][c0] = val;
          }
        }
      }
    };
    const seedHeaderSerials = (targetGrid, colToYmMap) => {
      if (!(colToYmMap instanceof Map) || colToYmMap.size === 0) return;
      for (const [c0, ym] of colToYmMap.entries()) {
        if (!/^\d{4}-\d{2}$/.test(ym)) continue;
        if (targetGrid[0][c0] !== undefined && targetGrid[0][c0] !== null && targetGrid[0][c0] !== "") continue;
        const [yy, mm] = ym.split("-").map(Number);
        const ser = Math.floor((Date.UTC(yy, mm - 1, 1) - Date.UTC(1899, 11, 30)) / 86400000);
        while (targetGrid[0].length <= c0) targetGrid[0].push("");
        targetGrid[0][c0] = ser;
      }
    };

    const rawOut = Array.from({ length: 235 }, () => []);
    applySparse(rawOut, nbData?.outgoings_rollups?.rows);
    seedHeaderSerials(rawOut, ymLookups?.Outgoings?.colToYm);
    const outOccupied = new Set();
    const outPlaced = [];
    const outUnpinned = [];
    for (const it of outgoingItems || []) {
      const rn = it.sheet_row_num != null && it.sheet_row_num !== "" ? Number(it.sheet_row_num) : NaN;
      if (Number.isInteger(rn) && rn >= 1 && rn <= 235) {
        outOccupied.add(rn - 1);
        outPlaced.push({ it, r0: rn - 1 });
      } else if (it.sheet_row_num == null) {
        outUnpinned.push(it);
      }
    }
    const outSecRanges = {
      contractor: [12, 109],
      making_up_cos: [110, 110],
      dividend: [117, 118],
      expense: [125, 222],
    };
    let nextOutOverflowR0 = 320;
    for (const it of outUnpinned) {
      const sec = String(it?.section || "expense").trim().toLowerCase();
      const isDep = sec === "expense" && /^depreciation\s+expense$/i.test(String(it?.name || "").trim());
      let slot = -1;
      if (isDep && !outOccupied.has(223)) {
        slot = 223;
      } else {
        const [rMin, rMax] = outSecRanges[sec] || [125, 222];
        for (let cand = rMin; cand <= rMax; cand++) {
          if (!outOccupied.has(cand)) {
            slot = cand;
            break;
          }
        }
        if (slot === -1 && sec === "expense" && !outOccupied.has(223)) slot = 223;
      }
      if (slot === -1) {
        slot = nextOutOverflowR0++;
        if (sec === "expense") outOverflowExpenseRows1.push(slot + 1);
      }
      outOccupied.add(slot);
      while (rawOut.length <= slot) rawOut.push([]);
      outPlaced.push({ it, r0: slot });
    }
    for (const { it, r0 } of outPlaced) {
      if (r0 < 0) continue;
      while (rawOut.length <= r0) rawOut.push([]);
      const rs = it.raw_scalars && typeof it.raw_scalars === "object" ? it.raw_scalars : {};
      const semM = it.monthly_ym_amounts && Object.keys(it.monthly_ym_amounts).length > 0 && ymLookups?.Outgoings?.ymToCol
        ? layoutMod.convertYmMapToColMap(it.monthly_ym_amounts, ymLookups.Outgoings.ymToCol)
        : null;
      const mergedM = { ...(it.monthly_amounts || {}), ...(semM || {}) };
      const scalarFallback = { 0: it.name || "", 1: it.vat_applicable || "", 2: it.invoice_timing || "", 3: it.payment_timing || "", 4: it.delivery_pct ?? "" };
      for (let c = 0; c <= 5; c++) {
        const hasRawKey = Object.prototype.hasOwnProperty.call(rs, String(c));
        const v = c <= 4
          ? pickTypedOverRawValue({
              typedVal: scalarFallback[c],
              rawVal: rs[String(c)],
              hasRaw: hasRawKey,
              suppressZeroWithoutRaw: c === 4,
            })
          : (hasRawKey ? rs[String(c)] : "");
        if (v !== undefined && v !== null && v !== "") {
          while (rawOut[r0].length <= c) rawOut[r0].push("");
          rawOut[r0][c] = v;
        }
      }
      for (const [cStr, v] of Object.entries(mergedM)) {
        const c = parseInt(cStr, 10);
        if (Number.isInteger(c) && c >= 0 && c < 55 && v !== undefined && v !== null && v !== "") {
          while (rawOut[r0].length <= c) rawOut[r0].push("");
          rawOut[r0][c] = v;
        }
      }
      for (const b of MGMT_REP_YEAR_MONTH_BANDS) {
        let tv = it.fy_totals?.[String(b.fyIndex)];
        if (tv === undefined || tv === null || tv === "") {
          let bandSum = 0;
          let hasAny = false;
          for (let m = 0; m < b.count; m++) {
            const mv = Number(rawOut[r0]?.[b.startCol + m]);
            if (Number.isFinite(mv) && rawOut[r0]?.[b.startCol + m] !== "" && rawOut[r0]?.[b.startCol + m] !== null && rawOut[r0]?.[b.startCol + m] !== undefined) {
              bandSum += mv;
              hasAny = true;
            }
          }
          if (hasAny) tv = bandSum;
        }
        if (tv !== undefined && tv !== null && tv !== "" && b.totalCol < 55) {
          while (rawOut[r0].length <= b.totalCol) rawOut[r0].push("");
          rawOut[r0][b.totalCol] = tv;
        }
      }
    }

    const rawBud = Array.from({ length: 325 }, () => []);
    applySparse(rawBud, nbData?.budget_rollups?.rows);
    seedHeaderSerials(rawBud, ymLookups?.Budget?.colToYm);
    const budMod = await import("../utils/budgetCalcHelper.js");
    const budPerFy = budMod.isBudgetPerFyEnabled(budgetItems, nbData?.budget_rollups);
    const budFyStartYms = [
      String(ymLookups?.Budget?.colToYm?.get(6) || "").trim(),
      String(ymLookups?.Budget?.colToYm?.get(21) || "").trim(),
      String(ymLookups?.Budget?.colToYm?.get(36) || "").trim(),
    ];
    const budOccupied = new Set();
    const budOccupiedByFy = [new Set(), new Set(), new Set()];
    const budPlaced = [];
    const budUnpinned = [];
    for (const it of budgetItems || []) {
      const rn = it.sheet_row_num != null && it.sheet_row_num !== "" ? Number(it.sheet_row_num) : NaN;
      const isPerFyIt = budPerFy && budMod.isPerFyBudgetSection(it?.section, rn);
      const fyIdx = isPerFyIt ? budFyStartYms.indexOf(String(it?.fy_start_ym || "").trim()) : -1;
      if (isPerFyIt && fyIdx < 0) continue;
      if (Number.isInteger(rn) && rn >= 1 && rn <= 325) {
        if (isPerFyIt) budOccupiedByFy[fyIdx].add(rn - 1);
        else budOccupied.add(rn - 1);
        budPlaced.push({ it, r0: rn - 1, isPerFyIt, fyIdx });
      } else if (it.sheet_row_num == null) {
        budUnpinned.push({ it, isPerFyIt, fyIdx });
      }
    }
    const budSecRanges = {
      salary: [57, 111],
      contractor: [125, 140],
      expenses: [148, 250],
      expense: [148, 250],
    };
    let nextBudOverflowR0 = 330;
    for (const { it, isPerFyIt, fyIdx } of budUnpinned) {
      const sec = String(it?.section || "expenses").trim().toLowerCase();
      const [rMin, rMax] = budSecRanges[sec] || [148, 250];
      const occSet = isPerFyIt ? budOccupiedByFy[fyIdx] : budOccupied;
      let slot = -1;
      for (let cand = rMin; cand <= rMax; cand++) {
        if (!occSet.has(cand)) {
          slot = cand;
          break;
        }
      }
      if (slot === -1) {
        slot = nextBudOverflowR0++;
        if (sec === "expense" || sec === "expenses") budOverflowExpenseRows1.push(slot + 1);
      }
      occSet.add(slot);
      while (rawBud.length <= slot) rawBud.push([]);
      budPlaced.push({ it, r0: slot, isPerFyIt, fyIdx });
    }
    for (const { it, r0, isPerFyIt, fyIdx } of budPlaced) {
      if (r0 < 0) continue;
      while (rawBud.length <= r0) rawBud.push([]);
      const metaCols = isPerFyIt ? budMod.getBudgetFyMetaCols(fyIdx, true) : budMod.getBudgetFyMetaCols(0, false);
      const rs = it.raw_scalars && typeof it.raw_scalars === "object" ? it.raw_scalars : {};
      const semM = it.monthly_ym_values && Object.keys(it.monthly_ym_values).length > 0 && ymLookups?.Budget?.ymToCol
        ? layoutMod.convertYmMapToColMap(it.monthly_ym_values, ymLookups.Budget.ymToCol)
        : null;
      const mergedM = { ...(it.monthly_values || {}), ...(semM || {}) };
      const scalarFallback = {
        0: it.name || "",
        1: it.section === "salary" ? (it.equiv_salary ?? "") : (it.section === "making_up_cos" ? (it.making_up_cos_pct ?? "") : ""),
        2: it.start_date || "",
        3: it.end_date || "",
        4: it.delivery_pct ?? "",
      };
      for (let c = 0; c <= 4; c++) {
        const hasRawKey = Object.prototype.hasOwnProperty.call(rs, String(c));
        const v = pickTypedOverRawValue({
          typedVal: scalarFallback[c],
          rawVal: rs[String(c)],
          hasRaw: hasRawKey,
          isDateCol: c === 2 || c === 3,
          suppressZeroWithoutRaw: c === 1 || c === 4,
        });
        const targetC =
          c === 0
            ? metaCols.nameCol
            : c === 1
              ? metaCols.equivCol
              : c === 2
                ? metaCols.startCol
                : c === 3
                  ? metaCols.endCol
                  : metaCols.delCol;
        if (v !== undefined && v !== null && v !== "") {
          while (rawBud[r0].length <= targetC) rawBud[r0].push("");
          rawBud[r0][targetC] = v;
        }
      }
      for (const [cStr, v] of Object.entries(mergedM)) {
        const c = parseInt(cStr, 10);
        const inBand = !isPerFyIt || (c >= metaCols.monthStartCol && c < metaCols.monthStartCol + 12);
        if (inBand && Number.isInteger(c) && c >= 0 && c < 77 && v !== undefined && v !== null && v !== "") {
          while (rawBud[r0].length <= c) rawBud[r0].push("");
          rawBud[r0][c] = v;
        }
      }
      const bandsToWrite = isPerFyIt
        ? MGMT_REP_YEAR_MONTH_BANDS.filter((b) => Number(b.fyIndex) === fyIdx + 1)
        : MGMT_REP_YEAR_MONTH_BANDS;
      for (const b of bandsToWrite) {
        let tv = it.fy_totals?.[String(b.fyIndex)];
        if (tv === undefined || tv === null || tv === "") {
          let bandSum = 0;
          let hasAny = false;
          for (let m = 0; m < b.count; m++) {
            const mv = Number(rawBud[r0]?.[b.startCol + m]);
            if (Number.isFinite(mv) && rawBud[r0]?.[b.startCol + m] !== "" && rawBud[r0]?.[b.startCol + m] !== null && rawBud[r0]?.[b.startCol + m] !== undefined) {
              bandSum += mv;
              hasAny = true;
            }
          }
          if (hasAny) tv = bandSum;
        }
        if (tv !== undefined && tv !== null && tv !== "" && b.totalCol < 77) {
          while (rawBud[r0].length <= b.totalCol) rawBud[r0].push("");
          rawBud[r0][b.totalCol] = tv;
        }
      }
    }

    dashGrid = sliceAndFormatMgmtRepGrid_(rawDash, "Dashboard", 150, 67, { formatted: true, notesGrid: dashNotes });
    dashUnfmt = sliceAndFormatMgmtRepGrid_(rawDash, "Dashboard", 150, 67, { formatted: false });
    budgetGrid = sliceAndFormatMgmtRepGrid_(rawBud, "Budget", Math.max(325, rawBud.length), budPerFy ? 77 : 67, { formatted: true });
    budgetUnfmt = sliceAndFormatMgmtRepGrid_(rawBud, "Budget", Math.max(325, rawBud.length), budPerFy ? 77 : 67, { formatted: false });
    outgoingsGrid = sliceAndFormatMgmtRepGrid_(rawOut, "Outgoings", Math.max(235, rawOut.length), 55, { formatted: true });
    outgoingsUnfmt = sliceAndFormatMgmtRepGrid_(rawOut, "Outgoings", Math.max(235, rawOut.length), 55, { formatted: false });
    cashGrid = sliceAndFormatMgmtRepGrid_(rawCash, "Cash", 80, 71, { formatted: true, notesGrid: cashNotes });
    cashUnfmt = sliceAndFormatMgmtRepGrid_(rawCash, "Cash", 80, 71, { formatted: false });

    // Compute parent-job lead source & HK:HN booking values directly from relational job entities
    const todaySerial = jobVecMod.getLondonTodaySerial_();
    const dateRules = tki?.date_adjustment_rules || {};
    const noEndDateRetainerMonths = Math.max(
      1,
      Math.trunc(jobVecMod.toNum_(tki?.no_end_date_retainer_months ?? dateRules.noEndDateRetainerMonths, 18))
    );
    const buildLeadAndDatesCols_ = (jobs, isPipeline) => {
      const leads = [[""]];
      const dates = [["", "", "", ""]];
      for (const job of jobs || []) {
        const jobType = String(job?.job_type ?? "").trim();
        if (!jobType) continue;
        const jtLower = jobType.toLowerCase();
        const isProject = jtLower === "project";
        const revenue = jobVecMod.toNum_(job?.revenue, 0);
        const directCosts = jobVecMod.toNum_(job?.direct_costs, 0);
        const epInc = revenue - directCosts;
        const alSerial = jobVecMod.parseDateToExcelSerial(job?.start_date);
        const amSerial = jobVecMod.parseDateToExcelSerial(job?.end_date);
        const dSerial = jobVecMod.parseDateToExcelSerial(job?.date_confirmed);
        const likelihoodPct = jobVecMod.normalizeLikelihoodPct_(job?.likelihood_pct, isPipeline ? "pipeline" : "confirmed");
        const ddCopied = isPipeline && jobVecMod.isYes_(job?.copied_to_confirmed);
        const parentDates = jobVecMod.computeParentJobDatesAndMonths_({
          jobType,
          alSerial,
          amSerial,
          likelihoodPct,
          copiedToConfirmed: ddCopied,
          dateRules,
          isPipeline,
          todaySerial,
        });
        const esMonths = parentDates.esMonths || 0;
        const bookedMult = amSerial === jobVecMod.NO_END_DATE_SERIAL ? noEndDateRetainerMonths : esMonths;
        leads.push([job?.lead_source ?? ""]);
        dates.push([
          dSerial !== null ? jobVecMod.monthStartSerial(dSerial) : "",
          dSerial !== null ? jobVecMod.eomonthSerial(dSerial, 0) : "",
          isProject ? epInc : epInc * bookedMult,
          isProject ? revenue : revenue * bookedMult,
        ]);
      }
      return { leads, dates };
    };
    const confLD = buildLeadAndDatesCols_(jobsBundle?.jobsByTab?.Confirmed, false);
    const pipeLD = buildLeadAndDatesCols_(jobsBundle?.jobsByTab?.Pipeline, true);
    confLeadCol = confLD.leads;
    confDatesVals = confLD.dates;
    pipeLeadCol = pipeLD.leads;
    pipeDatesVals = pipeLD.dates;

    if (s5Status?.stage5Ready) {
      relJobRecognitions = await fetchAllMgmtRepPages_((from, to) =>
        sb
          .from("pulse_job_period_recognitions")
          .select("job_id, period_ym, tab_type, is_retainer, recognised_revenue, recognised_net_income")
          .eq("client_id", ctx.clientId)
          .eq("scenario_id", "base")
          .range(from, to)
      ).catch(() => null);
    }
    monthlyGrid = [];
    monthlyUnfmt = [];
  } else {
    if (ctx?.gridStorageRetired || isVirtualSupabaseSheetId(resolvedClientSheetId)) {
      throw new Error(`Google Sheets MgmtRep read blocked for retired/virtual client "${resolvedClientName}".`);
    }
    const sheetsApi = sheets || (await getSheetsClient());
    if (!sheetsApi || !resolvedClientSheetId) {
      throw new Error(`Client Sheet is required for legacy MgmtRep calculation ("${resolvedClientName}").`);
    }
    const [loadedMaster, clientFmtRes, clientUnfmtRes] = await Promise.all([
      loadMasterPromise,
      sheetsApi.spreadsheets.values.batchGet({
        spreadsheetId: resolvedClientSheetId,
        ranges: clientRanges,
        valueRenderOption: "FORMATTED_VALUE",
      }),
      sheetsApi.spreadsheets.values.batchGet({
        spreadsheetId: resolvedClientSheetId,
        ranges: [
          ...clientRanges,
          "ConfCalcs!E1:E5002",
          "ConfCalcs!HK1:HN5002",
          "PipeCalcs!E1:E5002",
          "PipeCalcs!HK1:HN5002",
        ],
        valueRenderOption: "UNFORMATTED_VALUE",
      }),
    ]);

    masterGrids = loadedMaster;
    const vRanges = clientFmtRes?.data?.valueRanges || [];
    dashGrid = vRanges[0]?.values || [];
    budgetGrid = vRanges[1]?.values || [];
    outgoingsGrid = vRanges[2]?.values || [];
    cashGrid = vRanges[3]?.values || [];
    monthlyGrid = vRanges[4]?.values || [];

    const uRanges = clientUnfmtRes?.data?.valueRanges || [];
    dashUnfmt = uRanges[0]?.values || [];
    budgetUnfmt = uRanges[1]?.values || [];
    outgoingsUnfmt = uRanges[2]?.values || [];
    cashUnfmt = uRanges[3]?.values || [];
    monthlyUnfmt = uRanges[4]?.values || [];
    confLeadCol = uRanges[5]?.values || [];
    confDatesVals = uRanges[6]?.values || [];
    pipeLeadCol = uRanges[7]?.values || [];
    pipeDatesVals = uRanges[8]?.values || [];
  }

  const keyInfoGrid = masterGrids.KeyInfo || [];
  const year0Grid = masterGrids.Year0Data || [];
  const timeCompGrid = masterGrids.TimeComp || [];
  const hasNBToFind = detectHasNBToFindForMgmtRep_(dashGrid, dashUnfmt, year0Grid);

  // Clone MgmtRep base grid (preserving static labels, headings, and layout)
  const baseMgmt = masterGrids.MgmtRep || [];
  const maxRows = Math.max(baseMgmt.length, 2620);
  const mgmtGrid = Array.from({ length: maxRows }, (_, r) => {
    const src = baseMgmt[r];
    return Array.isArray(src) ? [...src] : [];
  });

  const getCell = (grid, r1, c1) => grid?.[r1 - 1]?.[c1 - 1] ?? "";
  const setCell = (r1, c1, val) => {
    while (mgmtGrid.length < r1) mgmtGrid.push([]);
    const row = mgmtGrid[r1 - 1];
    while (row.length < c1) row.push("");
    row[c1 - 1] = val === null || val === undefined ? "" : String(val);
  };

  // 4. Resolve KeyInfo parameters & Target Report Month
  const fyStartYm =
    parseMonthInfo(relSheetFyStart) ||
    parseMonthInfo(dashGrid?.[0]?.[6]) ||
    parseMonthInfo(getCell(keyInfoGrid, 2, 2)) ||
    { year: 2025, month: 1 };
  const revOrIncRaw = String(getCell(keyInfoGrid, 15, 2) || "Revenue").trim();
  const isIncomeMode = revOrIncRaw.toLowerCase() === "income";
  const revOrIncLabel = isIncomeMode ? "Income" : "Revenue";

  const targetYm =
    parseMonthInfo(reportMonthKey) ||
    parseMonthInfo(getCell(mgmtGrid, 1, 2)) ||
    addMonths(fyStartYm, 11);

  setCell(1, 2, formatLongMonth(targetYm)); // B1 e.g. "Oct 2026"

  // Find targetYm column in Dashboard!1:1 (1-based)
  const dashRow1 = dashGrid[0] || [];
  const findDashCol1 = (ym) => {
    if (!ym) return -1;
    const targetIdx = monthIndex(ym);
    for (let c1 = 1; c1 <= dashRow1.length; c1++) {
      const cellYm = parseMonthInfo(dashRow1[c1 - 1]);
      if (cellYm && monthIndex(cellYm) === targetIdx) return c1;
    }
    return -1;
  };

  const G2 = findDashCol1(targetYm);
  const currFyStartYear = targetYm.month < fyStartYm.month ? targetYm.year - 1 : targetYm.year;
  const currFyStartYm = { year: currFyStartYear, month: fyStartYm.month };
  const J2 = findDashCol1(currFyStartYm);
  const K2 = G2 > 0 && J2 > 0 ? G2 - J2 : Math.max(0, monthIndex(targetYm) - monthIndex(currFyStartYm));
  const M2 = G2 < 21 ? 1 : G2 < 36 ? 2 : 3;
  const nextMonthYm = addMonths(targetYm, 1);
  const O2 = findDashCol1(nextMonthYm);

  setCell(2, 7, G2);
  setCell(2, 8, currFyStartYear);
  setCell(2, 9, formatDateDMonY(currFyStartYm));
  setCell(2, 10, J2);
  setCell(2, 11, K2);
  setCell(2, 12, revOrIncLabel);
  setCell(2, 13, M2);
  setCell(2, 14, formatDateDMonY(nextMonthYm));
  setCell(2, 15, O2);

  // Helper to lookup row by Col A label in a grid
  const findRowByColA = (grid, label, startR1 = 1, endR1 = grid.length) => {
    const cleanTarget = String(label || "").trim().toLowerCase();
    if (!cleanTarget) return -1;
    for (let r1 = startR1; r1 <= Math.min(endR1, grid.length); r1++) {
      const cellStr = String(getCell(grid, r1, 1) || "").trim().toLowerCase();
      if (cellStr === cleanTarget) return r1;
    }
    return -1;
  };

  // ============================================================================
  // SECTION A: 48-MONTH TREND TABLE (AB12:BX30) & QUARTERLY ROLLUP (AB33:BX45)
  // ============================================================================
  const year0StartYm = addMonths(fyStartYm, -12);
  const year0Row1 = year0Grid[0] || [];
  const findYear0Col1 = (ym) => {
    const idx = monthIndex(ym);
    for (let c1 = 1; c1 <= year0Row1.length; c1++) {
      const cYm = parseMonthInfo(year0Row1[c1 - 1]);
      if (cYm && monthIndex(cYm) === idx) return c1;
    }
    return -1;
  };

  const trendMetricRows = [
    { mgmtRow: 20, dashRow: 9, isPct: false },  // Total revenue / income
    { mgmtRow: 22, dashRow: 16, isPct: false }, // Total costs of sale
    { mgmtRow: 24, dashRow: 18, isPct: false }, // Gross profit
    { mgmtRow: 25, dashRow: 20, isPct: true },  // Gross profit margin %
    { mgmtRow: 27, dashRow: 26, isPct: false }, // Total non-delivery costs (MgmtRep!AB27 = Dashboard!A26)
    { mgmtRow: 28, dashRow: 28, isPct: true },  // Non-delivery costs % (helper/optional)
    { mgmtRow: 29, dashRow: 30, isPct: false }, // Operating profit
    { mgmtRow: 30, dashRow: 32, isPct: true },  // Operating profit %
  ];

  for (const tm of trendMetricRows) {
    const lbl = getCell(dashGrid, tm.dashRow, 1);
    if (lbl) setCell(tm.mgmtRow, 28, lbl);
  }

  // Track numeric values in trend table for exact quarterly rollups and MonthSnapshot
  const trendNumeric = {};
  for (const tm of trendMetricRows) trendNumeric[tm.mgmtRow] = {};

  for (let mIdx = 0; mIdx < 48; mIdx++) {
    const col1 = 29 + mIdx; // Col AC = 29 .. Col BX = 76
    const ym = addMonths(year0StartYm, mIdx);
    const qtrPos = (mIdx % 3) + 1;
    const qtrStartYm = addMonths(year0StartYm, Math.floor(mIdx / 3) * 3);

    setCell(12, col1, qtrPos);
    setCell(13, col1, formatDateDMonY(qtrStartYm));
    setCell(14, col1, formatShortMonth(ym));

    if (monthIndex(ym) <= monthIndex(targetYm)) {
      setCell(18, col1, formatShortMonth(ym));
      const isYear0 = monthIndex(ym) < monthIndex(fyStartYm);
      const srcGrid = isYear0 ? year0Grid : dashUnfmt;
      const srcCol1 = isYear0 ? findYear0Col1(ym) : findDashCol1(ym);

      for (const tm of trendMetricRows) {
        const label = getCell(mgmtGrid, tm.mgmtRow, 28);
        const srcRow1 = isYear0 ? findRowByColA(year0Grid, label, 1, 41) : tm.dashRow;
        const rawCell = srcCol1 > 0 && srcRow1 > 0 ? getCell(srcGrid, srcRow1, srcCol1) : "";
        if (rawCell === "" || rawCell === null || rawCell === undefined) {
          setCell(tm.mgmtRow, col1, "");
        } else {
          const num = tm.isPct ? parseRatioValue(rawCell) : parseNumber(rawCell);
          trendNumeric[tm.mgmtRow][col1] = num;
          setCell(tm.mgmtRow, col1, tm.isPct ? formatPercentWhole(num) : formatCurrencyGBP(num));
        }
      }
    } else {
      setCell(18, col1, "");
      for (const tm of trendMetricRows) {
        setCell(tm.mgmtRow, col1, "");
      }
    }
  }

  // Quarterly rollup in AB33:BX45 (16 quarters in verbatim stride-3 cols: 29, 32, 35, ..., 74)
  const qtrNumeric = {};
  const qtrRowsToClear = [33, 35, 37, 39, 40, 41, 42, 43, 44, 45];
  for (let c = 29; c <= 76; c++) {
    for (const r of qtrRowsToClear) setCell(r, c, "");
  }
  const qtrRowMeta = [
    { row: 35, dashRow: 9, labelSuffix: " - quarter" },
    { row: 37, dashRow: 16, labelSuffix: " - quarter" },
    { row: 39, dashRow: 18, labelSuffix: " - quarter" },
    { row: 40, dashRow: 20, labelSuffix: " - quarter" },
    { row: 42, dashRow: 26, labelSuffix: " - quarter" },
    { row: 43, dashRow: 28, labelSuffix: " - quarter" },
    { row: 44, dashRow: 30, labelSuffix: " - quarter" },
    { row: 45, dashRow: 32, labelSuffix: " - quarter" },
  ];
  for (const qm of qtrRowMeta) {
    const baseLbl = getCell(dashGrid, qm.dashRow, 1);
    if (baseLbl) setCell(qm.row, 28, `${baseLbl}${qm.labelSuffix}`);
  }
  setCell(33, 28, "Quarters");

  let latestCompletedQIdx = -1;
  for (let q = 0; q < 16; q++) {
    const qCol1 = 29 + q * 3; // Verbatim to AC33, AF33, AI33...
    const m1Col = 29 + q * 3;
    const m2Col = m1Col + 1;
    const m3Col = m1Col + 2;
    const fyEndYear = addMonths(year0StartYm, Math.floor(q / 4) * 12 + 11).year;
    const qLabel = `Q${(q % 4) + 1} FY${fyEndYear}`;
    setCell(33, qCol1, qLabel);

    const m3Ym = addMonths(year0StartYm, q * 3 + 2);
    if (monthIndex(m3Ym) <= monthIndex(targetYm)) {
      latestCompletedQIdx = q;
      const revSum = (trendNumeric[20][m1Col] || 0) + (trendNumeric[20][m2Col] || 0) + (trendNumeric[20][m3Col] || 0);
      const cosSum = (trendNumeric[22][m1Col] || 0) + (trendNumeric[22][m2Col] || 0) + (trendNumeric[22][m3Col] || 0);
      const gpSum = (trendNumeric[24][m1Col] || 0) + (trendNumeric[24][m2Col] || 0) + (trendNumeric[24][m3Col] || 0);
      const gpPct = revSum !== 0 ? gpSum / revSum : 0;
      const nonDelSum = (trendNumeric[27][m1Col] || 0) + (trendNumeric[27][m2Col] || 0) + (trendNumeric[27][m3Col] || 0);
      const nonDelPct = revSum !== 0 ? nonDelSum / revSum : 0;
      const opSum = (trendNumeric[29][m1Col] || 0) + (trendNumeric[29][m2Col] || 0) + (trendNumeric[29][m3Col] || 0);
      const opPct = revSum !== 0 ? (opSum / revSum) * (opSum < 0 && revSum < 0 ? -1 : 1) : 0;

      qtrNumeric[q] = {
        label: qLabel,
        mYms: [addMonths(year0StartYm, q * 3), addMonths(year0StartYm, q * 3 + 1), m3Ym],
        rev: revSum,
        cos: cosSum,
        gp: gpSum,
        gpPct,
        nonDel: nonDelSum,
        nonDelPct,
        op: opSum,
        opPct,
      };

      setCell(35, qCol1, formatCurrencyGBP(revSum));
      setCell(37, qCol1, formatCurrencyGBP(cosSum));
      setCell(39, qCol1, formatCurrencyGBP(gpSum));
      setCell(40, qCol1, formatPercentWhole(gpPct));
      setCell(42, qCol1, formatCurrencyGBP(nonDelSum));
      setCell(43, qCol1, formatPercentWhole(nonDelPct));
      setCell(44, qCol1, formatCurrencyGBP(opSum));
      setCell(45, qCol1, formatPercentWhole(opPct));
    }
  }

  // ============================================================================
  // SECTION B: MONTH SNAPSHOT (C12:H26 & C31:J47)
  // ============================================================================
  const targetTrendCol1 = 29 + (monthIndex(targetYm) - monthIndex(year0StartYm));
  const prevMonthTrendCol1 = targetTrendCol1 - 1;
  const prevFyTrendCol1 = targetTrendCol1 - 12;

  const prevMonthYm = addMonths(targetYm, -1);
  const prevFyYm = addMonths(targetYm, -12);
  setCell(13, 3, formatDateDMonY(prevMonthYm));
  setCell(14, 3, formatDateDMonY(prevFyYm));
  setCell(15, 3, monthIndex(prevFyYm) < monthIndex(fyStartYm) ? "TRUE" : "FALSE");

  const computeSnapDiff = (currVal, prevVal, isGpPrevFy = false) => {
    const diff = currVal - prevVal;
    let pct = currVal !== 0 ? diff / currVal : 0;
    if (!isGpPrevFy && currVal < 0 && diff < 0) pct = -pct;
    const dir = diff > 0 ? "Up" : "Down";
    return { diff, pct, dir };
  };

  const revCurr = trendNumeric[20][targetTrendCol1] ?? 0;
  const revPrevM = trendNumeric[20][prevMonthTrendCol1] ?? 0;
  const revPrevY = trendNumeric[20][prevFyTrendCol1] ?? 0;
  const revDiffM = computeSnapDiff(revCurr, revPrevM);
  const revDiffY = computeSnapDiff(revCurr, revPrevY);

  const gpCurr = trendNumeric[24][targetTrendCol1] ?? 0;
  const gpPrevM = trendNumeric[24][prevMonthTrendCol1] ?? 0;
  const gpPrevY = trendNumeric[24][prevFyTrendCol1] ?? 0;
  const gpDiffM = computeSnapDiff(gpCurr, gpPrevM);
  const gpDiffY = computeSnapDiff(gpCurr, gpPrevY, true);

  const gpPctCurr = trendNumeric[25][targetTrendCol1] ?? 0;
  const gpPctPrevM = trendNumeric[25][prevMonthTrendCol1] ?? 0;
  const gpPctPrevY = trendNumeric[25][prevFyTrendCol1] ?? 0;
  const gpPctDiffM = computeSnapDiff(gpPctCurr, gpPctPrevM);
  const gpPctDiffY = computeSnapDiff(gpPctCurr, gpPctPrevY);

  const opCurr = trendNumeric[29][targetTrendCol1] ?? 0;
  const opPrevM = trendNumeric[29][prevMonthTrendCol1] ?? 0;
  const opPrevY = trendNumeric[29][prevFyTrendCol1] ?? 0;
  const opDiffM = computeSnapDiff(opCurr, opPrevM);
  const opDiffY = computeSnapDiff(opCurr, opPrevY);

  const opPctCurr = trendNumeric[30][targetTrendCol1] ?? 0;
  const opPctPrevM = trendNumeric[30][prevMonthTrendCol1] ?? 0;
  const opPctPrevY = trendNumeric[30][prevFyTrendCol1] ?? 0;
  const opPctDiffM = computeSnapDiff(opPctCurr, opPctPrevM);
  const opPctDiffY = computeSnapDiff(opPctCurr, opPctPrevY);

  // Populate helper rows 12..26
  const writeSnapHelperBlock = (baseRow, curr, prevM, prevY, diffM, diffY, isPct) => {
    const fmt = isPct ? formatPercentWhole : formatCurrencyGBP;
    setCell(baseRow, 5, fmt(curr));
    setCell(baseRow + 1, 5, fmt(prevM));
    setCell(baseRow + 1, 6, fmt(diffM.diff));
    setCell(baseRow + 1, 7, formatPercentWhole(diffM.pct));
    setCell(baseRow + 1, 8, diffM.dir);
    setCell(baseRow + 2, 5, fmt(prevY));
    setCell(baseRow + 2, 6, fmt(diffY.diff));
    setCell(baseRow + 2, 7, formatPercentWhole(diffY.pct));
    setCell(baseRow + 2, 8, diffY.dir);
  };

  writeSnapHelperBlock(12, revCurr, revPrevM, revPrevY, revDiffM, revDiffY, false);
  writeSnapHelperBlock(15, gpCurr, gpPrevM, gpPrevY, gpDiffM, gpDiffY, false);
  writeSnapHelperBlock(18, gpPctCurr, gpPctPrevM, gpPctPrevY, gpPctDiffM, gpPctDiffY, true);
  writeSnapHelperBlock(21, opCurr, opPrevM, opPrevY, opDiffM, opDiffY, false);
  writeSnapHelperBlock(24, opPctCurr, opPctPrevM, opPctPrevY, opPctDiffM, opPctDiffY, true);

  // Populate MonthSnapshot display cells (C31:J47)
  setCell(33, 3, revOrIncLabel);
  setCell(33, 6, formatCurrencyGBP(gpCurr));
  setCell(33, 9, formatCurrencyGBP(opCurr));

  setCell(35, 3, formatCurrencyGBP(revCurr));
  setCell(35, 6, formatSnapshotDeltaArrow(gpDiffM.pct));
  setCell(35, 9, formatSnapshotDeltaArrow(opDiffM.pct));

  setCell(36, 6, formatSnapshotDeltaArrow(gpDiffY.pct));
  setCell(36, 9, formatSnapshotDeltaArrow(opDiffY.pct));

  setCell(37, 3, formatSnapshotDeltaArrow(revDiffM.pct));
  setCell(38, 3, formatSnapshotDeltaArrow(revDiffY.pct));

  setCell(41, 6, formatPercentWhole(gpPctCurr));
  setCell(41, 9, formatPercentWhole(opPctCurr));

  setCell(43, 6, `${gpPctDiffM.dir === "Up" ? "▲" : "▼"} from ${formatPercentWhole(gpPctPrevM)}`);
  setCell(43, 9, `${opPctDiffM.dir === "Up" ? "▲" : "▼"} from ${formatPercentWhole(opPctPrevM)}`);
  setCell(44, 6, `${gpPctDiffY.dir === "Up" ? "▲" : "▼"} from ${formatPercentWhole(gpPctPrevY)}`);
  setCell(44, 9, `${opPctDiffY.dir === "Up" ? "▲" : "▼"} from ${formatPercentWhole(opPctPrevY)}`);

  // ============================================================================
  // SECTION B2: [QuarterOutcome] (U202:AA224) & [QuarterSnapshot] (C204:H220 & C231:J243)
  // ============================================================================
  {
    const curQ = latestCompletedQIdx >= 0 ? qtrNumeric[latestCompletedQIdx] : null;
    const prevQ = latestCompletedQIdx - 1 >= 0 ? qtrNumeric[latestCompletedQIdx - 1] : null;
    const prevFyQ = latestCompletedQIdx - 4 >= 0 ? qtrNumeric[latestCompletedQIdx - 4] : null;

    // Clear QuarterOutcome & QuarterSnapshot regions first so template snapshot cells never leak
    for (let r = 202; r <= 224; r++) {
      for (let c = 21; c <= 27; c++) setCell(r, c, "");
    }
    for (let r = 204; r <= 220; r++) {
      for (let c = 3; c <= 8; c++) setCell(r, c, "");
    }
    for (let r = 231; r <= 243; r++) {
      for (let c = 3; c <= 10; c++) setCell(r, c, "");
    }

    if (curQ) {
      // Populate QuarterOutcome U202:AA224
      setCell(202, 21, curQ.label);
      setCell(202, 22, "Actual");
      setCell(202, 24, "Budget");
      setCell(202, 26, "Var £");
      setCell(202, 27, "Var %");

      const qBudCols1 = curQ.mYms.map((ym) => findDashCol1(ym));
      const getQtrBudget = (dRow) => {
        const bRow = getBudgetRowForDashRow(dRow);
        if (bRow <= 0) return { val: 0, hasNum: false };
        let sum = 0;
        let hasAny = false;
        for (const c1 of qBudCols1) {
          if (c1 > 0) {
            const raw = getCell(budgetUnfmt, bRow, c1);
            if (hasNumericValue(raw)) {
              sum += parseNumber(raw);
              hasAny = true;
            }
          }
        }
        return { val: sum, hasNum: hasAny };
      };

      const qOutcomeRows = [
        { mRow: 204, dRow: 3, headerOnly: true },
        { mRow: 206, dRow: 9, actVal: curQ.rev, isPct: false, isExpense: false },
        { mRow: 208, dRow: 11, headerOnly: true },
        { mRow: 210, dRow: 16, actVal: curQ.cos, isPct: false, isExpense: true },
        { mRow: 211, dRow: 17, headerOnly: true },
        { mRow: 212, dRow: 18, actVal: curQ.gp, isPct: false, isExpense: false },
        { mRow: 213, dRow: 19, headerOnly: true },
        { mRow: 214, dRow: 20, actVal: curQ.gpPct, isPct: true },
        { mRow: 216, dRow: 22, headerOnly: true },
        { mRow: 218, dRow: 26, actVal: curQ.nonDel, isPct: false, isExpense: true },
        { mRow: 219, dRow: 25, headerOnly: true },
        { mRow: 220, dRow: 28, actVal: curQ.nonDelPct, isPct: true },
        { mRow: 221, dRow: 27, headerOnly: true },
        { mRow: 222, dRow: 30, actVal: curQ.op, isPct: false, isExpense: false },
        { mRow: 223, dRow: 31, headerOnly: true },
        { mRow: 224, dRow: 32, actVal: curQ.opPct, isPct: true },
      ];
      const qBudRev = getQtrBudget(9);
      const qBudGp = getQtrBudget(18);
      const qBudNonDel = getQtrBudget(26);
      const qBudOp = getQtrBudget(30);

      for (const qr of qOutcomeRows) {
        const lbl = getCell(dashGrid, qr.dRow, 1);
        setCell(qr.mRow, 21, lbl);
        if (qr.headerOnly) continue;
        if (qr.isPct) {
          setCell(qr.mRow, 22, formatPercentWhole(qr.actVal));
          let budPct = 0;
          if (qBudRev.hasNum && Math.abs(qBudRev.val) > 0.0001) {
            if (qr.dRow === 20) budPct = qBudGp.val / qBudRev.val;
            else if (qr.dRow === 28) budPct = qBudNonDel.val / qBudRev.val;
            else if (qr.dRow === 32) budPct = qBudOp.val / qBudRev.val;
          }
          setCell(qr.mRow, 24, qBudRev.hasNum ? formatPercentWhole(budPct) : "");
        } else {
          const qb = getQtrBudget(qr.dRow);
          setCell(qr.mRow, 22, formatCurrencyGBP(qr.actVal));
          setCell(qr.mRow, 24, qb.hasNum ? formatCurrencyGBP(qb.val) : "");
          if (qb.hasNum || hasNumericValue(qr.actVal)) {
            const varGbp = qr.isExpense ? qb.val - qr.actVal : qr.actVal - qb.val;
            const varPct = qb.val !== 0 ? varGbp / qb.val : 0;
            setCell(qr.mRow, 26, formatCurrencyGBP(varGbp));
            setCell(qr.mRow, 27, qb.val !== 0 ? formatPercentWhole(varPct) : "0%");
          }
        }
      }

      // Populate QuarterSnapshot helpers (C204:H220) & display block (C231:J243)
      setCell(204, 3, curQ.label);
      setCell(205, 3, prevQ ? prevQ.label : "");
      setCell(206, 3, prevFyQ ? prevFyQ.label : "");
      setCell(207, 3, curQ.mYms[2] && monthIndex(curQ.mYms[2]) < monthIndex(fyStartYm) ? "TRUE" : "FALSE");

      const qRevPrevM = prevQ ? prevQ.rev : 0;
      const qRevPrevY = prevFyQ ? prevFyQ.rev : 0;
      const qRevDiffM = computeSnapDiff(curQ.rev, qRevPrevM);
      const qRevDiffY = computeSnapDiff(curQ.rev, qRevPrevY);

      const qGpPrevM = prevQ ? prevQ.gp : 0;
      const qGpPrevY = prevFyQ ? prevFyQ.gp : 0;
      const qGpDiffM = computeSnapDiff(curQ.gp, qGpPrevM);
      const qGpDiffY = computeSnapDiff(curQ.gp, qGpPrevY, true);

      const qGpPctPrevM = prevQ ? prevQ.gpPct : 0;
      const qGpPctPrevY = prevFyQ ? prevFyQ.gpPct : 0;
      const qGpPctDiffM = computeSnapDiff(curQ.gpPct, qGpPctPrevM);
      const qGpPctDiffY = computeSnapDiff(curQ.gpPct, qGpPctPrevY);

      const qOpPrevM = prevQ ? prevQ.op : 0;
      const qOpPrevY = prevFyQ ? prevFyQ.op : 0;
      const qOpDiffM = computeSnapDiff(curQ.op, qOpPrevM);
      const qOpDiffY = computeSnapDiff(curQ.op, qOpPrevY);

      const qOpPctPrevM = prevQ ? prevQ.opPct : 0;
      const qOpPctPrevY = prevFyQ ? prevFyQ.opPct : 0;
      const qOpPctDiffM = computeSnapDiff(curQ.opPct, qOpPctPrevM);
      const qOpPctDiffY = computeSnapDiff(curQ.opPct, qOpPctPrevY);

      writeSnapHelperBlock(204, curQ.rev, qRevPrevM, qRevPrevY, qRevDiffM, qRevDiffY, false);
      writeSnapHelperBlock(207, curQ.gp, qGpPrevM, qGpPrevY, qGpDiffM, qGpDiffY, false);
      writeSnapHelperBlock(210, curQ.gpPct, qGpPctPrevM, qGpPctPrevY, qGpPctDiffM, qGpPctDiffY, true);
      writeSnapHelperBlock(213, curQ.op, qOpPrevM, qOpPrevY, qOpDiffM, qOpDiffY, false);
      writeSnapHelperBlock(216, curQ.opPct, qOpPctPrevM, qOpPctPrevY, qOpPctDiffM, qOpPctDiffY, true);

      setCell(231, 6, "Gross profit");
      setCell(231, 9, "Operating profit");
      setCell(233, 3, revOrIncLabel);
      setCell(233, 6, formatCurrencyGBP(curQ.gp));
      setCell(233, 9, formatCurrencyGBP(curQ.op));

      setCell(235, 3, formatCurrencyGBP(curQ.rev));
      setCell(235, 6, formatSnapshotDeltaArrow(qGpDiffM.pct));
      setCell(235, 7, "prev quarter");
      setCell(235, 9, formatSnapshotDeltaArrow(qOpDiffM.pct));
      setCell(235, 10, "prev quarter");

      setCell(236, 6, formatSnapshotDeltaArrow(qGpDiffY.pct));
      setCell(236, 7, "prev year");
      setCell(236, 9, formatSnapshotDeltaArrow(qOpDiffY.pct));
      setCell(236, 10, "prev year");

      setCell(237, 3, formatSnapshotDeltaArrow(qRevDiffM.pct));
      setCell(237, 4, "prev quarter");
      setCell(238, 3, formatSnapshotDeltaArrow(qRevDiffY.pct));
      setCell(238, 4, "prev year");

      setCell(240, 6, formatPercentWhole(curQ.gpPct));
      setCell(240, 9, formatPercentWhole(curQ.opPct));

      setCell(242, 6, `${qGpPctDiffM.dir === "Up" ? "▲" : "▼"} from ${formatPercentWhole(qGpPctPrevM)}`);
      setCell(242, 7, "prev quarter");
      setCell(242, 9, `${qOpPctDiffM.dir === "Up" ? "▲" : "▼"} from ${formatPercentWhole(qOpPctPrevM)}`);
      setCell(242, 10, "prev quarter");

      setCell(243, 6, `${qGpPctDiffY.dir === "Up" ? "▲" : "▼"} from ${formatPercentWhole(qGpPctPrevY)}`);
      setCell(243, 7, "prev year");
      setCell(243, 9, `${qOpPctDiffY.dir === "Up" ? "▲" : "▼"} from ${formatPercentWhole(qOpPctPrevY)}`);
      setCell(243, 10, "prev year");
    }
  }

  // Helper mapping Dashboard row (4..32) to Budget row (5..10 / 21..26 for Revenue/Income, 29..49 for COS..OP)
  function getBudgetRowForDashRow(dRow) {
    if (dRow >= 4 && dRow <= 9) {
      return isIncomeMode ? dRow + 17 : dRow + 1;
    }
    if (dRow >= 12 && dRow <= 32) {
      return dRow + 17;
    }
    return -1;
  }

  // ============================================================================
  // SECTION C: BUSINESS PERFORMANCE (U106:AA137) & CURR/NEXT MONTH (U502:AA533)
  // ============================================================================
  const populateMonthVsBudgetBlock = (startRow1, dashCol1, fallbackYm = null) => {
    const rawMHeader = dashCol1 > 0 ? getCell(dashGrid, 1, dashCol1) : "";
    const mHeader =
      formatSerialDateIfNumeric(rawMHeader) ||
      (fallbackYm ? formatShortMonth(fallbackYm) : "");
    const statusLabel = startRow1 === 106 ? "Actual" : "Forecast";
    const sectionHeader = getCell(dashGrid, 3, 1);

    setCell(startRow1, 21, mHeader); // Col U (21): Month header e.g. "Oct 26"
    setCell(startRow1, 22, statusLabel); // Col V (22): "Actual" / "Forecast"
    setCell(startRow1 + 1, 21, getCell(dashGrid, 2, 1)); // Col U (21)
    setCell(startRow1 + 1, 22, ""); // Col V (22): empty spacer row matching MgmtRep
    setCell(startRow1 + 2, 21, sectionHeader);

    if (dashCol1 <= 0) {
      for (let dRow = 4; dRow <= 32; dRow++) {
        const mRow = startRow1 + (dRow - 1);
        setCell(mRow, 22, "");
        setCell(mRow, 24, "");
        setCell(mRow, 26, "");
        setCell(mRow, 27, "");
      }
      return;
    }

    // Rows dashRow 4..32 map to startRow1 + 3 .. startRow1 + 31
    for (let dRow = 4; dRow <= 32; dRow++) {
      const mRow = startRow1 + (dRow - 1);
      const bRow = getBudgetRowForDashRow(dRow);
      const label = getCell(dashGrid, dRow, 1);
      if (dRow === 6 && !hasNBToFind && isNBToFindLabel(label)) {
        setCell(mRow, 21, "");
        setCell(mRow, 22, "");
        setCell(mRow, 24, "");
        setCell(mRow, 26, "");
        setCell(mRow, 27, "");
        continue;
      }
      const isSpacerOrHeader =
        !label ||
        dRow === 7 || dRow === 8 || dRow === 10 || dRow === 11 || dRow === 17 || dRow === 19 ||
        dRow === 21 || dRow === 22 || dRow === 27 || dRow === 29 || dRow === 31;
      if (isSpacerOrHeader) {
        setCell(mRow, 21, label);
        setCell(mRow, 22, "");
        setCell(mRow, 24, "");
        setCell(mRow, 26, "");
        setCell(mRow, 27, "");
        continue;
      }

      const isMarginPctRow = dRow === 20 || dRow === 28 || dRow === 32;
      let actFmt = getCell(dashGrid, dRow, dashCol1);
      let budFmt = bRow > 0 ? getCell(budgetGrid, bRow, dashCol1) : "";
      const actUnfmt = getCell(dashUnfmt, dRow, dashCol1);
      const budUnfmt = bRow > 0 ? getCell(budgetUnfmt, bRow, dashCol1) : "";
      if (isMarginPctRow && hasNumericValue(actUnfmt) && !String(actFmt).includes("%")) {
        actFmt = formatPercentWhole(actUnfmt);
      }
      if (isMarginPctRow && hasNumericValue(budUnfmt) && !String(budFmt).includes("%")) {
        budFmt = formatPercentWhole(budUnfmt);
      }

      setCell(mRow, 21, label);
      setCell(mRow, 22, actFmt);
      setCell(mRow, 24, budFmt);

      // Compute Var £ (Col Z = 26) and Var % (Col AA = 27) where applicable
      const isNoVarRow = dRow === 4 || dRow === 5 || dRow === 6 || dRow === 7 || dRow === 8;

      if (isMarginPctRow || isNoVarRow) {
        setCell(mRow, 26, "");
        setCell(mRow, 27, "");
        continue;
      }

      if (label === "Hide") {
        setCell(mRow, 26, "£0");
        setCell(mRow, 27, "0%");
        continue;
      }

      if (hasNumericValue(actUnfmt) || hasNumericValue(budUnfmt)) {
        const actVal = parseNumber(actUnfmt);
        const budVal = parseNumber(budUnfmt);
        // Costs of sale (rows 12..16) and Overheads (rows 23..26) are expense rows: Var = Budget - Actual
        const isExpenseRow = (dRow >= 12 && dRow <= 16) || (dRow >= 23 && dRow <= 26);
        const varGbp = isExpenseRow ? budVal - actVal : actVal - budVal;
        const varPct = budVal !== 0 ? varGbp / budVal : 0;
        setCell(mRow, 26, formatCurrencyGBP(varGbp));
        setCell(mRow, 27, budVal !== 0 ? formatPercentWhole(varPct) : "0%");
      } else {
        setCell(mRow, 26, "");
        setCell(mRow, 27, "");
      }
    }
  };

  populateMonthVsBudgetBlock(106, G2, targetYm); // [BusinessPerformance] U106:AA137
  populateMonthVsBudgetBlock(502, O2, nextMonthYm); // [CurrMonth] (Next month forecast) U502:AA533

  // ============================================================================
  // SECTION D: OVERHEADS (A371:F493 & AB371:AG493)
  // Verbatim mirror of Master Sheet formulas:
  //   A372 = FILTER(Outgoings!A125:A228, LEN(Outgoings!A125:A228)>0)
  //   B372 = FILTER(INDEX(Outgoings!A125:BC228,0,G2), LEN(Outgoings!A125:A228)>0)
  //   C372 = IFERROR(VLOOKUP(A372, Budget!$A$149:$AV$253, $G$2, FALSE), "")
  //   D372 = C372 - B372
  //   E372 = IFERROR(IF(AND(B372=0,C372=0),0,IF(C372=0,"!!!",D372/C372)),"")
  //   AB372 = {FILTER(A372:C493, F372:F493=TRUE); {"Total", SUMIF(F372:F493,TRUE,B372:B493), SUMIF(F372:F493,TRUE,C372:C493)}}
  // ============================================================================
function parseOutgoingsDeliveryFlag_(catName, delFmt, delUnfmt) {
  const cleanCat = String(catName || "").trim();
  if (/total other expenses\s*-\s*delivery/i.test(cleanCat)) return true;
  if (/^total other expenses/i.test(cleanCat)) return false;
  const rawFmt = String(delFmt ?? "").trim();
  if (
    /^recharged expenses/i.test(cleanCat) &&
    rawFmt === "" &&
    (delUnfmt === "" || delUnfmt === null || delUnfmt === undefined)
  ) {
    return true;
  }
  if (rawFmt.includes("%")) {
    const pctStr = rawFmt.replace(/%/g, "").trim();
    if (hasNumericValue(pctStr)) {
      const clamped = Math.max(0, Math.min(100, parseNumber(pctStr)));
      return clamped > 0;
    }
  }
  if (typeof delUnfmt === "number" && Number.isFinite(delUnfmt)) {
    const pct = Math.abs(delUnfmt) <= 1 ? delUnfmt * 100 : delUnfmt;
    const clamped = Math.max(0, Math.min(100, pct));
    return clamped > 0;
  }
  if (hasNumericValue(rawFmt)) {
    const parsed = parseNumber(rawFmt);
    const pct = Math.abs(parsed) <= 1 && parsed > 0 ? parsed * 100 : parsed;
    const clamped = Math.max(0, Math.min(100, pct));
    return clamped > 0;
  }
  return false;
}

function isDefaultOverheadRowChecked_({ isTotalRow, isDelivery, actVal, budVal }) {
  if (isTotalRow || isDelivery) return false;
  return Math.abs(actVal) >= 0.005 || Math.abs(budVal) >= 0.005;
}

  if (G2 > 0) {
    const mHeader = formatSerialDateIfNumeric(getCell(outgoingsGrid, 1, G2)) || formatShortMonth(targetYm);
    setCell(371, 2, mHeader);
    setCell(371, 29, mHeader); // Col AC (29)
    for (let c = 1; c <= 5; c++) setCell(370, c, "");

    // Build VLOOKUP map from Budget!A149:BO253 (+ overflow unpinned expense rows), using active FY label col when budPerFy is true
    const budPerFyActive = Boolean(
      getCell(budgetGrid, 57, 21) ||
      getCell(budgetGrid, 57, 36) ||
      getCell(budgetGrid, 57, 68) ||
      (budgetGrid?.[147]?.[20]) ||
      (budgetGrid?.[147]?.[35]) ||
      (budgetGrid?.[147]?.[67])
    );
    const budLabelCol1 = budPerFyActive ? (G2 >= 37 && G2 <= 48 ? 36 : G2 >= 22 && G2 <= 33 ? 21 : 1) : 1;
    const budgetByCatLower = new Map();
    const budScanRows = [];
    for (let r1 = 149; r1 <= 253; r1++) budScanRows.push(r1);
    for (const r1 of budOverflowExpenseRows1) budScanRows.push(r1);
    for (const r1 of budScanRows) {
      const bCat = String(
        getCell(budgetGrid, r1, budLabelCol1) ||
        getCell(budgetUnfmt, r1, budLabelCol1) ||
        (budLabelCol1 !== 1 ? (getCell(budgetGrid, r1, 1) || getCell(budgetUnfmt, r1, 1)) : "") ||
        ""
      ).trim();
      if (!bCat) continue;
      const key = bCat.toLowerCase();
      if (!budgetByCatLower.has(key)) {
        budgetByCatLower.set(key, getCell(budgetUnfmt, r1, G2));
      }
    }

    // Compact Outgoings!A125:BC224 + overflow unpinned expenses + totals 225..228
    const filteredOutgoings = [];
    const outScanRows = [];
    for (let outR = 125; outR <= 224; outR++) outScanRows.push(outR);
    for (const outR of outOverflowExpenseRows1) outScanRows.push(outR);
    for (let outR = 225; outR <= 228; outR++) outScanRows.push(outR);
    for (const outR of outScanRows) {
      const rawCat = String(getCell(outgoingsGrid, outR, 1) || "").trim();
      if (!rawCat) continue;
      filteredOutgoings.push({
        catName: rawCat,
        actRaw: getCell(outgoingsUnfmt, outR, G2),
        isDelivery: parseOutgoingsDeliveryFlag_(
          rawCat,
          getCell(outgoingsGrid, outR, 5),
          getCell(outgoingsUnfmt, outR, 5)
        ),
      });
    }

    const isTemplateFallback = Boolean(masterGrids._isTemplateMgmtRepFallback);
    const prevCheckedByAnchor = new Map();
    if (!isTemplateFallback) {
      const prevOccByNorm = new Map();
      for (let r1 = 372; r1 <= 493; r1++) {
        const prevNorm = normalizeOverheadCategoryKey(getCell(baseMgmt, r1, 1));
        if (!prevNorm) continue;
        const occ = (prevOccByNorm.get(prevNorm) || 0) + 1;
        prevOccByNorm.set(prevNorm, occ);
        const anchorKey = buildOverheadCategoryAnchorKey(prevNorm, occ);
        const rawCell = getCell(baseMgmt, r1, 6);
        const rawChk = String(rawCell || "").trim().toUpperCase();
        const wasChecked = rawCell === true || rawChk === "TRUE" || rawChk === "1" || rawChk === "YES";
        if (anchorKey && !prevCheckedByAnchor.has(anchorKey)) {
          prevCheckedByAnchor.set(anchorKey, wasChecked);
        }
      }
    }

    const hasSavedCheckedList = Array.isArray(masterGrids._savedOverheadCheckedCategories);
    const savedCheckedSet = hasSavedCheckedList
      ? new Set(
          masterGrids._savedOverheadCheckedCategories
            .map(parseAndNormalizeOverheadAnchorKey)
            .filter(Boolean)
        )
      : null;

    const overrideIsArray = Array.isArray(checkedCategoriesOverride);
    const overrideIsMap = !overrideIsArray && checkedCategoriesOverride && typeof checkedCategoriesOverride === "object";
    const overrideArraySet = overrideIsArray
      ? new Set(checkedCategoriesOverride.map(parseAndNormalizeOverheadAnchorKey).filter(Boolean))
      : null;
    const overrideMapLower = overrideIsMap ? new Map() : null;
    if (overrideMapLower) {
      for (const [k, v] of Object.entries(checkedCategoriesOverride)) {
        if (OVERHEAD_PROTO_KEYS.has(k) || OVERHEAD_PROTO_KEYS.has(String(k).toLowerCase())) continue;
        const cleanK = parseAndNormalizeOverheadAnchorKey(k);
        if (cleanK) overrideMapLower.set(cleanK, Boolean(v));
      }
    }

    const checkedRows = [];
    let checkedActSum = 0;
    let checkedBudSum = 0;
    const curOccByNorm = new Map();

    const maxOvhRows = 122; // MgmtRep rows 372..493
    const ovhLoopCount = Math.max(maxOvhRows, filteredOutgoings.length);
    for (let i = 0; i < ovhLoopCount; i++) {
      const mgmtR = 372 + i;
      const entry = filteredOutgoings[i];

      if (!entry) {
        if (i < maxOvhRows) {
          setCell(mgmtR, 1, "");
          setCell(mgmtR, 2, "");
          setCell(mgmtR, 3, "");
          setCell(mgmtR, 4, "");
          setCell(mgmtR, 5, "");
          setCell(mgmtR, 6, "FALSE");
        }
        continue;
      }

      const { catName, actRaw } = entry;
      const catLower = catName.toLowerCase();
      const catNorm = normalizeOverheadCategoryKey(catName);
      const occ = catNorm ? (curOccByNorm.get(catNorm) || 0) + 1 : 1;
      if (catNorm) curOccByNorm.set(catNorm, occ);
      const anchorKey = buildOverheadCategoryAnchorKey(catName, occ);
      const isTotalRow = /^total other expenses/i.test(catName);

      const actVal = parseNumber(actRaw);
      const hasBudgetEntry = budgetByCatLower.has(catLower);
      const budRaw = hasBudgetEntry ? budgetByCatLower.get(catLower) : "";
      const hasBudget = hasBudgetEntry && hasNumericValue(budRaw);
      const budVal = hasBudget ? parseNumber(budRaw) : 0;
      const varGbp = budVal - actVal;

      let leftPctStr = "";
      let rightPctStr = "";
      if (!hasBudget) {
        leftPctStr = "";
        rightPctStr = "#DIV/0!";
      } else if (Math.abs(actVal) < 0.005 && Math.abs(budVal) < 0.005) {
        leftPctStr = "0%";
        rightPctStr = "0%";
      } else if (Math.abs(budVal) < 0.005) {
        leftPctStr = "!!!";
        rightPctStr = "!!!";
      } else {
        const pct = formatPercentWhole(varGbp / budVal);
        leftPctStr = pct;
        rightPctStr = pct;
      }

      const actFmtStr = formatCurrencyGBP(actVal);
      const budFmtStr = hasBudget ? formatCurrencyGBP(budVal) : "";
      const varFmtStr = formatCurrencyGBP(varGbp);
      if (i < maxOvhRows) {
        setCell(mgmtR, 1, catName);
        setCell(mgmtR, 2, actFmtStr);
        setCell(mgmtR, 3, budFmtStr);
        setCell(mgmtR, 4, varFmtStr);
        setCell(mgmtR, 5, leftPctStr);
      }

      let isChecked = false;
      const defaultChecked = isDefaultOverheadRowChecked_({
        isTotalRow,
        isDelivery: Boolean(entry.isDelivery),
        actVal,
        budVal,
      });
      if (isTotalRow) {
        isChecked = false;
      } else if (overrideIsArray) {
        isChecked = overrideArraySet.has(anchorKey);
      } else if (overrideIsMap) {
        if (overrideMapLower.has(anchorKey)) {
          isChecked = overrideMapLower.get(anchorKey);
        } else if (hasSavedCheckedList) {
          isChecked = savedCheckedSet.has(anchorKey);
        } else {
          isChecked = isTemplateFallback ? defaultChecked : Boolean(prevCheckedByAnchor.get(anchorKey));
        }
      } else if (hasSavedCheckedList) {
        isChecked = savedCheckedSet.has(anchorKey);
      } else {
        isChecked = isTemplateFallback ? defaultChecked : Boolean(prevCheckedByAnchor.get(anchorKey));
      }
      if (i < maxOvhRows) {
        setCell(mgmtR, 6, isChecked ? "TRUE" : "FALSE");
      }
      mgmtRepEntities.overheadTableRows.push([
        catName,
        actFmtStr,
        budFmtStr,
        varFmtStr,
        leftPctStr,
        isChecked ? "TRUE" : "FALSE",
      ]);

      if (isChecked) {
        checkedActSum += actVal;
        checkedBudSum += budVal;
        checkedRows.push({
          catName,
          actStr: formatCurrencyGBP(actVal),
          budStr: hasBudget ? formatCurrencyGBP(budVal) : "",
          varGbpStr: formatCurrencyGBP(varGbp),
          varPctStr: rightPctStr,
        });
      }
    }

    const totalVarGbp = checkedBudSum - checkedActSum;
    let totalVarPctStr = "0%";
    if (Math.abs(checkedActSum) < 0.005 && Math.abs(checkedBudSum) < 0.005) {
      totalVarPctStr = "0%";
    } else if (Math.abs(checkedBudSum) < 0.005) {
      totalVarPctStr = "!!!";
    } else {
      totalVarPctStr = formatPercentWhole(totalVarGbp / checkedBudSum);
    }

    // Populate filtered table AB372:AG493 (cols 28..33) with Total row immediately following checked rows
    for (let i = 0; i < maxOvhRows; i++) {
      const mgmtR = 372 + i;
      if (i < checkedRows.length) {
        const item = checkedRows[i];
        setCell(mgmtR, 28, item.catName);
        setCell(mgmtR, 29, item.actStr);
        setCell(mgmtR, 30, item.budStr);
        setCell(mgmtR, 31, "");
        setCell(mgmtR, 32, item.varGbpStr);
        setCell(mgmtR, 33, item.varPctStr);
      } else if (i === checkedRows.length) {
        // Total row directly follows checked rows (matching ={FILTER(...); {"Total", SUMIF(...)}})
        setCell(mgmtR, 28, "Total");
        setCell(mgmtR, 29, formatCurrencyGBP(checkedActSum));
        setCell(mgmtR, 30, formatCurrencyGBP(checkedBudSum));
        setCell(mgmtR, 31, "");
        setCell(mgmtR, 32, formatCurrencyGBP(totalVarGbp));
        setCell(mgmtR, 33, totalVarPctStr);
      } else {
        for (let c = 28; c <= 33; c++) setCell(mgmtR, c, "");
      }
    }
  }

  // ============================================================================
  // SECTION E: PERFORMANCE YTD (A540:T574)
  // ============================================================================
  setCell(546, 1, getCell(dashGrid, 3, 1));
  if (J2 > 0 && G2 >= J2) {
    const ytdMonthsCount = Math.min(12, K2 + 1);
    const totalCol1 = 15; // Col O (0-based c14) — always anchored alongside narrow spacer Col N (c13)

    for (let offset = 0; offset < 14; offset++) {
      const col1 = 2 + offset;
      const dashCol = J2 + offset;
      setCell(541, col1, dashCol);

      if (offset < ytdMonthsCount) {
        setCell(542, col1, dashCol);
        setCell(
          544,
          col1,
          formatSerialDateIfNumeric(getCell(dashGrid, 1, dashCol)) ||
          formatShortMonth(addMonths(currFyStartYm, offset))
        );
        setCell(545, col1, getCell(dashGrid, 2, dashCol));
      } else if (col1 === totalCol1) {
        setCell(542, col1, "Total");
        setCell(544, col1, "Total");
        setCell(545, col1, "");
      } else {
        setCell(542, col1, "");
        setCell(544, col1, "");
        setCell(545, col1, "");
      }
    }

    const perfYtdDashRows = [4, 5, 6, 8, 9, 10, 11, 12, 13, 14, 15, 16, 17, 18, 19, 20, 21, 22, 23, 24, 25, 26, 27, 28, 29, 30, 31, 32];
    const ytdSumsByMgmtRow = {};

    for (let idx = 0; idx < perfYtdDashRows.length; idx++) {
      const dRow = perfYtdDashRows[idx];
      const bRow = getBudgetRowForDashRow(dRow);
      const mRow = 547 + idx; // 547 .. 574
      const label = getCell(dashGrid, dRow, 1);
      if (dRow === 6 && !hasNBToFind && isNBToFindLabel(label)) {
        setCell(mRow, 1, "");
        for (let c1 = 2; c1 <= 15; c1++) setCell(mRow, c1, "");
        setCell(mRow, 17, "");
        setCell(mRow, 19, "");
        setCell(mRow, 20, "");
        continue;
      }
      setCell(mRow, 1, label);

      const isSpacerOrHeader =
        !label ||
        dRow === 8 || dRow === 10 || dRow === 11 || dRow === 17 || dRow === 19 ||
        dRow === 21 || dRow === 22 || dRow === 27 || dRow === 29 || dRow === 31;
      const isPctRow = dRow === 20 || dRow === 28 || dRow === 32;

      let ytdActSum = 0;
      let ytdBudSum = 0;
      for (let m = 0; m < ytdMonthsCount; m++) {
        const dCol = J2 + m;
        const c1 = 2 + m;
        setCell(mRow, c1, getCell(dashGrid, dRow, dCol));
        if (!isSpacerOrHeader && !isPctRow) {
          ytdActSum += parseNumber(getCell(dashUnfmt, dRow, dCol));
          if (bRow > 0) {
            ytdBudSum += parseNumber(getCell(budgetUnfmt, bRow, dCol));
          }
        }
      }
      ytdSumsByMgmtRow[mRow] = { ytdActSum, ytdBudSum };

      // Clear remaining columns up to col 15 (O)
      for (let c1 = 2 + ytdMonthsCount; c1 <= 15; c1++) {
        setCell(mRow, c1, "");
      }

      if (isSpacerOrHeader) {
        setCell(mRow, 17, "");
        setCell(mRow, 19, "");
        setCell(mRow, 20, "");
        continue;
      }

      if (isPctRow) {
        const revAct = ytdSumsByMgmtRow[551]?.ytdActSum || 0;
        const revBud = ytdSumsByMgmtRow[551]?.ytdBudSum || 0;
        let numAct = 0;
        let numBud = 0;
        if (dRow === 20) {
          numAct = ytdSumsByMgmtRow[560]?.ytdActSum || 0;
          numBud = ytdSumsByMgmtRow[560]?.ytdBudSum || 0;
        } else if (dRow === 28) {
          numAct = ytdSumsByMgmtRow[568]?.ytdActSum || 0;
          numBud = ytdSumsByMgmtRow[568]?.ytdBudSum || 0;
        } else if (dRow === 32) {
          numAct = ytdSumsByMgmtRow[572]?.ytdActSum || 0;
          numBud = ytdSumsByMgmtRow[572]?.ytdBudSum || 0;
        }
        if (totalCol1 <= 15) setCell(mRow, totalCol1, revAct !== 0 ? formatPercentWhole(numAct / revAct) : "0%");
        setCell(mRow, 17, revBud !== 0 ? formatPercentWhole(numBud / revBud) : "0%");
        setCell(mRow, 19, "");
        setCell(mRow, 20, "");
      } else {
        if (totalCol1 <= 15) setCell(mRow, totalCol1, formatCurrencyGBP(ytdActSum));
        const isPipelineOrNbRow = dRow === 5 || dRow === 6;
        if (isPipelineOrNbRow) {
          setCell(mRow, 17, "");
          setCell(mRow, 19, "");
          setCell(mRow, 20, "");
        } else if (label === "Hide") {
          setCell(mRow, 17, "£0");
          setCell(mRow, 19, "£0");
          setCell(mRow, 20, "0%");
        } else {
          setCell(mRow, 17, formatCurrencyGBP(ytdBudSum));
          if (dRow === 4) {
            setCell(mRow, 19, "");
            setCell(mRow, 20, "");
          } else {
            const isExpenseRow = (dRow >= 12 && dRow <= 16) || (dRow >= 23 && dRow <= 26);
            const varGbp = isExpenseRow ? ytdBudSum - ytdActSum : ytdActSum - ytdBudSum;
            const varPct = ytdBudSum !== 0 ? varGbp / ytdBudSum : 0;
            setCell(mRow, 19, formatCurrencyGBP(varGbp));
            setCell(mRow, 20, ytdBudSum !== 0 ? formatPercentWhole(varPct) : "0%");
          }
        }
      }
    }
  }

  // ============================================================================
  // SECTION F: FY FORECAST (A643:T674) & NEXT FY FORECAST (AH643:AV674)
  // ============================================================================
  setCell(645, 1, getCell(dashGrid, 3, 1));
  setCell(645, 34, getCell(dashGrid, 3, 1));
  if (J2 > 0) {
    // Current FY: 12 months in cols B..M (2..13) = Dashboard cols J2..J2+11, Col O (15) = Dashboard col J2+13 ("FY total")
    for (let m = 0; m < 12; m++) {
      const c1 = 2 + m;
      const dCol = J2 + m;
      setCell(
        643,
        c1,
        formatSerialDateIfNumeric(getCell(dashGrid, 1, dCol)) ||
        formatShortMonth(addMonths(currFyStartYm, m))
      );
      setCell(644, c1, getCell(dashGrid, 2, dCol));
    }
    setCell(643, 14, "");
    setCell(644, 14, "");
    setCell(643, 15, "FY total");
    setCell(644, 15, "");

    const fyTotalDashCol1 = J2 + 13;
    for (let dRow = 4; dRow <= 32; dRow++) {
      const mRow = 642 + dRow; // dRow 4 -> 646 .. dRow 32 -> 674
      const bRow = getBudgetRowForDashRow(dRow);
      const label = getCell(dashGrid, dRow, 1);
      if (dRow === 6 && !hasNBToFind && isNBToFindLabel(label)) {
        setCell(mRow, 1, "");
        for (let c1 = 2; c1 <= 15; c1++) setCell(mRow, c1, "");
        setCell(mRow, 17, "");
        setCell(mRow, 19, "");
        setCell(mRow, 20, "");
        continue;
      }
      setCell(mRow, 1, label);

      for (let m = 0; m < 12; m++) {
        const dUnfmt = getCell(dashUnfmt, dRow, J2 + m);
        let dFmt = getCell(dashGrid, dRow, J2 + m);
        if ((dRow === 20 || dRow === 28 || dRow === 32) && hasNumericValue(dUnfmt) && !String(dFmt).includes("%")) {
          dFmt = formatPercentWhole(dUnfmt);
        }
        setCell(mRow, 2 + m, dFmt);
      }
      setCell(mRow, 14, "");
      const fyActUnfmt = getCell(dashUnfmt, dRow, fyTotalDashCol1);
      const fyBudUnfmt = bRow > 0 ? getCell(budgetUnfmt, bRow, fyTotalDashCol1) : "";
      let fyActFmt = getCell(dashGrid, dRow, fyTotalDashCol1);
      let fyBudFmt = bRow > 0 ? getCell(budgetGrid, bRow, fyTotalDashCol1) : "";
      if ((dRow === 20 || dRow === 28 || dRow === 32) && hasNumericValue(fyActUnfmt) && !String(fyActFmt).includes("%")) {
        fyActFmt = formatPercentWhole(fyActUnfmt);
      }
      if ((dRow === 20 || dRow === 28 || dRow === 32) && hasNumericValue(fyBudUnfmt) && !String(fyBudFmt).includes("%")) {
        fyBudFmt = formatPercentWhole(fyBudUnfmt);
      }
      setCell(mRow, 15, fyActFmt);

      const isSpacerOrHeader =
        !label ||
        dRow === 7 || dRow === 8 || dRow === 10 || dRow === 11 || dRow === 17 ||
        dRow === 19 || dRow === 21 || dRow === 22 || dRow === 27 || dRow === 29 || dRow === 31;
      const isPctRow = dRow === 20 || dRow === 28 || dRow === 32;
      const isPipelineOrNbRow = dRow === 5 || dRow === 6;

      if (isSpacerOrHeader || isPipelineOrNbRow) {
        setCell(mRow, 17, "");
        setCell(mRow, 19, "");
        setCell(mRow, 20, "");
      } else if (isPctRow) {
        setCell(mRow, 17, fyBudFmt);
        setCell(mRow, 19, "");
        setCell(mRow, 20, "");
      } else if (label === "Hide") {
        setCell(mRow, 17, "£0");
        setCell(mRow, 19, "£0");
        setCell(mRow, 20, "0%");
      } else {
        setCell(mRow, 17, fyBudFmt);
        const actVal = parseNumber(fyActUnfmt);
        const budVal = parseNumber(fyBudUnfmt);
        const isExpenseRow = (dRow >= 12 && dRow <= 16) || (dRow >= 23 && dRow <= 26);
        const varGbp = isExpenseRow ? budVal - actVal : actVal - budVal;
        const varPct = budVal !== 0 ? varGbp / budVal : 0;
        setCell(mRow, 19, formatCurrencyGBP(varGbp));
        setCell(mRow, 20, budVal !== 0 ? formatPercentWhole(varPct) : "0%");
      }
    }

    // Next FY Forecast (AH643:AV674, cols 34..48) if Next FY exists on Dashboard
    const nextFyStartYm = addMonths(currFyStartYm, 12);
    const nextFyDashCol1 = findDashCol1(nextFyStartYm);
    if (nextFyDashCol1 > 0) {
      for (let m = 0; m < 12; m++) {
        const c1 = 35 + m; // AI (35) .. AT (46)
        const dCol = nextFyDashCol1 + m;
        setCell(
          643,
          c1,
          formatSerialDateIfNumeric(getCell(dashGrid, 1, dCol)) ||
          formatShortMonth(addMonths(nextFyStartYm, m))
        );
        setCell(644, c1, getCell(dashGrid, 2, dCol));
      }
      setCell(643, 48, "FY total");
      for (let dRow = 4; dRow <= 32; dRow++) {
        const mRow = 642 + dRow;
        const nextFyLabel = getCell(dashGrid, dRow, 1);
        if (dRow === 6 && !hasNBToFind && isNBToFindLabel(nextFyLabel)) {
          for (let c1 = 34; c1 <= 48; c1++) setCell(mRow, c1, "");
          continue;
        }
        setCell(mRow, 34, nextFyLabel);
        for (let m = 0; m < 12; m++) {
          setCell(mRow, 35 + m, getCell(dashGrid, dRow, nextFyDashCol1 + m));
        }
        setCell(mRow, 48, getCell(dashGrid, dRow, nextFyDashCol1 + 13));
      }
    } else {
      for (let m = 0; m < 12; m++) {
        setCell(643, 35 + m, formatShortMonth(addMonths(nextFyStartYm, m)));
        setCell(644, 35 + m, "");
      }
      setCell(643, 48, "");
      setCell(644, 48, "");
      for (let dRow = 4; dRow <= 32; dRow++) {
        const mRow = 642 + dRow;
        for (let c = 34; c <= 48; c++) setCell(mRow, c, "");
      }
    }
  }

  // ============================================================================
  // SECTION G: TARGETS (A789:M797 & A801:N803)
  // ============================================================================
  if (J2 > 0) {
    const fmtTargetCell = (dRow, dCol) => {
      const raw = getCell(dashUnfmt, dRow, dCol);
      if (hasNumericValue(raw)) return formatCurrencyGBP(raw);
      return getCell(dashGrid, dRow, dCol);
    };
    for (let m = 0; m < 12; m++) {
      const c1 = 2 + m; // B..M
      const dCol = J2 + m;
      const mHdr =
        formatSerialDateIfNumeric(getCell(dashGrid, 1, dCol)) ||
        formatShortMonth(addMonths(currFyStartYm, m));
      const tRaw = fmtTargetCell(88, dCol);
      const aRaw = fmtTargetCell(89, dCol);
      const dRaw = fmtTargetCell(90, dCol);

      setCell(789, c1, mHdr);
      setCell(790, c1, tRaw);
      setCell(791, c1, aRaw);
      setCell(792, c1, dRaw);

      if (m <= K2) {
        setCell(801, c1, mHdr);
        setCell(802, c1, tRaw);
        setCell(803, c1, aRaw);
      } else {
        setCell(801, c1, "");
        setCell(802, c1, "");
        setCell(803, c1, "");
      }
    }
    setCell(801, 14, "");
    setCell(802, 14, "");
    setCell(803, 14, "");

    // Quarterly targets (Q1 at col 2, Q2 at col 5, Q3 at col 8, Q4 at col 11)
    for (let q = 0; q < 4; q++) {
      const c1 = 2 + q * 3;
      const dCol = J2 + q * 3;
      setCell(794, c1, `Q${q + 1}`);
      setCell(795, c1, fmtTargetCell(93, dCol));
      setCell(796, c1, fmtTargetCell(94, dCol));
      setCell(797, c1, fmtTargetCell(95, dCol));
    }
  }

  // ============================================================================
  // SECTION H: CASHFLOW (A829:H843 & AC831:AO835)
  // ============================================================================
  const cashRow1 = cashGrid[0] || [];
  const findCashCol1 = (ym) => {
    if (!ym) return -1;
    const idx = monthIndex(ym);
    for (let c1 = 1; c1 <= cashRow1.length; c1++) {
      const cYm = parseMonthInfo(cashRow1[c1 - 1]);
      if (cYm && monthIndex(cYm) === idx) return c1;
    }
    return -1;
  };

  const targetCashCol1 = findCashCol1(targetYm);
  if (targetCashCol1 > 0) {
    const startCashCol1 = targetCashCol1 + 1; // Next month (e.g. Nov 26)
    setCell(829, 3, startCashCol1);

    for (let i = 0; i < 7; i++) {
      const c1 = 2 + i; // B..H
      const cashCol = startCashCol1 + i;
      setCell(
        831,
        c1,
        formatSerialDateIfNumeric(getCell(cashGrid, 1, cashCol)) ||
        formatShortMonth(addMonths(targetYm, i + 1))
      );
      setCell(832, c1, getCell(cashGrid, 2, cashCol));
      setCell(835, c1, getCell(cashGrid, 4, cashCol));  // Excl pipeline: Opening balance (row 835)
      setCell(836, c1, getCell(cashGrid, 32, cashCol)); // Excl pipeline: Net cash movement (row 836)
      setCell(837, c1, getCell(cashGrid, 34, cashCol)); // Excl pipeline: Closing balance (row 837)
      setCell(841, c1, getCell(cashGrid, 45, cashCol)); // Incl pipeline: Opening balance (row 841)
      setCell(842, c1, getCell(cashGrid, 74, cashCol)); // Incl pipeline: Net cash movement (row 842)
      setCell(843, c1, getCell(cashGrid, 76, cashCol)); // Incl pipeline: Closing balance (row 843)
    }

    // Chart data table AC831:AO835 (cols 30..41 = 12 months: targetYm - 3 .. targetYm + 8)
    for (let i = 0; i < 12; i++) {
      const c1 = 30 + i; // AD (30) .. AO (41)
      const ym = addMonths(targetYm, i - 3);
      if (monthIndex(ym) < monthIndex(fyStartYm)) {
        setCell(831, c1, "");
        setCell(833, c1, "");
        setCell(834, c1, "");
        setCell(835, c1, "");
        continue;
      }
      setCell(831, c1, formatLongMonth(ym));
      const cCol = findCashCol1(ym);
      const openExcl = cCol > 0 ? getCell(cashGrid, 4, cCol) : "";
      const openIncl = cCol > 0 ? getCell(cashGrid, 45, cCol) : "";

      if (i <= 4) {
        setCell(833, c1, openExcl);
      } else {
        setCell(833, c1, "");
      }

      if (i >= 4) {
        setCell(834, c1, openExcl);
        setCell(835, c1, openIncl);
      } else {
        setCell(834, c1, "");
        setCell(835, c1, "");
      }
    }
  }

  // ============================================================================
  // SECTION I: CLIENT BREAKDOWN (A1445:K1650 & A1679:M1705) FROM MONTHLY TAB
  // ============================================================================
  {
    // Parse Monthly!A1:O2800 into month blocks
    const monthBlocks = new Map(); // monthIndex -> { startRow0, endRow0 }
    let currentIdx = null;
    let currentStart = 0;
    for (let r0 = 0; r0 < monthlyGrid.length; r0++) {
      const cellA = String(monthlyGrid[r0]?.[0] || "").trim();
      const ym = cellA ? parseMonthInfo(cellA) : null;
      if (ym && cellA.length <= 10) {
        if (currentIdx !== null) {
          monthBlocks.set(currentIdx, { startRow0: currentStart, endRow0: r0 - 1 });
        }
        currentIdx = monthIndex(ym);
        currentStart = r0;
      }
    }
    if (currentIdx !== null) {
      monthBlocks.set(currentIdx, { startRow0: currentStart, endRow0: monthlyGrid.length - 1 });
    }

    // Collect all unique clients across the 12 months of the current FY
    const clientCanonicalMap = new Map(); // lower -> proper/display name
    const ensureClientKey = (rawName) => {
      const clean = String(rawName || "").trim();
      if (!clean || clean.toLowerCase() === "client" || clean.toUpperCase().includes("TOTAL:")) return null;
      const lower = clean.toLowerCase();
      if (!clientCanonicalMap.has(lower)) {
        const proper = clean
          .toLowerCase()
          .replace(/(?:^|[\s(-])([a-z])/g, (m) => m.toUpperCase());
        clientCanonicalMap.set(lower, proper);
      }
      return lower;
    };

    const clientFyData = new Map();
    const getClientEntry = (lower) => {
      if (!clientFyData.has(lower)) {
        clientFyData.set(lower, {
          name: clientCanonicalMap.get(lower),
          confProj: new Array(12).fill(0),
          confRet: new Array(12).fill(0),
          pipeProj: new Array(12).fill(0),
          pipeRet: new Array(12).fill(0),
        });
      }
      return clientFyData.get(lower);
    };

    const currFyYmToPos = new Map();
    for (let m = 0; m < 12; m++) {
      const ymObj = addMonths(currFyStartYm, m);
      currFyYmToPos.set(`${ymObj.year}-${String(ymObj.month).padStart(2, "0")}`, m);
    }

    if (relJobsBundle && Array.isArray(relJobRecognitions) && relJobRecognitions.length > 0) {
      const jobsById = new Map();
      for (const j of [...(relJobsBundle.jobsByTab?.Confirmed || []), ...(relJobsBundle.jobsByTab?.Pipeline || [])]) {
        if (j?.id) jobsById.set(j.id, j);
      }
      for (const rec of relJobRecognitions) {
        const mPos = currFyYmToPos.get(String(rec?.period_ym || "").trim());
        if (mPos === undefined) continue;
        const job = jobsById.get(rec.job_id);
        const custKey = ensureClientKey(job?.customer_name);
        if (!custKey) continue;
        const entry = getClientEntry(custKey);
        const val = parseNumber(isIncomeMode ? rec.recognised_net_income : rec.recognised_revenue);
        const isPipe = String(rec?.tab_type || job?.tab_type || "").toLowerCase() === "pipeline";
        const isRet = Boolean(rec?.is_retainer);
        if (isPipe) {
          if (isRet) entry.pipeRet[mPos] += val;
          else entry.pipeProj[mPos] += val;
        } else {
          if (isRet) entry.confRet[mPos] += val;
          else entry.confProj[mPos] += val;
        }
      }
    } else if (relJobsBundle) {
      const [{ computeJobVectors, computeMonthlyClientBreakdown }, { computeFyCalendar }] = await Promise.all([
        import("./calcEngine/jobVectors.js"),
        import("./tenantKeyInfoService.js"),
      ]);
      const allInvoices = [];
      for (const invList of relJobsBundle?.invoicesByJobId?.values?.() || []) {
        if (Array.isArray(invList)) allInvoices.push(...invList);
      }
      const allExpenses = [];
      for (const expList of relJobsBundle?.expensesByJobId?.values?.() || []) {
        if (Array.isArray(expList)) allExpenses.push(...expList);
      }
      const allPeriods = [];
      for (const pList of relJobsBundle?.retainerPeriodsByJobId?.values?.() || []) {
        if (Array.isArray(pList)) allPeriods.push(...pList);
      }
      const confVecs = computeJobVectors({
        jobs: relJobsBundle?.jobsByTab?.Confirmed || [],
        invoices: allInvoices,
        expenses: allExpenses,
        retainerPeriods: allPeriods,
        tenantKeyInfo: relTki || {},
        tabType: "confirmed",
      });
      const pipeVecs = computeJobVectors({
        jobs: relJobsBundle?.jobsByTab?.Pipeline || [],
        invoices: allInvoices,
        expenses: allExpenses,
        retainerPeriods: allPeriods,
        tenantKeyInfo: relTki || {},
        tabType: "pipeline",
      });
      const fyCal =
        relTki?.fyCalendar ||
        computeFyCalendar(relTki?.fy_start_date || masterGrids.KeyInfo?.[1]?.[1], {
          fyCount: Math.max(3, Number(relTki?.fy_count) || 3),
        });
      const bd = computeMonthlyClientBreakdown({
        confirmedVectors: confVecs,
        pipelineVectors: pipeVecs,
        tenantKeyInfo: relTki || {},
        fyCalendar: fyCal,
      });
      for (let idx = 0; idx < (fyCal?.months?.length || 0); idx++) {
        const mPos = currFyYmToPos.get(fyCal.months[idx]?.ym);
        if (mPos === undefined) continue;
        const mBd = bd[idx] || {};
        for (const cIt of mBd.confirmedItems || []) {
          const cKey = ensureClientKey(cIt.customerName);
          if (!cKey) continue;
          const entry = getClientEntry(cKey);
          const val = parseNumber(isIncomeMode ? cIt.income : cIt.revenue);
          if (cIt.isRetainer) entry.confRet[mPos] += val;
          else entry.confProj[mPos] += val;
        }
        for (const pIt of mBd.pipelineItems || []) {
          const pKey = ensureClientKey(pIt.customerName);
          if (!pKey) continue;
          const entry = getClientEntry(pKey);
          const val = parseNumber(isIncomeMode ? pIt.income : pIt.revenue);
          if (pIt.isRetainer) entry.pipeRet[mPos] += val;
          else entry.pipeProj[mPos] += val;
        }
      }
    } else {
      for (let m = 0; m < 12; m++) {
        const ym = addMonths(currFyStartYm, m);
        const blk = monthBlocks.get(monthIndex(ym));
        if (!blk) continue;

        for (let r0 = blk.startRow0 + 4; r0 <= blk.endRow0; r0++) {
          const row = monthlyGrid[r0] || [];
          const uRow = monthlyUnfmt[r0] || row;
          const confClient = String(row[2] || "").trim();
          if (confClient && !confClient.toUpperCase().includes("TOTAL:")) {
            const cKey = ensureClientKey(confClient);
            if (cKey) {
              const entry = getClientEntry(cKey);
              const cType = String(row[4] || "").trim().toLowerCase();
              const val = parseNumber(isIncomeMode ? uRow[6] : uRow[5]);
              if (cType === "project") entry.confProj[m] += val;
              else if (cType === "retainer") entry.confRet[m] += val;
            }
          }
          const pipeClient = String(row[10] || "").trim();
          if (pipeClient && !pipeClient.toUpperCase().includes("TOTAL:")) {
            const pKey = ensureClientKey(pipeClient);
            if (pKey) {
              const entry = getClientEntry(pKey);
              const pType = String(row[12] || "").trim().toLowerCase();
              const val = parseNumber(isIncomeMode ? uRow[14] : uRow[13]);
              if (pType === "project") entry.pipeProj[m] += val;
              else if (pType === "retainer") entry.pipeRet[m] += val;
            }
          }
        }
      }
    }

    const sortedClients = [...clientFyData.values()].sort((a, b) => a.name.localeCompare(b.name));
    const targetM = Math.max(0, Math.min(11, K2));

    // 1. Month Client Breakdown (A1450:E1650): include net-negative credit-note clients so rows sum to TOTAL
    const monthActiveClients = sortedClients.filter((c) => {
      const confMth = c.confProj[targetM] + c.confRet[targetM];
      const totMth = confMth + c.pipeProj[targetM] + c.pipeRet[targetM];
      return Math.abs(confMth) > 0.005 || totMth > 0.005;
    });

    let mthProjTotal = 0;
    let mthRetTotal = 0;
    for (const c of monthActiveClients) {
      mthProjTotal += c.confProj[targetM];
      mthRetTotal += c.confRet[targetM];
    }
    const mthGrandTotal = mthProjTotal + mthRetTotal;
    setCell(1445, 3, formatCurrencyGBP(mthGrandTotal));
    setCell(1446, 3, formatCurrencyGBP(mthProjTotal));
    setCell(1447, 3, formatCurrencyGBP(mthRetTotal));

    mgmtRepEntities.monthActiveClients = monthActiveClients.map((c) => ({
      name: c.name,
      project: c.confProj[targetM],
      retainer: c.confRet[targetM],
      total: c.confProj[targetM] + c.confRet[targetM],
    }));
    for (let i = 0; i < 201; i++) {
      const r1 = 1450 + i;
      if (i < monthActiveClients.length) {
        const c = monthActiveClients[i];
        const cp = c.confProj[targetM];
        const cr = c.confRet[targetM];
        const tot = cp + cr;
        setCell(r1, 1, c.name);
        setCell(r1, 2, formatCurrencyGBP(cp));
        setCell(r1, 3, formatCurrencyGBP(cr));
        setCell(r1, 4, tot !== 0 ? formatCurrencyGBP(tot) : "");
        setCell(r1, 5, tot !== 0 && mthGrandTotal !== 0 ? formatPercentWhole(tot / mthGrandTotal) : "");
      } else {
        for (let col = 1; col <= 5; col++) setCell(r1, col, "");
      }
    }

    // 2. YTD Client Breakdown (G1450:K1650) & Stacked Column (A1679:M1705): include net-negative credit-note clients
    const ytdActiveClients = sortedClients.filter((c) => {
      let ytdConf = 0;
      for (let m = 0; m <= targetM; m++) ytdConf += c.confProj[m] + c.confRet[m];
      const yrConf = c.confProj.reduce((a, b) => a + b, 0) + c.confRet.reduce((a, b) => a + b, 0);
      return Math.abs(ytdConf) > 0.005 || Math.abs(yrConf) > 0.005;
    });

    let ytdProjTotal = 0;
    let ytdRetTotal = 0;
    for (const c of ytdActiveClients) {
      for (let m = 0; m <= targetM; m++) {
        ytdProjTotal += c.confProj[m];
        ytdRetTotal += c.confRet[m];
      }
    }
    const ytdGrandTotal = ytdProjTotal + ytdRetTotal;
    setCell(1445, 9, formatCurrencyGBP(ytdGrandTotal));
    setCell(1446, 9, formatCurrencyGBP(ytdProjTotal));
    setCell(1447, 9, formatCurrencyGBP(ytdRetTotal));

    mgmtRepEntities.ytdActiveClients = ytdActiveClients.map((c) => {
      let cpYtd = 0;
      let crYtd = 0;
      for (let m = 0; m <= targetM; m++) {
        cpYtd += c.confProj[m];
        crYtd += c.confRet[m];
      }
      return { name: c.name, project: cpYtd, retainer: crYtd, total: cpYtd + crYtd };
    });
    for (let i = 0; i < 201; i++) {
      const r1 = 1450 + i;
      if (i < ytdActiveClients.length) {
        const c = ytdActiveClients[i];
        let cpYtd = 0;
        let crYtd = 0;
        for (let m = 0; m <= targetM; m++) {
          cpYtd += c.confProj[m];
          crYtd += c.confRet[m];
        }
        const totYtd = cpYtd + crYtd;
        setCell(r1, 7, c.name);
        setCell(r1, 8, formatCurrencyGBP(cpYtd));
        setCell(r1, 9, formatCurrencyGBP(crYtd));
        setCell(r1, 10, formatCurrencyGBP(totYtd));
        setCell(r1, 11, totYtd !== 0 && ytdGrandTotal !== 0 ? formatPercentWhole(totYtd / ytdGrandTotal) : "");
      } else {
        for (let col = 7; col <= 11; col++) setCell(r1, col, "");
      }
    }

    // Populate A1679:M1705 (YTD Stacked Column table)
    for (let m = 0; m < 12; m++) {
      const c1 = 2 + m; // B..M
      if (m <= targetM) {
        setCell(1679, c1, formatShortMonth(addMonths(currFyStartYm, m)));
      } else {
        setCell(1679, c1, "");
      }
    }
    for (let i = 0; i < 31; i++) {
      const r1 = 1680 + i;
      if (i < 30 && i < ytdActiveClients.length) {
        const c = ytdActiveClients[i];
        setCell(r1, 1, c.name);
        for (let m = 0; m < 12; m++) {
          if (m <= targetM) {
            const mTot = c.confProj[m] + c.confRet[m] + c.pipeProj[m] + c.pipeRet[m];
            setCell(r1, 2 + m, formatCurrencyGBP(mTot));
          } else {
            setCell(r1, 2 + m, "");
          }
        }
      } else {
        for (let col = 1; col <= 13; col++) setCell(r1, col, "");
      }
    }
  }

  // ============================================================================
  // SECTION J: BOOKINGS & PIPELINE BY SOURCE × MONTH (FROM CONFCALCS & PIPECALCS)
  // ============================================================================
  {
    const NO_LEAD_SOURCE_LABEL = "No lead source captured";
    const NO_LEAD_SOURCE_KEY = "__no_lead_source_captured__";
    const PROTOTYPE_LEAD_KEYS = new Set(["__proto__", "constructor", "prototype"]);

    // Extract lead sources from typed relTki.lead_sources / standard_lead_sources (uncapped beyond 41), fallback to KeyInfo!G32:G72
    const rawSources = [];
    const typedLeadSources =
      Array.isArray(relTki?.lead_sources) && relTki.lead_sources.length > 0
        ? relTki.lead_sources
        : Array.isArray(relTki?.standard_lead_sources) && relTki.standard_lead_sources.length > 0
          ? relTki.standard_lead_sources
          : null;
    if (typedLeadSources) {
      for (const s of typedLeadSources) {
        rawSources.push(String(s || "").trim());
      }
      while (rawSources.length < 41) rawSources.push("");
    } else {
      for (let r1 = 32; r1 <= 72; r1++) {
        const s = String(getCell(keyInfoGrid, r1, 7) || "").trim();
        rawSources.push(s);
      }
    }

    const configuredFullLower = new Set();
    const shortLabelCounts = new Map();
    const uniqueShortToFullLower = new Map();
    for (const fullSrc of rawSources) {
      if (!fullSrc) continue;
      const fullLower = fullSrc.toLowerCase();
      if (PROTOTYPE_LEAD_KEYS.has(fullLower)) continue;
      configuredFullLower.add(fullLower);
      const shortLbl = (fullSrc.length > 6 ? fullSrc.slice(6).trim() || fullSrc.slice(6) : fullSrc).trim();
      const shortLower = shortLbl.toLowerCase();
      if (!shortLower || PROTOTYPE_LEAD_KEYS.has(shortLower)) continue;
      shortLabelCounts.set(shortLower, (shortLabelCounts.get(shortLower) || 0) + 1);
    }
    for (const fullSrc of rawSources) {
      if (!fullSrc) continue;
      const fullLower = fullSrc.toLowerCase();
      if (PROTOTYPE_LEAD_KEYS.has(fullLower)) continue;
      const shortLbl = (fullSrc.length > 6 ? fullSrc.slice(6).trim() || fullSrc.slice(6) : fullSrc).trim();
      const shortLower = shortLbl.toLowerCase();
      if (shortLower && shortLabelCounts.get(shortLower) === 1 && !uniqueShortToFullLower.has(shortLower)) {
        uniqueShortToFullLower.set(shortLower, fullLower);
      }
    }

    const computeSourceMatrixFor12Months = (leadCol, datesVals) => {
      // 12 months ending at targetYm: m = 0..11 -> addMonths(targetYm, m - 11)
      const months12 = Array.from({ length: 12 }, (_, m) => addMonths(targetYm, m - 11));
      const monthBounds = months12.map((ym) => ({
        ym,
        label: formatLongMonth(ym),
        startSerial: ymToSerialFirstOfMonth(ym),
        endSerial: ymToSerialEndOfMonth(ym),
      }));

      // Pre-parse rows from ConfCalcs / PipeCalcs (row 2+, 0-based index 1+)
      const toSerialVal = (v, isEnd) => {
        if (typeof v === "number" && Number.isFinite(v) && v > 25000) return v;
        if (typeof v === "string" && /^\s*\d{5}(?:\.\d+)?\s*$/.test(v)) return Number(v);
        const ym = parseMonthInfo(v);
        if (!ym) return NaN;
        return isEnd ? ymToSerialEndOfMonth(ym) : ymToSerialFirstOfMonth(ym);
      };
      const records = [];
      const rowCount = Math.max(leadCol.length, datesVals.length);
      for (let r0 = 1; r0 < rowCount; r0++) {
        const src = String(leadCol[r0]?.[0] || "").trim();
        const srcLower = src.toLowerCase();
        const dv = datesVals[r0] || [];
        const hkStart = toSerialVal(dv[0], false); // Col HK: Start of month serial
        const hlEnd = toSerialVal(dv[1], true);    // Col HL: End of month serial
        const hmInc = parseNumber(dv[2]); // Col HM: Income
        const hnRev = parseNumber(dv[3]); // Col HN: Revenue
        const amount = isIncomeMode ? hmInc : hnRev;
        if (!Number.isFinite(hkStart) || !Number.isFinite(hlEnd) || amount === 0) continue;

        let resolvedKey = NO_LEAD_SOURCE_KEY;
        if (srcLower && !PROTOTYPE_LEAD_KEYS.has(srcLower)) {
          if (configuredFullLower.has(srcLower)) {
            resolvedKey = srcLower;
          } else if (uniqueShortToFullLower.has(srcLower)) {
            resolvedKey = uniqueShortToFullLower.get(srcLower);
          }
        }
        records.push({ srcLower: resolvedKey, hkStart, hlEnd, amount });
      }

      // Compute 41 sources × 12 months exactly matching Calcs SUMIFS (case-insensitive):
      const sourceRows = rawSources.map((fullSrc) => {
        const shortLabel = fullSrc.length > 6 ? fullSrc.slice(6) : fullSrc;
        const fullSrcLower = fullSrc.toLowerCase();
        const values12 = monthBounds.map((mb) => {
          if (!fullSrcLower) return 0;
          let sum = 0;
          for (const rec of records) {
            if (rec.srcLower === fullSrcLower && rec.hlEnd >= mb.startSerial && rec.hkStart <= mb.endSerial) {
              sum += rec.amount;
            }
          }
          return sum;
        });
        const total12 = values12.reduce((a, b) => a + b, 0);
        const total6 = values12.slice(6).reduce((a, b) => a + b, 0);
        const total3 = values12.slice(9).reduce((a, b) => a + b, 0);
        const total1 = values12[11] || 0;
        return { fullSrc, shortLabel, values12, total12, total6, total3, total1 };
      });

      const noLeadValues12 = monthBounds.map((mb) => {
        let sum = 0;
        for (const rec of records) {
          if (rec.srcLower === NO_LEAD_SOURCE_KEY && rec.hlEnd >= mb.startSerial && rec.hkStart <= mb.endSerial) {
            sum += rec.amount;
          }
        }
        return sum;
      });
      const noLeadSourceRow = {
        fullSrc: "",
        shortLabel: NO_LEAD_SOURCE_LABEL,
        values12: noLeadValues12,
        total12: noLeadValues12.reduce((a, b) => a + b, 0),
        total6: noLeadValues12.slice(6).reduce((a, b) => a + b, 0),
        total3: noLeadValues12.slice(9).reduce((a, b) => a + b, 0),
        total1: noLeadValues12[11] || 0,
      };

      return { monthBounds, sourceRows, noLeadSourceRow };
    };

    const populateBookingsOrPipelineSection = ({
      leadCol,
      datesVals,
      rawStartRow1,       // 1917 for Bookings, 2223 for Pipeline
      filter12HeaderRow1, // 1963 for Bookings, 2269 for Pipeline
      subRawRow1,         // 2010 for Bookings, 2316 for Pipeline
      subFilterHeaderRow1,// 2057 for Bookings, 2363 for Pipeline
      summaryRows,        // { r12: [952, 954], r6: [983, 985], r3: [1014, 1016], r1: [1045, 1047], summaryCol2: 3 or 4 }
    }) => {
      const { monthBounds, sourceRows, noLeadSourceRow } = computeSourceMatrixFor12Months(leadCol, datesVals);
      const allSourceRows = [...sourceRows, noLeadSourceRow];

      // 1. Headers for 12m raw & filter tables
      for (let m = 0; m < 12; m++) {
        setCell(rawStartRow1, 2 + m, monthBounds[m].label);
        setCell(filter12HeaderRow1, 2 + m, monthBounds[m].label);
      }
      setCell(rawStartRow1, 14, "TOTAL");
      setCell(filter12HeaderRow1, 14, "TOTAL");

      // 2. Populate raw 41 rows (placing "No lead source captured" in the last blank — or zero-total — slot if non-zero)
      const rawTableRows = [...sourceRows];
      if (Math.abs(noLeadSourceRow.total12) > 0.005 || noLeadSourceRow.values12.some((v) => Math.abs(v) > 0.005)) {
        let placedNoLead = false;
        const capIdx = Math.min(40, rawTableRows.length - 1);
        for (let i = capIdx; i >= 0; i--) {
          if (!rawTableRows[i]?.shortLabel) {
            rawTableRows[i] = noLeadSourceRow;
            placedNoLead = true;
            break;
          }
        }
        if (!placedNoLead) {
          for (let i = capIdx; i >= 0; i--) {
            if ((rawTableRows[i]?.total12 || 0) === 0) {
              rawTableRows[i] = noLeadSourceRow;
              break;
            }
          }
        }
      }
      if (rawStartRow1 === 1917) mgmtRepEntities.bookingsByLeadSource = allSourceRows;
      else if (rawStartRow1 === 2223) mgmtRepEntities.pipelineByLeadSource = allSourceRows;
      for (let i = 0; i < 41; i++) {
        const r1 = rawStartRow1 + 1 + i;
        const sr = rawTableRows[i];
        setCell(r1, 1, sr.shortLabel);
        for (let m = 0; m < 12; m++) {
          setCell(r1, 2 + m, sr.values12[m]);
        }
        setCell(r1, 14, sr.total12);
      }
      const monthTotals12 = new Array(12).fill(0);
      for (const sr of allSourceRows) {
        for (let m = 0; m < 12; m++) {
          monthTotals12[m] += sr.values12[m];
        }
      }
      const grandTotal12 = monthTotals12.reduce((a, b) => a + b, 0);
      const rawTotRow1 = rawStartRow1 + 42;
      setCell(rawTotRow1, 1, "TOTAL");
      for (let m = 0; m < 12; m++) setCell(rawTotRow1, 2 + m, monthTotals12[m]);
      setCell(rawTotRow1, 14, grandTotal12);

      // 3. Populate filtered 12m table (rows filter12HeaderRow1 + 1 .. + 41, total at + 42)
      const active12 = allSourceRows.filter((sr) => sr.shortLabel && Math.abs(sr.total12) > 0.005).slice(0, 41);
      for (let i = 0; i < 41; i++) {
        const r1 = filter12HeaderRow1 + 1 + i;
        if (i < active12.length) {
          const sr = active12[i];
          setCell(r1, 1, sr.shortLabel);
          for (let m = 0; m < 12; m++) setCell(r1, 2 + m, formatCurrencyGBP(sr.values12[m]));
          setCell(r1, 14, formatCurrencyGBP(sr.total12));
        } else {
          for (let c = 1; c <= 14; c++) setCell(r1, c, "");
        }
      }
      const filter12TotRow1 = filter12HeaderRow1 + 42;
      setCell(filter12TotRow1, 1, "TOTAL");
      for (let m = 0; m < 12; m++) setCell(filter12TotRow1, 2 + m, formatCurrencyGBP(monthTotals12[m]));
      setCell(filter12TotRow1, 14, formatCurrencyGBP(grandTotal12));

      // 4. Populate 6m (cols A:H), 3m (cols J:N), 1m (cols P:R) filtered tables at subFilterHeaderRow1
      for (let m = 0; m < 6; m++) setCell(subFilterHeaderRow1, 2 + m, monthBounds[6 + m].label);
      setCell(subFilterHeaderRow1, 8, "TOTAL");
      for (let m = 0; m < 3; m++) setCell(subFilterHeaderRow1, 11 + m, monthBounds[9 + m].label);
      setCell(subFilterHeaderRow1, 14, "TOTAL");
      setCell(subFilterHeaderRow1, 17, monthBounds[11].label);
      setCell(subFilterHeaderRow1, 18, "TOTAL");

      const active6 = allSourceRows.filter((sr) => sr.shortLabel && Math.abs(sr.total6) > 0.005).slice(0, 41);
      const active3 = allSourceRows.filter((sr) => sr.shortLabel && Math.abs(sr.total3) > 0.005).slice(0, 41);
      const active1 = allSourceRows.filter((sr) => sr.shortLabel && Math.abs(sr.total1) > 0.005).slice(0, 41);

      for (let i = 0; i < 41; i++) {
        const r1 = subFilterHeaderRow1 + 1 + i;
        // 6m block (cols 1..8)
        if (i < active6.length) {
          const sr = active6[i];
          setCell(r1, 1, sr.shortLabel);
          for (let m = 0; m < 6; m++) setCell(r1, 2 + m, formatCurrencyGBP(sr.values12[6 + m]));
          setCell(r1, 8, formatCurrencyGBP(sr.total6));
        } else {
          for (let c = 1; c <= 8; c++) setCell(r1, c, "");
        }
        // 3m block (cols 10..14)
        if (i < active3.length) {
          const sr = active3[i];
          setCell(r1, 10, sr.shortLabel);
          for (let m = 0; m < 3; m++) setCell(r1, 11 + m, formatCurrencyGBP(sr.values12[9 + m]));
          setCell(r1, 14, formatCurrencyGBP(sr.total3));
        } else {
          for (let c = 10; c <= 14; c++) setCell(r1, c, "");
        }
        // 1m block (cols 16..18)
        if (i < active1.length) {
          const sr = active1[i];
          setCell(r1, 16, sr.shortLabel);
          setCell(r1, 17, formatCurrencyGBP(sr.total1));
          setCell(r1, 18, formatCurrencyGBP(sr.total1));
        } else {
          for (let c = 16; c <= 18; c++) setCell(r1, c, "");
        }
      }

      const grandTotal6 = monthTotals12.slice(6).reduce((a, b) => a + b, 0);
      const grandTotal3 = monthTotals12.slice(9).reduce((a, b) => a + b, 0);
      const grandTotal1 = monthTotals12[11] || 0;

      const subTotRow1 = subFilterHeaderRow1 + 42;
      setCell(subTotRow1, 1, "TOTAL");
      for (let m = 0; m < 6; m++) setCell(subTotRow1, 2 + m, formatCurrencyGBP(monthTotals12[6 + m]));
      setCell(subTotRow1, 8, formatCurrencyGBP(grandTotal6));
      setCell(subTotRow1, 10, "TOTAL");
      for (let m = 0; m < 3; m++) setCell(subTotRow1, 11 + m, formatCurrencyGBP(monthTotals12[9 + m]));
      setCell(subTotRow1, 14, formatCurrencyGBP(grandTotal3));
      setCell(subTotRow1, 16, "TOTAL");
      setCell(subTotRow1, 17, formatCurrencyGBP(grandTotal1));
      setCell(subTotRow1, 18, formatCurrencyGBP(grandTotal1));

      // 5. Populate slide summary cells (952..1174)
      const writeSumPair = (rowsPair, totalVal) => {
        const fmt = formatCurrencyGBP(totalVal);
        setCell(rowsPair[0], 2, fmt);
        setCell(rowsPair[0], 9, fmt);
        setCell(rowsPair[1], summaryRows.summaryColLeft, fmt);
        setCell(rowsPair[1], summaryRows.summaryColRight, fmt);
      };
      writeSumPair(summaryRows.r12, grandTotal12);
      writeSumPair(summaryRows.r6, grandTotal6);
      writeSumPair(summaryRows.r3, grandTotal3);
      writeSumPair(summaryRows.r1, grandTotal1);
    };

    // Bookings (ConfCalcs)
    populateBookingsOrPipelineSection({
      leadCol: confLeadCol,
      datesVals: confDatesVals,
      rawStartRow1: 1917,
      filter12HeaderRow1: 1963,
      subRawRow1: 2010,
      subFilterHeaderRow1: 2057,
      summaryRows: {
        r12: [952, 954],
        r6: [983, 985],
        r3: [1014, 1016],
        r1: [1045, 1047],
        summaryColLeft: 3,
        summaryColRight: 11,
      },
    });

    // Pipeline (PipeCalcs)
    populateBookingsOrPipelineSection({
      leadCol: pipeLeadCol,
      datesVals: pipeDatesVals,
      rawStartRow1: 2223,
      filter12HeaderRow1: 2269,
      subRawRow1: 2316,
      subFilterHeaderRow1: 2363,
      summaryRows: {
        r12: [1079, 1081],
        r6: [1110, 1112],
        r3: [1141, 1143],
        r1: [1172, 1174],
        summaryColLeft: 4,
        summaryColRight: 12,
      },
    });
  }

  // ============================================================================
  // SECTION K: UTILISATION (A1223:J1244) FROM TIMECOMP
  // ============================================================================
  const clearUtilRows_ = () => {
    for (let i = 0; i < 50; i++) {
      const r1 = 1224 + i;
      for (let c = 1; c <= 10; c++) setCell(r1, c, "");
    }
  };
  const fmtUtilHours_ = (raw) => {
    if (raw === null || raw === undefined || raw === "") return "0";
    if (typeof raw === "number") return Number.isFinite(raw) ? String(Math.round(raw * 10) / 10) : "0";
    const s = String(raw).trim();
    if (!s || s.startsWith("#")) return s.startsWith("#DIV/0!") ? "#DIV/0!" : s || "0";
    const n = Number(s.replace(/,/g, ""));
    return Number.isFinite(n) ? String(Math.round(n * 10) / 10) : s;
  };
  const fmtUtilPct_ = (raw) => {
    if (raw === null || raw === undefined || raw === "") return "";
    const s = String(raw).trim();
    if (/^#DIV\/0!/i.test(s)) return "#DIV/0!";
    if (s.startsWith("#")) return "";
    return hasNumericValue(raw) ? formatPercentWhole(parseRatioValue(raw)) : s;
  };
  let utilPopulated = false;
  if (timeCompGrid.length >= 10) {
    // Find targetYm block in TimeComp row 4 (index 3)
    const tcRow4 = timeCompGrid[3] || [];
    const tcRow8 = timeCompGrid[7] || [];
    let tcMonthStartCol0 = -1;
    const targetIdx = monthIndex(targetYm);
    for (let c0 = 0; c0 < tcRow4.length; c0++) {
      const ym = parseMonthInfo(tcRow4[c0]);
      if (ym && monthIndex(ym) === targetIdx) {
        tcMonthStartCol0 = c0;
        break;
      }
    }

    if (tcMonthStartCol0 >= 0) {
      // Find sub-column offsets within the month block from row 8 headers
      const findSubCol0 = (headerName) => {
        const target = headerName.toLowerCase();
        for (let c0 = tcMonthStartCol0; c0 < Math.min(tcRow8.length, tcMonthStartCol0 + 15); c0++) {
          if (String(tcRow8[c0] || "").trim().toLowerCase() === target) return c0;
        }
        return -1;
      };
      const colBillable = findSubCol0("Billable hrs logged");
      const colTotalLogged = findSubCol0("Total hrs logged");
      const colActualWorking = findSubCol0("Actual working hours");
      const colMissingHrs = findSubCol0("Missing hrs");
      const colUtilPct = findSubCol0("Util %");
      const colUtilTargetAch = findSubCol0("Util target ach %");
      // Util target % is in TimeComp!A8:D8
      let colUtilTarget = -1;
      for (let c0 = 0; c0 < 4; c0++) {
        if (String(tcRow8[c0] || "").trim().toLowerCase() === "util target %") colUtilTarget = c0;
      }

      const extractEmpRow = (tcRow0) => {
        const r = timeCompGrid[tcRow0] || [];
        const name = String(r[0] || "").trim();
        if (!name) return null;
        return {
          name,
          billable: fmtUtilHours_(colBillable >= 0 ? r[colBillable] : "0"),
          totalLogged: fmtUtilHours_(colTotalLogged >= 0 ? r[colTotalLogged] : "0"),
          actualWorking: fmtUtilHours_(colActualWorking >= 0 ? r[colActualWorking] : "0"),
          missingHrs: fmtUtilHours_(colMissingHrs >= 0 ? r[colMissingHrs] : "0"),
          utilPct: fmtUtilPct_(colUtilPct >= 0 ? r[colUtilPct] : ""),
          utilTarget: fmtUtilPct_(colUtilTarget >= 0 ? r[colUtilTarget] : ""),
          utilTargetAch: fmtUtilPct_(colUtilTargetAch >= 0 ? r[colUtilTargetAch] : ""),
        };
      };

      const totalEmp = extractEmpRow(9) || {
        name: "Total",
        billable: "0",
        totalLogged: "0",
        actualWorking: "0",
        missingHrs: "0",
        utilPct: "",
        utilTarget: "",
        utilTargetAch: "",
      };
      const tcHasIncludeCol = hasTimeCompIncludeColumn_(timeCompGrid);
      const maxTcR0 = Number.isInteger(timeCompGrid._maxStaffRow0)
        ? Math.min(timeCompGrid._maxStaffRow0, timeCompGrid.length - 1)
        : Math.min(61, timeCompGrid.length - 1);
      const empRows = [];
      for (let r0 = 11; r0 <= maxTcR0; r0++) {
        if (!isTimeCompStaffRowIncluded_(timeCompGrid[r0], { hasIncludeColumn: tcHasIncludeCol })) continue;
        const emp = extractEmpRow(r0);
        if (emp) empRows.push(emp);
      }
      mgmtRepEntities.staffUtilisationRows = empRows;

      const stack = [
        ...(empRows.length > 0 ? empRows : [{ name: "", billable: "", totalLogged: "", actualWorking: "", missingHrs: "", utilPct: "", utilTarget: "", utilTargetAch: "" }]),
        { name: "", billable: "", totalLogged: "", actualWorking: "", missingHrs: "", utilPct: "", utilTarget: "", utilTargetAch: "" },
        totalEmp,
      ];

      for (let i = 0; i < 50; i++) {
        const r1 = 1224 + i;
        if (i < stack.length) {
          const item = stack[i];
          setCell(r1, 1, item.name);
          setCell(r1, 2, item.billable);
          setCell(r1, 3, item.totalLogged);
          setCell(r1, 4, item.actualWorking);
          setCell(r1, 5, item.missingHrs);
          setCell(r1, 6, "");
          setCell(r1, 7, item.utilPct);
          setCell(r1, 8, item.utilTarget);
          setCell(r1, 9, "");
          setCell(r1, 10, item.utilTargetAch);
        } else {
          for (let c = 1; c <= 10; c++) setCell(r1, c, "");
        }
      }
      utilPopulated = true;
    }
  }
  if (!utilPopulated) {
    clearUtilRows_();
  }

  const charts = renderMgmtRepChartsFromGrid(mgmtGrid);
  const chartIdMap = buildMgmtRepChartIdMapFromGrid(mgmtGrid);

  const resultObj = {
    mgmtGrid,
    mgmtRepEntities,
    charts,
    chartIdMap,
    targetYm,
    reportMonthLabel: formatLongMonth(targetYm),
    hasNBToFind,
  };

  if (l1CacheKey && !checkedCategoriesOverride && forceMode !== "grid" && persistToSupabase !== false) {
    _mgmtRepL1Cache.set(l1CacheKey, {
      expiresAt: Date.now() + MGMT_REP_L1_TTL_MS,
      value: resultObj,
    });
  }

  return resultObj;
}

// ============================================================================
// NATIVE TABLE STYLING & CONDITIONAL FORMATTING ENGINE
// ============================================================================

function parseThresholdNumber_(raw, mgmtGrid) {
  if (raw === null || raw === undefined) return 0;
  const s = String(raw).trim();
  // Cell reference like "=$M$1232"
  const m = s.match(/^=?\$?([A-Z]+)\$?(\d+)$/i);
  if (m) {
    const coords = parseA1RangeCoords(`${m[1]}${m[2]}`);
    if (coords) {
      const parsed = parseCellValueForCond_(mgmtGrid?.[coords.startRow0]?.[coords.startCol0]);
      return Number.isFinite(parsed.num) ? parsed.num : 0;
    }
  }
  if (s.endsWith("%")) {
    return parseFloat(s.slice(0, -1)) / 100;
  }
  return parseNumber(s);
}

function parseCellValueForCond_(rawVal, isPctHint = false) {
  if (rawVal === null || rawVal === undefined || rawVal === "") return { isBlank: true, num: NaN, str: "" };
  const str = String(rawVal).trim();
  if (!str) return { isBlank: true, num: NaN, str: "" };
  if (str.endsWith("%") || str.includes("%")) {
    const cleaned = str.replace(/[▲▼%,\s+]/g, "");
    const n = Number(cleaned);
    return { isBlank: false, num: Number.isFinite(n) ? n / 100 : NaN, str };
  }
  const hasDigits = /\d/.test(str);
  if (!hasDigits) return { isBlank: false, num: NaN, str };
  const n = parseNumber(str);
  return { isBlank: false, num: isPctHint ? n / 100 : n, str };
}

function rgbObjToHex_(c) {
  if (!c || typeof c !== "object") return null;
  const r = Math.max(0, Math.min(255, Math.round((c.red ?? 0) * 255)));
  const g = Math.max(0, Math.min(255, Math.round((c.green ?? 0) * 255)));
  const b = Math.max(0, Math.min(255, Math.round((c.blue ?? 0) * 255)));
  return "#" + [r, g, b].map((x) => x.toString(16).padStart(2, "0")).join("");
}

function evaluateConditionalRuleAtCell_(cf, r0, c0, mgmtGrid) {
  const br = cf.booleanRule;
  if (!br || !br.condition) return false;
  const type = br.condition.type;
  const condVals = (br.condition.values || []).map((v) => v.userEnteredValue ?? "");
  const rawCell = mgmtGrid?.[r0]?.[c0] ?? "";
  const cellInfo = parseCellValueForCond_(rawCell);

  if (type === "NOT_BLANK") {
    return !cellInfo.isBlank;
  }
  if (type === "BLANK") {
    return cellInfo.isBlank;
  }
  if (type === "TEXT_CONTAINS") {
    const needle = String(condVals[0] || "").toLowerCase();
    return Boolean(needle && cellInfo.str.toLowerCase().includes(needle));
  }
  if (
    type === "NUMBER_LESS" ||
    type === "NUMBER_LESS_THAN_EQ" ||
    type === "NUMBER_GREATER" ||
    type === "NUMBER_GREATER_THAN_EQ" ||
    type === "NUMBER_BETWEEN"
  ) {
    if (cellInfo.isBlank || !Number.isFinite(cellInfo.num)) return false;
    const v0 = parseThresholdNumber_(condVals[0], mgmtGrid);
    if (type === "NUMBER_LESS") return cellInfo.num < v0 - 1e-9;
    if (type === "NUMBER_LESS_THAN_EQ") return cellInfo.num <= v0 + 1e-9;
    if (type === "NUMBER_GREATER") return cellInfo.num > v0 + 1e-9;
    if (type === "NUMBER_GREATER_THAN_EQ") return cellInfo.num >= v0 - 1e-9;
    if (type === "NUMBER_BETWEEN") {
      const v1 = parseThresholdNumber_(condVals[1], mgmtGrid);
      const lo = Math.min(v0, v1);
      const hi = Math.max(v0, v1);
      return cellInfo.num >= lo - 1e-9 && cellInfo.num <= hi + 1e-9;
    }
  }
  if (type === "CUSTOM_FORMULA") {
    const f = String(condVals[0] || "").trim();
    // 1. Overheads empty row: =$AB372=""
    if (f === '=$AB372=""') {
      return String(mgmtGrid?.[r0]?.[27] ?? "").trim() === "";
    }
    // 2. Overheads Total row checks
    if (f.startsWith('=AND($AB372="Total"')) {
      const isTotal = String(mgmtGrid?.[r0]?.[27] ?? "").trim() === "Total";
      if (!isTotal) return false;
      const afInfo = parseCellValueForCond_(mgmtGrid?.[r0]?.[31]); // AF (col 32, idx 31)
      const agInfo = parseCellValueForCond_(mgmtGrid?.[r0]?.[32]); // AG (col 33, idx 32)
      if (f.includes("AF372<0.5%")) return agInfo.num < 0.005;
      if (f.includes("AF372>=0.5%")) return agInfo.num >= 0.005;
      if (f.includes("AF372<0.5")) return afInfo.num < 0.5;
      if (f.includes("AF372>=0.5")) return afInfo.num >= 0.5;
      return true;
    }
    if (f === '=$AB372="Total"') {
      return String(mgmtGrid?.[r0]?.[27] ?? "").trim() === "Total";
    }
    // 3. Hide row checks
    if (f === '=$U119="Hide"' || f === '=$U515="Hide"') {
      return String(mgmtGrid?.[r0]?.[20] ?? "").trim() === "Hide";
    }
    if (f === '=$A556="Hide"' || f === '=$A656="Hide"') {
      return String(mgmtGrid?.[r0]?.[0] ?? "").trim() === "Hide";
    }
    // 4. MonthSnapshot & QuarterSnapshot Up/Down checks: =H19="Up", =H20="Down", etc.
    const mUpDown = f.match(/^=([A-Z]+)(\d+)="(Up|Down)"$/i);
    if (mUpDown) {
      const coords = parseA1RangeCoords(`${mUpDown[1]}${mUpDown[2]}`);
      if (coords) {
        return String(mgmtGrid?.[coords.startRow0]?.[coords.startCol0] ?? "").trim() === mUpDown[3];
      }
    }
    // 5. Utilisation rules (rows 1224..1274)
    if (f === '=$A1224="Total"') {
      return String(mgmtGrid?.[r0]?.[0] ?? "").trim() === "Total";
    }
    if (f === '=AND($A1224="",$A1223="")') {
      return String(mgmtGrid?.[r0]?.[0] ?? "").trim() === "" && String(mgmtGrid?.[r0 - 1]?.[0] ?? "").trim() === "";
    }
    if (f.startsWith('=AND(A1224<>""')) {
      const aStr = String(mgmtGrid?.[r0]?.[0] ?? "").trim();
      if (!aStr) return false;
      const dNum = parseNumber(mgmtGrid?.[r0]?.[3]); // D: Actual working hrs
      const eNum = parseNumber(mgmtGrid?.[r0]?.[4]); // E: Hours not tracked
      const jInfo = parseCellValueForCond_(mgmtGrid?.[r0]?.[9]); // J: Actual v target %
      const resolveUtilThreshold = (cellA1, fallback) => {
        const raw = mgmtGrid?.[Number(cellA1.slice(1)) - 1]?.[12]; // Col M (idx 12)
        if (raw === undefined || raw === null || String(raw).trim() === "") return fallback;
        const parsed = parseCellValueForCond_(raw);
        return Number.isFinite(parsed.num) ? parsed.num : fallback;
      };
      const tHighMissing = resolveUtilThreshold("M1226", 0.1);
      const tLowMissing = resolveUtilThreshold("M1228", 0.05);
      const tMinTarget = resolveUtilThreshold("M1230", 0.75);
      const tHighTarget = resolveUtilThreshold("M1232", 0.85);
      if (f.includes("E1224/D1224")) {
        if (dNum <= 0) return false;
        const ratioED = eNum / dNum;
        if (f.includes("(E1224/D1224)>$M$1226")) return ratioED > tHighMissing;
        if (f.includes("(E1224/D1224)<$M$1228")) return ratioED < tLowMissing;
        if (f.includes("(E1224/D1224)<$M$1226")) return ratioED <= tHighMissing;
      }
      if (Number.isFinite(jInfo.num)) {
        if (f.includes("J1224>$M$1232")) return jInfo.num > tHighTarget;
        if (f.includes("J1224>$M$1230")) return jInfo.num >= tMinTarget;
        if (f.includes("J1224<$M$1230")) return jInfo.num < tMinTarget;
      }
    }
  }
  return false;
}

/**
 * Builds the array of styled table objects ({ code, sheetName, rangeA1, rowCount, colCount, rows })
 * from a 2D MgmtRep grid, applying exact base styles and conditional formatting rules.
 */
export function buildNativeStyledTables(mgmtGrid = [], chartRefsList = [], templateStylesOverride = null) {
  const tpl = applyTemplateStyleBaselinePatches_(templateStylesOverride || getTemplateStyles_());
  const blocks = tpl.blocks || [];
  const condRules = tpl.conditionalFormats || [];

  // Index base style blocks by (r0, c0) for O(1) lookup
  const baseStyleMap = new Map();
  for (const blk of blocks) {
    const rStart = blk.startRow || 0;
    const cStart = blk.startCol || 0;
    (blk.rows || []).forEach((rowArr, rIdx) => {
      (rowArr || []).forEach((cellStyle, cIdx) => {
        const key = `${rStart + rIdx}:${cStart + cIdx}`;
        if (!baseStyleMap.has(key)) {
          baseStyleMap.set(key, cellStyle);
        }
      });
    });
  }

  return chartRefsList
    .filter((ref) => ref && (ref.rangeA1 || ref.range))
    .map((ref) => {
      const rawRange = String(ref.rangeA1 || ref.range || "").trim();
      const cleanRangeA1 = rawRange.includes("!") ? rawRange.split("!")[1] : rawRange;
      const coords = parseA1RangeCoords(cleanRangeA1);
      if (!coords) return null;
      const { startRow0, endRow0, startCol0, endCol0 } = coords;
      const codeLower = String(ref.code || "").trim().toLowerCase();
      const isUtilTable = /^\[util\d*\]$/.test(codeLower) || (startRow0 === 1222 && startCol0 === 0);
      const rows = [];

      for (let r0 = startRow0; r0 <= endRow0; r0++) {
        const isHideRow = String(mgmtGrid?.[r0]?.[startCol0] ?? "").trim().toLowerCase() === "hide";
        const rowCells = [];
        for (let c0 = startCol0; c0 <= endCol0; c0++) {
          const rawCell = mgmtGrid?.[r0]?.[c0] ?? "";
          const rawText = r0 === startRow0 ? formatSerialDateIfNumeric(rawCell) : String(rawCell);
          const text = c0 === startCol0 ? normalizeReportLabel(rawText) : rawText;
          // Lookup base style (for Overheads30..60 rows > 431, inherit from row 372)
          const styleLookupRow0 = r0 > 430 && r0 <= 492 && c0 >= 27 && c0 <= 32 ? 371 : r0;
          const base = baseStyleMap.get(`${styleLookupRow0}:${c0}`) || {
            bg: "#ffffff",
            fg: "#000000",
            bold: false,
            italic: false,
            underline: false,
            fontSize: 10,
            fontFamily: "Arial",
            align: "",
            valign: "MIDDLE",
          };

          const cellStyle = { ...base };

          // Evaluate conditional formatting rules in order (first matching rule wins per property in Google Sheets)
          let bgApplied = false;
          let fgApplied = false;
          let boldApplied = false;

          for (const cf of condRules) {
            const inRange = (cf.ranges || []).some(
              (rg) =>
                r0 >= (rg.startRowIndex ?? 0) &&
                r0 < (rg.endRowIndex ?? 0) &&
                c0 >= (rg.startColumnIndex ?? 0) &&
                c0 < (rg.endColumnIndex ?? 0)
            );
            if (!inRange) continue;
            if (!evaluateConditionalRuleAtCell_(cf, r0, c0, mgmtGrid)) continue;

            const fmt = cf.booleanRule?.format || {};
            const cfBg = rgbObjToHex_(fmt.backgroundColorStyle?.rgbColor ?? fmt.backgroundColor);
            const cfFg = rgbObjToHex_(fmt.textFormat?.foregroundColorStyle?.rgbColor ?? fmt.textFormat?.foregroundColor);
            if (cfBg && !bgApplied) {
              cellStyle.bg = cfBg;
              bgApplied = true;
            }
            if (cfFg && !fgApplied) {
              cellStyle.fg = cfFg;
              fgApplied = true;
            }
            if (typeof fmt.textFormat?.bold === "boolean" && !boldApplied) {
              cellStyle.bold = fmt.textFormat.bold;
              boldApplied = true;
            }
            // Google Sheets stops after the first matching conditional formatting rule
            break;
          }

          if (isHideRow) {
            cellStyle.bg = "#f3f3f3";
            cellStyle.fg = "#f3f3f3";
          }

          let align = String(cellStyle.align || "").toUpperCase();
          if (isUtilTable && c0 > startCol0) {
            align = "CENTER";
          } else if (!align) {
            align = /^[£$€\-\d(▲▼+]/.test(text.trim()) && c0 > startCol0 ? "RIGHT" : "LEFT";
          }

          rowCells.push({
            v: text,
            text,
            bg: cellStyle.bg || "#ffffff",
            fg: cellStyle.fg || "#000000",
            b: Boolean(cellStyle.bold),
            bold: Boolean(cellStyle.bold),
            i: Boolean(cellStyle.italic),
            italic: Boolean(cellStyle.italic),
            u: Boolean(cellStyle.underline),
            underline: Boolean(cellStyle.underline),
            fontSize: cellStyle.fontSize || 10,
            fontFamily: cellStyle.fontFamily || "Arial",
            a: align.toLowerCase(),
            align,
            valign: cellStyle.valign || "MIDDLE",
          });
        }
        rows.push(rowCells);
      }

      if (PERF_TABLES_WITH_NB_ROW.has(codeLower) && Array.isArray(rows[5])) {
        const isCollapsedNbRow = !rows[5].some((cell) => String(cell?.text ?? "").trim().length > 0);
        if (isCollapsedNbRow) {
          for (const cell of rows[5]) {
            cell.fontSize = 1;
          }
        }
      }

      return {
        code: ref.code,
        label: ref.label || String(ref.code || "").replace(/^\[|\]$/g, ""),
        sheetName: ref.sheetName || "MgmtRep",
        range: rawRange.includes("!") ? rawRange : `MgmtRep!${rawRange}`,
        rangeA1: cleanRangeA1,
        rowCount: rows.length,
        colCount: rows[0]?.length || 0,
        rows,
      };
    })
    .filter(Boolean);
}

// ============================================================================
// HIGH-DPI SVG RASTERIZER & NATIVE GOOGLE SLIDES DECK UPDATER
// ============================================================================

let _cachedBundledChartFontFiles = null;

function getBundledChartFontFiles_() {
  if (_cachedBundledChartFontFiles !== null) return _cachedBundledChartFontFiles;
  const fontNames = ["Roboto-Regular.ttf", "Roboto-Bold.ttf", "Roboto-Italic.ttf"];
  const candidateDirs = [
    path.join(process.cwd(), "assets", "fonts"),
    path.join(process.cwd(), "pulse-management-system", "assets", "fonts"),
  ];
  try {
    const moduleDir = path.dirname(fileURLToPath(import.meta.url));
    candidateDirs.push(path.resolve(moduleDir, "..", "assets", "fonts"));
  } catch (_) { }

  for (const dir of candidateDirs) {
    const found = fontNames.map((n) => path.join(/*turbopackIgnore: true*/ dir, n)).filter((p) => fs.existsSync(/*turbopackIgnore: true*/ p));
    if (found.length > 0) {
      _cachedBundledChartFontFiles = found;
      return found;
    }
  }
  _cachedBundledChartFontFiles = [];
  return [];
}

export function rasterizeSvgToPngBuffer(svgString, scale = 2) {
  const fontFiles = getBundledChartFontFiles_();
  const resvg = new Resvg(svgString, {
    fitTo: { mode: "zoom", value: scale },
    font: {
      fontFiles,
      loadSystemFonts: fontFiles.length === 0,
      defaultFontFamily: "Roboto",
      sansSerifFamily: "Roboto",
    },
  });
  const rendered = resvg.render();
  return rendered.asPng();
}

async function ensureChartStorageBucket_(sb) {
  if (!sb) return false;
  try {
    const { data: buckets } = await sb.storage.listBuckets();
    if (!buckets?.some((b) => b.name === EOM_CHART_STORAGE_BUCKET)) {
      await sb.storage.createBucket(EOM_CHART_STORAGE_BUCKET, {
        public: false,
        fileSizeLimit: 10485760,
      });
    }
    return true;
  } catch (err) {
    console.warn("[mgmtRepEngine] Bucket check warning:", err?.message);
    return false;
  }
}

function hexToRgbColor_(hex) {
  const clean = String(hex || "#000000").replace("#", "").trim();
  if (!/^[0-9a-f]{6}$/i.test(clean)) return { red: 0, green: 0, blue: 0 };
  return {
    red: parseInt(clean.slice(0, 2), 16) / 255,
    green: parseInt(clean.slice(2, 4), 16) / 255,
    blue: parseInt(clean.slice(4, 6), 16) / 255,
  };
}

function getSlidesCellFontSizePt_(cell) {
  for (const te of cell?.text?.textElements || []) {
    const fs = te?.textRun?.style?.fontSize;
    if (fs?.unit === "PT" && Number.isFinite(Number(fs?.magnitude)) && Number(fs.magnitude) > 0) {
      return Number(fs.magnitude);
    }
  }
  return null;
}

function getSlideNotesAndText_(slide) {
  let notesText = "";
  for (const ne of slide?.slideProperties?.notesPage?.pageElements || []) {
    for (const te of ne.shape?.text?.textElements || []) {
      if (te.textRun?.content) notesText += te.textRun.content;
    }
  }
  let slideText = "";
  for (const pe of slide?.pageElements || []) {
    for (const te of pe.shape?.text?.textElements || []) {
      if (te.textRun?.content) slideText += te.textRun.content;
    }
  }
  return {
    notesText,
    notesLower: notesText.toLowerCase(),
    slideText,
    slideTextLower: slideText.toLowerCase(),
  };
}

function resolveSparklineGroupChartId_(isQuarterSnap, pe, slideChartElements = []) {
  if (!Array.isArray(slideChartElements) || slideChartElements.length !== 5) return null;
  const sortedByX = [...slideChartElements].sort(
    (a, b) => (a.transform?.translateX ?? 0) - (b.transform?.translateX ?? 0)
  );
  const leftId = isQuarterSnap ? 531345867 : 1308389059;
  if (sortedByX[0]?.objectId === pe.objectId) return leftId;

  const midPair = sortedByX.slice(1, 3).sort(
    (a, b) => (a.transform?.translateY ?? 0) - (b.transform?.translateY ?? 0)
  );
  if (midPair[0]?.objectId === pe.objectId) return isQuarterSnap ? 478763476 : 207153163;
  if (midPair[1]?.objectId === pe.objectId) return isQuarterSnap ? 1246520464 : 223244050;

  const rightPair = sortedByX.slice(3, 5).sort(
    (a, b) => (a.transform?.translateY ?? 0) - (b.transform?.translateY ?? 0)
  );
  if (rightPair[0]?.objectId === pe.objectId) return isQuarterSnap ? 717707403 : 1552264321;
  if (rightPair[1]?.objectId === pe.objectId) return isQuarterSnap ? 1026686269 : 135522675;
  return null;
}

/**
 * Resolves a Google Slides chart element (either a linked sheetsChart or an already-replaced
 * PULSE_CHART image) to a canonical chartId present in `chartIdMap`.
 * Prioritizes explicit `[Chart:<Code>]` speaker notes tags, then existing `PULSE_CHART:` /
 * canonical `sheetsChart.chartId`, and finally speaker-note/slide-title/geometry fallbacks.
 */
export function resolveCanonicalChartIdForSlideElement(slide, pe, slideChartElements = [], chartIdMap = new Map()) {
  if (!pe?.sheetsChart && !pe?.image) return null;
  if (pe?.image && !/PULSE_CHART:/.test(String(pe.title || pe.description || ""))) return null;

  const { notesText, notesLower, slideTextLower } = getSlideNotesAndText_(slide);

  // 1. Explicit [Chart:...] speaker note tags override stale PULSE_CHART:<oldId> and copied sheetsChartIds
  const explicitChartTags = parseChartSpeakerNoteCodes(notesText);
  if (explicitChartTags.length > 0) {
    const sparkTag = explicitChartTags.find(
      (t) => t.sparklineGroup === "quarter" || t.sparklineGroup === "month"
    );
    if (sparkTag && slideChartElements.length === 5) {
      return resolveSparklineGroupChartId_(sparkTag.sparklineGroup === "quarter", pe, slideChartElements);
    }
    const singleChartTags = explicitChartTags.filter((t) => Number.isFinite(t.chartId));
    if (singleChartTags.length === 1) {
      return singleChartTags[0].chartId;
    }
    if (singleChartTags.length > 1) {
      const sortedEls = [...slideChartElements].sort((a, b) => {
        const dx = (a.transform?.translateX ?? 0) - (b.transform?.translateX ?? 0);
        if (dx !== 0) return dx;
        return (a.transform?.translateY ?? 0) - (b.transform?.translateY ?? 0);
      });
      const idx = sortedEls.findIndex((el) => el.objectId === pe.objectId);
      const chosen = singleChartTags[idx >= 0 && idx < singleChartTags.length ? idx : 0];
      return chosen.chartId;
    }
  }

  // 2. Existing PULSE_CHART:<id> image alt-text match
  if (pe?.image) {
    const alt = String(pe.title || pe.description || "");
    const m = alt.match(/PULSE_CHART:(\d+)/);
    if (m) {
      const cid = Number(m[1]);
      if (chartIdMap.has(cid)) return cid;
    }
  }

  // 3. Direct canonical sheetsChart.chartId match
  if (pe?.sheetsChart?.chartId) {
    const directId = Number(pe.sheetsChart.chartId);
    if (chartIdMap.has(directId)) return directId;
  }

  // 4. 5-sparkline Snapshot slides ([MonthSnapshot] / [QuarterSnapshot])
  const isQuarterSnap = notesLower.includes("[quartersnapshot]") || slideTextLower.includes("quarter snapshot");
  const isMonthSnap = notesLower.includes("[monthsnapshot]") || slideTextLower.includes("month snapshot");
  if ((isQuarterSnap || isMonthSnap) && slideChartElements.length === 5) {
    return resolveSparklineGroupChartId_(isQuarterSnap, pe, slideChartElements);
  }

  // 5. Single-chart slides matched by speaker notes or slide title/text
  if (notesLower.includes("[cashflow]") || slideTextLower.includes("cashflow forecast")) {
    return 1922083043;
  }
  if (
    slideTextLower.includes("revenue and profit over time") ||
    slideTextLower.includes("revenue & profit over time") ||
    slideTextLower.includes("income and profit over time") ||
    slideTextLower.includes("income & profit over time")
  ) {
    return 891278136;
  }
  if (notesLower.includes("[targets]") || slideTextLower.includes("targets vs actual") || slideTextLower.includes("target vs actual")) {
    return 1834105746;
  }
  const hasYtdOrFyToken = slideTextLower.includes("ytd") || /\bfy\s*\d{2,4}\b/i.test(slideTextLower);
  if (hasYtdOrFyToken && (slideTextLower.includes("breakdown") || slideTextLower.includes("by client"))) {
    if (
      slideTextLower.includes("over time") ||
      slideTextLower.includes("by month") ||
      slideTextLower.includes("stacked")
    ) {
      return 218419526;
    }
    if (slideTextLower.includes("pie")) {
      return 2003233270;
    }
    if (/(?:revenue|income)\s+breakdown\s+by\s+client/i.test(slideTextLower)) {
      return 218419526;
    }
    const rawW = Number(pe?.size?.width?.magnitude || 0) * Math.abs(Number(pe?.transform?.scaleX) || 1);
    const rawH = Number(pe?.size?.height?.magnitude || 0) * Math.abs(Number(pe?.transform?.scaleY) || 1);
    if (rawW > 0 && rawH > 0 && rawW / rawH >= 1.78) {
      return 218419526;
    }
    return 2003233270;
  }
  if (
    (slideTextLower.includes("income by client") || slideTextLower.includes("revenue by client")) &&
    slideTextLower.includes("month") &&
    !slideTextLower.includes("ytd") &&
    !/\bfy\s*\d{2,4}\b/i.test(slideTextLower)
  ) {
    return 937912976;
  }
  if (notesLower.includes("[bookings") || slideTextLower.includes("bookings")) {
    const isPie = slideTextLower.includes("by source");
    const hasExplicitBookingTag = /\[bookings(12|6|3|1)\]/.test(notesLower);
    if (notesLower.includes("[bookings6]") || (!hasExplicitBookingTag && (slideTextLower.includes("6 month") || slideTextLower.includes("six month")))) {
      return isPie ? 1757937705 : 661522736;
    }
    if (notesLower.includes("[bookings3]") || (!hasExplicitBookingTag && (slideTextLower.includes("3 month") || slideTextLower.includes("three month")))) {
      return isPie ? 905909944 : 757133711;
    }
    if (notesLower.includes("[bookings1]") || (!hasExplicitBookingTag && (slideTextLower.includes("1 month") || slideTextLower.includes("one month")))) {
      return isPie ? 1102489229 : 1748368202;
    }
    return isPie ? 1829375263 : 854929283;
  }
  if (notesLower.includes("[pipeline") || slideTextLower.includes("pipeline")) {
    const isPie = slideTextLower.includes("by source");
    const hasExplicitPipelineTag = /\[pipeline(12|6|3|1)\]/.test(notesLower);
    if (notesLower.includes("[pipeline6]") || (!hasExplicitPipelineTag && (slideTextLower.includes("6 month") || slideTextLower.includes("six month")))) {
      return isPie ? 612915003 : 1243978213;
    }
    if (notesLower.includes("[pipeline3]") || (!hasExplicitPipelineTag && (slideTextLower.includes("3 month") || slideTextLower.includes("three month")))) {
      return isPie ? 80464875 : 289470252;
    }
    if (notesLower.includes("[pipeline1]") || (!hasExplicitPipelineTag && (slideTextLower.includes("1 month") || slideTextLower.includes("one month")))) {
      return isPie ? 488146559 : 107213514;
    }
    return isPie ? 1403245524 : 591554962;
  }

  return null;
}

const CHART_CROP_EPSILON = 0.0005;

/**
 * Normalizes a Google Slides CropProperties object or plain crop fraction object into
 * `{ left, top, right, bottom }` within [0, 0.95], returning `null` if uncropped or degenerate.
 */
export function normalizeChartCrop_(rawCrop) {
  if (!rawCrop || typeof rawCrop !== "object") return null;
  const clampEdge = (val) => {
    const n = Number(val);
    if (!Number.isFinite(n) || n < CHART_CROP_EPSILON) return 0;
    return Math.max(0, Math.min(0.95, n));
  };
  const left = clampEdge(rawCrop.left ?? rawCrop.leftOffset);
  const top = clampEdge(rawCrop.top ?? rawCrop.topOffset);
  const right = clampEdge(rawCrop.right ?? rawCrop.rightOffset);
  const bottom = clampEdge(rawCrop.bottom ?? rawCrop.bottomOffset);
  if (left + right >= 0.95 || top + bottom >= 0.95) return null;
  if (left === 0 && top === 0 && right === 0 && bottom === 0) return null;
  return { left, top, right, bottom };
}

/**
 * Extracts persisted cumulative crop fractions from a Slides element's alt text
 * (`PULSE_CHART:<id>|CROP:<l>,<t>,<r>,<b>`).
 */
export function parseSavedChartCrop_(altText) {
  const m = String(altText || "").match(/\|CROP:(\d+(?:\.\d+)?),(\d+(?:\.\d+)?),(\d+(?:\.\d+)?),(\d+(?:\.\d+)?)/);
  if (!m) return null;
  return normalizeChartCrop_({
    left: Number(m[1]),
    top: Number(m[2]),
    right: Number(m[3]),
    bottom: Number(m[4]),
  });
}

/**
 * Composes an already-applied PNG crop (`savedCrop`) with a subsequent user crop in Google Slides (`liveCrop`).
 */
export function composeChartCrops_(savedCrop, liveCrop) {
  const s = normalizeChartCrop_(savedCrop);
  const l = normalizeChartCrop_(liveCrop);
  if (!s) return l;
  if (!l) return s;
  const effW = 1 - s.left - s.right;
  const effH = 1 - s.top - s.bottom;
  const composed = normalizeChartCrop_({
    left: s.left + l.left * effW,
    top: s.top + l.top * effH,
    right: s.right + l.right * effW,
    bottom: s.bottom + l.bottom * effH,
  });
  return composed || s;
}

/**
 * Formats normalized crop fractions into a compact suffix appended after `PULSE_CHART:<id>`.
 */
export function formatChartCropTag_(crop) {
  const c = normalizeChartCrop_(crop);
  if (!c) return "";
  const fmt = (n) => String(Number(n.toFixed(6)));
  return `|CROP:${fmt(c.left)},${fmt(c.top)},${fmt(c.right)},${fmt(c.bottom)}`;
}

/**
 * Slices a chart SVG's root `viewBox`, `width`, and `height` to render only the cropped region,
 * so rasterized PNGs fill cropped Slides containers without vertical/horizontal squishing.
 */
export function applyCropToChartSvg_(svgString, crop) {
  const c = normalizeChartCrop_(crop);
  if (!svgString || !c) return svgString;
  const rawSvg = String(svgString);
  const openTagMatch = rawSvg.match(/<svg\b([^>]*)>/);
  if (!openTagMatch) return svgString;

  const attrs = openTagMatch[1] || "";
  const vbMatch = attrs.match(/\bviewBox\s*=\s*"([^"]+)"/);
  let vbX = 0;
  let vbY = 0;
  let vbW = NaN;
  let vbH = NaN;
  if (vbMatch) {
    const nums = vbMatch[1]
      .trim()
      .split(/[\s,]+/)
      .map(Number);
    if (nums.length === 4 && nums.every(Number.isFinite)) {
      [vbX, vbY, vbW, vbH] = nums;
    }
  }
  if (!Number.isFinite(vbW) || !Number.isFinite(vbH)) {
    const wMatch = attrs.match(/\bwidth\s*=\s*"([^"]+)"/);
    const hMatch = attrs.match(/\bheight\s*=\s*"([^"]+)"/);
    vbX = 0;
    vbY = 0;
    vbW = wMatch ? parseFloat(wMatch[1]) : NaN;
    vbH = hMatch ? parseFloat(hMatch[1]) : NaN;
  }
  if (!Number.isFinite(vbW) || !Number.isFinite(vbH) || vbW <= 0 || vbH <= 0) {
    return svgString;
  }

  const cropX = vbX + c.left * vbW;
  const cropY = vbY + c.top * vbH;
  const cropW = vbW * (1 - c.left - c.right);
  const cropH = vbH * (1 - c.top - c.bottom);
  if (!Number.isFinite(cropW) || !Number.isFinite(cropH) || cropW <= 1 || cropH <= 1) {
    return svgString;
  }

  const cleanedAttrs = attrs
    .replace(/\s*\bviewBox\s*=\s*"[^"]*"/g, "")
    .replace(/\s*\bwidth\s*=\s*"[^"]*"/g, "")
    .replace(/\s*\bheight\s*=\s*"[^"]*"/g, "");
  const nextOpenTag = `<svg${cleanedAttrs} viewBox="${cropX.toFixed(3)} ${cropY.toFixed(3)} ${cropW.toFixed(3)} ${cropH.toFixed(3)}" width="${cropW.toFixed(3)}" height="${cropH.toFixed(3)}">`;
  return rawSvg.replace(openTagMatch[0], nextOpenTag);
}

/**
 * Reads natural pixel dimensions from an encoded PNG IHDR chunk.
 */
export function readPngDimensions_(pngBuffer) {
  if (
    !Buffer.isBuffer(pngBuffer) ||
    pngBuffer.length < 24 ||
    pngBuffer[0] !== 0x89 ||
    pngBuffer[1] !== 0x50 ||
    pngBuffer[2] !== 0x4e ||
    pngBuffer[3] !== 0x47
  ) {
    return null;
  }
  const width = pngBuffer.readUInt32BE(16);
  const height = pngBuffer.readUInt32BE(20);
  if (!width || !height) return null;
  return { width, height };
}

/**
 * Computes Google Slides `size` and `transform` for a pre-cropped PNG so `CreateImageRequest`
 * does not shrink-and-center inside the uncropped `pe.size` aspect ratio and preserves all
 * four corner coordinates of the user's cropped slide bounding box identically.
 */
export function computeCroppedElementGeometry_(pe, pngWidth, pngHeight) {
  const origW = Number(pe?.size?.width?.magnitude);
  const origH = Number(pe?.size?.height?.magnitude);
  const tx = pe?.transform;
  if (
    !Number.isFinite(origW) ||
    origW <= 0 ||
    !Number.isFinite(origH) ||
    origH <= 0 ||
    !tx ||
    !Number.isFinite(pngWidth) ||
    pngWidth <= 0 ||
    !Number.isFinite(pngHeight) ||
    pngHeight <= 0
  ) {
    return null;
  }
  const baseW = origW;
  const rawBaseH = (origW * pngHeight) / pngWidth;
  const baseH = origW >= 1000 ? Math.max(1, Math.round(rawBaseH)) : Math.max(0.01, Number(rawBaseH.toFixed(3)));
  const heightRatio = origH / baseH;

  const nextTransform = {
    ...tx,
    scaleY: (Number(tx.scaleY) || 1) * heightRatio,
  };
  if (Number.isFinite(Number(tx.shearX)) && Number(tx.shearX) !== 0) {
    nextTransform.shearX = Number(tx.shearX) * heightRatio;
  }

  return {
    size: {
      width: { ...pe.size.width, magnitude: baseW },
      height: { ...pe.size.height, magnitude: baseH },
    },
    transform: nextTransform,
  };
}

function buildNormalizedAbsoluteTransform_(rawTransform) {
  if (!rawTransform || typeof rawTransform !== "object") return null;
  const scaleX = rawTransform.scaleX === undefined ? 1 : Number(rawTransform.scaleX);
  const scaleY = rawTransform.scaleY === undefined ? 1 : Number(rawTransform.scaleY);
  const shearX = rawTransform.shearX === undefined ? 0 : Number(rawTransform.shearX);
  const shearY = rawTransform.shearY === undefined ? 0 : Number(rawTransform.shearY);
  const translateX = Number(rawTransform.translateX ?? 0);
  const translateY = Number(rawTransform.translateY ?? 0);
  if (
    !Number.isFinite(scaleX) || !Number.isFinite(scaleY) ||
    !Number.isFinite(shearX) || !Number.isFinite(shearY) ||
    !Number.isFinite(translateX) || !Number.isFinite(translateY)
  ) {
    return null;
  }
  if (Math.abs(scaleX * scaleY - shearX * shearY) < 1e-9) return null;
  return {
    scaleX,
    scaleY,
    shearX,
    shearY,
    translateX,
    translateY,
    unit: rawTransform.unit || "EMU",
  };
}

/**
 * Updates a Google Slides Management Report presentation 100% natively:
 * - Replaces {{Month Year}} / {{Previous Month Year}} placeholders (when mode === "GENERATE")
 * - Rasterizes all native SVG charts to 2x High-DPI PNGs, uploads to Supabase Storage,
 *   and embeds/replaces every chart element on the presentation at its exact bounding box.
 * - Populates & styles every table whose slide speaker notes match a ChartRef [Code].
 */
export async function updateGoogleSlidesPresentationNative({
  presentationId,
  mgmtGrid,
  chartRefsList = [],
  targetMonthKey = "",
  sourceMonthKey = "",
  mode = "UPDATE",
  skipChartRefresh = false,
}) {
  const cleanPresId = String(presentationId || "").trim();
  if (!/^[A-Za-z0-9_-]{10,128}$/.test(cleanPresId)) {
    throw new Error("Invalid presentationId.");
  }
  const slidesApi = await getSlidesClient();
  const sb = getSupabaseAdmin();

  const presRes = await slidesApi.presentations.get({ presentationId: cleanPresId });
  const presentation = presRes.data;
  const slides = presentation.slides || [];

  const nowUtc = new Date();
  const targetYm =
    parseMonthInfo(targetMonthKey) ||
    parseMonthInfo(mgmtGrid?.[0]?.[1]) ||
    { year: nowUtc.getUTCFullYear(), month: nowUtc.getUTCMonth() + 1 };
  const prevYm = addMonths(targetYm, -1);
  const sourceYm = parseMonthInfo(sourceMonthKey) || prevYm;
  const fullMonthNames = [
    "January", "February", "March", "April", "May", "June",
    "July", "August", "September", "October", "November", "December",
  ];
  const shortMonthNames = [
    "Jan", "Feb", "Mar", "Apr", "May", "Jun",
    "Jul", "Aug", "Sep", "Oct", "Nov", "Dec",
  ];
  const monthYearText = `${fullMonthNames[targetYm.month - 1]} ${targetYm.year}`;
  const prevMonthYearText = `${fullMonthNames[prevYm.month - 1]} ${prevYm.year}`;
  const sourceMonthYearText = `${fullMonthNames[sourceYm.month - 1]} ${sourceYm.year}`;
  const targetFileStr = `${shortMonthNames[targetYm.month - 1]} ${String(targetYm.year).slice(-2)}`;
  const prevFileStr = `${shortMonthNames[prevYm.month - 1]} ${String(prevYm.year).slice(-2)}`;
  const sourceFileStr = `${shortMonthNames[sourceYm.month - 1]} ${String(sourceYm.year).slice(-2)}`;
  const targetCompactStr = `${shortMonthNames[targetYm.month - 1]}${String(targetYm.year).slice(-2)}`;
  const prevCompactStr = `${shortMonthNames[prevYm.month - 1]}${String(prevYm.year).slice(-2)}`;
  const sourceCompactStr = `${shortMonthNames[sourceYm.month - 1]}${String(sourceYm.year).slice(-2)}`;

  const templateStyles = await loadMgmtRepTemplateStyles();
  const styledTables = buildNativeStyledTables(mgmtGrid, chartRefsList, templateStyles);
  const styledTableByCode = new Map();
  for (const st of styledTables) {
    styledTableByCode.set(String(st.code || "").trim().toLowerCase(), st);
  }

  const chartIdMap = buildMgmtRepChartIdMapFromGrid(mgmtGrid);

  const opGroups = [];
  let chartsUpdated = 0;
  const unmatchedCharts = [];
  const tablesUpdatedList = [];
  const uploadedChartPaths = [];

  try {
    // 1. Rollover prior-month text BEFORE replacing template placeholders so {{Previous Month Year}} is not overwritten
    if (String(mode).toUpperCase() === "GENERATE") {
      const rolloverReqs = [
        {
          replaceAllText: {
            containsText: { text: sourceMonthYearText, matchCase: false },
            replaceText: monthYearText,
          },
        },
        {
          replaceAllText: {
            containsText: { text: sourceFileStr, matchCase: false },
            replaceText: targetFileStr,
          },
        },
        {
          replaceAllText: {
            containsText: { text: sourceCompactStr, matchCase: false },
            replaceText: targetCompactStr,
          },
        },
      ];
      if (sourceYm.year !== prevYm.year || sourceYm.month !== prevYm.month) {
        rolloverReqs.push(
          {
            replaceAllText: {
              containsText: { text: prevMonthYearText, matchCase: false },
              replaceText: monthYearText,
            },
          },
          {
            replaceAllText: {
              containsText: { text: prevFileStr, matchCase: false },
              replaceText: targetFileStr,
            },
          },
          {
            replaceAllText: {
              containsText: { text: prevCompactStr, matchCase: false },
              replaceText: targetCompactStr,
            },
          }
        );
      }
      rolloverReqs.push(
        {
          replaceAllText: {
            containsText: { text: "{{Month Year}}", matchCase: false },
            replaceText: monthYearText,
          },
        },
        {
          replaceAllText: {
            containsText: { text: "{{Previous Month Year}}", matchCase: false },
            replaceText: prevMonthYearText,
          },
        }
      );
      const rolloverSearchTokens = [
        sourceMonthYearText,
        sourceFileStr,
        sourceCompactStr,
        ...(sourceYm.year !== prevYm.year || sourceYm.month !== prevYm.month
          ? [prevMonthYearText, prevFileStr, prevCompactStr]
          : []),
        "{{Month Year}}",
        "{{Previous Month Year}}",
      ]
        .filter(Boolean)
        .map((s) => s.toLowerCase());

      const rolloverTextBoxes = [];
      for (const slide of slides) {
        for (const pe of slide?.pageElements || []) {
          const textEls = pe?.shape?.text?.textElements;
          if (!pe?.objectId || !Array.isArray(textEls)) continue;
          const shapeTextLower = textEls
            .map((te) => te.textRun?.content ?? te.autoText?.content ?? "")
            .join("")
            .toLowerCase();
          if (!shapeTextLower) continue;
          if (!rolloverSearchTokens.some((tok) => shapeTextLower.includes(tok))) continue;
          const tx = buildNormalizedAbsoluteTransform_(pe.transform);
          if (tx) {
            rolloverTextBoxes.push({ objectId: pe.objectId, transform: tx });
          }
        }
      }

      if (rolloverTextBoxes.length > 0) {
        opGroups.push(
          rolloverTextBoxes.map((tb) => ({
            updateShapeProperties: {
              objectId: tb.objectId,
              shapeProperties: { autofit: { autofitType: "NONE" } },
              fields: "autofit.autofitType",
            },
          }))
        );
      }
      opGroups.push(rolloverReqs);
      if (rolloverTextBoxes.length > 0) {
        opGroups.push(
          rolloverTextBoxes.map((tb) => ({
            updatePageElementTransform: {
              objectId: tb.objectId,
              applyMode: "ABSOLUTE",
              transform: tb.transform,
            },
          }))
        );
      }
    }

    // 2. Prepare chart PNG signed URLs for all chart elements present in the deck (keyed by chartId + crop)
    const chartAssetByRenderKey = new Map();
    const resolvedChartVariantByElementId = new Map();
    if (!skipChartRefresh && sb) {
      await ensureChartStorageBucket_(sb);
      const neededRenderSpecs = new Map();

      for (let sIdx = 0; sIdx < slides.length; sIdx++) {
        const slide = slides[sIdx];
        const slideChartElements = (slide.pageElements || []).filter(
          (el) => el.sheetsChart || (el.image && /PULSE_CHART:\d+/.test(String(el.title || el.description || "")))
        );
        for (const pe of slideChartElements) {
          const cid = resolveCanonicalChartIdForSlideElement(slide, pe, slideChartElements, chartIdMap);
          if (cid && chartIdMap.has(cid)) {
            const altText = `${String(pe.title || "")} ${String(pe.description || "")}`;
            const prevCidMatch = altText.match(/PULSE_CHART:(\d+)/);
            const prevCid = prevCidMatch ? Number(prevCidMatch[1]) : null;
            const isSameChartType = prevCid === null || prevCid === cid;
            const savedCrop = pe?.image && isSameChartType ? parseSavedChartCrop_(altText) : null;
            const liveCrop = pe?.image && isSameChartType ? normalizeChartCrop_(pe.image?.imageProperties?.cropProperties) : null;
            const effectiveCrop = composeChartCrops_(savedCrop, liveCrop);
            const cropTag = formatChartCropTag_(effectiveCrop);
            const renderKey = `${cid}::${cropTag}`;
            resolvedChartVariantByElementId.set(pe.objectId, {
              cid,
              crop: effectiveCrop,
              cropTag,
              renderKey,
            });
            if (!neededRenderSpecs.has(renderKey)) {
              neededRenderSpecs.set(renderKey, {
                cid,
                crop: effectiveCrop,
                cropTag,
                idx: neededRenderSpecs.size,
              });
            }
          } else {
            const { slideText } = getSlideNotesAndText_(slide);
            const firstLine =
              String(slideText || "")
                .split(/\r?\n/)
                .map((l) => l.trim())
                .find(Boolean) || "";
            unmatchedCharts.push({
              slideNumber: sIdx + 1,
              slideTitle: firstLine ? firstLine.slice(0, 80) : `Slide ${sIdx + 1}`,
              elementId: pe.objectId || "",
              sheetsChartId: pe?.sheetsChart?.chartId ?? null,
            });
          }
        }
      }

      const runStamp = `${Date.now()}_${Math.random().toString(36).slice(2, 7)}`;
      await Promise.all(
        [...neededRenderSpecs.entries()].map(async ([renderKey, spec]) => {
          const chartDef = chartIdMap.get(spec.cid);
          if (!chartDef || !chartDef.svg) return;
          const isSparkline = chartDef.id.startsWith("sparkline");
          const svgToRender = spec.crop ? applyCropToChartSvg_(chartDef.svg, spec.crop) : chartDef.svg;
          const pngBuffer = rasterizeSvgToPngBuffer(svgToRender, isSparkline ? 3 : 2);
          const pngDims = readPngDimensions_(pngBuffer);
          const suffix = spec.crop ? `_c${spec.idx}` : "";
          const storagePath = `${cleanPresId}/${runStamp}_chart_${spec.cid}${suffix}.png`;
          const { error: upErr } = await sb.storage
            .from(EOM_CHART_STORAGE_BUCKET)
            .upload(storagePath, pngBuffer, { contentType: "image/png", upsert: true });
          if (!upErr) {
            uploadedChartPaths.push(storagePath);
            const { data: signed } = await sb.storage
              .from(EOM_CHART_STORAGE_BUCKET)
              .createSignedUrl(storagePath, 300);
            if (signed?.signedUrl) {
              chartAssetByRenderKey.set(renderKey, {
                signedUrl: signed.signedUrl,
                pngWidth: pngDims?.width || 0,
                pngHeight: pngDims?.height || 0,
              });
            }
          }
        })
      );
    }

    const collectSlideTables_ = (elements = [], out = []) => {
      for (const el of elements) {
        if (el?.table) out.push(el);
        if (el?.elementGroup?.children) collectSlideTables_(el.elementGroup.children, out);
      }
      return out;
    };

    // 3. Walk slides and generate chart replacement + table cell formatting requests
    for (let sIdx = 0; sIdx < slides.length; sIdx++) {
      const slide = slides[sIdx];
      const slideId = slide.objectId;

      // Extract speaker notes text
      let notesText = "";
      for (const ne of slide.slideProperties?.notesPage?.pageElements || []) {
        for (const te of ne.shape?.text?.textElements || []) {
          if (te.textRun?.content) notesText += te.textRun.content;
        }
      }

      // 3a. Replace chart elements on this slide
      if (!skipChartRefresh) {
        const pageElements = slide.pageElements || [];
        for (let peIdx = 0; peIdx < pageElements.length; peIdx++) {
          const pe = pageElements[peIdx];
          const variant = resolvedChartVariantByElementId.get(pe.objectId) || null;
          const asset = variant ? chartAssetByRenderKey.get(variant.renderKey) || null : null;

          if (variant && asset?.signedUrl) {
            const matchedChartId = variant.cid;
            const signedUrl = asset.signedUrl;
            const chartDef = chartIdMap.get(matchedChartId);
            const newObjId = `pulse_ch_${sIdx}_${peIdx}_${matchedChartId}_${Date.now().toString(36).slice(-4)}`;

            // Preserve cropped chart aspect ratio + visible box, or restore canonical 2.56:1 for uncropped sparklines
            let targetSize = pe.size;
            let targetTransform = pe.transform;
            if (variant.crop && asset.pngWidth > 0 && asset.pngHeight > 0) {
              const croppedGeom = computeCroppedElementGeometry_(pe, asset.pngWidth, asset.pngHeight);
              if (croppedGeom) {
                targetSize = croppedGeom.size;
                targetTransform = croppedGeom.transform;
              }
            } else if (chartDef?.id?.startsWith("sparkline") && pe.size?.width?.magnitude && pe.size?.height?.magnitude) {
              const sx = Number(pe.transform?.scaleX) || 1;
              const sy = Number(pe.transform?.scaleY) || 1;
              const curW = pe.size.width.magnitude * sx;
              const curH = pe.size.height.magnitude * sy;
              const curRatio = curH > 0 ? curW / curH : 0;
              if (curRatio > 2.7 && sy > 0) {
                const targetH = curW / 2.56;
                const deltaY = (targetH - curH) / 2;
                targetSize = {
                  width: { ...pe.size.width },
                  height: { magnitude: Math.round(targetH / sy), unit: pe.size.height.unit || "EMU" },
                };
                targetTransform = {
                  ...pe.transform,
                  translateY: (pe.transform?.translateY ?? 0) - deltaY,
                };
              }
            }

            const altTag = `PULSE_CHART:${matchedChartId}${variant.cropTag}`;
            opGroups.push([
              {
                createImage: {
                  objectId: newObjId,
                  url: signedUrl,
                  elementProperties: {
                    pageObjectId: slideId,
                    size: targetSize,
                    transform: targetTransform,
                  },
                },
              },
              {
                updatePageElementAltText: {
                  objectId: newObjId,
                  title: altTag,
                  description: altTag,
                },
              },
              {
                deleteObject: {
                  objectId: pe.objectId,
                },
              },
            ]);
            chartsUpdated++;
          }
        }
      }

      // 3b. Update slide tables matching speaker notes [Code]
      const notesLower = notesText.toLowerCase();
      let matchedTableDef = null;
      for (const [codeLower, st] of styledTableByCode.entries()) {
        if (codeLower && notesLower.includes(codeLower)) {
          matchedTableDef = st;
          break;
        }
      }

      if (matchedTableDef) {
        const tableElements = collectSlideTables_(slide.pageElements || []);
        if (tableElements.length >= 1) {
          const tblEl = tableElements[0];
          const tblObjId = tblEl.objectId;
          const slideRows = tblEl.table.rows || 0;
          const slideCols = tblEl.table.columns || 0;
          const matchedCodeLower = String(matchedTableDef.code || "").trim().toLowerCase();
          if (matchedCodeLower === "[perfytd]" && slideCols > 14) {
            const col14WidthEmu = Number(tblEl.table?.tableColumns?.[14]?.columnWidth?.magnitude || 0);
            const col14WidthPt = col14WidthEmu / 12700;
            const MIN_TOTAL_COL_PT = 38; // safely above Slides API 32pt (406400 EMU) minimum; fits 7-figure totals on 1 line
            if (col14WidthPt > 0 && col14WidthPt < MIN_TOTAL_COL_PT) {
              opGroups.push([
                {
                  updateTableColumnProperties: {
                    objectId: tblObjId,
                    columnIndices: [14],
                    tableColumnProperties: {
                      columnWidth: { magnitude: Math.round(MIN_TOTAL_COL_PT * 12700), unit: "EMU" },
                    },
                    fields: "columnWidth",
                  },
                },
              ]);
            }
          }
          const alignMap = Object.assign(Object.create(null), {
            LEFT: "START",
            CENTER: "CENTER",
            RIGHT: "END",
          });

          // Google Slides omits covered subordinate cells from tableRows[].tableCells[]
          // and uses sparse coordinates in cell.location; map head cells by actual (rowIndex, columnIndex).
          const headCellMap = new Map();
          const coveredSubordinateSet = new Set();
          (tblEl.table.tableRows || []).forEach((tRow, rIdx) => {
            (tRow.tableCells || []).forEach((cell) => {
              const cellR = cell.location?.rowIndex ?? rIdx;
              const cellC = cell.location?.columnIndex ?? 0;
              const rSpan = cell.rowSpan ?? 1;
              const cSpan = cell.columnSpan ?? 1;
              headCellMap.set(`${cellR}:${cellC}`, cell);
              for (let dr = 0; dr < rSpan; dr++) {
                for (let dc = 0; dc < cSpan; dc++) {
                  if (dr > 0 || dc > 0) {
                    coveredSubordinateSet.add(`${cellR + dr}:${cellC + dc}`);
                  }
                }
              }
            });
          });

          const isSmallSummaryTable = slideCols >= 2 && slideCols < 6;
          const inheritRowSiblingFontSize =
            (slideCols >= 6 || isSmallSummaryTable) &&
            matchedCodeLower !== "[monthsnapshot]" &&
            matchedCodeLower !== "[quartersnapshot]";
          const fontScanStartCol = isSmallSummaryTable ? 0 : 1;
          const fontScanEndCol = isSmallSummaryTable ? slideCols - 1 : slideCols - 3;
          const isMultiMonthFinancialTable =
            matchedCodeLower === "[perfytd]" ||
            matchedCodeLower === "[fyforecast]" ||
            matchedCodeLower === "[nextfyforecast]";
          const isUtilSlideTable = /^\[util\d*\]$/.test(matchedCodeLower);
          const isPerfTableWithNbRow = PERF_TABLES_WITH_NB_ROW.has(matchedCodeLower);
          const isNbRowCollapsed = Boolean(
            isPerfTableWithNbRow &&
            slideRows > 5 &&
            matchedTableDef.rowCount > 5 &&
            !(matchedTableDef.rows[5] || []).some((cell) => String(cell?.text ?? "").trim().length > 0)
          );
          const isNbRowPopulated = Boolean(
            isPerfTableWithNbRow &&
            slideRows > 5 &&
            matchedTableDef.rowCount > 5 &&
            !isNbRowCollapsed
          );

          if (isNbRowCollapsed) {
            opGroups.push([
              {
                updateTableRowProperties: {
                  objectId: tblObjId,
                  rowIndices: [5],
                  tableRowProperties: {
                    minRowHeight: { magnitude: 12700, unit: "EMU" },
                  },
                  fields: "minRowHeight",
                },
              },
            ]);
          } else if (isNbRowPopulated) {
            const row5MinH = Number(
              tblEl.table?.tableRows?.[5]?.tableRowProperties?.minRowHeight?.magnitude ||
              tblEl.table?.tableRows?.[5]?.rowHeight?.magnitude ||
              0
            );
            if (row5MinH > 0 && row5MinH < 50000) {
              const row4H = Number(
                tblEl.table?.tableRows?.[4]?.tableRowProperties?.minRowHeight?.magnitude ||
                tblEl.table?.tableRows?.[4]?.rowHeight?.magnitude ||
                0
              );
              const restoreHeightEmu = row4H >= 50000 ? row4H : (slideCols >= 15 ? 103500 : 119825);
              opGroups.push([
                {
                  updateTableRowProperties: {
                    objectId: tblObjId,
                    rowIndices: [5],
                    tableRowProperties: {
                      minRowHeight: { magnitude: Math.round(restoreHeightEmu), unit: "EMU" },
                    },
                    fields: "minRowHeight",
                  },
                },
              ]);
            }
          }
          const rowRefFontSizeByRow = new Map();
          if (inheritRowSiblingFontSize) {
            for (let r = 0; r < slideRows; r++) {
              const freq = new Map();
              for (let c = fontScanStartCol; c <= fontScanEndCol; c++) {
                const cell = headCellMap.get(`${r}:${c}`);
                if (!cell) continue;
                const txt = (cell?.text?.textElements || [])
                  .map((te) => te.textRun?.content || "")
                  .join("")
                  .replace(/\n$/, "");
                if (!txt.trim()) continue;
                const fsPt = getSlidesCellFontSizePt_(cell);
                if (fsPt !== null && fsPt >= 4 && fsPt <= 20) {
                  freq.set(fsPt, (freq.get(fsPt) || 0) + 1);
                }
              }
              if (freq.size > 0) {
                let bestSize = null;
                let bestCount = -1;
                for (const [sz, cnt] of freq.entries()) {
                  if (cnt > bestCount || (cnt === bestCount && sz < bestSize)) {
                    bestSize = sz;
                    bestCount = cnt;
                  }
                }
                if (bestSize !== null) {
                  rowRefFontSizeByRow.set(r, bestSize);
                }
              }
            }
          }

          for (let r = 0; r < slideRows; r++) {
            for (let c = 0; c < slideCols; c++) {
              if (coveredSubordinateSet.has(`${r}:${c}`)) continue;
              const existingCell = headCellMap.get(`${r}:${c}`);
              if (!existingCell) continue;
              const existingText = (existingCell?.text?.textElements || [])
                .map((te) => te.textRun?.content || "")
                .join("")
                .replace(/\n$/, "");

              const inDef = r < matchedTableDef.rowCount && c < matchedTableDef.colCount;
              const cellDef = inDef ? matchedTableDef.rows[r]?.[c] : null;

              const cellOps = [];
              if (existingText.length > 0) {
                cellOps.push({
                  deleteText: {
                    objectId: tblObjId,
                    cellLocation: { rowIndex: r, columnIndex: c },
                    textRange: { type: "ALL" },
                  },
                });
              }

              const rawBg = cellDef?.bg ? String(cellDef.bg).trim().toLowerCase() : "";
              const useSolidColor = Boolean(cellDef && rawBg && rawBg !== "#ffffff" && rawBg !== "#fff");
              cellOps.push({
                updateTableCellProperties: {
                  objectId: tblObjId,
                  tableRange: {
                    location: { rowIndex: r, columnIndex: c },
                    rowSpan: 1,
                    columnSpan: 1,
                  },
                  tableCellProperties: {
                    tableCellBackgroundFill: {
                      solidFill: {
                        color: {
                          rgbColor: useSolidColor ? hexToRgbColor_(rawBg) : { red: 1, green: 1, blue: 1 },
                        },
                        alpha: useSolidColor ? 1 : 0,
                      },
                    },
                  },
                  fields: "tableCellBackgroundFill.solidFill.color,tableCellBackgroundFill.solidFill.alpha",
                },
              });

              if (isNbRowCollapsed && r === 5) {
                // Shrink the entire collapsed row's font size down to 1pt cleanly
                // using a temporary space so empty cells also accept updateTextStyle.
                cellOps.push(
                  {
                    insertText: {
                      objectId: tblObjId,
                      cellLocation: { rowIndex: r, columnIndex: c },
                      insertionIndex: 0,
                      text: " ",
                    },
                  },
                  {
                    updateTextStyle: {
                      objectId: tblObjId,
                      cellLocation: { rowIndex: r, columnIndex: c },
                      style: {
                        fontSize: { magnitude: 1, unit: "PT" },
                        bold: false,
                        italic: false,
                        underline: false,
                        foregroundColor: {
                          opaqueColor: {
                            rgbColor: useSolidColor ? hexToRgbColor_(rawBg) : { red: 1, green: 1, blue: 1 },
                          },
                        },
                      },
                      textRange: { type: "ALL" },
                      fields: "fontSize,bold,italic,underline,foregroundColor",
                    },
                  },
                  {
                    deleteText: {
                      objectId: tblObjId,
                      cellLocation: { rowIndex: r, columnIndex: c },
                      textRange: { type: "ALL" },
                    },
                  }
                );
              } else if (cellDef) {
                const newText = String(cellDef.text ?? "");
                if (newText.length > 0) {
                  const slideAlign =
                    isUtilSlideTable && c >= 1
                      ? "CENTER"
                      : (alignMap[String(cellDef.align || "").toUpperCase()] || "START");
                  const rowRefFontSize = inheritRowSiblingFontSize ? rowRefFontSizeByRow.get(r) ?? null : null;
                  const existingFontSize = getSlidesCellFontSizePt_(existingCell);
                  const shouldApplyRowRefFontSize = Boolean(
                    inheritRowSiblingFontSize &&
                    c >= fontScanStartCol &&
                    c <= fontScanEndCol &&
                    rowRefFontSize !== null &&
                    (existingText.length === 0 || !existingFontSize || existingFontSize > rowRefFontSize + 0.5)
                  );
                  let targetFontSizePt = null;
                  if (isNbRowPopulated && r === 5 && (!existingFontSize || existingFontSize < 4)) {
                    const r4CellFs = getSlidesCellFontSizePt_(headCellMap.get(`4:${c}`));
                    targetFontSizePt = r4CellFs || rowRefFontSizeByRow.get(4) || (slideCols >= 15 ? 6 : 7);
                  } else if (isMultiMonthFinancialTable && r === 1 && c >= 1 && c <= 12) {
                    if (!existingFontSize || existingFontSize < 4 || existingFontSize > 7) {
                      targetFontSizePt = 5;
                    }
                  } else if (shouldApplyRowRefFontSize) {
                    targetFontSizePt = rowRefFontSize;
                  }
                  const textStyleObj = {
                    bold: Boolean(cellDef.bold),
                    italic: Boolean(cellDef.italic),
                    underline: Boolean(cellDef.underline),
                    foregroundColor: {
                      opaqueColor: { rgbColor: hexToRgbColor_(cellDef.fg || "#000000") },
                    },
                  };
                  let textStyleFields = "bold,italic,underline,foregroundColor";
                  if (targetFontSizePt !== null) {
                    textStyleObj.fontSize = { magnitude: targetFontSizePt, unit: "PT" };
                    textStyleFields = "bold,italic,underline,foregroundColor,fontSize";
                  }
                  cellOps.push(
                    {
                      insertText: {
                        objectId: tblObjId,
                        cellLocation: { rowIndex: r, columnIndex: c },
                        insertionIndex: 0,
                        text: newText,
                      },
                    },
                    {
                      updateParagraphStyle: {
                        objectId: tblObjId,
                        cellLocation: { rowIndex: r, columnIndex: c },
                        style: { alignment: slideAlign },
                        textRange: { type: "ALL" },
                        fields: "alignment",
                      },
                    },
                    {
                      updateTextStyle: {
                        objectId: tblObjId,
                        cellLocation: { rowIndex: r, columnIndex: c },
                        style: textStyleObj,
                        textRange: { type: "ALL" },
                        fields: textStyleFields,
                      },
                    }
                  );
                }
              }

              if (cellOps.length > 0) {
                opGroups.push(cellOps);
              }
            }
          }

          // Hide ghost borders on trailing blank rows under Total (e.g. Overheads/Util when fewer
          // categories are shown month-to-month) while restoring clean borders on populated rows.
          const isDynamicRowBorderTable = /^\[(overheads|util)\d+\]$/.test(matchedCodeLower);
          if (isDynamicRowBorderTable && slideRows > 1 && slideCols > 0) {
            let lastPopulatedRow = -1;
            const checkRows = Math.min(slideRows, matchedTableDef.rowCount);
            for (let r = 0; r < checkRows; r++) {
              const rowArr = matchedTableDef.rows[r] || [];
              if (rowArr.some((cell) => String(cell?.text ?? "").trim().length > 0)) {
                lastPopulatedRow = r;
              }
            }

            const borderOps = [];
            const borderRgb = hexToRgbColor_("#f3f3f3");
            const borderFields = "tableBorderFill.solidFill.color,tableBorderFill.solidFill.alpha";

            if (lastPopulatedRow >= 1) {
              borderOps.push({
                updateTableBorderProperties: {
                  objectId: tblObjId,
                  tableRange: {
                    location: { rowIndex: 1, columnIndex: 0 },
                    rowSpan: lastPopulatedRow,
                    columnSpan: slideCols,
                  },
                  borderPosition: "ALL",
                  tableBorderProperties: {
                    tableBorderFill: {
                      solidFill: {
                        color: { rgbColor: borderRgb },
                        alpha: 1,
                      },
                    },
                  },
                  fields: borderFields,
                },
              });

              if (lastPopulatedRow + 1 < slideRows) {
                const trailingStart = lastPopulatedRow + 1;
                const trailingCount = slideRows - trailingStart;
                const clearPositions = ["LEFT", "RIGHT", "BOTTOM"];
                if (slideCols > 1) clearPositions.push("INNER_VERTICAL");
                if (trailingCount > 1) clearPositions.push("INNER_HORIZONTAL");
                for (const borderPosition of clearPositions) {
                  borderOps.push({
                    updateTableBorderProperties: {
                      objectId: tblObjId,
                      tableRange: {
                        location: { rowIndex: trailingStart, columnIndex: 0 },
                        rowSpan: trailingCount,
                        columnSpan: slideCols,
                      },
                      borderPosition,
                      tableBorderProperties: {
                        tableBorderFill: {
                          solidFill: {
                            color: { rgbColor: borderRgb },
                            alpha: 0,
                          },
                        },
                      },
                      fields: borderFields,
                    },
                  });
                }
              }
            } else {
              borderOps.push({
                updateTableBorderProperties: {
                  objectId: tblObjId,
                  tableRange: {
                    location: { rowIndex: 1, columnIndex: 0 },
                    rowSpan: slideRows - 1,
                    columnSpan: slideCols,
                  },
                  borderPosition: "ALL",
                  tableBorderProperties: {
                    tableBorderFill: {
                      solidFill: {
                        color: { rgbColor: borderRgb },
                        alpha: 0,
                      },
                    },
                  },
                  fields: borderFields,
                },
              });
            }

            if (borderOps.length > 0) {
              opGroups.push(borderOps);
            }
          }

          const tblTx = buildNormalizedAbsoluteTransform_(tblEl.transform);
          if (
            tblTx &&
            Math.abs(tblTx.scaleX - 1) < 1e-6 &&
            Math.abs(tblTx.scaleY - 1) < 1e-6 &&
            Math.abs(tblTx.shearX) < 1e-6 &&
            Math.abs(tblTx.shearY) < 1e-6
          ) {
            opGroups.push([
              {
                updatePageElementTransform: {
                  objectId: tblObjId,
                  applyMode: "ABSOLUTE",
                  transform: tblTx,
                },
              },
            ]);
          }

          tablesUpdatedList.push({
            code: matchedTableDef.code,
            slideNumber: sIdx + 1,
          });
        }
      }
    }

    // Execute batchUpdate in atomic operation chunks within Google Slides 450-request limit
    const CHUNK_SIZE = 450;
    let totalRequests = 0;
    let curChunk = [];
    const flushChunk = async () => {
      if (curChunk.length === 0) return;
      await slidesApi.presentations.batchUpdate({
        presentationId: cleanPresId,
        requestBody: { requests: curChunk },
      });
      totalRequests += curChunk.length;
      curChunk = [];
    };
    for (const grp of opGroups) {
      if (curChunk.length > 0 && curChunk.length + grp.length > CHUNK_SIZE) {
        await flushChunk();
      }
      curChunk.push(...grp);
    }
    await flushChunk();

    return {
      success: true,
      presentationId: cleanPresId,
      reportUrl: `https://docs.google.com/presentation/d/${cleanPresId}/edit`,
      reportName: presentation.title || "",
      chartsUpdated,
      unmatchedCharts,
      tablesUpdated: tablesUpdatedList,
      tablesUpdatedCount: tablesUpdatedList.length,
      totalRequests,
    };
  } finally {
    if (uploadedChartPaths.length > 0 && sb) {
      await sb.storage
        .from(EOM_CHART_STORAGE_BUCKET)
        .remove(uploadedChartPaths)
        .catch(() => { });
    }
  }
}
