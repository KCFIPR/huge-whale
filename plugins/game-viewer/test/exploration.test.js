import test from 'node:test'
import assert from 'node:assert/strict'
import { framesFor, replay } from '../public/exploration.js'

const tile = { x: 4, z: 2 }
const rock = { ...tile, id: '7', kind: 'mine', prefab: 'rock1' }
function frame(resources, complete, x = 4) {
  return { exploredMap: { x, z: 2, tiles: [{ x: 4-x, z: 0, kind: 'road', terrain: 'rocky' }],
    survey: { complete, covered: [tile], resources } } }
}
const event = (kind, detail, id, commandId = 'one') => ({ kind, detail, commandId, id })

test('replay keeps observations chronological, respects incomplete data, records grants and a selected path', () => {
  const observation = frame([rock], true)
  const events = [event('started', { observation, survey: { newSamples: 1, terrain: [{ terrain: 'rocky', samples: 12 }] } }, 'a'),
    event('plan', { exploration: { chosen: { id: 'f:4:3', score: 6 } } }, 'b'),
    event('result', { observation: { ...frame([], false, 5), explorationBudget: { added: 96, allocated: 192 } } }, 'c'),
    event('result', { observation: frame([], true), code: 'threat' }, 'd'),
    event('started', { observation }, 'ignored', 'two')]
  const frames = framesFor(events, 'one')
  assert.equal(frames.length, 3)
  assert.equal(frames[0].choice.chosen.score, 6)
  assert.equal(frames[0].plan, 'b')
  const start = replay(frames, 0)
  assert.equal(start.resources.size, 1)
  assert.equal(start.grants.length, 0)
  assert.equal(start.hazards.length, 0)
  assert.equal(start.cells.get('4:2').terrain, 'rocky')
  const mid = replay(frames, 1)
  assert.equal(mid.incomplete, 1)
  assert.equal(mid.resources.size, 1)
  assert.equal(mid.grants[0].budget.allocated, 192)
  const end = replay(frames, 2)
  assert.equal(end.hazards.length, 1)
  assert.equal(end.resources.size, 0)
  assert.equal(end.checked.size, 1)
  assert.equal(end.terrain.get('rocky').samples, 12)
  assert.equal(end.added, 1)
})

test('old records display revealed tiles without inventing survey coverage or learning', () => {
  const frames = framesFor([event('request', { input: { game: { exploredMap: {
    ...tile, tiles: [{ x: 0, z: 0, kind: 'forest' }] } } } }, 'a')], 'one')
  const state = replay(frames, 0)
  assert.equal(state.cells.size, 1)
  assert.equal(state.checked.size, 0)
  assert.equal(state.terrain.size, 0)
})
