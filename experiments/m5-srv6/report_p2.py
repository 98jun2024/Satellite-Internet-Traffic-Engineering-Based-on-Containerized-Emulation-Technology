#!/usr/bin/env python3
"""Build P2 reports from completed or failed runs without rewriting evidence."""
import argparse
import hashlib
import json
import math
from collections import defaultdict
from pathlib import Path
from statistics import median

from evidence import packets
import seqproto


def read_json(path):
    return json.loads(path.read_text()) if path.is_file() else None


def rows(path):
    if not path.is_file():
        return []
    with path.open() as stream:
        return [json.loads(line) for line in stream if line.strip()]


def distribution(samples):
    values = sorted(samples)
    if not values:
        return None
    return dict(n=len(values), p50=median(values),
                p95=values[math.ceil(.95 * len(values)) - 1], max=values[-1])


def value(table, key):
    return (table or {}).get(key)


def relative(timestamp, origin):
    return timestamp - origin if timestamp is not None and origin is not None else None


def count_gap(start, end, windows):
    return [key for key, (left, right) in windows.items() if start <= right and end >= left]


def delivery_gaps(times, windows):
    pairs = list(zip(times, times[1:]))
    if not pairs:
        return None
    left, right = max(pairs, key=lambda p: p[1]-p[0])
    per_window = {}
    for name, (start, end) in windows.items():
        overlapping = [b-a for a,b in pairs if a <= end and b >= start]
        per_window[name] = dict(received=sum(start <= t <= end for t in times),
                                max_overlapping_interval_s=max(overlapping, default=None))
    return dict(start_s=left, end_s=right, duration_s=right-left,
                overlapping_event_windows=count_gap(left, right, windows), event_windows=per_window)


def summarize_flow(run, stem, kind, origin, windows):
    tx = read_json(run / ('tx'+stem+'.json'))
    rx = read_json(run / ('rx'+stem+'.json'))
    if tx is None:
        return dict(name=stem, kind=kind, status='no_sender_result',
                    receiver_packets=value(rx, 'packets'))
    sent, attempts = tx.get('packets'), tx.get('attempts')
    errors, planned = tx.get('send_errors'), tx.get('planned_packets')
    received = value(rx, 'packets')
    actual_start, actual_end = tx.get('start'), tx.get('end')
    duration = actual_end - actual_start if None not in (actual_end, actual_start) else 0
    arrivals = rows(run / ('rx'+stem+'.jsonl'))
    ids = {r['seq'] for r in arrivals}
    sent_log = rows(run / ('tx'+stem+'.jsonl'))
    sent_rows = [row for row in sent_log if row.get('sent') is True]
    sent_ids = {row['seq'] for row in sent_rows}
    complete_log = (sent is not None and len(sent_rows) == len(sent_ids) == sent
                    and len(sent_log) == attempts and rx is not None
                    and len(ids) == received and ids <= sent_ids and bool(sent_log))
    exact = (errors == 0 and attempts == sent and len(ids) == received
             and bool(ids) and 0 <= min(ids) <= max(ids) < sent)
    lost = sent - received if rx is not None and sent is not None else None
    startup_prefix = (sum(s < min(ids) for s in sent_ids) if complete_log and ids
                      else (min(ids) if exact else None))
    window_delivery = {}
    if complete_log and origin is not None:
        for name,(left,right) in windows.items():
            sent_here = {row['seq'] for row in sent_rows if left<=row['t']-origin<=right}
            window_delivery[name] = dict(sent=len(sent_here),not_delivered=len(sent_here-ids))
    first = value(rx, 'first_receive')
    scheduled = tx.get('scheduled_start')
    times = [relative(r['t'],origin) for r in arrivals] if origin is not None else []
    return dict(name=stem, kind=kind, status='measured' if rx is not None else 'no_receiver_result',
        demand=dict(scheduled_start_s=relative(scheduled,origin),
                    scheduled_end_s=relative(tx.get('scheduled_end'),origin), planned_packets=planned,
                    unsent_before_attempt=max(0,planned-attempts) if None not in (planned,attempts) else None),
        sender=dict(attempted=attempts, sent=sent, errors=errors, errno=tx.get('error_types'),
                    send_buckets_monotonic=tx.get('send_buckets'),
                    start_s=relative(actual_start,origin), end_s=relative(actual_end,origin),
                    payload_mbps=tx['bytes']*8/duration/1e6 if duration>0 else None),
        network=dict(unique_delivered=received, send_success_minus_received=lost,
                     loss_ratio=lost/sent if lost is not None and sent else None,
                     startup_missing_seq_prefix=startup_prefix,
                     post_start_missing=lost-startup_prefix if startup_prefix is not None else None,
                     sequence_evidence='per-attempt log' if complete_log else ('contiguous sent IDs inferred from zero send errors' if exact else None),
                     sender_window_delivery=window_delivery or None,
                     duplicates=value(rx,'duplicates'), reordered=value(rx,'reordered'),
                     mean_delay_s=value(rx,'mean_delay_s'),
                     delay_distribution_s=distribution([r['delay_s'] for r in arrivals if 'delay_s' in r])),
        admission=dict(first_delivery_s=relative(first,origin),
                       request_to_first_delivery_s=first-scheduled if None not in (first,scheduled) else None),
        receiver_max_interarrival_s=value(rx,'max_interarrival_s'),
        delivery_gap=delivery_gaps(times,windows))


def media_arrivals(run, receiver):
    arrivals = rows(run/'seq_arrivals.jsonl')
    last = value(receiver,'last_packet_monotonic')
    if not arrivals or last is None or receiver.get('header_invalid') or receiver.get('packets') != len(arrivals):
        return []
    first = last-arrivals[-1]['t']
    return [dict(row, monotonic=first+row['t']) for row in arrivals]


def packet_times(pcap, require_srh):
    identities = {}
    for packet in packets(pcap):
        payload = packet['payload']
        if (require_srh and not packet['srh']) or len(payload)<seqproto.HEADER_BYTES:
            continue
        version, flags, session, seq, length, stream, reserved = seqproto.HEADER.unpack_from(payload)
        if version==seqproto.VERSION and flags==reserved==0 and stream==seqproto.STREAM_MEDIA and length>0:
            key = (session,seq,length)
            # A repeated identity cannot be assigned to a unique visit.
            identities[key] = None if key in identities else packet['timestamp']
    return identities


def path_first_delivery(run, branch, arrivals, after, origin, *, clock=None, before=None):
    wall_ns = value(clock, 'wall_time_ns')
    uncertainty_ns = value(clock, 'wall_mapping_uncertainty_ns')
    if wall_ns is None or uncertainty_ns is None or origin is None or not arrivals:
        return None
    source = run/'media_tx.pcap'
    core = run/(branch+'.pcap')
    if not source.is_file() or not core.is_file():
        return None
    tx = packet_times(source, False)
    routed = packet_times(core, True)
    wall_origin = wall_ns / 1e9
    margin = uncertainty_ns / 1e9 + 1e-6  # Include classic pcap timestamp precision.
    end = before if before is not None else math.inf
    result = None
    for row in arrivals:
        key = (row['session'],row['seq'],row['len'])
        sent, crossed = tx.get(key), routed.get(key)
        if sent is None or crossed is None:
            continue
        received = row['monotonic'] - origin
        if (after + margin <= sent-wall_origin and sent <= crossed
                and crossed-wall_origin < end-margin
                and crossed-wall_origin <= received+margin and after <= received < end):
            result = received if result is None else min(result,received)
    return result


def media_wire_windows(run, tx, origin, windows):
    """Time TX capture using first recorded send on the same host."""
    if not windows or origin is None or tx.get('first_send') is None:
        return None
    sides = [run/f'media_{side}.pcap' for side in ('tx','rx')]
    if not all(p.is_file() for p in sides):
        return None
    captures = [[(p['timestamp'],seqproto.parse(p['payload'])) for p in packets(path)] for path in sides]
    sent, received = captures
    if not sent or len(sent)!=tx.get('sent') or any(
            header is None or header['session']!=tx.get('session') for side in captures for _,header in side):
        return None
    identity = lambda header: (header['seq'],header['payload'])
    seen = {identity(h) for _,h in received}
    if len({h['seq'] for _,h in sent})!=len(sent):
        return None
    anchor = tx['first_send'] - sent[0][0] - origin
    results={}
    for key,(left,right) in windows.items():
        cohort=[h for t,h in sent if left<=t+anchor<=right]
        results[key]=dict(captured_tx=len(cohort), missing_at_rx_capture=sum(identity(h) not in seen for h in cohort))
    return dict(clock='TX pcap aligned approximately to first sender monotonic timestamp',windows=results)


def last_or_none(items):
    return items[-1] if items else None


def digest(path):
    if not path.is_file():
        return None
    sha=hashlib.sha256()
    with path.open('rb') as f:
        for block in iter(lambda:f.read(1048576),b''):
            sha.update(block)
    return sha.hexdigest()


def summarize(run):
    manifest = read_json(run/'manifest.json')
    config = manifest.get('config',{})
    events = rows(run/'events.jsonl')
    clock = next((e for e in events if e['event']=='experiment_clock_started'),None)
    scheduled = next((e for e in events if e['event']=='media_scheduled'),None)
    origin = value(clock,'monotonic_origin_s')
    if origin is None and scheduled and config.get('duration') is not None:
        origin = scheduled['start_at']-config['duration']*.05
    # The controller used a setup clock before resetting its experiment origin.
    # Route/probe/restore events below are emitted on the experiment clock.
    control_types = {'install_requested','install_failed','probe_started','probe_failed','probe_timeout',
        'probe_result_expired','route_activated','media_policy_activated','no_candidate','link_down',
        'link_interface_up_observed','link_config_restored','link_interface_up','link_up_verified',
        'recovery_udp_started','catalog_lookup','catalog_k_short','no_topology_path',
        'emergency_recompute','forecast_window_empty','telemetry_pending','probe_setup_failed',
        'route_invalidated','execution_event','fault_resolved','p4_policy_configured'}
    timeline = [e for e in events if e['event'] in control_types]
    timeline.sort(key=lambda e:e['t'])
    by_type = defaultdict(list)
    for e in timeline:
        by_type[e['event']].append(e)
    windows={}
    switches = []
    receiver = read_json(run/'receiver_status.json') or {}
    arrivals = media_arrivals(run,receiver)
    activations = by_type['media_policy_activated']
    for index,e in enumerate(activations):
        end = activations[index+1]['t'] if index+1<len(activations) else None
        activated = next((r for r in by_type['route_activated'] if r.get('flow')==1
                          and r.get('branch')==e.get('branch') and e['t']<=r['t']
                          and (end is None or r['t']<end)),None)
        if value(activated,'reason') not in ('pre_switch','reactive'):
            continue
        before = [p for p in by_type['probe_started'] if p.get('flow')==1 and p.get('branch')==e.get('branch') and p['t']<=e['t']]
        requests = [p for p in by_type['install_requested'] if p.get('flow')==1 and p.get('branch')==e.get('branch') and p['t']<=e['t']]
        switches.append(dict(branch=e['branch'], reason=activated['reason'],
                      install_requested_s=value(last_or_none(requests),'t'), probe_started_s=value(last_or_none(before),'t'),
                      policy_activated_s=e['t'], next_policy_activation_s=end,
                      first_receipt_on_new_path_s=path_first_delivery(
                          run,e['branch'],arrivals,e['t'],origin,clock=clock,before=end)))
        windows['media_switch_'+str(len(switches))]=(e['t']-1,e['t']+1)
    for event in ('link_down','link_config_restored','link_up_verified'):
        point = value(last_or_none(by_type[event]),'t')
        if point is not None:
            windows[event] = (point-1,point+1)
    flows = [summarize_flow(run,str(i),'foreground',origin,windows) for i in range(1,7)]
    flows.extend(summarize_flow(run,'_'+stem,kind,origin,windows) for stem,kind in
                 [('bg','background'),('recovery','recovery_diagnostic')])
    for flow in flows:
        if flow['kind']!='foreground' or not flow.get('admission'):
            continue
        fid=int(flow['name'])
        flow['admission']['events']=[e for e in timeline if e.get('flow')==fid]
    tx = read_json(run/'seq_send_stats.json') or {}
    media_gate = read_json(run/'media_acceptance.json') or {}
    wire = media_gate.get('network_evidence') or read_json(run/'media_evidence.json') or {}
    delivered = receiver.get('packets_delivered')
    rx_count = wire.get('rx_datagrams')
    media_sent = tx.get('sent')
    app_missing = media_sent-delivered if None not in (media_sent,delivered) else None
    media_times = [row['monotonic']-origin for row in arrivals] if origin is not None else []
    link_samples=defaultdict(lambda:defaultdict(list))
    for sample in rows(run/'metrics.jsonl'):
        for link in sample.get('links',[]):
            values=link_samples[link['node']+'→'+link['neighbor']]
            for key in ('utilization','queue_delay_estimate_s','queue_drop_ratio'):
                if link.get(key) is not None:
                    values[key].append(link[key])
    complete = {k: {metric:distribution(v) for metric,v in values.items()} for k,values in link_samples.items()}
    control_cycles = [e['elapsed_s'] for e in events if e['event']=='control_cycle']
    restored = value(last_or_none(by_type['link_config_restored']),'t')
    verified = value(last_or_none(by_type['link_up_verified']),'t')
    bg = [relative(row['t'],origin) for row in rows(run/'rx_bg.jsonl')] if origin is not None else []
    recovery = read_json(run/'recovery.json')
    return dict(schema='srv6-p2-v1',run=run.name,manifest=manifest,
        clock=dict(origin_monotonic_s=origin, wall_time_ns=value(clock,'wall_time_ns'),
                   wall_mapping_uncertainty_ns=value(clock,'wall_mapping_uncertainty_ns'),
                   source='recorded' if clock else ('media schedule minus configured start fraction' if origin is not None else 'unavailable')),
        traffic=flows, link_samples=complete, control=dict(cycle_s=distribution(control_cycles),
            cycles_over_1s=sum(x>1 for x in control_cycles)),
        switch=dict(timeline=timeline, media=switches, observation_windows_s=windows,
                    media_wire_window_delivery=media_wire_windows(run,tx,origin,windows)),
        recovery=dict(evidence=recovery, interface_up_observed_s=value(last_or_none(by_type['link_interface_up_observed']),'t'),
            config_restored_s=restored, probe_verified_s=verified,
            diagnostic_first_delivery_s=next((f.get('admission',{}).get('first_delivery_s') for f in flows if f['kind']=='recovery_diagnostic'),None),
            background_first_delivery_after_config_s=min((t for t in bg if t>=restored),default=None) if restored is not None else None),
        media=dict(demand=dict(scheduled_start_s=relative(value(scheduled,'start_at'),origin),
                              scheduled_end_s=relative(value(scheduled,'end_at'),origin)),
            sender=dict(sent=media_sent, send_errors=tx.get('send_errors'), errno=tx.get('error_types'),header_bytes=tx.get('header_bytes'),
                        added_wire_bytes=tx.get('overhead_bytes'),payload_bytes=tx.get('bytes_payload'), packets_per_s=tx.get('pps')),
            raw_arrival=dict(pcap_tx=wire.get('tx_datagrams'),pcap_rx=rx_count,
                missing_at_receiver_capture=wire.get('tx_not_observed_at_receiver'),
                first_delivery_s=min(media_times,default=None),
                delivery_gap=delivery_gaps(media_times,windows), sequence_discontinuities=value(wire.get('rx_seq'),'seq_gaps'),
                reordered_arrivals=sum(row['seq']<max_seq for row,max_seq in arrival_order(arrivals))
                   if arrivals and len({r['session'] for r in arrivals})==1 and all(r['seq']<seqproto.HALF for r in arrivals) else None),
            application=dict(delivered=delivered, sent_minus_delivered=app_missing,
                receiver_arrival_minus_delivered=receiver.get('packets',0)-delivered if delivered is not None else None,
                late_dropped=value(receiver.get('reorder'),'late_dropped'), queue_dropped=receiver.get('queue_dropped'),
                reorder=receiver.get('reorder')),
            videos=media_gate.get('videos'), hashes={n:digest(run/n) for n in ('ref.ts','media_raw.ts','socket_received.ts','reordered.ts','rec.ts')},
            passed=media_gate.get('passed'), failed_checks=[k for k,v in media_gate.get('checks',{}).items() if not v],
            shutdown=read_json(run/'media_shutdown.json'), player=dict(status='not_measured')))


def arrival_order(arrivals):
    highest = -1
    for row in arrivals:
        yield row,highest
        highest = max(highest,row['seq'])


def display(v):
    if v is None:
        return '未测'
    return f'{v:.6f}' if isinstance(v,float) else str(v)


def reports(summary, out):
    network=['# 网络与控制报告','',f"实验 `{summary['run']}` · `{summary['manifest'].get('status')}`",'',
       '| 流 | 类型 | 计划 | 尝试 | 发送成功 | 发送失败 | 接收 | 启动缺失前缀 | 启动后缺失 | 建流至首包（秒） |',
       '|---|---|---:|---:|---:|---:|---:|---:|---:|---:|']
    for f in summary['traffic']:
        data = [f['name'],f['kind'],value(f.get('demand'),'planned_packets'),
            value(f.get('sender'),'attempted'),value(f.get('sender'),'sent'),value(f.get('sender'),'errors'),
            value(f.get('network'),'unique_delivered'),value(f.get('network'),'startup_missing_seq_prefix'),
            value(f.get('network'),'post_start_missing'),value(f.get('admission'),'request_to_first_delivery_s')]
        network.append('| '+' | '.join(map(display,data))+' |')
    network.extend(['','流量角色、逐方向链路状态、控制周期和故障时间线见 summary.json。'])
    network.extend(['','| 事件 | 流 | 分支 | 实验相对时间（秒） |',
                    '|---|---|---|---:|'])
    for event in summary['switch']['timeline']:
        network.append('| '+' | '.join(map(display,[event['event'],event.get('flow'),event.get('branch'),event['t']]))+' |')
    m=summary['media']
    media=['# 媒体报告','',f"实验 `{summary['run']}` · 既有媒体验收 {display(m['passed'])}",'',
       f"- 抓包发／收 {display(m['raw_arrival']['pcap_tx'])}／{display(m['raw_arrival']['pcap_rx'])}。",
       f"- 应用交付 {display(m['application']['delivered'])}，迟到丢弃 {display(m['application']['late_dropped'])}，发送成功减应用交付 {display(m['application']['sent_minus_delivered'])}。",
       f"- 失败项 {', '.join(m['failed_checks']) or ('无' if m['passed'] else '无可判定记录')}。",
       '- 浏览器首帧、卡顿和恢复未测。','',
       '| 媒体视图 | 视频帧 | PTS 跨度（秒） | ffprobe 退出码 | ffprobe 有错误输出 |',
       '|---|---:|---:|---:|---|']
    for name,v in (m['videos'] or {}).items():
        media.append('| '+' | '.join(map(display,[name,v.get('frames'),v.get('span_s'),
            v.get('ffprobe_returncode'), bool(v['stderr'].strip()) if 'stderr' in v else None]))+' |')
    decoded = (m['videos'] or {}).get('playlist.m3u8',{}).get('av_decode') or {}
    media.extend(['', f"HLS 音视频完整解码退出码 {display(decoded.get('returncode'))}，"
                  f"错误输出 {display(bool(decoded['stderr']) if 'stderr' in decoded else None)}。"])
    (out/'network.md').write_text('\n'.join(network)+'\n',encoding='utf-8')
    (out/'media.md').write_text('\n'.join(media)+'\n',encoding='utf-8')


def main():
    ap=argparse.ArgumentParser(description=__doc__)
    ap.add_argument('--runs',required=True,type=Path)
    ap.add_argument('--out',required=True,type=Path)
    args=ap.parse_args()
    runs=sorted({p.parent for p in args.runs.rglob('manifest.json')})
    if not runs:
        raise SystemExit('No runs with manifest.json')
    args.out.mkdir(parents=True,exist_ok=False)
    index=[]
    for run in runs:
        summary=summarize(run)
        relative_dir=run.relative_to(args.runs)
        out=args.out/relative_dir
        out.mkdir(parents=True,exist_ok=True)
        (out/'summary.json').write_text(json.dumps(summary,ensure_ascii=False,indent=2,allow_nan=False),encoding='utf-8')
        (out/'manifest.json').write_text(json.dumps(summary['manifest'],ensure_ascii=False,indent=2),encoding='utf-8')
        (out/'timeline.json').write_text(json.dumps(dict(clock=summary['clock'],**summary['switch'],
                                                   recovery=summary['recovery']),ensure_ascii=False,indent=2),encoding='utf-8')
        reports(summary,out)
        index.append(dict(run=str(relative_dir),status=summary['manifest'].get('status'),
                          media_passed=summary['media']['passed'],failed_checks=summary['media']['failed_checks'],
                          application_missing=summary['media']['application']['sent_minus_delivered']))
    (args.out/'index.json').write_text(json.dumps(index,indent=2),encoding='utf-8')
    print(f'Reported {len(index)} runs in {args.out}')


if __name__=='__main__':
    main()
