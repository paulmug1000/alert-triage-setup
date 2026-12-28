// Split module from services/mgmtRepEngine.js — verbatim extraction (no logic changes).

import fs from "fs";
import path from "path";
import { fileURLToPath } from "url";
import { Resvg } from "@resvg/resvg-js";
import { getSupabaseAdmin } from "./supabaseClient.js";
import { getSlidesClient } from "./sheetsClient.js";
import { buildMgmtRepChartIdMapFromGrid } from "./mgmtRepChartRenderer.js";
import { parseChartSpeakerNoteCodes } from "../config/mgmtRepChartCodes.js";
import { EOM_CHART_STORAGE_BUCKET, PERF_TABLES_WITH_NB_ROW, addMonths, buildNativeStyledTables, loadMgmtRepTemplateStyles, parseMonthInfo } from "./mgmtRepEngine.js";

if (typeof window !== "undefined") {
  throw new Error("mgmtRepEngine is server-only.");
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
  bookingReductionsByWindow = null,
  currencySymbol = "£",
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

  const chartIdMap = buildMgmtRepChartIdMapFromGrid(mgmtGrid, {
    bookingReductionsByWindow,
    currencySymbol,
  });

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
