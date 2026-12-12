import { createCache, createRequest, dateOnly, day, endpoint, evidence, hongKong, hour, iso, localClock, number } from './data.js'
import { createNewsSources } from './news.js'
import { createQuoteSources, defaults, instrument } from './quotes.js'

const goldQuery = '黄金|金价|贵金属|gold|bullion|美元|dollar|实际利率|real yield|美联储|fed'
const contexts = [
  ['DFII10', '美国 10 年期实际利率', '%', 'bp', 100],
  ['DTWEXBGS', '广义美元指数', '指数点', '指数点', 1],
  ['DEXCHUS', '美元兑人民币纽约午间参考价', 'CNY/USD', 'CNY/USD', 1],
]

function symbols(value) {
  return value ? value.split(/[,，\s]+/).filter(Boolean) : []
}

function selected(market, requested, watchlist) {
  const explicit = symbols(requested)
  if (explicit.length > 6) throw new Error('一次最多查询 6 个显式标的')
  const parsed = (explicit.length ? explicit : watchlist).map(value => ({ value, item: instrument(value) }))
  const problems = parsed.flatMap(({ value, item }) => !item ? [{ value, issue: '无法识别标的，请使用交易代码' }]
    : explicit.length && market !== 'all' && item.market !== market ? [{ value, issue: '标的不在所选市场' }] : [])
  const wanted = [...(explicit.length ? [] : defaults), ...parsed.map(row => row.item).filter(Boolean)]
  const items = [...new Map(wanted.filter(row => market === 'all' || market === row.market).map(row => [row.id, row])).values()]
  return { items, problems }
}

function status(available, gaps) {
  return !available ? 'unavailable' : gaps ? 'partial' : 'ok'
}

function quoteStatus(result, problems) {
  return status(result.some(row => row.daily || row.snapshot), !!problems.length || result.some(row => !row.daily
    || row.snapshotIssue || row.daily?.issue || row.daily?.fallbackReason || row.daily?.evidence.status === 'stale_cache'
    || row.daily?.freshness === 'old_observation'
    || (row.snapshot && row.snapshot.evidence.status === 'stale_cache')))
}

function newsStatus(result) {
  return status(result.sources.some(row => row.status !== 'unavailable'),
    result.sources.some(row => ['unavailable', 'stale_cache'].includes(row.status)))
}

export function createMarketIntel({ directory, twelveKey, secContact, fetcher = fetch, now = Date.now } = {}) {
  const request = createRequest(fetcher)
  const cache = createCache(directory, now)
  const quoteSources = createQuoteSources(request, cache, now, twelveKey)
  const newsSources = createNewsSources(request, cache, now, secContact)

  function meta() {
    return { asOf: iso(now()), hongKongTime: localClock(now(), hongKong), displayTimeZone: hongKong }
  }

  async function quotes(args, watchlist, signal) {
    const market = args.market ?? 'all'
    const { items, problems } = selected(market, args.symbols, watchlist)
    const result = await quoteSources(items, !!args.history, signal)
    return { ...meta(), market, status: quoteStatus(result, problems), quotes: result, invalidSymbols: problems }
  }

  async function news(args, signal, limit = 8) {
    const hours = args.hours ?? 24
    if (!Number.isInteger(hours) || hours < 1 || hours > 168) throw new Error('小时数须为 1–168 的整数')
    const company = args.symbol ? instrument(args.symbol) : null
    if (args.symbol && (!company || company.isIndex || company.market === 'GOLD')) throw new Error('公告查询需要 A 股或美股公司代码')
    const result = await newsSources.news({ query: args.query?.trim().slice(0, 120), company, region: args.market ?? 'all', hours, limit }, signal)
    return { ...meta(), status: newsStatus(result), ...result }
  }

  async function macro(signal) {
    const earliest = iso(now() - 35 * day).slice(0, 10)
    return Promise.all(contexts.map(async ([id, name, unit, changeUnit, scale]) => {
      const spec = { id: `fred-${id}`, label: 'FRED', url: `https://fred.stlouisfed.org/series/${id}`, fresh: 6 * hour, fallback: 10 * day }
      const record = await cache(spec, async () => {
        const url = endpoint('https://fred.stlouisfed.org/graph/fredgraph.csv', { id, cosd: earliest })
        const [header, ...lines] = (await request(url, { signal, json: false })).trim().split(/\r?\n/)
        if (!new RegExp(`^(observation_date|DATE),${id}$`, 'i').test(header)) throw new Error('FRED 序列列名异常')
        const rows = lines.map(line => {
          const [date, value] = line.split(',')
          return { date: dateOnly(date), value: number(value) }
        }).filter(row => row.date && row.value !== null).sort((a, b) => a.date.localeCompare(b.date))
        if (!rows.length) throw new Error('FRED 无有效观测')
        return rows.slice(-10)
      }, signal)
      const today = localClock(now(), hongKong).slice(0, 10)
      const observations = record.value?.filter(row => row.date <= today) ?? []
      const latest = observations.at(-1)
      const previous = observations.at(-2)
      return { id, name, unit, value: latest?.value ?? null, observationDate: latest?.date ?? null,
        change: latest && previous ? Math.round((latest.value - previous.value) * scale * 10000) / 10000 : null,
        changeUnit, comparisonDate: previous?.date ?? null,
        freshness: latest ? now() - Date.parse(latest.date) > 8 * day ? 'old_observation' : 'latest_available' : 'missing',
        evidence: evidence(record, `M:${id}`) }
    }))
  }

  async function brief(args, watchlist, signal) {
    const market = args.market ?? 'all'
    const region = market === 'GOLD' ? 'all' : market
    const includeGold = market === 'all' || market === 'GOLD'
    const usCompanies = selected('US', null, watchlist).items.filter(item => !item.isIndex).map(item => item.id)
    const [prices, headlines, calendar, goldContext, earnings] = await Promise.all([
      quotes({ market }, watchlist, signal),
      news({ query: args.query?.trim() || (market === 'GOLD' ? goldQuery : null), market: region }, signal, 4),
      newsSources.calendar(region, signal),
      includeGold ? macro(signal) : [],
      (market === 'all' || market === 'US') && usCompanies.length ? newsSources.earnings(usCompanies, signal) : null,
    ])
    const available = prices.status !== 'unavailable' || headlines.status !== 'unavailable'
      || calendar.evidence.status !== 'unavailable' || goldContext.some(row => row.value !== null)
    const gaps = prices.status !== 'ok' || headlines.status !== 'ok' || ['unavailable', 'stale_cache'].includes(calendar.evidence.status)
      || goldContext.some(row => row.freshness !== 'latest_available' || row.evidence.status === 'stale_cache')
      || earnings?.sources.some(row => ['unavailable', 'stale_cache'].includes(row.status))
    return { ...meta(), market, status: status(available, gaps), prices, headlines, calendar, goldContext, earnings }
  }

  return { quotes, news, brief }
}
