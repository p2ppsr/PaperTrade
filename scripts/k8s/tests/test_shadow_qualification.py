"""Offline split-promotion regressions; no Kubernetes or financial operations."""
import copy
import importlib.util
import json
import pathlib
import tempfile
import unittest
import subprocess
import http.server
import threading
import shutil
from unittest.mock import Mock, patch

spec = importlib.util.spec_from_file_location('split_promote', pathlib.Path(__file__).parents[1] / 'promote-guarded.py')
m = importlib.util.module_from_spec(spec)
spec.loader.exec_module(m)
IMAGE = 'registry/papertrade@sha256:' + 'a' * 64
SOURCE = 'b' * 40
LABELS = {'app.kubernetes.io/name': 'papertrade', 'app.kubernetes.io/component': 'api'}


class ShadowQualification(unittest.TestCase):
    def setUp(self):
        m.FAILURE.clear()
        m.STOP.clear()
        self.temp = tempfile.TemporaryDirectory()
        self.receipt = pathlib.Path(self.temp.name) / 'prepared.json'
        self.objects, self.trace = {}, []
        self.manifest = [
            {'apiVersion': 'apps/v1', 'kind': 'Deployment', 'metadata': {'name': 'papertrade'},
             'spec': {'replicas': 2, 'selector': {'matchLabels': copy.deepcopy(LABELS)},
                      'template': {'metadata': {'labels': copy.deepcopy(LABELS)}, 'spec': {
                          'containers': [{'name': 'app', 'image': IMAGE, 'envFrom': [
                              {'configMapRef': {'name': 'config'}}, {'secretRef': {'name': 'credential'}}]}],
                          'affinity': {'podAntiAffinity': {'requiredDuringSchedulingIgnoredDuringExecution': [
                              {'labelSelector': {'matchLabels': copy.deepcopy(LABELS)},
                               'topologyKey': 'kubernetes.io/hostname'}]}}}}}},
            {'apiVersion': 'v1', 'kind': 'Service', 'metadata': {'name': 'papertrade'},
             'spec': {'selector': copy.deepcopy(LABELS)}},
            {'apiVersion': 'v1', 'kind': 'ConfigMap', 'metadata': {'name': 'config'},
             'data': {'BSV_NETWORK': 'mainnet'}},
            {'apiVersion': 'policy/v1', 'kind': 'PodDisruptionBudget', 'metadata': {'name': 'papertrade'},
             'spec': {'minAvailable': 1, 'selector': {'matchLabels': copy.deepcopy(LABELS)}}},
        ]
        for resource in self.manifest:
            self.put(resource)
        self.put({'apiVersion': 'v1', 'kind': 'Secret', 'metadata': {'name': 'credential'},
                  'type': 'Opaque', 'data': {'password': 'PRIVATE_SENTINEL_DO_NOT_WRITE'}})
        self.put({'apiVersion': 'networking.k8s.io/v1', 'kind': 'NetworkPolicy',
                  'metadata': {'name': 'boundary'}, 'spec': {'podSelector': {'matchLabels': copy.deepcopy(LABELS)},
                                                         'policyTypes': ['Egress'], 'egress': []}})
        self.fail_smoke = self.ambiguous = False
        self.pool_calls = 0
        self.on_pool = self.on_stop = None
        self.transform_pods = None

    def tearDown(self):
        self.temp.cleanup()

    def put(self, resource):
        resource = copy.deepcopy(resource)
        kind = {'PodDisruptionBudget': 'pdb'}.get(resource['kind'], resource['kind'].lower())
        name = resource['metadata']['name']
        old = self.objects.get((kind, name))
        resource['metadata'].update(uid=old['metadata']['uid'] if old else kind+'-'+name,
                                    namespace=m.NS, generation=1, resourceVersion='100')
        if kind == 'pdb':
            resource['status'] = {'disruptionsAllowed': 1}
        self.objects[kind, name] = resource

    def pool(self, name, component, image):
        if name == m.CANDIDATE:
            self.pool_calls += 1
            if self.on_pool:
                self.on_pool(self.pool_calls)
        resource = self.objects['deployment', name]
        pods = [{'metadata': {'name': name+'-'+str(i), 'uid': name+'-uid-'+str(i),
                              'ownerReferences': [{'uid': 'rs-'+name, 'kind': 'ReplicaSet', 'controller': True}]},
                 'spec': {**copy.deepcopy(resource['spec']['template']['spec']), 'nodeName': 'node-'+str(i)},
                 'status': {'phase': 'Running', 'containerStatuses': [
                     {'ready': True, 'restartCount': 0, 'imageID': image}],
                            'conditions': [{'type': 'Ready', 'status': 'True'}]}}
                for i in range(2)]
        if self.transform_pods and name == m.CANDIDATE:
            self.transform_pods(pods)
        return pods

    def read(self, kind, name=None, selector=None):
        plural = {'deployments': 'deployment', 'services': 'service', 'networkpolicies': 'networkpolicy'}
        if kind in plural or kind == 'pdb' and not name:
            return {'items': [copy.deepcopy(r) for (k, _), r in self.objects.items() if k == plural.get(kind, kind)]}
        if kind == 'pods':
            return {'items': self.pool('papertrade', 'api', IMAGE)}
        return copy.deepcopy(self.objects[kind, name])

    def command(self, *args, value=None):
        self.trace.append((args, value))
        if '--dry-run=client' in args:
            return json.dumps({'kind': 'List', 'items': self.manifest})
        if args[0] in {'apply', 'create'}:
            resource = json.loads(value)
            key = ({'PodDisruptionBudget': 'pdb'}.get(resource['kind'], resource['kind'].lower()), resource['metadata']['name'])
            if args[0] == 'create' and key in self.objects:
                raise RuntimeError('AlreadyExists')
            self.put(resource)
            if args[0] == 'create':
                return json.dumps(self.objects[key])
        if args[0] == 'patch':
            if self.ambiguous:
                raise RuntimeError('connection lost after patch')
            operations = json.loads(args[-1])
            self.assertEqual(args[3], '--type=json')
            self.assertEqual([op['path'] for op in operations[:3]], ['/metadata/uid', '/metadata/resourceVersion', '/spec'])
            self.objects['service', 'papertrade']['spec']['selector'] = operations[-1]['value']
        if args[0] == 'delete' and args[1] != 'pod':
            if args[1] == '--raw':
                name = args[2].split('/')[-1]
                key = next(key for key, obj in self.objects.items()
                           if key[1] == name and obj['metadata']['uid'] == json.loads(value)['preconditions']['uid'])
                self.objects.pop(key)
            else:
                self.objects.pop((args[1], args[2]), None)
        return ''

    def run_mode(self, mode, **kwargs):
        probe = Mock(returncode=0)
        probe.communicate.return_value = ('', '')
        watcher = Mock()
        watcher.is_alive.return_value = False
        watcher.join.side_effect = lambda **kwargs: self.on_stop() if self.on_stop else None
        def smoke(pods):
            if self.fail_smoke:
                raise RuntimeError('smoke failed')
        with patch.object(m, 'read', self.read), patch.object(m, 'command', self.command), \
             patch.object(m, 'ready_pool', self.pool), patch.object(m, 'endpoints'), \
             patch.object(m, 'smoke', smoke), patch.object(m, 'drain_withdrawn_pool'), \
             patch.object(m, 'record'), patch.object(m, 'pause'), \
             patch.object(m.threading, 'Thread', return_value=watcher), \
             patch.object(m.subprocess, 'Popen', return_value=probe):
            return m.main('frozen.yaml', IMAGE, source_sha=SOURCE, **{mode: str(self.receipt)}, **kwargs)

    def mutations(self):
        return [args for args, _ in self.trace if '--dry-run=client' not in args
                and args[0] in {'apply', 'create', 'patch', 'delete'}]

    def prepare(self):
        self.run_mode('prepare_shadow_only')
        self.trace.clear()
        self.pool_calls = 0

    def test_prepare_only_never_changes_canonical_or_credentials(self):
        before = copy.deepcopy(self.objects)
        self.run_mode('prepare_shadow_only')
        for key, value in before.items():
            self.assertEqual(self.objects[key], value)
        self.assertTrue(self.receipt.exists())
        self.assertEqual(self.receipt.stat().st_mode & 0o777, 0o600)
        self.assertNotIn('PRIVATE_SENTINEL', self.receipt.read_text())
        self.assertFalse(any(args[0] in {'apply', 'patch'} for args in self.mutations()))
        self.assertTrue(all(args[1] == 'pod' or args[0] == 'create' for args in self.mutations()))
        self.assertIn(('deployment', m.CANDIDATE), self.objects)

    def test_prepare_failure_retains_shadow_and_no_receipt(self):
        self.fail_smoke = True
        with self.assertRaisesRegex(RuntimeError, 'smoke failed'):
            self.run_mode('prepare_shadow_only')
        self.assertFalse(self.receipt.exists())
        self.assertIn(('deployment', m.CANDIDATE), self.objects)
        self.assertFalse(any(args[0] in {'apply', 'patch', 'delete'} for args in self.mutations()))

    def test_unknown_shadow_objects_never_adopted(self):
        for kind in ['Service', 'PodDisruptionBudget', 'Deployment', 'NetworkPolicy']:
            with self.subTest(kind=kind):
                name = m.CANDIDATE+('-foreign' if kind == 'NetworkPolicy' else '')
                self.put({'kind': kind, 'metadata': {'name': name}, 'spec': {}})
                with self.assertRaisesRegex(RuntimeError, 'prior candidate|Unknown shadow'):
                    self.run_mode('prepare_shadow_only')
                self.assertFalse(self.mutations())
                self.objects.pop(({'PodDisruptionBudget': 'pdb'}.get(kind, kind.lower()), name))

    def test_receipt_existing_symlink_or_public_rejected_before_commands(self):
        self.receipt.write_text('{}')
        with self.assertRaisesRegex(RuntimeError, 'already exists'):
            self.run_mode('prepare_shadow_only')
        self.assertFalse(self.trace)
        self.receipt.chmod(0o644)
        with self.assertRaisesRegex(RuntimeError, 'owner-only'):
            self.run_mode('resume_exact')
        self.assertFalse(self.trace)
        link = self.receipt.with_name('link')
        link.symlink_to(self.receipt)
        with self.assertRaisesRegex(RuntimeError, 'owner-only'):
            m.private_receipt(link)

    def test_changed_or_unsupported_shared_manifest_rejected(self):
        for resource in [
            {'kind': 'Secret', 'metadata': {'name': 'credential'}, 'data': {}},
            {'kind': 'Ingress', 'metadata': {'name': 'new'}, 'spec': {}},
            {'kind': 'ConfigMap', 'metadata': {'name': 'config'}, 'data': {'BSV_NETWORK': 'teratestnet'}}]:
            with self.subTest(kind=resource['kind']):
                original = copy.deepcopy(self.manifest)
                self.manifest = [r for r in original if r['metadata']['name'] != resource['metadata']['name']] + [resource]
                with self.assertRaises(RuntimeError):
                    self.run_mode('prepare_shadow_only')
                self.assertFalse(self.mutations())
                self.manifest = original

    def test_resume_exact_reuses_candidate_and_tests_service_before_cutover(self):
        self.prepare()
        self.run_mode('resume_exact')
        self.assertTrue(any(args[0] == 'patch' for args in self.mutations()))
        self.assertFalse(any(args[0] == 'create' or args[:2] == ('delete', 'pod') for args in self.mutations()))
        applies = [json.loads(value) for args, value in self.trace if args[0] == 'apply']
        self.assertEqual([r['kind'] for r in applies], ['Deployment', 'Service'])
        self.assertNotIn(('deployment', m.CANDIDATE), self.objects)

    def test_resume_drift_never_mutates_or_deletes(self):
        self.prepare()
        baseline = copy.deepcopy(self.objects)
        changes = [lambda: self.objects['deployment', m.CANDIDATE]['metadata'].update(uid='foreign'),
                   lambda: self.objects['deployment', 'papertrade']['spec'].update(replicas=3),
                   lambda: self.objects['secret', 'credential']['data'].update(password='changed'),
                   lambda: self.objects['pdb', m.CANDIDATE]['spec'].update(minAvailable=0),
                   lambda: self.objects['secret', 'credential']['metadata'].update(deletionTimestamp='now'),
                   lambda: self.put({'kind': 'NetworkPolicy', 'metadata': {'name': 'added'}, 'spec': {}})]
        for change in changes:
            self.objects = copy.deepcopy(baseline)
            change()
            with self.assertRaisesRegex(RuntimeError, 'drift|being deleted'):
                self.run_mode('resume_exact')
            self.assertFalse(self.mutations())

    def test_resume_identity_changes_refused_before_mutation(self):
        self.prepare()
        original = self.receipt.read_text()
        for field in ['image', 'applicationSource', 'manifestSha256', 'promoterSha256']:
            receipt = json.loads(original)
            receipt[field] = 'foreign'
            self.receipt.write_text(json.dumps(receipt))
            with self.assertRaisesRegex(RuntimeError, 'identity changed'):
                self.run_mode('resume_exact')
            self.assertFalse(self.mutations())

    def test_resume_replaced_or_restarted_pod_refused(self):
        self.prepare()
        data = json.loads(self.receipt.read_text())
        for mutation in [lambda row: row.update(uid='replacement'),
                         lambda row: row.update(images=['other'])]:
            changed = copy.deepcopy(data)
            mutation(next(iter(changed['pods'].values())))
            self.receipt.write_text(json.dumps(changed))
            with self.assertRaisesRegex(RuntimeError, 'Pod identity changed'):
                self.run_mode('resume_exact')
            self.assertFalse(self.mutations())

    def test_actual_replaced_or_restarted_pod_refused_without_receipt_edits(self):
        self.prepare()
        original_receipt = self.receipt.read_text()
        for mutate in [lambda pods: pods[0]['metadata'].update(uid='replacement'),
                       lambda pods: pods[0]['status']['containerStatuses'][0].update(restartCount=1)]:
            self.transform_pods = mutate
            with self.assertRaisesRegex(RuntimeError, 'Pod identity changed|zero-restart'):
                self.run_mode('resume_exact')
            self.assertEqual(self.receipt.read_text(), original_receipt)
            self.assertFalse(self.mutations())

    def test_controller_revision_annotation_arrival_does_not_invalidate_prepare(self):
        def annotate(call):
            self.objects['deployment', m.CANDIDATE]['metadata'].setdefault('annotations', {})['deployment.kubernetes.io/revision'] = '1'
        self.on_pool = annotate
        self.run_mode('prepare_shadow_only')
        self.assertTrue(self.receipt.exists())

    def test_user_annotation_drift_during_prepare_is_rejected(self):
        def annotate(call):
            self.objects['deployment', m.CANDIDATE]['metadata'].setdefault('annotations', {})['user-edit'] = 'changed'
        self.on_pool = annotate
        with self.assertRaisesRegex(RuntimeError, 'Shadow resource drift'):
            self.run_mode('prepare_shadow_only')
        self.assertFalse(self.receipt.exists())

    def test_resume_drift_during_last_readiness_wait_is_rejected(self):
        self.prepare()
        def change(call):
            if call == 2:
                self.objects['secret', 'credential']['data']['password'] = 'rotated-during-wait'
        self.on_pool = change
        with self.assertRaisesRegex(RuntimeError, 'drift'):
            self.run_mode('resume_exact')
        self.assertFalse(self.mutations())

    def test_prepare_drift_during_observer_join_has_no_receipt(self):
        self.on_stop = lambda: self.objects['secret', 'credential']['data'].update(password='rotated-at-join')
        with self.assertRaisesRegex(RuntimeError, 'Canonical drift'):
            self.run_mode('prepare_shadow_only')
        self.assertFalse(self.receipt.exists())
        self.assertFalse(any(args[0] in {'apply', 'patch'} for args in self.mutations()))

    def test_ambiguous_resume_cutover_preserves_candidate(self):
        self.prepare()
        self.ambiguous = True
        with self.assertRaisesRegex(RuntimeError, 'connection lost'):
            self.run_mode('resume_exact')
        self.assertIn(('deployment', m.CANDIDATE), self.objects)
        self.assertFalse(any(args[0] == 'delete' for args in self.mutations()))

    def test_resource_hash_ignores_status_but_detects_full_spec_and_secret(self):
        obj = self.objects['secret', 'credential']
        baseline = m.resource_binding(obj)
        obj.update(status={'irrelevant': True})
        obj['metadata'].update(resourceVersion='new', managedFields=[{}])
        self.assertEqual(m.resource_binding(obj), baseline)
        obj['data']['new'] = 'secret'
        self.assertNotEqual(m.resource_binding(obj), baseline)

    def test_controller_revision_only_annotation_normalizes_to_absence(self):
        obj = self.objects['deployment', 'papertrade']
        before = m.resource_binding(obj)
        obj['metadata']['annotations'] = {'deployment.kubernetes.io/revision': '1'}
        self.assertEqual(m.resource_binding(obj), before)
        obj['metadata']['annotations']['operator'] = 'change'
        self.assertNotEqual(m.resource_binding(obj), before)

    def test_foreign_shadow_before_cleanup_is_preserved(self):
        self.prepare()
        expected = json.loads(self.receipt.read_text())['bindings']
        self.objects['deployment', m.CANDIDATE]['metadata']['uid'] = 'foreign'
        with patch.object(m, 'read', self.read):
            with self.assertRaisesRegex(RuntimeError, 'ownership changed'):
                m.require_shadow_bindings(expected)
        self.assertFalse(self.mutations())

    def test_cleanup_sends_exact_uid_precondition(self):
        obj = self.objects['service', 'papertrade']
        with patch.object(m, 'read', return_value=obj), patch.object(m, 'command') as command:
            m.delete_prepared('service', 'papertrade', m.resource_binding(obj))
        args, kwargs = command.call_args_list[0]
        self.assertEqual(args, ('delete', '--raw', '/api/v1/namespaces/papertrade-prod/services/papertrade', '-f', '-'))
        self.assertEqual(json.loads(kwargs['value'])['preconditions'], {'uid': obj['metadata']['uid']})

    @unittest.skipUnless(shutil.which('kubectl'), 'native kubectl not installed')
    def test_native_kubectl_raw_delete_preserves_uid_precondition_body(self):
        seen = []
        class LocalAPI(http.server.BaseHTTPRequestHandler):
            def do_DELETE(self):
                if self.headers.get('Transfer-Encoding') == 'chunked':
                    data = b''
                    while True:
                        length = int(self.rfile.readline().strip(), 16)
                        if not length:
                            self.rfile.readline()
                            break
                        data += self.rfile.read(length)
                        self.rfile.read(2)
                else:
                    data = self.rfile.read(int(self.headers.get('Content-Length', 0)))
                seen.append((self.path, json.loads(data)))
                self.send_response(200)
                self.send_header('Content-Type', 'application/json')
                self.end_headers()
                self.wfile.write(b'{"apiVersion":"v1","kind":"Status","status":"Success"}')
            def log_message(self, *args):
                pass
        server = http.server.HTTPServer(('127.0.0.1', 0), LocalAPI)
        worker = threading.Thread(target=server.handle_request, daemon=True)
        worker.start()
        options = {'apiVersion': 'v1', 'kind': 'DeleteOptions', 'preconditions': {'uid': 'known-uid'},
                   'propagationPolicy': 'Background'}
        try:
            result = subprocess.run(['kubectl', '--kubeconfig=/dev/null',
                                     '--server=http://127.0.0.1:'+str(server.server_port),
                                     'delete', '--raw', '/api/v1/namespaces/example/services/isolated', '-f', '-'],
                                    input=json.dumps(options), capture_output=True, text=True, timeout=10)
            self.assertEqual(result.returncode, 0, result.stderr)
            self.assertEqual(seen, [('/api/v1/namespaces/example/services/isolated', options)])
        finally:
            server.server_close()
            worker.join(timeout=2)

    def test_mainnet_runtime_checks_execute_offline_for_both_networks(self):
        scripts = []
        with patch.object(m, 'command', side_effect=lambda *args: scripts.append(args[-1])), patch.object(m, 'record'):
            m.mainnet_health([{'metadata': {'name': 'candidate'}}])
        script = scripts[0]
        for network, chain, origin, expected in [
            ('mainnet', 'main', m.PUBLIC, 0), ('teratestnet', 'ttn', m.PUBLIC, 1),
            ('mainnet', 'ttn', m.PUBLIC, 1), ('mainnet', 'main', 'https://wrong.invalid', 1)]:
            prefix = "process.env.BSV_NETWORK="+json.dumps(network)+";process.env.HOSTING_DOMAIN="+json.dumps(m.PUBLIC)+";globalThis.fetch=async()=>({status:200,json:async()=>({ok:true,walletChain:"+json.dumps(chain)+",readerOrigin:"+json.dumps(origin)+"})});"
            result = subprocess.run(['node', '--input-type=module', '-e', prefix+script],
                                    capture_output=True, text=True, timeout=10)
            self.assertEqual(result.returncode == 0, expected == 0)

    def test_all_native_credential_reference_forms_are_bound(self):
        pod = {'spec': {'template': {'spec': {
            'initContainers': [{'env': [{'valueFrom': {'secretKeyRef': {'name': 'init', 'key': 'a'}}}]}],
            'imagePullSecrets': [{'name': 'pull'}],
            'volumes': [{'secret': {'secretName': 'volume'}}, {'configMap': {'name': 'ca'}},
                        {'projected': {'sources': [{'secret': {'name': 'projected'}},
                                                  {'configMap': {'name': 'projected-ca'}}]}}]}}}}
        self.assertEqual(set(m.credential_refs([pod])), {
            ('secret', 'init'), ('secret', 'pull'), ('secret', 'volume'), ('secret', 'projected'),
            ('configmap', 'ca'), ('configmap', 'projected-ca')})


if __name__ == '__main__':
    unittest.main()
