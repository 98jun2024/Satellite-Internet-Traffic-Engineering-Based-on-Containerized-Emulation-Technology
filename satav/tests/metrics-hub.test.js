"use strict";
// W2 自检：link-params 校验/覆盖层 + metrics-hub 的 v2 口径与 tc 交叉校验。
// 运行：node tests/metrics-hub.test.js

const assert = require("assert");
const lp = require("../server/link-params");
const hub = require("../server/metrics-hub");

function main() {
  // 1. 范围校验
  let v = lp.validateParams({ delay_ms: 100, jitter_ms: 10, rate_kbps: 600, loss_pct: 1, loss_model: "random" });
  assert(v.ok);
  assert.strictEqual(v.params.loss_pct, 1);
  v = lp.validateParams({ loss_pct: 150 });
  assert(!v.ok && v.errors[0].field === "loss_pct");
  v = lp.validateParams({ rate_kbps: 2000000 });
  assert(!v.ok);
  v = lp.validateParams({ delay_ms: -1 });
  assert(!v.ok);
  v = lp.validateParams({ loss_model: "bogus" });
  assert(!v.ok);
  v = lp.validateParams({ rate_kbps: 0 }); // 0 作为“不限速”哨兵
  assert(v.ok && v.params.rate_kbps === 0);

  // 2. tc 命令计划
  const plan = lp.buildApplyCommands("eth0", { delay_ms: 100, rate_kbps: 600, loss_pct: 1, loss_model: "random" });
  assert(plan.commands.some((c) => c.includes("htb rate 600kbit")));
  assert(plan.commands.some((c) => c.includes("netem delay 100ms loss 1%")));

  // 3. GE 参数映射：接口 0..1 → tc gemodel 百分比，且 p/r 顺序按 iproute2 实测语义
  const ge = lp.buildNetemArgs({
    loss_model: "gilbert_elliott", p_gb: 0.02, p_bg: 0.25,
    loss_good: 0, loss_bad: 0.5,
  });
  assert.deepStrictEqual(ge, ["loss", "gemodel", "25", "2", "0", "50"]);

  // 4. 中断覆盖层保留基础配置（G12 回归）
  const outage = lp.overlayOutage({ rate_kbps: 600, delay_ms: 100, jitter_ms: 10 });
  assert.strictEqual(outage.rate_kbps, 600);
  assert.strictEqual(outage.outage, true);
  const sw = lp.overlaySwitch({ rate_kbps: 600, delay_ms: 100 }, 50);
  assert.strictEqual(sw.delay_ms, 150);
  assert.strictEqual(sw.rate_kbps, 600);

  // 4. tc 计数解析与增量
  const raw = [
    "qdisc htb 1: root refcnt 2",
    " Sent 1000 bytes 10 pkt (dropped 2, overlimits 0 requeues 0)",
    "qdisc netem 10: parent 1:1",
    " Sent 1000 bytes 10 pkt (dropped 3, overlimits 0 requeues 0)",
  ].join("\n");
  const counters = hub.parseTcCounters(raw);
  // 根 htb 与子 netem 报的是同一批 drop，取最大值而不是相加。
  assert.strictEqual(counters.dropped, 3);
  assert.strictEqual(counters.sent_pkts, 10);
  const delta = hub.deltaCounters({ dropped: 8, sent_pkts: 20, sent_bytes: 2000 }, { dropped: 5, sent_pkts: 10, sent_bytes: 1000 });
  assert.strictEqual(delta.dropped, 3);
  assert.strictEqual(delta.sent_pkts, 10);

  // 5. metrics v2：measured 字段、配置字段、交叉校验
  const pcap = {
    a_to_b: {
      src: "measured", window_s: 1, packets: 100, ts_packets: 700,
      throughput_kbps: 600, loss_pct: 1.0, lost_packets: 7,
      duplicate_pct: 0, reorder_pct: 0, jitter_ms: 9.6, loss_burst_max: 1,
      by_pid: { "0x0100": { packets: 700, lost_packets: 7 } },
    },
    b_to_a: { src: "measured", window_s: 1, packets: 0, ts_packets: 0, throughput_kbps: null, loss_pct: null, lost_packets: 0, duplicate_pct: null, reorder_pct: null, jitter_ms: null, loss_burst_max: 0, by_pid: {} },
  };
  const m = hub.buildMetricsV2({
    runId: "t", ts: 1,
    config: { a_to_b: { delay_ms: 100, jitter_ms: 10, rate_kbps: 600, loss_pct: 1 }, b_to_a: { delay_ms: 100 } },
    pcap,
    tc: { a_to_b: { dropped: 1, sent_pkts: 100 }, b_to_a: null },
    video: { codec: "h264", width: 854, height: 480, fps: 25, bitrate_kbps: 980 },
    tx_kbps: 1000,
  });
  assert.strictEqual(m.v, 2);
  assert.strictEqual(m.link.src, "measured");
  assert.strictEqual(m.link.a_to_b.loss_pct, 1);
  assert.strictEqual(m.link.a_to_b.cross_check.validity, "ok");
  assert.strictEqual(m.network.loss_src, "measured");
  assert.strictEqual(m.network.rtt_src, "configured");
  assert.strictEqual(m.config.src, "configured");

  // 5.1 折算比例用实测 ts_packets/packets，而不是固定 7：
  // 每 UDP 只有 5 个 payload TS 时，5 个丢失 TS 应对应 1 个 UDP 丢包。
  const cc = hub.buildCrossCheck(
    { packets: 100, ts_packets: 500, lost_packets: 5 },
    null,
    { packets: 100, ts_packets: 500, lost_packets: 5 },
    { dropped: 1, sent_pkts: 99 }
  );
  assert.strictEqual(cc.pcap_udp_lost, 1);
  assert.strictEqual(cc.validity, "ok");

  // 6. 无 pcap 时明确 unavailable，不用 0 冒充
  const m2 = hub.buildMetricsV2({
    runId: "t2", ts: 2,
    config: { a_to_b: { delay_ms: 100, loss_pct: 1 }, b_to_a: { delay_ms: 100 } },
    pcap: null, tc: {},
  });
  assert.strictEqual(m2.link.src, "unavailable");
  assert.strictEqual(m2.link.a_to_b.loss_pct, null);
  assert.strictEqual(m2.network.loss_src, "configured");

  console.log("metrics-hub tests OK");
}

main();
