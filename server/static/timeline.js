/* タイムラインの座標変換（DOM非依存の純粋関数）。
 *
 * ブラウザからは window.Timeline、Node からは require() で使う。
 *  px = 秒 * pxPerSec / 秒 = px / pxPerSec の相互変換、
 *  0.05秒スナップ、クリップの幅・レーン配置、目盛り刻み、ズーム時のスクロール補正を持つ。
 */
(function (root, factory) {
  if (typeof module === "object" && module.exports) {
    module.exports = factory();
  } else {
    root.Timeline = factory();
  }
})(typeof self !== "undefined" ? self : this, function () {
  "use strict";

  var SNAP = 0.05;
  var MIN_CLIP_PX = 2;

  function round3(v) {
    return Math.round(v * 1000) / 1000;
  }

  function clamp(v, lo, hi) {
    return Math.min(hi, Math.max(lo, v));
  }

  /** 秒 → ピクセル */
  function secondsToPx(seconds, pxPerSec) {
    return seconds * pxPerSec;
  }

  /** ピクセル → 秒 */
  function pxToSeconds(px, pxPerSec) {
    if (!(pxPerSec > 0)) return 0;
    return px / pxPerSec;
  }

  /** step 秒単位へ丸める（浮動小数のゴミを落とすため小数3桁で返す） */
  function snapTo(seconds, step) {
    var s = step > 0 ? step : SNAP;
    return round3(Math.round(seconds / s) * s);
  }

  /** クリップの幅（px）。極端に短い音声でも掴めるよう最小幅を確保する */
  function clipWidthPx(durationSec, pxPerSec, minPx) {
    var minWidth = minPx === undefined ? MIN_CLIP_PX : minPx;
    return Math.max(minWidth, (durationSec || 0) * pxPerSec);
  }

  /** タイムライン全体の秒数（動画尺と最終クリップ終端の大きい方） */
  function timelineDuration(videoDuration, clips) {
    var end = Math.max(0, videoDuration || 0);
    for (var i = 0; i < (clips || []).length; i++) {
      var c = clips[i];
      end = Math.max(end, (c.at || 0) + (c.dur || 0));
    }
    return end > 0 ? end : 1;
  }

  /** 画面幅に全体が収まる pxPerSec */
  function fitPxPerSec(totalSec, viewportPx, padPx) {
    var pad = padPx === undefined ? 24 : padPx;
    return Math.max(0.001, (viewportPx - pad) / Math.max(0.001, totalSec));
  }

  /** ズーム倍率（1〜64）を掛けた pxPerSec */
  function zoomPxPerSec(basePxPerSec, zoom) {
    return basePxPerSec * clamp(zoom, 1, 64);
  }

  /**
   * Ctrl+ホイールなど、カーソル位置の時刻を固定したままズームするときの scrollLeft。
   * cursorX はスクロール領域左端からのピクセル。
   */
  function zoomAround(scrollLeft, cursorX, oldPxPerSec, newPxPerSec) {
    var t = pxToSeconds(scrollLeft + cursorX, oldPxPerSec);
    return Math.max(0, secondsToPx(t, newPxPerSec) - cursorX);
  }

  /** 目盛りのラベル間隔（px）が minLabelPx 以上になる最小の刻み秒 */
  function tickStep(pxPerSec, minLabelPx) {
    var minPx = minLabelPx === undefined ? 72 : minLabelPx;
    var steps = [0.05, 0.1, 0.25, 0.5, 1, 2, 5, 10, 15, 30, 60, 120, 300, 600, 900, 1800, 3600];
    for (var i = 0; i < steps.length; i++) {
      if (steps[i] * pxPerSec >= minPx) return steps[i];
    }
    return steps[steps.length - 1];
  }

  /** 0 から totalSec までの目盛り位置（秒） */
  function ticks(totalSec, pxPerSec, minLabelPx) {
    var step = tickStep(pxPerSec, minLabelPx);
    var out = [];
    for (var t = 0; t <= totalSec + 1e-9; t += step) {
      out.push(round3(t));
    }
    return out;
  }

  /**
   * クリップを重ならないレーンへ詰める。clips は [{at, dur}]。
   * 戻り値 { items: [{index, lane, left, width}], laneCount }。index は入力配列の添字。
   */
  function layoutClips(clips, pxPerSec, minPx) {
    var order = (clips || [])
      .map(function (c, i) {
        return { i: i, at: c.at || 0, dur: c.dur || 0 };
      })
      .sort(function (a, b) {
        return a.at - b.at || a.i - b.i;
      });
    var laneEnds = [];
    var items = [];
    for (var k = 0; k < order.length; k++) {
      var c = order[k];
      var lane = -1;
      for (var j = 0; j < laneEnds.length; j++) {
        if (laneEnds[j] <= c.at + 1e-6) {
          lane = j;
          break;
        }
      }
      if (lane < 0) {
        lane = laneEnds.length;
        laneEnds.push(0);
      }
      laneEnds[lane] = c.at + c.dur;
      items.push({
        index: c.i,
        lane: lane,
        left: secondsToPx(c.at, pxPerSec),
        width: clipWidthPx(c.dur, pxPerSec, minPx),
      });
    }
    return { items: items, laneCount: Math.max(1, laneEnds.length) };
  }

  /** ドラッグ中の新しい at。0未満は0に丸め、0.05秒へスナップ */
  function moveClipStart(startAt, pointerDeltaPx, pxPerSec, snap) {
    var raw = startAt + pxToSeconds(pointerDeltaPx, pxPerSec);
    return Math.max(0, snapTo(Math.max(0, raw), snap === undefined ? SNAP : snap));
  }

  /** ←→キーでの移動（0.05秒グリッド） */
  function nudgeSeconds(at, delta, snap) {
    return Math.max(0, snapTo(at + delta, snap === undefined ? SNAP : snap));
  }

  /** クリック位置（コンテンツ左端からの px）→ シーク先の秒 */
  function seekSeconds(pxInContent, pxPerSec, maxSeconds) {
    var t = pxToSeconds(pxInContent, pxPerSec);
    if (t < 0) t = 0;
    if (maxSeconds !== undefined && maxSeconds !== null) t = Math.min(maxSeconds, t);
    return round3(t);
  }

  /** 時刻 t に表示中か（at 以上、at+dur 以下） */
  function isActiveAt(clip, t) {
    var at = clip.at || 0;
    var dur = clip.dur || 0;
    return t >= at && t <= at + dur;
  }

  /** 時刻 t に表示する最初の行の添字（無ければ -1） */
  function activeIndexAt(clips, t) {
    for (var i = 0; i < (clips || []).length; i++) {
      if (isActiveAt(clips[i], t)) return i;
    }
    return -1;
  }

  /** 目盛りラベル "m:ss" / "h:mm:ss" */
  function formatRulerLabel(seconds) {
    var s = Math.max(0, Math.floor(seconds));
    var h = Math.floor(s / 3600);
    var m = Math.floor((s % 3600) / 60);
    var sec = s % 60;
    var mm = h > 0 ? String(m).padStart(2, "0") : String(m);
    return (h > 0 ? h + ":" : "") + mm + ":" + String(sec).padStart(2, "0");
  }

  /** 再生位置の表示 "m:ss.cc"（1時間以上は h:mm:ss.cc） */
  function formatTime(seconds) {
    var t = Math.max(0, seconds || 0);
    var h = Math.floor(t / 3600);
    var m = Math.floor((t % 3600) / 60);
    var s = t % 60;
    var mm = h > 0 ? String(m).padStart(2, "0") : String(m);
    var ss = s.toFixed(2).padStart(5, "0");
    return (h > 0 ? h + ":" : "") + mm + ":" + ss;
  }

  /** 画面の分割線（スプリッタ）の位置を min〜max に収める */
  function clampSplit(value, min, max) {
    return Math.min(Math.max(min, max), Math.max(min, Math.min(max, value)));
  }

  /** 動画を枠いっぱいに contain したときの表示サイズ（黒帯を最小にする） */
  function fitBox(boxW, boxH, aspect) {
    if (!(boxW > 0) || !(boxH > 0) || !(aspect > 0)) return { w: 0, h: 0 };
    if (boxW / boxH > aspect) return { w: boxH * aspect, h: boxH };
    return { w: boxW, h: boxW / aspect };
  }

  /**
   * 上段（プレビュー＋インスペクタ）の既定の高さ。
   * プレビュー幅いっぱいに動画が収まる高さを基本に、作業領域の maxRatio で頭打ちにする。
   */
  function defaultTopHeight(opts) {
    var aspect = opts.aspect > 0 ? opts.aspect : 16 / 9;
    var pad = opts.pad === undefined ? 16 : opts.pad;
    var transportH = opts.transportH === undefined ? 40 : opts.transportH;
    var minTop = opts.minTop === undefined ? 190 : opts.minTop;
    var maxRatio = opts.maxRatio === undefined ? 0.6 : opts.maxRatio;
    var natural = (Math.max(0, opts.paneW - pad)) / aspect + pad + transportH;
    var maxTop = opts.workH * maxRatio;
    return Math.max(minTop, Math.round(Math.min(natural, maxTop)));
  }

  /**
   * タイムラインのレーン配置。表示領域の残り高さいっぱいにレーンを広げ、クリップは maxClipH まで。
   * 戻り値 { lanesHeight, laneHeight, clipHeight }。
   */
  function timelineGeometry(viewH, fixedH, laneCount, minLane, gap, maxClipH) {
    var lanes = Math.max(1, laneCount || 1);
    var minL = minLane === undefined ? 54 : minLane;
    var g = gap === undefined ? 8 : gap;
    var maxClip = maxClipH === undefined ? 150 : maxClipH;
    var avail = Math.max(lanes * minL, (viewH || 0) - (fixedH || 0));
    var laneHeight = Math.floor(avail / lanes);
    var clipHeight = Math.max(24, Math.min(maxClip, laneHeight - g));
    return { lanesHeight: laneHeight * lanes, laneHeight: laneHeight, clipHeight: clipHeight };
  }

  return {
    SNAP: SNAP,
    clampSplit: clampSplit,
    fitBox: fitBox,
    defaultTopHeight: defaultTopHeight,
    timelineGeometry: timelineGeometry,
    MIN_CLIP_PX: MIN_CLIP_PX,
    clamp: clamp,
    snapTo: snapTo,
    secondsToPx: secondsToPx,
    pxToSeconds: pxToSeconds,
    clipWidthPx: clipWidthPx,
    timelineDuration: timelineDuration,
    fitPxPerSec: fitPxPerSec,
    zoomPxPerSec: zoomPxPerSec,
    zoomAround: zoomAround,
    tickStep: tickStep,
    ticks: ticks,
    layoutClips: layoutClips,
    moveClipStart: moveClipStart,
    nudgeSeconds: nudgeSeconds,
    seekSeconds: seekSeconds,
    isActiveAt: isActiveAt,
    activeIndexAt: activeIndexAt,
    formatRulerLabel: formatRulerLabel,
    formatTime: formatTime,
  };
});
