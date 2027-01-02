# 怎么证明交给下一位设计师的稿子还能改？

一个包装可以同时出现三种情况。原位合成完全一样，移开图案才看见底图断掉。PSD 内文字记录是 10，屏幕还在显示 12。正面和侧面的中文都正确，顶面却串了另一个货号。下面是三组可离线复现的反例，以及我们还不能判断的地方。

<a id="reveal"></a>
## 先移开前景，再判断后景

打开工作台，点 **试一试 · 拆层缺口**。左边横带完整，右边横带在方块下断开。切换「原位」「隐藏前景」「右移 20 px」，也可以关闭洋红标记查看原图。

![原位没有差异，隐藏方块后有 800 个像素不同，向右移动方块后有 400 个像素不同](reveal.svg)

| 操作 | 完全新露出 | 其中有差异 | 差异边界，右下不含 |
| --- | ---: | ---: | --- |
| 原位 | 0 | 无可比新区域，整图相差 0 | 无 |
| 隐藏 | 1,600 px | 800 px | (30, 40) 至 (70, 60) |
| 右移 20 px | 800 px | 400 px | (30, 40) 至 (50, 60) |

也可以打开下面生成的 `missing.banjiang.json`，选「前景方块 → 移开看后景 → 载入对照工程」，再选 `complete.banjiang.json`。两版画布需同尺寸，选中层及上方开启的图层要有相同 ID、类型、次序、位置和像素。检查只临时改变画面，关闭后原稿不动。

- [Qwen-Image-Layered](https://github.com/QwenLM/Qwen-Image-Layered) 把前后景分成可单独操作的 RGBA 层。这里借用独立移动图层的评价思路，两张图都在本机用矩形生成，不下载模型。[图层拆分论文](https://arxiv.org/abs/2512.15603)
- [pixelmatch](https://github.com/mapbox/pixelmatch) 将差异遮罩与抗锯齿处理做成可配置项。版匠逐像素比较新露出的不透明遮挡区域，半透明过渡另列。没有对照或没有完全露出的像素时，不判断后景完好。差异可能是有意修改。
- [Pillow 社区讨论](https://github.com/python-pillow/Pillow/issues/5247) 提醒我们检查透明通道。这里两张合成图都不透明，RGBA 差图的透明度全部为零。默认 `getbbox()` 会漏掉颜色变化，独立校验显式指定 `alpha_only=False`，再逐像素计数。见 [Pillow 文档](https://pillow.readthedocs.io/en/stable/reference/Image.html#PIL.Image.Image.getbbox) 和[独立测试](../scripts/test_reveal_pixels.py)。

<a id="psd"></a>
## 把活字、图层像素、合成预览分开查

只改一行「包装数量」时，先用[工作台核对上版](revision.md)，导出后可另用 [PSD 只读脚本](../scripts/check_psd_revision.py)。这两项检查互相补充。

1. [ag-psd 的改稿案例](https://github.com/Agamnentzar/ag-psd/issues/239) 和[文字层说明](https://github.com/Agamnentzar/ag-psd#updating-text-layers) 提到，编辑活字记录后，图层缓存与合成预览可能仍留在旧版。测试刻意构造两种反例。`old-preview.psd` 留着旧的合成预览，`old-type-cache.psd` 连文字层像素都没有更新。
2. 按 [Adobe PSD 规范](https://www.adobe.com/devnet-apps/photoshop/fileformatashtml/) 读取文字和变换。比较订单原文和新文、文字记录、锚点、样式、图层顺序、显隐与像素。再按版匠的 8 位普通混合逐层重算，核对两张 PSD 各自的合成预览。保留旧文字层像素且整图没变化的反例，即使内部两张预览一致也会报警。
3. [psd-tools 合成文档](https://psd-tools.readthedocs.io/en/latest/usage/compositing.html) 说明直接调用 `composite()` 可能取到文件原有预览。测试还会用 `ignore_preview=True` 独立重算，输出偏差数量和峰值供诊断。不同合成器可能有舍入差异。[psd-tools 的能力说明](https://psd-tools.readthedocs.io/en/stable/features.html) 明确文字层使用已存像素，不重新画字。
4. 同一次导出，工作台先等待字体就绪再独立绘制。画布尺寸、图层字段与裁切框相同，且只有少量半透明边缘存在舍入差异时，沿用本次预览中的文字像素。对黑、白底各算一次，任一通道相差超过 2 级、两边均为实色且有差异，或变化数超过裁切面积的 0.5%（小字的上限最低取 8 像素），都使用新绘制结果。这个处理只用于工作台当前预览，不写入工程。独立 PSD 比对仍会报告微小差异。可用 `edge-base.psd` 分别对照 `edge-faint.psd`、`edge-solid.psd` 和 `edge-strong.psd`。预期依次为待复核、实色变化报警、透明度变化报警。参见 [Canvas 透明度转换](https://html.spec.whatwg.org/multipage/canvas.html#premultiplied-alpha) 与 [W3C 合成公式](https://www.w3.org/TR/compositing-1/#simplealphacompositing)。

浏览器重开工程会重新绘字，边缘可能有差异。文件中记录的字体和实际显示字形也要分开看。外部编辑器可能替换缺失字体，仍需实际改字、另存、重开检查。[Adobe 缺失字体说明](https://helpx.adobe.com/photoshop/desktop/text-typography/select-manage-fonts/replace-missing-fonts.html)

<a id="run"></a>
## 在本机重跑

从仓库根目录执行。需要 Node.js 22.12+、npm、Google Chrome。后半部分可选，使用 Python 3.12。首次安装依赖需要网络，检查只用本机生成的合成样例。请勿直接解析网上下载的未知 PSD。读取脚本设置了大小与分配限制，仍应在受控环境测试。[psd-tools 输入安全说明](https://psd-tools.readthedocs.io/en/stable/untrusted.html)

```sh
npm --prefix app ci
npm --prefix app run build
npm --prefix app test
npm --prefix app run reproduce
node --experimental-strip-types --test scripts/test_spec_text.mjs

python3 -m venv .venv
.venv/bin/python -m pip install psd-tools==1.29.0 numpy 'Pillow>=10'
export PYTHON="$PWD/.venv/bin/python"
node scripts/test_psd_revision.mjs
```

最后一条命令生成一组独立样例，末行会打印 `work/revision-…` 目录。把下面的 `…` 改为本次生成的后缀。预期前两条核对返回 0，最后一条故意返回 1。

```sh
cases='work/revision-…'
"$PYTHON" scripts/check_psd_revision.py --order specs/revision-order.json "$cases/before.psd" "$cases/after.psd"
node --experimental-strip-types scripts/check_psd_specs.mjs --packs 6 --pulls 90 --total-pulls 540 "$cases/both.psd"
"$PYTHON" scripts/check_psd_revision.py --order specs/revision-order.json "$cases/before.psd" "$cases/old-preview.psd"
```

[订单样例](../specs/revision-order.json) 指定图层名和完整的单行新旧文字。PSD 比对脚本仅支持带不透明底层和合成预览、同尺寸、图层名唯一、顺序一致的简单 RGB 8 位 PSD。按序号和名称配对，有图层 ID 时一并核对。组、蒙版、特效、未知属性和混合文字样式等超出范围时保留未核验状态。尽量只用自己生成的两份稿。两个文件都包含同一个错误时，需要外部可信对照。

| 退出码 | PSD 改字脚本的含义 |
| --- | --- |
| 0 | `matched`，所查范围符合指定改字 |
| 1 | `mismatch`，发现异常。或 `review`，如字形起点变化、其他文字层细小像素差，需要复核 |
| 2 | `unverified` 或参数错误，输入不适用或未能完成检查 |

输出只列层序号、差异数量和固定原因码。`glyphsRerendered` 与 `productionApproved` 始终为 `false`。这轮检查不包含原生 Photoshop 改稿重开或印厂打样。

<a id="quantity"></a>
## 先确定范围，再查数字

[GS1 产品层级示例](https://ref.gs1.org/guidelines/gdm-implementation/#page=25) 把包装层级、内含单品数量和总数分别记录。版匠只借鉴区分范围的做法，不校验 GTIN。`6 包，每包 90 抽，合计 540 抽` 的关系成立。若改成合计 450 抽，应报警。如果只写 `6 包，90 抽，合计 540 抽`，仍需先确认 90 抽的范围。跨面检查和返回码见[规格核对](revision.md#specs)。

欢迎从[合作任务](collaboration.md)选一个反例。可以只贴合成方法、软件版本、预期和实测差异。不要公开客户图、字体、ICC、真实订单、工程或原始日志。
