window.__ModuleLoader__.load({
  id: 'dsh-da-feiyu-dst',
  factory(require) {
    const { createElement: h, useId, useState } = require('react')
    const locale = 'dafeiyu-dst.settings'
    const messages = {
      zh: {
        token: '饥荒配对令牌',
        hint: '填写与饥荒 Mod 相同的令牌，使用 16–128 个英文字母、数字、下划线或短横线。已保存的令牌不会回显。',
        unavailable: '请启用饥荒组件后再打开此页。',
        save: '保存',
        saving: '保存中…',
        saved: '令牌已保存。',
        failed: '保存失败。输入仍在，可重新保存。',
      },
      en: {
        token: 'DST pairing token',
        hint: 'Use the same token as the game mod. Enter 16–128 letters, digits, underscores or hyphens. Saved tokens stay hidden.',
        unavailable: 'Enable the DST component and reopen this page.',
        save: 'Save',
        saving: 'Saving…',
        saved: 'Pairing token saved.',
        failed: 'Save failed. Your input is still here.',
      },
    }

    function TokenForm({ form, t }) {
      const id = useId()
      const [draft, setDraft] = useState('')
      const [status, setStatus] = useState('')
      const token = draft.trim()
      const pending = status === 'saving'
      const canSave = !pending && form.state.writable && /^[a-zA-Z0-9_-]{16,128}$/.test(token)

      async function save(event) {
        event.preventDefault()
        if (!canSave) return
        setStatus('saving')
        try {
          if (await form.mutate([{ op: 'set', path: ['token'], value: token }], form.state.revision)) {
            setDraft('')
            setStatus('saved')
            return
          }
        } catch {}
        setStatus('failed')
      }

      return h('form', { className: 'dafeiyu-dst-config', onSubmit: save },
        h('style', null, `
          .dafeiyu-dst-config { display: grid; gap: 8px; max-width: 480px; }
          .dafeiyu-dst-config label { font-weight: 600; }
          .dafeiyu-dst-config p { margin: 0; color: var(--dsw-alias-label-secondary); }
          .dafeiyu-dst-config input, .dafeiyu-dst-config button {
            box-sizing: border-box; padding: 8px 10px; border-radius: 8px; font: inherit;
            border: 1px solid var(--dsw-alias-border-l2); background: var(--dsw-alias-bg-layer-1); color: inherit;
          }
          .dafeiyu-dst-config input { width: 100%; }
          .dafeiyu-dst-config button { justify-self: start; }
          .dafeiyu-dst-config button:disabled { opacity: .5; }
        `),
        h('label', { htmlFor: id }, t('token')),
        h('p', { id: `${id}-hint` }, t('hint')),
        h('input', {
          id, type: 'password', autoComplete: 'new-password', spellCheck: false,
          value: draft, 'aria-describedby': `${id}-hint`,
          readOnly: pending || !form.state.writable,
          onChange: event => {
            setDraft(event.target.value)
            setStatus('')
          },
        }),
        h('button', { type: 'submit', disabled: !canSave }, t(pending ? 'saving' : 'save')),
        status === 'saved' || status === 'failed' ? h('p', { role: 'status' }, t(status)) : null,
      )
    }

    function Settings({ form, t, view }) {
      if (view === 'summary') return t('token')
      if (form?.state.status !== 'ready') return h('p', null, t('unavailable'))
      return h(TokenForm, { form, t })
    }

    return {
      inject: ['locale', 'slots'],
      apply(ctx) {
        ctx.effect(() => ctx.locale.register(locale, messages), 'dafeiyu-dst.settings.locale')
        ctx.effect(() => ctx.slots.inject('plugins.row.config', () => ctx.slots.register({
          name: 'plugins.row.config',
          key: 'dsh-da-feiyu-dst#dafeiyu-dst',
          locale,
        }, Settings)), 'dafeiyu-dst.settings.page')
      },
    }
  },
})
