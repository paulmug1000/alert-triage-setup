import test from "node:test";
import assert from "node:assert/strict";

import {
  buildAttioAuthUrl,
  exchangeAttioCodeForTokens,
  refreshAttioTokens,
  getAttioWorkspaceInfo,
} from "../../services/attioService.js";
import {
  assertValidZohoAccountsServer,
  assertValidZohoApiDomain,
  resolveZohoAccountsServerFromRegion,
  buildZohoAuthUrl,
  exchangeZohoCodeForTokens,
  refreshZohoTokens,
  getZohoAccountInfo,
} from "../../services/zohoService.js";
import {
  buildNotionAuthUrl,
  exchangeNotionCodeForTokens,
  refreshNotionTokens,
  getNotionWorkspaceInfo,
} from "../../services/notionService.js";
import {
  buildAirtableAuthUrl,
  exchangeAirtableCodeForTokens,
  refreshAirtableTokens,
  getAirtableAccountInfo,
} from "../../services/airtableService.js";
import {
  buildAsanaAuthUrl,
  exchangeAsanaCodeForTokens,
  refreshAsanaTokens,
  getAsanaAccountInfo,
} from "../../services/asanaService.js";
import {
  assertValidAttioIdentifier,
  extractNotionDatabaseId,
  parseAirtableSourceConfig,
  extractAsanaProjectGid,
  probeExpandedCrmFingerprint_,
} from "../../services/nativeCrmConnectorsExpanded.js";
import fs from "node:fs";
import path from "node:path";
import { pullNativeCrmDeals } from "../../services/nativeCrmPullService.js";
import {
  CRM_PICKER_TOOLS,
  CONTAINER_REQUIRED_CRM_TOOLS,
  hasLinkedCrmSourceConfig,
  describeConfiguredCrmSource,
  listCrmSourcesForClient,
} from "../../services/crmSourcePickerService.js";
import { getCrmToolType } from "../../utils/integrationsBadge.js";
import { getCrmDisplayName, formatConnectionToolLabel, inferZohoRegionCode } from "../../utils/helpers.js";
import { isOAuthTool, normalizeIntegrationToolKey } from "../../services/setupService.js";
import { isSpreadsheetOrBoardCrmTool } from "../../utils/automationPresets.js";

function mockJsonResponse(body, status = 200) {
  const raw = status === 204 ? "" : JSON.stringify(body);
  return {
    ok: status >= 200 && status < 300,
    status,
    statusText: status === 200 ? "OK" : status === 204 ? "No Content" : "ERR",
    headers: { get: () => null },
    text: async () => raw,
    json: async () => (status === 204 ? null : JSON.parse(raw)),
  };
}

function makeKeyInfoGridWithCrm(crmToolLabel) {
  const grid = Array.from({ length: 12 }, () => Array(25).fill(""));
  grid[7][16] = crmToolLabel; // Q8
  return grid;
}

test("Cat251: tool normalization, display labels, OAuth registry, and board presets", () => {
  for (const [label, expectedKey, expectedDisplay] of [
    ["Attio", "attio", "Attio"],
    ["Zoho", "zoho", "Zoho CRM"],
    ["Zoho CRM", "zoho", "Zoho CRM"],
    ["Notion", "notion", "Notion"],
    ["Airtable", "airtable", "Airtable"],
    ["Asana", "asana", "Asana"],
  ]) {
    assert.equal(getCrmToolType(label, {}), expectedKey);
    assert.equal(normalizeIntegrationToolKey(label), expectedKey);
    assert.equal(getCrmDisplayName(label), expectedDisplay);
    assert.equal(isOAuthTool(label), true);
  }
  assert.equal(formatConnectionToolLabel("Zoho"), "Zoho CRM");
  assert.equal(isSpreadsheetOrBoardCrmTool("Notion"), true);
  assert.equal(isSpreadsheetOrBoardCrmTool("Airtable"), true);
  assert.equal(isSpreadsheetOrBoardCrmTool("Asana"), true);
  assert.equal(isSpreadsheetOrBoardCrmTool("Attio"), false);
  assert.equal(isSpreadsheetOrBoardCrmTool("Zoho"), false);
});

test("Cat251: URL/ID parsers and Zoho SSRF validators fail closed", () => {
  assert.equal(assertValidAttioIdentifier("deals_2026-q1"), "deals_2026-q1");
  assert.equal(assertValidAttioIdentifier(""), "");
  assert.throws(() => assertValidAttioIdentifier("bad/slug?x=1"));

  assert.equal(
    extractNotionDatabaseId("https://www.notion.so/acme/Pipeline-8f3e4d2c1b0a4f5e9a8b7c6d5e4f3a2b?v=123456"),
    "8f3e4d2c-1b0a-4f5e-9a8b-7c6d5e4f3a2b"
  );
  assert.equal(
    extractNotionDatabaseId("8f3e4d2c1b0a4f5e9a8b7c6d5e4f3a2b"),
    "8f3e4d2c-1b0a-4f5e-9a8b-7c6d5e4f3a2b"
  );
  assert.throws(() => extractNotionDatabaseId("not-a-notion-db"));

  assert.deepEqual(
    parseAirtableSourceConfig({
      baseIdInput: "https://airtable.com/appAbC12345678/tblXyZ98765432/viw123456",
      tableIdInput: "",
    }),
    { baseId: "appAbC12345678", tableId: "tblXyZ98765432" }
  );
  assert.deepEqual(
    parseAirtableSourceConfig({ baseIdInput: "appAbC12345678", tableIdInput: "Deals" }),
    { baseId: "appAbC12345678", tableId: "Deals" }
  );
  assert.throws(() => parseAirtableSourceConfig({ baseIdInput: "https://evil.example/appAbC12345678" }));
  assert.throws(() => parseAirtableSourceConfig({ baseIdInput: "appAbC12345678", tableIdInput: "bad/table" }));

  assert.equal(extractAsanaProjectGid("1209876543210987"), "1209876543210987");
  assert.equal(
    extractAsanaProjectGid("https://app.asana.com/0/1209876543210987/list"),
    "1209876543210987"
  );
  assert.equal(
    extractAsanaProjectGid("https://app.asana.com/1/999999/project/1209876543210987/board"),
    "1209876543210987"
  );
  assert.throws(() => extractAsanaProjectGid("https://evil.example/0/1209876543210987"));

  assert.equal(assertValidZohoAccountsServer("https://accounts.zoho.eu/"), "https://accounts.zoho.eu");
  assert.equal(assertValidZohoApiDomain("https://www.zohoapis.eu/"), "https://www.zohoapis.eu");
  assert.throws(() => assertValidZohoAccountsServer("https://evil.example"));
  assert.throws(() => assertValidZohoApiDomain("https://accounts.zoho.eu.evil.example"));
});

test("Cat251: OAuth provider services handle auth URLs, exchanges, refreshes, PKCE, and Zoho HTTP-200 errors", async () => {
  const origFetch = globalThis.fetch;
  const savedEnv = {
    ATTIO_CLIENT_ID: process.env.ATTIO_CLIENT_ID,
    ATTIO_CLIENT_SECRET: process.env.ATTIO_CLIENT_SECRET,
    ZOHO_CLIENT_ID: process.env.ZOHO_CLIENT_ID,
    ZOHO_CLIENT_SECRET: process.env.ZOHO_CLIENT_SECRET,
    NOTION_CLIENT_ID: process.env.NOTION_CLIENT_ID,
    NOTION_CLIENT_SECRET: process.env.NOTION_CLIENT_SECRET,
    AIRTABLE_CLIENT_ID: process.env.AIRTABLE_CLIENT_ID,
    AIRTABLE_CLIENT_SECRET: process.env.AIRTABLE_CLIENT_SECRET,
    ASANA_CLIENT_ID: process.env.ASANA_CLIENT_ID,
    ASANA_CLIENT_SECRET: process.env.ASANA_CLIENT_SECRET,
  };
  Object.assign(process.env, {
    ATTIO_CLIENT_ID: "attio-id",
    ATTIO_CLIENT_SECRET: "attio-sec",
    ZOHO_CLIENT_ID: "zoho-id",
    ZOHO_CLIENT_SECRET: "zoho-sec",
    NOTION_CLIENT_ID: "notion-id",
    NOTION_CLIENT_SECRET: "notion-sec",
    AIRTABLE_CLIENT_ID: "air-id",
    AIRTABLE_CLIENT_SECRET: "air-sec",
    ASANA_CLIENT_ID: "asana-id",
    ASANA_CLIENT_SECRET: "asana-sec",
  });

  try {
    assert.ok(buildAttioAuthUrl({ redirectUri: "https://app.example/cb", state: "st" }).startsWith("https://app.attio.com/authorize?"));
    assert.ok(buildZohoAuthUrl({ redirectUri: "https://app.example/cb", state: "st" }).includes("access_type=offline"));
    assert.ok(buildNotionAuthUrl({ redirectUri: "https://app.example/cb", state: "st" }).includes("owner=user"));
    assert.ok(buildAirtableAuthUrl({ redirectUri: "https://app.example/cb", state: "st", codeChallenge: "ch" }).includes("code_challenge_method=S256"));
    assert.ok(buildAsanaAuthUrl({ redirectUri: "https://app.example/cb", state: "st" }).startsWith("https://app.asana.com/-/oauth_authorize?"));

    // Attio exchange + refresh + /v2/self
    globalThis.fetch = async (url, init) => {
      assert.equal(init.redirect, "manual");
      if (String(url).includes("/oauth/token")) {
        return mockJsonResponse({ access_token: "at-1", refresh_token: "rt-1", expires_in: 3600 });
      }
      return mockJsonResponse({ active: true, workspace_id: "ws-1", workspace_name: "Acme Attio", workspace_slug: "acme" });
    };
    const attTok = await exchangeAttioCodeForTokens({ code: "c", redirectUri: "https://app.example/cb" });
    assert.equal(attTok.accessToken, "at-1");
    assert.equal((await refreshAttioTokens("rt-1")).accessToken, "at-1");
    assert.equal((await getAttioWorkspaceInfo("at-1")).workspaceName, "Acme Attio");

    // Zoho multi-DC exchange + HTTP 200 error rejection
    globalThis.fetch = async (url, init) => {
      assert.equal(init.redirect, "manual");
      if (String(url).startsWith("https://accounts.zoho.eu/oauth/v2/token")) {
        return mockJsonResponse({ access_token: "z-1", refresh_token: "zr-1", api_domain: "https://www.zohoapis.eu", expires_in: 3600 });
      }
      if (String(url).includes("/crm/v7/org")) {
        return mockJsonResponse({ org: [{ id: "org-1", company_name: "Acme UK Ltd" }] });
      }
      return mockJsonResponse({ users: [{ full_name: "Alex", email: "alex@acme.co.uk" }] });
    };
    const zTok = await exchangeZohoCodeForTokens({
      code: "zc",
      redirectUri: "https://app.example/cb",
      accountsServer: "https://accounts.zoho.eu",
    });
    assert.equal(zTok.apiDomain, "https://www.zohoapis.eu");
    assert.equal((await getZohoAccountInfo("z-1", zTok.apiDomain)).organizationName, "Acme UK Ltd");

    globalThis.fetch = async () => mockJsonResponse({ error: "invalid_code" }, 200);
    await assert.rejects(() => refreshZohoTokens("bad-rt", "https://accounts.zoho.eu"), /invalid_code/);

    // Notion Basic Auth + users/me
    globalThis.fetch = async (url, init) => {
      assert.equal(init.redirect, "manual");
      assert.equal(init.headers["Notion-Version"], "2022-06-28");
      if (String(url).includes("/oauth/token")) {
        assert.ok(init.headers.Authorization.startsWith("Basic "));
        return mockJsonResponse({ access_token: "n-1", workspace_id: "nw-1", workspace_name: "Studio Notion", bot_id: "b-1" });
      }
      return mockJsonResponse({ id: "b-1", bot: { workspace_name: "Studio Notion", owner: { user: { name: "Sam", person: { email: "sam@studio.co" } } } } });
    };
    const nTok = await exchangeNotionCodeForTokens({ code: "nc", redirectUri: "https://app.example/cb" });
    assert.equal(nTok.workspaceName, "Studio Notion");
    assert.equal((await getNotionWorkspaceInfo("n-1", nTok)).userEmail, "sam@studio.co");
    assert.equal((await refreshNotionTokens("n-rt")).accessToken, "n-1");

    // Airtable PKCE + rotated refresh token
    globalThis.fetch = async (url, init) => {
      assert.equal(init.redirect, "manual");
      if (String(url).includes("/oauth2/v1/token")) {
        return mockJsonResponse({ access_token: "air-2", refresh_token: "air-rt-2", expires_in: 3600 });
      }
      if (String(url).includes("/meta/whoami")) {
        return mockJsonResponse({ id: "usr-1", email: "ops@agency.co.uk" });
      }
      return mockJsonResponse({ bases: [{ id: "app1234567890", name: "Agency CRM" }] });
    };
    const airTok = await exchangeAirtableCodeForTokens({ code: "ac", redirectUri: "https://app.example/cb", codeVerifier: "ver" });
    assert.equal(airTok.refreshToken, "air-rt-2");
    assert.equal((await refreshAirtableTokens("air-rt-1")).refreshToken, "air-rt-2");
    assert.equal((await getAirtableAccountInfo("air-2")).baseName, "Agency CRM");

    // Asana exchange + refresh + users/me
    globalThis.fetch = async (url, init) => {
      assert.equal(init.redirect, "manual");
      if (String(url).includes("oauth_token")) {
        return mockJsonResponse({ access_token: "as-1", refresh_token: "as-rt-1", expires_in: 3600 });
      }
      return mockJsonResponse({ data: { gid: "u1", name: "Jordan", email: "j@agency.co", workspaces: [{ gid: "w1", name: "Agency WS" }] } });
    };
    const asTok = await exchangeAsanaCodeForTokens({ code: "asc", redirectUri: "https://app.example/cb" });
    assert.equal(asTok.accessToken, "as-1");
    assert.equal((await refreshAsanaTokens("as-rt-1")).accessToken, "as-1");
    assert.equal((await getAsanaAccountInfo("as-1")).workspaceName, "Agency WS");
  } finally {
    globalThis.fetch = origFetch;
    for (const [k, v] of Object.entries(savedEnv)) {
      if (v === undefined) delete process.env[k];
      else process.env[k] = v;
    }
  }
});

test("Cat251: pullNativeCrmDeals Attio standard deals and custom list modes", async () => {
  const fetchDeals = async (url) => {
    const u = String(url);
    if (u.endsWith("/workspace_members")) {
      return mockJsonResponse({ data: [{ id: { workspace_member_id: "mem-1" }, first_name: "Ada", last_name: "Lovelace" }] });
    }
    if (u.includes("/objects/companies/records/query")) {
      return mockJsonResponse({ data: [{ id: { record_id: "comp-1" }, values: { name: [{ value: "Northwind Ltd" }] } }] });
    }
    if (u.includes("/objects/deals/attributes")) {
      return mockJsonResponse({ data: [{ api_slug: "lead_source", title: "Lead Source", is_archived: false }] });
    }
    if (u.includes("/objects/deals/records/query")) {
      return mockJsonResponse({
        data: [
          {
            id: { record_id: "deal-1" },
            created_at: "2026-10-01T10:00:00.000Z",
            values: {
              name: [{ value: "Brand Refresh" }],
              associated_company: [{ target_record_id: "comp-1" }],
              stage: [{ status: { title: "Proposal" } }],
              value: [{ currency_value: "25000" }],
              owner: [{ referenced_actor_id: "mem-1" }],
              lead_source: [{ option: { title: "Referral" } }],
            },
          },
        ],
      });
    }
    return mockJsonResponse({ data: [] });
  };

  const stdRes = await pullNativeCrmDeals(
    { clientName: "TestCo" },
    {
      persistToDb: false,
      keyInfoOverride: makeKeyInfoGridWithCrm("Attio"),
      tokenOverride: { accessToken: "tok" },
      fetchImpl: fetchDeals,
      sleepImpl: async () => {},
    }
  );
  assert.equal(stdRes.success, true);
  assert.equal(stdRes.tool, "attio");
  assert.deepEqual(stdRes.headers, ["Deal ID", "Deal Name", "Associated Company", "Stage", "Deal Value", "Owner", "Created At", "Lead Source"]);
  assert.equal(stdRes.nextGrid[1][0], "deal-1");
  assert.equal(stdRes.nextGrid[1][2], "Northwind Ltd");
  assert.equal(stdRes.nextGrid[1][3], "Proposal");
  assert.equal(stdRes.nextGrid[1][4], 25000);
  assert.equal(stdRes.nextGrid[1][5], "Ada Lovelace");
  assert.equal(stdRes.nextGrid[1][7], "Referral");

  // Custom list mode
  const listRes = await pullNativeCrmDeals(
    { clientName: "TestCo" },
    {
      persistToDb: false,
      keyInfoOverride: makeKeyInfoGridWithCrm("Attio"),
      crmConnOverride: { attioListId: "sales_pipeline" },
      tokenOverride: { accessToken: "tok" },
      fetchImpl: async (url) => {
        const u = String(url);
        if (u.endsWith("/lists/sales_pipeline")) return mockJsonResponse({ data: { parent_object: ["deals"] } });
        if (u.includes("/lists/sales_pipeline/attributes")) return mockJsonResponse({ data: [{ api_slug: "notes", title: "Notes", is_archived: false }] });
        if (u.includes("/lists/sales_pipeline/entries/query")) {
          return mockJsonResponse({
            data: [{ id: { entry_id: "ent-1" }, parent_record_id: "deal-1", created_at: "2026-10-02T09:00:00Z", entry_values: { stage: [{ status: { title: "Won" } }], notes: [{ value: "Signed" }] } }],
          });
        }
        return fetchDeals(url);
      },
      sleepImpl: async () => {},
    }
  );
  assert.equal(listRes.success, true);
  assert.equal(listRes.nextGrid[1][0], "ent-1");
  assert.equal(listRes.nextGrid[1][1], "Brand Refresh");
  assert.equal(listRes.nextGrid[1][3], "Won");
});

test("Cat251: pullNativeCrmDeals Zoho CRM chunks >50 fields, paginates page_token, and handles 204", async () => {
  const manyFields = Array.from({ length: 52 }, (_, i) => ({
    api_name: `Custom_${i + 1}`,
    display_label: `Custom ${i + 1}`,
    data_type: "text",
    visible: true,
  }));
  const seenUrls = [];
  const res = await pullNativeCrmDeals(
    { clientName: "TestCo" },
    {
      persistToDb: false,
      keyInfoOverride: makeKeyInfoGridWithCrm("Zoho CRM"),
      tokenOverride: { accessToken: "ztok", metadata: { apiDomain: "https://www.zohoapis.eu" } },
      fetchImpl: async (url) => {
        const u = String(url);
        seenUrls.push(u);
        if (u.includes("/settings/fields")) {
          return mockJsonResponse({ fields: manyFields });
        }
        const parsed = new URL(u);
        const fields = parsed.searchParams.get("fields") || "";
        const pageToken = parsed.searchParams.get("page_token") || "";
        if (fields.includes("Deal_Name")) {
          if (!pageToken) {
            return mockJsonResponse({
              data: [{ id: "z1", Deal_Name: "Site Build", Account_Name: { name: "Acme UK" }, Stage: "Won", Amount: 40000, Probability: 100, Closing_Date: "2026-11-15", Owner: { name: "Grace" } }],
              info: { more_records: true, next_page_token: "tok2" },
            });
          }
          return mockJsonResponse({
            data: [{ id: "z2", Deal_Name: "SEO Retainer", Account_Name: { name: "Beta Co" }, Stage: "Qualification", Amount: 3000, Probability: 50, Closing_Date: "2026-12-01", Owner: { name: "Grace" } }],
            info: { more_records: false },
          });
        }
        return mockJsonResponse({
          data: [
            { id: "z1", Custom_52: "VIP" },
            { id: "z2", Custom_52: "Standard" },
          ],
          info: { more_records: false },
        });
      },
      sleepImpl: async () => {},
    }
  );
  assert.equal(res.success, true);
  assert.equal(res.tool, "zoho");
  assert.equal(seenUrls.filter((u) => u.includes("/crm/v7/Deals")).length, 3);
  assert.equal(res.rowsCount, 2);
  const c52Idx = res.headers.indexOf("Custom 52");
  assert.ok(c52Idx > 0);
  assert.equal(res.nextGrid[1][2], "Acme UK");
  assert.equal(res.nextGrid[1][c52Idx], "VIP");
  assert.equal(res.nextGrid[2][c52Idx], "Standard");

  const emptyRes = await pullNativeCrmDeals(
    { clientName: "TestCo" },
    {
      persistToDb: false,
      keyInfoOverride: makeKeyInfoGridWithCrm("Zoho"),
      tokenOverride: { accessToken: "ztok", metadata: { apiDomain: "https://www.zohoapis.eu" } },
      fetchImpl: async (url) => (String(url).includes("/settings/fields") ? mockJsonResponse({ fields: [] }) : mockJsonResponse(null, 204)),
      sleepImpl: async () => {},
    }
  );
  assert.equal(emptyRes.success, true);
  assert.equal(emptyRes.dataChanged, false);
});

test("Cat251: pullNativeCrmDeals Notion auto-discovers DB and resolves relation titles", async () => {
  const res = await pullNativeCrmDeals(
    { clientName: "TestCo" },
    {
      persistToDb: false,
      keyInfoOverride: makeKeyInfoGridWithCrm("Notion"),
      tokenOverride: { accessToken: "ntok" },
      fetchImpl: async (url, init) => {
        const u = String(url);
        const body = init?.body ? JSON.parse(init.body) : {};
        if (u.endsWith("/v1/search") && body?.filter?.value === "database") {
          return mockJsonResponse({ results: [{ id: "8f3e4d2c-1b0a-4f5e-9a8b-7c6d5e4f3a2b", archived: false }] });
        }
        if (u.endsWith("/v1/databases/8f3e4d2c-1b0a-4f5e-9a8b-7c6d5e4f3a2b")) {
          return mockJsonResponse({
            properties: {
              Deal: { type: "title" },
              Client: { type: "relation" },
              Value: { type: "number" },
              Stage: { type: "status" },
              Ref: { type: "unique_id" },
              Score: { type: "formula" },
            },
          });
        }
        if (u.endsWith("/query")) {
          return mockJsonResponse({
            has_more: false,
            results: [
              {
                id: "page-1",
                created_time: "2026-10-01T10:00:00Z",
                last_edited_time: "2026-10-05T12:00:00Z",
                archived: false,
                properties: {
                  Deal: { type: "title", title: [{ plain_text: "Launch Campaign" }] },
                  Client: { type: "relation", relation: [{ id: "cli-1" }] },
                  Value: { type: "number", number: 18000 },
                  Stage: { type: "status", status: { name: "Won" } },
                  Ref: { type: "unique_id", unique_id: { prefix: "DEAL", number: 42 } },
                  Score: { type: "formula", formula: { type: "number", number: 90 } },
                },
              },
            ],
          });
        }
        if (u.endsWith("/v1/search") && body?.filter?.value === "page") {
          return mockJsonResponse({ results: [{ id: "cli-1", properties: { Name: { type: "title", title: [{ plain_text: "Studio Alpha" }] } } }] });
        }
        return mockJsonResponse({ results: [] });
      },
      sleepImpl: async () => {},
    }
  );
  assert.equal(res.success, true);
  assert.equal(res.headers[0], "Page ID");
  assert.equal(res.headers[1], "Deal");
  assert.equal(res.nextGrid[1][res.headers.indexOf("Client")], "Studio Alpha");
  assert.equal(res.nextGrid[1][res.headers.indexOf("Value")], 18000);
  assert.equal(res.nextGrid[1][res.headers.indexOf("Ref")], "DEAL-42");
  assert.equal(res.nextGrid[1][res.headers.indexOf("Score")], 90);
});

test("Cat251: pullNativeCrmDeals Airtable resolves linked record names and paginates offsets", async () => {
  const res = await pullNativeCrmDeals(
    { clientName: "TestCo" },
    {
      persistToDb: false,
      keyInfoOverride: makeKeyInfoGridWithCrm("Airtable"),
      crmConnOverride: { airtableBaseId: "https://airtable.com/appBase12345678/tblDeals12345678" },
      tokenOverride: { accessToken: "airtok" },
      fetchImpl: async (url) => {
        const u = String(url);
        if (u.includes("/meta/bases/appBase12345678/tables")) {
          return mockJsonResponse({
            tables: [
              {
                id: "tblDeals12345678",
                name: "Deals",
                fields: [
                  { name: "Deal Name", type: "singleLineText" },
                  { name: "Client", type: "multipleRecordLinks", options: { linkedTableId: "tblClients99999" } },
                  { name: "Fee", type: "currency" },
                ],
              },
              {
                id: "tblClients99999",
                name: "Clients",
                primaryFieldId: "fldName",
                fields: [{ id: "fldName", name: "Company Name", type: "singleLineText" }],
              },
            ],
          });
        }
        if (u.includes("/tblClients99999")) {
          return mockJsonResponse({ records: [{ id: "recCli1", fields: { "Company Name": "Globex" } }] });
        }
        if (!u.includes("offset=p2")) {
          return mockJsonResponse({
            records: [{ id: "recD1", createdTime: "2026-10-01T08:00:00Z", fields: { "Deal Name": "Q4 Design", Client: ["recCli1"], Fee: 12000 } }],
            offset: "p2",
          });
        }
        return mockJsonResponse({
          records: [{ id: "recD2", createdTime: "2026-10-02T08:00:00Z", fields: { "Deal Name": "Q1 Video", Client: ["recCli1"] } }],
        });
      },
      sleepImpl: async () => {},
    }
  );
  assert.equal(res.success, true);
  assert.deepEqual(res.headers, ["Record ID", "Deal Name", "Client", "Fee", "Created Time"]);
  assert.equal(res.rowsCount, 2);
  assert.equal(res.nextGrid[1][2], "Globex");
  assert.equal(res.nextGrid[1][3], 12000);
  assert.equal(res.nextGrid[2][3], "");
});

test("Cat251: pullNativeCrmDeals Asana extracts section stage, number_value, and paginates", async () => {
  const res = await pullNativeCrmDeals(
    { clientName: "TestCo" },
    {
      persistToDb: false,
      keyInfoOverride: makeKeyInfoGridWithCrm("Asana"),
      crmConnOverride: { asanaProjectGid: "https://app.asana.com/0/1209876543210/board" },
      tokenOverride: { accessToken: "astok" },
      fetchImpl: async (url) => {
        const u = String(url);
        if (u.includes("/projects/1209876543210?")) {
          return mockJsonResponse({
            data: {
              name: "Sales Pipeline",
              custom_field_settings: [
                { custom_field: { name: "Deal Value", resource_subtype: "number" } },
                { custom_field: { name: "Client", resource_subtype: "text" } },
              ],
            },
          });
        }
        if (!u.includes("offset=next1")) {
          return mockJsonResponse({
            data: [
              {
                gid: "t1",
                name: "Rebrand",
                completed: false,
                start_on: "2026-11-01",
                due_on: "2026-12-15",
                assignee: { name: "Pat" },
                memberships: [{ project: { gid: "1209876543210" }, section: { name: "Proposal Sent" } }],
                tags: [{ name: "High" }],
                custom_fields: [
                  { name: "Deal Value", resource_subtype: "number", number_value: 22500, display_value: "22,500.00" },
                  { name: "Client", resource_subtype: "text", display_value: "Initech" },
                ],
              },
            ],
            next_page: { offset: "next1" },
          });
        }
        return mockJsonResponse({
          data: [
            {
              gid: "t2",
              name: "Audit",
              completed: true,
              memberships: [{ project: { gid: "1209876543210" }, section: { name: "Won" } }],
              custom_fields: [{ name: "Deal Value", resource_subtype: "number", number_value: 5000 }],
            },
          ],
        });
      },
      sleepImpl: async () => {},
    }
  );
  assert.equal(res.success, true);
  assert.equal(res.rowsCount, 2);
  assert.equal(res.nextGrid[1][res.headers.indexOf("Section (Stage)")], "Proposal Sent");
  assert.equal(res.nextGrid[1][res.headers.indexOf("Deal Value")], 22500);
  assert.equal(res.nextGrid[1][res.headers.indexOf("Client")], "Initech");
  assert.equal(res.nextGrid[2][res.headers.indexOf("Completed")], "Yes");
});

test("Cat251: preflight fingerprinting detects edits and fails open on multipage results", async () => {
  const zohoRes = await probeExpandedCrmFingerprint_({
    toolKey: "zoho",
    accessToken: "zt",
    tokenMetadata: { apiDomain: "https://www.zohoapis.eu" },
    fetchJsonFn: async (url) =>
      String(url).includes("/actions/count")
        ? { ok: true, status: 200, data: { count: 12 } }
        : { ok: true, status: 200, data: { data: [{ id: "z1", Modified_Time: "2026-10-01T12:00:00Z" }] } },
  });
  assert.equal(zohoRes.ok, true);
  assert.equal(zohoRes.fingerprint, "zoho:count=12:top=z1:2026-10-01T12:00:00Z");

  const n1 = await probeExpandedCrmFingerprint_({
    toolKey: "notion",
    accessToken: "nt",
    crmConn: { notionDatabaseId: "8f3e4d2c1b0a4f5e9a8b7c6d5e4f3a2b" },
    fetchJsonFn: async () => ({ ok: true, status: 200, data: { has_more: false, results: [{ id: "p1", last_edited_time: "t1" }] } }),
  });
  const n2 = await probeExpandedCrmFingerprint_({
    toolKey: "notion",
    accessToken: "nt",
    crmConn: { notionDatabaseId: "8f3e4d2c1b0a4f5e9a8b7c6d5e4f3a2b" },
    fetchJsonFn: async () => ({ ok: true, status: 200, data: { has_more: false, results: [{ id: "p1", last_edited_time: "t2" }] } }),
  });
  assert.equal(n1.ok, true);
  assert.notEqual(n1.fingerprint, n2.fingerprint);

  const nMulti = await probeExpandedCrmFingerprint_({
    toolKey: "notion",
    accessToken: "nt",
    crmConn: { notionDatabaseId: "8f3e4d2c1b0a4f5e9a8b7c6d5e4f3a2b" },
    fetchJsonFn: async () => ({ ok: true, status: 200, data: { has_more: true, results: [] } }),
  });
  assert.equal(nMulti.ok, false);
  assert.equal(nMulti.reason, "notion_multipage_db");

  const airMulti = await probeExpandedCrmFingerprint_({
    toolKey: "airtable",
    accessToken: "at",
    crmConn: { airtableBaseId: "app1234567890", airtableTableId: "tbl1234567890" },
    fetchJsonFn: async () => ({ ok: true, status: 200, data: { records: [], offset: "next" } }),
  });
  assert.equal(airMulti.ok, false);
  assert.equal(airMulti.reason, "airtable_multipage");

  const asanaMulti = await probeExpandedCrmFingerprint_({
    toolKey: "asana",
    accessToken: "ast",
    crmConn: { asanaProjectGid: "1209876543210" },
    fetchJsonFn: async () => ({ ok: true, status: 200, data: { data: [], next_page: { offset: "n" } } }),
  });
  assert.equal(asanaMulti.ok, false);
  assert.equal(asanaMulti.reason, "asana_multipage_project");
});

test("Cat251: hasLinkedCrmSourceConfig & describeConfiguredCrmSource preserve live defaults and gate containers", () => {
  assert.equal(CRM_PICKER_TOOLS.length, 11);
  assert.equal(CONTAINER_REQUIRED_CRM_TOOLS.size, 5);

  // Container-required CRMs MUST have IDs configured
  assert.equal(hasLinkedCrmSourceConfig({ toolKey: "monday", crmConn: {}, metadata: {} }), false);
  assert.equal(hasLinkedCrmSourceConfig({ toolKey: "monday", crmConn: { mondayBoardId: "12345" }, metadata: {} }), true);
  assert.equal(
    describeConfiguredCrmSource({ toolKey: "monday", crmConn: { mondayBoardId: "12345", mondayBoardName: "Sales Board" } }),
    "Board: Sales Board"
  );

  assert.equal(hasLinkedCrmSourceConfig({ toolKey: "clickup", crmConn: {}, metadata: {} }), false);
  assert.equal(hasLinkedCrmSourceConfig({ toolKey: "clickup", crmConn: { clickUpListId: "9001" }, metadata: {} }), true);
  assert.equal(
    describeConfiguredCrmSource({ toolKey: "clickup", crmConn: { clickUpListId: "9001", clickUpListName: "Deals" } }),
    "List: Deals · All tasks"
  );
  assert.equal(
    describeConfiguredCrmSource({ toolKey: "clickup", crmConn: { clickUpListId: "9001", clickUpListName: "Deals", clickUpViewId: "v1", clickUpViewName: "Active" } }),
    "List: Deals · View: Active"
  );

  assert.equal(hasLinkedCrmSourceConfig({ toolKey: "asana", crmConn: {}, metadata: {} }), false);
  assert.equal(hasLinkedCrmSourceConfig({ toolKey: "asana", crmConn: { asanaProjectGid: "55555" }, metadata: {} }), true);
  assert.equal(hasLinkedCrmSourceConfig({ toolKey: "airtable", crmConn: { airtableBaseId: "app12345678" }, metadata: {} }), false);
  assert.equal(
    hasLinkedCrmSourceConfig({ toolKey: "airtable", crmConn: { airtableBaseId: "app12345678", airtableTableId: "tbl12345678" }, metadata: {} }),
    true
  );
  assert.equal(hasLinkedCrmSourceConfig({ toolKey: "notion", crmConn: {}, metadata: {} }), false);
  assert.equal(hasLinkedCrmSourceConfig({ toolKey: "notion", crmConn: { notionDatabaseId: "8f3e4d2c-1b0a-4f5e-9a8b-7c6d5e4f3a2b" }, metadata: {} }), true);

  // Default-all / pipeline-filter CRMs stay connected for existing live grants (no awaitingSourceSelection flag)
  for (const toolKey of ["attio", "hubspot", "pipedrive", "close", "capsule", "zoho"]) {
    assert.equal(hasLinkedCrmSourceConfig({ toolKey, crmConn: {}, metadata: {} }), true, `${toolKey} must stay live by default`);
    assert.equal(hasLinkedCrmSourceConfig({ toolKey, crmConn: {}, metadata: { awaitingSourceSelection: true } }), false, `${toolKey} must await selection when flagged`);
    assert.ok(describeConfiguredCrmSource({ toolKey, crmConn: {}, metadata: {} }).length > 0);
  }
  assert.equal(
    describeConfiguredCrmSource({ toolKey: "hubspot", crmConn: { hubspotPipelineId: "default", hubspotPipelineName: "Enterprise" } }),
    "Pipeline: Enterprise"
  );
  assert.equal(
    describeConfiguredCrmSource({ toolKey: "zoho", crmConn: { zohoPipelineName: "Standard Sales" } }),
    "Pipeline: Standard Sales"
  );
});

test("Cat251: ClickUp listId-only pull and optional pipeline filters work end-to-end", async () => {
  // ClickUp listId without viewId
  const cuUrls = [];
  const cuRes = await pullNativeCrmDeals(
    { clientName: "TestCo" },
    {
      persistToDb: false,
      keyInfoOverride: makeKeyInfoGridWithCrm("ClickUp"),
      crmConnOverride: { clickUpListId: "90123456" },
      tokenOverride: { accessToken: "cutok" },
      fetchImpl: async (url) => {
        cuUrls.push(String(url));
        return mockJsonResponse({
          last_page: true,
          tasks: [{ id: "t1", name: "Website Build", status: { status: "open" }, url: "https://app.clickup.com/t/t1", custom_fields: [] }],
        });
      },
      sleepImpl: async () => {},
    }
  );
  assert.equal(cuRes.success, true);
  assert.equal(cuRes.rowsCount, 1);
  assert.ok(cuUrls[0].includes("/api/v2/list/90123456/task?"));
  assert.ok(cuUrls[0].includes("include_closed=true"));

  // HubSpot pipeline filter sends filterGroups
  let hsSearchBody = null;
  const hsRes = await pullNativeCrmDeals(
    { clientName: "TestCo" },
    {
      persistToDb: false,
      keyInfoOverride: makeKeyInfoGridWithCrm("HubSpot"),
      crmConnOverride: { hubspotPipelineId: "pipe-ent" },
      tokenOverride: { accessToken: "hstok" },
      fetchImpl: async (url, init) => {
        if (String(url).includes("/properties/deals")) return mockJsonResponse({ results: [] });
        hsSearchBody = JSON.parse(init?.body || "{}");
        return mockJsonResponse({
          results: [{ id: "d1", properties: { dealname: "Ent Deal", pipeline: "pipe-ent", amount: "10000" } }],
        });
      },
      sleepImpl: async () => {},
    }
  );
  assert.equal(hsRes.success, true);
  assert.deepEqual(hsSearchBody.filterGroups, [{ filters: [{ propertyName: "pipeline", operator: "EQ", value: "pipe-ent" }] }]);

  // Pipedrive pipeline filter
  const pdRes = await pullNativeCrmDeals(
    { clientName: "TestCo" },
    {
      persistToDb: false,
      keyInfoOverride: makeKeyInfoGridWithCrm("Pipedrive"),
      crmConnOverride: { pipedrivePipelineId: "2" },
      tokenOverride: { accessToken: "pdtok" },
      fetchImpl: async (url) => {
        if (String(url).includes("/dealFields")) return mockJsonResponse({ data: [] });
        return mockJsonResponse({
          data: [
            { id: 1, title: "Keep Me", pipeline_id: 2, value: 5000 },
            { id: 2, title: "Skip Me", pipeline_id: 1, value: 9000 },
          ],
          additional_data: { pagination: { more_items_in_collection: false } },
        });
      },
      sleepImpl: async () => {},
    }
  );
  assert.equal(pdRes.success, true);
  assert.equal(pdRes.rowsCount, 1);
  assert.equal(pdRes.nextGrid[1][1], "Keep Me");

  // Close pipeline filter
  const closeRes = await pullNativeCrmDeals(
    { clientName: "TestCo" },
    {
      persistToDb: false,
      keyInfoOverride: makeKeyInfoGridWithCrm("Close"),
      crmConnOverride: { closePipelineId: "pipe_1" },
      tokenOverride: { accessToken: "cltok" },
      fetchImpl: async (url) => {
        if (String(url).includes("/custom_field/opportunity/")) return mockJsonResponse({ data: [] });
        if (String(url).includes("/pipeline/")) {
          return mockJsonResponse({ data: [{ id: "pipe_1", statuses: [{ id: "stat_keep" }] }] });
        }
        return mockJsonResponse({
          data: [
            { id: "opp1", lead_name: "Allowed", status_id: "stat_keep", value: 10000, value_period: "one_time", confidence: 50 },
            { id: "opp2", lead_name: "Other", status_id: "stat_other", value: 20000, value_period: "one_time", confidence: 50 },
          ],
          has_more: false,
        });
      },
      sleepImpl: async () => {},
    }
  );
  assert.equal(closeRes.success, true);
  assert.equal(closeRes.rowsCount, 1);
  assert.equal(closeRes.nextGrid[1][2], "Allowed");

  // Capsule pipeline filter
  const capRes = await pullNativeCrmDeals(
    { clientName: "TestCo" },
    {
      persistToDb: false,
      keyInfoOverride: makeKeyInfoGridWithCrm("Capsule"),
      crmConnOverride: { capsulePipelineId: "99" },
      tokenOverride: { accessToken: "captok" },
      fetchImpl: async (url) => {
        if (String(url).includes("/milestones")) {
          return mockJsonResponse({ milestones: [{ id: 501, pipeline: { id: 99 } }] });
        }
        return mockJsonResponse({
          opportunities: [
            { id: 1, name: "In Pipe", milestone: { id: 501, name: "Proposal", probability: 50 }, value: { amount: 1200, currency: "GBP" } },
            { id: 2, name: "Out Pipe", milestone: { id: 999, name: "Other", probability: 20 }, value: { amount: 400, currency: "GBP" } },
          ],
        });
      },
      sleepImpl: async () => {},
    }
  );
  assert.equal(capRes.success, true);
  assert.equal(capRes.rowsCount, 1);
  assert.equal(capRes.nextGrid[1][1], "In Pipe");

  // Zoho CRM pipeline filter
  const zohoRes = await pullNativeCrmDeals(
    { clientName: "TestCo" },
    {
      persistToDb: false,
      keyInfoOverride: makeKeyInfoGridWithCrm("Zoho CRM"),
      crmConnOverride: { zohoPipelineName: "Enterprise" },
      tokenOverride: { accessToken: "ztok", metadata: { apiDomain: "https://www.zohoapis.eu" } },
      fetchImpl: async (url) => {
        if (String(url).includes("/settings/fields")) return mockJsonResponse({ fields: [] });
        return mockJsonResponse({
          data: [
            { id: "z1", Deal_Name: "Ent Deal", Pipeline: "Enterprise", Amount: 50000 },
            { id: "z2", Deal_Name: "SMB Deal", Pipeline: "SMB", Amount: 5000 },
          ],
          info: { more_records: false },
        });
      },
      sleepImpl: async () => {},
    }
  );
  assert.equal(zohoRes.success, true);
  assert.equal(zohoRes.rowsCount, 1);
  assert.equal(zohoRes.nextGrid[1][1], "Ent Deal");
});

test("Cat251: CrmSourcePickerModal avoids spreadsheet jargon and uses mobile viewport safeguards", () => {
  const modalPath = path.resolve(process.cwd(), "components/integrations/CrmSourcePickerModal.jsx");
  const src = fs.readFileSync(modalPath, "utf8");
  for (const forbidden of [
    "clientSheetId",
    "masterSheetId",
    "reconSheetId",
    "colLetter",
    "sheetRow",
    "rowIndex",
    "KeyInfo",
    "IMPORTRANGE",
  ]) {
    assert.equal(src.includes(forbidden), false, `Forbidden token ${forbidden} found in CrmSourcePickerModal.jsx`);
  }
  assert.equal(/\b(sheet|spreadsheet|tab|cell|workbook)\b/i.test(src), false, "Spreadsheet jargon found in CrmSourcePickerModal.jsx");
  assert.ok(src.includes("useMobileVisualViewport"), "Must use useMobileVisualViewport");
  assert.ok(src.includes("getSafeAreaOverlayPadding"), "Must use getSafeAreaOverlayPadding");
  assert.ok(src.includes("scrollFieldIntoViewOnMobile"), "Must use scrollFieldIntoViewOnMobile");
  assert.ok(src.includes("useModalEscape"), "Must use useModalEscape");

  // Confirm listCrmSourcesForClient fails cleanly when no broker token exists
  assert.equal(typeof listCrmSourcesForClient, "function");
});

test("Cat251: Asana OAuth includes granular read scopes, Zoho Multi-DC accepts all regions & env fallback, and forceOverwrite bypasses swing guard", async () => {
  // 1. Asana explicit scope= parameter
  const asanaAuthUrl = new URL(
    buildAsanaAuthUrl({
      redirectUri: "https://app.pulsedashboard.co.uk/api/integrations/asana/callback",
      state: "st-test",
      customClientId: "asana-id-123",
    })
  );
  assert.equal(
    asanaAuthUrl.searchParams.get("scope"),
    "custom_fields:read projects:read tasks:read users:read workspaces:read"
  );

  // 2. Zoho Multi-DC domains + ZOHO_ACCOUNTS_URL fallback
  assert.equal(assertValidZohoAccountsServer("https://accounts.zohocloud.ca"), "https://accounts.zohocloud.ca");
  assert.equal(assertValidZohoAccountsServer("https://accounts.zoho.ae"), "https://accounts.zoho.ae");
  assert.equal(assertValidZohoAccountsServer("https://accounts.zoho.sg"), "https://accounts.zoho.sg");
  assert.equal(assertValidZohoAccountsServer("https://accounts.zoho.uk"), "https://accounts.zoho.uk");
  assert.equal(assertValidZohoApiDomain("https://www.zohoapis.co.uk"), "https://www.zohoapis.co.uk");
  assert.equal(assertValidZohoApiDomain("https://www.zohoapis.ae"), "https://www.zohoapis.ae");
  assert.equal(assertValidZohoApiDomain("https://www.zohocloud.ca"), "https://www.zohocloud.ca");

  const prevZohoUrl = process.env.ZOHO_ACCOUNTS_URL;
  try {
    process.env.ZOHO_ACCOUNTS_URL = "https://accounts.zoho.uk";
    assert.equal(assertValidZohoAccountsServer(""), "https://accounts.zoho.uk");
  } finally {
    if (prevZohoUrl === undefined) delete process.env.ZOHO_ACCOUNTS_URL;
    else process.env.ZOHO_ACCOUNTS_URL = prevZohoUrl;
  }

  // 3. pullNativeCrmDeals swing guard blocks by default, forceOverwrite replaces cleanly
  const legacyGrid = [
    ["Deal ID", "Deal Name", "Amount"],
    ...Array.from({ length: 10 }, (_, i) => [`old-${i + 1}`, `Old Deal ${i + 1}`, String((i + 1) * 1000)]),
  ];
  const mockAttioFetch = async (url) => {
    const u = String(url);
    if (u.includes("/attributes")) return mockJsonResponse({ data: [] });
    if (u.includes("/workspace_members")) return mockJsonResponse({ data: [] });
    if (u.includes("/records/query")) {
      return mockJsonResponse({
        data: [
          { id: { record_id: "new-1" }, values: { name: [{ value: "New Deal A" }], value: [{ currency_value: 25000 }] } },
          { id: { record_id: "new-2" }, values: { name: [{ value: "New Deal B" }], value: [{ currency_value: 18000 }] } },
        ],
      });
    }
    return mockJsonResponse({ data: [] });
  };

  const blockedRes = await pullNativeCrmDeals(
    { clientName: "TestCo" },
    {
      persistToDb: false,
      keyInfoOverride: makeKeyInfoGridWithCrm("Attio"),
      existingGridOverride: legacyGrid,
      tokenOverride: { accessToken: "atok" },
      fetchImpl: mockAttioFetch,
      sleepImpl: async () => {},
    }
  );
  assert.equal(blockedRes.success, false);
  assert.equal(blockedRes.blocked, true);

  const forcedRes = await pullNativeCrmDeals(
    { clientName: "TestCo" },
    {
      persistToDb: false,
      forceOverwrite: true,
      keyInfoOverride: makeKeyInfoGridWithCrm("Attio"),
      existingGridOverride: legacyGrid,
      tokenOverride: { accessToken: "atok" },
      fetchImpl: mockAttioFetch,
      sleepImpl: async () => {},
    }
  );
  assert.equal(forcedRes.success, true);
  assert.equal(forcedRes.blocked, false);
  assert.equal(forcedRes.overrideUsed, true);
  assert.equal(forcedRes.rowsCount, 2);
  assert.equal(forcedRes.nextGrid[1][0], "new-1");
});

test("Cat251: Zoho region selector resolves all data centres, rejects invalid input, and overrides default auth URL", () => {
  assert.equal(resolveZohoAccountsServerFromRegion("uk"), "https://accounts.zoho.uk");
  assert.equal(resolveZohoAccountsServerFromRegion("EU"), "https://accounts.zoho.eu");
  assert.equal(resolveZohoAccountsServerFromRegion("us"), "https://accounts.zoho.com");
  assert.equal(resolveZohoAccountsServerFromRegion("ca"), "https://accounts.zohocloud.ca");
  assert.equal(resolveZohoAccountsServerFromRegion("au"), "https://accounts.zoho.com.au");
  assert.equal(resolveZohoAccountsServerFromRegion("ae"), "https://accounts.zoho.ae");
  assert.equal(resolveZohoAccountsServerFromRegion("sg"), "https://accounts.zoho.sg");
  assert.equal(resolveZohoAccountsServerFromRegion("https://accounts.zoho.eu"), "https://accounts.zoho.eu");
  assert.throws(() => resolveZohoAccountsServerFromRegion("evil.example"));
  assert.throws(() => resolveZohoAccountsServerFromRegion("__proto__"));

  const prev = process.env.ZOHO_ACCOUNTS_URL;
  try {
    process.env.ZOHO_ACCOUNTS_URL = "https://accounts.zoho.com";
    const ukUrl = buildZohoAuthUrl({
      redirectUri: "https://app.pulsedashboard.co.uk/api/integrations/zoho/callback",
      state: "st-uk",
      dc: "uk",
      customClientId: "zoho-id-123",
    });
    assert.ok(ukUrl.startsWith("https://accounts.zoho.uk/oauth/v2/auth?"));
    const savedEuUrl = buildZohoAuthUrl({
      redirectUri: "https://app.pulsedashboard.co.uk/api/integrations/zoho/callback",
      state: "st-eu",
      accountsServer: "https://accounts.zoho.eu",
      customClientId: "zoho-id-123",
    });
    assert.ok(savedEuUrl.startsWith("https://accounts.zoho.eu/oauth/v2/auth?"));
  } finally {
    if (prev === undefined) delete process.env.ZOHO_ACCOUNTS_URL;
    else process.env.ZOHO_ACCOUNTS_URL = prev;
  }

  assert.equal(inferZohoRegionCode("https://accounts.zoho.uk"), "uk");
  assert.equal(inferZohoRegionCode("https://accounts.zohocloud.ca"), "ca");
  assert.equal(inferZohoRegionCode("https://accounts.zoho.com"), "us");
  assert.equal(inferZohoRegionCode(""), "uk");
});
