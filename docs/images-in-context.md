# 上下文里的图片

图片是这个项目里唯一"体积大、且永不过期"的上下文内容。这份文档记录它怎么被管住——先是出了什么事，然后是现在代码里实际有什么。

## 1. 出过什么事

2026-11-19 的会话 `01a1f471`（69 MB session 文件）里量到的数字：

| 项 | 值 |
|---|---|
| 图片总数 | 84 张 |
| 时间跨度 | 11-13 14:48 → 11-19 04:00（6 天） |
| 单条消息最多图 | 1 张 |
| 原始字节 | 49.2 MB（中位数 627 KB，最大 1.18 MB） |
| base64 请求体 | ≈ 65 MB |
| 上下文规模 | 48.6 万 token |

报错序列：`NGHTTP2_INTERNAL_ERROR` → `550` → `413 length limit exceeded`，然后 pi 盲重试三次，静默停摆 5 小时。

注意没有"一轮读了 70 张"这种事，全部是**一次一张**累积起来的：

```
第 1 轮：  1 张   →  ~0.8 MB
第 20 轮： 20 张  →  ~16 MB
第 77 轮： 77 张  →  ~65 MB    ← 413
```

压缩（compaction）本可以清掉老图——那次会话压缩后从 77 张 / 65 MB 掉到 7 张 / 0.4 MB。问题是它**触发得太晚**：阈值按 `contextWindow × 0.8` 算，而当时 `deepseek-flash` 的 `contextWindow` 被写成 `1,000,000`，也就是要等到 80 万 token。图片先撞上网关上限，压缩根本没机会跑。

## 2. 图片进入上下文的路径

| # | 路径 | 入口 | 处理 |
|---|---|---|---|
| A | 用户上传 | `POST /api/uploads` → `/api/sessions/:id/prompt` | 落盘 + 引用 |
| B | 网关转发 | Feishu / Telegram → 同上 | 落盘 + 引用 |
| C | agent 自己 `read` 图片 | `read` 工具 → `tool_result` | 压到 1100 px / 110 KB |
| D | agent 调 `view_image` | `view_image` 工具 | 按需裁剪，不二次压缩 |

A/B 走同一条路，所以飞书和网页的图片共用一套策略。

## 3. 四层机制

| 层 | 位置 | 管什么 | 触发方式 |
|---|---|---|---|
| 单张压缩 | `images.js` → `tool_result` | 一张图 ≤ 1100 px / 110 KB | agent `read` 图片时 |
| 请求预算 | `images.js` → `context` | 一轮 ≤ 8 张 / 8 MB | 每次 LLM 调用前 |
| 落盘引用 | `image-store.js` + `server.js` | 用户图不进 transcript，只留路径 | 收到带图的 prompt |
| 长图 OCR | `ocr.js` + `scripts/vision-ocr.swift` | 文字长图 → 文本 | 长宽比 ≥ 2.2 的图 |

另外还有一层不在本项目里：pi 内置的 `image-resize-core.js` 会把进入模型的图缩到 `2000×2000 / 4.5 MB`。这一层仍在，也正是它把 1080×13516 缩成 160×2000 的——不是 `images.js` 干的（那条路径不经过 `tool_result`）。

## 4. 各层怎么工作

### 单张压缩（`images.js` → `tool_result`）

agent `read` 一张图，结果在进入 transcript 前被重编码到最长边 1100 px、110 KB。按字节预算而不是像素，因为限制请求体的是字节。小于 140 KB 的图原样保留。

`view_image` 的结果被跳过——那次调用已经选好了裁剪区域和输出尺寸，再压一遍等于把要看的东西扔掉。

### 请求预算（`images.js` → `context`）

每次 LLM 调用前，从最新往最旧扫所有 image block，保留最近 8 张且总量 ≤ 8 MB，更早的替换成一行说明：

```
[image omitted: image/png, 812 KB — an older picture was dropped from this
request to keep the body small. Ask for it again, or read the file, if you
need to look at it.]
```

性质：

- **非破坏性**。只改这一次请求，session 文件不动，`read` 随时取回。
- **从新往旧**。用户刚发的图永远留下。
- **不变就不返回**。没超预算时原样返回同一个数组，保住 provider 的缓存前缀。
- 有省略时打一行日志：`[context-images] kept 8/12 pictures, 1.0 MB of 9.4 MB`。

### 落盘引用（`image-store.js` + `server.js`）

用户/网关发来的图不再作为像素进入 transcript：
 
1. 先跑 OCR（见下），文本附在消息里
2. 图片按内容哈希存到 `.fidere/images/<sha256前20位>.<ext>`，同一张图只存一份
3. 消息里只留引用块：路径、尺寸，以及"回答前必须先 view_image"的指令
4. 前端剥掉 `<fidere-images>` 指令块，只显示下面的 markdown 图片（点开走 `/api/local`）

落盘失败时（例如磁盘只读）会退回内联，不会丢图。

### 长图 OCR（`ocr.js`）

探测顺序：

1. macOS Vision（`scripts/vision-ocr.swift` 编译成 `~/.fidere/ocr/vision-ocr`），超长图先切成 2000 px 重叠段再识别，开箱即用
2. `tesseract` —— **装了哪些语言就用哪些**，不要求特定语言包；`osd` / `snum` 这类模型条目会被排除，因为它们不是识别语言
3. 都没有 → 返回空，直接跳过，不影响发图

所以 Linux / Windows 装了 tesseract 一样能用；只有英文包时也能读英文截图，只是读中文会变成乱码。

为了不让乱码占用上下文，识别结果会过一道质量门：可读字符（汉字、假名、字母数字、常用标点）占比低于 50% 时整段丢弃。

触发条件：长宽比 ≥ 2.2，最多 3 张，总共 8000 字。日志：`[ocr] 1080x13516 -> 2499 chars in 2364 ms`。

OCR 会错（小字、代码、表情），所以它只是"便宜的第一遍"，需要抠字眼时仍要 `view_image` 看像素。

### 按需查看（`view-image.js`）

`view_image(path, x, y, width, height, maxWidth, maxHeight)`：

- 裁掉需要的区域，默认输出最长边 1400 px
- 裁剪用 pi 自带的 `@silvia-odwyer/photon-node`（wasm），本项目不新增依赖
- photon 不可用时回落到只缩放，不裁剪

## 5. 实测

同一张 1080×13516 的飞书截图：

| 方式 | 结果 | 约 token |
|---|---|---|
| pi 内置缩放（默认） | 160×2000，字糊死 | ~430 |
| `view_image` 整图 | 112×1400 | ~210 |
| `view_image` 切一段 `y=5700,h=1900` | 796×1400，清晰 | ~1490 |
| OCR 全文 | 2499 字 | ~900 |

端到端验证（独立实例、真实请求）：

```
用户消息里的 image block: 0
落盘: .fidere/images/30b0b30073f8af6aa33f.webp  694 KB
模型调用: view_image {"x":0,"y":0,"width":1080,"height":260}
回答: 状态栏时间是 10:34；标题是「OpenClaw 机器人 ›」…OCR 把状态栏读成「Q25 03」，那是误识别
```

## 6. 已知限制

- **L1 的预算没被实测过**。8 张 / 8 MB 是估的，要等一个真的累积到 9 张以上的会话才能验证，也需要拿真实会话回放校准。
- **"必须先看"靠提示词**，不是硬约束。模型理论上仍可以跳过 `view_image` 直接猜。
- **OCR 只在 macOS + Vision 上验证过**。tesseract 分支（含「装了哪些语言用哪些」和乱码质量门）只有单元测试，没有在真机上跑过。
- **长图仍然看不清整页**。`view_image` 不裁剪时就是 112×1400。要读全文只能分段调，token 照样要付。
- **历史图被省略后只剩当时写下的文字**。占位符带路径，但模型得想起来去读。

## 7. 测试

`scripts/images-test.mjs`、`scripts/ocr-test.mjs`、`scripts/image-store-test.mjs`、`scripts/view-image-test.mjs`，共 36 个用例，`npm run test:images`。覆盖预算裁剪、不变时返回原数组、内容去重、引用块格式、尺寸解析、裁剪越界、相对路径拒绝等。

**这里缺一层**：这些全是模块级测试，没有覆盖 `server.js` 的整条 prompt 路径。2026-12-05 就因为一个变量作用域错误（`storedImages` 声明在 `try` 内、使用在块外）在真实请求时崩掉，而 36 个测试全绿。改 `server.js` 的图片路径后，必须真的启动一次、发一次带图请求。
