import sys,tempfile,unittest,struct,json
from pathlib import Path
from unittest.mock import patch
ROOT=Path(__file__).resolve().parents[1]
sys.path.insert(0,str(ROOT/'experiments/m5-srv6'));sys.path.insert(0,str(ROOT/'controller'))
from media import sender_args,receiver_args,MediaLab,MEDIA_DEST
from evidence import packets,media_evidence
from lab import Lab
class IntegrationTests(unittest.TestCase):
    def test_real_pipeline_has_same_reference_and_network_encoding(self):
        args=sender_args('/tmp/source.mp4','/tmp/output',30)
        self.assertEqual(args[args.index('-c')+1],'copy')
        self.assertIn('-re',args);self.assertIn('-stream_loop',args)
        self.assertIn('udp://[::1]:5100',args[-1]);self.assertIn(str(Path('/tmp/output')/'ref.ts'),args[-1])
        self.assertIn('rec.ts',receiver_args('/tmp/output')[-1]);self.assertIn('playlist.m3u8',receiver_args('/tmp/output')[-1])
    def test_plain_udp_leg_targets_remote_media_destination(self):
        args=sender_args('/tmp/source.mp4','/tmp/output',10,protocol='none')
        self.assertIn(f'udp://[{MEDIA_DEST}]:5000?',args[-1])
        self.assertNotIn('5100',args[-1])
    def test_only_flow1_mirrors_media_not_probe_routes(self):
        with tempfile.TemporaryDirectory() as d:
            lab=MediaLab(d,'s6test','/tmp/source');calls=[]
            with patch.object(Lab,'install',side_effect=lambda i,b:calls.append((i,b))):
                lab.install(101,'r2');self.assertEqual(calls,[(101,'r2')]);calls.clear()
                lab.install(1,'r3');self.assertEqual(calls,[(1,'r3'),(252,'r3')])
            lab.cmdlog.close();lab.events.close()
    def test_real_core_parser_separates_srh_and_decapped_udp(self):
        payload=b'\x47'+bytes(1315);udp=struct.pack('!HHHH',1234,5000,8+len(payload),0)+payload
        def ip6(next,payload):
            b=bytearray(40);b[0]=0x60;b[4:6]=struct.pack('!H',len(payload));b[6]=next;return bytes(b)+payload
        inner=ip6(17,udp);srh=bytes([41,4,4,0,1,0,0,0])+bytes(32);outer=ip6(43,srh+inner)
        def write(p,data):
            eth=bytes(12)+b'\x86\xdd'+data
            p.write_bytes(struct.pack('<IHHIIII',0xa1b2c3d4,2,4,0,0,65535,1)+struct.pack('<IIII',0,0,len(eth),len(eth))+eth)
        with tempfile.TemporaryDirectory() as d:
            out=Path(d);write(out/'media_tx.pcap',inner);write(out/'media_rx.pcap',inner)
            for n in ['r1','r2','r3']:write(out/(n+'.pcap'),outer)
            result=media_evidence(out);self.assertTrue(result['passed']);self.assertEqual(result['matched_datagrams'],1)
            self.assertTrue(next(packets(out/'r1.pcap'))['srh']);self.assertFalse(next(packets(out/'media_rx.pcap'))['srh'])
if __name__=='__main__':unittest.main(verbosity=2)
