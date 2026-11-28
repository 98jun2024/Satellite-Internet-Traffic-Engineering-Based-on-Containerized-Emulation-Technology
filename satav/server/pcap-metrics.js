"use strict";
// 被动抓包 → 实测 QoS（P0-1 / W2）
// 输入是 tcpdump 写的 classic pcap（Ethernet / Linux SLL / raw IP），流式增量解析，
// 不落全量 pcap，只在内存里保留未完成的记录和每个 PID 的连续性状态。
//
// 口径：
//   loss      MPEG-TS continuity_counter 跳变（扣除 discontinuity_indicator）
//   dup       同一 PID 连续出现相同 CC
//   reorder   CC 回退（乱序）
//   throughput 1 s 窗口内 IP 总字节 × 8 / 1000 / 窗口秒
//   jitter    RFC 3550 到达间隔差分（J += (|D|-J)/16）

const fs = require("fs");

const TS_SIZE = 188;
const TS_SYNC = 0x47;
const MAX_BURST_TRACK = 4096;

function readU16(buf, off, le) {
  return le ? buf.readUInt16LE(off) : buf.readUInt16BE(off);
}
function readU32(buf, off, le) {
  return le ? buf.readUInt32LE(off) : buf.readUInt32BE(off);
}

function parsePcapHeader(buf) {
  if (buf.length < 24) return null;
  const magicLE = buf.readUInt32LE(0);
  let le;
  let nano = false;
  if (magicLE === 0xa1b2c3d4) le = true;
  else if (magicLE === 0xd4c3b2a1) le = false;
  else if (magicLE === 0xa1b23c4d) { le = true; nano = true; }
  else if (magicLE === 0x4d3cb2a1) { le = false; nano = true; }
  else return null;
  return {
    le,
    nano,
    linktype: readU32(buf, 20, le),
    headerLength: 24,
  };
}

function ipv4String(buf, off) {
  return `${buf[off]}.${buf[off + 1]}.${buf[off + 2]}.${buf[off + 3]}`;
}

function parseUdp(buf, off, limit) {
  if (off + 8 > limit) return null;
  const sport = buf.readUInt16BE(off);
  const dport = buf.readUInt16BE(off + 2);
  const len = buf.readUInt16BE(off + 4);
  const payloadStart = off + 8;
  const payloadEnd = Math.min(limit, off + Math.max(8, len));
  return {
    sport,
    dport,
    payload: buf.subarray(payloadStart, payloadEnd),
    udpLength: len,
  };
}

function parseIpv4(buf, off, limit) {
  if (off + 20 > limit) return null;
  const verIhl = buf[off];
  if ((verIhl >> 4) !== 4) return null;
  const ihl = (verIhl & 0x0f) * 4;
  if (ihl < 20 || off + ihl > limit) return null;
  const totalLen = buf.readUInt16BE(off + 2);
  const proto = buf[off + 9];
  const frag = buf.readUInt16BE(off + 6);
  if ((frag & 0x1fff) !== 0) return null; // 非首片，跳过
  if (proto !== 17) return null;
  const udp = parseUdp(buf, off + ihl, limit);
  if (!udp) return null;
  return {
    src: ipv4String(buf, off + 12),
    dst: ipv4String(buf, off + 16),
    tos: buf[off + 1],
    ipBytes: totalLen > 0 ? totalLen : ihl + udp.udpLength,
    ...udp,
  };
}

function parseIpv6(buf, off, limit) {
  if (off + 40 > limit) return null;
  if ((buf[off] >> 4) !== 6) return null;
  const payloadLen = buf.readUInt16BE(off + 4);
  let next = buf[off + 6];
  let cursor = off + 40;
  const end = Math.min(limit, off + 40 + payloadLen);
  // 跳过常见扩展头（hop-by-hop 0、routing 43、fragment 44、dest 60）
  for (let guard = 0; guard < 4; guard++) {
    if (next === 17) break;
    if (![0, 43, 44, 60].includes(next) || cursor + 2 > end) return null;
    const hdrLen = next === 44 ? 8 : (buf[cursor + 1] + 1) * 8;
    next = buf[cursor];
    cursor += hdrLen;
  }
  if (next !== 17) return null;
  const udp = parseUdp(buf, cursor, end);
  if (!udp) return null;
  const src = Array.from({ length: 8 }, (_, i) => buf.readUInt16BE(off + 8 + i * 2).toString(16)).join(":");
  const dst = Array.from({ length: 8 }, (_, i) => buf.readUInt16BE(off + 24 + i * 2).toString(16)).join(":");
  return {
    src,
    dst,
    tos: 0,
    ipBytes: 40 + payloadLen,
    ...udp,
  };
}

// 返回 { src, dst, sport, dport, tos, ipBytes, payload } 或 null。
function parsePacket(buf, linktype) {
  let off = 0;
  let etherType = null;
  if (linktype === 1) { // Ethernet
    if (buf.length < 14) return null;
    etherType = buf.readUInt16BE(12);
    off = 14;
    while ([0x8100, 0x88a8, 0x9100].includes(etherType)) {
      if (buf.length < off + 4) return null;
      etherType = buf.readUInt16BE(off + 2);
      off += 4;
    }
  } else if (linktype === 113) { // Linux cooked (SLL)
    if (buf.length < 16) return null;
    etherType = buf.readUInt16BE(14);
    off = 16;
  } else if ([101, 228, 276].includes(linktype)) { // raw IP / SLL2
    if (linktype === 276) {
      if (buf.length < 20) return null;
      etherType = buf.readUInt16BE(0);
      off = 20;
    } else {
      const version = buf[0] >> 4;
      etherType = version === 6 ? 0x86dd : 0x0800;
      off = 0;
    }
  } else {
    return null;
  }
  if (etherType === 0x0800) return parseIpv4(buf, off, buf.length);
  if (etherType === 0x86dd) return parseIpv6(buf, off, buf.length);
  return null;
}

function newPidState() {
  return {
    lastCc: null,
    packets: 0,
    bytes: 0,
    lost: 0,
    dup: 0,
    reorder: 0,
    lossRuns: 0,
    lossBurstMax: 0,
  };
}

function newDirectionState(now) {
  return {
    windowStart: now,
    firstTsMs: null,
    lastTsMs: null,
    packets: 0,
    tsPackets: 0,
    ipBytes: 0,
    lost: 0,
    dup: 0,
    reorder: 0,
    lossRuns: 0,
    lossBurstMax: 0,
    jitter: 0,
    lastArrivalMs: null,
    lastDeltaMs: null,
    pids: new Map(),
    dscp: new Map(),
  };
}

function resetWindow(dir, now) {
  dir.windowStart = now;
  dir.firstTsMs = null;
  dir.lastTsMs = null;
  dir.packets = 0;
  dir.tsPackets = 0;
  dir.ipBytes = 0;
  dir.lost = 0;
  dir.dup = 0;
  dir.reorder = 0;
  dir.lossRuns = 0;
  dir.lossBurstMax = 0;
  dir.jitter = 0;
  dir.lastArrivalMs = null;
  dir.lastDeltaMs = null;
  dir.dscp.clear();
  for (const pid of dir.pids.values()) {
    pid.packets = 0;
    pid.bytes = 0;
    pid.lost = 0;
    pid.dup = 0;
    pid.reorder = 0;
    pid.lossRuns = 0;
    pid.lossBurstMax = 0;
  }
}

function noteArrival(dir, tsMs) {
  if (dir.firstTsMs === null) dir.firstTsMs = tsMs;
  dir.lastTsMs = tsMs;
  if (dir.lastArrivalMs !== null) {
    const delta = tsMs - dir.lastArrivalMs;
    if (delta >= 0 && dir.lastDeltaMs !== null) {
      dir.jitter += (Math.abs(delta - dir.lastDeltaMs) - dir.jitter) / 16;
    }
    dir.lastDeltaMs = delta;
  }
  dir.lastArrivalMs = tsMs;
}

function processTsPayload(payload, dir, tsMs) {
  let off = 0;
  while (off + TS_SIZE <= payload.length) {
    if (payload[off] !== TS_SYNC) {
      const next = payload.indexOf(TS_SYNC, off + 1);
      if (next < 0) return;
      off = next;
      continue;
    }
    const b1 = payload[off + 1];
    const b2 = payload[off + 2];
    const b3 = payload[off + 3];
    const pid = ((b1 & 0x1f) << 8) | b2;
    const afc = (b3 >> 4) & 0x03;
    const cc = b3 & 0x0f;
    let discontinuity = false;
    let cursor = off + 4;
    if (afc === 2 || afc === 3) {
      const afLen = payload[cursor];
      if (afLen > 0 && cursor + 1 < off + TS_SIZE) {
        discontinuity = (payload[cursor + 1] & 0x80) !== 0;
      }
      cursor += 1 + afLen;
    }
    const hasPayload = afc === 1 || afc === 3;
    if (pid !== 0x1fff && hasPayload) {
      let ps = dir.pids.get(pid);
      if (!ps) { ps = newPidState(); dir.pids.set(pid, ps); }
      ps.packets++;
      ps.bytes += TS_SIZE;
      dir.tsPackets++;
      if (discontinuity) {
        ps.lastCc = cc;
      } else if (ps.lastCc === null) {
        ps.lastCc = cc;
      } else {
        const expected = (ps.lastCc + 1) & 0x0f;
        if (cc === ps.lastCc) {
          ps.dup++;
          dir.dup++;
        } else if (cc === expected) {
          ps.lastCc = cc;
        } else {
          const gap = (cc - expected + 16) % 16;
          if (gap > 0 && gap <= 8) {
            ps.lost += gap;
            ps.lossRuns++;
            if (gap > ps.lossBurstMax) ps.lossBurstMax = gap;
            dir.lost += gap;
            dir.lossRuns++;
            if (gap > dir.lossBurstMax) dir.lossBurstMax = gap;
          } else {
            ps.reorder++;
            dir.reorder++;
          }
          ps.lastCc = cc;
        }
      }
    }
    off += TS_SIZE;
  }
  noteArrival(dir, tsMs);
}

function directionOf(packet, port) {
  if (packet.dport === port) return "a_to_b";
  if (packet.sport === port) return "b_to_a";
  return null;
}

function rate(bytes, durationS) {
  if (!bytes || durationS <= 0) return null;
  return Math.round((bytes * 8) / 1000 / durationS);
}

function pct(n, total) {
  if (!total) return null;
  return Math.round((n / total) * 1000000) / 10000; // 4 位小数
}

function pidSnapshot(dir) {
  const out = {};
  for (const [pid, ps] of dir.pids) {
    if (ps.packets === 0 && ps.lost === 0) continue;
    out[`0x${pid.toString(16).padStart(4, "0")}`] = {
      packets: ps.packets,
      bytes: ps.bytes,
      lost_packets: ps.lost,
      loss_pct: pct(ps.lost, ps.packets + ps.lost),
      duplicate_packets: ps.dup,
      reorder_packets: ps.reorder,
      loss_burst_max: ps.lossBurstMax,
    };
  }
  return out;
}

function directionSnapshot(dir, now, totals) {
  // 优先用 pcap 包时间戳计算窗口长度：离线分析时墙钟耗时远小于媒体时长，
  // 用墙钟会把吞吐算大（例如 99 个包瞬间解析完）。
  let durationS;
  if (dir.firstTsMs !== null && dir.lastTsMs !== null) {
    durationS = (dir.lastTsMs - dir.firstTsMs) / 1000;
  } else {
    durationS = (now - dir.windowStart) / 1000;
  }
  durationS = Math.max(0.2, durationS);
  const sample = {
    src: "measured",
    window_s: Math.round(durationS * 1000) / 1000,
    packets: dir.packets,
    ts_packets: dir.tsPackets,
    bytes: dir.ipBytes,
    throughput_kbps: rate(dir.ipBytes, durationS),
    lost_packets: dir.lost,
    loss_pct: pct(dir.lost, dir.tsPackets + dir.lost),
    duplicate_packets: dir.dup,
    duplicate_pct: pct(dir.dup, dir.tsPackets),
    reorder_packets: dir.reorder,
    reorder_pct: pct(dir.reorder, dir.tsPackets),
    loss_runs: dir.lossRuns,
    loss_burst_max: dir.lossBurstMax,
    jitter_ms: dir.packets > 1 ? Math.round(dir.jitter * 1000) / 1000 : null,
    dscp: Object.fromEntries([...dir.dscp.entries()]),
    by_pid: pidSnapshot(dir),
  };
  if (totals) {
    totals.packets += dir.packets;
    totals.tsPackets += dir.tsPackets;
    totals.bytes += dir.ipBytes;
    totals.lost += dir.lost;
    totals.dup += dir.dup;
    totals.reorder += dir.reorder;
    totals.lossRuns += dir.lossRuns;
    totals.lossBurstMax = Math.max(totals.lossBurstMax, dir.lossBurstMax);
    totals.jitterSum += dir.jitter * Math.max(0, dir.packets - 1);
    totals.jitterWeight += Math.max(0, dir.packets - 1);
  }
  resetWindow(dir, now);
  return sample;
}

function createEmptyTotals() {
  return { packets: 0, tsPackets: 0, bytes: 0, lost: 0, dup: 0, reorder: 0, lossRuns: 0, lossBurstMax: 0, jitterSum: 0, jitterWeight: 0 };
}

function totalsSnapshot(totals) {
  return {
    packets: totals.packets,
    ts_packets: totals.tsPackets,
    bytes: totals.bytes,
    lost_packets: totals.lost,
    loss_pct: pct(totals.lost, totals.tsPackets + totals.lost),
    duplicate_packets: totals.dup,
    reorder_packets: totals.reorder,
    loss_runs: totals.lossRuns,
    loss_burst_max: totals.lossBurstMax,
    jitter_ms: totals.jitterWeight ? Math.round((totals.jitterSum / totals.jitterWeight) * 1000) / 1000 : null,
  };
}

function createPcapMetrics(file, options) {
  const opts = options || {};
  const port = Number(opts.port) || 5000;
  let header = null;
  let readOffset = 0;
  let pending = Buffer.alloc(0);
  let now = Date.now();
  const dirs = {
    a_to_b: newDirectionState(now),
    b_to_a: newDirectionState(now),
  };
  const totals = { a_to_b: createEmptyTotals(), b_to_a: createEmptyTotals() };
  let packetsRead = 0;

  function resetReader() {
    header = null;
    readOffset = 0;
    pending = Buffer.alloc(0);
    packetsRead = 0;
  }

  function consumeRecords() {
    if (!header) return;
    let consumed = 0;
    while (pending.length - consumed >= 16) {
      const base = consumed;
      const tsSec = readU32(pending, base, header.le);
      const tsFrac = readU32(pending, base + 4, header.le);
      const inclLen = readU32(pending, base + 8, header.le);
      if (inclLen > 262144) { // 防御异常记录
        consumed = pending.length;
        break;
      }
      if (pending.length - base < 16 + inclLen) break;
      const tsMs = tsSec * 1000 + (header.nano ? tsFrac / 1e6 : tsFrac / 1000);
      const data = pending.subarray(base + 16, base + 16 + inclLen);
      const packet = parsePacket(data, header.linktype);
      if (packet) {
        const direction = directionOf(packet, port);
        if (direction) {
          const dir = dirs[direction];
          dir.packets++;
          dir.ipBytes += packet.ipBytes;
          const dscp = (packet.tos >> 2) & 0x3f;
          dir.dscp.set(dscp, (dir.dscp.get(dscp) || 0) + 1);
          processTsPayload(packet.payload, dir, tsMs);
        }
      }
      packetsRead++;
      consumed = base + 16 + inclLen;
    }
    if (consumed > 0) pending = pending.subarray(consumed);
  }

  function readNew() {
    let stat;
    try {
      stat = fs.statSync(file);
    } catch (e) {
      return;
    }
    if (stat.size < readOffset) resetReader();
    if (stat.size === readOffset) return;
    const length = stat.size - readOffset;
    const buf = Buffer.allocUnsafe(length);
    let fd;
    try {
      fd = fs.openSync(file, "r");
      fs.readSync(fd, buf, 0, length, readOffset);
    } catch (e) {
      return;
    } finally {
      if (fd !== undefined) fs.closeSync(fd);
    }
    readOffset += length;
    pending = pending.length ? Buffer.concat([pending, buf]) : buf;
    if (!header) {
      const parsed = parsePcapHeader(pending);
      if (!parsed) {
        if (pending.length >= 24) { // 未知格式，放弃
          pending = Buffer.alloc(0);
          readOffset = 0;
        }
        return;
      }
      header = parsed;
      pending = pending.subarray(parsed.headerLength);
    }
    consumeRecords();
  }

  function sample() {
    readNew();
    now = Date.now();
    const snapshot = {
      file,
      port,
      ts: now,
      packetsRead,
      a_to_b: directionSnapshot(dirs.a_to_b, now, totals.a_to_b),
      b_to_a: directionSnapshot(dirs.b_to_a, now, totals.b_to_a),
    };
    return snapshot;
  }

  function summary() {
    return {
      file,
      port,
      packetsRead,
      a_to_b: totalsSnapshot(totals.a_to_b),
      b_to_a: totalsSnapshot(totals.b_to_a),
    };
  }

  function stop() {
    const last = sample();
    return { last, summary: summary() };
  }

  return { file, port, sample, summary, stop, readNew };
}

function analyzePcapFile(file, options) {
  const metrics = createPcapMetrics(file, options);
  const sample = metrics.sample();
  const summary = metrics.summary();
  return { sample, summary };
}

module.exports = {
  createPcapMetrics,
  analyzePcapFile,
  parsePcapHeader,
  parsePacket,
  _internal: { processTsPayload, directionOf, rate, pct },
};
