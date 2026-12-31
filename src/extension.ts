import * as vscode from 'vscode';
import * as path from 'node:path';
import * as fs from 'node:fs/promises';
import {
  MemoStore,
  Entry,
  ExistsError,
  topLevel,
  storagePath,
  notePath,
  validateName,
  checkedName,
  dailyPath,
  dailyContent,
  folderSegments,
  hiddenRename,
  message,
  addBookmarks,
  removeBookmarks,
  renameBookmarks,
  homePath,
  workspaceName
} from './core';
import { MemoTree, MemoDragAndDrop } from './memoTree';
import { BookmarkTree } from './bookmarkTree';
import { PathListTree, BrokenListError } from './pathListTree';
import { OpenWindows } from './openWindows';
import { WorkspaceTree, Workspace, currentWorkspace } from './workspaceTree';
import { searchText, unreadableItem } from './searchText';
import { FoundationModel, CancelledError } from './foundationModel';
import {
  splitFrontmatter,
  existingKeys,
  createMetadata,
  mergeFrontmatter,
  frontmatterBlock,
  addMetadataToFile,
  clearMetadataFromFile,
  fileBulkTask,
  fileClearTask,
  readNotes,
  groupNotes,
  markdown,
  Skip,
  ClearSkip
} from './metadata';

export { MemoTree, MemoDragAndDrop } from './memoTree';
export { BookmarkTree, Bookmark } from './bookmarkTree';
export { BrokenListError } from './pathListTree';
export { WorkspaceTree, Workspace } from './workspaceTree';

/** 設定値の解釈に失敗したとき、どの設定が原因かをエラー文に添える */
function setting<T>(key: string, parse: () => T): T {
  try {
    return parse();
  } catch (error) {
    throw new Error(`設定 memoExplorer.${key} が不正です。${message(error)}`, { cause: error });
  }
}

export async function activate(context: vscode.ExtensionContext) {
  const tree = new MemoTree();
  const output = vscode.window.createOutputChannel('Memo Explorer');
  const report = (error: unknown) => {
    output.appendLine(message(error));
    void vscode.window.showErrorMessage(`Memo Explorer: ${message(error)}`);
  };
  const bookmarks = new BookmarkTree(path.join(context.globalStorageUri.fsPath, 'bookmarks.json'), context.globalState, report);
  tree.bookmarked = target => bookmarks.has(target);
  // メモツリーの右クリックメニュー（追加／解除）を追従させる
  context.subscriptions.push(bookmarks.onDidChangeItems(targets => targets.forEach(t => tree.refreshItem(t))));
  const updateBookmarks = (change: (list: string[]) => string[]) => bookmarks.update(change);
  let watcher: vscode.FileSystemWatcher | undefined;
  let generation = 0;
  let timer: ReturnType<typeof setTimeout> | undefined;
  let ready: Promise<void>;
  /** 保存先のファイルの作成・削除。全文検索が使い回すファイル一覧を捨てる合図にする */
  const filesChanged = new vscode.EventEmitter<void>();
  const config = () => vscode.workspace.getConfiguration('memoExplorer');
  const dragAndDrop = new MemoDragAndDrop(tree, () => ready, report);
  const view = vscode.window.createTreeView('memoExplorer.files', {
    treeDataProvider: tree,
    showCollapseAll: true,
    canSelectMany: true,
    dragAndDropController: dragAndDrop
  });
  const bookmarkView = vscode.window.createTreeView('memoExplorer.bookmarks', {
    treeDataProvider: bookmarks,
    canSelectMany: true,
    dragAndDropController: bookmarks
  });
  const windows = new OpenWindows(vscode.Uri.joinPath(context.globalStorageUri, 'windows').fsPath);
  // 記録できなくても、別のウィンドウで開いていることを表示できないだけなので起動は続ける
  await windows.record(currentWorkspace()).catch((error: unknown) => output.appendLine(message(error)));
  const workspaces = new WorkspaceTree(path.join(context.globalStorageUri.fsPath, 'workspaces.json'), () => windows.others(), report);
  const workspaceView = vscode.window.createTreeView('memoExplorer.workspaces', {
    treeDataProvider: workspaces,
    canSelectMany: true,
    dragAndDropController: workspaces
  });
  // ツリーの読み込みエラーは展開のたびに起き得るため、ダイアログではなくビュー上に表示する
  let failure: string | undefined;
  context.subscriptions.push(
    tree.onDidChangeStatus(error => {
      if (error === failure) return;
      if (error) output.appendLine(error);
      if (error || failure) view.message = error && `読み込めない項目があります。${error}`;
      failure = error;
    })
  );
  // 保存ファイルを読めないときは、ビュー上に表示し、壊れていれば退避して作り直せるようにする
  const recover = async (list: PathListTree<{ path: string }>, error: BrokenListError) => {
    const answer = await vscode.window.showErrorMessage(
      `Memo Explorer: ${error.message}`,
      { detail: `壊れたファイルは別名で残し、空の${list.label}から始め直します。` },
      '退避して作り直す'
    );
    if (answer !== '退避して作り直す') return;
    const backup = await list.reset();
    void vscode.window.showInformationMessage(`壊れた${list.label}のファイルを退避しました。${backup}`);
  };
  const showStatus = <T extends { path: string }>(list: PathListTree<T>, listView: vscode.TreeView<T>) => {
    let shown: string | undefined;
    return list.onDidChangeStatus(error => {
      const text = error === undefined ? undefined : message(error);
      if (text === shown) return;
      shown = text;
      listView.message = text && `${list.label}を読み込めません。${text}`;
      if (!text) return;
      output.appendLine(text);
      if (error instanceof BrokenListError) recover(list, error).catch(report);
    });
  };
  context.subscriptions.push(showStatus(bookmarks, bookmarkView), showStatus(workspaces, workspaceView));
  await bookmarks.load().catch(() => undefined);
  async function configure(): Promise<void> {
    const current = ++generation;
    watcher?.dispose();
    watcher = undefined;
    clearTimeout(timer);
    failure = undefined;
    tree.store = undefined;
    tree.refresh();
    bookmarks.root = undefined;
    bookmarks.refresh();
    view.message = '保存先を読み込み中…';
    try {
      // Windows ではファイル監視やエディタから届くパスのドライブレターが小文字になるため、
      // 同じ形に揃えておかないとツリーの項目と照合できない
      const store = new MemoStore(
        vscode.Uri.file(storagePath(config().get<string>('storagePath', '~/Documents/memo'))).fsPath,
        config().get<string>('defaultExtension', '.md')
      );
      await store.initialize();
      if (current !== generation) return;
      tree.store = store;
      bookmarks.root = store.root;
      bookmarks.refresh();
      view.description = store.root;
      view.message = undefined;
      watcher = vscode.workspace.createFileSystemWatcher(new vscode.RelativePattern(vscode.Uri.file(store.root), '**/*'));
      // 変化のあったフォルダだけを読み直す。.obsidian などの隠しフォルダ配下は一覧に出ないため無視する
      const folders = new Set<string>();
      const refresh = (uri: vscode.Uri) => {
        if (store.ignored(uri.fsPath)) return;
        filesChanged.fire();
        folders.add(path.dirname(uri.fsPath));
        clearTimeout(timer);
        timer = setTimeout(() => {
          for (const folder of folders) tree.refreshFolder(folder);
          folders.clear();
          // 外部で消えた・戻ってきたブックマークの表示を更新する
          bookmarks.refresh();
        }, 100);
      };
      watcher.onDidCreate(refresh);
      watcher.onDidDelete(refresh);
      tree.refresh();
      reveal();
    } catch (error) {
      if (current !== generation) return;
      view.message = `保存先を開けません。設定を確認して再読み込みしてください。${message(error)}`;
      report(error);
    }
  }
  /** reveal の途中でツリーが読み直されると、エラーにならず選択もされないまま終わるため、読み直しと重ならなくなるまでやり直す */
  async function revealEntry(target: string, directory: boolean, options: { select: boolean; focus: boolean; expand?: boolean }) {
    for (let attempt = 0; attempt < 3; attempt++) {
      let changed = false;
      const listener = tree.onDidChangeTreeData(() => (changed = true));
      try {
        await view.reveal(tree.entry(target, directory), options);
      } finally {
        listener.dispose();
      }
      if (!changed) return;
    }
  }
  let revealing = Promise.resolve();
  function reveal(editor = vscode.window.activeTextEditor): void {
    const store = tree.store,
      uri = editor?.document.uri;
    if (!store || !view.visible || uri?.scheme !== 'file' || !store.listed(uri.fsPath) || !config().get<boolean>('autoReveal', true))
      return;
    const target = uri.fsPath;
    revealing = revealing
      .then(async () => {
        // シンボリックリンク配下のメモはツリーに出ないため、表示を試みずに終える
        if (tree.store === store && (await store.visible(target))) await revealEntry(target, false, { select: true, focus: false });
      })
      .then(undefined, () => undefined);
  }
  const open = async (target: string, selection?: vscode.Range) =>
    vscode.window.showTextDocument(await vscode.workspace.openTextDocument(vscode.Uri.file(target)), { preview: false, selection });
  const command = <A extends unknown[]>(id: string, handler: (...args: A) => Promise<unknown>) => {
    context.subscriptions.push(
      vscode.commands.registerCommand(id, async (...args: A) => {
        try {
          return await handler(...args);
        } catch (error) {
          report(error);
        }
      })
    );
  };
  /** メモの保存先を使うコマンド */
  const register = (id: string, handler: (store: MemoStore, entry?: Entry, entries?: Entry[]) => Promise<unknown>) =>
    command(id, async (entry?: Entry, entries?: Entry[]) => {
      await ready;
      const store = tree.store;
      if (!store) throw new Error('保存先の設定を確認してください。');
      return handler(store, entry, entries);
    });
  /** 右クリックした項目が複数選択に含まれていれば選択全体を、含まれていなければその項目だけを対象にする */
  const picked = <T extends { path: string }>(argument: T, all?: T[]) => (all?.some(e => e.path === argument.path) ? all : [argument]);
  /** コマンドパレットから実行したときは、エディタで開いているメモを対象にする */
  const activeNote = (store: MemoStore) => {
    const uri = vscode.window.activeTextEditor?.document.uri;
    return uri?.scheme === 'file' && store.listed(uri.fsPath) ? uri.fsPath : undefined;
  };
  /**
   * コマンドパレットから実行したときの対象。ツリーの選択はフォーカスを外しても残り、
   * 意図しない項目を操作しかねないため、エディタで開いているメモを優先する
   */
  const fallback = (store: MemoStore): Entry[] => {
    const active = activeNote(store);
    return active ? [tree.entry(active, false)] : [...view.selection];
  };
  /** 引数がなければツリーの選択を使い、ファイルが選ばれていればそのフォルダに作る */
  const directory = (store: MemoStore, argument?: Entry) => {
    const entry = argument ?? view.selection[0];
    return !entry ? store.root : entry.directory ? entry.path : path.dirname(entry.path);
  };
  async function choose(store: MemoStore, entry?: Entry): Promise<Entry | undefined> {
    if (entry) return entry;
    // 一覧の取得を待たずに開き、取得中はビジー表示にする
    const unreadable: string[] = [];
    const items = store
      .allFiles(store.root, folder => unreadable.push(folder))
      .then((files): (vscode.QuickPickItem & { entry?: Entry })[] => [
        ...files.map(e => ({ label: e.name, description: path.relative(store.root, e.path), entry: e })),
        ...(unreadable.length ? [unreadableItem(store, unreadable)] : [])
      ]);
    return (await vscode.window.showQuickPick(items, { placeHolder: 'メモファイル名を入力', matchOnDescription: true }))?.entry;
  }
  register('memo.createFile', async (store, entry) => {
    const name = await vscode.window.showInputBox({
      prompt: '新規メモのファイル名（/ 区切りでサブフォルダも作成）',
      placeHolder: 'アイデア.md または ideas/アイデア.md',
      validateInput: value => {
        try {
          notePath(value, store.defaultExtension);
          return undefined;
        } catch (error) {
          return message(error);
        }
      }
    });
    if (name === undefined) return;
    const { folders, name: file } = notePath(name, store.defaultExtension);
    let target: string;
    try {
      target = await store.createFile(await store.ensureFolder(folders, directory(store, entry)), file);
    } catch (error) {
      if (!(error instanceof ExistsError) || !(await fs.lstat(error.target).catch(() => undefined))?.isFile()) throw error;
      tree.refresh();
      if ((await vscode.window.showWarningMessage(`同名のメモ${error.message}`, '既存のメモを開く')) === '既存のメモを開く')
        await open(error.target);
      return;
    }
    tree.refresh();
    await open(target);
  });
  register('memo.createFolder', async (store, entry) => {
    const name = await vscode.window.showInputBox({ prompt: '新規フォルダ名', validateInput: validateName });
    if (name === undefined) return;
    await store.createFolder(directory(store, entry), name);
    tree.refresh();
  });
  register('memo.createDaily', async store => {
    const now = new Date(),
      format = config().get<string>('dateFormat', 'YYYY-MM-DD');
    const { folders, title } = setting('dateFormat', () => dailyPath(now, format));
    const base = setting('dailyFolder', () => folderSegments(config().get<string>('dailyFolder', '')));
    const folder = await store.ensureFolder([...base, ...folders]);
    const target = await store.createFile(
      folder,
      checkedName(title + store.defaultExtension),
      dailyContent(config().get<string>('dailyTemplate', ''), now, format, vscode.env.language),
      true
    );
    tree.refresh();
    await open(target);
  });
  register('memo.search', async store => {
    const entry = await choose(store);
    if (entry) await open(entry.path);
  });
  register('memo.searchText', async store => {
    const found = await searchText(store, filesChanged.event, report);
    if (found) await open(found.target, found.range);
  });
  const model = new FoundationModel();
  // メニューの表示に使う。判定には数秒かかることがあるため、起動を待たせない
  void model.available().then(ok => vscode.commands.executeCommand('setContext', 'memoExplorer.metadataAvailable', ok));
  const skipLabels: Record<Skip, string> = {
    done: '付与済み（summary あり）',
    empty: '本文が空',
    keyless: '先頭の --- の間にキーがない',
    large: '2MB超',
    encoding: 'UTF-8 以外の文字コード',
    busy: 'エディタに未保存の変更あり',
    changed: '生成中に変更あり'
  };
  /** フォルダ配下のメモにまとめて付与する。既存の値は上書きせず、summary があるメモは付与済みとして飛ばす */
  async function generateFolder(store: MemoStore, folder: Entry): Promise<void> {
    const targets: Entry[] = [],
      skipped = new Map<Skip, number>(),
      failed: string[] = [];
    const relative = (entry: Entry) => path.relative(store.root, entry.path);
    const log = (entry: Entry, text: string) => output.appendLine(`[メタデータ] ${relative(entry)}: ${text}`);
    const skip = (entry: Entry, reason: Skip) => {
      skipped.set(reason, (skipped.get(reason) ?? 0) + 1);
      log(entry, `スキップ（${skipLabels[reason]}）`);
    };
    const fail = (entry: Entry, error: unknown) => {
      failed.push(relative(entry));
      log(entry, `失敗 ${message(error)}`);
    };
    // 読めないサブフォルダは失敗として数え、残りのメモを処理する
    const unreadable = (target: string, error: unknown) => fail({ path: target, name: path.basename(target), directory: true }, error);
    const files = (await store.allFiles(folder.path, unreadable)).filter(e => markdown(e.name, store.defaultExtension));
    // 生成に時間がかかるため、先に対象を数えて確認する
    await vscode.window.withProgress({ location: vscode.ProgressLocation.Notification, title: 'メモを確認中…' }, async () => {
      for (const entry of files) {
        try {
          const task = await fileBulkTask(entry.path);
          if (task === 'generate') targets.push(entry);
          else skip(entry, task);
        } catch (error) {
          fail(entry, error);
        }
      }
    });
    const summary = () =>
      [
        ...[...skipped].map(([reason, count]) => `スキップ（${skipLabels[reason]}）: ${count}件`),
        ...(failed.length ? [`確認できなかった項目（詳細は出力パネル）: ${failed.length}件`] : [])
      ].join('\n');
    if (!targets.length) {
      void vscode.window.showInformationMessage(`「${folder.name}」に付与するメモはありません。`, { detail: summary() });
      return;
    }
    const minutes = Math.max(1, Math.round((targets.length * 5) / 60));
    const answer = await vscode.window.showWarningMessage(
      `「${folder.name}」の${targets.length}件のメモにメタデータを付与しますか？`,
      {
        modal: true,
        detail: `1件に数秒かかります（目安 約${minutes}分）。既存の値は上書きせず、保存まで行います。途中でキャンセルできます。${summary() && '\n\n' + summary()}`
      },
      '付与する'
    );
    if (answer !== '付与する') return;
    let added = 0,
      cancelled = false;
    await vscode.window.withProgress(
      { location: vscode.ProgressLocation.Notification, title: 'メタデータを付与中', cancellable: true },
      async (progress, token) => {
        const abort = new AbortController();
        token.onCancellationRequested(() => abort.abort());
        for (const [index, entry] of targets.entries()) {
          if (token.isCancellationRequested) break;
          progress.report({ message: `${index + 1}/${targets.length} ${relative(entry)}`, increment: 100 / targets.length });
          // エディタで編集中のメモは、ディスクに書くと未保存の変更と食い違うため飛ばす
          const busy = () => vscode.workspace.textDocuments.some(d => d.isDirty && d.uri.scheme === 'file' && d.uri.fsPath === entry.path);
          try {
            await store.assertInside(entry.path);
            const result = await addMetadataToFile(
              entry.path,
              body => createMetadata(request => model.respond(request, abort.signal), path.parse(entry.name).name, body),
              busy
            );
            if (result === 'generate') {
              added++;
              log(entry, '付与');
            } else skip(entry, result);
          } catch (error) {
            if (error instanceof CancelledError) break;
            fail(entry, error);
          }
        }
        cancelled = token.isCancellationRequested;
      }
    );
    const skippedCount = [...skipped.values()].reduce((a, b) => a + b, 0);
    const text = `${cancelled ? 'キャンセルしました。' : ''}メタデータを${added}件に付与しました。${skippedCount ? `スキップ ${skippedCount}件。` : ''}${failed.length ? `失敗 ${failed.length}件。` : ''}`;
    const show = failed.length
      ? vscode.window.showWarningMessage(text, '詳細を表示')
      : vscode.window.showInformationMessage(text, '詳細を表示');
    void show.then(choice => choice && output.show());
  }
  register('memo.generateMetadata', async (store, argument) => {
    const entry = await choose(store, argument ?? fallback(store)[0]);
    if (!entry) return;
    if (!(await model.available()))
      throw new Error(
        'Apple Foundation Models を利用できません。Apple Intelligence 対応の macOS で、ターミナルの fm license で利用規約に同意してください。'
      );
    await store.assertInside(entry.path);
    if (entry.directory) return generateFolder(store, entry);
    const document = await vscode.workspace.openTextDocument(vscode.Uri.file(entry.path));
    await vscode.window.showTextDocument(document, { preview: false });
    const { yaml, body } = splitFrontmatter(document.getText());
    const existing = existingKeys(yaml);
    let overwrite = false;
    if (existing.length) {
      const answer = await vscode.window.showWarningMessage(
        `${existing.join('、')} は既にあります。`,
        { modal: true, detail: 'tags は既存のタグに足します。振り直すときは先に「メタデータを消去」を実行してください。' },
        '上書きする',
        '空の項目だけ追加'
      );
      if (!answer) return;
      overwrite = answer === '上書きする';
    }
    const version = document.version;
    let metadata;
    try {
      metadata = await vscode.window.withProgress(
        { location: vscode.ProgressLocation.Notification, title: `「${entry.name}」のメタデータを生成中…`, cancellable: true },
        (_, token) => {
          const abort = new AbortController();
          token.onCancellationRequested(() => abort.abort());
          return createMetadata(request => model.respond(request, abort.signal), path.parse(entry.name).name, body);
        }
      );
    } catch (error) {
      if (error instanceof CancelledError) return;
      throw error;
    }
    // 生成中に編集されると位置がずれるため、反映せずにやり直してもらう
    if (document.isClosed || document.version !== version)
      throw new Error('生成中にメモが変更されたため反映しませんでした。もう一度実行してください。');
    const current = splitFrontmatter(document.getText());
    const block = frontmatterBlock(
      mergeFrontmatter(current.yaml, metadata, overwrite),
      document.eol === vscode.EndOfLine.CRLF ? '\r\n' : '\n'
    );
    const edit = new vscode.WorkspaceEdit();
    edit.replace(document.uri, new vscode.Range(document.positionAt(0), document.positionAt(current.end)), block);
    if (!(await vscode.workspace.applyEdit(edit))) throw new Error('メタデータを書き込めませんでした。');
    void vscode.window.showInformationMessage('メタデータを追加しました。内容を確認して保存してください。');
  });
  const clearSkipLabels: Record<ClearSkip, string> = {
    none: 'フロントマターなし',
    invalid: 'キーと値の形式として読めない',
    large: '2MB超',
    encoding: 'UTF-8 以外の文字コード',
    busy: 'エディタに未保存の変更あり'
  };
  /** フォルダ配下のメモのフロントマターを --- ごとまとめて消去して保存する */
  async function clearFolder(store: MemoStore, folder: Entry): Promise<void> {
    const targets: Entry[] = [],
      skipped = new Map<ClearSkip, number>(),
      failed: string[] = [];
    const relative = (entry: Entry) => path.relative(store.root, entry.path);
    const log = (entry: Entry, text: string) => output.appendLine(`[メタデータ消去] ${relative(entry)}: ${text}`);
    const skip = (entry: Entry, reason: ClearSkip) => {
      skipped.set(reason, (skipped.get(reason) ?? 0) + 1);
      log(entry, `スキップ（${clearSkipLabels[reason]}）`);
    };
    const fail = (entry: Entry, error: unknown) => {
      failed.push(relative(entry));
      log(entry, `失敗 ${message(error)}`);
    };
    // 読めないサブフォルダは失敗として数え、残りのメモを処理する
    const unreadable = (target: string, error: unknown) => fail({ path: target, name: path.basename(target), directory: true }, error);
    const files = (await store.allFiles(folder.path, unreadable)).filter(e => markdown(e.name, store.defaultExtension));
    await vscode.window.withProgress({ location: vscode.ProgressLocation.Notification, title: 'メモを確認中…' }, async () => {
      for (const entry of files) {
        try {
          const task = await fileClearTask(entry.path);
          if (task === 'clear') targets.push(entry);
          else skip(entry, task);
        } catch (error) {
          fail(entry, error);
        }
      }
    });
    // フロントマターのないメモ以外で、消去の対象から外れたもの
    const excluded = [
      ...[...skipped]
        .filter(([reason]) => reason !== 'none')
        .map(([reason, count]) => `スキップ（${clearSkipLabels[reason]}）: ${count}件`),
      ...(failed.length ? [`確認できなかった項目（詳細は出力パネル）: ${failed.length}件`] : [])
    ];
    if (!targets.length) {
      void vscode.window.showInformationMessage(
        `「${folder.name}」に消去するフロントマターはありません。${excluded.length ? excluded.join('、') + '。' : ''}`
      );
      return;
    }
    const answer = await vscode.window.showWarningMessage(
      `「${folder.name}」の${targets.length}件のメモからフロントマターを消去しますか？`,
      {
        modal: true,
        detail: [
          'フロントマターを --- ごと消して保存します。tags・summary 以外のキー（手書きの値や旧版で自動付与した値を含む）もすべて消えます。',
          ...(excluded.length ? ['', ...excluded] : [])
        ].join('\n')
      },
      '消去する'
    );
    if (answer !== '消去する') return;
    let cleared = 0;
    await vscode.window.withProgress(
      { location: vscode.ProgressLocation.Notification, title: 'メタデータを消去中', cancellable: true },
      async (progress, token) => {
        for (const [index, entry] of targets.entries()) {
          if (token.isCancellationRequested) break;
          progress.report({ message: `${index + 1}/${targets.length} ${relative(entry)}`, increment: 100 / targets.length });
          const busy = () => vscode.workspace.textDocuments.some(d => d.isDirty && d.uri.scheme === 'file' && d.uri.fsPath === entry.path);
          try {
            await store.assertInside(entry.path);
            const result = await clearMetadataFromFile(entry.path, busy);
            if (result === 'cleared') {
              cleared++;
              log(entry, '消去');
            } else skip(entry, result);
          } catch (error) {
            fail(entry, error);
          }
        }
      }
    );
    const skippedCount = [...skipped.values()].reduce((a, b) => a + b, 0) - (skipped.get('none') ?? 0);
    const text = `フロントマターを${cleared}件から消去しました。${skippedCount ? `スキップ ${skippedCount}件。` : ''}${failed.length ? `失敗 ${failed.length}件。` : ''}`;
    const show = failed.length
      ? vscode.window.showWarningMessage(text, '詳細を表示')
      : vscode.window.showInformationMessage(text, '詳細を表示');
    void show.then(choice => choice && output.show());
  }
  register('memo.clearMetadata', async (store, argument) => {
    const entry = await choose(store, argument ?? fallback(store)[0]);
    if (!entry) return;
    await store.assertInside(entry.path);
    if (entry.directory) return clearFolder(store, entry);
    // 単体は保存せずにエディタへ反映し、確認と取り消しをできるようにする
    const document = await vscode.workspace.openTextDocument(vscode.Uri.file(entry.path));
    await vscode.window.showTextDocument(document, { preview: false });
    const { yaml, end } = splitFrontmatter(document.getText());
    if (yaml === undefined) {
      void vscode.window.showInformationMessage('消去するフロントマターはありません。');
      return;
    }
    const edit = new vscode.WorkspaceEdit();
    edit.delete(document.uri, new vscode.Range(document.positionAt(0), document.positionAt(end)));
    if (!(await vscode.workspace.applyEdit(edit))) throw new Error('フロントマターを消去できませんでした。');
    void vscode.window.showInformationMessage('フロントマターを消去しました。内容を確認して保存してください。');
  });
  register('memo.searchTag', async store => {
    // 一覧の取得を待たずに開き、取得中はビジー表示にする
    const unreadable: string[] = [];
    const groups = store
      .allFiles(store.root, folder => unreadable.push(folder))
      .then(readNotes)
      .then(notes => groupNotes(notes));
    const items = groups.then((list): (vscode.QuickPickItem & { group?: (typeof list)[number] })[] => {
      const notes = unreadable.length ? [unreadableItem(store, unreadable)] : [];
      if (!list.length) return [{ label: 'タグのあるメモはありません' }, ...notes];
      return [...list.map(group => ({ label: `$(tag) ${group.name}`, description: `${group.notes.length}件`, group })), ...notes];
    });
    const picked = await vscode.window.showQuickPick(items, { placeHolder: 'タグを選択' });
    if (!picked?.group) return;
    const note = await vscode.window.showQuickPick(
      picked.group.notes.map(({ entry, metadata }) => ({
        label: metadata.title ?? path.parse(entry.name).name,
        description: path.relative(store.root, entry.path),
        detail: metadata.summary,
        entry
      })),
      { placeHolder: `${picked.label.replace(/^\$\([^)]*\) /, '')} のメモ`, matchOnDescription: true, matchOnDetail: true }
    );
    if (note) await open(note.entry.path);
  });
  register('memo.rename', async (store, argument) => {
    const entry = await choose(store, argument ?? fallback(store)[0]);
    if (!entry) return;
    let name = await vscode.window.showInputBox({ prompt: '新しい名前（拡張子を含む）', value: entry.name, validateInput: validateName });
    if (name === undefined || name === entry.name) return;
    const fixed = hiddenRename(name, entry.directory, store.defaultExtension);
    if (fixed) {
      const answer = await vscode.window.showWarningMessage(
        `「${name}」はメモ一覧に表示されない拡張子です。`,
        { modal: true, detail: `「${fixed}」に変更すると一覧に表示されます。` },
        `「${fixed}」に変更`,
        'このまま変更'
      );
      if (!answer) return;
      if (answer !== 'このまま変更') name = fixed;
      if (name === entry.name) return;
    }
    await store.assertInside(entry.path);
    const target = path.join(path.dirname(entry.path), checkedName(name));
    const edit = new vscode.WorkspaceEdit();
    edit.renameFile(vscode.Uri.file(entry.path), vscode.Uri.file(target), { overwrite: false });
    if (!(await vscode.workspace.applyEdit(edit))) throw new Error('名前を変更できませんでした。同名ファイルなどを確認してください。');
    tree.refresh();
  });
  register('memo.delete', async (store, argument, all) => {
    const targets = argument ? picked(argument, all) : fallback(store);
    if (!targets.length) {
      const entry = await choose(store);
      if (entry) targets.push(entry);
    }
    const entries = topLevel(targets);
    if (!entries.length) return;
    const [first] = entries;
    const prompt =
      entries.length === 1
        ? `「${first.name}」${first.directory ? 'とその内容' : ''}をゴミ箱へ移動しますか？`
        : `${entries.length}件の項目${entries.some(e => e.directory) ? '（フォルダはその内容も）' : ''}をゴミ箱へ移動しますか？`;
    const detail = entries.length === 1 ? undefined : entries.map(e => path.relative(store.root, e.path)).join('\n');
    const answer = await vscode.window.showWarningMessage(prompt, { modal: true, detail }, 'ゴミ箱へ移動');
    if (answer !== 'ゴミ箱へ移動') return;
    for (const entry of entries) {
      await store.assertInside(entry.path);
      if (path.resolve(entry.path) === store.root) throw new Error('保存先ルートは削除できません。');
    }
    try {
      for (const entry of entries) {
        await vscode.workspace.fs.delete(vscode.Uri.file(entry.path), { recursive: entry.directory, useTrash: true });
        await updateBookmarks(list => removeBookmarks(list, [entry.path]));
      }
    } finally {
      tree.refresh();
    }
  });
  register('memo.bookmark', async (store, argument, all) => {
    const targets = (argument ? picked(argument, all) : fallback(store)).map(e => e.path);
    if (!targets.length) {
      const entry = await choose(store);
      if (entry) targets.push(entry.path);
    }
    for (const target of targets) await store.assertInside(target);
    await updateBookmarks(list => addBookmarks(list, targets));
  });
  register('memo.unbookmark', async (store, argument, all) => {
    const active = activeNote(store);
    // ビューの選択はフォーカスを外しても残るため、コマンドパレットからはエディタで開いているメモを優先する
    const targets = argument
      ? picked(argument, all).map(e => e.path)
      : active && bookmarks.has(active)
        ? [active]
        : bookmarkView.selection.map(b => b.path);
    // 解除だけはファイルの有無を問わない。見つからなくなったブックマークも外せるようにする
    await updateBookmarks(list => list.filter(b => !targets.some(t => path.resolve(t) === b)));
  });
  register('memo.showInTree', async (store, argument) => {
    const target = (argument ?? bookmarkView.selection[0])?.path;
    if (!target) return;
    // リンクや隠しフォルダはツリーに出ないため、フォルダも表示されるものか確かめる
    const directory = !!(await fs.lstat(target).catch(() => undefined))?.isDirectory();
    if (!(await store.visible(target, directory))) throw new Error('この項目はツリーに表示されていません。');
    await vscode.commands.executeCommand('memoExplorer.files.focus');
    await revealEntry(target, directory, { select: true, focus: true, expand: directory });
  });
  register('memo.reveal', async (store, argument) => {
    const target = (argument ?? fallback(store)[0])?.path ?? store.root;
    await store.assertInside(target);
    await vscode.commands.executeCommand('revealFileInOS', vscode.Uri.file(target));
  });
  // ワークスペースの切り替えはメモの保存先に依存しないため、保存先を開けないときも使えるようにする
  const openWorkspace = async (target: string, forceNewWindow: boolean) => {
    if (!(await fs.stat(target).catch(() => undefined))) throw new Error(`ワークスペースが見つかりません。${target}`);
    // VS Code は開いている側のウィンドウへ移ろうとするだけで、このウィンドウは変わらない。無反応に見えないよう理由を知らせる
    if ((await windows.others()).has(target))
      void vscode.window.showInformationMessage(
        `「${workspaceName(target)}」は別のウィンドウで開いています。同じワークスペースを2つのウィンドウでは開けないため、ここで開くには先にそのウィンドウを閉じてください。`
      );
    await vscode.commands.executeCommand('vscode.openFolder', vscode.Uri.file(target), {
      forceNewWindow,
      forceReuseWindow: !forceNewWindow
    });
  };
  const addWorkspaces = (targets: string[]) => workspaces.update(list => addBookmarks(list, targets));
  command('memo.switchWorkspace', async () => {
    type Item = vscode.QuickPickItem & { run?: () => PromiseLike<unknown> };
    // 切り替え先を選ぶ画面なので、開いているものと見つからないものは出さない
    const items = workspaces.getChildren().then((list): Item[] => [
      ...list
        .filter(w => !w.current && !w.missing)
        .map(w => ({
          label: workspaceName(w.path),
          description: `${w.elsewhere ? '別のウィンドウ — ' : ''}${homePath(path.dirname(w.path))}`,
          run: () => openWorkspace(w.path, false)
        })),
      { label: '', kind: vscode.QuickPickItemKind.Separator },
      ...(list.some(w => w.current) || !currentWorkspace()
        ? []
        : [{ label: '$(add) 現在のワークスペースを登録', run: () => vscode.commands.executeCommand('memo.addCurrentWorkspace') }]),
      { label: '$(folder-opened) フォルダを選んで登録…', run: () => vscode.commands.executeCommand('memo.addWorkspace') },
      { label: '$(history) 最近使用した項目から開く…', run: () => vscode.commands.executeCommand('workbench.action.openRecent') }
    ]);
    const item = await vscode.window.showQuickPick(items, { placeHolder: '切り替えるワークスペースを選択', matchOnDescription: true });
    await item?.run?.();
  });
  command('memo.addCurrentWorkspace', async () => {
    const current = currentWorkspace();
    if (!current)
      throw new Error('登録できるワークスペースを開いていません。ローカルのフォルダか、保存済みのワークスペースを開いてください。');
    const added = await addWorkspaces([current]);
    void vscode.window.showInformationMessage(
      `「${workspaceName(current)}」${added.includes(current) ? 'を登録しました。' : 'は登録済みです。'}`
    );
  });
  command('memo.addWorkspace', async () => {
    // Windows・Linux ではファイルとフォルダを同時に選べず、フォルダの選択になる
    const uris = await vscode.window.showOpenDialog({
      title: '登録するワークスペースを選択',
      openLabel: '登録',
      canSelectFolders: true,
      canSelectFiles: process.platform === 'darwin',
      canSelectMany: true,
      filters: { ワークスペース: ['code-workspace'] }
    });
    if (uris?.length) await addWorkspaces(uris.map(u => u.fsPath));
  });
  command('memo.openWorkspace', async (workspace: Workspace) => openWorkspace(workspace.path, false));
  command('memo.openWorkspaceInNewWindow', async (workspace: Workspace) => openWorkspace(workspace.path, true));
  command('memo.removeWorkspace', async (workspace: Workspace, all?: Workspace[]) => {
    const targets = picked(workspace, all).map(w => w.path);
    await workspaces.update(list => list.filter(w => !targets.includes(w)));
  });
  // 他のウィンドウが開いた・閉じたときに表示を更新する
  const windowWatcher = vscode.workspace.createFileSystemWatcher(new vscode.RelativePattern(vscode.Uri.file(windows.folder), '*'));
  context.subscriptions.push(
    windows,
    windowWatcher,
    windowWatcher.onDidCreate(() => workspaces.refresh()),
    windowWatcher.onDidChange(() => workspaces.refresh()),
    windowWatcher.onDidDelete(() => workspaces.refresh()),
    workspaces,
    workspaceView,
    // 登録は全ウィンドウで共有するため、他のウィンドウから戻ったときに読み直す
    vscode.window.onDidChangeWindowState(state => {
      if (state.focused && workspaceView.visible) workspaces.refresh();
    })
  );
  context.subscriptions.push(
    tree,
    view,
    bookmarks,
    bookmarkView,
    output,
    filesChanged,
    vscode.commands.registerCommand('memo.refresh', () => {
      ready = configure();
      return ready;
    }),
    vscode.commands.registerCommand('memo.settings', () =>
      vscode.commands.executeCommand('workbench.action.openSettings', '@ext:local-tools.memo-explorer')
    ),
    vscode.window.onDidChangeActiveTextEditor(editor => reveal(editor)),
    // 名前の変更・ドラッグ&ドロップ（どちらも WorkspaceEdit）や、VS Code のエクスプローラーでの操作に追従する
    // 失敗するとブックマークが追従しないまま残るため、黙って捨てずに知らせる
    vscode.workspace.onDidRenameFiles(event =>
      updateBookmarks(list => event.files.reduce((l, f) => renameBookmarks(l, f.oldUri.fsPath, f.newUri.fsPath), list)).catch(
        (error: unknown) => report(new Error(`ブックマークを名前の変更に追従できませんでした。${message(error)}`, { cause: error }))
      )
    ),
    vscode.workspace.onDidDeleteFiles(event =>
      updateBookmarks(list =>
        removeBookmarks(
          list,
          event.files.map(f => f.fsPath)
        )
      ).catch((error: unknown) => report(new Error(`削除した項目のブックマークを外せませんでした。${message(error)}`, { cause: error })))
    ),
    view.onDidChangeVisibility(() => reveal()),
    vscode.workspace.onDidChangeConfiguration(event => {
      if (event.affectsConfiguration('memoExplorer.storagePath') || event.affectsConfiguration('memoExplorer.defaultExtension'))
        ready = configure();
    }),
    {
      dispose: () => {
        generation++;
        watcher?.dispose();
        clearTimeout(timer);
      }
    }
  );
  ready = configure();
  await ready;
  return { tree, view, dragAndDrop, bookmarks, bookmarkView, workspaces, workspaceView };
}
