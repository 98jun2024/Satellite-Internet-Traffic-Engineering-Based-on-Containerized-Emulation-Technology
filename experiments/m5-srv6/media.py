"""SAT-AV media pipeline adapted to SRv6 namespaces and a fixed file source."""
import json,sys,time,subprocess,signal,hashlib,shutil
from pathlib import Path
ROOT=Path(__file__).resolve().parents[2]
sys.path.insert(0,str(ROOT/'controller'))
from lab import Lab,DEST
MEDIA_DEST=DEST(252)

def generate_source(path,duration):
    path=Path(path)
    if path.exists():return
    path.parent.mkdir(parents=True,exist_ok=True)
    subprocess.run(['ffmpeg','-y','-hide_banner','-loglevel','error','-f','lavfi','-i','testsrc2=size=640x360:rate=25',
        '-f','lavfi','-i','sine=frequency=1000:sample_rate=48000','-t',str(duration),
        '-c:v','libx264','-preset','ultrafast','-tune','zerolatency','-b:v','400k','-maxrate','500k','-bufsize','400k',
        '-g','10','-pix_fmt','yuv420p','-c:a','aac','-b:a','64k','-ar','48000','-ac','1',
        '-movflags','+frag_keyframe+empty_moov','-f','mp4',str(path)],check=True,timeout=180)

def sender_args(source,out,duration,protocol='seq'):
    # Same encoded stream -> reference + network; never re-encode the reference separately.
    endpoints = {'seq': '[::1]:5100', 'none': f'[{MEDIA_DEST}]:5000'}
    udp = f'udp://{endpoints[protocol]}?pkt_size=1316'
    return ['ffmpeg','-hide_banner','-nostdin','-loglevel','warning','-re','-stream_loop','-1','-i',str(source),
        '-t',str(duration),'-map','0:v:0','-map','0:a:0','-c','copy','-f','tee',
        f'[f=mpegts:onfail=ignore]{udp}|[f=mpegts]{Path(out)/"ref.ts"}']

def receiver_args(out):
    return ['ffmpeg','-y','-hide_banner','-nostdin','-loglevel','warning','-fflags','+genpts+discardcorrupt',
        '-analyzeduration','1000000','-probesize','1000000','-i',
        'pipe:0',
        '-map','0:v:0','-map','0:a:0?','-c','copy','-f','tee',
        '[f=mpegts]rec.ts|[f=hls:hls_time=2:hls_list_size=0:hls_segment_filename=seg_%03d.ts]playlist.m3u8']

class MediaLab(Lab):
    def __init__(self,out,prefix,source,protocol='seq',window_ms=60.0,max_buffer=1024):
        super().__init__(out,prefix);self.source=Path(source).resolve();self.media_started=False;self.media_end=None
        self.protocol=protocol;self.window_ms=window_ms;self.max_buffer=max_buffer
    def build(self):
        super().build()
        self.run(['ip','-6','addr','add',MEDIA_DEST+'/128','dev','lo','nodad'],'dst')
        # A real initial SR policy prevents the UDP tee sink being disabled by startup ICMP.
        # It is replaced alongside flow 1 later; there is no plain IPv6 bypass route.
        super().install(252,'r1')
        self.event('media_bootstrap_policy',branch='r1',destination=MEDIA_DEST)
    def install(self,i,branch):
        super().install(i,branch)
        if i==1:
            super().install(252,branch)
            self.event('media_policy_activated',branch=branch,mirrors_flow=1,destination=MEDIA_DEST)
    def start_media(self,a):
        self.media_start_at=self.t0+a.duration*.05;self.media_end=self.t0+a.duration*.9
        declared_lifetime = getattr(a,'p4_remaining',None) if getattr(a,'topology',None)=='p4' else None
        if declared_lifetime is not None:
            self.media_end = min(self.media_end,self.media_start_at+declared_lifetime)
        if self.protocol=='seq':
            self.seq_proc=self.spawn([sys.executable,Path(__file__).with_name('seq_send.py'),
                '--dest',MEDIA_DEST,'--port',5100,'--out',self.out/'seq_send_stats.json'],'src','media_seq_tx')
            deadline=time.monotonic()+5
            while time.monotonic()<deadline and 'READY' not in (self.out/'media_seq_tx.log').read_text():
                if self.seq_proc.poll() is not None:raise RuntimeError('Sequence forwarder exited before READY')
                time.sleep(.05)
            if 'READY' not in (self.out/'media_seq_tx.log').read_text():raise RuntimeError('Sequence forwarder not ready')
            self.event('media_seq_forwarder_started',header_bytes=12,listen='[::1]:5100',destination=MEDIA_DEST)
        receiver=[sys.executable,Path(__file__).with_name('receive_media.py'),'--out',self.out,
                  '--protocol',self.protocol,'--window-ms',str(self.window_ms),'--max-buffer',str(self.max_buffer)]
        # Relative media output names ensure FFmpeg tee output paths contain no separator escaping.
        stream=(self.out/'media_rx.log').open('w');self.files.append(stream)
        p=subprocess.Popen(['ip','netns','exec',self.ns('dst')]+receiver,cwd=self.out,stdout=stream,stderr=subprocess.STDOUT,start_new_session=True)
        self.procs.append(p);self.media_rx=p
        ready_deadline=time.monotonic()+5
        while time.monotonic()<ready_deadline and 'READY' not in (self.out/'media_rx.log').read_text():
            if p.poll() is not None:raise RuntimeError('Media collector exited before READY')
            time.sleep(.05)
        if 'READY' not in (self.out/'media_rx.log').read_text():raise RuntimeError('Media collector not ready')
        self.media_pcap=self.spawn(['tcpdump','-n','-U','-s','0','-i',self.interfaces['dst','r4'],'-w',self.out/'media_rx.pcap','udp','port','5000'],'dst','media_capture_rx')
        self.media_tx_pcap=self.spawn(['tcpdump','-n','-U','-s','0','-i',self.interfaces['src','r0'],'-w',self.out/'media_tx.pcap','udp','port','5000'],'src','media_capture_tx')
        args=sender_args(self.source,self.out,self.media_end-self.media_start_at,self.protocol)
        # Independent clock-scheduled worker, exactly as the UDP demand scheduling in v2.
        self.media_worker=self.spawn([sys.executable,Path(__file__).resolve(),'--worker',self.media_start_at,self.media_end,json.dumps(args)],'src','media_tx')
        self.event('media_scheduled',start_at=self.media_start_at,end_at=self.media_end,source_sha256=hashlib.sha256(self.source.read_bytes()).hexdigest())
    def stop_processes(self):
        # Stop sender first, allow network/socket drain, then flusher and collector.
        # Never signal its process group: FFmpeg must receive stdin EOF and write trailers.
        shutdown=[]
        sender=getattr(self,'media_worker',None)
        if sender and sender.poll() is None:
            sender.send_signal(signal.SIGTERM)
            try:sender.wait(timeout=5)
            except subprocess.TimeoutExpired:sender.kill();sender.wait();shutdown.append('sender_forced')
        time.sleep(.3)
        forwarder=getattr(self,'seq_proc',None)
        if forwarder and forwarder.poll() is None:
            forwarder.send_signal(signal.SIGTERM)
            try:forwarder.wait(timeout=3)
            except subprocess.TimeoutExpired:forwarder.kill();forwarder.wait();shutdown.append('forwarder_forced')
        receiver=getattr(self,'media_rx',None)
        if receiver and receiver.poll() is None:
            time.sleep(.2);receiver.send_signal(signal.SIGTERM)
            try:receiver.wait(timeout=40)
            except subprocess.TimeoutExpired:shutdown.append('collector_forced')
        if hasattr(self,'media_rx'):
            extra={}
            if (self.out/'seq_send_stats.json').exists():
                try:extra['seq_send']=json.loads((self.out/'seq_send_stats.json').read_text())
                except ValueError:extra['seq_send']=dict(error='unreadable')
            (self.out/'media_shutdown.json').write_text(json.dumps(dict(errors=shutdown,sender_returncode=sender.poll() if sender else None,
                forwarder_returncode=forwarder.poll() if forwarder else None,
                collector_returncode=receiver.poll() if receiver else None,**extra),indent=2))
        super().stop_processes()
    def finish_media(self):
        if (self.out/'ref.ts').exists() and (self.out/'rec.ts').exists():
            self.event('media_files_present',reference_bytes=(self.out/'ref.ts').stat().st_size,received_bytes=(self.out/'rec.ts').stat().st_size)

def worker():
    start,end=float(sys.argv[2]),float(sys.argv[3]);args=json.loads(sys.argv[4]);child=None
    def stop(*_):
        if child and child.poll() is None:child.send_signal(signal.SIGINT)
    signal.signal(signal.SIGINT,stop);signal.signal(signal.SIGTERM,stop)
    while time.monotonic()<start:time.sleep(max(0,min(.02,start-time.monotonic())))
    # Each tee file starts from the same encoded packets; sender failures are visible in log.
    child=subprocess.Popen(args)
    # -t closes tee naturally. A short grace covers input probing/startup; forced stop is failure.
    while child.poll() is None and time.monotonic()<end+5:time.sleep(.05)
    if child.poll() is None:
        child.send_signal(signal.SIGTERM)
        try:child.wait(timeout=3)
        except subprocess.TimeoutExpired:child.kill();child.wait()
    raise SystemExit(child.returncode)

if __name__=='__main__':worker()
