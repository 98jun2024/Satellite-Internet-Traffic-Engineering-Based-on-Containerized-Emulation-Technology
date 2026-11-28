"""Versioned SRv6 candidate catalogs for the synthetic P3 physical topology."""
import hashlib
import heapq
import json
import math
from bisect import bisect_right

from multidomain import FAILURE, DomainMediaLab, hops
from scaled_domain import domain_lab_type

PROFILES = ('matched', 'early', 'late', 'false-positive', 'missed')
FLAPPING = '-'.join(FAILURE)
SLOT_COUNT = 6
K = 2
MAX_SIMILARITY = .75


def shortest(graph, source, target, removed_nodes=(), removed_edges=()):
    queue = [(0, (source,))]
    seen = set()
    while queue:
        cost, path = heapq.heappop(queue)
        node = path[-1]
        if node in seen:
            continue
        if node == target:
            return path
        seen.add(node)
        for peer, weight in graph.get(node, {}).items():
            if peer not in seen and peer not in removed_nodes and (node, peer) not in removed_edges:
                heapq.heappush(queue, (cost+weight, path+(peer,)))
    return None


def yen(graph, source, target):
    """Yield equal-cost paths deterministically, each without loops."""
    first = shortest(graph, source, target)
    if first is None:
        return
    chosen, queued, alternatives = [], {first}, []
    path = first
    while True:
        yield path
        chosen.append(path)
        for i, spur in enumerate(path[:-1]):
            root = path[:i+1]
            blocked = {(p[i], p[i+1]) for p in chosen if len(p)>i+1 and p[:i+1]==root}
            suffix = shortest(graph, spur, target, root[:-1], blocked)
            if suffix is None:
                continue
            candidate = root[:-1]+suffix
            if candidate not in queued:
                queued.add(candidate)
                heapq.heappush(alternatives, (sum(graph[a][b] for a,b in hops(candidate)),candidate))
        if not alternatives:
            return
        _, path = heapq.heappop(alternatives)


def build_entry(down, topology=DomainMediaLab):
    graph, domains = {}, {}
    forwarding=dict.fromkeys(edge for path in topology.paths.values() for edge in hops(path))
    for a,b in forwarding:
        if f'{a}-{b}' in down:
            continue
        graph.setdefault(a,{})[b] = 1
        if topology.domain_of[a] != topology.domain_of[b]:
            key = f'{topology.domain_of[a]}>{topology.domain_of[b]}'
            domains.setdefault(key,[]).append([a,b])
    routes, signatures = [], []
    for path in yen(graph,'r0','r4'):
        edges = frozenset(hops(path))
        if any(len(edges&other)/len(edges|other)>MAX_SIMILARITY for other in signatures):
            continue
        # Each currently installed End.X SID pins its physical next hop.
        branch = next((name for name,nodes in topology.paths.items() if nodes==path),None)
        if branch is None:
            continue
        signatures.append(edges)
        routes.append(dict(branch=branch,nodes=list(path),sids=[topology.sid_map[n] for n in path[1:]],
                           domains=list(dict.fromkeys(topology.domain_of[n] for n in path)),
                           boundary_links=[list(e) for e in hops(path) if topology.domain_of[e[0]]!=topology.domain_of[e[1]]],
                           link_ids=[f'{a}-{b}' for a,b in hops(path)],base_cost=len(path)-1,up=True))
        if len(routes)==K:
            break
    return dict(domain_graph=domains,candidates=routes,requested_k=K,available_k=len(routes),
                status='no_topology_path' if not routes else 'catalog_k_short' if len(routes)<K else 'ready')


def schedule(duration, profile):
    starts = [round(duration*i/SLOT_COUNT,9) for i in range(SLOT_COUNT+1)]
    predicted = [(starts[2],starts[3]),(starts[4],starts[5])]
    actual = predicted[:]
    if profile in ('early','late'):
        shift = (-1 if profile=='early' else 1)*min(2.,duration/60)
        actual = [(round(a+shift,9),b) for a,b in actual]
    if profile=='false-positive':
        actual.pop()
    if profile=='missed':
        predicted.pop()
    return starts,predicted,actual


def events(outages):
    return [dict(t=t,link=FLAPPING,up=up) for a,b in outages for t,up in ((a,False),(b,True))]


def available_intervals(outages):
    intervals, start = [], 0.
    for down,up in outages:
        intervals.append([start,down])
        start=up
    return intervals+[[start,None]]


def stable_id(data):
    return hashlib.sha256(json.dumps(data,sort_keys=True,separators=(',',':')).encode()).hexdigest()[:16]


def write_plan(out,duration,profile,include_forecast=True,routers=12):
    if not math.isfinite(duration) or duration<8 or profile not in PROFILES:
        raise ValueError('P4 requires finite duration >=8 and a supported prediction profile')
    starts,predicted,actual=schedule(duration,profile)
    topology=domain_lab_type(routers)
    forwarding={edge for path in topology.paths.values() for edge in hops(path)}
    design=dict(source='synthetic P3 namespace topology and scripted link events',profile=profile,
                topology=topology.topology_version, duration_s=duration, snapshots_s=starts,
                physical_links=[dict(id=f'{a}-{b}',edge=[a,b],forwarding=(a,b) in forwarding,
                  owner_domain=topology.domain_of.get(a)) for a,b in topology.edges],
                installed_sids=topology.sid_map,
                k=K, max_edge_jaccard=MAX_SIMILARITY)
    if routers!=12:
        design['router_count']=routers
    version=stable_id(design)
    variants={'':build_entry(set(),topology), FLAPPING:build_entry({FLAPPING},topology)}
    catalog=dict(design=design,version=version,variants=variants,snapshots=[
        dict(version=f'{version}:{i}',start_s=s,end_s=e)
        for i,(s,e) in enumerate(zip(starts,starts[1:]))])
    intervals={link['id']:[[0,None]] for link in design['physical_links']}
    intervals[FLAPPING]=available_intervals(predicted)
    forecast=dict(version=version,source=design['source'],events=events(predicted),
                  link_intervals_s=intervals,snapshots=[])
    for item in catalog['snapshots']:
        key=FLAPPING if any(a<=item['start_s']<b for a,b in predicted) else ''
        forecast['snapshots'].append(dict(version=item['version'],unavailable_links=[key] if key else [],
                                          candidate_variant=key,available_k=variants[key]['available_k']))
    truth=dict(version=version,source=design['source'],events=events(actual))
    out.mkdir(parents=True,exist_ok=False)
    documents=[('catalog',catalog),('execution',truth)]
    if include_forecast:
        documents.append(('forecast',forecast))
    for name,data in documents:
        (out/f'{name}.json').write_text(json.dumps(data,indent=2),encoding='utf-8')
    return version


def version_at(catalog, now):
    starts=catalog['design']['snapshots_s']
    index=max(0,min(SLOT_COUNT-1,bisect_right(starts,now)-1))
    return catalog['snapshots'][index]['version']


def request_horizon(horizon,remaining):
    return horizon if remaining is None else min(horizon,max(0,remaining))


def forecast_end(route, interval_map, now):
    ends=[]
    for key in route['link_ids']:
        current=next(((a,b) for a,b in interval_map[key] if a<=now and (b is None or now<b)),None)
        if current is None:
            return now
        if current[1] is not None:
            ends.append(current[1])
    return min(ends,default=math.inf)
