#!/usr/bin/env node
"use strict";
// M2 端到端实验：
//   1. 切换/启动 chain-3 容器并应用 topology
//   2. 推送 30s fMP4，推流开始 500ms 后在 r2/link-c 注入 80ms/0.5%
//   3. 等待 run 完成，校验报告逐跳表：r2 行最高、注入标记、tc 交叉校验
//
// 用法：
//   node experiments/m2-three-router/scripts/e2e.js
//   node experiments/m2-three-router/scripts/e2e.js --file /tmp/test.mp4
//   TC_LOSS_PCT=0 TC_DELAY_MS=0 TC_RATE_KBPS=0 ...   # 基线（localization 用）
//   node ... --reuse-server / --keep-server

const fs = require("fs");
const http = require("http");
const path = require("path");
const { spawn, spawnSync } = require("child_process");

// scripts/ -> m2-three-router -> experiments -> 仓库根
const ROOT = path.join(__dirname, "..", "..", "..");
const PORT = 8080;
const BASE = `http://127.0.0.1:${PORT}`;
const TOPOLOGY = process.env.TOPOLOGY || "chain-3";
process.env.TOPOLOGY = TOPOLOGY;

const topology = require("../../../server/topology");
const MEDIA_SECONDS = 30;
const TEST_FILE = path.join(ROOT, "server", "recordings", `m2_test_frag_${MEDIA_SECONDS}s.mp4`);

const args = process.argv.slice(2);
function argValue(name) {
  const index = args.indexOf(name);
  return index >= 0 ? args[index + 1] : null;
}
const explicitFile = argValue("--file");
const reuseServer = args.includes("--reuse-server");
const keepServer = args.includes("--keep-server");

const expectedLoss = Number(process.env.TC_LOSS_PCT !== undefined ? process.env.TC_LOSS_PCT : 0.5);
const tcEnv = {
  TC_DELAY_MS: process.env.TC_DELAY_MS !== undefined ? process.env.TC_DELAY_MS : "80",
  TC_LOSS_PCT: String(expectedLoss),
  TC_RATE_KBPS: process.env.TC_RATE_KBPS !== undefined ? process.env.TC_RATE_KBPS : "2000",
  TC_LOSS_MODEL: process.env.TC_LOSS_MODEL || "random",
};

const results = [];
function check(name, ok, detail) {
  results.push({ name, ok: Boolean(ok), detail: detail || "" });
  console.log(`${ok ? "[PASS]" : "[FAIL]"} ${name}${detail ? `：${detail}` : ""}`);
}

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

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
  console.log("[e2e] 宿主机 ffmpeg 不可用，改用 sender 容器生成");
  const containerPath = "/sim/server/recordings/" + path.basename(TEST_FILE);
  const containerArgs = ffArgs.map((a) => (a === TEST_FILE ? containerPath : a));
  const sender = topology.nodeContainer("sender");
  const docker = spawnSync("docker", ["exec", sender, "ffmpeg", ...containerArgs], { stdio: "inherit" });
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
      env: Object.assign({}, process.env, tcEnv, {
        APPLY_DELAY_MS: "500",
        RUN_TIMEOUT_MS: "60000",
      }),
    });
    child.on("exit", (code) => resolve(code === null ? -1 : code));
  });
}

async function waitForFinishedRun(knownRunIds, timeoutMs) {
  const deadline = Date.now() + (timeoutMs || 180000);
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

function parseHopRows(markdown) {
  const section = markdown.split("### 7.1 逐跳链路指标")[1];
  if (!section) return [];
  const lines = section.split(/\r?\n/).filter((line) => line.startsWith("|"));
  const rows = [];
  for (const line of lines) {
    if (line.includes("---")) continue;
    const cells = line.split("|").map((cell) => cell.trim());
    if (cells.length < 10 || cells[1] === "跳") continue;
    rows.push({
      index: Number(cells[1]),
      name: cells[2],
      nodeLink: cells[3],
      path: cells[4],
      lossPct: Number.parseFloat(cells[5]),
      throughput: cells[6],
      jitter: cells[7],
      injection: cells[8].includes("是"),
      cross: cells[9],
    });
  }
  return rows;
}

async function main() {
  console.log("== SAT-AV M2 三路由器端到端实验 ==");
  console.log(`TC: delay=${tcEnv.TC_DELAY_MS}ms loss=${tcEnv.TC_LOSS_PCT}% rate=${tcEnv.TC_RATE_KBPS}kbps`);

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
    logFile = path.join(ROOT, "server", "recordings", `m2-e2e-server-${startedAtMs}.log`);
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
  const knownRunIds = new Set(((before.json && before.json.runs) || []).map((r) => r.runId));

  console.log(`[e2e] 推送媒体（约 ${MEDIA_SECONDS}s）+ 500ms 后下发 r2 损伤`);
  const clientCode = await runE2eClient(file);
  check("推送客户端退出", clientCode === 0, `exit=${clientCode}`);

  const run = await waitForFinishedRun(knownRunIds, 180000);
  check("run 已完成", Boolean(run && run.status === "completed"),
    run ? `${run.runId} status=${run.status}` : "未找到 run");
  if (!run || !run.runId) return;

  const reportResponse = await request(`/api/runs/${run.runId}/report`, 30000);
  const markdown = reportResponse.body || "";
  let expectedHopAddrs = [];
  let routerNames = [];
  try {
    expectedHopAddrs = topology.path("a_to_b").hops
      .map((hop) => topology.nodeAddress(hop.node, hop.ingress_link))
      .filter(Boolean);
    routerNames = topology.routerNodes().map((node) => node.name);
  } catch (e) {}

  check("报告可读取", reportResponse.ok && markdown.length > 0, `${markdown.length} 字符`);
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
  check("报告包含逐跳表", markdown.includes("### 7.1 逐跳链路指标"));

  const hops = parseHopRows(markdown);
  check("逐跳表有 4 行", hops.length === 4, `${hops.length} 行`);
  const injection = hops.find((hop) => hop.injection);
  check(
    "逐跳表标记 r2/link-c 注入",
    Boolean(injection && injection.name === "r2/link-c"),
    injection ? injection.name : "未找到"
  );

  const others = hops.filter((hop) => !hop.injection);
  const maxOther = others.length ? Math.max(...others.map((hop) => hop.lossPct || 0)) : 0;
  if (expectedLoss > 0) {
    check(
      "r2 注入跳丢包最高",
      Boolean(injection) && injection.lossPct >= 0.2 && injection.lossPct >= maxOther + 0.1,
      injection ? `r2=${injection.lossPct}% maxOther=${maxOther}%` : "未找到注入行"
    );
    check(
      "注入跳 tc 交叉校验 ok",
      Boolean(injection) && /ok/.test(injection.cross),
      injection ? injection.cross : "未找到注入行"
    );
  } else {
    check(
      "基线逐跳丢包接近 0",
      hops.every((hop) => (hop.lossPct || 0) < 0.1),
      hops.map((hop) => `${hop.name}=${hop.lossPct}%`).join("; ")
    );
  }

  check(
    "报告包含 pcap 实测丢包/吞吐",
    /实测丢包率 \| [\d.]+ %/.test(markdown) && /实测吞吐 \| [\d.]+ kbps/.test(markdown),
    "见第 7 节"
  );
  if (expectedLoss > 0) {
    check("tc 交叉校验 validity=ok", /tc 交叉校验：ok/.test(markdown),
      (markdown.match(/tc 交叉校验：[^\n]*/) || ["未找到"])[0]);
  } else {
    check("tc 交叉校验（基线）", /tc 交叉校验：(ok|unavailable|未采集)/.test(markdown),
      (markdown.match(/tc 交叉校验：[^\n]*/) || ["未找到"])[0]);
  }
  console.log(`[e2e] 报告：${path.join(ROOT, "server", "reports", run.runId + ".md")}`);
}

main()
  .catch((e) => check("实验脚本异常", false, e && e.message ? e.message : String(e)))
  .finally(async () => {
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
