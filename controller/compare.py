#!/usr/bin/env python3
import argparse,csv,json
from pathlib import Path
ap=argparse.ArgumentParser();ap.add_argument('folder');ap.add_argument('--prefix',default='');a=ap.parse_args()
rows=[]
for folder in sorted(Path(a.folder).iterdir()):
    if not folder.is_dir() or not folder.name.startswith(a.prefix):continue
    if not (folder/'manifest.json').exists() or not (folder/'summary.json').exists():continue
    m=json.loads((folder/'manifest.json').read_text());s=json.loads((folder/'summary.json').read_text())
    flows=[r for r in s['flows'] if 'error' not in r];sent=sum(r['sent'] for r in flows);received=sum(r['received'] for r in flows)
    rows.append(dict(run=folder.name,status=m['status'],scenario=m['config']['scenario'],strategy=m['config']['strategy'],
        sent_packets=sent,received_packets=received,loss_ratio=(sent-received)/sent if sent else None,
        flows_with_results=len(flows),pre_switches=s['pre_switches'],reactive_switches=s['reactive_switches'],
        foreground_send_errors=s.get('foreground_total',{}).get('send_errors'),
        background_send_errors=(s.get('bg') or {}).get('send_errors'),
        background_received=(s.get('bg') or {}).get('received'),
        recovery_passed=(s.get('recovery_acceptance') or {}).get('passed'),
        control_overruns=s.get('control_overruns'),probe_timeouts=s.get('probe_timeouts')))
out=Path(a.folder)/('comparison_'+(a.prefix or 'all')+'.csv')
if not rows:raise SystemExit('No matching completed or failed run records')
with out.open('w',newline='',encoding='utf-8-sig') as f:
    w=csv.DictWriter(f,fieldnames=rows[0]);w.writeheader();w.writerows(rows)
print(out)
