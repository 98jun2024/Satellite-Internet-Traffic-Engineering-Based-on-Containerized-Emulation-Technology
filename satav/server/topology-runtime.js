"use strict";
// topology-runtime：把 topology 声明落到容器里（静态路由、ip_forward）并做可执行验证。
// link-agent.init()、scripts/topology-apply.js、scripts/m1-acceptance.js 共用，避免三处各写一套。

const { execFileSync } = require("child_process");
const topology = require("./topology");
const frr = require("./frr");

function run(cmd, args, timeoutMs) {
  try {
    const out = execFileSync(cmd, args, {
      encoding: "utf8",
      timeout: timeoutMs || 4000,
      stdio: ["ignore", "pipe", "pipe"],
    });
    return { ok: true, out: String(out).trim(), err: null };
  } catch (e) {
    const out = e && e.stdout ? String(e.stdout).trim() : "";
    const err = e && e.stderr ? String(e.stderr).trim() : String((e && e.message) || "");
    return { ok: false, out, err };
  }
}

function docker(container, argv, timeoutMs) {
  return run("docker", ["exec", container, ...argv], timeoutMs);
}

function dockerNames() {
  const r = run("docker", ["ps", "--format", "{{.Names}}"], 4000);
  if (!r.ok) return null;
  return r.out.split(/\r?\n/).map((s) => s.trim()).filter(Boolean);
}

function parsePing(text) {
  const src = String(text || "");
  const loss = /(\d+(?:\.\d+)?)%\s*packet loss/i.exec(src);
  const rtt = /=\s*([\d.]+)\/([\d.]+)\/([\d.]+)\/([\d.]+)\s*ms/.exec(src);
  return {
    loss_pct: loss ? Number(loss[1]) : null,
    avg_ms: rtt ? Number(rtt[2]) : null,
    min_ms: rtt ? Number(rtt[1]) : null,
    max_ms: rtt ? Number(rtt[3]) : null,
  };
}

function checkNodes() {
  const running = dockerNames();
  if (!running) {
    return { ok: false, error: "无法访问 docker（daemon 未启动或当前用户不在 docker 组）", nodes: [] };
  }
  const doc = topology.get().doc;
  const nodes = Object.entries(doc.nodes).map(([name, node]) => ({
    name,
    container: node.container,
    running: running.includes(node.container),
  }));
  return { ok: nodes.every((n) => n.running), nodes, error: null };
}

function checkInterfaces() {
  const doc = topology.get().doc;
  topology.clearCache();
  const items = [];
  for (const [name, node] of Object.entries(doc.nodes)) {
    for (const [link, iface] of Object.entries(node.interfaces)) {
      const actual = topology.resolveIface(node.container, iface.address);
      items.push({
        node: name,
        container: node.container,
        link,
        address: iface.address,
        iface: actual,
        ok: Boolean(actual),
      });
    }
  }
  return { ok: items.every((i) => i.ok), items };
}

function checkForwarding(options) {
  const checkOnly = Boolean(options && options.checkOnly);
  const items = [];
  for (const node of topology.routerNodes()) {
    let read = docker(node.container, ["cat", "/proc/sys/net/ipv4/ip_forward"]);
    if (!checkOnly && (!read.ok || read.out.trim() !== "1")) {
      docker(node.container, ["sh", "-c", "echo 1 > /proc/sys/net/ipv4/ip_forward"]);
      read = docker(node.container, ["cat", "/proc/sys/net/ipv4/ip_forward"]);
    }
    items.push({
      node: node.name,
      container: node.container,
      ip_forward: read.ok ? read.out.trim() : null,
      ok: read.ok && read.out.trim() === "1",
    });
  }
  return { ok: items.length > 0 && items.every((i) => i.ok), items };
}

function routeStatus(route) {
  const state = docker(route.container, ["ip", "-4", "route", "show", route.destination]);
  const text = state.ok ? state.out : "";
  return {
    node: route.node,
    container: route.container,
    destination: route.destination,
    via: route.via,
    present: text.includes(`via ${route.via}`),
    output: text,
    ok: state.ok && text.includes(`via ${route.via}`),
  };
}

function checkRoutes(options) {
  const checkOnly = Boolean(options && options.checkOnly);
  const items = [];
  for (const route of topology.routeEntries()) {
    if (!checkOnly) {
      // replace 幂等：容器重启或重复执行都不会报 “File exists”
      docker(route.container, ["ip", "route", "replace", route.destination, "via", route.via]);
    }
    items.push(routeStatus(route));
  }
  return { ok: items.every((i) => i.ok), items };
}

function pingPath(direction, options) {
  const opts = options || {};
  const p = topology.path(direction);
  if (!p) return { ok: false, error: `unknown path ${direction}` };
  const from = topology.nodeContainer(p.from);
  const dst = topology.destinationIp(direction);
  const count = opts.count || 5;
  const wait = opts.wait || 2;
  const interval = opts.interval || 0.2;
  const r = docker(from, ["ping", "-c", String(count), "-W", String(wait), "-i", String(interval), dst], opts.timeoutMs || 15000);
  const parsed = parsePing(r.out);
  // 就绪检查只要求“路径可达”（至少一个回包），不要求零丢包：
  // 容器刚启动时首个 ARP/ICMP 可能丢 1 个，不能用它判定链路断开。
  const reachable = parsed.loss_pct !== null && parsed.loss_pct < 100;
  return Object.assign({
    ok: reachable,
    direction,
    from,
    to: dst,
    output: r.out,
    error: reachable ? null : (r.err || "ping_failed"),
  }, parsed);
}

function traceroutePath(direction, options) {
  const opts = options || {};
  const p = opts.path || topology.path(direction);
  if (!p) return { ok: false, error: `unknown path ${direction}` };
  const from = topology.nodeContainer(p.from);
  const dst = topology.destinationIp(direction);
  const maxHops = p.hops.length + 2;
  const r = docker(from, [
    "traceroute", "-n", "-I", "-m", String(maxHops), "-w", "1", "-q", "1", dst,
  ], opts.timeoutMs || 20000);
  const output = r.out || "";
  const expected = p.hops.map((hop) => ({
    node: hop.node,
    address: topology.nodeAddress(hop.node, hop.ingress_link),
  }));
  const missing = expected.filter((e) => e.address && !output.includes(e.address));
  const reachedDestination = output.split(/\r?\n/).some((line) => line.includes(dst));
  return {
    // 某些 traceroute 版本在部分探测超时时仍返回非 0；只要预期 hop 都出现就算通过。
    ok: missing.length === 0 && output.length > 0,
    direction,
    from,
    to: dst,
    output,
    expected,
    missing,
    reached_destination: reachedDestination,
    error: (missing.length === 0 && output.length > 0) ? null : (r.err || "traceroute_failed"),
  };
}

function qdiscShow(direction) {
  let target = null;
  try {
    target = topology.resolveImpairIface(direction);
  } catch (e) {
    return { ok: false, direction, error: e.message, output: "" };
  }
  if (!target) {
    return { ok: false, direction, error: "iface_not_found", output: "" };
  }
  const r = docker(target.container, ["tc", "-s", "qdisc", "show", "dev", target.iface], 4000);
  return {
    ok: r.ok,
    direction,
    node: target.node,
    container: target.container,
    link: target.link,
    iface: target.iface,
    output: r.out,
    error: r.ok ? null : (r.err || "tc_failed"),
  };
}

// 一次完整就绪检查：节点 -> 接口映射 -> 转发 -> OSPF/静态路由 -> 连通性 -> 路径。
function ensureReady(options) {
  const opts = options || {};
  const errors = [];
  let topo = null;
  try {
    topo = topology.describe();
  } catch (e) {
    return { ok: false, errors: [`topology: ${e.message}`], topology: null };
  }
  const routing = topology.routingOf(topo.doc);

  const nodes = checkNodes();
  if (!nodes.ok) errors.push(nodes.error || "节点未全部运行");

  const interfaces = nodes.ok ? checkInterfaces() : { ok: false, items: [] };
  if (!interfaces.ok) errors.push("接口映射失败（容器未启动或 IP 未配置）");

  const forwarding = nodes.ok ? checkForwarding({ checkOnly: opts.checkOnly }) : { ok: false, items: [] };
  if (!forwarding.ok) errors.push("路由器 ip_forward 未开启");

  let ospf = null;
  if (nodes.ok && routing === "ospf") {
    try {
      ospf = opts.checkOnly
        ? frr.check({ timeout_ms: opts.ospf_timeout_ms })
        : frr.apply({ timeout_ms: opts.ospf_timeout_ms || 30000 });
    } catch (e) {
      ospf = { ok: false, error: e.message, items: [], routes: [] };
    }
    if (!ospf.ok) errors.push(ospf.error || "OSPF 邻居/主路径未就绪");
  }

  const routes = nodes.ok ? checkRoutes({ checkOnly: opts.checkOnly }) : { ok: false, items: [] };
  if (!routes.ok) errors.push(routing === "ospf" ? "端点静态路由未生效" : "静态路由未生效");

  const ping = opts.ping === false || !nodes.ok ? null : pingPath("a_to_b", { count: 5 });
  if (ping && !ping.ok) errors.push("sender -> receiver ping 不通");

  const traceroute = opts.traceroute === false || !nodes.ok
    ? null
    : traceroutePath("a_to_b");
  if (traceroute && !traceroute.ok) errors.push("traceroute 未经过预期中间节点");

  return {
    ok: errors.length === 0,
    topology: { id: topo.id, file: topo.file, sha256: topo.sha256, routing },
    checks: { nodes, interfaces, forwarding, ospf, routes, ping, traceroute },
    errors,
  };
}

function checkOspf(options) {
  return frr.check(options);
}

function applyOspf(options) {
  return frr.apply(options);
}

function ospfSnapshot() {
  return frr.snapshot();
}

module.exports = {
  run,
  docker,
  dockerNames,
  parsePing,
  checkNodes,
  checkInterfaces,
  checkForwarding,
  checkRoutes,
  routeStatus,
  pingPath,
  traceroutePath,
  qdiscShow,
  ensureReady,
  checkOspf,
  applyOspf,
  ospfSnapshot,
};
