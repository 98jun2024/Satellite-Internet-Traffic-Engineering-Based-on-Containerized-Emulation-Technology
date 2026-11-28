#!/usr/bin/env python3
"""P1 offline unit tests: header protocol + bounded gap-wait reordering."""
import sys, unittest, struct
from pathlib import Path
ROOT = Path(__file__).resolve().parents[1]
sys.path.insert(0, str(ROOT / 'experiments/m5-srv6'))
import seqproto
from reorder import ReorderBuffer


class SeqProtoTests(unittest.TestCase):
    def test_pack_parse_roundtrip(self):
        payload = bytes(range(188))
        data = seqproto.pack(7, 1234, payload)
        self.assertEqual(len(data), 12 + len(payload))
        got = seqproto.parse(data)
        self.assertEqual(got['session'], 7)
        self.assertEqual(got['seq'], 1234)
        self.assertEqual(got['payload'], payload)
        self.assertEqual(got['length'], len(payload))

    def test_parse_rejects_bad_version_length_and_truncation(self):
        good = seqproto.pack(1, 1, b'x' * 188)
        self.assertIsNone(seqproto.parse(good[:-1]))
        self.assertIsNone(seqproto.parse(good[:11]))
        bad_len = bytearray(good); bad_len[8:10] = (999).to_bytes(2, 'big')
        self.assertIsNone(seqproto.parse(bytes(bad_len)))
        bad_ver = bytearray(good); bad_ver[0] = 2
        self.assertIsNone(seqproto.parse(bytes(bad_ver)))

    def test_wrap_helpers(self):
        self.assertTrue(seqproto.is_ahead(0, 0xFFFFFFFF))
        self.assertFalse(seqproto.is_ahead(0xFFFFFFFF, 0))
        self.assertEqual(seqproto.ahead(0, 0xFFFFFFFF), 1)


class ReorderTests(unittest.TestCase):
    def make(self, **kw):
        return ReorderBuffer(clock=lambda: 0.0, **kw)

    def test_in_order_passthrough(self):
        rb = ReorderBuffer(window_ms=20)
        t = 0.0
        delivered = []
        for s in range(20):
            t += 0.01
            delivered += rb.push(s, b'p%d' % s, t)
        self.assertEqual([d['seq'] for d in delivered], list(range(20)))
        self.assertEqual(rb.stats['duplicates'], 0)
        self.assertEqual(rb.stats['missing_declared'], 0)
        self.assertEqual(rb.stats['held_packets'], 0)
        self.assertEqual(rb.stats['gap_events'], 0)

    def test_swap_is_repaired(self):
        rb = ReorderBuffer(window_ms=20)
        out = []
        out += rb.push(0, b'p0', 0.001)
        out += rb.push(2, b'p2', 0.002)   # gap: 1 missing, 2 held
        self.assertEqual([d['seq'] for d in out], [0])
        out += rb.push(1, b'p1', 0.004)   # fills gap, releases 1 then 2
        self.assertEqual([d['seq'] for d in out], [0, 1, 2])
        self.assertLess(out[1]['waited_ms'], 1e-6)
        self.assertGreater(out[2]['waited_ms'], 1.0)
        self.assertEqual(rb.stats['missing_declared'], 0)
        self.assertEqual(rb.stats['gap_events'], 1)
        self.assertEqual(rb.stats['gap_resolved'], 1)

    def test_first_observed_packet_defines_start(self):
        rb = ReorderBuffer(window_ms=20)
        out = rb.push(1, b'p1', 0.0)      # 0 never seen; cannot wait forever
        self.assertEqual([d['seq'] for d in out], [1])

    def test_gap_timeout_declares_missing(self):
        rb = ReorderBuffer(window_ms=20)
        out = []
        out += rb.push(0, b'p0', 0.0)
        out += rb.push(2, b'p2', 0.001)
        out += rb.push(3, b'p3', 0.002)
        self.assertEqual([d['seq'] for d in out], [0])
        out = rb.poll(0.025)              # window expired
        self.assertEqual([d['seq'] for d in out], [2, 3])
        self.assertEqual(rb.stats['missing_declared'], 1)
        self.assertEqual(rb.stats['missing_unrecovered'], 1)

    def test_late_packet_after_timeout_is_counted_not_delivered(self):
        rb = ReorderBuffer(window_ms=20)
        rb.push(0, b'p0', 0.0)
        rb.push(2, b'p2', 0.001)
        rb.poll(0.03)
        out = rb.push(1, b'p1', 0.04)
        self.assertEqual(out, [])
        self.assertEqual(rb.stats['late_dropped'], 1)
        self.assertEqual(rb.stats['late_arrived_after_skip'], 1)
        self.assertEqual(rb.stats['missing_unrecovered'], 1)

    def test_late_packet_expires_gap_even_without_poll(self):
        rb = self.make(window_ms=20)
        rb.push(0, b'a', 0)
        rb.push(2, b'c', .001)
        out = rb.push(1, b'b', .050)
        self.assertEqual([p['seq'] for p in out], [2])
        self.assertEqual(rb.stats['missing_unrecovered'], 1)
        self.assertEqual(rb.stats['late_dropped'], 1)

    def test_capacity_does_not_grow_by_one(self):
        for incoming in (2, 4):
            rb = self.make(max_packets=1)
            rb.push(0, b'a', 0)
            rb.push(3, b'd', .001)
            out = rb.push(incoming, b'x', .002)
            self.assertEqual([p['seq'] for p in out], sorted((3, incoming)))
            self.assertEqual(rb.summary()['buffer_peak'], 1)

    def test_multiple_gaps_do_not_extend_existing_deadline(self):
        rb = self.make(window_ms=20)
        rb.push(0, b'a', 0)
        rb.push(2, b'c', .001)
        rb.push(4, b'e', .002)
        self.assertEqual([p['seq'] for p in rb.poll(.023)], [2, 4])
        self.assertEqual(rb.stats['missing_unrecovered'], 2)

    def test_duplicate_and_replay(self):
        rb = ReorderBuffer(window_ms=20)
        rb.push(0, b'p0', 0.0)
        out = rb.push(0, b'p0', 0.001)
        self.assertEqual(out, [])
        self.assertEqual(rb.stats['duplicates'], 1)

    def test_capacity_forces_progress(self):
        rb = ReorderBuffer(window_ms=20, max_packets=4)
        out = []
        out += rb.push(0, b'p0', 0.0)
        for s in range(2, 8):
            out += rb.push(s, b'p%d' % s, 0.001 * s)
        self.assertGreaterEqual(rb.stats['forced_skip'], 1)
        self.assertLessEqual(max(d['seq'] for d in out), 7)
        seqs = [d['seq'] for d in out]
        self.assertEqual(seqs, sorted(seqs))

    def test_sequence_wrap(self):
        rb = ReorderBuffer(window_ms=20)
        base = seqproto.SEQ_MOD - 3
        out = []
        for i, s in enumerate([base, base + 1, base + 2, 0, 1]):
            out += rb.push(s % seqproto.SEQ_MOD, b'p', 0.001 * i)
        self.assertEqual([d['seq'] for d in out], [base, base + 1, base + 2, 0, 1])

    def test_flush_tail(self):
        rb = ReorderBuffer(window_ms=20)
        rb.push(0, b'p0', 0.0)
        rb.push(2, b'p2', 0.001)
        rb.push(3, b'p3', 0.002)
        out = rb.flush(0.05)
        self.assertEqual([d['seq'] for d in out], [2, 3])
        self.assertEqual(rb.stats['tail_missing_declared'], 1)
        self.assertEqual(rb.stats['tail_buffered_delivered'], 2)

    def test_summary_percentiles(self):
        rb = ReorderBuffer(window_ms=20)
        rb.push(1, b'p1', 0.0)
        for s in [0, 2, 3, 4]:
            rb.push(s, b'p%d' % s, 0.001)
        rb.poll(0.03)
        s = rb.summary()
        self.assertIn('wait_ms_p95', s)
        self.assertGreaterEqual(s['wait_ms_max'], 0)
        self.assertEqual(s['header_bytes'], 12)


class PcapStripTests(unittest.TestCase):
    def build_pcap(self, tmp):
        payload = seqproto.pack(3, 9, bytes(range(188)))
        eth = b'\x00\x11\x22\x33\x44\x55' + b'\x66\x77\x88\x99\xaa\xbb' + b'\x86\xdd'
        ip6 = (b'\x60\x00\x00\x00' + (8 + len(payload)).to_bytes(2, 'big') + b'\x11\x40'
               + b'\xfd\x00' + b'\x00' * 14 + b'\xfd\x00' + b'\x00' * 13 + b'\x02')
        udp = struct.pack('!HHHH', 5000, 5000, 8 + len(payload), 0) + payload
        frame = eth + ip6 + udp
        rec = struct.pack('<IIII', 1, 2, len(frame), len(frame)) + frame
        path = Path(tmp) / 'in.pcap'
        path.write_bytes(struct.pack('<IHHIIII', 0xa1b2c3d4, 2, 4, 0, 0, 65535, 1) + rec)
        return path, frame

    def test_strip_header_removes_exactly_twelve_bytes(self):
        import tempfile, pcapview
        with tempfile.TemporaryDirectory() as d:
            path, frame = self.build_pcap(d)
            out = Path(d) / 'out.pcap'
            pcapview.strip_header(path, out)
            gh = out.read_bytes()[:24]
            rec = struct.unpack('<IIII', out.read_bytes()[24:40])
            new_frame = out.read_bytes()[40:40 + rec[2]]
            self.assertEqual(len(new_frame), len(frame) - 12)
            self.assertEqual(new_frame[-188:], bytes(range(188)))
            self.assertEqual(struct.unpack('!H', new_frame[58:60])[0], 8 + 188)

    def test_strip_header_ignores_old_stream_without_header(self):
        import tempfile, pcapview
        with tempfile.TemporaryDirectory() as d:
            payload = bytes(range(188))
            eth = b'\x00\x11\x22\x33\x44\x55' + b'\x66\x77\x88\x99\xaa\xbb' + b'\x86\xdd'
            ip6 = (b'\x60\x00\x00\x00' + (8 + len(payload)).to_bytes(2, 'big') + b'\x11\x40'
                   + b'\xfd\x00' + b'\x00' * 14 + b'\xfd\x00' + b'\x00' * 13 + b'\x02')
            udp = struct.pack('!HHHH', 5000, 5000, 8 + len(payload), 0) + payload
            frame = eth + ip6 + udp
            path = Path(d) / 'in.pcap'
            path.write_bytes(struct.pack('<IHHIIII', 0xa1b2c3d4, 2, 4, 0, 0, 65535, 1)
                             + struct.pack('<IIII', 1, 2, len(frame), len(frame)) + frame)
            out = Path(d) / 'out.pcap'
            pcapview.strip_header(path, out)
            self.assertEqual(out.read_bytes()[24:], struct.pack('<IIII', 1, 2, len(frame), len(frame)) + frame)


if __name__ == '__main__':
    unittest.main(verbosity=2)
