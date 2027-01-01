#!/usr/bin/env node
import fs from 'node:fs';
import { compareProofPartitions, validateProofReceipt } from './nightly-proof-checks.mjs';
const args = process.argv.slice(2);
if (args.length!==2) throw new Error('Expected exactly two V2 receipt files');
const [a,b] = args.map(file=>validateProofReceipt(JSON.parse(fs.readFileSync(file,'utf8'))));
if (!a?.partitions || !b?.partitions) throw new Error('Usage: node scripts/knowledge/compare-nightly-proof.mjs <receipt-v2.json> <receipt-v2.json>');
const sameBundle = a.bundleSha256 === b.bundleSha256;
const sameBaseline = a.provenance?.gitTree != null && a.provenance.gitTree === b.provenance?.gitTree;
const sameProofInputs = a.provenance?.proofInputsSha256 != null && a.provenance.proofInputsSha256 === b.provenance?.proofInputsSha256;
const comparison = compareProofPartitions(a.partitions,b.partitions);
console.log(JSON.stringify({sameBundle,sameBaseline,sameProofInputs,runtime:[a.provenance?.runtime,b.provenance?.runtime],comparison},null,2));
if (!sameBundle || !sameBaseline || !sameProofInputs || !Object.values(comparison).every(x=>x.equal)) process.exitCode = 1;
