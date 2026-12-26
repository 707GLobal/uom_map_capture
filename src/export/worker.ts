/**
 * 导出 worker：CPU 密集的瓦片渲染、ZIP 写入与读回校验都离开 HTTP 事件循环。
 * 输入通过 workerData 传入；进度通过 parentPort 回传。
 */
import { parentPort, workerData } from 'node:worker_threads';
import { AppError } from '../core/errors.ts';
import { acquireLease, openWorkspace, releaseLease } from '../core/workspace.ts';
import { exportDronePack, type DronePackProgress } from './drone-pack.ts';
import { exportMbtiles } from './mbtiles.ts';

interface WorkData {
  op: 'drone-pack' | 'mbtiles';
  workspacePath: string;
  outputPath: string;
  options: Record<string, unknown>;
}

function report(message: unknown): void {
  parentPort?.postMessage(message);
}

async function run(): Promise<void> {
  const data = workerData as WorkData;
  const db = openWorkspace(data.workspacePath);
  const owner = `uomcap-export:${process.pid}:${globalThis.crypto.randomUUID()}`;
  let leased = false;
  try {
    acquireLease(db, owner);
    leased = true;
    report({ type: 'progress', phase: 'exporting', scanned: 0, planned: 0, tilesDone: 0, bytesWritten: 0 });
    if (data.op === 'drone-pack') {
      const result = exportDronePack(
        db,
        data.outputPath,
        {
          ...(data.options as unknown as Parameters<typeof exportDronePack>[2]),
          overwrite: false,
          onProgress: (progress: DronePackProgress) => {
            report({
              type: 'progress',
              phase: progress.phase,
              scanned: progress.scanned,
              planned: progress.planned,
              tilesDone: progress.tilesDone,
              bytesWritten: progress.bytesWritten,
              verifyDone: progress.verifyDone,
              verifyTotal: progress.verifyTotal,
            });
          },
        },
      );
      report({ type: 'done', op: data.op, result });
    } else {
      const result = exportMbtiles(db, data.outputPath, {
        maxZoom: Number(data.options.maxZoom ?? 14),
        name: typeof data.options.name === 'string' ? data.options.name : undefined,
        overwrite: false,
        onProgress: (progress) => {
          report({
            type: 'progress',
            phase: 'exporting',
            scanned: progress.scanned,
            planned: 0,
            tilesDone: progress.tiles,
            bytesWritten: 0,
          });
        },
      });
      report({ type: 'done', op: data.op, result });
    }
  } catch (error) {
    const payload =
      error instanceof AppError
        ? { code: error.code, message: error.message, retryable: error.retryable, stage: error.stage }
        : {
            code: 'EXPORT_FAILED',
            message: error instanceof Error ? error.message : String(error),
            retryable: true,
            stage: 'exporting',
          };
    report({ type: 'error', error: payload });
  } finally {
    if (leased) {
      try {
        releaseLease(db, owner);
      } catch {
        /* ignore */
      }
    }
    db.close();
  }
}

void run();
