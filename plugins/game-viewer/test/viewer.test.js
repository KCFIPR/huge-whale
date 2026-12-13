import assert from 'node:assert/strict'
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { startViewer } from '../viewer.js'

test('one viewer serves mixed game histories, reviews and incremental refresh', async t => {
  const directory = await mkdtemp(join(tmpdir(), 'dafeiyu-viewer-test-'))
  const dst = join(directory, 'dst')
  const sts2 = join(directory, 'sts2')
  const legacySts2 = join(directory, 'legacy')
  await Promise.all([mkdir(dst), mkdir(join(sts2, 'reviews'), { recursive: true }), mkdir(join(legacySts2, 'reviews'), { recursive: true })])
  t.after(() => rm(directory, { force: true, recursive: true }))
  const timestamp = '2026-12-11T10:00:00.000Z'
  const dstPath = join(dst, 'decisions.jsonl')
  const writeDst = (...events) => writeFile(dstPath, events.map(JSON.stringify).join('\n') + '\n{')
  const torch = { version: 2, type: 'result', sessionId: 'surface', commandId: 'torch-command', at: Date.parse(timestamp),
    outcome: 'done', effects: [{ kind: 'craft', item: 'torch' }], changes: [{ item: 'torch', before: 0, after: 1 }] }
  await Promise.all([
    writeDst({ type: 'plan', sessionId: 'older', plan: { reason: '历史理由' }, at: 2000 }, torch),
    writeFile(join(sts2, 'decision_history.json'), JSON.stringify({ decisions: [
      { seq: 1, session: 'spire', character: '铁甲战士', phase: 'combat', ts: timestamp, obs: { extras: { floor: 3, turn: 2 } } },
    ] })),
    writeFile(join(sts2, 'reviews', 'spire.json'), JSON.stringify({ summary: '复盘' })),
    writeFile(join(legacySts2, 'reviews', 'legacy-run.json'), JSON.stringify({ summary: '旧版复盘' })),
    writeFile(join(legacySts2, 'decision_history.json'), JSON.stringify({ decisions: [
      { seq: 2, session: 'spire', phase: 'combat' },
      { seq: 3, session: 'legacy-run', phase: 'event' },
    ] })),
  ])
  const server = await startViewer({ port: 0, dst, sts2, legacySts2 })
  t.after(() => server.close())
  const fetchPage = (path, init) => fetch(new URL(path, server.url), init)
  const page = await fetchPage('/viewer')
  assert.match(await page.text(), /饥荒联机版[\s\S]+杀戮尖塔 2/)
  const tasks = await fetchPage('/dst-tasks.js')
  assert.match(tasks.headers.get('content-type'), /javascript/)
  assert.match(await tasks.text(), /export function dstTasks/)
  const explorationModule = await fetchPage('/exploration.js')
  assert.match(explorationModule.headers.get('content-type'), /javascript/)
  assert.match(await explorationModule.text(), /export function explorationPanel/)
  const message = await fetchPage('/api/game?game=dst')
  assert.ok(message.headers.get('etag'))
  const data = await message.json()
  assert.equal(data.session, 'surface')
  assert.deepEqual(data.events[0].detail.changes, torch.changes)
  assert.equal((await fetchPage('/api/game?game=dst', { headers: { 'If-None-Match': message.headers.get('etag') } })).status, 304)
  const exploration = { ...torch, commandId: 'explore-command', event: { kind: 'new_tiles', count: 8 },
    observation: { exploredMap: {
      radius: 8, newTiles: 8, tiles: [{ x: 0, z: 0, kind: 'road' }],
      frontiers: [{ id: 'f:12:21', x: 0, z: 1, roadSteps: 1 }],
      trail: [{ x: 0, z: -1 }, { x: 0, z: 0 }],
    } } }
  await writeDst(torch, exploration, { ...torch, type: 'finished', status: 'done' })
  const refreshed = await fetchPage('/api/game?game=dst', { headers: { 'If-None-Match': message.headers.get('etag') } })
  assert.equal(refreshed.status, 200)
  const refreshedFeed = await refreshed.json()
  assert.equal(refreshedFeed.events.at(-1).kind, 'finished')
  const savedExploration = refreshedFeed.events.find(event => event.commandId === 'explore-command').detail
  assert.deepEqual(savedExploration.event, exploration.event)
  assert.deepEqual(savedExploration.observation.exploredMap, exploration.observation.exploredMap)
  const sts = await fetchPage('/api/game?game=sts2').then(response => response.json())
  assert.deepEqual(sts.sessions.map(session => session.id), ['spire', 'legacy-run'])
  assert.equal(sts.events.length, 1)
  assert.match(sts.events[0].title, /第 3 层 · 第 2 回合/)
  assert.equal(sts.review.summary, '复盘')
  const legacy = await fetchPage('/api/game?game=sts2&session=legacy-run').then(response => response.json())
  assert.equal(legacy.review.summary, '旧版复盘')
  assert.equal((await fetchPage('/api/game?game=dst', { method: 'POST' })).status, 405)
})
