// The chat's page of a thread's messages and the panel's message search, each a view the surface follows. Scrolling to
// the top asks for a longer page once per page and only while there is one; a message opened from search grows the page
// of its own thread until the page lists it; the search box follows one query's view, and its results are that query's.
import { expect, it } from 'vitest';
import { system, within, type EventsOf, type Outcome, type ViewHost, type ViewUpdate } from '@apackdev/state';
import { defectGuard, waitFor } from '@apackdev/state/testing';
import threadsState from '#features/threads/fe/state.ts';
import type { threadsActiveChatState } from '#features/threads/fe/state/active-chat.ts';
import type { threadsCatalogState } from '#features/threads/fe/state/catalog.ts';
import type { threadsTabBarState } from '#features/threads/fe/state/tab-bar.ts';

interface WatchedView {
  readonly view: string;
  readonly args: unknown;
  open: boolean;
  readonly push: (update: ViewUpdate<unknown>) => void;
}

function startThreads() {
  const watched: WatchedView[] = [];
  const asks: Array<{ to: string; name: string; args: unknown; done: (outcome: Outcome<unknown>) => void }> = [];
  const views: ViewHost = (_feature, view, args, updated) => {
    const entry: WatchedView = { view, args, open: true, push: updated };
    watched.push(entry);
    return () => { entry.open = false; };
  };
  const guard = defectGuard();
  const sys = system({ side: 'window', views, onDefect: guard.onDefect });
  sys.attach({
    tell: () => {},
    ask: (to, name, args, _progress, done) => {
      asks.push({ to, name, args, done });
      return () => {};
    },
    follow: (_feature, _view, _args, _updated, failed) => {
      failed({ kind: 'unavailable', message: 'not used' });
      return { stop: () => {} };
    },
  });
  const handle = sys.start('default-setup/threads', threadsState);
  const activeChat = sys.child(handle, 'activeChat');
  const catalog = sys.child(handle, 'catalog');
  const tabBar = sys.child(handle, 'tabBar');
  const asked = (view: string) => watched.filter(w => w.view === view).map(w => w.args);
  const following = (view: string) => watched.filter(w => w.view === view && w.open).map(w => w.args);
  const latest = (view: string) => watched.filter(w => w.view === view).at(-1)!;
  const pushPage = (threadId: string, messageIds: string[], hasMore: boolean) => {
    latest('chat').push({ ok: true, value: { id: threadId, messageIds, hasMore } });
  };
  return {
    sys,
    handle,
    activeChat,
    catalog,
    tabBar,
    asks,
    watched,
    asked,
    following,
    latest,
    pushPage,
    read: () => sys.read(handle),
    readChat: () => sys.read(activeChat)!,
    readCatalog: () => sys.read(catalog)!,
    readTabBar: () => sys.read(tabBar)!,
    send: (event: EventsOf<typeof threadsState>) => sys.send(handle, event),
    sendChat: (event: EventsOf<typeof threadsActiveChatState>) => sys.send(activeChat, event),
    sendCatalog: (event: EventsOf<typeof threadsCatalogState>) => sys.send(catalog, event),
    sendTabBar: (event: EventsOf<typeof threadsTabBarState>) => sys.send(tabBar, event),
    cleanup: () => {
      guard.assertNone();
      sys.stop();
      guard[Symbol.dispose]();
    },
  };
}

function openThread(threadId = 'Thread-t1') {
  const ctx = startThreads();
  ctx.send({ type: 'OPEN_THREAD_CHAT', threadId });
  return ctx;
}

it('asks once for a longer page, and not again while that page is loading', () => {
  const ctx = openThread();
  try {
    ctx.pushPage('Thread-t1', ['m-2'], true);
    ctx.sendChat({ type: 'LOAD_MORE_MESSAGES' });
    ctx.sendChat({ type: 'LOAD_MORE_MESSAGES' });
    expect(ctx.asked('chat')).toEqual([{ threadId: 'Thread-t1', limit: 50 }, { threadId: 'Thread-t1', limit: 100 }]);
    expect(ctx.readChat().data.messagePagination.isLoading).toBe(true);
  } finally {
    ctx.cleanup();
  }
});

it('asks for nothing, and shows nothing loading, when the thread has no older message', () => {
  const ctx = openThread();
  try {
    ctx.pushPage('Thread-t1', ['m-1'], false);
    ctx.sendChat({ type: 'LOAD_MORE_MESSAGES' });
    expect(ctx.asked('chat')).toEqual([{ threadId: 'Thread-t1', limit: 50 }]);
    expect(ctx.readChat().data.messagePagination.isLoading).toBe(false);
  } finally {
    ctx.cleanup();
  }
});

it("grows a message's own thread's page until the page lists it", async () => {
  const ctx = startThreads();
  try {
    ctx.sendChat({ type: 'OPEN_MESSAGE', threadId: 'Thread-t1', messageId: 'm-old' });
    ctx.pushPage('Thread-t1', ['m-new'], true);
    await waitFor(ctx.sys, ctx.activeChat, v => within(v, 'open.page') && v.data.chatLimit === 100);
    ctx.pushPage('Thread-t1', ['m-mid', 'm-new'], true);
    await waitFor(ctx.sys, ctx.activeChat, v => within(v, 'open.page') && v.data.chatLimit === 150);
    ctx.pushPage('Thread-t1', ['m-old', 'm-mid', 'm-new'], true);
    expect(ctx.asked('chat').map(args => (args as { limit: number }).limit)).toEqual([50, 100, 150]);
    expect(ctx.readChat().data.focusMessage).toEqual({ threadId: 'Thread-t1', messageId: 'm-old' });
  } finally {
    ctx.cleanup();
  }
});

it('seeks in the thread already open, and gives up where the thread has no more', () => {
  const ctx = openThread();
  try {
    ctx.pushPage('Thread-t1', ['m-new'], false);
    ctx.sendChat({ type: 'OPEN_MESSAGE', threadId: 'Thread-t1', messageId: 'm-gone' });
    expect(ctx.asked('chat')).toHaveLength(1);
    expect(ctx.readChat().data.focusMessage).toBeNull();
  } finally {
    ctx.cleanup();
  }
});

it('stops seeking when another thread opens in its place', () => {
  const ctx = startThreads();
  try {
    ctx.sendChat({ type: 'OPEN_MESSAGE', threadId: 'Thread-t1', messageId: 'm-old' });
    ctx.send({ type: 'OPEN_THREAD_CHAT', threadId: 'Thread-t2' });
    ctx.pushPage('Thread-t2', ['n-1'], true);
    expect(ctx.asked('chat')).toEqual([{ threadId: 'Thread-t1', limit: 50 }, { threadId: 'Thread-t2', limit: 50 }]);
    expect(ctx.readChat().data.focusMessage).toBeNull();
  } finally {
    ctx.cleanup();
  }
});

it("follows the box's query alone, and takes no result of a query it replaced", () => {
  const ctx = startThreads();
  try {
    ctx.sendCatalog({ type: 'SEARCH_MESSAGES', query: ' dep ' });
    const staleSub = ctx.latest('messageSearch');
    ctx.sendCatalog({ type: 'SEARCH_MESSAGES', query: 'deploy' });
    expect(ctx.following('messageSearch')).toEqual([{ query: 'deploy' }]);
    // Late delivery on the replaced subscription is ignored by the kernel
    staleSub.push({ ok: true, value: [{ messageId: 'm-1' }] });
    expect(ctx.readCatalog().data.messageSearch).toEqual({ query: 'deploy', results: [], searching: true });
    ctx.latest('messageSearch').push({ ok: true, value: [{ messageId: 'm-2' }] });
    expect(ctx.readCatalog().data.messageSearch).toMatchObject({ results: [{ messageId: 'm-2' }], searching: false });

    ctx.sendCatalog({ type: 'SEARCH_MESSAGES', query: '' });
    expect(ctx.following('messageSearch')).toEqual([]);
    expect(ctx.readCatalog().data.messageSearch).toEqual({ query: '', results: [], searching: false });
  } finally {
    ctx.cleanup();
  }
});

it('drops a deleted open thread tab and switches to the next tab without a cycle defect', async () => {
  const ctx = startThreads();
  try {
    ctx.send({ type: 'OPEN_THREAD_CHAT', threadId: 'Thread-t1' });
    ctx.send({ type: 'OPEN_THREAD_CHAT', threadId: 'Thread-t2' });
    expect(ctx.readTabBar().data.tabs.map(t => t.id)).toEqual(['Thread-t1', 'Thread-t2']);
    expect(ctx.readTabBar().data.activeTabId).toBe('Thread-t2');

    // Server signals Thread-t2 was deleted while open
    ctx.latest('chat').push({ ok: true, value: null });
    await waitFor(ctx.sys, ctx.activeChat, v => within(v, 'open') && v.data.threadId === 'Thread-t1');
    expect(ctx.readTabBar().data.tabs.map(t => t.id)).toEqual(['Thread-t1']);
    expect(ctx.readTabBar().data.activeTabId).toBe('Thread-t1');
  } finally {
    ctx.cleanup();
  }
});

it('reconciles held server views on write refusal without re-subscribing views', async () => {
  const ctx = startThreads();
  try {
    ctx.send({ type: 'SURFACE_STARTED', ownsAppLayout: true });
    ctx.latest('list').push({ ok: true, value: [{ id: 'Thread-t1', topic: 'Server Title', status: 'open' }] });
    ctx.send({ type: 'OPEN_THREAD_CHAT', threadId: 'Thread-t1' });
    ctx.latest('chat').push({ ok: true, value: { id: 'Thread-t1', topic: 'Server Title', messageIds: ['m-1'], hasMore: false } });
    ctx.latest('tab').push({ ok: true, value: { id: 'Thread-t1', topic: 'Server Title', artifacts: [], pinned: false } });
    const listSubsBefore = ctx.asked('list').length;
    const chatSubsBefore = ctx.asked('chat').length;
    const tabSubsBefore = ctx.asked('tab').length;

    // Optimistic rename locks incoming server view updates across catalog, chat, and tab bar
    ctx.sendCatalog({ type: 'RENAME_THREAD', threadId: 'Thread-t1', topic: 'Optimistic Title' });
    expect(ctx.readCatalog().data.threadMap['Thread-t1']?.topic).toBe('Optimistic Title');
    expect(ctx.readChat().data.currentThread.topic).toBe('Optimistic Title');
    expect(ctx.readTabBar().data.tabs[0]?.label).toBe('Optimistic Title');

    // Refused write unlocks and restores cached server snapshots without re-subscribing
    ctx.asks.find(a => a.name === 'UPDATE_THREAD_FIELD')!.done({
      ok: false,
      failure: { kind: 'failed', message: 'Denied' },
    });
    await waitFor(ctx.sys, ctx.catalog, v => Object.keys(v.pending.fieldWrite).length === 0);

    expect(ctx.readCatalog().data.threadMap['Thread-t1']?.topic).toBe('Server Title');
    expect(ctx.readChat().data.currentThread.topic).toBe('Server Title');
    expect(ctx.readTabBar().data.tabs[0]?.label).toBe('Server Title');
    expect(ctx.asked('list')).toHaveLength(listSubsBefore);
    expect(ctx.asked('chat')).toHaveLength(chatSubsBefore);
    expect(ctx.asked('tab')).toHaveLength(tabSubsBefore);
  } finally {
    ctx.cleanup();
  }
});
