# 卫星音视频仿真系统・SAT-AV

真实音视频数据通路 + 媒体指标解析 + 链路仿真（tc/netem），面向卫星链路的音视频业务实验平台。

## 功能现状



| 阶段    | 内容                                                                            | 状态           |
| ----- | ----------------------------------------------------------------------------- | ------------ |
| 阶段一   | 摄像头 / 麦克风 → MediaRecorder → WebSocket → Node 后端 → FFmpeg 转 HLS → 前端 hls.js 播放 | 已完成          |
| 阶段二   | `/stream/metrics` 端点，每秒 ffprobe 解析最新 HLS 分片，前端 6 个指标卡片实时刷新                    | 已完成          |
| 阶段三   | Linux 链路仿真：tc + netem 实现时延、抖动、带宽、丢包（随机 / 突发）、乱序、重复、中断，含失败回滚                   | 已完成          |
| 健壮性增强 | 丢包抗卡顿：收发两端 FFmpeg 容错参数、hls.js 分级错误恢复、receiver 异常自动重启、背压保护                     | 已完成          |
| 阶段四   | 数据持久化、录制归档、状态机、事件协议、时延测量、报告导出                                                 | 未完成（见「未来任务」） |

## 媒体管线



```
浏览器(摄像头/麦克风)

&#x20; → MediaRecorder 采集 fMP4/H.264（720p25，2Mbps，1s/片）

&#x20; → WebSocket(/stream/publish)

&#x20; → Node server.js

&#x20; → forwarder(ns-sender 命名空间)：重编码 480p H.264(baseline, 1000k, GOP 0.4s) + AAC

&#x20;       → MPEG-TS over UDP（1316B/包）

&#x20; → veth0（★ A→B netem 损伤点）→ veth1

&#x20; → receiver(ns-receiver 命名空间)：MPEG-TS → HLS（2s 分片，-c copy）

&#x20; → 前端 hls.js 拉 HLS 播放
```

损伤只作用于 UDP/veth 这一段；前（浏览器到 server）后（HLS 文件到播放器）都是完整数据。

## 目录结构



| 路径                         | 说明                                                     |
| -------------------------- | ------------------------------------------------------ |
| public/index.html          | 前端控制台（采集 + 播放 + 参数 + 指标 + 事件）                          |
| public/hls/                | FFmpeg 输出的 HLS playlist 与分片（运行时生成，不入库）                 |
| server/server.js           | 静态服务 + WebSocket + FFmpeg 转码 + 指标采集                    |
| server/link-agent.js       | 链路仿真分发层（按平台选择实现）                                       |
| server/link-agent-linux.js | Linux 实现（tc + netem，已完成）                               |
| server/link-agent-win.js   | Windows 实现（**缺失，待补**）                                  |
| server/package.json        | 后端依赖（ws、fluent-ffmpeg）                                 |
| server/recordings/         | 实验录像（损伤版 rec_*.ts + 未损伤参考版 ref_*.ts）                  |
| scripts/setup-topology.sh  | Linux 网络命名空间 + veth 拓扑搭建                               |
| scripts/restart.sh         | Linux 一键清残留 + 启动后端（实际使用）                               |
| scripts/start-win.bat      | Windows 启动脚本                                           |
| scripts/start-linux.sh     | 占位空文件（保留，启动请用 restart.sh）                              |
| outputs/                   | 独立的纯前端合成仿真版本（无需后端 / FFmpeg，离线双击即用，见 outputs / 使用说明.md） |
| tests/                     | 验收清单（占位，待补）                                            |
| INTERFACE.md               | link-agent 接口契约（8 个函数）                                 |
| HANDOVER.md                | 阶段三 / 四交接说明与验收标准                                       |

## 环境要求



* Node.js 16+

* FFmpeg（含 libx264；Linux 用系统包即可）

* Chrome 或 Edge 浏览器；首次打开页面需联网加载 hls.js（CDN）

* Linux 链路仿真需要 root 权限（ip netns /tc），Ubuntu 22.04+ 推荐

安装依赖：



```
\# Linux

sudo apt install -y ffmpeg iproute2   # Node.js 16+ 另用 NodeSource 安装

\# Windows

\# 下载 FFmpeg 解压并把 bin 目录加入 PATH
```

## 快速启动

### Linux（生产 / 验收环境，包级真实损伤）



```
cd satav-sim-main

\# 1. 建拓扑（幂等，重复执行会重建）

sudo bash scripts/setup-topology.sh

\# 2. 启动后端（自动杀残留进程，root 权限因要执行 ip netns exec）

bash scripts/restart.sh
```

浏览器访问 `http://<虚拟机IP>:8080`（宿主机访问用桥接 IP，不是 [localhost](https://localhost)）。

HTTP + IP 属于非安全上下文，摄像头可能被禁用，需在浏览器加白名单：

`edge://flags/#unsafely-treat-insecure-origin-as-secure` 填入 `http://<虚拟机IP>:8080`。

### Linux 容器模式（Docker，推荐避开 root netns）

前置：Docker Engine 24+ 与 Compose v2（`docker compose version` 正常），当前用户已加入 `docker` 组并**重新登录**。

```bash
cd satav-sim

# 1. 启动 sender + r1 + receiver（首次会 build；改过 Dockerfile 后加 --build）
#    实际 compose 在 experiments/m1-single-router/compose/docker-compose.yml，
#    根目录 docker-compose.yml 是 include 兼容入口。
docker compose up -d

# 2. 应用并验证 topology（静态路由 / r1 ip_forward / 接口映射 / ping / traceroute）
node scripts/topology-apply.js

# 3. 以容器后端启动 Node 后端（脚本会再次确保容器与 topology）
LINK_BACKEND=docker bash scripts/restart.sh

# 4. 冒烟检查（容器内工具、共享卷、r1 上的 tc netem）
bash scripts/run-experiment.sh chain-1 smoke

# 5. M1 验收（traceroute 经 r1 / 双向 100ms RTT / tc -s / 报告证据）
bash scripts/run-experiment.sh chain-1 acceptance

# 6. 端到端媒体 run + 报告路径章节校验
bash scripts/run-experiment.sh chain-1 e2e

# 或一键跑完 1~6 中的单元测试、验收与端到端
bash scripts/run-experiment.sh chain-1 all
```

实验脚本一览（每一步都可单独执行）：

| 脚本 | 作用 |
| --- | --- |
| `scripts/syntax-check.sh` | 对 `server/scripts/tests/experiments` 的 `.js` 做 `node --check`，对 `.sh` 做 `bash -n` |
| `scripts/test.sh` | 单元测试（topology / topology-runtime / metrics-hub / pcap-metrics / report / FRR 解析），不需要 Docker |
| `scripts/stop-server.sh` | 清理残留的宿主 node server 与容器内 ffmpeg/tcpdump（不动容器/网络） |
| `scripts/experiment-info.js` | 读 `experiments/*/experiment.json`，解析 topology id → 目录/topology/compose |
| `scripts/switch-experiment.sh` | 切换实验前 down 其他实验项目，避免 10.10.x 网段冲突 |
| `scripts/topology-gen.js` | 从 topology JSON 生成实验 compose + routes.sh；OSPF 拓扑额外生成 `frr/<router>/` |
| `scripts/check-topology.js` | 检查 compose 与当前实验 topology 的地址/网段/网关是否一致；支持 `--compose` |
| `scripts/topology-apply.js` | 按 topology 解析接口、开启 `ip_forward`、写静态路由或 OSPF、ping + traceroute 验证 |
| `scripts/link-ctl.js` | 手动下发/重置/中断/切换：`apply`、`reset`、`status`、`outage`、`switch` |
| `scripts/fault-ctl.js` | M4 故障注入：`down`、`up`、`status`、`reset`（故障点来自 topology failover） |
| `scripts/run-experiment.sh` | 统一实验入口：`run-experiment.sh <topology-id> <acceptance|e2e|all|smoke|validate-tc>` |
| `experiments/m1-single-router/scripts/acceptance.sh` | M1 验收：traceroute 经 r1、双向 100ms RTT、`tc -s`、路径证据采集 |
| `experiments/m1-single-router/scripts/e2e.sh` | 启动后端 + 推送测试 fMP4 + 等待 run + 校验报告第 3 节与 tc 交叉校验 |
| `experiments/m1-single-router/scripts/all.sh` | 依次执行语法/单测 → acceptance → e2e |

M1 拓扑（`experiments/m1-single-router/topology/chain-1.json` 是运行时单一事实源）：

```text
sender 10.10.1.10 -- link-a 10.10.1.0/24 -- r1(10.10.1.2 / 10.10.2.2) -- link-b 10.10.2.0/24 -- receiver 10.10.2.10
```

执行位置与边界：

| 组件 | 位置 | 说明 |
| --- | --- | --- |
| 发送 FFmpeg（forwarder） | `satav-sender` 容器 | 读浏览器 fMP4，转 480p MPEG-TS 走 UDP |
| 接收 FFmpeg（receiver） | `satav-receiver` 容器 | UDP → HLS + `rec_*.ts` |
| IP 转发 | `r1` 容器 | 两块 bridge，`ip_forward=1`，静态路由在 sender/receiver |
| tc/netem | `r1` 出口 | A→B 加在 link-b 出口，B→A 加在 link-a 出口 |
| tcpdump | receiver / r1 | 端到端 pcap 入 metrics；r1 逐跳证据 pcap 只进报告 |
| Node 后端 | 宿主机 | WebSocket、静态服务、转码编排 |
| 质量评估 | 宿主机 | ffprobe、SSIM/PSNR/VMAF、pcap 解析 |

- 抓包点：`receiver/link-b`（端到端，入 metrics v2）；`r1/link-b`（A→B 逐跳证据，不并入 metrics，避免双计）。
- 接口名不依赖 `eth0/eth1` 的创建顺序：`server/topology.js` 按 IP 在运行时反查接口，`topology-apply.js` 会打印实际映射。
- 从旧的单跳版本升级时，先 `docker compose down` 再 `docker compose up -d --force-recreate`，避免旧 `satav` 网络和容器残留。
- 容器内为 Ubuntu 22.04 的 FFmpeg 4.4；宿主机评估端建议使用带 libvmaf 的静态 FFmpeg（本项目默认探测 `~/opt/ffmpeg-vmaf/bin/ffmpeg`）。
- Docker Hub 直连不可用时，可在 `/etc/docker/daemon.json` 配置 `registry-mirrors`（本项目开发机使用 DaoCloud + 1ms.run），然后 `sudo systemctl restart docker`。
- 常见问题：
  - `permission denied ... /var/run/docker.sock`：说明当前会话在加入 docker 组之前建立，重新登录 SSH 即可。
  - 网段冲突：`10.10.1.0/24` / `10.10.2.0/24` 不能与宿主机、VPN 或已有 Docker 网络重叠；`docker compose up` 报 `Pool overlaps` 时改 topology 与 compose 的网段。
  - `traceroute: command not found`：镜像需重建（`docker compose build --no-cache satav-sender`），Dockerfile 已加 `traceroute`。
  - 容器单独重启后静态路由会丢：执行 `node scripts/topology-apply.js` 恢复；若接口名可能变化，用 `scripts/restart.sh` 重启后端以刷新接口映射。
  - 端口冲突：接收端固定 UDP 5000，启动前确认没有旧的 ffmpeg 占用。

### M2 三路由器模式

拓扑：

```text
sender 10.10.1.10 -- link-a -- r1(10.10.1.2 / 10.10.2.2)
r1 -- link-b -- r2(10.10.2.3 / 10.10.3.2)
r2 -- link-c -- r3(10.10.3.3 / 10.10.4.2)
r3 -- link-d -- receiver 10.10.4.10
```

- 默认注入点：`r2/link-c`（A→B）、`r2/link-b`（B→A）。
- 6 个抓包点：`sender_out`、`r1_in`、`r2_in`、`r2_out`、`r3_in`、`e2e`。
- 容器带 `m2-` 前缀，Compose 项目名 `satav-chain-3`。

```bash
# 生成/更新 M2 compose
node scripts/topology-gen.js chain-3

# 启动 M2（脚本会先 down M1，避免网段冲突）
LINK_BACKEND=docker TOPOLOGY=chain-3 bash scripts/restart.sh

# 实验
bash scripts/run-experiment.sh chain-3 smoke
bash scripts/run-experiment.sh chain-3 acceptance
bash scripts/run-experiment.sh chain-3 e2e
bash scripts/run-experiment.sh chain-3 localization
bash scripts/run-experiment.sh chain-3 all
```

M1/M2 共用 `10.10.1.0/24`~`10.10.2.0/24`，不能同时启动；`switch-experiment.sh` 会自动停止其他实验项目。M2 的逐跳表、r2 定位和两阶段恢复见 `experiments/m2-three-router/docs/acceptance.md`。

2026-10-31 验证结果：acceptance 18/18、smoke 全项 PASS、e2e 21/21、localization 20/20 + 21/21，M1 回归 14/14 + 16/16。

### M4 OSPF 动态路由模式

拓扑：

```text
                 r4（冗余，cost 50）
               /  |  \
sender -- r1 -- r2 -- r5 -- receiver       主路径：r1 -> r2 -> r5
             \        /
              r3 ----+                    备路径：r1 -> r3 -> r5
```

- 5 个 FRR router；r4 为冗余节点，不参与主/备路径。
- 主路径 cost 10+10，备路径 20+20；OSPF area 0、`maximum-paths 1`、p2p、hello 250ms / dead 1s。
- 故障点：`r2/link-25`（主路径），默认 `link_down`；可选 `blackhole`。
- 后端只抓 receiver 端到端 pcap；M4 不做逐跳指标。
- 容器带 `m4-` 前缀，Compose 项目名 `satav-ospf-mesh`。

```bash
# 生成 compose + FRR 配置
node scripts/topology-gen.js ospf-mesh

# 构建 FRR 镜像（首次/改镜像后）
docker build -t satav-frr:latest docker/frr-router

# 启动 M4（会先 down 其他实验）
LINK_BACKEND=docker TOPOLOGY=ospf-mesh bash scripts/restart.sh

# 实验
bash scripts/run-experiment.sh ospf-mesh smoke
bash scripts/run-experiment.sh ospf-mesh acceptance
bash scripts/run-experiment.sh ospf-mesh blackhole
bash scripts/run-experiment.sh ospf-mesh e2e
bash scripts/run-experiment.sh ospf-mesh all

# 手动故障
TOPOLOGY=ospf-mesh node scripts/fault-ctl.js down
TOPOLOGY=ospf-mesh node scripts/fault-ctl.js status
TOPOLOGY=ospf-mesh node scripts/fault-ctl.js up
```

M1/M2/M4 共用 `10.10.x` 网段，不能同时启动；`switch-experiment.sh` 会自动停止其他实验项目。M4 的 FRR 镜像需要 `SYS_ADMIN`，且官方镜像不含 tcpdump（端到端 pcap 在 receiver 抓）。实现细节和排障见 `experiments/m4-ospf-mesh/README.md`、`docs/M4-动态路由实施说明2026-11-03.md`。

2026-11-03 验证结果：acceptance 21/21、e2e 19/19；故障切换约 150~190ms、端到端恢复约 140~170ms、回切约 5.1~5.6s；M1 14/14 + 16/16、M2 18/18 + 21/21 回归通过。

### Windows（开发 / 演示）

进入 `server` 目录执行 `npm install` 后 `npm start`，或双击 `scripts/start-win.bat`，访问 [http://localhost:8080](http://localhost:8080)。

注意：Windows 上 `link-agent-win.js` 尚未实现，媒体通路（采集→转码→播放）正常，但**丢包、抖动、乱序、重复、中断等损伤不生效**，相关设置返回平台不支持。

### outputs 离线演示版

无需任何后端，双击 `outputs/index.html` 即可打开一个纯前端合成仿真版本（测试画面 + 测试音 + 包流动画），适合无环境时演示，与真实管线相互独立。

## 使用步骤



1. 打开页面，点「启动实验」，授权摄像头 / 麦克风；

2. 约 3 秒后接收端开始播放；

3. 左栏拖动滑块调整损伤（时延 / 抖动 / 带宽 / 丢包 / 乱序 / 重复），改动去抖后实时下发、热生效；

4. 切换场景模板，或在事件时间线点「+ 中断 / + 切换」触发事件；

5. 右侧指标卡片每秒刷新，事件时间线同步记录；

6. 点「停止」立即释放摄像头、清空 HLS，可立即再次启动。

## 录像存储

每次实验自动保存两个录像文件到 `server/recordings/`：

| 文件 | 内容 | 来源 |
| --- | --- | --- |
| `rec_*.ts` | 损伤版；normal 模式为 `discardcorrupt` 后，raw 模式为未 discard | receiver |
| `ref_*.ts` | 未损伤参考版（与 UDP 同一份编码，未经过 veth） | forwarder tee 输出 |
| `raw_*.pcap` | veth1 的原始 UDP 抓包 | normal/live 模式后台抓包 |
| `raw_*.ts` | 从 pcap 还原的 raw MPEG-TS | 停止实验后自动生成 |

- 格式为 mpegts（`.ts`），可用 VLC 直接播放，或转 mp4：`ffmpeg -i rec_xxx.ts -c copy rec_xxx.mp4`
- 两个文件对比可观察损伤前后差异（花屏 / 卡顿 / 码率变化）
- 录像文件名在启动实验时打印到控制台（`本次录像文件` / `本次参考录像文件`）

## 丢包测量模式

普通模式会生成 HLS 并保留 `discardcorrupt`，录像记录的是“解复用后剩下的帧”。做纯 raw 分析时用测量模式：

```bash
MEASURE_RAW=1 node server.js
```

测量模式只输出 `rec.ts`，不生成 HLS，也不使用 `discardcorrupt`，避免 HLS 反压和损坏包丢弃混入网络丢包。此时前端不播放 HLS 是正常的。

每次手输环境变量容易漏。可以二选一持久化：

1. 改 `server/measurement.config.json`：

```json
{
  "measureRaw": true
}
```

之后直接 `node server.js` 就是测量模式。临时想切回 normal：

```bash
MEASURE_RAW=0 node server.js
```

2. 或者用一键脚本：

```bash
sudo bash scripts/start-measure.sh
```

启动日志应出现：

```text
[server] 接收模式：MEASURE_RAW（只录 raw TS，无 HLS）
```

### 实时画面 + raw pcap（推荐）

如果既要看 HLS 实时画面，又要保留 raw 统计：

```bash
sudo bash scripts/restart-live.sh
```

这个模式会：

- 生成 HLS，前端有实时画面；
- 后台用 tcpdump 抓 `veth1` 的 `raw_*.pcap`；
- 停止实验后把 pcap 还原成 raw TS；
- 计算 raw 帧减少率，并保留 normal 模式的 discard 后指标。

终端会同时输出：

```text
raw(pcap) 帧丢失率
discard 后帧减少率
解码帧减少率
```

前端 QoE 面板会显示 `raw 帧丢失率（pcap）` 和 `discard 后帧减少率`，两者不要混用。

### 纯 raw 模式

```bash
sudo bash scripts/restart.sh
```

只录 `rec.ts`，不生成 HLS，前端播放器黑屏是正常的。跑完用 VLC/ffplay 打开 `rec.ts`。

抓接收侧 veth1 并统计 TS 连续性：

```bash
sudo bash scripts/capture-ts-loss.sh 70
```

抓包分析使用纯 Python 的 `scripts/pcap2ts.py` 提取 UDP 载荷，不需要 tshark；如果手动用 tshark/Wireshark 分析，才需要额外安装。

输出包括丢失 TS 包、CC 不连续、重复包、TEI、PES 长度不匹配。日志里的两个指标含义不同：

- `raw 帧减少率`：没有 `discardcorrupt` 时，raw rec/raw pcap 相对 ref 缺少的 access unit。
- `discard 后帧减少率`：normal 模式丢弃损坏 PES 后的剩余帧比例，不是网络帧丢失率。
- `解码帧减少率`：解码后实际输出帧数相对 ref 的减少。

如果 tee 在某些 FFmpeg 构建上不可用，可临时 `DISABLE_TEE=1` 回退；回退时 `ref.ts` 会重新编码，只能做粗略对照。

### QoE 六指标

前端 QoE 面板包含：

| 指标 | 测量位置 | 定义 |
|---|---|---|
| 首帧时延 | 浏览器 | 开始加载 HLS 到第一次 `playing` |
| 卡顿次数 | 浏览器 | `waiting` / `stalled` 卡顿段数 |
| 卡顿总时长 | 浏览器 | 所有卡顿段持续时间之和 |
| 卡顿率 | 浏览器 | 卡顿时长 / 总播放时长 |
| 帧减少率 | 服务器 ffprobe | raw 或 discard 后的 AU 减少 |
| 解码帧减少率 | 服务器 ffprobe | `nb_read_frames` 相对 ref 的减少 |

帧减少率回答“帧在不在”，解码帧减少率回答“解码器有没有输出帧”，PSNR/SSIM 回答“输出帧画质坏没坏”。

### 帧数不等于画质

`nb_read_packets` / `nb_read_frames` 只说明帧在不在，不能说明像素对不对。丢包后常见的情况是：帧还在，但宏块损坏，解码器用错误隐藏补出画面。

画质用 PSNR / SSIM 对比同一个编码的 ref 和 rec：

```bash
ffmpeg -i rec.ts -i ref.ts -lavfi "[0:v][1:v]psnr" -f null - 2>&1 | tail -5
ffmpeg -i rec.ts -i ref.ts -lavfi "[0:v][1:v]ssim" -f null - 2>&1 | tail -5
```

- PSNR 越高越好；30dB 以上通常较好，20～30dB 可见损伤，低于 20dB 损伤明显。
- SSIM 越接近 1 越好。
- 这两个指标需要 ref/rec 来自同一份编码；`tee` 模式满足。

### SSIM / PSNR（PTS 匹配帧）

阶段 1 已接入 PTS 对齐 SSIM 和 PSNR。它不是直接对整段视频顺序比较，而是：

1. 读取 ref/rec 解码帧 PTS；
2. 估计 PTS 偏移；
3. 按半帧容差匹配帧；
4. 用 FFmpeg `select` 只保留匹配帧；
5. 在同一条 FFmpeg 滤波链上计算 PSNR 和 SSIM，缺失帧单独统计。

实验结束后会自动生成：

```text
server/recordings/quality_*.json
```

也可以手动分析一对 TS：

```bash
node server/quality.js ref_xxx.ts rec_xxx.ts
```

输出包含：

```text
timeline.matchedFrames
timeline.missingRefFrames
timeline.matchRate
ssim.mean / min / p10 / p50 / p90
psnr.mean / min / p10 / p50 / p90
psnr.infiniteFrames
```

如果 TS 里 packet PTS 全部为 0，`quality.js` 会先尝试 `+genpts`，最后才回退到按 25fps 合成的 PTS；此时 `ref.timelineSource` / `rec.timelineSource` 会标记为 `synthetic-pts`，报告里必须注明这个限制。

注意：优先用 raw rec；normal 模式的 discard 后 rec 只保留可播放帧，画质结果要标记来源，不能当作网络画质主指标。

## 场景模板



| 模板       | 说明                             |
| -------- | ------------------------------ |
| 基准链路     | 无损伤，测量系统开销                     |
| GEO 高时延  | 每方向 260ms 时延 + 10ms 抖动（正态）     |
| LEO 时变链路 | 30ms 基准 + 周期事件在 20\~80ms 间变化   |
| 弱链路      | 带宽受限（下行 350k）+ 丢包，45s 后切换为突发模型 |
| 间歇中断     | 60s 后双向中断 5s                   |

## 链路参数支持

Linux 已实现全部参数，两个方向（A→B 加在 ns-sender 的 veth0 出口，B→A 加在 ns-receiver 的 veth1 出口）独立配置、互不干扰：



* 时延、抖动（均匀 / 正态分布）

* 带宽限制（htb）

* 丢包：随机 Bernoulli / 突发 Gilbert-Elliott（gemodel，含好坏态转移概率）

* 乱序、重复

* 临时中断（outage，到期自动恢复）

* 参数热更新，无需重启；tc 命令失败自动回滚到上一版本配置

## WebSocket 协议



| 端点              | 方向       | 内容                                             |
| --------------- | -------- | ---------------------------------------------- |
| /stream/publish | 浏览器 → 后端 | fMP4 二进制分片；附加每秒一次 `tx_rate` 发送码率上报             |
| /stream/metrics | 后端 → 浏览器 | 每秒推送视频 / 音频 / 网络指标（编解码、分辨率、帧率、码率、RTT、抖动、丢包）    |
| /stream/control | 双向       | 参数 apply、中断 outage、切换 switch、重置 reset，后端返回应用结果 |
| /stream/events  | 后端 → 浏览器 | 阶段四：运行状态与媒体事件（待实现）                             |

后端同一时刻只接受一个发布者，保证 HLS playlist 不被并发输入覆盖。

## 损伤效果参考（Linux，修复后实测口径）



| 参数       | 效果                   |
| -------- | -------------------- |
| 丢包 0.5%  | 偶发马赛克，0.4s 内自愈，播放不中断 |
| 丢包 1%    | 轻微花屏（关键帧所在包丢失会短时放大）  |
| 丢包 3%    | 明显花屏                 |
| 时延 260ms | 画面滞后，播放不中断           |
| 抖动       | 可能引入乱序与时间戳错乱，播放器可自愈  |
| 乱序 / 重复  | 需抓包看序号 / 重复包         |
| 中断       | 中断期画面冻结，恢复后自动续播      |

抗丢包设计要点：发送端 baseline、短 GOP（0.4s）、每关键帧重发 PAT/PMT 和 SPS/PPS（`repeat-headers=1` / `dump_extra=freq=all`）；receiver 输出也使用 `dump_extra`，启动时先等 receiver/tcpdump 就绪再启动 forwarder，避免首帧参数集丢失；UDP 开启 `overrun_nonfatal`、合理设置 FIFO 与 socket 缓冲、`discardcorrupt`；hls.js 对网络错误原地续载、媒体错误原地恢复，不再整体重建；receiver 异常退出 2 秒后自动重启。

## 未来任务

### 阶段四：持久化与报告（依据 HANDOVER.md）



1. **运行记录持久化**：新增 `server/data-store.js`，每次运行的配置快照、事件时间线、指标摘要追加写入 `server/data/runs.jsonl`（一行一个 JSON，含 runId、sourceType、scenario、config、events、metricsSummary、startedAt、endedAt）。

2. **录制分片归档**：每次运行创建 `server/recordings/{runId}/`，归档 HLS 分片并写 `manifest.json`（配置快照、事件、指标摘要、分片列表、校验和）。

3. **运行状态机**：合法状态 CREATED、PREPARING、RUNNING、DEGRADED、STOPPING、STOPPED、FAILED，状态变化经事件端点推送 `run.state_changed`。

4. **事件协议扩展**：新增 `/stream/events` 端点，推送 `run.state_changed`、`media.first_frame`、`media.interrupted`、`media.recovered`、`recording.failed`、`operation.completed`，前端监听并更新 UI。

5. **端到端时延测量**：在测试画面叠加大号时间码，用秒表对照发送端与接收端时间码粗测端到端延迟（精确测量需时间同步，属扩展范围）。

6. **报告导出**：新增 `server/report.js`，组装 Markdown 报告输出到 `server/reports/{runId}.md`（运行标识、场景版本、配置快照、事件时间线、指标分位数、录制索引、异常与结论）。

> 阶段四原列第七项「失败回滚」已在阶段三的 link-agent-linux.js 中实现（保存上一版本快照，apply 失败自动回滚，回滚失败上报 
>
> `rollback_failed`
>
> ）。

### 其他待办



* **补齐&#x20;**`server/link-agent-win.js`：Windows 平台的链路仿真实现（或明确用 FFmpeg 参数近似时延 / 带宽），并补 `tests/acceptance-win.md`、`tests/acceptance-linux.md` 验收记录。

* **FEC 前向纠错**：引入 SMPTE 2022-1/2 MPEG-TS FEC 或应用层 XOR 冗余，目标在 0.5%\~1% 丢包下几乎无感。

* **编码策略落地**：右栏「固定码率 / 自适应」目前仅 UI 占位；自适应需多档位 ABR（HLS 多码率清单），属较大改动。

* **脚本清理**：`scripts/start-linux.sh` 为空占位，确认废弃后删除或补全。

## 注意事项



* 接收端视频默认静音避免回授，去掉 `muted` 属性可听声。

* 浏览器首次播放可能需点击页面解除自动播放限制。

* 停止实验后 HLS 目录自动清空；HLS 分片列表保留 8 个并设删除余量，避免直播边缘 404。

## License

内部项目。
