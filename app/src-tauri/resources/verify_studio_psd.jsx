/* Read-only source verification. Only fresh documents owned by this invocation
   may be rasterized, merged or closed; the source PSD is never saved. */
(function () {
    var req = __STUDIO_VERIFY_REQUEST__;
    var owned = [], prior = [], priorActive = null, snapshotTaken = false;
    var oldDialogs, dialogsRead = false;
    var result = {
        schema: "banjiang-studio-psd-native.v1", runId: req.runId,
        sourcePsd: req.sourcePsd, sourceSha256: req.sourceSha256,
        previewPath: req.previewPath, status: "not_verified", reasonCode: null,
        message: "Photoshop did not complete readback.",
        document: null, layers: [], editableTexts: [], groups: [], render: null,
        phase: "initializing", failurePhase: null, trace: [],
        cleanup: {ownedDocumentsRemaining: null, userDocumentsUnchanged: false,
            preferencesRestored: false, activeDocumentRestored: false}
    };

    function fail(code, message) {
        var error = new Error(message);
        error.verifyCode = code;
        throw error;
    }
    function guard() {
        if (new File(req.cancelPath).exists || new Date().getTime() >= req.deadlineUnixMs) {
            fail("cancelled_or_timed_out", "Readback expired; no verified result is available.");
        }
    }
    function stage(name) {
        result.phase = name;
        result.trace.push({phase: name, atUnixMs: new Date().getTime()});
    }
    function quote(value) {
        return '"' + String(value).replace(/[\\"\x00-\x1f]/g, function (c) {
            if (c === "\\") return "\\\\";
            if (c === '"') return '\\"';
            var hex = c.charCodeAt(0).toString(16);
            while (hex.length < 4) hex = "0" + hex;
            return "\\u" + hex;
        }) + '"';
    }
    function encode(value) {
        if (value === null || typeof value === "undefined") return "null";
        if (typeof value === "string") return quote(value);
        if (typeof value === "number") return isFinite(value) ? String(value) : "null";
        if (typeof value === "boolean") return String(value);
        var parts = [], key;
        if (value instanceof Array) {
            for (key = 0; key < value.length; key++) parts.push(encode(value[key]));
            return "[" + parts.join(",") + "]";
        }
        for (key in value) if (value.hasOwnProperty(key)) parts.push(quote(key) + ":" + encode(value[key]));
        return "{" + parts.join(",") + "}";
    }
    // Avoid relying on DOM Document.id. Use Action Manager documentID and read
    // document DOM only when that document is selected.
    function documentId(reference) {
        var id = executeActionGet(reference).getInteger(stringIDToTypeID("documentID"));
        if (typeof id !== "number" || id <= 0) fail("document_identity_unavailable", "Photoshop did not return a stable document ID.");
        return id;
    }
    function activeDocumentId() {
        if (!app.documents.length) return null;
        var reference = new ActionReference();
        reference.putProperty(charIDToTypeID("Prpr"), stringIDToTypeID("documentID"));
        reference.putEnumerated(charIDToTypeID("Dcmn"), charIDToTypeID("Ordn"), charIDToTypeID("Trgt"));
        return documentId(reference);
    }
    function openDocumentIds() {
        var ids = [], count = app.documents.length;
        for (var i = 1; i <= count; i++) {
            var reference = new ActionReference();
            reference.putProperty(charIDToTypeID("Prpr"), stringIDToTypeID("documentID"));
            reference.putIndex(charIDToTypeID("Dcmn"), i);
            ids.push(documentId(reference));
        }
        return ids;
    }
    function isDocumentOpen(id) {
        var ids = openDocumentIds();
        for (var i = 0; i < ids.length; i++) if (ids[i] === id) return true;
        return false;
    }
    function activateDocument(id) {
        if (activeDocumentId() !== id) {
            var reference = new ActionReference(), descriptor = new ActionDescriptor();
            reference.putIdentifier(charIDToTypeID("Dcmn"), id);
            descriptor.putReference(charIDToTypeID("null"), reference);
            executeAction(charIDToTypeID("slct"), descriptor, DialogModes.NO);
        }
        if (activeDocumentId() !== id) fail("document_activation_failed", "Photoshop did not select the requested document.");
        return app.activeDocument;
    }
    function snapshot() {
        var rows = [], restoreId = activeDocumentId(), ids = openDocumentIds();
        try {
            for (var i = 0; i < ids.length; i++) {
                var doc = activateDocument(ids[i]), filePath = null;
                try { filePath = doc.fullName.fsName; } catch (unsaved) {}
                rows.push({id: ids[i], saved: doc.saved, width: doc.width.as("px"),
                    height: doc.height.as("px"), topLevelLayerCount: doc.layers.length,
                    historyLength: doc.historyStates.length, filePath: filePath});
            }
        } finally {
            if (restoreId !== null && isDocumentOpen(restoreId)) activateDocument(restoreId);
        }
        rows.sort(function (a, b) { return a.id - b.id; });
        return rows;
    }
    function wasOpen(id) {
        for (var i = 0; i < prior.length; i++) if (prior[i].id === id) return true;
        return false;
    }
    function own(doc) {
        app.activeDocument = doc;
        var id = activeDocumentId();
        if (wasOpen(id)) fail("source_already_open", "The PSD is already open. Close it before readback; the existing document was preserved.");
        owned.push(id);
        return id;
    }
    function bounds(layer) {
        var b = layer.bounds;
        return [b[0].as("px"), b[1].as("px"), b[2].as("px"), b[3].as("px")];
    }
    function inventory(container, parentId, parentVisible, path) {
        for (var i = 0; i < container.layers.length; i++) {
            guard();
            if (result.layers.length >= 10000) fail("too_many_layers", "Readback is limited to 10000 layers.");
            var layer = container.layers[i], isGroup = layer.typename === "LayerSet";
            var effectiveVisible = parentVisible && layer.visible;
            var isText = !isGroup && layer.kind === LayerKind.TEXT;
            var row = {id: layer.id, name: layer.name, parentId: parentId, indexPath: path.concat([i]),
                kind: isGroup ? "group" : (isText ? "text" : String(layer.kind)),
                visible: layer.visible, effectiveVisible: effectiveVisible,
                opacity: layer.opacity, blendMode: String(layer.blendMode),
                locked: layer.allLocked, boundsPx: bounds(layer)};
            result.layers.push(row);
            if (isGroup) {
                result.groups.push({id: layer.id, name: layer.name, parentId: parentId,
                    visible: layer.visible, effectiveVisible: effectiveVisible, childCount: layer.layers.length});
                inventory(layer, layer.id, effectiveVisible, row.indexPath);
            } else if (isText) {
                result.editableTexts.push({id: layer.id, name: layer.name, parentId: parentId,
                    contents: layer.textItem.contents, font: layer.textItem.font,
                    sizePt: layer.textItem.size.as("pt"), visible: layer.visible,
                    effectiveVisible: effectiveVisible, boundsPx: row.boundsPx});
            }
        }
    }
    function rasterizeVisibleText(container, parentVisible) {
        var count = 0;
        for (var i = 0; i < container.layers.length; i++) {
            guard();
            var layer = container.layers[i], visible = parentVisible && layer.visible;
            if (!visible) continue;
            // These are layers in our private duplicate, never the source document.
            layer.allLocked = false;
            if (layer.typename === "LayerSet") count += rasterizeVisibleText(layer, visible);
            else if (layer.kind === LayerKind.TEXT) {
                layer.rasterize(RasterizeType.TEXTCONTENTS);
                count++;
            }
        }
        return count;
    }
    function writeResult() {
        var file = new File(req.resultPath);
        if (file.exists) fail("receipt_already_exists", "Refusing to overwrite an existing native receipt.");
        file.encoding = "UTF-8";
        if (!file.open("w")) fail("receipt_write_failed", "Cannot open the native receipt.");
        try {
            if (!file.write(encode(result))) fail("receipt_write_failed", "Cannot write the native receipt.");
        } finally { file.close(); }
    }

    try {
        stage("preflight");
        guard();
        var sourceFile = new File(req.sourcePsd), previewFile = new File(req.previewPath);
        var resultFile = new File(req.resultPath), cancelFile = new File(req.cancelPath);
        if (!sourceFile.exists || !previewFile.exists || previewFile.length !== 0
                || previewFile.parent.fsName !== sourceFile.parent.fsName
                || resultFile.parent.parent.fsName !== sourceFile.parent.fsName
                || cancelFile.parent.fsName !== resultFile.parent.fsName) {
            fail("output_boundary_invalid", "Readback paths must belong to this exported PSD and this new run.");
        }
        priorActive = activeDocumentId();
        stage("snapshot_initial");
        prior = snapshot();
        snapshotTaken = true;
        stage("check_existing_target");
        for (var p = 0; p < prior.length; p++) {
            if (prior[p].filePath === sourceFile.fsName) {
                fail("source_already_open", "The PSD is already open. Close it before readback; the existing document was preserved.");
            }
        }
        oldDialogs = app.displayDialogs;
        dialogsRead = true;
        app.displayDialogs = DialogModes.NO;
        guard();
        // Even when path spelling differs (aliases/case), own() refuses any prior ID.
        stage("open_source");
        var sourceId = own(app.open(sourceFile));
        var source = activateDocument(sourceId);
        guard();
        stage("source_inventory");
        inventory(source, null, true, []);
        var visibleText = 0, visibleArt = 0;
        for (var t = 0; t < result.editableTexts.length; t++) if (result.editableTexts[t].effectiveVisible) visibleText++;
        for (var a = 0; a < result.layers.length; a++) {
            if (result.layers[a].kind !== "group" && result.layers[a].effectiveVisible) visibleArt++;
        }
        result.document = {width: source.width.as("px"), height: source.height.as("px"),
            resolution: source.resolution, mode: String(source.mode), bitDepth: String(source.bitsPerChannel),
            topLevelLayerCount: source.layers.length, layerCount: result.layers.length,
            artLayerCount: result.layers.length - result.groups.length, groupCount: result.groups.length,
            editableTextLayerCount: result.editableTexts.length, visibleTextLayerCount: visibleText,
            visibleArtLayerCount: visibleArt};
        guard();
        stage("duplicate_source");
        var renderId = own(activateDocument(sourceId).duplicate("BANJIANG-READBACK-" + req.runId, false));
        var render = activateDocument(renderId);
        stage("render_visible_text");
        var rasterized = rasterizeVisibleText(render, true);
        guard();
        // Two empty transparent layers make Merge Visible available even for one
        // visible layer. This invokes Photoshop's layer compositor, not the PSD's
        // stored flattened preview. Existing hidden layers stay hidden.
        stage("merge_visible");
        render = activateDocument(renderId);
        var emptyA = render.artLayers.add();
        emptyA.name = "BANJIANG-READBACK-EMPTY-A";
        var emptyB = render.artLayers.add();
        emptyB.name = "BANJIANG-READBACK-EMPTY-B";
        render.mergeVisibleLayers();
        var convertedToRgb = render.mode !== DocumentMode.RGB;
        if (convertedToRgb) render.changeMode(ChangeMode.RGB);
        var convertedTo8Bit = render.bitsPerChannel === BitsPerChannelType.THIRTYTWO;
        if (convertedTo8Bit) render.bitsPerChannel = BitsPerChannelType.EIGHT;
        guard();
        if (!previewFile.exists || previewFile.length !== 0) fail("preview_changed", "The reserved preview changed during readback.");
        var png = new PNGSaveOptions();
        png.interlaced = false;
        stage("save_preview");
        render = activateDocument(renderId);
        render.saveAs(previewFile, png, true, Extension.LOWERCASE);
        guard();
        // The reserved File may retain its earlier zero length after saveAs.
        var writtenPreview = new File(req.previewPath);
        if (!writtenPreview.exists || writtenPreview.length === 0) fail("preview_missing", "Photoshop did not write the actual layer preview.");
        result.render = {fromActualLayers: true, method: "duplicate-rasterize-visible-text-merge-visible-png",
            visibleTextLayersRasterized: rasterized, convertedToRgb: convertedToRgb,
            convertedFrom32To8Bit: convertedTo8Bit, sourceSaved: false,
            visualComparisonRequired: true};
        result.status = "rendered";
        result.message = "Actual layers were inventoried and rendered. Visual similarity has not been compared.";
    } catch (error) {
        result.status = "not_verified";
        result.reasonCode = error.verifyCode || "photoshop_error";
        result.message = String(error.message || error);
        result.failurePhase = result.phase;
        result.errorLine = typeof error.line === "number" ? error.line : null;
    } finally {
        stage("cleanup");
        var cleanupErrors = [], remaining = 0;
        for (var o = owned.length - 1; o >= 0; o--) {
            try {
                if (wasOpen(owned[o])) throw new Error("Refusing to close a pre-existing document.");
                if (isDocumentOpen(owned[o])) activateDocument(owned[o]).close(SaveOptions.DONOTSAVECHANGES);
            } catch (closeError) { cleanupErrors.push(String(closeError)); }
        }
        try {
            for (var r = 0; r < owned.length; r++) if (isDocumentOpen(owned[r])) remaining++;
        } catch (remainingError) { remaining = owned.length; cleanupErrors.push(String(remainingError)); }
        result.cleanup.ownedDocumentsRemaining = remaining;
        result.cleanup.initialSnapshotComplete = snapshotTaken;
        try {
            if (dialogsRead) app.displayDialogs = oldDialogs;
            result.cleanup.preferencesRestored = !dialogsRead || String(app.displayDialogs) === String(oldDialogs);
        } catch (preferenceError) { cleanupErrors.push(String(preferenceError)); }
        try {
            if (priorActive !== null) {
                if (isDocumentOpen(priorActive)) activateDocument(priorActive);
            }
            stage("snapshot_final");
            result.cleanup.userDocumentsUnchanged = snapshotTaken && encode(prior) === encode(snapshot());
            result.cleanup.activeDocumentRestored = priorActive !== null
                ? activeDocumentId() === priorActive : snapshotTaken && app.documents.length === 0;
        } catch (snapshotError) { cleanupErrors.push(String(snapshotError)); }
        result.cleanup.errors = cleanupErrors;
        if (remaining || cleanupErrors.length || !result.cleanup.userDocumentsUnchanged
                || !result.cleanup.preferencesRestored || !result.cleanup.activeDocumentRestored) {
            if (result.status === "rendered") {
                result.status = "not_verified";
                result.reasonCode = "cleanup_unconfirmed";
                result.message = "Readback document cleanup or prior document state could not be confirmed.";
            }
        }
        stage("finished");
        result.completedAtUnixMs = new Date().getTime();
        writeResult();
    }
}());
