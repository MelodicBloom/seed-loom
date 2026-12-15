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
