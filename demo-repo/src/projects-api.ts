export interface ProjectRecord {
  id: string;
  slug: string;
  title: string;
  createdAt: string;
}

export interface ApiResponse<T> {
  status: number;
  body: T;
}

export class ProjectsStore {
  private projects: ProjectRecord[] = [];

  list(): ProjectRecord[] {
    return [...this.projects];
  }

  /**
   * Intentional demo bug for Issue #41:
   * - Does NOT reject empty/whitespace titles with HTTP 400.
   * - Does NOT reject duplicate slugs with HTTP 409.
   */
  createProject(input: { title: string; slug: string }): ApiResponse<ProjectRecord | { error: string }> {
    const record: ProjectRecord = {
      id: `prj_${this.projects.length + 1}`,
      slug: input.slug,
      title: input.title,
      createdAt: new Date().toISOString(),
    };
    this.projects.push(record);
    return { status: 201, body: record };
  }
}
