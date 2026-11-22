import test from "node:test";
import assert from "node:assert/strict";
import { DatabaseSync } from "node:sqlite";
import { readFileSync } from "node:fs";
import vm from "node:vm";
import worker, { agentInfo, cleanPath, cleanUrl, initialPdfRequest, optedOut, reportDates } from "../src/worker.mjs";
import startAnalytics from "../src/client.mjs";

const ORIGIN = "https://www.andrewcwmyers.com";
const SECRET = "test-only-token-not-a-production-secret";

function database(includeHistoryIndex = true) {
  const db = new DatabaseSync(":memory:");
  db.exec(readFileSync(new URL("../schema.sql", import.meta.url), "utf8"));
  db.exec(readFileSync(new URL("../migrations/0001_pdf_visitors.sql", import.meta.url), "utf8"));
  db.exec(readFileSync(new URL("../migrations/0002_referrer_status.sql", import.meta.url), "utf8"));
  db.exec(readFileSync(new URL("../migrations/0003_personal_activity.sql", import.meta.url), "utf8"));
  db.exec(readFileSync(new URL("../migrations/0004_county_geography.sql", import.meta.url), "utf8"));
  db.exec(readFileSync(new URL("../migrations/0005_ip_address.sql", import.meta.url), "utf8"));
  db.exec(readFileSync(new URL("../migrations/0006_city.sql", import.meta.url), "utf8"));
  db.exec(readFileSync(new URL("../migrations/0007_pdf_duplicates.sql", import.meta.url), "utf8"));
  db.exec(readFileSync(new URL("../migrations/0008_client_metadata.sql", import.meta.url), "utf8"));
  if (includeHistoryIndex) db.exec(readFileSync(new URL("../migrations/0009_user_history_index.sql", import.meta.url), "utf8"));
  db.exec(readFileSync(new URL("../migrations/0010_headline_summaries.sql", import.meta.url), "utf8"));
  db.exec(readFileSync(new URL("../migrations/0011_reading_sessions.sql", import.meta.url), "utf8"));
  db.exec(readFileSync(new URL("../migrations/0014_homepage_attention.sql", import.meta.url), "utf8"));
  db.exec(readFileSync(new URL("../migrations/0015_pdf_attention.sql", import.meta.url), "utf8"));
  db.exec(readFileSync(new URL("../migrations/0016_recaptcha_scores.sql", import.meta.url), "utf8"));
  db.exec(readFileSync(new URL("../migrations/0017_inbound_details.sql", import.meta.url), "utf8"));
  db.exec(readFileSync(new URL("../migrations/0018_visit_details.sql", import.meta.url), "utf8"));
  db.exec(readFileSync(new URL("../migrations/0022_activity_rollups.sql", import.meta.url), "utf8"));
  db.exec(readFileSync(new URL("../migrations/0023_report_indexes.sql", import.meta.url), "utf8"));
  db.exec(readFileSync(new URL("../migrations/0024_reference_downloads.sql", import.meta.url), "utf8"));
  const prepare = (sql) => { assert.ok((sql.match(/UNION ALL/g) || []).length < 5, "D1 compound SELECT limit"); return ({ bind: (...params) => ({
    run: async () => db.prepare(sql).run(...params),
    all: async () => ({ results: db.prepare(sql).all(...params) }),
  }) }); };
  return { db, DB: { prepare, batch: (queries) => Promise.all(queries.map(q => q.all())) } };
}

function context() {
  const pending = [];
  return { waitUntil: promise => pending.push(promise), finish: () => Promise.all(pending) };
}

function request(path, init) { return new Request(ORIGIN + path, init); }

test("expanded inbound attribution saves browser and raw PDF sources in existing event rows", async () => {
  const { DB, db } = database(), ctx = context();
  const referrerUrl = "https://example.com/research?q=earmarks&email=private%40example.com#secret";
  const landingUrl = ORIGIN + "/?utm_source=newsletter&utm_content=paper&utm_term=spending&gclid=123&token=secret";
  const body = { id: crypto.randomUUID(), kind: "page_view", path: "/", referrer: "https://example.com",
    source: "newsletter", inbound: { referrerUrl, landingUrl, via: "forged" } };
  const headers = { Origin: ORIGIN, Cookie: "__Host-acw_vid=" + "a".repeat(32) };
  assert.equal((await worker.fetch(request("/__analytics/event", { method: "POST", headers, body: JSON.stringify(body) }), { DB }, ctx)).status, 204);
  await worker.fetch(request("/paper.pdf?utm_content=direct&msclkid=abc&token=secret", { headers: { ...headers, Referer: referrerUrl } }),
    { DB, ORIGIN: { fetch: async () => new Response("%PDF", { headers: { "Content-Type": "application/pdf" } }) } }, ctx);
  await ctx.finish();
  const rows = db.prepare("SELECT * FROM events ORDER BY rowid").all();
  assert.equal(rows.length, 2);
  assert.equal(rows[0].referrer, "example.com");
  assert.deepEqual(JSON.parse(rows[0].inbound_details), { referrerUrl: "https://example.com/research?q=earmarks",
    landingUrl: ORIGIN + "/?utm_source=newsletter&utm_content=paper&utm_term=spending&gclid=123", via: "browser" });
  assert.deepEqual(JSON.parse(rows[1].inbound_details), { referrerUrl: "https://example.com/research?q=earmarks",
    landingUrl: ORIGIN + "/paper.pdf?utm_content=direct&msclkid=abc", via: "request" });
  const date = new Date().toLocaleDateString("en-CA", { timeZone: "America/Los_Angeles" });
  const response = await worker.fetch(request(`/__analytics/report?view=users&user=${rows[0].visitor_hash.slice(0, 24)}&start=${date}&end=${date}`,
    { headers: { Authorization: `Bearer ${SECRET}` } }), { DB, READ_TOKEN: SECRET }, context());
  assert.equal(response.status, 200);
  const history = await response.json();
  assert.ok(history.rows.some(row => row.inbound?.via === "browser"));
  assert.ok(history.rows.every(row => !("inbound_details" in row)));
  assert.ok(!JSON.stringify(history).includes("token=secret"));
});

test("county collection trusts only edge metadata and never stores coordinates or submitted geography", async () => {
  const { DB, db } = database(), ctx = context();
  const req = request("/__analytics/event", { method: "POST", headers: { Origin: ORIGIN }, body: JSON.stringify({ id: crypto.randomUUID(), kind: "page_view", path: "/", county: "Forged county", latitude: 0 }) });
  Object.defineProperty(req, "cf", { value: { country: "US", regionCode: "CA", city: "Stanford", latitude: "37.4275", longitude: "-122.1697" } });
  assert.equal((await worker.fetch(req, { DB }, ctx)).status, 204);
  await ctx.finish();
  const row = db.prepare("SELECT * FROM events").get();
  assert.equal(row.county, "Santa Clara County");
  assert.equal(row.county_fips, "06085");
  assert.equal(row.city, "Stanford");
  assert.equal("latitude" in row || "longitude" in row || "ip" in row, false);
  assert.equal(JSON.stringify(row).includes("37.4275"), false);
});

test("page and PDF events save edge IPs, never submitted JSON or forwarded headers", async () => {
  const { DB, db } = database(), ctx = context();
  const headers = { Origin: ORIGIN, "CF-Connecting-IP": "203.0.113.5", "X-Forwarded-For": "198.51.100.2" };
  const body = JSON.stringify({ id: crypto.randomUUID(), kind: "page_view", path: "/", ip_address: "198.51.100.3" });
  await worker.fetch(request("/__analytics/event", { method: "POST", headers, body }), { DB }, ctx);
  await worker.fetch(request("/paper.pdf", { headers }), { DB, ORIGIN: { fetch: async () => new Response("%PDF", { headers: { "Content-Type": "application/pdf" } }) } }, ctx);
  await ctx.finish();
  assert.deepEqual(db.prepare("SELECT ip_address FROM events").all().map(r => r.ip_address), ["203.0.113.5", "203.0.113.5"]);
  for (const privacy of [{ DNT: "1" }, { "Sec-GPC": "1" }, { Cookie: "__Host-acw_ignore=1" }]) {
    await worker.fetch(request("/__analytics/event", { method: "POST", headers: { ...headers, ...privacy }, body }), { DB }, ctx);
  }
  await ctx.finish();
  assert.equal(db.prepare("SELECT COUNT(*) AS n FROM events").get().n, 2);
});

test("cities come only from bounded edge metadata, including international city names", async () => {
  const { DB, db } = database(), ctx = context();
  const req = request("/__analytics/event", { method: "POST", headers: { Origin: ORIGIN }, body: JSON.stringify({ id: crypto.randomUUID(), kind: "page_view", path: "/", city: "Forged" }) });
  Object.defineProperty(req, "cf", { value: { country: "CA", regionCode: "QC", city: "  Montr\u00e9al\n\u0000 " } });
  await worker.fetch(req, { DB }, ctx); await ctx.finish();
  assert.equal(db.prepare("SELECT city FROM events").get().city, "Montr\u00e9al");
});

test("OS families come from user agents and bot scores are no longer saved", async () => {
  for (const [ua, os] of [["iPhone Mac OS X", "iOS"], ["iPad", "iOS"], ["Android Linux", "Android"], ["CrOS Linux", "ChromeOS"], ["Windows NT 10.0", "Windows"], ["Macintosh", "macOS"], ["Linux", "Linux"], ["unknown", ""]]) {
    assert.equal(agentInfo(ua).os, os);
  }
  const { DB, db } = database(), ctx = context();
  for (const score of [1, 99, undefined, 0, 100, "50", 2.5]) {
    const req = request("/__analytics/event", { method: "POST", headers: { Origin: ORIGIN, "User-Agent": "iPhone Safari/600" }, body: JSON.stringify({ id: crypto.randomUUID(), kind: "page_view", path: "/", os: "Forged", bot_score: 88 }) });
    Object.defineProperty(req, "cf", { value: { botManagement: { score } } });
    await worker.fetch(req, { DB }, ctx);
  }
  await ctx.finish();
  const rows = db.prepare("SELECT os, bot_score FROM events ORDER BY rowid").all();
  assert.ok(rows.every(row => row.os === "iOS"));
  assert.deepEqual(rows.map(row => row.bot_score), Array(7).fill(null));
});

test("public redirects preserve the URL and private reports stay on the Worker", async () => {
  const env = { ORIGIN: { fetch() { assert.fail("redirects and private endpoints must not call GitHub Pages"); } } };
  const apex = await worker.fetch(new Request("https://andrewcwmyers.com/images?a=1"), env, context());
  assert.equal(apex.status, 308);
  assert.equal(apex.headers.get("Location"), `${ORIGIN}/images?a=1`);
  const insecure = await worker.fetch(new Request("http://www.andrewcwmyers.com/"), env, context());
  assert.equal(insecure.headers.get("Location"), `${ORIGIN}/`);
  for (const host of [ORIGIN, "https://andrewcwmyers.com"]) {
    assert.equal((await worker.fetch(new Request(`${host}/__analytics/report`), env, context())).status, 401);
  }
});

test("privacy normalization discards credentials, fragments and query strings", () => {
  assert.equal(cleanUrl("https://www.wsj.com/news?email=private@example.com#top"), "https://www.wsj.com/news");
  assert.equal(cleanUrl("https://user:password@example.com"), "");
  assert.equal(cleanUrl("javascript:alert(1)"), "");
  assert.equal(cleanPath("//example.com"), null);
  assert.equal(cleanPath("/paper.pdf?token=secret"), "/paper.pdf");
  assert.equal(optedOut(request("/", { headers: { "Sec-GPC": "1" } })), true);
});

test("PDF byte-range handling excludes chunks, HEADs and errors", () => {
  assert.equal(initialPdfRequest(request("/paper.pdf"), new Response("PDF")), true);
  assert.equal(initialPdfRequest(request("/paper.pdf", { headers: { Range: "bytes=0-100" } }), new Response("PDF", { status: 206 })), true);
  assert.equal(initialPdfRequest(request("/paper.pdf", { headers: { Range: "bytes=100-200" } }), new Response("PDF", { status: 206 })), false);
  assert.equal(initialPdfRequest(request("/paper.pdf", { method: "HEAD" }), new Response()), false);
  assert.equal(initialPdfRequest(request("/paper.pdf"), new Response(null, { status: 404 })), false);
});

test("date validation prevents unbounded and malformed queries", () => {
  assert.equal(reportDates(new URL(ORIGIN + "?start=2026-02-30&end=2026-03-01")), null);
  assert.equal(reportDates(new URL(ORIGIN + "?start=2020-01-01&end=2026-01-01")), null);
  assert.equal(reportDates(new URL(ORIGIN + "?start=2026-03-02&end=2026-03-01")), null);
  assert.equal(reportDates(new URL(ORIGIN + "?start=2026-03-01&end=2026-03-01")).until - Date.parse("2026-03-01T08:00:00Z") / 1000, 86400);
});

test("Pacific date filters and daily totals share local midnight boundaries", async () => {
  const { db, DB } = database();
  const times = ["2026-09-16T06:59:59Z", "2026-09-16T07:00:00Z", "2026-09-17T06:59:59Z", "2026-09-17T07:00:00Z"];
  for (const time of times) db.prepare("INSERT INTO events(id,occurred_at,kind,path,visitor_hash) VALUES(?,?,'page_view','/',?)").run(time, Date.parse(time) / 1000, "a".repeat(64));
  const env = { DB, READ_TOKEN: SECRET }, headers = { Authorization: `Bearer ${SECRET}` };
  const response = await worker.fetch(request("/__analytics/report?start=2026-09-16&end=2026-09-16", { headers }), env, context());
  const report = await response.json();
  assert.equal(report.timeZone, "America/Los_Angeles");
  assert.equal(report.totals[0].count, 2);
  assert.deepEqual(report.daily, [{ day: "2026-09-16", kind: "page_view", count: 2 }]);
  for (const page of ["", "/"]) {
    const daily = await (await worker.fetch(request(`/__analytics/report?view=daily&start=2026-09-16&end=2026-09-16&page=${encodeURIComponent(page)}`, { headers }), env, context())).json();
    assert.deepEqual(daily.daily, report.daily);
    assert.deepEqual(daily.dailyByPage, [{ day: "2026-09-16", kind: "page_view", name: "/", count: 2 }]);
    assert.equal(daily.queryUsage.queryCount, 1);
    assert.equal(daily.items, undefined);
    assert.equal(daily.totals, undefined);
  }
  const history = await (await worker.fetch(request(`/__analytics/report?view=users&user=${"a".repeat(24)}&start=2026-09-16&end=2026-09-16`, { headers }), env, context())).json();
  assert.deepEqual(history.rows.map(row => row.time), times.slice(1, 3).reverse().map(time => Date.parse(time) / 1000));
});

test("read API is fail-closed and never exposes an arbitrary SQL endpoint", async () => {
  const { DB } = database();
  for (const token of [undefined, "", "wrong"]) {
    const response = await worker.fetch(request("/__analytics/report", { headers: token ? { Authorization: `Bearer ${token}` } : {} }), { DB, READ_TOKEN: SECRET }, context());
    assert.equal(response.status, 401);
  }
  assert.equal((await worker.fetch(request("/__analytics/sql"), { DB }, context())).status, 404);
  assert.equal((await worker.fetch(new Request("https://alternate.workers.dev/__analytics/report"), { DB }, context())).status, 404);
});

test("browser events require same-origin requests, bounds, recognized kinds and event IDs", async () => {
  const { DB, db } = database();
  const valid = { id: crypto.randomUUID(), kind: "outbound_click", path: "/", target: "https://www.wsj.com/article?secret=x" };
  const post = (body, headers = { Origin: ORIGIN }) => request("/__analytics/event", { method: "POST", headers, body: JSON.stringify(body) });
  assert.equal((await worker.fetch(post(valid, { Origin: "https://evil.example" }), { DB }, context())).status, 403);
  for (const body of [null, {}, { ...valid, kind: "sql" }, { ...valid, path: "x" }, { ...valid, id: "x" }, { ...valid, target: "x" }, { ...valid, extra: "x".repeat(5000) }]) {
    assert.equal((await worker.fetch(post(body), { DB }, context())).status, 400);
  }
  const ctx = context();
  assert.equal((await worker.fetch(post(valid), { DB }, ctx)).status, 204);
  assert.equal((await worker.fetch(post(valid), { DB }, ctx)).status, 204);
  await ctx.finish();
  const rows = db.prepare("SELECT * FROM events").all();
  assert.equal(rows.length, 1);
  assert.equal(rows[0].target, "https://www.wsj.com/article");
  assert.equal("ip" in rows[0], false);
});

test("opt-outs and rate limits do not record browser events", async () => {
  const { DB, db } = database();
  const body = JSON.stringify({ id: crypto.randomUUID(), kind: "page_view", path: "/" });
  assert.equal((await worker.fetch(request("/__analytics/event", { method: "POST", headers: { Origin: ORIGIN, DNT: "1" }, body }), { DB }, context())).status, 204);
  assert.equal((await worker.fetch(request("/__analytics/event", { method: "POST", headers: { Origin: ORIGIN }, body }), { DB, COLLECT_LIMIT: { limit: async () => ({ success: false }) } }, context())).status, 429);
  assert.equal(db.prepare("SELECT COUNT(*) AS n FROM events").get().n, 0);
});

test("PDF payload and headers are unchanged while requests are recorded", async () => {
  const { DB, db } = database();
  const ctx = context();
  const ORIGIN = { fetch: async () => new Response("%PDF-example", { headers: { "Content-Type": "application/pdf", ETag: '"original"', "Accept-Ranges": "bytes" } }) };
  const response = await worker.fetch(request("/paper.pdf?private=secret"), { DB, ORIGIN }, ctx);
  assert.equal(await response.text(), "%PDF-example");
  assert.equal(response.headers.get("ETag"), '"original"');
  await ctx.finish();
  assert.equal(db.prepare("SELECT path FROM events").get().path, "/paper.pdf");
});

test("analytics database failure cannot fail a public PDF request", async () => {
  const ctx = context();
  const DB = { prepare: () => { throw new Error("quota exceeded"); } };
  const ORIGIN = { fetch: async () => new Response("%PDF", { headers: { "Content-Type": "application/pdf" } }) };
  assert.equal((await worker.fetch(request("/paper.pdf"), { DB, ORIGIN }, ctx)).status, 200);
  await ctx.finish();
});

test("reports aggregate real SQL results and exclude classified bots", async () => {
  const { DB, db } = database();
  const now = Math.floor(Date.now() / 1000);
  for (const [kind, path, target, bot] of [["pdf_request", "/paper.pdf", "", 0], ["pdf_request", "/paper.pdf", "", 1], ["pdf_click", "/", "/paper.pdf", 0], ["outbound_click", "/", "https://www.wsj.com/article", 0]]) {
    db.prepare("INSERT INTO events(id,occurred_at,kind,path,target,bot) VALUES(?,?,?,?,?,?)").run(crypto.randomUUID(), now, kind, path, target, bot);
  }
  const response = await worker.fetch(request("/__analytics/report", { headers: { Authorization: `Bearer ${SECRET}` } }), { DB, READ_TOKEN: SECRET }, context());
  assert.equal(response.status, 200);
  const data = await response.json();
  assert.equal(data.pages.find(p => p.kind === "pdf_request").count, 1);
  assert.equal(data.pages.find(p => p.kind === "pdf_click").name, "/paper.pdf");
  assert.equal(data.outbound[0].name, "https://www.wsj.com/article");
  assert.equal(data.totals.find(p => p.bot === 1).count, 1);
});

test("served browser script sends one visible page view and normalizes external/PDF clicks", async () => {
  const listeners = {}, sent = [];
  const document = { visibilityState: "visible", addEventListener: (name, fn) => { listeners[name] = fn; }, removeEventListener: () => {} };
  const navigator = { sendBeacon: (url, body) => { sent.push({ url, body }); return true; } };
  const response = await worker.fetch(request("/__analytics/client.js"), {}, context());
  vm.runInNewContext(await response.text(), { document, navigator, location: new URL(ORIGIN), URL, Blob, crypto });
  listeners.click({ type: "click", target: { closest: () => ({ href: "https://www.wsj.com/article?secret=x#x" }) } });
  listeners.auxclick({ type: "auxclick", button: 1, target: { closest: () => ({ href: ORIGIN + "/paper.pdf" }) } });
  assert.equal(sent.length, 3);
  assert.equal(agentInfo("Googlebot").bot, 1);
  assert.equal(agentInfo("Mozilla/5.0 Chrome/130.0 Safari/537.36").browser, "Chrome");
});

test("lazy report plans preserve full-report values while skipping unopened tabs and details", async () => {
  const { DB, db } = database();
  const now = Math.floor(Date.now() / 1000), host = "b".repeat(64);
  db.prepare("INSERT INTO personal_visitors(visitor_hash) VALUES(?)").run(host);
  for (let i = 0; i < 48; i++) {
    db.prepare(`INSERT INTO events(id, occurred_at, kind, path, target, visitor_hash, bot, country, region, county, county_fips, city, browser, device, os, referrer, referrer_status, duplicate_of)
      VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`).run(String(i), now - (i === 47 ? 400 * 86400 : i),
      ["page_view", "pdf_request", "outbound_click", "pdf_click"][i % 4], ["/", "/paper.pdf", "/index.html"][i % 3], "https://example.com/article", i % 7 === 0 ? "" : i % 5 === 0 ? host : "a".repeat(64),
      i % 11 === 0 ? 1 : 0, "US", i % 2 ? "CA" : "NY", "County", "06085", "City", "Chrome", "Desktop", "macOS", "example.com", "known", i === 1 ? "duplicate" : "");
  }
  const calls = [];
  const measured = { prepare: DB.prepare, batch: async queries => {
    calls.push(queries.length);
    return (await DB.batch(queries)).map(result => ({ ...result, meta: { rows_read: 10, rows_written: 0, duration: 1 } }));
  } };
  const get = async (view, extra = {}) => {
    const params = new URLSearchParams({ view, ...extra });
    const response = await worker.fetch(request(`/__analytics/report?${params}`, { headers: { Authorization: `Bearer ${SECRET}` } }), { DB: measured, READ_TOKEN: SECRET }, context());
    assert.equal(response.status, 200);
    return response.json();
  };
  for (const excludePersonal of ["0", "1"]) {
    const full = await get("all", { excludePersonal });
    assert.equal(calls.at(-1), 20);
    const plans = { summary: ["totals", "personalActivity"], overview: ["items"], daily: ["daily"], papers: ["items"], outbound: ["items"],
      geography: ["countries", "cities"], sources: ["referrers"], devices: ["devices"], states: ["states"], counties: ["counties", "countyViews"], countries: ["countryViews"], cities: ["cityViews"] };
    for (const [view, fields] of Object.entries(plans)) {
      const part = await get(view, { excludePersonal });
      const queryCount = view === "geography" ? 1 : fields.length;
      assert.equal(calls.at(-1), queryCount, view);
      assert.equal(part.queryUsage.queryCount, queryCount + (["summary", "overview", "papers"].includes(view) ? 1 : 0));
      assert.equal(part.queryUsage.rowsRead, ["summary", "overview", "papers"].includes(view) ? null : queryCount * 10);
      assert.equal(part.breakdowns, undefined);
      for (const field of fields) assert.deepEqual(part[field], field === "items" ? full.items.filter(row => row.section === (view === "outbound" ? "outbound" : "main")) : full[field], `${view}:${field}`);
      if (view === "daily") {
        for (const item of full.items.filter(row => row.section === "main")) {
          assert.equal(part.dailyByPage.filter(row => row.name === item.name && ["page_view", "pdf_request"].includes(row.kind)).reduce((sum, row) => sum + row.count, 0), item.count);
          const scoped = await get("daily", { excludePersonal, page: item.name });
          assert.ok(scoped.dailyByPage.every(row => row.name === item.name));
          assert.deepEqual(scoped.dailyByPage, part.dailyByPage.filter(row => row.name === item.name));
          assert.equal(scoped.queryUsage.queryCount, 1);
        }
      }
    }
    for (const item of full.items) {
      const detail = await get("detail", { excludePersonal, section: item.section, name: item.name });
      assert.equal(calls.at(-1), 3);
      assert.deepEqual(detail.items, [item]);
      assert.deepEqual(detail.breakdowns, full.breakdowns.filter(row => row.section === item.section && row.name === item.name));
      assert.equal(detail.countries, undefined);
      assert.equal(detail.totals, undefined);
    }
  }
  const empty = await get("detail", { section: "main", name: "/never-viewed.pdf" });
  assert.deepEqual(empty.items, []); assert.deepEqual(empty.breakdowns, []);
  for (const query of ["view=constructor", "view=unknown", "view=detail", "view=detail&section=wrong&name=x"]) {
    const before = calls.length;
    const response = await worker.fetch(request(`/__analytics/report?${query}`, { headers: { Authorization: `Bearer ${SECRET}` } }), { DB: measured, READ_TOKEN: SECRET }, context());
    assert.equal(response.status, 400); assert.equal(calls.length, before);
  }
});

test("paper details use the canonical page index and scan raw events once per breakdown query", async () => {
  const { DB, db } = database(), now = Math.floor(Date.now() / 1000);
  db.exec(readFileSync(new URL("../migrations/0012_page_filter.sql", import.meta.url), "utf8"));
  for (const [i, path] of ["/", "/index", "/index.html", "/other.pdf"].entries()) {
    db.prepare("INSERT INTO events(id,occurred_at,kind,path,visitor_hash) VALUES(?,?,'page_view',?,?)").run(String(i), now, path, String(i).repeat(64));
  }
  const plans = [];
  const inspected = { ...DB, prepare: sql => ({ bind: (...params) => {
    plans.push({ sql, rows: db.prepare(`EXPLAIN QUERY PLAN ${sql}`).all(...params) });
    return DB.prepare(sql).bind(...params);
  } }) };
  const response = await worker.fetch(request("/__analytics/report?view=detail&section=main&name=%2F", { headers: { Authorization: `Bearer ${SECRET}` } }), { DB: inspected, READ_TOKEN: SECRET }, context());
  assert.equal(response.status, 200);
  const result = await response.json();
  assert.equal(result.items[0].count, 3);
  const activity = plans.filter(plan => plan.sql.startsWith("WITH activity AS"));
  assert.equal(activity.length, 3);
  for (const plan of activity) assert.equal(plan.rows.filter(row => row.detail.includes("SEARCH events USING INDEX events_page_time")).length, 1);
  assert.equal(activity.filter(plan => plan.sql.startsWith("WITH activity AS MATERIALIZED")).length, 2);
});

test("profile index preserves records and is used by both history and IP queries", async () => {
  const { DB, db } = database(false), now = Math.floor(Date.now() / 1000);
  for (let i = 0; i < 100; i++) db.prepare("INSERT INTO events(id,occurred_at,kind,path,visitor_hash) VALUES(?,?,'page_view','/',?)").run(String(i), now - i, i.toString(16).padStart(64, "0"));
  const before = db.prepare("SELECT * FROM events ORDER BY rowid").all();
  db.exec(readFileSync(new URL("../migrations/0009_user_history_index.sql", import.meta.url), "utf8"));
  assert.deepEqual(db.prepare("SELECT * FROM events ORDER BY rowid").all(), before);
  db.exec(readFileSync(new URL("../migrations/0012_page_filter.sql", import.meta.url), "utf8"));
  const plans = [];
  const inspected = { prepare: sql => ({ bind: (...params) => {
    plans.push(db.prepare(`EXPLAIN QUERY PLAN ${sql}`).all(...params));
    return DB.prepare(sql).bind(...params);
  } }) };
  const response = await worker.fetch(request(`/__analytics/report?view=users&user=${"0".repeat(24)}`, { headers: { Authorization: `Bearer ${SECRET}` } }), { DB: inspected, READ_TOKEN: SECRET }, context());
  assert.equal(response.status, 200);
  const value = await response.json();
  assert.equal(value.queryUsage.queryCount, 6);
  assert.equal(plans.length, 6);
  assert.ok(plans.slice(0, 2).every(plan => plan.some(row => row.detail.includes("events_user_history"))));
  assert.ok(plans[2].some(row => row.detail.includes("events_activity_time")));
  assert.ok(plans[2].some(row => row.detail.includes("reading_live")));
});
