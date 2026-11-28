"use strict";
// 卫星音视频仿真系统 - Linux 链路仿真实现（tc + netem）
// 接口遵循 INTERFACE.md；参数校验与 tc 命令构造在 link-params.js 中与 docker 后端共用。

const { execSync } = require('child_process');
const path = require('path');
const linkParams = require('./link-params');

// 方向 -> 命名空间 + 接口（HANDOVER.md 约定）
// A→B 损伤加在 ns-sender 的 veth0 出口（发送端数据出去时被加损伤）
// B→A 损伤加在 ns-receiver 的 veth1 出口
const DIRECTION = {
  a_to_b: { netns: 'ns-sender', iface: 'veth0' },
  b_to_a: { netns: 'ns-receiver', iface: 'veth1' },
};

const SUPPORTED = linkParams.SUPPORTED;

// 当前生效参数快照（getStatus + 回滚用），始终保存校验后的规范化参数
const current = { a_to_b: {}, b_to_a: {} };

// 执行命令；ignoreError 时失败不抛异常，返回错误信息
function run(cmd, ignoreError) {
  try {
    execSync(cmd, { stdio: 'pipe' });
    return null;
  } catch (e) {
    if (ignoreError) return e.message;
    throw e;
  }
}

function tcPrefix(dir) {
  return `ip netns exec ${dir.netns} tc`;
}

// 底层应用：清旧规则 + 按参数加 htb/netem + 读回确认
function applyRaw(direction, params) {
  const dir = DIRECTION[direction];
  const prefix = tcPrefix(dir);
  const plan = linkParams.buildApplyCommands(dir.iface, params);
  run(`${prefix} qdisc del dev ${dir.iface} root`, true);
  for (const command of plan.commands) {
    run(`${prefix} ${command}`);
  }
  // 读回确认（命令失败会抛异常）
  run(`${prefix} ${plan.readback}`);
}

function capabilities() {
  return { platform: 'linux', support: SUPPORTED.slice(), unsupported: [] };
}

function applyLink(direction, params) {
  if (!DIRECTION[direction]) {
    return { ok: false, applied: {}, unsupported: [], error: 'invalid_param' };
  }
  const validated = linkParams.validateParams(params);
  if (!validated.ok) {
    return {
      ok: false,
      applied: {},
      unsupported: [],
      error: 'invalid_param',
      details: validated.errors,
    };
  }
  // apply 是 patch：未提供的字段保留当前值。场景事件只发 GE 参数时，
  // 不能把 rate_kbps / loss_pct / delay_ms 等基础配置冲掉。
  const next = Object.assign({}, current[direction], validated.params);
  const old = JSON.parse(JSON.stringify(current[direction]));
  try {
    applyRaw(direction, next);
    current[direction] = JSON.parse(JSON.stringify(next));
    return { ok: true, applied: next, unsupported: [], error: null };
  } catch (e) {
    // 失败回滚
    try {
      if (Object.keys(old).length > 0) {
        applyRaw(direction, old);
        current[direction] = old;
      } else {
        const dir = DIRECTION[direction];
        run(`${tcPrefix(dir)} qdisc del dev ${dir.iface} root`, true);
        current[direction] = {};
      }
      return { ok: false, applied: {}, unsupported: [], error: 'apply_failed' };
    } catch (e2) {
      return { ok: false, applied: {}, unsupported: [], error: 'rollback_failed' };
    }
  }
}

function reset(direction) {
  if (!DIRECTION[direction]) {
    return { ok: false, applied: {}, unsupported: [], error: 'invalid_param' };
  }
  try {
    const dir = DIRECTION[direction];
    run(`${tcPrefix(dir)} qdisc del dev ${dir.iface} root`, true);
    current[direction] = {};
    return { ok: true, applied: {}, unsupported: [], error: null };
  } catch (e) {
    return { ok: false, applied: {}, unsupported: [], error: 'apply_failed' };
  }
}

function resetAll() {
  let ok = true;
  for (const d of Object.keys(DIRECTION)) {
    if (!reset(d).ok) ok = false;
  }
  return { ok };
}

function triggerOutage(direction, ms) {
  if (!DIRECTION[direction]) return { ok: false, until: null };
  const base = JSON.parse(JSON.stringify(current[direction]));
  try {
    applyRaw(direction, linkParams.overlayOutage(base));
  } catch (e) {
    return { ok: false, until: null };
  }
  const until = Date.now() + ms;
  setTimeout(() => {
    try { applyRaw(direction, base); } catch (e) {}
  }, ms);
  return { ok: true, until };
}

function triggerSwitch(direction, addDelayMs, outageMs) {
  if (!DIRECTION[direction]) return { ok: false, until: null };
  const base = JSON.parse(JSON.stringify(current[direction]));
  try {
    applyRaw(direction, linkParams.overlaySwitch(base, addDelayMs));
  } catch (e) {
    return { ok: false, until: null };
  }
  const until = Date.now() + outageMs;
  setTimeout(() => {
    try { applyRaw(direction, base); } catch (e) {}
  }, outageMs);
  return { ok: true, until };
}

function getStatus() {
  return {
    a_to_b: JSON.parse(JSON.stringify(current.a_to_b)),
    b_to_a: JSON.parse(JSON.stringify(current.b_to_a)),
  };
}

function init(config) {
  config = config || {};
  try {
    const list = execSync('ip netns list', { encoding: 'utf8' });
    if (!list.includes('ns-sender') || !list.includes('ns-receiver')) {
      const script = path.join(__dirname, '..', 'scripts', 'setup-topology.sh');
      execSync(`bash ${script}`, { stdio: 'pipe' });
    }
    return { ok: true };
  } catch (e) {
    return { ok: false, error: e.message };
  }
}

module.exports = {
  capabilities,
  applyLink,
  reset,
  resetAll,
  triggerOutage,
  triggerSwitch,
  getStatus,
  init,
};
