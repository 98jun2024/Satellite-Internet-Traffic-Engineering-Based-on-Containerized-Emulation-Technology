#!/usr/bin/env node
"use strict";
// M1 端到端实验脚本：启动容器后端 server -> 推送一段 fMP4 -> 等待 run 完成 ->
// 校验报告里出现拓扑/路径表/traceroute/逐跳 pcap/tc 交叉校验。
//
// 用法：
//   node experiments/m1-single-router/scripts/e2e.js                       # 自动生成 20s 测试 fMP4
//   node experiments/m1-single-router/scripts/e2e.js --file /tmp/test.mp4  # 使用已有 fragmented MP4
//   node experiments/m1-single-router/scripts/e2e.js --reuse-server        # 复用已在 8080 运行的后端（需同为 docker 后端）
//   node experiments/m1-single-router/scripts/e2e.js --keep-server         # 结束后保留 server 进程
//
// 前置：docker compose up -d；本机 node >= 18。媒体链路的 ffmpeg 在容器内，宿主机没有 ffmpeg 也能生成测试文件。

const fs = require("fs");
const http = require("http");
const path = require("path");
const { spawn, spawnSync } = require("child_process");

// scripts/ -> m1-single-router -> experiments -> 仓库根目录
const ROOT = path.join(__dirname, "..", "..", "..");
const PORT = 8080;
const BASE = `http://127.0.0.1:${PORT}`;
const TOPOLOGY = process.env.TOPOLOGY || "chain-1";
process.env.TOPOLOGY = TOPOLOGY;
const topology = require("../../../server/topology");
// 20s 而不是 12s：1% 随机丢包下，约 2000 个 UDP 包的交叉校验波动可达 0.2pp；
// 样本翻倍后 delta 更稳定，避免验收偶发 suspect。
const MEDIA_SECONDS = 20;
const TEST_FILE = path.join(ROOT, "server", "recordings", `m1_test_frag_${MEDIA_SECONDS}s.mp4`);

const args = process.argv.slice(2);
function argValue(name) {
  const index = args.indexOf(name);
  return index >= 0 ? args[index + 1] : null;
}
const explicitFile = argValue("--file");
const reuseServer = args.includes("--reuse-server");
const keepServer = args.includes("--keep-server");

const results = [];
function check(name, ok, detail) {
  results.push({ name, ok: Boolean(ok), detail: detail || "" });
  console.log(`${ok ? "[PASS]" : "[FAIL]"} ${name}${detail ? `：${detail}` : ""}`);
}

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

// 直接调用 link-ctl 清空 r1 上的 tc；不依赖 server 进程，避免上一轮 qdisc 残留。
function resetLink() {
  return spawnSync(process.execPath, ["scripts/link-ctl.js", "reset"], {
    cwd: ROOT,
    stdio: "ignore",
    env: Object.assign({}, process.env, { LINK_BACKEND: "docker", TOPOLOGY }),
  });
}

function request(urlPath, timeoutMs) {
  return new Promise((resolve) => {
    const req = http.get(`${BASE}${urlPath}`, { timeout: timeoutMs || 5000 }, (res) => {
      let body = "";
      res.setEncoding("utf8");
      res.on("data", (chunk) => { body += chunk; });
      res.on("end", () => {
        let json = null;
        try { json = JSON.parse(body); } catch (e) {}
        resolve({ ok: res.statusCode >= 200 && res.statusCode < 300, status: res.statusCode, body, json });
      });
    });
    req.on("timeout", () => { req.destroy(new Error("timeout")); });
    req.on("error", () => resolve({ ok: false, status: 0, body: "", json: null }));
  });
}

async function waitForServer(timeoutMs) {
  const deadline = Date.now() + (timeoutMs || 20000);
  while (Date.now() < deadline) {
    const r = await request("/api/runs", 1000);
    if (r.ok) return true;
    await sleep(500);
  }
  return false;
}

function generateMedia() {
  fs.mkdirSync(path.dirname(TEST_FILE), { recursive: true });
  if (fs.existsSync(TEST_FILE)) return TEST_FILE;
  const ffArgs = [
    "-y", "-hide_banner", "-loglevel", "error",
    "-f", "lavfi", "-i", "testsrc2=size=640x360:rate=25",
    "-f", "lavfi", "-i", "sine=frequency=1000:sample_rate=48000",
    "-t", String(MEDIA_SECONDS),
    "-c:v", "libx264", "-preset", "ultrafast", "-tune", "zerolatency",
    "-pix_fmt", "yuv420p", "-g", "25",
    "-c:a", "aac", "-b:a", "64k",
    "-movflags", "+frag_keyframe+empty_moov",
    "-f", "mp4", TEST_FILE,
  ];
  console.log("[e2e] 生成测试 fMP4：" + TEST_FILE);
  const host = spawnSync("ffmpeg", ffArgs, { stdio: "inherit" });
  if (host.status === 0 && fs.existsSync(TEST_FILE)) return TEST_FILE;
  console.log("[e2e] 宿主机 ffmpeg 不可用，改用 satav-sender 容器生成");
  const containerPath = "/sim/server/recordings/" + path.basename(TEST_FILE);
  const containerArgs = ffArgs.map((a) => (a === TEST_FILE ? containerPath : a));
  const docker = spawnSync("docker", ["exec", "satav-sender", "ffmpeg", ...containerArgs], { stdio: "inherit" });
  if (docker.status !== 0 || !fs.existsSync(TEST_FILE)) {
    throw new Error("生成测试 fMP4 失败（宿主机与容器内 ffmpeg 都不可用）");
  }
  return TEST_FILE;
}

let serverToStop = null;

function startServer(logFile) {
  const fd = fs.openSync(logFile, "a");
  const child = spawn(process.execPath, ["server.js"], {
    cwd: path.join(ROOT, "server"),
    env: Object.assign({}, process.env, {
      LINK_BACKEND: "docker",
      TOPOLOGY,
      MEASURE_RAW: "0",
    }),
    stdio: ["ignore", fd, fd],
  });
  child.on("exit", () => {
    try { fs.closeSync(fd); } catch (e) {}
  });
  serverToStop = child;
  return child;
}

function runE2eClient(file) {
  return new Promise((resolve) => {
    const child = spawn(process.execPath, ["tests/container-e2e.js", file], {
      cwd: ROOT,
      stdio: "inherit",
      env: Object.assign({}, process.env, { APPLY_DELAY_MS: "500" }),
    });
    child.on("exit", (code) => resolve(code === null ? -1 : code));
  });
}

async function waitForFinishedRun(knownRunIds, timeoutMs) {
  const deadline = Date.now() + (timeoutMs || 150000);
  let runId = null;
  while (Date.now() < deadline) {
    const list = await request("/api/runs", 3000);
    if (list.ok && list.json && Array.isArray(list.json.runs)) {
      const candidate = list.json.runs.find((r) => !knownRunIds.has(r.runId));
      if (candidate) runId = candidate.runId;
      if (runId) {
        const detail = await request(`/api/runs/${runId}`, 5000);
        const run = detail.json && detail.json.run;
        if (run && run.status && run.status !== "running") return run;
      }
    }
    await sleep(1000);
  }
  return runId ? { runId, status: "timeout" } : null;
}

async function main() {
  console.log("== SAT-AV M1 端到端实验 ==");
  // 先清 tc，再做 topology 的 ping/traceroute 预检，避免上一轮 qdisc 混进基线。
  const resetBefore = resetLink();
  check("tc 初始清空", resetBefore.status === 0, "scripts/link-ctl.js reset");

  const apply = spawnSync(process.execPath, ["scripts/topology-apply.js"], {
    cwd: ROOT,
    stdio: "inherit",
    env: Object.assign({}, process.env, { TOPOLOGY }),
  });
  check("topology 就绪", apply.status === 0, "scripts/topology-apply.js");
  if (apply.status !== 0) return;

  const existing = await request("/api/runs", 1500);
  if (existing.ok && !reuseServer) {
    check("8080 端口可用", false, "已有后端在运行；先停掉或加 --reuse-server");
    return;
  }
  if (existing.ok && reuseServer) {
    console.log("[e2e] 复用已运行的 8080 后端");
  }

  let logFile = null;
  const startedAtMs = Date.now();
  if (!existing.ok) {
    logFile = path.join(ROOT, "server", "recordings", `m1-e2e-server-${startedAtMs}.log`);
    console.log("[e2e] 启动后端，日志：" + logFile);
    startServer(logFile);
    const ready = await waitForServer(30000);
    check("后端启动", ready, ready ? BASE : "30s 内未监听 8080");
    if (!ready) return;
  }

  const file = explicitFile ? path.resolve(explicitFile) : generateMedia();
  check("测试媒体存在", fs.existsSync(file), file);
  if (!fs.existsSync(file)) return;

  const before = await request("/api/runs", 3000);
  const knownRunIds = new Set(
    ((before.json && before.json.runs) || []).map((r) => r.runId)
  );

  console.log(`[e2e] 推送媒体（约 ${MEDIA_SECONDS}s）+ 500ms 后下发 50ms/2Mbps/1% 损伤`);
  const clientCode = await runE2eClient(file);
  check("推送客户端退出", clientCode === 0, `exit=${clientCode}`);

  const run = await waitForFinishedRun(knownRunIds, 150000);
  check("run 已完成", Boolean(run && run.status === "completed"),
    run ? `${run.runId} status=${run.status}` : "未找到 run");
  if (!run || !run.runId) return;

  const report = await request(`/api/runs/${run.runId}/report`, 30000);
  const markdown = report.body || "";
  let expectedHopAddrs = [];
  let routerNames = [];
  try {
    expectedHopAddrs = topology.path("a_to_b").hops
      .map((hop) => topology.nodeAddress(hop.node, hop.ingress_link))
      .filter(Boolean);
    routerNames = topology.routerNodes().map((node) => node.name);
  } catch (e) {}
  check("报告可读取", report.ok && markdown.length > 0, `${markdown.length} 字符`);
  check("报告包含拓扑快照", markdown.includes("### 3.1 拓扑快照"));
  check(
    "报告明确列出路径上的 L3 路由器",
    markdown.includes("**路径摘要**") &&
      markdown.includes("路径上的 L3 路由器") &&
      routerNames.every((name) => markdown.includes(name)),
    routerNames.join(",")
  );
  check("报告包含逐跳路径表", markdown.includes("**路径表（逐跳）**"));
  check(
    "报告包含 traceroute 快照",
    markdown.includes("**traceroute（路径起点 -> 终点）**") &&
      expectedHopAddrs.every((addr) => markdown.includes(addr)),
    expectedHopAddrs.join(",")
  );
  check(
    "报告包含路由器路由快照",
    routerNames.length > 0 &&
      routerNames.every((name) => markdown.includes(`**节点 ${name}`)) &&
      markdown.includes("`ip route`"),
    routerNames.join(",")
  );
  check("报告包含 tc -s 证据", markdown.includes("`tc -s qdisc show dev"));
  check("报告包含逐跳证据 pcap", markdown.includes("逐跳证据 pcap"));
  check(
    "报告包含 pcap 实测丢包/吞吐",
    /实测丢包率 \| [\d.]+ %/.test(markdown) && /实测吞吐 \| [\d.]+ kbps/.test(markdown),
    "见第 7 节"
  );
  check("tc 交叉校验 validity=ok", /tc 交叉校验：ok/.test(markdown),
    (markdown.match(/tc 交叉校验：[^\n]*/) || ["未找到"])[0]);
  console.log(`[e2e] 报告：${path.join(ROOT, "server", "reports", run.runId + ".md")}`);
}

main()
  .catch((e) => check("实验脚本异常", false, e && e.message ? e.message : String(e)))
  .finally(async () => {
    // 无论成功失败都清掉本轮 tc，避免下一轮带损伤启动。
    try { resetLink(); } catch (e) {}
    if (serverToStop && !keepServer) {
      try { serverToStop.kill("SIGTERM"); } catch (e) {}
      await sleep(300);
      try { serverToStop.kill("SIGKILL"); } catch (e) {}
      console.log("[e2e] 后端已停止");
    }
    const failed = results.filter((r) => !r.ok).length;
    console.log("");
    console.log(`== 结果：${results.length - failed}/${results.length} PASS，${failed} FAIL ==`);
    if (failed > 0) process.exitCode = 1;
  });
