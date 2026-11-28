# M1 单路由器实验

本目录只放 M1 实验自己的东西；共享运行时（`server/`、`docker/router/`、通用脚本、单测）仍在仓库根目录。

## 目录

```text
experiments/m1-single-router/
├── experiment.json              # 拓扑 id / topology / compose 的映射
├── topology/chain-1.json        # 单一事实源
├── compose/docker-compose.yml   # sender + r1 + receiver
├── scripts/
│   ├── acceptance.js/.sh        # M1 拓扑 / tc / RTT / 证据验收
│   ├── e2e.js/.sh               # 端到端媒体 run + 报告校验
│   ├── all.sh                   # 语法 -> 单测 -> 验收 -> e2e
│   ├── smoke.sh                 # 容器冒烟
│   └── validate-tc.sh           # 兼容入口，转 acceptance
└── docs/
    ├── acceptance.md            # 验收记录
    └── implementation.md        # 实施说明
```

## 启动

```bash
# 正常启动（容器 + 后端），默认 chain-1
LINK_BACKEND=docker bash scripts/restart.sh

# 或显式指定
LINK_BACKEND=docker TOPOLOGY=chain-1 bash scripts/restart.sh
```

## 实验

```bash
# 统一入口（推荐）
bash scripts/run-experiment.sh chain-1 all
bash scripts/run-experiment.sh chain-1 acceptance
bash scripts/run-experiment.sh chain-1 e2e
bash scripts/run-experiment.sh chain-1 smoke

# 或直接调用本目录脚本
bash experiments/m1-single-router/scripts/all.sh
bash experiments/m1-single-router/scripts/acceptance.sh
bash experiments/m1-single-router/scripts/e2e.sh
bash experiments/m1-single-router/scripts/smoke.sh
```

## 停止

```bash
bash scripts/stop-server.sh
docker compose down          # 根目录兼容入口，指向本实验 compose
```

## 拓扑

```text
sender 10.10.1.10 -- link-a 10.10.1.0/24 -- r1(10.10.1.2 / 10.10.2.2) -- link-b 10.10.2.0/24 -- receiver 10.10.2.10
```

- tc 注入点：`a_to_b` 在 `r1/link-b` 出口，`b_to_a` 在 `r1/link-a` 出口。
- 抓包：`receiver/link-b` 端到端（入 metrics）；`r1/link-b` 逐跳证据（只进报告）。
