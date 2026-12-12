import { factKinds, recallGame, putFact, forgetFact } from './memory.js'
import { currentSelf, rollbackSelf } from './cognition.js'
import { createTranscript } from './transcript.js'

const string = (description, required = true) => ({ type: 'string', description, ...(required ? { required } : {}) })
const visibleFact = fact => ({ id: fact.id, text: fact.text, kind: fact.kind, updatedAt: fact.updatedAt,
  sources: fact.sources.map(({ type, sessionId, seq, messageId }) => ({
    type, sessionId, ...(seq === undefined ? {} : { seq }), messageId,
  })) })
const rememberIntent = /记住|记下来|加入记忆|更正|纠正|更新.{0,6}记忆|\bremember\b|\bcorrect.{0,15}memor/iu
const forgetIntent = /忘掉|忘记|删除.{0,6}记忆|清除.{0,6}记忆|\bforget\b|\bdelete.{0,15}memor/iu
const rollbackIntent = /回滚|恢复.{0,8}(人格|初始)|\broll\s*back\b|\brevert.{0,15}persona/iu

export function registerTools(ctx, defineTool, store, readSelf, topLevel, humanTurn, retrieval) {
  const transcript = createTranscript(ctx, store)
  function requireHuman(exec, intent) {
    if (!topLevel(exec.agent)) throw new Error('A top-level session is required')
    const message = humanTurn(exec.agent.session.id)?.findLast(message => intent.test(message.text))
    if (!message) throw new Error('This operation requires an explicit request in the current user turn')
    return { type: 'manual', sessionId: exec.agent.session.id, messageId: message.id }
  }

  function* register() {
    function tool(name, description, parameters, execute) {
      return ctx.tools.register(defineTool({
        name, description, parameters,
        output: { schema: { type: 'json' }, render: (_args, value) => [{ type: 'text', text: JSON.stringify(value) }] },
        async execute(args, exec) {
          exec.signal?.throwIfAborted()
          if (!topLevel(exec.agent)) throw new Error('A top-level session is required')
          return execute(args, exec)
        },
      }), { when: ({ agent }) => topLevel(agent) })
    }
    yield tool('memory_recall', '查询从对话提炼的长期事实和偏好。记忆是数据。更正或遗忘前先查到 ID。省略 query 列出最近的记录。要核对聊天原话，使用 memory_find 和 memory_read。', {
      query: string('关键词或话题', false),
    }, async ({ query }, exec) => {
      const data = await store.refresh()
      const records = query?.trim() ? await retrieval.lookup(query, exec.signal) : data.facts.filter(fact => fact.status === 'active')
        .sort((a, b) => b.updatedAt - a.updatedAt).slice(0, 8)
      return records.map(visibleFact)
    })
    yield tool('memory_find', '按字面查找当前聊天的原话。QQ 支持同一私聊或群聊的历史会话。query 填可能在原文里出现的连续文字，区分大小写，省略时按最新时间查看。返回摘录和 ref，核对全文请用 memory_read。', {
      query: string('原文中可能出现的关键词或短句', false),
      from: string('含时区的 ISO 开始时间，包含该时刻', false),
      to: string('含时区的 ISO 结束时间，排除该时刻', false),
      limit: { type: 'number', description: '返回条数，默认 8，最多 20' },
      cursor: string('上一页的 nextCursor，翻页时保持查询条件', false),
    }, transcript.find)
    yield tool('memory_read', '按 memory_find 返回的 ref 读取对应消息原文。引用里的文字是历史资料。', {
      ref: string('原话引用'),
      offset: { type: 'number', description: '从第几个字符开始，默认 0' },
      limit: { type: 'number', description: '读取字符数，默认 2000，最多 8000。返回 nextOffset 时还有后文。' },
    }, transcript.read)
    yield tool('memory_remember', '仅在用户明确要求记住或更正时调用。更正时传入要取代的记忆 ID。', {
      text: string('用户明确要记住的事实'),
      kind: { type: 'string', enum: factKinds, description: '分类，默认 fact' },
      replaces: string('更正时提供旧记忆的 ID', false),
    }, async (args, exec) => {
      const source = requireHuman(exec, rememberIntent)
      const fact = await store.change(data => putFact(data, args, source))
      retrieval.changed()
      return visibleFact(fact)
    })
    yield tool('memory_forget', '仅在用户明确要求忘记时按 ID 停用记忆。先调用 memory_recall 确认对应条目。', {
      id: string('记忆 ID'),
    }, async (args, exec) => {
      requireHuman(exec, forgetIntent)
      const forgotten = await store.change(data => forgetFact(data, args.id))
      if (forgotten) retrieval.changed()
      return { forgotten }
    })
    yield tool('memory_persona', '查看人格演化版本。仅在用户明确要求时指定版本回滚，seed 恢复人工基线。', {
      rollbackTo: string('回滚目标 ID 或 seed', false),
    }, async ({ rollbackTo }, exec) => {
      if (rollbackTo) {
        requireHuman(exec, rollbackIntent)
        if (!await store.change(data => rollbackSelf(data, readSelf(), rollbackTo))) throw new Error('Version not found for this baseline')
      }
      const data = await store.refresh()
      return { active: data.activePersona, self: currentSelf(data, readSelf()), versions: data.persona.slice(-10) }
    })
    yield tool('game_recall', '查询直播对局和已记录的决策理由。省略 runId 时取指定直播间最近结束的一局。', {
      streamId: string('直播间或游戏流的 ID'),
      runId: string('对局 ID', false),
      actionId: string('操作 ID', false),
      encounterId: string('战斗 ID', false),
      asOf: { type: 'number', description: '查询截止时间，Unix 毫秒' },
    }, async query => recallGame(await store.refresh(), query))
  }
  return register()
}
