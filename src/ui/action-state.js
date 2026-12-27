import { state } from "../state.js";
import { getSelectedOrderResults } from "../services/result-info.js";
import { selectionText } from "../utils/format.js";

const byId = id => document.getElementById("stch-" + id);

function disable(id, disabled) {
  const node = byId(id);
  if (node && node.disabled !== disabled) node.disabled = disabled;
}

function show(id, visible) {
  const node = byId(id);
  if (node && node.hidden !== !visible) node.hidden = !visible;
}

function updateTask(id, running, blocked) {
  const button = byId(id);
  if (!button) return;
  if (running !== button.hasAttribute("data-idle")) {
    if (running) {
      button.dataset.idle = button.textContent;
      button.textContent = "停止";
    } else {
      button.textContent = button.dataset.idle;
      delete button.dataset.idle;
    }
    button.classList.toggle("alt", running);
  }
  disable(id, !running && blocked);
}

export function updateCraftActionState() {
  const busy = state.craftScanning || state.craftActionRunning;
  const blocked = isIndependentProbeBlocked(busy);
  const max = state.cfg.craftMode === "max";
  const hasPlan = state.craftResults.some(r => r.selected && r.maxCraftable > 0 && (max || parseInt(r.craftCount, 10) > 0));
  updateTask("craft-scan-btn", busy, blocked);
  show("craft-actions", state.craftResults.length);
  show("craft-one-btn", !max);
  for (const id of ["craft-one-btn", "craft-max-btn", "craft-clear-btn"]) disable(id, blocked || !state.craftResults.length);
  disable("craft-submit-btn", !hasPlan || blocked);
  disable("craft-mode", blocked);
}

export function updateSurplusActionState() {
  const busy = state.surplusScanning || state.grindScanning;
  const blocked = isPriceOverviewProbeBlocked(busy);
  updateTask("surplus-scan-btn", busy, blocked);
  for (const id of ["inventory-app", "surplus-only-marketable", "surplus-only-recommended", "grind-reserve-copies", "grind-include-points-shop", "surplus-item-mode", "surplus-keep-max-level-cards"]) {
    disable(id, blocked);
  }

  const list = byId("processing-list");
  const selectable = ".stch-inv-tile:not([aria-disabled])";
  const hasItems = list?.querySelector(selectable);
  const selectAll = byId("surplus-select-all-btn");
  show("surplus-action-buttons", hasItems);
  const shared = isSharedActionBusy();
  if (selectAll) {
    selectAll.textContent = hasItems && !list.querySelector(selectable + ":not(.selected)") ? "取消全选" : "全选";
    disable("surplus-select-all-btn", !hasItems || shared);
  }
  const disabled = shared || !(state.selectedSurplusResults.size + state.selectedGrindResults.size);
  disable("surplus-sell-btn", disabled || isPriceOverviewGroupBusy());
  disable("surplus-gem-btn", disabled);
  disable("surplus-collect-btn", disabled);
  for (const id of ["surplus-sell-price-source", "surplus-sell-price-adjustment", "surplus-include-foil"]) disable(id, shared);
}

export function isSharedActionBusy() {
  return state.scanning
    || state.recalculationRunning
    || state.orderSubmissionRunning
    || state.orderActionRunning
    || state.activeOrdersLoading
    || state.activeOrderPriceQueryRunning
    || state.activeOrdersCancelling
    || state.historyRefreshing
    || state.craftScanning
    || state.craftActionRunning
    || state.surplusActionRunning
    || state.surplusScanning
    || state.grindScanning;
}

export function isWriteActionBusy() {
  return state.activeOrdersCancelling
    || state.surplusActionRunning;
}

export function isPriceOverviewGroupBusy() {
  return state.scanning
    || state.orderActionRunning
    || state.historyRefreshing
    || state.surplusScanning
    || state.grindScanning
    || state.activeOrderPriceQueryRunning
    || state.recalculationRunning
    || state.sidebarPriceRefreshing;
}

export function isPriceOverviewProbeBlocked(ownBusy = false) {
  return Boolean(ownBusy) || isPriceOverviewGroupBusy() || isWriteActionBusy();
}

export function isIndependentProbeBlocked(ownBusy = false) {
  return Boolean(ownBusy) || isWriteActionBusy();
}

function updateSelectionActions(prefix, total, selected) {
  show(prefix + "bulk-actions", total);
  disable(prefix + "recalculate-btn", !selected || isPriceOverviewGroupBusy());
  disable(prefix + "submit-orders-btn", !selected || state.orderSubmissionRunning);
  const all = byId(prefix ? "order-select-all" : "result-select-all");
  if (all) {
    all.disabled = !total;
    all.checked = total > 0 && selected === total;
    all.indeterminate = selected > 0 && selected < total;
  }
}

export function updateBulkActionState() {
  const selected = state.selectedResults.size;
  const count = byId("selected-count");
  if (count) count.textContent = selectionText(selected);
  updateSelectionActions("", state.results.length, selected);
  updateTask("scan-btn", state.scanning, isPriceOverviewProbeBlocked());
  show("skip-btn", state.scanning);
  updateOrderActionState();
}

export function updateOrderActionState() {
  updateSelectionActions("order-", state.orderResults.length, getSelectedOrderResults().length);
  const blocked = isPriceOverviewProbeBlocked(state.orderActionRunning);
  disable("order-add-btn", blocked);
  byId("winter-add")?.setAttribute("aria-disabled", String(blocked));
}

export function updateActiveOrdersActionState() {
  const busy = isSharedActionBusy();
  const activeOrderBusy = state.activeOrdersLoading || state.activeOrderPriceQueryRunning;
  const refreshBlocked = isIndependentProbeBlocked(activeOrderBusy);
  const priceQueryBlocked = isPriceOverviewProbeBlocked(activeOrderBusy);
  const selectedGroups = state.activeBuyOrderGroups.filter(group => (
    state.selectedActiveBuyOrderGroups.has(group.key)
  ));
  const count = byId("active-orders-selected-count");
  if (count) count.textContent = selectionText(selectedGroups.length);
  show("active-order-actions", state.activeBuyOrderGroups.length);
  disable("active-orders-refresh", refreshBlocked);
  disable("active-orders-cancel-selected", busy || !selectedGroups.length);
  disable("active-orders-relist", busy || !selectedGroups.some(group => group.suggestedMinor));
  disable("active-orders-query-prices", priceQueryBlocked || !selectedGroups.length);
}

export function updateAllActionStates() {
  updateBulkActionState();
  updateCraftActionState();
  updateSurplusActionState();
  updateActiveOrdersActionState();
  disable("history-refresh", !state.historyRefreshing && isPriceOverviewProbeBlocked());
  disable("sidebar-refresh", isPriceOverviewGroupBusy());
  disable("settings-reset", isSharedActionBusy() || state.sidebarPriceRefreshing);
  disable("experimental-pricing", isSharedActionBusy());
  disable("pricing-bias", !state.cfg.experimentalPricing || isSharedActionBusy());
}
