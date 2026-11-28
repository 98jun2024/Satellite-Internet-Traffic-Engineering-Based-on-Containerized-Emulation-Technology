#!/usr/bin/env python3
"""Linux namespaces + real SRv6. No simulation fallback; Python standard library."""
import argparse,csv,heapq,html,json,os,platform,re,shutil,signal,subprocess,sys,time,hashlib
from pathlib import Path
ROOT=Path(__file__).resolve().parent
VERSION='2.0-recovery-async'
NODES=['src','r0','r1','r2','r3','r4','dst']
EDGES=[('src','r0'),('r0','r1'),('r1','r4'),('r0','r2'),('r2','r4'),('r0','r3'),('r3','r4'),('r4','dst')]
SID={f'r{i}':f'fd00:{i+1}::a' for i in range(1,5)}
SOURCE='fdff:1::1'; DEST=lambda i:f'fdff:2::{i:x}'

def routes():
    """Dijkstra order on unit edges, enumerate loop-free candidates for this small graph."""
    adj={n:[] for n in NODES}
    for a,b in EDGES: adj[a].append(b); adj[b].append(a)
    heap=[(0,('r0',))]; out=[]
    while heap and len(out)<3:
        cost,p=heapq.heappop(heap)
        if p[-1]=='r4': out.append(list(p)); continue
        for n in sorted(adj[p[-1]]):
            if n not in p and n not in ('src','dst'): heapq.heappush(heap,(cost+1,p+(n,)))
    return out

def choose(strategy,candidates,phi,now,need):
    valid=[p for p in candidates if p['up'] and (strategy in 'AB' or p['end']>=now+need)]
    if not valid:return None
    return min(valid,key=lambda p:((sum(phi.get(n,0) for n in p.get('domains',p['nodes'])) if strategy in 'BD' else p.get('base_cost',len(p['nodes']))),p['branch']))

def metric(now,previous,capacity):
    if previous is None:return None
    dt=now['t']-previous['t']; sent=now['bytes']-previous['bytes']; drops=now['drops']-previous['drops']; packets=now['packets']-previous['packets']
    if dt<=0 or min(sent,drops,packets)<0:return None
    u=sent*8/dt/capacity; loss=drops/(packets+drops) if packets+drops else 0
    delay=now['backlog']*8/capacity
    return dict(utilization=u,queue_delay_estimate_s=delay,queue_drop_ratio=loss,
                phi=.5*min(1,u)+.3*min(1,delay/.1)+.2*loss)

class Lab:
    nodes=NODES
    edges=EDGES
    branch_names=('r1','r2','r3')
    failure_label='r1-r4'
    telemetry_nodes=('r0','r1','r2','r3','r4')

    def __init__(self,out,prefix):
        if not re.fullmatch(r's6[a-z0-9]{3,8}',prefix): raise ValueError('prefix must match s6[a-z0-9]{3,8}')
        self.out=Path(out).resolve(); self.out.mkdir(parents=True,exist_ok=True); self.prefix=prefix
        self.procs=[]; self.created=[]; self.files=[]; self.cmdlog=(self.out/'commands.jsonl').open('w',buffering=1)
        self.events=(self.out/'events.jsonl').open('w',buffering=1); self.t0=time.monotonic()
        self.interfaces={}; self.ip={}; self.capacity={}; self.previous={}; self.phi={}; self.readers={}; self.last_sample={}
        for i,(a,b) in enumerate(self.edges,1):
            self.interfaces[a,b]=f'p{i}'; self.interfaces[b,a]=f'p{i}'
            self.ip[a,b]=f'fd10:{i:x}::1'; self.ip[b,a]=f'fd10:{i:x}::2'
            cap=self.edge_capacity(a,b)
            self.capacity[a,b]=cap; self.capacity[b,a]=cap

    def edge_capacity(self,a,b):
        return 6_000_000 if a in ['r1','r2','r3'] and b=='r4' else 100_000_000

    def edge_delay_ms(self,a,b):
        return 5

    def candidate_routes(self,duration):
        return [dict(nodes=p,branch=p[1],up=True,end=duration,sids=[SID[p[1]],SID['r4']]) for p in routes()]

    def topology_metadata(self):
        return dict(nodes=self.nodes,edges=self.edges,domains={n:n for n in self.nodes if n.startswith('r')})

    def verify_recovery(self,t0,up_at,ready):
        return check_recovery(self.out,t0,up_at,ready)

    def select(self,strategy,candidates,now,need):
        return choose(strategy,candidates,self.phi,now,need)
    def ns(self,n):return self.prefix+'-'+n
    def event(self,event,**kw):self.events.write(json.dumps(dict(t=time.monotonic()-self.t0,event=event,**kw))+'\n')
    def run(self,args,node=None,check=True,timeout=10):
        argv=(['ip','netns','exec',self.ns(node)] if node else [])+list(map(str,args))
        p=subprocess.run(argv,capture_output=True,text=True,timeout=timeout)
        self.cmdlog.write(json.dumps(dict(t=time.monotonic(),argv=argv,returncode=p.returncode,stdout=p.stdout,stderr=p.stderr))+'\n')
        if check and p.returncode:raise RuntimeError(' '.join(argv)+'\n'+p.stderr)
        return p
    def spawn(self,args,node,name):
        stream=(self.out/(name+'.log')).open('w'); self.files.append(stream)
        p=subprocess.Popen(['ip','netns','exec',self.ns(node)]+list(map(str,args)),stdout=stream,stderr=subprocess.STDOUT,start_new_session=True)
        self.procs.append(p);return p
    def build_links(self):
        existing=self.run(['ip','netns','list']).stdout.splitlines()
        if any(line.split()[0] in [self.ns(n) for n in self.nodes] for line in existing):raise RuntimeError('Namespace name already exists; choose another --prefix')
        for n in self.nodes:
            self.run(['ip','netns','add',self.ns(n)]);self.created.append(n)
            self.save_ownership()
            self.run(['sysctl','-qw','net.ipv6.conf.all.forwarding=1','net.ipv6.conf.default.forwarding=1',
                      'net.ipv6.conf.all.accept_dad=0','net.ipv6.conf.default.accept_dad=0',
                      'net.ipv6.conf.all.seg6_enabled=1','net.ipv6.conf.default.seg6_enabled=1'],n)
            self.run(['ip','link','set','lo','up'],n)
        for i,(a,b) in enumerate(self.edges,1):
            # Both ends born inside owned namespace; no temporary host interface.
            temp=f'peer{i}';dev=self.interfaces[a,b]
            self.run(['ip','link','add',dev,'type','veth','peer','name',temp],a)
            self.run(['ip','link','set',temp,'netns',self.ns(b)],a)
            self.run(['ip','link','set',temp,'name',dev],b)
            for x,y in [(a,b),(b,a)]:
                self.run(['ip','link','set',dev,'mtu','2000','up'],x)
                self.run(['ip','-6','addr','add',self.ip[x,y]+'/64','dev',dev,'nodad'],x)
                self.run(['sysctl','-qw',f'net.ipv6.conf.{dev}.seg6_enabled=1'],x)
                delay=f'{self.edge_delay_ms(x,y):g}ms'
                self.run(['tc','qdisc','add','dev',dev,'root','handle','1:','netem','limit','100','delay',delay,'rate',str(self.capacity[x,y])+'bit'],x)
                self.run(['ethtool','-K',dev,'gro','off','gso','off','tso','off'],x,check=False)

    def build(self):
        self.build_links()
        self.run(['ip','-6','addr','add',SOURCE+'/128','dev','lo','nodad'],'src')
        self.run(['ip','-6','addr','add','fd00:1::1/128','dev','lo','nodad'],'r0')
        self.run(['ip','sr','tunsrc','set','fd00:1::1'],'r0')
        for i in list(range(1,7))+list(range(101,107))+[190,250,251]:
            self.run(['ip','-6','addr','add',DEST(i)+'/128','dev','lo','nodad'],'dst')
        self.route('src','fdff:2::/64','r0')
        self.route('r0','fdff:1::/64','src')
        for branch in ['r1','r2','r3']:
            self.route('r0',SID[branch]+'/128',branch)
            self.run(['ip','-6','route','add',SID[branch]+'/128','encap','seg6local','action','End.X','nh6',self.ip['r4',branch],'dev',self.interfaces[branch,'r4']],branch)
            self.route(branch,'fdff:2::/64','r4');self.route(branch,'fdff:1::/64','r0')
            self.route(branch,'fd00:1::1/128','r0')
        self.run(['ip','-6','route','add',SID['r4']+'/128','encap','seg6local','action','End.DX6','nh6',self.ip['dst','r4'],'dev',self.interfaces['r4','dst']],'r4')
        self.route('r4','fdff:2::/64','dst');self.route('r4','fdff:1::/64','r2')
        self.route('r4','fd00:1::1/128','r2');self.route('dst','fdff:1::/64','r4')
        self.route('dst','fd00:1::1/128','r4')
        self.event('network_created',namespaces=[self.ns(n) for n in self.created])
    def save_ownership(self):
        data=dict(controller_pid=os.getpid(),namespaces={self.ns(n):os.stat('/var/run/netns/'+self.ns(n)).st_ino for n in self.created})
        tmp=self.out/'ownership.tmp';tmp.write_text(json.dumps(data));tmp.replace(self.out/'ownership.json')
    def route(self,node,prefix,neighbor):
        self.run(['ip','-6','route','replace',prefix,'via',self.ip[neighbor,node],'dev',self.interfaces[node,neighbor]],node)
    def install(self,i,branch):
        self.run(['ip','-6','route','replace',DEST(i)+'/128','encap','seg6','mode','encap','segs',SID[branch]+','+SID['r4'],
                  'dev',self.interfaces['r0',branch]],'r0')
    def probe(self,i,branch):
        self.install(100+i,branch)
        return self.run(['ping','-6','-n','-c','1','-W','1','-I',SOURCE,DEST(100+i)],'src',check=False,timeout=3).returncode==0
    def begin_probe(self,i,branch,reason,inject_timeout=False):
        self.install(100+i,branch)
        args=([sys.executable,'-c','import time; time.sleep(10)'] if inject_timeout else
              ['ping','-6','-n','-c','2','-i','0.2','-W','1','-w','2','-I',SOURCE,DEST(100+i)])
        proc=self.spawn(args,'src',f'probe_{i}_{time.monotonic_ns()}')
        task=dict(proc=proc,flow=i,branch=branch,reason=reason,start=time.monotonic(),deadline=time.monotonic()+2.5)
        self.event('probe_started',flow=i,branch=branch,reason=reason,injected_timeout=inject_timeout)
        return task
    def poll_probe(self,task):
        code=task['proc'].poll()
        if code is None and time.monotonic()<task['deadline']:return None
        if code is None:
            try:os.killpg(task['proc'].pid,signal.SIGTERM)
            except ProcessLookupError:pass
            self.event('probe_timeout',flow=task['flow'],reason=task['reason']);return False
        return code==0
    def capture(self):
        for node in ['r1','r2','r3','r4']:
            self.spawn(['tcpdump','-n','-U','-s','256','-i',self.interfaces[node,'r0'] if node!='r4' else self.interfaces['r4','dst'],
                        '-w',self.out/(node+'.pcap'),'ip6'],node,'capture_'+node)
        time.sleep(.4)
    def f0(self):
        results=[]
        for i,branch in enumerate(self.branch_names,1):
            ok=self.probe(i,branch);self.event('F0_path_probe',branch=branch,success=ok);results.append(ok)
        if not all(results):raise RuntimeError('F0 candidate-path ping failed; inspect commands.jsonl')
        return results
    def start_agents(self):
        for n in self.telemetry_nodes:
            path=self.out/(n+'_telemetry.jsonl')
            self.spawn([sys.executable,ROOT/'agent.py','--node',n,'--out',path],n,'agent_'+n)
    def sample(self,t):
        values=[];phi={};ages={}
        for n in self.telemetry_nodes:
            path=self.out/(n+'_telemetry.jsonl')
            if n not in self.readers:
                if not path.exists():continue
                self.readers[n]=path.open()
            reader=self.readers[n];latest=None
            while True:
                pos=reader.tell();line=reader.readline()
                if not line:break
                if not line.endswith('\n'):reader.seek(pos);break
                latest=json.loads(line)
            if latest:
                self.last_sample[n]=latest['t']
                for it in latest['interfaces']:
                    neighbor=next((b for (a,b),dev in self.interfaces.items()
                                   if a==n and dev==it['interface']),None)
                    if neighbor is None:
                        continue
                    q=next((q for q in (it.get('qdisc') or []) if q.get('handle')=='1:'),None)
                    if q is None or not all(k in q for k in ['bytes','packets','drops','backlog']):
                        self.event('telemetry_incomplete',node=n,interface=it['interface']);continue
                    key=(n,neighbor);now=dict(t=latest['t'],**{k:q[k] for k in ['bytes','packets','drops','backlog']})
                    m=metric(now,self.previous.get(key),self.capacity[key]);self.previous[key]=now
                    if m:values.append(dict(node=n,neighbor=neighbor,sample_monotonic_s=latest['t'],**m));phi[n]=max(phi.get(n,0),m['phi'])
            age=time.monotonic()-self.last_sample.get(n,0);ages[n]=age
            if age>3:self.event('telemetry_stale',node=n,age_s=age)
        aggregate=self.aggregate_links(values,phi)
        with (self.out/'metrics.jsonl').open('a') as f:f.write(json.dumps(dict(t=t,phi=self.phi,ages=ages,links=values,**aggregate))+'\n')

    def aggregate_links(self,values,phi):
        self.phi.update(phi)
        return {}
    def link_state(self,up):
        for n,b in [('r1','r4'),('r4','r1')]:self.run(['ip','link','set',self.interfaces[n,b],'up' if up else 'down'],n)
        if up:
            self.event('link_interface_up_observed',link='r1-r4')
            for n,b in [('r1','r4'),('r4','r1')]:
                dev=self.interfaces[n,b];addr=self.ip[n,b]
                self.run(['ip','-6','addr','replace',addr+'/64','dev',dev,'nodad'],n)
                self.run(['ip','-6','route','replace',addr.split('::')[0]+'::/64','dev',dev,'proto','kernel'],n)
                self.run(['sysctl','-qw',f'net.ipv6.conf.{dev}.seg6_enabled=1'],n)
            self.route('r1','fdff:2::/64','r4')
            self.run(['ip','-6','route','replace',SID['r1']+'/128','encap','seg6local','action','End.X','nh6',self.ip['r4','r1'],'dev',self.interfaces['r1','r4']],'r1')
            self.event('link_config_restored',link='r1-r4')
        self.event('link_interface_up' if up else 'link_down',link='r1-r4')
    def dump(self,label='final'):
        for n in self.nodes:
            data={k:self.run(cmd,n,check=False).stdout for k,cmd in dict(addresses=['ip','-6','-j','addr','show'],routes=['ip','-6','route','show'],links=['ip','-s','-j','link','show'],qdisc=['tc','-s','-j','qdisc','show']).items()}
            (self.out/(n+'_'+label+'_state.json')).write_text(json.dumps(data,indent=2))
    def stop_processes(self):
        for p in self.procs:
            if p.poll() is None:os.killpg(p.pid,signal.SIGTERM)
        for p in self.procs:
            try:p.wait(timeout=3)
            except subprocess.TimeoutExpired:os.killpg(p.pid,signal.SIGKILL);p.wait()
        for f in self.files:f.close()
        self.procs=[];self.files=[]
    def cleanup(self):
        self.stop_processes()
        for f in self.readers.values():f.close()
        for n in reversed(self.created):self.run(['ip','netns','del',self.ns(n)],check=False)
        self.created=[];self.cmdlog.close();self.events.close()

def cleanup_abandoned(out):
    """Only delete recorded namespace handles if their inode still matches."""
    record=json.loads((Path(out)/'ownership.json').read_text())
    try:os.kill(record['controller_pid'],0)
    except ProcessLookupError:pass
    else:raise RuntimeError('Recorded controller PID is alive; stop it normally first (PID reuse also requires manual review).')
    for name,inode in record['namespaces'].items():
        if not re.fullmatch(r's6[a-z0-9]{3,8}-(src|dst|r[0-4]|[amez][12]|x(?:0[1-9]|1[0-9]|2[0-8]))',name):raise RuntimeError('Invalid ownership record')
        path=Path('/var/run/netns')/name
        if not path.exists():continue
        if path.stat().st_ino!=inode:raise RuntimeError('Namespace was replaced; refusing cleanup: '+name)
        p=subprocess.run(['ip','netns','pids',name],capture_output=True,text=True,check=True)
        for pid in p.stdout.split():
            try:os.kill(int(pid),signal.SIGTERM)
            except ProcessLookupError:pass
        subprocess.run(['ip','netns','del',name],check=True)
    print('Recorded abandoned namespaces cleaned.')

def prepare_experiment(lab,a):
    lab.build();lab.capture();f0=lab.f0();lab.start_agents()
    for i in range(1,7):
        lab.spawn([sys.executable,ROOT/'traffic.py','receive','--address',DEST(i),'--port',9000+i,'--duration',a.duration+30,'--out',lab.out/f'rx{i}.json'],'dst',f'rx{i}')
    lab.spawn([sys.executable,ROOT/'traffic.py','receive','--address',DEST(250),'--duration',a.duration+30,'--out',lab.out/'rx_bg.json'],'dst','rx_bg')
    lab.spawn([sys.executable,ROOT/'traffic.py','receive','--address',DEST(251),'--port',9251,'--duration',a.duration+30,'--out',lab.out/'rx_recovery.json'],'dst','rx_recovery')
    time.sleep(1)
    for i in range(1,7):
        if 'READY' not in (lab.out/f'rx{i}.log').read_text():raise RuntimeError(f'Receiver {i} not ready')
    for name in ['rx_bg','rx_recovery']:
        if 'READY' not in (lab.out/(name+'.log')).read_text():raise RuntimeError(name+' not ready')
    before_ns = time.monotonic_ns()
    wall_ns = time.time_ns()
    after_ns = time.monotonic_ns()
    lab.t0 = (before_ns + after_ns) / 2e9
    lab.event('experiment_clock_started', monotonic_origin_s=lab.t0, wall_time_ns=wall_ns,
              wall_mapping_uncertainty_ns=(after_ns-before_ns+1)//2)
    return f0


FLOW_START = {i:f for i,f in enumerate([.05,.10,.22,.32,.40,.44],1)}


def launch_traffic(lab,a,background_end=.73,declared_lifetime=None):
    duration=a.duration
    # Launch senders independently of admission/probe success; count unsatisfied demand explicitly.
    for i,fraction in FLOW_START.items():
        start=lab.t0+fraction*duration
        end=lab.t0+duration*.9
        if declared_lifetime is not None:
            end=min(end,start+declared_lifetime)
        lab.spawn([sys.executable,ROOT/'traffic.py','send','--address',DEST(i),'--port',9000+i,'--rate',a.rate,
                   '--start-at',start,'--stop-at',end,'--out',lab.out/f'tx{i}.json'],'src',f'tx{i}')
    if a.scenario in ['E1','E3'] and not getattr(a,'no_background',False):
        lab.spawn([sys.executable,ROOT/'traffic.py','send','--address',DEST(250),'--rate',4000000,
                   '--start-at',lab.t0+duration*.18,'--stop-at',lab.t0+duration*background_end,'--out',lab.out/'tx_bg.json'],'r1','tx_bg')


def experiment(lab,a):
    f0=prepare_experiment(lab,a)
    current={};pending={};last_control=-1;down=False;restored=False;recovery_started=False;recovery_ready=False;recovery_retry=0
    duration=a.duration;lead=min(5,duration/12);horizon=min(10,duration/6);down_at=duration*.5;up_at=duration*2/3
    actual_down=down_at-a.prediction_error
    launch_traffic(lab,a)
    candidates=lab.candidate_routes(duration)
    for candidate in candidates:
        if 'valid_intervals_s' in candidate and a.scenario!='E1' and candidate['branch']=='r1':
            candidate['valid_intervals_s']=[[0,down_at],[up_at,duration]]
    snapshots=[]
    for j in range(6):
        t=duration*j/6
        snapshots.append(dict(id=j,start=t,end=duration*(j+1)/6,candidates=[dict(p,up=not(a.scenario!='E1' and p['branch']=='r1' and down_at<=t<up_at)) for p in candidates]))
    (lab.out/'topology.json').write_text(json.dumps(dict(**lab.topology_metadata(),snapshots=snapshots,
        windows={lab.failure_label:[[0,down_at],[up_at,duration]] if a.scenario!='E1' else [[0,duration]]},H=horizon,lead=lead),indent=2))
    if hasattr(lab,'start_media'):lab.start_media(a)
    while (t:=time.monotonic()-lab.t0)<duration:
        if a.scenario!='E1' and not down and t>=actual_down:lab.link_state(False);down=True
        if down and not recovery_started and t>=up_at:
            lab.link_state(True);recovery_started=True
            lab.dump('after_restore')
        if recovery_started and not restored and 90 not in pending and t>=recovery_retry:
            pending[90]=lab.begin_probe(90,'r1','recovery')
        for p in candidates:
            p['up']=not(p['branch']=='r1' and down and not restored)
            p['end']=down_at if a.scenario!='E1' and p['branch']=='r1' and t<down_at else duration
        poll_start=time.monotonic()
        for i,task in list(pending.items()):
            ok=lab.poll_probe(task)
            if ok is None:continue
            del pending[i];branch=task['branch'];reason=task['reason']
            if not ok:
                lab.event('probe_failed',flow=i,branch=branch,reason=reason,old_retained=current.get(i))
                if i==90:recovery_retry=t+1
                continue
            if i==90:
                restored=True;recovery_ready=True
                lab.event('link_up_verified',link=lab.failure_label)
                lab.install(251,'r1')
                lab.spawn([sys.executable,ROOT/'traffic.py','send','--address',DEST(251),'--port',9251,'--rate',100000,
                           '--duration',min(3,max(.5,duration-t-1)),'--out',lab.out/'tx_recovery.json'],'src','tx_recovery')
                lab.event('recovery_udp_started',branch='r1')
                continue
            choice=next(p for p in candidates if p['branch']==branch)
            now=time.monotonic()-lab.t0
            if now>=duration*.9 or not choice['up'] or (a.strategy in 'CD' and choice['end']<now+min(horizon,duration*.9-now)):
                lab.event('probe_result_expired',flow=i,branch=branch);continue
            lab.install(i,branch);current[i]=branch
            lab.event('route_activated',flow=i,branch=branch,reason=reason,latency_s=time.monotonic()-task['start'],sids=choice['sids'])
        lab.event('probe_poll_cycle',elapsed_s=time.monotonic()-poll_start,pending=len(pending))
        if int(t)!=last_control:
            last_control=int(t);lab.sample(t)
            for i,fraction in FLOW_START.items():
                if t<fraction*duration or t>=duration*.9:continue
                if i in pending:continue
                old=current.get(i);live=old is not None and next(p['up'] for p in candidates if p['branch']==old)
                pre=bool(a.strategy in 'CD' and old=='r1' and a.scenario!='E1' and t<down_at and down_at-t<=lead)
                if old and live and not pre:continue
                reason='new' if old is None else ('pre_switch' if pre else 'reactive')
                pool=[p for p in candidates if not(pre and p['branch']==old)]
                choice=lab.select(a.strategy,pool,t,min(horizon,max(0,duration*.9-t)))
                if choice is None:lab.event('no_candidate',flow=i,reason=reason,old_live=live);continue
                branch=choice['branch'];begin=time.monotonic();lab.event('install_requested',flow=i,branch=branch,reason=reason)
                if a.fail_install and pre and not getattr(lab,'injected',False):
                    lab.injected=True;lab.event('install_failed',flow=i,reason='injected',old_retained=old);continue
                injected=a.probe_timeout_once and reason!='new' and not getattr(lab,'timeout_injected',False)
                if injected:lab.timeout_injected=True
                pending[i]=lab.begin_probe(i,branch,reason,inject_timeout=injected)
            lab.event('control_cycle',elapsed_s=time.monotonic()-lab.t0-t)
        time.sleep(.05)
    finish_network(lab,f0)
    if a.scenario!='E1':
        recovery=lab.verify_recovery(lab.t0,up_at,recovery_ready)
        (lab.out/'recovery.json').write_text(json.dumps(recovery,indent=2))
        if not recovery['passed']:raise RuntimeError('Recovery acceptance failed; inspect recovery.json')


def finish_network(lab,f0):
    time.sleep(1);lab.dump();lab.stop_processes()
    if hasattr(lab,'finish_media'):lab.finish_media()
    srh={}
    for n in lab.branch_names:
        p=lab.run(['tcpdump','-n','-r',str(lab.out/(n+'.pcap')),'-c','1','ip6','protochain','43'],check=False)
        srh[n]=p.returncode==0 and bool(p.stdout.strip())
    f0_result=dict(candidate_pings=f0,srh_captured=srh,passed=all(f0) and all(srh.values()),
                   scope='real SRv6 candidate probes and SRH capture')
    (lab.out/'f0.json').write_text(json.dumps(f0_result,indent=2))
    if not f0_result['passed']:raise RuntimeError('SRH capture validation failed; inspect pcap/logs')
    for i in range(1,7):
        tx=lab.out/f'tx{i}.json';rx=lab.out/f'rx{i}.json'
        if not tx.exists() or not rx.exists():raise RuntimeError(f'Flow {i} missing traffic results')
        if json.loads(tx.read_text())['packets']==0 or json.loads(rx.read_text())['packets']==0:
            raise RuntimeError(f'Flow {i} did not deliver UDP; inspect route/capture/traffic logs')
    lab.event('six_udp_flows_verified')

def check_recovery(out,t0,up_at,probe_verified):
    out=Path(out);routes_text=json.loads((out/'r1_final_state.json').read_text())['routes']
    r4_state=json.loads((out/'r4_final_state.json').read_text())
    has_routes=all(s in routes_text for s in ['fd00:2::a','End.X','fdff:2::/64','fd10:3::/64']) and 'fd10:3::/64' in r4_state['routes']
    def has_addr(node,ip):
        state=json.loads((out/(node+'_final_state.json')).read_text())
        return any(a.get('local')==ip for link in json.loads(state.get('addresses','[]')) for a in link.get('addr_info',[]))
    addresses=has_addr('r1','fd10:3::1') and has_addr('r4','fd10:3::2')
    rx_path=out/'rx_recovery.json';tx_path=out/'tx_recovery.json'
    rx=json.loads(rx_path.read_text()) if rx_path.exists() else {};tx=json.loads(tx_path.read_text()) if tx_path.exists() else {}
    udp_ok=tx.get('packets',0)>0 and rx.get('packets',0)>0
    bg=None
    if (out/'tx_bg.json').exists():
        received=0
        with (out/'rx_bg.jsonl').open() as f:
            for line in f:
                if line.strip() and json.loads(line)['t']>t0+up_at+1:received+=1
        bg=dict(received_after_restore_grace=received,passed=received>0)
    return dict(passed=bool(probe_verified and has_routes and addresses and udp_ok and (bg is None or bg['passed'])),
        probe_verified=probe_verified,routes_present=has_routes,addresses_present=addresses,
        restored_path_udp=dict(sent=tx.get('packets'),received=rx.get('packets'),passed=udp_ok),background=bg)

def traffic_stats(tx,rx):
    sent=tx['packets'];received=rx['packets'];errors=tx['send_errors'];attempts=tx.get('attempts') or sent+errors
    planned=tx.get('planned_packets');first=rx.get('first_receive');last=rx.get('last_receive')
    return dict(sent=sent,received=received,network_lost=sent-received,loss_ratio=(sent-received)/sent if sent else None,
        attempts=attempts,planned_packets=planned,send_errors=errors,
        attempt_undelivered_ratio=(attempts-received)/attempts if attempts else None,
        planned_delivery_ratio=received/planned if planned else None,
        scheduler_unsent=max(0,planned-attempts) if planned is not None else None,
        goodput_mbps=rx['bytes']*8/max(.001,tx['end']-tx['start'])/1e6,
        mean_delay_s=rx['mean_delay_s'],max_interarrival_s=rx['max_interarrival_s'],reordered=rx['reordered'],
        startup_to_first_delivery_s=max(0,first-tx.get('scheduled_start',tx['start'])) if first is not None else None,
        tail_unavailable_s=max(0,tx.get('scheduled_end',tx['end'])-last) if last is not None else None)

def report(out):
    out=Path(out);flows=[]
    for i in range(1,7):
        paths=[out/f'{prefix}{i}.json' for prefix in ['tx','rx']]
        if not all(p.exists() for p in paths):flows.append(dict(flow=i,error='missing sender/receiver result'));continue
        tx,rx=[json.loads(p.read_text()) for p in paths]
        flows.append(dict(flow=i,**traffic_stats(tx,rx)))
    events=[json.loads(s) for s in (out/'events.jsonl').read_text().splitlines()] if (out/'events.jsonl').exists() else []
    summary=dict(flows=flows,pre_switches=sum(e['event']=='route_activated' and e.get('reason')=='pre_switch' for e in events),
        reactive_switches=sum(e['event']=='route_activated' and e.get('reason')=='reactive' for e in events),
        no_candidate_events=sum(e['event']=='no_candidate' for e in events))
    summary['version']=VERSION
    for group in ['bg','recovery']:
        paths=[out/f'{prefix}_{group}.json' for prefix in ['tx','rx']]
        summary[group]=traffic_stats(*[json.loads(p.read_text()) for p in paths]) if all(p.exists() for p in paths) else None
    def total(group):
        fs=[f for f in group if f and 'error' not in f];sent=sum(f['sent'] for f in fs);received=sum(f['received'] for f in fs);attempts=sum(f['attempts'] for f in fs)
        return dict(sent=sent,received=received,network_lost=sent-received,send_errors=sum(f['send_errors'] for f in fs),
            loss_ratio=(sent-received)/sent if sent else None,attempt_undelivered_ratio=(attempts-received)/attempts if attempts else None)
    summary['foreground_total']=total(flows);summary['foreground_plus_background']=total(flows+[summary['bg']])
    summary['probe_timeouts']=sum(e['event']=='probe_timeout' for e in events)
    summary['control_overruns']=sum(e['event']=='control_cycle' and e['elapsed_s']>1 for e in events)
    summary['max_probe_poll_s']=max((e['elapsed_s'] for e in events if e['event']=='probe_poll_cycle'),default=0)
    recovery_path=out/'recovery.json';summary['recovery_acceptance']=json.loads(recovery_path.read_text()) if recovery_path.exists() else None
    (out/'summary.json').write_text(json.dumps(summary,indent=2))
    headings=['flow','sent','received','network_lost','loss_ratio','attempts','planned_packets','send_errors','attempt_undelivered_ratio','planned_delivery_ratio','scheduler_unsent','goodput_mbps','mean_delay_s','max_interarrival_s','reordered','startup_to_first_delivery_s','tail_unavailable_s','error']
    with (out/'summary.csv').open('w',newline='') as f:
        w=csv.DictWriter(f,fieldnames=headings);w.writeheader();w.writerows(flows)
    table='<tr>'+''.join('<th>'+k+'</th>' for k in headings)+'</tr>'
    for r in flows:table+='<tr>'+''.join('<td>'+html.escape(str(r.get(k,'')))+'</td>' for k in headings)+'</tr>'
    content='<!doctype html><meta charset="utf-8"><title>SRv6 实验结果</title><style>body{font:16px sans-serif;margin:36px}table{border-collapse:collapse}td,th{border:1px solid #aaa;padding:8px}</style>'
    content+='<h1>Linux SRv6 实验结果</h1><p>真实 UDP 收发统计；交付间隔不是视频冻结。时延使用同一宿主的单调时钟。表格丢失率不包含 sendto 失败；失败单独记录。</p>'
    content+=f'<p>预切换 {summary["pre_switches"]} 次；被动切换 {summary["reactive_switches"]} 次；无候选 {summary["no_candidate_events"]} 次。</p><table>{table}</table>'
    for title,key in [('前景与背景合计','foreground_plus_background'),('背景业务','bg'),('恢复验收','recovery_acceptance')]:
        content+='<h2>'+title+'</h2><pre>'+html.escape(json.dumps(summary[key],ensure_ascii=False,indent=2))+'</pre>'
    content+='<p>业务按计划时刻启动，不等待建路成功。send_errors为本机发送失败，network_lost为发送成功但未交付；attempt_undelivered_ratio同时计入两者，scheduler_unsent单列调度未发送量。恢复诊断流不计入主业务总量。请检查manifest、f0及recovery验收，失败运行仍会生成部分报告。</p>'
    (out/'report.html').write_text(content,encoding='utf-8')

def preflight():
    if platform.system()!='Linux':raise RuntimeError('This project requires Linux; no simulation fallback.')
    missing=[x for x in ['ip','tc','ping','tcpdump','sysctl','ethtool'] if not shutil.which(x)]
    if missing:raise RuntimeError('Missing packages/tools: '+','.join(missing))
    if os.geteuid()!=0:raise RuntimeError('Run with sudo; network namespaces require root.')
    if not Path('/proc/sys/net/ipv6/conf/default/seg6_enabled').exists():raise RuntimeError('Kernel SRv6 support missing')
    return dict(kernel=platform.release(),python=sys.version,tools={x:shutil.which(x) for x in ['ip','tc','tcpdump']})

def main():
    ap=argparse.ArgumentParser();ap.add_argument('command',choices=['preflight','run','report','cleanup'])
    ap.add_argument('--strategy',choices=list('ABCD'),default='D');ap.add_argument('--scenario',choices=['E1','E2','E3'],default='E3')
    ap.add_argument('--duration',type=float,default=120);ap.add_argument('--rate',type=float,default=900000)
    ap.add_argument('--prediction-error',type=float,default=0);ap.add_argument('--fail-install',action='store_true')
    ap.add_argument('--probe-timeout-once',action='store_true',help='inject one non-initial probe timeout to test event-loop responsiveness')
    ap.add_argument('--prefix',default='s6demo');ap.add_argument('--out',default='runs/latest');a=ap.parse_args()
    if a.command=='report':report(a.out);return
    env=preflight()
    if a.command=='cleanup':cleanup_abandoned(a.out);return
    if a.command=='preflight':print(json.dumps(env,indent=2));return
    if a.duration<20 or a.rate<=0 or not 0<=a.prediction_error<a.duration*.4:raise RuntimeError('duration>=20, rate>0, 0<=prediction-error<0.4*duration required')
    if Path(a.out).exists() and any(Path(a.out).iterdir()):raise RuntimeError('Output directory must be empty; choose another --out')
    lab=Lab(a.out,a.prefix);manifest=dict(version=VERSION,config=vars(a),environment=env,status='running',
        source_sha256={p.name:hashlib.sha256(p.read_bytes()).hexdigest() for p in ROOT.glob('*.py')})
    def interrupted(*_):raise KeyboardInterrupt()
    signal.signal(signal.SIGTERM,interrupted)
    try:
        experiment(lab,a);manifest['status']='completed'
    except BaseException as e:
        manifest['status']='failed';manifest['error']=repr(e);raise
    finally:
        try:lab.cleanup()
        finally:
            (lab.out/'manifest.json').write_text(json.dumps(manifest,indent=2));report(lab.out)
    print('Completed:',lab.out/'report.html')
if __name__=='__main__':main()
