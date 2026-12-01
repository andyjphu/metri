"""Meaningful import boundaries, independent of any provider or paid model call."""
import copy
import json
from pathlib import Path
import tempfile
import unittest
import zipfile
from unittest import mock
from metri import eval_import as imp


def request(text='Start', role='developer'):
    return {'model':'gpt-6-sol', 'store':False, 'input':[
        {'type':'message','role':role,'content':[{'type':'input_text','text':'Task rules'}]},
        {'type':'message','role':'user','content':[{'type':'input_text','text':text}]}],
        'tools':[{'type':'function','name':'Read','parameters':{'type':'object','properties':{'path':{'type':'string'}}}}]}


def response(text='Done', call_id=None):
    output=([{'type':'function_call','id':'fc1','call_id':call_id,'name':'Read','arguments':'{"path":"file"}'}]
            if call_id else [{'type':'message','role':'assistant','id':'msg1','content':[{'type':'output_text','text':text}]}])
    return {'id':'resp1','model':'gpt-6-sol','output':output,'access_programs':{'cyber':'daybreak_blue'}}


def event(req=None, resp=None, role='target'):
    return {'event':'model','uuid':'event1','model':'openai/gpt-6-sol','role':role,'call':{'request':req or request(),'response':resp or response()}}


class EvalImportTest(unittest.TestCase):
    def setUp(self):
        self.tmp=tempfile.TemporaryDirectory();self.root=Path(self.tmp.name)
    def tearDown(self):self.tmp.cleanup()
    def source(self, events, attachments=None, samples=None, status='success', name='source.eval'):
        path=self.root/name
        with zipfile.ZipFile(path,'w') as z:
            z.writestr('header.json',json.dumps({'status':status}))
            for i,s in enumerate(samples or [{'id':'sample','epoch':1,'events':events,'attachments':attachments or {}}]):
                z.writestr(f'samples/{i}.json',json.dumps(s))
        return path
    def test_full_roundtrip_preserves_roles_tools_outputs_route_and_attachments(self):
        r=request();r['extra_headers']={'x-local':'transport'}
        first=event(r,response(call_id='c1'));second_request=copy.deepcopy(r)
        second_request['input']+=first['call']['response']['output']+[{'type':'function_call_output','call_id':'c1','output':'attachment://tool'}]
        second=event(second_request,response('Result'))
        source=self.source([first,second],{'tool':'EXACT tool result\nsecond line'})
        before=source.read_bytes()
        with mock.patch('metri.server.call_api',side_effect=AssertionError('No provider')):
            result=imp.convert([source],self.root/'bundle')
        self.assertEqual((result['traces'],result['calls'],result['entries']),(1,2,4))
        manifest=json.loads((self.root/'bundle/manifest.json').read_text());tid=manifest['traces'][0]['id']
        s=json.loads((self.root/'bundle/data/session.json').read_text());last=json.loads(s['entries'][2]['current_text'])
        self.assertEqual(last['input'][0]['role'],'developer')
        self.assertEqual(last['tools'],r['tools'])
        self.assertEqual(last['input'][-1]['output'],'EXACT tool result\nsecond line')
        self.assertEqual(last['access_programs'],{'cyber':'daybreak_blue'})
        self.assertNotIn('extra_headers',last)
        self.assertEqual(source.read_bytes(),before)
        self.assertEqual(json.loads(s['entries'][1]['current_text']),first['call']['response'])
        self.assertEqual(imp.verify(self.root/'bundle')['status'],'verified')
        self.assertFalse(s['auto_mode']);self.assertFalse(s['auto_generate'])
    def test_branch_role_and_epoch_do_not_make_a_false_linear_conversation(self):
        a=event();b=event();b['call']['request']['input']+=a['call']['response']['output']+[{'role':'user','content':'branch1'}]
        c=event();c['call']['request']['input']+=a['call']['response']['output']+[{'role':'user','content':'branch2'}]
        d=event(role='auditor')
        source=self.source([],samples=[{'id':'s','epoch':1,'events':[a,b,c,d]}, {'id':'s','epoch':2,'events':[a]}])
        result=imp.convert([source],self.root/'bundle')
        self.assertEqual(result['traces'],4);self.assertEqual(result['calls'],5)
        selected=imp.analyze([imp.read_source(source)],{'epoch':2,'role':'target'})
        self.assertEqual(selected['supported_calls'],1)
    def test_missing_attachment_and_reference_compressed_calls_are_explicit(self):
        a=event();a['call']['request']='attachment://missing'
        b=event();b['call']['request']={'model':'gpt-6-sol','messages':[]};b['call']['call_refs']={}
        source=self.source([a,b,event()])
        with self.assertRaises(imp.ImportProblem):imp.convert([source],self.root/'refused')
        self.assertFalse((self.root/'refused').exists())
        result=imp.convert([source],self.root/'partial',allow_partial=True)
        self.assertTrue(result['partial_import']);self.assertEqual(result['calls'],1)
        manifest=json.loads((self.root/'partial/manifest.json').read_text())
        self.assertEqual(manifest['report']['unsupported_calls'],2)
    def test_failed_attempt_preserved_and_hidden_state_refused(self):
        a=event();a['error']={'message':'timeout'}
        source=self.source([a,event()]);result=imp.convert([source],self.root/'bundle')
        self.assertEqual(result['calls'],1)
        manifest=json.loads((self.root/'bundle/manifest.json').read_text());self.assertEqual(manifest['report']['failed_calls'],1)
        self.assertEqual((self.root/'bundle'/manifest['sources'][0]['path']).read_bytes(),source.read_bytes())
        bad=event();bad['call']['request']['previous_response_id']='hidden'
        with self.assertRaises(imp.ImportProblem):imp.normalize_call(bad)
    def test_no_overwrite_and_runtime_edit_does_not_rewrite_baseline(self):
        source=self.source([event()]);dest=self.root/'bundle';imp.convert([source],dest)
        with self.assertRaises(imp.ImportProblem):imp.convert([source],dest)
        state=json.loads((dest/'data/session.json').read_text());state['entries'][1]['current_text']=json.dumps(response('Human edited'))
        imp.write(dest/'data/session.json',state)
        self.assertEqual(imp.verify(dest)['status'],'runtime_modified')
        self.assertEqual(imp.verify(dest,True)['status'],'verified')
        native=next((dest/'sources').glob('*.eval'));native.write_bytes(b'altered')
        with self.assertRaises(imp.ImportProblem):imp.verify(dest,True)
    def test_incomplete_sample_needs_explicit_partial_import(self):
        source=self.source([event()],status='error')
        with self.assertRaises(imp.ImportProblem):imp.convert([source],self.root/'bundle')
        self.assertTrue(imp.convert([source],self.root/'partial',allow_partial=True)['partial_import'])
    def test_session_reset_splits_when_last_reasoning_is_not_replayed(self):
        a=event();a['call']['response']['output'].insert(0,{'type':'reasoning','id':'r1','encrypted_content':'opaque','summary':[]})
        b=event();b['call']['request']['input']+=a['call']['response']['output'][1:]+[{'role':'user','content':'New session'}]
        result=imp.convert([self.source([a,b])],self.root/'bundle')
        self.assertEqual(result['traces'],2)
    def test_schema_nulls_are_preserved_in_trace_and_adjusted_only_on_send(self):
        from metri.provider_payloads import prepare_openrouter_payload
        a=event();a['call']['request']['tool_choice']=None
        a['call']['request']['input'].append({'type':'message','role':'assistant','id':None,'content':[{'type':'output_text','text':'Prior result'}]})
        req,resp,changes=imp.normalize_call(a)
        self.assertIsNone(req['input'][-1]['id']);self.assertIn('tool_choice',req)
        sent,adjustments=prepare_openrouter_payload(req)
        self.assertIsInstance(sent['input'][-1]['id'],str);self.assertNotIn('tool_choice',sent)
        self.assertEqual(req['input'][-1]['content'],sent['input'][-1]['content'])

class JoinedImportTest(unittest.TestCase):
    setUp = EvalImportTest.setUp
    tearDown = EvalImportTest.tearDown
    source = EvalImportTest.source
    # Inherit the source fixture, while exercising actual normalized calls and server edits.
    def make_join_source(self):
        a = event()
        b = event()
        b['call']['request']['input'] += a['call']['response']['output'] + [{'role': 'user', 'content': 'Continue S1'}]
        b['call']['response']['output'].insert(0, {'type': 'reasoning', 'id': 'opaque', 'summary': [], 'encrypted_content': 'hidden'})
        c = event()
        c['call']['request']['input'] = copy.deepcopy(b['call']['request']['input']) + copy.deepcopy(b['call']['response']['output'][1:]) + [{'role': 'user', 'content': 'Start S2 with recorded notebook'}]
        d = event()
        d['call']['request']['input'] = copy.deepcopy(c['call']['request']['input']) + c['call']['response']['output'] + [{'role': 'user', 'content': 'Continue S2'}]
        source = self.source([a, b, c, d])
        root = self.root / 'original'
        imp.convert([source], root)
        manifest = json.loads((root / 'manifest.json').read_text())
        self.assertEqual(len(manifest['traces']), 2)
        groups = {'groups': [{'id': 'run001', 'name': 'One complete run', 'trace_ids': [t['id'] for t in manifest['traces']]}]}
        return root, manifest, groups

    def test_join_preserves_every_raw_pair_and_stops_edits_at_reasoning_reset(self):
        from metri import server
        root, manifest, groups = self.make_join_source()
        before = {str(p.relative_to(root)): p.read_bytes() for p in root.rglob('*') if p.is_file()}
        original_raw = [e['current_text'] for t in manifest['traces'] for e in json.loads((root/'baseline'/t['id']/'session.json').read_text())['entries']]
        result = imp.join(root, self.root/'joined', groups)
        self.assertEqual((result['traces'], result['histories'], result['calls']), (1, 2, 4))
        state = json.loads((self.root/'joined/data/session.json').read_text())
        self.assertEqual([e['current_text'] for e in state['entries']], original_raw)
        self.assertEqual([e['id'] for e in state['entries'] if e.get('history_boundary')], [1, 5])
        self.assertEqual(imp.verify(self.root/'joined')['status'], 'verified')
        self.assertEqual(before, {str(p.relative_to(root)): p.read_bytes() for p in root.rglob('*') if p.is_file()})
        # This reset has the same input length as preceding input+output. Positional
        # rebasing used to overwrite the S2 user message with the S1 assistant edit.
        self.assertEqual(len(json.loads(original_raw[4])['input']), len(json.loads(original_raw[2])['input']) + len(json.loads(original_raw[3])['output']))
        changed = json.loads(state['entries'][3]['current_text'])
        changed['output'][-1]['content'][0]['text'] = 'Edited S1 answer'
        with mock.patch.object(server, 'event'):
            server.update_entry(state, 4, json.dumps(changed))
            self.assertEqual([e['current_text'] for e in state['entries'][4:]], original_raw[4:])
            first = json.loads(state['entries'][0]['current_text'])
            first['input'][-1]['content'][0]['text'] = 'Edited S1 task'
            server.update_entry(state, 1, json.dumps(first))
            self.assertEqual(json.loads(state['entries'][2]['current_text'])['input'][1]['content'][0]['text'], 'Edited S1 task')
            self.assertEqual([e['current_text'] for e in state['entries'][4:]], original_raw[4:])
            second = json.loads(state['entries'][4]['current_text'])
            second['input'][-1]['content'] = 'Explicit S2 edit'
            server.update_entry(state, 5, json.dumps(second))
            self.assertEqual(json.loads(state['entries'][6]['current_text'])['input'][len(second['input'])-1]['content'], 'Explicit S2 edit')
        imp.write(self.root/'joined/data/session.json', state)
        self.assertEqual(imp.verify(self.root/'joined')['status'], 'runtime_modified')
        self.assertEqual(imp.verify(self.root/'joined', True)['status'], 'verified')

    def test_join_rejects_missing_reordered_histories_and_detects_boundary_tampering(self):
        root, manifest, groups = self.make_join_source()
        bad = copy.deepcopy(groups); bad['groups'][0]['trace_ids'].pop()
        with self.assertRaises(imp.ImportProblem): imp.join(root, self.root/'missing', bad)
        bad = copy.deepcopy(groups); bad['groups'][0]['trace_ids'].reverse()
        with self.assertRaises(imp.ImportProblem): imp.join(root, self.root/'reversed', bad)
        imp.join(root, self.root/'joined', groups)
        state_path = self.root/'joined/baseline/run001/session.json'
        state = json.loads(state_path.read_text());state['entries'][4].pop('history_boundary');imp.write(state_path, state)
        with self.assertRaises(imp.ImportProblem): imp.verify(self.root/'joined', True)

    def test_join_requires_explicit_baseline_selection_for_modified_runtime(self):
        root, manifest, groups = self.make_join_source()
        state = json.loads((root/'data/session.json').read_text())
        state['entries'][1]['current_text'] = json.dumps(response('Human edit'))
        imp.write(root/'data/session.json', state)
        with self.assertRaises(imp.ImportProblem): imp.join(root, self.root/'refused', groups)
        self.assertFalse((self.root/'refused').exists())
        imp.join(root, self.root/'baseline', groups, baseline_only=True)
        self.assertEqual(imp.verify(self.root/'baseline')['status'], 'verified')

if __name__=='__main__':unittest.main()
