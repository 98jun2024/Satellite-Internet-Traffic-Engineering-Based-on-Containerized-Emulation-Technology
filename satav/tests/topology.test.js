"use strict";
// topology 自检：chain-1 加载、路径/注入点解析、接口输出解析、非法拓扑拒绝。
// 运行：node tests/topology.test.js

const assert = require("assert");
const fs = require("fs");
const os = require("os");
const path = require("path");
const topology = require("../server/topology");

const savedTopology = process.env.TOPOLOGY;

function withBase() {
  return JSON.parse(JSON.stringify(topology.load("chain-1").doc));
}

function writeFixture(mutate) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "satav-topo-"));
  const file = path.join(dir, "topology.json");
  const doc = withBase();
  mutate(doc);
  fs.writeFileSync(file, JSON.stringify(doc, null, 2));
  return { dir, file };
}

function main() {
  process.env.TOPOLOGY = "chain-1";
  topology.clearCache();

  const loaded = topology.load("chain-1");
  assert.strictEqual(loaded.id, "chain-1");
  assert.strictEqual(loaded.sha256.length, 64);
  assert.strictEqual(topology.destinationIp("a_to_b"), "10.10.2.10");
  assert.strictEqual(topology.destinationIp("b_to_a"), "10.10.1.10");
  assert.strictEqual(topology.sourceIp("a_to_b"), "10.10.1.10");
  assert.strictEqual(topology.nodeContainer("receiver"), "satav-receiver");

  // 路径与注入点分离：路径是逐跳列表，注入点只有 r1 一跳
  assert.deepStrictEqual(topology.path("a_to_b").hops[0], {
    node: "r1",
    ingress_link: "link-a",
    egress_link: "link-b",
  });
  const impair = topology.impairTarget("a_to_b");
  assert.strictEqual(impair.node, "r1");
  assert.strictEqual(impair.link, "link-b");
  assert.strictEqual(impair.address, "10.10.2.2");

  // 抓包点：一个端到端 + 一个逐跳证据
  assert.strictEqual(topology.e2eCaptureName(), "e2e");
  assert.strictEqual(topology.evidenceCaptures().length, 1);
  assert.strictEqual(topology.evidenceCaptures()[0].name, "hop_r1_to_receiver");

  // 静态路由
  const routes = topology.routeEntries();
  assert.strictEqual(routes.length, 2);
  assert(routes.some((r) => r.node === "sender" && r.destination === "10.10.2.0/24" && r.via === "10.10.1.2"));
  assert(routes.some((r) => r.node === "receiver" && r.destination === "10.10.1.0/24" && r.via === "10.10.2.2"));

  // ip -o -4 addr show 解析
  const parsed = topology.parseIpAddrOutput([
    "1: lo    inet 127.0.0.1/8 scope host lo\\       valid_lft forever preferred_lft forever",
    "2: eth0    inet 10.10.1.10/24 brd 10.10.1.255 scope global eth0\\       valid_lft forever",
    "3: eth1    inet 10.10.2.2/24 brd 10.10.2.255 scope global eth1\\       valid_lft forever",
  ].join("\n"));
  assert.deepStrictEqual(parsed, [
    { iface: "lo", address: "127.0.0.1" },
    { iface: "eth0", address: "10.10.1.10" },
    { iface: "eth1", address: "10.10.2.2" },
  ]);

  // 网段判断
  assert(topology.inSubnet("10.10.1.10", "10.10.1.0/24"));
  assert(!topology.inSubnet("10.10.2.10", "10.10.1.0/24"));

  // 非法拓扑必须拒绝
  const fixtures = [];
  try {
    let fx = writeFixture((doc) => {
      doc.nodes.sender.interfaces["link-a"].address = "10.10.9.10";
    });
    fixtures.push(fx.dir);
    assert.throws(() => topology.load(fx.file), /不在 link-a 的 10\.10\.1\.0\/24/);

    fx = writeFixture((doc) => {
      doc.impairment.a_to_b.link = "link-a";
    });
    fixtures.push(fx.dir);
    assert.throws(() => topology.load(fx.file), /不是该路径的出口链路/);

    fx = writeFixture((doc) => {
      doc.routes[0].via = "10.10.2.2";
    });
    fixtures.push(fx.dir);
    assert.throws(() => topology.load(fx.file), /不在共享链路上/);

    fx = writeFixture((doc) => {
      doc.captures.e2e2 = { node: "receiver", link: "link-b", role: "end-to-end" };
    });
    fixtures.push(fx.dir);
    assert.throws(() => topology.load(fx.file), /必须包含且只包含一个/);

    fx = writeFixture((doc) => {
      // 入/出口必须不同，否则会先触发“入/出链路相同”；这里专门触发起点未接入。
      doc.paths.a_to_b.hops[0].ingress_link = "link-b";
      doc.paths.a_to_b.hops[0].egress_link = "link-a";
    });
    fixtures.push(fx.dir);
    assert.throws(() => topology.load(fx.file), /起点 sender 没有接入 link-b/);
  } finally {
    for (const dir of fixtures) {
      try { fs.rmSync(dir, { recursive: true, force: true }); } catch (e) {}
    }
  }

  console.log("[OK] topology tests passed");
}

try {
  main();
} finally {
  topology.clearCache();
  if (savedTopology === undefined) delete process.env.TOPOLOGY;
  else process.env.TOPOLOGY = savedTopology;
}
