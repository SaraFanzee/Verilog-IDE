# Verilog IDE

[English](README.en.md) · 简体中文

<img width="2560" height="1344" alt="总览" src="https://github.com/user-attachments/assets/7774a997-2078-446f-b011-c9329b8773a5" />


使用 Electron、Monaco、Yosys 和 slang 的 Verilog/SystemVerilog 桌面工作台。应用内置四态网表仿真器，打开后可直接综合自带的计数器与三态总线示例。

版本改动见[更新日志](CHANGELOG.md)或[英文更新日志](CHANGELOG.en.md)。

## 使用

1. 解压适合当前系统的发行包。Windows 运行 `Verilog IDE.exe`，Linux x64 运行 `./verilog-ide`。

   标题栏右侧可在「简体中文」与「English」之间切换。工作台即时更新并保存语言偏好。Monaco 的内置菜单和命令面板在下次启动时应用所选语言。

2. 启动时源码编辑器占满视图。新建、打开和保存源码的图标位于编辑器标题栏中。点击「综合」进入并排联调。左侧源码编辑器占满工作区高度，右侧上方显示电路和检查器，下方显示波形。点击分隔线上的左箭头隐藏源码，右箭头让源码全屏，点击边缘箭头恢复并排联调。顶部时间控制工具栏与电路图同步收起和展开。拖动分隔线调整面板大小，本次会话中切换布局或再次综合会保留并排比例。直接综合示例，或打开自己的 `.v`、`.sv` 和头文件。实时语法检查和综合都会读取编辑器当前内容。默认使用「RTL · 信号调试」。在电路图标题栏切换「RTL」或「门级」时，应用用当前源码和该层级最近保存的模板重新综合。
<img width="767" height="402" alt="综合" src="https://github.com/user-attachments/assets/cc5883a6-e8aa-4346-a497-161d0a5da853" />

3. 「声明信号」按模块实例分组，综合后默认只展开顶层。点击实例名可展开或折叠。搜索会临时展开匹配路径，清空搜索可恢复原来的展开状态。悬停信号名可查看完整路径。将鼠标悬停在电路图的导线上可高亮整条导线。单击可锁定高亮，平移或缩放时仍会保留。单击另一条导线可切换，单击空白处或元件可取消锁定。在信号列表中选取波形，或右键点击电路图上的导线，将它添加到波形观察窗。波形观察列表中，点击名称前的「×」可移除信号，点击数值右侧的进制按钮可切换显示格式。信号列表的进制按钮、电路图中导线或端口数值的右键菜单也可设置进制，各视图同步更新。在电路图选中子模块可进入该层级。
<img width="739" height="440" alt="声明信号列表" src="https://github.com/user-attachments/assets/d2eac03e-d276-4a8f-a2bf-71472b04eab8" />

4. 在电路图单击一位输入可翻转，右键可指定 `X`、`Z` 或数值。多位输入支持二进制、十六进制、无符号十进制和补码有符号十进制。在电路图上的修改从应用时刻持续到再次修改或仿真结束。
<img width="741" height="555" alt="电路图点击输入" src="https://github.com/user-attachments/assets/de43a85c-8237-4e16-b2de-4f9ea8a0532e" />

5. 暂停时可以在波形图上同样编辑输入。默认覆盖该时刻所在的整周期，也可选择一个仿真步长或持续至结束。临时覆盖结束后恢复原定激励。回改历史会把仿真光标移到最早受影响时刻。编辑未来激励时，光标保持在原位置。
<img width="740" height="522" alt="波形图输入" src="https://github.com/user-attachments/assets/4895ab7a-645b-4682-a041-46fe2671e3be" />

6. 点击波形时间刻度可定位光标。每两个主刻度之间等分为十段。时间窗两端可分别拖动，拖动中间的色带可平移整个范围。时间轴也支持跟随光标。电路图中可用滚轮围绕指针缩放，用左键拖动视图。「适配」显示全图。
7. 电路图使用 ANSI/IEEE 91 常见逻辑门的特形符号、带时钟标记的寄存器和梯形选择器。导线采用正交布线，分支接点带圆点。可映射到网表的变量标注在对应的导线或寄存器附近。输入和时钟在最左列，输出在最右列。密集门级电路按连接关系分层，同层元件较多时分列排列。配色面板可分别调整输入、输出、双向端口和其他元件的边框与填充。

### 综合模板和 Yosys 脚本

点击「综合」右侧的下拉箭头，打开「综合与检查设置」→「综合与命令」。选择模板，调整模块层级、内部观察点和 RTL 优化或 ABC 映射开关。下方会显示完整的 Yosys 脚本。

| 模板 | 默认行为 |
| --- | --- |
| RTL · 信号调试 | 保留层级和观察点，执行 `memory_map` 和 `opt -keepdc`，方便对照源码。 |
| RTL · 深度优化 | 执行 `opt -full`，简化表达式和选择器，保留 RTL 运算单元。 |
| 门级 · 标准综合 | 执行 `synth -noabc -nofsm`，可启用 ABC 或关闭观察点保留。 |
| 门级 · 面积优先 | 用 `share -aggressive` 尝试共享运算器，可能增加组合路径级数。 |
| 门级 · 时序优先 | 用 ABC 的 `balance`、`rewrite`、`refactor` 平衡和重写组合逻辑。 |
| 门级 · 算术优化 | 用 `wreduce`、`alumacc`、`maccmap` 和 `techmap` 优化多操作数加法和乘加。 |

可以直接增删、修改或重排命令。手动编辑后，会改写脚本的开关暂时禁用。「恢复模板」还原当前模板的开关和脚本。切换模板再切回可找回本次对话框中的草稿。「保存」应用当前模板和公共设置，点击「综合」运行。已保存的模板修改在本次应用会话内保留。「取消」或 Esc 放弃未保存的修改。

- 语言标准、顶层、层级、包含目录、宏和参数由 `read_slang -F inputs.f` 读取。在「诊断与日志」→「日志」中可查看实际脚本和参数。
- 请按顺序各保留一行 `write_json source.json` 和 `write_json design.json`。前者保存源码信号和存储器快照，后者导出供显示和仿真的网表。应用存储器初值时，IDE 会在第一条导出后更新快照，再读回并运行余下命令。
- 时序和算术模板默认在 ABC 前后执行 `ltp -noff`。在日志中搜索 `Longest topological path` 比较逻辑级数。实际延迟还取决于器件、负载和布线。

### 实时语法检查

点击「综合」右侧的下拉箭头，打开「综合与检查设置」→「语法检查」。默认开启实时检查，采用**完整层次展开**和**严格**预设。保存后会重新检查当前源码，并在本机保留本页设置。取消或按 Esc 放弃更改。调整检查选项不会修改综合脚本。

- **完整层次展开**按顶层和参数覆盖解析实例、生成块和连接，适合检查端口漏接、端口位宽、多重驱动和锁存器。若报找不到模块，先确认已打开依赖文件，并在「目录与参数」中设置包含目录和宏。
- **快速检查**使用 `--lint-only`，跳过完整展开和顶层参数覆盖。适合编辑未完成的设计或缩短大工程的反馈时间。部分依赖实例、参数和控制流的诊断可能缺失。两种模式均使用当前语言标准、包含目录和宏。
- **slang 默认**沿用工具默认级别。**严格**额外开启 56 项检查，包括位宽截断与扩展、操作数类型、符号转换、无符号算术右移、隐式线网、显式留空输入、未使用信号、缺少驱动及 case 分支问题。**全部警告**使用 `-Weverything`。检查范围仍取决于 slang 的语义规则，例如仅有位宽差异的相等比较不一定触发警告。
- **自定义**支持从 250 个选项中按分类、编号、选项名或中文释义筛选。修改单项会沿用当前预设的其余级别。可选忽略、警告或错误。输入 `W013` 即可定位无符号算术右移。原有错误级别会保留，部分错误也支持降级。恢复检查默认值后须保存。
- **额外 slang 参数**以空格分隔，最后传给实时检查，可覆盖上面的设置。例如 `-Wno-unused-port --error-limit 50`。支持本版本的警告选项、警告组和常用分析参数（例如 `--ignore-unknown-modules`、`--single-unit`、`--max-case-analysis-steps`）。不接受其他输入文件、输出重定向或改变任务类型的参数。

简体中文界面在诊断列表和编辑器标记中显示中文释义。悬停诊断行可查看英文，日志保留工具原文。切换语言会立即刷新已有诊断。规则以 [slang 12.1.0 的诊断定义](https://github.com/MikePopoloski/slang/blob/42710c788/scripts/diagnostics.txt)和[默认级别](https://github.com/MikePopoloski/slang/blob/42710c788/source/driver/CompatSettings.cpp)为准。无法识别的诊断保留原文。

### 外部存储器初始化

先保存 HDL 源文件。将 `rv32i_test.hex` 放在 `ROM.v` 旁边，即可写 `initial $readmemh("rv32i_test.hex", mem);`。也可以写 `initial $readmemb("../data/boot.bin", mem);`。直接写在调用中的相对路径以该源文件所在目录为准，也支持绝对路径。Windows 下可直接写中文路径，例如 `$readmemh("数据/程序.hex", mem);`。建议使用正斜杠 `/`。通过宏或参数传入文件名时请使用不含中文等非 ASCII 字符的绝对路径。修改数据文件后重新综合。

### 存储器窗口

综合后点右侧 **存储器**，选择一个实例。右键点击电路图中的子模块可以定位其中的存储器。窗口可拖动、缩放，游标移动时同步刷新。地址使用十六进制，默认按字编号。可切换到字节地址，或者为从零开始的 32 项数组显示 RISC-V 寄存器别名。

- **仿真值** 下双击单元格或按 Enter 暂停仿真，编辑后点击「单次写入」。先处理当前步已有的电路事件，再更新整个字的触发器状态及输出，取消这些触发器较早排队的输出，按正常延迟传播。后续时钟仍可覆盖。同一时刻再次写同一地址会替换之前的记录。回到零后会重放记录，可在 **写入** 中定位、修改或删除。改变仿真步长会重置激励及写入记录。
- **初始值** 模式中，修改先暂存。**应用并重新综合** 将一次应用所有暂存的存储器，成功后从零重新计算并清除仿真写入记录。编辑仅在本次会话内有效，普通综合重新读取源文件。要保留数据请主动导出。IDE 不会自动改写 HDL 或初始化文件。
- 方向键移动，Shift 扩选，也可拖动选择。Ctrl+A 全选，Ctrl+C 复制，Ctrl+V 粘贴连续数据，使用 **填充** 可将选区清零或设置为同一个数。批量写入中任何字越界或只读都会拒绝整次操作。撤销和重做保留最近 50 次操作。
- 勾选起始下标、深度相同的 Bank 后点 **合并查看**。按勾选顺序从最低位向最高位拼接。选择 **字节地址** 后，每个合并字的地址步长为字节数。读写地址仅在地址和使能能可靠映射时标示，写使能地址不代表写入已提交。
- 导入从选区起点开始，多选时限制在选区内，未覆盖的数据保留。单选时导出整个存储器，多选时仅导出选区。文件格式由下拉框指定，文本和 CSV 使用显示进制，HEX 和 BIN TXT 分别按十六和二进制解析，支持空白、逗号、注释与 `@十六进制字地址`。原始二进制按每字向上取整到字节，可选择大端或小端。混合 X/Z 请用 BIN TXT 无损保存。

只列出综合前端保留且能关联至实例的命名存储器。仿真时仅允许写入能映射到独立、完整时钟触发器的字。ROM、常量、共享位和无法安全定位的字只读，无法取得的值显示为 `—`。多个实例共享同一模块定义时，不能单独修改其中一个实例的初始化镜像。

## 仿真约定

门级 `$_TBUF_` 与 RTL `$tribuf` 使用同一尺寸的三角形。悬停在三态缓冲器的常量端口名称或 MUX 的省略标签上，可查看完整的端口赋值。

按 `F11` 进入或退出全屏。使用 `Ctrl++`（或 `Ctrl+=`）、`Ctrl+-` 和 `Ctrl+0` 放大、缩小或还原整个界面。源码编辑器的右键菜单提供常用文本编辑操作。

多位总线的两侧带有边框，中央线色表示逻辑状态。在电路图的「配色」中可分别修改「总线边框」「关键路径」和「画布背景」，下次启动沿用所选颜色。布线完成后会反复简化折线、压缩空白，并在新布局上复查。

集线器和分线器画成一条粗竖线，左侧为输入，右侧为输出。已声明信号按源码名称和位序标注，例如 `src[3:2]`。以元件端口标识未声明信号时，写出实例名、端口名和位选，例如 `$procmux$50.B[14:0]`。`32×sel[0]` 表示将同一位复制 32 次，`32'b0` 表示 32 位全零。悬停在分支标签上可查看它与整条总线的位对应关系。悬停在导线或端口上可查看位宽、当前值和显示进制。

勾选电路图工具栏的「关键路径」可查看从顶层分析得到的总传播延迟最长的一条数据路径。所选的关键路径颜色标出经过的元件、引脚和导线分支，图例旁以同色显示总延迟。悬停在数值上可查看路径顺序。子模块的输入按位继承上层信号的到达延迟。打开子模块时，仅高亮顶层关键路径在该实例内经过的部分，总延迟和路径顺序保持不变。修改元件延迟或仿真步长会更新结果。
<img width="1486" height="644" alt="关键路径" src="https://github.com/user-attachments/assets/000a04ba-9598-46a0-93d3-42b0a2d16363" />


路径从输入端口或存储元件输出开始，在输出端口或存储元件的数据、同步控制输入结束。发起路径的存储元件计入其输出延迟。总延迟按当前元件延迟之和乘以仿真步长估算，导线延迟与建立时间按零处理，锁存器按时序边界处理。等长时显示其中一条。影响终点的组合反馈会显示提示。

- 仿真步长以整数 ps 设置，默认 50 ps。时钟周期与结束时间使用 ns，默认分别为 1 ns 与 100 ns。时间设置会在停止输入片刻后自动生效，按回车或离开输入框也可立即生效。输入值无效时继续使用上一次有效设置。播放速度可在 1 到 100 ns/s 间调整，默认每秒推进 10 ns。时钟周期为仿真步长的正偶数倍，仿真范围最多 100,000 个仿真步长。修改仿真步长会重置激励。顶部周期用作整周期步进和波形整周期覆盖的时间基准，识别为时钟的端口可以另设周期。
- 普通输入默认低电平，双向外部驱动默认高阻，识别出的时钟从低电平开始。仿真默认应用元件延迟，可在「元件清单」单独调整，或使用「延迟全部清零」和「恢复默认」。修改延迟保留已添加的激励，并从零重新计算波形。
- 默认延迟按逻辑深度估算，以仿真步长为单位。例如反相器和与非门为 1，二输入与门、或门及基本触发器为 2，异或与二选一选择器为 3，加减为 4，宽选择器为 5，乘法为 8，除法为 12。这些值是通用相对估计。实际延迟还取决于映射工艺、位宽、负载和布线。延迟采用惯性模型，比延迟更短的脉冲可能被滤除。
- 仿真基于所选层级的综合网表。常用组合逻辑、三态、加减乘除、移位、多路选择器、触发器、锁存器和映射后的常见逻辑门可交互仿真。若自定义库、黑盒或某个映射元件缺少仿真模型，应用会报告具体元件类型。综合可能消除信号或改变含未知值的行为，应根据目标使用 RTL 或门级结果。
- Windows 与 Linux 发行包携带综合和语法检查工具。Linux 仍需要桌面图形会话和 Electron 所需的系统图形库。

## 构建和验证

每次发行前，在 `CHANGELOG.md` 和 `CHANGELOG.en.md` 中用同一个 `## v版本号` 标题记录用户可见的变化。打包脚本按 `package.json` 的版本提取两种语言，将双语日志写入 Windows 和 Linux 发行包根目录的 `CHANGELOG.md`。可运行 `npm run release:notes` 单独生成 `release/Verilog-IDE-版本号-更新日志.md`，并将该文件的内容用作 GitHub Release 正文。

开发环境使用 Node.js 22 或更新版本。安装与目标系统匹配的 [OSS CAD Suite](https://github.com/YosysHQ/oss-cad-suite-build/releases)，确保包含带 `read_slang` 的 Yosys、独立的 slang 和 ABC。可将工具添加到 `PATH`，或设置 `VERILOG_IDE_TOOLCHAIN` 指向套件根目录。

布局和仿真 Worker 默认使用 Rust 编译的 WebAssembly。开发时安装 [Rust](https://rustup.rs/) 并添加下列编译目标，发行包用户无需安装 Rust。构建时将 `PLACEMENT_BACKEND` 设为 `legacy` 可恢复原来的 ELK 和大图分层流程，同时保留 Rust 布线。将 `SIMULATION_BACKEND` 设为 `ts` 可单独恢复 TypeScript 仿真。将 `ROUTING_BACKEND` 设为 `ts` 可恢复原有布局和 TypeScript 布线，此时仿真也默认使用 TypeScript，可用 `SIMULATION_BACKEND=rust` 单独启用 Rust 仿真。

```sh
rustup target add wasm32-unknown-unknown
npm ci
npm run typecheck
npm test
npm start
```

运行 `npm run bench:layout` 可测量布局布线耗时、进程峰值内存、线长、折点、交叉和图纸面积。每组默认独立运行三次，原始数据和中位数写入 `output/layout.json`。运行 `npm run bench:layout -- 3 --placement` 可在同一套 Rust 布线算法下比较新旧布局，包含 Yosys 综合的 RAM。详见[测试方法和基准结果](test/layout/README.md)。

大电路的全图视角采用简化符号，放大后按视区恢复细节。运行 `npm run bench:rendering -- 3` 可在 Electron 中测量首次显示、平移缩放、连线点击、信号刷新和渲染进程内存。加上 `--compare` 可对照第六阶段记录的元件位置、连线路径和接点。详见[电路图渲染基准与对照结果](test/rendering/README.md)。

运行 `npm run bench:rendering -- 3 --lines` 可轮换测量 SVG、Canvas 2D 和 Rust/Wasm 三种总览线路绘制方式。测试结束后运行 `node scripts/rendering-report.mjs`，可在 `output/lines-report.html` 中切换实测截图、对照各项指标。两种原型仅在基准中启用。详见[线路绘制对比](test/rendering/lines.md)。

运行 `npm run bench:rendering -- 3 --incremental` 可用仿真波形对比 SVG、Rust/Wasm 全量绘制和 Rust 索引配合 Canvas 增量绘制。运行 `node scripts/rendering-report.mjs --incremental` 可生成离线报告。详见[增量绘制与仿真回放](test/rendering/incremental.md)。

运行 `npm run bench:rendering -- 3 --retained` 对比 SVG、原增量方案和增加线路缓存及元件坐标优化后的方案。用 `node scripts/rendering-report.mjs --retained` 查看三轮逐步回放耗时。详见[总览平移和刷新优化](test/rendering/retained.md)。

运行 `npm run bench:rendering -- 3 --gpu` 对比第十阶段 Canvas、WebGL2 和 WebGPU。用 `node scripts/rendering-report.mjs --gpu` 查看队列耗时、进程内存与画面差异。硬件测试和 SwiftShader 软件模拟分别保存，详见[总览线路着色器实验](test/rendering/gpu.md)。

运行 `npm run bench:rendering -- 3 --optimized` 对照 Canvas 检查细线画质，并在同一套着色器上比较全量与局部换色。用 `node scripts/rendering-report.mjs --optimized` 查看结果。使用软件模拟时，两条命令都加 `--swiftshader`。详见[细线画质与局部换色](test/rendering/optimized.md)。

运行 `npm run bench:rendering -- 3 --compact` 测量优化后的首屏和内存，追加 `--include-svg` 可同时测试默认 SVG。运行 `npm run package:benchmark` 构建 Windows x64 离线显卡测试包。详见[首屏与内存实验、真机测试说明](test/rendering/compact.md)。

仿真器可用 Rust 批量计算常用逻辑门、多路选择器、三态缓冲器、加减器及普通和带使能触发器。加载时会根据规模及预计时钟边沿数为小电路选择 TypeScript。事件调度会跳过空闲时段。运行 `npm run bench:simulation -- 5` 可对比 TypeScript 和 Rust 求值，运行 `npm run bench:simulation -- 7 --schedule` 可对比第四阶段与当前默认配置。详见[仿真基准与验证结果](test/simulation/README.md)。

打包命令会校验 Electron 下载文件，在 `release/` 创建带工具链的压缩包。Windows 需要系统自带的 `tar.exe`。Linux 构建需要 `unzip`、`tar` 和 `curl`（若 Electron ZIP 未缓存）。在 Linux 上制作 Windows 包还需要 `zip` 和 Windows x64 工具链。也可在 Windows 上用原生 Linux 工具链 tarball 交叉打包。

```powershell
npm run package -- --platform win32 --toolchain C:/HDLTools
```

```sh
npm run package -- --platform linux --toolchain /opt/oss-cad-suite
```

```powershell
npm run package -- --platform linux --toolchain-archive runtime/oss-cad-suite-linux-x64.tgz
```

桌面集成测试执行 `npm run build` 后，可用 `node_modules/.bin/electron test/electron-smoke.cjs` 运行。它检查实际桌面窗口中的编辑器、实时检查、综合、电路图输入交互、周期步进和历史激励回改。

## 自动发行

1. 在最新的 `main` 上用 `npm version patch --no-git-tag-version` 同步版本和锁文件。需要次版本或主版本时，将 `patch` 换成 `minor` 或 `major`。补齐两份更新日志，运行 `node scripts/publish.mjs --check`、`npm run typecheck` 和 `npm test` 后提交。
2. 在要发行的提交上执行以下命令。推送正式标签会触发公开发行，普通分支推送不会。

   ```sh
   tag="v$(node -p "require('./package.json').version")"
   git tag -a "$tag" -m "Verilog IDE $tag"
   git push --atomic origin HEAD:main "refs/tags/$tag"
   ```

3. 在 [Actions → Release](https://github.com/SaraFanzee/Verilog-IDE/actions/workflows/release.yml) 查看进度。工作流校验版本和双语日志，用经过 SHA-256 校验的 HDL 工具链构建 Windows、Linux x64 包，运行测试并检查压缩包。它使用 GitHub 提供的临时令牌上传到草稿，核对两个压缩包、双语日志和校验清单的远端摘要后自动发布。

**演练与重试**　在 Release 页面选择 **Run workflow** 可只构建和校验，产物保留 7 天。上传失败时，在原运行中选择 **Re-run failed jobs**，可复用构建产物及已校验的附件。产物过期后选择 **Re-run all jobs**。工作流不会覆盖公开版本或接管手工草稿。升级 HDL 工具链时才需要修改 `scripts/ci-package.sh` 中的基准版本和两个校验值。
