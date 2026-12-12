import assert from 'node:assert/strict'
import { mkdtemp, readdir, rm, rmdir } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import { day, iso } from '../data.js'
import { createMarketIntel } from '../market.js'
import { parseFeed } from '../news.js'
import { completedSeries, instrument, parseTencent } from '../quotes.js'

const clock = Date.parse('2026-11-19T08:00:00Z')
const dates = Array.from({ length: 45 }, (_, i) => new Date(Date.parse('2026-11-19') - (44 - i) * day))
  .filter(date => ![0, 6].includes(date.getUTCDay())).map(date => date.toISOString().slice(0, 10)).slice(-25)
const published = Date.parse('2026-11-19T05:00:00Z')

function snapshot(key, at, { change = '', turnover = '30' } = {}) {
  const fields = Array(78).fill('')
  Object.assign(fields, { 1: key, 3: '105', 4: '100', 6: turnover, 30: at, 32: change, 37: turnover })
  return `v_${key}="${fields.join('~')}";`
}

function feed(title, link = 'https://publisher.example/report') {
  return `<rss><channel><item><title>${title}</title><link>${link}</link><pubDate>${new Date(published).toUTCString()}</pubDate></item></channel></rss>`
}

const json = value => Response.json(value)

function fixtures(address, options) {
  const url = new URL(address)
  const { hostname, pathname, searchParams } = url
  if (hostname === 'qt.gtimg.cn') {
    return new Response(pathname.slice(3).split(',').map(key => snapshot(key, key.startsWith('us') ? '2026-11-18 16:00:01' : '20261119150001')).join('\n'))
  }
  if (hostname === 'web.ifzq.gtimg.cn') {
    const ticker = searchParams.get('param').split(',')[0]
    return json({ data: { [ticker]: { qfqday: dates.map((date, i) => [date, i + 100, i + 100, 120, 90, 1200]) } } })
  }
  if (hostname === 'query2.finance.yahoo.com') {
    return json({ chart: { result: [{ timestamp: dates.map(date => Date.parse(`${date}T14:30:00Z`) / 1000),
      indicators: { quote: [{ close: dates.map((_, i) => i + 200) }] } }] } })
  }
  if (hostname === 'www.sge.com.cn') {
    assert.equal(options.body.get('instid'), 'Au99.99')
    return json({ time: dates.map((date, i) => [date.replaceAll('-', ''), i + 810, i + 812, i + 807, i + 815]) })
  }
  if (hostname === 'api.twelvedata.com') {
    assert.equal(searchParams.get('symbol'), 'XAU/USD')
    assert.equal(searchParams.get('apikey'), 'fixture-key')
    return json({ meta: { symbol: 'XAU/USD' }, values: [...dates].reverse().map((date, i) => ({ datetime: date, close: 4000 - i })) })
  }
  if (hostname === 'www.cls.cn') return json({ data: { roll_data: [
    { id: 200, title: '黄金行情', ctime: published / 1000 },
    { id: 201, title: '昨天黄金消息', ctime: (published - 2 * day) / 1000 },
  ] } })
  if (hostname === 'www.federalreserve.gov') return new Response(feed('Fed publishes its schedule', 'https://www.federalreserve.gov/document'))
  if (hostname === 'dedicated.wallstreetcn.com') return new Response(feed('黄金行情', 'https://wallstreetcn.com/articles/1'))
  if (hostname === 'www.cnbc.com') return new Response(feed('Gold &amp; bonds', 'https://www.cnbc.com/article?utm_source=rss'))
  if (hostname === 'feeds.a.dj.com') return new Response(feed('Gold &amp; bonds', 'https://www.wsj.com/article'))
  if (hostname === 'api-one-wscn.awtmt.com') {
    return json({ code: 20000, data: { items: [
      { id: 1, title: '就业数据', country: '美国', importance: 3, public_date: clock / 1000 + 3600, calendar_type: 'FD' },
      { id: 2, title: '已公布数据', country: '中国', importance: 3, public_date: clock / 1000 - 3600, calendar_type: 'FD' },
    ] } })
  }
  if (hostname === 'fred.stlouisfed.org') {
    return new Response(`observation_date,${searchParams.get('id')}\n2026-11-16,1.91\n2026-11-17,.\n2026-11-18,2.02\n`)
  }
  if (hostname === 'api.nasdaq.com') return json({ data: { rows: searchParams.get('date') === '2026-11-20'
    ? [{ symbol: 'NVDA', name: 'NVIDIA', time: 'time-after-hours' }, { symbol: 'OTHER', name: 'Other', time: 'time-pre-market' }]
    : null } })
  if (hostname === 'www.cninfo.com.cn') {
    if (pathname.endsWith('/szse_stock.json')) return json({ stockList: [{ code: '600519', orgId: 'fixture-org' }] })
    assert.equal(options.body.get('stock'), '600519,fixture-org')
    return json({ announcements: [{ announcementId: '123', announcementTitle: '公司正式公告', announcementTime: published }] })
  }
  throw new Error(`Unexpected fixture request: ${address}`)
}

test('brief joins source-backed quotes, local dates, news and calendar without mixing gold series', async () => {
  const intel = createMarketIntel({ fetcher: fixtures, now: () => clock, twelveKey: 'fixture-key' })
  const result = await intel.brief({}, ['NVDA'])
  assert.deepEqual(JSON.parse(JSON.stringify(result)), result)
  assert.equal(result.status, 'ok')
  assert.equal(result.hongKongTime, '2026-11-19 16:00:00')
  const quotes = Object.fromEntries(result.prices.quotes.map(quote => [quote.id, quote]))
  assert.deepEqual(quotes.sh000300.daily.changesPct, { d1: 0.81, d5: 4.2, d20: 19.23 })
  assert.equal(quotes.sh000300.snapshot.changePct, 5)
  assert.equal(quotes.SPX.snapshot.tradeDate, '2026-11-18')
  assert.equal(quotes.SPX.daily.tradeDate, '2026-11-18')
  assert.equal(quotes['XAU/USD'].daily.tradeDate, '2026-11-18')
  assert.equal(quotes['AU99.99'].daily.tradeDate, '2026-11-19')
  assert.equal(quotes['AU99.99'].unit, 'CNY/克')
  assert.notEqual(quotes['AU99.99'].daily.close, quotes['XAU/USD'].daily.close)
  assert.deepEqual(result.headlines.articles.CN.map(row => row.title), ['黄金行情'])
  assert.deepEqual(result.headlines.articles.US.map(row => row.title), ['Gold & bonds'])
  assert.equal(result.headlines.articles.US[0].url, 'https://www.cnbc.com/article')
  assert.equal(result.headlines.articles.official.length, 1)
  assert.deepEqual(result.calendar.events.map(row => [row.title, row.hongKongTime]), [['就业数据', '2026-11-19 17:00:00']])
  assert.equal(result.goldContext[0].change, 11)
  assert.equal(result.goldContext[0].comparisonDate, '2026-11-16')
  assert.deepEqual(result.earnings.events.map(row => [row.symbol, row.localDate, row.phase]), [['NVDA', '2026-11-20', 'after_hours']])
  const news = await intel.news({ market: 'CN', symbol: 'sh600519' })
  assert.equal(news.articles.official[0].publishedAt, null)
  assert.match(news.articles.official[0].url, /annoId=123/)
})

test('source failures preserve dates, use the A-share backup and label futures separately', async () => {
  const intel = createMarketIntel({ now: () => clock, fetcher(url, options) {
    if (url.startsWith('https://web.ifzq.gtimg.cn')) throw new Error('offline')
    if (url.startsWith('https://push2his.eastmoney.com')) return json({ data: { klines: dates.map(date => `${date},103,105,106,102,100`) } })
    return fixtures(url, options)
  } })
  const result = await intel.quotes({ symbols: 'XAU/USD,sh000300,!?', history: true }, [], undefined)
  assert.equal(result.status, 'partial')
  assert.equal(result.invalidSymbols[0].value, '!?')
  const [spot, china, futures] = result.quotes
  assert.equal(spot.daily, null)
  assert.match(spot.dailyIssue, /Twelve Data API Key/)
  assert.equal(china.daily.evidence.label, '东方财富前复权日线')
  assert.ok(china.daily.fallbackReason)
  assert.equal(china.daily.history.length, 21)
  assert.equal(futures.id, 'GC=F')
  assert.equal(futures.daily.basis, 'futures_continuous')
})

test('persistent cache retains original timestamps and cancellation propagates', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'dafeiyu-market-test-'))
  let time = clock
  try {
    const first = createMarketIntel({ now: () => time, fetcher: fixtures, directory })
    await first.quotes({ symbols: 'SPX' }, [])
    time += 10 * 60_000
    const second = createMarketIntel({ now: () => time, fetcher() { throw new Error('offline') }, directory })
    const result = await second.quotes({ symbols: 'SPX' }, [])
    assert.equal(result.quotes[0].daily.evidence.status, 'stale_cache')
    assert.equal(result.quotes[0].daily.evidence.fetchedAt, iso(clock))
    assert.equal(result.quotes[0].daily.tradeDate, '2026-11-18')
    await assert.rejects(second.quotes({ symbols: 'SPX' }, [], AbortSignal.abort()), { name: 'AbortError' })
  } finally {
    for (const name of await readdir(directory)) await rm(join(directory, name))
    await rmdir(directory)
  }
})

test('quotes distinguish incomplete bars, early US close, weekend sessions, and missing provider fields', () => {
  const rows = [{ date: '2026-11-25' }, { date: '2026-11-27' }, { date: '2026-11-28' }]
  const end = Date.parse('2026-11-27T18:00:00Z')
  assert.equal(completedSeries(rows, instrument('SPX'), end - 1000, end).at(-1).date, '2026-11-25')
  assert.equal(completedSeries(rows, instrument('SPX'), end + 1000, end).at(-1).date, '2026-11-27')
  assert.equal(completedSeries(rows, instrument('SPX'), end + day, end).at(-1).date, '2026-11-27')
  const raw = parseTencent(snapshot('usAAPL', '2026-11-27 13:00:00') + 'v_usVOID="1";')
  assert.equal(raw.usAAPL.changePct, null)
  assert.equal(raw.usVOID, undefined)
  assert.equal(instrument('BRK-B').yahoo, 'BRK-B')
  assert.equal(instrument('000001').id, 'sz000001')
  assert.equal(instrument('000001.SH').id, 'sh000001')
  const [article] = parseFeed('<feed><entry><title><![CDATA[A &amp; B]]></title><link rel="alternate" href="https://example.org/x"/><updated>2026-11-19T08:00:00+08:00</updated></entry></feed>')
  assert.equal(article.title, 'A & B')
  assert.equal(article.publishedAt, '2026-11-19T00:00:00.000Z')
})
