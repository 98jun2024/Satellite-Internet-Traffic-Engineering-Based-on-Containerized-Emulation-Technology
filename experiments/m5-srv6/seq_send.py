#!/usr/bin/env python3
"""Media sequence sender: FFmpeg UDP sink -> 12-byte header -> SRv6 wire.

FFmpeg keeps writing MPEG-TS datagrams (pkt_size=1316) to a loopback UDP
socket inside the src namespace.  This process assigns a real per-datagram
sequence number, sends them to the SRv6 destination, and records its own
send counts/errors.  The reference recording remains FFmpeg's tee output,
i.e. the same encoded bytes without the header.
"""
import argparse, collections, json, signal, socket, sys, time
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parent))
import seqproto

running = True


def stop(*_):
    global running
    running = False


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument('--listen', default='::1')
    ap.add_argument('--port', type=int, default=5100)
    ap.add_argument('--dest', required=True, help='media destination IPv6, e.g. fdff:2::fc')
    ap.add_argument('--dest-port', type=int, default=5000)
    ap.add_argument('--session', type=int, default=None)
    ap.add_argument('--out', required=True)
    a = ap.parse_args()
    signal.signal(signal.SIGTERM, stop)
    signal.signal(signal.SIGINT, stop)

    session = a.session if a.session is not None else seqproto.new_session()
    src = socket.socket(socket.AF_INET6, socket.SOCK_DGRAM)
    src.setsockopt(socket.SOL_SOCKET, socket.SO_RCVBUF, 8 * 1024 * 1024)
    src.settimeout(.2)
    src.bind((a.listen, a.port))
    out = socket.socket(socket.AF_INET6, socket.SOCK_DGRAM)
    out.setsockopt(socket.SOL_SOCKET, socket.SO_SNDBUF, 4 * 1024 * 1024)

    stats = dict(protocol='seq', session=session, sent=0, send_errors=0, error_types={},
                 bytes_payload=0, bytes_wire=0, header_bytes=seqproto.HEADER_BYTES,
                 first_send=None, last_send=None, max_send_gap_s=0.0, buckets={})
    seq = 0
    first = True
    print('READY', flush=True)
    try:
        while running:
            try:
                data, _ = src.recvfrom(65535)
            except socket.timeout:
                continue
            if len(data) > 65535 - seqproto.HEADER_BYTES:
                stats['send_errors'] += 1
                stats['error_types']['oversize'] = stats['error_types'].get('oversize', 0) + 1
                continue
            wire = seqproto.pack(session, seq, data)
            now = time.monotonic()
            try:
                out.sendto(wire, (a.dest, a.dest_port))
            except OSError as e:
                stats['send_errors'] += 1
                key = str(e.errno)
                stats['error_types'][key] = stats['error_types'].get(key, 0) + 1
                continue
            if first:
                stats['first_send'] = now; first = False
            elif now - stats['last_send'] > stats['max_send_gap_s']:
                stats['max_send_gap_s'] = now - stats['last_send']
            stats['last_send'] = now
            stats['sent'] += 1
            stats['bytes_payload'] += len(data)
            stats['bytes_wire'] += len(wire)
            bucket = stats['buckets'].setdefault(str(int(now)), dict(sent=0, bytes=0, errors=0))
            bucket['sent'] += 1; bucket['bytes'] += len(wire)
            seq = (seq + 1) % seqproto.SEQ_MOD
        # Drain datagrams FFmpeg already queued before it exited.
        deadline = time.monotonic() + 0.4
        while time.monotonic() < deadline:
            try:
                data, _ = src.recvfrom(65535)
            except socket.timeout:
                break
            wire = seqproto.pack(session, seq, data)
            now = time.monotonic()
            try:
                out.sendto(wire, (a.dest, a.dest_port))
            except OSError as e:
                stats['send_errors'] += 1
                key = str(e.errno)
                stats['error_types'][key] = stats['error_types'].get(key, 0) + 1
                continue
            stats['sent'] += 1; stats['bytes_payload'] += len(data); stats['bytes_wire'] += len(wire)
            stats['last_send'] = now
            seq = (seq + 1) % seqproto.SEQ_MOD
    finally:
        src.close(); out.close()
        stats['duration_s'] = (stats['last_send'] - stats['first_send']) if stats['first_send'] else 0
        stats['pps'] = stats['sent'] / stats['duration_s'] if stats['duration_s'] else 0
        stats['overhead_bytes'] = stats['sent'] * seqproto.HEADER_BYTES
        Path(a.out).write_text(json.dumps(stats, indent=2))


if __name__ == '__main__':
    main()
