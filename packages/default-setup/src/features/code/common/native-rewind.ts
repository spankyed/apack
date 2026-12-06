import { z } from 'zod'

// Pinned Claude registers these three spellings for Rewind.
const rewindCommands = new Set(['/rewind', '/checkpoint', '/undo'])
export function isClaudeRewindCommand(text: string) { return rewindCommands.has(text.trim()) }

const revision = z.string().uuid()
const id = z.string().min(1).max(256)
const text = z.string().max(2048)

export const claudeRewindSnapshot = z.discriminatedUnion('stage', [
  z.object({
    stage: z.literal('history'), revision, disabled: z.boolean(), selectedIndex: z.number().int().nonnegative().optional(),
    rows: z.array(z.object({
      id, text, kind: z.enum(['message', 'current', 'previous_session']), index: z.number().int().nonnegative(),
      timestamp: z.string().max(64).optional(), filesChanged: z.number().int().nonnegative().nullable().optional(),
    }).strict()).max(4096),
  }).strict(),
  z.object({
    stage: z.literal('options'), revision, disabled: z.boolean(), selectedId: id, text, defaultChoice: z.string().max(64).optional(),
    options: z.array(z.object({value:z.string().max(64),label:z.string().max(256),input:z.boolean()}).strict()).max(8),
    files: z.object({
      count:z.number().int().positive().safe(), names:z.array(z.string().min(1).max(1024)).min(1).max(2),
      insertions:z.number().int().nonnegative().safe(), deletions:z.number().int().nonnegative().safe(),
    }).strict().optional(),
  }).strict(),
  z.object({stage:z.literal('notice'),revision,paragraphs:z.array(text).max(32)}).strict(),
]) satisfies z.ZodType<ClaudeRewindSnapshot>
export const claudeRewindAction = z.discriminatedUnion('kind', [
  z.object({kind:z.literal('row'),revision,id}).strict(),
  z.object({kind:z.literal('cancel'),revision}).strict(),
  z.object({kind:z.literal('restore'),revision,choice:z.enum(['conversation','code','both']).optional()}).strict(),
  z.object({kind:z.literal('summarize'),revision,direction:z.enum(['from','up_to']),context:text}).strict(),
]) satisfies z.ZodType<ClaudeRewindAction>

// Pack consumers use these types without loading the runtime validator.
export type ClaudeRewindAction =
  | {kind:'row';revision:string;id:string}
  | {kind:'cancel';revision:string}
  | {kind:'restore';revision:string;choice?:'conversation'|'code'|'both'}
  | {kind:'summarize';revision:string;direction:'from'|'up_to';context:string}
export type ClaudeRewindSnapshot =
  | {
    stage:'history'
    revision:string
    disabled:boolean
    selectedIndex?:number
    rows:{id:string;text:string;kind:'message'|'current'|'previous_session';index:number;timestamp?:string;filesChanged?:number|null}[]
  }
  | {
    stage:'options'
    revision:string
    disabled:boolean
    selectedId:string
    text:string
    defaultChoice?:string
    files?:{count:number;names:string[];insertions:number;deletions:number}
    options:{value:string;label:string;input:boolean}[]
  }
  | {stage:'notice';revision:string;paragraphs:string[]}
