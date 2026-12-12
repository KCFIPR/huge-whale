# 大肥鱼市场情报

在 dsh 里查询 A 股、美股、黄金和国内外财经消息。简报给出最新可用行情、主要报道和未来一周的宏观事件。配置美股自选后，简报也会查这些公司的 Nasdaq 财报排期。

## 安装和使用

在 dsh 插件管理器中安装本目录的绝对路径，或把它作为 `plugin_manager` 的 `install_bundle` 的 `target`。在 `standard` 预设的会话中提问，例如：

- 「给我今天 A 股、隔夜美股和黄金的简报，国内外各挑两条值得看的消息。」
- 「查一下英伟达近 20 个交易日走势，比较国内外对英伟达的关注点。」
- 「今天国际金价、上金所金价和实际利率各发生了什么？哪些消息有证据支持？」

在已安装的组件 `dafeiyu-market-intel` 的配置里修改 `presets` 和 `watchlist`。也可在当前 profile 的 patch 中配置：

```yaml
- id: dafeiyu-market-intel
  config:
    presets: [standard]
    watchlist: [sh600519, NVDA]
```

| 字段 | 默认值及用途 |
| --- | --- |
| `presets` | `[standard]`。这些预设的顶层会话可使用工具和本 profile 的自选。填空数组关闭。 |
| `watchlist` | `[]`。最多 6 个，例如 `sh600519`、`NVDA`、`BRK.B`。使用显式交易所前缀可区分同码的 A 股和指数。 |
| `twelveDataKeyEnv` | `TWELVE_DATA_API_KEY`。填写环境变量名，dsh 启动时从环境读取 Key。有 `XAU/USD` 数据权限后可取国际现货日线。缺数时会尝试另列 COMEX 黄金期货日线。 |
| `secContactEnv` | `VRA_SEC_CONTACT`。填写环境变量名，其值为 SEC 请求所用的姓名和邮箱，例如 `Name name@example.com`。仅在查询具体美股公司公告时使用。 |
| `dataDir` | 默认 `<DSH_HOME>/dafeiyu-market-intel`，缓存位于各自的 `profiles/profile-<name>`。 |

## 数据口径

| 工具 | 返回 |
| --- | --- |
| `market_quote` | 腾讯快照和最近已收盘日线。日线给出 1、5、20 个交易日的变化，以及来源、时间和口径。可选择附最近 21 根日线。 |
| `market_news` | 指定窗口内的官方发布、国内和海外媒体样本。支持中英文别名，以 `\|` 连接。传入公司代码可查巨潮或 SEC 公告。 |
| `market_brief` | 跨市场行情、要闻、宏观日历、美股自选财报，以及黄金相关的实际利率、美元和汇率。 |

- 上金所 `Au99.99` 使用人民币元/克。国际现货 `XAU/USD` 和 COMEX 黄金期货使用美元/金衡盎司，各保留自己的序列和交易日。FRED 指标保留原观测日期，包括发布滞后的情况。
- 腾讯快照保留交易所当地时钟。日线按各市场时段过滤未收盘数据，美股优先使用行情源提供的常规时段结束时间。周末和休市附近继续展示最近可用交易日。基准也未更新时，状态只表示当前时段未观测到更新。
- 简报汇总时间使用 `Asia/Hong_Kong`。Nasdaq 财报只有美东日期或盘前、盘后标签时，保留其原有日期和时段精度。
- 新闻样本保留原文链接，以链接和标题去重。会话模型用本轮证据组织解读，并说明覆盖范围和仍待验证的解释。缺数与取数失败会在结果里标出。缓存沿用原始数据日与采集时间。

取数适配的来源与版本见 [UPSTREAM.md](UPSTREAM.md)。

## 验证

```powershell
node --test plugins/market-intel/test/market.test.js
npm pack --dry-run ./plugins/market-intel
```
