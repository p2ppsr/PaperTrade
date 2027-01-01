#!/usr/bin/env python3
"""Promote through a two-node shadow pool, including legacy Pods without a drain hook."""
import argparse
import copy
import datetime as dt
import hashlib
import json
import os
import pathlib
import re
import stat
import subprocess
import threading
import time
import urllib.request

NS = 'papertrade-prod'
CANDIDATE = 'papertrade-release-candidate'
COMPONENT = 'release-candidate'
KUBECTL = os.environ.get('KUBECTL', 'kubectl')
FAILURE = threading.Event()
STOP = threading.Event()
PUBLIC = 'https://papertrade.metanet.app'
BOOK = '5d0c3c44-0b3f-4b1a-94b4-000000000001'


def record(event, **data):
    row = {'at': dt.datetime.now(dt.timezone.utc).isoformat(), 'event': event, **data}
    with open('rollout-evidence.jsonl', 'a') as handle:
        handle.write(json.dumps(row) + '\n')
    print(json.dumps(row), flush=True)


def command(*args, value=None):
    result = subprocess.run([KUBECTL, '-n', NS, *args], input=value,
                            capture_output=True, text=True, timeout=90)
    if result.returncode:
        # Never echo manifest input or Secret objects into CI logs.
        raise RuntimeError(f'kubectl {args[0]} failed: {result.stderr[:1200]}')
    return result.stdout


def read(kind, name=None, selector=None):
    args = ['get', kind]
    if name:
        args.append(name)
    if selector:
        args += ['-l', selector]
    return json.loads(command(*args, '-o', 'json'))


def apply(resource):
    guard()
    command('apply', '-f', '-', value=json.dumps(resource))


def guard():
    if FAILURE.is_set():
        raise RuntimeError('Public probe failure latched; rollout frozen. Preserve serving pool for recovery.')


def pause(seconds):
    if FAILURE.wait(seconds):
        guard()


def live_pods(pods):
    """Terminal retained Pods are history, not members of the serving pool."""
    return [pod for pod in pods if not pod['metadata'].get('deletionTimestamp')
            and pod.get('status', {}).get('phase') not in {'Succeeded', 'Failed'}]


def public_watch():
    while not STOP.is_set():
        for route in ['/', '/healthz', '/api/publications', f'/api/publications/{BOOK}/pages/1']:
            started = time.monotonic()
            try:
                with urllib.request.urlopen(PUBLIC + route, timeout=12) as response:
                    data = response.read()
                    if response.status != 200:
                        raise RuntimeError(f'HTTP {response.status}')
                    if route.endswith('/pages/1') and not data.startswith(bytes.fromhex('89504e470d0a1a0a')):
                        raise RuntimeError('Free page did not return PNG')
                record('public-probe', route=route, seconds=round(time.monotonic()-started, 4), ok=True)
            except Exception as exc:
                record('ABORT', route=route, seconds=round(time.monotonic()-started, 4), error=str(exc))
                FAILURE.set()
                return
        STOP.wait(2)


def ready_pool(name, component, image, timeout=900):
    deadline = time.monotonic() + timeout
    selector = f'app.kubernetes.io/name=papertrade,app.kubernetes.io/component={component}'
    while time.monotonic() < deadline:
        guard()
        deployment = read('deployment', name)
        status = deployment.get('status', {})
        pods = live_pods(read('pods', selector=selector)['items'])
        nodes = {p['spec'].get('nodeName') for p in pods}
        good = (status.get('observedGeneration') == deployment['metadata']['generation']
                and all(status.get(key) == 2 for key in ['updatedReplicas', 'readyReplicas', 'availableReplicas'])
                and len(pods) == 2 and len(nodes) == 2 and None not in nodes)
        for pod in pods:
            good = good and all(c['image'] == image for c in pod['spec']['containers'])
            good = good and any(c.get('type') == 'Ready' and c.get('status') == 'True'
                                for c in pod.get('status', {}).get('conditions', []))
            good = good and all(image.split('@')[-1] in c.get('imageID', '')
                                for c in pod.get('status', {}).get('containerStatuses', []))
        if good:
            record('pool-ready', deployment=name, generation=deployment['metadata']['generation'],
                   image=image, nodes=sorted(nodes), pods=[p['metadata']['name'] for p in pods])
            return pods
        pause(3)
    raise RuntimeError(f'{name} did not reconcile two exact-image Ready replicas')


def endpoints(service, expected_pods=None, timeout=60):
    deadline = time.monotonic() + timeout
    while time.monotonic() < deadline:
        guard()
        rows = [e for item in read('endpointslices', selector=f'kubernetes.io/service-name={service}')['items']
                for e in item.get('endpoints', []) if e.get('conditions', {}).get('ready') is True]
        if (len(rows) == 2 and len({e.get('nodeName') for e in rows}) == 2
                and (expected_pods is None or {e.get('targetRef', {}).get('name') for e in rows} == expected_pods)):
            record('endpoints-ready', service=service, nodes=sorted(e['nodeName'] for e in rows))
            return
        pause(2)
    raise RuntimeError(f'{service} lacks two Ready endpoints on distinct nodes')


SMOKE = r"""
const base=process.argv[1]||'http://127.0.0.1:8080';
const peer=process.argv[2];
async function get(path) { const r=await fetch(base+path,{signal:AbortSignal.timeout(10000)}); if(r.status!==200)throw Error(path+': '+r.status);return r; }
const health=await (await get('/healthz')).json();if(!health.ok)throw Error('health not OK');
await get('/'); const status=await (await get('/api/status')).json();if(status.status!=='success')throw Error('status not success');
const catalog=await (await get('/api/publications')).json();const id=catalog.publications[0]?.id;if(!id)throw Error('empty catalog');
const page=await get(`/api/publications/${id}/pages/1`);const bytes=Buffer.from(await page.arrayBuffer());
if(page.headers.get('x-papertrade-page-access')!=='free'||bytes.subarray(0,8).toString('hex')!=='89504e470d0a1a0a')throw Error('free PNG failed');
const view=await (await get(`/api/publications/${id}/pages/1?format=json`)).json();
if(view.status!=='success'||view.pageAccessMode!=='free'||!view.imageUrl?.startsWith(`/api/publications/${id}/pages/1/rendered?`))throw Error('free JSON view failed');
const rendered=Buffer.from(await (await get(view.imageUrl)).arrayBuffer());if(rendered.subarray(0,8).toString('hex')!=='89504e470d0a1a0a')throw Error('rendered PNG failed');
const paid=await fetch(base+`/api/publications/${id}/pages/2`,{signal:AbortSignal.timeout(10000)});
if(paid.status!==401)throw Error('anonymous paid page did not reject');
const {AuthFetch,PrivateKey,ProtoWallet}=await import('@bsv/sdk');
const wallet=new ProtoWallet(PrivateKey.fromRandom());let challenge=false,spendBlocked=false;
wallet.abortAction=async()=>{throw Error('The smoke test never reserves a payment');};
wallet.createAction=async args=>{
  if(args.outputs?.length!==1||args.outputs[0].satoshis!==status.pricePerPageSats)throw Error('Unexpected payment amount');
  spendBlocked=true;throw Error('TEST_PAYMENT_DISABLED');
};
let sequence=0;const destinations=new Set();
const observe=async (url,init)=>{
  const parsed=new URL(String(url));
  const destination=peer&&sequence++%2===1?peer:base;
  destinations.add(destination);
  const response=await fetch(destination+parsed.pathname+parsed.search,{...init,signal:AbortSignal.timeout(10000)});
  if(String(url).includes('/pages/2')){
    if(response.status!==402||Number(response.headers.get('x-bsv-payment-satoshis-required'))!==status.pricePerPageSats||!response.headers.get('x-bsv-auth-signature'))throw Error('Authenticated payment challenge failed');
    challenge=true;
  }
  return response;
};
const auth=new AuthFetch(wallet,undefined,undefined,undefined,{},observe);
try{await auth.fetch(base+`/api/publications/${id}/pages/2?format=json`);throw Error('Expected blocked synthetic payment');}
catch(error){if(error.message!=='TEST_PAYMENT_DISABLED')throw error;}
if(!challenge||!spendBlocked)throw Error('Authenticated payment probe incomplete');
if(peer&&destinations.size!==2)throw Error('Cross-replica authentication was not exercised');
console.log(JSON.stringify({health:true,catalog:true,freePNG:true,freeJSON:true,renderedPNG:true,paidAccessDenied:true,authenticatedPaymentChallenge:true,spendingDisabled:true,crossReplica:destinations.size===2}));
"""


def smoke(pods):
    if len(pods) != 2:
        raise RuntimeError('Smoke acceptance requires two replicas')
    for index, pod in enumerate(pods):
        guard()
        peer = pods[1-index]
        address = peer['status']['podIP']
        if ':' in address:
            address = '['+address+']'
        command('exec', pod['metadata']['name'], '--', 'node', '--input-type=module', '-e', SMOKE,
                'http://127.0.0.1:8080', 'http://'+address+':8080')
        record('pod-smoke-passed', pod=pod['metadata']['name'],
               peer=peer['metadata']['name'], crossReplica=True, spendingDisabled=True)


def mainnet_health(pods):
    """The reusable image must run with the production identity, not the TTN fixture."""
    script = """import a from 'node:assert/strict';a.equal(process.env.BSV_NETWORK,'mainnet');
a.equal(process.env.HOSTING_DOMAIN,'https://papertrade.metanet.app');
const r=await fetch('http://127.0.0.1:8080/healthz',{signal:AbortSignal.timeout(5000)});
a.equal(r.status,200);const h=await r.json();a.equal(h.ok,true);a.equal(h.walletChain,'main');
a.equal(h.readerOrigin,'https://papertrade.metanet.app');console.log('Mainnet runtime identity verified');"""
    for pod in pods:
        guard()
        command('exec', pod['metadata']['name'], '--', 'node', '--input-type=module',
                '-e', script)
        record('mainnet-runtime-verified', pod=pod['metadata']['name'])



def drain_withdrawn_pool(pods, timeout=300):
    """Require ten continuous seconds without active HTTP sockets before replacement."""
    socket_script = r"""const fs=require('node:fs');let n=0;for(const f of ['/proc/net/tcp','/proc/net/tcp6'])for(const l of fs.readFileSync(f,'utf8').trim().split('\n').slice(1)){const p=l.trim().split(/\s+/);if(p[1].endsWith(':1F90')&&!['06','07','0A'].includes(p[3]))n++;}console.log(n)"""
    deadline = time.monotonic() + timeout
    quiet_since = None
    while time.monotonic() < deadline:
        guard()
        counts = []
        for pod in pods:
            current = read('pod', pod['metadata']['name'])
            if current['metadata']['uid'] != pod['metadata']['uid']:
                raise RuntimeError('Withdrawn Pod identity changed before drain')
            count = int(command('exec', pod['metadata']['name'], '--', 'node', '-e', socket_script).strip())
            if count < 0:
                raise RuntimeError('Invalid HTTP socket count')
            counts.append(count)
        now = time.monotonic()
        if any(counts):
            quiet_since = None
        elif quiet_since is None:
            quiet_since = now
        elif now - quiet_since >= 10:
            record('withdrawn-pool-drained', pods=[p['metadata']['name'] for p in pods], quiet_seconds=10)
            return
        pause(1)
    raise RuntimeError('Withdrawn pool still has active HTTP sockets; preserve serving candidate')


def digest(value):
    return hashlib.sha256(json.dumps(value, sort_keys=True, separators=(',', ':')).encode()).hexdigest()


def resource_binding(resource):
    """Keep complete desired state and identity, without controller status churn."""
    metadata = resource['metadata']
    if metadata.get('deletionTimestamp'):
        raise RuntimeError('Prepared resource is being deleted; preserve and reconcile')
    retained = {key: metadata.get(key) for key in
                ['name', 'namespace', 'labels', 'annotations', 'ownerReferences', 'finalizers']}
    if resource.get('kind') == 'Deployment' and retained['annotations']:
        retained['annotations'] = {key: value for key, value in retained['annotations'].items()
                                   if key != 'deployment.kubernetes.io/revision'} or None
    return {'uid': metadata['uid'], 'generation': metadata.get('generation'),
            'sha256': digest({key: value for key, value in resource.items()
                              if key not in {'metadata', 'status'}} | {
                'metadata': retained})}


def credential_refs(deployments):
    """All native ConfigMap/Secret references, including projected volumes and pulls."""
    refs = set()
    def walk(value):
        if isinstance(value, dict):
            for key, child in value.items():
                if key in {'configMapRef', 'configMapKeyRef', 'configMap'} and isinstance(child, dict):
                    refs.add(('configmap', child['name']))
                if key in {'secretRef', 'secretKeyRef'} and isinstance(child, dict):
                    refs.add(('secret', child['name']))
                if key == 'secret' and isinstance(child, dict):
                    refs.add(('secret', child.get('name', child.get('secretName'))))
                if key == 'imagePullSecrets':
                    refs.update(('secret', item['name']) for item in child)
                walk(child)
        elif isinstance(value, list):
            for child in value:
                walk(child)
    for deployment in deployments:
        walk(deployment['spec']['template']['spec'])
    return sorted(refs)


def bindings(include_candidate, desired=None):
    """Receipts contain identities and hashes, never configuration values."""
    deployments = [read('deployment', 'papertrade')]
    objects = [('deployment/papertrade', deployments[0]),
               ('service/papertrade', read('service', 'papertrade')),
               ('pdb/papertrade', read('pdb', 'papertrade'))]
    if include_candidate:
        deployments.append(read('deployment', CANDIDATE))
        objects += [('deployment/'+CANDIDATE, deployments[-1]),
                    ('service/'+CANDIDATE, read('service', CANDIDATE)),
                    ('pdb/'+CANDIDATE, read('pdb', CANDIDATE))]
    for policy in read('networkpolicies')['items']:
        if include_candidate or not policy['metadata']['name'].startswith(CANDIDATE+'-'):
            objects.append(('networkpolicy/'+policy['metadata']['name'], policy))
    objects += [(kind+'/'+name, read(kind, name))
                for kind, name in credential_refs(deployments + ([desired] if desired else []))]
    return {name: resource_binding(value) for name, value in sorted(objects)}


def pod_bindings(pods):
    rows = {}
    for pod in pods:
        metadata, status = pod['metadata'], pod['status']
        containers = status.get('containerStatuses', [])
        if not containers or any(not c.get('ready') or c.get('restartCount') != 0 for c in containers):
            raise RuntimeError('Prepared pool requires zero-restart Ready containers')
        rows[metadata['name']] = {'uid': metadata['uid'], 'node': pod['spec']['nodeName'],
                                 'specSha256': digest(pod['spec']),
                                 'owners': metadata.get('ownerReferences'),
                                 'images': sorted(c['imageID'] for c in containers)}
    return rows


def private_receipt(path):
    path = pathlib.Path(path)
    info = path.lstat()
    if (not stat.S_ISREG(info.st_mode) or path.is_symlink() or info.st_uid != os.getuid()
            or info.st_mode & 0o077):
        raise RuntimeError('Prepared receipt must be an owner-only regular file')
    data = json.loads(path.read_text())
    if data.get('state') != 'shadow-prepared' or data.get('namespace') != NS:
        raise RuntimeError('Unknown prepared receipt')
    return data


def preparation_identity(resources, image, source_sha):
    if not re.fullmatch('[0-9a-f]{40}', source_sha or ''):
        raise ValueError('Split promotion requires the exact application --source-sha')
    return {'image': image, 'applicationSource': source_sha,
            'manifestSha256': digest(resources),
            'promoterSha256': hashlib.sha256(pathlib.Path(__file__).read_bytes()).hexdigest()}


def require_bindings(expected):
    if bindings(True) != expected:
        raise RuntimeError('Prepared resource or credential drift; preserve candidate and reconcile')


def require_shadow_bindings(expected):
    for key, value in expected.items():
        kind, name = key.split('/', 1)
        if name == CANDIDATE or kind == 'networkpolicy' and name.startswith(CANDIDATE+'-'):
            if resource_binding(read(kind, name)) != value:
                raise RuntimeError('Shadow ownership changed; preserve resources instead of cleanup')


def delete_prepared(kind, name, expected):
    """Native UID-preconditioned deletion cannot remove a same-name replacement."""
    if resource_binding(read(kind, name)) != expected:
        raise RuntimeError('Shadow ownership changed before cleanup')
    paths = {'deployment': ('apis/apps/v1', 'deployments'),
             'service': ('api/v1', 'services'),
             'pdb': ('apis/policy/v1', 'poddisruptionbudgets'),
             'networkpolicy': ('apis/networking.k8s.io/v1', 'networkpolicies')}
    prefix, plural = paths[kind]
    options = {'apiVersion': 'v1', 'kind': 'DeleteOptions',
               'preconditions': {'uid': expected['uid']}, 'propagationPolicy': 'Background'}
    command('delete', '--raw', f'/{prefix}/namespaces/{NS}/{plural}/{name}', '-f', '-',
            value=json.dumps(options))
    command('wait', '--for=delete', kind+'/'+name, '--timeout=60s')


def shared_manifest_unchanged(resources):
    """Split mode supports the existing production manifest, not shared-resource updates."""
    names = {'Deployment': 'papertrade', 'Service': 'papertrade',
             'PodDisruptionBudget': 'papertrade', 'Namespace': NS}
    if (sum(r['kind'] == 'Deployment' for r in resources) != 1
            or sum(r['kind'] == 'Service' for r in resources) != 1):
        raise RuntimeError('Split promotion requires one canonical Deployment and Service')
    for resource in resources:
        kind, name = resource['kind'], resource['metadata']['name']
        if (kind not in {*names, 'ConfigMap'} or kind in names and name != names[kind]
                or resource['metadata'].get('namespace', NS) != NS):
            raise RuntimeError('Unsupported split-promotion resource')
        if kind == 'ConfigMap':
            current = read('configmap', name)
            if any(current.get(key) != resource.get(key) for key in ['data', 'binaryData', 'immutable']):
                raise RuntimeError('Prepare requires existing production configuration unchanged')
        if kind == 'PodDisruptionBudget' and read('pdb', name)['spec'] != resource['spec']:
            raise RuntimeError('Split promotion preserves the existing canonical PDB')
        if kind == 'Service':
            current = read('service', name)
            if any(current['spec'].get(key) != value for key, value in resource['spec'].items()):
                raise RuntimeError('Split promotion preserves the existing public Service contract')


def write_prepared(path, identity, resources, pods):
    payload = {'state': 'shadow-prepared', 'namespace': NS, **identity,
               'bindings': resources, 'pods': pod_bindings(pods)}
    fd = os.open(path, os.O_WRONLY | os.O_CREAT | os.O_EXCL | os.O_NOFOLLOW, 0o600)
    with os.fdopen(fd, 'w') as handle:
        json.dump(payload, handle, indent=2)
        handle.write('\n')
        handle.flush()
        os.fsync(handle.fileno())


def main(manifest, image, *, prepare_shadow_only=None, resume_exact=None, source_sha=None):
    split = prepare_shadow_only is not None or resume_exact is not None
    if prepare_shadow_only is not None and resume_exact is not None:
        raise ValueError('Choose prepare or resume')
    prepared = private_receipt(resume_exact) if resume_exact else None
    if prepare_shadow_only is not None and os.path.lexists(prepare_shadow_only):
        raise RuntimeError('Prepared receipt already exists; never overwrite it')
    if not re.fullmatch(r'.+@sha256:[0-9a-f]{64}', image):
        raise ValueError('An immutable candidate digest is required')
    # Convert source manifests without merging live objects. Dry-run apply reads
    # existing resources and carries their allocated Service IPs and server
    # metadata into the copy, which cannot be reused by the shadow pool.
    rendered = command('create', '--dry-run=client', '-f', manifest, '-o', 'json')
    decoder, resources = json.JSONDecoder(), []
    while rendered.strip():
        item, end = decoder.raw_decode(rendered.lstrip())
        resources.extend(item['items'] if item.get('kind') == 'List' else [item])
        rendered = rendered.lstrip()[end:]
    identity = preparation_identity(resources, image, source_sha) if split else None
    if prepared is not None and any(prepared.get(key) != value for key, value in identity.items()):
        raise RuntimeError('Prepared source, manifest, image or promoter identity changed')
    if split:
        shared_manifest_unchanged(resources)
    desired = next(r for r in resources if r['kind'] == 'Deployment')
    if split and any(c['image'] != image for c in desired['spec']['template']['spec']['containers']):
        raise RuntimeError('Rendered candidate image does not match its immutable identity')
    service = next(r for r in resources if r['kind'] == 'Service')
    old_service = read('service', 'papertrade')
    if old_service['spec']['selector'].get('app.kubernetes.io/component') != 'api':
        raise RuntimeError('Public Service is already in a recovery state; operator reconciliation required')
    candidate_exists = any(d['metadata']['name'] == CANDIDATE for d in read('deployments')['items'])
    if candidate_exists and not resume_exact:
        raise RuntimeError('A prior candidate still exists; preserve and reconcile it before a new promotion')
    if resume_exact:
        if not candidate_exists:
            raise RuntimeError('Prepared candidate is missing; do not recreate it')
        require_bindings(prepared['bindings'])
    elif prepare_shadow_only:
        for kind in ['services', 'pdb']:
            if any(o['metadata']['name'] == CANDIDATE for o in read(kind)['items']):
                raise RuntimeError('Unknown shadow resource already exists')
        if any(p['metadata']['name'].startswith(CANDIDATE+'-') for p in read('networkpolicies')['items']):
            raise RuntimeError('Unknown shadow network policy already exists')
    canonical_before = bindings(False, desired) if split else None
    endpoints('papertrade')
    old_pods = live_pods(read('pods', selector='app.kubernetes.io/name=papertrade,app.kubernetes.io/component=api')['items'])
    if len(old_pods) != 2:
        raise RuntimeError('Expected two canonical Pods before creating candidate')
    endpoints('papertrade', expected_pods={pod['metadata']['name'] for pod in old_pods})
    # The shadow pool is never selected by the public Service until both Pods pass.
    candidate = copy.deepcopy(desired)
    candidate['metadata']['name'] = CANDIDATE
    if split:
        candidate['metadata'].setdefault('annotations', {})['papertrade.metanet.app/source-revision'] = source_sha
    candidate['spec']['selector']['matchLabels']['app.kubernetes.io/component'] = COMPONENT
    candidate['spec']['template']['metadata']['labels']['app.kubernetes.io/component'] = COMPONENT
    affinity = candidate['spec']['template']['spec']['affinity']['podAntiAffinity']['requiredDuringSchedulingIgnoredDuringExecution']
    for rule in affinity:
        rule['labelSelector']['matchLabels']['app.kubernetes.io/component'] = COMPONENT
    policies = []
    for policy in read('networkpolicies')['items']:
        selector = policy['spec']['podSelector'].get('matchLabels', {})
        if selector.get('app.kubernetes.io/name') == 'papertrade' and selector.get('app.kubernetes.io/component') == 'api':
            copied = {'apiVersion': policy['apiVersion'], 'kind': policy['kind'],
                      'metadata': {'name': CANDIDATE+'-'+str(len(policies)), 'namespace': NS},
                      'spec': copy.deepcopy(policy['spec'])}
            copied['spec']['podSelector']['matchLabels']['app.kubernetes.io/component'] = COMPONENT
            policies.append(copied)
    if not policies:
        raise RuntimeError('Refusing to create a candidate without the production network boundary')
    shadow_service = copy.deepcopy(service)
    shadow_service['metadata']['name'] = CANDIDATE
    shadow_service['spec']['selector']['app.kubernetes.io/component'] = COMPONENT
    shadow_pdb = {'apiVersion': 'policy/v1', 'kind': 'PodDisruptionBudget',
                  'metadata': {'name': CANDIDATE, 'namespace': NS},
                  'spec': {'minAvailable': 1, 'selector': copy.deepcopy(candidate['spec']['selector'])}}
    serving_candidate = False
    preserve_shadow = bool(split)
    watcher = threading.Thread(target=public_watch, daemon=True)
    watcher.start()
    try:
        if not resume_exact:
            created = {}
            for resource in [*policies, shadow_service, shadow_pdb, candidate]:
                if split:
                    guard()
                    actual = json.loads(command('create', '-f', '-', '-o', 'json', value=json.dumps(resource)))
                    kind = {'PodDisruptionBudget': 'pdb'}.get(actual['kind'], actual['kind'].lower())
                    created[kind+'/'+actual['metadata']['name']] = resource_binding(actual)
                else:
                    apply(resource)
            pods = ready_pool(CANDIDATE, COMPONENT, image)
            endpoints(CANDIDATE)
            smoke(pods)
            # Exercise withdrawal in the isolated pool while another node serves continuously.
            probe = subprocess.Popen([KUBECTL, '-n', NS, 'exec', pods[1]['metadata']['name'], '--', 'node',
              '--input-type=module', '-e',
              "for(let i=0;i<100;i++){const r=await fetch('http://"+CANDIDATE+":8080/healthz',{signal:AbortSignal.timeout(5000)});if(r.status!==200)throw Error('drain probe failed');await new Promise(r=>setTimeout(r,200));}"],
              stdout=subprocess.DEVNULL, stderr=subprocess.PIPE, text=True)
            command('delete', 'pod', pods[0]['metadata']['name'], '--wait=false')
            _, error = probe.communicate(timeout=50)
            if probe.returncode:
                raise RuntimeError('Isolated endpoint-withdrawal rehearsal failed: '+error[:500])
            record('drain-rehearsal-passed', probes=100)
            pods = ready_pool(CANDIDATE, COMPONENT, image)
            endpoints(CANDIDATE)
            smoke(pods)
        else:
            pods = ready_pool(CANDIDATE, COMPONENT, image)
            endpoints(CANDIDATE, {p['metadata']['name'] for p in pods})
            if pod_bindings(pods) != prepared['pods']:
                raise RuntimeError('Prepared Pod identity changed; preserve and requalify')
            smoke(pods)
        if read('pdb', CANDIDATE).get('status', {}).get('disruptionsAllowed', 0) < 1:
            raise RuntimeError('Candidate PDB does not allow one disruption')
        if split:
            mainnet_health(pods)
            if bindings(False, desired) != canonical_before:
                raise RuntimeError('Canonical resource or credential drift during shadow checks')
            if prepare_shadow_only:
                STOP.set()
                watcher.join(timeout=15)
                if watcher.is_alive():
                    raise RuntimeError('Public observer did not stop; preparation is unqualified')
                guard()
                if bindings(False, desired) != canonical_before:
                    raise RuntimeError('Canonical drift before prepared receipt')
                current = bindings(True)
                if any(current.get(key) != value for key, value in created.items()):
                    raise RuntimeError('Shadow resource drift during qualification')
                write_prepared(prepare_shadow_only, identity, current, pods)
                record('shadow-prepared', image=image, applicationSource=source_sha)
                return
            if pod_bindings(ready_pool(CANDIDATE, COMPONENT, image)) != prepared['pods']:
                raise RuntimeError('Prepared Pod identity changed before cutover')
            require_bindings(prepared['bindings'])
        guard()
        selector = copy.deepcopy(old_service['spec']['selector'])
        selector['app.kubernetes.io/component'] = COMPONENT
        # A lost patch response is ambiguous: preserve the shadow pool before sending.
        if resume_exact:
            current_service = read('service', 'papertrade')
            if resource_binding(current_service) != prepared['bindings']['service/papertrade']:
                raise RuntimeError('Public Service changed before cutover')
            operations = [{'op': 'test', 'path': '/metadata/uid', 'value': current_service['metadata']['uid']},
                          {'op': 'test', 'path': '/metadata/resourceVersion', 'value': current_service['metadata']['resourceVersion']},
                          {'op': 'test', 'path': '/spec', 'value': current_service['spec']},
                          {'op': 'replace', 'path': '/spec/selector', 'value': selector}]
            serving_candidate = True
            command('patch', 'service', 'papertrade', '--type=json', '-p', json.dumps(operations))
        else:
            serving_candidate = True
            command('patch', 'service', 'papertrade', '--type=merge', '-p', json.dumps({'spec': {'selector': selector}}))
        endpoints('papertrade', {p['metadata']['name'] for p in pods})
        record('public-cutover-to-candidate')
        # Withdraw before replacement, and prove that existing HTTP work is finished.
        pause(10)
        drain_withdrawn_pool(old_pods)
        for resource in resources:
            if resource['kind'] != 'Service' and (not split or resource['kind'] == 'Deployment'):
                apply(resource)
        pods = ready_pool('papertrade', 'api', image)
        smoke(pods)
        if split:
            mainnet_health(pods)
        if read('pdb', 'papertrade').get('status', {}).get('disruptionsAllowed', 0) < 1:
            raise RuntimeError('Canonical PDB does not allow one disruption')
        apply(service)
        endpoints('papertrade', {p['metadata']['name'] for p in pods})
        serving_candidate = False
        record('public-cutover-to-canonical')
        pause(10)
        pause(30)
        if resume_exact:
            require_shadow_bindings(prepared['bindings'])
        record('promotion-accepted', image=image)
        preserve_shadow = False
    finally:
        STOP.set()
        watcher.join(timeout=15)
        if serving_candidate:
            record('recovery-required', message='Candidate remains the public serving pool; preserve it and repair canonical deployment before switching back.')
        elif preserve_shadow:
            record('shadow-preserved', message='Split promotion leaves candidate intact for qualification or reconciliation.')
        else:
            # Neither the legacy nor accepted public pool uses these objects.
            for kind, name in [('deployment', CANDIDATE), ('service', CANDIDATE), ('pdb', CANDIDATE),
                               *[('networkpolicy', p['metadata']['name']) for p in policies]]:
                if resume_exact:
                    delete_prepared(kind, name, prepared['bindings'][kind+'/'+name])
                else:
                    command('delete', kind, name, '--ignore-not-found=true', '--wait=true', '--timeout=60s')
        guard()


if __name__ == '__main__':
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('manifest')
    parser.add_argument('image')
    modes = parser.add_mutually_exclusive_group()
    modes.add_argument('--prepare-shadow-only', metavar='RECEIPT')
    modes.add_argument('--resume-exact', metavar='RECEIPT')
    parser.add_argument('--source-sha')
    main(**vars(parser.parse_args()))
