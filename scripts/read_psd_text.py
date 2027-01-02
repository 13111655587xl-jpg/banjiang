"""Private helper for check_psd_specs.mjs. Stdout contains local text. Do not publish it."""
import json
import logging
import sys

from psd_local import open_local


def read_labels(filename):
    doc = open_local(filename)
    labels = []
    groups = {}
    for index, layer in enumerate(doc.descendants(), 1):
        if layer.kind != "type" or not layer.is_visible():
            continue
        parent = layer
        while parent is not doc and parent.opacity:
            parent = parent.parent
        if parent is not doc:
            continue
        x, y, right, bottom = layer.bbox
        if right <= 0 or bottom <= 0 or x >= doc.width or y >= doc.height:
            continue
        group = groups.setdefault(id(layer.parent), len(groups))
        labels.append(dict(id=str(index), text=layer.text, group=group, bounds=layer.bbox))
    return labels


if __name__ == "__main__":
    logging.disable(logging.WARNING)
    print(json.dumps(read_labels(sys.argv[1]), ensure_ascii=True))
