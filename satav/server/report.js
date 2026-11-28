"use strict";
// 运行报告生成（P0-3 / W1）
// 章节按 SAT-AV-DD-001 §10.3 固定；没有数据一律写“未采集”，不填 0、不臆造。

const fs = require("fs");
const os = require("os");
const path = require("path");
const crypto = require("crypto");
const { execFileSync, execFile } = require("child_process");
const runStore = require("./run-store");
const topology = require("./topology");
const frr = require("./frr");

const UNAVAILABLE = "未采集";

function firstLine(text) {
  if (!text) return null;
  const line = String(text).split(/\r?\n/).find((l) => l.trim());
  return line ? line.trim() : null;
}

function runCmd(cmd, args, timeoutMs) {
  try {
    return execFileSync(cmd, args, {
      encoding: "utf8",
      timeout: timeoutMs || 4000,
      stdio: ["ignore", "pipe", "pipe"],
    }).trim();
  } catch (e) {
    return null;
  }
}

function runCmdAsync(cmd, args, timeoutMs) {
  return new Promise((resolve) => {
    execFile(cmd, args, {
      encoding: "utf8",
      timeout: timeoutMs || 5000,
      stdio: ["ignore", "pipe", "pipe"],
    }, (err, stdout) => {
      // traceroute 等命令可能以非 0 退出但仍输出有效路径；优先保留 stdout。
      const text = String(stdout || "").trim();
      resolve(text || (err ? null : ""));
    });
  });
}

function safeTopology() {
  try {
    return topology.describe();
  } catch (e) {
    return null;
  }
}

function collectEnvironment(linkBackend, snapshot) {
  const backend = linkBackend || process.env.LINK_BACKEND || "netns";
  const topo = backend === "docker"
    ? (snapshot && snapshot.doc ? snapshot : safeTopology())
    : null;
  const env = {
    capturedAt: new Date().toISOString(),
    linkBackend: backend,
    node: process.version,
    platform: `${os.type()} ${os.release()} ${os.arch()}`,
    kernel: runCmd("uname", ["-r"]),
    hostFfmpeg: firstLine(runCmd("ffmpeg", ["-version"])),
    hostFfprobe: firstLine(runCmd("ffprobe", ["-version"])),
    docker: runCmd("docker", ["--version"]),
    iproute2: runCmd("tc", ["-V"]) || runCmd("tc", ["-v"]),
    topology: backend === "docker" && topo
      ? { id: topo.id, file: topo.file, sha256: topo.sha256 }
      : null,
  };
  if (backend === "docker") {
    const senderContainer = topo
      ? topo.doc.nodes[topo.doc.paths.a_to_b.from].container
      : "satav-sender";
    env.containerFfmpeg = firstLine(
      runCmd("docker", ["exec", senderContainer, "ffmpeg", "-version"])
    );
    env.containerIproute2 =
      runCmd("docker", ["exec", senderContainer, "tc", "-V"]) || null;
    env.routers = [];
    if (topo) {
      for (const [name, node] of Object.entries(topo.doc.nodes)) {
        if (node.role !== "router") continue;
        env.routers.push({
          node: name,
          container: node.container,
          ipForward: runCmd("docker", ["exec", node.container, "cat", "/proc/sys/net/ipv4/ip_forward"]),
          tc: runCmd("docker", ["exec", node.container, "tc", "-V"]) || null,
          tcpdump: firstLine(runCmd("docker", ["exec", node.container, "tcpdump", "--version"])),
        });
      }
    }
  }
  return env;
}

// run 结束时采集路径证据（traceroute / 路由 / ip_forward / tc -s），落进 run.json。
// 报告只渲染这份快照，避免写报告时容器已被重启，证据与本次 run 对不上。
async function collectPathEvidence(linkBackend, snapshot, options) {
  const opts = options || {};
  const backend = linkBackend || process.env.LINK_BACKEND || "netns";
  const capturedAt = new Date().toISOString();
  if (backend !== "docker") return null;
  // 优先用 run 启动时的拓扑快照，避免运行中文件被改动导致证据与 run 对不上。
  const topo = snapshot && snapshot.doc ? snapshot : safeTopology();
  if (!topo) return { capturedAt, error: "topology_unavailable" };
  const doc = topo.doc;
  const routing = topology.routingOf(doc);
  const evidence = {
    capturedAt,
    label: opts.label || null,
    routing,
    topology: { id: topo.id, file: topo.file, sha256: topo.sha256 },
    nodes: {},
    traceroute: null,
    ospf: null,
  };

  for (const [name, node] of Object.entries(doc.nodes)) {
    const container = node.container;
    const item = {
      container,
      role: node.role || "endpoint",
      addresses: await runCmdAsync("docker", ["exec", container, "ip", "-o", "-4", "addr", "show"], 3000),
      routes: await runCmdAsync("docker", ["exec", container, "ip", "-4", "route", "show"], 3000),
      ipForward: null,
      qdiscs: [],
    };
    if (item.role === "router") {
      item.ipForward = await runCmdAsync(
        "docker", ["exec", container, "cat", "/proc/sys/net/ipv4/ip_forward"], 2000
      );
      for (const direction of topology.DIRECTIONS) {
        const imp = (doc.impairment || {})[direction];
        if (!imp || imp.node !== name) continue;
        const impNode = doc.nodes[imp.node];
        const address = impNode.interfaces[imp.link].address;
        const iface = topology.resolveIface(impNode.container, address);
        if (!iface) continue;
        item.qdiscs.push({
          direction,
          link: imp.link,
          iface,
          show: await runCmdAsync(
            "docker", ["exec", container, "tc", "-s", "qdisc", "show", "dev", iface], 3000
          ),
        });
      }
    }
    evidence.nodes[name] = item;
  }

  if (routing === "ospf") {
    try {
      evidence.ospf = frr.snapshot();
    } catch (e) {
      evidence.ospf = { routing: "ospf", error: e.message, routers: [] };
    }
  }

  try {
    const aToB = doc.paths.a_to_b;
    const lastHop = aToB.hops[aToB.hops.length - 1];
    const from = doc.nodes[aToB.from].container;
    const dst = doc.nodes[aToB.to].interfaces[lastHop.egress_link].address;
    let maxHops = aToB.hops.length + 2;
    try {
      for (const direction of topology.DIRECTIONS) {
        const alt = topology.alternatePath(direction);
        if (alt) maxHops = Math.max(maxHops, alt.hops.length + 2);
      }
    } catch (e) {}
    evidence.traceroute = {
      from,
      to: dst,
      output: await runCmdAsync("docker", [
        "exec", from, "traceroute", "-n", "-I",
        "-m", String(maxHops),
        "-w", "1", "-q", "1", dst,
      ], 15000),
    };
  } catch (e) {
    evidence.traceroute = { error: e.message };
  }
  return evidence;
}

function pct(values, p) {
  if (!values.length) return null;
  const sorted = values.slice().sort((a, b) => a - b);
  const idx = (sorted.length - 1) * p;
  const lo = Math.floor(idx);
  const hi = Math.ceil(idx);
  if (lo === hi) return sorted[lo];
  return sorted[lo] + (sorted[hi] - sorted[lo]) * (idx - lo);
}

function numbers(list) {
  return list.filter((v) => typeof v === "number" && Number.isFinite(v));
}

function value(v, digits) {
  if (v === null || v === undefined || v === "") return UNAVAILABLE;
  if (typeof v === "number") {
    if (!Number.isFinite(v)) return UNAVAILABLE;
    return digits === undefined ? String(v) : v.toFixed(digits);
  }
  return String(v);
}

function ms(v, digits) {
  const n = value(v, digits);
  return n === UNAVAILABLE ? n : `${n} ms`;
}

function hashFile(file) {
  try {
    if (!file || !fs.existsSync(file)) return null;
    const hash = crypto.createHash("sha256");
    const fd = fs.openSync(file, "r");
    const buf = Buffer.allocUnsafe(1024 * 1024);
    try {
      let n;
      while ((n = fs.readSync(fd, buf, 0, buf.length, null)) > 0) {
        hash.update(buf.subarray(0, n));
      }
    } finally {
      fs.closeSync(fd);
    }
    return hash.digest("hex");
  } catch (e) {
    return null;
  }
}

function fileSize(file) {
  try {
    return fs.statSync(file).size;
  } catch (e) {
    return null;
  }
}

function jsonBlock(value) {
  try {
    return "```json\n" + JSON.stringify(value, null, 2) + "\n```";
  } catch (e) {
    return UNAVAILABLE;
  }
}

function metricSeries(samples) {
  const get = (obj, keys) => {
    let cur = obj;
    for (const k of keys) {
      if (cur === null || cur === undefined) return undefined;
      cur = cur[k];
    }
    return cur;
  };
  const out = {
    // W2 metrics v2：pcap 实测链路字段
    link_loss_pct: numbers(samples.map((s) => get(s, ["link", "a_to_b", "loss_pct"]))),
    link_throughput_kbps: numbers(samples.map((s) => get(s, ["link", "a_to_b", "throughput_kbps"]))),
    link_jitter_ms: numbers(samples.map((s) => get(s, ["link", "a_to_b", "jitter_ms"]))),
    link_burst_max: numbers(samples.map((s) => get(s, ["link", "a_to_b", "loss_burst_max"]))),
    link_packets: numbers(samples.map((s) => get(s, ["link", "a_to_b", "ts_packets"]))),
    tc_delta_pp: numbers(samples.map((s) => get(s, ["link", "a_to_b", "cross_check", "delta_pp"]))),
    // 配置值（configured）
    config_loss_pct: numbers(samples.map((s) => get(s, ["config", "a_to_b", "loss_pct"]))),
    config_delay_ms: numbers(samples.map((s) =>
      (Number(get(s, ["config", "a_to_b", "delay_ms"])) || 0) +
      (Number(get(s, ["config", "b_to_a", "delay_ms"])) || 0)
    )),
    config_jitter_ms: numbers(samples.map((s) => get(s, ["config", "a_to_b", "jitter_ms"]))),
    // 兼容/推导字段
    rx_kbps: numbers(samples.map((s) => get(s, ["network", "rx_kbps"]))),
    tx_kbps: numbers(samples.map((s) => get(s, ["network", "tx_kbps"]))),
    segment_kbps: numbers(samples.map((s) => get(s, ["video", "bitrate_kbps"]))),
    frame_fps: numbers(samples.map((s) => get(s, ["video", "fps"]))),
  };
  return out;
}

function quantileRows(series) {
  const defs = [
    ["实测丢包率", series.link_loss_pct, "%", "pcap CC 跳变 ÷ (TS 包 + 丢包)（口径：measured）", 4],
    ["实测吞吐", series.link_throughput_kbps, "kbps", "pcap IP 字节 / 窗口（口径：measured）", 1],
    ["实测抖动", series.link_jitter_ms, "ms", "RFC 3550 到达间隔差分（口径：measured）", 2],
    ["最大连续丢包", series.link_burst_max, "包", "pcap CC 跳变突发长度（口径：measured）", 0],
    ["tc 与 pcap 丢包偏差", series.tc_delta_pp, "pp", "tc dropped 率 vs pcap 丢包率（≤0.2pp 为 ok）", 2],
    ["配置丢包", series.config_loss_pct, "%", "link-agent 当前生效配置（口径：configured）", 2],
    ["配置时延（双向和）", series.config_delay_ms, "ms", "两方向 delay_ms 之和（口径：configured）", 0],
    ["配置抖动", series.config_jitter_ms, "ms", "A→B 配置抖动（口径：configured）", 0],
    ["接收码率（HLS 分片）", series.rx_kbps, "kbps", "ffprobe 读分片 / 实测吞吐（按 network.rx_src）", 1],
    ["发送码率（浏览器自报）", series.tx_kbps, "kbps", "浏览器 tx_rate（口径：derived）", 1],
    ["视频分片码率", series.segment_kbps, "kbps", "ffprobe 读分片（口径：derived）", 1],
    ["视频帧率", series.frame_fps, "fps", "容器声明帧率，非实测解码帧率（口径：derived）", 1],
  ];
  return defs.map(([name, values, unit, note, digits]) => {
    const v = numbers(values);
    if (!v.length) {
      return `| ${name} | ${UNAVAILABLE} | ${UNAVAILABLE} | ${UNAVAILABLE} | 0 | ${note} |`;
    }
    return `| ${name} | ${value(pct(v, 0.5), digits)} ${unit} | ${value(pct(v, 0.95), digits)} ${unit} | ${value(Math.max(...v), digits)} ${unit} | ${v.length} | ${note} |`;
  }).join("\n");
}

function eventRows(events) {
  if (!events.length) return `| ${UNAVAILABLE} | ${UNAVAILABLE} | ${UNAVAILABLE} | ${UNAVAILABLE} | ${UNAVAILABLE} |`;
  return events
    .map((e) => {
      const type = e.type || "unknown";
      const direction = e.direction || "-";
      const scheduled = e.scheduledAt || UNAVAILABLE;
      const applied = e.appliedAt || e.ts || UNAVAILABLE;
      const result = e.ok === undefined ? "-" : e.ok ? "ok" : `失败（${e.error || "unknown"}）`;
      return `| ${e.ts || UNAVAILABLE} | ${type} | ${direction} | ${scheduled} | ${applied} | ${result} |`;
    })
    .join("\n");
}

function qualitySection(run, quality) {
  if (!quality) {
    return [
      "| 指标 | 值 | 说明 |",
      "| --- | --- | --- |",
      `| SSIM | ${UNAVAILABLE} | 未找到 quality.json |`,
      `| PSNR | ${UNAVAILABLE} | 未找到 quality.json |`,
      `| VMAF | ${UNAVAILABLE} | 未找到 quality.json |`,
      `| 冻结时长 | ${UNAVAILABLE} | 未找到 quality.json |`,
      `| 音频中断 | ${UNAVAILABLE} | 未找到 quality.json |`,
    ].join("\n");
  }
  const q = quality.quality || quality;
  const ssim = quality.ssim || q.ssim || null;
  const psnr = quality.psnr || q.psnr || null;
  const vmaf = quality.vmaf || q.vmaf || null;
  const freeze = quality.freeze || q.freeze || null;
  const black = quality.black || q.black || null;
  const audio = quality.audio || q.audio || null;
  const windows = quality.windows || q.windows || [];
  const timeline = (quality.timeline || q.timeline || null);
  const vmafWindows = windows.map((w) => w.vmaf).filter((v) => typeof v === "number");
  const worstVmafWindow = vmafWindows.length ? Math.min(...vmafWindows) : null;
  const worstSsimWindow = windows.map((w) => w.ssim).filter((v) => typeof v === "number");
  const rows = [
    "| 指标 | 值 | 说明 |",
    "| --- | --- | --- |",
    `| SSIM mean | ${ssim && ssim.ok ? value(ssim.mean, 4) : UNAVAILABLE} | ${ssim && ssim.ok ? `${ssim.frames} 个 PTS 匹配帧` : (ssim && ssim.error) || UNAVAILABLE} |`,
    `| PSNR mean | ${psnr && psnr.ok ? value(psnr.mean, 2) + " dB" : UNAVAILABLE} | ${psnr && psnr.ok ? `${psnr.frames} 帧` : (psnr && psnr.error) || UNAVAILABLE} |`,
    `| VMAF mean | ${vmaf && vmaf.ok ? value(vmaf.mean, 2) : UNAVAILABLE} | ${vmaf && vmaf.ok ? `${vmaf.frames} 帧 / 模型 ${vmaf.model || "默认"}` : (vmaf && vmaf.reason) || UNAVAILABLE} |`,
    `| 最差 2 s 窗口 VMAF | ${worstVmafWindow === null ? UNAVAILABLE : value(worstVmafWindow, 2)} | ${windows.length ? `${windows.length} 个窗口，最小窗口均值` : UNAVAILABLE} |`,
    `| 冻结总时长 | ${freeze && freeze.ok ? ms(freeze.total_ms) : UNAVAILABLE} | ${freeze && freeze.ok ? `freezedetect（${freeze.events.length} 段）` : (freeze && freeze.reason) || UNAVAILABLE} |`,
    `| 黑屏总时长 | ${black && black.ok ? ms(black.total_ms) : UNAVAILABLE} | ${black && black.ok ? "blackdetect" : (black && black.reason) || UNAVAILABLE} |`,
    `| 音频中断总时长 | ${audio && audio.ok ? ms(audio.total_ms) : UNAVAILABLE} | ${audio && audio.ok ? `silencedetect（${audio.events.length} 段）` : (audio && audio.reason) || UNAVAILABLE} |`,
  ];
  const align = timeline && timeline.matchedFrames !== undefined
    ? `\n对齐方法：PTS 最近邻配对，offset=${value(timeline.offsetSeconds, 3)} s，匹配 ${timeline.matchedFrames} 帧，匹配率 ${(timeline.matchRate * 100).toFixed(1)}%，缺失参考帧 ${timeline.missingRefFrames}；窗口 ${timeline.windowSeconds || 2} s。`
    : `\n对齐方法：${UNAVAILABLE}。`;
  const warn = quality.warning ? `\n口径提示：${quality.warning}` : "";
  const countNote = (quality.recGtRef || (quality.remainingRate != null && quality.remainingRate > 1))
    ? "\n计数提示：rec 的视频包数大于 ref（可能把参数集/SEI 计入），剩余率 >100% 不能当作网络丢包率。"
    : "";
  return rows.join("\n") + align + warn + countNote;
}

function recordingsSection(run) {
  const rec = run.recordings || {};
  const rows = [
    ["ref（未损伤参考）", rec.ref],
    ["rec（损伤后接收）", rec.rec],
    ["pcap 抓包（端到端）", rec.pcap],
  ];
  for (const hop of Array.isArray(rec.hops) ? rec.hops : []) {
    rows.push([`逐跳证据 pcap（${hop.name || "hop"}）`, hop.file]);
  }
  rows.push(
    ["raw TS（pcap 还原）", rec.rawTs],
    ["quality.json", run.qualityFile]
  );
  const lines = [
    "| 产物 | 路径 | 大小 | SHA-256 |",
    "| --- | --- | --- | --- |",
  ];
  for (const [label, file] of rows) {
    if (!file) {
      lines.push(`| ${label} | ${UNAVAILABLE} | ${UNAVAILABLE} | ${UNAVAILABLE} |`);
      continue;
    }
    const size = fileSize(file);
    const hash = hashFile(file);
    lines.push(
      `| ${label} | \`${file}\` | ${size === null ? UNAVAILABLE : size} | ${hash || UNAVAILABLE} |`
    );
  }
  return lines.join("\n");
}

function clip(text, max) {
  if (text === null || text === undefined || text === "") return UNAVAILABLE;
  const s = String(text);
  return s.length > max ? `${s.slice(0, max)}\n…（截断，共 ${s.length} 字符）` : s;
}

function fenced(text) {
  return "```text\n" + clip(text, 8000) + "\n```";
}

// 拓扑与路径章节（第 3 节）。拓扑快照来自 run.json；路径证据来自 run 结束时的采集。
// 报告里的简单拓扑示意：按 run 的 topology 快照生成，不依赖当前进程和 Docker。
// 只画节点/链路名；地址、cost、注入点仍在后面的表格里。
function pathChain(doc, pathObj, fault) {
  if (!pathObj || !Array.isArray(pathObj.hops) || pathObj.hops.length === 0) return null;
  const primary = doc.paths && doc.paths.a_to_b;
  const from = pathObj.from || (primary && primary.from) || "-";
  const to = pathObj.to || (primary && primary.to) || "-";
  const parts = [from];
  for (const hop of pathObj.hops) {
    const link = hop.ingress_link;
    const mark = fault && fault.link === link ? " 故障点" : "";
    parts.push(`--(${link}${mark})--`, hop.node);
  }
  const last = pathObj.hops[pathObj.hops.length - 1];
  parts.push(`--(${last.egress_link})--`, to);
  return parts.join(" ");
}

function topologyDiagram(doc) {
  // 拓扑可以自带示意图（diagram 字段），优先原样渲染；没有时按主/备路径自动生成。
  if (Array.isArray(doc.diagram) && doc.diagram.length) return doc.diagram.slice();
  const primary = doc.paths && doc.paths.a_to_b;
  if (!primary) return null;
  const fault = doc.failover && doc.failover.fault;
  const lines = [pathChain(doc, primary, fault)];
  const alt = doc.failover && doc.failover.alternatePaths &&
    doc.failover.alternatePaths.a_to_b;
  if (alt) lines.push(`备路径：${pathChain(doc, alt)}`);

  const used = new Set();
  for (const p of [primary, alt]) {
    for (const hop of (p && p.hops) || []) {
      used.add(hop.ingress_link);
      used.add(hop.egress_link);
    }
  }
  const extras = [];
  for (const link of Object.keys(doc.networks || {})) {
    if (used.has(link)) continue;
    const nodes = Object.entries(doc.nodes || {})
      .filter(([, node]) => node.interfaces && node.interfaces[link])
      .map(([name]) => name);
    if (nodes.length) extras.push(`${link}(${nodes.join("↔")})`);
  }
  if (extras.length) lines.push(`冗余/其他链路：${extras.join("，")}`);
  return lines;
}

function docRouterNeighborCount(doc, name) {
  const node = doc.nodes && doc.nodes[name];
  if (!node) return 0;
  const peers = new Set();
  for (const link of Object.keys(node.interfaces || {})) {
    for (const [otherName, other] of Object.entries(doc.nodes || {})) {
      if (otherName === name || other.role !== "router") continue;
      if (other.interfaces && other.interfaces[link]) peers.add(otherName);
    }
  }
  return peers.size;
}

function topologySection(run) {
  // 只渲染本次 run 启动时记录的拓扑快照；不要用当前文件反推历史 run 的拓扑。
  const topo = run.topology && run.topology.doc ? run.topology : null;
  if (!topo) {
    return [
      "### 3.1 拓扑与路径",
      "",
      "未采集（run.json 没有 topology 快照：本次不是 docker 后端，或运行早于 M1 拓扑记录）。",
    ];
  }
  const doc = topo.doc;
  const lines = [];
  lines.push("### 3.1 拓扑快照");
  lines.push("");
  lines.push("| 项 | 值 |");
  lines.push("| --- | --- |");
  lines.push(`| 拓扑 | \`${value(topo.id)}\` |`);
  lines.push(`| 文件 | \`${value(topo.file)}\` |`);
  lines.push(`| SHA-256 | \`${value(topo.sha256)}\` |`);
  lines.push(`| 路由协议 | ${doc.routing === "ospf" ? "OSPF（area " + value((doc.ospf || {}).area || "0") + "）" : "静态路由"} |`);
  if (doc.routing === "ospf") {
    const o = doc.ospf || {};
    lines.push(
      `| OSPF 参数 | maximum-paths=${value(o.maximum_paths, 0)}；` +
      `hello=${value(o.hello_ms, 0)}ms；dead=${value(o.dead_ms, 0)}ms；` +
      `multiplier=${value(o.dead_multiplier, 0)} |`
    );
  }
  lines.push("");
  const diagram = topologyDiagram(doc);
  if (diagram && diagram.length) {
    lines.push("**拓扑示意**");
    lines.push("");
    lines.push("```text");
    for (const line of diagram) lines.push(line);
    lines.push("```");
    lines.push("");
    lines.push("> 示意图只显示节点/链路名；地址、cost、注入点见下表。");
    lines.push("");
  }

  lines.push("| 链路 | 网段 | 网关 | 用途 |");
  lines.push("| --- | --- | --- | --- |");
  for (const [link, net] of Object.entries(doc.networks || {})) {
    lines.push(`| ${link} | ${net.subnet} | ${net.gateway} | ${net.purpose || "-"} |`);
  }
  lines.push("");
  lines.push("| 节点 | 容器 | 角色 | 接口（链路=地址） |");
  lines.push("| --- | --- | --- | --- |");
  for (const [name, node] of Object.entries(doc.nodes || {})) {
    const ifaces = Object.entries(node.interfaces || {})
      .map(([link, iface]) => `${link}=${iface.address}`)
      .join("<br>");
    lines.push(`| ${name} | \`${node.container}\` | ${node.role || "-"} | ${ifaces} |`);
  }
  lines.push("");
  if (doc.routing === "ospf") {
    lines.push("**OSPF 路由器**");
    lines.push("");
    lines.push("| 节点 | 容器 | router_id | 邻居数 | 接口 cost |");
    lines.push("| --- | --- | --- | --- | --- |");
    for (const [name, node] of Object.entries(doc.nodes || {})) {
      if (node.role !== "router") continue;
      const costs = Object.entries(node.interfaces || {})
        .map(([link, iface]) => `${link}=${iface.cost !== undefined ? iface.cost : 10}`)
        .join("<br>");
      lines.push(`| ${name} | \`${node.container}\` | ${value(node.router_id)} | ${docRouterNeighborCount(doc, name)} | ${costs} |`);
    }
    lines.push("");
  }
  lines.push("**路径摘要**");
  lines.push("");
  const pathRouters = Array.from(new Set(
    Object.values(doc.paths || {}).flatMap((p) =>
      (p.hops || []).map((hop) => hop.node)
    )
  ));
  lines.push(`- 路径上的 L3 路由器（hop）：${pathRouters.length ? pathRouters.join("、") : "无"}`);
  for (const [direction, p] of Object.entries(doc.paths || {})) {
    const lastHop = p.hops[p.hops.length - 1];
    const srcAddr = doc.nodes[p.from].interfaces[p.hops[0].ingress_link].address;
    const dstAddr = doc.nodes[p.to].interfaces[lastHop.egress_link].address;
    const hops = p.hops.map((hop) => {
      const node = doc.nodes[hop.node];
      return `${hop.node}（${hop.ingress_link} ${node.interfaces[hop.ingress_link].address} -> ` +
        `${hop.egress_link} ${node.interfaces[hop.egress_link].address}）`;
    }).join(" -> ");
    const imp = (doc.impairment || {})[direction];
    lines.push(
      `- ${direction}：${p.from} ${srcAddr} -> ${hops} -> ${p.to} ${dstAddr}` +
      (imp ? `；注入点 ${imp.node}/${imp.link}` : "")
    );
  }
  if (doc.failover && doc.failover.fault) {
    const f = doc.failover.fault;
    lines.push(
      `- 故障场景：${f.id}（${f.type}）-> ${f.node}/${f.link}` +
      `${f.description ? "；" + f.description : ""}`
    );
    for (const [direction, alt] of Object.entries(doc.failover.alternatePaths || {})) {
      const hops = (alt.hops || []).map((hop) =>
        `${hop.node}（${hop.ingress_link} -> ${hop.egress_link}）`
      ).join(" -> ");
      lines.push(`- ${direction} 备路径 ${alt.id}：${alt.from || "-"} -> ${hops} -> ${alt.to || "-"}`);
    }
  }
  lines.push("");
  lines.push("**路径表（逐跳）**");
  lines.push("");
  lines.push("| 方向 | 跳 | 节点 | 入链路（地址） | 出链路（地址） | 注入点 |");
  lines.push("| --- | --- | --- | --- | --- | --- |");
  for (const direction of ["a_to_b", "b_to_a"]) {
    const p = doc.paths && doc.paths[direction];
    if (!p) continue;
    p.hops.forEach((hop, index) => {
      const node = doc.nodes[hop.node];
      const inIface = node.interfaces[hop.ingress_link];
      const outIface = node.interfaces[hop.egress_link];
      const imp = (doc.impairment || {})[direction];
      const isImpair = imp && imp.node === hop.node && imp.link === hop.egress_link;
      lines.push(
        `| ${direction} | ${index + 1} | ${hop.node} | ${hop.ingress_link} (${inIface.address}) | ` +
        `${hop.egress_link} (${outIface.address}) | ${isImpair ? "**是**" : "-"} |`
      );
    });
  }
  lines.push("");
  const impairments = Object.entries(doc.impairment || {});
  if (impairments.length) {
    lines.push("| 方向 | 注入节点 | 注入链路 | 地址 | 说明 |");
    lines.push("| --- | --- | --- | --- | --- |");
    for (const [direction, imp] of impairments) {
      const node = doc.nodes[imp.node];
      const addr = node && node.interfaces[imp.link] ? node.interfaces[imp.link].address : null;
      lines.push(`| ${direction} | ${imp.node} | ${imp.link} | ${value(addr)} | ${imp.note || "-"} |`);
    }
  } else {
    lines.push("未配置 tc 注入点（M4 OSPF 使用 failover 链路故障注入）。");
  }
  lines.push("");
  lines.push("| 抓包点 | 角色 | 节点 | 链路 | 入 metrics |");
  lines.push("| --- | --- | --- | --- | --- |");
  for (const [name, cap] of Object.entries(doc.captures || {})) {
    lines.push(`| ${name} | ${cap.role || "-"} | ${cap.node} | ${cap.link} | ${cap.feeds_metrics ? "是" : "否（仅证据）"} |`);
  }
  lines.push("");
  lines.push("### 3.2 路径证据");
  lines.push("");
  const evidence = run.pathEvidence;
  if (!evidence) {
    lines.push("未采集（run.json 中没有 pathEvidence；可能不是 docker 后端或采集失败）。");
    return lines;
  }
  if (evidence.error) {
    lines.push(`采集失败：${evidence.error}`);
    return lines;
  }
  lines.push(`采集时间：${value(evidence.capturedAt)}`);
  lines.push("");
  lines.push("**traceroute（路径起点 -> 终点）**");
  lines.push("");
  if (evidence.traceroute && evidence.traceroute.error) {
    lines.push(`采集失败：${evidence.traceroute.error}`);
    lines.push("");
  }
  lines.push(fenced(evidence.traceroute && evidence.traceroute.output));
  lines.push("");
  for (const [name, item] of Object.entries(evidence.nodes || {})) {
    lines.push(`**节点 ${name}（\`${item.container}\`）**`);
    lines.push("");
    lines.push("`ip route`：");
    lines.push("");
    lines.push(fenced(item.routes));
    lines.push("");
    if (item.role === "router") {
      lines.push(`\`ip_forward\`：${value(item.ipForward)}`);
      lines.push("");
      for (const qdisc of item.qdiscs || []) {
        lines.push(`\`tc -s qdisc show dev ${qdisc.iface}\`（${qdisc.direction}，注入链路 ${qdisc.link}）：`);
        lines.push("");
        lines.push(fenced(qdisc.show));
        lines.push("");
      }
    }
  }
  if (evidence.routing === "ospf") {
    lines.push("**OSPF 邻居与路由快照**");
    lines.push("");
    if (evidence.ospf && evidence.ospf.error) {
      lines.push(`采集失败：${evidence.ospf.error}`);
    } else {
      for (const router of (evidence.ospf && evidence.ospf.routers) || []) {
        lines.push(`**节点 ${router.name}（\`${router.container}\`）OSPF 邻居**`);
        lines.push("");
        lines.push(fenced(router.neighborsText));
        lines.push("");
        lines.push(`**节点 ${router.name} OSPF 路由**`);
        lines.push("");
        lines.push(fenced(router.ospfRoutesText));
        lines.push("");
      }
    }
  }
  return lines;
}

function faultEvidenceLines(label, evidence) {
  if (!evidence) return [`**${label}**：未采集`, ""];
  const out = [];
  out.push(`**${label} traceroute**`);
  out.push("");
  out.push(fenced(evidence.traceroute && evidence.traceroute.output));
  out.push("");
  if (evidence.ospf && !evidence.ospf.error) {
    for (const router of evidence.ospf.routers || []) {
      // 只展开主路径上的关键 router，避免报告过长；完整快照在 run.json。
      if (!["r1", "r2", "r3", "r5"].includes(router.name)) continue;
      out.push(`**${label} ${router.name} OSPF 邻居**`);
      out.push("");
      out.push(fenced(router.neighborsText));
      out.push("");
      out.push(`**${label} ${router.name} OSPF 路由**`);
      out.push("");
      out.push(fenced(router.ospfRoutesText));
      out.push("");
    }
  }
  return out;
}

function faultSection(run) {
  const topo = run.topology;
  if (!topo || !topo.doc) return [];
  const doc = topo.doc;
  const failover = doc.failover;
  const faults = Array.isArray(run.faults) ? run.faults : [];
  if (!failover && !faults.length) return [];

  const lines = ["### 3.3 动态路由与故障切换", ""];
  if (failover && failover.fault) {
    const f = failover.fault;
    lines.push(`故障配置：\`${f.id}\`（${f.type}），注入点 ${f.node}/${f.link}。`);
    if (f.description) lines.push(`说明：${f.description}`);
    lines.push("");
  }
  if (!faults.length) {
    lines.push("本次 run 未注入故障；以上为拓扑中的故障/备路径配置。");
    return lines;
  }

  lines.push("| 故障 | 类型 | 节点/链路 | 开始 | 控制面切换 | 端到端恢复 | 回切 | 邻居恢复 | 结果 |");
  lines.push("| --- | --- | --- | --- | --- | --- | --- | --- | --- |");
  for (const f of faults) {
    lines.push(
      `| ${f.faultId || "-"} | ${f.type || "-"} | ${f.node || "-"}/${f.link || "-"} | ` +
      `${value(f.startedAt)} | ${ms(f.switchMs)} | ${ms(f.recoveryMs)} | ` +
      `${ms(f.restoreMs)} | ${ms(f.neighborsFullMs)} | ${f.ok === false ? "**失败**" : "ok"} |`
    );
  }
  lines.push("");
  lines.push(
    "说明：控制面切换=到备路径下一跳出现；端到端恢复=ping 再次成功；" +
    "回切=恢复链路后主路径下一跳出现；邻居恢复=OSPF 邻居重新 Full。"
  );
  lines.push("");
  for (const f of faults) {
    lines.push(`#### 故障 ${f.faultId || "-"}${f.startedAt ? `（${f.startedAt}）` : ""}`);
    lines.push("");
    lines.push(`- 控制面切换：${ms(f.switchMs)}`);
    lines.push(`- 端到端恢复：${ms(f.recoveryMs)}`);
    lines.push(`- 回切：${ms(f.restoreMs)}`);
    lines.push(`- 邻居恢复：${ms(f.neighborsFullMs)}`);
    if (f.note) lines.push(`- 备注：${f.note}`);
    lines.push("");
    lines.push(...faultEvidenceLines("故障前", f.before));
    lines.push(...faultEvidenceLines("故障后", f.afterFault));
    lines.push(...faultEvidenceLines("恢复后", f.afterRestore));
  }
  return lines;
}

function captureNote(run) {
  const topo = run.topology;
  if (!topo || !topo.doc) return null;
  const parts = [];
  for (const [name, cap] of Object.entries(topo.doc.captures || {})) {
    const node = topo.doc.nodes[cap.node];
    parts.push(
      `${name}（节点 ${cap.node}/${node ? node.container : "?"}，链路 ${cap.link}，${cap.role || "-"}` +
      `${cap.feeds_metrics ? "，入 metrics" : "，仅证据"}）`
    );
  }
  return parts.join("；");
}

function lastHopSample(samples) {
  for (let i = samples.length - 1; i >= 0; i--) {
    const sample = samples[i];
    if (sample && sample.link && Array.isArray(sample.link.hops) && sample.link.hops.length) {
      return sample;
    }
  }
  return null;
}

function hopTable(samples) {
  const sample = lastHopSample(samples);
  if (!sample) return "未采集（没有逐跳指标；M2 需要 captureChains/hopSegments）";
  const lines = [
    "| 跳 | 段 | 节点/链路 | 上游 → 下游 | 丢包增量 | 吞吐 | 抖动 | 注入 | 校验 |",
    "| --- | --- | --- | --- | --- | --- | --- | --- | --- |",
  ];
  for (const hop of sample.link.hops) {
    const cross = hop.cross_check && hop.cross_check.validity
      ? hop.cross_check.validity +
        (hop.cross_check.delta_pp !== undefined && hop.cross_check.delta_pp !== null
          ? ` (${value(hop.cross_check.delta_pp, 2)}pp)`
          : "")
      : UNAVAILABLE;
    lines.push(
      `| ${value(hop.index)} | ${hop.name || "-"} | ${hop.node || "-"}/${hop.link || "-"} | ` +
      `${hop.upstream || "-"} → ${hop.downstream || "-"} | ` +
      `${value(hop.loss_pct, 4)} % | ${value(hop.throughput_kbps, 1)} kbps | ` +
      `${value(hop.jitter_ms, 2)} ms | ${hop.injection ? "**是**" : "-"} | ${cross} |`
    );
  }
  lines.push("");
  lines.push(
    "逐跳丢包口径：下游累计 lost − 上游累计 lost，除以（上游 TS 包数 + 增量）。" +
    "非注入 hop 没有 tc，交叉校验标 `pcap_only`；逐跳 OWD 未测，注入 hop 的配置时延见配置快照。"
  );
  return lines.join("\n");
}

function hopWarnings(run, samples) {
  const warnings = [];
  const isOspf = run.topology && run.topology.doc && run.topology.doc.routing === "ospf";
  const path = run.topology && run.topology.doc && run.topology.doc.paths
    ? run.topology.doc.paths.a_to_b
    : null;
  const multiHop = path && Array.isArray(path.hops) && path.hops.length > 1;
  const sample = lastHopSample(samples);
  if (multiHop && !sample) {
    if (!isOspf) warnings.push("没有逐跳指标（M2 拓扑需要 captureChains/hopSegments）");
    return warnings;
  }
  if (!sample) return warnings;
  const hops = sample.link.hops;
  const injection = hops.find((hop) => hop.injection);
  const worst = hops.slice().sort((a, b) => (b.loss_pct || 0) - (a.loss_pct || 0))[0];
  if (injection && worst && worst.index !== injection.index &&
      ((worst.loss_pct || 0) - (injection.loss_pct || 0)) > 0.1) {
    warnings.push(
      `逐跳丢包最大的是 ${worst.name || worst.node}（${value(worst.loss_pct, 4)}%），` +
      `不是注入 hop ${injection.name || injection.node}（${value(injection.loss_pct, 4)}%）`
    );
  }
  for (const hop of hops) {
    if (!hop.injection && (hop.loss_pct || 0) > 0.1) {
      warnings.push(`非注入 hop ${hop.name || hop.node} 丢包 ${value(hop.loss_pct, 4)}%，超过 0.1%`);
    }
    if (hop.injection && hop.cross_check && hop.cross_check.validity === "suspect") {
      warnings.push(`注入 hop ${hop.name || hop.node} 的 tc 交叉校验为 suspect`);
    }
    if (hop.validity === "suspect") {
      warnings.push(`逐跳抓包 ${hop.name || hop.node} 标记 suspect（下游丢包少于上游）`);
    }
    if (hop.validity === "unavailable") {
      warnings.push(`逐跳抓包 ${hop.name || hop.node} 不可用`);
    }
  }
  return warnings;
}

function buildReport(runId) {
  const run = runStore.getRun(runId);
  if (!run) throw new Error(`unknown run: ${runId}`);
  const events = runStore.readEvents(runId);
  const samples = runStore.readMetrics(runId);
  const quality = runStore.readQuality(runId);
  const series = metricSeries(samples);
  const env = run.env || {};
  const config = run.configFinal || run.config || {};
  const durationMs =
    run.startedAt && run.endedAt
      ? Math.max(0, new Date(run.endedAt) - new Date(run.startedAt))
      : null;

  const warnings = [];
  if (!samples.length) warnings.push("没有指标样本");
  if (!samples.some((s) => s.link && s.link.src === "measured")) {
    warnings.push("没有 pcap 实测链路指标（link=unavailable）");
  }
  if (samples.some((s) => {
    const cc = s.link && s.link.a_to_b && s.link.a_to_b.cross_check;
    return cc && cc.validity === "suspect" && (cc.tc_sent_pkts || 0) > 0;
  })) {
    warnings.push("tc 与 pcap 交叉校验存在 suspect 窗口（常见于启动首窗或接收侧溢出）");
  }
  if (!quality) warnings.push("没有客观质量结果");
  if (run.linkBackend === "docker" && run.topology && !run.pathEvidence) {
    warnings.push("没有路径证据（traceroute/路由快照未采集）");
  }
  if (run.pathEvidence && run.pathEvidence.error) {
    warnings.push(`路径证据采集失败：${run.pathEvidence.error}`);
  }
  if (run.pathEvidence && run.pathEvidence.traceroute && !run.pathEvidence.traceroute.output) {
    warnings.push("traceroute 未采集到输出（检查 sender 容器是否安装 traceroute）");
  }
  warnings.push(...hopWarnings(run, samples));
  if (run.status !== "completed") warnings.push(`运行状态为 ${run.status}`);
  if (!run.recordings || !run.recordings.rec) warnings.push("没有接收录像");
  if (!run.recordings || !run.recordings.ref) warnings.push("没有参考录像");

  const lines = [];
  lines.push(`# SAT-AV 实验报告 ${run.runId}`);
  lines.push("");
  lines.push("> 本报告由 `server/report.js` 自动生成。缺失指标统一写“未采集”，不以 0 代替。");
  lines.push("");
  lines.push("## 1. 实验标识");
  lines.push("");
  lines.push("| 字段 | 值 |");
  lines.push("| --- | --- |");
  lines.push(`| runId | \`${run.runId}\` |`);
  lines.push(`| 开始时间 | ${value(run.startedAt)} |`);
  lines.push(`| 结束时间 | ${value(run.endedAt)} |`);
  lines.push(`| 时长 | ${durationMs === null ? UNAVAILABLE : (durationMs / 1000).toFixed(1) + " s"} |`);
  lines.push(`| 状态 | ${value(run.status)} |`);
  lines.push(`| 链路后端 | ${value(run.linkBackend)} |`);
  lines.push(`| 场景 | ${value(run.scenario)} |`);
  lines.push(`| 来源 | ${value(run.sourceType)} |`);
  lines.push(`| 报告文件 | \`${run.reportFile || runStore.reportFile(run.runId)}\` |`);
  lines.push("");
  lines.push("## 2. 场景与配置快照");
  lines.push("");
  lines.push("启动时配置：");
  lines.push(jsonBlock(run.config || {}));
  lines.push("");
  lines.push("结束时生效配置：");
  lines.push(jsonBlock(run.configFinal || {}));
  lines.push("");
  lines.push("## 3. 拓扑与环境版本");
  lines.push("");
  lines.push("| 项 | 值 |");
  lines.push("| --- | --- |");
  lines.push(`| 链路后端 | ${value(env.linkBackend || run.linkBackend)} |`);
  lines.push(`| 节点 | ${value(env.node)} |`);
  lines.push(`| 平台 / 内核 | ${value(env.platform)} / ${value(env.kernel)} |`);
  lines.push(`| 宿主机 FFmpeg | ${value(env.hostFfmpeg)} |`);
  lines.push(`| 宿主机 ffprobe | ${value(env.hostFfprobe)} |`);
  lines.push(`| 容器内 FFmpeg | ${value(env.containerFfmpeg)} |`);
  lines.push(`| 容器内 iproute2 | ${value(env.containerIproute2)} |`);
  lines.push(`| Docker | ${value(env.docker)} |`);
  lines.push(`| iproute2 | ${value(env.iproute2)} |`);
  for (const router of env.routers || []) {
    lines.push(
      `| 路由器 ${router.node}（\`${router.container}\`） | ` +
      `ip_forward=${value(router.ipForward)}；${value(router.tc)}；tcpdump ${value(router.tcpdump)} |`
    );
  }
  lines.push("");
  lines.push(...topologySection(run));
  lines.push("");
  lines.push(...faultSection(run));
  lines.push("");
  lines.push("## 4. 指标窗口与有效样本数");
  lines.push("");
  const last = samples.length ? samples[samples.length - 1] : null;
  const measuredSamples = samples.filter((s) => s.link && s.link.src === "measured");
  const linkSrc = measuredSamples.length ? "measured" : ((last && last.link && last.link.src) || "unavailable");
  const lastMeasured = measuredSamples.length ? measuredSamples[measuredSamples.length - 1] : null;
  lines.push(`- 采样窗口：1 s/样本（当前实现）`);
  lines.push(`- 样本数：${samples.length}（其中 pcap 实测窗口 ${measuredSamples.length} 个）`);
  lines.push(`- 链路指标来源：${linkSrc === "measured" ? "pcap 抓包实测（report 第 7 节 link.* 字段）" : UNAVAILABLE + "（link 为 unavailable）"}；配置值在 config 字段，两者不混用。`);
  if (lastMeasured && lastMeasured.link && lastMeasured.link.a_to_b && lastMeasured.link.a_to_b.cross_check) {
    const cc = lastMeasured.link.a_to_b.cross_check;
    const tcValidity = (cc.tc_sent_pkts || 0) > 0 ? (cc.validity || UNAVAILABLE) : UNAVAILABLE;
    lines.push(`- tc 交叉校验：${tcValidity}（tc_dropped=${value(cc.tc_dropped)}，pcap_lost=${value(cc.pcap_lost)}，delta=${value(cc.delta_pp, 2)}pp）`);
  }
  lines.push("");
  lines.push("## 5. 时钟条件与测量口径");
  lines.push("");
  if ((env.linkBackend || run.linkBackend) === "docker") {
    const note = captureNote(run);
    lines.push(
      "容器后端：发送/接收/路由器容器与宿主机共享同一内核时钟；抓包点：" +
      (note || "未采集（topology 未加载）") +
      "。接口名按链路地址在运行时反查。**本次未测单向时延（OWD），字段为未采集。**"
    );
  } else {
    lines.push("netns 后端：ns-sender/ns-receiver 与宿主机共享同一内核时钟；抓包点在 `veth1`。**本次未测单向时延（OWD），字段为未采集。**");
  }
  lines.push("");
  lines.push("## 6. 事件时间线");
  lines.push("");
  lines.push("| 时间 | 类型 | 方向 | 计划时间 | 下发/确认 | 结果 |");
  lines.push("| --- | --- | --- | --- | --- | --- |");
  lines.push(eventRows(events));
  lines.push("");
  lines.push("调度偏差：前端尚未上报计划时间，统一为未采集；事件时间来自服务端接收时刻。");
  lines.push("");
  lines.push("## 7. 关键指标分位数");
  lines.push("");
  lines.push("| 指标 | P50 | P95 | max | 样本数 | 口径 |");
  lines.push("| --- | --- | --- | --- | --- | --- |");
  lines.push(quantileRows(series));
  lines.push("");
  const pathHops = run.topology && run.topology.doc && run.topology.doc.paths
    ? run.topology.doc.paths.a_to_b.hops
    : null;
  const multiHop = Array.isArray(pathHops) && pathHops.length > 1;
  const hasHops = samples.some((s) =>
    s.link && Array.isArray(s.link.hops) && s.link.hops.length
  );
  const isOspf = run.topology && run.topology.doc && run.topology.doc.routing === "ospf";
  if (multiHop || hasHops) {
    lines.push("### 7.1 逐跳链路指标");
    lines.push("");
    if (isOspf && !hasHops) {
      lines.push("M4 OSPF 拓扑未配置逐跳抓包；逐跳指标不在本次范围，路径/故障证据见 3.3。");
    } else {
      lines.push(hopTable(samples));
    }
    lines.push("");
  }
  lines.push("## 8. 客观质量评分");
  lines.push("");
  lines.push(qualitySection(run, quality));
  lines.push("");
  lines.push("## 9. 录制索引");
  lines.push("");
  lines.push(recordingsSection(run));
  lines.push("");
  lines.push("## 10. 异常与结论");
  lines.push("");
  if (warnings.length) {
    for (const w of warnings) lines.push(`- 异常/缺口：${w}`);
  } else {
    lines.push("- 未发现自动可判定的异常。");
  }
  if (run.notes) lines.push(`- 备注：${run.notes}`);
  lines.push("");
  lines.push("结论：待结合事件时间线与客观质量人工填写；自动指标缺失项已按“未采集”标注。");
  lines.push("");
  return lines.join("\n");
}

function writeReport(runId) {
  const file = runStore.reportFile(runId);
  // 先登记报告路径，再渲染，保证报告自身的“录制索引”里能看到 report.md。
  runStore.updateRun(runId, { reportFile: file });
  const markdown = buildReport(runId);
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const tmp = `${file}.tmp`;
  fs.writeFileSync(tmp, markdown);
  fs.renameSync(tmp, file);
  return { file, markdown };
}

module.exports = {
  buildReport,
  writeReport,
  collectEnvironment,
  collectPathEvidence,
  topologySection,
  topologyDiagram,
  faultSection,
  hopTable,
  hopWarnings,
  qualitySection,
  recordingsSection,
  UNAVAILABLE,
};
