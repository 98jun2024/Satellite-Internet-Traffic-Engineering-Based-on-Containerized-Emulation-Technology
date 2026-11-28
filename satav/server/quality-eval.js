"use strict";
// 客观质量评估扩展（W3）：VMAF、冻结/黑屏/音频间隙、2 s 窗口级分数。
// 与 quality.js 的 SSIM/PSNR 共用 PTS 匹配结果和评估端 FFmpeg。

const fs = require("fs");
const os = require("os");
const path = require("path");
const { FFMPEG_BIN, FFPROBE_BIN, run } = require("./media-bin");

const DEFAULT_WINDOW_S = 2;
const VMAF_CHUNK = 500;

function selectExpression(indices) {
  const terms = indices.map((i) => `eq(n\\,${i})`);
  const join = (list) => {
    if (list.length === 1) return list[0];
    const mid = Math.floor(list.length / 2);
    return `(${join(list.slice(0, mid))}+${join(list.slice(mid))})`;
  };
  return join(terms);
}

let libvmafCache = null;
async function hasLibvmaf() {
  if (libvmafCache !== null) return libvmafCache;
  try {
    const res = await run(FFMPEG_BIN, ["-hide_banner", "-filters"], { allowFailure: true });
    libvmafCache = /(^|\s)libvmaf(\s|$)/m.test(res.stdout);
  } catch (e) {
    libvmafCache = false;
  }
  return libvmafCache;
}

function summarize(values, model) {
  if (!values.length) return { ok: false, reason: "no_frames" };
  const sorted = values.slice().sort((a, b) => a - b);
  const pct = (p) => {
    const idx = (sorted.length - 1) * p;
    const lo = Math.floor(idx);
    const hi = Math.ceil(idx);
    if (lo === hi) return sorted[lo];
    return sorted[lo] + (sorted[hi] - sorted[lo]) * (idx - lo);
  };
  const mean = values.reduce((a, b) => a + b, 0) / values.length;
  return {
    ok: true,
    frames: values.length,
    model: model || "libvmaf default (vmaf_v0.6.1)",
    mean: Math.round(mean * 10000) / 10000,
    min: Math.round(Math.min(...values) * 10000) / 10000,
    p5: Math.round(pct(0.05) * 10000) / 10000,
    p10: Math.round(pct(0.1) * 10000) / 10000,
    p50: Math.round(pct(0.5) * 10000) / 10000,
    p90: Math.round(pct(0.9) * 10000) / 10000,
    max: Math.round(Math.max(...values) * 10000) / 10000,
  };
}

async function computeVmaf(refPath, recPath, pairs, refStream, fps, opts) {
  const options = opts || {};
  if (!pairs || !pairs.length) return { summary: { ok: false, reason: "no_matched_frames" }, values: [] };
  if (!(await hasLibvmaf())) {
    return { summary: { ok: false, reason: "libvmaf_unavailable" }, values: [] };
  }
  const width = refStream.width || 854;
  const height = refStream.height || 480;
  const range = refStream.colorRange === "pc" ? "full" : "limited";
  const frameRate = Number(fps) || 25;
  const tmpDir = options.tmpDir || fs.mkdtempSync(path.join(os.tmpdir(), "satav-vmaf-"));
  const ownTmp = !options.tmpDir;
  const values = [];
  const refAbs = path.resolve(refPath);
  const recAbs = path.resolve(recPath);
  try {
    for (let start = 0, index = 0; start < pairs.length; start += VMAF_CHUNK, index++) {
      const chunk = pairs.slice(start, start + VMAF_CHUNK);
      const refExpr = selectExpression(chunk.map((p) => p.refIndex));
      const recExpr = selectExpression(chunk.map((p) => p.recIndex));
      const normalize = `scale=${width}:${height}:flags=bicubic:out_range=${range},format=yuv420p`;
      const stats = `vmaf_stats_${index}.json`;
      const filter = [
        `[0:v]${normalize},select=${refExpr},setpts=N/(${frameRate}*TB)[a]`,
        `[1:v]${normalize},select=${recExpr},setpts=N/(${frameRate}*TB)[b]`,
        `[a][b]libvmaf=log_fmt=json:log_path=${stats}`,
      ].join(";");
      await run(FFMPEG_BIN, [
        "-hide_banner", "-loglevel", "error",
        "-i", refAbs, "-i", recAbs,
        "-filter_complex", filter,
        "-f", "null", "-",
      ], { cwd: tmpDir });
      const data = JSON.parse(fs.readFileSync(path.join(tmpDir, stats), "utf8"));
      const frames = Array.isArray(data.frames) ? data.frames : [];
      for (const frame of frames) {
        const v = frame && frame.metrics ? Number(frame.metrics.vmaf) : NaN;
        if (Number.isFinite(v)) values.push(v);
      }
    }
    return { summary: summarize(values), values };
  } catch (e) {
    return {
      summary: { ok: false, reason: (e.message || "vmaf_failed").slice(0, 500) },
      values,
    };
  } finally {
    if (ownTmp) {
      try { fs.rmSync(tmpDir, { recursive: true, force: true }); } catch (e) {}
    }
  }
}

function parseEvents(stderr, kind) {
  const events = [];
  const lines = String(stderr || "").split(/\r?\n/);
  const re = {
    freeze: /freeze_(start|duration|end):\s*([0-9.]+)/g,
    black: /black_(start|duration|end):\s*([0-9.]+)/g,
    silence: /silence_(start|duration|end):\s*([0-9.]+)/g,
  }[kind];
  if (!re) return events;
  let current = null;
  for (const line of lines) {
    let m;
    re.lastIndex = 0;
    while ((m = re.exec(line)) !== null) {
      const field = m[1];
      const value = Number(m[2]);
      if (!Number.isFinite(value)) continue;
      if (field === "start") {
        current = { start_s: value, end_s: null, duration_s: null };
        events.push(current);
      } else if (current) {
        if (field === "duration") current.duration_s = value;
        if (field === "end") current.end_s = value;
      } else {
        events.push({ start_s: null, end_s: field === "end" ? value : null, duration_s: field === "duration" ? value : null });
      }
    }
  }
  for (const event of events) {
    if (event.duration_s === null && event.end_s !== null && event.start_s !== null) {
      event.duration_s = event.end_s - event.start_s;
    }
    if (event.end_s === null && event.start_s !== null && event.duration_s !== null) {
      event.end_s = event.start_s + event.duration_s;
    }
  }
  return events.filter((e) => e.duration_s !== null || e.start_s !== null);
}


async function probeDuration(file) {
  try {
    const { stdout } = await run(FFPROBE_BIN, [
      "-v", "error", "-show_entries", "format=duration",
      "-of", "default=noprint_wrappers=1:nokey=1", file,
    ]);
    const value = Number(String(stdout).trim());
    return Number.isFinite(value) && value > 0 ? value : null;
  } catch (e) {
    return null;
  }
}

function closeOpenEvents(events, duration) {
  if (!duration) return events;
  for (const event of events) {
    if (event.start_s !== null && (event.duration_s === null || event.end_s === null)) {
      const remaining = Math.max(0, duration - event.start_s);
      if (event.duration_s === null) event.duration_s = remaining;
      if (event.end_s === null) event.end_s = event.start_s + event.duration_s;
    }
  }
  return events;
}

function eventsSummary(events) {
  const total = events.reduce((sum, e) => sum + (Number(e.duration_s) || 0), 0);
  return {
    ok: true,
    total_ms: Math.round(total * 1000),
    events: events.map((e) => ({
      start_s: e.start_s,
      end_s: e.end_s,
      duration_ms: e.duration_s !== null ? Math.round(e.duration_s * 1000) : null,
    })),
  };
}

async function detectEvents(recPath) {
  const result = {
    freeze: { ok: false, reason: "not_run" },
    black: { ok: false, reason: "not_run" },
    audio: { ok: false, reason: "not_run" },
  };
  if (!recPath || !fs.existsSync(recPath)) {
    result.freeze.reason = "missing_file";
    result.black.reason = "missing_file";
    result.audio.reason = "missing_file";
    return result;
  }
  const duration = await probeDuration(recPath);
  try {
    const video = await run(FFMPEG_BIN, [
      "-hide_banner", "-nostdin", "-i", recPath,
      "-vf", "scale=640:-2,freezedetect=n=-60dB:d=0.5,blackdetect=d=0.5:pix_th=0.10",
      "-an", "-f", "null", "-",
    ], { allowFailure: true });
    const freezeEvents = closeOpenEvents(parseEvents(video.stderr, "freeze"), duration);
    const blackEvents = closeOpenEvents(parseEvents(video.stderr, "black"), duration);
    result.freeze = video.code === 0 || freezeEvents.length
      ? eventsSummary(freezeEvents)
      : { ok: false, reason: (video.stderr || "video_filter_failed").trim().slice(-300) };
    result.black = video.code === 0 || blackEvents.length
      ? eventsSummary(blackEvents)
      : { ok: false, reason: (video.stderr || "blackdetect_failed").trim().slice(-300) };
  } catch (e) {
    result.freeze = { ok: false, reason: (e.message || "freeze_failed").slice(0, 300) };
    result.black = { ok: false, reason: (e.message || "black_failed").slice(0, 300) };
  }
  try {
    const audio = await run(FFMPEG_BIN, [
      "-hide_banner", "-nostdin", "-i", recPath,
      "-map", "0:a:0?", "-af", "silencedetect=n=-50dB:d=0.2", "-vn", "-f", "null", "-",
    ], { allowFailure: true });
    const silenceEvents = closeOpenEvents(parseEvents(audio.stderr, "silence"), duration);
    if (audio.code === 0 || silenceEvents.length) {
      result.audio = eventsSummary(silenceEvents);
    } else {
      const detail = (audio.stderr || "").trim();
      result.audio = {
        ok: false,
        reason: /does not contain any stream|matches no streams|Output file #0 does not contain/i.test(detail)
          ? "no_audio_stream"
          : detail.slice(-300) || "silencedetect_failed",
      };
    }
  } catch (e) {
    result.audio = { ok: false, reason: (e.message || "silence_failed").slice(0, 300) };
  }
  return result;
}

function buildWindows(pairs, ssimValues, psnrValues, vmafValues, windowSeconds) {
  const size = Number(windowSeconds) || DEFAULT_WINDOW_S;
  const map = new Map();
  for (let i = 0; i < pairs.length; i++) {
    const start = Math.floor((pairs[i].refPts || 0) / size) * size;
    let entry = map.get(start);
    if (!entry) {
      entry = { start_s: start, end_s: start + size, frames: 0, ssim: [], psnr: [], vmaf: [] };
      map.set(start, entry);
    }
    entry.frames++;
    if (Number.isFinite(ssimValues[i])) entry.ssim.push(ssimValues[i]);
    if (Number.isFinite(psnrValues[i])) entry.psnr.push(psnrValues[i]);
    if (vmafValues && Number.isFinite(vmafValues[i])) entry.vmaf.push(vmafValues[i]);
  }
  const avg = (list) => (list.length ? Math.round((list.reduce((a, b) => a + b, 0) / list.length) * 10000) / 10000 : null);
  return [...map.values()]
    .sort((a, b) => a.start_s - b.start_s)
    .map((e) => ({
      start_s: e.start_s,
      end_s: e.end_s,
      frames: e.frames,
      ssim: avg(e.ssim),
      psnr: avg(e.psnr),
      vmaf: avg(e.vmaf),
    }));
}

module.exports = {
  computeVmaf,
  detectEvents,
  buildWindows,
  hasLibvmaf,
  selectExpression,
  summarize,
  parseEvents,
};
