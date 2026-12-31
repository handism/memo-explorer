import * as vscode from 'vscode';
import * as path from 'node:path';
import * as fs from 'node:fs/promises';
import { homePath, moveBookmarks, workspaceName } from './core';
import { PathListTree } from './pathListTree';

export interface Workspace {
  /** フォルダ、または .code-workspace ファイルの絶対パス */
  path: string;
  /** このウィンドウで開いている */
  current: boolean;
  /** 別のウィンドウで開いている。VS Code は同じものを2つのウィンドウで開けないため、このウィンドウでは切り替えられない */
  elsewhere: boolean;
  /** 移動・削除などで見つからない。勝手に外さず、利用者が解除できるよう残しておく */
  missing: boolean;
}
/** このウィンドウで開いているワークスペース。リモートや未保存のワークスペースはパスで開き直せないため対象外 */
export function currentWorkspace(): string | undefined {
  const { workspaceFile, workspaceFolders } = vscode.workspace;
  const uri = workspaceFile ?? workspaceFolders?.[0]?.uri;
  return uri?.scheme === 'file' ? uri.fsPath : undefined;
}
/** 登録したワークスペースの一覧。メモの保存先とは関係なく、PC共通で1つだけ持つ */
export class WorkspaceTree extends PathListTree<Workspace> implements vscode.TreeDragAndDropController<Workspace> {
  private static readonly mime = 'application/vnd.code.tree.memoexplorer.workspaces';
  readonly dragMimeTypes = [WorkspaceTree.mime];
  readonly dropMimeTypes = [WorkspaceTree.mime];
  constructor(
    file: string,
    /** 別のウィンドウで開いているワークスペース */
    private readonly others: () => Promise<Set<string>>,
    /** ドロップでの書き込みの失敗を知らせる */
    private readonly report?: (error: unknown) => void
  ) {
    super('ワークスペース', file);
  }
  handleDrag(sources: readonly Workspace[], data: vscode.DataTransfer): void {
    data.set(WorkspaceTree.mime, new vscode.DataTransferItem(sources.map(w => w.path)));
  }
  async handleDrop(target: Workspace | undefined, data: vscode.DataTransfer): Promise<void> {
    const sources = data.get(WorkspaceTree.mime)?.value as string[] | undefined;
    if (!sources?.length) return;
    try {
      await this.update(list => moveBookmarks(list, sources, target?.path));
    } catch (error) {
      this.report?.(error);
    }
  }
  getTreeItem(workspace: Workspace): vscode.TreeItem {
    const item = new vscode.TreeItem(workspaceName(workspace.path), vscode.TreeItemCollapsibleState.None);
    const folder = homePath(path.dirname(workspace.path));
    item.id = workspace.path;
    item.description = workspace.missing
      ? '見つかりません'
      : workspace.current
        ? `現在 — ${folder}`
        : workspace.elsewhere
          ? `別のウィンドウ — ${folder}`
          : folder;
    item.tooltip = workspace.missing
      ? `${workspace.path}（名前の変更・移動・削除されたため見つかりません）`
      : workspace.elsewhere
        ? `${workspace.path}（別のウィンドウで開いています）`
        : workspace.path;
    item.contextValue = workspace.missing
      ? 'memoWorkspace.missing'
      : workspace.current
        ? 'memoWorkspace.current'
        : workspace.elsewhere
          ? 'memoWorkspace.elsewhere'
          : 'memoWorkspace';
    item.iconPath = new vscode.ThemeIcon(
      workspace.missing
        ? 'warning'
        : workspace.current
          ? 'check'
          : workspace.elsewhere
            ? 'multiple-windows'
            : workspace.path.endsWith('.code-workspace')
              ? 'layers'
              : 'folder'
    );
    // 開いているものを開き直すとウィンドウが読み直されるため、クリックしても何もしない
    if (!workspace.missing && !workspace.current)
      item.command = { command: 'memo.openWorkspace', title: 'ワークスペースを開く', arguments: [workspace] };
    return item;
  }
  async getChildren(workspace?: Workspace): Promise<Workspace[]> {
    if (workspace) return [];
    // 読めなければ onDidChangeStatus で知らせ、最後に読めた一覧を表示し続ける
    await this.load().catch(() => undefined);
    const current = currentWorkspace(),
      others = await this.others();
    return Promise.all(
      this.list.map(async target => ({
        path: target,
        current: target === current,
        elsewhere: target !== current && others.has(target),
        missing: !(await fs.stat(target).catch(() => undefined))
      }))
    );
  }
}
