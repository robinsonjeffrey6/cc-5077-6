# AES3 / IEC 60958 子帧音频监视器

本项目实现一个数字音频基带（AES3 / IEC 60958，即 S/PDIF 同轴/光纤所承载的格式）的子帧解析器，以及一个广播式图形面板：选择子帧模式、监听重建音频，并同时显示真实的声道状态与异常。

## 图形入口（主界面）

子帧音频的**图形入口**是仓库根目录的 `index.html`，通过 Vite 开发服务器启动：

```bash
npm install
npm run dev
# 打开 http://127.0.0.1:5173/
```

页面就是子帧音频面板本体（`src/ui/main.js` 驱动）。所有音频重建、声道状态解码、计权/监听、回环验证都在浏览器内实时计算，不是静态截图或预录结果。

### 面板中的操作

1. **Subframe mode**：选择 `Consumer (S/PDIF / IEC 60958-3)` 或 `Professional (AES3 / IEC 60958-4)`。两种模式的声道状态字节布局不同，面板按真实位域分别解码。
2. **Sample word length**：16 / 18 / 20 / 24 bit。生成端按该位宽量化，解析端从声道状态恢复字长并做符号扩展；低 4 位（aux/填充）不会被当作音频播放。
3. **Blocks / Level / Sample rate**：块数量、信号幅度、采样率。
4. **Fault injection**：
   - `Parity error (ch A, frame 200)` —— 破坏一个子帧的 P 位。
   - `Invalid V bit (frames 300–319)` —— 把 V 位（有效样本标志）置 1。
   - `Status CRC corrupt (professional, block 2)` —— 破坏专业模式某块的声道状态 CRC-8。
   - `Unknown status field (ch A, reserved code)` —— 写入一个保留状态码（consumer 类别 / professional 通道模式），CRC 保持有效。该字段解码为 `unknown` 并单独告警，但不会触发静音、也不算校验错误。
   - `Truncate trailing block` —— 截掉尾部若干帧，制造不完整块。
5. **Recovery policy**：声明式播放策略（见下）。
6. **Byte order in capture**：自动检测 / 小端子帧 / 大端子帧。
7. **Load demo signal** → 生成一段双声道测试基带并解析。
8. **▶ Listen / ■ Stop**：通过 Web Audio 播放重建后的左右声道（A→左，B→右）。
9. **⤓ WAV**：导出重建音频为 16-bit 立体声 WAV。

### 面板显示内容

- **Channel status**：A/B 每声道的真实解码字段（格式、类别、采样率、字长、专业模式的 origin/destination、CRC 状态等）。未知/保留字段单独标记为 `unknown`。
- **Reconstruction & metering**：两条波形，以及用过零插值**实测**的频率（演示信号为 A=440 Hz、B=660 Hz；据此验证声道身份 A≠B 且 A 为低音）。播放时波形切到实时分析器数据。
- **Integrity & recovery cost**：帧数、P 位错误、V=1 无效帧、可靠块数、状态 CRC 错误、跳过字节；并排比较**逐帧屏蔽**与**整块拒绝**两种恢复策略的非静音帧数/静音帧数/能量。
- **Round-trip verification**：把解析结果重新编码成子帧基带，与原文件逐字节比对；报告是否 byte-identical，若不同则给出首个差异帧及各字段（P/V/U/C/aux/audio…）的差异计数。
- **Raw subframes**：按帧索引查看每个声道的 `preamble / aux / slot24 / V / U / C / P`，以及解析出的样本、字长、是否被静音及原因。原始数据始终可查，且原样不会被直接送往音频输出。
- **底部 alerts**：把校验错误、V 位无效、状态 CRC、非零填充、块外帧、**未知状态字段**分别列出，不合并为一条模糊提示。

## 处理要点

- **显式子帧表示**：每个子帧是 32 位字（`src/core/format.js`），独立拆出 preamble（4 bit）、24-bit 音频槽（bit 4–27）、V(28)/U(29)/C(30)/P(31)。**绝不把整条子帧直接转成 PCM**。
- **两遍解析**：第一遍按 Z 前导码切块、累积每声道 C 位并检测 P 校验；第二遍才依据（可用的）块状态确定字长并应用策略。
- **块状态不可污染下一块**：P 位/CRC 失败的块不会被采纳，其帧使用上一可靠块的声道状态（carry-forward）；因此坏块的错误状态不会跨入下一块。
- **三类问题分别处理**：校验错误（P/CRC）、无效样本（V=1）、未知状态字段互不混淆——未知字段只告警、不静音；是否静音由策略决定。
- **恢复策略**（`src/core/parser.js` 的 `POLICIES`）：
  - `broadcast-safe`：逐帧屏蔽个别坏帧（保留最多音频）。
  - `strict`：任一块不可靠则拒绝整块（绝不放过已知坏块）。
  - `rough-pass`：仅标记、尽量还原（用于诊断）。
- **可重编码验证**：`src/core/reencode.js` 在支持字段内重建并比对；干净流应逐字节一致，故障流应只在被注入字段上不同。

## 命令行（仅作辅助）

CLI 是图形面板的辅助工具，不替代面板：

```bash
npm run cli -- demo          # 生成测试基带、解析、写出 demo.wav
npm run cli -- inspect cap.bin --order lsb
```

`demo` 可加 `--mode consumer|professional`、`--bits 16|18|20|24`、`--rate`、`--blocks`、`--policy`、`--faults`、`--out`。它复用与面板相同的 `src/core` 解析/重建代码，但听感与状态浏览请以图形入口为准。

## 测试

```bash
npm test        # 25 项核心解析/重编码/WAV 单测（node:test）
npm run test:ui # Playwright 面板端到端（需本机 Chromium）
```

核心测试覆盖：位打包、P 校验、符号扩展与位宽、逐帧屏蔽 vs 整块拒绝的恢复代价、P 位坏帧不污染下一块、截断块、前导码重同步、未知状态字段、U/aux 不串入音频、重编码逐字节一致、WAV 格式与双声道区分。
