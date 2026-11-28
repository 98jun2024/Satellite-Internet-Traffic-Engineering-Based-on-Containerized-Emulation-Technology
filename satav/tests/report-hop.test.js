"use strict";
// 报告逐跳表/告警自检（不需要 Docker）。
// 运行：node tests/report-hop.test.js

const assert = require("assert");
const topology = require("../server/topology");
const report = require("../server/report");

const savedTopology = process.env.TOPOLOGY;

function hop(overrides) {
  return Object.assign({
    index: 1,
    name: "link-a",
    node: "r1",
    link: "link-a",
    upstream: "sender_out",
    downstream: "r1_in",
    injection: false,
    loss_pct: 0,
    throughput_kbps: 2000,
    jitter_ms: 1.2,
    validity: "ok",
    cross_check: { validity: "pcap_only" },
  }, overrides || {});
}

function main() {
  process.env.TOPOLOGY = "chain-3";
  topology.clearCache();
  const topo = topology.describe();

  const samples = [{
    link: {
      hops: [
        hop({ index: 1 }),
        hop({ index: 2, name: "r1/link-b", node: "r1", link: "link-b", upstream: "r1_in", downstream: "r2_in" }),
        hop({
          index: 3, name: "r2/link-c", node: "r2", link: "link-c",
          upstream: "r2_in", downstream: "r3_in", injection: true,
          loss_pct: 0.5, cross_check: { validity: "ok", delta_pp: 0.07 },
        }),
        hop({
          index: 4, name: "r3/link-d", node: "r3", link: "link-d",
          upstream: "r3_in", downstream: "e2e",
        }),
      ],
    },
  }];

  const table = report.hopTable(samples);
  assert(table.includes("### 7.1") === false); // hopTable 只返回表，不包含章节标题
  assert(table.includes("| 3 | r2/link-c | r2/link-c |"));
  assert(table.includes("0.5000 %"));
  assert(table.includes("**是**"));
  assert(table.includes("ok (0.07pp)"));
  assert(table.includes("pcap_only"));
  assert(table.includes("逐跳丢包口径"));

  const okWarnings = report.hopWarnings({ topology: topo }, samples);
  assert.deepStrictEqual(okWarnings, []);

  const badSamples = [{
    link: {
      hops: [
        hop({ index: 1, loss_pct: 0.8 }),
        hop({
          index: 3, name: "r2/link-c", node: "r2", link: "link-c",
          upstream: "r2_in", downstream: "r3_in", injection: true,
          loss_pct: 0.5, cross_check: { validity: "ok", delta_pp: 0.07 },
        }),
      ],
    },
  }];
  const badWarnings = report.hopWarnings({ topology: topo }, badSamples);
  assert(badWarnings.some((w) => w.includes("非注入 hop link-a 丢包")));
  assert(badWarnings.some((w) => w.includes("逐跳丢包最大的是 link-a")));

  const missing = report.hopWarnings({ topology: topo }, []);
  assert(missing.some((w) => w.includes("没有逐跳指标")));

  assert(report.hopTable([]).includes("未采集"));

  console.log("[OK] report-hop tests passed");
}

try {
  main();
} finally {
  topology.clearCache();
  if (savedTopology === undefined) delete process.env.TOPOLOGY;
  else process.env.TOPOLOGY = savedTopology;
}
