"""Classic-pcap helpers for the sequence layer: de-header for SAT-AV analysis.

The original pcaps are never rewritten.  A de-headed copy is produced so the
reused SAT-AV metrics keep seeing the exact MPEG-TS datagrams they expect.
"""
import struct
from pathlib import Path

import seqproto


def strip_header(src, dst, port=5000, header_bytes=seqproto.HEADER_BYTES):
    """Rewrite UDP datagrams on `port` without the seq header, fixing lengths."""
    src = Path(src); dst = Path(dst)
    with src.open('rb') as f:
        gh = f.read(24)
        if len(gh) != 24:
            raise ValueError('short pcap header: ' + str(src))
        magic = gh[:4]
        end = '<' if magic in (b'\xd4\xc3\xb2\xa1', b'\x4d\x3c\xb2\xa1') else '>'
        linktype = struct.unpack(end + 'I', gh[20:24])[0]
        out = [gh]
        while True:
            h = f.read(16)
            if not h:
                break
            if len(h) != 16:
                raise ValueError('truncated pcap record header')
            sec, usec, n, orig = struct.unpack(end + 'IIII', h)
            data = f.read(n)
            if len(data) != n:
                raise ValueError('truncated pcap record data')
            new = _strip_frame(data, linktype, port, header_bytes)
            if new is not None and len(new) < n:
                orig = max(0, orig - (n - len(new)))
                n = len(new)
                data = new
            out.append(struct.pack(end + 'IIII', sec, usec, n, orig))
            out.append(data)
    dst.write_bytes(b''.join(out))


def _strip_frame(data, linktype, port, header_bytes):
    off = 0
    if linktype == 1:                       # Ethernet
        if len(data) < 14:
            return None
        etype = struct.unpack('!H', data[12:14])[0]
        off = 14
        while etype in (0x8100, 0x88a8, 0x9100):
            if len(data) < off + 4:
                return None
            etype = struct.unpack('!H', data[off + 2:off + 4])[0]
            off += 4
        if etype == 0x86DD:
            return _strip_ipv6(data, off, port, header_bytes)
        if etype == 0x0800:
            return _strip_ipv4(data, off, port, header_bytes)
        return None
    if linktype == 113:                     # Linux cooked (SLL)
        if len(data) < 16:
            return None
        etype = struct.unpack('!H', data[14:16])[0]
        off = 16
        if etype == 0x86DD:
            return _strip_ipv6(data, off, port, header_bytes)
        if etype == 0x0800:
            return _strip_ipv4(data, off, port, header_bytes)
        return None
    if linktype == 276:                     # SLL2
        if len(data) < 20:
            return None
        etype = struct.unpack('!H', data[0:2])[0]
        off = 20
        if etype == 0x86DD:
            return _strip_ipv6(data, off, port, header_bytes)
        if etype == 0x0800:
            return _strip_ipv4(data, off, port, header_bytes)
        return None
    if linktype in (101, 228):              # raw IP
        if not data:
            return None
        if data[0] >> 4 == 6:
            return _strip_ipv6(data, 0, port, header_bytes)
        return _strip_ipv4(data, 0, port, header_bytes)
    return None


def _strip_ipv4(data, off, port, header_bytes):
    if len(data) < off + 20 or data[off] >> 4 != 4:
        return None
    if data[off + 9] != 17:
        return None
    ihl = (data[off] & 0x0F) * 4
    return _strip_udp(data, off, off + ihl, port, header_bytes, ipv6=False)


def _strip_ipv6(data, off, port, header_bytes):
    if len(data) < off + 40 or data[off] >> 4 != 6:
        return None
    nxt = data[off + 6]
    cur = off + 40
    for _ in range(6):
        if nxt == 17:
            break
        if nxt not in (0, 43, 44, 60) or len(data) < cur + 2:
            return None
        hdr = 8 if nxt == 44 else (data[cur + 1] + 1) * 8
        nxt = data[cur]
        cur += hdr
    if nxt != 17:
        return None
    return _strip_udp(data, off, cur, port, header_bytes, ipv6=True)


def _strip_udp(data, ip_off, udp_off, port, header_bytes, ipv6):
    if len(data) < udp_off + 8:
        return None
    sport, dport, ulen, _ = struct.unpack('!HHHH', data[udp_off:udp_off + 8])
    if port and dport != port and sport != port:
        return None
    payload = data[udp_off + 8:]
    if len(payload) <= header_bytes:
        return None
    head = payload[:header_bytes]
    if head[0] != seqproto.VERSION or head[11] != 0:
        return None
    length = struct.unpack('!H', head[8:10])[0]
    if length != len(payload) - header_bytes:
        return None
    out = bytearray(data)
    out[udp_off + 4:udp_off + 6] = struct.pack('!H', 8 + length)
    if ipv6:
        old = struct.unpack('!H', out[ip_off + 4:ip_off + 6])[0]
        out[ip_off + 4:ip_off + 6] = struct.pack('!H', max(0, old - header_bytes))
    else:
        old = struct.unpack('!H', out[ip_off + 2:ip_off + 4])[0]
        out[ip_off + 2:ip_off + 4] = struct.pack('!H', max(0, old - header_bytes))
    del out[udp_off + 8:udp_off + 8 + header_bytes]
    return bytes(out)
