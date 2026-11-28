# M2 三路由器验收记录

> 拓扑：`sender -- link-a -- r1 -- link-b -- r2 -- link-c -- r3 -- link-d -- receiver`
> 注入点：`r2/link-c`（A→B）、`r2/link-b`（B→A）。
> 执行日期：2026-10-31。执行机器：Linux 5.15.0-139-generic x64，Node v20.20.2，Docker 28.1.1；容器内 FFmpeg 4.4.2。

## 0. 一键执行

```bash
node scripts/topology-gen.js chain-3
bash scripts/run-experiment.sh chain-3 all
```

分步：

```bash
bash scripts/run-experiment.sh chain-3 acceptance
bash scripts/run-experiment.sh chain-3 e2e
bash scripts/run-experiment.sh chain-3 localization
bash scripts/run-experiment.sh chain-3 smoke
```

## 1. 验收判据

| # | 判据 | 方法 | 结果 |
| --- | --- | --- | --- |
| 1 | 流量经 3 个 router | traceroute 出现 10.10.1.2、10.10.2.3、10.10.3.3 | **PASS** |
| 2 | 损伤在 r2 生效 | 双向各 80ms → ping RTT 增量 120~200ms | **PASS**：0.16 → 160.67ms，delta 160.51ms |
| 3 | 损伤可观测 | r2 的 `tc -s` 含 netem | **PASS**：m2-r2/eth1、eth0 |
| 4 | 丢包定位到 r2 | 逐跳表 r2 行最高，其他行 ~0 | **PASS**：run `20261031-035524-b615`，r2=0.3343%，其他 0% |
| 5 | 关闭 r2 恢复 | localization 阶段 A 逐跳丢包 ~0 | **PASS**：阶段 A run `20261031-035830-4b63`，全部 0% |
| 6 | 报告能回答“哪一跳” | 7.1 逐跳表 + 注入标记 + 第 10 节告警 | **PASS**：4 行逐跳表，r2 行 **是**，tc 校验 ok |

阶段 B（r2 0.5%）run `20261031-035950-098a`：r2=0.4818%，其他 0%，注入行 tc 校验 ok (0.05pp)。

## 2. 口径

- 逐跳丢包 = 下游累计 lost − 上游累计 lost，除以（上游 TS 包数 + 增量）。
- 注入 hop 有 tc 交叉校验；其他 hop 标 `pcap_only`。
- 逐跳吞吐用下游抓包累计 IP 字节 / hub 运行时长；丢包导致的负差值不做吞吐。
- 逐跳 OWD 未测；只报告注入 hop 的配置时延。

## 3. 执行记录

### 3.1 拓扑 / tc / RTT 验收

```text
bash scripts/run-experiment.sh chain-3 acceptance
== 结果：18/18 PASS，0 FAIL ==
```

关键输出：

```text
[PASS] 验收1：traceroute 经过 3 个路由器
 1  10.10.1.2  0.247 ms
 2  10.10.2.3  0.064 ms
 3  10.10.3.3  0.089 ms
[PASS] 基线 ping（未加损伤）：avg=0.16ms loss=0%
[PASS] a_to_b 在 r2/link-c 注入 80ms
[PASS] b_to_a 在 r2/link-b 注入 80ms
[PASS] 验收2：RTT 增量约 160ms：baseline=0.16ms after=160.67ms delta=160.51ms
[PASS] a_to_b 在 r2/link-c 叠加 0.5% 丢包
[PASS] 验收3：tc -s 可观测（a_to_b）：m2-r2/eth1 netem + Sent
[PASS] 验收3：tc -s 可观测（b_to_a）：m2-r2/eth0 netem + Sent
[PASS] 验收4：报告路径证据可采集：traceroute=true ip_route=true tc_s=true
[PASS] 验收5：r2 的 tc -s 证据可采集：m2-r2
```

### 3.2 端到端媒体 run（r2 0.5%）

```text
bash scripts/run-experiment.sh chain-3 e2e
[PASS] run 已完成：20261031-035524-b615 status=completed
[PASS] 报告包含逐跳表
[PASS] 逐跳表有 4 行：4 行
[PASS] 逐跳表标记 r2/link-c 注入：r2/link-c
[PASS] r2 注入跳丢包最高：r2=0.3343% maxOther=0%
[PASS] 注入跳 tc 交叉校验 ok：ok (0.03pp)
[PASS] tc 交叉校验 validity=ok：tc 交叉校验：ok（tc_dropped=15，pcap_lost=79，delta=0.03pp）
== 结果：21/21 PASS，0 FAIL ==
```

产物：

- 报告：`server/reports/20261031-035524-b615.md`
- run：`server/data/20261031-035524-b615/run.json`
- 6 个抓包点：`server/recordings/raw_*.pcap`、`sender_out_*.pcap`、`r1_in_*.pcap`、`r2_in_*.pcap`、`r2_out_*.pcap`、`r3_in_*.pcap`

### 3.3 两阶段定位

```text
bash scripts/run-experiment.sh chain-3 localization
阶段 A（无损伤）：run 20261031-035830-4b63，20/20 PASS，所有 hop 丢包 0%
阶段 B（r2 0.5%）：run 20261031-035950-098a，21/21 PASS，r2=0.4818%，其他 0%
```

### 3.4 容器冒烟

```text
bash scripts/run-experiment.sh chain-3 smoke
[PASS] compose 与 topology 一致
[PASS] 容器运行中：m2-satav-sender / m2-r1 / m2-r2 / m2-r3 / m2-satav-receiver
[PASS] topology 就绪（3 router / 路由 / ip_forward / traceroute）
[PASS] traceroute：10.10.1.2 -> 10.10.2.3 -> 10.10.3.3 -> 10.10.4.10
[PASS] a_to_b 注入接口解析为 r2/eth1；netem 可下发并读回
[PASS] 加损伤后 sender -> 10.10.4.10 仍可达
== 结果：全部 PASS ==
```

### 3.5 M1 回归

```text
bash scripts/run-experiment.sh chain-1 all
M1 验收 14/14 PASS；M1 e2e 16/16 PASS（run 20261031-040147-961a）
```

### 3.6 过程中修正的问题

- `pcap-hub` 对 hop reader 只调 `readNew()`，而 `pcap-metrics` 的 totals 只在 `sample()` 里累加，导致前 3 段为 0、第 4 段 100%；改为先 `sample()` 再 `summary()`。
- 逐跳吞吐原用“下游字节 − 上游字节”，丢包时为负；改为下游累计 IP 字节 / hub 运行时长。
- 最后几个空窗口不读 tc，逐跳注入行校验变成 unavailable；server 保留最近一次 tc 累计值（`tcLastTotal`）供空窗口复用。
- 基线无 qdisc 时报告写“未采集”，e2e 基线检查接受该值。
- M1/M2 共用 10.10.x 网段，新增 `scripts/switch-experiment.sh`，启动前 down 其他实验项目。

结论：M2 三路由器拓扑、r2 注入、6 点抓包、逐跳指标、报告定位和两阶段恢复均通过；M1 不回归。
