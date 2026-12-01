# 数字音频子帧格式约定与可执行示例

本文件整理本仓库的 AES3 / IEC 60958 数字音频子帧监视器**实际采用**的格式约定，
并给出三类可执行示例：帧头/前导码、声道状态（C 位）、有效位（V）解释。
文中所有 PCM 数值都不是手抄的：`npm run examples` 用 `src/core` 的同一套代码
重新计算并打印；`npm run samples:check` 与 `tests/docs-examples.test.js` 会把
本文表格里的每个有符号 PCM 字面量与 `samples/canonical-format.bin` 的真实解码
结果逐一比对。文档与实现不一致时，校验会失败（退出码非 0），不会静默放行。

运行：

```bash
npm run examples        # 打印四个示例的真实输出并执行内部断言
npm run samples:build   # 由 tools/sample-kit.mjs 重新生成 samples/ 全部样例与真值
npm run samples:check   # 读发布样例 + 侧车真值，跑全部维护校验，写报告
```

## 1. 存储与线格式约定

- 一个子帧（subframe）为 **32 bit**，在文件中按 **小端 4 字节**存储；
  解析器同时自动探测 LSB/MSB 两种字节序与帧相位（`detectOrder`），
  本仓库维护样例一律为 LSB。
- 一帧（frame）= 两个子帧：**声道 A**（左）在前 4 字节，**声道 B**（右）
  在后 4 字节，共 8 字节。
- 一个块（block）= **192 帧**；每个声道每块累积 192 个 C 位 = **24 字节
  声道状态**。块首帧的 A 子帧使用 Z 前导码。

32 位子帧字的位布局（与 `src/core/format.js` 一致）：

| 位 | 字段 | 约定 |
|---|---|---|
| 0–3 | 前导码 nibble | X=`0x2`：A 声道块中；Y=`0x4`：B 声道；Z=`0x8`：A 声道且为块首帧 |
| 4–7 | 辅助位 / aux nibble | 当字长 < 24 时承载低 4 个标记位（slot 位 0–3） |
| 4–27 | 24 位音频槽 `slot24` | 左对齐；短字长样本左靠齐，低位为填充/辅助 |
| 28 | V 有效性 | **0 = 音频有效**；1 = 无效（按策略静音/标记） |
| 29 | U 用户数据 | 本维护样例恒为 0 |
| 30 | C 声道状态 | 每帧每声道 1 位，按帧序组装成 24 状态字节 |
| 31 | P 奇偶 | 对位 4–30 做偶校验 |

字长解码：`decodeSample(slot24, wordBits) = signExtend(slot24 >>> (24-wordBits), wordBits)`。
即 16 位样本占据 `slot24` 的位 8–23（`encodeSample(1234,16)=0x04d200`），
低 8 位中 bit 0–3 是 aux nibble、bit 4–7 是必须为零的填充位。

## 2. 示例 1：帧头 / 前导码（可执行）

`node tools/format-examples.mjs` 的 Example 1 现场构造一个 Z 子帧
（样本 1234，16 位，C=1），输出为：

```
== Example 1 · frame header / preamble (32-bit subframe, LSB-first storage) ==
  sample 1234 as 16-bit left-justified slot24 = 0x04d200
  buildSubframe(Z, slot24, V=0, U=0, C=1)      = 0x404d2008
  preamble bits 0..3 = 0x8 -> Z  (Z marks channel A / block start)
  audio slot bits 4..27 = 0x04d200  -> decodeSample(...,16) = 1234
  V(28)=0  U(29)=0  C(30)=1  P(31)=0  parityOk=true
  preamble convention: X=0x2 (A mid-block), Y=0x4 (B), Z=0x8 (A at block frame 0)
```

手工核对：`0x404d2008` 小端落盘字节为 `08 20 4d 40`；低 nibble `8` = Z；
`(word >>> 4) & 0xffffff = 0x04d200`；位 30 的 C=1 使字中出现 `0x40000000`；
P 位（bit31）按位 4–30 偶校验计算，本例为 0 且 `parityOk=true`。

## 3. 示例 2：声道状态与 C 位到状态字节的映射（可执行）

每个块每声道 192 个 C 位按**累积顺序**映射到 24 个状态字节，LSB 在前：

```
C 位序号 k  ->  状态字节 byteIndex = k >> 3，字节内位 bitIndex = k & 7
```

Example 2 用 `encodeConsumerStatus({fs:48000, wordBits:16, category:0x02, channel:1})`
生成消费者状态块，并翻转 48 kHz 采样率码所在的那一位，验证定位器：

```
== Example 2 · channel status (consumer, 24 bytes = 192 C bits/channel/block) ==
  encodeConsumerStatus(fs=48000, wordBits=16, category=0x02 PCM, channel=1)
  status bytes[0..23] = 00 02 10 02 02 00 00 00 00 00 00 00 00 00 00 00 00 00 00 00 00 00 00 00
  decoded: mode=consumer rate=48 kHz wordLength=16 bit (20-bit / 16-bit)
  category=PCM coder / digital-to-digital converter  channel=1
  transport mapping: C bit of frame k -> status byte (k>>3) bit (k&7), LSB first
  48 kHz code 0x02 is byte3 bit1 -> carried by frame 25's C bit
  flip byte3 bit1 (simulate C-bit 25 corruption): first mismatch =
    cBitIndex=25 byte=3 bit=1 expected=1 actual=0
  re-decoded rate after the flip = 44.1 kHz (the localizer names the exact status bit)
```

要点：

- 消费者（IEC 60958-3）采样率码在 **byte3 低 4 位**（byte3 bit7 为扩展位）：
  `0x02 = 48 kHz`、`0x00 = 44.1 kHz`、`0x03 = 32 kHz`、`0x0e = 192 kHz`、
  `0x0a = 96 kHz`。`0x02` 即 byte3 的 bit1，由块内第 **25** 帧的 C 位运送
  （`25 = 3*8 + 1`）。
- 消费者字长码在 byte4：bit0 选择最大槽宽（0=20 bit，1=24 bit），
  bit1–3 为“缺失位数”字段（如 16 bit 对应 `{maxBits:20, field:1}`，
  18 bit 对应 `{maxBits:20, field:2}`，20 bit 对应 `{maxBits:24, field:1}`，
  24 bit 对应 `{maxBits:24, field:5}`）。
- 专业（AES3 / IEC 60958-4）采样率码在 **byte0 bit6–7**
  （`0x1=44.1k`、`0x2=48k`、`0x3=32k`，注意与消费者码不同）；
  字长在 byte2 bit0–2（SBITS）与 bit3–5（removed 字段）；
  **byte23 是 byte0–22 的 CRC-8（多项式 0x1d）**，消费者块无 CRC。
- 块可靠性 = 该块全部子帧奇偶无错 **且**（专业模式）CRC 通过。
  不可靠块的声明字长**不被采纳**，沿用上一个可靠块的字长（carry-forward）。

维护校验中的 `firstStatusBitMismatch(expected, actual)` 按上述映射逐位比较，
返回首个不一致的 `{cBitIndex, byteIndex, bitIndex, expected, actual}`；
变异矩阵把状态位翻转注入到 cBit 0/7/25/40/120，并分别做“重盖奇偶”与
“原始翻转”，70/70 全部被精确定位（见 `reports/maintenance-evidence.json`）。

## 4. 示例 3：有效位 V 与解释未定（可执行）

V 是子帧 bit28，**0 表示有效**。Example 3 构造两帧、同一 24 位样本 1234，
第 0 帧 A 声道 V=1（奇偶仍正确），用 `clip-audition` 策略解析：

```
== Example 3 · validity bit V (subframe bit 28; 0 = valid audio) ==
  two A subframes carry the same 24-bit slot for sample 1234; frame 0 has V=1
  frame 0: V=1 parityOk=true -> issues=[validity,status-pending] muted=true sample=0
  frame 1: V=0 parityOk=true -> issues=[status-pending] muted=false sample=1234
  broadcast-safe policy mutes the V=1 subframe; rough-pass keeps it but still flags validity
  note: this 2-frame excerpt has no complete status block, so its width is provisional (解释未定)
```

内置策略（`src/core/parser.js` 的 `POLICIES`）：

| 策略 | V=1 | 奇偶错 | 无状态块 | 用途 |
|---|---|---|---|---|
| `broadcast-safe`（默认） | 静音 | 静音 | 静音 | 广播监视安全口径 |
| `strict` | 静音 | 静音 | 静音，坏块整拒 | 严格验收 |
| `rough-pass` | 放行但标记 | 放行但标记 | 放行 | 快速排查 |
| `clip-audition` | 静音 | 静音 | **放行（用暂定宽度试听）** | 截片试听，但字长保持“解释未定” |

### 字长来源状态机（关键维护语义）

解析器为每个声道维护逐块的字长来源状态：

- `established`：该块是**完整且可靠**的状态块，字长来自其 C 状态；
- `carried`：块不完整/不可靠，沿用上一个可靠块确认的字长；
- `provisional`：捕获中没有任何完整状态块（例如块中段截片），
  只能用策略的 `provisionalWordBits`（默认 24）解码试听，
  顶层 `wordLengthState` 为 `provisional`，每帧
  `channels[ch].interpretation = 'undetermined'`，
  报告中出现 `word length 解释未定 (undetermined ...)` 异常。

**新字长只在可靠的完整块边界放行**：同一声道在一组子帧中途变更有效位宽时，
合法的变更点只能是 192 帧块的 Z 边界。维护样例据此设计了一对互补样本：

- `samples/width-switch-full.bin`（4 块，消费者 48 kHz）：A 声道字长时间线
  `[16, 16, 24, 24]`，B 恒为 24。A 在**第 384 帧（block 2 的 Z 边界）**
  从 16 bit 切换到 24 bit；校验要求恰在 frame 384 释放一次
  `16→24` 迁移，且不存在更早的释放。CLI 实测：

  ```
  A: 16->24 released at reliable block boundary frame 384 (block 2) [reliable-complete-block-boundary]
  B: established 24-bit@block0, 24-bit@block1, 24-bit@block2, 24-bit@block3
  ```

- `samples/width-switch-clip.bin`：从上面完整样本截取原帧 32..191
  （block 0 中段的 160 帧，`tools/sample-kit.mjs` 的 `CLIP_RANGE=[32,192)`）。
  截片中没有 Z、凑不齐 192 个 C 位、没有完整状态块。用
  `--policy clip-audition` 解析时：160 帧全部可听（归一化波形非静音 160/160），
  但 A/B 字长均为 `provisional` + `解释未定`，校验断言
  `allProvisionalWidths && noWordLengthTransition && undetermined`。
  截片可以试听，**不得**把暂定 24 bit 解释成已确认字长。

## 5. 示例 4：文档 PCM 数值与实际解码对照（机器核对）

`samples/canonical-format.bin`：消费者、48 kHz、16 bit、2 块、384 帧；
前 8 帧使用下面的手写模式（A 列模式 `[0,1,-1,2,-2,32767,-32768,1234]`，
B 列 `[256,-256,7,-7,32766,-32767,42,-42]`，后续帧循环）。
Example 4 的真实输出即下表的“解码”列，且 16 个数值全部与文档字面量一致：

| frame | A 文档 | A 解码 | B 文档 | B 解码 | 宽度 |
|---:|---:|---:|---:|---:|:--|
| 0 | 0 | 0 | 256 | 256 | 16-bit |
| 1 | 1 | 1 | -256 | -256 | 16-bit |
| 2 | -1 | -1 | 7 | 7 | 16-bit |
| 3 | 2 | 2 | -7 | -7 | 16-bit |
| 4 | -2 | -2 | 32766 | 32766 | 16-bit |
| 5 | 32767 | 32767 | -32767 | -32767 | 16-bit |
| 6 | -32768 | -32768 | 42 | 42 | 16-bit |
| 7 | 1234 | 1234 | -42 | -42 | 16-bit |

```
== Example 4 · documented PCM values vs actual decode of samples/canonical-format.bin ==
  consumer 48000 Hz 16-bit, 384 frames
  frame | A documented -> decoded | B documented -> decoded | width
      0 |      0 ->      0 |    256 ->    256 | 16-bit
      1 |      1 ->      1 |   -256 ->   -256 | 16-bit
      2 |     -1 ->     -1 |      7 ->      7 | 16-bit
      3 |      2 ->      2 |     -7 ->     -7 | 16-bit
      4 |     -2 ->     -2 |  32766 ->  32766 | 16-bit
      5 |  32767 ->  32767 | -32767 -> -32767 | 16-bit
      6 | -32768 -> -32768 |     42 ->     42 | 16-bit
      7 |   1234 ->   1234 |    -42 ->    -42 | 16-bit
  all rows match exactly (integer samples before 16-bit WAV quantization)
```

注意这些是**整数 PCM**（16 bit 量化尺度），不是 WAV 里的 16-bit 字节；
面板与 WAV 导出使用 `sample / 2^(wordBits-1)` 归一化或再量化。

## 6. 高位相同、低位带标记的重导出录音与首个错误子帧

`samples/marker-hisame.bin`（3 块，消费者 48 kHz，16 bit）是“重新导出”的
标记录音：两个声道每帧的样本高 16 位恒为 `0x4000`（有符号 +16384 的直流），
低 4 个 aux 位承载逐帧标记 `markerNibble(i,ch) = (i*7 + (ch==='B'?5:3)) & 0x0f`。
按正确的 16 bit 宽度解码时，低标记位于 `slot24` 位 0–3，被 `>>>8` 整体移出，
PCM 恒为真值 16384；若错误地按 24 bit 解释，标记 nibble 会被拖进样本，
`probeWrongWidth(parsed, truth, 24)` 在**第 0 帧 A** 就首次分叉
（实际 `0x400000|3 = 4194307` vs 真值 16384，`lowMarkerNibble=3`）。
这让“字长误解释”在数值上可观测、可定位。

发布样本 `samples/marker-published-bad.bin` 是该标记录音的“发布副本”，
其中被植入**一个 V 位谎言**：frame **137**、声道 **A** 的 V 从 0 翻为 1，
并重新计算 P 奇偶（因此奇偶检查全部通过，只有对照带外真值才能发现）。
校验把它与干净源真值 `samples/truth/marker-hisame.json` 比较，
`compareFrameTruth` 必须定位到：

```
first error: {"kind":"V","frame":137,"channel":"A","expected":0,"actual":1}
```

证据报告中 `canary.detected=true`；若定位不到或定位到别处，`npm run samples:check`
以退出码 1 失败——维护工具不允许把带缺陷的发布样本伪报为全部正常。

## 7. 样例清单、真值与生成命令

`npm run samples:build` 由 `tools/sample-kit.mjs` 确定性生成
`samples/*.bin`、`samples/truth/*.json` 与 `samples/manifest.json`
（含每个文件的字节数与 sha256）。清单共 13 个样例：

| id | 类型 | 用途 / 关键断言 |
|---|---|---|
| `canonical-format` | 文档样例 | 第 5 节 PCM 表逐值核对 |
| `width-switch-full` | 宽度切换完整版 | A 16→24 在 frame 384 可靠块边界释放，完整状态块 |
| `width-switch-clip` | 块中段截片 | 160 帧、无 Z/无完整状态块；可试听但解释未定 |
| `marker-hisame` | 高位相同标记录音 | PCM/状态全真；24 bit 误宽探针首错 frame 0 |
| `marker-published-bad` | 带缺陷发布副本（canary） | 植入 V 谎言 @frame 137/A（重盖奇偶），必须精确定位 |
| `mute-pattern` | 静音/无效子帧 | 真零样本帧 100–127；V=1 帧 200–203 共 4 帧且全部被策略静音 |
| `consumer-32k-16` | 可变矩阵 | 消费者 32 kHz / 16 bit |
| `consumer-44100-20` | 可变矩阵 | 消费者 44.1 kHz / 20 bit |
| `consumer-48000-18` | 可变矩阵 | 消费者 48 kHz / 18 bit |
| `consumer-96000-24` | 可变矩阵 | 消费者 96 kHz / 24 bit |
| `consumer-192000-24` | 可变矩阵 | 消费者 192 kHz / 24 bit |
| `professional-44100-20` | 可变矩阵 | 专业 44.1 kHz / 20 bit（含 CRC） |
| `professional-48000-16` | 可变矩阵 | 专业 48 kHz / 16 bit（含 CRC） |

维护命令：

```bash
npm run examples       # 可执行格式示例 + 文档字面量交叉检查
npm run samples:build  # 重新生成 samples/ 与 manifest（确定性）
npm run samples:check  # 校验已发布样例，写 reports/maintenance-evidence.json
npm run samples:mutate # 导出 reports/mutations/ 变异夹具与 mutation-artifacts.json
npm run maintain       # build -> verify -> mutate 一条龙
```

校验代码位置：

- `src/core/maintenance.js`：纯 ESM 定位/比对原语
  （`statusBitDifferences`、`firstStatusBitMismatch`、`compareFrameTruth`、
  `compareStatusTruth`、`probeWrongWidth`、`flipStatusBit`、
  `flipValidityBit`、`interpretationReport`），浏览器面板与 Node 工具共用；
- `tools/verify-kit.mjs`：编排校验、变异矩阵、证据报告；
- `tools/maintain.mjs`：CLI 入口（退出码即诚实结论）；
- `tests/maintenance.test.js`、`tests/docs-examples.test.js`：node:test 回归。

执行证据：`reports/maintenance-evidence.json` 记录每个样例的 sha256 核对、
重编码字节级差异、PCM/V/C 真值比对、截片未定状态、canary 定位、
静音区间、迁移边界与 70 个变异用例的逐位定位结果。
`reports/mutation-artifacts.json` 与 `reports/mutations/*.bin` 是可人工复查的
变异夹具。重建差异与有效标志在报告中都对应到具体帧/位，不输出无证据的“通过”。

## 8. 面板与 CLI 入口

- 图形入口（主要）：`npm run dev` 打开广播信号面板，在“维护样例”下拉中选择
  上述任一样例并加载；可切换 `clip-audition` 等策略、点击试听、查看
  通道状态字段与 `[channel-status]` / `[reconstructed-audio]` 分类异常
  （含“解释未定”、迁移边界、首个错误子帧 frame 137/A、首个误解释状态位）。
  面板同时显示运行状态与真值核对结果。
- 命令行（辅助）：
  `node src/cli/aes3.js inspect samples/width-switch-clip.bin --policy clip-audition`
  、`node src/cli/aes3.js inspect samples/marker-published-bad.bin --truth samples/truth/marker-hisame.json`。
