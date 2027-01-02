import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

import { resolveNextManagedClient } from "../../utils/managedClientState.js";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(__dirname, "../..");

function readRel(relPath) {
  return fs.readFileSync(path.join(ROOT, relPath), "utf8");
}

test("Cat285.1: functional updater with prev=null returns null (never {})", () => {
  const freshClients = [
    {
      clientId: "11111111-1111-4111-8111-111111111111",
      clientName: "Alpha Agency",
      directCostsMode: "Contractors",
    },
  ];
  const updater = (prev) =>
    prev
      ? freshClients.find((x) => x.clientName?.toLowerCase() === prev.clientName?.toLowerCase()) || prev
      : prev;

  const result = resolveNextManagedClient(null, updater, { "Alpha Agency": freshClients[0] });
  assert.equal(result, null);
});

test("Cat285.2: functional updater refreshes valid managedClient and fresh fields win over stale map", () => {
  const clientId = "22222222-2222-4222-8222-222222222222";
  const prev = {
    clientId,
    clientName: "Bravo Studio",
    directCostsMode: "Contractors",
    wave10DirectCostsActive: true,
    useDirectContractorCosts: true,
    useDirectPassthroughCosts: false,
  };
  const staleMap = {
    "Bravo Studio": {
      clientId,
      clientName: "Bravo Studio",
      directCostsMode: "Contractors",
      wave10DirectCostsActive: true,
      useDirectContractorCosts: true,
      useDirectPassthroughCosts: false,
      extraMeta: "kept-from-map",
    },
  };
  const freshFromApi = {
    clientId,
    clientName: "Bravo Studio",
    directCostsMode: "Pass-through",
    wave10DirectCostsActive: true,
    useDirectContractorCosts: false,
    useDirectPassthroughCosts: true,
  };

  const result = resolveNextManagedClient(
    prev,
    (cur) => (cur ? freshFromApi : null),
    staleMap
  );

  assert.ok(result);
  assert.notEqual(result, prev);
  assert.equal(result.clientId, clientId);
  assert.equal(result.clientName, "Bravo Studio");
  assert.equal(result.directCostsMode, "Pass-through");
  assert.equal(result.useDirectContractorCosts, false);
  assert.equal(result.useDirectPassthroughCosts, true);
  assert.equal(result.extraMeta, "kept-from-map");
});

test("Cat285.3: functional updater returning unchanged client preserves object reference", () => {
  const prev = {
    clientId: "33333333-3333-4333-8333-333333333333",
    clientName: "Charlie Co",
    directCostsMode: "Contractors",
  };
  const map = { "Charlie Co": { ...prev } };

  const result = resolveNextManagedClient(prev, (cur) => ({ ...cur }), map);
  assert.equal(result, prev);
});

test("Cat285.4: rejects empty, nameless, array, and nested-function payloads", () => {
  const map = {
    "Delta Ltd": {
      clientId: "44444444-4444-4444-8444-444444444444",
      clientName: "Delta Ltd",
    },
  };
  const invalidInputs = [
    null,
    undefined,
    "",
    "   ",
    {},
    { clientName: "   " },
    { clientId: "   ", clientName: "" },
    [],
    ["Delta Ltd"],
    123,
    true,
    () => ({}),
    () => () => ({ clientName: "Delta Ltd" }),
  ];

  for (const input of invalidInputs) {
    assert.equal(
      resolveNextManagedClient(null, input, map),
      null,
      `Expected null for invalid input: ${String(input)}`
    );
  }
});

test("Cat285.5: accepts trimmed string names and clientId-only objects hydratable from map", () => {
  const clientId = "55555555-5555-4555-8555-555555555555";
  const map = {
    "Echo Media": {
      clientId,
      clientName: "Echo Media",
      directCostsMode: "Pass-through",
    },
  };

  const fromStr = resolveNextManagedClient(null, "  Echo Media  ", map);
  assert.deepEqual(fromStr, map["Echo Media"]);

  const fromLowerStr = resolveNextManagedClient(null, "echo media", {
    "Echo Media": {
      clientId,
      clientName: "Echo Media",
      directCostsMode: "Pass-through",
    },
  });
  assert.equal(fromLowerStr.clientId, clientId);
  assert.equal(fromLowerStr.clientName, "echo media");

  const fromId = resolveNextManagedClient(null, { clientId }, map);
  assert.deepEqual(fromId, map["Echo Media"]);

  const unhydratableId = resolveNextManagedClient(
    null,
    { clientId: "99999999-9999-4999-8999-999999999999" },
    map
  );
  assert.equal(unhydratableId, null);

  // Prototype-key safety check
  assert.deepEqual(resolveNextManagedClient(null, "toString", map), {
    clientName: "toString",
  });
});

test("Cat285.6: static regression guards for useAppGlobals, triage, and SettingsView", () => {
  const useAppGlobalsSrc = readRel("hooks/useAppGlobals.js");
  assert.match(useAppGlobalsSrc, /resolveNextManagedClient\s*\(\s*prev\s*,\s*clientOrName\s*,\s*allClientsMapRef\.current\s*\)/);
  assert.match(useAppGlobalsSrc, /setManagedClientState\s*\(\s*\(\s*prev\s*\)\s*=>\s*\{/);
  assert.match(useAppGlobalsSrc, /parsed\?\.clientName/);

  const triageSrc = readRel("pages/triage.jsx");
  assert.match(triageSrc, /setManagedClient\s*\(\s*\(\s*prev\s*\)\s*=>\s*\{\s*if\s*\(\s*!prev\s*\)\s*return\s+null;/);

  const settingsViewSrc = readRel("components/SettingsView.jsx");
  assert.match(settingsViewSrc, /const managedClientKey = managedClient\?\.clientId \|\| managedClient\?\.clientName \|\| "";/);
});
