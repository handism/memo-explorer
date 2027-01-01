import * as path from 'node:path';
import * as fs from 'node:fs/promises';
import * as os from 'node:os';
import { rmSync } from 'node:fs';

function alive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === 'EPERM';
  }
}
/** OS が起動した時刻（ミリ秒）。取得を許可されない環境では 0 を返し、どの記録も起動前のものとみなさない */
function bootTime(): number {
  try {
    return Date.now() - os.uptime() * 1000;
  } catch {
    return 0;
  }
}
/** 起動時刻の計算の誤差（uptime は秒単位の環境がある）で、使用中の記録を消さないための余裕（ミリ秒） */
const bootMargin = 10_000;
/**
 * どのワークスペースがどのウィンドウで開かれているかの記録。拡張機能からは他のウィンドウを調べられないため、
 * ウィンドウごとに、拡張機能ホストのプロセスIDを名前にしたファイルへ開いているパスを書いて共有する
 */
export class OpenWindows {
  constructor(
    readonly folder: string,
    private readonly pid = process.pid,
    private readonly booted = bootTime
  ) {}
  /** このウィンドウで開いているものを記録する */
  async record(target: string | undefined): Promise<void> {
    await fs.mkdir(this.folder, { recursive: true });
    if (target) await fs.writeFile(path.join(this.folder, String(this.pid)), target);
  }
  /** 他のウィンドウで開いているもの。異常終了などで残った記録は消す */
  async others(): Promise<Set<string>> {
    const found = new Set<string>(),
      oldest = this.booted() - bootMargin;
    for (const name of await fs.readdir(this.folder).catch((): string[] => [])) {
      const pid = Number(name);
      if (!Number.isInteger(pid) || pid <= 0 || pid === this.pid) continue;
      const file = path.join(this.folder, name);
      // OS の再起動をまたいで残った記録は、同じプロセスIDを無関係なプロセスが使っていることがある
      const stat = await fs.stat(file).catch(() => undefined);
      if (!stat) continue;
      if (stat.mtimeMs < oldest || !alive(pid)) await fs.rm(file, { force: true }).catch(() => undefined);
      else {
        // 読む直前に閉じられたウィンドウの記録は無いものとして扱う
        const target = await fs.readFile(file, 'utf8').catch(() => '');
        if (target) found.add(target);
      }
    }
    return found;
  }
  /** ウィンドウを閉じるときは非同期の処理を待ってもらえないことがあるため、同期で消す */
  dispose(): void {
    rmSync(path.join(this.folder, String(this.pid)), { force: true });
  }
}
