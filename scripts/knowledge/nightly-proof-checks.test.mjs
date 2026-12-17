import assert from 'node:assert/strict';
import test from 'node:test';
import { normalizeProofRecord as norm, assertCandidateNodes, canonicalWorkbench } from './nightly-proof-checks.mjs';

const candidate = { id: 'observation:one', type: 'Observation', canonical: true, record: {id:'observation:one', approvalState:'candidate'} };
const run = { id: 'run:one', type: 'ResearchRun', canonical: true, record: {runId:'run:one'} };
const verify = (...nodes) => assertCandidateNodes({nodes}, ['observation:one'], 'run:one');

test('compared proof records retain root, file, and graph SHA-256', () => {
  const record = { sha256:'graph', files:[{sha256:'stable',path:'p'}], createdAt:'A' };
  assert.deepEqual(norm(record),norm({...record,createdAt:'B'}));
  assert.notDeepEqual(norm(record),norm({...record,sha256:'different'}));
  assert.notDeepEqual(norm(record),norm({...record,files:[{sha256:'different',path:'p'}]}));
});
test('references and prefix matches cannot substitute for the actual node', () => {
  assert.throws(() => verify(run,{...candidate,id:'prefix:observation:one',label:'observation:one'}),/exact canonical candidate/);
});
test('unresolved, noncandidate, and duplicate nodes fail closed', () => {
  assert.throws(() => verify(run,{...candidate,type:'Unresolved',canonical:false}),/exact canonical candidate/);
  assert.throws(() => verify(run,{...candidate,record:{...candidate.record,approvalState:'accepted'}}),/exact canonical candidate/);
  assert.throws(() => verify(run,candidate,candidate),/exact canonical candidate/);
});
test('requires exact run and candidate nodes', () => {
  assert.throws(() => verify(candidate),/exact canonical run/);
  assert.doesNotThrow(() => verify(run,candidate));
});

test('workbench keeps an ingest receipt and its canonical run distinct', async () => {
  const {mkdtempSync,mkdirSync,writeFileSync,readFileSync,rmSync} = await import('node:fs');
  const {tmpdir} = await import('node:os');
  const {join} = await import('node:path');
  const {fileURLToPath} = await import('node:url');
  const {execFileSync} = await import('node:child_process');
  const root=mkdtempSync(join(tmpdir(),'seed-graph-identity-'));
  try {
    for (const [dir, name, json] of [
      ['runs','run.json',{...run.record,type:'ResearchRun'}],
      ['receipts','receipt.json',{type:'IngestReceipt',runId:run.id}],
      ['observations','observation.json',{...candidate.record,type:'Observation'}],
    ]) {
      mkdirSync(join(root,'knowledge',dir),{recursive:true});
      writeFileSync(join(root,'knowledge',dir,name),JSON.stringify(json));
    }
    execFileSync(process.execPath,[fileURLToPath(new URL('./build-workbench.mjs',import.meta.url))],{cwd:root});
    const graph=JSON.parse(readFileSync(join(root,'tools/graph-workbench/data.json'),'utf8'));
    assertCandidateNodes(graph,[candidate.id],run.id);
    const receipt=graph.nodes.find(node=>node.type==='IngestReceipt');
    assert.equal(receipt.record.runId,run.id);
    assert.notEqual(receipt.id,run.id);
  } finally { rmSync(root,{force:true,recursive:true}); }
});

test('validates raw graph hash but compares timestamp-normalized graph hashes', async () => {
  const {createHash} = await import('node:crypto');
  const makeGraph = (createdAt, sha256) => {
    const g = { nodes:[{...candidate,record:{...candidate.record,createdAt,sha256}}], edges:[], reviewQueues:[], controlOutputs:{}, demonstrations:{} };
    return {...g,sha256:createHash('sha256').update(JSON.stringify(g)).digest('hex')};
  };
  const a = makeGraph('first time','stable');
  const b = makeGraph('second time','stable');
  assert.notEqual(a.sha256,b.sha256);
  assert.deepEqual(canonicalWorkbench(a),canonicalWorkbench(b));
  assert.notDeepEqual(canonicalWorkbench(a),canonicalWorkbench(makeGraph('first time','changed')));
  assert.throws(() => canonicalWorkbench({...a, sha256:'forged'}),/raw digest mismatch/);
});

test('partitions report exact path-level changes without claiming canonical drift', async () => {
  const {summarizeProof,compareProofPartitions} = await import('./nightly-proof-checks.mjs');
  const canonical={path:'knowledge/observations/a.json',record:{id:'a'}};
  const projection={path:'tools/graph-workbench/data.json',record:{sha256:'old'}};
  const a=summarizeProof([canonical,projection]);
  const b=summarizeProof([canonical,{...projection,record:{sha256:'new'}}]);
  const diff=compareProofPartitions(a,b);
  assert.equal(diff.canonical.equal,true);
  assert.equal(diff.generated.equal,false);
  assert.equal(diff.generated.differences[0].path,projection.path);
  assert.equal(diff.generated.differences.length,1);
  const c=summarizeProof([projection]);
  const removed=compareProofPartitions(a,c).canonical.differences[0];
  assert.equal(removed.path,canonical.path);
  assert.equal(removed.after,null);
  assert.deepEqual(a,summarizeProof([projection,canonical]));
});

test('negative ingest must fail for the intended stage, not crash or another path', async () => {
  const {assertExpectedIngestFailure}=await import('./nightly-proof-checks.mjs');
  const valid={code:'RECEIPT_EXISTS',stage:'receipt-write',path:'knowledge/receipts/a.json',attemptedWrites:8,rolledBack:8};
  const reply=(marker,opts={})=>({status:1,signal:null,stderr:'NIGHTLY_INGEST_FAILURE '+JSON.stringify(marker),...opts});
  assert.doesNotThrow(()=>assertExpectedIngestFailure(reply(valid),valid));
  for(const got of [
    reply(valid,{status:0}),reply(valid,{status:null,signal:'SIGTERM'}),reply(valid,{error:new Error('ENOENT')}),
    reply({...valid,path:'knowledge/receipts/other.json'}),reply({...valid,stage:'validation'}),
    reply({...valid,rolledBack:7}), reply(valid,{stderr:'Error: missing module EEXIST'}),
    reply(valid,{stderr:'NIGHTLY_INGEST_FAILURE invalid'}),
  ]) assert.throws(()=>assertExpectedIngestFailure(got,valid));
});

test('V2 comparator validation rejects false passes and corrupt partition manifests', async () => {
  const {validateProofReceipt,summarizeProof}=await import('./nightly-proof-checks.mjs');
  const sha='a'.repeat(64);
  const valid={receiptVersion:2,status:'passed',issue:24,deterministic:true,observations:5,candidateOnly:true,genesis:'deferred',repositoryActionsExecuted:false,graphWorkbench:'all-five-observations-present',malformedBundleAtomicity:'passed',lateReceiptRollback:'passed',bundleSha256:sha,provenance:{gitCommit:'a'.repeat(40),gitTree:'b'.repeat(40),proofInputsSha256:sha,proofInputsGitEnumerated:true},isolatedRunDigests:[sha,sha],partitions:summarizeProof([{path:'knowledge/observations/a.json',record:{a:1}},{path:'knowledge/receipts/b.json',record:{b:1}}])};
  assert.equal(validateProofReceipt(valid),valid);
  for (const edit of [
    r=>{r.status='failed';},r=>{r.genesis='advanced';},r=>{delete r.bundleSha256;},
    r=>{delete r.provenance;},r=>{r.provenance.gitTree='placeholder';},
    r=>{delete r.provenance.gitCommit;},r=>{r.provenance.proofInputsSha256='placeholder';},
    r=>{delete r.provenance.proofInputsGitEnumerated;},r=>{r.provenance.proofInputsGitEnumerated=false;},

    r=>{r.isolatedRunDigests[1]='b'.repeat(64);},r=>{delete r.partitions.generated;},
    r=>{r.partitions.canonical.files=[];},r=>{r.partitions.generated.files[0].sha256='bad';},
    r=>{r.partitions.generated.files[0].sha256='b'.repeat(64);},
    r=>{r.partitions.generated.files.push({...r.partitions.generated.files[0]});},
    r=>{r.partitions.generated.files[0].path='knowledge/receipts/../b.json';},
    r=>{r.partitions.generated.files[0].path='knowledge/observations/a.json';},
  ]){const bad=structuredClone(valid); edit(bad); assert.throws(()=>validateProofReceipt(bad),/invalid V2/);}
});

test('Workbench keeps legacy stage acknowledgements and rejects duplicate canonical IDs', async () => {
  const {mkdtempSync,mkdirSync,writeFileSync,readFileSync,existsSync,rmSync}=await import('node:fs');
  const {tmpdir}=await import('node:os');
  const {join}=await import('node:path');
  const {fileURLToPath}=await import('node:url');
  const {spawnSync}=await import('node:child_process');
  const root=mkdtempSync(join(tmpdir(),'seed-graph-dups-'));
  const build=()=>spawnSync(process.execPath,[fileURLToPath(new URL('./build-workbench.mjs',import.meta.url))],{cwd:root,encoding:'utf8'});
  const put=(dir,name,data)=>{mkdirSync(join(root,'knowledge',dir),{recursive:true});writeFileSync(join(root,'knowledge',dir,name),JSON.stringify(data));};
  const output=join(root,'tools/graph-workbench/data.json');
  try {
    put('runs','acks.json',[{ackId:'ack:one',runId:run.id},{ackId:'ack:two',runId:run.id}]);
    put('runs','run.json',{...run.record,type:'ResearchRun'});
    put('receipts','collision.json',{type:'IngestReceipt',id:run.id,runId:run.id});
    const good=build();
    assert.equal(good.status,0,good.stderr);
    const g=JSON.parse(readFileSync(output,'utf8'));
    assert.equal(g.nodes.find(node=>node.id===run.id).type,'ResearchRun');
    assert.equal(g.nodes.filter(node=>node.id.startsWith('ack:')).length,2);
    assert.notEqual(g.nodes.find(node=>node.type==='IngestReceipt').id,run.id);
    put('runs','duplicate.json',{...run.record,type:'ResearchRun'});
    const original=readFileSync(output,'utf8');
    const bad=build();
    assert.equal(bad.status,1);
    assert.match(bad.stderr,/duplicate canonical graph ID run:one/);
    assert.equal(existsSync(output),true);
    assert.equal(readFileSync(output,'utf8'),original);
  }finally{rmSync(root,{force:true,recursive:true});}
});
