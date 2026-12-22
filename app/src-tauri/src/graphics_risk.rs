//! Conservative graphic QA. Reports evidence and risk; never rewrites masks, invents
//! hidden geometry, or promotes a locked layer to a quality pass.
use serde_json::{json, Value};
use std::{fs, io::BufReader, path::Path};
const MAX_PIXELS:usize=16_777_216;
const MAX_BYTES:u64=67_108_864;
const TOTAL_DECODE_BUDGET:usize=268_435_456;
#[derive(Clone)]
pub struct Raster { pub width:usize, pub height:usize, pub rgba:Vec<u8> }
impl Raster {
 fn same(&self,b:&Self)->Result<(),String>{if self.width!=b.width||self.height!=b.height{return Err("图像尺寸或像素坐标不一致，不能比较".into())}Ok(())}
 fn alpha(&self,i:usize)->u8{self.rgba[i*4+3]}
}
pub fn decode(path:&Path)->Result<Raster,String>{
 let f=fs::File::open(path).map_err(|e|e.to_string())?;
 if f.metadata().map_err(|e|e.to_string())?.len()>MAX_BYTES{return Err("PNG超过只读检测大小限制".into())}
 let mut dec=png::Decoder::new(BufReader::new(f));dec.set_transformations(png::Transformations::EXPAND|png::Transformations::STRIP_16);
 let mut reader=dec.read_info().map_err(|e|e.to_string())?;
 let n=(reader.info().width as usize).checked_mul(reader.info().height as usize).ok_or("图像尺寸溢出")?;
 if n==0||n>MAX_PIXELS{return Err("图像超过只读检测像素限制".into())}
 let mut buf=vec![0;reader.output_buffer_size().ok_or("PNG缓冲区无效")?];let info=reader.next_frame(&mut buf).map_err(|e|e.to_string())?;
 let channels=match info.color_type{png::ColorType::Rgba=>4,png::ColorType::Rgb=>3,png::ColorType::GrayscaleAlpha=>2,png::ColorType::Grayscale=>1,_=>return Err("未支持的PNG色彩类型".into())};
 let mut rgba=Vec::with_capacity(n*4);
 for p in buf[..info.buffer_size()].chunks_exact(channels){match channels{4=>rgba.extend_from_slice(p),3=>rgba.extend_from_slice(&[p[0],p[1],p[2],255]),2=>rgba.extend_from_slice(&[p[0],p[0],p[0],p[1]]),_=>rgba.extend_from_slice(&[p[0],p[0],p[0],255])}}
 if rgba.len()!=n*4{return Err("PNG像素数据不完整".into())}
 Ok(Raster{width:info.width as usize,height:info.height as usize,rgba})
}
fn inside(job:&Path,path:&Path)->Result<std::path::PathBuf,String>{let root=job.canonicalize().map_err(|e|e.to_string())?;let p=path.canonicalize().map_err(|e|e.to_string())?;if !p.starts_with(&root)||!p.is_file(){return Err("检测素材越出任务目录".into())}Ok(p)}
fn box_roi(spec:&Value,w:usize,h:usize)->Result<[usize;4],String>{
 let get=|k:&str|spec[k].as_u64().and_then(|v|usize::try_from(v).ok()).ok_or_else(||format!("文字区域{k}无效"));
 let (x,y,bw,bh)=(get("x")?,get("y")?,get("width")?,get("height")?);
 let x1=x.checked_add(bw).ok_or("区域溢出")?;let y1=y.checked_add(bh).ok_or("区域溢出")?;
 if bw==0||bh==0||x1>w||y1>h{return Err("文字区域越出画布".into())}Ok([x,y,x1,y1])
}
/// Candidate ownership risk. A real line may cross text, so overlap is evidence,
/// not proof of a wrong layer and never an instruction to delete automatically.
pub fn ownership_overlap(glyph:&Raster,other:&Raster,roi:[usize;4])->Result<usize,String>{
 glyph.same(other)?;if roi[0]>=roi[2]||roi[1]>=roi[3]||roi[2]>glyph.width||roi[3]>glyph.height{return Err("对照区域无效".into())}let mut n=0;
 for y in roi[1]..roi[3]{for x in roi[0]..roi[2]{let i=y*glyph.width+x;if other.alpha(i)==0{continue}let near=(y.saturating_sub(2)..=(y+2).min(glyph.height-1)).any(|yy|(x.saturating_sub(2)..=(x+2).min(glyph.width-1)).any(|xx|glyph.alpha(yy*glyph.width+xx)>0));if near{n+=1}}}Ok(n)
}
fn component_counts(a:&Raster)->(usize,usize){
 let mut seen=vec![false;a.width*a.height];let mut small=0;let mut total=0;
 for seed in 0..seen.len(){if seen[seed]||a.alpha(seed)==0{continue}seen[seed]=true;let mut q=vec![seed];let mut size=0;
 while let Some(i)=q.pop(){size+=1;let x=i%a.width;let y=i/a.width;let neighbours=[if x>0{Some(i-1)}else{None},if x+1<a.width{Some(i+1)}else{None},if y>0{Some(i-a.width)}else{None},if y+1<a.height{Some(i+a.width)}else{None}];for n in neighbours.into_iter().flatten(){if !seen[n]&&a.alpha(n)>0{seen[n]=true;q.push(n)}}}
 total+=1;if size<=16{small+=1}
 }(total,small)
}
fn visible_channel(a:&Raster,i:usize,c:usize)->u8{let p=i*4;let alpha=a.rgba[p+3] as u32;((a.rgba[p+c] as u32*alpha+255*(255-alpha)+127)/255) as u8}
/// Native toggle comparison gives causal attribution only within the caller's
/// inspected ROI. It does not recognise glyphs or prove a clean concealed plate.
pub fn toggle_residue(on:&Raster,off:&Raster,roi:[usize;4])->Result<Value,String>{
 on.same(off)?;if roi[0]>=roi[2]||roi[1]>=roi[3]||roi[2]>on.width||roi[3]>on.height{return Err("对照区域无效".into())}let mut changed=0;let mut max=0;
 for y in roi[1]..roi[3]{for x in roi[0]..roi[2]{let i=y*on.width+x;let mut m=0;for c in 0..3{m=m.max(visible_channel(on,i,c).abs_diff(visible_channel(off,i,c)));}if m>0{changed+=1}max=max.max(m)}}
 Ok(json!({"changedPixels":changed,"maxChannelDifference":max,"status":if changed>0{"RESIDUE_CONTRIBUTION_REQUIRES_REVIEW"}else{"NO_TOGGLE_CONTRIBUTION_IN_ROI"},"visualAcceptance":false}))
}
/// Background/reference error after hiding/moving an object. The reference must
/// be explicitly labelled; an inferred plate cannot establish original fidelity.
pub fn movement_residue(actual:&Raster,reference:&Raster,footprint:&Raster,exclude:&Raster,reference_kind:&str)->Result<Value,String>{
 actual.same(reference)?;actual.same(footprint)?;actual.same(exclude)?;
 if !["observed-background","inferred-background"].contains(&reference_kind){return Err("必须标注背景参考来源，不能声称恢复遮挡原图".into())}
 let mut affected=0;let mut checked=0;for i in 0..actual.width*actual.height{if footprint.alpha(i)==0||exclude.alpha(i)>0{continue}checked+=1;let m=(0..3).map(|c|visible_channel(actual,i,c).abs_diff(visible_channel(reference,i,c))).max().unwrap();if m>4{affected+=1}}
 Ok(json!({"checkedPixels":checked,"differentPixels":affected,"referenceKind":reference_kind,"status":if checked==0{"NOT_INSPECTED"}else if affected>0{"MOVE_BACKGROUND_RESIDUE_RISK"}else{"NO_MEASURED_RESIDUE_AGAINST_REFERENCE"},"originalHiddenBackgroundRecovered":false,"visualAcceptance":false}))
}

fn native_file(job:&Path,entry:&Value,dimensions:[usize;2])->Result<Raster,String>{
 let rel=entry["path"].as_str().ok_or("原生证据缺少路径")?;let p=inside(job,&job.join(rel))?;
 if crate::file_sha256(&p)?!=entry["sha256"].as_str().ok_or("原生证据缺少指纹")?{return Err("原生证据已改变，不能沿用检查结果".into())}
 let a=decode(&p)?;if [a.width,a.height]!=dimensions{return Err("原生证据与源图画布尺寸不同".into())}Ok(a)
}
pub fn native_context(manifest:&Value)->Result<String,String>{
 use sha2::{Digest,Sha256};let bytes=serde_json::to_vec(&json!({"sourceSha256":manifest["source_reference_sha256"],"items":manifest["items"]})).map_err(|e|e.to_string())?;Ok(format!("{:x}",Sha256::digest(bytes)))
}
fn inspect_native(job:&Path,source_sha:&str,receipt:&Value,dimensions:[usize;2])->Result<Value,String>{
 if receipt["sourceSha256"]!=source_sha{return Err("原生证据属于另一个源图".into())}
 let pairs=receipt["checks"].as_array().ok_or("原生证据检查清单无效")?;if pairs.len()>8{return Err("原生证据最多8组检查".into())}let mut result=Vec::new();
 for pair in pairs{let kind=pair["kind"].as_str().ok_or("原生证据检查类型缺失")?;
  let metrics=if kind=="toggle"{let on=native_file(job,&pair["on"],dimensions)?;let off=native_file(job,&pair["off"],dimensions)?;let roi=pair["roiPx"].as_array().ok_or("缺少原生区域")?;if roi.len()!=4{return Err("原生区域无效".into())}let mut b=[0usize;4];for i in 0..4{b[i]=roi[i].as_u64().and_then(|v|usize::try_from(v).ok()).ok_or("原生区域无效")?}toggle_residue(&on,&off,b)?}
  else if kind=="movement"{let actual=native_file(job,&pair["actual"],dimensions)?;let reference=native_file(job,&pair["reference"],dimensions)?;let mask=native_file(job,&pair["footprint"],dimensions)?;let exclude=native_file(job,&pair["exclude"],dimensions)?;movement_residue(&actual,&reference,&mask,&exclude,pair["referenceKind"].as_str().ok_or("缺少背景参考来源")?)?}
  else{return Err("不支持的原生证据类型".into())};
  let scope=pair["assessmentScope"].as_str().ok_or("原生证据必须区分当前候选与历史对照")?;if !["current","historical"].contains(&scope){return Err("原生证据范围无效".into())}result.push(json!({"label":pair["label"],"kind":kind,"assessmentScope":scope,"metrics":metrics}));
 }
 Ok(json!({"status":"RECORDED_NATIVE_EVIDENCE_CHECKED","checks":result,"photoshopExecutionDeclaredByReceipt":true,"visualAcceptance":false,"automaticRepair":false}))
}
pub fn inspect(job:&Path,manifest:&Value)->Result<Value,String>{
 let source_path=manifest["source_reference"].as_str().ok_or("缺少源图")?;let source_path=inside(job,Path::new(source_path))?;
 if crate::file_sha256(&source_path)?!=manifest["source_reference_sha256"].as_str().ok_or("缺少源图指纹")?{return Err("源图已改变，旧检测无效".into())}
 let source=decode(&source_path)?;let items=manifest["items"].as_array().ok_or("元素清单无效")?;if items.len()>32{return Err("只读检测最多32层，需分组检查".into())}
 let mut decoded=Vec::new();let mut issues=Vec::new();let mut budget=source.rgba.len();
 for it in items{
  let id=it["id"].as_str().ok_or("缺少元素ID")?;if it["role"]=="background"{continue}let sp=it.pointer("/text_versions/source_graphic").unwrap_or(it);let rel=sp["asset_path"].as_str().ok_or("缺少素材路径")?;let p=inside(job,&job.join(rel))?;
  if crate::file_sha256(&p)?!=sp["asset_sha256"].as_str().ok_or("素材缺少指纹")?{return Err(format!("素材{id}已变化，旧检测无效"))}
  let a=decode(&p)?;budget+=a.rgba.len();if budget>TOTAL_DECODE_BUDGET{return Err("只读检测总像素内存预算超限".into())}
  let mapped=sp.pointer("/source_pixel_mapping/native_pixel_scale")==Some(&json!(1))&&a.width==source.width&&a.height==source.height&&sp.pointer("/bounds_px/x")==Some(&json!(0))&&sp.pointer("/bounds_px/y")==Some(&json!(0))&&sp.pointer("/source_pixel_mapping/source_sha256")==Some(&manifest["source_reference_sha256"]);
  if !mapped{issues.push(json!({"code":"COORDINATES_NOT_INSPECTED","itemId":id,"message":"素材未提供同坐标源像素映射，需原生检查"}));continue}
  if sp["source_route"]=="local-matting-inferred" || sp.pointer("/material_provenance/containsEstimatedPixels")==Some(&json!(true)){issues.push(json!({"code":"INFERRED_PIXELS_REQUIRE_REVIEW","itemId":id,"message":"素材包含估计像素，遮挡原图未知；锁层不代表通过"}))}
  if it["role"]=="visual"{let(total,small)=component_counts(&a);if small>0{issues.push(json!({"code":"SMALL_ALPHA_COMPONENTS","itemId":id,"smallComponents":small,"components":total,"message":"存在小透明边缘碎片，需查看单层及移动效果"}))}}
  if sp["source_route"]=="source-pixels-preserve"{let mismatch=(0..a.width*a.height).filter(|i|a.alpha(*i)>0&&a.rgba[*i*4..*i*4+3]!=source.rgba[*i*4..*i*4+3]).count();if mismatch>0{issues.push(json!({"code":"SOURCE_PIXEL_CLAIM_MISMATCH","itemId":id,"pixels":mismatch,"message":"素材可见RGB与声明的源像素不符"}))}}
  decoded.push((it,a));
 }
 for (text,glyph) in &decoded{if text.get("text_versions").is_none(){continue}let roi=box_roi(&text["text_versions"]["editable_text"]["target_bounds_px"],source.width,source.height)?;
  for (other,a) in &decoded{if other.get("text_versions").is_some(){continue}let n=ownership_overlap(glyph,a,roi)?;if n>=4{issues.push(json!({"code":"POSSIBLE_TEXT_OWNERSHIP_CONFLICT","textId":text["id"],"itemId":other["id"],"nearGlyphPixels":n,"roiPx":roi,"message":"非文字层含字形邻域像素；逐层隐藏确认后才能修正"}))}}
 }
 let evidence_path=job.join("graphics-native-evidence.json");
 let evidence=if evidence_path.exists(){if fs::metadata(&evidence_path).map_err(|e|e.to_string())?.len()>65536{return Err("原生证据收据过大".into())}let receipt:Value=serde_json::from_slice(&fs::read(inside(job,&evidence_path)?).map_err(|e|e.to_string())?).map_err(|e|e.to_string())?;if receipt["contextFingerprint"]!=native_context(manifest)?{json!({"status":"UNBOUND_NATIVE_EVIDENCE_REQUIRES_NEW_QA","message":"原生证据未绑定当前素材布局，需重新隐藏与移动确认"})}else{inspect_native(job,manifest["source_reference_sha256"].as_str().ok_or("缺少源指纹")?,&receipt,[source.width,source.height])?}}else{json!({"status":"NOT_RUN","message":"尚无同源原生移动证据；素材扫描不能代替实际隐藏与移动"})};
 if let Some(checks)=evidence["checks"].as_array(){for c in checks{if c["assessmentScope"]=="current"&&(c["metrics"]["differentPixels"].as_u64().unwrap_or(0)>0||c["metrics"]["changedPixels"].as_u64().unwrap_or(0)>0){issues.push(json!({"code":"NATIVE_EXPORT_RESIDUE_RISK","label":c["label"],"message":"原生对照有残留差异，请查看声明区域和背景参考；推测参考不能证明原图一致"}))}}}
 Ok(json!({"schema":"banjiang-graphics-risk.v1","nativeEvidence":evidence,"nativeContextFingerprint":native_context(manifest)?,"status":if issues.is_empty(){"NO_AUTOMATIC_FLAGS_VISUAL_REVIEW_REQUIRED"}else{"REVIEW_REQUIRED"},"issues":issues,"sourceSha256":manifest["source_reference_sha256"],"nativeHideMoveReviewRequired":true,"automaticRepair":false,"graphicsDeliveryAllowed":false,"locksCountAsQuality":false}))
}
#[cfg(test)]
mod tests {
 use super::*;
 fn raster(w:usize,h:usize,points:&[(usize,[u8;4])])->Raster{let mut a=Raster{width:w,height:h,rgba:vec![0;w*h*4]};for (i,p) in points{a.rgba[i*4..i*4+4].copy_from_slice(p)}a}
 #[test]fn ownership_detects_wrong_layer_but_keeps_crossing_lines_as_risk(){let g=raster(8,8,&[(27,[40,50,60,255])]);let bad=raster(8,8,&[(28,[200,200,200,255]),(63,[200,200,200,255])]);assert_eq!(ownership_overlap(&g,&bad,[0,0,8,8]).unwrap(),1);let empty=raster(8,8,&[]);assert_eq!(ownership_overlap(&g,&empty,[0,0,8,8]).unwrap(),0)}
 #[test]fn transparent_hidden_rgb_does_not_raise_visible_residue(){let a=raster(4,4,&[(5,[0,0,0,0])]);let b=raster(4,4,&[(5,[255,255,255,0])]);assert_eq!(toggle_residue(&a,&b,[0,0,4,4]).unwrap()["changedPixels"],0);assert!(ownership_overlap(&a,&b,[0,0,9,9]).is_err())}
 #[test]fn native_toggle_localises_residue_and_zero_is_not_whole_image_pass(){let a=raster(4,4,&[(5,[200,200,200,255])]);let b=raster(4,4,&[]);assert_eq!(toggle_residue(&a,&b,[0,0,4,4]).unwrap()["changedPixels"],1);assert_eq!(toggle_residue(&b,&b,[0,0,4,4]).unwrap()["visualAcceptance"],false)}
 #[test]fn movement_excludes_new_position_and_other_foreground(){let actual=raster(4,4,&[(5,[20,20,20,255]),(6,[30,30,30,255])]);let bg=raster(4,4,&[]);let mask=raster(4,4,&[(5,[0,0,0,255]),(6,[0,0,0,255])]);let exclude=raster(4,4,&[(6,[0,0,0,255])]);let d=movement_residue(&actual,&bg,&mask,&exclude,"inferred-background").unwrap();assert_eq!(d["checkedPixels"],1);assert_eq!(d["differentPixels"],1);assert_eq!(d["originalHiddenBackgroundRecovered"],false)}
 #[test]fn no_reference_and_dimension_mismatch_fail_closed(){let a=raster(4,4,&[]);let b=raster(3,4,&[]);assert!(toggle_residue(&a,&b,[0,0,3,4]).is_err());assert!(movement_residue(&a,&a,&a,&a,"original-recovered").is_err());assert_eq!(movement_residue(&a,&a,&a,&a,"observed-background").unwrap()["status"],"NOT_INSPECTED")}
 #[test]fn small_fragments_are_detected_without_calling_them_wrong_geometry(){let a=raster(8,8,&[(0,[0,0,0,255]),(1,[0,0,0,255]),(63,[0,0,0,255])]);assert_eq!(component_counts(&a),(2,2))}
 #[test]fn roi_overflow_and_path_traversal_are_rejected(){assert!(box_roi(&json!({"x":u64::MAX,"y":0,"width":1,"height":1}),8,8).is_err());let p=std::env::temp_dir();assert!(inside(&p,Path::new("/etc/hosts")).is_err())}

 #[test]fn native_evidence_binding_changes_with_layout_and_assets(){let a=json!({"source_reference_sha256":"source","items":[{"id":"leaf","asset_sha256":"old","bounds_px":{"x":0}}]});let mut b=a.clone();b["items"][0]["bounds_px"]["x"]=json!(10);assert_ne!(native_context(&a).unwrap(),native_context(&b).unwrap());b=a.clone();b["items"][0]["asset_sha256"]=json!("new");assert_ne!(native_context(&a).unwrap(),native_context(&b).unwrap())}
 #[test]fn stale_native_receipt_and_cross_source_comparison_are_rejected(){
 let root=std::env::temp_dir().join(format!("risk-native-receipt-{}",std::process::id()));fs::create_dir_all(&root).unwrap();fs::write(root.join("on.png"),b"changed").unwrap();assert!(native_file(&root,&json!({"path":"on.png","sha256":"old"}),[4,4]).is_err());assert!(inspect_native(&root,"source-a",&json!({"sourceSha256":"source-b","checks":[]}),[4,4]).is_err());assert!(inspect_native(&root,"source-a",&json!({"sourceSha256":"source-a","checks":[{"kind":"unknown"}]}),[4,4]).is_err());fs::remove_dir_all(root).unwrap();
 }
 #[test]#[ignore="explicit owned offline image fixtures; no Photoshop calls"]
 fn owned_fixture_ownership_readonly(){let p=std::env::var("BANJIANG_RISK_FIXTURE_INDEX").expect("fixture index");let cases:Value=serde_json::from_slice(&fs::read(p).unwrap()).unwrap();let mut reports=Vec::new();for c in cases.as_array().unwrap(){let job=Path::new(c["job"].as_str().unwrap());let m:Value=serde_json::from_slice(&fs::read(job.join("reconstruction_manifest.json")).unwrap()).unwrap();let out=inspect(job,&m).unwrap();let found=out["issues"].as_array().unwrap().iter().any(|i|i["code"]=="POSSIBLE_TEXT_OWNERSHIP_CONFLICT"&&i["textId"]=="TEXT-BRAND"&&i["itemId"]=="THREAD-LINES");assert_eq!(found,c["expectBrandThreadConflict"].as_bool().unwrap());reports.push(json!({"job":job,"report":out}));}let out=std::env::var("BANJIANG_RISK_REPORT_OUTPUT").expect("report output");fs::write(out,serde_json::to_vec_pretty(&reports).unwrap()).unwrap()}
}
