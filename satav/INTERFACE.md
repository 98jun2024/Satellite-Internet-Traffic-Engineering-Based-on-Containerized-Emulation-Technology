# link-agent 接口契约

本文件定义 link-agent 对外暴露的 8 个函数，所有平台实现必须严格遵循。阶段四的数据持久化接口见 HANDOVER.md，不在本文件范围。

## 模块路径

分发层 server/link-agent.js，Windows 实现 server/link-agent-win.js，Linux 实现 server/link-agent-linux.js。调用方只 require('./link-agent')。

## capabilities()

返回本平台支持的能力。返回对象含三个字段：platform 为 win32 或 linux 或 darwin 或 unsupported，support 是支持的参数名数组，unsupported 是不支持的参数名数组。前端据此提前提示用户。

## applyLink(direction, params)

对指定方向应用链路参数。direction 取值 a_to_b 或 b_to_a。params 是部分参数对象，字段可选。

params 支持的字段及范围：

| 字段 | 类型 | 范围 | 单位 |
|---|---|---|---|
| delay_ms | number | 0 到 5000 | ms |
| jitter_ms | number | 0 到 1000 | ms |
| rate_kbps | number | 8 到 1000000 | kbps |
| loss_pct | number | 0 到 100 | % |
| reorder_pct | number | 0 到 100 | % |
| duplicate_pct | number | 0 到 100 | % |
| loss_model | string | none 或 random 或 gilbert_elliott | 无 |
| p_gb 等 GE 参数 | number | 0 到 1 | 无 |
| outage | boolean | true 或 false | 无 |

返回值对象含四个字段：ok 表示是否成功，applied 是实际生效的字段对象，unsupported 是本次请求中平台不支持的字段数组，error 是失败时的错误信息字符串。

约定：ok 为 false 时上层回滚到上一版本配置，内部必须保存上一版本快照用于回滚，相同 direction 和相同 params 重复调用应幂等。

## reset(direction)

清空指定方向所有规则，恢复默认。返回值同 applyLink。

## resetAll()

清空所有方向。返回对象含 ok 字段。

## triggerOutage(direction, ms)

触发指定方向的临时中断，ms 毫秒后自动恢复。返回对象含 ok 和 until 字段。内部用定时器自动恢复，不阻塞调用方。

## triggerSwitch(direction, addDelayMs, outageMs)

卫星切换事件，先中断 outageMs 毫秒同时把该方向时延临时加 addDelayMs，中断结束后恢复。返回值同 triggerOutage。

## getStatus()

返回两个方向的当前生效参数快照，形如 { a_to_b: {...}, b_to_a: {...} }。

## init(config)

启动时调用一次用于初始化。Windows 无操作，Linux 创建命名空间。返回对象含 ok 字段。

## 平台实现要求

Windows 实现只支持 delay_ms 和 rate_kbps，通过 FFmpeg 参数近似，其他参数返回 unsupported，中断表现为事件记录不真正阻断数据流。

Linux 实现必须用 tc 加 htb 加 netem 真正作用在每个 IP 包上，支持所有参数，每个方向独立 qdisc 互不干扰，应用规则后要读回确认，失败要自动回滚，不能只作用在 RTP 端口上要覆盖整个接口的所有包，相同参数重复应用应幂等，中断用 loss 100% 实现到期后恢复。

## 错误码

unsupported_platform 平台完全不支持。unsupported_param 部分参数不支持。invalid_param 参数值非法。apply_failed tc 命令执行失败。rollback_failed 回滚也失败。resource_conflict 资源冲突。

## 版本

V1.0，2026-09-25。阶段四接口待定义。