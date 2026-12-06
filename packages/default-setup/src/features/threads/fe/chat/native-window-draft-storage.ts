import { ref as featureRef } from '#generated/ref.ts'
import type { PendingFile, PendingImage } from './composables/useAttachments.ts'
import type { ClaudeAgentDraftSnapshot } from './native-agent-draft.ts'

type Attachments = { images: PendingImage[]; files: PendingFile[] }
type StoredDraft = ClaudeAgentDraftSnapshot | Attachments | string | null

const store = 'drafts'
let database: Promise<IDBDatabase> | undefined

function openDrafts(): Promise<IDBDatabase> {
  if (database) return database
  const opening = new Promise<IDBDatabase>((resolve, reject) => {
    const request = indexedDB.open(`${featureRef('threads')}:claude-parent-drafts`, 1)
    request.onupgradeneeded = () => { request.result.createObjectStore(store) }
    request.onerror = () => reject(request.error)
    request.onsuccess = () => {
      const opened = request.result
      opened.onversionchange = () => {
        opened.close()
        if (database === opening) database = undefined
      }
      opened.onclose = () => { if (database === opening) database = undefined }
      resolve(opened)
    }
  })
  database = opening
  void opening.catch(() => { if (database === opening) database = undefined })
  return opening
}

/** Undefined means the legacy window cache may be consulted. Null is a committed empty draft. */
async function readDraft<T extends StoredDraft>(key: string): Promise<T | undefined> {
  const opened = await openDrafts()
  return new Promise((resolve, reject) => {
    const transaction = opened.transaction(store)
    const request = transaction.objectStore(store).get(key)
    transaction.oncomplete = () => resolve(request.result)
    transaction.onabort = () => reject(transaction.error)
  })
}

async function writeDraft(key: string, draft: StoredDraft) {
  const opened = await openDrafts()
  await new Promise<void>((resolve, reject) => {
    const transaction = opened.transaction(store, 'readwrite', { durability: 'strict' })
    transaction.oncomplete = () => resolve()
    transaction.onabort = () => reject(transaction.error)
    transaction.objectStore(store).put(draft, key)
  })
}

export function readDurableClaudeWindowDraft(key: string) {
  return readDraft<ClaudeAgentDraftSnapshot | null>(key)
}

export function readDurableClaudeWindowAttachments(key: string) {
  return readDraft<Attachments | null>(key)
}

const writes = new Map<string, { draft: StoredDraft | undefined }>()

/** A slow write holds at most one pending snapshot for the same window and conversation. */
function saveDraft(key: string, draft: StoredDraft) {
  const queued = writes.get(key)
  if (queued) {
    queued.draft = draft
    return
  }
  const pending = { draft: draft as StoredDraft | undefined }
  writes.set(key, pending)
  void (async () => {
    try {
      while (pending.draft !== undefined) {
        const next = pending.draft
        pending.draft = undefined
        try { await writeDraft(key, next) } catch { /* The renderer cache remains available. */ }
      }
    } finally { writes.delete(key) }
  })()
}

export function saveDurableClaudeWindowDraft(key: string, draft: ClaudeAgentDraftSnapshot | null) {
  saveDraft(key, draft)
}

export function saveDurableClaudeWindowAttachments(key: string, attachments: Attachments) {
  saveDraft(key, attachments.images.length || attachments.files.length ? attachments : null)
}

export function readDurableClaudeReplyText(key: string) {
  return readDraft<string | null>(key)
}

export function saveDurableClaudeReplyText(key: string, text: string) {
  saveDraft(key, text || null)
}
