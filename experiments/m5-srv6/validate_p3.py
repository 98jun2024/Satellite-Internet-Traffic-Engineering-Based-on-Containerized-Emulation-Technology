#!/usr/bin/env python3
"""Verify P3 path mapping and domain aggregation with isolated live traffic."""
import argparse
import copy
import json
import signal
import sys
import time
from pathlib import Path

from evidence import packets
from media import ROOT
from multidomain import DOMAIN_OF, HOT_EDGE, OFF_PATH, PATHS, DomainMediaLab, descriptor, hops
from lab import DEST, preflight


TRAFFIC = ROOT/'controller/traffic.py'
PATH_PORT = 9503


def write(path, data):
    path.write_text(json.dumps(data, indent=2), encoding='utf-8')


def path_proof(lab):
    captures={}
    for a,b in lab.edges:
        # Capture on the receiving side of each listed forward edge.
        pcap=lab.out/f'hop_{a}_{b}.pcap'
        proc=lab.spawn(['tcpdump','-n','-U','--immediate-mode','-s','0','-i',lab.interfaces[b,a],'-w',pcap,'ip6'],b,
                       f'path_cap_{a}_{b}')
        captures[a,b]=(pcap,proc)
    time.sleep(.5)
    code=('import socket,sys,time\n'
          's=socket.socket(socket.AF_INET6,socket.SOCK_DGRAM)\n'
          'for i in range(6):\n'
          ' s.sendto(("P3:"+sys.argv[2]+":"+str(i)).encode(),(sys.argv[1],9503))\n'
          ' time.sleep(.025)\n')
    # Keep a real listener open to prevent port-unreachable noise in the probe.
    listener=lab.spawn([sys.executable,'-c',
        'import socket,time; s=socket.socket(socket.AF_INET6,socket.SOCK_DGRAM); s.bind(("::",9503)); time.sleep(20)'],
        'dst','path_listener')
    time.sleep(.2)
    if listener.poll() is not None:
        raise RuntimeError('P3 path listener failed')
    for i,branch in enumerate(PATHS,1):
        lab.install(i,branch)
        lab.run([sys.executable,'-c',code,DEST(i),branch],'src')
    time.sleep(1)
    for _,proc in captures.values():
        if proc.poll() is not None:
            raise RuntimeError('P3 path capture exited early')
        proc.terminate()
        proc.wait(timeout=5)
    listener.terminate()
    listener.wait(timeout=5)

    result={}
    for branch,path in PATHS.items():
        expected=hops(('src',*path,'dst'))
        sid_list=descriptor(branch,30)['sids']
        ids={f'P3:{branch}:{i}'.encode() for i in range(6)}
        details=[]
        for edge,(pcap,_) in captures.items():
            seen=[p for p in packets(pcap,PATH_PORT) if p['payload'] in ids]
            if edge not in expected:
                consistent=not seen
            elif edge[0]=='src' or edge[1]=='dst':
                consistent=len(seen)==6 and {p['payload'] for p in seen}==ids and all(not p['srh'] for p in seen)
            else:
                remaining=len(path)-2-list(zip(path,path[1:])).index(edge)
                consistent=(len(seen)==6 and {p['payload'] for p in seen}==ids and
                    all(p['segments']==sid_list and p['segments_left']==remaining for p in seen))
            details.append(dict(edge=edge,expected=edge in expected,packets=len(seen),
                                segments_left=sorted({p['segments_left'] for p in seen}),passed=consistent))
        result[branch]=dict(candidate=descriptor(branch,30),observations=details,
                            passed=all(d['passed'] for d in details))
    write(lab.out/'path_acceptance.json',result)
    if not all(p['passed'] for p in result.values()):
        raise RuntimeError('P3 path differs from configured SID/physical mapping')
    return result


def sample(lab, seconds):
    start=time.monotonic()
    while time.monotonic()-start<seconds:
        lab.sample(time.monotonic()-lab.t0)
        time.sleep(.25)
    return copy.deepcopy(lab.latest_aggregate)


def policy_table(lab, fail_soon=False):
    candidates=lab.candidate_routes(30)
    if fail_soon:
        candidates[0]['end']=13
    return {mode:(choice['branch'] if choice else None) for mode in 'ABCD'
            for choice in [lab.select(mode,candidates,10,5)]}


def hotspot(lab, label, edge, port):
    src,dst=edge
    address=lab.ip[dst,src]
    rx=lab.spawn([sys.executable,TRAFFIC,'receive','--address',address,'--port',port,
        '--duration','14','--out',lab.out/(label+'_rx.json')],dst,label+'_rx')
    deadline=time.monotonic()+3
    while time.monotonic()<deadline:
        if 'READY' in (lab.out/(label+'_rx.log')).read_text():
            break
        if rx.poll() is not None:
            raise RuntimeError('Hotspot receiver exited')
        time.sleep(.05)
    else:
        raise RuntimeError('Hotspot receiver timed out')
    tx=lab.spawn([sys.executable,TRAFFIC,'send','--address',address,'--port',port,
        '--rate','4800000','--duration','7','--out',lab.out/(label+'_tx.json')],src,label+'_tx')
    measured=sample(lab,4.5)
    choices=policy_table(lab)
    if tx.wait(timeout=7)!=0:
        raise RuntimeError('Hotspot sender failed')
    time.sleep(.2)
    rx.terminate()
    if rx.wait(timeout=5)!=0:
        raise RuntimeError('Hotspot receiver failed')
    sent=json.loads((lab.out/(label+'_tx.json')).read_text())['packets']
    received=json.loads((lab.out/(label+'_rx.json')).read_text())['packets']
    domain=DOMAIN_OF[src]
    maximum=measured[domain]['maximum_link']
    on_path={(node,peer) for node,peer in hops(PATHS['r1'])}
    path_scores=[r['phi'] for r in measured[domain]['samples'] if (r['node'],r['neighbor']) in on_path]
    passed=(sent>0 and received>0 and maximum is not None and (maximum['node'],maximum['neighbor'])==edge
            and measured[domain]['phi']==maximum['phi'] and maximum['utilization']>.5 and
            choices==dict(A='r1',B='r2',C='r1',D='r2') and
            (edge in on_path or max(path_scores,default=0)<maximum['phi']/4))
    return dict(edge=edge,on_candidate_path=edge in on_path,domain=domain,
                domains=measured,policy_choices=choices,sent=sent,received=received,
                traversed_local_max_phi=max(path_scores,default=None),passed=passed)


def main():
    parser=argparse.ArgumentParser(description=__doc__)
    parser.add_argument('--out',type=Path,required=True)
    parser.add_argument('--prefix',default='s6pthree')
    args=parser.parse_args()
    preflight()
    args.out.mkdir(parents=True,exist_ok=False)
    lab=DomainMediaLab(args.out,args.prefix,ROOT/'assets/test_fixed_30s.mp4',transit_bps=6_000_000)
    def stop(*_):
        raise KeyboardInterrupt
    signal.signal(signal.SIGTERM,stop)
    try:
        lab.build()
        lab.f0()
        write(lab.out/'topology.json',dict(**lab.topology_metadata(),
              candidates=lab.candidate_routes(30)))
        path_proof(lab)
        lab.start_agents()
        baseline=sample(lab,3)
        stable=policy_table(lab)
        approaching=policy_table(lab,fail_soon=True)
        positive=hotspot(lab,'on_path_hotspot',HOT_EDGE,9581)
        sample(lab,2.5)
        negative=hotspot(lab,'off_path_hotspot',OFF_PATH,9582)
        coverage=all(len(a['missing'])==0 and a['measured_egresses']==a['expected_egresses']
                     for phase in (baseline,positive['domains'],negative['domains']) for a in phase.values())
        passed=(coverage and stable==dict(A='r1',B='r1',C='r1',D='r1') and
                approaching==dict(A='r1',B='r1',C='r2',D='r2') and
                positive['passed'] and negative['passed'])
        verdict=dict(passed=passed,full_egress_coverage=coverage,quiet_choices=stable,
                     imminent_failure_choices=approaching,baseline=baseline,positive=positive,negative=negative)
        write(lab.out/'hotspot_acceptance.json',verdict)
        print(json.dumps(dict(passed=passed,coverage=coverage,quiet=stable,predicted=approaching,
                 positive=positive['policy_choices'],negative=negative['policy_choices'])))
        if not passed:
            raise SystemExit('P3 aggregate or policy acceptance failed')
    finally:
        lab.cleanup()


if __name__=='__main__':
    main()
