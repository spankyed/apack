import { expect, it } from 'vitest'
import { repository } from '#generated/repository.ts'
import { importClaudeSessionMessages } from '#features/threads/be/claude-session-import.ts'

it('imports native tool results, exact text and image references without replaying hidden rows', () => {
 const sessionId='11111111-1111-1111-1111-111111111111',uuid='22222222-2222-2222-2222-222222222222',resultUuid='33333333-3333-3333-3333-333333333333';
 const thread=repository.threadCommands.create({topic:'Native results',instructions:''});
 const assistant={sessionId,uuid,timestamp:'2026-10-19T10:00:00.123Z',type:'assistant',message:{content:[{type:'thinking',thinking:'Review the change'},{type:'text',text:'  Exact native text  '},{type:'tool_use',id:'read-result',name:'Read',input:{file_path:'/fixture/guide.md'}}]}};
 const result={sessionId,uuid:resultUuid,type:'user',message:{content:[{type:'tool_result',tool_use_id:'read-result',content:'Complete guide'}]}};
 const image={sessionId,uuid:'44444444-4444-4444-4444-444444444444',type:'user',origin:{kind:'human'},message:{content:[{type:'image',source:{type:'base64',media_type:'image/png',data:'YWJj'}}]}};
 expect(importClaudeSessionMessages({threadId:thread.id,transcript:[assistant,result,image,{...assistant,isSidechain:true},{...assistant,isMeta:true},{...assistant,sessionId:'another-session'}],sessionId})).toBe(2);
 const rows=repository.chatQueries.threadData(thread.id)!.messages!;
 expect(rows).toHaveLength(2);expect(rows[0].text).toBe('  Exact native text  ');expect(rows[0].timestamp).toBe(Date.parse(assistant.timestamp));
 expect(rows[0].context).toMatchObject({cliUuid:uuid,claudeTerminalMessage:{uuid,sessionId}});
 // A tool's details are a row of their own, read by the block they belong to — a block carries its entries
 // and not their output, so that a message's view does not re-read every tool's result as a turn streams
 const activity=rows[0].blocks!.find(b=>b.type==='tool-activity')!;
 const tool=activity.props.entries[0];
 expect(tool).toMatchObject({id:'read-result',status:'ok',nativeResult:{uuid:resultUuid,sessionId}});
 expect(repository.chatQueries.entryDetails(activity.id)[tool.id]).toMatchObject({output:'Complete guide'});
 expect(rows[0].blocks?.find(b=>b.type==='thinking')!.props.content).toBe('Review the change');
 expect(rows[1].references?.images).toEqual([{name:'Native image',url:'data:image/png;base64,YWJj'}]);
});
it('marks an interrupted saved tool as unresolved instead of leaving a live spinner or inventing a result', () => {
 const sessionId='11111111-1111-1111-1111-111111111111';
 const thread=repository.threadCommands.create({topic:'Interrupted',instructions:''});
 importClaudeSessionMessages({threadId:thread.id,transcript:[{sessionId,uuid:'22222222-2222-2222-2222-222222222222',type:'assistant',message:{content:[{type:'tool_use',id:'pending',name:'Read',input:{}}]}}],sessionId});
 const block=repository.chatQueries.threadData(thread.id)!.messages![0].blocks![0];
 const tool=block.props.entries[0];
 expect(tool).toMatchObject({status:'error'});expect(tool.nativeResult).toBeUndefined();
 expect(repository.chatQueries.entryDetails(block.id)[tool.id]).toMatchObject({error:'Saved session has no recorded result'});
});

it('loads imported native rows chronologically before pagination regardless of relation order', () => {
 const sessionId='11111111-1111-1111-1111-111111111111';
 const thread=repository.threadCommands.create({topic:'Imported order',instructions:'',tags:['imported']});
 repository.threadCommands.update(thread.id,{context:{claudeCode:{sessionId}}});
 const row=(uuid:string,timestamp:string,text:string)=>({sessionId,uuid,timestamp,type:'assistant',message:{content:[{type:'text',text}]}});
 importClaudeSessionMessages({threadId:thread.id,sessionId,transcript:[row('33333333-3333-3333-3333-333333333333','2026-10-19T10:00:01Z','Second'),row('22222222-2222-2222-2222-222222222222','2026-10-19T10:00:00Z','First')]});
 expect(repository.chatQueries.threadData(thread.id)!.messages!.map(m=>m.text)).toEqual(['First','Second']);
 expect(repository.chatQueries.chatPage(thread.id,50)!.messageIds.map(id=>repository.chatQueries.messageById(id)?.text)).toEqual(['First','Second']);
 const page=repository.chatQueries.chatPage(thread.id,1)!;
 expect(page.messageIds.map(id=>repository.chatQueries.messageById(id)?.text)).toEqual(['Second']);expect(page.hasMore).toBe(true);
});

it('restores native-owned history by original time and stable same-session order before pagination',()=>{
 const sessionId='11111111-1111-4111-8111-111111111111',thread=repository.threadCommands.create({topic:'Native order',instructions:''})
 repository.threadCommands.update(thread.id,{context:{claudeCode:{sessionId,nativeLaunch:{sessionId,cwd:'/fixture'}}}})
 const native=(timestamp:number,order:number)=>({cliUuid:String(order),claudeTerminalMessage:{sessionId,timestamp,order}})
 repository.chatCommands.addMessage({threadId:thread.id,text:'Assistant',sender:'assistant',timestamp:300,context:native(100,2)})
 repository.chatCommands.addMessage({threadId:thread.id,text:'User',sender:'user',timestamp:400,context:native(100,1)})
 repository.chatCommands.addMessage({threadId:thread.id,text:'Earlier',sender:'assistant',timestamp:500,context:native(99,3)})
 expect(repository.chatQueries.threadData(thread.id)!.messages!.map(row=>row.text)).toEqual(['Earlier','User','Assistant'])
 expect(repository.chatQueries.chatPage(thread.id,50)!.messageIds.map(id=>repository.chatQueries.messageById(id)?.text)).toEqual(['Earlier','User','Assistant'])
 const queued=repository.chatCommands.addMessage({threadId:thread.id,text:'Queued',sender:'user',timestamp:1}).id
 repository.chatCommands.updateMessageState({messageId:queued,updates:{status:'queued'}})
 const page=repository.chatQueries.chatPage(thread.id,1)!;
 expect(page.messageIds.map(id=>repository.chatQueries.messageById(id)?.text)).toEqual(['Assistant','Queued']);expect(page.hasMore).toBe(true)
})


it('shows a compact summary after its original boundary even if Claude created it first', () => {
 const sessionId='11111111-1111-4111-8111-111111111111';
 const thread=repository.threadCommands.create({topic:'Compacted history',instructions:'',tags:['imported']});
 repository.threadCommands.update(thread.id,{context:{claudeCode:{sessionId}}});
 const boundary={sessionId,uuid:'22222222-2222-4222-8222-222222222222',type:'system',subtype:'compact_boundary',
  timestamp:'2026-11-21T06:41:55.407Z',content:'Conversation compacted'};
 const summary={sessionId,uuid:'33333333-3333-4333-8333-333333333333',parentUuid:boundary.uuid,type:'user',isCompactSummary:true,
  timestamp:'2026-11-21T06:41:55.380Z',message:{content:'Recovered native context'}};
 expect(importClaudeSessionMessages({threadId:thread.id,sessionId,transcript:[boundary,summary]})).toBe(2);
 const rows=repository.chatQueries.threadData(thread.id)!.messages!;
 expect(rows.map(row=>row.text)).toEqual(['Conversation compacted','Recovered native context']);
 expect(rows[1]).toMatchObject({sender:'system',timestamp:Date.parse(summary.timestamp),
  context:{claudeNativeCompactionAnchor:boundary.uuid}});
 const latest=repository.chatQueries.chatPage(thread.id,1)!;
 expect(latest.messageIds).toEqual([rows[1].id]);expect(latest.hasMore).toBe(true);
})

it('uses the automatic boundary’s exact summary UUID when the native journal inserts attachments', () => {
 const sessionId='11111111-1111-4111-8111-111111111111';
 const thread=repository.threadCommands.create({topic:'Automatically compacted history',instructions:'',tags:['imported']});
 repository.threadCommands.update(thread.id,{context:{claudeCode:{sessionId}}});
 const boundaryUuid='22222222-2222-4222-8222-222222222222';
 const attachmentUuid='33333333-3333-4333-8333-333333333333';
 const summaryUuid='44444444-4444-4444-8444-444444444444';
 const timestamp='2026-11-21T06:41:55.407Z';
 const transcript=[
  {sessionId,uuid:boundaryUuid,type:'system',subtype:'compact_boundary',timestamp,content:'Conversation compacted',
   compactMetadata:{trigger:'auto',preservedSegment:{anchorUuid:summaryUuid},preservedMessages:{anchorUuid:summaryUuid}}},
  {sessionId,uuid:attachmentUuid,parentUuid:boundaryUuid,type:'attachment',attachment:{type:'hidden-context'},timestamp},
  {sessionId,uuid:summaryUuid,parentUuid:attachmentUuid,type:'user',isCompactSummary:true,
   timestamp:'2026-11-21T06:41:55.380Z',message:{content:'Recovered native context'}},
 ];
 expect(importClaudeSessionMessages({threadId:thread.id,sessionId,transcript})).toBe(2);
 const rows=repository.chatQueries.threadData(thread.id)!.messages!;
 expect(rows.map(row=>row.context?.cliUuid)).toEqual([boundaryUuid,summaryUuid]);
 expect(repository.chatQueries.chatPage(thread.id,1)!.messageIds).toEqual([rows[1].id]);
});

it('imports a drained prompt once and prefers an original direct user row with the same UUID', () => {
 const sessionId = '11111111-1111-4111-8111-111111111111'
 const uuid = '22222222-2222-4222-8222-222222222222'
 const thread = repository.threadCommands.create({topic: 'Queued document', instructions: ''})
 const queued = {sessionId, type: 'attachment', entrypoint: 'sdk-cli', uuid: '33333333-3333-4333-8333-333333333333',
  attachment: {type: 'queued_command', commandMode: 'prompt', source_uuid: uuid, prompt: 'Queued caption'}}
 const other = {...queued, attachment: {...queued.attachment, source_uuid: '44444444-4444-4444-8444-444444444444', prompt: 'Drained caption'}}
 const direct = {sessionId, uuid, type: 'user', message: {content: 'Direct user row'}}
 expect(importClaudeSessionMessages({threadId: thread.id, sessionId, transcript: [queued, other, other, direct]})).toBe(2)
 const rows = repository.chatQueries.threadData(thread.id)!.messages!
 expect(rows.map(row => row.text).sort()).toEqual(['Direct user row', 'Drained caption'])
 expect(rows.find(row => row.text === 'Direct user row')?.context?.cliUuid).toBe(uuid)
})

it('imports only linked skill invocations as readable commands and retains ordinary text', () => {
 const sessionId = '11111111-1111-4111-8111-111111111111'
 const uuid = '22222222-2222-4222-8222-222222222222'
 const promptId = '33333333-3333-4333-8333-333333333333'
 const thread = repository.threadCommands.create({topic: 'Saved skill transcript', instructions: ''})
 const content = '<command-message>review</command-message>\n<command-name>/review</command-name>\n<command-args>Preserve &lt; literally</command-args>'
 const invocation = {sessionId, uuid, promptId, type: 'user', entrypoint: 'cli', origin: {kind: 'human'}, turnOrigin: 'human',
  message: {role: 'user', content}}
 const companion = {sessionId, uuid: '44444444-4444-4444-8444-444444444444', parentUuid: uuid, promptId,
  type: 'user', entrypoint: 'cli', isMeta: true, turnCompanion: true,
  message: {role: 'user', content: [{type: 'text', text: 'Base directory for this skill: /fixture/.claude/skills/review\n\nHidden'}]}}
 const literal = {...invocation, uuid: '55555555-5555-4555-8555-555555555555'}
 const transcript = [invocation, companion, literal, {...companion, uuid: '66666666-6666-4666-8666-666666666666', sessionId: 'foreign', parentUuid: literal.uuid}]

 expect(importClaudeSessionMessages({threadId: thread.id, transcript, sessionId})).toBe(2)
 const rows = repository.chatQueries.threadData(thread.id)!.messages!
 const text = '/review Preserve &lt; literally'
 expect(rows.find(row => row.context?.cliUuid === uuid)).toMatchObject({sender: 'user', text, context: {
  claudeNativeUserMessage: {uuid, sessionId, text, origin: {kind: 'composer'}},
 }})
 expect(rows.find(row => row.context?.cliUuid === literal.uuid)?.text).toBe(content)
})
