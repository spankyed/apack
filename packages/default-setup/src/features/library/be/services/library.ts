import * as path from 'path'
import { repository } from '#generated/repository.ts';
import type { DocumentDTO, CollectionDTO, LibraryItem } from '#features/library/be/types.ts';
import { EARS, transact } from '#generated/ears.ts';
import * as symlink from '#features/library/be/repository/symlink.ts';
import type { ContentSection, DocumentShortCode } from '#features/library/be/types.ts';


// ---------------------------------------------------------------------------
// Internal helpers
// ---------------------------------------------------------------------------

const CODE_EXTENSIONS = new Set([
  'ts', 'tsx', 'js', 'jsx', 'py', 'json', 'html', 'css',
  'yaml', 'yml', 'go', 'rs', 'java', 'c', 'cpp', 'rb',
  'sh', 'sql', 'xml', 'vue', 'php', 'swift', 'kt', 'scss',
  'less', 'jsonc',
])

function getContentInfoForFile(name: string): { type: 'markdown' } | { type: 'code'; language: string } | { type: 'text' } {
  const ext = name.split('.').pop()?.toLowerCase() || ''
  if (ext === 'md') return { type: 'markdown' }
  if (CODE_EXTENSIONS.has(ext)) return { type: 'code', language: ext }
  return { type: 'text' }
}

function normalizeContent(content: string | ContentSection[]): ContentSection[] {
  if (typeof content === 'string') {
    return [{ type: 'markdown' as const, text: content }]
  }
  return content
}

function makeSymlinkDocumentDTO(id: string, name: string, content: ContentSection[]): DocumentDTO {
  return {
    id,
    name,
    content,
    tags: [],
    displayOrder: 0,
    createdAt: new Date().toISOString(),
    updatedAt: new Date().toISOString(),
  } as DocumentDTO
}

function makeSymlinkCollectionDTO(id: string, name: string): CollectionDTO {
  return {
    id,
    name,
    path: [],
    documentCount: 0,
    childCollections: [],
    displayOrder: 0,
    createdAt: new Date().toISOString(),
    updatedAt: new Date().toISOString(),
  } as CollectionDTO
}

// ---------------------------------------------------------------------------
// LibraryService
// ---------------------------------------------------------------------------

export class LibraryService {
  // Lookups

  async find(id: EARS.EntityId): Promise<DocumentDTO | undefined> {
    if (symlink.isSymlinkId(id)) {
      const resolved = symlink.resolveSymlinkPath(id)
      if (!resolved) return undefined
      const text = await symlink.readFile(resolved.absolutePath)
      const name = path.basename(resolved.absolutePath)
      const info = getContentInfoForFile(name)
      const section: ContentSection = info.type === 'code'
        ? { type: 'code', text, language: info.language }
        : { type: info.type, text }
      return makeSymlinkDocumentDTO(id, name, [section])
    }
    const document = repository.libraryQueries.findDocument(id);
    return document || undefined;
  }

  async findByCode(shortCode: string): Promise<DocumentDTO | undefined> {
    const document = repository.libraryQueries.findDocumentByShortCode(shortCode as DocumentShortCode);
    return document || undefined;
  }

  async findByName(name: string): Promise<DocumentDTO | undefined> {
    const allDocuments = repository.libraryQueries.getDocuments();
    return allDocuments.find((doc: DocumentDTO) => doc.name === name);
  }

  async findByPath(collectionPath: string[], name: string): Promise<DocumentDTO | undefined> {
    const allDocuments = repository.libraryQueries.getDocuments();
    return allDocuments.find((doc: DocumentDTO) => {
      if (doc.name !== name) return false;
      const docPath = doc.collectionPath ?? [];
      if (docPath.length !== collectionPath.length) return false;
      return collectionPath.every((seg, i) => docPath[i] === seg);
    });
  }

  async getText(id: EARS.EntityId): Promise<string | undefined> {
    const doc = await this.find(id)
    if (!doc) return undefined
    return doc.content
      .filter((s): s is Extract<ContentSection, { type: 'markdown' }> | Extract<ContentSection, { type: 'text' }> | Extract<ContentSection, { type: 'code' }> => s.type === 'markdown' || s.type === 'text' || s.type === 'code')
      .map(s => s.text)
      .join('\n')
  }

  async list(folderId?: EARS.EntityId): Promise<LibraryItem[]> {
    const folderContents = await repository.libraryQueries.getFolderContents(folderId ?? null)
    return folderContents.items
  }

  // Mutations

  async create(params: {
    name: string;
    content: string | ContentSection[];
    tags?: string[];
    parentId?: string;
    /** What the document is: `commands` makes it a slash-command list */
    documentType?: string;
  }): Promise<DocumentDTO> {
    const { name, parentId } = params
    const content = normalizeContent(params.content)
    const tags = params.tags ?? []

    const resolved = parentId ? symlink.resolveSymlinkPath(parentId) : null
    if (resolved) {
      await symlink.createFile(resolved.absolutePath, name)
      const textContent = content
        .filter((s): s is Extract<ContentSection, { type: 'markdown' }> | Extract<ContentSection, { type: 'text' }> | Extract<ContentSection, { type: 'code' }> => s.type === 'markdown' || s.type === 'text' || s.type === 'code')
        .map(s => s.text)
        .join('\n')
      if (textContent) {
        const filePath = path.join(resolved.absolutePath, name)
        await symlink.writeFile(filePath, textContent)
      }
      const newId = symlink.buildSymlinkId(resolved.collectionId,
        path.relative(
          symlink.getSymlinkCollectionPath(resolved.collectionId) || resolved.absolutePath,
          path.join(resolved.absolutePath, name)
        )
      )
      return makeSymlinkDocumentDTO(newId, name, content)
    }

    return transact(() => createDbDocument({
      name,
      content,
      tags,
      parentId,
      documentType: params.documentType,
    }))
  }

  async update(params: {
    id: string;
    name?: string;
    content?: string | ContentSection[];
    tags?: string[];
  }): Promise<DocumentDTO> {
    const { id } = params

    if (symlink.isSymlinkId(id)) {
      const resolved = symlink.resolveSymlinkPath(id)
      const currentName = resolved ? path.basename(resolved.absolutePath) : 'unknown'
      const name = params.name ?? currentName
      const content = params.content !== undefined ? normalizeContent(params.content) : [{ type: 'text' as const, text: '' }]

      if (resolved) {
        const textContent = content
          .filter((s): s is Extract<ContentSection, { type: 'markdown' }> | Extract<ContentSection, { type: 'text' }> | Extract<ContentSection, { type: 'code' }> => s.type === 'markdown' || s.type === 'text' || s.type === 'code')
          .map(s => s.text)
          .join('\n')
        await symlink.writeFile(resolved.absolutePath, textContent)
      }
      return makeSymlinkDocumentDTO(id, name, content)
    }

    return transact(() => updateDbDocument(params))
  }

  async createFolder(params: {
    name: string;
    parentId?: string;
  }): Promise<CollectionDTO> {
    const { name, parentId } = params

    const resolved = parentId ? symlink.resolveSymlinkPath(parentId) : null
    if (resolved) {
      await symlink.createDirectory(resolved.absolutePath, name)
      const newId = symlink.buildSymlinkId(resolved.collectionId,
        path.relative(
          symlink.getSymlinkCollectionPath(resolved.collectionId) || resolved.absolutePath,
          path.join(resolved.absolutePath, name)
        )
      )
      return makeSymlinkCollectionDTO(newId, name)
    }

    return transact(() => repository.libraryCommands.createCollection(
      name,
      undefined,
      parentId ? parentId as EARS.EntityId : undefined
    ))
  }

  async remove(ids: string[]): Promise<void> {
    const symlinkIds = ids.filter(id => symlink.isSymlinkId(id))
    const regularIds = ids.filter(id => !symlink.isSymlinkId(id))

    await removeSymlinkItems(symlinkIds)

    if (regularIds.length > 0) {
      transact(() => repository.libraryCommands.deleteItems(regularIds.map(id => id as EARS.EntityId)))
    }
  }

  async move(ids: string[], targetFolderId: string | null): Promise<void> {
    const symlinkIds = ids.filter(id => symlink.isSymlinkId(id))
    const regularIds = ids.filter(id => !symlink.isSymlinkId(id))

    await moveSymlinkItems(symlinkIds, targetFolderId)

    if (regularIds.length > 0) {
      transact(() => repository.libraryCommands.moveItems(
        regularIds.map(id => id as EARS.EntityId),
        targetFolderId ? targetFolderId as EARS.EntityId : null
      ))
    }
  }

  async rename(id: string, newName: string): Promise<void> {
    if (symlink.isSymlinkId(id)) {
      const resolved = symlink.resolveSymlinkPath(id)
      if (resolved) {
        await symlink.renameItem(resolved.absolutePath, newName)
      }
      return
    }

    transact(() => {
      // For DB items, determine type from existence checks
      const doc = repository.libraryQueries.findDocument(id as EARS.EntityId)
      if (doc) {
        repository.libraryCommands.updateDocument(
          id as EARS.EntityId,
          newName,
          doc.content,
          doc.tags,
          doc.collectionId
        )
        return
      }

      // Must be a collection
      const collections = repository.libraryQueries.getCollections()
      const collection = collections.find((c: CollectionDTO) => c.id === id)
      if (collection) {
        repository.libraryCommands.updateCollection(
          id as EARS.EntityId,
          newName,
          collection.description
        )
      }
    })
  }
}

/** Synchronous DB-only document creation (kept outside `LibraryService`'s async facade so steps roll back on throw). */
export function createDbDocument(params: {
  name: string;
  content: string | ContentSection[];
  tags?: string[];
  parentId?: string;
  documentType?: string;
}): DocumentDTO {
  return repository.libraryCommands.createDocument(
    params.name,
    normalizeContent(params.content),
    params.tags ?? [],
    params.parentId ? params.parentId as EARS.EntityId : undefined,
    undefined,
    undefined,
    params.documentType,
  )
}

/** Synchronous DB-only document update (kept outside `LibraryService`'s async facade so steps roll back on throw). */
export function updateDbDocument(params: {
  id: string;
  name?: string;
  content?: string | ContentSection[];
  tags?: string[];
}): DocumentDTO {
  const existing = repository.libraryQueries.findDocument(params.id as EARS.EntityId)
  if (!existing) throw new Error(`Document not found: ${params.id}`)

  const name = params.name ?? existing.name
  const content = params.content !== undefined ? normalizeContent(params.content) : existing.content
  const tags = params.tags ?? existing.tags

  return repository.libraryCommands.updateDocument(
    params.id as EARS.EntityId,
    name,
    content,
    tags,
    existing.collectionId,
  )
}

/** Disk-only removal for symlink library ids (kept outside `LibraryService`'s public facade). */
export async function removeSymlinkItems(symlinkIds: string[]): Promise<void> {
  if (symlinkIds.length === 0) return
  const paths: string[] = []
  for (const id of symlinkIds) {
    const resolved = symlink.resolveSymlinkPath(id)
    if (resolved) paths.push(resolved.absolutePath)
  }
  if (paths.length > 0) {
    await symlink.deleteItems(paths)
  }
}

/** Disk-only move for symlink library ids (kept outside `LibraryService`'s public facade). */
export async function moveSymlinkItems(symlinkIds: string[], targetFolderId: string | null): Promise<void> {
  if (symlinkIds.length === 0 || !targetFolderId) return
  const targetResolved = symlink.resolveSymlinkPath(targetFolderId)
  if (!targetResolved) return
  for (const id of symlinkIds) {
    const sourceResolved = symlink.resolveSymlinkPath(id)
    if (sourceResolved) {
      await symlink.moveItem(sourceResolved.absolutePath, targetResolved.absolutePath)
    }
  }
}

export const libraryService = new LibraryService();

/**
 * What this pack serves under the `commands` designation.
 *
 * A function rather than a list, because the rows are content the user edits: the registry calls it on
 * every read, so there is nothing to invalidate when a command document changes.
 */
