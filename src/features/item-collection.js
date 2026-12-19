import { selectionText } from "../utils/format.js";
import { getProcessingMode, state } from "../state.js";
import {
  addItemCollectionEntries,
  isItemCollectionHealthy,
  removeItemCollectionEntries,
} from "../services/item-collection.js";
import {
  getSelectedSurplusResults,
  renderSurplusResults,
} from "./surplus.js";
import {
  getSelectedGrindResults,
  renderGrindResults,
} from "./grind.js";
import { enableTileDragSelection } from "../ui/checkbox-drag.js";
import { updateAllActionStates } from "../ui/action-state.js";
import { appendEmptyState, appendInventoryTileText, createInventoryTile, setStatusText } from "../utils/dom.js";
import { pruneSelection } from "../utils/selection.js";
import {
  processingModeIncludesCards,
  processingModeIncludesDecorations,
} from "../services/processing-mode.js";

const CATEGORY_LABELS = {
  card: "卡牌",
  background: "背景",
  emoticon: "表情",
};

function setCollectionStatus(message, type = "") {
  setStatusText("stch-collection-status", message, type);
}

export function collectSelectedProcessingItems() {
  const mode = getProcessingMode();
  if (mode === "market") return;
  const selected = [
    ...(processingModeIncludesCards(mode) ? getSelectedSurplusResults() : []),
    ...(processingModeIncludesDecorations(mode) ? getSelectedGrindResults() : []),
  ];
  if (selected.length === 0) return;
  const result = addItemCollectionEntries(selected.map(item => ({
    ...item,
    category: item.category || "card",
    itemName: item.itemName || item.cardName || item.marketHashName,
  })));
  if (!result.ok) {
    setCollectionStatus(result.error, "err");
    return;
  }
  state.selectedSurplusResults = new Set();
  state.selectedGrindResults = new Set();
  renderSurplusResults();
  renderGrindResults();
  renderItemCollection();
  setCollectionStatus(`已添加 ${result.added} 项收藏`, "ok");
  updateAllActionStates();
}

export function removeSelectedCollectionItems() {
  const selected = state.selectedItemCollection;
  if (selected.size === 0) return;
  const result = removeItemCollectionEntries(selected);
  if (!result.ok) {
    setCollectionStatus(result.error, "err");
    return;
  }
  state.selectedItemCollection = new Set();
  renderItemCollection();
  renderSurplusResults();
  renderGrindResults();
  setCollectionStatus(`已移除 ${result.removed} 项收藏`, "ok");
  updateAllActionStates();
}

export function setAllItemCollectionSelection(selected) {
  state.selectedItemCollection = new Set(
    selected ? (state.itemCollectionItems || []).map(item => item.key) : []
  );
  renderItemCollection();
}

export function renderItemCollection() {
  const list = document.getElementById("stch-collection-list");
  if (!list) return;
  const items = state.itemCollectionItems || [];
  pruneSelection(state.selectedItemCollection, items, item => item.key);

  enableTileDragSelection(list, {
    isSelected: tile => state.selectedItemCollection.has(tile.dataset.key),
    setSelected: (tile, selected) => {
      if (selected) state.selectedItemCollection.add(tile.dataset.key);
      else state.selectedItemCollection.delete(tile.dataset.key);
    },
    onSelectionChange: renderItemCollectionSummary,
  });
  list.innerHTML = "";
  list.classList.add("stch-inventory-grid");

  if (!isItemCollectionHealthy()) {
    appendEmptyState(list, "收藏数据已损坏；为保护物品，出售和分解已停用");
  } else if (items.length === 0) {
    appendEmptyState(list, "暂无收藏");
  } else {
    for (const item of items) {
      const label = item.itemName || item.marketHashName;
      const tile = createInventoryTile({
        key: item.key,
        selected: state.selectedItemCollection.has(item.key),
        title: [item.gameName, label].filter(Boolean).join("\n"),
        imageUrl: item.imageUrl,
        label,
        className: "stch-collection-tile",
      });
      appendInventoryTileText(tile, "span", "stch-inv-badge stch-inv-badge-left", CATEGORY_LABELS[item.category] || "物品");
      appendInventoryTileText(tile, "div", "stch-inv-name", label || "未知物品");
      list.appendChild(tile);
    }
  }
  renderItemCollectionSummary();
}

export function renderItemCollectionSummary() {
  const total = state.itemCollectionItems?.length || 0;
  const selected = state.selectedItemCollection?.size || 0;
  const summary = document.getElementById("stch-collection-summary");
  if (summary) {
    summary.parentElement.hidden = !total;
    summary.textContent = total ? `共 ${total} 件` + selectionText(selected, " · ") : "";
  }
  const selectAll = document.getElementById("stch-collection-select-all");
  if (selectAll) {
    selectAll.textContent = total > 0 && selected === total ? "取消全选" : "全选";
    selectAll.disabled = !total;
  }
  const remove = document.getElementById("stch-collection-remove");
  if (remove) remove.disabled = !selected || !isItemCollectionHealthy();
}

export function activateItemCollectionTab() {
  renderItemCollection();
}
