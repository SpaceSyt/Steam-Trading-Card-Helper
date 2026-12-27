export const WINTER_SALE_APPID = "5612210";
const PROCESSING_MODES = new Set(["all", "card", "decoration", "background", "emoticon", "event", "booster"]);

export function normalizeProcessingMode(value) {
  return PROCESSING_MODES.has(value) ? value : "card";
}

export function processingModeIncludesCards(value) {
  const mode = normalizeProcessingMode(value);
  return mode === "all" || mode === "card" || mode === "event";
}

export function getProcessingDecorationCategories(value) {
  const mode = normalizeProcessingMode(value);
  if (mode === "all" || mode === "decoration" || mode === "event") return ["background", "emoticon"];
  return mode === "background" || mode === "emoticon" ? [mode] : [];
}

export function processingModeIncludesDecorations(value) {
  return getProcessingDecorationCategories(value).length > 0;
}
