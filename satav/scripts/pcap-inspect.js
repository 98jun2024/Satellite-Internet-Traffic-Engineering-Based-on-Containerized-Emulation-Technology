#!/usr/bin/env node
"use strict";
// 诊断：用 pcap-metrics 读一个 pcap 文件，打印 packetsRead 与 a_to_b/b_to_a 累计值。
// 用法：node scripts/pcap-inspect.js <file> [port]

const { analyzePcapFile } = require("../server/pcap-metrics");

const file = process.argv[2];
if (!file) {
  console.error("用法：node scripts/pcap-inspect.js <file> [port]");
  process.exit(1);
}
const port = Number(process.argv[3]) || 5000;
const result = analyzePcapFile(file, { port });
console.log(JSON.stringify({
  file,
  port,
  packetsRead: result.sample.packetsRead,
  a_to_b: result.summary.a_to_b,
  b_to_a: result.summary.b_to_a,
}, null, 2));
