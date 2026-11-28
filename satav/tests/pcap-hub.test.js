"use strict";
// pcap-hub 逐跳增量算法自检（不需要 Docker）。
// 运行：node tests/pcap-hub.test.js

const assert = require("assert");
const { buildHopMetrics } = require("../server/pcap-hub");

function dir(overrides) {
  return Object.assign({
    packets: 1000,
    ts_packets: 7000,
    bytes: 1000000,
    lost_packets: 0,
    loss_pct: 0,
    duplicate_packets: 0,
    reorder_packets: 0,
    jitter_ms: 1,
  }, overrides || {});
}

function main() {
  const summaries = {
    sender_out: { a_to_b: dir() },
    r1_in: { a_to_b: dir() },
    r2_in: { a_to_b: dir() },
    r2_out: { a_to_b: dir({ lost_packets: 35, ts_packets: 6965, bytes: 1500000 }) },
    r3_in: { a_to_b: dir({ lost_packets: 35, ts_packets: 6965, bytes: 1500000 }) },
    e2e: { a_to_b: dir({ lost_packets: 35, ts_packets: 6965, bytes: 1500000 }) },
  };
  const segments = [
    { index: 1, name: "link-a", upstream: "sender_out", downstream: "r1_in", node: "r1", link: "link-a" },
    { index: 2, name: "r1/link-b", upstream: "r1_in", downstream: "r2_in", node: "r1", link: "link-b" },
    {
      index: 3, name: "r2/link-c", upstream: "r2_in", downstream: "r3_in",
      node: "r2", link: "link-c", injection: true, post_qdisc: "r2_out",
    },
    { index: 4, name: "r3/link-d", upstream: "r3_in", downstream: "e2e", node: "r3", link: "link-d" },
  ];

  const hops = buildHopMetrics(segments, summaries, { durationS: 10 });
  assert.strictEqual(hops.length, 4);
  assert.strictEqual(hops[0].loss_pct, 0);
  assert.strictEqual(hops[1].loss_pct, 0);
  // 35 / (7000 + 35) = 0.4975%
  assert.strictEqual(hops[2].loss_pct, 0.4975);
  assert.strictEqual(hops[2].incremental_lost_packets, 35);
  assert.strictEqual(hops[2].injection, true);
  assert.strictEqual(hops[2].post_qdisc, "r2_out");
  assert.strictEqual(hops[2].validity, "ok");
  assert.strictEqual(hops[3].loss_pct, 0); // r3_in 与 e2e 都累计了同样的 35
  // 下游累计 1,500,000 bytes * 8 / 1000 / 10s = 1200 kbps
  assert.strictEqual(hops[2].throughput_kbps, 1200);

  // 下游丢包反而更少：不能出现负丢包，标记 suspect
  const suspicious = buildHopMetrics(
    [{ index: 1, name: "bad", upstream: "up", downstream: "down", node: "r1", link: "link-a" }],
    {
      up: { a_to_b: dir({ lost_packets: 10 }) },
      down: { a_to_b: dir({ lost_packets: 5 }) },
    },
    { durationS: 1 }
  );
  assert.strictEqual(suspicious[0].incremental_lost_packets, 0);
  assert.strictEqual(suspicious[0].validity, "suspect");

  // 抓包缺失
  const missing = buildHopMetrics(
    [{ index: 1, name: "missing", upstream: "up", downstream: "nope", node: "r1", link: "link-a" }],
    { up: { a_to_b: dir() } },
    { durationS: 1 }
  );
  assert.strictEqual(missing[0].validity, "unavailable");
  assert.strictEqual(missing[0].loss_pct, null);

  console.log("[OK] pcap-hub tests passed");
}

main();
