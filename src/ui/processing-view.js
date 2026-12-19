import { state } from "../state.js";
import { createFrameScheduler } from "../utils/dom.js";

// Several workers can finish in one frame, especially on cache hits.
export function createProcessingRefresh(queue, render) {
  const visible = () => document.getElementById("stch-tab-surplus")?.classList.contains("active");
  const schedule = createFrameScheduler(() => {
    if (!queue.stopped && visible()) render();
  });
  return (count = 1) => {
    if ((count === 1 || count % 5 === 0) && visible()) schedule();
  };
}

export function syncProcessingView() {
  const root = document.getElementById("stch-processing-list");
  const empty = document.getElementById("stch-processing-empty");
  if (root && empty) {
    const hasResults = !!root.querySelector(".stch-inv-tile");
    empty.style.display = hasResults ? "none" : "";
    if (!hasResults) {
      empty.textContent = state.surplusScanning || state.grindScanning
        ? "正在检测物品..."
        : state.surplusResults.length || state.grindResults.length
          ? "没有符合条件的物品"
          : "尚未检测到物品";
    }
  }

  const summaryRow = document.getElementById("stch-surplus-summary-row");
  if (summaryRow) {
    const hasSummary = ["stch-surplus-summary", "stch-grind-summary"]
      .some(id => document.getElementById(id)?.textContent);
    summaryRow.style.display = hasSummary ? "" : "none";
  }
}
