"use strict";
// W2 自检：pcap-metrics 的 MPEG-TS 连续性/重复/吞吐解析。
// 运行：node tests/pcap-metrics.test.js

const assert = require("assert");
const fs = require("fs");
const os = require("os");
const path = require("path");
const { analyzePcapFile, createPcapMetrics } = require("../server/pcap-metrics");

function tsPacket(pid, cc, pusi) {
  const buf = Buffer.alloc(188, 0xff);
  buf[0] = 0x47;
  buf[1] = (pusi ? 0x40 : 0x00) | ((pid >> 8) & 0x1f);
  buf[2] = pid & 0xff;
  buf[3] = 0x10 | (cc & 0x0f);
  return buf;
}

function udpPacket(payload, sport, dport, srcIp, dstIp) {
  const udp = Buffer.alloc(8 + payload.length);
  udp.writeUInt16BE(sport, 0);
  udp.writeUInt16BE(dport, 2);
  udp.writeUInt16BE(8 + payload.length, 4);
  payload.copy(udp, 8);
  const ip = Buffer.alloc(20);
  ip[0] = 0x45;
  ip.writeUInt16BE(20 + udp.length, 2);
  ip.writeUInt16BE(0x1234, 4);
  ip[6] = 0x40;
  ip[8] = 64;
  ip[9] = 17;
  const src = srcIp.split(".").map(Number);
  const dst = dstIp.split(".").map(Number);
  src.forEach((n, i) => { ip[12 + i] = n; });
  dst.forEach((n, i) => { ip[16 + i] = n; });
  const eth = Buffer.alloc(14);
  eth.fill(0x02, 0, 6);
  eth.fill(0x04, 6, 12);
  eth.writeUInt16BE(0x0800, 12);
  return Buffer.concat([eth, ip, udp]);
}

function writePcap(file, packets) {
  const chunks = [];
  const header = Buffer.alloc(24);
  header.writeUInt32LE(0xa1b2c3d4, 0);
  header.writeUInt16LE(2, 4);
  header.writeUInt16LE(4, 6);
  header.writeUInt32LE(0, 8);
  header.writeUInt32LE(0, 12);
  header.writeUInt32LE(65535, 16);
  header.writeUInt32LE(1, 20);
  chunks.push(header);
  for (const p of packets) {
    const rec = Buffer.alloc(16);
    rec.writeUInt32LE(Math.floor(p.tsMs / 1000), 0);
    rec.writeUInt32LE((p.tsMs % 1000) * 1000, 4);
    rec.writeUInt32LE(p.data.length, 8);
    rec.writeUInt32LE(p.data.length, 12);
    chunks.push(rec, p.data);
  }
  fs.writeFileSync(file, Buffer.concat(chunks));
}

function buildPackets() {
  const packets = [];
  let ts = 1700000000000;
  for (let i = 0; i < 100; i++) {
    if (i === 10 || i === 11) continue;
    packets.push({
      tsMs: (ts += 10),
      data: udpPacket(tsPacket(0x100, i, true), 40000, 5000, "10.0.0.1", "10.0.0.2"),
    });
    if (i === 20) {
      packets.push({
        tsMs: (ts += 10),
        data: udpPacket(tsPacket(0x100, 20, true), 40000, 5000, "10.0.0.1", "10.0.0.2"),
      });
    }
  }
  for (let i = 0; i < 5; i++) {
    packets.push({
      tsMs: (ts += 10),
      data: udpPacket(tsPacket(0x101, i, true), 5000, 40000, "10.0.0.2", "10.0.0.1"),
    });
  }
  return packets;
}

function main() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "satav-pcap-"));
  const file = path.join(dir, "test.pcap");
  try {
    writePcap(file, buildPackets());
    const { sample, summary } = analyzePcapFile(file, { port: 5000 });
    const ab = sample.a_to_b;
    const ba = sample.b_to_a;
    console.log("a_to_b:", {
      packets: ab.packets, ts_packets: ab.ts_packets, lost: ab.lost_packets,
      loss_pct: ab.loss_pct, dup: ab.duplicate_packets,
      kbps: ab.throughput_kbps, jitter: ab.jitter_ms,
    });
    console.log("b_to_a:", { ts_packets: ba.ts_packets, lost: ba.lost_packets });
    assert.strictEqual(ab.ts_packets, 99, "TS packet count");
    assert.strictEqual(ab.lost_packets, 2, "CC gap loss");
    assert.strictEqual(ab.duplicate_packets, 1, "duplicate CC");
    assert.strictEqual(ab.by_pid["0x0100"].lost_packets, 2);
    assert.strictEqual(ab.by_pid["0x0100"].duplicate_packets, 1);
    assert(ab.loss_pct > 1.5 && ab.loss_pct < 2.5, "loss pct");
    assert(ab.throughput_kbps > 0, "throughput");
    assert.strictEqual(ba.ts_packets, 5);
    assert.strictEqual(ba.lost_packets, 0);
    assert.strictEqual(summary.a_to_b.ts_packets, 99);
    assert.strictEqual(summary.a_to_b.lost_packets, 2);

    // 增量读取：先写 50 包，sample 后再追加 50 包，验证不重读、不丢记录。
    const incFile = path.join(dir, "inc.pcap");
    const all = [];
    let ts = 1700000000000;
    for (let i = 0; i < 100; i++) {
      all.push({ tsMs: (ts += 10), data: udpPacket(tsPacket(0x100, i, true), 40000, 5000, "10.0.0.1", "10.0.0.2") });
    }
    writePcap(incFile, all.slice(0, 50));
    const metrics = createPcapMetrics(incFile, { port: 5000 });
    metrics.sample();
    // 追加剩余记录（保留原 pcap 头，直接 append 记录）
    const original = fs.readFileSync(incFile);
    const extra = [];
    for (const p of all.slice(50)) {
      const rec = Buffer.alloc(16);
      rec.writeUInt32LE(Math.floor(p.tsMs / 1000), 0);
      rec.writeUInt32LE((p.tsMs % 1000) * 1000, 4);
      rec.writeUInt32LE(p.data.length, 8);
      rec.writeUInt32LE(p.data.length, 12);
      extra.push(rec, p.data);
    }
    fs.writeFileSync(incFile, Buffer.concat([original, ...extra]));
    metrics.sample();
    const incSummary = metrics.summary();
    console.log("incremental:", incSummary.a_to_b);
    assert.strictEqual(incSummary.a_to_b.ts_packets, 100, "incremental no double count");
    assert.strictEqual(incSummary.a_to_b.lost_packets, 0, "no loss");
    console.log("pcap-metrics tests OK");
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
}

if (require.main === module) main();

module.exports = { tsPacket, udpPacket, writePcap };
