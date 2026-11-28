# M2 三路由器实验

本目录只放 M2 实验自己的 topology/compose/脚本/文档；共享运行时仍在仓库根目录。

## 拓扑

```text
sender 10.10.1.10 -- link-a -- r1(10.10.1.2 / 10.10.2.2)
r1 -- link-b -- r2(10.10.2.3 / 10.10.3.2)
r2 -- link-c -- r3(10.10.3.3 / 10.10.4.2)
r3 -- link-d -- receiver 10.10.4.10
```

- 默认注入点：`r2/link-c`（A→B）、`r2/link-b`（B→A）。
- 6 个抓包点：`sender_out`、`r1_in`、`r2_in`、`r2_out`、`r3_in`、`e2e`。
- 逐跳段：link-a、r1/link-b、r2/link-c（注入）、r3/link-d。

## 目录

```text
experiments/m2-three-router/
├── experiment.json              # id=chain-3
├── topology/chain-3.json
├── compose/
│   ├── docker-compose.yml       # topology-gen.js 生成
│   └── routes.sh                # topology-gen.js 生成（调试用）
├── scripts/
│   ├── acceptance.js/.sh
│   ├── e2e.js/.sh
│   ├── all.sh
│   ├── smoke.sh
│   └── localization.sh
└── docs/
    ├── acceptance.md
    └── implementation.md
```

## 启动

```bash
# 正常启动（会先停止其他实验项目，再启动 chain-3）
LINK_BACKEND=docker TOPOLOGY=chain-3 bash scripts/restart.sh
```

容器带 `m2-` 前缀，Compose 项目名 `satav-chain-3`。M1/M2 共用 10.10.x 网段，**不能同时启动**；切换脚本会自动 down 其他实验。

## 实验

```bash
node scripts/topology-gen.js chain-3        # 改 topology 后重新生成 compose

bash scripts/run-experiment.sh chain-3 acceptance
bash scripts/run-experiment.sh chain-3 e2e
bash scripts/run-experiment.sh chain-3 localization
bash scripts/run-experiment.sh chain-3 all
bash scripts/run-experiment.sh chain-3 smoke
```

## 停止

```bash
bash scripts/stop-server.sh
docker compose -f experiments/m2-three-router/compose/docker-compose.yml down
```
