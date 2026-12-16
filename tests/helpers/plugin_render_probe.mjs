/**
 * jsdom + 実 React による desktop/plugin.js のスモークレンダリング（任意実行）。
 *
 * ディスクプラグインは SDK がランタイム注入なので、import を実 React / SDK スタブに差し替えた
 * 一時モジュールを作り、jsdom 上で「フルページ（route）」と「ペイン（panes）」を同時に描画して
 * 共有ドキュメント／保存の調停・タブ・検索・Undo/Redo・自動保存・（CE_FAKE_SIZE 指定時は）狭幅の
 * 縦積みレイアウトを確認する。react / react-dom / jsdom が無い環境では exit code 3 で抜ける。
 *
 * 使い方: node plugin_render_probe.mjs <plugin.js>
 * 環境変数:
 *   CE_PNPM_DIR  react@…/react-dom@…/jsdom@… を含む pnpm ストアの node_modules/.pnpm
 *   CE_FAKE_SIZE "560x700" — clientWidth/clientHeight をこの値に固定（ペイン幅の狭いレイアウト検証）
 */
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { pathToFileURL } from 'node:url'

const pluginPath = process.argv[2]
const pnpmDir = process.env.CE_PNPM_DIR || ''
if (!pnpmDir || !fs.existsSync(pnpmDir)) {
  console.log(JSON.stringify({ skip: 'no pnpm store' }))
  process.exit(3)
}

function findPkg(prefix) {
  const names = fs.readdirSync(pnpmDir).filter((n) => n.startsWith(prefix + '@'))
  if (!names.length) return null
  const dir = path.join(pnpmDir, names[0], 'node_modules', prefix)
  return fs.existsSync(dir) ? dir : null
}

const reactDir = findPkg('react')
const reactDomDir = findPkg('react-dom')
const jsdomDir = findPkg('jsdom')
if (!reactDir || !reactDomDir || !jsdomDir) {
  console.log(JSON.stringify({ skip: 'react/react-dom/jsdom not found', reactDir, reactDomDir, jsdomDir }))
  process.exit(3)
}

/* ---- jsdom を先に立ち上げてグローバルへ ---- */
const jsdomMod = await import(pathToFileURL(path.join(jsdomDir, 'lib/api.js')).href)
const JSDOM = (jsdomMod.default || jsdomMod).JSDOM
const dom = new JSDOM(
  '<!doctype html><html><head></head><body><div id="root"></div><div id="pane-root"></div><div id="status-root"></div></body></html>',
  { url: 'http://localhost/' }
)
const win = dom.window
globalThis.window = win
globalThis.document = win.document
try {
  Object.defineProperty(globalThis, 'navigator', { value: win.navigator, configurable: true })
} catch (e) {
  /* Node の navigator は読み取り専用のことがある */
}
globalThis.HTMLElement = win.HTMLElement
globalThis.Element = win.Element
globalThis.Node = win.Node
globalThis.Event = win.Event
globalThis.KeyboardEvent = win.KeyboardEvent
globalThis.MouseEvent = win.MouseEvent
globalThis.getComputedStyle = win.getComputedStyle.bind(win)
globalThis.requestAnimationFrame = (cb) => setTimeout(() => cb(Date.now()), 0)
globalThis.cancelAnimationFrame = (id) => clearTimeout(id)
globalThis.IS_REACT_ACT_ENVIRONMENT = true
globalThis.ResizeObserver = class {
  constructor(cb) {
    this.cb = cb
  }
  observe(el) {
    this.cb([{ target: el }])
  }
  disconnect() {}
  unobserve() {}
}

const FAKE = (process.env.CE_FAKE_SIZE || '').split('x').map((v) => Number(v))
if (FAKE.length === 2 && FAKE[0] > 0 && FAKE[1] > 0) {
  Object.defineProperty(win.HTMLElement.prototype, 'clientWidth', { get: () => FAKE[0], configurable: true })
  Object.defineProperty(win.HTMLElement.prototype, 'clientHeight', { get: () => FAKE[1], configurable: true })
}

const React = await import(pathToFileURL(path.join(reactDir, 'index.js')).href)
const ReactDOMClient = await import(pathToFileURL(path.join(reactDomDir, 'client.js')).href)
const jsxRuntime = await import(pathToFileURL(path.join(reactDir, 'jsx-runtime.js')).href)
const jsx = jsxRuntime.jsx || (jsxRuntime.default && jsxRuntime.default.jsx)
const jsxs = jsxRuntime.jsxs || (jsxRuntime.default && jsxRuntime.default.jsxs)
const act = React.act || (React.default && React.default.act)
const createRoot = ReactDOMClient.createRoot || (ReactDOMClient.default && ReactDOMClient.default.createRoot)

const SelectCtx = React.createContext(null)

/* ---- SDK スタブ ---- */
const savedPayloads = []
let saveHold = null // Promise を入れると保存の応答がそれを待つ（保存中の編集を再現するため）
/* 疑似サーバの台本状態（revision 楽観ロック・履歴・外部変更のポーリング検証用） */
let serverRevision = 0
const serverLines = [
  { id: 'L0001', at: 2, text: '最初の行', dur: 4.16, locked: false },
  { id: 'L0002', at: 9, text: '二番目の行', dur: 3.12, pos: { x: 860, y: 110 }, size: 54, color: '#FFFFFF', locked: false },
]
const historyEntries = []
const projectCalls = []
const extraScripts = []
const newScriptCalls = []
const EXISTING_SCRIPTS = new Set(['taken'])
const QUERIES = {
  '/info': () => ({
    version: '0.2.0',
    editor_base: 'http://127.0.0.1:8770',
    media_base: 'http://192.0.2.10:8770',
    data_dir: '/data',
    projects_dir: '/data/projects',
    scratch_dir: '/data',
    reachable: true,
    autostart: true,
  }),
  '/projects': () => ({
    scripts: [
      { path: '/data/scripts/first-script.json', name: 'first-script.json', source_video: null, project_dir: null },
      {
        path: '/repo/scripts/kain30-script.json',
        name: 'kain30-script.json',
        source_video: '/mnt/other.mp4',
        project_dir: '/custom/second-proj',
      },
      ...extraScripts,
    ],
    media: [
      { path: '/mnt/v.mp4', name: 'Highlight - ケイン - 30_8_15 - Ranked Solo.mp4' },
      { path: '/mnt/other.mp4', name: 'other.mp4' },
    ],
    projects_dir: '/data/projects',
  }),
  '/audio_files': () => ({ files: [{ path: '/repo/music/a.mp3', name: 'a.mp3' }] }),
}
function fakeRest(pathname, opts = {}) {
  if (QUERIES[pathname]) return Promise.resolve(QUERIES[pathname]())
  if (pathname.startsWith('/revision')) {
    return Promise.resolve({ script_path: '/repo/scripts/kain30-script.json', revision: serverRevision, lines: serverLines.length, mtime: 0 })
  }
  if (pathname.startsWith('/history')) {
    return Promise.resolve({
      script_path: '/repo/scripts/kain30-script.json',
      revision: serverRevision,
      entries: historyEntries.slice().reverse().slice(0, 30),
    })
  }
  if (pathname.startsWith('/project')) {
    const spq = new URL('http://x' + pathname).searchParams
    projectCalls.push(Object.fromEntries(spq.entries()))
    const second = String(spq.get('script_path') || '').includes('kain30-script')
    return Promise.resolve({
      script_path: spq.get('script_path') || '/data/scripts/first-script.json',
      script: {
        meta: {
          voice: 'Ono_Anna',
          subtitle: { size: 46, color: '#FFFFFF' },
          audio: {
            voice_db: 0,
            game_volume: 0.3,
            ducking: true,
            bgm: { path: null, volume: 0.15, loop: true, fade_in: 1.5, fade_out: 1.5 },
          },
          ...(second ? { source_video: '/mnt/other.mp4', project_dir: '/custom/second-proj' } : {}),
        },
        lines: serverLines.map((l) => ({ ...l })),
      },
      revision: serverRevision,
      durations: [4.16, 3.12],
      peaks: [
        [0.2, 0.9, 0.4, 0.1, 0.8, 0.3, 0.6, 0.2],
        [0.5, 0.5, 0.2, 0.9, 0.9, 0.1, 0.3, 0.7],
      ],
      video: second
        ? { path: '/mnt/other.mp4', url: '/media?path=%2Fmnt%2Fother.mp4', width: 1280, height: 720, duration: 90.0 }
        : { path: '/mnt/v.mp4', url: '/media?path=%2Fmnt%2Fv.mp4', width: 1720, height: 720, duration: 225.6 },
      project_dir: second ? '/custom/second-proj' : '/data/projects/first-render',
      render_stale: false,
    })
  }
  if (pathname === '/new_script') {
    const b = (opts && opts.body) || {}
    newScriptCalls.push(b)
    const slug = String(b.name || '').trim().replace(/[^\p{L}\p{N}_.-]+/gu, '-').replace(/^-+|-+$/g, '')
    if (EXISTING_SCRIPTS.has(slug)) {
      const err = new Error('HTTP 409: exists')
      err.status = 409
      err.data = { ok: false, error: 'exists', script_path: `/data/scripts/${slug}-script.json`, hint: '同じ名前の台本が既にあります' }
      return Promise.reject(err)
    }
    const sp = `/data/scripts/${slug}-script.json`
    const proj = b.project_dir || `/data/projects/${slug}-render`
    EXISTING_SCRIPTS.add(slug)
    extraScripts.push({ path: sp, name: `${slug}-script.json`, source_video: b.source_video || null, project_dir: proj })
    return Promise.resolve({ ok: true, script_path: sp, project_dir: proj, source_video: b.source_video || '', revision: 0, lines: 0 })
  }
  if (pathname === '/save') {
    savedPayloads.push(opts.body)
    const body = opts.body
    const base = body.base_revision
    if (base !== null && base !== undefined && Number(base) !== serverRevision) {
      const conflict = {
        ok: false,
        error: 'revision_conflict',
        current_revision: serverRevision,
        base_revision: base,
        changed: [{ revision: serverRevision, by: 'tool:cutline_update_line', id: (serverLines[0] && serverLines[0].id) || 'L0001', fields: { text: { from: 'a', to: 'b' } } }],
        hint: '最新を読み直してから再実行してください',
      }
      const err = new Error('HTTP 409: ' + JSON.stringify(conflict))
      err.status = 409
      err.statusCode = 409
      err.data = conflict
      err.body = conflict
      return Promise.reject(err)
    }
    const respond = () => {
      serverRevision += 1
      serverLines.length = 0
      for (const l of body.lines) serverLines.push({ ...l })
      historyEntries.push({
        revision: serverRevision,
        base_revision: base,
        by: body.by || 'human',
        at: '2026-12-16T00:00:00Z',
        changes: [{ id: (body.lines[0] && body.lines[0].id) || 'L0001', index: 0, fields: { text: { from: null, to: body.lines[0] && body.lines[0].text } } }],
      })
      return { ok: true, saved: body.script_path, lines: body.lines.length, revision: serverRevision }
    }
    return saveHold ? saveHold.then(respond) : Promise.resolve(respond())
  }
  if (pathname === '/render') {
    return Promise.resolve({ job_id: 'abc123', out: '/data/projects/first-render/render.mp4', log: '/l' })
  }
  if (pathname.startsWith('/job/')) {
    return Promise.resolve({ job_id: 'abc123', status: 'ok', out: '/data/projects/first-render/render.mp4', elapsed: 1.2, tail: 'done' })
  }
  return Promise.reject(new Error('unexpected rest: ' + pathname))
}

/* host の記録用スタブ。openWorkspace は実物（sdk/open-workspace.ts）と同じく pane id
 * `plugin-workspace:<key>` のホスト所有ペインを登録・reveal し、返す disposer で close（登録解除 +
 * removeTreePane + onClose）する。ペインを閉じてもプラグインの他 contribution には触らない。 */
const PANE_ID = 'plugin-workspace:cutline'
const hostCalls = []
let paneVisible = false
let workspacePane = null
const openerRegs = []
let portalShellFlag = true
const hostStub = {
  navigate: (p) => hostCalls.push(['navigate', p]),
  isPortalShell: () => portalShellFlag,
  registerPanelOpener: (opener) => {
    openerRegs.push(opener)
    return () => {
      const i = openerRegs.indexOf(opener)
      if (i >= 0) openerRegs.splice(i, 1)
    }
  },
  revealPane: (id) => {
    hostCalls.push(['revealPane', id])
    if (id === PANE_ID) paneVisible = true
  },
  notify: (n) => hostCalls.push(['notify', n]),
  openWorkspace: (key, options) => {
    const paneId = 'plugin-workspace:' + key
    hostCalls.push(['openWorkspace', paneId, options.surface])
    const pane = { id: paneId, key, options, closed: false }
    const close = () => {
      if (pane.closed) return
      pane.closed = true
      hostCalls.push(['close', paneId])
      if (workspacePane === pane) {
        workspacePane = null
        paneVisible = false
      }
      if (typeof options.onClose === 'function') options.onClose()
    }
    pane.close = close
    workspacePane = pane
    paneVisible = true
    return close
  },
  paneVisibility: (id) => ({
    get: () => paneVisible,
    listen: () => () => {},
    __paneId: id,
  }),
}

const queryCache = new Map()
function useQuery(opts) {
  const key = JSON.stringify(opts.queryKey)
  const [state, setState] = React.useState(() => queryCache.get(key) || { data: undefined, error: undefined })
  const enabled = opts.enabled !== false
  React.useEffect(() => {
    if (!enabled) return undefined
    const cached = queryCache.get(key)
    if (cached) {
      // キャッシュ済み（例: 閉じたペインの再オープン）は同期的に返す。React Query と同じ挙動。
      setState((prev) => (prev.data === cached.data && prev.error === cached.error ? prev : cached))
      return undefined
    }
    let alive = true
    Promise.resolve()
      .then(() => opts.queryFn())
      .then((d) => {
        queryCache.set(key, { data: d })
        if (alive) setState({ data: d })
      })
      .catch((e) => {
        if (alive) setState({ data: undefined, error: e })
      })
    return () => {
      alive = false
    }
  }, [key, enabled])
  const hit = queryCache.get(key)
  const data = state.data !== undefined ? state.data : hit ? hit.data : undefined
  return { data, error: state.error, isLoading: data === undefined, isFetching: false }
}
function useMutation(opts) {
  return { mutateAsync: (v) => Promise.resolve(opts.mutationFn(v)) }
}
const sdkStub = {
  PALETTE_AREA: 'palette',
  PANES_AREA: 'panes',
  ROUTES_AREA: 'routes',
  SIDEBAR_NAV_AREA: 'sidebar.nav',
  STATUSBAR_AREAS: { left: 'statusBar.left', right: 'statusBar.right' },
  Button: (p) =>
    React.createElement('button', { type: 'button', disabled: p.disabled, title: p.title, onClick: p.onClick, className: p.className }, p.children),
  Input: (p) =>
    React.createElement('input', {
      type: p.type || 'text',
      value: p.value === undefined ? '' : p.value,
      onChange: p.onChange,
      placeholder: p.placeholder,
      title: p.title,
      step: p.step,
      min: p.min,
      max: p.max,
      className: p.className,
    }),
  Textarea: (p) =>
    React.createElement('textarea', { value: p.value === undefined ? '' : p.value, onChange: p.onChange, placeholder: p.placeholder, className: p.className }),
  Checkbox: (p) =>
    React.createElement('input', { type: 'checkbox', checked: Boolean(p.checked), onChange: (e) => p.onCheckedChange && p.onCheckedChange(e.target.checked), className: p.className }),
  Switch: (p) =>
    React.createElement('input', { type: 'checkbox', checked: Boolean(p.checked), onChange: (e) => p.onCheckedChange && p.onCheckedChange(e.target.checked), className: p.className }),
  Select: (p) =>
    React.createElement(
      SelectCtx.Provider,
      { value: p.onValueChange },
      React.createElement('div', { className: 'stub-select', 'data-value': p.value }, p.children)
    ),
  SelectTrigger: (p) => React.createElement('div', { className: p.className }, p.children),
  SelectValue: () => React.createElement('span', null, ''),
  SelectContent: (p) => React.createElement('div', null, p.children),
  SelectItem: (p) => {
    const cb = React.useContext(SelectCtx)
    return React.createElement(
      'div',
      { 'data-value': p.value, className: 'stub-option', onClick: () => cb && cb(p.value) },
      p.children
    )
  },
  GlyphSpinner: () => React.createElement('span', null, '…'),
  host: hostStub,
  haptic: () => {},
  cn: (...a) => a.filter(Boolean).join(' '),
  useQuery,
  useMutation,
  useValue: (atom) => (atom && typeof atom.get === 'function' ? atom.get() : undefined),
}
globalThis.__ceSdkStub = sdkStub
globalThis.__ceReact = React.default || React
globalThis.__ceJsx = { jsx, jsxs }

/* ---- plugin.js をスタブ import に差し替えて読み込む ---- */
const src = fs.readFileSync(pluginPath, 'utf8')
const transformed = src
  .replace(/^import\s*\{([^}]*)\}\s*from\s*'@hermes\/plugin-sdk'/m, (_m, names) => `const { ${names.replace(/\s+as\s+/g, ': ')} } = globalThis.__ceSdkStub`)
  .replace(/^import\s*\{([^}]*)\}\s*from\s*'react'/m, (_m, names) => `const { ${names.replace(/\s+as\s+/g, ': ')} } = globalThis.__ceReact`)
  .replace(/^import\s*\{([^}]*)\}\s*from\s*'react\/jsx-runtime'/m, (_m, names) => `const { ${names.replace(/\s+as\s+/g, ': ')} } = globalThis.__ceJsx`)
  .replace(/^export default/m, 'const __defaultExport =')
const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ce-render-'))
const tmpPlugin = path.join(dir, 'plugin.mjs')
fs.writeFileSync(tmpPlugin, transformed + '\nexport { __defaultExport as default }\n', 'utf8')
const plugin = (await import(pathToFileURL(tmpPlugin).href)).default

/* ---- 登録 ---- */
const contributions = []
const disposers = []
globalThis.__ceTimers = []
const ctx = {
  rest: fakeRest,
  register: (c) => {
    contributions.push(c)
    return () => {}
  },
  registerMany: (cs) => {
    contributions.push(...cs)
    return () => {}
  },
  onDispose: (fn) => disposers.push(fn),
  setTimeout: (fn, ms) => {
    const id = setTimeout(fn, ms)
    const cancel = () => clearTimeout(id)
    globalThis.__ceTimers.push(cancel)
    return cancel
  },
  addEventListener: (target, type, listener) => {
    target.addEventListener(type, listener)
    return () => target.removeEventListener(type, listener)
  },
  storage: (() => {
    const store = new Map()
    globalThis.__cePluginStorage = store
    return {
      get: (k, fallback) => (store.has(k) ? store.get(k) : fallback),
      set: (k, v) => {
        store.set(k, v)
      },
      remove: (k) => {
        store.delete(k)
      },
    }
  })(),
  os: {},
  pet: {},
  i18n: { t: (k) => k },
  files: {},
}
plugin.register(ctx)

const byArea = {}
for (const c of contributions) (byArea[c.area] = byArea[c.area] || []).push(c)
// ペインは panes contribution ではなく host.openWorkspace で登録する（プラグイン無効化を避けるため）
assert.deepEqual(Object.keys(byArea).sort(), ['palette', 'routes', 'sidebar.nav', 'statusBar.right'], 'areas: ' + JSON.stringify(Object.keys(byArea)))
const page = byArea.routes[0]
const nav = byArea['sidebar.nav'][0]
const palettes = byArea.palette
const palette = palettes[0]
const paneCmd = palettes.find((c) => /右パネル/.test(c.data.label))
const statusItem = byArea['statusBar.right'][0]
assert.equal(page.data.path, '/cutline')
assert.equal(nav.data.path, '/cutline')
assert.ok(nav.data.label && nav.data.codicon)
assert.equal(typeof palette.data.run, 'function')
assert.equal(palettes.length, 2, 'route command + right-panel command')
assert.ok(paneCmd && typeof paneCmd.data.run === 'function', 'palette command: Cutline を右パネルで開く')
assert.equal(palette.data.id, 'cutline.open')
assert.equal(paneCmd.data.id, 'cutline.openPane')
assert.equal(statusItem.id, 'status')
assert.equal(typeof statusItem.render, 'function')
assert.equal(nav.data.label, 'Cutline')
assert.ok(palette.data.label.includes('Cutline'))

/* ---- 右パネルのペイン: host.openWorkspace('cutline', {surface:'tool-panel'}) で登録し、起動時に自動で開く ---- */
assert.ok(workspacePane, 'openWorkspace called at register (auto-open on boot)')
assert.equal(workspacePane.id, PANE_ID, 'host-owned pane id plugin-workspace:cutline')
assert.equal(workspacePane.options.surface, 'tool-panel', 'opens in the right-hand tool panel beside Overview')
assert.equal(workspacePane.options.title, 'Cutline')
assert.equal(workspacePane.options.minWidth, '16rem', 'does not widen the shared right column')
assert.equal(workspacePane.options.uncloseable, undefined, 'closable: the tab shows its ✕')
assert.equal(typeof workspacePane.options.render, 'function')
assert.deepEqual(hostCalls, [
  ['openWorkspace', PANE_ID, 'tool-panel'],
  ['revealPane', 'portal-overview'],
], 'boot opens the pane silently and leaves Overview in front: ' + JSON.stringify(hostCalls))
paneVisible = false // Overview が前面（Cutline はタブとして存在、非アクティブ）
hostCalls.length = 0
// 常設の + メニュー opener（閉じても消えない行）
assert.equal(openerRegs.length, 1, 'persistent + menu opener registered at boot')
assert.equal(openerRegs[0].id, 'cutline:pane-opener')
assert.equal(openerRegs[0].paneId, PANE_ID)
assert.equal(openerRegs[0].title, 'Cutline')
assert.equal(openerRegs[0].codicon, 'film')
assert.equal(typeof openerRegs[0].open, 'function')

/* ---- 描画（フルページとペインを同時にマウント） ---- */
const errors = []
const origError = console.error
console.error = (...args) => {
  errors.push(args.map(String).join(' '))
}
const rootEl = document.getElementById('root')
const paneEl = document.getElementById('pane-root')
const rootA = createRoot(rootEl)
const rootB = createRoot(paneEl)
const paneRenderFirst = workspacePane.options.render
await act(async () => {
  rootA.render(page.render())
  rootB.render(paneRenderFirst())
})
const flush = async (ms) => {
  await act(async () => {
    await new Promise((r) => setTimeout(r, ms))
  })
}
const textIn = (el) => el.textContent
const loadedIn = (el) => /読み込み完了|共有中の内容を表示中/.test(textIn(el))
for (let i = 0; i < 12; i++) {
  await flush(20)
  if (loadedIn(rootEl) && loadedIn(paneEl)) break
}

const qa = (sel) => rootEl.querySelectorAll(sel)
const qb = (sel) => paneEl.querySelectorAll(sel)
const buttonIn = (el, label) => Array.from(el.querySelectorAll('button')).find((b) => b.textContent === label)
const numberInputIn = (el, step) => Array.from(el.querySelectorAll('input')).find((i) => i.type === 'number' && i.step === step)
const nativeValueSetter = Object.getOwnPropertyDescriptor(win.HTMLInputElement.prototype, 'value').set
const setInput = async (input, value) => {
  await act(async () => {
    nativeValueSetter.call(input, value)
    input.dispatchEvent(new win.Event('input', { bubbles: true }))
  })
}
const nativeTextSetter = Object.getOwnPropertyDescriptor(win.HTMLTextAreaElement.prototype, 'value').set
const setTextarea = async (el, value) => {
  await act(async () => {
    nativeTextSetter.call(el, value)
    el.dispatchEvent(new win.Event('input', { bubbles: true }))
  })
}
const tagTextOf = (el) => {
  // revision バッジ（.ce-rev）を除いた保存状態タグ
  const t = Array.from(el.querySelectorAll('.ce-tag')).find((n) => !n.classList.contains('ce-rev'))
  return t ? t.textContent : ''
}
const saveStateOf = (el) => {
  const t = tagTextOf(el)
  return t === '保存済み' ? 'saved' : t === '保存中…' ? 'saving' : t === '未保存' || t === '保存失敗' ? 'dirty' : t
}
const pointer = async (el, type) => {
  await act(async () => {
    el.dispatchEvent(new win.MouseEvent(type, { bubbles: true, button: 0 }))
  })
}
const click = async (el) => {
  await act(async () => {
    el.dispatchEvent(new win.MouseEvent('click', { bubbles: true }))
  })
}

assert.ok(textIn(rootEl).includes('Cutline'), 'page title')
assert.ok(loadedIn(rootEl), 'page loaded: ' + textIn(rootEl).slice(0, 200))
assert.ok(loadedIn(paneEl), 'pane loaded from the shared doc: ' + textIn(paneEl).slice(0, 200))
assert.equal(qa('.ce-clip').length, 2, 'page: two clips')
assert.equal(qb('.ce-clip').length, 2, 'pane: two clips (same doc)')
assert.ok(qa('.ce-wave path').length >= 2, 'page waveforms')
assert.ok(qb('.ce-wave path').length >= 2, 'pane waveforms')
assert.ok(textIn(rootEl).includes('字幕 / TTS'), 'track heads')
assert.ok(textIn(rootEl).includes('保存済み'), 'saved state tag')

/* ステータスバー項目: クリックで開いているタブを前面へ（未登録なら openWorkspace で開く） */
const statusEl = document.getElementById('status-root')
const rootS = createRoot(statusEl)
await act(async () => {
  rootS.render(statusItem.render())
})
const barBtn = statusEl.querySelector('button.ce-statusbar')
assert.ok(barBtn, 'status bar button rendered')
assert.ok(barBtn.textContent.includes('Cutline'), 'status bar label')
assert.equal(barBtn.getAttribute('aria-pressed'), 'false', 'not fronted yet')
hostCalls.length = 0
await click(barBtn)
assert.deepEqual(hostCalls, [['revealPane', PANE_ID]], 'status bar click fronts the existing pane: ' + JSON.stringify(hostCalls))
hostCalls.length = 0
paneCmd.data.run()
assert.deepEqual(hostCalls, [['revealPane', PANE_ID]], 'palette command fronts the existing pane: ' + JSON.stringify(hostCalls))
assert.equal(hostCalls.some((c) => c[0] === 'openWorkspace'), false, 'no duplicate registration while the pane is open')
paneVisible = false

if (FAKE.length === 2 && FAKE[0] > 0) {
  const isUltra = FAKE[0] < 520
  /* ---- 狭い幅（ペイン 560px 想定）: 縦積みレイアウト ---- */
  assert.ok(rootEl.querySelector('.ce-header').className.includes('is-narrow'), 'narrow header class')
  assert.ok(rootEl.querySelector('.ce-top').className.includes('is-narrow'), 'narrow stacked top')
  assert.equal(rootEl.querySelector('.ce-top').style.height, '', 'narrow top has no fixed height')
  assert.equal(rootEl.querySelector('.ce-hsplit'), null, 'outer h-splitter hidden in narrow mode')
  assert.ok(rootEl.querySelector('.ce-vsplit'), 'preview/inspector splitter is reused as a horizontal boundary')
  const insp = rootEl.querySelector('.ce-inspector')
  assert.ok(insp && insp.className.includes('is-stack'), 'inspector is stacked below the preview')
  assert.equal(insp.style.height, isUltra ? '154px' : '210px', 'inspector height (ultra: 22% of 700 / narrow: 30% of 700)')
  if (isUltra) {
    assert.ok(rootEl.querySelector('.ce-root').className.includes('is-ultra'), 'ultra root class')
    assert.ok(rootEl.querySelector('.ce-header').className.includes('is-ultra'), 'ultra header class')
    assert.ok(rootEl.querySelector('.ce-work').className.includes('is-ultra'), 'ultra work class')
    assert.equal(rootEl.querySelector('.ce-zoombox').textContent, '×4.0', 'ultra opens at 4x zoom so clips are not slivers')
    const cssText = document.head.querySelector('style').textContent
    assert.ok(cssText.includes('.ce-header.is-ultra .ce-path{display:none}'), 'ultra hides the path input')
    assert.ok(cssText.includes('.ce-root.is-ultra .ce-fields .ce-grid3{grid-template-columns:repeat(2,minmax(0,1fr))}'), 'ultra drops the field grid to 2 columns')
    assert.ok(cssText.includes('.ce-root.is-ultra .ce-audiobox .ce-grid2{grid-template-columns:minmax(0,1fr)}'), 'ultra stacks audio sliders')
    // クリップは 4 倍ズームで幅が確保される（4.16s * basePx * 4 >= 8px @320px）
    const c0 = rootEl.querySelectorAll('.ce-clip')[0]
    assert.ok(parseFloat(c0.style.width) >= 8, 'clip width at ultra zoom: ' + c0.style.width)
  } else {
    assert.equal(rootEl.querySelector('.ce-root').className.includes('is-ultra'), false, 'narrow (>=520px) is not ultra')
    assert.equal(rootEl.querySelector('.ce-zoombox').textContent, '×1.0')
  }
  assert.ok(rootEl.querySelector('.ce-timeline .ce-tlscroll'), 'timeline stays at the bottom')
  assert.equal(qa('.ce-clip').length, 2)
  await pointer(qa('.ce-clip')[0], 'pointerdown')
  await pointer(qa('.ce-clip')[0], 'pointerup')
  assert.ok(textIn(rootEl).includes('行 1'), 'selection works in narrow layout')
  console.error = origError
  const badN = errors.filter((e) => !/not wrapped in act|Warning: An update to|Not implemented: HTMLMediaElement/.test(e))
  if (badN.length) {
    console.log(JSON.stringify({ ok: false, errors: badN.slice(0, 5), mode: 'narrow' }))
    process.exit(1)
  }
  console.log(JSON.stringify({ ok: true, mode: isUltra ? 'ultra' : 'narrow', width: FAKE[0], clips: qa('.ce-clip').length }))
  process.exit(0)
}

/* ---- ワイド: 選択はインスタンスごと、ドキュメントは共有 ---- */
await pointer(qa('.ce-clip')[0], 'pointerdown')
await pointer(qa('.ce-clip')[0], 'pointerup')
assert.ok(textIn(rootEl).includes('行 1'), 'page selects line 1')
assert.equal(qa('.ce-clip.is-sel').length, 1)
assert.equal(qb('.ce-clip.is-sel').length, 0, 'selection stays local to the instance')

/* ページ側で −0.1秒 → ペイン側の入力欄にも同じ値が出る（共有ドキュメント） */
await click(buttonIn(rootEl, '−0.1秒'))
assert.equal(numberInputIn(rootEl, '0.05').value, '1.90', 'page at = 1.90')
assert.ok(qb('.ce-clip')[0].title.includes('1.90s'), 'pane clip reflects the shared edit: ' + qb('.ce-clip')[0].title)
assert.ok(textIn(rootEl).includes('未保存') || textIn(rootEl).includes('保存中'), 'dirty indicator on page')
assert.ok(textIn(paneEl).includes('未保存') || textIn(paneEl).includes('保存中'), 'dirty indicator on pane')

/* キーは操作中のインスタンスだけが扱う（window に 2 つのリスナーがいても二重に動かない） */
await act(async () => {
  win.dispatchEvent(new win.KeyboardEvent('keydown', { key: 'z', code: 'KeyZ', ctrlKey: true, bubbles: true, cancelable: true }))
})
assert.equal(numberInputIn(rootEl, '0.05').value, '2.00', 'Ctrl+Z in page undoes once')
assert.ok(qb('.ce-clip')[0].title.includes('2.00s'), 'pane follows the undo')

/* ペイン側をクリック → 以降のキーはペインが扱う */
await pointer(qb('.ce-clip')[0], 'pointerdown')
await pointer(qb('.ce-clip')[0], 'pointerup')
await act(async () => {
  win.dispatchEvent(new win.KeyboardEvent('keydown', { key: 'z', code: 'KeyZ', ctrlKey: true, shiftKey: true, bubbles: true, cancelable: true }))
})
assert.equal(numberInputIn(rootEl, '0.05').value, '1.90', 'Shift+Ctrl+Z after clicking pane redoes once (page shows it)')
assert.ok(qb('.ce-clip')[0].title.includes('1.90s'), 'pane clip follows the redo')

/* 入力中は編集キーを奪わない */
const ta = rootEl.querySelector('textarea')
await act(async () => {
  ta.dispatchEvent(new win.KeyboardEvent('keydown', { key: 'z', code: 'KeyZ', ctrlKey: true, bubbles: true, cancelable: true }))
})
assert.equal(numberInputIn(rootEl, '0.05').value, '1.90')

/* 自動保存は 1 本のタイマー・1 回だけ（2 インスタンスがいても保存は 1 回） */
assert.equal(savedPayloads.length, 0, 'no save yet before the debounce fires')
await flush(1400)
assert.equal(savedPayloads.length, 1, 'exactly one save for the shared doc, got ' + savedPayloads.length)
let pl = savedPayloads[0]
assert.equal(pl.script_path, '/data/scripts/first-script.json')
// 汎用の初期選択: 最新台本（先頭）+ projects_dir 由来の作業ディレクトリ + 最新動画。前回選択の再利用は plugin_probe で検証
assert.equal(pl.lines[0].at, 1.9)
assert.equal(pl.lines[1].pos.x, 860)
assert.equal(pl.lines[1].pos.y, 110)
assert.equal(pl.lines[1].size, 54)
assert.ok(pl.meta.audio, 'meta.audio preserved')
assert.ok(textIn(rootEl).includes('保存済み'), 'saved state after autosave')
assert.ok(textIn(paneEl).includes('保存済み'), 'pane shows saved state too')
assert.ok(textIn(rootEl).includes('再レンダーが必要'), 'stale badge after saving')

/* 音声タブ: スライダー → 自動保存（共有 doc の meta.audio） */
await click(buttonIn(rootEl, '音声'))
assert.ok(textIn(rootEl).includes('音声ミックス / BGM'), 'audio tab renders the mix panel')
const ranges = rootEl.querySelectorAll('input.ce-range')
assert.ok(ranges.length >= 3, 'voice/game/bgm sliders: ' + ranges.length)
await setInput(ranges[0], '6')
assert.ok(textIn(rootEl).includes('+6.0 dB'), 'voice_db label updates')
await flush(1400)
assert.equal(savedPayloads.length, 2, 'autosave after slider change')
pl = savedPayloads[savedPayloads.length - 1]
assert.equal(pl.meta.audio.voice_db, 6, 'voice_db saved into meta.audio')

/* 行一覧タブ: 検索で絞り込み */
await click(buttonIn(rootEl, '行一覧'))
assert.equal(qa('.ce-linerow').length, 2, 'list tab shows all rows')
const search = rootEl.querySelector('input.ce-search')
assert.ok(search, 'search box')
await setInput(search, '二番目')
assert.equal(qa('.ce-linerow').length, 1, 'search filters rows')
await click(qa('.ce-linerow')[0])
assert.ok(textIn(rootEl).includes('行 2'), 'row click selects line 2')

/* ペイン側は自前の選択・タブ状態を持つ（ページの選択変更に引きずられない） */
assert.equal(qb('.ce-clip.is-sel').length, 1, 'pane selection from the earlier click is still its own')

/* Ctrl+S は操作中インスタンス（ペイン）から 1 回だけ保存される */
await pointer(qb('.ce-clip')[0], 'pointerdown')
await pointer(qb('.ce-clip')[0], 'pointerup')
assert.ok(numberInputIn(paneEl, '0.05'), 'pane inspector shows the selected clip after its own click')
assert.ok(textIn(paneEl).includes('行 1'), 'pane selected line 1')
await setInput(numberInputIn(paneEl, '0.05'), '3')
const before = savedPayloads.length
await act(async () => {
  win.dispatchEvent(new win.KeyboardEvent('keydown', { key: 's', code: 'KeyS', ctrlKey: true, bubbles: true, cancelable: true }))
})
await flush(40)
assert.equal(savedPayloads.length, before + 1, 'Ctrl+S saves once')
assert.equal(savedPayloads[savedPayloads.length - 1].lines[0].at, 3)
assert.ok(qa('.ce-clip')[0].title.includes('3.00s'), 'page reflects the pane edit (list tab is open)')
assert.ok(qb('.ce-clip')[0].title.includes('3.00s'), 'pane clip shows 3.00s')

/* 保存中に編集が入っても取りこぼさない（古いスナップショットの成功で dirty を消さない） */
assert.ok(numberInputIn(paneEl, '0.05'), 'pane still has a selection for the slow-save check')
let releaseSave = null
saveHold = new Promise((r) => {
  releaseSave = r
})
const nBefore = savedPayloads.length
await setInput(numberInputIn(paneEl, '0.05'), '4')
await act(async () => {
  win.dispatchEvent(new win.KeyboardEvent('keydown', { key: 's', code: 'KeyS', ctrlKey: true, bubbles: true, cancelable: true }))
})
await flush(30)
assert.equal(savedPayloads.length, nBefore + 1, 'manual save started')
assert.equal(savedPayloads[nBefore].lines[0].at, 4, 'first request carries the doc at = 4')
// 応答を待つ間に 4 → 5 へ編集
await setInput(numberInputIn(paneEl, '0.05'), '5')
assert.ok(textIn(rootEl).includes('保存中'), 'saving indicator while the request is in flight: ' + textIn(rootEl).slice(0, 160))
releaseSave()
saveHold = null
await flush(80)
assert.equal(saveStateOf(rootEl), 'dirty', 'stale completion keeps dirty (page): ' + textIn(rootEl).slice(0, 200))
assert.ok(textIn(paneEl).includes('保存中の変更を続けて保存します'), 'status explains the follow-up save: ' + textIn(paneEl).slice(0, 240))
assert.ok(textIn(rootEl).includes('未保存'), 'page shows 未保存, not 保存済み')
await flush(1500)
assert.equal(savedPayloads.length, nBefore + 2, 'follow-up autosave ran exactly once')
assert.equal(savedPayloads[savedPayloads.length - 1].lines[0].at, 5, 'follow-up save sent the latest doc (at = 5)')
assert.ok(textIn(rootEl).includes('保存済み'), 'saved after the follow-up')
assert.equal(numberInputIn(paneEl, '0.05').value, '5.00')

/* ---- ✕ で閉じてもプラグインは生きている。閉じたペインは ⌘K/ステータスバーの再オープンで戻る ---- */
const clipsBeforeClose = qb('.ce-clip').length
hostCalls.length = 0
const closePane = workspacePane.close
await act(async () => {
  closePane() // ✕ / 右クリック Close / ⌘W → ホストの close が走る
})
assert.equal(workspacePane, null, 'pane unregistered on close')
assert.equal(paneVisible, false)
assert.deepEqual(hostCalls, [['close', PANE_ID]], 'close tears down only the pane: ' + JSON.stringify(hostCalls))
assert.equal(globalThis.__cePluginStorage.get('paneClosed'), true, 'storage remembers the user closed the pane (no auto-open on next boot)')
// プラグインの登録は残る（プラグイン無効化ではない）
assert.equal(contributions.length, 5, 'route + nav + 2 palette + status bar still registered')
assert.equal(byArea.routes.length, 1)
assert.equal(byArea.palette.length, 2)
assert.equal(byArea['statusBar.right'].length, 1)
assert.ok(nav.data.label === 'Cutline')
// ステータスバー: 閉じた状態は非表示
await act(async () => {
  rootS.render(statusItem.render())
})
assert.equal(statusEl.querySelector('button.ce-statusbar').getAttribute('aria-pressed'), 'false', 'closed: status bar reads not visible')
// ペインのアンマウント後も共有ストアの編集は残る（ここでは保存済みなので追加保存は走らない）
const savesBeforeClose = savedPayloads.length
await act(async () => {
  rootB.unmount()
})
assert.equal(savedPayloads.length, savesBeforeClose, 'closing an already-saved doc does not save again')

// ⌘K「Cutline を右パネルで開く」: 閉じたペインを openWorkspace で再登録して開く
hostCalls.length = 0
paneCmd.data.run()
assert.deepEqual(hostCalls, [['openWorkspace', PANE_ID, 'tool-panel']], 'palette command re-registers the closed pane: ' + JSON.stringify(hostCalls))
assert.ok(workspacePane, 'pane registered again (same host-owned id)')
const rootC = createRoot(paneEl)
await act(async () => {
  rootC.render(workspacePane.options.render())
})
for (let i = 0; i < 12; i++) {
  await flush(20)
  if (loadedIn(paneEl)) break
}
assert.equal(loadedIn(paneEl), true, 'reopened pane loads: TAIL=' + textIn(paneEl).slice(-260))
assert.equal(paneEl.querySelectorAll('.ce-clip').length, clipsBeforeClose, 'clips are back')
assert.ok(paneEl.textContent.includes('共有中の内容を表示中') || paneEl.textContent.includes('読み込み完了'), 'reopened pane shows the shared doc')
assert.ok(paneEl.querySelectorAll('.ce-clip')[0].title.includes('5.00s'), 'edit made before closing survived the reopen: ' + paneEl.querySelectorAll('.ce-clip')[0].title)
// 閉じた状態を記録している（paneClosed）→ 次回起動では自動オープンしない
assert.equal(globalThis.__cePluginStorage.has('paneClosed'), false, 'reopening clears the closed flag')

/* ---- 未保存のままペインを閉じても落とさない（アンマウント時のフォールバック保存） ---- */
await pointer(paneEl.querySelectorAll('.ce-clip')[0], 'pointerdown')
await pointer(paneEl.querySelectorAll('.ce-clip')[0], 'pointerup')
const paneInput = numberInputIn(paneEl, '0.05')
assert.ok(paneInput, 'reopened pane has a selection for the dirty-close check')
await setInput(paneInput, '6')
assert.ok(textIn(paneEl).includes('未保存') || textIn(paneEl).includes('保存中'), 'dirty before closing')
const savesBeforeDirtyClose = savedPayloads.length
await act(async () => {
  workspacePane.close()
})
// 実機ではホストがペインをツリーから外して React がアンマウントする
await act(async () => {
  rootC.unmount()
})
await flush(60)
assert.equal(savedPayloads.length, savesBeforeDirtyClose + 1, 'closing with unsaved edits flushes one save')
assert.equal(savedPayloads[savedPayloads.length - 1].lines[0].at, 6, 'the flush saved the latest edit (at = 6)')
assert.equal(globalThis.__cePluginStorage.get('paneClosed'), true, 'closed again: flag set')
// ステータスバー「Cutline」: 閉じた状態からクリックで開く（openWorkspace 再登録）
await act(async () => {
  rootS.render(statusItem.render())
})
assert.equal(statusEl.querySelector('button.ce-statusbar').getAttribute('aria-pressed'), 'false', 'closed: status bar not visible')
hostCalls.length = 0
await click(statusEl.querySelector('button.ce-statusbar'))
assert.deepEqual(hostCalls, [['openWorkspace', PANE_ID, 'tool-panel']], 'status bar click re-opens the closed pane: ' + JSON.stringify(hostCalls))
assert.ok(workspacePane, 'pane registered by the status bar click')
const rootD = createRoot(paneEl)
await act(async () => {
  rootD.render(workspacePane.options.render())
})
for (let i = 0; i < 12; i++) {
  await flush(20)
  if (loadedIn(paneEl)) break
}
assert.ok(paneEl.querySelectorAll('.ce-clip')[0].title.includes('6.00s'), 'edit made right before closing survived: ' + paneEl.querySelectorAll('.ce-clip')[0].title)
await act(async () => {
  rootD.unmount()
})

/* ---- 外部変更（AI/他者）のポーリング反映と、未保存ローカル編集の保護 ---- */
await act(async () => {
  rootA.render(page.render())
})
for (let i = 0; i < 12; i++) {
  await flush(20)
  if (loadedIn(rootEl)) break
}
const clipEls = () => Array.from(rootEl.querySelectorAll('.ce-clip'))
assert.deepEqual(clipEls().map((c) => c.title.split('\n')[1]), ['最初の行', '二番目の行'], 'initial server lines shown')
const videoBefore = rootEl.querySelector('video')
await click(buttonIn(rootEl, '字幕')) // 字幕タブに戻す（前半のテストで行一覧タブのままだった）
// 選択を line 0 に合わせておく（外部更新後も選択が保たれること）
await pointer(clipEls()[0], 'pointerdown')
await pointer(clipEls()[0], 'pointerup')
assert.equal(rootEl.querySelector('textarea').value, '最初の行')
// 外部（ツール）の更新: サーバの revision を進め、line 0 を書き換える（ローカルは dirty でない）
serverRevision += 1
const extRev = serverRevision
serverLines[0] = { ...serverLines[0], text: 'サーバ側で更新' }
await flush(1700) // ポーリング（REV_POLL_MS=1500）で検知 → 未 dirty なので自動再読込
assert.equal(clipEls()[0].title.split('\n')[1], 'サーバ側で更新', 'auto-reloaded the externally updated line')
assert.ok(textIn(rootEl).includes('外部の更新を反映しました（rev ' + extRev + '）'), 'status mentions external reload: ' + textIn(rootEl).slice(-120))
assert.equal(rootEl.querySelector('video'), videoBefore, 'video element is NOT remounted by an external reload (playback keeps going)')
assert.equal(rootEl.querySelector('textarea').value, 'サーバ側で更新', 'selection (line 0 by id) preserved after external reload')
assert.ok(textIn(rootEl).includes('rev ' + extRev), 'revision badge shows the new revision')

// 未保存のローカル編集がある状態で外部更新 → 黙って上書きせずバナーを出す（編集は残る）
await setTextarea(rootEl.querySelector('textarea'), 'ローカル編集中')
assert.ok(textIn(rootEl).includes('未保存'), 'local edit is dirty')
serverRevision += 1
serverLines[1] = { ...serverLines[1], text: 'AIが二番目を更新' }
await flush(1700) // 自動保存(1000ms)が先に走って 409 → バナー（save_conflict）。ポーリングも外部変更を検知
assert.ok(rootEl.querySelector('.ce-extbar'), 'banner shown when external change meets unsaved local edits')
assert.ok(textIn(rootEl.querySelector('.ce-extbar')).includes('rev ' + serverRevision) || textIn(rootEl.querySelector('.ce-extbar')).includes('外部'), 'banner explains the external update')
assert.equal(rootEl.querySelector('textarea').value, 'ローカル編集中', 'local edit is still shown (not overwritten)')
// マージして保存 → ローカル行（line 0）とリモート行（line 1）の両方が残り、保存が通る
const mergeBtn = buttonIn(rootEl, 'マージして保存')
assert.ok(mergeBtn, 'merge button in banner')
await click(mergeBtn)
await flush(1500)
assert.equal(rootEl.querySelector('.ce-extbar'), null, 'banner cleared after merge+save')
const lastSaved = savedPayloads[savedPayloads.length - 1]
assert.equal(lastSaved.lines[0].text, 'ローカル編集中', 'merge kept the local edit: ' + JSON.stringify(lastSaved.lines.map((l) => l.text)))
assert.equal(lastSaved.lines[1].text, 'AIが二番目を更新', 'merge took the remote edit for untouched lines')
assert.equal(lastSaved.base_revision, serverRevision - 1, 'merge save used the remote base revision')
assert.equal(lastSaved.by, 'human')
assert.ok(textIn(rootEl).includes('保存済み') || textIn(rootEl).includes('マージしました'), 'saved after merge: ' + textIn(rootEl).slice(-160))
assert.ok(rootEl.querySelector('.ce-clip').title.split('\n')[1] === 'ローカル編集中')

// 再読込（自分の変更を破棄）: バナーから再読込を選ぶとサーバ内容になる
await setTextarea(rootEl.querySelector('textarea'), '破棄される編集')
serverRevision += 1
serverLines[1] = { ...serverLines[1], text: '再読込後のサーバ内容' }
await flush(1700)
assert.ok(rootEl.querySelector('.ce-extbar'), 'banner shown again')
const reloadBtn = buttonIn(rootEl, '再読込（自分の変更を破棄）')
assert.ok(reloadBtn, 'reload button in banner')
await click(reloadBtn)
await flush(60)
assert.equal(rootEl.querySelector('.ce-extbar'), null, 'banner cleared after reload')
// 選択は line 0 のまま（id で引き継ぐ）で、サーバ内容に置き換わっている
const titles = clipEls().map((c) => c.title.split('\n')[1])
assert.equal(titles[0], 'ローカル編集中', 'server had the merged local text; reload shows it')
assert.equal(titles[1], '再読込後のサーバ内容', 'reload replaced doc with the server version')
assert.equal(rootEl.querySelector('textarea').value, 'ローカル編集中', 'selection by id kept after reload (line 0)')

// 履歴タブ: 直近の変更履歴（誰が・どの revision で）を表示
await click(buttonIn(rootEl, '履歴'))
await flush(80)
assert.ok(rootEl.querySelector('.ce-histrow'), 'history tab lists entries')
const histRowText = Array.from(rootEl.querySelectorAll('.ce-histrow')).map((e) => e.textContent).join(' | ')
assert.ok(histRowText.includes('human') || histRowText.includes('tool:'), 'history shows the editor (by): ' + histRowText.slice(0, 140))
assert.ok(/rev \d+/.test(histRowText), 'history shows revisions: ' + histRowText.slice(0, 140))
assert.ok(textIn(rootEl).includes('現在の revision: ' + serverRevision), 'history tab shows current revision')
/* ---- 常設 opener: 開いているときは前面化、✕ で閉じた後でも + メニューから開き直せる ---- */
hostCalls.length = 0
openerRegs[0].open()
assert.deepEqual(hostCalls, [['revealPane', PANE_ID]], 'opener fronts the registered pane (no duplicate registration): ' + JSON.stringify(hostCalls))
hostCalls.length = 0
workspacePane.close()
assert.equal(workspacePane, null, 'pane closed')
hostCalls.length = 0
openerRegs[0].open()
assert.deepEqual(hostCalls, [['openWorkspace', PANE_ID, 'tool-panel']], 'opener re-opens the closed pane: ' + JSON.stringify(hostCalls))
assert.ok(workspacePane, 'pane registered again via the persistent opener')
assert.equal(globalThis.__cePluginStorage.has('paneClosed'), false, 'explicit re-open clears the closed flag')

/* ---- 台本切替: meta.source_video / meta.project_dir に動画・作業ディレクトリが追随する ---- */
{
  const scriptSel = rootEl.querySelector('.ce-header .stub-select')
  assert.ok(scriptSel, 'script select present')
  assert.equal(scriptSel.getAttribute('data-value'), '/data/scripts/first-script.json')
  const opt = Array.from(rootEl.querySelectorAll('.ce-header .stub-option')).find(
    (el) => el.getAttribute('data-value') === '/repo/scripts/kain30-script.json'
  )
  assert.ok(opt, 'second script option present')
  projectCalls.length = 0
  await click(opt)
  for (let i = 0; i < 20; i++) {
    await flush(20)
    if (projectCalls.length) break
  }
  const pc = projectCalls[0] || {}
  assert.equal(pc.script_path, '/repo/scripts/kain30-script.json', 'project request uses selected script: ' + JSON.stringify(pc))
  assert.equal(pc.source_video, '/mnt/other.mp4', 'meta.source_video picked as video: ' + JSON.stringify(pc))
  assert.equal(pc.project_dir, '/custom/second-proj', 'meta.project_dir picked as project dir: ' + JSON.stringify(pc))
  const stored = globalThis.__cePluginStorage.get('lastProject')
  assert.ok(stored && typeof stored === 'object', 'lastProject stored: ' + JSON.stringify(stored))
  assert.equal(stored.script_path, '/repo/scripts/kain30-script.json')
  assert.equal(stored.source_video, '/mnt/other.mp4')
  assert.equal(stored.project_dir, '/custom/second-proj')
  for (let i = 0; i < 20; i++) {
    await flush(20)
    if (rootEl.querySelector('video') && String(rootEl.querySelector('video').src || '').includes('/mnt/other.mp4') && loadedIn(rootEl)) break
  }
  const vAfter = rootEl.querySelector('video')
  assert.ok(String(vAfter.src || '').includes(`http://192.0.2.10:8770/media?path=%2Fmnt%2Fother.mp4`), 'video element follows meta.source_video: ' + vAfter.src)
  // 元に戻す（後続のチェックに影響させない）
  const optBack = Array.from(rootEl.querySelectorAll('.ce-header .stub-option')).find(
    (el) => el.getAttribute('data-value') === '/data/scripts/first-script.json'
  )
  if (optBack) {
    await click(optBack)
    for (let i = 0; i < 10; i++) await flush(20)
  }
}

/* ---- 台本プルダウン: ＋ 新規台本を作成… → 名前入力 → 新台本が選択される ---- */
{
  const scriptSelectEl = () => rootEl.querySelector('.ce-header .stub-select')
  const videoSelectEl = () =>
    Array.from(rootEl.querySelectorAll('.ce-header .stub-select')).find((el) => String(el.getAttribute('data-value') || '').endsWith('.mp4'))
  const scriptOption = (v) =>
    Array.from(rootEl.querySelectorAll('.ce-header .stub-option')).find((el) => el.getAttribute('data-value') === v)
  const modal = () => rootEl.querySelector('.ce-modal')
  const modalBtn = (label) =>
    modal() ? Array.from(modal().querySelectorAll('button')).find((b) => b.textContent.includes(label)) : null
  const beforeVideo = String(videoSelectEl().getAttribute('data-value') || '')

  assert.equal(scriptSelectEl().getAttribute('data-value'), '/data/scripts/first-script.json')
  const newOpt = scriptOption('__new__')
  assert.ok(newOpt, 'sentinel option ＋ 新規台本を作成… present')
  assert.ok(newOpt.textContent.includes('＋ 新規台本を作成…'))

  // 選択→モーダル。選択自体は変わらない。キャンセルで元のまま
  await click(newOpt)
  assert.ok(modal(), 'modal opens on sentinel selection')
  assert.equal(scriptSelectEl().getAttribute('data-value'), '/data/scripts/first-script.json', 'selection unchanged while modal open')
  await click(modalBtn('キャンセル'))
  assert.equal(modal(), null, 'cancel closes modal')
  assert.equal(newScriptCalls.length, 0, 'cancel sends no request')
  assert.equal(scriptSelectEl().getAttribute('data-value'), '/data/scripts/first-script.json')

  // 空名はクライアント検証でエラー・送信しない
  await click(scriptOption('__new__'))
  await setInput(modal().querySelector('.ce-modal-inp'), '   ')
  await click(modalBtn('作成'))
  assert.ok(modal() && modal().textContent.includes('台本名を入力してください'), 'empty name validation shown')
  assert.equal(newScriptCalls.length, 0, 'empty name not sent')

  // 409 exists は理由を表示してモーダル維持（選択も変わらない）
  await setInput(modal().querySelector('.ce-modal-inp'), 'taken')
  assert.ok(modal().textContent.includes('taken-script.json'), 'file name preview shown')
  await click(modalBtn('作成'))
  for (let i = 0; i < 10; i++) await flush(20)
  assert.equal(newScriptCalls.length, 1, 'exists request sent once')
  assert.deepEqual(newScriptCalls[0], {
    name: 'taken',
    source_video: beforeVideo,
    project_dir: '/data/projects/taken-render',
  }, 'POST body: name + current video + defaultProjectDir: ' + JSON.stringify(newScriptCalls[0]))
  assert.ok(modal() && modal().textContent.includes('同じ名前の台本が既にあります'), 'exists error shown: ' + (modal() ? modal().textContent : 'no modal'))
  assert.equal(scriptSelectEl().getAttribute('data-value'), '/data/scripts/first-script.json', 'selection unchanged after conflict')

  // 正常作成: 一覧再取得後に新台本が選択され、動画は現在のものを引き継ぐ・作業ディレクトリは defaultProjectDir
  await setInput(modal().querySelector('.ce-modal-inp'), 'new demo')
  projectCalls.length = 0
  await click(modalBtn('作成'))
  for (let i = 0; i < 20; i++) {
    await flush(20)
    if (scriptSelectEl().getAttribute('data-value') === '/data/scripts/new-demo-script.json') break
  }
  assert.equal(modal(), null, 'modal closes on success')
  assert.equal(newScriptCalls.length, 2)
  assert.deepEqual(newScriptCalls[1], {
    name: 'new demo',
    source_video: beforeVideo,
    project_dir: '/data/projects/new-demo-render',
  }, 'POST body for new script: ' + JSON.stringify(newScriptCalls[1]))
  assert.equal(scriptSelectEl().getAttribute('data-value'), '/data/scripts/new-demo-script.json', 'new script selected after reload')
  assert.ok(scriptOption('/data/scripts/new-demo-script.json'), 'new script appears in the refreshed dropdown')
  const pdirInp = Array.from(rootEl.querySelectorAll('input')).find((i) => i.placeholder === '作業ディレクトリ')
  assert.equal(pdirInp.value, '/data/projects/new-demo-render', 'project_dir follows defaultProjectDir for new script')
  for (let i = 0; i < 20; i++) {
    await flush(20)
    if (projectCalls.some((c) => c.script_path === '/data/scripts/new-demo-script.json')) break
  }
  const pcNew = projectCalls.find((c) => c.script_path === '/data/scripts/new-demo-script.json') || {}
  assert.equal(pcNew.project_dir, '/data/projects/new-demo-render', 'project request uses new project_dir: ' + JSON.stringify(pcNew))
  assert.equal(pcNew.source_video, beforeVideo, 'project request keeps current video: ' + JSON.stringify(pcNew))
  const storedNew = globalThis.__cePluginStorage.get('lastProject') || {}
  assert.equal(storedNew.script_path, '/data/scripts/new-demo-script.json')
  assert.equal(storedNew.project_dir, '/data/projects/new-demo-render')
  assert.equal(storedNew.source_video, beforeVideo)
}

const finalClips = clipEls().length
await act(async () => {
  rootA.unmount()
})
for (const cancel of globalThis.__ceTimers.splice(0)) cancel()

console.error = origError
const bad = errors.filter((e) => !/not wrapped in act|Warning: An update to|Not implemented: HTMLMediaElement/.test(e))
if (bad.length) {
  console.log(JSON.stringify({ ok: false, errors: bad.slice(0, 5) }))
  process.exit(1)
}
for (const d of disposers) d()
console.log(JSON.stringify({ ok: true, mode: 'wide', clips: finalClips, saves: savedPayloads.length }))
process.exit(0)
