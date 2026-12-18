export function getHtmlRequestConcurrency(cfg) {
  if (cfg?.parallelOrderPricingEnabled !== true) return 1;
  const value = Math.floor(Number(cfg.parallelOrderPricingConcurrency));
  return Number.isFinite(value) ? Math.min(20, Math.max(1, value)) : 4;
}

export function getOtherRequestConcurrency(cfg) {
  if (cfg?.parallelOtherRequestsEnabled === false) return 1;
  const value = Math.floor(Number(cfg?.parallelOtherRequestsConcurrency));
  return Number.isFinite(value) ? Math.min(20, Math.max(1, value)) : 8;
}

export function createRequestQueuePool(concurrency, createQueue) {
  const size = Math.max(1, Math.floor(Number(concurrency)) || 1);
  const entries = Array.from({ length: size }, (_, index) => ({
    index,
    queue: null,
    pending: 0,
  }));
  let stopped = false;
  return {
    get stopped() {
      return stopped;
    },
    get hasIdleSlot() {
      return !stopped && entries.some(entry => !entry.queue?.stopped && !entry.pending);
    },
    fetch(url, options, isCancelled) {
      if (stopped) return Promise.reject({ status: 0, error: "stopped" });
      let target = null;
      for (const entry of entries) {
        if (entry.queue?.stopped) continue;
        if (!target || entry.pending < target.pending) target = entry;
      }
      if (!target) {
        stopped = true;
        return Promise.reject({ status: 0, error: "stopped" });
      }
      if (!target.queue) target.queue = createQueue(target.index);
      const send = () => {
        if (stopped || isCancelled?.()) throw { status: 0, error: stopped ? "stopped" : "skipped" };
        return target.queue.fetch(url, options, isCancelled);
      };
      target.pending++;
      const request = (target.tail || Promise.resolve()).then(send, send);
      target.tail = request;
      return request.finally(() => { if (!--target.pending) target.tail = null; });
    },
    stop() {
      stopped = true;
      entries.forEach(entry => entry.queue?.stop());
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
  return async function scanListings(cards, concurrency, htmlQueue, isCancelled, priceOne, signal) {
    const jobs = [];
    let failure;
    let settled = 0;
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
    });
    // Give an expensive set a chance to cross the threshold before opening all slots.
    const sampleSize = concurrency > 1 ? Math.min(2, Math.ceil(concurrency / 2)) : 0;
    await Promise.all(cards.slice(0, sampleSize).map(scanCard));
    const scanRemaining = () => !isCancelled() && runWithConcurrency(cards.slice(sampleSize), concurrency, scanCard);
    const finish = () => Promise.all(jobs).then(() => { if (failure) throw failure; });
    // If every sample needs a fallback, only this set waits for the first result.
    if (sampleSize && sampleSize < cards.length && !settled && jobs.length) {
      return { complete: Promise.race(jobs).then(scanRemaining).then(finish) };
    }
    await scanRemaining();
    return { complete: finish() };
  };
}
