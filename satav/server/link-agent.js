"use strict";
// link-agent 分发层：根据运行平台选择实现。
// 调用方只 require('./link-agent')，无需关心平台差异。

const SUPPORTED = [
  'delay_ms', 'jitter_ms', 'rate_kbps', 'loss_pct', 'loss_model',
  'p_gb', 'p_bg', 'loss_good', 'loss_bad',
  'reorder_pct', 'duplicate_pct', 'outage', 'distribution',
];

function unsupportedStub() {
  return {
    capabilities: () => ({ platform: 'unsupported', support: [], unsupported: SUPPORTED.slice() }),
    applyLink: () => ({ ok: false, applied: {}, unsupported: [], error: 'unsupported_platform' }),
    reset: () => ({ ok: false, applied: {}, unsupported: [], error: 'unsupported_platform' }),
    resetAll: () => ({ ok: false }),
    triggerOutage: () => ({ ok: false, until: null }),
    triggerSwitch: () => ({ ok: false, until: null }),
    getStatus: () => ({ a_to_b: {}, b_to_a: {} }),
    init: () => ({ ok: false, error: 'unsupported_platform' }),
  };
}

let impl;
const LINK_BACKEND = process.env.LINK_BACKEND || 'netns';
if (LINK_BACKEND === 'docker') {
  try {
    impl = require('./link-agent-docker'); // 容器实现（tc 在容器内执行）
  } catch (e) {
    impl = unsupportedStub();
  }
} else if (process.platform === 'linux') {
  impl = require('./link-agent-linux');
} else if (process.platform === 'win32') {
  try {
    impl = require('./link-agent-win'); // Windows 实现（队友补）
  } catch (e) {
    impl = unsupportedStub();
  }
} else {
  impl = unsupportedStub();
}

module.exports = impl;
