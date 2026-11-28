"use strict";
// chain-3（M2 三路由器）拓扑自检：路径、注入点、抓包链、逐跳段、路由。
// 运行：node tests/topology-chain-3.test.js

const assert = require("assert");
const topology = require("../server/topology");

const savedTopology = process.env.TOPOLOGY;

function main() {
  process.env.TOPOLOGY = "chain-3";
  topology.clearCache();

  const loaded = topology.load("chain-3");
  assert.strictEqual(loaded.id, "chain-3");
  assert.deepStrictEqual(topology.routerNodes().map((n) => n.name), ["r1", "r2", "r3"]);

  const aToB = topology.path("a_to_b");
  assert.strictEqual(aToB.hops.length, 3);
  assert.deepStrictEqual(aToB.hops.map((h) => h.node), ["r1", "r2", "r3"]);
  assert.strictEqual(topology.sourceIp("a_to_b"), "10.10.1.10");
  assert.strictEqual(topology.destinationIp("a_to_b"), "10.10.4.10");

  const impair = topology.impairTarget("a_to_b");
  assert.strictEqual(impair.node, "r2");
  assert.strictEqual(impair.link, "link-c");
  assert.strictEqual(impair.address, "10.10.3.2");

  assert.strictEqual(topology.e2eCaptureName(), "e2e");
  assert.deepStrictEqual(topology.captureChain("a_to_b"), [
    "sender_out", "r1_in", "r2_in", "r2_out", "r3_in", "e2e",
  ]);
  assert.strictEqual(topology.evidenceCaptures().length, 5);

  const segments = topology.hopSegments("a_to_b");
  assert.strictEqual(segments.length, 4);
  assert.deepStrictEqual(segments.map((s) => s.name), [
    "link-a", "r1/link-b", "r2/link-c", "r3/link-d",
  ]);
  const injection = segments.find((s) => s.injection);
  assert.strictEqual(injection.node, "r2");
  assert.strictEqual(injection.link, "link-c");
  assert.strictEqual(injection.upstream, "r2_in");
  assert.strictEqual(injection.downstream, "r3_in");
  assert.strictEqual(injection.post_qdisc, "r2_out");

  assert.strictEqual(topology.routeEntries().length, 12);
  assert(topology.routeEntries().some((r) => r.node === "r2" && r.destination === "10.10.4.0/24" && r.via === "10.10.3.3"));
  assert(topology.routeEntries().some((r) => r.node === "r3" && r.destination === "10.10.1.0/24" && r.via === "10.10.3.2"));

  console.log("[OK] chain-3 topology tests passed");
}

try {
  main();
} finally {
  topology.clearCache();
  if (savedTopology === undefined) delete process.env.TOPOLOGY;
  else process.env.TOPOLOGY = savedTopology;
}
