"""Focused policy and queue tests. No live commands or personal data."""
import json
import os
import subprocess
import tempfile
import unittest
from pathlib import Path
from unittest.mock import patch

import project_protection as p


class ProtectionTests(unittest.TestCase):
    def setUp(self):
        temp = tempfile.TemporaryDirectory()
        self.addCleanup(temp.cleanup)
        self.home = Path(temp.name).resolve()
        self.root = self.home / 'example'
        self.root.mkdir()
        (self.root / 'README.md').write_text('synthetic')
        self.key = self.home / 'pass'
        self.key.touch(mode=0o600)
        self.cfg: dict = {'schema': 1, 'project': 'example', 'device': 'guest', 'root': str(self.root),
                    'include': ['README.md'], 'required': ['README.md'], 'passwordFile': str(self.key)}
        env = patch.dict(os.environ, HOME=str(self.home), AICO_DATA_DIR=str(self.home / 'state'))
        env.start()
        self.addCleanup(env.stop)
        self.profile, self.base = p.paths('example')

    def test_no_configuration_is_not_a_success(self):
        with patch('sys.argv', ['cli', '--project', 'example', 'status']), patch('builtins.print') as out:
            self.assertEqual(p.main(), 0)
            record = json.loads(out.call_args.args[0])
            self.assertEqual(record['state'], 'unknown')
            self.assertFalse(record['enrolled'])
        self.assertFalse(self.base.exists())
        with self.assertRaises(p.Problem):
            p.paths('../other')

    def test_plan_does_not_initialize_and_validates_selection(self):
        p.check_profile(self.cfg, 'example')
        with patch('project_protection.Store.command', side_effect=AssertionError):
            self.assertFalse(p.plan(self.cfg)['reportsEnabled'])
            self.assertFalse(self.base.exists())
            (self.root / 'README.md').unlink()
            with self.assertRaises(ValueError):
                p.plan(self.cfg)

    def test_private_policy_and_scoped_recovery_keys(self):
        self.key.chmod(0o644)
        with self.assertRaises(p.Problem):
            p.private_file(self.key)
        for cfg in (dict(self.cfg, project='wrong'), dict(self.cfg, passwordFile=str(self.root / 'key')),
                    dict(self.cfg, root=str(self.home)), dict(self.cfg, reportTo={'recipient': 'not-a-pin'})):
            with self.assertRaises(p.Problem):
                p.check_profile(cfg, 'example')
        for address in ('http://other', 'rest:https://example.org/other/guest', 'rest:https://a@site/example/guest',
                        'rest:http://site/example/guest', 'rclone:test:wrong', str(self.root / 'other')):
            with self.assertRaises(p.Problem):
                p.check_profile(dict(self.cfg, replica={'repository':address, 'authFile':str(self.key),
                                                       'passwordFile':str(self.home / 'other')}), 'example')

    def test_scoped_store_ignores_ambient_command_and_suppresses_child_errors(self):
        config = self.home / 'rclone'
        config.touch(mode=0o600)
        config.write_text('[dedicated]\ntype = drive\n')
        self.cfg['replica'] = {'repository':'rclone:dedicated:recovery/example/guest','passwordFile':str(self.home / 'other'),
                               'rcloneConfig':str(config)}
        (self.home / 'other').touch(mode=0o600)
        p.check_profile(self.cfg, 'example')
        store = p.Store(self.cfg, self.base, True)
        with patch.dict(os.environ, RESTIC_PASSWORD_COMMAND='not-a-command'), patch('subprocess.run') as call:
            call.return_value = subprocess.CompletedProcess([], 1, b'', b'private diagnostic')
            with self.assertRaisesRegex(p.Problem, '^Restic could not snapshots the replica.$'):
                store.points()
            self.assertNotIn('RESTIC_PASSWORD_COMMAND', call.call_args.kwargs['env'])
            self.assertNotIn(str(config), call.call_args.args[0])
        config.write_text('[dedicated]\ntype = local\n')
        with self.assertRaises(p.Problem):
            store.points()

    def test_unchanged_projection_uses_no_child_process(self):
        self.base.mkdir(parents=True)
        repo = self.base / 'repository'
        repo.mkdir()
        (repo / 'config').touch()
        record = p.read_status(self.base, 'example')
        point = {'id':'a'*64, 'tree':'b'*64, 'at': p.now()}
        with patch.object(p.Store, 'save', return_value=point['id']), patch.object(p.Store, 'points', return_value=[point]), \
                patch.object(p, 'verify_copy', side_effect=lambda *_:{'sha256':record['snapshot']}):
            p.run(self.cfg, self.base, record)
        with patch.object(p.Store, 'command', side_effect=AssertionError):
            self.assertEqual(p.run(self.cfg, self.base, record)['state'], 'local')
            with self.assertRaises(p.Problem):
                p.run(dict(self.cfg, device='other'), self.base, record)
            self.assertEqual(record['state'], 'failed')

    def test_bad_replay_cannot_clear_on_unchanged_input(self):
        self.base.mkdir(parents=True)
        record = p.read_status(self.base, 'example')
        prior = p.now()
        record.update(verifiedAt=prior, snapshot='old', state='local')
        point = {'id': 'a'*64}
        store = p.Store(self.cfg, self.base)
        with patch.object(p, 'verify_copy', return_value={'sha256': 'mismatch'}), self.assertRaises(p.Problem):
            p.check_latest(store, point, self.base, record)
        self.assertEqual(record['state'], 'failed')
        self.assertEqual(record['verifiedAt'], prior)
        self.assertTrue(record['verificationFailedAt'])
        with patch.object(p, 'capture_changes'), patch.object(p, 'deliver',return_value=(store,point)), \
                patch.object(p, 'verify_copy',return_value={'sha256': 'old'}) as check:
            p.run(self.cfg, self.base, record)
            check.assert_called_once()
        self.assertEqual(record['state'], 'local')
        self.assertIsNone(record['verificationFailedAt'])

    def test_receipts_require_matching_tree_and_origin(self):
        row = {'id':'a'*64, 'tree':'b'*64, 'at':1}
        for field in ('tree','original'):
            replica = {**row, 'original':row['id'],field:'c'*64}
            self.assertEqual(p.delivered([row],[replica]), ([row],None))
        self.assertEqual(p.delivered([row],[dict(row, original=row['id'])]), ([],1))

    def test_schedule_registers_only_the_enrolled_device(self):
        with patch('subprocess.run') as cmd:
            cmd.return_value = subprocess.CompletedProcess([], 0)
            p.schedule('example')
            args = cmd.call_args.args[0]
            self.assertEqual(args[args.index('--hosts') + 1], 'this')
            self.assertEqual(args[args.index('--every') + 1], str(p.POLICY['everyMinutes']))
            self.assertEqual(args[args.index('--command') + 1:], ['st','-P','example','protection','run'])

    def test_retention_preserves_input_and_never_expires_a_store(self):
        points = [{'at':p.now()-i*86_400_000} for i in range(70)]
        with patch('subprocess.run', side_effect=AssertionError):
            preview = list(p.retention(points, p.POLICY['retention']['personal']))
            self.assertEqual(sum(bool(row['keepFor']) for row in preview), 30)
            self.assertTrue(all('keepFor' not in row for row in points))
            self.assertIn('month', next(p.retention(points, p.POLICY['retention']['project']))['keepFor'])


if __name__ == '__main__':
    unittest.main()
