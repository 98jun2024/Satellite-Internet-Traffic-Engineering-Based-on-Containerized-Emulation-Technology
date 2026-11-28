#!/usr/bin/env node
"use strict";
// 实验步骤脚本：直接调用 link-agent 下发/重置链路损伤。
// 默认 docker 后端（注入点来自 topology/chain-1.json），netns 后端显式加 LINK_BACKEND=netns。
//
// 用法：
//   node scripts/link-ctl.js status
//   node scripts/link-ctl.js init
//   node scripts/link-ctl.js apply a_to_b '{"delay_ms":100,"loss_pct":1}'
//   node scripts/link-ctl.js reset [a_to_b|b_to_a|all]
//   node scripts/link-ctl.js outage a_to_b 5000
//   node scripts/link-ctl.js switch a_to_b 120 2000

process.env.LINK_BACKEND = process.env.LINK_BACKEND || "docker";
const linkAgent = require("../server/link-agent");

class CliError extends Error {
  constructor(code) {
    super("cli_error");
    this.code = code;
  }
}

function usage() {
  console.error(
    [
      "用法：",
      "  node scripts/link-ctl.js status",
      "  node scripts/link-ctl.js init",
      "  node scripts/link-ctl.js apply <a_to_b|b_to_a> '<json>'",
      "  node scripts/link-ctl.js reset [a_to_b|b_to_a|all]",
      "  node scripts/link-ctl.js outage <a_to_b|b_to_a> <ms>",
      "  node scripts/link-ctl.js switch <a_to_b|b_to_a> <add_delay_ms> <outage_ms>",
    ].join("\n")
  );
  throw new CliError(1);
}

function print(value) {
  console.log(JSON.stringify(value, null, 2));
}

function fail(message, details) {
  console.error(message);
  if (details !== undefined) print(details);
  throw new CliError(2);
}

function parseJson(text) {
  try {
    return JSON.parse(text);
  } catch (e) {
    fail(`JSON 解析失败：${e.message}`);
  }
}

function main() {
  const argv = process.argv.slice(2);
  const command = argv[0];
  if (!command) usage();

  let result;
  switch (command) {
    case "status":
      print(linkAgent.getStatus());
      break;
    case "init":
      result = linkAgent.init();
      print(result);
      if (!result.ok) process.exitCode = 2;
      break;
    case "apply": {
      const direction = argv[1];
      if (!direction) usage();
      result = linkAgent.applyLink(direction, parseJson(argv[2] || "{}"));
      print(result);
      if (!result.ok) process.exitCode = 2;
      break;
    }
    case "reset": {
      const target = argv[1] || "all";
      result = target === "all" ? linkAgent.resetAll() : linkAgent.reset(target);
      print(result);
      if (!result.ok) process.exitCode = 2;
      break;
    }
    case "outage": {
      const direction = argv[1];
      const ms = Number(argv[2]);
      if (!direction || !Number.isFinite(ms)) usage();
      result = linkAgent.triggerOutage(direction, ms);
      print(result);
      if (!result.ok) process.exitCode = 2;
      break;
    }
    case "switch": {
      const direction = argv[1];
      const addDelay = Number(argv[2]);
      const outage = Number(argv[3]);
      if (!direction || !Number.isFinite(addDelay) || !Number.isFinite(outage)) usage();
      result = linkAgent.triggerSwitch(direction, addDelay, outage);
      print(result);
      if (!result.ok) process.exitCode = 2;
      break;
    }
    case "caps":
      print(linkAgent.capabilities());
      break;
    default:
      usage();
  }
}

try {
  main();
} catch (e) {
  if (e instanceof CliError) {
    process.exitCode = e.code;
  } else {
    console.error(e && e.stack ? e.stack : String(e));
    process.exitCode = 1;
  }
}
