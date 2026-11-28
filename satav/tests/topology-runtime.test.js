"use strict";
// topology-runtime 纯函数自检（不需要 Docker）。
// 运行：node tests/topology-runtime.test.js

const assert = require("assert");
const runtime = require("../server/topology-runtime");

function main() {
  const sample = [
    "PING 10.10.2.10 (10.10.2.10) 56(84) bytes of data.",
    "64 bytes from 10.10.2.10: icmp_seq=1 ttl=63 time=0.123 ms",
    "64 bytes from 10.10.2.10: icmp_seq=2 ttl=63 time=0.456 ms",
    "",
    "--- 10.10.2.10 ping statistics ---",
    "2 packets transmitted, 2 received, 0% packet loss, time 1001ms",
    "rtt min/avg/max/mdev = 0.123/0.289/0.456/0.166 ms",
  ].join("\n");
  const parsed = runtime.parsePing(sample);
  assert.strictEqual(parsed.loss_pct, 0);
  assert.strictEqual(parsed.min_ms, 0.123);
  assert.strictEqual(parsed.avg_ms, 0.289);
  assert.strictEqual(parsed.max_ms, 0.456);

  const loss = runtime.parsePing(
    "3 packets transmitted, 2 received, 33.3333% packet loss, time 2000ms"
  );
  assert.strictEqual(loss.loss_pct, 33.3333);
  assert.strictEqual(loss.avg_ms, null);

  const empty = runtime.parsePing("");
  assert.strictEqual(empty.loss_pct, null);
  assert.strictEqual(empty.avg_ms, null);

  console.log("[OK] topology-runtime tests passed");
}

main();
