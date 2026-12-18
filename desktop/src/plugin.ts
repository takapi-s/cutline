/**
 * Cutline — 動画編集プラグイン（Hermes Desktop 版）。旧「字幕エディタ」を改名したもの
 *
 * 導入手順・設計メモ:
 *  - このファイルは $HERMES_HOME/desktop-plugins/cutline/plugin.js に置く（フォルダ名 = id）。
 *    ファイルはコンパイルされずに ESM として読み込まれるため、JSX 構文は使わず jsx()/jsxs() で書く。
 *    import できるのは '@hermes/plugin-sdk' / 'react' / 'react/jsx-runtime' のみ。
 *  - データは ctx.rest('/…') → ゲートウェイの /api/plugins/cutline/…（dashboard/plugin_api.py）へ。
 *    バックエンドは同梱エディタサーバー（server/app.py）を JSON プロキシし、未起動なら自動起動する。
 *  - 動画・行音声・BGM 試聴などのバイナリは ctx.rest では扱えない（JSON専用）ため、
 *    バックエンドの /info が返す media_base を使う。既定は「そのリクエストが来たゲートウェイ自身の
 *    plugins API ベース」（<base_url>/api/plugins/cutline）で、同じオリジンの
 *    /api/plugins/cutline/{media,line_audio,bgm_audio,rendered} 中継（Range 透過）へ繋がる
 *    → リモートデスクトップでも届く。CUTLINE_MEDIA_BASE を設定すればエディタ直 URL 等に上書き可。
 *    mediaUrl() が両方のベース形式（…/api/plugins/<id> と エディタ直 URL）を吸収する。
 *  - 色はすべてテーマ変数（var(--ui-*)）を使い、ハードコードしない。
 *  - レイアウトは ResizeObserver で実寸を追従させて計算する（動画枠・レーン高さ・分割位置）。
 */

import {
  PALETTE_AREA,
  ROUTES_AREA,
  SIDEBAR_NAV_AREA,
  STATUSBAR_AREAS,
  Button,
  Checkbox,
  Codicon,
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
  GlyphSpinner,
  Input,
  ScrollArea,
  SearchField,
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
  Switch,
  Textarea,
  host,
  useQuery,
  useMutation,
  usePortalShell,
  useValue,
} from '@hermes/plugin-sdk'
import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState, useSyncExternalStore } from 'react'
import { jsx, jsxs } from 'react/jsx-runtime'
import type { components } from './api-types'

/* OpenAPI 生成型（api/openapi.json → desktop/src/api-types.ts、npm run gen:api で生成）。
 * FastAPI の Pydantic リクエスト/レスポンスモデルが存在する箇所だけを安全に参照し、
 * レスポンスが dict 戻り値で OpenAPI 上 object になっている箇所は既存の契約型を使う。 */
type ApiSchemas = components['schemas']
export type ApiSavePayload = ApiSchemas['SavePayload']
export type ApiNewScriptPayload = ApiSchemas['NewScriptPayload']
export type ApiRenderPayload = ApiSchemas['RenderPayload']
export type ApiEditLinesPayload = ApiSchemas['EditLinesPayload']
export type ApiReplaceBlockPayload = ApiSchemas['ReplaceBlockPayload']

const ID = 'cutline'
const SNAP = 0.05
const MIN_CLIP_PX = 2
const RULER_H = 26
const VTRACK_H = 52
const LANE_MIN = 54
const LANE_MAX = 96
const LANE_GAP = 8
const CLIP_MAX_H = 72
const MIN_TOP = 320
const MIN_TIMELINE = 240
const TRANSPORT_H = 40
const INSP_MIN = 300
const INSP_MAX = 480
const INSP_W_DEFAULT = 360
const INSP_W_WIDE = 400
const TOP_RATIO = 0.604
const ZOOM_MAX = 64
const STAGE_PAD = 20
const AUTOSAVE_MS = 1000
const HEAD_W = 92
const CLIP_TIMES_MIN_W = 150
const POLL_MS = 1500
const REV_POLL_MS = 1500 // 外部変更（revision）確認のポーリング間隔。ctx.setTimeout の再帰で行う（setInterval 禁止）
const HISTORY_LIMIT = 30
const NO_BGM = '__none__'
const NARROW_W = 900 // これ未満の幅（ペイン表示など）は縦積みレイアウト
const ULTRA_W = 520 // これ未満は右カラム幅など極端に狭い帯（ultra）: 2列グリッド・表示を間引く
const ULTRA_ZOOM = 4 // ultra で台本を開いたときの初期ズーム（クリップが数pxの縦棒になるのを避ける）
const TICK_MIN_PX = 72
const TICK_MIN_PX_ULTRA = 96
// 動画ピッカー（素材ブラウザ）
const PICKER_SPLIT_W = 760 // これ未満の実効幅ではパネル内インライン表示、以上で Dialog
const PICKER_ROW_H = 60
const PICKER_THUMB_W = 64
const PICKER_THUMB_H = 36
const PICKER_TRIAL_MS = 10000
const RECENT_VIDEOS_KEY = 'recentVideos'
const RECENT_SCRIPTS_KEY = 'recentScripts'
const RECENT_LIMIT = 12
const THUMB_SPEC_VERSION = 'v1'
const THUMB_AT_FIRST = 5
const THUMB_AT_SHORT_MAX = 10
// 右パネルのペインは host.openWorkspace(key, { surface: 'tool-panel' }) で登録する。
// sdk/open-workspace.ts が振る pane id は `plugin-workspace:<key>`（key = プラグイン id）。
// プラグインの panes contribution として登録すると source が 'plugin:<id>' になり、tree/store.ts の
// closeTreePane が「プラグイン唯一のペインを閉じる = setPluginEnabled(pluginId,false)」を走らせて、
// ✕ を押した瞬間にプラグイン全体（route / nav / ステータスバー / ⌘K / 9 ツール）が消えてしまう。
// openWorkspace はホスト所有のペイン（source なし + registerPaneCloser）なので、✕ で閉じても
// そのペインだけが片付き、プラグインは無効化されない（詳細は下の「右パネルのペイン」節）。
const WORKSPACE_KEY = ID
const PANE_FULL_ID = 'plugin-workspace:' + WORKSPACE_KEY
const PANE_CLOSED_STORE_KEY = 'paneClosed'
const PANE_MIN_WIDTH = '16rem' // 既定 22rem だと右カラムの最小幅を押し広げるため緩める
// 右カラムの Overview タブ（hermes-agent store/overview-pane.ts の OVERVIEW_PANE_ID）。
// 起動時の自動オープンはタブを用意するだけで前面には出さず、Overview に戻すのに使う。
const OVERVIEW_PANE_ID = 'portal-overview'
const INSP_STACK_MIN = 150
const NARROW_TIMELINE_MIN = 180
const NARROW_PREVIEW_MIN_H = 130
const HISTORY_MAX = 60

/* ------------------------------------------------------------------ CSS
 * Tailwind はディスクプラグインを走査しないので、レイアウトは自分で持つ。
 * 色はテーマ変数のみ。 */
const CSS = `
.ce-root{display:flex;flex-direction:column;height:100%;width:100%;min-height:0;overflow:hidden;color:var(--ui-text-primary);font-size:12px}
.ce-root *{box-sizing:border-box}
/* 不透明サーフェス／罫線（ホストの --ui-bg-* は半透明前提のため実値が不透明なトークンを使う） */
.ce-root,.ce-picker-dialog,.ce-picker-dialog-body{--ce-surface:var(--ui-chat-bubble-opaque-background,var(--dt-card,var(--background)));--ce-line:var(--dt-border,var(--ui-stroke-secondary))}
.ce-modal{position:absolute;inset:0;z-index:50;display:flex;align-items:center;justify-content:center;padding:16px;background:color-mix(in srgb, black 58%, transparent)}
.ce-modal-card{display:flex;flex-direction:column;gap:12px;width:min(380px,100%);max-width:100%;max-height:calc(100% - 16px);overflow-y:auto;padding:16px;border-radius:10px;border:1px solid var(--ce-line);background:var(--ce-surface)!important;color:var(--foreground,var(--ui-text-primary));box-shadow:0 12px 32px color-mix(in srgb, black 45%, transparent)}
.ce-modal-title{font-weight:600;font-size:14px;line-height:1.3;color:var(--foreground,var(--ui-text-primary))}
.ce-modal-hint{font-size:12px;line-height:1.5;color:var(--ui-text-secondary);word-break:break-word}
.ce-modal-inp{width:100%;min-width:0;min-height:32px;padding:6px 8px;font-size:13px;border-radius:6px;border:1px solid var(--ce-line)!important;background:var(--ce-surface)!important;color:var(--foreground,var(--ui-text-primary))!important}
.ce-modal-inp::placeholder{color:var(--ui-text-secondary);opacity:.85}
.ce-modal-err{font-size:12px;line-height:1.4;color:var(--ui-red)}
.ce-modal-actions{display:flex;justify-content:flex-end;flex-wrap:wrap;gap:8px}
.ce-modal button{background:var(--ce-surface);color:var(--foreground,var(--ui-text-primary));border:1px solid var(--ce-line);border-radius:6px;min-height:28px;padding:4px 12px;font-size:12px;line-height:1.2;cursor:pointer}
.ce-modal button:last-child{background:var(--ui-accent);color:var(--dt-primary-foreground,var(--ui-bg-editor));border-color:var(--ui-accent)}
.ce-modal button:disabled{opacity:.5;cursor:default}
.ce-header{display:flex;align-items:flex-start;flex-wrap:wrap;gap:4px 8px;min-height:44px;height:auto;padding:6px 12px;border-bottom:1px solid var(--ui-stroke-secondary);flex:none;min-width:0;white-space:normal}
.ce-title{font-weight:600;font-size:12px;letter-spacing:.02em;margin-right:2px}
.ce-header .ce-sel{min-width:0;width:170px}
.ce-header .ce-path{width:270px;min-width:120px}
.ce-grow{flex:1 1 auto;min-width:0}
.ce-tag{font-size:11px;padding:1px 8px;border-radius:999px;border:1px solid var(--ui-stroke-secondary);color:var(--ui-text-secondary);white-space:nowrap}
.ce-tag.is-dirty{color:var(--ui-yellow);border-color:var(--ui-yellow)}
.ce-tag.is-saved{color:var(--ui-green);border-color:var(--ui-green)}
.ce-work{flex:1 1 auto;min-height:0;display:flex;flex-direction:column;position:relative}
.ce-top{flex:none;display:flex;min-width:0;min-height:0;overflow:hidden}
.ce-preview-pane{flex:1 1 auto;min-width:0;min-height:0;display:flex;flex-direction:column}
.ce-stage{position:relative;flex:1 1 auto;min-height:0;display:flex;align-items:center;justify-content:center;overflow:hidden;padding:0;background:var(--ui-bg-tertiary)}
.ce-wrap{position:relative;flex:none}
.ce-wrap video{display:block;width:100%;height:100%}
.ce-overlay{position:absolute;inset:0;pointer-events:none}
.ce-sub{position:absolute;transform:translate(-50%,-50%);pointer-events:auto;cursor:grab;white-space:pre;font-weight:700;user-select:none;padding:2px 6px;border:1px dashed color-mix(in srgb,var(--ui-accent) 60%,transparent);border-radius:4px;line-height:1.2;text-shadow:-2px -2px 0 var(--ui-bg-tertiary),2px -2px 0 var(--ui-bg-tertiary),-2px 2px 0 var(--ui-bg-tertiary),2px 2px 0 var(--ui-bg-tertiary),0 2px 0 var(--ui-bg-tertiary)}
.ce-sub.is-drag{cursor:grabbing;border-color:var(--ui-accent)}
.ce-transport{flex:none;display:flex;align-items:center;gap:8px;height:40px;padding:0 10px;border-top:1px solid var(--ui-stroke-secondary)}
.ce-sync-note{flex:none;padding:2px 10px 4px;font-size:10.5px;line-height:1.35;color:var(--ui-text-secondary);overflow-wrap:anywhere}
.ce-sync-audio{display:none}
.ce-live-bgm-audio{display:none}
.ce-linerow .ce-laud{flex:none;display:inline-flex;align-items:center;gap:1px;font-size:10px;line-height:1;color:var(--ui-accent);opacity:.95;white-space:nowrap;max-width:36px;overflow:hidden}
.ce-linerow .ce-laud.is-ready{color:var(--ui-accent)}
.ce-linerow .ce-laud.is-missing{color:var(--ui-text-quaternary);opacity:.75}
.ce-linerow .ce-laud.is-generating{color:var(--ui-yellow);opacity:.95}
.ce-linerow .ce-laud.is-error{color:var(--ui-red);opacity:.95;font-weight:700}
.ce-linerow .ce-laud-lbl{font-size:8px;line-height:1;letter-spacing:-.02em}
.ce-linerow .ce-laud-missing{display:inline-flex;align-items:center;gap:1px}
.ce-synth-progress{color:var(--ui-yellow)}
.ce-root.is-ultra .ce-sync-note{padding:2px 8px 3px;font-size:10px}
.ce-time{font-variant-numeric:tabular-nums;color:var(--ui-text-secondary);min-width:130px;font-size:12px}
.ce-checkrow{display:flex;align-items:center;gap:6px;color:var(--ui-text-secondary);font-size:11px}
.ce-vsplit{flex:none;width:8px;cursor:col-resize;position:relative;touch-action:none}
.ce-vsplit::after{content:'';position:absolute;left:3px;top:50%;width:2px;height:36px;margin-top:-18px;border-radius:2px;background:var(--ui-stroke-secondary)}
.ce-vsplit:hover::after{background:var(--ui-accent)}
.ce-vsplit.is-drag,.ce-hsplit.is-drag{cursor:grabbing!important}
.ce-vsplit.is-drag::after,.ce-hsplit.is-drag::after{background:var(--ui-accent)}
body.ce-split-dragging{user-select:none!important}
.ce-root.is-unmeasured{visibility:hidden}
.ce-inspector{flex:none;min-width:0;overflow:hidden;display:flex;flex-direction:column;gap:8px;padding:12px;border-left:1px solid var(--ui-stroke-secondary)}
.ce-insp-head{display:flex;align-items:center;gap:8px;color:var(--ui-text-secondary);font-size:11px;min-width:0}
.ce-insp-head b{color:var(--ui-text-primary);font-size:12px}
.ce-num{font-variant-numeric:tabular-nums}
.ce-fields{display:flex;flex-direction:column;gap:8px;min-width:0}
.ce-fields.is-off{opacity:.5;pointer-events:none}
.ce-fields textarea{min-height:64px;height:80px;resize:vertical}
.ce-grid3{display:grid;grid-template-columns:repeat(3,minmax(0,1fr));gap:6px 8px}
.ce-grid2{display:grid;grid-template-columns:repeat(2,minmax(0,1fr));gap:6px 8px}
.ce-field{display:grid;gap:2px;color:var(--ui-text-secondary);font-size:11px;min-width:0}
.ce-field b{color:var(--ui-text-primary);font-weight:600;font-variant-numeric:tabular-nums}
.ce-colorfield{display:flex;gap:4px;min-width:0}
.ce-colorfield input[type=color]{width:30px;flex:none;height:28px;padding:1px;border:1px solid var(--ui-stroke-secondary);border-radius:4px;background:transparent}
.ce-readout{height:28px;line-height:26px;padding:0 6px;border:1px solid var(--ui-stroke-secondary);border-radius:4px;color:var(--ui-text-secondary);font-variant-numeric:tabular-nums;font-size:11px}
.ce-actions{display:flex;gap:4px;flex-wrap:nowrap}
.ce-actions>button{flex:1 1 auto}
.ce-range{width:100%;accent-color:var(--ui-accent);height:16px;margin:0}
.ce-audiobox{border:1px solid var(--ui-stroke-secondary);border-radius:6px;padding:6px 8px 8px;display:flex;flex-direction:column;gap:6px;min-width:0}
.ce-audiobox-head{display:flex;align-items:center;gap:6px;color:var(--ui-text-secondary);font-size:11px;user-select:none;cursor:pointer}
.ce-audiobox-head b{color:var(--ui-text-primary);font-size:11.5px;font-weight:600}
.ce-checkrow input[type=checkbox]{accent-color:var(--ui-accent)}
.ce-fade{display:flex;gap:4px;align-items:center;min-width:0}
.ce-fade input{width:56px;flex:none}
.ce-note{color:var(--ui-text-quaternary);font-size:10px;line-height:1.4}
.ce-list-title{color:var(--ui-text-secondary);font-size:11px}
.ce-linelist{flex:1 1 auto;min-height:60px;overflow:auto;border:1px solid var(--ui-stroke-secondary);border-radius:6px}
.ce-linerow{display:flex;gap:8px;align-items:baseline;padding:3px 8px;cursor:pointer;font-size:11.5px;white-space:nowrap;overflow:hidden;min-width:0;border-bottom:1px solid var(--ui-stroke-tertiary)}
.ce-linerow:hover{background:var(--ui-row-hover-background)}
.ce-linerow.is-sel{background:var(--ui-row-active-background);color:var(--ui-text-primary)}
.ce-linerow .ce-lno{color:var(--ui-text-tertiary);width:22px;flex:none;font-variant-numeric:tabular-nums}
.ce-linerow .ce-lat{appearance:none;-webkit-appearance:none;border:0;background:transparent;padding:1px 2px;margin:-1px -2px;font:inherit;text-align:left;color:var(--ui-accent);width:46px;flex:none;font-variant-numeric:tabular-nums;cursor:pointer;line-height:inherit;white-space:nowrap;border-radius:3px}
.ce-linerow .ce-lat:hover{text-decoration:underline;color:var(--ui-text-primary);background:var(--ui-row-hover-background)}
.ce-linerow .ce-lat:focus-visible{outline:1px solid var(--ui-accent);outline-offset:1px}
.ce-linerow .ce-ltxt{flex:1;min-width:0;overflow:hidden;text-overflow:ellipsis}
.ce-linerow .ce-lins-insert{flex:none;align-self:center;appearance:none;-webkit-appearance:none;border:0;background:transparent;color:var(--ui-text-secondary);width:22px;height:22px;padding:0;border-radius:4px;font:inherit;font-size:14px;line-height:20px;display:inline-flex;align-items:center;justify-content:center;cursor:pointer;opacity:.7}
.ce-linerow:hover .ce-lins-insert,.ce-linerow.is-sel .ce-lins-insert,.ce-linerow:focus-within .ce-lins-insert{opacity:1}
.ce-linerow .ce-lins-insert:hover{color:var(--ui-accent);background:var(--ui-row-hover-background)}
.ce-linerow.is-sel .ce-lins-insert{color:var(--ui-accent)}
.ce-linerow .ce-lins-insert:focus-visible{outline:1px solid var(--ui-accent);outline-offset:1px}
.ce-listfoot{flex:none;display:flex;align-items:center;justify-content:flex-end;gap:6px;margin-top:6px;min-width:0}
.ce-listfoot-note{font-size:10px;color:var(--ui-text-quaternary);margin-right:auto;white-space:nowrap}
.ce-addrow{appearance:none;-webkit-appearance:none;border:1px solid var(--ui-stroke-secondary);background:transparent;color:var(--ui-text-secondary);font:inherit;font-size:11px;line-height:1.2;padding:4px 8px;border-radius:5px;cursor:pointer;white-space:nowrap;flex:none}
.ce-addrow:hover:not(:disabled){color:var(--ui-accent);border-color:var(--ui-accent)}
.ce-addrow:disabled{opacity:.45;cursor:default}
.ce-addrow:focus-visible{outline:1px solid var(--ui-accent);outline-offset:1px}
.ce-insrow{display:flex;margin-top:6px}
.ce-insrow>button{flex:1 1 auto}
.ce-hsplit{flex:none;height:8px;cursor:row-resize;position:relative;touch-action:none}
.ce-hsplit::after{content:'';position:absolute;left:50%;top:3px;height:2px;width:44px;margin-left:-22px;border-radius:2px;background:var(--ui-stroke-secondary)}
.ce-hsplit:hover::after{background:var(--ui-accent)}
.ce-timeline{flex:1 1 auto;min-height:0;min-width:0;display:flex;flex-direction:column}
.ce-tlbar{flex:none;display:flex;align-items:center;gap:8px;height:36px;padding:0 12px;border-bottom:1px solid var(--ui-stroke-secondary);overflow:hidden}
.ce-tlbar b{font-size:12px;font-weight:600;white-space:nowrap}
.ce-zoom{width:110px;accent-color:var(--ui-accent)}
.ce-zoombox{color:var(--ui-text-secondary);font-size:11px;min-width:44px;font-variant-numeric:tabular-nums}
.ce-hint{margin-left:auto;color:var(--ui-text-quaternary);font-size:10px;white-space:nowrap;overflow:hidden;text-overflow:ellipsis;min-width:0}
.ce-tlscroll{flex:1 1 auto;min-height:0;overflow-x:auto;overflow-y:auto;position:relative;background:var(--ui-bg-tertiary)}
.ce-tlcontent{position:relative;min-width:100%}
.ce-ruler{position:relative;height:26px;border-bottom:1px solid var(--ui-stroke-secondary)}
.ce-tick{position:absolute;top:0;bottom:0;border-left:1px solid var(--ui-stroke-secondary);padding-left:4px;color:var(--ui-text-tertiary);font-size:10px;line-height:24px;font-variant-numeric:tabular-nums;pointer-events:none}
.ce-tick.is-minor{border-left-color:var(--ui-stroke-tertiary)}
.ce-vtrack{position:relative;height:52px;border-bottom:1px solid var(--ui-stroke-secondary)}
.ce-vband{position:absolute;top:6px;height:40px;border-radius:6px;border:1px solid var(--ui-stroke-secondary);background:color-mix(in srgb,var(--ui-accent) 14%,transparent);color:var(--ui-text-secondary);font-size:11px;line-height:38px;padding:0 10px;overflow:hidden;white-space:nowrap;text-overflow:ellipsis;pointer-events:none}
.ce-lanearea{position:relative;min-height:54px}
.ce-lanebg{position:absolute;left:0;right:0;border-bottom:1px dashed var(--ui-stroke-tertiary);pointer-events:none}
.ce-clip{position:absolute;border-radius:6px;cursor:grab;overflow:hidden;touch-action:none;user-select:none;border:1px solid color-mix(in srgb,var(--ui-accent) 55%,transparent);background:color-mix(in srgb,var(--ui-accent) 22%,transparent);color:var(--ui-text-primary)}
.ce-clip:hover{border-color:var(--ui-accent)}
.ce-clip.is-sel{background:color-mix(in srgb,var(--ui-accent) 55%,transparent);border-color:var(--ui-text-primary)}
.ce-clip.is-playing{box-shadow:inset 0 0 0 1px var(--ui-text-secondary)}
.ce-clip.is-drag{cursor:grabbing;z-index:5}
.ce-wave{position:absolute;inset:0;width:100%;height:100%;opacity:.5;pointer-events:none;display:none}
.ce-clip.has-wave .ce-wave{display:block}
.ce-wave path{fill:var(--ui-text-primary);stroke:none}
.ce-clipbar{position:relative;display:flex;align-items:center;gap:4px;justify-content:center;padding:4px 5px;font-size:10.5px;white-space:nowrap}
.ce-clip.is-wide .ce-clipbar{justify-content:flex-start;background:color-mix(in srgb,var(--ui-bg-tertiary) 80%,transparent)}
.ce-clipno{font-weight:700;font-size:10.5px}
.ce-cliptxt{display:none;overflow:hidden;text-overflow:ellipsis}
.ce-clip.is-wide .ce-cliptxt{display:block}
.ce-playhead{position:absolute;top:0;width:2px;margin-left:-1px;background:var(--ui-red);pointer-events:auto;cursor:ew-resize;touch-action:none;z-index:20}
.ce-playhead::after{content:'';position:absolute;top:0;bottom:0;left:-6px;right:-6px}
.ce-playhead.is-drag{cursor:grabbing}
.ce-log{flex:none;height:34px;overflow:auto;padding:4px 10px;border-top:1px solid var(--ui-stroke-secondary);font-family:var(--font-mono,monospace);font-size:10px;color:var(--ui-text-tertiary);white-space:pre-wrap}
.ce-status{flex:none;display:flex;align-items:center;gap:6px;min-height:22px;padding:2px 12px;border-top:1px solid var(--ui-stroke-secondary);font-size:11px;line-height:16px;color:var(--ui-text-secondary);white-space:nowrap;overflow:hidden}
.ce-status .ce-msg{flex:1 1 auto;min-width:0;overflow:hidden;text-overflow:ellipsis}
.ce-status .ce-err{flex:1 1 auto;min-width:0;overflow:hidden;text-overflow:ellipsis}
.ce-empty{display:flex;flex-direction:column;align-items:center;justify-content:center;gap:8px;height:100%;color:var(--ui-text-secondary);font-size:12px}
.ce-theads{flex:none;width:92px;display:flex;flex-direction:column;border-right:1px solid var(--ui-stroke-secondary);background:var(--ui-bg-tertiary);overflow:hidden;font-size:10.5px;color:var(--ui-text-tertiary)}
.ce-thead{display:flex;padding:0 8px;border-bottom:1px solid var(--ui-stroke-secondary);flex:none;white-space:nowrap;overflow:hidden;text-overflow:ellipsis}
.ce-thead.is-ruler{height:26px}
.ce-thead.is-video{height:52px;align-items:center}
.ce-thead.is-lanes{min-height:54px;align-items:flex-start;padding-top:8px;flex:1 1 auto;border-bottom:0}
.ce-tlbody{flex:1 1 auto;min-height:0;display:flex;min-width:0}
.ce-playhead::before{content:'';position:absolute;top:0;left:-5px;width:0;height:0;border:6px solid transparent;border-top-color:var(--ui-red);border-bottom-width:0;border-top-width:8px}
.ce-ghost{position:absolute;top:0;width:0;border-left:1px dashed var(--ui-accent);pointer-events:none;z-index:16}
.ce-cliptimes{display:none;font-variant-numeric:tabular-nums;font-size:9.5px;color:var(--ui-text-secondary);white-space:nowrap;flex:none}
.ce-clip.is-xtra .ce-cliptimes{display:inline}
.ce-clip.is-xtra .ce-cliptxt{flex:1;min-width:0}
.ce-dragreadout{color:var(--ui-yellow);font-size:11px;font-variant-numeric:tabular-nums;white-space:nowrap}
.ce-tabs{display:flex;gap:4px;flex:none}
.ce-tab{appearance:none;border:1px solid transparent;background:transparent;color:var(--ui-text-secondary);font-size:11.5px;padding:3px 10px;border-radius:5px;cursor:pointer;font-family:inherit}
.ce-tab:hover{background:var(--ui-control-hover-background);color:var(--ui-text-primary)}
.ce-tab.is-on{background:var(--ui-row-active-background);color:var(--ui-text-primary);border-color:var(--ui-stroke-secondary);font-weight:600}
.ce-tabpane{flex:1 1 auto;min-height:0;overflow-y:auto;overflow-x:hidden;display:flex;flex-direction:column;gap:8px;padding-right:2px}
.ce-split:focus-visible{outline:1px solid var(--ui-accent);outline-offset:-1px}
.ce-searchrow{flex:none}
.ce-err{color:var(--ui-red);font-size:11px;white-space:pre-wrap}
.ce-header.is-narrow{height:auto;min-height:40px;flex-wrap:wrap;padding:6px 10px;row-gap:4px;white-space:normal}
.ce-header.is-narrow .ce-title{display:none}
.ce-header.is-narrow .ce-sel{width:132px;flex:1 1 104px;min-width:92px}
.ce-header.is-narrow .ce-path{width:132px;flex:1 1 110px}
.ce-header.is-narrow .ce-grow{display:none}
.ce-header.is-narrow .ce-tag{font-size:10px;padding:0 6px}
.ce-header.is-narrow>button{flex:0 0 auto}
.ce-work.is-narrow>.ce-top{flex:none;height:auto;min-height:288px;flex-direction:column}
.ce-work.is-narrow>.ce-top>.ce-vsplit{width:auto;height:8px;flex:none;cursor:row-resize}
.ce-work.is-narrow>.ce-top>.ce-vsplit::after{left:50%;top:3px;width:44px;height:2px;margin:0 0 0 -22px}
.ce-work.is-narrow>.ce-top>.ce-inspector{width:auto!important;flex:none;border-left:0;border-top:1px solid var(--ui-stroke-secondary)}
.ce-work.is-narrow>.ce-timeline{flex:1 1 auto;min-height:180px}
.ce-work.is-narrow>.ce-timeline .ce-tlbar .ce-hint{display:none}
.ce-work.is-narrow>.ce-top .ce-preview-pane{min-height:130px}
.ce-root.is-ultra .ce-work.is-narrow>.ce-top{min-height:200px;flex:none}
.ce-root.is-ultra .ce-work.is-narrow>.ce-timeline{min-height:180px;flex:1 1 44%}
.ce-header.is-ultra{padding:4px 8px;gap:4px 6px}
.ce-header.is-ultra .ce-path{display:none}
.ce-header.is-ultra .ce-sel{flex:1 1 calc(50% - 3px);width:auto;min-width:0}
.ce-header.is-ultra button{font-size:11px;padding-left:6px;padding-right:6px}
.ce-header.is-ultra .ce-checkrow span{display:none}
.ce-header.is-ultra .ce-tag{font-size:9.5px;padding:0 5px}
.ce-root.is-ultra .ce-stage{padding:0}
.ce-root.is-ultra .ce-transport{gap:6px;padding:0 8px;overflow:hidden}
.ce-root.is-ultra .ce-time{min-width:0;flex:1 1 auto;overflow:hidden;text-overflow:ellipsis;white-space:nowrap}
.ce-root.is-ultra .ce-transport .ce-checkrow span{display:none}
.ce-root.is-ultra .ce-fields .ce-grid3{grid-template-columns:repeat(2,minmax(0,1fr))}
.ce-root.is-ultra .ce-audiobox .ce-grid2{grid-template-columns:minmax(0,1fr)}
.ce-root.is-ultra .ce-actions{flex-wrap:wrap}
.ce-root.is-ultra .ce-actions>button{flex:1 1 40%}
.ce-root.is-ultra .ce-fields input,.ce-root.is-ultra .ce-fields textarea{width:100%;min-width:0}
.ce-root.is-ultra .ce-inspector{padding:8px}
.ce-root.is-ultra .ce-colorfield input[type=text]{min-width:0;flex:1 1 auto}
.ce-root.is-ultra .ce-tab{padding:3px 7px}
.ce-root.is-ultra .ce-tlbar{gap:6px;padding:0 8px}
.ce-root.is-ultra .ce-zoom{width:70px}
.ce-statusbar{display:inline-flex;align-items:center;gap:5px;height:18px;padding:0 6px;border:0;border-radius:4px;background:transparent;color:var(--ui-text-secondary);font-family:inherit;font-size:11px;line-height:1;cursor:pointer;white-space:nowrap}
.ce-statusbar:hover{background:var(--ui-control-hover-background);color:var(--ui-text-primary)}
.ce-statusbar.is-on{color:var(--ui-text-primary)}
.ce-statusdot{width:6px;height:6px;border-radius:50%;background:var(--ui-text-quaternary);flex:none}
.ce-statusbar.is-on .ce-statusdot{background:var(--ui-green)}
.ce-extbar{display:flex;align-items:center;gap:8px;flex-wrap:wrap;flex:none;padding:6px 12px;border-bottom:1px solid var(--ui-stroke-secondary);background:var(--ui-row-active-background);color:var(--ui-text-primary);font-size:11.5px}
.ce-extmsg{flex:1 1 180px;min-width:0}
.ce-rev{font-variant-numeric:tabular-nums}
.ce-clip.is-locked{outline:1px dashed var(--ui-yellow);outline-offset:-2px}
.ce-linerow.is-locked .ce-ltxt{color:var(--ui-text-secondary)}
.ce-lockrow{display:flex;align-items:center;gap:6px;font-size:11.5px;color:var(--ui-text-secondary)}
.ce-histrow{display:flex;flex-direction:column;gap:2px;padding:6px 8px;border:1px solid var(--ui-stroke-secondary);border-radius:6px;margin-bottom:6px;font-size:11.5px}
.ce-histhead{display:flex;align-items:center;gap:6px;flex-wrap:wrap;color:var(--ui-text-secondary)}
.ce-histby{font-weight:600;color:var(--ui-text-primary)}
.ce-histchg{color:var(--ui-text-secondary);word-break:break-all}
/* ---- ヘッダー: 台本・元動画・作業先（ラベル付きフィールド） ---- */
.ce-header .ce-title{flex:0 0 auto;padding-top:4px}
.ce-fields{display:flex;flex-direction:column;gap:8px;flex:1 1 360px;min-width:0;max-width:100%}
.ce-root:not(.is-ultra) .ce-fields{flex-direction:row;flex-wrap:wrap;align-items:flex-start;gap:8px 12px}
.ce-field{display:flex;flex-direction:column;gap:4px;min-width:0;max-width:100%}
.ce-root:not(.is-ultra) .ce-field-script{flex:0 1 240px;min-width:120px}
.ce-root:not(.is-ultra) .ce-field-video{flex:1 1 220px;min-width:150px}
.ce-root:not(.is-ultra) .ce-field-pdir{flex:0 1 200px;min-width:96px}
.ce-root.is-ultra .ce-field{width:100%}
.ce-lbl{font-size:12px;color:var(--ui-text-secondary);line-height:1.2}
.ce-field-script .ce-sel{width:100%;min-width:0}
.ce-root.is-ultra .ce-field-script .ce-sel{width:100%;flex:1 1 auto}
.ce-sel-sep{height:1px;margin:4px 0;background:var(--ce-line)}
.ce-vbtn{display:flex;align-items:center;gap:8px;min-width:0;max-width:100%;width:100%;height:28px;padding:0 8px;border:1px solid var(--ce-line);border-radius:6px;background:var(--ce-surface);color:var(--foreground);font-size:13px;text-align:left;cursor:pointer}
.ce-vbtn:hover{border-color:var(--ui-accent)}
.ce-vbtn:focus-visible,.ce-pdir-toggle:focus-visible,.ce-vrow:focus-visible{outline:2px solid var(--ui-accent);outline-offset:1px}
.ce-vbtn.is-warn{border-color:var(--ui-yellow)}
.ce-vbtn.is-empty .ce-vname{color:var(--ui-text-secondary)}
.ce-vname{flex:1 1 auto;min-width:0;overflow:hidden;text-overflow:ellipsis;white-space:nowrap;font-size:13px}
.ce-vchange{flex:0 0 auto;font-size:12px;color:var(--ui-accent)}
.ce-vnote{font-size:12px;color:var(--ui-text-secondary);line-height:1.25;max-width:100%;overflow:hidden;text-overflow:ellipsis}
.ce-vnote.is-warn{color:var(--ui-yellow)}
.ce-pdir-toggle{border:none;background:transparent;padding:4px 0;cursor:pointer;text-align:left;font:inherit;font-size:12px;color:var(--ui-text-secondary)}
.ce-pdir-box{display:flex;flex-direction:column;gap:4px;min-width:0;max-width:100%}
.ce-pdirfull{font-size:11px;color:var(--ui-text-secondary);word-break:break-all;line-height:1.3}
.ce-pdir-why{font-size:12px;color:var(--ui-yellow);line-height:1.3}
.ce-header.is-ultra .ce-pdirfull{display:none}
/* ---- 動画ピッカー ---- */
.ce-picker-overlay{position:absolute;inset:0;z-index:45;display:flex;flex-direction:column;background:var(--ce-surface);overflow:hidden}
.ce-picker{display:flex;flex-direction:column;gap:8px;min-height:0;min-width:0;width:100%;height:100%;padding:8px;color:var(--foreground,var(--ui-text-primary));font-size:13px;overflow:hidden;flex:1 1 auto;background:var(--ce-surface)}
.ce-picker.is-inline{height:100%}
.ce-picker.is-dialog{height:auto;min-height:0;flex:1 1 auto;padding:8px 12px 12px}
/* ホスト DialogContent: 外側 shell に className、内側 body に bodyClassName が付く。
   既定の body は grid + overflow-y:auto + padding なので、flex 縦積み・高さ確保・padding 0 に上書きする。 */
.ce-picker-dialog{width:min(960px,calc(100vw - 32px))!important;max-width:960px!important;height:min(600px,84vh)!important;max-height:85vh;padding:0!important;gap:0!important;background:var(--ce-surface)!important;color:var(--foreground,var(--ui-text-primary))!important;overflow:hidden}
.ce-picker-dialog-body{display:flex!important;flex-direction:column!important;flex:1 1 auto!important;gap:0!important;padding:0!important;overflow:hidden!important;min-height:0!important;min-width:0!important;border-radius:inherit;background:var(--ce-surface)}
.ce-picker-dialog-head{flex:none;padding:12px 40px 0 16px;text-align:left;min-width:0}
.ce-picker-dialog-head h2,.ce-picker-dialog-head p,.ce-picker-dialog-head .stub-dialog-title,.ce-picker-dialog-head .stub-dialog-desc{margin:0}
.ce-picker-dialog-head .stub-dialog-desc{font-size:12px;color:var(--ui-text-secondary);line-height:1.4;margin-top:4px}
.ce-picker-overlay-dim{background:color-mix(in srgb, black 58%, transparent)!important}
.ce-vsearch{display:flex;flex-wrap:wrap;align-items:center;gap:8px;flex:none;min-width:0}
.ce-vsearchfield{flex:1 1 160px;min-width:0;opacity:1!important;min-height:30px;border:1px solid var(--ce-line)!important;border-radius:6px!important;background:var(--ce-surface)!important;padding:0 8px!important;color:var(--foreground,var(--ui-text-primary))}
.ce-picker .ce-vsearchfield input{width:100%;min-width:0;flex:1 1 auto;border:0;background:transparent;color:inherit;font-size:13px;outline:none;min-height:28px}
.ce-vhint{flex:1 0 100%;font-size:11px;line-height:1.3;color:var(--ui-text-secondary)}
.ce-vtabs{display:flex;gap:4px;flex:none;flex-wrap:wrap}
.ce-vinline-prev{flex:none;min-height:0;width:100%}
.ce-picker.is-inline .ce-vprev{flex:none;width:100%}
.ce-picker.is-inline .ce-vstage{height:150px;width:100%;flex:none;aspect-ratio:16/9;max-height:36vh}
.ce-picker.is-inline .ce-vlist{flex:1 1 0%;height:auto;min-height:100px}
.ce-pksplit{display:flex;gap:12px;min-height:0;min-width:0;flex:1 1 auto;align-items:stretch}
.ce-vleft{display:flex;flex-direction:column;flex:1 1 46%;min-width:0;min-height:0}
.ce-picker.is-dialog .ce-vleft .ce-vlist{flex:1 1 0%;height:auto;min-height:120px;min-width:0;border:1px solid var(--ce-line);border-radius:6px;background:var(--ce-surface)}
.ce-vright{display:flex;flex-direction:column;flex:1 1 54%;min-width:0;min-height:0}
.ce-vlist{min-height:0;min-width:0;overflow:hidden;display:flex;flex-direction:column}
.ce-vlistwrap{height:100%;min-height:0;min-width:0;overflow-y:auto;overflow-x:hidden;flex:1 1 auto}
.ce-vlistbox{display:flex;flex-direction:column;min-width:0}
.ce-vrow{display:flex;align-items:center;gap:8px;height:60px;padding:8px;border-radius:6px;cursor:pointer;min-width:0;max-width:100%;border:1px solid transparent;color:var(--foreground,var(--ui-text-primary));background:transparent}
.ce-vrow:hover{background:color-mix(in srgb, var(--ui-accent) 7%, var(--ce-surface))}
.ce-vrow.is-selected{background:color-mix(in srgb, var(--ui-accent) 16%, var(--ce-surface));border-color:var(--ui-accent)}
.ce-vrow.is-focused{box-shadow:inset 0 0 0 1px var(--ui-accent)}
.ce-vthumb{flex:0 0 auto;border-radius:4px;object-fit:cover;background:var(--ce-line);display:flex;align-items:center;justify-content:center;color:var(--ui-text-secondary)}
.ce-vthumb.is-empty{opacity:.35}
.ce-vbody{flex:1 1 auto;min-width:0;display:flex;flex-direction:column;gap:2px}
.ce-vname{font-size:13px;color:var(--foreground,var(--ui-text-primary));line-height:1.25;display:-webkit-box;-webkit-line-clamp:2;-webkit-box-orient:vertical;overflow:hidden;word-break:break-all}
.ce-vmeta{font-size:12px;color:var(--ui-text-secondary);white-space:nowrap;overflow:hidden;text-overflow:ellipsis}
.ce-vcheck{flex:0 0 auto;color:var(--ui-accent)}
.ce-vprev{display:flex;flex-direction:column;gap:8px;min-width:0;min-height:0}
.ce-picker.is-dialog .ce-vprev{flex:1 1 auto;min-height:0;height:100%}
.ce-vprev.is-empty{flex:1 1 auto;min-height:160px;align-items:center;justify-content:center;color:var(--ui-text-secondary);font-size:12px;border:1px dashed var(--ce-line);border-radius:8px;padding:12px;text-align:center;background:var(--ce-surface)}
.ce-vstage{position:relative;display:flex;align-items:center;justify-content:center;background:var(--ce-line);border-radius:6px;overflow:hidden;min-height:0;flex:1 1 auto;min-width:0}
.ce-picker.is-dialog .ce-vstage{flex:1 1 auto;min-height:160px;height:auto;width:100%}
.ce-vstage video{display:block;width:100%;height:100%;min-height:0;max-height:100%;object-fit:contain;background:var(--ce-line)}
.ce-vpreverr{position:absolute;left:8px;right:8px;bottom:8px;padding:6px 8px;border-radius:6px;background:var(--ce-surface);color:var(--ui-yellow);font-size:12px;text-align:center}
.ce-vprevctl{display:flex;flex-wrap:wrap;align-items:center;gap:8px;flex:none;min-width:0}
.ce-vrange{flex:1 1 100px;min-width:60px}
.ce-vtime{font-size:12px;color:var(--ui-text-secondary);font-variant-numeric:tabular-nums}
.ce-vprevinfo{font-size:12px;color:var(--ui-text-secondary);overflow:hidden;text-overflow:ellipsis;white-space:nowrap}
.ce-vnotice{display:flex;flex-direction:column;align-items:center;justify-content:center;gap:8px;padding:16px;min-height:120px;width:100%;color:var(--ui-text-secondary);font-size:13px;text-align:center;flex:1 1 auto}
.ce-vfoot{display:flex;align-items:center;gap:8px;flex:none;min-width:0;padding-top:6px;border-top:1px solid var(--ce-line)}
.ce-vpickinfo{font-size:12px;color:var(--ui-text-secondary);overflow:hidden;text-overflow:ellipsis;white-space:nowrap;min-width:0;flex:0 1 auto}
/* Dialog ポータル内でも Button が素のテキストにならないよう、ピッカー内のボタンは自前で色を担保する */
.ce-picker button{flex:0 0 auto;background:var(--ce-surface);color:var(--foreground,var(--ui-text-primary));border:1px solid var(--ce-line);border-radius:6px;min-height:26px;padding:3px 9px;font-size:12px;line-height:1.2;white-space:nowrap;cursor:pointer}
.ce-picker button:hover{border-color:var(--ui-accent)}
.ce-picker button:disabled{opacity:.5;cursor:default}
.ce-vfoot button:last-child{background:var(--ui-accent);color:var(--dt-primary-foreground,var(--ui-bg-editor));border-color:var(--ui-accent)}

/* ---- 音声（TTS）設定ビュー ---- */
.ce-voicechip{max-width:100%;min-width:0;flex:0 1 auto;overflow:hidden;text-overflow:ellipsis;white-space:nowrap;font-size:12px}
.ce-root.is-ultra .ce-voicechip{max-width:100%}
.ce-tts-overlay{position:absolute;inset:0;z-index:44;display:flex;min-height:0;min-width:0;overflow:hidden;--ce-surface:var(--ui-chat-bubble-opaque-background,var(--dt-card,var(--background)));--ce-line:var(--dt-border,var(--ui-stroke-secondary));background:var(--ce-surface)!important;color:var(--foreground,var(--ui-text-primary))}
.ce-tts{display:flex;flex-direction:column;flex:1 1 auto;min-width:0;min-height:0;color:var(--foreground,var(--ui-text-primary));font-size:13px;background:var(--ce-surface)!important}
.ce-tts-head{display:flex;align-items:center;flex-wrap:wrap;gap:8px;padding:8px 12px;border-bottom:1px solid var(--ce-line);flex:none;min-width:0}
.ce-tts-title{font-size:14px}
.ce-tts-muted{font-size:12px;color:var(--ui-text-secondary);min-width:0;overflow:hidden;text-overflow:ellipsis}
.ce-tts-body{flex:1 1 auto;overflow-y:auto;overflow-x:hidden;padding:12px;display:flex;flex-direction:column;gap:12px;min-width:0;min-height:0}
.ce-tts-section{display:flex;flex-direction:column;gap:8px;min-width:0;padding:12px;border:1px solid var(--ce-line);border-radius:8px;background:var(--ce-surface)}
.ce-tts-subhead{font-size:13px;font-weight:600;color:var(--foreground);line-height:1.3}
.ce-tts-divider{height:1px;background:var(--ce-line);flex:none}
.ce-tts-note{font-size:12px;color:var(--ui-text-secondary);line-height:1.45;padding:8px;border:1px dashed var(--ce-line);border-radius:6px;word-break:break-word;display:flex;flex-direction:column;gap:8px;align-items:flex-start}
.ce-tts-note.is-warn{color:var(--ui-yellow);border-color:var(--ui-yellow)}
.ce-tts-hint{font-size:12px;color:var(--ui-text-secondary);line-height:1.4;word-break:break-word}
.ce-tts-hint.is-warn{color:var(--ui-yellow)}
.ce-tts-form{display:flex;flex-direction:column;gap:8px;min-width:0;max-width:100%}
.ce-tts-field{display:flex;flex-direction:column;gap:4px;min-width:0;max-width:100%}
.ce-tts-row{display:flex;flex-wrap:wrap;gap:8px 12px;min-width:0;align-items:flex-start}
.ce-tts-row > .ce-tts-field{flex:1 1 160px;min-width:0}
.ce-tts-field-speed{flex:0 1 120px}
.ce-tts-input,.ce-tts .stub-input,.ce-tts-sel{width:100%;min-width:0;max-width:100%;box-sizing:border-box;min-height:30px;padding:4px 8px;border:1px solid var(--ce-line)!important;border-radius:6px!important;background:var(--ce-surface)!important;color:var(--foreground,var(--ui-text-primary))!important}
.ce-tts-input::placeholder,.ce-tts .stub-input::placeholder{color:var(--ui-text-secondary);opacity:.85}
/* TTS ビュー内もポータル外だが、ホスト Button の variant に頼らず可視色を担保する */
.ce-tts button{flex:0 0 auto;background:var(--ce-surface);color:var(--foreground,var(--ui-text-primary));border:1px solid var(--ce-line);border-radius:6px;min-height:26px;padding:3px 10px;font-size:12px;line-height:1.25;white-space:normal;cursor:pointer;max-width:100%}
.ce-tts button:hover{border-color:var(--ui-accent)}
.ce-tts button:disabled{opacity:.5;cursor:default}
.ce-tts .ce-tts-primary{background:var(--ui-accent)!important;color:var(--dt-primary-foreground,var(--ui-bg-editor))!important;border-color:var(--ui-accent)!important}

.ce-tts-actions{display:flex;align-items:center;flex-wrap:wrap;gap:8px;min-width:0}
.ce-tts-status{font-size:12px;color:var(--ui-text-secondary);line-height:1.4;overflow-wrap:anywhere;word-break:break-word;min-width:0;max-width:100%}
.ce-tts-status.is-warn{color:var(--ui-yellow)}
.ce-tts-status.is-ok{color:var(--ui-accent)}
.ce-tts-status.is-pending{color:var(--ui-yellow)}
.ce-tts-status.is-error{color:var(--ui-red,var(--ui-yellow))}
.ce-tts-status.is-idle{color:var(--ui-text-secondary)}
.ce-tts-playing{font-size:12px;color:var(--ui-accent)}
.ce-tts-grid{display:flex;flex-direction:column;gap:12px;min-width:0;max-width:100%}
.ce-tts-grid.is-wide{display:grid;grid-template-columns:240px minmax(0,1fr);gap:12px;align-items:start}
.ce-tts-listpane{display:flex;flex-direction:column;gap:8px;min-width:0}
.ce-tts-detailpane{display:flex;flex-direction:column;gap:8px;min-width:0;padding:8px;border:1px solid var(--ce-line);border-radius:8px;background:var(--ce-surface)}
.ce-tts-detail-head{display:flex;align-items:center;gap:8px;flex-wrap:wrap;min-width:0}
.ce-tts-badge{font-size:11px;color:var(--ui-text-secondary);border:1px solid var(--ce-line);border-radius:999px;padding:1px 8px}
.ce-tts-badge.is-off{color:var(--ui-yellow)}
.ce-tts-list{display:flex;flex-direction:column;gap:4px;min-width:0}
.ce-tts-item{display:flex!important;flex-direction:column;align-items:flex-start;justify-content:flex-start;height:auto!important;min-height:36px;text-align:left;padding:6px 8px!important;gap:2px;min-width:0;max-width:100%;white-space:normal}
.ce-tts-item.is-selected{border:1px solid var(--ui-accent);background:color-mix(in srgb, var(--ui-accent) 16%, var(--ce-surface))!important}
.ce-tts-item.is-off{opacity:.6}
.ce-tts-item-top{display:flex;align-items:center;gap:4px;min-width:0;max-width:100%}
.ce-tts-item-name{font-size:13px;overflow-wrap:anywhere;word-break:break-word;white-space:normal;min-width:0;flex:1 1 auto;line-height:1.25}
.ce-tts-kind{flex:none;font-size:10px;line-height:1.4;padding:0 5px;border:1px solid var(--ce-line);border-radius:999px;color:var(--ui-text-secondary)}
.ce-tts-item-status{display:flex;align-items:center;gap:4px;font-size:11px;color:var(--ui-text-secondary);min-width:0;max-width:100%;flex-wrap:wrap}
.ce-tts-check{color:var(--ui-accent);flex:none}
.ce-tts-dot{width:7px;height:7px;border-radius:50%;flex:none;display:inline-block;background:var(--ui-text-secondary)}
.ce-tts-dot.is-ok{background:var(--ui-accent)}
.ce-tts-dot.is-warn{background:var(--ui-yellow)}
.ce-tts-dot.is-neutral{background:transparent;border:1px solid var(--ui-text-secondary);box-sizing:border-box}
.ce-tts-dot.is-off{background:var(--ui-text-secondary);opacity:.5}
.ce-tts-add{align-self:flex-start}
.ce-tts-templates{display:flex;flex-direction:column;gap:4px;align-items:flex-start;min-width:0}
.ce-tts-template{height:auto!important;white-space:normal;text-align:left;justify-content:flex-start}
.ce-tts-switchrow{display:flex;align-items:center;gap:8px;font-size:13px;min-width:0}
.ce-tts-next{align-self:flex-start}
.ce-tts-stepbar{display:flex;min-width:0}
.ce-tts-confirm{display:flex;flex-direction:column;gap:8px;padding:10px;border:1px solid var(--ui-yellow);border-radius:6px;background:var(--ce-surface);font-size:12px;min-width:0}
.ce-tts-confirm-title{font-weight:600;font-size:13px;color:var(--foreground,var(--ui-text-primary))}
.ce-tts-note.is-onboarding{font-size:13px;padding:10px;border-style:solid;color:var(--foreground,var(--ui-text-primary))}
.ce-tts-sample-note{margin-top:2px}
.ce-tts-checkrow{cursor:pointer;font-size:12px;min-height:28px}
.ce-tts-more{border:1px solid var(--ce-line);border-radius:6px;padding:8px;min-width:0}
.ce-tts-more > summary{cursor:pointer;font-size:12px;font-weight:600;color:var(--foreground,var(--ui-text-primary));min-height:24px;line-height:1.4}
.ce-tts-more[open] > summary{margin-bottom:8px}
.ce-tts-more .ce-tts-note{margin-bottom:8px}
.ce-tts-life-status{font-weight:600}
.ce-tts-hint{overflow-wrap:anywhere;word-break:break-word;min-width:0;max-width:100%}
.ce-tts-note{overflow-wrap:anywhere;word-break:break-word;min-width:0}
.ce-tts-muted{overflow-wrap:anywhere}
.ce-tts-input{overflow-wrap:anywhere}
/* パネル実効幅（ResizeObserver による is-compact。300px パネル等）で縦積みにする。ウィンドウ幅の @media は使わない */
.ce-tts.is-compact .ce-tts-body{padding:8px;gap:8px}
.ce-tts.is-compact .ce-tts-section{padding:8px}
.ce-tts.is-compact .ce-tts-head{padding:8px}
.ce-tts.is-compact .ce-tts-row{flex-direction:column;flex-wrap:nowrap;align-items:stretch;gap:8px}
.ce-tts.is-compact .ce-tts-row > .ce-tts-field,
.ce-tts.is-compact .ce-tts-field-speed{flex:0 0 auto;width:100%;max-width:100%}
.ce-tts.is-compact .ce-tts-actions{flex-direction:column;align-items:stretch;flex-wrap:nowrap;gap:8px}
.ce-tts.is-compact .ce-tts-actions > .ce-grow{display:none}
.ce-tts.is-compact .ce-tts-actions > button,
.ce-tts.is-compact .ce-tts-templates > button,
.ce-tts.is-compact .ce-tts-add,
.ce-tts.is-compact .ce-tts-next{width:100%;align-self:stretch;white-space:normal}
.ce-tts.is-compact .ce-tts-item{width:100%}
.ce-tts.is-compact .ce-tts-detailpane{padding:8px}
.ce-tts.is-compact .ce-tts-listpane{width:100%}


`

/* ------------------------------------------------------------------ 純粋関数
 * DOM も SDK も触らないので node から単体テストできる（__internals で公開）。 */

/* ---------- 主要データ型（台本・音声・TTS・自動生成の API 契約） ---------- */

export interface CutlineAudioBgm {
  path: string | null
  volume: number
  loop: boolean
  fade_in: number
  fade_out: number
}

export interface CutlineAudio {
  voice_db: number
  game_volume: number
  ducking: boolean
  bgm: CutlineAudioBgm
}

export interface CutlineVideo {
  path?: string
  url?: string
  width?: number
  height?: number
  duration?: number
}

/** 台本 1 行（/api/project の script.lines[i] と共有ドキュメントの行）。 */
export interface CutlineLine {
  id?: string
  at?: number
  text?: string
  dur?: number
  locked?: boolean
  pos?: { x: number; y: number }
  size?: number
  color?: string
  origin?: string
  audio_state?: string
}

/** 台本 meta.tts（TTS プロバイダ・声設定）。 */
export interface CutlineTts {
  providerId?: string
  model?: string
  voice_mode?: string
  voice?: string
  voice_caption?: string
  style_caption?: string
  instruct?: string
  ref_wav?: string
  speed?: number
}

/** /api/synth_status と /api/project.synth の進捗概要。 */
export interface CutlineSynthStatus {
  running?: boolean
  queued?: number
  done?: number
  total?: number
  currentIndex?: number | null
  errors?: Record<string, string>
  startedAt?: number | null
  finishedAt?: number | null
  providerId?: string
}

export interface CutlineMeta {
  audio?: CutlineAudio
  tts?: CutlineTts
  [key: string]: unknown
}

/** 共有ドキュメント（desktop UI とエディタ API の間で受け渡す正本）。 */
export interface CutlineDoc {
  schema?: number
  meta: CutlineMeta
  lines: CutlineLine[]
  video?: CutlineVideo
  peaks?: number[][]
  project_dir?: string
  script_path?: string
  renderStale?: boolean
}

function round3(v) {
  return Math.round(v * 1000) / 1000
}

function clamp(v, lo, hi) {
  return Math.min(hi, Math.max(lo, v))
}

function clampSplit(value, min, max) {
  return Math.min(Math.max(min, max), Math.max(min, Math.min(max, value)))
}

function secondsToPx(seconds, pxPerSec) {
  return seconds * pxPerSec
}

function pxToSeconds(px, pxPerSec) {
  if (!(pxPerSec > 0)) return 0
  return px / pxPerSec
}

function snapTo(seconds, step) {
  const s = step > 0 ? step : SNAP
  return round3(Math.round(seconds / s) * s)
}

function clipWidthPx(durationSec, pxPerSec, minPx) {
  const minWidth = minPx === undefined ? MIN_CLIP_PX : minPx
  return Math.max(minWidth, (durationSec || 0) * pxPerSec)
}

function timelineDuration(videoDuration, clips) {
  let end = Math.max(0, videoDuration || 0)
  for (let i = 0; i < (clips || []).length; i++) {
    const c = clips[i]
    end = Math.max(end, (c.at || 0) + (c.dur || 0))
  }
  return end > 0 ? end : 1
}

function fitPxPerSec(totalSec, viewportPx, padPx) {
  const pad = padPx === undefined ? 24 : padPx
  return Math.max(0.001, (viewportPx - pad) / Math.max(0.001, totalSec))
}

function zoomPxPerSec(basePxPerSec, zoom) {
  return basePxPerSec * clamp(zoom, 1, ZOOM_MAX)
}

function zoomFromSlider(v) {
  return Math.pow(ZOOM_MAX, clamp(Number(v) || 0, 0, 100) / 100)
}

function sliderFromZoom(z) {
  return 100 * Math.log(clamp(z, 1, ZOOM_MAX)) / Math.log(ZOOM_MAX)
}

function zoomAround(scrollLeft, cursorX, oldPxPerSec, newPxPerSec) {
  const t = pxToSeconds(scrollLeft + cursorX, oldPxPerSec)
  return Math.max(0, secondsToPx(t, newPxPerSec) - cursorX)
}

function tickStep(pxPerSec, minLabelPx) {
  const minPx = minLabelPx === undefined ? 72 : minLabelPx
  const steps = [0.05, 0.1, 0.25, 0.5, 1, 2, 5, 10, 15, 30, 60, 120, 300, 600, 900, 1800, 3600]
  for (let i = 0; i < steps.length; i++) {
    if (steps[i] * pxPerSec >= minPx) return steps[i]
  }
  return steps[steps.length - 1]
}

function ticks(totalSec, pxPerSec, minLabelPx) {
  const step = tickStep(pxPerSec, minLabelPx)
  const out = []
  for (let t = 0; t <= totalSec + 1e-9; t += step) out.push(round3(t))
  return out
}

/** クリップを重ならないレーンへ詰める。clips は [{at, dur}]。 */
function layoutClips(clips, pxPerSec, minPx?) {
  const order = (clips || [])
    .map((c, i) => ({ i, at: c.at || 0, dur: c.dur || 0 }))
    .sort((a, b) => a.at - b.at || a.i - b.i)
  const laneEnds = []
  const items = []
  for (let k = 0; k < order.length; k++) {
    const c = order[k]
    let lane = -1
    for (let j = 0; j < laneEnds.length; j++) {
      if (laneEnds[j] <= c.at + 1e-6) {
        lane = j
        break
      }
    }
    if (lane < 0) {
      lane = laneEnds.length
      laneEnds.push(0)
    }
    laneEnds[lane] = c.at + c.dur
    items.push({
      index: c.i,
      lane,
      left: secondsToPx(c.at, pxPerSec),
      width: clipWidthPx(c.dur, pxPerSec, minPx),
    })
  }
  return { items, laneCount: Math.max(1, laneEnds.length) }
}

function moveClipStart(startAt, pointerDeltaPx, pxPerSec, snap?) {
  const raw = startAt + pxToSeconds(pointerDeltaPx, pxPerSec)
  return Math.max(0, snapTo(Math.max(0, raw), snap === undefined ? SNAP : snap))
}

function nudgeSeconds(at, delta, snap?) {
  return Math.max(0, snapTo(at + delta, snap === undefined ? SNAP : snap))
}

function seekSeconds(pxInContent, pxPerSec, maxSeconds) {
  let t = pxToSeconds(pxInContent, pxPerSec)
  if (t < 0) t = 0
  if (maxSeconds !== undefined && maxSeconds !== null) t = Math.min(maxSeconds, t)
  return round3(t)
}

function isActiveAt(clip, t) {
  const at = clip.at || 0
  const dur = clip.dur || 0
  return t >= at && t <= at + dur
}

function activeIndexAt(clips, t) {
  for (let i = 0; i < (clips || []).length; i++) {
    if (isActiveAt(clips[i], t)) return i
  }
  return -1
}

/** 同期再生用の行尺: /api/project の durations（実測 wav 優先）→ 行.dur → 文字数フォールバック。 */
function lineSyncDuration(line: CutlineLine | null | undefined, index: number, durations?: number[] | null): number {
  const fromProject = Number(Array.isArray(durations) ? durations[index] : NaN)
  if (Number.isFinite(fromProject) && fromProject > 0) return fromProject
  const fromLine = Number(line && line.dur)
  if (Number.isFinite(fromLine) && fromLine > 0) return fromLine
  const text = String((line && line.text) || '')
  const chars = Array.from(text).length
  return Math.max(0.8, chars * 0.347)
}

/* 新規行の挿入位置（現在行の終わり〜次の行の at の中点／余白なしは直前へ clamp／最終行の後ろは +1.0s）。
   0.1s 丸め、動画長で clamp。lines が空なら at=0。 */
function insertAfterAt(lines: CutlineLine[] | null | undefined, index: number | null | undefined, durations?: number[] | null, videoDuration?: number | null): number {
  const list = Array.isArray(lines) ? lines : []
  if (!list.length) return 0
  const round1 = (v) => Math.round((Number(v) || 0) * 10) / 10
  let idx = Number(index)
  if (!Number.isFinite(idx)) idx = list.length - 1
  idx = Math.max(0, Math.min(list.length - 1, Math.floor(idx)))
  const row = list[idx] || {}
  const rowAt = Number(row.at) || 0
  const dur = Number(lineSyncDuration(row, idx, Array.isArray(durations) ? durations : [])) || 0
  const next = list[idx + 1] || null
  let at
  if (next) {
    const nextAt = Number(next.at) || 0
    const end = rowAt + dur
    const mid = (end + nextAt) / 2
    if (nextAt - end >= 0.6) {
      at = mid
    } else {
      const lo = rowAt + 0.1
      const hi = Math.max(lo, nextAt - 0.1)
      at = Math.min(hi, Math.max(lo, mid))
    }
  } else {
    at = rowAt + dur + 1.0
  }
  at = round1(at)
  const maxDur = Number(videoDuration)
  if (Number.isFinite(maxDur) && maxDur > 0) at = Math.min(maxDur, at)
  return Math.max(0, round1(at))
}

function nextLineId(lines: CutlineLine[] | null | undefined): string {
  const used = new Set((Array.isArray(lines) ? lines : []).map((l) => String((l && l.id) || '')))
  let n = 1
  used.forEach((id) => {
    const m = /^L(\d+)$/.exec(id)
    if (m) n = Math.max(n, Number(m[1]) + 1)
  })
  let id = 'L' + String(n).padStart(4, '0')
  while (used.has(id)) {
    n += 1
    id = 'L' + String(n).padStart(4, '0')
  }
  return id
}

function sortInsertedLines(lines: CutlineLine[] | null | undefined, added: CutlineLine | CutlineLine[]): CutlineLine[] {
  return (Array.isArray(lines) ? lines : [])
    .concat(Array.isArray(added) ? added : [added])
    .map((line, i) => ({ line, i }))
    .sort((a, b) => {
      const da = Number(a.line && a.line.at) || 0
      const db = Number(b.line && b.line.at) || 0
      if (da !== db) return da - db
      const ia = String((a.line && a.line.id) || '')
      const ib = String((b.line && b.line.id) || '')
      return ia.localeCompare(ib) || a.i - b.i
    })
    .map((x) => x.line)
}

/** t が行 i の区間 [at, at+dur) に入る最初の行 index。無ければ -1。 */
function lineSyncIndexAt(lines: CutlineLine[] | null | undefined, durations: number[] | null | undefined, t: number): number {
  const list = lines || []
  const time = Number(t) || 0
  for (let i = 0; i < list.length; i++) {
    const line = list[i] || {}
    const at = Number(line.at) || 0
    const dur = lineSyncDuration(line, i, durations)
    if (time >= at && time < at + dur) return i
  }
  return -1
}

/** 実ブラウザの paused と、テスト用 media スタブの dataset.paused の両方を扱う。 */
function mediaIsPaused(el) {
  if (!el) return true
  const ds = el.dataset || {}
  if (ds.paused === '0') return false
  if (ds.paused === '1') return true
  return Boolean(el.paused)
}

/** 実ブラウザの ended と、テスト用 media スタブの dataset.ended の両方を扱う。 */
function mediaIsEnded(el) {
  if (!el) return true
  const ds = el.dataset || {}
  if (ds.ended === '1') return true
  return Boolean(el.ended)
}

function formatRulerLabel(seconds) {
  const s = Math.max(0, Math.floor(seconds))
  const h = Math.floor(s / 3600)
  const m = Math.floor((s % 3600) / 60)
  const sec = s % 60
  const mm = h > 0 ? String(m).padStart(2, '0') : String(m)
  return (h > 0 ? h + ':' : '') + mm + ':' + String(sec).padStart(2, '0')
}

function formatTime(seconds) {
  const t = Math.max(0, seconds || 0)
  const h = Math.floor(t / 3600)
  const m = Math.floor((t % 3600) / 60)
  const s = t % 60
  const mm = h > 0 ? String(m).padStart(2, '0') : String(m)
  const ss = s.toFixed(2).padStart(5, '0')
  return (h > 0 ? h + ':' : '') + mm + ':' + ss
}

function fitBox(boxW, boxH, aspect) {
  if (!(boxW > 0) || !(boxH > 0) || !(aspect > 0)) return { w: 0, h: 0 }
  if (boxW / boxH > aspect) return { w: boxH * aspect, h: boxH }
  return { w: boxW, h: boxW / aspect }
}

/** 上段の既定高。作業領域（ヘッダーとステータスを除いた高さ）の約 60% を上段へ。 */
function defaultTopHeight(opts) {
  const workH = opts.workH > 0 ? opts.workH : 800
  const minTop = opts.minTop === undefined ? MIN_TOP : opts.minTop
  const minTimeline = opts.minTimeline === undefined ? MIN_TIMELINE : opts.minTimeline
  const ratio = opts.ratio === undefined ? TOP_RATIO : opts.ratio
  const maxTop = Math.max(minTop, workH - minTimeline - 8)
  return Math.round(clamp(workH * ratio, minTop, maxTop))
}

/** インスペクタ幅の既定値（1440幅→360px、1920幅→400px）。 */
function defaultInspectorWidth(workH) {
  return workH >= 1000 ? INSP_W_WIDE : INSP_W_DEFAULT
}

function timelineGeometry(viewH, fixedH, laneCount, minLane, gap, maxClipH, maxLaneH?) {
  const lanes = Math.max(1, laneCount || 1)
  const minL = minLane === undefined ? 54 : minLane
  const maxL = maxLaneH === undefined ? 96 : maxLaneH
  const g = gap === undefined ? 8 : gap
  const maxClip = maxClipH === undefined ? 72 : maxClipH
  const avail = (viewH || 0) - (fixedH || 0)
  const laneHeight = Math.max(minL, Math.min(maxL, Math.floor(avail / lanes)))
  const clipHeight = Math.max(24, Math.min(maxClip, laneHeight - g))
  return { lanesHeight: laneHeight * lanes, laneHeight, clipHeight }
}

function numOr(v, d, lo, hi) {
  const f = Number(v)
  if (!Number.isFinite(f)) return d
  return Math.min(hi, Math.max(lo, f))
}

/** meta.audio を既定値で埋める（バックエンド audio_settings.normalize_audio と同じ規則）。 */
function normalizeAudio(raw: Partial<CutlineAudio> | null | undefined): CutlineAudio {
  const r = (raw && typeof raw === 'object' ? raw : {}) as Partial<CutlineAudio>
  const b = (r.bgm && typeof r.bgm === 'object' ? r.bgm : {}) as Partial<CutlineAudioBgm>
  const path = typeof b.path === 'string' ? b.path.trim() : ''
  return {
    voice_db: numOr(r.voice_db, 0, -24, 12),
    game_volume: numOr(r.game_volume, 0.3, 0, 2),
    ducking: r.ducking === undefined || r.ducking === null ? true : Boolean(r.ducking),
    bgm: {
      path: path || null,
      volume: numOr(b.volume, 0.15, 0, 2),
      loop: b.loop === undefined || b.loop === null ? true : Boolean(b.loop),
      fade_in: numOr(b.fade_in, 1.5, 0, 30),
      fade_out: numOr(b.fade_out, 1.5, 0, 30),
    },
  }
}

/** プレビュー再生のライブミックス用の純粋関数。ダッキング係数はレンダーの sidechaincompress に近い近似。 */
const DUCK_FACTOR = 0.25

function voiceGainFromDb(db) {
  const v = numOr(db, 0, -24, 12)
  return Math.pow(10, v / 20)
}

function duckFactor(duckingOrAudio, voiceActive) {
  let ducking
  if (duckingOrAudio && typeof duckingOrAudio === 'object') {
    ducking = duckingOrAudio.ducking === undefined || duckingOrAudio.ducking === null ? true : Boolean(duckingOrAudio.ducking)
  } else {
    ducking = Boolean(duckingOrAudio)
  }
  return ducking && voiceActive ? DUCK_FACTOR : 1
}

function effectiveGameGain(audio, voiceActive) {
  const a = normalizeAudio(audio)
  const base = numOr(a.game_volume, 0.3, 0, 2)
  return base * duckFactor(a.ducking, Boolean(voiceActive))
}

function effectiveVoiceGain(audio) {
  const a = normalizeAudio(audio)
  return voiceGainFromDb(a.voice_db)
}

function effectiveBgmGain(audio) {
  const a = normalizeAudio(audio)
  return numOr(a.bgm.volume, 0.15, 0, 2)
}

/** 波形SVGの path d（viewBox 0 0 100 100）。幅に応じてピークを間引く。 */
function wavePath(peaks, widthPx) {
  if (!peaks || !peaks.length) return ''
  const n = peaks.length
  const groups = Math.max(4, Math.min(n, Math.round((widthPx || 80) / 3)))
  const vals = []
  for (let g = 0; g < groups; g++) {
    const a = Math.floor((g * n) / groups)
    const b = Math.max(a + 1, Math.floor(((g + 1) * n) / groups))
    let m = 0
    for (let k = a; k < b && k < n; k++) m = Math.max(m, peaks[k])
    vals.push(m)
  }
  const xs = []
  const amps = []
  for (let k = 0; k < groups; k++) {
    xs.push(+(((k + 0.5) / groups) * 100).toFixed(2))
    amps.push((0.1 + 0.9 * Math.pow(vals[k], 0.8)) * 44)
  }
  let d = ''
  for (let k = 0; k < groups; k++) d += `${k === 0 ? 'M' : 'L'}${xs[k]} ${(50 - amps[k]).toFixed(1)}`
  for (let k = groups - 1; k >= 0; k--) d += `L${xs[k]} ${(50 + amps[k]).toFixed(1)}`
  return d + 'Z'
}

/** 字幕の色データの既定値。UI のテーマ色ではなく台本JSONに入る文字色（subtitle_style.py の既定と同じ）。 */
const DEFAULT_SUBTITLE_COLOR = '#FFFFFF'

function toHex6(v) {
  const s = String(v || '').trim()
  return /^#[0-9a-fA-F]{6}$/.test(s) ? s.toLowerCase() : DEFAULT_SUBTITLE_COLOR.toLowerCase()
}

function effectiveSize(line, meta) {
  return Number((line && line.size) || (meta && meta.subtitle && meta.subtitle.size) || 46)
}

function effectiveColor(line, meta) {
  return (line && line.color) || (meta && meta.subtitle && meta.subtitle.color) || DEFAULT_SUBTITLE_COLOR
}

/** 字幕のpos（未指定なら中央下の既定位置）。 */
function linePos(line, video, meta) {
  if (line && line.pos && line.pos.x != null && line.pos.y != null) return line.pos
  const w = video && video.width ? video.width : 1920
  const h = video && video.height ? video.height : 1080
  return { x: Math.round(w / 2), y: Math.round(h - effectiveSize(line, meta) * 1.55) }
}

/** /api/save に送る本文（エディタサーバーと同じ形）。
 *  base_revision で楽観ロックし、by に変更者（UI は 'human'）を載せる。id/locked も送る。 */
function buildPayload(doc: CutlineDoc, opts?: { baseRevision?: number | null; by?: string }): ApiSavePayload {
  const o = opts || {}
  return {
    schema: doc.schema === undefined ? 1 : doc.schema,
    script_path: doc.script_path,
    project_dir: doc.project_dir,
    source_video: doc.video.path,
    // 台本とプロジェクト（元動画・作業ディレクトリ）の紐付けを meta にも載せて送る（サーバも保存時に必ず書く）
    meta: {
      ...(doc.meta && typeof doc.meta === 'object' ? doc.meta : {}),
      source_video: doc.video && doc.video.path ? doc.video.path : '',
      project_dir: doc.project_dir || '',
    },
    base_revision: o.baseRevision === undefined ? null : o.baseRevision,
    by: o.by || 'human',
    lines: doc.lines.map((l) => ({
      ...(l.id !== undefined && l.id !== null ? { id: String(l.id) } : {}),
      at: Number(l.at),
      text: l.text,
      locked: Boolean(l.locked),
      ...(l.pos ? { pos: l.pos } : {}),
      ...(l.size ? { size: l.size } : {}),
      ...(l.color ? { color: l.color } : {}),
    })),
  }
}

/** /api/project の応答を共有ドキュメントに変換する（既存の台本読込と同じ形）。 */
function docFromProject(
  d: {
    schema?: number
    script?: { meta?: CutlineMeta | null; lines?: CutlineLine[] | null } | null
    peaks?: number[][] | null
    video?: CutlineVideo
    script_path?: string
    render_stale?: boolean
  } | null | undefined,
  sel: { script_path?: string; project_dir?: string }
): CutlineDoc {
  const meta: CutlineMeta = JSON.parse(JSON.stringify((d && d.script && d.script.meta) || {}))
  meta.audio = normalizeAudio(meta.audio)
  const lines = ((d && d.script && d.script.lines) || []).map((l) => ({ ...l }))
  return {
    schema: d && d.schema !== undefined ? d.schema : 1,
    meta,
    lines,
    peaks: (d && d.peaks) || [],
    video: d.video,
    project_dir: sel.project_dir,
    script_path: (d && d.script_path) || sel.script_path,
    renderStale: Boolean(d && d.render_stale),
  }
}

/** 行の比較用（dur/origin は無視。id と編集対象のフィールドだけ）。 */
function normLineForMerge(l) {
  if (!l) return ''
  const pos = l.pos ? { x: Number(l.pos.x), y: Number(l.pos.y) } : null
  return JSON.stringify([
    l.id === undefined || l.id === null ? '' : String(l.id),
    Number(l.at || 0),
    String(l.text === undefined || l.text === null ? '' : l.text),
    pos,
    l.size === undefined ? null : l.size,
    l.color === undefined ? null : l.color,
    Boolean(l.locked),
  ])
}

/** 3-way line merge: remote を土台に、local で触った行だけ local を採用する。
 *  - local が変えていない行 → remote（AI／他者の更新）を取る
 *  - local だけ変えた行 → local（未保存の人の編集）を残す
 *  - 両方変わった行 → local を残し conflicts に id を入れる（人が優先）
 *  戻り値 {doc, conflicts}。conflicts があっても編集は失わない。 */
function mergeExternalDoc(baseDoc, localDoc, remoteDoc) {
  const toMap = (arr) => {
    const m = new Map()
    ;(arr || []).forEach((l) => {
      if (l && l.id !== undefined && l.id !== null) m.set(String(l.id), l)
    })
    return m
  }
  const baseLines = (baseDoc && baseDoc.lines) || []
  const localLines = (localDoc && localDoc.lines) || []
  const remoteLines = (remoteDoc && remoteDoc.lines) || []
  const base = toMap(baseLines)
  const local = toMap(localLines)
  const remote = toMap(remoteLines)
  const out = []
  const conflicts = []
  const taken = new Set()
  for (const rl of remoteLines) {
    const id = rl && rl.id !== undefined && rl.id !== null ? String(rl.id) : ''
    const ll = id ? local.get(id) : undefined
    const bl = id ? base.get(id) : undefined
    if (!ll) {
      if (id && bl) continue // ローカルで削除した行（remote が同じ行を残しているだけ）
      out.push({ ...rl }) // remote の新規追加
      if (id) taken.add(id)
      continue
    }
    const localChanged = bl ? normLineForMerge(ll) !== normLineForMerge(bl) : true
    const remoteChanged = bl ? normLineForMerge(rl) !== normLineForMerge(bl) : true
    if (localChanged && remoteChanged && normLineForMerge(ll) !== normLineForMerge(rl)) {
      conflicts.push(id)
      out.push({ ...ll })
    } else if (localChanged) {
      out.push({ ...ll })
    } else {
      out.push({ ...rl })
    }
    if (id) taken.add(id)
  }
  for (const ll of localLines) {
    const id = ll && ll.id !== undefined && ll.id !== null ? String(ll.id) : ''
    if (id && (taken.has(id) || remote.has(id))) continue
    if (id && base.has(id) && !remote.has(id)) {
      // remote で削除された行。ローカルで変更していなければ削除を受け入れ、変更していれば残す。
      if (normLineForMerge(ll) === normLineForMerge(base.get(id))) continue
      conflicts.push(id)
    }
    out.push({ ...ll })
  }
  const baseMeta = JSON.stringify((baseDoc && baseDoc.meta) || {})
  const localMeta = JSON.stringify((localDoc && localDoc.meta) || {})
  const remoteMeta = JSON.stringify((remoteDoc && remoteDoc.meta) || {})
  const meta = localMeta !== baseMeta ? localDoc.meta : remoteMeta !== baseMeta ? remoteDoc.meta : localDoc.meta
  const merged = { ...remoteDoc, meta, lines: out, renderStale: Boolean(remoteDoc.renderStale || (localMeta !== baseMeta)) }
  return { doc: merged, conflicts }
}

/** ctx.rest('/save') の失敗が 409（revision_conflict / locked）ならその本文を返す。 */
function conflictOfError(e) {
  const isConflict = (o) => o && typeof o === 'object' && (o.error === 'revision_conflict' || o.error === 'locked')
  const cands = []
  if (e && typeof e === 'object') {
    cands.push(e, e.data, e.body, e.payload, e.response, e.detail)
    const m = String(e.message || '')
    if (m.indexOf('{') >= 0) {
      try {
        cands.push(JSON.parse(m.slice(m.indexOf('{'))))
      } catch (x) {
        /* noop */
      }
    }
  }
  for (const c of cands) {
    if (isConflict(c)) return c
    if (c && typeof c === 'object' && isConflict(c.detail)) return c.detail
  }
  const status = e && typeof e === 'object' ? e.status || e.statusCode : null
  const text = String((e && e.message) || e || '')
  if (status === 409 || /revision_conflict|"locked"|\blocked\b/.test(text)) {
    let parsed = null
    try {
      parsed = JSON.parse(text.slice(text.indexOf('{')))
    } catch (x) {
      /* noop */
    }
    return parsed && isConflict(parsed) ? parsed : { error: /"locked"|\blocked\b/.test(text) && !/revision_conflict/.test(text) ? 'locked' : 'revision_conflict' }
  }
  return null
}

const LAST_PROJECT_KEY = 'lastProject'
const SPLIT_STORE_KEY = 'splitLayout'

/** 前回開いた選択（ctx.storage に JSON で記憶）。無ければ null。 */
function readLastProject(ctx) {
  try {
    const v = ctx && ctx.storage ? ctx.storage.get(LAST_PROJECT_KEY, null) : null
    if (v && typeof v === 'object' && typeof v.script_path === 'string') return v
    return null
  } catch (e) {
    return null
  }
}

/** 選択を記憶する（次回起動時に同じ台本・動画で開く）。 */
function writeLastProject(ctx, sel) {
  try {
    if (ctx && ctx.storage && sel && sel.script_path && sel.project_dir && sel.source_video) {
      ctx.storage.set(LAST_PROJECT_KEY, {
        script_path: sel.script_path,
        project_dir: sel.project_dir,
        source_video: sel.source_video,
      })
    }
  } catch (e) {
    /* noop */
  }
}

/** プロジェクト置き場（projects_dir）と台本パスから作業ディレクトリを作る（末尾スラッシュ無し）。 */
function defaultProjectDir(projectsDir, scriptPath) {
  const base = String(projectsDir || '').replace(/\/+$/, '')
  const file = String(scriptPath || '').split('/').pop() || ''
  const slug = file.replace(/-script\.json$/, '').replace(/\.json$/, '')
  if (!base || !slug) return ''
  return `${base}/${slug}-render`
}

const NEW_SCRIPT_SENTINEL = '__new__'

/** 新規台本名 → slug（サーバ側 _script_slug と同じ規則。実際のファイル名はサーバが確定する）。 */
function scriptNameSlug(name) {
  const raw = String(name || '').trim()
  if (!raw || /[\\/]|\.\.|[\u0000-\u001f\u007f]/.test(raw)) return ''
  let slug = raw.replace(/[^\p{L}\p{N}_\-.]+/gu, '-').replace(/^-+/, '')
  if (slug.endsWith('-script')) slug = slug.slice(0, -7)
  return slug.replace(/[.-]+$/, '').replace(/-+$/, '')
}

/** エラーオブジェクトからサーバの JSON 本文を取り出す（409 exists 等の表示用）。 */
function errorPayload(e) {
  if (e && typeof e === 'object') {
    if (e.data && typeof e.data === 'object') return e.data
    if (e.body && typeof e.body === 'object') return e.body
  }
  return null
}

/** 台本一覧要素のメタ（/api/projects は source_video / project_dir を直下にも返す。meta 直下も許容）。 */
function scriptMeta(script) {
  if (!script || typeof script !== 'object') return {}
  if (script.meta && typeof script.meta === 'object') return script.meta
  return script
}

/** 台本のメタから元動画パスを返す（media 一覧に存在するときだけ。無ければ ''）。 */
function metaVideoOf(script, media) {
  const meta = scriptMeta(script)
  const sv = meta.source_video
  if (typeof sv !== 'string' || !sv) return ''
  return (media || []).some((m) => m && m.path === sv) ? sv : ''
}

/** 台本を選んだときの選択: 台本メタの元動画・作業ディレクトリに追随する。
 *  - 元動画: meta.source_video が media にあるならそれ、無ければ current.source_video を維持
 *  - 作業ディレクトリ: meta.project_dir、無ければ projects_dir から defaultProjectDir */
function selectionForScript(script, media, projectsDir, current) {
  const meta = scriptMeta(script)
  const base = current || {}
  const metaVideo = metaVideoOf(script, media)
  const metaDir = typeof meta.project_dir === 'string' && meta.project_dir ? meta.project_dir : ''
  return {
    script_path: script ? script.path : '',
    project_dir: script ? metaDir || defaultProjectDir(projectsDir, script.path) : '',
    source_video: metaVideo || base.source_video || '',
  }
}

/** 初期選択を決める（汎用: 環境固有の名前は持たない）。
 *  優先順位: 「台本が決まれば動画と project_dir はその台本の meta が最優先」。
 *  1. 台本: stored.lastProject.script_path が scripts に存在すればそれ、無ければ最新台本 scripts[0]
 *  2. 動画: 台本の meta.source_video（media に存在）→ 同一台本の stored.source_video（media に存在）
 *     → media[0]
 *  3. project_dir: 台本の meta.project_dir → 同一台本の stored.project_dir → defaultProjectDir
 *  stored は同じ台本を指しているときだけフォールバックとして使い、別台本の古い選択
 *  （以前の既定選択の自動保存値など）は台本 meta を上書きしない。 */
function pickInitialSelection(projects, info, stored) {
  const scripts = (projects && projects.scripts) || []
  const media = (projects && projects.media) || []
  const projectsDir = (info && info.projects_dir) || (projects && projects.projects_dir) || ''
  const storedObj = stored && typeof stored === 'object' ? stored : null
  const storedScript = storedObj && typeof storedObj.script_path === 'string' ? storedObj.script_path : ''
  const script = (storedScript && scripts.find((x) => x && x.path === storedScript)) || scripts[0] || null
  if (!script) {
    const video = media[0] || null
    return { script_path: '', project_dir: '', source_video: video ? video.path : '' }
  }
  const meta = scriptMeta(script)
  const hasMedia = (path) => typeof path === 'string' && path !== '' && media.some((m) => m && m.path === path)
  const sameScript = Boolean(storedObj && storedScript === script.path)
  const storedVideo = sameScript ? storedObj.source_video : ''
  const storedDir = sameScript && typeof storedObj.project_dir === 'string' ? storedObj.project_dir : ''
  const metaDir = typeof meta.project_dir === 'string' && meta.project_dir ? meta.project_dir : ''
  const video =
    metaVideoOf(script, media) ||
    (hasMedia(storedVideo) ? storedVideo : '') ||
    ((media[0] && media[0].path) || '')
  return {
    script_path: script.path,
    project_dir: metaDir || storedDir || defaultProjectDir(projectsDir, script.path),
    source_video: video,
  }
}

/** メディアURLを組み立てる。
 *  media_base は「ゲートウェイの plugins API ベース（…/api/plugins/cutline）」か
 *  「エディタ直 URL（http://host:8770）」のどちらでもよい。plugins API ベースのときは
 *  エディタ由来のパス接頭辞 `/api/` を外して同一オリジンの中継（/media, /line_audio, /bgm_audio,
 *  /rendered）へ繋ぐ。エディタ直 URL では従来どおり `/api/line_audio` 等をそのまま付ける。 */
function mediaUrl(base, path) {
  const b = String(base || '').replace(/\/+$/, '')
  if (!b) return ''
  let p = String(path || '')
  if (p && !p.startsWith('/')) p = '/' + p
  if (/\/api\/plugins\/[^/]+$/.test(b) && p.startsWith('/api/')) p = p.slice(4)
  return b + p
}

/** /info の値からメディアのベースURLを決める（末尾スラッシュ無し）。 */
function mediaBaseFromInfo(info) {
  const base = (info && (info.media_base || info.editor_base)) || ''
  return String(base).replace(/\/+$/, '')
}

/** 幅からレイアウト種別を決める（<900px で縦積み、<520px は ultra: さらに詰める）。 */
function layoutMode(width) {
  const w = Number(width) || 0
  return { width: w, narrow: w > 0 && w < NARROW_W, ultra: w > 0 && w < ULTRA_W }
}

/** 狭い幅での縦積みインスペクタの既定高（ultra はさらに低く抑える）。 */
function narrowInspectorHeight(workH, ultra) {
  const h = workH > 0 ? workH : 700
  if (ultra) return Math.round(clamp(h * 0.22, 130, 200))
  return Math.round(clamp(h * 0.3, 170, 260))
}

/** レイアウト種別ごとの初期ズーム。ultra では 4 倍（横スクロールで詳細を見る）。 */
function defaultZoom(mode) {
  return mode && mode.ultra ? ULTRA_ZOOM : 1
}

function docKeyOf(doc) {
  if (!doc) return ''
  return [doc.script_path || '', doc.project_dir || '', doc.video && doc.video.path ? doc.video.path : ''].join('|')
}

/** 保存済みの仕切り位置（topH / inspW / inspStackH、未保存は null）。 */
function readSplitPrefs(ctx) {
  const empty = { topH: null, inspW: null, inspStackH: null }
  try {
    const v = ctx && ctx.storage && typeof ctx.storage.get === 'function' ? ctx.storage.get(SPLIT_STORE_KEY, null) : null
    if (!v || typeof v !== 'object') return empty
    const pick = (x) => {
      const n = Number(x)
      return Number.isFinite(n) && n > 0 ? Math.round(n) : null
    }
    return { topH: pick(v.topH), inspW: pick(v.inspW), inspStackH: pick(v.inspStackH) }
  } catch (e) {
    return empty
  }
}

/* ------------------------------------------------------------------ 共有ストア
 * route ページ（/cutline）とペイン（area: 'panes'）は同時にマウントされうる。
 * 同じ台本を 2 つの EditorPage が別々に持つと、入力停止後の自動保存が互いの内容を
 * 上書きしてしまう。そこでドキュメント（meta/lines）・dirty・保存状態・再レンダー要否・
 * Undo/Redo 履歴をモジュールレベルの単一ストアに置き、保存タイマーも 1 本に集約する。
 * 選択行・再生位置・ズームなどの表示状態はインスタンスごとのまま。 */
export function createDocStore() {
  let state = {
    doc: null,
    docKey: '',
    revision: 0, // 最後に同期したサーバ側 revision（保存の base_revision）
    baseDoc: null, // 同期時点のドキュメント（3-way マージの基準）
    external: null, // {revision, baseRevision, reason:'external_update'|'save_conflict'|'locked', changed}
    dirty: false,
    saveState: 'saved',
    saveErr: '',
    renderStale: false,
    rev: 0,
  }
  let past = []
  let future = []
  // 保存中は 1 件だけ。token に「保存対象の doc と世代」を持ち、完了時に doc が進んでいれば dirty を残す。
  let inFlight = null
  let generation = 0
  const listeners = new Set<() => void>()
  function emit() {
    for (const l of listeners) l()
  }
  function put(patch) {
    state = { ...state, ...patch, rev: state.rev + 1 }
    emit()
  }
  function get() {
    return state
  }
  function subscribe(l) {
    listeners.add(l)
    return () => {
      listeners.delete(l)
    }
  }
  /** 台本を読み込む。同じ key の既存ドキュメントは force なしでは上書きしない（別インスタンスの編集を守る）。 */
  function load(doc, opts) {
    const key = docKeyOf(doc)
    if (!opts || !opts.force) {
      if (state.doc && state.docKey === key) return { loaded: false, doc: state.doc }
    }
    past = []
    future = []
    generation += 1
    inFlight = null
    const revision = opts && opts.revision !== undefined ? Number(opts.revision) || 0 : Number(doc.revision) || 0
    put({
      doc,
      docKey: key,
      revision,
      baseDoc: doc,
      external: null,
      dirty: false,
      saveState: 'saved',
      saveErr: '',
      renderStale: Boolean(doc.renderStale),
    })
    return { loaded: true, doc }
  }
  function mutate(fn) {
    const prev = state.doc
    if (!prev) return false
    const next = fn(prev)
    if (!next || next === prev) return false
    past.push(prev)
    if (past.length > HISTORY_MAX) past.shift()
    future = []
    put({ doc: next, dirty: true, saveState: inFlight ? 'saving' : 'dirty' })
    return true
  }
  /** ドラッグ中の一時反映（履歴も dirty も触らない）。 */
  function replaceDoc(next) {
    if (!next || next === state.doc) return
    put({ doc: next })
  }
  function pushHistory(snapshot) {
    if (!snapshot) return
    past.push(snapshot)
    if (past.length > HISTORY_MAX) past.shift()
    future = []
  }
  function setDirty() {
    const nextState = inFlight ? 'saving' : 'dirty'
    if (state.dirty && state.saveState === nextState) return
    put({ dirty: true, saveState: nextState })
  }
  function undo() {
    const prev = past.pop()
    if (!prev || !state.doc) return false
    future.push(state.doc)
    put({ doc: prev, dirty: true, saveState: inFlight ? 'saving' : 'dirty' })
    return true
  }
  function redo() {
    const next = future.pop()
    if (!next || !state.doc) return false
    past.push(state.doc)
    put({ doc: next, dirty: true, saveState: inFlight ? 'saving' : 'dirty' })
    return true
  }
  /** 保存開始。保存対象のスナップショット（doc 参照 + 世代）を token として返す。保存中なら null。 */
  function beginSave() {
    if (inFlight) return null
    const token = { doc: state.doc, rev: state.rev, gen: generation, revision: state.revision }
    inFlight = token
    put({ saveState: 'saving', saveErr: '' })
    return token
  }
  /**
   * 保存成功の確定。token で指定した内容が現在の doc のままなら dirty を落として 'saved'。
   * 保存中に編集が進んでいた（doc が別オブジェクト）なら dirty を維持し 'dirty' のまま返し、
   * 呼び出し側が最新 doc を再保存する。戻り値 true = 最新まで保存済み。
   * 保存中に別台本へ切り替わっていた（世代違い）場合は、今の状態には触らず true を返す。
   */
  function markSaved(token, revision) {
    const snap = token || inFlight
    if (inFlight === snap) inFlight = null
    if (!snap || snap.gen !== generation) return true
    const stale = snap.doc !== state.doc
    const nextRevision = revision !== undefined && revision !== null ? Number(revision) || 0 : state.revision
    put({
      dirty: stale,
      saveState: stale ? 'dirty' : 'saved',
      saveErr: '',
      renderStale: true,
      revision: nextRevision,
      baseDoc: stale ? state.baseDoc : snap.doc,
      external: null,
    })
    return !stale
  }
  function markSaveError(msg, token) {
    if (!token || inFlight === token) inFlight = null
    put({ saveState: 'error', saveErr: msg })
  }
  function isSaving() {
    return Boolean(inFlight)
  }
  /** 外部変更を反映したドキュメントで置き換える（dirty=false: サーバ内容そのまま／true: マージ結果）。
   *  baseDoc はサーバ（remote）の内容、revision はサーバの revision。 */
  function absorbRemote(nextDoc, remoteDoc, revision, isDirty) {
    past = []
    future = []
    generation += 1
    inFlight = null
    put({
      doc: nextDoc,
      docKey: docKeyOf(nextDoc),
      revision: Number(revision) || 0,
      baseDoc: remoteDoc,
      external: null,
      dirty: Boolean(isDirty),
      saveState: isDirty ? 'dirty' : 'saved',
      saveErr: '',
      renderStale: Boolean(nextDoc.renderStale),
    })
  }
  function setExternal(info) {
    if (!info) return
    put({ external: info })
  }
  function clearExternal() {
    if (state.external) put({ external: null })
  }
  function setRenderStale(v) {
    if (state.renderStale === Boolean(v)) return
    put({ renderStale: Boolean(v) })
  }
  return {
    get,
    subscribe,
    load,
    mutate,
    replaceDoc,
    pushHistory,
    setDirty,
    undo,
    redo,
    beginSave,
    markSaved,
    markSaveError,
    isSaving,
    absorbRemote,
    setExternal,
    clearExternal,
    setRenderStale,
    historyLength: () => ({ past: past.length, future: future.length }),
  }
}

/** 自動保存タイマーの調停役。route と pane のどちらから dirty になっても、保存は 1 本のタイマーで 1 回だけ。 */
export function createAutosave() {
  let cancel = null
  const fns = []
  function register(f) {
    fns.push(f)
    return () => {
      const i = fns.indexOf(f)
      if (i >= 0) fns.splice(i, 1)
    }
  }
  function clear() {
    if (cancel) {
      try {
        cancel()
      } catch (err) {
        /* noop */
      }
      cancel = null
    }
  }
  function schedule(c, delay) {
    clear()
    cancel = c.setTimeout(() => {
      cancel = null
      // 実行者は最後に登録されたインスタンス（route か pane）。片方が閉じても残りが保存する。
      const f = fns.length ? fns[fns.length - 1] : null
      if (f) void f(true)
    }, delay)
  }
  return { register, schedule, clear, saverCount: () => fns.length }
}

const sharedDocStore = createDocStore()
const sharedAutosave = createAutosave()

/** ペイン（openWorkspace の render）と route の両方がアンマウントされた後でも、予約済みの自動保存と
 *  未保存の変更を落とさないためのフォールバック保存。ctx.rest はプラグインが生きている間ずっと使える。
 *  EditorPage の saveNow と同じく beginSave/markSaved の token で保存中の変更を取りこぼさない。 */
async function saveDocWithCtx(ctx, auto) {
  const s = sharedDocStore.get()
  if (!s.doc) return false
  if (auto && !s.dirty) return true
  const token = sharedDocStore.beginSave() // 保存中なら null（別インスタンスの保存と重複しない）
  if (!token) return false
  try {
    const res = await ctx.rest('/save', { method: 'POST', body: buildPayload(token.doc, { baseRevision: token.revision, by: 'human' }) })
    if (res && res.ok) {
      const upToDate = sharedDocStore.markSaved(token, res.revision)
      if (!upToDate) sharedAutosave.schedule(ctx, AUTOSAVE_MS)
      return true
    }
    sharedDocStore.markSaveError(res && res.message ? String(res.message) : JSON.stringify(res), token)
    return false
  } catch (e) {
    const conflict = conflictOfError(e)
    if (conflict) {
      const rev = conflict.current_revision
      const msg = conflict.error === 'locked' ? 'ロック中の行があります（保存していません）' : `台本が外部で更新されました（サーバ rev ${rev ?? '?'}）`
      sharedDocStore.markSaveError(msg, token)
      sharedDocStore.setExternal({ revision: rev ?? null, baseRevision: token.revision, reason: conflict.error === 'locked' ? 'locked' : 'save_conflict', changed: conflict.changed || [], lockedIds: conflict.locked_ids || [] })
      return false
    }
    sharedDocStore.markSaveError(describeError(e), token)
    return false
  }
}

/* route と pane が同時にマウントされると window の keydown リスナーも 2 つになる。
 * Space や Ctrl+Z の二重実行を防ぐため、キーを扱うのは「最後に操作したインスタンス」だけにする。 */
const mountedPages = new Set()
let activePageId = ''

export const __internals = {
  SNAP,
  useElementSize,
  clamp,
  clampSplit,
  snapTo,
  secondsToPx,
  pxToSeconds,
  clipWidthPx,
  timelineDuration,
  fitPxPerSec,
  zoomPxPerSec,
  zoomFromSlider,
  sliderFromZoom,
  zoomAround,
  tickStep,
  ticks,
  layoutClips,
  moveClipStart,
  nudgeSeconds,
  seekSeconds,
  isActiveAt,
  activeIndexAt,
  lineSyncDuration,
  lineSyncIndexAt,
  insertAfterAt,
  nextLineId,
  sortInsertedLines,
  formatRulerLabel,
  formatTime,
  fitBox,
  defaultTopHeight,
  defaultInspectorWidth,
  timelineGeometry,
  LANE_MAX,
  CLIP_MAX_H,
  numOr,
  normalizeAudio,
  DUCK_FACTOR,
  voiceGainFromDb,
  duckFactor,
  effectiveGameGain,
  effectiveVoiceGain,
  effectiveBgmGain,
  wavePath,
  toHex6,
  effectiveSize,
  effectiveColor,
  linePos,
  buildPayload,
  LAST_PROJECT_KEY,
  readLastProject,
  writeLastProject,
  defaultProjectDir,
  scriptMeta,
  metaVideoOf,
  selectionForScript,
  pickInitialSelection,
  mediaBaseFromInfo,
  mediaUrl,
  NEW_SCRIPT_SENTINEL,
  scriptNameSlug,
  pickerModeForWidth,
  thumbAtFor,
  thumbUrl,
  videoStreamUrl,
  filterVideoChoices,
  orderScriptsByRecent,
  videoBindingInfo,
  baseName,
  folderName,
  fmtMtime,
  canOpenDraft,
  voiceChipLabel,
  buildTtsMeta,
  ttsFormFromMeta,
  ttsDetailForm,
  ttsDetailDirty,
  ttsDetailPayload,
  ttsProbeSignature,
  ttsMetaEqual,
  ttsDetailProbeMeta,
  ttsErrorWithDetail,
  ttsKindLabel,
  ttsCommandToInput,
  ttsCommandFromInput,
  ttsLifecycleInfo,
  ttsStartTimeoutOf,
  ttsWillWaitStart,
  ttsWaitOrFallback,
  NARROW_W,
  layoutMode,
  narrowInspectorHeight,
  defaultZoom,
  ULTRA_W,
  ULTRA_ZOOM,
  WORKSPACE_KEY,
  PANE_FULL_ID,
  PANE_MIN_WIDTH,
  REV_POLL_MS,
  docFromProject,
  mergeExternalDoc,
  conflictOfError,
  docKeyOf,
  createDocStore,
  createAutosave,
}

/* ------------------------------------------------------------------ React
 * すべて jsx()/jsxs() 呼び出し（JSX構文なし）。フックは EditorPage の先頭に固定。 */

function describeError(e) {
  if (!e) return 'unknown error'
  if (typeof e === 'string') return e
  if (e.message) return String(e.message)
  try {
    return JSON.stringify(e)
  } catch (err) {
    return String(e)
  }
}

/** 要素の clientWidth/clientHeight を ResizeObserver で追従する。
 *  ref オブジェクトは useRef で固定なので [ref] 依存だと要素が差し替わった/後から入ったときに
 *  古いノードを観測したままになる。ここでは毎コミット後に ref.current の同一性を確認し、
 *  変わっていれば購読を張り直す（useLayoutEffect なので初期フラッシュも避ける）。 */
function useElementSize(ref) {
  const [size, setSize] = useState({ w: 0, h: 0 })
  const observedRef = useRef(null)
  const roRef = useRef(null)
  const syncRef = useRef(null)
  syncRef.current = () => {
    const el = ref.current
    if (el === observedRef.current && (el === null || roRef.current || typeof ResizeObserver === 'undefined')) {
      if (el) {
        const w = el.clientWidth || 0
        const h = el.clientHeight || 0
        setSize((prev) => (prev.w === w && prev.h === h ? prev : { w, h }))
      }
      return
    }
    if (roRef.current) {
      roRef.current.disconnect()
      roRef.current = null
    }
    observedRef.current = el
    if (!el) return
    const update = () => {
      const w = el.clientWidth || 0
      const h = el.clientHeight || 0
      setSize((prev) => (prev.w === w && prev.h === h ? prev : { w, h }))
    }
    update()
    if (typeof ResizeObserver === 'undefined') return
    const ro = new ResizeObserver(update)
    ro.observe(el)
    roRef.current = ro
  }
  useLayoutEffect(() => {
    if (syncRef.current) syncRef.current()
  })
  useLayoutEffect(() => () => {
    if (roRef.current) {
      roRef.current.disconnect()
      roRef.current = null
    }
    observedRef.current = null
  }, [])
  return size
}

/* ------------------------------------------------------------------ 素材ブラウザ（動画ピッカー）補助 */

/** パス末尾のファイル名。 */
function baseName(path) {
  return String(path || '').split(/[\\/]/).filter(Boolean).pop() || ''
}

/** パス末尾のディレクトリ名（フォルダ名表示用）。 */
function folderName(path) {
  const parts = String(path || '').split(/[\\/]/).filter(Boolean)
  return parts.length >= 2 ? parts[parts.length - 2] : ''
}

/** mtime（秒）→ YYYY-MM-DD（更新日表示用）。 */
function fmtMtime(mtime) {
  const n = Number(mtime)
  if (!Number.isFinite(n) || n <= 0) return ''
  try {
    return new Date(n * 1000).toISOString().slice(0, 10)
  } catch (e) {
    return ''
  }
}

/** サムネイルの 1 回目 at: 既定 5 秒、短尺（<=10 秒）は尺の中央。 */
function thumbAtFor(duration) {
  const d = Number(duration)
  if (Number.isFinite(d) && d > 0 && d <= THUMB_AT_SHORT_MAX) return Math.max(0, d / 2)
  return THUMB_AT_FIRST
}

/** サムネイル URL（media_base の plugins API ベース／エディタ直 URL の両対応）。 */
function thumbUrl(base, path, at) {
  const u = mediaUrl(base, '/thumb')
  if (!u) return ''
  return `${u}?path=${encodeURIComponent(String(path || ''))}&at=${Number(at).toFixed(3)}`
}

/** 動画ストリーム URL（プレビュー用）。 */
function videoStreamUrl(base, path) {
  const u = mediaUrl(base, '/media')
  if (!u) return ''
  return `${u}?path=${encodeURIComponent(String(path || ''))}`
}

/** url から ffmpeg 相当のパラメータを外したパス（テスト用には使わない）。 */

function readStringList(ctx, key) {
  try {
    const v = ctx && ctx.storage ? ctx.storage.get(key, null) : null
    if (Array.isArray(v)) return v.filter((x) => typeof x === 'string' && x)
    return []
  } catch (e) {
    return []
  }
}

function pushStringList(ctx, key, value, limit) {
  const v = String(value || '')
  if (!v) return
  const cur = readStringList(ctx, key).filter((x) => x !== v)
  cur.unshift(v)
  try {
    if (ctx && ctx.storage) ctx.storage.set(key, cur.slice(0, limit || RECENT_LIMIT))
  } catch (e) {
    /* noop */
  }
}

/** 最近使った動画（実際に開いたプロジェクトから記録）。 */
function readRecentVideos(ctx) {
  return readStringList(ctx, RECENT_VIDEOS_KEY)
}
function rememberRecentVideo(ctx, path) {
  pushStringList(ctx, RECENT_VIDEOS_KEY, path, RECENT_LIMIT)
}

/** 最近開いた台本（台本プルダウンの先頭に並べる）。 */
function readRecentScripts(ctx) {
  return readStringList(ctx, RECENT_SCRIPTS_KEY)
}
function rememberRecentScript(ctx, path) {
  pushStringList(ctx, RECENT_SCRIPTS_KEY, path, RECENT_LIMIT)
}

/** 台本一覧を「最近開いた台本が先頭」に並べ替える（残りはサーバ順）。 */
function orderScriptsByRecent(scripts, recent) {
  const list = (scripts || []).filter((x) => x && x.path)
  const rec = Array.isArray(recent) ? recent : []
  const rank = new Map(rec.map((p, i) => [p, i]))
  const head = list
    .filter((x) => rank.has(x.path))
    .sort((a, b) => rank.get(a.path) - rank.get(b.path))
  const tail = list.filter((x) => !rank.has(x.path))
  return head.concat(tail)
}

/** 動画候補の絞り込み（query・all/recent）と更新日新順ソート。 */
function filterVideoChoices(videos, opts) {
  const o = opts || {}
  const norm = (v) =>
    String(v || '')
      .normalize('NFKC')
      .trim()
      .toLowerCase()
  const q = norm(o.query)
  const mode = o.mode === 'recent' ? 'recent' : 'all'
  const recentSet = new Set(Array.isArray(o.recent) ? o.recent : [])
  return (videos || [])
    .filter((m) => m && typeof m.path === 'string')
    .filter((m) => (mode === 'recent' ? recentSet.has(m.path) : true))
    .filter((m) => {
      if (!q) return true
      return norm(m.name).includes(q) || norm(m.path).includes(q)
    })
    .slice()
    .sort((a, b) => Number(b.mtime || 0) - Number(a.mtime || 0))
}

/** 現在の下書きの動画紐付け状態（補助行の文言）。 */
function videoBindingInfo(sel, script, media) {
  const meta = script ? scriptMeta(script) : {}
  const metaVid = typeof meta.source_video === 'string' ? meta.source_video : ''
  const inMedia = (p) => Boolean(p) && (media || []).some((m) => m && m.path === p)
  const current = (sel && sel.source_video) || ''
  if (metaVid && !inMedia(metaVid)) {
    return {
      state: 'missing',
      label: '台本に紐づく動画が見つかりません。元動画を選び直してください',
    }
  }
  if (!current) return { state: 'none', label: '元動画を選んでください' }
  if (metaVid && current === metaVid) return { state: 'meta', label: '台本に紐づく動画' }
  return { state: 'manual', label: '今回選んだ動画' }
}

/** パネル実効幅からピッカーの表示モード（<760px: パネル内インライン / >=760px: Dialog）。 */
function pickerModeForWidth(width) {
  const w = Number(width) || 0
  return w > 0 && w < PICKER_SPLIT_W ? 'inline' : 'dialog'
}

/** 下書き（draft）が編集対象として開けるか（script/video/project_dir が揃っている）。 */
function canOpenDraft(sel) {
  return Boolean(sel && sel.script_path && sel.project_dir && sel.source_video)
}

/** サムネイル同時取得のスロット（同時 2 件まで）。 */
const thumbSlots = { active: 0, queue: [] }

/** サムネイル 1 枚。visible のときだけ遅延取得し、同時 2 件に制限。失敗時は動画アイコン。 */
function VideoThumb({ base, path, at, width, height, visible }) {
  const [state, setState] = useState('idle') // idle | loading | ok | failed
  const [src, setSrc] = useState('')
  const w = width || PICKER_THUMB_W
  const h = height || PICKER_THUMB_H
  useEffect(() => {
    if (!visible || state === 'ok' || state === 'failed' || state === 'loading') return undefined
    let alive = true
    let released = false
    const release = () => {
      if (released) return
      released = true
      thumbSlots.active = Math.max(0, thumbSlots.active - 1)
      const next = thumbSlots.queue.shift()
      if (next) next()
    }
    const start = () => {
      if (!alive) {
        release()
        return
      }
      setState('loading')
      try {
        const img = new window.Image()
        img.onload = () => {
          release()
          if (!alive) return
          setSrc(img.src)
          setState('ok')
        }
        img.onerror = () => {
          release()
          if (alive) setState('failed')
        }
        img.src = thumbUrl(base, path, at)
      } catch (e) {
        release()
        if (alive) setState('failed')
      }
    }
    if (thumbSlots.active < 2) {
      thumbSlots.active += 1
      start()
    } else {
      thumbSlots.queue.push(start)
    }
    return () => {
      alive = false
      release()
      const i = thumbSlots.queue.indexOf(start)
      if (i >= 0) thumbSlots.queue.splice(i, 1)
    }
  }, [visible, state, base, path, at])
  if (!visible) {
    return jsx('div', { className: 'ce-vthumb is-empty', style: { width: w + 'px', height: h + 'px' } }, 'ph')
  }
  if (state === 'ok' && src) {
    return jsx('img', { className: 'ce-vthumb', src, width: w, height: h, alt: '', draggable: false }, 'img')
  }
  return jsx(
    'div',
    { className: 'ce-vthumb is-icon', style: { width: w + 'px', height: h + 'px' } },
    jsx(Codicon, { name: 'film', size: '0.9rem' }, 'ic')
  )
}

/** 動画ピッカー本体（一覧・検索・プレビュー・10 秒試聴・確定）。inline はパネル内、dialog は Dialog 内。 */
function VideoPicker({
  ctx,
  mediaBase,
  videos,
  loading,
  error,
  initialVideo,
  recentVideos,
  onRetry,
  onPick,
  onCancel,
  inline,
}) {
  const [query, setQuery] = useState('')
  const [filterMode, setFilterMode] = useState('all') // all | recent
  const [selectedPath, setSelectedPath] = useState(initialVideo || '')
  const [focusIndex, setFocusIndex] = useState(-1)
  const [scrollTop, setScrollTop] = useState(0)
  const [viewportH, setViewportH] = useState(300)
  const [previewCollapsed, setPreviewCollapsed] = useState(false)
  const [playing, setPlaying] = useState(false)
  const [muted, setMuted] = useState(true) // 初期は無音（音声は明示操作）
  const [previewTime, setPreviewTime] = useState(0)
  const [previewErr, setPreviewErr] = useState(false)
  const searchRef = useRef(null)
  const listWrapRef = useRef(null)
  const itemRefs = useRef(new Map())
  const videoRef = useRef(null)
  const timerRef = useRef(null)
  const selectedPathRef = useRef(selectedPath)
  selectedPathRef.current = selectedPath

  const recentKey = (recentVideos || []).join('\u0000')
  const list = useMemo(
    () => filterVideoChoices(videos, { query, mode: filterMode, recent: recentVideos }),
    [videos, query, filterMode, recentKey]
  )
  const selected =
    (videos || []).find((m) => m && m.path === selectedPath) ||
    (list || []).find((m) => m && m.path === selectedPath) ||
    null

  const stopTimer = () => {
    if (timerRef.current) {
      try {
        timerRef.current()
      } catch (e) {
        /* noop */
      }
      timerRef.current = null
    }
  }
  const stopPreview = (release) => {
    stopTimer()
    const v = videoRef.current
    if (v) {
      try {
        v.pause()
      } catch (e) {
        /* noop */
      }
      if (release) {
        try {
          v.removeAttribute('src')
          if (typeof v.load === 'function') v.load()
        } catch (e) {
          /* noop */
        }
      }
    }
    setPlaying(false)
  }

  // 開いたら検索にフォーカス
  useEffect(() => {
    const el = searchRef.current
    if (el && typeof el.focus === 'function') {
      try {
        el.focus()
      } catch (e) {
        /* noop */
      }
    }
    return () => {
      stopPreview(true)
    }
  }, [])

  // 一覧ビューポートの高さを実測（ResizeObserver）
  useEffect(() => {
    const el = listWrapRef.current
    if (!el || typeof ResizeObserver === 'undefined') return undefined
    const ro = new ResizeObserver(() => {
      const h = el.clientHeight || 0
      if (h > 0) setViewportH(h)
    })
    try {
      ro.observe(el)
    } catch (e) {
      /* noop */
    }
    return () => {
      try {
        ro.disconnect()
      } catch (e) {
        /* noop */
      }
    }
  }, [])

  // 候補を選ぶ（再生はしない・候補変更で再生停止＋ソース解放）
  const selectCandidate = (path, index) => {
    if (selectedPathRef.current !== path) {
      stopPreview(true)
      setMuted(true)
      setPreviewErr(false)
      setPreviewTime(0)
    }
    setSelectedPath(path)
    if (typeof index === 'number' && index >= 0) setFocusIndex(index)
  }

  const scrollForIndex = (i) => {
    const rowTop = i * PICKER_ROW_H
    const rowBottom = rowTop + PICKER_ROW_H
    let next = scrollTop
    if (rowTop < scrollTop) next = rowTop
    else if (rowBottom > scrollTop + viewportH) next = Math.max(0, rowBottom - viewportH)
    if (next !== scrollTop) setScrollTop(next)
    return next
  }

  const focusFromSearch = () => {
    if (!list.length) return
    const selIdx = list.findIndex((m) => m.path === selectedPathRef.current)
    const i = selIdx >= 0 ? selIdx : 0
    setFocusIndex(i)
    setScrollTop((prev) => {
      const rowTop = i * PICKER_ROW_H
      const rowBottom = rowTop + PICKER_ROW_H
      if (rowTop < prev) return rowTop
      if (rowBottom > prev + viewportH) return Math.max(0, rowBottom - viewportH)
      return prev
    })
  }

  const moveFocus = (delta) => {
    const n = list.length
    if (!n) return
    const i =
      focusIndex < 0
        ? delta > 0
          ? 0
          : n - 1
        : Math.max(0, Math.min(n - 1, focusIndex + delta))
    setFocusIndex(i)
    setScrollTop((prev) => {
      const rowTop = i * PICKER_ROW_H
      const rowBottom = rowTop + PICKER_ROW_H
      if (rowTop < prev) return rowTop
      if (rowBottom > prev + viewportH) return Math.max(0, rowBottom - viewportH)
      return prev
    })
  }

  // フォーカス対象行を DOM に保持しフォーカスする
  useEffect(() => {
    if (focusIndex < 0) return
    const el = itemRefs.current.get(focusIndex)
    if (el && typeof el.focus === 'function') {
      try {
        el.focus()
      } catch (e) {
        /* noop */
      }
    }
  }, [focusIndex, scrollTop, list.length])

  const startTrial = () => {
    const v = videoRef.current
    if (!v || !selected) return
    if (playing) {
      stopPreview(false)
      return
    }
    setPreviewErr(false)
    try {
      v.muted = true
      setMuted(true)
      try {
        v.currentTime = 0
      } catch (e) {
        /* noop */
      }
      const p = v.play()
      if (p && typeof p.catch === 'function') p.catch(() => setPreviewErr(true))
      setPlaying(true)
      stopTimer()
      if (ctx && typeof ctx.setTimeout === 'function') {
        timerRef.current = ctx.setTimeout(() => {
          timerRef.current = null
          stopPreview(false)
        }, PICKER_TRIAL_MS)
      }
    } catch (e) {
      setPreviewErr(true)
    }
  }

  const toggleMuted = () => {
    const v = videoRef.current
    const next = !muted
    setMuted(next)
    if (v) {
      try {
        v.muted = next
      } catch (e) {
        /* noop */
      }
    }
  }

  const rows = useMemo(() => {
    const total = list.length
    const firstVisible = Math.max(0, Math.floor(scrollTop / PICKER_ROW_H))
    const visibleCount = Math.max(1, Math.ceil(viewportH / PICKER_ROW_H))
    let start = Math.max(0, Math.min(total, firstVisible - 1))
    let end = Math.min(total, firstVisible + visibleCount + 2)
    if (focusIndex >= 0 && total > 0) {
      if (focusIndex < start) start = focusIndex
      if (focusIndex >= end) end = Math.min(total, focusIndex + 1)
    }
    return { total, start, end, firstVisible, visibleCount }
  }, [list, scrollTop, viewportH, focusIndex])

  const visibleFrom = rows.firstVisible - 1
  const visibleTo = rows.firstVisible + rows.visibleCount + 1

  const onPickerKeyDown = (e) => {
    // ピッカー内のキーはエディタの再生・削除等へ伝播させない
    e.stopPropagation()
    if (e.key === 'Escape') {
      e.preventDefault()
      onCancel()
      return
    }
    const tag = String((e.target && e.target.tagName) || '').toLowerCase()
    const inSearch = tag === 'input'
    if (e.key === 'ArrowDown') {
      e.preventDefault()
      if (inSearch) {
        // 検索から ↓: 現在の候補（無ければ先頭）へフォーカスを移す
        focusFromSearch()
      } else {
        moveFocus(focusIndex < 0 ? 1 : 1)
      }
    } else if (e.key === 'ArrowUp') {
      e.preventDefault()
      if (focusIndex >= 0) moveFocus(-1)
    } else if (e.key === 'Home' && !inSearch) {
      e.preventDefault()
      setFocusIndex(0)
    } else if (e.key === 'End' && !inSearch) {
      e.preventDefault()
      if (list.length) {
        setFocusIndex(list.length - 1)
        setScrollTop(Math.max(0, list.length * PICKER_ROW_H - viewportH))
      }
    } else if ((e.key === 'Enter' || e.key === ' ') && !inSearch && focusIndex >= 0 && list[focusIndex]) {
      e.preventDefault()
      selectCandidate(list[focusIndex].path, focusIndex)
    }
  }

  const rowEls = []
  for (let i = rows.start; i < rows.end; i++) {
    const m = list[i]
    const active = m.path === selectedPath
    const focused = i === focusIndex
    rowEls.push(
      jsxs('div', {
          id: 'ce-vrow-' + i,
          'data-path': m.path,
          role: 'option',
          'aria-selected': active,
          tabIndex: focused ? 0 : -1,
          className: 'ce-vrow' + (active ? ' is-selected' : '') + (focused ? ' is-focused' : ''),
          style: { height: PICKER_ROW_H + 'px' },
          ref: (el) => {
            if (el) itemRefs.current.set(i, el)
            else itemRefs.current.delete(i)
          },
          onClick: () => selectCandidate(m.path, i), children: [
          jsx(VideoThumb, {
            base: mediaBase,
            path: m.path,
            at: thumbAtFor(m.duration || 0),
            width: PICKER_THUMB_W,
            height: PICKER_THUMB_H,
            visible: i >= visibleFrom && i <= visibleTo,
          }, 'thumb'),
          jsxs(
            'div',
            { className: 'ce-vbody', children: [
              jsx('div', { className: 'ce-vname', children: m.name || baseName(m.path) }),
              jsx('div', {
                className: 'ce-vmeta',
                children: [folderName(m.path), fmtMtime(m.mtime), m.duration ? `${Math.round(Number(m.duration))}秒` : '']
                  .filter(Boolean)
                  .join(' ・ '),
              }),
            ] },
            'body'
          ),
          active ? jsx(Codicon, { name: 'check', size: '0.875rem', className: 'ce-vcheck' }, 'check') : null,
        ] }, 'row-' + m.path)
    )
  }

  const previewNode = selected
    ? jsxs('div', { className: 'ce-vprev', children: [
          previewCollapsed
            ? null
            : jsxs(
                'div',
                { className: 'ce-vstage', children: [
                  jsx(
                    'video',
                    {
                      ref: videoRef,
                      src: videoStreamUrl(mediaBase, selected.path) || undefined,
                      playsInline: true,
                      muted: muted,
                      onTimeUpdate: (e) => {
                        setPreviewTime(Number(e.target.currentTime || 0))
                      },
                      onEnded: () => setPlaying(false),
                      onError: () => {
                        setPreviewErr(true)
                        setPlaying(false)
                      },
                    },
                    'video'
                  ),
                  previewErr
                    ? jsx('div', { className: 'ce-vpreverr', role: 'alert', children: 'この動画はプレビューできません（採用はできます）' }, 'err')
                    : null,
                ] }),
          jsxs(
            'div',
            { className: 'ce-vprevctl', children: [
              jsx(Button, { size: 'xs', variant: 'secondary', disabled: previewErr, onClick: startTrial, children: playing ? '停止' : '10秒試聴' }, 'trial'),
              jsx(Button, { size: 'xs', variant: 'ghost', onClick: toggleMuted, children: muted ? '音声を出す' : '無音に戻す' }, 'mute'),
              jsx('input', {
                type: 'range',
                className: 'ce-vrange',
                min: 0,
                max: 100,
                step: 0.1,
                value: Math.max(0, Math.min(100, previewTime)),
                'aria-label': '試聴位置',
                onChange: (e) => {
                  const v = videoRef.current
                  const next = Number(e.target.value)
                  setPreviewTime(next)
                  if (v) {
                    try {
                      v.currentTime = next
                    } catch (err) {
                      /* noop */
                    }
                  }
                },
              }, 'seek'),
              jsx('span', { className: 'ce-vtime', children: `${Number(previewTime).toFixed(1)}s` }, 'time'),
              jsx(Button, { size: 'xs', variant: 'ghost', onClick: () => setPreviewCollapsed((c) => !c), children: previewCollapsed ? 'プレビューを開く' : 'プレビューをたたむ' }, 'collapse'),
            ] },
            'ctl'
          ),
          jsx('div', { className: 'ce-vprevinfo', children: selected.name || baseName(selected.path) }, 'info')
        ] })
    : jsx('div', { className: 'ce-vprev is-empty', children: '動画を選ぶとプレビューが表示されます' }, 'empty')

  const listArea = loading
    ? jsx('div', { className: 'ce-vnotice', children: '動画一覧を読み込み中…' }, 'loading')
    : error
      ? jsxs('div', { className: 'ce-vnotice', children: [
          jsx('div', { children: '動画一覧を読み込めませんでした' }),
          jsx(Button, { size: 'xs', variant: 'secondary', onClick: onRetry, children: '再試行' }, 'retry'),
        ] }, 'error')
      : !(videos || []).length
        ? jsx('div', { className: 'ce-vnotice', children: '動画が見つかりません' }, 'empty')
        : !list.length
          ? jsxs('div', { className: 'ce-vnotice', children: [
              jsx('div', { children: '検索条件に合う動画がありません' }),
              jsx(Button, { size: 'xs', variant: 'secondary', onClick: () => { setQuery(''); setFilterMode('all') }, children: '検索をクリア' }, 'clear'),
              filterMode === 'recent'
                ? jsx(Button, {
                    size: 'xs',
                    variant: 'secondary',
                    onClick: () => { setQuery(''); setFilterMode('all'); setFocusIndex(-1); setScrollTop(0) },
                    children: 'すべての動画を表示',
                  }, 'allbtn')
                : null,
            ] }, 'noresult')
          : jsxs('div', { className: 'ce-vlistwrap', ref: listWrapRef, onScroll: (e) => setScrollTop(Number(e.target.scrollTop || 0)), children: [
              rows.start > 0 ? jsx('div', { style: { height: rows.start * PICKER_ROW_H + 'px' } }, 'sp-top') : null,
              jsx('div', { className: 'ce-vlistbox', role: 'listbox', 'aria-label': '動画候補', children: rowEls }, 'rows'),
              rows.end < rows.total ? jsx('div', { style: { height: (rows.total - rows.end) * PICKER_ROW_H + 'px' } }, 'sp-bot') : null,
            ] })

  const searchBar = jsxs('div', { className: 'ce-vsearch', children: [
      inline
        ? jsx(Button, { size: 'xs', variant: 'ghost', onClick: onCancel, children: '← 戻る' }, 'back')
        : null,
      jsx(
        SearchField,
        {
          value: query,
          onChange: (v) => {
            setQuery(v)
            setFocusIndex(-1)
            setScrollTop(0)
          },
          placeholder: '動画を検索（名前・パス）',
          'aria-label': '動画を検索',
          inputRef: searchRef,
          escapeClears: false,
          variant: 'box',
          containerClassName: 'ce-vsearchfield',
          onKeyDown: (e) => {
            if (e.key === 'ArrowDown') {
              e.preventDefault()
              focusFromSearch()
            } else if (e.key === 'Enter' && focusIndex >= 0 && list[focusIndex]) {
              e.preventDefault()
              selectCandidate(list[focusIndex].path, focusIndex)
            }
          },
        },
        'search'
      ),
      jsxs('div', { className: 'ce-vtabs', children: [
        jsx(Button, {
          size: 'xs',
          variant: filterMode === 'all' ? 'primary' : 'ghost',
          onClick: () => { setFilterMode('all'); setFocusIndex(-1) },
          children: 'すべて',
        }, 'all'),
        jsx(Button, {
          size: 'xs',
          variant: filterMode === 'recent' ? 'primary' : 'ghost',
          onClick: () => { setFilterMode('recent'); setFocusIndex(-1) },
          children: '最近使った動画',
        }, 'recent'),
      ] }, 'tabs'),
      jsx('div', { className: 'ce-vhint', children: '名前・パスで検索（例: ケイン）。全角/半角は区別しません' }, 'hint')
    ] })

  const footer = jsxs('div', { className: 'ce-vfoot', children: [
      jsx('span', { className: 'ce-vpickinfo', children: selected ? selected.name || baseName(selected.path) : '未選択' }, 'sel'),
      jsx('span', { className: 'ce-grow' }, 'grow'),
      jsx(Button, { size: 'xs', variant: 'ghost', onClick: onCancel, children: inline ? 'キャンセル' : 'キャンセル' }, 'cancel'),
      jsx(Button, { size: 'xs', variant: 'primary', disabled: !selected, onClick: () => selected && onPick(selected), children: 'この動画を使う' }, 'ok'),
    ] })

  const body = inline
    ? jsxs('div', { className: 'ce-picker is-inline', role: 'region', 'aria-label': '元動画を選ぶ', onKeyDown: onPickerKeyDown, children: [
          searchBar,
          jsx('div', { className: 'ce-vinline-prev', children: previewNode }, 'prev'),
          jsx(ScrollArea, { className: 'ce-vlist', children: listArea }, 'list'),
          footer,
        ] })
    : jsxs('div', { className: 'ce-picker is-dialog', role: 'region', 'aria-label': '元動画を選ぶ', onKeyDown: onPickerKeyDown, children: [
          searchBar,
          jsxs('div', { className: 'ce-pksplit', children: [
            jsx('div', { className: 'ce-vleft', children: jsx(ScrollArea, { className: 'ce-vlist', children: listArea }, 'list') }, 'left'),
            jsx('div', { className: 'ce-vright', children: previewNode }, 'right'),
          ] }, 'split'),
          footer,
        ] })
  return body
}

/* ------------------------------------------------------------------ 音声（TTS）設定 */

// 非同期起動（POST /tts/start）後の状態ポーリング間隔。ゲートウェイの 60 秒上限を避けるため同期待ちしない
const TTS_START_POLL_MS = 1500
const TTS_PROVIDER_LABELS = {
  'irodori-openai': 'Irodori-TTS',
  'irodori-cpu': 'Irodori CPU（内蔵）',
  qwen3tts: 'Qwen3-TTS（ローカル）',
  openai: 'OpenAI互換',
  voicevox: 'VOICEVOX',
}
const TTS_TEMPLATES_CLIENT = {
  'irodori-openai': {
    id: 'irodori-openai', kind: 'irodori-openai', name: 'Irodori-TTS',
    base_url: 'http://127.0.0.1:8088', model: 'irodori-tts', api_key_env: '', enabled: true, supports_speed: true, coming_soon: false,
  },
  'irodori-cpu': {
    id: 'irodori-cpu', kind: 'irodori-openai', name: 'Irodori CPU（内蔵）',
    base_url: '', model: 'irodori-tts-v5-mf', api_key_env: '', enabled: true, supports_speed: true, coming_soon: false,
  },
  qwen3tts: {
    id: 'qwen3tts', kind: 'qwen3tts', name: 'Qwen3-TTS（ローカル）',
    base_url: 'http://127.0.0.1:8140/v1/tts', model: '', api_key_env: '', enabled: true, supports_speed: false, coming_soon: false,
  },
  openai: {
    id: 'openai', kind: 'openai', name: 'OpenAI互換カスタム',
    base_url: 'http://127.0.0.1:8000/v1', model: 'tts-1', api_key_env: '', enabled: true, supports_speed: false, coming_soon: false,
  },
  voicevox: {
    id: 'voicevox', kind: 'voicevox', name: 'VOICEVOX',
    base_url: '', model: '', api_key_env: '', enabled: false, coming_soon: true,
  },
}

/** ヘッダーの声チップ文言。旧 meta.voice/instruct も表示互換。 */
function voiceChipLabel(meta) {
  const m = meta && typeof meta === 'object' ? meta : {}
  const t = m.tts && typeof m.tts === 'object' ? m.tts : null
  if (t && t.providerId) {
    const pname = TTS_PROVIDER_LABELS[t.providerId] || String(t.providerId)
    let v = ''
    if (t.voice_mode === 'caption') v = String(t.voice_caption || '')
    else if (t.voice_mode === 'ref') v = baseName(t.ref_wav || '')
    else v = String(t.voice || '')
    if (!v && t.instruct) v = String(t.instruct)
    return `声: ${pname}${v ? ' / ' + v : ''}`
  }
  if (m.voice) return `声: Qwen3-TTS（ローカル） / ${String(m.voice)}`
  return '声: 未設定'
}

function ttsFormFromMeta(meta) {
  const m = meta && typeof meta === 'object' ? meta : {}
  const t = m.tts && typeof m.tts === 'object' ? m.tts : null
  if (t && t.providerId) {
    return {
      providerId: String(t.providerId),
      model: String(t.model || ''),
      voice_mode: t.voice_mode || 'id',
      voice: String(t.voice || ''),
      voice_caption: String(t.voice_caption || ''),
      style_caption: String(t.style_caption || ''),
      speed: t.speed === undefined || t.speed === null ? '1' : String(t.speed),
      ref_wav: String(t.ref_wav || ''),
      instruct: String(t.instruct || ''),
    }
  }
  if (m.voice) {
    return {
      providerId: 'qwen3tts', model: '', voice_mode: 'id',
      voice: String(m.voice || ''), voice_caption: '', style_caption: '',
      speed: '1', ref_wav: '', instruct: String(m.instruct || ''),
    }
  }
  return {
    providerId: '', model: '', voice_mode: 'id', voice: '',
    voice_caption: '', style_caption: '', speed: '1', ref_wav: '', instruct: '',
  }
}

function ttsCommandToInput(v) {
  if (Array.isArray(v)) {
    if (!v.length) return ''
    try { return JSON.stringify(v) } catch (e) { return '' }
  }
  return String(v || '')
}

function ttsCommandFromInput(v) {
  const text = String(v || '').trim()
  if (!text) return []
  if (text.startsWith('[')) {
    try {
      const arr = JSON.parse(text)
      if (Array.isArray(arr)) return arr.map((x) => String(x))
    } catch (e) { /* fall through: server rejects/parses as string */ }
  }
  return text
}

function ttsStartTimeoutOf(provider, form) {
  const p = provider || {}
  const lc = p.lifecycle || {}
  const raw = form && form.start_timeout_seconds !== undefined && String(form.start_timeout_seconds).trim() !== ''
    ? form.start_timeout_seconds
    : (provider ? (lc.start_timeout_seconds !== undefined ? lc.start_timeout_seconds : p.start_timeout_seconds) : undefined)
  const val = Number(raw)
  if (!Number.isFinite(val) || val < 1) return 300
  return Math.min(600, Math.max(1, Math.round(val)))
}

function ttsIsCpu(provider, form?) {
  return Boolean((provider && provider.id === 'irodori-cpu') || (form && form.id === 'irodori-cpu'))
}

function ttsLifecycleInfo(provider, form?) {
  const p = provider || {}
  const lc = p.lifecycle || {}
  const cpu = ttsIsCpu(provider, form)
  let hasStart
  let hasStop
  if (form && !cpu) {
    hasStart = String(form.start_command || '').trim() !== ''
    hasStop = String(form.stop_command || '').trim() !== ''
  } else {
    hasStart = Boolean(lc.has_start_command !== undefined ? lc.has_start_command : (Array.isArray(p.start_command) && p.start_command.length))
    hasStop = Boolean(lc.has_stop_command !== undefined ? lc.has_stop_command : (Array.isArray(p.stop_command) && p.stop_command.length))
    if (cpu) { hasStart = true; hasStop = true }
  }
  const starting = lc.starting === true || p.starting === true
  const configured = cpu || hasStart || hasStop || starting
  const running = lc.running === true || p.running === true
  if (!configured) {
    return { configured: false, hasStart: false, hasStop: false, running: null, starting: false, state: 'unset', label: '未設定' }
  }
  if (starting) {
    return { configured: true, hasStart, hasStop, running: false, starting: true, state: 'starting', label: '起動中…' }
  }
  if (running) {
    return { configured: true, hasStart, hasStop, running: true, starting: false, state: 'running', label: '起動中' }
  }
  return {
    configured: true, hasStart, hasStop, running: false, starting: false, state: 'stopped',
    label: hasStart ? '停止中（必要時に起動）' : '停止中',
  }
}

function ttsWillWaitStart(provider, form) {
  const p = provider || {}
  const lc = p.lifecycle || {}
  if (!p || (!p.id && !form)) return false
  const running = lc.running === true || p.running === true
  if (ttsIsCpu(provider, form)) return !running
  if ((lc.starting === true || p.starting === true) && !running) return true
  const hasStart = form
    ? String(form.start_command || '').trim() !== ''
    : Boolean(lc.has_start_command !== undefined ? lc.has_start_command : (Array.isArray(p.start_command) && p.start_command.length))
  if (!hasStart) return false
  return !running
}

function ttsWaitOrFallback(provider, form, fallback) {
  if (ttsWillWaitStart(provider, form)) return `サーバーを起動中…（最大${ttsStartTimeoutOf(provider, form)}秒）`
  return fallback
}

function ttsDetailForm(provider) {
  const p = provider || {}
  const lc = p.lifecycle || {}
  return {
    id: String(p.id || ''),
    kind: String(p.kind || p.id || ''),
    name: String(p.name || ''),
    base_url: String(p.base_url || ''),
    model: String(p.model || ''),
    api_key_env: String(p.api_key_env || ''),
    enabled: Boolean(p.enabled),
    supports_speed: Boolean(p.supports_speed),
    start_command: ttsCommandToInput(p.start_command),
    stop_command: ttsCommandToInput(p.stop_command),
    start_timeout_seconds: String(p.start_timeout_seconds !== undefined ? p.start_timeout_seconds : (lc.start_timeout_seconds !== undefined ? lc.start_timeout_seconds : 300)),
    idle_stop_seconds: String(p.idle_stop_seconds !== undefined ? p.idle_stop_seconds : (lc.idle_stop_seconds !== undefined ? lc.idle_stop_seconds : 600)),
    coming_soon: Boolean(p.coming_soon),
  }
}

function ttsDetailPayload(form) {
  return {
    id: form.id,
    kind: form.kind,
    name: String(form.name || '').trim(),
    base_url: String(form.base_url || '').trim(),
    model: String(form.model || '').trim(),
    api_key_env: String(form.api_key_env || '').trim(),
    enabled: Boolean(form.enabled),
    supports_speed: Boolean(form.supports_speed),
    start_command: ttsCommandFromInput(form.start_command),
    stop_command: ttsCommandFromInput(form.stop_command),
    start_timeout_seconds: Number(String(form.start_timeout_seconds === '' || form.start_timeout_seconds === undefined ? 300 : form.start_timeout_seconds)),
    idle_stop_seconds: Number(String(form.idle_stop_seconds === '' || form.idle_stop_seconds === undefined ? 600 : form.idle_stop_seconds)),
  }
}

function ttsDetailDirty(form, base) {
  if (!form || !base) return false
  return ['name', 'base_url', 'model', 'api_key_env', 'enabled', 'supports_speed', 'start_command', 'stop_command', 'start_timeout_seconds', 'idle_stop_seconds'].some((k) => {
    const boolKeys = k === 'enabled' || k === 'supports_speed'
    const a = boolKeys ? Boolean(form[k]) : String(form[k] === undefined ? '' : form[k]).trim()
    const b = boolKeys ? Boolean(base[k]) : String(base[k] === undefined ? '' : base[k]).trim()
    return a !== b
  })
}

/** 接続テスト結果を照合するための設定シグネチャ（接続先・モデル・認証名・種類）。 */
function ttsProbeSignature(provider) {
  const p = provider || {}
  return JSON.stringify({
    id: String(p.id || p.kind || ''),
    kind: String(p.kind || p.id || ''),
    base_url: String(p.base_url || '').trim(),
    model: String(p.model || '').trim(),
    api_key_env: String(p.api_key_env || '').trim(),
  })
}

function ttsSortDeep(v) {
  if (Array.isArray(v)) return v.map(ttsSortDeep)
  if (v && typeof v === 'object') {
    const out = {}
    for (const k of Object.keys(v).sort()) {
      if (v[k] !== undefined) out[k] = ttsSortDeep(v[k])
    }
    return out
  }
  return v
}

function ttsMetaEqual(a: CutlineTts | null | undefined, b: CutlineTts | null | undefined): boolean {
  return JSON.stringify(ttsSortDeep(a || null)) === JSON.stringify(ttsSortDeep(b || null))
}

function ttsKindLabel(kind) {
  if (kind === 'irodori-openai') return 'Irodori'
  if (kind === 'qwen3tts') return 'Qwen'
  if (kind === 'openai') return 'OpenAI互換'
  if (kind === 'voicevox') return 'VOICEVOX'
  return String(kind || '')
}

function ttsVoiceSummary(form, provider) {
  if (!form || !form.providerId) return ''
  const kind = provider && provider.kind ? provider.kind : form.providerId
  if (kind === 'qwen3tts') return String(form.voice || form.instruct || '')
  if (kind === 'irodori-openai') {
    if (form.voice_mode === 'caption') return String(form.voice_caption || '')
    if (form.voice_mode === 'ref') return baseName(form.ref_wav || '') || String(form.voice || '')
    return String(form.voice || '')
  }
  return String(form.voice || '')
}

/** 下書きの声フォーム → meta.tts（サーバの sanitize と同じ項目だけ）。エラーは string を返す。 */
function buildTtsMeta(form, provider) {
  if (!form || !form.providerId) return { error: 'この台本で使う声を選択してください' }
  if (!provider) return { error: '音声プロバイダが未設定です。プロバイダを管理から設定してください' }
  if (provider.coming_soon) return { error: 'VOICEVOX は今後対応予定です' }
  if (!provider.configured) return { error: 'プロバイダが未設定です。保存してから「この台本で使う」を押してください' }
  if (!provider.enabled) return { error: 'このプロバイダは無効です。詳細で有効にして保存してください' }
  const kind = provider.kind || form.providerId
  const model = String(provider.model || form.model || '').trim()
  if (kind === 'qwen3tts') {
    return {
      value: {
        providerId: 'qwen3tts',
        model: '',
        voice_mode: 'id',
        voice: String(form.voice || '').trim() || 'Ono_Anna',
        ...(String(form.instruct || '').trim() ? { instruct: String(form.instruct).trim() } : {}),
      },
    }
  }
  const speedRaw = Number(form.speed === '' || form.speed === undefined || form.speed === null ? 1 : form.speed)
  const speedChecked = kind === 'irodori-openai' || (kind === 'openai' && Boolean(provider.supports_speed))
  if (speedChecked && (!Number.isFinite(speedRaw) || speedRaw <= 0)) return { error: '速度は正の数値で指定してください' }
  const speed = speedChecked ? speedRaw : 1
  if (kind === 'irodori-openai') {
    if (provider.id === 'irodori-cpu') {
      const v = String(form.voice || '').trim()
      if (!v) return { error: '声IDを入力してください（登録済みの声）' }
      return {
        value: {
          providerId: 'irodori-cpu', model: model || provider.model || 'irodori-tts-v5-mf',
          voice_mode: 'id', voice: v, speed,
        },
      }
    }
    const mode = form.voice_mode || 'id'
    const out: Record<string, unknown> = { providerId: 'irodori-openai', model: model || 'irodori-tts', voice_mode: mode, speed }
    if (mode === 'caption') {
      const cap = String(form.voice_caption || '').trim()
      if (!cap) return { error: '声の特徴を文章で入力してください' }
      out.voice = 'none'
      out.voice_caption = cap
      if (String(form.style_caption || '').trim()) out.style_caption = String(form.style_caption).trim()
    } else if (mode === 'ref') {
      const ref = String(form.ref_wav || '').trim()
      if (!ref) return { error: '参照音声のパスを入力してください' }
      // 声の指定は択一: 参照音声モードでは声IDを送らない（voice: none + ref_wav のみ）
      out.voice = 'none'
      out.ref_wav = ref
      if (String(form.style_caption || '').trim()) out.style_caption = String(form.style_caption).trim()
    } else {
      const v = String(form.voice || '').trim()
      if (!v) return { error: '声IDを入力してください' }
      out.voice = v
      if (String(form.style_caption || '').trim()) out.style_caption = String(form.style_caption).trim()
    }
    return { value: out }
  }
  const v = String(form.voice || '').trim()
  if (!v) return { error: '声IDを入力してください' }
  const outOpenAi: Record<string, unknown> = { providerId: 'openai', model: model || 'tts-1', voice_mode: 'id', voice: v }
  // 速度は対応が確認できた接続先（provider.supports_speed=true）だけ送る
  if (provider.supports_speed) outOpenAi.speed = speed
  return { value: outOpenAi }
}

/** プロバイダ詳細の「試聴」用（未保存設定の疎通確認。台本の声は使わない）。 */
/** 詳細の試聴は台本の声ではない疎通確認用のサンプル音声（未取得の声IDを決め打ちしない）。 */
function ttsDetailProbeMeta(kind, form, voices) {
  if (kind === 'qwen3tts') return { voice_mode: 'id', voice: 'Ono_Anna', instruct: '' }
  if (form && form.id === 'irodori-cpu') {
    const list = Array.isArray(voices) ? voices : []
    const first = list.find((v) => v && v.id && v.id !== 'none') || list[0]
    return { voice_mode: 'id', voice: String((first && first.id) || 'qwen-ref'), speed: 1.0 }
  }
  if (kind === 'irodori-openai') {
    // 声ID一覧に依存せず、固定のサンプル声キャプションで合成確認する
    return { voice_mode: 'caption', voice: 'none', voice_caption: '落ち着いた声', speed: 1.0 }
  }
  const first = voices && voices.length && voices[0].id ? String(voices[0].id) : 'alloy'
  return { voice_mode: 'id', voice: first, ...(form && form.supports_speed ? { speed: 1.0 } : {}) }
}

/** API のエラー応答から表示文言を作る。サーバーの detail（error.message 等）も状態表示に含める。 */
function ttsErrorWithDetail(resp, fallback) {
  const base = String((resp && resp.message) || fallback || '').trim()
  let detail = ''
  if (resp && resp.detail !== undefined && resp.detail !== null) {
    if (typeof resp.detail === 'string') detail = resp.detail.trim()
    else if (typeof resp.detail === 'object') {
      const err = resp.detail.error
      if (err && typeof err === 'object' && err.message) detail = String(err.message).trim()
      else if (typeof err === 'string') detail = err.trim()
      else if (resp.detail.message) detail = String(resp.detail.message).trim()
      else {
        try { detail = JSON.stringify(resp.detail) } catch (e) { detail = String(resp.detail) }
      }
    } else detail = String(resp.detail).trim()
  }
  if (!detail) return base || String(fallback || '')
  if (!base) return detail
  if (base.includes(detail)) return base
  return base + ' — ' + detail
}

function TtsPanel({ ctx, meta, docKey, rootSizeW, canApply, docDirty, onClose, onApply }) {
  const nWidth = Number(rootSizeW) || 0
  const wide = !(nWidth > 0 && nWidth < PICKER_SPLIT_W) // 760px 以上（未計測時は wide 扱い）
  const compact = nWidth > 0 && nWidth < 520 // パネル実効幅で判定（ウィンドウ幅ではない）
  const [providers, setProviders] = useState([])
  const [providersLoading, setProvidersLoading] = useState(true)
  const [providersErr, setProvidersErr] = useState('')
  const [providersRev, setProvidersRev] = useState(0)
  const [providersNonce, setProvidersNonce] = useState(0)
  const [step, setStep] = useState('use') // narrow: use | list | detail
  const [selectedId, setSelectedId] = useState('')
  const [voiceForm, setVoiceForm] = useState(() => ttsFormFromMeta(meta))
  const [applyInfo, setApplyInfo] = useState({ state: 'idle', message: '', meta: null })
  const [voiceTouched, setVoiceTouched] = useState(false)
  const [voicePreview, setVoicePreview] = useState({ state: 'idle', message: '', url: '', playing: false })
  const [voicesState, setVoicesState] = useState({ providerId: '', loading: false, supported: false, voices: [], error: '' })
  const [detailForm, setDetailForm] = useState(null)
  const [detailBase, setDetailBase] = useState(null)
  const [detailTest, setDetailTest] = useState({ state: 'idle', message: '未確認' })
  const [detailPreview, setDetailPreview] = useState({ state: 'idle', message: '', url: '', playing: false })
  const [detailSaveMsg, setDetailSaveMsg] = useState('')
  const [detailSaveErr, setDetailSaveErr] = useState('')
  const [detailSaveBusy, setDetailSaveBusy] = useState(false)
  const [adding, setAdding] = useState(false)
  // 破棄確認: null | {type:'back'|'close'|'touse'|'switch'|'template', pid?}
  const [pendingLeave, setPendingLeave] = useState(null)
  const [testStatesById, setTestStatesById] = useState({})
  const [focusRequest, setFocusRequest] = useState({ id: 0, target: '' })
  const audioRef = useRef(null)
  const detailAudioRef = useRef(null)
  const panelRef = useRef(null)
  const listPaneRef = useRef(null)
  const detailPaneRef = useRef(null)
  const confirmRef = useRef(null)
  const confirmKeepRef = useRef(null)
  const voiceFormRef = useRef(voiceForm)
  voiceFormRef.current = voiceForm
  const detailFormRef = useRef(detailForm)
  detailFormRef.current = detailForm
  const detailBaseRef = useRef(detailBase)
  detailBaseRef.current = detailBase
  const voiceSeqRef = useRef(0)
  const detailSeqRef = useRef(0)
  const focusSeqRef = useRef(0)
  const prevFocusRef = useRef(null)
  const lastFocusBeforeConfirmRef = useRef(null)
  const prevWideRef = useRef(wide)
  const mountedRef = useRef(true)
  const ttsPollRef = useRef({ voice: null, detail: null })
  const cancelTtsPoll = (kind) => {
    const key = kind || ''
    const cancel = key ? ttsPollRef.current[key] : null
    if (!cancel) return
    ttsPollRef.current[key] = null
    try { cancel() } catch (e) { /* noop */ }
  }
  const cancelAllTtsPolls = () => {
    cancelTtsPoll('voice')
    cancelTtsPoll('detail')
  }
  const scheduleTtsPoll = (kind, fn) => {
    cancelTtsPoll(kind)
    const run = () => {
      ttsPollRef.current[kind] = null
      fn()
    }
    if (ctx && typeof ctx.setTimeout === 'function') {
      ttsPollRef.current[kind] = ctx.setTimeout(run, TTS_START_POLL_MS)
    } else {
      const id = setTimeout(run, TTS_START_POLL_MS)
      ttsPollRef.current[kind] = () => clearTimeout(id)
    }
  }
  useEffect(() => () => {
    mountedRef.current = false
    const c1 = ttsPollRef.current.voice
    const c2 = ttsPollRef.current.detail
    ttsPollRef.current.voice = null
    ttsPollRef.current.detail = null
    try { if (c1) c1() } catch (e) { /* noop */ }
    try { if (c2) c2() } catch (e) { /* noop */ }
  }, [])

  const panelFocusables = (): HTMLElement[] => {
    const root = panelRef.current as HTMLElement | null
    if (!root) return []
    return Array.from(root.querySelectorAll('button:not([disabled]), [href], input:not([disabled]), select:not([disabled]), textarea:not([disabled]), [tabindex]:not([tabindex="-1"])') as NodeListOf<HTMLElement>).filter((el) => {
      if (el.getAttribute('aria-hidden') === 'true') return false
      if (el.closest('.ce-tts-confirm') && pendingLeave && !el.closest('.ce-tts-confirm')) return false
      return true
    })
  }
  const focusElement = (el) => {
    if (!el || typeof el.focus !== 'function') return false
    try {
      el.focus({ preventScroll: false })
      return true
    } catch (e) {
      return false
    }
  }
  const focusTarget = (target) => {
    const root = panelRef.current
    if (!root) return
    if (target === 'confirm') {
      const c = confirmRef.current
      const first = c ? c.querySelector('button:not([disabled])') : null
      focusElement(confirmKeepRef.current || first)
      return
    }
    const scope = target === 'detail' ? detailPaneRef.current : target === 'list' ? listPaneRef.current : root.querySelector('.ce-tts-body')
    if (scope) {
      const first = scope.querySelector('button:not([disabled]), select:not([disabled]), input:not([disabled]), textarea:not([disabled]), [href], [tabindex]:not([tabindex="-1"])')
      if (focusElement(first)) return
    }
    const list = panelFocusables()
    if (list.length) focusElement(list[0])
  }
  const requestFocus = (target) => {
    focusSeqRef.current += 1
    setFocusRequest({ id: focusSeqRef.current, target })
  }

  // 開いたら中へフォーカス、閉じたら声チップへ戻す
  useEffect(() => {
    prevFocusRef.current = document.activeElement
    requestFocus('body')
    return () => {
      // 閉じたら声チップへフォーカスを戻す（開く前が別要素でもチップが入口）
      const chip = document.querySelector('.ce-voicechip') as HTMLElement | null
      if (chip && typeof chip.focus === 'function') {
        try { chip.focus() } catch (e) { /* noop */ }
      } else {
        const prev = prevFocusRef.current
        if (prev && prev.isConnected && typeof prev.focus === 'function') {
          try { prev.focus() } catch (e) { /* noop */ }
        }
      }
    }
  }, [])

  useEffect(() => {
    if (!focusRequest.id) return
    focusTarget(focusRequest.target)
  }, [focusRequest.id])

  // 幅の切替で編集中の詳細が隠れないようにする（入力を失わない）
  useEffect(() => {
    if (prevWideRef.current === wide) return
    prevWideRef.current = wide
    if (!wide && detailIsDirty() && step === 'use') {
      setStep('detail')
      requestFocus('detail')
    }
  }, [wide])

  const providerById = (id) => providers.find((p) => p && p.id === id) || null
  const detailSourceFor = (id) => {
    const p = providerById(id)
    if (p && p.configured) return p
    const tpl = TTS_TEMPLATES_CLIENT[id]
    return tpl || p || null
  }
  const selected = providerById(selectedId)
  const currentVoiceProviderId = voiceForm.providerId
  const currentVoiceProvider = providerById(currentVoiceProviderId)

  // プロバイダ一覧を取得
  useEffect(() => {
    let alive = true
    setProvidersLoading(true)
    setProvidersErr('')
    Promise.resolve()
      .then(() => ctx.rest('/tts/providers'))
      .then((r) => {
        if (!alive) return
        if (r && r.ok && Array.isArray(r.providers)) {
          setProviders(r.providers)
          setProvidersRev(Number(r.revision || 0))
          const prefId = selectedId || String((meta && meta.tts && meta.tts.providerId) || '') ||
            (r.providers.find((p) => p && p.configured && !p.coming_soon && p.enabled) || r.providers[0] || {}).id || ''
          setSelectedId(prefId)
          if (!detailFormRef.current) {
            const dp = r.providers.find((p) => p && p.id === prefId)
            if (dp) {
              setDetailForm(ttsDetailForm(dp))
              setDetailBase(ttsDetailForm(dp))
            }
          }
          if (!voiceFormRef.current.providerId) {
            const pref = (meta && meta.tts && meta.tts.providerId) ||
              (r.providers.find((p) => p && p.configured && !p.coming_soon && p.enabled) || {}).id || ''
            if (pref) setVoiceForm((f) => ({ ...f, providerId: pref }))
          }
        } else {
          setProvidersErr('音声プロバイダ一覧を読み込めませんでした')
        }
      })
      .catch((e) => {
        if (alive) setProvidersErr('音声プロバイダ一覧を読み込めませんでした: ' + describeError(e))
      })
      .then(() => {
        if (alive) setProvidersLoading(false)
      })
    return () => {
      alive = false
    }
  }, [providersNonce])

  // メタ（別台本へ切替）に追随して声フォームを作り直す
  const lastDocKeyRef = useRef(docKey)
  useEffect(() => {
    if (lastDocKeyRef.current === docKey) return
    lastDocKeyRef.current = docKey
    cancelAllTtsPolls()
    voiceSeqRef.current += 1
    detailSeqRef.current += 1
    setVoiceForm(ttsFormFromMeta(meta))
    setVoiceTouched(false)
    setApplyInfo({ state: 'idle', message: '', meta: null })
    setVoicePreview({ state: 'idle', message: '', url: '', playing: false })
    setPendingLeave(null)
  }, [docKey])

  // 選択プロバイダの声一覧（対応プロバイダのみ）
  useEffect(() => {
    const p = currentVoiceProvider
    if (!p || p.kind !== 'irodori-openai') {
      setVoicesState({ providerId: '', loading: false, supported: false, voices: [], error: '' })
      return undefined
    }
    let alive = true
    setVoicesState({ providerId: p.id, loading: true, supported: false, voices: [], error: '' })
    Promise.resolve()
      .then(() => ctx.rest('/tts/voices?providerId=' + encodeURIComponent(p.id)))
      .then((r) => {
        if (!alive) return
        setVoicesState({
          providerId: p.id,
          loading: false,
          supported: Boolean(r && r.supported),
          voices: r && Array.isArray(r.voices) ? r.voices : [],
          error: r && r.ok === false ? String(r.message || '声一覧を取得できませんでした') : '',
        })
      })
      .catch(() => {
        if (alive) setVoicesState({ providerId: p.id, loading: false, supported: false, voices: [], error: '声一覧を取得できませんでした' })
      })
    return () => {
      alive = false
    }
  }, [currentVoiceProviderId, providersRev, providersNonce])

  // 音声要素の再生終了
  useEffect(() => {
    const a = audioRef.current
    if (!a) return undefined
    const onEnd = () => setVoicePreview((p) => ({ ...p, state: 'ready', playing: false }))
    const onErr = () => setVoicePreview((p) => ({ ...p, state: 'error', playing: false, message: '試聴を再生できませんでした' }))
    a.addEventListener('ended', onEnd)
    a.addEventListener('error', onErr)
    return () => {
      a.removeEventListener('ended', onEnd)
      a.removeEventListener('error', onErr)
    }
  }, [voicePreview.url])

  useEffect(() => {
    const a = detailAudioRef.current
    if (!a) return undefined
    const onEnd = () => setDetailPreview((p) => ({ ...p, state: 'ready', playing: false }))
    const onErr = () => setDetailPreview((p) => ({ ...p, state: 'error', playing: false, message: '試聴を再生できませんでした' }))
    a.addEventListener('ended', onEnd)
    a.addEventListener('error', onErr)
    return () => {
      a.removeEventListener('ended', onEnd)
      a.removeEventListener('error', onErr)
    }
  }, [detailPreview.url])

  const stopVoiceAudio = () => {
    const a = audioRef.current
    if (a) {
      try { a.pause() } catch (e) { /* noop */ }
    }
    setVoicePreview((p) => ({ ...p, playing: false, state: p.state === 'playing' ? 'ready' : p.state }))
  }
  const stopDetailAudio = () => {
    const a = detailAudioRef.current
    if (a) {
      try { a.pause() } catch (e) { /* noop */ }
    }
    setDetailPreview((p) => ({ ...p, playing: false, state: p.state === 'playing' ? 'ready' : p.state }))
  }

  const updateVoice = (patch) => {
    stopVoiceAudio()
    cancelTtsPoll('voice')
    voiceSeqRef.current += 1 // 以前の入力に対する遅延応答を採用しない
    setVoiceForm((f) => ({ ...f, ...patch }))
    setVoicePreview({ state: 'idle', message: '', url: '', playing: false }) // 入力変更で古いテスト結果を未確認へ戻す
    setApplyInfo({ state: 'idle', message: '', meta: null })
    setVoiceTouched(true)
  }

  const updateDetail = (patch) => {
    stopDetailAudio()
    cancelTtsPoll('detail')
    detailSeqRef.current += 1 // 以前の入力に対する遅延応答（接続テスト/試聴/保存）を採用しない
    setDetailForm((f) => (f ? { ...f, ...patch } : f))
    setDetailTest({ state: 'idle', message: '未確認' }) // 入力変更で古いテスト結果を未確認へ戻す
    setDetailPreview({ state: 'idle', message: '', url: '', playing: false })
    setDetailSaveMsg('')
    setDetailSaveErr('')
  }

  const resetDetailForBase = () => {
    stopDetailAudio()
    cancelTtsPoll('detail')
    detailSeqRef.current += 1
    const base = detailBaseRef.current
    if (base) {
      setDetailForm({ ...base })
      setDetailBase({ ...base })
    }
    setDetailTest({ state: 'idle', message: '未確認' })
    setDetailPreview({ state: 'idle', message: '', url: '', playing: false })
    setDetailSaveMsg('')
    setDetailSaveErr('')
  }

  const selectProvider = (pid) => {
    stopDetailAudio()
    cancelTtsPoll('detail')
    detailSeqRef.current += 1
    const src = detailSourceFor(pid)
    setSelectedId(pid)
    setAdding(false)
    setDetailSaveMsg('')
    setDetailSaveErr('')
    if (src) {
      const f = ttsDetailForm(src)
      setDetailForm(f)
      setDetailBase(ttsDetailForm(src))
    }
    setDetailTest({ state: 'idle', message: '未確認' })
    setDetailPreview({ state: 'idle', message: '', url: '', playing: false })
  }

  const goDetail = (pid) => {
    selectProvider(pid)
    setStep('detail')
    requestFocus('detail')
  }

  /** 詳細フォームの未保存差分は「初期値（detailBase）との差分」だけで判定する。保存直後の成功表示は dirty に数えない。 */
  const detailIsDirty = () => {
    const f = detailFormRef.current
    const b = detailBaseRef.current
    if (!f || !b) return false
    return ttsDetailDirty(f, b)
  }

  const cancelLeave = () => {
    setPendingLeave(null)
    const prev = lastFocusBeforeConfirmRef.current
    if (prev && prev.isConnected && typeof prev.focus === 'function') {
      try { prev.focus() } catch (e) { /* noop */ }
    }
  }

  const askLeave = (type, pid?: string) => {
    lastFocusBeforeConfirmRef.current = document.activeElement
    setPendingLeave({ type, pid: pid || '' })
    requestFocus('confirm')
  }

  const applyTemplate = (pid) => {
    stopDetailAudio()
    cancelTtsPoll('detail')
    detailSeqRef.current += 1
    setAdding(false)
    setSelectedId(pid)
    // 未設定（configured false）のプレースホルダではなくテンプレート既定値（有効・対応速度など）で開始する
    const src = detailSourceFor(pid)
    if (src) {
      const f = ttsDetailForm(src)
      setDetailForm(f)
      setDetailBase(ttsDetailForm(src))
    }
    setDetailTest({ state: 'idle', message: '未確認' })
    setDetailPreview({ state: 'idle', message: '', url: '', playing: false })
    setDetailSaveMsg('')
    setDetailSaveErr('')
    if (!wide) {
      setStep('detail')
      requestFocus('detail')
    } else {
      requestFocus('detail')
    }
  }

  const chooseProvider = (pid) => {
    if (pid === selectedId) {
      setAdding(false)
      if (!wide) { setStep('detail'); requestFocus('detail') }
      else requestFocus('detail')
      return
    }
    if (detailIsDirty()) {
      askLeave('switch', pid)
      return
    }
    if (wide) {
      selectProvider(pid)
      requestFocus('detail')
    } else {
      goDetail(pid)
    }
  }

  const pickTemplate = (pid) => {
    const tpl = TTS_TEMPLATES_CLIENT[pid]
    if (!tpl || tpl.coming_soon) return
    if (detailIsDirty()) {
      askLeave('template', pid)
      return
    }
    applyTemplate(pid)
  }

  const discardPendingAndContinue = () => {
    const pl = pendingLeave
    if (!pl) return
    setPendingLeave(null)
    setAdding(false)
    if (pl.type === 'switch') {
      selectProvider(pl.pid)
      if (!wide) setStep('detail')
      requestFocus('detail')
      return
    }
    if (pl.type === 'template') {
      applyTemplate(pl.pid)
      return
    }
    resetDetailForBase()
    if (pl.type === 'back') {
      setStep('list')
      requestFocus('list')
      return
    }
    if (pl.type === 'touse') {
      setStep('use')
      requestFocus('body')
      return
    }
    // close
    cancelAllTtsPolls()
    voiceSeqRef.current += 1
    stopVoiceAudio()
    onClose()
  }

  const backFromDetail = () => {
    if (detailIsDirty()) {
      askLeave('back')
      return
    }
    setPendingLeave(null)
    setStep('list')
    requestFocus('list')
  }

  const backFromList = () => {
    if (detailIsDirty()) {
      askLeave('touse')
      return
    }
    setPendingLeave(null)
    setStep('use')
    requestFocus('body')
  }

  const topBack = () => {
    stopVoiceAudio()
    stopDetailAudio()
    if (wide) {
      if (detailIsDirty() || voiceTouched) {
        askLeave('close')
        return
      }
      onClose()
      return
    }
    if (step === 'use') {
      if (detailIsDirty() || voiceTouched) {
        askLeave('close')
        return
      }
      onClose()
      return
    }
    if (step === 'list') {
      backFromList()
      return
    }
    backFromDetail()
  }

  // 声の入力検証 + リクエストボディ
  const makeVoiceRequest = () => {
    const p = currentVoiceProvider
    if (!p) return { error: '音声プロバイダを選択してください' }
    const built = buildTtsMeta(voiceForm, p)
    if (built.error) return { error: built.error }
    return { provider: p, tts: built.value }
  }

  const markProviderRunning = (pid, running, startedByUs) => {
    if (!pid) return
    setProviders((list) => (Array.isArray(list) ? list.map((p) => {
      if (!p || p.id !== pid) return p
      const lc = { ...(p.lifecycle || {}), running: Boolean(running) }
      if (running) { lc.starting = false; lc.start_error = '' }
      if (startedByUs !== null && startedByUs !== undefined) lc.started_by_us = Boolean(startedByUs)
      if (running && lc.has_start_command === undefined && Array.isArray(p.start_command)) lc.has_start_command = p.start_command.length > 0
      return {
        ...p, running: Boolean(running), starting: running ? false : Boolean(p.starting),
        start_error: running ? '' : String(p.start_error || ''), lifecycle: lc,
      }
    }) : list))
  }

  const markProviderStarting = (pid, starting, startError) => {
    if (!pid) return
    setProviders((list) => (Array.isArray(list) ? list.map((p) => {
      if (!p || p.id !== pid) return p
      const prevLc = p.lifecycle || {}
      const nextErr = startError !== undefined ? String(startError || '') : (starting ? '' : String(prevLc.start_error || p.start_error || ''))
      const lc = { ...prevLc, starting: Boolean(starting), start_error: nextErr }
      if (starting) {
        lc.running = false
        if (lc.has_start_command === undefined && Array.isArray(p.start_command)) lc.has_start_command = p.start_command.length > 0
      }
      return {
        ...p, running: starting ? false : Boolean(p.running),
        starting: Boolean(starting), start_error: nextErr, lifecycle: lc,
      }
    }) : list))
  }

  /** 停止中（lifecycle あり）なら POST /tts/start → GET /tts/providers を 1.5 秒間隔でポーリングし、
   * running になったら本来の /tts/test・/tts/preview を実行する。単発リクエストで起動を待たない（60秒上限回避）。 */
  const withProviderStarted = (opts) => {
    const seqRef = opts.seqRef
    const seq = opts.seq
    const pid = opts.providerId || (opts.provider && opts.provider.id) || ''
    const alive = () => mountedRef.current && seq === seqRef.current
    if (!pid || !ttsWillWaitStart(opts.provider, opts.form || null)) {
      opts.onReady()
      return
    }
    const startTimeout = ttsStartTimeoutOf(opts.provider, opts.form || null)
    const startedAt = Date.now()
    markProviderStarting(pid, true, '')
    const fail = (message, r) => {
      if (!alive()) return
      cancelTtsPoll(opts.kind)
      const serr = r ? String(r.start_error || (r.state === 'start_failed' ? (r.message || '') : '')) : ''
      markProviderStarting(pid, false, serr)
      opts.onError(message, r || { state: 'unreachable' })
    }
    const poll = () => {
      if (!alive()) return
      scheduleTtsPoll(opts.kind, () => {
        if (!alive()) return
        Promise.resolve()
          .then(() => ctx.rest('/tts/providers'))
          .then((r) => {
            if (!alive()) return
            const list = r && Array.isArray(r.providers) ? r.providers : null
            const p = list ? list.find((x) => x && x.id === pid) : null
            const lc = (p && p.lifecycle) || {}
            const running = Boolean(p && (p.running === true || lc.running === true))
            const starting = p ? Boolean(p.starting === true || lc.starting === true) : false
            const serr = p ? String(p.start_error || lc.start_error || '') : ''
            if (list) {
              // ポーリング中は対象プロバイダを「起動処理中」として保持する（サーバーが starting を返さない互換設定でも表示が揺れない）
              const merged = list.map((x) => (x && x.id === pid && !running
                ? { ...x, starting: true, lifecycle: { ...(x.lifecycle || {}), starting: true } }
                : x))
              setProviders(merged)
              if (r && r.revision !== undefined) setProvidersRev(Number(r.revision || 0))
            }
            if (running) {
              markProviderRunning(pid, true, null)
              opts.onReady()
              return
            }
            if (!starting && serr) {
              fail(serr, { state: 'start_failed', start_error: serr })
              return
            }
            if (Date.now() - startedAt >= startTimeout * 1000) {
              const msg = serr || `起動コマンドを実行しましたが起動しませんでした（起動待ち ${startTimeout} 秒）`
              fail(msg, { state: 'start_failed', start_error: serr })
              return
            }
            poll()
          })
          .catch((e) => {
            if (!alive()) return
            if (Date.now() - startedAt >= startTimeout * 1000) {
              fail('サーバーの起動状態を確認できませんでした: ' + describeError(e), { state: 'unreachable' })
              return
            }
            poll()
          })
      })
    }
    Promise.resolve()
      .then(() => ctx.rest('/tts/start', { method: 'POST', body: { provider: opts.provider } }))
      .then((r) => {
        if (!alive()) return
        if (r && r.ok !== false && (r.state === 'running' || (r.running === true && !r.starting))) {
          markProviderRunning(pid, true, r.started_by_us !== undefined ? Boolean(r.started_by_us) : null)
          opts.onReady()
          return
        }
        if (r && r.ok !== false && (r.state === 'starting' || r.starting === true || r.running === false)) {
          poll()
          return
        }
        fail(ttsErrorWithDetail(r, 'サーバーを起動できませんでした'), r)
      })
      .catch((e) => {
        if (!alive()) return
        fail('サーバーを起動できませんでした: ' + describeError(e), { state: 'unreachable' })
      })
  }

  const doVoicePreview = (req, seq) => {
    if (!mountedRef.current || seq !== voiceSeqRef.current) return
    setVoicePreview({ state: 'loading', message: '試聴を合成中…', url: '', playing: false })
    Promise.resolve()
      .then(() => ctx.rest('/tts/preview', { method: 'POST', body: { provider: req.provider, tts: req.tts } }))
      .then((r) => {
        if (!mountedRef.current || seq !== voiceSeqRef.current) return // 入力変更後に遅れて返った応答は採用しない
        if (r && r.ok && r.audio_base64) {
          markProviderRunning(req.provider && req.provider.id, true, null)
          setVoicePreview({ state: 'ready', message: '', url: `data:${r.mime || 'audio/wav'};base64,${r.audio_base64}`, playing: false })
        } else {
          if (r && (r.state === 'not_running' || r.state === 'start_failed')) markProviderRunning(req.provider && req.provider.id, false, null)
          setVoicePreview({ state: 'error', message: ttsErrorWithDetail(r, '試聴を合成できませんでした'), url: '', playing: false })
        }
      })
      .catch((e) => {
        if (!mountedRef.current || seq !== voiceSeqRef.current) return
        setVoicePreview({ state: 'error', message: '試聴を合成できませんでした: ' + describeError(e), url: '', playing: false })
      })
  }

  const runVoicePreview = () => {
    if (voicePreview.state === 'loading') return
    if (voicePreview.state === 'ready' || voicePreview.state === 'playing') {
      if (voicePreview.playing) {
        stopVoiceAudio()
        return
      }
      const a = audioRef.current
      if (!a) return
      try {
        a.currentTime = 0
        const pr = a.play()
        if (pr && pr.catch) pr.catch(() => setVoicePreview((s) => ({ ...s, state: 'error', playing: false, message: '試聴を再生できませんでした' })))
        setVoicePreview((s) => ({ ...s, state: 'playing', playing: true }))
      } catch (e) {
        setVoicePreview((s) => ({ ...s, state: 'error', playing: false, message: '試聴を再生できませんでした' }))
      }
      return
    }
    const req = makeVoiceRequest()
    if (req.error) {
      setVoicePreview({ state: 'error', message: req.error, url: '', playing: false })
      return
    }
    const seq = voiceSeqRef.current
    setVoicePreview({ state: 'loading', message: ttsWaitOrFallback(req.provider, null, '試聴を合成中…'), url: '', playing: false })
    withProviderStarted({
      kind: 'voice', seq, seqRef: voiceSeqRef, provider: req.provider,
      providerId: req.provider && req.provider.id,
      onReady: () => doVoicePreview(req, seq),
      onError: (msg) => setVoicePreview({ state: 'error', message: msg, url: '', playing: false }),
    })
  }

  const applyVoice = () => {
    if (!canApply) {
      setApplyInfo({ state: 'error', message: '台本を開いてから「この台本で使う」を押してください', meta: null })
      return
    }
    const req = makeVoiceRequest()
    if (req.error) {
      setApplyInfo({ state: 'error', message: req.error, meta: null })
      return
    }
    const ok = onApply(req.tts)
    if (ok) {
      setVoiceTouched(false)
      setApplyInfo({ state: 'applied', message: '', meta: req.tts })
    } else {
      setApplyInfo({ state: 'error', message: '適用できませんでした（台本が開かれていません）', meta: null })
    }
  }

  // プロバイダ詳細: 接続テスト（保存前の入力でも可。応答は現在の入力と一致する時だけ採用）
  const savedProviderProbeSig = (id) => {
    const saved = providerById(id)
    return saved ? ttsProbeSignature(saved) : ''
  }
  const recordListProbe = (id, sig, state, message) => {
    // 一覧に出すのは「保存済み設定」に対する結果だけ（未保存の入力への結果は詳細内だけに表示）
    if (!id || savedProviderProbeSig(id) !== sig) return
    setTestStatesById((m) => ({ ...m, [id]: { state, message, signature: sig } }))
  }

  const doDetailTest = (f, payload, sig, seq) => {
    if (!mountedRef.current || seq !== detailSeqRef.current) return
    setDetailTest({ state: 'loading', message: '接続を確認中…' })
    Promise.resolve()
      .then(() => ctx.rest('/tts/test', { method: 'POST', body: { provider: payload } }))
      .then((r) => {
        if (!mountedRef.current || seq !== detailSeqRef.current) return // 入力変更後に遅れて返った応答は採用しない
        if (r && r.ok) {
          const msg = String(r.message || '接続OK・合成未確認')
          const probeState = r.state === 'reachable' ? 'reachable' : 'ok'
          setDetailTest({
            state: probeState, message: msg, serverState: r.state || 'ok', httpStatus: r.http_status || 0,
          })
          recordListProbe(f.id, sig, probeState, probeState === 'reachable' ? 'サーバーに到達・合成未確認' : '接続OK')
          markProviderRunning(f.id, true, r.started_by_us !== undefined ? Boolean(r.started_by_us) : null)
        } else {
          const msg = ttsErrorWithDetail(r, '接続できません。URLとサーバーの起動状態を確認してください')
          setDetailTest({
            state: 'error', message: msg, serverState: (r && r.state) || 'server_error', httpStatus: (r && r.http_status) || 0,
          })
          recordListProbe(f.id, sig, 'error', '接続エラー')
          if (r && (r.state === 'not_running' || r.state === 'start_failed' || r.start_attempted)) markProviderRunning(f.id, false, false)
        }
      })
      .catch((e) => {
        if (!mountedRef.current || seq !== detailSeqRef.current) return
        const msg = '接続できません。URLとサーバーの起動状態を確認してください（' + describeError(e) + '）'
        setDetailTest({ state: 'error', message: msg, serverState: 'unreachable', httpStatus: 0 })
        recordListProbe(f.id, sig, 'error', '接続エラー')
      })
  }

  const runDetailTest = () => {
    const f = detailFormRef.current
    if (!f) return
    const seq = detailSeqRef.current
    const payload = ttsDetailPayload(f)
    const sig = ttsProbeSignature(payload)
    const uiProvider = providerById(f.id) || { id: f.id, kind: f.kind, lifecycle: {} }
    setDetailTest({ state: 'loading', message: ttsWaitOrFallback(uiProvider, f, '接続を確認中…') })
    withProviderStarted({
      kind: 'detail', seq, seqRef: detailSeqRef, provider: payload, providerId: f.id, form: f,
      onReady: () => doDetailTest(f, payload, sig, seq),
      onError: (msg, r) => {
        if (!mountedRef.current || seq !== detailSeqRef.current) return
        setDetailTest({
          state: 'error', message: msg, serverState: (r && r.state) || 'unreachable', httpStatus: (r && r.http_status) || 0,
        })
        recordListProbe(f.id, sig, 'error', '接続エラー')
      },
    })
  }

  const doDetailPreview = (f, p, probeMeta, seq) => {
    if (!mountedRef.current || seq !== detailSeqRef.current) return
    setDetailPreview({ state: 'loading', message: '試聴を合成中…', url: '', playing: false })
    Promise.resolve()
      .then(() => ctx.rest('/tts/preview', { method: 'POST', body: { provider: p, tts: probeMeta } }))
      .then((r) => {
        if (!mountedRef.current || seq !== detailSeqRef.current) return // 入力変更後に遅れて返った応答は採用しない
        if (r && r.ok && r.audio_base64) {
          markProviderRunning(f.id, true, null)
          setDetailPreview({ state: 'ready', message: '', url: `data:${r.mime || 'audio/wav'};base64,${r.audio_base64}`, playing: false })
        } else {
          if (r && (r.state === 'not_running' || r.state === 'start_failed')) markProviderRunning(f.id, false, false)
          setDetailPreview({ state: 'error', message: ttsErrorWithDetail(r, '試聴を合成できませんでした'), url: '', playing: false })
        }
      })
      .catch((e) => {
        if (!mountedRef.current || seq !== detailSeqRef.current) return
        setDetailPreview({ state: 'error', message: '試聴を合成できませんでした: ' + describeError(e), url: '', playing: false })
      })
  }

  const runDetailPreview = () => {
    const f = detailFormRef.current
    if (!f) return
    const seq = detailSeqRef.current
    if (detailPreview.state === 'loading') return
    if (detailPreview.state === 'ready' || detailPreview.state === 'playing') {
      if (detailPreview.playing) {
        stopDetailAudio()
        return
      }
      const a = detailAudioRef.current
      if (!a) return
      try {
        a.currentTime = 0
        const pr = a.play()
        if (pr && pr.catch) pr.catch(() => {
          if (mountedRef.current && seq === detailSeqRef.current) setDetailPreview((s) => ({ ...s, state: 'error', playing: false, message: '試聴を再生できませんでした' }))
        })
        setDetailPreview((s) => ({ ...s, state: 'playing', playing: true }))
      } catch (e) {
        setDetailPreview((s) => ({ ...s, state: 'error', playing: false, message: '試聴を再生できませんでした' }))
      }
      return
    }
    const p = { ...ttsDetailPayload(f), kind: f.kind, coming_soon: f.coming_soon }
    const probeMeta = ttsDetailProbeMeta(f.kind, f, voicesState.providerId === f.id ? voicesState.voices : [])
    const uiProvider = providerById(f.id) || { id: f.id, kind: f.kind, lifecycle: {} }
    setDetailPreview({ state: 'loading', message: ttsWaitOrFallback(uiProvider, f, '試聴を合成中…'), url: '', playing: false })
    withProviderStarted({
      kind: 'detail', seq, seqRef: detailSeqRef, provider: p, providerId: f.id, form: f,
      onReady: () => doDetailPreview(f, p, probeMeta, seq),
      onError: (msg) => {
        if (!mountedRef.current || seq !== detailSeqRef.current) return
        setDetailPreview({ state: 'error', message: msg, url: '', playing: false })
      },
    })
  }

  const saveDetail = () => {
    const f = detailFormRef.current
    if (!f || detailSaveBusy) return
    const seq = detailSeqRef.current
    const payload = ttsDetailPayload(f)
    const submitted = ttsSortDeep(payload)
    detailSeqRef.current += 1 // 保存開始後に編集されたら、その入力を保存結果で上書きしない
    const saveSeq = detailSeqRef.current
    setDetailSaveBusy(true)
    setDetailSaveErr('')
    setDetailSaveMsg('')
    Promise.resolve()
      .then(() => ctx.rest('/tts/providers', { method: 'POST', body: { provider: payload } }))
      .then((r) => {
        if (!mountedRef.current) return
        if (r && r.ok && Array.isArray(r.providers)) {
          setProviders(r.providers)
          setProvidersRev(Number(r.revision || 0))
          setDetailSaveMsg(`設定を保存しました（設定リビジョン ${Number(r.revision || 0)}）`)
          const saved = r.providers.find((p) => p && p.id === f.id)
          if (saved) {
            const savedForm = ttsDetailForm(saved)
            setDetailBase(savedForm)
            // 保存中にユーザーが編集していなければフォームも保存結果へ揃える（dirty は差分ベースで false になる）
            if (saveSeq === detailSeqRef.current) {
              setDetailForm(savedForm)
            }
          }
        } else {
          setDetailSaveErr(ttsErrorWithDetail(r, '設定を保存できませんでした'))
        }
      })
      .catch((e) => {
        if (mountedRef.current) setDetailSaveErr('設定を保存できませんでした: ' + describeError(e))
      })
      .then(() => {
        if (mountedRef.current) setDetailSaveBusy(false)
      })
  }

  /* ---------- セクション: この台本で使う声 ---------- */
  // 新規選択できるのは有効な保存済みプロバイダだけ。既存台本の無効設定は現在値として見せ、修復案内を出す
  const providerOptions = providers.filter((p) => p && p.configured && p.enabled && !p.coming_soon)
  const activeVoiceProvider = currentVoiceProvider
  const activeKind = activeVoiceProvider ? (activeVoiceProvider.kind || activeVoiceProvider.id) : ''
  const activeIsCpu = Boolean(activeVoiceProvider && activeVoiceProvider.id === 'irodori-cpu')
  const currentVoiceInvalid = Boolean(voiceForm.providerId) && !providerOptions.some((p) => p.id === voiceForm.providerId)
  const currentInvalidLabel = (() => {
    if (!currentVoiceInvalid) return ''
    const p = providerById(voiceForm.providerId)
    if (p) return `${p.name || p.id}${!p.configured ? '（未設定）' : p.coming_soon ? '（今後対応予定）' : !p.enabled ? '（無効）' : '（利用不可）'}`
    const tpl = TTS_TEMPLATES_CLIENT[voiceForm.providerId]
    return `${(tpl && tpl.name) || TTS_PROVIDER_LABELS[voiceForm.providerId] || voiceForm.providerId}（利用不可）`
  })()
  const voiceInvalidNote = !providersLoading && currentVoiceInvalid
    ? `この台本の声は「${currentInvalidLabel}」に設定されていますが、現在は選択・適用できません。下の「プロバイダを管理」で有効にして保存するか、プロバイダ選択で別の声を選び直してください。`
    : ''
  const providerSelectItems = providerOptions.map((p) => ({ id: p.id, name: p.name || p.id, disabled: false }))
  if (currentVoiceInvalid) providerSelectItems.push({ id: voiceForm.providerId, name: currentInvalidLabel, disabled: true })

  // 適用状態: 未適用 / 適用済みだが未保存 / 適用済み（保存済み） / エラー を区別
  const currentMetaTts = meta && meta.tts && typeof meta.tts === 'object' ? meta.tts : null
  const builtForStatus = makeVoiceRequest()
  const formMatchesApplied = !builtForStatus.error && ttsMetaEqual(builtForStatus.tts, currentMetaTts)
  let applyStatus
  if (applyInfo.state === 'error') {
    applyStatus = { kind: 'error', cls: 'is-error', role: 'alert', text: applyInfo.message, data: 'error' }
  } else if (applyInfo.state === 'applied' || formMatchesApplied) {
    const appliedMeta = applyInfo.state === 'applied' && applyInfo.meta ? applyInfo.meta : currentMetaTts
    if (docDirty) {
      applyStatus = {
        kind: 'applied-unsaved', cls: 'is-pending', role: 'status', data: 'applied-unsaved',
        text: `適用済み（未保存）: ${voiceChipLabel({ tts: appliedMeta })}。「保存」またはレンダーで台本に保存されます`,
      }
    } else {
      applyStatus = {
        kind: 'applied-saved', cls: 'is-ok', role: 'status', data: 'applied-saved',
        text: `適用済み（保存済み）: ${voiceChipLabel({ tts: appliedMeta })}`,
      }
    }
  } else {
    applyStatus = { kind: 'not-applied', cls: 'is-idle', role: 'status', text: '未適用', data: 'not-applied' }
  }
  const voiceMetMissing = !meta || (!(meta.tts && meta.tts.providerId) && !meta.voice)
  const voicePreviewLabel = voicePreview.state === 'loading'
    ? '試聴を合成中…'
    : voicePreview.state === 'playing'
      ? '停止'
      : voicePreview.state === 'ready'
        ? '試聴を再生'
        : '試聴'
  const voicePreviewDisabled = voicePreview.state === 'loading'
  const voiceStatusText = voicePreview.state === 'error' || voicePreview.state === 'loading' ? voicePreview.message : ''

  const voiceBodyChildren = [
    voiceMetMissing
      ? jsx('div', { className: 'ce-tts-note', role: 'note', children: '音声が未設定です。使用するプロバイダと声を選んで「この台本で使う」を押してください。' }, 'unset')
      : null,
    voiceInvalidNote
      ? jsx('div', { className: 'ce-tts-note is-warn', role: 'alert', children: voiceInvalidNote }, 'invalid-note')
      : null,
    providerSelectItems.length
      ? jsxs('div', { className: 'ce-tts-form', children: [
          jsxs('div', { className: 'ce-tts-field', children: [
            jsx('label', { className: 'ce-lbl', id: 'ce-tts-lbl-provider', htmlFor: 'ce-tts-f-provider', children: 'プロバイダ' }, 'l'),
            jsxs(Select, {
              value: voiceForm.providerId || '',
              onValueChange: (v) => {
                if (v === voiceForm.providerId) return
                updateVoice({ providerId: v, voice: '', voice_caption: '', ref_wav: '', instruct: '', style_caption: '', voice_mode: 'id' })
              },
              children: [
                jsx(SelectTrigger, {
                  id: 'ce-tts-f-provider', className: 'ce-sel ce-tts-sel',
                  'aria-labelledby': 'ce-tts-lbl-provider', 'aria-describedby': voiceInvalidNote ? 'ce-tts-invalid-note' : undefined,
                  children: jsx(SelectValue, { placeholder: '音声プロバイダを選択' }),
                }, 't'),
                jsxs(SelectContent, {
                  children: providerSelectItems.map((p) => jsx(SelectItem, {
                    value: p.id, disabled: Boolean(p.disabled),
                    children: p.name,
                  }, p.id)),
                }, 'c'),
              ],
            }, 'psel'),
            voiceInvalidNote
              ? jsx('span', { className: 'ce-tts-hint is-warn', id: 'ce-tts-invalid-note', children: '利用不可の設定は現在値として表示しています。保存済みの有効なプロバイダだけ新規選択できます。' }, 'inv')
              : null,
          ] }, 'f-prov'),
        ] }, 'invalid-form')
      : jsx('div', { className: 'ce-tts-note', role: 'note', children: '音声プロバイダが未設定です。下の「プロバイダを管理」から追加してください。' }, 'noprov'),
    (providerSelectItems.length
      ? jsxs('div', { className: 'ce-tts-form', children: [
      activeKind === 'qwen3tts'
        ? jsxs('div', { className: 'ce-tts-row', children: [
            jsxs('div', { className: 'ce-tts-field', children: [
              jsx('label', { className: 'ce-lbl', htmlFor: 'ce-tts-f-speaker', children: '話者名（speaker）' }, 'l'),
              jsx(Input, {
                id: 'ce-tts-f-speaker', className: 'ce-tts-input', value: voiceForm.voice, placeholder: '例: Ono_Anna',
                'aria-label': '話者名（speaker）', onChange: (e) => updateVoice({ voice: e.target.value }),
              }, 'i'),
            ] }, 'f-speaker'),
            jsxs('div', { className: 'ce-tts-field', children: [
              jsx('label', { className: 'ce-lbl', htmlFor: 'ce-tts-f-instruct', children: '読み上げ指示（instruct）' }, 'l'),
              jsx(Input, {
                id: 'ce-tts-f-instruct', className: 'ce-tts-input', value: voiceForm.instruct, placeholder: '例: 落ち着いて、やわらかく',
                'aria-label': '読み上げ指示（instruct）', onChange: (e) => updateVoice({ instruct: e.target.value }),
              }, 'i2'),
            ] }, 'f-instr'),
          ] }, 'qwen-fields')
        : null,
      activeKind === 'irodori-openai'
        ? jsxs('div', { className: 'ce-tts-form', children: [
            !activeIsCpu
              ? jsxs('div', { className: 'ce-tts-field', children: [
                  jsx('label', { className: 'ce-lbl', id: 'ce-tts-lbl-mode', htmlFor: 'ce-tts-f-mode', children: '声の指定（択一）' }, 'l'),
                  jsxs(Select, {
                    value: voiceForm.voice_mode || 'id',
                    onValueChange: (v) => updateVoice({ voice_mode: v }),
                    children: [
                      jsx(SelectTrigger, { id: 'ce-tts-f-mode', className: 'ce-sel ce-tts-sel', 'aria-labelledby': 'ce-tts-lbl-mode', 'aria-label': '声の指定方法', children: jsx(SelectValue, {}) }, 't'),
                      jsxs(SelectContent, { children: [
                        jsx(SelectItem, { value: 'id', children: '登録済み声ID' }, 'm-id'),
                        jsx(SelectItem, { value: 'caption', children: '声の特徴を文章で指定' }, 'm-cap'),
                        jsx(SelectItem, { value: 'ref', children: '参照音声' }, 'm-ref'),
                      ] }, 'c'),
                    ],
                  }, 'modesel'),
                ] }, 'f-mode')
              : null,
            !activeIsCpu && (voiceForm.voice_mode || 'id') === 'caption'
              ? jsxs('div', { className: 'ce-tts-row', children: [
                  jsxs('div', { className: 'ce-tts-field ce-tts-grow', children: [
                    jsx('label', { className: 'ce-lbl', htmlFor: 'ce-tts-f-caption', children: '声の特徴（文章で指定）' }, 'l'),
                    jsx(Input, {
                      id: 'ce-tts-f-caption', className: 'ce-tts-input', value: voiceForm.voice_caption,
                      placeholder: '例: 落ち着いた低めの女性', 'aria-label': '声の特徴',
                      onChange: (e) => updateVoice({ voice_caption: e.target.value }),
                    }, 'i'),
                  ] }, 'f-cap'),
                  jsxs('div', { className: 'ce-tts-field ce-tts-grow', children: [
                    jsx('label', { className: 'ce-lbl', htmlFor: 'ce-tts-f-style', children: '話し方（任意）' }, 'l'),
                    jsx(Input, {
                      id: 'ce-tts-f-style', className: 'ce-tts-input', value: voiceForm.style_caption,
                      placeholder: '例: ゆっくりめ、やわらかく', 'aria-label': '話し方（任意）',
                      onChange: (e) => updateVoice({ style_caption: e.target.value }),
                    }, 'i2'),
                  ] }, 'f-style'),
                ] }, 'cap-fields')
              : !activeIsCpu && (voiceForm.voice_mode || 'id') === 'ref'
                ? jsxs('div', { className: 'ce-tts-row', children: [
                    jsxs('div', { className: 'ce-tts-field ce-tts-grow', children: [
                      jsx('label', { className: 'ce-lbl', htmlFor: 'ce-tts-f-ref', children: '参照音声（サーバーから見えるパス）' }, 'l'),
                      jsx(Input, {
                        id: 'ce-tts-f-ref', className: 'ce-tts-input', value: voiceForm.ref_wav,
                        placeholder: '例: /voices/ref.wav', 'aria-label': '参照音声のパス',
                        'aria-describedby': 'ce-tts-h-ref',
                        onChange: (e) => updateVoice({ ref_wav: e.target.value }),
                      }, 'i'),
                      jsx('span', { className: 'ce-tts-hint', id: 'ce-tts-h-ref', children: '参照音声モードでは声IDを送らず、このパスのみで合成します（サーバーから見えるパス）。' }, 'h'),
                    ] }, 'f-ref'),
                    jsxs('div', { className: 'ce-tts-field ce-tts-grow', children: [
                      jsx('label', { className: 'ce-lbl', htmlFor: 'ce-tts-f-refstyle', children: '話し方（任意）' }, 'l'),
                      jsx(Input, {
                        id: 'ce-tts-f-refstyle', className: 'ce-tts-input', value: voiceForm.style_caption,
                        placeholder: '例: 落ち着いて', 'aria-label': '話し方（任意）',
                        onChange: (e) => updateVoice({ style_caption: e.target.value }),
                      }, 'i3'),
                    ] }, 'f-refstyle'),
                  ] }, 'ref-fields')
                : jsxs('div', { className: 'ce-tts-row', children: [
                    jsxs('div', { className: 'ce-tts-field ce-tts-grow', children: [
                      jsx('label', { className: 'ce-lbl', id: 'ce-tts-lbl-voice', htmlFor: 'ce-tts-f-voice', children: activeIsCpu ? '登録済みの声（内蔵）' : '声ID' }, 'l'),
                      voicesState.supported && voicesState.voices.length
                        ? jsxs(Select, {
                            value: voiceForm.voice || '',
                            onValueChange: (v) => updateVoice({ voice: v }),
                            children: [
                              jsx(SelectTrigger, {
                                id: 'ce-tts-f-voice', className: 'ce-sel ce-tts-sel',
                                'aria-labelledby': 'ce-tts-lbl-voice', 'aria-describedby': 'ce-tts-h-voice',
                                'aria-label': '登録済み声ID', children: jsx(SelectValue, { placeholder: activeIsCpu ? '例: qwen-ref' : '声を選択' }),
                              }, 't'),
                              jsxs(SelectContent, {
                                children: voicesState.voices.map((v) => jsx(SelectItem, { value: v.id, children: v.name || v.id }, v.id)),
                              }, 'c'),
                            ],
                          }, 'vsel')
                        : jsx(Input, {
                            id: 'ce-tts-f-voice', className: 'ce-tts-input', value: voiceForm.voice,
                            placeholder: activeIsCpu ? '例: qwen-ref' : '例: calm-low-f', 'aria-label': '声ID', 'aria-describedby': 'ce-tts-h-voice',
                            onChange: (e) => updateVoice({ voice: e.target.value }),
                          }, 'i'),
                      voicesState.loading
                        ? jsx('span', { className: 'ce-tts-hint', id: 'ce-tts-h-voice', children: '声一覧を読み込み中…' }, 'vl')
                        : voicesState.error
                          ? jsx('span', { className: 'ce-tts-hint is-warn', id: 'ce-tts-h-voice', children: voicesState.error }, 've')
                          : voicesState.supported && voicesState.voices.length
                            ? jsx('span', { className: 'ce-tts-hint', id: 'ce-tts-h-voice', children: `${voicesState.voices.length} 件の登録済み声` }, 'vn')
                            : jsx('span', { className: 'ce-tts-hint', id: 'ce-tts-h-voice', children: '声IDを直接入力します' }, 'vz'),
                    ] }, 'f-id'),
                    jsxs('div', { className: 'ce-tts-field', children: [
                      jsx('label', { className: 'ce-lbl', htmlFor: 'ce-tts-f-style2', children: '話し方（任意）' }, 'l'),
                      jsx(Input, {
                        id: 'ce-tts-f-style2', className: 'ce-tts-input', value: voiceForm.style_caption,
                        placeholder: '例: 落ち着いて', 'aria-label': '話し方（任意）',
                        onChange: (e) => updateVoice({ style_caption: e.target.value }),
                      }, 'i2'),
                    ] }, 'f-style2'),
                  ] }, 'id-fields'),
            jsxs('div', { className: 'ce-tts-field ce-tts-field-speed', children: [
              jsx('label', { className: 'ce-lbl', htmlFor: 'ce-tts-f-speed', children: '速度（既定 1.0）' }, 'l'),
              jsx(Input, {
                id: 'ce-tts-f-speed', className: 'ce-tts-input', type: 'number', step: '0.05', min: '0.25', max: '4',
                value: voiceForm.speed, 'aria-label': '速度', placeholder: '1.0',
                onChange: (e) => updateVoice({ speed: e.target.value }),
              }, 'i'),
            ] }, 'f-speed'),
          ] }, 'irodori-fields')
        : null,
      activeKind === 'openai'
        ? jsxs('div', { className: 'ce-tts-row', children: [
            jsxs('div', { className: 'ce-tts-field ce-tts-grow', children: [
              jsx('label', { className: 'ce-lbl', htmlFor: 'ce-tts-f-oid', children: '声ID（voice）' }, 'l'),
              jsx(Input, {
                id: 'ce-tts-f-oid', className: 'ce-tts-input', value: voiceForm.voice, placeholder: '例: alloy',
                'aria-label': '声ID（voice）', onChange: (e) => updateVoice({ voice: e.target.value }),
              }, 'i'),
            ] }, 'f-oid'),
            activeVoiceProvider && activeVoiceProvider.supports_speed
              ? jsxs('div', { className: 'ce-tts-field ce-tts-field-speed', children: [
                  jsx('label', { className: 'ce-lbl', htmlFor: 'ce-tts-f-ospeed', children: '速度（対応確認済み）' }, 'l'),
                  jsx(Input, {
                    id: 'ce-tts-f-ospeed', className: 'ce-tts-input', type: 'number', step: '0.05', min: '0.25', max: '4',
                    value: voiceForm.speed, 'aria-label': '速度', placeholder: '1.0',
                    onChange: (e) => updateVoice({ speed: e.target.value }),
                  }, 'i2'),
                ] }, 'f-ospeed')
              : null,
          ] }, 'openai-fields')
        : null,
    ] }, 'form') : null),
    jsxs('div', { className: 'ce-tts-actions', children: [
      jsx(Button, {
        size: 'sm', variant: 'secondary', disabled: voicePreviewDisabled,
        onClick: runVoicePreview, 'aria-describedby': 'ce-tts-voice-status',
        children: voicePreviewLabel,
      }, 'preview'),
      voicePreview.url
        ? jsx('audio', { ref: audioRef, src: voicePreview.url, 'data-ce-tts-audio': 'voice' }, 'audio')
        : null,
      voicePreview.playing
        ? jsx('span', { className: 'ce-tts-playing', role: 'status', children: '再生中' }, 'playing')
        : null,
      jsx('span', { className: 'ce-grow' }, 'g'),
      jsx(Button, {
        size: 'sm', variant: 'primary', className: 'ce-tts-primary', disabled: !canApply && !voiceForm.providerId,
        onClick: applyVoice, 'aria-describedby': 'ce-tts-voice-status',
        children: 'この台本で使う',
      }, 'apply'),
    ] }, 'actions'),
    voiceStatusText
      ? jsx('div', { className: 'ce-tts-status' + (voicePreview.state === 'error' ? ' is-error' : ''), role: voicePreview.state === 'error' ? 'alert' : 'status', children: voiceStatusText }, 'status')
      : null,
    voicePreview.state === 'ready'
      ? jsx('div', { className: 'ce-tts-status', role: 'status', children: '試聴を再生できます' }, 'ready')
      : null,
    jsx('div', {
      className: 'ce-tts-status ' + applyStatus.cls, id: 'ce-tts-voice-status',
      role: applyStatus.role, 'data-ce-tts-apply': applyStatus.data, children: applyStatus.text,
    }, 'apply-status'),
  ]

  /* ---------- セクション: プロバイダ管理 ---------- */
  const providerListItems = providers.map((p) => {
    const isCurrent = Boolean(meta && meta.tts && meta.tts.providerId === p.id)
    const savedSig = ttsProbeSignature(p)
    const rawTs = testStatesById[p.id]
    const ts = rawTs && rawTs.signature === savedSig ? rawTs : null // 現在の保存済み設定と一致する結果だけ採用
    const statusBits = []
    if (p.coming_soon) statusBits.push('今後対応予定')
    else if (!p.configured) statusBits.push('未設定')
    else statusBits.push(p.enabled ? '有効' : '無効')
    if (p.configured && /^https?:\/\/(127\.0\.0\.1|localhost|\[::1\])/.test(String(p.base_url || ''))) statusBits.push('ローカル')
    if (p.configured && !p.coming_soon) {
      const li = ttsLifecycleInfo(p)
      statusBits.push(li.configured ? `起動: ${li.label}` : '起動設定 未設定')
    }
    if (ts) statusBits.push(ts.message)
    else if (p.configured && p.enabled && !p.coming_soon) statusBits.push('未確認')
    const dotCls = p.coming_soon || !p.configured || !p.enabled ? ' is-off' : ts ? (ts.state === 'error' ? ' is-warn' : ts.state === 'reachable' ? ' is-neutral' : ' is-ok') : ' is-neutral'
    return jsxs(Button, {
      size: 'sm',
      variant: 'ghost',
      className: 'ce-tts-item' + (selectedId === p.id ? ' is-selected' : '') + (p.coming_soon ? ' is-off' : ''),
      disabled: Boolean(p.coming_soon),
      'data-provider': p.id,
      'aria-pressed': selectedId === p.id,
      title: p.coming_soon ? 'VOICEVOX は今後対応予定です' : `プロバイダを編集: ${p.name}`,
      onClick: () => {
        if (p.coming_soon) return
        chooseProvider(p.id)
      },
      children: [
        jsx('span', { className: 'ce-tts-item-top', children: [
          isCurrent ? jsx(Codicon, { name: 'check', size: '0.85rem', className: 'ce-tts-check' }, 'chk') : null,
          jsx('span', { className: 'ce-tts-item-name', children: p.name || p.id }, 'nm'),
          jsx('span', { className: 'ce-tts-kind', children: ttsKindLabel(p.kind || p.id) }, 'kind'),
        ] }, 'top'),
        jsxs('span', { className: 'ce-tts-item-status', children: [
          jsx('span', { className: 'ce-tts-dot' + dotCls, 'aria-hidden': 'true' }, 'dot'),
          jsx('span', { children: (isCurrent ? '使用中 ・ ' : '') + statusBits.join(' ・ ') }, 'txt'),
        ] }, 'st'),
      ],
    }, p.id)
  })

  const addingChoices = Object.keys(TTS_TEMPLATES_CLIENT).map((pid) => {
    const tpl = TTS_TEMPLATES_CLIENT[pid]
    return jsx(Button, {
      size: 'xs',
      variant: 'secondary',
      disabled: Boolean(tpl.coming_soon),
      className: 'ce-tts-template',
      'data-template': pid,
      onClick: () => pickTemplate(pid),
      children: tpl.coming_soon ? `${tpl.name}（今後対応予定）` : tpl.name,
    }, pid)
  })

  /* ---------- 詳細フォーム ---------- */
  const detailKind = detailForm ? detailForm.kind : ''
  const detailIsCpu = Boolean(detailForm && detailForm.id === 'irodori-cpu')
  const detailProvider = detailForm ? providerById(detailForm.id) : null
  const detailLifecycleInfo = detailForm ? ttsLifecycleInfo(detailProvider || { id: detailForm.id, kind: detailForm.kind }, detailForm) : null
  const detailBodyChildren = !detailForm
    ? jsx('div', { className: 'ce-tts-note', children: 'プロバイダ一覧から設定する項目を選んでください。' }, 'placeholder')
    : [
        jsxs('div', { className: 'ce-tts-detail-head', children: [
          jsx('b', { children: detailForm.name || detailForm.id || 'プロバイダ' }, 'b'),
          detailProvider && detailProvider.configured
            ? jsx('span', { className: 'ce-tts-badge', children: '保存済み' }, 'saved')
            : jsx('span', { className: 'ce-tts-badge is-off', children: '未設定' }, 'new'),
        ] }, 'dhead'),
        jsx('div', {
          className: 'ce-tts-note' + (!detailProvider || !detailProvider.configured ? ' is-onboarding' : ''),
          children: detailIsCpu
            ? '内蔵 irodori-cpu（irodori-openai と同じ /v1/audio/speech 互換）を Cutline が自動で配置・起動・停止します。初回はバイナリとモデル（約1.7GB）を取得します。声は voices フォルダの *.wav から .voice.gguf を生成して登録します。'
            : detailKind === 'irodori-openai'
            ? 'Irodori-TTS-Server を起動 → ベースURLを入力 → 接続テスト → 試聴 → 設定を保存。Cutline は起動コマンド未設定ならサーバーを起動しません。下の「詳細設定」で起動コマンドを設定すると、使うときだけ起動します。'
            : detailKind === 'qwen3tts'
              ? 'ローカルの Qwen3-TTS サーバーの URL（例: http://127.0.0.1:8140/v1/tts）を指定します。下の「詳細設定」で起動コマンドを設定すると、使うときだけ起動します。'
              : detailKind === 'openai'
                ? 'OpenAI 互換の /v1/audio/speech を提供するサーバーを指定します。'
                : 'VOICEVOX は今後対応予定です。',
        }, 'guide'),
        detailLifecycleInfo
          ? jsx('div', {
              className: 'ce-tts-status ce-tts-life-status' + (detailLifecycleInfo.state === 'running' ? ' is-ok' : detailLifecycleInfo.state === 'stopped' || detailLifecycleInfo.state === 'starting' ? ' is-pending' : ' is-idle'),
              'data-ce-tts-lifecycle': detailLifecycleInfo.state,
              children: `起動状態: ${detailLifecycleInfo.label}`,
            }, 'life-status')
          : null,
        jsxs('div', { className: 'ce-tts-form', children: [
          jsxs('div', { className: 'ce-tts-field', children: [
            jsx('label', { className: 'ce-lbl', htmlFor: 'ce-tts-d-name', children: '表示名' }, 'l'),
            jsx(Input, {
              id: 'ce-tts-d-name', className: 'ce-tts-input', value: detailForm.name, 'aria-label': '表示名',
              onChange: (e) => updateDetail({ name: e.target.value }),
            }, 'name'),
          ] }, 'f-name'),
          jsxs('div', { className: 'ce-tts-field', children: [
            jsx('label', { className: 'ce-lbl', htmlFor: 'ce-tts-d-base', children: 'ベースURL' }, 'l'),
            jsx(Input, {
              id: 'ce-tts-d-base', className: 'ce-tts-input', value: detailForm.base_url, 'aria-label': 'ベースURL',
              'aria-describedby': 'ce-tts-d-base-hint',
              placeholder: detailIsCpu ? '内蔵管理（自動）' : (detailKind === 'irodori-openai' ? 'http://127.0.0.1:8088' : 'http://127.0.0.1:8140/v1/tts'),
              disabled: detailIsCpu,
              onChange: (e) => updateDetail({ base_url: e.target.value }),
            }, 'base'),
            jsx('span', { className: 'ce-tts-hint', id: 'ce-tts-d-base-hint', children: '127.0.0.1 は Cutline のバックエンドが動くマシンを指します。' }, 'h'),
          ] }, 'f-url'),
          detailKind !== 'qwen3tts'
            ? jsxs('div', { className: 'ce-tts-field', children: [
                jsx('label', { className: 'ce-lbl', htmlFor: 'ce-tts-d-model', children: 'APIモデル名（model）' }, 'l'),
                jsx(Input, {
                  id: 'ce-tts-d-model', className: 'ce-tts-input', value: detailForm.model, 'aria-label': 'APIモデル名（model）',
                  placeholder: detailIsCpu ? 'irodori-tts-v5-mf' : (detailKind === 'irodori-openai' ? 'irodori-tts' : 'tts-1'),
                  disabled: detailIsCpu,
                  onChange: (e) => updateDetail({ model: e.target.value }),
                }, 'model'),
              ] }, 'f-model')
            : null,
          detailKind === 'openai'
            ? jsxs('label', { className: 'ce-tts-switchrow ce-tts-checkrow', children: [
                jsx('input', {
                  id: 'ce-tts-d-speed', type: 'checkbox', checked: Boolean(detailForm.supports_speed),
                  onChange: (e) => updateDetail({ supports_speed: Boolean(e.target.checked) }),
                }, 'chk'),
                jsx('span', { children: '速度（speed）に対応している（対応が確認できた接続先のみ有効）' }, 'lbl'),
              ] }, 'f-supports-speed')
            : null,
          jsxs('div', { className: 'ce-tts-field', children: [
            jsx('label', { className: 'ce-lbl', htmlFor: 'ce-tts-d-env', children: '認証用の環境変数名（任意）' }, 'l'),
            jsx(Input, {
              id: 'ce-tts-d-env', className: 'ce-tts-input', value: detailForm.api_key_env, 'aria-label': '認証用の環境変数名（任意）',
              'aria-describedby': 'ce-tts-d-env-hint',
              placeholder: '例: IRODORI_TTS_TOKEN', onChange: (e) => updateDetail({ api_key_env: e.target.value }),
            }, 'env'),
            jsx('span', { className: 'ce-tts-hint', id: 'ce-tts-d-env-hint', children: detailIsCpu ? '内蔵 irodori-cpu はローカル接続のため認証用の環境変数名は不要です。' : 'APIキー本体は入力しません。サーバー側の環境変数名だけを保存し、送信時に読み込みます。' }, 'h'),
          ] }, 'f-env'),
          jsxs('label', { className: 'ce-tts-switchrow', htmlFor: 'ce-tts-d-enabled', children: [
            jsx(Switch, {
              id: 'ce-tts-d-enabled', checked: Boolean(detailForm.enabled), 'aria-label': '有効',
              onCheckedChange: (v) => updateDetail({ enabled: Boolean(v) }),
            }, 'sw'),
            jsx('span', { children: '有効（このプロバイダを台本の声で使えるようにする）' }, 'lbl'),
          ] }, 'f-enabled'),
        ] }, 'form'),
        jsxs('details', { className: 'ce-tts-more', children: [
          jsx('summary', { children: '詳細設定' }, 'sum'),
          jsx('div', { className: 'ce-tts-note', children: '起動コマンドを設定すると、使うときだけ同じマシンの TTS サーバーを起動し、無通信が続くと自動で停止します' }, 'lc-note'),
          jsxs('div', { className: 'ce-tts-form', children: [
            jsxs('div', { className: 'ce-tts-field', children: [
              jsx('label', { className: 'ce-lbl', htmlFor: 'ce-tts-d-startcmd', children: '起動コマンド' }, 'l'),
              jsx(Input, {
                id: 'ce-tts-d-startcmd', className: 'ce-tts-input', value: detailForm.start_command,
                'aria-label': '起動コマンド', 'aria-describedby': 'ce-tts-d-startcmd-hint',
                placeholder: '例: ["ssh","-o","BatchMode=yes","-o","ConnectTimeout=8","user@example-host","powershell","-NoProfile","-ExecutionPolicy","Bypass","-File","C:\\path\\to\\start.ps1","-Wait","-TimeoutSeconds","240"]',
                onChange: (e) => updateDetail({ start_command: e.target.value }),
              }, 'startcmd'),
              jsx('span', { className: 'ce-tts-hint', id: 'ce-tts-d-startcmd-hint', children: '空なら無効。argv の JSON 配列または1行のコマンド文字列で指定します。先頭は ssh / powershell / pwsh / cmd / bash のみ（shell 経由では実行しません）。' }, 'h'),
            ] }, 'f-startcmd'),
            jsxs('div', { className: 'ce-tts-field', children: [
              jsx('label', { className: 'ce-lbl', htmlFor: 'ce-tts-d-stopcmd', children: '停止コマンド' }, 'l'),
              jsx(Input, {
                id: 'ce-tts-d-stopcmd', className: 'ce-tts-input', value: detailForm.stop_command,
                'aria-label': '停止コマンド', 'aria-describedby': 'ce-tts-d-stopcmd-hint',
                placeholder: '例: ["ssh","-o","BatchMode=yes","user@example-host","powershell","-NoProfile","-ExecutionPolicy","Bypass","-File","C:\\path\\to\\stop.ps1"]',
                onChange: (e) => updateDetail({ stop_command: e.target.value }),
              }, 'stopcmd'),
              jsx('span', { className: 'ce-tts-hint', id: 'ce-tts-d-stopcmd-hint', children: '自動停止で使う停止コマンド（argv の JSON 配列または1行のコマンド文字列）。空なら自動停止しません。' }, 'h2'),
            ] }, 'f-stopcmd'),
            jsxs('div', { className: 'ce-tts-row', children: [
              jsxs('div', { className: 'ce-tts-field', children: [
                jsx('label', { className: 'ce-lbl', htmlFor: 'ce-tts-d-starttimeout', children: '起動待ち秒（1〜600）' }, 'l3'),
                jsx(Input, {
                  id: 'ce-tts-d-starttimeout', className: 'ce-tts-input', type: 'number', min: '1', max: '600', step: '1',
                  value: detailForm.start_timeout_seconds, 'aria-label': '起動待ち秒', 'aria-describedby': 'ce-tts-d-life-hint',
                  onChange: (e) => updateDetail({ start_timeout_seconds: e.target.value }),
                }, 'st'),
              ] }, 'f-starttimeout'),
              jsxs('div', { className: 'ce-tts-field', children: [
                jsx('label', { className: 'ce-lbl', htmlFor: 'ce-tts-d-idlestop', children: 'アイドル停止秒（0で自動停止なし・60〜7200）' }, 'l4'),
                jsx(Input, {
                  id: 'ce-tts-d-idlestop', className: 'ce-tts-input', type: 'number', min: '0', max: '7200', step: '60',
                  value: detailForm.idle_stop_seconds, 'aria-label': 'アイドル停止秒', 'aria-describedby': 'ce-tts-d-life-hint',
                  onChange: (e) => updateDetail({ idle_stop_seconds: e.target.value }),
                }, 'is'),
              ] }, 'f-idlestop'),
            ] }, 'lc-times'),
            jsx('span', { className: 'ce-tts-hint', id: 'ce-tts-d-life-hint', children: '起動待ち秒は既定 300（起動コマンド実行後この秒数まで health を確認）。アイドル停止秒は既定 600 で、0 なら自動停止しません。自動停止は Cutline が起動したサーバーに対してのみ行います。' }, 'lh'),
          ] }, 'lc-form'),
        ] }, 'lifecycle-details'),
        jsx('div', { className: 'ce-tts-hint ce-tts-sample-note', children: '詳細の試聴は、この台本の声ではなく疎通確認用のサンプル音声で合成します。' }, 'sample-note'),
        jsxs('div', { className: 'ce-tts-actions', children: [
          jsx(Button, { size: 'sm', variant: 'secondary', onClick: runDetailTest, disabled: detailTest.state === 'loading', 'aria-describedby': 'ce-tts-d-test', children: detailTest.state === 'loading' ? '接続確認中…' : '接続テスト' }, 'test'),
          jsx(Button, { size: 'sm', variant: 'secondary', onClick: runDetailPreview, disabled: detailPreview.state === 'loading', 'aria-describedby': 'ce-tts-d-preview', children: detailPreview.state === 'loading' ? 'サンプルを合成中…' : detailPreview.state === 'playing' ? '停止' : detailPreview.state === 'ready' ? 'サンプル音声を再生' : 'サンプル音声で試聴' }, 'preview'),
          detailAudioRef && detailPreview.url ? jsx('audio', { ref: detailAudioRef, src: detailPreview.url, 'data-ce-tts-audio': 'detail' }, 'audio') : null,
          detailPreview.playing ? jsx('span', { className: 'ce-tts-playing', role: 'status', children: '再生中' }, 'playing') : null,
          jsx('span', { className: 'ce-grow' }, 'g'),
          jsx(Button, { size: 'sm', variant: 'primary', className: 'ce-tts-primary', onClick: saveDetail, disabled: detailSaveBusy, children: detailSaveBusy ? '保存中…' : '設定を保存' }, 'save'),
        ] }, 'dactions'),
        jsx('div', {
          className: 'ce-tts-status' + (detailTest.state === 'error' ? ' is-error' : detailTest.state === 'ok' ? ' is-ok' : detailTest.state === 'reachable' ? ' is-idle' : ''),
          id: 'ce-tts-d-test', role: detailTest.state === 'error' ? 'alert' : 'status',
          'data-ce-tts-test': detailTest.state, 'data-ce-tts-server-state': detailTest.serverState || '',
          children: detailTest.message,
        }, 'dtest'),
        detailPreview.state === 'error'
          ? jsx('div', { className: 'ce-tts-status is-error', id: 'ce-tts-d-preview', role: 'alert', children: detailPreview.message }, 'dpreverr')
          : detailPreview.state === 'loading'
            ? jsx('div', { className: 'ce-tts-status', id: 'ce-tts-d-preview', role: 'status', children: detailPreview.message }, 'dprevloading')
            : detailPreview.state === 'ready'
              ? jsx('div', { className: 'ce-tts-status', id: 'ce-tts-d-preview', role: 'status', children: 'サンプル音声を再生できます（台本の声ではありません）' }, 'dprevready')
              : jsx('div', { className: 'ce-tts-status is-idle', id: 'ce-tts-d-preview', role: 'status', children: 'サンプル未試聴' }, 'dprevidle'),
        detailSaveErr ? jsx('div', { className: 'ce-tts-status is-error', role: 'alert', children: detailSaveErr }, 'derr') : null,
        detailSaveMsg ? jsx('div', { className: 'ce-tts-status is-ok', role: 'status', children: detailSaveMsg }, 'dok') : null,
      ]

  const listPanel = jsxs('div', { ref: listPaneRef, className: 'ce-tts-listpane', children: [
    jsx('div', { className: 'ce-tts-subhead', children: 'プロバイダを管理' }, 'sh'),
    providersLoading
      ? jsx('div', { className: 'ce-tts-note', children: 'プロバイダ一覧を読み込み中…' }, 'loading')
      : providersErr
        ? jsxs('div', { className: 'ce-tts-note is-warn', children: [
            jsx('div', { children: providersErr }, 'e'),
            jsx(Button, { size: 'xs', variant: 'secondary', onClick: () => setProvidersNonce((n) => n + 1), children: '再試行' }, 'retry'),
          ] }, 'err')
        : jsxs('div', { className: 'ce-tts-list', role: 'list', children: providerListItems }, 'list'),
    jsx(Button, {
      size: 'xs', variant: 'secondary', className: 'ce-tts-add',
      onClick: () => setAdding((v) => !v), 'aria-expanded': adding,
      children: '＋ 音声プロバイダを追加',
    }, 'add'),
    adding
      ? jsxs('div', { className: 'ce-tts-templates', role: 'group', 'aria-label': 'プロバイダの種類を選択', children: addingChoices }, 'templates')
      : null,
  ] }, 'listpane')

  const detailPanel = jsxs('div', { ref: detailPaneRef, className: 'ce-tts-detailpane', children: Array.isArray(detailBodyChildren) ? detailBodyChildren : [detailBodyChildren] }, 'detailpane')

  // 破棄確認（初期値との差分がある時だけ。インラインだがフォーカスを管理し、背景へ Tab を逃がさない）
  const leaveLabel = pendingLeave && pendingLeave.type === 'close'
    ? '破棄して閉じる'
    : pendingLeave && (pendingLeave.type === 'switch' || pendingLeave.type === 'template')
      ? '破棄して切り替える'
      : pendingLeave && pendingLeave.type === 'touse'
        ? '破棄して戻る'
        : '破棄して戻る'
  const leaveWhere = pendingLeave && pendingLeave.type === 'close'
    ? '音声設定を閉じますか？'
    : pendingLeave && (pendingLeave.type === 'switch' || pendingLeave.type === 'template')
      ? '選択を切り替えますか？'
      : pendingLeave && pendingLeave.type === 'touse'
        ? '「この台本で使う声」へ戻りますか？'
        : 'プロバイダ一覧へ戻りますか？'
  const leaveConfirmNode = pendingLeave
    ? jsxs('div', {
        ref: confirmRef, className: 'ce-tts-confirm', role: 'alertdialog', 'aria-modal': 'true',
        'aria-labelledby': 'ce-tts-confirm-title', 'aria-describedby': 'ce-tts-confirm-desc',
        onKeyDown: (e) => {
          if (e.key === 'Escape') {
            if (typeof e.stopPropagation === 'function') e.stopPropagation()
            cancelLeave()
            return
          }
          if (e.key !== 'Tab') return
          const box = confirmRef.current as HTMLElement | null
          if (!box) return
          const list = Array.from(box.querySelectorAll('button:not([disabled])') as NodeListOf<HTMLElement>)
          if (!list.length) return
          const first = list[0]
          const last = list[list.length - 1]
          if (e.shiftKey && document.activeElement === first) {
            e.preventDefault()
            last.focus()
          } else if (!e.shiftKey && document.activeElement === last) {
            e.preventDefault()
            first.focus()
          }
        },
        children: [
          jsx('div', { id: 'ce-tts-confirm-title', className: 'ce-tts-confirm-title', children: '未保存の入力があります' }, 'title'),
          jsx('div', { id: 'ce-tts-confirm-desc', children: `破棄して${leaveWhere}` }, 'msg'),
          jsxs('div', { className: 'ce-tts-actions', children: [
            jsx(Button, { ref: confirmKeepRef, size: 'xs', variant: 'secondary', onClick: cancelLeave, children: '編集を続ける' }, 'keep'),
            jsx(Button, {
              size: 'xs', variant: 'primary',
              onClick: discardPendingAndContinue,
              children: leaveLabel,
            }, 'discard'),
          ] }, 'acts'),
        ],
      }, 'leave-confirm')
    : null

  let bodyChildren
  if (wide) {
    bodyChildren = [
      leaveConfirmNode,
      jsxs('section', { className: 'ce-tts-section', 'aria-label': 'この台本で使う声', children: [
        jsx('div', { className: 'ce-tts-subhead', children: 'この台本で使う声' }, 'sh'),
        ...voiceBodyChildren,
      ] }, 'sec-use'),
      jsx('div', { className: 'ce-tts-divider' }, 'divider'),
      jsxs('section', { className: 'ce-tts-section', 'aria-label': 'プロバイダを管理', children: [
        jsx('div', { className: 'ce-tts-grid is-wide', children: [listPanel, detailPanel] }, 'grid'),
      ] }, 'sec-manage'),
    ]
  } else if (step === 'use') {
    bodyChildren = [
      leaveConfirmNode,
      jsxs('section', { className: 'ce-tts-section', 'aria-label': 'この台本で使う声', children: [
        jsx('div', { className: 'ce-tts-subhead', children: 'この台本で使う声' }, 'sh'),
        ...voiceBodyChildren,
        jsx(Button, {
          size: 'sm', variant: 'secondary', className: 'ce-tts-next',
          onClick: () => { setStep('list'); requestFocus('list') }, children: 'プロバイダを管理 →',
        }, 'next'),
      ] }, 'sec-use'),
    ]
  } else if (step === 'list') {
    bodyChildren = [
      leaveConfirmNode,
      jsx('div', { className: 'ce-tts-stepbar', children: jsx(Button, { size: 'xs', variant: 'ghost', onClick: backFromList, children: '← この台本で使う声' }, 'back') }, 'bar'),
      listPanel,
    ]
  } else {
    bodyChildren = [
      leaveConfirmNode,
      jsx('div', { className: 'ce-tts-stepbar', children: jsx(Button, { size: 'xs', variant: 'ghost', onClick: backFromDetail, children: '← プロバイダ一覧' }, 'back') }, 'bar'),
      detailPanel,
    ]
  }

  const onPanelKeyDown = (e) => {
    if (e.key === 'Escape' && !pendingLeave) {
      // モーダルビューも Esc で閉じる（未保存があれば topBack が破棄確認を出す）
      if (typeof e.stopPropagation === 'function') e.stopPropagation()
      topBack()
      return
    }
    if (e.key !== 'Tab') return
    const root = panelRef.current
    if (!root) return
    if (pendingLeave) {
      const box = confirmRef.current
      if (box && document.activeElement && !box.contains(document.activeElement)) {
        e.preventDefault()
        focusTarget('confirm')
      }
      return
    }
    const list = panelFocusables()
    if (!list.length) return
    const first = list[0]
    const last = list[list.length - 1]
    const active = document.activeElement
    if (!active || !root.contains(active)) {
      e.preventDefault()
      first.focus()
    } else if (e.shiftKey && active === first) {
      e.preventDefault()
      last.focus()
    } else if (!e.shiftKey && active === last) {
      e.preventDefault()
      first.focus()
    }
  }
  return jsxs('div', {
    ref: panelRef, className: 'ce-tts' + (compact ? ' is-compact' : ''), role: 'region',
    'aria-label': '音声（TTS）設定', onKeyDown: onPanelKeyDown,
    children: [
    jsxs('div', { className: 'ce-tts-head', children: [
      jsx(Button, { size: 'xs', variant: 'ghost', onClick: topBack, children: '← 戻る' }, 'back'),
      jsx('b', { className: 'ce-tts-title', children: '音声（TTS）' }, 'title'),
      jsx('span', { className: 'ce-tts-muted', children: wide ? 'この台本で使う声 ／ プロバイダを管理' : step === 'use' ? 'この台本で使う声' : step === 'list' ? 'プロバイダ一覧' : 'プロバイダ詳細' }, 'crumb'),
      jsx('span', { className: 'ce-grow' }, 'g'),
      jsx('span', { className: 'ce-tts-muted', children: `設定リビジョン ${providersRev}` }, 'rev'),
    ] }, 'head'),
    jsx('div', { className: 'ce-tts-body', children: bodyChildren }, 'body'),
  ] })
}

function EditorPage({ ctx }) {
  /* ---------- インスタンス識別（キー操作の調停用） ---------- */
  const instanceIdRef = useRef('ce-' + Math.random().toString(36).slice(2))
  const instanceId = instanceIdRef.current
  useEffect(() => {
    mountedPages.add(instanceId)
    activePageId = instanceId
    // キーボードだけでフォーカス移動した場合も、キー操作の持ち主を切り替える
    const offFocus = ctx.addEventListener(document, 'focusin', () => {
      const root = rootRef.current
      if (root && document.activeElement && root.contains(document.activeElement)) activePageId = instanceId
    })
    return () => {
      mountedPages.delete(instanceId)
      if (activePageId === instanceId) activePageId = ''
      if (offFocus) offFocus()
    }
  }, [ctx, instanceId])

  /* ---------- リモートデータ ---------- */
  const [projectsNonce, setProjectsNonce] = useState(0)
  const projectsQ = useQuery({ queryKey: ['ce', 'projects', projectsNonce], queryFn: () => ctx.rest('/projects'), staleTime: 30000 })
  const infoQ = useQuery({ queryKey: ['ce', 'info'], queryFn: () => ctx.rest('/info'), staleTime: 60000 })
  const audioFilesQ = useQuery({ queryKey: ['ce', 'audio_files'], queryFn: () => ctx.rest('/audio_files'), staleTime: 60000 })
  const info = infoQ.data || null
  const mediaBase = mediaBaseFromInfo(info)

  /* ---------- 選択（台本・作業ディレクトリ・元動画） ---------- */
  // sel = 下書き（draft）: 候補選択。候補を選んでも /project は呼ばない（「編集対象を開く」で適用）
  const [sel, setSel] = useState({ script_path: '', project_dir: '', source_video: '' })
  // applied = 実際に開いている編集対象（/project はこちらを使う）
  const [applied, setApplied] = useState({ script_path: '', project_dir: '', source_video: '' })
  const appliedRef = useRef(applied)
  appliedRef.current = applied
  const [selInit, setSelInit] = useState(false)
  // 新規台本作成モーダル: null | {name, error, busy}
  const [newScript, setNewScript] = useState(null)
  const [reloadNonce, setReloadNonce] = useState(0)
  // 動画ピッカー（下書きの元動画を選ぶ・確定は下書き反映のみ）
  const [pickerOpen, setPickerOpen] = useState(false)
  const pickerOpenRef = useRef(false)
  pickerOpenRef.current = pickerOpen
  // 作業先（project_dir）の折りたたみ（問題がある時は自動で開く）
  const [pdirOpen, setPdirOpen] = useState(false)
  // 音声（TTS）設定ビュー（ヘッダーの声チップ / 音声設定から開く）
  const [ttsView, setTtsView] = useState(false)
  const ttsViewRef = useRef(false)
  ttsViewRef.current = ttsView
  // 未保存の変更があるときに「編集対象を開く」で出す確認: null | {error}
  const [pendingOpen, setPendingOpen] = useState(null)
  const [openBusy, setOpenBusy] = useState(false)
  const modalOpenRef = useRef(false)
  modalOpenRef.current = Boolean(newScript || pendingOpen)

  useEffect(() => {
    if (selInit || !projectsQ.data || !infoQ.data) return
    const picked = pickInitialSelection(projectsQ.data, infoQ.data, readLastProject(ctx))
    setSel(picked)
    if (canOpenDraft(picked)) setApplied(picked) // 起動時は従来どおり自動で開く
    setSelInit(true)
  }, [projectsQ.data, infoQ.data, selInit])

  // 開いた編集対象を記憶（次回は同じ台本・動画で開く）。最近使った動画・台本もここから記録する
  useEffect(() => {
    if (!canOpenDraft(applied)) return
    writeLastProject(ctx, applied)
    rememberRecentVideo(ctx, applied.source_video)
    rememberRecentScript(ctx, applied.script_path)
  }, [applied.script_path, applied.project_dir, applied.source_video])

  // ＋ 新規台本を作成: 名前を検証 → POST /new_script → 一覧を再取得して新しい台本を選択（動画は現在のものを引き継ぐ）
  const submitNewScript = () => {
    if (!newScript || newScript.busy) return
    const name = String(newScript.name || '').trim()
    const slug = scriptNameSlug(name)
    if (!name) {
      setNewScript((x) => (x ? { ...x, error: '台本名を入力してください' } : x))
      return
    }
    if (!slug) {
      setNewScript((x) => (x ? { ...x, error: '台本名に使えない文字が含まれています（/ \\ .. 制御文字）' } : x))
      return
    }
    const projectsDir = (infoQ.data && infoQ.data.projects_dir) || (projectsQ.data && projectsQ.data.projects_dir) || ''
    const projectDir = defaultProjectDir(projectsDir, `/x/${slug}-script.json`)
    const keepVideo = sel.source_video || ''
    setNewScript((x) => (x ? { ...x, busy: true, error: '' } : x))
    ctx
      .rest('/new_script', {
        method: 'POST',
        body: { name, source_video: keepVideo, project_dir: projectDir } satisfies ApiNewScriptPayload,
      })
      .then((res) => {
        if (!res || res.ok === false) {
          setNewScript((x) => (x ? { ...x, busy: false, error: '台本を作成できませんでした' } : x))
          return
        }
        setNewScript(null)
        setProjectsNonce((n) => n + 1) // 台本一覧を再取得
        // 新規台本は下書きに選択するだけ（開くのは「編集対象を開く」）
        setSel({
          script_path: res.script_path,
          project_dir: res.project_dir || projectDir,
          source_video: res.source_video || keepVideo,
        })
        setSelInit(true)
      })
      .catch((e) => {
        const body = errorPayload(e)
        const msg =
          body && body.error === 'exists'
            ? `同じ名前の台本が既にあります: ${String(body.script_path || '').split('/').pop()}`
            : '台本を作成できませんでした: ' + describeError(e)
        setNewScript((x) => (x ? { ...x, busy: false, error: msg } : x))
      })
  }

  const canLoad = canOpenDraft(sel)
  const canLoadApplied = canOpenDraft(applied)
  // 下書きを編集対象へ適用する（未保存があれば確認してから）
  const doApplySelection = (next) => {
    forceReloadRef.current = true
    setApplied({ script_path: next.script_path, project_dir: next.project_dir, source_video: next.source_video })
    setReloadNonce((n) => n + 1)
  }
  const requestOpenSelection = () => {
    if (!canOpenDraft(sel)) return
    if (sharedDocStore.get().dirty) {
      setPendingOpen({ error: '' })
      return
    }
    doApplySelection(sel)
  }
  const confirmOpen = (mode) => {
    if (!pendingOpen) return
    if (mode === 'cancel') {
      setPendingOpen(null)
      return
    }
    if (mode === 'discard') {
      setPendingOpen(null)
      doApplySelection(sel)
      return
    }
    // 保存して開く
    setOpenBusy(true)
    Promise.resolve(saveNow(false)).then((ok) => {
      setOpenBusy(false)
      if (ok) {
        setPendingOpen(null)
        doApplySelection(sel)
      } else {
        setPendingOpen((p) => (p ? { ...p, error: '保存できませんでした（保存競合を解消してから再度お試しください）' } : p))
      }
    })
  }
  const projectQ = useQuery({
    queryKey: ['ce', 'project', applied.script_path, applied.project_dir, applied.source_video, reloadNonce],
    queryFn: () =>
      ctx.rest(
        '/project?' +
          new URLSearchParams({
            script_path: applied.script_path,
            project_dir: applied.project_dir,
            source_video: applied.source_video,
          }).toString()
      ),
    enabled: canLoadApplied,
    staleTime: Infinity,
    gcTime: 0,
    refetchOnWindowFocus: false,
    retry: 1,
  })

  /* ---------- ドキュメント（台本・音声設定・波形）— route と pane で共有する単一ストア ---------- */
  const st = useSyncExternalStore(sharedDocStore.subscribe, sharedDocStore.get)
  const doc = st.doc
  const dirty = st.dirty
  const saveState = st.saveState // 'saved' | 'dirty' | 'saving' | 'error'
  const saveErr = st.saveErr
  const renderStale = st.renderStale
  const [selected, setSelected] = useState(-1)
  const [tab, setTab] = useState('sub')
  const [search, setSearch] = useState('')
  const [dragInfo, setDragInfo] = useState(null)
  const [statusMsg, setStatusMsg] = useState('読み込み待ち')
  const [synthLive, setSynthLive] = useState(null)
  const [focusNewLineNonce, setFocusNewLineNonce] = useState(0)
  const focusNewLineTargetRef = useRef('')
  const synthPrevRef = useRef({ running: false, done: 0, total: 0, currentIndex: null, startedAt: null })
  const forceReloadRef = useRef(false)

  /** /project の再取得結果から、未保存の本文を上書きせずに実測尺(durations / lines[].dur)と波形 peaks だけを反映する。 */
  function mergeProjectAudioMeta(d) {
    const cur = sharedDocStore.get().doc
    if (!cur || !d) return false
    const durations = Array.isArray(d.durations) ? d.durations : null
    const serverLines = (d.script && Array.isArray(d.script.lines)) ? d.script.lines : []
    const byId = new Map()
    const byIndex = []
    const collect = (i, sl) => {
      if (i >= 20000) return
      let val = durations ? Number(durations[i]) : NaN
      if (!(Number.isFinite(val) && val > 0)) val = Number(sl && sl.dur)
      if (!(Number.isFinite(val) && val > 0)) val = null
      byIndex[i] = val
      const id = sl && sl.id !== undefined && sl.id !== null ? String(sl.id) : ''
      if (id && val !== null) byId.set(id, val)
    }
    if (serverLines.length) serverLines.forEach((sl, i) => collect(i, sl))
    else if (durations) durations.forEach((v, i) => collect(i, null))
    if (!serverLines.length && !durations) return false
    let changed = false
    const lines = (cur.lines || []).map((l, i) => {
      const id = l && l.id !== undefined && l.id !== null ? String(l.id) : ''
      let val = null
      if (id && byId.has(id)) val = byId.get(id)
      else if ((!id || byId.size === 0) && byIndex[i] !== undefined) val = byIndex[i]
      if (val !== null && Number(l.dur) !== val) {
        changed = true
        return { ...l, dur: val }
      }
      return l
    })
    const newPeaks = Array.isArray(d.peaks) ? d.peaks : null
    const peaksChanged = Boolean(newPeaks && JSON.stringify(newPeaks) !== JSON.stringify(cur.peaks))
    if (!changed && !peaksChanged) return false
    sharedDocStore.replaceDoc({ ...cur, lines, peaks: peaksChanged ? newPeaks : cur.peaks })
    return true
  }

  useEffect(() => {
    const d = projectQ.data
    if (!d || !d.script) return
    const serverDoc = docFromProject(d, appliedRef.current)
    const lines = serverDoc.lines
    const force = forceReloadRef.current
    forceReloadRef.current = false
    // 同じ台本を別インスタンスが既に開いていれば、サーバー内容で上書きせず共有内容を維持する
    const res = sharedDocStore.load(serverDoc, { force, revision: Number(d.revision || 0) })
    // レンダー完了後の再取得など同じ台本の更新では、実測尺/波形だけを安全にマージする
    const didMeta = mergeProjectAudioMeta(d)
    if (res.loaded || !didMeta) {
      setStatusMsg(
        `${res.loaded ? '読み込み完了' : '共有中の内容を表示中'}: ${lines.length}行 / 動画 ${d.video.width}x${d.video.height} ${Number(d.video.duration || 0).toFixed(1)}秒`
      )
    }
  }, [projectQ.data])

  // 別インスタンスが別の台本を開いたら、こちらの選択欄も合わせる（同じ台本を二重に編集しない）
  useEffect(() => {
    if (!doc || !doc.video) return
    const k = docKeyOf(doc)
    const a = appliedRef.current
    const cur = [a.script_path, a.project_dir, a.source_video].join('|')
    if (k && k !== cur) {
      const next = {
        script_path: doc.script_path || a.script_path,
        project_dir: doc.project_dir || a.project_dir,
        source_video: doc.video.path || a.source_video,
      }
      setApplied(next)
      setSel(next)
    }
  }, [st.docKey])

  // 台本が切り替わったら、このインスタンスの表示状態（選択・再生位置・ズーム・ジョブ）を初期化
  const prevKeyRef = useRef('')
  useEffect(() => {
    if (st.docKey === prevKeyRef.current) return
    prevKeyRef.current = st.docKey
    setSelected(-1)
    setOverrideIdx(null)
    setDragInfo(null)
    setZoom(defaultZoom(layoutMode(rootSize.w))) // ultra は 4 倍で開く（クリップを縦棒にしない）
    setTime(0)
    setJobId(null)
    setJobOut('')
    setSynthLive(null)
    synthPrevRef.current = { running: false, done: 0, total: 0, currentIndex: null, startedAt: null }
  }, [st.docKey])

  const docRef = useRef(null)
  docRef.current = doc
  const selectedRef = useRef(-1)
  selectedRef.current = selected
  const mediaBaseRef = useRef('')
  mediaBaseRef.current = mediaBase
  const projectLineAudio = projectQ.data
    ? (Array.isArray(projectQ.data.line_audio) ? projectQ.data.line_audio : (Array.isArray(projectQ.data.audio_ready) ? projectQ.data.audio_ready : null))
    : null
  const projectAudioStates = projectQ.data && projectQ.data.script && Array.isArray(projectQ.data.script.lines)
    ? projectQ.data.script.lines.map((l) => (l && typeof l.audio_state === 'string' ? l.audio_state : null))
    : null
  const synthInfo: CutlineSynthStatus | null = synthLive || (projectQ.data && projectQ.data.synth) || null
  const synthRunning = Boolean(synthInfo && synthInfo.running)
  const synthDone = Number((synthInfo && synthInfo.done) || 0)
  const synthTotal = Number((synthInfo && synthInfo.total) || 0)
  const synthErrorCount = synthInfo && synthInfo.errors && typeof synthInfo.errors === 'object' ? Object.keys(synthInfo.errors).length : 0
  const lines = doc ? doc.lines : []
  const linesRef = useRef(lines)
  linesRef.current = lines
  const audio = doc ? doc.meta.audio : normalizeAudio(null)

  /* ---------- ビュー状態 ---------- */
  const [splitInitial] = useState(() => readSplitPrefs(ctx))
  const [zoom, setZoom] = useState(1)
  const [basePx, setBasePx] = useState(1)
  const [topH, setTopH] = useState(splitInitial.topH)
  const [inspW, setInspW] = useState(splitInitial.inspW)
  const [time, setTime] = useState(0)
  const [playing, setPlaying] = useState(false)
  const [follow, setFollow] = useState(true)
  const [overrideIdx, setOverrideIdx] = useState(null)
  const [mixOnly, setMixOnly] = useState(false)
  const [bgmPlaying, setBgmPlaying] = useState(false)
  const [jobId, setJobId] = useState(null)
  const [jobOut, setJobOut] = useState('')
  const [jobTail, setJobTail] = useState('')
  const [fitNonce, setFitNonce] = useState(0)
  const [playheadDragging, setPlayheadDragging] = useState(false)

  const zoomRef = useRef(1)
  zoomRef.current = zoom
  const basePxRef = useRef(1)
  basePxRef.current = basePx
  const followRef = useRef(true)
  followRef.current = follow
  const overrideRef = useRef(null)
  overrideRef.current = overrideIdx
  const pxRef = useRef(1)

  /* ---------- レイアウト計測 ---------- */
  const rootRef = useRef(null)
  const workRef = useRef(null)
  const previewPaneRef = useRef(null)
  const stageRef = useRef(null)
  const tlScrollRef = useRef(null)
  const tlContentRef = useRef(null)
  const wrapRef = useRef(null)
  const videoRef = useRef(null)
  const lineAudioRef = useRef(null)
  const syncAudioRef = useRef(null)
  const syncLineRef = useRef(-1)
  const syncLastOffsetRef = useRef(-1)
  const syncEndedIdxRef = useRef(-1)
  const syncRafRef = useRef(0)
  const syncRafLastTimeRef = useRef(0)
  const syncDurationsRef = useRef([])
  if (projectQ.data && Array.isArray(projectQ.data.durations)) syncDurationsRef.current = projectQ.data.durations
  const bgmAudioRef = useRef(null)
  const liveBgmAudioRef = useRef(null)
  const audioMixRef = useRef({
    ctx: null, videoSource: null, videoGain: null,
    voiceSource: null, voiceGain: null,
    bgmSource: null, bgmGain: null,
    lastDuckActive: null, lastGameTarget: null,
  })
  useEffect(() => () => {
    const a = syncAudioRef.current
    if (a) {
      try { a.pause() } catch (e) { /* noop */ }
    }
    const b = liveBgmAudioRef.current
    if (b) {
      try { b.pause() } catch (e) { /* noop */ }
    }
    stopLineSyncRaf()
    syncLineRef.current = -1
    syncLastOffsetRef.current = -1
    syncEndedIdxRef.current = -1
  }, [st.docKey])
  // meta.audio の値変更（スライダー/トグル/BGM選択）を再生中のプレビューへ即時反映
  useEffect(() => {
    applyAudioMix()
    syncLiveBgmToVideo(false)
  }, [audio.voice_db, audio.game_volume, audio.ducking, audio.bgm.path, audio.bgm.volume, audio.bgm.loop])

  const rootSize = useElementSize(rootRef)
  const workSize = useElementSize(workRef)
  const stageSize = useElementSize(stageRef)
  const tlSize = useElementSize(tlScrollRef)

  // 幅 < 900px（ペイン表示など）は縦積み。DOM は同じままクラスとスタイルだけ切り替える
  // （ツリーを組み替えると <video> が作り直されて読み込み直しになるため）。
  const mode = layoutMode(rootSize.w)
  const narrow = mode.narrow
  const ultra = mode.ultra
  const aspect = doc && doc.video.height ? doc.video.width / doc.video.height : 16 / 9
  const maxTopPx = Math.max(MIN_TOP, workSize.h - MIN_TIMELINE - 8)
  const autoTopPx = defaultTopHeight({ workH: workSize.h || 800, minTop: MIN_TOP, minTimeline: MIN_TIMELINE })
  const topPx = clampSplit(topH === null ? autoTopPx : topH, MIN_TOP, maxTopPx)
  const collapseInsp = workSize.h > 0 && workSize.h < 520 // 高さ不足時はインスペクタを畳む
  const maxInspPx = Math.max(INSP_MIN, Math.min(INSP_MAX, workSize.w - 520))
  const inspPx = collapseInsp
    ? 0
    : clampSplit(inspW === null ? defaultInspectorWidth(workSize.h) : inspW, INSP_MIN, maxInspPx)
  const [inspStackH, setInspStackH] = useState(splitInitial.inspStackH)
  // narrow の縦積み: プレビュー min-height 130px + 仕切り 8px を残し、タイムラインは最低 180px。
  // 上段の高さは下段タイムラインとトレードオフし、インスペクタを伸ばすときは上段も伸ばす。
  const maxInspStackPx = Math.max(INSP_STACK_MIN, workSize.h - NARROW_TIMELINE_MIN - NARROW_PREVIEW_MIN_H - 8)
  const inspStackPx = clampSplit(
    inspStackH === null ? narrowInspectorHeight(workSize.h, ultra) : inspStackH,
    INSP_STACK_MIN,
    maxInspStackPx
  )
  const narrowBaseTopPx = Math.max(288, Math.round(workSize.h * 0.62))
  const narrowTopPx = Math.min(
    Math.max(0, workSize.h - NARROW_TIMELINE_MIN),
    Math.max(narrowBaseTopPx, inspStackPx + NARROW_PREVIEW_MIN_H + 8)
  )
  const splitStateRef = useRef({ topH: splitInitial.topH, inspW: splitInitial.inspW, inspStackH: splitInitial.inspStackH })
  splitStateRef.current = { topH, inspW, inspStackH }
  const wrapBox = fitBox(Math.max(0, stageSize.w - STAGE_PAD), Math.max(0, stageSize.h - STAGE_PAD), aspect)

  /* ---------- タイムラインのスケール ---------- */
  useEffect(() => {
    if (!doc || tlSize.w < 50) return
    const span = timelineDuration(
      doc.video.duration || 0,
      doc.lines.map((l) => ({ at: l.at || 0, dur: l.dur || 0 }))
    )
    setBasePx(fitPxPerSec(span, Math.max(200, tlSize.w), 28))
  }, [tlSize.w, fitNonce, doc ? doc.video.path : null, reloadNonce])

  const pxPerSec = zoomPxPerSec(basePx, zoom)
  pxRef.current = pxPerSec
  const clips = useMemo(() => (doc ? doc.lines.map((l) => ({ at: l.at || 0, dur: l.dur || 0 })) : []), [doc ? doc.lines : null])
  const spanDur = doc ? timelineDuration(doc.video.duration || 0, clips) : 1
  const clipLayout = useMemo(() => layoutClips(clips, pxPerSec), [clips, pxPerSec])
  const geom = timelineGeometry(tlSize.h, RULER_H + VTRACK_H, clipLayout.laneCount, LANE_MIN, LANE_GAP, CLIP_MAX_H, LANE_MAX)
  const tickMinPx = ultra ? TICK_MIN_PX_ULTRA : TICK_MIN_PX
  const tickStepSec = tickStep(pxPerSec, tickMinPx)
  const tickList = doc ? ticks(spanDur, pxPerSec, tickMinPx) : []
  const contentW = doc ? Math.max(tlSize.w, Math.ceil(secondsToPx(spanDur, pxPerSec))) : 0

  /* ---------- 保存・オートセーブ（共有ストア + 1 本のタイマーで調停） ---------- */
  const saveMut = useMutation({ mutationFn: (body: ApiSavePayload) => ctx.rest('/save', { method: 'POST', body }) })
  const mountedRef = useRef(true)
  const saveImplRef = useRef(null)

  useEffect(() => {
    mountedRef.current = true
    // 自動保存の実行者は最後にマウントされたインスタンス（route か pane）。タイマー自体はモジュール共有で 1 本。
    const off = sharedAutosave.register((auto) => {
      const f = saveImplRef.current
      return f ? f(auto) : Promise.resolve(false)
    })
    return () => {
      mountedRef.current = false
      off()
      // ペインを閉じる等でアンマウントされても未保存の変更は落とさない（保存中なら beginSave が
      // null を返して何もしない）。共有ストアはモジュールレベルなので、再オープン時はそのまま残る。
      if (sharedDocStore.get().dirty) void saveDocWithCtx(ctx, true)
    }
  }, [])

  async function saveNow(auto) {
    if (!sharedDocStore.get().doc) return false
    if (auto && !sharedDocStore.get().dirty) return true
    const token = sharedDocStore.beginSave() // {doc, rev, gen, revision}。保存中は null（別インスタンスの保存を含む）
    if (!token) return false
    try {
      // base_revision で楽観ロック（サーバ現行と不一致なら 409 revision_conflict）
      const res = await saveMut.mutateAsync(buildPayload(token.doc, { baseRevision: token.revision, by: 'human' }))
      if (res && res.ok) {
        const upToDate = sharedDocStore.markSaved(token, res.revision) // 古い内容のまま 'saved' にしない
        if (mountedRef.current) {
          setStatusMsg(
            `${auto ? '自動保存' : '保存'}しました: ${res.saved}${res.revision !== undefined ? `（rev ${res.revision}）` : ''}${upToDate ? '' : '（保存中の変更を続けて保存します）'}`
          )
        }
        if (!upToDate) scheduleAutosave() // 保存中に入った変更を最新 doc で保存し直す
        return true
      }
      const msg = res && res.message ? String(res.message) : JSON.stringify(res)
      sharedDocStore.markSaveError(msg, token)
      if (mountedRef.current) setStatusMsg('保存失敗: ' + msg)
      return false
    } catch (e) {
      const conflict = conflictOfError(e)
      if (conflict) {
        // 409: 編集内容は残したまま、外部更新（または行ロック）をバナーで知らせる
        const rev = conflict.current_revision
        const msg =
          conflict.error === 'locked'
            ? 'ロック中の行があります（保存していません）'
            : `台本が外部で更新されました（サーバ rev ${rev ?? '?'}）`
        sharedDocStore.markSaveError(msg, token)
        sharedDocStore.setExternal({
          revision: rev === undefined ? null : rev,
          baseRevision: token.revision,
          reason: conflict.error === 'locked' ? 'locked' : 'save_conflict',
          changed: conflict.changed || [],
          lockedIds: conflict.locked_ids || [],
        })
        if (mountedRef.current) setStatusMsg('保存競合: ' + msg + '（再読込かマージを選んでください）')
        return false
      }
      const msg = describeError(e)
      sharedDocStore.markSaveError(msg, token)
      if (mountedRef.current) setStatusMsg('保存失敗: ' + msg)
      return false
    }
  }
  saveImplRef.current = saveNow

  function scheduleAutosave() {
    sharedAutosave.schedule(ctx, AUTOSAVE_MS)
  }

  function markDirty() {
    sharedDocStore.setDirty()
    scheduleAutosave()
  }

  /* ---------- 外部変更の再読込・マージ（ポーリングとバナーから使う） ---------- */
  const selectedIdRef = useRef('')
  useEffect(() => {
    const d = sharedDocStore.get().doc
    selectedIdRef.current = d && selected >= 0 && d.lines[selected] ? String(d.lines[selected].id || '') : ''
  }, [selected, st.docKey, st.revision])

  async function applyExternalDoc(mode) {
    try {
      const d0 = sharedDocStore.get().doc
      const curSel = sel
      const target = {
        script_path: (d0 && d0.script_path) || curSel.script_path,
        project_dir: (d0 && d0.project_dir) || curSel.project_dir,
        source_video: (d0 && d0.video && d0.video.path) || curSel.source_video,
      }
      const data = await ctx.rest('/project?' + new URLSearchParams(target).toString())
      const remoteDoc = docFromProject(data, target)
      const revision = Number(data.revision || 0)
      const stNow = sharedDocStore.get()
      const prevId = selectedIdRef.current
      if (mode === 'merge' && stNow.doc) {
        const merged = mergeExternalDoc(stNow.baseDoc || stNow.doc, stNow.doc, remoteDoc)
        sharedDocStore.absorbRemote(merged.doc, remoteDoc, revision, true)
        scheduleAutosave()
        setStatusMsg(
          merged.conflicts.length
            ? `マージしました（両方変更の ${merged.conflicts.length} 行は自分の編集を優先: ${merged.conflicts.join(', ')}）— 保存します`
            : 'マージしました — 保存します'
        )
      } else {
        // 再読込: サーバ内容で置き換える。選択・再生位置・動画再生は壊さない（同じ DOM のまま doc だけ差し替え）
        sharedDocStore.absorbRemote(remoteDoc, remoteDoc, revision, false)
        setStatusMsg(
          mode === 'auto'
            ? `外部の更新を反映しました（rev ${revision}）`
            : `再読込しました（rev ${revision}）— 自分の未保存編集は破棄されました`
        )
      }
      if (prevId) {
        const nowLines = (sharedDocStore.get().doc && sharedDocStore.get().doc.lines) || []
        const idx = nowLines.findIndex((l) => String(l.id || '') === prevId)
        if (idx >= 0) setSelected(idx)
      }
      return true
    } catch (e) {
      setStatusMsg('再読込に失敗: ' + describeError(e))
      return false
    }
  }

  /* ---------- 外部変更のポーリング（軽量 /revision。ctx.setTimeout の再帰で行う。setInterval 禁止） ---------- */
  const pollKey = st.docKey
  useEffect(() => {
    if (!pollKey) return undefined
    const state = { alive: true, cancel: null }
    const tick = () => {
      if (!state.alive) return
      const cur = sharedDocStore.get()
      const d0 = cur.doc
      if (!d0 || !d0.script_path) return
      Promise.resolve()
        .then(() => ctx.rest('/revision?script_path=' + encodeURIComponent(d0.script_path)))
        .then((info) => {
          if (!state.alive) return
          const now = sharedDocStore.get()
          if (!now.doc) return
          const serverRev = info && info.revision !== undefined && info.revision !== null ? Number(info.revision) : NaN
          const mine = Number(now.revision || 0)
          if (!Number.isFinite(serverRev) || serverRev <= mine) return
          if (sharedDocStore.isSaving()) return // 自分の保存が飛んでいる間のサーバ revision は競合ではない
          if (!now.dirty) {
            void applyExternalDoc('auto') // 未保存ローカル編集なし → 自動で再読込（選択・再生位置は保持）
          } else {
            // 未保存の人の編集あり → 黙って上書きしない。バナーで「外部で更新された」を出す
            sharedDocStore.setExternal({ revision: serverRev, baseRevision: mine, reason: 'external_update' })
          }
        })
        .catch(() => {})
        .then(() => {
          if (state.alive) state.cancel = ctx.setTimeout(tick, REV_POLL_MS)
        })
    }
    state.cancel = ctx.setTimeout(tick, REV_POLL_MS)
    return () => {
      state.alive = false
      if (state.cancel) {
        try {
          state.cancel()
        } catch (e) {
          /* noop */
        }
      }
    }
  }, [pollKey])

  /* ---------- 行音声の自動生成（/api/synth_status）を短周期で確認し、進捗/完了で /project を再取得 ---------- */
  useEffect(() => {
    if (!pollKey) return undefined
    const state = { alive: true, cancel: null }
    const tick = () => {
      if (!state.alive) return
      const cur = sharedDocStore.get()
      const d0 = cur.doc
      if (!d0 || !d0.project_dir) return
      Promise.resolve()
        .then(() => ctx.rest('/synth_status?project_dir=' + encodeURIComponent(d0.project_dir)))
        .then((info) => {
          if (!state.alive || !info || typeof info !== 'object') return
          const next = {
            running: Boolean(info.running),
            queued: Number(info.queued || 0),
            done: Number(info.done || 0),
            total: Number(info.total || 0),
            currentIndex: info.currentIndex === undefined ? null : info.currentIndex,
            errors: info.errors && typeof info.errors === 'object' ? info.errors : {},
            startedAt: info.startedAt === undefined ? null : info.startedAt,
            finishedAt: info.finishedAt === undefined ? null : info.finishedAt,
            providerId: String(info.providerId || ''),
          }
          setSynthLive((prev) => {
            if (!prev) return next
            const same = prev.running === next.running && prev.queued === next.queued && prev.done === next.done && prev.total === next.total &&
              String(prev.currentIndex) === String(next.currentIndex) && JSON.stringify(prev.errors) === JSON.stringify(next.errors) &&
              prev.startedAt === next.startedAt && prev.providerId === next.providerId
            return same ? prev : next
          })
          const prev = synthPrevRef.current
          const stNext = { running: next.running, done: next.done, total: next.total, currentIndex: next.currentIndex, startedAt: next.startedAt }
          const changed = prev.running !== stNext.running || prev.done !== stNext.done || prev.total !== stNext.total ||
            String(prev.currentIndex) !== String(stNext.currentIndex) || String(prev.startedAt) !== String(stNext.startedAt)
          synthPrevRef.current = stNext
          // 進捗・完了・リセットなど synth_status の変化を検知したら /project を再取得する
          if (changed) setReloadNonce((n) => n + 1)
        })
        .catch(() => {})
        .then(() => {
          if (state.alive) state.cancel = ctx.setTimeout(tick, REV_POLL_MS)
        })
    }
    state.cancel = ctx.setTimeout(tick, REV_POLL_MS)
    return () => {
      state.alive = false
      if (state.cancel) {
        try {
          state.cancel()
        } catch (e) {
          /* noop */
        }
      }
    }
  }, [pollKey])

  /* ---------- 挿入した新行: 行一覧/タイムラインをスクロールし、字幕タブのテキスト欄をフォーカス＋全選択 ---------- */
  useEffect(() => {
    if (!focusNewLineNonce) return
    const targetId = focusNewLineTargetRef.current
    if (!targetId) return
    if (tab !== 'sub') return
    const cur = sharedDocStore.get()
    const d0 = cur.doc || docRef.current
    if (!d0) return
    const idx = (d0.lines || []).findIndex((l) => String((l && l.id) || '') === String(targetId))
    if (idx < 0) return
    focusNewLineTargetRef.current = ''
    const root = rootRef.current
    if (root) {
      const rows = root.querySelectorAll ? root.querySelectorAll('.ce-linerow') : []
      const row = rows && rows[idx]
      if (row) {
        try {
          if (typeof row.scrollIntoView === 'function') row.scrollIntoView({ block: 'nearest' })
          else if (row.parentElement && typeof row.parentElement.scrollTop === 'number' && typeof row.offsetTop === 'number') {
            const list = row.parentElement
            const top = row.offsetTop
            const bottom = top + (row.offsetHeight || 0)
            if (top < list.scrollTop) list.scrollTop = Math.max(0, top - 8)
            else if (bottom > list.scrollTop + (list.clientHeight || 0)) list.scrollTop = Math.max(0, bottom - (list.clientHeight || 0) + 8)
          }
        } catch (e) {
          /* noop */
        }
      }
      const tl = tlScrollRef.current
      const tlContent = tlContentRef.current
      const clips = tlContent && tlContent.querySelectorAll ? tlContent.querySelectorAll('.ce-clip') : []
      const clip = clips && clips[idx]
      if (tl && clip) {
        const left = Number(clip.offsetLeft) || 0
        const w = Number(clip.offsetWidth) || 0
        const viewW = Number(tl.clientWidth) || 0
        if (left < tl.scrollLeft) tl.scrollLeft = Math.max(0, left - 12)
        else if (viewW > 0 && left + w > tl.scrollLeft + viewW) tl.scrollLeft = Math.max(0, left - viewW / 2 + w / 2)
      }
      const ta = root.querySelector ? root.querySelector('.ce-tabpane textarea') : null
      if (ta && typeof ta.focus === 'function') {
        try {
          ta.focus()
          if (typeof ta.select === 'function') ta.select()
        } catch (e) {
          /* noop */
        }
      }
    }
  }, [focusNewLineNonce, tab, selected])

  /* ---------- 変更履歴（履歴タブが開いているときだけ取得。保存で revision が進むと取り直す） ---------- */
  const historyQ = useQuery({
    queryKey: ['ce', 'history', st.docKey, st.revision, tab === 'hist' ? 1 : 0],
    queryFn: () => ctx.rest('/history?script_path=' + encodeURIComponent((doc && doc.script_path) || '') + '&limit=' + HISTORY_LIMIT),
    enabled: Boolean(doc && doc.script_path && tab === 'hist'),
    staleTime: 0,
    refetchOnWindowFocus: false,
    retry: 0,
  })

  /* ---------- レンダーのジョブ（React Query でポーリング） ---------- */
  const jobQ = useQuery({
    queryKey: ['ce', 'job', jobId],
    queryFn: () => ctx.rest('/job/' + jobId),
    enabled: Boolean(jobId),
    refetchInterval: jobId ? POLL_MS : false,
    refetchOnWindowFocus: false,
    staleTime: 0,
    gcTime: 0,
    retry: 0,
  })

  useEffect(() => {
    const j = jobQ.data
    if (!j || !jobId) return
    setJobTail(j.tail || '')
    if (j.status && j.status !== 'running') {
      setJobId(null)
      if (j.status === 'ok') {
        sharedDocStore.setRenderStale(false)
        setStatusMsg(`完成: ${j.out || jobOut}`)
        setReloadNonce((n) => n + 1) // 再レンダーで変わった行音声の実測尺・波形・line_audio を /project から再取得
      } else setStatusMsg(`レンダー失敗: ${j.status} / 出力: ${j.out || jobOut}`)
    } else {
      setStatusMsg(`レンダー running / ${j.elapsed}s / 出力: ${j.out || jobOut}`)
    }
  }, [jobQ.data, jobId, jobOut])

  async function startRender() {
    const d = docRef.current
    if (!d) return
    if (sharedDocStore.get().dirty) await saveNow(false)
    setJobId(null)
    setJobTail('')
    setStatusMsg('レンダー開始…')
    try {
      const renderBody: ApiRenderPayload = {
        script_path: d.script_path,
        project_dir: d.project_dir,
        source_video: d.video.path,
        start: 0,
        length: null,
        out_name: 'render.mp4',
        mix_only: mixOnly,
      }
      const res = await ctx.rest('/render', { method: 'POST', body: renderBody })
      setJobOut(res.out || '')
      setJobId(res.job_id)
    } catch (e) {
      setStatusMsg('レンダー開始失敗: ' + describeError(e))
    }
  }

  /* ---------- 行・音声の更新（共有ドキュメント。Undo/Redo 履歴はストア側が持つ） ---------- */
  function mutate(fn) {
    if (sharedDocStore.mutate(fn)) scheduleAutosave()
  }

  function undo() {
    if (sharedDocStore.undo()) scheduleAutosave()
  }

  function redo() {
    if (sharedDocStore.redo()) scheduleAutosave()
  }

  function insertLineAfter(index) {
    const d = sharedDocStore.get().doc || docRef.current
    if (!d) return
    const curLines = Array.isArray(d.lines) ? d.lines : []
    const rowIdx = index === null || index === undefined
      ? (curLines.length ? curLines.length - 1 : -1)
      : Math.max(0, Math.min(curLines.length - 1, Number(index)))
    const durations = (projectQ.data && Array.isArray(projectQ.data.durations))
      ? projectQ.data.durations
      : (Array.isArray(syncDurationsRef.current) ? syncDurationsRef.current : [])
    const at = insertAfterAt(curLines, rowIdx, durations, d.video && d.video.duration)
    const id = nextLineId(curLines)
    const newLine = { id, at, text: '新しい行', locked: false }
    let newIndex = -1
    mutate((prev) => {
      const lines = Array.isArray(prev.lines) ? prev.lines : []
      if (lines.some((l) => String((l && l.id) || '') === id)) return prev
      const next = sortInsertedLines(lines, newLine)
      newIndex = next.findIndex((l) => String((l && l.id) || '') === id)
      return { ...prev, lines: next }
    })
    if (newIndex < 0) return
    setTab('sub')
    setSelected(newIndex)
    setOverrideIdx(newIndex)
    focusNewLineTargetRef.current = id
    setFocusNewLineNonce((n) => n + 1)
  }

  function updateLine(index, patch) {
    mutate((prev) => {
      if (index < 0 || index >= prev.lines.length) return prev
      const cur = prev.lines[index]
      if (cur.locked && !Object.prototype.hasOwnProperty.call(patch || {}, 'locked')) return prev // ロック中は解除後に編集
      let changed = false
      for (const k of Object.keys(patch)) {
        if (cur[k] !== patch[k] && !(k === 'pos' && cur.pos && patch.pos && cur.pos.x === patch.pos.x && cur.pos.y === patch.pos.y)) changed = true
      }
      if (!changed) return prev
      const next = prev.lines.slice()
      next[index] = { ...cur, ...patch }
      return { ...prev, lines: next }
    })
  }

  function updateAudio(patch) {
    mutate((prev) => ({ ...prev, meta: { ...prev.meta, audio: { ...prev.meta.audio, ...patch } } }))
  }

  function updateBgm(patch) {
    mutate((prev) => ({
      ...prev,
      meta: { ...prev.meta, audio: { ...prev.meta.audio, bgm: { ...prev.meta.audio.bgm, ...patch } } },
    }))
  }

  /* ---------- プレビューのライブ・ミックス（Web Audio / HTML音量フォールバック） ---------- */
  function audioMixElementAttach(ctx, mix, el, srcKey, gainKey) {
    if (!el || mix[srcKey] || typeof ctx.createMediaElementSource !== 'function') return
    try {
      const src = ctx.createMediaElementSource(el)
      if (!src) return
      let gain = null
      if (typeof ctx.createGain === 'function') {
        gain = ctx.createGain()
        if (gain) {
          try { if (gain.gain) gain.gain.value = 1 } catch (e) { /* noop */ }
          if (typeof gain.connect === 'function' && ctx.destination) gain.connect(ctx.destination)
        }
      }
      if (typeof src.connect === 'function') src.connect(gain || ctx.destination)
      mix[srcKey] = src
      if (gain) mix[gainKey] = gain
    } catch (e) {
      /* この要素は HTMLAudioElement.volume フォールバック */
    }
  }

  function ensureAudioMixSources(ctx) {
    const mix = audioMixRef.current
    if (!ctx || !mix || mix.ctx !== ctx) return
    audioMixElementAttach(ctx, mix, videoRef.current, 'videoSource', 'videoGain')
    audioMixElementAttach(ctx, mix, syncAudioRef.current, 'voiceSource', 'voiceGain')
    audioMixElementAttach(ctx, mix, liveBgmAudioRef.current, 'bgmSource', 'bgmGain')
  }

  /** 初回 play のユーザー操作内で AudioContext を生成/resume し、各要素を1回だけグラフへ接続する。 */
  function ensureAudioMixGraph() {
    const mix = audioMixRef.current
    const root = typeof window !== 'undefined' ? window : (typeof globalThis !== 'undefined' ? globalThis : null)
    const Ctor = root && (root.AudioContext || root.webkitAudioContext)
    if (!Ctor) return null
    // 実ブラウザで絶対URLの media_base がページと別オリジンの場合、MediaElementSource は CORS 無しで無音になるため HTML 音量へフォールバック
    const mb = String(mediaBaseRef.current || '')
    let nativeCtor = false
    try { nativeCtor = /\[native code\]/.test(Function.prototype.toString.call(Ctor)) } catch (e) { nativeCtor = false }
    if (nativeCtor && /^https?:\/\//i.test(mb)) {
      try {
        const po = root.location && root.location.origin
        const mo = new URL(mb).origin
        if (po && po !== 'null' && po !== mo) return null
      } catch (e) { /* noop */ }
    }
    if (mix.ctx) {
      ensureAudioMixSources(mix.ctx)
      try {
        if (typeof mix.ctx.resume === 'function') {
          const pr = mix.ctx.resume()
          if (pr && typeof pr.catch === 'function') pr.catch(() => {})
        }
      } catch (e) { /* noop */ }
      return mix.ctx
    }
    let ctx = null
    try { ctx = new Ctor() } catch (e) { return null }
    mix.ctx = ctx
    mix.lastDuckActive = null
    mix.lastGameTarget = null
    ensureAudioMixSources(ctx)
    try {
      if (typeof ctx.resume === 'function') {
        const pr = ctx.resume()
        if (pr && typeof pr.catch === 'function') pr.catch(() => {})
      }
    } catch (e) { /* noop */ }
    return ctx
  }

  function setAudioGainParam(ctx, gainNode, target, smoothTau) {
    if (!gainNode || !gainNode.gain) return
    const param = gainNode.gain
    const now = ctx && Number.isFinite(Number(ctx.currentTime)) ? Number(ctx.currentTime) : 0
    if (smoothTau && typeof param.setTargetAtTime === 'function') {
      try {
        if (typeof param.cancelScheduledValues === 'function') param.cancelScheduledValues(now)
        param.setTargetAtTime(target, now, smoothTau)
        return
      } catch (e) { /* fall through */ }
    }
    try {
      if (typeof param.cancelScheduledValues === 'function') param.cancelScheduledValues(now)
    } catch (e) { /* noop */ }
    try { param.value = target } catch (e) { /* noop */ }
  }

  /** meta.audio の現在値（voice_db / game_volume / ducking / bgm.volume）を gain と要素へ適用。 */
  function applyAudioMix() {
    const mix = audioMixRef.current
    const cur = normalizeAudio(docRef.current ? docRef.current.meta.audio : null)
    const v = videoRef.current
    const syncA = syncAudioRef.current
    const liveB = liveBgmAudioRef.current
    // ダッキングは行番号ではなく、実際に行音声が鳴っているか（paused/ended）で判定
    const voiceActive = Boolean(syncA && !mediaIsPaused(syncA) && !mediaIsEnded(syncA))
    const gameTarget = effectiveGameGain(cur, voiceActive)
    const voiceTarget = effectiveVoiceGain(cur)
    const bgmTarget = effectiveBgmGain(cur)
    if (mix.ctx) ensureAudioMixSources(mix.ctx)
    const graphVideo = Boolean(mix.ctx && mix.videoGain)
    const graphVoice = Boolean(mix.ctx && mix.voiceGain)
    const graphBgm = Boolean(mix.ctx && mix.bgmGain)
    if (graphVideo) {
      if (v) { try { v.volume = 1 } catch (e) { /* noop */ } }
      const duckChanged = mix.lastDuckActive !== null && mix.lastDuckActive !== voiceActive
      const tau = duckChanged ? (voiceActive ? 0.03 : 0.35) : null
      const targetChanged = mix.lastGameTarget === null || Math.abs(Number(mix.lastGameTarget) - gameTarget) > 1e-6
      if (duckChanged) setAudioGainParam(mix.ctx, mix.videoGain, gameTarget, tau)
      else if (targetChanged) setAudioGainParam(mix.ctx, mix.videoGain, gameTarget, null)
    } else if (v) {
      try { v.volume = clamp(gameTarget, 0, 1) } catch (e) { /* noop */ }
    }
    mix.lastDuckActive = voiceActive
    mix.lastGameTarget = gameTarget
    if (graphVoice) {
      if (syncA) { try { syncA.volume = 1 } catch (e) { /* noop */ } }
      setAudioGainParam(mix.ctx, mix.voiceGain, voiceTarget, null)
    } else if (syncA) {
      try { syncA.volume = clamp(voiceTarget, 0, 1) } catch (e) { /* noop */ }
    }
    if (graphBgm) {
      if (liveB) { try { liveB.volume = 1 } catch (e) { /* noop */ } }
      setAudioGainParam(mix.ctx, mix.bgmGain, bgmTarget, null)
    } else if (liveB) {
      try { liveB.volume = clamp(bgmTarget, 0, 1) } catch (e) { /* noop */ }
    }
    // テスト・デバッグ用の観測値（非表示属性のみ）
    if (v) {
      v.dataset.ceMixMode = graphVideo ? 'webaudio' : 'html'
      v.dataset.ceGameGain = String(Number(gameTarget.toFixed(4)))
      v.dataset.ceDuck = voiceActive ? '1' : '0'
    }
    if (syncA) syncA.dataset.ceVoiceGain = String(Number(voiceTarget.toFixed(4)))
    if (liveB) liveB.dataset.ceBgmGain = String(Number(bgmTarget.toFixed(4)))
  }

  function stopManualBgmPreview() {
    const a = bgmAudioRef.current
    if (a && !mediaIsPaused(a)) {
      try { a.pause() } catch (e) { /* noop */ }
    }
    if (bgmPlaying) setBgmPlaying(false)
  }

  function stopLiveBgmAudio() {
    const a = liveBgmAudioRef.current
    if (a) {
      try { a.pause() } catch (e) { /* noop */ }
    }
  }

  /** 動画再生中の BGM プレビュー（ループ/音量は meta.audio.bgm、位置は動画時刻に同期）。 */
  function syncLiveBgmToVideo(forceSeek) {
    const a = liveBgmAudioRef.current
    const v = videoRef.current
    const d = docRef.current
    if (!a || !v || !d) return
    const cur = normalizeAudio(d.meta.audio)
    const bgm = cur.bgm
    const path = bgm.path ? String(bgm.path).trim() : ''
    if (!path) {
      try { a.pause() } catch (e) { /* noop */ }
      applyAudioMix()
      return
    }
    const url = `${mediaUrl(mediaBaseRef.current, '/api/bgm_audio')}?path=${encodeURIComponent(path)}`
    if (a.dataset.path !== url) {
      a.dataset.path = url
      a.src = url
    }
    a.loop = Boolean(bgm.loop)
    const vt = Number(v.currentTime) || 0
    const dur = Number(a.duration)
    let target = null
    if (Number.isFinite(dur) && dur > 0) {
      if (bgm.loop) target = vt % dur
      else target = vt < dur ? vt : null
    } else {
      target = vt
    }
    if (target !== null) {
      const curT = Number(a.currentTime) || 0
      const drift = Math.abs(curT - target)
      if (forceSeek ? drift > 0.02 : (drift > 0.25 || mediaIsPaused(a))) {
        try { a.currentTime = Math.max(0, target) } catch (e) { /* noop */ }
      }
    }
    if (mediaIsPaused(v) || target === null) {
      try { a.pause() } catch (e) { /* noop */ }
      applyAudioMix()
      return
    }
    if (mediaIsPaused(a)) {
      try {
        const pr = a.play()
        if (pr && typeof pr.catch === 'function') pr.catch(() => {})
      } catch (e) { /* noop */ }
    }
    applyAudioMix()
  }

  /* ---------- 動画・シーク・再生 ---------- */
  function stopLineSyncRaf() {
    if (syncRafRef.current && typeof window !== 'undefined' && typeof window.cancelAnimationFrame === 'function') {
      try { window.cancelAnimationFrame(syncRafRef.current) } catch (e) { /* noop */ }
    }
    syncRafRef.current = 0
  }

  function stopSyncedLineAudio() {
    const a = syncAudioRef.current
    if (a) {
      try { a.pause() } catch (e) { /* noop */ }
    }
    syncLineRef.current = -1
    syncLastOffsetRef.current = -1
    syncEndedIdxRef.current = -1
    applyAudioMix()
  }

  function onSyncAudioEnded() {
    if (syncLineRef.current >= 0) syncEndedIdxRef.current = syncLineRef.current
    syncLineRef.current = -1
    syncLastOffsetRef.current = -1
    applyAudioMix()
  }

  function lineAudioUrlFor(d, index) {
    let u = `${mediaUrl(mediaBaseRef.current, '/api/line_audio')}?project_dir=${encodeURIComponent(d.project_dir)}&index=${index}`
    if (d.script_path) u += `&script_path=${encodeURIComponent(d.script_path)}`
    return u
  }

  function startSyncedLineAudio(index, offset, force) {
    const a = syncAudioRef.current
    const d = docRef.current
    if (!a || !d || index < 0) return
    const line = d.lines ? d.lines[index] : null
    if (!line) return
    const url = lineAudioUrlFor(d, index)
    if (syncLineRef.current !== index || force) {
      try { a.pause() } catch (e) { /* noop */ }
    }
    if (a.dataset.syncUrl !== url) {
      a.src = url
      a.dataset.syncUrl = url
    }
    a.dataset.syncIndex = String(index)
    const off = Math.max(0, Number(offset) || 0)
    try { a.currentTime = off } catch (e) { /* noop */ }
    syncLineRef.current = index
    syncLastOffsetRef.current = off
    syncEndedIdxRef.current = -1
    try {
      const p = a.play()
      if (p && typeof p.catch === 'function') p.catch(() => { applyAudioMix() }) // 404/未生成・自動再生ポリシーは無音のまま
    } catch (e) {
      /* 404/未生成は無音のまま続行 */
    }
    applyAudioMix() // ダッキング ON なら行音声の再生開始に合わせてゲーム音を下げる
  }

  function syncLineAudioToVideo(force) {
    const v = videoRef.current
    const d = docRef.current
    const a = syncAudioRef.current
    if (!v || !d || !a) return
    if (mediaIsPaused(v)) {
      stopSyncedLineAudio()
      return
    }
    const t = Number(v.currentTime || 0)
    if (force) {
      // シーク/再開時は新しい位置を基準にする（rAF の跨ぎ検出にも反映）
      syncRafLastTimeRef.current = t
      syncEndedIdxRef.current = -1
    }
    const idx = lineSyncIndexAt(d.lines || [], syncDurationsRef.current, t)
    if (idx < 0) {
      // シーク/一時停止/停止で区間外なら即停止。通常再生中は行音声の ended まで鳴らす
      if (force) {
        stopSyncedLineAudio()
      }
      return
    }
    if (!force && idx === syncEndedIdxRef.current && idx !== syncLineRef.current) return // 再生済み（ended）の同じ行を再開始しない
    const line = d.lines[idx] || {}
    const at = Number(line.at) || 0
    const offset = Math.max(0, t - at)
    if (!force && idx === syncLineRef.current) return // 同じ行は二重再生しない
    if (
      force &&
      idx === syncLineRef.current &&
      syncLastOffsetRef.current >= 0 &&
      Math.abs(syncLastOffsetRef.current - offset) < 0.02 &&
      !mediaIsPaused(a) &&
      !mediaIsEnded(a)
    ) {
      return // seekTo と seeked の二重呼び出し等で同じ位置を再開始しない
    }
    startSyncedLineAudio(idx, offset, Boolean(force))
  }

  /** 再生中の rAF 監視: timeupdate(約4Hz) を待たず、行の at を跨いだ瞬間に offset=0 で開始する。 */
  function lineSyncRafTick() {
    const v = videoRef.current
    const d = docRef.current
    if (!v || !d || mediaIsPaused(v) || mediaIsEnded(v)) return
    const t = Number(v.currentTime || 0)
    const last = Number(syncRafLastTimeRef.current || 0)
    if (t + 0.25 < last) {
      // 巻き戻し/ループ等: シーク相当で現在位置に合わせ直す
      syncRafLastTimeRef.current = t
      syncLineAudioToVideo(true)
      return
    }
    if (t > last) {
      const lines = d.lines || []
      const durations = syncDurationsRef.current || []
      let cross = -1
      for (let i = 0; i < lines.length; i++) {
        const line = lines[i] || {}
        const at = Number(line.at) || 0
        if (at > last + 0.0005 && at <= t + 0.0005) {
          const dur = lineSyncDuration(line, i, durations)
          if (t < at + dur) {
            cross = i
            break
          }
        }
      }
      if (cross >= 0 && cross !== syncLineRef.current) {
        syncEndedIdxRef.current = -1
        startSyncedLineAudio(cross, 0, true) // 行頭は offset=0 で欠けなく開始
      }
    }
    syncRafLastTimeRef.current = t
  }

  function startLineSyncRaf() {
    stopLineSyncRaf()
    if (typeof window === 'undefined' || typeof window.requestAnimationFrame !== 'function') return
    const v = videoRef.current
    if (!v || mediaIsPaused(v) || mediaIsEnded(v)) return
    syncRafLastTimeRef.current = Number(v.currentTime || 0)
    const loop = () => {
      syncRafRef.current = 0
      const vv = videoRef.current
      const dd = docRef.current
      if (!vv || !dd || mediaIsPaused(vv) || mediaIsEnded(vv)) return
      lineSyncRafTick()
      if (!mediaIsPaused(vv) && !mediaIsEnded(vv)) {
        syncRafRef.current = window.requestAnimationFrame(loop)
      }
    }
    syncRafRef.current = window.requestAnimationFrame(loop)
  }

  function onVideoPlay() {
    setPlaying(true)
    ensureAudioMixGraph()
    stopManualBgmPreview() // 動画再生と BGM 単独試聴が二重にならないようにする
    applyAudioMix()
    syncLineAudioToVideo(true)
    syncLiveBgmToVideo(true)
    startLineSyncRaf()
  }

  function onVideoPause() {
    setPlaying(false)
    stopLineSyncRaf()
    stopSyncedLineAudio()
    stopLiveBgmAudio()
    applyAudioMix()
  }

  function seekTo(t) {
    const v = videoRef.current
    if (!v) return
    const d = docRef.current
    const max = Number.isFinite(v.duration) ? v.duration : d ? d.video.duration : 0
    const next = Math.max(0, Math.min(t, max || t))
    try {
      v.currentTime = next
    } catch (e) {
      /* seek できない状態でも致命ではない */
    }
    setOverrideIdx(null)
    setTime(next)
    // シーク先が行区間内なら行音声もオフセットから再生（区間外は停止）。onSeeked との二重開始は sync 側で抑止
    syncLineAudioToVideo(true)
    syncLiveBgmToVideo(true)
  }

  function togglePlay() {
    const v = videoRef.current
    if (!v) return
    if (mediaIsPaused(v)) {
      ensureAudioMixGraph() // 初回 play のユーザー操作内で AudioContext を生成/resume
      stopManualBgmPreview()
      applyAudioMix()
      const p = v.play()
      if (p && p.catch) p.catch(() => {})
      if (!mediaIsPaused(v)) {
        setPlaying(true)
        syncLineAudioToVideo(true) // テスト用スタブ等で onPlay が来ない場合も開始
        syncLiveBgmToVideo(true)
        startLineSyncRaf()
      }
    } else {
      v.pause()
      stopLineSyncRaf()
      stopSyncedLineAudio()
      stopLiveBgmAudio()
      setPlaying(false)
      applyAudioMix()
    }
  }

  function playLineAudio(index) {
    const a = lineAudioRef.current
    const d = docRef.current
    if (!a || !d || index < 0) return
    const base = mediaBaseRef.current
    a.src = `${mediaUrl(base, '/api/line_audio')}?project_dir=${encodeURIComponent(d.project_dir)}&index=${index}` + (d.script_path ? `&script_path=${encodeURIComponent(d.script_path)}` : '')
    try {
      a.currentTime = 0
    } catch (e) {
      /* noop */
    }
    const p = a.play()
    if (p && p.catch) p.catch(() => {})
  }

  function toggleBgmPreview() {
    const a = bgmAudioRef.current
    const d = docRef.current
    if (!a || !d || !d.meta.audio.bgm.path) return
    const bgm = d.meta.audio.bgm
    if (a.paused) {
      stopLiveBgmAudio() // 動画再生中の BGM プレビューと二重にしない
      const url = `${mediaUrl(mediaBaseRef.current, '/api/bgm_audio')}?path=${encodeURIComponent(bgm.path)}`
      if (a.dataset.path !== url) {
        a.src = url
        a.dataset.path = url
      }
      a.loop = Boolean(bgm.loop)
      a.volume = Math.min(1, Math.max(0, bgm.volume))
      try {
        a.currentTime = 0
      } catch (e) {
        /* noop */
      }
      const p = a.play()
      if (p && p.catch) p.catch(() => setBgmPlaying(false))
    } else {
      a.pause()
    }
  }

  /* ---------- 選択・クリップ操作 ---------- */
  const dragRef = useRef(null)
  const posDragRef = useRef(null)
  const splitRef = useRef(null)
  const playheadDragRef = useRef(null)
  const pendingScrollRef = useRef(null)

  function replaceDoc(next) {
    sharedDocStore.replaceDoc(next)
  }

  function pushHistory(snapshot) {
    sharedDocStore.pushHistory(snapshot)
  }

  /** ドラッグ中の一時更新（履歴は確定時に 1 回だけ積む）。 */
  function dragSetAt(index, at) {
    const prev = sharedDocStore.get().doc
    if (!prev || !prev.lines[index]) return
    if ((prev.lines[index].at || 0) === at) return
    const lines = prev.lines.slice()
    lines[index] = { ...lines[index], at }
    replaceDoc({ ...prev, lines })
  }

  function dragSetPos(index, pos) {
    const prev = sharedDocStore.get().doc
    if (!prev || !prev.lines[index]) return
    const cur = prev.lines[index].pos
    if (cur && cur.x === pos.x && cur.y === pos.y) return
    const lines = prev.lines.slice()
    lines[index] = { ...lines[index], pos }
    replaceDoc({ ...prev, lines })
  }

  /** 選択だけを行う（再生位置は変えない。頭出しは明示操作）。 */
  function selectClip(index) {
    setSelected(index)
    const d = docRef.current
    if (!d || !d.lines[index]) return
    setOverrideIdx(index)
  }

  /** 行の時刻へシークしてその行を選択（行一覧タイムスタンプのクリック/Enter）。 */
  function jumpLineToAt(index, at) {
    seekTo(Number(at) || 0)
    selectClip(index)
  }

  /** ドラッグ取消（Esc）。開始前のドキュメントへ戻す。 */
  function cancelDrag() {
    if (splitRef.current) {
      cancelSplitDrag(true)
      return true
    }
    if (playheadDragRef.current) {
      const pg = playheadDragRef.current
      playheadDragRef.current = null
      try { if (pg.target && pg.target.releasePointerCapture && pg.pointerId !== undefined) pg.target.releasePointerCapture(pg.pointerId) } catch (err) { /* noop */ }
      setPlayheadDragging(false)
      return true
    }
    const g = dragRef.current
    if (g) {
      dragRef.current = null
      setDragInfo(null)
      if (g.startDoc) replaceDoc(g.startDoc)
      return true
    }
    const p = posDragRef.current
    if (p) {
      posDragRef.current = null
      if (p.startDoc) replaceDoc(p.startDoc)
      return true
    }
    return false
  }

  /** プレイヘッドのドラッグ位置 → タイムライン内容左端基準で時刻へ変換してシーク。 */
  function playheadScrubAt(clientX, contentEl) {
    const content = contentEl || tlContentRef.current
    if (!content) return
    const rect = content.getBoundingClientRect()
    if (!rect || rect.width <= 0) return
    const max = docRef.current && docRef.current.video ? (docRef.current.video.duration || null) : null
    const x = clamp(Number(clientX) - rect.left, 0, rect.width)
    seekTo(seekSeconds(x, pxRef.current, max))
  }

  function playheadMaybeAutoScroll(clientX) {
    const sc = tlScrollRef.current
    if (!sc) return
    const r = sc.getBoundingClientRect()
    if (!r || r.width <= 0) return
    const edge = 24
    if (clientX < r.left + edge) sc.scrollLeft = Math.max(0, sc.scrollLeft - (r.left + edge - clientX))
    else if (clientX > r.right - edge) sc.scrollLeft += clientX - (r.right - edge)
  }

  function onPlayheadPointerDown(e) {
    if (e.button !== undefined && e.button !== 0) return
    e.stopPropagation()
    e.preventDefault()
    const target = e.currentTarget
    const content = tlContentRef.current || (target && target.parentElement)
    playheadDragRef.current = { pointerId: e.pointerId, content, target }
    try {
      if (target && target.setPointerCapture && e.pointerId !== undefined) target.setPointerCapture(e.pointerId)
    } catch (err) {
      /* noop */
    }
    const v = videoRef.current
    if (v && !mediaIsPaused(v)) {
      try { v.pause() } catch (err) { /* noop */ }
      setPlaying(false)
    }
    stopSyncedLineAudio()
    setPlayheadDragging(true)
    // クリックだけ（動かさず release）でもその位置へシーク（背景クリック相当）
    playheadScrubAt(e.clientX, content)
  }

  function onPlayheadPointerMove(e) {
    if (!playheadDragRef.current) return
    e.stopPropagation()
    playheadMaybeAutoScroll(e.clientX)
    playheadScrubAt(e.clientX, playheadDragRef.current.content)
  }

  function onPlayheadPointerUp(e) {
    const g = playheadDragRef.current
    if (!g) return
    e.stopPropagation()
    playheadDragRef.current = null
    try {
      if (g.target && g.target.releasePointerCapture && g.pointerId !== undefined) g.target.releasePointerCapture(g.pointerId)
    } catch (err) {
      /* noop */
    }
    setPlayheadDragging(false)
  }

  function onClipPointerDown(index, e) {
    if (e.button !== 0) return
    e.stopPropagation()
    const d = docRef.current
    if (!d) return
    selectClip(index)
    if (d.lines[index].locked) return // ロック中の行はドラッグ移動しない（タブで選択と頭出しのみ）
    dragRef.current = {
      index,
      startX: e.clientX,
      startAt: d.lines[index].at || 0,
      moved: false,
      startDoc: d,
    }
    try {
      if (e.currentTarget && e.currentTarget.setPointerCapture) e.currentTarget.setPointerCapture(e.pointerId)
    } catch (err) {
      /* noop */
    }
    const v = videoRef.current
    if (v) v.pause()
    stopSyncedLineAudio()
  }

  function onClipPointerMove(e) {
    const g = dragRef.current
    if (!g) return
    const dx = e.clientX - g.startX
    if (!g.moved && Math.abs(dx) < 3) return
    g.moved = true
    const d = docRef.current
    if (!d) return
    const next = moveClipStart(g.startAt, dx, pxRef.current)
    dragSetAt(g.index, next)
    setOverrideIdx(g.index)
    setDragInfo({ index: g.index, at: next, startAt: g.startAt })
  }

  function onClipPointerUp() {
    const g = dragRef.current
    if (!g) return
    dragRef.current = null
    setDragInfo(null)
    const d = docRef.current
    if (!d) return
    if (g.moved && g.startDoc && g.startDoc !== d) {
      pushHistory(g.startDoc)
      markDirty()
    }
    // クリックは選択のみ。再生位置は動かさない（頭出しは明示操作）。
  }

  function onSubPointerDown(e) {
    if (e.button !== 0) return
    const d = docRef.current
    const wrap = wrapRef.current
    const idx = overrideRef.current !== null ? overrideRef.current : activeIndexAt(
      (d ? d.lines : []).map((l) => ({ at: l.at || 0, dur: l.dur || 0 })),
      (videoRef.current && videoRef.current.currentTime) || 0
    )
    if (!d || !wrap || idx < 0) return
    e.preventDefault()
    e.stopPropagation()
    const line = d.lines[idx]
    const pos = linePos(line, d.video, d.meta)
    const r = wrap.getBoundingClientRect()
    posDragRef.current = {
      idx,
      px: e.clientX,
      py: e.clientY,
      x: pos.x,
      y: pos.y,
      w: Math.max(1, r.width),
      h: Math.max(1, r.height),
      startDoc: d,
    }
    try {
      if (e.currentTarget && e.currentTarget.setPointerCapture) e.currentTarget.setPointerCapture(e.pointerId)
    } catch (err) {
      /* noop */
    }
    const v = videoRef.current
    if (v) v.pause()
    stopSyncedLineAudio()
  }

  function onSubPointerMove(e) {
    const g = posDragRef.current
    const d = docRef.current
    if (!g || !d) return
    const nx = g.x + ((e.clientX - g.px) / g.w) * d.video.width
    const ny = g.y + ((e.clientY - g.py) / g.h) * d.video.height
    dragSetPos(g.idx, {
      x: clamp(Math.round(nx), 0, d.video.width),
      y: clamp(Math.round(ny), 0, d.video.height),
    })
  }

  function onSubPointerUp() {
    const g = posDragRef.current
    posDragRef.current = null
    if (!g) return
    const d = docRef.current
    if (g.startDoc && d && g.startDoc !== d) {
      pushHistory(g.startDoc)
      markDirty()
    }
  }

  function nudge(delta) {
    const idx = selectedRef.current
    const d = docRef.current
    if (idx < 0 || !d) return
    const line = d.lines[idx]
    if (!line) return
    const next = nudgeSeconds(line.at || 0, delta)
    updateLine(idx, { at: next })
    seekTo(next + 0.01)
    markDirty()
  }

  /* ---------- スプリッタ ---------- */
  const splitBodyRef = useRef(null)
  const splitRafRef = useRef(0)

  function saveSplitPrefs(overrides?) {
    const cur = { ...splitStateRef.current, ...(overrides || {}) }
    splitStateRef.current = cur
    if (!ctx || !ctx.storage || typeof ctx.storage.set !== 'function') return
    try {
      ctx.storage.set(SPLIT_STORE_KEY, {
        topH: cur.topH === undefined ? null : cur.topH,
        inspW: cur.inspW === undefined ? null : cur.inspW,
        inspStackH: cur.inspStackH === undefined ? null : cur.inspStackH,
      })
    } catch (e) {
      /* noop */
    }
  }

  function lockSplitBody(axis) {
    if (typeof document === 'undefined' || !document.body) return
    const b = document.body
    if (!splitBodyRef.current) {
      splitBodyRef.current = { userSelect: b.style.userSelect || '', cursor: b.style.cursor || '' }
    }
    try {
      b.style.userSelect = 'none'
      b.style.cursor = axis === 'i' ? 'row-resize' : 'col-resize'
    } catch (e) { /* noop */ }
    try { b.classList.add('ce-split-dragging') } catch (e) { /* noop */ }
  }

  function unlockSplitBody() {
    if (typeof document === 'undefined' || !document.body) return
    const b = document.body
    const prev = splitBodyRef.current
    splitBodyRef.current = null
    try {
      b.style.userSelect = prev ? prev.userSelect : ''
      b.style.cursor = prev ? prev.cursor : ''
    } catch (e) { /* noop */ }
    try { b.classList.remove('ce-split-dragging') } catch (e) { /* noop */ }
  }

  function stopSplitRaf() {
    if (splitRafRef.current && typeof window !== 'undefined' && typeof window.cancelAnimationFrame === 'function') {
      try { window.cancelAnimationFrame(splitRafRef.current) } catch (e) { /* noop */ }
    }
    splitRafRef.current = 0
  }

  function applySplitValue(axis, nextTop, nextInsp, nextStack) {
    if (axis === 'h') {
      const v = clampSplit(nextTop, MIN_TOP, Math.max(MIN_TOP, workSize.h - MIN_TIMELINE - 8))
      setTopH(v)
      splitStateRef.current = { ...splitStateRef.current, topH: v }
    } else if (axis === 'i') {
      const v = clampSplit(nextStack, INSP_STACK_MIN, maxInspStackPx)
      setInspStackH(v)
      splitStateRef.current = { ...splitStateRef.current, inspStackH: v }
    } else {
      const v = clampSplit(nextInsp, INSP_MIN, maxInspPx)
      setInspW(v)
      splitStateRef.current = { ...splitStateRef.current, inspW: v }
    }
  }

  function flushSplitPending() {
    const g = splitRef.current
    if (!g || !g.pending) return
    const p = g.pending
    g.pending = null
    applySplitValue(g.axis, p.top, p.insp, p.inspH)
  }

  function cleanupSplitDrag(axis, el, pointerId, releaseCapture) {
    stopSplitRaf()
    splitRef.current = null
    if (el && el.classList) {
      try { el.classList.remove('is-drag') } catch (e) { /* noop */ }
    }
    if (releaseCapture && el && typeof el.releasePointerCapture === 'function' && pointerId !== undefined && pointerId !== null) {
      try { el.releasePointerCapture(pointerId) } catch (e) { /* noop */ }
    }
    unlockSplitBody()
    void axis
  }

  /** ドラッグ開始前の状態へ戻して終了（Esc / pointercancel / capture lost）。 */
  function cancelSplitDrag(restore) {
    const g = splitRef.current
    if (!g) return false
    stopSplitRaf()
    const el = g.el
    const pid = g.pointerId
    cleanupSplitDrag(g.axis, el, pid, true)
    if (restore) {
      setTopH(g.rawTop)
      setInspW(g.rawInsp)
      setInspStackH(g.rawInspH)
      splitStateRef.current = { topH: g.rawTop, inspW: g.rawInsp, inspStackH: g.rawInspH }
    }
    return true
  }

  function onSplitDown(axis, e) {
    if (e.button !== 0) return
    if (splitRef.current) {
      cancelSplitDrag(true)
    }
    e.preventDefault()
    stopSplitRaf()
    const el = e.currentTarget
    splitRef.current = {
      axis, x: e.clientX, y: e.clientY,
      top: topPx, insp: inspPx, inspH: inspStackPx,
      rawTop: topH, rawInsp: inspW, rawInspH: inspStackH,
      pointerId: e.pointerId, el,
      moved: false, appliedOnce: false, pending: null,
    }
    try { el.classList.add('is-drag') } catch (err) { /* noop */ }
    lockSplitBody(axis)
    try {
      if (el && el.setPointerCapture) el.setPointerCapture(e.pointerId)
    } catch (err) {
      /* noop */
    }
  }

  function onSplitMove(e) {
    const g = splitRef.current
    if (!g) return
    if (g.pointerId !== undefined && e.pointerId !== undefined && e.pointerId !== g.pointerId) return
    const dx = e.clientX - g.x
    const dy = e.clientY - g.y
    if (!g.moved && Math.abs(dx) + Math.abs(dy) < 2) return
    if (!g.moved) g.moved = true
    // 仕切りは右/下にあるため、ポインタ移動量と逆符号でサイズを変える（境界がポインタに追従する）
    if (g.axis === 'i') g.pending = { top: 0, insp: 0, inspH: g.inspH - dy }
    else g.pending = { top: g.top + dy, insp: g.insp - dx, inspH: 0 }
    if (!g.appliedOnce) {
      g.appliedOnce = true
      flushSplitPending()
      return
    }
    if (typeof window !== 'undefined' && typeof window.requestAnimationFrame === 'function') {
      if (!splitRafRef.current) {
        splitRafRef.current = window.requestAnimationFrame(() => {
          splitRafRef.current = 0
          flushSplitPending()
        })
      }
    } else {
      flushSplitPending()
    }
  }

  function onSplitUp(e) {
    const g = splitRef.current
    if (!g) return
    if (g.pointerId !== undefined && e && e.pointerId !== undefined && e.pointerId !== g.pointerId) return
    if (e && e.type === 'pointercancel') {
      cancelSplitDrag(true)
      return
    }
    stopSplitRaf()
    flushSplitPending()
    cleanupSplitDrag(g.axis, g.el, g.pointerId !== undefined ? g.pointerId : (e && e.pointerId), true)
    saveSplitPrefs()
  }

  function onSplitLostCapture(e) {
    const g = splitRef.current
    if (!g) return
    if (g.pointerId !== undefined && e && e.pointerId !== undefined && e.pointerId !== g.pointerId) return
    cancelSplitDrag(true)
  }

  function onSplitKey(axis, delta) {
    if (splitRef.current) return
    if (axis === 'h') {
      const next = clampSplit(topPx + delta, MIN_TOP, Math.max(MIN_TOP, workSize.h - MIN_TIMELINE - 8))
      setTopH(next)
      saveSplitPrefs({ topH: next })
    } else if (axis === 'i') {
      // 上/下矢印は仕切りの移動方向。下のインスペクタは逆サイズで境界が動く
      const next = clampSplit(inspStackPx - delta, INSP_STACK_MIN, maxInspStackPx)
      setInspStackH(next)
      saveSplitPrefs({ inspStackH: next })
    } else {
      const next = clampSplit(inspPx - delta, INSP_MIN, maxInspPx)
      setInspW(next)
      saveSplitPrefs({ inspW: next })
    }
  }

  function onSplitReset(axis) {
    if (axis === 'h') {
      setTopH(null)
      saveSplitPrefs({ topH: null })
    } else if (axis === 'i') {
      setInspStackH(null)
      saveSplitPrefs({ inspStackH: null })
    } else {
      setInspW(null)
      saveSplitPrefs({ inspW: null })
    }
  }

  /* ---------- ズーム ---------- */
  function applyZoom(nextZoom, cursorX?) {
    const el = tlScrollRef.current
    const oldPx = zoomPxPerSec(basePxRef.current, zoomRef.current)
    const clamped = clamp(nextZoom, 1, ZOOM_MAX)
    const newPx = zoomPxPerSec(basePxRef.current, clamped)
    if (el) {
      const cx = cursorX === undefined ? el.clientWidth / 2 : cursorX
      pendingScrollRef.current = { left: el.scrollLeft, cx, oldPx, newPx }
    }
    setZoom(clamped)
  }

  function onWheel(e) {
    if (!e.ctrlKey) return
    e.preventDefault()
    const el = tlScrollRef.current
    if (!el) return
    const rect = el.getBoundingClientRect()
    const cx = e.clientX - rect.left
    applyZoom(zoomRef.current * (e.deltaY < 0 ? 1.2 : 1 / 1.2), cx)
  }

  useEffect(() => {
    const p = pendingScrollRef.current
    const el = tlScrollRef.current
    if (p && el) {
      el.scrollLeft = zoomAround(p.left, p.cx, p.oldPx, p.newPx)
      pendingScrollRef.current = null
    }
  }, [zoom])

  function fitView() {
    setZoom(1)
    setFitNonce((n) => n + 1)
    const el = tlScrollRef.current
    if (el) el.scrollLeft = 0
  }

  /* ---------- 動画イベント ---------- */
  function onVideoTimeUpdate() {
    const v = videoRef.current
    if (!v) return
    setTime(v.currentTime || 0)
    syncLineAudioToVideo(false)
    if (overrideRef.current !== null && !dragRef.current && !posDragRef.current) setOverrideIdx(null)
    if (!v.paused && followRef.current) {
      const el = tlScrollRef.current
      if (el) {
        const x = secondsToPx(v.currentTime || 0, pxRef.current)
        const left = el.scrollLeft
        const right = left + el.clientWidth
        if (x < left + 40 || x > right - 60) el.scrollLeft = Math.max(0, x - el.clientWidth * 0.25)
      }
    }
  }

  /* ---------- キーボード ---------- */
  const actionsRef = useRef({})
  actionsRef.current = { togglePlay, undo, redo, save: () => saveNow(false), cancelDrag, seekBy }

  function seekBy(delta) {
    const v = videoRef.current
    const d = docRef.current
    if (!v || !d) return
    const cur = v.currentTime || 0
    const max = Number.isFinite(v.duration) ? v.duration : d.video.duration || 0
    seekTo(clamp(cur + delta, 0, max || cur + delta))
  }

  useEffect(() => {
    const onKey = (e) => {
      // ピッカー／モーダル表示中はエディタの再生・削除等のショートカットを発火させない
      if (pickerOpenRef.current || modalOpenRef.current || ttsViewRef.current) return
      // 複数インスタンス時は操作中のものだけがキーを扱う
      if (mountedPages.size > 1 && activePageId && activePageId !== instanceIdRef.current) return
      const t = e.target || {}
      const tag = String(t.tagName || '').toLowerCase()
      const typing =
        tag === 'input' || tag === 'textarea' || tag === 'select' || t.isContentEditable === true
      const a = actionsRef.current
      // 入力欄では編集キーを奪わない（Esc のドラッグ取消だけは除く）
      if (e.key === 'Escape') {
        if (a.cancelDrag()) e.preventDefault()
        return
      }
      if (typing) return
      const mod = e.ctrlKey || e.metaKey
      if (mod && (e.key === 'z' || e.key === 'Z')) {
        e.preventDefault()
        if (e.shiftKey) a.redo()
        else a.undo()
        return
      }
      if (mod && (e.key === 'y' || e.key === 'Y')) {
        e.preventDefault()
        a.redo()
        return
      }
      if (mod && (e.key === 's' || e.key === 'S')) {
        e.preventDefault()
        void a.save()
        return
      }
      if (mod || e.altKey) return
      if (e.code === 'Space' && tag !== 'button') {
        e.preventDefault()
        a.togglePlay()
        return
      }
      if (e.key === 'ArrowLeft' || e.key === 'ArrowRight') {
        e.preventDefault()
        const step = e.shiftKey ? 5 : 1
        a.seekBy(e.key === 'ArrowLeft' ? -step : step)
      }
    }
    const off = ctx.addEventListener(window, 'keydown', onKey)
    return () => {
      try {
        if (off) off()
      } catch (err) {
        /* noop */
      }
    }
  }, [ctx])

  /* ---------- 描画用の値 ---------- */
  const selLine = selected >= 0 && selected < lines.length ? lines[selected] : null
  const activeIdx =
    overrideIdx !== null
      ? overrideIdx
      : activeIndexAt(clips, time)
  const overlayLine = activeIdx >= 0 && activeIdx < lines.length ? lines[activeIdx] : null
  const overlayPos = overlayLine ? linePos(overlayLine, doc.video, doc.meta) : null
  const scripts = (projectsQ.data && projectsQ.data.scripts) || []
  const videos = (projectsQ.data && projectsQ.data.media) || []
  const audioFiles = (audioFilesQ.data && audioFilesQ.data.files) || []
  const bgmOptions = [{ value: NO_BGM, label: '（BGMなし）' }].concat(
    audioFiles.map((f) => ({ value: f.path, label: f.name }))
  )
  const bgmValue = audio.bgm.path || NO_BGM
  if (audio.bgm.path && !audioFiles.some((f) => f.path === audio.bgm.path)) {
    // 候補一覧に無い既存設定でも選択状態を表示する
    bgmOptions.push({ value: audio.bgm.path, label: String(audio.bgm.path).split('/').pop() })
  }
  const loadErr = projectQ.error ? describeError(projectQ.error) : ''
  const projectsErr = projectsQ.error ? describeError(projectsQ.error) : ''
  const ticksEls = []
  for (let i = 0; i < tickList.length; i++) {
    const t = tickList[i]
    ticksEls.push(
      jsx('div', { className: 'ce-tick', style: { left: secondsToPx(t, pxPerSec) + 'px' }, children: formatRulerLabel(t) }, 't' + t)
    )
  }
  if ((tickStepSec / 2) * pxPerSec >= 14) {
    for (let t = tickStepSec / 2; t <= spanDur; t += tickStepSec) {
      ticksEls.push(
        jsx('div', { className: 'ce-tick is-minor', style: { left: secondsToPx(t, pxPerSec) + 'px' } }, 'm' + t)
      )
    }
  }

  const lineAudioReadyAt = (i) => {
    if (!Array.isArray(projectLineAudio) || i < 0 || i >= projectLineAudio.length) return null
    return Boolean(projectLineAudio[i])
  }
  const lineAudioErrorAt = (i) => {
    const errs = (synthInfo && synthInfo.errors) || {}
    return errs[String(i)] || errs[i] || ''
  }
  const lineAudioStateAt = (i) => {
    const err = lineAudioErrorAt(i)
    if (err) return 'error'
    const curIdx = synthInfo && synthInfo.currentIndex !== null && synthInfo.currentIndex !== undefined ? Number(synthInfo.currentIndex) : -1
    if (synthRunning && curIdx === i) return 'generating'
    const ps = projectAudioStates && projectAudioStates[i]
    if (ps === 'ready' || ps === 'generating' || ps === 'error' || ps === 'missing') return ps
    const ready = lineAudioReadyAt(i)
    if (ready === true) return 'ready'
    if (ready === false) return 'missing'
    return doc ? 'missing' : null
  }
  const missingAudioCount = doc && Array.isArray(projectLineAudio)
    ? doc.lines.reduce((n, _l, i) => n + (lineAudioStateAt(i) === 'missing' ? 1 : 0), 0)
    : 0

  const clipEls = clipLayout.items.map((item) => {
    const line = lines[item.index]
    const cls =
      'ce-clip' +
      (item.index === selected ? ' is-sel' : '') +
      (item.index === activeIdx ? ' is-playing' : '') +
      (item.width >= 56 ? ' is-wide' : '') +
      (item.width >= CLIP_TIMES_MIN_W ? ' is-xtra' : '') +
      (dragInfo && dragInfo.index === item.index ? ' is-drag' : '') +
      (item.width >= 16 ? ' has-wave' : '') +
      (line.locked ? ' is-locked' : '')
    const dAttr = wavePath(doc.peaks ? doc.peaks[item.index] : null, item.width)
    return jsxs(
      'div',
      {
        className: cls,
        title: `#${item.index + 1}${line.locked ? ' 🔒ロック中' : ''}  ${Number(line.at || 0).toFixed(2)}s  +${Number(line.dur || 0).toFixed(2)}s\n${line.text}` +
          (lineAudioStateAt(item.index) === 'ready' ? '\n♪ 行音声あり'
            : lineAudioStateAt(item.index) === 'missing' ? '\n♪ 行音声未生成（保存で自動生成）'
              : lineAudioStateAt(item.index) === 'generating' ? '\n… 行音声を生成中'
                : lineAudioStateAt(item.index) === 'error' ? '\n⚠ 行音声の生成エラー: ' + lineAudioErrorAt(item.index)
                  : ''),
        style: {
          left: item.left + 'px',
          width: item.width + 'px',
          top: item.lane * geom.laneHeight + Math.round((geom.laneHeight - geom.clipHeight) / 2) + 'px',
          height: geom.clipHeight + 'px',
        },
        onPointerDown: (e) => onClipPointerDown(item.index, e),
        onPointerMove: onClipPointerMove,
        onPointerUp: onClipPointerUp,
        onPointerCancel: onClipPointerUp,
        children: [
          jsx(
            'svg',
            {
              className: 'ce-wave',
              viewBox: '0 0 100 100',
              preserveAspectRatio: 'none',
              children: dAttr ? jsx('path', { d: dAttr }) : null,
            },
            'w'
          ),
          jsxs(
            'div',
            {
              className: 'ce-clipbar',
              children: [
                jsx('span', { className: 'ce-clipno', children: String(item.index + 1) }, 'n'),
                jsx('span', { className: 'ce-cliptxt', children: line.text }, 't'),
                jsx('span', {
                  className: 'ce-cliptimes',
                  children: `${Number(line.at || 0).toFixed(2)}–${(Number(line.at || 0) + Number(line.dur || 0)).toFixed(2)}`,
                }, 'x'),
              ],
            },
            'b'
          ),
        ],
      },
      'clip' + item.index
    )
  })

  const laneBgs = []
  for (let i = 0; i < clipLayout.laneCount; i++) {
    laneBgs.push(
      jsx(
        'div',
        {
          className: 'ce-lanebg',
          style: { top: i * geom.laneHeight + 'px', height: geom.laneHeight + 'px' },
        },
        'lane' + i
      )
    )
  }

  const listRows = lines.map((line, i) => {
    const audioState = lineAudioStateAt(i)
    const audioErr = lineAudioErrorAt(i)
    return jsxs(
      'div',
      {
        className: 'ce-linerow' + (i === selected ? ' is-sel' : '') + (line.locked ? ' is-locked' : ''),
        title: (line.locked ? '🔒 ' : '') + line.text,
        onClick: () => selectClip(i),
        children: [
          jsx('span', { className: 'ce-lno', children: String(i + 1) + (line.locked ? '🔒' : '') }, 'n'),
          jsx('button', {
            type: 'button',
            className: 'ce-lat',
            title: 'この時刻へ移動',
            'aria-label': `行${i + 1} の時刻へ移動`,
            onClick: (e) => {
              e.stopPropagation()
              jumpLineToAt(i, line.at)
            },
            onKeyDown: (e) => {
              if (e.key === 'Enter' || e.key === ' ' || e.code === 'Space') {
                e.preventDefault()
                e.stopPropagation()
                jumpLineToAt(i, line.at)
              }
            },
            children: Number(line.at || 0).toFixed(2) + 's',
          }, 'a'),
          jsx('span', { className: 'ce-ltxt', children: line.text }, 't'),
          jsx('button', {
            type: 'button',
            className: 'ce-lins-insert',
            title: 'この行の下に挿入',
            'aria-label': `行${i + 1} の下に挿入`,
            'data-ce-insert-after': i,
            onClick: (e) => {
              e.stopPropagation()
              insertLineAfter(i)
            },
            children: '＋',
          }, 'ins'),
          audioState === null
            ? null
            : jsx('span', {
                className: 'ce-laud' +
                  (audioState === 'ready' ? ' is-ready' : audioState === 'generating' ? ' is-generating' : audioState === 'error' ? ' is-error' : ' is-missing'),
                title: audioState === 'ready'
                  ? '音声: 生成済み（動画再生時に同期再生）'
                  : audioState === 'generating'
                    ? '音声: 生成中…'
                    : audioState === 'error'
                      ? '音声: 生成エラー' + (audioErr ? ' — ' + audioErr : '')
                      : '音声: 未生成（保存すると自動生成されます）',
                'aria-label': audioState === 'ready' ? '音声: 生成済み' : audioState === 'generating' ? '音声: 生成中' : audioState === 'error' ? '音声: 生成エラー' : '音声: 未生成',
                'data-ce-audio-state': audioState,
                children: audioState === 'ready' ? '♪' : audioState === 'generating' ? '…' : audioState === 'error' ? '!' : '♩未',
              }, 'aud'),
        ],
      },
      'row' + i
    )
  })

  const histEntries = (historyQ.data && historyQ.data.entries) || []
  const histRows = histEntries.map((e, hi) => {
    const parts = []
    for (const ch of e.changes || []) {
      if (ch.removed) parts.push(`削除 ${ch.id}`)
      else if (ch.added) parts.push(`追加 ${ch.id}`)
      else {
        const t = ch.fields && ch.fields.text
        const ks = Object.keys(ch.fields || {})
        if (t) parts.push(`${ch.id} 文言「${String(t.from === null || t.from === undefined ? '' : t.from).slice(0, 14)}」→「${String(t.to === null || t.to === undefined ? '' : t.to).slice(0, 14)}」`)
        else parts.push(`${ch.id} ${ks.join(',')}`)
      }
    }
    return jsxs(
      'div',
      {
        className: 'ce-histrow',
        children: [
          jsxs('div', {
            className: 'ce-histhead',
            children: [
              jsx('span', { className: 'ce-histby', children: String(e.by || 'human') }),
              jsx('span', { children: 'rev ' + String(e.revision) }),
              jsx('span', { children: String(e.at || '').replace('T', ' ').replace('Z', '') }),
            ],
          }),
          jsx('div', { className: 'ce-histchg', children: parts.join(' / ') || '（行の変更なし）' }),
        ],
      },
      'hist' + hi
    )
  })

  const tabButton = (id, label) =>
    jsx(
      'button',
      {
        type: 'button',
        role: 'tab',
        'aria-selected': tab === id,
        className: 'ce-tab' + (tab === id ? ' is-on' : ''),
        onClick: () => setTab(id),
        children: label,
      },
      'tab-' + id
    )

  const query = search.trim().toLowerCase()
  const filteredRows = query
    ? listRows.filter((_row, i) => String(lines[i].text || '').toLowerCase().includes(query) || String(i + 1) === query)
    : listRows

  /* ---------- ヘッダー（台本・元動画・作業先） ---------- */
  const draftScript = scripts.find((x) => x && x.path === sel.script_path) || null
  const bindingInfo = videoBindingInfo(sel, draftScript, videos)
  const orderedScripts = orderScriptsByRecent(scripts, readRecentScripts(ctx))
  const currentVideoName = sel.source_video ? baseName(sel.source_video) : ''
  const pdirIssue = !sel.project_dir ? '作業ディレクトリが未指定です' : ''
  const pdirShow = pdirOpen || Boolean(pdirIssue) || bindingInfo.state === 'missing'
  const pickerMode = pickerModeForWidth(rootSize.w)
  const pickerNode = pickerOpen
    ? (key) => jsx(VideoPicker, {
        ctx,
        mediaBase,
        videos,
        loading: projectsQ.isLoading,
        error: projectsQ.error,
        initialVideo: sel.source_video || '',
        recentVideos: readRecentVideos(ctx),
        inline: pickerMode === 'inline',
        onRetry: () => setProjectsNonce((n) => n + 1),
        onPick: (video) => {
          // 下書きへ反映するだけ（編集全体の適用は「編集対象を開く」）
          setSel((x) => ({ ...x, source_video: video.path }))
          setPickerOpen(false)
        },
        onCancel: () => setPickerOpen(false),
      }, key)
    : null

  const scriptField = jsxs('div', { className: 'ce-field ce-field-script', children: [
      jsx('span', { className: 'ce-lbl', children: '台本' }, 'lbl'),
      scripts.length || projectsQ.data
        ? jsx(
            Select,
            {
              value: sel.script_path,
              onValueChange: (v) => {
                // ＋ 新規台本を作成…（sentinel）はモーダルを開くだけ（選択は変えない＝キャンセルで元に戻る）
                if (v === NEW_SCRIPT_SENTINEL) {
                  setNewScript({ name: '', error: '', busy: false })
                  return
                }
                // 台本を選ぶと下書きの動画・作業ディレクトリが台本 meta に追随する（開くのは「編集対象を開く」）
                const sList = (projectsQ.data && projectsQ.data.scripts) || []
                const mList = (projectsQ.data && projectsQ.data.media) || []
                const next = sList.find((x) => x && x.path === v) || null
                const pd = (infoQ.data && infoQ.data.projects_dir) || (projectsQ.data && projectsQ.data.projects_dir) || ''
                setSel((x) => (next ? selectionForScript(next, mList, pd, x) : { ...x, script_path: v }))
              },
              children: [
                jsx(SelectTrigger, { className: 'ce-sel', title: '台本JSON', children: jsx(SelectValue, {}) }, 'tr'),
                jsx(
                  SelectContent,
                  {
                    children: orderedScripts
                      .map((x) => jsx(SelectItem, { value: x.path, children: x.name }, x.path))
                      .concat([
                        jsx('div', { className: 'ce-sel-sep', role: 'separator' }, 'sep'),
                        jsx(
                          SelectItem,
                          { value: NEW_SCRIPT_SENTINEL, children: '＋ 新規台本を作成…' },
                          'new-script'
                        ),
                      ]),
                  },
                  'ct'
                ),
              ],
            },
            'script'
          )
        : jsx('span', { className: 'ce-vpickinfo', children: '台本がありません' }, 'none'),
    ] })

  const videoField = jsxs('div', { className: 'ce-field ce-field-video', children: [
      jsx('span', { className: 'ce-lbl', children: '元動画' }, 'lbl'),
      jsxs(
        'button',
        {
          type: 'button',
          className:
            'ce-vbtn' + (bindingInfo.state === 'missing' ? ' is-warn' : '') + (bindingInfo.state === 'none' ? ' is-empty' : ''),
          title: sel.source_video ? `元動画: ${sel.source_video}` : '元動画を選ぶ',
          onClick: () => setPickerOpen(true),
          children: [
            jsx(Codicon, { name: 'film', size: '0.875rem' }, 'ic'),
            jsx('span', { className: 'ce-vname', children: currentVideoName || '元動画を選ぶ' }, 'name'),
            jsx('span', { className: 'ce-vchange', children: sel.source_video ? '変更' : '動画を選ぶ' }, 'chg'),
          ],
        }
      ),
      jsx(
        'span',
        {
          className: 'ce-vnote' + (bindingInfo.state === 'missing' ? ' is-warn' : ''),
          children: bindingInfo.label,
        },
        'note'
      ),
    ] })

  const pdirField = jsxs('div', { className: 'ce-field ce-field-pdir' + (pdirShow ? ' is-open' : ''), children: [
      jsx(
        'button',
        {
          type: 'button',
          className: 'ce-lbl ce-pdir-toggle',
          'aria-expanded': pdirShow,
          title: '作業ディレクトリ（voice.wav と lines/ がある場所）を表示／隠す',
          onClick: () => setPdirOpen((v) => !v),
          children: `作業先 ${pdirShow ? '▴' : '▾'}`,
        },
        'tgl'
      ),
      pdirShow
        ? jsxs(
            'div',
            { className: 'ce-pdir-box', children: [
              jsx(
                Input,
                {
                  className: 'ce-path',
                  value: sel.project_dir,
                  placeholder: '作業ディレクトリ',
                  title: '作業ディレクトリ（voice.wav と lines/ がある場所）',
                  onChange: (e) => setSel((x) => ({ ...x, project_dir: e.target.value })),
                },
                'pdir'
              ),
              sel.project_dir
                ? jsx('span', { className: 'ce-pdirfull', children: sel.project_dir }, 'full')
                : null,
              pdirIssue
                ? jsx('span', { className: 'ce-pdir-why', role: 'alert', children: pdirIssue }, 'why')
                : null,
              bindingInfo.state === 'missing'
                ? jsx('span', {
                    className: 'ce-pdir-why',
                    role: 'alert',
                    children: '元動画が見つかりません。元動画を選び直してください',
                  }, 'why2')
                : null,
            ] })
        : null,
    ] })

  const voiceChipText = voiceChipLabel(doc && doc.meta)
  const headerChildren = [
    jsx('span', { className: 'ce-title', children: 'Cutline' }, 'title'),
    jsx(Button, {
      variant: 'secondary',
      size: 'xs',
      className: 'ce-voicechip',
      title: '音声（TTS）設定を開く（声の切替・プロバイダ管理）',
      'aria-label': '音声設定: ' + voiceChipText,
      onClick: () => setTtsView(true),
      children: `🔊 ${voiceChipText} ▾`,
    }, 'voice-chip'),
    jsxs('div', { className: 'ce-fields', children: [scriptField, videoField, pdirField] }, 'fields'),
    jsx(
      Button,
      {
        variant: 'secondary',
        size: 'sm',
        disabled: !canLoad || projectQ.isFetching || openBusy,
        title: '選んだ台本・元動画・作業先で開く（未保存の変更がある場合は確認します）',
        onClick: requestOpenSelection,
        children: '編集対象を開く',
      },
      'open'
    ),
    jsx('span', { className: 'ce-grow' }, 'grow'),
    jsx(
      'span',
      {
        className: 'ce-tag ce-rev',
        title: '台本の revision（保存のたびに +1。外部変更の検知にも使う）',
        children: 'rev ' + Number(st.revision || 0),
      },
      'rev'
    ),
    jsx(
      'span',
      {
        className:
          'ce-tag' + (saveState === 'saved' ? ' is-saved' : saveState === 'saving' ? '' : ' is-dirty'),
        title: saveErr && saveState === 'error' ? saveErr : undefined,
        children:
          saveState === 'saving'
            ? '保存中…'
            : saveState === 'dirty'
              ? '未保存'
              : saveState === 'error'
                ? '保存失敗'
                : '保存済み',
      },
      'tag'
    ),
    renderStale && !jobId
      ? jsx('span', {
          className: 'ce-tag is-dirty',
          title: '保存済みの台本が前回のレンダーより新しい（再レンダーで反映）',
          children: '再レンダーが必要',
        }, 'stale')
      : null,
    jsx(
      Button,
      {
        variant: 'secondary',
        size: 'sm',
        disabled: !doc,
        onClick: () => {
          void saveNow(false)
        },
        children: '保存',
      },
      'save'
    ),
    jsxs(
      'label',
      {
        className: 'ce-checkrow',
        title: '音声を作り直さず既存の voice.wav で焼き直す',
        children: [
          jsx(Checkbox, { checked: mixOnly, onCheckedChange: (v) => setMixOnly(Boolean(v)) }, 'cb'),
          jsx('span', { children: 'mix-only' }, 'l'),
        ],
      },
      'mixonly'
    ),
    jsx(
      Button,
      {
        size: 'sm',
        disabled: !doc || Boolean(jobId),
        onClick: () => {
          void startRender()
        },
        children: jobId ? 'レンダー中…' : '再レンダー',
      },
      'render'
    ),
  ]

  const inspectorChildren = [
    jsxs(
      'div',
      {
        className: 'ce-insp-head',
        children: [
          jsx('b', { children: selLine ? `行 ${selected + 1}` : '行を選択' }),
          jsx('span', {
            className: 'ce-num',
            children: selLine
              ? `${Number(selLine.at || 0).toFixed(2)}s 〜 ${(Number(selLine.at || 0) + Number(selLine.dur || 0)).toFixed(2)}s`
              : '',
          }),
        ],
      },
      'head'
    ),
  ]

  const lockedNow = Boolean(selLine && selLine.locked)
  const fieldsChildren = [
    jsxs(
      'div',
      {
        className: 'ce-lockrow',
        title: 'ロック中の行は AI（cutline_* ツール）から変更されません。解除すると編集できます',
        children: [
          jsx(Checkbox, {
            checked: lockedNow,
            disabled: !selLine,
            onCheckedChange: (v) => {
              if (selected < 0) return
              updateLine(selected, { locked: Boolean(v) })
              setOverrideIdx(selected)
              markDirty()
            },
          }, 'lockcb'),
          jsx('span', { children: lockedNow ? '🔒 ロック中（AI はこの行を変更しません）' : 'ロック（AI の変更を禁止）' }),
        ],
      },
      'lockrow'
    ),
    jsx(
      Textarea,
      {
        value: selLine ? selLine.text || '' : '',
        placeholder: '字幕の文言',
        spellCheck: false,
        disabled: lockedNow,
        onChange: (e) => {
          if (selected < 0) return
          updateLine(selected, { text: e.target.value })
          setOverrideIdx(selected)
          markDirty()
        },
      },
      'text'
    ),
    jsxs(
      'div',
      {
        className: 'ce-grid3',
        children: [
          jsxs(
            'label',
            {
              className: 'ce-field',
              children: [
                jsx('span', { children: '開始（秒）' }),
                jsx(Input, {
                  type: 'number',
                  step: 0.05,
                  min: 0,
                  value: selLine ? Number(selLine.at || 0).toFixed(2) : '',
                  onChange: (e) => {
                    if (selected < 0) return
                    const v = Number(e.target.value)
                    if (!Number.isFinite(v)) return
                    updateLine(selected, { at: Math.max(0, round3(v)) })
                    setOverrideIdx(selected)
                    markDirty()
                  },
                }),
              ],
            },
            'at'
          ),
          jsxs(
            'label',
            {
              className: 'ce-field',
              children: [
                jsx('span', { children: 'サイズ' }),
                jsx(Input, {
                  type: 'number',
                  step: 1,
                  min: 8,
                  value: selLine ? effectiveSize(selLine, doc.meta) : '',
                  onChange: (e) => {
                    if (selected < 0) return
                    const v = Number(e.target.value)
                    if (!Number.isFinite(v) || v < 8) return
                    updateLine(selected, { size: Math.round(v) })
                    setOverrideIdx(selected)
                    markDirty()
                  },
                }),
              ],
            },
            'size'
          ),
          jsxs(
            'label',
            {
              className: 'ce-field',
              children: [
                jsx('span', { children: '色' }),
                jsxs('div', {
                  className: 'ce-colorfield',
                  children: [
                    jsx('input', {
                      type: 'color',
                      value: toHex6(selLine ? effectiveColor(selLine, doc.meta) : ''),
                      onChange: (e) => {
                        if (selected < 0) return
                        updateLine(selected, { color: String(e.target.value).toUpperCase() })
                        setOverrideIdx(selected)
                        markDirty()
                      },
                    }),
                    jsx(Input, {
                      type: 'text',
                      spellCheck: false,
                      value: toHex6(selLine ? effectiveColor(selLine, doc.meta) : ''),
                      onChange: (e) => {
                        const v = String(e.target.value).trim()
                        if (selected < 0 || !/^#[0-9a-fA-F]{6}$/.test(v)) return
                        updateLine(selected, { color: v.toUpperCase() })
                        setOverrideIdx(selected)
                        markDirty()
                      },
                    }),
                  ],
                }),
              ],
            },
            'color'
          ),
        ],
      },
      'row1'
    ),
    jsxs(
      'div',
      {
        className: 'ce-grid3',
        children: [
          jsxs(
            'label',
            {
              className: 'ce-field',
              children: [
                jsx('span', { children: 'X（動画px）' }),
                jsx(Input, {
                  type: 'number',
                  step: 1,
                  value: selLine ? linePos(selLine, doc.video, doc.meta).x : '',
                  onChange: (e) => {
                    if (selected < 0) return
                    const v = Number(e.target.value)
                    if (!Number.isFinite(v)) return
                    const cur = linePos(selLine, doc.video, doc.meta)
                    updateLine(selected, { pos: { x: clamp(Math.round(v), 0, doc.video.width), y: cur.y } })
                    setOverrideIdx(selected)
                    markDirty()
                  },
                }),
              ],
            },
            'x'
          ),
          jsxs(
            'label',
            {
              className: 'ce-field',
              children: [
                jsx('span', { children: 'Y（動画px）' }),
                jsx(Input, {
                  type: 'number',
                  step: 1,
                  value: selLine ? linePos(selLine, doc.video, doc.meta).y : '',
                  onChange: (e) => {
                    if (selected < 0) return
                    const v = Number(e.target.value)
                    if (!Number.isFinite(v)) return
                    const cur = linePos(selLine, doc.video, doc.meta)
                    updateLine(selected, { pos: { x: cur.x, y: clamp(Math.round(v), 0, doc.video.height) } })
                    setOverrideIdx(selected)
                    markDirty()
                  },
                }),
              ],
            },
            'y'
          ),
          jsxs(
            'label',
            {
              className: 'ce-field',
              children: [
                jsx('span', { children: '長さ' }),
                jsx('div', {
                  className: 'ce-readout',
                  children: selLine ? `${Number(selLine.dur || 0).toFixed(2)} 秒` : '—',
                }),
              ],
            },
            'dur'
          ),
        ],
      },
      'row2'
    ),
    jsxs(
      'div',
      {
        className: 'ce-actions',
        children: [
          jsx(
            Button,
            {
              variant: 'secondary',
              size: 'xs',
              disabled: !selLine,
              onClick: () => {
                if (selLine) seekTo(Number(selLine.at || 0) + 0.01)
              },
              children: '頭出し',
            },
            'seek'
          ),
          jsx(
            Button,
            {
              variant: 'secondary',
              size: 'xs',
              disabled: !selLine,
              onClick: () => {
                if (selected < 0 || !doc) return
                const sz = effectiveSize(selLine, doc.meta)
                updateLine(selected, {
                  pos: {
                    x: Math.round(doc.video.width / 2),
                    y: Math.round(doc.video.height - sz * 1.55),
                  },
                })
                setOverrideIdx(selected)
                markDirty()
              },
              children: '中央下へ',
            },
            'center'
          ),
          jsx(
            Button,
            {
              variant: 'secondary',
              size: 'xs',
              disabled: !selLine,
              onClick: () => {
                if (selected >= 0) playLineAudio(selected)
              },
              children: '🔊 音声',
            },
            'play'
          ),
          jsx(
            Button,
            {
              variant: 'secondary',
              size: 'xs',
              disabled: !selLine,
              onClick: () => nudge(-0.1),
              children: '−0.1秒',
            },
            'back'
          ),
          jsx(
            Button,
            {
              variant: 'secondary',
              size: 'xs',
              disabled: !selLine,
              onClick: () => nudge(0.1),
              children: '+0.1秒',
            },
            'fwd'
          ),
        ],
      },
      'actions'
    ),
    jsx(
      'div',
      {
        className: 'ce-insrow',
        children: jsx(
          Button,
          {
            variant: 'secondary',
            size: 'xs',
            className: 'ce-ins-sub',
            disabled: !selLine,
            title: '選択行の下に新しい行を挿入',
            'aria-label': '選択行の下に行を挿入',
            'data-ce-insert-sub': '1',
            onClick: () => insertLineAfter(selected),
            children: '＋ 下に行を挿入',
          },
          'insert'
        ),
      },
      'insrow'
    ),
  ]

  const audioChildren = [
    jsxs(
      'div',
      {
        className: 'ce-audiobox-head',
        children: [jsx('b', { children: '音声ミックス / BGM' })],
      },
      'h'
    ),
    jsxs(
      'div',
      {
        className: 'ce-grid2',
        children: [
          jsxs(
            'label',
            {
              className: 'ce-field',
              children: [
                jsxs('span', {
                  children: ['ナレーション ', jsx('b', { children: `${audio.voice_db > 0 ? '+' : ''}${Number(audio.voice_db).toFixed(1)} dB` }, 'v')],
                }),
                jsx('input', {
                  className: 'ce-range',
                  type: 'range',
                  min: -24,
                  max: 12,
                  step: 0.5,
                  value: audio.voice_db,
                  onChange: (e) => {
                    updateAudio({ voice_db: numOr(e.target.value, 0, -24, 12) })
                    markDirty()
                  },
                }),
              ],
            },
            'vdb'
          ),
          jsxs(
            'label',
            {
              className: 'ce-field',
              children: [
                jsxs('span', {
                  children: ['ゲーム音 ', jsx('b', { children: Number(audio.game_volume).toFixed(2) }, 'v')],
                }),
                jsx('input', {
                  className: 'ce-range',
                  type: 'range',
                  min: 0,
                  max: 1,
                  step: 0.01,
                  value: audio.game_volume,
                  onChange: (e) => {
                    updateAudio({ game_volume: numOr(e.target.value, 0.3, 0, 2) })
                    markDirty()
                  },
                }),
              ],
            },
            'gv'
          ),
        ],
      },
      'mix'
    ),
    jsxs(
      'label',
      {
        className: 'ce-checkrow',
        children: [
          jsx(Switch, {
            checked: Boolean(audio.ducking),
            onCheckedChange: (v) => {
              updateAudio({ ducking: Boolean(v) })
              markDirty()
            },
          }),
          jsx('span', { children: '自動ダッキング（発話中はゲーム音を下げる）' }),
        ],
      },
      'duck'
    ),
    jsx(
      Select,
      {
        value: bgmValue,
        onValueChange: (v) => {
          updateBgm({ path: v === NO_BGM ? null : v })
          markDirty()
        },
        children: [
          jsx(SelectTrigger, { className: 'ce-sel', title: 'BGMファイル', children: jsx(SelectValue, {}) }, 'tr'),
          jsx(
            SelectContent,
            {
              children: bgmOptions.map((o) =>
                jsx(SelectItem, { value: o.value, children: o.label }, o.value)
              ),
            },
            'ct'
          ),
        ],
      },
      'bgmsel'
    ),
    jsxs(
      'div',
      {
        className: 'ce-grid2',
        children: [
          jsxs(
            'label',
            {
              className: 'ce-field',
              children: [
                jsxs('span', {
                  children: ['BGM音量 ', jsx('b', { children: Number(audio.bgm.volume).toFixed(2) }, 'v')],
                }),
                jsx('input', {
                  className: 'ce-range',
                  type: 'range',
                  min: 0,
                  max: 1,
                  step: 0.01,
                  value: audio.bgm.volume,
                  onChange: (e) => {
                    updateBgm({ volume: numOr(e.target.value, 0.15, 0, 2) })
                    markDirty()
                  },
                }),
              ],
            },
            'bv'
          ),
          jsxs(
            'label',
            {
              className: 'ce-field',
              children: [
                jsx('span', { children: 'フェードイン / アウト（秒）' }),
                jsxs('span', {
                  className: 'ce-fade',
                  children: [
                    jsx(Input, {
                      type: 'number',
                      min: 0,
                      max: 30,
                      step: 0.1,
                      value: audio.bgm.fade_in,
                      title: 'フェードイン秒',
                      onChange: (e) => {
                        updateBgm({ fade_in: numOr(e.target.value, 1.5, 0, 30) })
                        markDirty()
                      },
                    }),
                    jsx('span', { children: '/' }),
                    jsx(Input, {
                      type: 'number',
                      min: 0,
                      max: 30,
                      step: 0.1,
                      value: audio.bgm.fade_out,
                      title: 'フェードアウト秒',
                      onChange: (e) => {
                        updateBgm({ fade_out: numOr(e.target.value, 1.5, 0, 30) })
                        markDirty()
                      },
                    }),
                  ],
                }),
              ],
            },
            'fades'
          ),
        ],
      },
      'bgmmix'
    ),
    jsxs(
      'div',
      {
        className: 'ce-grid2',
        children: [
          jsxs(
            'label',
            {
              className: 'ce-checkrow',
              children: [
                jsx(Checkbox, {
                  checked: Boolean(audio.bgm.loop),
                  onCheckedChange: (v) => {
                    updateBgm({ loop: Boolean(v) })
                    markDirty()
                  },
                }),
                jsx('span', { children: 'ループ（動画尺に合わせる）' }),
              ],
            },
            'loop'
          ),
          jsx(
            Button,
            {
              variant: 'secondary',
              size: 'xs',
              disabled: !audio.bgm.path,
              title: 'BGMをブラウザ内で試聴（動画とは同期しません）',
              onClick: toggleBgmPreview,
              children: bgmPlaying ? '⏸ 停止' : '▶ 試聴',
            },
            'preview'
          ),
        ],
      },
      'bgmrow'
    ),
    jsx(
      'div',
      {
        className: 'ce-note',
        children: '値は「保存」で台本に記録され、「再レンダー」で完成動画に反映。再生中のプレビューにも即時反映（ダッキングは近似、BGMフェードは再レンダーで反映）',
      },
      'note'
    ),
  ]

  const stageChildren = doc
    ? [
        jsx(
          'video',
          {
            ref: videoRef,
            src: mediaBase ? mediaUrl(mediaBase, doc.video.url) : undefined,
            playsInline: true,
            onTimeUpdate: onVideoTimeUpdate,
            onPlay: onVideoPlay,
            onPause: onVideoPause,
            onSeeked: () => {
              const v = videoRef.current
              if (v) {
                setTime(v.currentTime || 0)
                syncRafLastTimeRef.current = Number(v.currentTime || 0)
              }
              syncLineAudioToVideo(true)
              syncLiveBgmToVideo(true)
              if (v && !mediaIsPaused(v)) startLineSyncRaf()
            },
            onEnded: () => {
              setPlaying(false)
              stopLineSyncRaf()
              stopSyncedLineAudio()
              stopLiveBgmAudio()
              applyAudioMix()
            },
          },
          'v'
        ),
        jsx(
          'div',
          {
            className: 'ce-overlay',
            children: overlayLine
              ? jsx(
                  'div',
                  {
                    className: 'ce-sub' + (posDragRef.current ? ' is-drag' : ''),
                    title: 'ドラッグで位置を変更（動画px座標で保存）',
                    style: {
                      left: (overlayPos.x / doc.video.width) * 100 + '%',
                      top: (overlayPos.y / doc.video.height) * 100 + '%',
                      fontSize: `clamp(10px, ${(effectiveSize(overlayLine, doc.meta) / doc.video.width) * 100}%, 64px)`,
                      color: effectiveColor(overlayLine, doc.meta),
                    },
                    onPointerDown: onSubPointerDown,
                    onPointerMove: onSubPointerMove,
                    onPointerUp: onSubPointerUp,
                    onPointerCancel: onSubPointerUp,
                    children: overlayLine.text,
                  },
                  'sub'
                )
              : null,
          },
          'ov'
        ),
      ]
    : []

  const external = st.external
  const externalBar = external
    ? jsxs(
        'div',
        {
          className: 'ce-extbar',
          role: 'status',
          children: [
            jsx('span', {
              className: 'ce-extmsg',
              children:
                external.reason === 'locked'
                  ? `ロック中のため保存できませんでした（サーバ rev ${external.revision === null || external.revision === undefined ? '?' : external.revision}）— 自分の編集は残しています`
                  : external.reason === 'save_conflict'
                    ? `保存できませんでした: 台本が外部で更新されました（サーバ rev ${external.revision === null || external.revision === undefined ? '?' : external.revision}）— 自分の編集は残しています`
                    : `外部で更新されました（サーバ rev ${external.revision === null || external.revision === undefined ? '?' : external.revision}）— 未保存の自分の編集があります`,
            }),
            jsx(Button, { variant: 'secondary', size: 'xs', onClick: () => void applyExternalDoc('reload'), children: '再読込（自分の変更を破棄）' }, 'reload'),
            jsx(Button, { variant: 'secondary', size: 'xs', onClick: () => void applyExternalDoc('merge'), children: 'マージして保存' }, 'merge'),
            jsx(Button, { variant: 'secondary', size: 'xs', onClick: () => sharedDocStore.clearExternal(), children: '×' }, 'dismiss'),
          ],
        },
        'extbar'
      )
    : null

  return jsxs('div', {
    ref: rootRef,
    className: 'ce-root' + (ultra ? ' is-ultra' : '') + (rootSize.w > 0 ? '' : ' is-unmeasured'),
    onPointerDownCapture: () => {
      activePageId = instanceId
    },
    onFocusCapture: () => {
      activePageId = instanceId
    },
    children: [
      jsxs('div', {
        className: 'ce-header' + (narrow ? ' is-narrow' : '') + (ultra ? ' is-ultra' : ''),
        children: headerChildren,
      }, 'header'),
      jsxs(
        'div',
        {
          ref: workRef,
          className: 'ce-work' + (narrow ? ' is-narrow' : '') + (ultra ? ' is-ultra' : ''),
          children: [
            externalBar,
            jsxs(
              'div',
              {
                className: 'ce-top' + (narrow ? ' is-narrow' : ''),
                style: narrow ? { height: narrowTopPx + 'px' } : { height: topPx + 'px' },
                children: [
                  jsxs(
                    'div',
                    {
                      ref: previewPaneRef,
                      className: 'ce-preview-pane',
                      children: [
                        jsx(
                          'div',
                          {
                            ref: stageRef,
                            className: 'ce-stage',
                            children: doc
                              ? jsx(
                                  'div',
                                  {
                                    ref: wrapRef,
                                    className: 'ce-wrap',
                                    style: { width: Math.max(40, Math.floor(wrapBox.w)) + 'px', height: Math.max(20, Math.floor(wrapBox.h)) + 'px' },
                                    children: stageChildren,
                                  },
                                  'wrap'
                                )
                              : jsxs('div', {
                                  className: 'ce-empty',
                                  children: [
                                    projectQ.isFetching || projectsQ.isFetching ? jsx(GlyphSpinner, {}) : null,
                                    jsx('span', {
                                      children: projectsErr
                                        ? projectsErr
                                        : loadErr
                                          ? loadErr
                                          : projectQ.isFetching
                                            ? '読み込み中…'
                                            : '台本を選んで「開く」を押してください',
                                    }),
                                  ],
                                }),
                          },
                          'stage'
                        ),
                        jsxs(
                          'div',
                          {
                            className: 'ce-transport',
                            children: [
                              jsx(
                                Button,
                                {
                                  variant: 'secondary',
                                  size: 'xs',
                                  disabled: !doc,
                                  title: '再生 / 停止（Space）',
                                  onClick: togglePlay,
                                  children: playing ? '⏸' : '▶',
                                },
                                'play'
                              ),
                              jsx('span', {
                                className: 'ce-time',
                                children: `${formatTime(time)} / ${formatTime(doc ? doc.video.duration : 0)}`,
                              }),
                              jsx(
                                Button,
                                {
                                  variant: 'secondary',
                                  size: 'xs',
                                  disabled: !selLine,
                                  title: '選択した行の音声を再生',
                                  onClick: () => {
                                    if (selected >= 0) playLineAudio(selected)
                                  },
                                  children: '🔊 この行の音声',
                                },
                                'la'
                              ),
                              jsx('audio', { ref: lineAudioRef, preload: 'none' }, 'la-audio'),
                              jsx('audio', {
                                ref: syncAudioRef,
                                className: 'ce-sync-audio',
                                preload: 'auto',
                                'data-ce-line-audio-sync': '1',
                                'aria-hidden': 'true',
                                onEnded: onSyncAudioEnded,
                                onPlay: () => applyAudioMix(),
                              }, 'la-sync-audio'),
                              jsx('audio', {
                                ref: bgmAudioRef,
                                preload: 'none',
                                onPlay: () => setBgmPlaying(true),
                                onPause: () => setBgmPlaying(false),
                                onEnded: () => setBgmPlaying(false),
                              }, 'bgm-audio'),
                              jsx('audio', {
                                ref: liveBgmAudioRef,
                                className: 'ce-live-bgm-audio',
                                preload: 'auto',
                                'data-ce-live-bgm': '1',
                                'aria-hidden': 'true',
                              }, 'live-bgm-audio'),
                              jsx('span', { className: 'ce-grow' }),
                              jsxs(
                                'label',
                                {
                                  className: 'ce-checkrow',
                                  title: '再生中は再生ヘッドが画面内に収まるよう自動スクロール',
                                  children: [
                                    jsx(Checkbox, { checked: follow, onCheckedChange: (v) => setFollow(Boolean(v)) }),
                                    jsx('span', { children: '再生に追従' }),
                                  ],
                                },
                                'follow'
                              ),
                            ],
                          },
                          'transport'
                        ),
                        doc && synthRunning
                          ? jsx('div', {
                              className: 'ce-sync-note ce-synth-progress',
                              role: 'status',
                              'data-ce-synth': 'running',
                              children: `音声生成中 ${synthDone}/${synthTotal}${synthErrorCount > 0 ? `（失敗 ${synthErrorCount}行）` : ''}`,
                            }, 'synth-note')
                          : null,
                        doc && missingAudioCount > 0
                          ? jsx('div', {
                              className: 'ce-sync-note',
                              role: 'status',
                              title: '行音声（lines/*.wav）が未生成の行があります。保存すると自動生成されます（再レンダーでも生成）。',
                              children: `行音声: 音声未生成の行があります（再レンダーで生成） — ${missingAudioCount}行`,
                            }, 'sync-note')
                          : null,
                      ],
                    },
                    'preview'
                  ),
                  collapseInsp
                    ? null
                    : jsx(
                        'div',
                        {
                          className: 'ce-vsplit ce-split',
                          role: 'separator',
                          tabIndex: 0,
                          title: narrow
                            ? 'ドラッグ / ↑↓ でインスペクタの高さを変更（ダブルクリックで既定値）'
                            : 'ドラッグ / ←→ でインスペクタ幅を変更（ダブルクリックで既定値）',
                          onPointerDown: (e) => onSplitDown(narrow ? 'i' : 'v', e),
                          onPointerMove: onSplitMove,
                          onPointerUp: onSplitUp,
                          onPointerCancel: onSplitUp,
                          onLostPointerCapture: onSplitLostCapture,
                          onKeyDown: (e) => {
                            const axis = narrow ? 'i' : 'v'
                            const minus = narrow ? 'ArrowUp' : 'ArrowLeft'
                            const plus = narrow ? 'ArrowDown' : 'ArrowRight'
                            if (e.key === minus || e.key === plus) {
                              e.preventDefault()
                              onSplitKey(axis, e.key === minus ? -16 : 16)
                            }
                          },
                          onDoubleClick: () => onSplitReset(narrow ? 'i' : 'v'),
                        },
                        'vsplit'
                      ),
                  collapseInsp
                    ? null
                    : jsxs(
                        'aside',
                        {
                          className: 'ce-inspector' + (narrow ? ' is-stack' : ''),
                          style: narrow ? { height: inspStackPx + 'px' } : { width: inspPx + 'px' },
                          children: [
                            inspectorChildren[0],
                            jsxs(
                              'div',
                              {
                                className: 'ce-tabs',
                                role: 'tablist',
                                children: [
                                  tabButton('sub', '字幕'),
                                  tabButton('audio', '音声'),
                                  tabButton('list', '行一覧'),
                                  tabButton('hist', '履歴'),
                                ],
                              },
                              'tabs'
                            ),
                            tab === 'sub'
                              ? jsx(
                                  'div',
                                  {
                                    className: 'ce-tabpane',
                                    children: jsx(
                                      'div',
                                      {
                                        className: 'ce-fields' + (selLine ? '' : ' is-off'),
                                        children: fieldsChildren,
                                      },
                                      'fields'
                                    ),
                                  },
                                  'pane-sub'
                                )
                              : tab === 'audio'
                                ? jsxs(
                                    'div',
                                    {
                                      className: 'ce-tabpane',
                                      children: [
                                        jsx('div', { className: 'ce-audiobox', children: audioChildren }, 'audio'),
                                        jsx('div', {
                                          className: 'ce-note',
                                          children:
                                            '音量・ダッキング・BGM は「保存」→「再レンダー」で動画に反映されます（プレビュー動画は再レンダー後に更新）。BGM 試聴だけは即時に再生します。',
                                        }, 'anote'),
                                      ],
                                    },
                                    'pane-audio'
                                  )
                                : tab === 'list'
                                  ? jsxs(
                                      'div',
                                      {
                                        className: 'ce-tabpane',
                                        children: [
                                          jsx(Input, {
                                            className: 'ce-search',
                                            value: search,
                                            placeholder: '行を検索（文言・行番号）',
                                            onChange: (e) => setSearch(e.target.value),
                                          }, 'q'),
                                          jsx('div', { className: 'ce-linelist', children: filteredRows }, 'list'),
                                          jsxs('div', {
                                            className: 'ce-listfoot',
                                            children: [
                                              jsx('span', { className: 'ce-listfoot-note', children: `${lines.length}行` }, 'n'),
                                              jsx('button', {
                                                type: 'button',
                                                className: 'ce-addrow',
                                                disabled: !doc,
                                                title: '最終行の後ろに行を追加',
                                                'aria-label': '行を追加（最終行の後ろ）',
                                                'data-ce-add-row': '1',
                                                onClick: () => insertLineAfter(null),
                                                children: '＋ 行を追加',
                                              }, 'add'),
                                            ],
                                          }, 'foot'),
                                        ],
                                      },
                                      'pane-list'
                                    )
                                  : jsxs(
                                      'div',
                                      {
                                        className: 'ce-tabpane',
                                        children: [
                                          jsx('div', {
                                            className: 'ce-note',
                                            children: `現在の revision: ${Number(st.revision || 0)}（保存のたびに +1。直近 ${HISTORY_LIMIT} 件）`,
                                          }, 'revnote'),
                                          jsx(
                                            'div',
                                            {
                                              className: 'ce-linelist',
                                              children:
                                                historyQ.isLoading && !histEntries.length
                                                  ? [jsx(GlyphSpinner, {}, 'sp')]
                                                  : histRows.length
                                                    ? histRows
                                                    : [jsx('div', { className: 'ce-note', children: '履歴はまだありません' }, 'none')],
                                            },
                                            'hist'
                                          ),
                                        ],
                                      },
                                      'pane-hist'
                                    ),
                          ],
                        },
                        'inspector'
                      ),
                ],
              },
              'top'
            ),
            narrow
              ? null
              : jsx(
                  'div',
                  {
                    className: 'ce-hsplit ce-split',
                    role: 'separator',
                    tabIndex: 0,
                    title: 'ドラッグ / ↑↓ でタイムラインの高さを変更（ダブルクリックで既定値）',
                    onPointerDown: (e) => onSplitDown('h', e),
                    onPointerMove: onSplitMove,
                    onPointerUp: onSplitUp,
                    onPointerCancel: onSplitUp,
                    onLostPointerCapture: onSplitLostCapture,
                    onKeyDown: (e) => {
                      if (e.key === 'ArrowUp' || e.key === 'ArrowDown') {
                        e.preventDefault()
                        onSplitKey('h', e.key === 'ArrowUp' ? -16 : 16)
                      }
                    },
                    onDoubleClick: () => onSplitReset('h'),
                  },
                  'hsplit'
                ),
            jsxs(
              'div',
              {
                className: 'ce-timeline',
                children: [
                  jsxs(
                    'div',
                    {
                      className: 'ce-tlbar',
                      children: [
                        jsx('b', { children: 'タイムライン' }),
                        jsx(
                          Button,
                          {
                            variant: 'secondary',
                            size: 'xs',
                            disabled: !doc,
                            title: '全体が収まるよう表示',
                            onClick: fitView,
                            children: '全体表示',
                          },
                          'fit'
                        ),
                        jsx('input', {
                          className: 'ce-zoom',
                          type: 'range',
                          min: 0,
                          max: 100,
                          step: 1,
                          value: Math.round(sliderFromZoom(zoom)),
                          title: 'ズーム（Ctrl+ホイールでも可）',
                          onChange: (e) => applyZoom(zoomFromSlider(e.target.value)),
                        }),
                        jsx('span', { className: 'ce-zoombox', children: '×' + Number(zoom).toFixed(1) }),
                        dragInfo
                          ? jsx('span', {
                              className: 'ce-dragreadout',
                              children: `${Number(dragInfo.at).toFixed(2)}s (${dragInfo.at - dragInfo.startAt >= 0 ? '+' : ''}${(dragInfo.at - dragInfo.startAt).toFixed(2)})  Escで取消`,
                            }, 'dragro')
                          : jsx('span', {
                              className: 'ce-hint',
                              title: 'Space: 再生/停止 ・ ←→: シーク（Shiftで5秒） ・ Ctrl+Z / Shift+Ctrl+Z: 元に戻す/やり直す ・ Ctrl+S: 保存 ・ Ctrl+ホイール: ズーム ・ 余白クリック: シーク',
                              children: 'Space 再生/停止 ・ ←→ シーク ・ Ctrl+Z 元に戻す ・ Ctrl+S 保存 ・ Ctrl+ホイール ズーム',
                            }, 'hint'),
                      ],
                    },
                    'bar'
                  ),
                  jsxs(
                    'div',
                    {
                      className: 'ce-tlbody',
                      children: [
                        jsxs('div', {
                          className: 'ce-theads',
                          children: [
                            jsx('div', { className: 'ce-thead is-ruler' }, 'rh'),
                            jsx('div', { className: 'ce-thead is-video', title: '元動画のトラック', children: '動画' }, 'vh'),
                            jsx('div', {
                              className: 'ce-thead is-lanes',
                              title: '字幕 / TTS のクリップ（重なりは自動でレーン分け）',
                              children: '字幕 / TTS',
                            }, 'lh'),
                          ],
                        }, 'heads'),
                        jsx('div', {
                    ref: tlScrollRef,
                    className: 'ce-tlscroll',
                    onWheel: onWheel,
                    children: jsxs(
                        'div',
                        {
                          ref: tlContentRef,
                          className: 'ce-tlcontent',
                          style: { width: Math.max(1, contentW) + 'px' },
                          onPointerDown: (e) => {
                            if (!doc) return
                            if (e.target && e.target.closest && (e.target.closest('.ce-clip') || e.target.closest('.ce-playhead'))) return
                            const rect = e.currentTarget.getBoundingClientRect()
                            const x = e.clientX - rect.left
                            seekTo(seekSeconds(x, pxRef.current, doc.video.duration || null))
                          },
                          children: [
                            jsx('div', { className: 'ce-ruler', children: ticksEls }, 'ruler'),
                            jsx(
                              'div',
                              {
                                className: 'ce-vtrack',
                                children: doc
                                  ? jsx('div', {
                                      className: 'ce-vband',
                                      style: { width: Math.max(2, secondsToPx(doc.video.duration || 0, pxPerSec)) + 'px' },
                                      children: `${doc.video.width}x${doc.video.height} / ${formatTime(doc.video.duration || 0)}`,
                                    })
                                  : null,
                              },
                              'vtrack'
                            ),
                            jsx(
                              'div',
                              {
                                className: 'ce-lanearea',
                                style: { height: geom.lanesHeight + 'px' },
                                children: doc ? [laneBgs, clipEls] : null,
                              },
                              'lanes'
                            ),
                            dragInfo
                              ? jsx('div', {
                                  className: 'ce-ghost',
                                  style: {
                                    left: secondsToPx(dragInfo.at, pxPerSec) + 'px',
                                    height: RULER_H + VTRACK_H + geom.lanesHeight + 'px',
                                  },
                                }, 'ghost')
                              : null,
                            jsx('div', {
                              className: 'ce-playhead' + (playheadDragging ? ' is-drag' : ''),
                              style: {
                                left: secondsToPx(time, pxPerSec) + 'px',
                                height: RULER_H + VTRACK_H + geom.lanesHeight + 'px',
                              },
                              onPointerDown: onPlayheadPointerDown,
                              onPointerMove: onPlayheadPointerMove,
                              onPointerUp: onPlayheadPointerUp,
                              onPointerCancel: onPlayheadPointerUp,
                            }, 'head'),
                          ],
                        },
                        'content'
                      ),
                    },
                    'scroll'
                        ),
                      ],
                    },
                    'tlbody'
                  ),
                  jsx('div', { className: 'ce-log', children: jobTail }, 'log'),
                  jsxs(
                    'div',
                    {
                      className: 'ce-status',
                      children: [
                        saveState === 'error'
                          ? jsx('span', { className: 'ce-err', title: saveErr, children: '保存失敗: ' + saveErr }, 'err')
                          : jsx('span', {
                              className: 'ce-msg',
                              title: loadErr && !doc ? `読み込み失敗: ${loadErr}` : statusMsg,
                              children: loadErr && !doc ? `読み込み失敗: ${loadErr}` : statusMsg,
                            }, 'msg'),
                        saveState === 'error'
                          ? jsx(Button, {
                              variant: 'secondary',
                              size: 'xs',
                              title: '保存を再試行',
                              onClick: () => {
                                void saveNow(false)
                              },
                              children: '再試行',
                            }, 'retry')
                          : null,
                      ],
                    },
                    'status'
                  ),
                ],
              },
              'timeline'
            ),
          ],
        },
        'work'
      ),
      newScript
        ? jsxs(
            'div',
            {
              className: 'ce-modal',
              role: 'dialog',
              'aria-modal': 'true',
              'aria-label': '新規台本を作成',
              onKeyDown: (e) => {
                if (e.key === 'Escape') {
                  e.preventDefault()
                  e.stopPropagation()
                  if (!newScript.busy) setNewScript(null)
                }
              },
              children: [
                jsxs(
                  'div',
                  {
                    className: 'ce-modal-card',
                    children: [
                      jsx('div', { className: 'ce-modal-title', children: '＋ 新規台本を作成' }, 'mt'),
                      jsx(
                        Input,
                        {
                          className: 'ce-modal-inp',
                          value: newScript.name,
                          placeholder: '台本名（例: demo → demo-script.json）',
                          autoFocus: true,
                          onChange: (e) =>
                            setNewScript((x) => (x ? { ...x, name: e.target.value, error: '' } : x)),
                          onKeyDown: (e) => {
                            if (e.key === 'Enter') {
                              e.preventDefault()
                              submitNewScript()
                            } else if (e.key === 'Escape') {
                              setNewScript(null)
                            }
                          },
                        },
                        'inp'
                      ),
                      jsx(
                        'div',
                        {
                          className: 'ce-modal-hint',
                          children: `ファイル名: ${
                            scriptNameSlug(newScript.name) ? scriptNameSlug(newScript.name) + '-script.json' : '（未入力）'
                          } ／ 作業ディレクトリ: ${defaultProjectDir(
                            (infoQ.data && infoQ.data.projects_dir) ||
                              (projectsQ.data && projectsQ.data.projects_dir) ||
                              '',
                            `/x/${scriptNameSlug(newScript.name) || 'name'}-script.json`
                          )}`,
                        },
                        'hint'
                      ),
                      newScript.error
                        ? jsx('div', { className: 'ce-note ce-modal-err', role: 'alert', children: newScript.error }, 'err')
                        : null,
                      jsxs(
                        'div',
                        {
                          className: 'ce-modal-actions',
                          children: [
                            jsx(
                              Button,
                              {
                                size: 'xs',
                                variant: 'ghost',
                                disabled: Boolean(newScript.busy),
                                onClick: () => setNewScript(null),
                                children: 'キャンセル',
                              },
                              'cancel'
                            ),
                            jsx(
                              Button,
                              {
                                size: 'xs',
                                variant: 'primary',
                                disabled: Boolean(newScript.busy),
                                onClick: submitNewScript,
                                children: newScript.busy ? '作成中…' : '作成',
                              },
                              'create'
                            ),
                          ],
                        },
                        'actions'
                      ),
                    ],
                  },
                  'card'
                ),
              ],
            },
            'modal'
          )
        : null,
      pendingOpen
        ? jsxs(
            'div',
            { className: 'ce-modal', role: 'dialog', 'aria-label': '未保存の変更があります', children: [
              jsxs(
                'div',
                {
                  className: 'ce-modal-card',
                  children: [
                    jsx('div', { className: 'ce-modal-title', children: '未保存の変更があります' }, 'pt'),
                    jsx('div', {
                      className: 'ce-modal-hint',
                      children: '編集対象を開く前に、保存するか破棄するかを選んでください',
                    }, 'ph'),
                    pendingOpen.error
                      ? jsx('div', { className: 'ce-note ce-modal-err', role: 'alert', children: pendingOpen.error }, 'pe')
                      : null,
                    jsxs(
                      'div',
                      {
                        className: 'ce-modal-actions',
                        children: [
                          jsx(Button, {
                            size: 'xs',
                            variant: 'ghost',
                            disabled: openBusy,
                            onClick: () => confirmOpen('cancel'),
                            children: 'キャンセル',
                          }, 'cancel'),
                          jsx(Button, {
                            size: 'xs',
                            variant: 'secondary',
                            disabled: openBusy,
                            onClick: () => confirmOpen('discard'),
                            children: '破棄して開く',
                          }, 'discard'),
                          jsx(Button, {
                            size: 'xs',
                            variant: 'primary',
                            disabled: openBusy,
                            onClick: () => confirmOpen('save'),
                            children: '保存して開く',
                          }, 'save'),
                        ],
                      },
                      'pactions'
                    ),
                  ],
                },
                'pcard'
              ),
            ] },
            'pending-modal'
          )
        : null,
      pickerOpen && pickerMode === 'inline'
        ? jsx('div', { className: 'ce-picker-overlay', children: pickerNode('picker') }, 'picker-inline')
        : null,
      pickerOpen && pickerMode === 'dialog'
        ? jsxs(
            Dialog,
            {
              open: true,
              onOpenChange: (o) => {
                if (!o) setPickerOpen(false)
              },
              children: [
                jsx(DialogContent, {
                  className: 'ce-picker-dialog',
                  bodyClassName: 'ce-picker-dialog-body',
                  overlayClassName: 'ce-picker-overlay-dim',
                  children: [
                    jsx(DialogHeader, {
                      className: 'ce-picker-dialog-head',
                      children: [
                        jsx(DialogTitle, { children: '元動画を選ぶ' }, 'dt'),
                        jsx(DialogDescription, {
                          children: 'サムネイルと 10 秒試聴で確認し「この動画を使う」で下書きに反映します。編集対象の切り替えは「編集対象を開く」で行います。',
                        }, 'dd'),
                      ],
                    }, 'dh'),
                    pickerNode('picker'),
                  ],
                }, 'dc'),
              ],
            },
            'picker-dialog-wrap'
          )
        : null,
      ttsView
        ? jsx(
            'div',
            {
              className: 'ce-tts-overlay', role: 'dialog', 'aria-modal': 'true', 'aria-label': '音声（TTS）設定',
              children: jsx(TtsPanel, {
                ctx,
                meta: (doc && doc.meta) || {},
                docKey: st.docKey,
                rootSizeW: rootSize.w,
                canApply: Boolean(doc),
                docDirty: Boolean(st && st.dirty),
                onClose: () => setTtsView(false),
                onApply: (ttsMeta) => {
                  const cur = sharedDocStore.get().doc
                  if (!cur) return false
                  mutate((prev) => {
                    const nextMeta = { ...(prev.meta || {}), tts: ttsMeta }
                    if (ttsMeta && ttsMeta.providerId === 'qwen3tts') {
                      nextMeta.voice = ttsMeta.voice || (prev.meta && prev.meta.voice) || ''
                      nextMeta.instruct = ttsMeta.instruct || ''
                    }
                    return { ...prev, meta: nextMeta }
                  })
                  return true
                },
              }, 'tts-panel'),
            },
            'tts-view'
          )
        : null,
    ],
  })
}


/* ------------------------------------------------------------------ 右パネルのペイン（openWorkspace）+ 再オープン経路
 * ペインは host.openWorkspace('cutline', { surface: 'tool-panel', ... }) で登録する（SDK: sdk/open-workspace.ts）。
 *  - portal シェルでは pane id `plugin-workspace:cutline` のホスト所有ペインとして、Overview と同じ右カラムに
 *    タブで並ぶ（dock: { pane: 'portal-overview', pos: 'center' } / placement: 'right'）。classic では
 *    メインのワークスペースタブになる（SDK の仕様。従来のペインと同じく右カラム希望なら portal シェルで使う）。
 *  - ホスト所有（source なし + registerPaneCloser）なので、タブの ✕・右クリック Close・⌘W は tree/store.ts の
 *    closeTreePane の「プラグイン唯一のペインを閉じる → setPluginEnabled(false)」分岐に入らず、そのペインだけを
 *    unregister + removeTreePane する。route / nav / ステータスバー / ⌘K / 9 ツールは無効化されない。
 *  - 閉じたペインは登録ごと消える（dismiss ではない）ので、再表示は openWorkspace をもう一度呼ぶ。
 *    同じ pane id で再登録されるため、開いていたときと同じ位置・状態で戻る。
 *  - `+`（Open in this panel）メニューは hermes-agent の PortalPanelAddToolMenu が panes contribution と
 *    registerToolPanelPane 済みペイン（isRegisteredToolPanelPane）から作る。openWorkspace ペインは
 *    tool-panel として登録されるので、**開いている間は + メニューに「Cutline」が出る**。閉じると登録が
 *    消えるので + メニューからは出ない → 閉じた後の再表示は ⌘K「Cutline を右パネルで開く」かステータスバー
 *    「Cutline」を使う（どちらも常設のプラグイン登録で、ペインの開閉に影響されない）。
 *  - 起動時: 毎回自動で開く（登録済みの tool-panel ペインになるので + メニューにも出る）
 *    （従来の「右カラムにタブがある」状態を保つ）。openWorkspace は reveal まで行うため、起動時の自動
 *    オープンでは直後に Overview へ revealPane して前面を Overview に戻す。
 *  - 旧デスクトップ（host.openWorkspace が無い）ではフルページ /cutline にフォールバックする。 */

let pluginCtx = null
let paneClose = null // host.openWorkspace が返す disposer（null = 未登録＝閉じている）
let paneDisposing = false
// 起動直後 openWorkspace が tool-panel として登録したか（false のままなら main タブ扱い＝要再オープン）
let paneOpenedInPortal = null
let paneClosedByUser = false // ✕ で閉じた（起動時リトライで勝手に開き直さない）

/** host.isPortalShell が使えるなら現在のシェル（true=portal / false=classic）、旧 SDK は null。 */
function portalShellNow() {
  try {
    return host && typeof host.isPortalShell === 'function' ? Boolean(host.isPortalShell()) : null
  } catch (e) {
    return null
  }
}

function readPaneClosed(ctx) {
  try {
    return ctx.storage.get(PANE_CLOSED_STORE_KEY, false) === true
  } catch (e) {
    return false
  }
}

function writePaneClosed(ctx, closed) {
  try {
    if (closed) ctx.storage.set(PANE_CLOSED_STORE_KEY, true)
    else ctx.storage.remove(PANE_CLOSED_STORE_KEY)
  } catch (e) {
    /* 記録できなくても動作は続ける */
  }
}

/** 右パネルの「Cutline」タブを開く（未登録なら登録 + 前面化、登録済みなら前面化だけ）。 */
function openEditorPane(ctx, opts?) {
  if (!ctx) return false
  if (paneClose) {
    try {
      if (host && typeof host.revealPane === 'function') host.revealPane(PANE_FULL_ID)
    } catch (e) {
      /* noop */
    }
    writePaneClosed(ctx, false)
    return true
  }
  if (!host || typeof host.openWorkspace !== 'function') return false
  try {
    const close = host.openWorkspace(WORKSPACE_KEY, {
      surface: 'tool-panel',
      title: 'Cutline',
      minWidth: PANE_MIN_WIDTH,
      render: () => jsx(EditorPage, { ctx }),
      onClose: () => {
        paneClose = null
        if (!paneDisposing) {
          paneClosedByUser = true
          writePaneClosed(ctx, true)
        }
      },
    })
    if (typeof close !== 'function') return false
    paneClose = close
    paneClosedByUser = false
    paneOpenedInPortal = portalShellNow()
    writePaneClosed(ctx, false)
    if (opts && opts.background) {
      // 起動時の自動オープンはタブを用意するだけ（openWorkspace の reveal で前面に出る分を戻す）。
      try {
        if (host && typeof host.revealPane === 'function') host.revealPane(OVERVIEW_PANE_ID)
      } catch (e) {
        /* noop */
      }
    }
    return true
  } catch (e) {
    return false
  }
}

/** 開いているペインを閉じる（起動直後の誤配置の開き直し用）。onClose は paneDisposing で抑止。 */
function closeEditorPane() {
  const close = paneClose
  paneClose = null
  paneOpenedInPortal = null
  if (!close) return
  paneDisposing = true
  try {
    close()
  } catch (e) {
    /* noop */
  }
  paneDisposing = false
}

/** 起動直後の自動オープンの検証・修復。
 *  - 未登録かつユーザーが閉じたわけでなければ開く
 *  - portal なのに main タブとして登録されていた（openWorkspace 実行時の $portalShell が
 *    起動途中で false だった等）なら、閉じて tool-panel で開き直す */
function ensureEditorPane(ctx) {
  if (!ctx || paneClosedByUser) return false
  if (!paneClose) return openEditorPane(ctx, { background: true })
  if (paneOpenedInPortal === false && portalShellNow() === true) {
    closeEditorPane()
    return openEditorPane(ctx, { background: true })
  }
  return false
}

let paneAtomCache = null
let paneAtomLooked = false

/** host.paneVisibility(<paneId>) の ReadableAtom。旧デスクトップでは null。 */
function paneVisibilityAtom() {
  if (!paneAtomLooked) {
    paneAtomLooked = true
    try {
      if (host && typeof host.paneVisibility === 'function') paneAtomCache = host.paneVisibility(PANE_FULL_ID)
    } catch (e) {
      paneAtomCache = null
    }
  }
  return paneAtomCache
}

/** 右パネルの「Cutline」タブを前面に出す（閉じていれば登録して開く）。旧デスクトップは /cutline へ。 */
function revealEditorPane() {
  if (openEditorPane(pluginCtx)) return true
  if (host && typeof host.navigate === 'function') {
    host.navigate('/cutline')
    return false
  }
  return false
}

function EditorStatusButton({ visible }) {
  const on = visible === true
  return jsxs('button', {
    type: 'button',
    className: 'ce-statusbar' + (on ? ' is-on' : ''),
    'aria-pressed': on,
    title: on
      ? 'Cutline（右パネルに表示中）— クリックで前面に出す'
      : 'Cutline を右パネルで開く（ペインが見つからなければフルページで開きます）',
    onClick: () => {
      revealEditorPane()
    },
    children: [
      jsx('span', { className: 'ce-statusdot' }, 'dot'),
      jsx('span', { children: 'Cutline' }, 'label'),
    ],
  })
}

function EditorStatusWithAtom({ atom }) {
  // 状態購読は葉コンポーネントで useValue（フックは条件付きで呼ばない）
  const visible = useValue(atom)
  return jsx(EditorStatusButton, { visible: Boolean(visible) })
}

function EditorStatusItem() {
  // portal シェル判定が後から確定する環境でもペインを正しい配置へ寄せる（Effect は毎回同じ順で呼ぶ）
  const portal = typeof usePortalShell === 'function' ? usePortalShell() : null
  useEffect(() => {
    ensureEditorPane(pluginCtx)
  }, [portal])
  const atom = paneVisibilityAtom()
  if (atom) return jsx(EditorStatusWithAtom, { atom })
  return jsx(EditorStatusButton, { visible: null })
}

export default {
  id: ID,
  name: 'Cutline',
  register(ctx) {
    pluginCtx = ctx
    paneClose = null
    paneDisposing = false
    paneOpenedInPortal = null
    paneClosedByUser = false
    const style = document.createElement('style')
    style.textContent = CSS
    document.head.append(style)
    ctx.onDispose(() => style.remove())
    // 予約済みの自動保存は、ペイン／route がアンマウントされた後も実行する（最後に登録された
    // インスタンスの保存が優先される。EditorPage はマウント時に自分の実行者を後から登録する）。
    const offFallbackSave = sharedAutosave.register((auto) => saveDocWithCtx(ctx, auto))
    ctx.onDispose(() => {
      offFallbackSave()
      // プラグイン無効化・リロード時は開いているペインも片付ける（ユーザーが閉じた扱いにはしない）。
      const close = paneClose
      paneClose = null
      if (close) {
        paneDisposing = true
        try {
          close()
        } catch (e) {
          /* noop */
        }
        paneDisposing = false
      }
      pluginCtx = null
    })
    ctx.registerMany([
      {
        id: 'page',
        area: ROUTES_AREA,
        data: { path: '/cutline' },
        render: () => jsx(EditorPage, { ctx }),
      },
      {
        id: 'nav',
        area: SIDEBAR_NAV_AREA,
        data: { path: '/cutline', label: 'Cutline', codicon: 'film' },
      },
      {
        id: 'open',
        area: PALETTE_AREA,
        data: {
          id: 'cutline.open',
          label: 'Cutline を開く',
          keywords: ['subtitle', 'cutline', '字幕', 'editor'],
          run: () => host.navigate('/cutline'),
        },
      },
      {
        id: 'open-pane',
        area: PALETTE_AREA,
        data: {
          id: 'cutline.openPane',
          label: 'Cutline を右パネルで開く',
          keywords: ['subtitle', 'cutline', '字幕', 'editor', 'pane', 'panel', '右パネル'],
          run: () => revealEditorPane(),
        },
      },
      {
        // ステータスバー項目: クリックで右パネルのタブを前面に出す／閉じていれば開く。
        id: 'status',
        area: STATUSBAR_AREAS.right,
        order: 140,
        render: () => jsx(EditorStatusItem, {}),
      },
    ])
    // 常設の `+`（Open in this panel）行: ペインを ✕ で閉じると openWorkspace の登録が消えるため、
    // プラグイン側の opener を登録しておく（閉じた後も + メニューに Cutline が出て、クリックで開き直せる）。
    if (host && typeof host.registerPanelOpener === 'function') {
      try {
        const offOpener = host.registerPanelOpener({
          id: 'cutline:pane-opener',
          paneId: PANE_FULL_ID,
          title: 'Cutline',
          codicon: 'film',
          open: () => {
            openEditorPane(ctx)
          },
        })
        if (typeof offOpener === 'function') ctx.onDispose(() => offOpener())
      } catch (e) {
        /* 旧デスクトップ: opener なしでも ⌘K・ステータスバーで開ける */
      }
    }
    // 起動時は右パネルのタブとして開く。openWorkspace の tool-panel 判定（$portalShell）が起動途中で
    // まだ false の環境に備え、少し遅らせた再確認でも配置を修復する（ensureEditorPane）。
    ensureEditorPane(ctx)
    for (const delay of [150, 800, 2500]) {
      ctx.setTimeout(() => ensureEditorPane(ctx), delay)
    }
  },
}
