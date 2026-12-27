import { fetchCardHistory, isScanQuoteFresh } from "./badge-prices.js";
import { parseCurrencyAmount } from "./currency.js";
import { fetchOrderbook, parseMarketOrderDepth, parseRecentPriceHistory } from "../parsers/market-listing.js";
import { calculateAutomaticBuyPrice, calculateAutomaticSellPrice } from "./order-wall.js";
import { getBuyerPriceForSellerReceive, getSellerReceiveForBuyerPrice } from "../utils/market-fees.js";
import { WINTER_SALE_APPID } from "./processing-mode.js";
import { pricingFoil } from "../utils/badge.js";

export const WINTER_MARKET_END = Date.parse("2027-02-03T18:00:00Z");

export function winterCard(name) {
  return name.startsWith(WINTER_SALE_APPID + "-");
}

// Steam returns medians by time bucket. Keep only the aggregates used by the row.
export function summarizeHistory(points, event, now = Date.now() / 1000) {
  if (!Array.isArray(points)) return;
  const last = points.at(-1);
  const end = Math.max(now - 7200, last?.time || 0);
  const periods = event ? [3, 6, 12, 24, 168, 720, 0] : [6, 24, 168, 720, 2160, 4320, 8760, 0];
  const ranges = [];
  let day = 0, medianPriceMajor, recent = 0, active = 0, activeRecent = 0;
  let i = points.length, volume = 0, low, high, lowAt, next = Infinity;
  for (const hours of periods) {
    const short = hours > 0 && hours <= 24;
    const cutoff = hours ? (short ? end : now) - hours * 3600 : 0;
    while (i && points[i - 1]?.time > cutoff) {
      const { time, price_median, purchases } = points[--i];
      if (!Number.isSafeInteger(time) || time >= next || time > now + 300
        || !Number.isSafeInteger(purchases) || purchases < 1
        || !Number.isFinite(price_median) || price_median <= 0) return;
      next = time;
      volume += purchases;
      if (time > end - 10800) {
        recent += purchases;
        activeRecent++;
      }
      const price = Math.round(price_median * 100);
      if (low == null || price < low) { low = price; lowAt = time; }
      if (high == null || price > high) high = price;
    }
    if (hours === 24) {
      day = volume;
      active = points.length - i;
      if (day) medianPriceMajor = parseRecentPriceHistory({ prices: points.slice(i) }, now)?.medianPriceMajor;
    }
    ranges.push({ hours, short, volume, low, high, lowAt });
  }
  if (i) return;
  const liquid = (day >= 48 && active >= 8) || (recent >= 60 && activeRecent >= 3);
  const defaultHours = liquid ? (event ? 6 : 24) : 720;
  return { defaultHours, day, medianPriceMajor, ranges, last: last && Math.round(last.price_median * 100), lastAt: last?.time };
}

async function readHistory(name, queue, currencyId) {
  const history = await fetchCardHistory(name, queue, true);
  if (history?.ecurrency !== currencyId) return;
  const summary = summarizeHistory(history.prices, winterCard(name));
  if (summary) summary.time = Date.now();
  return summary;
}

export async function fetchWatchQuote(name, queue, currency, cached, experimentalPricing = false, category = "card", pricingBias = 0) {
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
  const isFoil = category === "card" ? pricingFoil(name) : undefined;
  const options = { minimumPriceMinor, incrementMinor, experimentalPricing, isFoil, pricingBias };
  const buy = bids && calculateAutomaticBuyPrice({ ...bids, volume: history.day },
    { ...options, strategy: "aggressive" });
  const sell = asks && calculateAutomaticSellPrice({ ...asks, volume: history.day,
    medianMinor: experimentalPricing ? parseCurrencyAmount(history.medianPriceMajor, currency) : null },
    { ...options, strategy: "follow", feeContext: currency });
  let net = sell && getSellerReceiveForBuyerPrice(sell.finalPriceMinor, currency);
  let sale = net && getBuyerPriceForSellerReceive(net, currency);
  if (experimentalPricing && net && sale < sell.buyGuardMinor) {
    net += incrementMinor;
    sale = getBuyerPriceForSellerReceive(net, currency);
  }
  if (!experimentalPricing && net) sale = Math.max(sale, (bid || 0) + incrementMinor);
  return { history, bid, ask, experimentalPricing, pricingBias, effectiveBid: buy?.effectiveHighestBuyMinor,
    effectiveAsk: sell?.effectiveLowestSellMinor, buy: buy?.finalPriceMinor, sale, net,
    time: Date.now(), currencyId: currency.currencyId };
}
