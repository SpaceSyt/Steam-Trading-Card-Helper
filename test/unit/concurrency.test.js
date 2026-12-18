import assert from "node:assert/strict";
import test from "node:test";
import { RequestQueue } from "../../src/request/queue.js";

import {
  createBadgePriceScheduler,
  createRequestQueuePool,
  getHtmlRequestConcurrency,
  getOtherRequestConcurrency,
  runWithConcurrency,
} from "../../src/utils/concurrency.js";

test("badge listings continue across sets while one fallback waits and another is skipped", async () => {
  let resume;
  const waiting = new Promise(resolve => { resume = resolve; });
  const overviews = [];
  const schedule = createBadgePriceScheduler({ fetch(card) { overviews.push(card); return waiting; } });
  const htmlQueue = { async fetch(card) { return card.startsWith("priced"); } };
  const results = [];
  async function priceOne(card, queue) {
    if (!await queue.fetch(card, { requestPolicy: "default" })) {
      await queue.fetch(card, { requestPolicy: "priceoverview" });
    }
    results.push(card);
  }
  const first = await schedule(["missing", "priced A"], 1, htmlQueue, () => false, priceOne);
  let skip = false;
  const second = await schedule(["skipped"], 1, htmlQueue, () => skip, priceOne);
  skip = true;
  const third = await schedule(["priced C"], 1, htmlQueue, () => false, priceOne);
  await third.complete;
  assert.deepEqual(results, ["priced A", "priced C"]);
  assert.deepEqual(overviews, ["missing"]);
  resume();
  await first.complete;
  await assert.rejects(second.complete, error => error.error === "skipped");
  assert.deepEqual(overviews, ["missing"]);
  assert.deepEqual(results, ["priced A", "priced C", "missing"]);
});

test("HTML request concurrency uses the shared setting", () => {
  assert.equal(getHtmlRequestConcurrency({}), 10);
  assert.equal(getHtmlRequestConcurrency({ parallelOrderPricingConcurrency: 64 }), 32);
  assert.equal(getHtmlRequestConcurrency({ parallelOrderPricingEnabled: false }), 1);
  assert.equal(getHtmlRequestConcurrency({
    parallelOrderPricingEnabled: true,
    parallelOrderPricingConcurrency: 6,
  }), 6);
});

test("parallel pricing checks the first two cards before starting the rest of an expensive set", async () => {
  const schedule = createBadgePriceScheduler({});
  const requests = [];
  let release, expensive = false;
  const waiting = new Promise(resolve => { release = resolve; });
  const html = { fetch(card) { requests.push(card); return waiting; } };
  const result = schedule([1, 2, 3, 4, 5], 4, html, () => expensive, async (card, queue) => {
    await queue.fetch(card);
    if (card === 1) expensive = true;
  });
  await new Promise(setImmediate);
  assert.deepEqual(requests, [1, 2]);
  release();
  await (await result).complete;
  assert.deepEqual(requests, [1, 2]);
});

test("skipping one badge aborts its listing but leaves the next badge and fallback queue usable", async () => {
  const controller = new AbortController();
  const requests = [];
  const pool = createRequestQueuePool(1, () => new RequestQueue(0, null, null, null, {
    fetch(url, { signal }) {
      requests.push(url);
      if (url === "slow") return new Promise((_, reject) => {
        signal.addEventListener("abort", () => reject(signal.reason), { once: true });
      });
      return new Response("ok");
    },
  }));
  const schedule = createBadgePriceScheduler({ fetch(url) { requests.push(url); } });
  const price = async (card, queue) => {
    await queue.fetch(card).catch(() => {});
    await queue.fetch(card + "-fallback", { requestPolicy: "priceoverview" });
  };
  const first = schedule(["slow", "unused"], 1, pool, () => controller.signal.aborted, price, controller.signal);
  await new Promise(setImmediate);
  const next = schedule(["next"], 1, pool, () => false, price);
  controller.abort();
  await assert.rejects((await first).complete, error => error.error === "skipped");
  await (await next).complete;
  assert.deepEqual(requests, ["slow", "next", "next-fallback"]);
  pool.stop();
});

test("two missing sample prices hold only their own set until a fallback settles", async () => {
  for (const skip of [false, true]) {
    const listings = [], fallbacks = [];
    let release, cancelled = false;
    const waiting = new Promise(resolve => { release = resolve; });
    const schedule = createBadgePriceScheduler({ fetch(card) { fallbacks.push(card); return waiting; } });
    const html = { async fetch(card) { listings.push(card); } };
    const priceOne = async (card, queue) => {
      await queue.fetch(card);
      if (card <= 2) await queue.fetch(card, { requestPolicy: "priceoverview" });
    };
    const first = await schedule([1, 2, 3, 4], 4, html, () => cancelled, priceOne);
    const other = await schedule([9], 4, html, () => false, priceOne);
    await other.complete;
    assert.deepEqual(listings, [1, 2, 9]);
    assert.deepEqual(fallbacks, [1]);
    cancelled = skip;
    release();
    if (skip) await assert.rejects(first.complete, error => error.error === "skipped");
    else await first.complete;
    assert.deepEqual(listings, skip ? [1, 2, 9] : [1, 2, 9, 3, 4]);
    assert.deepEqual(fallbacks, skip ? [1] : [1, 2]);
  }
});

test("other request concurrency uses its own default and the shared limit", () => {
  assert.equal(getOtherRequestConcurrency({}), 16);
  assert.equal(getOtherRequestConcurrency({ parallelOtherRequestsConcurrency: 64 }), 32);
  assert.equal(getOtherRequestConcurrency({ parallelOtherRequestsEnabled: false }), 1);
  assert.equal(getOtherRequestConcurrency({
    parallelOtherRequestsEnabled: true,
    parallelOtherRequestsConcurrency: 12,
  }), 12);
});

test("request queue pool balances work and stops every queue", async () => {
  const queues = Array.from({ length: 3 }, () => ({
    stopped: false,
    active: 0,
    async fetch(value) {
      this.active++;
      await new Promise(resolve => setTimeout(resolve, 5));
      this.active--;
      return value;
    },
    stop() { this.stopped = true; },
  }));
  let next = 0;
  const pool = createRequestQueuePool(3, () => queues[next++]);
  assert.deepEqual(await Promise.all([1, 2, 3, 4, 5].map(value => pool.fetch(value))), [1, 2, 3, 4, 5]);
  pool.stop();
  assert.equal(pool.stopped, true);
  assert.ok(queues.every(queue => queue.stopped));
});

test("request queue pool creates workers only when needed", async () => {
  let created = 0;
  const pool = createRequestQueuePool(8, () => {
    created++;
    return {
      stopped: false,
      async fetch(value) { return value; },
      stop() { this.stopped = true; },
    };
  });
  assert.equal(await pool.fetch("one"), "one");
  assert.equal(created, 1);
  pool.stop();
});

test("a cancelled listing waiting for a busy slot never reaches the network", async () => {
  const requests = [];
  let release, cancelled = false;
  const waiting = new Promise(resolve => { release = resolve; });
  const pool = createRequestQueuePool(1, () => ({
    async fetch(value) { requests.push(value); if (value === 1) await waiting; },
  }));
  assert.equal(pool.hasIdleSlot, true);
  const first = pool.fetch(1);
  assert.equal(pool.hasIdleSlot, false);
  const skipped = pool.fetch(2, {}, () => cancelled);
  const next = pool.fetch(3);
  cancelled = true;
  release();
  await first;
  await assert.rejects(skipped, error => error.error === "skipped");
  await next;
  assert.deepEqual(requests, [1, 3]);
  assert.equal(pool.hasIdleSlot, true);
});

test("shared concurrency runner respects its worker limit", async () => {
  let active = 0;
  let peak = 0;
  await runWithConcurrency([1, 2, 3, 4, 5], 2, async () => {
    active++;
    peak = Math.max(peak, active);
    await new Promise(resolve => setTimeout(resolve, 5));
    active--;
  });
  assert.equal(peak, 2);
});

test("a queued request uses the next free worker even when the first worker is blocked", async () => {
  let release;
  const slow = new Promise(resolve => { release = resolve; });
  const pool = createRequestQueuePool(2, index => ({
    fetch(value) { return value === "slow" ? slow : index; },
  }));
  const pending = pool.fetch("slow");
  const fast = pool.fetch("fast");
  const next = pool.fetch("next");
  assert.equal(await fast, 1);
  assert.equal(await next, 1);
  release();
  await pending;
});

test("a trailing listing can overlap the next badge without completing its own badge early", async () => {
  let release;
  const slow = new Promise(resolve => { release = resolve; });
  const schedule = createBadgePriceScheduler({});
  const queue = { fetch(card) { return card === 3 ? slow : Promise.resolve(); } };
  const done = [];
  const price = async (card, q) => { await q.fetch(card); done.push(card); };
  const first = await schedule([1, 2, 3], 4, queue, () => false, price);
  const next = await schedule([4], 4, queue, () => false, price);
  await next.complete;
  assert.deepEqual(done, [1, 2, 4]);
  release();
  await first.complete;
  assert.deepEqual(done, [1, 2, 4, 3]);
});

test("sets confirmed within budget can use all available slots without waiting for a sample", async () => {
  const schedule = createBadgePriceScheduler({});
  const requests = [];
  let release;
  const waiting = new Promise(resolve => { release = resolve; });
  const pool = createRequestQueuePool(4, () => ({
    fetch(id) { requests.push(id); return waiting; },
  }));
  const result = schedule([1, 2, 3, 4, 5], 4, pool, () => false, (card, queue) => queue.fetch(card), undefined, true);
  await new Promise(setImmediate);
  assert.deepEqual(requests, [1, 2, 3, 4]);
  release();
  await (await result).complete;
  assert.deepEqual(requests, [1, 2, 3, 4, 5]);
});
