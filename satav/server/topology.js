"use strict";
// topology：容器后端的拓扑单一事实源。
// 解析顺序：experiments/*/experiment.json（按 id 匹配）→ 旧布局 topology/<id>.json
// → 显式路径 TOPOLOGY=/abs/path.json；TOPOLOGY 缺省 chain-1。
//
// 设计约定（M1 起固定，M2 加 router 时不改结构）：
//   - nodes.interfaces 按“链路名”记录地址，不记录 ethN；接口名在运行时按 IP 反查，
//     避免多网络容器的 eth0/eth1 顺序变化把 tc 加反。
//   - paths 描述完整逐跳路径，只用于报告/状态；
//   - impairment 描述“每个方向唯一的注入点”，link-agent 只对它执行 tc。
//     文档 M2 要求同一实验只在一个 hop 注入损伤，路径与注入点必须分开。

const fs = require("fs");
const nodePath = require("path");
const crypto = require("crypto");
const { execFileSync } = require("child_process");

const ROOT = nodePath.join(__dirname, "..");
const TOPOLOGY_DIR = nodePath.join(ROOT, "topology");
const EXPERIMENTS_DIR = nodePath.join(ROOT, "experiments");
const DEFAULT_ID = "chain-1";
const DIRECTIONS = ["a_to_b", "b_to_a"];
const ROUTINGS = ["static", "ospf"];

const cache = new Map(); // file -> loaded topology
const ifaceCache = new Map(); // container|address -> iface

function assert(cond, message) {
  if (!cond) throw new Error(message);
}

function ipToInt(ip) {
  const parts = String(ip).split(".");
  assert(parts.length === 4, `非法 IPv4 地址：${ip}`);
  let value = 0;
  for (const part of parts) {
    const n = Number(part);
    assert(Number.isInteger(n) && n >= 0 && n <= 255, `非法 IPv4 地址：${ip}`);
    value = (value * 256) + n;
  }
  return value >>> 0;
}

function isIpv4(value) {
  try {
    ipToInt(value);
    return true;
  } catch (e) {
    return false;
  }
}

function parseCidr(cidr) {
  const m = /^([0-9.]+)\/(\d{1,2})$/.exec(String(cidr || ""));
  assert(m, `非法 CIDR：${cidr}`);
  const bits = Number(m[2]);
  assert(bits >= 0 && bits <= 32, `非法 CIDR 前缀：${cidr}`);
  return { base: ipToInt(m[1]), bits, baseText: m[1] };
}

function inSubnet(ip, cidr) {
  if (!isIpv4(ip)) return false;
  const { base, bits } = parseCidr(cidr);
  const mask = bits === 0 ? 0 : (0xffffffff << (32 - bits)) >>> 0;
  return ((ipToInt(ip) & mask) >>> 0) === ((base & mask) >>> 0);
}

// 扫描 experiments/*/experiment.json，建立 topology id -> 实验目录/compose 的映射。
function listExperiments() {
  let entries = [];
  try {
    entries = fs.readdirSync(EXPERIMENTS_DIR, { withFileTypes: true });
  } catch (e) {
    return [];
  }
  const out = [];
  for (const entry of entries) {
    if (!entry.isDirectory()) continue;
    const dir = nodePath.join(EXPERIMENTS_DIR, entry.name);
    try {
      const manifest = JSON.parse(
        fs.readFileSync(nodePath.join(dir, "experiment.json"), "utf8")
      );
      out.push({ dir, manifest });
    } catch (e) {
      // 没有 experiment.json 的目录忽略
    }
  }
  return out;
}

// 返回 { id, name, dir, topology, compose }；找不到返回 null。
function experimentInfo(name) {
  const value = String(name || process.env.TOPOLOGY || DEFAULT_ID);

  // 显式路径：TOPOLOGY=/abs/path/chain-1.json
  if (value.includes("/") || value.includes("\\")) {
    const topology = nodePath.isAbsolute(value) ? value : nodePath.resolve(ROOT, value);
    return {
      id: nodePath.basename(topology, ".json"),
      name: nodePath.basename(topology, ".json"),
      dir: nodePath.dirname(topology),
      topology,
      compose: fs.existsSync(nodePath.join(ROOT, "docker-compose.yml"))
        ? nodePath.join(ROOT, "docker-compose.yml")
        : null,
    };
  }

  const id = value.endsWith(".json") ? value.slice(0, -5) : value;
  for (const experiment of listExperiments()) {
    const manifest = experiment.manifest;
    if (manifest.id !== id) continue;
    return {
      id: manifest.id,
      name: manifest.name || manifest.id,
      dir: experiment.dir,
      topology: nodePath.resolve(experiment.dir, manifest.topology),
      compose: manifest.compose
        ? nodePath.resolve(experiment.dir, manifest.compose)
        : null,
    };
  }

  // 兼容旧布局：根目录 topology/<id>.json
  const legacy = nodePath.join(TOPOLOGY_DIR, `${id}.json`);
  if (fs.existsSync(legacy)) {
    return {
      id,
      name: id,
      dir: ROOT,
      topology: legacy,
      compose: fs.existsSync(nodePath.join(ROOT, "docker-compose.yml"))
        ? nodePath.join(ROOT, "docker-compose.yml")
        : null,
    };
  }
  return null;
}

function composeFile(name) {
  const info = experimentInfo(name);
  return info ? info.compose : null;
}

function resolveFile(name) {
  const info = experimentInfo(name);
  if (info && info.topology) return info.topology;
  const value = String(name || DEFAULT_ID);
  if (value.endsWith(".json")) {
    return nodePath.resolve(ROOT, value);
  }
  return nodePath.join(TOPOLOGY_DIR, `${value}.json`);
}

function sha256(text) {
  return crypto.createHash("sha256").update(text).digest("hex");
}

function validate(doc, file) {
  assert(doc && typeof doc === "object" && !Array.isArray(doc), `拓扑必须是 JSON 对象：${file}`);
  assert(typeof doc.id === "string" && doc.id.trim(), "拓扑缺少 id");
  assert(doc.networks && typeof doc.networks === "object", "拓扑缺少 networks");
  assert(doc.nodes && typeof doc.nodes === "object", "拓扑缺少 nodes");
  assert(doc.paths && typeof doc.paths === "object", "拓扑缺少 paths");
  const routing = doc.routing === undefined ? "static" : doc.routing;
  assert(ROUTINGS.includes(routing), `拓扑 routing 非法：${doc.routing}`);
  assert(doc.impairment === undefined ||
    (doc.impairment && typeof doc.impairment === "object"), "impairment 定义非法");
  if (routing === "static") {
    assert(doc.impairment && typeof doc.impairment === "object", "拓扑缺少 impairment");
  }
  if (routing === "ospf" && doc.ospf !== undefined) {
    assert(doc.ospf && typeof doc.ospf === "object" && !Array.isArray(doc.ospf),
      "ospf 配置必须是对象");
    if (doc.ospf.maximum_paths !== undefined) {
      const n = Number(doc.ospf.maximum_paths);
      assert(Number.isInteger(n) && n >= 1, `ospf.maximum_paths 非法：${doc.ospf.maximum_paths}`);
    }
    for (const key of ["hello_ms", "dead_ms", "dead_multiplier"]) {
      if (doc.ospf[key] !== undefined) {
        const n = Number(doc.ospf[key]);
        assert(Number.isFinite(n) && n > 0, `ospf.${key} 非法：${doc.ospf[key]}`);
      }
    }
  }
  if (doc.diagram !== undefined) {
    assert(Array.isArray(doc.diagram) && doc.diagram.length > 0, "diagram 必须是非空字符串数组");
    for (const line of doc.diagram) {
      assert(typeof line === "string" && line.length > 0, "diagram 每行必须是非空字符串");
    }
  }
  assert(doc.captures && typeof doc.captures === "object", "拓扑缺少 captures");
  if (doc.udp_port !== undefined) {
    const port = Number(doc.udp_port);
    assert(Number.isInteger(port) && port > 0 && port < 65536, `udp_port 非法：${doc.udp_port}`);
  }

  // 链路：网段 + 网关必须在网段内
  for (const [link, net] of Object.entries(doc.networks)) {
    assert(net && typeof net === "object", `网络 ${link} 定义非法`);
    parseCidr(net.subnet);
    assert(isIpv4(net.gateway), `网络 ${link} 的 gateway 非法`);
    assert(inSubnet(net.gateway, net.subnet), `网络 ${link} 的 gateway ${net.gateway} 不在 ${net.subnet}`);
  }

  // 节点：容器名唯一、地址在对应网段内、同一链路地址唯一
  const containers = new Map();
  const addressOwners = new Map(); // link|address -> node
  const routerIds = new Map(); // router_id -> node
  for (const [name, node] of Object.entries(doc.nodes)) {
    assert(node && typeof node === "object", `节点 ${name} 定义非法`);
    assert(typeof node.container === "string" && node.container, `节点 ${name} 缺少 container`);
    assert(!containers.has(node.container), `容器名重复：${node.container}`);
    containers.set(node.container, name);
    assert(node.interfaces && Object.keys(node.interfaces).length > 0, `节点 ${name} 没有接口`);
    if (node.role !== undefined) {
      assert(["endpoint", "router"].includes(node.role), `节点 ${name} 的 role 非法`);
    }
    if (routing === "ospf" && node.role === "router") {
      assert(typeof node.router_id === "string" && isIpv4(node.router_id),
        `OSPF 路由器 ${name} 缺少合法 router_id`);
      assert(!routerIds.has(node.router_id),
        `router_id 重复：${node.router_id}（${routerIds.get(node.router_id)} 和 ${name}）`);
      routerIds.set(node.router_id, name);
    }
    for (const [link, iface] of Object.entries(node.interfaces)) {
      assert(doc.networks[link], `节点 ${name} 引用了不存在的链路 ${link}`);
      assert(iface && isIpv4(iface.address), `节点 ${name} 在 ${link} 上的地址非法`);
      assert(inSubnet(iface.address, doc.networks[link].subnet),
        `节点 ${name} 地址 ${iface.address} 不在 ${link} 的 ${doc.networks[link].subnet}`);
      assert(iface.address !== doc.networks[link].gateway,
        `节点 ${name} 地址 ${iface.address} 与 ${link} 网关冲突`);
      if (iface.cost !== undefined) {
        assert(Number.isInteger(iface.cost) && iface.cost > 0,
          `节点 ${name} 在 ${link} 上的 cost 非法：${iface.cost}`);
      }
      const key = `${link}|${iface.address}`;
      assert(!addressOwners.has(key), `${link} 上地址 ${iface.address} 被 ${addressOwners.get(key)} 和 ${name} 重复使用`);
      addressOwners.set(key, name);
    }
    if (node.role === "router") {
      assert(Object.keys(node.interfaces).length >= 2, `路由器 ${name} 至少需要两个接口`);
    }
  }

  const addressOf = (nodeName, link) => {
    const node = doc.nodes[nodeName];
    const iface = node && node.interfaces[link];
    return iface ? iface.address : null;
  };

  // 路径：首尾节点与逐跳链路必须闭合；中间 hop 必须是 router
  for (const direction of DIRECTIONS) {
    const p = doc.paths[direction];
    assert(p && typeof p === "object", `缺少路径 ${direction}`);
    assert(doc.nodes[p.from], `路径 ${direction} 的 from 节点不存在`);
    assert(doc.nodes[p.to], `路径 ${direction} 的 to 节点不存在`);
    assert(p.from !== p.to, `路径 ${direction} 的首尾节点相同`);
    assert(Array.isArray(p.hops) && p.hops.length > 0, `路径 ${direction} 至少需要一个 hop`);
    let previousEgress = null;
    let previousNode = null;
    for (let i = 0; i < p.hops.length; i++) {
      const hop = p.hops[i];
      assert(hop && doc.nodes[hop.node], `路径 ${direction} 的 hop ${i} 节点不存在`);
      const node = doc.nodes[hop.node];
      assert(node.role === "router", `路径 ${direction} 的 hop ${i} 不是 router`);
      if (previousNode !== null) assert(previousNode !== hop.node, `路径 ${direction} 存在重复 hop ${hop.node}`);
      assert(doc.networks[hop.ingress_link], `路径 ${direction} hop ${i} 的 ingress_link 不存在`);
      assert(doc.networks[hop.egress_link], `路径 ${direction} hop ${i} 的 egress_link 不存在`);
      assert(hop.ingress_link !== hop.egress_link, `路径 ${direction} hop ${i} 的入/出链路相同`);
      assert(node.interfaces[hop.ingress_link], `hop ${hop.node} 没有接入 ${hop.ingress_link}`);
      assert(node.interfaces[hop.egress_link], `hop ${hop.node} 没有接出 ${hop.egress_link}`);
      if (i === 0) {
        assert(addressOf(p.from, hop.ingress_link), `起点 ${p.from} 没有接入 ${hop.ingress_link}`);
      } else {
        assert(previousEgress === hop.ingress_link,
          `路径 ${direction} hop ${i} 的入口 ${hop.ingress_link} 与上一跳出口 ${previousEgress} 不一致`);
      }
      previousEgress = hop.egress_link;
      previousNode = hop.node;
    }
    assert(addressOf(p.to, previousEgress), `终点 ${p.to} 没有接入 ${previousEgress}`);
  }

  // 注入点：方向 -> 单跳；必须落在该方向的某个 hop 出口上。
  // OSPF 拓扑默认不做 tc 注入，impairment 可省略；静态路由拓扑仍强制。
  for (const direction of DIRECTIONS) {
    const imp = (doc.impairment || {})[direction];
    if (!imp) {
      assert(routing === "ospf", `缺少 ${direction} 的注入点`);
      continue;
    }
    assert(typeof imp === "object", `${direction} 注入点定义非法`);
    assert(doc.nodes[imp.node], `${direction} 注入点节点不存在`);
    assert(doc.nodes[imp.node].role === "router", `${direction} 注入点必须是 router`);
    assert(doc.nodes[imp.node].interfaces[imp.link], `${direction} 注入点 ${imp.node} 没有接口 ${imp.link}`);
    const matched = doc.paths[direction].hops.some(
      (hop) => hop.node === imp.node && hop.egress_link === imp.link
    );
    assert(matched, `${direction} 注入点 ${imp.node}/${imp.link} 不是该路径的出口链路`);
  }

  // 抓包点：必须有且只有一个端到端抓包；逐跳证据抓包必须落在路径节点上
  const e2e = Object.entries(doc.captures).filter(([, c]) => c && c.role === "end-to-end");
  assert(e2e.length === 1, "captures 必须包含且只包含一个 role=end-to-end 的抓包点");
  for (const [name, cap] of Object.entries(doc.captures)) {
    assert(cap && typeof cap === "object", `抓包点 ${name} 定义非法`);
    assert(doc.nodes[cap.node], `抓包点 ${name} 的节点不存在`);
    assert(doc.networks[cap.link], `抓包点 ${name} 的链路不存在`);
    assert(doc.nodes[cap.node].interfaces[cap.link], `抓包点 ${name} 的节点 ${cap.node} 没有接口 ${cap.link}`);
  }

  // 可选：逐跳抓包链与段映射（M2+）。M1 没有这两个字段。
  if (doc.captureChains !== undefined) {
    assert(doc.captureChains && typeof doc.captureChains === "object", "captureChains 必须是对象");
    for (const [direction, names] of Object.entries(doc.captureChains)) {
      assert(DIRECTIONS.includes(direction), `captureChains 方向非法：${direction}`);
      assert(Array.isArray(names) && names.length > 1, `captureChains.${direction} 至少需要两个抓包点`);
      for (const name of names) {
        assert(doc.captures[name], `captureChains.${direction} 引用了不存在的抓包点 ${name}`);
      }
    }
  }
  if (doc.hopSegments !== undefined) {
    assert(doc.hopSegments && typeof doc.hopSegments === "object", "hopSegments 必须是对象");
    for (const [direction, segments] of Object.entries(doc.hopSegments)) {
      assert(DIRECTIONS.includes(direction), `hopSegments 方向非法：${direction}`);
      assert(Array.isArray(segments) && segments.length > 0, `hopSegments.${direction} 不能为空`);
      const seen = new Set();
      for (const seg of segments) {
        assert(seg && typeof seg === "object", `hopSegments.${direction} 的段定义非法`);
        assert(doc.captures[seg.upstream], `hopSegments.${direction} 的 upstream 不存在：${seg.upstream}`);
        assert(doc.captures[seg.downstream], `hopSegments.${direction} 的 downstream 不存在：${seg.downstream}`);
        assert(seg.upstream !== seg.downstream, `hopSegments.${direction} 的 upstream/downstream 相同`);
        assert(doc.nodes[seg.node], `hopSegments.${direction} 的节点不存在：${seg.node}`);
        assert(doc.networks[seg.link], `hopSegments.${direction} 的链路不存在：${seg.link}`);
        assert(doc.nodes[seg.node].interfaces[seg.link],
          `hopSegments.${direction} 节点 ${seg.node} 没有接口 ${seg.link}`);
        if (seg.post_qdisc !== undefined) {
          assert(doc.captures[seg.post_qdisc], `hopSegments.${direction} 的 post_qdisc 不存在：${seg.post_qdisc}`);
        }
        if (seg.index !== undefined) {
          assert(!seen.has(seg.index), `hopSegments.${direction} 的 index 重复：${seg.index}`);
          seen.add(seg.index);
        }
        if (seg.injection) {
          const imp = doc.impairment[direction];
          assert(imp && imp.node === seg.node && imp.link === seg.link,
            `hopSegments.${direction} 的注入段与 impairment 不一致`);
        }
      }
    }
  }

  // 静态路由：via 必须是同一链路上另一节点的地址
  for (const route of doc.routes || []) {
    assert(route && doc.nodes[route.node], `路由的节点不存在：${route && route.node}`);
    parseCidr(route.destination);
    assert(isIpv4(route.via), `路由 ${route.node} -> ${route.destination} 的 via 非法`);
    const node = doc.nodes[route.node];
    const links = route.link ? [route.link] : Object.keys(node.interfaces);
    assert(links.every((link) => node.interfaces[link]), `路由 ${route.node} 的 link 不属于该节点`);
    const viaOnLink = links.some((link) =>
      Object.entries(doc.nodes).some(([otherName, other]) =>
        otherName !== route.node &&
        other.interfaces[link] &&
        other.interfaces[link].address === route.via
      )
    );
    assert(viaOnLink, `路由 ${route.node} -> ${route.destination} 的 via ${route.via} 不在共享链路上`);
  }

  if (routing === "ospf") {
    for (const route of doc.routes || []) {
      assert(doc.nodes[route.node].role !== "router",
        `OSPF 拓扑不应给路由器 ${route.node} 配置静态路由`);
    }
  }

  // M4 故障场景：一个故障点 + 双向备路径。当前只支持链路上单个 router 的 down/up。
  if (doc.failover !== undefined) {
    assert(routing === "ospf", "failover 只支持 routing=ospf");
    assert(doc.failover && typeof doc.failover === "object", "failover 必须是对象");
    const fault = doc.failover.fault;
    assert(fault && typeof fault === "object", "failover.fault 缺失");
    assert(typeof fault.id === "string" && fault.id.trim(), "failover.fault.id 缺失");
    assert(["link_down", "blackhole"].includes(fault.type),
      `failover.fault.type 非法：${fault.type}`);
    assert(doc.nodes[fault.node], `failover.fault.node 不存在：${fault.node}`);
    assert(doc.nodes[fault.node].role === "router", `failover.fault.node 必须是 router：${fault.node}`);
    assert(doc.networks[fault.link], `failover.fault.link 不存在：${fault.link}`);
    assert(doc.nodes[fault.node].interfaces[fault.link],
      `failover.fault 节点 ${fault.node} 没有接口 ${fault.link}`);
    const otherEnds = Object.entries(doc.nodes).filter(([name, node]) =>
      name !== fault.node && node.interfaces[fault.link]);
    assert(otherEnds.length > 0, `failover.fault.link ${fault.link} 没有对端`);
    const onPrimary = DIRECTIONS.some((direction) =>
      doc.paths[direction].hops.some(
        (hop) => hop.node === fault.node &&
          (hop.ingress_link === fault.link || hop.egress_link === fault.link)
      ));
    assert(onPrimary, `failover.fault ${fault.node}/${fault.link} 不在主路径上`);

    const alts = doc.failover.alternatePaths;
    assert(alts && typeof alts === "object", "failover.alternatePaths 缺失");
    for (const direction of DIRECTIONS) {
      const alt = alts[direction];
      const primary = doc.paths[direction];
      assert(alt && typeof alt === "object", `缺少 ${direction} 备路径`);
      assert(typeof alt.id === "string" && alt.id.trim(), `${direction} 备路径缺少 id`);
      assert(alt.from === undefined || alt.from === primary.from,
        `${direction} 备路径 from 与主路径不一致`);
      assert(alt.to === undefined || alt.to === primary.to,
        `${direction} 备路径 to 与主路径不一致`);
      assert(Array.isArray(alt.hops) && alt.hops.length > 0, `${direction} 备路径 hops 为空`);
      let previousEgress = null;
      for (let i = 0; i < alt.hops.length; i++) {
        const hop = alt.hops[i];
        assert(hop && doc.nodes[hop.node], `${direction} 备路径 hop ${i} 节点不存在`);
        const node = doc.nodes[hop.node];
        assert(node.role === "router", `${direction} 备路径 hop ${i} 不是 router`);
        assert(doc.networks[hop.ingress_link], `${direction} 备路径 hop ${i} ingress_link 不存在`);
        assert(doc.networks[hop.egress_link], `${direction} 备路径 hop ${i} egress_link 不存在`);
        assert(hop.ingress_link !== hop.egress_link, `${direction} 备路径 hop ${i} 入/出链路相同`);
        assert(node.interfaces[hop.ingress_link],
          `备路径 hop ${hop.node} 没有接入 ${hop.ingress_link}`);
        assert(node.interfaces[hop.egress_link],
          `备路径 hop ${hop.node} 没有接出 ${hop.egress_link}`);
        if (i === 0) {
          assert(hop.ingress_link === primary.hops[0].ingress_link,
            `${direction} 备路径首跳入口与主路径不一致`);
        } else {
          assert(previousEgress === hop.ingress_link,
            `${direction} 备路径 hop ${i} 入口与上一跳出口不一致`);
        }
        previousEgress = hop.egress_link;
      }
      assert(previousEgress === primary.hops[primary.hops.length - 1].egress_link,
        `${direction} 备路径末跳出口与主路径不一致`);
    }
  }
}

function load(name) {
  const file = resolveFile(name);
  if (cache.has(file)) return cache.get(file);
  const text = fs.readFileSync(file, "utf8");
  let doc;
  try {
    doc = JSON.parse(text);
  } catch (e) {
    throw new Error(`拓扑 JSON 解析失败：${file}：${e.message}`);
  }
  validate(doc, file);
  const loaded = {
    id: doc.id,
    file,
    sha256: sha256(text),
    doc,
  };
  cache.set(file, loaded);
  return loaded;
}

function get() {
  return load(process.env.TOPOLOGY || DEFAULT_ID);
}

function describe() {
  const topo = get();
  let experiment = null;
  try {
    experiment = experimentInfo(topo.id) || experimentInfo(topo.file);
  } catch (e) {}
  return {
    id: topo.id,
    file: topo.file,
    sha256: topo.sha256,
    schema: topo.doc.schema || null,
    experiment: experiment
      ? {
          id: experiment.id,
          name: experiment.name,
          dir: experiment.dir,
          compose: experiment.compose,
        }
      : null,
    doc: JSON.parse(JSON.stringify(topo.doc)),
  };
}

function clearCache() {
  cache.clear();
  ifaceCache.clear();
}

function isActive(linkBackend) {
  const backend = linkBackend || process.env.LINK_BACKEND || "netns";
  return backend === "docker";
}

function node(name) {
  return get().doc.nodes[name] || null;
}

function nodeContainer(name) {
  const n = node(name);
  return n ? n.container : null;
}

function findNodeByContainer(container) {
  const doc = get().doc;
  for (const [name, n] of Object.entries(doc.nodes)) {
    if (n.container === container) return name;
  }
  return null;
}

function nodeAddress(name, link) {
  const n = node(name);
  return n && n.interfaces[link] ? n.interfaces[link].address : null;
}

function interfacesOf(name) {
  const n = node(name);
  return n ? n.interfaces : {};
}

function path(direction) {
  return get().doc.paths[direction] || null;
}

function impairTarget(direction) {
  const doc = get().doc;
  const imp = (doc.impairment || {})[direction];
  if (!imp) return null;
  return {
    direction,
    node: imp.node,
    container: doc.nodes[imp.node].container,
    link: imp.link,
    address: doc.nodes[imp.node].interfaces[imp.link].address,
    note: imp.note || null,
  };
}

function capture(name) {
  const cap = get().doc.captures[name];
  if (!cap) return null;
  return Object.assign({ name }, cap);
}

function e2eCaptureName() {
  const caps = get().doc.captures;
  for (const [name, cap] of Object.entries(caps)) {
    if (cap.role === "end-to-end") return name;
  }
  return null;
}

function evidenceCaptures() {
  return Object.entries(get().doc.captures)
    .filter(([, cap]) => cap.role === "hop-evidence")
    .map(([name, cap]) => Object.assign({ name }, cap));
}

function captureChain(direction) {
  const chains = get().doc.captureChains;
  return chains && Array.isArray(chains[direction]) ? chains[direction].slice() : null;
}

function hopSegments(direction) {
  const segments = get().doc.hopSegments;
  return segments && Array.isArray(segments[direction])
    ? segments[direction].map((seg) => Object.assign({}, seg))
    : null;
}

function destinationIp(direction) {
  const p = path(direction);
  if (!p) return null;
  const lastHop = p.hops[p.hops.length - 1];
  return nodeAddress(p.to, lastHop.egress_link);
}

function sourceIp(direction) {
  const p = path(direction);
  if (!p) return null;
  return nodeAddress(p.from, p.hops[0].ingress_link);
}

function routerNodes() {
  return Object.entries(get().doc.nodes)
    .filter(([, n]) => n.role === "router")
    .map(([name, n]) => Object.assign({ name }, n));
}

function routeEntries() {
  return (get().doc.routes || []).map((r) => Object.assign({}, r, {
    container: get().doc.nodes[r.node].container,
  }));
}

/* ---------- M4 OSPF ---------- */

function routingOf(doc) {
  return (doc && doc.routing) || "static";
}

function routing() {
  return routingOf(get().doc);
}

function isOspf() {
  return routing() === "ospf";
}

function ospfConfig() {
  const o = get().doc.ospf || {};
  return {
    area: o.area !== undefined ? String(o.area) : "0",
    maximum_paths: Number.isInteger(Number(o.maximum_paths)) ? Number(o.maximum_paths) : 1,
    hello_ms: Number(o.hello_ms) > 0 ? Number(o.hello_ms) : 250,
    dead_ms: Number(o.dead_ms) > 0 ? Number(o.dead_ms) : 1000,
    dead_multiplier: Number(o.dead_multiplier) > 0 ? Number(o.dead_multiplier) : 4,
  };
}

function routerId(name) {
  const n = node(name);
  return n && n.router_id ? n.router_id : null;
}

function interfaceCost(name, link) {
  const n = node(name);
  const iface = n && n.interfaces[link];
  if (!iface) return null;
  return Number.isInteger(iface.cost) && iface.cost > 0 ? iface.cost : 10;
}

// 该 router 在拓扑里与其他 router 的邻接数量（用于 OSPF Full 校验）。
function routerNeighborCount(name) {
  const doc = get().doc;
  const n = doc.nodes[name];
  if (!n) return 0;
  const peers = new Set();
  for (const link of Object.keys(n.interfaces)) {
    for (const [otherName, other] of Object.entries(doc.nodes)) {
      if (otherName === name || other.role !== "router") continue;
      if (other.interfaces[link]) peers.add(otherName);
    }
  }
  return peers.size;
}

function failover() {
  const f = get().doc.failover;
  return f ? JSON.parse(JSON.stringify(f)) : null;
}

function fault(id) {
  const f = failover();
  if (!f || !f.fault) return null;
  if (id && f.fault.id !== id) return null;
  return Object.assign({}, f.fault);
}

function alternatePath(direction, id) {
  const f = failover();
  const alt = f && f.alternatePaths && f.alternatePaths[direction];
  if (!alt) return null;
  if (id && alt.id !== id) return null;
  return Object.assign({ direction }, JSON.parse(JSON.stringify(alt)));
}

// 故障注入目标：按拓扑地址反查接口，和 tc 注入点用同一套解析逻辑。
function failoverTarget(id) {
  const f = fault(id);
  if (!f) return null;
  const doc = get().doc;
  const n = doc.nodes[f.node];
  const iface = n && n.interfaces[f.link];
  if (!iface) return null;
  return {
    id: f.id,
    type: f.type,
    node: f.node,
    container: n.container,
    link: f.link,
    address: iface.address,
    iface: resolveIface(n.container, iface.address),
    otherEnds: Object.entries(doc.nodes)
      .filter(([name, other]) => name !== f.node && other.interfaces[f.link])
      .map(([name, other]) => ({
        node: name,
        container: other.container,
        address: other.interfaces[f.link].address,
      })),
  };
}

// 解析 `ip -o -4 addr show`，返回 [{iface, address}]
function parseIpAddrOutput(text) {
  const out = [];
  for (const line of String(text || "").split(/\r?\n/)) {
    // 2: eth0    inet 10.10.1.10/24 brd 10.10.1.255 scope global eth0
    const m = /^\s*\d+:\s+(\S+)\s+inet\s+([0-9.]+)\//.exec(line);
    if (m) out.push({ iface: m[1], address: m[2] });
  }
  return out;
}

function dockerExecText(container, args, timeoutMs) {
  try {
    return execFileSync("docker", ["exec", container, ...args], {
      encoding: "utf8",
      timeout: timeoutMs || 3000,
      stdio: ["ignore", "pipe", "pipe"],
    });
  } catch (e) {
    return null;
  }
}

// 读取容器内接口表；失败返回 null（区别于“没有匹配接口”的空数组）
function interfaceMap(container) {
  const text = dockerExecText(container, ["ip", "-o", "-4", "addr", "show"]);
  if (text === null) return null;
  return parseIpAddrOutput(text);
}

// 按 IP 反查接口名；成功才缓存，失败下次重试。
function resolveIface(container, address, options) {
  const key = `${container}|${address}`;
  const refresh = options && options.refresh === true;
  if (!refresh && ifaceCache.has(key)) return ifaceCache.get(key);
  const list = interfaceMap(container);
  if (!list) return null;
  const hit = list.find((item) => item.address === address);
  if (!hit) return null;
  ifaceCache.set(key, hit.iface);
  return hit.iface;
}

// 只读缓存，不触发 docker exec；getStatus 等高频路径使用。
function peekIface(container, address) {
  return ifaceCache.get(`${container}|${address}`) || null;
}

function resolveImpairIface(direction) {
  const target = impairTarget(direction);
  if (!target) return null;
  const iface = resolveIface(target.container, target.address);
  if (!iface) return null;
  return Object.assign({}, target, { iface });
}

function captureTarget(name) {
  const cap = capture(name);
  if (!cap) return null;
  const doc = get().doc;
  const n = doc.nodes[cap.node];
  return {
    name,
    node: cap.node,
    container: n.container,
    link: cap.link,
    address: n.interfaces[cap.link].address,
    role: cap.role,
    feeds_metrics: Boolean(cap.feeds_metrics),
  };
}

function resolveCaptureIface(name) {
  const target = captureTarget(name);
  if (!target) return null;
  const iface = resolveIface(target.container, target.address);
  if (!iface) return null;
  return Object.assign({}, target, { iface });
}

module.exports = {
  DIRECTIONS,
  ROOT,
  TOPOLOGY_DIR,
  EXPERIMENTS_DIR,
  DEFAULT_ID,
  listExperiments,
  experimentInfo,
  composeFile,
  resolveFile,
  load,
  get,
  describe,
  clearCache,
  isActive,
  node,
  nodeContainer,
  findNodeByContainer,
  nodeAddress,
  interfacesOf,
  path,
  impairTarget,
  capture,
  e2eCaptureName,
  evidenceCaptures,
  captureChain,
  hopSegments,
  destinationIp,
  sourceIp,
  routerNodes,
  routeEntries,
  routingOf,
  routing,
  isOspf,
  ospfConfig,
  routerId,
  interfaceCost,
  routerNeighborCount,
  failover,
  fault,
  alternatePath,
  failoverTarget,
  parseIpAddrOutput,
  interfaceMap,
  resolveIface,
  peekIface,
  resolveImpairIface,
  captureTarget,
  resolveCaptureIface,
  inSubnet,
};
