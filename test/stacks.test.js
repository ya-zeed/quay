import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createStackStore, StackError } from '../server/stacks.js';
import { starterStack } from '../shared/templates.js';

const tmp = () => fs.mkdtempSync(path.join(os.tmpdir(), 'quay-stacks-'));

test('the single canvas of an older Quay becomes the first stack and is left in place', () => {
  const dir = tmp();
  const old = { ...starterStack(), name: 'office' };
  fs.writeFileSync(path.join(dir, 'stack.json'), JSON.stringify(old));
  const store = createStackStore(dir);
  const list = store.list();
  assert.equal(list.length, 1);
  assert.equal(list[0].name, 'office');
  assert.equal(list[0].services, old.services.length);
  assert.deepEqual(store.read(list[0].id), old);
  assert.ok(fs.existsSync(path.join(dir, 'stack.json')));
  // A second start does not bring it in again.
  assert.equal(createStackStore(dir).list().length, 1);
  fs.rmSync(dir, { recursive: true, force: true });
});

test('stacks are created, copied, renamed and deleted, and never share a name', () => {
  const dir = tmp();
  const store = createStackStore(dir);
  assert.deepEqual(store.list(), []);

  const a = store.create({ name: 'billing' });
  assert.deepEqual(store.read(a).services, []);
  assert.throws(() => store.create({ name: 'billing' }), (e) => e instanceof StackError && e.status === 409);
  assert.throws(() => store.create({ name: 'Bad Name' }), (e) => e instanceof StackError && e.status === 400);
  assert.throws(() => store.create({ name: '' }), StackError);

  const full = { ...starterStack(), name: 'billing' };
  full.services[0].containerName = 'fixed-name';
  full.services[1].boundContainer = 'some-container';
  full.production = { env: { postgres: { POSTGRES_PASSWORD: 'prod' } } };
  store.write(a, full);

  const b = store.create({ name: 'billing-copy', copyOf: a });
  const copy = store.read(b);
  assert.equal(copy.name, 'billing-copy');
  assert.equal(copy.services.length, full.services.length);
  assert.ok(copy.services.every((s) => !s.containerName && !s.boundContainer));
  assert.deepEqual(copy.production, full.production);
  // The original keeps what the copy dropped.
  assert.equal(store.read(a).services[0].containerName, 'fixed-name');
  assert.throws(() => store.create({ name: 'x', copyOf: 'nosuchid1' }), (e) => e.status === 404);

  // A rename is a save with another name; taking a used name is refused.
  assert.throws(() => store.write(b, { ...copy, name: 'billing' }), (e) => e.status === 409);
  store.write(b, { ...copy, name: 'shop' });
  assert.deepEqual(store.list().map((s) => s.name), ['billing', 'shop']);

  // A save with a new id creates the stack: that is how the starter example is first saved.
  store.write('abc123def0', { ...starterStack(), name: 'first' });
  assert.equal(store.list().length, 3);
  assert.throws(() => store.write('../evil', full), (e) => e.status === 400);
  assert.equal(store.read('../evil'), null);
  assert.throws(() => store.write(a, { name: 'x' }), (e) => e.status === 400);

  store.remove(b);
  assert.deepEqual(store.list().map((s) => s.name), ['billing', 'first']);
  assert.throws(() => store.remove(b), (e) => e.status === 404);
  fs.rmSync(dir, { recursive: true, force: true });
});
