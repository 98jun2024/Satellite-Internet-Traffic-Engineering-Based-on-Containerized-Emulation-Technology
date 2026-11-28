#!/usr/bin/env node
"use strict";
// 一致性检查：当前实验的 topology 与 compose 的地址/网段必须一致。
// 默认使用 experiment.json 里登记的 compose；可用 --compose 覆盖。
//
// 用法：
//   node scripts/check-topology.js            # Docker 不可用时打印 SKIP 并返回 0
//   node scripts/check-topology.js --strict   # 任何检查失败（含 Docker 不可用）返回 2
//   node scripts/check-topology.js --compose experiments/m1-single-router/compose/docker-compose.yml

const { spawnSync } = require("child_process");
const topology = require("../server/topology");

const args = process.argv.slice(2);
const strict = args.includes("--strict");
const composeIndex = args.indexOf("--compose");
const composeArg = composeIndex >= 0 ? args[composeIndex + 1] : null;
let failed = 0;

function info(message) {
  console.log(`[INFO] ${message}`);
}
function ok(message) {
  console.log(`[PASS] ${message}`);
}
function fail(message) {
  failed++;
  console.log(`[FAIL] ${message}`);
}

let compose = null;
const experiment = topology.experimentInfo(process.env.TOPOLOGY || "chain-1");
const composeFile = composeArg || (experiment && experiment.compose) || null;
const composeArgs = ["compose"];
if (composeFile) composeArgs.push("-f", composeFile);
composeArgs.push("config", "--format", "json");

const run = spawnSync("docker", composeArgs, {
  encoding: "utf8",
  timeout: 15000,
});
if (run.status !== 0 || !run.stdout) {
  const message =
    `无法执行 docker compose${composeFile ? ` -f ${composeFile}` : ""} config --format json` +
    "（Docker 未安装、compose 版本过旧，或文件不存在）";
  if (strict) fail(message);
  else {
    console.log(`[SKIP] ${message}`);
    process.exit(0);
  }
} else {
  try {
    compose = JSON.parse(run.stdout);
  } catch (e) {
    fail(`docker compose config 输出不是 JSON：${e.message}`);
  }
}

let topo = null;
try {
  topo = topology.describe();
  info(`topology ${topo.id} sha256=${topo.sha256.slice(0, 12)}`);
} catch (e) {
  fail(`topology 加载失败：${e.message}`);
}

if (compose && topo) {
  const doc = topo.doc;
  for (const [link, net] of Object.entries(doc.networks || {})) {
    const actual = compose.networks && compose.networks[link];
    if (!actual) {
      fail(`compose 缺少网络 ${link}`);
      continue;
    }
    const ipam = actual.ipam && Array.isArray(actual.ipam.config) ? actual.ipam.config[0] : null;
    if (!ipam) {
      fail(`compose 网络 ${link} 缺少 ipam.config`);
      continue;
    }
    if (ipam.subnet !== net.subnet) {
      fail(`网络 ${link} 网段不一致：compose=${ipam.subnet} topology=${net.subnet}`);
    } else {
      ok(`网络 ${link} 网段 ${net.subnet}`);
    }
    if (ipam.gateway !== net.gateway) {
      fail(`网络 ${link} 网关不一致：compose=${ipam.gateway} topology=${net.gateway}`);
    } else {
      ok(`网络 ${link} 网关 ${net.gateway}`);
    }
  }

  for (const [name, node] of Object.entries(doc.nodes || {})) {
    const services = compose.services || {};
    const serviceKey = Object.keys(services).find(
      (key) => key === node.container || (services[key] && services[key].container_name === node.container)
    );
    const service = serviceKey ? services[serviceKey] : null;
    if (!service) {
      fail(`compose 缺少服务 ${node.container}（节点 ${name}）`);
      continue;
    }
    for (const [link, iface] of Object.entries(node.interfaces || {})) {
      const net = service.networks && service.networks[link];
      if (!net) {
        fail(`服务 ${node.container} 未接入 ${link}`);
        continue;
      }
      if (net.ipv4_address !== iface.address) {
        fail(
          `服务 ${node.container} 在 ${link} 的地址不一致：` +
          `compose=${net.ipv4_address} topology=${iface.address}`
        );
      } else {
        ok(`服务 ${node.container} ${link} ${iface.address}`);
      }
    }
  }
}

console.log("");
if (failed > 0) {
  console.log(`[FAIL] ${failed} 项不一致`);
  process.exit(2);
}
console.log("[OK] compose 与 topology 一致");
