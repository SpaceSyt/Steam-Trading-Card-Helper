import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";

import {
  parseMarketListingWithDepthFromHtml,
  parseMarketListingSnapshotFromHtml,
  parseMarketOrderDepthFromListingHtml,
} from "../../src/parsers/market-listing.js";

const MARKET_HASH_NAME = "753-Sack of Gems";
const fixture = readFileSync(new URL("../fixtures-public/market/listing-ssr-gems.html", import.meta.url), "utf8");
const source = JSON.parse(readFileSync(new URL("../fixtures-public/market/listing-ssr-gems.source.json", import.meta.url), "utf8"));
const queries = JSON.parse(JSON.parse(fixture.match(/>([\s\S]*)<\/script>/)[1]).renderContext.queryData).queries;

function makeHtml(data) {
  const renderContext = { queryData: JSON.stringify({ queries: data }) };
  return `<script nonce="synthetic" id = 'valve-ssr-data' type = 'application/json'>${JSON.stringify({ renderContext })}</script>`;
}

test("public sanitized SSR fixture retains complete buy and sell depth", () => {
  for (const sell of [false, true]) {
    const { snapshot, depth } = parseMarketListingWithDepthFromHtml(fixture, MARKET_HASH_NAME, { sell, includeHistory: false });
    assert.equal(snapshot.displayName, "Sack of Gems");
    assert.equal(snapshot.currency, source.observed.currency);
    assert.equal(snapshot.highestBuyCents, source.observed.highestBuyMinor);
    assert.equal(snapshot.lowestSellCents, source.observed.lowestSellMinor);
    assert.equal(snapshot.noBuyOrders, false);
    const levels = depth[sell ? "sellLevels" : "buyLevels"];
    assert.equal(levels.length, source.observed[sell ? "sellLevels" : "buyLevels"]);
    assert.equal(levels.reduce((sum, level) => sum + level.quantity, 0), source.observed[sell ? "sellCount" : "buyCount"]);
  }
});

test("listing data preserves nested JSON escapes", () => {
  const data = structuredClone(queries);
  const description = data.find(query => query.queryKey[1] === "description").state.data;
  description.name = 'Quoted "card" \\ path\n雪 &quot; <tag> \\"';
  const html = makeHtml(data).replaceAll("<tag>", "\\u003ctag>")
    + '<script>throw new Error("page code must not execute")</script>';
  assert.equal(parseMarketListingSnapshotFromHtml(html, MARKET_HASH_NAME).displayName, description.name);
});

test("missing or malformed envelope and nested query JSON fail closed", () => {
  for (const content of ["{", "null", "[]", "{}", '{"renderContext":null}',
    '{"renderContext":{"queryData":"{"}}',
    '{"renderContext":{"queryData":"null"}}',
    '{"renderContext":{"queryData":"{\\"queries\\":{}}"}}',
  ]) {
    const html = `<script type="application/json" id="valve-ssr-data">${content}</script>`;
    assert.deepEqual(parseMarketListingWithDepthFromHtml(html, MARKET_HASH_NAME), { snapshot: null, depth: null });
  }
  assert.equal(parseMarketListingSnapshotFromHtml(fixture.replace("</script>", ""), MARKET_HASH_NAME), null);
});

test("unrelated JSON or non-data elements are not SSR envelopes", () => {
  for (const html of [
    fixture.replace('id="valve-ssr-data"', 'id="other-data"'),
    fixture.replace('id="valve-ssr-data"', 'data-id="valve-ssr-data"'),
    fixture.replace('type="application/json"', 'type="text/javascript"'),
    fixture.replaceAll("script", "div"),
  ]) {
    assert.deepEqual(parseMarketListingWithDepthFromHtml(html, MARKET_HASH_NAME), { snapshot: null, depth: null });
  }
});

test("listing data requires the matching app and market hash name", () => {
  for (const key of [[], null, ["market", "orderbook", 730, MARKET_HASH_NAME], ["market", "orderbook", 753, "Other"]]) {
    const data = queries.map(query => ({ ...query, queryKey: key }));
    assert.deepEqual(parseMarketListingWithDepthFromHtml(makeHtml(data), MARKET_HASH_NAME), { snapshot: null, depth: null });
  }
});

test("listing depth rejects truncated, contradictory and unordered levels", () => {
  for (const sell of [false, true]) {
    for (const mutation of ["truncated", "odd", "total", "best", "order"]) {
      const data = structuredClone(queries);
      const book = data.find(query => query.queryKey[1] === "orderbook").state.data;
      const levels = book[sell ? "rgCompactSellOrders" : "rgCompactBuyOrders"];
      if (mutation === "truncated") levels.splice(-2);
      if (mutation === "odd") levels.pop();
      if (mutation === "total") book[sell ? "cSellOrders" : "cBuyOrders"]++;
      if (mutation === "best") book[sell ? "amtMinSellOrder" : "amtMaxBuyOrder"]++;
      if (mutation === "order") levels[2] = levels[0];
      assert.equal(parseMarketOrderDepthFromListingHtml(makeHtml(data), MARKET_HASH_NAME, { sell }), null, `${sell}/${mutation}`);
    }
  }
});
