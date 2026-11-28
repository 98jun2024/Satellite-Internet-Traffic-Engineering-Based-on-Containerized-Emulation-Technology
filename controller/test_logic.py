import json,unittest,tempfile
from pathlib import Path
from lab import choose,routes,metric,Lab,report,traffic_stats,check_recovery
from unittest.mock import Mock,patch

class LogicTests(unittest.TestCase):
    def test_paths(self):
        self.assertEqual(routes(),[['r0','r1','r4'],['r0','r2','r4'],['r0','r3','r4']])
    def test_policy_information_boundary(self):
        ps=[dict(branch='r1',nodes=['r0','r1','r4'],up=True,end=60),dict(branch='r2',nodes=['r0','r2','r4'],up=True,end=120)]
        phi={'r1':.8,'r2':.2}
        self.assertEqual(choose('A',ps,phi,55,10)['branch'],'r1')
        for strategy in 'BCD':self.assertEqual(choose(strategy,ps,phi,55,10)['branch'],'r2')
        self.assertEqual(choose('B',ps,{'r2':1},55,10)['branch'],'r1')
    def test_all_failed_and_short_remaining(self):
        ps=[dict(branch='r1',nodes=['r1'],up=True,end=60)]
        self.assertIsNone(choose('D',ps,{},55,10))
        self.assertIsNotNone(choose('D',ps,{},55,3))
        ps[0]['up']=False
        self.assertIsNone(choose('A',ps,{},55,3))
    def test_metric_and_reset(self):
        old=dict(t=1,bytes=0,packets=0,drops=0,backlog=0)
        new=dict(t=2,bytes=500000,packets=500,drops=100,backlog=10000)
        m=metric(new,old,8000000)
        self.assertAlmostEqual(m['utilization'],.5);self.assertAlmostEqual(m['queue_drop_ratio'],1/6)
        self.assertIsNone(metric(old,new,8000000))
        self.assertIsNone(metric(new,None,8000000))
    def test_distinct_flow_routes_and_sids(self):
        with tempfile.TemporaryDirectory() as d:
            lab=Lab(d,'s6test');commands=[]
            lab.run=lambda args,node=None,**kw:commands.append((node,args))
            lab.install(1,'r1');lab.install(2,'r2')
            self.assertIn('fdff:2::1/128',commands[0][1]);self.assertIn('fdff:2::2/128',commands[1][1])
            self.assertIn('fd00:2::a,fd00:5::a',commands[0][1]);lab.cmdlog.close();lab.events.close()
    def test_failed_run_report_preserves_missing_data(self):
        with tempfile.TemporaryDirectory() as d:
            report(d);data=json.loads((Path(d)/'summary.json').read_text())
            self.assertEqual(len(data['flows']),6)
            self.assertTrue(all('error' in f for f in data['flows']))
            self.assertTrue((Path(d)/'report.html').exists())
    def test_prefix_validation(self):
        with tempfile.TemporaryDirectory() as d:
            for bad in ['host','s6xxx;reboot','s6../x']:
                with self.assertRaises(ValueError):Lab(d,bad)
    def test_linux_command_plan(self):
        from types import SimpleNamespace
        with tempfile.TemporaryDirectory() as d:
            lab=Lab(d,'s6test');commands=[]
            def fake(args,node=None,**kw):
                commands.append((node,args));return SimpleNamespace(stdout='',stderr='',returncode=0)
            lab.run=fake;lab.save_ownership=lambda:None;lab.build()
            self.assertEqual(len(lab.created),7)
            self.assertEqual(sum('veth' in args for _,args in commands),8)
            self.assertEqual(sum('End.X' in args for _,args in commands),3)
            self.assertEqual(sum('End.DX6' in args for _,args in commands),1)
            self.assertTrue(all(node is not None for node,args in commands if args[0] in ['sysctl','tc']))
            lab.cmdlog.close();lab.events.close()
    def test_restore_repairs_both_addresses_routes_and_sid(self):
        with tempfile.TemporaryDirectory() as d:
            lab=Lab(d,'s6test');calls=[];lab.run=lambda args,node=None,**kw:calls.append((node,args))
            lab.link_state(True)
            for node,addr in [('r1','fd10:3::1/64'),('r4','fd10:3::2/64')]:
                self.assertTrue(any(n==node and a[:4]==['ip','-6','addr','replace'] and addr in a for n,a in calls))
                self.assertTrue(any(n==node and 'fd10:3::/64' in a for n,a in calls))
            self.assertTrue(any(n=='r1' and 'End.X' in a and 'replace' in a for n,a in calls))
            self.assertTrue(any(n=='r1' and 'fdff:2::/64' in a for n,a in calls))
            events=[json.loads(s) for s in (Path(d)/'events.jsonl').read_text().splitlines()]
            self.assertNotIn('link_up_verified',[e['event'] for e in events]);lab.cmdlog.close();lab.events.close()
    def test_poll_does_not_wait_for_unfinished_probe(self):
        with tempfile.TemporaryDirectory() as d:
            lab=Lab(d,'s6test');proc=Mock();proc.poll.return_value=None
            with patch('lab.time.monotonic',return_value=10):
                self.assertIsNone(lab.poll_probe(dict(proc=proc,deadline=12,flow=1,reason='reactive')))
            proc.wait.assert_not_called();proc.communicate.assert_not_called()
            proc.poll.return_value=0
            self.assertTrue(lab.poll_probe(dict(proc=proc,deadline=12,flow=1,reason='reactive')))
            lab.cmdlog.close();lab.events.close()
    def test_timeout_returns_failure_without_wait(self):
        with tempfile.TemporaryDirectory() as d:
            lab=Lab(d,'s6test');proc=Mock();proc.poll.return_value=None;proc.pid=12345
            with patch('lab.time.monotonic',return_value=20),patch('lab.os.killpg',create=True) as kill:
                self.assertFalse(lab.poll_probe(dict(proc=proc,deadline=12,flow=1,reason='reactive')));kill.assert_called_once()
            proc.wait.assert_not_called();lab.cmdlog.close();lab.events.close()
    def test_send_failures_are_not_hidden_as_zero_loss(self):
        tx=dict(packets=80,send_errors=20,attempts=100,planned_packets=110,start=0,end=10,scheduled_start=0,scheduled_end=10)
        rx=dict(packets=75,bytes=75000,mean_delay_s=.02,max_interarrival_s=.1,reordered=0,first_receive=1,last_receive=9)
        s=traffic_stats(tx,rx)
        self.assertEqual(s['network_lost'],5);self.assertEqual(s['attempt_undelivered_ratio'],.25)
        self.assertEqual(s['scheduler_unsent'],10);self.assertEqual(s['startup_to_first_delivery_s'],1);self.assertEqual(s['tail_unavailable_s'],1)
    def test_recovery_gate_rejects_original_route_loss(self):
        with tempfile.TemporaryDirectory() as d:
            p=Path(d)
            for n,addr in [('r1','fd10:3::1'),('r4','fd10:3::2')]:
                (p/(n+'_final_state.json')).write_text(json.dumps(dict(routes='fd10:3::/64',addresses=json.dumps([dict(addr_info=[dict(local=addr)])]))))
            for name in ['rx_recovery','tx_recovery']:(p/(name+'.json')).write_text(json.dumps(dict(packets=20)))
            result=check_recovery(p,0,80,True);self.assertFalse(result['passed']);self.assertFalse(result['routes_present'])
            state=json.loads((p/'r1_final_state.json').read_text());state['routes']+='\nfd00:2::a End.X\nfdff:2::/64'
            (p/'r1_final_state.json').write_text(json.dumps(state))
            self.assertTrue(check_recovery(p,0,80,True)['passed'])
            self.assertFalse(check_recovery(p,0,80,False)['passed'])
    def test_background_must_receive_after_recovery(self):
        with tempfile.TemporaryDirectory() as d:
            p=Path(d)
            for n,addr in [('r1','fd10:3::1'),('r4','fd10:3::2')]:
                (p/(n+'_final_state.json')).write_text(json.dumps(dict(routes='fd10:3::/64 fd00:2::a End.X fdff:2::/64',addresses=json.dumps([dict(addr_info=[dict(local=addr)])]))))
            for name in ['rx_recovery','tx_recovery']:(p/(name+'.json')).write_text(json.dumps(dict(packets=20)))
            (p/'tx_bg.json').write_text('{}');(p/'rx_bg.jsonl').write_text(json.dumps(dict(t=60))+'\n')
            self.assertFalse(check_recovery(p,0,80,True)['passed'])
            (p/'rx_bg.jsonl').write_text(json.dumps(dict(t=84))+'\n')
            self.assertTrue(check_recovery(p,0,80,True)['passed'])
    def test_regression_gate_requires_other_flow_progress(self):
        from check_regression import checks
        with tempfile.TemporaryDirectory() as d:
            p=Path(d)
            fixtures={'manifest.json':dict(status='completed',config=dict(strategy='A',probe_timeout_once=True,fail_install=False)),
                      'summary.json':dict(control_overruns=0,flows=[dict(received=1)]*6),
                      'recovery.json':dict(passed=True),'f0.json':dict(passed=True)}
            for name,value in fixtures.items():(p/name).write_text(json.dumps(value))
            events=[dict(event='probe_started',t=60,injected_timeout=True),dict(event='control_cycle',t=61),dict(event='probe_timeout',t=62.5)]
            write=lambda:(p/'events.jsonl').write_text('\n'.join(json.dumps(e) for e in events))
            write();self.assertFalse(checks(p)['passed'])
            events.append(dict(event='route_activated',t=60.3));write();self.assertTrue(checks(p)['passed'])

if __name__=='__main__':unittest.main(verbosity=2)
