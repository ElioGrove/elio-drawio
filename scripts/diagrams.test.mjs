import assert from 'node:assert/strict';
import test from 'node:test';
import { MAX_DIAGRAM_BYTES, readDiagramStream, validateDiagramXmlBytes } from '../auth/diagram-xml.mjs';

const enc = s => new TextEncoder().encode(s);
const ok = s => validateDiagramXmlBytes(enc(s));
const bad = (s, m) => assert.throws(() => (typeof s === 'string' ? ok(s) : validateDiagramXmlBytes(s)), m);

test('accepts valid diagrams', () => {
  assert.equal(ok('<mxfile><diagram>abc</diagram></mxfile>').root, 'mxfile');
  assert.equal(ok('<?xml version="1.0" encoding="UTF-8"?>\n<!-- c --><mxGraphModel a="1"><root/></mxGraphModel>\n').root, 'mxGraphModel');
  assert.equal(ok('\ufeff<mxfile host="x"></mxfile>').root, 'mxfile');
});

test('rejects DOCTYPE, ENTITY and wrong roots', () => {
  bad('<!DOCTYPE mxfile [<!ENTITY x "y">]><mxfile></mxfile>');
  bad('<mxfile><!ENTITY x "y"></mxfile>');
  bad('<svg></svg>');
  bad('<mxfile>');
  bad('<mxfile></mxGraphModel>');
  bad('<mxfile></mxfile>trailing');
  bad('');
  bad('plain text');
});

test('rejects invalid UTF-8 and control bytes', () => {
  bad(new Uint8Array([0x3c, 0xff, 0xfe]));
  bad('<mxfile>\u0000</mxfile>');
  bad('<mxfile>\u0001</mxfile>');
});

test('detects DOCTYPE split across chunks and large documents stay valid', () => {
  const big = '<mxfile><diagram>' + 'a'.repeat(5 * 1024 * 1024) + '</diagram></mxfile>';
  const t = performance.now();
  assert.equal(ok(big).root, 'mxfile');
  assert.ok(performance.now() - t < 500);
});

function req(chunks, headers = {}) {
  let i = 0;
  const cancelled = { value: false };
  const body = new ReadableStream({
    pull(c) { i < chunks.length ? c.enqueue(chunks[i++]) : c.close(); },
    cancel() { cancelled.value = true; }
  });
  return [{ body, headers: new Headers(headers) }, cancelled];
}

test('readDiagramStream handles split chunks, limits and cancellation', async () => {
  const xml = enc('<mxfile><x/></mxfile>');
  const [r1] = req([xml.slice(0, 5), xml.slice(5, 12), xml.slice(12)]);
  const res = await readDiagramStream(r1);
  assert.equal(res.ok, true);
  assert.deepEqual([...res.bytes], [...xml]);

  const [r2] = req([enc('<mxfile><!DOC'), enc('TYPE x></mxfile>')]);
  assert.equal((await readDiagramStream(r2)).status, 400);

  const [r3] = req([xml], { 'Content-Length': String(MAX_DIAGRAM_BYTES + 1) });
  assert.equal((await readDiagramStream(r3)).status, 413);

  const [r4, c4] = req([enc('<mxfile>'), new Uint8Array(20)]);
  assert.equal((await readDiagramStream(r4, { maxSize: 16 })).reason, 'too_large');
  assert.ok(c4.value);

  assert.equal((await readDiagramStream({ body: null, headers: new Headers() })).status, 413);
});

test('rejects an oversized prolog', () => {
  bad('<!-- ' + 'a'.repeat(70 * 1024) + ' <mxfile></mxfile>');
});
