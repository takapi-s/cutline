# Cutline

**Cutline** is a video-editing and subtitle-timeline workflow for Hermes Desktop:
a Hermes plugin (agent tools + native UI) plus a local FastAPI editor backend.
Both a human (timeline UI) and a Hermes agent (`cutline_*` tools) read and edit the
same project — a video path plus a script JSON (`meta` + `lines`) — with optimistic
locking, line locks, history, and live sync between the two.

It was built for long-form gameplay commentary: a script JSON holds timed lines
(`at` seconds + text and per-line caption position), synthesised voice is cached
per line, mixed over the game audio, and burned in as subtitles by ffmpeg.

## Current state

- **Editor server** (`editor/app.py`, FastAPI): project list/open/save, revision +
  optimistic lock (409 on stale `base_revision`), per-line `locked`/`id`/`origin`,
  history (`.history.jsonl`), line audio, audio-only mix, full render jobs
  (ASS burn-in via ffmpeg), Range streaming for media.
- **Hermes plugin** (`hermes-plugin/cutline/`): unified package —
  7 agent tools (`cutline_*`), gateway `plugin_api.py` proxy, and a Hermes Desktop
  UI (`desktop/plugin.js`: page + right-panel pane via `host.openWorkspace`,
  sidebar, ⌘K commands, status bar item). The UI polls the revision and merges
  external changes (3-way per-line merge; conflicts favour local edits).
- **Script pipeline** (`make_longform.py`, `audio_settings.py`, `subtitle_style.py`):
  per-line TTS with an on-disk cache, voice track assembly + peak normalisation,
  game-audio ducking (sidechain) + optional single BGM, ASS subtitle styling
  (per-line `\pos`, size, colour), ffmpeg render.
  The default TTS backend is a local **Qwen3-TTS** HTTP endpoint
  (`127.0.0.1:8140/v1/tts`). Anything answering that contract can be substituted
  with `--voice-db` etc.; a pluggable provider adapter is on the roadmap.
- **Tests**: 295 pytest tests + Node probes (jsdom) cover collab logic, HTTP/MCP
  tools, plugin UI probes and editor timeline/audio.

## Repository layout

```
editor/                 FastAPI editor server (+ static legacy web UI)
hermes-plugin/cutline/  Hermes plugin package (plugin.yaml, dashboard/, desktop/)
tests/                  pytest + node probes
docs/                   CUTLINE_REQUIREMENTS.md, ROADMAP.md
audio_settings.py       meta.audio normalisation (voice_db, game_volume, ducking, bgm)
subtitle_style.py       ASS styling from script lines (\pos, size, colour)
make_longform.py        TTS -> voice.wav -> mix -> burn subtitles -> render
```

## Requirements

- Python 3.10+ (stdlib + `fastapi`, `uvicorn`, `pydantic`, `httpx`, `pytest`)
- ffmpeg / ffprobe on PATH
- A TTS endpoint (default: local Qwen3-TTS at `http://127.0.0.1:8140/v1/tts`)
- Hermes Desktop (for the plugin UI/tools) — the editor server also runs standalone

## Quick start (standalone editor server)

```bash
python3 -m venv .venv && .venv/bin/pip install -r requirements.txt
EDITOR_HOST=0.0.0.0 EDITOR_PORT=8770 .venv/bin/python editor/app.py
# open http://127.0.0.1:8770/  (legacy web editor; the Hermes plugin is the main UI)
```

Tests:

```bash
.venv/bin/python -m pytest tests -q
node --check hermes-plugin/cutline/desktop/plugin.js
```

## Install as a Hermes plugin

1. **Gateway half**: copy `hermes-plugin/cutline/` to
   `~/.hermes/profiles/<profile>/plugins/cutline/` and add `cutline` to
   `plugins.enabled` in that profile's `config.yaml` (or
   `hermes --profile <profile> plugins enable cutline`). The gateway imports
   `dashboard/plugin_api.py` and serves `/api/plugins/cutline/*`.
2. **Desktop half**: copy `hermes-plugin/cutline/desktop/plugin.js` to
   `<HERMES_HOME>/desktop-plugins/cutline/plugin.js` (the gateway also serves it
   via `/api/desktop-plugins/*`). Enable the plugin in Hermes Desktop and reload.
3. The plugin's backend proxies to the editor server (`CUTLINE_EDITOR_BASE`,
   default `http://127.0.0.1:8770`). Set `CUTLINE_MEDIA_BASE` to the editor's
   reachable URL for `<video>`/`<audio>` sources.

### Environment variables

| variable | default | purpose |
|---|---|---|
| `CUTLINE_EDITOR_BASE` | `http://127.0.0.1:8770` | editor server the gateway/tools call |
| `CUTLINE_MEDIA_BASE` | `http://100.77.14.110:8770` | media base the desktop UI fetches video/audio from (change for your host) |
| `CUTLINE_SCRATCH_DIR` | `~/.hermes/profiles/youtube/cache/scratch` | default work dir suggestion |
| `CUTLINE_EDITOR_REPO` | `/home/takapi-s/Projects/youtube-highlight-uploader` | where `editor/mcp_server.py` lives |
| `CUTLINE_EDITOR_TIMEOUT` | `90` | JSON proxy timeout (seconds) |

> Note: default values in source reflect the author's original host layout
> (`/home/takapi-s/...`, `/mnt/insight-capture`, and an example project name in
> the initial selection logic). They are defaults only — set the environment
> variables (or edit the constants) for your machine. Making all defaults
> configurable is tracked in `docs/ROADMAP.md`.

## Script JSON

```jsonc
{
  "meta": {
    "voice": "Ono_Anna",
    "instruct": "明るく自然な実況の口調で、少しだけ砕けて",
    "audio": { "voice_db": 0.0, "game_volume": 0.3, "ducking": true,
               "bgm": { "path": null, "volume": 0.33, "loop": true, "fade_in": 1.5, "fade_out": 1.5 } }
  },
  "revision": 3,
  "lines": [
    { "id": "L0001", "at": 14.0, "text": "…", "pos": { "x": 860, "y": 110 }, "size": 54,
      "locked": false, "origin": { "by": "human", "at": "…Z", "revision": 2 } }
  ]
}
```

Render (voice + mix + subtitles):

```bash
.venv/bin/python make_longform.py <video.mp4> <script.json> --out out/render.mp4 --outdir out --burn
```

## Requirements document

The scope and accepted design are in [`docs/CUTLINE_REQUIREMENTS.md`](docs/CUTLINE_REQUIREMENTS.md)
(v0.2): single source of truth, human/AI parity, revision + locks + history,
human/AI co-editing as the first milestone, TTS provider adapter next,
cut/trim editing and telop effects deferred; character art/lip-sync is in scope later.

## License

MIT — see [LICENSE](LICENSE).
