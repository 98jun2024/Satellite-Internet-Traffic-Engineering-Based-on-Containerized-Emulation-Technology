"""Bounded gap-wait reordering, pure logic (no sockets), unit-testable.

Policy is explicitly "wait only while a gap exists" (not a fixed playout
delay): contiguous packets are delivered immediately; when a sequence gap
appears the later packets are held at most ``window_ms`` for the missing ones.
After the window expires the missing range is declared and delivery jumps to
the smallest buffered sequence.  A gap that is filled is counted as resolved.
"""
import time

from seqproto import HEADER_BYTES, HALF, SEQ_MOD, ahead


class ReorderBuffer:
    def __init__(self, window_ms=20.0, max_packets=1024, clock=time.monotonic):
        self.window_s = max(0.0, window_ms / 1000.0)
        self.max_packets = max(1, int(max_packets))
        self.clock = clock
        self.session = None
        self.next_seq = None
        self.buf = {}                  # seq -> dict(payload, arrival, index)
        self.gap_deadline = None
        self.gap_open = False
        self.arrival_index = 0
        self.delivery_index = 0
        self.buffer_peak = 0
        self.stats = dict(received=0, duplicates=0, late_dropped=0, missing_declared=0,
                          late_arrived_after_skip=0, missing_unrecovered=0, gap_events=0,
                          gap_resolved=0, forced_skip=0, held_packets=0,
                          tail_buffered_delivered=0, tail_missing_declared=0,
                          session_resets=0, buffer_peak=0)
        self.waits_ms = []
        self.gaps = []                 # gap event records for reorder_events.jsonl
        self.declared = set()          # recently declared-missing sequences
        self.recent = set()            # recently delivered sequences (dup vs late)

    # -- helpers ---------------------------------------------------------
    def reset(self, reason='session_change'):
        self.stats['session_resets'] += 1
        self.buf.clear()
        self.recent.clear()
        self.declared.clear()
        self.next_seq = None
        self.gap_deadline = None
        self.gap_open = False
        self.gaps.append(dict(kind=reason, t=round(self.clock(), 6)))

    def _advance(self, to_seq):
        self.next_seq = to_seq % SEQ_MOD

    def _drain(self, now, out):
        while self.next_seq is not None and self.next_seq in self.buf:
            item = self.buf.pop(self.next_seq)
            self._emit(item, now, out)
            self._advance(self.next_seq + 1)
        if self.gap_open and not self.buf:
            self.stats['gap_resolved'] += 1
            self.gap_open = False
            self.gap_deadline = None
        elif self.buf:
            self.gap_deadline = self._oldest_arrival() + self.window_s

    def _emit(self, item, now, out):
        waited = max(0.0, now - item['arrival'])
        out.append(dict(seq=item['seq'], payload=item['payload'],
                        waited_ms=waited * 1000.0, arrival_index=item['index'],
                        delivered_index=self.delivery_index))
        if waited > 0.0005:
            self.stats['held_packets'] += 1
        self.waits_ms.append(waited * 1000.0)
        self.delivery_index += 1
        if len(self.recent) > 4096:
            self.recent = set(list(self.recent)[-2048:])
        self.recent.add(item['seq'])

    def _declare_missing(self, count):
        if count <= 0:
            return
        self.stats['missing_declared'] += count
        self.stats['missing_unrecovered'] += count
        self.declared.update((self.next_seq + i) % SEQ_MOD for i in range(min(count, 512)))
        if len(self.declared) > 4096:
            self.declared = {s for s in self.declared if 0 < ahead(self.next_seq, s) <= 4096}
        self._advance(self.next_seq + count)

    def _oldest_arrival(self):
        return min((item['arrival'] for item in self.buf.values()), default=None)

    def _skip_to(self, target, now, reason, out):
        missing = ahead(target, self.next_seq)
        self.gaps.append(dict(kind=reason, t=round(now, 6), next_seq=self.next_seq,
                              target=target, missing=missing, window_ms=self.window_s * 1000))
        self._declare_missing(missing)
        self.gap_open = False
        self._drain(now, out)
        oldest = self._oldest_arrival()
        self.gap_deadline = oldest + self.window_s if oldest is not None else None
        self.gap_open = oldest is not None

    # -- API -------------------------------------------------------------
    def push(self, seq, payload, now):
        """Accept one datagram, return packets that become deliverable now."""
        out = self.poll(now)
        self.stats['received'] += 1
        index = self.arrival_index
        self.arrival_index += 1
        seq %= SEQ_MOD
        if self.next_seq is None:
            self.next_seq = seq
        d = ahead(seq, self.next_seq)
        item = dict(seq=seq, payload=payload, arrival=now, index=index)
        if 0 < d < HALF:
            if seq in self.buf:
                self.stats['duplicates'] += 1
                return out
            if len(self.buf) >= self.max_packets:
                self.stats['forced_skip'] += 1
                target = min(self.buf, key=lambda s: ahead(s, self.next_seq))
                if d < ahead(target, self.next_seq):
                    target = seq
                self._skip_to(target, now, 'capacity', out)
                d = ahead(seq, self.next_seq)
        if d == 0:
            self._emit(item, now, out)
            self._advance(seq + 1)
            self._drain(now, out)
        elif d < HALF:
            was_empty = not self.buf
            self.buf[seq] = item
            self.buffer_peak = max(self.buffer_peak, len(self.buf))
            self.stats['buffer_peak'] = self.buffer_peak
            if was_empty:
                self.stats['gap_events'] += 1
                self.gap_open = True
                self.gap_deadline = now + self.window_s
        else:
            if seq in self.recent or seq in self.buf:
                self.stats['duplicates'] += 1
            else:
                self.stats['late_dropped'] += 1
                if seq in self.declared:
                    self.declared.discard(seq)
                    self.stats['late_arrived_after_skip'] += 1
                    self.recent.add(seq)
        return out

    def poll(self, now):
        """Expire a gap that has waited long enough; returns now-deliverable packets."""
        out = []
        while self.buf and self.gap_deadline is not None and now >= self.gap_deadline:
            target = min(self.buf, key=lambda s: ahead(s, self.next_seq))
            self._skip_to(target, now, 'timeout', out)
        return out

    def flush(self, now):
        """Tail drain: deliver everything still buffered, declaring internal gaps."""
        out = []
        if not self.buf:
            self.gap_deadline = None
            return out
        keys = sorted(self.buf, key=lambda s: ahead(s, self.next_seq))
        for seq in keys:
            if seq != self.next_seq:
                missing = ahead(seq, self.next_seq)
                self.gaps.append(dict(kind='tail', t=round(now, 6), next_seq=self.next_seq,
                                      target=seq, missing=missing))
                self.stats['tail_missing_declared'] += missing
                self._declare_missing(missing)
            item = self.buf.pop(seq)
            self._emit(item, now, out)
            self._advance(seq + 1)
            self.stats['tail_buffered_delivered'] += 1
        self.gap_deadline = None
        return out

    def summary(self, extra=None):
        waits = sorted(self.waits_ms)
        def pct(p):
            if not waits:
                return 0.0
            k = min(len(waits) - 1, max(0, int(round(p * (len(waits) - 1)))))
            return round(waits[k], 3)
        data = dict(self.stats)
        data['buffer_peak'] = self.buffer_peak
        data['window_ms'] = round(self.window_s * 1000, 3)
        data['max_buffer_packets'] = self.max_packets
        data['buffer_remaining'] = len(self.buf)
        data['header_bytes'] = HEADER_BYTES
        data['wait_ms_p50'] = pct(.50)
        data['wait_ms_p95'] = pct(.95)
        data['wait_ms_max'] = round(max(self.waits_ms), 3) if self.waits_ms else 0.0
        data['extra_wait_total_ms'] = round(sum(self.waits_ms), 3)
        if extra:
            data.update(extra)
        return data
