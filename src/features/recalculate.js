import { createScanPricer } from "../parsers/price.js";
import { createSetPriceLookup } from "../services/badge-prices.js";
import { getActiveCurrencyContext } from "../services/currency.js";
import { persistMarketObservations } from "../services/market-observations.js";

import { state } from "../state.js";

import { RequestQueue } from "../request/queue.js";

import { refreshResultInfo, getResultKey, getSelectedResults, getSelectedOrderResults } from "../services/result-info.js";

import { upsertOrderResult, removeOrderResultByKey, saveOrderCache, normalizeOrderResult, isOrderCacheFresh } from "../services/order-cache.js";

import { getBadgeTargetLevel } from "../utils/badge.js";

import { formatMoney } from "../utils/format.js";

import { renderResults, renderOrderResults, updateSummary } from "../ui/render.js";

import { isPriceOverviewGroupBusy, updateAllActionStates } from "../ui/action-state.js";

import { scanStatus, orderStatus, orderLog } from "../status-controllers.js";
import { createRequestQueuePool, getHtmlRequestConcurrency } from "../utils/concurrency.js";

const { setStatus, log } = scanStatus;

const { setStatus: setOrderStatus } = orderStatus;

  export async function recalculateResultSelection(source = "scan") {
    const isOrder = source === "order";
    const selected = isOrder ? getSelectedOrderResults() : getSelectedResults();
    if (selected.length === 0 || isPriceOverviewGroupBusy()) return;

    const statusFn = isOrder ? setOrderStatus : setStatus;
    const logFn = isOrder ? orderLog : log;
    const selectedSet = isOrder ? state.selectedOrderResults : state.selectedResults;

    state.recalculationRunning = true;
    updateAllActionStates();
    const cfg = state.cfg;
    const concurrency = getHtmlRequestConcurrency(cfg);
    const queue = createRequestQueuePool(
      concurrency,
      () => new RequestQueue(
        state,
        statusFn,
        logFn,
        { stopPredicate: () => false }
      )
    );

    const marketRecords = [];
    let refreshed = 0;
    let removed = 0;
    let failed = 0;
    try {
      const wallet = getActiveCurrencyContext();
      const lookup = selected.length > 1 && wallet?.verified
        ? createSetPriceLookup(selected, wallet, queue, concurrency) : null;
      const price = createScanPricer(marketRecords);
      const pending = [];
      for (let index = 0; index < selected.length; index++) {
        const existing = selected[index];
        const key = getResultKey(existing);
        statusFn(`重新计算 ${index + 1}/${selected.length}: ${existing.gameName}`);
        try {
          // Overlap small sets within the same request pool, committing in selection order.
          while (pending.length < Math.min(concurrency, 3) && index + pending.length < selected.length) {
            const i = index + pending.length;
            pending.push(refreshResultInfo(selected[i], queue, price, lookup?.(i))
              .then(next => ({ next }), error => ({ error })));
          }
          const { next, error } = await pending.shift();
          if (error) throw error;
          const targetResults = isOrder ? state.orderResults : state.results;
          const resultIndex = targetResults.indexOf(existing);
          if (resultIndex < 0 || (isOrder && !isOrderCacheFresh(existing))) throw new Error("缓存项已变更，请重新查价");
          if (!next.isUnlimitedLevelBadge && next.level >= getBadgeTargetLevel(next)) {
            targetResults.splice(resultIndex, 1);
            selectedSet.delete(key);
            if (!isOrder) removeOrderResultByKey(key, { persist: false });
            removed++;
            logFn(`[${existing.appid}] ${existing.gameName}: 已满级，从结果中移除`, "info");
          } else {
            if (isOrder) {
              const result = normalizeOrderResult(next, Date.now(), existing.currencyId);
              if (!result) throw new Error("钱包币种已改变，请重新查价");
              targetResults[resultIndex] = result;
            } else {
              targetResults[resultIndex] = next;
              upsertOrderResult(next, { persist: false });
            }
            refreshed++;
            const completion = next.hasIncompletePricing
              ? "-"
              : formatMoney(next.cheapestSetCostCents);
            const level = next.hasIncompletePricing ? "-" : formatMoney(next.level5CostCents);
            logFn(
              `[${existing.appid}] ${existing.gameName}: 重算完成，` +
              `补全 ${completion} | 目标 ${level}`,
              next.hasIncompletePricing ? "warn" : "ok"
            );
          }
        } catch (error) {
          failed++;
          logFn(
            `[${existing.appid}] ${existing.gameName}: 重算失败 ${error?.message || error}`,
            "err"
          );
        }
      }
    } finally {
      queue.stop();
      persistMarketObservations(marketRecords);
      statusFn(null);
      let saveError;
      try {
        if (await saveOrderCache()) saveError = "缓存项已变更，请重新查价";
      } catch (error) {
        saveError = `订购缓存保存失败: ${error?.message || error}`;
      }
      state.recalculationRunning = false;
      if (isOrder) {
        renderOrderResults();
      } else {
        renderResults();
        updateSummary();
        renderOrderResults();
      }
      updateAllActionStates();
      if (saveError) logFn(saveError, "warn");
      else logFn(
        `选中项重算结束: 成功 ${refreshed}, 移除 ${removed}, 失败 ${failed}`,
        failed ? "warn" : "ok"
      );
    }
  }

  export async function recalculateSelectedResults() {
    return recalculateResultSelection("scan");
  }

  export async function recalculateSelectedOrderResults() {
    return recalculateResultSelection("order");
  }
