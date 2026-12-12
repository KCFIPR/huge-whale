window.__ModuleLoader__.load({
  id: 'dsh-da-feiyu',
  factory(require) {
    const { createElement: h, useId, useState } = require('react')
    const locale = 'dafeiyu.settings'
    const messages = {
      en: {
        presets: 'Persona presets',
        extractFromPresets: 'Automatic memory extraction',
        recallPresets: 'Automatic memory recall',
        reflectionPresets: 'Post-turn reflection, mood and relationship',
        idleReflectionPresets: 'Idle reflection',
        idleReflectionProvider: 'Idle reflection model provider',
        idleReflectionModel: 'Idle reflection model ID',
        idleRouteHint: 'Set both fields to use a dedicated model. Leave both empty to use the memory model or the session model.',
        proactivePresets: 'Proactive messages',
        evolutionEnabled: 'Evolve persona from verified memories',
        diaryEnabled: 'Keep a daily diary for observed sessions',
        hint: 'Enter one preset ID per line. An empty list disables that feature. Proactive messages may be sent to selected sessions without a new message.',
        unavailable: 'Preset settings are unavailable.',
        save: 'Save',
        saving: 'Saving…',
        saved: 'Saved.',
        failed: 'Save failed. Your edits are still here. Reopen this page if the configuration changed elsewhere.',
      },
      zh: {
        presets: '启用人格的预设',
        extractFromPresets: '自动抽取记忆的预设',
        recallPresets: '自动召回记忆的预设',
        reflectionPresets: '启用轮后自省、情绪与关系的预设',
        idleReflectionPresets: '启用空闲自省的预设',
        idleReflectionProvider: '空闲自省供应商 ID',
        idleReflectionModel: '空闲自省模型 ID',
        idleRouteHint: '同时填写两个字段可指定独立模型。同时留空会沿用记忆模型或会话模型。',
        proactivePresets: '允许主动发言的预设',
        evolutionEnabled: '根据记忆证据演化人格',
        diaryEnabled: '为已观察的会话生成日记',
        hint: '每行填写一个 preset ID，留空停用对应功能。允许主动发言后，所选会话可以在无人发来新消息时收到回复。',
        unavailable: '当前无法读取预设配置。',
        save: '保存',
        saving: '保存中…',
        saved: '已保存。',
        failed: '保存失败，输入已保留。若配置在别处被修改，请重新打开此页。',
      },
    }

    const styles = `
      .dafeiyu-config { display: grid; gap: 8px; max-width: 480px; color: var(--dsw-alias-label-primary); }
      .dafeiyu-config label { font-weight: 600; }
      .dafeiyu-config .dafeiyu-check { display: flex; gap: 8px; align-items: center; font-weight: 400; }
      .dafeiyu-config p { margin: 0; color: var(--dsw-alias-label-secondary); }
      .dafeiyu-config textarea, .dafeiyu-config input[type="text"] {
        box-sizing: border-box; width: 100%; padding: 8px 10px; border-radius: 8px;
        border: 1px solid var(--dsw-alias-border-l2); background: var(--dsw-alias-bg-layer-1);
        color: inherit; resize: vertical; font: inherit;
      }
      .dafeiyu-config button {
        justify-self: start; border: 1px solid var(--dsw-alias-border-l2); border-radius: 8px;
        padding: 6px 14px; background: var(--dsw-alias-bg-layer-1); color: inherit; font: inherit;
      }
      .dafeiyu-config button:enabled:hover { background: var(--dsw-alias-interactive-bg-hover); }
      .dafeiyu-config button:disabled { opacity: .5; }
    `

    const listFields = ['personaPresets', 'extractFromPresets', 'recallPresets', 'reflectionPresets',
      'idleReflectionPresets', 'proactivePresets']
    const modelFields = ['idleReflectionProvider', 'idleReflectionModel']
    const toggles = ['evolutionEnabled', 'diaryEnabled']

    function PresetForm({ form, t }) {
      const id = useId()
      const [draft, setDraft] = useState(null)
      const [status, setStatus] = useState('')
      const { value, revision, writable } = form.state
      const saved = Object.fromEntries([
        ...listFields.map(key => [key, (value[key] ?? []).join('\n')]),
        ...modelFields.map(key => [key, value[key] ?? '']),
        ...toggles.map(key => [key, value[key]]),
      ])
      const editing = { ...saved, ...draft?.fields }
      const pending = status === 'saving'
      const changed = Object.keys(editing).filter(key => editing[key] !== saved[key])
      const completeRoute = Boolean(editing.idleReflectionProvider.trim()) === Boolean(editing.idleReflectionModel.trim())

      async function save(event) {
        event.preventDefault()
        if (!writable || pending || !draft || !changed.length || !completeRoute) return
        const ops = changed.map(key => {
          const value = listFields.includes(key)
            ? [...new Set(editing[key].split(/\r?\n/).map(value => value.trim()).filter(Boolean))]
            : modelFields.includes(key) ? editing[key].trim() : editing[key]
          return { op: 'set', path: [key], value }
        })
        setStatus('saving')
        try {
          const accepted = await form.mutate(ops, draft.revision)
          if (accepted) setDraft(null)
          setStatus(accepted ? 'saved' : 'failed')
        } catch {
          setStatus('failed')
        }
      }

      function edit(key, value) {
        setDraft(previous => ({
          fields: { ...previous?.fields, [key]: value }, revision: previous?.revision ?? revision,
        }))
        setStatus('')
      }

      return h('form', { className: 'dafeiyu-config', onSubmit: save },
        h('style', null, styles),
        h('p', { id: `${id}-hint` }, t('hint')),
        ...listFields.flatMap(key => [
          h('label', { key: `label-${key}`, htmlFor: `${id}-${key}` }, t(key === 'personaPresets' ? 'presets' : key)),
          h('textarea', {
            key, id: `${id}-${key}`, value: editing[key], rows: 2, spellCheck: false, readOnly: pending || !writable,
            'aria-describedby': `${id}-hint`, onChange: event => edit(key, event.target.value),
          }),
        ]),
        h('p', { id: `${id}-idle-route` }, t('idleRouteHint')),
        ...modelFields.flatMap(key => [
          h('label', { key: `label-${key}`, htmlFor: `${id}-${key}` }, t(key)),
          h('input', { key, type: 'text', id: `${id}-${key}`, value: editing[key], spellCheck: false,
            readOnly: pending || !writable, 'aria-describedby': `${id}-idle-route`,
            onChange: event => edit(key, event.target.value) }),
        ]),
        ...toggles.map(key => h('label', { key, className: 'dafeiyu-check' },
          h('input', { type: 'checkbox', checked: editing[key], disabled: pending || !writable,
            onChange: event => edit(key, event.target.checked) }), t(key))),
        h('button', { type: 'submit', disabled: pending || !writable || !changed.length || !completeRoute },
          t(pending ? 'saving' : 'save')),
        status && status !== 'saving' ? h('p', { role: 'status' }, t(status)) : null,
      )
    }

    function Settings({ form, t, view }) {
      if (view === 'summary') return t('presets')
      if (form?.state.status !== 'ready') return h('p', null, t('unavailable'))
      return h(PresetForm, { form, t })
    }

    return {
      inject: ['locale', 'slots'],
      apply(ctx) {
        ctx.effect(() => ctx.locale.register(locale, messages), 'dafeiyu.settings.locale')
        ctx.effect(() => ctx.slots.inject('plugins.row.config', () => ctx.slots.register({
          name: 'plugins.row.config',
          key: 'dsh-da-feiyu#dafeiyu',
          locale,
        }, Settings)), 'dafeiyu.settings.page')
      },
    }
  },
})
