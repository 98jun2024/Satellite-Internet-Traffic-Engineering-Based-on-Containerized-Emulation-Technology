"use strict";
// pcap-hub：多抓包点 → 端到端 + 逐跳指标（M2）。
//
// 每个抓包点一个 createPcapMetrics() reader；hopSegments 定义
// “上游抓包 -> 下游抓包”的段。逐跳丢包用累计增量：
//   delta_lost = max(0, downstream.lost - upstream.lost)
//   hop_loss_pct = delta_lost / (upstream.ts_packets + delta_lost)
// 这样相邻段不会重复计数；r2_out 之类的 post_qdisc 抓包只作为证据，
// 不放进 hopSegments 的 upstream/downstream，避免双计。

const { createPcapMetrics } = require("./pcap-metrics");

function pct(n, d) {
  if (!d) return null;
  return Math.round((n / d) * 1000000) / 10000;
}

function directionTotals(summary, direction) {
  if (!summary) return null;
  return summary[direction] || summary.a_to_b || null;
}

function buildHopMetrics(segments, summaries, options) {
  const opts = options || {};
  const durationS = Number(opts.durationS) > 0 ? Number(opts.durationS) : null;
  return (segments || []).map((segment) => {
    const direction = segment.direction || "a_to_b";
    const upstream = summaries[segment.upstream] || null;
    const downstream = summaries[segment.downstream] || null;
    const up = directionTotals(upstream, direction);
    const down = directionTotals(downstream, direction);
    const base = {
      index: segment.index,
      name: segment.name,
      node: segment.node,
      link: segment.link,
      direction,
      upstream: segment.upstream,
      downstream: segment.downstream,
      post_qdisc: segment.post_qdisc || null,
      injection: Boolean(segment.injection),
      loss_pct: null,
      incremental_lost_packets: null,
      upstream_packets: up ? up.packets : null,
      upstream_ts_packets: up ? up.ts_packets : null,
      downstream_ts_packets: down ? down.ts_packets : null,
      throughput_kbps: null,
      jitter_ms: down ? down.jitter_ms : null,
      validity: "unavailable",
      cross_check: segment.injection
        ? { validity: "pending_tc" }
        : { validity: "pcap_only" },
    };
    if (!up || !down) return base;

    const upLost = Number(up.lost_packets) || 0;
    const downLost = Number(down.lost_packets) || 0;
    const rawDelta = downLost - upLost;
    const deltaLost = Math.max(0, rawDelta);
    const upTs = Number(up.ts_packets) || 0;
    const downTs = Number(down.ts_packets) || 0;

    base.incremental_lost_packets = deltaLost;
    base.loss_pct = pct(deltaLost, upTs + deltaLost);
    base.upstream_loss_pct = up.loss_pct;
    base.downstream_loss_pct = down.loss_pct;

    // 丢包会让“下游字节 − 上游字节”为负，逐跳吞吐不能做差；
    // 用下游抓包的累计 IP 字节 / hub 运行时长表示该段实际到达吞吐。
    if (durationS && Number(down.bytes) > 0) {
      base.throughput_kbps = Math.round((Number(down.bytes) * 8) / 1000 / durationS);
    }

    if (upTs === 0 && downTs === 0) {
      base.validity = "unavailable";
    } else if (rawDelta < 0) {
      // 下游丢包反而更少：抓包点漏包或乱序，标记 suspect，不虚报负丢包。
      base.validity = "suspect";
    } else {
      base.validity = "ok";
    }
    return base;
  }).sort((a, b) => (a.index || 0) - (b.index || 0));
}

function createPcapHub(options) {
  const opts = options || {};
  const port = Number(opts.port) || 5000;
  const captures = opts.captures || [];
  const segments = opts.segments || [];
  const e2eName = opts.e2eName || "e2e";
  const startedAt = Date.now();

  const readers = new Map();
  for (const capture of captures) {
    if (!capture || !capture.file) continue;
    readers.set(capture.name, createPcapMetrics(capture.file, { port }));
  }

  function summaryMap() {
    const map = {};
    for (const [name, reader] of readers) {
      // pcap-metrics 的 totals 只在 sample() 里累加；readNew() 只更新窗口状态。
      // 因此这里必须先 sample()（刷新并累计 totals），再 summary()。
      try { reader.sample(); } catch (e) {}
      map[name] = reader.summary();
    }
    return map;
  }

  function buildHops(summaries) {
    const durationS = Math.max(0.2, (Date.now() - startedAt) / 1000);
    return buildHopMetrics(segments, summaries, { durationS });
  }

  function sample() {
    const e2eReader = readers.get(e2eName);
    const e2e = e2eReader ? e2eReader.sample() : null;
    const hops = buildHops(summaryMap());
    if (e2e) return Object.assign({}, e2e, { hops });
    return {
      file: null,
      port,
      ts: Date.now(),
      packetsRead: 0,
      a_to_b: null,
      b_to_a: null,
      hops,
    };
  }

  function summary() {
    const map = summaryMap();
    const e2e = map[e2eName] || null;
    const hops = buildHops(map);
    if (e2e) return Object.assign({}, e2e, { hops });
    return { file: null, port, a_to_b: null, b_to_a: null, hops };
  }

  function stop() {
    for (const reader of readers.values()) {
      try { reader.stop(); } catch (e) {}
    }
    return { summary: summary() };
  }

  return {
    port,
    captures,
    segments,
    readers,
    sample,
    summary,
    stop,
  };
}

module.exports = {
  createPcapHub,
  buildHopMetrics,
  pct,
};
