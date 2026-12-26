import { parseCompactBuyOrderLevels } from "../services/order-wall.js";

  const RECENT_HISTORY_SECONDS = 24 * 60 * 60;
  const HISTORY_LAG_TOLERANCE_SECONDS = 2 * 60 * 60;

  export function getMarketListingUrl(marketHashName, appid = 753) {
    return `https://steamcommunity.com/market/listings/${appid}/${encodeURIComponent(marketHashName)}`;
  }

  function parseCount(value) {
    if (value === null || value === undefined || value === "") return null;
    const count = typeof value === "number" ? value : Number(String(value).replace(/[\s,.'’]/g, ""));
    return Number.isSafeInteger(count) && count >= 0 ? count : null;
  }

  function parseNonnegativeNumber(value) {
    if (value === null || value === undefined || value === "") return null;
    const number = Number(value);
    return Number.isFinite(number) && number >= 0 ? number : null;
  }

  function isExplicitZero(value) {
    return value === 0 || (typeof value === "string"
      && /^[+-]?(?:0+(?:\.0*)?|\.0+)(?:e[+-]?\d+)?$/i.test(value.trim()));
  }

  export function readMarketPage(listingHtml) {
    const html = String(listingHtml || "");
    const ssrDataMatch = html.match(
      /<script\b(?=[^>]*\sid\s*=\s*["']valve-ssr-data["'])(?=[^>]*\stype\s*=\s*["']application\/json["'])[^>]*>([\s\S]*?)<\/script\s*>/i
    );
    if (!ssrDataMatch) return { queries: [] };
    try {
      const envelope = JSON.parse(ssrDataMatch[1]);
      const queryData = JSON.parse(envelope?.renderContext?.queryData);
      return { user: envelope.UserConfig, loaders: envelope.loaderData, queries: Array.isArray(queryData?.queries) ? queryData.queries : [] };
    } catch (_) {
      return { queries: [] };
    }
  }

  function getDescriptionImageUrl(description) {
    const icon = String(description?.icon_url_large || description?.icon_url || "").trim();
    if (!icon) return "";
    if (/^https?:\/\//i.test(icon)) return icon;
    return `https://community.fastly.steamstatic.com/economy/image/${icon}`;
  }

  export function parseRecentPriceHistory(history, now = Date.now() / 1000) {
    if (!Array.isArray(history?.prices)) return null;

    const points = [];
    let cutoff = Math.floor(now) - RECENT_HISTORY_SECONDS - HISTORY_LAG_TOLERANCE_SECONDS;
    for (const rawPoint of history.prices) {
      const time = parseCount(rawPoint?.time);
      if (!time) return null;
      if (time <= cutoff) continue;
      points.push({
        time,
        price: parseNonnegativeNumber(rawPoint?.price_median),
        purchases: parseCount(rawPoint?.purchases),
      });
      cutoff = Math.max(cutoff, time - RECENT_HISTORY_SECONDS);
    }
    const recent = points.filter(point => point.time > cutoff);
    if (recent.some(point => !point.price || !point.purchases)) return null;
    const volume = recent.reduce((sum, point) => sum + point.purchases, 0);
    let medianPriceMajor = null;
    if (volume > 0) {
      let cumulative = 0;
      const midpoint = volume / 2;
      for (const point of recent.sort((left, right) => left.price - right.price)) {
        cumulative += point.purchases;
        if (cumulative >= midpoint) {
          medianPriceMajor = point.price;
          break;
        }
      }
    }
    return {
      historyCurrency: parseCount(history.ecurrency),
      medianPriceMajor,
      volume,
    };
  }

  function getListingData(listingHtml, marketHashName, options) {
    const { queries } = readMarketPage(listingHtml);
    const appid = String(options.appid ?? 753);
    function find(type) {
      return queries.find(query => {
        const key = query?.queryKey;
        return Array.isArray(key) && key[0] === "market" && key[1] === type
          && String(key[2]) === appid && key[3] === marketHashName;
      })?.state?.data;
    }
    return {
      orderbook: find("orderbook"),
      description: find("description"),
      recentHistory: options.includeHistory !== false ? parseRecentPriceHistory(find("pricehistory")) : null,
    };
  }

  function parseMarketListingSnapshot({ orderbook, description, recentHistory }) {
    const highestBuyCents = parseNonnegativeNumber(orderbook?.amtMaxBuyOrder);
    const lowestSellCents = parseNonnegativeNumber(orderbook?.amtMinSellOrder);
    const currency = parseNonnegativeNumber(orderbook?.eCurrency);
    if (!orderbook && !description && !recentHistory) return null;
    return {
      highestBuyCents,
      lowestSellCents,
      currency,
      noBuyOrders: isExplicitZero(orderbook?.cBuyOrders)
        && (orderbook?.amtMaxBuyOrder == null || isExplicitZero(orderbook.amtMaxBuyOrder))
        && (orderbook?.rgCompactBuyOrders === undefined
          || (Array.isArray(orderbook.rgCompactBuyOrders) && orderbook.rgCompactBuyOrders.length === 0)),
      sellOrderCount: parseCount(
        orderbook?.cSellOrders ?? orderbook?.sell_order_count
      ),
      displayName: String(description?.name || "").trim(),
      imageUrl: getDescriptionImageUrl(description),
      ...(recentHistory || {}),
    };
  }

  export function parseMarketListingSnapshotFromHtml(listingHtml, marketHashName, options = {}) {
    return parseMarketListingSnapshot(getListingData(listingHtml, marketHashName, options));
  }

  export function parseMarketOrderbookFromListingHtml(listingHtml, marketHashName) {
    const snapshot = parseMarketListingSnapshotFromHtml(
      listingHtml,
      marketHashName,
      { includeHistory: false }
    );
    if (!snapshot || snapshot.highestBuyCents === null) return null;
    return snapshot;
  }

  export function parseMarketOrderDepth(orderbook, { sell }) {
    const levelsKey = sell ? "rgCompactSellOrders" : "rgCompactBuyOrders";
    if (!orderbook) return null;
    const highestBuyMinor = parseCount(orderbook.amtMaxBuyOrder);
    const lowestSellValue = parseCount(orderbook.amtMinSellOrder);
    const bestPriceMinor = sell ? lowestSellValue : highestBuyMinor;
    const currencyId = parseCount(orderbook.eCurrency);
    if (!bestPriceMinor || !currencyId) return null;
    const levels = parseCompactBuyOrderLevels(orderbook[levelsKey], {
      sell,
      expectedBestPriceMinor: bestPriceMinor,
    });
    if (!levels) return null;
    const buyOrderCount = parseCount(orderbook.cBuyOrders);
    const sellOrderCount = parseCount(orderbook.cSellOrders);
    const count = sell ? sellOrderCount : buyOrderCount;
    if (
      count !== null
      && levels.reduce((sum, level) => sum + level.quantity, 0) !== count
    ) return null;
    return {
      currencyId,
      highestBuyMinor,
      lowestSellMinor: lowestSellValue && lowestSellValue > 0 ? lowestSellValue : null,
      buyOrderCount,
      sellOrderCount,
      [sell ? "sellLevels" : "buyLevels"]: levels,
    };
  }

  export function parseMarketOrderDepthFromListingHtml(listingHtml, marketHashName, options = {}) {
    return parseMarketOrderDepth(getListingData(listingHtml, marketHashName, { ...options, includeHistory: false }).orderbook, options);
  }

  export function parseMarketListingWithDepthFromHtml(listingHtml, marketHashName, options = {}) {
    const data = getListingData(listingHtml, marketHashName, options);
    return { snapshot: parseMarketListingSnapshot(data), depth: parseMarketOrderDepth(data.orderbook, options) };
  }

  export async function fetchOrderbook(marketHashName, queue, appid = 753) {
    const params = new URLSearchParams({ q: "Load", qp: JSON.stringify([appid, marketHashName]) });
    const reply = await queue.fetch("https://steamcommunity.com/market/orderbook?" + params, {
      requestPolicy: "default", headers: { "x-valve-request-type": "queryAction" },
    });
    if (reply?.status >= 400) throw reply;
    const result = reply?.data?.data;
    if (result?.success === true) return result.data;
  }

  export async function fetchMarketListing(queue, marketHashName, options = {}) {
    const appid = Number(options.appid ?? 753);
    const page = await queue.fetch(getMarketListingUrl(marketHashName, appid) + "?l=english", { requestPolicy: "default" });
    if (page?.status >= 400) throw page;
    const data = getListingData(page?.text, marketHashName, {
      ...options, includeHistory: options.includeDepth || options.includeHistory,
    });
    if (!data.orderbook && data.description?.market_bucket_group_id && data.description.market_hash_name === marketHashName) {
      data.orderbook = await fetchOrderbook(marketHashName, queue, appid);
    }
    const depth = options.includeDepth ? parseMarketOrderDepth(data.orderbook, options) : null;
    if (depth && data.recentHistory?.historyCurrency === depth.currencyId) {
      depth.volume = data.recentHistory.volume;
    }
    if (options.includeHistory === false) data.recentHistory = null;
    return { snapshot: parseMarketListingSnapshot(data), depth };
  }

  export function getMarketHashNameFromLink(link) {
    const href = link?.getAttribute("href") || link?.href || "";
    const match = href.match(/\/market\/listings\/753\/(.+?)(?:\?|#|$)/);
    if (!match) return "";
    try {
      return decodeURIComponent(match[1]);
    } catch (_) {
      return match[1];
    }
  }
