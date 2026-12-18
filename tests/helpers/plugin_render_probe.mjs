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
import { fileURLToPath, pathToFileURL } from 'node:url'

const PROBE_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..')
const pluginPath = process.argv[2] || [
  path.join(PROBE_ROOT, 'hermes-plugin', 'cutline', 'desktop', 'plugin.js'),
  path.join(PROBE_ROOT, 'desktop', 'plugin.js'),
].find((p) => fs.existsSync(p))
if (!pluginPath) {
  console.error('usage: node tests/helpers/plugin_render_probe.mjs <plugin.js>')
  process.exit(2)
}
const pnpmCandidates = [
  process.env.CE_PNPM_DIR,
  ...[process.env.CE_HERMES_AGENT_DIR, path.resolve(PROBE_ROOT, '..', 'hermes-agent'), path.join(os.homedir(), 'Projects', 'hermes-agent')]
    .filter(Boolean)
    .map((h) => path.join(h, 'node_modules', '.pnpm')),
].filter(Boolean)
const PKG_ROOT = path.resolve(path.dirname(pluginPath), '..')
const localModules = path.join(PKG_ROOT, 'node_modules')
const hasLocal = ['react', 'react-dom', 'jsdom'].every((n) => fs.existsSync(path.join(localModules, n)))
const pnpmDir = pnpmCandidates.find((d) => fs.existsSync(d)) || ''
if (!hasLocal && !pnpmDir) {
  console.log(JSON.stringify({ skip: 'no node_modules or pnpm store (run npm ci, or set CE_PNPM_DIR / CE_HERMES_AGENT_DIR)' }))
  process.exit(3)
}

function findPkg(prefix) {
  const localDir = path.join(localModules, prefix)
  if (fs.existsSync(localDir)) return localDir
  if (!pnpmDir) return null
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
// jsdom の media は not implemented なので、再生/停止/ソース解放を記録する簡易スタブにする
win.HTMLMediaElement.prototype.play = function () {
  this.dataset.played = '1'
  this.dataset.paused = '0'
  this.dataset.playCount = String(Number(this.dataset.playCount || 0) + 1)
  return Promise.resolve()
}
win.HTMLMediaElement.prototype.pause = function () {
  this.dataset.paused = '1'
}
win.HTMLMediaElement.prototype.load = function () {
  this.dataset.loaded = String(Number(this.dataset.loaded || 0) + 1)
}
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
const ttsTestCalls = []
const ttsSaveCalls = []
const ttsPreviewCalls = []
const ttsTimeoutCalls = []
const ttsStartCalls = []
let ttsProvidersGetCount = 0

function applyProviderRuntime(pid, patch) {
  ttsProviders = ttsProviders.map((x) => {
    if (!x || x.id !== pid) return x
    const lc = { ...(x.lifecycle || {}) }
    for (const k of ['running', 'starting', 'start_error', 'started_by_us', 'has_start_command', 'has_stop_command', 'start_timeout_seconds', 'idle_stop_seconds']) {
      if (patch[k] !== undefined) lc[k] = patch[k]
    }
    if (patch.starting === true) lc.running = false
    if (lc.has_start_command === undefined) lc.has_start_command = Array.isArray(x.start_command) ? x.start_command.length > 0 : false
    lc.configured = Boolean(lc.has_start_command || lc.has_stop_command)
    const next = { ...x, ...patch, lifecycle: lc }
    if (patch.running !== undefined) next.running = patch.running
    if (patch.starting !== undefined) next.starting = Boolean(patch.starting)
    if (patch.start_error !== undefined) next.start_error = patch.start_error
    return next
  })
}
let ttsRevision = 3
let ttsProviders = [
  { id: 'irodori-openai', kind: 'irodori-openai', name: 'Irodori-TTS', base_url: 'http://127.0.0.1:8088', model: 'irodori-tts', api_key_env: '', api_key_env_set: false, enabled: true, supports_speed: true, configured: true, coming_soon: false, updated_at: '2026-12-16T00:00:00Z' },
  { id: 'qwen3tts', kind: 'qwen3tts', name: 'Qwen3-TTS（ローカル）', base_url: 'http://127.0.0.1:8140/v1/tts', model: '', api_key_env: '', api_key_env_set: false, enabled: true, supports_speed: false, configured: true, coming_soon: false, updated_at: '2026-12-16T00:00:00Z' },
  { id: 'openai', kind: 'openai', name: 'OpenAI互換カスタム', base_url: 'http://127.0.0.1:8000/v1', model: 'tts-1', api_key_env: '', api_key_env_set: false, enabled: false, supports_speed: false, configured: false, coming_soon: false, updated_at: '' },
  { id: 'irodori-cpu', kind: 'irodori-openai', name: 'Irodori CPU（内蔵）', base_url: '', model: 'irodori-tts-v5-mf', api_key_env: '', api_key_env_set: false, enabled: true, supports_speed: true, configured: true, coming_soon: false, start_command: [], stop_command: [], start_timeout_seconds: 300, idle_stop_seconds: 600, updated_at: '2026-12-18T00:00:00Z', lifecycle: { configured: true, has_start_command: true, has_stop_command: true, running: false, starting: false, start_error: '', started_by_us: false, start_timeout_seconds: 300, idle_stop_seconds: 600 } },
  { id: 'voicevox', kind: 'voicevox', name: 'VOICEVOX', base_url: '', model: '', api_key_env: '', api_key_env_set: false, enabled: false, supports_speed: false, configured: false, coming_soon: true, updated_at: '' },
]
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
        path: '/repo/scripts/sample-script.json',
        name: 'sample-script.json',
        source_video: '/mnt/other.mp4',
        project_dir: '/custom/second-proj',
      },
      ...extraScripts,
    ],
    media: [
      { path: '/mnt/v.mp4', name: 'Highlight - ケイン - 30_8_15 - Ranked Solo.mp4', mtime: 300 },
      { path: '/mnt/other.mp4', name: 'other.mp4', mtime: 200 },
      { path: '/mnt/third.mp4', name: 'third clip.mp4', mtime: 100 },
      ...Array.from({ length: 24 }, (_, i) => ({
        path: `/mnt/clips/clip-${String(i + 1).padStart(2, '0')}.mp4`,
        name: `clip-${String(i + 1).padStart(2, '0')}.mp4`,
        mtime: 50 - i,
      })),
    ],
    projects_dir: '/data/projects',
  }),
  '/audio_files': () => ({ files: [{ path: '/repo/music/a.mp3', name: 'a.mp3' }] }),
}
function fakeRest(pathname, opts = {}) {
  if (String(pathname).startsWith('/tts/test') || String(pathname).startsWith('/tts/preview')) {
    ttsTimeoutCalls.push({ path: String(pathname), timeoutMs: Number(opts && opts.timeoutMs) || 0 })
  }
  if (QUERIES[pathname]) return Promise.resolve(QUERIES[pathname]())
  if (pathname.startsWith('/synth_status')) {
    return Promise.resolve({ running: false, queued: 0, done: 0, total: 0, currentIndex: null, errors: {}, startedAt: null, finishedAt: null, providerId: '' })
  }
  if (pathname.startsWith('/revision')) {
    return Promise.resolve({ script_path: '/repo/scripts/sample-script.json', revision: serverRevision, lines: serverLines.length, mtime: 0 })
  }
  if (pathname.startsWith('/history')) {
    return Promise.resolve({
      script_path: '/repo/scripts/sample-script.json',
      revision: serverRevision,
      entries: historyEntries.slice().reverse().slice(0, 30),
    })
  }
  if (pathname.startsWith('/project')) {
    const spq = new URL('http://x' + pathname).searchParams
    projectCalls.push(Object.fromEntries(spq.entries()))
    const second = String(spq.get('script_path') || '').includes('sample-script')
    const srcq = String(spq.get('source_video') || '') || (second ? '/mnt/other.mp4' : '/mnt/v.mp4')
    return Promise.resolve({
      script_path: spq.get('script_path') || '/data/scripts/first-script.json',
      script: {
        meta: {
          ...(String(spq.get('script_path') || '').includes('new-demo') ? {} : { voice: 'Ono_Anna' }),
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
      line_audio: [true, false],
      peaks: [
        [0.2, 0.9, 0.4, 0.1, 0.8, 0.3, 0.6, 0.2],
        [0.5, 0.5, 0.2, 0.9, 0.9, 0.1, 0.3, 0.7],
      ],
      video: { path: srcq, url: '/media?path=' + encodeURIComponent(srcq), width: 1720, height: 720, duration: 225.6 },
      project_dir: String(spq.get('project_dir') || '') || (second ? '/custom/second-proj' : '/data/projects/first-render'),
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
  if (pathname.startsWith('/tts/providers')) {
    if ((opts && opts.method) === 'POST') {
      const b = (opts && opts.body) || {}
      ttsSaveCalls.push(JSON.parse(JSON.stringify(b)))
      const p = b.provider || b
      const idx = ttsProviders.findIndex((x) => x.id === p.id)
      if (idx < 0) return Promise.resolve({ ok: false, message: '不明なプロバイダIDです' })
      if (p.id === 'voicevox') return Promise.resolve({ ok: false, message: 'VOICEVOX は今後対応予定です' })
      if (/bad|invalid/.test(String(p.base_url || '')) && !/^https?:\/\//.test(String(p.base_url || ''))) {
        return Promise.resolve({ ok: false, message: 'ベースURLは http:// または https:// で始まる URL を指定してください' })
      }
      ttsRevision += 1
      ttsProviders = ttsProviders.map((x) => x.id === p.id ? {
        ...x, ...p, configured: true, coming_soon: false, api_key_env_set: Boolean(p.api_key_env),
        updated_at: '2026-12-16T01:00:00Z',
      } : x)
      return Promise.resolve({ ok: true, schema: 1, revision: ttsRevision, providers: ttsProviders.map((x) => ({ ...x })) })
    }
    ttsProvidersGetCount += 1
    return Promise.resolve({ ok: true, schema: 1, revision: ttsRevision, providers: ttsProviders.map((x) => ({ ...x })) })
  }
  if (pathname.startsWith('/tts/start')) {
    const b = (opts && opts.body) || {}
    ttsStartCalls.push(JSON.parse(JSON.stringify(b)))
    const prov = (b.provider && typeof b.provider === 'object') ? b.provider : b
    const cur = ttsProviders.find((x) => x && x.id === prov.id)
    const cfg = { ...(cur || {}), ...prov }
    const hasStart = Array.isArray(cfg.start_command) && cfg.start_command.length > 0
    if (!hasStart) {
      return Promise.resolve({ ok: false, state: 'unreachable', running: false, starting: false, started: false, message: '接続できません。URLとサーバーの起動状態を確認してください（起動コマンド未設定）' })
    }
    if (!cur) return Promise.resolve({ ok: false, state: 'invalid_config', message: 'プロバイダを選択してください' })
    if (cur.running === true && !cur.starting) {
      return Promise.resolve({ ok: true, state: 'running', running: true, starting: false, started: false, start_timeout_seconds: Number(cfg.start_timeout_seconds || 300) })
    }
    if (cur.starting === true) {
      return Promise.resolve({ ok: true, state: 'starting', running: false, starting: true, started: false, already_starting: true, start_timeout_seconds: Number(cfg.start_timeout_seconds || 300) })
    }
    applyProviderRuntime(prov.id, { starting: true, running: false, start_error: '', started_by_us: false, has_start_command: true })
    const baseUrl = String(cfg.base_url || '')
    if (baseUrl.includes('slowstartfail')) {
      // 起動しないまま（UI の start_timeout 経過フォールバック文言を検証）
    } else if (baseUrl.includes('startfail')) {
      setTimeout(() => applyProviderRuntime(prov.id, { starting: false, running: false, start_error: '起動コマンドを実行しましたが起動しませんでした（起動待ち 1 秒）', started_by_us: false }), 100)
    } else {
      setTimeout(() => applyProviderRuntime(prov.id, { starting: false, running: true, start_error: '', started_by_us: true }), 150)
    }
    return Promise.resolve({ ok: true, state: 'starting', running: false, starting: true, started: false, start_timeout_seconds: Number(cfg.start_timeout_seconds || 300) })
  }
  if (pathname.startsWith('/tts/voices')) {
    const p = new URL('http://x' + pathname).searchParams.get('providerId')
    if (p === 'irodori-openai') {
      return Promise.resolve({ ok: true, supported: true, providerId: p, voices: [
        { id: 'none', name: '指定なし（none）' },
        { id: 'calm-low-f', name: '落ち着いた低めの女性' }, { id: 'bright-m', name: '明るい男性' },
      ] })
    }
    if (p === 'irodori-cpu') {
      return Promise.resolve({ ok: true, supported: true, providerId: p, voices: [
        { id: 'none', name: '指定なし（none）' }, { id: 'qwen-ref', name: 'qwen-ref' },
      ] })
    }
    return Promise.resolve({ ok: true, supported: false, providerId: p, voices: [] })
  }
  if (pathname.startsWith('/tts/test')) {
    const b = (opts && opts.body) || {}
    ttsTestCalls.push(JSON.parse(JSON.stringify(b)))
    const p = b.provider || b
    const url = String(p.base_url || '')
    const savedT = ttsProviders.find((x) => x && x.id === p.id) || null
    const hasLcT = Array.isArray(p.start_command) && p.start_command.length > 0
    if (hasLcT && savedT && savedT.configured && savedT.running !== true) {
      return Promise.resolve({ ok: false, state: 'not_running', message: 'サーバーが停止しています。起動してから接続テストしてください', running: false, starting: Boolean(savedT.starting), started: false, start_attempted: false, waited_seconds: 0 })
    }
    const mkTest = () => {
      let res
      if (url.includes('unauth')) {
        res = { ok: false, state: 'unauthorized', http_status: 401, message: '認証に失敗しました。環境変数名とサーバー側のキーを確認してください' }
      } else if (url.includes('err500')) res = { ok: false, state: 'server_error', http_status: 503, message: 'サーバーエラー (HTTP 503)' }
      else if (url.includes('timeout')) res = { ok: false, state: 'timeout', message: '接続がタイムアウトしました' }
      else if (url.includes('bad') || url.includes('unreachable')) res = { ok: false, state: 'unreachable', message: '接続できません。URLとサーバーの起動状態を確認してください' }
      else if (!/^https?:\/\//.test(url)) res = { ok: false, state: 'invalid_config', message: 'ベースURLは http:// または https:// で始まる URL を指定してください' }
      else if (url.includes('reachable')) res = { ok: true, state: 'reachable', http_status: 405, message: 'サーバーに到達・合成未確認' }
      else res = { ok: true, state: 'ok', http_status: 200, message: '接続OK・合成未確認' }
      if (hasLcT) {
        if (res.ok) res = { ...res, started: false, start_attempted: false, waited_seconds: 0, started_by_us: true, running: true, starting: false }
        else res = { ...res, start_attempted: false, started: false, started_by_us: true, running: false, starting: false }
      }
      return res
    }
    if (url.includes('slowtest')) {
      return new Promise((resolve) => setTimeout(() => resolve(mkTest()), 90))
    }
    return Promise.resolve(mkTest())
  }
  if (pathname.startsWith('/tts/preview')) {
    const b = (opts && opts.body) || {}
    ttsPreviewCalls.push(JSON.parse(JSON.stringify(b)))
    const t = b.tts || {}
    if (t.voice_mode === 'caption' && /meanflow/i.test(String(t.voice_caption || ''))) {
      return Promise.resolve({
        ok: false, state: 'server_error', http_status: 400, message: 'サーバーエラー (HTTP 400)',
        detail: 'This MeanFlow model was distilled without voice captions; use a speaker reference or no speaker condition',
      })
    }
    if (String(t.voice || '') === 'bad' || (t.voice_mode === 'caption' && !String(t.voice_caption || '').trim())) {
      return Promise.resolve({ ok: false, state: 'invalid_config', message: t.voice_mode === 'caption' ? '声の特徴を文章で入力してください' : '声IDを入力してください' })
    }
    // 合成中表示（試聴を合成中…）を観察できるようわずかに遅らせる。slowpreview は遅延応答の破棄検証用
    const hasLc = Array.isArray(b.provider && b.provider.start_command) && b.provider.start_command.length > 0
    const savedP = hasLc ? ttsProviders.find((x) => x && x.id === b.provider.id) : null
    if (hasLc && savedP && savedP.configured && savedP.running !== true) {
      return Promise.resolve({ ok: false, state: 'not_running', message: 'サーバーが停止しています。起動してから試聴してください', running: false, starting: Boolean(savedP.starting) })
    }
    const delay = String((b.provider && b.provider.base_url) || '').includes('slowpreview') ? 95 : (hasLc ? 70 : 25)
    return new Promise((resolve) => setTimeout(() => resolve({ ok: true, mime: 'audio/wav', audio_base64: 'UklGRg==', bytes: 6 }), delay))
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
    React.createElement('button', {
      type: 'button', ref: p.ref, id: p.id, disabled: p.disabled, title: p.title, onClick: p.onClick, className: p.className,
      'data-provider': p['data-provider'], 'data-template': p['data-template'], 'aria-label': p['aria-label'],
      'aria-expanded': p['aria-expanded'], 'aria-describedby': p['aria-describedby'], 'aria-pressed': p['aria-pressed'],
    }, p.children),
  Input: (p) =>
    React.createElement('input', {
      id: p.id, type: p.type || 'text',
      value: p.value === undefined ? '' : p.value,
      onChange: p.onChange,
      placeholder: p.placeholder,
      title: p.title,
      step: p.step,
      min: p.min,
      max: p.max,
      className: p.className,
      'aria-label': p['aria-label'],
      'aria-labelledby': p['aria-labelledby'],
      'aria-describedby': p['aria-describedby'],
      'data-ce-field': p['data-ce-field'],
      autoFocus: Boolean(p.autoFocus),
    }),
  Textarea: (p) =>
    React.createElement('textarea', { value: p.value === undefined ? '' : p.value, onChange: p.onChange, placeholder: p.placeholder, className: p.className }),
  Checkbox: (p) =>
    React.createElement('input', { type: 'checkbox', checked: Boolean(p.checked), onChange: (e) => p.onCheckedChange && p.onCheckedChange(e.target.checked), className: p.className }),
  Switch: (p) =>
    React.createElement('input', {
      id: p.id, type: 'checkbox', checked: Boolean(p.checked),
      onChange: (e) => p.onCheckedChange && p.onCheckedChange(e.target.checked),
      'aria-label': p['aria-label'], className: p.className,
    }),
  Select: (p) =>
    React.createElement(
      SelectCtx.Provider,
      { value: p.onValueChange },
      React.createElement('div', { className: 'stub-select', 'data-value': p.value }, p.children)
    ),
  SelectTrigger: (p) => React.createElement('div', {
    id: p.id, className: p.className, 'aria-label': p['aria-label'],
    'aria-labelledby': p['aria-labelledby'], 'aria-describedby': p['aria-describedby'],
  }, p.children),
  SelectValue: () => React.createElement('span', null, ''),
  SelectContent: (p) => React.createElement('div', null, p.children),
  SelectItem: (p) => {
    const cb = React.useContext(SelectCtx)
    return React.createElement(
      'div',
      {
        'data-value': p.value, className: 'stub-option', 'data-disabled': p.disabled ? 'true' : 'false',
        'aria-disabled': p.disabled ? 'true' : 'false',
        onClick: () => { if (!p.disabled && cb) cb(p.value) },
      },
      p.children
    )
  },
  GlyphSpinner: () => React.createElement('span', null, '…'),
  Codicon: (p) => React.createElement('span', { className: 'codicon codicon-' + (p.name || ''), 'aria-hidden': 'true' }),
  SearchField: (p) =>
    React.createElement('input', {
      className: 'stub-search ' + (p.containerClassName || ''),
      type: 'text',
      'aria-label': p['aria-label'] || p.placeholder || '',
      placeholder: p.placeholder,
      value: p.value === undefined ? '' : p.value,
      ref: p.inputRef,
      onChange: (e) => p.onChange && p.onChange(e.target.value),
      onKeyDown: p.onKeyDown,
    }),
  ScrollArea: (p) => React.createElement('div', { className: 'stub-scrollarea ' + (p.className || '') }, p.children),
  Dialog: (p) => (p.open === false ? null : React.createElement('div', { className: 'stub-dialog', role: 'dialog' }, p.children)),
  DialogContent: (p) =>
    React.createElement(
      'div',
      {
        className: 'stub-dialog-content ' + (p.className || ''),
        'data-slot': 'dialog-content',
        'data-body-class': p.bodyClassName || '',
        'data-overlay-class': p.overlayClassName || '',
      },
      React.createElement(
        'div',
        { key: 'body', className: 'stub-dialog-body ' + (p.bodyClassName || ''), 'data-slot': 'dialog-body' },
        p.children
      )
    ),
  DialogHeader: (p) => React.createElement('div', { className: 'stub-dialog-header ' + (p.className || '') }, p.children),
  DialogTitle: (p) => React.createElement('h2', { className: 'stub-dialog-title' }, p.children),
  DialogDescription: (p) => React.createElement('p', { className: 'stub-dialog-desc' }, p.children),
  DialogFooter: (p) => React.createElement('div', { className: 'stub-dialog-footer' }, p.children),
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
let transformed = src
  .replace(/^import\s*\{([^}]*)\}\s*from\s*['"]@hermes\/plugin-sdk['"]/m, (_m, names) => `const { ${names.replace(/\s+as\s+/g, ': ')} } = globalThis.__ceSdkStub`)
  .replace(/^import\s*\{([^}]*)\}\s*from\s*['"]react['"]/m, (_m, names) => `const { ${names.replace(/\s+as\s+/g, ': ')} } = globalThis.__ceReact`)
  .replace(/^import\s*\{([^}]*)\}\s*from\s*['"]react\/jsx-runtime['"]/m, (_m, names) => `const { ${names.replace(/\s+as\s+/g, ': ')} } = globalThis.__ceJsx`)
if (/^export default/m.test(transformed)) {
  transformed = transformed.replace(/^export default/m, 'const __defaultExport =')
  transformed += '\nexport { __defaultExport as default }\n'
}
const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ce-render-'))
const tmpPlugin = path.join(dir, 'plugin.mjs')
fs.writeFileSync(tmpPlugin, transformed, 'utf8')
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
const setChecked = async (el, checked) => {
  if (!el) throw new Error('setChecked: element missing')
  if (Boolean(el.checked) !== Boolean(checked)) {
    await act(async () => { el.click() })
  }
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

/* ---- 動画再生に合わせた行音声の同期再生（jsdom Audio スタブ） ---- */
{
  const syncV = () => rootEl.querySelector('video')
  const syncA = () => rootEl.querySelector('audio[data-ce-line-audio-sync="1"]')
  const fireV = async (type) => {
    await act(async () => {
      syncV().dispatchEvent(new win.Event(type, { bubbles: true }))
    })
  }
  const setVT = async (t) => {
    await act(async () => {
      syncV().currentTime = t
    })
  }
  const playBtn = () => Array.from(rootEl.querySelectorAll('.ce-transport button')).find((b) => b.textContent === '▶' || b.textContent === '⏸')
  assert.ok(syncV(), 'main video exists for sync test')
  assert.ok(syncA(), 'dedicated HTMLAudioElement for synced line audio exists')
  assert.equal(syncA().dataset.played, undefined, 'no line audio played before video playback')
  // 未生成の行がある注記 + 行一覧の ♪ 印
  assert.ok(textIn(rootEl).includes('音声未生成の行があります（再レンダーで生成）'), 'missing line audio note shown: ' + textIn(rootEl).slice(0, 200))
  await click(buttonIn(rootEl, '行一覧'))
  assert.equal(rootEl.querySelectorAll('.ce-laud').length, 2, 'line list shows audio presence marks')
  assert.equal(rootEl.querySelectorAll('.ce-laud.is-missing').length, 1, 'missing line audio mark is subtle is-missing')
  // 行一覧のタイムスタンプは button で、クリックで選択＋動画を at へシーク（行全体クリックは選択のみのまま）
  const latBtn0 = rootEl.querySelector('.ce-linerow .ce-lat')
  assert.ok(latBtn0 && latBtn0.tagName === 'BUTTON', 'line timestamp is a button: ' + (latBtn0 && latBtn0.tagName))
  assert.equal(latBtn0.getAttribute('type'), 'button')
  assert.equal(latBtn0.getAttribute('title'), 'この時刻へ移動')
  assert.ok(String(latBtn0.getAttribute('aria-label') || '').includes('行1 の時刻へ移動'), 'timestamp aria-label: ' + latBtn0.getAttribute('aria-label'))
  await click(latBtn0)
  await flush(20)
  assert.ok(Math.abs(Number(syncV().currentTime) - 2) < 0.02, 'timestamp click seeks video to line at(2s): ' + syncV().currentTime)
  assert.ok(String(rootEl.querySelector('.ce-time').textContent).includes('0:02.00'), 'time display updated after timestamp click: ' + rootEl.querySelector('.ce-time').textContent)
  assert.ok(rootEl.querySelector('.ce-linerow.is-sel .ce-lat'), 'timestamp click selects that line')
  await setVT(0)
  await fireV('timeupdate')
  const latBtnKb = rootEl.querySelector('.ce-linerow .ce-lat')
  await act(async () => {
    latBtnKb.dispatchEvent(new win.KeyboardEvent('keydown', { key: 'Enter', code: 'Enter', bubbles: true, cancelable: true }))
  })
  await flush(20)
  assert.ok(Math.abs(Number(syncV().currentTime) - 2) < 0.02, 'timestamp button Enter key also seeks to line at: ' + syncV().currentTime)
  await setVT(0)
  await fireV('timeupdate')
  await click(buttonIn(rootEl, '字幕'))

  // 再生開始（t=0 は行区間外なので無音のまま）
  await click(playBtn())
  assert.equal(syncV().dataset.paused, '0', 'video play() called')
  assert.equal(syncA().dataset.played, undefined, 'no line audio before reaching a line at')
  // jsdom に AudioContext が無いので HTMLAudioElement.volume フォールバック（既定 game_volume=0.3）
  assert.equal(syncV().dataset.ceMixMode, 'html', 'AudioContext unavailable -> HTML volume fallback')
  assert.ok(Math.abs(syncV().volume - 0.3) < 0.02, 'game volume (fallback) applies meta.audio.game_volume=0.3: ' + syncV().volume)
  assert.equal(syncV().dataset.ceDuck, '0')

  // 行1の at(2s) 到達 → line_audio URL(index=0) を設定して play
  await setVT(2.05)
  await fireV('timeupdate')
  assert.ok(String(syncA().src).includes('/api/line_audio?project_dir=') && String(syncA().src).includes('index=0'), 'line 0 audio url set: ' + syncA().src)
  assert.equal(syncA().dataset.syncIndex, '0')
  assert.equal(syncA().dataset.paused, '0', 'line audio playing after at')
  assert.ok(Math.abs(syncA().currentTime - 0.05) < 0.02, 'line audio offset = t - at: ' + syncA().currentTime)
  assert.equal(syncA().dataset.playCount, '1', 'line audio play called once')
  assert.equal(syncA().volume, 1, 'line audio default volume 1.0 (voice_db 0dB)')
  assert.equal(syncV().dataset.ceDuck, '1', 'ducking active while line audio is playing')
  assert.ok(Math.abs(syncV().volume - 0.3 * 0.25) < 0.01, 'ducking lowers game volume to game_volume*0.25: ' + syncV().volume)
  // 同じ行の timeupdate では二重再生しない
  await setVT(3.0)
  await fireV('timeupdate')
  assert.equal(syncA().dataset.playCount, '1', 'same line does not replay audio')
  assert.ok(String(syncA().src).includes('index=0'))

  // 行切替（t=9.2 → 行2）で前の行を止めて新しい行を再生
  await setVT(9.2)
  await fireV('timeupdate')
  assert.ok(String(syncA().src).includes('index=1'), 'line 1 audio url after line switch: ' + syncA().src)
  assert.ok(Math.abs(syncA().currentTime - 0.2) < 0.02, 'line 1 offset = 9.2 - 9: ' + syncA().currentTime)
  assert.equal(syncA().dataset.paused, '0')
  assert.equal(syncA().dataset.playCount, '2', 'play called again for switched line')
  await setVT(9.6)
  await fireV('timeupdate')
  assert.equal(syncA().dataset.playCount, '2', 'no duplicate play within same switched line')

  // 一時停止 → 行音声も停止、再開 → 現在位置のオフセットから継続
  await click(playBtn())
  assert.equal(syncV().dataset.paused, '1', 'video paused')
  assert.equal(syncA().dataset.paused, '1', 'line audio paused with video')
  assert.equal(syncV().dataset.ceDuck, '0', 'ducking released when line audio stops')
  assert.ok(Math.abs(syncV().volume - 0.3) < 0.02, 'game volume returns after pause: ' + syncV().volume)
  await setVT(9.3)
  await click(playBtn())
  assert.equal(syncV().dataset.paused, '0')
  assert.equal(syncA().dataset.paused, '0', 'line audio resumes with video')
  assert.equal(syncV().dataset.ceDuck, '1', 'ducking re-applies on resume')
  assert.ok(Math.abs(syncV().volume - 0.3 * 0.25) < 0.01, 'game volume ducked again on resume: ' + syncV().volume)
  assert.ok(String(syncA().src).includes('index=1'))
  assert.ok(Math.abs(syncA().currentTime - 0.3) < 0.02, 'resume offset from current video time: ' + syncA().currentTime)
  assert.equal(syncA().dataset.playCount, '3', 'resume plays line audio again')
  await fireV('play')

  // シーク（再生中）: 行区間内 → その行を新しいオフセットから再生し直す
  await setVT(10.1)
  await fireV('seeked')
  assert.ok(String(syncA().src).includes('index=1'))
  assert.ok(Math.abs(syncA().currentTime - 1.1) < 0.02, 'seek within line sets audio.currentTime = t-at: ' + syncA().currentTime)
  assert.equal(syncA().dataset.paused, '0')
  assert.equal(syncA().dataset.playCount, '4', 'seek within line restarts line audio at new offset')
  // シーク（行区間外: 6.5s は行1終了6.16〜行2開始9の間）→ 無音（停止）
  await setVT(6.5)
  await fireV('seeked')
  assert.equal(syncA().dataset.paused, '1', 'seek outside line range stops line audio')
  const playsAfterGap = syncA().dataset.playCount
  // シークで別の行へ → 正しい行・オフセットで再生
  await setVT(2.5)
  await fireV('seeked')
  assert.ok(String(syncA().src).includes('index=0'), 'seek back to line1 uses index=0')
  assert.ok(Math.abs(syncA().currentTime - 0.5) < 0.02, 'seek to line1 offset: ' + syncA().currentTime)
  assert.equal(syncA().dataset.paused, '0')
  assert.equal(syncA().dataset.playCount, String(Number(playsAfterGap) + 1), 'seek to line restarts audio')

  // 404（play reject）でも例外を出さず無音のまま続行
  const a404 = syncA()
  const origPlay = a404.play
  let rejectedCalls = 0
  a404.play = function () {
    rejectedCalls += 1
    return Promise.reject(new Error('HTTP 404: no audio for line'))
  }
  await setVT(9.1)
  await fireV('seeked')
  await flush(20)
  assert.equal(rejectedCalls, 1, '404 line audio play attempted')
  assert.ok(String(syncA().src).includes('index=1'), '404 line still updates src and continues')
  assert.equal(rootEl.querySelector('.ce-err'), null, '404 line audio shows no error UI')
  a404.play = origPlay

  // 後始末: 停止して t=0 に戻す（後続テストへ影響させない）
  await act(async () => {
    const v = syncV()
    if (v.dataset.paused !== '1') v.pause()
    v.currentTime = 0
    v.dispatchEvent(new win.Event('pause', { bubbles: true }))
    v.dispatchEvent(new win.Event('timeupdate', { bubbles: true }))
  })
  assert.equal(syncA().dataset.paused, '1', 'sync audio stopped after test cleanup')

  // rAF 60fps + timeupdate 250ms 間隔の模擬: 行頭 offset=0 / ended まで継続 / ended で syncLineRef=-1 とダッキング解除
  {
    const prevRaf = win.requestAnimationFrame
    const prevCancel = win.cancelAnimationFrame
    const rafCbs = new Map()
    let rafNext = 0
    win.requestAnimationFrame = (cb) => { const id = ++rafNext; rafCbs.set(id, cb); return id }
    win.cancelAnimationFrame = (id) => { rafCbs.delete(id) }
    const stepFrames = async (fromT, toT, frameDt = 1 / 60) => {
      let t = fromT
      while (t < toT - 1e-6) {
        t = Math.min(toT, t + frameDt)
        await setVT(t)
        const cbs = Array.from(rafCbs.entries())
        rafCbs.clear()
        await act(async () => { for (const [, cb] of cbs) cb(Date.now()) })
      }
      return t
    }
    delete syncA().dataset.ended
    await setVT(1.9)
    await click(playBtn())
    assert.equal(syncV().dataset.paused, '0', 'rAF test: video playing')
    assert.ok(rafCbs.size >= 1, 'rAF loop scheduled on play')
    await stepFrames(1.9, 2.05) // 60fps 9 frames、timeupdate は一切撃たない
    assert.ok(String(syncA().src).includes('index=0'), 'rAF starts line audio on crossing at without timeupdate: ' + syncA().src)
    assert.equal(syncA().dataset.paused, '0', 'line audio playing after rAF crossing')
    assert.ok(Math.abs(syncA().currentTime) < 0.01, 'rAF crossing starts line audio at offset=0 (not t-at): ' + syncA().currentTime)
    assert.equal(syncV().dataset.ceDuck, '1', 'ducking applied while rAF-started line audio plays')
    const playsAtCross = syncA().dataset.playCount
    // 250ms 後相当の timeupdate が来ても二重再生・オフセット再計算をしない
    await setVT(2.3)
    await fireV('timeupdate')
    assert.equal(syncA().dataset.playCount, playsAtCross, 'timeupdate after rAF start does not replay line audio')
    assert.ok(Math.abs(syncA().currentTime) < 0.02, 'line audio offset stays ~0 after later timeupdate: ' + syncA().currentTime)
    // 行区間 [2, 6.16) を過ぎた非シークの timeupdate では止めない（ended まで鳴らす）
    await setVT(6.5)
    await fireV('timeupdate')
    assert.equal(syncA().dataset.paused, '0', 'line audio keeps playing past interval end until ended')
    assert.equal(syncV().dataset.ceDuck, '1', 'ducking remains while line audio is actually playing')
    // ended → syncLineRef=-1 / ダッキング解除
    await act(async () => {
      const a = syncA()
      a.dataset.ended = '1'
      a.dispatchEvent(new win.Event('ended', { bubbles: true }))
    })
    assert.equal(syncV().dataset.ceDuck, '0', 'ended releases ducking (voiceActive uses paused/ended)')
    assert.ok(Math.abs(syncV().volume - 0.3) < 0.02, 'ended restores game volume fallback: ' + syncV().volume)
    const playsAfterEnd = syncA().dataset.playCount
    await setVT(6.6)
    await fireV('timeupdate')
    assert.equal(syncA().dataset.playCount, playsAfterEnd, 'ended line is not restarted by timeupdate while still inside its interval')
    await stepFrames(6.6, 6.72)
    assert.equal(syncA().dataset.playCount, playsAfterEnd, 'rAF does not restart an ended line inside its interval')
    delete syncA().dataset.ended
    // 次行シークは ended マーカーを無視して開始し直す
    await setVT(9.1)
    await fireV('seeked')
    assert.ok(String(syncA().src).includes('index=1'), 'seek after ended starts next line: ' + syncA().src)
    assert.equal(syncA().dataset.paused, '0', 'seek to next line plays it')
    // pause で rAF ループ解除
    await fireV('pause')
    assert.equal(rafCbs.size, 0, 'rAF loop is cancelled on pause')
    win.requestAnimationFrame = prevRaf
    win.cancelAnimationFrame = prevCancel
  }

  // 赤いプレイヘッドのドラッグスクラブ（jsdom で content の矩形を固定）
  const contentEl = rootEl.querySelector('.ce-tlcontent')
  const phEl = rootEl.querySelector('.ce-playhead')
  assert.ok(contentEl && phEl, 'timeline content and playhead exist')
  contentEl.getBoundingClientRect = () => ({ left: 0, top: 0, right: 600, width: 600, bottom: 200, height: 200, x: 0, y: 0, toJSON() {} })
  const firePtr = async (el, type, clientX) => {
    await act(async () => {
      el.dispatchEvent(new win.MouseEvent(type, { bubbles: true, cancelable: true, button: 0, clientX, clientY: 10 }))
    })
  }
  await setVT(0)
  await fireV('timeupdate')
  await firePtr(phEl, 'pointerdown', 150)
  await flush(10)
  const tDown = Number(syncV().currentTime)
  assert.ok(tDown > 0, 'playhead pointerdown seeks to clicked position: ' + tDown)
  assert.ok(phEl.className.includes('is-drag'), 'playhead has is-drag while dragging')
  await firePtr(phEl, 'pointermove', 300)
  await flush(10)
  const tMove = Number(syncV().currentTime)
  assert.ok(tMove > tDown + 0.1, 'playhead pointermove scrubs time forward: ' + tDown + ' -> ' + tMove)
  assert.ok(String(rootEl.querySelector('.ce-time').textContent).indexOf('0:00') !== 0 || tMove >= 1, 'time display follows playhead drag: ' + rootEl.querySelector('.ce-time').textContent)
  await firePtr(phEl, 'pointerup', 300)
  await flush(10)
  assert.equal(phEl.className.includes('is-drag'), false, 'playhead drag state cleared on pointerup')
  await setVT(0)
  await fireV('timeupdate')
  await firePtr(phEl, 'pointerdown', 220)
  await firePtr(phEl, 'pointerup', 220)
  await flush(10)
  assert.ok(Number(syncV().currentTime) > 0, 'playhead click without move still seeks')
  await setVT(0)
  await fireV('timeupdate')
  await firePtr(contentEl, 'pointerdown', 90)
  await flush(10)
  assert.ok(Number(syncV().currentTime) > 0, 'background timeline click still seeks after playhead hit area change')
  await setVT(0)
  await fireV('timeupdate')
}

if (FAKE.length === 2 && FAKE[0] > 0) {
  const isUltra = FAKE[0] < 520
  /* ---- 狭い幅（ペイン 560px 想定）: 縦積みレイアウト ---- */
  assert.ok(rootEl.querySelector('.ce-header').className.includes('is-narrow'), 'narrow header class')
  assert.ok(rootEl.querySelector('.ce-top').className.includes('is-narrow'), 'narrow stacked top')
  const narrowTopH = parseFloat(rootEl.querySelector('.ce-top').style.height)
  assert.ok(narrowTopH > 0 && narrowTopH < 700, 'narrow top has a computed height so inspector/preview can trade space: ' + narrowTopH)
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
  // 狭幅でも行挿入ボタンが常時押せる（＋ / aria / title）・フッターの行追加ボタン
  await click(buttonIn(rootEl, '行一覧'))
  await flush(30)
  const nInsert = rootEl.querySelector('.ce-linerow .ce-lins-insert')
  assert.ok(nInsert, 'narrow: row insert button exists')
  assert.equal(nInsert.textContent, '＋')
  assert.equal(nInsert.getAttribute('title'), 'この行の下に挿入')
  assert.ok(String(nInsert.getAttribute('aria-label') || '').includes('行1 の下に挿入'))
  const nAdd = rootEl.querySelector('.ce-addrow')
  assert.ok(nAdd && nAdd.textContent.includes('＋ 行を追加'), 'narrow: footer add row button exists')
  const nRowsBefore = rootEl.querySelectorAll('.ce-clip').length
  await click(nInsert)
  await flush(80)
  assert.equal(rootEl.querySelectorAll('.ce-clip').length, nRowsBefore + 1, 'narrow: insert adds a line')
  const nTa = rootEl.querySelector('.ce-tabpane textarea')
  assert.ok(nTa && nTa.value === '新しい行', 'narrow: new line text field is focused/visible with placeholder text')
  assert.equal(win.document.activeElement, nTa, 'narrow: inserted line textarea is focused')
  assert.equal(nTa.selectionStart, 0)
  assert.equal(nTa.selectionEnd, nTa.value.length)
  await click(buttonIn(rootEl, '行一覧'))
  await flush(30)
  assert.equal(rootEl.querySelectorAll('.ce-linerow').length, nRowsBefore + 1, 'narrow: new row appears in list')
  const narrowCss = document.head.querySelector('style').textContent
  assert.ok(narrowCss.includes('.ce-linerow .ce-lins-insert{flex:none;'), 'narrow: insert button has fixed-width flex CSS')
  assert.ok(narrowCss.includes('.ce-linerow:hover .ce-lins-insert,.ce-linerow.is-sel .ce-lins-insert,.ce-linerow:focus-within .ce-lins-insert{opacity:1}'), 'narrow: insert button visible on hover/selected/focus')
  // 挿入した行を Ctrl+Z で戻し、既存のクリップ数検証（2行）を維持する
  await act(async () => {
    win.dispatchEvent(new win.KeyboardEvent('keydown', { key: 'z', code: 'KeyZ', ctrlKey: true, bubbles: true, cancelable: true }))
  })
  await flush(60)
  assert.equal(rootEl.querySelectorAll('.ce-clip').length, nRowsBefore, 'narrow: Ctrl+Z restores the original row count')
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

/* ---- ヘッダー（台本・元動画のラベル＋専用フィールド）と 下書き→編集対象を開く ---- */
const openBtn = () => buttonIn(rootEl, '編集対象を開く')
const videoBtn = () => rootEl.querySelector('.ce-field-video .ce-vbtn')
const videoTitlePath = () => String(videoBtn().getAttribute('title') || '').replace(/^元動画:\s*/, '')
const fieldNote = () => rootEl.querySelector('.ce-field-video .ce-vnote')
const scriptSelectEl = () => rootEl.querySelector('.ce-header .stub-select')
const scriptOption = (v) =>
  Array.from(rootEl.querySelectorAll('.ce-header .stub-option')).find((el) => el.getAttribute('data-value') === v)
const scriptSelValue = () => scriptSelectEl().getAttribute('data-value')
async function clickOpenApplied() {
  const btn = openBtn()
  assert.ok(btn, '編集対象を開く button exists')
  assert.equal(btn.disabled, false, '編集対象を開く enabled')
  await click(btn)
  const confirmEl = rootEl.querySelector('.ce-modal[aria-label="未保存の変更があります"]')
  if (confirmEl) {
    const discard = Array.from(confirmEl.querySelectorAll('button')).find((b) => b.textContent.includes('破棄して開く'))
    await click(discard)
  }
}
async function waitProjectCalls(scriptPath, tries) {
  for (let i = 0; i < (tries || 25); i++) {
    await flush(20)
    if (projectCalls.some((c) => c.script_path === scriptPath)) break
  }
  return projectCalls.filter((c) => c.script_path === scriptPath).pop() || null
}
async function waitLoaded() {
  for (let i = 0; i < 25; i++) {
    await flush(20)
    if (loadedIn(rootEl)) break
  }
}

{
  assert.equal(scriptSelValue(), '/data/scripts/first-script.json')
  // ラベル付きフィールド（台本・元動画）／動画は Select ではなく専用フィールド（フィルムアイコン＋1 行名前）
  assert.equal(rootEl.querySelector('.ce-field-script .ce-lbl').textContent, '台本')
  assert.equal(rootEl.querySelector('.ce-field-video .ce-lbl').textContent, '元動画')
  assert.equal(rootEl.querySelectorAll('.ce-header .stub-select').length, 1, 'only the script uses Select now')
  assert.ok(videoBtn().querySelector('.codicon-film'), 'film icon in video field')
  assert.equal(videoBtn().querySelector('.ce-vname').textContent, 'v.mp4', 'current video name shown (1 line ellipsis target)')
  assert.ok(videoBtn().querySelector('.ce-vchange').textContent.includes('変更'))
  assert.ok(['台本に紐づく動画', '今回選んだ動画'].some((t) => fieldNote().textContent.includes(t)), 'binding note shown: ' + fieldNote().textContent)
  // 作業先は通常折りたたみ（問題がある時だけ開く）
  assert.equal(rootEl.querySelector('.ce-pdir-toggle').getAttribute('aria-expanded'), 'false')
  assert.equal(rootEl.querySelector('.ce-path'), null, 'project_dir input collapsed by default')
  await click(rootEl.querySelector('.ce-pdir-toggle'))
  assert.ok(rootEl.querySelector('.ce-path'), '作業先 opens on toggle')
  assert.equal(rootEl.querySelector('.ce-path').value, '/data/projects/first-render')
  await click(rootEl.querySelector('.ce-pdir-toggle'))
  assert.equal(rootEl.querySelector('.ce-path'), null)

  // 台本切替: 下書きのみ更新（メタ追随は維持）。/project は呼ばれない
  projectCalls.length = 0
  const opt = scriptOption('/repo/scripts/sample-script.json')
  assert.ok(opt, 'second script option present')
  await click(opt)
  for (let i = 0; i < 12; i++) await flush(20)
  assert.equal(scriptSelValue(), '/repo/scripts/sample-script.json')
  assert.equal(projectCalls.length, 0, 'selecting a candidate never calls /project by itself')
  assert.equal(videoBtn().querySelector('.ce-vname').textContent, 'other.mp4', 'draft video follows script meta.source_video')
  assert.ok(fieldNote().textContent.includes('台本に紐づく動画'))
  const stillApplied = globalThis.__cePluginStorage.get('lastProject') || {}
  assert.equal(stillApplied.script_path, '/data/scripts/first-script.json', 'lastProject stays on the applied project until opened')

  // 編集対象を開く で初めて /project
  projectCalls.length = 0
  await click(openBtn())
  const pc = await waitProjectCalls('/repo/scripts/sample-script.json')
  assert.ok(pc, 'editing target open triggers /project: ' + JSON.stringify(projectCalls))
  assert.equal(pc.source_video, '/mnt/other.mp4', 'meta.source_video used: ' + JSON.stringify(pc))
  assert.equal(pc.project_dir, '/custom/second-proj', 'meta.project_dir used: ' + JSON.stringify(pc))
  for (let i = 0; i < 25; i++) {
    await flush(20)
    const v = rootEl.querySelector('video')
    if (v && String(v.src || '').includes('/mnt/other.mp4') && loadedIn(rootEl)) break
  }
  const vAfter = rootEl.querySelector('video')
  assert.ok(String(vAfter.src || '').includes('http://192.0.2.10:8770/media?path=%2Fmnt%2Fother.mp4'), 'video element follows meta.source_video: ' + vAfter.src)
  const stored = globalThis.__cePluginStorage.get('lastProject') || {}
  assert.equal(stored.script_path, '/repo/scripts/sample-script.json')
  assert.equal(stored.source_video, '/mnt/other.mp4')
  assert.equal(stored.project_dir, '/custom/second-proj')

  // 元の台本へ戻す（下書き→開く）
  await click(scriptOption('/data/scripts/first-script.json'))
  for (let i = 0; i < 8; i++) await flush(20)
  projectCalls.length = 0
  await clickOpenApplied()
  const pcBack = await waitProjectCalls('/data/scripts/first-script.json')
  assert.ok(pcBack, 'back to first script opens it')
  assert.equal(pcBack.source_video, '/mnt/other.mp4', 'manual/current draft video kept when script has no meta')
  assert.equal(pcBack.project_dir, '/data/projects/first-render')
  await waitLoaded()
}

/* ---- 台本プルダウン: ＋ 新規台本を作成… → 名前入力 → 下書き選択 → 編集対象を開く ---- */
{
  const modal = () => rootEl.querySelector('.ce-modal')
  const modalBtn = (label) =>
    modal() ? Array.from(modal().querySelectorAll('button')).find((b) => b.textContent.includes(label)) : null
  const beforeVideo = videoTitlePath()

  assert.equal(scriptSelValue(), '/data/scripts/first-script.json')
  const newOpt = scriptOption('__new__')
  assert.ok(newOpt, 'sentinel option ＋ 新規台本を作成… present')
  assert.ok(newOpt.textContent.includes('＋ 新規台本を作成…'))

  await click(newOpt)
  assert.ok(modal(), 'modal opens on sentinel selection')
  assert.equal(scriptSelValue(), '/data/scripts/first-script.json', 'selection unchanged while modal open')
  await click(modalBtn('キャンセル'))
  assert.equal(modal(), null, 'cancel closes modal')
  assert.equal(newScriptCalls.length, 0, 'cancel sends no request')
  assert.equal(scriptSelValue(), '/data/scripts/first-script.json')
  // Esc はモーダル内のどこにフォーカスがあっても閉じる
  await click(scriptOption('__new__'))
  assert.ok(modal(), 'modal reopens')
  modal().dispatchEvent(new win.KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true }))
  await flush(20)
  assert.equal(modal(), null, 'Esc closes new-script modal')
  assert.equal(scriptSelValue(), '/data/scripts/first-script.json', 'Esc keeps the script selection')

  await click(scriptOption('__new__'))
  await setInput(modal().querySelector('.ce-modal-inp'), '   ')
  await click(modalBtn('作成'))
  assert.ok(modal() && modal().textContent.includes('台本名を入力してください'), 'empty name validation shown')
  assert.equal(newScriptCalls.length, 0, 'empty name not sent')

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
  assert.equal(scriptSelValue(), '/data/scripts/first-script.json', 'selection unchanged after conflict')

  await setInput(modal().querySelector('.ce-modal-inp'), 'new demo')
  projectCalls.length = 0
  await click(modalBtn('作成'))
  for (let i = 0; i < 25; i++) {
    await flush(20)
    if (scriptSelValue() === '/data/scripts/new-demo-script.json') break
  }
  assert.equal(modal(), null, 'modal closes on success')
  assert.equal(newScriptCalls.length, 2)
  assert.deepEqual(newScriptCalls[1], {
    name: 'new demo',
    source_video: beforeVideo,
    project_dir: '/data/projects/new-demo-render',
  }, 'POST body for new script: ' + JSON.stringify(newScriptCalls[1]))
  assert.equal(scriptSelValue(), '/data/scripts/new-demo-script.json', 'new script selected in dropdown (draft)')
  assert.ok(scriptOption('/data/scripts/new-demo-script.json'), 'new script appears in the refreshed dropdown')
  for (let i = 0; i < 10; i++) await flush(20)
  assert.equal(projectCalls.length, 0, 'new script is only a draft until 編集対象を開く')
  await click(rootEl.querySelector('.ce-pdir-toggle'))
  assert.equal(rootEl.querySelector('.ce-path').value, '/data/projects/new-demo-render', 'project_dir follows defaultProjectDir for new script')
  await click(rootEl.querySelector('.ce-pdir-toggle'))
  assert.equal(videoBtn().querySelector('.ce-vname').textContent, 'other.mp4', 'new script draft keeps current video')

  projectCalls.length = 0
  await click(openBtn())
  const pcNew = await waitProjectCalls('/data/scripts/new-demo-script.json')
  assert.ok(pcNew, 'editing target open for new script: ' + JSON.stringify(projectCalls))
  assert.equal(pcNew.project_dir, '/data/projects/new-demo-render', 'project request uses new project_dir: ' + JSON.stringify(pcNew))
  assert.equal(pcNew.source_video, beforeVideo, 'project request keeps current video: ' + JSON.stringify(pcNew))
  await waitLoaded()
  const storedNew = globalThis.__cePluginStorage.get('lastProject') || {}
  assert.equal(storedNew.script_path, '/data/scripts/new-demo-script.json')
  assert.equal(storedNew.project_dir, '/data/projects/new-demo-render')
  assert.equal(storedNew.source_video, beforeVideo)
}

/* ---- 動画ピッカー: 遅延サムネイル・試聴・キーボード・検索・最近使った・確定は下書きのみ ---- */
{
  const picker = () => rootEl.querySelector('.ce-picker')
  const searchInput = () => rootEl.querySelector('.ce-picker .stub-search')
  const rows = () => Array.from(rootEl.querySelectorAll('.ce-vrow'))
  const rowTexts = () => rows().map((r) => r.textContent)
  const pickerBtn = (label) =>
    picker() ? Array.from(picker().querySelectorAll('button')).find((b) => b.textContent.includes(label)) : null
  const previewVideo = () => rootEl.querySelector('.ce-picker video')
  const expectInline = FAKE.length === 2 && FAKE[0] > 0 && FAKE[0] < 760

  projectCalls.length = 0
  await click(videoBtn())
  assert.ok(picker(), 'picker opens from the video field')
  assert.ok(picker().className.includes(expectInline ? 'is-inline' : 'is-dialog'), 'picker mode follows effective panel width: ' + picker().className)
  if (!expectInline) {
    const dc = rootEl.querySelector('.stub-dialog-content')
    assert.ok(dc && dc.classList.contains('ce-picker-dialog'), 'dialog shell has ce-picker-dialog')
    assert.equal(dc.getAttribute('data-body-class'), 'ce-picker-dialog-body', 'DialogContent receives bodyClassName')
    assert.equal(dc.getAttribute('data-overlay-class'), 'ce-picker-overlay-dim', 'DialogContent receives overlayClassName')
    assert.ok(rootEl.querySelector('.stub-dialog-body.ce-picker-dialog-body'), 'picker sits inside the host body wrapper')
    assert.ok(rootEl.querySelector('.ce-picker .ce-pksplit'), 'dialog picker uses its own split class (not the resizer ce-vsplit)')
    assert.equal(rootEl.querySelector('.ce-picker .ce-vsplit'), null, 'no ce-vsplit class collision inside picker')
    assert.ok(rootEl.querySelector('.ce-picker-dialog-head'), 'dialog header styled separately')
  } else {
    assert.equal(rootEl.querySelector('.ce-picker .ce-vsplit'), null, 'inline picker has no ce-vsplit')
  }
  assert.equal(document.activeElement, searchInput(), 'search field focused on open')
  const hint = rootEl.querySelector('.ce-picker .ce-vhint')
  assert.ok(hint && hint.textContent.includes('名前・パスで検索') && hint.textContent.includes('ケイン'), 'search hint under search field: ' + (hint && hint.textContent))

  // 一覧は更新日新順・疑似仮想化で可視分だけ DOM に出す。サムネは可視行だけ遅延取得
  assert.ok(rows().length > 0 && rows().length < 27, 'virtualized: rendered rows fewer than all 27 videos: ' + rows().length)
  assert.ok(rows()[0].textContent.includes('Highlight'), 'sorted newest first: ' + rows()[0].textContent)
  assert.ok(rows()[0].getAttribute('data-path') === '/mnt/v.mp4')
  assert.equal(rootEl.querySelectorAll('.ce-vrow[data-path="/mnt/clips/clip-20.mp4"]').length, 0, 'offscreen rows are not rendered (lazy)')
  const thumbCount = rootEl.querySelectorAll('.ce-picker .ce-vthumb').length
  assert.ok(thumbCount > 0 && thumbCount <= 10, 'thumbnails only for rendered/visible rows: ' + thumbCount)

  // 行クリックで候補選択（再生はしない・/project も呼ばない）。ホバーでも再生しない
  const firstRow = rows()[0]
  const secondRow = rows()[1]
  assert.ok(secondRow && secondRow.getAttribute('data-path') === '/mnt/other.mp4')
  await pointer(secondRow, 'pointerenter')
  await pointer(secondRow, 'pointerover')
  await click(secondRow)
  assert.equal(secondRow.getAttribute('aria-selected'), 'true', 'row click selects candidate')
  assert.ok(decodeURIComponent(String(previewVideo().getAttribute('src') || '')).includes('/mnt/other.mp4'), 'preview follows selection: ' + previewVideo().getAttribute('src'))
  assert.equal(pickerBtn('10秒試聴').textContent, '10秒試聴', 'selection/hover does not start playback')
  assert.equal(previewVideo().dataset.played, undefined, 'video not played until 10秒試聴')
  assert.equal(projectCalls.length, 0, 'picker interactions never call /project')
  assert.equal(videoBtn().querySelector('.ce-vname').textContent, 'other.mp4', 'draft untouched until この動画を使う')

  // 10秒試聴ボタンで初めて再生（初期は無音）。候補変更で停止
  await click(pickerBtn('10秒試聴'))
  assert.equal(previewVideo().dataset.played, '1', 'trial starts on button click')
  assert.equal(previewVideo().muted, true, 'trial starts muted by default')
  assert.equal(pickerBtn('停止').textContent, '停止')
  await click(pickerBtn('音声を出す'))
  assert.equal(previewVideo().muted, false, 'audio is an explicit operation')
  await click(pickerBtn('無音に戻す'))

  // キーボード: 検索から ↓ で一覧へ、Enter で候補選択（採用は別ボタン）
  searchInput().dispatchEvent(new win.KeyboardEvent('keydown', { key: 'ArrowDown', bubbles: true, cancelable: true }))
  await flush(30)
  assert.equal(document.activeElement, rows()[1], 'ArrowDown from search focuses the current candidate row in the listbox')
  assert.equal(pickerBtn('停止').textContent, '停止', 'arrow focus move alone does not stop/select')
  rows()[1].dispatchEvent(new win.KeyboardEvent('keydown', { key: 'ArrowDown', bubbles: true, cancelable: true }))
  await flush(30)
  assert.equal(document.activeElement, rows()[2], 'ArrowDown moves focus to next row (kept in DOM)')
  rows()[2].dispatchEvent(new win.KeyboardEvent('keydown', { key: 'Enter', bubbles: true, cancelable: true }))
  await flush(30)
  assert.equal(rows()[2].getAttribute('aria-selected'), 'true', 'Enter selects the focused candidate')
  assert.ok(decodeURIComponent(String(previewVideo().getAttribute('src') || '')).includes('/mnt/third.mp4'), 'preview switched to selected candidate')
  assert.equal(pickerBtn('10秒試聴').textContent, '10秒試聴', 'candidate change stops trial playback')
  assert.equal(previewVideo().dataset.paused, '1', 'previous trial was paused on candidate change')
  rows()[2].dispatchEvent(new win.KeyboardEvent('keydown', { key: 'ArrowUp', bubbles: true, cancelable: true }))
  await flush(30)
  assert.equal(document.activeElement, rows()[1], 'ArrowUp moves focus to previous row (kept in DOM)')
  rows()[1].dispatchEvent(new win.KeyboardEvent('keydown', { key: ' ', bubbles: true, cancelable: true }))
  await flush(30)
  assert.equal(rows()[1].getAttribute('aria-selected'), 'true', 'Space selects the focused candidate (adoption still a separate button)')

  // Esc で閉じる: 下書き・編集対象は変わらない
  const beforeDraftVideo = videoTitlePath()
  picker().dispatchEvent(new win.KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true }))
  await flush(30)
  assert.equal(picker(), null, 'Esc closes picker')
  assert.equal(videoTitlePath(), beforeDraftVideo, 'Esc leaves the draft video unchanged')
  assert.equal(projectCalls.length, 0, 'Esc never calls /project')
  assert.equal(globalThis.__cePluginStorage.get('lastProject').source_video, '/mnt/other.mp4', 'applied project unchanged by picker Esc')

  // 再オープン: 検索0件→検索をクリア、最近使った動画
  await click(videoBtn())
  await setInput(searchInput(), 'zzz-not-found')
  await flush(30)
  const zeroNotice = rootEl.querySelector('.ce-picker .ce-vnotice')
  assert.ok(zeroNotice && zeroNotice.textContent.includes('検索条件に合う動画がありません'), '0-hit search message is rendered in DOM: ' + (zeroNotice && zeroNotice.textContent))
  assert.ok(rows().length === 0)
  assert.ok(pickerBtn('検索をクリア'), '検索をクリア button exists on 0 hits')
  await click(pickerBtn('検索をクリア'))
  await flush(30)
  assert.ok(rows().length > 0, 'search clear restores the list')
  await setInput(searchInput(), 'third')
  await flush(30)
  assert.ok(rows().length === 1 && rows()[0].textContent.includes('third clip.mp4'), 'search filters by name')
  await setInput(searchInput(), '')
  await flush(30)
  // 日本語検索（ケイン）で一致する / 全角半角（NFKC）も正規化
  await setInput(searchInput(), 'ケイン')
  await flush(30)
  assert.ok(rows().length === 1 && rows()[0].textContent.includes('ケイン'), 'Japanese search ケイン matches the clip name')
  await setInput(searchInput(), '  third  ')
  await flush(30)
  assert.ok(rows().length === 1 && rows()[0].textContent.includes('third clip.mp4'), 'search query is trimmed')
  await setInput(searchInput(), '')
  await flush(30)
  await click(pickerBtn('最近使った動画'))
  await flush(30)
  const recentTexts = rowTexts()
  assert.ok(recentTexts.length > 0 && recentTexts.length <= 6, 'recent filter shows only recently used videos: ' + recentTexts.length)
  assert.ok(recentTexts.every((t) => !t.includes('clip-')), 'non-recent videos excluded: ' + JSON.stringify(recentTexts))
  assert.ok(recentTexts.some((t) => t.includes('other.mp4')), 'recent includes applied video')
  await click(pickerBtn('すべて'))
  await flush(30)

  // スクロールで別の行が DOM に出る（疑似仮想化の更新）
  const wrap = rootEl.querySelector('.ce-vlistwrap')
  assert.ok(wrap, 'scroll wrap exists')
  wrap.scrollTop = 1200
  wrap.dispatchEvent(new win.Event('scroll', { bubbles: true }))
  await flush(30)
  assert.equal(rootEl.querySelectorAll('.ce-vrow[data-path="/mnt/v.mp4"]').length, 0, 'top rows unmounted after scroll')
  const scrolledRow = rows()[0]
  assert.ok(scrolledRow && scrolledRow.getAttribute('data-path').includes('/mnt/clips/'), 'scrolled rows come from lower part: ' + (scrolledRow && scrolledRow.getAttribute('data-path')))
  assert.ok(rootEl.querySelectorAll('.ce-picker .ce-vthumb').length <= 12, 'thumbnails stay bounded to visible window')

  // 検索で目的のクリップを選んで「この動画を使う」→ 下書きだけ更新
  await setInput(searchInput(), 'clip-03')
  await flush(30)
  assert.ok(rows().length === 1 && rows()[0].getAttribute('data-path') === '/mnt/clips/clip-03.mp4')
  await click(rows()[0])
  await click(pickerBtn('この動画を使う'))
  await flush(30)
  assert.equal(picker(), null, 'confirm closes picker')
  assert.equal(videoBtn().querySelector('.ce-vname').textContent, 'clip-03.mp4', 'この動画を使う updates the draft video')
  assert.ok(fieldNote().textContent.includes('今回選んだ動画'), 'manual change note: ' + fieldNote().textContent)
  assert.equal(projectCalls.length, 0, 'confirm only updates the draft (no /project)')
  assert.equal(globalThis.__cePluginStorage.get('lastProject').source_video, '/mnt/other.mp4', 'applied project unchanged until 編集対象を開く')

  // 編集対象を開く で適用
  await click(openBtn())
  const pcClip = await waitProjectCalls('/data/scripts/new-demo-script.json')
  assert.ok(pcClip && pcClip.source_video === '/mnt/clips/clip-03.mp4', 'applied after 編集対象を開く: ' + JSON.stringify(pcClip))
  await waitLoaded()
  assert.equal((globalThis.__cePluginStorage.get('lastProject') || {}).source_video, '/mnt/clips/clip-03.mp4')

  // キャンセル（ダイアログ/インラインとも footer の キャンセル）は何も変えない
  projectCalls.length = 0
  const appliedVideoBefore = videoTitlePath()
  await click(videoBtn())
  await click(rows()[0]) // 候補を変えるだけ
  await click(pickerBtn('キャンセル'))
  await flush(30)
  assert.equal(picker(), null)
  assert.equal(videoTitlePath(), appliedVideoBefore, 'cancel keeps the draft video')
  assert.equal(projectCalls.length, 0)

  // 未保存の変更があるときの確認（保存して開く／破棄して開く／キャンセル）
  await click(videoBtn())
  await setInput(searchInput(), 'other')
  await flush(30)
  await click(rows()[0])
  await click(pickerBtn('この動画を使う'))
  await flush(30)
  assert.equal(videoBtn().querySelector('.ce-vname').textContent, 'other.mp4')
  // 行を選んでテキストを編集（dirty にする）
  await click(buttonIn(rootEl, '字幕'))
  await pointer(clipEls()[0], 'pointerdown')
  await pointer(clipEls()[0], 'pointerup')
  await flush(30)
  const ta = rootEl.querySelector('textarea')
  assert.ok(ta, 'line textarea visible after selecting a line')
  await setTextarea(ta, '未保存の編集')
  await flush(60)
  projectCalls.length = 0
  await click(openBtn())
  const pm = rootEl.querySelector('.ce-modal[aria-label="未保存の変更があります"]')
  assert.ok(pm, 'unsaved-changes confirm shown')
  const btnLabels = Array.from(pm.querySelectorAll('button')).map((b) => b.textContent)
  assert.ok(btnLabels.some((t) => t.includes('保存して開く')) && btnLabels.some((t) => t.includes('破棄して開く')) && btnLabels.some((t) => t.includes('キャンセル')), 'confirm has 3 choices: ' + btnLabels)
  await click(Array.from(pm.querySelectorAll('button')).find((b) => b.textContent.includes('キャンセル')))
  await flush(30)
  assert.equal(rootEl.querySelector('.ce-modal[aria-label="未保存の変更があります"]'), null, 'cancel closes confirm')
  assert.equal(projectCalls.length, 0, 'cancel keeps the applied project')

  await click(openBtn())
  const pm2 = rootEl.querySelector('.ce-modal[aria-label="未保存の変更があります"]')
  assert.ok(pm2)
  await click(Array.from(pm2.querySelectorAll('button')).find((b) => b.textContent.includes('破棄して開く')))
  const pcDiscard = await waitProjectCalls('/data/scripts/new-demo-script.json')
  assert.ok(pcDiscard && pcDiscard.source_video === '/mnt/other.mp4', 'discard-and-open applies the draft: ' + JSON.stringify(pcDiscard))
  await waitLoaded()

  // 保存して開く: 保存リクエストが 1 回走ってから適用される
  await click(videoBtn())
  await setInput(searchInput(), 'threep-none') // 0件のまま確定不可にしないためクリアして third を選ぶ
  await flush(20)
  await click(pickerBtn('検索をクリア'))
  await flush(30)
  await setInput(searchInput(), 'third')
  await flush(30)
  await click(rows()[0])
  await click(pickerBtn('この動画を使う'))
  await flush(30)
  assert.equal(videoBtn().querySelector('.ce-vname').textContent, 'third.mp4')
  await click(buttonIn(rootEl, '字幕'))
  await pointer(clipEls()[0], 'pointerdown')
  await pointer(clipEls()[0], 'pointerup')
  await flush(30)
  const ta2 = rootEl.querySelector('textarea')
  assert.ok(ta2, 'line textarea visible again after discard-open')
  await setTextarea(ta2, '保存してから開く編集')
  await flush(60)
  const savesBefore = savedPayloads.length
  projectCalls.length = 0
  await click(openBtn())
  const pm3 = rootEl.querySelector('.ce-modal[aria-label="未保存の変更があります"]')
  assert.ok(pm3, 'confirm shown before save-and-open')
  await click(Array.from(pm3.querySelectorAll('button')).find((b) => b.textContent.includes('保存して開く')))
  for (let i = 0; i < 25; i++) {
    await flush(30)
    if (projectCalls.some((c) => c.script_path === '/data/scripts/new-demo-script.json')) break
  }
  assert.equal(savedPayloads.length, savesBefore + 1, 'save-and-open saves first')
  assert.equal(savedPayloads[savedPayloads.length - 1].source_video, '/mnt/other.mp4', 'save happened for the previously applied project')
  const pcSaved = projectCalls.find((c) => c.script_path === '/data/scripts/new-demo-script.json')
  assert.ok(pcSaved && pcSaved.source_video === '/mnt/third.mp4', 'then opens the new draft: ' + JSON.stringify(projectCalls))
  await waitLoaded()
}

/* ---- ピッカー: 最近使った動画が0件のときもメッセージと「すべて」への導線を出す ---- */
{
  globalThis.__cePluginStorage.set('recentVideos', [])
  await click(videoBtn())
  await flush(40)
  const pickerEl = () => rootEl.querySelector('.ce-picker')
  const pbtn = (label) => Array.from(pickerEl().querySelectorAll('button')).find((b) => b.textContent.includes(label))
  assert.ok(pickerEl(), 'picker opens for recent-empty check')
  await click(pbtn('最近使った動画'))
  await flush(40)
  const nr = pickerEl().querySelector('.ce-vnotice')
  assert.ok(nr && nr.textContent.includes('検索条件に合う動画がありません'), 'recent-empty notice visible: ' + (nr && nr.textContent))
  const allBtn = pbtn('すべての動画を表示')
  assert.ok(allBtn, 'recent-empty offers すべての動画を表示')
  await click(allBtn)
  await flush(40)
  assert.ok(pickerEl().querySelectorAll('.ce-vrow').length > 0, 'すべての動画を表示 restores the list')
  await click(pbtn('キャンセル'))
  await flush(30)
  assert.equal(rootEl.querySelector('.ce-picker'), null, 'picker closes after recent-empty check')
}

/* ---- 音声（TTS）ビュー: 声チップ・この台本で使う声・プロバイダ管理・接続テスト/試聴 ---- */
{
  const ttsWide = !(FAKE.length === 2 && FAKE[0] > 0 && FAKE[0] < 760)
  const ttsViewEl = () => rootEl.querySelector('.ce-tts')
  const ttsBtn = (label, scope) => {
    const rootScope = scope || ttsViewEl() || rootEl
    return Array.from(rootScope.querySelectorAll('button')).find((b) => b.textContent.includes(label))
  }
  const ttsField = (label) => Array.from((ttsViewEl() || rootEl).querySelectorAll('.ce-tts-field')).find((el) => {
    const l = el.querySelector('.ce-lbl')
    return l && l.textContent.includes(label)
  })
  const ttsInput = (label) => {
    const f = ttsField(label)
    return f ? f.querySelector('input') : null
  }
  const ttsOption = (label, value) => {
    const f = ttsField(label)
    return f ? Array.from(f.querySelectorAll('.stub-option')).find((o) => o.getAttribute('data-value') === value) : null
  }
  const ensureList = async () => {
    if (ttsWide) return
    if (rootEl.querySelector('.ce-tts-stepbar') && !rootEl.querySelector('.ce-tts-detailpane')) return
    if (rootEl.querySelector('.ce-tts-listpane')) {
      await click(ttsBtn('プロバイダを管理 →'))
      await flush(30)
      return
    }
    const back = rootEl.querySelector('.ce-tts-stepbar button')
    await click(back)
    await flush(30)
    const discard = Array.from(rootEl.querySelectorAll('.ce-tts-confirm button')).find((b) => b.textContent.includes('破棄して戻る'))
    if (discard) {
      await click(discard)
      await flush(30)
    }
  }
  const ensureDetail = async (pid) => {
    if (ttsWide) {
      const item = rootEl.querySelector(`.ce-tts-item[data-provider="${pid}"]`)
      assert.ok(item, 'provider item ' + pid)
      await click(item)
      await flush(30)
      return
    }
    if (!rootEl.querySelector('.ce-tts-listpane')) {
      if (rootEl.querySelector('.ce-tts-detailpane')) {
        await click(rootEl.querySelector('.ce-tts-stepbar button'))
        await flush(30)
      } else {
        await click(ttsBtn('プロバイダを管理 →'))
        await flush(30)
      }
    }
    const item = rootEl.querySelector(`.ce-tts-item[data-provider="${pid}"]`)
    assert.ok(item, 'provider item narrow ' + pid)
    await click(item)
    await flush(30)
  }
  const topBackBtn = () => {
    const scope = ttsViewEl()
    return scope ? Array.from(scope.querySelectorAll('.ce-tts-head button')).find((b) => b.textContent.includes('戻る')) : null
  }
  const applyStatusEl = () => rootEl.querySelector('#ce-tts-voice-status')
  const detailTestEl = () => rootEl.querySelector('[data-ce-tts-test]')
  const readProviderStatus = async (pid) => {
    if (!ttsWide) await ensureList()
    const el = rootEl.querySelector(`.ce-tts-item[data-provider="${pid}"]`)
    const txt = el ? el.textContent : ''
    if (!ttsWide) await ensureDetail(pid)
    return txt
  }

  // 1) ヘッダーの声チップ（未設定）
  const chip = rootEl.querySelector('.ce-voicechip')
  assert.ok(chip && chip.textContent.includes('声:'), 'voice chip in header: ' + (chip && chip.textContent))
  assert.ok(chip.textContent.includes('声: 未設定'), 'initially unset: ' + chip.textContent)
  await click(chip)
  await flush(60)
  assert.ok(ttsViewEl(), 'TTS view opens')
  assert.ok(ttsViewEl().textContent.includes('音声（TTS）'), 'TTS view heading')
  assert.ok(ttsViewEl().textContent.includes('音声が未設定です'), 'initial note 音声が未設定です')
  assert.ok(ttsViewEl().textContent.includes('この台本で使う声'), 'section: この台本で使う声')
  assert.ok(applyStatusEl() && applyStatusEl().getAttribute('data-ce-tts-apply') === 'not-applied', 'initial apply status is 未適用: ' + (applyStatusEl() && applyStatusEl().textContent))
  assert.ok(ttsViewEl().contains(document.activeElement), 'opening TTS moves focus inside the panel')
  assert.ok(rootEl.querySelector('.ce-tts-overlay').getAttribute('aria-modal') === 'true', 'TTS overlay is modal dialog')
  for (let i = 0; i < 15; i++) {
    await flush(20)
    if (ttsOption('プロバイダ', 'irodori-openai')) break
  }
  const provTrigger = rootEl.querySelector('.ce-tts-form .ce-sel')
  assert.ok(provTrigger && provTrigger.id === 'ce-tts-f-provider' && provTrigger.getAttribute('aria-labelledby') === 'ce-tts-lbl-provider', 'provider Select trigger has id + aria-labelledby')
  assert.ok(rootEl.querySelector('label#ce-tts-lbl-provider[for="ce-tts-f-provider"]'), 'provider label htmlFor matches trigger id')
  assert.equal(rootEl.querySelector('.ce-tts-form .stub-option[data-value="voicevox"]'), null, 'coming_soon/未設定 provider is not offered for voice selection')
  assert.ok(rootEl.querySelector('.ce-tts-form .stub-option[data-value="irodori-openai"]') && rootEl.querySelector('.ce-tts-form .stub-option[data-value="qwen3tts"]'), 'only enabled configured providers offered')
  for (let i = 0; i < 20; i++) {
    await flush(20)
    if (rootEl.querySelector('.ce-tts-form .stub-option[data-value="none"]')) break
  }
  const voiceNoneOpt = rootEl.querySelector('.ce-tts-form .stub-option[data-value="none"]')
  assert.ok(voiceNoneOpt && voiceNoneOpt.textContent.includes('指定なし（none）'), 'voice list exposes none as 指定なし（none） option: ' + (voiceNoneOpt && voiceNoneOpt.textContent))
  if (ttsWide) {
    assert.ok(rootEl.querySelector('.ce-tts-grid.is-wide'), 'wide: 2-column provider grid')
    assert.ok(ttsViewEl().textContent.includes('プロバイダを管理'), 'wide: provider management section')
  } else {
    assert.equal(rootEl.querySelector('.ce-tts-grid.is-wide'), null, 'narrow: single column step screen')
    assert.ok(ttsBtn('プロバイダを管理 →'), 'narrow: step button to provider list')
  }

  // 2) 声の指定: 文章で指定（キャプション）
  for (let i = 0; i < 15; i++) {
    await flush(20)
    if (ttsOption('声の指定', 'caption')) break
  }
  const optCap = ttsOption('声の指定', 'caption')
  assert.ok(optCap, 'voice mode option: caption')
  await click(optCap)
  await flush(30)
  assert.ok(ttsInput('声の特徴'), 'caption input appears')
  assert.ok(ttsInput('話し方'), 'style_caption input appears')
  assert.ok(ttsInput('速度'), 'speed input appears')
  await setInput(ttsInput('声の特徴'), '落ち着いた低めの女性')
  await setInput(ttsInput('話し方'), '少しゆっくり')
  await setInput(ttsInput('速度'), '1.1')
  await flush(30)

  // 適用エラーは成功色にしない（未適用でもエラーと区別）
  await setInput(ttsInput('声の特徴'), '')
  await flush(20)
  await click(ttsBtn('この台本で使う'))
  await flush(20)
  assert.equal(applyStatusEl().getAttribute('data-ce-tts-apply'), 'error', 'apply with empty caption is error state')
  assert.ok(applyStatusEl().className.includes('is-error') && !applyStatusEl().className.includes('is-ok'), 'apply error uses error style, not success')
  assert.equal(applyStatusEl().getAttribute('role'), 'alert')
  assert.ok(applyStatusEl().textContent.includes('声の特徴'), 'apply error message')
  await setInput(ttsInput('声の特徴'), '落ち着いた低めの女性')
  await flush(20)
  assert.equal(applyStatusEl().getAttribute('data-ce-tts-apply'), 'not-applied', 'editing again returns to 未適用')

  // 試聴: クリックするまで合成・再生しない
  assert.equal(ttsPreviewCalls.length, 0, 'no preview before clicking 試聴')
  await click(ttsBtn('試聴'))
  await flush(10)
  assert.ok(ttsViewEl().textContent.includes('試聴を合成中…'), 'loading text 試聴を合成中…')
  for (let i = 0; i < 15; i++) {
    await flush(20)
    if (ttsBtn('試聴を再生')) break
  }
  assert.equal(ttsPreviewCalls.length, 1, 'preview called once')
  const pvBody = ttsPreviewCalls[0]
  assert.equal(pvBody.provider.id, 'irodori-openai', 'preview uses selected provider config')
  assert.equal(pvBody.provider.base_url, 'http://127.0.0.1:8088')
  assert.equal(pvBody.tts.providerId, 'irodori-openai')
  assert.equal(pvBody.tts.voice_mode, 'caption')
  assert.equal(pvBody.tts.voice, 'none', 'caption mode sends voice none')
  assert.equal(pvBody.tts.voice_caption, '落ち着いた低めの女性')
  assert.equal(pvBody.tts.style_caption, '少しゆっくり')
  assert.equal(pvBody.tts.speed, 1.1)
  assert.ok(!('text' in pvBody) && !('input' in pvBody), 'script text is never sent for preview')
  const audioEl = () => rootEl.querySelector('audio[data-ce-tts-audio="voice"]')
  assert.ok(audioEl() && String(audioEl().src).startsWith('data:audio/wav;base64,'), 'preview audio data URL')
  await click(ttsBtn('試聴を再生'))
  await flush(20)
  assert.equal(audioEl().dataset.played, '1', 'play only after explicit 試聴を再生')
  assert.ok(ttsBtn('停止'), 'playing shows 停止')
  assert.ok(ttsViewEl().textContent.includes('再生中'), 'playing label 再生中')
  await click(ttsBtn('停止'))
  await flush(20)
  assert.equal(audioEl().dataset.paused, '1', '停止 pauses playback')

  // 遅れて返った試聴応答は入力変更後に採用しない
  await setInput(ttsInput('話し方'), '少しゆっくりA')
  await flush(20)
  const lateCalls = ttsPreviewCalls.length
  await click(ttsBtn('試聴'))
  await flush(4)
  await setInput(ttsInput('話し方'), '少しゆっくりB')
  await flush(140)
  assert.equal(ttsPreviewCalls.length, lateCalls + 1, 'late voice preview request was sent')
  assert.equal(audioEl(), null, 'late voice preview response ignored after input changed')
  assert.ok(ttsBtn('試聴'), 'voice preview returns to idle after late response is ignored')
  await setInput(ttsInput('話し方'), '少しゆっくり')
  await flush(20)

  // 入力変更で古いテスト結果を「未確認」に戻す（プレビューは初期状態へ）
  await setInput(ttsInput('話し方'), '少しゆっくり2')
  await flush(20)
  assert.ok(ttsBtn('試聴'), 'input change resets preview to idle')
  assert.equal(audioEl(), null, 'stale preview audio dropped')
  // ローカル検証: 文章が空ならリクエストせずメッセージ
  await setInput(ttsInput('声の特徴'), '')
  await flush(20)
  const callsBefore = ttsPreviewCalls.length
  await click(ttsBtn('試聴'))
  await flush(30)
  assert.equal(ttsPreviewCalls.length, callsBefore, 'local validation prevents /tts/preview request')
  assert.ok(ttsViewEl().textContent.includes('声の特徴を文章で入力してください'), 'validation message shown')

  // MeanFlow の voice_caption 400: サーバーの error.message を状態表示にそのまま出す
  await setInput(ttsInput('声の特徴'), 'meanflow caption')
  await flush(20)
  await click(ttsBtn('試聴'))
  await flush(80)
  const mfStatus = rootEl.querySelector('.ce-tts-status.is-error')
  assert.ok(mfStatus && mfStatus.getAttribute('role') === 'alert', 'MeanFlow 400 uses error status')
  assert.ok(mfStatus.textContent.includes('サーバーエラー (HTTP 400)') && mfStatus.textContent.includes('This MeanFlow model was distilled without voice captions'), 'MeanFlow 400 detail shown in UI: ' + (mfStatus && mfStatus.textContent))
  assert.ok(mfStatus.textContent.includes('use a speaker reference or no speaker condition'), 'full server error.message visible')
  assert.equal(rootEl.querySelector('audio[data-ce-tts-audio="voice"]'), null, 'no audio on caption 400')

  // 声を入力し直して「この台本で使う」
  await setInput(ttsInput('声の特徴'), '落ち着いた低めの女性')
  await flush(20)
  await setInput(ttsInput('話し方'), '少しゆっくり')
  await flush(20)
  await click(ttsBtn('この台本で使う'))
  await flush(30)
  assert.ok(ttsViewEl().textContent.includes('適用済み（未保存）'), 'apply message shows applied-unsaved (distinct from saved/error): ' + ttsViewEl().textContent.slice(0, 400))
  assert.equal(rootEl.querySelector('#ce-tts-voice-status').getAttribute('data-ce-tts-apply'), 'applied-unsaved')
  await click(topBackBtn())
  await flush(30)
  assert.equal(rootEl.querySelector('.ce-tts'), null, 'TTS view closes')
  assert.ok(rootEl.querySelector('.ce-voicechip').textContent.includes('声: Irodori-TTS / 落ち着いた低めの女性'),
    'chip updates after apply: ' + rootEl.querySelector('.ce-voicechip').textContent)

  // 台本への保存は通常の保存操作（設定を保存とは別）
  await click(buttonIn(rootEl, '保存'))
  for (let i = 0; i < 25; i++) {
    await flush(20)
    if (savedPayloads.length && savedPayloads[savedPayloads.length - 1].meta && savedPayloads[savedPayloads.length - 1].meta.tts) break
  }
  const savedLast = savedPayloads[savedPayloads.length - 1]
  assert.ok(savedLast.meta && savedLast.meta.tts, 'save payload includes meta.tts')
  assert.deepEqual(savedLast.meta.tts, {
    providerId: 'irodori-openai',
    model: 'irodori-tts',
    voice_mode: 'caption',
    voice: 'none',
    voice_caption: '落ち着いた低めの女性',
    style_caption: '少しゆっくり',
    speed: 1.1,
  }, 'meta.tts schema: ' + JSON.stringify(savedLast.meta.tts))

  // 3) 再オープン: 保存した声が復元される / プロバイダ一覧の状態表示
  await click(rootEl.querySelector('.ce-voicechip'))
  await flush(60)
  assert.ok(ttsInput('声の特徴') && ttsInput('声の特徴').value === '落ち着いた低めの女性', 'reopened voice caption restored')
  assert.equal(applyStatusEl().getAttribute('data-ce-tts-apply'), 'applied-saved', 'reopened saved voice shows 適用済み（保存済み）')
  assert.ok(applyStatusEl().textContent.includes('適用済み（保存済み）'))
  assert.ok(ttsViewEl().contains(document.activeElement), 'reopening TTS focuses inside')
  for (let i = 0; i < 20; i++) {
    await flush(20)
    if (rootEl.querySelector('.ce-tts-item')) break
  }
  await ensureList()
  const itemIro = rootEl.querySelector('.ce-tts-item[data-provider="irodori-openai"]')
  assert.ok(itemIro.textContent.includes('Irodori-TTS'), 'provider name listed')
  assert.ok(itemIro.textContent.includes('使用中'), 'list shows 使用中: ' + itemIro.textContent)
  assert.ok(itemIro.querySelector('.codicon-check'), 'check icon for 使用中 (not color alone)')
  assert.ok(itemIro.querySelector('.ce-tts-dot'), 'status dot present')
  const itemVV = rootEl.querySelector('.ce-tts-item[data-provider="voicevox"]')
  assert.ok(itemVV && itemVV.disabled && itemVV.textContent.includes('今後対応予定'), 'voicevox disabled / 今後対応予定')
  const itemCpu = rootEl.querySelector('.ce-tts-item[data-provider="irodori-cpu"]')
  assert.ok(itemCpu && itemCpu.textContent.includes('Irodori CPU（内蔵）'), 'CPU provider listed with Irodori label')
  const addBtn = ttsBtn('＋ 音声プロバイダを追加')
  assert.ok(addBtn, 'add provider button')
  await click(addBtn)
  await flush(20)
  const tplVV = rootEl.querySelector('.ce-tts-template[data-template="voicevox"]')
  const tplOpen = rootEl.querySelector('.ce-tts-template[data-template="openai"]')
  assert.ok(tplVV && tplVV.disabled, 'VOICEVOX template disabled')
  assert.ok(tplOpen, 'OpenAI-compatible template available')
  const tplCpu = rootEl.querySelector('.ce-tts-template[data-template="irodori-cpu"]')
  assert.ok(tplCpu && tplCpu.textContent.includes('Irodori CPU（内蔵）'), 'CPU template available')

  // 4) 詳細: 保存前の入力でも接続テスト・試聴できる／入力変更で未確認へ
  await ensureDetail('irodori-openai')
  await flush(40)
  const detailBaseInput = ttsInput('ベースURL')
  assert.ok(detailBaseInput, 'detail base URL field')
  assert.equal(detailBaseInput.value, 'http://127.0.0.1:8088', 'detail shows saved base_url')
  assert.ok(ttsViewEl().textContent.includes('127.0.0.1 は Cutline のバックエンドが動くマシン'), 'loopback note')
  const nameInput = ttsInput('表示名')
  await setInput(nameInput, 'My Irodori')
  await flush(20)
  const detailPane = () => rootEl.querySelector('.ce-tts-detailpane')
  const testBtn = () => ttsBtn('接続テスト', detailPane())
  const testCallsBefore = ttsTestCalls.length
  await click(testBtn())
  await flush(40)
  assert.equal(ttsTestCalls.length, testCallsBefore + 1, 'test called with unsaved input')
  assert.equal(ttsTestCalls[ttsTestCalls.length - 1].provider.name, 'My Irodori', 'unsaved name included in /tts/test')
  assert.ok(ttsViewEl().textContent.includes('接続OK・合成未確認'), 'test ok message 接続OK・合成未確認')
  assert.equal(detailTestEl().getAttribute('data-ce-tts-server-state'), 'ok', 'detail test keeps server state (ok)')
  // 遅れて返った接続テスト応答は、入力が変わったら採用しない
  await setInput(detailBaseInput, 'http://127.0.0.1:1/slowtest')
  await flush(20)
  const slowCalls = ttsTestCalls.length
  await click(testBtn())
  await flush(5)
  await setInput(nameInput, 'My Irodori 2')
  await flush(150)
  assert.equal(ttsTestCalls.length, slowCalls + 1, 'slow test request sent')
  assert.equal(detailTestEl().getAttribute('data-ce-tts-test'), 'idle', 'late test response ignored after input change')
  assert.ok(detailTestEl().textContent.includes('未確認'), 'late test keeps 未確認')
  await setInput(detailBaseInput, 'http://127.0.0.1:8088')
  await flush(20)
  await flush(20)
  const testStatus = rootEl.querySelector('[data-ce-tts-test]')
  assert.ok(testStatus && testStatus.textContent.includes('未確認'), 'input change resets test status to 未確認')
  for (const [baseUrl, expectText] of [
    ['http://127.0.0.1:1/unauth', '認証に失敗しました。環境変数名とサーバー側のキーを確認してください'],
    ['http://127.0.0.1:1/timeout', '接続がタイムアウトしました'],
    ['http://127.0.0.1:1/err500', 'サーバーエラー (HTTP 503)'],
    ['http://127.0.0.1:1/reachable', 'サーバーに到達・合成未確認'],
    ['http://bad', '接続できません。URLとサーバーの起動状態を確認してください'],
  ]) {
    await setInput(detailBaseInput, baseUrl)
    await flush(20)
    await click(testBtn())
    await flush(40)
    assert.ok(ttsViewEl().textContent.includes(expectText), 'test message for ' + baseUrl + ': ' + expectText)
    if (baseUrl.includes('unauth')) assert.equal(detailTestEl().getAttribute('data-ce-tts-server-state'), 'unauthorized', '401 state preserved in UI')
    if (baseUrl.includes('timeout')) assert.equal(detailTestEl().getAttribute('data-ce-tts-server-state'), 'timeout', 'timeout state preserved in UI')
    if (baseUrl.includes('err500')) {
      assert.equal(detailTestEl().getAttribute('data-ce-tts-server-state'), 'server_error', 'HTTP error state preserved in UI')
      assert.ok(detailTestEl().className.includes('is-error') && detailTestEl().getAttribute('role') === 'alert', 'server error uses alert styling')
    }
    if (baseUrl.includes('reachable')) {
      assert.equal(detailTestEl().getAttribute('data-ce-tts-test'), 'reachable', 'reachable-only is distinct from full ok test')
      assert.equal(detailTestEl().getAttribute('data-ce-tts-server-state'), 'reachable')
    }
  }
  await setInput(detailBaseInput, 'http://127.0.0.1:8088')
  await flush(20)
  // 詳細フォームのラベル関連付け・補足・サンプル試聴の明記
  for (const [labelKey, fieldId] of [['表示名', 'ce-tts-d-name'], ['ベースURL', 'ce-tts-d-base'], ['APIモデル名（model）', 'ce-tts-d-model'], ['認証用の環境変数名（任意）', 'ce-tts-d-env']]) {
    const fld = ttsField(labelKey)
    const lbl = fld && fld.querySelector('label')
    const inp = fld && fld.querySelector('input')
    assert.ok(lbl && inp && lbl.getAttribute('for') === inp.id && inp.id === fieldId, 'label htmlFor/id linked for ' + labelKey)
  }
  const baseFieldInput = ttsInput('ベースURL')
  assert.ok(baseFieldInput.getAttribute('aria-describedby') === 'ce-tts-d-base-hint' && rootEl.querySelector('#ce-tts-d-base-hint'), 'base URL aria-describedby points to existing hint')
  assert.ok(ttsViewEl().textContent.includes('サンプル音声で試聴') && ttsViewEl().textContent.includes('台本の声ではなく'), 'detail preview is labeled as sample audio, not the script voice')
  assert.ok(rootEl.querySelector('.ce-tts-sample-note'), 'sample-note explains probe voice')

  // 遅れて返った詳細試聴応答は入力変更後に採用しない
  await setInput(detailBaseInput, 'http://127.0.0.1:1/slowpreview')
  await flush(20)
  const slowPrevBefore = ttsPreviewCalls.length
  await click(ttsBtn('サンプル音声で試聴', detailPane()))
  await flush(5)
  await setInput(nameInput, 'My Irodori 2x')
  await flush(150)
  assert.equal(ttsPreviewCalls.length, slowPrevBefore + 1, 'slow detail preview requested')
  assert.equal(rootEl.querySelector('audio[data-ce-tts-audio="detail"]'), null, 'late detail preview response ignored after input change')
  assert.ok(ttsBtn('サンプル音声で試聴', detailPane()), 'detail preview returns to idle after late response ignored')
  await setInput(nameInput, 'My Irodori 2')
  await setInput(detailBaseInput, 'http://127.0.0.1:8088')
  await flush(20)

  // 詳細の試聴（保存前の入力）
  const detailPrevBefore = ttsPreviewCalls.length
  await click(ttsBtn('サンプル音声で試聴', detailPane()))
  await flush(40)
  assert.equal(ttsPreviewCalls.length, detailPrevBefore + 1, 'detail preview calls /tts/preview')
  const dpBody = ttsPreviewCalls[ttsPreviewCalls.length - 1]
  assert.equal(dpBody.provider.id, 'irodori-openai')
  assert.ok(dpBody.tts && dpBody.tts.voice_mode === 'caption' && dpBody.tts.voice === 'none', 'detail preview uses fixed caption sample, never guesses default voice id: ' + JSON.stringify(dpBody.tts))
  for (let i = 0; i < 15; i++) {
    await flush(20)
    if (ttsBtn('サンプル音声を再生', detailPane())) break
  }
  assert.ok(rootEl.querySelector('audio[data-ce-tts-audio="detail"]'), 'detail preview audio rendered')

  // 設定を保存（この台本で使うとは別操作）
  const saveCallsBefore = ttsSaveCalls.length
  const revBefore = ttsRevision
  await click(ttsBtn('設定を保存', detailPane()))
  await flush(50)
  assert.equal(ttsSaveCalls.length, saveCallsBefore + 1, '設定を保存 saves provider')
  assert.equal(ttsSaveCalls[ttsSaveCalls.length - 1].provider.name, 'My Irodori 2', 'unsaved detail input saved')
  assert.equal(ttsRevision, revBefore + 1, 'settings revision incremented')
  assert.ok(ttsViewEl().textContent.includes('設定を保存しました'), 'save confirmation shown')
  // 保存直後は「変更扱い」にならない（初期値と一致 = dirty ではない）: 設定を保存後に戻ると確認が出ないことを後で確認

  // 一覧の旧結果は現在の保存済み設定と一致する時だけ採用（不一致は中立ドット＋未確認）
  await setInput(ttsInput('ベースURL'), 'http://127.0.0.1:9999')
  await flush(20)
  await click(ttsBtn('設定を保存', detailPane()))
  await flush(60)
  let stTxt = await readProviderStatus('irodori-openai')
  assert.ok(stTxt.includes('未確認') && !stTxt.includes('接続OK'), 'saved base change invalidates old list OK result: ' + stTxt)
  await click(ttsBtn('接続テスト', detailPane()))
  await flush(60)
  stTxt = await readProviderStatus('irodori-openai')
  assert.ok(stTxt.includes('接続OK'), 'matching saved-config test updates list to 接続OK: ' + stTxt)
  await setInput(ttsInput('ベースURL'), 'http://127.0.0.1:8088')
  await flush(20)
  await click(ttsBtn('設定を保存', detailPane()))
  await flush(60)
  stTxt = await readProviderStatus('irodori-openai')
  assert.ok(stTxt.includes('未確認') && !stTxt.includes('接続OK'), 'old sig result not reused after saving different config: ' + stTxt)
  await click(ttsBtn('接続テスト', detailPane()))
  await flush(60)
  stTxt = await readProviderStatus('irodori-openai')
  assert.ok(stTxt.includes('接続OK'), 'fresh test for restored config updates list: ' + stTxt)
  assert.equal(ttsInput('表示名').value, 'My Irodori 2', 'provider name remains saved My Irodori 2')

  // 狭幅: 詳細から未保存のまま戻るときだけ確認（破棄で未保存入力が消える）
  if (!ttsWide) {
    await setInput(ttsInput('表示名'), 'Unsaved Edit')
    await flush(20)
    const backBtn = rootEl.querySelector('.ce-tts-stepbar button')
    assert.ok(backBtn && backBtn.textContent.includes('プロバイダ一覧'), 'narrow detail back button')
    await click(backBtn)
    await flush(20)
    assert.ok(rootEl.querySelector('.ce-tts-confirm'), 'narrow back confirm shown for unsaved input')
    await click(ttsBtn('編集を続ける'))
    await flush(20)
    assert.equal(rootEl.querySelector('.ce-tts-confirm'), null, 'keep editing dismisses confirm')
    await click(rootEl.querySelector('.ce-tts-stepbar button'))
    await flush(20)
    assert.ok(rootEl.querySelector('.ce-tts-confirm'), 'confirm appears again')
    await click(ttsBtn('破棄して戻る'))
    await flush(30)
    assert.equal(rootEl.querySelector('.ce-tts-detailpane'), null, 'narrow returns to provider list')
    assert.ok(rootEl.querySelector('.ce-tts-listpane'), 'narrow provider list screen')
  }

  // テンプレートから新しいプロバイダを追加（未保存の詳細フォーム）
  await ensureList()
  await click(ttsBtn('＋ 音声プロバイダを追加'))
  await flush(20)
  await click(rootEl.querySelector('.ce-tts-template[data-template="openai"]'))
  await flush(40)
  assert.equal(rootEl.querySelectorAll('.ce-tts-detailpane').length, 1, 'template opens detail')
  assert.ok(rootEl.querySelector('.ce-tts-detailpane').textContent.includes('OpenAI互換カスタム'), 'openai template detail shown')
  assert.ok(ttsViewEl().textContent.includes('未設定'), 'new template marked 未設定')

  // ビューを閉じる（狭幅は detail → list → use → close と戻る）
  for (let i = 0; i < 5 && rootEl.querySelector('.ce-tts'); i++) {
    await click(topBackBtn())
    await flush(30)
    const discard = Array.from(rootEl.querySelectorAll('.ce-tts-confirm button')).find((b) => b.textContent.includes('破棄して戻る'))
    if (discard) {
      await click(discard)
      await flush(30)
    }
  }
  assert.equal(rootEl.querySelector('.ce-tts'), null, 'TTS view closed at end')


  /* ---- 破棄確認・フォーカス・無効設定・OpenAI速度対応・参照音声モード ---- */
  const openTts = async () => {
    await click(rootEl.querySelector('.ce-voicechip'))
    await flush(60)
    for (let i = 0; i < 25; i++) {
      await flush(20)
      if (rootEl.querySelector('.ce-tts') && rootEl.querySelector('.ce-tts-form .ce-sel')) break
    }
    assert.ok(rootEl.querySelector('.ce-tts'), 'TTS reopened')
  }
  const ensureUse = async () => {
    if (ttsWide) return
    for (let i = 0; i < 5 && !rootEl.querySelector('.ce-tts-next'); i++) {
      const stepBtn = rootEl.querySelector('.ce-tts-stepbar button') || topBackBtn()
      await click(stepBtn)
      await flush(30)
    }
    assert.ok(rootEl.querySelector('.ce-tts-next') || ttsWide, 'narrow returned to use step')
  }
  const closeNoConfirm = async () => {
    for (let i = 0; i < 6 && rootEl.querySelector('.ce-tts'); i++) {
      await click(topBackBtn())
      await flush(30)
      assert.equal(rootEl.querySelector('.ce-tts-confirm'), null, 'clean close shows no discard confirm (iter ' + i + ')')
    }
    assert.equal(rootEl.querySelector('.ce-tts'), null, 'TTS closed cleanly')
  }

  // 1) 保存直後の未変更フォームは破棄確認を出さずに閉じられる（wide/narrow 共通）
  await openTts()
  await ensureDetail('irodori-openai')
  await click(ttsBtn('設定を保存', detailPane()))
  await flush(60)
  assert.ok(rootEl.querySelector('.ce-tts-confirm') === null, 'save success message alone does not imply dirty')
  if (ttsWide) {
    await click(topBackBtn())
    await flush(30)
    assert.equal(rootEl.querySelector('.ce-tts-confirm'), null, 'wide closes after clean save without confirm')
    assert.equal(rootEl.querySelector('.ce-tts'), null, 'closed after clean save')
  } else {
    await click(rootEl.querySelector('.ce-tts-stepbar button'))
    await flush(30)
    assert.equal(rootEl.querySelector('.ce-tts-confirm'), null, 'narrow detail->list after clean save has no confirm')
    await closeNoConfirm()
  }
  assert.equal(document.activeElement, rootEl.querySelector('.ce-voicechip'), 'focus returns to voice chip after closing TTS')

  // 2) 詳細の未保存編集は wide(narrow含む) で閉じる/戻るときに必ず確認。フォーカスは確認内に移り Tab は循環
  await openTts()
  await ensureDetail('irodori-openai')
  const dirtyName = ttsInput('表示名')
  await setInput(dirtyName, 'Dirty Close')
  await flush(20)
  await click(topBackBtn())
  await flush(30)
  const cfClose = rootEl.querySelector('.ce-tts-confirm')
  assert.ok(cfClose, 'dirty detail asks before closing/back')
  assert.ok(cfClose.getAttribute('role') === 'alertdialog' && cfClose.getAttribute('aria-modal') === 'true', 'confirm is focus-managed alertdialog')
  assert.ok(cfClose.contains(document.activeElement), 'focus moves into confirm')
  const keepBtn = Array.from(cfClose.querySelectorAll('button')).find((b) => b.textContent.includes('編集を続ける'))
  const discBtn = Array.from(cfClose.querySelectorAll('button')).find((b) => b.textContent.includes('破棄して'))
  assert.ok(keepBtn && discBtn, 'confirm buttons present')
  assert.ok(discBtn.textContent.includes(ttsWide ? '閉じる' : '戻る'), 'discard label matches route: ' + discBtn.textContent)
  discBtn.focus()
  discBtn.dispatchEvent(new win.KeyboardEvent('keydown', { key: 'Tab', bubbles: true, cancelable: true }))
  await flush(10)
  assert.equal(document.activeElement, keepBtn, 'Tab inside confirm wraps to first button')
  await click(keepBtn)
  await flush(20)
  assert.equal(rootEl.querySelector('.ce-tts-confirm'), null, 'keep editing dismisses confirm')
  assert.equal(ttsInput('表示名').value, 'Dirty Close', 'edited input survives keep editing')
  await click(topBackBtn())
  await flush(20)
  const disc2 = Array.from(rootEl.querySelector('.ce-tts-confirm').querySelectorAll('button')).find((b) => b.textContent.includes('破棄して'))
  await click(disc2)
  await flush(30)
  if (ttsWide) {
    assert.equal(rootEl.querySelector('.ce-tts'), null, 'wide dirty close discards and closes')
  } else {
    assert.ok(rootEl.querySelector('.ce-tts-listpane'), 'narrow dirty back discards to provider list')
    await closeNoConfirm()
  }

  // 3) 幅/経路に関係なく、プロバイダを切り替える時も未保存入力を守る
  if (ttsWide) {
    await openTts()
    await ensureDetail('irodori-openai')
    await setInput(ttsInput('表示名'), 'Dirty Switch')
    await flush(20)
    await click(rootEl.querySelector('.ce-tts-item[data-provider="qwen3tts"]'))
    await flush(30)
    const swCf = rootEl.querySelector('.ce-tts-confirm')
    assert.ok(swCf && swCf.textContent.includes('切り替え'), 'switching provider with dirty detail shows confirm')
    assert.ok(swCf.querySelector('button:last-child').textContent.includes('破棄して切り替える'), 'switch discard label')
    await click(Array.from(swCf.querySelectorAll('button')).find((b) => b.textContent.includes('編集を続ける')))
    await flush(20)
    assert.ok(rootEl.querySelector('.ce-tts-detailpane').textContent.includes('Irodori') || ttsInput('表示名').value === 'Dirty Switch', 'keep editing keeps current provider')
    assert.equal(ttsInput('表示名').value, 'Dirty Switch', 'dirty switch input preserved on keep')
    await click(rootEl.querySelector('.ce-tts-item[data-provider="qwen3tts"]'))
    await flush(30)
    await click(Array.from(rootEl.querySelector('.ce-tts-confirm').querySelectorAll('button')).find((b) => b.textContent.includes('破棄して切り替える')))
    await flush(40)
    assert.ok(rootEl.querySelector('.ce-tts-detailpane').textContent.includes('Qwen3-TTS'), 'discard switch moves to chosen provider')
    await closeNoConfirm()
  }

  // 4) 未設定（テンプレート）プロバイダの編集も破棄確認をすり抜けない
  await openTts()
  await ensureList()
  await click(ttsBtn('＋ 音声プロバイダを追加'))
  await flush(20)
  await click(rootEl.querySelector('.ce-tts-template[data-template="openai"]'))
  await flush(40)
  assert.ok(rootEl.querySelector('.ce-tts-detailpane') && rootEl.querySelector('#ce-tts-d-speed'), 'openai template detail with supports_speed checkbox')
  await setInput(ttsInput('表示名'), 'Unsaved New')
  await flush(20)
  await click(topBackBtn())
  await flush(30)
  const tplCf = rootEl.querySelector('.ce-tts-confirm')
  assert.ok(tplCf, 'dirty unconfigured template prompts discard confirm')
  await click(Array.from(tplCf.querySelectorAll('button')).find((b) => b.textContent.includes('破棄して')))
  await flush(30)
  if (ttsWide) {
    assert.equal(rootEl.querySelector('.ce-tts'), null, 'wide template discard closes')
  } else {
    assert.ok(rootEl.querySelector('.ce-tts-listpane'), 'narrow template discard returns to list')
    await closeNoConfirm()
  }

  // 5) OpenAI 互換の速度は「対応を確認できた接続先」だけ UI に出す（supports_speed）
  await openTts()
  await ensureDetail('openai')
  await setChecked(rootEl.querySelector('#ce-tts-d-speed'), true)
  await flush(20)
  const saveSupBefore = ttsSaveCalls.length
  await click(ttsBtn('設定を保存', detailPane()))
  await flush(70)
  assert.equal(ttsSaveCalls.length, saveSupBefore + 1, 'openai template saved via 設定を保存')
  assert.equal(ttsSaveCalls[ttsSaveCalls.length - 1].provider.supports_speed, true, 'supports_speed true sent in payload')
  await ensureUse()
  for (let i = 0; i < 20; i++) {
    await flush(20)
    if (ttsOption('プロバイダ', 'openai')) break
  }
  await click(ttsOption('プロバイダ', 'openai'))
  await flush(40)
  assert.ok(ttsField('速度（対応確認済み）'), 'openai speed field appears only when provider supports_speed is confirmed')
  await click(topBackBtn())
  await flush(30)
  const vcf = rootEl.querySelector('.ce-tts-confirm')
  assert.ok(vcf && vcf.textContent.includes('未保存の入力'), 'unsaved voice form changes prompt before close')
  await click(Array.from(vcf.querySelectorAll('button')).find((b) => b.textContent.includes('破棄して')))
  await flush(30)
  assert.equal(rootEl.querySelector('.ce-tts'), null, 'discarding voice edits closes TTS')

  // 6) 既存台本の無効プロバイダは現在値として見せて修復案内。新規選択は不可、適用はエラー表示
  ttsProviders = ttsProviders.map((p) => p.id === 'irodori-openai' ? { ...p, enabled: false } : p)
  await openTts()
  await flush(40)
  const invalidNote = rootEl.querySelector('.ce-tts-note.is-warn')
  assert.ok(invalidNote && invalidNote.textContent.includes('現在は選択・適用できません') && invalidNote.textContent.includes('無効'), 'invalid current provider repair note shown: ' + (invalidNote && invalidNote.textContent))
  const invOpt = rootEl.querySelector('.ce-tts-form .stub-option[data-value="irodori-openai"]')
  assert.ok(invOpt && invOpt.getAttribute('aria-disabled') === 'true', 'disabled provider shown as disabled current value')
  const qwenOpt = rootEl.querySelector('.ce-tts-form .stub-option[data-value="qwen3tts"]')
  assert.ok(qwenOpt && qwenOpt.getAttribute('aria-disabled') === 'false', 'valid provider remains selectable')
  const selBefore = rootEl.querySelector('.ce-tts-form .stub-select').getAttribute('data-value')
  await click(invOpt)
  await flush(20)
  assert.equal(rootEl.querySelector('.ce-tts-form .stub-select').getAttribute('data-value'), selBefore, 'disabled provider option cannot be newly selected')
  await click(ttsBtn('この台本で使う'))
  await flush(30)
  assert.equal(applyStatusEl().getAttribute('data-ce-tts-apply'), 'error', 'applying disabled provider shows error state')
  assert.ok(applyStatusEl().className.includes('is-error') && !applyStatusEl().className.includes('is-ok'), 'apply error is not success color')
  assert.ok(applyStatusEl().textContent.includes('無効'), 'apply error mentions 無効')
  await click(topBackBtn())
  await flush(30)
  assert.equal(rootEl.querySelector('.ce-tts'), null, 'closes after invalid-provider error')
  ttsProviders = ttsProviders.map((p) => p.id === 'irodori-openai' ? { ...p, enabled: true } : p)

  // 7) Irodori 参照音声モードは声ID欄を出さずパスのみ（択一）。適用/試聴リクエストは voice none + ref_wav
  await openTts()
  for (let i = 0; i < 20; i++) {
    await flush(20)
    if (ttsOption('声の指定', 'ref')) break
  }
  await click(ttsOption('声の指定', 'ref'))
  await flush(30)
  assert.equal(rootEl.querySelector('input[aria-label="登録済み声ID（任意）"]'), null, 'ref mode hides voice ID input (択一)')
  assert.ok(ttsInput('参照音声'), 'ref mode shows reference wav path input')
  assert.ok(ttsInput('話し方'), 'ref mode keeps optional style_caption')
  await setInput(ttsInput('参照音声'), '/voices/ref.wav')
  await setInput(ttsInput('話し方'), '落ち着いて')
  await flush(20)
  await click(ttsBtn('この台本で使う'))
  await flush(30)
  assert.equal(applyStatusEl().getAttribute('data-ce-tts-apply'), 'applied-unsaved', 'ref mode voice applies')
  const refCallsBefore = ttsPreviewCalls.length
  await click(ttsBtn('試聴'))
  await flush(120)
  assert.equal(ttsPreviewCalls.length, refCallsBefore + 1, 'ref mode preview request sent')
  const refPreview = ttsPreviewCalls[ttsPreviewCalls.length - 1].tts
  assert.equal(refPreview.voice_mode, 'ref', 'ref mode metadata')
  assert.equal(refPreview.voice, 'none', 'ref mode sends voice none (no voice id)')
  assert.equal(refPreview.ref_wav, '/voices/ref.wav', 'ref mode sends ref path only')
  await click(topBackBtn())
  await flush(30)
  assert.equal(rootEl.querySelector('.ce-tts'), null, 'closes after ref mode apply')


  /* ---- lifecycle: オンデマンド起動は非同期（POST /tts/start → GET /tts/providers ポーリング） ---- */
  const lifeStatus = () => rootEl.querySelector('.ce-tts-life-status')
  const waitFor = async (cond, timeout = 4500, step = 50) => {
    const end = Date.now() + timeout
    while (Date.now() < end) {
      if (cond()) return true
      await flush(step)
    }
    return Boolean(cond())
  }
  await openTts()
  await ensureDetail('irodori-openai')
  assert.ok(lifeStatus() && lifeStatus().getAttribute('data-ce-tts-lifecycle') === 'unset', 'lifecycle initial status 未設定')
  assert.ok(lifeStatus().textContent.includes('起動状態: 未設定'))
  const more = rootEl.querySelector('.ce-tts-more')
  assert.ok(more && more.querySelector('summary') && more.querySelector('summary').textContent === '詳細設定', '詳細設定 details section exists')
  assert.ok(more.textContent.includes('起動コマンドを設定すると、使うときだけ同じマシンの TTS サーバーを起動し、無通信が続くと自動で停止します'), 'lifecycle explanation text')
  more.open = true
  const lfStartInput = rootEl.querySelector('#ce-tts-d-startcmd')
  const lfStopInput = rootEl.querySelector('#ce-tts-d-stopcmd')
  const lfStartTo = rootEl.querySelector('#ce-tts-d-starttimeout')
  const lfIdle = rootEl.querySelector('#ce-tts-d-idlestop')
  assert.ok(lfStartInput && lfStopInput && lfStartTo && lfIdle, 'lifecycle inputs (start/stop command, start timeout, idle stop) exist')
  assert.equal(lfStartInput.value, '', 'empty start command initially')
  assert.equal(lfStartTo.value, '300', 'default start_timeout 300')
  assert.equal(lfIdle.value, '600', 'default idle_stop 600')
  const startArgv = ['ssh', '-o', 'BatchMode=yes', '-o', 'ConnectTimeout=8', 'user@example-host', 'powershell', '-NoProfile', '-ExecutionPolicy', 'Bypass', '-File', 'C:\\path\\to\\Irodori-TTS-Server\\start.ps1', '-Wait', '-TimeoutSeconds', '240']
  const stopArgv = ['ssh', '-o', 'BatchMode=yes', '-o', 'ConnectTimeout=8', 'user@example-host', 'powershell', '-NoProfile', '-ExecutionPolicy', 'Bypass', '-File', 'C:\\path\\to\\Irodori-TTS-Server\\stop.ps1']
  await setInput(lfStartInput, JSON.stringify(startArgv))
  await setInput(lfStopInput, JSON.stringify(stopArgv))
  await setInput(lfStartTo, '120')
  await setInput(lfIdle, '60')
  await flush(30)
  assert.equal(lifeStatus().getAttribute('data-ce-tts-lifecycle'), 'stopped', 'editing lifecycle commands shows stopped (not running)')
  assert.ok(lifeStatus().textContent.includes('停止中（必要時に起動）'), 'stopped label 停止中（必要時に起動）: ' + lifeStatus().textContent)
  const lcSaveBefore = ttsSaveCalls.length
  await click(ttsBtn('設定を保存', detailPane()))
  await flush(70)
  assert.equal(ttsSaveCalls.length, lcSaveBefore + 1, 'lifecycle settings saved')
  const lcSaved = ttsSaveCalls[ttsSaveCalls.length - 1].provider
  assert.deepEqual(lcSaved.start_command, startArgv, 'start_command argv saved (JSON -> array)')
  assert.deepEqual(lcSaved.stop_command, stopArgv, 'stop_command argv saved')
  assert.equal(lcSaved.start_timeout_seconds, 120, 'start_timeout_seconds saved as number')
  assert.equal(lcSaved.idle_stop_seconds, 60, 'idle_stop_seconds saved as number')
  const lcListTxt = await readProviderStatus('irodori-openai')
  assert.ok(lcListTxt.includes('起動: 停止中（必要時に起動）'), 'provider list shows stopped status: ' + lcListTxt)

  // 接続テスト: 停止中 → /tts/start 即時 starting → 「起動中…」→ 1.5s ポーリング → running → /tts/test 実行
  await setInput(ttsInput('ベースURL'), 'http://127.0.0.1:8088/slowtest')
  await flush(20)
  const testStartBefore = ttsStartCalls.length
  const testCallBefore = ttsTestCalls.length
  const testGetBefore = ttsProvidersGetCount
  await click(ttsBtn('接続テスト', detailPane()))
  await flush(15)
  assert.equal(detailTestEl().getAttribute('data-ce-tts-test'), 'loading', 'detail test loading state')
  assert.ok(detailTestEl().textContent.includes('サーバーを起動中…（最大120秒）'), 'detail test loading shows server starting wait label: ' + detailTestEl().textContent)
  assert.equal(ttsStartCalls.length, testStartBefore + 1, 'POST /tts/start called once')
  assert.equal(ttsTestCalls.length, testCallBefore, '/tts/test not called before running')
  await flush(80)
  assert.equal(lifeStatus().getAttribute('data-ce-tts-lifecycle'), 'starting', 'detail lifecycle shows starting during async start')
  assert.ok(lifeStatus().textContent.includes('起動中…'), 'starting label 起動中…: ' + lifeStatus().textContent)
  assert.equal(ttsTestCalls.length, testCallBefore, '/tts/test still not called while starting')
  const testOk = await waitFor(() => detailTestEl() && detailTestEl().getAttribute('data-ce-tts-test') === 'ok', 4500)
  assert.ok(testOk, 'detail test succeeds after polling running')
  assert.ok(detailTestEl().textContent.includes('接続OK・合成未確認'), 'test success message: ' + detailTestEl().textContent)
  assert.ok(ttsProvidersGetCount > testGetBefore, 'GET /tts/providers polled')
  assert.equal(ttsTestCalls.length, testCallBefore + 1, '/tts/test called once after running')
  assert.equal(detailTestEl().getAttribute('data-ce-tts-test'), 'ok')
  const testTo = ttsTimeoutCalls.slice(testStartBefore).find((c) => c.path.startsWith('/tts/test'))
  assert.ok(!testTo || testTo.timeoutMs === 0, 'no extended timeoutMs for /tts/test: ' + JSON.stringify(testTo))
  await setInput(ttsInput('ベースURL'), 'http://127.0.0.1:8088')
  await flush(20)
  const runningListTxt = await readProviderStatus('irodori-openai')
  assert.ok(runningListTxt.includes('起動: 起動中'), 'provider list shows 起動中 after started: ' + runningListTxt)
  await closeNoConfirm()
  applyProviderRuntime('irodori-openai', { running: false, starting: false, started_by_us: false, start_error: '' })

  // 声の試聴: 停止中 → /tts/start → 起動待ち文言 → ポーリングで running → 自動で /tts/preview
  await openTts()
  const voiceStartBefore = ttsStartCalls.length
  const voicePrevBefore = ttsPreviewCalls.length
  await click(ttsBtn('試聴'))
  await flush(15)
  assert.ok(ttsViewEl().textContent.includes('サーバーを起動中…（最大120秒）'), 'voice preview loading shows server starting wait label')
  assert.equal(ttsStartCalls.length, voiceStartBefore + 1, 'voice preview POST /tts/start called')
  assert.equal(ttsPreviewCalls.length, voicePrevBefore, 'voice /tts/preview waits for running')
  const voiceOk = await waitFor(() => rootEl.querySelector('audio[data-ce-tts-audio="voice"]') || ttsBtn('試聴を再生'), 4500)
  assert.ok(voiceOk, 'voice preview completes after poll running + auto preview')
  assert.equal(ttsPreviewCalls.length, voicePrevBefore + 1, 'voice /tts/preview called once after running')
  const voiceTo = ttsTimeoutCalls.slice(voiceStartBefore).find((c) => c.path.startsWith('/tts/preview'))
  assert.ok(!voiceTo || voiceTo.timeoutMs === 0, 'no extended timeoutMs for voice /tts/preview: ' + JSON.stringify(voiceTo))
  await closeNoConfirm()
  applyProviderRuntime('irodori-openai', { running: false, starting: false, started_by_us: false, start_error: '' })

  // 詳細のサンプル試聴: 停止中 → /tts/start → 起動待ち文言 → ポーリング → 自動で /tts/preview
  await openTts()
  await ensureDetail('irodori-openai')
  await flush(20)
  const lcDetailStartBefore = ttsStartCalls.length
  const lcDetailPrevBefore = ttsPreviewCalls.length
  await click(ttsBtn('サンプル音声で試聴', detailPane()))
  await flush(15)
  const dprevLoading = rootEl.querySelector('#ce-tts-d-preview')
  assert.ok(dprevLoading && dprevLoading.textContent.includes('サーバーを起動中…（最大120秒）'), 'detail preview loading shows server starting wait label: ' + (dprevLoading && dprevLoading.textContent))
  assert.equal(ttsStartCalls.length, lcDetailStartBefore + 1, 'detail preview POST /tts/start called')
  assert.equal(ttsPreviewCalls.length, lcDetailPrevBefore, 'detail /tts/preview waits for running')
  const dprevOk = await waitFor(() => rootEl.querySelector('audio[data-ce-tts-audio="detail"]'), 4500)
  assert.ok(dprevOk, 'detail preview completes after poll running + auto preview')
  assert.equal(ttsPreviewCalls.length, lcDetailPrevBefore + 1, 'detail /tts/preview called once after running')
  const detailTo = ttsTimeoutCalls.slice(lcDetailStartBefore).find((c) => c.path.startsWith('/tts/preview'))
  assert.ok(!detailTo || detailTo.timeoutMs === 0, 'no extended timeoutMs for detail /tts/preview: ' + JSON.stringify(detailTo))
  await closeNoConfirm()
  applyProviderRuntime('irodori-openai', { running: false, starting: false, started_by_us: false, start_error: '' })

  // start_error の表示（起動スレッド失敗 → ポーリングで start_error を拾ってエラー表示）
  await openTts()
  await ensureDetail('irodori-openai')
  await flush(20)
  const errStartBefore = ttsStartCalls.length
  const errTestBefore = ttsTestCalls.length
  await setInput(ttsInput('ベースURL'), 'http://127.0.0.1:8088/startfail')
  await flush(20)
  await click(ttsBtn('接続テスト', detailPane()))
  await flush(15)
  assert.equal(ttsStartCalls.length, errStartBefore + 1, 'start called for start_error flow')
  const errShown = await waitFor(() => detailTestEl() && detailTestEl().getAttribute('data-ce-tts-test') === 'error' && detailTestEl().textContent.includes('起動コマンドを実行しましたが起動しませんでした（起動待ち 1 秒）'), 4500)
  assert.ok(errShown, 'start_error message shown: ' + (detailTestEl() && detailTestEl().textContent))
  assert.equal(ttsTestCalls.length, errTestBefore, 'no /tts/test after start_error')
  await setInput(ttsInput('ベースURL'), 'http://127.0.0.1:8088')
  await flush(20)
  await closeNoConfirm()
  applyProviderRuntime('irodori-openai', { running: false, starting: false, started_by_us: false, start_error: '' })

  // timeout: ポーリングが start_timeout_seconds を超えたらフォールバック文言を表示
  await openTts()
  await ensureDetail('irodori-openai')
  await flush(20)
  await setInput(rootEl.querySelector('#ce-tts-d-starttimeout'), '1')
  await flush(20)
  await click(ttsBtn('設定を保存', detailPane()))
  await flush(70)
  await setInput(ttsInput('ベースURL'), 'http://127.0.0.1:8088/slowstartfail')
  await flush(20)
  await click(ttsBtn('接続テスト', detailPane()))
  await flush(15)
  assert.ok(detailTestEl().textContent.includes('サーバーを起動中…（最大1秒）'), 'timeout flow wait label uses start_timeout=1: ' + detailTestEl().textContent)
  const timeoutShown = await waitFor(() => detailTestEl() && detailTestEl().getAttribute('data-ce-tts-test') === 'error' && detailTestEl().textContent.includes('起動コマンドを実行しましたが起動しませんでした（起動待ち 1 秒）'), 4500)
  assert.ok(timeoutShown, 'client timeout fallback message shown: ' + (detailTestEl() && detailTestEl().textContent))
  await setInput(ttsInput('ベースURL'), 'http://127.0.0.1:8088')
  await flush(20)
  await closeNoConfirm()
  applyProviderRuntime('irodori-openai', { running: false, starting: false, started_by_us: false, start_error: '' })

  // 途中キャンセル: ポーリング中に入力変更/画面遷移したらポーリングと preview を止め、古い結果を採用しない
  await openTts()
  await ensureDetail('irodori-openai')
  await flush(20)
  const cancelStartBefore = ttsStartCalls.length
  const cancelPrevBefore = ttsPreviewCalls.length
  await setInput(ttsInput('ベースURL'), 'http://127.0.0.1:8088/slowstartfail')
  await flush(20)
  await click(ttsBtn('サンプル音声で試聴', detailPane()))
  await flush(30)
  assert.equal(ttsStartCalls.length, cancelStartBefore + 1, 'start called before cancellation')
  const cancelGetBefore = ttsProvidersGetCount
  await setInput(ttsInput('ベースURL'), 'http://127.0.0.1:8088')
  await flush(30)
  await flush(1700)
  assert.equal(ttsPreviewCalls.length, cancelPrevBefore, 'preview not called after polling canceled')
  assert.equal(ttsProvidersGetCount, cancelGetBefore, 'GET /tts/providers polling stopped after cancel')
  assert.equal(rootEl.querySelector('audio[data-ce-tts-audio="detail"]'), null, 'no stale preview audio after cancel')
  await closeNoConfirm()
  applyProviderRuntime('irodori-openai', { running: false, starting: false, started_by_us: false, start_error: '' })

  // 狭幅でも横スクロールしないための CSS（幅 100%・min-width 0・760px 以上で 240px+詳細の 2 カラム）
  const cssText = document.head.querySelector('style').textContent
  assert.ok(cssText.includes('.ce-modal{position:absolute;inset:0;z-index:50;display:flex;align-items:center;justify-content:center;padding:16px;background:color-mix(in srgb, black 58%, transparent)}'), 'modal uses a dark scrim')
  assert.ok(/\.ce-modal-card\{[^}]*background:var\(--ce-surface\)!important/.test(cssText), 'modal card uses the opaque surface')
  assert.ok(cssText.includes('.ce-picker-dialog-body{display:flex!important;flex-direction:column!important'), 'dialog body overrides host grid to flex column')
  assert.ok(cssText.includes('.ce-picker-dialog{width:min(960px,calc(100vw - 32px))!important;max-width:960px!important;height:min(600px,84vh)!important'), 'dialog shell gets explicit height and 960px width')
  assert.ok(cssText.includes('.ce-picker button{flex:0 0 auto;background:var(--ce-surface);color:var(--foreground,var(--ui-text-primary));border:1px solid var(--ce-line)'), 'picker buttons carry own visible colors in the portal')
  assert.ok(cssText.includes('.ce-pksplit{display:flex;gap:12px;min-height:0;min-width:0;flex:1 1 auto'), 'picker split has its own flex row rule')
  assert.equal(cssText.includes('.ce-vsplit{display:flex;gap:12px'), false, 'resizer ce-vsplit rule does not collide with picker')
  assert.ok(cssText.includes('.ce-tts-overlay{position:absolute;inset:0;z-index:44;display:flex;min-height:0;min-width:0;overflow:hidden;--ce-surface:var(--ui-chat-bubble-opaque-background'), 'TTS overlay defines the opaque surface')
  assert.ok(cssText.includes('background:var(--ce-surface)!important;color:var(--foreground,var(--ui-text-primary))}'), 'TTS overlay uses the opaque surface')
  assert.ok(cssText.includes('.ce-tts .ce-tts-primary{background:var(--ui-accent)!important;color:var(--dt-primary-foreground,var(--ui-bg-editor))!important'), 'TTS primary buttons use accent with readable text')
  assert.equal(cssText.includes('.ce-tts-overlay{position:absolute;inset:0;z-index:44;display:flex;min-height:0;min-width:0;background:var(--ui-bg-primary)'), false, 'TTS overlay must not use the semi-transparent --ui-bg-primary')
  assert.ok(cssText.includes('.ce-tts-grid.is-wide{display:grid;grid-template-columns:240px minmax(0,1fr)'), 'wide 240px + detail grid CSS')
  assert.ok(cssText.includes('.ce-tts-input,.ce-tts .stub-input,.ce-tts-sel{width:100%;min-width:0;max-width:100%'), 'inputs max-width 100% CSS')
}

/* ---- 行の挿入/追加 UI（行一覧の＋・フッターの＋行を追加・字幕タブの＋下に行を挿入） ---- */
{
  await click(buttonIn(rootEl, '行一覧'))
  await flush(40)
  const insSearch = rootEl.querySelector('input.ce-search')
  if (insSearch && insSearch.value) { await setInput(insSearch, ''); await flush(30) }
  const insBefore = rootEl.querySelectorAll('.ce-linerow').length
  assert.ok(insBefore >= 2, 'insert test starts with rows: ' + insBefore)
  const row0el = rootEl.querySelectorAll('.ce-linerow')[0]
  const insBtn = row0el.querySelector('.ce-lins-insert')
  assert.ok(insBtn, 'row insert button exists')
  assert.equal(insBtn.textContent, '＋')
  assert.equal(insBtn.getAttribute('title'), 'この行の下に挿入')
  assert.equal(insBtn.getAttribute('aria-label'), '行1 の下に挿入')
  assert.ok(insBtn.getAttribute('data-ce-insert-after') !== null, 'insert button carries row index')
  const rowAtBefore = parseFloat(String(row0el.querySelector('.ce-lat').textContent || '0'))
  const addBtn = rootEl.querySelector('.ce-addrow')
  assert.ok(addBtn && addBtn.textContent.includes('＋ 行を追加'), 'footer add row button exists')
  await click(insBtn)
  await flush(90)
  assert.equal(rootEl.querySelectorAll('.ce-clip').length, insBefore + 1, 'row insert adds one line')
  assert.equal(rootEl.querySelectorAll('.ce-clip.is-sel').length, 1, 'inserted clip is selected')
  const insTa = rootEl.querySelector('.ce-tabpane textarea')
  assert.ok(insTa, 'subtitle tab textarea is visible right after insert')
  assert.equal(insTa.value, '新しい行')
  assert.equal(win.document.activeElement, insTa, 'inserted line textarea receives focus')
  assert.equal(insTa.selectionStart, 0, 'textarea select-all start')
  assert.equal(insTa.selectionEnd, insTa.value.length, 'textarea select-all end')
  // そのまま打てば置き換わる（選択状態で setInput 相当）
  await setTextarea(insTa, '挿入した行')
  await flush(30)
  assert.ok(textIn(rootEl).includes('未保存'), 'inserted/edited line marks doc dirty')
  await click(buttonIn(rootEl, '行一覧'))
  await flush(40)
  const insRows = rootEl.querySelectorAll('.ce-linerow')
  assert.equal(insRows.length, insBefore + 1, 'inserted row appears in the line list')
  const selI = Array.from(insRows).findIndex((r) => r.classList.contains('is-sel'))
  assert.ok(selI >= 0, 'inserted row is selected in the list')
  assert.ok(insRows[selI].textContent.includes('挿入した行'), 'inserted row shows edited text')
  assert.ok(insRows[selI].querySelector('.ce-laud.is-missing'), 'inserted row shows missing audio badge')
  const savesBefore = savedPayloads.length
  await flush(1450)
  assert.equal(savedPayloads.length, savesBefore + 1, 'inserted line autosaves through existing /save path')
  const insPl = savedPayloads[savedPayloads.length - 1]
  assert.equal(insPl.lines.length, insBefore + 1, 'saved payload includes inserted line')
  const newL = insPl.lines.find((l) => l.text === '挿入した行')
  assert.ok(newL, 'saved inserted line present')
  assert.ok(/^L\d{4}$/.test(String(newL.id || '')), 'inserted line got unique Lxxxx id: ' + newL.id)
  assert.equal(newL.locked, false, 'inserted line is unlocked')
  assert.ok(Number(newL.at) > rowAtBefore, 'inserted at is after the selected row: ' + newL.at + ' > ' + rowAtBefore)
  for (let i = 1; i < insPl.lines.length; i++) {
    assert.ok(Number(insPl.lines[i].at || 0) >= Number(insPl.lines[i - 1].at || 0), 'saved lines stay sorted by at')
  }
  // Undo: テキスト編集と挿入を戻す（Ctrl+Z を doc が元に戻るまで）
  for (let k = 0; k < 3 && rootEl.querySelectorAll('.ce-clip').length !== insBefore; k++) {
    await act(async () => {
      win.dispatchEvent(new win.KeyboardEvent('keydown', { key: 'z', code: 'KeyZ', ctrlKey: true, bubbles: true, cancelable: true }))
    })
    await flush(40)
  }
  assert.equal(rootEl.querySelectorAll('.ce-clip').length, insBefore, 'Ctrl+Z undoes insertion back to original line count')
  assert.equal(rootEl.querySelectorAll('.ce-linerow').length, insBefore, 'row list count restored after undo')
  await flush(1300)
  const undoPl = savedPayloads[savedPayloads.length - 1]
  assert.equal(undoPl.lines.length, insBefore, 'undo is persisted via autosave')
  assert.equal(undoPl.lines.some((l) => String(l.id) === String(newL.id)), false, 'undo removed the inserted line on server too')

  // フッターの「＋ 行を追加」は最終行の後ろに追加（0件でも可）し、Ctrl+Z 1回で戻る
  await click(buttonIn(rootEl, '行一覧'))
  await flush(30)
  await click(rootEl.querySelector('.ce-addrow'))
  await flush(90)
  assert.equal(rootEl.querySelectorAll('.ce-clip').length, insBefore + 1, 'footer add appends one line')
  const addTa = rootEl.querySelector('.ce-tabpane textarea')
  assert.ok(addTa && addTa.value === '新しい行', 'footer add focuses placeholder text')
  await click(buttonIn(rootEl, '行一覧'))
  await flush(40)
  const addRows = rootEl.querySelectorAll('.ce-linerow')
  assert.ok(addRows.length === insBefore + 1 && addRows[addRows.length - 1].classList.contains('is-sel'), 'appended footer row is selected (last)')
  await act(async () => {
    win.dispatchEvent(new win.KeyboardEvent('keydown', { key: 'z', code: 'KeyZ', ctrlKey: true, bubbles: true, cancelable: true }))
  })
  await flush(60)
  assert.equal(rootEl.querySelectorAll('.ce-clip').length, insBefore, 'Ctrl+Z after footer add removes it in one step')
  await flush(1300)

  // 字幕タブの「＋ 下に行を挿入」ボタン（選択行の下）
  assert.ok(rootEl.querySelector('.ce-linerow'), 'rows present before choosing a selected row')
  await click(rootEl.querySelector('.ce-linerow'))
  await flush(30)
  await click(buttonIn(rootEl, '字幕'))
  await flush(30)
  const subInsBtn = rootEl.querySelector('.ce-ins-sub')
  assert.ok(subInsBtn && String(subInsBtn.textContent || '').includes('＋ 下に行を挿入'), 'subtitle tab has insert-below button')
  assert.equal(subInsBtn.getAttribute('title'), '選択行の下に新しい行を挿入')
  assert.equal(subInsBtn.getAttribute('aria-label'), '選択行の下に行を挿入')
  await click(subInsBtn)
  await flush(90)
  assert.equal(rootEl.querySelectorAll('.ce-clip').length, insBefore + 1, 'subtitle insert button adds one line')
  const subTa = rootEl.querySelector('.ce-tabpane textarea')
  assert.ok(subTa && subTa.value === '新しい行' && win.document.activeElement === subTa, 'subtitle insert focuses the new text field')
  await act(async () => {
    win.dispatchEvent(new win.KeyboardEvent('keydown', { key: 'z', code: 'KeyZ', ctrlKey: true, bubbles: true, cancelable: true }))
  })
  await flush(60)
  assert.equal(rootEl.querySelectorAll('.ce-clip').length, insBefore, 'Ctrl+Z removes subtitle-inserted row')
  await flush(1300)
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
