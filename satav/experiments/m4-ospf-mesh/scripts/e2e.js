#!/usr/bin/env node
"use strict";
// M4 端到端：媒体 run 期间注入 primary-down，校验报告 3.3 动态路由/故障切换证据。
// 用法：
//   node experiments/m4-ospf-mesh/scripts/e2e.js
//   node experiments/m4-ospf-mesh/scripts/e2e.js --file /tmp/test.mp4
//   node ... --reuse-server / --keep-server

const fs = require("fs");
const http = require("http");
const path = require("path");
const { spawn, spawnSync } = require("child_process");

const ROOT = path.join(__dirname, "..", "..", "..");
const PORT = 8080;
const BASE = `http://127.0.0.1:${PORT}`;
const TOPOLOGY = process.env.TOPOLOGY || "ospf-mesh";
process.env.TOPOLOGY = TOPOLOGY;
const MEDIA_SECONDS = 20;
const TEST_FILE = path.join(ROOT, "server", "recordings", `m4_test_frag_${MEDIA_SECONDS}s.mp4`);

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
    req.on("timeout", () => req.destroy(new Error("timeout")));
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

function topology() {
  return require("../../../server/topology");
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
  const containerPath = "/sim/server/recordings/" + path.basename(TEST_FILE);
  const containerArgs = ffArgs.map((a) => (a === TEST_FILE ? containerPath : a));
  const sender = topology().nodeContainer("sender");
  console.log("[e2e] 宿主机 ffmpeg 不可用，改用 sender 容器生成");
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

function runClient(file) {
  return new Promise((resolve) => {
    const child = spawn(process.execPath, [
      path.join(__dirname, "media-fault-client.js"), file,
    ], {
      cwd: ROOT,
      stdio: "inherit",
      env: Object.assign({}, process.env, {
        TOPOLOGY,
        FAULT_DOWN_DELAY_MS: "2000",
        FAULT_UP_DELAY_MS: "15000",
        RUN_CLOSE_MS: "30000",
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

async function main() {
  console.log("== SAT-AV M4 OSPF 端到端实验 ==");
  const resetBefore = spawnSync(process.execPath, ["scripts/fault-ctl.js", "reset"], {
    cwd: ROOT, stdio: "ignore",
    env: Object.assign({}, process.env, { TOPOLOGY }),
  });
  check("fault 初始清空", resetBefore.status === 0, "scripts/fault-ctl.js reset");

  const apply = spawnSync(process.execPath, ["scripts/topology-apply.js"], {
    cwd: ROOT, stdio: "inherit",
    env: Object.assign({}, process.env, { TOPOLOGY }),
  });
  check("topology 就绪", apply.status === 0, "scripts/topology-apply.js");
  if (apply.status !== 0) return;

  const existing = await request("/api/runs", 1500);
  if (existing.ok && !reuseServer) {
    check("8080 端口可用", false, "已有后端在运行；先停掉或加 --reuse-server");
    return;
  }
  if (existing.ok && reuseServer) console.log("[e2e] 复用已运行的 8080 后端");

  if (!existing.ok) {
    const logFile = path.join(ROOT, "server", "recordings", `m4-e2e-server-${Date.now()}.log`);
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

  console.log(`[e2e] 推送媒体（约 ${MEDIA_SECONDS}s），2s 后 fault down，15s 后 fault up`);
  const clientCode = await runClient(file);
  check("媒体/故障客户端退出", clientCode === 0, `exit=${clientCode}`);

  const run = await waitForFinishedRun(knownRunIds, 180000);
  check("run 已完成", Boolean(run && run.status === "completed"),
    run ? `${run.runId} status=${run.status}` : "未找到 run");
  if (!run || !run.runId) return;

  const detail = await request(`/api/runs/${run.runId}`, 5000);
  const runJson = detail.json && detail.json.run;
  const faults = (runJson && runJson.faults) || [];
  check("run 记录了故障事件", faults.length >= 1, `${faults.length} 条`);
  if (faults.length) {
    const f = faults[0];
    check("故障事件有切换耗时", typeof f.switchMs === "number", String(f.switchMs));
    check("故障事件有端到端恢复耗时", typeof f.recoveryMs === "number", String(f.recoveryMs));
    check("故障事件有回切耗时", typeof f.restoreMs === "number", String(f.restoreMs));
    check("故障事件判定为 ok", f.ok === true, JSON.stringify({ ok: f.ok, switch: f.switchMs, recovery: f.recoveryMs, restore: f.restoreMs }));
  }

  const report = await request(`/api/runs/${run.runId}/report`, 30000);
  const markdown = report.body || "";
  check("报告可读取", report.ok && markdown.length > 0, `${markdown.length} 字符`);
  check("报告包含动态路由章节", markdown.includes("### 3.3 动态路由与故障切换"));
  check("报告包含故障 id", markdown.includes("primary-down"));
  check("报告包含故障前证据", markdown.includes("**故障前 traceroute**"));
  check("报告包含故障后证据", markdown.includes("**故障后 traceroute**"));
  check("报告包含恢复后证据", markdown.includes("**恢复后 traceroute**"));
  check("报告包含 OSPF 邻居快照", markdown.includes("OSPF 邻居与路由快照"));
  check("报告说明 M4 不做逐跳指标", markdown.includes("M4 OSPF 拓扑未配置逐跳抓包"));
  console.log(`[e2e] 报告：${path.join(ROOT, "server", "reports", run.runId + ".md")}`);
}

main()
  .catch((e) => check("实验脚本异常", false, e && e.stack ? e.stack : String(e)))
  .finally(async () => {
    try {
      spawnSync(process.execPath, ["scripts/fault-ctl.js", "reset"], {
        cwd: ROOT, stdio: "ignore",
        env: Object.assign({}, process.env, { TOPOLOGY }),
      });
    } catch (e) {}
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
