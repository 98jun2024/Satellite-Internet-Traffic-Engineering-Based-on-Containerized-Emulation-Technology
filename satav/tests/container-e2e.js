"use strict";
// 容器端到端自检客户端：把一段 fragmented MP4 按 200 ms 节奏推给 /stream/publish，
// 同时通过 /stream/control 下发 1% 丢包 + 2 s 中断。用于 W2/W5 的真实链路验收。
// 用法：node tests/container-e2e.js /tmp/qtest/test_frag.mp4

const fs = require("fs");
const path = require("path");
const WebSocket = require(path.join(__dirname, "..", "server", "node_modules", "ws"));

const file = process.argv[2] || "/tmp/qtest/test_frag.mp4";
const buffer = fs.readFileSync(file);

function envNumber(name, fallback) {
  const value = process.env[name];
  if (value === undefined || value === "") return fallback;
  const n = Number(value);
  return Number.isFinite(n) ? n : fallback;
}

// 损伤下发时刻：M1/M2 验收用 500ms（先于 forwarder 的 1.2s 启动），让 qdisc 覆盖整段媒体。
const applyDelayMs = envNumber("APPLY_DELAY_MS", 2000);
const runTimeoutMs = envNumber("RUN_TIMEOUT_MS", 30000);
// M2 默认 80ms/0.5%；M1 e2e 不传时保持原来的 50ms/2000kbps/1%。
const tcParams = {
  delay_ms: envNumber("TC_DELAY_MS", 50),
  jitter_ms: envNumber("TC_JITTER_MS", 0),
  rate_kbps: envNumber("TC_RATE_KBPS", 2000),
  loss_model: process.env.TC_LOSS_MODEL || "random",
  loss_pct: envNumber("TC_LOSS_PCT", 1),
};
const scenarioText =
  `${tcParams.delay_ms}ms / ${tcParams.rate_kbps}kbps / ${tcParams.loss_pct}% 丢包`;

const publish = new WebSocket("ws://127.0.0.1:8080/stream/publish");
const control = new WebSocket("ws://127.0.0.1:8080/stream/control");

publish.on("open", () => {
  publish.send(JSON.stringify({
    type: "run_meta",
    scenario: `容器端到端测试（${scenarioText}）`,
    sourceType: "file",
    encPolicy: "fixed",
  }));
  let offset = 0;
  const chunk = 128 * 1024;
  const timer = setInterval(() => {
    if (offset < buffer.length) {
      publish.send(buffer.subarray(offset, offset + chunk));
      offset += chunk;
      return;
    }
    clearInterval(timer);
    setTimeout(() => {
      try { publish.close(); } catch (e) {}
      try { control.close(); } catch (e) {}
    }, 5000);
  }, 500);
});

control.on("open", () => {
  setTimeout(() => {
    control.send(JSON.stringify({
      type: "apply",
      direction: "a_to_b",
      params: tcParams,
      scheduledAt: new Date().toISOString(),
    }));
  }, applyDelayMs);
});

control.on("message", (data) => console.log("[ctl]", String(data)));
publish.on("error", (e) => console.error("[pub] error:", e.message));
control.on("error", (e) => console.error("[ctl] error:", e.message));
publish.on("close", () => console.log("[pub] closed"));
setTimeout(() => process.exit(0), runTimeoutMs);
