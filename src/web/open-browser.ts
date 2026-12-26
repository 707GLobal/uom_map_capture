/**
 * 仅在交互式 CLI 成功监听后调用一次。打开失败不能影响本地服务，
 * URL 始终由终端打印作为回退。spawn 可注入以便测试断言。
 */
import { spawn, type SpawnOptions } from 'node:child_process';

export type BrowserSpawn = (
  command: string,
  args: readonly string[],
  options: SpawnOptions,
) => { on?: (event: string, listener: (...args: unknown[]) => void) => unknown; unref?: () => void };

export function openBrowser(url: string, spawnImpl: BrowserSpawn = spawn as unknown as BrowserSpawn): boolean {
  try {
    let command: string;
    let args: string[];
    if (process.platform === 'win32') {
      command = 'cmd.exe';
      args = ['/d', '/c', 'start', '', url];
    } else if (process.platform === 'darwin') {
      command = 'open';
      args = [url];
    } else {
      command = 'xdg-open';
      args = [url];
    }
    const child = spawnImpl(command, args, { detached: true, stdio: 'ignore', windowsHide: true });
    // 异步 spawn 失败（例如 xdg-open 不存在）转为空监听，避免未处理 error 事件。
    child?.on?.('error', () => undefined);
    child?.unref?.();
    return true;
  } catch {
    return false;
  }
}
