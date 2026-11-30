/** Canonical source facts stay inside the owning native process. */
export const claudeNativeToolResultRuntime = String.raw`function nativeToolResultFacts(messages,id,resultUuid,assistantUuid){
 const results=messages.filter(row=>row.uuid===resultUuid&&row.type==='user').flatMap(row=>Array.isArray(row.message?.content)?row.message.content.filter(block=>block.type==='tool_result'&&block.tool_use_id===id).map(block=>({row,block})):[]);
 const calls=messages.filter(row=>row.uuid===assistantUuid&&row.type==='assistant').flatMap(row=>Array.isArray(row.message?.content)?row.message.content.filter(block=>block.type==='tool_use'&&block.id===id):[]);
 if(results.length!==1||calls.length!==1||typeof calls[0].name!=='string')return;
 const {row,block}=results[0],call=calls[0],content=block.content;
 if(row.sourceToolAssistantUUID!==undefined&&row.sourceToolAssistantUUID!==assistantUuid)return;
 const text=typeof content==='string'?content:Array.isArray(content)?content.filter(item=>item.type==='text').map(item=>item.text).join('\n'):'';
 // Original media results carry base64; keep their bounded payload local, separate from drawing/text limits.
 if(text.length>65536||JSON.stringify(row.toolUseResult??null).length>32*1024*1024)return;
 return {message:row,messages,block,call,props:{tool_use_id:id,tool:call.name,output:row.toolUseResult,isErrored:block.is_error===true},text,fingerprint:JSON.stringify([assistantUuid,call,row.uuid,block,row.toolUseResult])};
}
function nativeToolResultWireProps(props){
 if(JSON.stringify(props.output??null).length<=65536)return {props};
 const {output,...presentation}=props;
 return {props:presentation,output_in_native_process:true};
}
function nativePrintToolRender(value,binding,sessionId,isInterruptedCall){
 const p=value.props??{},pairedUse=value.component==='ToolUse'&&p.print_tool===true;
 const addressedResult=value.component==='ToolResult'&&(p.print_tool===true||Object.hasOwn(p,'source_uuid'));
 if(!pairedUse&&!addressedResult)return value;
 if(value.surface!=='desktop'||p.session_id!==String(sessionId)||typeof binding?.messages!=='function')throw Error('Print tool session is unavailable or changed');
 if(typeof p.source_uuid!=='string'||typeof p.assistant_uuid!=='string')throw Error('Print tool source is unavailable');
 const facts=nativeToolResultFacts(binding.messages(),value.requestId,p.source_uuid,p.assistant_uuid);
 if(!facts)throw Error('Print tool does not match its original source');
 // Native interrupted results take a separate terminal path. Keep their existing app fallback.
 if((pairedUse||p.print_tool===true)&&facts.props.isErrored&&
    (typeof isInterruptedCall!=='function'||isInterruptedCall(facts.message)))throw Error('Print tool interruption requires its original presentation');
 if(pairedUse)return {...value,props:{...facts.props,input:facts.call.input,isRunning:false,isInterrupted:false}};
 const display=p.print_tool===true&&facts.props.isErrored
  ? (facts.text.match(/^\s*<tool_use_error>([\s\S]*?)<\/tool_use_error>\s*$/)?.[1]??facts.text).trim()
  : facts.text;
 const text=p.print_tool===true&&display.length>120?display.slice(0,117)+'…':display;
 if((!p.print_mcp&&p.text!==text)||p.tool!==facts.props.tool||p.isErrored!==facts.props.isErrored)throw Error('Print tool result does not match its original source');
 return {...value,props:facts.props};
}
`
