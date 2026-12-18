// Steam may keep a submitted listing in inventory until mobile confirmation.
const inventories = new Map();

export function getSubmittedAssets(inventory) {
  return inventories.get(inventory);
}

function deductProcessed(item, asset, amount) {
  const card = item.category === "card";
  const countKey = card ? "surplusCount" : "quantity";
  const selectedKey = card ? "selectedAmount" : "amount";
  asset.originalAmount ??= asset.amount;
  asset[selectedKey] -= amount;
  asset.processed = asset[selectedKey] === 0;
  item.processedQuantity = (item.processedQuantity || 0) + amount;
  item[countKey] -= amount;
  item.processed = item[countKey] === 0;
  item.inventoryCount -= amount;
  if (asset.marketable) item.marketableCount -= amount;
  if (item.totalGems) item.totalGems -= (asset.gemValue || item.gemValue || 0) * amount;
}

export function summarizeProcessingItem(item) {
  item.inventoryCount ??= item.quantity;
  item.marketableCount = 0;
  item.totalGems = 0;
  for (const asset of item.assets) {
    const amount = asset.selectedAmount ?? asset.amount;
    if (asset.marketable) item.marketableCount += amount;
    item.totalGems += amount * (asset.gemValue || item.gemValue || 0);
    if (asset.pendingQuantity) deductProcessed(item, asset, asset.pendingQuantity);
  }
  return item;
}

export function recordProcessedAsset(steamId, item, asset, amount) {
  const key = `${steamId}/${item.marketAppid || "753"}/${asset.contextid || "6"}`;
  if (!inventories.has(key)) inventories.set(key, new Map());
  const quantity = (asset.pendingQuantity || 0) + amount;
  inventories.get(key).set(asset.assetid, { quantity, remaining: (asset.originalAmount ?? asset.amount) - quantity });
  asset.pendingQuantity = quantity;
  deductProcessed(item, asset, amount);
}
