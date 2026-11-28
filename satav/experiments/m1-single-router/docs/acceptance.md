# M1 单路由器验收记录（容器化多跳网络仿真）

> 拓扑：`sender 10.10.1.10 -- link-a 10.10.1.0/24 -- r1(10.10.1.2 / 10.10.2.2) -- link-b 10.10.2.0/24 -- receiver 10.10.2.10`
> 事实源：`experiments/m1-single-router/topology/chain-1.json`；tc 注入点：`r1` 出口（A→B 为 link-b，B→A 为 link-a）。
> 抓包：`receiver/link-b` 端到端（入 metrics）；`r1/link-b` 逐跳证据（只进报告，不并入 metrics v2）。
> 执行日期：2026-10-31。执行机器：Linux 5.15.0-139-generic x64，Node v20.20.2，Docker 28.1.1；宿主 FFmpeg 4.2.7，容器内 FFmpeg 4.4.2；r1 iproute2 5.15.0 / tcpdump 4.99.1。

## 0. 一键执行

```bash
# 全流程（单元测试 -> tc/RTT/证据验收 -> 端到端报告校验）
bash scripts/run-experiment.sh chain-1 all

# 或分步执行：
bash scripts/syntax-check.sh                  # node --check（不需要 Docker）
bash scripts/test.sh                          # 单元测试（不需要 Docker）
node scripts/check-topology.js --compose experiments/m1-single-router/compose/docker-compose.yml --strict
bash scripts/run-experiment.sh chain-1 acceptance   # tc/RTT/证据采集（自动清理 tc）
bash scripts/stop-server.sh                   # 若 8080 被上次实验占用，先清理
bash scripts/run-experiment.sh chain-1 e2e          # 真实媒体 run + 报告章节校验
```

产物：

- 验收输出：终端 `[PASS]/[FAIL]` 列表；
- 端到端 run：`server/data/{runId}/run.json`（含 `topology`、`pathEvidence`）、`server/reports/{runId}.md`；
- 报告证据：第 3 节拓扑快照 / 路径表 / traceroute / 各节点 `ip route` / r1 `ip_forward` / `tc -s`；
- pcap：`server/recordings/raw_*.pcap`（端到端）、`server/recordings/hop_*.pcap`（逐跳证据）。

## 1. 验收判据

| # | 判据 | 脚本检查项 | 结果 |
| --- | --- | --- | --- |
| 1 | 流量确实经 L3 转发 | `acceptance.js`：traceroute 出现 `10.10.1.2` | **PASS**：`10.10.1.2` → `10.10.2.10` |
| 2 | 损伤在路由器上生效 | 双向各 100ms 后，ping RTT 增量 150~300 ms（期望 ~200 ms） | **PASS**：0.17 → 200.42 ms，delta 200.25 ms |
| 3 | 损伤可观测 | `docker exec r1 tc -s qdisc show dev <iface>` 含 `netem` 与 `Sent` | **PASS**：r1/eth1、r1/eth0 均有 netem + Sent |
| 4 | 报告有路径证据 | `e2e.js`：报告含拓扑快照、路径摘要（L3 路由器）、路径表、traceroute、r1 路由、tc -s、逐跳 pcap | **PASS**：run `20261031-033419-7a2e` |
| 5 | 指标链路不回归 | `e2e.js`：报告含 `tc 交叉校验：ok`，pcap 实测丢包/吞吐字段正常 | **PASS**：20s 媒体，tc_dropped=27，pcap_lost=119，delta=0.07pp |

## 2. 口径说明

- **RTT**：netem 是 egress。只在 A→B 注入 100ms 时 ping RTT 约 +100ms；双向各注入 100ms 才是 +200ms。本验收脚本按双向注入执行。
- **pcap 范围**：M1 只把 `receiver/link-b` 的端到端 pcap 接入 metrics v2；`r1/link-b` 的证据 pcap 仅证明“损伤发生在此跳”，多抓包点聚合/逐跳指标留到 M2。
- **接口名**：不依赖 `eth0/eth1` 的创建顺序，`topology.js` 在运行时按 IP 反查接口；`m1-acceptance` 会打印实际映射。
- **tc 计数**：apply/reset 会重建 qdisc，计数从重建时刻开始；跨 run 的累计值不用于本次 run 的交叉校验。

## 3. 执行记录

### 3.1 拓扑 / tc / RTT 验收

```text
bash experiments/m1-single-router/scripts/acceptance.sh
== 结果：14/14 PASS，0 FAIL ==
```

关键输出：

```text
[PASS] traceroute satav-sender -> 10.10.2.10
 1  10.10.1.2  0.168 ms
 2  10.10.2.10  0.077 ms
[PASS] 基线 ping（未加损伤）：avg=0.17ms loss=0%
[PASS] a_to_b 在 r1 出口注入 100ms：{"delay_ms":100}
[PASS] b_to_a 在 r1 出口注入 100ms：{"delay_ms":100}
[PASS] 验收2：RTT 增量约 200ms：baseline=0.17ms after=200.42ms delta=200.25ms
[PASS] 验收3：tc -s 可观测（a_to_b）：r1/eth1 netem + Sent
[PASS] 验收3：tc -s 可观测（b_to_a）：r1/eth0 netem + Sent
[PASS] 验收4：报告路径证据可采集：traceroute=true ip_route=true tc_s=true
```

### 3.2 端到端媒体 run

```text
bash experiments/m1-single-router/scripts/e2e.sh
[PASS] tc 初始清空：scripts/link-ctl.js reset
[PASS] ping satav-sender -> 10.10.2.10 avg=0.149ms loss=0%
[e2e] 生成测试 fMP4：/home/master1/satav-sim-main/server/recordings/m1_test_frag_20s.mp4
[PASS] 推送客户端退出：exit=0
[PASS] run 已完成：20261031-033419-7a2e status=completed
[PASS] 报告包含拓扑快照
[PASS] 报告明确列出路径上的 L3 路由器：r1
[PASS] 报告包含逐跳路径表
[PASS] 报告包含 traceroute 快照：10.10.1.2
[PASS] 报告包含路由器路由快照：r1
[PASS] 报告包含 tc -s 证据
[PASS] 报告包含逐跳证据 pcap
[PASS] 报告包含 pcap 实测丢包/吞吐：见第 7 节
[PASS] tc 交叉校验 validity=ok：tc 交叉校验：ok（tc_dropped=27，pcap_lost=119，delta=0.07pp）
== 结果：16/16 PASS，0 FAIL ==
```

产物：

- 报告：`server/reports/20261031-033419-7a2e.md`
- run 记录：`server/data/20261031-033419-7a2e/run.json`（含 `topology`、`pathEvidence`）
- 端到端 pcap：`server/recordings/raw_*.pcap`
- 逐跳证据 pcap：`server/recordings/hop_r1_to_receiver_*.pcap`

### 3.3 过程中修正的问题

- `server/topology.js` 的 Node `path` 模块与导出函数 `path()` 重名，语法检查发现后改为 `nodePath`。
- `tests/topology.test.js` 的非法路径夹具先触发“入/出链路相同”，改成专门的“起点未接入”夹具。
- tc 交叉校验固定按 7 TS/UDP 折算，实测该流每个 UDP 约 5 个 payload TS，导致 delta 0.32pp suspect；改为按本次 run 实测 `ts_packets / packets` 折算后，delta 降到 0.12pp。
- e2e 增加运行前/结束后 `link-ctl reset`，避免上一轮 qdisc 残留污染下一轮基线。
- e2e 测试媒体从 12s 增加到 20s，把 1% 随机丢包的样本量翻倍，降低交叉校验 delta 的偶发波动（12s 时曾出现 0.18pp，20s 为 0.12pp）。
- 报告 3.1 增加“路径摘要”，显式写出“路径上的 L3 路由器（hop）：r1”以及逐方向 r1 入口/出口；e2e 增加对应检查，最终 16/16 PASS。
- M1 实验文件集中到 `experiments/m1-single-router/`；新增 `experiment.json` 和 `scripts/run-experiment.sh`，启动/验收仍通过 `TOPOLOGY=chain-1` 选择实验。

结论：M1 单路由器拓扑、tc 注入、实测指标、路径证据与报告链路均通过。
