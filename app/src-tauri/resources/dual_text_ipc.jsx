var ipcInput=dualRead(__IPC_INPUT__),ipcDoc=null,ipcWork=null,ipcOwned=false,ipcUnits=app.preferences.rulerUnits,ipcDialogs=app.displayDialogs;
try {
 app.preferences.rulerUnits=Units.PIXELS;app.displayDialogs=DialogModes.NO;
 var ipcManifest=dualRead(ipcInput.manifestPath);
 for(var n=0;n<app.documents.length;n++){try{if(app.documents[n].fullName.fsName===new File(ipcInput.sourcePath).fsName)ipcDoc=app.documents[n];}catch(ignored){}}
 if(!ipcDoc){ipcDoc=app.open(new File(ipcInput.sourcePath));diagOwn(ipcDoc);ipcOwned=true;}
 if(ipcInput.action==='read'){dualWrite(ipcInput.resultPath,{status:'read',state:dualReadCurrentState(ipcDoc,ipcManifest),sourcePath:ipcInput.sourcePath});}
 else {
  ipcWork=ipcDoc.duplicate('BANJIANG-OWN-EDIT-CANDIDATE',false);diagOwn(ipcWork);
  var ipcRequest=ipcInput.request,ipcResult;
  if(ipcInput.action==='visibility'){
   var ipcPair=dualPair(ipcWork,ipcRequest.id);
   if(ipcRequest.version!=='source_graphic'&&ipcRequest.version!=='editable_text')throw Error('INVALID_TEXT_VERSION');
   ipcPair.graphic.visible=ipcRequest.version==='source_graphic';ipcPair.font.visible=!ipcPair.graphic.visible;
   ipcResult={status:'edited',id:ipcRequest.id,contentsPreserved:true,originalGraphicRetained:true};
  }else{ipcResult=dualApplyTextEdit(ipcWork,ipcManifest,ipcRequest);}
  if(ipcResult.status==='edited'){
   ipcResult.snapshots=dualRefreshVisibilitySnapshots(ipcWork,ipcManifest);
   ipcResult.state=dualReadCurrentState(ipcWork,ipcManifest);
   if(!ipcResult.state.deliveryAllowed){ipcResult.status='blocked';ipcResult.reason='BLOCK_CURRENT_TEXT_STATE';}
   else {
    var ipcOptions=new PhotoshopSaveOptions();ipcOptions.layers=true;ipcOptions.embedColorProfile=true;
    ipcWork.saveAs(new File(ipcInput.candidatePath),ipcOptions,false,Extension.LOWERCASE);
    diagClose(ipcWork);ipcWork=null;
    ipcWork=app.open(new File(ipcInput.candidatePath));diagOwn(ipcWork);ipcResult.reopenedState=dualReadCurrentState(ipcWork,ipcManifest);
    if(!ipcResult.reopenedState.deliveryAllowed)throw Error('REOPEN_TEXT_STATE_BLOCKED');
    if(ipcInput.action==='edit'&&dualPair(ipcWork,ipcRequest.id).font.textItem.contents!==String(ipcRequest.contents).replace(/\r\n|\n/g,'\r'))throw Error('REOPEN_CONTENTS_CHANGED');
    var ipcPreview=ipcWork.duplicate('BANJIANG-OWN-EDIT-PREVIEW',true);diagOwn(ipcPreview);
    try{ipcPreview.saveAs(new File(ipcInput.previewPath),new PNGSaveOptions(),false,Extension.LOWERCASE);}finally{diagClose(ipcPreview);}
    ipcResult.candidatePath=ipcInput.candidatePath;ipcResult.previewPath=ipcInput.previewPath;ipcResult.state=ipcResult.reopenedState;
   }
  }
  ipcResult.originalUnchanged=true;dualWrite(ipcInput.resultPath,ipcResult);
 }
}catch(ipcError){dualWrite(ipcInput.resultPath,{status:'error',error:String(ipcError),line:ipcError.line});throw ipcError;}
finally{if(ipcWork)diagClose(ipcWork);if(ipcDoc&&ipcOwned)diagClose(ipcDoc);app.preferences.rulerUnits=ipcUnits;app.displayDialogs=ipcDialogs;}
