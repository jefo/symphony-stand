import assert from 'node:assert/strict';
import test from 'node:test';
import { renderProjectsListHtml } from '../src/projects-list-view.ts';

test('renders list items when projects exist', () => {
  const html = renderProjectsListHtml([
    { id: 'prj_1', slug: 'alpha', title: 'Alpha', createdAt: '2026-12-18T00:00:00.000Z' },
  ]);
  assert.match(html, /data-slug="alpha"/);
  assert.match(html, /Alpha/);
});
