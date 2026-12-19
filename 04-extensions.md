# 第四章 扩展系统：把规则与新动词装进流里

**简体中文** | [English](./04-extensions.en.md)

> **阅读路线**：先判断一个需求该改提示词、写工作流还是写扩展（4.1）；再看三平面 `pi.on` / `pi.observe` / `watch()` 接口怎样挂在双工流上，以及为什么动作门禁采用 Fail-Closed 同步设计（4.2）；接着用贯穿案例完整演示“不暂停流怎么让人确认高危点击”（4.3）与“怎样注册一个带光标预移的新动词 `pin`”（4.4）；最后讲清程序状态恢复、`.ts` 零预编译热重载以及扩展的真实安全边界（4.5 至 4.6）。

---

## 4.1 先选最小的改变位置

能写扩展以后，最常见的冲动是“什么事都写个扩展”。参照 `pi-agent-book` 第五章的建议，动手之前先问自己一句：**这件事能不能放在更轻的一层解决？**

| 你想改什么 | 最合适的改动位置 | 原因 |
| :--- | :--- | :--- |
| 偏好用中文简短回复、优先挑 16G 内存款式 | **系统提示词 / 口头指令** | 纯软性偏好，偶尔偏一点也不会闯祸，犯不着写代码维护 |
| 固定每周五按同一顺序填报销单的 5 个字段 | **声明式 YAML 工作流**（[`examples/expense-workflow.yaml`](../examples/expense-workflow.yaml)） | 流程固定，用 YAML 写清楚步骤即可重复运行 |
| 在无 Node 网关的纯 Chrome MV3 直连模式下按域名加护栏、自定义宏动词或状态卡片 | **零 `eval` 声明式扩展（`.ext.json` / `/ext import`）**（[`declarative-extension.ts`](../packages/protocol/src/declarative-extension.ts)） | 100% 满足 Chrome MV3 CSP 安全策略，支持 `chrome.storage.local` 持久化与热加载 |
| 进入结账页严禁直接点击支付按钮、密码页截图绝不发给模型、新增 `pin` 比价标注指令、按域名自动切换可用工具，或打包分发整套能力 | **单文件扩展（`DuplexExtension`）或 `package.json` `"openskydive"` 插件包** | 需要宿主代码强制拦截、跨多轮维护程序状态、动态切模型或把扩展/提示词/工作流一键打包分发 |

一句话原则：**软偏好放提示词，固定脚本放 YAML，只有必须由宿主强制执行、调外部接口或跨窗口管状态时才写扩展。** 底层微内核与协议包充当通用脚手架（Scaffold），单文件扩展与工作流在此基础上拼出具体的业务闭环（Harness）：

<div align="center">
  <img src="./assets/ch2-scaffold-harness-zh.svg" width="100%" alt="Agent 底层脚手架与上层业务工作流组合对比" />
</div>

---

## 4.2 三平面扩展接口：拦截（`pi.on`）、旁路（`pi.observe`）与监视（`watch()`）

参照 `pi` 的扩展哲学，OpenWebSkydive 将扩展职责清晰拆分为三个互不越界的平面：**同步拦截面 `pi.on(...)`**、**微任务隔离的只读观测面 `pi.observe(...)`**，以及**无损快照 + 增量事件流 `agent.watch()`**。

<div align="center">
  <img src="./assets/extension-hooks-lifecycle-zh.svg" width="100%" alt="扩展加载与流上插座结构" />
</div>

在全双工流里，拦截插座挂在正在奔跑的管道上，因此每个插座都有明确的**职责与时延边界**：

| 接口 | 事件 / 通道名 | 触发时机与典型用途 | 允许异步 `await` 吗？ |
| :--- | :--- | :--- | :--- |
| `pi.on("session_start", fn)` | 会话启动或 `/reload` 完成挂载后 | 初始化连接、恢复持久化缓存 | **允许**（生命周期钩子） |
| `pi.on("user_input", fn)` | 用户输入文本或 `/command` 进入路由前 | 本地短路处理（`handled`）或改写输入前缀（`transform`） | **不允许**（同步预路由） |
| `pi.on("percept", fn)` | 画面帧、语音文本或回执刚进总线前 | 密码页遮蔽（返回 `{ action: "suppress" }` 或 `null`）、静态帧去重、按 URL 组合解锁延迟动词 | **不允许**（同步 `< 1 ms`） |
| `pi.on("before_prompt", fn)`（兼容 `"prompt"`） | 构造系统提示词时 | 追加简短的领域规则说明 | **不允许**（同步拼接） |
| `pi.on("transform_outbound", fn)` | 每次向模型发送单轮请求前 | 仅改写当次请求载荷（如 `/guide` 模式临时贴上只读提示），**绝不污染持久历史与前缀 KV 缓存** | **不允许**（返回 `Promise` 抛 `TypeError`） |
| `pi.on("before_action", fn)` | 解析器产出一行动作（尤其是 `op: "ready"`）、还没落到浏览器前 | **Fail-Closed 安全门**：拦截危险跳转（`block`）或把高危点击改写成倒计时确认（`rewrite`） | **绝对禁止**（抛错或返回 `Promise` 当场阻断该条动作） |
| `pi.on("tool_result", fn)` | 异步动词、`inspect` 或 `confirm` 回执落盘前 | 按字段补丁（`ToolResultPatch`）脱敏文本、截断大输出或设置 `{ suppress: true }` 静默不回注 | **不允许**（同步归约） |
| `pi.on("before_compact", fn)` | 滚动窗口压缩切换时 | 把扩展内存里的关键摘要带进新窗口 | **不允许**（同步返回摘要） |
| `pi.on("preempt", fn)` | `epoch` 递增抢占时 | 清理扩展自己维护的临时高亮或状态 | **不允许**（同步通知） |
| `pi.on("session_shutdown", fn)` | 扩展卸载或执行 `/reload` 热重载时（按 **LIFO** 逆序调用） | 刷盘未写完日志、关闭句柄、清理定时器与外部连接 | **允许**（`reloadExtensionsAsync` / `disposeAsync` 完整 `await`） |
| `pi.observe(channel, fn)` | `"percept"` / `"action"` / `"tool_result"` / `"motor_ack"` / `"preempt"` / `"model_switched"` / `"*"` | 只读遥测、Perfetto Span 采集与慢速外发上报 | **允许**（微任务隔离，抛错不阻塞主干） |

除事件插座外，`pi` 还暴露对称的能力注册与运行期控制原语：

- **交互组件与快捷键**：`ctx.ui.setWidget(key, spec)` 在侧边栏渲染带快捷按钮的持久卡片；`ctx.ui.select / input / confirm` 渲染绑定 `AbortSignal` 的**非阻塞内联卡片**（`/reload` 或超时自动回收，永不阻塞浏览器线程）；`pi.registerShortcut("Cmd+Shift+M", spec)` 注册跨平台归一化的键盘热键。
- **会话中动态切模型与自定义流提供方**：扩展命令、快捷键或慢动词可随时调用 `await ctx.setModel({ provider, model, reasoningEffort })`（或内建 `/model` 命令）在不丢失 `epoch` 与 `VFS` 的前提下热切换底层连接；`pi.registerProvider(name, factory)` 基于 `@openskydive/stream` 同构生效，网关模式与浏览器直连模式共享同一套提供方注册表。

为什么 `pi.on("before_action")` 采用 **Fail-Closed** 设计（抛错或误返回 `Promise` 当场抛出 `TypeError` 并拦截当前动作）？

因为模型正在按几十毫秒一个 Token 的节奏往外吐动作流。如果某个护栏扩展在 `before_action` 里写了一句 `await fetch(...)` 或因空指针抛错，决不能既卡死后续光标移动，又让高危点击“带病放行”。**需要慢速网络或磁盘 I/O 的活儿，一律放进自定义动词的异步 `execute` 或旁路 `pi.observe(...)` 里。**

---

## 4.3 不暂停流，怎么让人确认高危动作？

这就引出了一个很实际的问题：在 `pi` 里，发现模型要删文件，扩展可以 `await ctx.ui.confirm("确定删除吗？")`，等用户点完按钮再继续；既然全双工的 `pi.on("before_action")` 禁止 `await`，那在贯穿案例的结账页上，模型点向“立即支付”按钮时怎么让人确认？

**【内建】+【扩展】** 答案是**在流上直接改写动作（Action Rewrite）**：不挂起消费循环，而是在 `< 0.05 ms` 内把原本瞬间生效的 `click 820,740`，替换成一条带时间窗口的浏览器端原生指令 `confirm 4000 820,740 : 结账页面点击已转为 4 秒倒计时确认`。

看 [`examples/extensions/pin-compare-extension.mjs`](../examples/extensions/pin-compare-extension.mjs) 里的真实写法：

```js
// examples/extensions/pin-compare-extension.mjs
pi.on("percept", (percept, ctx) => {
  if (percept.kind === "frame" && percept.url) {
    ctx.state.set("isCheckoutPage", /checkout|pay|billing/i.test(percept.url));
  }
  return percept;
});

pi.on("before_action", (impulse, ctx) => {
  if (
    impulse.update.op === "ready" &&
    impulse.update.command?.kind === "click" &&
    ctx.state.get("isCheckoutPage") === true
  ) {
    const { x = 640, y = 400 } = impulse.update.command;
    return {
      action: "rewrite",
      reason: "Checkout page click rewritten to countdown confirmation",
      command: {
        kind: "confirm",
        durationMs: 4000,
        x,
        y,
        reason: "结账页面点击已转为 4 秒倒计时确认",
        scope: "mouseButton",
      },
    };
  }
});
```

这段不到 30 行的代码把确认问题解得非常干净：

1. **主管道零停顿**：`pi.on("before_action")` 同步返回改写后的指令，网关和模型流一毫秒都没卡。
2. **确认交互下沉到界面端，拒绝即清空同批尾队列**：Chrome 插件收到 `confirm 4000` 后，在 `(820, 740)` 按钮上画出 4 秒倒计时圆环，并在串行执行器里原地冻结同批后续动作；你只要喊一声“不对”或按一下 `Esc`，执行器立即撤掉圆环、释放长按键、清空本批后续全部未执行动作并上报 `truncatedReason: "review_cancelled"`（[`design.md`](../design.md) 法则 D）。
3. **【内建】改写类型后自动跳过原副作用**：如果被改写的不是内置 `click`，而是一个自带异步 `execute` 副作用的自定义动词（比如 `run rm -rf /tmp/x` 被护栏改写成了 `confirm_cmd`），[`DuplexKernelEngine`](../packages/duplex-core/src/kernel.ts) 检测到动作类型（`kind`）变了，会**自动跳过原动词的 `execute` 函数**，绝不会出现“界面上弹了确认框，后台却已经把删除命令跑掉了”的乌龙。

同样的思路也用在了内置的共览领航扩展 [`coPilotGuideExtension`](../packages/protocol/src/duplex-extensions.ts)（对应 `pi` 的只读 `plan-mode`）里：输入 `/guide on` 后，模型发出的每一记 `click X,Y` 都会在流上实时改写成 `circle X,Y,26 #f59e0b` 琥珀色高亮圈，只替你圈出“该点哪儿”，把按鼠标的决定权留在你手里。

---

## 4.4 注册新动词：用 `registerVerb` 装上比价笔记

光有安全护栏还不够，贯穿案例里我们还希望模型能一边滚屏，一边随手把合适的笔记本圈出来记进 `pins.md`。

**【内建】+【扩展】** 调用一次 `pi.registerVerb(spec)`，就能同时把新动词装进**逐字符解析器、系统提示词、受限解码 EBNF 和异步执行器**四个地方：

```js
// 节选自 examples/extensions/pin-compare-extension.mjs
pi.registerVerb({
  verb: "pin",
  aliases: ["p"], // 支持 p320,480:Air M4 单字母短写
  syntax: "pin X,Y : <item_note>",
  guideline: "Pin an item on screen into comparison notes (`pins.md`) without leaving the feed.",
  ebnfRule: '("pin" | "p") " "? coord " "? ":" " "? [^\\n]+',

  // 1. 换行前光标预移：模型刚吐完 "pin 320,480 :"，光标就先飞过去
  preview: (partialArgs, { mapCoord }) => {
    const m = partialArgs.match(/^(-?\d+)\s*,\s*(-?\d+)\s*:/);
    return m ? mapCoord(Number(m[1]), Number(m[2])) : null;
  },

  // 2. 换行后正式解析参数
  parse: (rawArgs, { mapCoord }) => {
    const m = rawArgs.match(/^(-?\d+)\s*,\s*(-?\d+)\s*:\s*(.+)$/);
    if (!m) return null;
    const pt = mapCoord(Number(m[1]), Number(m[2]));
    return { params: { x: pt.x, y: pt.y, note: m[3].trim() }, previewTarget: pt };
  },

  // 3. 异步执行：可调外部服务、写 VFS、反向触发画圈标注，并受 epoch 与 AbortSignal 保护
  async execute(params, ctx) {
    if (ctx.isStale()) return; // 如果等待期间用户已经喊停换了意图，直接退出
    ctx.emitDsl(
      `circle ${params.x},${params.y},22 #38bdf8\n` +
      `label ${params.x + 18},${Math.max(18, params.y - 18)} #38bdf8 : ${params.note}`,
      { coordSpace: "pixel" }
    );
    ctx.vfs.append("pins.md", `- @(${params.x},${params.y}) ${params.note}`);
    return `Pinned "${params.note}" to pins.md`;
  },
});
```

写自定义动词时记住三个实用细节：

- **需要网络请求时务必传 `ctx.signal`**：例如 `await fetch(url, { signal: ctx.signal })`。一旦发生 `steer` 抢占或 `/reload` 热重载，`ctx.signal` 会立刻触发 `abort`，不留孤儿请求。
- **有顺序依赖的动词加 `executionMode: "sequential"`**：默认多个异步动词并行跑；如果你的动词在顺序修改同一份远程资源，声明 `"sequential"` 后内核会自动按该动词排队串行执行。
- **双向动作 `ctx.emitDsl(...)` 同样过护栏**：`execute` 里通过 `ctx.emitDsl` 发出的画圈或点击指令，会自动走一遍 `pi.on("before_action")` 检查并核对发起时的 `epoch`，不会绕开安全策略，也不会在过期后乱画。

---

## 4.5 状态恢复、`.ts` 零预编译加载与 `/reload` 热重载

### 区分“给程序恢复用的状态”和“给模型看的内容”

扩展经常需要记住自己的开关状态，比如 `/guide strict` 当前是开还是关。如果把这个状态写成一条聊天消息塞进历史记录，每轮都会白占模型 Token；如果只存在 JS 局部变量里，用户执行一次 `/reload` 热重载扩展，开关就丢了。

**【内建】** 对照 `pi` 的会话条目设计，总线提供了 **`appendEntry(customType, data)`** 与 **`getEntries(customType)`**：

- 调用 `ctx.appendEntry("guide-mode", { mode: "strict" })` 会把一条带扩展署名的 JSON 记录追加进事件账本（支持导出 JSONL 持久化），**完全不进入模型提示词**；
- 扩展挂载或 `/reload` 重载时，在入口同步调用 `bus.getEntries("guide-mode")` 取回最后一条记录，即可在零 Token 开销下恢复状态栏徽章与活跃动词掩码（完整实现见 [`coPilotGuideExtension`](../packages/protocol/src/duplex-extensions.ts)）。

### 自动发现优先级与 `.ts` 直接运行

**【内建】** [`extension-loader.ts`](../packages/omni-gateway/src/extension-loader.ts) 按固定优先级发现并挂载扩展（同名动词或命令行参数冲突时，**先挂载者生效**，冲突记录在诊断信息 `verbConflicts` / `flagConflicts` 中备查）：

1. SDK 编程传入的 `extensions`
2. CLI 显式指定的 `-e ./my-ext.ts`、`-e ./rules.ext.json` 或 `-e ./my-pkg`
3. 项目根目录 `package.json` `"openskydive"` 清单、`.openskydive/extensions/` 与 `.openskydive/packages/*/package.json`
4. 用户全局目录 `~/.openskydive/extensions/` 与 `~/.openskydive/packages/*/package.json`（加 `--no-extensions` 可一键禁用自动发现，方便排障）

对照 `pi` 的 Package 清单机制，任何目录只要在 `package.json` 中声明 `"openskydive": { "extensions": [...], "declarative": [...], "prompts": [...], "workflows": [...] }`，加载器就会一次性挂载其代码扩展、零 `eval` 声明式规则、提示词模板（自动注入系统提示词并生成 `/prompt:<name>` 命令）以及 YAML 工作流（自动生成 `/workflow:<name>` 命令）。而在纯浏览器侧边栏直连模式下，也可直接通过 `/ext import <json>`（或 `compileDeclarativeExtension`）动态导入并持久化声明式规则包。

你写的单文件 `.ts` 或 `.mjs` 扩展不需要事先配 `tsconfig.json` 或跑打包器，甚至把文件放在仓库目录外面也能直接 `import { defineDuplexExtension } from "@openskydive/protocol"`。加载器用 TypeScript 编译器在内存里剥离类型、把 `@openskydive/*` 映射成虚拟模块，并且完整保留你文件真实的 `import.meta.url` 与 `import.meta.dirname` 以便读取同目录配置。单个自动发现的扩展如果语法写坏了，错误会被隔离进 `loadErrors`，不会拖垮整个网关启动。

### `/reload` 时的 `generation++` 旧回调隔离

在侧边栏输入 `/reload`（或请求 `POST /api/extensions/reload`）时，内核会做两件事：

1. 按挂载的**逆序（LIFO）**等待旧扩展的 `pi.on("session_shutdown")` 钩子完成刷盘清理，并中断旧扩展所有未完成的 `ctx.signal`；
2. 把内核的扩展重载序号 **`generation` 加 `1`**。就算某个旧扩展漏写了清理逻辑、有一个闭包在 3 秒后醒来试图调 `ctx.emitDsl` 或改状态栏，内核的 `assertActive()` 守卫检测到旧 `generation` 已失效，会立即抛出 `StaleExtensionContextError` 拦截。

---

## 4.6 诚实谈边界：检查动作不等于沙箱

学完 `pi.on("before_action")` 护栏后，最容易产生一种错觉：“我已经在动作插座里拦住了危险 URL 和结账点击，系统是不是就绝对安全了？”

参照 `pi-agent-book` 沙盒专题的标尺，这里必须把三条 **【边界】** 摆在台面上：

1. **【边界】扩展代码运行在网关同一 Node.js 进程内**：`.openskydive/extensions/` 里的扩展拥有和网关进程完全相同的操作系统权限（能读文件、发网络请求、读环境变量）。因此打开陌生仓库前要像对待 `npm postinstall` 脚本一样审视项目级扩展；不信任的目录请加 `--no-extensions` 启动。
2. **【边界】动作检查只管得住经由总线派发的指令**：`guardianValveExtension` 能拦住 `goto javascript:...` 或把高危点击改成倒计时确认，但如果目标网页自身存在前端漏洞，或者网页点击的是一个普通外观的无害按钮却在网页 JS 内部偷偷发起了敏感请求，单靠指令字面检查是看不穿的。
3. **【边界】Cookie 与登录态隔离靠浏览器 Profile，不靠提示词**：全自动启动 `./start.sh --browser` 默认使用独立的 `.chrome-user-data` 目录；如果你把插件挂进日常主力 Chrome，Agent 操作的就是你真实已登录的账号会话。处理高敏感后台时，建议分浏览器 Profile 运行。

---

## 练习与参考答案

### 练习 1：该放哪个位置、用哪个插座？
请为下面三个需求挑选最合适的实现方式（提示词 / YAML / 扩展的具体插座）：
1. 希望助手用语音回答时每次不超过两句话。
2. 打开公司内网发版系统 `deploy.corp.example` 时，严禁模型点击任何带有红色背景或文案含 `Rollback` / `Production` 的坐标，必须转为 5 秒倒计时确认。
3. 每次自定义动词 `query_stock` 返回库存 JSON 后，把里面长达 2000 字的仓库内部调拨明细裁掉，只把最终可售数量交给模型。

<details>
<summary><b>查看参考答案</b></summary>

1. **系统提示词**：回复长短属于软性表达风格，放提示词最轻便。
2. **扩展：`pi.on("percept")` + `pi.on("before_action")`**：提示词防不住误点生产环境按钮。在 `pi.on("percept")` 里根据 `frame.url` 标记进入发版域名，在 `pi.on("before_action")` 里同步将目标区域点击 `rewrite` 为 `confirm 5000`。
3. **扩展：`pi.on("tool_result")`**：在异步动词执行完、尚未注入上下文前，按字段补丁同步裁剪和精简返回文本，既省窗口 Token 又不改动词本身的请求逻辑。

</details>

### 练习 2：为什么改写动作类型后必须跳过原 `execute`？
假设扩展 A 注册了一个自定义动词 `transfer 500 : Alice`，它的 `execute` 函数会直接调用银行转账接口。扩展 B 是一个通用风控插件，在 `pi.on("before_action")` 里把所有金额大于 100 的动作 `rewrite` 成了视觉提示指令 `confirm 5000 640,400 : 大额转账待确认`。如果内核在改写后仍然顺手调用了扩展 A 的 `transfer.execute`，会发生什么事故？

<details>
<summary><b>查看参考答案</b></summary>

浏览器界面上虽然弹出了“大额转账待确认”的 5 秒倒计时环，给用户造成了“还没真转、按 `Esc` 还来得及”的假象，但后台的 `transfer.execute` 已经把 500 元真转出去了！这正是内核规定“当 `rewrite` 改变了动作类型判别子（如 `transfer` → `confirm`）时自动设置 `skipExecute = true`”的原因：界面表现与实际副作用必须严格一致。如果只是限幅微调同类型参数（如把机械臂速度从 `tune 900` 钳位成 `tune 100`，类型仍是 `tune`），才会带着新参数调用原 `execute`。

</details>

---

## 带走几句话

1. 先选最小的改动位置：软偏好写提示词，固定流程写 YAML，必须由宿主强制兜底或跨窗口管状态时再写扩展。
2. 按三平面划分扩展职责：主干流拦截用 `pi.on(...)`（`before_action` 与 `transform_outbound` 严禁 `await`），只读观测用 `pi.observe(...)`，外部面板消费用 `watch()`。
3. 在全双工流里做人工确认，靠的不是暂停世界，而是把瞬间生效的高危动作同步改写成带撤回窗口的 `confirm` 倒计时动作，并通过 `ToolReceipt` 完成闭环。
4. 扩展自己的恢复状态走 `appendEntry` / `getEntries`（不占模型 Token），给模型看的工作成果走 `VFS` 或动作反馈；`/reload` 靠 `session_shutdown` LIFO 逆序清理加 `generation++` 围栏兜底。
5. 动作检查不是操作系统沙箱：同进程扩展拥有宿主权限，已登录 Cookie 边界要靠独立浏览器 Profile 隔离。

---

上一章：[第三章 动作空间：从 JSON 工具调用到流式行指令](./03-streaming-actions.md) · 下一章：[第五章 可观测性与评估：查世界，不听汇报](./05-observability-and-eval.md) · [返回目录](./README.md)
