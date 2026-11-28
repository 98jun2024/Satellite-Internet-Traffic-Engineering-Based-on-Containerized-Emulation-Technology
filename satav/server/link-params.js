"use strict";
// link-params：link-agent 的参数校验、netem 参数构造、tc 命令计划。
// linux / docker 两个后端共用，避免 G12 缺陷各修一份。

const DIRECTIONS = ["a_to_b", "b_to_a"];

const SUPPORTED = [
  "delay_ms", "jitter_ms", "rate_kbps", "loss_pct", "loss_model",
  "p_gb", "p_bg", "loss_good", "loss_bad",
  "reorder_pct", "duplicate_pct", "outage", "distribution",
  "queue_limit_packets",
];

// INTERFACE.md V1.0 定义的范围；rate_kbps 额外允许 0 表示“不限速”（reset 用空对象，
// 但前端在部分场景会显式下发 0）。
const RANGES = {
  delay_ms: { min: 0, max: 5000 },
  jitter_ms: { min: 0, max: 1000 },
  rate_kbps: { min: 0, max: 1000000 },
  loss_pct: { min: 0, max: 100 },
  reorder_pct: { min: 0, max: 100 },
  duplicate_pct: { min: 0, max: 100 },
  queue_limit_packets: { min: 20, max: 20000 },
  p_gb: { min: 0, max: 1 },
  p_bg: { min: 0, max: 1 },
  loss_good: { min: 0, max: 1 },
  loss_bad: { min: 0, max: 1 },
};

const LOSS_MODELS = ["none", "random", "gilbert_elliott"];
const DISTRIBUTIONS = ["uniform", "normal", "pareto", "pareto_normal"];

function isFiniteNumber(value) {
  return typeof value === "number" && Number.isFinite(value);
}

// 返回 { ok, params, errors }。params 只保留已知字段并转成数字/布尔。
function validateParams(input) {
  const raw = input && typeof input === "object" ? input : {};
  const params = {};
  const errors = [];

  for (const [field, range] of Object.entries(RANGES)) {
    if (raw[field] === undefined || raw[field] === null || raw[field] === "") continue;
    const value = Number(raw[field]);
    if (!isFiniteNumber(value)) {
      errors.push({ field, value: raw[field], reason: "not_a_number" });
      continue;
    }
    if (value < range.min || value > range.max) {
      errors.push({ field, value, reason: `out_of_range_${range.min}_${range.max}` });
      continue;
    }
    params[field] = value;
  }

  if (raw.loss_model !== undefined && raw.loss_model !== null && raw.loss_model !== "") {
    if (!LOSS_MODELS.includes(String(raw.loss_model))) {
      errors.push({ field: "loss_model", value: raw.loss_model, reason: "invalid_enum" });
    } else {
      params.loss_model = String(raw.loss_model);
    }
  }
  if (raw.distribution !== undefined && raw.distribution !== null && raw.distribution !== "") {
    if (!DISTRIBUTIONS.includes(String(raw.distribution))) {
      errors.push({ field: "distribution", value: raw.distribution, reason: "invalid_enum" });
    } else {
      params.distribution = String(raw.distribution);
    }
  }
  if (raw.outage !== undefined && raw.outage !== null) {
    if (typeof raw.outage !== "boolean") {
      errors.push({ field: "outage", value: raw.outage, reason: "not_boolean" });
    } else {
      params.outage = raw.outage;
    }
  }

  // 不在这里补 loss_model='none'：apply 是部分 patch，缺省字段要保留当前值，
  // 由 buildNetemArgs() 在真正构造 netem 时按 none 处理。
  return { ok: errors.length === 0, params, errors };
}

function numberOr(value, fallback) {
  const n = Number(value);
  return Number.isFinite(n) ? n : fallback;
}

// 把参数对象转成 netem 参数数组（不含 `netem` 本身，也不含 `tc`）。
function buildNetemArgs(input) {
  const p = input || {};
  const args = [];
  const delay = numberOr(p.delay_ms, 0);
  const jitter = numberOr(p.jitter_ms, 0);
  const loss = numberOr(p.loss_pct, 0);
  const reorder = numberOr(p.reorder_pct, 0);
  const dup = numberOr(p.duplicate_pct, 0);
  const lossModel = p.loss_model || "none";
  const limit = numberOr(p.queue_limit_packets, 0);

  if (limit) args.push("limit", String(limit));

  if (delay || jitter) {
    args.push("delay", `${delay}ms`);
    if (jitter) {
      args.push(`${jitter}ms`);
      if (p.distribution === "normal") args.push("distribution", "normal");
      else if (p.distribution === "pareto") args.push("distribution", "pareto");
      else if (p.distribution === "pareto_normal") args.push("distribution", "pareto_normal");
    }
  }

  if (p.outage) {
    args.push("loss", "100%");
  } else if (lossModel === "gilbert_elliott") {
    // GE 模型可能只 patch p_gb/p_bg/loss_bad 而不带 loss_pct；不能因为 loss=0 跳过。
    const pG = numberOr(p.p_gb, 0);
    const pB = numberOr(p.p_bg, 0);
    // tc netem gemodel: p r [1-h] [1-k]
    // p=好→坏, r=坏→好, 1-h=好态丢包率, 1-k=坏态丢包率。
    const lossGood = numberOr(p.loss_good, 0);
    const lossBad = numberOr(p.loss_bad, loss > 0 ? loss / 100 : 0);
    // tc netem gemodel 的四个参数都是“百分比”，但 Ubuntu/iproute2 的实际语义是：
    //   p     = 坏态→好态（p_bg）
    //   r     = 好态→坏态（p_gb）
    //   1-h   = 好态丢包率（loss_good）
    //   1-k   = 坏态丢包率（loss_bad）
    // 实测 `tc ... loss gemodel 25 2 0 50` 的长期丢包约 3.45%（p_gb=2%, p_bg=25%,
    // loss_bad=50% 的理论稳态约 3.7%），与模型一致；不要按内核文档字面顺序传。
    const asPct = (v) => String(Math.round(Math.max(0, Math.min(1, v)) * 1000000) / 10000);
    args.push(
      "loss", "gemodel",
      asPct(pB), asPct(pG),
      asPct(lossGood), asPct(lossBad)
    );
  } else if (loss > 0 && lossModel !== "none") {
    args.push("loss", `${loss}%`);
  }

  if (reorder) args.push("reorder", `${reorder}%`, "50%");
  if (dup) args.push("duplicate", `${dup}%`);

  return args;
}

// 返回 tc 子命令数组与读回命令；调用方负责拼 `tc` 前缀与清理旧规则。
function buildApplyCommands(iface, input) {
  const p = input || {};
  const netemArgs = buildNetemArgs(p);
  const rate = numberOr(p.rate_kbps, 0);
  const commands = [];
  if (netemArgs.length === 0 && !rate) {
    return { commands, netemArgs, readback: `qdisc show dev ${iface}`, hasRule: false };
  }
  if (rate) {
    commands.push(`qdisc add dev ${iface} root handle 1: htb default 1`);
    commands.push(`class add dev ${iface} parent 1: classid 1:1 htb rate ${rate}kbit`);
    if (netemArgs.length) {
      commands.push(`qdisc add dev ${iface} parent 1:1 handle 10: netem ${netemArgs.join(" ")}`);
    }
  } else {
    commands.push(`qdisc add dev ${iface} root netem ${netemArgs.join(" ")}`);
  }
  return { commands, netemArgs, readback: `qdisc show dev ${iface}`, hasRule: true };
}

// 中断覆盖层：保留基础配置（带宽/时延/抖动），只叠加 100% 丢包。
function overlayOutage(base) {
  return Object.assign({}, base || {}, { outage: true });
}

// 卫星切换：保留基础配置，叠加中断并临时增加时延。
function overlaySwitch(base, addDelayMs) {
  const b = base || {};
  return Object.assign({}, b, {
    outage: true,
    delay_ms: numberOr(b.delay_ms, 0) + numberOr(addDelayMs, 0),
  });
}

module.exports = {
  DIRECTIONS,
  SUPPORTED,
  RANGES,
  LOSS_MODELS,
  DISTRIBUTIONS,
  validateParams,
  buildNetemArgs,
  buildApplyCommands,
  overlayOutage,
  overlaySwitch,
};
