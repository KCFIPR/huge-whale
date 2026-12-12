import { dateOnly, day, endpoint, evidence, hour, iso, localClock, newYork, number, shanghai } from './data.js'

const tencentHeaders = { Referer: 'https://gu.qq.com/' }
const indexes = {
  sh000001: '上证指数', sh000300: '沪深300', sh000905: '中证500', sh000016: '上证50',
  sh000688: '科创50', sh000852: '中证1000', sh000010: '上证180', sz399001: '深证成指', sz399006: '创业板指',
}
const usIndexes = {
  SPX: ['标普500', 'usINX', '^GSPC'], NDX: ['纳斯达克100', 'usNDX', '^NDX'],
  IXIC: ['纳斯达克综合指数', 'usIXIC', '^IXIC'], DJI: ['道琼斯工业平均指数', 'usDJI', '^DJI'],
  VIX: ['VIX', 'usVIX', '^VIX'],
}
const aliases = new Map([
  ['上证指数', 'SH000001'], ['沪深300', 'SH000300'], ['创业板指', 'SZ399006'], ['科创50', 'SH000688'],
  ['标普500', 'SPX'], ['INX', 'SPX'], ['^GSPC', 'SPX'], ['纳指100', 'NDX'], ['纳斯达克100', 'NDX'],
  ['^NDX', 'NDX'], ['纳斯达克综合指数', 'IXIC'], ['^IXIC', 'IXIC'], ['^DJI', 'DJI'], ['^VIX', 'VIX'],
  ['黄金', 'XAU/USD'], ['国际金价', 'XAU/USD'], ['XAUUSD', 'XAU/USD'], ['国内金价', 'AU99.99'], ['COMEX', 'GC=F'],
])

export function instrument(value) {
  let key = value.trim().toUpperCase()
  key = aliases.get(key) ?? key
  if (key === 'XAU/USD') return { id: key, market: 'GOLD', name: '国际现货黄金', unit: 'USD/金衡盎司' }
  if (key === 'AU99.99') return { id: key, market: 'GOLD', name: '上金所 Au99.99', unit: 'CNY/克' }
  if (key === 'GC=F') return { id: key, market: 'GOLD', name: 'COMEX 黄金期货', unit: 'USD/金衡盎司', yahoo: key }
  const cn = /^(?:(SH|SZ|BJ)(\d{6})|(\d{6})(?:\.(SH|SZ|BJ))?)$/.exec(key)
  if (cn) {
    const digits = cn[2] ?? cn[3]
    const shIndex = digits !== '000001' && Object.hasOwn(indexes, `sh${digits}`)
    const prefix = cn[1] ?? cn[4] ?? (/^(92|[48])/.test(digits) ? 'BJ' : shIndex || /^[569]/.test(digits) ? 'SH' : 'SZ')
    const tx = `${prefix.toLowerCase()}${digits}`
    const isIndex = /^(?:sh000|sz399)/.test(tx)
    return { id: tx, market: 'CN', name: indexes[tx] ?? null, tx, isIndex, unit: isIndex ? '点' : 'CNY', digits, prefix }
  }
  const us = /^([A-Z][A-Z0-9]{0,5})(?:[.-]([A-Z]))?$/.exec(key)
  if (us) {
    const id = us[2] ? `${us[1]}.${us[2]}` : us[1]
    const index = Object.hasOwn(usIndexes, id) ? usIndexes[id] : null
    return { id, market: 'US', name: index?.[0] ?? null, tx: index?.[1] ?? `us${id}`,
      yahoo: index?.[2] ?? id.replace('.', '-'), isIndex: !!index, unit: index ? '点' : 'USD' }
  }
  return null
}

export const defaults = ['sh000300', 'sz399006', 'SPX', 'NDX', 'XAU/USD', 'Au99.99'].map(instrument)

function quoteClock(text) {
  const m = /^(\d{4})[-/]?(\d{2})[-/]?(\d{2})[ T]?(\d{2}):?(\d{2}):?(\d{2})?$/.exec(text?.trim())
  if (!m) return null
  const date = dateOnly(`${m[1]}-${m[2]}-${m[3]}`)
  return date && +m[4] < 24 && +m[5] < 60 && +(m[6] ?? 0) < 60 ? `${date} ${m[4]}:${m[5]}:${m[6] ?? '00'}` : null
}

export function parseTencent(text) {
  const rows = {}
  for (const m of text.matchAll(/\bv_([A-Za-z][\w.-]*)="([^"]*)"/g)) {
    const [, key, content] = m
    const fields = content.split('~')
    const price = number(fields[3])
    const time = quoteClock(fields[30])
    if (fields.length < 53 || !time || !(price > 0)) continue
    const previous = number(fields[4])
    const turnover = number(fields[key.startsWith('us') ? 6 : 37])
    rows[key] = { price, previous, time, name: fields[1].trim().slice(0, 80),
      changePct: number(fields[32]), inactive: turnover === 0 && price === previous }
  }
  return rows
}

function dateSeries(rows, parse) {
  const result = []
  for (const [index, row] of rows.entries()) {
    const point = parse(row, index)
    if (point?.date && point.close > 0) result.push(point)
  }
  if (!result.length || result.some((point, index) => index > 0 && point.date <= result[index - 1].date)) {
    throw new Error('日线为空或交易日顺序异常')
  }
  return result.slice(-40)
}

function pct(end, start) {
  return end > 0 && start > 0 ? number(Math.round((end / start - 1) * 10_000) / 100) : null
}

function weekday(date) {
  return new Date(date).getUTCDay()
}

function marketClock(market, now) {
  const timeZone = market === 'CN' ? shanghai : newYork
  const local = localClock(now, timeZone)
  const date = local.slice(0, 10)
  const minute = +local.slice(11, 13) * 60 + +local.slice(14, 16)
  return { timeZone, date, minute, weekend: [0, 6].includes(weekday(date)), close: market === 'CN' ? 900 : 960 }
}

function closeMinute(clock, regularEnd) {
  if (!regularEnd) return clock.close
  const close = localClock(regularEnd, clock.timeZone)
  return close.slice(0, 10) === clock.date ? +close.slice(11, 13) * 60 + +close.slice(14, 16) : clock.close
}

export function completedSeries(rows, item, now, regularEnd) {
  if (item.market === 'GOLD') {
    if (item.id === 'AU99.99') {
      const clock = marketClock('CN', now)
      return rows.filter(row => row.date < clock.date || (row.date === clock.date && clock.minute >= clock.close))
    }
    if (item.id === 'XAU/USD') return rows.filter(row => row.date < localClock(now, 'Australia/Sydney').slice(0, 10))
    return rows.filter(row => row.date < marketClock('US', now).date)
  }
  const clock = marketClock(item.market, now)
  const close = closeMinute(clock, regularEnd)
  return rows.filter(row => row.date < clock.date || (row.date === clock.date && !clock.weekend && clock.minute >= close))
}

function quoteStatus(raw, item, benchmark, now, regularEnd) {
  const clock = marketClock(item.market, now)
  const close = closeMinute(clock, regularEnd)
  const tradedDay = raw.time.slice(0, 10)
  const minute = +raw.time.slice(11, 13) * 60 + +raw.time.slice(14, 16)
  const referenceDay = benchmark?.time.slice(0, 10) ?? null
  if (tradedDay > clock.date) return 'unverified'
  if (raw.inactive && !item.isIndex) return 'possibly_inactive'
  if (referenceDay && tradedDay < referenceDay) return 'older_than_benchmark'
  if (tradedDay < clock.date) {
    if (clock.weekend || clock.minute < 570 || (item.market === 'US' && regularEnd
      && localClock(regularEnd, newYork).slice(0, 10) < clock.date)) return 'previous_session'
    return clock.minute < 585 ? 'awaiting_snapshot' : 'no_current_session_observed'
  }
  if (clock.weekend) return 'unverified'
  if (minute < 570) return 'pre_open_snapshot'
  if (minute > close + 2) return 'outside_regular_snapshot'
  if (item.market === 'CN' && clock.minute >= 690 && clock.minute < 780) return 'midday_snapshot'
  return clock.minute >= close && minute >= close ? 'closing_snapshot' : 'intraday_snapshot'
}

const ttl = { fresh: 6 * hour, fallback: 10 * day }
const quoteTtl = { fresh: 60_000, fallback: 3 * day }
const goldTtl = { ...ttl, fresh: 15 * 60_000 }
const yahooLabel = 'Yahoo Finance 日线'
const twelveUrl = 'https://twelvedata.com/exchanges/commodity'

export function createQuoteSources(request, cache, now, twelveKey) {
  function snapshots(items, signal) {
    const tickers = [...new Set([
      ...items.map(item => item.tx).filter(Boolean),
      ...(items.some(item => item.market === 'CN') ? ['sh000300'] : []),
      ...(items.some(item => item.market === 'US') ? ['usINX'] : []),
    ])].sort()
    if (!tickers.length) return null
    const url = `https://qt.gtimg.cn/q=${tickers.join(',')}`
    return cache({ id: `qt-${tickers.join('_')}`, label: '腾讯财经快照', url, ...quoteTtl }, async () => {
      const rows = parseTencent(await request(url, { signal, headers: tencentHeaders, encoding: 'gbk', json: false }))
      if (!Object.keys(rows).length) throw new Error('腾讯快照无有效报价')
      return rows
    }, signal)
  }

  async function cnDaily(item, signal) {
    const url = endpoint('https://web.ifzq.gtimg.cn/appstock/app/fqkline/get', { param: `${item.tx},day,,,40,qfq` })
    const main = await cache({ id: `tx-day-${item.id}`, label: '腾讯财经日线', url, ...ttl, fresh: 5 * 60_000 }, async () => {
      const data = (await request(url, { signal, headers: tencentHeaders })).data?.[item.tx]
      const adjusted = Array.isArray(data?.qfqday) && data.qfqday.length > 0
      const rows = dateSeries(adjusted ? data.qfqday : data?.day ?? [], row => ({ date: dateOnly(row[0]), close: number(row[2]) }))
      return { rows, basis: adjusted ? 'forward_adjusted' : 'unadjusted', regularEnd: null }
    }, signal)
    if (main.status === 'ok' || main.status === 'cached') return main
    const backupUrl = endpoint('https://push2his.eastmoney.com/api/qt/stock/kline/get', {
      secid: `${item.prefix === 'SH' ? '1' : '0'}.${item.digits}`, fields1: 'f1,f2,f3,f4,f5,f6',
      fields2: 'f51,f52,f53,f54,f55,f56', klt: '101', fqt: '1', end: '20500101', lmt: '40',
    })
    const backup = await cache({ id: `em-day-${item.id}`, label: '东方财富前复权日线', url: backupUrl, ...ttl, fresh: 5 * 60_000 }, async () => {
      const payload = await request(backupUrl, { signal })
      const rows = dateSeries(payload.data?.klines ?? [], line => {
        const fields = line.split(',')
        return { date: dateOnly(fields[0]), close: number(fields[2]) }
      })
      return { rows, basis: 'forward_adjusted', regularEnd: null }
    }, signal)
    if (backup.value && (!main.value || (backup.status !== 'stale_cache'
      && backup.value.rows.at(-1).date >= main.value.rows.at(-1).date))) {
      return { ...backup, fallbackReason: main.issue }
    }
    return main
  }

  function yahooDaily(item, signal) {
    const url = endpoint(`https://query2.finance.yahoo.com/v8/finance/chart/${encodeURIComponent(item.yahoo)}`, { interval: '1d', range: '3mo' })
    return cache({ id: `yahoo-day-${item.id === 'GC=F' ? 'GC-F' : item.id}`, label: yahooLabel, url, ...ttl, fresh: 5 * 60_000 }, async () => {
      const data = (await request(url, { signal })).chart?.result?.[0]
      const rows = dateSeries(data?.timestamp ?? [], (stamp, index) => ({
        date: iso(stamp * 1000)?.slice(0, 10), close: number(data.indicators?.quote?.[0]?.close?.[index]),
      }))
      const regularEnd = number(data.meta?.currentTradingPeriod?.regular?.end)
      return { rows, basis: item.id === 'GC=F' ? 'futures_continuous' : 'unadjusted', regularEnd: regularEnd ? regularEnd * 1000 : null }
    }, signal)
  }

  function goldDaily(item, signal) {
    if (item.id === 'GC=F') return yahooDaily(item, signal)
    if (item.id === 'AU99.99') {
      const url = 'https://www.sge.com.cn/graph/Dailyhq'
      return cache({ id: 'sge-au9999', label: '上海黄金交易所 Au99.99 日线', url: 'https://www.sge.com.cn/sjzx/quotation_daily_new', ...goldTtl }, async () => {
        const payload = await request(url, { signal, headers: { Referer: 'https://www.sge.com.cn/' }, body: new URLSearchParams({ instid: 'Au99.99' }) })
        if (!Array.isArray(payload.time)) throw new Error('上金所日线结构异常')
        const points = dateSeries(payload.time, row => {
          if (!Array.isArray(row) || row.length !== 5) throw new Error('上金所日线字段异常')
          const [open, close, low, high] = row.slice(1).map(value => number(String(value).replaceAll(',', '')))
          const date = dateOnly(String(row[0]).trim().replace(/^(\d{4})(\d{2})(\d{2})$/, '$1-$2-$3'))
          if (!date || [open, close, low, high].some(value => value === null || value < 0)) {
            throw new Error('上金所日线字段异常')
          }
          return open && close && low && high ? { date, close, anomaly: low > Math.min(open, close) || high < Math.max(open, close) } : null
        })
        if (points.filter(row => row.anomaly).length > 0.05 * points.length) throw new Error('上金所日线高低开收关系异常')
        const rows = points.map(({ date, close }) => ({ date, close }))
        return { rows, basis: 'unadjusted', regularEnd: null, anomalyDates: points.filter(row => row.anomaly).map(row => row.date) }
      }, signal)
    }
    const source = { id: 'twelve-xau-usd', label: 'Twelve Data XAU/USD 日线', url: twelveUrl, ...goldTtl }
    if (!twelveKey) return { source, status: 'unavailable', issue: '缺少 Twelve Data API Key', value: null, fetchedAt: null }
    return cache(source, async () => {
      const url = endpoint('https://api.twelvedata.com/time_series', { symbol: 'XAU/USD', interval: '1day', outputsize: '40', apikey: twelveKey })
      const payload = await request(url, { signal })
      if (!Array.isArray(payload.values) || payload.meta?.symbol !== 'XAU/USD') throw new Error('Twelve Data 未返回 XAU/USD 日线，请检查凭据和覆盖')
      const rows = dateSeries([...payload.values].reverse(), row => ({ date: dateOnly(row.datetime), close: number(row.close) }))
      return { rows, basis: 'unadjusted', regularEnd: null }
    }, signal)
  }

  async function quotes(items, includeHistory, signal) {
    const [snapshot, histories] = await Promise.all([
      snapshots(items, signal),
      Promise.all(items.map(item => item.market === 'CN' ? cnDaily(item, signal)
        : item.market === 'US' ? yahooDaily(item, signal) : goldDaily(item, signal))),
    ])
    const results = items.map((item, index) => {
      const record = histories[index]
      const raw = snapshot?.value?.[item.tx]
      const benchmark = snapshot?.value?.[item.market === 'CN' ? 'sh000300' : 'usINX']
      const rows = completedSeries(record.value?.rows ?? [], item, now(), record.value?.regularEnd)
      const latest = rows.at(-1)
      const comparisons = [1, 5, 20].map(count => [`d${count}`, rows.at(-count - 1)])
      const changes = Object.fromEntries(comparisons.map(([period, point]) => [period, pct(latest?.close, point?.close)]))
      const reference = benchmark?.time.slice(0, 10)
      const clock = item.market === 'GOLD' ? null : marketClock(item.market, now())
      const latestExpected = clock && reference === clock.date && clock.minute < closeMinute(clock, record.value?.regularEnd)
        ? null : reference
      return {
        id: item.id, name: item.name ?? (raw?.name || item.id), market: item.market, unit: item.unit,
        snapshot: raw ? { price: raw.price, previousClose: raw.previous, changePct: raw.changePct ?? pct(raw.price, raw.previous),
          exchangeTime: raw.time, timeZone: clock.timeZone, tradeDate: raw.time.slice(0, 10),
          observedStatus: quoteStatus(raw, item, benchmark, now(), record.value?.regularEnd), evidence: evidence(snapshot, `Q:${item.id}`) } : null,
        snapshotIssue: item.tx && !raw ? snapshot?.issue ?? '该标的无有效快照' : null,
        daily: latest ? { close: latest.close, tradeDate: latest.date, changesPct: changes, basis: record.value.basis,
          comparisonDates: Object.fromEntries(comparisons.map(([period, point]) => [period, point?.date ?? null])),
          freshness: (latestExpected && latest.date < latestExpected) || now() - Date.parse(latest.date) > 7 * day ? 'old_observation' : 'latest_available',
          ...(includeHistory ? { history: rows.slice(-21) } : {}),
          evidence: evidence(record, `D:${item.id}`), fallbackReason: record.fallbackReason ?? null,
          issue: record.value.anomalyDates?.includes(latest.date) ? '上金所原始收盘价超出当日高低区间' : null } : null,
        dailyIssue: latest ? null : record.issue ?? '暂无已收盘日线',
      }
    })
    if (results.some(row => row.id === 'XAU/USD' && !row.daily) && !items.some(item => item.id === 'GC=F')) {
      const fallback = await quotes([instrument('GC=F')], includeHistory, signal)
      results.push(...fallback.map(row => ({ ...row, note: '独立参考序列，口径为 COMEX 黄金期货' })))
    }
    return results
  }

  return quotes
}
