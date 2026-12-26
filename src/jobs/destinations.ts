/**
 * 输出根目录注册表。浏览器只能提交服务端签发的 destinationId，
 * 不能把任意本地路径直接交给后端写入；自定义目录只来自原生目录选择框。
 */
import { execFile } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import {
  accessSync,
  constants,
  existsSync,
  mkdirSync,
  readFileSync,
  renameSync,
  statSync,
  writeFileSync,
} from 'node:fs';
import { basename, join, resolve } from 'node:path';
import { promisify } from 'node:util';
import { AppError } from '../core/errors.ts';

export interface Destination {
  id: string;
  name: string;
  path: string;
  isDefault: boolean;
  addedAt: string;
}

export type DirectoryPicker = () => Promise<string | null>;

export class DestinationRegistry {
  readonly dataDir: string;
  readonly defaultPath: string;
  private readonly file: string;
  private readonly picker: DirectoryPicker;
  private items: Destination[] = [];

  constructor(options: { dataDir: string; picker?: DirectoryPicker }) {
    this.dataDir = resolve(options.dataDir);
    this.defaultPath = join(this.dataDir, 'exports');
    this.file = join(this.dataDir, 'destinations.json');
    this.picker = options.picker ?? nativePickDirectory;
    mkdirSync(this.defaultPath, { recursive: true });
    const defaultItem: Destination = {
      id: 'default',
      name: '默认导出目录',
      path: this.defaultPath,
      isDefault: true,
      addedAt: new Date().toISOString(),
    };
    this.items = [defaultItem];
    if (existsSync(this.file)) {
      try {
        const parsed = JSON.parse(readFileSync(this.file, 'utf8')) as { items?: Destination[] };
        for (const item of parsed.items ?? []) {
          if (!item || item.isDefault || item.id === 'default' || typeof item.path !== 'string') continue;
          if (this.isUsable(item.path)) this.items.push({ ...item, path: resolve(item.path), isDefault: false });
        }
      } catch {
        /* 损坏的注册表不影响默认目录 */
      }
    }
  }

  list(): (Destination & { available: boolean })[] {
    return this.items.map((item) => ({ ...item, available: this.isUsable(item.path) }));
  }

  get(id: string): Destination & { available: boolean } {
    const item = this.items.find((entry) => entry.id === id);
    if (!item) {
      throw new AppError('DESTINATION_NOT_FOUND', '保存位置不可用，请重新选择目录', {
        field: 'destinationId',
        status: 400,
      });
    }
    if (!this.isUsable(item.path)) {
      throw new AppError('DESTINATION_NOT_WRITABLE', '保存目录不存在或不可写，请重新选择', {
        field: 'destinationId',
        status: 400,
      });
    }
    return { ...item, path: resolve(item.path), available: true };
  }

  async pick(): Promise<Destination> {
    let selected: string | null;
    try {
      selected = await this.picker();
    } catch (error) {
      throw new AppError(
        'DIRECTORY_PICKER_FAILED',
        `无法打开目录选择窗口：${error instanceof Error ? error.message : String(error)}`,
        { status: 500, retryable: true },
      );
    }
    if (!selected) {
      throw new AppError('DIRECTORY_PICKER_CANCELLED', '未选择目录', { status: 409 });
    }
    const path = resolve(selected);
    if (!this.isUsable(path)) {
      throw new AppError('DESTINATION_NOT_WRITABLE', '所选目录不存在或不可写', { status: 400 });
    }
    const existing = this.items.find((item) => resolve(item.path) === path);
    if (existing) return { ...existing };
    const item: Destination = {
      id: randomUUID(),
      name: basename(path) || path,
      path,
      isDefault: false,
      addedAt: new Date().toISOString(),
    };
    this.items.push(item);
    this.save();
    return { ...item };
  }

  private isUsable(path: string): boolean {
    try {
      const fine = statSync(path);
      if (!fine.isDirectory()) return false;
      accessSync(path, constants.W_OK);
      return true;
    } catch {
      return false;
    }
  }

  private save(): void {
    const temporary = `${this.file}.${process.pid}.tmp`;
    writeFileSync(
      temporary,
      JSON.stringify({ items: this.items.filter((item) => !item.isDefault) }, null, 2),
      'utf8',
    );
    renameSync(temporary, this.file);
  }
}

async function nativePickDirectory(): Promise<string | null> {
  const execFileAsync = promisify(execFile);
  if (process.platform === 'win32') {
    const script = [
      'Add-Type -AssemblyName System.Windows.Forms',
      '$d = New-Object System.Windows.Forms.FolderBrowserDialog',
      "$d.Description = '选择 UOM 离线包保存位置'",
      '$d.ShowNewFolderButton = $true',
      'if ($d.ShowDialog() -eq [System.Windows.Forms.DialogResult]::OK) {',
      '  [Console]::OutputEncoding = [System.Text.Encoding]::UTF8',
      '  [Console]::Out.Write($d.SelectedPath)',
      '}',
    ].join('; ');
    const { stdout } = await execFileAsync(
      'powershell.exe',
      ['-NoProfile', '-STA', '-Command', script],
      { timeout: 10 * 60 * 1000, windowsHide: false, encoding: 'utf8', maxBuffer: 1024 * 1024 },
    );
    return stdout.trim() || null;
  }
  if (process.platform === 'darwin') {
    try {
      const { stdout } = await execFileAsync('osascript', ['-e', 'POSIX path of (choose folder with prompt "选择 UOM 离线包保存位置")'], {
        timeout: 10 * 60 * 1000,
        encoding: 'utf8',
      });
      return stdout.trim() || null;
    } catch (error) {
      if (String(error).includes('User canceled')) return null;
      throw error;
    }
  }
  try {
    const { stdout } = await execFileAsync('zenity', ['--file-selection', '--directory', '--title=选择 UOM 离线包保存位置'], {
      timeout: 10 * 60 * 1000,
      encoding: 'utf8',
    });
    return stdout.trim() || null;
  } catch (error) {
    if ((error as { code?: number }).code === 1) return null;
    throw error;
  }
}
