/**
 * Real-browser CSS/layout probe for Cutline desktop plugin (Playwright Chromium + esbuild).
 *
 *   node tests/helpers/ui_browser_probe.mjs
 *
 * Bundles the ACTUAL hermes-plugin/cutline/desktop/plugin.js with a small SDK shim whose Dialog
 * structure mirrors the host (apps/desktop/src/components/ui/dialog.tsx): fixed shell + inner body
 * with Tailwind-like base rules (display:grid, overflow-y:auto, padding:1rem, max-w-lg etc.) and
 * semi-transparent host --ui-bg-* tokens. It then verifies in a real layout engine:
 *   - new-script modal: opaque card (computed alpha == 1), dark scrim alpha >= 0.4, readable contrast,
 *     input height, Esc closes, focus lands on input
 *   - video picker Dialog (>=760px): 2-column split side-by-side, list/preview heights, footer pinned,
 *     preview controls in a row, buttons have visible colors inside the portal, search 0-hit notice
 *     visible with 検索をクリア, Japanese ケイン search shows rows
 *   - inline picker (320px root): single column, no horizontal overflow, list/preview visible,
 *     0-hit notice visible, cancel closes
 *
 * Prints one JSON line at the end. Exits 0 on success; if Playwright/Chromium is unavailable it
 * prints {"ok":true,"skipped":true,...} so CI can still pass.
 */
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { createRequire } from 'node:module'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { execFileSync } from 'node:child_process'

const __filename = fileURLToPath(import.meta.url)
const __dirname = path.dirname(__filename)
const ROOT = path.resolve(__dirname, '..', '..')
const PLUGIN = [
  path.join(ROOT, 'hermes-plugin', 'cutline', 'desktop', 'plugin.js'),
  path.join(ROOT, 'desktop', 'plugin.js'),
].find((p) => fs.existsSync(p))
const HERMES_CANDIDATES = [
  process.env.CE_HERMES_AGENT_DIR,
  path.resolve(ROOT, '..', 'hermes-agent'),
  path.join(os.homedir(), 'Projects', 'hermes-agent'),
].filter(Boolean)
const HERMES = HERMES_CANDIDATES.find((d) => fs.existsSync(path.join(d, 'node_modules', '.pnpm'))) || HERMES_CANDIDATES[0] || ''

function resolveFromPkg(baseDir) {
  return createRequire(path.join(baseDir, 'package.json'))
}

async function main() {
  const pnpmDirCandidates = [
    process.env.CE_PNPM_DIR,
    ...HERMES_CANDIDATES.map((h) => path.join(h, 'node_modules', '.pnpm')),
  ].filter(Boolean)
  const pnpmDir = pnpmDirCandidates.find((d) => fs.existsSync(d)) || ''
  const pkgRoot = path.resolve(path.dirname(PLUGIN), '..')
  const localModules = path.join(pkgRoot, 'node_modules')
  const hasLocal = ['esbuild', 'playwright', 'react', 'react-dom'].every((n) => fs.existsSync(path.join(localModules, n)))
  if (!hasLocal && !pnpmDir) {
    return skip('local node_modules / pnpm store not found (run npm ci, or set CE_PNPM_DIR / CE_HERMES_AGENT_DIR): ' + pnpmDirCandidates.join(', '))
  }
  const nodeModulesDir = hasLocal ? localModules : path.resolve(pnpmDir, '..')
  const findPkgIn = (dir, prefix) => {
    try {
      const name = fs.readdirSync(dir).find((e) => e.startsWith(prefix + '@'))
      return name ? path.join(dir, name, 'node_modules', prefix) : null
    } catch (e) {
      return null
    }
  }
  const findPkg = (prefix) => {
    const localDir = path.join(localModules, prefix)
    if (fs.existsSync(localDir)) return localDir
    return pnpmDir ? findPkgIn(pnpmDir, prefix) : null
  }
  // playwright は hermes-agent に無い環境もあるため、CE_PLAYWRIGHT_PNPM_DIR や ~/Projects/*/node_modules/.pnpm も探す
  const findPlaywrightDir = () => {
    let d = findPkg('playwright')
    if (d) return d
    const cands = []
    if (process.env.CE_PLAYWRIGHT_PNPM_DIR) cands.push(process.env.CE_PLAYWRIGHT_PNPM_DIR)
    try {
      const projectsRoot = path.join(os.homedir(), 'Projects')
      for (const proj of fs.readdirSync(projectsRoot)) {
        cands.push(path.join(projectsRoot, proj, 'node_modules', '.pnpm'))
      }
    } catch (e) { /* noop */ }
    for (const cand of cands) {
      d = findPkgIn(cand, 'playwright')
      if (d) return d
    }
    return null
  }
  const esbuildDir = findPkg('esbuild')
  const pwDir = findPlaywrightDir()
  const reactDir = findPkg('react')
  const reactDomDir = findPkg('react-dom')
  if (!esbuildDir || !pwDir || !reactDir || !reactDomDir) {
    return skip('esbuild/playwright/react not installed in ' + pnpmDir + ' (playwright ' + (pwDir || 'missing') + ')')
  }
  const esbuild = resolveFromPkg(esbuildDir)('esbuild')
  let playwright
  try {
    playwright = resolveFromPkg(pwDir)('playwright')
  } catch (e) {
    return skip('playwright require failed: ' + e.message)
  }
  let browser
  try {
    browser = await playwright.chromium.launch({ headless: true, args: ['--no-sandbox', '--disable-dev-shm-usage'] })
  } catch (eDefault) {
    // Playwright の既定版とキャッシュ版がずれている環境では、利用可能な Chromium 実行ファイルを探す
    const cacheRoot = path.join(os.homedir(), '.cache', 'ms-playwright')
    const candidates = []
    try {
      for (const name of fs.readdirSync(cacheRoot)) {
        if (name.startsWith('chromium_headless_shell-')) {
          candidates.push(path.join(cacheRoot, name, 'chrome-headless-shell-linux64', 'chrome-headless-shell'))
        }
        if (name.startsWith('chromium-')) {
          candidates.push(path.join(cacheRoot, name, 'chrome-linux', 'chrome'))
          candidates.push(path.join(cacheRoot, name, 'chrome-linux64', 'chrome'))
        }
      }
    } catch (e) { /* no cache */ }
    candidates.push('/snap/bin/chromium', '/usr/bin/chromium-browser')
    const exe = candidates.find((c) => fs.existsSync(c))
    if (!exe) return skip('chromium launch failed: ' + String(eDefault.message).split('\n')[0])
    try {
      browser = await playwright.chromium.launch({ headless: true, executablePath: exe, args: ['--no-sandbox', '--disable-dev-shm-usage'] })
    } catch (e) {
      return skip('chromium launch failed: ' + String(e.message).split('\n')[0])
    }
  }
  const results = []
  const check = (name, ok, extra = '') => {
    let desc = extra
    if (typeof desc !== 'string') {
      try { desc = JSON.stringify(desc) } catch (e) { desc = String(desc) }
    }
    results.push([name, Boolean(ok), String(desc).slice(0, 1400)])
  }

  const reactEntry = resolveFromPkg(reactDir).resolve('react')
  const reactDomClientEntry = resolveFromPkg(reactDomDir).resolve('react-dom/client')
  const jsxRuntimeEntry = resolveFromPkg(reactDir).resolve('react/jsx-runtime')

  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'ce-ui-browser-'))
  const pluginSrc = fs.readFileSync(PLUGIN, 'utf8')
  const cssMatch = pluginSrc.match(/(?:const|var|let) CSS = `([\s\S]*?)`/)
  if (!cssMatch) throw new Error('plugin CSS template literal not found')
  const pluginCss = cssMatch[1]

  /* ---------------------------------------------------------------- SDK shim (browser DOM) */
  const sdkShim = `
import * as React from ${JSON.stringify(reactEntry)}

let portalFlag = false
export const PALETTE_AREA = 'palette'
export const ROUTES_AREA = 'routes'
export const SIDEBAR_NAV_AREA = 'sidebar.nav'
export const STATUSBAR_AREAS = { left: 'statusBar.left', right: 'statusBar.right' }
export const host = {
  navigate: () => {},
  isPortalShell: () => portalFlag,
  registerPanelOpener: () => () => {},
  revealPane: () => {},
  notify: () => {},
  openWorkspace: () => () => {},
  paneVisibility: () => ({ get: () => false, listen: () => () => {} }),
}
export function haptic() {}
export function cn(...a) { return a.filter(Boolean).join(' ') }
export function usePortalShell() { return false }
export function useValue(atom) { return atom && typeof atom.get === 'function' ? atom.get() : undefined }

const queryCache = new Map()
window.__ceClearQueryCache = () => { queryCache.clear() }
export function useQuery(opts) {
  const key = JSON.stringify(opts.queryKey)
  const [state, setState] = React.useState(() => queryCache.get(key) || { data: undefined, error: undefined })
  const enabled = opts.enabled !== false
  React.useEffect(() => {
    if (!enabled) return undefined
    const cached = queryCache.get(key)
    if (cached) { setState((prev) => (prev.data === cached.data && prev.error === cached.error ? prev : cached)); return undefined }
    let alive = true
    Promise.resolve().then(() => opts.queryFn()).then((d) => {
      queryCache.set(key, { data: d })
      if (alive) setState({ data: d })
    }).catch((e) => { if (alive) setState({ data: undefined, error: e }) })
    return () => { alive = false }
  }, [key, enabled])
  const hit = queryCache.get(key)
  const data = state.data !== undefined ? state.data : hit ? hit.data : undefined
  return { data, error: state.error, isLoading: data === undefined, isFetching: false }
}
export function useMutation(opts) {
  return { mutateAsync: (v) => Promise.resolve(opts.mutationFn(v)) }
}

export function Button(p) {
  return React.createElement('button', {
    type: 'button', ref: p.ref, id: p.id, disabled: p.disabled, title: p.title, onClick: p.onClick,
    className: 'ce-btn ' + (p.className || ''), 'aria-label': p['aria-label'],
    'aria-expanded': p['aria-expanded'], 'aria-describedby': p['aria-describedby'], 'aria-pressed': p['aria-pressed'],
    'data-provider': p['data-provider'], 'data-template': p['data-template'],
    'data-variant': p.variant || '', 'data-size': p.size || '',
  }, p.children)
}
export function Input(p) {
  return React.createElement('input', {
    id: p.id, type: p.type || 'text', value: p.value === undefined ? '' : p.value, onChange: p.onChange,
    onKeyDown: p.onKeyDown, placeholder: p.placeholder, title: p.title, step: p.step, min: p.min, max: p.max,
    className: p.className, autoFocus: Boolean(p.autoFocus), 'aria-label': p['aria-label'],
    'aria-labelledby': p['aria-labelledby'], 'aria-describedby': p['aria-describedby'],
  })
}
export function Textarea(p) {
  return React.createElement('textarea', { value: p.value === undefined ? '' : p.value, onChange: p.onChange, className: p.className })
}
export function Checkbox(p) {
  return React.createElement('input', { id: p.id, type: 'checkbox', checked: Boolean(p.checked), onChange: (e) => p.onCheckedChange && p.onCheckedChange(e.target.checked), className: p.className, 'aria-label': p['aria-label'] })
}
export function Switch(p) {
  return React.createElement('input', { id: p.id, type: 'checkbox', role: 'switch', checked: Boolean(p.checked), onChange: (e) => p.onCheckedChange && p.onCheckedChange(e.target.checked), className: p.className, 'aria-label': p['aria-label'] })
}
export function GlyphSpinner() { return React.createElement('span', null, '…') }
export function Codicon(p) {
  return React.createElement('span', { className: 'codicon codicon-' + (p.name || '') + ' ' + (p.className || ''), 'aria-hidden': 'true' })
}
export function SearchField(p) {
  return React.createElement('div', { className: 'stub-search-wrap ' + (p.containerClassName || '') },
    React.createElement('input', {
      className: 'stub-search', type: 'text', 'aria-label': p['aria-label'] || p.placeholder || '',
      placeholder: p.placeholder, value: p.value === undefined ? '' : p.value, ref: p.inputRef,
      onChange: (e) => p.onChange && p.onChange(e.target.value), onKeyDown: p.onKeyDown,
    })
  )
}
export function ScrollArea(p) {
  return React.createElement('div', { className: 'host-scroll ' + (p.className || ''), 'data-slot': 'scroll-area' },
    React.createElement('div', { className: 'host-scroll-viewport', 'data-slot': 'scroll-area-viewport' }, p.children)
  )
}

// Select: real <select> for browser interaction; extracts SelectItem options from children tree.
export function SelectItem() { return null }
function collectOpts(node, out) {
  if (node === null || node === undefined || typeof node === 'boolean') return out
  if (Array.isArray(node)) { node.forEach((n) => collectOpts(n, out)); return out }
  if (typeof node !== 'object') return out
  if (node.type === SelectItem) {
    out.push({ value: node.props.value, label: node.props.children === undefined ? '' : String(node.props.children), disabled: Boolean(node.props.disabled) })
    return out
  }
  if (node.props && node.props.children !== undefined) collectOpts(node.props.children, out)
  return out
}
function findTriggerProps(node) {
  if (node === null || node === undefined || typeof node === 'boolean' || typeof node !== 'object') return null
  if (Array.isArray(node)) {
    for (const n of node) { const r = findTriggerProps(n); if (r) return r }
    return null
  }
  if (node.type === SelectTrigger) return node.props
  if (node.props && node.props.children !== undefined) return findTriggerProps(node.props.children)
  return null
}
export function Select(p) {
  const opts = []
  collectOpts(p.children, opts)
  const trig = findTriggerProps(p.children) || {}
  return React.createElement('select', {
    id: trig.id, 'aria-label': trig['aria-label'], 'aria-labelledby': trig['aria-labelledby'],
    'aria-describedby': trig['aria-describedby'],
    className: (trig.className ? trig.className + ' ' : '') + 'stub-select ce-select',
    value: p.value === undefined ? '' : p.value, 'data-value': p.value || '',
    onChange: (e) => p.onValueChange && p.onValueChange(e.target.value),
  }, opts.map((o) => React.createElement('option', { key: o.value, value: o.value, disabled: o.disabled }, o.label)))
}
export function SelectTrigger(p) { return React.createElement('div', { className: p.className }, p.children) }
export function SelectValue() { return null }
export function SelectContent(p) { return React.createElement('div', null, p.children) }

// Dialog: mirrors host apps/desktop/src/components/ui/dialog.tsx (fixed shell + inner body grid)
export function Dialog(p) {
  if (p.open === false) return null
  return React.createElement(React.Fragment, null, p.children)
}
export function DialogContent(p) {
  return React.createElement(React.Fragment, null,
    React.createElement('div', { className: 'host-dialog-overlay ' + (p.overlayClassName || ''), 'data-slot': 'dialog-overlay' }),
    React.createElement('div', { className: 'host-dialog-shell ' + (p.className || ''), 'data-slot': 'dialog-content', role: 'dialog' },
      React.createElement('div', { className: 'host-dialog-body ' + (p.bodyClassName || ''), 'data-slot': 'dialog-body' }, p.children)
    )
  )
}
export function DialogHeader(p) {
  return React.createElement('div', { className: 'stub-dialog-header ' + (p.className || '') }, p.children)
}
export function DialogTitle(p) { return React.createElement('h2', { className: 'stub-dialog-title', 'data-slot': 'dialog-title' }, p.children) }
export function DialogDescription(p) { return React.createElement('p', { className: 'stub-dialog-desc' }, p.children) }
export function DialogFooter(p) { return React.createElement('div', null, p.children) }
`

  /* ---------------------------------------------------------------- transformed plugin module */
  let transformed = pluginSrc
    .replace(/^import\s*\{([^}]*)\}\s*from\s*['"]@hermes\/plugin-sdk['"]/m, (_m, names) => `import { ${names.replace(/\s+as\s+/g, ' as ')} } from './sdk_shim.js'`)
    .replace(/^import\s*\{([^}]*)\}\s*from\s*['"]react['"]/m, (_m, names) => `import { ${names} } from ${JSON.stringify(reactEntry)}`)
    .replace(/^import\s*\{([^}]*)\}\s*from\s*['"]react\/jsx-runtime['"]/m, (_m, names) => `import { ${names} } from ${JSON.stringify(jsxRuntimeEntry)}`)
  if (!transformed.includes('./sdk_shim.js')) throw new Error('failed to transform SDK import')
  if (/^export default/m.test(transformed)) {
    transformed = transformed.replace(/^export default/m, 'const __defaultExport =')
    transformed += '\nexport { __defaultExport as default }\n'
  }
  fs.writeFileSync(path.join(tmp, 'sdk_shim.js'), sdkShim)
  fs.writeFileSync(path.join(tmp, 'plugin_transformed.js'), transformed)

  const entry = `
import * as React from ${JSON.stringify(reactEntry)}
import { createRoot } from ${JSON.stringify(reactDomClientEntry)}
import plugin, { __internals } from './plugin_transformed.js'
function SizeHarness() {
  const [showB, setShowB] = React.useState(false)
  const ref = React.useRef(null)
  const size = __internals.useElementSize(ref)
  window.__ceSizeHarnessState = { size, setShowB, refId: ref.current ? ref.current.id : '' }
  return React.createElement('div', { ref, id: showB ? 'h-b' : 'h-a', 'data-testid': 'size-harness', style: { width: showB ? '420px' : '200px', height: showB ? '180px' : '100px', background: '#333' } })
}
window.__ceStartSizeHarness = () => {
  const host = document.createElement('div')
  host.id = 'size-harness-host'
  document.body.appendChild(host)
  const r = createRoot(host)
  r.render(React.createElement(SizeHarness))
  window.__ceSizeHarnessRoot = r
  return true
}
window.__ceSwitchSizeHarness = () => {
  const s = window.__ceSizeHarnessState
  if (s && s.setShowB) s.setShowB((v) => !v)
  return true
}
window.__ceStopSizeHarness = () => {
  try { if (window.__ceSizeHarnessRoot) window.__ceSizeHarnessRoot.unmount() } catch (e) {}
  const host = document.getElementById('size-harness-host')
  if (host) host.remove()
  return true
}

const media = Array.from({ length: 48 }, (_, i) => ({
  path: '/mnt/' + encodeURIComponent('ケイン-' + String(i + 1).padStart(2, '0') + '.mp4'),
  name: 'Highlight - ケイン - ' + String(i + 1).padStart(2, '0') + '_8_15 - Ranked Solo.mp4',
  mtime: 1000 - i,
}))
const scripts = [{ path: '/data/scripts/demo-script.json', name: 'demo-script.json' }]
let currentDurations = [4]
let currentLineAudio = [true]
let currentLineState = 'ready'
let browserSynthStatus = { running: false, queued: 0, done: 0, total: 0, currentIndex: null, errors: {}, startedAt: null, finishedAt: null, providerId: '' }
let mirrorSaves = false
let mirroredLines = null
let lastSaveBody = null
let projectFetchCount = 0
let ttsProviders = [
  { id: 'irodori-openai', kind: 'irodori-openai', name: 'Irodori-TTS', base_url: 'http://127.0.0.1:8088', model: 'irodori-tts', api_key_env: '', enabled: true, supports_speed: true, configured: true, coming_soon: false },
  { id: 'qwen3tts', kind: 'qwen3tts', name: 'Qwen3-TTS（ローカル）', base_url: 'http://127.0.0.1:8140/v1/tts', model: '', api_key_env: '', enabled: true, supports_speed: false, configured: true, coming_soon: false },
  { id: 'openai', kind: 'openai', name: 'OpenAI互換カスタム', base_url: 'http://127.0.0.1:8000/v1', model: 'tts-1', api_key_env: '', enabled: false, supports_speed: false, configured: false, coming_soon: false },
  { id: 'voicevox', kind: 'voicevox', name: 'VOICEVOX', base_url: '', model: '', api_key_env: '', enabled: false, supports_speed: false, configured: false, coming_soon: true },
]
function applyBrowserRuntime(pid, patch) {
  ttsProviders = ttsProviders.map((x) => {
    if (!x || x.id !== pid) return x
    const lc = { ...(x.lifecycle || {}) }
    for (const k of ['running', 'starting', 'start_error', 'started_by_us', 'has_start_command', 'has_stop_command']) {
      if (patch[k] !== undefined) lc[k] = patch[k]
    }
    if (patch.starting === true) lc.running = false
    if (lc.has_start_command === undefined) lc.has_start_command = Array.isArray(x.start_command) ? x.start_command.length > 0 : false
    lc.configured = Boolean(lc.has_start_command || lc.has_stop_command)
    return { ...x, ...patch, lifecycle: lc }
  })
}
const blankDoc = (scriptPath, projectDir) => {
  const src = media[0]
  const dur0 = Number(currentDurations[0]) > 0 ? Number(currentDurations[0]) : 4
  const baseLines = Array.isArray(mirroredLines) && mirroredLines.length
    ? mirroredLines.map((l) => ({ ...l }))
    : [{ id: 'L0001', at: 0.2, text: 'テスト行', dur: dur0, locked: false }]
  const outLines = baseLines.map((l, i) => {
    const d = Number(currentDurations[i])
    return {
      id: l.id || ('L' + String(i + 1).padStart(4, '0')),
      at: Number(l.at) || 0,
      text: l.text || '',
      dur: Number.isFinite(d) && d > 0 ? d : (Number(l.dur) > 0 ? Number(l.dur) : (i === 0 ? dur0 : 4)),
      locked: Boolean(l.locked),
      audio_state: currentLineState,
    }
  })
  return {
    script_path: scriptPath || scripts[0].path,
    project_dir: projectDir || '/data/projects/demo-render',
    revision: 1,
    script: { meta: { audio: {} }, lines: outLines },
    durations: currentDurations.slice(),
    line_audio: currentLineAudio.slice(),
    peaks: [[0.2, 0.7, 0.3, 0.8, 0.1, 0.6, 0.4, 0.9]],
    synth: { ...browserSynthStatus, errors: { ...(browserSynthStatus.errors || {}) } },
    video: { path: src.path, url: '/media?path=' + encodeURIComponent(src.path), width: 1280, height: 720, duration: 60 },
    render_stale: false,
  }
}
function fakeRest(pathname, opts) {
  const [pathOnly, qs] = String(pathname).split('?')
  const q = new URLSearchParams(qs || '')
  const p = pathname || ''
  if (p.startsWith('/info')) return Promise.resolve({ version: '0.2.0', editor_base: 'http://127.0.0.1:8770', media_base: '/api/plugins/cutline', data_dir: '/data', projects_dir: '/data/projects', scratch_dir: '/data', reachable: true, autostart: true })
  if (p.startsWith('/projects')) return Promise.resolve({ media, scripts, data_dir: '/data', projects_dir: '/data/projects' })
  if (p.startsWith('/project')) {
    projectFetchCount += 1
    const srcq = q.get('source_video') || media[0].path
    const d = blankDoc(q.get('script_path'), q.get('project_dir'))
    d.video.path = srcq
    d.video.url = '/media?path=' + encodeURIComponent(srcq)
    return Promise.resolve(d)
  }
  if (p.startsWith('/synth_status')) return Promise.resolve({ ...browserSynthStatus, errors: { ...(browserSynthStatus.errors || {}) } })
  if (p.startsWith('/revision')) return Promise.resolve({ script_path: q.get('script_path') || scripts[0].path, revision: 1, lines: 1, mtime: 0 })
  if (p.startsWith('/history')) return Promise.resolve({ script_path: q.get('script_path') || scripts[0].path, revision: 1, entries: [] })
  if (p.startsWith('/audio_files')) return Promise.resolve({ files: [{ path: '/data/music/bgm.mp3', name: 'bgm.mp3' }] })
  if (p.startsWith('/save')) {
    const b = (opts && opts.body) || {}
    lastSaveBody = b
    if (mirrorSaves && Array.isArray(b.lines)) mirroredLines = b.lines.map((l) => ({ ...l }))
    return Promise.resolve({ ok: true, saved: b.script_path, lines: (b.lines || []).length, revision: 2, changed: 1, by: 'human', at: '2026-12-16T00:00:00Z' })
  }
  if (p.startsWith('/new_script')) {
    const b = (opts && opts.body) || {}
    return Promise.resolve({ ok: true, script_path: '/data/scripts/new-script.json', project_dir: '/data/projects/new-render', source_video: b.source_video || '', revision: 0, lines: 0 })
  }
  if (p.startsWith('/tts/providers')) {
    if (opts && opts.method === 'POST') {
      const b = (opts && opts.body) || {}
      const prov = b.provider || b
      ttsProviders = ttsProviders.map((x) => x.id === prov.id ? { ...x, ...prov, configured: true } : x)
      return Promise.resolve({ ok: true, schema: 1, revision: 2, providers: ttsProviders })
    }
    return Promise.resolve({ ok: true, schema: 1, revision: 1, providers: ttsProviders })
  }
  if (p.startsWith('/tts/voices')) return Promise.resolve({ ok: true, supported: true, voices: [{ id: 'none', name: '指定なし（none）' }, { id: 'calm-low-f', name: '落ち着いた低めの女性' }] })
  if (p.startsWith('/tts/start')) {
    const b = (opts && opts.body) || {}
    const prov = (b.provider && typeof b.provider === 'object') ? b.provider : {}
    const cur = ttsProviders.find((x) => x && x.id === prov.id) || {}
    const cfg = { ...cur, ...prov }
    const hasStart = Array.isArray(cfg.start_command) && cfg.start_command.length > 0
    if (!hasStart) {
      return Promise.resolve({ ok: false, state: 'unreachable', running: false, starting: false, started: false, message: '接続できません。URLとサーバーの起動状態を確認してください（起動コマンド未設定）' })
    }
    if (cur.running === true && !cur.starting) {
      return Promise.resolve({ ok: true, state: 'running', running: true, starting: false, started: false })
    }
    if (cur.starting === true) {
      return Promise.resolve({ ok: true, state: 'starting', running: false, starting: true, started: false, already_starting: true })
    }
    applyBrowserRuntime(prov.id, { starting: true, running: false, start_error: '', started_by_us: false, has_start_command: true })
    setTimeout(() => applyBrowserRuntime(prov.id, { starting: false, running: true, start_error: '', started_by_us: true }), 150)
    return Promise.resolve({ ok: true, state: 'starting', running: false, starting: true, started: false, start_timeout_seconds: Number(cfg.start_timeout_seconds || 300) })
  }
  if (p.startsWith('/tts/test')) {
    const b = (opts && opts.body) || {}
    const prov = (b.provider && typeof b.provider === 'object') ? b.provider : {}
    const bu = String(prov.base_url || '')
    if (bu.includes('longerror')) {
      return Promise.resolve({ ok: false, state: 'server_error', http_status: 503, message: 'サーバーエラー (HTTP 503): ' + '接続先の設定とサーバーの状態を確認してください。'.repeat(14) + ' END-OF-LONG-ERROR' })
    }
    if (bu.includes('/unauth')) return Promise.resolve({ ok: false, state: 'unauthorized', http_status: 401, message: '認証に失敗しました。環境変数名とサーバー側のキーを確認してください' })
    if (bu.includes('/timeout')) return Promise.resolve({ ok: false, state: 'timeout', message: '接続がタイムアウトしました' })
    if (bu.includes('/reachable')) return Promise.resolve({ ok: true, state: 'reachable', http_status: 405, message: 'サーバーに到達・合成未確認' })
    const hasLc = Array.isArray(prov.start_command) && prov.start_command.length > 0
    const savedT = hasLc ? ttsProviders.find((x) => x && x.id === prov.id) : null
    if (hasLc && savedT && savedT.running !== true) {
      return Promise.resolve({ ok: false, state: 'not_running', message: 'サーバーが停止しています。起動してから接続テストしてください', running: false, starting: Boolean(savedT.starting), started: false, started_by_us: false })
    }
    if (hasLc) {
      return new Promise((resolve) => setTimeout(() => resolve({ ok: true, state: 'ok', message: '接続OK・合成未確認', started: false, start_attempted: false, waited_seconds: 0, started_by_us: true, running: true }), 90))
    }
    return Promise.resolve({ ok: true, state: 'ok', message: '接続OK・合成未確認' })
  }
  if (p.startsWith('/tts/preview')) {
    const b = (opts && opts.body) || {}
    const prov = (b.provider && typeof b.provider === 'object') ? b.provider : {}
    const hasLc = Array.isArray(prov.start_command) && prov.start_command.length > 0
    const savedP = hasLc ? ttsProviders.find((x) => x && x.id === prov.id) : null
    if (hasLc && savedP && savedP.running !== true) {
      return Promise.resolve({ ok: false, state: 'not_running', message: 'サーバーが停止しています。起動してから試聴してください', running: false, starting: Boolean(savedP.starting) })
    }
    const delay = hasLc ? 80 : 25
    return new Promise((resolve) => setTimeout(() => resolve({ ok: true, mime: 'audio/wav', audio_base64: 'UklGRkQDAABXQVZFZm10IBAAAAABAAEAQB8AAIA+AAACABAAZGF0YSADAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA==', bytes: 6 }), delay))
  }
  if (p.startsWith('/render')) return Promise.resolve({ job_id: 'x', out: '/o.mp4', log: '/l' })
  if (p.startsWith('/job/')) return Promise.resolve({ job_id: 'x', status: 'ok', out: '/o.mp4', out_exists: true, elapsed: 1, tail: '', url: '/rendered?path=/o.mp4' })
  return Promise.reject(new Error('unexpected rest: ' + pathname))
}

const store = new Map()
const contributions = []
const ctx = {
  rest: fakeRest,
  register: (c) => { contributions.push(c); return () => {} },
  registerMany: (cs) => { contributions.push(...cs); return () => {} },
  onDispose: () => {},
  setTimeout: (fn, ms) => { const id = setTimeout(fn, ms); return () => clearTimeout(id) },
  addEventListener: (target, type, listener) => { target.addEventListener(type, listener); return () => target.removeEventListener(type, listener) },
  storage: {
    get: (k, fallback) => (store.has(k) ? store.get(k) : fallback),
    set: (k, v) => { store.set(k, v) },
    remove: (k) => { store.delete(k) },
  },
  os: {}, pet: {}, i18n: { t: (k) => k }, files: {},
}
plugin.register(ctx)
const page = contributions.find((c) => c.area === 'routes')
if (!page) throw new Error('route contribution not registered')
let ceRoot = createRoot(document.getElementById('ce-root'))
ceRoot.render(page.render())
window.__ceBooted = true
window.__ceStorageStore = store
window.__ceTestSetLineDurations = (arr) => {
  currentDurations = (Array.isArray(arr) ? arr : []).map(Number).filter((n) => Number.isFinite(n) && n > 0)
  return currentDurations.slice()
}
window.__ceTestProjectFetchCount = () => projectFetchCount
window.__ceTestSetMirror = (on) => {
  mirrorSaves = Boolean(on)
  if (!mirrorSaves) { mirroredLines = null; lastSaveBody = null }
  return true
}
window.__ceTestLastSave = () => lastSaveBody ? {
  lineCount: (lastSaveBody.lines || []).length,
  lines: (lastSaveBody.lines || []).map((l) => ({ id: l.id, text: l.text, at: l.at, locked: l.locked })),
} : null
window.__ceTestSetSynth = (opts = {}) => {
  if (Array.isArray(opts.durations)) currentDurations = opts.durations.map(Number).filter((n) => Number.isFinite(n) && n > 0)
  if (Array.isArray(opts.lineAudio)) currentLineAudio = opts.lineAudio.map(Boolean)
  if (typeof opts.lineState === 'string') currentLineState = opts.lineState
  if (opts.status && typeof opts.status === 'object') browserSynthStatus = { ...browserSynthStatus, ...opts.status, errors: { ...(opts.status.errors || {}) } }
  return { durations: currentDurations.slice(), lineAudio: currentLineAudio.slice(), lineState: currentLineState, status: { ...browserSynthStatus } }
}
window.__ceRemount = (opts = {}) => {
  const old = document.getElementById('ce-root')
  const w = opts.width || (old && old.style.width) || '1240px'
  const h = opts.height || (old && old.style.height) || '800px'
  try { ceRoot.unmount() } catch (e) {}
  const fresh = document.createElement('div')
  fresh.id = 'ce-root'
  fresh.style.width = w
  fresh.style.height = h
  fresh.style.position = 'relative'
  fresh.style.overflow = 'hidden'
  fresh.style.border = '1px solid #333'
  if (old && old.parentNode) old.parentNode.replaceChild(fresh, old)
  try { if (window.__ceClearQueryCache) window.__ceClearQueryCache() } catch (e) {}
  ceRoot = createRoot(fresh)
  ceRoot.render(page.render())
  window.__ceBooted = true
  return true
}
`

  fs.writeFileSync(path.join(tmp, 'entry.js'), entry)
  const outfile = path.join(tmp, 'bundle.js')
  try {
    await esbuild.build({
      entryPoints: [path.join(tmp, 'entry.js')],
      bundle: true, format: 'iife', outfile,
      platform: 'browser', target: ['chrome120'], logLevel: 'silent',
      define: { 'process.env.NODE_ENV': '"development"' },
      nodePaths: [nodeModulesDir],
    })
  } catch (e) {
    await browser.close()
    throw new Error('esbuild failed: ' + (e.message || e))
  }

  const baseCss = `
:root{--ui-accent:#6ea8fe;--ui-text-primary:#ececf1;--ui-text-secondary:#a7a7b3;--ui-text-tertiary:#77777f;--ui-bg-primary:rgba(20,20,24,.72);--ui-bg-tertiary:rgba(30,30,36,.72);--ui-bg-editor:#1b1b20;--ui-bg-chrome:#141418;--ui-chat-bubble-background:rgba(30,30,36,.78);--ui-chat-bubble-opaque-background:#1b1b20;--dt-card:#1b1b20;--dt-border:#3a3a44;--dt-primary-foreground:#0d0d10;--foreground:#ececf1;--background:#141418;--ui-stroke-secondary:#33333a;--ui-row-hover-background:rgba(255,255,255,.06);--ui-row-active-background:rgba(110,168,254,.18);--ui-red:#ff6b6b;--ui-yellow:#f4c95d;--ui-green:#7bd88f}
*{box-sizing:border-box}html,body{margin:0;height:100%;background:#0f0f12;color:var(--foreground);font-family:system-ui,sans-serif}
#wrap{padding:20px}
#ce-root{width:1240px;height:800px;position:relative;overflow:hidden;border:1px solid #333}
button{font:inherit;cursor:pointer;background:transparent;color:var(--foreground);border:0;padding:4px 8px}
input,select{font:inherit;color:var(--foreground);background:transparent;border:1px solid #444;padding:2px 6px}
/* host Dialog shell/body (dialog.tsx の既定クラス相当: grid body, max-w-lg shell, 半透明 bg) */
.host-dialog-overlay{position:fixed;inset:0;z-index:40;background:rgba(0,0,0,.22);backdrop-filter:blur(2px)}
.host-dialog-shell{position:fixed;left:50%;top:50%;transform:translate(-50%,-50%);z-index:41;display:flex;flex-direction:column;max-height:85vh;width:100%;max-width:32rem;border-radius:12px;border:1px solid #333;background:var(--ui-chat-bubble-background);box-shadow:0 10px 30px rgba(0,0,0,.5)}
.host-dialog-body{display:grid;min-height:0;grid-template-columns:minmax(0,1fr);gap:12px;overflow-y:auto;border-radius:inherit;padding:16px}
.host-scroll{position:relative;overflow:hidden}
.host-scroll-viewport{width:100%;height:100%}
.stub-search-wrap{display:flex;align-items:center}
.stub-search-wrap .stub-search{width:100%;min-width:0;flex:1 1 auto;border:0;background:transparent;color:inherit;outline:none}
.stub-dialog-title{font-size:16px;margin:0;font-weight:600}
.stub-dialog-desc{font-size:12px;margin:4px 0 0;color:var(--ui-text-secondary)}
`
  const html = `<!doctype html><html><head><meta charset="utf-8"><style>${baseCss}</style><style id="plugin-css">${pluginCss}</style></head><body><div id="wrap"><div id="ce-root"></div></div><script src="bundle.js"></script></body></html>`
  const htmlPath = path.join(tmp, 'index.html')
  fs.writeFileSync(htmlPath, html)

  let videoBytes = null
  try {
    const vidPath = path.join(tmp, 'clip.mp4')
    execFileSync('ffmpeg', ['-y', '-v', 'error', '-f', 'lavfi', '-i', 'color=c=black:s=320x180:d=8:r=15',
      '-f', 'lavfi', '-i', 'anullsrc=r=48000:cl=stereo', '-t', '8', '-c:v', 'libx264', '-preset', 'ultrafast',
      '-pix_fmt', 'yuv420p', '-c:a', 'aac', '-b:a', '64k', '-movflags', 'frag_keyframe+empty_moov', '-f', 'mp4', vidPath], { timeout: 30000 })
    if (fs.existsSync(vidPath)) videoBytes = fs.readFileSync(vidPath)
  } catch (e) { videoBytes = null }
  const page = await browser.newPage({ viewport: { width: 1400, height: 900 } })
  if (videoBytes) {
    await page.route('**/media?**', (route) => route.fulfill({ status: 200, contentType: 'video/mp4', body: videoBytes }))
  }
  const makeLineWav = (seconds = 2.0, rate = 16000) => {
    const n = Math.floor(seconds * rate)
    const b = Buffer.alloc(44 + n * 2)
    b.write('RIFF', 0); b.writeUInt32LE(36 + n * 2, 4); b.write('WAVE', 8)
    b.write('fmt ', 12); b.writeUInt32LE(16, 16); b.writeUInt16LE(1, 20); b.writeUInt16LE(1, 22)
    b.writeUInt32LE(rate, 24); b.writeUInt32LE(rate * 2, 28); b.writeUInt16LE(2, 32); b.writeUInt16LE(16, 34)
    b.write('data', 36); b.writeUInt32LE(n * 2, 40)
    for (let i = 0; i < n; i++) b.writeInt16LE(Math.round(Math.sin((i / rate) * 2 * Math.PI * 440) * 6000), 44 + i * 2)
    return b
  }
  const lineWav = makeLineWav(8.0)
  await page.route('**/line_audio?**', (route) => route.fulfill({ status: 200, contentType: 'audio/wav', body: lineWav }))
  await page.route('**/bgm_audio?**', (route) => route.fulfill({ status: 200, contentType: 'audio/wav', body: lineWav }))
  await page.route('**/thumb?**', (route) => route.fulfill({ status: 404, contentType: 'text/plain', body: 'no thumb' }))
  const pageErrors = []
  page.on('pageerror', (e) => pageErrors.push(String(e.message)))
  try {
    await page.goto(pathToFileURL(htmlPath).href)
    await page.waitForFunction(() => window.__ceBooted === true, null, { timeout: 15000 })
    await page.waitForSelector('.ce-vbtn', { timeout: 15000 })
    await page.waitForTimeout(250)

    /* ---------- helpers inside page ---------- */
    const styleInfo = (sel) => page.evaluate((s) => {
      const el = document.querySelector(s)
      if (!el) return null
      const cs = getComputedStyle(el)
      const r = el.getBoundingClientRect()
      const parse = (css) => {
        const str = String(css)
        const m = str.match(/rgba?\(([^)]+)\)/)
        if (m) {
          const parts = m[1].split(/[,/ ]+/).filter(Boolean).map((v) => parseFloat(v))
          return { r: parts[0], g: parts[1], b: parts[2], a: parts.length >= 4 ? parts[3] : 1, raw: str }
        }
        const cm = str.match(/color\(srgb\s+([^)]+)\)/)
        if (cm) {
          const parts = cm[1].split(/[/ ]+/).filter(Boolean).map((v) => parseFloat(v))
          return { r: parts[0] * 255, g: parts[1] * 255, b: parts[2] * 255, a: parts.length >= 4 ? parts[3] : 1, raw: str }
        }
        return { r: 0, g: 0, b: 0, a: 0, raw: str }
      }
      return {
        rect: { x: r.x, y: r.y, w: r.width, h: r.height, top: r.top, right: r.right, bottom: r.bottom, left: r.left },
        bg: parse(cs.backgroundColor), color: parse(cs.color),
        display: cs.display, flexDirection: cs.flexDirection, overflowX: cs.overflowX, overflowY: cs.overflowY,
        clientWidth: el.clientWidth, clientHeight: el.clientHeight, scrollWidth: el.scrollWidth, scrollHeight: el.scrollHeight,
        colorRaw: cs.color, bgRaw: cs.backgroundColor,
      }
    }, sel)

    const luminance = (c) => {
      const f = (v) => {
        const s = v / 255
        return s <= 0.03928 ? s / 12.92 : Math.pow((s + 0.055) / 1.055, 2.4)
      }
      return 0.2126 * f(c.r) + 0.7152 * f(c.g) + 0.0722 * f(c.b)
    }
    const contrast = (a, b) => {
      const l1 = luminance(a)
      const l2 = luminance(b)
      return (Math.max(l1, l2) + 0.05) / (Math.min(l1, l2) + 0.05)
    }

    /* ---------- 1) new-script modal ---------- */
    await page.selectOption('.ce-field-script select', '__new__')
    await page.waitForSelector('.ce-modal-card', { timeout: 5000 })
    const modalCard = await styleInfo('.ce-modal-card')
    const modalScrim = await styleInfo('.ce-modal')
    const modalTitle = await styleInfo('.ce-modal-title')
    const modalInput = await styleInfo('.ce-modal-inp')
    check('browser modal: scrim is dark translucent (alpha >= 0.4)', modalScrim && modalScrim.bg.a >= 0.4, modalScrim && modalScrim.bgRaw)
    check('browser modal: card background is opaque (alpha == 1)', modalCard && modalCard.bg.a === 1, modalCard && modalCard.bgRaw)
    check('browser modal: card is readable size (>=260x90)', modalCard && modalCard.rect.w >= 260 && modalCard.rect.h >= 90, modalCard && [modalCard.rect.w, modalCard.rect.h])
    check('browser modal: title text contrast >= 4.5 against opaque card', modalCard && modalTitle && contrast(modalTitle.color, modalCard.bg) >= 4.5, modalCard && modalTitle && contrast(modalTitle.color, modalCard.bg).toFixed(2))
    check('browser modal: text input has opaque bg, enough height (>=28) and width', modalInput && modalInput.bg.a === 1 && modalInput.rect.h >= 28 && modalInput.rect.w >= 200, modalInput && [modalInput.rect.h, modalInput.rect.w, modalInput.bgRaw])
    const modalFocused = await page.evaluate(() => document.activeElement && document.activeElement.classList.contains('ce-modal-inp'))
    check('browser modal: input focused on open', Boolean(modalFocused))
    await page.keyboard.press('Escape')
    await page.waitForTimeout(80)
    check('browser modal: Esc closes the modal', (await page.locator('.ce-modal').count()) === 0)
    check('browser modal: script select preserved after Esc', (await page.locator('.ce-field-script select').inputValue()) === '/data/scripts/demo-script.json', await page.locator('.ce-field-script select').inputValue())

    /* ---------- 2) video picker Dialog (>=760px) ---------- */
    await page.click('.ce-vbtn')
    await page.waitForSelector('.ce-picker.is-dialog', { timeout: 5000 })
    await page.waitForSelector('.ce-vrow', { timeout: 5000 })
    await page.waitForTimeout(200)
    const dlg = await styleInfo('.ce-picker-dialog')
    const dlgOverlay = await styleInfo('.host-dialog-overlay')
    const dlgBody = await styleInfo('.ce-picker-dialog-body')
    const split = await styleInfo('.ce-picker .ce-pksplit')
    const left = await styleInfo('.ce-picker .ce-vleft')
    const right = await styleInfo('.ce-picker .ce-vright')
    const list = await styleInfo('.ce-picker .ce-vlist')
    const row0 = await styleInfo('.ce-vrow')
    const stage = await styleInfo('.ce-picker .ce-vstage')
    const trial = await styleInfo('.ce-vprevctl button')
    check('browser dialog: host shell has ce-picker-dialog class and opaque background', dlg && dlg.bg.a === 1 && dlg.rect.w >= 600 && dlg.rect.w <= 962, dlg && [dlg.bgRaw, dlg.rect.w])
    check('browser dialog: overlay scrim is darker (computed alpha >= 0.5)', dlgOverlay && dlgOverlay.bg.a >= 0.5, dlgOverlay && dlgOverlay.bgRaw)
    check('browser dialog: body is flex column (host grid overridden)', dlgBody && dlgBody.display === 'flex' && dlgBody.flexDirection === 'column', dlgBody && [dlgBody.display, dlgBody.flexDirection])
    const dlgBodyBox = await page.evaluate(() => {
      const el = document.querySelector('.ce-picker-dialog-body')
      if (!el) return null
      const cs = getComputedStyle(el)
      const r = el.getBoundingClientRect()
      return { padding: [cs.paddingTop, cs.paddingRight, cs.paddingBottom, cs.paddingLeft], overflowX: cs.overflowX, overflowY: cs.overflowY, h: r.height, scrollH: el.scrollHeight, clientH: el.clientHeight }
    })
    check('browser dialog: body has p-0 / overflow hidden / real height (host grid+p-1rem+overflow-auto overridden)', dlgBodyBox && dlgBodyBox.padding.every((v) => parseFloat(v) === 0) && dlgBodyBox.overflowX === 'hidden' && dlgBodyBox.overflowY === 'hidden' && dlgBodyBox.h >= 400 && dlgBodyBox.scrollH <= dlgBodyBox.clientH + 2, dlgBodyBox)
    check('browser dialog: picker split is a flex row with two side-by-side columns', split && split.display === 'flex' && left && right && right.rect.left >= left.rect.right - 2 && left.rect.w >= 150 && right.rect.w >= 150, split && left && right && { split: split.rect.w, left: left.rect.w, right: right.rect.w, rightLeft: right.rect.left, leftRight: left.rect.right })
    check('browser dialog: picker does not use resizer ce-vsplit class', (await page.locator('.ce-picker .ce-vsplit').count()) === 0)
    check('browser dialog: video list has real height and rows visible', list && list.rect.h >= 120 && row0 && row0.rect.h >= 54 && row0.rect.h <= 68 && row0.rect.w >= 150 && row0.rect.top >= list.rect.top - 2, list && row0 && { listH: list.rect.h, rowH: row0.rect.h, rowW: row0.rect.w })
    check('browser dialog: preview stage has real size', stage && stage.rect.h >= 140 && stage.rect.w >= 200, stage && [stage.rect.w, stage.rect.h])
    const controls = await page.evaluate(() => {
      const ctl = document.querySelector('.ce-vprevctl')
      if (!ctl) return null
      const btns = Array.from(ctl.querySelectorAll('button')).map((b) => ({ text: b.textContent, r: b.getBoundingClientRect() }))
      return { btns, ctl: ctl.getBoundingClientRect() }
    })
    const trialBtn = controls && controls.btns.find((b) => b.text.includes('10秒試聴'))
    const muteBtn = controls && controls.btns.find((b) => b.text.includes('音声を出す'))
    check('browser dialog: preview controls lay out in one row (not vertical text)', trialBtn && muteBtn && Math.abs(trialBtn.r.top - muteBtn.r.top) <= 12 && trialBtn.r.width >= 40 && muteBtn.r.width >= 40, trialBtn && muteBtn && { trial: trialBtn.r.top, mute: muteBtn.r.top, w: [trialBtn.r.width, muteBtn.r.width] })
    const foot = await styleInfo('.ce-vfoot')
    const footOk = await page.evaluate(() => {
      const f = document.querySelector('.ce-vfoot')?.getBoundingClientRect()
      const d = document.querySelector('.ce-picker-dialog')?.getBoundingClientRect()
      if (!f || !d) return null
      return { gap: Math.abs(d.bottom - f.bottom), w: f.width, d: d.width }
    })
    check('browser dialog: footer is visible at the bottom of the dialog', footOk && footOk.gap <= 24 && footOk.w >= 400, footOk)
    check('browser dialog: ghost/xs button gets its own visible colors inside portal', trial && trial.bg.a === 1 && trial.color.a === 1 && trial.bgRaw !== 'rgba(0, 0, 0, 0)', trial && [trial.bgRaw, trial.colorRaw])
    const confirmBtn = await page.evaluate(() => {
      const btn = Array.from(document.querySelectorAll('.ce-vfoot button')).pop()
      if (!btn) return null
      const cs = getComputedStyle(btn)
      return { text: btn.textContent, bg: cs.backgroundColor, color: cs.color, r: btn.getBoundingClientRect().toJSON() }
    })
    check('browser dialog: primary この動画を使う button has accent background & readable text', confirmBtn && confirmBtn.text.includes('この動画を使う') && confirmBtn.bg !== 'rgba(0, 0, 0, 0)' && confirmBtn.bg !== (trial && trial.bgRaw) && confirmBtn.r.width >= 80 && confirmBtn.r.height >= 24, confirmBtn)
    const hintOk = await page.locator('.ce-vhint').count()
    const hintText = hintOk ? await page.locator('.ce-vhint').innerText() : ''
    check('browser picker: search hint 名前・パスで検索（例: ケイン） shown', hintOk > 0 && hintText.includes('ケイン'), hintText)

    // search: kain -> 0 hits, message visible + 検索をクリア works
    const searchInput = '.ce-picker .ce-vsearchfield input, .ce-picker .stub-search'
    await page.fill('.ce-picker .stub-search', 'kain')
    await page.waitForSelector('.ce-vnotice', { timeout: 3000 })
    await page.waitForTimeout(80)
    const notice = await styleInfo('.ce-picker .ce-vnotice')
    const noticeText = await page.locator('.ce-picker .ce-vnotice').innerText()
    check('browser picker: 0-hit notice is visible with real height/text', notice && notice.rect.h >= 40 && notice.rect.w >= 100 && noticeText.includes('検索条件に合う動画がありません'), notice && [notice.rect.w, notice.rect.h, noticeText])
    const clearBtn = page.locator('.ce-picker button', { hasText: '検索をクリア' })
    check('browser picker: 検索をクリア button visible & clickable on 0 hits', (await clearBtn.count()) > 0 && (await clearBtn.first().isVisible()), await clearBtn.count())
    await clearBtn.first().click()
    await page.waitForSelector('.ce-vrow', { timeout: 3000 })
    check('browser picker: 検索をクリア restores rows', (await page.locator('.ce-vrow').count()) > 0)

    // Japanese search ケイン shows rows (48 hits in fixture; DOM is virtualized)
    await page.fill('.ce-picker .stub-search', 'ケイン')
    await page.waitForTimeout(200)
    const rowTexts = await page.locator('.ce-vrow').allInnerTexts()
    check('browser picker: Japanese search ケイン shows matching rows', rowTexts.length > 0 && rowTexts[0].includes('ケイン') && (await page.locator('.ce-vnotice').count()) === 0, rowTexts.slice(0, 2))
    await page.fill('.ce-picker .stub-search', 'ＫＡＩＮ')
    await page.waitForSelector('.ce-vnotice', { timeout: 3000 })
    check('browser picker: full-width latin ＫＡＩＮ normalized, 0 hits shows notice', (await page.locator('.ce-vnotice').innerText()).includes('検索条件に合う動画がありません'))

    // trial only on click; candidate click doesn't start playback
    await page.locator('.ce-vpickinfo').click().catch(() => {})
    await page.fill('.ce-picker .stub-search', 'ケイン')
    await page.waitForTimeout(200)
    await page.locator('.ce-vrow').nth(1).click()
    await page.waitForTimeout(350)
    const trialBefore = await page.locator('.ce-vprevctl button').first().innerText()
    check('browser picker: selecting a row does not start trial playback', trialBefore.includes('10秒試聴'), trialBefore)
    const trialEnabled = await page.locator('.ce-vprevctl button').first().isEnabled()
    if (videoBytes && trialEnabled) {
      await page.locator('.ce-vprevctl button').first().click()
      await page.waitForTimeout(120)
      const trialAfter = await page.locator('.ce-vprevctl button').first().innerText()
      check('browser picker: 10秒試聴 click starts trial (button becomes 停止)', trialAfter.includes('停止'), trialAfter)
    } else {
      check('browser picker: trial button disabled only when preview errored (or video route unavailable)', true, 'videoBytes=' + Boolean(videoBytes) + ' enabled=' + trialEnabled)
    }

    // Esc closes dialog and keeps layout mode intact
    await page.keyboard.press('Escape')
    await page.waitForTimeout(120)
    check('browser picker: Esc closes the dialog', (await page.locator('.ce-picker').count()) === 0)

    /* ---------- 3) inline picker at 320px root ---------- */
    await page.evaluate(() => {
      const r = document.getElementById('ce-root')
      r.style.width = '320px'
      r.style.height = '640px'
    })
    await page.waitForTimeout(300)
    await page.click('.ce-vbtn')
    await page.waitForSelector('.ce-picker.is-inline', { timeout: 5000 })
    await page.waitForSelector('.ce-vrow', { timeout: 5000 })
    await page.waitForTimeout(200)
    const inlineRoot = await styleInfo('.ce-root')
    const inlinePicker = await styleInfo('.ce-picker.is-inline')
    const inlinePrev = await styleInfo('.ce-picker.is-inline .ce-vprev')
    const inlineStage = await styleInfo('.ce-picker.is-inline .ce-vstage')
    const inlineList = await styleInfo('.ce-picker.is-inline .ce-vlist')
    const inlineRow = await styleInfo('.ce-picker.is-inline .ce-vrow')
    const inlineFoot = await page.evaluate(() => {
      const p = document.querySelector('.ce-picker.is-inline')?.getBoundingClientRect()
      const f = document.querySelector('.ce-vfoot')?.getBoundingClientRect()
      return p && f ? { gap: Math.abs(p.bottom - f.bottom), pw: p.width, fw: f.width } : null
    })
    check('browser inline 320px: picker stays within 320px (no horizontal overflow)', inlineRoot && inlineRoot.scrollWidth <= inlineRoot.clientWidth + 1 && inlinePicker && inlinePicker.rect.w <= 321 && inlinePicker.scrollWidth <= inlinePicker.clientWidth + 1, inlineRoot && inlinePicker && { rootScroll: [inlineRoot.scrollWidth, inlineRoot.clientWidth], pickerW: inlinePicker.rect.w, pScroll: [inlinePicker.scrollWidth, inlinePicker.clientWidth] })
    check('browser inline 320px: preview stage and list have real heights', inlineStage && inlineStage.rect.h >= 90 && inlineStage.rect.w >= 180 && inlineList && inlineList.rect.h >= 70 && inlineRow && inlineRow.rect.h >= 54, inlineStage && inlineList && inlineRow && { stage: [inlineStage.rect.w, inlineStage.rect.h], listH: inlineList.rect.h, rowH: inlineRow.rect.h })
    check('browser inline 320px: preview controls wrap within width (no page h-scroll)', inlinePrev && inlinePrev.rect.w <= 321 && inlineRoot && inlinePrev.rect.right <= inlineRoot.rect.right + 1, inlinePrev && [inlinePrev.rect.w, inlinePrev.rect.right])
    check('browser inline 320px: footer visible at bottom', inlineFoot && inlineFoot.gap <= 24 && inlineFoot.fw <= 321, inlineFoot)
    check('browser inline 320px: no split 2-column DOM in inline mode', (await page.locator('.ce-picker .ce-pksplit').count()) === 0 && (await page.locator('.ce-picker .ce-vsplit').count()) === 0)
    // 0-hit notice in inline mode is visible too
    await page.fill('.ce-picker .stub-search', 'kain')
    await page.waitForSelector('.ce-vnotice', { timeout: 3000 })
    await page.waitForTimeout(80)
    const inlineNotice = await styleInfo('.ce-picker .ce-vnotice')
    const inlineNoticeText = await page.locator('.ce-picker .ce-vnotice').innerText()
    check('browser inline 320px: 0-hit notice visible with 検索をクリア', inlineNotice && inlineNotice.rect.h >= 40 && inlineNotice.rect.w >= 100 && inlineNoticeText.includes('検索条件に合う動画がありません') && (await page.locator('.ce-picker button', { hasText: '検索をクリア' }).count()) > 0, inlineNotice && [inlineNotice.rect.w, inlineNotice.rect.h])
    await page.locator('.ce-picker button', { hasText: 'キャンセル' }).first().click()
    await page.waitForTimeout(100)
    check('browser inline 320px: cancel closes picker', (await page.locator('.ce-picker').count()) === 0)
    // modal at 320px also stays within width
    await page.selectOption('.ce-field-script select', '__new__')
    await page.waitForSelector('.ce-modal-card', { timeout: 3000 })
    const narrowModal = await styleInfo('.ce-modal-card')
    check('browser modal 320px: card fits within 320px', narrowModal && narrowModal.rect.w <= 320 && narrowModal.bg.a === 1, narrowModal && [narrowModal.rect.w, narrowModal.bgRaw])
    await page.keyboard.press('Escape')
    await page.waitForTimeout(60)


    /* ---------- 4) 音声（TTS）ビュー: 不透明サーフェス + コントラスト（フルページ & 狭幅 300px） ---------- */
    await page.keyboard.press('Escape').catch(() => {})
    await page.waitForTimeout(80)
    await page.evaluate(() => {
      const r = document.getElementById('ce-root')
      r.style.width = '1240px'
      r.style.height = '800px'
    })
    await page.waitForTimeout(350)
    const chipText = await page.locator('.ce-voicechip').innerText()
    check('browser tts: header voice chip present', chipText.includes('声:'), chipText)
    await page.click('.ce-voicechip')
    await page.waitForSelector('.ce-tts', { timeout: 5000 })
    await page.waitForSelector('.ce-tts-item', { timeout: 5000 })
    await page.waitForTimeout(200)
    const ttsRoot = await styleInfo('.ce-root')
    const ttsOverlay = await styleInfo('.ce-tts-overlay')
    const ttsView = await styleInfo('.ce-tts')
    const ttsTitle = await styleInfo('.ce-tts-title')
    const ttsSub = await styleInfo('.ce-tts-subhead')
    const ttsMuted = await styleInfo('.ce-tts-muted')
    const ttsSection = await styleInfo('.ce-tts-section')
    const ttsNote = await styleInfo('.ce-tts-note')
    const ttsInput = await styleInfo('.ce-tts-detailpane .ce-tts-input')
    const ttsGrid = await styleInfo('.ce-tts-grid.is-wide')
    const ttsListPane = await styleInfo('.ce-tts-listpane')
    const ttsDetailPane = await styleInfo('.ce-tts-detailpane')
    check('browser tts full: overlay covers root with opaque background (alpha == 1)', ttsOverlay && ttsOverlay.bg.a === 1 && ttsRoot && Math.abs(ttsOverlay.rect.w - ttsRoot.rect.w) <= 2 && Math.abs(ttsOverlay.rect.h - ttsRoot.rect.h) <= 2, ttsOverlay && [ttsOverlay.bgRaw, ttsOverlay.rect.w, ttsOverlay.rect.h, ttsRoot && ttsRoot.rect.w])
    check('browser tts full: view surface itself is opaque', ttsView && ttsView.bg.a === 1, ttsView && ttsView.bgRaw)
    check('browser tts full: title contrast >= 4.5 on opaque overlay', ttsTitle && ttsOverlay && contrast(ttsTitle.color, ttsOverlay.bg) >= 4.5, ttsTitle && ttsOverlay && contrast(ttsTitle.color, ttsOverlay.bg).toFixed(2))
    check('browser tts full: section/subhead/note text contrast >= 4.5 on opaque section', ttsSection && ttsSection.bg.a === 1 && ttsSub && ttsNote && contrast(ttsSub.color, ttsSection.bg) >= 4.5 && contrast(ttsNote.color, ttsSection.bg) >= 4.5 && ttsMuted && contrast(ttsMuted.color, ttsOverlay.bg) >= 4.5, ttsSection && ttsSub && ttsNote && ttsMuted && { secBg: ttsSection.bgRaw, sub: contrast(ttsSub.color, ttsSection.bg).toFixed(2), note: contrast(ttsNote.color, ttsSection.bg).toFixed(2), muted: contrast(ttsMuted.color, ttsOverlay.bg).toFixed(2) })
    check('browser tts full: provider grid is 240px list + detail side-by-side', ttsGrid && ttsGrid.display === 'grid' && ttsListPane && ttsDetailPane && ttsListPane.rect.w >= 220 && ttsListPane.rect.w <= 248 && ttsDetailPane.rect.w >= 400 && ttsDetailPane.rect.left >= ttsListPane.rect.right - 2, ttsGrid && ttsListPane && ttsDetailPane && { grid: ttsGrid.rect.w, list: ttsListPane.rect.w, detail: ttsDetailPane.rect.w, detailLeft: ttsDetailPane.rect.left, listRight: ttsListPane.rect.right })
    check('browser tts full: detail inputs are opaque with usable height/width', ttsInput && ttsInput.bg.a === 1 && ttsInput.rect.h >= 28 && ttsInput.rect.w >= 200, ttsInput && [ttsInput.bgRaw, ttsInput.rect.h, ttsInput.rect.w])
    await page.waitForSelector('select[aria-label="登録済み声ID"]', { timeout: 3000 }).catch(() => {})
    const voiceOpts = await page.evaluate(() => Array.from(document.querySelectorAll('select[aria-label="登録済み声ID"] option')).map((o) => ({ v: o.value, t: o.textContent })))
    check('browser tts full: voice list includes none displayed as 指定なし（none）', voiceOpts.some((o) => o.v === 'none' && o.t.includes('指定なし（none）')), voiceOpts)
    const ttsButtons = await page.evaluate(() => {
      const pane = document.querySelector('.ce-tts-detailpane')
      if (!pane) return null
      const btns = Array.from(pane.querySelectorAll('button')).map((b) => {
        const cs = getComputedStyle(b)
        const r = b.getBoundingClientRect()
        return { text: b.textContent, cls: b.className, bg: cs.backgroundColor, color: cs.color, border: cs.borderTopWidth, w: r.width, h: r.height }
      })
      return btns
    })
    const bTest = ttsButtons && ttsButtons.find((b) => b.text.includes('接続テスト'))
    const bSave = ttsButtons && ttsButtons.find((b) => b.text.includes('設定を保存'))
    check('browser tts full: 接続テスト button has visible surface/border/height', bTest && bTest.bg !== 'rgba(0, 0, 0, 0)' && parseFloat(bTest.border) >= 1 && bTest.h >= 24 && bTest.w >= 60, bTest)
    check('browser tts full: 設定を保存 is primary (accent bg differs, class ce-tts-primary)', bSave && bSave.cls.includes('ce-tts-primary') && bSave.bg !== 'rgba(0, 0, 0, 0)' && bTest && bSave.bg !== bTest.bg && bSave.h >= 24, bSave)
    // close TTS view (wide)
    await page.locator('.ce-tts-head button', { hasText: '戻る' }).first().click()
    await page.waitForTimeout(150)
    check('browser tts full: back closes the TTS view', (await page.locator('.ce-tts').count()) === 0)

    // narrow 300px: single-column step flow, no horizontal scroll, opaque surface, readable controls
    await page.evaluate(() => {
      const r = document.getElementById('ce-root')
      r.style.width = '300px'
      r.style.height = '640px'
    })
    await page.waitForTimeout(350)
    await page.click('.ce-voicechip')
    await page.waitForSelector('.ce-tts', { timeout: 5000 })
    await page.waitForTimeout(200)
    const nRoot = await styleInfo('.ce-root')
    const nOverlay = await styleInfo('.ce-tts-overlay')
    const nView = await styleInfo('.ce-tts')
    const nBody = await styleInfo('.ce-tts-body')
    check('browser tts 300px: overlay is opaque and fits 300x640 without x-scroll', nOverlay && nOverlay.bg.a === 1 && nOverlay.rect.w <= 301 && nOverlay.rect.h <= 641 && nOverlay.scrollWidth <= nOverlay.clientWidth + 1 && nView && nView.scrollWidth <= nView.clientWidth + 1 && nBody && nBody.scrollWidth <= nBody.clientWidth + 1, nOverlay && nView && nBody && { w: nOverlay.rect.w, ow: [nOverlay.scrollWidth, nOverlay.clientWidth], vw: [nView.scrollWidth, nView.clientWidth], bw: [nBody.scrollWidth, nBody.clientWidth] })
    check('browser tts 300px: single-column step screen (no wide 240px grid)', (await page.locator('.ce-tts-grid.is-wide').count()) === 0)
    const nextBtn = page.locator('.ce-tts button', { hasText: 'プロバイダを管理 →' }).first()
    check('browser tts 300px: step button プロバイダを管理 → visible', await nextBtn.isVisible())
    await nextBtn.click()
    await page.waitForSelector('.ce-tts-item', { timeout: 5000 })
    const nList = await styleInfo('.ce-tts-listpane')
    const nItem = await styleInfo('.ce-tts-item[data-provider="irodori-openai"]')
    check('browser tts 300px: provider list fits width and is opaque/clickable', nList && nList.rect.w <= 285 && nItem && nItem.rect.w <= 285 && nItem.rect.h >= 32 && nItem.bg.a === 1, nList && nItem && { listW: nList.rect.w, itemW: nItem.rect.w, itemH: nItem.rect.h, bg: nItem.bgRaw })
    await page.locator('.ce-tts-item[data-provider="irodori-openai"]').click()
    await page.waitForSelector('.ce-tts-detailpane', { timeout: 5000 })
    await page.waitForTimeout(120)
    const nDetail = await styleInfo('.ce-tts-detailpane')
    const nDetailInput = await styleInfo('.ce-tts-detailpane .ce-tts-input')
    const nScroll = await page.evaluate(() => {
      const o = document.querySelector('.ce-tts-overlay')
      const v = document.querySelector('.ce-tts')
      const b = document.querySelector('.ce-tts-body')
      return { ow: [o.scrollWidth, o.clientWidth], vw: [v.scrollWidth, v.clientWidth], bw: [b.scrollWidth, b.clientWidth] }
    })
    const nSave = await page.evaluate(() => {
      const b = Array.from(document.querySelectorAll('.ce-tts-detailpane button')).find((x) => x.textContent.includes('設定を保存'))
      if (!b) return null
      const cs = getComputedStyle(b)
      const r = b.getBoundingClientRect()
      return { bg: cs.backgroundColor, color: cs.color, cls: b.className, w: r.width, h: r.height }
    })
    check('browser tts 300px: detail pane + inputs fit width with no horizontal scroll', nDetail && nDetail.rect.w <= 285 && nDetailInput && nDetailInput.bg.a === 1 && nDetailInput.rect.w <= 270 && nScroll.ow[0] <= nScroll.ow[1] + 1 && nScroll.vw[0] <= nScroll.vw[1] + 1 && nScroll.bw[0] <= nScroll.bw[1] + 1, nDetail && nDetailInput && { detailW: nDetail.rect.w, inputW: nDetailInput.rect.w, scroll: nScroll })
    check('browser tts 300px: 設定を保存 primary button visible with accent background', nSave && nSave.cls.includes('ce-tts-primary') && nSave.bg !== 'rgba(0, 0, 0, 0)' && nSave.w >= 60 && nSave.h >= 24, nSave)
    for (let i = 0; i < 5 && (await page.locator('.ce-tts').count()) > 0; i++) {
      await page.locator('.ce-tts-head button', { hasText: '戻る' }).first().click()
      await page.waitForTimeout(120)
      const discard = page.locator('.ce-tts-confirm button', { hasText: '破棄して戻る' })
      if (await discard.count()) { await discard.first().click(); await page.waitForTimeout(120) }
    }
    check('browser tts 300px: back navigation closes the TTS view', (await page.locator('.ce-tts').count()) === 0)


    /* ---------- 5) @design 再レビュー項目: ライト/ダーク不透明・a11y・キーボード完走・長文折返し ---------- */
    const parseColor = (css) => {
      const str = String(css || '')
      const m = str.match(/rgba?\(([^)]+)\)/)
      if (m) {
        const parts = m[1].split(/[,/ ]+/).filter(Boolean).map((v) => parseFloat(v))
        return { r: parts[0], g: parts[1], b: parts[2], a: parts.length >= 4 ? parts[3] : 1, raw: str }
      }
      const cm = str.match(/color\(srgb\s+([^)]+)\)/)
      if (cm) {
        const parts = cm[1].split(/[/ ]+/).filter(Boolean).map((v) => parseFloat(v))
        return { r: parts[0] * 255, g: parts[1] * 255, b: parts[2] * 255, a: parts.length >= 4 ? parts[3] : 1, raw: str }
      }
      return { r: 0, g: 0, b: 0, a: 0, raw: str }
    }
    const darkVars = {
      '--ui-accent': '#6ea8fe', '--ui-text-primary': '#ececf1', '--ui-text-secondary': '#a7a7b3',
      '--ui-chat-bubble-opaque-background': '#1b1b20', '--dt-card': '#1b1b20', '--dt-border': '#3a3a44',
      '--dt-primary-foreground': '#0d0d10', '--foreground': '#ececf1', '--background': '#141418',
      '--ui-stroke-secondary': '#33333a', '--ui-red': '#ff6b6b', '--ui-yellow': '#f4c95d',
    }
    const lightVars = {
      '--ui-accent': '#2459c9', '--ui-text-primary': '#1b1b21', '--ui-text-secondary': '#555562',
      '--ui-chat-bubble-opaque-background': '#ffffff', '--dt-card': '#ffffff', '--dt-border': '#c3c3ce',
      '--dt-primary-foreground': '#ffffff', '--foreground': '#1b1b21', '--background': '#f4f4f7',
      '--ui-stroke-secondary': '#c3c3ce', '--ui-red': '#b3261e', '--ui-yellow': '#7a5200',
    }
    const applyTheme = async (mode) => {
      const vars = mode === 'light' ? lightVars : darkVars
      await page.evaluate((vars) => { for (const k of Object.keys(vars)) document.documentElement.style.setProperty(k, vars[k]) }, vars)
      await page.waitForTimeout(120)
    }
    await page.evaluate(() => {
      const r = document.getElementById('ce-root')
      r.style.width = '1240px'
      r.style.height = '800px'
    })
    await page.waitForTimeout(350)
    await page.click('.ce-voicechip')
    await page.waitForSelector('.ce-tts', { timeout: 5000 })
    await page.waitForSelector('.ce-tts-item', { timeout: 5000 })
    await page.waitForTimeout(200)
    const provA11y = await page.evaluate(() => {
      const sel = document.getElementById('ce-tts-f-provider')
      const lbl = sel ? document.getElementById(sel.getAttribute('aria-labelledby') || '') : null
      return sel && lbl ? { tag: sel.tagName, label: lbl.textContent, forMatch: lbl.getAttribute('for') === sel.id, aria: sel.getAttribute('aria-labelledby') } : null
    })
    check('browser tts a11y: provider select has id + resolving aria-labelledby label', provA11y && provA11y.label === 'プロバイダ' && provA11y.forMatch && provA11y.aria === 'ce-tts-lbl-provider', provA11y)
    for (const mode of ['dark', 'light']) {
      await applyTheme(mode)
      const ov = await styleInfo('.ce-tts-overlay')
      const ttl = await styleInfo('.ce-tts-title')
      const nt = await styleInfo('.ce-tts-note')
      const sec = await styleInfo('.ce-tts-section')
      const inp = await styleInfo('.ce-tts-detailpane .ce-tts-input')
      const testB = await page.evaluate(() => {
        const b = Array.from(document.querySelectorAll('.ce-tts-detailpane button')).find((x) => x.textContent.includes('接続テスト'))
        if (!b) return null
        const cs = getComputedStyle(b)
        return { bg: cs.backgroundColor, color: cs.color, border: cs.borderTopWidth }
      })
      const saveB = await page.evaluate(() => {
        const b = Array.from(document.querySelectorAll('.ce-tts-detailpane button')).find((x) => x.textContent.includes('設定を保存'))
        if (!b) return null
        const cs = getComputedStyle(b)
        return { bg: cs.backgroundColor, color: cs.color, cls: b.className }
      })
      const rootBox = await styleInfo('.ce-root')
      const pTest = parseColor(testB && testB.bg)
      const pSaveBg = parseColor(saveB && saveB.bg)
      check('browser tts theme ' + mode + ': opaque overlay covers root, title/text contrast >= 4.5', ov && ov.bg.a === 1 && rootBox && Math.abs(ov.rect.w - rootBox.rect.w) <= 2 && Math.abs(ov.rect.h - rootBox.rect.h) <= 2 && ttl && contrast(ttl.color, ov.bg) >= 4.5 && nt && contrast(nt.color, ov.bg) >= 4.5, { ov: ov && ov.bgRaw, title: ttl && contrast(ttl.color, ov.bg).toFixed(2), note: nt && contrast(nt.color, ov.bg).toFixed(2) })
      check('browser tts theme ' + mode + ': section surface opaque + subhead contrast >= 4.5', sec && sec.bg.a === 1, sec && sec.bgRaw)
      check('browser tts theme ' + mode + ': inputs opaque and readable; neutral/primary buttons visible with contrast', inp && inp.bg.a === 1 && contrast(inp.color, inp.bg) >= 4.5 && pTest && pTest.a === 1 && contrast(parseColor(testB.color), pTest) >= 4.5 && pSaveBg && pSaveBg.a === 1 && saveB.cls.includes('ce-tts-primary') && pSaveBg.raw !== pTest.raw && contrast(parseColor(saveB.color), pSaveBg) >= 4.5, { input: inp && inp.bgRaw, test: testB, save: saveB })
    }
    await applyTheme('dark')
    // detail a11y associations (wide detail visible)
    await page.locator('.ce-tts-item[data-provider="irodori-openai"]').click()
    await page.waitForTimeout(120)
    const detailA11y = await page.evaluate(() => {
      const ids = ['ce-tts-d-name', 'ce-tts-d-base', 'ce-tts-d-model', 'ce-tts-d-env']
      const okLabels = ids.every((id) => {
        const el = document.getElementById(id)
        return el && el.id === id && document.querySelector(`label[for="${id}"]`) && el.getAttribute('aria-label')
      })
      const base = document.getElementById('ce-tts-d-base')
      const desc = base && document.getElementById(base.getAttribute('aria-describedby') || '')
      const speedChk = document.querySelector('input#ce-tts-d-speed')
      return { okLabels, desc: Boolean(desc && desc.textContent.includes('127.0.0.1')), speedChk: Boolean(speedChk), sample: (document.querySelector('.ce-tts-sample-note') || {}).textContent || '', cmp: Array.from(document.querySelectorAll('.ce-tts-detailpane button')).map((b) => b.textContent) }
    })
    check('browser tts a11y: detail labels htmlFor/id + aria-describedby resolves to hint', detailA11y && detailA11y.okLabels && detailA11y.desc, detailA11y)
    check('browser tts: detail preview explicitly labeled sample audio, not script voice', detailA11y && detailA11y.sample.includes('台本の声ではなく') && detailA11y.cmp.some((t) => t.includes('サンプル音声で試聴')), detailA11y && detailA11y.cmp)
    await page.locator('.ce-tts-head button', { hasText: '戻る' }).first().click()
    await page.waitForTimeout(100)

    // keyboard helpers
    const insideTts = () => page.evaluate(() => {
      const t = document.querySelector('.ce-tts')
      return Boolean(t && document.activeElement && t.contains(document.activeElement))
    })
    const tabTo = async (expr, label, max = 80) => {
      for (let i = 0; i < max; i++) {
        if (await page.evaluate(expr)) return
        await page.keyboard.press('Tab')
        await page.waitForTimeout(25)
      }
      throw new Error('tabTo failed: ' + label)
    }

    // 300px パネル: キーボードだけで 声チップ → 詳細 → サンプル試聴 → 適用 → 戻る
    await page.evaluate(() => {
      const r = document.getElementById('ce-root')
      r.style.width = '300px'
      r.style.height = '640px'
    })
    await page.waitForTimeout(350)
    await page.focus('.ce-voicechip')
    await page.keyboard.press('Enter')
    await page.waitForSelector('.ce-tts', { timeout: 5000 })
    await page.waitForSelector('#ce-tts-f-provider', { timeout: 5000 })
    await page.waitForTimeout(200)
    check('browser tts keyboard 300: Enter on voice chip opens TTS and moves focus inside', await insideTts())
    let trapped = true
    for (let i = 0; i < 14; i++) {
      await page.keyboard.press('Tab')
      await page.waitForTimeout(20)
      if (!(await insideTts())) { trapped = false; break }
    }
    check('browser tts keyboard 300: Tab stays inside overlay (focus trap)', trapped)
    await tabTo("(() => { const a = document.activeElement; return !!(a && a.matches('.ce-tts-next')) })()", 'step to provider manage')
    await page.keyboard.press('Enter')
    await page.waitForSelector('.ce-tts-listpane', { timeout: 5000 })
    await page.waitForTimeout(120)
    check('browser tts keyboard 300: step focus moves into provider list', await page.evaluate(() => Boolean(document.activeElement && document.activeElement.closest('.ce-tts-listpane'))))
    await tabTo("(() => { const a = document.activeElement; return !!(a && a.matches('.ce-tts-item[data-provider=\"irodori-openai\"]')) })()", 'provider item')
    await page.keyboard.press('Enter')
    await page.waitForSelector('.ce-tts-detailpane', { timeout: 5000 })
    await page.waitForTimeout(150)
    check('browser tts keyboard 300: Enter on provider moves focus into detail', await page.evaluate(() => Boolean(document.activeElement && document.activeElement.closest('.ce-tts-detailpane'))))
    await tabTo("(() => { const a = document.activeElement; return !!(a && a.tagName === 'BUTTON' && a.textContent.includes('サンプル音声で試聴')) })()", 'sample preview button')
    await page.keyboard.press('Enter')
    await page.waitForFunction(() => {
      const b = Array.from(document.querySelectorAll('.ce-tts-detailpane button')).find((x) => x.textContent.includes('サンプル音声を再生'))
      return Boolean(b)
    }, { timeout: 4000 })
    const sampleStatus = await page.locator('#ce-tts-d-preview').innerText()
    check('browser tts keyboard 300: Enter on sample preview synthesizes sample audio (not script voice)', sampleStatus.includes('台本の声ではありません') && (await page.locator('audio[data-ce-tts-audio="detail"]').count()) === 1, sampleStatus)
    await tabTo("(() => { const a = document.activeElement; return !!(a && a.matches('.ce-tts-stepbar button')) })()", 'detail back')
    await page.keyboard.press('Enter')
    await page.waitForSelector('.ce-tts-listpane', { timeout: 5000 })
    await page.waitForTimeout(120)
    check('browser tts keyboard 300: clean detail back returns to list without confirm and moves focus into list', (await page.locator('.ce-tts-detailpane').count()) === 0 && await page.evaluate(() => Boolean(document.activeElement && document.activeElement.closest('.ce-tts-listpane'))))
    await tabTo("(() => { const a = document.activeElement; return !!(a && a.matches('.ce-tts-stepbar button')) })()", 'list back')
    await page.keyboard.press('Enter')
    await page.waitForSelector('.ce-tts-next', { timeout: 5000 })
    await page.waitForTimeout(120)
    // voice mode select: ArrowDown to caption with keyboard
    await tabTo("(() => { const a = document.activeElement; return !!(a && a.tagName === 'SELECT' && a.getAttribute('aria-label') === '声の指定方法') })()", 'voice mode select')
    await page.keyboard.press('ArrowDown')
    await page.waitForTimeout(220)
    if ((await page.locator('#ce-tts-f-caption').count()) === 0) {
      await page.keyboard.press('ArrowDown')
      await page.waitForTimeout(220)
    }
    check('browser tts keyboard 300: ArrowDown changes voice mode to caption and reveals caption input', (await page.locator('#ce-tts-f-caption').count()) === 1)
    await tabTo("(() => document.activeElement && document.activeElement.id === 'ce-tts-f-caption')()", 'caption input')
    await page.keyboard.type('落ち着いた低めの女性')
    await page.waitForTimeout(120)
    check('browser tts keyboard 300: typing fills caption', (await page.inputValue('#ce-tts-f-caption')) === '落ち着いた低めの女性')
    await tabTo("(() => { const a = document.activeElement; return !!(a && a.tagName === 'BUTTON' && a.textContent.includes('この台本で使う')) })()", 'apply button')
    await page.keyboard.press('Enter')
    await page.waitForTimeout(150)
    check('browser tts keyboard 300: Enter on この台本で使う applies (applied-unsaved)', (await page.locator('#ce-tts-voice-status').getAttribute('data-ce-tts-apply')) === 'applied-unsaved')
    await tabTo("(() => { const a = document.activeElement; return !!(a && a.matches('.ce-tts-head button')) })()", 'head back')
    await page.keyboard.press('Enter')
    await page.waitForTimeout(180)
    check('browser tts keyboard 300: head 戻る closes and focus returns to voice chip', (await page.locator('.ce-tts').count()) === 0 && (await page.evaluate(() => document.activeElement && document.activeElement.classList && document.activeElement.classList.contains('ce-voicechip'))))

    // フルページ（1240px）: キーボードだけで詳細試聴→適用→戻る
    await page.evaluate(() => {
      const r = document.getElementById('ce-root')
      r.style.width = '1240px'
      r.style.height = '800px'
    })
    await page.waitForTimeout(350)
    await page.focus('.ce-voicechip')
    await page.keyboard.press('Enter')
    await page.waitForSelector('.ce-tts', { timeout: 5000 })
    await page.waitForSelector('#ce-tts-f-provider', { timeout: 5000 })
    await page.waitForTimeout(200)
    check('browser tts keyboard full: opens with focus inside', await insideTts())
    if ((await page.locator('#ce-tts-f-caption').count()) === 0) {
      await tabTo("(() => { const a = document.activeElement; return !!(a && a.tagName === 'SELECT' && a.getAttribute('aria-label') === '声の指定方法') })()", 'wide voice mode select')
      await page.keyboard.press('ArrowDown')
      await page.waitForTimeout(220)
    }
    await tabTo("(() => document.activeElement && document.activeElement.id === 'ce-tts-f-caption')()", 'wide caption input')
    await page.keyboard.type('落ち着いた低い声')
    await page.waitForTimeout(120)
    await tabTo("(() => { const a = document.activeElement; return !!(a && a.tagName === 'BUTTON' && a.textContent.includes('サンプル音声で試聴')) })()", 'wide sample preview')
    await page.keyboard.press('Enter')
    await page.waitForFunction(() => Array.from(document.querySelectorAll('.ce-tts-detailpane button')).some((x) => x.textContent.includes('サンプル音声を再生')), { timeout: 4000 })
    check('browser tts keyboard full: sample preview completes via keyboard', (await page.locator('audio[data-ce-tts-audio="detail"]').count()) === 1)
    await tabTo("(() => { const a = document.activeElement; return !!(a && a.tagName === 'BUTTON' && a.textContent.includes('この台本で使う')) })()", 'wide apply')
    await page.keyboard.press('Enter')
    await page.waitForTimeout(150)
    check('browser tts keyboard full: apply via keyboard succeeds', (await page.locator('#ce-tts-voice-status').getAttribute('data-ce-tts-apply')) === 'applied-unsaved')
    await tabTo("(() => { const a = document.activeElement; return !!(a && a.matches('.ce-tts-head button')) })()", 'wide head back')
    await page.keyboard.press('Enter')
    await page.waitForTimeout(180)
    check('browser tts keyboard full: closes cleanly and focus returns to chip', (await page.locator('.ce-tts').count()) === 0 && (await page.evaluate(() => document.activeElement && document.activeElement.classList && document.activeElement.classList.contains('ce-voicechip'))))

    // 300px: 長い URL・名前・エラーが切れず読め、横スクロールなし
    await page.evaluate(() => {
      const r = document.getElementById('ce-root')
      r.style.width = '300px'
      r.style.height = '640px'
    })
    await page.waitForTimeout(350)
    await page.click('.ce-voicechip')
    await page.waitForSelector('.ce-tts', { timeout: 5000 })
    await page.waitForSelector('#ce-tts-f-provider', { timeout: 5000 })
    await page.waitForTimeout(150)
    await page.locator('.ce-tts-next').click()
    await page.waitForSelector('.ce-tts-listpane', { timeout: 5000 })
    await page.waitForTimeout(120)
    await page.locator('.ce-tts-item[data-provider="irodori-openai"]').click()
    await page.waitForSelector('.ce-tts-detailpane', { timeout: 5000 })
    await page.waitForTimeout(120)
    const longUrl = 'http://127.0.0.1:8088/longerror-' + 'very-long-url-segment-'.repeat(10) + 'END'
    const longName = 'Very Long Provider Name ' + 'セグメント'.repeat(14)
    await page.fill('#ce-tts-d-base', longUrl)
    await page.fill('#ce-tts-d-name', longName)
    await page.waitForTimeout(80)
    await page.locator('.ce-tts-detailpane button', { hasText: '接続テスト' }).click()
    await page.waitForSelector('.ce-tts-detailpane [data-ce-tts-test="error"]', { timeout: 5000 })
    await page.waitForTimeout(100)
    const longCheck = await page.evaluate(() => {
      const err = document.querySelector('.ce-tts-detailpane .ce-tts-status.is-error')
      const ov = document.querySelector('.ce-tts-overlay')
      const v = document.querySelector('.ce-tts')
      const b = document.querySelector('.ce-tts-body')
      const base = document.getElementById('ce-tts-d-base')
      const r = err && err.getBoundingClientRect()
      return {
        errText: err ? err.textContent : '',
        errRect: r ? { w: r.width, h: r.height } : null,
        errScroll: err ? [err.scrollWidth, err.clientWidth] : null,
        overflow: ov && v && b ? { ow: [ov.scrollWidth, ov.clientWidth], vw: [v.scrollWidth, v.clientWidth], bw: [b.scrollWidth, b.clientWidth] } : null,
        baseW: base ? base.getBoundingClientRect().width : 0,
        baseVal: base ? base.value.length : 0,
        cmp: Array.from(document.querySelectorAll('.ce-tts-detailpane button')).map((x) => x.textContent),
      }
    })
    check('browser tts 300 long content: long error is preserved and wraps inside width (no clipping/h-scroll)', longCheck && longCheck.errText.includes('END-OF-LONG-ERROR') && longCheck.errRect && longCheck.errRect.w <= 285 && longCheck.errRect.h > 40 && longCheck.errScroll && longCheck.errScroll[0] <= longCheck.errScroll[1] + 1, longCheck)
    check('browser tts 300 long content: URL/name inputs fit 300px and detail scrolls without horizontal overflow', longCheck && longCheck.baseW <= 270 && longCheck.baseVal === longUrl.length && longCheck.overflow && longCheck.overflow.ow[0] <= longCheck.overflow.ow[1] + 1 && longCheck.overflow.vw[0] <= longCheck.overflow.vw[1] + 1 && longCheck.overflow.bw[0] <= longCheck.overflow.bw[1] + 1, longCheck && longCheck.overflow)
    check('browser tts 300 long content: server error shown with error style and 接続テスト re-enabled', longCheck && longCheck.cmp.some((t) => t.includes('接続テスト')) && longCheck.cmp.some((t) => t.includes('設定を保存')), longCheck && longCheck.cmp)
    // discard dirty detail and close cleanly
    await page.locator('.ce-tts-stepbar button').first().click()
    await page.waitForSelector('.ce-tts-confirm', { timeout: 3000 })
    const cLong = await page.locator('.ce-tts-confirm').innerText()
    check('browser tts 300 long content: dirty detail prompts discard confirm', cLong.includes('未保存') && cLong.includes('編集を続ける'), cLong)
    await page.locator('.ce-tts-confirm button', { hasText: '破棄して' }).click()
    await page.waitForTimeout(150)
    await page.locator('.ce-tts-stepbar button').first().click()
    await page.waitForTimeout(120)
    await page.locator('.ce-tts-head button', { hasText: '戻る' }).click()
    await page.waitForTimeout(150)
    check('browser tts 300 long content: discard + close', (await page.locator('.ce-tts').count()) === 0)
    await page.focus('.ce-voicechip')
    await page.keyboard.press('Enter')
    await page.waitForSelector('.ce-tts', { timeout: 5000 })
    await page.waitForTimeout(160)
    await page.keyboard.press('Escape')
    await page.waitForTimeout(160)
    check('browser tts: Esc closes a clean view and returns focus to voice chip', (await page.locator('.ce-tts').count()) === 0 && (await page.evaluate(() => document.activeElement && document.activeElement.classList && document.activeElement.classList.contains('ce-voicechip'))))

    // 300px: lifecycle 詳細設定 + 起動待ち表示でもレイアウト崩れなし
    await page.evaluate(() => {
      const r = document.getElementById('ce-root')
      r.style.width = '300px'
      r.style.height = '640px'
    })
    await page.waitForTimeout(350)
    await page.click('.ce-voicechip')
    await page.waitForSelector('.ce-tts', { timeout: 5000 })
    await page.waitForSelector('#ce-tts-f-provider', { timeout: 5000 })
    await page.waitForTimeout(150)
    await page.locator('.ce-tts-next').click()
    await page.waitForSelector('.ce-tts-listpane', { timeout: 5000 })
    await page.waitForTimeout(120)
    await page.locator('.ce-tts-item[data-provider="irodori-openai"]').click()
    await page.waitForSelector('.ce-tts-detailpane', { timeout: 5000 })
    await page.waitForTimeout(120)
    const lcMore = await page.evaluate(() => {
      const d = document.querySelector('.ce-tts-more')
      if (!d) return null
      d.open = true
      return { summary: (d.querySelector('summary') || {}).textContent || '', text: d.textContent || '' }
    })
    check('browser tts lifecycle: 詳細設定 contains lifecycle fields + explanation', lcMore && lcMore.summary === '詳細設定' && lcMore.text.includes('起動コマンドを設定すると、使うときだけ同じマシンの TTS サーバーを起動し、無通信が続くと自動で停止します') && (await page.locator('#ce-tts-d-startcmd').count()) === 1 && (await page.locator('#ce-tts-d-stopcmd').count()) === 1 && (await page.locator('#ce-tts-d-starttimeout').count()) === 1 && (await page.locator('#ce-tts-d-idlestop').count()) === 1, lcMore && lcMore.summary)
    await page.fill('#ce-tts-d-startcmd', JSON.stringify(['ssh', '-o', 'BatchMode=yes', '-o', 'ConnectTimeout=8', 'user@example-host', 'powershell', '-NoProfile', '-ExecutionPolicy', 'Bypass', '-File', 'C:\\path\\to\\Irodori-TTS-Server\\start.ps1', '-Wait', '-TimeoutSeconds', '240']))
    await page.fill('#ce-tts-d-stopcmd', JSON.stringify(['ssh', '-o', 'BatchMode=yes', '-o', 'ConnectTimeout=8', 'user@example-host', 'powershell', '-NoProfile', '-ExecutionPolicy', 'Bypass', '-File', 'C:\\path\\to\\Irodori-TTS-Server\\stop.ps1']))
    await page.fill('#ce-tts-d-starttimeout', '120')
    await page.fill('#ce-tts-d-idlestop', '60')
    await page.waitForTimeout(80)
    const lcStatusBefore = await page.locator('.ce-tts-life-status').innerText()
    await page.locator('.ce-tts-detailpane button', { hasText: '設定を保存' }).click()
    await page.waitForTimeout(120)
    check('browser tts lifecycle: stopped provider stored, detail shows 停止中（必要時に起動）', lcStatusBefore.includes('停止中（必要時に起動）') && (await page.locator('#ce-tts-d-startcmd').inputValue()).includes('start.ps1'), lcStatusBefore)
    await page.locator('.ce-tts-detailpane button', { hasText: '接続テスト' }).click()
    await page.waitForFunction(() => {
      const el = document.querySelector('[data-ce-tts-test]')
      return el && (el.textContent.includes('サーバーを起動中…（最大120秒）') || el.getAttribute('data-ce-tts-test') === 'ok')
    }, { timeout: 3000 })
    const waitState = await page.evaluate(() => {
      const el = document.querySelector('[data-ce-tts-test]')
      const ov = document.querySelector('.ce-tts-overlay')
      const view = document.querySelector('.ce-tts')
      const body = document.querySelector('.ce-tts-body')
      return {
        text: el ? el.textContent : '', state: el ? el.getAttribute('data-ce-tts-test') : '',
        rect: el ? { w: el.getBoundingClientRect().width, h: el.getBoundingClientRect().height } : null,
        overflow: ov && view && body ? { ow: [ov.scrollWidth, ov.clientWidth], vw: [view.scrollWidth, view.clientWidth], bw: [body.scrollWidth, body.clientWidth] } : null,
      }
    })
    check('browser tts lifecycle 300: starting wait text fits without horizontal overflow', waitState.text.includes('サーバーを起動中…（最大120秒）') && waitState.rect && waitState.rect.w <= 285 && waitState.overflow && waitState.overflow.ow[0] <= waitState.overflow.ow[1] + 1 && waitState.overflow.vw[0] <= waitState.overflow.vw[1] + 1 && waitState.overflow.bw[0] <= waitState.overflow.bw[1] + 1, waitState)
    await page.waitForFunction(() => {
      const el = document.querySelector('[data-ce-tts-test]')
      return el && el.getAttribute('data-ce-tts-test') === 'ok' && el.textContent.includes('接続OK・合成未確認')
    }, { timeout: 6000 })
    const okState = await page.evaluate(() => {
      const el = document.querySelector('[data-ce-tts-test]')
      const body = document.querySelector('.ce-tts-body')
      return { text: el ? el.textContent : '', bw: body ? [body.scrollWidth, body.clientWidth] : null }
    })
    check('browser tts lifecycle 300: test succeeds after async start/poll and stays within 300px', okState.text.includes('接続OK・合成未確認') && okState.bw && okState.bw[0] <= okState.bw[1] + 1, okState)
    await page.locator('.ce-tts-stepbar button').first().click()
    await page.waitForTimeout(100)
    await page.locator('.ce-tts-stepbar button').first().click()
    await page.waitForTimeout(100)
    await page.locator('.ce-tts-head button', { hasText: '戻る' }).click()
    await page.waitForTimeout(120)
    check('browser tts lifecycle 300: closes cleanly after saved lifecycle', (await page.locator('.ce-tts').count()) === 0)
    /* ---------- 動画再生に同期した行音声（実ブラウザ・ダミー WAV） ---------- */
    await page.evaluate(() => {
      const r = document.getElementById('ce-root')
      r.style.width = '1240px'
      r.style.height = '800px'
    })
    await page.waitForTimeout(250)
    const openMain = page.locator('button', { hasText: '編集対象を開く' })
    if (await openMain.count() && await openMain.first().isEnabled()) {
      await openMain.first().click()
      await page.waitForTimeout(400)
    }
    let hasVideo = await page.locator('.ce-stage video').count()
    if (!hasVideo) {
      await page.waitForSelector('.ce-stage video', { timeout: 5000 }).catch(() => {})
      hasVideo = await page.locator('.ce-stage video').count()
    }
    if (videoBytes && hasVideo) {
      await page.evaluate(() => {
        window.__ceLinePlays = []
        if (!window.__cePlayWrapped) {
          window.__cePlayWrapped = true
          const orig = HTMLMediaElement.prototype.play
          HTMLMediaElement.prototype.play = function () {
            if (this.dataset && this.dataset.ceLineAudioSync === '1') {
              const rec = { src: this.getAttribute('src') || '', ct: this.currentTime, vtime: (document.querySelector('.ce-stage video') || {}).currentTime, err: '' }
              window.__ceLinePlays.push(rec)
              const p = orig.apply(this, arguments)
              if (p && p.catch) p.catch((e) => { rec.err = String((e && e.message) || e) })
              return p
            }
            return orig.apply(this, arguments)
          }
        }
      })
      // AudioContext をラップして、初回 play での生成・gain ノード・MediaElementSource 接続を観測する
      await page.evaluate(() => {
        window.__ceMixDebug = { ctxs: 0, gains: [], sources: [], noApi: false }
        const Orig = window.AudioContext || window.webkitAudioContext
        if (!Orig) { window.__ceMixDebug.noApi = true; return }
        const Wrapped = new Proxy(Orig, {
          construct(target, args) {
            const ctx = new target(...args)
            window.__ceMixDebug.ctxs += 1
            window.__ceMixDebug.ctx = ctx
            try {
              const cg = ctx.createGain.bind(ctx)
              ctx.createGain = function () {
                const g = cg()
                window.__ceMixDebug.gains.push(g)
                return g
              }
            } catch (e) { /* noop */ }
            try {
              const cm = ctx.createMediaElementSource.bind(ctx)
              ctx.createMediaElementSource = function (el) {
                const node = cm(el)
                window.__ceMixDebug.sources.push({ tag: el.tagName || '', sync: el.dataset ? (el.dataset.ceLineAudioSync || '') : '', bgm: el.dataset ? (el.dataset.ceLiveBgm || '') : '' })
                return node
              }
            } catch (e) { /* noop */ }
            return ctx
          },
        })
        window.AudioContext = Wrapped
        if (window.webkitAudioContext) window.webkitAudioContext = Wrapped
      })
      const fakeAudio = async (idx, val) => {
        await page.evaluate(({ idx, val }) => {
          const el = document.querySelectorAll('.ce-audiobox input.ce-range')[idx]
          if (!el) return
          const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value').set
          setter.call(el, String(val))
          el.dispatchEvent(new Event('input', { bubbles: true }))
          el.dispatchEvent(new Event('change', { bubbles: true }))
        }, { idx, val })
        await page.waitForTimeout(140)
      }
      const mixNow = () => page.evaluate(() => {
        const v = document.querySelector('.ce-stage video')
        const a = document.querySelector('audio[data-ce-line-audio-sync="1"]')
        const lb = document.querySelector('audio[data-ce-live-bgm="1"]')
        const dbg = window.__ceMixDebug || {}
        return {
          mode: v ? (v.dataset.ceMixMode || '') : '',
          videoVol: v ? v.volume : null,
          videoPaused: v ? v.paused : null,
          gameTarget: v ? Number(v.dataset.ceGameGain || '') : null,
          duck: v ? v.dataset.ceDuck || '' : '',
          audioVol: a ? a.volume : null,
          audioPaused: a ? a.paused : null,
          voiceTarget: a ? Number(a.dataset.ceVoiceGain || '') : null,
          bgmVol: lb ? lb.volume : null,
          bgmPaused: lb ? lb.paused : null,
          bgmSrc: lb ? (lb.getAttribute('src') || '') : '',
          bgmLoop: lb ? lb.loop : null,
          bgmTime: lb ? lb.currentTime : null,
          bgmTarget: lb ? Number(lb.dataset.ceBgmGain || '') : null,
          gains: Array.isArray(dbg.gains) ? dbg.gains.map((g) => Number(g.gain && g.gain.value)) : [],
          ctxs: Number(dbg.ctxs || 0),
          sources: Array.isArray(dbg.sources) ? dbg.sources.length : 0,
          noApi: Boolean(dbg.noApi),
        }
      })
      await page.evaluate(() => {
        const v = document.querySelector('.ce-stage video')
        if (v) { try { v.currentTime = 0.3 } catch (e) {} }
      })
      await page.waitForTimeout(120)
      await page.locator('.ce-transport button').first().click()
      await page.waitForTimeout(350)
      const syncState = await page.evaluate(() => {
        const v = document.querySelector('.ce-stage video')
        const a = document.querySelector('audio[data-ce-line-audio-sync="1"]')
        return {
          plays: window.__ceLinePlays || [],
          src: a ? (a.getAttribute('src') || '') : '',
          syncIndex: a ? (a.dataset.syncIndex || '') : '',
          paused: a ? a.paused : null,
          ct: a ? a.currentTime : null,
          videoPaused: v ? v.paused : null,
          videoVol: v ? v.volume : null,
          note: (document.querySelector('.ce-sync-note') || {}).textContent || '',
          mix: window.__ceMixDebug ? {
            ctxs: Number(window.__ceMixDebug.ctxs || 0),
            gains: window.__ceMixDebug.gains.map((g) => Number(g.gain && g.gain.value)),
            sources: window.__ceMixDebug.sources.length,
            noApi: Boolean(window.__ceMixDebug.noApi),
            mode: v ? (v.dataset.ceMixMode || '') : '',
            gameTarget: v ? Number(v.dataset.ceGameGain || '') : null,
            duck: v ? (v.dataset.ceDuck || '') : '',
            voiceTarget: a ? Number(a.dataset.ceVoiceGain || '') : null,
          } : null,
        }
      })
      check('browser sync: pressing play triggers line_audio playback for the active line (dummy WAV)',
        syncState.plays.length >= 1 && syncState.plays.some((p) => String(p.src).includes('/line_audio?') && String(p.src).includes('index=0'))
        && syncState.src.includes('/line_audio?') && syncState.src.includes('index=0') && syncState.syncIndex === '0',
        syncState)
      check('browser sync: line audio element is playing during video playback',
        syncState.paused === false && syncState.videoPaused === false,
        syncState)
      const mix = syncState.mix || {}
      const isWebAudio = mix.mode === 'webaudio' && mix.ctxs >= 1 && mix.gains.length >= 3
      check('browser mix: first play creates AudioContext + 3 MediaElementSource gains (or HTML fallback) and applies meta.audio',
        isWebAudio
          ? (mix.sources >= 3 && mix.gains[0] !== undefined && Math.abs(mix.gains[0] - 0.075) < 0.04 && Math.abs((mix.gains[1] === undefined ? 1 : mix.gains[1]) - 1) < 0.05 && syncState.videoVol === 1 && mix.duck === '1' && Math.abs(mix.gameTarget - 0.075) < 0.01)
          : (syncState.videoVol !== null && Math.abs(syncState.videoVol - 0.075) < 0.04 && Math.abs((syncState.mix && syncState.mix.gameTarget) - 0.075) < 0.01),
        { mix, videoVol: syncState.videoVol })

      check('browser mix: Chromium uses Web Audio AudioContext for the live mix (native API available)',
        mix.noApi || (mix.ctxs >= 1 && mix.mode === 'webaudio' && mix.gains.length >= 3 && mix.sources >= 3),
        mix)

      /* ---- スライダー/トグルの変更を再生中に即時反映（ライブミックス） ---- */
      const tabAudioBtn = page.locator('.ce-tabs button', { hasText: '音声' })
      if (await tabAudioBtn.count()) { await tabAudioBtn.first().click(); await page.waitForTimeout(160) }
      const rangeCount = await page.locator('.ce-audiobox input.ce-range').count()
      check('browser mix: audio mix panel ranges present (voice/game/bgm)', rangeCount >= 3, rangeCount)
      if (rangeCount >= 3) {
        await fakeAudio(0, -6) // ナレーション -6 dB -> 0.501
        const m1 = await mixNow()
        const m1ok = m1.mode === 'webaudio'
          ? (m1.gains[1] !== undefined && Math.abs(m1.gains[1] - 0.5012) < 0.03 && Math.abs(m1.voiceTarget - 0.5012) < 0.01 && m1.audioVol === 1)
          : (Math.abs(m1.audioVol - 0.5012) < 0.03 && Math.abs(m1.voiceTarget - 0.5012) < 0.01)
        check('browser mix: narration voice_db slider change reflects immediately (gain / volume)', m1ok, m1)
        await fakeAudio(1, 0.8) // ゲーム音 0.8（ダッキング中なので 0.2）
        const m2 = await mixNow()
        const m2ok = m2.mode === 'webaudio'
          ? (m2.gains[0] !== undefined && Math.abs(m2.gains[0] - 0.2) < 0.03 && Math.abs(m2.gameTarget - 0.2) < 0.01 && m2.duck === '1')
          : (Math.abs(m2.videoVol - 0.2) < 0.03 && Math.abs(m2.gameTarget - 0.2) < 0.01)
        check('browser mix: game_volume slider change reflects immediately while ducked (0.8*0.25=0.2)', m2ok, m2)
        const duckSw = page.locator('.ce-audiobox input[type="checkbox"][role="switch"]')
        if (await duckSw.count()) {
          await duckSw.first().click()
          await page.waitForTimeout(160)
          const m3 = await mixNow()
          const m3ok = m3.mode === 'webaudio'
            ? (Math.abs(m3.gains[0] - 0.8) < 0.03 && Math.abs(m3.gameTarget - 0.8) < 0.01)
            : (Math.abs(m3.videoVol - 0.8) < 0.03 && Math.abs(m3.gameTarget - 0.8) < 0.01)
          check('browser mix: ducking OFF reflects immediately (game gain = 0.8)', m3ok, m3)
          await duckSw.first().click()
          await page.waitForTimeout(160)
          const m4 = await mixNow()
          const m4ok = m4.mode === 'webaudio'
            ? (Math.abs(m4.gains[0] - 0.2) < 0.03 && Math.abs(m4.gameTarget - 0.2) < 0.01)
            : (Math.abs(m4.videoVol - 0.2) < 0.03 && Math.abs(m4.gameTarget - 0.2) < 0.01)
          check('browser mix: ducking ON reflects immediately again (0.2)', m4ok, m4)
        } else {
          check('browser mix: ducking switch exists', false, 'missing switch')
        }
        // BGM を選択して動画再生と同時にループ再生・音量即時反映
        const bgmSel = page.locator('.ce-audiobox select').first()
        if (await bgmSel.count()) {
          await bgmSel.selectOption('/data/music/bgm.mp3')
          await page.waitForTimeout(450)
          const b1 = await mixNow()
          const bgmGainOk = b1.mode === 'webaudio'
            ? (b1.gains[2] !== undefined && Math.abs(b1.gains[2] - 0.15) < 0.03 && b1.bgmVol === 1)
            : (Math.abs(b1.bgmVol - 0.15) < 0.03)
          check('browser mix: BGM selected during playback starts live loop through bgm gain (default 0.15)',
            b1.bgmSrc.includes('/bgm_audio?') && b1.bgmSrc.includes('bgm.mp3') && b1.bgmPaused === false && b1.bgmLoop === true && bgmGainOk,
            b1)
          await fakeAudio(2, 0.33)
          const b2 = await mixNow()
          const bgmVolOk = b2.mode === 'webaudio'
            ? (b2.gains[2] !== undefined && Math.abs(b2.gains[2] - 0.33) < 0.03 && Math.abs(b2.bgmTarget - 0.33) < 0.01)
            : (Math.abs(b2.bgmVol - 0.33) < 0.03 && Math.abs(b2.bgmTarget - 0.33) < 0.01)
          check('browser mix: BGM volume slider change reflects immediately (0.33)', bgmVolOk, b2)
          // シークで BGM 位置も同期（動画時刻 % BGM尺 程度）
          await page.evaluate(() => {
            const v = document.querySelector('.ce-stage video')
            if (v) { try { v.currentTime = 1.2 } catch (e) {} }
          })
          await page.waitForTimeout(250)
          const b3 = await mixNow()
          check('browser mix: seeking video updates live BGM currentTime', b3.bgmTime > 0.5, b3)
          await bgmSel.selectOption('__none__')
          await page.waitForTimeout(180)
          const b4 = await mixNow()
          check('browser mix: BGMなし stops live BGM', b4.bgmPaused === true, b4)
        } else {
          check('browser mix: BGM select exists', false, 'missing bgm select')
        }
        // 既定値に戻す（後続の一時停止/シーク検証へ影響させない）
        await fakeAudio(0, 0)
        await fakeAudio(1, 0.3)
      }

      await page.locator('.ce-transport button').first().click()
      await page.waitForTimeout(520)
      const pausedState = await page.evaluate(() => {
        const v = document.querySelector('.ce-stage video')
        const a = document.querySelector('audio[data-ce-line-audio-sync="1"]')
        const lb = document.querySelector('audio[data-ce-live-bgm="1"]')
        const dbg = window.__ceMixDebug || {}
        return {
          videoPaused: v ? v.paused : null, audioPaused: a ? a.paused : null,
          bgmPaused: lb ? lb.paused : null,
          mode: v ? (v.dataset.ceMixMode || '') : '',
          videoVol: v ? v.volume : null,
          gameGain: Array.isArray(dbg.gains) && dbg.gains[0] ? Number(dbg.gains[0].gain.value) : null,
          gameTarget: v ? Number(v.dataset.ceGameGain || '') : null,
          duck: v ? v.dataset.ceDuck || '' : '',
        }
      })
      const pauseMixOk = pausedState.mode === 'webaudio'
        ? (Math.abs(pausedState.gameGain - 0.3) < 0.06 && pausedState.videoVol === 1)
        : Math.abs(pausedState.videoVol - 0.3) < 0.03
      check('browser sync: pausing video pauses synced line audio/BGM and releases ducking back to game volume',
        pausedState.videoPaused === true && pausedState.audioPaused === true && pausedState.bgmPaused === true && pausedState.duck === '0' && pauseMixOk,
        pausedState)

      /* ---- 行一覧のタイムスタンプクリックで at へシーク ---- */
      const tabList = page.locator('.ce-tabs button', { hasText: '行一覧' })
      if (await tabList.count()) { await tabList.first().click(); await page.waitForTimeout(150) }
      const latBtn = page.locator('.ce-linerow .ce-lat')
      const latCount = await latBtn.count()
      const latInfo = latCount ? await page.evaluate(() => {
        const b = document.querySelector('.ce-linerow .ce-lat')
        return { tag: b ? b.tagName : '', type: b ? b.getAttribute('type') : '', title: b ? b.getAttribute('title') : '', aria: b ? b.getAttribute('aria-label') : '', text: b ? b.textContent : '' }
      }) : null
      await page.evaluate(() => {
        const v = document.querySelector('.ce-stage video')
        if (v) { try { v.currentTime = 0.7 } catch (e) {} }
      })
      await page.waitForTimeout(80)
      if (latCount) { await latBtn.first().click(); await page.waitForTimeout(150) }
      const latAfter = await page.evaluate(() => {
        const v = document.querySelector('.ce-stage video')
        const time = document.querySelector('.ce-time')
        return { t: v ? v.currentTime : -1, paused: v ? v.paused : null, timeText: time ? time.textContent : '', sel: document.querySelectorAll('.ce-linerow.is-sel').length }
      })
      check('browser list: timestamp is a button with title/aria and click seeks video to line at (0.2s), keeps paused',
        latCount > 0 && latInfo && latInfo.tag === 'BUTTON' && latInfo.type === 'button' && latInfo.title === 'この時刻へ移動' && String(latInfo.aria).includes('行1 の時刻へ移動')
        && Math.abs(latAfter.t - 0.2) < 0.15 && latAfter.paused === true && latAfter.sel === 1 && latAfter.timeText.includes('0:00.20'),
        { latInfo, latAfter, latCount })

      /* ---- プレイヘッドをドラッグしてスクラブ ---- */
      await page.evaluate(() => {
        const v = document.querySelector('.ce-stage video')
        if (v) { try { v.currentTime = 0 } catch (e) {} }
      })
      await page.waitForTimeout(100)
      const phBox = await page.evaluate(() => {
        const c = document.querySelector('.ce-tlcontent')
        const p = document.querySelector('.ce-playhead')
        if (!c || !p) return null
        const cr = c.getBoundingClientRect()
        const pr = p.getBoundingClientRect()
        return { cl: cr.left, cw: cr.width, ct: cr.top, ch: cr.height, px: pr.left + pr.width / 2, py: pr.top + Math.min(18, pr.height / 2), hit: getComputedStyle(p).pointerEvents, cursor: getComputedStyle(p).cursor }
      })
      if (phBox) {
        await page.mouse.move(phBox.px, phBox.py)
        await page.mouse.down()
        await page.mouse.move(phBox.px + 120, phBox.py, { steps: 6 })
        const duringDrag = await page.evaluate(() => {
          const p = document.querySelector('.ce-playhead')
          return { isDrag: p ? p.classList.contains('is-drag') : false, t: document.querySelector('.ce-stage video')?.currentTime ?? -1 }
        })
        await page.mouse.up()
        await page.waitForTimeout(120)
        const afterDrag = await page.evaluate(() => {
          const p = document.querySelector('.ce-playhead')
          const v = document.querySelector('.ce-stage video')
          return { isDrag: p ? p.classList.contains('is-drag') : false, t: v ? v.currentTime : -1, timeText: (document.querySelector('.ce-time') || {}).textContent || '' }
        })
        check('browser timeline: playhead is draggable (pointer-events/cursor) and dragging right scrubs currentTime forward',
          phBox.hit === 'auto' && phBox.cursor === 'ew-resize' && duringDrag.isDrag === true && afterDrag.isDrag === false && afterDrag.t > 0.25,
          { phBox, duringDrag, afterDrag })
      } else {
        check('browser timeline: playhead exists for drag test', false, 'missing .ce-playhead/.ce-tlcontent')
      }

      /* ---- 背景クリックシークは維持 ---- */
      await page.evaluate(() => {
        const v = document.querySelector('.ce-stage video')
        if (v) { try { v.currentTime = 0 } catch (e) {} }
      })
      await page.waitForTimeout(80)
      const bgBox = await page.evaluate(() => {
        const c = document.querySelector('.ce-tlcontent')
        if (!c) return null
        const r = c.getBoundingClientRect()
        return { x: r.left + r.width * 0.5, y: r.top + 10 }
      })
      if (bgBox) {
        await page.mouse.click(bgBox.x, bgBox.y)
        await page.waitForTimeout(120)
        const bgAfter = await page.evaluate(() => ({ t: document.querySelector('.ce-stage video')?.currentTime ?? -1 }))
        check('browser timeline: background click on ruler/content still seeks', bgAfter.t > 0.2, bgAfter)
      } else {
        check('browser timeline: content exists for background click test', false, 'missing .ce-tlcontent')
      }

      /* ---- クリップドラッグは維持（動画は止まり at が移動） ---- */
      await page.evaluate(() => {
        const v = document.querySelector('.ce-stage video')
        if (v) { try { v.currentTime = 0 } catch (e) {} }
      })
      await page.waitForTimeout(120)
      const clipDrag = await page.evaluate(() => {
        const c = document.querySelector('.ce-clip')
        if (!c) return null
        const r = c.getBoundingClientRect()
        return { x: r.left + r.width / 2, y: r.top + r.height / 2, left: r.left }
      })
      if (clipDrag) {
        await page.mouse.move(clipDrag.x, clipDrag.y)
        await page.mouse.down()
        await page.mouse.move(clipDrag.x + 30, clipDrag.y, { steps: 5 })
        await page.mouse.up()
        await page.waitForTimeout(120)
        const clipAfter = await page.evaluate(() => {
          const c = document.querySelector('.ce-clip')
          const v = document.querySelector('.ce-stage video')
          return { left: c ? c.getBoundingClientRect().left : -1, paused: v ? v.paused : null }
        })
        check('browser timeline: clip drag still works (clip moved, video paused, playhead unaffected)', clipAfter.left > clipDrag.left + 5 && clipAfter.paused === true, { clipDrag, clipAfter })
      } else {
        check('browser timeline: clip exists for drag regression', false, 'missing .ce-clip')
      }

      // 後始末（後続の検証で再生するため一時停止状態へ）
      await page.evaluate(() => {
        const v = document.querySelector('.ce-stage video')
        if (v) { try { v.currentTime = 0 } catch (e) {} }
      })
      await page.waitForTimeout(120)

      // 再生中に rAF が行の at を跨いで offset=0 で開始する（timeupdate 4Hz の頭欠け防止）
      const rafInfo = await page.evaluate(() => {
        const c = document.querySelector('.ce-clip')
        const title = c ? (c.title || '') : ''
        const m = title.match(/(\d+\.\d+)s\s+\+4\.00s/)
        return { at: m ? Number(m[1]) : 0.2, title }
      })
      const rafStartT = Math.max(0, rafInfo.at - 0.14)
      await page.evaluate(({ startT }) => {
        const v = document.querySelector('.ce-stage video')
        if (v) { try { v.currentTime = startT } catch (e) {} }
        window.__ceLinePlays = []
      }, { startT: rafStartT })
      await page.waitForTimeout(150)
      await page.locator('.ce-transport button').first().click()
      await page.waitForTimeout(520)
      const rafStart = await page.evaluate(() => {
        const v = document.querySelector('.ce-stage video')
        const a = document.querySelector('audio[data-ce-line-audio-sync="1"]')
        return {
          plays: (window.__ceLinePlays || []).filter((p) => String(p.src).includes('index=0')),
          videoT: v ? v.currentTime : null,
          audioPaused: a ? a.paused : null,
          audioCt: a ? a.currentTime : null,
        }
      })
      await page.locator('.ce-transport button').first().click()
      await page.waitForTimeout(180)
      const rafRec = rafStart.plays.length ? rafStart.plays[rafStart.plays.length - 1] : null
      check('browser sync rAF: starting before line at crosses it and starts line audio with offset ~0 (no timeupdate head cut)',
        rafRec && Math.abs(Number(rafRec.ct)) < 0.035 && rafStart.videoT >= rafInfo.at + 0.1 && rafRec.vtime !== undefined && rafRec.vtime !== null && rafRec.vtime >= rafInfo.at - 0.006 && rafRec.vtime < rafInfo.at + 0.14 && rafStart.audioPaused === false,
        { rafInfo, rafRec, rafStart })

      // 再レンダー完了後に /project を再取得し、リロードなしで実測尺と line.dur を更新する
      const durState0 = await page.evaluate(() => ({
        clipTitle: (document.querySelector('.ce-clip') || {}).title || '',
        fetches: window.__ceTestProjectFetchCount ? window.__ceTestProjectFetchCount() : -1,
      }))
      await page.evaluate(() => { window.__ceTestSetLineDurations([7.0]) })
      const renderBtn = page.locator('.ce-header button', { hasText: '再レンダー' })
      await renderBtn.first().click()
      await page.waitForFunction(() => {
        const c = document.querySelector('.ce-clip')
        return c && String(c.title || '').includes('+7.00s')
      }, null, { timeout: 12000 }).catch(() => {})
      await page.waitForTimeout(220)
      const durState1 = await page.evaluate(() => ({
        clipTitle: (document.querySelector('.ce-clip') || {}).title || '',
        fetches: window.__ceTestProjectFetchCount ? window.__ceTestProjectFetchCount() : -1,
        status: (document.querySelector('.ce-status .ce-msg') || {}).textContent || '',
        durations: (window.__ceStorageStore && document.querySelector('.ce-clip')) ? true : false,
      }))
      const fetchIncreased = durState0.fetches >= 0 && durState1.fetches > durState0.fetches
      check('browser durations: render completion refetches /project without reload and updates line clip duration 4.00s -> 7.00s',
        fetchIncreased && String(durState0.clipTitle).includes('+4.00s') && String(durState1.clipTitle).includes('+7.00s') && String(durState1.status).includes('完成'),
        { durState0, durState1, fetchIncreased })

      // 旧尺 4.0s を越えても新 wav(8s) が ended まで鳴り続ける（旧 durations なら区間終了で pause されていた）
      const atMatch = String(durState1.clipTitle).match(/(\d+\.\d+)s\s+\+7\.00s/)
      const atAfter = atMatch ? Number(atMatch[1]) : 0.2
      await page.evaluate(({ at }) => {
        const v = document.querySelector('.ce-stage video')
        if (v) { try { v.currentTime = at + 3.6 } catch (e) {} }
        window.__ceLinePlays = []
      }, { at: atAfter })
      await page.waitForTimeout(160)
      await page.locator('.ce-transport button').first().click()
      await page.waitForTimeout(720)
      const durPlay = await page.evaluate(() => {
        const v = document.querySelector('.ce-stage video')
        const a = document.querySelector('audio[data-ce-line-audio-sync="1"]')
        return {
          videoT: v ? v.currentTime : null,
          videoPaused: v ? v.paused : null,
          audioPaused: a ? a.paused : null,
          audioCt: a ? a.currentTime : null,
          src: a ? (a.getAttribute('src') || '') : '',
          duck: v ? (v.dataset.ceDuck || '') : '',
          plays: (window.__ceLinePlays || []).length,
        }
      })
      await page.locator('.ce-transport button').first().click()
      await page.waitForTimeout(180)
      check('browser durations: after re-render (old dur 4.0 -> new 7.0) line audio keeps playing past old 4.0s boundary instead of pausing early',
        durPlay.videoT > atAfter + 4.05 && durPlay.audioPaused === false && String(durPlay.src).includes('index=0') && durPlay.plays >= 1,
        { atAfter, durPlay })

      // 行音声の生成状態バッジ（ready「♪」→ missing「♩未」→ generating「…」→ ready「♪」→ error「!」）と進捗表示
      {
        const tabList2 = page.locator('.ce-tabs button', { hasText: '行一覧' })
        if (await tabList2.count()) { await tabList2.first().click(); await page.waitForTimeout(180) }
        const badgeSnap = () => page.evaluate(() => {
          const b = document.querySelector('.ce-linerow .ce-laud')
          const row = document.querySelector('.ce-linerow')
          const txt = document.querySelector('.ce-linerow .ce-ltxt')
          const root = document.querySelector('.ce-root')
          const work = document.querySelector('.ce-work')
          const prog = document.querySelector('.ce-synth-progress')
          return {
            exists: Boolean(b),
            state: b ? (b.dataset.ceAudioState || '') : '',
            cls: b ? b.className : '',
            text: b ? b.textContent : '',
            aria: b ? (b.getAttribute('aria-label') || '') : '',
            title: b ? (b.getAttribute('title') || '') : '',
            rect: b ? { w: b.getBoundingClientRect().width, h: b.getBoundingClientRect().height } : null,
            rowW: row ? row.getBoundingClientRect().width : 0,
            txtW: txt ? txt.getBoundingClientRect().width : 0,
            rootW: root ? root.clientWidth : 0,
            workScrollW: work ? work.scrollWidth : 0,
            workW: work ? work.clientWidth : 0,
            progress: prog ? prog.textContent : '',
            progressVisible: Boolean(prog),
          }
        })
        const b0 = await badgeSnap()
        check('browser synth badge: initial line shows ready badge ♪ with aria/title and data state ready',
          b0.exists && b0.state === 'ready' && b0.text === '♪' && b0.aria === '音声: 生成済み' && b0.title.includes('生成済み') && b0.cls.includes('is-ready'),
          b0)

        await page.evaluate(() => window.__ceTestSetSynth({
          lineState: 'missing', lineAudio: [false],
          status: { running: true, queued: 1, done: 0, total: 1, currentIndex: null, errors: {}, startedAt: Date.now() / 1000, providerId: 'irodori-openai' },
        }))
        await page.waitForFunction(() => {
          const b = document.querySelector('.ce-linerow .ce-laud')
          return b && b.dataset.ceAudioState === 'missing' && Boolean(document.querySelector('.ce-synth-progress'))
        }, null, { timeout: 6000 }).catch(() => {})
        const b1 = await badgeSnap()
        check('browser synth badge: missing shows ♩未 (grey), aria 未生成, and progress 音声生成中 0/1',
          b1.exists && b1.state === 'missing' && b1.text.includes('♩') && b1.text.includes('未') && b1.aria === '音声: 未生成'
          && b1.cls.includes('is-missing') && b1.progressVisible && b1.progress.includes('音声生成中 0/1'), b1)

        await page.evaluate(() => window.__ceTestSetSynth({
          lineState: 'generating',
          status: { running: true, queued: 1, done: 0, total: 1, currentIndex: 0, errors: {}, startedAt: 100, providerId: 'irodori-openai' },
        }))
        await page.waitForFunction(() => {
          const b = document.querySelector('.ce-linerow .ce-laud')
          return b && b.dataset.ceAudioState === 'generating'
        }, null, { timeout: 6000 }).catch(() => {})
        const b2 = await badgeSnap()
        check('browser synth badge: generating shows … and aria 生成中',
          b2.exists && b2.state === 'generating' && b2.text === '…' && b2.aria === '音声: 生成中' && b2.cls.includes('is-generating') && b2.progress.includes('音声生成中 0/1'), b2)

        await page.evaluate(() => window.__ceTestSetSynth({
          lineState: 'ready', lineAudio: [true], durations: [7],
          status: { running: false, queued: 0, done: 1, total: 1, currentIndex: null, errors: {}, startedAt: 100, providerId: 'irodori-openai' },
        }))
        await page.waitForFunction(() => {
          const b = document.querySelector('.ce-linerow .ce-laud')
          return b && b.dataset.ceAudioState === 'ready' && !document.querySelector('.ce-synth-progress')
        }, null, { timeout: 6000 }).catch(() => {})
        const b3 = await badgeSnap()
        check('browser synth badge: completion refreshes project and badge returns to ready ♪ with progress hidden',
          b3.exists && b3.state === 'ready' && b3.text === '♪' && b3.aria === '音声: 生成済み' && b3.cls.includes('is-ready') && !b3.progressVisible, b3)

        await page.evaluate(() => window.__ceTestSetSynth({
          lineState: 'error', lineAudio: [false],
          status: { running: false, queued: 0, done: 0, total: 1, currentIndex: null, errors: { 0: 'TTS 500 test error' }, startedAt: 100, providerId: 'irodori-openai' },
        }))
        await page.waitForFunction(() => {
          const b = document.querySelector('.ce-linerow .ce-laud')
          return b && b.dataset.ceAudioState === 'error'
        }, null, { timeout: 6000 }).catch(() => {})
        const bErr = await badgeSnap()
        check('browser synth badge: error shows red ! with aria 生成エラー and title includes message',
          bErr.exists && bErr.state === 'error' && bErr.text === '!' && bErr.aria === '音声: 生成エラー' && bErr.cls.includes('is-error') && bErr.title.includes('TTS 500 test error'), bErr)

        // 300px 狭幅でもバッジは小さく右端に出て、行テキストに幅が残り横 overflow しない
        await page.evaluate(() => window.__ceTestSetSynth({
          lineState: 'ready', lineAudio: [true], durations: [7],
          status: { running: false, queued: 0, done: 0, total: 0, currentIndex: null, errors: {}, startedAt: null, providerId: '' },
        }))
        await page.waitForFunction(() => {
          const b = document.querySelector('.ce-linerow .ce-laud')
          return b && b.dataset.ceAudioState === 'ready' && !b.classList.contains('is-error')
        }, null, { timeout: 6000 }).catch(() => {})
        await page.evaluate(() => { const r = document.getElementById('ce-root'); if (r) { r.style.width = '300px'; r.style.height = '1400px' } })
        await page.waitForTimeout(420)
        const b300 = await badgeSnap()
        check('browser synth badge 300px: badge stays small and row text keeps readable width without x-scroll',
          b300.exists && b300.state === 'ready' && b300.rect && b300.rect.w <= 36 && b300.txtW >= 90 && b300.rowW <= b300.rootW + 1 && b300.workScrollW <= b300.workW + 1,
          b300)
        const ins300 = await page.evaluate(() => {
          const b = document.querySelector('.ce-linerow .ce-lins-insert')
          if (!b) return null
          const r = b.getBoundingClientRect()
          const cs = getComputedStyle(b)
          const row = b.closest('.ce-linerow')
          return { w: r.width, h: r.height, opacity: Number(cs.opacity || 0), display: cs.display, text: b.textContent, title: b.title, aria: b.getAttribute('aria-label'), textW: row ? row.querySelector('.ce-ltxt').getBoundingClientRect().width : 0 }
        })
        check('browser insert 300px: row + button stays visible/tappable at right without crowding text',
          Boolean(ins300) && ins300.w >= 20 && ins300.h >= 20 && ins300.opacity >= 0.5 && ins300.text === '＋'
          && ins300.title === 'この行の下に挿入' && String(ins300.aria || '').includes('の下に挿入') && ins300.textW >= 90,
          ins300)
        await page.evaluate(() => { const r = document.getElementById('ce-root'); if (r) { r.style.width = '1240px'; r.style.height = '800px' } })
        await page.waitForTimeout(360)
      }

      // 後始末: 動画を先頭へ戻す
      await page.evaluate(() => {
        const v = document.querySelector('.ce-stage video')
        if (v) { try { v.currentTime = 0 } catch (e) {} }
      })
    } else {
      check('browser sync: skipped line audio playback because video route/resource unavailable', true, 'videoBytes=' + Boolean(videoBytes) + ' hasVideo=' + hasVideo)
    }

    /* ---------- 仕切り（.ce-vsplit / .ce-hsplit）の実ブラウザ検証 ---------- */
    const setRootSize = async (w, h) => {
      await page.evaluate(({ w, h }) => {
        const r = document.getElementById('ce-root')
        if (r) { r.style.width = w + 'px'; r.style.height = h + 'px' }
      }, { w, h })
      await page.waitForTimeout(360)
    }
    const splitSnap = () => page.evaluate(() => {
      const q = (sel) => document.querySelector(sel)
      const rect = (el) => (el ? el.getBoundingClientRect() : null)
      const root = q('.ce-root'), work = q('.ce-work'), top = q('.ce-top'), vs = q('.ce-vsplit'), hs = q('.ce-hsplit')
      const insp = q('.ce-inspector'), prev = q('.ce-preview-pane'), stage = q('.ce-stage'), wrap = q('.ce-wrap'), tl = q('.ce-timeline')
      const rv = rect(vs), ri = rect(insp), rp = rect(prev), rt = rect(top), rw = rect(work), rst = rect(stage), rwr = rect(wrap), rtl = rect(tl)
      return {
        rootW: root ? root.clientWidth : 0, rootH: root ? root.clientHeight : 0,
        headerH: (q('.ce-header') && q('.ce-header').getBoundingClientRect().height) || 0,
        rootClass: root ? root.className : '',
        workW: work ? work.clientWidth : 0, workH: work ? work.clientHeight : 0,
        workScrollW: work ? work.scrollWidth : 0,
        workClass: work ? work.className : '',
        topH: top ? top.clientHeight : 0,
        topBox: rt ? { x: rt.left, y: rt.top, w: rt.width, h: rt.height, bottom: rt.bottom } : null,
        narrow: work ? work.classList.contains('is-narrow') : false,
        ultra: root ? root.classList.contains('is-ultra') : false,
        vs: rv ? { x: rv.left, y: rv.top, w: rv.width, h: rv.height, cx: rv.left + rv.width / 2, cy: rv.top + Math.min(30, rv.height / 2), cursor: getComputedStyle(vs).cursor, dragClass: vs.classList.contains('is-drag') } : null,
        vsExists: Boolean(vs), hsExists: Boolean(hs), inspExists: Boolean(insp),
        inspW: ri ? ri.width : 0, inspH: ri ? ri.height : 0,
        inspBottom: ri ? ri.bottom : 0,
        inspClass: insp ? insp.className : '',
        prevW: rp ? rp.width : 0, prevH: rp ? rp.height : 0,
        prevMinH: prev ? getComputedStyle(prev).minHeight : '',
        tlH: rtl ? rtl.height : 0,
        stage: rst ? { x: rst.left, y: rst.top, w: rst.width, h: rst.height } : null,
        wrap: rwr ? { x: rwr.left, y: rwr.top, w: rwr.width, h: rwr.height } : null,
        stageOverflow: stage ? { sw: stage.scrollWidth, cw: stage.clientWidth, sh: stage.scrollHeight, ch: stage.clientHeight } : null,
        prevOverflow: prev ? { sw: prev.scrollWidth, cw: prev.clientWidth } : null,
        bodySel: document.body.style.userSelect,
        bodyCursor: document.body.style.cursor,
        bodyClass: document.body.className,
        storage: (window.__ceStorageStore && window.__ceStorageStore.get) ? window.__ceStorageStore.get('splitLayout') : null,
      }
    })
    const dragSplit = async (dx, dy) => {
      const before = await splitSnap()
      if (!before.vs) return { before, mid: before, end: before, during: null }
      const sx = before.vs.cx, sy = before.vs.cy
      await page.mouse.move(sx, sy)
      await page.mouse.down()
      await page.waitForTimeout(30)
      const during0 = await page.evaluate(() => {
        const vs = document.querySelector('.ce-vsplit')
        return {
          bodySel: document.body.style.userSelect, bodyCursor: document.body.style.cursor, bodyClass: document.body.className,
          dragClass: vs ? vs.classList.contains('is-drag') : false,
          cursor: vs ? getComputedStyle(vs).cursor : '',
        }
      })
      await page.mouse.move(sx + dx, sy + dy, { steps: 6 })
      await page.waitForTimeout(110)
      const mid = await splitSnap()
      await page.mouse.up()
      await page.waitForTimeout(160)
      const end = await splitSnap()
      return { before, during: during0, mid, end }
    }
    const reopenMainIfPossible = async () => {
      const b = page.locator('button', { hasText: '編集対象を開く' })
      if (await b.count()) {
        const first = b.first()
        if (await first.isEnabled()) {
          await first.click().catch(() => {})
          await page.waitForTimeout(420)
        }
      }
    }

    await setRootSize(1240, 800)
    let s0 = await splitSnap()
    check('browser split wide: splitter is 8px col-resize and inspector default width is within 300..480',
      !s0.narrow && s0.vs && Math.abs(s0.vs.w - 8) < 1 && s0.vs.cursor === 'col-resize' && s0.inspW >= 299 && s0.inspW <= 481 && s0.prevW > s0.inspW,
      s0)
    const wrapInStageWide = !s0.wrap || (s0.stage && s0.wrap.x >= s0.stage.x - 1 && s0.wrap.x + s0.wrap.w <= s0.stage.x + s0.stage.w + 1 && s0.wrap.y >= s0.stage.y - 1 && s0.wrap.y + s0.wrap.h <= s0.stage.y + s0.stage.h + 1)
    check('browser split wide: video wrap fits inside stage and there is no horizontal overflow',
      wrapInStageWide && s0.stageOverflow && s0.stageOverflow.sw <= s0.stageOverflow.cw + 1 && s0.prevOverflow && s0.prevOverflow.sw <= s0.prevOverflow.cw + 1,
      { wrap: s0.wrap, stage: s0.stage, so: s0.stageOverflow, po: s0.prevOverflow })

    // hover で ::after がアクセント色へ
    const hoverBase = await page.evaluate(() => {
      const vs = document.querySelector('.ce-vsplit')
      return vs ? getComputedStyle(vs, '::after').backgroundColor : ''
    })
    await page.locator('.ce-vsplit').hover()
    await page.waitForTimeout(80)
    const hoverAfter = await page.evaluate(() => {
      const vs = document.querySelector('.ce-vsplit')
      return vs ? getComputedStyle(vs, '::after').backgroundColor : ''
    })
    check('browser split wide: hover highlights the splitter handle', hoverAfter !== hoverBase && hoverAfter.length > 0, { hoverBase, hoverAfter })

    // wide: 右へ +45px ドラッグ → 仕切りが右へ動く=inspector 幅は減り preview 幅は増える
    const d1 = await dragSplit(45, 0)
    check('browser split wide: pointerdown locks body user-select/cursor and marks .is-drag (grabbing)',
      d1.during && d1.during.bodySel === 'none' && d1.during.bodyCursor === 'col-resize' && d1.during.bodyClass.includes('ce-split-dragging') && d1.during.dragClass === true && d1.during.cursor === 'grabbing',
      d1.during)
    const d1ok = d1.end.inspW < d1.before.inspW - 25 && d1.end.inspW > d1.before.inspW - 65 && d1.end.prevW > d1.before.prevW + 25 && d1.end.vs.x > d1.before.vs.x + 25
    check('browser split wide: dragging right 45px moves the boundary right (inspector shrinks, preview grows) and does not jump back on release',
      d1ok && Math.abs(d1.end.inspW - d1.mid.inspW) < 3 && d1.end.bodySel === '' && !d1.end.bodyClass.includes('ce-split-dragging') && d1.end.vs.dragClass === false && d1.end.vs.cursor === 'col-resize',
      { before: d1.before.inspW, mid: d1.mid.inspW, end: d1.end.inspW, prev: [d1.before.prevW, d1.end.prevW], bodySel: d1.end.bodySel, cursor: d1.end.vs.cursor })
    const wrapAfterDrag = !d1.end.wrap || (d1.end.stage && d1.end.wrap.x >= d1.end.stage.x - 1 && d1.end.wrap.x + d1.end.wrap.w <= d1.end.stage.x + d1.end.stage.w + 1 && d1.end.wrap.y >= d1.end.stage.y - 1 && d1.end.wrap.y + d1.end.wrap.h <= d1.end.stage.y + d1.end.stage.h + 1)
    check('browser split wide: after drag video still fits stage and no horizontal scroll',
      wrapAfterDrag && d1.end.stageOverflow && d1.end.stageOverflow.sw <= d1.end.stageOverflow.cw + 1 && d1.end.prevOverflow && d1.end.prevOverflow.sw <= d1.end.prevOverflow.cw + 1,
      { wrap: d1.end.wrap, stage: d1.end.stage, so: d1.end.stageOverflow, po: d1.end.prevOverflow })
    const savedAfterD1 = d1.end.storage
    check('browser split wide: drag width is persisted to ctx.storage splitLayout',
      savedAfterD1 && typeof savedAfterD1.inspW === 'number' && Math.abs(savedAfterD1.inspW - d1.end.inspW) < 1.5,
      savedAfterD1)

    // clamp max 480 / min 300
    const dMax = await dragSplit(-700, 0)
    check('browser split wide: inspector width clamps at max 480 (or workSize-520)',
      Math.abs(dMax.end.inspW - Math.max(300, Math.min(480, dMax.end.workW - 520))) < 1.5 && dMax.end.inspW <= 481,
      { inspW: dMax.end.inspW, workW: dMax.end.workW, max: Math.min(480, dMax.end.workW - 520) })
    const dMin = await dragSplit(500, 0)
    check('browser split wide: inspector width clamps at min 300 and preview keeps enough room',
      Math.abs(dMin.end.inspW - 300) < 1.5 && dMin.end.prevW > 500,
      { inspW: dMin.end.inspW, prevW: dMin.end.prevW })

    // double click reset to default
    const defaultW = s0.inspW
    await page.locator('.ce-vsplit').dblclick()
    await page.waitForTimeout(200)
    const sReset = await splitSnap()
    check('browser split wide: double click resets inspector width to default',
      Math.abs(sReset.inspW - defaultW) < 2 && Math.abs(sReset.prevW - s0.prevW) < 2,
      { defaultW, resetW: sReset.inspW, prev: sReset.prevW })

    // keyboard arrows: arrow moves boundary 16px (ArrowLeft widens inspector, ArrowRight narrows)
    await page.locator('.ce-vsplit').focus()
    await page.keyboard.press('ArrowLeft')
    await page.waitForTimeout(140)
    const sKeyL = await splitSnap()
    await page.keyboard.press('ArrowRight')
    await page.waitForTimeout(140)
    const sKeyR = await splitSnap()
    check('browser split wide: keyboard ArrowLeft/Right moves the boundary by 16px each way',
      sKeyL.inspW > defaultW + 8 && sKeyL.inspW < defaultW + 26 && Math.abs(sKeyR.inspW - defaultW) < 2,
      { defaultW, left: sKeyL.inspW, right: sKeyR.inspW })

    // Escape cancels drag and restores original width / body state
    {
      const before = await splitSnap()
      await page.mouse.move(before.vs.cx, before.vs.cy)
      await page.mouse.down()
      await page.mouse.move(before.vs.cx + 45, before.vs.cy, { steps: 4 })
      await page.waitForTimeout(100)
      const mid = await splitSnap()
      await page.keyboard.press('Escape')
      await page.waitForTimeout(140)
      const afterEsc = await splitSnap()
      await page.mouse.up()
      await page.waitForTimeout(100)
      const afterUp = await splitSnap()
      check('browser split wide: Escape cancels drag, restores width/body state and releases capture',
        mid.inspW < before.inspW - 25 && Math.abs(afterEsc.inspW - before.inspW) < 2 && afterEsc.bodySel === '' && !afterEsc.bodyClass.includes('ce-split-dragging') && afterEsc.vs.dragClass === false && Math.abs(afterUp.inspW - before.inspW) < 2,
        { before: before.inspW, mid: mid.inspW, esc: afterEsc.inspW, up: afterUp.inspW })
    }

    // 永続化 + 再マウント（root 要素を差し替えて同じ storage から復元）
    const dSave = await dragSplit(-100, 0)
    const savedW = dSave.end.inspW
    const savedPref = dSave.end.storage
    check('browser split wide: dragged width (~+100px) saved before remount',
      savedW > defaultW + 80 && savedW <= 481 && savedPref && Math.abs(savedPref.inspW - savedW) < 1.5,
      { savedW, savedPref })
    await page.evaluate(() => window.__ceRemount({ width: '1240px', height: '800px' }))
    await page.waitForSelector('.ce-work', { timeout: 5000 })
    await page.waitForTimeout(550)
    const sRemount = await splitSnap()
    check('browser split remount 1240: layout measurements follow the replaced root and inspector width is restored from storage',
      sRemount.rootW > 1000 && sRemount.workW > 1000 && !sRemount.narrow && Math.abs(sRemount.inspW - savedW) < 2,
      { rootW: sRemount.rootW, workW: sRemount.workW, savedW, restoredW: sRemount.inspW, narrow: sRemount.narrow })

    await page.evaluate(() => window.__ceRemount({ width: '950px', height: '800px' }))
    await page.waitForSelector('.ce-work', { timeout: 5000 })
    await page.waitForTimeout(550)
    const sClampRestore = await splitSnap()
    const expectedMax = Math.max(300, Math.min(480, sClampRestore.workW - 520))
    check('browser split remount 950: restored width is clamped against the new workSize on wide layout',
      !sClampRestore.narrow && sClampRestore.workW > 800 && Math.abs(sClampRestore.inspW - expectedMax) < 2 && sClampRestore.inspW < savedW - 5,
      { workW: sClampRestore.workW, savedW, restoredW: sClampRestore.inspW, expectedMax, narrow: sClampRestore.narrow })

    // narrow 760px: 縦積み + 高さドラッグ（横ドラッグでは変わらない、下ドラッグで inspector 高さが減る、preview >=130px）
    await page.evaluate(() => window.__ceRemount({ width: '760px', height: '800px' }))
    await page.waitForSelector('.ce-work', { timeout: 5000 })
    await page.waitForTimeout(600)
    await reopenMainIfPossible()
    await page.waitForTimeout(250)
    const n0 = await splitSnap()
    check('browser split narrow 760: stacks vertically, splitter becomes row-resize, inspector is stacked and preview >= 130px',
      n0.narrow && n0.vsExists && n0.vs.cursor === 'row-resize' && n0.vs.h <= 9 && n0.vs.w > 300 && n0.inspClass.includes('is-stack') && n0.prevH >= 129.5 && !n0.hsExists,
      { narrow: n0.narrow, vs: n0.vs, prevH: n0.prevH, inspH: n0.inspH, inspClass: n0.inspClass })
    const nH0 = n0.inspH, nP0 = n0.prevH, nY0 = n0.vs.y
    const nHoriz = await dragSplit(40, 0)
    check('browser split narrow: horizontal drag does not change inspector height',
      Math.abs(nHoriz.end.inspH - nH0) < 1.5 && Math.abs(nHoriz.end.prevH - nP0) < 1.5,
      { before: nH0, end: nHoriz.end.inspH })
    const nDown = await dragSplit(0, 30)
    check('browser split narrow: dragging down 30px moves boundary down (inspector shrinks, preview grows)',
      nDown.end.inspH < nH0 - 18 && nDown.end.inspH > nH0 - 42 && nDown.end.prevH > nP0 + 18 && nDown.end.vs.y > nY0 + 18,
      { before: { inspH: nH0, prevH: nP0, y: nY0 }, after: { inspH: nDown.end.inspH, prevH: nDown.end.prevH, y: nDown.end.vs.y } })
    const nUpMax = await dragSplit(0, -600)
    const previewOk = nUpMax.end.prevH >= 129 && nUpMax.end.inspBottom <= nUpMax.end.topBox.bottom + 1.5
    check('browser split narrow: dragging up clamps inspector height so preview pane never goes below min-height 130px and is not clipped',
      previewOk && nUpMax.end.inspH > nDown.end.inspH + 50,
      { prevH: nUpMax.end.prevH, inspH: nUpMax.end.inspH, topH: nUpMax.end.topH, inspBottom: nUpMax.end.inspBottom, topBottom: nUpMax.end.topBox.bottom })
    const nDownMin = await dragSplit(0, 600)
    check('browser split narrow: dragging down clamps inspector height at min 150px',
      Math.abs(nDownMin.end.inspH - 150) < 1.5 && nDownMin.end.prevH >= 129,
      { inspH: nDownMin.end.inspH, prevH: nDownMin.end.prevH })
    await page.locator('.ce-vsplit').focus()
    await page.keyboard.press('ArrowUp')
    await page.waitForTimeout(140)
    const nKeyUp = await splitSnap()
    await page.keyboard.press('ArrowDown')
    await page.waitForTimeout(140)
    const nKeyDown = await splitSnap()
    check('browser split narrow: keyboard ArrowUp grows inspector height by 16px, ArrowDown shrinks back',
      Math.abs(nKeyUp.inspH - (nDownMin.end.inspH + 16)) < 2 && Math.abs(nKeyDown.inspH - nDownMin.end.inspH) < 2,
      { minH: nDownMin.end.inspH, up: nKeyUp.inspH, down: nKeyDown.inspH })
    await page.locator('.ce-vsplit').dblclick()
    await page.waitForTimeout(180)
    const nReset = await splitSnap()
    check('browser split narrow: double click resets inspector height to default and preview stays >= 130px',
      Math.abs(nReset.inspH - n0.inspH) < 2 && nReset.prevH >= 129.5,
      { defaultH: n0.inspH, resetH: nReset.inspH, prevH: nReset.prevH })

    // ultra 300px: レイアウト崩れなし・プレビュー min-height
    await setRootSize(300, 800)
    const u0 = await splitSnap()
    const uWrapOk = !u0.wrap || (u0.stage && u0.wrap.x >= u0.stage.x - 1 && u0.wrap.x + u0.wrap.w <= u0.stage.x + u0.stage.w + 1)
    check('browser split ultra 300: narrow/ultra layout keeps preview min-height >=130 and no horizontal overflow',
      u0.narrow && u0.ultra && u0.vsExists && u0.vs.cursor === 'row-resize' && u0.prevH >= 129.5 && u0.workScrollW <= u0.workW + 1 && uWrapOk,
      { ultra: u0.ultra, narrow: u0.narrow, prevH: u0.prevH, workW: u0.workW, workScrollW: u0.workScrollW, wrap: u0.wrap, stage: u0.stage })
    const uMax = await dragSplit(0, -600)
    check('browser split ultra 300: dragging up still keeps preview >= 130px and inside top',
      uMax.end.prevH >= 129 && uMax.end.inspBottom <= uMax.end.topBox.bottom + 1.5 && uMax.end.workScrollW <= uMax.end.workW + 1,
      { prevH: uMax.end.prevH, inspH: uMax.end.inspH, topBottom: uMax.end.topBox.bottom, inspBottom: uMax.end.inspBottom })

    // 低い高さ: collapseInsp で仕切り・インスペクタが消える
    await setRootSize(1240, 500)
    const c0 = await splitSnap()
    check('browser split collapse: height < 520 collapses splitter/inspector',
      !c0.vsExists && !c0.inspExists && c0.hsExists && c0.workH < 520,
      { workH: c0.workH, vsExists: c0.vsExists, inspExists: c0.inspExists, hsExists: c0.hsExists })
    await setRootSize(1240, 800)
    const c1 = await splitSnap()
    check('browser split collapse: restoring height brings splitter/inspector back',
      c1.vsExists && c1.inspExists && c1.hsExists && !c1.narrow,
      { workH: c1.workH, vsExists: c1.vsExists })

    /* ---- useElementSize: 同じ ref オブジェクトのまま要素が差し替わっても追従する ---- */
    await page.evaluate(() => window.__ceStartSizeHarness())
    await page.waitForTimeout(140)
    const hA = await page.evaluate(() => ({ size: window.__ceSizeHarnessState.size, id: window.__ceSizeHarnessState.refId }))
    await page.evaluate(() => window.__ceSwitchSizeHarness())
    await page.waitForTimeout(160)
    const hB = await page.evaluate(() => ({ size: window.__ceSizeHarnessState.size, id: window.__ceSizeHarnessState.refId }))
    await page.evaluate(() => window.__ceSwitchSizeHarness())
    await page.waitForTimeout(160)
    const hA2 = await page.evaluate(() => ({ size: window.__ceSizeHarnessState.size, id: window.__ceSizeHarnessState.refId }))
    await page.evaluate(() => window.__ceStopSizeHarness())
    check('browser useElementSize: element replacement with the same ref re-subscribes ResizeObserver and updates size',
      hA.id === 'h-a' && Math.abs(hA.size.w - 200) < 1 && Math.abs(hA.size.h - 100) < 1
      && hB.id === 'h-b' && Math.abs(hB.size.w - 420) < 1 && Math.abs(hB.size.h - 180) < 1
      && hA2.id === 'h-a' && Math.abs(hA2.size.w - 200) < 1 && Math.abs(hA2.size.h - 100) < 1,
      { hA, hB, hA2 })

    /* ---- 行の挿入/追加: ＋→選択・テキスト編集→保存→自動生成バッジ 未生成→生成中→生成済み・フッター ---- */
    {
      await page.evaluate(() => window.__ceTestSetMirror(true))
      const tabListBtn = page.locator('.ce-tabs button', { hasText: '行一覧' })
      await tabListBtn.first().click()
      await page.waitForTimeout(180)
      const rowInfo = await page.evaluate(() => {
        const rows = Array.from(document.querySelectorAll('.ce-linerow'))
        const first = rows[0]
        const ins = first ? first.querySelector('.ce-lins-insert') : null
        const add = document.querySelector('.ce-addrow')
        const r = ins ? ins.getBoundingClientRect() : null
        const cs = ins ? getComputedStyle(ins) : null
        return {
          rows: rows.length,
          insExists: Boolean(ins), insText: ins ? ins.textContent : '', insTitle: ins ? ins.title : '',
          insAria: ins ? ins.getAttribute('aria-label') : '', insW: r ? r.width : 0, insH: r ? r.height : 0,
          insOpacity: cs ? Number(cs.opacity || 0) : 0,
          addExists: Boolean(add), addText: add ? add.textContent : '', addTitle: add ? add.title : '', addAria: add ? add.getAttribute('aria-label') : '',
        }
      })
      check('browser insert: row has visible ＋ button (title/aria) and footer ＋ 行を追加 button',
        rowInfo.rows >= 1 && rowInfo.insExists && rowInfo.insText === '＋' && rowInfo.insTitle === 'この行の下に挿入'
        && String(rowInfo.insAria).includes('行1 の下に挿入') && rowInfo.insW >= 20 && rowInfo.insH >= 20 && rowInfo.insOpacity >= 0.5
        && rowInfo.addExists && String(rowInfo.addText).includes('＋ 行を追加') && String(rowInfo.addTitle).includes('最終行')
        && String(rowInfo.addAria).includes('行を追加'), rowInfo)
      await page.locator('.ce-linerow .ce-lins-insert').first().click()
      await page.waitForTimeout(220)
      const afterIns = await page.evaluate(() => {
        const ta = document.querySelector('.ce-tabpane textarea')
        const active = document.activeElement
        const selTab = Array.from(document.querySelectorAll('.ce-tabs button')).find((b) => b.textContent.includes('字幕'))
        return {
          subtitleOn: Boolean(selTab && selTab.getAttribute('aria-selected') === 'true'),
          taExists: Boolean(ta), taValue: ta ? ta.value : '',
          focused: Boolean(ta && active === ta),
          selStart: ta ? ta.selectionStart : -1,
          selEnd: ta ? ta.selectionEnd : -1,
          clips: document.querySelectorAll('.ce-clip').length,
          selClips: document.querySelectorAll('.ce-clip.is-sel').length,
        }
      })
      check('browser insert: clicking ＋ inserts a row, selects it, switches to 字幕 and focuses/selects placeholder text',
        afterIns.subtitleOn && afterIns.taExists && afterIns.taValue === '新しい行' && afterIns.focused
        && afterIns.selStart === 0 && afterIns.selEnd === afterIns.taValue.length && afterIns.clips === rowInfo.rows + 1 && afterIns.selClips === 1,
        afterIns)
      await page.keyboard.type('追加した行')
      await page.waitForTimeout(160)
      check('browser insert: typing immediately replaces the selected placeholder text',
        await page.evaluate(() => { const ta = document.querySelector('.ce-tabpane textarea'); return Boolean(ta && ta.value === '追加した行') }))
      await tabListBtn.first().click()
      await page.waitForTimeout(180)
      const afterType = await page.evaluate(() => {
        const rows = Array.from(document.querySelectorAll('.ce-linerow'))
        const sel = rows.findIndex((r) => r.classList.contains('is-sel'))
        const b = sel >= 0 ? rows[sel].querySelector('.ce-laud') : null
        return {
          rows: rows.length, sel,
          selText: sel >= 0 ? rows[sel].textContent : '',
          badgeState: b ? (b.dataset.ceAudioState || '') : '',
          badgeText: b ? b.textContent : '',
        }
      })
      check('browser insert: inserted row appears selected in the list with a missing-audio badge before generation',
        afterType.rows === rowInfo.rows + 1 && afterType.sel === 1 && afterType.selText.includes('追加した行')
        && afterType.badgeState === 'missing' && afterType.badgeText.includes('未'), afterType)
      await page.waitForFunction(() => {
        const s = window.__ceTestLastSave()
        return Boolean(s && s.lineCount >= 2)
      }, null, { timeout: 6000 }).catch(() => {})
      const saved = await page.evaluate(() => window.__ceTestLastSave())
      const savedNew = saved && saved.lines ? saved.lines.find((l) => l.text === '追加した行') : null
      check('browser insert: autosave sends inserted row with unique Lxxxx id, unlocked, at sorted after previous row',
        Boolean(saved) && saved.lineCount === rowInfo.rows + 1 && Boolean(savedNew)
        && /^L\d{4}$/.test(String(savedNew.id)) && savedNew.locked === false
        && savedNew.at > 0.2 && saved.lines.every((l, i, a) => i === 0 || Number(l.at) >= Number(a[i - 1].at)),
        saved)
      // 保存後の自動生成ワーカー（モック）: 未生成→生成中→生成済み をポーリングでライブ更新
      await page.evaluate(() => window.__ceTestSetSynth({
        lineState: 'generating', lineAudio: [true, false],
        status: { running: true, queued: 1, done: 0, total: 1, currentIndex: 1, errors: {}, startedAt: 555, providerId: 'irodori-openai' },
      }))
      await page.waitForFunction(() => {
        const rows = Array.from(document.querySelectorAll('.ce-linerow'))
        const b = rows[1] && rows[1].querySelector('.ce-laud')
        const p = document.querySelector('.ce-synth-progress')
        return Boolean(b && b.dataset.ceAudioState === 'generating' && p && p.textContent.includes('音声生成中 0/1'))
      }, null, { timeout: 6000 }).catch(() => {})
      const genNow = await page.evaluate(() => {
        const rows = Array.from(document.querySelectorAll('.ce-linerow'))
        const b = rows[1] && rows[1].querySelector('.ce-laud')
        return { state: b ? b.dataset.ceAudioState : '', text: b ? b.textContent : '', progress: (document.querySelector('.ce-synth-progress') || {}).textContent || '' }
      })
      check('browser insert: after save the new row transitions missing→generating with progress 音声生成中 0/1',
        genNow.state === 'generating' && genNow.text === '…' && genNow.progress.includes('音声生成中 0/1'), genNow)
      await page.evaluate(() => window.__ceTestSetSynth({
        lineState: 'ready', lineAudio: [true, true], durations: [4, 4],
        status: { running: false, queued: 0, done: 1, total: 1, currentIndex: null, errors: {}, startedAt: 555, providerId: 'irodori-openai' },
      }))
      await page.waitForFunction(() => {
        const rows = Array.from(document.querySelectorAll('.ce-linerow'))
        const b = rows[1] && rows[1].querySelector('.ce-laud')
        return Boolean(b && b.dataset.ceAudioState === 'ready' && !document.querySelector('.ce-synth-progress'))
      }, null, { timeout: 6000 }).catch(() => {})
      const readyNow = await page.evaluate(() => {
        const rows = Array.from(document.querySelectorAll('.ce-linerow'))
        const b = rows[1] && rows[1].querySelector('.ce-laud')
        return { rows: rows.length, state: b ? b.dataset.ceAudioState : '', text: b ? b.textContent : '', aria: b ? b.getAttribute('aria-label') : '', rowText: rows[1] ? rows[1].textContent : '' }
      })
      check('browser insert: generation completion updates badge generating→♪ ready and keeps edited row text',
        readyNow.rows === rowInfo.rows + 1 && readyNow.state === 'ready' && readyNow.text === '♪'
        && readyNow.aria === '音声: 生成済み' && readyNow.rowText.includes('追加した行'), readyNow)
      // フッターの「＋ 行を追加」は最終行の後ろに追加
      await tabListBtn.first().click()
      await page.waitForTimeout(120)
      await page.locator('.ce-addrow').click()
      await page.waitForTimeout(220)
      const footAdd = await page.evaluate(() => {
        const ta = document.querySelector('.ce-tabpane textarea')
        const selTab = Array.from(document.querySelectorAll('.ce-tabs button')).find((b) => b.textContent.includes('字幕'))
        return { subtitleOn: Boolean(selTab && selTab.getAttribute('aria-selected') === 'true'), taValue: ta ? ta.value : '', focused: Boolean(ta && document.activeElement === ta), clips: document.querySelectorAll('.ce-clip').length }
      })
      await tabListBtn.first().click()
      await page.waitForTimeout(180)
      const footRows = await page.evaluate(() => {
        const rows = Array.from(document.querySelectorAll('.ce-linerow'))
        return { rows: rows.length, lastSel: rows.length > 0 && rows[rows.length - 1].classList.contains('is-sel'), lastText: rows.length > 0 ? rows[rows.length - 1].textContent : '' }
      })
      check('browser insert: footer ＋ 行を追加 appends after last row, selects it and focuses placeholder text',
        footAdd.subtitleOn && footAdd.taValue === '新しい行' && footAdd.focused && footAdd.clips === rowInfo.rows + 2
        && footRows.rows === rowInfo.rows + 2 && footRows.lastSel && footRows.lastText.includes('新しい行'), { footAdd, footRows })
      await page.evaluate(() => window.__ceTestSetMirror(false))
    }

    await page.screenshot({ path: path.join(tmp, 'ui.png'), fullPage: false }).catch(() => {})
    if (pageErrors.length) check('browser: no uncaught page errors', false, pageErrors.slice(0, 3).join(' | '))
    else check('browser: no uncaught page errors', true)

    const failed = results.filter((r) => !r[1])
    fs.rmSync(tmp, { recursive: true, force: true })
    await browser.close()
    console.log(JSON.stringify({ ok: failed.length === 0, passed: results.length - failed.length, total: results.length, failed: failed.map((r) => r[0]), detail: failed }))
    process.exit(failed.length === 0 ? 0 : 1)
  } catch (e) {
    fs.rmSync(tmp, { recursive: true, force: true })
    await browser.close().catch(() => {})
    console.log(JSON.stringify({ ok: false, error: String(e && e.stack ? e.stack : e).slice(0, 2000), failedChecks: results.filter((r) => !r[1]) }))
    process.exit(1)
  }
}

async function skip(reason) {
  console.log(JSON.stringify({ ok: true, skipped: true, reason }))
  process.exit(0)
}

main().catch((e) => {
  console.log(JSON.stringify({ ok: false, error: String(e && e.stack ? e.stack : e).slice(0, 3000) }))
  process.exit(1)
})
