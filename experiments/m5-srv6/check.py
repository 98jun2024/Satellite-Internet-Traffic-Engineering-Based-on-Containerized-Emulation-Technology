import argparse,json
from pathlib import Path
def check(folder):
    get=lambda n:json.loads((folder/n).read_text())
    manifest=get('manifest.json');media=get('media_acceptance.json');f0=get('f0.json')
    gates=dict(completed=manifest['status']=='completed',f0=f0['passed'],media=media['passed'],
        no_media_bypass=sum(media['network_evidence']['core_media_srh_counts'].values())>0)
    if manifest['config']['scenario']!='E1':
        gates['recovery']=get('recovery.json')['passed']
        events=[json.loads(l) for l in (folder/'events.jsonl').read_text().splitlines()]
        down=min(e['t'] for e in events if e['event']=='link_down')
        pre=[e for e in events if e['event']=='route_activated' and e.get('reason')=='pre_switch']
        gates['pre_switch']=bool(pre and max(e['t'] for e in pre)<down)
        policies=[e for e in events if e['event']=='media_policy_activated' and e['t']<down]
        gates['media_migrated_before_down']=any(e['branch']!='r1' for e in policies)
        if manifest['config']['fail_install']:gates['injected_failure_seen']=any(e['event']=='install_failed' for e in events)
    return dict(run=folder.name,passed=all(gates.values()),checks=gates)
if __name__=='__main__':
    ap=argparse.ArgumentParser();ap.add_argument('folder');ap.add_argument('--prefix',required=True);a=ap.parse_args();results=[]
    for folder in sorted(Path(a.folder).iterdir()):
        if folder.is_dir() and folder.name.startswith(a.prefix):
            try:results.append(check(folder))
            except Exception as e:results.append(dict(run=folder.name,passed=False,error=str(e)))
    result=dict(passed=len(results)==2 and all(r['passed'] for r in results),runs=results)
    out=Path(a.folder)/(a.prefix+'_acceptance.json');out.write_text(json.dumps(result,indent=2));print(json.dumps(result,indent=2))
    if not result['passed']:raise SystemExit(1)
