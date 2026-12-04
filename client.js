/**
 * Browser half of @local/dsh-conversation-pack.
 *
 * One Settings page: pack any conversation on this device by downloading its
 * pack file, and unpack a pack file received from another device into a
 * workspace here. Every operation goes through this plugin's own authenticated
 * Host routes, so the page never touches session storage directly.
 */

window.__ModuleLoader__.load({
  id: '@local/dsh-conversation-pack',
  factory(require) {
    const React = require('react')
    const h = React.createElement

    const NS = 'conversation-pack'

    const EN = {
      'nav.label': 'Conversation packs',
      'title': 'Conversation packs',
      'description': 'Pack a conversation into one portable file, carry it to another device, and unpack it there to continue reading, resume the conversation, or branch from it.',
      'list.title': 'Conversations on this device',
      'list.refresh': 'Refresh',
      'list.loading': 'Loading conversations…',
      'list.empty': 'No conversations yet.',
      'list.events': 'events',
      'list.download': 'Pack',
      'list.open': 'Open',
      'list.live': 'running',
      'list.truncated': 'Only the newest conversations are listed.',
      'list.error': 'Could not list conversations.',
      'attachments.label': 'Pack images and files too',
      'import.title': 'Unpack a conversation',
      'import.description': 'Choose a .dshpack.json file produced on another device. It becomes a new conversation here and the original is untouched.',
      'import.file': 'Pack file',
      'import.workspace': 'Destination workspace',
      'import.mode': 'Import as',
      'import.mode.copy': 'Independent copy',
      'import.mode.branch': 'Branch of the source',
      'import.submit': 'Unpack',
      'import.working': 'Unpacking…',
      'import.done': 'Unpacked: ',
      'import.noFile': 'Choose a pack file first.',
      'import.noWorkspace': 'This profile has no workspace to import into.',
      'list.copyHint': 'A packed file drops into conversation-packs/ inside the workspace.',
    }

    const ZH = {
      'nav.label': '对话迁移包',
      'title': '对话迁移包',
      'description': '把一段对话打包成一个文件，带到另一台设备解包，即可继续阅读、接着对话或从它分叉。',
      'list.title': '本机对话',
      'list.refresh': '刷新',
      'list.loading': '正在读取对话…',
      'list.empty': '还没有对话。',
      'list.events': '个事件',
      'list.download': '打包',
      'list.open': '打开',
      'list.live': '运行中',
      'list.truncated': '只列出了最近的对话。',
      'list.error': '无法读取对话列表。',
      'attachments.label': '同时打包图片和文件',
      'import.title': '解包对话',
      'import.description': '选择由另一台设备生成的 .dshpack.json 文件。它会在这里成为一段新对话，原对话不受影响。',
      'import.file': '对话包文件',
      'import.workspace': '导入到工作区',
      'import.mode': '导入方式',
      'import.mode.copy': '独立副本',
      'import.mode.branch': '作为来源的分支',
      'import.submit': '解包',
      'import.working': '正在解包…',
      'import.done': '已解包：',
      'import.noFile': '请先选择一个对话包文件。',
      'import.noWorkspace': '当前配置文件没有可导入的工作区。',
      'list.copyHint': '对话包会保存到工作区内的 conversation-packs/ 目录。',
    }

    const ENDPOINTS = {
      sessions: 'api/conversation.pack.sessions',
      download: 'api/conversation.pack.download',
      import: 'api/conversation.pack.import',
    }

    const CSS = `
.dscp-root{display:flex;flex-direction:column;gap:20px;padding:18px 24px 40px;max-width:880px;min-width:0;box-sizing:border-box}
.dscp-head h2{margin:0 0 6px;font-size:16px;font-weight:600;line-height:24px;color:var(--dsw-alias-label-primary)}
.dscp-head p{margin:0;font-size:13px;line-height:20px;color:var(--dsw-alias-label-secondary)}
.dscp-card{border:1px solid var(--dsw-alias-border-l1);border-radius:10px;background:var(--dsw-alias-bg-layer-1);overflow:hidden}
.dscp-cardHead{display:flex;align-items:center;justify-content:space-between;gap:12px;padding:10px 14px;border-bottom:1px solid var(--dsw-alias-border-l1)}
.dscp-cardTitle{font-size:13px;font-weight:600;color:var(--dsw-alias-label-primary)}
.dscp-cardBody{padding:12px 14px;display:flex;flex-direction:column;gap:10px}
.dscp-hint{margin:0;font-size:12px;line-height:18px;color:var(--dsw-alias-label-secondary)}
.dscp-field{display:grid;grid-template-columns:104px minmax(0,1fr);align-items:center;gap:10px}
.dscp-label{font-size:12px;line-height:18px;color:var(--dsw-alias-label-secondary)}
.dscp-row{display:flex;align-items:center;gap:12px;padding:10px 14px}
.dscp-row+.dscp-row{border-top:1px solid var(--dsw-alias-border-l1)}
.dscp-rowMain{display:flex;flex-direction:column;gap:2px;min-width:0;flex:1}
.dscp-rowTitle{font-size:13px;line-height:20px;color:var(--dsw-alias-label-primary);white-space:nowrap;overflow:hidden;text-overflow:ellipsis}
.dscp-rowMeta{font-size:12px;line-height:18px;color:var(--dsw-alias-label-secondary);white-space:nowrap;overflow:hidden;text-overflow:ellipsis}
.dscp-rowActions{display:flex;align-items:center;gap:8px;flex:none}
.dscp-btn{height:28px;padding:0 12px;border-radius:6px;border:1px solid var(--dsw-alias-border-l2);background:transparent;color:var(--dsw-alias-label-primary);font-family:inherit;font-size:12px;line-height:18px;cursor:pointer;text-decoration:none;display:inline-flex;align-items:center;justify-content:center;white-space:nowrap}
.dscp-btn:hover{background:color-mix(in srgb, var(--dsw-alias-label-primary) 6%, transparent)}
.dscp-btn:disabled{opacity:.5;cursor:default}
.dscp-btnPrimary{border-color:var(--dsw-alias-brand-primary);color:var(--dsw-alias-brand-primary)}
.dscp-select,.dscp-input{height:28px;border-radius:6px;border:1px solid var(--dsw-alias-border-l2);background:var(--dsw-alias-bg-base);color:var(--dsw-alias-label-primary);font-family:inherit;font-size:12px;padding:0 8px;min-width:0;max-width:100%}
.dscp-check{display:flex;align-items:center;gap:6px;font-size:12px;color:var(--dsw-alias-label-secondary)}
.dscp-empty{padding:16px 14px;font-size:12px;color:var(--dsw-alias-label-secondary)}
.dscp-notice{font-size:12px;line-height:18px}
.dscp-notice[data-kind=error]{color:var(--dsw-alias-state-error-primary)}
.dscp-notice[data-kind=done]{color:var(--dsw-alias-state-success-primary)}
.dscp-notice[data-kind=busy]{color:var(--dsw-alias-label-secondary)}
.dscp-sessions{max-height:420px;overflow:auto;--dsh-scrollbar-thumb:var(--dsw-alias-border-l2)}
`

    function endpoint(name, params) {
      const base = (typeof document !== 'undefined' && document.baseURI) || globalThis.location?.href
      const url = new URL(ENDPOINTS[name], base)
      if (params !== undefined) {
        for (const [key, value] of Object.entries(params)) {
          if (value !== undefined && value !== null && value !== '') url.searchParams.set(key, String(value))
        }
      }
      return url.toString()
    }

    async function readJson(response) {
      let text = ''
      try {
        text = await response.text()
      } catch {
        text = ''
      }
      let data = {}
      try {
        data = text.length > 0 ? JSON.parse(text) : {}
      } catch {
        data = {}
      }
      if (!response.ok) {
        const message = typeof data.error === 'string' && data.error.length > 0 ? data.error : `HTTP ${response.status}`
        throw new Error(message)
      }
      return data
    }

    function describeError(error) {
      return error instanceof Error ? error.message : String(error)
    }

    function formatTime(value) {
      if (!Number.isFinite(value)) return ''
      try {
        return new Date(value).toLocaleString()
      } catch {
        return ''
      }
    }

    function PackIcon() {
      return h(
        'svg',
        {
          viewBox: '0 0 16 16',
          width: 16,
          height: 16,
          fill: 'none',
          stroke: 'currentColor',
          strokeWidth: 1.3,
          strokeLinecap: 'round',
          strokeLinejoin: 'round',
          'aria-hidden': true,
        },
        h('path', { d: 'M2.4 4.6A1.1 1.1 0 0 1 3.5 3.5h2.8l1 1.3h5.2a1.1 1.1 0 0 1 1.1 1.1v6.5a1.1 1.1 0 0 1-1.1 1.1h-9a1.1 1.1 0 0 1-1.1-1.1z' }),
        h('path', { d: 'M8 6.9v3.4' }),
        h('path', { d: 'M6.6 8.3 8 9.7l1.4-1.4' }),
      )
    }

    return {
      inject: ['slots', 'locale'],
      apply(ctx) {
        const disposers = []
        try {
          disposers.push(ctx.locale.register(NS, 'en', EN))
          disposers.push(ctx.locale.register(NS, 'zh', ZH))
        } catch (error) {
          console.warn('[conversation-pack] client locale registration failed', error)
        }
        const t = ctx.locale.bind(NS)

        function useLocaleRevision() {
          return React.useSyncExternalStore(
            (listener) => ctx.locale.subscribe(listener),
            () => ctx.locale.getSnapshot().revision,
            () => 0,
          )
        }

        function PackPage(props) {
          useLocaleRevision()
          const [model, setModel] = React.useState({
            phase: 'loading',
            sessions: [],
            workspaces: [],
            error: '',
            truncated: false,
          })
          const [includeAttachments, setIncludeAttachments] = React.useState(true)
          const [workspacePath, setWorkspacePath] = React.useState('')
          const [mode, setMode] = React.useState('copy')
          const [file, setFile] = React.useState(null)
          const [busy, setBusy] = React.useState(false)
          const [notice, setNotice] = React.useState({ kind: 'idle', text: '', sessionId: '' })
          const inputRef = React.useRef(null)

          const load = React.useCallback(async () => {
            setModel((previous) => ({ ...previous, phase: 'loading', error: '' }))
            try {
              const data = await readJson(await fetch(endpoint('sessions'), { headers: { accept: 'application/json' } }))
              const sessions = Array.isArray(data.sessions) ? data.sessions : []
              const workspaces = Array.isArray(data.workspaces) ? data.workspaces : []
              setModel({ phase: 'ready', sessions, workspaces, error: '', truncated: data.truncated === true })
              setWorkspacePath((current) => (current.length > 0 && workspaces.some((w) => w.path === current) ? current : (workspaces[0]?.path ?? '')))
            } catch (error) {
              setModel({ phase: 'error', sessions: [], workspaces: [], error: describeError(error), truncated: false })
            }
          }, [])

          React.useEffect(() => {
            void load()
          }, [load])

          const openSession = (sessionId) => {
            try {
              if (typeof props?.close === 'function') props.close()
            } catch {
              // the shell owns the panel; failing to close must not block navigation
            }
            try {
              ctx.get('uiWorkspace')?.openSession(sessionId)
            } catch (error) {
              setNotice({ kind: 'error', text: describeError(error), sessionId: '' })
            }
          }

          const submitImport = async () => {
            if (busy) return
            if (file === null) {
              setNotice({ kind: 'error', text: t('import.noFile'), sessionId: '' })
              return
            }
            if (workspacePath.length === 0) {
              setNotice({ kind: 'error', text: t('import.noWorkspace'), sessionId: '' })
              return
            }
            setBusy(true)
            setNotice({ kind: 'busy', text: t('import.working'), sessionId: '' })
            try {
              const text = await file.text()
              const data = await readJson(
                await fetch(endpoint('import'), {
                  method: 'POST',
                  headers: { 'content-type': 'application/json' },
                  body: JSON.stringify({ pack: text, source: file.name, workspacePath, mode }),
                }),
              )
              const result = data && typeof data.result === 'object' && data.result !== null ? data.result : {}
              setNotice({
                kind: 'done',
                text: t('import.done') + (result.title || result.sessionId || ''),
                sessionId: typeof result.sessionId === 'string' ? result.sessionId : '',
              })
              setFile(null)
              if (inputRef.current !== null) inputRef.current.value = ''
              await load()
            } catch (error) {
              setNotice({ kind: 'error', text: describeError(error), sessionId: '' })
            } finally {
              setBusy(false)
            }
          }

          const sessions = model.sessions
          const workspaces = model.workspaces

          const rows = sessions.map((row) =>
            h(
              'div',
              { className: 'dscp-row', key: row.id },
              h(
                'div',
                { className: 'dscp-rowMain' },
                h('div', { className: 'dscp-rowTitle', title: row.title }, row.title),
                h(
                  'div',
                  { className: 'dscp-rowMeta' },
                  [
                    row.workspaceTitle || row.cwd || '',
                    formatTime(row.createdAt),
                    Number.isInteger(row.events) ? `${row.events} ${t('list.events')}` : '',
                    row.live === true ? t('list.live') : '',
                  ]
                    .filter((part) => part.length > 0)
                    .join(' · '),
                ),
              ),
              h(
                'div',
                { className: 'dscp-rowActions' },
                h(
                  'a',
                  {
                    className: 'dscp-btn',
                    href: endpoint('download', { sessionId: row.id, attachments: includeAttachments ? 'true' : 'false' }),
                    title: t('list.download'),
                  },
                  t('list.download'),
                ),
                h(
                  'button',
                  { type: 'button', className: 'dscp-btn', onClick: () => openSession(row.id) },
                  t('list.open'),
                ),
              ),
            ),
          )

          return h(
            'div',
            { className: 'dscp-root' },
            h('style', null, CSS),
            h(
              'header',
              { className: 'dscp-head' },
              h('h2', null, t('title')),
              h('p', null, t('description')),
            ),
            h(
              'section',
              { className: 'dscp-card' },
              h(
                'div',
                { className: 'dscp-cardHead' },
                h('span', { className: 'dscp-cardTitle' }, t('import.title')),
              ),
              h(
                'div',
                { className: 'dscp-cardBody' },
                h('p', { className: 'dscp-hint' }, t('import.description')),
                h(
                  'div',
                  { className: 'dscp-field' },
                  h('span', { className: 'dscp-label' }, t('import.file')),
                  h('input', {
                    ref: inputRef,
                    className: 'dscp-input',
                    type: 'file',
                    accept: '.json,.dshpack,application/json',
                    onChange: (event) => {
                      const selected = event.target.files && event.target.files[0] ? event.target.files[0] : null
                      setFile(selected)
                      setNotice({ kind: 'idle', text: '', sessionId: '' })
                    },
                  }),
                ),
                h(
                  'div',
                  { className: 'dscp-field' },
                  h('span', { className: 'dscp-label' }, t('import.workspace')),
                  h(
                    'select',
                    {
                      className: 'dscp-select',
                      value: workspacePath,
                      onChange: (event) => setWorkspacePath(event.target.value),
                    },
                    workspaces.length === 0
                      ? h('option', { value: '' }, t('import.noWorkspace'))
                      : workspaces.map((workspace) =>
                          h('option', { key: workspace.id, value: workspace.path }, `${workspace.title} — ${workspace.path}`),
                        ),
                  ),
                ),
                h(
                  'div',
                  { className: 'dscp-field' },
                  h('span', { className: 'dscp-label' }, t('import.mode')),
                  h(
                    'select',
                    { className: 'dscp-select', value: mode, onChange: (event) => setMode(event.target.value) },
                    h('option', { value: 'copy' }, t('import.mode.copy')),
                    h('option', { value: 'branch' }, t('import.mode.branch')),
                  ),
                ),
                h(
                  'div',
                  { className: 'dscp-field' },
                  h('span', { className: 'dscp-label' }, ''),
                  h(
                    'label',
                    { className: 'dscp-check' },
                    h('input', {
                      type: 'checkbox',
                      checked: includeAttachments,
                      onChange: (event) => setIncludeAttachments(event.target.checked),
                    }),
                    t('attachments.label'),
                  ),
                ),
                h(
                  'div',
                  { className: 'dscp-rowActions' },
                  h(
                    'button',
                    {
                      type: 'button',
                      className: 'dscp-btn dscp-btnPrimary',
                      disabled: busy || file === null || workspaces.length === 0,
                      onClick: () => void submitImport(),
                    },
                    busy ? t('import.working') : t('import.submit'),
                  ),
                  notice.sessionId.length > 0
                    ? h(
                        'button',
                        { type: 'button', className: 'dscp-btn', onClick: () => openSession(notice.sessionId) },
                        t('list.open'),
                      )
                    : null,
                ),
                notice.kind === 'idle'
                  ? null
                  : h('div', { className: 'dscp-notice', 'data-kind': notice.kind }, notice.text),
              ),
            ),
            h(
              'section',
              { className: 'dscp-card' },
              h(
                'div',
                { className: 'dscp-cardHead' },
                h('span', { className: 'dscp-cardTitle' }, t('list.title')),
                h(
                  'button',
                  { type: 'button', className: 'dscp-btn', onClick: () => void load() },
                  t('list.refresh'),
                ),
              ),
              model.phase === 'loading' && sessions.length === 0
                ? h('div', { className: 'dscp-empty' }, t('list.loading'))
                : null,
              model.phase === 'error'
                ? h('div', { className: 'dscp-notice dscp-empty', 'data-kind': 'error' }, `${t('list.error')} ${model.error}`)
                : null,
              model.phase !== 'error' && sessions.length === 0 && model.phase !== 'loading'
                ? h('div', { className: 'dscp-empty' }, t('list.empty'))
                : null,
              sessions.length > 0 ? h('div', { className: 'dscp-sessions' }, rows) : null,
              model.truncated ? h('div', { className: 'dscp-empty' }, t('list.truncated')) : null,
              h('p', { className: 'dscp-hint dscp-empty' }, t('list.copyHint')),
            ),
          )
        }

        ctx.slots.inject('settings.section', () =>
          ctx.slots.register(
            {
              name: 'settings.section',
              id: 'conversation-pack',
              order: 30,
              label: () => t('nav.label'),
              locale: NS,
            },
            PackPage,
          ),
        )
        ctx.slots.inject('settings.section.icon', () =>
          ctx.slots.register(
            {
              name: 'settings.section.icon',
              id: 'conversation-pack',
              order: 30,
              locale: NS,
            },
            PackIcon,
          ),
        )
      },
    }
  },
})
