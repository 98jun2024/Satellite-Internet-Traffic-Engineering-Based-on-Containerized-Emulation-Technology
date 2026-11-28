#!/usr/bin/env python3
"""Extract UDP payloads from a classic pcap file into a raw MPEG-TS stream.

Usage:
  python3 scripts/pcap2ts.py rx.pcap 5000 > rx.ts
  python3 scripts/ts_cc_report.py rx.ts

This intentionally avoids tshark.  It supports classic pcap with Ethernet,
Linux cooked (SLL), or raw-IP link types, and IPv4/IPv6 UDP.
"""

import struct
import sys


def extract_payload(pkt, linktype, port):
    off = 0
    if linktype == 1:  # Ethernet
        if len(pkt) < 14:
            return None
        etype = struct.unpack("!H", pkt[12:14])[0]
        off = 14
        while etype in (0x8100, 0x88A8, 0x9100):
            if len(pkt) < off + 4:
                return None
            etype = struct.unpack("!H", pkt[off + 2:off + 4])[0]
            off += 4
        if etype == 0x0800:
            return extract_ipv4(pkt, off, port)
        if etype == 0x86DD:
            return extract_ipv6(pkt, off, port)
        return None

    if linktype == 113:  # Linux cooked capture (SLL)
        if len(pkt) < 16:
            return None
        etype = struct.unpack("!H", pkt[14:16])[0]
        off = 16
        if etype == 0x0800:
            return extract_ipv4(pkt, off, port)
        if etype == 0x86DD:
            return extract_ipv6(pkt, off, port)
        return None

    if linktype in (101, 228):  # raw IP / raw IPv4
        if not pkt:
            return None
        version = pkt[0] >> 4
        if version == 4:
            return extract_ipv4(pkt, 0, port)
        if version == 6:
            return extract_ipv6(pkt, 0, port)
    return None


def extract_ipv4(pkt, off, port):
    if len(pkt) < off + 20 or (pkt[off] >> 4) != 4:
        return None
    ihl = (pkt[off] & 0x0F) * 4
    if ihl < 20 or len(pkt) < off + ihl + 8:
        return None
    if pkt[off + 9] != 17:  # UDP
        return None
    return extract_udp(pkt, off + ihl, port)


def extract_ipv6(pkt, off, port):
    if len(pkt) < off + 40 or (pkt[off] >> 4) != 6:
        return None
    if pkt[off + 6] != 17:  # no extension-header walking
        return None
    return extract_udp(pkt, off + 40, port)


def extract_udp(pkt, off, port):
    if len(pkt) < off + 8:
        return None
    sport, dport, ulen, _ = struct.unpack("!HHHH", pkt[off:off + 8])
    if port and sport != port and dport != port:
        return None
    if ulen < 8:
        return None
    end = min(len(pkt), off + ulen)
    return pkt[off + 8:end]


def read_pcap(path, port):
    data = open(path, "rb").read()
    if len(data) < 24:
        raise SystemExit("pcap is shorter than the global header")
    magic = data[:4]
    if magic == b"\xd4\xc3\xb2\xa1":
        endian, nano = "<", False
    elif magic == b"\xa1\xb2\xc3\xd4":
        endian, nano = ">", False
    elif magic == b"\x4d\x3c\xb2\xa1":
        endian, nano = "<", True
    elif magic == b"\xa1\xb2\x3c\x4d":
        endian, nano = ">", True
    elif magic == b"\x0a\x0d\x0d\x0a":
        raise SystemExit(
            "this is pcapng, not classic pcap; capture with "
            "tcpdump -w rx.pcap (not .pcapng)"
        )
    else:
        raise SystemExit("not a classic pcap file")

    linktype = struct.unpack(endian + "I", data[20:24])[0]
    off = 24
    out = bytearray()
    packets = 0
    bytes_out = 0
    while off + 16 <= len(data):
        _, _, incl_len, _ = struct.unpack(endian + "IIII", data[off:off + 16])
        off += 16
        pkt = data[off:off + incl_len]
        off += incl_len
        if len(pkt) < incl_len:
            break
        payload = extract_payload(pkt, linktype, port)
        if payload:
            out += payload
            packets += 1
            bytes_out += len(payload)
    return bytes(out), packets, bytes_out, linktype


def main():
    if len(sys.argv) < 2:
        raise SystemExit("usage: pcap2ts.py capture.pcap [udp_port] > out.ts")
    path = sys.argv[1]
    port = int(sys.argv[2]) if len(sys.argv) > 2 else 5000
    payload, packets, nbytes, linktype = read_pcap(path, port)
    if not payload:
        raise SystemExit(
            f"no UDP payload on port {port} (linktype={linktype})"
        )
    sys.stdout.buffer.write(payload)
    print(
        f"pcap2ts: linktype={linktype} udp_packets={packets} "
        f"payload_bytes={nbytes}",
        file=sys.stderr,
    )


if __name__ == "__main__":
    main()
