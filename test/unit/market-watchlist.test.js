import test from "node:test";
import assert from "node:assert/strict";
import { readWatchlist, saveWatchlist, groupCards, gameItems } from "../../src/services/market-watchlist.js";

const normal = "730-Balkan", foil = normal + " (Foil)";
const card = marketHashName => ({ marketHashName, appid: "753", currencyId: 23 });

test("old watchlists merge matching variants without losing position or crossing games", () => {
  const items = [{ ...card(foil), displayName: "巴尔干 (闪亮)" }, card("753-Sack of Gems"), card(normal), card("123-Balkan"), card("123-Balkan (Foil Trading Card)")];
  const merged = groupCards(items);
  assert.deepEqual(merged.map(x => x.marketHashName), [foil, "753-Sack of Gems", "123-Balkan"]);
  assert.equal(merged[0].other, normal);
  assert.equal(merged[0].displayName, "巴尔干");
  assert.equal(merged[2].other, "123-Balkan (Foil Trading Card)");
});

test("watchlist saves order and periods and refuses to overwrite invalid data", t => {
  let raw = JSON.stringify({ schemaVersion: 1, items: [card(normal), card(foil), card("753-Sack of Gems")] });
  globalThis.GM_getValue = () => raw;
  globalThis.GM_setValue = (key, value) => { assert.equal(key, "stch_market_watchlist"); raw = value; };
  t.after(() => { delete globalThis.GM_getValue; delete globalThis.GM_setValue; });
  const next = readWatchlist().reverse();
  next[0].hours = 0;
  saveWatchlist(next);
  assert.deepEqual(readWatchlist(), next);
  for (const value of ["{", '{"schemaVersion":2,"items":[]}', '[{"appid":730,"marketHashName":"x"}]', '[{}]']) {
    raw = value;
    assert.throws(readWatchlist);
    assert.equal(raw, value);
  }
});

test("one search can list both borders and follows a short page without mixing games", async () => {
  let calls = 0;
  const cards = await gameItems("730", "card", { fetch(url) {
    const [query] = JSON.parse(new URL(url).searchParams.get("qp"));
    assert.deepEqual(query.filters, { Game: ["app_730"], item_class: ["item_class_2"] });
    assert.equal(query.start, calls);
    const name = [normal, foil, "731-Balkan"][calls++];
    return { data: { data: { eResult: 1, start: query.start, total_count: 3, results: [
      { strHash: name, asset_description: { appid: 753, market_hash_name: name, name: "Balkan" } },
    ] } } };
  } });
  assert.deepEqual([...cards.keys()], [normal, foil]);
  await assert.rejects(gameItems("730", "card", { fetch: () => ({ data: { data: { eResult: 1, start: 0, total_count: 3, results: [] } } }) }));
});

test("item search selects the requested class and keeps it when reloading a watchlist", async () => {
  for (const [category, code, hash] of [["emoticon", 4, "730-:csgoa:"], ["background", 3, "730-Guarded"]]) {
    const items = await gameItems("730", category, { fetch(url) {
      const [query] = JSON.parse(new URL(url).searchParams.get("qp"));
      assert.deepEqual(query.filters.item_class, ["item_class_" + code]);
      return { data: { data: { eResult: 1, start: 0, total_count: 1, results: [{
        strHash: hash, asset_description: { appid: 753, market_hash_name: hash, name: "Test", tags: [] },
      }] } } };
    } });
    assert.equal(items.get(hash), "Test");
    const [item] = groupCards([{ marketHashName: hash, category }]);
    assert.equal(groupCards([item])[0].category, category);
    assert.equal(item.other, undefined);
  }
});
