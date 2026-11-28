#!/usr/bin/env node
"use strict";
// M4 媒体 + 故障客户端：推 fMP4，期间通过 /stream/control 下发 primary-down / up。
// 用法：node experiments/m4-ospf-mesh/scripts/media-fault-client.js <file.mp4>

const fs = require("fs");
const path = require("path");
const WebSocket = require(path.join(__dirname, "..", "..", "..", "server", "node_modules", "ws"));

const file = process.argv[2];
if (!file || !fs.existsSync(file)) {
  console.error("用法：media-fault-client.js <file.mp4>");
  process.exit(1);
}
const buffer = fs.readFileSync(file);

function envNumber(name, fallback) {
  const n = Number(process.env[name]);
  return Number.isFinite(n) ? n : fallback;
}

const downDelayMs = envNumber("FAULT_DOWN_DELAY_MS", 2000);
const upDelayMs = envNumber("FAULT_UP_DELAY_MS", 15000);
const runCloseMs = envNumber("RUN_CLOSE_MS", 30000);
// 按目标时长均匀推流，避免几秒内推完导致 receiver 因 10s 无数据而重启。
const pushDurationMs = envNumber("PUSH_DURATION_MS", 24000);
const faultId = process.env.FAULT_ID || "primary-down";

const publish = new WebSocket("ws://127.0.0.1:8080/stream/publish");
const control = new WebSocket("ws://127.0.0.1:8080/stream/control");
let controlReady = false;
let closed = false;
let scheduled = false;

function scheduleControl() {
  if (!controlReady || scheduled) return;
  scheduled = true;
  setTimeout(() => {
    if (closed) return;
    console.log(`[ctl] fault down ${faultId}`);
    control.send(JSON.stringify({ type: "fault", action: "down", fault_id: faultId }));
  }, downDelayMs);
  setTimeout(() => {
    if (closed) return;
    console.log(`[ctl] fault up ${faultId}`);
    control.send(JSON.stringify({ type: "fault", action: "up", fault_id: faultId }));
  }, upDelayMs);
}

function closeAll() {
  if (closed) return;
  closed = true;
  try { publish.close(); } catch (e) {}
  try { control.close(); } catch (e) {}
}

publish.on("open", () => {
  publish.send(JSON.stringify({
    type: "run_meta",
    scenario: "M4 OSPF 主路径故障切换",
    sourceType: "file",
    encPolicy: "fixed",
  }));
  let offset = 0;
  const chunk = 128 * 1024;
  const chunkCount = Math.max(1, Math.ceil(buffer.length / chunk));
  const intervalMs = Math.max(100, Math.floor(pushDurationMs / chunkCount));
  console.log(`[pub] ${chunkCount} chunks, interval=${intervalMs}ms, push≈${(intervalMs * chunkCount / 1000).toFixed(1)}s`);
  const timer = setInterval(() => {
    if (offset < buffer.length) {
      publish.send(buffer.subarray(offset, offset + chunk));
      offset += chunk;
      return;
    }
    clearInterval(timer);
    // 连接保持到 runCloseMs，让 receiver 的 10s UDP 超时不触发；run 在 close 时收尾。
  }, intervalMs);
  scheduleControl();
});

control.on("open", () => {
  controlReady = true;
  scheduleControl();
});
control.on("message", (data) => console.log("[ctl]", String(data)));
publish.on("error", (e) => console.error("[pub] error:", e.message));
control.on("error", (e) => console.error("[ctl] error:", e.message));
publish.on("close", () => console.log("[pub] closed"));

setTimeout(closeAll, runCloseMs + 1000);
setTimeout(() => process.exit(0), runCloseMs + 3000);
