import { Editor, Node } from '@tiptap/core'
import StarterKit from '@tiptap/starter-kit'
import { Markdown } from 'tiptap-markdown'
import { ClaudePromptSource, claudePromptSourceReferences } from '#features/threads/fe/chat/native-prompt-source.ts'
import { bindClaudePromptEditor } from '#features/threads/fe/chat/native-prompt-editor.ts'

let editor: Editor
const reference=Node.create({name:'reference',inline:true,group:'inline',atom:true,
  addAttributes:()=>({refType:{default:'thread'},refId:{default:'thread-id'},shortCode:{default:'T-1'},label:{default:'Context'}}),
  parseHTML:()=>[{tag:'a[href="apack-ref://thread/thread-id"]',getAttrs:node=>({label:node.textContent})}],renderHTML:()=>['a',{href:'apack-ref://thread/thread-id'},'Context'],
  addStorage:()=>({markdown:{serialize(state:{write(text:string):void}){state.write('[Context](apack-ref://thread/thread-id)')}}}),
})
beforeEach(()=>{editor=new Editor({extensions:[StarterKit,Markdown,ClaudePromptSource,reference],content:'seed'})})
afterEach(()=>editor.destroy())
const text=()=> (editor.storage as any).markdown.getMarkdown() as string

it.each([
  {source:'**safe**',cursor:1},
  {source:'~~~typescript\nconst ready = true\n~~~',cursor:5},
  {source:'# Heading\n\nBody',cursor:1},
])('keeps exact native source and a caret inside hidden syntax: $source',async({source,cursor})=>{
  const send=vi.fn(),problem=vi.fn(),bridge=bindClaudePromptEditor(editor,send,problem)
  bridge.receive({revision:bridge.revision,status:'applied',frame:{text:source,cursor}})
  expect(text()).toBe(source);expect(editor.state.doc.firstChild?.type.name).toBe('claudePromptSource')
  expect(bridge.readDraft()).toEqual({text:source,cursor});expect(await bridge.settle()).toBe(true)
  editor.view.dom.dispatchEvent(new Event('beforeinput',{bubbles:true}));editor.commands.insertContent('X')
  expect(send.mock.lastCall![0]).toMatchObject({by:'person',text:source.slice(0,cursor)+'X'+source.slice(cursor),cursor:cursor+1})
  expect(problem).toHaveBeenLastCalledWith(undefined);bridge.dispose()
})

it('retains raw outer whitespace and fill text ending at a hidden closing fence',()=>{
  const bridge=bindClaudePromptEditor(editor,vi.fn(),vi.fn())
  const source='  ~~~ts\nconst ready = true\n~~~  '
  bridge.receive({revision:bridge.revision,status:'applied',frame:{text:source,cursor:source.length}})
  expect(text()).toBe(source);expect(bridge.readDraft()).toEqual({text:source,cursor:source.length})
  expect(bridge.fillDraft({mode:'append',text:'\nnext'},bridge.revision)).toBe(true)
  expect(text()).toBe(source+'\nnext');bridge.dispose()
})

it('retains a linked target through raw URI caret placement but drops former context after a person edits the URI',()=>{
  editor.commands.setContent({type:'doc',content:[{type:'paragraph',content:[{type:'text',text:'Use '},{type:'reference'},{type:'text',text:' today'}]}]})
  const source='# Heading\n\n'+text(),cursor=source.indexOf('thread-id')+2
  const bridge=bindClaudePromptEditor(editor,vi.fn(),vi.fn())
  bridge.receive({revision:bridge.revision,status:'applied',frame:{text:source,cursor}})
  expect(text()).toBe(source);expect(bridge.readDraft()?.cursor).toBe(cursor)
  expect(claudePromptSourceReferences(editor, editor.state.doc.firstChild!)).toEqual([{refType:'thread',refId:'thread-id',shortCode:'T-1',label:'Context'}])
  editor.view.dom.dispatchEvent(new Event('beforeinput',{bubbles:true}));editor.commands.insertContent('X')
  expect(claudePromptSourceReferences(editor, editor.state.doc.firstChild!)).toEqual([])
  bridge.dispose()
})

it('does not transfer a source reference to an identical copied token after its original is edited', () => {
  editor.commands.setContent({
    type: 'doc', content: [{ type: 'paragraph', content: [
      { type: 'text', text: 'Use ' }, { type: 'reference' }, { type: 'text', text: ' today' },
    ] }],
  })
  const source = '# Heading\n\n' + text()
  const token = '[Context](apack-ref://thread/thread-id)'
  const sourceStart = source.indexOf(token)
  const bridge = bindClaudePromptEditor(editor, vi.fn(), vi.fn())
  try {
    bridge.receive({ revision: bridge.revision, status: 'applied', frame: { text: source, cursor: sourceStart + 3 } })
    expect(editor.state.doc.firstChild?.type.name).toBe('claudePromptSource')
    const refs = () => claudePromptSourceReferences(editor, editor.state.doc.firstChild!)
    editor.view.dispatch(editor.state.tr.insertText(token, 1))
    expect(refs()).toHaveLength(1)
    const originalUri = 1 + token.length + source.indexOf('thread-id')
    editor.view.dispatch(editor.state.tr.insertText('different-id', originalUri, originalUri + 'thread-id'.length))
    expect(text()).toContain(token)
    expect(text()).toContain('different-id')
    expect(refs()).toEqual([])
  } finally { bridge.dispose() }
})

it('keeps the original context when a decorated native fill inserts an identical link before it', () => {
  editor.commands.setContent({
    type: 'doc',
    content: [{ type: 'paragraph', content: [
      { type: 'text', text: 'Use ' }, { type: 'reference' }, { type: 'text', text: ' today' },
    ] }],
  })
  const source = '# Heading\n\n' + text()
  const token = '[Context](apack-ref://thread/thread-id)'
  const insertion = token + ' '
  const start = source.indexOf(token)
  const bridge = bindClaudePromptEditor(editor, vi.fn(), vi.fn())
  try {
    bridge.receive({ revision: bridge.revision, status: 'applied', frame: { text: source, cursor: 1 } })
    expect(editor.state.doc.firstChild?.type.name).toBe('claudePromptSource')
    editor.commands.setTextSelection(start + 1)
    expect(bridge.fillDraft({ mode: 'insert', text: insertion, decorations: [{ start: 0, end: 9, bold: true }] }, bridge.revision)).toBe(true)

    const retained = editor.state.doc.firstChild!
    expect(bridge.readDraft()).toEqual({ text: source.slice(0, start) + insertion + source.slice(start), cursor: start + insertion.length })
    expect(editor.view.dom.querySelector('.claude-prompt-decoration')?.textContent).toBe('[Context]')
    expect(retained.attrs.references).toEqual([{
      text: token, from: start + insertion.length,
      reference: { refType: 'thread', refId: 'thread-id', shortCode: 'T-1', label: 'Context' },
    }])

    const targetStart = 1 + start + token.indexOf('thread-id')
    editor.view.dispatch(editor.state.tr.insertText('a-copy', targetStart, targetStart + 'thread-id'.length))
    expect(claudePromptSourceReferences(editor, editor.state.doc.firstChild!)).toHaveLength(1)
  } finally { bridge.dispose() }
})

it('keeps a positioned source reference and exact decoration when Claude inserts text before it', () => {
  editor.commands.setContent({
    type: 'doc', content: [{ type: 'paragraph', content: [
      { type: 'text', text: 'Use ' }, { type: 'reference' }, { type: 'text', text: ' today' },
    ] }],
  })
  const source = '# Heading\n\n' + text()
  const token = '[Context](apack-ref://thread/thread-id)'
  const reference = { refType: 'thread', refId: 'thread-id', shortCode: 'T-1', label: 'Context' }
  const bridge = bindClaudePromptEditor(editor, vi.fn(), vi.fn())
  try {
    bridge.receive({ revision: bridge.revision, status: 'applied', frame: { text: source, cursor: 1 } })
    expect(editor.state.doc.firstChild?.type.name).toBe('claudePromptSource')
    expect(claudePromptSourceReferences(editor, editor.state.doc.firstChild!)).toEqual([reference])
    editor.commands.setTextSelection(3)
    const prefix = 'Important: '
    const rewritten = prefix + source
    const start = rewritten.indexOf(token)
    bridge.receive({ revision: bridge.revision, status: 'applied', frame: {
      text: rewritten, cursor: prefix.length + 2,
      decorations: [{ start, end: start + '[Context]'.length, bold: true }],
    } })
    expect(bridge.readDraft()).toEqual({ text: rewritten, cursor: prefix.length + 2 })
    expect(editor.view.dom.querySelector('.claude-prompt-decoration')?.textContent).toBe('[Context]')
    expect(claudePromptSourceReferences(editor, editor.state.doc.firstChild!)).toEqual([reference])
    expect(editor.state.doc.firstChild!.attrs.references[0].from).toBe(start)
  } finally { bridge.dispose() }
})

it.each([
  { kind: 'a fenced block', wrap: (text: string) => `\`\`\`md\n${text}\n\`\`\`` },
  { kind: 'inline code', wrap: (text: string) => `\`${text}\`` },
  { kind: 'inline code beside an equivalent link', wrap: (text: string) => `\`${text}\` beside [Context](<apack-ref://thread/thread-id>)` },
])('refuses a native rewrite that turns a reference into a code example in $kind', async ({ wrap }) => {
  editor.commands.setContent({
    type: 'doc', content: [{ type: 'paragraph', content: [
      { type: 'text', text: 'Use ' }, { type: 'reference' }, { type: 'text', text: ' today' },
    ] }],
  })
  const before = editor.state.doc
  const original = text()
  const bridge = bindClaudePromptEditor(editor, vi.fn(), vi.fn())
  try {
    bridge.receive({ revision: bridge.revision, status: 'applied', frame: {
      text: `# Heading\n\n${wrap(original)}`, cursor: 1,
    } })
    expect(editor.state.doc).toBe(before)
    expect(text()).toBe(original)
    expect(await bridge.settle()).toBe(false)
  } finally { bridge.dispose() }
})

it.each(['person', 'native'])('withdraws context when a %s edit opens a code fence around a literal source reference', by => {
  editor.commands.setContent({
    type: 'doc', content: [{ type: 'paragraph', content: [
      { type: 'text', text: 'Use ' }, { type: 'reference' }, { type: 'text', text: ' today' },
    ] }],
  })
  const source = '# Heading\n\n' + text()
  const bridge = bindClaudePromptEditor(editor, vi.fn(), vi.fn())
  try {
    bridge.receive({ revision: bridge.revision, status: 'applied', frame: { text: source, cursor: 1 } })
    expect(claudePromptSourceReferences(editor, editor.state.doc.firstChild!)).toHaveLength(1)
    const fence = '~~~md\n'
    if (by === 'native') {
      editor.commands.setTextSelection(3)
      bridge.receive({ revision: bridge.revision, status: 'applied', frame: { text: fence + source, cursor: fence.length } })
    } else {
      editor.view.dispatch(editor.state.tr.insertText(fence, 1))
    }
    expect(text()).toBe(fence + source)
    expect(claudePromptSourceReferences(editor, editor.state.doc.firstChild!)).toEqual([])
  } finally { bridge.dispose() }
})

it('rechecks older saved literal drafts before attaching context, even without a draft edit', () => {
  const token = '[Context](apack-ref://thread/thread-id)'
  const reference = { refType: 'thread', refId: 'thread-id', shortCode: 'T-1', label: 'Context' }
  const contents = ['Review ' + token, '~~~md\nReview ' + token + '\n~~~']
  for (const [index, content] of contents.entries()) {
    // Both snapshots carry the original token's exact offset, as older drafts did.
    editor.commands.setContent({ type: 'doc', content: [{
      type: 'claudePromptSource', attrs: { references: [{ text: token, from: content.indexOf(token), reference }] },
      content: [{ type: 'text', text: content }],
    }] })
    const stored = editor.state.doc.firstChild!
    expect(stored.attrs.references).toHaveLength(1)
    expect(claudePromptSourceReferences(editor, stored)).toEqual(index === 0 ? [reference] : [])
  }
})

it('refuses native atom removal rather than silently dropping context metadata',async()=>{
  editor.commands.setContent({type:'doc',content:[{type:'paragraph',content:[{type:'reference'}]}]})
  const before=editor.state.doc,bridge=bindClaudePromptEditor(editor,vi.fn(),vi.fn())
  bridge.receive({revision:bridge.revision,status:'applied',frame:{text:'**gone**',cursor:1}})
  expect(editor.state.doc).toBe(before);expect(await bridge.settle()).toBe(false);bridge.dispose()
})

it('does not let raw fallback bypass composition, stale revisions or invalid cursor guards',async()=>{
  const send=vi.fn(),bridge=bindClaudePromptEditor(editor,send,vi.fn()),old=bridge.revision
  editor.commands.insertContent('new');const before=editor.state.doc
  bridge.receive({revision:old,status:'applied',frame:{text:'**old**',cursor:1}});expect(editor.state.doc).toBe(before)
  Object.defineProperty(editor.view,'composing',{configurable:true,value:true})
  bridge.receive({revision:bridge.revision,status:'applied',frame:{text:'**new**',cursor:1}})
  expect(editor.state.doc).toBe(before);expect(await bridge.settle()).toBe(false);bridge.dispose()
  Object.defineProperty(editor.view,'composing',{configurable:true,value:false})
  const next=bindClaudePromptEditor(editor,vi.fn(),vi.fn())
  next.receive({revision:next.revision,status:'applied',frame:{text:'x',cursor:2}})
  expect(editor.state.doc).toBe(before);expect(await next.settle()).toBe(false);next.dispose()
})


it('allows an explicit reverse replace to withdraw old reference context in literal source',()=>{
  editor.commands.setContent({type:'doc',content:[{type:'paragraph',content:[{type:'reference'}]}]})
  const bridge=bindClaudePromptEditor(editor,vi.fn(),vi.fn()),source='~~~ts\nconst fresh = true\n~~~'
  expect(bridge.fillDraft({mode:'replace',text:source},bridge.revision)).toBe(true)
  expect(text()).toBe(source);expect(bridge.readDraft()).toEqual({text:source,cursor:source.length})
  expect(claudePromptSourceReferences(editor, editor.state.doc.firstChild!)).toEqual([]);bridge.dispose()
})

it('keeps an explicit replacement containing a former link inside code free of reference metadata', () => {
  editor.commands.setContent({ type: 'doc', content: [{ type: 'paragraph', content: [{ type: 'reference' }] }] })
  const token = text()
  const bridge = bindClaudePromptEditor(editor, vi.fn(), vi.fn())
  try {
    bridge.receive({ revision: bridge.revision, status: 'applied', frame: { text: '# Heading\n\n' + token, cursor: 1 } })
    expect(claudePromptSourceReferences(editor, editor.state.doc.firstChild!)).toHaveLength(1)
    const replacement = '```md\n' + token + '\n```'
    expect(bridge.fillDraft({ mode: 'replace', text: replacement }, bridge.revision)).toBe(true)
    expect(text()).toBe(replacement)
    expect(claudePromptSourceReferences(editor, editor.state.doc.firstChild!)).toEqual([])
  } finally { bridge.dispose() }
})

it('carries textual hard breaks and reference identity through literal append and insert fills',()=>{
  editor.commands.setContent({type:'doc',content:[{type:'paragraph',content:[{type:'text',text:'Use '},{type:'reference'},{type:'hardBreak'},{type:'text',text:'Keep this line'}]}]})
  const bridge=bindClaudePromptEditor(editor,vi.fn(),vi.fn()),before=text(),append='\n\n~~~ts\nconst ready = true\n~~~'
  expect(bridge.fillDraft({mode:'append',text:append},bridge.revision)).toBe(true)
  expect(text()).toBe(before+append)
  expect(claudePromptSourceReferences(editor, editor.state.doc.firstChild!)).toEqual([{refType:'thread',refId:'thread-id',shortCode:'T-1',label:'Context'}])
  const old=bridge.revision,content=text()
  bridge.receive({revision:old,status:'applied',frame:bridge.readDraft()!})
  expect(bridge.fillDraft({mode:'insert',text:'\nMore notes'},bridge.revision)).toBe(true)
  expect(text()).toBe(content+'\nMore notes')
  const current=editor.state.doc
  expect(bridge.fillDraft({mode:'replace',text:'stale'},old)).toBe(false)
  expect(editor.state.doc).toBe(current)
  const replacement='~~~ts\nconst complete = true\n~~~'
  expect(bridge.fillDraft({mode:'replace',text:replacement},bridge.revision)).toBe(true)
  expect(text()).toBe(replacement)
  expect(editor.state.doc.firstChild!.attrs.references).toEqual([])
  expect(claudePromptSourceReferences(editor, editor.state.doc.firstChild!)).toEqual([])
  bridge.dispose()
})


it('keeps an ordinary representable replacement rich while explicitly withdrawing old references',()=>{
  editor.commands.setContent({type:'doc',content:[{type:'paragraph',content:[{type:'reference'}]}]})
  const bridge=bindClaudePromptEditor(editor,vi.fn(),vi.fn())
  expect(bridge.fillDraft({mode:'replace',text:'**Fresh review**'},bridge.revision)).toBe(true)
  expect(text()).toBe('**Fresh review**');expect(editor.state.doc.firstChild?.type.name).toBe('paragraph')
  expect(editor.state.doc.firstChild?.firstChild?.marks[0]?.type.name).toBe('bold');bridge.dispose()
})


it('reveals a focused rich draft after resize without native edits and retires queued work',()=>{
  let resize: (()=>void)|undefined, frame: FrameRequestCallback|undefined
  vi.stubGlobal('ResizeObserver',class {
    constructor(callback: ()=>void){resize=callback}
    observe(){} disconnect(){}
  })
  vi.stubGlobal('requestAnimationFrame',(callback:FrameRequestCallback)=>{frame=callback;return 1})
  vi.stubGlobal('cancelAnimationFrame',()=>{frame=undefined})
  const focused=vi.spyOn(document,'hasFocus').mockReturnValue(true),reveal=vi.fn(()=>true),send=vi.fn()
  const mount=editor.view.dom.parentElement!;document.body.append(mount)
  editor.view.setProps({handleScrollToSelection:reveal});editor.view.focus();editor.isFocused=true
  const bridge=bindClaudePromptEditor(editor,send,vi.fn()),doc=editor.state.doc,selection=editor.state.selection,revision=bridge.revision
  send.mockClear()
  const flush=()=>{resize!();const next=frame;frame=undefined;next?.(0)}
  try {
    flush();expect(reveal).toHaveBeenCalledTimes(1);expect(editor.state.doc).toBe(doc);expect(editor.state.selection.eq(selection)).toBe(true);expect(bridge.revision).toBe(revision);expect(send).not.toHaveBeenCalled()
    editor.isFocused=false;flush();expect(reveal).toHaveBeenCalledTimes(1)
    editor.isFocused=true;focused.mockReturnValue(false);flush();expect(reveal).toHaveBeenCalledTimes(1)
    focused.mockReturnValue(true);Object.defineProperty(editor.view,'composing',{configurable:true,value:true});flush();expect(reveal).toHaveBeenCalledTimes(1)
    Object.defineProperty(editor.view,'composing',{configurable:true,value:false});resize!();const stale=frame;bridge.dispose();stale?.(0);expect(reveal).toHaveBeenCalledTimes(1);expect(send).not.toHaveBeenCalled()
  } finally {bridge.dispose();focused.mockRestore();mount.remove();vi.unstubAllGlobals()}
})

it('adopts the newer browser selection before a resize reveal can paint an older caret',()=>{
  let resize:(()=>void)|undefined,frame:FrameRequestCallback|undefined
  vi.stubGlobal('ResizeObserver',class{constructor(callback:()=>void){resize=callback}observe(){}disconnect(){}})
  vi.stubGlobal('requestAnimationFrame',(callback:FrameRequestCallback)=>{frame=callback;return 1})
  vi.stubGlobal('cancelAnimationFrame',()=>{frame=undefined})
  const focused=vi.spyOn(document,'hasFocus').mockReturnValue(true)
  const mount=editor.view.dom.parentElement!;document.body.append(mount)
  editor.commands.setContent('Please also note the migration steps.')
  editor.view.setProps({handleScrollToSelection:()=>true});editor.view.dom.focus();editor.isFocused=true
  const send=vi.fn(),bridge=bindClaudePromptEditor(editor,send,vi.fn()),doc=editor.state.doc
  try{
    editor.view.dom.dispatchEvent(new KeyboardEvent('keydown',{key:'ArrowRight',bubbles:true}))
    const node=editor.view.dom.querySelector('p')!.firstChild!
    document.getSelection()!.setBaseAndExtent(node,5,node,17)
    expect(editor.state.selection.head).not.toBe(18)
    resize!();const next=frame;frame=undefined;next?.(0)
    expect(editor.state.doc).toBe(doc)
    expect(editor.state.selection.toJSON()).toMatchObject({anchor:6,head:18})
    expect(document.getSelection()!.toString()).toBe('e also note ')
    expect(send.mock.lastCall![0]).toMatchObject({by:'person',cursor:17,text:'Please also note the migration steps.'})
  }finally{bridge.dispose();focused.mockRestore();mount.remove();vi.unstubAllGlobals()}
})
