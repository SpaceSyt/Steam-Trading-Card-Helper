import test, { afterEach } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";

// order-cache imports runtime state; these harmless globals keep that module browser-compatible in Node.
const defaultGMGetValue = () => null;
const defaultGMSetValue = () => {};
globalThis.GM_getValue = defaultGMGetValue;
globalThis.GM_setValue = defaultGMSetValue;
globalThis.window = {};
globalThis.unsafeWindow = {};

const { state } = await import("../../src/state.js");
const { getMinCardVolume } = await import("../../src/services/result-info.js");
const {
  createOrderCacheEnvelope,
  decodeOrderCache,
  getCachedOrderResult,
  getOrderRows,
  getSelectedOrderResults,
  normalizeOrderResult,
  replaceOrderCachePartition,
  upsertOrderResult, loadOrderCache, saveOrderCache, removeOrderResultByKey, clearOrderCache, restoreWithOrderCache,
} = await import("../../src/services/order-cache.js");

const originalState = {
  scanning: state.scanning,
  cfg: state.cfg,
  currencyContext: state.currencyContext,
  orderResults: state.orderResults,
  selectedOrderResults: state.selectedOrderResults,
};

afterEach(() => {
  globalThis.GM_getValue = defaultGMGetValue;
  globalThis.GM_setValue = defaultGMSetValue;
  state.scanning = originalState.scanning;
  state.cfg = originalState.cfg;
  state.currencyContext = originalState.currencyContext;
  state.orderResults = originalState.orderResults;
  state.selectedOrderResults = originalState.selectedOrderResults;
});

const legacyStorage = JSON.parse(readFileSync(
  new URL("../fixtures-public/cache/v2.0.5-storage.json", import.meta.url),
  "utf8"
));
const [legacyItem] = legacyStorage.orderCache;

function makeOrderResult(appid, overrides = {}) {
  const cachedAt = overrides.cachedAt ?? Date.now();
  return normalizeOrderResult({
    appid,
    gameName: `Game ${appid}`,
    isFoil: false,
    level: 0,
    cards: [],
    cardPrices: [],
    cachedAt,
    ...overrides,
  }, cachedAt, overrides.currencyId ?? 23);
}

test("string and object cache inputs validate the same rows without sharing mutable data", () => {
  const item = { ...legacyItem, appid: " 123 ", currencyId: 23 };
  const raw = [item, { ...item, cards: [{ currencyId: 1 }] }, null];
  const original = structuredClone(raw);
  const options = { now: 1700000001000 };
  const fromObject = decodeOrderCache(raw, options).envelope;
  const serialized = JSON.stringify(raw);
  const fromString = decodeOrderCache(serialized, options).envelope;
  assert.deepEqual(fromObject, fromString);
  assert.equal(fromString.partitions[23].items.length, 1);
  assert.equal(fromString.partitions[23].items[0].appid, "123");
  fromObject.partitions[23].items[0].cards[0].name = "edited";
  assert.deepEqual(raw, original);
  fromString.partitions[23].items[0].cards.length = 0;
  assert.deepEqual(decodeOrderCache(serialized, options).envelope.partitions[23].items[0].cards, item.cards);
});

test("legacy v2.0 order cache migrates losslessly into the CNY partition", () => {
  const decoded = decodeOrderCache(JSON.stringify(legacyStorage.orderCache), { now: 1700000001000 });

  assert.equal(decoded.corrupt, false);
  assert.equal(decoded.migrated, true);
  const [migrated] = decoded.envelope.partitions["23"].items;
  assert.equal(migrated.appid, legacyItem.appid);
  assert.equal(migrated.gameName, legacyItem.gameName);
  assert.deepEqual(migrated.cards, legacyItem.cards);
  assert.deepEqual(migrated.cardPrices, legacyItem.cardPrices);
  assert.equal(migrated.currencyId, 23);

  const decodedAgain = decodeOrderCache(JSON.stringify(decoded.envelope));
  assert.equal(decodedAgain.corrupt, false);
  assert.equal(decodedAgain.migrated, false);
  assert.deepEqual(decodedAgain.envelope, decoded.envelope);
});

test("v2 invalidates ambiguous foil sets without discarding normal or explicitly named cards", () => {
  const regular = { appid: "730", cards: [{ name: "SWAT", marketHashName: "730-SWAT" }] };
  const foil = { ...regular, isFoil: true };
  const explicit = { appid: "701", isFoil: true, cards: [{ name: "SWAT", marketHashName: "701-Alternate name" }] };
  const suffixed = { appid: "702", isFoil: true, cards: [{ name: "SWAT (Foil)", marketHashName: "702-SWAT (Foil)" }] };
  const items = [regular, foil, explicit, suffixed];
  for (const raw of [items, { schemaVersion: 2, partitions: { 23: { items } } }]) {
    const { migrated, envelope } = decodeOrderCache(raw);
    assert.equal(migrated, true);
    assert.deepEqual(envelope.partitions[23].items.map(item => [item.appid, item.isFoil]),
      [["730", false], ["701", true], ["702", true]]);
    const refreshed = replaceOrderCachePartition(envelope, 23, items);
    assert.equal(decodeOrderCache(refreshed).envelope.partitions[23].items.length, 4);
  }
});

test("replacing a USD partition preserves the CNY order results", () => {
  const cnyEnvelope = replaceOrderCachePartition(
    createOrderCacheEnvelope(1700000000000),
    23,
    [legacyItem],
    1700000000000
  );
  const cnySnapshot = structuredClone(cnyEnvelope);
  const usdEnvelope = replaceOrderCachePartition(
    cnyEnvelope,
    1,
    [{ ...legacyItem, cheapestSetCostCents: 9 }],
    1700000002000
  );

  assert.equal(usdEnvelope.partitions["23"].items[0].cheapestSetCostCents, 12);
  assert.equal(usdEnvelope.partitions["1"].items[0].cheapestSetCostCents, 9);
  assert.equal(usdEnvelope.partitions["23"].items[0].currencyId, 23);
  assert.equal(usdEnvelope.partitions["1"].items[0].currencyId, 1);
  assert.deepEqual(cnyEnvelope, cnySnapshot);
});

test("order caches reject conflicting currencies and keep legacy AUD values in the AUD partition", () => {
  const now = Date.now();
  const item = { appid: "10", currencyId: 21, currencyCode: "STEAM-21", cachedAt: now, cards: [{ currencyId: 21 }] };
  const saved = normalizeOrderResult(item, now, 21);
  assert.equal(saved.currencyCode, "AUD");
  assert.equal("cardPrices" in saved, false);
  assert.equal(normalizeOrderResult(item, now, 1), null);
  assert.equal(normalizeOrderResult({ ...item, cards: [{ currencyId: 23 }] }, now, 21), null);
  assert.equal(normalizeOrderResult({ ...item, cardPrices: [{ currencyId: 23 }] }, now, 21), null);
  assert.equal(normalizeOrderResult({ ...item, currencyCode: "USD" }, now, 21), null);
  const index = new Map([["10_0", saved]]);
  state.currencyContext = { currencyId: 1 };
  assert.equal(getCachedOrderResult(item, index), null);
  state.currencyContext = { currencyId: null };
  assert.equal(upsertOrderResult(item), null);
});

test("incomplete prices remain unavailable after order-cache normalization", () => {
  const normalized = makeOrderResult("456", {
    hasIncompletePricing: true,
    cheapestSetCostCents: null,
    fullSetCostCents: 50,
    level5CostCents: 100,
  });

  assert.equal(normalized.hasIncompletePricing, true);
  assert.equal(normalized.cheapestSetCostCents, null);
  assert.equal(normalized.fullSetCostCents, null);
  assert.equal(normalized.level5CostCents, null);
});

test("set volume preserves unknown and observed zero through the order cache", () => {
  for (const [volumes, expected] of [
    [[], null], [[7, 3], 3], [[null, 3], null], [[3, null], null],
    [[0, null], 0], [[null, 0], 0],
  ]) {
    const cards = volumes.map(volume => ({ volume }));
    const normalized = makeOrderResult("456", { cards, minVolume: getMinCardVolume(cards) });
    assert.equal(normalized.minVolume, expected);
  }
  assert.equal(getMinCardVolume(legacyItem.cardPrices, legacyItem.cards.length), 42);
  assert.equal(getMinCardVolume([{ volume: 3 }], 2), null);
});

test("corrupt cache is diagnosed without treating it as a migration", () => {
  const raw = "{not-json";
  const decoded = decodeOrderCache(raw);

  assert.equal(decoded.corrupt, true);
  assert.equal(decoded.migrated, false);
  assert.equal(decoded.raw, raw);
  assert.ok(decoded.error instanceof Error);
});

test("order selection uses the first cached row per app and card variant", () => {
  const row = (appid, isFoil = false) => makeOrderResult(appid, { gameName: "Same", isFoil });
  const regular = row("10"), foil = row("10", true), other = row("20");
  state.currencyContext = { currencyId: 23 };
  state.orderResults = [regular, other, foil, row("10"), row("10", true)];
  state.selectedOrderResults = new Set(["10_0", "10_1", "30_0"]);
  assert.deepEqual(getOrderRows(), [regular, other, foil]);
  assert.deepEqual(getSelectedOrderResults(), [regular, foil]);
  const replacement = upsertOrderResult({ ...regular, gameName: "Updated" }, { persist: false });
  assert.equal(getSelectedOrderResults()[0], replacement);
  assert.equal(state.orderResults.length, 5);
  state.selectedOrderResults.clear();
  assert.deepEqual(getSelectedOrderResults(), []);
});

test("runtime lookup keeps first-match semantics while pruning only the active partition", () => {
  const now = Date.now();
  const first = makeOrderResult("10", { gameName: "first", cachedAt: now });
  const duplicate = makeOrderResult("10", { gameName: "second", cachedAt: now });
  const expired = makeOrderResult("99", { cachedAt: now - 10 * 86400000 });
  const usd = makeOrderResult("20", { currencyId: 1, cachedAt: now });

  let envelope = replaceOrderCachePartition(
    createOrderCacheEnvelope(now),
    23,
    [first, duplicate, expired],
    now
  );
  envelope = replaceOrderCachePartition(envelope, 1, [usd], now);
  let stored = JSON.stringify(envelope);
  let writeCount = 0;
  globalThis.GM_getValue = () => stored;
  globalThis.GM_setValue = (_key, value) => {
    writeCount += 1;
    stored = value;
  };
  state.cfg = { ...state.cfg, currencyId: 23, orderCacheDays: 3 };
  state.currencyContext = { currencyId: 23 };
  state.orderResults = [first, duplicate, expired];
  state.selectedOrderResults = new Set(["10_0", "99_0"]);

  const found = getCachedOrderResult({ appid: "10", isFoil: false });

  assert.equal(found.gameName, "first");
  assert.deepEqual(state.orderResults.map(item => item.gameName), ["first", "second"]);
  assert.deepEqual([...state.selectedOrderResults], ["10_0"]);
  assert.equal(writeCount, 1);
  const persisted = decodeOrderCache(stored).envelope;
  assert.deepEqual(
    persisted.partitions["23"].items.map(item => item.gameName),
    ["first", "second"]
  );
  assert.equal(persisted.partitions["1"].items[0].appid, "20");
});

test("runtime upsert replaces the first matching result and preserves other partitions", () => {
  const now = Date.now();
  const first = makeOrderResult("10", { gameName: "first", cachedAt: now });
  const duplicate = makeOrderResult("10", { gameName: "second", cachedAt: now });
  const usd = makeOrderResult("20", { currencyId: 1, cachedAt: now });
  let envelope = replaceOrderCachePartition(
    createOrderCacheEnvelope(now),
    23,
    [first, duplicate],
    now
  );
  envelope = replaceOrderCachePartition(envelope, 1, [usd], now);
  let stored = JSON.stringify(envelope);
  let writeCount = 0;
  globalThis.GM_getValue = () => stored;
  globalThis.GM_setValue = (_key, value) => {
    writeCount += 1;
    stored = value;
  };
  state.cfg = { ...state.cfg, currencyId: 23, orderCacheDays: 3 };
  state.currencyContext = { currencyId: 23 };
  state.orderResults = [first, duplicate];
  state.selectedOrderResults = new Set();

  upsertOrderResult(
    { ...first, gameName: "updated" },
    { cachedAt: now + 1, select: true }
  );

  assert.deepEqual(state.orderResults.map(item => item.gameName), ["updated", "second"]);
  assert.deepEqual([...state.selectedOrderResults], ["10_0"]);
  assert.equal(writeCount, 1);
  const persisted = decodeOrderCache(stored).envelope;
  assert.deepEqual(
    persisted.partitions["23"].items.map(item => item.gameName),
    ["updated", "second"]
  );
  assert.equal(persisted.partitions["1"].items[0].appid, "20");
});

function sharedCache(raw) {
  globalThis.GM_getValue = () => raw;
  globalThis.GM_setValue = (_, next) => { raw = next; };
  state.currencyContext = { currencyId: 23 };
  state.selectedOrderResults = new Set();
  return () => decodeOrderCache(raw).envelope.partitions;
}

test("two stale pages can append, remove and clear without reviving old rows or dropping USD", async () => {
  const now = Date.now();
  const envelope = replaceOrderCachePartition(createOrderCacheEnvelope(now), 1, [makeOrderResult(9, { currencyId: 1 })]);
  const read = sharedCache(JSON.stringify(envelope));
  const add = appid => upsertOrderResult({ appid }, { persist: false, cachedAt: now });
  const ids = () => read()[23].items.map(item => item.appid);
  const stale = loadOrderCache();
  state.orderResults = loadOrderCache();
  add("1");
  await saveOrderCache();
  state.orderResults = stale;
  add("2");
  await saveOrderCache();
  assert.deepEqual(ids(), ["1", "2"]);
  const beforeRemoval = loadOrderCache();
  await removeOrderResultByKey("1_0");
  state.orderResults = beforeRemoval;
  add("3");
  await saveOrderCache();
  assert.deepEqual(ids(), ["2", "3"]);
  const beforeClear = loadOrderCache();
  await clearOrderCache();
  state.orderResults = beforeClear;
  add("4");
  await saveOrderCache();
  assert.deepEqual(ids(), ["4"]);
  assert.equal(read()[1].items[0].appid, "9");
});

test("same-millisecond changes and deletes never overwrite another page's replacement", async () => {
  const cachedAt = Date.now();
  const read = sharedCache(JSON.stringify([{ appid: "1", cachedAt, gameName: "old" }]));
  const a = loadOrderCache();
  const b = loadOrderCache();
  state.orderResults = loadOrderCache();
  const update = gameName => upsertOrderResult({ appid: "1", gameName }, { cachedAt, persist: false });
  update("remote");
  await saveOrderCache();
  state.orderResults = a;
  update("stale");
  assert.equal(await saveOrderCache(), 1);
  assert.equal(state.orderResults[0].gameName, "remote");
  state.orderResults = b;
  assert.equal(await removeOrderResultByKey("1_0"), 1);
  assert.equal(read()[23].items[0].gameName, "remote");
  assert.equal(read()[23].items[0].cachedAt, cachedAt);
});

test("a stale page respects an imported backup and a failed read preserves the stored envelope", async () => {
  const read = sharedCache(JSON.stringify([{ appid: "1", cachedAt: Date.now() }]));
  state.orderResults = loadOrderCache();
  await restoreWithOrderCache({ storage: { stch_order_cache: [] } }, backup => {
    GM_setValue("stch_order_cache", backup.storage.stch_order_cache);
  });
  upsertOrderResult({ appid: "2" }, { persist: false });
  await saveOrderCache();
  globalThis.GM_getValue = () => { throw new Error("read failure"); };
  upsertOrderResult({ appid: "3" }, { persist: false });
  await assert.rejects(saveOrderCache(), /read failure/);
  assert.deepEqual(read()[23].items.map(item => item.appid), ["2"]);
  assert.deepEqual(state.orderResults.map(item => item.appid), ["2"]);
});

test("scan checkpoints skip already saved rows but still merge external edits and prune expired rows", async () => {
  state.scanning = true;
  state.cfg = { ...state.cfg, orderCacheDays: 3 };
  state.currencyContext = { currencyId: 23 };
  state.selectedOrderResults = new Set();
  let raw = JSON.stringify(createOrderCacheEnvelope());
  let writes = 0;
  globalThis.GM_getValue = () => raw;
  globalThis.GM_setValue = (_, value) => { writes++; raw = value; };
  state.orderResults = loadOrderCache();
  const cachedAt = Date.now() - 2 * 86400000;
  const add = gameName => upsertOrderResult({ appid: "1", gameName }, { cachedAt, persist: false });
  add("first");
  await saveOrderCache();
  await saveOrderCache();
  assert.equal(writes, 1);
  add("new price");
  await saveOrderCache();
  assert.equal(writes, 2);
  raw = raw.replace("new price", "remote price");
  await saveOrderCache();
  assert.equal(state.orderResults[0].gameName, "remote price");
  state.cfg.orderCacheDays = 1;
  await saveOrderCache();
  assert.deepEqual(JSON.parse(raw).partitions[23].items, []);
});

test("runtime upsert can defer persistence for a batch checkpoint", () => {
  const now = Date.now();
  let writeCount = 0;
  globalThis.GM_getValue = () => JSON.stringify(createOrderCacheEnvelope(now));
  globalThis.GM_setValue = () => { writeCount += 1; };
  state.cfg = { ...state.cfg, currencyId: 23, orderCacheDays: 3 };
  state.currencyContext = { currencyId: 23 };
  state.orderResults = [];
  state.selectedOrderResults = new Set();

  const inserted = upsertOrderResult(makeOrderResult("10", { cachedAt: now }), {
    persist: false,
  });

  assert.equal(inserted.appid, "10");
  assert.equal(state.orderResults.length, 1);
  assert.equal(writeCount, 0);
});

test("order positions track appends, first duplicates, expiration and changed retention", () => {
  const now = Date.now();
  const original = Date.now;
  try {
    Date.now = () => now;
    state.cfg = { ...state.cfg, orderCacheDays: 3 };
    state.currencyContext = { currencyId: 23 };
    const first = makeOrderResult("5", { cachedAt: now - 2 * 86400000, gameName: "old" });
    const next = makeOrderResult("5", { gameName: "fresh" });
    state.orderResults = [first, next];
    assert.equal(getCachedOrderResult(first), first);
    const foil = upsertOrderResult({ appid: "5", isFoil: true }, { persist: false });
    assert.equal(getCachedOrderResult(foil), foil);
    state.cfg.orderCacheDays = 1;
    assert.equal(getCachedOrderResult(first), next);
    Date.now = () => now + 2 * 86400000;
    assert.equal(getCachedOrderResult(foil), null);
    assert.equal(state.orderResults.length, 0);
  } finally {
    Date.now = original;
  }
});
