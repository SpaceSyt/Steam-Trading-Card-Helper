import { estimateBooster } from "../services/item-recommendation.js";
import { readInventoryPages } from "../services/inventory-pages.js";
import { fetchItemTypeGemValue } from "../services/inventory.js";
import { getWalletForPricing } from "../services/market-wallet.js";
import { searchMarketItems, searchAsk } from "../services/badge-prices.js";
import { parseGameCardsHtml } from "../parsers/gamecards.js";
import { getGameCardsUrl } from "../utils/badge.js";
import {
  findDescriptionTag, getDescriptionKey, getCardGameAppid, getCardGameName, getAssetAmount,
  getDescriptionImageUrl, isTradingCardDescription, isFoilCardDescription, parseGooValueParams, parseGemValueFromDescription,
} from "../parsers/inventory.js";
import { getGemSackSellerNetCents } from "../utils/market-fees.js";
import { appendInventoryTileText, createInventoryTile, syncListChildren } from "../utils/dom.js";
import { formatMoney } from "../utils/format.js";
import { runWithConcurrency, getHtmlRequestConcurrency } from "../utils/concurrency.js";
import { state } from "../state.js";
import { loadSidebarGemPrice } from "../sidebar/gems.js";

async function loadPacks(steamId, queue) {
  const packs = new Map(), samples = new Map();
  for await (const page of readInventoryPages(steamId, queue)) {
    for (const asset of page.assets) {
      const d = page.descriptions.get(getDescriptionKey(asset));
      if (!d) continue;
      const id = getCardGameAppid(d);
      if (!id) continue;
      if (isTradingCardDescription(d) && !isFoilCardDescription(d)) {
        if (!samples.has(id)) samples.set(id, d);
        continue;
      }
      if (!findDescriptionTag(d, "item_class", "item_class_5")) continue;
      const count = getAssetAmount(asset) - (asset.pendingQuantity || 0);
      if (count <= 0) continue;
      const hash = d.market_hash_name;
      const sellable = Number(d.marketable) === 1;
      const key = id + ":" + sellable;
      if (!packs.has(key)) packs.set(key, {
        key, id, hash, sellable, count: 0, name: getCardGameName(d) || d.name || hash || id,
        imageUrl: getDescriptionImageUrl(d),
      });
      packs.get(key).count += count;
    }
  }
  return { packs: [...packs.values()], samples };
}

async function readSet(id, steamId, queue, wallet) {
  const [page, game] = await Promise.all([
    searchMarketItems({
      appid: 753, filters: { Game: ["app_" + id], item_class: ["item_class_2", "item_class_5"] },
      price: { eCurrency: wallet.currencyId }, start: 0, count: 100,
    }, queue),
    queue.fetch(getGameCardsUrl("https://steamcommunity.com/profiles/" + steamId, id, false, { language: "english" }))
      .then(r => parseGameCardsHtml(r.text, id, false)).catch(() => null),
  ]);
  if (page?.eResult !== 1 || page.start !== 0 || !Array.isArray(page.results) || page.total_count !== page.results.length) return {};
  const quotes = new Map();
  for (const row of page.results) {
    const name = row.strHash;
    const d = row.asset_description;
    if (typeof name !== "string" || !name.startsWith(id + "-") || d?.appid !== 753 || d.market_hash_name !== name) continue;
    if (quotes.has(name)) return {};
    quotes.set(name, row);
  }
  return { game, quotes };
}

async function cardGems(id, sample, name, queue, cache) {
  let params = parseGooValueParams(sample);
  const regular = parseGemValueFromDescription(sample);
  if (!params && name) {
    const query = new URLSearchParams({ q: "QueryDescription", qp: JSON.stringify([753, name]) });
    const reply = await queue.fetch("https://steamcommunity.com/market/actions?" + query, {
      headers: { "x-valve-request-type": "queryAction" },
    }).catch(() => null);
    const d = reply?.data?.data;
    if (d?.appid === 753 && d.market_hash_name === name && isTradingCardDescription(d)) params = parseGooValueParams(d);
  }
  if (params?.appid !== id || params.borderColor !== "0") return [regular];
  return Promise.all([
    regular || fetchItemTypeGemValue(params, queue, cache),
    fetchItemTypeGemValue({ ...params, borderColor: "1" }, queue, cache),
  ]);
}

export async function scanBoosters(steamId, queue, otherQueue, progress) {
  const { packs, samples } = await loadPacks(steamId, otherQueue);
  if (!packs.length || queue.stopped) return [];
  const wallet = await getWalletForPricing(queue, true);
  const sack = loadSidebarGemPrice(queue).then(q => getGemSackSellerNetCents(q.priceCents, wallet)).catch(() => null);
  const sets = new Map(), values = new Map();
  let done = 0;
  await runWithConcurrency(packs, getHtmlRequestConcurrency(state.cfg), async pack => {
    if (queue.stopped) return;
    const { id, hash } = pack;
    if (!sets.has(id)) sets.set(id, readSet(id, steamId, queue, wallet).catch(() => ({})));
    const { game, quotes } = await sets.get(id);
    const ask = pack.sellable && searchAsk(quotes?.get(hash), wallet);
    const cards = game?.cards || [];
    const rows = cards.map(c => quotes?.get(c.marketHashName) || quotes?.get(c.marketHashName + " (Trading Card)"));
    const matched = rows.length && rows.every(row => row?.asset_description?.commodity === true
      && row.strHash !== hash && !/\(Foil(?: Trading Card)?\)$/.test(row.strHash)) && new Set(rows).size === rows.length;
    const data = matched ? cards.map((card, i) => {
      const name = rows[i].strHash;
      const foil = quotes.get(name + " (Foil)") || quotes.get(name.replace(/ \(Trading Card\)$/, "") + " (Foil Trading Card)");
      return {
        ask: searchAsk(rows[i], wallet),
        foilAsk: foil?.asset_description.commodity === true ? searchAsk(foil, wallet) : null,
        missing: game.level < game.targetLevel && !card.owned,
      };
    }) : [];
    const gems = await cardGems(id, samples.get(id), matched && rows[0].strHash, otherQueue, values);
    Object.assign(pack, estimateBooster(data, ask, gems, await sack, wallet));
    progress(++done, packs.length, pack.name);
  });
  return packs;
}

export function renderBoosters(list, packs) {
  document.getElementById("stch-grind-summary").textContent = "";
  syncListChildren(list, packs.map(p => {
    if (p.tile) return p.tile;
    const unpack = p.best === "unpack";
    const detail = p.best ? `整包到手 ${formatMoney(p.pack)} · 拆包估值 ${formatMoney(p.unpack)}` : p.sellable ? "数据不足" : "不可售";
    const tile = createInventoryTile({ key: p.key, selected: false, label: p.name, imageUrl: p.imageUrl, title: p.name + "\n" + detail });
    tile.setAttribute("aria-disabled", "true");
    appendInventoryTileText(tile, "span", "stch-inv-badge", "x" + p.count);
    if (p.best) appendInventoryTileText(tile, "span", "stch-inv-badge stch-inv-badge-left " + (unpack ? "ok" : "info"),
      unpack ? "拆包" : "出售", detail);
    if (p.imageUrl) appendInventoryTileText(tile, "div", "stch-inv-name", p.name);
    p.tile = tile;
    return tile;
  }));
}
