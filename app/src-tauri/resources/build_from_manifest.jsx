// Depth-separated faces remain one logical object. No application activation.
function surfaceFindGroup(doc,name){
 var found=null;
 function walk(c){for(var i=0;i<c.layers.length;i++){var l=c.layers[i];if(l.typename==='LayerSet'){if(l.name===name){found=l;return;}walk(l);if(found)return;}}}
 walk(doc);if(!found)throw Error('SURFACE_GROUP_MISSING:'+name);return found;
}
function surfaceMembers(doc,manifest,id){
 var def=manifest.logical_objects&&manifest.logical_objects[id];if(!def||!def.member_groups||!def.member_groups.length)throw Error('LOGICAL_OBJECT_MISSING:'+id);
 var result=[];for(var i=0;i<def.member_groups.length;i++)result.push(surfaceFindGroup(doc,def.member_groups[i]));return result;
}
function surfaceLinkLogical(doc,manifest,id){
 var members=surfaceMembers(doc,manifest,id);for(var i=1;i<members.length;i++)members[0].link(members[i]);return members;
}
function surfaceLinkAll(doc,manifest){
 if(!manifest.logical_objects)return;
 for(var id in manifest.logical_objects)if(manifest.logical_objects.hasOwnProperty(id))surfaceLinkLogical(doc,manifest,id);
}
function surfaceShowLogical(doc,manifest,id,visible){
 var members=surfaceMembers(doc,manifest,id);for(var i=0;i<members.length;i++)members[i].visible=!!visible;
}
function surfaceBounds(layer){return [layer.bounds[0].as('px'),layer.bounds[1].as('px'),layer.bounds[2].as('px'),layer.bounds[3].as('px')];}
function surfaceVerifyRasterMembership(doc,manifest){
 if(!manifest.logical_objects)return {checked:0,assignments:[]};
 var actual={},assignments=[];
 function walk(c,ancestors){for(var k=0;k<c.layers.length;k++){var l=c.layers[k];if(l.typename==='LayerSet')walk(l,ancestors.concat([l.name]));else{var split=l.name.indexOf(' :: ');if(split>=0){var id=l.name.substring(0,split);if(actual[id])throw Error('DUPLICATE_LOGICAL_RASTER:'+id);actual[id]={id:id,layerId:l.id,ancestors:ancestors};}}}}
 walk(doc,[]);
 for(var i=0;i<manifest.items.length;i++){
  var item=manifest.items[i];if(item.text_versions||item.id==='BASE')continue;
  var group=item.visual_group,owner=item.logical_object_id;
  if(!owner){for(var key in manifest.logical_objects){var names=manifest.logical_objects[key].member_groups;for(var n=0;n<names.length;n++)if(names[n]===(group||item.id))owner=key;}}
  if(!owner||!group)throw Error('LOGICAL_RASTER_GROUP_REQUIRED:'+item.id);
  var def=manifest.logical_objects[owner],registered=false;
  if(def)for(var n=0;n<def.member_groups.length;n++)if(def.member_groups[n]===group)registered=true;
  var found=actual[item.id],inside=false;if(found)for(var n=0;n<found.ancestors.length;n++)if(found.ancestors[n]===group)inside=true;
  if(!registered||!inside)throw Error('LOGICAL_RASTER_OUTSIDE_MEMBER_GROUP:'+item.id);
  assignments.push({id:item.id,layerId:found.layerId,logicalObject:owner,memberGroup:group});
 }
 return {checked:assignments.length,assignments:assignments};
}
function surfaceTranslateLogical(doc,manifest,id,dx,dy){
 if(!diagKnown(doc))throw Error('REFUSE_UNOWNED_SURFACE_TRANSFORM');
 if(!isFinite(dx)||!isFinite(dy))throw Error('INVALID_SURFACE_DELTA');
 var members=surfaceMembers(doc,manifest,id),moved=0;
 // DOM and UI linking may have different transform behavior. Unlink first so
 // every face receives exactly one delta, then restore UI links for editing.
 for(var i=0;i<members.length;i++)members[i].unlink();
 try{for(var i=0;i<members.length;i++){members[i].translate(dx,dy);moved++;}}
 catch(e){for(var i=moved-1;i>=0;i--)members[i].translate(-dx,-dy);throw e;}
 finally{surfaceLinkLogical(doc,manifest,id);}
 return members;
}
function surfaceState(doc,manifest,id){
 var members=surfaceMembers(doc,manifest,id),rows=[];
 for(var i=0;i<members.length;i++){
  var linked=[],ll=members[i].linkedLayers;
  for(var k=0;k<ll.length;k++)linked.push(ll[k].name);
  rows.push({name:members[i].name,visible:members[i].visible,bounds:surfaceBounds(members[i]),linked:linked});
 }
 return rows;
}

// Versioned local Photoshop bridge for Prepress Studio.
// The manifest path is injected by the Tauri host as an escaped JS string.
var MANIFEST = __MANIFEST_LITERAL__;
var MM_PER_INCH = 1 / 25.4;
var ROLE_ORDER = ["background", "decoration", "visual", "text"];
var ROLE_GROUP = {
    "background": "01_\u80cc\u666f",
    "decoration": "02_\u88c5\u9970",
    "visual": "03_\u4e3b\u89c6\u89c9",
    "text": "04_\u6587\u5b57"
};
var LOG = [];

function log(message) { LOG.push(message); }
function checkpoint(base, message) { diagMark(message); log(message); writeLog(base, LOG.join("\n")); }
function mmToPx(mm, ppi) { return Number(mm || 0) * MM_PER_INCH * ppi; }

function readJson(file) {
    file.encoding = "UTF-8";
    if (!file.open("r")) throw new Error("Cannot open manifest: " + file.fsName);
    var text = file.read();
    file.close();
    return eval("(" + text + ")");
}

function writeLog(base, text) {
    var file = new File(base + "/photoshop-build.log");
    file.encoding = "UTF-8";
    if(!file.open("w"))throw Error("BUILD_LOG_OPEN_FAILED");
    try{if(!file.write(text))throw Error("BUILD_LOG_WRITE_FAILED");}finally{file.close();}
}

function exportCompositePreview(doc, base, filename) {
    var preview = doc.duplicate("DELIVERY-PREVIEW", true);diagOwn(preview);
    try {
        preview.flatten();
        var output = new File(base + "/" + (filename || "delivery-preview.png"));
        if (output.exists) throw new Error("PREVIEW_OUTPUT_ALREADY_EXISTS");
        var options = new PNGSaveOptions();
        options.compression = 6;
        options.interlaced = false;
        preview.saveAs(output, options, false, Extension.LOWERCASE);
        return output;
    } finally { diagClose(preview); }
}

function fontName(postscriptName) {
    if (!postscriptName) throw new Error("TYPOGRAPHY_SPEC_REQUIRED: missing exact PostScript font");
    try { app.fonts.getByName(postscriptName); } catch (error) {
        throw new Error("TYPOGRAPHY_FONT_UNAVAILABLE: " + postscriptName);
    }
    return postscriptName;
}

function solidColor(hex) {
    var value = String(hex || "").replace("#", "");
    if (value.length !== 6) return null;
    var color = new SolidColor();
    color.rgb.red = parseInt(value.substring(0, 2), 16);
    color.rgb.green = parseInt(value.substring(2, 4), 16);
    color.rgb.blue = parseInt(value.substring(4, 6), 16);
    return color;
}

function placeEmbedded(filePath) {
    var descriptor = new ActionDescriptor();
    descriptor.putPath(charIDToTypeID("null"), new File(filePath));
    descriptor.putBoolean(stringIDToTypeID("linked"), false);
    executeAction(charIDToTypeID("Plc "), descriptor, DialogModes.NO);
}

function visibleContentRect(layer, content) {
    if (!content) {
        var b = layer.bounds;
        return [b[0].as("px"), b[1].as("px"), b[2].as("px"), b[3].as("px")];
    }
    if (!(content.canvas_width > 0 && content.canvas_height > 0 && content.width > 0 && content.height > 0 && content.left >= 0 && content.top >= 0 && content.left + content.width <= content.canvas_width && content.top + content.height <= content.canvas_height)) throw new Error("Invalid visible content bounds");
    var reference = new ActionReference();
    reference.putIdentifier(charIDToTypeID("Lyr "), layer.id);
    var descriptor = executeActionGet(reference);
    var more = descriptor.getObjectValue(stringIDToTypeID("smartObjectMore"));
    var transform = more.getList(stringIDToTypeID("transform"));
    var t = []; for (var i = 0; i < 8; i++) t.push(transform.getDouble(i));
    var u = [content.left / content.canvas_width, (content.left + content.width) / content.canvas_width];
    var v = [content.top / content.canvas_height, (content.top + content.height) / content.canvas_height];
    var xs = [], ys = [];
    for (var a = 0; a < 2; a++) for (var b = 0; b < 2; b++) {
        xs.push(t[0] + u[a] * (t[2] - t[0]) + v[b] * (t[6] - t[0]));
        ys.push(t[1] + u[a] * (t[3] - t[1]) + v[b] * (t[7] - t[1]));
    }
    return [Math.min.apply(Math, xs), Math.min.apply(Math, ys), Math.max.apply(Math, xs), Math.max.apply(Math, ys)];
}

function transformToBounds(layer, left, top, width, height, fitMode, content) {
    var bounds = visibleContentRect(layer, content);
    var currentWidth = bounds[2] - bounds[0];
    var currentHeight = bounds[3] - bounds[1];
    if (currentWidth > 0 && currentHeight > 0) {
        var scaleX = width / currentWidth * 100;
        var scaleY = height / currentHeight * 100;
        if (fitMode === "contain") scaleX = scaleY = Math.min(scaleX, scaleY);
        if (fitMode === "cover") scaleX = scaleY = Math.max(scaleX, scaleY);
        var descriptor = new ActionDescriptor();
        var reference = new ActionReference();
        reference.putEnumerated(charIDToTypeID("Lyr "), charIDToTypeID("Ordn"), charIDToTypeID("Trgt"));
        descriptor.putReference(charIDToTypeID("null"), reference);
        descriptor.putUnitDouble(stringIDToTypeID("width"), charIDToTypeID("#Prc"), scaleX);
        descriptor.putUnitDouble(stringIDToTypeID("height"), charIDToTypeID("#Prc"), scaleY);
        descriptor.putEnumerated(stringIDToTypeID("freeTransformCenterState"), stringIDToTypeID("quadCenterState"), stringIDToTypeID("QCSAverage"));
        executeAction(stringIDToTypeID("transform"), descriptor, DialogModes.NO);
    }
    var resized = visibleContentRect(layer, content);
    var dx = (left + width / 2) - (resized[0] + resized[2]) / 2;
    var dy = (top + height / 2) - (resized[1] + resized[3]) / 2;
    if (Math.abs(dx) > 0.01 || Math.abs(dy) > 0.01) layer.translate(dx, dy);
}

function addText(doc, item, ppi) {
    var font = item.font || {};
    if (font.evidence_status !== "verified" || !font.evidence_id || !(font.size_pt > 0) || !(font.leading_pt > 0) || !font.baseline_px || font.baseline_px.length !== 2 || !isFinite(font.baseline_px[0]) || !isFinite(font.baseline_px[1]) || typeof font.tracking !== "number" || !isFinite(font.tracking) || !/^#[0-9a-fA-F]{6}$/.test(font.color || "")) throw new Error("TYPOGRAPHY_SPEC_REQUIRED: preserve source pixels until exact style is verified");
    var resolvedFont = fontName(font.postscript_name);
    var justification = {left: Justification.LEFT, center: Justification.CENTER, right: Justification.RIGHT}[font.alignment];
    if (!justification) throw new Error("TYPOGRAPHY_SPEC_REQUIRED: explicit alignment required");
    var layer = doc.artLayers.add();
    layer.kind = LayerKind.TEXT;
    var text = layer.textItem;
    text.kind = TextType.POINTTEXT;
    text.contents = String(item.unicode_text || item.layer_name || item.id).replace(/\r\n|\n/g, "\r");
    text.size = font.size_pt;
    text.font = resolvedFont;
    var color = solidColor(font.color);
    if (color) text.color = color;
    text.position = [font.baseline_px[0], font.baseline_px[1]];
    text.tracking = font.tracking;
    text.useAutoLeading = false;
    text.leading = font.leading_pt;
    text.justification = justification;
    return layer;
}

function placeSourcePixels(layer, item, manifest) {
    var frame = item.source_pixel_mapping || {}, box = item.bounds_px || {};
    var aw=frame.canvas_width,ah=frame.canvas_height;
    if(frame.approved_offcanvas_extension===true){
        var e=item.inference_evidence||{};
        if(item.source_route!=="local-matting-inferred" || (item.logical_object_id!=="IVORY"&&item.logical_object_id!=="BLUE") || e.originalHiddenRecovered!==false || !e.report_sha256 || frame.original_canvas_width!==frame.canvas_width || frame.original_canvas_height!==frame.canvas_height || !(frame.asset_canvas_width>frame.canvas_width&&frame.asset_canvas_width<=frame.canvas_width+512) || frame.asset_canvas_width%1!==0 || frame.asset_canvas_height!==frame.canvas_height)throw Error("OFFCANVAS_INFERENCE_MAPPING_INVALID");
        aw=frame.asset_canvas_width;ah=frame.asset_canvas_height;
    }else if(frame.asset_canvas_width!==undefined||frame.asset_canvas_height!==undefined)throw Error("UNAPPROVED_EXTENDED_ASSET_FRAME");
    if (frame.source_sha256 !== manifest.source_reference_sha256 || frame.native_pixel_scale !== 1 || frame.canvas_width !== manifest.canvas.width_px || frame.canvas_height !== manifest.canvas.height_px || box.x !== 0 || box.y !== 0 || box.width !== aw || box.height !== ah) throw new Error("SOURCE_PIXEL_MAPPING_INVALID");
    transformToBounds(layer, box.x, box.y, box.width, box.height, "stretch", {canvas_width: aw, canvas_height: ah, left:0, top:0, width:aw, height:ah});
}

function placeInferredMattePixels(layer, item, manifest) {
    var evidence = item.inference_evidence || {};
    if ((manifest.schema_version !== "prepress-inferred-matte-sample.v1" && manifest.schema_version !== "prepress-dual-text-sample.v1") || item.source_route !== "local-matting-inferred" || evidence.kind !== "estimated-background-and-matte" || !evidence.experiment || !evidence.report_sha256 || item.live_text !== false) throw new Error("INFERRED_MATTE_PROVENANCE_REQUIRED");
    // This validates native-frame geometry and reference identity only. The
    // pixels are derived/inferred and are not claimed to be untouched source.
    placeSourcePixels(layer, item, manifest);
}

function placeManifestAsset(layer, item, manifest, ppi) {
    if (item.source_route === "source-pixels-preserve" || item.source_route === "approved-inferred-redraw") {
        placeSourcePixels(layer, item, manifest);
    } else if (item.source_route === "local-matting-inferred") {
        placeInferredMattePixels(layer, item, manifest);
    } else {
        if(item.source_pixel_mapping)throw Error("RASTER_ROUTE_UNSUPPORTED:"+item.source_route);
        var bounds = item.bounds_mm || {};
        var fitMode = item.placement || (item.role === "background" ? "cover" : "contain");
        transformToBounds(layer, mmToPx(bounds.x, ppi), mmToPx(bounds.y, ppi), mmToPx(bounds.width, ppi), mmToPx(bounds.height, ppi), fitMode, item.visible_content_px);
    }
}

function switchTextVersion(pair, version) {
    if (version !== "source_graphic" && version !== "editable_text") throw new Error("DUAL_TEXT_VERSION_INVALID");
    pair.graphic.visible = version === "source_graphic";
    pair.editable.visible = version === "editable_text";
    if (pair.graphic.visible === pair.editable.visible) throw new Error("DUAL_TEXT_VISIBILITY_INVALID");
}

function fitEditableText(layer, target) {
    if (!target || !(target.width > 0 && target.height > 0)) throw new Error("DUAL_TEXT_TARGET_REQUIRED");
    var b, h;
    for (var n = 0; n < 3; n++) {
        b = layer.bounds; h = b[3].as("px") - b[1].as("px");
        if (!(h > 0)) throw new Error("DUAL_TEXT_EMPTY_FONT_RENDER");
        layer.textItem.size = Number(layer.textItem.size) * target.height / h;
    }
    b = layer.bounds; var width = b[2].as("px") - b[0].as("px");
    var horizontal = 100 * target.width / width;
    if (!(horizontal >= 70 && horizontal <= 130)) throw new Error("DUAL_TEXT_FONT_TOO_DIFFERENT: horizontal scale " + horizontal);
    layer.textItem.horizontalScale = horizontal;
    b = layer.bounds;
    layer.translate(UnitValue(target.x - b[0].as("px"), "px"), UnitValue(target.y - b[1].as("px"), "px"));
    return {sizePt:Number(layer.textItem.size),horizontalScale:horizontal};
}

function createDualTextGroup(doc, item, manifest, base, parentGroup) {
    var versions = item.text_versions || {}, original = versions.source_graphic || {}, live = versions.editable_text || {}, match = live.font_match || {};
    if (versions.default_visible !== "source_graphic" || !original.asset_path || original.live_text !== false || live.live_text !== true || !live.unicode_text || (match.identity !== "substitute" && match.identity !== "exact") || !match.source_font_identity || !match.similarity || !match.differences || (match.identity === "substitute" && !match.differences.length)) throw new Error("DUAL_TEXT_CONTRACT_REQUIRED");
    var asset = new File(base + "/" + original.asset_path);
    if (!asset.exists) throw new Error("DUAL_TEXT_SOURCE_ASSET_MISSING:" + item.id);
    var group = parentGroup ? parentGroup.layerSets.add() : doc.layerSets.add(); group.name = item.id + "_" + item.layer_name + "_\u53cc\u7248\u672c";
    placeEmbedded(asset.fsName); var graphic = doc.activeLayer;
    placeInferredMattePixels(graphic, original, manifest);
    graphic.name = "01_\u539f\u56fe\u56fe\u5f62\uff08\u9ed8\u8ba4\u663e\u793a\uff5c\u975e\u6d3b\u5b57\uff09";
    graphic.move(group, ElementPlacement.INSIDE);
    var editable = addText(doc, live, Number(manifest.canvas.ppi));
    var fit = fitEditableText(editable, live.target_bounds_px);
    editable.name = "02_\u53ef\u7f16\u8f91\u5b57\u4f53\uff08" + (match.identity === "substitute" ? "\u66ff\u4ee3:" : "\u5df2\u8bc1\u5b9e:") + live.font.postscript_name + "\uff5c" + match.similarity + "\uff09";
    editable.move(group, ElementPlacement.INSIDE);
    var pair = {id:item.id,group:group,graphic:graphic,editable:editable};
    switchTextVersion(pair, "source_graphic");
    log("DUAL_TEXT:" + item.id + " font=" + live.font.postscript_name + " identity=" + match.identity + " fitSizePt=" + fit.sizePt + " horizontalScale=" + fit.horizontalScale + " differences=" + match.differences.join(";"));
    return pair;
}

function createTextVersionComps(doc, pairs) {
    if (!pairs.length) return;
    var i, j;
    for (i=0;i<pairs.length;i++) switchTextVersion(pairs[i], "source_graphic");
    doc.layerComps.add("01_\u4fdd\u771f\u56fe\u5f62\uff08\u9ed8\u8ba4\uff09", "\u539f\u56fe\u56fe\u5f62\u663e\u793a\uff1b\u53ef\u7f16\u8f91\u5b57\u4f53\u9690\u85cf\u3002\u5b57\u4f53\u8eab\u4efd\u672a\u786e\u8ba4\u7684\u7248\u672c\u660e\u6807\u66ff\u4ee3\u3002", true, true, true);
    for (i=0;i<pairs.length;i++) switchTextVersion(pairs[i], "editable_text");
    doc.layerComps.add("02_\u53ef\u7f16\u8f91\u5b57\u4f53\uff08\u8fd1\u4f3c\uff0c\u975e\u539f\u5b57\u4f53\uff09", "\u5168\u90e8\u539f\u56fe\u6587\u5b57\u56fe\u5f62\u9690\u85cf\uff1b\u66ff\u4ee3\u5b57\u4f53\u663e\u793a\u3002\u5b57\u5f62/\u5b57\u91cd\u5dee\u5f02\u89c1manifest\u3002", true, true, true);
    for (i=0;i<pairs.length;i++) {
        for (j=0;j<pairs.length;j++) switchTextVersion(pairs[j], "source_graphic");
        switchTextVersion(pairs[i], "editable_text");
        doc.layerComps.add("03_"+pairs[i].id+"_\u5b57\u4f53\u5355\u5757\u5207\u6362", "\u53ea\u5207\u6b64\u5757\uff0c\u907f\u514d\u56fe\u5f62\u6587\u5b57\u4e0e\u5b57\u4f53\u6587\u5b57\u540c\u65f6\u663e\u793a\u3002", true, true, true);
    }
    for (i=0;i<pairs.length;i++) switchTextVersion(pairs[i], "source_graphic");
}

function main() {
    diagMark("MAIN_ENTERED_BEFORE_MANIFEST");
    var manifestFile = new File(MANIFEST);
    diagMark("BEFORE_MANIFEST_READ");
    var manifest = readJson(manifestFile);
    diagMark("MANIFEST_READ_DONE");
    var base = manifestFile.parent.fsName;
    var finalOutput = new File(base + "/reconstruction_bridge_build.next.psd"), finalPreview = new File(base + "/delivery-preview.png"), commit = new File(base + "/bridge-commit.json");
    if (manifest.build_cache_key && commit.exists && finalOutput.exists && finalPreview.exists) {
        var saved = readJson(commit);
        if (saved.status === "ready" && saved.cache_key === manifest.build_cache_key && saved.source_sha256 === manifest.source_reference_sha256) {
            checkpoint(base, "CACHE_HIT_NO_DOCUMENT_CREATED");
            return "CACHE_HIT_NO_DOCUMENT_CREATED";
        }
    }
    if (finalOutput.exists || finalPreview.exists) throw new Error("OUTPUT_ALREADY_EXISTS_USE_ISOLATED_NEW_RUN");
    var ppi = Number(manifest.canvas.ppi || 300);
    checkpoint(base, "MANIFEST_READ_DONE");
    app.displayDialogs = DialogModes.NO;
    app.preferences.rulerUnits = Units.PIXELS;
    var inferredSample = manifest.schema_version === "prepress-inferred-matte-sample.v1";
    var pixelSample = manifest.schema_version === "prepress-source-pixel-sample.v1" || inferredSample || manifest.schema_version === "prepress-dual-text-sample.v1";
    checkpoint(base, "DOCUMENT_CREATE_BEGIN");
    var sampleName = manifest.schema_version === "prepress-dual-text-sample.v1" ? "DUAL-TEXT-"+manifest.job_id : inferredSample ? "JIYE-INFERRED-MATTE-SAMPLE" : "JIYE-SOURCE-PIXEL-SAMPLE";
    var doc = pixelSample ? app.documents.add(Number(manifest.canvas.width_px), Number(manifest.canvas.height_px), ppi, sampleName, NewDocumentMode.RGB, DocumentFill.TRANSPARENT, 1, BitsPerChannelType.EIGHT, "sRGB IEC61966-2.1") : app.documents.add(Number(manifest.canvas.width_px), Number(manifest.canvas.height_px), ppi, "PREPRESS-LAYOUT", NewDocumentMode.RGB, DocumentFill.WHITE);
    diagOwn(doc);
    checkpoint(base, "DOCUMENT_CREATE_DONE");
    var groups = {}, visualGroups = {}, visualSubgroups = {};
    for (var roleIndex = 0; roleIndex < ROLE_ORDER.length; roleIndex++) {
        var role = ROLE_ORDER[roleIndex];
        var group = doc.layerSets.add();
        group.name = ROLE_GROUP[role];
        groups[role] = group;
    }
    var items = manifest.items.slice().sort(function (a, b) { return Number(a.z_index || 0) - Number(b.z_index || 0); });
    var placed = 0, textCount = 0, placeholders = 0, dualPairs = [];
    for (var i = 0; i < items.length; i++) {
        var item = items[i];
        var layer = null;
        if (item.text_versions) {
            checkpoint(base, "DUAL_TEXT_BEGIN:"+item.id);
            var pair = createDualTextGroup(doc,item,manifest,base,groups.text);
            dualPairs.push(pair); placed++; textCount++;
            checkpoint(base, "DUAL_TEXT_DONE:"+item.id);
            continue;
        } else if (item.role === "text") {
            layer = addText(doc, item, ppi);
            textCount++;
        } else if (item.asset_path) {
            var asset = new File(base + "/" + item.asset_path);
            if (!asset.exists) throw new Error("Missing asset " + item.id + ": " + asset.fsName);
            checkpoint(base, "PLACE_BEGIN:" + item.id);
            placeEmbedded(asset.fsName);
            checkpoint(base, "PLACE_DONE:" + item.id);
            layer = doc.activeLayer;
            placeManifestAsset(layer, item, manifest, ppi);
            placed++;
            checkpoint(base, "TRANSFORM_DONE:" + item.id);
        } else {
            layer = doc.artLayers.add();
            placeholders++;
        }
        layer.name = item.id+" :: "+(item.layer_name || item.id);
        var targetGroup = groups[item.role] || groups.decoration;
        if(item.visual_group){
            if(!visualGroups[item.visual_group]){var vg=targetGroup.layerSets.add();vg.name=item.visual_group;visualGroups[item.visual_group]=vg;}
            targetGroup=visualGroups[item.visual_group];
        }
        if(item.visual_subgroup){
            var sk=item.visual_group+"/"+item.visual_subgroup;
            if(!visualSubgroups[sk]){var sg=targetGroup.layerSets.add();sg.name=item.visual_subgroup;sg.visible=item.default_visible!==false;visualSubgroups[sk]=sg;}
            targetGroup=visualSubgroups[sk];
        }
        layer.move(targetGroup, ElementPlacement.INSIDE);
        layer.visible=item.default_visible!==false;
        if(item.editing_constraints&&item.editing_constraints.allow_transform===false){
            layer.name += " [LOCKED: visible fragments; hidden background unverified]";
            layer.allLocked=true;
            checkpoint(base,"EDITING_LOCKED:"+item.id);
        }
        checkpoint(base, "GROUP_MOVE_DONE:" + item.id);
    }
    surfaceVerifyRasterMembership(doc,manifest);
    surfaceLinkAll(doc,manifest);
    createTextVersionComps(doc,dualPairs);
    var token = String(new Date().getTime());
    var output = new File(base + "/reconstruction_bridge_build.pending-"+token+".psd");
    var options = new PhotoshopSaveOptions();
    options.layers = true;
    options.embedColorProfile = true;
    checkpoint(base, "PSD_SAVE_BEGIN");
    doc.saveAs(output, options, false, Extension.LOWERCASE);
    if(!doc.saved||!output.exists)throw Error("OWN_BUILD_SAVE_NOT_VERIFIED");
    checkpoint(base, "PSD_SAVE_DONE");
    diagClose(doc);
    checkpoint(base, "PSD_REOPEN_BEGIN");
    var reopened = app.open(output);diagOwn(reopened);
    checkpoint(base, "PSD_REOPEN_DONE");
    var previewOutput, width, height, resolution, groupsFound;
    try {
        previewOutput = exportCompositePreview(reopened, base, "delivery-preview.pending-"+token+".png");
        checkpoint(base, "REOPENED_PSD_PREVIEW_DONE");
        width = Math.round(reopened.width.as("px"));
        height = Math.round(reopened.height.as("px"));
        resolution = Math.round(reopened.resolution);
        groupsFound = reopened.layerSets.length;
        if (width !== Number(manifest.canvas.width_px) || height !== Number(manifest.canvas.height_px)) throw new Error("SAVED_CANVAS_MISMATCH");
        diagVerifyReopen(reopened,manifest);
    } finally { diagClose(reopened); }
    // Existing published artifacts are never removed. Failed save/reopen/export
    // leaves only pending files and no ready commit; retry uses a fresh token.
    if (finalOutput.exists || finalPreview.exists) throw new Error("PUBLISH_CONFLICT_OLD_OUTPUT_PRESERVED");
    var pendingPSDName = output.name;
    if (!output.rename(finalOutput.name)) throw new Error("PSD_PUBLISH_FAILED");
    if (!previewOutput.rename(finalPreview.name)) {
        if (!output.rename(pendingPSDName)) throw new Error("PREVIEW_PUBLISH_FAILED_ROLLBACK_BLOCKED_PSD_PRESENT_NOT_READY");
        throw new Error("PREVIEW_PUBLISH_FAILED_PSD_ROLLED_BACK");
    }
    output = finalOutput; previewOutput = finalPreview;
    if (manifest.build_cache_key && /^[0-9a-f]{64}$/.test(manifest.build_cache_key)) {
        var commitFile = new File(base + "/bridge-commit.json");
        commitFile.encoding = "UTF-8";
        if (!commitFile.open("w")) throw new Error("READY_COMMIT_WRITE_FAILED");
        commitFile.write('{"status":"ready","cache_key":"'+manifest.build_cache_key+'","source_sha256":"'+manifest.source_reference_sha256+'"}');commitFile.close();
    }
    log("PSD=" + output.fsName);
    log("preview=" + previewOutput.fsName);
    log("canvas=" + width + "x" + height + "@" + resolution);
    log("groups=" + groupsFound + " smartObjects=" + placed + " liveText=" + textCount + " placeholders=" + placeholders);
    writeLog(base, LOG.join("\n"));
    return LOG.join("\n");
}

try {
    main();
} catch (error) {
    try { writeLog(new File(MANIFEST).parent.fsName, "ERROR=" + error.toString() + "\nline=" + error.line); } catch (logError) {}
    throw error;
}
