#!/usr/bin/env node
"use strict";
// 实验步骤脚本：把 topology 落到容器并验证。
//   1) 检查节点容器全部运行
//   2) 按 IP 反查接口（确认 link -> ethN 的映射）
//   3) 开启路由器 ip_forward
//   4) 幂等写入静态路由
//   5) sender -> receiver ping + traceroute 经过中间节点
//
// 用法：
//   node scripts/topology-apply.js            # 应用并检查
//   node scripts/topology-apply.js --check    # 只检查，不改配置
//   node scripts/topology-apply.js --json     # 机器可读输出
//   node scripts/topology-apply.js --no-traceroute

const runtime = require("../server/topology-runtime");

const args = process.argv.slice(2);
const checkOnly = args.includes("--check");
const asJson = args.includes("--json");
const noPing = args.includes("--no-ping");
const noTraceroute = args.includes("--no-traceroute");

function mark(ok) {
  return ok ? "[PASS]" : "[FAIL]";
}

const result = runtime.ensureReady({
  checkOnly,
  ping: !noPing,
  traceroute: !noTraceroute,
});

if (asJson) {
  console.log(JSON.stringify(result, null, 2));
} else {
  if (result.topology) {
    console.log(`[topology] ${result.topology.id} ${result.topology.file}`);
    console.log(`[topology] sha256=${result.topology.sha256} routing=${result.topology.routing || "static"}`);
  }
  if (result.checks && result.checks.nodes) {
    for (const node of result.checks.nodes.nodes || []) {
      console.log(`${mark(node.running)} 节点 ${node.name} (${node.container})`);
    }
  }
  if (result.checks && result.checks.interfaces) {
    for (const item of result.checks.interfaces.items || []) {
      console.log(
        `${mark(item.ok)} 接口 ${item.node}/${item.link} ${item.address} -> ${item.iface || "未解析"}`
      );
    }
  }
  if (result.checks && result.checks.forwarding) {
    for (const item of result.checks.forwarding.items || []) {
      console.log(`${mark(item.ok)} 转发 ${item.node} ip_forward=${item.ip_forward}`);
    }
  }
  if (result.checks && result.checks.ospf) {
    const ospf = result.checks.ospf;
    if (ospf.skipped) {
      console.log(`[INFO] OSPF 未启用`);
    } else {
      const items = ospf.items || ospf.neighbors || [];
      for (const item of items) {
        if (item.expected === undefined) continue;
        console.log(`${mark(item.ok)} OSPF ${item.name} Full ${item.full}/${item.expected}`);
      }
      for (const route of ospf.routes || []) {
        console.log(
          `${mark(route.ok)} OSPF 路由 ${route.node} ${route.destination} ` +
          `via ${route.via || "未学到"}（期望 ${route.expectedVia}）`
        );
      }
      for (const error of ospf.errors || []) console.log(`[FAIL] OSPF ${error}`);
    }
  }
  if (result.checks && result.checks.routes) {
    for (const item of result.checks.routes.items || []) {
      console.log(`${mark(item.ok)} 路由 ${item.node} ${item.destination} via ${item.via}`);
    }
  }
  if (result.checks && result.checks.ping) {
    const p = result.checks.ping;
    console.log(
      `${mark(p.ok)} ping ${p.from} -> ${p.to} avg=${p.avg_ms === null ? "n/a" : p.avg_ms + "ms"} ` +
      `loss=${p.loss_pct === null ? "n/a" : p.loss_pct + "%"}`
    );
  }
  if (result.checks && result.checks.traceroute) {
    const t = result.checks.traceroute;
    console.log(`${mark(t.ok)} traceroute ${t.from} -> ${t.to}`);
    if (t.output) console.log(t.output);
    if (t.missing && t.missing.length) {
      console.log(`[FAIL] traceroute 未出现：${t.missing.map((m) => `${m.node}/${m.address}`).join(", ")}`);
    }
  }
  if (result.errors && result.errors.length) {
    for (const error of result.errors) console.log(`[FAIL] ${error}`);
  }
  console.log(result.ok ? "[OK] topology 就绪" : "[FAIL] topology 未就绪");
}

process.exitCode = result.ok ? 0 : 1;
