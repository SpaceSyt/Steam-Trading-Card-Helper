import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import test from "node:test";

import {
  calculateAutomaticBuyPrice,
  calculateAutomaticSellPrice,
  detectBuyOrderWalls,
  detectIsolatedHighBuyOrder,
  normalizeBuyOrderLevels,
  parseCompactBuyOrderLevels,
} from "../../src/services/order-wall.js";

const FIXTURE_ROOT = new URL("../fixtures-public/market/", import.meta.url);

async function readFixture(name) {
  return JSON.parse(await readFile(new URL(name, FIXTURE_ROOT), "utf8"));
}

test("sanitized Gems depth identifies the labeled 4.28 and 4.27 near walls", async () => {
  const fixture = await readFixture("orderbook-wall-gems.json");
  const data = fixture.state.data;
  const result = detectBuyOrderWalls(data.rgCompactBuyOrders, {
    bestPriceMinor: data.amtMaxBuyOrder,
  });

  assert.equal(result.classification, fixture.expected.classification);
  assert.deepEqual(
    result.walls.map(wall => wall.priceMinor),
    fixture.expected.wallPricesMinor
  );
  assert.equal(result.clusters.length, 1);
  assert.deepEqual(
    result.nearestCluster.walls.map(wall => wall.priceMinor),
    [428, 427]
  );
  assert.equal(result.nearestCluster.totalQuantity, 1679);
  assert.ok(result.walls.every(wall => wall.quantityRatio >= 3));
});

test("sanitized Songbird depth stays balanced despite a large deep support level", async () => {
  const fixture = await readFixture("orderbook-balanced-songbird.json");
  const data = fixture.state.data;
  const result = detectBuyOrderWalls(data.rgCompactBuyOrders, {
    bestPriceMinor: data.amtMaxBuyOrder,
  });

  assert.equal(result.classification, fixture.expected.classification);
  assert.deepEqual(result.walls, []);
  assert.equal(result.nearestCluster, null);
  assert.equal(result.levels.find(level => level.priceMinor === 22).quantity, 678);
});

test("compact depth validation fails closed on malformed or mismatched responses", () => {
  assert.equal(parseCompactBuyOrderLevels([30, 10, 29]), null);
  assert.equal(parseCompactBuyOrderLevels([30, 10, 31, 20]), null);
  assert.equal(parseCompactBuyOrderLevels([30, -1, 29, 20]), null);
  assert.equal(parseCompactBuyOrderLevels([30, 10, 29, 20], {
    expectedBestPriceMinor: 31,
  }), null);
  assert.deepEqual(parseCompactBuyOrderLevels([30, 10, 29, 20]), [
    { priceMinor: 30, quantity: 10 },
    { priceMinor: 29, quantity: 20 },
  ]);
});

test("normalization accepts pairs and objects, merges duplicate prices, and sorts", () => {
  assert.deepEqual(normalizeBuyOrderLevels([
    [28, 4],
    { priceMinor: 30, quantity: 2 },
    { priceCents: 28, count: 3 },
    [29, 0],
  ]), [
    { priceMinor: 30, quantity: 2 },
    { priceMinor: 28, quantity: 7 },
  ]);
});

test("relative price band and nearest-cluster selection keep deep support out", () => {
  const result = detectBuyOrderWalls([
    100, 10,
    99, 12,
    98, 120,
    97, 11,
    96, 10,
    95, 1000,
  ], { bestPriceMinor: 100 });

  assert.deepEqual(result.walls.map(wall => wall.priceMinor), [98]);
  assert.ok(!result.walls.some(wall => wall.priceMinor === 95));
});

test("labeled current samples separate isolated highs from normal pre-wall orders", () => {
  const gems = detectIsolatedHighBuyOrder([
    507, 2, 506, 3, 503, 76, 502, 207, 498, 506,
  ]);
  assert.equal(gems.classification, "normal");

  const scout = detectIsolatedHighBuyOrder([
    583, 3, 559, 26, 558, 2, 547, 11, 544, 9, 533, 1,
  ]);
  assert.equal(scout.classification, "isolated-high");
  assert.deepEqual(scout.isolatedLevels.map(level => level.priceMinor), [583]);
  assert.equal(scout.effectiveBestPriceMinor, 559);

  const kavin = detectIsolatedHighBuyOrder([
    75, 5, 60, 2, 59, 2, 55, 1, 33, 30,
  ]);
  assert.equal(kavin.classification, "isolated-high");
  assert.deepEqual(kavin.isolatedLevels.map(level => level.priceMinor), [75]);
  assert.deepEqual(kavin.effectiveLevels.map(level => level.priceMinor), [60, 59, 55, 33]);

  const anarchist = detectIsolatedHighBuyOrder([
    203, 1, 202, 3, 198, 97, 197, 16, 195, 1233, 193, 10,
  ]);
  assert.equal(anarchist.classification, "normal");
});

test("the active currency minimum is never removed as an isolated high price", () => {
  const levels = [
    21, 1, 19, 4, 18, 5, 17, 6, 16, 20,
  ];
  assert.equal(detectIsolatedHighBuyOrder(levels).classification, "isolated-high");

  const protectedResult = detectIsolatedHighBuyOrder(levels, {
    minimumPriceMinor: 21,
  });
  assert.equal(protectedResult.classification, "normal");
  assert.equal(protectedResult.minimumPriceProtected, true);

  const quote = calculateAutomaticBuyPrice({
    highestBuyMinor: 21,
    lowestSellMinor: 30,
    buyLevels: normalizeBuyOrderLevels(levels),
  }, {
    strategy: "balanced",
    minimumPriceMinor: 21,
  });
  assert.equal(quote.detection.isolation.classification, "normal");
  assert.equal(quote.finalPriceMinor, 21);
});

test("wall detection uses only preceding orders and does not require a post-wall drop", () => {
  const tailWall = detectBuyOrderWalls([
    100, 2,
    99, 3,
    98, 12,
  ]);
  assert.deepEqual(tailWall.walls.map(wall => wall.priceMinor), [98]);

  const currentGems = detectBuyOrderWalls([
    507, 2, 506, 3, 503, 76, 502, 207, 498, 506, 497, 11, 496, 780,
  ]);
  assert.equal(currentGems.isolation.classification, "normal");
  assert.deepEqual(currentGems.walls.map(wall => wall.priceMinor), [503, 502]);

  const currentAnarchist = detectBuyOrderWalls([
    203, 1, 202, 3, 198, 97, 197, 16, 195, 1233, 193, 10,
  ]);
  assert.equal(currentAnarchist.isolation.classification, "normal");
  assert.deepEqual(currentAnarchist.walls.map(wall => wall.priceMinor), [198, 197]);
});

test("automatic strategies price from the effective best after removing one isolated high", () => {
  const depth = {
    highestBuyMinor: 75,
    lowestSellMinor: 101,
    buyLevels: normalizeBuyOrderLevels([
      75, 5, 60, 2, 59, 2, 55, 1, 33, 30,
    ]),
  };

  assert.equal(calculateAutomaticBuyPrice(depth, {
    strategy: "conservative",
  }).finalPriceMinor, 58);
  assert.equal(calculateAutomaticBuyPrice(depth, {
    strategy: "balanced",
  }).finalPriceMinor, 59);
  assert.equal(calculateAutomaticBuyPrice(depth, {
    strategy: "aggressive",
  }).finalPriceMinor, 61);
});

const experimentalBuy = (depth, options) => calculateAutomaticBuyPrice(depth, { ...options, experimentalPricing: true });
const experimentalSell = (depth, options) => calculateAutomaticSellPrice(depth, { ...options, experimentalPricing: true });

test("regular bids only cross a nearby queue within the effective bid and sell guard", () => {
  const depth = { highestBuyMinor: 101, lowestSellMinor: 110, volume: 1440, buyLevels: [101, 1, 100, 6, 99, 5] };
  const price = (options, overrides) => experimentalBuy({ ...depth, ...overrides },
    { strategy: "balanced", isFoil: false, ...options }).finalPriceMinor;
  assert.equal(price(), 101);
  assert.equal(price({ strategy: "conservative" }), 101);
  assert.equal(price({}, { lowestSellMinor: 101 }), 100);
  assert.equal(price({}, { volume: 0 }), 100);
  assert.equal(price({ isFoil: true }), 100);
  assert.equal(price({ isFoil: undefined }), 100);
  assert.equal(price({ adjustmentMinor: -1 }), 99);
  assert.equal(price({ strategyRule: { wallAnchor: "bottom" } }), 100);
  assert.equal(calculateAutomaticBuyPrice(depth, { isFoil: false }).finalPriceMinor, 100);
});

test("a lower regular bid respects the queue budget, price band and currency increment", () => {
  const price = (quantity, volume, tick = 1) => experimentalBuy({
    highestBuyMinor: 101 * tick, volume, buyLevels: [101 * tick, 120, 99 * tick, quantity, 91 * tick, 20],
  }, { isFoil: false, incrementMinor: tick }).finalPriceMinor;
  assert.equal(price(2, 1440), 92);
  // The default one-unit offset rounds back to 1010 before the eight-tick cap.
  assert.equal(price(2, 1440, 10), 930);
  assert.equal(price(3, 1440), 100);
  assert.equal(price(2, 570), 100);

  const fast = (volume, isFoil) => experimentalBuy({
    highestBuyMinor: 101, volume, buyLevels: [101, 1, 99, 2, 98, 20],
  }, { strategy: "aggressive", isFoil }).finalPriceMinor;
  assert.equal(fast(5760, false), 100);
  assert.equal(fast(5759, false), 102);
  assert.equal(fast(5760, true), 102);
});

test("foil bids use local support to distinguish lone bids and short pairs", () => {
  const ref = (buyLevels, volume, isFoil = true) => experimentalBuy({
    highestBuyMinor: 700, lowestSellMinor: 720, buyLevels, volume,
  }, { isFoil }).effectiveHighestBuyMinor;
  const one = [700, 1, 696, 3, 694, 20, 690, 20];
  const two = [700, 1, 698, 1, 620, 5, 615, 5];
  assert.equal(ref(one, 600), 696);
  assert.equal(ref(two, 240), 620);
  assert.equal(ref(two, 180), 700);
  assert.equal(ref(one, 600, false), 700);
  assert.equal(ref(two, 240, false), 700);
  assert.equal(ref([700, 1, 698, 1, 620, 2, 615, 2], 240), 700);
});

test("pricing preference buys priority only at occupied prices, with bounded extra queue for savings", () => {
  const depth = { highestBuyMinor: 100, lowestSellMinor: 110, volume: 1440, buyLevels: [100, 1000, 99, 17, 98, 10, 97, 50] };
  const prices = (changes, options) => [-2, -1, 0, 1, 2].map(pricingBias => experimentalBuy(
    { ...depth, ...changes }, { isFoil: false, pricingBias, ...options }).finalPriceMinor);
  assert.deepEqual(prices(), [98, 99, 99, 100, 101]);
  assert.deepEqual(prices({ lowestSellMinor: 101 }), [98, 99, 99, 100, 100]);
  for (const options of [{ adjustmentMinor: 1 }, { strategyRule: { noWallOffsetMinor: -3 } }, { isFoil: undefined }]) {
    assert.equal(new Set(prices({}, options)).size, 1);
  }
  for (const volume of [0, undefined]) assert.equal(new Set(prices({ volume })).size, 1);
  assert.equal(calculateAutomaticBuyPrice(depth, { isFoil: false, pricingBias: 2 }).finalPriceMinor, 99);
});

test("experimental bids spend a tick to pass a dominant queue or pay less at the same rank", () => {
  const depth = {
    highestBuyMinor: 101, lowestSellMinor: 118, volume: 1440,
    buyLevels: [101, 10, 100, 5000, 95, 500],
  };
  const price = (strategy, overrides = {}, options = {}) =>
    experimentalBuy({ ...depth, ...overrides }, { strategy, ...options }).finalPriceMinor;
  assert.equal(calculateAutomaticBuyPrice(depth, { strategy: "balanced" }).finalPriceMinor, 100);
  assert.equal(price("balanced"), 101);
  assert.equal(price("conservative"), 96);
  assert.equal(price("aggressive"), 102);
  assert.equal(price("balanced", { buyLevels: [101, 10, 100, 6, 95, 50] }), 100);
  assert.equal(price("balanced", { lowestSellMinor: 102 }), 101);
  assert.ok(price("balanced", { lowestSellMinor: 101 }) < 101);
  for (const volume of [undefined, 0]) assert.equal(price("balanced", { volume }), 100);
  assert.equal(price("conservative", {}, { strategyRule: { noWallOffsetMinor: -3 } }), 98);
  assert.equal(price("balanced", {}, { adjustmentMinor: -1 }), 99);
});

test("a bid in an empty interval cannot fall by more than the near-wall band", () => {
  const depth = { highestBuyMinor: 101, lowestSellMinor: 118, volume: 1440, buyLevels: [101, 10, 100, 5000, 50, 1] };
  assert.equal(experimentalBuy(depth, { strategy: "conservative" }).finalPriceMinor, 96);
  assert.equal(experimentalBuy(depth, { strategy: "conservative", minimumPriceMinor: 98 }).finalPriceMinor, 98);
});

test("the default bid algorithm retains a thin group until experimental pricing is enabled", () => {
  const depth = { highestBuyMinor: 583, lowestSellMinor: 600, buyLevels: [583, 1, 582, 1, 540, 100] };
  for (const experimentalPricing of [undefined, false, "true", true]) {
    const q = calculateAutomaticBuyPrice(depth, { strategy: "aggressive", experimentalPricing });
    assert.equal(q.finalPriceMinor, experimentalPricing === true ? 541 : 584);
  }
});

test("two to four thin bids are removed together before looking for walls", () => {
  for (let count = 2; count <= 4; count++) {
    const bids = Array.from({ length: count }, (_, index) => [583 - index, 1]);
    const depth = { highestBuyMinor: 583, lowestSellMinor: 600,
      buyLevels: [...bids, [540, 100], [539, 150], [538, 200]] };
    for (const [strategy, expected] of [["conservative", 538], ["balanced", 539], ["aggressive", 541]]) {
      const quote = experimentalBuy(depth, { strategy });
      const { isolation } = quote.detection;
      assert.equal(quote.highestBuyMinor, 583);
      assert.equal(isolation.classification, "isolated-high");
      assert.deepEqual(isolation.isolatedLevels.map(l => l.priceMinor), bids.map(b => b[0]));
      assert.equal(quote.effectiveHighestBuyMinor, 540);
      assert.equal(quote.finalPriceMinor, expected);
    }
  }
  const wall = detectBuyOrderWalls([583, 1, 582, 1, 540, 40, 539, 10, 538, 100], { experimentalPricing: true });
  assert.equal(wall.bestPriceMinor, 540);
  assert.deepEqual(wall.walls.map(level => level.priceMinor), [538]);
});

test("thin bids require a supported break, a small queue and two currency increments", () => {
  const effective = (buyLevels, volume, incrementMinor) => experimentalBuy({
    highestBuyMinor: buyLevels[0], buyLevels, volume,
  }, { incrementMinor }).effectiveHighestBuyMinor;
  assert.equal(effective([104, 1, 103, 1, 100, 6], 2880), 100);
  assert.equal(effective([103, 1, 102, 1, 100, 6], 2880), 103);
  assert.equal(effective([104, 1, 103, 1, 100, 5], 2880), 104);
  assert.equal(effective([102, 1, 98, 1, 95, 16, 92, 5, 91, 87], 5000), 102);
  assert.equal(effective([81, 2, 80, 1, 78, 1, 73, 45, 71, 254], 18193), 81);
  assert.equal(effective([81, 1, 78, 1, 73, 43, 71, 254], 18193), 73);
  assert.equal(effective([81, 1, 78, 1, 75, 43, 71, 254], 18193), 81);
  assert.equal(effective([104, 2, 103, 1, 100, 9]), 104);
  assert.equal(effective([104, 2, 103, 1, 100, 9], 4320), 100);
  assert.equal(effective([104, 1, 103, 1, 100, 6], 100), 104);
  assert.equal(effective([104, 1, 103, 1, 100, 6], 0), 104);
  assert.equal(effective([1200, 1, 1100, 1, 1000, 60], undefined, 100), 1200);
  assert.equal(effective([1300, 1, 1200, 1, 1000, 60], undefined, 100), 1000);
  assert.equal(effective([111, 1, 110, 1, 109, 1, 108, 1, 107, 1, 100, 100]), 111);
});

test("the local share budgets both bids and asks beyond one minute of sales", () => {
  for (const sell of [false, true]) {
    const price = (levels, volume) => {
      const book = levels.map(([offset, count]) => [100 + (sell ? -offset : offset), count]);
      return sell
        ? experimentalSell({ lowestSellMinor: book[0][0], sellLevels: book, volume }).effectiveLowestSellMinor
        : experimentalBuy({ highestBuyMinor: book[0][0], buyLevels: book, volume }).effectiveHighestBuyMinor;
    };
    const first = sell ? 92 : 108;
    const thin = [[8, 1], [7, 1], [0, 8]];
    assert.equal(price(thin, 100), 100);
    assert.equal(price(thin, undefined), 100);
    assert.equal(price(thin, 0), first);
    assert.equal(price([[8, 1], [7, 1], [0, 7]], undefined), first);
    assert.equal(price([[8, 1], [7, 1], [0, 7]], 360), 100);
    assert.equal(price([[8, 1], [7, 1], [0, 6], [-1, 5000]], 100), first);
    assert.equal(price([[8, 1], [7, 2], [0, 5000]], 361), first);
    assert.equal(price([[8, 1], [7, 2], [0, 5000]], 1440), 100);
    assert.equal(price([[18, 1], [14, 1], [0, 100]], 100), sell ? 82 : 118);
    assert.equal(price([[8, 1], [7, 1], [6, 1], [0, 100]], 50), 100);
    assert.equal(price([[8, 1], [7, 1], [6, 1], [5, 1], [-2, 100]], 50), sell ? 102 : 98);
  }
});

test("fast bids can rely on two neighboring levels while slower bids need a break relative to the ask", () => {
  const depth = { highestBuyMinor: 89, lowestSellMinor: 93, volume: 18106,
    buyLevels: [89, 1, 87, 1, 74, 1, 73, 5, 72, 28] };
  const q = experimentalBuy(depth, { strategy: "aggressive" });
  assert.equal(q.effectiveHighestBuyMinor, 74);
  assert.equal(q.finalPriceMinor, 75);
  assert.deepEqual(q.detection.isolation.isolatedLevels.map(l => l.priceMinor), [89, 87]);
  assert.equal(experimentalBuy({
    ...depth, buyLevels: [89, 1, 87, 1, 74, 1, 68, 5, 67, 28],
  }).effectiveHighestBuyMinor, 89);
  const slower = { highestBuyMinor: 104, volume: 2880, buyLevels: [104, 1, 103, 1, 100, 6] };
  assert.equal(experimentalBuy({ ...slower, lowestSellMinor: 105 }).effectiveHighestBuyMinor, 100);
  assert.equal(experimentalBuy({ ...slower, lowestSellMinor: 110 }).effectiveHighestBuyMinor, 104);
});

test("one-tick bid filtering requires turnover, local support and a small relative move", () => {
  const bid = (price, quantity, volume) => experimentalBuy({
    highestBuyMinor: price, volume, buyLevels: [price, 1, price - 1, quantity, price - 2, 5],
  }).effectiveHighestBuyMinor;
  assert.equal(bid(101, 19, 5760), 100);
  assert.equal(bid(101, 18, 5760), 101);
  assert.equal(bid(101, 19, 5759), 101);
  assert.equal(bid(10, 100, 9000), 10);
});

test("a thin bid above a detached second level keeps its quoted price", () => {
  const effective = buyLevels => experimentalBuy({
    highestBuyMinor: 88, lowestSellMinor: 98, volume: 23000, buyLevels,
  }).effectiveHighestBuyMinor;
  assert.equal(effective([88, 1, 87, 760, 80, 6]), 88);
  assert.equal(effective([88, 1, 87, 760, 86, 6]), 87);
  assert.equal(effective([88, 1, 86, 760, 85, 6]), 88);
});

test("a twenty-second bid queue needs a small share to clear inside a wide spread", () => {
  const count = (volume, support) => experimentalBuy({
    highestBuyMinor: 32, lowestSellMinor: 34, volume,
    buyLevels: [32, 1, 31, 1, 28, support, 27, 1200],
  }).detection.isolation.isolatedLevels.length;
  assert.equal(count(8640, 38), 2);
  assert.equal(count(8640, 37), 0);
  assert.equal(count(8639, 38), 0);
});

test("a lone bid at a price break can use three minutes of turnover with double backing", () => {
  const price = (volume, support) => experimentalBuy({
    highestBuyMinor: 57, lowestSellMinor: 68, volume,
    buyLevels: [57, 1, 54, support, 53, 2907, 52, 6005],
  }).effectiveHighestBuyMinor;
  assert.equal(price(480, 2), 54);
  assert.equal(price(479, 2), 57);
  assert.equal(price(480, 1), 57);
});

test("a large isolated quote stays protected on a quiet book", () => {
  const d = { highestBuyMinor: 2147, lowestSellMinor: 2400, buyLevels: [2147, 1, 724, 1, 303, 3] };
  for (const volume of [0, 1, undefined]) {
    const quote = experimentalBuy({ ...d, volume }, { strategy: "aggressive" });
    assert.equal(quote.finalPriceMinor, 725);
  }
  const ask = experimentalSell({
    lowestSellMinor: 695, sellLevels: [695, 1, 848, 1, 897, 6, 898, 1], volume: 205, medianMinor: 866,
  });
  assert.equal(ask.effectiveLowestSellMinor, 848);
});

test("sorted depth and unsorted duplicate input give the same reference without mutating either", () => {
  const split = [87, 1, 73, 3, 89, 1, 74, 1, 73, 2, 72, 28];
  const levels = Object.freeze(normalizeBuyOrderLevels(split).map(l => Object.freeze(l)));
  const depth = { highestBuyMinor: 89, lowestSellMinor: 93, volume: 18106 };
  const calculate = buyLevels => experimentalBuy({ ...depth, buyLevels });
  assert.deepEqual(calculate(levels), calculate(Object.freeze(split)));
  const unordered = [...levels].reverse();
  assert.deepEqual(calculate(unordered), calculate(levels));
});

test("automatic wall pricing maps Gems to bottom, top, and effective-best-plus-one defaults", async () => {
  const fixture = await readFixture("orderbook-wall-gems.json");
  const depth = {
    highestBuyMinor: fixture.state.data.amtMaxBuyOrder,
    lowestSellMinor: fixture.state.data.amtMinSellOrder,
    buyLevels: parseCompactBuyOrderLevels(fixture.state.data.rgCompactBuyOrders),
  };

  assert.equal(calculateAutomaticBuyPrice(depth, {
    strategy: "conservative",
  }).finalPriceMinor, 427);
  assert.equal(calculateAutomaticBuyPrice(depth, {
    strategy: "balanced",
  }).finalPriceMinor, 428);
  assert.equal(calculateAutomaticBuyPrice(depth, {
    strategy: "aggressive",
  }).finalPriceMinor, 431);
});

test("automatic no-wall pricing defaults to best minus two, minus one, and plus one", async () => {
  const fixture = await readFixture("orderbook-balanced-songbird.json");
  const depth = {
    highestBuyMinor: fixture.state.data.amtMaxBuyOrder,
    lowestSellMinor: fixture.state.data.amtMinSellOrder,
    buyLevels: parseCompactBuyOrderLevels(fixture.state.data.rgCompactBuyOrders),
  };

  assert.equal(calculateAutomaticBuyPrice(depth, {
    strategy: "conservative",
  }).finalPriceMinor, 25);
  assert.equal(calculateAutomaticBuyPrice(depth, {
    strategy: "balanced",
  }).finalPriceMinor, 26);
  assert.equal(calculateAutomaticBuyPrice(depth, {
    strategy: "aggressive",
  }).finalPriceMinor, 28);
});

test("automatic strategy rules customize wall anchor and both offsets", async () => {
  const wallFixture = await readFixture("orderbook-wall-gems.json");
  const wallDepth = {
    highestBuyMinor: wallFixture.state.data.amtMaxBuyOrder,
    lowestSellMinor: wallFixture.state.data.amtMinSellOrder,
    buyLevels: parseCompactBuyOrderLevels(wallFixture.state.data.rgCompactBuyOrders),
  };
  const wallQuote = calculateAutomaticBuyPrice(wallDepth, {
    strategy: "balanced",
    strategyRule: {
      wallAnchor: "bottom",
      wallOffsetMinor: -2,
      noWallOffsetMinor: 3,
    },
  });
  assert.equal(wallQuote.wallReferencePriceMinor, 427);
  assert.equal(wallQuote.finalPriceMinor, 425);

  const noWallFixture = await readFixture("orderbook-balanced-songbird.json");
  const noWallQuote = calculateAutomaticBuyPrice({
    highestBuyMinor: noWallFixture.state.data.amtMaxBuyOrder,
    lowestSellMinor: noWallFixture.state.data.amtMinSellOrder,
    buyLevels: parseCompactBuyOrderLevels(noWallFixture.state.data.rgCompactBuyOrders),
  }, {
    strategy: "balanced",
    strategyRule: {
      wallAnchor: "bottom",
      wallOffsetMinor: -2,
      noWallOffsetMinor: 3,
    },
  });
  assert.equal(noWallQuote.wallReferencePriceMinor, null);
  assert.equal(noWallQuote.finalPriceMinor, 30);
});

test("automatic pricing applies adjustment and then guards below the lowest sell", () => {
  const quote = calculateAutomaticBuyPrice({
    highestBuyMinor: 100,
    lowestSellMinor: 102,
    buyLevels: [
      { priceMinor: 100, quantity: 10 },
      { priceMinor: 99, quantity: 12 },
      { priceMinor: 98, quantity: 11 },
    ],
  }, {
    strategy: "aggressive",
    adjustmentMinor: 5,
    minimumPriceMinor: 3,
  });

  assert.equal(quote.strategyBasePriceMinor, 101);
  assert.equal(quote.adjustedPriceMinor, 106);
  assert.equal(quote.finalPriceMinor, 101);
  assert.equal(quote.wasSellGuardClamped, true);
});

test("aggressive ignores legacy wall anchors and selects the offset after filtering an isolated high", () => {
  const depth = { highestBuyMinor: 130, lowestSellMinor: 150, buyLevels: [130, 1, 100, 10, 99, 10, 98, 80] };
  const options = { strategy: "aggressive", strategyRule: { wallAnchor: "bottom", wallOffsetMinor: 2, noWallOffsetMinor: -3 } };
  const wall = calculateAutomaticBuyPrice(depth, options);
  assert.equal(wall.effectiveHighestBuyMinor, 100);
  assert.equal(wall.detection.nearestCluster.bottomPriceMinor, 98);
  assert.equal(wall.wallReferencePriceMinor, null);
  assert.equal(wall.finalPriceMinor, 102);
  const noWall = calculateAutomaticBuyPrice({ ...depth, buyLevels: [130, 1, 100, 10, 99, 10, 98, 12] }, options);
  assert.equal(noWall.detection.nearestCluster, null);
  assert.equal(noWall.finalPriceMinor, 97);
});
