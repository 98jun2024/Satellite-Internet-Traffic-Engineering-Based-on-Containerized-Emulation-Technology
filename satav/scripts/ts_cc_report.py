#!/usr/bin/env python3
"""MPEG-TS continuity / PES loss report.

Usage:
  python3 scripts/ts_cc_report.py rx.pcap --port 5000
  python3 scripts/ts_cc_report.py rec.ts

A pcap is reduced to UDP payloads first, so the report describes the wire
stream before FFmpeg's discardcorrupt logic.
"""

import argparse
import collections
import os
import shutil
import subprocess
import tempfile
from pathlib import Path

TS_SIZE = 188
SYNC = 0x47


class PidStats:
    def __init__(self):
        self.packets = 0
        self.payload = 0
        self.pusi = 0
        self.tei = 0
        self.disc = 0
        self.missing = 0
        self.dup = 0
        self.max_gap = 0
        self.pes = 0
        self.pes_mismatch = 0
        self.pes_bytes = 0
        self.pes_expected = None
        self.last_cc = None


def pcap_to_ts(pcap: Path, port=None) -> Path:
    tshark = shutil.which("tshark")
    if not tshark:
        raise SystemExit("tshark not found; install tshark or pass a raw .ts file")
    filt = f"udp.port == {port}" if port else "udp"
    try:
        out = subprocess.run(
            [tshark, "-r", str(pcap), "-Y", filt, "-T", "fields", "-e", "udp.payload"],
            check=True, capture_output=True, text=True
        ).stdout
    except subprocess.CalledProcessError as e:
        detail = (e.stderr or "").strip() or str(e)
        raise SystemExit(f"tshark failed:\n{detail}")
    tmp = tempfile.NamedTemporaryFile(prefix="ts_cc_", suffix=".ts", delete=False)
    try:
        with tmp:
            for line in out.splitlines():
                h = line.strip().replace(":", "").replace(" ", "")
                if h:
                    tmp.write(bytes.fromhex(h))
    except Exception:
        os.unlink(tmp.name)
        raise
    return Path(tmp.name)


def find_sync(data: bytes) -> int:
    for start in range(min(TS_SIZE, len(data))):
        if all(start + k * TS_SIZE < len(data) and data[start + k * TS_SIZE] == SYNC for k in range(3)):
            return start
    raise SystemExit("no MPEG-TS sync bytes found")


def parse(data: bytes):
    stats = collections.defaultdict(PidStats)
    total = 0
    resyncs = 0
    off = find_sync(data)
    while off + TS_SIZE <= len(data):
        if data[off] != SYNC:
            nxt = data.find(bytes([SYNC]), off + 1)
            if nxt < 0:
                break
            off = nxt
            resyncs += 1
            continue
        p = data[off:off + TS_SIZE]
        total += 1
        tei = bool(p[1] & 0x80)
        pusi = bool(p[1] & 0x40)
        pid = ((p[1] & 0x1F) << 8) | p[2]
        afc = (p[3] >> 4) & 3
        cc = p[3] & 0x0F
        has_payload = bool(afc & 1)
        st = stats[pid]
        st.packets += 1
        st.tei += int(tei)
        st.pusi += int(pusi)

        if st.last_cc is not None and has_payload:
            expected = (st.last_cc + 1) & 0x0F
            if cc == st.last_cc:
                st.dup += 1
            elif cc != expected:
                gap = (cc - expected) & 0x0F
                st.disc += 1
                st.missing += gap
                st.max_gap = max(st.max_gap, gap)
        if has_payload:
            st.last_cc = cc
            st.payload += 1

        pos = 4
        if afc & 2:
            if pos >= len(p):
                off += TS_SIZE
                continue
            pos += 1 + p[pos]
        if not has_payload or pos >= len(p):
            off += TS_SIZE
            continue

        payload = p[pos:]
        st.pes_bytes += len(payload)
        if pusi and len(payload) >= 6 and payload[:3] == b"\x00\x00\x01":
            if st.pes_expected is not None and st.pes_bytes - len(payload) != st.pes_expected:
                st.pes_mismatch += 1
            pes_len = (payload[4] << 8) | payload[5]
            st.pes_expected = (6 + pes_len) if pes_len else None
            st.pes += 1
            # 当前 PUSI 包的 payload 也属于新 PES，不能清零丢掉
            st.pes_bytes = len(payload)
        off += TS_SIZE
    return stats, total, resyncs


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument("input", type=Path)
    ap.add_argument("--port", type=int)
    a = ap.parse_args()
    if not a.input.is_file():
        raise SystemExit(f"file not found: {a.input}")

    tmp = None
    try:
        src = pcap_to_ts(a.input, a.port) if a.input.suffix.lower() in (".pcap", ".pcapng") else a.input
        if src != a.input:
            tmp = src
        stats, total, resyncs = parse(src.read_bytes())
    finally:
        if tmp:
            tmp.unlink(missing_ok=True)

    print(f"TS packets read       : {total}")
    print(f"resync events         : {resyncs}")
    print(f"missing TS packets    : {sum(s.missing for s in stats.values())}")
    print(f"CC discontinuities    : {sum(s.disc for s in stats.values())}")
    print(f"duplicate TS packets  : {sum(s.dup for s in stats.values())}")
    print(f"TEI packets           : {sum(s.tei for s in stats.values())}")
    print(f"PES length mismatches : {sum(s.pes_mismatch for s in stats.values())}")
    print()
    print("PID       packets  payload  PUSI  missing   disc  dup  TEI   PES  PES-mismatch")
    print("---------------------------------------------------------------------------")
    for pid, s in sorted(stats.items(), key=lambda kv: kv[1].packets, reverse=True):
        if s.packets < 2 and pid not in (0x0000, 0x1000):
            continue
        print(
            f"0x{pid:04x} {s.packets:9d} {s.payload:8d} {s.pusi:5d} "
            f"{s.missing:8d} {s.disc:6d} {s.dup:4d} {s.tei:4d} {s.pes:5d} {s.pes_mismatch:12d}"
        )


if __name__ == "__main__":
    main()
