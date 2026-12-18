"""Enrolled project protection. Can recover from an independent machine without Aico."""
from __future__ import annotations

import argparse
import configparser
import fcntl
import hashlib
import json
import os
import re
import shutil
import stat
import subprocess
import sys
import tarfile
import tempfile
import time
from contextlib import contextmanager, nullcontext
from datetime import UTC, datetime
from pathlib import Path
from urllib.parse import urlsplit

import project_archive as archive

POLICY = json.loads((Path(__file__).resolve().parents[1] / 'data/project-protection.json').read_bytes())
NAME = re.compile(r"[a-z0-9][a-z0-9_-]{0,99}")
HASH = re.compile("[0-9a-f]{64}")
ARCHIVE = "project.tar"


class Problem(Exception):
    """Only fixed, non-sensitive diagnostics may be printed by a routine."""


def require(condition, message):
    if not condition:
        raise Problem(message)


def now():
    return time.time_ns() // 1_000_000


def data_dir():
    return Path(os.environ.get('AICO_DATA_DIR') or
                Path(os.environ.get('XDG_STATE_HOME') or Path.home() / '.local/state') / 'aico')


def plain(path):
    path = Path(path)
    require(path.is_absolute() and path.resolve() == path and path != Path('/'),
            'Use an absolute path without links.')
    return path


def private_file(path):
    info = plain(path).lstat()
    require(stat.S_ISREG(info.st_mode) and info.st_uid == os.getuid() and not info.st_mode & 0o077,
            'Use a private file owned by this account.')
    return Path(path)


def make_private(path):
    plain(path).mkdir(mode=0o700, parents=True, exist_ok=True)
    info = path.lstat()
    require(stat.S_ISDIR(info.st_mode) and info.st_uid == os.getuid() and not info.st_mode & 0o077,
            'Use a private folder owned by this account.')


def write(path, value):
    with tempfile.TemporaryDirectory(dir=path.parent) as tmp:
        staged = Path(tmp) / 'record'
        with staged.open('xb') as stream:
            os.fchmod(stream.fileno(), 0o600)
            stream.write(json.dumps(value, sort_keys=True).encode())
            stream.flush()
            os.fsync(stream.fileno())
        staged.replace(path)


def retention(points, policy):
    """A preview only. Never invoke forget, prune, or delete."""
    seen = {unit: set() for unit in ('hour', 'day', 'week', 'month')}
    current = now()
    for point in sorted(points, key=lambda p: p['at'], reverse=True):
        dt = datetime.fromtimestamp(point['at'] / 1000, UTC)
        hours = (current - point['at']) / 3_600_000
        reasons = []
        if hours < policy.get('recentHours', 0):
            reasons.append('recent')
        for unit, key, limit in (
            ('hour', dt.strftime('%Y-%m-%d-%H'), policy.get('hourlyDays', 0) * 24),
            ('day', dt.date(), policy.get('daily', 0)),
            ('week', dt.isocalendar()[:2], policy.get('weekly', 0)),
            ('month', (dt.year, dt.month), policy.get('monthly', 0)),
        ):
            if key not in seen[unit] and len(seen[unit]) < limit and (unit != 'hour' or hours < limit):
                seen[unit].add(key)
                reasons.append(unit)
        yield {**point, 'keepFor': reasons}


def check_profile(cfg, project, recovery=False):
    require(isinstance(cfg, dict) and cfg.get('schema') == 1 and cfg.get('project') == project and
            NAME.fullmatch(project) and NAME.fullmatch(cfg['device']), 'Check project and device identity.')
    require(set(cfg) <= {'schema', 'project', 'device', 'root', 'include', 'required', 'passwordFile',
                         'replica', 'reportTo', 'retention'}, 'Unknown protection option.')
    require(cfg.get('retention', 'project') in ('project', 'personal'), 'Select project or personal retention.')
    root = None
    if not recovery:
        require(all(isinstance(cfg[k], list) and cfg[k] and all(isinstance(s, str) and s for s in cfg[k])
                    for k in ('include', 'required')), 'Select project paths and required inputs.')
        root = plain(cfg['root'])
        require(root != Path.home() and not Path.home().is_relative_to(root)
                and not data_dir().resolve().is_relative_to(root), 'Choose a dedicated project folder.')
        require(not plain(cfg['passwordFile']).is_relative_to(root), 'Store recovery keys outside the project.')
    report = cfg.get('reportTo')
    if report is not None:
        require(isinstance(report, dict) and set(report) == {'repoId', 'recipient'} and
                type(report['repoId']) is int and report['repoId'] > 0 and HASH.fullmatch(report['recipient']),
                'Check the project repository and receiving device.')
    replica = cfg.get('replica')
    if replica is None:
        return
    require(isinstance(replica, dict) and set(replica) <= {
            'repository','passwordFile','rcloneConfig','authFile','caFile','offsite'},
            'Check the secondary recovery destination.')
    require(type(replica.get('offsite', False)) is bool, 'Check the replica location.')
    for field in ('passwordFile', 'rcloneConfig', 'authFile', 'caFile'):
        if field in replica:
            path = plain(replica[field])
            require(root is None or not path.is_relative_to(root), 'Store recovery keys outside the project.')
    remote = replica['repository']
    suffix = '/' + project + '/' + cfg['device']
    if remote.startswith('rclone:'):
        require(re.fullmatch(r'rclone:[a-zA-Z0-9_-]+:[a-zA-Z0-9_/-]+', remote)
                and remote.endswith(suffix) and 'rcloneConfig' in replica, 'Use a dedicated Drive project repository.')
    elif remote.startswith('rest:'):
        url = urlsplit(remote[5:])
        require(url.scheme == 'https' and url.hostname and not url.username and not url.password
                and not url.query and not url.fragment and re.fullmatch('[a-zA-Z0-9_/-]+', url.path)
                and url.path.rstrip('/').endswith(suffix) and 'authFile' in replica,
                'Use an authenticated HTTPS project repository.')
    else:
        target = plain(remote)
        require((root is None or not target.is_relative_to(root)) and not target.is_relative_to(data_dir().resolve())
                and not replica.get('offsite'),
                'Use a separate repository outside the source and Aico state.')
    require(recovery or replica['passwordFile'] != cfg['passwordFile'], 'Use a different recovery key for the replica.')


class Store:
    """Restic owns encryption, content-defined deduplication and snapshot integrity."""
    def __init__(self, cfg, base, replica=False):
        self.cfg = cfg
        self.local = base / 'repository'
        self.location = str(self.local)
        self.remote = False
        self.replica = replica
        self.spec = cfg
        if replica:
            self.spec = cfg['replica']
            self.location = self.spec['repository']
            self.remote = self.location.startswith(('rclone:', 'rest:'))
        self.tag = 'project-' + cfg['project']
        self.offsite = self.remote and self.spec.get('offsite', self.location.startswith('rclone:'))

    def command(self, *args, source=None, output=None):
        # No ambient RESTIC_* overrides. Never log paths, child output or credentials.
        env = {k: os.environ[k] for k in ('PATH', 'HOME', 'LANG', 'XDG_CACHE_HOME') if k in os.environ}
        env['RESTIC_PASSWORD_FILE'] = str(private_file(self.spec['passwordFile']))
        backend = self.spec
        if args[0] == 'init' and 'replica' in self.cfg:
            backend = self.cfg['replica']
            env['RESTIC_FROM_PASSWORD_FILE'] = str(private_file(backend['passwordFile']))
            args = (*args, '--from-repo', backend['repository'], '--copy-chunker-params')
        location = backend.get('repository', '')
        if location.startswith('rclone:'):
            config = private_file(backend['rcloneConfig'])
            parser = configparser.RawConfigParser()
            parser.read(config)
            require(parser.get(location.split(':')[1], 'type') == 'drive',
                    'Use the configured Google Drive backend.')
            env['RCLONE_CONFIG'] = str(config)
        if location.startswith('rest:'):
            account = json.loads(private_file(backend['authFile']).read_bytes())
            if 'caFile' in backend:
                env['RESTIC_CACERT'] = str(private_file(backend['caFile']))
            env['RESTIC_REST_USERNAME'] = account['username']
            env['RESTIC_REST_PASSWORD'] = account['password']
        if args[0] == 'copy':
            env['RESTIC_FROM_PASSWORD_FILE'] = str(private_file(self.cfg['passwordFile']))
        with (tempfile.TemporaryDirectory() if 'RCLONE_CONFIG' in env else nullcontext()) as folder:
            if folder:
                # Reads and copies alike can trigger an OAuth refresh. Never
                # race an office backup over its writable configuration.
                copied = Path(folder) / 'drive.conf'
                copied.touch(mode=0o600)
                shutil.copyfile(env['RCLONE_CONFIG'], copied)
                env['RCLONE_CONFIG'] = str(copied)
            result = subprocess.run(['restic', '-r', self.location, *args], env=env, check=False,
                                    stdin=source if source else subprocess.DEVNULL,
                                    stdout=output if output else subprocess.PIPE, stderr=subprocess.DEVNULL)
        require(result.returncode == 0, 'Restic could not ' + args[0] + ' the ' +
                ('replica.' if self.replica else 'local recovery point.'))
        return result.stdout

    def points(self):
        rows = json.loads(self.command('snapshots', '--json', '--no-lock', '--host', self.cfg['device'],
                                       '--tag', self.tag))
        result = []
        for row in rows:
            require(HASH.fullmatch(row['id']) and HASH.fullmatch(row.get('original', row['id']))
                    and row['hostname'] == self.cfg['device'] and self.tag in row['tags']
                    and row['paths'] == ['/' + ARCHIVE], 'Unexpected project recovery point.')
            result.append({'id': row['id'], 'original': row.get('original', row['id']),
                           'at': int(datetime.fromisoformat(row['time']).timestamp() * 1000),
                           'tree': row['tree']})
        return sorted(result, key=lambda v: v['at'])

    def save(self, path):
        with path.open('rb') as stream:
            output = self.command('backup', '--json', '--host', self.cfg['device'], '--tag', self.tag,
                                  '--stdin', '--stdin-filename', ARCHIVE, source=stream)
        summaries = [row for row in map(json.loads, output.splitlines()) if row.get('message_type') == 'summary']
        require(len(summaries) == 1, 'Missing backup summary.')
        identifier = summaries[0]['snapshot_id']
        require(HASH.fullmatch(identifier), 'Missing backup receipt.')
        return identifier

    def transfer(self, points):
        if points:
            self.command('copy', '--from-repo', str(self.local), *(row['id'] for row in points))

    def replay(self, point, folder, destination):
        path = folder / ARCHIVE
        with path.open('xb') as target:
            self.command('dump', '--no-lock', '--no-cache', point['id'], '/' + ARCHIVE, output=target)
        return archive.restore(path, destination)


def delivered(local, replica):
    stored = {(p['original'], p['tree']) for p in replica}
    missing = [p for p in local if (p['id'], p['tree']) not in stored]
    confirmed = [p['at'] for p in local if (p['id'], p['tree']) in stored]
    return missing, max(confirmed, default=None)


@contextmanager
def locked(base):
    make_private(base)
    with os.fdopen(os.open(base / 'lock', os.O_CREAT | os.O_RDWR | os.O_NOFOLLOW, 0o600), 'r+') as stream:
        fcntl.flock(stream, fcntl.LOCK_EX)
        yield


def read_status(base, project):
    path = base / 'status.json'
    if not path.exists():
        return {'schema': 1, 'project': project, 'state': 'unknown', 'pending': 0, 'capturedAt': None,
                    'uploadedAt': None, 'verifiedAt': None}
    record = json.loads(private_file(path).read_bytes())
    require(record['project'] == project and record['schema'] == 1, 'Check the local receipt.')
    return record


def save_status(base, record):
    record.update(checkedAt=now(), intervalMinutes=POLICY['everyMinutes'],
                  targetMinutes=POLICY['targetMinutes'])
    write(base / 'status.json', record)


def choose(points, identifier):
    if identifier == 'latest' and points:
        return points[-1]
    matches = [v for v in points if v['id'] == identifier]
    require(len(matches) == 1, 'Choose an existing recovery point by full ID or latest.')
    return matches[0]


def verify_copy(store, point, base, target=None):
    # Decrypt only in private, ephemeral staging. The restore engine validates
    # every entry and publishes the new folder only after the manifest matches.
    with tempfile.TemporaryDirectory(dir=base) as tmp:
        folder = Path(tmp)
        return store.replay(point, folder, target or folder / 'replay')


def capture_changes(cfg, base, record, store):
    source = (Path(cfg['root']), cfg['include'], cfg['required'])
    before = archive.fingerprint(*source)
    if before == record.get('fingerprint') and (store.local / 'config').is_file():
        return
    with tempfile.TemporaryDirectory(dir=base) as tmp:
        captured = now()
        path = Path(tmp) / ARCHIVE
        result = archive.capture(*source, path)
        require(archive.fingerprint(*source) == before, 'Project changed during capture.')
        identifier = store.save(path)
        record.update(fingerprint=before, capturedAt=captured, localId=identifier,
                      snapshot=result['sha256'], pending=record['pending'] + 1,
                      oldestPendingAt=record.get('oldestPendingAt') or captured,
                      state='pending' if 'replica' in cfg else 'local')
        save_status(base, record)


def deliver(cfg, base, record, store):
    local = store.points()
    newest = choose(local, record['localId'])
    if 'replica' not in cfg:
        return store, newest
    replica = Store(cfg, base, True)
    copies = replica.points()
    # A previously accepted point can expire under destination retention.
    # Never republish that history. Send only the current point and queued changes.
    start = record.get('oldestPendingAt') or newest['at']
    queue = [p for p in local if p['at'] >= start or p['id'] == newest['id']]
    missing, _ = delivered(queue, copies)
    if missing:
        record.update(state='pending', pending=len(missing),
                      oldestPendingAt=min(start, missing[0]['at']))
        save_status(base, record)
        replica.transfer(missing)
        copies = replica.points()
        missing, _ = delivered(queue, copies)
        require(not missing, 'Copy unconfirmed. The local queue will retry.')
    selected = next(p for p in copies if p['original'] == newest['id'] and p['tree'] == newest['tree'])
    return replica, selected


def check_latest(store, point, base, record):
    try:
        proof = verify_copy(store, point, base)
        require(proof['sha256'] == record['snapshot'], 'The restored manifest does not match.')
    except Exception:
        record.update(state='failed', verificationFailedAt=now())
        raise
    record.update(verifiedAt=now(), verifiedTarget='replica' if store.replica else 'local',
                  verifiedId=point['id'], verificationFailedAt=None)
    return proof


def run(cfg, base, record):
    store = Store(cfg, base)
    profile_hash = hashlib.sha256(json.dumps(cfg, sort_keys=True).encode()).hexdigest()
    try:
        require(record.get('policy', profile_hash) == profile_hash,
                'Selection or recipient changed. Check enrollment before continuing.')
        record['policy'] = profile_hash
        failure = None
        try:
            capture_changes(cfg, base, record, store)
        except (ValueError, OSError, Problem, tarfile.TarError) as error:
            if not record.get('localId') or not record['pending']:
                raise
            # Keep delivering earlier good captures even when a new source is unavailable.
            failure = error
        check_due = (record.get('verificationFailedAt') or
                     now() - (record.get('verifiedAt') or 0) >= POLICY['sampleDays'] * 86_400_000)
        if record['state'] in ('protected', 'replicated', 'local') and not check_due and not record['pending']:
            return record
        try:
            target, selected = deliver(cfg, base, record, store)
        except Problem:
            if not (failure or record.get('verificationFailedAt')) and record['pending'] and 'replica' in cfg:
                record['state'] = 'pending'
                if now() - record['oldestPendingAt'] < POLICY['targetMinutes'] * 60_000:
                    return record
            raise
        # Never count snapshot metadata alone as proof that a remote copy works.
        changed = record.get('verifiedId') != selected['id']
        if check_due or (target.replica and changed):
            check_latest(target, selected, base, record)
        if target.replica:
            record['replicaAt'] = record['capturedAt']
            if target.offsite and (changed or not record.get('uploadedAt')):
                record['uploadedAt'] = now()
        state = 'protected' if target.offsite else 'replicated' if target.remote else 'local'
        record.update(state=state, pending=0, oldestPendingAt=None)
        if failure is not None:
            raise failure
        return record
    except Exception:
        record['state'] = 'failed'
        raise
    finally:
        save_status(base, record)


def paths(project):
    require(isinstance(project, str) and NAME.fullmatch(project), 'Use st -P PROJECT protection.')
    return (Path.home() / '.config/aico/project-protection' / (project + '.json'),
            data_dir() / 'project-protection' / project)


def plan(cfg):
    root = Path(cfg['root'])
    selection = archive.summary(root, cfg['include'], cfg['required'])
    replica = cfg.get('replica')
    target = None
    if replica:
        address = replica['repository']
        target = 'drive' if address.startswith('rclone:') else 'https' if address.startswith('rest:') else 'disk'
    return {'project': cfg['project'], 'device': cfg['device'], 'include': cfg['include'], 'required': cfg['required'],
                'selection': selection, 'replica': target, 'reportsEnabled': 'reportTo' in cfg,
                'resticAvailable': bool(shutil.which('restic')),
                'intervalMinutes': POLICY['everyMinutes'], 'targetMinutes': POLICY['targetMinutes'],
                'retentionPreview': POLICY['retention'][cfg.get('retention', 'project')]}


def enroll(cfg, profile, base):
    # Explicit enrollment is the sole writer of policy. Never merge a new
    # recipient or a different destination into a pre-existing enrollment.
    details = plan(cfg)
    make_private(profile.parent)
    if profile.exists():
        require(json.loads(private_file(profile).read_bytes()) == cfg, 'An existing policy differs. Keep it intact.')
    store = Store(cfg, base)
    if not store.local.exists():
        store.command('init')
    store.points()
    if 'replica' in cfg:
        Store(cfg, base, True).points()
    if not profile.exists():
        # A restored state directory can outlive its policy. An old queue
        # must never be delivered under a new device or destination.
        existing = read_status(base, cfg['project'])
        binding = hashlib.sha256(json.dumps(cfg, sort_keys=True).encode()).hexdigest()
        require(existing.get('policy', binding) == binding, 'This recovery queue belongs to a different policy.')
        write(profile, cfg)
    return dict(**details, enrolled=True)


def schedule(project):
    kind = 'protect-' + hashlib.sha256(project.encode()).hexdigest()[:16]
    command = ['st', '-P', project, 'protection', 'run']
    listing = subprocess.run(['st', 'routines', 'list', kind, '--json'], stdin=subprocess.DEVNULL,
                             capture_output=True, check=False)
    require(listing.returncode == 0, 'Cannot check existing routines.')
    existing = [r for r in json.loads(listing.stdout) if r['kind'] == kind]
    if existing:
        row = existing[0]
        require(len(existing) == 1 and row['source'] == 'registered' and row['project'] == project
                and row['command'] == command and row['every_min'] == POLICY['everyMinutes']
                and row['scope'] == 'user' and row['hosts'] == [row['home']],
                'An existing routine differs. Check st routines list.')
        return {'scheduled': not row['paused'], 'routine': kind, 'paused': row['paused']}
    result = subprocess.run(['st', 'routines', 'add', '--project', project, '--kind', kind,
                             '--what', 'Protect changes to ' + project, '--hosts', 'this',
                             '--every', str(POLICY['everyMinutes']), '--command', *command],
                            stdin=subprocess.DEVNULL, capture_output=True, check=False)
    require(result.returncode == 0, 'Unable to register the local routine. Check st routines list.')
    return {'scheduled': True, 'routine': kind}


def verify_enrolled(store, base, project, identifier):
    with locked(base):
        record = read_status(base, project)
        watching = store.replica or 'replica' not in store.cfg
        try:
            point = choose(store.points(), identifier)
            if not watching or point['original'] != record.get('localId'):
                require(not (watching and identifier == 'latest' and record.get('localId') and not record['pending']),
                        'The expected latest generation is missing.')
                return verify_copy(store, point, base)
            return check_latest(store, point, base, record)
        except Exception:
            if watching and identifier == 'latest' and record.get('localId'):
                record.update(state='failed', verificationFailedAt=now())
            raise
        finally:
            # Manual checks never refresh the scheduled capture heartbeat.
            if watching and record.get('localId'):
                write(base / 'status.json', record)


def execute(args):
    project = args.project
    profile, base = paths(project)
    if args.verb == 'status':
        record = read_status(base, project)
        return dict(record, enrolled=profile.is_file(), targetMinutes=POLICY['targetMinutes'])
    cfg = json.loads(private_file(args.file or profile).read_bytes())
    recovery = bool(args.file and args.verb in ('list', 'retention', 'verify', 'restore') and args.target == 'replica')
    check_profile(cfg, project, recovery=recovery)
    if args.verb == 'plan':
        return plan(cfg)
    if args.verb == 'schedule':
        return schedule(project)
    if args.verb in ('list', 'retention', 'restore', 'verify'):
        require(args.target == 'local' or 'replica' in cfg, 'No replica configured for this project.')
        store = Store(cfg, base, args.target == 'replica')
        if args.verb == 'verify' and not args.file:
            return verify_enrolled(store, base, project, args.snapshot)
        points = store.points()
        if args.verb == 'list':
            return points
        if args.verb == 'retention':
            return {'preview': True, 'points': list(retention(points, POLICY['retention'][cfg.get('retention', 'project')]))}
        point = choose(points, args.snapshot)
        if args.verb == 'restore':
            dest = plain(args.to)
            require((recovery or not dest.is_relative_to(Path(cfg['root']))) and not dest.is_relative_to(base)
                    and not dest.is_relative_to(store.local)
                    and (store.remote or not dest.is_relative_to(Path(store.location))),
                    'Restore outside the source and the protection folder.')
            return verify_copy(store, point, dest.parent, dest)
        return verify_copy(store, point, None)
    with locked(base):
        if args.verb == 'enroll':
            result = enroll(cfg, profile, base)
            if args.schedule:
                result.update(schedule(project))
            return result
        require(args.verb == 'run', 'Choose a protection command.')
        return run(cfg, base, read_status(base, project))


def main():
    parser = argparse.ArgumentParser(description=__doc__, prog='st -P PROJECT protection',
                                     allow_abbrev=False,
                                     epilog='st protection machines shows authorized machine and project reports.')
    parser.add_argument('--project', default=os.environ.get('ST_PROJECT_ID'))
    commands = parser.add_subparsers(dest='verb', required=True)
    for verb, hint in (
        ('plan', 'check a private selection without transferring data'),
        ('enroll', 'install an approved policy and initialize its local encrypted repository'),
        ('schedule', 'register the local recurring check after enrollment'),
        ('run', 'capture changes now and deliver pending recovery points'),
        ('status', 'read last known protection without opening any repository'),
        ('list', 'list recorded recovery points'),
        ('retention', 'preview retention without deleting any data'),
        ('verify', 'restore and verify in temporary isolation'),
        ('restore', 'recover to a new directory without activating the data'),
    ):
        command = commands.add_parser(verb, help=hint)
        command.set_defaults(file=None)
        if verb == 'enroll':
            command.add_argument('--schedule', action='store_true', help='also register recurring project copies')
        if verb in ('plan', 'enroll', 'list', 'retention', 'verify', 'restore'):
            command.add_argument('--file', type=Path, required=verb == 'enroll', help='absolute private policy path')
        if verb in ('list', 'retention', 'verify', 'restore'):
            command.add_argument('--target', choices=['local', 'replica'], default='local')
        if verb in ('verify', 'restore'):
            command.add_argument('snapshot', help='full snapshot ID or latest')
        if verb == 'restore':
            command.add_argument('--to', required=True, type=Path, help='new absolute destination')
    try:
        print(json.dumps(execute(parser.parse_args()), sort_keys=True))
    except Problem as error:
        print(str(error), file=sys.stderr)
        return 1
    except (ValueError, OSError, TypeError, KeyError, AttributeError, tarfile.TarError, configparser.Error):
        print('Check the private policy, required project inputs, storage and recovery permissions.', file=sys.stderr)
        return 1
    return 0


if __name__ == '__main__':
    os.umask(0o077)
    sys.exit(main())
