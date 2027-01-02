# 开发、桌面构建与数据去向

## 入口

工作台对照上版预检单和纸品规格的用法、命令及限制见[改稿核对指南](revision.md)。可选的 [PSD 改字与规格读取脚本](field-tests.md#run) 不参与网页构建。

从仓库根目录执行下面的命令。网页开发和测试需要 Node.js 22.12+，复现和页面测试使用本机 Google Chrome。浏览器示例的设计尺寸适合桌面窗口，建议 1440 × 900 以上。中文字体缺失时系统会替换字形。

```sh
npm --prefix app ci
npm --prefix app run build
npm --prefix app test
npm --prefix app run reproduce
```

`npm test` 在环回地址启动 Vite，使用独立的无头浏览器和模拟 IPC，不请求真实模型。`npm run reproduce` 输出当前诊断值，不会因仍能重现已知问题而失败。两者都从 `app/` 的依赖加载 Chrome 驱动。用 `node scripts/make_demo.mjs` 可重建两个示例，该命令会覆盖示例目录中的同名文件。字体和浏览器版本可能影响栅格化。

| 任务 | 入口 |
| --- | --- |
| 方向确认、图层编辑、候选采用和撤销 | [main.tsx](../app/pilot/main.tsx) |
| 规划、图像请求、上传内容和分层模式 | [engine.ts](../app/pilot/engine.ts) |
| 画幅校验、同色去重、位置搜索 | [compose.ts](../app/pilot/compose.ts) |
| 工程格式、素材拼接、文字与 PSD 写入 | [assembly.ts](../app/src/bj/assembly.ts) · [psd.ts](../app/src/bj/psd.ts) · [psdText.ts](../app/src/bj/psdText.ts) |
| 预检和导出 | [output.ts](../app/pilot/output.ts) · [pilot_output.rs](../app/src-tauri/src/pilot_output.rs) · [print_pilot.py](../app/src-tauri/resources/print_pilot.py) |
| 桌面命令与可选引擎 | [lib.rs](../app/src-tauri/src/lib.rs) · [studio_v2.rs](../app/src-tauri/src/studio_v2.rs) · [gemini_studio.rs](../app/src-tauri/src/gemini_studio.rs) |
| 本地工时统计 | [order_bench.py](../scripts/order_bench.py) |

## macOS 桌面版

本次验证平台为 Apple Silicon macOS。先按 [Tauri v2 前置条件](https://v2.tauri.app/start/prerequisites/) 准备 Apple 开发工具、Rust 和 Cargo，再安装上面的 npm 依赖。仅编辑和导出 RGB PSD 无需安装 Python、模型或 Adobe 软件。其他平台尚未验证，有些原生接口依赖 macOS。

```sh
# 开发模式自动启动 Vite，请先停止占用 4173 的服务
npm --prefix app run desktop:dev

# 构建本机应用
npm --prefix app run desktop:build
```

打包产物位于 `app/src-tauri/target/release/bundle/macos/Banjiang.app`。本仓库发布源码，不提供签名公证安装包。应用标识为 `org.banjiang.studio`，导出写入「文稿 / 版匠开源版导出」。选择「Photoshop 核验」才会尝试让本机 Photoshop 打开副本，可能需要允许自动化权限。结构核验无法代替文字、字形和实物校色。

## 可选功能

**本地校样和回归测试**使用 Python 3.11。先从仓库根目录建立独立环境。仅需本地打样时可仅安装 requirements 中相同版本的 Pillow。

```sh
python3.11 -m venv .venv
.venv/bin/python -m pip install -r specs/gemini-engine/requirements.txt
export BANJIANG_GEMINI_PYTHON="$PWD/.venv/bin/python"
```

选择有使用权的印厂 CMYK 输出 ICC 后才会启用转换。白墨、专色用与净画布同尺寸的灰度 PNG，白色着墨，黑色不着墨。生成独立 TIFF 校样。刀线 PNG 仅叠图，边缘延展仅模拟出血。颜色、总墨量、白墨、套印、陷印和正式刀模要由印前人员复核。

**Codex** 仅用于桌面版的可选云端任务。安装并登录自己的 Codex CLI，必要时在启动桌面进程前设置 `CODEX_BIN` 为可执行文件绝对路径。程序调用本机 CLI，检查登录状态不代表模型或额度可用。规划固定走 Codex，也可以手工排版或导入规划 JSON。引擎不可用、需求为空或未确认上传范围时生成键会置灰。修改需求或切换引擎后需要重新确认。

**Vertex** 是可选图像引擎。需要自己的项目、应用默认凭据（[ADC 文档](https://cloud.google.com/docs/authentication/provide-credentials-adc)）、可用模型权限及预算。设置 `GOOGLE_CLOUD_PROJECT`、`GOOGLE_CLOUD_LOCATION=global` 和上面的解释器路径。仅使用该项目原有的 `gemini-nano-banana-3` 模型标识，能否在你的项目中调用需单独确认。单层请求使用目标区域，联合拆层需要一张背景和 1–7 个前景，并行模式可能产生多次请求。取消等待不保证服务端未计费。

从 Finder 双击启动时可能读不到终端变量。可在本机 `~/Library/Application Support/org.banjiang.studio/studio-engine.json` 写入非敏感设置，例如只为校样提供以下路径。请换成实际绝对路径。

```json
{
  "engine": "codex",
  "pythonPath": "/absolute/path/to/.venv/bin/python"
}
```

如需 Vertex 可增加 `project` 与 `location`。不要在文件中写令牌、密钥或 ADC 内容。`BANJIANG_STUDIO_ENGINE=codex` 会阻止 Vertex 请求，Codex 仍可联网。要完全避开云端操作，请使用浏览器示例。

<a id="hd-split"></a>
## 高清拆层和原图保存

1. 桌面版使用 Vertex 时，在「做细节」选择拆层尺寸。联合和并行拆层均可选 1K、2K、4K，旧请求省略 `imageSize` 时用 1K。方向稿与「单独重做这一层」仍请求 2K。切换拆层尺寸会清除上传确认，选择尺寸本身不发请求。
2. 建议先用 1K 核对内容、显隐和位置，确认采用后保存一份工程。提高档位会重新生成可见的生成层，可能再次收费。新版拆层沿用上次采用的图层位置和大小，新图内容仍可能移动。先检查候选，可放弃或撤销。品牌原件、文字和色块单独保留。
3. 请求使用原有的最长边 1600 px JPEG 参考图。模型可能重绘细节或返回不同尺寸，4K 不代表无损复原。界面分别显示档位、实收像素、素材与画布 PPI。较小的返回图仍按实际像素预警。未提供净尺寸时无法计算物理分辨率。
4. 接受后，草稿和工程保留原始 PNG。预览与 PSD 从原图映射到当前图层框。按净尺寸重排后会重新取样。可用 `preflight.json` 的 `export.sources` 核对内嵌原图尺寸与 SHA-256。PSD 不内嵌可重新缩放的智能对象。旧工程已缩小过的像素无法找回。

图层必须同尺寸、与参考画幅偏差不超过 3%。单层返回 PNG 上限 32 MiB，原件单边最多 8192 px、总像素最多 4096 × 4096。工作画布仍限 1200 万像素。按档位长边和画幅估算整组像素数，工作画布总量、估算值或实际返回总量超过 5500 万时会拒绝组装。工程素材含方向稿合计上限 95 MB。遇到限制可降低档位或减少可见前景。返回后才发现超限时，远端可能已经计费。

`npm --prefix app test` 使用模拟桌面接口和[合成细线](../scripts/test_split_sources.mjs)验证档位切换、原图哈希、重开、重排和实际分辨率预警。可在 `work/pilot/replay/` 核对 `hd-` 开头的工程、PSD、PNG 和预检文件。这些测试不评估真实云端画质或费用。

## 完整离线回归

先准备上述依赖，首次 `cargo fetch` 可能需要联网。设置 `BANJIANG_TEST_CMYK_ICC` 为本机有权使用的 CMYK 输出配置文件绝对路径，或使用本机已安装的默认 CoatedFOGRA39。未找到文件时会跳过对应测试。请在回报里注明跳过项。

```sh
cargo fetch --locked --manifest-path app/src-tauri/Cargo.toml
./scripts/verify_pilot.sh
```

脚本依次运行模拟 SDK 测试、Rust 库测试、印前与计时测试、前端构建和 Chrome 页面回归。默认不执行需要指定私有夹具或真实 Photoshop 的测试。输出位于本机 `work/`，请勿提交整个目录。

## 数据去向

- 浏览器草稿使用本机 IndexedDB，桌面版另在应用数据目录缓存任务文件。工程可内嵌图像、文字和方向稿，导出目录还可能包含 ICC 和其他附件。请使用可信工程，在共享电脑上清理敏感草稿。
- 生成方向时可能发送需求、尺寸与设计指令。规划发送方向稿和需求。拆层还可能发送图层名称、区域和描述。请先核准授权、遮挡敏感信息并核对文本。框选遮挡仅处理工作副本，无法自动识别全部隐私。
- 不要把未获授权的资料、日志、真实工时、凭据或本机路径贴到 GitHub。详见 [SECURITY.md](../SECURITY.md)。
