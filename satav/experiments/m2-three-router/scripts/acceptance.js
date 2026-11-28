#!/usr/bin/env node
"use strict";
// M2 三路由器验收（可重复执行，自动清理 tc）：
//   1. traceroute 经过 r1、r2、r3
//   2. r2 双向各 80ms -> ping RTT 增量约 160ms
//   3. r2/link-c 再加 0.5% 丢包，r2/link-b 保持 80ms
//   4. r2 的 tc -s 可观测；路径证据可采集
//   5. 逐跳段映射与注入点一致
//
// 用法：node experiments/m2-three-router/scripts/acceptance.js

process.env.LINK_BACKEND = process.env.LINK_BACKEND || "docker";
process.env.TOPOLOGY = process.env.TOPOLOGY || "chain-3";

const topology = require("../../../server/topology");
const runtime = require("../../../server/topology-runtime");
const linkAgent = require("../../../server/link-agent");
const report = require("../../../server/report");

const results = [];

function check(name, ok, detail) {
  results.push({ name, ok: Boolean(ok), detail: detail || "" });
  console.log(`${ok ? "[PASS]" : "[FAIL]"} ${name}${detail ? `：${detail}` : ""}`);
}

function num(value, digits) {
  return typeof value === "number" && Number.isFinite(value)
    ? value.toFixed(digits === undefined ? 2 : digits)
    : "n/a";
}

function summarize(items, label) {
  return (items || []).map((item) => {
    if (label === "interface") return `${item.node}/${item.link} ${item.address}->${item.iface || "?"}`;
    if (label === "route") return `${item.node} ${item.destination} via ${item.via}`;
    if (label === "forward") return `${item.node} ip_forward=${item.ip_forward}`;
    return JSON.stringify(item);
  }).join("; ");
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

  const path = topology.path("a_to_b");
  check("路径包含 3 个路由器", path.hops.length === 3, path.hops.map((h) => h.node).join(" -> "));
  const segments = topology.hopSegments("a_to_b");
  const injection = segments && segments.find((s) => s.injection);
  check(
    "逐跳段映射",
    segments && segments.length === 4 && injection &&
      injection.node === "r2" && injection.link === "link-c" &&
      injection.upstream === "r2_in" && injection.downstream === "r3_in",
    segments ? segments.map((s) => s.name).join(" -> ") : "未配置"
  );

  const resetBefore = linkAgent.resetAll();
  check("tc 初始清空", resetBefore.ok, resetBefore.ok ? "" : "resetAll 失败");

  const ready = runtime.ensureReady({ checkOnly: false, ping: true, traceroute: true });
  check("节点全部运行", ready.checks.nodes.ok, summarize(ready.checks.nodes.nodes, "node"));
  check("接口按 IP 解析", ready.checks.interfaces.ok, summarize(ready.checks.interfaces.items, "interface"));
  check("路由器 ip_forward=1", ready.checks.forwarding.ok, summarize(ready.checks.forwarding.items, "forward"));
  check("静态路由生效", ready.checks.routes.ok, summarize(ready.checks.routes.items, "route"));

  const traceroute = ready.checks.traceroute;
  check(
    "验收1：traceroute 经过 3 个路由器",
    traceroute && traceroute.ok,
    traceroute && traceroute.output
      ? traceroute.output.split(/\r?\n/).slice(0, 4).join(" | ")
      : "无 traceroute 输出"
  );

  if (!resetBefore.ok) {
    const retry = linkAgent.resetAll();
    check("tc 初始清空（接口解析后重试）", retry.ok, retry.ok ? "" : "resetAll 仍失败");
  }

  const baseline = runtime.pingPath("a_to_b", { count: 5, timeoutMs: 30000 });
  check(
    "基线 ping（未加损伤）",
    baseline.avg_ms !== null && baseline.loss_pct !== null && baseline.loss_pct <= 20,
    `avg=${num(baseline.avg_ms)}ms loss=${num(baseline.loss_pct, 0)}%`
  );

  const abDelay = linkAgent.applyLink("a_to_b", { delay_ms: 80 });
  const baDelay = linkAgent.applyLink("b_to_a", { delay_ms: 80 });
  check("a_to_b 在 r2/link-c 注入 80ms", abDelay.ok, abDelay.ok ? JSON.stringify(abDelay.applied) : abDelay.error || "failed");
  check("b_to_a 在 r2/link-b 注入 80ms", baDelay.ok, baDelay.ok ? JSON.stringify(baDelay.applied) : baDelay.error || "failed");

  const delayed = runtime.pingPath("a_to_b", { count: 5, timeoutMs: 30000 });
  const delta = (baseline.avg_ms !== null && delayed.avg_ms !== null)
    ? delayed.avg_ms - baseline.avg_ms
    : null;
  check(
    "验收2：RTT 增量约 160ms",
    delta !== null && delta >= 120 && delta <= 200,
    `baseline=${num(baseline.avg_ms)}ms after=${num(delayed.avg_ms)}ms delta=${num(delta)}ms`
  );

  const abLoss = linkAgent.applyLink("a_to_b", { loss_pct: 0.5, loss_model: "random" });
  check("a_to_b 在 r2/link-c 叠加 0.5% 丢包", abLoss.ok, abLoss.ok ? JSON.stringify(abLoss.applied) : abLoss.error || "failed");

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
  const r2 = nodes.m2_r2 || nodes.r2 || null;
  check(
    "验收4：报告路径证据可采集",
    hasTraceroute && hasRoutes && hasQdisc,
    `traceroute=${hasTraceroute} ip_route=${hasRoutes} tc_s=${hasQdisc}`
  );
  check(
    "验收5：r2 的 tc -s 证据可采集",
    Boolean(r2 && (r2.qdiscs || []).some((q) => q.show && q.show.includes("netem"))),
    r2 ? `${r2.container}` : "未找到 r2 证据"
  );

  if (hasTraceroute) {
    console.log("\n--- traceroute 快照 ---");
    console.log(evidence.traceroute.output);
  }
}

let cleaned = false;
function cleanup() {
  if (cleaned) return;
  cleaned = true;
  try { linkAgent.resetAll(); } catch (e) {}
}

console.log("== SAT-AV M2 三路由器验收 ==");
console.log(`LINK_BACKEND=${process.env.LINK_BACKEND} TOPOLOGY=${process.env.TOPOLOGY}`);
console.log("");

main()
  .catch((e) => check("验收脚本异常", false, e && e.message ? e.message : String(e)))
  .finally(() => {
    cleanup();
    const failed = results.filter((r) => !r.ok).length;
    console.log("");
    console.log(`== 结果：${results.length - failed}/${results.length} PASS，${failed} FAIL ==`);
    if (failed > 0) process.exitCode = 1;
  });
