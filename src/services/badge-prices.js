import { parseRecentPriceHistory } from "../parsers/market-listing.js";
import { parseCurrencyAmount } from "./currency.js";

const PAGE_SIZE = 100;

export const SCAN_QUOTE_TTL = 5 * 60 * 1000;

export function isScanQuoteFresh(time) {
  const age = Date.now() - time;
  return age >= 0 && age < SCAN_QUOTE_TTL;
}

export function matchesSetQuote(quote, info) {
  return quote && quote.currencyId === info.currencyId && isScanQuoteFresh(quote.time)
    && info.cards.length === quote.cards.size && info.cards.every(card => quote.cards.has(card.marketHashName))
    && new Set(info.cards.map(card => card.marketHashName)).size === quote.cards.size;
}

export async function searchMarketItems(query, queue) {
  const params = new URLSearchParams({ q: "Search", qp: JSON.stringify([query]) });
  const { data } = await queue.fetch("https://steamcommunity.com/market/actions?" + params, {
    headers: { "x-valve-request-type": "queryAction" },
  });
  return data?.data;
}

export function searchAsk(row, currency) {
  if (row?.eCurrency !== currency.currencyId || !(row.cSellOrders > 0)) return;
  const subtotal = String(row.strMinSellSubtotal || "");
  return parseCurrencyAmount(currency.code === "USD" ? subtotal.replace(/^US(?=\$)/, "")
    : currency.code === "CNY" ? subtotal.replace(/^CN(?=[¥￥])/, "") : subtotal, currency);
}

// Search supplies asks, not recent sales. Only keep complete sets.
async function searchSets(batch, currency, queue) {
  const query = {
    appid: 753,
    filters: {
      Game: batch.map(b => "app_" + b.appid),
      item_class: ["item_class_2"],
      cardborder: [batch[0].isFoil ? "cardborder_1" : "cardborder_0"],
    },
    price: { eCurrency: currency.currencyId },
    start: 0,
    count: PAGE_SIZE,
  };
  const page = await searchMarketItems(query, queue);
  const rows = page?.results;
  if (page?.eResult !== 1 || page.start !== 0 || !Array.isArray(rows)) return;
  const time = Date.now();
  if (page.total_count !== rows.length) return new Map();

  const groups = new Map(batch.map(b => [b.appid, new Map()]));
  for (const row of rows) {
    if (row?.eCurrency !== currency.currencyId) return;
    const name = row.strHash;
    const id = typeof name === "string" && /^([0-9]+)-.+/.exec(name)?.[1];
    const cards = groups.get(id);
    if (!cards) continue;
    const item = row.asset_description;
    const ask = searchAsk(row, currency);
    if (item?.appid !== 753 || item.commodity !== true || item.market_hash_name !== name
      || /\(Foil(?: Trading Card)?\)$/.test(name) !== batch[0].isFoil
      || cards.has(name) || !(ask > 0)) {
      groups.delete(id);
    } else cards.set(name, ask);
  }
  const quotes = new Map();
  for (const { appid, totalInSet } of batch) {
    const cards = groups.get(appid);
    if (cards?.size !== totalInSet) continue;
    let total = 0;
    for (const price of cards.values()) total += price;
    if (Number.isSafeInteger(total)) quotes.set(appid, { total, cards, time, currencyId: currency.currencyId });
  }
  return quotes;
}

// Keep at most one window of searches ahead of the current badge.
export function createSetPriceLookup(badges, currency, queue, concurrency, eligible = () => true) {
  let end = 0;
  let disabled = false;
  const pending = new Map();
  return async index => {
    if (index >= end && !disabled && !queue.stopped && currency.verified) {
      pending.clear();
      end = index;
      for (let i = 0; i < concurrency && end < badges.length; i++) {
        const batch = [];
        let count = 0;
        while (end < badges.length) {
          const b = badges[end];
          if (b.totalInSet > 0 && b.totalInSet <= PAGE_SIZE && eligible(b)) {
            if (count + b.totalInSet > PAGE_SIZE || (batch.length && b.isFoil !== batch[0].isFoil)) break;
            count += b.totalInSet;
            batch.push(b);
          }
          end++;
        }
        if (!batch.length) break;
        const response = searchSets(batch, currency, queue).catch(() => null);
        for (const b of batch) pending.set(b, response);
      }
    }
    const b = badges[index];
    const response = pending.get(b);
    if (!response) return;
    const page = await response;
    if (!page) disabled = true;
    const quote = page?.get(b.appid);
    if (quote && isScanQuoteFresh(quote.time)) return quote;
  };
}

// Steam sends the currency before a chronological series. A partial tail must
// include an older point so the 24-hour window cannot start inside the gap.
function readHistoryTail(text) {
  const parts = [...text.matchAll(/Content-Range: bytes (\d+)-(\d+)\/(\d+)\r?\n\r?\n([^\r\n]+)/gi)];
  if (parts.length !== 2) return;
  const [, start, end, size, head] = parts[0];
  const [, from, to, total, tail] = parts[1];
  if (start !== "0" || +end + 1 !== head.length || size !== total
    || +to + 1 !== +size || +from + tail.length !== +size) return;
  if (+from <= head.length) return JSON.parse(head.slice(0, +from) + tail).data;
  const currency = /^\{"data":\{"ecurrency":(\d+),"prices":\[/.exec(head);
  const first = tail.indexOf('{"time":');
  if (!currency || first < 0 || !tail.endsWith("]}}")) return;
  const prices = JSON.parse("[" + tail.slice(first, -2));
  if (!(prices[0]?.time <= Date.now() / 1000 - 26 * 3600)
    || prices.some((point, i) => i && point.time <= prices[i - 1].time)) return;
  return { ecurrency: Number(currency[1]), prices };
}

export async function fetchCardHistory(name, queue, full = false) {
  const params = new URLSearchParams({ q: "QueryPriceHistory", qp: JSON.stringify([753, name]) });
  const response = await queue.fetch("https://steamcommunity.com/market/actions?" + params, {
    headers: { "x-valve-request-type": "queryAction", ...(!full && { Range: "bytes=0-63,-4096" }) },
  });
  if (full) return response.status === 200 ? response.data?.data : null;
  const data = response.data?.data || (response.status === 206 && readHistoryTail(response.text));
  return parseRecentPriceHistory(data);
}
