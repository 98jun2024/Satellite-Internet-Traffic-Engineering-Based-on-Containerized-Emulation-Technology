# M2 三路由器实施说明

## 1. 拓扑与地址

| 链路 | 网段 | 连接 |
| --- | --- | --- |
| link-a | 10.10.1.0/24 | sender 10.10.1.10 ↔ r1 10.10.1.2 |
| link-b | 10.10.2.0/24 | r1 10.10.2.2 ↔ r2 10.10.2.3 |
| link-c | 10.10.3.0/24 | r2 10.10.3.2 ↔ r3 10.10.3.3 |
| link-d | 10.10.4.0/24 | r3 10.10.4.2 ↔ receiver 10.10.4.10 |

- `paths.a_to_b`：r1 → r2 → r3。
- `impairment.a_to_b`：r2/link-c；`impairment.b_to_a`：r2/link-b。
- 每实验只在一个 hop 注入 tc；其他 hop 只抓包/`tc -s` 观测。

## 2. 抓包矩阵

| 抓包点 | 位置 | 段 |
| --- | --- | --- |
| `sender_out` | sender/link-a | link-a 上游 |
| `r1_in` | r1/link-a | link-a 下游 / r1/link-b 上游 |
| `r2_in` | r2/link-b | r1/link-b 下游 / r2/link-c 上游 |
| `r2_out` | r2/link-c | 注入点 post-qdisc 证据 |
| `r3_in` | r3/link-c | r2/link-c 下游 / r3/link-d 上游 |
| `e2e` | receiver/link-d | 端到端 / r3/link-d 下游 |

`hopSegments.a_to_b` 定义 4 段；`r2_out` 只作为 `post_qdisc` 证据，不参与增量计算的 upstream/downstream，避免双计。

## 3. 逐跳指标

```text
delta_lost = max(0, downstream.lost_packets - upstream.lost_packets)
hop_loss_pct = delta_lost / (upstream.ts_packets + delta_lost) × 100
```

- 只有注入 hop 有 tc 计数，做 `tc_cross_check`；其他 hop 标 `pcap_only`。
- metrics v3：保留 v2 的 `link.a_to_b/b_to_a`，新增 `link.hops[]`。
- 逐跳 OWD 未测；报告中只写注入 hop 的配置时延，其他为“未采集”。

## 4. 报告

- 第 3.1 节：路径摘要（r1/r2/r3）、逐跳路径表、注入点、抓包点。
- 第 3.2 节：traceroute、各 router `ip route`、`ip_forward`、r2 `tc -s`。
- 第 7.1 节：逐跳表（段、上游→下游、丢包增量、吞吐、抖动、注入标记、校验）。
- 第 10 节：非注入 hop 丢包超阈值、劣化点与注入点不一致、抓包缺失/suspect 告警。

## 5. 切换与容器

- M2 容器：`m2-satav-sender`、`m2-r1`、`m2-r2`、`m2-r3`、`m2-satav-receiver`。
- Compose 项目：`satav-chain-3`。
- M1/M2 共用 10.10.x 网段，`scripts/switch-experiment.sh` 会在启动前 down 其他实验项目。
- `scripts/restart.sh` 通过 `experiments/*/experiment.json` 解析 compose，不写死 M1。
