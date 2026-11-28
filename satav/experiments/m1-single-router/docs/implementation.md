# M1 单路由器实施说明

> 对照方案：`docs/容器网络仿真演进方案.md` 的 M1。
> 实验目录：`experiments/m1-single-router/`。
> 验收记录：`experiments/m1-single-router/docs/acceptance.md`。

## 1. 拓扑

```text
sender 10.10.1.10 ── link-a 10.10.1.0/24 ── r1(10.10.1.2 / 10.10.2.2) ── link-b 10.10.2.0/24 ── receiver 10.10.2.10
```

- 两个 Docker bridge：`link-a`、`link-b`（网关统一 `.254`）。
- `r1` 是唯一跨网段转发点，`ip_forward=1`。
- tc 注入点：
  - `a_to_b` → `r1` 的 link-b 出口；
  - `b_to_a` → `r1` 的 link-a 出口。
- 抓包点：
  - `receiver/link-b`：端到端 pcap，入 metrics v2；
  - `r1/link-b`：A→B 逐跳证据 pcap，只进报告。

## 2. 目录

```text
experiments/m1-single-router/
├── experiment.json              # id=chain-1, topology, compose 映射
├── topology/chain-1.json        # 拓扑单一事实源
├── compose/docker-compose.yml   # sender + r1 + receiver
├── scripts/
│   ├── acceptance.js/.sh        # M1 验收
│   ├── e2e.js/.sh               # 端到端 + 报告校验
│   ├── all.sh                   # 全流程
│   ├── smoke.sh                 # 容器冒烟
│   └── validate-tc.sh           # 兼容入口
└── docs/
    ├── acceptance.md
    └── implementation.md
```

共享运行时仍在仓库根目录：`server/`、`docker/router/`、`scripts/` 通用脚本、`tests/` 单测、`docs/` 方案与口径。

## 3. 关键设计

### 3.1 路径与注入点分离

`topology/chain-1.json` 中：

- `paths.a_to_b` / `paths.b_to_a`：完整逐跳列表，只用于报告和状态；
- `impairment.a_to_b` / `impairment.b_to_a`：每个方向唯一的 tc 注入点。

M2 增加 r2/r3 时，路径列表可以变长，但每次实验仍然只在一个 hop 注入 netem。

### 3.2 接口名运行时反查

`server/topology.js` 用 `docker exec <container> ip -o -4 addr show` 按 IP 反查接口名。link-agent / metrics-hub / pcap / 报告都使用同一映射。

### 3.3 路由生命周期

`server/topology-runtime.js` 提供幂等路由/转发/连通性检查：

- `scripts/topology-apply.js`：手工执行；
- `scripts/restart.sh`：启动后端前自动执行（`--no-traceroute`）；
- `link-agent-docker.init()`：server 启动时再检查一次。

## 4. 运行链路

### 4.1 server 启动

1. `LINK_BACKEND=docker` 时通过 `experiment.json` 找到 `topology/chain-1.json`，记录快照；
2. `linkAgent.init()`：节点运行 → 接口解析 → `ip_forward` → 静态路由 → ping；
3. 失败只告警，不阻塞 HTTP/WS 启动；`scripts/restart.sh` 会在 topology 未就绪时终止。

### 4.2 一次 run

1. 首个二进制分片创建 run，写入 `topology` 快照；
2. `receiver/link-b` 端到端 tcpdump；`r1/link-b` 逐跳证据 tcpdump；
3. forwarder 使用 topology 的 receiver 地址（10.10.2.10）；
4. 每秒写 metrics；tc 计数从 `impairment` 注入点读取；
5. 停止推流后：停止 ffmpeg/tcpdump → 采集 `pathEvidence` → 质量分析 → 写报告。

### 4.3 报告第 3 节

- 3.1 拓扑快照：路径摘要（含“路径上的 L3 路由器”）、链路/节点/路径表、注入点、抓包点；
- 3.2 路径证据：traceroute、各节点 `ip route`、r1 `ip_forward`、注入接口 `tc -s`。

## 5. 启动与实验

```bash
# 正常启动（容器 + 后端）
LINK_BACKEND=docker bash scripts/restart.sh
# 或显式
LINK_BACKEND=docker TOPOLOGY=chain-1 bash scripts/restart.sh

# 实验
bash experiments/m1-single-router/scripts/all.sh
bash experiments/m1-single-router/scripts/acceptance.sh
bash experiments/m1-single-router/scripts/e2e.sh
bash experiments/m1-single-router/scripts/smoke.sh
```

## 6. M1 范围边界

- 只在一个 hop 注入损伤；多 hop 逐跳注入/定位留到 M2。
- 逐跳 pcap 只有 `r1/link-b` 一份证据，不参与 metrics 聚合；多抓包点聚合留到 M2。
- metrics 仍是 v2；不新增 `hops` 字段，前端不改。
- compose 手写，`chain-1.json` 不生成 compose；用 `scripts/check-topology.js` 防止漂移。生成器 `topology-gen.js` 留到 M2。
