import * as vscode from 'vscode';
import * as assert from 'node:assert/strict';
import * as fs from 'node:fs/promises';
import * as path from 'node:path';
import { MemoTree, BookmarkTree, BrokenListError, Bookmark, WorkspaceTree, Workspace } from '../src/extension';
import { formatDate, Entry } from '../src/core';

async function waitFor(check: () => boolean | Promise<boolean>, description: string) {
  const deadline = Date.now() + 12000;
  while (Date.now() < deadline) {
    if (await check()) return;
    await new Promise(resolve => setTimeout(resolve, 100));
  }
  throw new Error(`Timed out: ${description}`);
}
export async function run(): Promise<void> {
  assert.ok(process.env.MEMO_TEST_ROOT, 'isolated test root required');
  // ファイル監視やエディタと同じ形（Windows ではドライブレターが小文字）に揃えて比較する
  const root = vscode.Uri.file(process.env.MEMO_TEST_ROOT).fsPath;
  const ext = vscode.extensions.getExtension('local-tools.memo-explorer');
  assert.ok(ext);
  const api = (await ext.activate()) as {
    tree: MemoTree;
    view: vscode.TreeView<Entry>;
    dragAndDrop: vscode.TreeDragAndDropController<Entry>;
    bookmarks: BookmarkTree;
    bookmarkView: vscode.TreeView<Bookmark>;
    workspaces: WorkspaceTree;
    workspaceView: vscode.TreeView<Workspace>;
  };
  assert.equal(api.tree.store?.root, path.join(root, 'notes'));
  assert.ok((await fs.stat(api.tree.store.root)).isDirectory());
  const commands = await vscode.commands.getCommands();
  for (const id of [
    'createFile',
    'createDaily',
    'createFolder',
    'refresh',
    'search',
    'searchText',
    'searchTag',
    'generateMetadata',
    'clearMetadata',
    'rename',
    'delete',
    'reveal',
    'settings',
    'bookmark',
    'unbookmark',
    'showInTree',
    'switchWorkspace',
    'addCurrentWorkspace',
    'addWorkspace',
    'openWorkspace',
    'openWorkspaceInNewWindow',
    'removeWorkspace'
  ])
    assert.ok(commands.includes(`memo.${id}`));
  const keybindings = (ext.packageJSON as { contributes: { keybindings: { command: string }[] } }).contributes.keybindings;
  for (const id of [
    'memo.createDaily',
    'memo.createFile',
    'memo.search',
    'memo.searchText',
    'memo.switchWorkspace',
    'memoExplorer.files.focus'
  ])
    assert.ok(
      keybindings.some(k => k.command === id),
      id
    );
  assert.ok(commands.includes('memoExplorer.files.focus'));
  let refreshes = 0;
  const subscription = api.tree.onDidChangeTreeData(() => refreshes++);
  try {
    await vscode.commands.executeCommand('memo.createDaily');
    const daily = path.join(api.tree.store.root, `${formatDate(new Date(), 'YYYY-MM-DD')}.md`);
    assert.equal(vscode.window.activeTextEditor?.document.uri.fsPath, daily);
    assert.ok((await fs.readFile(daily, 'utf8')).startsWith('# '));
    await fs.writeFile(daily, 'Do not replace this');
    await vscode.commands.executeCommand('memo.createDaily');
    assert.equal(await fs.readFile(daily, 'utf8'), 'Do not replace this');
    await vscode.workspace.getConfiguration('memoExplorer').update('dailyFolder', '日記/Daily', vscode.ConfigurationTarget.Global);
    await vscode.commands.executeCommand('memo.createDaily');
    const nestedDaily = path.join(api.tree.store.root, '日記', 'Daily', `${formatDate(new Date(), 'YYYY-MM-DD')}.md`);
    assert.equal(vscode.window.activeTextEditor?.document.uri.fsPath, nestedDaily);
    assert.ok((await fs.readFile(nestedDaily, 'utf8')).startsWith('# '));
    await vscode.workspace.getConfiguration('memoExplorer').update('dateFormat', 'YYYY/MM/YYYY-MM-DD', vscode.ConfigurationTarget.Global);
    await vscode.commands.executeCommand('memo.createDaily');
    const now = new Date();
    const tokenDaily = path.join(
      api.tree.store.root,
      '日記',
      'Daily',
      formatDate(now, 'YYYY'),
      formatDate(now, 'MM'),
      `${formatDate(now, 'YYYY-MM-DD')}.md`
    );
    assert.equal(vscode.window.activeTextEditor?.document.uri.fsPath, tokenDaily);
    assert.ok((await fs.readFile(tokenDaily, 'utf8')).startsWith(`# ${formatDate(now, 'YYYY/MM/YYYY-MM-DD')}`));
    await vscode.workspace.getConfiguration('memoExplorer').update('dateFormat', undefined, vscode.ConfigurationTarget.Global);
    await vscode.workspace.getConfiguration('memoExplorer').update('defaultExtension', 'txt', vscode.ConfigurationTarget.Global);
    await waitFor(() => api.tree.store?.defaultExtension === '.txt', 'extension reconfiguration');
    await vscode.commands.executeCommand('memo.createDaily');
    assert.equal(vscode.window.activeTextEditor?.document.uri.fsPath, nestedDaily.replace(/\.md$/, '.txt'));
    await vscode.workspace.getConfiguration('memoExplorer').update('defaultExtension', undefined, vscode.ConfigurationTarget.Global);
    await waitFor(() => api.tree.store?.defaultExtension === '.md', 'extension restored');
    await vscode.workspace.getConfiguration('memoExplorer').update('dailyFolder', undefined, vscode.ConfigurationTarget.Global);
    await vscode.commands.executeCommand('memoExplorer.files.focus');
    await waitFor(() => api.view.visible, 'tree view visible');
    await vscode.commands.executeCommand('vscode.open', vscode.Uri.file(nestedDaily));
    await waitFor(() => api.view.selection[0]?.path === nestedDaily, 'auto reveal of active editor');
    assert.equal(api.tree.getParent(api.view.selection[0])?.path, path.dirname(nestedDaily));
    const baseline = refreshes;
    const nested = path.join(api.tree.store.root, 'external');
    await fs.mkdir(nested);
    await fs.writeFile(path.join(nested, 'external.txt'), 'external');
    await waitFor(() => refreshes > baseline, 'external creation watcher');
    const folder = (await api.tree.getChildren()).find(e => e.name === 'external');
    assert.ok(folder?.directory);
    const children = await api.tree.getChildren(folder);
    assert.equal(children[0].name, 'external.txt');
    const item = api.tree.getTreeItem(children[0]);
    assert.equal(item.iconPath, undefined, 'file icon theme applies via resourceUri');
    await vscode.commands.executeCommand(item.command!.command, ...(item.command!.arguments! as unknown[]));
    assert.equal(vscode.window.activeTextEditor?.document.uri.fsPath, children[0].path);
    await new Promise(resolve => setTimeout(resolve, 400));
    let before = refreshes;
    await fs.writeFile(children[0].path, 'changed outside');
    await new Promise(resolve => setTimeout(resolve, 700));
    assert.equal(refreshes, before, 'content changes do not refresh the tree');
    before = refreshes;
    await fs.unlink(children[0].path);
    await waitFor(() => refreshes > before, 'external delete watcher');
    assert.equal((await api.tree.getChildren(folder)).length, 0);
    await new Promise(resolve => setTimeout(resolve, 400));
    before = refreshes;
    await fs.mkdir(path.join(api.tree.store.root, '.obsidian'));
    await fs.writeFile(path.join(api.tree.store.root, '.obsidian', 'workspace.json'), '{}');
    await new Promise(resolve => setTimeout(resolve, 700));
    assert.equal(refreshes, before, 'hidden folder changes do not refresh the tree');
    let refreshed: (Entry | undefined)[] = [];
    const partial = api.tree.onDidChangeTreeData(e => refreshed.push(e));
    try {
      await fs.writeFile(path.join(nested, 'partial.md'), 'partial');
      await waitFor(() => refreshed.length > 0, 'partial refresh watcher');
      assert.deepEqual(refreshed, [folder], 'only the changed folder is refreshed');
      refreshed = [];
    } finally {
      partial.dispose();
    }
    await fs.unlink(path.join(nested, 'partial.md'));
    const target = path.join(api.tree.store.root, 'target');
    await fs.mkdir(target);
    const first = path.join(api.tree.store.root, 'first.md'),
      second = path.join(nested, 'second.md');
    await fs.writeFile(first, 'first');
    await fs.writeFile(second, 'second');
    const entry = (p: string, directory = false) => ({ path: p, name: path.basename(p), directory });
    const drop = async (sources: ReturnType<typeof entry>[], destination?: ReturnType<typeof entry>) => {
      const data = new vscode.DataTransfer();
      await api.dragAndDrop.handleDrag!(sources, data, new vscode.CancellationTokenSource().token);
      await api.dragAndDrop.handleDrop!(destination, data, new vscode.CancellationTokenSource().token);
    };
    await drop([entry(first), entry(second)], entry(target, true));
    assert.equal(await fs.readFile(path.join(target, 'first.md'), 'utf8'), 'first');
    assert.equal(await fs.readFile(path.join(target, 'second.md'), 'utf8'), 'second');
    await assert.rejects(fs.access(first));
    await assert.rejects(fs.access(second));
    await drop([entry(target, true)], entry(path.join(target, 'first.md')));
    assert.ok((await fs.stat(target)).isDirectory(), 'folder not moved into itself');
    await drop([entry(path.join(target, 'first.md'))]);
    assert.equal(await fs.readFile(first, 'utf8'), 'first');
    await drop([entry(target, true)], entry(nested, true));
    assert.equal(await fs.readFile(path.join(nested, 'target', 'second.md'), 'utf8'), 'second');
    const outside = path.join(root, 'outside');
    await fs.mkdir(outside);
    await fs.writeFile(path.join(outside, 'dropped.md'), 'dropped');
    const external = new vscode.DataTransfer();
    external.set('text/uri-list', new vscode.DataTransferItem(`${vscode.Uri.file(path.join(outside, 'dropped.md')).toString()}\r\n`));
    await api.dragAndDrop.handleDrop!(entry(nested, true), external, new vscode.CancellationTokenSource().token);
    assert.equal(await fs.readFile(path.join(nested, 'dropped.md'), 'utf8'), 'dropped', 'external drop copies into the folder');
    assert.equal(await fs.readFile(path.join(outside, 'dropped.md'), 'utf8'), 'dropped', 'external source is kept');
    const project = path.join(outside, 'project');
    await fs.mkdir(path.join(project, '.git'), { recursive: true });
    await fs.writeFile(path.join(project, '.git', 'HEAD'), 'ref');
    await fs.writeFile(path.join(project, 'readme.md'), 'readme');
    await fs.writeFile(path.join(project, 'logo.png'), 'png');
    const folderDrop = new vscode.DataTransfer();
    folderDrop.set('text/uri-list', new vscode.DataTransferItem(vscode.Uri.file(project).toString()));
    await api.dragAndDrop.handleDrop!(undefined, folderDrop, new vscode.CancellationTokenSource().token);
    assert.equal(await fs.readFile(path.join(api.tree.store.root, 'project', 'readme.md'), 'utf8'), 'readme');
    assert.deepEqual(await fs.readdir(path.join(api.tree.store.root, 'project')), ['readme.md'], 'only notes are copied from folders');
    const marks = async () => (await api.bookmarks.getChildren()).map(b => [path.relative(api.tree.store!.root, b.path), b.missing]);
    const memo = path.join(api.tree.store.root, 'memo.md'),
      moved = path.join(nested, 'renamed.md');
    await fs.writeFile(memo, 'memo');
    await vscode.commands.executeCommand('memo.bookmark', entry(memo), [entry(memo), entry(nested, true)]);
    assert.deepEqual(await marks(), [
      ['memo.md', false],
      ['external', false]
    ]);
    assert.equal(api.tree.getTreeItem(api.tree.entry(memo, false)).contextValue, 'memoFile.bookmarked');
    assert.equal(api.tree.getTreeItem(api.tree.entry(first, false)).contextValue, 'memoFile');
    await vscode.commands.executeCommand('memo.bookmark', entry(memo));
    assert.equal((await marks()).length, 2, 'no duplicate bookmarks');
    await drop([entry(memo)], entry(nested, true));
    const rename = new vscode.WorkspaceEdit();
    rename.renameFile(vscode.Uri.file(path.join(nested, 'memo.md')), vscode.Uri.file(moved));
    assert.ok(await vscode.workspace.applyEdit(rename));
    await waitFor(async () => (await marks())[0]?.[0] === path.join('external', 'renamed.md'), 'bookmark follows move and rename');
    const parent = path.join(api.tree.store.root, 'parent');
    await fs.mkdir(parent);
    await drop([entry(nested, true)], entry(parent, true));
    await waitFor(
      async () =>
        JSON.stringify(await marks()) ===
        JSON.stringify([
          [path.join('parent', 'external', 'renamed.md'), false],
          [path.join('parent', 'external'), false]
        ]),
      'bookmarks inside a moved folder follow it'
    );
    const relocated = path.join(parent, 'external', 'renamed.md');
    await fs.unlink(relocated);
    await waitFor(async () => (await marks())[0]?.[1] === true, 'externally deleted bookmark shown as missing');
    const [missing] = await api.bookmarks.getChildren();
    assert.equal(api.bookmarks.getTreeItem(missing).contextValue, 'memoBookmark.missing');
    await vscode.commands.executeCommand('memo.unbookmark', missing);
    assert.deepEqual(await marks(), [[path.join('parent', 'external'), false]]);
    // ファイル監視による読み直しが reveal の途中に重なっても選択される（macOS の CI で起きていた）
    const getChildren = api.tree.getChildren.bind(api.tree);
    let interrupted = 0;
    api.tree.getChildren = async (e?: Entry) => {
      const children = await getChildren(e);
      if (interrupted++ < 3) api.tree.refresh();
      return children;
    };
    try {
      await vscode.commands.executeCommand('memo.showInTree', (await api.bookmarks.getChildren())[0]);
    } finally {
      api.tree.getChildren = getChildren;
    }
    assert.equal(api.view.selection[0]?.path, path.join(parent, 'external'), 'bookmarked folder revealed in tree');
    const [one, two, three] = ['one.md', 'two.md', 'three.md'].map(n => path.join(api.tree.store!.root, n));
    for (const file of [one, two, three]) await fs.writeFile(file, path.basename(file));
    await vscode.commands.executeCommand('memo.bookmark', entry(one), [entry(one), entry(two), entry(three)]);
    const reorder = async (sources: string[], target?: string) => {
      const children = await api.bookmarks.getChildren();
      const find = (p: string) => children.find(b => b.path === p)!;
      const data = new vscode.DataTransfer();
      api.bookmarks.handleDrag(sources.map(find), data);
      await api.bookmarks.handleDrop(target === undefined ? undefined : find(target), data);
    };
    await reorder([one], three);
    assert.deepEqual(await marks(), [
      [path.join('parent', 'external'), false],
      ['two.md', false],
      ['three.md', false],
      ['one.md', false]
    ]);
    await reorder([three], path.join(parent, 'external'));
    await reorder([two]);
    assert.deepEqual(await marks(), [
      ['three.md', false],
      [path.join('parent', 'external'), false],
      ['one.md', false],
      ['two.md', false]
    ]);
    // コマンドパレットからの解除は、エディタで開いているブックマーク済みのメモを対象にする
    await vscode.commands.executeCommand('vscode.open', vscode.Uri.file(one));
    await vscode.commands.executeCommand('memo.unbookmark');
    assert.deepEqual(
      (await marks()).map(m => m[0]),
      ['three.md', path.join('parent', 'external'), 'two.md']
    );
    // メモツリーからドロップすると、ドロップ先の前に追加される
    const fromTree = new vscode.DataTransfer();
    await api.dragAndDrop.handleDrag!([entry(one)], fromTree, new vscode.CancellationTokenSource().token);
    await api.bookmarks.handleDrop(
      (await api.bookmarks.getChildren()).find(b => b.path === path.join(parent, 'external')),
      fromTree
    );
    assert.deepEqual(
      (await marks()).map(m => m[0]),
      ['three.md', 'one.md', path.join('parent', 'external'), 'two.md'],
      'dropped from the memo tree'
    );
    const kept = api.bookmarks.all;
    const saved = path.join(root, 'user-data', 'User', 'globalStorage', 'local-tools.memo-explorer', 'bookmarks.json');
    assert.deepEqual(JSON.parse(await fs.readFile(saved, 'utf8')), kept, 'bookmarks are saved to a file');
    // 壊れた保存ファイルはビュー上に表示し、最後に読めた一覧を残す
    await fs.writeFile(saved, '{');
    await api.bookmarks.getChildren();
    await waitFor(() => !!api.bookmarkView.message?.includes(saved), 'broken bookmark file shown in the view');
    assert.deepEqual(api.bookmarks.all, kept);
    await fs.writeFile(saved, JSON.stringify(kept));
    await api.bookmarks.getChildren();
    await waitFor(() => api.bookmarkView.message === undefined, 'message cleared after the file is fixed');
    // v1.1 までの globalState からの引き継ぎと、壊れたファイルの退避
    const legacyFile = path.join(root, 'legacy', 'bookmarks.json');
    const legacy = new BookmarkTree(legacyFile, { get: () => [memo], keys: () => [], update: () => Promise.resolve() });
    try {
      await legacy.load();
      assert.deepEqual(legacy.all, [memo], 'legacy bookmarks are migrated');
      await legacy.update(list => [...list, one]);
      assert.deepEqual(JSON.parse(await fs.readFile(legacyFile, 'utf8')), [memo, one], 'migrated bookmarks are written to the file');
      await fs.writeFile(legacyFile, '["not closed"');
      await assert.rejects(legacy.load(), BrokenListError);
      await assert.rejects(
        legacy.update(list => list),
        BrokenListError
      );
      const backup = await legacy.reset();
      assert.equal(await fs.readFile(backup, 'utf8'), '["not closed"', 'broken file is kept');
      assert.deepEqual(JSON.parse(await fs.readFile(legacyFile, 'utf8')), []);
      assert.deepEqual(legacy.all, []);
    } finally {
      legacy.dispose();
    }
    const storage = path.join(root, 'user-data', 'User', 'globalStorage', 'local-tools.memo-explorer', 'workspaces.json');
    const alpha = path.join(root, 'alpha'),
      beta = path.join(root, 'beta.code-workspace'),
      gone = path.join(root, 'gone');
    await fs.mkdir(alpha);
    await fs.writeFile(beta, '{"folders":[]}');
    assert.deepEqual(await api.workspaces.getChildren(), [], 'no workspaces at first');
    await api.workspaces.update(() => [alpha, beta, gone]);
    assert.deepEqual(JSON.parse(await fs.readFile(storage, 'utf8')), [alpha, beta, gone], 'workspaces are saved to a file');
    const [folderItem, fileItem, missingItem] = await api.workspaces.getChildren();
    assert.deepEqual([folderItem.missing, fileItem.missing, missingItem.missing], [false, false, true]);
    const alphaItem = api.workspaces.getTreeItem(folderItem);
    assert.equal(alphaItem.command?.command, 'memo.openWorkspace');
    assert.equal(alphaItem.contextValue, 'memoWorkspace');
    assert.equal(api.workspaces.getTreeItem(fileItem).label, 'beta', 'workspace file extension is omitted');
    assert.equal(api.workspaces.getTreeItem(missingItem).command, undefined, 'missing workspace cannot be opened');
    const currentItem = api.workspaces.getTreeItem({ ...folderItem, current: true });
    assert.equal(currentItem.command, undefined, 'current workspace is not reopened');
    assert.equal(currentItem.contextValue, 'memoWorkspace.current');
    // 別のウィンドウの代わりに、動いている親プロセスの名前で記録する
    const record = path.join(path.dirname(storage), 'windows', String(process.ppid));
    let updates = 0;
    const updated = api.workspaces.onDidChangeTreeData(() => updates++);
    await fs.writeFile(record, alpha);
    await waitFor(() => updates > 0, 'view refreshed when another window opens');
    const [elsewhere] = await api.workspaces.getChildren();
    assert.equal(elsewhere.elsewhere, true);
    assert.equal(api.workspaces.getTreeItem(elsewhere).contextValue, 'memoWorkspace.elsewhere');
    updates = 0;
    await fs.unlink(record);
    await waitFor(() => updates > 0, 'view refreshed when another window closes');
    updated.dispose();
    assert.equal((await api.workspaces.getChildren())[0].elsewhere, false);
    const order = new vscode.DataTransfer();
    api.workspaces.handleDrag([missingItem], order);
    await api.workspaces.handleDrop(folderItem, order);
    assert.deepEqual(api.workspaces.all, [gone, alpha, beta], 'workspaces reorder by drag and drop');
    await vscode.commands.executeCommand('memo.removeWorkspace', missingItem);
    assert.deepEqual(api.workspaces.all, [alpha, beta]);
    await vscode.commands.executeCommand('memo.removeWorkspace', folderItem, [folderItem, fileItem]);
    assert.deepEqual(JSON.parse(await fs.readFile(storage, 'utf8')), [], 'selected workspaces are removed together');
    assert.ok((await fs.stat(alpha)).isDirectory(), 'removing a workspace keeps the folder');
    const switched = path.join(root, 'other-notes');
    await vscode.workspace.getConfiguration('memoExplorer').update('storagePath', switched, vscode.ConfigurationTarget.Global);
    await waitFor(() => api.tree.store?.root === switched, 'storage reconfiguration');
    assert.deepEqual(await api.tree.getChildren(), []);
    assert.deepEqual(await api.bookmarks.getChildren(), [], 'bookmarks of another storage are hidden');
    assert.deepEqual(api.bookmarks.all, kept, 'but kept for when the storage is switched back');
    await new Promise(resolve => setTimeout(resolve, 500));
    before = refreshes;
    await fs.writeFile(path.join(switched, 'new.md'), 'new');
    await waitFor(() => refreshes > before, 'new storage watcher');
    assert.equal((await api.tree.getChildren())[0].name, 'new.md');
    await new Promise(resolve => setTimeout(resolve, 400));
    before = refreshes;
    await fs.writeFile(path.join(root, 'notes', 'old.md'), 'old root');
    await new Promise(resolve => setTimeout(resolve, 700));
    assert.equal(refreshes, before, 'old watcher disposed');
    console.log(
      'PASS integration: activation, commands, keybindings, daily preservation, daily folder, daily date folders, daily extension, auto reveal, file icons, hierarchy, editor opening, drag and drop move, external create/delete, no refresh on change, storage switch, watcher disposal, hidden folder ignore, partial refresh, external drop copy, external folder drop filtering, bookmarks, bookmark reorder, bookmark drop from tree, broken bookmark file, legacy bookmark migration, workspace list'
    );
  } finally {
    subscription.dispose();
  }
}
