"use strict";
// 报告拓扑章节自检：确认第 3.1 节显式写出“路径上的 L3 路由器”和逐方向路径。
// 不需要 Docker；运行：node tests/report-topology.test.js

const assert = require("assert");
const topology = require("../server/topology");
const report = require("../server/report");

const savedTopology = process.env.TOPOLOGY;

function main() {
  process.env.TOPOLOGY = "chain-1";
  topology.clearCache();

  const topo = topology.describe();
  const lines = report.topologySection({
    topology: topo,
    linkBackend: "docker",
    pathEvidence: null,
  });
  const text = lines.join("\n");

  assert(text.includes("**拓扑示意**"), "缺少拓扑示意图");
  assert(
    text.includes("sender --(link-a)-- r1 --(link-b)-- receiver"),
    "拓扑示意图缺少 M1 链路"
  );
  assert(text.includes("**路径摘要**"), "缺少路径摘要");
  assert(text.includes("路径上的 L3 路由器（hop）：r1"), "缺少 L3 路由器摘要");
  assert(
    text.includes(
      "a_to_b：sender 10.10.1.10 -> r1（link-a 10.10.1.2 -> link-b 10.10.2.2）" +
      " -> receiver 10.10.2.10；注入点 r1/link-b"
    ),
    "a_to_b 路径摘要不正确"
  );
  assert(
    text.includes(
      "b_to_a：receiver 10.10.2.10 -> r1（link-b 10.10.2.2 -> link-a 10.10.1.2）" +
      " -> sender 10.10.1.10；注入点 r1/link-a"
    ),
    "b_to_a 路径摘要不正确"
  );
  assert(
    text.includes("| a_to_b | 1 | r1 | link-a (10.10.1.2) | link-b (10.10.2.2) | **是** |"),
    "逐跳路径表缺少 a_to_b 的 r1 行"
  );
  assert(
    text.includes("| b_to_a | 1 | r1 | link-b (10.10.2.2) | link-a (10.10.1.2) | **是** |"),
    "逐跳路径表缺少 b_to_a 的 r1 行"
  );
  assert(text.includes("未采集（run.json 中没有 pathEvidence"), "无 pathEvidence 时应写未采集");

  console.log("[OK] report topology tests passed");
}

try {
  main();
} finally {
  topology.clearCache();
  if (savedTopology === undefined) delete process.env.TOPOLOGY;
  else process.env.TOPOLOGY = savedTopology;
}
