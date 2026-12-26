import { searchMarketItems } from "./badge-prices.js";
import { FOIL_SUFFIX } from "../utils/badge.js";

const KEY = "stch_market_watchlist";
export const WATCH_LIMIT = 200;

export function cardKey(name) {
  return name.replace(FOIL_SUFFIX, "");
}

export function groupCards(items) {
  const groups = new Map();
  for (const item of items) {
    const name = item?.marketHashName;
    if (String(item?.appid ?? 753) !== "753" || typeof name !== "string" || !name.trim()) {
      throw Error("无法读取物品列表");
    }
    const key = cardKey(name);
    const row = groups.get(key);
    if (!row) {
      groups.set(key, { marketHashName: name,
        category: item.category === "emoticon" || item.category === "background" ? item.category : "card",
        displayName: cardKey(String(item.displayName || "")).replace(/ \(闪亮\)$/, ""),
        hours: item.hours, other: typeof item.other === "string" && cardKey(item.other) === key && (item.other === key) !== (name === key) ? item.other : undefined });
    } else if ((row.marketHashName === key) !== (name === key)) row.other = name;
  }
  return [...groups.values()];
}

export function readWatchlist() {
  const raw = GM_getValue(KEY, null);
  if (raw == null || raw === "") return [];
  const data = typeof raw === "string" ? JSON.parse(raw) : raw;
  const items = Array.isArray(data) ? data : data?.schemaVersion === 1 && data.items;
  if (!Array.isArray(items) || items.length > WATCH_LIMIT) throw Error("无法读取物品列表");
  return groupCards(items);
}

export function saveWatchlist(items) {
  GM_setValue(KEY, JSON.stringify({ schemaVersion: 1, items }));
}

const classes = { card: "item_class_2", background: "item_class_3", emoticon: "item_class_4" };

export async function gameItems(id, category, queue) {
  const items = new Map();
  let start = 0;
  do {
    const data = await searchMarketItems({
      appid: 753, filters: { Game: ["app_" + id], item_class: [classes[category]] }, start, count: 100,
    }, queue);
    if (data?.eResult !== 1 || data.start !== start || !Array.isArray(data.results)
      || !Number.isSafeInteger(data.total_count)) throw Error("无法读取物品");
    for (const row of data.results) {
      const item = row.asset_description;
      const name = row.strHash;
      if (item?.appid === 753 && name === item.market_hash_name && typeof name === "string" && name.startsWith(id + "-")) {
        items.set(name, item.name || name);
      }
    }
    start += data.results.length;
    if (start >= data.total_count) return items;
    if (!data.results.length || queue.stopped) throw Error("无法读取物品");
  } while (true);
}
