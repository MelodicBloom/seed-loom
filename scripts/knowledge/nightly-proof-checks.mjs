import { createHash } from 'node:crypto';

const VOLATILE_KEYS = new Set(['createdAt', 'generatedAt', 'updatedAt']);

export function normalizeProofRecord(value) {
  if (Array.isArray(value)) return value.map(normalizeProofRecord);
  if (!value || typeof value !== 'object') return value;
  return Object.fromEntries(Object.entries(value)
    .filter(([key]) => !VOLATILE_KEYS.has(key))
    .sort(([a], [b]) => a.localeCompare(b))
    .map(([key, child]) => [key, normalizeProofRecord(child)]));
}

export function assertCandidateNodes(graph, ids, runId) {
  const nodes = Array.isArray(graph?.nodes) ? graph.nodes : [];
  for (const id of ids) {
    const matches = nodes.filter((node) => node.id === id);
    const [node] = matches;
    if (matches.length !== 1 || node.type !== 'Observation' ||
        node.canonical !== true || node.record?.id !== id ||
        node.record?.approvalState !== 'candidate') {
      throw new Error(`Graph Workbench missing exact canonical candidate ${id}`);
    }
  }
  const runs = nodes.filter(node => node.id === runId);
  if (runs.length !== 1 || runs[0].type !== 'ResearchRun' ||
      runs[0].canonical !== true || runs[0].record?.runId !== runId) {
    throw new Error(`Graph Workbench missing exact canonical run ${runId}`);
  }
}

const graphPayload = ({nodes, edges, reviewQueues, controlOutputs, demonstrations}) =>
  ({nodes, edges, reviewQueues, controlOutputs, demonstrations});
const sha256 = value => createHash('sha256').update(JSON.stringify(value)).digest('hex');

export function canonicalWorkbench(graph) {
  const payload = graphPayload(graph);
  if (graph.sha256 !== sha256(payload)) throw new Error('Graph Workbench raw digest mismatch');
  // The stored digest includes the wall-clock receipt timestamp. Verify it
  // above; compare the normalized proof digest without losing nested hashes.
  return { ...normalizeProofRecord(graph), sha256: sha256(normalizeProofRecord(payload)) };
}

const byCodePoint = (a, b) => a < b ? -1 : a > b ? 1 : 0;

export function summarizeProof(entries) {
  const groups = {canonical: [], generated: []};
  for (const {path, record} of entries) {
    const group = /^(knowledge\/(receipts|projections|candidates|quarantine)\/|tools\/graph-workbench\/)/.test(path) ? 'generated' : 'canonical';
    groups[group].push({path, sha256: sha256(record)});
  }
  for (const files of Object.values(groups)) files.sort((a, b) => byCodePoint(a.path, b.path));
  return Object.fromEntries(Object.entries(groups).map(([kind,files]) => [kind, {sha256:sha256(files), files}]));
}

export function compareProofPartitions(a, b) {
  return Object.fromEntries(['canonical','generated'].map(kind => {
    const left = new Map(a[kind].files.map(f => [f.path,f.sha256]));
    const right = new Map(b[kind].files.map(f => [f.path,f.sha256]));
    const differences = [...new Set([...left.keys(),...right.keys()])].sort(byCodePoint)
      .filter(path => left.get(path)!==right.get(path))
      .map(path => ({path, before:left.get(path)??null, after:right.get(path)??null}));
    return [kind, {equal:differences.length===0, differences}];
  }));
}

export function assertExpectedIngestFailure(result, expected) {
  if (result?.error || result?.signal || result?.status !== 1) {
    throw new Error('ingest child must exit normally with status 1');
  }
  const prefix='NIGHTLY_INGEST_FAILURE ';
  const lines=String(result.stderr??'').split(/\r?\n/).filter(line=>line.startsWith(prefix));
  if (lines.length!==1) throw new Error('expected one structured nightly ingest failure');
  let actual;
  try { actual=JSON.parse(lines[0].slice(prefix.length)); }
  catch { throw new Error('invalid structured nightly ingest failure'); }
  if (JSON.stringify(normalizeProofRecord(actual)) !== JSON.stringify(normalizeProofRecord(expected))) {
    throw new Error('unexpected nightly ingest failure: '+JSON.stringify(actual));
  }
}

const validSha=value=>typeof value==='string' && /^[a-f0-9]{64}$/.test(value);
const canonicalPath=/^knowledge\/(sources|entities|observations|patterns|relationships|opportunities|strategies|experiments|runs)\//;
const generatedPath=/^(knowledge\/(receipts|projections|candidates|quarantine)\/|tools\/graph-workbench\/)/;

export function validateProofReceipt(receipt) {
  const fail=why=>{throw new Error('invalid V2 nightly proof receipt: '+why);};
  if (!receipt || receipt.receiptVersion!==2 || receipt.status!=='passed' || receipt.issue!==24 ||
      receipt.deterministic!==true || receipt.observations!==5 || receipt.candidateOnly!==true ||
      receipt.genesis!=='deferred' || receipt.repositoryActionsExecuted!==false ||
      receipt.graphWorkbench!=='all-five-observations-present' || receipt.malformedBundleAtomicity!=='passed' ||
      receipt.lateReceiptRollback!=='passed') fail('missing or unsuccessful acceptance verdict');
  if (!validSha(receipt.bundleSha256)) fail('invalid bundle SHA-256');
  const provenance=receipt.provenance;
  const validGitObject=value=>typeof value==='string' && /^[a-f0-9]{40}$/.test(value);
  if (!provenance || !validGitObject(provenance.gitTree) || !validGitObject(provenance.gitCommit) ||
      !validSha(provenance.proofInputsSha256) || provenance.proofInputsGitEnumerated!==true) {
    fail('invalid or unverified Git provenance');
  }

  if (!Array.isArray(receipt.isolatedRunDigests) || receipt.isolatedRunDigests.length!==2 ||
      !receipt.isolatedRunDigests.every(validSha) || receipt.isolatedRunDigests[0]!==receipt.isolatedRunDigests[1]) fail('invalid isolated-run digests');
  const keys=Object.keys(receipt.partitions??{}).sort();
  if (JSON.stringify(keys)!==JSON.stringify(['canonical','generated'])) fail('missing or unexpected partition');
  const seen=new Set();
  for (const kind of keys) {
    const partition=receipt.partitions[kind];
    if (!Array.isArray(partition?.files) || !partition.files.length || !validSha(partition.sha256)) fail('invalid '+kind+' partition');
    for (const file of partition.files) {
      if (!file || typeof file.path!=='string'|| !file.path.endsWith('.json') ||
          file.path.split('/').some(s=>!s||s==='.'||s==='..') || /[\\\x00-\x1f]/.test(file.path) ||
          !(kind==='canonical'?canonicalPath:generatedPath).test(file.path) || !validSha(file.sha256) ||
          Object.keys(file).length!==2 || seen.has(file.path)) fail('invalid or duplicate '+kind+' path or hash');
      seen.add(file.path);
    }
    const sorted=[...partition.files].sort((a,b)=>byCodePoint(a.path,b.path)).map(({path,sha256})=>({path,sha256}));
    if (sha256(sorted)!==partition.sha256) fail(kind+' partition hash mismatch');
  }
  return receipt;
}
