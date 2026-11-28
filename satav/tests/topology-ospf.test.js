"use strict";
// M4 OSPF 拓扑自检：加载、router_id/cost、failover 备路径、非法拓扑拒绝。
// 运行：node tests/topology-ospf.test.js

const assert = require("assert");
const fs = require("fs");
const os = require("os");
const path = require("path");
const topology = require("../server/topology");

const savedTopology = process.env.TOPOLOGY;
const fixtures = [];

function withBase() {
  return JSON.parse(JSON.stringify(topology.load("ospf-mesh").doc));
}

function writeFixture(mutate) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "satav-ospf-"));
  fixtures.push(dir);
  const file = path.join(dir, "topology.json");
  const doc = withBase();
  mutate(doc);
  fs.writeFileSync(file, JSON.stringify(doc, null, 2));
  return file;
}

function main() {
  process.env.TOPOLOGY = "ospf-mesh";
  topology.clearCache();

  const loaded = topology.load("ospf-mesh");
  assert.strictEqual(loaded.id, "ospf-mesh");
  assert.strictEqual(topology.routing(), "ospf");
  assert.strictEqual(topology.isOspf(), true);

  const routers = topology.routerNodes().map((r) => r.name);
  assert.deepStrictEqual(routers, ["r1", "r2", "r3", "r4", "r5"]);
  assert.deepStrictEqual(
    routers.map((name) => topology.routerNeighborCount(name)),
    [3, 3, 3, 4, 3]
  );
  assert.strictEqual(topology.routerId("r1"), "10.10.255.1");
  assert.strictEqual(topology.interfaceCost("r1", "link-13"), 20);
  assert.strictEqual(topology.interfaceCost("r1", "link-12"), 10);

  const ospf = topology.ospfConfig();
  assert.strictEqual(ospf.area, "0");
  assert.strictEqual(ospf.maximum_paths, 1);
  assert.strictEqual(ospf.hello_ms, 250);
  assert.strictEqual(ospf.dead_ms, 1000);

  const fault = topology.fault();
  assert.strictEqual(fault.id, "primary-down");
  assert.strictEqual(fault.node, "r2");
  assert.strictEqual(fault.link, "link-25");
  const alt = topology.alternatePath("a_to_b");
  assert.strictEqual(alt.id, "via-r3");
  assert.deepStrictEqual(alt.hops.map((h) => h.node), ["r1", "r3", "r5"]);
  assert.strictEqual(topology.alternatePath("b_to_a").hops[0].node, "r5");

  // OSPF 拓扑没有 tc impairment；端点仍有显式路由。
  assert.strictEqual(topology.impairTarget("a_to_b"), null);
  assert.strictEqual(topology.routeEntries().length, 18);
  assert(topology.routeEntries().every((r) => ["sender", "receiver"].includes(r.node)));
  assert.strictEqual(topology.e2eCaptureName(), "e2e");

  // 非法拓扑必须拒绝
  assert.throws(() => topology.load(writeFixture((doc) => {
    doc.nodes.r2.router_id = doc.nodes.r1.router_id;
  })), /router_id 重复/);

  assert.throws(() => topology.load(writeFixture((doc) => {
    doc.routes.push({ node: "r1", destination: "10.10.6.0/24", via: "10.10.7.3", link: "link-12" });
  })), /OSPF 拓扑不应给路由器/);

  assert.throws(() => topology.load(writeFixture((doc) => {
    doc.failover.alternatePaths.a_to_b.hops[0].ingress_link = "link-14";
  })), /备路径首跳入口与主路径不一致/);

  assert.throws(() => topology.load(writeFixture((doc) => {
    doc.failover.fault.node = "r1";
    doc.failover.fault.link = "link-14";
  })), /不在主路径上/);

  console.log("[OK] topology ospf tests passed");
}

try {
  main();
} finally {
  for (const dir of fixtures) {
    try { fs.rmSync(dir, { recursive: true, force: true }); } catch (e) {}
  }
  topology.clearCache();
  if (savedTopology === undefined) delete process.env.TOPOLOGY;
  else process.env.TOPOLOGY = savedTopology;
}
