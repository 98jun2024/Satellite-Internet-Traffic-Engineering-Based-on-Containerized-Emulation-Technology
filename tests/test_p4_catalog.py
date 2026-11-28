import json
import sys
import tempfile
import unittest
from pathlib import Path
from types import SimpleNamespace

sys.path.insert(0,str(Path(__file__).resolve().parents[1]/'experiments/m5-srv6'))
from p4_catalog import (FLAPPING,PROFILES,build_entry,forecast_end,request_horizon,
                       schedule,version_at,write_plan,yen)
from p4_runtime import LiveRoutes, RetryLog, read_plan, select_route


class Collector:
    def __init__(self):
        self.events=[]

    def event(self,name,**details):
        self.events.append((name,details))


class P4Tests(unittest.TestCase):
    def test_yen_returns_weighted_loopless_paths(self):
        graph={'a':{'b':1,'c':4},'b':{'c':1,'d':3},'c':{'b':1,'d':1}}
        self.assertEqual(list(yen(graph,'a','d')),
                         [('a','b','c','d'),('a','b','d'),('a','c','d'),('a','c','b','d')])

    def test_six_versions_and_independent_prediction_profiles(self):
        for profile in PROFILES:
            starts,predicted,actual=schedule(120,profile)
            self.assertEqual(starts,[0,20,40,60,80,100,120])
            if profile in ('early','late'):
                self.assertEqual([a-x for (a,_),(x,_) in zip(actual,predicted)],
                                 [-2,-2] if profile=='early' else [2,2])
            if profile=='false-positive':
                self.assertEqual(len(predicted)-len(actual),1)
            if profile=='missed':
                self.assertEqual(len(actual)-len(predicted),1)
        with tempfile.TemporaryDirectory() as d:
            plan=Path(d)/'plan'
            write_plan(plan,120,'early')
            a=SimpleNamespace(duration=120,p4_profile='early',strategy='C')
            catalog,execution,forecast=read_plan(plan,a)
            self.assertEqual(len(forecast['link_intervals_s']),15)
            self.assertEqual(forecast['link_intervals_s'][FLAPPING],[[0,40],[60,80],[100,None]])
            self.assertEqual(execution['events'][0]['t'],38)
            self.assertEqual(len({version_at(catalog,t) for t in range(0,120,20)}),6)
            self.assertNotEqual(version_at(catalog,19.9),version_at(catalog,20))
            (plan/'forecast.json').unlink()
            for strategy in 'AB':
                a.strategy=strategy
                self.assertIsNone(read_plan(plan,a)[2])
            a.strategy='D'
            with self.assertRaises(FileNotFoundError):
                read_plan(plan,a)

    def test_forecast_window_and_observed_link_drop(self):
        all_routes=build_entry(set())['candidates']
        phi={d:0 for row in all_routes for d in row['domains']}
        with tempfile.TemporaryDirectory() as d:
            out=Path(d)/'plan'
            write_plan(out,120,'matched')
            prediction=json.loads((out/'forecast.json').read_text())['link_intervals_s']
            self.assertEqual(forecast_end(all_routes[0],prediction,38),40)
            self.assertEqual(forecast_end(all_routes[0],prediction,40),40)
            self.assertEqual(forecast_end(all_routes[0],prediction,60),80)
            for strategy in 'ABCD':
                route,_=select_route(strategy,all_routes,34,request_horizon(10,None),phi,prediction)
                self.assertEqual(route['branch'],'r1' if strategy in 'AB' else 'r2')
            route,_=select_route('C',all_routes,34,request_horizon(10,4),phi,prediction)
            self.assertEqual(route['branch'],'r1')
            self.assertEqual(select_route('C',all_routes[:1],39,10,phi,prediction)[1],'forecast_window_empty')
        cut=build_entry({FLAPPING})
        self.assertEqual(cut['status'],'catalog_k_short')
        self.assertEqual([row['branch'] for row in cut['candidates']],['r2'])
        self.assertNotIn('north>egress',cut['domain_graph'])

    def test_library_miss_and_retry_are_logged(self):
        with tempfile.TemporaryDirectory() as d:
            out=Path(d)/'plan'
            write_plan(out,120,'matched')
            collector=Collector()
            live=LiveRoutes(collector,json.loads((out/'catalog.json').read_text()))
            live.query(0.)
            live.observed_down={FLAPPING,'e2-z2'}
            self.assertEqual(live.query(1.)['status'],'no_topology_path')
            live.query(20.)
            names=[name for name,_ in collector.events]
            self.assertEqual(names.count('emergency_recompute'),1)
            self.assertEqual(names.count('catalog_lookup'),3)
            retry=RetryLog(collector)
            retry.failed(1,0.,'probe_failed')
            first=collector.events[-1][1]
            self.assertFalse(retry.ready(1,.49))
            self.assertTrue(retry.ready(1,.5))
            retry.failed(1,.5,'install_failed')
            second=collector.events[-1][1]
            self.assertEqual(second['fault_id'],first['fault_id'])
            self.assertGreater(second['retry_after_s'],first['retry_after_s'])
            retry.resolved(1)
            retry.failed(1,2.,'probe_failed')
            self.assertNotEqual(collector.events[-1][1]['fault_id'],first['fault_id'])
