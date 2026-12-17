import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const rootDir = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../..");

const {
  CLIENT_SYNC_CHANNEL,
  CLIENT_SYNC_STORAGE_KEY,
  getClientSyncTabId,
  doesSyncEventMatchClient,
  expandPmaInvalidationDataTypes,
  broadcastClientDataChanged,
  subscribeClientDataChanged,
} = await import("../../utils/clientDataSync.js");

test("Cat100.1: doesSyncEventMatchClient matches by clientId first and falls back to case-insensitive clientName", () => {
  assert.equal(
    doesSyncEventMatchClient(
      { clientId: "uuid-1", clientName: "Orinoco Communications" },
      { clientId: "uuid-1", clientName: "Other Name" }
    ),
    true
  );
  assert.equal(
    doesSyncEventMatchClient(
      { clientId: "uuid-1", clientName: "Orinoco Communications" },
      { clientId: "uuid-2", clientName: "Orinoco Communications" }
    ),
    false
  );
  assert.equal(
    doesSyncEventMatchClient(
      { clientId: "", clientName: "orinoco communications" },
      { clientId: "uuid-1", clientName: "Orinoco Communications" }
    ),
    true
  );
  assert.equal(doesSyncEventMatchClient(null, { clientId: "uuid-1" }), false);
  assert.equal(doesSyncEventMatchClient({ clientId: "uuid-1" }, null), false);
});

test("Cat100.2: expandPmaInvalidationDataTypes expands domain mutations to portal cache keys", () => {
  assert.equal(expandPmaInvalidationDataTypes(null), null);
  assert.equal(expandPmaInvalidationDataTypes(undefined), null);

  for (const domain of ["jobs", "invoices", "outgoings", "salaries", "budget", "views"]) {
    const expanded = expandPmaInvalidationDataTypes(domain);
    assert.ok(expanded.includes(domain), `expected ${domain} in expanded list`);
    assert.ok(expanded.includes("portal_cash"), `expected portal_cash for ${domain}`);
    assert.ok(expanded.includes("portal_key_data"), `expected portal_key_data for ${domain}`);
    assert.ok(expanded.includes("portal_payload"), `expected portal_payload for ${domain}`);
    assert.ok(expanded.includes("portal_perf"), `expected portal_perf for ${domain}`);
    assert.ok(expanded.includes("portal_budget"), `expected portal_budget for ${domain}`);
  }

  for (const cashDomain of ["cash", "vat"]) {
    const expanded = expandPmaInvalidationDataTypes(cashDomain);
    assert.ok(expanded.includes(cashDomain));
    assert.ok(expanded.includes("portal_cash"));
    assert.ok(expanded.includes("portal_payload"));
    assert.ok(expanded.includes("portal_key_data"));
  }
});

test("Cat100.3: broadcastClientDataChanged and subscribeClientDataChanged deduplicate BroadcastChannel + storage and ignore self-tab events", () => {
  const originalWindow = globalThis.window;
  const originalBroadcastChannel = globalThis.BroadcastChannel;

  const storageListeners = new Set();
  const storageMap = new Map();
  const channelsByName = new Map();

  class MockBroadcastChannel {
    constructor(name) {
      this.name = name;
      this.onmessage = null;
      if (!channelsByName.has(name)) channelsByName.set(name, new Set());
      channelsByName.get(name).add(this);
    }
    postMessage(data) {
      for (const peer of channelsByName.get(this.name) || []) {
        if (peer !== this && typeof peer.onmessage === "function") {
          peer.onmessage({ data });
        }
      }
    }
    close() {
      channelsByName.get(this.name)?.delete(this);
    }
  }

  globalThis.BroadcastChannel = MockBroadcastChannel;
  globalThis.window = {
    localStorage: {
      setItem(key, val) {
        storageMap.set(key, val);
      },
    },
    addEventListener(type, fn) {
      if (type === "storage") storageListeners.add(fn);
    },
    removeEventListener(type, fn) {
      if (type === "storage") storageListeners.delete(fn);
    },
  };

  try {
    const received = [];
    const unsubscribe = subscribeClientDataChanged((payload) => {
      received.push(payload);
    });

    // Self-tab broadcast should be ignored
    const selfPayload = broadcastClientDataChanged({
      clientId: "cid-1",
      clientName: "Orinoco",
      scopes: ["all"],
      source: "portal",
    });
    assert.equal(selfPayload.tabId, getClientSyncTabId());
    assert.equal(received.length, 0);

    // Cross-tab event delivered via both BroadcastChannel and storage should invoke listener once
    const remoteEvent = {
      v: 1,
      tabId: "remote_tab_abc",
      clientId: "cid-1",
      clientName: "orinoco",
      scopes: ["all"],
      source: "portal",
      at: Date.now(),
      nonce: "nonce_123",
    };

    const senderChannel = new MockBroadcastChannel(CLIENT_SYNC_CHANNEL);
    senderChannel.postMessage(remoteEvent);
    senderChannel.close();

    for (const fn of storageListeners) {
      fn({ key: CLIENT_SYNC_STORAGE_KEY, newValue: JSON.stringify(remoteEvent) });
    }

    assert.equal(received.length, 1);
    assert.equal(received[0].clientId, "cid-1");
    assert.equal(received[0].nonce, "nonce_123");

    unsubscribe();

    // After unsubscribe, no more events should arrive
    const remoteEvent2 = { ...remoteEvent, nonce: "nonce_456" };
    const senderChannel2 = new MockBroadcastChannel(CLIENT_SYNC_CHANNEL);
    senderChannel2.postMessage(remoteEvent2);
    senderChannel2.close();
    for (const fn of storageListeners) {
      fn({ key: CLIENT_SYNC_STORAGE_KEY, newValue: JSON.stringify(remoteEvent2) });
    }
    assert.equal(received.length, 1);
  } finally {
    globalThis.window = originalWindow;
    globalThis.BroadcastChannel = originalBroadcastChannel;
  }
});

test("Cat100.4: Portal, CashflowView, ViewsScreen, and useAppGlobals wire cross-tab sync, stale revalidation, and popover re-sync", () => {
  const portalSrc = fs.readFileSync(path.join(rootDir, "pages/portal/index.jsx"), "utf8");
  const cashViewSrc = fs.readFileSync(path.join(rootDir, "components/portal/CashflowView.jsx"), "utf8");
  const viewsScreenSrc = fs.readFileSync(path.join(rootDir, "components/ViewsScreen.jsx"), "utf8");
  const appGlobalsSrc = fs.readFileSync(path.join(rootDir, "hooks/useAppGlobals.js"), "utf8");

  // Portal: no unconditional autoRefresh=true when bypassCache=true & isSilent=true
  assert.ok(!portalSrc.includes('${isSilent ? "&autoRefresh=true" : ""}'));
  assert.ok(portalSrc.includes("options.allowCoalesce"));
  assert.ok(portalSrc.includes("cashflowReqSeqRef"));
  assert.ok(portalSrc.includes("datasetFetchedAtRef"));
  assert.ok(portalSrc.includes("staleRevalidating"));
  assert.ok(portalSrc.includes("subscribeClientDataChanged"));
  assert.ok(portalSrc.includes("broadcastClientDataChanged"));
  assert.ok(portalSrc.includes("PORTAL_VIEW_STALE_AFTER_MS"));
  assert.ok(portalSrc.includes('window.addEventListener("focus", handleFocusOrVisible)'));

  // CashflowView: popover re-sync depends on both data and keyData and reads fresh cell value/note/breakdown
  assert.ok(cashViewSrc.includes("latestDetailsRef"));
  assert.ok(cashViewSrc.includes("}, [data, keyData]);"));

  // ViewsScreen & useAppGlobals: cross-tab sync + stale checks
  assert.ok(viewsScreenSrc.includes("VIEWS_STALE_AFTER_MS"));
  assert.ok(viewsScreenSrc.includes("subscribeClientDataChanged"));
  assert.ok(viewsScreenSrc.includes("!globalEntry.isStale"));
  assert.ok(appGlobalsSrc.includes("expandPmaInvalidationDataTypes"));
  assert.ok(appGlobalsSrc.includes("broadcastClientDataChanged"));
  assert.ok(appGlobalsSrc.includes("subscribeClientDataChanged"));
});
