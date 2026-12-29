import importlib.util
import pathlib
import tempfile
import tarfile
from types import SimpleNamespace
import unittest
from unittest.mock import patch
spec=importlib.util.spec_from_file_location('worker_switch',pathlib.Path(__file__).with_name('worker-release-switch.py'));m=importlib.util.module_from_spec(spec);spec.loader.exec_module(m)
class SwitchSafety(unittest.TestCase):
 def test_new_cpu_dropin_must_sort_after_the_previous_optimization_dropin(self):
  previous='/etc/systemd/system/happy-automation-worker.service.d/zzzzzzzz-worker-optimization-608d9352d586.conf'
  with self.assertRaisesRegex(RuntimeError,'DROPIN_ORDER_CONFLICT'):
   m.verify_dropin_precedence('/etc/systemd/system/happy-automation-worker.service.d/zzzzzzzz-worker-cpu-fix-6c9128cbf612.conf',[previous])
  m.verify_dropin_precedence('/etc/systemd/system/happy-automation-worker.service.d/zzzzzzzzz-worker-cpu-fix-6c9128cbf612.conf',[previous])
 def test_effective_entry_checks_the_merged_systemd_argv_before_start(self):
  with tempfile.TemporaryDirectory() as root:
   switch=self.fixture(root)
   good='{ path=/node ; argv[]=/node /new/worker --config '+str(m.CONFIG)+' ; ignore_errors=no ; }'
   with patch.object(m,'command',return_value=good):switch.effective_entry('/new/worker')
   with patch.object(m,'command',return_value=good.replace('/new/worker','/old/worker')):
    with self.assertRaisesRegex(RuntimeError,'EFFECTIVE_WORKER_ENTRY_MISMATCH'):switch.effective_entry('/new/worker')
   with patch.object(m,'command',return_value=good+good):
    with self.assertRaisesRegex(RuntimeError,'EFFECTIVE_WORKER_ENTRY_MISMATCH'):switch.effective_entry('/new/worker')
 def test_dynamic_model_policy_follows_machine_without_adding_permission_modes(self):
  before={'version':1,'agents':[{'agent':'codex','models':['old-model'],'permissionModes':['read-only']}]}
  result=m.dynamic_model_policy(before)
  self.assertEqual([a['agent'] for a in result['agents']],['codex','claude','agy'])
  self.assertTrue(all(a['modelSource']=='machine' and a['models']==[] for a in result['agents']))
  self.assertEqual([a['permissionModes'] for a in result['agents']],[['read-only'],[],[]])
  self.assertEqual(before['agents'][0]['models'],['old-model'])
 def test_dynamic_model_policy_refuses_unexpected_existing_agents(self):
  with self.assertRaisesRegex(RuntimeError,'UNAPPROVED_MODEL_AGENT'):
   m.dynamic_model_policy({'version':1,'agents':[{'agent':'unapproved','models':[],'permissionModes':[]}]})
 def fixture(self,root):
  return m.Switch({'directory':root,'dropin':root+'/release.conf','unitFragment':root+'/unit','unitSHA256':'expected','oldPID':123,'oldStartTicks':'7','oldInvocationID':'a'*32,'oldEntry':'/old/worker','newEntry':'/new/worker','nodeExecutable':'/node','oldConfigSHA256':'old','candidateConfigSHA256':'new','dropinSHA256':'drop','configMode':0o400,'configUID':1000,'configGID':1000})
 def test_changed_process_fails_before_stop_or_config_write(self):
  with tempfile.TemporaryDirectory() as root:
   s=self.fixture(root)
   with patch.object(s,'record'),patch.object(s,'candidate_files',return_value=(b'{}',b'')),patch.object(s,'verify_base',return_value={'MainPID':'123'}),patch.object(m,'process',return_value=None),patch.object(m,'metadata',return_value=None),patch.object(s,'stop') as stop,patch.object(m,'atomic') as atomic:
    with self.assertRaisesRegex(RuntimeError,'OLD_WORKER_IDENTITY_CHANGED'):s.run()
    stop.assert_not_called();atomic.assert_not_called();self.assertFalse(s.stop_attempted)
 def test_unknown_owner_metadata_is_retained_no_restart_or_lock_steal(self):
  with tempfile.TemporaryDirectory() as root:
   s=self.fixture(root);state=pathlib.Path(root)/'state';state.write_text('fixture-metadata')
   with patch.object(s,'verify_base',return_value={'MainPID':'0','ActiveState':'inactive','SubState':'dead','InvocationID':''}),patch.object(m,'command') as command,patch.object(m,'STATE',state),patch.object(m,'LOCK',pathlib.Path(root)/'lock'):
    with self.assertRaisesRegex(RuntimeError,'OWNER_METADATA_NOT_RELEASED'):s.stop('/old/worker')
    command.assert_called_once_with(['systemctl','stop',m.UNIT],timeout=45);self.assertTrue(state.exists())
 def test_dropin_verification_covers_install_before_manager_reload_and_rejects_foreign_dropins(self):
  with tempfile.TemporaryDirectory() as root:
   s=self.fixture(root);s.installed=True;s.install_attempted=True
   with patch.object(m,'sha',return_value='expected'),patch.object(m,'unit',return_value={'KillMode':'process','User':'dev','DropInPaths':''}):s.verify_base()
   with patch.object(m,'sha',return_value='expected'),patch.object(m,'unit',return_value={'KillMode':'process','User':'dev','DropInPaths':'/foreign.conf'}):
    with self.assertRaisesRegex(RuntimeError,'UNOWNED_UNIT_DROPIN'):s.verify_base()
 def test_unknown_live_config_is_never_overwritten_by_recovery(self):
  with tempfile.TemporaryDirectory() as root:
   s=self.fixture(root);s.stop_attempted=True
   with patch.object(s,'record'),patch.object(s,'stop'),patch.object(s,'config_metadata'),patch.object(s,'capture_started'),patch.object(m,'sha',return_value='someone-else'),patch.object(m,'atomic') as atomic:
    with self.assertRaisesRegex(RuntimeError,'WORKER_CONFIG_OWNERSHIP_CHANGED'):s.recover()
    atomic.assert_not_called()
 def test_recovery_preserves_original_private_config_owner_and_permissions(self):
  with tempfile.TemporaryDirectory() as root:
   s=self.fixture(root);s.stop_attempted=True;(pathlib.Path(root)/'before-worker.json').write_bytes(b'fixture-only')
   with patch.object(s,'record'),patch.object(s,'stop'),patch.object(s,'config_metadata'),patch.object(s,'effective_entry'),patch.object(s,'capture_started'),patch.object(m,'sha',return_value='new'),patch.object(m,'atomic') as atomic,patch.object(m,'command'),patch.object(s,'ready'),patch.object(s,'changed_sessions',return_value=[]):
    s.recover();atomic.assert_called_once_with(m.CONFIG,b'fixture-only',0o400,1000,1000)
 def test_same_entry_foreign_invocation_or_pid_is_never_stopped(self):
  with tempfile.TemporaryDirectory() as root:
   s=self.fixture(root)
   for pid,invocation in [(123,'b'*32),(124,'a'*32)]:
    u={'MainPID':str(pid),'InvocationID':invocation,'ActiveState':'active','SubState':'running'}
    p={'pid':pid,'startTicks':'7','uid':1000,'exe':'/node','args':[b'/old/worker']}
    with patch.object(s,'verify_base',return_value=u),patch.object(m,'process',return_value=p),patch.object(m,'command') as command:
     with self.assertRaisesRegex(RuntimeError,'UNOWNED_WORKER_INVOCATION'):s.stop('/old/worker')
     command.assert_not_called()
 def test_dangling_lock_is_not_natural_release(self):
  with tempfile.TemporaryDirectory() as root:
   s=self.fixture(root);lock=pathlib.Path(root)/'lock';lock.symlink_to(pathlib.Path(root)/'missing')
   with patch.object(s,'owned_unit',return_value={'MainPID':'0'}),patch.object(m,'command'),patch.object(m,'STATE',pathlib.Path(root)/'state'),patch.object(m,'LOCK',lock):
    with self.assertRaisesRegex(RuntimeError,'OWNER_METADATA_NOT_RELEASED'):s.stop('/old/worker')
    self.assertTrue(lock.is_symlink())
 def test_dropin_installed_before_fsync_error_is_detected_by_its_original_inode(self):
  with tempfile.TemporaryDirectory() as root:
   s=self.fixture(root);s.install_attempted=True;s.dropin.write_bytes(b'fixture');info=s.dropin.stat();s.dropin_identity={'dev':info.st_dev,'ino':info.st_ino}
   fake=SimpleNamespace(st_mode=0o100600,st_uid=0,st_nlink=1,st_dev=info.st_dev,st_ino=info.st_ino)
   with patch.object(pathlib.Path,'lstat',return_value=fake),patch.object(m,'sha',return_value='drop'):s.reconcile_dropin()
   self.assertTrue(s.installed)
   fake.st_ino+=1
   with patch.object(pathlib.Path,'lstat',return_value=fake),patch.object(m,'sha',return_value='drop'):
    with self.assertRaisesRegex(RuntimeError,'DROPIN_OWNERSHIP_CHANGED'):s.reconcile_dropin()
 def test_safe_filter_preserves_inside_relative_pnpm_link_and_rejects_escape(self):
  with tempfile.TemporaryDirectory() as root:
   entry=tarfile.TarInfo('node_modules/.pnpm/package/node_modules/zod');entry.type=tarfile.SYMTYPE;entry.linkname='../../zod/node_modules/zod'
   checked=m.safe_data_filter(entry,root);self.assertEqual(checked.linkname,entry.linkname)
   entry.linkname='../../../../../../outside'
   with self.assertRaisesRegex(RuntimeError,'ARCHIVE_LINK_OUTSIDE_RELEASE'):m.safe_data_filter(entry,root)
 def test_safe_filter_keeps_standard_archive_name_and_special_file_protection(self):
  with tempfile.TemporaryDirectory() as root:
   entry=tarfile.TarInfo('../outside');entry.type=tarfile.SYMTYPE;entry.linkname='inside'
   with self.assertRaises(Exception):m.safe_data_filter(entry,root)
   entry=tarfile.TarInfo('device');entry.type=tarfile.CHRTYPE
   with self.assertRaises(Exception):m.safe_data_filter(entry,root)
 def test_delayed_exec_waits_with_one_pinned_invocation(self):
  with tempfile.TemporaryDirectory() as root:
   s=self.fixture(root);u={'MainPID':'124','ExecMainPID':'124','InvocationID':'b'*32,'ExecMainStartTimestampMonotonic':'501','ActiveState':'active','SubState':'running'}
   bootstrap={'pid':124,'startTicks':'8','uid':0,'exe':'/bootstrap','args':[]};ready={**bootstrap,'uid':1000,'exe':'/node','args':[b'/new/worker']}
   with patch.object(s,'verify_base',return_value=u),patch.object(m,'process',side_effect=[PermissionError(13,'exe'),bootstrap,ready]),patch.object(m.time,'sleep'):
    s.capture_started('/new/worker',500)
   self.assertEqual(s.owner['invocationID'],'b'*32);self.assertEqual(s.owner['startTicks'],'8')
 def test_unreadable_exec_cannot_adopt_another_worker_or_bypass_deadline(self):
  with tempfile.TemporaryDirectory() as root:
   u={'MainPID':'124','ExecMainPID':'124','InvocationID':'b'*32,'ExecMainStartTimestampMonotonic':'501'}
   for changed in [{'MainPID':'125'},{'InvocationID':'c'*32}]:
    s=self.fixture(root)
    with patch.object(s,'verify_base',side_effect=[u,{**u,**changed}]),patch.object(m,'process',side_effect=PermissionError),patch.object(m.time,'sleep'):
     with self.assertRaisesRegex(RuntimeError,'UNOWNED_WORKER_INVOCATION'):s.capture_started('/new/worker',500)
   s=self.fixture(root)
   with patch.object(s,'verify_base',return_value=u),patch.object(m,'process',side_effect=PermissionError),patch.object(m.time,'sleep'),patch.object(m.time,'monotonic',side_effect=[0,1,9]):
    with self.assertRaisesRegex(RuntimeError,'STARTED_WORKER_NOT_IDENTIFIED'):s.capture_started('/new/worker',500)
    self.assertIsNone(s.owner['startTicks'])
 def test_fast_failure_pins_new_invocation_for_recovery_without_adopting_later_restart(self):
  with tempfile.TemporaryDirectory() as root:
   s=self.fixture(root);failed={'MainPID':'0','ExecMainPID':'124','InvocationID':'b'*32,'ExecMainStartTimestampMonotonic':'501','ActiveState':'activating','SubState':'auto-restart'}
   with patch.object(s,'verify_base',return_value=failed):
    with self.assertRaisesRegex(RuntimeError,'STARTED_WORKER_EXITED'):s.capture_started('/new/worker',500)
   self.assertEqual(s.owner['invocationID'],'b'*32)
   with patch.object(s,'verify_base',return_value={**failed,'InvocationID':'c'*32}),patch.object(m,'command') as command:
    with self.assertRaisesRegex(RuntimeError,'UNOWNED_WORKER_INVOCATION'):s.stop('/new/worker')
    command.assert_not_called()
 def test_preserves_pinned_previous_release_dropin_and_rejects_changed_or_unowned_files(self):
  with tempfile.TemporaryDirectory() as root:
   s=self.fixture(root);previous=str(pathlib.Path(root)/'old-release.conf');s.plan['priorDropIns']=[{'path':previous,'sha256':'previous'}]
   fake=SimpleNamespace(st_mode=0o100600,st_uid=0,st_nlink=1)
   unit={'KillMode':'process','User':'dev','DropInPaths':previous}
   def digest(path):return 'previous' if str(path)==previous else 'expected'
   with patch.object(pathlib.Path,'lstat',return_value=fake),patch.object(m,'sha',side_effect=digest),patch.object(m,'unit',return_value=unit):
    s.verify_base();s.install_attempted=True;unit['DropInPaths']=' '.join(sorted([previous,str(s.dropin)]));s.verify_base()
    unit['DropInPaths']+=' /unknown.conf'
    with self.assertRaisesRegex(RuntimeError,'UNOWNED_UNIT_DROPIN'):s.verify_base()
   with patch.object(pathlib.Path,'lstat',return_value=fake),patch.object(m,'sha',return_value='expected'),patch.object(m,'unit',return_value=unit):
    with self.assertRaisesRegex(RuntimeError,'PRIOR_DROPIN_CHANGED'):s.verify_base()
 def candidate(self, root):
  import json
  switch = self.fixture(root)
  release = pathlib.Path(root) / 'new'
  worker = 'packages/happy-cli/bin/happy-control-worker.mjs'
  main = 'packages/happy-cli/dist/daemon/automationMain.mjs'
  for entry in (worker, main):
   (release / entry).parent.mkdir(parents=True)
   (release / entry).write_text('export {}')
  importers = {pkg: {} for pkg in ('.', 'packages/happy-cli', 'packages/happy-agent', 'packages/happy-wire')}
  for pkg in importers:
   (release / pkg).mkdir(parents=True, exist_ok=True)
   (release / pkg / 'package.json').write_text('{}')
  (release / 'packages/happy-cli/package.json').write_text('{"dependencies":{"runtime":"1.0.0"}}')
  importers['packages/happy-cli']['dependencies'] = {'runtime': {'specifier': '1.0.0', 'version': '1.0.0'}}
  lock = {'lockfileVersion': '9.0', 'importers': importers, 'snapshots': {'runtime@1.0.0': {}}}
  (release / 'pnpm-lock.yaml').write_text(json.dumps(lock))
  hashes = {str(p.relative_to(release)): m.sha(p) for p in release.rglob('*') if p.is_file()}
  (release / 'node_modules/runtime').mkdir(parents=True)
  (release / 'node_modules/runtime/package.json').write_text('{"name":"runtime","version":"1.0.0"}')
  dropin = switch.root / 'candidate-release.conf'
  dropin.write_text(f'[Service]\nExecStart=\nExecStart=/node {release / worker} --config {m.CONFIG}\n')
  switch.plan.update(release=str(release), newEntry=str(release / worker), fileHashes=hashes,
                     dropinSHA256=m.sha(dropin), configChange='none')
  self.config_files(switch, {}, {})
  return switch

 def config_files(self, switch, before, after):
  import json
  for filename, data, key in [('before-worker.json', before, 'oldConfigSHA256'),
                              ('candidate-worker.json', after, 'candidateConfigSHA256')]:
   path = switch.root / filename
   path.write_text(json.dumps(data))
   switch.plan[key] = m.sha(path)

 def test_candidate_allows_only_the_explicit_directory_policy_and_keeps_projects_credentials_unchanged(self):
  with tempfile.TemporaryDirectory() as root, patch.object(m, 'ALLOWED_RELEASE_ROOT', pathlib.Path(root)):
   s = self.candidate(root)
   before={'registration':{'projects':[{'id':'existing','directory':'/fixture/existing'}]},'secrets':{'fixture':'reference-only'}}
   after={**before,'registration':{**before['registration'],'directorySelection':{'roots':['/home/dev/code']}}}
   self.config_files(s, before, after)
   s.plan.update(configChange='directory-selection', authorizedDirectoryRoots=['/home/dev/code'], expectedDirectorySelection=None)
   s.candidate_files()
   s.plan['authorizedDirectoryRoots']=['/']
   with self.assertRaisesRegex(RuntimeError,'UNAPPROVED_DIRECTORY_POLICY'):s.candidate_files()
   s.plan['authorizedDirectoryRoots']=['/home/dev/code']
   after['secrets']={'fixture':'different-reference'}
   self.config_files(s, before, after)
   with self.assertRaisesRegex(RuntimeError,'UNEXPECTED_WORKER_CONFIG_DELTA'):s.candidate_files()
   before['registration']['directorySelection']={'roots':['/fixture']}
   s.plan['expectedDirectorySelection']=before['registration']['directorySelection']
   self.config_files(s, before, after)
   with self.assertRaisesRegex(RuntimeError,'UNAPPROVED_DIRECTORY_POLICY'):s.candidate_files()

 def assert_blocked_before_stop(self, switch, reason):
  with patch.object(switch, 'record'), patch.object(switch, 'stop') as stop, patch.object(m, 'atomic') as write, \
       patch.object(switch, 'verify_base', side_effect=AssertionError('invalid candidate reached live checks')):
   with self.assertRaisesRegex(RuntimeError, reason):
    switch.run()
   stop.assert_not_called()
   write.assert_not_called()
   self.assertFalse(switch.stop_attempted)

 def test_standalone_plan_binds_both_worker_files_and_the_dropin_before_stop(self):
  with tempfile.TemporaryDirectory() as root, patch.object(m, 'ALLOWED_RELEASE_ROOT', pathlib.Path(root)):
   s = self.candidate(root)
   s.candidate_files()
   with patch.dict(s.plan, newEntry='/other/worker'):
    self.assert_blocked_before_stop(s, 'CANDIDATE_ENTRY_MISMATCH')
   for entry in ['packages/happy-cli/bin/happy-control-worker.mjs', 'packages/happy-cli/dist/daemon/automationMain.mjs']:
    with self.subTest(entry=entry), patch.dict(s.plan['fileHashes']):
     del s.plan['fileHashes'][entry]
     self.assert_blocked_before_stop(s, 'CANDIDATE_ENTRY_MISMATCH')
   dropin = s.root / 'candidate-release.conf'
   good = dropin.read_text()
   dropin.write_text(good + '# changed\n')
   self.assert_blocked_before_stop(s, 'DROPIN_CANDIDATE_CHANGED')
   for invalid in [good.replace(s.plan['newEntry'], '/other/worker'), good + 'ExecStart=/other/worker\n']:
    dropin.write_text(invalid)
    s.plan['dropinSHA256'] = m.sha(dropin)
    self.assert_blocked_before_stop(s, 'CANDIDATE_ENTRY_MISMATCH')

 def test_standalone_plan_rechecks_the_installed_dependency_before_stop(self):
  with tempfile.TemporaryDirectory() as root, patch.object(m, 'ALLOWED_RELEASE_ROOT', pathlib.Path(root)):
   s = self.candidate(root)
   s.candidate_files()
   release = pathlib.Path(s.plan['release'])
   package = release / 'node_modules/runtime/package.json'
   package.write_text('{"name":"runtime","version":"2.0.0"}')
   self.assert_blocked_before_stop(s, 'RELEASE_DEPENDENCY_MISMATCH')
   package.unlink()
   self.assert_blocked_before_stop(s, 'RELEASE_DEPENDENCY_MISSING')
   (release / 'packages/happy-cli/node_modules').symlink_to(root)
   self.assert_blocked_before_stop(s, 'RELEASE_EXTERNAL_LINK')

 def test_next_dropin_name_sorts_after_long_z_prefix_without_growing_and_bounds_length(self):
  legacy=['/etc/systemd/system/happy-automation-worker.service.d/'+('z'*129)+'-twofix-099265003ce3.conf']
  first=m.next_dropin_name(legacy,'stage-a-0b928a698')
  self.assertTrue(first.startswith('~000001-stage-a-0b928a698'))
  self.assertLessEqual(len(first.encode('utf-8')),m.MAX_DROPIN_NAME_BYTES)
  self.assertGreater(first,pathlib.Path(legacy[0]).name)
  second=m.next_dropin_name(legacy+[first],'stage-b-099265003ce3')
  self.assertTrue(second.startswith('~000002-stage-b-099265003ce3'))
  self.assertGreater(second,first)
  self.assertLessEqual(len(second.encode('utf-8')),61)
  same_len=m.next_dropin_name(legacy+[first,second],'stage-c-099265003ce3')
  self.assertEqual(len(same_len),len(second))
  with self.assertRaisesRegex(RuntimeError,'DROPIN_NAME_TOO_LONG'):
   m.verify_dropin_precedence('~000003-'+('a'*180)+'.conf',legacy+[first,second])
  with self.assertRaisesRegex(RuntimeError,'INVALID_DROPIN_NAME'):
   m.verify_dropin_precedence('../bad.txt',[])
  with self.assertRaisesRegex(RuntimeError,'DROPIN_ORDER_CONFLICT'):
   m.verify_dropin_precedence('90-release.conf',legacy)
 def test_verify_release_directory_rejects_state_paths_symlinks_and_traversal(self):
  with tempfile.TemporaryDirectory() as root:
   base=pathlib.Path(root)/'releases';base.mkdir()
   valid=base/'pkg-a';valid.mkdir()
   outside=pathlib.Path(root)/'state';outside.mkdir()
   link=base/'linked';link.symlink_to(outside)
   self.assertEqual(m.verify_release_directory(valid,allowed_root=base),valid)
   for bad in [base,outside,outside/'pkg',link,base/'..'/'state'/'pkg','relative/pkg']:
    with self.assertRaisesRegex(RuntimeError,'UNSAFE_RELEASE'):
     m.verify_release_directory(bad,allowed_root=base)
 def test_config_change_none_keeps_live_worker_config_untouched_on_run_and_recover(self):
  import json
  with tempfile.TemporaryDirectory() as root:
   s=self.fixture(root);s.plan['configChange']='none'
   for name in ['before-worker.json','candidate-worker.json']: (pathlib.Path(root)/name).write_text(json.dumps({'registration':{'projects':[]}}))
   s.stop_attempted=True
   with patch.object(s,'record'),patch.object(s,'stop'),patch.object(s,'config_metadata'),patch.object(s,'effective_entry'),patch.object(s,'capture_started'),patch.object(m,'sha',return_value='old'),patch.object(m,'atomic') as atomic,patch.object(m,'command'),patch.object(s,'ready'),patch.object(s,'changed_sessions',return_value=[]):
    s.recover();atomic.assert_not_called()

if __name__=='__main__':unittest.main()
