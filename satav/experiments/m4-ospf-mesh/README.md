# M4 OSPF 动态路由实验

> 实施说明：`docs/M4-动态路由实施说明2026-11-03.md`。

本目录只放 M4 实验自己的 topology/compose/FRR 配置/脚本；共享运行时仍在仓库根目录。

## 拓扑

```text
                 r4（冗余，cost 50）
               /  |  \
sender -- r1 -- r2 -- r5 -- receiver       主路径：r1 -> r2 -> r5
             \        /
              r3 ----+                    备路径：r1 -> r3 -> r5
```

- 5 个 FRR router：r1~r5；r4 为冗余节点，不参与主/备路径。
- 主路径：`sender -> r1 -> r2 -> r5 -> receiver`（链路 cost 10+10）。
- 备路径：`sender -> r1 -> r3 -> r5 -> receiver`（链路 cost 20+20）。
- 故障点：`r2/link-25`（r2→r5 主路径），故障类型 `link_down`。
- OSPF：area 0、显式 router-id `10.10.255.x`、`maximum-paths 1`。
- 接口级：`ip ospf network point-to-point`、hello 250ms / dead 1s（minimal multiplier 4）。
- 抓包：只有 `receiver/link-d` 的端到端 pcap；M4 不做逐跳指标。

## 地址

| 链路 | 网段 | 连接 |
| --- | --- | --- |
| link-s | 10.10.5.0/24 | sender 10.10.5.10 ↔ r1 10.10.5.2 |
| link-d | 10.10.6.0/24 | r5 10.10.6.2 ↔ receiver 10.10.6.10 |
| link-12 | 10.10.7.0/24 | r1 10.10.7.2 ↔ r2 10.10.7.3 |
| link-25 | 10.10.8.0/24 | r2 10.10.8.2 ↔ r5 10.10.8.3 |
| link-13 | 10.10.9.0/24 | r1 10.10.9.2 ↔ r3 10.10.9.3 |
| link-35 | 10.10.10.0/24 | r3 10.10.10.2 ↔ r5 10.10.10.3 |
| link-14/24/34/45 | 10.10.11~14.0/24 | r4 冗余连接 |

端点只有显式路由（到 receiver/sender 网段和所有中间网段），router 不再配置业务静态路由。

## 目录

```text
experiments/m4-ospf-mesh/
├── experiment.json                  # id=ospf-mesh
├── topology/ospf-mesh.json          # 拓扑/OSPF/failover 单一事实源
├── compose/
│   ├── docker-compose.yml           # topology-gen.js 生成
│   └── routes.sh                    # 端点路由 + 删 Docker 默认路由
├── frr/<router>/                    # topology-gen.js 生成
│   ├── daemons
│   ├── frr.conf
│   └── vtysh.conf
├── scripts/
│   ├── acceptance.sh/.js            # OSPF 邻居/主路径/断链/回切验收
│   ├── e2e.sh/.js                   # 媒体 run + fault down/up + 报告校验
│   ├── media-fault-client.js
│   ├── smoke.sh
│   └── all.sh
└── out/                              # acceptance 证据（运行时生成）
```

## 启动

```bash
# 首次/改过 topology 后生成 compose + FRR 配置
node scripts/topology-gen.js ospf-mesh

# 构建 FRR 镜像（只需一次；改过 docker/frr-router 后重跑）
docker build -t satav-frr:latest docker/frr-router

# 启动后端（会先 down 其他实验；TOPOLOGY=ospf-mesh）
LINK_BACKEND=docker TOPOLOGY=ospf-mesh bash scripts/restart.sh
```

容器带 `m4-` 前缀，Compose 项目名 `satav-ospf-mesh`。

## 日常演示：摄像头视频 + OSPF + 断链（只用这一条）

```bash
LINK_BACKEND=docker TOPOLOGY=ospf-mesh bash scripts/restart.sh
```

浏览器打开 `http://<虚拟机IP>:8080`，然后：

1. 点 **启动实验**：浏览器摄像头推流，run 开始；
2. 点 **断主链路**：断开 r2/link-25，OSPF 切到 r1→r3→r5；
3. 点 **恢复链路**：链路恢复，路径回切（建议等 5~8s 再停止）；
4. 点 **停止**：生成报告，`### 3.3 动态路由与故障切换` 里有完整切换数据。

“断主链路”按钮只在后端检测到 `failover.fault` 时显示，M1/M2 不会出现。

> 摄像头权限：浏览器只在 HTTPS 或 localhost 下允许采集。远程访问 HTTP 地址时，把 `http://<虚拟机IP>:8080` 加入浏览器的“不安全来源视为安全”白名单，或改用 `http://localhost:8080`。

## 自动化验收（回归用，不看摄像头时跑）

```bash
bash scripts/run-experiment.sh ospf-mesh smoke
bash scripts/run-experiment.sh ospf-mesh acceptance
bash scripts/run-experiment.sh ospf-mesh blackhole
bash scripts/run-experiment.sh ospf-mesh e2e
bash scripts/run-experiment.sh ospf-mesh all
```

手动故障：

```bash
TOPOLOGY=ospf-mesh node scripts/fault-ctl.js down
TOPOLOGY=ospf-mesh node scripts/fault-ctl.js status
TOPOLOGY=ospf-mesh node scripts/fault-ctl.js up
TOPOLOGY=ospf-mesh node scripts/fault-ctl.js reset
```

`fault-ctl` 的 down/up 是独立进程，`up/status` 会直接检查链路状态/qdisc，不依赖进程内状态。

## 验证结果（2026-11-03）

- acceptance：21/21 PASS
  - 断链切换 156ms，端到端 ping 恢复 140ms，总恢复 299ms（≤5s）
  - 故障后 traceroute：`10.10.5.2 -> 10.10.9.3 -> 10.10.10.3 -> 10.10.6.10`
  - 恢复回切约 5.6s（OSPF LSA minimum interval 5s）
- blackhole：12/12 PASS
  - 两端 tc loss 100%，OSPF dead timer 检测并切到备路径
  - 切换 450ms、业务恢复 182ms、清理后回切 179ms
- e2e：19/19 PASS
  - run 记录故障事件；报告包含 `3.3 动态路由与故障切换`
  - 控制面切换 189ms、端到端恢复 172ms、回切 5554ms

## 注意事项

- FRR 官方镜像需要 `SYS_ADMIN`，compose 已加；只给 `NET_ADMIN/NET_RAW` 时 ospfd 会因 `cap_set_proc` 失败退出。
- `docker/frr-router` 基于 `quay.io/frrouting/frr:10.4.1`，不含 tcpdump；M4 端到端 pcap 在 receiver 抓，不依赖 router 逐跳抓包。
- M1/M2/M4 共用 10.10.x 网段，不能同时启动；`switch-experiment.sh` 会自动 down 其他实验。
- OSPF 默认 ECMP 是开的，M4 用 `maximum-paths 1` 固定主/备路径；ECMP 留到 M5。
- 恢复回切受 OSPF `LSA minimum interval 5000ms` 限制，判据建议写成“故障切换 ≤5s，回切 ≤8s”。
