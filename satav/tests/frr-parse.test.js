"use strict";
// FRR 输出解析与接口命令构造（不调用 Docker）。
// 运行：node tests/frr-parse.test.js

const assert = require("assert");
const frr = require("../server/frr");

function main() {
  const text = [
    "Neighbor ID     Pri State           Up Time         Dead Time Address         Interface                        RXmtL RqstL DBsmL",
    "10.10.255.2       1 Full/DR         18.716s           31.282s 10.10.7.3       eth1:10.10.7.2                      1     0     0",
    "10.10.255.3       1 2-Way/DROther   2.557s            37.441s 10.10.9.3       eth2:10.10.9.2                      0     0     0",
    "10.10.255.4       1 Full/-          6.108s             0.892s 10.10.11.3      eth0:10.10.11.2                     0     0     0",
  ].join("\n");
  const items = frr.parseNeighbors(text);
  assert.strictEqual(items.length, 3);
  assert.strictEqual(items[0].id, "10.10.255.2");
  assert.strictEqual(items[0].state, "Full/DR");
  assert.strictEqual(items[0].interface, "eth1");
  assert.strictEqual(items[0].full, true);
  assert.strictEqual(items[1].full, false);
  assert.strictEqual(items[2].state, "Full/-");
  assert.strictEqual(items[2].full, true);

  const plan = frr.buildInterfaceCommands("eth1", 20, {
    hello_ms: 250,
    dead_ms: 1000,
    dead_multiplier: 4,
  });
  assert(plan.minimal);
  assert(plan.commands.includes("ip ospf network point-to-point"));
  assert(plan.commands.includes("ip ospf cost 20"));
  assert(plan.commands.includes("ip ospf dead-interval minimal hello-multiplier 4"));

  const slow = frr.buildInterfaceCommands("eth2", 10, {
    hello_ms: 1000,
    dead_ms: 4000,
    dead_multiplier: 2,
  });
  assert(slow.commands.includes("ip ospf hello-interval 1"));
  assert(slow.commands.includes("ip ospf dead-interval 4"));

  console.log("[OK] frr parse tests passed");
}

main();
