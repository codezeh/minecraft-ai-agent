import ast
import importlib.util
import io
import json
import os
import re
from collections import defaultdict
import sys
import tempfile
import types
import unittest
from pathlib import Path
from unittest.mock import patch

ROOT = Path(__file__).resolve().parents[1]
sys.path.insert(0, str(ROOT / 'tasks'))


def load_score_reader(name):
    path = ROOT / 'tasks' / name
    tree = ast.parse(path.read_text(encoding='utf-8-sig'))
    selected = [node for node in tree.body if
                isinstance(node, ast.FunctionDef) and node.name == 'analyze_json_file' or
                isinstance(node, ast.ImportFrom) and node.module == 'task_results']
    namespace = {'json': json}
    exec(compile(ast.Module(body=selected, type_ignores=[]), str(path), 'exec'), namespace)
    return namespace['analyze_json_file']


class EvaluationTests(unittest.TestCase):
    def test_cooking_reports_use_the_latest_exact_score(self):
        path = ROOT / 'tasks/analyze_cooking_tasks.py'
        tree = ast.parse(path.read_text(encoding='utf-8-sig'))
        selected = [node for node in tree.body if
                    isinstance(node, ast.FunctionDef) and node.name in ['extract_cooking_items', 'analyze_experiments', 'generate_item_blocked_data'] or
                    isinstance(node, ast.ImportFrom) and node.module == 'task_results']
        namespace = {'os': os, 'json': json, 're': re, 'defaultdict': defaultdict}
        exec(compile(ast.Module(body=selected, type_ignores=[]), str(path), 'exec'), namespace)
        with tempfile.TemporaryDirectory() as directory:
            experiment = Path(directory) / 'multiagent_cooking_1_bread'
            experiment.mkdir()
            (experiment / 'agent.json').write_text(json.dumps({'turns': [
                {'role': 'system', 'content': 'Task ended with score : 1'},
                {'role': 'system', 'content': 'Task ended with score : 0.5'},
            ]}), encoding='utf-8')
            blocked, items, _, _ = namespace['analyze_experiments'](directory, 'fixture')
            self.assertEqual(blocked['0 agent(s)']['success'], 0)
            self.assertEqual(items['bread']['success'], 0)
            detail, _ = namespace['generate_item_blocked_data'](directory)
            self.assertEqual(detail['bread']['0 agent(s)']['success'], 0)

    def test_fractional_and_latest_scores(self):
        read = load_score_reader('evaluation_script.py')
        with tempfile.TemporaryDirectory() as directory:
            path = Path(directory) / 'history.json'
            for value in [0, 0.25, 0.5, 0.99, 1]:
                path.write_text(json.dumps({'turns': [{'role': 'system', 'content': f'Task ended with score : {value}'}]}), encoding='utf-8')
                self.assertEqual(read(str(path)), value)
            path.write_text(json.dumps({'turns': [
                {'role': 'system', 'content': 'Task ended with score : 1'},
                {'role': 'system', 'content': 'Task ended with score : 0.25'},
            ]}), encoding='utf-8')
            self.assertEqual(read(str(path)), 0.25)

    def test_success_readers_use_exact_valid_scores(self):
        for script in ['analyse_results.py', 'analyze_crafting_tasks.py']:
            read = load_score_reader(script)
            with tempfile.TemporaryDirectory() as directory:
                path = Path(directory) / 'history.json'
                for text, wanted in [('Task ended with score : 1', True), ('Task ended with score : 1.5', False),
                                     ('Task successful ended with code : 2', True), ('Task successful ended with code : 20', False)]:
                    path.write_text(json.dumps({'turns': [{'role': 'system', 'content': text}]}), encoding='utf-8')
                    self.assertEqual(read(str(path)), wanted, (script, text))


class PythonClientTests(unittest.TestCase):
    def test_an_obsolete_socketio_client_is_reported_before_starting_node(self):
        transport = types.ModuleType('socketio')
        class OldClient:
            def connect(self, url):
                pass
        transport.Client = OldClient
        spec = importlib.util.spec_from_file_location('old_client_mindcraft', ROOT / 'src/mindcraft-py/mindcraft.py')
        module = importlib.util.module_from_spec(spec)
        with patch.dict(sys.modules, {'socketio': transport}):
            spec.loader.exec_module(module)
        with patch.object(module.subprocess, 'Popen') as start:
            with self.assertRaisesRegex(RuntimeError, 'python-socketio'):
                module.Mindcraft().init(18511)
            start.assert_not_called()

    def test_client_uses_child_working_directory_and_token_authentication(self):
        transport = types.ModuleType('socketio')

        class Client:
            connected = False
            def connect(self, url, **kwargs):
                self.url = url
                self.options = kwargs
                self.connected = True
            def disconnect(self):
                self.connected = False
            def call(self, event, **kwargs):
                self.shutdown_requested = event == 'shutdown'
                return {'ok': True}

        transport.Client = Client
        transport.exceptions = types.SimpleNamespace(ConnectionError=ConnectionError)
        spec = importlib.util.spec_from_file_location('tested_mindcraft', ROOT / 'src/mindcraft-py/mindcraft.py')
        module = importlib.util.module_from_spec(spec)
        with patch.dict(sys.modules, {'socketio': transport}):
            spec.loader.exec_module(module)
        with tempfile.TemporaryDirectory() as directory:
            module.PROJECT_ROOT = Path(directory)
            (Path(directory) / '.mindserver-token').write_text('fixture-token', encoding='utf-8')
            fake_process = types.SimpleNamespace(stdout=io.StringIO(''), poll=lambda: None,
                                                 terminate=lambda: None, wait=lambda **kwargs: 0)
            with patch.object(module.subprocess, 'Popen', return_value=fake_process) as start, \
                    patch.object(module.time, 'sleep'), patch.object(module.atexit, 'register'):
                client = module.Mindcraft()
                client.init(18511)
                self.assertEqual(Path(start.call_args.kwargs.get('cwd', '')), Path(directory))
                self.assertEqual(client.sio.options.get('auth'), {'token': 'fixture-token'})
                self.assertEqual(client.sio.url, 'http://127.0.0.1:18511')
                client.shutdown()
                self.assertTrue(getattr(client.sio, 'shutdown_requested', False))


if __name__ == '__main__':
    unittest.main()
