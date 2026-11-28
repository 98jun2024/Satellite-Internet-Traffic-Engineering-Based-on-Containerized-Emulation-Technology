#!/usr/bin/env python3
"""Machine-readable targeted acceptance; nonzero exit if a required gate fails."""
import argparse,json
from pathlib import Path
def checks(folder):
    read=lambda name:json.loads((folder/name).read_text())
    m=read('manifest.json');s=read('summary.json');r=read('recovery.json');f=read('f0.json')
    events=[json.loads(line) for line in (folder/'events.jsonl').read_text().splitlines()]
    gates=dict(completed=m['status']=='completed',f0=f['passed'],recovery=r['passed'],six_flows=len(s['flows'])==6 and all(x.get('received',0)>0 for x in s['flows']),
               no_control_overrun=s['control_overruns']==0)
    if m['config']['probe_timeout_once']:
        ts=[e['t'] for e in events if e['event']=='probe_started' and e.get('injected_timeout')]
        te=[e['t'] for e in events if e['event']=='probe_timeout']
        gates['timeout_observed']=bool(ts and te)
        gates['controller_progress_during_timeout']=bool(ts and te and any(e['event']=='control_cycle' and ts[0]<e['t']<te[0] for e in events))
        gates['other_flow_progress_during_timeout']=bool(ts and te and any(e['event']=='route_activated' and ts[0]<e['t']<te[0] for e in events))
    if m['config']['fail_install']:
        failures=[e for e in events if e['event']=='install_failed' and e.get('reason')=='injected']
        gates['failure_injected']=len(failures)==1
        gates['failed_flow_eventually_pre_switched']=bool(failures and any(e['event']=='route_activated' and e.get('reason')=='pre_switch' and e['flow']==failures[0]['flow'] and e['t']>failures[0]['t'] for e in events))
    if m['config']['strategy'] in 'CD':
        downs=[e['t'] for e in events if e['event']=='link_down']
        pres=[e['t'] for e in events if e['event']=='route_activated' and e.get('reason')=='pre_switch']
        gates['pre_switch_before_down']=bool(pres and downs and max(pres)<downs[0])
    return dict(run=folder.name,passed=all(gates.values()),checks=gates)
def main():
    ap=argparse.ArgumentParser();ap.add_argument('folder');ap.add_argument('--prefix',required=True);a=ap.parse_args()
    reports=[]
    for p in sorted(Path(a.folder).iterdir()):
        if p.is_dir() and p.name.startswith(a.prefix):
            try:reports.append(checks(p))
            except Exception as e:reports.append(dict(run=p.name,passed=False,error=str(e)))
    result=dict(passed=len(reports)==3 and all(r['passed'] for r in reports),expected_runs=3,runs=reports)
    out=Path(a.folder)/(a.prefix+'_acceptance.json');out.write_text(json.dumps(result,indent=2));print(out);print(json.dumps(result,indent=2))
    if not result['passed']:raise SystemExit(1)
if __name__=='__main__':main()
