#!/usr/bin/env python3
"""One persistent process per namespace; raw interface and qdisc observations."""
import argparse,json,signal,subprocess,time
from pathlib import Path
running=True
def stop(*_):
    global running
    running=False
def main():
    ap=argparse.ArgumentParser(); ap.add_argument('--out',required=True); ap.add_argument('--node',required=True)
    a=ap.parse_args(); signal.signal(signal.SIGTERM,stop)
    with open(a.out,'w',buffering=1) as out:
        while running:
            begin=time.monotonic(); values=[]
            for p in Path('/sys/class/net').iterdir():
                if p.name=='lo': continue
                try:
                    counts={k:int((p/'statistics'/k).read_text()) for k in ['tx_bytes','tx_packets','tx_dropped']}
                    q=subprocess.run(['tc','-s','-j','qdisc','show','dev',p.name],capture_output=True,text=True,timeout=.7)
                    values.append(dict(interface=p.name,counts=counts,qdisc=json.loads(q.stdout) if q.returncode==0 else None,error=q.stderr))
                except (OSError,ValueError,subprocess.TimeoutExpired) as e:
                    values.append(dict(interface=p.name,error=str(e)))
            out.write(json.dumps(dict(t=time.monotonic(),node=a.node,interfaces=values,collection_s=time.monotonic()-begin))+'\n')
            time.sleep(max(0,1-(time.monotonic()-begin)))
if __name__=='__main__': main()
