#!/usr/bin/env python3
import argparse,json,sys,subprocess,shutil,signal,hashlib,html,os,math
from pathlib import Path
from media import MediaLab,generate_source,ROOT
from evidence import media_evidence
from acceptance import runtime_info,video_stats,evaluate
import pcapview
sys.path.insert(0,str(ROOT/'controller'))
from lab import experiment,preflight,report,cleanup_abandoned
NODE=os.environ.get('NODE_BIN','node')

def seq_enabled(out):
    path=Path(out)/'manifest.json'
    try:return json.loads(path.read_text()).get('config',{}).get('protocol')=='seq'
    except (OSError,ValueError):return False

def analyze(out,quality=False):
    out=Path(out)
    seq=seq_enabled(out)
    source='media_rx.pcap'
    if seq:
        for stem in ['media_tx','media_rx']:
            pcapview.strip_header(out/(stem+'.pcap'),out/(stem+'_ts.pcap'))
        source='media_rx_ts.pcap'
    with (out/'media_raw.ts').open('wb') as f:
        p=subprocess.run([sys.executable,ROOT/'satav/scripts/pcap2ts.py',out/source,'5000'],stdout=f,stderr=subprocess.PIPE)
    if p.returncode:raise RuntimeError('SAT-AV pcap2ts failed: '+p.stderr.decode(errors='replace'))
    with (out/'ts_continuity.txt').open('w') as f:
        subprocess.run([sys.executable,ROOT/'satav/scripts/ts_cc_report.py',out/'media_raw.ts'],stdout=f,stderr=subprocess.STDOUT,check=True,timeout=120)
    evidence=media_evidence(out);(out/'media_evidence.json').write_text(json.dumps(evidence,indent=2))
    names=['ref.ts','rec.ts','media_raw.ts','socket_received.ts','playlist.m3u8']
    if seq:names.insert(4,'reordered.ts')
    videos={filename:video_stats(out/filename) for filename in names}
    for filename in ['ref.ts','rec.ts']:evidence[filename+'_decodable_frames']=videos[filename]['frames']
    evidence['passed']=evidence['passed'] and all(evidence.get(n+'_decodable_frames',0)>0 for n in ['ref.ts','rec.ts'])
    (out/'media_acceptance.json').write_text(json.dumps(dict(passed=False,stage='analysis_pending',network_evidence=evidence),indent=2))
    analysis_process=subprocess.run([NODE,Path(__file__).with_name('analyze.js'),out]+(['--quality'] if quality else []),timeout=1800 if quality else 600)
    verdict=evaluate(out,evidence,videos);verdict['network_evidence']=evidence
    verdict['checks']['satav_process_success']=analysis_process.returncode==0
    verdict['passed']=all(verdict['checks'].values())
    (out/'media_acceptance.json').write_text(json.dumps(verdict,indent=2))
    if (out/'media_analysis.json').exists():
        subprocess.run([NODE,Path(__file__).with_name('analyze.js'),out,'--finalize'],check=True,timeout=30)
    (out/'index.html').write_text('<!doctype html><meta charset="utf-8"><title>SRv6 + SAT-AV</title><h1>SRv6 + SAT-AV 实验结果</h1>'
        '<p>先检查manifest、F0、recovery、media_acceptance；部分失败运行也可能保留媒体。</p>'
        '<p><a href="report.html">网络统计</a> · <a href="media_analysis.json">SAT-AV媒体分析</a> · <a href="satav_report.md">SAT-AV报告</a> · '
        '<a href="ts_continuity.txt">TS连续性</a> · <a href="ref.ts">参考录像</a> · <a href="rec.ts">接收录像</a> · <a href="playlist.m3u8">HLS播放列表</a></p>'
        '<p>TS建议用VLC播放；HLS需兼容播放器。命令行实验未测浏览器卡顿；画面冻结/静音检测不等同网络中断。</p>'
        '<pre>'+html.escape(json.dumps(verdict,ensure_ascii=False,indent=2))+'</pre>',encoding='utf-8')
    return verdict

def main():
    ap=argparse.ArgumentParser();ap.add_argument('command',choices=['run','analyze','cleanup','preflight','plan-p4'])
    ap.add_argument('--out',default=str(ROOT/'runs/latest'));ap.add_argument('--source');ap.add_argument('--duration',type=float,default=120)
    ap.add_argument('--scenario',choices=['E1','E2','E3'],default='E3');ap.add_argument('--strategy',choices=list('ABCD'),default='D')
    ap.add_argument('--rate',type=float,default=700000);ap.add_argument('--prefix',default='s6media')
    ap.add_argument('--no-background',action='store_true');ap.add_argument('--quality',action='store_true')
    ap.add_argument('--fail-install',action='store_true');ap.add_argument('--prediction-error',type=float,default=0);ap.add_argument('--probe-timeout-once',action='store_true')
    ap.add_argument('--protocol',choices=['seq','none'],default='seq');ap.add_argument('--reorder-ms',type=float,default=60.0)
    ap.add_argument('--max-reorder-buffer',type=int,default=1024);ap.add_argument('--smoke',action='store_true')
    ap.add_argument('--topology',choices=['v4','multidomain','p4'],default='v4')
    ap.add_argument('--p4-profile',choices=['matched','early','late','false-positive','missed'],default='matched')
    ap.add_argument('--p4-catalog',type=Path,help='Read a previously generated plan directory')
    ap.add_argument('--p4-horizon',type=float,default=10.)
    ap.add_argument('--p4-lead',type=float,default=5.)
    ap.add_argument('--p4-dwell',type=float,default=2.)
    ap.add_argument('--p4-remaining',type=float,help='Declared request lifetime in seconds from its start')
    ap.add_argument('--routers',type=int,choices=[12,40],default=12,help='P4 data plane size, excluding endpoints')
    a=ap.parse_args()
    out=Path(a.out).resolve()
    if a.command=='plan-p4':
        from p4_catalog import write_plan
        print('P4 catalog',write_plan(out,a.duration,a.p4_profile,routers=a.routers),'in',out)
        return
    if a.command=='cleanup':
        preflight();cleanup_abandoned(out);return
    if a.command=='analyze':
        runtime_info()
        if not analyze(out,a.quality)['passed']:raise SystemExit('Media acceptance failed')
        return
    env=preflight()
    for name in ['ffmpeg','ffprobe',NODE]:
        if not shutil.which(name):raise RuntimeError('Missing '+name)
    env.update(runtime_info())
    if a.command=='preflight':print(json.dumps(env,indent=2));return
    minimum=8 if a.smoke else 30
    if a.duration<minimum or a.rate<=0 or not 0<=a.prediction_error<a.duration*.4:raise ValueError(f'duration>={minimum}, rate>0, valid prediction error required')
    if out.exists() and any(out.iterdir()):raise ValueError('Use a new output directory')
    if a.routers!=12 and a.topology!='p4':
        ap.error('--routers 40 requires --topology p4')
    plan=None
    if a.topology=='p4':
        from p4_catalog import write_plan
        from p4_runtime import experiment_p4, read_plan
        parameters=[a.p4_horizon,a.p4_lead,a.p4_dwell]
        if a.p4_remaining is not None:
            parameters.append(a.p4_remaining)
        if a.scenario=='E1' or a.prediction_error or any(not math.isfinite(v) or v<=0 for v in parameters):
            raise ValueError('Use P4 with E2 or E3, a P4 prediction profile and positive timing parameters')
        plan_dir=out/'p4_plan'
        if a.p4_catalog:
            plan=read_plan(a.p4_catalog,a)
            plan_dir.mkdir(parents=True,exist_ok=False)
            filenames=['catalog.json','execution.json']+(['forecast.json'] if a.strategy in 'CD' else [])
            for filename in filenames:
                shutil.copy2(a.p4_catalog/filename,plan_dir/filename)
        else:
            write_plan(plan_dir,a.duration,a.p4_profile,include_forecast=a.strategy in 'CD',routers=a.routers)
            plan=read_plan(plan_dir,a)
    source=Path(a.source).resolve() if a.source else ROOT/'assets/test_fixed_30s.mp4'
    if a.source and not source.is_file():raise ValueError('Source file not found')
    generate_source(source,30)
    lab_type=MediaLab
    if a.topology in ('multidomain','p4'):
        from scaled_domain import domain_lab_type
        lab_type=domain_lab_type(a.routers)
    lab=lab_type(out,a.prefix,source,protocol=a.protocol,window_ms=a.reorder_ms,max_buffer=a.max_reorder_buffer)
    versions={'v4':'4.1-p1-seq-reorder','multidomain':'4.2-p3-multidomain','p4':'4.3-p4-catalog'}
    config=vars(a).copy()
    if a.p4_catalog:
        config['p4_catalog']=str(a.p4_catalog.resolve())
    manifest=dict(version=versions[a.topology],config=config,environment=env,status='running',source=str(source),source_sha256=hashlib.sha256(source.read_bytes()).hexdigest(),
        source_code_sha256={str(p.relative_to(ROOT)):hashlib.sha256(p.read_bytes()).hexdigest() for parent in ['controller','experiments/m5-srv6'] for p in (ROOT/parent).glob('*.py')})
    def stop(*_):raise KeyboardInterrupt()
    signal.signal(signal.SIGTERM,stop)
    try:
        if plan:
            manifest['p4_plan_sha256']={p.name:hashlib.sha256(p.read_bytes()).hexdigest() for p in plan_dir.glob('*.json')}
            experiment_p4(lab,a,plan)
        else:
            experiment(lab,a)
        manifest['status']='network_completed'
    except BaseException as e:manifest['status']='failed';manifest['error']=repr(e);raise
    finally:
        try:lab.cleanup()
        finally:
            (out/'manifest.json').write_text(json.dumps(manifest,indent=2));report(out)
    try:
        acceptance=analyze(out,a.quality)
        if not acceptance['passed']:raise RuntimeError('Media acceptance failed')
        manifest['status']='completed'
    except BaseException as e:manifest['status']='failed';manifest['error']=repr(e);raise
    finally:(out/'manifest.json').write_text(json.dumps(manifest,indent=2))
    print('Completed:',out/'index.html')
if __name__=='__main__':main()
