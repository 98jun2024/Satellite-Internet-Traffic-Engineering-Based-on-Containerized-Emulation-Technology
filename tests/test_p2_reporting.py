import json
import sys
import tempfile
import unittest
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parents[1] / 'experiments/m5-srv6'))
from report_p2 import summarize_flow
from report_p2 import path_first_delivery
from unittest.mock import patch
import seqproto


class ReportingTests(unittest.TestCase):
    def test_reactivated_branch_uses_current_visit_and_calibrated_clock(self):
        with tempfile.TemporaryDirectory() as directory:
            run=Path(directory)
            tx=run/'media_tx.pcap'; core=run/'r2.pcap'
            tx.touch(); core.touch()
            def record(seq,t,srh):
                return dict(srh=srh,timestamp=t,payload=seqproto.pack(5,seq,b'abc'))
            # Delayed previous visit, old in-flight packet, first current packet, later visit.
            observations={tx:[record(i,t,False) for i,t in enumerate([1009.98,1009.99,1010.015,1012.0])],
                          core:[record(i,t,True) for i,t in enumerate([1009.99,1010.01,1010.02,1012.01])]}
            arrivals=[dict(session=5,seq=i,len=3,monotonic=t)
                      for i,t in enumerate([110.01,110.03,110.04,112.02])]
            clock=dict(wall_time_ns=1000*10**9,wall_mapping_uncertainty_ns=500)
            with patch('report_p2.packets',side_effect=lambda p:iter(observations[p])):
                self.assertAlmostEqual(path_first_delivery(run,'r2',arrivals,10,100,clock=clock,before=12),10.04)
                self.assertIsNone(path_first_delivery(run,'r2',arrivals,10,100))
                self.assertIsNone(path_first_delivery(run,'r2',arrivals[3:],10,100,clock=clock,before=12))
                self.assertIsNone(path_first_delivery(run,'r2',arrivals[:2],10,100,clock=clock,before=12))

    def test_send_failure_is_separate_from_startup_and_later_network_loss(self):
        with tempfile.TemporaryDirectory() as directory:
            run = Path(directory)
            tx = dict(packets=3, attempts=4, send_errors=1, planned_packets=5,
                      bytes=300, start=10.0, end=12.0, scheduled_start=10.0, scheduled_end=12.0)
            rx = dict(packets=1, first_receive=11.05, max_interarrival_s=0)
            (run/'tx1.json').write_text(json.dumps(tx))
            (run/'rx1.json').write_text(json.dumps(rx))
            (run/'tx1.jsonl').write_text('\n'.join(json.dumps(dict(t=10+s*.5,seq=s,sent=s!=1))
                                                   for s in range(4)))
            (run/'rx1.jsonl').write_text(json.dumps(dict(t=11.05,seq=2,delay_s=.05)))
            result = summarize_flow(run,'1','foreground',10,{'switch': (.75,1.75)})
            self.assertEqual(result['demand']['unsent_before_attempt'],1)
            self.assertEqual(result['sender']['errors'],1)
            network = result['network']
            self.assertEqual(network['startup_missing_seq_prefix'],1)
            self.assertEqual(network['post_start_missing'],1)
            self.assertEqual(network['sender_window_delivery']['switch'],dict(sent=2,not_delivered=1))
            (run/'tx1.jsonl').write_text('')
            old = summarize_flow(run,'1','foreground',10,{})
            self.assertEqual(old['network']['send_success_minus_received'],2)
            self.assertIsNone(old['network']['startup_missing_seq_prefix'])
            self.assertIsNone(old['network']['sender_window_delivery'])
