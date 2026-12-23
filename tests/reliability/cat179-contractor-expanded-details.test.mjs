import { readModuleFamilySource } from "./helpers/readSplitSource.mjs";
import { registerHooks } from "node:module";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import test from "node:test";
import assert from "node:assert/strict";

registerHooks({
  resolve(specifier, context, nextResolve) {
    if (
      (specifier.startsWith("./") || specifier.startsWith("../")) &&
      !path.extname(specifier) &&
      context.parentURL?.startsWith("file:") &&
      !context.parentURL.includes("/node_modules/")
    ) {
      const parentDir = path.dirname(fileURLToPath(context.parentURL));
      const jsCandidate = path.resolve(parentDir, `${specifier}.js`);
      if (fs.existsSync(jsCandidate)) {
        return nextResolve(pathToFileURL(jsCandidate).href, context);
      }
    }
    return nextResolve(specifier, context);
  },
});

await import("./helpers/offline-harness.mjs");

const { resolveContractorDisplayMeta } = await import("../../utils/portalDirectCostsHelpers.js");

const appRoot = fs.existsSync(path.join(process.cwd(), "utils"))
  ? process.cwd()
  : path.join(process.cwd(), "pulse-management-system");
const readRel = (rel) => readModuleFamilySource(appRoot, rel);

test("Cat179.1: resolveContractorDisplayMeta normalizes delivery % values and fallbacks", () => {
  assert.deepEqual(resolveContractorDisplayMeta({ deliveryPct: "100%", vat: "Yes" }), {
    deliveryPct: 100,
    deliveryPctLabel: "100%",
    deliveryLabel: "Delivery: 100%",
    isDelivery: true,
    isVatRegistered: true,
    vatLabel: "VAT registered",
  });

  assert.deepEqual(resolveContractorDisplayMeta({ deliveryPct: "50%", vat: "Yes" }), {
    deliveryPct: 50,
    deliveryPctLabel: "50%",
    deliveryLabel: "Delivery: 50%",
    isDelivery: true,
    isVatRegistered: true,
    vatLabel: "VAT registered",
  });

  assert.deepEqual(resolveContractorDisplayMeta({ deliveryPct: "0%", vat: "No" }), {
    deliveryPct: 0,
    deliveryPctLabel: "0%",
    deliveryLabel: "Delivery: 0%",
    isDelivery: false,
    isVatRegistered: false,
    vatLabel: "No VAT",
  });

  assert.equal(resolveContractorDisplayMeta({ deliveryPct: "33.3%" }).deliveryLabel, "Delivery: 33.3%");
  assert.equal(resolveContractorDisplayMeta({ deliveryPct: 0 }).deliveryLabel, "Delivery: 0%");
  assert.equal(resolveContractorDisplayMeta({ deliveryPct: 0 }).isDelivery, false);
  assert.equal(resolveContractorDisplayMeta({ deliveryPct: 0.75 }).deliveryLabel, "Delivery: 75%");
  assert.equal(resolveContractorDisplayMeta({ deliveryPct: 1 }).deliveryLabel, "Delivery: 100%");
  assert.equal(resolveContractorDisplayMeta({ deliveryPct: "0.5" }).deliveryLabel, "Delivery: 50%");

  // Clamping
  assert.equal(resolveContractorDisplayMeta({ deliveryPct: "-10%" }).deliveryLabel, "Delivery: 0%");
  assert.equal(resolveContractorDisplayMeta({ deliveryPct: "140%" }).deliveryLabel, "Delivery: 100%");

  // Blank fallbacks
  assert.equal(resolveContractorDisplayMeta({ deliveryPct: "", isDelivery: false }).deliveryLabel, "Delivery: 0%");
  assert.equal(resolveContractorDisplayMeta({ deliveryPct: "", isDelivery: true }).deliveryLabel, "Delivery: 100%");
  assert.equal(resolveContractorDisplayMeta({}).deliveryLabel, "Delivery: 100%");
});

test("Cat179.2: resolveContractorDisplayMeta normalizes VAT status values and fallbacks", () => {
  assert.equal(resolveContractorDisplayMeta({ vat: "Yes" }).vatLabel, "VAT registered");
  assert.equal(resolveContractorDisplayMeta({ vat: "Yes" }).isVatRegistered, true);
  assert.equal(resolveContractorDisplayMeta({ vat: "No" }).vatLabel, "No VAT");
  assert.equal(resolveContractorDisplayMeta({ vat: "no" }).isVatRegistered, false);
  assert.equal(resolveContractorDisplayMeta({ vat: "exempt" }).vatLabel, "No VAT");
  assert.equal(resolveContractorDisplayMeta({ vat: "0" }).vatLabel, "No VAT");
  assert.equal(resolveContractorDisplayMeta({ vat: "false" }).vatLabel, "No VAT");
  assert.equal(resolveContractorDisplayMeta({ vat: "", vatFlag: "No" }).vatLabel, "No VAT");
  assert.equal(resolveContractorDisplayMeta({ vat: "", vatFlag: "" }).vatLabel, "VAT registered");
  assert.equal(resolveContractorDisplayMeta({}).vatLabel, "VAT registered");
});

test("Cat179.3: Source contract check for expanded contractor details in PortalOutgoingsView", () => {
  const src = readRel("components/portal/PortalOutgoingsView.jsx");

  assert.ok(src.includes("resolveContractorDisplayMeta"), "must import and invoke resolveContractorDisplayMeta");
  assert.ok(
    src.includes('const isContractorRowExpanded =\n                    category === "contractors" &&\n                    !isEditing &&\n                    expandedRows.has(itemKey || idx);') ||
      src.includes('const isContractorRowExpanded =\r\n                    category === "contractors" &&\r\n                    !isEditing &&\r\n                    expandedRows.has(itemKey || idx);'),
    "must hoist isContractorRowExpanded check"
  );
  assert.ok(src.includes("if (isContractorRowExpanded)"), "must reuse isContractorRowExpanded in month loop");
  assert.ok(src.includes('data-testid="contractor-expanded-details"'), "must render expanded contractor details container");
  assert.ok(src.includes('data-testid="contractor-detail-delivery"'), "must render delivery % pill");
  assert.ok(src.includes('data-testid="contractor-detail-vat"'), "must render VAT status pill");
  assert.ok(src.includes('data-pma-sum-ignore="true"'), "must exclude expanded details from quick-sum selection");
  assert.ok(src.includes("if (!isReadOnly) {"), "must gate clickable edit handler behind !isReadOnly");
  assert.ok(
    src.includes('update.deliveryPct !== undefined && update.deliveryPct !== null && update.deliveryPct !== ""'),
    "must avoid falsy fallback when merging 0 / 0% deliveryPct updates"
  );
});
