import { state } from "../state.js";
import { getWalletForPricing } from "./market-wallet.js";
import { RequestQueue } from "../request/queue.js";
import { getActiveCurrencyContext, getCurrencyContextById, parseCurrencyAmount } from "./currency.js";
import { getSteamId } from "../utils/steam.js";
import { fetchMarketListing, readMarketPage } from "../parsers/market-listing.js";
import { normalizeListingOrderbook } from "./market-data.js";
import { persistMarketObservations } from "./market-observations.js";
import { parseActiveBuyOrdersResponse } from "./active-buy-orders.js";

export const NO_BUY_ORDERS_ERROR_CODE = "STCH_NO_BUY_ORDERS";

export function isMarketQuoteFresh(observedAt) {
  const age = Date.now() - observedAt;
  return age >= 0 && age < 5000;
}

function createNoBuyOrdersError() {
  const error = new Error("暂无最高求购价");
  error.code = NO_BUY_ORDERS_ERROR_CODE;
  return error;
}

export function isNoBuyOrdersError(error) {
  return error?.code === NO_BUY_ORDERS_ERROR_CODE;
}

export function getOrderCurrencyContext() {
  const context = getActiveCurrencyContext() || getCurrencyContextById(state.cfg.currencyId);
  if (context?.verified) return context;

  throw new Error("无法确认 Steam 钱包币种");
}

export function getOrderWalletRules(queue) {
  return getWalletForPricing(queue, true);
}

export function getCurrencyMarketKey(marketHashName, currencyId = getOrderCurrencyContext().currencyId, appid = 753) {
  return JSON.stringify([String(currencyId), String(appid), String(marketHashName || "")]);
}

function createMarketQueue() {
  return new RequestQueue(state, null, null, { stopPredicate: () => false });
}

export async function fetchActiveBuyOrderSnapshot(queue = null) {
  const ownedQueue = queue ? null : createMarketQueue();
  const requestQueue = queue || ownedQueue;
  try {
    const account = getSteamId();
    if (!account) throw new Error("Steam 会话或币种已改变");
    const currencyContext = await getWalletForPricing(requestQueue);
    const orders = [];
    const diagnostics = [];
    const seen = new Set();
    let total, pageSize;
    for (let page = 0; ; page++) {
      const response = await requestQueue.fetch(
        `https://steamcommunity.com/market/buyorders?p=${page + 1}`,
        { cache: "no-store" }
      );
      const { user, queries } = readMarketPage(response?.text);
      if (user?.logged_in !== true || user.steamid !== account || getSteamId() !== account
        || (await getWalletForPricing(requestQueue)).currencyId !== currencyContext.currencyId) {
        throw new Error("Steam 会话或币种已改变");
      }
      // Steam's count-only query can use a different page size from the details.
      const [query, duplicate] = queries.filter(q => {
        const key = q?.queryKey;
        return Array.isArray(key) && key[0] === "buyorders" && key[1]?.bCountOnly === false && key[2] === page;
      });
      const size = query?.queryKey[3];
      if (duplicate || query?.state?.status !== "success" || !Number.isSafeInteger(size) || size <= 0) {
        throw new Error("Steam 未返回现有订购单");
      }
      pageSize ??= size;
      const result = parseActiveBuyOrdersResponse(query.state, { currencyContext, seen });
      total ??= result.total;
      const remaining = total - page * pageSize;
      if (size !== pageSize || total !== result.total || result.count !== Math.min(remaining, pageSize)) {
        throw new Error("Steam 未返回现有订购单");
      }
      orders.push(...result.orders);
      diagnostics.push(...result.diagnostics);
      if (remaining <= pageSize) return { account, orders, diagnostics };
    }
  } finally {
    ownedQueue?.stop();
  }
}

export function getPendingOrderExpectedQuantity(marketHashName) {
  const cacheKey = getCurrencyMarketKey(marketHashName);
  const pending = state.pendingOrderQuantities.get(cacheKey);
  if (!pending) return 0;
  if (Date.now() - pending.createdAt > 2 * 60 * 1000) {
    state.pendingOrderQuantities.delete(cacheKey);
    return 0;
  }
  return pending.expectedQuantity;
}

function readBidPrice(snapshot, currencyId, fallbackToAsk = false) {
  if (!snapshot) throw new Error("商品页缺少买卖盘数据");
  if (!Number.isInteger(snapshot.currency) || snapshot.currency <= 0) {
    throw new Error("商品页缺少有效币种");
  }
  if (snapshot.currency !== currencyId) {
    throw new Error(`商品页币种不一致 (${snapshot.currency}/${currencyId})`);
  }
  if (snapshot.noBuyOrders) {
    if (fallbackToAsk) {
      const ask = snapshot.lowestSellCents;
      return snapshot.sellOrderCount !== 0 && Number.isSafeInteger(ask) && ask > 0 ? ask : null;
    }
    throw createNoBuyOrdersError();
  }
  if (!(Number.isSafeInteger(snapshot.highestBuyCents) && snapshot.highestBuyCents > 0)) {
    throw new Error("商品页缺少可用的最高求购价格");
  }
  return snapshot.highestBuyCents;
}

function cacheBid(cacheKey, snapshot, fetchedAt) {
  state.highestBuyPrices.set(cacheKey, { priceCents: snapshot.highestBuyCents, fetchedAt });
}

export async function fetchHighestBuyPrice(marketHashName, queue = null, options = {}) {
  const currencyContext = getOrderCurrencyContext();
  const appid = options.appid || "753";
  const cacheKey = getCurrencyMarketKey(marketHashName, currencyContext.currencyId, appid);
  const cached = state.highestBuyPrices.get(cacheKey);
  if (cached?.priceCents > 0 && isMarketQuoteFresh(cached.fetchedAt)) return cached.priceCents;

  const ownedQueue = queue ? null : createMarketQueue();
  const requestQueue = queue || ownedQueue;
  try {
    const { snapshot: listingSnapshot } = await fetchMarketListing(requestQueue, marketHashName, {
      appid, includeHistory: false,
    });
    const observedAt = Date.now();
    const price = readBidPrice(listingSnapshot, currencyContext.currencyId, options.fallbackToAsk);
    if (!price) return null;
    const record = normalizeListingOrderbook(listingSnapshot, {
      appid, marketHashName, currencyId: currencyContext.currencyId,
      currencyCode: currencyContext.code, observedAt,
    });
    if (record) options.onRecord?.(record);
    if (record && options.persistMarketCache !== false) persistMarketObservations(record);
    cacheBid(cacheKey, listingSnapshot, observedAt);
    return price;
  } finally {
    ownedQueue?.stop();
  }
}

export async function fetchMarketOrderDepth(marketHashName, queue = null, options = {}) {
  const currencyContext = getOrderCurrencyContext();
  const appid = options.appid || "753";
  const cacheKey = getCurrencyMarketKey(marketHashName, currencyContext.currencyId, appid);
  const depthKey = options.sell ? `${cacheKey}:sell` : cacheKey;
  const cached = state.marketOrderDepths.get(depthKey);
  if (cached?.depth && isMarketQuoteFresh(cached.fetchedAt)) {
    return cached.depth;
  }

  const ownedQueue = queue ? null : createMarketQueue();
  const requestQueue = queue || ownedQueue;
  try {
    const { snapshot, depth } = await fetchMarketListing(requestQueue, marketHashName, {
      appid, includeHistory: !!options.sell, includeDepth: true, sell: options.sell,
    });
    if (!depth) {
      if (!options.sell) readBidPrice(snapshot, currencyContext.currencyId);
      throw new Error(`商品页缺少有效的完整${options.sell ? "卖" : "买"}单深度`);
    }
    if (depth.currencyId !== currencyContext.currencyId) {
      throw new Error(
        `商品页币种不一致 (${depth.currencyId}/${currencyContext.currencyId})`
      );
    }

    if (options.sell && snapshot.historyCurrency === depth.currencyId && snapshot.volume > 0) {
      depth.medianMinor = parseCurrencyAmount(snapshot.medianPriceMajor, currencyContext);
      depth.volume = snapshot.volume;
    }
    const observedAt = Date.now();
    const record = normalizeListingOrderbook({
      eCurrency: depth.currencyId,
      amtMaxBuyOrder: depth.highestBuyMinor,
      amtMinSellOrder: depth.lowestSellMinor,
    }, {
      appid,
      marketHashName,
      currencyId: currencyContext.currencyId,
      currencyCode: currencyContext.code,
      observedAt,
    });
    if (record) options.onRecord?.(record);
    cacheBid(cacheKey, snapshot, observedAt);
    state.marketOrderDepths.set(depthKey, { depth, fetchedAt: observedAt });
    return depth;
  } finally {
    ownedQueue?.stop();
  }
}

