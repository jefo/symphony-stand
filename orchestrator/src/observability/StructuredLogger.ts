import fs from 'node:fs';
import path from 'node:path';
import type { OrchestratorEvent } from '../types.ts';

export class StructuredLogger {
  private readonly logPath: string | null;
  private readonly events: OrchestratorEvent[] = [];

  constructor(logPath?: string | null) {
    this.logPath = logPath ?? null;
    if (this.logPath) {
      fs.mkdirSync(path.dirname(this.logPath), { recursive: true });
    }
  }

  emit(event: string, detail: Record<string, unknown>, meta?: { issueNumber?: number; workerId?: string }): OrchestratorEvent {
    const record: OrchestratorEvent = {
      ts: new Date().toISOString(),
      event,
      ...(meta?.issueNumber !== undefined ? { issueNumber: meta.issueNumber } : {}),
      ...(meta?.workerId !== undefined ? { workerId: meta.workerId } : {}),
      detail,
    };
    this.events.push(record);
    if (this.logPath) {
      fs.appendFileSync(this.logPath, `${JSON.stringify(record)}\n`, 'utf8');
    }
    return record;
  }

  getEvents(): readonly OrchestratorEvent[] {
    return this.events;
  }
}
