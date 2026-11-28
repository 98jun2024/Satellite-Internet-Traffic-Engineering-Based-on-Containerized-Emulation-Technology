"use strict";
// FRR/OSPF 运行时：vtysh 查询、接口级 p2p/cost/timer 下发、邻居 Full 校验。
// 接口名按拓扑地址反查，和 tc/抓包使用同一套解析逻辑（server/topology.js）。

const { execFileSync } = require("child_process");
const topology = require("./topology");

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

function sleepSync(ms) {
  try {
    Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
  } catch (e) {
    const end = Date.now() + ms;
    while (Date.now() < end) {}
  }
}

function vtysh(container, commands, timeoutMs) {
  const args = ["exec", container, "vtysh"];
  for (const command of commands) args.push("-c", command);
  return run("docker", args, timeoutMs);
}

// 解析 `show ip ospf neighbor`：
//   Neighbor ID  Pri State  Up Time  Dead Time Address  Interface ...
//   10.10.255.2    1 Full/- 6.1s     0.8s      10.10.7.3 eth1:10.10.7.2 ...
function parseNeighbors(text) {
  const out = [];
  for (const raw of String(text || "").split(/\r?\n/)) {
    const line = raw.trim();
    if (!line || line.startsWith("Neighbor") || line.startsWith("-")) continue;
    const parts = line.split(/\s+/);
    if (parts.length < 7) continue;
    const state = parts[2] || "";
    out.push({
      id: parts[0],
      priority: Number(parts[1]),
      state,
      up: parts[3],
      dead: parts[4],
      address: parts[5],
      interface: String(parts[6] || "").split(":")[0] || null,
      full: /^Full/.test(state),
    });
  }
  return out;
}

function neighbors(container, timeoutMs) {
  const r = vtysh(container, ["show ip ospf neighbor"], timeoutMs);
  if (!r.ok) return { ok: false, error: r.err || "vtysh_failed", items: [] };
  return { ok: true, error: null, items: parseNeighbors(r.out), output: r.out };
}

function fullCount(container, timeoutMs) {
  const n = neighbors(container, timeoutMs);
  return n.ok ? n.items.filter((item) => item.full).length : 0;
}

// 用 `ip route get` 查询实际转发下一跳：`ip route show <host>` 只匹配精确前缀，
// 查 10.10.6.10 时不会返回 10.10.6.0/24 的 OSPF 路由。
function routeVia(container, destination, timeoutMs) {
  const r = docker(container, ["ip", "route", "get", destination], timeoutMs);
  if (!r.ok) return null;
  const m = /\bvia\s+([0-9.]+)/.exec(r.out);
  return m ? m[1] : null;
}

function routeText(container, timeoutMs) {
  const r = docker(container, ["ip", "-4", "route", "show"], timeoutMs);
  return r.ok ? r.out : null;
}

function ospfRouteText(container, timeoutMs) {
  const r = vtysh(container, ["show ip ospf route"], timeoutMs);
  return r.ok ? r.out : null;
}

function ospfInterfaceText(container, iface, timeoutMs) {
  const r = vtysh(container,
    iface ? ["show ip ospf interface", iface] : ["show ip ospf interface"], timeoutMs);
  return r.ok ? r.out : null;
}

// 逐接口下发的 vtysh 命令：p2p + cost + minimal dead（默认 250ms/1s）。
// 如果拓扑给了非 minimal 的 timer，则回退到 hello-interval/dead-interval（秒）。
function buildInterfaceCommands(iface, cost, options) {
  const o = options || {};
  const helloMs = Number(o.hello_ms) > 0 ? Number(o.hello_ms) : 250;
  const deadMs = Number(o.dead_ms) > 0 ? Number(o.dead_ms) : 1000;
  const multiplier = Number(o.dead_multiplier) > 0
    ? Number(o.dead_multiplier)
    : Math.round(deadMs / helloMs);
  const minimal = multiplier >= 3 && multiplier <= 20 &&
    Math.abs(deadMs - helloMs * multiplier) <= 1;
  const commands = [
    "configure terminal",
    `interface ${iface}`,
    "ip ospf network point-to-point",
    `ip ospf cost ${Number(cost) || 10}`,
  ];
  if (minimal) {
    commands.push(`ip ospf dead-interval minimal hello-multiplier ${multiplier}`);
  } else {
    commands.push(`ip ospf hello-interval ${Math.max(1, Math.round(helloMs / 1000))}`);
    commands.push(`ip ospf dead-interval ${Math.max(2, Math.round(deadMs / 1000))}`);
  }
  return { commands, minimal, multiplier };
}

function applyInterface(container, iface, cost, options) {
  const plan = buildInterfaceCommands(iface, cost, options);
  const r = vtysh(container, plan.commands, 6000);
  return { ok: r.ok, commands: plan.commands, error: r.ok ? null : (r.err || "vtysh_failed") };
}

function expectedNeighbors() {
  const doc = topology.get().doc;
  const out = [];
  for (const node of topology.routerNodes()) {
    out.push({
      name: node.name,
      container: node.container,
      expected: topology.routerNeighborCount(node.name),
    });
  }
  return out;
}

// 等待所有 router 的 Full 邻居数达到拓扑度数。
function waitForFull(options) {
  const o = options || {};
  const timeoutMs = o.timeout_ms || 30000;
  const started = Date.now();
  let last = [];
  while (Date.now() - started <= timeoutMs) {
    last = expectedNeighbors().map((item) => {
      const n = neighbors(item.container);
      const full = n.ok ? n.items.filter((x) => x.full).length : 0;
      return Object.assign({}, item, {
        full,
        ok: n.ok && full >= item.expected,
        error: n.ok ? null : n.error,
      });
    });
    if (last.every((item) => item.ok)) {
      return { ok: true, elapsed_ms: Date.now() - started, items: last };
    }
    sleepSync(o.interval_ms || 250);
  }
  return {
    ok: false,
    elapsed_ms: Date.now() - started,
    items: last,
    error: "ospf_neighbors_not_full",
  };
}

// 接口级配置：删除 Docker 默认路由，解析 link -> iface，下发 p2p/cost/timer。
function apply(options) {
  const o = options || {};
  const doc = topology.get().doc;
  if (topology.routingOf(doc) !== "ospf") {
    return { ok: true, skipped: true, routers: [], errors: [] };
  }
  const cfg = topology.ospfConfig();
  const routers = [];
  const errors = [];
  // 端点也不要保留 Docker 默认网关，避免流量从宿主机旁路；端点自己的显式路由在 routes 里。
  for (const node of Object.values(doc.nodes)) {
    if (node.role === "router") continue;
    docker(node.container, ["ip", "route", "del", "default"], 3000);
  }
  for (const node of topology.routerNodes()) {
    const item = {
      name: node.name,
      container: node.container,
      interfaces: [],
      defaultRouteRemoved: false,
    };
    const del = docker(node.container, ["ip", "route", "del", "default"], 3000);
    item.defaultRouteRemoved = del.ok;
    for (const [link, iface] of Object.entries(node.interfaces || {})) {
      const actual = topology.resolveIface(node.container, iface.address, { refresh: true });
      if (!actual) {
        const error = `iface_not_found:${link}/${iface.address}`;
        item.interfaces.push({ link, address: iface.address, iface: null, ok: false, error });
        errors.push(`${node.name}: ${error}`);
        continue;
      }
      const cost = topology.interfaceCost(node.name, link);
      const applied = applyInterface(node.container, actual, cost, {
        hello_ms: cfg.hello_ms,
        dead_ms: cfg.dead_ms,
        dead_multiplier: cfg.dead_multiplier,
      });
      item.interfaces.push({
        link,
        address: iface.address,
        iface: actual,
        cost,
        ok: applied.ok,
        error: applied.error,
      });
      if (!applied.ok) errors.push(`${node.name}/${actual}: ${applied.error}`);
    }
    routers.push(item);
  }

  if (errors.length && o.continue_on_error !== true) {
    return { ok: false, error: "ospf_apply_failed", routers, errors };
  }

  const waited = o.wait === false
    ? { ok: true, skipped: true, items: [] }
    : waitForFull({ timeout_ms: o.timeout_ms || 30000 });
  return {
    ok: waited.ok && errors.length === 0,
    error: waited.ok ? (errors[0] || null) : waited.error,
    elapsed_ms: waited.elapsed_ms || null,
    routers,
    neighbors: waited.items,
    errors,
  };
}

// 检查 OSPF 邻居 + 主路径每个 router 的下一跳。
function check(options) {
  const o = options || {};
  const doc = topology.get().doc;
  if (topology.routingOf(doc) !== "ospf") {
    return { ok: true, skipped: true, items: [], routes: [] };
  }
  const items = expectedNeighbors().map((item) => {
    const n = neighbors(item.container);
    const full = n.ok ? n.items.filter((x) => x.full).length : 0;
    return Object.assign({}, item, {
      full,
      ok: n.ok && full >= item.expected,
      error: n.ok ? null : n.error,
      neighbors: n.items || [],
    });
  });

  const path = topology.path("a_to_b");
  const destination = topology.destinationIp("a_to_b");
  const routes = [];
  if (path) {
    for (let i = 0; i < path.hops.length; i++) {
      const hop = path.hops[i];
      const container = topology.nodeContainer(hop.node);
      let expectedVia = null;
      if (i < path.hops.length - 1) {
        const nextHop = path.hops[i + 1];
        expectedVia = topology.nodeAddress(nextHop.node, nextHop.ingress_link);
      } else {
        // 最后一跳是 receiver 的直连网段，不要求 via。
        expectedVia = null;
      }
      if (!expectedVia) continue;
      const via = routeVia(container, destination, o.timeout_ms || 3000);
      routes.push({
        node: hop.node,
        container,
        destination,
        expectedVia,
        via,
        ok: via === expectedVia,
      });
    }
  }

  return {
    ok: items.every((item) => item.ok) && routes.every((item) => item.ok),
    items,
    routes,
    errors: items.filter((item) => !item.ok).map((item) => `${item.name}: neighbors ${item.full}/${item.expected}`)
      .concat(routes.filter((item) => !item.ok)
        .map((item) => `${item.node}: route ${item.destination} via ${item.via || "none"} != ${item.expectedVia}`)),
  };
}

function snapshot() {
  const doc = topology.get().doc;
  if (topology.routingOf(doc) !== "ospf") {
    return { routing: topology.routingOf(doc), routers: [] };
  }
  const routers = [];
  for (const node of topology.routerNodes()) {
    const n = neighbors(node.container);
    routers.push({
      name: node.name,
      container: node.container,
      router_id: topology.routerId(node.name),
      neighbors: n.items || [],
      neighborsText: n.output || null,
      routesText: routeText(node.container),
      ospfRoutesText: ospfRouteText(node.container),
      ospfInterfaceText: ospfInterfaceText(node.container),
      error: n.ok ? null : n.error,
    });
  }
  return {
    routing: "ospf",
    ospf: topology.ospfConfig(),
    routers,
  };
}

module.exports = {
  run,
  docker,
  vtysh,
  parseNeighbors,
  neighbors,
  fullCount,
  routeVia,
  routeText,
  ospfRouteText,
  ospfInterfaceText,
  applyInterface,
  buildInterfaceCommands,
  waitForFull,
  apply,
  check,
  snapshot,
  sleepSync,
};
