# 第三方说明

版匠自身代码采用 GPL-3.0-only。依赖、参考实现和用户自行安装的工具各自保留其适用条款。

## PhotoCraft

[psdText.ts](app/src/bj/psdText.ts) 的 TySh 和 EngineData 写入参考了 [PhotoCraft 的文字层实现](https://github.com/storytold/photocraft/blob/main/crates/text/src/psd.rs) 和 PSD 描述符。上游[工作区清单](https://github.com/storytold/photocraft/blob/main/Cargo.toml) 提供 MIT 或 Apache-2.0 许可。这里保留其 [MIT 声明](https://github.com/storytold/photocraft/blob/main/LICENSE-MIT)。

```text
MIT License

Copyright (c) 2026 ArtCraft Team and the PhotoCraft contributors

Permission is hereby granted, free of charge, to any person obtaining a copy
of this software and associated documentation files (the "Software"), to deal
in the Software without restriction, including without limitation the rights
to use, copy, modify, merge, publish, distribute, sublicense, and/or sell
copies of the Software, and to permit persons to whom the Software is
furnished to do so, subject to the following conditions:

The above copyright notice and this permission notice shall be included in all
copies or substantial portions of the Software.

THE SOFTWARE IS PROVIDED "AS IS", WITHOUT WARRANTY OF ANY KIND, EXPRESS OR
IMPLIED, INCLUDING BUT NOT LIMITED TO THE WARRANTIES OF MERCHANTABILITY,
FITNESS FOR A PARTICULAR PURPOSE AND NONINFRINGEMENT. IN NO EVENT SHALL THE
AUTHORS OR COPYRIGHT HOLDERS BE LIABLE FOR ANY CLAIM, DAMAGES OR OTHER
LIABILITY, WHETHER IN AN ACTION OF CONTRACT, TORT OR OTHERWISE, ARISING FROM,
OUT OF OR IN CONNECTION WITH THE SOFTWARE OR THE USE OR OTHER DEALINGS IN THE
SOFTWARE.
```

## 工具与依赖

- 独立检查 PSD、纸品规格与合成样例时，可选用 [psd-tools](https://github.com/psd-tools/psd-tools)（MIT）、[NumPy](https://github.com/numpy/numpy) 和 [Pillow](https://github.com/python-pillow/Pillow)。由使用者单独安装，不随工作台分发。
- [npm 清单](app/package.json)、[Cargo 清单](app/src-tauri/Cargo.toml) 及各自锁文件列出前端与桌面依赖。[Python 依赖](specs/gemini-engine/requirements.txt) 用于可选模块及测试。发布二进制时请按实际打包内容核对和附上相应许可。
- 仓库不分发字体、ICC、Photoshop、Codex CLI、模型权重或云端服务凭据。字体列表只用于排版适配，使用前须确认手中具体文件的许可和覆盖范围。
- 公开示例是为本仓库生成的合成测试用例。示例中的文字、尺寸、图形均用于功能验证。
