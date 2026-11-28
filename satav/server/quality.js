"use strict";

// PTS 对齐 + SSIM。
// 关键点：不直接对两个完整视频做顺序 SSIM，而是先按 PTS 找匹配帧，
// 再用 FFmpeg select 把两边都压成等长帧序列，避免丢帧后整体错位。

const fs = require('fs');
const os = require('os');
const path = require('path');
const { FFMPEG_BIN, FFPROBE_BIN, run } = require('./media-bin');
const { computeVmaf, detectEvents, buildWindows } = require('./quality-eval');

function parseFps(value) {
  if (!value) return null;
  const parts = String(value).split('/');
  const num = Number(parts[0]);
  const den = Number(parts[1] || 1);
  return num > 0 && den > 0 ? num / den : null;
}

async function probeStream(file) {
  const { stdout: out } = await run(FFPROBE_BIN, [
    '-v', 'error', '-select_streams', 'v:0',
    '-show_streams',
    '-show_entries', 'stream=width,height,pix_fmt,color_range,r_frame_rate',
    '-of', 'json', file
  ]);
  const data = JSON.parse(out);
  if (!data.streams || !data.streams.length) {
    throw new Error(`no video stream: ${file}`);
  }
  const s = data.streams[0];
  return {
    width: Number(s.width) || 0,
    height: Number(s.height) || 0,
    pixFmt: s.pix_fmt || '',
    colorRange: s.color_range || '',
    fps: parseFps(s.r_frame_rate)
  };
}

async function probeFrames(file, opts) {
  const fallbackFps = Number(opts && opts.fps) || 25;
  const { stdout: out } = await run(FFPROBE_BIN, [
    '-v', 'error', '-fflags', '+genpts',
    '-select_streams', 'v:0',
    '-show_packets',
    '-show_entries', 'packet=pts_time',
    '-of', 'json', file
  ]);
  let data;
  try {
    data = JSON.parse(out);
  } catch (e) {
    throw new Error(`ffprobe packet JSON parse failed: ${e.message}`);
  }
  const rawPts = [];
  for (const packet of (data.packets || [])) {
    const value = Number(packet.pts_time);
    if (Number.isFinite(value)) rawPts.push(value);
  }
  if (!rawPts.length) throw new Error(`no video packets: ${file}`);

  const unique = new Set(rawPts.map((v) => v.toFixed(6)));
  let pts = [];
  let duplicates = 0;
  let timelineSource = 'packet-pts';

  if (unique.size <= 1) {
    // 某些 TS 在 copy/remux 后所有 PTS 都是 0；此时没有可用时间轴，
    // 用稳定的 25fps 合成 PTS，保证仍能做帧数/SSIM 分析。
    pts = rawPts.map((_, i) => i / fallbackFps);
    timelineSource = 'synthetic-pts';
  } else {
    for (const value of rawPts) {
      if (pts.length && Math.abs(value - pts[pts.length - 1]) < 1e-6) {
        duplicates++;
        continue;
      }
      pts.push(value);
    }
  }
  if (!pts.length) throw new Error(`no decoded video frames: ${file}`);
  return { pts, duplicates, timelineSource, rawCount: rawPts.length };
}

function matchFrames(refPts, recPts, offset, tolerance) {
  const used = new Uint8Array(refPts.length);
  const pairs = [];
  let cursor = 0;

  for (let ri = 0; ri < recPts.length; ri++) {
    const target = recPts[ri] + offset;
    while (
      cursor + 1 < refPts.length &&
      Math.abs(refPts[cursor + 1] - target) <= Math.abs(refPts[cursor] - target)
    ) {
      cursor++;
    }

    let best = -1;
    let bestDistance = Infinity;
    for (let k = Math.max(0, cursor - 2); k <= Math.min(refPts.length - 1, cursor + 2); k++) {
      if (used[k]) continue;
      const d = Math.abs(refPts[k] - target);
      if (d < bestDistance) {
        best = k;
        bestDistance = d;
      }
    }

    if (best >= 0 && bestDistance <= tolerance) {
      used[best] = 1;
      pairs.push({
        refIndex: best,
        recIndex: ri,
        refPts: refPts[best],
        recPts: recPts[ri]
      });
    }
  }

  return {
    pairs,
    missingRefFrames: refPts.length - pairs.length,
    extraRecFrames: recPts.length - pairs.length,
    matchRate: refPts.length ? pairs.length / refPts.length : 0
  };
}

function estimateOffset(refPts, recPts, tolerance) {
  const refLimit = Math.min(120, refPts.length);
  const recLimit = Math.min(120, recPts.length);
  const buckets = new Map();

  for (let i = 0; i < refLimit; i++) {
    for (let j = 0; j < recLimit; j++) {
      const key = Math.round((refPts[i] - recPts[j]) * 100);
      buckets.set(key, (buckets.get(key) || 0) + 1);
    }
  }

  const candidates = Array.from(buckets.entries())
    .sort((a, b) => b[1] - a[1])
    .slice(0, 12)
    .map(([key]) => key / 100);

  for (const fallback of [refPts[0] - recPts[0], 0]) {
    if (!candidates.some((v) => Math.abs(v - fallback) < 1e-6)) candidates.push(fallback);
  }

  let bestOffset = candidates[0] || 0;
  let bestPairs = -1;
  let bestMatched = null;
  for (const base of candidates) {
    for (const delta of [-0.04, -0.02, 0, 0.02, 0.04]) {
      const offset = base + delta;
      const matched = matchFrames(refPts, recPts, offset, tolerance);
      if (matched.pairs.length > bestPairs) {
        bestPairs = matched.pairs.length;
        bestOffset = offset;
        bestMatched = matched;
      }
    }
  }

  // 用匹配上的 PTS 差的中位数消掉一个小容差偏移，避免 9.98/10.00 这种抖动。
  if (bestMatched && bestMatched.pairs.length) {
    const diffs = bestMatched.pairs
      .map((p) => p.refPts - p.recPts)
      .sort((a, b) => a - b);
    const mid = Math.floor(diffs.length / 2);
    const median = diffs.length % 2
      ? diffs[mid]
      : (diffs[mid - 1] + diffs[mid]) / 2;
    const refined = matchFrames(refPts, recPts, median, tolerance);
    if (refined.pairs.length >= bestPairs) bestOffset = median;
  }
  return bestOffset;
}

function selectExpression(indices) {
  // 不能拼成 eq(n,0)+eq(n,1)+... 的左深加法链：FFmpeg 8.1.2 在 101 项即
  // 报 "Cannot allocate memory"（表达式递归深度），长录像会完全拿不到 SSIM/PSNR。
  // 平衡括号把深度降到 O(log n)，实测 750 帧可正常出分。
  const terms = indices.map((i) => `eq(n\\,${i})`);
  const join = (list) => {
    if (list.length === 1) return list[0];
    const mid = Math.floor(list.length / 2);
    return `(${join(list.slice(0, mid))}+${join(list.slice(mid))})`;
  };
  return join(terms);
}

function percentile(values, p) {
  if (!values.length) return null;
  const sorted = values.slice().sort((a, b) => a - b);
  const idx = (sorted.length - 1) * p;
  const lo = Math.floor(idx);
  const hi = Math.ceil(idx);
  if (lo === hi) return sorted[lo];
  return sorted[lo] + (sorted[hi] - sorted[lo]) * (idx - lo);
}

function parseMetricValues(file, regex, opts) {
  const values = [];
  let special = 0;
  const raw = fs.readFileSync(file, 'utf8');
  for (const line of raw.split(/\r?\n/)) {
    const m = regex.exec(line);
    if (!m) continue;
    if (m[1] === 'inf') {
      // PSNR 完全相同时是 inf；为了能求平均，数值上按 100dB 计入，
      // 同时单独记录 infiniteFrames，前端可以显示为 ∞。
      values.push(100);
      special++;
      continue;
    }
    const value = Number(m[1]);
    if (Number.isFinite(value)) values.push(value);
  }
  if (!values.length) throw new Error(`${opts.label} produced no per-frame values`);
  return { values, special };
}

async function runMetricsChunk(refPath, recPath, pairs, refStream, fps, tmpDir, index) {
  const width = refStream.width || 854;
  const height = refStream.height || 480;
  const range = refStream.colorRange === 'pc' ? 'full' : 'limited';
  const frameRate = Number(fps) || 25;
  const refExpr = selectExpression(pairs.map((p) => p.refIndex));
  const recExpr = selectExpression(pairs.map((p) => p.recIndex));
  const normalize = `scale=${width}:${height}:flags=bicubic:out_range=${range},format=yuv420p`;
  const statsName = `ssim_stats_${index}.log`;
  const psnrName = `psnr_stats_${index}.log`;
  const filter = [
    `[0:v]${normalize},select=${refExpr},setpts=N/(${frameRate}*TB)[a]`,
    `[1:v]${normalize},select=${recExpr},setpts=N/(${frameRate}*TB)[b]`,
    `[a]split=2[a1][a2]`,
    `[b]split=2[b1][b2]`,
    `[a1][b1]ssim=stats_file=${statsName}[sout]`,
    `[a2][b2]psnr=stats_file=${psnrName}[pout]`
  ].join(';');
  // spawn 的 cwd 已切到 tmpDir，输入文件必须用绝对路径，否则 ffmpeg 会相对 tmpDir 找录像。
  // 用 -filter_complex 内联而不是 -filter_complex_script：静态 libvmaf 构建（FFmpeg 8.1+）
  // 已移除 -filter_complex_script，内联写法在系统 FFmpeg 与静态构建上都可用。
  const refAbs = path.resolve(refPath);
  const recAbs = path.resolve(recPath);
  await run(FFMPEG_BIN, [
    '-hide_banner', '-loglevel', 'error',
    '-i', refAbs,
    '-i', recAbs,
    '-filter_complex', filter,
    '-map', '[sout]',
    '-map', '[pout]',
    '-f', 'null', '-'
  ], { cwd: tmpDir });

  const ssim = parseMetricValues(
    path.join(tmpDir, statsName),
    /All:([0-9.]+)/,
    { label: 'SSIM' }
  );
  const psnr = parseMetricValues(
    path.join(tmpDir, psnrName),
    /psnr_avg:([^\s]+)/,
    { label: 'PSNR' }
  );
  if (ssim.values.length !== pairs.length || psnr.values.length !== pairs.length) {
    throw new Error(
      `metric frame count mismatch: expected ${pairs.length}, ` +
      `SSIM=${ssim.values.length}, PSNR=${psnr.values.length}`
    );
  }
  return {
    ssim: ssim.values,
    psnr: psnr.values,
    psnrInfinite: psnr.special
  };
}

async function computeMetrics(refPath, recPath, pairs, refStream, fps) {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'satav-ssim-'));

  try {
    const ssimValues = [];
    const psnrValues = [];
    let psnrInfinite = 0;
    // 大 select 表达式可能触发 FFmpeg 表达式长度限制；每 500 对分块，
    // 结果按帧数合并，保持与单次 select 相同的口径。
    const chunkSize = 500;
    for (let start = 0, index = 0; start < pairs.length; start += chunkSize, index++) {
      const chunk = pairs.slice(start, start + chunkSize);
      const metrics = await runMetricsChunk(
        refPath, recPath, chunk, refStream, fps, tmpDir, index
      );
      ssimValues.push(...metrics.ssim);
      psnrValues.push(...metrics.psnr);
      psnrInfinite += metrics.psnrInfinite;
    }

    const ssimMean = ssimValues.reduce((a, b) => a + b, 0) / ssimValues.length;
    const psnrMean = psnrValues.reduce((a, b) => a + b, 0) / psnrValues.length;
    return {
      ssimValues,
      psnrValues,
      ssim: {
        ok: true,
        source: path.basename(recPath),
        frames: ssimValues.length,
        mean: ssimMean,
        min: Math.min(...ssimValues),
        p10: percentile(ssimValues, 0.10),
        p50: percentile(ssimValues, 0.50),
        p90: percentile(ssimValues, 0.90)
      },
      psnr: {
        ok: true,
        source: path.basename(recPath),
        frames: psnrValues.length,
        infiniteFrames: psnrInfinite,
        mean: psnrMean,
        min: Math.min(...psnrValues),
        p10: percentile(psnrValues, 0.10),
        p50: percentile(psnrValues, 0.50),
        p90: percentile(psnrValues, 0.90)
      }
    };
  } finally {
    try { fs.rmSync(tmpDir, { recursive: true, force: true }); } catch (e) {}
  }
}

async function analyzeQuality(refPath, recPath, opts) {
  const options = opts || {};
  const result = {
    version: 2,
    ok: false,
    refPath,
    recPath,
    source: path.basename(recPath || ''),
    ref: null,
    rec: null,
    timeline: null,
    ssim: null,
    psnr: null,
    vmaf: null,
    freeze: null,
    black: null,
    audio: null,
    windows: null,
    error: null,
    warning: null
  };

  try {
    const [refStream, recStream] = await Promise.all([
      probeStream(refPath),
      probeStream(recPath)
    ]);
    const fps = options.fps || refStream.fps || recStream.fps || 25;
    const [refFrames, recFrames] = await Promise.all([
      probeFrames(refPath, { fps }),
      probeFrames(recPath, { fps })
    ]);
    const tolerance = options.tolerance || (0.5 / fps);
    const offset = estimateOffset(refFrames.pts, recFrames.pts, tolerance);
    const matched = matchFrames(refFrames.pts, recFrames.pts, offset, tolerance);

    result.ref = {
      frames: refFrames.pts.length,
      duplicates: refFrames.duplicates,
      width: refStream.width,
      height: refStream.height,
      pixFmt: refStream.pixFmt,
      colorRange: refStream.colorRange,
      fps,
      timelineSource: refFrames.timelineSource
    };
    result.rec = {
      frames: recFrames.pts.length,
      duplicates: recFrames.duplicates,
      width: recStream.width,
      height: recStream.height,
      pixFmt: recStream.pixFmt,
      colorRange: recStream.colorRange,
      timelineSource: recFrames.timelineSource
    };
    result.timeline = {
      windowSeconds: 2,
      offsetSeconds: offset,
      toleranceSeconds: tolerance,
      matchedFrames: matched.pairs.length,
      missingRefFrames: matched.missingRefFrames,
      extraRecFrames: matched.extraRecFrames,
      matchRate: matched.matchRate,
      commonStart: Math.max(refFrames.pts[0], recFrames.pts[0] + offset),
      commonEnd: Math.min(
        refFrames.pts[refFrames.pts.length - 1],
        recFrames.pts[recFrames.pts.length - 1] + offset
      )
    };

    if (matched.pairs.length < 10 || matched.matchRate < 0.2) {
      result.error = 'match_rate_too_low';
      return result;
    }
    const warnings = [];
    if (refFrames.timelineSource === 'synthetic-pts' || recFrames.timelineSource === 'synthetic-pts') {
      warnings.push('synthetic_pts');
    }
    if (matched.matchRate < 0.9) warnings.push('low_match_rate');

    const metrics = await computeMetrics(
      refPath, recPath, matched.pairs, refStream, fps
    );
    result.ssim = metrics.ssim;
    result.psnr = metrics.psnr;

    const [vmaf, events] = await Promise.all([
      computeVmaf(refPath, recPath, matched.pairs, refStream, fps),
      detectEvents(recPath),
    ]);
    result.vmaf = vmaf.summary;
    result.freeze = events.freeze;
    result.black = events.black;
    result.audio = events.audio;
    result.windows = buildWindows(
      matched.pairs,
      metrics.ssimValues,
      metrics.psnrValues,
      vmaf.values,
      2
    );
    if (result.vmaf && !result.vmaf.ok) warnings.push(`vmaf:${result.vmaf.reason}`);
    result.warning = warnings.length ? warnings.join(',') : null;
    result.ok = result.ssim.ok === true && result.psnr.ok === true;
    return result;
  } catch (e) {
    result.error = e.message || 'quality_analysis_failed';
    return result;
  }
}

if (require.main === module) {
  const ref = process.argv[2];
  const rec = process.argv[3];
  if (!ref || !rec) {
    console.error('usage: node server/quality.js <ref.ts> <rec.ts>');
    process.exit(2);
  }
  analyzeQuality(ref, rec)
    .then((r) => {
      console.log(JSON.stringify(r, null, 2));
      process.exit(r.ok ? 0 : 1);
    })
    .catch((e) => {
      console.error(e.message);
      process.exit(1);
    });
}

module.exports = { analyzeQuality, probeFrames, probeStream, matchFrames, estimateOffset };
