#!/usr/bin/env python3
"""P1.5 offline replay: drive the live ReorderBuffer with recorded arrival order.

If a recording has no seq header (v4 runs), sequence indices are reconstructed
from the send-side reference by payload matching.  That is a diagnostic
reference only: it proves the state machine repairs the observed disorder, it
is NOT a claim of live reception recovery.
"""
import argparse, collections, hashlib, json, sys
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parent))
sys.path.insert(0, str(Path(__file__).resolve().parents[2] / 'controller'))
import seqproto
from reorder import ReorderBuffer
from evidence import packets


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument('--run', required=True)
    ap.add_argument('--out', required=True)
    ap.add_argument('--window-ms', type=float, default=20.0)
    a = ap.parse_args()
    src = Path(a.run); out = Path(a.out); out.mkdir(parents=True, exist_ok=True)
    records = list(packets(src / 'media_rx.pcap'))
    if not records:
        raise SystemExit('No media datagrams in receiver capture')
    rx_payloads = [p['payload'] for p in records]
    times = [p['timestamp'] for p in records]
    parsed = [seqproto.parse(x) for x in rx_payloads]
    wire_seq = all(p is not None for p in parsed)
    if wire_seq:
        seqs = [p['seq'] for p in parsed]; payloads = [p['payload'] for p in parsed]
        source = 'wire header'
    else:
        tx = [p['payload'] for p in packets(src / 'media_tx.pcap')]
        idx = collections.defaultdict(collections.deque)
        for i, x in enumerate(tx):
            idx[x].append(i)
        seqs = [idx[x].popleft() if idx.get(x) else None for x in rx_payloads]
        payloads = rx_payloads
        source = 'reconstructed from media_tx reference (diagnostic only)'
        if any(s is None for s in seqs):
            raise SystemExit('cannot map every rx payload back to the send side')
    rb = ReorderBuffer(window_ms=a.window_ms, max_packets=1024, clock=lambda: 0.0)
    t0 = times[0]
    written = 0
    with (out / 'reordered.ts').open('wb') as f:
        for seq, payload, t in zip(seqs, payloads, times):
            now = t - t0
            for d in rb.push(seq, payload, now):
                f.write(d['payload']); written += 1
            for d in rb.poll(now):
                f.write(d['payload']); written += 1
        for d in rb.flush(times[-1] - t0):
            f.write(d['payload']); written += 1
    summary = rb.summary(dict(seq_source=source, packets_in=len(seqs), packets_out=written))
    out.joinpath('replay_stats.json').write_text(json.dumps(summary, indent=2))
    ref = src / 'ref.ts'
    same = ref.exists() and hashlib.sha256(ref.read_bytes()).hexdigest() == hashlib.sha256((out / 'reordered.ts').read_bytes()).hexdigest()
    summary['reordered_matches_reference'] = same
    out.joinpath('replay_stats.json').write_text(json.dumps(summary, indent=2))
    print(json.dumps(dict(seq_source=source, packets_in=len(seqs), packets_out=written,
                          gap_events=summary['gap_events'], gap_resolved=summary['gap_resolved'],
                          missing_declared=summary['missing_declared'], held_packets=summary['held_packets'],
                          wait_ms_max=summary['wait_ms_max'], matches_reference=same), indent=2))


if __name__ == '__main__':
    main()
