import { createHash } from 'node:crypto'
import { dateOnly, day, endpoint, evidence, hour, hongKong, iso, localClock, newYork, userAgent } from './data.js'

const feeds = [
  ['wscn', '华尔街见闻', 'CN', 'media', 'https://dedicated.wallstreetcn.com/rss.xml'],
  ['cnbc', 'CNBC', 'US', 'media', 'https://www.cnbc.com/id/100003114/device/rss/rss.html'],
  ['wsj', 'WSJ Markets', 'US', 'media', 'https://feeds.a.dj.com/rss/RSSMarketsMain.xml'],
  ['fed', 'Federal Reserve', 'US', 'official', 'https://www.federalreserve.gov/feeds/press_all.xml'],
]
const newsTtl = { fresh: 5 * 60_000, fallback: 24 * hour }
const calendarTtl = { fresh: 20 * 60_000, fallback: 24 * hour }
const entities = { amp: '&', quot: '"', apos: "'", lt: '<', gt: '>', nbsp: ' ' }

function decode(text) {
  return text.replace(/&(#x[0-9a-f]+|#\d+|\w+);/gi, (entity, code) => {
    if (Object.hasOwn(entities, code)) return entities[code]
    if (!code.startsWith('#')) return entity
    const radix = code[1].toLowerCase() === 'x' ? 16 : 10
    const char = parseInt(code.slice(radix === 16 ? 2 : 1), radix)
    return char > 0 && char <= 0x10ffff && (char < 0xd800 || char > 0xdfff) ? String.fromCodePoint(char) : ''
  })
}

function clean(value, limit = 240) {
  if (typeof value !== 'string') return ''
  return decode(value.replace(/<!\[CDATA\[([\s\S]*?)\]\]>/g, '$1')).replace(/<[^>]*>/g, ' ')
    .replace(/[\p{Cc}\p{Cf}]/gu, ' ').replace(/\s+/g, ' ').trim().slice(0, limit)
}

function link(value) {
  try {
    const url = new URL(decode(value.replace(/<!\[CDATA\[([\s\S]*?)\]\]>/g, '$1').trim()))
    if (!['http:', 'https:'].includes(url.protocol) || url.username || url.password) return null
    url.hash = ''
    for (const key of [...url.searchParams.keys()]) {
      if (/^(utm_.+|mod|guccounter|ncid|__source)$/i.test(key)) url.searchParams.delete(key)
    }
    return url.href
  } catch {
    return null
  }
}

function tag(text, names) {
  for (const name of names) {
    const value = new RegExp(`<${name}(?:\\s[^>]*?)?>([\\s\\S]*?)<\\/${name}\\s*>`, 'i').exec(text)?.[1]
    if (value) return value
  }
  return ''
}

function timestamp(value) {
  if (typeof value === 'number') return iso(value < 1e11 ? value * 1000 : value)
  return typeof value === 'string' && /(?:Z|GMT|UTC|[+-]\d{2}:?\d{2}|[ECMP][SD]T)\s*$/i.test(value) ? iso(Date.parse(value)) : null
}

function article(title, url, publishedAt, summary, date = null, symbol = null, publisher = null) {
  const headline = clean(title)
  const href = link(url ?? '')
  if (!headline || !href || (!publishedAt && !date)) return null
  return { title: headline, url: href, publishedAt, publishedDate: date ?? publishedAt.slice(0, 10),
    excerpt: clean(summary, 330), symbol, publisher: clean(publisher, 80) || null }
}

export function parseFeed(xml) {
  if (!/<(?:rss|feed|rdf:RDF)(?:\s|>)/i.test(xml)) throw new Error('RSS/Atom 响应结构异常')
  const rows = []
  for (const [, item] of xml.matchAll(/<(?:item|entry)(?:\s[^>]*?)?>([\s\S]*?)<\/(?:item|entry)\s*>/gi)) {
    const alternate = [...item.matchAll(/<link\b([^>]*?)\/?\s*>/gi)]
      .map(match => match[1]).find(attrs => /\bhref\s*=/.test(attrs) && !/\brel\s*=\s*['"](self|enclosure)['"]/.test(attrs))
    const url = tag(item, ['link']) || /\bhref\s*=\s*(['"])(.*?)\1/.exec(alternate ?? '')?.[2]
    const time = tag(item, ['pubDate', 'published', 'dc:date', 'updated']).trim()
    const record = article(tag(item, ['title']), url, timestamp(time), tag(item, ['description', 'summary']))
    if (record) rows.push(record)
  }
  if (!rows.length && /<(?:item|entry)(?:\s|>)/i.test(xml)) throw new Error('资讯条目缺少可验证的链接或时间')
  return rows.sort((a, b) => b.publishedAt.localeCompare(a.publishedAt)).slice(0, 40)
}

function source(id, label, url, region, kind) {
  return { id, label, url, region, kind, ...newsTtl }
}

function clsUrl() {
  const qs = 'appName=CailianpressWeb&last_time=&os=web&refresh_type=1&rn=50&sv=7.7.5'
  const sha = createHash('sha1').update(qs).digest('hex')
  return `https://www.cls.cn/v1/roll/get_roll_list?${qs}&sign=${createHash('md5').update(sha).digest('hex')}`
}

function usefulTerms(query) {
  return String(query ?? '').slice(0, 120).normalize('NFKC').split(/[|｜,，]+/)
    .map(value => value.trim().toLowerCase()).filter(Boolean).slice(0, 8)
}

function relevant(row, terms, symbol) {
  if (symbol && row.symbol === symbol) return true
  if (!terms.length) return true
  const haystack = `${row.title} ${row.excerpt}`.normalize('NFKC').toLowerCase()
  return terms.some(term => {
    const at = haystack.indexOf(term)
    if (at === -1) return false
    if (!/^[a-z0-9. -]+$/.test(term)) return true
    const needle = term.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
    return new RegExp(`(^|[^a-z0-9])${needle}([^a-z0-9]|$)`).test(haystack)
  })
}

function timeline(records, { query, symbol, hours, now, limit }) {
  const terms = usefulTerms(query || symbol)
  const cutoff = now - hours * hour
  const rows = records.flatMap(record => (record.value ?? []).map(row => ({
    ...row, publisher: row.publisher ?? record.source.label,
    region: record.spec.region, kind: record.spec.kind, evidence: evidence(record),
  }))).filter(row => relevant(row, terms, symbol) && (row.publishedAt
    ? Date.parse(row.publishedAt) >= cutoff && Date.parse(row.publishedAt) <= now
    : row.publishedDate >= localClock(cutoff, row.region === 'CN' ? hongKong : newYork).slice(0, 10)
      && row.publishedDate <= localClock(now, row.region === 'CN' ? hongKong : newYork).slice(0, 10)))

  const seenTitles = new Set()
  const seenLinks = new Set()
  const groups = { official: [], CN: [], US: [] }
  rows.sort((a, b) => Number(b.kind === 'official') - Number(a.kind === 'official')
    || (b.publishedAt ?? b.publishedDate).localeCompare(a.publishedAt ?? a.publishedDate))
  for (const row of rows) {
    const normalized = row.title.normalize('NFKC').toLowerCase().replace(/[^\p{L}\p{N}]/gu, '')
    const isHomepage = row.url === row.evidence.url
    if ((!isHomepage && seenLinks.has(row.url)) || seenTitles.has(normalized)) continue
    if (!isHomepage) seenLinks.add(row.url)
    seenTitles.add(normalized)
    groups[row.kind === 'official' ? 'official' : row.region].push(row)
  }
  return Object.fromEntries(Object.entries(groups).map(([key, group]) => [key, group.slice(0, limit).map(row => ({
    ...row, id: `N:${createHash('sha256').update(`${row.url}\n${row.title}`).digest('hex').slice(0, 12)}`,
  }))]))
}

export function createNewsSources(request, cache, now, secContact) {
  async function get(spec, load, signal) {
    return { ...await cache(spec, load, signal), spec }
  }

  async function news({ query, company, region, hours, limit }, signal) {
    const jobs = feeds.filter(([, , language]) => region === 'all' || region === language).map(([id, label, language, kind, url]) => (
      get(source(`rss-${id}`, label, url, language, kind), async () => parseFeed(await request(url, { signal, json: false })), signal)
    ))
    if (region !== 'US') {
      const spec = source('cls', '财联社电报', 'https://www.cls.cn/telegraph', 'CN', 'media')
      jobs.push(get(spec, async () => {
        const raw = (await request(clsUrl(), { signal, headers: { Referer: 'https://www.cls.cn/' } })).data?.roll_data
        if (!Array.isArray(raw) || !raw.length) throw new Error('财联社快讯为空或格式异常')
        return raw.map(row => article(row.title || row.brief || row.content,
          /^\d+$/.test(String(row.id)) ? `https://www.cls.cn/detail/${row.id}` : spec.url,
          timestamp(row.ctime), row.brief)).filter(Boolean)
      }, signal))
    }
    if (company && region !== (company.market === 'CN' ? 'US' : 'CN')) {
      jobs.push(company.market === 'CN' ? cninfo(company, signal) : sec(company, signal))
    }
    const records = await Promise.all(jobs)
    return {
      hours, query: query || null, symbol: company?.id ?? null,
      from: iso(now() - hours * hour), through: iso(now()),
      articles: timeline(records, { query, symbol: company?.id, hours, now: now(), limit }),
      sources: records.map(record => ({ ...evidence(record), region: record.spec.region, kind: record.spec.kind })),
      scope: '有限来源样本，按原文时间筛选，只有日期的公告按来源当地日历日筛选。相同链接或标题合并。',
    }
  }

  function cninfo(item, signal) {
    const spec = source(`cninfo-${item.id}`, '巨潮资讯公告', 'https://www.cninfo.com.cn/new/disclosure', 'CN', 'official')
    return get(spec, async () => {
      const data = await request('https://www.cninfo.com.cn/new/data/szse_stock.json', { signal })
      const org = data.stockList?.find(row => row.code === item.digits)?.orgId
      if (!org) throw new Error('巨潮资讯未收录该代码的公告映射')
      const fields = { stock: `${item.digits},${org}`, tabName: 'fulltext', pageSize: '20', pageNum: '1', column: '', category: '', plate: '',
        seDate: '', searchkey: '', secid: '', sortName: '', sortType: '', isHLtitle: 'true' }
      const payload = await request('https://www.cninfo.com.cn/new/hisAnnouncement/query', {
        signal, body: new URLSearchParams(fields), headers: { Referer: spec.url, Origin: 'https://www.cninfo.com.cn' },
      })
      if (!Array.isArray(payload.announcements) && payload.totalAnnouncement !== 0) throw new Error('巨潮资讯公告结构异常')
      return (payload.announcements ?? []).filter(row => row.announcementId).map(row => {
        const date = typeof row.announcementTime === 'number' ? localClock(row.announcementTime, hongKong).slice(0, 10) : dateOnly(row.announcementTime)
        return article(row.announcementTitle, endpoint('https://www.cninfo.com.cn/new/disclosure/detail', { annoId: row.announcementId }),
          null, '', date, item.id)
      }).filter(Boolean)
    }, signal)
  }

  function sec(item, signal) {
    const spec = source(`sec-${item.id}`, 'SEC EDGAR', 'https://www.sec.gov/edgar/search/', 'US', 'official')
    return get(spec, async () => {
      if (!secContact) throw new Error('缺少 SEC 请求联系信息')
      const headers = { 'User-Agent': `${userAgent} ${secContact}` }
      const data = await request('https://www.sec.gov/files/company_tickers.json', { signal, headers })
      const cik = Object.values(data).find(row => row.ticker?.replace('-', '.') === item.id)?.cik_str
      if (!Number.isInteger(cik)) throw new Error('SEC 未收录该代码的公告映射')
      const submissions = await request(`https://data.sec.gov/submissions/CIK${String(cik).padStart(10, '0')}.json`, { signal, headers })
      const recent = submissions.filings?.recent
      if (!Array.isArray(recent?.form)) throw new Error('SEC 申报结构异常')
      return recent.form.flatMap((form, index) => {
        const acc = recent.accessionNumber?.[index]?.replaceAll('-', '')
        if (!/^\d{18}$/.test(acc ?? '') || !/^(?:8-K|10-[KQ]|6-K|20-F)(?:\/A)?$/.test(form)) return []
        const row = article(`${submissions.name ?? item.id} ${form} ${recent.primaryDocDescription?.[index] ?? ''}`,
          `https://www.sec.gov/Archives/edgar/data/${cik}/${acc}/${encodeURIComponent(recent.primaryDocument?.[index] ?? '')}`,
          timestamp(recent.acceptanceDateTime?.[index]), '', dateOnly(recent.filingDate?.[index]), item.id)
        return row ? [row] : []
      }).slice(0, 20)
    }, signal)
  }

  async function calendar(region, signal) {
    const today = localClock(now(), hongKong).slice(0, 10)
    const start = Date.parse(`${today}T00:00:00+08:00`)
    const end = start + 7 * day - 1000
    const url = endpoint('https://api-one-wscn.awtmt.com/apiv1/finance/macrodatas', { start: start / 1000, end: end / 1000 })
    const record = await cache({ id: `wscn-calendar-${today}`, label: '华尔街见闻宏观日历', url: 'https://wallstreetcn.com/calendar', ...calendarTtl }, async () => {
      const payload = await request(url, { signal })
      if (payload.code !== 20000 || !Array.isArray(payload.data?.items) || !payload.data.items.length) {
        throw new Error('宏观日历整周无数据或格式异常')
      }
      const ids = new Set()
      return payload.data.items.map(row => {
        if (!Number.isInteger(row.public_date) || row.public_date * 1000 < start || row.public_date * 1000 > end
          || row.id == null || ids.has(row.id) || ![1, 2, 3, 4].includes(row.importance)) throw new Error('宏观日历时间、编号或重要度异常')
        ids.add(row.id)
        return { id: `E:${row.id}`, time: iso(row.public_date * 1000), country: clean(row.country, 24),
          title: clean(row.title), importance: row.importance, kind: row.calendar_type === 'FD' ? 'data' : 'event' }
      })
    }, signal)
    const countries = region === 'CN' ? ['中国'] : region === 'US' ? ['美国'] : ['中国', '美国']
    const events = countries.flatMap(country => (record.value ?? []).filter(row => row.country === country && row.title
      && row.importance >= 2 && Date.parse(row.time) >= now())
      .sort((a, b) => b.importance - a.importance || a.time.localeCompare(b.time)).slice(0, 6))
    return { events: events.sort((a, b) => a.time.localeCompare(b.time)).map(row => ({ ...row, hongKongTime: localClock(Date.parse(row.time), hongKong) })),
      horizonDays: 7, displayTimeZone: hongKong, evidence: evidence(record) }
  }

  async function earnings(symbols, signal) {
    const start = Date.parse(localClock(now(), newYork).slice(0, 10))
    const dates = Array.from({ length: 7 }, (_, index) => new Date(start + index * day))
      .filter(value => ![0, 6].includes(value.getUTCDay())).map(value => value.toISOString().slice(0, 10))
    const results = await Promise.all(dates.map(async date => {
      const spec = { id: `nasdaq-earnings-${date}`, label: 'Nasdaq 财报日历',
        url: endpoint('https://www.nasdaq.com/market-activity/earnings', { date }), fresh: 6 * hour, fallback: day }
      const record = await cache(spec, async () => {
        const url = endpoint('https://api.nasdaq.com/api/calendar/earnings', { date })
        const payload = await request(url, { signal, headers: { Accept: 'application/json', Referer: 'https://www.nasdaq.com/' } })
        if (!payload.data || (payload.data.rows != null && !Array.isArray(payload.data.rows))) throw new Error('Nasdaq 财报日历结构异常')
        return (payload.data.rows ?? []).flatMap(row => {
          const symbol = clean(row.symbol, 12).toUpperCase().replace('-', '.')
          const phase = { 'time-pre-market': 'premarket', 'time-after-hours': 'after_hours', 'time-during-market': 'regular' }[row.time] ?? 'unspecified'
          return symbol ? [{ symbol, name: clean(row.name, 100), phase }] : []
        })
      }, signal)
      const provenance = evidence(record)
      return { date, ...provenance, events: (record.value ?? []).filter(row => symbols.includes(row.symbol)).map(row => ({
        ...row, id: `F:${row.symbol}:${date}`, localDate: date, timeZone: newYork, evidence: provenance,
      })) }
    }))
    return { events: results.flatMap(result => result.events), sources: results.map(({ events, ...provenance }) => provenance) }
  }

  return { news, calendar, earnings }
}
