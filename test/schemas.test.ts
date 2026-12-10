import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync, readdirSync } from 'node:fs';

const json = (p: string) => JSON.parse(readFileSync(new URL(p, import.meta.url), 'utf8'));

describe('schemas and examples', () => {
  it('every schema is valid JSON with a draft 2020-12 $schema and an $id', () => {
    const files = readdirSync(new URL('../schemas/', import.meta.url));
    assert.equal(files.length, 9);
    for (const f of files) {
      const doc = json(`../schemas/${f}`);
      assert.equal(doc.$schema, 'https://json-schema.org/draft/2020-12/schema', f);
      assert.ok(doc.$id, f);
    }
  });
  it('the examples carry every required property of their schema, and no unknown ones', () => {
    for (const [example, schema] of [['hold-request', 'hold-request'], ['hold-response', 'hold-response'], ['refusal', 'refusal'], ['reschedule-requote', 'reschedule']] as const) {
      const s = json(`../schemas/${schema}.schema.json`), e = json(`../examples/${example}.json`);
      for (const k of s.required) assert.ok(k in e, `${example}: ${k}`);
      for (const k of Object.keys(e)) assert.ok(k in s.properties, `${example}: unexpected ${k}`);
    }
  });
  it('every reason code the reference implementation can raise is in the refusal schema', () => {
    const src = readFileSync(new URL('../src/reservations.ts', import.meta.url), 'utf8');
    const used = new Set([...src.matchAll(/new ReservationError\('([a-z_]+)'/g)].map((m) => m[1]));
    const allowed = new Set(json('../schemas/refusal.schema.json').properties.reason.enum);
    for (const r of used) assert.ok(allowed.has(r), r);
  });
});
