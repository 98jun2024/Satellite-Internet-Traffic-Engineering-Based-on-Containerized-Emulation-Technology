"use strict";
// M4 报告自检：OSPF 拓扑章节、3.3 故障切换章节、M4 不做逐跳指标的说明。
// 不调用 Docker；运行：node tests/report-m4.test.js

const assert = require("assert");
const topology = require("../server/topology");
const report = require("../server/report");

const savedTopology = process.env.TOPOLOGY;

function evidence(label) {
  return {
    label,
    routing: "ospf",
    traceroute: { output: `traceroute to 10.10.6.10\n 1  10.10.5.2\n 2  10.10.7.3\n 3  10.10.8.3\n 4  10.10.6.10` },
    ospf: {
      routers: [
        {
          name: "r1",
          container: "m4-r1",
          neighborsText: "10.10.255.2 1 Full/- ...",
          ospfRoutesText: "10.10.6.0/24 via 10.10.7.3",
        },
      ],
    },
  };
}

function main() {
  process.env.TOPOLOGY = "ospf-mesh";
  topology.clearCache();
  const topo = topology.describe();

  const topologyText = report.topologySection({
    topology: topo,
    linkBackend: "docker",
    pathEvidence: null,
  }).join("\n");
  assert(topologyText.includes("| 路由协议 | OSPF（area 0） |"));
  assert(topologyText.includes("**拓扑示意**"));
  assert(topologyText.includes("r4（冗余，cost 50）"), "M4 示意图缺少 r4");
  assert(
    topologyText.includes("sender -- r1 -- r2 -- r5 -- receiver"),
    "M4 示意图主路径不正确"
  );
  assert(topologyText.includes("r3 ----+"), "M4 示意图缺少 r3 连接");
  assert(topologyText.includes("**OSPF 路由器**"));
  assert(topologyText.includes("a_to_b 备路径 via-r3"));
  assert(topologyText.includes("故障场景：primary-down"));
  assert(topologyText.includes("未配置 tc 注入点"));

  const run = {
    topology: topo,
    faults: [{
      faultId: "primary-down",
      type: "link_down",
      node: "r2",
      link: "link-25",
      startedAt: "2026-11-03T12:43:59.256Z",
      switchMs: 168,
      recoveryMs: 166,
      restoreMs: 5387,
      neighborsFullMs: 921,
      ok: true,
      before: evidence("before"),
      afterFault: evidence("after"),
      afterRestore: evidence("after-restore"),
    }],
  };
  const faultText = report.faultSection(run).join("\n");
  assert(faultText.includes("### 3.3 动态路由与故障切换"));
  assert(faultText.includes("| primary-down | link_down | r2/link-25 |"));
  assert(faultText.includes("168 ms"));
  assert(faultText.includes("5387 ms"));
  assert(faultText.includes("**故障前 traceroute**"));
  assert(faultText.includes("**故障后 traceroute**"));
  assert(faultText.includes("**恢复后 traceroute**"));

  const noFaults = report.faultSection({ topology: topo, faults: [] }).join("\n");
  assert(noFaults.includes("本次 run 未注入故障"));

  // M4 没有 hopSegments 时不应输出 M2 的“需要 captureChains”告警。
  const warnings = report.hopWarnings(run, []);
  assert(!warnings.some((w) => w.includes("M2 拓扑需要")));

  console.log("[OK] report M4 tests passed");
}

try {
  main();
} finally {
  topology.clearCache();
  if (savedTopology === undefined) delete process.env.TOPOLOGY;
  else process.env.TOPOLOGY = savedTopology;
}
