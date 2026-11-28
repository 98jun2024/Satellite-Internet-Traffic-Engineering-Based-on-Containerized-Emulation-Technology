#!/usr/bin/env python3
"""Real IPv6 UDP traffic with sequence numbers; all namespaces share one clock."""
import argparse,json,socket,struct,time,signal,collections,math
from pathlib import Path
HEADER=struct.Struct('!IQ'); running=True
def stop(*_):
    global running
    running=False
def main():
    ap=argparse.ArgumentParser(); ap.add_argument('mode',choices=['send','receive'])
    ap.add_argument('--address',default='::'); ap.add_argument('--port',type=int,default=9000)
    ap.add_argument('--duration',type=float,default=120); ap.add_argument('--rate',type=float,default=900000)
    ap.add_argument('--size',type=int,default=1000); ap.add_argument('--out',required=True)
    ap.add_argument('--start-at',type=float);ap.add_argument('--stop-at',type=float)
    a=ap.parse_args(); signal.signal(signal.SIGTERM,stop); signal.signal(signal.SIGINT,stop)
    sock=socket.socket(socket.AF_INET6,socket.SOCK_DGRAM); sock.settimeout(.2)
    scheduled_start=a.start_at if a.start_at is not None else time.monotonic()
    deadline=a.stop_at if a.stop_at is not None else scheduled_start+a.duration
    while running and time.monotonic()<scheduled_start:time.sleep(max(0,min(.05,scheduled_start-time.monotonic())))
    start=time.monotonic(); count=0; errors=0; seqs=set();error_types=collections.Counter();buckets={};first=None
    reordered=0; duplicates=0; highest=-1; delay_sum=0.; max_gap=0.; last=None; total=0
    path=Path(a.out); path.parent.mkdir(parents=True,exist_ok=True)
    with path.with_suffix('.jsonl').open('w') as log:
        if a.mode=='receive':
            sock.bind((a.address,a.port)); print('READY',flush=True)
            while running and time.monotonic()<deadline:
                try: data,_=sock.recvfrom(65535)
                except socket.timeout: continue
                now=time.monotonic(); seq,ns=HEADER.unpack(data[:HEADER.size])
                if seq in seqs: duplicates+=1; continue
                seqs.add(seq); reordered+=int(seq<highest); highest=max(highest,seq)
                delay=(time.monotonic_ns()-ns)/1e9; delay_sum+=delay
                if last is not None: max_gap=max(max_gap,now-last)
                last=now;first=now if first is None else first; count+=1; total+=len(data)
                log.write(json.dumps(dict(t=now,seq=seq,delay_s=delay,bytes=len(data)))+'\n')
        else:
            interval=a.size*8/a.rate; nxt=start; seq=0
            while running and time.monotonic()<deadline:
                wait=nxt-time.monotonic()
                if wait>0: time.sleep(min(wait,.05)); continue
                data=HEADER.pack(seq,time.monotonic_ns())+bytes(a.size-HEADER.size)
                attempted_at = time.monotonic()
                bucket=buckets.setdefault(int(attempted_at),dict(attempts=0,sent=0,errors=0));bucket['attempts']+=1
                errno = None
                success = True
                try: sock.sendto(data,(a.address,a.port)); count+=1; total+=len(data);bucket['sent']+=1
                except OSError as e: success=False;errno=e.errno;errors+=1;error_types[str(errno)]+=1;bucket['errors']+=1
                log.write(json.dumps(dict(t=attempted_at,seq=seq,sent=success,errno=errno,bytes=len(data)))+'\n')
                seq+=1; nxt+=interval
                # Do not convert a scheduling pause into an unbounded artificial burst.
                if nxt<time.monotonic()-.05: nxt=time.monotonic()
    path.write_text(json.dumps(dict(mode=a.mode,start=start,end=time.monotonic(),scheduled_start=scheduled_start,scheduled_end=deadline,
        planned_packets=math.ceil(max(0,deadline-scheduled_start)*a.rate/(a.size*8)-1e-6) if a.mode=='send' else None,
        attempts=count+errors if a.mode=='send' else None,error_types=dict(error_types),send_buckets=buckets,first_receive=first,packets=count,
        bytes=total,send_errors=errors,duplicates=duplicates,reordered=reordered,
        mean_delay_s=delay_sum/count if count and a.mode=='receive' else None,
        max_interarrival_s=max_gap,last_receive=last),indent=2))
if __name__=='__main__': main()
