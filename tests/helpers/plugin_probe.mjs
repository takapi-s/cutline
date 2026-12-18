/**
 * Node probe for hermes-plugin/cutline/desktop/plugin.js
 *
 * ディスクプラグインは SDK がランタイムで注入されるため node から直接 import できない。
 * ここでは import 文をスタブに置き換えた一時 .mjs を作り、純粋関数（__internals）と
 * default export のメタ情報を検証する。失敗時は非 0 で終了する。
 *
 * 使い方: node tests/helpers/plugin_probe.mjs <plugin.js>
 */
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'

const scriptRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..')
const file = process.argv[2] || [
  path.join(scriptRoot, 'hermes-plugin', 'cutline', 'desktop', 'plugin.js'),
  path.join(scriptRoot, 'desktop', 'plugin.js'),
].find((p) => fs.existsSync(p))
if (!file) {
  console.error('usage: node tests/helpers/plugin_probe.mjs <plugin.js>')
  process.exit(2)
}
const src = fs.readFileSync(file, 'utf8')

const stubSdk = new Proxy(
  {},
  {
    get(_t, prop) {
      if (prop === 'then') return undefined
      return function stub() {
        return null
      }
    },
  }
)
globalThis.__ceSdkStub = stubSdk
globalThis.__ceReactStub = new Proxy(
  {},
  {
    get(_t, prop) {
      if (prop === 'then') return undefined
      // フックはコンポーネント外で呼ばれないよう何もしない関数を返す
      return function hook() {
        return undefined
      }
    },
  }
)
globalThis.__ceJsxStub = {
  jsx: (type, props, key) => ({ type, props, key }),
  jsxs: (type, props, key) => ({ type, props, key }),
}

function stubImport(match, names, spec) {
  const target =
    spec === '@hermes/plugin-sdk' ? '__ceSdkStub' : spec === 'react' ? '__ceReactStub' : '__ceJsxStub'
  const cleaned = names.replace(/\s+as\s+/g, ': ')
  return `const { ${cleaned} } = globalThis.${target}`
}

let code = src.replace(/^import\s*\{([^}]*)\}\s*from\s*['"]([^'"]+)['"]/gm, stubImport)
// 残った import があれば許可外なので失敗させる
if (/^import\s/m.test(code)) {
  console.error('unexpected remaining import statement')
  process.exit(1)
}
if (/^export default/m.test(code)) {
  code = code.replace(/^export default/m, 'const __defaultExport =')
  code += '\nexport { __defaultExport as default }\n'
}

const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ce-plugin-'))
const tmp = path.join(dir, 'plugin.mjs')
fs.writeFileSync(tmp, code, 'utf8')
const mod = await import(pathToFileURL(tmp).href)
const T = mod.__internals
const plugin = mod.default

assert.equal(plugin.id, 'cutline')
assert.equal(typeof plugin.register, 'function')
assert.equal(typeof plugin.name, 'string')

// ---- 座標変換・スナップ
for (const [sec, pps] of [
  [0, 2.5],
  [2, 2.5],
  [9.5, 3.2],
  [221.2, 0.4],
]) {
  const px = T.secondsToPx(sec, pps)
  assert.ok(Math.abs(T.pxToSeconds(px, pps) - sec) < 1e-9)
}
assert.equal(T.pxToSeconds(100, 0), 0)
assert.equal(T.snapTo(1.03), 1.05)
assert.equal(T.snapTo(1.02), 1)
assert.equal(T.moveClipStart(2, 4, 2), 4)
assert.equal(T.moveClipStart(1, -1000, 2), 0)
assert.equal(T.nudgeSeconds(2, 0.1), 2.1)
assert.equal(T.nudgeSeconds(2, -0.1), 1.9)
assert.equal(T.nudgeSeconds(0.05, -0.1), 0)
assert.equal(T.clipWidthPx(4.16, 2.5), 10.4)
assert.equal(T.clipWidthPx(0.01, 1), 2)
assert.equal(T.timelineDuration(100, [{ at: 2, dur: 4 }, { at: 216, dur: 5.2 }]), 221.2)
assert.equal(T.timelineDuration(300, []), 300)
assert.ok(Math.abs(T.fitPxPerSec(225.6, 640, 28) * 225.6 - 612) < 1e-6)
assert.equal(T.zoomPxPerSec(2, 4), 8)
assert.equal(T.zoomPxPerSec(2, 1000), 128)
assert.equal(T.zoomPxPerSec(2, 0.1), 2)
assert.ok(Math.abs(T.zoomAround(100, 40, 2, 4) - 240) < 1e-9)
assert.equal(T.zoomAround(0, 0, 1, 8), 0)
assert.ok(Math.abs(T.zoomFromSlider(T.sliderFromZoom(8)) - 8) < 1e-9)
assert.ok(T.tickStep(0.4) > T.tickStep(3))
assert.equal(T.ticks(10, 20)[0], 0)

// ---- レーン配置
const layout = T.layoutClips([{ at: 0, dur: 3 }, { at: 2, dur: 2 }, { at: 5, dur: 1 }], 10)
assert.equal(layout.laneCount, 2)
const byIndex = Object.fromEntries(layout.items.map((i) => [i.index, i]))
assert.equal(byIndex[0].lane, 0)
assert.equal(byIndex[1].lane, 1)
assert.equal(byIndex[2].lane, 0)
assert.equal(byIndex[0].left, 0)
assert.equal(byIndex[0].width, 30)
assert.equal(byIndex[1].left, 20)

// ---- 表示中判定
const clips = [{ at: 2, dur: 4.16 }, { at: 9, dur: 3.12 }]
assert.equal(T.activeIndexAt(clips, 1.99), -1)
assert.equal(T.activeIndexAt(clips, 2), 0)
assert.equal(T.activeIndexAt(clips, 6.16), 0)
assert.equal(T.activeIndexAt(clips, 10), 1)
// 動画再生に同期する行音声の区間計算（at <= t < at+dur、dur フォールバック）
const syncLines = [{ at: 2, dur: 4.16, text: '行1' }, { at: 9, text: '行2です' }]
assert.equal(T.lineSyncIndexAt(syncLines, [4.16, 3.12], 1.99), -1)
assert.equal(T.lineSyncIndexAt(syncLines, [4.16, 3.12], 2), 0)
assert.equal(T.lineSyncIndexAt(syncLines, [4.16, 3.12], 6.16), -1, 'end of line is exclusive [at, at+dur)')
assert.equal(T.lineSyncIndexAt(syncLines, [4.16, 3.12], 6.5), -1)
assert.equal(T.lineSyncIndexAt(syncLines, [4.16, 3.12], 9), 1)
assert.equal(T.lineSyncIndexAt(syncLines, [4.16, 3.12], 12.13), -1)
assert.equal(T.lineSyncDuration({ at: 0, dur: 4.16 }, 0, [9]), 9, 'measured /api/project durations wins over stale line.dur')
assert.equal(T.lineSyncDuration({ at: 0, dur: 4.16 }, 0, []), 4.16, 'falls back to line.dur when durations missing')
assert.equal(T.lineSyncDuration({ at: 9, text: '行2です' }, 1, [4.16, 3.12]), 3.12, 'falls back to /api/project durations')
assert.ok(Math.abs(T.lineSyncDuration({ at: 0, text: 'あいうえお' }, 0, []) - 1.735) < 1e-6, 'text length fallback 0.347s/char')
assert.equal(T.lineSyncDuration({ at: 0, text: '' }, 0, []), 0.8, 'minimum 0.8s fallback')
assert.equal(T.insertAfterAt([], 0, [], 10), 0, 'insert at for empty doc is 0')
assert.equal(T.insertAfterAt([{ id: 'L0001', at: 0, text: 'a' }], 0, [2], 10), 3, 'last row: at + dur + 1.0s')
assert.equal(T.insertAfterAt([{ id: 'L0001', at: 0, text: 'a' }], 0, [2], 2.5), 2.5, 'clamped to video duration')
assert.equal(T.insertAfterAt([{ id: 'L0001', at: 0, text: 'a' }, { id: 'L0002', at: 5, text: 'b' }], 0, [2, 1], 10), 3.5, 'middle row: midpoint of end(2) and next at(5), 0.1s rounding')
assert.equal(T.insertAfterAt([{ id: 'L0001', at: 0, text: 'a' }, { id: 'L0002', at: 5, text: 'b' }], 0, [], 10), 2.9, 'middle row falls back to estimate(0.8) -> midpoint of 0.8 and 5 = 2.9')
assert.equal(T.insertAfterAt([{ id: 'L0001', at: 0, dur: 9, text: 'a' }, { id: 'L0002', at: 5, text: 'b' }], 0, [2, 1], 10), 3.5, 'measured durations win over stale line.dur for insert at')
assert.equal(T.insertAfterAt([{ id: 'L0001', at: 0, text: 'a' }, { id: 'L0002', at: 2.4, text: 'b' }], 0, [2, 1], 10), 2.2, 'no gap(<0.6s): midpoint clamped below next at (nextAt-0.1)')
assert.equal(T.insertAfterAt([{ id: 'L0001', at: 0, text: 'a' }, { id: 'L0002', at: 1.5, text: 'b' }], 0, [2, 1], 10), 1.4, 'overlap: inserted just before next line (nextAt-0.1)')
assert.equal(T.nextLineId([{ id: 'L0001' }, { id: 'L0009' }]), 'L0010', 'next line id increments max numeric')
assert.equal(T.nextLineId([{ id: 'L0001' }, { id: 'L0002' }, { id: 'X1' }]), 'L0003', 'non numeric ids ignored')
assert.equal(T.nextLineId([]), 'L0001', 'empty lines start at L0001')
const sortedIns = T.sortInsertedLines(
  [{ id: 'L0003', at: 5, text: 'c' }, { id: 'L0001', at: 2, text: 'a' }],
  { id: 'L0002', at: 3, text: 'b' }
)
assert.deepEqual(sortedIns.map((l) => l.id), ['L0001', 'L0002', 'L0003'], 'insert sorted by at ascending')
const sortedTie = T.sortInsertedLines(
  [{ id: 'L0005', at: 1, text: 'e' }, { id: 'L0002', at: 1, text: 'b' }],
  { id: 'L0009', at: 1, text: 'i' }
)
assert.deepEqual(sortedTie.map((l) => l.id), ['L0002', 'L0005', 'L0009'], 'same at sorted by id')


// ---- ラベル
assert.equal(T.formatRulerLabel(0), '0:00')
assert.equal(T.formatRulerLabel(65.9), '1:05')
assert.equal(T.formatRulerLabel(3661), '1:01:01')
assert.equal(T.formatTime(75.5), '1:15.50')

// ---- レイアウト計算
assert.ok(Math.abs(T.seekSeconds(100, 2, 225.6) - 50) < 1e-9)
assert.equal(T.seekSeconds(-50, 2, 225.6), 0)
assert.equal(T.seekSeconds(9999, 2, 225.6), 225.6)
const wide = T.fitBox(1000, 300, 1720 / 720)
assert.ok(Math.abs(wide.h - 300) < 1e-9)
assert.ok(Math.abs(wide.w - (300 * 1720) / 720) < 1e-9)
assert.deepEqual(T.fitBox(0, 300, 2), { w: 0, h: 0 })
// 上段の既定高: 1440x900 → 約516px（作業領域 900-44）、1920x1080 → 約624px（1080-44）
assert.equal(T.defaultTopHeight({ workH: 856 }), 517)
assert.equal(T.defaultTopHeight({ workH: 1036 }), 626)
assert.equal(T.defaultTopHeight({ workH: 400, minTop: 320, minTimeline: 240 }), 320)
// インスペクタ幅の既定: 1440幅→360px、1920幅→400px
assert.equal(T.defaultInspectorWidth(856), 360)
assert.equal(T.defaultInspectorWidth(1036), 400)
assert.equal(T.clampSplit(100, 320, 800), 320)
assert.equal(T.clampSplit(500, 300, 200), 300)
// レーン高は上限 96px・クリップ高は上限 72px（余白を埋めるためだけに高くしない）
assert.deepEqual(T.timelineGeometry(400, 62, 1, 54, 8, 72, 96), { lanesHeight: 96, laneHeight: 96, clipHeight: 72 })
assert.deepEqual(T.timelineGeometry(200, 62, 2, 54, 8, 72, 96), { lanesHeight: 138, laneHeight: 69, clipHeight: 61 })
const g3 = T.timelineGeometry(430, 62, 3, 54, 8, 72, 96)
assert.deepEqual(g3, { lanesHeight: 288, laneHeight: 96, clipHeight: 72 })
assert.equal(T.LANE_MAX, 96)
assert.equal(T.CLIP_MAX_H, 72)

// ---- 音声設定の正規化（バックエンド audio_settings.normalize_audio と同じ既定値）
assert.deepEqual(T.normalizeAudio(null), {
  voice_db: 0,
  game_volume: 0.3,
  ducking: true,
  bgm: { path: null, volume: 0.15, loop: true, fade_in: 1.5, fade_out: 1.5 },
})
const norm = T.normalizeAudio({ voice_db: 99, game_volume: -5, ducking: false, bgm: { path: '  /x/a.mp3  ', volume: 9, loop: 0 } })
assert.equal(norm.voice_db, 12)
assert.equal(norm.game_volume, 0)
assert.equal(norm.ducking, false)
assert.equal(norm.bgm.path, '/x/a.mp3')
assert.equal(norm.bgm.volume, 2)
assert.equal(norm.bgm.loop, false)
assert.equal(T.normalizeAudio({ bgm: { path: '   ' } }).bgm.path, null)

// ---- プレビューのライブミックス純粋関数（dB→線形・ダッキング・実効ゲイン）
assert.equal(T.DUCK_FACTOR, 0.25)
assert.equal(T.voiceGainFromDb(0), 1)
assert.ok(Math.abs(T.voiceGainFromDb(-6) - Math.pow(10, -6 / 20)) < 1e-9)
assert.ok(Math.abs(T.voiceGainFromDb(-6) - 0.501187) < 1e-5)
assert.ok(Math.abs(T.voiceGainFromDb(6) - Math.pow(10, 6 / 20)) < 1e-9)
assert.ok(Math.abs(T.voiceGainFromDb(-24) - Math.pow(10, -24 / 20)) < 1e-9)
assert.ok(Math.abs(T.voiceGainFromDb(12) - Math.pow(10, 12 / 20)) < 1e-9)
assert.ok(Math.abs(T.voiceGainFromDb(99) - Math.pow(10, 12 / 20)) < 1e-9, 'dB clamped to 12')
assert.ok(Math.abs(T.voiceGainFromDb(-99) - Math.pow(10, -24 / 20)) < 1e-9, 'dB clamped to -24')
assert.equal(T.duckFactor(true, true), 0.25)
assert.equal(T.duckFactor(true, false), 1)
assert.equal(T.duckFactor(false, true), 1)
assert.equal(T.duckFactor({ ducking: true }, true), 0.25, 'audio object accepted')
assert.equal(T.duckFactor({ ducking: false }, true), 1)
assert.equal(T.effectiveGameGain(null, false), 0.3)
assert.ok(Math.abs(T.effectiveGameGain(null, true) - 0.3 * 0.25) < 1e-9, 'default ducking ON while voice active')
assert.equal(T.effectiveGameGain({ game_volume: 0.8, ducking: false }, true), 0.8)
assert.ok(Math.abs(T.effectiveGameGain({ game_volume: 2, ducking: true }, true) - 0.5) < 1e-9)
assert.equal(T.effectiveGameGain({ game_volume: -1 }, true), 0, 'negative clamped')
assert.ok(Math.abs(T.effectiveVoiceGain({ voice_db: -5.5 }) - Math.pow(10, -5.5 / 20)) < 1e-9)
assert.equal(T.effectiveBgmGain({ bgm: { volume: 0.33 } }), 0.33)
assert.equal(T.effectiveBgmGain({ bgm: { volume: 99 } }), 2, 'bgm volume clamped to 2')


// ---- 波形パス
const d = T.wavePath([0.1, 0.5, 0.9, 0.3, 0.2, 0.7, 0.8, 0.4], 120)
assert.ok(d.startsWith('M') && d.endsWith('Z'))
assert.equal(T.wavePath([], 40), '')
assert.equal(T.wavePath(null, 40), '')
const narrow = T.wavePath([1, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 1], 24)
assert.ok(narrow.length > 0)

// ---- 字幕位置・色・サイズ
assert.deepEqual(T.linePos({ at: 0, text: 'x' }, { width: 1720, height: 720 }, {}), { x: 860, y: 720 - Math.round(46 * 1.55) })
assert.deepEqual(T.linePos({ pos: { x: 1, y: 2 } }, { width: 1720, height: 720 }, {}), { x: 1, y: 2 })
assert.equal(T.effectiveSize({ size: 54 }, {}), 54)
assert.equal(T.effectiveSize({}, { subtitle: { size: 40 } }), 40)
assert.equal(T.effectiveColor({}, { subtitle: { color: '#00FF00' } }), '#00FF00')
assert.equal(T.toHex6('#ABCDEF'), '#abcdef')
assert.equal(T.toHex6('bad'), '#ffffff')

// ---- 保存ペイロード（base_revision で楽観ロック、by で変更者、id/locked も送る）
const payload = T.buildPayload(
  {
    script_path: '/s.json',
    project_dir: '/p',
    video: { path: '/v.mp4' },
    meta: { voice: 'x', audio: { voice_db: 0 } },
    lines: [
      { id: 'L0001', at: 2, text: 'a', dur: 4, pos: { x: 1, y: 2 } },
      { id: 'L0002', at: 5, text: 'b', dur: 3, size: 50, color: '#FFFFFF', locked: true, extra: 'drop me' },
    ],
  },
  { baseRevision: 3, by: 'human' }
)
assert.deepEqual(payload, {
  schema: 1,
  script_path: '/s.json',
  project_dir: '/p',
  source_video: '/v.mp4',
  meta: { voice: 'x', audio: { voice_db: 0 }, source_video: '/v.mp4', project_dir: '/p' },
  base_revision: 3,
  by: 'human',
  lines: [
    { id: 'L0001', at: 2, text: 'a', locked: false, pos: { x: 1, y: 2 } },
    { id: 'L0002', at: 5, text: 'b', locked: true, size: 50, color: '#FFFFFF' },
  ],
})
// baseRevision を渡さない場合は base_revision: null（旧クライアント相当）
assert.equal(T.buildPayload({ script_path: '/s.json', project_dir: '/p', video: { path: '/v.mp4' }, meta: {}, lines: [] }).base_revision, null)
assert.equal(T.buildPayload({ script_path: '/s.json', project_dir: '/p', video: { path: '/v.mp4' }, meta: {}, lines: [] }).by, 'human')
assert.equal(T.buildPayload({ schema: 1, script_path: '/s.json', project_dir: '/p', video: { path: '/v.mp4' }, meta: {}, lines: [] }).schema, 1)

// ---- 409（revision_conflict / locked）のエラー判定
assert.equal(T.conflictOfError(new Error('boom')), null)
assert.equal(T.conflictOfError({ status: 409, data: { error: 'revision_conflict', current_revision: 5 } }).current_revision, 5)
assert.equal(T.conflictOfError(Object.assign(new Error('HTTP 409'), { statusCode: 409 })).error, 'revision_conflict')
assert.equal(T.conflictOfError({ status: 409, body: { error: 'locked', locked_ids: ['L0001'] } }).locked_ids[0], 'L0001')
assert.equal(T.conflictOfError(Object.assign(new Error('409 {"error":"revision_conflict","current_revision":9}'), { status: 409 })).current_revision, 9)

// ---- 外部変更の 3-way 行マージ（local の未保存編集を失わない）
const baseDoc = {
  meta: { voice: 'x' },
  lines: [
    { id: 'L0001', at: 1, text: 'A' },
    { id: 'L0002', at: 5, text: 'B' },
    { id: 'L0003', at: 9, text: 'C' },
  ],
}
const localDoc = { meta: { voice: 'x' }, lines: [{ id: 'L0001', at: 2, text: 'A (local)' }, { id: 'L0002', at: 5, text: 'B' }, { id: 'L0003', at: 9, text: 'C' }] }
const remoteDoc = { meta: { voice: 'x' }, lines: [{ id: 'L0001', at: 1, text: 'A' }, { id: 'L0002', at: 6, text: 'B (remote)' }, { id: 'L0003', at: 9, text: 'C' }, { id: 'L0004', at: 12, text: 'D (new)' }] }
const merged = T.mergeExternalDoc(baseDoc, localDoc, remoteDoc)
assert.equal(merged.conflicts.length, 0, 'no overlapping change')
assert.equal(merged.doc.lines.find((l) => l.id === 'L0001').text, 'A (local)', 'local edit kept')
assert.equal(merged.doc.lines.find((l) => l.id === 'L0002').text, 'B (remote)', 'remote edit taken where local did not touch')
assert.equal(merged.doc.lines.find((l) => l.id === 'L0004').text, 'D (new)', 'remote new line kept')
// 両方変更 → local を残し conflicts に id
const local2 = { meta: { voice: 'x' }, lines: [{ id: 'L0001', at: 1, text: 'A' }, { id: 'L0002', at: 5, text: 'B (local)' }, { id: 'L0003', at: 9, text: 'C' }] }
const merged2 = T.mergeExternalDoc(baseDoc, local2, remoteDoc)
assert.deepEqual(merged2.conflicts, ['L0002'])
assert.equal(merged2.doc.lines.find((l) => l.id === 'L0002').text, 'B (local)', 'human edit wins the conflict')
// ローカル追加行は末尾に残る
const local3 = { meta: { voice: 'x' }, lines: [...baseDoc.lines, { id: 'L0009', at: 20, text: 'mine' }] }
const merged3 = T.mergeExternalDoc(baseDoc, local3, remoteDoc)
assert.equal(merged3.doc.lines.find((l) => l.id === 'L0009').text, 'mine')
assert.equal(merged3.doc.lines.find((l) => l.id === 'L0002').text, 'B (remote)')

// ---- メディアベース
assert.equal(T.mediaBaseFromInfo({ media_base: 'http://192.0.2.10:8770/' }), 'http://192.0.2.10:8770')
assert.equal(T.mediaBaseFromInfo({ editor_base: 'http://127.0.0.1:8770' }), 'http://127.0.0.1:8770')
assert.equal(T.mediaBaseFromInfo({}), '')
assert.equal(T.mediaBaseFromInfo(null), '')

// ---- mediaUrl: plugins API ベース（…/api/plugins/<id>）とエディタ直 URL の両方を吸収 ----
assert.equal(T.mediaUrl('http://127.0.0.1:8770', '/api/line_audio'), 'http://127.0.0.1:8770/api/line_audio')
assert.equal(T.mediaUrl('http://127.0.0.1:8770', '/api/bgm_audio'), 'http://127.0.0.1:8770/api/bgm_audio')
assert.equal(T.mediaUrl('http://127.0.0.1:8770', '/media?path=%2Fm%2Fv.mp4'), 'http://127.0.0.1:8770/media?path=%2Fm%2Fv.mp4')
assert.equal(T.mediaUrl('http://gw.example:8080/api/plugins/cutline', '/api/line_audio'), 'http://gw.example:8080/api/plugins/cutline/line_audio')
assert.equal(T.mediaUrl('http://gw.example:8080/api/plugins/cutline', '/api/bgm_audio'), 'http://gw.example:8080/api/plugins/cutline/bgm_audio')
assert.equal(T.mediaUrl('http://gw.example:8080/api/plugins/cutline', '/media?path=%2Fm%2Fv.mp4'), 'http://gw.example:8080/api/plugins/cutline/media?path=%2Fm%2Fv.mp4')
assert.equal(T.mediaUrl('http://gw.example:8080/api/plugins/cutline/', '/rendered?path=%2Fo.mp4'), 'http://gw.example:8080/api/plugins/cutline/rendered?path=%2Fo.mp4')
assert.equal(T.mediaUrl('', '/media'), '')
assert.equal(T.mediaUrl('http://gw.example:8080/api/plugins/cutline', 'api/line_audio'), 'http://gw.example:8080/api/plugins/cutline/line_audio')

// ---- 汎用の初期選択・作業ディレクトリ（個人名/パスのハードコードなし）
assert.equal(T.defaultProjectDir('/data/projects/', '/data/scripts/demo-script.json'), '/data/projects/demo-render')
assert.equal(T.defaultProjectDir('', '/x/s.json'), '')
const projectsFixture = {
  scripts: [{ path: '/s/new-script.json', name: 'new-script.json' }, { path: '/s/old-script.json', name: 'old-script.json' }],
  media: [{ path: '/m/new.mp4', name: 'new.mp4' }, { path: '/m/old.mp4', name: 'old.mp4' }],
}
assert.deepEqual(
  T.pickInitialSelection(projectsFixture, { projects_dir: '/data/projects' }, null),
  { script_path: '/s/new-script.json', project_dir: '/data/projects/new-render', source_video: '/m/new.mp4' },
  'first (latest) script + latest video + projects_dir'
)
assert.deepEqual(
  T.pickInitialSelection(projectsFixture, { projects_dir: '/data/projects' }, { script_path: '/s/old-script.json', project_dir: '/p/old', source_video: '/m/old.mp4' }),
  { script_path: '/s/old-script.json', project_dir: '/p/old', source_video: '/m/old.mp4' },
  'stored last project reused when still listed'
)
assert.deepEqual(
  T.pickInitialSelection(projectsFixture, { projects_dir: '/data/projects' }, { script_path: '/gone.json', project_dir: '/p/x', source_video: '/m/old.mp4' }),
  { script_path: '/s/new-script.json', project_dir: '/data/projects/new-render', source_video: '/m/new.mp4' },
  'gone stored script falls back to latest'
)
assert.deepEqual(
  T.pickInitialSelection({ scripts: [], media: [] }, {}, null),
  { script_path: '', project_dir: '', source_video: '' },
  'empty projects stay empty'
)

// ---- 台本メタ（meta.source_video / meta.project_dir）優先の選択 ----
const metaProjects = {
  scripts: [
    { path: '/s/new-script.json', name: 'new-script.json', source_video: '/m/pinned.mp4', project_dir: '/p/pinned' },
    { path: '/s/old-script.json', name: 'old-script.json' },
  ],
  media: [{ path: '/m/new.mp4', name: 'new.mp4' }, { path: '/m/pinned.mp4', name: 'pinned.mp4' }],
}
assert.deepEqual(
  T.pickInitialSelection(metaProjects, { projects_dir: '/data/projects' }, null),
  { script_path: '/s/new-script.json', project_dir: '/p/pinned', source_video: '/m/pinned.mp4' },
  'script meta source_video/project_dir win over media[0]'
)
assert.deepEqual(
  T.pickInitialSelection(
    { scripts: [{ path: '/s/a-script.json', source_video: '/m/missing.mp4' }], media: [{ path: '/m/x.mp4' }] },
    { projects_dir: '/data/projects' },
    null
  ),
  { script_path: '/s/a-script.json', project_dir: '/data/projects/a-render', source_video: '/m/x.mp4' },
  'meta source_video not in media falls back to media[0] + defaultProjectDir'
)
assert.deepEqual(
  T.pickInitialSelection(metaProjects, { projects_dir: '/data/projects' }, {
    script_path: '/s/old-script.json', project_dir: '/p/last', source_video: '/m/new.mp4',
  }),
  { script_path: '/s/old-script.json', project_dir: '/p/last', source_video: '/m/new.mp4' },
  'valid stored lastProject still takes priority'
)
// ---- 新優先順位: 台本が決まれば meta が最優先。stored は同一台本のフォールバック ----
// 1) 古い stored（同じ台本だが別動画・既定 project_dir）でも台本 meta の動画/project_dir が勝つ
assert.deepEqual(
  T.pickInitialSelection(metaProjects, { projects_dir: '/data/projects' }, {
    script_path: '/s/new-script.json',
    project_dir: '/home/user/.hermes/cutline/projects/new-render',
    source_video: '/m/new.mp4',
  }),
  { script_path: '/s/new-script.json', project_dir: '/p/pinned', source_video: '/m/pinned.mp4' },
  'stale stored never overrides script meta video/project_dir'
)
// 2) 台本に meta が無ければ同一台本の stored がフォールバックとして残る
const noMetaProjects = {
  scripts: [{ path: '/s/a-script.json', name: 'a-script.json' }, { path: '/s/b-script.json', name: 'b-script.json' }],
  media: [{ path: '/m/new.mp4' }, { path: '/m/old.mp4' }],
}
assert.deepEqual(
  T.pickInitialSelection(noMetaProjects, { projects_dir: '/data/projects' }, {
    script_path: '/s/a-script.json', project_dir: '/p/saved', source_video: '/m/old.mp4',
  }),
  { script_path: '/s/a-script.json', project_dir: '/p/saved', source_video: '/m/old.mp4' },
  'same-script stored used when script has no meta'
)
// 3) stored の台本が無効なら scripts[0]。別台本向けの stored 動画は使わず media[0] + defaultProjectDir
assert.deepEqual(
  T.pickInitialSelection(noMetaProjects, { projects_dir: '/data/projects' }, {
    script_path: '/s/gone-script.json', project_dir: '/p/gone', source_video: '/m/old.mp4',
  }),
  { script_path: '/s/a-script.json', project_dir: '/data/projects/a-render', source_video: '/m/new.mp4' },
  'invalid stored script falls back to scripts[0] and ignores stored video/project_dir'
)
// 4) stored の台本が有効（scripts[0] と同一）でも media に無い stored 動画は無視して media[0]
assert.deepEqual(
  T.pickInitialSelection(
    { scripts: [{ path: '/s/a-script.json' }], media: [{ path: '/m/new.mp4' }] },
    { projects_dir: '/data/projects' },
    { script_path: '/s/a-script.json', project_dir: '/p/saved', source_video: '/m/missing.mp4' }
  ),
  { script_path: '/s/a-script.json', project_dir: '/p/saved', source_video: '/m/new.mp4' },
  'stored video missing from media falls back to media[0] (same-script project_dir kept)'
)
// 5) stored が 2番目の台本を指していればその台本が選ばれ、meta/動画もその台本基準
assert.deepEqual(
  T.pickInitialSelection(
    {
      scripts: [
        { path: '/s/a-script.json', source_video: null },
        { path: '/s/b-script.json', source_video: '/m/old.mp4', project_dir: '/p/b' },
      ],
      media: [{ path: '/m/new.mp4' }, { path: '/m/old.mp4' }],
    },
    { projects_dir: '/data/projects' },
    { script_path: '/s/b-script.json', project_dir: '/p/x', source_video: '/m/new.mp4' }
  ),
  { script_path: '/s/b-script.json', project_dir: '/p/b', source_video: '/m/old.mp4' },
  'valid stored script selected and its meta wins over stored video'
)

// 台本切替時の追随（selectionForScript）
assert.deepEqual(
  T.selectionForScript(
    { path: '/s/b-script.json', source_video: '/m/pinned.mp4', project_dir: '/p/pinned' },
    [{ path: '/m/pinned.mp4' }],
    '/data/projects',
    { source_video: '/m/current.mp4' }
  ),
  { script_path: '/s/b-script.json', project_dir: '/p/pinned', source_video: '/m/pinned.mp4' },
  'script switch follows meta video/project_dir'
)
assert.deepEqual(
  T.selectionForScript(
    { path: '/s/c-script.json' },
    [{ path: '/m/pinned.mp4' }],
    '/data/projects',
    { source_video: '/m/current.mp4' }
  ),
  { script_path: '/s/c-script.json', project_dir: '/data/projects/c-render', source_video: '/m/current.mp4' },
  'script without meta keeps current video and derives project dir'
)

// ---- 狭い幅のレイアウト判定（ペイン表示）
// ---- 新規台本名 → slug（サーバ側 _script_slug と同じ規則） ----
assert.equal(T.NEW_SCRIPT_SENTINEL, '__new__')
assert.equal(T.scriptNameSlug('new demo'), 'new-demo')
assert.equal(T.scriptNameSlug('  テスト 台本  '), 'テスト-台本')
assert.equal(T.scriptNameSlug('demo-script'), 'demo')
assert.equal(T.scriptNameSlug('a/b'), '')
assert.equal(T.scriptNameSlug('..'), '')
assert.equal(T.scriptNameSlug('a\u0001b'), '')
assert.equal(T.scriptNameSlug('   '), '')
assert.equal(T.scriptNameSlug(''), '')

assert.equal(T.NARROW_W, 900)
assert.equal(T.ULTRA_W, 520)
assert.deepEqual(T.layoutMode(560), { width: 560, narrow: true, ultra: false })
assert.deepEqual(T.layoutMode(320), { width: 320, narrow: true, ultra: true })
assert.deepEqual(T.layoutMode(519), { width: 519, narrow: true, ultra: true })
assert.deepEqual(T.layoutMode(520), { width: 520, narrow: true, ultra: false })
assert.equal(T.layoutMode(899).narrow, true)
assert.equal(T.layoutMode(900).narrow, false)
assert.equal(T.layoutMode(1440).narrow, false)
assert.equal(T.layoutMode(0).narrow, false) // 計測前は通常レイアウト（幅0で縦積みにしない）
assert.equal(T.layoutMode(0).ultra, false)
assert.equal(T.narrowInspectorHeight(700), 210)
assert.equal(T.narrowInspectorHeight(400), 170)
assert.equal(T.narrowInspectorHeight(1200), 260)
assert.equal(T.narrowInspectorHeight(0), 210)
// ultra（<520px）はインスペクタをさらに低く抑える
assert.equal(T.narrowInspectorHeight(700, true), 154)
assert.equal(T.narrowInspectorHeight(400, true), 130)
assert.equal(T.narrowInspectorHeight(1200, true), 200)
// ultra の初期ズームは 4 倍（クリップ幅を確保）、狭幅以外は 1
assert.equal(T.ULTRA_ZOOM, 4)
assert.equal(T.defaultZoom(T.layoutMode(320)), 4)
assert.equal(T.defaultZoom(T.layoutMode(560)), 1)
assert.equal(T.defaultZoom(T.layoutMode(1440)), 1)
assert.equal(T.PANE_FULL_ID, 'plugin-workspace:cutline') // host.openWorkspace が振る pane id（プラグイン無効化を避ける）
assert.equal(T.WORKSPACE_KEY, 'cutline')
assert.equal(T.PANE_MIN_WIDTH, '16rem')

// ---- 共有ドキュメントストア（route と pane の二重保存を防ぐ）
const mkDoc = (scriptPath, lines) => ({
  script_path: scriptPath,
  project_dir: '/p',
  video: { path: '/m/v.mp4', width: 1720, height: 720, duration: 225.6 },
  meta: { audio: T.normalizeAudio(null) },
  lines,
  renderStale: false,
})
assert.equal(T.docKeyOf(mkDoc('/a.json', [])), '/a.json|/p|/m/v.mp4')
assert.equal(T.docKeyOf(null), '')

const store = T.createDocStore()
let notified = 0
const unsub = store.subscribe(() => {
  notified += 1
})
const docA = mkDoc('/a.json', [{ at: 2, text: 'one', dur: 4 }, { at: 9, text: 'two', dur: 3 }])
assert.equal(store.load(docA, { force: false }).loaded, true)
assert.equal(store.get().docKey, '/a.json|/p|/m/v.mp4')
assert.equal(store.get().dirty, false)
assert.equal(store.get().saveState, 'saved')
assert.equal(store.get().renderStale, false)

// 編集 → dirty
assert.equal(store.mutate((d) => ({ ...d, lines: [{ ...d.lines[0], at: 3 }, d.lines[1]] })), true)
assert.equal(store.get().dirty, true)
assert.equal(store.get().saveState, 'dirty')
const edited = store.get().doc
assert.equal(edited.lines[0].at, 3)
assert.deepEqual(store.historyLength(), { past: 1, future: 0 })

// 別インスタンスの読み込み（同じ key・force なし）は編集中の内容を上書きしない
const res = store.load(docA, { force: false })
assert.equal(res.loaded, false)
assert.equal(store.get().doc.lines[0].at, 3, 'unsaved edit survives a second instance load')
assert.equal(store.get().dirty, true)

// 明示的な「開く」相当（force）は置き換えて履歴を消す
assert.equal(store.load(docA, { force: true }).loaded, true)
assert.equal(store.get().doc.lines[0].at, 2)
assert.deepEqual(store.historyLength(), { past: 0, future: 0 })
assert.equal(store.get().dirty, false)

// mutate は同値なら no-op
assert.equal(store.mutate((d) => d), false)
assert.equal(store.mutate((d) => ({ ...d, lines: d.lines })), true) // 別オブジェクトは通る（呼び出し側で同値判定）
store.load(docA, { force: true })

// undo / redo
store.mutate((d) => ({ ...d, lines: [{ ...d.lines[0], at: 5 }, d.lines[1]] }))
store.mutate((d) => ({ ...d, lines: [{ ...d.lines[0], at: 6 }, d.lines[1]] }))
assert.equal(store.get().doc.lines[0].at, 6)
assert.equal(store.undo(), true)
assert.equal(store.get().doc.lines[0].at, 5)
assert.equal(store.undo(), true)
assert.equal(store.get().doc.lines[0].at, 2)
assert.equal(store.undo(), false)
assert.equal(store.redo(), true)
assert.equal(store.get().doc.lines[0].at, 5)
assert.deepEqual(store.historyLength(), { past: 1, future: 1 })
// 新しい編集で redo は消える
store.mutate((d) => ({ ...d, lines: [{ ...d.lines[0], at: 7 }, d.lines[1]] }))
assert.deepEqual(store.historyLength(), { past: 2, future: 0 })

// ドラッグ中の一時反映は dirty も履歴も触らない。確定時に pushHistory + setDirty
store.load(docA, { force: true })
const dragStart = store.get().doc
store.replaceDoc({ ...dragStart, lines: [{ ...dragStart.lines[0], at: 4 }, dragStart.lines[1]] })
assert.equal(store.get().doc.lines[0].at, 4)
assert.equal(store.get().dirty, false)
assert.deepEqual(store.historyLength(), { past: 0, future: 0 })
store.pushHistory(dragStart)
store.setDirty()
assert.deepEqual(store.historyLength(), { past: 1, future: 0 })
assert.equal(store.get().dirty, true)
assert.equal(store.undo(), true)
assert.equal(store.get().doc.lines[0].at, 2, 'undo restores pre-drag doc')

// 保存の状態遷移と二重保存の抑止（token ベース）
store.load(docA, { force: true })
store.mutate((d) => ({ ...d, lines: [{ ...d.lines[0], at: 3 }, d.lines[1]] }))
const tok1 = store.beginSave()
assert.ok(tok1 && tok1.doc === store.get().doc, 'beginSave returns a token holding the doc snapshot')
assert.equal(store.get().saveState, 'saving')
assert.equal(store.beginSave(), null, 'beginSave returns null while already saving')
assert.equal(store.load(docA, { force: false }).loaded, false, 'load during save keeps doc')
store.markSaveError('boom', tok1)
assert.equal(store.get().saveState, 'error')
assert.equal(store.get().saveErr, 'boom')
assert.equal(store.get().dirty, true)
assert.equal(store.isSaving(), false)
const tok2 = store.beginSave()
assert.ok(tok2)
assert.equal(store.markSaved(tok2), true, 'unchanged doc => up to date')
assert.equal(store.get().saveState, 'saved')
assert.equal(store.get().dirty, false)
assert.equal(store.get().saveErr, '')
assert.equal(store.get().renderStale, true, 'saving marks the render stale')
store.setRenderStale(false)
assert.equal(store.get().renderStale, false)

// 保存中に編集が入った場合: 古いスナップショットの保存完了で dirty を消さない（取りこぼし防止）
store.load(docA, { force: true })
store.mutate((d) => ({ ...d, lines: [{ ...d.lines[0], at: 3.5 }, d.lines[1]] }))
const slowTok = store.beginSave()
assert.ok(slowTok)
assert.equal(slowTok.doc.lines[0].at, 3.5)
// 保存の await 中に別の編集（保存対象は 3.5 のまま、store は 4 に進む）
store.mutate((d) => ({ ...d, lines: [{ ...d.lines[0], at: 4 }, d.lines[1]] }))
assert.equal(store.get().doc.lines[0].at, 4)
assert.equal(store.get().dirty, true)
assert.equal(store.get().saveState, 'saving', 'still saving; new edit keeps the saving state')
// 遅延していた保存が「成功」で返る
assert.equal(store.markSaved(slowTok), false, 'doc changed while saving => not up to date')
assert.equal(store.get().dirty, true, 'dirty must survive a completion of a stale snapshot')
assert.equal(store.get().saveState, 'dirty', 'back to dirty so the next save runs')
assert.equal(store.get().doc.lines[0].at, 4, 'newer edit is kept')
// 次の保存は最新 doc を送る
const tokNext = store.beginSave()
assert.equal(tokNext.doc.lines[0].at, 4, 'next save sends the latest doc, not the stale 3.5')
assert.equal(store.markSaved(tokNext), true)
assert.equal(store.get().dirty, false)
assert.equal(store.get().saveState, 'saved')

// 保存中に別の台本へ切り替わった場合: 古い保存の完了が新しい台本の状態を壊さない
store.load(docA, { force: true })
store.mutate((d) => ({ ...d, lines: [{ ...d.lines[0], at: 8 }, d.lines[1]] }))
const oldGenTok = store.beginSave()
assert.ok(oldGenTok)
store.load(mkDoc('/other.json', [{ at: 0, text: 'o', dur: 1 }]), { force: false })
assert.equal(store.get().docKey, '/other.json|/p|/m/v.mp4')
assert.equal(store.get().dirty, false)
assert.equal(store.markSaved(oldGenTok), true, 'stale completion from a previous document is ignored')
assert.equal(store.get().dirty, false, 'newly loaded document is not marked dirty')
assert.equal(store.get().saveState, 'saved')
assert.equal(store.get().doc.lines[0].text, 'o')

// 別の台本を開くと置き換わり、履歴もクリア
store.load(mkDoc('/b.json', [{ at: 0, text: 'b', dur: 2 }]), { force: false })
assert.equal(store.get().docKey, '/b.json|/p|/m/v.mp4')
assert.equal(store.get().doc.lines.length, 1)
assert.deepEqual(store.historyLength(), { past: 0, future: 0 })
assert.ok(notified > 10)
unsub()

// ---- 自動保存タイマーの調停（1 本のタイマー・1 回の保存）
const auto = T.createAutosave()
const timers = []
const fakeCtx = {
  setTimeout(fn, ms) {
    const t = { fn, ms, cleared: false }
    timers.push(t)
    return () => {
      t.cleared = true
    }
  },
}
const calls = []
const offA = auto.register((a) => {
  calls.push(['A', a])
  return Promise.resolve(true)
})
const offB = auto.register((a) => {
  calls.push(['B', a])
  return Promise.resolve(true)
})
assert.equal(auto.saverCount(), 2)
auto.schedule(fakeCtx, 1000)
assert.equal(timers.length, 1)
assert.equal(timers[0].ms, 1000)
auto.schedule(fakeCtx, 1000) // 2 回目は 1 回目をキャンセルして差し替え（デバウンス）
assert.equal(timers.length, 2)
assert.equal(timers[0].cleared, true)
assert.equal(timers[1].cleared, false)
assert.equal(calls.length, 0)
timers[1].fn()
assert.deepEqual(calls, [['B', true]], 'last registered instance performs the save, exactly once')
// pane が閉じたら route 側が保存を引き継ぐ
offB()
auto.schedule(fakeCtx, 1000)
timers[timers.length - 1].fn()
assert.deepEqual(calls[calls.length - 1], ['A', true])
offA()
assert.equal(auto.saverCount(), 0)
auto.schedule(fakeCtx, 1000)
timers[timers.length - 1].fn()
assert.equal(calls.length, 2, 'no saver => nothing runs')
auto.schedule(fakeCtx, 1000)
auto.clear()
assert.equal(timers[timers.length - 1].cleared, true)

console.log(JSON.stringify({ ok: true, lines: src.split('\n').length }))

// ---- revision / external の状態管理（楽観ロックとバナー）
const st2 = T.createDocStore()
const docR = { ...mkDoc('/r.json', [{ id: 'L0001', at: 1, text: 'a' }]), revision: 4 }
st2.load(docR, { force: true, revision: 4 })
assert.equal(st2.get().revision, 4)
assert.equal(st2.get().baseDoc, docR)
const tokR = st2.beginSave()
assert.equal(tokR.revision, 4, 'beginSave captures base revision')
assert.equal(st2.markSaved(tokR, 5), true)
assert.equal(st2.get().revision, 5, 'markSaved adopts the served revision')
assert.equal(st2.get().baseDoc.lines[0].text, 'a')
assert.equal(st2.get().external, null)
st2.setExternal({ revision: 6, baseRevision: 5, reason: 'external_update' })
assert.equal(st2.get().external.revision, 6)
st2.clearExternal()
assert.equal(st2.get().external, null)
const remote = { ...mkDoc('/r.json', [{ id: 'L0001', at: 1, text: 'server' }]), revision: 6 }
st2.absorbRemote(remote, remote, 6, false)
assert.equal(st2.get().revision, 6)
assert.equal(st2.get().dirty, false)
assert.equal(st2.get().external, null)
assert.equal(st2.get().baseDoc.lines[0].text, 'server')
assert.equal(st2.get().doc.lines[0].text, 'server')


// ---- 動画ピッカー補助（純粋関数）
assert.equal(T.pickerModeForWidth(759), 'inline')
assert.equal(T.pickerModeForWidth(760), 'dialog')
assert.equal(T.pickerModeForWidth(0), 'dialog')
assert.equal(T.thumbAtFor(8), 4)
assert.equal(T.thumbAtFor(60), 5)
assert.equal(T.thumbAtFor(0), 5)
assert.equal(T.baseName('/a/b/c.mp4'), 'c.mp4')
assert.equal(T.folderName('/a/b/c.mp4'), 'b')
assert.equal(T.fmtMtime(0), '')
assert.ok(/^\d{4}-\d{2}-\d{2}$/.test(T.fmtMtime(1764547200)))
const vids = [
  { path: '/v/a.mp4', name: 'a.mp4', mtime: 1 },
  { path: '/v/b.mp4', name: 'b.mp4', mtime: 3 },
  { path: '/v/c.mp4', name: 'c.mp4', mtime: 2 },
]
assert.deepEqual(T.filterVideoChoices(vids, {}).map((x) => x.path), ['/v/b.mp4', '/v/c.mp4', '/v/a.mp4'])
assert.deepEqual(T.filterVideoChoices(vids, { mode: 'recent', recent: ['/v/a.mp4', '/v/c.mp4'] }).map((x) => x.path), ['/v/c.mp4', '/v/a.mp4'])
assert.deepEqual(T.filterVideoChoices(vids, { query: 'b' }).map((x) => x.path), ['/v/b.mp4'])
const ordered = T.orderScriptsByRecent(
  [{ path: '/s/a.json', name: 'a' }, { path: '/s/b.json', name: 'b' }, { path: '/s/c.json', name: 'c' }],
  ['/s/c.json']
)
assert.deepEqual(ordered.map((x) => x.path), ['/s/c.json', '/s/a.json', '/s/b.json'])
const fi = T.videoBindingInfo(
  { source_video: '/v/b.mp4', script_path: '', project_dir: '' },
  { path: '/s/a.json', name: 'a', meta: { source_video: '/v/b.mp4' } },
  vids
)
assert.deepEqual(fi, { state: 'meta', label: '台本に紐づく動画' })
const fi2 = T.videoBindingInfo(
  { source_video: '/v/a.mp4' },
  { path: '/s/a.json', name: 'a', meta: { source_video: '/v/b.mp4' } },
  vids
)
assert.equal(fi2.label, '今回選んだ動画')
const fi3 = T.videoBindingInfo(
  { source_video: '/v/a.mp4' },
  { path: '/s/a.json', name: 'a', meta: { source_video: '/gone/x.mp4' } },
  vids
)
assert.equal(fi3.state, 'missing')
assert.ok(fi3.label.includes('見つかりません'))
assert.equal(T.canOpenDraft({ script_path: '', project_dir: '', source_video: '' }), false)
assert.equal(T.canOpenDraft({ script_path: '/s', project_dir: '/p', source_video: '/v' }), true)
assert.ok(T.thumbUrl('http://h/api/plugins/cutline', '/v/a b.mp4', 5).includes('/api/plugins/cutline/thumb?path=%2Fv%2Fa%20b.mp4&at=5.000'))
assert.ok(T.videoStreamUrl('http://h/api/plugins/cutline', '/v/a b.mp4').includes('/api/plugins/cutline/media?path=%2Fv%2Fa%20b.mp4'))
console.log(JSON.stringify({ ok: true, picker: true, lines: src.split('\n').length }))


// ---- 音声（TTS）UI 補助（純粋関数）
assert.equal(T.voiceChipLabel({ voice: 'Ono_Anna', instruct: 'やわらかく' }), '声: Qwen3-TTS（ローカル） / Ono_Anna')
assert.equal(T.voiceChipLabel({ tts: { providerId: 'qwen3tts', voice_mode: 'id', voice: 'Ono_Anna' } }), '声: Qwen3-TTS（ローカル） / Ono_Anna')
assert.equal(T.voiceChipLabel({ tts: { providerId: 'irodori-openai', voice_mode: 'caption', voice_caption: '落ち着いた低めの女性' } }), '声: Irodori-TTS / 落ち着いた低めの女性')
assert.equal(T.voiceChipLabel({ tts: { providerId: 'irodori-openai', voice_mode: 'ref', ref_wav: '/voices/ref.wav', voice: 'calm-low-f' } }), '声: Irodori-TTS / ref.wav')
assert.equal(T.voiceChipLabel({}), '声: 未設定')
assert.equal(T.ttsFormFromMeta({ voice: 'Ono_Anna', instruct: 'x' }).providerId, 'qwen3tts')
assert.equal(T.ttsFormFromMeta({ voice: 'Ono_Anna' }).instruct, '')
assert.equal(T.ttsFormFromMeta({ tts: { providerId: 'openai', voice_mode: 'id', voice: 'alloy', speed: 1.2 } }).speed, '1.2')
const provIro = { id: 'irodori-openai', kind: 'irodori-openai', name: 'Irodori-TTS', base_url: 'http://127.0.0.1:8088', model: 'irodori-tts', configured: true, enabled: true, coming_soon: false }
const provQwen = { id: 'qwen3tts', kind: 'qwen3tts', name: 'Qwen3-TTS（ローカル）', base_url: 'http://127.0.0.1:8140/v1/tts', model: '', configured: true, enabled: true, coming_soon: false }
const provOff = { ...provIro, enabled: false }
const bmNone = T.buildTtsMeta({ providerId: 'irodori-openai', voice_mode: 'id', voice: 'none', speed: '1' }, provIro)
assert.equal(bmNone.error, undefined, 'id mode voice none is valid (no speaker condition)')
assert.equal(bmNone.value.voice, 'none')
assert.equal(bmNone.value.voice_mode, 'id')
const errMeanflow = T.ttsErrorWithDetail({ message: 'サーバーエラー (HTTP 400)', detail: 'This MeanFlow model was distilled without voice captions; use a speaker reference or no speaker condition' }, '試聴を合成できませんでした')
assert.ok(errMeanflow.includes('サーバーエラー (HTTP 400)') && errMeanflow.includes('MeanFlow model was distilled without voice captions'), errMeanflow)
assert.equal(T.ttsErrorWithDetail({ message: '失敗: 詳細あり', detail: '詳細あり' }, 'x'), '失敗: 詳細あり', 'detail not duplicated when already in message')
assert.equal(T.ttsErrorWithDetail({ message: 'サーバーエラー (HTTP 400)', detail: { error: { message: 'detail from object' } } }, 'x'), 'サーバーエラー (HTTP 400) — detail from object')
assert.equal(T.ttsErrorWithDetail({ detail: 'only detail' }, 'fallback'), 'fallback — only detail')
const bmCap = T.buildTtsMeta({ providerId: 'irodori-openai', voice_mode: 'caption', voice_caption: '落ち着いた低めの女性', style_caption: 'ゆっくり', speed: '1.1' }, provIro)
assert.ok(!bmCap.error)
assert.deepEqual(bmCap.value, { providerId: 'irodori-openai', model: 'irodori-tts', voice_mode: 'caption', voice: 'none', voice_caption: '落ち着いた低めの女性', style_caption: 'ゆっくり', speed: 1.1 })
assert.ok(T.buildTtsMeta({ providerId: 'irodori-openai', voice_mode: 'caption', voice_caption: '' }, provIro).error.includes('声の特徴'))
assert.ok(T.buildTtsMeta({ providerId: 'irodori-openai', voice_mode: 'ref', ref_wav: '' }, provIro).error.includes('参照音声'))
assert.ok(T.buildTtsMeta({ providerId: 'irodori-openai', voice_mode: 'id', voice: '' }, provIro).error.includes('声ID'))
const bmRef = T.buildTtsMeta({ providerId: 'irodori-openai', voice_mode: 'ref', voice: 'calm-low-f', ref_wav: '/voices/ref.wav', speed: '1' }, provIro)
assert.equal(bmRef.value.voice, 'none', 'ref mode sends voice none only (択一; voice id ignored)')
assert.equal(bmRef.value.ref_wav, '/voices/ref.wav')
assert.ok(!('voice' in bmRef.value && bmRef.value.voice !== 'none'))
assert.ok(T.buildTtsMeta({ providerId: 'irodori-openai', voice_mode: 'id', voice: 'x' }, provOff).error.includes('無効'))
assert.ok(T.buildTtsMeta({ providerId: 'irodori-openai', voice_mode: 'id', voice: 'x' }, { ...provIro, configured: false }).error.includes('未設定'))
const bmQ = T.buildTtsMeta({ providerId: 'qwen3tts', voice: 'Ono_Anna', instruct: 'やわらかく', speed: '2' }, provQwen)
assert.deepEqual(bmQ.value, { providerId: 'qwen3tts', model: '', voice_mode: 'id', voice: 'Ono_Anna', instruct: 'やわらかく' })
const provOaNoSpeed = { id: 'openai', kind: 'openai', model: 'tts-1', configured: true, enabled: true, supports_speed: false }
const provOaSpeed = { ...provOaNoSpeed, supports_speed: true }
const bmO = T.buildTtsMeta({ providerId: 'openai', voice: 'alloy', speed: '0.9' }, provOaNoSpeed)
assert.equal(bmO.error, undefined)
assert.ok(!('speed' in bmO.value), 'openai speed is omitted unless supports_speed is confirmed')
const bmO2 = T.buildTtsMeta({ providerId: 'openai', voice: 'alloy', speed: '0.9' }, provOaSpeed)
assert.deepEqual(bmO2.value, { providerId: 'openai', model: 'tts-1', voice_mode: 'id', voice: 'alloy', speed: 0.9 })
assert.ok(T.buildTtsMeta({ providerId: 'openai', voice: 'alloy', speed: '0' }, provOaSpeed).error.includes('速度'))
const bmO3 = T.buildTtsMeta({ providerId: 'openai', voice: 'alloy', speed: '0' }, provOaNoSpeed)
assert.equal(bmO3.error, undefined, 'speed ignored for unsupported openai')
const df = T.ttsDetailForm(provIro)
assert.equal(T.ttsDetailDirty(df, T.ttsDetailForm(provIro)), false)
assert.equal(T.ttsDetailDirty({ ...df, name: 'changed' }, T.ttsDetailForm(provIro)), true)
assert.equal(T.ttsDetailPayload({ ...df, api_key_env: 'MY_KEY' }).api_key_env, 'MY_KEY')
assert.equal(T.ttsDetailPayload({ ...df, supports_speed: true }).supports_speed, true)
assert.equal(T.ttsDetailDirty({ ...df, supports_speed: !df.supports_speed }, df), true, 'supports_speed edit is dirty')
assert.equal(T.ttsDetailDirty({ ...df }, { ...df }), false, 'unchanged form is not dirty')
assert.equal(T.ttsKindLabel('irodori-openai'), 'Irodori')
assert.equal(T.ttsKindLabel('qwen3tts'), 'Qwen')
assert.equal(T.ttsKindLabel('irodori-openai'), 'Irodori')
assert.equal(T.voiceChipLabel({ tts: { providerId: 'irodori-cpu', voice_mode: 'id', voice: 'qwen-ref' } }), '声: Irodori CPU（内蔵） / qwen-ref')
const provCpu = { id: 'irodori-cpu', kind: 'irodori-openai', name: 'Irodori CPU（内蔵）', base_url: '', model: 'irodori-tts-v5-mf', configured: true, enabled: true, supports_speed: true, coming_soon: false, lifecycle: { configured: true, has_start_command: true, has_stop_command: true, running: false, starting: false, start_timeout_seconds: 300, idle_stop_seconds: 600 } }
const bmCpu = T.buildTtsMeta({ providerId: 'irodori-cpu', voice_mode: 'id', voice: 'qwen-ref', speed: '1.2' }, provCpu)
assert.equal(bmCpu.error, undefined)
assert.deepEqual(bmCpu.value, { providerId: 'irodori-cpu', model: 'irodori-tts-v5-mf', voice_mode: 'id', voice: 'qwen-ref', speed: 1.2 })
assert.ok(T.buildTtsMeta({ providerId: 'irodori-cpu', voice_mode: 'id', voice: '' }, provCpu).error.includes('声ID'))
const dfCpu = T.ttsDetailForm(provCpu)
assert.equal(dfCpu.base_url, '')
assert.equal(dfCpu.model, 'irodori-tts-v5-mf')
assert.equal(dfCpu.start_timeout_seconds, '300')
const cpuToPayload = T.ttsDetailPayload(dfCpu)
assert.equal(cpuToPayload.id, 'irodori-cpu')
assert.equal(cpuToPayload.kind, 'irodori-openai')
assert.deepEqual(cpuToPayload.start_command, [])
assert.deepEqual(cpuToPayload.stop_command, [])
assert.equal(T.ttsLifecycleInfo(provCpu, null).label, '停止中（必要時に起動）')
assert.equal(T.ttsLifecycleInfo({ ...provCpu, lifecycle: { ...provCpu.lifecycle, running: true } }, null).label, '起動中')
assert.equal(T.ttsLifecycleInfo({ id: 'irodori-cpu', kind: 'irodori-openai' }, { id: 'irodori-cpu' }).label, '停止中（必要時に起動）')
assert.ok(T.ttsWillWaitStart(provCpu, null))
assert.equal(T.ttsWillWaitStart(provCpu, null) && T.ttsWillWaitStart({ ...provCpu, lifecycle: { ...provCpu.lifecycle, running: true } }, null), false)
const pvCpu = T.ttsDetailProbeMeta('irodori-openai', { id: 'irodori-cpu', supports_speed: true }, [{ id: 'none' }, { id: 'qwen-ref' }])
assert.deepEqual(pvCpu, { voice_mode: 'id', voice: 'qwen-ref', speed: 1.0 })
assert.equal(T.ttsDetailProbeMeta('irodori-openai', { id: 'irodori-cpu', supports_speed: true }, []).voice, 'qwen-ref')
// 内蔵 CPU は登録名のみ許可（caption/ref は API 側でも拒否される）
const savedMetaCpu = T.ttsFormFromMeta({ tts: { providerId: 'irodori-cpu', model: 'irodori-tts-v5-mf', voice_mode: 'id', voice: 'qwen-ref', speed: 1.0 } })
assert.equal(savedMetaCpu.providerId, 'irodori-cpu')
assert.equal(savedMetaCpu.voice, 'qwen-ref')

const sigA = T.ttsProbeSignature(provIro)
assert.equal(T.ttsProbeSignature({ ...provIro }), sigA)
assert.notEqual(T.ttsProbeSignature({ ...provIro, model: 'other' }), sigA)
// lifecycle helpers (command JSON/string, timeout, status, wait label)
assert.equal(T.ttsCommandToInput(['ssh', '-o', 'BatchMode=yes']), '["ssh","-o","BatchMode=yes"]')
assert.equal(T.ttsCommandToInput([]), '')
assert.deepEqual(T.ttsCommandFromInput('["bash","-c","true"]'), ['bash', '-c', 'true'])
assert.equal(T.ttsCommandFromInput('ssh -o BatchMode=yes host powershell -File E:\\x.ps1'), 'ssh -o BatchMode=yes host powershell -File E:\\x.ps1')
const dfLc = T.ttsDetailForm({ id: 'irodori-openai', kind: 'irodori-openai', enabled: true, configured: true })
assert.equal(dfLc.start_command, '')
assert.equal(dfLc.start_timeout_seconds, '300')
assert.equal(dfLc.idle_stop_seconds, '600')
const dfLc2 = T.ttsDetailForm({ id: 'irodori-openai', kind: 'irodori-openai', enabled: true, configured: true, start_command: ['bash', '-c', 'true'], stop_command: ['ssh', 'x'], start_timeout_seconds: 120, idle_stop_seconds: 60 })
assert.equal(T.ttsDetailDirty({ ...dfLc2 }, { ...dfLc2 }), false)
assert.equal(T.ttsDetailDirty({ ...dfLc2, start_command: '[]' }, { ...dfLc2 }), true, 'clearing start_command is dirty')
assert.equal(T.ttsDetailDirty({ ...dfLc2, idle_stop_seconds: '600' }, { ...dfLc2 }), true, 'idle_stop change is dirty')
const lcPayload = T.ttsDetailPayload(dfLc2)
assert.deepEqual(lcPayload.start_command, ['bash', '-c', 'true'])
assert.deepEqual(lcPayload.stop_command, ['ssh', 'x'])
assert.equal(lcPayload.start_timeout_seconds, 120)
assert.equal(lcPayload.idle_stop_seconds, 60)
const lcInfoUnset = T.ttsLifecycleInfo({ id: 'irodori-openai', configured: true }, null)
assert.equal(lcInfoUnset.label, '未設定')
const lcInfoStopped = T.ttsLifecycleInfo({ id: 'irodori-openai', configured: true, start_command: ['bash', '-c', 'true'], lifecycle: { configured: true, has_start_command: true, running: false } }, null)
assert.equal(lcInfoStopped.label, '停止中（必要時に起動）')
assert.equal(lcInfoStopped.state, 'stopped')
const lcInfoRunning = T.ttsLifecycleInfo({ id: 'irodori-openai', configured: true, start_command: ['bash', '-c', 'true'], lifecycle: { configured: true, has_start_command: true, running: true } }, null)
assert.equal(lcInfoRunning.label, '起動中')
assert.equal(lcInfoRunning.state, 'running')
// starting は「起動中…」、running は「起動中」と区別する
const lcInfoStarting = T.ttsLifecycleInfo({ id: 'irodori-openai', configured: true, start_command: ['bash', '-c', 'true'], starting: true, lifecycle: { configured: true, has_start_command: true, starting: true, running: false } }, null)
assert.equal(lcInfoStarting.label, '起動中…')
assert.equal(lcInfoStarting.state, 'starting')
assert.equal(lcInfoStarting.starting, true)
assert.equal(T.ttsLifecycleInfo({ id: 'irodori-openai', configured: true, start_command: ['bash', '-c', 'true'], lifecycle: { has_start_command: true, running: false } }, null).label, '停止中（必要時に起動）')
assert.ok(T.ttsWillWaitStart({ id: 'irodori-openai', start_command: ['bash', '-c', 'x'], lifecycle: { has_start_command: true, running: false } }, null))
assert.equal(T.ttsWillWaitStart({ id: 'irodori-openai', start_command: ['bash', '-c', 'x'], lifecycle: { has_start_command: true, running: true } }, null), false)
assert.equal(T.ttsWaitOrFallback({ id: 'irodori-openai', start_command: ['bash', '-c', 'x'], lifecycle: { has_start_command: true, running: false, start_timeout_seconds: 120 } }, null, '試聴を合成中…'), 'サーバーを起動中…（最大120秒）')
assert.equal(T.ttsWaitOrFallback({ id: 'irodori-openai', lifecycle: { running: true } }, null, '試聴を合成中…'), '試聴を合成中…')
const pvIro = T.ttsDetailProbeMeta('irodori-openai', { supports_speed: false }, [])
assert.equal(pvIro.voice_mode, 'caption')
assert.equal(pvIro.voice, 'none')
assert.notEqual(pvIro.voice, 'default', 'detail preview must not guess an unfetched Irodori voice id as default')
const pvOaNo = T.ttsDetailProbeMeta('openai', { supports_speed: false }, [])
const pvOaYes = T.ttsDetailProbeMeta('openai', { supports_speed: true }, [])
assert.ok(!('speed' in pvOaNo))
assert.equal(pvOaYes.speed, 1.0)
assert.ok(T.ttsMetaEqual({ a: 1, b: { c: 2, d: 3 } }, { b: { d: 3, c: 2 }, a: 1 }))
assert.equal(T.ttsMetaEqual(bmRef.value, { ...bmRef.value, voice: 'x' }), false)

// ---- 検索正規化（NFKC・trim・小文字）と日本語48件ヒット ----
const jp48 = Array.from({ length: 48 }, (_, i) => ({
  path: `/v/ケイン-${i}.mp4`,
  name: `Highlight - ケイン - ${String(i).padStart(2, '0')}_8_15 - Ranked Solo.mp4`,
  mtime: 1000 - i,
}))
assert.equal(T.filterVideoChoices(jp48, { query: 'ケイン' }).length, 48, 'Japanese ケイン matches all 48 files')
assert.equal(T.filterVideoChoices(jp48, { query: '  ケイン  ' }).length, 48, 'query trimmed')
assert.equal(T.filterVideoChoices(jp48, { query: 'kain' }).length, 0, 'latin kain does not match ケイン')
assert.equal(T.filterVideoChoices(jp48, { query: 'ｹｲﾝ' }).length, 48, 'half-width katakana query normalized to ケイン (NFKC)')
const halfName = [{ path: '/v/a.mp4', name: 'Highlight - ｹｲﾝ - 1.mp4', mtime: 1 }]
assert.equal(T.filterVideoChoices(halfName, { query: 'ケイン' }).length, 1, 'name normalized with NFKC')
const asciiName = [{ path: '/v/kain.mp4', name: 'KAIN.mp4', mtime: 2 }]
assert.equal(T.filterVideoChoices(asciiName, { query: ' ｋａｉｎ ' }).length, 1, 'full-width latin query lowercased via NFKC')
assert.equal(T.filterVideoChoices(jp48, { mode: 'recent', recent: [] }).length, 0, 'empty recent yields 0')
assert.deepEqual(T.filterVideoChoices(jp48, {}).slice(0, 3).map((x) => x.path), ['/v/ケイン-0.mp4', '/v/ケイン-1.mp4', '/v/ケイン-2.mp4'], 'default list newest first')
console.log(JSON.stringify({ ok: true, tts: true, lines: src.split('\n').length }))
