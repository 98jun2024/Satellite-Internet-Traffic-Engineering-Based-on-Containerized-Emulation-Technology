#!/usr/bin/env node
"use strict";
// M4 故障注入 CLI：链路 down/up、状态查询、全部恢复。
// 故障点和接口来自 TOPOLOGY 的 failover.fault；接口名运行时按 IP 反查。
//
// 用法：
//   node scripts/fault-ctl.js status
//   node scripts/fault-ctl.js down [fault-id]
//   node scripts/fault-ctl.js up [fault-id]
//   node scripts/fault-ctl.js reset

const topology = require("../server/topology");
const faultAgent = require("../server/fault-agent");

function defaultFaultId() {
  const fault = topology.fault();
  return fault ? fault.id : null;
}

function print(value) {
  console.log(JSON.stringify(value, null, 2));
}

function usage() {
  console.error([
    "用法：",
    "  node scripts/fault-ctl.js status",
    "  node scripts/fault-ctl.js down [fault-id]",
    "  node scripts/fault-ctl.js up [fault-id]",
    "  node scripts/fault-ctl.js reset",
  ].join("\n"));
  process.exitCode = 1;
}

function main() {
  const argv = process.argv.slice(2);
  const command = argv[0];
  if (!command) return usage();
  const id = argv[1] || defaultFaultId();
  if (command !== "reset" && !id) {
    console.error("当前 topology 没有 failover.fault，无法执行 " + command);
    process.exitCode = 1;
    return;
  }

  let result;
  if (command === "status") {
    result = faultAgent.status(id);
  } else if (command === "down") {
    result = faultAgent.down(id);
  } else if (command === "up") {
    result = faultAgent.up(id);
  } else if (command === "reset") {
    result = faultAgent.resetAll();
  } else {
    return usage();
  }
  print(result);
  if (!result.ok) process.exitCode = 2;
}

main();
