"""Run P4 on the P3 namespace data plane."""
import json
import sys
import time

from lab import DEST, FLOW_START, ROOT, finish_network, launch_traffic, prepare_experiment
from p4_catalog import FLAPPING, build_entry, forecast_end, request_horizon, stable_id, version_at
from scaled_domain import domain_lab_type


def read_plan(path, a):
    catalog=json.loads((path/'catalog.json').read_text())
    design=catalog['design']
    topology=domain_lab_type(getattr(a,'routers',12))
    if (design['duration_s']!=a.duration or design['profile']!=a.p4_profile
            or design['topology']!=topology.topology_version
            or stable_id(design)!=catalog['version']):
        raise ValueError('Catalog does not match the requested duration/profile')
    execution=json.loads((path/'execution.json').read_text())
    if execution['version']!=catalog['version']:
        raise ValueError('Execution and catalog versions differ')
    forecast=None
    if a.strategy in 'CD':
        forecast=json.loads((path/'forecast.json').read_text())
        if forecast['version']!=catalog['version']:
            raise ValueError('Forecast and catalog versions differ')
    return catalog,execution,forecast


class LiveRoutes:
    def __init__(self,lab,catalog):
        self.lab=lab
        self.catalog=catalog
        self.observed_down=set()
        self.version=None
        self.entry=None
        self.recomputed={}

    def query(self,now):
        snapshot=version_at(self.catalog,now)
        state=','.join(sorted(self.observed_down))
        key=(snapshot,state)
        if key==self.version:
            return self.entry
        source='offline_catalog'
        if state in self.catalog['variants']:
            entry=self.catalog['variants'][state]
        else:
            source='emergency_cache'
            if state not in self.recomputed:
                start=time.perf_counter()
                topology=domain_lab_type(self.catalog['design'].get('router_count',12))
                self.recomputed[state]=build_entry(self.observed_down,topology)
                self.lab.event('emergency_recompute', snapshot_version=snapshot,
                    observed_down=sorted(self.observed_down), cost_s=time.perf_counter()-start)
                source='emergency_recompute'
            entry=self.recomputed[state]
        self.version=key
        self.entry=entry
        self.lab.event('catalog_lookup',snapshot_version=snapshot,observed_down=sorted(self.observed_down),
            lookup_source=source,requested_k=entry['requested_k'],available_k=entry['available_k'],
            branches=[row['branch'] for row in entry['candidates']])
        if entry['status']!='ready':
            self.lab.event(entry['status'],snapshot_version=snapshot,observed_down=sorted(self.observed_down),
                           requested_k=entry['requested_k'],available_k=entry['available_k'])
        return entry


def select_route(strategy, routes, now, need, phi, prediction=None):
    candidates=list(routes)
    if not candidates:
        return None,'no_topology_path'
    if prediction is not None and strategy in 'CD':
        candidates=[row for row in candidates if forecast_end(row,prediction,now)>now
                    and forecast_end(row,prediction,now)>=now+need]
        if not candidates:
            return None,'forecast_window_empty'
    if strategy in 'BD':
        candidates=[row for row in candidates if all(d in phi for d in row['domains'])]
        if not candidates:
            return None,'telemetry_pending'
        return min(candidates,key=lambda row:(sum(phi[d] for d in row['domains']),
                    row['base_cost'],row['branch'])),None
    return min(candidates,key=lambda row:(row['base_cost'],row['branch'])),None


class RetryLog:
    def __init__(self,lab):
        self.lab=lab
        self.states={}
        self.counter=0

    def fault(self,flow):
        if flow not in self.states:
            self.counter+=1
            self.states[flow]=dict(fault_id=f'p4-{self.counter:04d}',attempt=0,until=0.)
        return self.states[flow]

    def failed(self,flow,now,event,**details):
        state=self.fault(flow)
        state['attempt']+=1
        wait=min(5., .5*2**min(state['attempt']-1,4))
        state['until']=now+wait
        self.lab.event(event,flow=flow,fault_id=state['fault_id'],attempt=state['attempt'],
                       retry_after_s=wait,**details)

    def ready(self,flow,now):
        return self.states.get(flow,{}).get('until',0)<=now

    def resolved(self,flow):
        if flow in self.states:
            self.lab.event('fault_resolved',flow=flow,fault_id=self.states.pop(flow)['fault_id'])


def experiment_p4(lab,a,plan):
    catalog,execution,forecast=plan
    prediction=forecast['link_intervals_s'] if forecast else None
    live=LiveRoutes(lab,catalog)
    retry=RetryLog(lab)
    f0=prepare_experiment(lab,a)
    topology=dict(**lab.topology_metadata(),snapshots=catalog['snapshots'],catalog_version=catalog['version'],
                  H=a.p4_horizon,lead=a.p4_lead,dwell=a.p4_dwell)
    (lab.out/'topology.json').write_text(json.dumps(topology,indent=2))
    launch_traffic(lab,a,background_end=.9,declared_lifetime=a.p4_remaining)
    lab.start_media(a)
    updates=iter(execution['events'])
    upcoming=next(updates,None)
    active,pending,recovered={}, {}, []
    last_control=-1
    recovery_due=None
    injected_install=injected_probe=False
    expected_recoveries=sum(e['up'] for e in execution['events'])
    lab.event('p4_policy_configured',strategy=a.strategy,catalog_version=catalog['version'],
              forecast_loaded=bool(forecast),known_remaining_s=a.p4_remaining)
    while (now:=time.monotonic()-lab.t0)<a.duration:
        while upcoming is not None and now>=upcoming['t']:
            up=upcoming['up']
            lab.link_state(up)
            # Restored links enter the candidate graph only after the live probe succeeds.
            live.observed_down.add(FLAPPING)
            lab.event('execution_event',link=FLAPPING,up=up,scheduled_s=upcoming['t'])
            if not up:
                for flow,state in active.items():
                    if state['branch']=='r1' and not state.get('invalidated'):
                        for number in ((flow,252) if flow==1 else (flow,)):
                            lab.run(['ip','-6','route','del',DEST(number)+'/128'],'r0',check=False)
                        state['invalidated']=True
                        lab.event('route_invalidated',flow=flow,branch='r1',link=FLAPPING)
            recovery_due=now if up else None
            upcoming=next(updates,None)
        entry=live.query(now)
        by_branch={row['branch']:row for row in entry['candidates']}
        if recovery_due is not None and 90 not in pending and retry.ready(90,now):
            pending[90]=lab.begin_probe(90,'r1','recovery')
        for flow,task in list(pending.items()):
            ok=lab.poll_probe(task)
            if ok is None:
                continue
            del pending[flow]
            branch=task['branch']
            if not ok:
                retry.failed(flow,now,'probe_failed',branch=branch,reason=task['reason'])
                continue
            if flow==90:
                if recovery_due is None:
                    continue
                live.observed_down.remove(FLAPPING)
                recovery_due=None
                recovered.append(time.monotonic()-lab.t0)
                retry.resolved(90)
                lab.event('link_up_verified',link=FLAPPING,recovery_number=len(recovered))
                if len(recovered)==expected_recoveries:
                    lab.install(251,'r1')
                    lab.spawn([sys.executable,ROOT/'traffic.py','send','--address',DEST(251),'--port',9251,
                        '--rate',100000,'--duration',min(3,max(.5,a.duration-now-1)),
                        '--out',lab.out/'tx_recovery.json'],'src','tx_recovery')
                continue
            now=time.monotonic()-lab.t0
            row=next((r for r in live.query(now)['candidates'] if r['branch']==branch),None)
            need=request_horizon(a.p4_horizon,remaining(a,flow,now))
            if (row is None or task['view']!=live.version or remaining(a,flow,now)==0 or
                    (prediction is not None and (forecast_end(row,prediction,now)<=now or
                                                 forecast_end(row,prediction,now)<now+need))):
                retry.failed(flow,now,'probe_result_expired',branch=branch,reason=task['reason'])
                continue
            if a.fail_install and task['reason']=='pre_switch' and not injected_install:
                injected_install=True
                retry.failed(flow,now,'install_failed',branch=branch,reason='injected',
                             old_retained=active.get(flow,{}).get('branch'))
                continue
            try:
                lab.install(flow,branch)
            except RuntimeError as exc:
                old=active.get(flow,{}).get('branch')
                if old in by_branch:
                    lab.install(flow,old)
                else:
                    for number in ((flow,252) if flow==1 else (flow,)):
                        lab.run(['ip','-6','route','del',DEST(number)+'/128'],'r0',check=False)
                    active.pop(flow,None)
                retry.failed(flow,now,'install_failed',branch=branch,reason=str(exc),old_retained=old if old in by_branch else None)
                continue
            applied=time.monotonic()-lab.t0
            live.query(applied)
            active[flow]=dict(branch=branch,activated_s=applied)
            retry.resolved(flow)
            lab.event('route_activated',flow=flow,branch=branch,reason=task['reason'],
                      snapshot_version=live.version[0],probe_snapshot_version=task['view'][0],
                      applied_s=applied,observed_down=sorted(live.observed_down),
                      sids=row['sids'],physical_nodes=row['nodes'],needed_s=need,
                      latency_s=time.monotonic()-task['start'])
        if int(now)!=last_control:
            last_control=int(now)
            started=time.monotonic()
            lab.sample(now)
            entry=live.query(now)
            by_branch={row['branch']:row for row in entry['candidates']}
            for flow,fraction in FLOW_START.items():
                if (now<fraction*a.duration or remaining(a,flow,now)==0
                        or flow in pending or not retry.ready(flow,now)):
                    continue
                old=active.get(flow,{})
                old_branch=old.get('branch')
                current=None if old.get('invalidated') else by_branch.get(old_branch)
                pre=(current is not None and prediction is not None and
                     forecast_end(current,prediction,now)<=now+a.p4_lead and
                     now-old['activated_s']>=a.p4_dwell)
                if current is not None and not pre:
                    if flow in retry.states and old['activated_s']+a.p4_dwell<=now:
                        retry.resolved(flow)
                    continue
                reason='pre_switch' if pre else 'reactive' if old_branch else 'new'
                need=request_horizon(a.p4_horizon,remaining(a,flow,now))
                pool=[row for row in entry['candidates'] if not pre or row['branch']!=old_branch]
                if not pool:
                    status='forecast_window_empty' if pre else entry['status']
                    retry.failed(flow,now,status,old_retained=old_branch if current else None)
                    continue
                row,status=select_route(a.strategy,pool,now,need,lab.phi,prediction)
                if row is None:
                    retry.failed(flow,now,status,required_s=need,old_retained=old_branch if current else None)
                    continue
                branch=row['branch']
                lab.event('install_requested',flow=flow,branch=branch,reason=reason,
                          snapshot_version=live.version[0],known_remaining_s=remaining(a,flow,now))
                timeout=a.probe_timeout_once and reason!='new' and not injected_probe
                injected_probe |= timeout
                try:
                    pending[flow]=lab.begin_probe(flow,branch,reason,inject_timeout=timeout)
                except RuntimeError as exc:
                    retry.failed(flow,now,'probe_setup_failed',branch=branch,reason=str(exc))
                    continue
                pending[flow]['view']=live.version
            lab.event('control_cycle',slot=last_control,started_s=started-lab.t0,
                      elapsed_s=time.monotonic()-started)
        time.sleep(.045)
    finish_network(lab,f0)
    result=lab.verify_recovery(lab.t0,recovered[-1] if recovered else a.duration,
                               len(recovered)==expected_recoveries)
    result['verified_recoveries_s']=recovered
    result['expected_recoveries']=expected_recoveries
    (lab.out/'recovery.json').write_text(json.dumps(result,indent=2))
    if not result['passed']:
        raise RuntimeError('P4 recovery acceptance failed')


def remaining(a,flow,now):
    if a.p4_remaining is None:
        return None
    return max(0.,FLOW_START[flow]*a.duration+a.p4_remaining-now)
