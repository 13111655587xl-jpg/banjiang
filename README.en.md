# Banjiang · 版匠

A packaging workbench for **editable layered PSDs**. Compare the approved front panel with the assembled artwork, edit text and spacing, replace original assets and review preflight warnings. The interface is in Chinese. Version 2.3 is a pilot for designers and prepress operators.

[中文说明](README.md) · [Help wanted](https://github.com/13111655587xl-jpg/banjiang/issues) · [GPL-3.0-only](LICENSE) · [Third-party notices](THIRD_PARTY_NOTICES.md)

![Local workspace with layer list, editable tissue package and text controls](docs/workbench.png)

## Try a local example

Use Node.js 22.12+ and npm. No AI account or Photoshop is needed for these examples.

```sh
git clone https://github.com/13111655587xl-jpg/banjiang.git
cd banjiang/app
npm ci
npm run dev
```

Open [the workbench](http://127.0.0.1:4173). Choose **卷纸改稿示例** (tissue) or **花卉礼盒示例** (flowers). Select a text layer on the left and edit it on the right. Click **下一步 · 印前与导出** then **导出分层 PSD**. Allow multiple downloads. You get a layered RGB PSD, a PNG preview, a project file, a JSON preflight report and a geometry SVG. Click **打开工程** to reopen the project.

Install Google Chrome to run `npm test` and `npm run reproduce` from `app/`. The latter runs [three synthetic probes](scripts/reproduce.mjs). These are regression checks for [PR #5](https://github.com/13111655587xl-jpg/banjiang/pull/5). The main test suite also covers [PR #6](https://github.com/13111655587xl-jpg/banjiang/pull/6).

## Try the hidden background test

Choose **试一试 · 拆层缺口** on the home screen. The composites match until you hide the square (800 pixels differ) or move it 20 px to the right (400). In a project, **移开看后景** temporarily moves a visible layer in both versions. A matching layered reference is needed to measure the difference.

The optional [offline probes](docs/field-tests.md#run) check a single live-text change against a JSON request, stale PSD pixels, and quantities per pack versus the total. These tests use synthetic fixtures. They do not rerender type in Photoshop or certify print quality.

## Where help is useful

Try changing 12 rolls to 10, then move the bird by 10 px. Compare the result with the previous export via **印前与导出 → 和上版核对改动**. Share the step where another designer would need to repair the PSD in [#4](https://github.com/13111655587xl-jpg/banjiang/issues/4).

We welcome synthetic examples of unintended artwork changes, missing background after moving a layer, or inconsistent quantities across panels. See the [collaboration guide](docs/collaboration.md) and [revision and quantity checks](docs/revision.md) (Chinese).

## Optional desktop features

The optional macOS build integrates local Codex CLI and a Vertex image provider. AI actions send content to external services and may incur charges. The web demo has these actions disabled. Desktop CMYK proofs need a licensed output ICC. Print approval, official artwork, typeface rights, registration and colour checks remain with the designer and printer.

For desktop Vertex splits, use **拆层尺寸** to try 1K first and request 2K or 4K when ready. Both joint and parallel modes regenerate visible artwork. Review the returned pixel dimensions and alignment before accepting. Save the project to keep the returned PNGs. **按净尺寸重排至 300 PPI** renders from those originals at the target print size. The PSD contains raster layers at the current canvas scale. The requested tier does not guarantee print quality. See [limits and offline tests](docs/development.md#hd-split).

Please use only synthetic data in public reports. Projects embed images, and diagnostic logs may contain sensitive paths and prompts. See [contributing](CONTRIBUTING.md) and [security](SECURITY.md).
