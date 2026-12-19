import type { ProjectRecord } from './projects-api.ts';

/**
 * Intentional demo gap for Issue #42:
 * When `projects` is empty, renders an empty <ul></ul> with no helpful empty-state message or CTA.
 */
export function renderProjectsListHtml(projects: ProjectRecord[]): string {
  const items = projects
    .map((p) => `<li data-slug="${p.slug}"><strong>${p.title}</strong></li>`)
    .join('');
  return `<section class="projects-list"><ul>${items}</ul></section>`;
}
