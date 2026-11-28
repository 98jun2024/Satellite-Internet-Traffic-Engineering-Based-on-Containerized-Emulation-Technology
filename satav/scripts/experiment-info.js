#!/usr/bin/env node
"use strict";
// 实验注册表解析：从 experiments/*/experiment.json 找 topology id 对应的
// 实验目录、topology 文件和 compose 文件。
//
// 用法：
//   node scripts/experiment-info.js chain-1
//   node scripts/experiment-info.js chain-1 --field compose
//   node scripts/experiment-info.js chain-1 --field topology
//   node scripts/experiment-info.js chain-1 --field dir
//   node scripts/experiment-info.js --list
//   node scripts/experiment-info.js --list --field compose

const topology = require("../server/topology");

const args = process.argv.slice(2);
const idArg = args.find((arg) => !arg.startsWith("--"));
const fieldIndex = args.indexOf("--field");
const field = fieldIndex >= 0 ? args[fieldIndex + 1] : null;

function printList() {
  const list = topology.listExperiments()
    .map((experiment) => topology.experimentInfo(experiment.manifest.id))
    .filter(Boolean);
  if (field) {
    for (const item of list) {
      if (item[field] !== undefined && item[field] !== null) {
        process.stdout.write(String(item[field]) + "\n");
      }
    }
    return;
  }
  console.log(JSON.stringify(list, null, 2));
}

function printOne() {
  const id = idArg || process.env.TOPOLOGY || "chain-1";
  const info = topology.experimentInfo(id);
  if (!info) {
    console.error(`找不到实验：${id}`);
    process.exitCode = 1;
    return;
  }
  const output = {
    id: info.id,
    name: info.name,
    dir: info.dir,
    topology: info.topology,
    compose: info.compose,
  };
  if (field) {
    if (output[field] === undefined || output[field] === null) {
      console.error(`实验 ${info.id} 没有字段 ${field}`);
      process.exitCode = 2;
      return;
    }
    process.stdout.write(String(output[field]));
    return;
  }
  console.log(JSON.stringify(output, null, 2));
}

if (args.includes("--list")) printList();
else printOne();
