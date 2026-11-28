"""P3 physical forwarding and live domain aggregation for the small SRv6 lab."""
import json
import time

from media import MEDIA_DEST, MediaLab
from lab import DEST, SOURCE, choose

DOMAIN_NODES = {
    'ingress': ('r0','a1','a2'),
    'north': ('r1','m1','e1'),
    'south': ('r2','m2','e2'),
    'egress': ('z1','z2','r4'),
}
DOMAIN_OF = {node: domain for domain,nodes in DOMAIN_NODES.items() for node in nodes}
PATHS = {
    'r1': ('r0','a1','r1','m1','e1','z1','r4'),
    'r2': ('r0','a2','r2','m2','e2','z2','r4'),
}
FAILURE = ('e1','z1')
OFF_PATH = ('r1','e1')
HOT_EDGE = ('r1','m1')
SID_MAP = {node:f'fd00:{0x100+i:x}::a' for i,node in enumerate(DOMAIN_OF,1) if node!='r0'}
INGRESS_SOURCE = 'fd00:1::1'
VERSION = 'p3-four-domains-v1'


def hops(path):
    return list(zip(path,path[1:]))


def owned_edge(source, destination):
    """Each directed egress has one owner, including cross-domain links."""
    return DOMAIN_OF.get(source)


def descriptor(branch, duration, paths=PATHS, domain_of=DOMAIN_OF, sid_map=SID_MAP, version=VERSION):
    path = paths[branch]
    domains = list(dict.fromkeys(domain_of[node] for node in path))
    boundaries = [(a,b) for a,b in hops(path) if domain_of[a] != domain_of[b]]
    return dict(branch=branch, nodes=list(path), domains=domains, boundary_links=boundaries,
                sids=[sid_map[n] for n in path[1:]], base_cost=len(path)-1,
                version=version, valid_intervals_s=[[0,duration]], up=True, end=duration)


class DomainMediaLab(MediaLab):
    paths=PATHS
    domain_of=DOMAIN_OF
    domain_nodes=DOMAIN_NODES
    sid_map=SID_MAP
    topology_version=VERSION
    capture_snaplen=320
    nodes=('src',*DOMAIN_OF,'dst')
    edges=(('src','r0'),*(edge for path in PATHS.values() for edge in hops(path)),
           OFF_PATH,('r4','dst'))
    branch_names=tuple(PATHS)
    failure_label='e1-z1'
    telemetry_nodes=tuple(DOMAIN_OF)

    def __init__(self,*args,transit_bps=12_000_000,**kwargs):
        self.transit_bps=transit_bps
        super().__init__(*args,**kwargs)
        self.link_metrics={}
        self.unavailable=set()
        self.latest_aggregate={}

    def edge_capacity(self,a,b):
        return self.transit_bps if (a,b) in (HOT_EDGE,OFF_PATH,('r2','m2')) else 100_000_000

    def candidate_routes(self,duration):
        return [descriptor(branch,duration,self.paths,self.domain_of,self.sid_map,self.topology_version)
                for branch in self.branch_names]

    def topology_metadata(self):
        directions=[]
        for a,b in self.edges:
            for src,dst in ((a,b),(b,a)):
                owner=self.domain_of.get(src)
                other=self.domain_of.get(dst)
                directions.append(dict(source=src,destination=dst,owner_domain=owner,
                    scope='edge_access' if owner is None or other is None else
                          ('intra_domain' if owner==other else 'cross_domain'),
                    capacity_bps=self.capacity[src,dst], delay_ms=self.edge_delay_ms(src,dst),
                    interface=self.interfaces[src,dst]))
        return dict(nodes=self.nodes,edges=self.edges,domains=self.domain_of,domain_nodes=self.domain_nodes,
                    boundary_nodes={d:sorted({n for a,b in self.edges
                        if a in self.domain_of and b in self.domain_of and self.domain_of[a]!=self.domain_of[b]
                        for n in (a,b) if self.domain_of[n]==d}) for d in self.domain_nodes},
                    version=self.topology_version, directed_links=directions, media_branch_captures=self.branch_names)

    def build(self):
        self.build_links()
        self.run(['ip','-6','addr','add',SOURCE+'/128','dev','lo','nodad'],'src')
        self.run(['ip','-6','addr','add',INGRESS_SOURCE+'/128','dev','lo','nodad'],'r0')
        self.run(['ip','sr','tunsrc','set',INGRESS_SOURCE],'r0')
        for i in list(range(1,7))+list(range(101,107))+[190,250,251,252]:
            self.run(['ip','-6','addr','add',DEST(i)+'/128','dev','lo','nodad'],'dst')
        self.configure_routes()
        self.install(252,'r1')
        self.event('network_created',namespaces=[self.ns(n) for n in self.created])
        self.event('media_bootstrap_policy',branch='r1',destination=MEDIA_DEST)

    def configure_routes(self):
        self.route('src','fdff:2::/64','r0')
        self.route('r0','fdff:1::/64','src')
        for path in self.paths.values():
            self.route('r0',self.sid_map[path[1]]+'/128',path[1])
            for node, next_node in hops(path[1:]):
                self.configure_end_x(node,next_node)
                self.route(node,'fdff:2::/64',next_node)
            for previous,node in hops(path[:-1]):
                self.route(node,'fdff:1::/64',previous)
                self.route(node,INGRESS_SOURCE+'/128',previous)
        self.run(['ip','-6','route','replace',self.sid_map['r4']+'/128','encap','seg6local',
            'action','End.DX6','nh6',self.ip['dst','r4'],'dev',self.interfaces['r4','dst']],'r4')
        self.route('r4','fdff:2::/64','dst')
        return_hop=self.paths['r2'][-2]
        self.route('r4','fdff:1::/64',return_hop)
        self.route('r4',INGRESS_SOURCE+'/128',return_hop)
        self.route('dst','fdff:1::/64','r4')
        self.route('dst',INGRESS_SOURCE+'/128','r4')

    def configure_end_x(self,node,neighbor):
        self.run(['ip','-6','route','replace',self.sid_map[node]+'/128','encap','seg6local',
                  'action','End.X','nh6',self.ip[neighbor,node],
                  'dev',self.interfaces[node,neighbor]],node)

    def restore_boundary_routes(self):
        self.configure_routes()

    def install(self,i,branch):
        path=self.paths[branch]
        sids=','.join(self.sid_map[node] for node in path[1:])
        for flow in (i,252) if i==1 else (i,):
            self.run(['ip','-6','route','replace',DEST(flow)+'/128','encap','seg6','mode','encap',
                     'segs',sids,'dev',self.interfaces['r0',path[1]]],'r0')
        if i==1:
            self.event('media_policy_activated',branch=branch,mirrors_flow=1,destination=MEDIA_DEST)

    def capture(self):
        for node,peer in [('r1','a1'),('r2','a2'),('r4','dst')]:
            self.spawn(['tcpdump','-n','-U','-s',str(self.capture_snaplen),'-i',self.interfaces[node,peer],
                        '-w',self.out/(node+'.pcap'),'ip6'],node,'capture_'+node)
        time.sleep(.4)

    def aggregate_links(self,values,unused_phi):
        observed = time.monotonic()
        for row in values:
            key=(row['node'],row['neighbor'])
            self.link_metrics[key]=(row['sample_monotonic_s'],row)
        self.phi.clear()
        aggregate={}
        for domain in self.domain_nodes:
            keys=[k for k in self.interfaces if self.domain_of.get(k[0])==domain and k not in self.unavailable]
            missing=[]
            fresh=[]
            for key in keys:
                metric=self.link_metrics.get(key)
                if metric is None or observed-metric[0]>3:
                    missing.append(key)
                else:
                    fresh.append(metric[1])
            winner=max(fresh,key=lambda row:row['phi'],default=None)
            if winner is not None and not missing:
                self.phi[domain]=winner['phi']
            aggregate[domain]=dict(phi=self.phi.get(domain), expected_egresses=len(keys),
                measured_egresses=len(fresh), missing=missing, maximum_link=winner,
                samples=fresh)
        self.latest_aggregate=aggregate
        return dict(domain_aggregate=aggregate, unavailable_egresses=sorted(self.unavailable))

    def select(self,strategy,candidates,now,need):
        if strategy in 'BD':
            candidates=[p for p in candidates if all(d in self.phi for d in p['domains'])]
        return choose(strategy,candidates,self.phi,now,need)

    def link_state(self,up):
        a,b=FAILURE
        pairs=(FAILURE,FAILURE[::-1])
        for node,peer in pairs:
            self.run(['ip','link','set',self.interfaces[node,peer],'up' if up else 'down'],node)
        if not up:
            self.unavailable.update(pairs)
            self.event('link_down',link=self.failure_label)
            return
        self.event('link_interface_up_observed',link=self.failure_label)
        for node,peer in pairs:
            device=self.interfaces[node,peer]
            address=self.ip[node,peer]
            self.run(['ip','-6','addr','replace',address+'/64','dev',device,'nodad'],node)
            self.run(['ip','-6','route','replace',address.split('::')[0]+'::/64','dev',device,'proto','kernel'],node)
            self.run(['sysctl','-qw',f'net.ipv6.conf.{device}.seg6_enabled=1'],node)
            self.previous.pop((node,peer),None)
            self.link_metrics.pop((node,peer),None)
        self.restore_boundary_routes()
        self.unavailable.difference_update(pairs)
        self.event('link_config_restored',link=self.failure_label)

    def verify_recovery(self,t0,up_at,ready):
        a,b=FAILURE
        def state(node):
            return json.loads((self.out/(node+'_final_state.json')).read_text())
        addresses = all(any(row.get('local')==self.ip[node,peer] for link in json.loads(state(node)['addresses'])
                         for row in link.get('addr_info',[])) for node,peer in (FAILURE,FAILURE[::-1]))
        routes=all(any(self.sid_map[node] in line and 'End.X' in line and self.ip[peer,node] in line
                       for line in state(node)['routes'].splitlines())
                   for node,peer in hops(self.paths['r1'][1:]))
        def result(name):
            path=self.out/(name+'.json')
            return json.loads(path.read_text()) if path.exists() else {}
        sent, received=(result(name).get('packets') for name in ('tx_recovery','rx_recovery'))
        udp=bool(sent and received==sent)
        bg=None
        if (self.out/'tx_bg.json').exists():
            log=self.out/'rx_bg.jsonl'
            delivered=sum(json.loads(line)['t']>t0+up_at+1 for line in log.read_text().splitlines())
            bg=dict(received_after_restore_grace=delivered,passed=delivered>0)
        return dict(passed=bool(ready and addresses and routes and udp and (bg is None or bg['passed'])),
                    probe_verified=ready, routes_present=routes, addresses_present=addresses,
                    restored_path_udp=dict(sent=sent,received=received,passed=udp),background=bg,
                    physical_link=self.failure_label)
