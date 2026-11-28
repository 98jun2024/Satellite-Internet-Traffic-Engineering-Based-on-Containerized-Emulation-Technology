"use strict";
// metrics-hub：把 pcap 实测、链路配置、tc 计数与媒体信息组装成 metrics v2（P0-1 / W2）。
// 原则：每个字段都带 src；measured 缺失时不要用 0 冒充，回退到 configured/derived 并标注。

const { execFileSync } = require("child_process");
const topology = require("./topology");

function runText(cmd, args, timeoutMs) {
  try {
    return execFileSync(cmd, args, {
      encoding: "utf8",
      timeout: timeoutMs || 1500,
      stdio: ["ignore", "pipe", "pipe"],
    });
  } catch (e) {
    return null;
  }
}

// netns 后端保持原映射；docker 后端的 tc 目标由 topology 的 impairment 决定
// （M1：a_to_b 在 r1 朝 receiver 的出口，b_to_a 在 r1 朝 sender 的出口）。
const TC_TARGET = {
  netns: {
    a_to_b: { ns: "ns-sender", iface: "veth0" },
    b_to_a: { ns: "ns-receiver", iface: "veth1" },
  },
};

function dockerTcTarget(direction) {
  try {
    return topology.resolveImpairIface(direction);
  } catch (e) {
    return null;
  }
}

function parseTcCounters(text) {
  if (!text) return null;
  const lines = String(text).split(/\r?\n/);
  let sentBytes = null;
  let sentPkts = null;
  let dropped = 0;
  let sawDrop = false;
  for (const line of lines) {
    const sent = /Sent\s+(\d+)\s+bytes\s+(\d+)\s+pkt/i.exec(line);
    if (sent) {
      if (sentBytes === null) { // 根 qdisc 的 Sent 是接口总量，子 qdisc 会重复
        sentBytes = Number(sent[1]);
        sentPkts = Number(sent[2]);
      } else {
        sentPkts = Math.max(sentPkts, Number(sent[2]));
        sentBytes = Math.max(sentBytes, Number(sent[1]));
      }
    }
    const drop = /dropped\s+(\d+)/i.exec(line);
    if (drop) {
      // 根 htb 与子 netem 会报告同一批 drop，取最大值而不是相加，避免双计。
      dropped = Math.max(dropped, Number(drop[1]));
      sawDrop = true;
    }
  }
  if (sentBytes === null && !sawDrop) return null;
  return {
    sent_bytes: sentBytes,
    sent_pkts: sentPkts,
    dropped,
    capturedAt: new Date().toISOString(),
  };
}

function readTcCounters(direction, linkBackend) {
  const backend = linkBackend || "netns";
  let target;
  let text;
  if (backend === "docker") {
    target = dockerTcTarget(direction);
    if (!target) return null;
    text = runText("docker", ["exec", target.container, "tc", "-s", "qdisc", "show", "dev", target.iface]);
  } else {
    const netns = TC_TARGET.netns;
    target = netns[direction];
    if (!target) return null;
    text = runText("ip", ["netns", "exec", target.ns, "tc", "-s", "qdisc", "show", "dev", target.iface]);
  }
  return parseTcCounters(text);
}

// tc 计数是累计值，跨 1 s 采样要转成增量；qdisc 重建后计数回退时按当前值处理。
function deltaCounters(current, previous) {
  if (!current) return null;
  if (!previous) {
    return {
      sent_bytes: current.sent_bytes,
      sent_pkts: current.sent_pkts,
      dropped: current.dropped,
      capturedAt: current.capturedAt,
    };
  }
  const back = (a, b) => (a === null || b === null || a < b ? a : a - b);
  return {
    sent_bytes: back(current.sent_bytes, previous.sent_bytes),
    sent_pkts: back(current.sent_pkts, previous.sent_pkts),
    dropped: Math.max(0, current.dropped - previous.dropped),
    capturedAt: current.capturedAt,
  };
}

function pct(n, d) {
  if (!d) return null;
  return Math.round((n / d) * 1000000) / 10000;
}

function buildCrossCheck(pcapDir, tcDelta, pcapTotal, tcTotal) {
  // 优先用本次运行的累计值做交叉校验：tc 计数是累计的，pcap 逐秒窗口与
  // tc 读取时刻天然存在错位，逐窗口 delta 会让最后一秒出现“tc=0”的假 suspect。
  const total = tcTotal || tcDelta;
  const pcap = pcapTotal || pcapDir;
  if (!pcap || !total) {
    return {
      validity: "unavailable",
      tc_dropped: total ? total.dropped : null,
      pcap_lost: pcap ? pcap.lost_packets : null,
      delta_pp: null,
    };
  }
  const pcapLost = pcap.lost_packets || 0;
  const tcDropped = total.dropped || 0;
  const pcapTs = pcap.ts_packets || 0;
  if (pcapTs === 0 && tcDropped === 0) {
    return {
      validity: "unavailable",
      tc_dropped: 0,
      pcap_lost: 0,
      delta_pp: null,
    };
  }
  const pcapLossPct = pcap.loss_pct;
  if ((total.sent_pkts === 0 || total.sent_pkts === null) && tcDropped === 0 && pcapLost === 0) {
    return {
      validity: "unavailable",
      tc_dropped: 0,
      pcap_lost: 0,
      delta_pp: null,
      note: "no_qdisc_counters",
    };
  }
  // tc 的 dropped 是 IP/UDP 包级；pcap 的 lost 是 payload TS 包级。折算时不能固定用
  // 7（1316/188）：实测流里 null PID 与 adaptation-only 包不计入 ts_packets，
  // 每个 UDP 实际只有约 5 个 payload TS，固定 7 会系统性低估 pcap 丢包率、放大 delta。
  // 用本次 run 的 ts_packets / packets 作为“每个 UDP 的 payload TS 数”估计；
  // 无有效分母时回退到 7。
  const tsPerUdp = pcap.packets > 0 && pcap.ts_packets > 0
    ? Math.min(7, pcap.ts_packets / pcap.packets)
    : 7;
  const pcapUdpLost = tsPerUdp > 0 ? pcapLost / tsPerUdp : null;
  const pcapUdpLossPct = pcapUdpLost !== null
    ? pct(pcapUdpLost, (pcap.packets || 0) + pcapUdpLost)
    : null;
  const tcDropPct = pct(tcDropped, (total.sent_pkts || 0) + tcDropped);
  let deltaPp = null;
  if (pcapUdpLossPct !== null && tcDropPct !== null) {
    deltaPp = Math.round(Math.abs(pcapUdpLossPct - tcDropPct) * 10000) / 10000;
  }
  return {
    tc_dropped: tcDropped,
    tc_sent_pkts: total.sent_pkts,
    tc_drop_pct: tcDropPct,
    pcap_lost: pcapLost,
    pcap_ts_packets: pcapTs,
    pcap_loss_pct: pcapLossPct,
    pcap_udp_lost: pcapUdpLost !== null ? Math.round(pcapUdpLost * 100) / 100 : null,
    pcap_udp_loss_pct: pcapUdpLossPct,
    delta_pp: deltaPp,
    validity: deltaPp !== null && deltaPp <= 0.2 ? "ok" : "suspect",
  };
}

function configuredDir(config, direction) {
  const c = (config && config[direction]) || {};
  return {
    src: "configured",
    delay_ms: c.delay_ms ?? null,
    jitter_ms: c.jitter_ms ?? null,
    rate_kbps: c.rate_kbps ?? null,
    loss_pct: c.loss_pct ?? null,
    loss_model: c.loss_model ?? null,
    outage: Boolean(c.outage),
  };
}

function measuredDir(pcapDir, fallback) {
  if (!pcapDir) {
    return {
      src: "unavailable",
      window_s: null,
      throughput_kbps: null,
      packets: 0,
      ts_packets: 0,
      loss_pct: null,
      lost_packets: null,
      duplicate_pct: null,
      reorder_pct: null,
      jitter_ms: null,
      loss_burst_max: null,
      by_pid: {},
      validity: "unavailable",
    };
  }
  const hasTraffic = (pcapDir.ts_packets || 0) > 0;
  const lossPct = pcapDir.loss_pct;
  const jitter = pcapDir.jitter_ms;
  return {
    src: "measured",
    window_s: pcapDir.window_s ?? null,
    throughput_kbps: pcapDir.throughput_kbps ?? null,
    packets: pcapDir.packets || 0,
    ts_packets: pcapDir.ts_packets || 0,
    loss_pct: lossPct === undefined ? null : lossPct,
    lost_packets: pcapDir.lost_packets ?? null,
    duplicate_pct: pcapDir.duplicate_pct ?? null,
    reorder_pct: pcapDir.reorder_pct ?? null,
    jitter_ms: jitter === undefined ? null : jitter,
    loss_burst_max: pcapDir.loss_burst_max ?? null,
    by_pid: pcapDir.by_pid || {},
    validity: hasTraffic ? "ok" : "unavailable",
    ...fallback,
  };
}

function buildMetricsV2(options) {
  const o = options || {};
  const config = o.config || {};
  const pcap = o.pcap || null;
  const tc = o.tc || {};
  const video = o.video || {};
  const audio = o.audio || {};
  const now = o.ts || Math.floor(Date.now() / 1000);
  const abConfig = configuredDir(config, "a_to_b");
  const baConfig = configuredDir(config, "b_to_a");
  const abPcap = pcap ? pcap.a_to_b : null;
  const baPcap = pcap ? pcap.b_to_a : null;
  const ab = measuredDir(abPcap);
  const ba = measuredDir(baPcap);
  ab.cross_check = buildCrossCheck(abPcap, tc.a_to_b || null, o.pcapSummary ? o.pcapSummary.a_to_b : null, o.tcTotal ? o.tcTotal.a_to_b : null);
  ba.cross_check = buildCrossCheck(baPcap, tc.b_to_a || null, o.pcapSummary ? o.pcapSummary.b_to_a : null, o.tcTotal ? o.tcTotal.b_to_a : null);
  if (ab.cross_check.validity === "suspect") ab.validity = "suspect";
  if (ba.cross_check.validity === "suspect") ba.validity = "suspect";

  const hasTraffic = Boolean(
    (abPcap && (abPcap.ts_packets || 0) > 0) ||
    (baPcap && (baPcap.ts_packets || 0) > 0)
  );
  const measuredLink = Boolean(pcap && hasTraffic);
  const measuredLoss = ab.loss_pct;
  const measuredJitter = ab.jitter_ms;
  const measuredKbps = ab.throughput_kbps;

  return {
    type: "metrics",
    v: 2,
    runId: o.runId || null,
    ts: now,
    window_s: ab.window_s || (pcap ? pcap.window_s : 1),
    config: {
      src: "configured",
      a_to_b: abConfig,
      b_to_a: baConfig,
    },
    link: {
      src: measuredLink ? "measured" : "unavailable",
      window_s: ab.window_s || null,
      a_to_b: ab,
      b_to_a: ba,
    },
    video: {
      src: "derived",
      codec: video.codec ?? null,
      width: video.width ?? null,
      height: video.height ?? null,
      fps: video.fps ?? null,
      bitrate_kbps: video.bitrate_kbps ?? null,
      note: "ffprobe 读取 HLS 分片（container bitrate），非解码实测",
    },
    audio: {
      src: "derived",
      codec: audio.codec ?? "aac",
      sample_rate: audio.sample_rate ?? 48000,
      channels: audio.channels ?? 1,
      bitrate_kbps: audio.bitrate_kbps ?? 64,
    },
    // 兼容旧前端字段；W4 接入新字段后逐步废弃。
    network: {
      rx_kbps: measuredKbps !== null && measuredKbps !== undefined ? measuredKbps : (video.bitrate_kbps ?? null),
      rx_src: measuredKbps !== null && measuredKbps !== undefined ? "measured" : "derived",
      tx_kbps: o.tx_kbps ?? null,
      tx_src: "derived",
      rtt_ms: (Number(abConfig.delay_ms) || 0) + (Number(baConfig.delay_ms) || 0),
      rtt_src: "configured",
      jitter_ms: measuredJitter !== null && measuredJitter !== undefined ? measuredJitter : abConfig.jitter_ms,
      jitter_src: measuredJitter !== null && measuredJitter !== undefined ? "measured" : "configured",
      loss_pct: measuredLoss !== null && measuredLoss !== undefined ? measuredLoss : abConfig.loss_pct,
      loss_src: measuredLoss !== null && measuredLoss !== undefined ? "measured" : "configured",
    },
  };
}

// metrics v3：保留 v2 的端到端字段，新增 link.hops[]。
// 逐跳丢包来自 pcap-hub 的累计增量；只有 injection hop 有 tc 计数可交叉校验，
// 其余 hop 标 pcap_only，不伪造 tc 数据。
function buildMetricsV3(options) {
  const o = options || {};
  const base = buildMetricsV2(o);
  const hops = (Array.isArray(o.hops) ? o.hops : []).map((hop) => {
    const next = Object.assign({}, hop);
    const direction = next.direction || "a_to_b";
    if (next.injection) {
      const pseudo = {
        packets: next.upstream_packets || 0,
        ts_packets: next.upstream_ts_packets || 0,
        lost_packets: next.incremental_lost_packets || 0,
        loss_pct: next.loss_pct,
      };
      next.cross_check = buildCrossCheck(
        pseudo,
        o.tc ? o.tc[direction] : null,
        pseudo,
        o.tcTotal ? o.tcTotal[direction] : null
      );
    } else if (!next.cross_check) {
      next.cross_check = { validity: "pcap_only" };
    }
    return next;
  });
  return Object.assign({}, base, {
    v: 3,
    link: Object.assign({}, base.link, { hops }),
  });
}

module.exports = {
  buildMetricsV2,
  buildMetricsV3,
  readTcCounters,
  deltaCounters,
  buildCrossCheck,
  parseTcCounters,
  measuredDir,
  configuredDir,
};
