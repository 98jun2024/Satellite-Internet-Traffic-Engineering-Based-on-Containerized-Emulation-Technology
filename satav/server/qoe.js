"use strict";
// 画面完整性分析：ref 与 rec 应来自同一份编码（server.js 用 tee 保证）。
// 同时统计：
//   auLossRate     ：解复用后缺少的 access unit 比例
//   decodedLossRate：解码后缺少的帧比例（反映 GOP/参考链损失）
//   consecutive    ：rec 的 PTS 间隙分布

const { spawn } = require('child_process');
const fs = require('fs');

function probe(file, args) {
  return new Promise((resolve) => {
    const proc = spawn('ffprobe', ['-v', 'error', ...args, file]);
    let out = '';
    proc.stdout.on('data', (d) => { out += d; });
    proc.stderr.on('data', () => {});
    proc.on('error', () => resolve(null));
    proc.on('close', () => resolve(String(out).trim()));
  });
}

function probeCount(file, kind) {
  const isFrames = kind === 'frames';
  const countArg = isFrames ? '-count_frames' : '-count_packets';
  const entry = isFrames
    ? 'stream=nb_read_frames'
    : 'stream=nb_read_packets';
  return probe(file, [
    countArg,
    '-select_streams', 'v:0',
    '-show_entries', entry,
    '-of', 'default=nokey=1:noprint_wrappers=1'
  ]).then((out) => {
    const n = parseInt(out, 10);
    return Number.isFinite(n) ? n : null;
  });
}

// 兼容旧调用
function countFrames(file) {
  return probeCount(file, 'packets');
}

async function probeFps(file) {
  const out = await probe(file, [
    '-select_streams', 'v:0',
    '-show_entries', 'stream=avg_frame_rate',
    '-of', 'default=nokey=1:noprint_wrappers=1'
  ]);
  if (!out) return null;
  const m = /^(\d+)\/(\d+)$/.exec(out.split(/\s+/)[0]);
  if (!m) return null;
  const num = Number(m[1]);
  const den = Number(m[2]);
  return den > 0 && num > 0 ? num / den : null;
}

// 扫 rec 的 PTS 序列：正常间隔为 1/fps 秒，间隔变大处即丢帧
async function consecutiveLoss(file, fps) {
  const out = await probe(file, [
    '-select_streams', 'v:0',
    '-show_entries', 'packet=pts_time',
    '-of', 'csv=p=0'
  ]);
  if (!out) return null;
  const pts = out
    .split(/\r?\n/)
    .map((s) => Number(s.trim()))
    .filter(Number.isFinite)
    .sort((a, b) => a - b);
  if (pts.length < 2) return null;

  const frameSec = 1 / fps;
  let maxRun = 0;
  let runs = 0;
  let totalLost = 0;
  for (let i = 1; i < pts.length; i++) {
    const gap = pts[i] - pts[i - 1];
    const lost = Math.max(0, Math.round(gap / frameSec) - 1);
    if (lost > 0) {
      totalLost += lost;
      runs++;
      if (lost > maxRun) maxRun = lost;
    }
  }
  return { totalLost, runs, maxRun };
}

async function analyzeQoe(refPath, recPath, opts) {
  const measureRaw = !!(opts && opts.measureRaw);
  const result = {
    ok: false,
    mode: measureRaw ? 'raw' : 'discard',
    refPath,
    recPath,
    refPackets: null,
    recPackets: null,
    recDecodedFrames: null,
    refFrames: null,
    recFrames: null,
    lostPackets: null,
    discardRate: null,
    remainingRate: null,
    auLossRate: null,
    lossRate: null,
    lostDecodedFrames: null,
    decodedLossRate: null,
    consecutive: null,
    recGtRef: false,
    fps: null,
    error: null
  };

  if (!refPath || !recPath || !fs.existsSync(refPath) || !fs.existsSync(recPath)) {
    result.error = 'missing_files';
    return result;
  }

  const fps = (opts && opts.fps) || (await probeFps(refPath)) || 25;
  result.fps = fps;

  const [refPackets, recPackets, recDecodedFrames] = await Promise.all([
    probeCount(refPath, 'packets'),
    probeCount(recPath, 'packets'),
    probeCount(recPath, 'frames')
  ]);

  if (refPackets == null || recPackets == null) {
    result.error = 'probe_failed';
    return result;
  }
  if (refPackets < 1) {
    result.error = 'no_ref_frames';
    return result;
  }

  result.refPackets = refPackets;
  result.recPackets = recPackets;
  result.recDecodedFrames = recDecodedFrames;
  // 兼容前端旧字段：这里表示“进入解码前的 AU 丢失”
  result.refFrames = refPackets;
  result.recFrames = recPackets;

  result.lostPackets = Math.max(0, refPackets - recPackets);
  result.discardRate = result.lostPackets / refPackets;
  result.remainingRate = recPackets / refPackets;
  // TS 包计数可能把参数集/SEI 算进来，出现 rec > ref 时不能当“剩余率 >100%”展示。
  result.recGtRef = recPackets > refPackets;
  if (measureRaw) {
    // 只有 raw 模式没有 discardcorrupt，AU 减少才接近网络/容器层丢失
    result.auLossRate = result.lostPackets / refPackets;
    result.lossRate = result.auLossRate;
  } else {
    // normal 模式的 rec 已经丢掉损坏 PES，这个比例只能叫 discard 后减少率
    result.auLossRate = null;
    result.lossRate = result.discardRate;
  }

  if (recDecodedFrames != null) {
    result.lostDecodedFrames = Math.max(0, refPackets - recDecodedFrames);
    result.decodedLossRate = result.lostDecodedFrames / refPackets;
  }

  result.consecutive = await consecutiveLoss(recPath, fps);
  result.ok = true;
  return result;
}

module.exports = {
  analyzeQoe,
  countFrames,
  probeCount,
  probeFps,
  consecutiveLoss
};
