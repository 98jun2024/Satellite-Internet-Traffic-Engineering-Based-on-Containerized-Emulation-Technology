#!/usr/bin/env node
"use strict";
// M4 OSPF 验收：
//   1. 所有 router 的 OSPF 邻居 Full，主路径 traceroute/ping 正常
//   2. 断开主链路 r2/link-25，traceroute 切到备路径，记录控制面/端到端恢复时间
//   3. 恢复链路，路径回切，邻居重新 Full
// 用法：node experiments/m4-ospf-mesh/scripts/acceptance.js

const fs = require("fs");
const path = require("path");

const ROOT = path.join(__dirname, "..", "..", "..");
process.env.TOPOLOGY = process.env.TOPOLOGY || "ospf-mesh";
process.env.LINK_BACKEND = process.env.LINK_BACKEND || "docker";

const topology = require("../../../server/topology");
const runtime = require("../../../server/topology-runtime");
const frr = require("../../../server/frr");
const faultAgent = require("../../../server/fault-agent");

const results = [];
function check(name, ok, detail) {
  results.push({ name, ok: Boolean(ok), detail: detail || "" });
  console.log(`${ok ? "[PASS]" : "[FAIL]"} ${name}${detail ? `：${detail}` : ""}`);
}

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

async function waitFor(predicate, timeoutMs, intervalMs) {
  const start = Date.now();
  while (Date.now() - start <= timeoutMs) {
    if (predicate()) return { ok: true, ms: Date.now() - start };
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

function pathAddrs(pathObj) {
  return (pathObj.hops || [])
    .map((hop) => topology.nodeAddress(hop.node, hop.ingress_link))
    .filter(Boolean);
}

function main() {
  return run();
}

async function run() {
  const topo = topology.describe();
  check("topology 加载", topo.id === "ospf-mesh", topo.id);
  check("routing=ospf", topology.routing() === "ospf", topology.routing());
  check("fault 存在", Boolean(topology.fault()), topology.fault() ? topology.fault().id : "无");

  const ready = runtime.ensureReady({ checkOnly: false, ping: true, traceroute: true, ospf_timeout_ms: 30000 });
  check("topology 就绪（节点/接口/转发/OSPF/路由/连通性）", ready.ok,
    ready.ok ? "ok" : (ready.errors || []).join("; "));
  if (!ready.ok) {
    finish(null);
    return;
  }

  const primary = topology.path("a_to_b");
  const primaryNext = nextHopOf(primary, 0);
  const destination = topology.destinationIp("a_to_b");
  const sender = topology.nodeContainer(primary.from);
  const r1 = topology.nodeContainer("r1");
  const r5 = topology.nodeContainer("r5");

  const baselineTrace = runtime.traceroutePath("a_to_b");
  check("基线 traceroute 经主路径", baselineTrace.ok,
    baselineTrace.ok ? baselineTrace.expected.map((e) => e.address).join(" -> ") : baselineTrace.error);
  const baselinePing = runtime.pingPath("a_to_b", { count: 3 });
  check("基线 ping 可达", baselinePing.ok,
    `${baselinePing.loss_pct}% loss, ${baselinePing.avg_ms} ms`);

  const baselineVia = frr.routeVia(r1, destination);
  check("基线 r1 路由指向 r2", baselineVia === primaryNext,
    `${baselineVia || "未学到"}（期望 ${primaryNext}）`);

  const baselineSnapshot = frr.snapshot();
  const fault = topology.fault();
  check("故障目标可解析", Boolean(faultAgent.targetOf(fault.id).ok),
    JSON.stringify(faultAgent.targetOf(fault.id)));

  let afterFault = null;
  let afterRestore = null;
  try {
    const alt = topology.alternatePath("a_to_b");
    check("备路径存在", Boolean(alt), alt ? alt.id : "无");
    if (!alt) return finish(null);

    const altNext = nextHopOf(alt, 0);
    const reverseAlt = topology.alternatePath("b_to_a");
    const reverseNext = nextHopOf(reverseAlt, 0);

    console.log("\n== 故障注入 ==");
    const down = faultAgent.down(fault.id);
    check("故障下发", down.ok, down.ok ? `${fault.node}/${fault.link} ${down.type || ""}` : down.error);
    if (!down.ok) return finish(null);

    const tDown = Date.now();
    const routeWait = await waitFor(() => frr.routeVia(r1, destination) === altNext, 15000, 100);
    check("r1 控制面切到备路径", routeWait.ok,
      routeWait.ok ? `${routeWait.ms}ms` : `15s 内仍为 ${frr.routeVia(r1, destination) || "未学到"}`);

    const pingWait = await waitFor(() => runtime.pingPath("a_to_b", { count: 1, wait: 1 }).ok, 15000, 200);
    check("故障后端到端 ping 恢复", pingWait.ok, `${pingWait.ms}ms`);
    const totalRecovery = Date.now() - tDown;
    check("故障恢复 ≤5s", routeWait.ok && pingWait.ok && totalRecovery <= 5000,
      `${totalRecovery}ms`);

    const altTrace = runtime.traceroutePath("a_to_b", { path: alt });
    check("故障后 traceroute 走备路径", altTrace.ok,
      altTrace.ok ? pathAddrs(alt).join(" -> ") : altTrace.error + "\n" + altTrace.output);
    const altViaR1 = frr.routeVia(r1, destination);
    check("r1 路由指向 r3", altViaR1 === altNext, `${altViaR1 || "未学到"}（期望 ${altNext}）`);
    const altViaR5 = frr.routeVia(r5, topology.sourceIp("a_to_b"));
    check("r5 反向路由指向 r3", reverseNext ? altViaR5 === reverseNext : true,
      `${altViaR5 || "未学到"}（期望 ${reverseNext}）`);

    afterFault = {
      fault: faultAgent.status(fault.id),
      routeWaitMs: routeWait.ms,
      pingWaitMs: pingWait.ms,
      totalRecoveryMs: totalRecovery,
      traceroute: altTrace,
      routeViaR1: altViaR1,
      routeViaR5: altViaR5,
      snapshot: frr.snapshot(),
    };

    console.log("\n== 恢复链路 ==");
    const up = faultAgent.up(fault.id);
    check("链路恢复下发", up.ok, up.ok ? "ok" : up.error);
    const tUp = Date.now();
    const restoreWait = await waitFor(() => frr.routeVia(r1, destination) === primaryNext, 20000, 200);
    check("r1 路由回切主路径", restoreWait.ok,
      restoreWait.ok ? `${restoreWait.ms}ms` : `20s 内仍为 ${frr.routeVia(r1, destination) || "未学到"}`);
    const full = frr.waitForFull({ timeout_ms: 20000 });
    check("恢复后邻居全部 Full", full.ok,
      full.ok ? `${full.elapsed_ms}ms` : (full.error || "not full"));
    const restoreTrace = runtime.traceroutePath("a_to_b");
    check("恢复后 traceroute 回主路径", restoreTrace.ok,
      restoreTrace.ok ? pathAddrs(primary).join(" -> ") : restoreTrace.error);
    const restorePing = runtime.pingPath("a_to_b", { count: 3 });
    check("恢复后 ping 可达", restorePing.ok,
      `${restorePing.loss_pct}% loss, ${restorePing.avg_ms} ms`);
    afterRestore = {
      routeWaitMs: restoreWait.ms,
      totalRestoreMs: Date.now() - tUp,
      traceroute: restoreTrace,
      ping: restorePing,
      snapshot: frr.snapshot(),
    };
  } finally {
    try { faultAgent.resetAll(); } catch (e) {}
  }

  return finish({
    topology: { id: topo.id, file: topo.file, sha256: topo.sha256 },
    fault,
    baseline: {
      traceroute: baselineTrace,
      ping: baselinePing,
      routeViaR1: baselineVia,
      snapshot: baselineSnapshot,
    },
    afterFault,
    afterRestore,
  });
}

function finish(evidence) {
  const failed = results.filter((r) => !r.ok).length;
  console.log("");
  console.log(`== 结果：${results.length - failed}/${results.length} PASS，${failed} FAIL ==`);
  if (evidence) {
    const outDir = path.join(ROOT, "experiments", "m4-ospf-mesh", "out");
    fs.mkdirSync(outDir, { recursive: true });
    const file = path.join(outDir, "acceptance.json");
    fs.writeFileSync(file, JSON.stringify({
      generatedAt: new Date().toISOString(),
      results,
      evidence,
    }, null, 2) + "\n");
    console.log(`证据：${file}`);
  }
  if (failed > 0) process.exitCode = 1;
}

main().catch((e) => {
  check("验收脚本异常", false, e && e.stack ? e.stack : String(e));
  finish(null);
});
