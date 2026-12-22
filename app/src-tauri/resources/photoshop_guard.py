#!/usr/bin/python3
"""Serialize local Adobe AppleEvents and quarantine a host after uncertain calls."""
import argparse, fcntl, hashlib, json, os, signal, subprocess, sys, time
from pathlib import Path

DEFAULT_ROOT = Path.home() / 'Library/Caches/Xiaoliang/PhotoshopAutomation'

def host_signature():
    raw = subprocess.check_output(['/bin/ps', '-axo', 'pid=,lstart=,comm='], text=True, timeout=3)
    matches = []
    for line in raw.splitlines():
        if line.rstrip().endswith('/Contents/MacOS/Adobe Photoshop 2026'):
            fields = line.split(None, 6)
            matches.append(' '.join(fields[:6]))
    if len(matches) > 1:
        raise RuntimeError('PS_GUARD_MULTIPLE_HOSTS')
    return matches[0] if matches else None

def alive(pid):
    if not isinstance(pid, int) or pid <= 0:
        return False
    try:
        os.kill(pid, 0)
        return True
    except ProcessLookupError:
        return False

class Guard:
    def __init__(self, root=DEFAULT_ROOT):
        self.root = Path(root)
        self.root.mkdir(parents=True, exist_ok=True, mode=0o700)
        self.state_path = self.root / 'state.json'
        self.state = {}

    def save(self, **updates):
        self.state.update(updates, updated_unix=time.time())
        temp = self.root / f'.state-{os.getpid()}.json'
        with temp.open('w') as f:
            json.dump(self.state, f, indent=2)
            f.flush()
            os.fsync(f.fileno())
        os.replace(temp, self.state_path)

    def event(self, stage, **extra):
        with (self.root / 'events.jsonl').open('a') as f:
            f.write(json.dumps(dict(at=time.time(), pid=os.getpid(), stage=stage, host=self.state.get('host'), **extra))+'\n')

    def sender(self, command, deadline, stage):
        remaining = deadline-time.monotonic()
        if remaining <= 0:
            self.save(phase='quarantined', reason='total_deadline_exhausted')
            raise RuntimeError('PS_GUARD_DEADLINE')
        child = subprocess.Popen(command, stdout=subprocess.PIPE, stderr=subprocess.PIPE, text=True, start_new_session=True)
        self.save(sender_pid=child.pid, stage=stage)
        self.event(stage+'_entered')
        try:
            out, err = child.communicate(timeout=remaining)
        except subprocess.TimeoutExpired:
            self.save(phase='quarantined', reason=stage+'_timeout')
            self.event(stage+'_timeout')
            os.killpg(child.pid, signal.SIGKILL)
            child.communicate()
            raise RuntimeError('PS_GUARD_HOST_UNCONFIRMED: sender timed out; restart Photoshop before another call')
        self.save(sender_pid=None)
        if child.returncode != 0:
            self.save(phase='quarantined', reason=stage+'_failed')
            self.event(stage+'_failed', returncode=child.returncode)
            raise RuntimeError('PS_GUARD_'+stage.upper()+'_FAILED: '+err.strip()[:1600])
        self.event(stage+'_completed')
        return subprocess.CompletedProcess(command, child.returncode, out, err)

    def run(self, command, timeout, host_fn=host_signature, preflight=None):
        if not 0 < timeout <= 900:
            raise ValueError('timeout must be within (0,900] seconds')
        deadline = time.monotonic()+timeout
        lock = (self.root / 'host.lock').open('a+')
        try:
            wait_end = time.monotonic()+1
            while True:
                try:
                    fcntl.flock(lock, fcntl.LOCK_EX | fcntl.LOCK_NB)
                    break
                except BlockingIOError:
                    if time.monotonic() >= wait_end:
                        raise RuntimeError('PS_GUARD_BUSY: another sender owns Photoshop')
                    time.sleep(.03)
            try:
                self.state = json.loads(self.state_path.read_text()) if self.state_path.exists() else {}
            except (ValueError, OSError):
                raise RuntimeError('PS_GUARD_STATE_INVALID: refusing Adobe calls')
            host = host_fn()
            if not host:
                raise RuntimeError('PS_GUARD_HOST_NOT_RUNNING: open Photoshop first')
            old_host = self.state.get('host')
            if self.state.get('phase') in ('inflight', 'quarantined'):
                if old_host == host or alive(self.state.get('sender_pid')):
                    raise RuntimeError('PS_GUARD_HOST_UNCONFIRMED: previous request not confirmed stopped; restart Photoshop')
            self.state = dict(schema='photoshop-guard.v1', host=host, phase='inflight', owner_pid=os.getpid(), sender_pid=None, command_sha256=hashlib.sha256('\0'.join(command).encode()).hexdigest())
            self.save()
            try:
                if preflight is not None:
                    result = self.sender(preflight, min(deadline, time.monotonic()+7), 'preflight')
                    if not result.stdout.strip():
                        raise RuntimeError('PS_GUARD_PREFLIGHT_EMPTY')
                if host_fn() != host:
                    raise RuntimeError('PS_GUARD_HOST_CHANGED')
                result = self.sender(command, deadline, 'execute')
                if host_fn() != host:
                    raise RuntimeError('PS_GUARD_HOST_CHANGED')
                self.save(phase='ready', reason=None)
                return result
            except BaseException:
                self.save(phase='quarantined', reason=self.state.get('reason') or 'incomplete_transaction')
                raise
        finally:
            lock.close()

def main():
    parser = argparse.ArgumentParser()
    parser.add_argument('--timeout', type=float, default=55)
    parser.add_argument('command', nargs=argparse.REMAINDER)
    args = parser.parse_args()
    command = args.command[1:] if args.command[:1] == ['--'] else args.command
    if not command or command[0] != '/usr/bin/osascript':
        parser.error('only /usr/bin/osascript may be sent to the Photoshop guard')
    probe = ['/usr/bin/osascript', '-e', 'with timeout of 5 seconds\n tell application id "com.adobe.Photoshop"\n do javascript "app.version"\n end tell\nend timeout']
    try:
        result = Guard().run(command, args.timeout, preflight=probe)
        sys.stdout.write(result.stdout)
        sys.stderr.write(result.stderr)
    except Exception as e:
        print(str(e), file=sys.stderr)
        return 70
    return 0

if __name__ == '__main__':
    sys.exit(main())
