#!/usr/bin/env python3
"""UDP collector -> optional bounded reordering -> FFmpeg stdin (EOF drain).

Two views are always kept apart:
  * socket_received.ts / seq_arrivals.jsonl  = raw arrival order, header stripped
  * reordered.ts                             = what is actually fed to FFmpeg
The original pcaps keep the header, so the wire truth stays untouched.
"""
import argparse, json, queue, signal, socket, subprocess, sys, threading, time
from pathlib import Path

running = True


def stop(*_):
    global running
    running = False


def main():
    global running
    ap = argparse.ArgumentParser()
    ap.add_argument('--out', required=True)
    ap.add_argument('--address', default='::')
    ap.add_argument('--port', type=int, default=5000)
    ap.add_argument('--protocol', choices=['seq', 'none'], default='none')
    ap.add_argument('--window-ms', type=float, default=60.0)
    ap.add_argument('--max-buffer', type=int, default=1024)
    ap.add_argument('--arrival-log', action='store_true', default=True)
    a = ap.parse_args()
    out = Path(a.out).resolve()
    sys.path.insert(0, str(Path(__file__).resolve().parent))
    from media import receiver_args
    import seqproto
    from reorder import ReorderBuffer

    signal.signal(signal.SIGTERM, stop)
    signal.signal(signal.SIGINT, stop)
    stats = dict(packets=0, bytes=0, queue_dropped=0, pipe_error=None, stop_requested=False,
                 ffmpeg_forced=False, protocol=a.protocol, header_invalid=0, packets_delivered=0,
                 session_changes=0, session=None)
    sock = socket.socket(socket.AF_INET6, socket.SOCK_DGRAM)
    sock.setsockopt(socket.SOL_SOCKET, socket.SO_RCVBUF, 8388608)
    sock.settimeout(.005)
    sock.bind((a.address, a.port))
    stats['socket_receive_buffer'] = sock.getsockopt(socket.SOL_SOCKET, socket.SO_RCVBUF)

    log = (out / 'media_decoder.log').open('wb')
    ff = subprocess.Popen(receiver_args(out), cwd=out, stdin=subprocess.PIPE,
                          stdout=log, stderr=subprocess.STDOUT)
    chunks = queue.Queue(maxsize=4096)

    def writer():
        try:
            while True:
                data = chunks.get()
                if data is None:
                    break
                ff.stdin.write(data)
        except (OSError, BrokenPipeError) as e:
            stats['pipe_error'] = repr(e)
        finally:
            try:
                ff.stdin.close()
            except OSError:
                pass

    thread = threading.Thread(target=writer, daemon=True)
    thread.start()
    rb = ReorderBuffer(window_ms=a.window_ms, max_packets=a.max_buffer) if a.protocol == 'seq' else None

    def emit(delivery):
        reordered.write(delivery['payload'])
        stats['packets_delivered'] += 1
        try:
            chunks.put_nowait(delivery['payload'])
        except queue.Full:
            stats['queue_dropped'] += 1

    print('READY', flush=True)
    t0 = None
    try:
        with (out / 'socket_received.ts').open('wb') as raw, \
                (out / 'reordered.ts').open('wb') as reordered, \
                (out / 'seq_arrivals.jsonl').open('w') as arrivals:
            def handle(data, now):
                nonlocal t0
                if rb is None:
                    raw.write(data); stats['packets'] += 1; stats['bytes'] += len(data)
                    emit(dict(seq=None, payload=data, waited_ms=0.0, arrival_index=stats['packets'],
                              delivered_index=stats['packets_delivered']))
                    return
                parsed = seqproto.parse(data)
                if parsed is None:
                    stats['header_invalid'] += 1
                    return
                if t0 is None:
                    t0 = now
                if parsed['session'] != rb.session:
                    if rb.session is not None:
                        for d in rb.flush(now):
                            emit(d)
                        rb.reset('session_change')
                        stats['session_changes'] += 1
                    rb.session = parsed['session']
                    stats['session'] = parsed['session']
                payload = parsed['payload']
                raw.write(payload)
                stats['packets'] += 1; stats['bytes'] += len(payload)
                arrivals.write(json.dumps(dict(pos=stats['packets'], seq=parsed['seq'],
                                               t=round(now - t0, 6), len=len(payload),
                                               session=parsed['session']) ) + '\n')
                for d in rb.push(parsed['seq'], payload, now):
                    emit(d)
                for d in rb.poll(now):
                    emit(d)

            while running:
                if rb is not None:
                    remaining = rb.gap_deadline
                    timeout = .005 if remaining is None else max(.000001, min(.005, remaining - time.monotonic()))
                    sock.settimeout(timeout)
                try:
                    data, _ = sock.recvfrom(65535)
                except socket.timeout:
                    if rb is not None:
                        for d in rb.poll(time.monotonic()):
                            emit(d)
                    continue
                now = time.monotonic()
                stats['last_packet_monotonic'] = now
                handle(data, now)
            # Stop requested: drain what is already queued, then release the tail.
            stats['stop_requested'] = True
            idle_deadline = time.monotonic() + 0.5
            hard_deadline = time.monotonic() + 2.0
            while time.monotonic() < hard_deadline:
                try:
                    data, _ = sock.recvfrom(65535)
                except socket.timeout:
                    if time.monotonic() >= idle_deadline:
                        break
                    continue
                idle_deadline = time.monotonic() + 0.5
                handle(data, time.monotonic())
            if rb is not None:
                now = time.monotonic()
                for d in rb.flush(now):
                    emit(d)
                stats['reorder'] = rb.summary(dict(header_invalid=stats['header_invalid'],
                                                   session=rb.session,
                                                   session_changes=stats['session_changes']))
                (out / 'reorder_events.jsonl').write_text(
                    '\n'.join(json.dumps(g) for g in rb.gaps) + ('\n' if rb.gaps else ''))
    finally:
        sock.close()
        deadline = time.monotonic() + 15
        while thread.is_alive():
            try:
                chunks.put(None, timeout=.2); break
            except queue.Full:
                if time.monotonic() > deadline:
                    break
        thread.join(timeout=15)
        if thread.is_alive():
            stats['pipe_error'] = stats['pipe_error'] or 'writer_drain_timeout'
        try:
            ff.wait(timeout=15)
        except subprocess.TimeoutExpired:
            stats['ffmpeg_forced'] = True
            ff.kill(); ff.wait(timeout=5)
        stats['ffmpeg_returncode'] = ff.returncode
        stats['writer_alive'] = thread.is_alive()
        log.close()
        stats['passed'] = (ff.returncode == 0 and not stats['ffmpeg_forced']
                           and not stats['pipe_error'] and not stats['queue_dropped']
                           and not thread.is_alive())
        if rb is not None:
            stats.setdefault('reorder', rb.summary(dict(header_invalid=stats['header_invalid'],
                                                       session=rb.session)))
        (out / 'receiver_status.json').write_text(json.dumps(stats, indent=2))
    if not stats['passed']:
        raise SystemExit(1)


if __name__ == '__main__':
    main()
