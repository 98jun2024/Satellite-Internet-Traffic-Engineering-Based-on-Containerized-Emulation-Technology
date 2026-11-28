"use strict";
// Docker 容器版链路仿真实现（tc + netem，在容器内执行）。
// 参数校验与命令构造共用 link-params.js；注入点来自 topology：
//   路径（path）用于报告/状态，注入点（impairment）才是 tc 的目标。
// M1 两个方向的注入点都在 r1 出口，端点不再重复加损伤。

const { execSync } = require('child_process');
const linkParams = require('./link-params');
const topology = require('./topology');
const runtime = require('./topology-runtime');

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

// 方向 -> 唯一注入点 {container, iface}；接口名按 IP 在运行时反查，不信任 ethN 顺序。
function resolveTarget(direction) {
  if (!linkParams.DIRECTIONS.includes(direction)) {
    return { ok: false, error: 'invalid_param' };
  }
  let hint = null;
  try {
    hint = topology.impairTarget(direction);
  } catch (e) {
    return { ok: false, error: 'topology_unavailable', details: { message: e.message } };
  }
  if (!hint) {
    return { ok: false, error: 'topology_unavailable', details: { message: `no impairment for ${direction}` } };
  }
  const target = topology.resolveImpairIface(direction);
  if (!target) {
    return {
      ok: false,
      error: 'iface_not_found',
      details: { node: hint.node, container: hint.container, link: hint.link, address: hint.address },
    };
  }
  return { ok: true, target };
}

function tcPrefix(target) {
  return `docker exec ${target.container} tc`;
}

// 底层应用：清旧规则 + 按参数加 htb/netem + 读回确认
function applyRaw(target, params) {
  const prefix = tcPrefix(target);
  const plan = linkParams.buildApplyCommands(target.iface, params);
  run(`${prefix} qdisc del dev ${target.iface} root`, true);
  for (const command of plan.commands) {
    run(`${prefix} ${command}`);
  }
  run(`${prefix} ${plan.readback}`);
}

function capabilities() {
  return { platform: 'linux', support: SUPPORTED.slice(), unsupported: [] };
}

function applyLink(direction, params) {
  const resolved = resolveTarget(direction);
  if (!resolved.ok) {
    return { ok: false, applied: {}, unsupported: [], error: resolved.error, details: resolved.details };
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
    applyRaw(resolved.target, next);
    current[direction] = JSON.parse(JSON.stringify(next));
    return { ok: true, applied: next, unsupported: [], error: null };
  } catch (e) {
    // 失败回滚
    try {
      if (Object.keys(old).length > 0) {
        applyRaw(resolved.target, old);
        current[direction] = old;
      } else {
        run(`${tcPrefix(resolved.target)} qdisc del dev ${resolved.target.iface} root`, true);
        current[direction] = {};
      }
      return { ok: false, applied: {}, unsupported: [], error: 'apply_failed' };
    } catch (e2) {
      return { ok: false, applied: {}, unsupported: [], error: 'rollback_failed' };
    }
  }
}

function reset(direction) {
  const resolved = resolveTarget(direction);
  if (!resolved.ok) {
    return { ok: false, applied: {}, unsupported: [], error: resolved.error, details: resolved.details };
  }
  try {
    const target = resolved.target;
    run(`${tcPrefix(target)} qdisc del dev ${target.iface} root`, true);
    current[direction] = {};
    return { ok: true, applied: {}, unsupported: [], error: null };
  } catch (e) {
    return { ok: false, applied: {}, unsupported: [], error: 'apply_failed' };
  }
}

function resetAll() {
  let ok = true;
  for (const d of linkParams.DIRECTIONS) {
    if (!reset(d).ok) ok = false;
  }
  return { ok };
}

function triggerOutage(direction, ms) {
  const resolved = resolveTarget(direction);
  if (!resolved.ok) return { ok: false, until: null, error: resolved.error };
  const base = JSON.parse(JSON.stringify(current[direction]));
  try {
    applyRaw(resolved.target, linkParams.overlayOutage(base));
  } catch (e) {
    return { ok: false, until: null, error: 'apply_failed' };
  }
  const until = Date.now() + ms;
  setTimeout(() => {
    try { applyRaw(resolved.target, base); } catch (e) {}
  }, ms);
  return { ok: true, until };
}

function triggerSwitch(direction, addDelayMs, outageMs) {
  const resolved = resolveTarget(direction);
  if (!resolved.ok) return { ok: false, until: null, error: resolved.error };
  const base = JSON.parse(JSON.stringify(current[direction]));
  try {
    applyRaw(resolved.target, linkParams.overlaySwitch(base, addDelayMs));
  } catch (e) {
    return { ok: false, until: null, error: 'apply_failed' };
  }
  const until = Date.now() + outageMs;
  setTimeout(() => {
    try { applyRaw(resolved.target, base); } catch (e) {}
  }, outageMs);
  return { ok: true, until };
}

function injectionStatus(direction) {
  try {
    const hint = topology.impairTarget(direction);
    if (!hint) return null;
    return {
      node: hint.node,
      container: hint.container,
      link: hint.link,
      address: hint.address,
      iface: topology.peekIface(hint.container, hint.address),
    };
  } catch (e) {
    return null;
  }
}

function getStatus() {
  return {
    a_to_b: JSON.parse(JSON.stringify(current.a_to_b)),
    b_to_a: JSON.parse(JSON.stringify(current.b_to_a)),
    // 报告/排查用：明确“损伤加在哪个节点、哪个链路”；不影响前端既有字段。
    injection: {
      a_to_b: injectionStatus('a_to_b'),
      b_to_a: injectionStatus('b_to_a'),
    },
  };
}

function init(config) {
  const result = runtime.ensureReady({ checkOnly: false, ping: true, traceroute: false });
  if (result.ok) return { ok: true, topology: result.topology, checks: result.checks };
  return {
    ok: false,
    error: result.errors.join('; '),
    topology: result.topology,
    checks: result.checks,
  };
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
