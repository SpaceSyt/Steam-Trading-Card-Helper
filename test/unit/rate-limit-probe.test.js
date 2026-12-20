import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import { runInNewContext } from "node:vm";

const source = readFileSync(new URL("../scripts/rate-limit-probe.user.js", import.meta.url), "utf8");

// Run the userscript without opening Steam or installing a userscript manager.
function probe(fetch) {
  let now = 100000;
  const advance = ms => { now += ms; };
  const api = runInNewContext(source.replace(/\}\)\(\);\s*$/, `
    return { state, resetCounters, prepareProbeData, probeLoop, buildReportData, buildProbeRequest, responseProblem };
  })();`), {
    URL, URLSearchParams, AbortSignal, fetch, GM_addStyle() {}, unsafeWindow: {},
    document: { readyState: "loading", addEventListener() {}, getElementById() {} },
    location: { href: "https://steamcommunity.com/id/test/badges/" }, console: { log() {} },
    Date: class extends Date { static now() { return now; } },
    setTimeout(callback, ms) { setImmediate(() => { advance(ms); callback(); }); },
  });
  async function run(settings) {
    Object.assign(api.state, settings, { running: true });
    api.resetCounters();
    await api.prepareProbeData();
    await api.probeLoop();
    return structuredClone(api.buildReportData());
  }
  return { ...api, run, advance };
}

const history = () => Response.json({ data: { ecurrency: 1, prices: [] } });

test("probe respects a rolling minute across batches and does not catch up after a late start", async () => {
  let count = 0;
  const { run, advance } = probe(() => {
    if (++count === 5) advance(750);
    return history();
  });
  const { configuration, requests, result } = await run({ batchSize: 7, maxRequests: 41 });
  assert.equal(configuration.intervalMs, 200);
  assert.equal(configuration.perMinute, 20);
  assert.equal(result.successfulRequests, 41);
  assert.equal(result.peakRequestsIn60s, 20);
  assert.equal(requests[20].startMs, 60000);
  assert.equal(requests[40].startMs, 120000);
  assert.ok(requests.slice(1).every(r => r.gapMs >= 200));
  assert.ok(requests.slice(20).every((r, i) => r.startMs - requests[i].startMs >= 60000));
});

test("serial mode accounts for response time and supports disabling the minute ceiling", async () => {
  const { run, advance } = probe(() => { advance(80); return history(); });
  const { requests, result } = await run({ scheduleMode: "serial", perMinute: 0, maxRequests: 21 });
  assert.ok(requests.slice(1).every(r => r.gapMs === 280));
  assert.equal(result.peakRequestsIn60s, 21);
  assert.equal(result.maxConcurrency, 1);
});

test("a 429 stops dispatch before an earlier request finishes, including with auto-tuning", async () => {
  let release;
  const first = new Promise(resolve => { release = resolve; });
  let sent = 0;
  const { run } = probe(() => {
    if (++sent === 1) return first;
    setImmediate(() => release(history()));
    return new Response("", { status: 429 });
  });
  const { result } = await run({ autoTune: true });
  assert.equal(sent, 2);
  assert.equal(result.first429Request, 2);
  assert.equal(result.stopReason, "HTTP 429");
  assert.equal(result.completedRequests, 2);
  assert.equal(result.successfulRequests, 1);
  assert.equal(result.maxConcurrency, 2);
});

test("modern market requests use queryAction and only ranged history sends Range", () => {
  const { state, buildProbeRequest } = probe();
  const name = "730-Card + & % (Foil)";
  state.cardPool = [name];
  for (const [target, action] of Object.entries({
    historyRange: "QueryPriceHistory", historyFull: "QueryPriceHistory", orderbook: "Load",
    search: "Search", description: "QueryDescription", recentSales: "QueryRecentSales",
  })) {
    const request = buildProbeRequest(target);
    const url = new URL(request.url);
    assert.equal(url.pathname, target === "orderbook" ? "/market/orderbook" : "/market/actions");
    assert.equal(request.headers["x-valve-request-type"], "queryAction");
    assert.equal(request.headers.Range, target === "historyRange" ? "bytes=0-63,-4096" : undefined);
    assert.equal(url.searchParams.get("q"), action);
    const args = JSON.parse(url.searchParams.get("qp"));
    if (target === "search") assert.deepEqual(args[0].filters.Game, ["app_730", "app_440", "app_570"]);
    else assert.deepEqual(args, target === "recentSales" ? [] : [753, name]);
  }
});

test("invalid market payloads do not count as successful HTTP 200 or 206 responses", async () => {
  const { run, responseProblem } = probe(() => Response.json({ data: { eResult: 8 } }));
  const { result, requests } = await run({ target: "search", maxRequests: 1, batchSize: 1 });
  assert.equal(result.otherResponses, 1);
  assert.equal(result.bestCleanBatchIntervalMs, null);
  assert.equal(requests[0].problem, "eResult=8");
  const request = { target: "historyRange", headers: {} };
  const head = '{"data":{"ecurrency":1,"prices":['.padEnd(64, " ");
  const tail = " ".repeat(4093) + "]}}";
  const text = `Content-Range: bytes 0-63/5000\r\n\r\n${head}\r\nContent-Range: bytes 904-4999/5000\r\n\r\n${tail}`;
  assert.equal(responseProblem(request, { status: 206, text }), undefined);
  assert.ok(responseProblem(request, { status: 206, text: text.slice(0, -1) }));
  assert.ok(responseProblem(request, { status: 200, text: "<html></html>" }));
});
