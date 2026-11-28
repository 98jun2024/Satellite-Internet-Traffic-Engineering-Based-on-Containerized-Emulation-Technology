import json,sys,tempfile,unittest,subprocess,signal,socket
from pathlib import Path
from unittest.mock import patch,Mock
ROOT=Path(__file__).resolve().parents[1];sys.path.insert(0,str(ROOT/'experiments/m5-srv6'))
from acceptance import validate_hls,evaluate,runtime_info
import receive_media,media

class MediaV4Tests(unittest.TestCase):
    def fixture(self,d):
        p=Path(d)
        data={'manifest.json':dict(config=dict(scenario='E1',no_background=True)),
              'receiver_status.json':dict(passed=True,packets=100),'media_shutdown.json':dict(sender_returncode=0,errors=[]),
              'media_analysis.json':dict(network={k:dict(a_to_b={}) for k in ['tx','rx']},raw=dict(ok=True),decoded=dict(ok=True))}
        for n,v in data.items():(p/n).write_text(json.dumps(v))
        (p/'playlist.m3u8').write_text('#EXTM3U\n#EXTINF:2.0,\nseg_000.ts\n#EXT-X-ENDLIST\n');(p/'seg_000.ts').write_bytes(bytes(188))
        videos={n:dict(frames=630,span_s=25.16) for n in ['ref.ts','rec.ts','media_raw.ts','socket_received.ts','playlist.m3u8']}
        evidence=dict(passed=True,rx_datagrams=100,tx_not_observed_at_receiver=0)
        videos['playlist.m3u8'].update(ffprobe_returncode=0,stderr='',av_decode={'returncode':0,'stderr':''})
        return p,videos,evidence

    def test_hls_errors_fail_even_with_complete_frames(self):
        with tempfile.TemporaryDirectory() as d:
            p,v,e=self.fixture(d)
            for update in ({'stderr':'[h264] decoding error'},
                           {'av_decode':{'returncode':0,'stderr':'[aac] decode error'}},
                           {'av_decode':{'returncode':1,'stderr':''}}, {'av_decode':None}):
                with self.subTest(update=update):
                    views=dict(v)
                    views['playlist.m3u8']=dict(v['playlist.m3u8'],**update)
                    verdict=evaluate(p,e,views)
                    self.assertTrue(verdict['checks']['hls_frame_coverage'])
                    self.assertFalse(verdict['checks']['hls_decoder_no_errors'])
                    self.assertFalse(verdict['passed'])
    def test_empty_or_unfinished_hls_rejected(self):
        with tempfile.TemporaryDirectory() as d:
            p,v,e=self.fixture(d);self.assertTrue(validate_hls(p)['passed'])
            (p/'playlist.m3u8').write_text('');self.assertFalse(validate_hls(p)['passed'])
            (p/'playlist.m3u8').write_text('#EXTM3U\n#EXTINF:2,\nseg_000.ts\n');self.assertFalse(validate_hls(p)['passed'])
    def test_old_v3_false_positive_is_rejected(self):
        with tempfile.TemporaryDirectory() as d:
            p,v,e=self.fixture(d);v['rec.ts']=dict(frames=558,span_s=22.32)
            (p/'playlist.m3u8').write_text('')
            a=json.loads((p/'media_analysis.json').read_text());a['network']['rx']=dict(error='Object.fromEntries is not a function');(p/'media_analysis.json').write_text(json.dumps(a))
            result=evaluate(p,e,v);self.assertFalse(result['passed'])
            for key in ['hls_complete','recording_frame_complete','recording_span_complete','satav_network_metrics']:self.assertFalse(result['checks'][key])
    def test_complete_recording_passes_but_receiver_loss_fails(self):
        with tempfile.TemporaryDirectory() as d:
            p,v,e=self.fixture(d);self.assertTrue(evaluate(p,e,v)['passed'])
            (p/'receiver_status.json').write_text(json.dumps(dict(passed=False,packets=99)))
            self.assertFalse(evaluate(p,e,v)['passed'])
    def test_unsupported_node_rejected_before_ffmpeg(self):
        response=Mock(stdout=json.dumps(dict(node='10.19.0',fromEntries=False,rmSync=False)))
        with patch('acceptance.subprocess.run',return_value=response) as run:
            with self.assertRaisesRegex(RuntimeError,'Node >=16'):runtime_info()
            self.assertEqual(run.call_count,1)
    def test_collector_drains_pipe_and_child_exits_on_eof(self):
        with tempfile.TemporaryDirectory() as d:
            p=Path(d);fake=p/'fake_mux.py'
            fake.write_text('import sys,pathlib\ndata=sys.stdin.buffer.read()\npathlib.Path(sys.argv[1],"child_drained.bin").write_bytes(data)\n')
            handlers={};calls=[b'first-datagram',b'second-datagram']
            class FakeSocket:
                def setsockopt(self,*_):pass
                def getsockopt(self,*_):return 425984
                def settimeout(self,*_):pass
                def bind(self,*_):pass
                def close(self):pass
                def recvfrom(self,*_):
                    if calls:return calls.pop(0),('::1',1)
                    handlers[signal.SIGTERM](None,None);raise socket.timeout()
            with patch.object(receive_media.socket,'socket',return_value=FakeSocket()),patch.object(receive_media.signal,'signal',side_effect=lambda sig,fn:handlers.update({sig:fn})),patch.object(media,'receiver_args',return_value=[sys.executable,str(fake),d]),patch.object(sys,'argv',['receive_media.py','--out',d]):
                receive_media.main()
            expected=b'first-datagramsecond-datagram'
            self.assertEqual((p/'child_drained.bin').read_bytes(),expected)
            self.assertEqual((p/'socket_received.ts').read_bytes(),expected)
            self.assertTrue(json.loads((p/'receiver_status.json').read_text())['passed'])
if __name__=='__main__':unittest.main(verbosity=2)
