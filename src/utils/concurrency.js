import { DEFAULT_CONFIG, normalizeConcurrency } from "../config.js";

export function getHtmlRequestConcurrency(cfg) {
  if (cfg?.parallelOrderPricingEnabled === false) return 1;
  return normalizeConcurrency(cfg?.parallelOrderPricingConcurrency, DEFAULT_CONFIG.parallelOrderPricingConcurrency);
}

export function getOtherRequestConcurrency(cfg) {
  if (cfg?.parallelOtherRequestsEnabled === false) return 1;
  return normalizeConcurrency(cfg?.parallelOtherRequestsConcurrency, DEFAULT_CONFIG.parallelOtherRequestsConcurrency);
}

export function createRequestQueuePool(concurrency, createQueue) {
  const size = Math.max(1, Math.floor(Number(concurrency)) || 1);
  const entries = Array.from({ length: size }, (_, index) => ({ index }));
  const waiting = [];
  let stopped = false;
  function dispatch() {
    while (waiting.length) {
      const entry = entries.find(item => !item.busy && !item.queue?.stopped);
      if (!stopped && !entry && entries.some(item => item.busy)) return;
      const { send, resolve, reject } = waiting.shift();
      if (stopped || !entry) {
        stopped = true;
        reject({ status: 0, error: "stopped" });
        continue;
      }
      entry.busy = true;
      Promise.resolve().then(() => send(entry)).finally(() => {
        entry.busy = false;
        dispatch();
      }).then(resolve, reject);
    }
  }
  return {
    get stopped() { return stopped; },
    get hasIdleSlot() {
      return !stopped && entries.some(entry => !entry.queue?.stopped && !entry.busy);
    },
    fetch(url, options, isCancelled) {
      return new Promise((resolve, reject) => {
        const send = entry => {
          if (stopped || isCancelled?.()) throw { status: 0, error: stopped ? "stopped" : "skipped" };
          entry.queue ??= createQueue(entry.index);
          return entry.queue.fetch(url, options, isCancelled);
        };
        waiting.push({ send, resolve, reject });
        dispatch();
      });
    },
    stop() {
      stopped = true;
      entries.forEach(entry => entry.queue?.stop());
      dispatch();
    },
  };
}

export async function runWithConcurrency(items, concurrency, operation) {
  let nextIndex = 0;
  const worker = async () => {
    while (nextIndex < items.length) {
      const index = nextIndex++;
      await operation(items[index], index);
    }
  };
  const count = Math.min(Math.max(1, concurrency), items.length);
  await Promise.all(Array.from({ length: count }, () => worker()));
}

export function createBadgePriceScheduler(overviewQueue) {
  let overviewTail = Promise.resolve();
  return async function scanListings(cards, concurrency, htmlQueue, isCancelled, priceOne, signal, confirmed) {
    const jobs = [];
    let failure;
    let settled = 0;
    let releaseTail;
    const scanCard = card => new Promise(releaseListing => {
      if (isCancelled()) return releaseListing();
      const cardQueue = {
        fetch(url, options) {
          if (options?.requestPolicy !== "priceoverview") {
            return htmlQueue.fetch(url, { ...options, signal }, isCancelled);
          }
          if (isCancelled()) return Promise.reject({ status: 0, error: "skipped" });
          releaseListing();
          const response = overviewTail.then(() => {
            if (isCancelled()) throw { status: 0, error: "skipped" };
            return overviewQueue.fetch(url, options, isCancelled);
          });
          // Apply this card's price and threshold decision before starting another fallback.
          overviewTail = job;
          return response;
        },
      };
      const job = Promise.resolve().then(() => priceOne(card, cardQueue))
        .catch(error => { failure ??= error; })
        .finally(() => { settled++; releaseListing(); });
      jobs.push(job);
      if (jobs.length === cards.length) releaseTail?.();
    });
    // Give an expensive set a chance to cross the threshold before opening all slots.
    const sampleSize = !confirmed && concurrency > 1 ? Math.min(2, Math.ceil(concurrency / 2)) : 0;
    await Promise.all(cards.slice(0, sampleSize).map(scanCard));
    const scanRemaining = () => !isCancelled() && runWithConcurrency(cards.slice(sampleSize), concurrency, scanCard);
    const finish = () => Promise.all(jobs).then(() => { if (failure) throw failure; });
    // If every sample needs a fallback, only this set waits for the first result.
    if (sampleSize && sampleSize < cards.length && !settled && jobs.length) {
      return { complete: Promise.race(jobs).then(scanRemaining).then(finish) };
    }
    // Once the last listing is queued, spare slots can take the next badge's sample.
    if (concurrency > 1 && !isCancelled() && jobs.length < cards.length) {
      const queued = new Promise(resolve => { releaseTail = resolve; });
      const remaining = scanRemaining();
      await Promise.race([queued, remaining]);
      return { complete: remaining.then(finish) };
    }
    await scanRemaining();
    return { complete: finish() };
  };
}
