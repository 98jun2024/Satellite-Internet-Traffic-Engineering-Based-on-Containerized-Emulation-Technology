import json,math,subprocess,os,hashlib
from pathlib import Path

def runtime_info():
    code="const v=process.versions.node;console.log(JSON.stringify({node:v,fromEntries:typeof Object.fromEntries==='function',rmSync:typeof require('fs').rmSync==='function'}))"
    p=subprocess.run([os.environ.get('NODE_BIN','node'),'-e',code],capture_output=True,text=True,timeout=5,check=True)
    info=json.loads(p.stdout)
    if int(info['node'].split('.')[0])<16 or not info['fromEntries'] or not info['rmSync']:
        raise RuntimeError('Node >=16 required; detected '+info['node']+'. Ubuntu default apt nodejs may be too old. Install a supported Node LTS, then retry; no network experiment has started.')
    for tool in ['ffmpeg','ffprobe']:
        p=subprocess.run([tool,'-version'],capture_output=True,text=True,timeout=5,check=True)
        info[tool]=p.stdout.splitlines()[0]
    return info

def validate_hls(out):
    out=Path(out);path=out/'playlist.m3u8';errors=[];segments=[]
    if not path.exists():return dict(passed=False,errors=['missing_playlist'],segments=[])
    text=path.read_text();lines=[s.strip() for s in text.splitlines() if s.strip()]
    if not lines or lines[0]!='#EXTM3U':errors.append('invalid_or_empty_playlist')
    if '#EXT-X-ENDLIST' not in lines:errors.append('missing_endlist')
    if not any(s.startswith('#EXTINF:') for s in lines):errors.append('missing_extinf')
    for s in lines:
        if s.startswith('#'):continue
        target=(out/s).resolve()
        try:target.relative_to(out.resolve())
        except ValueError:errors.append('unsafe_segment_path');continue
        if not target.is_file() or target.stat().st_size==0:errors.append('missing_or_empty_segment:'+s)
        segments.append(s)
    if not segments:errors.append('no_segments')
    durations=[]
    for line in lines:
        if line.startswith('#EXTINF:'):
            try:durations.append(float(line.split(':',1)[1].split(',')[0]))
            except ValueError:errors.append('invalid_extinf')
    if len(durations)!=len(segments) or any(not math.isfinite(d) or d<=0 for d in durations):errors.append('invalid_segment_durations')
    return dict(passed=not errors,errors=errors,segments=segments)

def video_stats(file):
    p=subprocess.run(['ffprobe','-v','error','-select_streams','v:0','-count_frames','-show_packets',
        '-show_entries','stream=nb_read_frames:packet=pts_time','-of','json',str(file)],capture_output=True,text=True,timeout=120)
    data=json.loads(p.stdout) if p.returncode==0 else {};pts=[float(v['pts_time']) for v in data.get('packets',[]) if v.get('pts_time') not in [None,'N/A']]
    streams=data.get('streams',[]);n=streams[0].get('nb_read_frames') if streams else 0
    result = dict(frames=int(n) if str(n).isdigit() else 0,first_pts=min(pts) if pts else None,last_pts=max(pts) if pts else None,
        span_s=max(pts)-min(pts) if pts else None,ffprobe_returncode=p.returncode,stderr=p.stderr[-2000:])
    if Path(file).name == 'playlist.m3u8':
        try:
            decoded = subprocess.run(['ffmpeg', '-nostdin', '-v', 'error', '-xerror', '-i', str(file),
                '-map', '0:v:0', '-map', '0:a:0', '-f', 'null', '-'],
                capture_output=True, text=True, timeout=120)
            result['av_decode'] = dict(returncode=decoded.returncode, stderr=decoded.stderr[-2000:])
        except subprocess.TimeoutExpired:
            result['av_decode'] = dict(returncode=None, stderr='HLS decode timed out')
    return result

def evaluate(out,evidence,videos):
    out=Path(out);load=lambda name:json.loads((out/name).read_text()) if (out/name).exists() else {}
    manifest=load('manifest.json');stable=manifest.get('config',{}).get('no_background',False) and manifest.get('config',{}).get('scenario')=='E1'
    seq=manifest.get('config',{}).get('protocol')=='seq'
    receiver=load('receiver_status.json');shutdown=load('media_shutdown.json');analysis=load('media_analysis.json');hls=validate_hls(out)
    ref=videos['ref.ts'];rec=videos['rec.ts'];raw=videos['media_raw.ts'];arrival=videos['socket_received.ts']
    # Application input is the reordered stream when the seq layer is active; the raw
    # arrival stream stays a separate network view and is never overwritten.
    input_name='reordered.ts' if seq and (out/'reordered.ts').exists() else 'socket_received.ts'
    record_input=videos[input_name]
    # Span avoids confusing remux timestamp offset with missing tail; frame count covers endpoints.
    record_span_gap=(record_input['span_s']-rec['span_s']) if record_input['span_s'] is not None and rec['span_s'] is not None else None
    frame_gap=max(0,record_input['frames']-rec['frames'])
    arrival_gap=max(0,arrival['frames']-rec['frames'])
    checks=dict(network_evidence=evidence['passed'],all_media_decodable=all(v['frames']>0 for v in videos.values()),
        hls_complete=hls['passed'],receiver_clean_exit=receiver.get('passed') is True,
        sender_clean_exit=shutdown.get('sender_returncode')==0 and not shutdown.get('errors'),
        collector_matches_pcap=receiver.get('packets')==evidence['rx_datagrams'],
        satav_network_metrics=all(isinstance(analysis.get('network',{}).get(k),dict) and 'error' not in analysis['network'][k] and 'a_to_b' in analysis['network'][k] for k in ['tx','rx']),
        satav_media_analysis=analysis.get('raw',{}).get('ok') is True and analysis.get('decoded',{}).get('ok') is True,
        recording_span_complete=record_span_gap is not None and abs(record_span_gap)<=.12,
        recording_frame_complete=frame_gap<=1)
    checks['hls_frame_coverage']=abs(videos['playlist.m3u8']['frames']-rec['frames'])<=1
    playlist = videos['playlist.m3u8']
    decoded = playlist.get('av_decode') or {}
    checks['hls_decoder_no_errors'] = (
        playlist.get('ffprobe_returncode') == 0 and playlist.get('stderr') == ''
        and decoded.get('returncode') == 0 and decoded.get('stderr') == '')
    reorder=receiver.get('reorder') or {}
    if seq:
        checks['seq_wire_evidence']=evidence.get('seq_consistent') is True
        checks['seq_header_valid']=receiver.get('header_invalid',1)==0
        seq_sender=load('seq_send_stats.json')
        checks['seq_no_unrecovered_loss']=(reorder.get('missing_unrecovered')==0
            and reorder.get('late_dropped')==0 and receiver.get('session_changes')==0
            and seq_sender.get('send_errors')==0 and seq_sender.get('sent',0)>0
            and seq_sender['sent']==evidence['tx_datagrams']==evidence['rx_datagrams']
            ==receiver.get('packets_delivered') and evidence['tx_not_observed_at_receiver']==0)
        checks['seq_reorder_bounded']=(reorder.get('forced_skip',0)==0
            and reorder.get('buffer_peak',0)<=reorder.get('max_buffer_packets',0)
            and reorder.get('buffer_remaining')==0)
        checks['recording_decoder_no_errors']=(rec.get('stderr','') or '').strip()==''
        checks['seq_application_matches_reference']=(out/'reordered.ts').is_file() and (
            hashlib.sha256((out/'reordered.ts').read_bytes()).digest()
            ==hashlib.sha256((out/'ref.ts').read_bytes()).digest())
    if stable:
        checks['stable_network_no_payload_loss']=evidence['tx_not_observed_at_receiver']==0
        checks['stable_reference_frame_coverage']=abs(ref['frames']-rec['frames'])<=1
        if seq:
            reordered=out/'reordered.ts'
            checks['stable_reordered_matches_reference']=(reordered.exists()
                and hashlib.sha256(reordered.read_bytes()).hexdigest()==hashlib.sha256((out/'ref.ts').read_bytes()).hexdigest())
    return dict(passed=all(checks.values()),checks=checks,hls=hls,videos=videos,input_view=input_name,
        recording_span_gap_s=record_span_gap,recording_frame_gap=frame_gap,raw_arrival_frame_gap=arrival_gap,
        stable_baseline=stable,reorder=reorder,
        note='Strict recording gate compares the application input (reordered when seq is enabled) with the saved recording. Raw arrival frames are reported separately; a real decoder loss is a failed media gate, not silently excluded.')
