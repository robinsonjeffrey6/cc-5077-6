# AES3 / IEC 60958 子帧音频监视器

本项目实现一个数字音频基带（AES3 / IEC 60958，即 S/PDIF 同轴/光纤所承载的格式）的子帧解析器，以及一个广播式图形面板：在广播信号面板内选择子帧模式、加载维护样例、监听重建音频，并同时显示真实的通道状态与重建声音异常。

格式约定、帧头/声道状态/有效位的**可执行示例**与机器核对的 PCM 数值见
[`docs/format-conventions.md`](./format-conventions.md)（`npm run examples` 可复现其全部输出）。

## 图形入口（主入口）

子帧音频的图形入口是仓库根目录的 `index.html`，通过 Vite 开发服务器启动：

```bash
npm install
npm run dev
# 打开 http://127.0.0.1:5173/
```

页面就是子帧音频面板本体（`index.html` + `src/ui/main.js` 驱动）。所有音频重建、声道状态解码、计权/监听、回环验证、维护样例真值比对都在浏览器内实时计算，不是静态截图或预录结果。命令行只作辅助（见文末）。

### 面板中的操作

1. **Subframe mode**：选择 `Consumer (S/PDIF / IEC 60958-3)` 或 `Professional (AES3 / IEC 60958-4)`。两种模式的声道状态字节布局不同，面板按真实位域分别解码。
2. **Sample word length**：16 / 18 / 20 / 24 bit。生成端按该位宽量化，解析端从声道状态恢复字长并做符号扩展；低 4 位（aux/标记）不会被当作样本位（16 bit 正确解码时被移位移出）。
3. **Blocks / Level / Sample rate**：块数量、信号幅度、采样率。
4. **Fault injection**（仅对 “Load demo signal” 生成的演示信号生效）：
   - `Parity error (ch A, frame 200)` —— 破坏一个子帧的 P 位。
   - `Invalid V bit (frames 300–319)` —— 把 V 位（有效样本标志，0=有效）置 1。
   - `Status CRC corrupt (professional, block 2)` —— 破坏专业模式某块的声道状态 CRC-8。
   - `Unknown status field (ch A, reserved code)` —— 写入一个保留状态码（consumer 类别 / professional 通道模式），CRC 保持有效。该字段解码为 `unknown` 并单独告警，但不会触发静音、也不算校验错误。
   - `Truncate trailing block` —— 截掉尾部若干帧，制造不完整块。
5. **Recovery policy**：`broadcast-safe`（默认，坏帧静音）、`strict`（坏块整拒）、`rough-pass`（只标记）、`clip-audition`（截片试听：无完整状态块时用暂定 24 bit 宽度放行音频，但字长保持“解释未定”）。
6. **Byte order in capture**：自动检测 / 小端子帧 / 大端子帧。
7. **Maintenance samples**（维护样例加载器，见下节）：从 `samples/manifest.json` 拉取清单，选择 `width-switch-full`、`width-switch-clip`、`marker-hisame`、`marker-published-bad`、`mute-pattern` 或 7 个速率/位宽矩阵夹具后点 **Load sample**。勾选 “recommended policy” 时，截片会自动切到 `clip-audition`。
8. **Load demo signal** → 生成一段双声道测试基带并解析（与维护样例共用同一解析/渲染/验证管线）。
9. **▶ Listen / ■ Stop**：通过 Web Audio 播放重建后的左右声道（A→左，B→右，循环）；播放时顶栏状态为 `live`，停止后回到 `idle`，加载源后显示 `loaded` / `sample loaded`。
10. **⤓ WAV**：导出重建音频为 16-bit 立体声 WAV。

### 面板显示内容

- **Channel status**：A/B 每声道的真实解码字段（格式、类别、采样率、字长、专业模式的 origin/destination、CRC 状态等）。未知/保留字段单独标记为 `unknown`；无可靠状态块时卡片显示 “no reliable status (provisional / undetermined)”。
- **Maintenance sample checks**（新增）：
  - 顶部 `sample-bar` 以芯片显示每个声道的**字长来源状态**：`established <n>-bit`、`carry-forward`、以及 `16→24 released @frame 384 · block 2 reliable boundary` 迁移芯片和 `字长 解释未定 · provisional 24-bit 试听` 警告芯片。
  - `sample-check-fields` 给出侧车真值核对：PCM 比对数/失配数与首个 PCM 失配、V 标志比对与 **first erroneous subframe（如 marker-published-bad 的 `frame 137 A V=1 != truth 0`）**、C 状态位失配与 **first misinterpreted status bit（如 `A block 0 C-bit 25 (byte 3 bit 1)`）**；截片则显示 `undetermined`、暂定宽度与带外真实字长。
  - `anomaly-list` 把异常按两类标注：蓝色 `CH STATUS`（通道状态：字长迁移/解释未定、CRC、块外、未知字段、真值状态位/V 不符）与粉色 `AUDIO`（重建声音：奇偶错、V 无效帧、非零填充、PCM 真值不符），并按 warn/bad 着色。底部 `#alerts` 滚动区同步给出紧凑文本（含同样的定位证据）。
- **Reconstruction & metering**：两条波形，以及用过零插值**实测**的频率（演示信号与多数维护音调样例为 A=440 Hz、B=660 Hz；据此验证声道身份 A≠B 且 A 为低音；DC/模式样例显示 `pattern / DC`）。播放时波形切到实时分析器数据。
- **Integrity & recovery cost**：帧数、P 位错误、V=1 无效帧、可靠块数、状态 CRC 错误、跳过字节；并排比较**逐帧屏蔽**与**整块拒绝**两种恢复策略的非静音帧数/静音帧数/能量。
- **Round-trip verification**：把解析结果重新编码成子帧基带，与所加载的原始字节逐字节比对；报告是否 byte-identical，若不同则给出首个差异帧及各字段（P/V/U/C/aux/audio…）的差异计数。维护样例要求干净样例与发布字节重建一致，而植入缺陷的 canary 由真值核对独立捕获——重建一致不等于样例无缺陷。
- **Raw subframes**：按帧索引查看每个声道的 `preamble / aux / slot24 / V / U / C / P`，以及解析出的样本、字长与解释状态（`established`/`undetermined`）、是否被静音及原因。原始数据始终可查，且原样不会被直接送往音频输出。

## 维护样例与校验工具

维护样例是本任务新增的、可变异的固定夹具，全部由 `tools/sample-kit.mjs` 确定性生成，
发布文件在 `samples/`（`*.bin` + `truth/*.json` + `manifest.json`，清单含 sha256）。

| 命令 | 作用 |
|---|---|
| `npm run examples` | 运行四个可执行格式示例并执行 28 项内部断言；交叉检查文档 PCM 字面量 |
| `npm run samples:build` | 重新生成 13 个样例、侧车真值与 manifest（sha256） |
| `npm run samples:check` | 读取**已发布**样例与真值，跑全部校验，写 `reports/maintenance-evidence.json`；任一检查失败则退出码 1 |
| `npm run samples:mutate` | 导出状态位变异夹具到 `reports/mutations/` 与 `reports/mutation-artifacts.json` |
| `npm run maintain` | build → verify → mutate 一条龙 |

样例覆盖（详见 `docs/format-conventions.md` 第 6–7 节）：

- `canonical-format`：文档 PCM 表的手写模式，16 个数值与解码逐一核对。
- `width-switch-full`：同一声道 A 在组内**可靠块边界** frame 384（block 2 的 Z 边界）由 16 bit 切换到 24 bit，含完整 24 字节状态块；校验要求迁移恰在 384 释放且无提前释放。
- `width-switch-clip`：从完整版截取原帧 32–191 的 160 帧块中段，无 Z、无完整状态块；`clip-audition` 下 160/160 帧可听，但字长恒为 `provisional` / `解释未定`。
- `marker-hisame`：高 16 位恒为 `0x4000`（+16384 直流）、低 aux nibble 带逐帧标记的重导出录音；正确 16 bit 解码与真值完全一致，错误按 24 bit 解释时在 frame 0/A 首次分叉。
- `marker-published-bad`：发布副本中植入一个 V 位谎言（frame 137/A，奇偶重盖），校验对照干净源真值必须精确定位，canary 被检出（不允许伪报全好）。
- `mute-pattern`：真零样本静音帧 100–127；V=1 无效帧 200–203 共 4 帧且全部被策略静音。
- 7 个速率/位宽矩阵（consumer 32k/16、44.1k/20、48k/18、96k/24、192k/24；professional 44.1k/20、48k/16）：每个注入 5 个 C 位位置（0/7/25/40/120）× 奇偶重盖/原始翻转共 10 个变异，**70/70** 被定位到注入的 `cBitIndex`（映射 `byteIndex = cBitIndex>>3, bitIndex = cBitIndex&7`，LSB 在前）；专业夹具的 CRC 会随状态位翻转而失效，但位定位仍精确。

校验代码分层：

- `src/core/maintenance.js`：浏览器面板与 Node 工具共用的纯 ESM 定位/比对原语（状态位差异、帧真值比对、错误字宽探针、V/C 位翻转、分类异常报告）。
- `tools/verify-kit.mjs`：编排校验、变异矩阵、证据报告；`tools/maintain.mjs`：CLI 入口，退出码即诚实结论。
- `tests/maintenance.test.js`（13 项）与 `tests/docs-examples.test.js`（4 项）：node:test 回归，含清单 sha256、报告全绿计数、变异定位、截片未定、canary 137/A、静音区间，以及负向对照（篡改侧车真值使 canary 定位失败时，校验报告必须转红、证据文件写 `ok:false`、CLI 退出码 1——工具不允许伪报）。
- 执行证据：`reports/maintenance-evidence.json`（每样例校验和、重建差异、PCM/V/C 比对、特殊断言、70 个变异用例明细）。重建差异与有效标志都对应到具体帧/位。

## 处理要点

- **显式子帧表示**：每个子帧是 32 位字（`src/core/format.js`），独立拆出 preamble（4 bit）、24-bit 音频槽（bit 4–27，其中 bit 4–7 为 aux nibble）、V(28)/U(29)/C(30)/P(31)。**绝不把整条子帧直接转成 PCM**。
- **两遍解析 + 字长来源状态机**：第一遍按 Z 前导码切块、累积每声道 C 位并检测 P 校验；第二遍构建逐块字长计划（`established` / `carried` / `provisional`）。新字长只在完整可靠块的 Z 边界放行；不可靠块沿用上一可靠块；无完整状态的截片只能暂定宽度试听并标记“解释未定”。
- **块状态不可污染下一块**：P 位/CRC 失败的块不会被采纳，其帧使用上一可靠块的声道状态（carry-forward）；因此坏块的错误状态不会跨入下一块。
- **三类问题分别处理**：校验错误（P/CRC）、无效样本（V=1）、未知状态字段互不混淆——未知字段只告警、不静音；是否静音由策略决定。
- **可重编码验证**：`src/core/reencode.js` 在支持字段内重建并比对；干净流应逐字节一致，故障流应只在被注入字段上不同。维护样例的发布字节全部通过该往返核对。

## 命令行（仅作辅助）

CLI 是图形面板的辅助工具，不替代面板；维护样例的批量校验请用上面的 `npm run samples:*`。

```bash
npm run cli -- demo          # 生成测试基带、解析、写出 demo.wav
npm run cli -- inspect cap.bin --order lsb
node src/cli/aes3.js inspect samples/width-switch-clip.bin --policy clip-audition
node src/cli/aes3.js inspect samples/marker-published-bad.bin --truth samples/truth/marker-hisame.json
```

`demo` 可加 `--mode consumer|professional`、`--bits 16|18|20|24`、`--rate`、`--blocks`、`--policy`、`--faults`、`--out`。
`inspect` 现在打印字长计划（迁移边界 / 解释未定 / 建立与 carry-forward）、可选 `--truth <truth.json>` 的 PCM/V 对照与首个错误，以及分类异常列表。CLI 复用与面板相同的 `src/core` 解析/重建与 `src/core/maintenance.js` 定位代码。

## 测试与执行证据

```bash
npm test        # node:test 全套 43 项（core 26 + maintenance 13 + docs-examples 4）
npm run test:ui # Playwright 面板端到端 17 项（原 12 项 + 维护样例 5 项，含真实 Listen）
npm run examples
npm run samples:check
node scripts/audio-check.mjs   # 需先 npm run dev；浏览器内播放/停止冒烟（本容器需 LD_LIBRARY_PATH）
```

核心测试覆盖：位打包、P 校验、符号扩展与位宽、逐帧屏蔽 vs 整块拒绝的恢复代价、P 位坏帧不污染下一块、截断块、前导码重同步、未知状态字段、U/aux 不串入音频、重编码逐字节一致、WAV 格式与双声道区分。
维护测试覆盖：文档数值与发布样例解码一致、清单 sha256、完整校验报告计数、C 位翻转（含奇偶重盖/原始翻转/专业 CRC 失效）精确定位、384 边界迁移、截片试听但未定、marker 误宽探针、canary frame 137/A、静音与 V 区间。

UI 测试覆盖原面板全部交互（演示加载、专业 CRC、位宽、故障计数、恢复代价、raw dump、Web Audio 播放启停、字节序、回环、未知字段、截断）以及新样例流程（完整版迁移+真值+播放、截片未定+非静音+播放、canary 137 定位、专业矩阵真值、策略切换不重取）。
