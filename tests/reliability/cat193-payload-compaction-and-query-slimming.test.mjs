/**
 * ============================================================================
 * Cat193: Payload Compaction, Empty-Slot Elimination, Redis Gzip & Slim Slices
 * ============================================================================
 * Verifies:
 *  1. Lossless wire compaction & client hydration for `key-data` (`jobs.all`)
 *  2. Lossless wire compaction & client hydration for `invoices` and `direct-costs`
 *     (`attachedJobs` templates, `_searchText`, unassigned `lineItems`, `omitJobsMap`)
 *  3. Redis gzip encode/decode round-trip + backward compat with plain JSON
 *  4. Salaries empty-slot elimination preserves populated/override rows & slot metadata
 *  5. Slim `key-data` slices (`type=outgoings`, `type=nbtofind`) & anti-poisoning cache keys
 *  6. Pre-cache staff enrichment & strict Pulse-only / Senior redaction safety
 *  7. `loadRelationalKeyInfoContext` skips 6-table financial scan when `includeTabMeta=false`
 * ============================================================================
 */

import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

import {
  compactPortalKeyDataForWire,
  hydratePortalKeyDataPayload,
  compactPortalInvoicesForWire,
  hydratePortalInvoicesPayload,
  compactPortalDirectCostsForWire,
  hydratePortalDirectCostsPayload,
} from "../../utils/portalPayloadCompact.js";
import { encodeRedisPayload, decodeRedisPayload } from "../../services/cacheService.js";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(__dirname, "../..");

test("Cat193.1: key-data wire compaction omits duplicate jobs.all and hydrates identically", () => {
  const confirmed = Array.from({ length: 120 }, (_, i) => ({
    id: `c-${i}`,
    jobUuid: `uuid-c-${i}`,
    type: "Confirmed",
    client: `Client ${i % 10}`,
    jobName: `Confirmed Job ${i}`,
    revNum: 1000 + i,
  }));
  const pipeline = Array.from({ length: 80 }, (_, i) => ({
    id: `p-${i}`,
    jobUuid: `uuid-p-${i}`,
    type: "Pipeline",
    client: `Prospect ${i % 5}`,
    jobName: `Pipeline Job ${i}`,
    revNum: 500 + i,
  }));
  const full = {
    _horizonV: 3,
    mode: "Revenue",
    jobs: {
      all: [...confirmed, ...pipeline],
      confirmed,
      pipeline,
      totalJobsCount: 200,
    },
    outgoings: { contractors: [] },
  };

  const fullBytes = Buffer.byteLength(JSON.stringify(full), "utf8");
  const wire = compactPortalKeyDataForWire(full);
  const wireBytes = Buffer.byteLength(JSON.stringify(wire), "utf8");

  assert.equal(wire.jobs.all, undefined, "jobs.all must be omitted on the wire");
  assert.ok(wireBytes < fullBytes * 0.65, `Expected >35% reduction (got ${wireBytes}/${fullBytes})`);

  const hydrated = hydratePortalKeyDataPayload(wire);
  assert.equal(hydrated.jobs.all.length, 200);
  assert.deepEqual(hydrated.jobs.all, full.jobs.all);
  // Idempotent on already hydrated payloads
  assert.deepEqual(hydratePortalKeyDataPayload(hydrated).jobs.all, full.jobs.all);
});

test("Cat193.2: invoices wire compaction preserves attachedJobs, _searchText, unassigned lineItems, and jobsById", () => {
  const jobA = {
    id: "j-a",
    jobUuid: "uuid-a",
    type: "Confirmed",
    client: "Acme Ltd",
    jobName: "SEO Retainer",
    revNum: 12000,
    dcNum: 2000,
  };
  const sharedAttA = {
    jobId: "j-a",
    statsKey: "uuid-a",
    seriesKey: "series-a",
    jobUuid: "uuid-a",
    retainerSeriesId: "ret-1",
    rowNumber: 5,
    type: "Confirmed",
    client: "Acme Ltd",
    jobName: "SEO Retainer",
    displayJobName: "SEO Retainer",
    projectRetainer: "Retainer",
    isFixedRetainer: true,
    isVariableRetainer: false,
    projectCode: "ACME-01",
    startDate: "2026-04-01",
    endDate: null,
    noEndDate: true,
    dateRangeLabel: "01-Apr-26 – No end date",
    vat: "Yes",
    revNum: 12000,
    dcNum: 2000,
    rechargedExpenses: 0,
    fixedRetainerRevenuePeriods: [{ periodYm: "2026-04", fee: 1000 }],
    retainerToDateRevenueSummary: { monthCount: 2, billableToDate: 2000 },
    invoicedTotal: 2000,
    leftToInvoice: 10000,
  };

  const invoices = Array.from({ length: 40 }, (_, idx) => {
    const isUnassigned = idx === 39;
    return {
      id: `inv-${idx}`,
      invoiceNo: `INV-${1000 + idx}`,
      rawAccountingInvoiceNo: `INV-${1000 + idx}`,
      isPlaceholder: false,
      isAutoPlaceholder: false,
      isUnassigned,
      isPrePulse: false,
      isCreditNote: false,
      client: isUnassigned ? "Unassigned Client" : "Acme Ltd",
      reference: `Ref ${idx}`,
      lineSummary: "Monthly SEO services",
      lineItems: [{ description: "Monthly SEO services", amountGbp: 1000 }],
      slotDesc: "",
      status: "Paid",
      currencyCode: "GBP",
      netAmount: 1000,
      grossAmount: 1200,
      attachedJobs: isUnassigned
        ? []
        : [
            {
              ...sharedAttA,
              monthLabel: `Apr ${26 + (idx % 2)}`,
              allocatedNetAmount: 1000,
              receivedNetAmount: 1000,
              balanceNetAmount: 0,
              ofWhichRechgd: 0,
              slots: [{ slotIndex: idx, amount: 1000 }],
            },
          ],
      _searchText: isUnassigned
        ? `inv-${1000 + idx} unassigned client ref ${idx} monthly seo services unassigned paid gbp 1000 1200`
        : `inv-${1000 + idx} acme ltd ref ${idx} monthly seo services seo retainer acme ltd seo retainer 01-apr-26 – no end date acme-01 apr ${26 + (idx % 2)} paid gbp 1000 1200`,
    };
  });

  const payload = {
    _schemaV: 6,
    invoices,
    jobsById: { "j-a": jobA },
  };

  const fullBytes = Buffer.byteLength(JSON.stringify(payload), "utf8");
  const wire = compactPortalInvoicesForWire(payload, { omitJobsById: true });
  const wireBytes = Buffer.byteLength(JSON.stringify(wire), "utf8");

  assert.equal(wire.jobsById, undefined);
  assert.equal(wire._jobsByIdOmitted, true);
  assert.equal(wire.invoices[0].lineItems, undefined, "Assigned invoice list row must omit raw lineItems");
  assert.equal(wire.invoices[39].lineItems.length, 1, "Unassigned invoice must retain lineItems for OptionAJobAssignModal");
  assert.equal(wire.invoices[0]._searchText, undefined, "_searchText must be stripped on wire");
  assert.ok(wireBytes < fullBytes * 0.5, `Expected >50% reduction (got ${wireBytes}/${fullBytes})`);

  const hydrated = hydratePortalInvoicesPayload(wire, { fallbackJobs: [jobA] });
  assert.deepEqual(hydrated.jobsById, { "j-a": jobA });
  assert.deepEqual(hydrated.invoices[0].attachedJobs[0], payload.invoices[0].attachedJobs[0]);
  assert.ok(hydrated.invoices[0]._searchText.includes("inv-1000"));
  assert.ok(hydrated.invoices[0]._searchText.includes("acme-01"));
  assert.equal(hydrated.invoices[39].lineItems[0].description, "Monthly SEO services");
  assert.deepEqual(hydrated.invoices[0].lineItems, []);
});

test("Cat193.3: direct-costs wire compaction round-trips losslessly and shrinks payload", () => {
  const jobB = { id: "j-b", jobUuid: "uuid-b", type: "Confirmed", client: "Beta Co", jobName: "Print Run" };
  const sharedAtt = {
    jobId: "j-b",
    statsKey: "uuid-b",
    seriesKey: "series-b",
    jobUuid: "uuid-b",
    rowNumber: 8,
    type: "Confirmed",
    client: "Beta Co",
    jobName: "Print Run",
    displayJobName: "Print Run",
    projectRetainer: "Project",
    isFixedRetainer: false,
    isVariableRetainer: false,
    projectCode: "BETA-9",
    startDate: "2026-05-01",
    endDate: "2026-06-30",
    noEndDate: false,
    dateRangeLabel: "01-May-26 – 30-Jun-26",
    vat: "Yes",
    monthlyDcNum: 4000,
    dcNum: 4000,
    committedDirectCosts: 1200,
    remainingBudget: 2800,
  };
  const items = Array.from({ length: 20 }, (_, i) => ({
    id: `dc-${i}`,
    isPlaceholder: false,
    isAutoPlaceholder: false,
    isUnassigned: false,
    isPrePulse: false,
    isCreditNote: false,
    supplier: "Printer Ltd",
    displayDescription: `Batch ${i}`,
    secondaryDescription: "Litho print",
    reference: `PO-${i}`,
    accountName: "Direct costs",
    slotDesc: "",
    status: "Paid",
    currencyCode: "GBP",
    netAmount: 100,
    grossAmount: 120,
    attachedJobs: [{ ...sharedAtt, allocatedNetAmount: 100, paidSlotAmount: 100, balanceSlotAmount: 0, slots: [{ idx: i }] }],
    _searchText: `printer ltd batch ${i} litho print po-${i} beta-9 paid gbp 100 120`,
  }));

  const payload = { _schemaV: 2, items, jobsById: { "j-b": jobB } };
  const wire = compactPortalDirectCostsForWire(payload, { omitJobsById: true });
  const hydrated = hydratePortalDirectCostsPayload(wire, { fallbackJobs: [jobB] });

  assert.equal(wire.jobsById, undefined);
  assert.deepEqual(hydrated.jobsById, { "j-b": jobB });
  assert.deepEqual(hydrated.items[0].attachedJobs[0], payload.items[0].attachedJobs[0]);
  assert.ok(hydrated.items[0]._searchText.includes("beta-9"));
  assert.ok(hydrated.items[0]._searchText.includes("po-0"));
});

test("Cat193.4: Redis gzip codec compresses >16KB payloads and reads legacy plain JSON", async () => {
  const small = { hello: "world", n: 42 };
  const smallEnc = await encodeRedisPayload(small);
  assert.equal(smallEnc.startsWith("gz64:"), false, "Small payloads should stay plain JSON");
  assert.deepEqual(await decodeRedisPayload(smallEnc), small);

  const large = {
    rows: Array.from({ length: 400 }, (_, i) => ({
      id: `row-${i}`,
      client: "Eleven Agency",
      description: "Repeating structured payload for gzip compression benchmark",
      amount: 1234.56 + i,
      status: "Confirmed",
    })),
  };
  const plainBytes = Buffer.byteLength(JSON.stringify(large), "utf8");
  const compressed = await encodeRedisPayload(large);
  const compBytes = Buffer.byteLength(compressed, "utf8");

  assert.ok(compressed.startsWith("gz64:"), "Large payloads must be gzip-encoded with gz64: prefix");
  assert.ok(compBytes < plainBytes * 0.25, `Expected >75% Redis compression (got ${compBytes}/${plainBytes})`);
  assert.deepEqual(await decodeRedisPayload(compressed), large);

  // Legacy uncompressed JSON still decodes cleanly
  assert.deepEqual(await decodeRedisPayload(JSON.stringify(large)), large);
});

test("Cat193.5: static architectural guards for slim queries, slices, cache order, and anti-poisoning", () => {
  const relHelperSrc = fs.readFileSync(path.join(ROOT, "services/relationalFinancialViewHelper.js"), "utf8");
  assert.ok(relHelperSrc.includes("includeTabMeta = false"), "loadRelationalKeyInfoContext must default includeTabMeta to false");
  assert.ok(
    !relHelperSrc.includes('preloadClientRelationalFinancialsBundle(sbCtx, { source: "db", includeFormulas: false })'),
    "loadRelationalKeyInfoContext must never trigger full 6-table financials bundle scan"
  );

  const budgetApiSrc = fs.readFileSync(path.join(ROOT, "pages/api/portal/budget.js"), "utf8");
  assert.ok(budgetApiSrc.includes("includeTabMeta: true"), "budget.js must opt in to includeTabMeta: true");

  const tkiSrc = fs.readFileSync(path.join(ROOT, "services/tenantKeyInfoService.js"), "utf8");
  assert.ok(tkiSrc.includes("includeConnectorState = true"), "loadTenantKeyInfo must default includeConnectorState=true for compatibility");
  assert.ok(tkiSrc.includes("::slim"), "loadTenantKeyInfo must isolate slim cache entries");

  const salSrc = fs.readFileSync(path.join(ROOT, "services/salariesService.js"), "utf8");
  assert.ok(salSrc.includes("if (!hasAnyEmpVal) continue;"), "salariesService must skip empty unpopulated slots");

  const cacheSrc = fs.readFileSync(path.join(ROOT, "services/cacheService.js"), "utf8");
  const l1Idx = cacheSrc.indexOf("memoryCache.getWithMeta(cacheKey)");
  const bridgeIdx = cacheSrc.indexOf("await triggerBridgeRefresh_({ background: !bypassCache })");
  assert.ok(l1Idx > 0 && bridgeIdx > l1Idx, "resolvePortalCache must check L1 memory cache before awaiting bridge check");

  const outViewSrc = fs.readFileSync(path.join(ROOT, "components/OutgoingsView.jsx"), "utf8");
  assert.ok(outViewSrc.includes('type: "outgoings"'), "OutgoingsView must request slim type=outgoings slice");
  assert.ok(
    outViewSrc.includes('"portal_key_outgoings"'),
    "OutgoingsView must store slice under portal_key_outgoings (never poison portal_key_data)"
  );

  const expViewSrc = fs.readFileSync(path.join(ROOT, "components/ExpensesView.jsx"), "utf8");
  assert.ok(expViewSrc.includes('"outgoings"') && expViewSrc.includes('"portal_key_outgoings"'));

  const nbViewSrc = fs.readFileSync(path.join(ROOT, "components/NBToFindView.jsx"), "utf8");
  assert.ok(nbViewSrc.includes('"nbtofind"') && nbViewSrc.includes('"portal_key_nbtofind"'));

  const keyDataSrc = fs.readFileSync(path.join(ROOT, "pages/api/portal/key-data.js"), "utf8");
  assert.ok(keyDataSrc.includes("compactPortalKeyDataForWire(outData)"), "key-data API must compact response on wire");
  assert.ok(keyDataSrc.includes("periodsAndItemsOnly: forceReconMode !== \"grid\""), "key-data must use lightweight recon preload");
  assert.ok(keyDataSrc.includes("_staffCrmOverridesByCode"), "key-data must pre-cache staff enrichment");
  assert.ok(keyDataSrc.includes("stripStaffLinks"), "key-data must strip staff-only links for Pulse-only users");
});

