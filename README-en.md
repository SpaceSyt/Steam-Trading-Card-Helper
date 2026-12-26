# Steam Trading Card Helper

Check prices, buy missing cards and craft badges in bulk on Steam Community. Plan around your target level, compare bids and asks, and keep the cards you need when clearing your inventory.

[Install English](https://raw.githubusercontent.com/SpaceSyt/Steam-Trading-Card-Helper/master/steam-trading-card-helper-en.user.js) · [安装中文版](https://raw.githubusercontent.com/SpaceSyt/Steam-Trading-Card-Helper/master/steam-trading-card-helper.user.js) · [中文说明](README.md) · [Changelog](CHANGELOG.md) · [Steam guide with screenshots (v2.8.0)](https://steamcommunity.com/sharedfiles/filedetails/?id=3751681067)

![Winter Sale set with 7 of 9 cards. Completing it costs ¥2.14, a full set costs ¥9.06 and going from level 3 to 8 costs an estimated ¥38.38.](assets/readme/scan-en.png)

This example pairs [recorded Winter Sale prices](test/fixtures-public/market/winter-sale-2026.csv) with a sample inventory. With 7 of 9 cards, **one more badge level costs just ¥2.14**. A full set costs ¥9.06. Going from level 3 to 8 would cost an estimated ¥38.38.

[How many copies?](#buying-cards-and-crafting-badges) · [Picking a price](#pricing-and-price-history) · [Sell or convert?](#clearing-out-your-inventory) · [How batch scans save work](#batch-scans)

## First scan

1. Install [Tampermonkey](https://www.tampermonkey.net/) and choose a script language above. In Chrome, enable [Allow User Scripts](https://www.tampermonkey.net/faq.php?locale=en#Q209) in the extension details.
2. Sign in to Steam in your browser. Open or refresh your [badges](https://steamcommunity.com/my/badges/) or [inventory](https://steamcommunity.com/my/inventory/) and click **Steam Trading Card Helper**. The script uses your current Steam session.
3. In **Price scan**, set the **Set limit** and click **Start scan**. The default scan covers the first page of regular cards. Pick one game and compare the cost to complete with the full set price. **Scanning and checking prices never place orders.**

**The limit applies to a full set.** A ¥5 limit skips the set above even though you only need ¥2.14 to finish it. Use a ¥10 limit and choose **Complete one set** to buy just the missing pair.

<details>
<summary>Why is a game missing?</summary>

- Regular sets showing `0/8` on your badges page qualify. Check **Include drops** if drops remain, or **Foil** to scan foils. Find complete sets under **Craft badges**.
- Check **Pages to scan**, your blacklist, **Skip cached sets** and **Skip sets likely to exceed the limit**. The last option defaults to on. It uses a partial sample and may skip a set within budget.
- If Steam shows no card progress, enter the AppID under **Buy cards**. If a price shows as `-`, select the row and click **Recalculate**.

</details>

## Buying cards and crafting badges

Select sets in **Price scan** or use **Buy cards** to pick a cached set or enter an AppID. Click **Add** next to **Winter Sale 2026** to check event prices directly.

| Purchase mode | Copies per card |
| --- | --- |
| Complete one set | One of each missing card |
| Complete to target | One per remaining level, minus copies owned, down to zero |
| Buy one set | One, regardless of inventory |
| Buy five sets | Five regular cards or one foil of each type, regardless of inventory |

Targets are level 5 for regular badges and level 1 for foils. Uncapped event badges default to five more levels. Edit the number after the slash to change the event target.

**Going from level 3 to 8 takes five sets.** If you own one copy of a card and have a bid for two more, the batch preview for **Complete to target** will request another two. [Quantity rules](src/features/multibuy.js) · [Order coverage](src/features/orders.js)

- **Manual buy** — Click **Buy** in the row to review quantities on Steam’s multibuy page. Prefilled prices use the scanned lowest ask plus your manual offset.
- **Batch orders** — Click **Place buy orders**. The preview accounts for open bids and pending submissions from this session. Verify the account, currency, quantities, prices and total before confirming. If a submission is unclear, check your [Steam orders and market history](https://steamcommunity.com/market/) before retrying.
- **Craft badges** — Once the cards arrive, scan complete sets and check each count. **One level at a time** submits each level separately. **Craft maximum** can submit several levels of the same badge at once. The scan skips blacklisted games.

<details>
<summary>What do the target estimate and its colors mean?</summary>

The [target estimate](src/services/pricing-estimate.js) uses the copies still needed for your target level. Check the order preview for actual bids. Color reflects the least traded card in the set. Green means at least two recent sales, yellow one and red none. Gray indicates an estimate or incomplete data.

</details>

## Pricing and price history

**The highest bid or lowest ask might cover a single card.** If the quantity is small and the gap to nearby orders is large, the blue effective price can exclude that outlier. A concentration of orders at neighboring prices forms an [order wall](test/fixtures-public/market/orderbook-wall-gems.json). Its top and bottom are the highest and lowest prices in that cluster.

| Goal | Buy | Sell |
| --- | --- | --- |
| Trade at the current quote | **Lowest ask** for scarce cards you want now | **Highest bid** falls back to the lowest ask if there are no bids. It skips items with neither quote. |
| Move up the queue | **Aggressive** adds 0.01 to the effective highest bid by default | **Follow** subtracts 0.01 from the effective lowest ask by default |
| Wait for a better price | **Conservative** uses the bottom of a buy wall. **Balanced** uses the top. | **Conservative** considers nearby sell walls and recent volume |

Automatic bids stay below the lowest ask when one exists. Adjacent listing prices can yield identical proceeds, so check the net amount. [Pricing rules](src/services/order-wall.js) · [Fee calculation](src/utils/market-fees.js)

**Bid the Steam minimum if unpriced** is on by default. A missing quote or confirmed absence of bids can trigger the wallet minimum. Failed requests, parsing errors and currency mismatches cannot.

In **Buy orders**, select bids and click **Fetch prices** to find orders above or below the suggested price. **Relist** cancels the old order first, then bids for the remaining quantity. The replacement order can fail.

In **Price history**, pick a game from scan results, enter an AppID or paste a market link. Short periods show volume, suggested bids and asks, and net proceeds. Long periods show the last sale, price range and most recent date of the low. The [history calculation](src/services/market-history.js) uses Steam’s median for each interval. The Winter Sale countdown shows when market trading ends.

<details>
<summary>Follow and Aggressive compared across six Winter Sale snapshots</summary>

[View the 56 price and queue observations (CSV)](test/fixtures-public/market/winter-sale-2026.csv) from six snapshots of high-volume cards on December 18, 2026. These estimates use the default strategies at the time. No actual fills were timed.

| Measure | Baseline | Strategy | Change |
| --- | ---: | ---: | ---: |
| Average sell wait | Lowest ask 72.5 s | Follow 18.9 s | 74% shorter |
| Total net proceeds | Lowest ask ¥241.22 | Follow ¥247.89 | 2.8% higher |
| Total bid value | Lowest ask ¥56.80 | Aggressive ¥42.60 | 25% lower |
| Average buy wait | Highest bid 70.4 s | Aggressive 19.8 s | 72% shorter |

Each snapshot models selling 46 cards and bidding for one of each type. Divide the last three hours of sales by 10,800 to estimate sales per second. Divide queue position by that rate. A single bid sits one place behind the orders ahead. A batch of N listings adds (N + 1) / 2 places on average. Sell averages are weighted by quantity.

In round 6, Follow on Moonlit Cabin would have netted ¥0.93 per card, ¥0.18 above the lowest-ask proceeds, with an estimated two seconds of extra wait. These figures do not describe rare foils.

</details>

## Clearing out your inventory

Choose an app in **Item processing** and click **Scan items**. Steam items default to **Better as gems**. To list items in bulk, clear that filter and check **Marketable**.

**What stays?** By default, the helper keeps enough regular cards for level 5 and one of each background and emoticon. Foils and uncapped event cards are reserved only for level 1, even with a higher purchase target. Click **Favorite** to protect matching items. [Reserve rules](src/services/surplus-policy.js)

**Which option pays more?** Suppose a sack of 1,000 gems would net ¥3.60. An item worth 100 gems then has an estimated gem value of ¥0.36. The helper recommends selling if you would receive more than ¥0.36 after fees. Otherwise it recommends gems. Failed price checks are marked separately. Conversion gives you gems without crediting your wallet. [Sack of Gems](https://steamcommunity.com/market/listings/753/753-Sack%20of%20Gems) · [Recommendation rules](src/services/item-recommendation.js)

- Choose **Event items** for Winter Sale cards, backgrounds and emoticons. Clearing **Foils** hides and deselects foil cards without rescanning. Other apps support bulk pricing and listing only.
- **Gem conversion is irreversible.** Items turn gray when Steam accepts the action, including listings awaiting mobile confirmation. Check inventory if the response is unclear.
- On Steam **trade offer** pages, the helper values both sides at the lowest asks including fees and shows the difference once all prices are available.

## Batch scans

| During a scan | How the helper saves work |
| --- | --- |
| Checking many games | [Group price requests](src/services/badge-prices.js) and verify card type, set size and currency. Skip details if the set is over budget, or stop pricing once the running total exceeds the limit. |
| Waiting for a fallback quote | [Continue with other sets](src/utils/concurrency.js) while waiting. [Reuse recent quotes](src/parsers/price.js) within a scan. |
| Displaying hundreds of items | [Show names first](src/utils/dom.js), load full tiles near the visible area and reuse existing tiles. |

Price checks can run in parallel. Orders, cancellations, listings, gem conversions and crafting requests run sequentially.

<details>
<summary>Cache, request limits and backups</summary>

**Buy cards** keeps scan results for three days by default. Web and other requests default to 10 and 16 concurrent reads respectively, adjustable from 1 to 32. If Steam returns `429`, pause or reduce concurrency.

Export or import JSON at the bottom of Settings. Backups include preferences, caches, tracked items, favorites and layout, excluding your Steam login session.

</details>

<details>
<summary>Local builds and Standalone</summary>

[Order book tests](test/unit/order-wall.test.js) · [Batch pricing tests](test/unit/badge-prices.test.js) · [Scheduling tests](test/unit/concurrency.test.js)

Run `npm ci` to install dependencies and `npm run check` to test and build all variants. Both languages have the same features. Default builds include compatibility styles for Steam Economy Enhancer and Augmented Steam. Standalone omits those styles and does not update from the default URLs.

| Build | Chinese | English |
| --- | --- | --- |
| Default | `npm run build` | `npm run build:en` |
| Standalone (in `build/`) | `npm run build:plus:standalone` | `npm run build:plus:standalone:en` |

</details>

Independent project, unaffiliated with Valve. Consider trading, account restriction and price risks before use. [MIT](LICENSE)
