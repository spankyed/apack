import { expect, it, vi } from 'vitest'
import { mockService } from '@apackdev/testing/harness'
import { services, type Services } from '#generated/services.ts'
import { repository } from '#generated/repository.ts'
import { action } from '../../../../src/content/actions/claude-code/cc-command.ts'
function fixture(rename=vi.fn(async()=>({title:'Native accepted title',message:'Native rename result'}))) {
 const {id}=repository.threadCommands.create({topic:'Before rename',instructions:''})
 repository.threadCommands.update(id,{context:{claudeCode:{sessionId:'native-session',cwd:'/fixture'}}})
 const native={state:{sessionId:'native-session'},renameSession:rename},get=vi.fn(()=>native),fallback=vi.fn()
 mockService<Services,'cli'>('cli',{claudeCode:{getNativeTerminal:get,getConversation:vi.fn(),renameSession:fallback} as never})
 mockService<Services,'chat'>('chat',{sendBlockMessage:vi.fn()})
 return {id,native,get,fallback,rename,run:()=>action({command:'cc-rename',threadId:id,text:'Requested title'},services)}
}
it('publishes the original native applied title instead of the requested spelling',async()=>{
 const f=fixture();expect((await f.run()).text).toBe('Native rename result')
 expect(f.rename).toHaveBeenCalledWith('Requested title');expect(f.fallback).not.toHaveBeenCalled()
 expect(repository.threadQueries.byId(f.id)?.topic).toBe('Native accepted title')
})
it('keeps the app title when native rename refuses',async()=>{
 const f=fixture(vi.fn(async()=>{throw Error('Original native refusal')}))
 expect((await f.run()).text).toContain('Original native refusal')
 expect(repository.threadQueries.byId(f.id)?.topic).toBe('Before rename')
})
it('does not publish an old owner acknowledgement after replacement',async()=>{
 const f=fixture();f.get.mockReturnValueOnce(f.native).mockReturnValueOnce({...f.native})
 expect((await f.run()).text).toContain('conversation changed')
 expect(repository.threadQueries.byId(f.id)?.topic).toBe('Before rename')
})
it('uses the existing print handle instead of spawning another session writer',async()=>{
 const f=fixture(),rename=vi.fn(async()=>{}),conversation={owner:{handle:{renameSession:rename}}}
 mockService<Services,'cli'>('cli',{claudeCode:{getNativeTerminal:vi.fn(),getConversation:vi.fn(()=>conversation),renameSession:f.fallback} as never})
 await f.run();expect(repository.threadQueries.byId(f.id)?.topic).toBe('Requested title');expect(rename).toHaveBeenCalledWith('Requested title','native-session');expect(f.fallback).not.toHaveBeenCalled()
})

function suggestionFixture(live: boolean) {
 const f=fixture();
 repository.chatCommands.addMessage({threadId:f.id,sender:'user',text:'Review migration notes'});
 const handle={suggestSessionTitle:vi.fn(async (): Promise<string | null> =>'Native release review'),renameSession:vi.fn(async()=>{}),close:vi.fn(async()=>{})};
 const query=vi.fn(async()=>handle), conversation=live?{owner:{sessionId:'native-session',handle}}:undefined;
 mockService<Services,'cli'>('cli',{claudeCode:{getNativeTerminal:vi.fn(),getConversation:vi.fn(()=>conversation),query} as never});
 return {...f,handle,query,suggest:()=>action({command:'cc-rename',threadId:f.id,text:''},services)};
}

it('asks the current print session for a title and renames only after it replies', async () => {
 const f=suggestionFixture(true);
 expect((await f.suggest()).text).toBe('Renamed to: Native release review');
 expect(f.handle.suggestSessionTitle).toHaveBeenCalledWith('[User] Review migration notes');
 expect(f.handle.renameSession).toHaveBeenCalledWith('Native release review','native-session');
 expect(f.query).not.toHaveBeenCalled();expect(f.handle.close).not.toHaveBeenCalled();
 expect(repository.threadQueries.byId(f.id)?.topic).toBe('Native release review');
 expect(repository.chatQueries.threadData(f.id)?.messages).toHaveLength(1);
});

it('reuses and closes one resumed process for a dormant session', async () => {
 const f=suggestionFixture(false);
 await f.suggest();
 expect(f.query).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({cwd:'/fixture',resume:'native-session',keepStdinOpen:true}));
 expect(f.handle.renameSession).toHaveBeenCalledWith('Native release review','native-session');
 expect(f.handle.close).toHaveBeenCalledOnce();
});

it('keeps a concurrent manual name and declines an empty native suggestion', async () => {
 const f=suggestionFixture(true);
 f.handle.suggestSessionTitle.mockImplementationOnce(async()=>{
  repository.threadCommands.update(f.id,{topic:'New manual name'});
  return 'Late generated name';
 });
 expect((await f.suggest()).text).toContain('thread name changed');
 expect(repository.threadQueries.byId(f.id)?.topic).toBe('New manual name');
 f.handle.suggestSessionTitle.mockResolvedValueOnce(null);
 expect((await f.suggest()).text).toContain('did not suggest a usable title');
 expect(repository.threadQueries.byId(f.id)?.topic).toBe('New manual name');
 expect(f.handle.renameSession).not.toHaveBeenCalled();
});
