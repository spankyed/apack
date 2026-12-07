import {createApp, h, nextTick, reactive, ref, type App} from 'vue'
import NativeBackgroundSession from '#features/threads/fe/chat/NativeBackgroundSession.vue'
import NativeBackgroundComposer from '#features/threads/fe/chat/NativeBackgroundComposer.vue'
import type {ClaudeUiMountState, ClaudeUiQuestionFrame} from '#features/code/be/services/claude-code/ui-presentation.ts'
import type {ClaudeBackgroundUiTarget} from '#features/code/common/native-background.ts'
const send=vi.fn()
const replyStorage = vi.hoisted(() => ({read:vi.fn(), write:vi.fn(), legacy:vi.fn()}))
vi.mock('#features/threads/fe/chat/native-window-draft-storage.ts', async importOriginal => ({
 ...await importOriginal<typeof import('#features/threads/fe/chat/native-window-draft-storage.ts')>(),
 readDurableClaudeReplyText:replyStorage.read, saveDurableClaudeReplyText:replyStorage.write,
}))
let context:{nativeUiViews:Record<string,{threadId:string;attachmentId?:string;state:{status:string; question?: ClaudeUiQuestionFrame; agentInput?: ClaudeUiMountState['agentInput']}}>} , app:App|undefined
vi.mock('@apackdev/sdk/fe',async()=>{const { computed } = await import('vue'); return ({ useSettingsStatus: () => computed(() => 'ready'), useState: () => ({ state: computed(() => ({ data: context })), send: send }), surfaceStorage:()=>({get:replyStorage.legacy,set:()=>{},remove:()=>{}}),useSurface:()=>({send,getSnapshot:()=>({context,status:'active'})})}) })
vi.mock('#features/threads/fe/chat/NativeAgentComposer.vue',()=>({default:{props:['disabled','draft','audience','submit','send','submitLabel'],emits:['field','host','draft','leave'],template:`<section><textarea aria-label="Draft" :value="draft" :disabled="disabled" @input="$emit('draft',$event.target.value)"/><button @click="$emit('field',{actionId:'action',text:'child value'})">Field</button><button @click="$emit('host',{requestId:'request',kind:'read',text:'draft',cursor:5})">Host</button><button @click="$emit('leave')">Close</button><button v-if="submitLabel" @click="send(draft)">{{ submitLabel }}</button></section>`}}))
beforeEach(()=>{send.mockClear();replyStorage.read.mockReset();replyStorage.write.mockReset();replyStorage.legacy.mockReset().mockReturnValue(null);context=reactive({nativeUiViews:{}})})
afterEach(()=>{app?.unmount();app=undefined;document.body.replaceChildren();vi.unstubAllGlobals()})
function mountSavedReply() {
 vi.stubGlobal('indexedDB', {})
 const root=document.createElement('div')
 document.body.append(root)
 const continuation={sessionId:'parent',continuedInSessionId:'child',timestamp:'now'}
 const state={...continuation,revision:1,operation:'refresh' as const,status:'done' as const,
   session:{id:'11111111',sessionId:'child',cwd:'/owned',pid:119,state:'working' as const}}
 app=createApp({render:()=>h(NativeBackgroundSession,{continuation,state,canReply:true})})
 app.mount(root)
 return {
   root,
   editor:()=>root.querySelector('textarea')!,
   submit:()=>root.querySelector<HTMLButtonElement>('button[type="submit"]')!,
 }
}

it('restores the durable Reply and stores a cleared reply as an empty draft', async () => {
 const stored = Promise.withResolvers<string | null>()
 replyStorage.read.mockReturnValue(stored.promise)
 replyStorage.legacy.mockReturnValue('Earlier saved text')
 const f=mountSavedReply()
 expect(f.editor().value).toBe('Earlier saved text')
 expect(f.submit().disabled).toBe(true)
 stored.resolve('Crash-safe reply')
 await stored.promise
 await nextTick()
 expect(f.editor().value).toBe('Crash-safe reply')
 expect(replyStorage.write).not.toHaveBeenCalled()
 f.editor().value=''
 f.editor().dispatchEvent(new Event('input'))
 expect(replyStorage.write).toHaveBeenCalledExactlyOnceWith(expect.stringContaining('claude-background-reply:'),'')
})

it.each([null,'Older durable reply'])('keeps a new Reply edit when storage resolves late (%s)', async saved => {
 const stored = Promise.withResolvers<string | null>()
 replyStorage.read.mockReturnValue(stored.promise)
 replyStorage.legacy.mockReturnValue('Earlier saved text')
 const f=mountSavedReply()
 f.editor().value='New edit'
 f.editor().dispatchEvent(new Event('input'))
 stored.resolve(saved)
 await stored.promise
 await nextTick()
 expect(f.editor().value).toBe('New edit')
 expect(replyStorage.write).toHaveBeenCalledExactlyOnceWith(expect.stringContaining('claude-background-reply:'),'New edit')
})

it('routes controls through its child mount and retires that mount on worker replacement and collapse',async()=>{
 const target=reactive<ClaudeBackgroundUiTarget>({ownerId:'child-one',parentSessionId:'parent',sessionId:'child',jobSessionId:'child',jobId:'11111111',pid:119,processStart:'one'})
 const root=document.createElement('div');document.body.append(root);const leave=vi.fn(),draft=vi.fn()
 app=createApp({render:()=>h(NativeBackgroundComposer,{threadId:'thread',target,draft:'Saved child draft',disabled:false,send:async()=>{},onDraft:draft,onLeave:leave})});app.mount(root)
 const first=send.mock.calls.find(([event])=>event.type==='CLAUDE_UI_MOUNT')![0]
 expect(first.backgroundView).toEqual(target);expect(first.nativeView).toBeUndefined()
 context.nativeUiViews[first.mountId]={threadId:'thread',attachmentId:'attachment',state:{status:'live'}};await nextTick()
 expect(root.querySelector('textarea')!.disabled).toBe(false)
 root.querySelectorAll('button')[0]!.click();root.querySelectorAll('button')[1]!.click()
 expect(send).toHaveBeenCalledWith(expect.objectContaining({type:'CLAUDE_UI_FIELD',threadId:'thread',mountId:first.mountId,text:'child value'}))
 expect(send).toHaveBeenCalledWith(expect.objectContaining({type:'CLAUDE_PROMPT_HOST_RESPONSE',threadId:'thread',mountId:first.mountId,requestId:'request'}))
 target.ownerId='child-two';target.processStart='two';await nextTick()
 expect(send).toHaveBeenCalledWith({type:'CLAUDE_UI_UNMOUNT',threadId:'thread',mountId:first.mountId})
 const second=send.mock.calls.filter(([event])=>event.type==='CLAUDE_UI_MOUNT').at(-1)![0]
 expect(second.mountId).not.toBe(first.mountId);expect(second.backgroundView.ownerId).toBe('child-two')
 expect(root.querySelector('textarea')!.disabled).toBe(true)
 root.querySelectorAll('button')[2]!.click();expect(leave).toHaveBeenCalledOnce()
 app.unmount();app=undefined
 expect(send).toHaveBeenCalledWith({type:'CLAUDE_UI_UNMOUNT',threadId:'thread',mountId:second.mountId})
 expect(send.mock.calls.some(([event])=>event.type==='CLAUDE_TERMINAL_INPUT')).toBe(false)
})

it('retires prompt edits while the raw terminal is attached and keeps the same draft editor on return', async () => {
 const target:ClaudeBackgroundUiTarget={ownerId:'child',parentSessionId:'parent',sessionId:'child',jobSessionId:'child',jobId:'11111111',pid:119,processStart:'one'}
 const root=document.createElement('div')
 document.body.append(root)
 const terminalAttached=ref(false)
 app=createApp({render:()=>h(NativeBackgroundComposer,{threadId:'thread',target,terminalAttached:terminalAttached.value,
   draft:'Saved child draft',disabled:false,send:async()=>{}})})
 app.mount(root)
 const original=send.mock.calls.find(([event])=>event.type==='CLAUDE_UI_MOUNT')![0]
 context.nativeUiViews[original.mountId]={threadId:'thread',attachmentId:'before',state:{status:'live'}}
 await nextTick()
 const editor=root.querySelector('textarea')!
 expect(editor.disabled).toBe(false)

 terminalAttached.value=true
 await nextTick()
 expect(editor.disabled).toBe(true)
 expect(send).toHaveBeenLastCalledWith({type:'CLAUDE_UI_UNMOUNT',threadId:'thread',mountId:original.mountId})

 terminalAttached.value=false
 await nextTick()
 const resumed=send.mock.calls.filter(([event])=>event.type==='CLAUDE_UI_MOUNT').at(-1)![0]
 expect(resumed.mountId).not.toBe(original.mountId)
 expect(resumed.backgroundView).toEqual(target)
 expect(root.querySelector('textarea')).toBe(editor)
 expect(editor.value).toBe('Saved child draft')
 context.nativeUiViews[resumed.mountId]={threadId:'thread',attachmentId:'after',state:{status:'live'}}
 await nextTick()
 expect(editor.disabled).toBe(false)
})

it('renders the original child question and routes answers without changing the retained composer draft', async () => {
 const target:ClaudeBackgroundUiTarget={ownerId:'child',parentSessionId:'parent',sessionId:'child',jobSessionId:'child',jobId:'11111111',pid:119,processStart:'one'}
 const root=document.createElement('div');document.body.append(root);const leave=vi.fn()
 app=createApp({render:()=>h(NativeBackgroundComposer,{threadId:'thread',target,draft:'Retained child draft',disabled:false,send:async()=>{},onLeave:leave})});app.mount(root)
 const mounted=send.mock.calls.find(([event])=>event.type==='CLAUDE_UI_MOUNT')![0]
 const question:ClaudeUiQuestionFrame={messageId:'child:dialog:revision',id:'dialog',revision:'revision',draftActionId:'draft-action',token:'issued-token',shownInput:{questions:[{question:'Which branch?',header:'Branch',options:[{label:'Alpha'},{label:'Beta'}]}]},body:{status:'live',tree:{kind:'unsupported',component:'engine'}}}
 context.nativeUiViews[mounted.mountId]={threadId:'thread',attachmentId:'attached',state:{status:'live',question}};await nextTick()
 expect(root.textContent).toContain('Which branch?')
 expect(root.querySelector<HTMLTextAreaElement>('textarea[aria-label="Draft"]')!.value).toBe('Retained child draft')
 root.querySelector<HTMLInputElement>('input[value="Alpha"]')!.click();await nextTick()
 expect(send).toHaveBeenCalledWith(expect.objectContaining({type:'CLAUDE_UI_FIELD',mountId:mounted.mountId,actionId:'draft-action',value:'issued-token'}))
 ;[...root.querySelectorAll('button')].find(button=>button.textContent==='Submit answers')!.click()
 expect(send).toHaveBeenCalledWith({type:'CLAUDE_UI_QUESTION_ANSWER',threadId:'thread',mountId:mounted.mountId,messageId:question.messageId,token:'issued-token',answer:{answers:{'Which branch?':'Alpha'},annotations:{}}})
 ;[...root.querySelectorAll('button')].find(button=>button.textContent==='Chat about this')!.click()
 expect(send).toHaveBeenLastCalledWith({type:'CLAUDE_UI_QUESTION_ANSWER',threadId:'thread',mountId:mounted.mountId,messageId:question.messageId,token:'issued-token',decision:'clarify',answer:{answers:{'Which branch?':'Alpha'},annotations:{}}})
 ;[...root.querySelectorAll('button')].find(button=>button.textContent==='Back to parent notes')!.click()
 expect(leave).toHaveBeenCalledOnce()
 expect(send.mock.calls.some(([event])=>event.type==='RESPOND_TO_BLOCK'||event.type==='CLAUDE_TERMINAL_INPUT')).toBe(false)
 context.nativeUiViews[mounted.mountId]!.state.question=undefined;await nextTick()
 expect(root.querySelector<HTMLTextAreaElement>('textarea[aria-label="Draft"]')!.value).toBe('Retained child draft')
})

it('keeps an opened question mounted while returning to notes and retires it on worker replacement', async () => {
 const root=document.createElement('div');document.body.append(root)
 const state=reactive({sessionId:'parent-question',continuedInSessionId:'child-question',revision:1,operation:'refresh' as const,status:'done' as const,question:{id:'question',revision:'revision'},desktop:{ownerId:'one',parentSessionId:'parent-question',sessionId:'child-question',jobSessionId:'child-question',jobId:'11111111',pid:119,processStart:'one'},session:{id:'11111111',sessionId:'child-question',cwd:'/owned',pid:119,state:'working' as const}})
 let close!:()=>void
 app=createApp({render:()=>h(NativeBackgroundSession,{continuation:{sessionId:'parent-question',continuedInSessionId:'child-question',timestamp:'now'},state,canReply:true},{composer:(slot:{active:boolean;close():void})=>{close=slot.close;return h('input',{'aria-label':'Question draft','data-active':String(slot.active)})}})});app.mount(root)
 expect(root.querySelector('input')).toBeNull()
 const open=root.querySelector<HTMLButtonElement>('button[aria-label="Answer question"]')!
 open.click();await nextTick()
 const input=root.querySelector<HTMLInputElement>('input')!;input.value='Draft answer'
 close();await nextTick()
 expect(root.querySelector('input')).toBe(input)
 expect(input.dataset.active).toBe('false')
 open.click();await nextTick()
 expect(root.querySelector('input')).toBe(input);expect(input.value).toBe('Draft answer')
 close();await nextTick()
 state.desktop.ownerId='replacement';await nextTick()
 expect(root.querySelector('input')).toBeNull()
})


it.each(['/rewind', '/checkpoint', '/undo'])('routes %s through the rich Reply mount and waits for native cancellation before opening the terminal', async draft => {
 const target:ClaudeBackgroundUiTarget={ownerId:'child',parentSessionId:'parent',sessionId:'child',jobSessionId:'child',jobId:'11111111',pid:119,processStart:'one'}
 const root=document.createElement('div');document.body.append(root)
 const sendReply=vi.fn(), openNative=vi.fn()
 app=createApp({render:()=>h(NativeBackgroundComposer,{threadId:'thread',target,draft,active:true,disabled:false,send:sendReply,onOpenNative:openNative})});app.mount(root)
 const mount=send.mock.calls.find(([event])=>event.type==='CLAUDE_UI_MOUNT')![0]
 context.nativeUiViews[mount.mountId]={threadId:'thread',attachmentId:'attachment',state:{status:'live'}};await nextTick()
 const button=(name:string)=>[...root.querySelectorAll('button')].find(item=>item.textContent?.trim()===name)!
 button('Review Rewind').click()
 expect(send).toHaveBeenCalledWith({type:'CLAUDE_UI_BACKGROUND_REWIND',threadId:'thread',mountId:mount.mountId,attachmentId:'attachment',revision:1})
 expect(sendReply).not.toHaveBeenCalled()
 const view=context.nativeUiViews[mount.mountId]!
 view.state.agentInput={status:'panel',revision:1,panel:{id:'rewind',commandName:'rewind'},
   rewind:{status:'ready',snapshot:{stage:'history',revision:'frame',disabled:false,rows:[]}}}
 await nextTick()
 expect(root.querySelector('[role="dialog"]')?.getAttribute('aria-label')).toBe('Claude Code Rewind')
 button('Open terminal').click()
 expect(send).toHaveBeenCalledWith({type:'CLAUDE_UI_COMMAND_PANEL',threadId:'thread',mountId:mount.mountId,
   revision:1,panelId:'rewind',rewind:{kind:'cancel',revision:'frame'}})
 expect(openNative).not.toHaveBeenCalled()
 view.state.agentInput={status:'command_done',revision:1,decision:'cancel'};await nextTick()
 expect(openNative).toHaveBeenCalledOnce()
 expect(root.querySelector('textarea')?.value).toBe(draft)
})

it.each([false, true])('adopts recalled text only while the original Reply draft is current (edited: %s)', async edited => {
 const target:ClaudeBackgroundUiTarget={ownerId:'child',parentSessionId:'parent',sessionId:'child',jobSessionId:'child',jobId:'11111111',pid:119,processStart:'one'}
 const root=document.createElement('div');document.body.append(root)
 const draft=ref('/rewind')
 app=createApp({render:()=>h(NativeBackgroundComposer,{threadId:'thread',target,draft:draft.value,active:true,disabled:false,
   send:async()=>{},onDraft:text=>{draft.value=text}})});app.mount(root)
 const mount=send.mock.calls.find(([event])=>event.type==='CLAUDE_UI_MOUNT')![0]
 context.nativeUiViews[mount.mountId]={threadId:'thread',attachmentId:'attachment',state:{status:'live'}};await nextTick()
 ;[...root.querySelectorAll('button')].find(item=>item.textContent?.trim()==='Review Rewind')!.click()
 if (edited) { draft.value='Newer draft'; await nextTick() }
 context.nativeUiViews[mount.mountId]!.state.agentInput={status:'command_done',decision:'confirm',revision:1,
   recalledRewindDraft:{panelId:'rewind',text:'Original historical prompt'}}
 await nextTick();await nextTick()
 expect(draft.value).toBe(edited?'Newer draft':'Original historical prompt')
 const acknowledgements=send.mock.calls.filter(([event])=>event.rewindDraftAdopted)
 expect(acknowledgements).toEqual(edited?[]:[[{type:'CLAUDE_UI_COMMAND_PANEL',threadId:'thread',mountId:mount.mountId,
   revision:1,panelId:'rewind',rewindDraftAdopted:true}]])
})

it('opens the addressed terminal for a native Rewind draft without altering or acknowledging it', async () => {
 const target=reactive<ClaudeBackgroundUiTarget>({ownerId:'child',parentSessionId:'parent',sessionId:'child',jobSessionId:'child',jobId:'11111111',pid:119,processStart:'one'})
 const root=document.createElement('div')
 document.body.append(root)
 const openNative=vi.fn(), saveDraft=vi.fn()
 app=createApp({render:()=>h(NativeBackgroundComposer,{threadId:'thread',target,draft:'/rewind',active:true,disabled:false,
   send:async()=>{},onOpenNative:openNative,onDraft:saveDraft})})
 app.mount(root)
 const mount=send.mock.calls.find(([event])=>event.type==='CLAUDE_UI_MOUNT')![0]
 context.nativeUiViews[mount.mountId]={threadId:'thread',attachmentId:'attachment',state:{status:'live'}}
 await nextTick()
 const button=(name:string)=>[...root.querySelectorAll('button')].find(item=>item.textContent?.trim()===name)!
 button('Review Rewind').click()
 context.nativeUiViews[mount.mountId]!.state.agentInput={status:'command_done',decision:'confirm',revision:1,terminalRewindDraftRetained:true}
 await nextTick()
 expect(root.textContent).toContain('Claude restored a draft in the terminal.')
 expect(root.querySelector('textarea')?.value).toBe('/rewind')
 const open=button('Open terminal')
 open.click()
 expect(openNative).toHaveBeenCalledOnce()
 expect(saveDraft).not.toHaveBeenCalled()
 expect(send.mock.calls.some(([event])=>event.rewindDraftAdopted)).toBe(false)
 target.ownerId='replacement'
 await nextTick()
 expect(open.isConnected).toBe(false)
 expect(root.textContent).not.toContain('Claude restored a draft in the terminal.')
})
