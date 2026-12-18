export const DEFAULT_ORDER_WALL_OPTIONS = Object.freeze({
  isolationMinimumGapRatio: 0.03,
  isolationGapMultiplier: 2,
  isolationLookaheadLevels: 4,
  isolationMaxTopShare: 0.25,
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
  const byPrice = new Map();
  if (!Array.isArray(input)) return [];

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

/**
 * Detect a single isolated best-price level before looking for quantity walls.
 * Isolation needs both a relative price discontinuity and weak local support;
 * a small absolute order count alone is never enough.
 */
export function detectIsolatedHighBuyOrder(input, options = {}) {
  const settings = { ...DEFAULT_ORDER_WALL_OPTIONS, ...options };
  const direction = settings.sell ? -1 : 1;
  const levels = normalizeBuyOrderLevels(input, settings.sell);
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
  const isolated = topGapRatio >= minimumGapRatio
    && topGapVsTypical >= gapMultiplier
    && topQuantityShare <= maxTopShare;
  if (!isolated) {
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
  const isolation = detectIsolatedHighBuyOrder(input, settings);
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
  levels.forEach((level, index) => {
    const distanceFromBestMinor = (settings.sell ? -1 : 1) * (bestPriceMinor - level.priceMinor);
    if (distanceFromBestMinor < 0 || distanceFromBestMinor > maxDistanceMinor) return;
    const baselineQuantity = getPrecedingBaseline(
      levels,
      index,
      precedingWindow,
      minimumPrecedingCount
    );
    if (!Number.isFinite(baselineQuantity) || baselineQuantity <= 0) return;
    const quantityRatio = level.quantity / baselineQuantity;
    if (quantityRatio < ratioThreshold) return;
    wallCandidates.push({
      ...level,
      distanceFromBestMinor,
      baselineQuantity,
      quantityRatio,
    });
  });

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

  const detection = detectBuyOrderWalls(
    sell ? depth?.sellLevels ?? depth?.rgCompactSellOrders : depth?.buyLevels ?? depth?.rgCompactBuyOrders,
    {
      clusterGapMinor: incrementMinor,
      ...options.wallOptions,
      sell,
      bestPriceMinor,
      minimumPriceMinor,
    }
  );
  const cluster = detection.nearestCluster;
  const thinAsk = sell ? thinAskReference(detection, depth, incrementMinor) : null;
  const effectiveBestPriceMinor = thinAsk ?? detection.bestPriceMinor ?? bestPriceMinor;
  const strategyRule = normalizeStrategyRule(strategy, options.strategyRule, sell);
  const useWall = cluster && (sell ? strategy === "conservative" && !thinAsk : strategy !== "aggressive");
  const wallReferencePriceMinor = useWall
    ? sell
      ? sellWallReference(detection, depth, strategyRule, incrementMinor)
      : strategyRule.wallAnchor === "bottom" ? cluster.bottomPriceMinor : cluster.topPriceMinor
    : null;
  const strategyBasePriceMinor = (wallReferencePriceMinor ?? effectiveBestPriceMinor)
    + (cluster && !sell ? strategyRule.wallOffsetMinor : strategyRule.noWallOffsetMinor);

  const adjustmentMinor = Number.isSafeInteger(Number(options.adjustmentMinor))
    ? Number(options.adjustmentMinor)
    : 0;
  if (!sell && lowestSellMinor !== null && lowestSellMinor <= minimumPriceMinor) return null;
  const sellGuardMinor = lowestSellMinor === null
    ? null
    : (Math.ceil(lowestSellMinor / incrementMinor) - 1) * incrementMinor;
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
