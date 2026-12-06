/** Read source text from the permission header mounted for the current dialog. */
export const claudeTerminalPermissionOriginRuntime = String.raw`
function nativePermissionRequestOrigin(dialogFiber,panel,checked){
 const requestSource=panel.props.requestSource;
 const pending=[dialogFiber.child],seen=new Set();
 let header;
 while(pending.length){
  const fiber=pending.pop();if(!fiber||seen.has(fiber))continue;
  if(seen.size>=4096)throw Error('Native permission header traversal exceeded bound');
  seen.add(fiber);
  if(typeof fiber.type==='function'&&fiber.type.name===nativeFunctionName('nQ')
   &&fiber.memoizedProps?.requestSource===requestSource&&fiber.memoizedProps?.title===panel.props.title){
   checked(fiber.type,'4f062e0c5812db5e153e655fcf67082d44d8fda2c363f31e4892949c7c871345');
   const rows=fiber.updateQueue?.memoCache?.data?.filter(row=>Array.isArray(row)&&row.length===25
    &&row[9]?.props?.children===panel.props.title);
   if(header||rows?.length!==1)throw Error('Native permission header is ambiguous');
   // The original PermissionHeader caches its displayed request-source suffix in slot 10.
   const text=rows[0][10];
   if(text!==undefined&&(typeof text!=='string'||text.length>2000))throw Error('Native permission origin changed');
   header={text};
  }
  if(fiber.sibling)pending.push(fiber.sibling);
  if(fiber.child)pending.push(fiber.child);
 }
 return header;
}
`
