"""Read-only replay for the two published PRs. This QA branch never reports a commit status."""
import hashlib
import json
import os
from pathlib import Path
import re
import subprocess
import tempfile
from urllib.request import Request, urlopen

import yaml

base = '38eda81eb4d22afd54e349211649186226607627'
fixed = '45841113d59b91ea040a3d77ae9f7bf56f5bb451'
fork = 'ddb25bea9d356dadea0cb051c9261df9ef2f112c'
repo = 'shiko-ai/agora-of-ai'
remote = 'https://github.com/' + repo + '.git'
temp = Path(os.environ['RUNNER_TEMP'])
summary = Path(os.environ['GITHUB_STEP_SUMMARY'])
rules = Path.cwd() / 'rules'

def git(*args):
    return subprocess.check_output(['git', '-C', str(rules), *args], text=True).strip()

def api(resource):
    request = Request('https://api.github.com/repos/' + repo + '/' + resource,
                      headers={'Accept': 'application/vnd.github+json','User-Agent': 'agora-checkout-replay'})
    with urlopen(request, timeout=20) as response:
        return json.load(response)

subprocess.run(['git', 'init', '-q', str(rules)], check=True)
git('fetch', '--quiet', '--no-tags', remote, 'refs/heads/main', 'refs/heads/fix/hosted-pr-fetch-4970')
assert git('rev-parse', fixed + '^') == base
assert git('diff', '--name-only', base, fixed).splitlines() == [
    'scripts/fetch-pr-candidate.mjs', 'scripts/fetch-pr-candidate.test.mjs']
assert rules.stat().st_uid == os.getuid() and os.getuid() != 65534

gate_inputs = """
import fs from 'node:fs';
import {currentApprovalRecords} from './scripts/reviews.mjs';
import {attestationsFromBody} from './scripts/author-attestation.mjs';
const {pr, reviews} = JSON.parse(fs.readFileSync(0, 'utf8'));
console.log(JSON.stringify({records:currentApprovalRecords(reviews, pr.head.sha),proof:JSON.stringify(attestationsFromBody(pr.body))}));
"""
details = []
for version, number, head in [(base, 5, fork), (fixed, 5, fork), (fixed, 7, fixed)]:
    git('checkout', '--quiet', '--detach', version)
    assert git('rev-parse', 'HEAD') == version
    pr = api('pulls/' + str(number))
    assert pr['head']['sha'] == head and pr['base']['repo']['full_name'] == repo
    assert pr['base']['sha'] == base and pr['state'] == 'open'
    merge = api('git/commits/' + pr['merge_commit_sha'])
    assert [p['sha'] for p in merge['parents']] == [base, head]
    assert re.fullmatch('[a-f0-9]{40}', merge['tree']['sha'])
    reviews = api('pulls/' + str(number) + '/reviews?per_page=100')
    assert len(reviews) < 100
    inputs = json.loads(subprocess.check_output(
        ['node', '--input-type=module', '-e', gate_inputs], cwd=rules, text=True,
        input=json.dumps({'pr':pr,'reviews':reviews})))
    records = inputs['records']
    proof = inputs['proof']
    admins = os.environ['MARKET_ADMINS'].lower().split(',')
    approved = any(login in admins and login != pr['user']['login'].lower() for login, uid in records)
    run_dir = Path(tempfile.mkdtemp(dir=temp))
    result = run_dir / 'outputs.txt'
    diagnostic = run_dir / 'summary.md'
    result.touch()
    diagnostic.touch()
    workflow = yaml.safe_load((rules/'.github/workflows/pr-validate.yml').read_text())
    command = next(step['run'] for step in workflow['jobs']['validate']['steps'] if step.get('id')=='check')
    env = {k:os.environ[k] for k in ['HOME','PATH','MARKET_ADMINS','MARKET_APP_BOTS','MARKET_INTAKE_PUBKEYS']}
    env.update(REMOTE_URL=remote, NUMBER=str(number), BASE=base, HEAD_SHA=head, MERGE_COMMIT_SHA=merge['sha'],
               MERGE_TREE_SHA=merge['tree']['sha'], AUTHOR=pr['user']['login'], AUTHOR_ID=str(pr['user']['id']),
               APPROVERS=','.join(login for login, uid in records), APPROVER_IDS=json.dumps(dict(records)),
               ATTESTATIONS_JSON=proof, ATTESTATIONS_DIGEST=hashlib.sha256(proof.encode()).hexdigest(),
               MARKET_REPO=repo, RUNNER_TEMP=str(run_dir), GITHUB_OUTPUT=str(result), GITHUB_STEP_SUMMARY=str(diagnostic))
    run = subprocess.run(['bash', '-euo', 'pipefail', '-c', command], env=env, capture_output=True)
    fields = dict(line.split('=',1) for line in result.read_text().splitlines())
    kind = fields['failure_kind']
    expected = 'infra_error' if version == base else ('none' if approved else 'awaiting_approval')
    assert run.stdout == b'See the job summary for validation diagnostics.\n' and not run.stderr
    if version == base:
        assert run.returncode != 0 and "detected dubious ownership in repository at '/rules/.git'" in diagnostic.read_text()
    else:
        assert run.returncode == 0 and '市场目录 #4，当前 29 项' in diagnostic.read_text()
        assert merge['tree']['sha'] in diagnostic.read_text()
    assert kind == expected and (fields['validation_passed'] == 'true') == (kind == 'none')
    row = {'pr':number,'validator':version,'head':head,'merge':merge['sha'],'tree':merge['tree']['sha'],
           'host_uid':os.getuid(),'container_uid':65534,'real_current_reviews':len(records),'classification':kind}
    details.append(row)
    print(json.dumps(row), flush=True)
with summary.open('a') as out:
    out.write('### Hosted Ubuntu checkout comparison\n\n')
    for case in details:
        out.write('- PR #{} using `{}` at preview `{}` returned `{}` ({} current approvals).\n'.format(
            case['pr'],case['validator'][:8],case['merge'][:8],case['classification'],case['real_current_reviews']))
