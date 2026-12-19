import { fetchCardHistory, isScanQuoteFresh } from "./badge-prices.js";
import { fetchOrderbook, parseMarketOrderDepth } from "../parsers/market-listing.js";
import { calculateAutomaticBuyPrice, calculateAutomaticSellPrice } from "./order-wall.js";
import { getBuyerPriceForSellerReceive, getSellerReceiveForBuyerPrice } from "../utils/market-fees.js";
import { WINTER_SALE_APPID } from "./processing-mode.js";

export const WINTER_MARKET_END = Date.parse("2027-02-03T18:00:00Z");

export function winterCard(name) {
  return name.startsWith(WINTER_SALE_APPID + "-");
}

// Steam returns medians by time bucket. Keep only the aggregates used by the row.
export function summarizeHistory(points, event, now = Date.now() / 1000) {
  if (!Array.isArray(points)) return;
  const last = points.at(-1);
  const end = Math.max(now - 7200, last?.time || 0);
  let day = 0, recent = 0, active = 0, activeRecent = 0;
  for (let i = points.length - 1; i >= 0; i--) {
    if (!points[i]) return;
    const { time, purchases } = points[i];
    if (time <= end - 86400) break;
    day += purchases;
    active++;
    if (time > end - 10800) {
      recent += purchases;
      activeRecent++;
    }
  }
  const liquid = (day >= 48 && active >= 8) || (recent >= 60 && activeRecent >= 3);
  const periods = liquid ? event ? [3, 6, 12, 24, 0] : [6, 24, 168, 720, 0] : [720, 2160, 4320, 8760, 0];
  const ranges = [];
  let i = points.length, volume = 0, low, high, lowAt, next = Infinity;
  for (const hours of periods) {
    const cutoff = hours ? (liquid ? end : now) - hours * 3600 : 0;
    while (i && points[i - 1]?.time > cutoff) {
      const { time, price_median, purchases } = points[--i];
      if (!Number.isSafeInteger(time) || time >= next || time > now + 300
        || !Number.isSafeInteger(purchases) || purchases < 1
        || !Number.isFinite(price_median) || price_median <= 0) return;
      next = time;
      volume += purchases;
      if (!liquid) {
        const price = Math.round(price_median * 100);
        if (low == null || price < low) { low = price; lowAt = time; }
        if (high == null || price > high) high = price;
      }
    }
    ranges.push({ hours, volume, low, high, lowAt });
  }
  if (!i) return { liquid, day, ranges, last: last && Math.round(last.price_median * 100), lastAt: last?.time };
}

async function readHistory(name, queue, currencyId) {
  const history = await fetchCardHistory(name, queue, true);
  if (history?.ecurrency !== currencyId) return;
  const summary = summarizeHistory(history.prices, winterCard(name));
  if (summary) summary.time = Date.now();
  return summary;
}

export async function fetchWatchQuote(name, queue, currency, cached) {
  const reuse = cached?.currencyId === currency.currencyId && isScanQuoteFresh(cached.history.time);
  const [history, book] = await Promise.all([
    reuse ? cached.history : readHistory(name, queue, currency.currencyId),
    fetchOrderbook(name, queue),
  ]);
  if (!history || book?.eCurrency !== currency.currencyId) return;
  const { minimumBuyerMinor: minimumPriceMinor, incrementMinor } = currency;
  const bids = parseMarketOrderDepth(book, { sell: false });
  const asks = parseMarketOrderDepth(book, { sell: true });
  const bid = bids?.highestBuyMinor || asks?.highestBuyMinor;
  const ask = asks?.lowestSellMinor || bids?.lowestSellMinor;
  if ((!bids && book.cBuyOrders !== 0) || (!asks && book.cSellOrders !== 0)) return;
  const buy = bids && calculateAutomaticBuyPrice(bids, { strategy: "aggressive", minimumPriceMinor, incrementMinor });
  const sell = asks && calculateAutomaticSellPrice({ ...asks, volume: history.day },
    { strategy: "follow", minimumPriceMinor, incrementMinor });
  const net = history.liquid && sell && getSellerReceiveForBuyerPrice(sell.finalPriceMinor, currency);
  const sale = net && Math.max(getBuyerPriceForSellerReceive(net, currency), (bid || 0) + incrementMinor);
  return { history, bid, ask, effectiveBid: buy?.effectiveHighestBuyMinor,
    effectiveAsk: sell?.effectiveLowestSellMinor, buy: buy?.finalPriceMinor, sale, net,
    time: Date.now(), currencyId: currency.currencyId };
}
