#!/usr/bin/env node
"use strict";
// M4 第二个故障用例：静默黑洞（接口不 down，两端 tc loss 100%）。
// 验证 OSPF 通过 dead timer 发现故障并切换，也验证 fault-ctl 的 tc 清理。
// 用法：node experiments/m4-ospf-mesh/scripts/blackhole.js

const fs = require("fs");
const path = require("path");
const { spawnSync } = require("child_process");

const ROOT = path.join(__dirname, "..", "..", "..");
const OUT = path.join(__dirname, "..", "out");
const BASE_TOPOLOGY = path.join(__dirname, "..", "topology", "ospf-mesh.json");
const TEMP_TOPOLOGY = path.join(OUT, "ospf-blackhole.json");
fs.mkdirSync(OUT, { recursive: true });
const doc = JSON.parse(fs.readFileSync(BASE_TOPOLOGY, "utf8"));
doc.failover.fault.type = "blackhole";
fs.writeFileSync(TEMP_TOPOLOGY, JSON.stringify(doc, null, 2) + "\n");

process.env.TOPOLOGY = TEMP_TOPOLOGY;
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
    try { if (predicate()) return { ok: true, ms: Date.now() - start }; } catch (e) {}
    await sleep(intervalMs || 100);
  }
  return { ok: false, ms: Date.now() - start };
}
function nextHopOf(pathObj, index) {
  const next = pathObj && pathObj.hops ? pathObj.hops[index + 1] : null;
  return next ? topology.nodeAddress(next.node, next.ingress_link) : null;
}

async function main() {
  console.log("== M4 静默黑洞用例（tc loss 100%，接口保持 up）==");
  const ready = runtime.ensureReady({ checkOnly: false, ping: true, traceroute: true, ospf_timeout_ms: 30000 });
  check("OSPF/主路径就绪", ready.ok, ready.ok ? "ok" : (ready.errors || []).join("; "));
  if (!ready.ok) return finish(null);

  const fault = topology.fault();
  check("fault 类型为 blackhole", fault && fault.type === "blackhole", fault ? fault.type : "无");
  const primary = topology.path("a_to_b");
  const alt = topology.alternatePath("a_to_b");
  const destination = topology.destinationIp("a_to_b");
  const r1 = topology.nodeContainer("r1");
  const primaryNext = nextHopOf(primary, 0);
  const altNext = nextHopOf(alt, 0);
  check("基线 r1 指向主路径", frr.routeVia(r1, destination) === primaryNext,
    `${frr.routeVia(r1, destination) || "未学到"}`);

  let evidence = null;
  try {
    const down = faultAgent.down(fault.id);
    check("黑洞下发", down.ok && down.applied && down.applied.length >= 2,
      down.ok ? down.applied.map((e) => `${e.container}/${e.iface}`).join(", ") : down.error);
    if (!down.ok) return finish(null);

    const statusDown = faultAgent.status(fault.id);
    check("status 检测 blackhole", statusDown.ok && statusDown.down === true,
      `${statusDown.detected}`);
    const cross = spawnSync(process.execPath, ["scripts/fault-ctl.js", "status"], {
      cwd: ROOT,
      encoding: "utf8",
      env: Object.assign({}, process.env, { TOPOLOGY: TEMP_TOPOLOGY }),
    });
    check("status 跨进程可检测 blackhole",
      cross.status === 0 && /"down":\s*true/.test(cross.stdout || ""),
      cross.status === 0 ? (cross.stdout || "").trim().split("\n").slice(-2).join(" ") : (cross.stderr || "failed"));

    const routeWait = await waitFor(() => frr.routeVia(r1, destination) === altNext, 10000, 100);
    check("OSPF 通过 dead timer 切到备路径", routeWait.ok, `${routeWait.ms}ms`);
    const pingWait = await waitFor(
      () => runtime.pingPath("a_to_b", { count: 1, wait: 1 }).ok, 10000, 200);
    check("黑洞后业务恢复", pingWait.ok, `${pingWait.ms}ms`);
    const trace = runtime.traceroutePath("a_to_b", { path: alt });
    check("黑洞后 traceroute 走备路径", trace.ok, trace.ok ? alt.hops.map((h) => h.node).join(" -> ") : trace.error);

    evidence = {
      fault,
      down,
      statusDown,
      routeWaitMs: routeWait.ms,
      pingWaitMs: pingWait.ms,
      routeViaR1: frr.routeVia(r1, destination),
      traceroute: trace,
    };
  } finally {
    const up = faultAgent.up(fault.id);
    check("黑洞清理", up.ok, up.ok ? "ok" : up.error);
    const statusUp = faultAgent.status(fault.id);
    check("清理后 status.down=false", statusUp.ok && statusUp.down === false,
      statusUp.detected || "");
    const restore = await waitFor(() => frr.routeVia(r1, destination) === primaryNext, 15000, 200);
    check("清理后路由回主路径", restore.ok, `${restore.ms}ms`);
    if (evidence) {
      evidence.restoreMs = restore.ms;
      evidence.statusUp = statusUp;
    }
  }

  return finish(evidence);
}

function finish(evidence) {
  const failed = results.filter((r) => !r.ok).length;
  console.log("");
  console.log(`== 结果：${results.length - failed}/${results.length} PASS，${failed} FAIL ==`);
  if (evidence) {
    const file = path.join(OUT, "blackhole.json");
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
  check("黑洞脚本异常", false, e && e.stack ? e.stack : String(e));
  try { faultAgent.resetAll(); } catch (err) {}
  finish(null);
});
