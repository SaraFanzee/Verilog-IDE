Verilog IDE 电路图硬件基准 · Windows x64

1. 将压缩包完整解压到本地目录，双击 Verilog-IDE-Benchmark.exe。
2. 保持窗口在前台，暂时不要操作鼠标或键盘。运行期间会自动切换电路窗口，可能需要数分钟。
3. 完成后选择查看报告或打开目录。结果写在下载目录下独立的 Verilog-IDE-Benchmark-… 文件夹。
4. 如需分析，分享 output 下的 compact-gpu.json 即可。它包含 CPU、图形适配器、版本、时间和内存数据，无需分享日志。程序不会上传结果。

默认运行 5 组固定电路、4 种渲染方式各 1 轮，含 10 万元件。需要支持 WebGL2 和 WebGPU 的显卡、驱动和充足内存。
仅复测 RAM 时，双击 RAM-only.cmd 或使用参数 --ram。此时只运行 37,012 元件组的 4 种渲染方式。
可选命令行参数 --quick 仅运行 1,000 元件组，--repeat 轮换运行 3 轮。
不需要安装 Node.js、Rust 或 Yosys。程序未进行 Windows 代码签名。
若测试失败，请查看同一目录的 benchmark.log。布局不一致时，请保留包含 Expected 和 Error 的行。未完成的结果不能当作完整的硬件对照。
