import atexit
import inspect
import socket
import subprocess
import sys
import threading
import time
from pathlib import Path

import socketio

PROJECT_ROOT = Path(__file__).resolve().parents[2]


class Mindcraft:
    def __init__(self):
        self.sio = socketio.Client()
        self.process = None
        self.connected = False
        self.log_thread = None

    def _log_reader(self):
        stream = self.process.stdout
        for line in iter(stream.readline, ''):
            sys.stdout.write(f'[Node.js] {line}')
            sys.stdout.flush()

    def init(self, port=None):
        if self.process:
            return
        parameters = inspect.signature(self.sio.connect).parameters
        if 'auth' not in parameters and not any(p.kind == inspect.Parameter.VAR_KEYWORD for p in parameters.values()):
            raise RuntimeError('python-socketio 5.11 or newer is required. Install the client requirements before starting Mindcraft.')
        if port is None:
            result = subprocess.run(['node', str(PROJECT_ROOT / 'tools/mindserver_endpoint.mjs'), '--port'],
                                    cwd=PROJECT_ROOT, check=True, capture_output=True, text=True)
            port = int(result.stdout.strip())
        if isinstance(port, bool) or not isinstance(port, int) or not 1 <= port <= 65535:
            raise ValueError('The management port must be an integer between 1 and 65535')
        try:
            connection = socket.create_connection(('127.0.0.1', port), timeout=0.2)
        except OSError:
            pass
        else:
            connection.close()
            raise RuntimeError('The requested management port is already in use')
        self.port = port
        script = Path(__file__).with_name('init-mindcraft.js')
        self.process = subprocess.Popen(['node', str(script), '--mindserver_port', str(port)],
                                        cwd=PROJECT_ROOT, stdout=subprocess.PIPE, stderr=subprocess.STDOUT,
                                        text=True, encoding='utf-8', errors='replace', bufsize=1)
        self.log_thread = threading.Thread(target=self._log_reader, daemon=True)
        self.log_thread.start()
        deadline = time.monotonic() + 15
        try:
            while time.monotonic() < deadline:
                if self.process.poll() is not None:
                    raise RuntimeError('MindServer exited before its authenticated connection was ready')
                try:
                    token = (PROJECT_ROOT / '.mindserver-token').read_text(encoding='utf-8').strip()
                    if token:
                        self.sio.connect(f'http://127.0.0.1:{port}', auth={'token': token}, wait_timeout=1)
                        self.connected = True
                        atexit.register(self.shutdown)
                        return
                except (OSError, socketio.exceptions.ConnectionError):
                    pass
                time.sleep(0.1)
            raise TimeoutError('MindServer did not become ready within 15 seconds')
        except Exception:
            self.shutdown()
            raise

    def create_agent(self, settings_json):
        if not self.connected:
            raise RuntimeError('Not connected to MindServer. Call init() first.')

        def callback(response):
            if response.get('success'):
                print('Agent created successfully')
            else:
                print(f"Agent creation failed: {response.get('error', 'Unknown error')}")
        self.sio.emit('create-agent', settings_json, callback=callback)

    def shutdown(self):
        if self.sio.connected:
            try:
                self.sio.call('shutdown', timeout=3)
            except Exception:
                pass
            self.sio.disconnect()
        self.connected = False
        process = self.process
        if process:
            try:
                process.wait(timeout=5)
            except subprocess.TimeoutExpired:
                process.terminate()
                try:
                    process.wait(timeout=5)
                except subprocess.TimeoutExpired:
                    process.kill()
                    process.wait(timeout=3)
            if self.log_thread:
                self.log_thread.join(timeout=1)
            self.process = None
            if process.stdout:
                process.stdout.close()

    def wait(self):
        try:
            while self.process and self.process.poll() is None:
                time.sleep(1)
        except KeyboardInterrupt:
            self.shutdown()


mindcraft_instance = Mindcraft()


def init(port=None):
    mindcraft_instance.init(port)


def create_agent(settings_json):
    mindcraft_instance.create_agent(settings_json)


def shutdown():
    mindcraft_instance.shutdown()


def wait():
    mindcraft_instance.wait()
