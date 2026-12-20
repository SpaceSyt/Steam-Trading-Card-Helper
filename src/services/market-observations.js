import { upsertManyStoredMarketCache } from "./market-cache.js";

export function persistMarketObservations(records) {
  try {
    if (Array.isArray(records) && !records.length) return { ok: true, saved: false };
    const result = upsertManyStoredMarketCache(Array.isArray(records) ? records : [records]);
    if (!result.ok) console.warn("[STCH] Market cache:", result.diagnostics);
    return result;
  } catch (error) {
    console.warn("[STCH] Market cache:", error);
    return { ok: false, saved: false };
  }
}
