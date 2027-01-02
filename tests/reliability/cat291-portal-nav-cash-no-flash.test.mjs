import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

import {
  normalizePortalYesNoFlag,
  extractPortalMenuFlagsFromFeatureFlags,
} from "../../utils/portalMenuFlags.js";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(__dirname, "../..");
const readRel = (relPath) => fs.readFileSync(path.join(ROOT, relPath), "utf8");

test("Cat291.1: normalizePortalYesNoFlag matches portalDataService semantics", () => {
  assert.equal(normalizePortalYesNoFlag(undefined, "Yes"), "Yes");
  assert.equal(normalizePortalYesNoFlag(null, "No"), "No");
  assert.equal(normalizePortalYesNoFlag("", "Yes"), "Yes");
  assert.equal(normalizePortalYesNoFlag("   ", "No"), "No");
  assert.equal(normalizePortalYesNoFlag("no"), "No");
  assert.equal(normalizePortalYesNoFlag("FALSE"), "No");
  assert.equal(normalizePortalYesNoFlag("0"), "No");
  assert.equal(normalizePortalYesNoFlag(false), "No");
  assert.equal(normalizePortalYesNoFlag("yes"), "Yes");
  assert.equal(normalizePortalYesNoFlag("true"), "Yes");
  assert.equal(normalizePortalYesNoFlag("1"), "Yes");
  assert.equal(normalizePortalYesNoFlag(true), "Yes");
  assert.equal(normalizePortalYesNoFlag("Custom"), "Custom");
});

test("Cat291.2: extractPortalMenuFlagsFromFeatureFlags handles defaults, overrides, and self-serve", () => {
  assert.deepEqual(extractPortalMenuFlagsFromFeatureFlags(null), {
    hasCash: true,
    hasBudget: true,
    hasTaxes: false,
    hasLeadSourceAnalysis: false,
  });

  assert.deepEqual(
    extractPortalMenuFlagsFromFeatureFlags({
      showCashMenu: "No",
      showBudget: "No",
      showTaxes: "Yes",
      showLeadSourceAnalysis: "Yes",
    }),
    {
      hasCash: false,
      hasBudget: false,
      hasTaxes: true,
      hasLeadSourceAnalysis: true,
    }
  );

  assert.deepEqual(
    extractPortalMenuFlagsFromFeatureFlags(
      {
        showCashMenu: "No",
        showBudget: "Yes",
        showTaxes: "No",
        showLeadSourceAnalysis: "No",
      },
      { selfServeEdition: true }
    ),
    {
      hasCash: false,
      hasBudget: false,
      hasTaxes: false,
      hasLeadSourceAnalysis: false,
    }
  );

  assert.deepEqual(
    extractPortalMenuFlagsFromFeatureFlags({}, { selfServeEdition: true }),
    {
      hasCash: false,
      hasBudget: false,
      hasTaxes: false,
      hasLeadSourceAnalysis: false,
    }
  );
});

test("Cat291.3: SSR, workspacesShared, and /api/portal/clients carry portal menu flags and validate cache shape", () => {
  const ssrSrc = readRel("services/ssrSession.js");
  assert.ok(ssrSrc.includes("extractPortalMenuFlagsFromFeatureFlags"));
  assert.ok(ssrSrc.includes("portal_feature_flags"));
  assert.ok(
    ssrSrc.includes('typeof c?.hasCash !== "boolean"'),
    "getSsrInitialPmaData must refresh cached client lists missing hasCash"
  );
  assert.ok(
    ssrSrc.includes('typeof c?.hasCash === "boolean"'),
    "getSsrInitialPortalData must validate hasCash on cached portal client lists"
  );
  assert.ok(
    (ssrSrc.match(/\.\.\.menuFlagFields/g) || []).length >= 2,
    "ssrSession must attach menuFlagFields for both isPulseOnly and staff client records"
  );

  const wsSrc = readRel("services/workspacesShared.js");
  assert.ok(wsSrc.includes("extractPortalMenuFlagsFromFeatureFlags"));
  assert.ok(wsSrc.includes("portal_feature_flags"));
  assert.ok(
    wsSrc.includes('typeof c?.hasCash === "boolean"'),
    "workspacesShared.getAllClients must validate hasCash on cached Supabase clients"
  );
  assert.ok(wsSrc.includes("hasCash: menuFlags.hasCash"));

  const apiSrc = readRel("pages/api/portal/clients.js");
  assert.ok(apiSrc.includes("extractPortalMenuFlagsFromFeatureFlags"));
  assert.ok(apiSrc.includes("portal_feature_flags"));
  assert.ok(
    apiSrc.includes('typeof c?.hasCash === "boolean"'),
    "/api/portal/clients must validate hasCash on cached client lists"
  );
  assert.ok(
    (apiSrc.match(/\.\.\.menuFlagFields/g) || []).length >= 2,
    "/api/portal/clients must return menuFlagFields for both hideSheetIds and full client records"
  );
});

test("Cat291.4: clientSettingsService invalidates all-clients and SSR caches on portal visibility updates", () => {
  const csSrc = readRel("services/clientSettingsService.js");
  assert.match(
    csSrc,
    /const shouldRefreshDirectory = Boolean\(\s*settings\?\.customisation \|\| settings\?\.crm \|\| settings\?\.accounting \|\| settings\?\.main \|\| settings\?\.pulse\s*\);/,
    "invalidateClientSettingsCaches_ must refresh directory caches when settings.pulse changes"
  );

  const visStart = csSrc.indexOf("export async function setPortalPageVisibility");
  assert.ok(visStart !== -1, "setPortalPageVisibility must exist");
  const visSlice = csSrc.slice(visStart);
  assert.ok(visSlice.includes("clearAllClientsMemoryCache();"));
  assert.ok(visSlice.includes("clearSsrClientsMemoryCache();"));
  assert.ok(visSlice.includes("invalidateAllClientsRedisKeys()"));
});

test("Cat291.5: portal/index.jsx uses tri-state hasCash readiness, reconciles payload flags, and never defaults unknown hasCash to true", () => {
  const portalSrc = readRel("pages/portal/index.jsx");
  assert.equal(
    portalSrc.includes("const hasCash = payload ? Boolean(payload.clientInfo?.hasCash ?? payload.hasCash) : true;"),
    false,
    "portal/index.jsx must not default unknown hasCash to true"
  );
  assert.ok(portalSrc.includes("const resolvedHasCash ="));
  assert.ok(portalSrc.includes("const hasCashReady = resolvedHasCash !== null;"));
  assert.ok(portalSrc.includes("navReady={hasCashReady}"));
  assert.ok(portalSrc.includes("curr.hasCash === initial.hasCash"));
  assert.ok(portalSrc.includes("if (hasCashReady && !hasCash && (activeView === \"cash\" || activeView === \"cashBreakdown\"))"));
});

test("Cat291.6: PortalShell uses navReady, soft fade animations, reduced-motion guard, and keeps required defaults", () => {
  const shellSrc = readRel("components/portal/PortalShell.jsx");
  assert.ok(shellSrc.includes("navReady = true"));
  assert.ok(shellSrc.includes("hasCash = true"));
  assert.ok(shellSrc.includes("hasTaxes = false"));
  assert.ok(shellSrc.includes("hasNBToFindMenu = false"));
  assert.ok(shellSrc.includes("hadInitialNavReadyRef"));
  assert.ok(shellSrc.includes("captureMenuOpenFlags"));
  assert.ok(shellSrc.includes("lateRevealClass"));
  assert.ok(shellSrc.includes("@keyframes portalNavFadeIn"));
  assert.ok(shellSrc.includes("@keyframes portalDropdownFadeIn"));
  assert.ok(shellSrc.includes(".portal-nav-fade-in"));
  assert.ok(shellSrc.includes(".portal-nav-item-fade-in"));
  assert.ok(shellSrc.includes(".portal-dropdown-menu"));
  assert.ok(shellSrc.includes("@media (prefers-reduced-motion: reduce)"));
  assert.equal(/[\u{1F300}-\u{1FAFF}]/u.test(shellSrc), false, "PortalShell must contain zero decorative emojis");
});

test("Cat291.7: NavShell passes hasCash to PulseTransitionSkeleton and avoids hardcoded Cash flash", () => {
  const navSrc = readRel("components/NavShell.jsx");
  assert.ok(navSrc.includes("navigatingPulseHasCash"));
  assert.ok(navSrc.includes("hasCash={navigatingPulseHasCash}"));

  const skelSrc = readRel("components/Skeleton.jsx");
  const skelStart = skelSrc.indexOf("export function PulseTransitionSkeleton");
  assert.ok(skelStart !== -1);
  const skelSlice = skelSrc.slice(skelStart);
  assert.ok(skelSlice.includes("hasCash = null"));
  assert.ok(skelSlice.includes("pulse-skel-desktop-nav"));
  assert.ok(skelSlice.includes("const hasCashResolved = typeof hasCash === \"boolean\";"));
  assert.ok(skelSlice.includes("{showCashItem && ("));
  assert.equal(
    /\b(spreadsheet|google sheet|sheet|tab|cell|workbook|importrange)\b/i.test(skelSlice),
    false,
    "PulseTransitionSkeleton must remain free of Rule 13 terms"
  );
});
