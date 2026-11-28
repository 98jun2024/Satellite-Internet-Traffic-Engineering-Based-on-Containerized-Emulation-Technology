# srv6_linux_v4

v3音视频集成的定向修复版：修接收器收尾、空HLS、Node版本未检查和分析失败仍验收成功。SAT-AV原生模块、v2 SRv6策略与恢复框架保留；不扩规模，不跑完整matrix。原v3包和结果均保留。

## P1 更新（2026-11-23）：真实序号 + 有界重排

服务器前置已处理：项目内 `.runtime/node22/bin/node` 已补执行位（v22.23.5），系统 ffmpeg/ffprobe 4.4.2 已通过 apt 安装。固定跑法：

```bash
cd ~/srv6_linux_v4
sudo env NODE_BIN="$PWD/.runtime/node22/bin/node" bash run_v4.sh smoke   # 10秒协议冒烟
sudo env NODE_BIN="$PWD/.runtime/node22/bin/node" bash run_v4.sh stable  # 30秒稳定轮
sudo env NODE_BIN="$PWD/.runtime/node22/bin/node" bash run_v4.sh switch  # 120秒切换恢复
```

媒体报文现在带 12 字节序号头（版本/会话/32位序号/负载长度/流标识，大端），由 `seq_send.py` 在实际发送时生成；`reorder.py` 做**仅缺口等待**的有界重排，默认窗口 60ms（`--reorder-ms` 可配），容量 1024 包。窗口依据实测：本机真实乱序块最大位移约 42.66ms，20ms 会判丢，60ms 可完整恢复。若停顿超过窗口，缺失会如实计入 `missing_declared` 并让严格门禁失败，不会静默补齐。

复现旧行为可用 `--protocol none`。离线验证：

```bash
python3 -m unittest discover -s tests
python3 experiments/m5-srv6/replay_old.py --run runs/某轮目录 --out /tmp/replay --window-ms 60
```

每轮新增文件：`reordered.ts`（送 FFmpeg 的数据）、`socket_received.ts`（原始到达，去头）、`seq_arrivals.jsonl`（到达次序/时刻）、`reorder_events.jsonl`（缺口事件）、`seq_send_stats.json`（发送量/错误/开销）、`media_*_ts.pcap`（供 SAT-AV 分析的去头副本，原始 pcap 保留）。`reorder_events.jsonl` 为空不代表没有丢包风险，只代表本轮没观测到缺口。


## 本次先只跑30秒稳定媒体

```bash
tar -xzf srv6_linux_v4.tar.gz
cd srv6_linux_v4
node --version
sudo python3 experiments/m5-srv6/run.py preflight
sudo bash run_v4.sh stable
```

沿用依赖：Python3.8+、Node16+、FFmpeg/ffprobe、iproute2、ping、tcpdump、ethtool。无需npm install、Docker或重新安装全部依赖。预检实际检查Node版本、Object.fromEntries和fs.rmSync，并记录Node/FFmpeg版本，不满足要求会在建网前退出。

**上一轮出现Object.fromEntries错误，请先检查Node。** 旧版Ubuntu的apt nodejs可能还是旧版本。如果已有新版Node但sudo用到旧PATH，可指定绝对路径：

```bash
sudo env NODE_BIN=/你的新版Node路径/bin/node python3 experiments/m5-srv6/run.py preflight
sudo env NODE_BIN=/你的新版Node路径/bin/node bash run_v4.sh stable
```

没有新版Node时，先通过系统支持的软件源或Node官方发行渠道安装支持的LTS。脚本不会自行修改系统仓库。只安装旧软件源中的nodejs并不保证版本合格。

稳定轮全部通过后，再执行：

```bash
sudo bash run_v4.sh switch
```

switch只跑120秒E3/D、注入一次安装失败，不重复stable。也有`sudo bash run_v4.sh integration`连续执行两轮，stable失败立即停止。业务时间外还需建网与媒体分析时间。

## 收尾机制

```text
FFmpeg tee → 同源 ref.ts + 本机UDP [::1]:5100 → seq_send.py 加序号 → SRv6 → dst:5000
真实UDP接收 → socket_received.ts（原始到达，去头）
           → 有界重排（仅缺口等待，默认60ms）→ reordered.ts
           → 有界队列 → FFmpeg stdin → rec.ts + HLS
```

发送器依靠-t自然结束，写完同源参考文件。接收侧在发送结束、网络排空后，只通知UDP收集进程停止读取；队列中的数据写完后关闭stdin，FFmpeg收到EOF再写完TS/HLS trailer。正常路径不再向FFmpeg进程组发信号。强制退出或超时进入失败记录。

receiver_status.json保存应用收包、队列溢出、管道错误、FFmpeg退出码和是否强制终止；media_shutdown.json保存发送器/收集器退出状态。开发端已使用真实子进程验证EOF排空，但未执行真实Linux/FFmpeg媒体集成。

## 收紧后的验收

最终manifest.status=completed和media_acceptance.passed=true需要：

- 媒体payload匹配与核心媒体SRH证据通过。
- 应用收包数与接收pcap一致，队列无溢出、管道无错误，发送器及FFmpeg正常退出。
- HLS包含EXTM3U、有效EXTINF与ENDLIST，引用分片存在且非空；playlist经ffprobe能读取视频帧。
- 参考、raw、socket输入与录像均能解码。
- 录像相对应用输入最多少1个可解码帧，PTS覆盖跨度差不超过0.12秒。启用序号时应用输入是 `reordered.ts`，`socket_received.ts` 作为原始到达视图单独报告（`raw_arrival_frame_gap`）。这是功能回归门槛，不是算法性能标准。
- 启用序号时额外要求：线上序号证据一致（会话一致、序号无重复、无非法头）、无未恢复缺失、无容量强跳、录像 ffprobe 无解码告警（`recording_decoder_no_errors`）。
- 稳定轮额外要求参考与录像帧数差最多1帧、两端pcap无payload缺失；启用序号时还要求 `reordered.ts` 与 `ref.ts` 字节一致。
- SAT-AV网络指标及raw/decoded媒体分析无error；VMAF未请求/不可用不要求补齐。

真实乱序或损坏仍可能触发discardcorrupt，导致严格媒体门禁失败；此时保留独立网络证据，不能排除丢失帧以让结果通过。CLI没有浏览器会话，HLS文件可用不等于已测播放器卡顿。

## 查看和提交结果

每轮目录为runs/v4_时间戳_PID_stable或switch_recovery，打开index.html。先检查manifest.json和media_acceptance.json，再看receiver_status.json、media_shutdown.json、media_analysis.json以及真实playlist/rec文件。恢复证据仍在f0.json、recovery.json、events.jsonl及pcap中。

新增socket_received.ts区分“包到达抓包点”和“实际交给FFmpeg的数据”，与media_raw.ts、ref.ts一起保留。把本次新目录提供用于分析即可。stable失败先不要继续跑switch。

```bash
# 已有v4结果离线重生成分析，不重跑网络
python3 experiments/m5-srv6/run.py analyze --out runs/某轮目录

# 可选质量分析
python3 experiments/m5-srv6/run.py analyze --out runs/某轮目录 --quality

# 离线检查
python3 -m unittest discover -s controller -p 'test_*.py' -v
python3 -m unittest discover -s tests -v

# kill -9后的清理不要求Node/FFmpeg版本
sudo python3 experiments/m5-srv6/run.py cleanup --out runs/某轮目录
```

v3没有socket_received.ts和receiver_status.json，不能给旧结果伪造这些文件套用v4门禁；旧pcap仍可单独离线分析。

## 范围及来源

仍为5个单节点域、三条候选、六条UDP和一条跟随flow1策略的媒体。satav目录原生分析/归档/报告实际复用，来源和哈希在REUSE_MANIFEST.json。旧控制台/Docker实验不是本版入口。未新增星历、80节点或多路独立视频。

VALIDATION.txt区分已执行的离线回归与尚待验证的Linux媒体集成，包内不预填真实性能结果。
