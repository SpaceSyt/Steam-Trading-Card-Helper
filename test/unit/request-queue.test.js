import assert from "node:assert/strict";
import test, { afterEach } from "node:test";

import { RequestQueue } from "../../src/request/queue.js";
import {
  getPriceOverviewRateState,
  reservePriceOverviewRequest,
  resetPriceOverviewRateState,
} from "../../src/request/price-overview-rate.js";

const PRICE_URL = "https://steamcommunity.com/market/priceoverview/?fixture=1";
const ORDINARY_URL = "https://steamcommunity.com/profiles/1/badges/?p=1";

class ManualTimers {
  constructor() {
    this.time = 0;
    this.nextId = 1;
    this.tasks = new Map();
  }

  now() {
    return this.time;
  }

  setTimeout(callback, delay = 0) {
    const id = this.nextId++;
    this.tasks.set(id, {
      callback,
      dueAt: this.time + Math.max(0, Number(delay) || 0),
    });
    return id;
  }

  clearTimeout(id) {
    this.tasks.delete(id);
  }

  advanceBy(ms) {
    const target = this.time + Math.max(0, Number(ms) || 0);
    while (true) {
      const next = [...this.tasks.entries()]
        .filter(([, task]) => task.dueAt <= target)
        .sort((left, right) => left[1].dueAt - right[1].dueAt)[0];
      if (!next) break;
      const [id, task] = next;
      this.tasks.delete(id);
      this.time = task.dueAt;
      task.callback();
    }
    this.time = target;
  }

  get pendingCount() {
    return this.tasks.size;
  }
}

function response(status, body = { success: status >= 200 && status < 300 }) {
  const text = JSON.stringify(body);
  return {
    status,
    ok: status >= 200 && status < 300,
    text: async () => text,
  };
}

function capture(promise) {
  return promise.then(
    value => ({ status: "fulfilled", value }),
    reason => ({ status: "rejected", reason })
  );
}

async function flushUntil(predicate, description) {
  for (let index = 0; index < 100; index++) {
    if (predicate()) return;
    await Promise.resolve();
  }
  assert.fail(`Timed out waiting for ${description}`);
}

function createQueue({
  fetchImpl,
  timers,
  state = null,
  onStatus = null,
  stopPredicate = () => false,
}) {
  return new RequestQueue(
    state,
    onStatus,
    null,
    {
      fetch: fetchImpl,
      timer: timers,
      stopPredicate,
    }
  );
}

function assertStoppedAndClean(queue) {
  assert.equal(queue.stopped, true);
  assert.equal(queue.running, false);
  assert.equal(queue.cooling, false);
  assert.equal(queue._consecutive429, 0);
  assert.equal(queue._currentJob, null);
  assert.equal(queue._currentController, null);
  assert.equal(queue._waiters.size, 0);
  assert.equal(queue.queue.length, 0);
}

afterEach(resetPriceOverviewRateState);

test("text responses preserve HTML and multipart bodies while JSON values still decode", async () => {
  for (const [text, data] of [
    ["  <!doctype html>", null], ["--boundary\r\nContent-Range: bytes 0-3/4", null],
    [" -23", -23], ['{"success":true}', { success: true }], ["[]", []],
  ]) {
    const queue = createQueue({ fetchImpl: async () => ({ ok: true, status: 200, text: async () => text }) });
    assert.deepEqual(await queue.fetch(ORDINARY_URL), { status: 200, text, data });
    queue.stop();
  }
});

test("skipping a priceoverview retry keeps its remaining 429 cooldown for the next card", async () => {
  const timers = new ManualTimers();
  const state = { skipCurrent: false };
  const calls = [];
  const queue = createQueue({ timers, state, fetchImpl: async url => {
    calls.push([url, timers.now()]);
    return response(calls.length === 1 ? 429 : 200);
  } });
  const first = capture(queue.fetch(PRICE_URL));
  await flushUntil(() => queue.cooling, "first card cooldown");
  state.skipCurrent = true;
  timers.advanceBy(250);
  assert.equal((await first).reason.status, 429);
  state.skipCurrent = false;
  const secondUrl = PRICE_URL + "&card=2";
  const second = queue.fetch(secondUrl);
  await flushUntil(() => queue.cooling, "second card cooldown");
  timers.advanceBy(59749);
  await flushUntil(() => timers.pendingCount > 0, "last cooldown tick");
  assert.equal(calls.length, 1);
  timers.advanceBy(1);
  await second;
  assert.deepEqual(calls, [[PRICE_URL, 0], [secondUrl, 60000]]);
  queue.stop();
});

test("discarding a waiting quote preserves the full overview window for its replacement", async () => {
  const timers = new ManualTimers();
  for (let i = 0; i < 20; i++) assert.equal(reservePriceOverviewRequest(0), 0);
  const calls = [];
  const queue = createQueue({ timers, fetchImpl: async url => {
    calls.push([url, timers.now()]);
    return response(200);
  } });
  let discarded = false;
  const old = capture(queue.fetch(PRICE_URL, {}, () => discarded));
  await flushUntil(() => queue.cooling, "old quote waiting");
  discarded = true;
  timers.advanceBy(250);
  assert.equal((await old).status, "rejected");
  const replacement = PRICE_URL + "&current=1";
  const next = queue.fetch(replacement);
  await flushUntil(() => queue.cooling, "new quote waiting");
  timers.advanceBy(59749);
  await flushUntil(() => timers.pendingCount > 0, "last cooldown tick");
  assert.equal(calls.length, 0);
  timers.advanceBy(1);
  await next;
  assert.deepEqual(calls, [[replacement, 60000]]);
  assert.equal(getPriceOverviewRateState(timers.now()).count, 1);
  queue.stop();
});

test("a scoped stop predicate ignores another feature's stop flag", async () => {
  const state = {
    stopRequested: false,
    craftStopRequested: true,
    cfg: {},
  };
  const queue = createQueue({
    state,
    fetchImpl: async () => response(200),
    stopPredicate: currentState => currentState.stopRequested,
  });

  const result = await queue.fetch(ORDINARY_URL);
  assert.equal(result.status, 200);
  queue.stop();
});

test("stop interrupts the shared priceoverview cooldown without later status writes", async () => {
  const timers = new ManualTimers();
  const statuses = [];
  for (let index = 0; index < 20; index++) reservePriceOverviewRequest(timers.now());
  const queue = createQueue({
    timers,
    fetchImpl: async () => response(200),
    onStatus: text => statuses.push(text),
  });

  const result = capture(queue.fetch(PRICE_URL));
  await flushUntil(() => queue.cooling, "proactive cooldown to begin");
  assert.match(statuses.at(-1), /^主动冷却中/);
  assert.equal(timers.pendingCount, 1);

  const statusCountAtStop = statuses.length;
  queue.stop();
  await result;
  await flushUntil(() => !queue.running, "the stopped queue to become idle");
  timers.advanceBy(120000);
  await Promise.resolve();

  assert.equal(statuses.length, statusCountAtStop);
  assert.equal(timers.pendingCount, 0);
  assertStoppedAndClean(queue);
});

test("stop interrupts a 429 wait and rejects the active and queued jobs", async () => {
  const timers = new ManualTimers();
  const statuses = [];
  let fetchCalls = 0;
  const queue = createQueue({
    timers,
    fetchImpl: async () => {
      fetchCalls++;
      return response(429);
    },
    onStatus: text => statuses.push(text),
  });

  const active = capture(queue.fetch(PRICE_URL));
  const queued = capture(queue.fetch(ORDINARY_URL));
  await flushUntil(() => queue.cooling, "429 cooldown to begin");
  assert.match(statuses.at(-1), /^429 限流冷却中/);

  const statusCountAtStop = statuses.length;
  queue.stop();
  const [activeResult, queuedResult] = await Promise.all([active, queued]);
  await flushUntil(() => !queue.running, "the 429 queue to become idle");
  timers.advanceBy(120000);
  await Promise.resolve();

  assert.deepEqual(activeResult, {
    status: "rejected",
    reason: { status: 0, error: "stopped" },
  });
  assert.deepEqual(queuedResult, {
    status: "rejected",
    reason: { status: 0, error: "stopped" },
  });
  assert.equal(fetchCalls, 1);
  assert.equal(statuses.length, statusCountAtStop);
  assert.equal(timers.pendingCount, 0);
  assertStoppedAndClean(queue);
});

test("stop aborts an active fetch and settles even if the transport is pending", async () => {
  const timers = new ManualTimers();
  let activeSignal = null;
  let abortEvents = 0;
  const queue = createQueue({
    timers,
    fetchImpl: (_url, options) => new Promise((_resolve, reject) => {
      activeSignal = options.signal;
      activeSignal?.addEventListener("abort", () => {
        abortEvents++;
        reject(new Error("aborted by test transport"));
      }, { once: true });
    }),
  });

  const request = capture(queue.fetch(ORDINARY_URL));
  await flushUntil(() => activeSignal != null, "fetch to receive an AbortSignal");
  assert.equal(activeSignal.aborted, false);

  queue.stop();
  const result = await request;
  await flushUntil(() => !queue.running, "the active request to unwind");

  assert.deepEqual(result, {
    status: "rejected",
    reason: { status: 0, error: "stopped" },
  });
  assert.equal(activeSignal.aborted, true);
  assert.equal(abortEvents, 1);
  assertStoppedAndClean(queue);
});

test("scan workers share one pause, then retry only failed reads", async () => {
  const timer = new ManualTimers();
  const calls = [];
  const options = {
    timer, scanCooldown: { until: 0 },
    fetch(url) {
      calls.push([url, timer.now()]);
      if (!timer.now()) {
        if (url === PRICE_URL) return response(403);
        throw new TypeError("Failed to fetch");
      }
      return response(200);
    },
  };
  const queues = Array.from({ length: 3 }, () => new RequestQueue(null, null, null, options));
  const first = queues[0].fetch(ORDINARY_URL);
  const second = queues[1].fetch(PRICE_URL);
  await flushUntil(() => timer.pendingCount === 2, "concurrent retry waits");
  const third = queues[2].fetch("next");
  await flushUntil(() => timer.pendingCount === 3, "new work paused");
  timer.advanceBy(1499);
  await flushUntil(() => timer.pendingCount === 3, "last millisecond");
  assert.equal(calls.length, 2);
  timer.advanceBy(1);
  await Promise.all([first, second, third]);
  assert.deepEqual(calls.slice(2).sort(), [[ORDINARY_URL, 1500], [PRICE_URL, 1500], ["next", 1500]].sort());
  assert.equal(getPriceOverviewRateState(timer.now()).count, 2);
  queues.forEach(queue => queue.stop());
});

test("scan retries respect Retry-After and stop after one retry", async () => {
  const timer = new ManualTimers();
  let attempts = 0;
  const queue = new RequestQueue(null, null, null, {
    timer, scanCooldown: { until: 0 },
    fetch() {
      attempts++;
      return new Response("limited", { status: 429, headers: { "Retry-After": "3" } });
    },
  });
  const result = capture(queue.fetch(PRICE_URL));
  await flushUntil(() => timer.pendingCount, "rate limit pause");
  timer.advanceBy(2999);
  await flushUntil(() => timer.pendingCount, "server requested pause");
  assert.equal(attempts, 1);
  timer.advanceBy(1);
  await flushUntil(() => attempts === 2, "retry");
  assert.equal((await result).reason.status, 429);
  queue.stop();
});

test("scan retry excludes writes, permanent errors, and cancelled reads", async () => {
  const timer = new ManualTimers();
  let calls = 0;
  const queue = new RequestQueue(null, null, null, {
    timer, scanCooldown: { until: 0 },
    fetch(url) { calls++; return response(url === "missing" ? 404 : 503); },
  });
  assert.equal((await capture(queue.fetch("write", { method: "POST" }))).reason.status, 503);
  assert.equal((await capture(queue.fetch("missing"))).reason.status, 404);
  const controller = new AbortController();
  const skipped = capture(queue.fetch("skip", { signal: controller.signal }));
  await flushUntil(() => timer.pendingCount, "retry pause");
  controller.abort();
  timer.advanceBy(1500);
  assert.equal((await skipped).reason.status, 0);
  const stopped = capture(queue.fetch("stop"));
  await flushUntil(() => timer.pendingCount, "next pause");
  queue.stop();
  assert.equal((await stopped).reason.status, 0);
  assert.equal(calls, 4);
  assert.equal(timer.pendingCount, 0);
});

test("ordinary requests do not count, cool down, or retry 429 responses", async () => {
  const timers = new ManualTimers();
  const statuses = [];
  const fetchCalls = [];
  const queue = createQueue({
    timers,
    fetchImpl: async (url, options) => {
      fetchCalls.push({ url, options });
      return response(url.includes("ordinary-429") ? 429 : 200);
    },
    onStatus: text => statuses.push(text),
  });

  await queue.fetch(ORDINARY_URL, { headers: { Accept: "text/html" } });
  await flushUntil(() => !queue.running, "ordinary request to finish");

  await queue.fetch(PRICE_URL, {
    policy: "default",
    requestPolicy: "priceoverview",
    endpointPolicy: "priceoverview",
    credentials: "omit",
  });
  await flushUntil(() => !queue.running, "policy-overridden request to finish");

  const limited = await capture(queue.fetch(`${ORDINARY_URL}&ordinary-429=1`));
  await flushUntil(() => !queue.running, "ordinary 429 request to finish");

  assert.deepEqual(limited, {
    status: "rejected",
    reason: {
      status: 429,
      text: JSON.stringify({ success: false }),
      data: { success: false },
    },
  });
  assert.equal(fetchCalls.length, 3);
  assert.equal(fetchCalls[1].options.credentials, "omit");
  for (const { options } of fetchCalls) {
    assert.equal(Object.hasOwn(options, "policy"), false);
    assert.equal(Object.hasOwn(options, "requestPolicy"), false);
    assert.equal(Object.hasOwn(options, "endpointPolicy"), false);
  }
  assert.equal(queue._consecutive429, 0);
  assert.equal(getPriceOverviewRateState(timers.now()).count, 0);
  assert.equal(statuses.some(text => /冷却/.test(text)), false);
  assert.equal(timers.pendingCount, 0);
  queue.stop();
  assertStoppedAndClean(queue);
});

test("priceoverview retries 429 responses under its endpoint policy", async () => {
  const timers = new ManualTimers();
  let fetchCalls = 0;
  const queue = createQueue({
    timers,
    fetchImpl: async () => {
      fetchCalls++;
      return fetchCalls === 1
        ? response(429)
        : response(200, { success: true, retried: true });
    },
  });

  const pending = queue.fetch(PRICE_URL);
  await flushUntil(() => queue.cooling, "429 cooldown to begin");
  timers.advanceBy(60000);
  const result = await pending;
  await flushUntil(() => !queue.running, "retried request to finish");

  assert.equal(result.data.retried, true);
  assert.equal(fetchCalls, 2);
  assert.equal(queue._consecutive429, 0);
  assert.equal(getPriceOverviewRateState(timers.now()).count, 1);
  queue.stop();
  assertStoppedAndClean(queue);
});

test("a one-shot priceoverview request can disable 429 retries", async () => {
  const timers = new ManualTimers();
  let fetchCalls = 0;
  const queue = createQueue({
    timers,
    fetchImpl: async () => {
      fetchCalls++;
      return response(429);
    },
  });

  const result = await capture(queue.fetch(PRICE_URL, {
    requestPolicy: { base: "priceoverview", retry429: false },
  }));
  await flushUntil(() => timers.pendingCount, "overview interval");
  timers.advanceBy(500);
  await flushUntil(() => !queue.running, "one-shot request to finish");

  assert.equal(result.status, "rejected");
  assert.equal(result.reason.status, 429);
  assert.equal(fetchCalls, 1);
  assert.equal(queue.cooling, false);
  assert.equal(getPriceOverviewRateState(timers.now()).count, 1);
  queue.stop();
});

test("priceoverview starts are spaced by 500 ms without pacing ordinary requests", async () => {
  const timers = new ManualTimers();
  const calls = [];
  const queue = createQueue({ timers, fetchImpl: async () => {
    calls.push(timers.now());
    return response(200);
  } });
  await queue.fetch(ORDINARY_URL);
  await queue.fetch(PRICE_URL);
  const second = queue.fetch(PRICE_URL);
  await flushUntil(() => timers.pendingCount, "overview pacing");
  timers.advanceBy(499);
  await flushUntil(() => timers.pendingCount, "remaining millisecond");
  assert.deepEqual(calls, [0, 0]);
  timers.advanceBy(1);
  await second;
  assert.deepEqual(calls, [0, 0, 500]);
  assert.equal(getPriceOverviewRateState(timers.now()).count, 2);
  queue.stop();
});

test("new queues share the same priceoverview request count", async () => {
  const timers = new ManualTimers();
  const oldQueue = createQueue({
    timers,
    fetchImpl: async () => response(200),
  });

  await oldQueue.fetch(PRICE_URL);
  oldQueue.stop();
  await flushUntil(() => !oldQueue.running, "old queue to stop");
  assertStoppedAndClean(oldQueue);
  assert.equal(timers.pendingCount, 0);

  let newFetchCalls = 0;
  const newQueue = createQueue({
    timers,
    fetchImpl: async () => {
      newFetchCalls++;
      return response(200, { success: true, queue: "new" });
    },
  });
  const result = await newQueue.fetch(PRICE_URL);
  await flushUntil(() => timers.pendingCount, "overview interval");
  timers.advanceBy(500);
  await flushUntil(() => !newQueue.running, "new queue request to finish");

  assert.equal(result.data.queue, "new");
  assert.equal(newFetchCalls, 1);
  assert.equal(newQueue.stopped, false);
  assert.equal(newQueue.cooling, false);
  assert.equal(getPriceOverviewRateState(timers.now()).count, 2);
  assert.equal(timers.pendingCount, 0);

  newQueue.stop();
  assertStoppedAndClean(newQueue);
});
