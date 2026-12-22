# 版匠 Banjiang

**把包装正面做成设计师可以接着改的分层 PSD。** 这个 2.3 试用版把参考图、文字、图案和正式原件分开管理，方便逐层核对和替换。欢迎做图像处理、排版、印前和包装设计的朋友一起试。

[English](README.en.md) · [待认领任务](https://github.com/13111655587xl-jpg/banjiang/issues) · [复现三个问题](docs/cases.md) · [开发与桌面版](docs/development.md) · [贡献指南](CONTRIBUTING.md)

![版匠包装工作台打开卷纸合成示例，左侧 12 个图层，中间是包装画布，右侧是可以修改的包装数量](docs/workbench.png)

## 先试一次改稿

本地网页可以直接编辑和导出。使用 Node.js 22.12+ 和 npm，首次安装依赖需联网。示例不需要 API Key、付费模型或 Photoshop。

```sh
git clone https://github.com/13111655587xl-jpg/banjiang.git
cd banjiang/app
npm ci
npm run dev
```

打开 [127.0.0.1:4173](http://127.0.0.1:4173)，点 **卷纸改稿示例**。在左侧点「包装数量」，把「12 卷装」改成「10 卷装」。隐藏「橘色小鸟」看看卷纸有没有缺口，再把它打开。

点 **下一步 · 印前与导出 → 导出分层 PSD**。浏览器可能询问是否允许多文件下载。选择「打开工程」读回 `project.banjiang.json`，确认修改仍在。也可以试[花卉礼盒示例](app/public/direction-demo/reference.png)。

| 文件 | 可以检查什么 |
| --- | --- |
| `design.psd` | RGB 8 位分层稿，含可编辑文字层。插画是像素层 |
| `input.png` | 导出时的合成效果，可与 PSD 打开结果对照 |
| `project.banjiang.json` | 重新编辑用的工程，内含图片和方向稿，注意保密 |
| `preflight.json` | 尺寸、素材有效分辨率、文字和正式原件等检查结果 |
| `geometry.svg` | 部分几何形状与装饰的路径，不能充当刀模 |

## 最想一起解决的三个问题

下面都是从现有代码跑出来的结果。进入 `app/`，安装本机 Google Chrome 后运行 `npm run reproduce`，全程使用合成图。

| 观察 | 希望改进 | 从哪里入手 |
| --- | --- | --- |
| 两个同色图形叠放，去重后移开前景，后景少了 800 个像素 | 前后景可独立编辑，保留还原能力 | [图层去重](docs/cases.md#overlap) |
| 25 mm 方形按 300 PPI 重排到 295 px，网页仍提示分辨率不足 | 区分像素取整和实际缺像素 | [印前预检](docs/cases.md#density) |
| 合成像素不变，增加隐藏文字层后，误差从 6.8 变为 0 | 隐藏层不干扰对齐评分 | [遮罩与评分](docs/cases.md#hidden-text) |

**设计师也能参与。** 用示例改一次规格或换一张图，告诉我们哪一步在 Photoshop 里必须重做。请在 [Issues](https://github.com/13111655587xl-jpg/banjiang/issues) 留下步骤和软件版本。只发合成测试图，不要贴客户稿、客户名称或原始日志。

## 能力和边界

- **本地编辑**支持导入方向稿、手动排版、字距、图层显隐、替换原件、候选对照和导出。方向稿用作参考，不会自动变成完整的可编辑源文件。
- **macOS 桌面版**可选用本机 Codex CLI 规划图层和生图。Vertex 图像引擎支持联合拆层和分层请求。使用这些操作会向相应服务发送所选图文，可能计费。浏览器版本禁用云端按钮。详见[配置和数据去向](docs/development.md)。
- **印前**支持按净尺寸重排，桌面版可使用自备 ICC 输出 CMYK TIFF 校样。重排不会增加原位图细节。商标、认证、条码、字体、刀模、出血、套印和色样仍需人工核准。预检始终保留 `productionApproved: false`。
- **验证进度**见[测试记录](docs/validation.md)。尚无真实配对工时支持效率承诺，没有经过印厂生产放行。

## 许可

[GPL-3.0-only](LICENSE) · [第三方声明](THIRD_PARTY_NOTICES.md) · [反馈安全问题](SECURITY.md)

允许商用。对外分发修改版时，请遵守 GPL 第 3 版的许可、版权声明及对应源代码要求。
