import { unsafeWindow } from "../globals.js";
import { parseCommunityInventoryPage } from "../parsers/inventory.js";
import { getSubmittedAssets } from "./processed-assets.js";

// Snapshots belong to one processing batch; partial scans are never reused.
export async function* readInventoryPages(steamId, queue, options = {}) {
  const { snapshot, onPage, shouldStop = () => false, appid = "753", contextid = "6" } = options;
  const inventory = `${steamId}/${appid}/${contextid}`;
  if (snapshot?.complete && snapshot.inventory === inventory) {
    for (const page of snapshot.pages) {
      if (shouldStop()) return;
      yield page;
    }
    return;
  }
  if (snapshot) Object.assign(snapshot, { inventory, pages: [], complete: false });
  const submitted = getSubmittedAssets(inventory);
  const pending = submitted?.size
    ? new Map(Array.from(submitted, ([id, entry]) => [id, { entry, quantity: 0 }])) : null;
  let nextAssetId = "";
  const seenCursors = new Set();
  const seenAssets = new Set();
  let page = 0;
  do {
    if (shouldStop()) return;
    onPage?.(++page);
    const params = new URLSearchParams({
      l: unsafeWindow.g_strLanguage || "schinese",
      count: "2000",
    });
    if (nextAssetId) params.set("start_assetid", nextAssetId);
    const response = await queue.fetch(`https://steamcommunity.com/inventory/${inventory}?${params}`, { cache: "no-store" });
    const data = response?.data;
    if (data?.success !== 1 && data?.success !== true) {
      throw new Error(data?.Error || data?.error || "Steam 未返回可用库存数据");
    }
    const parsed = parseCommunityInventoryPage(data);
    if (!parsed.assets.length && (parsed.totalInventoryCount > 0 || nextAssetId || parsed.nextAssetId)) {
      throw new Error("库存分页数据不完整，请重新检测");
    }
    for (const asset of parsed.assets) {
      const id = String(asset.assetid || "");
      if (!id || seenAssets.has(id)) throw new Error("库存分页数据不完整，请重新检测");
      seenAssets.add(id);
      const match = pending?.get(id);
      if (!match) continue;
      const amount = Number(asset.amount);
      const { entry } = match;
      if (!Number.isSafeInteger(amount) || amount <= 0) throw new Error("库存分页数据不完整，请重新检测");
      match.quantity = Math.min(entry.quantity, Math.max(0, amount - entry.remaining));
      if (match.quantity) asset.pendingQuantity = match.quantity;
    }
    if (Number(data.more_items) === 1) {
      if (!/^\d+$/.test(parsed.nextAssetId) || seenCursors.has(parsed.nextAssetId)) {
        throw new Error("库存分页数据不完整，请重新检测");
      }
      seenCursors.add(parsed.nextAssetId);
    }
    snapshot?.pages.push(parsed);
    yield parsed;
    nextAssetId = parsed.nextAssetId;
  } while (nextAssetId);
  if (shouldStop()) return;
  if (pending) for (const [id, { entry, quantity }] of pending) {
    if (submitted.get(id) !== entry) continue;
    if (quantity) entry.quantity = quantity;
    else submitted.delete(id);
  }
  if (snapshot) snapshot.complete = true;
}
