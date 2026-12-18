import assert from "node:assert/strict";
import test from "node:test";
import { createSetPriceLookup } from "../../src/services/badge-prices.js";
import { getCurrencyContextById } from "../../src/services/currency.js";

const wallet = getCurrencyContextById(23);
const badges = ["730", "440"].map(appid => ({ appid, totalInSet: 2, isFoil: false }));

function quote(strHash, price = "¥0.45") {
  return {
    strHash, eCurrency: 23, cSellOrders: 3, strMinSellSubtotal: price,
    asset_description: { appid: 753, market_hash_name: strHash, commodity: true },
  };
}

function page(results, fields = {}) {
  return { data: { data: { eResult: 1, start: 0, total_count: results.length, results, ...fields } } };
}

function search(badges, fetch, concurrency = 4, eligible = () => true) {
  return createSetPriceLookup(badges, wallet, { fetch }, concurrency, eligible);
}

test("one Steam search totals interleaved cards by game and card border in wallet units", async () => {
  for (const isFoil of [false, true]) {
    const calls = [];
    const suffix = isFoil ? " (Foil)" : "";
    const lookup = search(badges.map(b => ({ ...b, isFoil })), (url, options) => {
      calls.push({ url: new URL(url), options });
      return page([
        quote("440-SPY" + (isFoil ? " (Foil Trading Card)" : " (Trading Card)")),
        quote("730-FBI" + suffix, "¥1.02"), quote("440-PYRO" + suffix), quote("730-SWAT" + suffix),
      ]);
    });
    const first = await lookup(0);
    assert.equal(first.total, 147);
    assert.equal(first.cards.get("730-FBI" + suffix), 102);
    assert.equal(first.currencyId, 23);
    assert.equal((await lookup(1)).total, 90);
    assert.equal(calls.length, 1);
    const [{ url, options }] = calls;
    assert.equal(url.pathname, "/market/actions");
    assert.equal(options.headers["x-valve-request-type"], "queryAction");
    assert.equal(url.searchParams.get("q"), "Search");
    const [query] = JSON.parse(url.searchParams.get("qp"));
    assert.deepEqual(query.filters, {
      Game: ["app_730", "app_440"], item_class: ["item_class_2"],
      cardborder: [isFoil ? "cardborder_1" : "cardborder_0"],
    });
    assert.equal(query.price.eCurrency, 23);
    assert.equal(query.count, 100);
  }
});

test("missing, ambiguous or incomplete sets cannot suppress a detailed lookup", async () => {
  const a = quote("730-a");
  const b = quote("730-b");
  for (const bad of [
    [], [a], [a, a], [a, b, quote("730-c")], [a, quote("730-b (Foil)")],
    [a, { ...b, cSellOrders: 0 }], [a, quote("730-b", "$1.00")],
    [a, { ...b, asset_description: a.asset_description }], [a, quote("7300-b")],
    [a, { ...b, asset_description: { ...b.asset_description, appid: 730 } }],
  ]) {
    const lookup = search(badges, () => page([...bad, quote("440-a"), quote("440-b")]));
    assert.equal(await lookup(0), undefined);
    assert.equal((await lookup(1)).total, 90);
  }
});

test("failed, truncated and wrong-currency responses fall back without rejecting the scan", async () => {
  const rows = [quote("730-a"), quote("730-b")];
  for (const fetch of [
    () => page(rows, { total_count: 101 }), () => page(rows, { start: 1 }),
    () => page(rows, { eResult: 2 }), () => page([...rows, { eCurrency: 1 }]),
    () => ({}), () => { throw { status: 429 }; },
  ]) assert.equal(await search(badges, fetch)(0), undefined);
});

test("search windows respect the page size, concurrency and excluded games", async () => {
  const items = Array.from({ length: 31 }, (_, i) => ({ appid: String(i + 1), totalInSet: 10, isFoil: false }));
  const calls = [];
  const lookup = search(items, url => {
    const [query] = JSON.parse(new URL(url).searchParams.get("qp"));
    calls.push(query.filters.Game);
    return page([]);
  }, 2, b => b.appid !== "2");
  await lookup(0);
  assert.deepEqual(calls.map(ids => ids.length), [10, 10]);
  await lookup(20);
  assert.equal(calls.length, 2);
  await lookup(21);
  assert.deepEqual(calls.map(ids => ids.length), [10, 10, 10]);
  assert.deepEqual(calls.flat(), items.filter(b => b.appid !== "2").map(b => "app_" + b.appid));
});

test("a failed search stops further windows, and old search prices expire during long scans", async t => {
  let calls = 0;
  const lookup = search(badges.map(b => ({ ...b, totalInSet: 60 })), () => {
    calls++;
    throw new Error("offline");
  }, 1);
  await lookup(0);
  await lookup(1);
  assert.equal(calls, 1);
  const original = Date.now;
  t.after(() => { Date.now = original; });
  const other = search(badges, () => page([quote("440-a"), quote("440-b")]));
  await other(0);
  Date.now = () => original() + 300000;
  assert.equal(await other(1), undefined);
});

test("regional price prefixes are accepted only for the matching wallet", async () => {
  for (const [id, prefix, expected] of [[1, "US$", 90], [23, "CN¥", 90], [23, "US$", undefined], [1, "CN¥", undefined]]) {
    const rows = ["730-a", "730-b"].map(name => ({ ...quote(name, prefix + "0.45"), eCurrency: id }));
    const lookup = createSetPriceLookup(badges, getCurrencyContextById(id), { fetch: () => page(rows) }, 1, () => true);
    assert.equal((await lookup(0))?.total, expected);
  }
});
