import { claudeTerminalSettingsUpdateRuntime } from './terminal-settings-update-runtime.ts'
import { claudeTerminalSettingsConsentRuntime } from './terminal-settings-consent-runtime.ts'
import { claudeTerminalSettingsGroupRuntime } from './terminal-settings-group-runtime.ts'
import { claudeTerminalSettingsModelRuntime } from './terminal-settings-model-runtime.ts'

/** Project only original Config editor-opening controls from its owned element tree. */
export const claudeTerminalSettingsEditorRuntime = String.raw`
${claudeTerminalSettingsModelRuntime}
${claudeTerminalSettingsGroupRuntime}
${claudeTerminalSettingsConsentRuntime}
${claudeTerminalSettingsUpdateRuntime}
function nativeSettingsConfig(n,entry){
 const frame=nativeSettingsFrame(n,entry);
 if(frame.panel.selectedTab!=='Config')throw Error('Native Config editor is unavailable');
 const pending=[frame.owner.child],seen=new Set(),owners=[];
 while(pending.length){
  const fiber=pending.pop();if(!fiber||seen.has(fiber))continue;
  if(seen.size>=4096)throw Error('Native Config traversal exceeded bound');seen.add(fiber);
  const props=fiber.memoizedProps;
  if(typeof fiber.type==='function'&&props?.onClose===entry.originalProps.onClose&&typeof props.setTabsHidden==='function'){
   const hash=createHash('sha256').update(Function.prototype.toString.call(fiber.type)).digest('hex');
   if(!['a1aa9ebc9d9b0fd2c2c81e4ebf23ba9357260ebd2ddf924aa4322931122d6df0','f9c1d43d75a5b3536ba40462166d47979c88ee4e471ccbe19e493a83984d0707'].includes(hash))throw Error('Native Config producer changed');
   owners.push(fiber);
  }
  if(fiber.sibling)pending.push(fiber.sibling);if(fiber.child)pending.push(fiber.child);
 }
 if(owners.length===0)throw Error('Native Config is not ready');
 if(owners.length!==1)throw Error('Native Config is not uniquely mounted');
 return {frame,owner:owners[0]};
}
function nativeSettingsMountedDescriptors(n,entry){
 const {owner}=nativeSettingsConfig(n,entry),seen=new Set(),matches=[];let hook=owner.memoizedState;
 while(hook){
  if(seen.has(hook)||seen.size>=512)throw Error('Native Config descriptors exceeded bound');seen.add(hook);
  const state=hook.memoizedState,rows=Array.isArray(state)?state[0]:undefined;
  if(Array.isArray(rows)&&rows.length<=256&&rows.some(row=>row?.id==='showExternalIncludesDialog'||row?.id==='autoUpdatesChannel')&&rows.every(row=>row&&typeof row.id==='string'&&typeof row.label==='string'&&['boolean','enum','managedEnum'].includes(row.type)&&typeof row.onChange==='function'))matches.push(rows);
  hook=hook.next;
 }
 if(matches.length===0)return [];
 if(matches.length!==1)throw Error('Native Config descriptor is ambiguous');
 return matches[0];
}
function nativeSettingsMountedConsentRows(n,entry){
 const source=nativeSettingsMountedDescriptors(n,entry).filter(row=>row.id==='showExternalIncludesDialog');
 if(source.length===0)return [];
 if(source.length!==1)throw Error('Native Config consent descriptor is ambiguous');const row=source[0];
 if(row.type!=='managedEnum'||!['true','false'].includes(row.value)||row.label.length>16384||row.lock!==undefined&&(typeof row.lock!=='object'||typeof row.lock.reason!=='string'||row.lock.reason.length>16384))throw Error('Native Config consent descriptor changed');
 return [{key:row.id,label:row.label,kind:'text',value:row.value,isLocked:row.lock!==undefined,...row.lock?{lockReason:row.lock.reason}:{}}];
}
async function refreshNativeSettingsConfigCallbacks(n,entry,handles,signal){
 const expected=handles.map(handle=>handle.row).filter(row=>['autoUpdatesChannel','remoteHomeSettings'].includes(row.key));
 if(!expected.length)return false;
 const frame=nativeSettingsFrame(n,entry),commit=entry.settingsCommit;
 // A scalar commit is recorded only after the original coordinator returns. Its changed source value is acknowledgement.
 const scalarAcknowledged=commit?.scalar===true&&handles.some(handle=>handle.row.key===commit.key&&!Object.is(handle.row.value,commit.before));
 if(frame.panel.selectedTab!=='Config'||frame.panel.hidden||entry.settingsEditorLease||commit&&!scalarAcknowledged||entry.settingsBusy&&!scalarAcknowledged)return false;
 const descriptors=nativeSettingsMountedDescriptors(n,entry);
 const stale=expected.some(row=>{const mounted=descriptors.filter(item=>item.id===row.key);if(mounted.length>1)throw Error('Native Config descriptor is ambiguous');return mounted.length!==1||!Object.is(mounted[0].value,row.value);});
 if(!stale)return false;
 if(entry.settingsConfigRefresh)throw Error('Native Settings refresh is already pending');
 entry.settingsConfigRefresh=true;
 try{
  // Original tabs unmount Config. Re-entering binds its readers and callbacks together, without a writer.
  await selectNativeSettingsTab(n,entry,'Status',signal);
  await selectNativeSettingsTab(n,entry,'Config',signal);
  await waitForNativeSettingsConfig(n,entry,signal);
  return true;
 }finally{delete entry.settingsConfigRefresh;}
}
function sameNativeSettingsFiber(a,b){
 return a===b||!!(a&&b&&a.type===b.type&&a.key===b.key&&a.alternate===b&&b.alternate===a);
}
function currentNativeSettingsFiber(owner,target){
 const pending=[owner],seen=new Set(),matches=[];
 while(pending.length){
  const fiber=pending.pop();if(!fiber||seen.has(fiber))continue;
  if(seen.size>=4096)throw Error('Native Settings live editor traversal exceeded bound');seen.add(fiber);
  if(sameNativeSettingsFiber(fiber,target))matches.push(fiber);
  if(fiber!==owner&&fiber.sibling)pending.push(fiber.sibling);if(fiber.child)pending.push(fiber.child);
 }
 if(matches.length!==1)throw Error('Native Settings editor changed while reading');return matches[0];
}
async function waitForNativeSettingsConfig(n,entry,signal){
 const until=Date.now()+1500;
 while(true){
  signal?.throwIfAborted();entry.current();if(entry.closed||entry.answered)throw Error('Native Config owner expired');
  if(nativeSettingsFrame(n,entry).panel.selectedTab!=='Config')return;
  try{nativeSettingsConfig(n,entry);return;}
  catch(error){if(error.message!=='Native Config is not ready'||Date.now()>=until)throw error;}
  await new Promise(resolve=>setTimeout(resolve,40));
 }
}
async function waitForNativeSettingsEditor(n,entry,signal){
 const until=Date.now()+1500;
 while(true){
  try{return await readNativeSettingsEditor(n,entry,signal);}
  catch(error){
   const readWasReplaced=entry.settingsEditorKey==='showExternalIncludesDialog'&&
    ['Native Settings editor changed while reading','Native consent changed while reading'].includes(error.message);
   if(Date.now()>=until||entry.closed||entry.answered||
    !readWasReplaced&&!['Native Config is not ready','Native Settings editor is not ready'].includes(error.message))throw error;
  }
  signal?.throwIfAborted();entry.current();await new Promise(resolve=>setTimeout(resolve,40));
 }
}
async function nativeSettingsEditorOpeners(n,entry){
 const {qh}=await import('/$bunfs/root/chunk-07y7va8x.js');
 const {frame,owner}=nativeSettingsConfig(n,entry);if(frame.panel.hidden)throw Error('Native Config editor is unavailable');
 const owners=[owner];
 let questionTimeout;
 const nodes=[owners[0]],fibers=new Set(),elements=new Set(),openers=new Map(),notices=new Map();
 while(nodes.length){
  const item=nodes.pop();if(!item||typeof item!=='object')continue;
  if(fibers.size+elements.size>=8192)throw Error('Native Config elements exceeded bound');
  if(Array.isArray(item)){if(elements.has(item))continue;elements.add(item);nodes.push(...item);continue;}
  if(Object.hasOwn(item,'memoizedProps')){
   if(fibers.has(item))continue;fibers.add(item);nodes.push(item.memoizedProps?.children);if(item.child)nodes.push(item.child);if(item!==owners[0]&&item.sibling)nodes.push(item.sibling);continue;
  }
  if(elements.has(item))continue;elements.add(item);
  if(item.type===qh.Field&&typeof item.key==='string'){
   const control=item.props?.children;
   if(item.key==='askUserQuestionTimeout'&&control?.type===qh.Select&&!control.props?.disabled){
    const {onChange,value,options}=control.props;
    if(typeof onChange!=='function'||typeof value!=='string'||!Array.isArray(options)||options.length>16||!options.every(option=>typeof option?.value==='string'))throw Error('Native question timeout selector changed');
    const values=options.map(option=>option.value);
    if(questionTimeout&&questionTimeout.callback!==onChange)throw Error('Native question timeout selector is ambiguous');
    questionTimeout={callback:onChange,value,options:values};
   }
   if(item.key==='remoteHomeSettings'&&typeof item.props?.description==='string'){if(item.props.description.length>16384)throw Error('Native cloud settings notice exceeded bound');notices.set(item.key,item.props.description);}
   if(item.key==='remoteHomeSettings'&&control?.type===qh.Toggle&&control.props?.value===false&&!control.props.disabled&&typeof control.props.onChange==='function'){
    if(openers.has(item.key))throw Error('Native Config editor is ambiguous');
    openers.set(item.key,{callback:control.props.onChange,label:item.props?.label,toggle:true});
   }
   if(control&&!control.props?.disabled&&(control.type===qh.Button||control.type===qh.Link)){
    const callback=control.type===qh.Button?control.props?.onPress:control.props?.onOpen;
    if(typeof callback==='function'){
     if(openers.has(item.key)&&openers.get(item.key).callback!==callback)throw Error('Native Config editor is ambiguous');
     openers.set(item.key,{callback,label:item.props?.label});
    }
   }
  }
  nodes.push(item.props?.children);
 }
 entry.current();const current=nativeSettingsFrame(n,entry);
 if(entry.closed||entry.answered||!sameNativeSettingsFiber(current.owner,frame.owner)||current.panel!==frame.panel)throw Error('Native Config owner changed');
 return {owner:owners[0],openers,notices,questionTimeout};
}
async function changeNativeQuestionTimeout(n,entry,row,value,signal){
 if(row.isLocked||row.kind!=='choice'||typeof value!=='string'||!row.options?.includes(value))throw Error('Native question timeout choice is unavailable');
 signal.throwIfAborted();
 const before=await nativeSettingsEditorOpeners(n,entry),candidate=before.questionTimeout;
 if(!candidate||candidate.value!==row.value||JSON.stringify(candidate.options)!==JSON.stringify(row.options))throw Error('Native question timeout selector is unavailable');
 const current=await nativeSettingsEditorOpeners(n,entry);
 signal.throwIfAborted();entry.current();
 if(entry.closed||entry.answered||!sameNativeSettingsFiber(current.owner,before.owner)||current.questionTimeout?.callback!==candidate.callback||current.questionTimeout.value!==candidate.value||JSON.stringify(current.questionTimeout.options)!==JSON.stringify(candidate.options))throw Error('Native question timeout selector changed before saving');
 // Claude restricts this setting to the Config panel. Its mounted Select runs the original callback.
 await awaitNativeSettingsReading(candidate.callback(value),signal);
}
async function activateNativeSettingsEditor(n,entry,key,visibleKeys,signal){
 signal?.throwIfAborted();
 if(typeof key!=='string'||!visibleKeys.has(key))throw Error('Native setting is no longer visible');
 const before=await nativeSettingsEditorOpeners(n,entry),candidate=before.openers.get(key);
 if(!candidate)throw Error('Native setting has no available editor');
 const current=await nativeSettingsEditorOpeners(n,entry);
 signal?.throwIfAborted();entry.current();
 if(entry.closed||entry.answered||!sameNativeSettingsFiber(current.owner,before.owner)||current.openers.get(key)?.callback!==candidate.callback)throw Error('Native Config editor changed before opening');
 // The original row callback owns locks, consent and editor selection. Never call a row writer here.
 return await awaitNativeSettingsReading(candidate.toggle?candidate.callback(true):candidate.callback(),signal);
}
async function readNativeSettingsEditor(n,entry,signal){
 if(['autoUpdatesChannel','remoteHomeSettings'].includes(entry.settingsEditorKey))return readNativeSettingsUpdate(n,entry,signal);
 if(['agentsView','notifChannel'].includes(entry.settingsEditorKey))return readNativeSettingsGroup(n,entry,signal);
 signal?.throwIfAborted();const {frame,owner}=nativeSettingsConfig(n,entry);
 if(!frame.panel.hidden)return;
 const hashes={consent:['ad3e5ce00cca9d8367d4e0c7eec49d59869976545909720c991feec8956ae662','e0661d2d24d7b61a4282eb159eea4b35521c1631d1b6c7a4314348ba21da070c'],model:['cc13401c36b04a99e33d816a7f89fa08eaad44657a2933747d41c1b839be8451','c0cf4bcdab4f51bf2da39b356899e179c0a8f40f309822461c09d46c4a0e7040'],theme:['0333a3f408c68ec72bd8c5d0777f46e5e145c460013adb5a0ff665bbf7162ae7','b9f5ab35590945b214b817f84d10a4cb1469872f52ab96cc93f8a47613b31987'],language:['080eee2fde8fe097c91811244a1dc193b139c7df65f12765827c4117230eace6','4251c8f399ee8c6b3dfe922dfa46ef8adfa3e34dc8de1d52aec1b1aaa617b3e9'],choice:['e4dae558e89660907f9bba0c9481fcbc49b0b2efb6c32e5695b4799212e419a5','0b150b8f2b7cf9d0b6626c3c9bb48f124bfa8e660bd23a8d9251e24fdfd699e3'],form:['7fa52a5f24b4241caf7eca5d99985519e0a485aab0f347cc323ba1a92f3ffa0c','e2474315a210faf7b3cbaab9c4b40793486c2f19ed4b0a997e16fede82b933b4']};
 const pending=[owner.child],seen=new Set(),matches=[];
 while(pending.length){
  const fiber=pending.pop();if(!fiber||seen.has(fiber))continue;
  if(seen.size>=4096)throw Error('Native Settings editor traversal exceeded bound');seen.add(fiber);
  if(typeof fiber.type==='function'){
   const hash=createHash('sha256').update(Function.prototype.toString.call(fiber.type)).digest('hex');
   let kind=Object.keys(hashes).find(key=>hashes[key].includes(hash));if(['7a75ef860f505658cc6d6bf1c39bd26ab265f7849ec6e6e25a693cd147a89270','5086145442ea1552b1fcb76267a376e9e083bf0056bf30262bba2eda09408bcf'].includes(hash))kind='outputStyle';if(kind){matches.push({kind,fiber,props:fiber.memoizedProps});if(kind==='model'||kind==='consent'){if(fiber.sibling)pending.push(fiber.sibling);continue;}}
  }
  if(fiber.sibling)pending.push(fiber.sibling);if(fiber.child)pending.push(fiber.child);
 }
 if(matches.length===0)throw Error('Native Settings editor is not ready');
 if(matches.length!==1)throw Error('Native Settings editor is not uniquely supported');
 const match=matches[0],p=match.props;let controls=p,cancelFiber,cancelProps,languageInput,themeCache,modelControl,consentControl;
 if(match.kind==='outputStyle'){
  const caches=match.fiber.updateQueue?.memoCache?.data?.filter(cache=>Array.isArray(cache)&&cache.length===15);
  const consumer=caches?.length===1?caches[0][9]?.props?.children?.[1]?.props?.children?.props:undefined;
  if(!consumer||consumer.styleOptionsPromise!==caches[0][7]||consumer.onComplete!==p?.onComplete||consumer.initialStyle!==p.initialStyle||typeof p.onComplete!=='function'||typeof p.onCancel!=='function')throw Error('Native output style callbacks changed');
  cancelFiber=match.fiber;cancelProps=p;
  controls={options:await awaitNativeSettingsReading(consumer.styleOptionsPromise,signal),defaultValue:consumer.initialStyle,onChange:p.onComplete,onCancel:p.onCancel};
 }
 if(match.kind==='consent'){if(entry.settingsEditorKey!=='showExternalIncludesDialog')throw Error('Native consent owner changed');consentControl=nativeSettingsConsentControl(match);if(consentControl.typed)return await readNativeSettingsTypedConsent(n,entry,signal,owner,match,consentControl);controls={...consentControl.controls,onCancel:consentControl.cancel};match.kind='choice';}
 if(match.kind==='model'){modelControl=nativeSettingsModelControl(match);controls={...modelControl.controls,onCancel:p.onCancel};}
 if(match.kind==='theme'){
  const caches=match.fiber.updateQueue?.memoCache?.data?.filter(cache=>Array.isArray(cache)&&cache.length===109);
  const cache=caches?.length===1?caches[0]:undefined,picker=cache?.[72]?.props;
  if(!cache||!picker||p.skipExitHandling!==true||p.onCustomTheme!==undefined||cache[61]!==p.onThemeSelect||cache[14]!==p.onCancel||cache[62]!==cache[30]||cache[56]!==cache[30]||picker.onFocus!==cache[57]||picker.onSelect!==cache[63]||typeof cache[57]!=='function'||typeof cache[63]!=='function'||typeof cache[15]!=='function'||typeof cache[11]!=='function'||typeof cache[54]!=='string'||typeof cache[65]!=='string')throw Error('Native Theme picker callbacks changed');
  themeCache={cache,options:cache[30],preview:cache[54],value:cache[65],picker:cache[72],sample:cache[84],cancel:cache[15],toggle:cache[11]};
  controls={options:cache[30],selectedValue:cache[65],onChange:value=>cache[63](themeCache.options.findIndex(option=>option.value===value)),onPreview:value=>cache[57](themeCache.options.findIndex(option=>option.value===value)),onToggle:cache[0]===null?cache[11]:undefined,onCancel:cache[15]};
 }
 if(match.kind==='language'){
  const caches=match.fiber.updateQueue?.memoCache?.data?.filter(cache=>Array.isArray(cache)&&cache.length===13);
  const cache=caches?.length===1?caches[0]:undefined,input=cache?.[9]?.props?.children?.[1]?.props;
  if(!input||cache[2]!==p.onComplete||cache[3]!==input.onSubmit||cache[7]!==input.onSubmit||cache[8]!==input.value||typeof input.value!=='string'||typeof input.onChange!=='function'||typeof input.onSubmit!=='function'||typeof p.onCancel!=='function')throw Error('Native Language input callbacks changed');
  languageInput=input;
  controls={title:entry.settingsEditorLabel??'Language',subtitle:cache[10]?.props?.children,fields:[{type:'text',key:'language',label:cache[4]?.props?.children}],values:{language:input.value},onChange:(_key,value)=>input.onChange(value),onSubmit:input.onSubmit,onCancel:p.onCancel};
 }
 if(!controls||typeof controls.onChange!=='function'||typeof controls.onCancel!=='function')throw Error('Native Settings editor callbacks changed');
 const text=async(value)=>{const result=await awaitNativeSettingsReading(nativeGenericPermissionText(n,value),signal);if(typeof result!=='string'||result.length>65536)throw Error('Native Settings editor text exceeded bound');return result;};
 let snapshot;
 if(match.kind==='choice'||match.kind==='outputStyle'||match.kind==='theme'||match.kind==='model'){
  if(!Array.isArray(controls.options)||controls.options.length>256)throw Error('Native Settings editor option limit exceeded');
  const options=[],values=new Set();
  for(const option of controls.options){
   if(option.type==='input'||typeof option.value!=='string'||option.value.length>16384||values.has(option.value))throw Error('Native Settings editor option changed');values.add(option.value);
   options.push({value:option.value,label:await text(option.label),...(option.description??(themeCache?option.origin:undefined))!=null?{description:await text(option.description??option.origin)}:{},disabled:option.disabled===true,...modelControl&&option.description!=null?{descriptionAnsi:await awaitNativeSettingsReading(nativeGenericPermissionText(n,option.description,true),signal)}:{}});
   if(options.at(-1).descriptionAnsi?.length>65536)throw Error('Native Model description exceeded bound');
  }
  let value=controls.selectedValue??controls.defaultValue;
  if(typeof value==='symbol'){const {Fi}=await import('/$bunfs/root/chunk-0d2czwx3.js');if(value!==Fi)throw Error('Native Settings editor selection changed');value=controls.defaultValue;}
  if(value!==undefined&&typeof value!=='string')throw Error('Native Settings editor selection changed');
  snapshot={kind:'choice',...typeof entry.settingsEditorLabel==='string'?{title:entry.settingsEditorLabel}:{},options,...typeof value==='string'?{value}:{},disabled:controls.isDisabled===true||controls.disableSelection===true||!!controls.refuseInput};
  if(modelControl)snapshot.model={...modelControl.focusValue!==undefined?{focusValue:modelControl.focusValue}:{},...modelControl.draftEffort!==undefined?{draftEffort:modelControl.draftEffort}:{},description:await text(modelControl.description),effortText:await text(modelControl.detail),canAdjustEffort:modelControl.canAdjust,...modelControl.fastNotice?{fastModeNotice:await text(modelControl.fastNotice)}:{}};
  if(themeCache){const lines=themeCache.cache[77]?.lines;if(!Array.isArray(lines)||lines.length>256||lines.some(line=>typeof line!=='string'||line.length>16384||line.includes('\n')||![' ','+','-'].includes(line[0])))throw Error('Native Theme sample changed');const palette=nativeThemePalette(n);themeCache.palette=JSON.stringify(palette);const detail=await awaitNativeSettingsReading(nativeGenericPermissionDetail(n,'Theme preview',themeCache.sample),signal);if(typeof palette.text!=='string'||typeof palette.inverseText!=='string')throw Error('Native Theme preview palette changed');snapshot.preview={theme:{text:palette.text,inverseText:palette.inverseText},text:detail.value,...detail.ansi!==undefined?{ansi:detail.ansi}:{},lines:[...lines],caption:await text(themeCache.cache[81])};snapshot.previewValue=themeCache.preview;snapshot.canPreview=true;snapshot.canToggleSyntax=typeof controls.onToggle==='function';}
 }else{
  if(!Array.isArray(controls.fields)||controls.fields.length>64||typeof controls.onSubmit!=='function'||!controls.values||typeof controls.values!=='object')throw Error('Native Settings form changed');
  const fields=[],keys=new Set();
  for(const field of controls.fields){
   if(field.type!=='text'||typeof field.key!=='string'||field.key.length>4096||keys.has(field.key)||typeof controls.values[field.key]!=='string'||controls.values[field.key].length>16384)throw Error('Native Settings form field is unsupported');keys.add(field.key);
   fields.push({key:field.key,label:await text(field.label),value:controls.values[field.key]});
  }
  snapshot={kind:'form',title:await text(controls.title),...controls.subtitle?{description:await text(controls.subtitle)}:{},submitLabel:await text(controls.submitLabel??'Save'),fields};
 }
 if(consentControl){const description=await text(consentControl.disclosure);snapshot.title=consentControl.title;snapshot.consent={description,links:consentControl.links,cancelLabel:consentControl.cancelLabel,defaultFocusValue:consentControl.controls.defaultFocusValue};}
 if(themeCache&&(JSON.stringify(nativeThemePalette(n))!==themeCache.palette||themeCache.cache[30]!==themeCache.options||themeCache.cache[54]!==themeCache.preview||themeCache.cache[65]!==themeCache.value||themeCache.cache[72]!==themeCache.picker||themeCache.cache[84]!==themeCache.sample||themeCache.cache[15]!==themeCache.cancel||themeCache.cache[11]!==themeCache.toggle))throw Error('Native Theme changed while reading');
 if(consentControl&&(consentControl.cache[27]!==consentControl.modal||consentControl.cache[36]!==consentControl.view||consentControl.pickerCache[31]!==consentControl.picker))throw Error('Native consent changed while reading');
 signal?.throwIfAborted();entry.current();const current=nativeSettingsConfig(n,entry);
 if(entry.closed||entry.answered||!sameNativeSettingsFiber(current.owner,owner)||current.frame.panel!==frame.panel||currentNativeSettingsFiber(current.owner,match.fiber).memoizedProps!==p||consentControl&&(currentNativeSettingsFiber(current.owner,match.fiber).updateQueue?.memoCache?.data?.filter(cache=>Array.isArray(cache)&&cache.length===37)?.[0]!==consentControl.cache||currentNativeSettingsFiber(current.owner,consentControl.pickerFiber).updateQueue?.memoCache?.data?.filter(cache=>Array.isArray(cache)&&cache.length===32)?.[0]!==consentControl.pickerCache)||modelControl&&currentNativeSettingsFiber(current.owner,match.fiber).child?.memoizedProps!==modelControl.root||themeCache&&currentNativeSettingsFiber(current.owner,match.fiber).updateQueue?.memoCache?.data?.filter(cache=>Array.isArray(cache)&&cache.length===109)?.[0]!==themeCache.cache||languageInput&&currentNativeSettingsFiber(current.owner,match.fiber).updateQueue?.memoCache?.data?.filter(cache=>Array.isArray(cache)&&cache.length===13)?.[0]?.[9]?.props?.children?.[1]?.props!==languageInput||cancelFiber&&currentNativeSettingsFiber(current.owner,cancelFiber).memoizedProps!==cancelProps)throw Error('Native Settings editor changed while reading');
 const revisionSource=modelControl?{snapshot,policy:entry.settingsModelPolicy}:snapshot;
 return {snapshot,revision:createHash('sha256').update(JSON.stringify(revisionSource)).digest('hex'),owner:current.owner,fiber:currentNativeSettingsFiber(current.owner,match.fiber),props:p,actions:controls,consentControl,cancelProps,languageInput,themeCache,modelControl};
}
async function actNativeSettingsEditor(n,entry,request,signal,retiringModel=false){
 if(['agentsView','notifChannel'].includes(entry.settingsEditorKey))return actNativeSettingsGroup(n,entry,request,signal);
 const before=await readNativeSettingsEditor(n,entry,signal);
 if(!before||before.revision!==request.revision)throw Error('Native Settings editor changed; refresh before editing');
 const p=before.props,actions=before.actions;let callback,args=[],validationProblem;
 if(request.action==='cancel')callback=actions.onCancel;
 else if(request.action==='answer'&&before.typedConsent&&typeof request.value==='string'&&request.value.length<=16384){callback=actions.onSubmit;args=[request.value];}
 else if(['select','preview','focusModel'].includes(request.action)&&before.snapshot.kind==='choice'){
  const option=before.snapshot.options.find(option=>option.value===request.value);
  if(before.snapshot.disabled||!option||option.disabled)throw Error('Native Settings choice is unavailable');
  callback=request.action==='focusModel'?before.modelControl?.controls.onFocus:request.action==='preview'?actions.onPreview:actions.onChange;if(typeof callback!=='function')throw Error('Native Settings preview is unavailable');args=[option.value];
 }else if(request.action==='adjustEffort'&&before.snapshot.model?.canAdjustEffort&&['left','right'].includes(request.direction)){
  callback=before.modelControl.adjust;args=[request.direction];
 }else if(request.action==='toggleSyntax'&&before.snapshot.kind==='choice'&&before.snapshot.canToggleSyntax){
  callback=actions.onToggle;
 }else if(request.action==='change'&&before.snapshot.kind==='form'){
  if(!before.snapshot.fields.some(field=>field.key===request.key)||typeof request.value!=='string'||request.value.length>16384)throw Error('Native Settings form change is invalid');
  callback=actions.onChange;args=[request.key,request.value];
 }else if(request.action==='submit'&&before.snapshot.kind==='form'){
  for(const field of actions.fields){
   if(typeof field.validate!=='function')continue;
   const problem=await awaitNativeSettingsReading(field.validate(actions.values[field.key]),signal);
   if(typeof problem==='string'){if(problem.length>16384)throw Error('Native Settings validation exceeded bound');validationProblem=problem;break;}
   if(problem!==undefined&&problem!==null)throw Error('Native Settings validation contract changed');
  }
  callback=actions.onSubmit;
 }else throw Error('Native Settings editor action is unavailable');
 const current=await readNativeSettingsEditor(n,entry,signal);
 signal?.throwIfAborted();entry.current();
 if(entry.closed||entry.answered||!current||!sameNativeSettingsFiber(current.owner,before.owner)||!sameNativeSettingsFiber(current.fiber,before.fiber)||current.props!==p||current.cancelProps!==before.cancelProps||current.updateChoice!==before.updateChoice||before.typedConsent&&(current.typedConsent?.cache!==before.typedConsent.cache||current.typedConsent?.root!==before.typedConsent.root||current.typedConsent?.submit!==before.typedConsent.submit||current.typedConsent?.keyDown!==before.typedConsent.keyDown)||['autoUpdatesChannel','remoteHomeSettings'].includes(entry.settingsEditorKey)&&(current.actions.onChange!==before.actions.onChange||current.actions.onCancel!==before.actions.onCancel)||before.consentControl&&(current.consentControl?.modal!==before.consentControl.modal||current.consentControl?.view!==before.consentControl.view||current.consentControl?.picker!==before.consentControl.picker)||current.languageInput!==before.languageInput||before.modelControl&&(current.modelControl?.root!==before.modelControl.root||current.modelControl?.controls!==before.modelControl.controls||current.modelControl?.adjust!==before.modelControl.adjust)||before.themeCache&&(current.themeCache?.picker!==before.themeCache.picker||current.themeCache?.sample!==before.themeCache.sample||current.themeCache?.cancel!==before.themeCache.cancel||current.themeCache?.toggle!==before.themeCache.toggle)||current.revision!==before.revision)throw Error('Native Settings editor changed before action');
 if(before.modelControl&&entry.settingsModelPolicy!==undefined&&entry.settingsModelPolicy!==nativeModelPolicyKey()&&!(retiringModel&&request.action==='cancel'))throw Error('Native model policy changed; refresh before editing');
 if(validationProblem!==undefined)return {problem:validationProblem};
 await awaitNativeSettingsReading(callback(...args),signal);
 if(entry.settingsEditorKey==='remoteHomeSettings'){
  // The native guarded handler returns before its async persistence result calls onDone.
  const until=Date.now()+5000;
  while(nativeSettingsFrame(n,entry).panel.hidden){
   signal?.throwIfAborted();entry.current();if(entry.closed||entry.answered)throw Error('Native cloud settings owner expired');
   if(Date.now()>=until)throw Error('Claude Code has not completed the cloud settings decision. Refresh to check its result.');
   await new Promise(resolve=>setTimeout(resolve,40));
  }
 }
 return {};
}
async function saveNativeSettingsEditor(n,entry,revision,values,signal){
 let current=await readNativeSettingsEditor(n,entry,signal);
 if(!current||current.revision!==revision||current.snapshot.kind!=='form')throw Error('Native Settings form changed; refresh before saving');
 // Typed source owns a guarded whole-answer handler; desktop draft editing stays local until Submit.
 if(current.typedConsent){
  if(!values||typeof values!=='object'||Array.isArray(values)||Object.keys(values).length!==1||Object.keys(values)[0]!=='answer'||typeof values.answer!=='string'||values.answer.length>16384)throw Error('Native typed consent answer changed');
  return await actNativeSettingsEditor(n,entry,{action:'answer',revision:current.revision,value:values.answer},signal);
 }
 const fields=current.snapshot.fields,keys=new Set(fields.map(field=>field.key)),owner=current.owner;
 if(!values||typeof values!=='object'||Array.isArray(values)||Object.keys(values).length!==keys.size||Object.keys(values).some(key=>!keys.has(key)))throw Error('Native Settings form values changed');
 for(const field of fields){
  const value=values[field.key];if(typeof value!=='string'||value.length>16384)throw Error('Native Settings form value is invalid');
 }
 for(const field of fields){
  const value=values[field.key];if(current.snapshot.fields.find(item=>item.key===field.key)?.value===value)continue;
  await actNativeSettingsEditor(n,entry,{action:'change',revision:current.revision,key:field.key,value},signal);
  const until=Date.now()+1500;
  while(true){
   signal?.throwIfAborted();entry.current();current=await readNativeSettingsEditor(n,entry,signal);
   if(!current||!sameNativeSettingsFiber(current.owner,owner)||current.snapshot.kind!=='form')throw Error('Native Settings form replaced while editing');
   if(current.snapshot.fields.find(item=>item.key===field.key)?.value===value)break;
   if(Date.now()>=until)throw Error('Native Settings form did not acknowledge its draft');
   await new Promise(resolve=>setTimeout(resolve,40));
  }
 }
 return await actNativeSettingsEditor(n,entry,{action:'submit',revision:current.revision},signal);
}
`
