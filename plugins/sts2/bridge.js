import { createServer } from 'node:net'
import { setTimeout as delay } from 'node:timers/promises'
import { phases, summarizeAction, synchronousDecision, validateDecision } from './decision.js'

export const defaultModelTimeoutMs = 120000
const maxRetries = 3

const maxFrame = 256 * 1024
const short = (value, limit) => typeof value === 'string' ? [...value.trim()].slice(0, limit).join('') : ''
const sessionId = value => typeof value === 'string' && value.length > 0 && value.length <= 100

export async function startBridge({
  port, decide, record, log, streamId, replySessionId, stats, onRunResult,
  decisionTimeoutMs = defaultModelTimeoutMs, combatTimeoutMs = defaultModelTimeoutMs,
  retryDelayMs = 60000,
}, listenServer = createServer) {
  const lifetime = new AbortController()
  let peer
  let writes = Promise.resolve()
  let closing
  const started = new Set()
  const ended = new Set()

  function enqueue(runId, event) {
    if (!record || lifetime.signal.aborted) return
    writes = writes.then(async () => {
      if (!started.has(runId)) {
        const result = await record({ type: 'started', streamId, runId, at: event.at })
        if (result === undefined) return
        started.add(runId)
      }
      if (event.type !== 'started') await record({ ...event, streamId, runId })
      if (event.type === 'ended') started.delete(runId)
      if (started.size > 256) started.delete(started.values().next().value)
    }).catch(error => log('memory', error))
  }

  const server = listenServer(socket => {
    if (peer) {
      socket.destroy()
      return
    }
    peer = socket
    socket.setNoDelay(true)
    let bytes = Buffer.alloc(0)
    let hello = false
    let pending
    const handshake = setTimeout(() => socket.destroy(), 5000)
    handshake.unref()

    const send = (type, frame, extra = {}) => {
      if (socket.destroyed) return false
      const line = JSON.stringify({ v: 1, type, session: frame.session, seq: frame.seq, ...extra })
      socket.write(line.replace(/[^\x00-\x7f]/g, char => `\\u${char.charCodeAt(0).toString(16).padStart(4, '0')}`) + '\n')
      if (socket.writableLength > maxFrame) {
        socket.destroy()
        return false
      }
      return true
    }

    function handle(frame) {
      if (frame?.v !== 1 || !sessionId(frame.session)) return
      if (!hello) {
        if (frame.type !== 'hello' || frame.protocol_version !== 1) {
          socket.destroy()
          return
        }
        hello = true
        clearTimeout(handshake)
        send('hello_ack', frame, { protocol_version: 1, capabilities: {
          phases, memory_enabled: !!stats, decision_timeout_ms: decisionTimeoutMs, combat_timeout_ms: combatTimeoutMs,
          decision_wait_ms: decisionTimeoutMs * (maxRetries + 1) + retryDelayMs * maxRetries,
          combat_wait_ms: combatTimeoutMs * (maxRetries + 1) + retryDelayMs * maxRetries,
        } })
        send('config', frame, { fallback_enabled: false, reflex_timeout_ms: 200, memory_snapshot: {} })
        return
      }
      if (frame.type === 'heartbeat') {
        send('heartbeat', frame)
      } else if (frame.type === 'cancel_decision') {
        if (pending?.session === frame.session && pending.seq === frame.reply_to) pending.controller.abort()
      } else if (frame.type === 'state_reset') {
        if (pending && pending.session !== frame.session) pending.controller.abort()
        stats?.receive(frame)
        if (!ended.has(frame.session)) enqueue(frame.session, { type: 'started', at: Date.now() })
      } else if (frame.type === 'sensor') {
        stats?.receive(frame)
      } else if (frame.type === 'run_result') {
        if (ended.has(frame.session)) return
        ended.add(frame.session)
        if (ended.size > 256) ended.delete(ended.values().next().value)
        if (pending?.session === frame.session) pending.controller.abort()
        stats?.receive(frame)
        const result = [short(frame.result, 40), Number.isInteger(frame.floor) ? `楼层 ${frame.floor}` : '',
          short(frame.killed_by, 100)].filter(Boolean).join(' · ')
        enqueue(frame.session, { type: 'ended', at: Date.now(), result, replySessionId })
        onRunResult?.()
      } else if (frame.type === 'observation' && phases.includes(frame.phase)
        && Number.isSafeInteger(frame.seq) && frame.seq >= 0 && !ended.has(frame.session)) {
        if (pending?.session === frame.session && pending.seq === frame.seq) return
        pending?.controller.abort()
        const request = { session: frame.session, seq: frame.seq, controller: new AbortController() }
        pending = request
        const at = Date.now()
        void answer(frame, request, at).catch(error => log('decision', error))
      }
    }

    async function answer(frame, request, at) {
      const reflex = synchronousDecision(frame)
      let candidate = reflex
      let trace = {}
      let attempts = 0
      while (!reflex && attempts <= maxRetries && !request.controller.signal.aborted) {
        attempts++
        trace = {}
        candidate = null
        const timeout = AbortSignal.timeout(frame.phase === 'combat' ? combatTimeoutMs : decisionTimeoutMs)
        const signal = AbortSignal.any([request.controller.signal, timeout])
        let onAbort
        const aborted = new Promise((_, reject) => {
          onAbort = () => reject(signal.reason)
          signal.addEventListener('abort', onAbort, { once: true })
        })
        try {
          candidate = await Promise.race([aborted, decide(frame, signal, trace)])
        } catch (error) {
          const isTimeout = timeout.aborted || error?.name === 'TimeoutError' || error?.code === 'ETIMEDOUT'
          if (!signal.aborted && !isTimeout) log('model', error)
          trace.failure = isTimeout ? 'timeout' : 'model_error'
        } finally {
          signal.removeEventListener('abort', onAbort)
        }
        if (timeout.aborted) {
          trace.failure = 'timeout'
          candidate = null
        }
        if (trace.failure !== 'timeout' || attempts > maxRetries || request.controller.signal.aborted) break
        send('hold', frame, { reply_to: frame.seq, status: 'retry_wait', retry: attempts, max_retries: maxRetries })
        try { await delay(retryDelayMs, undefined, { signal: request.controller.signal }) }
        catch (error) {
          if (request.controller.signal.aborted) return
          throw error
        }
      }
      if (pending !== request || request.controller.signal.aborted) return
      pending = undefined
      const selected = validateDecision(frame, candidate)
      const action = selected ?? { actions: [] }
      const failure = selected ? undefined : trace.failure ?? 'invalid_action'
      const reason = selected ? short(candidate.reason, 250) : failure === 'timeout'
        ? '模型超时，已用尽重试次数。' : '没有收到有效决策。'
      const source = selected ? reflex ? 'reflex' : 'llm' : 'unavailable'
      if (!send('action', frame, { ...action, phase: frame.phase, reply_to: frame.seq,
        status: selected ? undefined : 'decision_failed', meta: { source, reason, failure, attempts } })) return
      const state = [frame.phase, short(frame.character, 50), Number.isInteger(frame.player?.hp) ? `HP ${frame.player.hp}` : '',
        Number.isInteger(frame.player?.energy) ? `能量 ${frame.player.energy}` : ''].filter(Boolean).join(' · ')
      const summary = selected ? summarizeAction(frame, action) : '未执行动作'
      stats?.decision(frame, action, { ...trace, source, reason, summary, state,
        failure, attempts }, at)
      if (!selected) return
      if (!reflex) stats?.rememberBuild?.(frame, candidate.build_idea)
      enqueue(frame.session, {
        type: 'decision', at, actionId: String(frame.seq), state,
        action: summary, reason, result: '已下发，执行结果待游戏确认',
      })
    }

    socket.on('data', chunk => {
      bytes = Buffer.concat([bytes, chunk])
      let end
      while ((end = bytes.indexOf(10)) !== -1) {
        if (end > maxFrame) return socket.destroy()
        const line = bytes.subarray(0, end)
        bytes = bytes.subarray(end + 1)
        if (!line.length) continue
        try {
          handle(JSON.parse(line.toString('utf8')))
        } catch {
          socket.destroy()
          return
        }
        if (socket.destroyed) return
      }
      if (bytes.length > maxFrame) socket.destroy()
    })
    socket.on('error', error => log('socket', error))
    socket.on('close', () => {
      clearTimeout(handshake)
      pending?.controller.abort()
      if (peer === socket) peer = undefined
    })
  })

  await new Promise((resolve, reject) => {
    server.once('error', reject)
    server.listen(port, '127.0.0.1', () => {
      server.removeListener('error', reject)
      server.on('error', error => log('listener', error))
      resolve()
    })
  })
  return {
    port: server.address().port,
    close() {
      if (closing) return closing
      lifetime.abort()
      peer?.destroy()
      closing = new Promise((resolve, reject) => server.close(error => error ? reject(error) : resolve()))
        .then(() => Promise.all([writes, stats?.close()]))
      return closing
    },
  }
}
