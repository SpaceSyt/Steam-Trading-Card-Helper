import { SIDEBAR_GEM_SACK_HASH } from "../constants.js";
import { state } from "../state.js";
import { scanQueueFactory } from "../request/queue.js";
import { getWalletForPricing } from "../services/market-wallet.js";
import { isScanQuoteFresh } from "../services/badge-prices.js";
import { getMarketListingUrl } from "../parsers/market-listing.js";
import { fetchWatchQuote, winterCard, WINTER_MARKET_END } from "../services/market-history.js";
import { cardKey, gameItems, groupCards, readWatchlist, saveWatchlist, WATCH_LIMIT } from "../services/market-watchlist.js";
import { createRequestQueuePool, getHtmlRequestConcurrency, runWithConcurrency } from "../utils/concurrency.js";
import { createTextSpan, setStatusText, syncListChildren } from "../utils/dom.js";
import { formatInt, formatMoney } from "../utils/format.js";
import { isPriceOverviewProbeBlocked, updateAllActionStates } from "../ui/action-state.js";

const el = id => document.getElementById("stch-history-" + id);
const status = (message = "", type) => setStatusText("stch-history-status", message, type);
const quotes = new Map();
const rowsByItem = new WeakMap();
const catalog = new Map();
let items = [], queue, timer;
const key = item => cardKey(item.marketHashName);
const title = item => key(item) === SIDEBAR_GEM_SACK_HASH ? "宝石袋" : item.displayName || key(item).replace(/^\d+-/, "");
const money = price => price > 0 ? formatMoney(price) : "—";
const dates = [];
function date(seconds, year) {
  if (!seconds) return "";
  const formatter = dates[Number(year)] ??= new Intl.DateTimeFormat(undefined, {
    month: "2-digit", day: "2-digit", year: year ? "numeric" : undefined,
  });
  return formatter.format(seconds * 1000);
}

function countdown() {
  clearTimeout(timer);
  const timers = el("list").querySelectorAll(".stch-expiry");
  if (!timers.length) return;
  const remaining = WINTER_MARKET_END - Date.now();
  const minutes = Math.ceil(remaining / 60000);
  const text = minutes > 0
    ? `${Math.floor(minutes / 1440)}天${Math.floor(minutes / 60) % 24}时${minutes % 60}分后市场过期` : "市场已过期";
  for (const node of timers) node.textContent = text;
  if (minutes > 0) timer = setTimeout(countdown, remaining % 60000 + 100);
}

function setBusy(active) {
  state.historyRefreshing = active;
  el("refresh").textContent = active ? "停止刷新" : "全部刷新";
  for (const id of ["source", "app", "game", "kind", "search"]) el(id).disabled = active;
  el("list").classList.toggle("busy", active);
  updateSelection();
  updateAllActionStates();
}

export function stopPriceHistoryRefresh({ silent } = {}) {
  clearTimeout(timer);
  if (!queue) return;
  queue.stop();
  queue = null;
  setBusy(false);
  if (!silent) render();
  status(silent ? "" : "已停止刷新");
}

export function resetPriceHistoryRuntime() {
  clearTimeout(timer);
  queue?.stop();
  queue = null;
  catalog.clear();
  state.historyRefreshing = false;
  quotes.clear();
  items = [];
}

async function run(action) {
  if (isPriceOverviewProbeBlocked()) return status("请先停止当前操作", "warn");
  const limit = getHtmlRequestConcurrency(state.cfg);
  const current = queue = createRequestQueuePool(limit, scanQueueFactory(status));
  setBusy(true);
  status();
  try {
    await action(current, limit);
  } catch (err) {
    if (current === queue) status(err?.message || "刷新价格失败", "err");
  } finally {
    if (current === queue) {
      current.stop();
      queue = null;
      setBusy(false);
    }
  }
}

function commit(next) {
  try {
    saveWatchlist(next);
    items = next;
    return true;
  } catch {
    status("无法更新物品列表", "err");
    return false;
  }
}

function quoteFor(item) {
  const quote = quotes.get(item.marketHashName);
  return quote?.currencyId === state.currencyContext?.currencyId
    && quote?.experimentalPricing === state.cfg.experimentalPricing
    && (!state.cfg.experimentalPricing || quote.pricingBias === state.cfg.pricingBias) ? quote : null;
}

async function loadPrices(current, limit, targets) {
  const wallet = await getWalletForPricing(current, true);
  let done = 0, failures = 0;
  await runWithConcurrency(targets, limit, async item => {
    if (current.stopped) return;
    const name = item.marketHashName;
    const quote = await fetchWatchQuote(name, current, wallet, quotes.get(name),
      state.cfg.experimentalPricing, item.category, state.cfg.pricingBias).catch(() => null);
    if (current !== queue) return;
    if (quote) quotes.set(name, quote);
    else {
      quotes.delete(name);
      failures++;
    }
    status(`${++done}/${targets.length}`);
  });
  if (current !== queue) return;
  render();
  status(failures ? `${failures} 件物品查价失败` : "", "warn");
}

function refresh(force = false) {
  const targets = items.filter(item => force || !isScanQuoteFresh(quoteFor(item)?.time));
  if (targets.length) return run((current, limit) => loadPrices(current, limit, targets));
}

function period(hours) {
  if (!hours) return "全部";
  if (hours === 8760) return "1 年";
  return hours <= 24 ? `${hours} 小时` : `${hours / 24} 天`;
}

function amount(value, effective) {
  const node = createTextSpan("", money(value));
  if (effective && value !== effective) node.append(createTextSpan("stch-effective", " / " + money(effective)));
  return node;
}

function rowFor(item) {
  const name = item.marketHashName;
  const foil = key(item) !== name;
  const q = quoteFor(item);
  const cached = rowsByItem.get(item);
  if (cached && cached.quote === q && cached.currency === state.currencyContext) return cached.row;
  const row = document.createElement("div");
  row.className = "stch-h-row" + (foil ? " stch-h-foil" : "");
  row.innerHTML = `<button class="stch-h-drag" aria-label="拖动排序">⠿</button>
    <div class="stch-h-grid"><span class="stch-h-name"><a target="_blank" rel="noopener noreferrer" draggable="false"></a></span></div>
    <div class="stch-h-info"></div>
    <button class="stch-h-remove" aria-label="删除">×</button>`;
  const link = row.querySelector("a");
  link.href = getMarketListingUrl(name);
  const label = link.parentNode;
  const grid = label.parentNode;
  const info = grid.nextElementSibling;
  link.textContent = title(item);
  if (item.category === "emoticon" || item.category === "background") {
    label.append(createTextSpan("stch-h-kind", item.category === "emoticon" ? "表情" : "背景"));
  } else if (/^\d+-/.test(name) && !name.startsWith("753-")) {
    const toggle = document.createElement("button");
    toggle.type = "button";
    toggle.className = "stch-h-type";
    toggle.textContent = foil ? "闪卡" : "普通卡";
    toggle.title = foil ? "切换到普通卡" : "切换到闪卡";
    toggle.onclick = () => { if (!queue) switchCard(item); };
    label.append(toggle);
    if (winterCard(name)) label.append(createTextSpan("stch-expiry", ""));
  }

  const volume = createTextSpan("", "—");
  grid.append(amount(q?.bid, q?.effectiveBid), amount(q?.ask, q?.effectiveAsk), volume);
  if (q) {
    const select = document.createElement("select");
    select.className = "stch-input stch-h-period";
    select.setAttribute("aria-label", "价格走势时间范围");
    const history = q.history;
    const short = document.createElement("optgroup");
    const long = document.createElement("optgroup");
    short.label = "短期";
    long.label = "长期";
    for (const r of history.ranges) (r.short ? short : long).append(new Option(period(r.hours), r.hours));
    select.append(short, long);
    const draw = () => {
      const r = history.ranges.find(r => r.hours === item.hours) || history.ranges.find(r => r.hours === history.defaultHours);
      select.value = r.hours;
      volume.textContent = formatInt(r.volume);
      info.replaceChildren();
      const metric = (text, value, cls, time) => {
        const span = createTextSpan("", text + " ");
        const price = money(value);
        span.append(cls && value > 0 ? createTextSpan(cls, price) : price);
        if (time) span.append(" " + date(time, !r.hours || r.hours >= 8760));
        info.append(span);
        return span;
      };
      if (r.short) {
        metric("建议买价", q.buy, "stch-effective");
        metric("建议卖价", q.sale, "stch-h-sale");
        metric("到手", q.net);
      } else {
        metric("上次成交", history.last, "stch-h-last", history.lastAt);
        metric("上次低价", r.low, "stch-effective", r.lowAt);
        const range = metric("区间", r.low, "stch-effective");
        if (r.volume) range.append(" – ", createTextSpan("stch-h-sale", money(r.high)));
      }
    };
    select.onchange = () => {
      const previous = item.hours;
      item.hours = Number(select.value);
      if (!commit(items)) item.hours = previous;
      draw();
    };
    draw();
    row.append(select);
    link.title = new Date(q.time).toLocaleString();
  }
  row.querySelector(".stch-h-remove").onclick = () => {
    if (!queue && commit(items.filter(x => x !== item))) {
      quotes.delete(name);
      quotes.delete(item.other);
      render();
      showSource();
    }
  };
  rowsByItem.set(item, { row, quote: q, currency: state.currencyContext });
  return row;
}

function render() {
  syncListChildren(el("list"), items.map(rowFor));
  const latest = Math.max(0, ...items.map(item => quoteFor(item)?.time || 0));
  el("time").textContent = latest ? new Date(latest).toLocaleTimeString() : "";
  countdown();
}

function reorder(from, to) {
  if (from === to || to < 0 || to >= items.length) return;
  const next = items.slice();
  next.splice(to, 0, next.splice(from, 1)[0]);
  if (!commit(next)) return;
  const rows = el("list").children;
  const moved = rows[from];
  if (from < to) rows[to].after(moved);
  else rows[to].before(moved);
  moved.firstElementChild.focus({ preventScroll: true });
}

function bindSort(list) {
  const index = node => Array.prototype.indexOf.call(list.children, node);
  list.onkeydown = event => {
    const step = event.key === "ArrowUp" ? -1 : event.key === "ArrowDown" ? 1 : 0;
    if (!step || !event.target.matches(".stch-h-drag")) return;
    event.preventDefault();
    const from = index(event.target.parentNode);
    reorder(from, from + step);
  };
  list.onpointerdown = event => {
    if (event.button || !event.target.matches(".stch-h-drag")) return;
    const row = event.target.parentNode;
    event.preventDefault();
    list.setPointerCapture(event.pointerId);
    row.classList.add("moving");
    let target = row;
    list.onpointermove = e => {
      const bounds = list.getBoundingClientRect();
      if (e.clientY < bounds.top + 24) list.scrollTop -= 15;
      if (e.clientY > bounds.bottom - 24) list.scrollTop += 15;
      const y = Math.max(bounds.top + 1, Math.min(bounds.bottom - 1, e.clientY));
      const hit = document.elementFromPoint(bounds.left + 15, y)?.closest(".stch-h-row");
      if (hit && hit !== target) {
        target.classList.remove("drop");
        target = hit;
        target.classList.add("drop");
      }
    };
    list.onlostpointercapture = () => {
      list.onpointermove = list.onpointerup = list.onlostpointercapture = null;
      row.classList.remove("moving");
      target.classList.remove("drop");
    };
    list.onpointerup = () => {
      if (row.isConnected && target.isConnected) reorder(index(row), index(target));
    };
  };
}

function visitScanned(add) {
  add({ appid: 753, gameName: "Steam", marketHashName: SIDEBAR_GEM_SACK_HASH }, "card");
  for (const rows of [state.results, state.orderResults]) {
    for (const game of rows) if (game.cards?.length) add(game, "card", game.cards);
  }
  for (const rows of [state.surplusResults, state.grindResults]) {
    for (const row of rows) if (row.marketHashName) add(row, row.category);
  }
}

function scannedApps() {
  const select = el("app");
  const previous = select.value;
  const seen = new Set();
  const options = [select.firstElementChild || new Option("选择应用", "")];
  let current = select.firstElementChild?.nextElementSibling;
  visitScanned((row, category) => {
    const id = String(row.appid);
    if (seen.has(id) || !/^\d+$/.test(id) || String(row.marketAppid || 753) !== "753") return;
    seen.add(id);
    const label = row.gameName || id;
    const option = current?.value === id && current.textContent === label ? current : new Option(label, id);
    option.firstKind = category;
    options.push(option);
    current = current?.nextElementSibling;
  });
  syncListChildren(select, options);
  select.value = seen.has(previous) ? previous : "";
}

// Only the selected app needs an item index.
function scannedItems(id, category) {
  const found = new Map();
  visitScanned((row, kind, cards) => {
    if (kind !== category || String(row.appid) !== id || String(row.marketAppid || 753) !== "753") return;
    for (const item of cards || [row]) {
      if (item.marketHashName) found.set(item.marketHashName, item.cardName || item.itemName || item.name);
    }
  });
  return found;
}

async function lookup(id, category, current) {
  const cacheKey = id + category;
  if (catalog.has(cacheKey)) return catalog.get(cacheKey);
  const result = await gameItems(id, category, current);
  if (!current.stopped) catalog.set(cacheKey, result);
  return result;
}

function switchCard(item) {
  run(async (current, limit) => {
    const base = key(item);
    let other = item.other;
    if (!other) {
      const cards = await lookup(base.split("-")[0], "card", current);
      other = [...cards.keys()].find(name => cardKey(name) === base && name !== item.marketHashName);
    }
    if (current.stopped) return;
    if (!other) return status("未找到对应卡牌", "warn");
    const next = { ...item, marketHashName: other, other: item.marketHashName, hours: undefined };
    if (!commit(items.map(x => x === item ? next : x))) return;
    render();
    if (!isScanQuoteFresh(quoteFor(next)?.time)) await loadPrices(current, limit, [next]);
  });
}

function updateSelection() {
  const options = el("options");
  const selected = options.querySelectorAll("input:checked").length;
  const all = el("all");
  all.checked = selected > 0 && selected === options.childElementCount;
  all.indeterminate = selected > 0 && !all.checked;
  el("add").disabled = !!queue || (!selected && el("source").value !== "manual");
}

function showSource(query = false) {
  const source = el("source").value;
  const manual = source === "manual", game = source === "game";
  const id = game ? el("game").value.trim() : el("app").value;
  const category = el("kind").value;
  el("app").title = el("app").selectedOptions[0]?.text || "";
  el("app").hidden = source !== "scan";
  el("game").hidden = el("search").hidden = !game;
  el("manual").hidden = !manual;
  el("kind").hidden = manual || (!game && (!id || id === "753"));
  const options = el("options");
  options.replaceChildren();
  el("all-label").hidden = true;
  updateSelection();
  if (manual || (!game && !id)) return;
  if (!/^[1-9]\d{0,9}$/.test(id)) {
    if (query) status("请输入有效的 AppID", "err");
    return;
  }

  const local = !game && scannedItems(id, category);
  const found = local?.size ? local : catalog.get(id + category);
  if (!found) {
    if (query) run(async current => {
      await lookup(id, category, current);
      if (!current.stopped) showSource();
    });
    return;
  }
  const records = Array.from(found, ([marketHashName, displayName]) => ({ marketHashName, displayName, category }));
  const existing = new Set(items.map(key));
  const fragment = document.createDocumentFragment();
  for (const item of groupCards(records)) {
    if (existing.has(key(item))) continue;
    if (item.other === key(item)) [item.marketHashName, item.other] = [item.other, item.marketHashName];
    const label = document.createElement("label");
    const box = document.createElement("input");
    box.type = "checkbox";
    box.item = item;
    label.append(box, title(item));
    if (key(item) !== item.marketHashName) label.append(" · ", "闪卡");
    fragment.append(label);
  }
  const count = fragment.childNodes.length;
  if (!count) options.textContent = "没有可添加的物品";
  el("all-label").hidden = count <= 1;
  options.append(fragment);
  if (!game && id === "753" && count === 1) {
    options.querySelector("input").checked = true;
    updateSelection();
  }
}

function addItems() {
  let additions;
  if (el("source").value === "manual") {
    let name = el("manual").value.trim();
    if (/^https?:/i.test(name)) {
      try {
        const url = new URL(name);
        if (url.hostname !== "steamcommunity.com" || !url.pathname.startsWith("/market/listings/753/")) throw Error();
        name = decodeURIComponent(url.pathname.split("/").slice(4).join("/")).trim();
      } catch { return status("请输入市场物品名", "err"); }
    }
    if (!name || /[\r\n]/.test(name)) return status("请输入市场物品名", "err");
    if (items.some(item => key(item) === cardKey(name))) return status("物品已在列表中");
    additions = [{ marketHashName: name }];
  } else additions = [...el("options").querySelectorAll("input:checked")].map(box => box.item);
  if (!additions.length || queue) return;
  if (isPriceOverviewProbeBlocked()) return status("请先停止当前操作", "warn");
  if (items.length + additions.length > WATCH_LIMIT) return status(`最多添加 ${WATCH_LIMIT} 件物品`, "warn");
  if (!commit(items.concat(additions))) return;
  el("manual").value = "";
  showSource();
  render();
  refresh();
}

function init() {
  bindSort(el("list"));
  el("source").onchange = el("app").onchange = () => {
    const selected = el("source").value === "scan" && el("app").selectedOptions[0];
    el("kind").value = selected?.firstKind || "card";
    status();
    showSource();
  };
  el("game").oninput = () => showSource();
  el("kind").onchange = () => showSource(el("source").value === "scan" || !!el("game").value.trim());
  el("search").onclick = () => showSource(true);
  el("game").onkeydown = e => { if (e.key === "Enter") el("search").click(); };
  el("manual").onkeydown = e => { if (e.key === "Enter") addItems(); };
  el("all").onchange = e => {
    for (const box of el("options").querySelectorAll("input")) box.checked = e.target.checked;
    updateSelection();
  };
  el("options").onchange = updateSelection;
  el("add").onclick = addItems;
  el("refresh").onclick = () => queue ? stopPriceHistoryRefresh() : refresh(true);
}

export function activatePriceHistoryTab() {
  if (!el("add").onclick) init();
  if (queue) return;
  try {
    const previous = new Map(items.map(item => [item.marketHashName, item]));
    items = readWatchlist().map(item => {
      const old = previous.get(item.marketHashName);
      return old && old.hours === item.hours && old.other === item.other
        && old.category === item.category && old.displayName === item.displayName ? old : item;
    });
    const retained = new Set(items.flatMap(item => [item.marketHashName, item.other]));
    for (const name of quotes.keys()) if (!retained.has(name)) quotes.delete(name);
    el("picker").hidden = false;
  } catch {
    items = [];
    el("picker").hidden = true;
    render();
    return status("无法读取物品列表", "err");
  }
  status();
  render();
  scannedApps();
  showSource();
  refresh();
}
