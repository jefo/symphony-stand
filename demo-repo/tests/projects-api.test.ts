import assert from 'node:assert/strict';
import test from 'node:test';
import { ProjectsStore } from '../src/projects-api.ts';

test('creates a valid project with HTTP 201', () => {
  const store = new ProjectsStore();
  const res = store.createProject({ title: 'Symphony Stand', slug: 'symphony-stand' });
  assert.equal(res.status, 201);
  assert.equal(store.list().length, 1);
});
