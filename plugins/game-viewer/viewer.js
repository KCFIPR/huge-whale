import { createHash } from 'node:crypto'
import { readFile } from 'node:fs/promises'
import { createServer } from 'node:http'
import { createSources } from './data.js'

const assets = new Map([
  ['/', ['index.html', 'text/html; charset=utf-8']],
  ['/viewer', ['index.html', 'text/html; charset=utf-8']],
  ['/viewer.css', ['viewer.css', 'text/css; charset=utf-8']],
  ['/viewer.js', ['viewer.js', 'text/javascript; charset=utf-8']],
  ['/dst-tasks.js', ['dst-tasks.js', 'text/javascript; charset=utf-8']],
  ['/exploration.js', ['exploration.js', 'text/javascript; charset=utf-8']],
  ['/journey.js', ['journey.js', 'text/javascript; charset=utf-8']],
])

export async function startViewer({ port, ...directories }) {
  const source = createSources(directories)
  const files = new Map(await Promise.all([...assets].map(async ([route, [name, type]]) =>
    [route, { type, content: await readFile(new URL(`./public/${name}`, import.meta.url)) }])))
  const server = createServer(async (request, response) => {
    if (!['127.0.0.1', 'localhost'].includes(request.headers.host?.split(':')[0])) {
      response.writeHead(403).end()
      return
    }
    if (request.method !== 'GET' || request.headers['sec-fetch-site'] === 'cross-site') {
      response.writeHead(405).end()
      return
    }
    response.setHeader('X-Content-Type-Options', 'nosniff')
    response.setHeader('Cross-Origin-Resource-Policy', 'same-origin')
    response.setHeader('Content-Security-Policy', "default-src 'self'; object-src 'none'; base-uri 'none'; frame-ancestors 'none'")
    response.setHeader('Cache-Control', 'private, no-cache')
    let url
    try {
      url = new URL(request.url, 'http://localhost')
    } catch {
      response.writeHead(400).end()
      return
    }
    const asset = files.get(url.pathname)
    if (asset) {
      response.writeHead(200, { 'Content-Type': asset.type }).end(asset.content)
      return
    }
    if (url.pathname !== '/api/game' || !['dst', 'sts2'].includes(url.searchParams.get('game'))) {
      response.writeHead(404).end()
      return
    }
    const game = url.searchParams.get('game')
    try {
      const sessions = await source.sessions(game)
      const list = [...sessions.values()]
        .map(({ events, review, ...items }) => items)
        .sort((a, b) => b.updatedAt - a.updatedAt)
        .slice(0, 100)
      const requested = url.searchParams.get('session')
      const session = sessions.get(requested ?? list[0]?.id)
      const review = game === 'sts2' && session ? await source.review(session.id) ?? session.review : undefined
      const body = JSON.stringify({ sessions: list, session: session?.id, events: session?.events ?? [], review })
      const etag = `"${createHash('sha256').update(body).digest('base64url')}"`
      if (request.headers['if-none-match'] === etag) {
        response.writeHead(304, { ETag: etag }).end()
        return
      }
      response.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8', ETag: etag }).end(body)
    } catch {
      response.writeHead(500, { 'Content-Type': 'application/json; charset=utf-8' })
        .end(JSON.stringify({ error: '读取游戏日志失败' }))
    }
  })
  await new Promise((resolve, reject) => {
    server.once('error', reject)
    server.listen(port, '127.0.0.1', () => {
      server.off('error', reject)
      resolve()
    })
  })
  return {
    url: `http://127.0.0.1:${server.address().port}/viewer`,
    async close() {
      const stopped = new Promise((resolve, reject) => server.close(error => error ? reject(error) : resolve()))
      server.closeAllConnections()
      await stopped
    },
  }
}
