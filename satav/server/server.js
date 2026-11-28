"use strict";
const http = require('http');
const fs = require('fs');
const path = require('path');
const os = require('os');
const { spawn, execSync } = require('child_process');
const { WebSocketServer } = require('ws');
const ffmpeg = require('fluent-ffmpeg');

const PORT = 8080;
let UDP_PORT = 5000;                // 媒体经 UDP 走链路的端口（docker 下以 topology.udp_port 为准）
const topology = require('./topology');
const linkAgent = require('./link-agent');
const faultAgent = require('./fault-agent');
const frr = require('./frr');
const topologyRuntime = require('./topology-runtime');
const { analyzeQoe } = require('./qoe');
const { analyzeRawPcap } = require('./raw-pcap');
const { analyzeQuality } = require('./quality');
const runStore = require('./run-store');
const report = require('./report');
const { createPcapHub } = require('./pcap-hub');
const metricsHub = require('./metrics-hub');
const PUBLIC_DIR = path.join(__dirname, '..', 'public');
const HLS_DIR = path.join(PUBLIC_DIR, 'hls');
const RECORDINGS_DIR = path.join(__dirname, 'recordings');
const PLAYLIST = path.join(HLS_DIR, 'playlist.m3u8');
const SEG_PATTERN = path.join(HLS_DIR, 'seg_%03d.ts');
let measurementConfig = {};
try {
  measurementConfig = JSON.parse(
    fs.readFileSync(path.join(__dirname, 'measurement.config.json'), 'utf8')
  );
} catch (e) {}
// 优先级：本次环境变量 > server/measurement.config.json > 默认 normal
const MEASURE_RAW = process.env.MEASURE_RAW != null
  ? process.env.MEASURE_RAW === '1'
  : measurementConfig.measureRaw === true;
// tee 让 UDP 与 ref 共用同一份编码；个别 FFmpeg 构建对 tee slave 选项支持不完整时可回退
const USE_TEE = process.env.DISABLE_TEE !== '1';

// 链路执行后端：netns（默认，原方案）或 docker（容器方案，需先 docker compose up -d）。
// docker 下 ffmpeg/tcpdump 用 docker exec 在容器内跑，录制/HLS 目录通过 volume 挂载进容器。
// docker 端点的容器名、地址、抓包点、注入点全部来自 topology，不再硬编码 10.0.0.x。
const LINK_BACKEND = process.env.LINK_BACKEND || 'netns';
let topologyError = null;
function topologySnapshot() {
  try {
    return topology.describe();
  } catch (e) {
    topologyError = e.message;
    return null;
  }
}
const TOPOLOGY_ENABLED = LINK_BACKEND === 'docker';
const TOPOLOGY_SNAPSHOT = TOPOLOGY_ENABLED ? topologySnapshot() : null;
if (TOPOLOGY_ENABLED && !TOPOLOGY_SNAPSHOT) {
  console.warn('[topology] 加载失败：' + topologyError);
}
const TOPO_DOC = TOPOLOGY_SNAPSHOT ? TOPOLOGY_SNAPSHOT.doc : null;
const SENDER_LINK = TOPO_DOC
  ? TOPO_DOC.nodes[TOPO_DOC.paths.a_to_b.from].container
  : (LINK_BACKEND === 'docker' ? 'satav-sender' : 'ns-sender');
const RECEIVER_LINK = TOPO_DOC
  ? TOPO_DOC.nodes[TOPO_DOC.paths.a_to_b.to].container
  : (LINK_BACKEND === 'docker' ? 'satav-receiver' : 'ns-receiver');
const RECEIVER_IP = TOPO_DOC ? topology.destinationIp('a_to_b') : '10.0.0.2';
if (TOPO_DOC && Number.isFinite(Number(TOPO_DOC.udp_port))) {
  UDP_PORT = Number(TOPO_DOC.udp_port);
}
const NETNS_RECEIVER_IFACE = 'veth1';
const CONT_RECORDINGS_DIR = '/sim/server/recordings'; // 容器内挂载路径，需与 docker-compose.yml 一致
const CONT_HLS_DIR = '/sim/public/hls';

// 宿主机路径 → 链路端内路径：netns 与宿主机共享 mount 命名空间无需转换，docker 需映射到容器内路径
function toContainerPath(p) {
  if (LINK_BACKEND !== 'docker') return p;
  if (p.startsWith(RECORDINGS_DIR)) return p.replace(RECORDINGS_DIR, CONT_RECORDINGS_DIR);
  if (p.startsWith(HLS_DIR)) return p.replace(HLS_DIR, CONT_HLS_DIR);
  return p;
}

// 在链路端点（netns 命名空间 / 容器）内执行命令；docker 下用 docker exec -i 保留 stdin 管道
function spawnInLink(target, args, opts) {
  const proc = LINK_BACKEND === 'docker'
    ? spawn('docker', ['exec', '-i', target, ...args], opts)
    : spawn('ip', ['netns', 'exec', target, ...args], opts);
  proc.linkTarget = target;
  return proc;
}

// 停掉链路端点内的进程：docker exec 不透传信号，需改用 docker exec pkill
function killLinkProcess(proc, signal) {
  if (LINK_BACKEND === 'docker' && proc.linkTarget && proc.killPattern) {
    const sig = signal === 'SIGINT' ? '-INT' : (signal === 'SIGKILL' ? '-9' : '-TERM');
    try { execSync(`docker exec ${proc.linkTarget} pkill ${sig} ${proc.killPattern}`); } catch (e) {}
    return;
  }
  try { proc.kill(signal); } catch (e) {}
}

// forwarder 解码浏览器上传的 fMP4 时，参数集(SPS/PPS)就位前的 slice 会触发一批
// 无害的 h264 解码噪音，集中列出用于过滤，避免刷屏；不属于这些的告警仍照常打印。
const H264_NOISE_MARKERS = [
  'decode_slice_header error',
  'non-existing PPS',
  'no frame!',
  'error while decoding MB',
  'concealing '
];
function isH264Noise(line) {
  return line.startsWith('[h264 @ ') && H264_NOISE_MARKERS.some((m) => line.includes(m));
}

const MIME = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.m3u8': 'application/vnd.apple.mpegurl',
  '.ts': 'video/mp2t',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.ico': 'image/x-icon'
};

fs.mkdirSync(HLS_DIR, { recursive: true });
fs.mkdirSync(RECORDINGS_DIR, { recursive: true });
runStore.ensureDirs();
function clearHlsDir() {
  try {
    for (const name of fs.readdirSync(HLS_DIR)) {
      if (name.endsWith('.m3u8') || name.endsWith('.ts')) {
        fs.rmSync(path.join(HLS_DIR, name), { force: true });
      }
    }
  } catch (e) {}
}
clearHlsDir(); // 启动时清掉上次残留



function checkFfmpeg() {
  return new Promise((resolve) => {
    const p = LINK_BACKEND === 'docker'
      ? spawn('docker', ['exec', SENDER_LINK, 'ffmpeg', '-version'], { stdio: 'ignore' })
      : spawn('ffmpeg', ['-version'], { stdio: 'ignore' });
    p.on('error', () => resolve(false));
    p.on('close', (code) => resolve(code === 0));
  });
}

// 等 FFmpeg 真正退出再分析文件，避免 muxer 还没 flush 就开始 ffprobe
function stopProcess(proc, opts) {
  const options = opts || {};
  return new Promise((resolve) => {
    if (!proc || proc.exitCode !== null || proc.signalCode !== null) {
      resolve();
      return;
    }
    let settled = false;
    let termTimer = null;
    let killTimer = null;
    const finish = () => {
      if (settled) return;
      settled = true;
      clearTimeout(termTimer);
      clearTimeout(killTimer);
      resolve();
    };
    proc.once('close', finish);
    if (options.endStdin && proc.stdin && !proc.stdin.destroyed) {
      try { proc.stdin.end(); } catch (e) {}
    }
    // 先给 FFmpeg 时间写完文件尾；超时再逐级终止
    termTimer = setTimeout(() => {
      killLinkProcess(proc, 'SIGTERM');
    }, 1500);
    killTimer = setTimeout(() => {
      killLinkProcess(proc, 'SIGKILL');
      finish();
    }, 4500);
  });
}

// 端到端抓包点：docker 后端从 topology 的 role=end-to-end 抓包点解析；
// netns 后端保持 veth1。接口名按 IP 反查，不依赖 ethN 顺序。
function captureEndpoint() {
  if (LINK_BACKEND === 'docker') {
    try {
      const name = topology.e2eCaptureName();
      const target = name ? topology.resolveCaptureIface(name) : null;
      if (target) return { container: target.container, iface: target.iface, name: target.name };
    } catch (e) {
      console.warn('[cap] 解析端到端抓包点失败：' + e.message);
    }
    return null;
  }
  return { container: RECEIVER_LINK, iface: NETNS_RECEIVER_IFACE, name: 'e2e' };
}

function startTcpdump(target, pcapFile, label) {
  console.log(`[cap] ${label}：${target.container}/${target.iface} -> ${pcapFile}`);
  const proc = spawnInLink(target.container, [
    'tcpdump', '-i', target.iface, '-n', '-s', '0', '-U',
    '-w', toContainerPath(pcapFile), `udp port ${UDP_PORT}`
  ]);
  proc.pcapFile = pcapFile;
  proc.captureName = target.name || label;
  proc.killPattern = 'tcpdump';
  proc.stderr.on('data', (d) => {
    const s = String(d).trim();
    if (s) console.log('[cap]', s);
  });
  proc.on('error', (err) => {
    console.warn('[cap] 启动失败：' + err.message);
  });
  return proc;
}

// 逐跳证据 pcap：只进 run 记录/报告，不并入 metrics v2，避免与端到端抓包双计。
function startHopCaptures() {
  if (LINK_BACKEND !== 'docker' || !TOPOLOGY_SNAPSHOT) return [];
  let captures = [];
  try {
    captures = topology.evidenceCaptures();
  } catch (e) {
    console.warn('[cap] 读取逐跳抓包点失败：' + e.message);
    return [];
  }
  const procs = [];
  for (const cap of captures) {
    let target = null;
    try { target = topology.resolveCaptureIface(cap.name); } catch (e) {}
    if (!target) {
      console.warn(`[cap] 逐跳抓包点 ${cap.name} 接口未解析，跳过`);
      continue;
    }
    const pcapFile = path.join(RECORDINGS_DIR, `${cap.name}_${Date.now()}.pcap`);
    const proc = startTcpdump(target, pcapFile, `逐跳证据 ${cap.name}`);
    if (proc) {
      proc.direction = cap.direction || 'a_to_b';
      procs.push(proc);
    }
  }
  return procs;
}

// normal 模式看 HLS 时，后台抓端到端 raw pcap，停止后再还原 raw TS
function startPcapCapture() {
  const target = captureEndpoint();
  if (!target) {
    console.warn('[cap] 无法解析端到端抓包点，本次不启动 pcap（实测指标将不可用）');
    return null;
  }
  const pcapFile = path.join(RECORDINGS_DIR, `raw_${Date.now()}.pcap`);
  const proc = startTcpdump(target, pcapFile, 'raw 端到端');
  proc.direction = 'a_to_b';
  proc.hopCaptures = startHopCaptures();

  let segments = [];
  if (TOPOLOGY_SNAPSHOT) {
    try {
      segments = topology.hopSegments('a_to_b') || [];
    } catch (e) {
      console.warn('[cap] 读取逐跳段映射失败：' + e.message);
    }
  }
  const captures = [
    { name: proc.captureName || 'e2e', file: pcapFile, direction: proc.direction },
    ...proc.hopCaptures
      .filter(Boolean)
      .map((p) => ({ name: p.captureName, file: p.pcapFile, direction: p.direction })),
  ];
  proc.hub = createPcapHub({
    captures,
    segments,
    port: UDP_PORT,
    e2eName: proc.captureName || 'e2e',
  });
  return proc;
}

// run 记录里的 pcap 索引：端到端 + 逐跳证据（数组）
function pcapRecordings(pcap) {
  return {
    pcap: pcap && pcap.pcapFile,
    hops: pcap && pcap.hopCaptures
      ? pcap.hopCaptures.filter(Boolean).map((p) => ({ name: p.captureName || null, file: p.pcapFile }))
      : [],
  };
}

// pcap 可能来自 pcap-hub（多抓包点）或旧的单文件 reader。
function pcapSampleOf(pcap) {
  if (!pcap) return null;
  if (pcap.hub) return pcap.hub.sample();
  if (pcap.metrics) return pcap.metrics.sample();
  return null;
}

function pcapSummaryOf(pcap) {
  if (!pcap) return null;
  if (pcap.hub) return pcap.hub.summary();
  if (pcap.metrics) return pcap.metrics.summary();
  return null;
}

function stopCapture(proc) {
  return new Promise((resolve) => {
    if (!proc || proc.exitCode !== null || proc.signalCode !== null) {
      resolve();
      return;
    }
    let settled = false;
    let killTimer = null;
    const finish = () => {
      if (settled) return;
      settled = true;
      clearTimeout(killTimer);
      resolve();
    };
    proc.once('close', finish);
    // tcpdump 需要 SIGINT 才会正常写完 pcap 文件尾（docker 下走 pkill -INT）
    killLinkProcess(proc, 'SIGINT');
    killTimer = setTimeout(() => {
      killLinkProcess(proc, 'SIGKILL');
      finish();
    }, 3000);
  });
}

// 转发 ffmpeg（跑在 ns-sender）：fMP4 从 stdin 收 → 转 mpegts → UDP 发出（经 veth 加损伤）
function startForwarder() {
  // 参考录像：同一份编码 tee 到 UDP（经 veth 损伤）和 ref 文件（未损伤参考版）
  const refFile = path.join(RECORDINGS_DIR, `ref_${Date.now()}.ts`);
  const contRefFile = toContainerPath(refFile);
  console.log('[server] 本次参考录像文件：' + refFile);
  if (!USE_TEE) {
    console.warn('[forwarder] DISABLE_TEE=1：ref 会重新编码，只能用于粗略对照');
  }
  const commonArgs = [
    '-hide_banner', '-loglevel', 'warning',
    '-analyzeduration', '10000000',
    '-probesize', '10000000',
    '-f', 'mp4', '-i', 'pipe:0',
    '-map', '0:v:0', '-map', '0:a:0?',
    '-c:v', 'libx264', '-preset', 'ultrafast', '-tune', 'zerolatency',
    '-profile:v', 'baseline',
    // 每个关键帧重复 SPS/PPS；all 进一步保证从 GOP 中间开始也有参数集
    '-x264-params', 'repeat-headers=1',
    '-bsf:v', 'dump_extra=freq=all',
    '-b:v', '1000k', '-maxrate', '1200k', '-bufsize', '600k',
    '-g', '10', '-keyint_min', '10', '-pix_fmt', 'yuv420p',
    '-r', '25', '-vsync', 'cfr',
    '-c:a', 'aac', '-b:a', '64k', '-ar', '48000', '-ac', '1',
    '-max_interleave_delta', '10000000',
    '-max_muxing_queue_size', '4096',
    '-vf', 'scale=854:480'
  ];
  const outputArgs = USE_TEE
    ? [
        '-f', 'tee',
        `[f=mpegts:use_fifo=1:mpegts_flags=resend_headers]udp://${RECEIVER_IP}:${UDP_PORT}?pkt_size=1316|[f=mpegts:use_fifo=1:mpegts_flags=resend_headers]${contRefFile}`
      ]
    : [
        // 回退路径：两个输出各自编码，仅用于 tee 不可用时的粗略对照
        '-mpegts_flags', '+resend_headers',
        '-f', 'mpegts', `udp://${RECEIVER_IP}:${UDP_PORT}?pkt_size=1316`,
        '-max_interleave_delta', '10000000',
        '-max_muxing_queue_size', '4096',
        '-vf', 'scale=854:480',
        '-mpegts_flags', '+resend_headers',
        '-f', 'mpegts', contRefFile
      ];
  const args = [...commonArgs, ...outputArgs];
  const proc = spawnInLink(SENDER_LINK, ['ffmpeg', ...args]);
  proc.outputFile = refFile;
  proc.killPattern = 'ffmpeg';
  proc.stderr.on('data', (d) => {
    const lines = String(d).split(/\r?\n/).map((l) => l.trim()).filter(Boolean);
    for (const l of lines) {
      if (!isH264Noise(l)) console.log('[forwarder]', l);
    }
  });
  proc.on('error', (err) => {
    console.error('[forwarder] 启动失败：' + (err.code === 'ENOENT'
      ? '未找到 FFmpeg，请先安装并加入 PATH'
      : err.message));
  });
  proc.on('close', (code) => console.log('[forwarder] 转发结束 code=' + code));
  proc.stdin.on('error', () => {});
  return proc;
}

// 接收 ffmpeg（跑在 ns-receiver）：mpegts 从 UDP 收 → 转 HLS
function startReceiver() {
  clearHlsDir();
  // 录像：receiver 双路输出，一路 HLS 供播放，一路完整 mpegts 落盘存档（损伤后的画面）
  const recFile = path.join(RECORDINGS_DIR, `rec_${Date.now()}.ts`);
  const contRecFile = toContainerPath(recFile);
  const contSegPattern = toContainerPath(SEG_PATTERN);
  const contPlaylist = toContainerPath(PLAYLIST);
  console.log('[server] 本次录像文件：' + recFile);
  if (MEASURE_RAW) {
    console.log('[receiver] 测量模式：只录 raw TS，不生成 HLS，不使用 discardcorrupt');
  }
  const outputArgs = MEASURE_RAW
    ? [
        // 测量时只写录像，避免 HLS muxer 反压把 socket 丢包混进网络丢包
        // -c copy 重封装时显式把 extradata 中的 SPS/PPS 插入每一帧
        '-bsf:v', 'dump_extra=freq=all',
        '-f', 'mpegts', contRecFile
      ]
    : [
        // list_size 加大 + delete_threshold 留余量，避免切分停顿时旧分片被删、hls.js 请求 404
        '-bsf:v', 'dump_extra=freq=all',
        '-f', 'hls', '-hls_time', '2', '-hls_list_size', '8', '-hls_delete_threshold', '12',
        '-hls_flags', 'delete_segments+append_list+independent_segments+program_date_time',
        '-hls_segment_filename', contSegPattern,
        contPlaylist,
        // 第二路输出：完整 mpegts 录像（-c copy 不重新编码）
        '-bsf:v', 'dump_extra=freq=all',
        '-f', 'mpegts', contRecFile
      ];
  const args = [
    '-hide_banner', '-loglevel', 'warning',
    // 测量模式去掉 discardcorrupt，否则 rec.ts 记录的是“解复用后剩下的帧”
    '-fflags', MEASURE_RAW ? '+genpts' : '+discardcorrupt+genpts',
    '-thread_queue_size', '4096',
    '-f', 'mpegts',
    // overrun_nonfatal：接收 FIFO 溢出不致命（否则 ffmpeg 直接退出，HLS 永久断更）
    // fifo_size 单位是 188 字节包：50000 约 9.4MB；timeout：10s 无数据才放弃
    '-i', `udp://0.0.0.0:${UDP_PORT}?fifo_size=50000&overrun_nonfatal=1&pkt_size=1316&timeout=10000000&buffer_size=8388608`,
    '-c', 'copy',
    '-avoid_negative_ts', 'make_zero',
    '-max_muxing_queue_size', '4096',
    ...outputArgs
  ];
  const proc = spawnInLink(RECEIVER_LINK, ['ffmpeg', ...args]);
  proc.outputFile = recFile;
  proc.killPattern = 'ffmpeg';
  proc.stderr.on('data', (d) => {
    const lines = String(d).split(/\r?\n/).map((l) => l.trim()).filter(Boolean);
    for (const l of lines) {
      if (!isH264Noise(l)) console.log('[receiver]', l);
    }
  });
  proc.on('error', (err) => {
    console.error('[receiver] 启动失败：' + (err.code === 'ENOENT'
      ? '未找到 FFmpeg，请先安装并加入 PATH'
      : err.message));
  });
  proc.on('close', (code) => console.log('[receiver] 接收结束 code=' + code));
  return proc;
}

function sendJson(res, code, payload) {
  const body = JSON.stringify(payload);
  res.writeHead(code, {
    'Content-Type': 'application/json; charset=utf-8',
    'Cache-Control': 'no-cache',
    'Content-Length': Buffer.byteLength(body)
  });
  res.end(body);
}

const server = http.createServer((req, res) => {
  const url = new URL(req.url, `http://localhost:${PORT}`);
  let pathname = decodeURIComponent(url.pathname);

  if (pathname === '/api/topology') {
    try {
      const doc = topology.describe();
      sendJson(res, 200, {
        id: doc.id,
        routing: doc.doc.routing || 'static',
        fault: topology.fault(),
        failover: doc.doc.failover || null,
      });
    } catch (e) {
      sendJson(res, 500, { error: 'topology_unavailable', message: e && e.message ? e.message : String(e) });
    }
    return;
  }

  if (pathname === '/api/runs') {
    const runs = runStore.listRuns(50).map((r) => ({
      runId: r.runId, startedAt: r.startedAt, endedAt: r.endedAt, status: r.status,
      scenario: r.scenario, sourceType: r.sourceType, linkBackend: r.linkBackend,
      qualityFile: r.qualityFile, reportFile: r.reportFile, summary: r.summary || null
    }));
    sendJson(res, 200, { runs });
    return;
  }
  const runMatch = /^\/api\/runs\/([^/]+)(?:\/(report))?$/.exec(pathname);
  if (runMatch) {
    const runId = runMatch[1];
    const run = runStore.getRun(runId);
    if (!run) { sendJson(res, 404, { error: 'run_not_found', runId }); return; }
    if (runMatch[2] === 'report') {
      let markdown = null;
      try { markdown = fs.readFileSync(runStore.reportFile(runId), 'utf8'); } catch (e) {}
      if (!markdown) markdown = report.writeReport(runId).markdown;
      res.writeHead(200, { 'Content-Type': 'text/markdown; charset=utf-8', 'Cache-Control': 'no-cache' });
      res.end(markdown);
      return;
    }
    sendJson(res, 200, {
      run,
      events: runStore.readEvents(runId),
      metrics: runStore.readMetrics(runId).slice(-600),
      quality: runStore.readQuality(runId)
    });
    return;
  }

  if (pathname === '/') pathname = '/index.html';
  const filePath = path.normalize(path.join(PUBLIC_DIR, pathname));
  if (!filePath.startsWith(PUBLIC_DIR)) {
    res.writeHead(403);
    res.end('Forbidden');
    return;
  }
  // FFmpeg 尚未写出 playlist 时返回空的直播列表，避免前端首次请求 404 中断
  if (pathname.endsWith('.m3u8') && !fs.existsSync(filePath)) {
    const body = '#EXTM3U\n#EXT-X-VERSION:3\n#EXT-X-TARGETDURATION:2\n#EXT-X-MEDIA-SEQUENCE:0\n';
    res.writeHead(200, { 'Content-Type': MIME['.m3u8'], 'Cache-Control': 'no-cache' });
    res.end(body);
    return;
  }
  fs.stat(filePath, (err, stats) => {
    if (err || !stats.isFile()) {
      res.writeHead(404);
      res.end('Not found');
      return;
    }
    res.writeHead(200, {
      'Content-Type': MIME[path.extname(filePath).toLowerCase()] || 'application/octet-stream',
      'Cache-Control': 'no-cache'
    });
    fs.createReadStream(filePath).pipe(res);
  });
});

/* ---------- WebSocket：noServer 模式，按路径手动路由 ---------- */
const publishWss = new WebSocketServer({ noServer: true });
const metricsWss = new WebSocketServer({ noServer: true });
const controlWss = new WebSocketServer({ noServer: true });
const metricsSubscribers = new Set();
let active = null; // 同一时刻只允许一个发布者，保证 HLS playlist 不被两个输入覆盖
let lastReportedTxKbps = 0; // 前端每秒上报的发送码率
let publishSeq = 0; // 发布者连接序号，用于跳过旧连接延迟清理
let stopping = false; // 上一条流还在收尾时，拒绝新发布者，避免新旧 FFmpeg 抢同一 UDP 端口
let currentRun = null; // 当前发布连接对应的运行记录
let currentPcap = null; // 当前运行的 pcap 指标读取器
let tcPrev = { a_to_b: null, b_to_a: null }; // tc 累计计数快照
let tcLastTotal = { a_to_b: null, b_to_a: null }; // 最近一次读到的 tc 累计值（空窗口复用）
let faultQueue = Promise.resolve(); // 串行化 fault down/up，避免证据采集与下一次动作重叠

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

async function waitFor(predicate, timeoutMs, intervalMs) {
  const start = Date.now();
  while (Date.now() - start <= timeoutMs) {
    try {
      if (predicate()) return { ok: true, ms: Date.now() - start };
    } catch (e) {}
    await sleep(intervalMs || 100);
  }
  return { ok: false, ms: Date.now() - start };
}

function nextHopOf(pathObj, index) {
  if (!pathObj || !Array.isArray(pathObj.hops)) return null;
  const next = pathObj.hops[index + 1];
  if (!next) return null;
  return topology.nodeAddress(next.node, next.ingress_link);
}

// 异步等待 OSPF Full，避免用 frr.waitForFull() 的 Atomics.wait 阻塞 Node 事件循环。
async function waitForOspfFull(timeoutMs) {
  const start = Date.now();
  let last = null;
  while (Date.now() - start <= timeoutMs) {
    last = frr.check({ timeout_ms: 2000 });
    if (last.ok) return { ok: true, elapsed_ms: Date.now() - start, items: last.items };
    await sleep(250);
  }
  return { ok: false, elapsed_ms: Date.now() - start, items: (last && last.items) || [] };
}

/* ---------- M4 故障事件：下发 + 量化 + 证据落盘 ---------- */
function sendControl(ws, payload) {
  try { ws.send(JSON.stringify(payload)); } catch (e) {}
}

function faultTargets() {
  const primary = topology.path("a_to_b");
  const alt = topology.alternatePath("a_to_b");
  return {
    primary,
    alt,
    primaryNext: primary ? nextHopOf(primary, 0) : null,
    altNext: alt ? nextHopOf(alt, 0) : null,
    r1: primary && primary.hops.length ? topology.nodeContainer(primary.hops[0].node) : null,
    destination: topology.destinationIp("a_to_b"),
  };
}

async function recordFaultDown(run, result, before) {
  const runId = run.runId;
  const faultId = result.fault_id || (topology.fault() || {}).id;
  const fault = topology.fault(faultId);
  const targets = faultTargets();
  const t0 = Date.now();
  const switchWait = targets.r1 && targets.altNext
    ? await waitFor(
        () => frr.routeVia(targets.r1, targets.destination) === targets.altNext,
        15000, 100)
    : { ok: false, ms: null };
  const pingWait = await waitFor(
    () => topologyRuntime.pingPath("a_to_b", { count: 1, wait: 1, interval: 0.2, timeoutMs: 3000 }).ok,
    15000, 200);
  let afterFault = null;
  try {
    afterFault = await report.collectPathEvidence(LINK_BACKEND, run.topology, { label: "after-fault" });
  } catch (e) {
    console.warn('[fault] 故障后证据采集失败：' + (e && e.message));
  }
  const event = {
    faultId,
    type: fault ? fault.type : null,
    node: fault ? fault.node : null,
    link: fault ? fault.link : null,
    startedAt: new Date().toISOString(),
    switchMs: switchWait.ok ? switchWait.ms : null,
    recoveryMs: pingWait.ok ? pingWait.ms : null,
    totalRecoveryMs: Date.now() - t0,
    ok: Boolean(switchWait.ok && pingWait.ok),
    before,
    afterFault,
  };
  const faults = Array.isArray(run.faults) ? run.faults.slice() : [];
  faults.push(event);
  run.faults = faults;
  runStore.updateRun(runId, { faults }, { noIndex: true });
  runStore.appendEvent(runId, {
    type: 'fault.measured',
    fault_id: faultId,
    ok: event.ok,
    switch_ms: event.switchMs,
    recovery_ms: event.recoveryMs,
    total_recovery_ms: event.totalRecoveryMs,
  });
  console.log(`[fault] ${faultId} down：switch=${event.switchMs}ms recovery=${event.recoveryMs}ms`);
}

async function recordFaultUp(run, result) {
  const runId = run.runId;
  const faultId = result.fault_id || (topology.fault() || {}).id;
  const targets = faultTargets();
  const t0 = Date.now();
  const restoreWait = targets.r1 && targets.primaryNext
    ? await waitFor(
        () => frr.routeVia(targets.r1, targets.destination) === targets.primaryNext,
        20000, 200)
    : { ok: false, ms: null };
  const full = await waitForOspfFull(20000);
  let afterRestore = null;
  try {
    afterRestore = await report.collectPathEvidence(LINK_BACKEND, run.topology, { label: "after-restore" });
  } catch (e) {
    console.warn('[fault] 恢复后证据采集失败：' + (e && e.message));
  }
  const patch = {
    restoreMs: restoreWait.ok ? restoreWait.ms : null,
    neighborsFullMs: full.ok ? full.elapsed_ms : null,
    afterRestore,
    restoreOk: Boolean(restoreWait.ok && full.ok),
    endedAt: new Date().toISOString(),
  };
  const faults = Array.isArray(run.faults) ? run.faults.slice() : [];
  let index = -1;
  for (let i = faults.length - 1; i >= 0; i--) {
    if (faults[i].faultId === faultId && faults[i].restoreMs === undefined) {
      index = i;
      break;
    }
  }
  if (index >= 0) {
    const prev = faults[index];
    faults[index] = Object.assign({}, prev, patch, {
      ok: prev.ok !== false && patch.restoreOk,
    });
  } else {
    faults.push(Object.assign({
      faultId,
      startedAt: new Date().toISOString(),
      ok: patch.restoreOk,
    }, patch));
  }
  run.faults = faults;
  runStore.updateRun(runId, { faults }, { noIndex: true });
  runStore.appendEvent(runId, {
    type: 'fault.restored',
    fault_id: faultId,
    ok: patch.restoreOk,
    restore_ms: patch.restoreMs,
    neighbors_full_ms: patch.neighborsFullMs,
  });
  console.log(`[fault] ${faultId} up：restore=${patch.restoreMs}ms full=${patch.neighborsFullMs}ms`);
}

async function handleFaultMessage(msg, ws) {
  const action = msg.action === "up" ? "up" : "down";
  const faultId = msg.fault_id || (topology.fault() || {}).id;
  const run = currentRun;
  if (action === "down") {
    let before = null;
    if (run) {
      try {
        before = await report.collectPathEvidence(LINK_BACKEND, run.topology, { label: "before-fault" });
      } catch (e) {
        console.warn('[fault] 故障前证据采集失败：' + (e && e.message));
      }
    }
    const agentResult = faultAgent.down(msg.fault_id);
    const result = Object.assign({}, agentResult, {
      type: "fault_applied",
      action,
      fault_id: faultId,
      fault_type: (agentResult.fault && agentResult.fault.type) || null,
    });
    sendControl(ws, result);
    if (run) {
      runStore.appendEvent(run.runId, {
        type: "fault.down",
        fault_id: faultId,
        ok: result.ok,
        error: result.error || null,
        appliedAt: new Date().toISOString(),
      });
      if (result.ok) {
        try {
          await recordFaultDown(run, result, before);
        } catch (e) {
          console.warn('[fault] 故障量化失败：' + (e && e.message));
        }
      }
    }
    return;
  }

  const agentResult = faultAgent.up(msg.fault_id);
  const result = Object.assign({}, agentResult, {
    type: "fault_applied",
    action,
    fault_id: faultId,
    fault_type: agentResult.type || (agentResult.fault && agentResult.fault.type) || null,
  });
  sendControl(ws, result);
  if (run) {
    runStore.appendEvent(run.runId, {
      type: "fault.up",
      fault_id: faultId,
      ok: result.ok,
      error: result.error || null,
      appliedAt: new Date().toISOString(),
    });
    if (result.ok) {
      try {
        await recordFaultUp(run, result);
      } catch (e) {
        console.warn('[fault] 回切量化失败：' + (e && e.message));
      }
    }
  }
}

server.on('upgrade', (req, socket, head) => {
  const pathname = new URL(req.url, `http://localhost:${PORT}`).pathname;
  if (pathname === '/stream/publish') {
    publishWss.handleUpgrade(req, socket, head, (ws) => publishWss.emit('connection', ws, req));
  } else if (pathname === '/stream/metrics') {
    metricsWss.handleUpgrade(req, socket, head, (ws) => metricsWss.emit('connection', ws, req));
  } else if (pathname === '/stream/control') {
    controlWss.handleUpgrade(req, socket, head, (ws) => controlWss.emit('connection', ws, req));
  } else {
    socket.destroy();
  }
});

publishWss.on('connection', (ws) => {
  // 上一个发布者可能仍在关闭中，只有 OPEN 才视为占用，避免立即重连被 1008 拒绝
  if (stopping || (active && active.readyState === 1)) {
    ws.close(1008, stopping ? 'previous run stopping' : 'publisher already connected');
    return;
  }
  active = ws;
  const mySeq = ++publishSeq;
  let receiver = null;
  let forwarder = null;
  let pcap = null;
  let pcapStartBlocked = false; // 抓包点解析失败后不再每个分片重试
  let pendingChunks = [];
  let forwarderStarting = false;
  let receiverRestarts = 0;
  let shuttingDown = false;
  let run = null;
  let runFinished = false;
  const runMeta = { sourceType: 'browser', scenario: null, encPolicy: null };
  const configSnapshot = () => { try { return linkAgent.getStatus(); } catch (e) { return {}; } };
  const ensureRun = (meta) => {
    if (run) return run;
    Object.assign(runMeta, meta || {});
    run = runStore.startRun({
      sourceType: runMeta.sourceType,
      scenario: runMeta.scenario,
      encPolicy: runMeta.encPolicy,
      linkBackend: LINK_BACKEND,
      config: configSnapshot(),
      topology: TOPOLOGY_SNAPSHOT
    });
    currentRun = run;
    tcPrev = { a_to_b: null, b_to_a: null };
    tcLastTotal = { a_to_b: null, b_to_a: null };
    console.log(`[run] 开始运行 ${run.runId}`);
    return run;
  };
  const finishRun = (opts) => {
    if (!run || runFinished) return null;
    runFinished = true;
    const o = opts || {};
    try {
      let env = null;
      try {
        env = report.collectEnvironment(LINK_BACKEND, run.topology);
      } catch (e) {
        console.warn('[run] 环境版本采集失败：' + (e && e.message));
      }
      if (env) runStore.updateRun(run.runId, { env }, { noIndex: true });
      const qualityFile = o.quality ? runStore.saveQuality(run.runId, o.quality) : null;
      const summary = {
        metricsSamples: runStore.readMetrics(run.runId).length,
        events: runStore.readEvents(run.runId).length,
        qualityOk: Boolean(o.quality && o.quality.ok),
        pcap: pcapSummaryOf(pcap)
      };
      runStore.finishRun(run.runId, {
        status: o.status || 'completed',
        configFinal: configSnapshot(),
        recordings: o.recordings || {},
        qualityFile,
        summary,
        notes: o.notes || null
      });
      const { file } = report.writeReport(run.runId);
      console.log(`[run] 运行结束 ${run.runId}，报告：${file}`);
      return file;
    } catch (e) {
      console.warn('[run] 收尾失败：' + (e && e.message));
      return null;
    } finally {
      if (currentRun === run) currentRun = null;
    }
  };

  const writeForwarderChunk = (chunk) => {
    if (!forwarder || !forwarder.stdin || !forwarder.stdin.writable) return;
    if (!forwarder.stdin.write(chunk) && !forwarder._bpWarned) {
      forwarder._bpWarned = true;
      console.warn('[forwarder] stdin 背压，缓冲增长');
      forwarder.stdin.once('drain', () => { forwarder._bpWarned = false; });
    }
  };

  const flushForwarderChunks = () => {
    if (!forwarder || !forwarder.stdin || !forwarder.stdin.writable) return;
    const chunks = pendingChunks;
    pendingChunks = [];
    for (const chunk of chunks) writeForwarderChunk(chunk);
  };

  ws.on('message', (data, isBinary) => {
    if (isBinary) {
      const buf = Buffer.isBuffer(data) ? data : Buffer.from(data);
      ensureRun();
      const spawnReceiver = () => {
        const proc = startReceiver();
        // receiver 因 UDP 溢出/超时异常退出时自动重启；ws 正常关闭时 readyState 非 OPEN，不会误重启
        proc.on('close', () => {
          if (!shuttingDown && ws.readyState === 1) {
            receiverRestarts++;
            console.log('[receiver] 异常退出，2 秒后自动重启');
            setTimeout(() => {
              if (!shuttingDown && ws.readyState === 1 && (!receiver || receiver.exitCode !== null)) {
                receiver = spawnReceiver();
              }
            }, 2000);
          }
        });
        return proc;
      };
      if (!MEASURE_RAW && !pcap && !pcapStartBlocked) {
        pcap = startPcapCapture();
        currentPcap = pcap;
        if (!pcap) pcapStartBlocked = true;
      }
      if (!receiver) receiver = spawnReceiver();
      if (!forwarder) {
        // 给 receiver 的 UDP socket 和 tcpdump 一点启动时间，
        // 首帧 SPS/PPS/IDR 不能被 receiver 启动前的空窗期丢掉。
        pendingChunks.push(buf);
        if (!forwarderStarting) {
          forwarderStarting = true;
          setTimeout(() => {
            if (shuttingDown) return;
            forwarder = startForwarder();
            forwarderStarting = false;
            flushForwarderChunks();
          }, 1200);
        }
      } else {
        writeForwarderChunk(buf);
      }
    } else {
      let msg;
      try { msg = JSON.parse(String(data)); } catch (e) { return; }
      if (!msg) return;
      if (msg.type === 'tx_rate') { lastReportedTxKbps = Number(msg.kbps) || 0; return; }
      if (msg.type === 'run_meta') {
        runMeta.sourceType = msg.sourceType || runMeta.sourceType;
        runMeta.scenario = msg.scenario !== undefined ? msg.scenario : runMeta.scenario;
        runMeta.encPolicy = msg.encPolicy !== undefined ? msg.encPolicy : runMeta.encPolicy;
        if (run) {
          runStore.updateRun(run.runId, {
            sourceType: runMeta.sourceType,
            scenario: runMeta.scenario,
            encPolicy: runMeta.encPolicy
          });
          runStore.appendEvent(run.runId, Object.assign({ type: 'run.meta' }, runMeta));
        }
        return;
      }
    }
  });

  ws.on('close', () => {
    if (active === ws) active = null;
    shuttingDown = true;
    stopping = true;

    (async () => {
      try {
        // 先让 forwarder 收到 stdin EOF，再等 muxer 把文件尾写完
        await Promise.all([
          stopProcess(forwarder, { endStdin: true }),
          stopProcess(receiver),
          stopCapture(pcap),
          ...((pcap && pcap.hopCaptures) || []).map((p) => stopCapture(p))
        ]);

        const refFile = forwarder && forwarder.outputFile;
        const recFile = receiver && receiver.outputFile;
        if (currentPcap === pcap) currentPcap = null;
        // 冲刷最后一个窗口，保证 totals 包含停止前的最后 1 s。
        if (pcap && pcap.hub) {
          try { pcap.hub.stop(); } catch (e) {}
        } else if (pcap && pcap.metrics) {
          try { pcap.metrics.stop(); } catch (e) {}
        }

        // 路由/traceroute/tc 快照在 run 结束时采集并落盘；报告只渲染，不在写报告时重跑命令。
        if (run) {
          let pathEvidence = null;
          try {
            pathEvidence = await report.collectPathEvidence(LINK_BACKEND, run.topology);
          } catch (e) {
            console.warn('[report] 路径证据采集失败：' + (e && e.message));
          }
          try {
            runStore.updateRun(run.runId, {
              pathEvidence,
              topology: run.topology || TOPOLOGY_SNAPSHOT
            }, { noIndex: true });
          } catch (e) {
            console.warn('[report] 路径证据落盘失败：' + (e && e.message));
          }
        }

        if (receiverRestarts > 0) {
          console.warn('[qoe] receiver 中途重启过，本次文件不完整，跳过帧丢失率分析');
          finishRun({
            status: 'degraded',
            recordings: Object.assign({ ref: refFile, rec: recFile }, pcapRecordings(pcap)),
            notes: 'receiver 中途重启，画质分析跳过'
          });
          return;
        }
        if (!refFile || !recFile) {
          finishRun({
            status: 'failed',
            recordings: pcapRecordings(pcap),
            notes: '缺少 ref/rec 录像'
          });
          return;
        }

        try {
          const r = await analyzeQoe(refFile, recFile, { measureRaw: MEASURE_RAW });
          if (r && r.ok) {
            let quality = r;
            if (!MEASURE_RAW && pcap && pcap.pcapFile) {
              try {
                const raw = await analyzeRawPcap(pcap.pcapFile, refFile, UDP_PORT);
                quality = {
                  ...r,
                  mode: 'mixed',
                  rawPcap: pcap.pcapFile,
                  rawTsFile: raw.rawTsFile,
                  rawRefPackets: raw.refPackets,
                  rawRecPackets: raw.recPackets,
                  auLossRate: raw.auLossRate,
                  rawLossRate: raw.auLossRate,
                  rawConsecutive: raw.consecutive,
                  // 前端主指标优先显示 pcap raw，但保留 normal 的 discard/decoded 字段
                  lossRate: raw.auLossRate
                };
              } catch (e) {
                console.warn('[qoe] raw pcap 分析失败：' + (e && e.message));
              }
            }

            // 画质指标优先使用 raw pcap/raw rec，避免 normal discard 后的 401 帧
            const qualityRec = quality.rawTsFile || recFile;
            try {
              const qualityResult = await analyzeQuality(refFile, qualityRec, { fps: r.fps });
              quality.quality = qualityResult;
              quality.timeline = qualityResult.timeline;
              quality.ssim = qualityResult.ssim || {
                ok: false,
                error: qualityResult.error || 'quality_analysis_failed'
              };
              quality.psnr = qualityResult.psnr || {
                ok: false,
                error: qualityResult.error || 'quality_analysis_failed'
              };
              quality.vmaf = qualityResult.vmaf || { ok: false, reason: 'not_run' };
              quality.freeze = qualityResult.freeze || { ok: false, reason: 'not_run' };
              quality.black = qualityResult.black || { ok: false, reason: 'not_run' };
              quality.audio = qualityResult.audio || { ok: false, reason: 'not_run' };
              quality.windows = qualityResult.windows || [];
              quality.qualitySource = quality.rawTsFile
                ? 'raw-pcap'
                : (MEASURE_RAW ? 'raw-rec' : 'normal-discard-rec');
              const warnings = [];
              if (qualityResult.warning) warnings.push(qualityResult.warning);
              if (!quality.rawTsFile && !MEASURE_RAW) warnings.push('normal_discard_rec');
              if (quality.vmaf && !quality.vmaf.ok) warnings.push(`vmaf:${quality.vmaf.reason}`);
              if (quality.recGtRef) warnings.push('rec_gt_ref');
              if (warnings.length) {
                quality.ssim.warning = warnings.join(',');
                quality.warning = warnings.join(',');
              }
            } catch (e) {
              quality.ssim = { ok: false, error: e.message || 'quality_analysis_failed' };
              console.warn('[qoe] SSIM 分析失败：' + quality.ssim.error);
            }

            try {
              const qualityFile = path.join(RECORDINGS_DIR, `quality_${Date.now()}.json`);
              fs.writeFileSync(qualityFile, JSON.stringify(quality, null, 2));
              quality.qualityFile = qualityFile;
            } catch (e) {
              console.warn('[qoe] quality JSON 写入失败：' + (e && e.message));
            }

            const primary = quality.mode === 'raw'
              ? quality.auLossRate
              : (quality.mode === 'mixed' ? quality.auLossRate : quality.discardRate);
            const primaryLabel = quality.mode === 'raw'
              ? 'raw 帧丢失率'
              : (quality.mode === 'mixed' ? 'raw(pcap) 帧丢失率' : 'discard 后帧减少率');
            const dec = r.decodedLossRate == null ? 'n/a' : (r.decodedLossRate * 100).toFixed(2) + '%';
            const ssimTxt = quality.ssim && quality.ssim.ok
              ? quality.ssim.mean.toFixed(4)
              : 'n/a';
            const psnrTxt = quality.psnr && quality.psnr.ok
              ? (quality.psnr.infiniteFrames === quality.psnr.frames
                ? 'inf'
                : quality.psnr.mean.toFixed(2) + 'dB')
              : 'n/a';
            const vmafTxt = quality.vmaf && quality.vmaf.ok
              ? quality.vmaf.mean.toFixed(2)
              : 'n/a';
            const freezeTxt = quality.freeze && quality.freeze.ok
              ? quality.freeze.total_ms + 'ms'
              : 'n/a';
            console.log(
              `[qoe] ${primaryLabel} ${(primary * 100).toFixed(2)}%，` +
              `discard 后帧减少率 ${((r.discardRate || 0) * 100).toFixed(2)}%，解码帧减少率 ${dec}，` +
              `SSIM ${ssimTxt}，PSNR ${psnrTxt}，VMAF ${vmafTxt}，冻结 ${freezeTxt}，` +
              `consecutive=${JSON.stringify(quality.consecutive)}（${r.refPackets} → ${r.recPackets}，raw ${quality.rawRecPackets || 'n/a'}）`
            );
            runStore.saveQuality(run.runId, quality);
            broadcastMetrics({ type: 'quality', runId: run.runId, ts: Math.floor(Date.now() / 1000), quality });
            finishRun({
              status: 'completed',
              recordings: Object.assign(
                { ref: refFile, rec: recFile, rawTs: quality.rawTsFile },
                pcapRecordings(pcap)
              ),
              quality
            });
          } else {
            console.warn('[qoe] 画面完整性分析失败：' + ((r && r.error) || 'unknown'));
            finishRun({
              status: 'completed',
              recordings: Object.assign({ ref: refFile, rec: recFile }, pcapRecordings(pcap)),
              notes: '画面完整性分析失败：' + ((r && r.error) || 'unknown')
            });
          }
        } catch (e) {
          console.warn('[qoe] 分析异常：' + (e && e.message));
          finishRun({
            status: 'failed',
            recordings: Object.assign({ ref: refFile, rec: recFile }, pcapRecordings(pcap)),
            notes: '分析异常：' + (e && e.message)
          });
        }
      } finally {
        stopping = false;
      }
    })().catch((e) => console.warn('[qoe] 收尾异常：' + (e && e.message)));

    setTimeout(() => {
      // 若 2 秒内已有新的发布者接管，跳过清理，避免误删新一次实验的 HLS
      if (mySeq === publishSeq) {
        clearHlsDir();
        console.log('[server] HLS 目录已清空');
      }
    }, 2000);
  });

  ws.on('error', () => {});
});

metricsWss.on('connection', (ws) => {
  metricsSubscribers.add(ws);
  ws.on('close', () => metricsSubscribers.delete(ws));
  ws.on('error', () => metricsSubscribers.delete(ws));
});

/* ---------- 控制端点：前端参数更新 / 事件触发 → link-agent ---------- */
controlWss.on('connection', (ws) => {
  ws.on('message', (data) => {
    let msg;
    try { msg = JSON.parse(String(data)); } catch (e) { return; }
    let result;
    if (msg.type === 'apply') {
      result = Object.assign({ type: 'applied', direction: msg.direction }, linkAgent.applyLink(msg.direction, msg.params));
    } else if (msg.type === 'outage') {
      result = Object.assign({ type: 'outage_applied', direction: msg.direction }, linkAgent.triggerOutage(msg.direction, msg.ms));
    } else if (msg.type === 'switch') {
      result = Object.assign({ type: 'switch_applied', direction: msg.direction }, linkAgent.triggerSwitch(msg.direction, msg.add_delay_ms, msg.outage_ms));
    } else if (msg.type === 'fault') {
      // M4：down 前先抓 baseline，再下发并量化；faultQueue 串行化 down/up。
      faultQueue = faultQueue
        .then(() => handleFaultMessage(msg, ws))
        .catch((e) => console.warn('[fault] 处理失败：' + (e && e.message)));
      return;
    } else if (msg.type === 'reset') {
      result = Object.assign({ type: 'reset_done' }, linkAgent.resetAll());
    } else {
      return;
    }
    try { ws.send(JSON.stringify(result)); } catch (e) {}
    if (currentRun) {
      runStore.appendEvent(currentRun.runId, {
        type: `link.${msg.type}`,
        direction: msg.direction || null,
        params: msg.params || null,
        ms: msg.ms || null,
        add_delay_ms: msg.add_delay_ms || null,
        outage_ms: msg.outage_ms || null,
        ok: result.ok,
        error: result.error || null,
        appliedAt: new Date().toISOString(),
        scheduledAt: msg.scheduledAt || null
      });
    }
  });
  ws.on('error', () => {});
});

/* ---------- 指标采集 ---------- */

// 从 playlist 取倒数第二个分片，最后一个可能仍在写入
function getLatestCompleteSegment() {
  try {
    const content = fs.readFileSync(PLAYLIST, 'utf8');
    const segs = [];
    const re = /seg_(\d+)\.ts/g;
    let m;
    while ((m = re.exec(content)) !== null) segs.push(m[0]);
    if (segs.length < 2) return null;
    return path.join(HLS_DIR, segs[segs.length - 2]);
  } catch (e) {
    return null;
  }
}

function parseFps(s) {
  if (!s) return 0;
  const parts = String(s).split('/');
  if (parts.length === 2 && Number(parts[1]) !== 0) return Math.round(Number(parts[0]) / Number(parts[1]));
  return Math.round(Number(s)) || 0;
}

// 用 ffprobe 读取分片码率和视频信息，任何异常都返回零值
function probeBitrate(segPath, cb) {
  const proc = spawn('ffprobe', ['-v', 'quiet', '-print_format', 'json', '-show_format', '-show_streams', segPath]);
  let out = '';
  proc.stdout.on('data', (d) => { out += d; });
  proc.stderr.on('data', () => {});
  proc.on('error', () => cb({ codec: '', width: 0, height: 0, fps: 0, bitrate_kbps: 0 }));
  proc.on('close', () => {
    const info = { codec: '', width: 0, height: 0, fps: 0, bitrate_kbps: 0 };
    try {
      const data = JSON.parse(out);
      const duration = Number(data.format && data.format.duration) || 0;
      if (duration >= 0.1) info.bitrate_kbps = Math.round((Number(data.format && data.format.bit_rate) || 0) / 1000);
      const v = (data.streams || []).find((s) => s.codec_type === 'video');
      if (v) {
        info.codec = v.codec_name || '';
        info.width = v.width || 0;
        info.height = v.height || 0;
        info.fps = parseFps(v.r_frame_rate);
      }
    } catch (e) {}
    cb(info);
  });
}

function broadcastMetrics(msg) {
  const payload = JSON.stringify(msg);
  for (const ws of metricsSubscribers) {
    if (ws.readyState === 1) ws.send(payload);
  }
}

let probing = false;
setInterval(() => {
  const emit = (info) => {
    // 从 link-agent 拿当前链路配置；实测值来自 pcap，tc 计数用于交叉校验。
    let status = { a_to_b: {}, b_to_a: {} };
    try { status = linkAgent.getStatus(); } catch (e) {}

    const pcapSample = pcapSampleOf(currentPcap);
    const pcapSummary = pcapSummaryOf(currentPcap);
    const hopSummary = pcapSummary && Array.isArray(pcapSummary.hops)
      ? pcapSummary.hops
      : [];
    const tc = { a_to_b: null, b_to_a: null };
    // 空窗口（媒体已停、最后几秒无 TS 包）不重新读 tc，但仍沿用最近一次累计值，
    // 保证最后一个带 hops 的 metrics 样本还能做注入 hop 的 tc 交叉校验。
    const tcTotal = { a_to_b: tcLastTotal.a_to_b, b_to_a: tcLastTotal.b_to_a };
    if (pcapSample && ((pcapSample.a_to_b && pcapSample.a_to_b.ts_packets) || (pcapSample.b_to_a && pcapSample.b_to_a.ts_packets))) {
      const abRaw = metricsHub.readTcCounters('a_to_b', LINK_BACKEND);
      tc.a_to_b = metricsHub.deltaCounters(abRaw, tcPrev.a_to_b);
      if (abRaw) {
        tcTotal.a_to_b = abRaw;
        tcPrev.a_to_b = abRaw;
        tcLastTotal.a_to_b = abRaw;
      }
      if (pcapSample.b_to_a && pcapSample.b_to_a.ts_packets) {
        const baRaw = metricsHub.readTcCounters('b_to_a', LINK_BACKEND);
        tc.b_to_a = metricsHub.deltaCounters(baRaw, tcPrev.b_to_a);
        if (baRaw) {
          tcTotal.b_to_a = baRaw;
          tcPrev.b_to_a = baRaw;
          tcLastTotal.b_to_a = baRaw;
        }
      }
    }

    const metricsOptions = {
      runId: currentRun ? currentRun.runId : null,
      config: status,
      pcap: pcapSample,
      pcapSummary,
      tc,
      tcTotal,
      hops: hopSummary,
      video: info,
      audio: { codec: 'aac', sample_rate: 48000, channels: 1, bitrate_kbps: 64 },
      tx_kbps: lastReportedTxKbps
    };
    const sample = hopSummary.length > 0
      ? metricsHub.buildMetricsV3(metricsOptions)
      : metricsHub.buildMetricsV2(metricsOptions);
    broadcastMetrics(sample);
    if (currentRun) runStore.appendMetric(currentRun.runId, sample);
  };

  const seg = getLatestCompleteSegment();
  if (!seg) {
    emit({ codec: '', width: 0, height: 0, fps: 0, bitrate_kbps: 0 });
    return;
  }
  if (probing) return;
  probing = true;
  probeBitrate(seg, (info) => {
    probing = false;
    emit(info);
  });
}, 1000);

checkFfmpeg().then((ok) => {
  if (!ok) {
    console.warn('[server] 警告：未检测到 FFmpeg。请安装 FFmpeg 并加入 PATH，否则无法转码。');
  }
  // 初始化链路仿真（校验节点/接口/转发/路由/连通性），失败不阻塞启动
  let initResult;
  try {
    initResult = linkAgent.init();
  } catch (e) {
    initResult = { ok: false, error: e && e.message ? e.message : String(e) };
  }
  if (!initResult.ok) console.warn('[server] 链路仿真初始化失败：' + (initResult.error || ''));
  if (TOPOLOGY_ENABLED) {
    if (TOPOLOGY_SNAPSHOT) {
      console.log(`[topology] ${TOPOLOGY_SNAPSHOT.id} (${TOPOLOGY_SNAPSHOT.file}) sha256=${TOPOLOGY_SNAPSHOT.sha256.slice(0, 12)}`);
    } else {
      console.warn('[topology] 未加载：请检查 TOPOLOGY 与 topology/ 目录');
    }
  }
  server.listen(PORT, () => {
    console.log(`[server] 已启动：http://localhost:${PORT}`);
    console.log(`[server] WebSocket 发布路径：ws://localhost:${PORT}/stream/publish`);
    console.log(`[server] HLS 输出目录：${HLS_DIR}`);
    console.log(`[server] 接收模式：${MEASURE_RAW ? 'MEASURE_RAW（只录 raw TS，无 HLS）' : 'HLS + rec'}`);
    console.log(`[server] 参考流：${USE_TEE ? 'tee（与 UDP 同一份编码）' : 'DISABLE_TEE（重新编码，仅粗略对照）'}`);
  });
});
