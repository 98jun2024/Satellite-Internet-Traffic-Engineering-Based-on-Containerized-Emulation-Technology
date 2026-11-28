# Linux 验收记录（SAT-AV）

> 说明：本文件记录 **M1 之前的单跳容器拓扑**（10.0.0.0/24，tc 在端点）。M1 起拓扑改为 sender -- link-a -- r1 -- link-b -- receiver，tc 在 r1 出口；验收脚本与记录见 **`experiments/m1-single-router/docs/acceptance.md`**。
>
> 环境：Ubuntu 26.10（stonking）x86_64，内核 7.3.0-9-generic，Node v18.20.8，Docker 29.9.2 / Compose v5.6.1，宿主 FFmpeg 8.1.2，评估端静态 FFmpeg N-127957（libvmaf）。
> 拓扑：Docker bridge `satav-sim_satav`，`satav-sender 10.0.0.1` ↔ `satav-receiver 10.0.0.2`；A→B 损伤在 sender `eth0` 出口，抓包在 receiver `eth0`。
> 记录日期：2026-10-24。

## 1. 容器环境（W5）

命令：

```bash
docker compose up -d --build
bash scripts/smoke-docker.sh
```

结果：**PASS**

| 检查项 | 结果 |
| --- | --- |
| 容器内 ffmpeg | 4.4.2-0ubuntu0.22.04.1（收发两个容器） |
| 容器内 tc / tcpdump | iproute2 5.15.0 / tcpdump 4.99.1 |
| 容器间 ping | satav-sender → 10.0.0.2 可达 |
| 共享卷 | `/sim/server/recordings`、`/sim/public/hls` 双向可见 |
| tc netem 冒烟 | `tc qdisc add ... netem delay 50ms` 下发并读回成功 |

## 2. L02 丢包准确度（W2）

场景：`a_to_b` 配置 `delay_ms=50`、`jitter_ms=0`、`rate_kbps=2000`、`loss_model=random`、`loss_pct=1`；15 s 合成 fMP4（720p/25fps + AAC）经 `tests/container-e2e.js` 实时推送。

| 指标 | 结果 | 判据 | 结论 |
| --- | --- | --- | --- |
| pcap 实测丢包率 P50 | **0.8733%** | 配置 1% → 0.8%~1.2% | **PASS** |
| pcap 实测丢包率 P95 | 2.97% | — | 含启动阶段；稳态窗口在 0.8%~1.2% |
| 容器内 tc 丢包 | 21 / 2274 包 ≈ 0.92% | — | 与 pcap 同量级 |
| tc vs pcap 累计偏差 P50 | **0.16 pp** | ≤0.2 pp | **PASS**（启动首窗为 suspect） |
| pcap 实测吞吐 P50 | 1339.5 kbps | — | — |

产物：`server/data/20261024-213144-b19e/metrics.jsonl`、`server/reports/20261024-213144-b19e.md`、`docs/report-sample.md`。

## 3. M02 客观质量（W3）

同一 run：

| 指标 | 结果 | 说明 |
| --- | --- | --- |
| SSIM mean | 0.9094 | 340 个 PTS 匹配帧 |
| PSNR mean | 22.76 dB | 340 帧 |
| VMAF mean | 28.34 | libvmaf 默认模型 |
| 最差 2 s 窗口 VMAF | 21.30 | 8 个窗口 |
| 冻结总时长 | 1080 ms | 启动段（0.04–1.12 s），非链路中断 |
| 音频中断 | 0 ms | silencedetect |
| 对齐 | offset 0.000 s，匹配率 90.4%，缺帧 36 | PTS 最近邻 |

自检（不依赖媒体流）：

| 用例 | 结果 |
| --- | --- |
| ref 自评 | SSIM=1、PSNR=100（inf 归一）、VMAF mean 99.99 |
| 5 s 冻结样本 | freezedetect 5080 ms（±500 ms 内） |
| 2 s 静音样本 | silencedetect 1997 ms |
| 同录像重复评估 | 结果一致（确定性滤波/模型） |

## 4. 未执行 / 待补

| 用例 | 状态 |
| --- | --- |
| L01 单向时延（OWD） | **未执行**，P0-5 尚未实现；报告 `owd_ms` 为未采集 |
| L03 带宽准确度（350 kbit） | 未执行 |
| L04 抖动/乱序/GE 突发 | 未执行（本轮 `jitter_ms=0` 以隔离丢包测量） |
| L05/L06 中断与恢复 | 事件链路已通；未做 5 s 中断的抓包时长对照 |
| L07/L08 热更新/回滚 | 单测覆盖 `link-params` 校验与 outage 覆盖层；未做 tc 读回对照 |
| Win 验收 | `link-agent-win.js` 未实现 |

## 5. 复现命令

```bash
cd /home/lino/satav-sim
docker compose up -d --build
bash scripts/smoke-docker.sh
node tests/pcap-metrics.test.js
node tests/metrics-hub.test.js

# 终端 A
LINK_BACKEND=docker node server.js
# 终端 B（先生成 /tmp/qtest/test_frag.mp4）
node tests/container-e2e.js /tmp/qtest/test_frag.mp4
```

## 6. 备注

- 容器内进程以 root 运行，挂载目录中由容器写出的 `ref_*.ts`/`rec_*.ts`/`raw_*.pcap` 属主为 root；宿主机评估端只需读权限。若宿主机需要写同目录（`raw_*.ts`、`quality_*.json`），确保 `server/recordings` 属主为运行后端的用户（本项目已 `chown 1000:1000`）。
- 启动阶段 1 s 左右的冻结是播放器/接收端起流缓冲，不是网络中断；报告已保留原始事件，分析时需结合 `start_s` 判断。
- 报告中的 `rtt_ms` 仍是两方向配置时延之和（`configured`），不是 OWD。
