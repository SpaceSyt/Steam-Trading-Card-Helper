import { getWalletForPricing } from "../services/market-wallet.js";
import { state } from "../state.js";

import { applyScanModeTheme } from "../ui/scan-controls.js";

import { EARLY_PREDICTION_MARGIN } from "../constants.js";

import { getProfileUrl } from "../utils/steam.js";

import { RequestQueue } from "../request/queue.js";

import { scanBadgePages } from "../services/badge-pages.js";

import { parseGameCardsHtml } from "../parsers/gamecards.js";

import {
  PRICE_CARD_ERROR_KINDS,
  PRICE_CARD_OUTCOMES,
  applyPriceCardResult,
  priceBadgeCard,
  predictFullSetLowerBound,
} from "../parsers/price.js";

import { formatMoney } from "../utils/format.js";

import { getBadgeModeLabel, getGameCardsUrl } from "../utils/badge.js";

import {
  getCachedOrderResult,
  createOrderCacheIndex,
  getOrderCacheAgeDays,
  saveOrderCache,
} from "../services/order-cache.js";

import { persistMarketObservations } from "../services/market-observations.js";
import { getMinCardVolume } from "../services/result-info.js";

import { addToBlacklist } from "./blacklist.js";

import {
  renderGameRow,
  renderOrderResults,
  setSummary,
  setSummaryVisibility,
  updateSummary,
} from "../ui/render.js";

import {
  isPriceOverviewProbeBlocked,
  updateAllActionStates,
} from "../ui/action-state.js";

import { scanStatus } from "../status-controllers.js";
import {
  createRequestQueuePool,
  getHtmlRequestConcurrency,
  createBadgePriceScheduler,
} from "../utils/concurrency.js";

const { log, setStatus, setProgress, hideProgress } = scanStatus;

  function describePriceCardError(result) {
    if (result?.errorKind === PRICE_CARD_ERROR_KINDS.HTTP) {
      return `HTTP ${result.httpStatus || "错误"}`;
    }
    switch (result?.errorKind) {
      case PRICE_CARD_ERROR_KINDS.PARSE: return "响应解析失败";
      case PRICE_CARD_ERROR_KINDS.RESPONSE: return "Steam 返回失败";
      case PRICE_CARD_ERROR_KINDS.STOPPED: return "请求已停止";
      case PRICE_CARD_ERROR_KINDS.CURRENCY: return "币种未确认";
      case PRICE_CARD_ERROR_KINDS.INVALID_INPUT: return "请求信息不完整";
      default: return "网络请求失败";
    }
  }

  function describeBlacklistWriteError(result) {
    return String(
      result?.error
      || result?.message
      || result?.diagnostics?.[0]?.reason
      || "黑名单存储不可用"
    );
  }

  function skipRemainingDrops(info) {
    if (state.cfg.includeDrops || !info.dropsRemaining) return false;
    log(`[${info.appid}] ${info.gameName}: 剩余 ${info.dropsRemaining} 张掉落，跳过`, "info");
    return true;
  }

  let skipPricingBadge = null;

  export function skipCurrentBadge() {
    if (skipPricingBadge) skipPricingBadge();
    else state.skipCurrent = true;
    log("正在跳过当前徽章…", "warn");
  }

  export async function startScan() {
    if (isPriceOverviewProbeBlocked(state.scanning)) return;
    if (_stopTimeout) { clearTimeout(_stopTimeout); _stopTimeout = null; }
    state.scanning = true;
    state.stopRequested = false;
    state.skipCurrent = false;
    state.results = [];
    state.selectedResults.clear();
    setSummary("");
    setSummaryVisibility(false);
    document.getElementById("stch-list").innerHTML = "";
    document.getElementById("stch-log").innerHTML = "";
    updateAllActionStates();
    applyScanModeTheme();

    const cfg = { ...state.cfg };
    const concurrency = getHtmlRequestConcurrency(cfg);
    const queue = createRequestQueuePool(
      concurrency,
      () => new RequestQueue(
        cfg.requestInterval,
        state,
        setStatus,
        log,
        { stopPredicate: currentState => Boolean(currentState?.stopRequested) }
      )
    );

    let cancelOverview = () => false;
    const overviewQueue = new RequestQueue(cfg.requestInterval, {
      get cfg() { return state.cfg; },
      get skipCurrent() { return cancelOverview(); },
    }, setStatus, log, { stopPredicate: () => state.stopRequested });
    const scheduleBadgePrices = createBadgePriceScheduler({
      fetch(url, options, isCancelled) {
        cancelOverview = isCancelled;
        return overviewQueue.fetch(url, options);
      },
    });
    const stopQueues = () => { queue.stop(); overviewQueue.stop(); };
    const pendingBadges = new Map();
    state.queue = { stop: stopQueues };
    const profileUrl = getProfileUrl();
    if (!profileUrl) {
      log("未找到个人资料地址", "err");
      stopQueues();
      state.scanning = false;
      state.queue = null;
      hideProgress();
      setStatus(null);
      updateAllActionStates();
      applyScanModeTheme();
      return;
    }

    const marketRecords = [];
    try {
      const scanModeLabel = getBadgeModeLabel(cfg.foilScanMode);
      setProgress(0, 1, "正在扫描徽章页");
      const badges = await scanBadgePages(profileUrl, cfg, msg => log(msg, "info"), queue);

      if (badges.length === 0) {
        log(`未找到任何${scanModeLabel}候选徽章`, "warn");
        return;
      }

      setProgress(0, badges.length);

      const getThresholdCents = () => Math.round((Number(state.cfg.threshold) || 0) * 100);
      const blacklistedAppids = new Set((cfg.blacklist || "").split(",").map(value => value.trim()));
      let currencyId, cachedOrders, ahead;
      let cursor = 0;
      const nextCandidate = async () => {
        while (cursor < badges.length && !state.stopRequested && !queue.stopped) {
          const index = cursor++;
          const b = badges[index];
          if (blacklistedAppids.has(String(b.appid))) {
            log(`[${b.appid}] ${b.gameName || ""}: 已列入黑名单，跳过`, "info");
            continue;
          }
          if (!b.isFoil && skipRemainingDrops(b)) continue;
          if (!currencyId) {
            currencyId = (await getWalletForPricing(queue)).currencyId;
            if (cfg.skipCachedOrderResults) cachedOrders = createOrderCacheIndex();
          }
          const cached = cachedOrders && getCachedOrderResult(b, cachedOrders);
          if (!cached) return { b, index, controller: new AbortController() };
          log(
            `[${b.appid}] ${b.gameName || cached.gameName || ""}: 已缓存 ` +
            `(${getOrderCacheAgeDays(cached.cachedAt)} 天)，跳过`,
            "info"
          );
        }
      };
      const readDetails = ({ b, controller }) => queue.fetch(
        getGameCardsUrl(profileUrl, b.appid, b, { language: "english" }),
        { signal: controller.signal }
      ).catch(() => null);
      while (true) {
        skipPricingBadge = null;
        if (state.stopRequested) { log("已手动停止", "warn"); break; }
        const candidate = ahead || await nextCandidate();
        ahead = null;
        if (!candidate) break;
        const { b, index, controller } = candidate;
        if (state.skipCurrent) {
          state.skipCurrent = false;
          log(`[${b.appid}] 跳过 (手动)`, "warn");
          continue;
        }
        setProgress(index - pendingBadges.size, badges.length,
          `查价 ${index + 1}/${badges.length} · ${b.gameName || b.appid}`);

        const reportError = e => log(`[${b.appid}] ${b.gameName || ""}: 出错 ${e?.error || e?.status || JSON.stringify(e)}`, "err");
        try {
          let skippedByUser = false;
          const skipBadge = () => {
            skippedByUser = true;
            controller.abort();
          };
          skipPricingBadge = skipBadge;
          const res = await (candidate.detail || readDetails(candidate));
          if (state.stopRequested) break;
          if (skippedByUser) {
            log(`[${b.appid}] ${b.gameName || ""}: 已跳过当前徽章`, "warn");
            continue;
          }
          if (!res) {
            log(`[${b.appid}] ${b.gameName || ""}: 卡牌页加载失败（网络错误）`, "warn");
            continue;
          }
          if (!res.text) {
            log(`[${b.appid}] ${b.gameName || ""}: 未读到卡牌页内容`, "warn");
            continue;
          }
          // skip non-trading-card badges
          if (!res.text.includes('badge_card_set_card')) {
            log(`[${b.appid}] ${b.gameName || ""}: 没有卡组，跳过`, "info");
            continue;
          }

          const info = parseGameCardsHtml(res.text, b.appid, b.isFoil);
          info.appid = b.appid;
          info.isFoil = b.isFoil;
          info.gameName = b.gameName || info.gameName || "";
          info.currencyId = currencyId;

          if (info.totalInSet === 0 || info.need === 0) {
            log(`[${b.appid}] ${info.gameName}: Lv${info.level}, 套卡完整或无卡牌`, "info");
            continue;
          }

          if (skipRemainingDrops(info)) continue;

          if (info.level >= info.targetLevel) {
            log(`[${b.appid}] ${info.gameName}: 已满级 Lv${info.level}/${info.targetLevel}`, "info");
            continue;
          }

          log(`[${b.appid}] ${info.gameName} ${scanModeLabel} Lv${info.level}/${info.targetLevel} 缺 ${info.need}/${info.totalInSet} 张，正在查价…`);

          // Phase 3: price each card type
          let setCostCents = 0;
          let fullSetCostCents = 0;
          let level5CostCents = 0;
          const setsToTarget = Math.max(0, info.targetLevel - info.level);
          const isCancelled = () => controller.signal.aborted || queue.stopped || state.stopRequested;
          const pricedCards = [];
          let noPriceDataCount = 0;
          let failedPriceCount = 0;

          const priceOne = async (card, cardQueue) => {
            if (isCancelled()) return;
            if (!card.marketHashName) {
              log(`  ⚠ "${card.name}" 缺少市场物品名，无法查价`, "warn");
              applyPriceCardResult(card, {
                outcome: PRICE_CARD_OUTCOMES.ERROR,
                errorKind: PRICE_CARD_ERROR_KINDS.INVALID_INPUT,
                errorMessage: "缺少市场物品名",
                httpStatus: null,
                record: null,
                currencyId: info.currencyId,
                observedAt: null,
              }, info.currencyId);
              failedPriceCount++;
              return;
            }

            const pk = await priceBadgeCard(card.marketHashName, cardQueue);
            if (isCancelled()) return;
            if (pk?.record) marketRecords.push(pk.record);
            const appliedPrice = applyPriceCardResult(card, pk, info.currencyId);
            if (appliedPrice.outcome === PRICE_CARD_OUTCOMES.ERROR) {
              log(
                `  ⚠ "${card.name}" 查价失败（${describePriceCardError(appliedPrice)}），记为缺价`,
                "warn"
              );
              failedPriceCount++;
              return;
            }
            if (appliedPrice.outcome === PRICE_CARD_OUTCOMES.NO_PRICE) {
              log(`  ⚠ "${card.name}" 暂无报价`, "warn");
              noPriceDataCount++;
              return;
            }
            if (pk.estimated) {
              info.hasEstimated = true;
              info.hasMedianFallback = true;
            }
            pricedCards.push(card);

            const need1 = Math.max(0, 1 - card.owned);
            const need5 = Math.max(0, setsToTarget - card.owned);
            setCostCents += pk.lowestSellCents * need1;
            fullSetCostCents += pk.lowestSellCents;
            level5CostCents += need5 > 0
              ? pk.lowestSellCents + (need5 - 1) * Math.max(pk.lowestSellCents, pk.medianCents)
              : 0;

            const hasIncompletePricing = noPriceDataCount + failedPriceCount > 0;
            if (!hasIncompletePricing && fullSetCostCents > getThresholdCents()) {
              log(`  → 已查 ${pricedCards.length}/${info.totalInSet}，累计 ${formatMoney(fullSetCostCents)} > ${formatMoney(getThresholdCents())}，跳过`, "info");
              controller.abort();
              return;
            }

            if (!hasIncompletePricing && state.cfg.earlyPricePrediction) {
              const prediction = predictFullSetLowerBound(
                pricedCards,
                info.totalInSet,
                fullSetCostCents
              );
              const predictionLimit = Math.ceil(getThresholdCents() * EARLY_PREDICTION_MARGIN);
              if (prediction && prediction.predictedCents > predictionLimit) {
                const predictionAutoBlacklistCents = Math.round(
                  (state.cfg.autoBlackThreshold || 0) * 100
                );
                const shouldAutoBlacklistPrediction =
                  state.cfg.earlyPredictionAutoBlacklist
                  && state.cfg.autoBlackEnabled
                  && predictionAutoBlacklistCents > 0
                  && prediction.predictedCents > predictionAutoBlacklistCents;
                log(
                  `  → 已查 ${prediction.sampleCount}/${info.totalInSet}，预测 ` +
                  `${formatMoney(prediction.predictedCents)} > ${formatMoney(predictionLimit)}，跳过`,
                  "info"
                );
                if (shouldAutoBlacklistPrediction) {
                  const added = addToBlacklist(b.appid, info.gameName || b.gameName || "", 1, 0, {
                    priceMinor: prediction.predictedCents,
                    currencyId,
                    accuracy: "estimated",
                    reason: "prediction",
                    observedAt: Date.now(),
                  });
                  if (added.ok) {
                    blacklistedAppids.add(String(b.appid));
                    log(
                      `  → 已自动加入黑名单，预计全套 ${formatMoney(prediction.predictedCents)} > ` +
                      formatMoney(predictionAutoBlacklistCents),
                      "info"
                    );
                  } else {
                    log(`  → 自动加入黑名单失败：${describeBlacklistWriteError(added)}`, "warn");
                  }
                }
                controller.abort();
                return;
              }
            }
          };
          const prices = scheduleBadgePrices(info.cards, concurrency, queue, isCancelled, priceOne, controller.signal);
          if (concurrency > 1) {
            ahead = await nextCandidate();
            if (ahead && queue.hasIdleSlot) ahead.detail = readDetails(ahead);
          }
          const { complete } = await prices;
          const finishBadge = async () => {
            if (queue.stopped || state.stopRequested) return;
            if (skippedByUser) {
              log(`[${b.appid}] ${info.gameName}: 已跳过当前徽章`, "warn");
              return;
            }
            if (controller.signal.aborted) return;

            info.noPriceDataCount = noPriceDataCount;
            info.failedPriceCount = failedPriceCount;
            info.hasIncompletePricing = noPriceDataCount + failedPriceCount > 0;

            info.cheapestSetCostCents = info.hasIncompletePricing ? null : setCostCents;
            info.fullSetCostCents = info.hasIncompletePricing ? null : fullSetCostCents;
            info.level5CostCents = info.hasIncompletePricing ? null : level5CostCents;
            info.minVolume = getMinCardVolume(info.cards);
            const autoBlCents = Math.round((state.cfg.autoBlackThreshold || 0) * 100);
            if (!info.hasIncompletePricing && state.cfg.autoBlackEnabled && autoBlCents > 0 && fullSetCostCents > autoBlCents) {
              const added = addToBlacklist(b.appid, info.gameName || b.gameName || "", 1, 0, {
                priceMinor: fullSetCostCents,
                currencyId,
                accuracy: info.hasEstimated ? "estimated" : "exact",
                reason: info.hasEstimated ? "fallback" : "complete",
                observedAt: Date.now(),
              });
              if (added.ok) {
                blacklistedAppids.add(String(b.appid));
                log(`  → 已自动加入黑名单，全套 ${formatMoney(fullSetCostCents)} > ${formatMoney(autoBlCents)}`, "info");
                return;
              }
              log(`  → 自动加入黑名单失败：${describeBlacklistWriteError(added)}`, "warn");
            }

            if (!info.hasIncompletePricing && fullSetCostCents > getThresholdCents()) {
              log(`  → 全套超出上限（${formatMoney(fullSetCostCents)} > ${formatMoney(getThresholdCents())}），跳过`, "info");
              return;
            }

            state.results.push(info);
            renderGameRow(info);
            if (state.results.length % 10 === 0) {
              if (await saveOrderCache()) log("缓存项已变更，请重新查价", "warn");
              renderOrderResults();
            }
            if (info.hasIncompletePricing) {
              log(
                `[${b.appid}] ${info.gameName}: 缺价 ` +
                `${noPriceDataCount + failedPriceCount}/${info.totalInSet}，已保留`,
                "warn"
              );
            }
          };
          const finished = complete.then(finishBadge).catch(reportError)
            .finally(() => pendingBadges.delete(skipBadge));
          pendingBadges.set(skipBadge, { b, finished });
        } catch (e) {
          reportError(e);
        }
      }

      for (const [skipBadge, { b, finished }] of pendingBadges) {
        skipPricingBadge = skipBadge;
        setProgress(badges.length - pendingBadges.size, badges.length, `等待补价 · ${b.gameName || b.appid}`);
        await finished;
      }
      const resultCount = state.results.length;
      if (!state.stopRequested && !queue.stopped) {
        updateSummary();
        setSummaryVisibility(resultCount > 0);
        if (!resultCount) log("没有符合条件的卡组");
      }

    } catch (e) {
      log(`扫描中断: ${e?.message || JSON.stringify(e)}`, "err");
    } finally {
      skipPricingBadge = null;
      stopQueues();
      await Promise.all(Array.from(pendingBadges.values(), badge => badge.finished));
      persistMarketObservations(marketRecords);
      try {
        if (state.results.length > 0 && await saveOrderCache()) log("缓存项已变更，请重新查价", "warn");
      } catch (error) {
        log(`订购缓存保存失败: ${error?.message || error}`, "warn");
      }
      renderOrderResults();
      if (_stopTimeout) {
        clearTimeout(_stopTimeout);
        _stopTimeout = null;
      }
      state.scanning = false;
      state.stopRequested = false;
      state.skipCurrent = false;
      state.queue = null;
      hideProgress();
      setStatus(null);
      updateAllActionStates();
      applyScanModeTheme();
    }
  }

  let _stopTimeout = null;

  export function requestStop() {
    if (state.scanning) {
      state.stopRequested = true;
      state.queue?.stop();
      log("正在停止扫描…", "warn");

      _stopTimeout = setTimeout(() => {
        if (state.scanning) {
          state.scanning = false;
          state.stopRequested = false;
          state.queue = null;
          hideProgress();
          applyScanModeTheme();
          updateAllActionStates();
        }
      }, 5000);
    }
  }
