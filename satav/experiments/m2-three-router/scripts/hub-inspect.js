#!/usr/bin/env node
"use strict";
// 诊断：用已有的 M2 pcap 文件离线跑一次 pcap-hub 逐跳聚合。
// 用法：node experiments/m2-three-router/scripts/hub-inspect.js <recording-dir> <ts>
// 例如：node experiments/m2-three-router/scripts/hub-inspect.js server/recordings 1793443799

const nodePath = require("path");
const { createPcapHub } = require("../../../server/pcap-hub");
const topology = require("../../../server/topology");

const dir = process.argv[2] || "server/recordings";
const ts = process.argv[3];
if (!ts) {
  console.error("用法：node scripts/pcap-hub-inspect.js <recording-dir> <ts>");
  process.exit(1);
}
process.env.TOPOLOGY = process.env.TOPOLOGY || "chain-3";
const segments = topology.hopSegments("a_to_b");
const captures = [
  { name: "e2e", file: nodePath.join(dir, `raw_${ts}408.pcap`) },
  { name: "sender_out", file: nodePath.join(dir, `sender_out_${ts}414.pcap`) },
  { name: "r1_in", file: nodePath.join(dir, `r1_in_${ts}419.pcap`) },
  { name: "r2_in", file: nodePath.join(dir, `r2_in_${ts}424.pcap`) },
  { name: "r2_out", file: nodePath.join(dir, `r2_out_${ts}429.pcap`) },
  { name: "r3_in", file: nodePath.join(dir, `r3_in_${ts}435.pcap`) },
];
const hub = createPcapHub({ captures, segments, port: 5000, e2eName: "e2e" });
const summary = hub.summary();
console.log(JSON.stringify({
  e2e: summary.a_to_b,
  hops: summary.hops,
}, null, 2));
