"""Forty routed namespaces on the existing pair of SRv6 branches."""
from multidomain import DOMAIN_OF, FAILURE, INGRESS_SOURCE, OFF_PATH, PATHS, SID_MAP, DomainMediaLab, hops


def expanded_topology():
    domains=dict(DOMAIN_OF)
    paths={}
    delays={}
    count=0
    for branch,path in PATHS.items():
        expanded=[path[0]]
        # Keep cross-domain interfaces in place. Split four intra-domain edges.
        subdivisions=iter((4,3,4,3))
        for left,right in hops(path):
            segment=[left]
            if domains[left]==domains[right]:
                for _ in range(next(subdivisions)):
                    count+=1
                    name=f'x{count:02d}'
                    domains[name]=domains[left]
                    segment.append(name)
            segment.append(right)
            delay=5/(len(segment)-1)
            for a,b in hops(segment):
                delays[a,b]=delays[b,a]=delay
            expanded.extend(segment[1:])
        paths[branch]=tuple(expanded)
    return domains,paths,delays


DOMAINS, PATHS_40, DELAYS = expanded_topology()


class FortyRouterLab(DomainMediaLab):
    paths=PATHS_40
    domain_of=DOMAINS
    domain_nodes={d:tuple(n for n,owner in DOMAINS.items() if owner==d)
                  for d in DomainMediaLab.domain_nodes}
    sid_map={**SID_MAP,**{n:f'fd00:{0x200+int(n[1:]):x}::a' for n in DOMAINS if n.startswith('x')}}
    topology_version='p5-four-domains-40-v1'
    nodes=('src',*DOMAINS,'dst')
    edges=(('src','r0'),*(edge for path in PATHS_40.values() for edge in hops(path)),
           OFF_PATH,('r4','dst'))
    telemetry_nodes=tuple(DOMAINS)
    capture_snaplen=512

    def edge_capacity(self,a,b):
        if (a,b)==OFF_PATH:
            return self.transit_bps
        if a in self.paths:
            path=self.paths[a]
            if b==path[path.index(a)+1]:
                return self.transit_bps
        return 100_000_000

    def edge_delay_ms(self,a,b):
        return DELAYS.get((a,b),5)

    def restore_boundary_routes(self):
        left,right=FAILURE
        self.configure_end_x(left,right)
        self.route(left,'fdff:2::/64',right)
        self.route(right,'fdff:1::/64',left)
        self.route(right,INGRESS_SOURCE+'/128',left)


def domain_lab_type(routers):
    return {12:DomainMediaLab,40:FortyRouterLab}[routers]
