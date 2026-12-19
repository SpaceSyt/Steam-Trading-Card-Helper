import { getHtmlRequestConcurrency } from "../utils/concurrency.js";
import { isUnlimitedLevelBadge } from "../utils/badge.js";
import { getSurplusReservePolicy } from "./surplus-policy.js";

function badgeRowLevel(row) {
  const current = row.querySelector(".badge_current");
  const description = current?.querySelector(".badge_info_description");
  if (current?.querySelector(".badge_empty .badge_empty_circle")) return description ? null : 0;
  const text = description?.querySelector(".badge_info_title + div")?.textContent.trim();
  const match = /^Level ([1-5]),\s*[\d,]+ XP$/i.exec(text);
  return match ? Number(match[1]) : null;
}

// The badge list can rule out whole groups. Any potentially actionable card
// still goes through its detailed gamecards page before it is shown.
export async function findFullyReservedGroups(groups, profileUrl, queue) {
  const pending = new Map(groups.map(group => [`${group.appid}_${Number(group.isFoil)}`, group]));
  const reserved = new Set();
  const cardsPrefix = `${profileUrl}/gamecards/`;
  for (let page = 1; pending.size >= 8 && !queue.stopped; page++) {
    let doc;
    try {
      const { text } = await queue.fetch(`${profileUrl}/badges/?l=english&sort=p&p=${page}`);
      doc = new DOMParser().parseFromString(text, "text/html");
    } catch {
      break;
    }
    const before = reserved.size;
    for (const row of doc.querySelectorAll(".badge_row")) {
      const href = row.querySelector("a.badge_row_overlay")?.getAttribute("href") || "";
      if (!href.startsWith(cardsPrefix)) continue;
      const match = /^(\d+)\/?(?:\?border=([01]))?$/.exec(href.slice(cardsPrefix.length));
      if (!match) continue;
      const key = `${match[1]}_${match[2] || 0}`;
      const group = pending.get(key);
      if (!group) continue;
      const badgeName = row.querySelector(".badge_title")?.textContent.trim();
      if (!badgeName || isUnlimitedLevelBadge({ ...group, badgeName })) continue;
      const level = badgeRowLevel(row);
      if (level === null || (group.isFoil && level > 1)) continue;
      pending.delete(key);
      const { reservePerCard } = getSurplusReservePolicy({ ...group, level });
      if ([...group.cardsByHash.values()].every(card =>
        card.totalCount <= reservePerCard && !card.assets.some(asset => asset.pendingQuantity)
      )) reserved.add(group);
    }
    if (reserved.size === before || !doc.querySelector(`a.pagebtn[href$="p=${page + 1}"]`)) break;
  }
  return reserved;
}

// Read only pages advertised by Steam and consume them in order, even when later requests finish first.
export function createBadgePageReader(profileUrl, sort, cfg, queue) {
  const pending = new Map();
  const concurrency = getHtmlRequestConcurrency(cfg);
  const maxPages = cfg.maxBadgePages;
  const fetchPage = page => queue.fetch(`${profileUrl}/badges/?sort=${sort}&p=${page}`)
    .catch(error => ({ error }));
  return async page => {
    const response = await (pending.get(page) || fetchPage(page));
    pending.delete(page);
    if (response?.error) throw response.error;
    const text = response?.text || "";
    const doc = new DOMParser().parseFromString(text, "text/html");
    let hasNext = false;
    let last = page;
    if (page < maxPages && !queue.stopped) {
      for (const link of doc.querySelectorAll("a.pagelink[href], a.pagebtn[href]")) {
        const target = Number(link.getAttribute("href").match(/[?&]p=(\d+)(?:&|#|$)/)?.[1]);
        if (target === page + 1 && link.classList.contains("pagebtn")) hasNext = true;
        if (target > last) last = target;
      }
    }
    if (hasNext && concurrency > 1) {
      const end = Math.min(last, maxPages, page + concurrency);
      for (let i = page + 1; i <= end; i++) {
        if (!pending.has(i)) pending.set(i, fetchPage(i));
      }
    }
    return { doc, text, status: response?.status, hasNext };
  };
}

  export async function scanBadgePages(profileUrl, cfg, onProgress, queue) {
    // detect current sort from URL, default to "p" (in progress)
    const curUrl = new URL(window.location.href);
    const curSort = curUrl.searchParams.get("sort") || "p";

    const readPage = createBadgePageReader(profileUrl, curSort, cfg, queue);
    const candidates = [];
    const seen = new Set();
    const perPage = 150;
    const scanModeLabel = cfg.foilScanMode ? "闪卡" : "普通卡";

    for (let page = 1; page <= cfg.maxBadgePages; page++) {
      const rangeStart = (page - 1) * perPage + 1;
      const rangeEnd = page * perPage;
      onProgress?.(`扫描${scanModeLabel}徽章 ${rangeStart}-${rangeEnd}（第 ${page} 页）…`);
      const { doc, text, status, hasNext } = await readPage(page);
      if (!text) {
        if (page === 1) throw new Error(`Failed to fetch badges: ${status}`);
        break;
      }

      const rows = doc.querySelectorAll(".badge_row");
      const actualEnd = Math.min(rangeEnd, rangeStart + rows.length - 1);
      if (rows.length === 0) break;

      let pageCandidateCount = 0;

      for (const row of rows) {
        const overlay = row.querySelector(".badge_row_overlay");
        if (!overlay) continue;
        const href = overlay.getAttribute("href") || "";

        // extract appid from /gamecards/{appid}/ or /badges/{appid}/
        const m = href.match(/\/(?:gamecards|badges)\/(\d+)\/?(\?|$)/);
        if (!m) continue;
        const appid = m[1];
        const sourceIsFoil = href.includes("border=1");
        if (!cfg.foilScanMode && sourceIsFoil) continue;
        const isFoil = !!cfg.foilScanMode;
        const key = `${appid}_${isFoil ? 1 : 0}`;
        if (seen.has(key)) continue;
        seen.add(key);

        // skip completed badges (no card progress shown)
        const progressEl = row.querySelector(".badge_progress_info");
        if (!progressEl) continue;
        const progressText = progressEl.textContent.trim();
        // "已收集 X / Y 张卡牌" or "Collected X / Y cards"
        const countMatch = progressText.match(/(\d+)\s*\/\s*(\d+)/);
        if (!countMatch) continue;
        const owned = parseInt(countMatch[1], 10);
        const totalInSet = parseInt(countMatch[2], 10);

        // In foil mode the visible progress may belong to the normal badge, so
        // keep broader app candidates and let the ?border=1 card page decide.
        if (!cfg.foilScanMode && (owned === 0 || owned >= totalInSet)) continue;

        // game name
        const titleEl = row.querySelector(".badge_title");
        let gameName = "";
        if (titleEl) {
          gameName = (titleEl.querySelector(".badge_title_row")?.textContent
            || titleEl.textContent)
            .replace(/(?:View details|查看详情|[\u200B\u200C\u200D\ufeff])/gi, "")
            .trim();
        }

        // drops remaining
        let dropsRemaining = 0;
        const dropsEl = row.querySelector(".progress_info_bold");
        if (dropsEl) {
          const dt = dropsEl.textContent;
          const dm = dt.match(/(\d+)\s*(?:张剩余卡牌掉落|card drops? remaining)/i);
          if (dm) dropsRemaining = parseInt(dm[1], 10);
        }

        candidates.push({ appid, isFoil, gameName, dropsRemaining, totalInSet });
        pageCandidateCount++;
      }

      onProgress?.(`徽章 ${rangeStart}-${actualEnd}: ${pageCandidateCount} 个${scanModeLabel}候选 (共 ${rows.length} 个徽章)`);

      if (!hasNext) break;
    }

    onProgress?.(`扫描完成，共 ${candidates.length} 个${scanModeLabel}候选卡组`);
    return candidates;
  }
