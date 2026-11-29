/** Observe admitted paints on existing original terminal mounts; never register a new native target. */
export const claudeTerminalRasterRuntime = String.raw`function createNativeRasterMirrors(callbacks){
 const entries=new Map(),observed=new Map();
 const identity=scope=>JSON.stringify([scope.client_id,scope.component,scope.instance_id]);
 function unwatch(record,mount){
  record.mounts.delete(mount);record.painted.delete(mount);
  if(!record.painted.size)record.words=undefined;
  const observer=observed.get(mount);if(!observer)return;
  observer.listeners.delete(record);
  if(!observer.listeners.size){if(mount.paint===observer.paint)mount.paint=observer.original;observed.delete(mount);}
 }
 function dropRecord(record){for(const mount of record.mounts)unwatch(record,mount);}
 function drop(entry){if(entries.get(entry.id)!==entry)return;entries.delete(entry.id);if(entry.timer)clearTimeout(entry.timer);for(const record of entry.rasters.values())dropRecord(record);entry.rasters.clear();}
 function current(entry){try{if(callbacks.current(entry.scope))return true;}catch{}drop(entry);return false;}
 function notify(entry){if(entry.timer||!current(entry))return;entry.timer=setTimeout(()=>{entry.timer=undefined;if(current(entry))callbacks.invalidate(entry.scope);},16);entry.timer.unref?.();}
 function observe(record,mount,entry){
  let observer=observed.get(mount);
  if(!observer){
   const descriptor=Object.getOwnPropertyDescriptor(mount,'paint');if(!descriptor?.writable||typeof descriptor.value!=='function')return;
   const original=descriptor.value,listeners=new Map();
   const paint=function(words){
    const result=Reflect.apply(original,this,arguments);
    for(const [record,owner] of [...listeners]){
     if(!current(owner)||!record.present(mount))continue;
     // The original dispatcher passes the same decoded cells to every matching mount.
     if(record.words?.native!==words){record.words={native:words,cells:new Uint32Array(words)};record.painted.clear();}
     record.painted.add(mount);notify(owner);
    }
    return result;
   };
   observer={original,paint,listeners};mount.paint=paint;observed.set(mount,observer);
  }
  const previous=[...observer.listeners];
  observer.listeners.set(record,entry);record.mounts.add(mount);
  // Another live desktop view may already have observed this mount's paint.
  for(const [existing,owner]of previous){
   if(owner.scope.component!==entry.scope.component||owner.scope.instance_id!==entry.scope.instance_id
    ||owner.scope.source_revision!==entry.scope.source_revision||existing.source!==record.source
    ||!existing.words||!existing.painted.has(mount)||!current(owner)||!existing.present(mount))continue;
   record.words??=existing.words;
   if(record.words.native===existing.words.native)record.painted.add(mount);
   break;
  }
 }
 function draw(n,scope,tree){
  const id=identity(scope);let entry=entries.get(id);
  if(entry&&(entry.scope.instance_revision!==scope.instance_revision||entry.scope.source_revision!==scope.source_revision)){drop(entry);entry=undefined;}
  if(!entry){if(entries.size>=512)throw Error('Native Raster mirror limit');entry={id,scope,rasters:new Map()};entries.set(id,entry);}
  if(!current(entry))throw Error('Native Raster placement expired');
  const seen=new Set(),registry=n.nativeHost.Le().mountedRasters;
  const visit=node=>{
   if(!node||typeof node!=='object')return node;
   if(node.type==='Raster'){
    const {key,columns,rows,cells}=node.props??{},plugin=node.raster?.plugin;
    const keyOf=JSON.stringify([plugin,key,columns,rows]);seen.add(keyOf);
    const mountKey=n.engine.htn(scope.native_request_id,key,plugin);
    const eligible=()=>n.engine.FPe(plugin)!==false;
    const mounts=eligible()?registry.get(mountKey)?.rasters:undefined;
    const matches=new Set([...mounts??[]].filter(mount=>mount.plugin===plugin&&mount.requestId===scope.native_request_id&&mount.key===key&&mount.columns===columns&&mount.rows===rows));
    const record=entry.rasters.get(keyOf)??{
     source:cells,mounts:new Set(),painted:new Set(),
     present:mount=>eligible()&&registry.get(mountKey)?.rasters.has(mount)===true
    };
    for(const mount of record.mounts)if(!matches.has(mount))unwatch(record,mount);
    for(const mount of matches)if(!record.mounts.has(mount))observe(record,mount,entry);
    if(record.mounts.size)entry.rasters.set(keyOf,record);else entry.rasters.delete(keyOf);
    if(record.source!==cells){record.source=cells;record.words=undefined;record.painted.clear();}
    const painted=record.painted.size===matches.size?record.words?.cells:undefined;
    return painted?{...node,props:{...node.props,cells:Buffer.from(painted.buffer,painted.byteOffset,painted.byteLength).toString('base64')}}:node;
   }
   return Array.isArray(node.children)?{...node,children:node.children.map(visit)}:node;
  };
  const result=visit(tree);
  for(const [key,record]of entry.rasters)if(!seen.has(key)){dropRecord(record);entry.rasters.delete(key);}
  if(!entry.rasters.size)drop(entry);
  return result;
 }
 return {draw,release(client,component,id){const entry=entries.get(JSON.stringify([client,component,id]));if(entry)drop(entry);},detach(client){for(const entry of [...entries.values()])if(client===undefined||entry.scope.client_id===client)drop(entry);},refresh(){for(const entry of [...entries.values()]){if(!current(entry))continue;for(const[key,record]of entry.rasters){for(const mount of record.mounts)if(!record.present(mount))unwatch(record,mount);if(!record.mounts.size)entry.rasters.delete(key);}if(!entry.rasters.size)drop(entry);}},count:()=>entries.size};
}
`;
