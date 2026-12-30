# 更新日志 · Changelog

[中文说明](README.md) · [English README](README-en.md)

## 2.8.5 · 2026-12-29

- **修复** Steam 每页返回 100 笔订购单时，也能正确读取现有买单和撤单后的空列表。
- **修复** 缓存中有重复卡组时，**订购卡牌** 不再错勾或重复提交。普通卡和闪卡分组计数。
- **优化** 物品处理和物品收藏共用背包布局，背景占两格。在物品处理里悬停可查看宝石数。
- **新增** 在 **物品处理** 中选择 **补充包**，可比较整包出售到手金额和拆包估值，查看出售或拆包建议。

- **Fixed** Buy orders now load when Steam returns 100 orders per page, including empty lists after cancellations.
- **Fixed** Duplicate cached sets no longer cause incorrect selections or duplicate orders in **Buy cards**. Regular and foil sets count separately.
- **Improved** Item processing and Favorites now share an inventory grid. Backgrounds span two slots. Hover over an item in Item processing to see its gem value.
- **Added** Select **Booster packs** in **Item processing** to compare the net sale price with the estimated value of opening a pack.

## 2.8.4 · 2026-12-26

- **修复** 普通徽章升到 1–4 级后，即使 Steam 列表未显示持卡进度，价格扫描也会读取卡组详情，检查还缺哪些卡。

- **Fixed** Price scans now check card details for level 1–4 regular badges when Steam omits the card count from the badge list.

## 2.8.3 · 2026-12-25

- **修复** 普通卡扫描不再漏掉持有量为零的卡组。徽章页显示 `0/8` 且没有剩余掉落时，默认就能扫到。仍有掉落时，勾选 **包含掉落** 即可。
- **文档** 中英文指南新增扫描截图、补卡数量示例和[冬促定价样本](test/fixtures-public/market/winter-sale-2026.csv)。

- **Fixed** Regular card scans now include sets with zero cards owned. A set showing `0/8` with no drops left appears by default. Check **Include drops** for games with drops remaining.
- **Docs** Both guides now include scan screenshots, examples of how many cards to buy and [Winter Sale pricing data](test/fixtures-public/market/winter-sale-2026.csv).

## 2.8.2 · 2026-12-22

- **修复** Steam Inventory Helper 等扩展重绘库存页或徽章页后，助手按钮仍能打开面板。

- **Fixed** The helper button now opens the panel even after extensions such as Steam Inventory Helper redraw the inventory or badges page.

## 2.8.1 · 2026-12-19

- **新增** 价格走势支持短期买卖参考和长期成交记录。可从扫描记录、游戏 AppID 或市场链接添加物品。
- **优化** 加快查价和库存显示。网页请求和其他请求的默认并发数分别调至 10 和 16，保留各组自定义设置。
- **优化** 物品处理一次检测普通卡和闪卡。切换 **包含闪卡** 无需重新检测。统一列表、控件和侧栏样式。
- **修复** 调整 Augmented Steam 剩余掉落计算按钮的位置，避免挤乱徽章页布局。

- **Added** Price history now shows short-term trading suggestions and long-term sales data. Add items from scan results, an AppID or a market link.
- **Improved** Faster price scans and inventory display. Web and other requests now default to 10 and 16 concurrent reads respectively. Each group keeps its custom settings.
- **Improved** Item processing scans regular cards and foils together. Toggle **Foils** without rescanning. Lists, controls and the sidebar now share a consistent style.
- **Fixed** Repositioned the Augmented Steam drop calculator to keep the badges page layout intact.

## 2.8.0 · 2026-12-18

- **新增** 在 **订购卡牌** 中点击 **Winter Sale 2026** 旁的 **加入** 即可查价。无等级上限的活动徽章可修改目标等级。
- **新增** 在 **物品处理** 中可单独筛选冬促卡牌、背景和表情。
- **优化** 加快扫描，精简界面文案。买卖策略可直接在价格菜单中选择，**抢单** 和 **跟价** 会过滤孤立报价。
- **修复** 选择 **购买五套** 时，普通卡每种买 5 张，闪卡每种买 1 张，不受目标等级和已有库存影响。

- **Added** Click **Add** next to **Winter Sale 2026** in **Buy cards** to fetch prices on demand. You can edit the target level for uncapped event badges.
- **Added** Filter Winter Sale cards, backgrounds and emoticons in **Item processing**.
- **Improved** Faster scans and shorter interface text. Choose strategies directly in the price menus. **Aggressive** and **Follow** filter isolated quotes.
- **Fixed** Choosing **Buy five sets** now requests five copies of each regular card or one of each foil, regardless of inventory or target level.
