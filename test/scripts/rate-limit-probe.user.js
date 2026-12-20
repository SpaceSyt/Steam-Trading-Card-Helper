// ==UserScript==
// @name         Steam Rate Limit Probe
// @namespace    https://github.com/SpaceSyt/Steam-Trading-Card-Helper
// @version      4.0.0
// @description  Probe Steam request limits across selectable endpoints and request transports
// @match        *://steamcommunity.com/id/*/badges*
// @match        *://steamcommunity.com/profiles/*/badges*
// @grant        GM_addStyle
// @grant        GM_xmlhttpRequest
// @grant        unsafeWindow
// @connect      steamcommunity.com
// @license      MIT
// ==/UserScript==

(() => {
  "use strict";

  const $J = unsafeWindow.jQuery || unsafeWindow.$ || null;
  const DEFAULTS = Object.freeze({
    target: "historyRange",
    transport: "fetch",
    scheduleMode: "fixed",
    interval: 200,
    perMinute: 20,
    batchSize: 20,
    batchPause: 53000,
    useBatchPause: false,
    maxRequests: 40,
    publicCards: true,
    maxBadgePages: 1,
    autoTune: false,
    minInterval: 100,
    tuneStep: 25,
    backoffStep: 100,
    autoDownload: false,
  });

  const TARGET_LABELS = Object.freeze({
    historyRange: "成交历史 · QueryPriceHistory (Range)",
    historyFull: "成交历史 · QueryPriceHistory (完整)",
    orderbook: "订单簿 · Load",
    search: "批量卖价 · Search",
    description: "物品描述 · QueryDescription",
    recentSales: "最近成交 · QueryRecentSales",
    priceoverview: "市场价格 · priceoverview",
    listing: "市场挂牌页",
    pricehistory: "旧版成交历史 · pricehistory",
    marketsearch: "旧版搜索 · search/render",
    gamecards: "游戏卡牌页",
    badges: "徽章列表页",
    inventory: "社区库存 API",
    mixed: "混合轮询",
  });

  // Fixed public samples keep badge and gamecards traffic out of a market run.
  const PUBLIC_CARDS = [
    "730-Anarchist", "730-Balkan", "730-FBI", "730-IDF", "730-SWAT",
    "440-ENGINEER (Trading Card)", "440-MEDIC (Trading Card)", "440-SOLDIER (Trading Card)",
    "440-SCOUT (Trading Card)", "440-SPY (Trading Card)", "440-HEAVY (Trading Card)",
    "440-PYRO (Trading Card)", "440-DEMOMAN (Trading Card)", "440-SNIPER (Trading Card)",
    "570-Tusk (Trading Card)", "570-Tiny (Trading Card)", "570-Vengeful Spirit (Trading Card)",
    "570-Tidehunter (Trading Card)", "570-Riki (Trading Card)", "570-Bounty Hunter (Trading Card)",
    "570-Razor (Trading Card)", "570-Phantom Lancer (Trading Card)",
  ];
  const CARD_TARGETS = ["historyRange", "historyFull", "orderbook", "description", "priceoverview", "listing", "pricehistory"];

  const TRANSPORT_LABELS = Object.freeze({
    fetch: "fetch",
    xhr: "XMLHttpRequest",
    jquery: "jQuery.ajax",
    gm: "GM_xmlhttpRequest",
  });

  const SCHEDULE_LABELS = Object.freeze({
    fixed: "固定启动间隔",
    serial: "串行等待响应",
  });

  const state = { ...DEFAULTS, currentInterval: DEFAULTS.interval, running: false };
  resetCounters();

  let modalEl;
  const el = name => document.getElementById("rlp-" + name);
  const gauge = '<svg width="22" height="22" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" aria-hidden="true"><path d="M3.5 18a10 10 0 1 1 17 0H3.5ZM12 13l5-5"/><circle cx="12" cy="13" r="1"/></svg>';

  GM_addStyle(`
    #rlp-entry {
      margin: 5px 10px; padding: 6px 12px; display: inline-flex; align-items: center; gap: 6px;
      background: #203950; border: 1px solid #466a85; color: #b2e2ff; font: 14px/1.4 sans-serif;
      border-radius: 5px; cursor: pointer; vertical-align: middle;
    }
    #rlp-entry:hover { background: #285477; color: white; }
    #rlp-modal {
      color-scheme: dark; --line: #33485e; --sub: #b2c4d5; --blue: #87d6ff;
      --green: #6ce2bb; --red: #ff9e91; --gold: #ffd183;
      position: fixed; inset: 0; margin: min(16vh, 140px) auto auto; padding: 0;
      width: min(880px, 96vw); max-width: none; max-height: 80dvh; box-sizing: border-box;
      background: #172536; color: #f3f8ff; border: 1px solid #405971; border-radius: 12px;
      box-shadow: 0 20px 80px #0009; overscroll-behavior: contain; text-align: left;
      font: 14px/1.55 system-ui, "Microsoft YaHei", sans-serif; font-variant-numeric: tabular-nums;
    }
    #rlp-modal::backdrop { background: #060d19b8; }
    #rlp-modal * { box-sizing: border-box; }
    #rlp-modal [hidden] { display: none !important; }
    #rlp-modal :focus-visible { outline: 2px solid var(--blue); outline-offset: 2px; }
    #rlp-modal button, #rlp-modal input, #rlp-modal select {
      font: inherit; color: inherit; margin: 0; border-radius: 6px; min-width: 0;
    }
    #rlp-modal button {
      background: transparent; color: var(--blue); padding: 6px 8px; cursor: pointer; border: 0; white-space: nowrap;
    }
    #rlp-modal button:hover { background: #ffffff10; color: white; }
    #rlp-modal button:disabled { opacity: .62; cursor: default; }
    #rlp-modal header, #rlp-modal .rlp-line {
      display: flex; align-items: center; gap: 8px; flex-wrap: wrap;
    }
    #rlp-modal header {
      background: linear-gradient(105deg,#213d55,#1a2b3f); padding: 13px 20px; border-bottom: 1px solid var(--line);
    }
    #rlp-modal header svg { color: var(--blue); width: 26px; height: 26px; }
    #rlp-modal h2 { color: inherit; font-family: inherit; font-size: 19px; font-weight: 600; margin: 0; letter-spacing: .03em; }
    #rlp-modal .rlp-end { margin-left: auto; }
    #rlp-modal #rlp-close { color: var(--sub); font-size: 24px; line-height: 1; padding: 4px 8px; }
    #rlp-modal form, #rlp-modal section { margin: 0; padding: 20px 22px; }
    #rlp-modal section { border-top: 1px solid var(--line); background: #111f2e; }
    #rlp-modal fieldset { border: none; margin: 0; padding: 0; min-width: 0; }
    #rlp-modal .rlp-fields { display: grid; grid-template-columns: minmax(280px, 1fr) repeat(3, minmax(100px, .41fr)) 116px; gap: 12px; align-items: end; }
    #rlp-modal label { display: block; min-width: 0; color: #d1deeb; font: inherit; }
    #rlp-modal label > span, #rlp-modal select {
      display: flex; align-items: center; width: 100%; margin-top: 6px; background: #0e1b2b;
      border: 1px solid #425b73; color: white; height: 40px; border-radius: 6px; padding: 0 10px;
    }
    #rlp-modal select { display: block; cursor: pointer; }
    #rlp-modal input[type=number] { background: none; border: none; width: 100%; height: 100%; padding: 0; font-size: 16px; }
    #rlp-modal label > span:focus-within { outline: 2px solid var(--blue); }
    #rlp-modal input[type=number]:focus-visible { outline: 0; }
    #rlp-modal input[type=checkbox] { accent-color: var(--blue); width: 16px; height: 16px; vertical-align: -3px; margin-right: 7px; }
    #rlp-modal label:has(input[type=checkbox]) { cursor: pointer; }
    #rlp-modal small, #rlp-modal .rlp-muted { color: var(--sub); font: inherit; }
    #rlp-modal small { white-space: nowrap; }
    #rlp-modal #rlp-start, #rlp-modal #rlp-stop { height: 40px; font-size: 15px; font-weight: 650; color: #092137; background: #7ed2ff; }
    #rlp-modal #rlp-stop { background: #ffb4a7; color: #42170e; }
    #rlp-modal :is(#rlp-start,#rlp-stop):hover { filter: brightness(1.1); }
    #rlp-modal #rlp-options { margin-top: 14px; }
    #rlp-modal #rlp-more { margin-left: -8px; }
    #rlp-modal #rlp-more::after {
      content: ""; display: inline-block; width: 6px; height: 6px; margin: 0 0 3px 9px;
      border: solid currentColor; border-width: 0 1.5px 1.5px 0; transform: rotate(45deg);
    }
    #rlp-modal #rlp-more[aria-expanded=true]::after { transform: rotate(225deg); margin-bottom: 0; }
    #rlp-modal #rlp-advanced { margin-top: 12px; border-top: 1px solid var(--line); padding-top: 16px; }
    #rlp-modal .rlp-grid { display: grid; grid-template-columns: repeat(4,minmax(0,1fr)); gap: 14px; align-items: center; }
    #rlp-modal .rlp-group { gap: 16px 24px; margin-top: 16px; }
    #rlp-modal #rlp-outcome { font-size: 18px; font-weight: 600; overflow-wrap: anywhere; }
    #rlp-modal .ok { color: var(--green); }
    #rlp-modal .err { color: var(--red); }
    #rlp-modal .warn { color: var(--gold); }
    #rlp-modal .info { color: var(--blue); }
    #rlp-modal #rlp-track { display: flex; gap: 3px; margin: 14px 0 8px; height: 12px; }
    #rlp-modal #rlp-track i { flex: 1; background: currentColor; border-radius: 2px; }
    #rlp-modal #rlp-track .empty { color: #34485d; }
    #rlp-modal #rlp-stats { margin: 18px 0; }
    #rlp-modal #rlp-stats b { font-weight: 600; color: #f3f8ff; display: block; font-size: 21px; }
    #rlp-modal details { border-top: 1px solid var(--line); }
    #rlp-modal summary { cursor: pointer; padding: 12px 0 0; }
    #rlp-modal #rlp-log { margin-top: 10px; max-height: 200px; overflow: auto; line-height: 1.8; overflow-wrap: anywhere; }
    #rlp-modal #rlp-log div { border-bottom: 1px solid #243449; padding: 3px 0; }
    #rlp-modal #rlp-result-output { width: 100%; height: 130px; background: #0b1824; color: white; }
    #rlp-modal table { width: 100%; font: inherit; text-align: left; border-collapse: collapse; }
    #rlp-modal th, #rlp-modal td { color: inherit; padding: 7px 10px 7px 0; border-bottom: 1px solid var(--line); text-align: left; }
    #rlp-modal th { color: var(--sub); font-weight: normal; white-space: nowrap; }
    @media (max-width: 820px), (max-height: 620px) {
      #rlp-modal { margin-top: 4dvh; max-height: 92dvh; }
    }
    @media (max-width: 820px) {
      #rlp-modal .rlp-fields { grid-template-columns: repeat(3, minmax(0,1fr)); gap: 10px 6px; }
      #rlp-modal .rlp-fields > :is(label:first-child,button) { grid-column: 1 / -1; }
      #rlp-modal .rlp-grid { grid-template-columns: repeat(2,minmax(0,1fr)); }
      #rlp-modal form, #rlp-modal section, #rlp-modal header { padding: 14px; }
      #rlp-modal label > span { padding: 0 6px; }
      #rlp-modal #rlp-plan { width: 100%; }
    }
  `);

  function sleep(ms) {
    return new Promise(resolve => setTimeout(resolve, Math.max(0, ms)));
  }

  async function sleepInterruptible(ms, label) {
    const endAt = Date.now() + Math.max(0, ms);
    let lastSeconds = null;
    while (state.running && Date.now() < endAt) {
      const remaining = Math.max(0, endAt - Date.now());
      const seconds = Math.max(1, Math.ceil(remaining / 1000));
      if (label && seconds !== lastSeconds) {
        lastSeconds = seconds;
        setStatus(label + "，" + seconds + " 秒后继续");
      }
      await sleep(Math.min(250, remaining));
    }
    if (label && state.running) setStatus("");
  }

  function formatDuration(ms) {
    if (!Number.isFinite(ms)) return "—";
    if (ms < 1000) return Math.round(ms) + " ms";
    if (ms < 60000) return Number((ms / 1000).toFixed(1)) + " 秒";
    const seconds = Math.round(ms / 1000);
    return Math.floor(seconds / 60) + " 分" + (seconds % 60 ? " " + seconds % 60 + " 秒" : "");
  }

  function getProfileUrl() {
    const direct = String(unsafeWindow.g_strProfileURL || "").replace(/\/$/, "");
    if (direct) return direct;
    const match = location.href.match(/^(https?:\/\/steamcommunity\.com\/(?:id|profiles)\/[^/]+)/i);
    return match ? match[1] : "";
  }

  function getSteamId() {
    const candidates = [
      unsafeWindow.g_steamID,
      unsafeWindow.g_steamID64,
      document.documentElement.innerHTML.match(/"steamid"\s*:\s*"(\d{17})"/i)?.[1],
      document.documentElement.innerHTML.match(/g_steamID\s*=\s*"(\d{17})"/i)?.[1],
    ];
    return String(candidates.find(value => /^\d{17}$/.test(String(value || ""))) || "");
  }

  function log(message, className = "") {
    if (!modalEl) return;
    const box = el("log");
    const line = document.createElement("div");
    line.className = className;
    line.textContent = message;
    box.prepend(line);
    if (box.childElementCount > 800) box.lastElementChild.remove();
  }

  function setStatus(text) {
    if (modalEl) el("status").textContent = text;
  }

  function updateStats() {
    if (!modalEl) return;
    const sent = state.dispatchedRequests;
    const total = state.maxRequests;
    const finished = !!state.reportText;
    const elapsed = state.probeStartTime ? Date.now() - state.probeStartTime : 0;
    const title = el("outcome");
    let text = state.probeStartTime ? "测速中" : "正在准备样本";
    let tone = "info";
    if (state.first429At || state.stopReason === "HTTP 429") {
      text = state.first429At ? `第 ${state.first429At} 次请求触发限流（429）` : "已触发限流（429）";
      tone = "err";
    } else if (finished) {
      if (!reachedRequestLimit() || state.stopReason === "手动停止") {
        text = state.stopReason;
        tone = text === "手动停止" ? "warn" : "err";
      } else if (state.totalOther) {
        const first = state.requests.find(row => row.problem);
        text = `${state.totalOther} 次失败` + (first ? `，第 ${first.number} 次返回 ${first.problem}` : "");
        tone = "warn";
      } else {
        text = `${sent} 次请求全部成功`;
        tone = "ok";
      }
    } else if (!state.running) {
      text = "正在停止";
    }
    if (text !== title.textContent) title.textContent = text;
    title.className = tone;
    el("count").textContent = `已发 ${sent}${total ? " / " + total : ""} 次`
      + (state.inFlight ? `，等待 ${state.inFlight} 个响应` : "");
    el("time").textContent = "用时 " + formatDuration(elapsed);
    el("success").textContent = state.totalSuccess;
    el("errors").textContent = state.totalOther + state.total429;
    el("latency").textContent = state.totalRequests ? Math.round(state.latencyTotal / state.totalRequests) + " ms" : "—";
    el("peak").textContent = state.peakPerMinute;
    renderTrack(sent, total);
  }

  function renderTrack(sent, total) {
    const track = el("track");
    const length = Math.min(40, total || 40);
    const start = Math.max(0, sent - length);
    const offset = sent - state.requests.length;
    if (track.childElementCount !== length) track.innerHTML = "<i></i>".repeat(length);
    for (let i = 0; i < length; i++) {
      const row = state.requests[start + i - offset];
      const bar = track.children[i];
      const color = !row ? "empty" : row.status == null ? "info" : row.status === 429 ? "err" : row.problem ? "warn" : "ok";
      if (bar.className !== color) bar.className = color;
      const hint = !row ? "" : `#${row.number} · ${row.problem || (row.status ? "HTTP " + row.status : "等待响应")}`
        + (row.latencyMs == null ? "" : ` · ${row.latencyMs} ms`);
      if (bar.title !== hint) bar.title = hint;
    }
    el("range").textContent = total && total <= length ? "" : `第 ${start + 1}–${start + length} 次`;
    el("more-stats").textContent = `最长连续成功 ${state.maxSuccessStreak} 次 · 峰值并发 ${state.maxInFlight} · `
      + `当前间隔 ${state.currentInterval} ms · 第 ${state.batchNum} 批`
      + (state.bestInterval == null ? "" : ` · 整批成功的最短间隔 ${state.bestInterval} ms`);
  }

  async function scanBadgePages() {
    const profileUrl = getProfileUrl();
    if (!profileUrl) throw new Error("无法获取 Profile URL");
    const badges = [];
    const seen = new Set();

    for (let page = 1; page <= state.maxBadgePages && state.running; page++) {
      setStatus(`徽章页 ${page}/${state.maxBadgePages}`);
      const response = await fetch(`${profileUrl}/badges/?sort=p&p=${page}`, {
        credentials: "include", signal: AbortSignal.timeout(20000),
      });
      if (!response.ok) throw new Error(`徽章页 HTTP ${response.status}`);
      const html = await response.text();
      const doc = new DOMParser().parseFromString(html, "text/html");
      const rows = [...doc.querySelectorAll(".badge_row")];
      if (rows.length === 0) break;

      for (const row of rows) {
        const link = row.querySelector(".badge_row_overlay, a[href*='/gamecards/']");
        const href = link?.getAttribute("href") || "";
        const match = href.match(/\/gamecards\/(\d+)/);
        if (!match || seen.has(match[1])) continue;
        seen.add(match[1]);
        const title = row.querySelector(".badge_title")?.textContent || "";
        badges.push({
          appid: match[1],
          gameName: title.replace(/(?:查看详情|View details|徽章)$/gi, "").trim(),
        });
      }

      log(`徽章页 ${page}: ${rows.length} 行，累计 ${badges.length} 个 AppID`, "info");
      const hasNext = !!doc.querySelector(`a.pagebtn[href*="p=${page + 1}"]`);
      if (!hasNext) break;
    }

    state.badges = badges;
    setStatus("");
    log(`徽章池已准备：${badges.length} 个 AppID`, badges.length ? "ok" : "warn");
  }

  function addMarketHash(pool, seen, raw) {
    const value = String(raw || "").trim();
    if (!value || seen.has(value)) return;
    seen.add(value);
    pool.push(value);
  }

  async function collectCardPool() {
    const profileUrl = getProfileUrl();
    const pool = [];
    const seen = new Set();

    for (let index = 0; index < state.badges.length && state.running; index++) {
      const badge = state.badges[index];
      setStatus(`卡牌页 ${index + 1}/${state.badges.length}`);
      try {
        const response = await fetch(`${profileUrl}/gamecards/${badge.appid}/?l=english`, {
          credentials: "include", signal: AbortSignal.timeout(20000),
        });
        if (response.status === 429) {
          state.stopReason = "卡牌样本 HTTP 429";
          state.running = false;
          return;
        }
        if (!response.ok) {
          log(`[${badge.appid}] gamecards HTTP ${response.status}`, "warn");
          continue;
        }
        const html = await response.text();
        const doc = new DOMParser().parseFromString(html, "text/html");
        const multibuy = doc.querySelector('a[href*="/market/multibuy"]')?.getAttribute("href") || "";
        if (multibuy) {
          const url = new URL(multibuy.replace(/&amp;/g, "&"), location.origin);
          url.searchParams.getAll("items[]").forEach(item => addMarketHash(pool, seen, item));
        }
        doc.querySelectorAll('a[href*="/market/listings/753/"]').forEach(link => {
          const href = link.getAttribute("href") || "";
          const match = href.match(/\/market\/listings\/753\/(.+?)(?:\?|#|$)/);
          if (!match) return;
          try {
            addMarketHash(pool, seen, decodeURIComponent(match[1]));
          } catch (_) {
            addMarketHash(pool, seen, match[1]);
          }
        });
      } catch (error) {
        log(`[${badge.appid}] 卡牌样本读取失败: ${error?.message || error}`, "warn");
      }
    }

    state.cardPool = pool;
    setStatus("");
    log(`卡牌池已准备：${pool.length} 个 market hash name`, pool.length ? "ok" : "warn");
  }

  async function prepareProbeData() {
    const needsCards = CARD_TARGETS.includes(state.target) || state.target === "mixed";
    const needsBadges = ["gamecards", "mixed"].includes(state.target) || (needsCards && !state.publicCards);
    if (needsBadges) await scanBadgePages();
    if (!state.running) return;
    if (needsBadges && state.badges.length === 0) {
      throw new Error("没有可用的徽章样本");
    }
    if (needsCards && state.publicCards) state.cardPool = PUBLIC_CARDS;
    else if (needsCards) await collectCardPool();
    if (!state.running) return;
    if (needsCards && state.cardPool.length === 0) {
      throw new Error("没有可用的卡牌市场样本");
    }
    if (["inventory", "mixed"].includes(state.target)) state.steamId = getSteamId();
    if (["inventory", "mixed"].includes(state.target) && !state.steamId) {
      if (state.target === "inventory") throw new Error("无法读取 SteamID，不能探测库存 API");
      log("混合模式未读取到 SteamID，将跳过库存 API", "warn");
    }
  }

  function nextCard() {
    const value = state.cardPool[state.cardIndex % state.cardPool.length];
    state.cardIndex++;
    return value;
  }

  function nextBadge() {
    const value = state.badges[state.badgeIndex % state.badges.length];
    state.badgeIndex++;
    return value;
  }

  function getAvailableMixedTargets() {
    const targets = ["search", "recentSales", "marketsearch", "badges"];
    if (state.cardPool.length) targets.unshift(...CARD_TARGETS);
    if (state.badges.length) targets.push("gamecards");
    if (state.steamId) targets.push("inventory");
    return targets;
  }

  function marketQuery(target, action, args, sample) {
    const params = new URLSearchParams({ q: action, qp: JSON.stringify(args) });
    const path = target === "orderbook" ? "orderbook" : "actions";
    const headers = { "x-valve-request-type": "queryAction" };
    if (target === "historyRange") headers.Range = "bytes=0-63,-4096";
    return { target, sample, headers, url: `https://steamcommunity.com/market/${path}?${params}` };
  }

  function buildProbeRequest(selectedTarget = state.target, requestNumber = state.dispatchedRequests + 1) {
    const profileUrl = getProfileUrl();
    let target = selectedTarget;
    if (target === "mixed") {
      const available = getAvailableMixedTargets();
      target = available[state.mixedIndex % available.length];
      state.mixedIndex++;
    }

    if (target === "search") {
      return marketQuery(target, "Search", [{
        appid: 753,
        filters: {
          Game: ["app_730", "app_440", "app_570"],
          item_class: ["item_class_2"],
          cardborder: ["cardborder_0"],
        },
        price: { eCurrency: 1 }, start: 0, count: 100,
      }], "730, 440, 570");
    }
    if (target === "recentSales") return marketQuery(target, "QueryRecentSales", [], "全市场");
    if (["historyRange", "historyFull", "orderbook", "description"].includes(target)) {
      const card = nextCard();
      const action = target === "orderbook" ? "Load" : target === "description" ? "QueryDescription" : "QueryPriceHistory";
      return marketQuery(target, action, [753, card], card);
    }
    if (target === "priceoverview") {
      const card = nextCard();
      return {
        target,
        sample: card,
        url: `https://steamcommunity.com/market/priceoverview/?appid=753&currency=23&market_hash_name=${encodeURIComponent(card)}`,
      };
    }
    if (target === "listing") {
      const card = nextCard();
      return {
        target,
        sample: card,
        url: `https://steamcommunity.com/market/listings/753/${encodeURIComponent(card)}?l=english`,
      };
    }
    if (target === "pricehistory") {
      const card = nextCard();
      return {
        target,
        sample: card,
        url: `https://steamcommunity.com/market/pricehistory/?appid=753&market_hash_name=${encodeURIComponent(card)}`,
      };
    }
    if (target === "marketsearch") {
      const start = ((requestNumber - 1) % 10) * 10;
      return {
        target,
        sample: `start=${start}`,
        url: `https://steamcommunity.com/market/search/render/?query=&start=${start}&count=10&search_descriptions=0&sort_column=popular&sort_dir=desc&appid=753&norender=1`,
      };
    }
    if (target === "gamecards") {
      const badge = nextBadge();
      return {
        target,
        sample: badge.gameName || badge.appid,
        url: `${profileUrl}/gamecards/${badge.appid}/?l=english`,
      };
    }
    if (target === "badges") {
      const page = ((requestNumber - 1) % state.maxBadgePages) + 1;
      return {
        target,
        sample: `p=${page}`,
        url: `${profileUrl}/badges/?sort=p&p=${page}`,
      };
    }
    if (target === "inventory") {
      return {
        target,
        sample: state.steamId,
        url: `https://steamcommunity.com/inventory/${state.steamId}/753/6?l=english&count=1`,
      };
    }
    throw new Error(`不支持的探测目标: ${target}`);
  }

  async function requestWithFetch(url, headers) {
    const response = await fetch(url, { headers, credentials: "include", cache: "no-store", signal: AbortSignal.timeout(20000) });
    const text = response.ok ? await response.text() : "";
    return { status: response.status, text };
  }

  function requestWithXhr(url, headers) {
    return new Promise((resolve, reject) => {
      const xhr = new XMLHttpRequest();
      xhr.open("GET", url, true);
      for (const [key, value] of Object.entries(headers)) xhr.setRequestHeader(key, value);
      xhr.withCredentials = true;
      xhr.timeout = 20000;
      xhr.onload = () => resolve({ status: xhr.status, text: xhr.responseText || "" });
      xhr.onerror = () => reject(new Error("XMLHttpRequest 网络错误"));
      xhr.ontimeout = () => reject(new Error("XMLHttpRequest 超时"));
      xhr.send();
    });
  }

  function requestWithJquery(url, headers) {
    if (!$J?.ajax) return Promise.reject(new Error("当前页面没有 jQuery.ajax"));
    return new Promise((resolve, reject) => {
      $J.ajax({
        url,
        headers,
        timeout: 20000,
        method: "GET",
        dataType: "text",
        cache: false,
        xhrFields: { withCredentials: true },
      }).done((data, _textStatus, jqXHR) => {
        resolve({ status: jqXHR?.status || 200, text: typeof data === "string" ? data : "" });
      }).fail((jqXHR, textStatus, errorThrown) => {
        if (jqXHR?.status) {
          resolve({ status: jqXHR.status, text: jqXHR.responseText || "" });
        } else {
          reject(new Error(errorThrown || textStatus || "jQuery.ajax 网络错误"));
        }
      });
    });
  }

  function requestWithGm(url, headers) {
    if (typeof GM_xmlhttpRequest !== "function") {
      return Promise.reject(new Error("GM_xmlhttpRequest 不可用"));
    }
    return new Promise((resolve, reject) => {
      GM_xmlhttpRequest({
        method: "GET",
        url,
        headers,
        timeout: 20000,
        anonymous: false,
        withCredentials: true,
        onload: response => resolve({
          status: response.status || 0,
          text: response.responseText || "",
        }),
        onerror: () => reject(new Error("GM_xmlhttpRequest 网络错误")),
        ontimeout: () => reject(new Error("GM_xmlhttpRequest 超时")),
      });
    });
  }

  function responseProblem(request, { status, text }) {
    if (status < 200 || status >= 300) return `HTTP ${status}`;
    const { target } = request;
    if (!request.headers && !["priceoverview", "pricehistory", "marketsearch", "inventory"].includes(target)) return;
    if (target === "historyRange" && status === 206) {
      const ranges = [...text.matchAll(/Content-Range: bytes (\d+)-(\d+)\/(\d+)\r?\n\r?\n([^\r\n]+)/gi)];
      const [head, tail] = ranges;
      if (ranges.length !== 2 || head[1] !== "0" || head[3] !== tail[3]
        || +head[2] + 1 !== head[4].length || +tail[2] + 1 !== +tail[3]
        || +tail[1] + tail[4].length !== +tail[3] || !head[4].includes('"prices":[') || !tail[4].endsWith("]}}")) {
        return "成交历史分段无效";
      }
      return;
    }
    let body;
    try {
      body = JSON.parse(text);
    } catch {
      return "响应不是 JSON";
    }
    const data = body?.data;
    if (body?.success === false || data?.success === false) return "success=false";
    if (Number.isInteger(data?.eResult) && data.eResult !== 1) return `eResult=${data.eResult}`;
    if (!request.headers) return body?.success ? undefined : "缺少成功标记";
    if (!data) return "缺少 data";
    if (target === "search" && (data.eResult !== 1 || !Array.isArray(data.results))) return "搜索结果无效";
    if (target === "orderbook" && (data.success !== true || !data.data)) return "订单簿无效";
    if (["historyFull", "historyRange"].includes(target) && !Array.isArray(data.prices)) return "成交历史无效";
  }

  async function sendProbeRequest(request) {
    const { headers = {} } = request;
    const targetUrl = new URL(request.url);
    targetUrl.searchParams.set("_rlp", `${Date.now()}-${request.number}`);
    const url = targetUrl.href;
    state.inFlight++;
    state.maxInFlight = Math.max(state.maxInFlight, state.inFlight);
    try {
      const send = { fetch: requestWithFetch, xhr: requestWithXhr, jquery: requestWithJquery, gm: requestWithGm };
      const pending = send[state.transport](url, headers);
      updateStats();
      return await pending;
    } finally {
      state.inFlight--;
    }
  }

  function recordResult(request, result) {
    state.totalRequests++;
    state.latencyTotal += result.latencyMs;
    state.byTarget[request.target] ||= { total: 0, success: 0, limited: 0, other: 0 };
    const targetStats = state.byTarget[request.target];
    targetStats.total++;

    if (!result.problem) {
      state.totalSuccess++;
      state.currentSuccessStreak++;
      state.maxSuccessStreak = Math.max(state.maxSuccessStreak, state.currentSuccessStreak);
      targetStats.success++;
      return "success";
    }
    state.currentSuccessStreak = 0;
    if (result.status === 429) {
      state.total429++;
      state.first429At ??= request.number;
      targetStats.limited++;
      return "limited";
    }
    state.totalOther++;
    targetStats.other++;
    return "other";
  }

  function applyAutoTune(hit429, completedBatch) {
    if (completedBatch) {
      state.bestInterval = Math.min(state.bestInterval ?? Infinity, state.currentInterval);
    } else {
      state.cleanBatches = 0;
    }
    if (!state.autoTune) return;
    if (hit429) {
      state.currentInterval = Math.min(5000, state.currentInterval + state.backoffStep);
      if (state.useBatchPause) state.batchPause = Math.min(300000, state.batchPause + 5000);
      log(`收到 429，下次启动间隔调整为 ${state.currentInterval}ms`, "warn");
      return;
    }
    if (!completedBatch) return;
    state.cleanBatches++;
    if (state.cleanBatches < 2 || state.currentInterval <= state.minInterval) return;
    const oldInterval = state.currentInterval;
    state.currentInterval = Math.max(state.minInterval, oldInterval - state.tuneStep);
    state.cleanBatches = 0;
    log(`自动调优: 两个完整成功批次，间隔 ${oldInterval}→${state.currentInterval}ms`, "info");
  }

  function reachedRequestLimit() {
    return state.maxRequests > 0 && state.dispatchedRequests >= state.maxRequests;
  }

  async function executeProbeRequest(request) {
    const startedAt = Date.now();
    const startMs = startedAt - state.probeStartTime;
    const rows = state.requests;
    while (rows[state.windowStart]?.startMs <= startMs - 60000) state.windowStart++;
    // Bound long-running traces without discarding any active window entries.
    if (!state.maxRequests && state.windowStart >= 2000) {
      rows.splice(0, 1000);
      state.windowStart -= 1000;
    }
    const inLastMinute = rows.length - state.windowStart + 1;
    state.peakPerMinute = Math.max(state.peakPerMinute, inLastMinute);
    const row = {
      number: request.number, target: request.target, startMs, inLastMinute,
      gapMs: rows.length ? startMs - rows.at(-1).startMs : null,
    };
    rows.push(row);
    try {
      const result = await sendProbeRequest(request);
      row.status = result.status;
      row.problem = responseProblem(request, result);
    } catch (error) {
      row.status = -1;
      row.problem = "网络错误";
      log(`#${request.number} 网络错误 ${error?.message || error}`, "err");
    }
    row.latencyMs = Date.now() - startedAt;
    if (row.status === 429) {
      if (modalEl) el("stop").disabled = true;
      setStatus("");
      state.stopReason = "HTTP 429";
      state.running = false;
    }
    return { request, result: row };
  }

  function processProbeResult(entry) {
    const { request, result } = entry;
    const outcome = recordResult(request, result);
    const detail = result.problem || "HTTP " + result.status;
    const gap = result.gapMs == null ? "" : ` · 间隔 ${formatDuration(result.gapMs)}`;
    log(`#${request.number} · ${detail} · ${result.latencyMs} ms${gap} · ${TARGET_LABELS[request.target]} · ${request.sample}`,
      outcome === "success" ? "ok" : outcome === "limited" ? "err" : "warn");
    updateStats();
  }

  async function waitForSlot() {
    const previous = state.requests.at(-1);
    if (!previous) return;
    const serialDelay = state.scheduleMode === "serial" ? previous.latencyMs : 0;
    const nextStart = previous.startMs + serialDelay + state.currentInterval;
    const oldest = state.perMinute && state.requests.at(-state.perMinute);
    const windowOpens = oldest ? oldest.startMs + 60000 : 0;
    const delay = state.probeStartTime + Math.max(nextStart, windowOpens) - Date.now();
    if (delay > 0) await sleepInterruptible(delay, windowOpens > nextStart ? "已达每分钟上限" : "");
  }

  async function runBatch(requestCount) {
    const jobs = [];
    const entries = [];
    let next = 0;
    for (let index = 0; index < requestCount && state.running; index++) {
      await waitForSlot();
      if (!state.running) break;
      const number = ++state.dispatchedRequests;
      const request = { ...buildProbeRequest(state.target, number), number };
      const job = executeProbeRequest(request).then(entry => {
        // Count streaks in dispatch order even when responses arrive out of order.
        entries[index] = entry;
        while (entries[next]) processProbeResult(entries[next++]);
      });
      jobs.push(job);
      if (state.scheduleMode === "serial") await job;
    }
    await Promise.all(jobs);
    return entries.length === state.batchSize && entries.every(entry => !entry.result.problem);
  }

  async function probeLoop() {
    state.probeStartTime = Date.now();

    while (state.running && !reachedRequestLimit()) {
      state.batchNum++;
      const remaining = state.maxRequests > 0
        ? state.maxRequests - state.dispatchedRequests
        : state.batchSize;
      const batchRequestCount = Math.min(state.batchSize, remaining);

      log(`第 ${state.batchNum} 批 · ${batchRequestCount} 次 · 间隔 ${state.currentInterval} ms`, "info");

      const completedBatch = await runBatch(batchRequestCount);
      applyAutoTune(state.total429 > 0, completedBatch);
      updateStats();
      if (!state.running || reachedRequestLimit()) break;
      if (state.useBatchPause && state.batchPause > 0) {
        await sleepInterruptible(state.batchPause, "批次冷却");
      }
    }

    if (!state.stopReason) state.stopReason = reachedRequestLimit() ? `达到请求上限 ${state.maxRequests}` : "手动停止";
    if (state.target === "mixed") {
      for (const [target, stats] of Object.entries(state.byTarget)) {
        log(`${TARGET_LABELS[target]} · 成功 ${stats.success}/${stats.total}`, "info");
      }
    }
  }

  function buildReportData() {
    const finishedAt = Date.now();
    const durationMs = state.probeStartTime ? finishedAt - state.probeStartTime : 0;
    return {
      generatedAt: new Date(finishedAt).toISOString(),
      configuration: {
        target: state.target,
        targetLabel: TARGET_LABELS[state.target],
        transport: state.transport,
        transportLabel: TRANSPORT_LABELS[state.transport],
        scheduleMode: state.scheduleMode,
        scheduleLabel: SCHEDULE_LABELS[state.scheduleMode],
        intervalMs: state.initialInterval,
        perMinute: state.perMinute,
        cardCount: state.cardPool.length,
        publicCards: state.publicCards,
        batchSize: state.batchSize,
        batchPauseEnabled: state.useBatchPause,
        batchPauseMs: state.useBatchPause ? state.batchPause : 0,
        maxRequests: state.maxRequests,
        autoTune: state.autoTune,
        minIntervalMs: state.autoTune ? state.minInterval : null,
        successStepMs: state.autoTune ? state.tuneStep : null,
        backoffStepMs: state.autoTune ? state.backoffStep : null,
      },
      result: {
        stopReason: state.stopReason || "unknown",
        durationMs,
        dispatchedRequests: state.dispatchedRequests,
        completedRequests: state.totalRequests,
        successfulRequests: state.totalSuccess,
        limitedRequests: state.total429,
        otherResponses: state.totalOther,
        first429Request: state.first429At,
        peakRequestsIn60s: state.peakPerMinute,
        currentSuccessStreak: state.currentSuccessStreak,
        maxSuccessStreak: state.maxSuccessStreak,
        maxConcurrency: state.maxInFlight,
        averageLatencyMs: state.totalRequests > 0
          ? Number((state.latencyTotal / state.totalRequests).toFixed(2))
          : null,
        requestsPerSecond: durationMs > 0
          ? Number((state.totalRequests / (durationMs / 1000)).toFixed(3))
          : null,
        bestCleanBatchIntervalMs: state.bestInterval,
      },
      byTarget: state.byTarget,
      omittedRequests: state.dispatchedRequests - state.requests.length,
      requests: state.requests,
    };
  }

  function downloadReport(reportText = state.reportText) {
    if (!reportText) return;
    const blob = new Blob([reportText], { type: "application/json;charset=utf-8" });
    const url = URL.createObjectURL(blob);
    const anchor = document.createElement("a");
    const stamp = new Date().toISOString().replace(/[:.]/g, "-");
    anchor.href = url;
    anchor.download = `steam-rate-limit-${state.target}-${stamp}.json`;
    document.body.appendChild(anchor);
    anchor.click();
    anchor.remove();
    setTimeout(() => URL.revokeObjectURL(url), 1000);
  }

  async function copyReport() {
    if (!state.reportText) {
      setStatus("暂无可复制的报告");
      return;
    }
    try {
      await navigator.clipboard.writeText(state.reportText);
      setStatus("报告已复制到剪贴板");
    } catch (_) {
      const output = document.getElementById("rlp-result-output");
      output.hidden = false;
      output.select();
      let copied = false;
      try { copied = document.execCommand("copy"); } catch {}
      output.hidden = copied;
      setStatus(copied ? "报告已复制到剪贴板" : "复制失败，请手动选择报告内容");
    }
  }

  function generateReport() {
    state.reportText = JSON.stringify(buildReportData(), null, 2);
    const output = document.getElementById("rlp-result-output");
    if (output) output.value = state.reportText;

    if (state.autoDownload) downloadReport();
  }

  function numberField(id, name, label, unit, max, min = 0) {
    const value = name === "batchPause" ? DEFAULTS.batchPause / 1000 : DEFAULTS[name];
    return `<label>${label}<span><input id="rlp-${id}" name="${name}" type="number" inputmode="numeric"
      required min="${min}" max="${max}" value="${value}"><small>${unit}</small></span></label>`;
  }

  function checkField(id, name, label) {
    return `<label><input type="checkbox" id="rlp-${id}" name="${name}" ${DEFAULTS[name] ? "checked" : ""}>${label}</label>`;
  }

  function options(labels) {
    return Object.entries(labels).map(([value, label]) =>
      `<option value="${value}" ${value === "jquery" && !$J?.ajax ? "disabled" : ""}>${label}</option>`).join("");
  }

  function showAdvanced(open) {
    el("advanced").hidden = !open;
    el("more").setAttribute("aria-expanded", String(open));
  }

  function syncControls() {
    const fields = el("form").elements;
    const target = fields.target.value;
    const needsCards = CARD_TARGETS.includes(target) || target === "mixed";
    const needsPages = ["gamecards", "mixed", "badges"].includes(target) || (needsCards && !fields.publicCards.checked);
    fields.publicCards.parentElement.hidden = !needsCards;
    fields.maxBadgePages.closest("label").hidden = fields.maxBadgePages.disabled = !needsPages;
    fields.batchPause.disabled = !fields.useBatchPause.checked;
    fields.batchPause.closest("label").hidden = fields.batchPause.disabled;
    el("tuning").hidden = el("tuning").disabled = !fields.autoTune.checked;
    const plan = el("plan");
    plan.className = "rlp-end rlp-muted";
    const count = fields.maxRequests.valueAsNumber;
    const limit = fields.perMinute.valueAsNumber;
    const gap = fields.interval.valueAsNumber;
    if (![fields.maxRequests, fields.interval, fields.perMinute].every(input => input.validity.valid)) {
      plan.textContent = "请检查请求参数";
      plan.className = "rlp-end warn";
    } else if (!count || !limit || !gap) {
      plan.textContent = [!count && "持续运行", !limit && "每分钟不限次", !gap && "无请求间隔"].filter(Boolean).join(" · ");
      plan.className = "rlp-end warn";
    } else if (fields.autoTune.checked || fields.useBatchPause.checked || fields.scheduleMode.value === "serial") {
      plan.textContent = [fields.scheduleMode.value === "serial" && "串行请求", fields.useBatchPause.checked && "批次暂停",
        fields.autoTune.checked && "自动调速"].filter(Boolean).join(" · ");
    } else {
      const last = count - 1;
      const ms = last * gap + Math.floor(last / limit) * Math.max(0, 60000 - limit * gap);
      const pause = count > limit ? 60000 - (limit - 1) * gap : 0;
      const wait = pause > gap + 1000 ? `第 ${limit} 次后等待约 ${formatDuration(pause)} · ` : "";
      plan.textContent = last ? `${wait}约 ${formatDuration(ms)} 发完` : "仅请求一次";
    }
  }

  function readControls() {
    const fields = el("form").elements;
    for (const name of Object.keys(DEFAULTS)) {
      const input = fields[name];
      if (input.matches(":disabled")) {
        state[name] = DEFAULTS[name];
        continue;
      }
      const value = input.type === "checkbox" ? input.checked : input.type === "number" ? input.valueAsNumber : input.value;
      state[name === "interval" ? "currentInterval" : name] = name === "batchPause" ? value * 1000 : value;
    }
    if (state.autoTune) state.currentInterval = Math.max(state.minInterval, state.currentInterval);
  }

  function setBusy(busy) {
    for (const control of el("form").querySelectorAll("input,select,#rlp-reset,#rlp-more")) {
      control.disabled = busy;
    }
    el("start").hidden = busy;
    el("stop").hidden = !busy;
    el("stop").disabled = false;
    el("options").hidden = busy;
    if (busy) showAdvanced(false);
    else syncControls();
  }

  function keepPreviousResult() {
    if (!state.reportText) return;
    const rows = el("recent");
    const tr = rows.insertRow(0);
    const result = state.first429At ? `#${state.first429At} 限流`
      : state.totalOther ? `${state.totalOther} 次失败` : reachedRequestLimit() ? "完成" : state.stopReason;
    for (const text of [TARGET_LABELS[state.target], state.initialInterval + " ms", state.perMinute || "不限",
      `${state.totalSuccess}/${state.totalRequests}`, el("latency").textContent, result]) {
      tr.insertCell().textContent = text;
    }
    tr.lastElementChild.className = el("outcome").className;
    if (rows.rows.length > 5) rows.deleteRow(-1);
    el("history").hidden = false;
  }

  function resetCounters() {
    state.stopReason = "";
    state.cleanBatches = 0;
    state.bestInterval = null;
    state.totalRequests = 0;
    state.dispatchedRequests = 0;
    state.totalSuccess = 0;
    state.total429 = 0;
    state.totalOther = 0;
    state.batchNum = 0;
    state.probeStartTime = null;
    state.initialInterval = state.currentInterval;
    state.requests = [];
    state.windowStart = 0;
    state.peakPerMinute = 0;
    state.latencyTotal = 0;
    state.currentSuccessStreak = 0;
    state.maxSuccessStreak = 0;
    state.first429At = null;
    state.byTarget = {};
    state.inFlight = 0;
    state.maxInFlight = 0;
    state.reportText = "";
    state.badges = [];
    state.cardPool = [];
    state.badgeIndex = 0;
    state.cardIndex = 0;
    state.mixedIndex = 0;
    state.steamId = "";
  }

  async function startProbe(event) {
    event.preventDefault();
    if (state.running || el("start").hidden) return;
    keepPreviousResult();
    readControls();
    resetCounters();
    state.running = true;
    setBusy(true);
    el("result").hidden = false;
    el("export").hidden = true;
    el("log").replaceChildren();
    el("result-output").value = "";
    el("result-output").hidden = true;
    el("caption").textContent = `${TARGET_LABELS[state.target]} · ${state.transport} · ${state.currentInterval} ms · `
      + (state.perMinute ? `${state.perMinute} 次/分钟` : "每分钟不限次");
    modalEl.scrollTop = 0;
    el("stop").focus({ preventScroll: true });
    updateStats();
    const timer = setInterval(updateStats, 1000);
    try {
      await prepareProbeData();
      if (state.running) await probeLoop();
    } catch (error) {
      state.stopReason = error?.message || String(error);
      log(`测速中断 · ${state.stopReason}`, "err");
    } finally {
      clearInterval(timer);
      state.running = false;
      setStatus("");
      generateReport();
      el("export").hidden = false;
      el("interval").value = state.currentInterval;
      if (state.useBatchPause) el("batch-pause").value = state.batchPause / 1000;
      setBusy(false);
      updateStats();
    }
  }

  function stopProbe() {
    if (!state.running) return;
    state.stopReason = "手动停止";
    state.running = false;
    el("stop").disabled = true;
    setStatus("");
    updateStats();
  }

  function closeModal() {
    if (state.running && !confirm("停止本次测速并关闭？")) return;
    stopProbe();
    modalEl.close();
  }

  function buildModal() {
    modalEl = document.createElement("dialog");
    modalEl.id = "rlp-modal";
    modalEl.setAttribute("aria-labelledby", "rlp-title");
    modalEl.innerHTML = `
      <header>
        ${gauge}<h2 id="rlp-title">接口测速</h2>
        <span class="rlp-end rlp-muted">遇到 429 限流自动停止</span>
        <button id="rlp-close" type="button" aria-label="关闭">×</button>
      </header>
      <form id="rlp-form">
        <div class="rlp-fields">
          <label>接口<select id="rlp-target" name="target" autofocus>${options(TARGET_LABELS)}</select></label>
          ${numberField("interval", "interval", "请求间隔", "ms", 5000)}
          ${numberField("per-minute", "perMinute", "每分钟上限", "次", 1000)}
          ${numberField("max-requests", "maxRequests", "总请求数", "次", 100000)}
          <button id="rlp-start" type="submit">▶ 开始测速</button>
          <button id="rlp-stop" type="button" hidden>■ 停止</button>
        </div>
        <div class="rlp-line" id="rlp-options">
          <button type="button" id="rlp-more" aria-controls="rlp-advanced" aria-expanded="false">高级设置</button>
          <button type="button" id="rlp-reset">恢复默认</button>
          <span class="rlp-end rlp-muted" id="rlp-plan"></span>
        </div>
        <div id="rlp-advanced" hidden>
          <div class="rlp-grid">
            <label>请求方式<select id="rlp-transport" name="transport">${options(TRANSPORT_LABELS)}</select></label>
            <label>发送时机<select id="rlp-schedule-mode" name="scheduleMode">${options(SCHEDULE_LABELS)}</select></label>
            ${numberField("batch-size", "batchSize", "每批请求数", "次", 1000, 1)}
            ${numberField("max-pages", "maxBadgePages", "最多读取徽章页", "页", 20, 1)}
            ${numberField("batch-pause", "batchPause", "批次间隔", "秒", 300)}
          </div>
          <div class="rlp-line rlp-group">
            ${checkField("public-cards", "publicCards", `使用 ${PUBLIC_CARDS.length} 张公开卡牌`)}
            ${checkField("use-batch-pause", "useBatchPause", "批次间暂停")}
            ${checkField("auto-tune", "autoTune", "自动调速")}
            ${checkField("auto-download", "autoDownload", "结束后下载 JSON")}
          </div>
          <fieldset id="rlp-tuning" hidden>
            <div class="rlp-grid rlp-group">
              ${numberField("min-interval", "minInterval", "最短间隔", "ms", 5000)}
              ${numberField("tune-step", "tuneStep", "连续两批成功后缩短", "ms", 1000, 1)}
              ${numberField("backoff-step", "backoffStep", "429 后下次增加", "ms", 5000, 1)}
            </div>
          </fieldset>
        </div>
      </form>
      <section id="rlp-result" hidden>
        <div class="rlp-line">
          <strong id="rlp-outcome" role="status"></strong>
          <div id="rlp-export" class="rlp-line rlp-end" hidden>
            <button id="rlp-copy-report" type="button">复制 JSON</button>
            <button id="rlp-download-report" type="button">下载 JSON</button>
          </div>
          <span id="rlp-status" class="warn" role="status"></span>
        </div>
        <div class="rlp-muted" id="rlp-caption"></div>
        <div id="rlp-track" aria-hidden="true"></div>
        <div class="rlp-line rlp-muted"><span id="rlp-count"></span><span id="rlp-range"></span><span id="rlp-time" class="rlp-end"></span></div>
        <div class="rlp-grid rlp-muted" id="rlp-stats">
          <div>成功次数<b id="rlp-success"></b></div><div>失败次数<b id="rlp-errors"></b></div>
          <div>平均响应时间<b id="rlp-latency"></b></div><div>60 秒内最多发出<b id="rlp-peak"></b></div>
        </div>
        <textarea id="rlp-result-output" aria-label="JSON 报告" readonly hidden></textarea>
        <details>
          <summary>请求明细</summary>
          <div class="rlp-muted" id="rlp-more-stats"></div>
          <div id="rlp-log" tabindex="0"></div>
        </details>
      </section>
      <section id="rlp-history" hidden>
        <strong>本页测速记录</strong>
        <div style="overflow:auto">
          <table><thead><tr><th>接口</th><th>初始间隔</th><th>每分钟上限</th><th>成功/已发</th><th>平均响应</th><th>结果</th></tr></thead>
          <tbody id="rlp-recent"></tbody></table>
        </div>
      </section>`;
    document.body.appendChild(modalEl);
    modalEl.addEventListener("cancel", event => { event.preventDefault(); closeModal(); });
    el("close").addEventListener("click", closeModal);
    el("form").addEventListener("submit", startProbe);
    el("form").addEventListener("input", syncControls);
    el("form").addEventListener("invalid", event => {
      if (el("advanced").contains(event.target)) showAdvanced(true);
    }, true);
    el("more").addEventListener("click", () => showAdvanced(el("advanced").hidden));
    el("reset").addEventListener("click", () => {
      el("form").reset();
      syncControls();
    });
    el("stop").addEventListener("click", stopProbe);
    el("copy-report").addEventListener("click", copyReport);
    el("download-report").addEventListener("click", () => downloadReport());
    syncControls();
  }

  function injectEntryButton() {
    if (el("entry")) return;
    const target = document.querySelector(".profile_xp_block") || document.querySelector(".badges_header");
    const button = document.createElement("button");
    button.id = "rlp-entry";
    button.type = "button";
    button.innerHTML = gauge + "接口测速";
    button.addEventListener("click", () => {
      if (!modalEl) buildModal();
      modalEl.showModal();
    });
    if (target) target.appendChild(button);
    else document.body.prepend(button);
  }

  if (document.readyState === "loading") {
    document.addEventListener("DOMContentLoaded", injectEntryButton, { once: true });
  } else {
    injectEntryButton();
  }
})();
