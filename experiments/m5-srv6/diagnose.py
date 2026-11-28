#!/usr/bin/env python3
"""P1.1 fixed-path diagnostic: where does media packet order change?

Builds the v4 topology, keeps the media bootstrap policy on r1 (no hotspot,
no switching), runs the same FFmpeg→UDP media sender for a short fixed
duration and captures full packets on every veth egress point.  Reports, per
observation point, the first inversion relative to the sender order, plus
CPU/softirq and qdisc counters sampled over the run.

Read-only w.r.t. link parameters: no tc/ethtool value is changed here.
"""
import argparse, collections, hashlib, json, os, signal, subprocess, sys, time
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parent))
sys.path.insert(0, str(Path(__file__).resolve().parents[2] / 'controller'))
from media import MediaLab, generate_source, sender_args, MEDIA_DEST
from evidence import packets
from lab import EDGES


def proc_stat():
    with open('/proc/stat') as f:
        line = f.readline().split()
    keys = ['user', 'nice', 'system', 'idle', 'iowait', 'irq', 'softirq', 'steal']
    return {k: int(v) for k, v in zip(keys, line[1:9])}


def softirqs():
    out = {}
    with open('/proc/softirqs') as f:
        next(f)
        for line in f:
            parts = line.split(':')
            if len(parts) != 2:
                continue
            name = parts[0].strip()
            if name in ('NET_RX', 'NET_TX', 'TASKLET', 'SCHED'):
                out[name] = sum(int(x) for x in parts[1].split())
    return out


def delta(a, b):
    return {k: b.get(k, 0) - a.get(k, 0) for k in a}


class DiagLab(MediaLab):
    def capture_all(self, out):
        self.caps = []
        for i, (a, b) in enumerate(EDGES, 1):
            for node, peer in ((a, b), (b, a)):
                name = f'hop_{node}_to_{peer}.pcap'
                p = self.spawn(['tcpdump', '-n', '-U', '-s', '0', '-i', self.interfaces[node, peer],
                                '-w', str(out / name), 'ip6'], node, 'cap_' + node + '_' + peer)
                self.caps.append((node, peer, out / name, p))
        time.sleep(0.6)


def order_of(path):
    """Return list of (payload_sha1, pcap_time) for media packets."""
    return [(hashlib.sha256(p['payload']).digest(), p['timestamp']) for p in packets(path)]


def analyze(caps, reference, out):
    ref = [h for h, _ in reference]
    indices = collections.defaultdict(list)
    for i, h in enumerate(ref):
        indices[h].append(i)
    report = []
    for node, peer, path, proc in caps:
        rows = order_of(path)
        idx = {digest: collections.deque(items) for digest, items in indices.items()}
        seqs = [idx[h].popleft() if idx.get(h) else None for h, _ in rows]
        missing = sum(1 for s in seqs if s is None)
        inversions = []
        max_back = 0
        highest = -1
        for pos, s in enumerate(seqs):
            if s is None:
                continue
            if s < highest:
                back = highest - s
                max_back = max(max_back, back)
                inversions.append(dict(rx_index=pos, seq=s, highest_before=highest, back=back, t=rows[pos][1]))
            highest = max(highest, s)
        raw_counts = collections.Counter(h for h, _ in rows)
        expected = collections.Counter(ref)
        report.append(dict(node=node, peer=peer, packets=len(rows), unmatched=missing,
                           missing_from_reference=sum((expected-raw_counts).values()),
                           inversions=len(inversions), max_backpackets=max_back,
                           first_inversions=inversions[:5]))
    return report


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument('--out', required=True)
    ap.add_argument('--duration', type=float, default=10)
    ap.add_argument('--prefix', default='s6diag')
    a = ap.parse_args()
    out = Path(a.out).resolve()
    out.mkdir(parents=True, exist_ok=True)
    source = Path(__file__).resolve().parents[2] / 'assets/test_fixed_30s.mp4'
    generate_source(source, 30)
    lab = DiagLab(out, a.prefix, source)
    stat0 = proc_stat(); soft0 = softirqs()
    try:
        lab.build()
        lab.capture_all(out)
        # simple UDP sink, no ffmpeg: this diagnostic measures wire order only
        sink = ('import socket,json,time,sys\n'
                f'OUT={str(out / "diag_sink.jsonl")!r}\n'
                's=socket.socket(socket.AF_INET6,socket.SOCK_DGRAM);s.setsockopt(socket.SOL_SOCKET,socket.SO_RCVBUF,8388608)\n'
                's.settimeout(.2);s.bind(("::",5000));print("READY",flush=True)\n'
                'f=open(OUT,"w");n=0\n'
                'while True:\n'
                '    try:d= s.recvfrom(65535)[0]\n'
                '    except socket.timeout:continue\n'
                '    if d==b"STOP":break\n'
                '    f.write(json.dumps({"t":time.monotonic(),"len":len(d)})+"\\n");n+=1\n'
                'f.write(json.dumps({"total":n})+"\\n");f.close()\n')
        (out / 'sink.py').write_text(sink)
        p = lab.spawn([sys.executable, str(out / 'sink.py')], 'dst', 'diag_sink')
        deadline = time.monotonic() + 6
        while time.monotonic() < deadline and 'READY' not in (out / 'diag_sink.log').read_text():
            time.sleep(0.05)
        if 'READY' not in (out / 'diag_sink.log').read_text():
            raise RuntimeError('Diagnostic sink failed to start')
        forwarder = lab.spawn([sys.executable, Path(__file__).with_name('seq_send.py'),
                               '--dest', MEDIA_DEST, '--port', 5100,
                               '--out', out / 'diag_seq_send.json'],
                              'src', 'diag_seq')
        deadline = time.monotonic() + 5
        while time.monotonic() < deadline and 'READY' not in (out / 'diag_seq.log').read_text():
            if forwarder.poll() is not None:
                raise RuntimeError('Diagnostic sequence forwarder exited')
            time.sleep(.05)
        if 'READY' not in (out / 'diag_seq.log').read_text():
            raise RuntimeError('Diagnostic sequence forwarder failed to start')
        args = sender_args(source, out, a.duration)
        t0 = time.monotonic()
        proc = subprocess.Popen(['ip', 'netns', 'exec', lab.ns('src')] + args,
                                cwd=str(out), stdout=open(out / 'diag_sender.log', 'w'), stderr=subprocess.STDOUT)
        if proc.wait(timeout=a.duration + 10):
            raise RuntimeError('Diagnostic FFmpeg sender failed')
        time.sleep(0.5)
        stat1 = proc_stat(); soft1 = softirqs()
        lab.dump('diag')
        (out / 'diag_cpu.json').write_text(json.dumps(dict(
            wall_s=time.monotonic() - t0, cpu=delta(stat0, stat1), softirq=delta(soft0, soft1)), indent=2))
        # stop captures
        for *_x, pr in lab.caps:
            if pr.poll() is None:
                os.killpg(pr.pid, signal.SIGTERM)
        for *_x, pr in lab.caps:
            try:
                pr.wait(timeout=3)
            except subprocess.TimeoutExpired:
                os.killpg(pr.pid, signal.SIGKILL); pr.wait()
        report = analyze(lab.caps, order_of(out / 'hop_src_to_r0.pcap'), out)
        (out / 'diag_order.json').write_text(json.dumps(report, indent=2))
        ok = sum(r['packets'] for r in report)
        nodes = ('src', 'r0', 'r1', 'r4', 'dst')
        expected = {edge for a, b in zip(nodes, nodes[1:]) for edge in ((a,b),(b,a))}
        covered = {(r['node'],r['peer']) for r in report if r['packets']>0}
        incomplete = [(r['node'],r['peer']) for r in report
                      if (r['node'],r['peer']) in expected and
                      (r['unmatched'] or r['missing_from_reference'])]
        verdict = dict(duration=a.duration, captured=ok, reference_packets=len(order_of(out / 'hop_src_to_r0.pcap')),
                       active_path=nodes, expected_points=len(expected), covered_active_points=len(expected&covered),
                       missing_active_points=sorted(expected-covered), incomplete_active_points=incomplete,
                       capture_coverage_ok=expected<=covered and not incomplete,
                       hopping=[r for r in report if r['inversions']])
        (out / 'diag_verdict.json').write_text(json.dumps(verdict, indent=2))
        print(json.dumps(verdict, indent=2))
    finally:
        try:
            lab.cleanup()
        except Exception as e:
            print('cleanup warning:', e, file=sys.stderr)


if __name__ == '__main__':
    main()
