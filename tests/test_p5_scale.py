import json
import sys
import tempfile
import unittest
from pathlib import Path
from types import SimpleNamespace

sys.path.insert(0,str(Path(__file__).resolve().parents[1]/'experiments/m5-srv6'))
from multidomain import FAILURE, PATHS, hops
from lab import Lab
from p4_catalog import FLAPPING, build_entry, write_plan
from p4_runtime import read_plan
from scaled_domain import DELAYS, FortyRouterLab


class ScaleTest(unittest.TestCase):
    def test_controller_reports_missing_qdisc_only_for_a_topology_interface(self):
        with tempfile.TemporaryDirectory() as temp:
            lab=Lab(temp,'s6test')
            (lab.out/'r0_telemetry.jsonl').write_text(json.dumps(dict(t=lab.t0,interfaces=[
                dict(interface='tunl0',qdisc=[]),
                dict(interface=lab.interfaces['r0','src'],qdisc=[])]))+'\n')
            lab.run=lambda *args,**kw: self.fail('Sample should use the agent log')
            try:
                lab.sample(0.)
                observed=[e for line in (lab.out/'events.jsonl').read_text().splitlines()
                          if (e:=json.loads(line))['event']=='telemetry_incomplete']
                self.assertEqual([e['interface'] for e in observed],[lab.interfaces['r0','src']])
            finally:
                lab.cleanup()

    def test_expanded_catalog_uses_all_routers_and_matches_failure_boundary(self):
        lab=FortyRouterLab
        self.assertEqual(len(lab.domain_of),40)
        self.assertEqual(len(set(lab.sid_map.values())),39)
        self.assertEqual(len(lab.nodes),42)
        self.assertIn(FAILURE,hops(lab.paths['r1']))
        self.assertNotIn(FAILURE,hops(lab.paths['r2']))
        for branch,path in lab.paths.items():
            self.assertEqual(len(path),21)
            self.assertAlmostEqual(sum(DELAYS[e] for e in hops(path)),5*len(hops(PATHS[branch])))
            self.assertLessEqual(40+8+16*(len(path)-1)+40+8+1328,2000)
        normal=build_entry(set(),lab)
        self.assertEqual({n for p in normal['candidates'] for n in p['nodes']},set(lab.domain_of))
        self.assertEqual([c['branch'] for c in build_entry({FLAPPING},lab)['candidates']],['r2'])

    def test_plan_rejects_cross_size_use(self):
        with tempfile.TemporaryDirectory() as temp:
            path=Path(temp)/'plan'
            write_plan(path,120,'matched',routers=40)
            options=SimpleNamespace(duration=120,p4_profile='matched',strategy='C',routers=40)
            catalog,_,_=read_plan(path,options)
            self.assertEqual(catalog['design']['router_count'],40)
            options.routers=12
            with self.assertRaises(ValueError):
                read_plan(path,options)
