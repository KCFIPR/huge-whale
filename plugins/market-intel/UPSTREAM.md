# 数据源实现参考

JavaScript 适配器参考 [simonlin1212/Vibe-Research v2.2.7](https://github.com/simonlin1212/Vibe-Research/tree/76bd805f9b8387035b9dbc9110d1484d782d0e3a) 的请求参数、字段和降级方式。上游版本与来源见 [Vibe-Research 数据源对账单](https://github.com/simonlin1212/Vibe-Research/blob/76bd805/datasources/UPSTREAM.md)。

| 本插件 | Vibe-Research 参考 |
| --- | --- |
| 腾讯批量快照、按市场区分的报价时间和基准 | `tencent.py`、`global_research.py`、`tx_quotes_batch` |
| 腾讯 A 股日线与东方财富备源、Yahoo 美股日线 | `fetch_kline.py`、`yahoo.py` |
| 上海黄金交易所现货 | `sge_spot`，Vibe-Research 从 `a-stock-data` 移植的接口 |
| 财联社快讯、RSS 和公司公告 | `cls.py`、`rss.py`、`rss_sources.json`、`cninfo.py`、`sec.py` |
| 宏观日历、财报日历、FRED | `macro_calendar`、`nasdaq_earnings_calendar`、`fred_us_macro`。FRED 机制用于实际利率、广义美元指数和美元兑人民币。 |

`XAU/USD` 来自 [Twelve Data 商品数据接口](https://twelvedata.com/exchanges/commodity)。缺少国际现货数据时，使用 Yahoo Chart 的 `GC=F` 作为独立期货参考。工具保留品种、来源、观测日和抓取时间。

## Vibe-Research MIT notice

Copyright (c) 2026 simonlin1212

Permission is hereby granted, free of charge, to any person obtaining a copy
of this software and associated documentation files (the "Software"), to deal
in the Software without restriction, including without limitation the rights
to use, copy, modify, merge, publish, distribute, sublicense, and/or sell
copies of the Software, and to permit persons to whom the Software is
furnished to do so, subject to the following conditions:

The above copyright notice and this permission notice shall be included in all
copies or substantial portions of the Software.

THE SOFTWARE IS PROVIDED "AS IS", WITHOUT WARRANTY OF ANY KIND, EXPRESS OR
IMPLIED, INCLUDING BUT NOT LIMITED TO THE WARRANTIES OF MERCHANTABILITY,
FITNESS FOR A PARTICULAR PURPOSE AND NONINFRINGEMENT. IN NO EVENT SHALL THE
AUTHORS OR COPYRIGHT HOLDERS BE LIABLE FOR ANY CLAIM, DAMAGES OR OTHER
LIABILITY, WHETHER IN AN ACTION OF CONTRACT, TORT OR OTHERWISE, ARISING FROM,
OUT OF OR IN CONNECTION WITH THE SOFTWARE OR THE USE OR OTHER DEALINGS IN THE
SOFTWARE.
