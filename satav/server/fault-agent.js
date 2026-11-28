"use strict";
// M4 故障注入：链路 down/up（默认）与静默黑洞（tc loss 100%，可选）。
// 故障点来自 topology.failover.fault；接口名按地址反查，不写死 ethN。
//
// 注意：CLI 的 down/up 是两次独立 Node 进程，不能用内存 state 判断“是否已经 up”；
// up/status 会直接检查链路状态和 qdisc，保证跨进程也能恢复。

const topology = require("./topology");
const frr = require("./frr");

const state = new Map(); // faultId -> { down, type, target, applied, since }（仅同进程缓存）

function targetOf(id) {
  const target = topology.failoverTarget(id);
  if (!target) return { ok: false, error: "fault_not_found" };
  if (!target.iface) {
    return { ok: false, error: "iface_not_found", details: target };
  }
  return { ok: true, target };
}

function runDocker(container, argv, timeoutMs) {
  return frr.docker(container, argv, timeoutMs || 4000);
}

function blackholeEnds(target) {
  const ends = [{
    container: target.container,
    address: target.address,
    iface: target.iface,
  }];
  for (const other of target.otherEnds || []) {
    const iface = topology.resolveIface(other.container, other.address, { refresh: true });
    if (iface) ends.push({ container: other.container, address: other.address, iface });
  }
  return ends;
}

function linkIsDown(target) {
  const r = runDocker(target.container, ["ip", "link", "show", "dev", target.iface]);
  if (!r.ok) return null;
  return /state\s+DOWN/.test(r.out);
}

function blackholeIsApplied(target) {
  const r = runDocker(target.container, ["tc", "qdisc", "show", "dev", target.iface]);
  if (!r.ok) return null;
  return /netem/.test(r.out) && /loss\s+100%/.test(r.out);
}

function downBlackhole(target) {
  const ends = blackholeEnds(target);
  const applied = [];
  for (const end of ends) {
    const r = runDocker(end.container,
      ["tc", "qdisc", "replace", "dev", end.iface, "root", "netem", "loss", "100%"], 5000);
    if (!r.ok) {
      // 回滚已下发的黑洞，避免半开状态。
      for (const prev of applied) {
        runDocker(prev.container, ["tc", "qdisc", "del", "dev", prev.iface, "root"]);
      }
      return { ok: false, error: "blackhole_failed", details: r.err, applied };
    }
    applied.push(end);
  }
  return { ok: true, applied };
}

function upBlackhole(target) {
  const ends = blackholeEnds(target);
  for (const end of ends) {
    runDocker(end.container, ["tc", "qdisc", "del", "dev", end.iface, "root"]);
  }
  return ends;
}

function down(id) {
  const resolved = targetOf(id);
  if (!resolved.ok) return resolved;
  const target = resolved.target;
  const current = state.get(target.id);
  if (current && current.down) {
    return { ok: true, alreadyDown: true, fault: target, since: current.since };
  }

  if (target.type === "link_down") {
    const r = runDocker(target.container, ["ip", "link", "set", target.iface, "down"]);
    if (!r.ok) return { ok: false, error: "link_down_failed", details: r.err, target };
    const since = new Date().toISOString();
    state.set(target.id, { down: true, type: target.type, target, applied: [], since });
    return { ok: true, fault: target, since };
  }

  if (target.type === "blackhole") {
    const r = downBlackhole(target);
    if (!r.ok) return Object.assign({ ok: false, target }, r);
    const since = new Date().toISOString();
    state.set(target.id, { down: true, type: target.type, target, applied: r.applied, since });
    return { ok: true, fault: target, since, applied: r.applied };
  }

  return { ok: false, error: `unsupported_fault_type:${target.type}`, target };
}

function up(id) {
  const resolved = targetOf(id);
  if (!resolved.ok) return resolved;
  const target = resolved.target;
  const current = state.get(target.id);
  const type = current ? current.type : target.type;
  const since = current ? current.since : null;

  if (type === "link_down") {
    // 即使不是本进程下发的，也执行 up；ip link set up 幂等。
    const r = runDocker(target.container, ["ip", "link", "set", target.iface, "up"]);
    if (!r.ok) return { ok: false, error: "link_up_failed", details: r.err, target };
  } else if (type === "blackhole") {
    upBlackhole(target);
  } else {
    return { ok: false, error: `unsupported_fault_type:${type}`, target };
  }

  state.delete(target.id);
  return {
    ok: true,
    fault: target,
    type,
    tracked: Boolean(current),
    since,
    restoredAt: new Date().toISOString(),
  };
}

function status(id) {
  const resolved = targetOf(id);
  if (!resolved.ok) return resolved;
  const target = resolved.target;
  const current = state.get(target.id);
  let down = Boolean(current && current.down);
  let detected = current ? "memory" : null;
  if (!current) {
    if (target.type === "link_down") {
      const stateDown = linkIsDown(target);
      down = stateDown === true;
      detected = "link_state";
    } else if (target.type === "blackhole") {
      const applied = blackholeIsApplied(target);
      down = applied === true;
      detected = "qdisc";
    }
  }
  return {
    ok: true,
    fault: target,
    down,
    detected,
    since: current ? current.since : null,
    type: current ? current.type : target.type,
  };
}

function resetAll() {
  const ids = new Set(state.keys());
  const fault = topology.fault();
  if (fault) ids.add(fault.id);
  const out = [];
  for (const id of ids) out.push(up(id));
  return { ok: out.every((item) => item.ok), items: out };
}

module.exports = {
  down,
  up,
  status,
  resetAll,
  targetOf,
  // 导出给测试/排查
  linkIsDown,
  blackholeIsApplied,
};
