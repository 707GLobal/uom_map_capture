/**
 * 任务元数据持久化：<dataDir>/jobs/<jobId>.json，原子写临时文件后重命名。
 * 服务重启时，把磁盘上仍为非终态的任务标为 interrupted。
 */
import {
  existsSync,
  mkdirSync,
  readFileSync,
  readdirSync,
  renameSync,
  writeFileSync,
} from 'node:fs';
import { join } from 'node:path';
import { type JobRecord, isTerminalStatus } from './model.ts';

export class JobStore {
  readonly jobsDir: string;

  constructor(dataDir: string) {
    this.jobsDir = join(dataDir, 'jobs');
    mkdirSync(this.jobsDir, { recursive: true });
  }

  save(record: JobRecord): void {
    if (!/^[A-Za-z0-9_-]{6,80}$/.test(record.id)) throw new Error('invalid job id');
    const target = join(this.jobsDir, `${record.id}.json`);
    const temporary = `${target}.${process.pid}.tmp`;
    writeFileSync(temporary, JSON.stringify(record, null, 2), 'utf8');
    renameSync(temporary, target);
  }

  loadAll(): { records: JobRecord[]; interruptedIds: string[] } {
    const records: JobRecord[] = [];
    const interruptedIds: string[] = [];
    for (const name of readdirSync(this.jobsDir)) {
      if (!name.endsWith('.json')) continue;
      try {
        const record = JSON.parse(readFileSync(join(this.jobsDir, name), 'utf8')) as JobRecord;
        if (record.version !== 1 || !/^[A-Za-z0-9_-]{6,80}$/.test(record.id)) continue;
        if (!isTerminalStatus(record.status)) {
          record.previousStatus = record.status;
          record.status = 'interrupted';
          record.errorPhase = record.fetch.state === 'complete' && record.outputSpec.format !== 'workspace-only' ? 'export' : 'fetch';
          record.error = {
            code: 'JOB_INTERRUPTED',
            message: '服务上次未正常结束，任务已中断；可从已完成处继续',
            retryable: true,
            stage: record.errorPhase,
          };
          record.updatedAt = new Date().toISOString();
          record.finishedAt = record.updatedAt;
          this.save(record);
          interruptedIds.push(record.id);
        }
        records.push(record);
      } catch {
        /* 损坏的任务记录跳过，不影响服务启动 */
      }
    }
    records.sort((a, b) => b.createdAt.localeCompare(a.createdAt));
    return { records, interruptedIds };
  }

  exists(id: string): boolean {
    return existsSync(join(this.jobsDir, `${id}.json`));
  }
}
