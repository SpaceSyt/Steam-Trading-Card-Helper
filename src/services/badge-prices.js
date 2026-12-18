import { parseCurrencyAmount } from "./currency.js";

const PAGE_SIZE = 100;

// Search supplies asks, not recent sales. Only complete sets can be ruled out here.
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
  const params = new URLSearchParams({ q: "Search", qp: JSON.stringify([query]) });
  const { data } = await queue.fetch("https://steamcommunity.com/market/actions?" + params, {
    headers: { "x-valve-request-type": "queryAction" },
  });
  const page = data?.data;
  const rows = page?.results;
  if (page?.eResult !== 1 || page.start !== 0 || !Array.isArray(rows)) return;
  if (page.total_count !== rows.length) return { totals: new Map(), time: Date.now() };

  const groups = new Map(batch.map(b => [b.appid, new Map()]));
  for (const row of rows) {
    if (row?.eCurrency !== currency.currencyId) return;
    const name = row.strHash;
    const id = typeof name === "string" && /^([0-9]+)-.+/.exec(name)?.[1];
    const cards = groups.get(id);
    if (!cards) continue;
    const item = row.asset_description;
    const ask = parseCurrencyAmount(row.strMinSellSubtotal, currency);
    if (item?.appid !== 753 || item.commodity !== true || item.market_hash_name !== name
      || /\(Foil(?: Trading Card)?\)$/.test(name) !== batch[0].isFoil
      || cards.has(name) || !(row.cSellOrders > 0) || !(ask > 0)) {
      groups.delete(id);
    } else cards.set(name, ask);
  }
  const totals = new Map();
  for (const { appid, totalInSet } of batch) {
    const cards = groups.get(appid);
    if (cards?.size !== totalInSet) continue;
    let total = 0;
    for (const price of cards.values()) total += price;
    if (Number.isSafeInteger(total)) totals.set(appid, total);
  }
  return { totals, time: Date.now() };
}

// Keep at most one window of searches ahead of the current badge.
export function createSetPriceLookup(badges, currency, queue, concurrency, eligible) {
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
            if (count + b.totalInSet > PAGE_SIZE) break;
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
    else if (Date.now() - page.time < 5 * 60 * 1000) return page.totals.get(b.appid);
  };
}
