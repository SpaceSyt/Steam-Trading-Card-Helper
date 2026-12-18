import { getWalletForPricing } from "../services/market-wallet.js";
import { priceCard } from "../parsers/price.js";
import { loadMarketCache } from "../services/market-cache.js";
import { persistMarketObservations } from "../services/market-observations.js";
import { RequestQueue } from "../request/queue.js";
import { createRequestQueuePool, getOtherRequestConcurrency } from "../utils/concurrency.js";
import { tradePriceKey } from "./trade-model.js";

export const TRADE_PRICE_TTL = 5 * 60 * 1000;

export function createTradePrices({ currencyContext, cfg = {}, onChange = () => {},
  queue = createRequestQueuePool(Math.min(4, getOtherRequestConcurrency(cfg)), () => new RequestQueue(cfg.requestInterval, { cfg })),
  cache = loadMarketCache(), now = Date.now, persist = persistMarketObservations } = {}) {
  const prices = new Map();
  const wanted = new Set();
  const observations = [];
  let active = 0;
  let stopped = false;
  let paused;
  let resume;
  let storageError = !cache.ok;
  let walletState = "idle";
  function readCachedPrices() {
    for (const record of cache.envelope?.records || []) {
      if (record.currencyId !== currencyContext?.currencyId || record.currencyCode !== currencyContext?.code
        || !Number.isSafeInteger(record.lowestSellMinor) || record.lowestSellMinor <= 0
        || record.observedAt > now() || now() - record.observedAt >= TRADE_PRICE_TTL) continue;
      const key = tradePriceKey(record, currencyContext.currencyId);
      if ((prices.get(key)?.observedAt ?? -1) < record.observedAt) {
        prices.set(key, { state: "priced", priceMinor: record.lowestSellMinor, observedAt: record.observedAt });
      }
    }
  }
  if (currencyContext?.verified) readCachedPrices();
  return {
    get currencyContext() { return currencyContext; },
    get storageError() { return storageError; },
    pause() {
      paused ??= new Promise(resolve => { resume = resolve; });
    },
    beginOffer() {
      // Both sides repopulate wanted synchronously before suspended requests resume.
      wanted.clear();
      resume?.();
      paused = resume = null;
    },
    get(item) {
      if (stopped) return { state: "missing" };
      if (!currencyContext?.verified) {
        if (currencyContext?.currencyId) return { state: "missing" };
        if (walletState === "idle") {
          walletState = "pending";
          void getWalletForPricing(queue).then(context => {
            currencyContext = context;
            readCachedPrices();
          }).catch(() => { walletState = "missing"; }).finally(() => { if (!stopped) onChange(); });
        }
        return { state: walletState };
      }
      const key = tradePriceKey(item, currencyContext.currencyId);
      wanted.add(key);
      const existing = prices.get(key);
      if (existing && (existing.state !== "priced" || now() - existing.observedAt < TRADE_PRICE_TTL)) return existing;
      const entry = { state: "pending" };
      prices.set(key, entry);
      active++;
      // A slot can disappear while its listing or fallback is still queued.
      let skipped = false;
      const itemQueue = {
        async fetch(url, options) {
          for (;;) {
            let wait;
            try {
              return await queue.fetch(url, options, () => {
                wait = paused;
                skipped = !wanted.has(key);
                return !!wait || skipped;
              });
            } catch (error) {
              if (!wait || skipped || stopped) throw error;
              // Resume the same request so a fallback can reuse its listing.
              await wait;
            }
          }
        },
      };
      void priceCard(item.marketHashName, itemQueue, {
        appid: item.appid, currencyContext, persistMarketCache: false,
        requestPolicy: { base: "priceoverview", retry429: false },
      }).then(result => {
        if (skipped) return prices.delete(key);
        const record = result.record;
        const price = record?.lowestSellMinor;
        if (result.outcome === "priced" && record?.currencyId === currencyContext.currencyId
          && record.currencyCode === currencyContext.code && Number.isSafeInteger(price) && price > 0) {
          Object.assign(entry, { state: "priced", priceMinor: price, observedAt: record.observedAt });
          observations.push(record);
        } else entry.state = "missing";
      }).catch(() => { entry.state = "missing"; }).finally(() => {
        active--;
        if (stopped) return;
        if (!active && observations.length) {
          try { storageError = !persist(observations.splice(0)).ok; }
          catch (_) { storageError = true; }
        }
        if (!active || wanted.has(key)) onChange();
      });
      return entry;
    },
    retry() {
      if (walletState === "missing") walletState = "idle";
      for (const [key, entry] of prices) if (entry.state === "missing") prices.delete(key);
      onChange();
    },
    stop() { stopped = true; resume?.(); queue.stop(); },
  };
}
