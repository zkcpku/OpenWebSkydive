# 第二章 观察空间与上下文：盯屏、坐标与窗口

**简体中文** | [English](./02-observation-and-context.en.md)

> **阅读路线**：先解决动态屏幕“怎么看才既不漏变化又不烧算力”（2.1），再解决本地小模型“看得见按钮却算不准像素坐标”的问题（2.2），接着给快速变化的页面加上过期围栏与敏感页遮蔽（2.3 至 2.4），最后看会话里的工作文件与不堵流的窗口压缩怎样管住长上下文（2.5）。

---

## 2.1 屏幕一直在变，但大部分时候又没变

给命令行 Coding Agent 喂上下文很简单：只有它调用 `read` 工具时，文件内容才会进上下文。浏览器不一样，网页上有轮播图、懒加载列表、弹出的下拉菜单，也有你连续十几秒盯着同一屏商品参数不动的时候。

如果固定每秒截两张高清大图硬塞进模型，立刻会遇到两个麻烦：

1. **静止时白烧算力与窗口**：页面一动不动，10 秒钟塞进去 20 张一模一样的图，本地 4B 模型的视觉编码器（ViT）反复重算，几分钟就把上下文窗口挤爆。
2. **光靠截图容易看花眼**：购物网站或中文门户一屏有上百个链接和缩略图，小模型只看像素很容易漏掉浅色小字或把顶部导航栏当成正文。

**【内建】** 本仓库用第一章提到的**快慢分离**来盯屏：用极轻的本地计算先筛一遍，再决定送什么给模型。

- **静态帧指纹去重（[`frameDedupeExtension`](../packages/protocol/src/duplex-extensions.ts)）**：每张截图进来时，先在感知插座 `pi.on("percept")` 里做一次跨步抽样的 FNV-1a 哈希（[`computeFastFrameFingerprint`](../packages/protocol/src/timing.ts)，耗时微秒级）。如果像素指纹、页面 URL 和可见元素摘要跟上一帧完全相同，就把这一帧标为 `deduped: true`，推进最新时间戳，但不让视觉编码器重复编码同一张画面。
- **分层无障碍树锚点（[`ax-pruner.ts`](../packages/protocol/src/ax-pruner.ts) + [`content-overlay.ts`](../packages/chrome-extension/src/content-overlay.ts)）**：截屏的同时，浏览器用 9 步流水线提取当前视口内真正可交互的元素，算出每个元素的几何中心与包围盒，拼成一份简短的文本索引随画面一起提供。针对顶部塞满几十个频道链接的门户页面，提取器专门限制了导航区配额，把上下文名额留给正文区的商品卡片、输入框和按钮。
- **同音词就地纠偏（[`co-speech.ts`](../packages/protocol/src/co-speech.ts)）**：本地小语音模型容易把页面上的专有名词听成同音字。网关结合当前页面刚提取出的可见词表做零依赖声调拼音比对，把语音识别出的同音词在进模型前对齐到页面真实文字上。

文本工具输出偶发超长，塞进历史消息数组后再按漏斗分阶段清理即可；但高频屏幕帧与每帧几十个 UI 锚点如果先进历史数组，几秒内就会撑满小模型上下文。因此在入口直接按数据寿命分流成静止帧丢弃、当帧瞬时尾部 `ephemeralTail`（`pi.on("transform_outbound")`）与精简子句历史（`cleanText`）三条支路：

<div align="center">
  <img src="./assets/ch1-compaction-zh.svg" width="100%" alt="事后四级压缩漏斗与入口分流单次投影对比" />
</div>

> **区分补偿型与边界型部件**：上面提到的“导航栏采样配额”和“同音词拼音纠偏”，本质上都是迁就当前端侧 4B 视觉模型与小语音模型弱点的**补偿型部件**。如果换成云端旗舰大模型，即便不给文本锚点、不纠同音字，它大多也能直接从像素和上下文里猜对。把这些步骤做成独立模块或扩展，将来模型变强时随时可以减薄，不会和核心循环绑死。

---

## 2.2 坐标换算：把确定的算术留给程序

模型看懂了“要点第三台 16G 笔记本的加入对比按钮”，接下来怎么告诉浏览器点哪里？

常见做法有两种：

- **编号选择题（Set-of-Marks）**：程序先在网页每个按钮上贴一个彩色数字标签 `[12]`，模型只输出 `click #12`。优点是不用报坐标；缺点是遇到 Canvas 画布、地图、滑块拖拽、或者没写标准语义标签的自定义图标时，没贴上号的地方模型就成了瞎子。
- **纯像素坐标填空题**：直接让模型输出真实屏幕像素。问题是用户的窗口可能是 `1440×900`、缩放 `2x` Retina，而送进视觉编码器的图片为了控延迟被等比缩放到了 `1120p`。让一个 4B 模型在脑子里同时做长宽比换算和 DPI 乘除法，稍微偏几十像素就会点到隔壁链接。

**【内建】** OpenWebSkydive 默认采用 **`norm1000` 归一化坐标网格**，再用元素的无障碍包围盒兜底：

1. 无论真实浏览器视口是 `1280×800` 还是 `1920×1080`，对模型来说，左上角永远是 `(0, 0)`，右下角永远是 `(1000, 1000)`，正中心永远是 `(500, 500)`。
2. 模型只需报千分比坐标（例如 `c 320,480`）；解析器里的 [`mapPointToViewport`](../packages/protocol/src/dsl.ts) 负责用确定的整数算术把它乘回当前视口的真实 CSS 像素，并裁剪到合法边界内：

```ts
// 简化自 packages/protocol/src/dsl.ts
export function mapCoord(nx: number, ny: number, width: number, height: number) {
  const clamp = (v: number, max: number) => Math.max(0, Math.min(max, Math.round(v)));
  return {
    x: clamp((nx / 1000) * width, width - 1),
    y: clamp((ny / 1000) * height, height - 1),
  };
}
```

这也印证了一条朴素准则：**模型擅长在模糊画面里认出“目标大概在左中偏下”，程序擅长做精确乘除法；别把程序一行代码能算准的事留给模型心算。**

---

## 2.3 画面过期围栏：拦住“看着旧照片点新页面”

在静态截图问答里，图片不会过期。但在全双工浏览里，有一个非常隐蔽的事故现场：

1. `t = 0 ms`：模型看到第 1 帧商品列表，`“二手翻新机”` 在 `(400, 500)`，`“全新官方标配”` 在 `(400, 300)`。模型决定点 `(400, 300)`。
2. `t = 120 ms`：你在触控板上顺手往下滑了一截，或者网页懒加载横幅撑开了高度，此时 `(400, 300)` 的位置正好变成了 `“立即开通会员免运费”`，甚至页面已经跳到了新标签页。
3. `t = 180 ms`：模型刚解码完 `c 400,300\n` 送到浏览器。如果照单全收，就会点在完全错误的新元素上。

**【内建】** 为了挡住这种滞后点击，协议层内置了 **画面过期围栏 [`DisplayFrameFence`](../packages/protocol/src/fence.ts)**（边界型部件）：

```mermaid
sequenceDiagram
  participant Tab as "浏览器页面 (tabGen=3)"
  participant Agent as "DuplexAgent + DisplayFrameFence"
  participant VLM as "多模态模型"

  Tab->>Agent: "上报画面帧 F1 (captureTs=1000, tabGen=3)"
  Agent->>VLM: "送入 F1"
  Note over Tab: "页面发生跳转! tabGen 升至 4, 旧帧退休"
  Tab->>Agent: "通知导航 / 退休旧帧 (retireBeforeTs=1150, tabGen=4)"
  VLM-->>Agent: "迟到的输出: c 400,300 (绑定 F1: captureTs=1000, tabGen=3)"
  Agent--xAgent: "围栏拦截! tabGen 3 !== 4 (拒绝派发给浏览器)"
```

每一段喂给解析器的模型输出，都会绑定它推理时所看的那一帧 `inputFrameCaptureTs` 和标签页导航序号 `tabGeneration`。一旦期间发生了抢占、页面跨站跳转、或者新标签页切换（或切屏后尚无有效画面 `missing_display_picture`），`DisplayFrameFence` 会立刻推进过期水位线。按照 [`design.md`](../design.md) 法则 B，只要批次中某条非被动动作命中过期围栏，执行器会**当场截断并清空本批次排在后面的全部未执行动作**（严防前置 `click` 跳过后，后续 `text` 盲敲进错误的旧输入框），强制释放所有长按修饰键与鼠标键，并在下一帧状态头注入恢复提示，让模型先看新图再决定下一步。

---

## 2.4 进模型前切断敏感画面：密码页遮蔽

回到贯穿案例：假设你挑好电脑准备去结账，浏览器自动弹出了 `1Password` / `Bitwarden` 扩展窗口，或者你不小心切到了 `chrome://settings/passwords` 密码管理页、银行无痕窗口。

这时候如果在系统提示词里写一句“请忽略屏幕上的密码，不要读取或操作密码框”，管用吗？

**完全不管用。** 只要截图字节发进了模型请求（如果是云端 API，就已经离开了你的电脑），泄露就已经发生了；提示词只能约束模型“嘴上别说”，挡不住上下文留存，也挡不住网页提示词注入诱导模型读取。

**【内建】** 真正的隔离必须发生在**进模型之前**。默认挂载的 [`vaultShieldExtension`](../packages/protocol/src/duplex-extensions.ts) 挂在最前端的 `pi.on("percept")` 插座上：

```ts
// packages/protocol/src/duplex-extensions.ts
pi.on("percept", (percept, ctx) => {
  if (percept.kind !== "frame") return percept;
  const check = checkForbiddenTarget({
    url: percept.url,
    title: percept.title,
    incognito: percept.incognito,
  });
  if (check.forbidden) {
    ctx.preempt("forbidden_target_shield", "system", percept.captureTs);
    return { action: "suppress" }; // 直接丢弃该帧，模型连一个字节都收不到
  }
  return percept;
});
```

与此同时，在动作落地的另一端，浏览器共享模块 [`dom-guardian.ts`](../packages/chrome-extension/src/dom-guardian.ts) 也会在 DOM 层二次拒绝向任何 `<input type="password">` 注入点击或字符。

- **【边界】** 这里同样要诚实说明边界：这套遮蔽守住的是“密码管理页、无痕窗口与标准密码框不进模型、不被自动点击”；如果某个网页自己用普通 `<div>` 或明文 `<input type="text">` 渲染银行卡号或密钥，单靠 URL 规则和 `type="password"` 是认不出来的，需要配合业务侧自定义的 `pi.on("percept")` 域名规则（见第四章）一起拦截。

---

## 2.5 工作记忆与不堵流的窗口压缩

连续比价十来分钟后，你看过了七八台电脑，对话、动作记录和画面摘要越积越长。如果不清理，上下文迟早装不下；如果像传统聊天机器人那样“暂停对话 5 秒钟，调一次大模型把历史总结成一段话”，在实时语音通话里就会出现莫名其妙的冷场。

**【内建】** 本仓库用两样东西配合解决长会话记忆：

1. **把结构化笔记写进会话内虚拟文件系统 `VFS`（[`vfs.ts`](../packages/protocol/src/vfs.ts)）**：
   就像 Coding Agent 把中间结论写进本地 Markdown 文件一样，模型或扩展可以通过 `vfs.write` / `vfs.append`（或补丁块 `*** Begin Patch`）把挑出的电脑参数写进内存里的 `pins.md`、`notes.md`。`VFS` 维护单调递增的乐观锁版本号 `revision`（支持 `exportStateSnapshot` / `restoreStateSnapshot` 冷启动或重连同步），独立于滚动消息流；而建连期环境说明书（`buildSessionApplicationContext`）严格限制在 `32,768 Bytes` 以内，与逐帧瞬时状态头（`PromptMetadata`，携带 `Round-trip time` 与 `#序号` 动作确认账本）各司其职。
2. **毫秒级无阻塞窗口切换（[`ContextWindowLedger`](../packages/protocol/src/context-window.ts) + `/compact`）**：
   当上下文使用率逼近阈值，或者模型主动发出 `context.new <一句话进展摘要>`、用户输入 `/compact` 时，宿主**不暂停实时流去等待额外的总结请求**，而是同步收集三份现成材料开启新窗口：
   - 压缩发起方给出的一句话当前焦点；
   - 当前活跃任务表（`activeTasks`）与 `VFS` 文件清单；
   - 各个扩展在 `pi.on("before_compact")` 插座里同步交出的关键状态摘要（例如已保存的引用条数）。

这样一来，旧窗口里的冗余滚动日志被干净利落地翻篇，而真正要接着干的活儿和记在 `pins.md` 里的比价结果原封不动地留了下来：

<div align="center">
  <img src="./assets/ch3-file-memory-zh.svg" width="100%" alt="文件系统记忆与全双工三层状态隔离对比" />
</div>

---

## 练习与参考答案

### 练习 1：哪些会随模型变强退场，哪些不会？
下面四个模块中，假设两年后本地端侧多模态模型的视觉定位和抗噪能力提升了十倍，哪些可以大幅简化甚至删掉，哪些依然一个都不能少？
1. 限制门户网站顶部导航栏链接数量的采样配额；
2. 语音同音词声调拼音纠偏；
3. `DisplayFrameFence` 画面过期围栏；
4. `vaultShieldExtension` 密码页与无痕窗口输入遮蔽。

<details>
<summary><b>查看参考答案</b></summary>

- **1 和 2 属于补偿型部件，可以简化或删掉**：它们都在弥补当前 4B 小模型“看大图容易被导航栏淹没”和“小 ASR 容易写错同音字”的能力短板。
- **3 和 4 属于边界型部件，一个都不能少**：哪怕模型算力无限强，网络传输和解码依然需要几十到上百毫秒，期间网页依然可能跳走（需要 `DisplayFrameFence` 拦住旧画面点击）；用户依然不希望密码管理页的截图被发进模型（需要 `vaultShieldExtension` 在入口切断）。

</details>

### 练习 2：状态该放进上下文还是放进 `VFS`？
在购物比价案例中，用户看了 6 台笔记本，每台有型号、内存、重量、价格四项信息。如果完全不写 `pins.md`，只靠它们留在历史聊天记录里，当第 8 分钟触发窗口压缩时会出什么问题？

<details>
<summary><b>查看参考答案</b></summary>

滚动窗口压缩的目标正是裁掉早期的逐轮过程消息。如果前 3 台电脑的价格和重量只散落在早期的动作与语音记录里，一旦窗口翻篇，模型对前几台的具体数字就会失忆，甚至开始编造参数。把需要跨窗口保留的事实写进 `pins.md`（`VFS`），让聊天窗口只承担“眼下这一步干什么”，才能同时保住低延迟和准确记忆。

</details>

---

## 带走几句话

1. 盯动态屏幕不能傻截全量帧：用微秒级像素指纹滤掉静止画面，只在真正变化时唤醒视觉编码。
2. 模型擅长看图认目标，程序擅长做乘除法；用 `0–1000` 归一化坐标让模型报相对位置，像素换算交给宿主代码。
3. 动作送达浏览器前必须核对画面是否过期（`DisplayFrameFence`），页面跳走后宁可重看一帧，也绝不按旧截图盲点。
4. 隐私隔离不能靠提示词劝模型“别看”，必须在 `pi.on("percept")` 进模型之前直接丢弃敏感帧。
5. 把需要长期留存的对比笔记写进 `VFS` 文件，窗口压缩（`/compact`）就能在不暂停实时流的前提下随时轻装翻篇。

---

上一章：[第一章 从回合制到全双工](./01-from-turns-to-streams.md) · 下一章：[第三章 动作空间：从 JSON 工具调用到流式行指令](./03-streaming-actions.md) · [返回目录](./README.md)
