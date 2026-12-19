import { state } from "../state.js";
import { WINTER_SALE_APPID } from "../services/processing-mode.js";

import { createTextSpan, createCheckboxHit, createFrameScheduler, syncListChildren } from "../utils/dom.js";

import { getProfileUrl, getMarketMinimumPriceCents } from "../utils/steam.js";

import { formatMoney } from "../utils/format.js";

import { getBadgeTargetLevel, getBadgeUrlSuffix, isUnlimitedLevelBadge } from "../utils/badge.js";

import { getMinCardVolume, getResultKey, getSelectedOrderResults, getSelectedResults, setResultTarget } from "../services/result-info.js";

import { pruneOrderCache, upsertOrderResult, getOrderCacheAgeDays } from "../services/order-cache.js";

import { getMultibuyQuantity, openMultibuy } from "../features/multibuy.js";
import { getPendingOrderExpectedQuantity } from "../services/market-orders.js";

import { updateBulkActionState, updateOrderActionState } from "./action-state.js";

import { getActiveOrderPricingProfile } from "../config.js";
import { calculateResultPricingTotals } from "../services/pricing-estimate.js";
import { enableCheckboxDragSelection } from "./checkbox-drag.js";

  const pendingSelectionUpdates = new Set();
  const flushSelectionUpdates = createFrameScheduler(() => {
    if (pendingSelectionUpdates.has("order")) {
      updateOrderSummary({ prune: false });
      updateOrderActionState();
    }
    if (pendingSelectionUpdates.has("scan")) {
      updateSummary();
      updateBulkActionState();
    }
    pendingSelectionUpdates.clear();
  });

  function scheduleSelectionUpdate(source) {
    pendingSelectionUpdates.add(source);
    flushSelectionUpdates();
  }

  const rowResults = new WeakMap();

  function handleResultClick(event) {
    const info = rowResults.get(event.target.closest(".stch-game-row"));
    if (!info || event.target.closest(".stch-check, input")) return;
    if (event.target.closest(".stch-buy-link")) {
      event.stopPropagation();
      openMultibuy(info);
      return;
    }
    const profile = getProfileUrl();
    if (profile) window.open(`${profile}/gamecards/${info.appid}/${getBadgeUrlSuffix(info)}`, "_blank");
  }

  function handleResultChange(event) {
    const checkbox = event.target;
    if (!checkbox.matches(".stch-result-cb")) return;
    const info = rowResults.get(checkbox.closest(".stch-game-row"));
    if (!info) return;
    const order = event.currentTarget.id === "stch-order-list";
    const selected = order ? state.selectedOrderResults : state.selectedResults;
    const key = getResultKey(info);
    if (checkbox.checked) selected.add(key);
    else selected.delete(key);
    scheduleSelectionUpdate(order ? "order" : "scan");
  }

  function enableResultDragSelection(list) {
    list.addEventListener("click", handleResultClick);
    list.addEventListener("change", handleResultChange, true);
    enableCheckboxDragSelection(list, {
      checkboxSelector: ".stch-result-cb",
      activationSelector: ".stch-result-cb, .stch-check-hit, .stch-check",
      excludeSelector: "[id$='select-all']",
    });
  }

  export function setSummary(html) {
    const el = document.getElementById("stch-summary");
    if (el) el.innerHTML = html;
  }

  export function setSummaryVisibility(visible) {
    const row = document.getElementById("stch-summary-row");
    if (row) row.style.display = visible ? "" : "none";
  }

  function createHeader(order = false) {
    const sortKey = order ? "orderSortKey" : "sortKey";
    const sortAsc = order ? "orderSortAsc" : "sortAsc";
    const columns = [
      ["appid", "游戏ID"], ["name", "游戏名"], ["level", "等级"], ["cards", "卡牌"],
      ["cost", "单套补全"], ["full", "单套在售"], ["lv5", "目标估算"], ["drops", "掉落"],
    ];
    if (order) columns.push(["cached", "天数"]);
    const hdr = document.createElement("div");
    hdr.className = "stch-game-row stch-row-header";
    hdr.innerHTML = columns.map(([key, label]) => {
      const arrow = state[sortKey] === key ? (state[sortAsc] ? " ▲" : " ▼") : "";
      const help = key === "lv5" ? ` <span class="stch-sort-help" title="按整套中近期成交最少的卡牌标色&#10;绿色 ≥ 2，黄色 1，红色 0&#10;灰色表示含估价或数据不全，缺价显示 -">?</span>` : "";
      return `<span class="stch-${key === "cached" ? "order-cache-age" : key} stch-sortable" data-sort="${key}">${label}<span class="stch-sort-arrow">${arrow}</span>${help}</span>`;
    }).join("") + `
      <span class="stch-buy">手动购买</span>
      <label class="stch-check"><span class="stch-check-hit"><input id="stch-${order ? "order" : "result"}-select-all" class="stch-result-cb" type="checkbox" title="全选"></span></label>
    `;
    hdr.addEventListener("click", event => {
      const key = event.target.closest("[data-sort]")?.dataset.sort;
      if (!key) return;
      state[sortAsc] = state[sortKey] !== key || !state[sortAsc];
      state[sortKey] = key;
      if (order) renderOrderResults();
      else renderResults(true);
    });
    const selectAll = hdr.querySelector("input");
    selectAll.addEventListener("change", () => {
      const results = order ? state.orderResults : state.results;
      const selected = order ? state.selectedOrderResults : state.selectedResults;
      if (selectAll.checked) results.forEach(info => selected.add(getResultKey(info)));
      else selected.clear();
      for (const box of hdr.parentElement.querySelectorAll(".stch-result-cb")) box.checked = selectAll.checked;
      scheduleSelectionUpdate(order ? "order" : "scan");
    });
    return hdr;
  }

  function getSortedGameResults(results, sortKey, sortAsc) {
    if (!sortKey) return results;
    const sortValue = info => {
      switch (sortKey) {
        case "appid": return Number(info.appid);
        case "name": return info.gameName || "";
        case "cards": return ownedCards(info);
        case "cost": return info.hasIncompletePricing ? null : info.cheapestSetCostCents;
        case "full": return info.hasIncompletePricing ? null : info.fullSetCostCents;
        case "lv5": return info.hasIncompletePricing ? null : info.level5CostCents;
        case "drops": return info.dropsRemaining;
        case "cached": return -(info.cachedAt || 0);
        default: return info.level;
      }
    };
    return results.map(info => ({ info, value: sortValue(info) }))
      .sort(({ value: a }, { value: b }) => {
        if (a == null || b == null) return Number(a == null) - Number(b == null);
        const cmp = typeof a === "string" ? a.localeCompare(b, "zh") : a - b;
        return sortAsc ? cmp : -cmp;
      })
      .map(entry => entry.info);
  }

  function ownedCards(info) {
    return info.cards.reduce((sum, card) => sum + Math.min(card.owned, 1), 0);
  }

  export function renderResults(sorting = false) {
    const list = document.getElementById("stch-list");
    if (!list) return;
    enableResultDragSelection(list);
    const sorted = getSortedGameResults(state.results, state.sortKey, state.sortAsc);
    if (sorting) {
      const rows = new Map();
      for (const row of list.children) rows.set(rowResults.get(row), row);
      syncListChildren(list, [createHeader(), ...sorted.map(info => rows.get(info) || createDataRow(info))]);
    } else {
      const fragment = document.createDocumentFragment();
      if (sorted.length) fragment.appendChild(createHeader());
      for (const info of sorted) fragment.appendChild(createDataRow(info));
      list.replaceChildren(fragment);
    }
    updateBulkActionState();
    updateResultColumns();
  }

  const orderRows = new WeakMap();

  function winterSaleRow(foil) {
    const row = document.createElement("div");
    row.className = "stch-game-row";
    row.innerHTML = `<span class="stch-appid">${WINTER_SALE_APPID}${foil ? "（闪）" : ""}</span>
      <span class="stch-name">Winter Sale 2026</span>
      <span class="stch-buy"><a id="stch-winter-add" class="stch-buy-link" href="#">加入</a></span>
      <span class="stch-check"></span>`;
    return row;
  }

  export function renderOrderResults() {
    const list = document.getElementById("stch-order-list");
    if (!list || !document.getElementById("stch-tab-orders")?.classList.contains("active")) return;
    enableResultDragSelection(list);
    pruneOrderCache(true);
    const foil = document.getElementById("stch-order-manual-foil").checked;
    const activeOrderQuantities = new Map(state.activeBuyOrderGroups
      .filter(group => group.appid === "753")
      .map(group => [group.marketHashName, group.remainingQuantity]));
    const rows = [createHeader(true)];
    let winter;
    for (const info of getSortedGameResults(state.orderResults, state.orderSortKey, state.orderSortAsc)) {
      const row = createDataRow(info, activeOrderQuantities);
      if (info.appid === WINTER_SALE_APPID && info.isFoil === foil) winter = row;
      else rows.push(row);
    }
    rows.splice(1, 0, winter || winterSaleRow(foil));
    syncListChildren(list, rows);
    updateOrderSummary({ prune: false });
    setOrderSummaryVisibility(state.orderResults.length > 0);
    updateOrderActionState();
    updateResultColumns(true);
  }

  function createDataRow(info, activeOrderQuantities) {
    const selected = activeOrderQuantities ? state.selectedOrderResults : state.selectedResults;
    const key = getResultKey(info);
    let covered = false;
    if (activeOrderQuantities) {
      let requiresOrder = false;
      const fullyCovered = (activeOrderQuantities.size || state.pendingOrderQuantities.size) && info.cards.every(card => {
        const targetQuantity = getMultibuyQuantity(state.cfg.buyMode, info, card.owned);
        if (targetQuantity <= 0) return true;
        requiresOrder = true;
        if (!card.marketHashName) return false;
        const pendingQuantity = state.pendingOrderQuantities.size
          ? getPendingOrderExpectedQuantity(card.marketHashName)
          : 0;
        return Math.max(
          activeOrderQuantities.get(card.marketHashName) || 0,
          pendingQuantity
        ) >= targetQuantity;
      });
      covered = requiresOrder && fullyCovered;
      // Recalculation replaces the result object. Coverage, age and selection can change independently.
      const cached = orderRows.get(info);
      if (cached && cached.currency === state.currencyContext && cached.selected === selected) {
        cached.row.classList.toggle("stch-order-covered", covered);
        cached.checkbox.checked = selected.has(key);
        const age = String(getOrderCacheAgeDays(info.cachedAt));
        if (cached.age.textContent !== age) cached.age.textContent = age;
        return cached.row;
      }
    }
    const row = document.createElement("div");
    row.className = "stch-game-row";
    row.dataset.appid = info.appid;
    row.dataset.foil = info.isFoil ? 1 : 0;
    if (covered) row.classList.add("stch-order-covered");
    const minVol = info.minVolume === undefined
      ? getMinCardVolume(info.cardPrices?.length ? info.cardPrices : info.cards, info.cards.length)
      : info.minVolume;
    const lv5Color = info.hasIncompletePricing || info.hasEstimated || minVol === null ? "color:#888" : minVol > 1 ? "color:#4caf50" : minVol === 1 ? "color:#c9a02c" : "";
    const lv5Title = info.hasIncompletePricing
      ? "部分卡牌缺价"
      : minVol === null
      ? "近期成交量未知"
      : info.hasEstimated
      ? "含估算价格"
      : minVol > 1
        ? "每种卡近期至少成交 2 张"
        : minVol === 1
          ? "成交最少的卡近期卖出 1 张"
          : "有卡牌近期无成交";
    row.appendChild(createTextSpan("stch-appid", `${info.appid}${info.isFoil ? "（闪）" : ""}`));
    row.appendChild(createTextSpan("stch-name", info.gameName || "(未知)"));
    const targetLevel = getBadgeTargetLevel(info);
    const level = createTextSpan("stch-level", `Lv${info.level}/`);
    row.appendChild(level);
    row.appendChild(createTextSpan("stch-cards", `${ownedCards(info)}/${info.totalInSet}`));
    const displayedCompletion = info.hasIncompletePricing ? "-" : formatMoney(info.cheapestSetCostCents);
    const displayedFull = info.hasIncompletePricing ? "-" : formatMoney(info.fullSetCostCents);
    const displayedLevel = info.hasIncompletePricing ? "-" : formatMoney(info.level5CostCents);
    row.appendChild(createTextSpan("stch-cost", displayedCompletion));
    row.appendChild(createTextSpan("stch-full", displayedFull));
    const lv5 = createTextSpan("stch-lv5", displayedLevel);
    lv5.style.cssText = lv5Color;
    lv5.title = lv5Title;
    row.appendChild(lv5);
    if (!info.isFoil && isUnlimitedLevelBadge(info)) {
      const input = document.createElement("input");
      input.className = "stch-input";
      input.inputMode = "numeric";
      input.value = targetLevel;
      input.title = "目标等级";
      input.setAttribute("aria-label", input.title);
      input.addEventListener("focus", () => input.select());
      input.addEventListener("keydown", event => {
        if (event.key === "Escape") input.value = info.targetLevel;
        if (event.key === "Enter" || event.key === "Escape") input.blur();
      });
      input.addEventListener("change", () => {
        const target = Number(input.value);
        if (!/^\d+$/.test(input.value) || !Number.isSafeInteger(target) || target <= info.level) {
          input.value = info.targetLevel;
          return;
        }
        input.value = target;
        if (target === info.targetLevel) return;
        const cached = state.orderResults.find(item => getResultKey(item) === key);
        if (cached) {
          const next = { ...cached };
          setResultTarget(next, target);
          const saved = upsertOrderResult(next, { cachedAt: cached.cachedAt });
          if (activeOrderQuantities && saved) {
            orderRows.set(saved, orderRows.get(info));
            info = saved;
            rowResults.set(row, saved);
          }
        }
        const scan = state.results.find(item => getResultKey(item) === key);
        if (scan) {
          setResultTarget(scan, target);
          if (activeOrderQuantities) {
            const row = document.querySelector(`#stch-list [data-appid="${CSS.escape(scan.appid)}"][data-foil="0"]`);
            if (row) row.replaceWith(createDataRow(scan));
          }
          updateSummary();
        }
        lv5.textContent = info.hasIncompletePricing ? "-" : formatMoney(info.level5CostCents);
        renderOrderResults();
      });
      level.append(input);
    } else level.append(String(targetLevel));
    row.appendChild(createTextSpan("stch-drops", info.dropsRemaining));
    let age;
    if (activeOrderQuantities) {
      age = createTextSpan("stch-order-cache-age", String(getOrderCacheAgeDays(info.cachedAt)));
      age.title = info.cachedAt ? new Date(info.cachedAt).toLocaleString() : "";
      row.appendChild(age);
    }

    const buyCell = document.createElement("span");
    buyCell.className = "stch-buy";
    const buyLink = document.createElement("a");
    buyLink.href = "javascript:void(0)";
    buyLink.className = "stch-buy-link";
    buyLink.textContent = "购买";
    const checkbox = document.createElement("input");
    checkbox.type = "checkbox";
    checkbox.className = "stch-result-cb";
    checkbox.checked = selected.has(key);
    checkbox.setAttribute("aria-label", `选择 ${info.gameName || info.appid}`);
    buyCell.appendChild(buyLink);
    row.appendChild(buyCell);
    const checkboxCell = document.createElement("label");
    checkboxCell.className = "stch-check";
    checkboxCell.appendChild(createCheckboxHit(checkbox));
    row.appendChild(checkboxCell);

    rowResults.set(row, info);
    if (activeOrderQuantities) {
      orderRows.set(info, { row, checkbox, age, currency: state.currencyContext, selected });
    }
    return row;
  }

  export function renderGameRow(info) {
    const list = document.getElementById("stch-list");
    if (list.children.length === 0) list.appendChild(createHeader());
    list.appendChild(createDataRow(info));
    upsertOrderResult(info, { persist: false });
    updateBulkActionState();
    updateResultColumns();
  }

  function getSelectedPricingTotals(results) {
    const totals = { completion: 0, full: 0, level: 0 };
    if (!results.length) return totals;
    const profile = getActiveOrderPricingProfile(
      state.cfg,
      state.automaticPricingDraft
    );
    const adjustmentCents = profile.automatic
      ? Math.round(Number(profile.strategyRule?.noWallOffsetMinor) || 0)
      : Math.round((Number(profile.adjustment) || 0) * 100);
    const pricing = {
      adjustmentMinor: adjustmentCents,
      minimumPriceMinor: getMarketMinimumPriceCents(),
      incrementMinor: state.currencyContext?.incrementMinor,
    };
    for (const result of results) {
      const value = calculateResultPricingTotals(result, pricing);
      if (value.completionCents == null || value.fullCents == null || value.levelCents == null) {
        return null;
      }
      totals.completion += value.completionCents;
      totals.full += value.fullCents;
      totals.level += value.levelCents;
    }
    return totals;
  }

  function getPricingTotalText(totals, key) {
    return totals ? formatMoney(totals[key]) : "-";
  }

  export function updateSummary() {
    const summary = document.getElementById("stch-summary");
    if (!summary) return;
    const count = state.results.length;
    const totals = getSelectedPricingTotals(getSelectedResults());
    summary.innerHTML = `
      共 <b>${count}</b> 款游戏 · 所选补全 <b>${getPricingTotalText(totals, "completion")}</b>，全套总价 <b>${getPricingTotalText(totals, "full")}</b>，目标总价 <b>${getPricingTotalText(totals, "level")}</b>
    `;
  }

  export function setOrderSummaryVisibility(visible) {
    const row = document.getElementById("stch-order-summary-row");
    if (row) row.style.display = visible ? "" : "none";
  }

  export function updateOrderSummary(options = {}) {
    const summary = document.getElementById("stch-order-summary");
    if (!summary) return;
    if (options.prune !== false) pruneOrderCache(true);
    const count = state.orderResults.length;
    const selectedResults = getSelectedOrderResults();
    const selectedCount = selectedResults.length;
    const totals = getSelectedPricingTotals(selectedResults);
    summary.innerHTML = `
      缓存 <b>${count}</b> 个 · 已选择 <b>${selectedCount}</b> 个 · 补全总价 <b>${getPricingTotalText(totals, "completion")}</b>，全套总价 <b>${getPricingTotalText(totals, "full")}</b>，目标总价 <b>${getPricingTotalText(totals, "level")}</b>
    `;
  }

  export function updateResultColumns(order = false) {
    const showDrops = (order || state.cfg.includeDrops)
      && (order ? state.orderResults : state.results).some(info => Number(info.dropsRemaining) > 0);
    const list = document.getElementById(order ? "stch-order-list" : "stch-list");
    list?.classList.toggle("stch-show-drops", showDrops);
    list?.classList.toggle("stch-show-completion", state.cfg.showScanCompletionColumn !== false);
    list?.classList.toggle("stch-show-sell-set", state.cfg.showScanSellSetColumn !== false);
  }

  export function refreshPricingSummaries() {
    updateSummary();
    if (pruneOrderCache(true)) renderOrderResults();
    else updateOrderSummary({ prune: false });
  }
