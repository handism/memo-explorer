import * as vscode from 'vscode';
import * as path from 'node:path';
import * as fs from 'node:fs/promises';
import { Entry, inside, insertBookmarks, moveBookmarks } from './core';
import { memoMime } from './memoTree';
import { PathListTree } from './pathListTree';

export interface Bookmark {
  path: string;
  directory: boolean;
  /** 外部での名前変更・削除などで見つからない。勝手に外さず、利用者が解除できるよう残しておく */
  missing: boolean;
}
export class BookmarkTree extends PathListTree<Bookmark> implements vscode.TreeDragAndDropController<Bookmark> {
  /** v1.1 までの保存場所。ファイルがまだ無いときだけ引き継ぐ */
  private static readonly legacyKey = 'bookmarks';
  private static readonly mime = 'application/vnd.code.tree.memoexplorer.bookmarks';
  readonly dragMimeTypes = [BookmarkTree.mime];
  /** 並べ替えのほか、メモツリーからドロップされた項目を追加する */
  readonly dropMimeTypes = [BookmarkTree.mime, memoMime];
  /** 表示する保存先。保存先を切り替えても、以前の保存先のブックマークは消さずに残す */
  root?: string;
  constructor(
    file: string,
    private readonly legacy?: vscode.Memento,
    /** ドロップでの書き込みの失敗を知らせる */
    private readonly report?: (error: unknown) => void
  ) {
    super('ブックマーク', file);
  }
  protected override initial(): string[] {
    return this.legacy?.get<string[]>(BookmarkTree.legacyKey, []) ?? [];
  }
  handleDrag(sources: readonly Bookmark[], data: vscode.DataTransfer): void {
    data.set(BookmarkTree.mime, new vscode.DataTransferItem(sources.map(b => b.path)));
  }
  /**
   * ブックマーク同士の並べ替えと、メモツリーからの追加。ドロップ先の位置へ入れ、空白部分へのドロップは末尾へ移す。
   * メモツリーからの項目は、既にブックマーク済みでもドロップ先の前に入れる
   */
  async handleDrop(target: Bookmark | undefined, data: vscode.DataTransfer): Promise<void> {
    const added = (data.get(memoMime)?.value as Entry[] | undefined)?.map(e => e.path) ?? [];
    const sources = data.get(BookmarkTree.mime)?.value as string[] | undefined;
    if (!added.length && !sources?.length) return;
    try {
      await this.update(list => (added.length ? insertBookmarks(list, added, target?.path) : moveBookmarks(list, sources!, target?.path)));
    } catch (error) {
      this.report?.(error);
    }
  }
  getTreeItem(bookmark: Bookmark): vscode.TreeItem {
    const relative = this.root ? path.relative(this.root, bookmark.path) : bookmark.path,
      folder = path.dirname(relative);
    const item = new vscode.TreeItem(path.basename(bookmark.path), vscode.TreeItemCollapsibleState.None);
    item.id = bookmark.path;
    item.resourceUri = vscode.Uri.file(bookmark.path);
    item.description = bookmark.missing ? '見つかりません' : folder === '.' ? undefined : folder;
    item.tooltip = bookmark.missing ? `${relative}（名前の変更・移動・削除されたため見つかりません）` : relative;
    item.contextValue = bookmark.missing ? 'memoBookmark.missing' : bookmark.directory ? 'memoBookmark.folder' : 'memoBookmark.file';
    if (bookmark.missing) item.iconPath = new vscode.ThemeIcon('warning');
    else if (bookmark.directory) {
      item.iconPath = vscode.ThemeIcon.Folder;
      item.command = { command: 'memo.showInTree', title: 'ツリーで表示', arguments: [bookmark] };
    } else item.command = { command: 'vscode.open', title: 'メモを開く', arguments: [item.resourceUri, { preview: false }] };
    return item;
  }
  async getChildren(bookmark?: Bookmark): Promise<Bookmark[]> {
    const root = this.root;
    if (bookmark || !root) return [];
    // 読めなければ onDidChangeStatus で知らせ、最後に読めた一覧を表示し続ける
    await this.load().catch(() => undefined);
    return Promise.all(
      this.list
        .filter(target => target !== root && inside(root, target))
        .map(async target => {
          const stat = await fs.lstat(target).catch(() => undefined);
          return { path: target, directory: !!stat?.isDirectory(), missing: !stat };
        })
    );
  }
}
