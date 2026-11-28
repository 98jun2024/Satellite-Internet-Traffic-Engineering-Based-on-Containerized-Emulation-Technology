#!/usr/bin/env node
"use strict";
// M1 验收脚本（可重复执行，自动清理 tc）：
//   1. 流量确实经 L3 转发（traceroute 出现 r1）
//   2. 损伤在路由器上生效（双向各 100ms -> ping RTT 增量约 200ms）
//   3. 损伤可观测（r1 tc -s 有 netem 计数）
//   4. 报告路径证据可采集（traceroute / ip route / tc -s）
//   5. 指标链路不回归由 m1-e2e + report 验证（本脚本只验证证据采集）
//
// 用法：node experiments/m1-single-router/scripts/acceptance.js
// 前置：docker compose up -d 已执行；默认 TOPOLOGY=chain-1，LINK_BACKEND=docker。

process.env.LINK_BACKEND = process.env.LINK_BACKEND || "docker";
process.env.TOPOLOGY = process.env.TOPOLOGY || "chain-1";

const topology = require("../../../server/topology");
const runtime = require("../../../server/topology-runtime");
const linkAgent = require("../../../server/link-agent");
const report = require("../../../server/report");

const results = [];

function mark(ok) {
  return ok ? "[PASS]" : "[FAIL]";
}

function check(name, ok, detail) {
  results.push({ name, ok: Boolean(ok), detail: detail || "" });
  console.log(`${mark(ok)} ${name}${detail ? `：${detail}` : ""}`);
}

function num(value, digits) {
  return typeof value === "number" && Number.isFinite(value)
    ? value.toFixed(digits === undefined ? 2 : digits)
    : "n/a";
}

function summarizeCheck(items, label) {
  const list = (items || []).map((item) => {
    if (label === "interface") {
      return `${item.node}/${item.link} ${item.address}->${item.iface || "?"}`;
    }
    if (label === "route") {
      return `${item.node} ${item.destination} via ${item.via}`;
    }
    if (label === "forward") {
      return `${item.node} ip_forward=${item.ip_forward}`;
    }
    return JSON.stringify(item);
  });
  return list.join("; ");
}

async function main() {
  let topo = null;
  try {
    topo = topology.describe();
    check("topology 加载", true, `${topo.id} sha256=${topo.sha256.slice(0, 12)}`);
  } catch (e) {
    check("topology 加载", false, e.message);
    return;
  }

  // 先重置，保证基线不受历史 qdisc 影响
  const resetBefore = linkAgent.resetAll();
  check("tc 初始清空", resetBefore.ok, resetBefore.ok ? "" : "resetAll 失败");

  // 就绪检查：节点 / 接口 / 转发 / 路由 / ping / traceroute（会幂等写入静态路由）
  const ready = runtime.ensureReady({ checkOnly: false, ping: true, traceroute: true });
  check("节点全部运行", ready.checks.nodes.ok, summarizeCheck(ready.checks.nodes.nodes, "node"));
  check(
    "接口按 IP 解析",
    ready.checks.interfaces.ok,
    summarizeCheck(ready.checks.interfaces.items, "interface")
  );
  check(
    "路由器 ip_forward=1",
    ready.checks.forwarding.ok,
    summarizeCheck(ready.checks.forwarding.items, "forward")
  );
  check(
    "静态路由生效",
    ready.checks.routes.ok,
    summarizeCheck(ready.checks.routes.items, "route")
  );

  const traceroute = ready.checks.traceroute;
  check(
    "验收1：traceroute 经过中间路由器",
    traceroute && traceroute.ok,
    traceroute && traceroute.output
      ? traceroute.output.split(/\r?\n/).slice(0, 3).join(" | ")
      : "无 traceroute 输出"
  );

  // ensureReady 已按 IP 解析过接口；首次 reset 若因容器刚启动失败，这里重试一次。
  if (!resetBefore.ok) {
    const resetRetry = linkAgent.resetAll();
    check("tc 初始清空（接口解析后重试）", resetRetry.ok, resetRetry.ok ? "" : "resetAll 仍失败");
  }

  const baseline = runtime.pingPath("a_to_b", { count: 5, timeoutMs: 30000 });
  check(
    "基线 ping（未加损伤）",
    baseline.avg_ms !== null && baseline.loss_pct !== null && baseline.loss_pct <= 20,
    `avg=${num(baseline.avg_ms)}ms loss=${num(baseline.loss_pct, 0)}%`
  );

  const ab = linkAgent.applyLink("a_to_b", { delay_ms: 100 });
  const ba = linkAgent.applyLink("b_to_a", { delay_ms: 100 });
  check("a_to_b 在 r1 出口注入 100ms", ab.ok, ab.ok ? JSON.stringify(ab.applied) : ab.error || "failed");
  check("b_to_a 在 r1 出口注入 100ms", ba.ok, ba.ok ? JSON.stringify(ba.applied) : ba.error || "failed");

  const delayed = runtime.pingPath("a_to_b", { count: 5, timeoutMs: 30000 });
  const delta = (baseline.avg_ms !== null && delayed.avg_ms !== null)
    ? delayed.avg_ms - baseline.avg_ms
    : null;
  // netem 只作用于 egress：两个方向各 100ms，ping 往返约 +200ms。
  check(
    "验收2：RTT 增量约 200ms",
    delta !== null && delta >= 150 && delta <= 300,
    `baseline=${num(baseline.avg_ms)}ms after=${num(delayed.avg_ms)}ms delta=${num(delta)}ms`
  );

  for (const direction of topology.DIRECTIONS) {
    const qdisc = runtime.qdiscShow(direction);
    const ok = qdisc.ok &&
      qdisc.output.includes("netem") &&
      /Sent\s+\d+\s+bytes\s+\d+\s+pkt/i.test(qdisc.output);
    check(
      `验收3：tc -s 可观测（${direction}）`,
      ok,
      `${qdisc.container || "?"}/${qdisc.iface || "?"} ${ok ? "netem + Sent" : (qdisc.error || (qdisc.output || "").slice(0, 120))}`
    );
  }

  const evidence = await report.collectPathEvidence("docker");
  const nodes = (evidence && evidence.nodes) || {};
  const hasTraceroute = Boolean(evidence && evidence.traceroute && evidence.traceroute.output);
  const hasRoutes = Object.values(nodes).some((n) => n.routes);
  const hasQdisc = Object.values(nodes).some((n) => (n.qdiscs || []).some((q) => q.show));
  check(
    "验收4：报告路径证据可采集",
    hasTraceroute && hasRoutes && hasQdisc,
    `traceroute=${hasTraceroute} ip_route=${hasRoutes} tc_s=${hasQdisc}`
  );

  // 报告实际章节由 m1-e2e 的媒体 run 验证；这里打印证据摘要，便于人工对照。
  if (hasTraceroute) {
    console.log("\n--- traceroute 快照 ---");
    console.log(evidence.traceroute.output);
  }
}

let cleaned = false;
function cleanup() {
  if (cleaned) return;
  cleaned = true;
  try {
    linkAgent.resetAll();
  } catch (e) {}
}

console.log("== SAT-AV M1 单路由器验收 ==");
console.log(`LINK_BACKEND=${process.env.LINK_BACKEND} TOPOLOGY=${process.env.TOPOLOGY}`);
console.log("");

main()
  .catch((e) => {
    check("验收脚本异常", false, e && e.message ? e.message : String(e));
  })
  .finally(() => {
    cleanup();
    const failed = results.filter((r) => !r.ok).length;
    console.log("");
    console.log(`== 结果：${results.length - failed}/${results.length} PASS，${failed} FAIL ==`);
    if (failed > 0) process.exitCode = 1;
  });
