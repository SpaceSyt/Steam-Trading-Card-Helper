import { createFrameScheduler } from "./utils/dom.js";

  export function createStatusController({
    tag,
    logId = null,
    statusId = null,
    progressWrapId = null,
    progressBarId = null,
    progressTextId = null,
  }) {
    const scrollToLatest = createFrameScheduler(() => {
      const box = document.getElementById(logId);
      if (box) box.scrollTop = box.scrollHeight;
    });
    function log(msg, type = "") {
      const box = logId ? document.getElementById(logId) : null;
      if (!box) { console.log(`[${tag}]`, msg); return; }
      const line = document.createElement("div");
      if (type) line.className = type;
      line.textContent = `[${new Date().toLocaleTimeString()}] ${msg}`;
      box.appendChild(line);
      scrollToLatest();
    }

    function setStatus(text) {
      if (!statusId) return;
      const el = document.getElementById(statusId);
      if (!el) return;
      el.textContent = text || "";
      el.style.display = text ? "" : "none";
    }

    function setProgress(done, total, text = "") {
      if (!progressWrapId) return;
      const wrap = document.getElementById(progressWrapId);
      const bar = document.getElementById(progressBarId);
      const label = document.getElementById(progressTextId);
      if (!wrap || !bar || !label) return;
      wrap.style.display = "";
      const pct = total > 0 ? Math.min(100, done / total * 100) : 0;
      bar.style.width = `${pct}%`;
      label.textContent = text || `${done}/${total}`;
    }

    function hideProgress() {
      if (!progressWrapId) return;
      const wrap = document.getElementById(progressWrapId);
      if (wrap) wrap.style.display = "none";
    }

    return { log, setStatus, setProgress, hideProgress };
  }
