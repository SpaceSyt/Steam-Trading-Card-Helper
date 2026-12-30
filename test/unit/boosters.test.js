import test from "node:test";
import assert from "node:assert/strict";
import { createCurrencyContext } from "../../src/services/currency.js";
import { estimateBooster } from "../../src/services/item-recommendation.js";
import { getSellerReceiveForBuyerPrice } from "../../src/utils/market-fees.js";
import { normalizeProcessingMode, processingModeIncludesCards, processingModeIncludesDecorations } from "../../src/services/processing-mode.js";

const wallet = createCurrencyContext({ wallet_currency: 23, wallet_market_minimum: 7 });
const cards = [31, 41, 52, 54, 68].map((ask, i) => ({ ask, missing: i < 2 }));

test("the booster preview does not opt into either inventory action pipeline", () => {
  assert.equal(normalizeProcessingMode("booster"), "booster");
  assert.equal(processingModeIncludesCards("booster"), false);
  assert.equal(processingModeIncludesDecorations("booster"), false);
});

test("filling one set values each gap only once and deducts fees per card", () => {
  const q = estimateBooster(cards, 120, [20, 200], 365, wallet);
  let total = 0;
  for (const a of cards) for (const b of cards) for (const c of cards) {
    const filled = new Set();
    for (const card of [a, b, c]) {
      const net = getSellerReceiveForBuyerPrice(card.ask, wallet);
      total += card.missing && !filled.has(card) ? card.ask : net;
      filled.add(card);
    }
  }
  assert.equal(q.pack, getSellerReceiveForBuyerPrice(120, wallet));
  assert.equal(q.unpack, Math.round(total / 125));
  assert.equal(q.best, "unpack");
});

test("one or two missing types can change the choice, without crediting repeats twice", () => {
  const estimate = gaps => estimateBooster(Array.from({ length: 5 }, (_, i) => ({
    ask: 30, foilAsk: 30, missing: i < gaps,
  })), 72, [], null, wallet);
  assert.deepEqual(estimate(0), { pack: 58, unpack: 48, best: "sell" });
  assert.deepEqual(estimate(1), { pack: 58, unpack: 55, best: "sell" });
  assert.deepEqual(estimate(2), { pack: 58, unpack: 62, best: "unpack" });
});

test("the same two missing types are worth less per draw in a larger set", () => {
  const set = Array.from({ length: 15 }, (_, i) => ({ ask: 30, foilAsk: 30, missing: i < 2 }));
  assert.deepEqual(estimateBooster(set, 72, [], null, wallet), { pack: 58, unpack: 53, best: "sell" });
});

test("prefer a sale on ties, count a better gem outcome and withhold advice on missing prices", () => {
  const complete = Array.from({ length: 5 }, () => ({ ask: 30 }));
  assert.equal(estimateBooster(complete, 62, [], 365, wallet).best, "sell");
  assert.equal(estimateBooster(complete, 45, [], 365, wallet).best, "unpack");
  assert.equal(estimateBooster(complete, 72, [40, 400], 500, wallet).best, "unpack");
  assert.equal(estimateBooster(complete, 72, [40, 400], null, wallet).best, "sell");
  assert.equal(estimateBooster(cards, null, [40, 400], 500, wallet), undefined);
  assert.equal(estimateBooster([...cards, {}], 120, [20, 200], 365, wallet), undefined);
});

test("foil draws replace regular cards, never fill regular gaps and are sold net of fees", () => {
  const set = cards.map((c, i) => ({ ...c, foilAsk: 150 + 20 * i }));
  const q = estimateBooster(set, 120, [10, 100], 365, wallet);
  const draws = set.flatMap(c => [
    { ask: c.ask, missing: c.missing, p: 0.99 / set.length },
    { ask: c.foilAsk, missing: false, p: 0.01 / set.length },
  ]);
  let filled = 0;
  for (const a of draws) for (const b of draws) for (const c of draws) {
    const weight = a.p * b.p * c.p;
    const seen = new Set();
    for (const d of [a, b, c]) {
      const net = getSellerReceiveForBuyerPrice(d.ask, wallet);
      filled += weight * (d.missing && !seen.has(d) ? d.ask : net);
      seen.add(d);
    }
  }
  assert.equal(q.unpack, Math.round(filled));
  delete set[0].foilAsk;
  const partial = estimateBooster(set, 120, [10, 0], 365, wallet);
  assert.equal(partial.unpack, estimateBooster(cards, 120, [], 365, wallet).unpack);
});
