import * as vscode from 'vscode';
import * as path from 'node:path';
import * as fs from 'node:fs/promises';

/** 保存ファイルの中身を解釈できない。reset() で退避して作り直せる */
export class BrokenListError extends Error {
  constructor(
    label: string,
    readonly file: string
  ) {
    super(`${label}のファイルが壊れています。${file}`);
  }
}
/**
 * パスの一覧を拡張機能の保存フォルダの JSON に保存して表示するビューの土台。
 * globalState は短い間隔で書き込むと古い値に巻き戻ることがあるため使わない。
 * 他のウィンドウでの変更を取りこぼさないよう、書き込む直前と表示のたびに読み直す
 */
export abstract class PathListTree<T extends { path: string }> implements vscode.TreeDataProvider<T>, vscode.Disposable {
  private readonly changed = new vscode.EventEmitter<undefined>();
  readonly onDidChangeTreeData = this.changed.event;
  private readonly items = new vscode.EventEmitter<string[]>();
  /** 追加・解除された項目を通知する */
  readonly onDidChangeItems = this.items.event;
  private readonly status = new vscode.EventEmitter<unknown>();
  /** 保存ファイルを読めないとエラーを、読めると undefined を通知する */
  readonly onDidChangeStatus = this.status.event;
  protected list: string[] = [];
  /** 読み書きを1件ずつ順に行い、書き込み中の読み直しで古い一覧に戻らないようにする */
  private queue = Promise.resolve();
  constructor(
    /** エラー文などに使う一覧の名前 */
    readonly label: string,
    private readonly file: string
  ) {}
  abstract getTreeItem(item: T): vscode.TreeItem;
  abstract getChildren(item?: T): Promise<T[]>;
  /** 保存ファイルがまだ無いときの一覧 */
  protected initial(): string[] {
    return [];
  }
  /** 登録順に並んだ一覧 */
  get all(): string[] {
    return [...this.list];
  }
  has(target: string): boolean {
    return this.list.includes(path.resolve(target));
  }
  load(): Promise<void> {
    return this.enqueue(async () => void this.apply(await this.read(), false));
  }
  /** 変化した項目を返す */
  update(change: (list: string[]) => string[]): Promise<string[]> {
    return this.enqueue(async () => {
      const before = await this.read(),
        after = change(before);
      if (after.length !== before.length || after.some((b, i) => b !== before[i])) await this.write(after);
      return this.apply(after, true);
    });
  }
  /** 壊れた保存ファイルを別名で残し、空の一覧から始め直す。退避先のパスを返す */
  reset(): Promise<string> {
    return this.enqueue(async () => {
      const backup = `${this.file}.${Date.now()}.bak`;
      await fs.rename(this.file, backup);
      await this.write([]);
      this.status.fire(undefined);
      this.apply([], true);
      return backup;
    });
  }
  private enqueue<R>(task: () => Promise<R>): Promise<R> {
    const run = this.queue.then(task);
    this.queue = run.then(
      () => undefined,
      () => undefined
    );
    return run;
  }
  /** 表示中の一覧と比べて変化した項目を通知する */
  private apply(after: string[], refresh: boolean): string[] {
    const before = this.list;
    this.list = after;
    const diff = [...before.filter(b => !after.includes(b)), ...after.filter(b => !before.includes(b))];
    if (diff.length) this.items.fire(diff);
    if (refresh && (diff.length || after.some((b, i) => b !== before[i]))) this.refresh();
    return diff;
  }
  private async read(): Promise<string[]> {
    try {
      const list = await this.parse();
      this.status.fire(undefined);
      return list;
    } catch (error) {
      this.status.fire(error);
      throw error;
    }
  }
  private async parse(): Promise<string[]> {
    let text: string;
    try {
      text = await fs.readFile(this.file, 'utf8');
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
      return this.initial();
    }
    let value: unknown;
    try {
      value = JSON.parse(text);
    } catch {
      throw new BrokenListError(this.label, this.file);
    }
    if (!Array.isArray(value) || value.some(v => typeof v !== 'string')) throw new BrokenListError(this.label, this.file);
    return value as string[];
  }
  private async write(list: string[]): Promise<void> {
    await fs.mkdir(path.dirname(this.file), { recursive: true });
    // 書き込み途中のファイルを他のウィンドウが読まないよう、別名で書いてから置き換える
    const temporary = `${this.file}.${process.pid}.tmp`;
    await fs.writeFile(temporary, JSON.stringify(list, undefined, 2));
    await fs.rename(temporary, this.file);
  }
  refresh(): void {
    this.changed.fire(undefined);
  }
  dispose(): void {
    this.changed.dispose();
    this.items.dispose();
    this.status.dispose();
  }
}
