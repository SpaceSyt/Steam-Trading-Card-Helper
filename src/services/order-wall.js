import { getBuyerPriceForSellerReceive, getSellerReceiveForBuyerPrice } from "../utils/market-fees.js";

export const DEFAULT_ORDER_WALL_OPTIONS = Object.freeze({
  isolationMinimumGapRatio: 0.03,
  isolationGapMultiplier: 2,
  isolationLookaheadLevels: 4,
  isolationMaxTopShare: 0.25,
  thinGroupShare: 0.05,
  maxDistanceRatio: 0.04,
  quantityRatioThreshold: 3,
  precedingWindow: 3,
  minimumPrecedingCount: 2,
  clusterGapMinor: 1,
});

function normalizePositiveInteger(value) {
  const number = Number(value);
  return Number.isSafeInteger(number) && number > 0 ? number : null;
}

function addLevel(byPrice, priceValue, quantityValue) {
  const priceMinor = normalizePositiveInteger(priceValue);
  const quantity = normalizePositiveInteger(quantityValue);
  if (priceMinor === null || quantity === null) return;
  byPrice.set(priceMinor, (byPrice.get(priceMinor) || 0) + quantity);
}

/** Validate Steam SSR depth: bids descend, asks ascend with options.sell. */
export function parseCompactBuyOrderLevels(input, options = {}) {
  if (!Array.isArray(input) || input.length === 0 || input.length % 2 !== 0) return null;
  const levels = [];
  const direction = options.sell ? -1 : 1;
  let previousPrice = Infinity * direction;
  for (let index = 0; index < input.length; index += 2) {
    const priceMinor = normalizePositiveInteger(input[index]);
    const quantity = normalizePositiveInteger(input[index + 1]);
    if (priceMinor === null || quantity === null || direction * (priceMinor - previousPrice) >= 0) return null;
    levels.push({ priceMinor, quantity });
    previousPrice = priceMinor;
  }
  const expectedBestPriceMinor = options.expectedBestPriceMinor === undefined
    ? null
    : normalizePositiveInteger(options.expectedBestPriceMinor);
  if (
    options.expectedBestPriceMinor !== undefined
    && (expectedBestPriceMinor === null || levels[0].priceMinor !== expectedBestPriceMinor)
  ) return null;
  return levels;
}

/** Normalize compact depth, sorting from the best price outward. */
export function normalizeBuyOrderLevels(input, sell = false) {
  if (!Array.isArray(input)) return [];
  const byPrice = new Map();

  if (input.every(value => !Array.isArray(value) && typeof value !== "object")) {
    for (let index = 0; index + 1 < input.length; index += 2) {
      addLevel(byPrice, input[index], input[index + 1]);
    }
  } else {
    input.forEach(level => {
      if (Array.isArray(level)) {
        addLevel(byPrice, level[0], level[1]);
      } else if (level && typeof level === "object") {
        addLevel(
          byPrice,
          level.priceMinor ?? level.priceCents ?? level.price,
          level.quantity ?? level.count
        );
      }
    });
  }

  return [...byPrice.entries()]
    .map(([priceMinor, quantity]) => ({ priceMinor, quantity }))
    .sort((left, right) => (sell ? -1 : 1) * (right.priceMinor - left.priceMinor));
}

function median(values) {
  const sorted = values
    .map(Number)
    .filter(Number.isFinite)
    .sort((left, right) => left - right);
  if (sorted.length === 0) return null;
  const middle = Math.floor(sorted.length / 2);
  return sorted.length % 2 === 0
    ? (sorted[middle - 1] + sorted[middle]) / 2
    : sorted[middle];
}

function getPrecedingBaseline(levels, index, windowSize, minimumCount) {
  const from = Math.max(0, index - windowSize);
  const quantities = levels.slice(from, index).map(level => level.quantity);
  return quantities.length >= minimumCount ? median(quantities) : null;
}

// The parser already validates sorted depth. Only merge and sort raw or irregular inputs.
function orderedLevels(input, sell) {
  if (Array.isArray(input) && input.length && input[0]?.priceMinor != null) {
    const direction = sell ? -1 : 1;
    let previous = Infinity;
    for (const level of input) {
      const price = level?.priceMinor;
      if (!Number.isSafeInteger(price) || price <= 0 || direction * price >= previous
        || !Number.isSafeInteger(level.quantity) || level.quantity <= 0) return normalizeBuyOrderLevels(input, sell);
      previous = direction * price;
    }
    return input;
  }
  return normalizeBuyOrderLevels(input, sell);
}

// A short ask queue can wait longer when the next price has at least twice the supply.
const SUPPORTED_ASK_MINUTES = 3.5;

function isThinAskPair(levels, settings, minute, { quantity, gap, minGap, spread, adjacent, discounted }) {
  const [first, second, next, back] = levels;
  const { incrementMinor: tick = 1, medianMinor, thinGroupShare, isolationGapMultiplier, quantityRatioThreshold } = settings;
  const coarse = tick > first.priceMinor * settings.maxDistanceRatio;
  const share = quantity / (quantity + next.quantity);
  const limit = coarse && share <= thinGroupShare ? minute / 2 : minute / 3;
  const rising = !coarse && gap === tick && second.priceMinor <= medianMinor && next.quantity >= quantity;
  // A regular pair that clears in 15 seconds needs less support beyond a full minute of asks.
  const fast = settings.isFoil === false && rising && quantity <= minute / 4 && next.quantity >= minute;
  if (quantity <= limit && gap <= minGap && spread <= isolationGapMultiplier * minGap
    && adjacent && back.quantity >= (fast ? quantity : next.quantity)
    && (rising || next.quantity >= quantityRatioThreshold * minute)) {
    return true;
  }
  if (gap < 2 * tick || spread > 2 * gap || gap + spread < minGap) return false;
  const wide = gap >= 2 * minGap;
  if (discounted && (quantity <= minute / 2
    || (!coarse && wide && quantity <= minute && next.priceMinor >= medianMinor * 0.9)
    || (wide && quantity === 2 && quantity <= 2 * minute))) return true;
  return !coarse && quantity === 2 && quantity <= SUPPORTED_ASK_MINUTES * minute
    && second.priceMinor < medianMinor && gap <= 2 * minGap && next.quantity >= 2 * quantity;
}

// Compare the opening queue with recent turnover and support immediately across the gap.
function thinPrefix(levels, settings, minute, bidAskGap) {
  if (settings.volume === 0) return null;
  const { sell, incrementMinor: tick = 1, isolationLookaheadLevels, isolationMinimumGapRatio,
    isolationGapMultiplier, isolationMaxTopShare, quantityRatioThreshold, thinGroupShare } = settings;
  const medianAsk = sell ? settings.medianMinor : null;
  let quantity = levels[0].quantity;
  for (let i = 2; i <= isolationLookaheadLevels && i < levels.length; i++) {
    const edge = levels[i - 1];
    const next = levels[i];
    const back = levels[i + 1];
    quantity += edge.quantity;
    const gap = Math.abs(next.priceMinor - edge.priceMinor);
    const minGap = Math.max(2 * tick, next.priceMinor * isolationMinimumGapRatio);
    const spread = Math.abs(levels[0].priceMinor - edge.priceMinor);
    const adjacent = back && Math.abs(back.priceMinor - next.priceMinor) <= minGap;
    const inGap = medianAsk != null && edge.priceMinor < medianAsk && medianAsk <= next.priceMinor;
    const price = inGap ? medianAsk : next.priceMinor;

    if (medianAsk) {
      // On cheap regular cards a single tick can look like a large discount.
      if (settings.isFoil === false && quantity > minute && tick > levels[0].priceMinor * settings.maxDistanceRatio) {
        // Keep the adjacent ask when only the first fits one minute of sales.
        if (i === 2 && levels[0].quantity <= minute && spread === tick && gap >= minGap
          && next.priceMinor <= medianAsk && next.quantity >= quantity * quantityRatioThreshold) {
          return { count: 1, price: edge.priceMinor };
        }
        continue;
      }
      // Two nearby single foils can clear before a denser group of asks.
      if (settings.isFoil === true && quantity === 2 && quantity <= 10 * minute
        && spread <= 2 * tick && gap >= isolationGapMultiplier * spread && gap + spread <= minGap) {
        const pinned = bidAskGap <= tick;
        const supported = bidAskGap <= 2 * minGap && next.quantity >= quantity
          && (pinned ? next.quantity >= 2 * quantity : back?.quantity >= next.quantity);
        if (supported || (!pinned && gap >= next.priceMinor * 0.01)) return { count: i, price };
      }
      const discounted = edge.priceMinor <= medianAsk * 0.9;
      if (i === 2 && isThinAskPair(levels, settings, minute, { quantity, gap, minGap, spread, adjacent, discounted })) {
        return { count: i, price };
      }
      if (quantity > minute && (!discounted || quantity > next.quantity * isolationMaxTopShare)) continue;
    }
    // A lone foil bid can lead a short pair far above a supported price.
    if (!sell && settings.isFoil === true && i === 2 && levels[0].quantity === 1
      && tick <= levels[0].priceMinor * settings.maxDistanceRatio && quantity <= 15 * minute
      && gap >= 2 * tick && gap + spread >= Math.max(levels[0].priceMinor * 0.1, bidAskGap * isolationGapMultiplier)
      && next.quantity + (adjacent ? back.quantity : 0) >= quantityRatioThreshold * quantity) return { count: i, price };
    if (gap < minGap) continue;
    const smallShare = !sell && quantity / (quantity + next.quantity) <= thinGroupShare;
    if (!sell && minute) {
      // For a 15-second queue, count support split across adjacent bids.
      if (quantity <= minute / 4 && gap >= Math.max(spread + minGap, spread * isolationGapMultiplier)
        && next.quantity + (adjacent ? back.quantity : 0) >= quantity) return { count: i, price };
      const stronglyBacked = quantity <= minute / 3 && smallShare;
      if (!stronglyBacked && quantity > minute / 4 && gap < bidAskGap * isolationGapMultiplier) continue;
    }
    if (quantity > minute) {
      // Each level can contribute one extra item if the next level backs it.
      const extra = Math.min(i, next.quantity * isolationMaxTopShare);
      if (quantity > minute + extra || spread > Math.max((i - 1) * tick, minGap)) continue;
      if (gap < spread * isolationGapMultiplier) continue;
    } else if (!sell) {
      if (smallShare ? gap <= spread : gap < spread * isolationGapMultiplier) continue;
    }
    if (inGap || next.quantity >= quantity * quantityRatioThreshold) return { count: i, price };
  }
  return null;
}

function isIsolatedLevel(settings, minute, levels, gap, bidAskGap, discontinuity) {
  const [top, second, third] = levels;
  // A large discontinuity is costly to follow even when turnover is low.
  if (!minute) return discontinuity;
  const tick = settings.incrementMinor ?? 1;
  const q = top.quantity;
  const coarse = tick > top.priceMinor * settings.maxDistanceRatio;
  // A step can dominate the percentage gap on low-priced items.
  if (settings.sell && coarse && gap <= 2 * tick && q > Math.max(1, 2 * minute)) return false;
  if (settings.sell && settings.isFoil === true && gap < top.priceMinor * 0.1) {
    if (q > 10 * minute) return false;
    const median = settings.medianMinor;
    if (!coarse && median && q <= 5 * minute) {
      const nextGap = third.priceMinor - second.priceMinor;
      const nearby = gap <= top.priceMinor * settings.maxDistanceRatio;
      // A discounted ask near the bid can clear without an unusually large step.
      if (q === 1 && nearby && bidAskGap > tick && bidAskGap <= gap && top.priceMinor <= median * 0.9) return true;
      // For smaller gaps, require rising supply and two close supporting prices.
      if (q === 1 && gap >= 2 * tick && gap < second.priceMinor * settings.isolationMinimumGapRatio
        && gap >= nextGap && levels[3] && levels[3].priceMinor - third.priceMinor <= gap
        && third.quantity > second.quantity && bidAskGap <= top.priceMinor * 0.2) return true;
      const weak = gap < nextGap && (second.quantity <= q || gap < second.priceMinor * 0.01);
      if (nearby && (weak || bidAskGap <= tick)) return false;
    }
  }
  if (settings.sell && settings.isFoil === false && q > 5 * minute
    && q >= settings.quantityRatioThreshold * second.quantity && gap < top.priceMinor * 0.2) return false;
  if (discontinuity && (gap >= top.priceMinor * 0.1 || (settings.sell && gap >= 6 * tick))) return true;
  if (settings.sell) {
    // Avoid following a transient ask a full tick below an already large discount.
    if (discontinuity && q <= 10 * minute && gap + tick >= 0.1 * second.priceMinor) return true;
    const median = settings.medianMinor;
    if (!median) return discontinuity && q <= minute;
    // Coarse price steps and one-tick undercuts need stronger support.
    if (coarse) {
      if (q === 1 && q <= minute / 3 && second.quantity >= 2 * minute && gap <= second.priceMinor * 0.1) return true;
    } else if (q <= SUPPORTED_ASK_MINUTES * minute && second.quantity >= 2 * q) {
      if (gap === tick) return q === 1 && second.quantity * Math.min(1, minute) >= 4;
      if ((q === 1 || q <= minute / 3) && gap <= Math.max(2 * tick, 2 * settings.maxDistanceRatio * second.priceMinor)
        && (gap < bidAskGap || gap >= second.priceMinor * settings.isolationMinimumGapRatio)) return true;
    }
    if (!discontinuity) return false;
    const backed = q <= second.quantity * settings.isolationMaxTopShare;
    if (q === 1 && backed) return true;
    const discounted = top.priceMinor <= median * 0.9 && backed;
    return (q <= minute || (discounted && q <= minute + 1))
      && (top.priceMinor <= median || bidAskGap <= gap);
  }
  // Smaller foil premiums require a lone bid above a larger second queue.
  if (settings.isFoil === true && !coarse) {
    if (q > 10 * minute) return false;
    if (q === 1 && second.quantity >= settings.quantityRatioThreshold && gap >= 2 * tick
      && (q <= 3 * minute || gap >= second.priceMinor * settings.isolationMinimumGapRatio / 2)) return true;
  }
  // A one-tick premium needs a fast bid queue and two neighboring support levels.
  const fast = q <= minute / 4;
  const supported = q / (q + second.quantity) <= settings.thinGroupShare;
  if (fast && supported && gap === tick && gap <= top.priceMinor * settings.maxDistanceRatio
    && second.priceMinor - third.priceMinor <= settings.maxDistanceRatio * second.priceMinor
    && second.priceMinor >= (settings.minimumPriceMinor ?? 1)) return true;
  const wide = gap >= top.priceMinor * settings.isolationMinimumGapRatio * settings.isolationGapMultiplier;
  const shortQueue = q <= minute / 2 && gap >= 2 * settings.maxDistanceRatio * top.priceMinor;
  const loneBid = q === 1 && second.quantity >= 2;
  const backed = q <= (q === 1 ? 3 * minute : minute) && second.quantity >= 2 * q;
  return discontinuity && (fast || backed || shortQueue || (supported && q <= minute + 1)
    || (wide && (gap >= bidAskGap || loneBid) && q <= minute / 4 + 1));
}

export function detectIsolatedHighBuyOrder(input, options = {}) {
  const settings = { ...DEFAULT_ORDER_WALL_OPTIONS, ...options };
  const direction = settings.sell ? -1 : 1;
  const levels = orderedLevels(input, settings.sell);
  const originalBestPriceMinor = levels[0]?.priceMinor ?? null;
  const emptyResult = {
    classification: "normal",
    originalBestPriceMinor,
    effectiveBestPriceMinor: originalBestPriceMinor,
    isolatedLevels: [],
    levels,
    effectiveLevels: levels,
  };
  if (levels.length < 3 || originalBestPriceMinor === null) return emptyResult;
  const minimumPriceMinor = normalizePositiveInteger(settings.minimumPriceMinor);
  if (minimumPriceMinor !== null && originalBestPriceMinor <= minimumPriceMinor) {
    return {
      ...emptyResult,
      minimumPriceProtected: true,
      minimumPriceMinor,
    };
  }

  const experimental = settings.experimentalPricing === true;
  const minute = experimental ? (settings.volume ?? 0) / 1440 : 0;
  const bidAskGap = settings.sell
    ? Math.max(0, originalBestPriceMinor - (settings.highestBuyMinor || 0))
    : Math.max(0, (settings.lowestSellMinor || 0) - originalBestPriceMinor);
  const thin = experimental && thinPrefix(levels, settings, minute, bidAskGap);
  if (thin) {
    return {
      classification: settings.sell ? "isolated-low" : "isolated-high",
      originalBestPriceMinor,
      effectiveBestPriceMinor: thin.price,
      isolatedLevels: levels.slice(0, thin.count),
      levels,
      effectiveLevels: levels.slice(thin.count),
    };
  }

  const lookaheadLevels = Math.max(
    2,
    Math.floor(Number(settings.isolationLookaheadLevels) || 2)
  );
  const localLevels = levels.slice(0, lookaheadLevels + 1);
  const lowerGaps = [];
  for (let index = 1; index + 1 < localLevels.length; index++) {
    lowerGaps.push(direction * (localLevels[index].priceMinor - localLevels[index + 1].priceMinor));
  }
  const typicalLowerGap = median(lowerGaps.filter(gap => gap > 0));
  if (!Number.isFinite(typicalLowerGap) || typicalLowerGap <= 0) return emptyResult;

  const top = levels[0];
  const second = levels[1];
  const topGapMinor = direction * (top.priceMinor - second.priceMinor);
  const topGapRatio = topGapMinor / second.priceMinor;
  const topGapVsTypical = topGapMinor / typicalLowerGap;
  const localQuantity = localLevels.reduce((sum, level) => sum + level.quantity, 0);
  const topQuantityShare = localQuantity > 0 ? top.quantity / localQuantity : 1;
  const minimumGapRatio = Math.max(0, Number(settings.isolationMinimumGapRatio) || 0);
  const gapMultiplier = Math.max(1, Number(settings.isolationGapMultiplier) || 1);
  const maxTopShare = Math.min(
    1,
    Math.max(0, Number(settings.isolationMaxTopShare) || 0)
  );
  const discontinuity = topGapRatio >= minimumGapRatio && topGapVsTypical >= gapMultiplier;
  if (topQuantityShare > maxTopShare
    || !isIsolatedLevel(settings, minute, levels, topGapMinor, bidAskGap, discontinuity)) {
    return {
      ...emptyResult,
      topGapMinor,
      topGapRatio,
      topGapVsTypical,
      topQuantityShare,
    };
  }

  const effectiveLevels = levels.slice(1);
  return {
    classification: settings.sell ? "isolated-low" : "isolated-high",
    originalBestPriceMinor,
    effectiveBestPriceMinor: effectiveLevels[0]?.priceMinor ?? null,
    isolatedLevels: [{
      ...top,
      gapToNextMinor: topGapMinor,
      gapRatio: topGapRatio,
      gapVsTypical: topGapVsTypical,
      localQuantityShare: topQuantityShare,
    }],
    levels,
    effectiveLevels,
    topGapMinor,
    topGapRatio,
    topGapVsTypical,
    topQuantityShare,
  };
}

function buildClusters(walls, clusterGapMinor) {
  const clusters = [];
  walls.forEach(wall => {
    const previous = clusters.at(-1);
    if (
      previous
      && Math.abs(previous.walls.at(-1).priceMinor - wall.priceMinor) <= clusterGapMinor
    ) {
      previous.walls.push(wall);
      previous.bottomPriceMinor = Math.min(previous.bottomPriceMinor, wall.priceMinor);
      previous.topPriceMinor = Math.max(previous.topPriceMinor, wall.priceMinor);
      previous.totalQuantity += wall.quantity;
      previous.maxQuantityRatio = Math.max(previous.maxQuantityRatio, wall.quantityRatio);
      return;
    }
    clusters.push({
      topPriceMinor: wall.priceMinor,
      bottomPriceMinor: wall.priceMinor,
      distanceFromBestMinor: wall.distanceFromBestMinor,
      totalQuantity: wall.quantity,
      maxQuantityRatio: wall.quantityRatio,
      walls: [wall],
    });
  });
  return clusters;
}

/**
 * Detect quantity walls close enough to affect the current best price.
 * Deep support is deliberately excluded even when it is the global maximum.
 */
export function detectBuyOrderWalls(input, options = {}) {
  const settings = { ...DEFAULT_ORDER_WALL_OPTIONS, ...options };
  const isolation = detectIsolatedHighBuyOrder(input, options);
  const levels = isolation.effectiveLevels;
  const suppliedBestPriceMinor = normalizePositiveInteger(options.bestPriceMinor);
  const originalBestPriceMinor = suppliedBestPriceMinor
    ?? isolation.originalBestPriceMinor
    ?? null;
  const bestPriceMinor = isolation.effectiveBestPriceMinor;
  if (levels.length === 0 || bestPriceMinor === null) {
    return {
      classification: "balanced",
      bestPriceMinor,
      originalBestPriceMinor,
      levels,
      walls: [],
      clusters: [],
      nearestCluster: null,
      isolation,
    };
  }

  const maxDistanceRatio = Math.max(0, Number(settings.maxDistanceRatio) || 0);
  const maxDistanceMinor = Math.max(1, Math.floor(bestPriceMinor * maxDistanceRatio));
  const ratioThreshold = Math.max(1, Number(settings.quantityRatioThreshold) || 1);
  const precedingWindow = Math.max(1, Math.floor(Number(settings.precedingWindow) || 1));
  const minimumPrecedingCount = Math.max(
    1,
    Math.floor(Number(settings.minimumPrecedingCount) || 1)
  );
  const clusterGapMinor = Math.max(0, Math.floor(Number(settings.clusterGapMinor) || 0));

  const wallCandidates = [];
  for (let index = 0; index < levels.length; index++) {
    const level = levels[index];
    const distanceFromBestMinor = (settings.sell ? -1 : 1) * (bestPriceMinor - level.priceMinor);
    if (distanceFromBestMinor > maxDistanceMinor) break;
    const baselineQuantity = getPrecedingBaseline(
      levels,
      index,
      precedingWindow,
      minimumPrecedingCount
    );
    if (!Number.isFinite(baselineQuantity) || baselineQuantity <= 0) continue;
    const quantityRatio = level.quantity / baselineQuantity;
    if (quantityRatio < ratioThreshold) continue;
    wallCandidates.push({
      ...level,
      distanceFromBestMinor,
      baselineQuantity,
      quantityRatio,
    });
  }

  const allClusters = buildClusters(wallCandidates, clusterGapMinor);
  const nearestCluster = allClusters[0] || null;
  const walls = nearestCluster?.walls || [];
  const clusters = nearestCluster ? [nearestCluster] : [];
  return {
    classification: walls.length > 0 ? "near-wall" : "balanced",
    bestPriceMinor,
    originalBestPriceMinor,
    maxDistanceMinor,
    levels,
    walls,
    clusters,
    nearestCluster,
    wallCandidates,
    isolation,
  };
}

export const AUTOMATIC_BUY_PRICE_STRATEGIES = Object.freeze([
  "conservative",
  "balanced",
  "aggressive",
]);

export const DEFAULT_AUTOMATIC_BUY_PRICE_RULES = Object.freeze({
  conservative: Object.freeze({
    wallAnchor: "bottom",
    wallOffsetMinor: 0,
    noWallOffsetMinor: -2,
  }),
  balanced: Object.freeze({
    wallAnchor: "top",
    wallOffsetMinor: 0,
    noWallOffsetMinor: -1,
  }),
  aggressive: Object.freeze({
    wallAnchor: "top",
    wallOffsetMinor: 1,
    noWallOffsetMinor: 1,
  }),
});

function normalizeStrategyRule(strategy, input, sell) {
  const fallback = sell ? {
    wallAnchor: "bottom",
    wallOffsetMinor: strategy === "follow" ? -1 : 0,
    noWallOffsetMinor: strategy === "follow" ? -1 : 0,
  } : DEFAULT_AUTOMATIC_BUY_PRICE_RULES[strategy];
  const rule = input && typeof input === "object" ? input : {};
  const integerOrFallback = (value, fallbackValue) => (
    Number.isSafeInteger(Number(value)) ? Number(value) : fallbackValue
  );
  return {
    wallAnchor: (sell ? ["bottom", "previous"] : ["top", "bottom"]).includes(rule.wallAnchor)
      ? rule.wallAnchor
      : fallback.wallAnchor,
    wallOffsetMinor: integerOrFallback(rule.wallOffsetMinor, fallback.wallOffsetMinor),
    noWallOffsetMinor: integerOrFallback(rule.noWallOffsetMinor, fallback.noWallOffsetMinor),
  };
}

/**
 * Choose an automatic buy-order price from validated buy depth.
 * The adjustment is applied after the strategy, then Steam's minimum and the
 * lowest-sell guard are applied to the final price.
 */
export function calculateAutomaticBuyPrice(depth, options = {}) {
  return calculateAutomaticPrice(depth, options, false);
}

export function calculateAutomaticSellPrice(depth, options = {}) {
  return calculateAutomaticPrice(depth, options, true);
}

// A few thin asks can sit together below a gap. Limit their combined size
// to one minute of recent volume, or one item per level without history.
function thinAskReference(detection, depth, tick) {
  const { levels, minimumPriceProtected } = detection.isolation;
  if (minimumPriceProtected) return null;
  const { isolationLookaheadLevels, isolationMinimumGapRatio, quantityRatioThreshold } = DEFAULT_ORDER_WALL_OPTIONS;
  let quantity = levels[0]?.quantity || 0;
  for (let i = 2; i <= isolationLookaheadLevels && i < levels.length; i++) {
    const low = levels[i - 1].priceMinor;
    const next = levels[i];
    quantity += levels[i - 1].quantity;
    if (quantity > (depth.volume ? depth.volume / 1440 : i)) break;
    if (next.priceMinor - low < Math.max(2 * tick, next.priceMinor * isolationMinimumGapRatio)) continue;
    if (low < depth.medianMinor && depth.medianMinor <= next.priceMinor) return depth.medianMinor;
    if (next.quantity >= quantity * quantityRatioThreshold) return next.priceMinor;
  }
  return null;
}

// Avoid joining a wall behind more than five minutes of typical sales.
function sellWallReference(detection, depth, rule, tick) {
  const bottom = detection.nearestCluster.bottomPriceMinor;
  const target = bottom - (rule.wallAnchor === "previous" ? tick : 0);
  if (!depth.volume) return target;
  let ahead = 0;
  for (const level of detection.isolation.levels) {
    if (level.priceMinor > target) break;
    ahead += level.quantity;
    if (ahead > depth.volume / 288) return Math.max(detection.bestPriceMinor, level.priceMinor - tick);
  }
  return target;
}

const REGULAR_PRICE_BAND = 2 * DEFAULT_ORDER_WALL_OPTIONS.maxDistanceRatio;

function regularBid(levels, strategy, price, tick, floor, ceiling, hour) {
  const fiveMinutes = hour / 12;
  const lowest = Math.max(floor, price - Math.floor(price * REGULAR_PRICE_BAND / tick) * tick);
  const highest = Math.min(price + 2 * tick, ceiling);
  let bid = price;
  let ahead = 0;
  let allowance;
  for (let i = 0; i < levels.length; i++) {
    const { priceMinor, quantity } = levels[i];
    const above = (Math.floor(priceMinor / tick) + 1) * tick;
    if (priceMinor < price) {
      // Stop above the next occupied level. Any strategy can join a queue clearing in 30 seconds.
      bid = Math.max(lowest, above);
      allowance ??= Math.max(hour / 120 - ahead - 1,
        strategy === "aggressive" ? 0 : Math.min(fiveMinutes, ahead / 50));
      if (bid === lowest || quantity > allowance) break;
      allowance -= quantity;
      continue;
    }
    // Cross a dominant wall, or a smaller one if at most three minutes of bids remain.
    const lastAhead = (levels[i + 1]?.priceMinor ?? 0) < price;
    if (above <= highest && ((lastAhead && ahead <= 3 * hour && quantity >= Math.max(5, hour, 2 * ahead))
      || (ahead <= hour / 20 && quantity >= Math.max(5, fiveMinutes)))) return above;
    ahead += quantity;
  }
  return bid;
}

// Include filtered levels when comparing actual queue positions.
function buyQueuePrice(depth, detection, strategy, target, tick, floor, guard, isFoil) {
  const band = DEFAULT_ORDER_WALL_OPTIONS.maxDistanceRatio;
  const hour = depth.volume / 24;
  if (!(hour > 0) || tick > detection.bestPriceMinor * band || detection.isolation.minimumPriceProtected) return target;
  const price = Math.max(floor, Math.min(guard ?? Infinity, Math.round(target / tick) * tick));
  if (price % tick) return target;
  const levels = detection.isolation.levels;
  if (isFoil === false) {
    const ceiling = Math.min(detection.bestPriceMinor, guard ?? Infinity);
    const bid = regularBid(levels, strategy, price, tick, floor, ceiling, hour);
    return bid === price ? target : bid;
  }
  let ahead = 0;
  for (const { priceMinor, quantity } of levels) {
    if (priceMinor < price) {
      // After five minutes of turnover, use the gap without losing a place.
      if (ahead <= hour / 12) break;
      const next = (Math.floor(priceMinor / tick) + 1) * tick;
      const lower = Math.max(floor, next, price - Math.floor(price * band / tick) * tick);
      if (lower < price) return lower;
      break;
    }
    if (priceMinor === price) {
      // Bypass a dominant one-hour wall for one tick, never above the effective bid.
      if (price + tick <= detection.bestPriceMinor && price < (guard ?? Infinity)
        && ahead <= hour && quantity >= Math.max(5, hour, 3 * ahead)) return price + tick;
      // Keep priority over subsequent orders at this price when the queue is short.
      if (ahead + quantity <= hour) break;
    }
    ahead += quantity;
  }
  return target;
}

function sellQueuePrice(depth, detection, strategy, target, tick, { feeContext: fees, isFoil }) {
  const { volume, medianMinor } = depth;
  const { levels, minimumPriceProtected } = detection.isolation;
  const [first, second] = levels;
  const follow = strategy === "follow";
  const band = DEFAULT_ORDER_WALL_OPTIONS.maxDistanceRatio;
  if (!(volume > 0) || !medianMinor || !second || minimumPriceProtected || tick > first.priceMinor * band) return target;
  const listed = price => fees
    ? getBuyerPriceForSellerReceive(getSellerReceiveForBuyerPrice(price, fees), fees) : price;
  const cap = price => price + Math.floor(price * (isFoil === false ? REGULAR_PRICE_BAND : band) / tick) * tick;
  const wallSize = Math.max(100, volume / 288);
  if (follow) {
    // A one-minor-unit offset can round back onto a large queue after filtering.
    const best = detection.isolation.effectiveLevels[0];
    if (tick > 1 && typeof isFoil === "boolean" && best.priceMinor === detection.bestPriceMinor
      && best.priceMinor > first.priceMinor && best.quantity >= wallSize) {
      return Math.max(first.priceMinor, best.priceMinor - tick);
    }
    // Wait behind at most one discounted listing, with ten minutes of turnover.
    if (first.quantity !== 1 || volume < 144 || first.priceMinor >= medianMinor
      || target > first.priceMinor || second.priceMinor - first.priceMinor < 2 * tick) return target;
    const price = listed(Math.max(target, (depth.highestBuyMinor || 0) + tick));
    return Math.max(target, Math.min(second.priceMinor - tick, medianMinor, cap(price)));
  }

  const price = listed(target);
  let ahead = 0;
  for (const { priceMinor, quantity } of levels) {
    if (priceMinor > price) {
      // Raise the ask within an empty interval, at most to the recent median.
      if (ahead > 0 && ahead <= volume / 72 && (ahead <= 3 || isFoil === false)) {
        const limited = ahead > 3 || (isFoil && detection.isolation.isolatedLevels.length);
        const limit = Math.min(priceMinor - tick, medianMinor, limited ? cap(price) : Infinity);
        if (limit > target) return Math.max(target, listed(limit));
      }
      break;
    }
    // Avoid joining a wall of at least 100 listings and five minutes of supply.
    if (priceMinor === target && target > first.priceMinor && quantity >= wallSize) {
      return Math.max(first.priceMinor, target - tick);
    }
    ahead += quantity;
  }
  return target;
}

function defaultQueueRule(strategy, rule, sell) {
  const defaults = sell ? normalizeStrategyRule(strategy, null, true) : DEFAULT_AUTOMATIC_BUY_PRICE_RULES[strategy];
  return rule.wallAnchor === defaults.wallAnchor && rule.wallOffsetMinor === defaults.wallOffsetMinor
    && rule.noWallOffsetMinor === defaults.noWallOffsetMinor;
}

// Positive bias pays to pass an occupied level. Negative bias limits the extra queue by turnover.
function biasedQueuePrice(depth, isolation, target, tick, sell, { pricingBias: bias, isFoil, feeContext }) {
  const reference = isolation.effectiveBestPriceMinor;
  if (typeof isFoil !== "boolean" || !(depth.volume > 0) || isolation.minimumPriceProtected
    || !Number.isInteger(bias) || !bias || Math.abs(bias) > 2
    || !reference || tick > reference * DEFAULT_ORDER_WALL_OPTIONS.maxDistanceRatio) return target;
  const minute = depth.volume / 1440;
  const steps = Math.abs(bias);
  // The shared band keeps the strategy order even at rounding boundaries.
  const width = Math.max(steps, Math.floor(steps * reference * 0.015 / tick)) * tick;
  // Use the same descending order for both books and count filtered levels too.
  const sign = sell ? -1 : 1;
  const price = Math.round(target / tick) * tick;
  const listed = sell && feeContext
    ? getBuyerPriceForSellerReceive(getSellerReceiveForBuyerPrice(price, feeContext), feeContext) : price;
  if (!(listed > 0)) return target;
  const start = sign * listed;
  if (bias > 0) {
    let ahead = 0;
    for (const { priceMinor, quantity } of isolation.levels) {
      const level = sign * priceMinor;
      if (level < start) break;
      ahead += quantity;
      if (level < start + width && (bias === 2 || ahead > minute)) {
        return sign * (Math.floor(level / tick) + 1) * tick;
      }
    }
    return target;
  }
  let budget = minute * (bias === -1 ? 5 : 30);
  const limit = start - width;
  let best = start;
  for (const { priceMinor, quantity } of isolation.levels) {
    const level = sign * priceMinor;
    if (level >= start) continue;
    if (level < limit) return sign * limit;
    best = (Math.floor(level / tick) + 1) * tick;
    if (quantity > budget) break;
    budget -= quantity;
    best = Math.ceil(level / tick) * tick;
  }
  return best < start ? sign * best : target;
}

function calculateAutomaticPrice(depth, options, sell) {
  const strategy = (sell ? ["follow", "conservative"] : AUTOMATIC_BUY_PRICE_STRATEGIES).includes(options.strategy)
    ? options.strategy
    : sell ? "follow" : "balanced";
  const highestBuyMinor = normalizePositiveInteger(
    depth?.highestBuyMinor ?? depth?.amtMaxBuyOrder
  );
  const lowestSellMinor = normalizePositiveInteger(
    depth?.lowestSellMinor ?? depth?.amtMinSellOrder
  );
  const incrementMinor = normalizePositiveInteger(options.incrementMinor) ?? 1;
  const bestPriceMinor = sell ? lowestSellMinor : highestBuyMinor;
  if (bestPriceMinor === null) return null;
  const minimumPriceMinor = normalizePositiveInteger(options.minimumPriceMinor) ?? 1;

  const experimentalPricing = options.experimentalPricing === true;
  const detection = detectBuyOrderWalls(
    sell ? depth?.sellLevels ?? depth?.rgCompactSellOrders : depth?.buyLevels ?? depth?.rgCompactBuyOrders,
    {
      clusterGapMinor: incrementMinor,
      incrementMinor,
      volume: depth.volume,
      medianMinor: depth.medianMinor,
      lowestSellMinor,
      highestBuyMinor,
      ...options.wallOptions,
      experimentalPricing,
      isFoil: options.isFoil,
      sell,
      bestPriceMinor,
      minimumPriceMinor,
    }
  );
  const cluster = detection.nearestCluster;
  const thinAsk = sell && !experimentalPricing
    ? thinAskReference(detection, depth, incrementMinor) : null;
  const effectiveBestPriceMinor = thinAsk ?? detection.bestPriceMinor ?? bestPriceMinor;
  const strategyRule = normalizeStrategyRule(strategy, options.strategyRule, sell);
  const useWall = cluster && (sell
    ? strategy === "conservative" && !thinAsk && detection.isolation.isolatedLevels.length < 2
    : strategy !== "aggressive");
  const wallReferencePriceMinor = useWall
    ? sell
      ? sellWallReference(detection, depth, strategyRule, incrementMinor)
      : strategyRule.wallAnchor === "bottom" ? cluster.bottomPriceMinor : cluster.topPriceMinor
    : null;
  let strategyBasePriceMinor = (wallReferencePriceMinor ?? effectiveBestPriceMinor)
    + (cluster && !sell ? strategyRule.wallOffsetMinor : strategyRule.noWallOffsetMinor);

  const adjustmentMinor = Number.isSafeInteger(Number(options.adjustmentMinor))
    ? Number(options.adjustmentMinor)
    : 0;
  if (!sell && lowestSellMinor !== null && lowestSellMinor <= minimumPriceMinor) return null;
  const sellGuardMinor = lowestSellMinor === null
    ? null
    : (Math.ceil(lowestSellMinor / incrementMinor) - 1) * incrementMinor;
  if (experimentalPricing && !adjustmentMinor && defaultQueueRule(strategy, strategyRule, sell)) {
    strategyBasePriceMinor = sell
      ? sellQueuePrice(depth, detection, strategy, strategyBasePriceMinor, incrementMinor, options)
      : buyQueuePrice(depth, detection, strategy, strategyBasePriceMinor, incrementMinor, minimumPriceMinor, sellGuardMinor, options.isFoil);
    if (options.pricingBias) {
      strategyBasePriceMinor = biasedQueuePrice(depth, detection.isolation, strategyBasePriceMinor, incrementMinor, sell, options);
    }
  }
  const adjustedPriceMinor = strategyBasePriceMinor + adjustmentMinor;
  let finalPriceMinor = Math.max(minimumPriceMinor, Math.round(adjustedPriceMinor / incrementMinor) * incrementMinor);
  if (!sell && sellGuardMinor !== null && sellGuardMinor < minimumPriceMinor) return null;
  const buyGuardMinor = !sell || highestBuyMinor === null ? null : (Math.floor(highestBuyMinor / incrementMinor) + 1) * incrementMinor;
  if (sell) finalPriceMinor = Math.max(finalPriceMinor, buyGuardMinor ?? 0);
  else if (sellGuardMinor !== null) finalPriceMinor = Math.min(finalPriceMinor, sellGuardMinor);

  return {
    strategy,
    strategyRule,
    classification: detection.classification,
    highestBuyMinor,
    ...(sell ? { effectiveLowestSellMinor: effectiveBestPriceMinor, buyGuardMinor } : {
      effectiveHighestBuyMinor: effectiveBestPriceMinor,
    }),
    wallReferencePriceMinor,
    strategyBasePriceMinor,
    adjustmentMinor,
    adjustedPriceMinor,
    minimumPriceMinor,
    lowestSellMinor,
    sellGuardMinor,
    finalPriceMinor,
    wasMinimumClamped: sell ? adjustedPriceMinor < minimumPriceMinor : finalPriceMinor > adjustedPriceMinor,
    wasSellGuardClamped: !sell && sellGuardMinor !== null && finalPriceMinor === sellGuardMinor
      && adjustedPriceMinor > sellGuardMinor,
    detection,
  };
}
