import type {AssemblyDocument,AssemblyLayer} from './assemblyTypes'
import type {Raster} from './imaging'

type Entry={key:string; raster:Raster}
export type TextPreview=ReadonlyMap<string,Entry>

function signature(doc:AssemblyDocument,layer:AssemblyLayer) {
  return JSON.stringify([doc.width,doc.height,layer])
}

// Keep only the current preview's cropped text, never a global or saved cache.
export function captureText(doc:AssemblyDocument,layers:{layer:AssemblyLayer;raster:Raster}[]):TextPreview {
  const preview=new Map<string,Entry>()
  for(const {layer,raster} of layers)if(layer.kind==='text'&&layer.visible){
    preview.set(layer.id,{key:signature(doc,layer),raster})
  }
  return preview
}

// After fonts load the exporter still draws the text independently. Reuse the
// reviewed raster only for tiny rounding differences on the exact same input.
// A different font, placement, crop or substantive raster change wins outright.
export function reconcileText(doc:AssemblyDocument,l:AssemblyLayer,drawn:Raster,preview?:TextPreview) {
  const entry=preview?.get(l.id)
  if(!entry||entry.key!==signature(doc,l))return drawn
  const shown=entry.raster
  if(shown.left!==drawn.left||shown.top!==drawn.top||shown.width!==drawn.width||
      shown.height!==drawn.height||shown.rgba.length!==drawn.rgba.length)return drawn
  // Canvas may unpremultiply a faint edge very differently. Bound its actual
  // source-over effect on *every* opaque backdrop. The channel difference is
  // affine in the background, so its extrema are at black and white.
  const a=shown.rgba,b=drawn.rgba
  const limit=Math.max(8,Math.floor(drawn.width*drawn.height/200))
  let changed=0
  for(let i=0;i<b.length;i+=4){
    const x=a[i+3],y=b[i+3]
    if(x===y&&a[i]===b[i]&&a[i+1]===b[i+1]&&a[i+2]===b[i+2])continue
    if((x===255&&y===255)||Math.abs(x-y)>2||++changed>limit)return drawn
    for(let k=i;k<i+3;k++){
      const black=a[k]*x-b[k]*y
      const white=black+255*(y-x)
      if(Math.max(Math.abs(black),Math.abs(white))>2*255)return drawn
    }
  }
  return shown
}
