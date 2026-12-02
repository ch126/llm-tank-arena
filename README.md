# LLM Tank Arena · 大模型坦克擂台

一个 2D 迷宫坦克对战游戏。场上每辆坦克都由一个 AI 驾驶，而这些 AI 的代码是让不同的大模型按同一份题目写出来的。最多 9 辆坦克同场混战；你也可以自己下场，单挑任意一个参赛 AI。

作者抖音号：**20989472016**

- 纯前端：一个 `game.js` 加上 `ai/` 里的 AI 文件，不需要构建，也不依赖任何库。
- 不需要素材文件：画面全部用 canvas 几何图形绘制，音效用 WebAudio 合成，迷宫按编号（种子）生成。
- 子弹完全弹性反弹，自己的子弹也能打死自己；场上还会刷出 8 种道具。

## 运行

```bash
python3 -m http.server 8000
# 浏览器打开 http://localhost:8000/
```

页面打开后是主菜单：选 1–9 人进入对战设置页，点 START 或按 Enter 开始，Esc 回到主菜单。

- **1 Player**：你和一个参赛 AI 单挑（示例 AI chaser 除外），在设置页点 AI 那一栏可以换对手。
- **2–9 Player**：1–4 号位可以选人或 AI，5–9 号位只能由 AI 驾驶。

人类玩家在设置页点坦克下方的方框，选择操作方式：

| 方式 | 移动 | 开火 |
|---|---|---|
| 方向键 | ↑ ↓ ← → | M |
| WASD | W S A D | 空格 |
| 鼠标 | 坦克转向指针，指针离坦克远时自动前进 | 左键（加特林按住连发）；有遥控导弹时指针控制导弹方向 |
| 小键盘（3 号位） | 8 5 4 6 | 0 |
| IJKL（4 号位） | I K J L | Y |

W 前进、S 后退、A 左转、D 右转，方向键同理。没有别人占用另一套键时，方向键和 WASD 同时有效（开火 M 或空格）。两个人选了同一种方式时会自动互换。对战中按 V 显示或隐藏 AI 决策面板，Shift+P 暂停，`[` / `]`（或 `-` / `=`）慢放和恢复：1×、0.9×、0.8×、0.7×、0.6×、0.5×、0.25×、0.1×。慢放时游戏仍按完整的 1/60 秒一帧推进，只是每秒推进得少，AI 的行为和正常速度完全一样。

**1 打多**（主菜单中间的绿色按钮，或直接打开 [versus.html](versus.html)）：单独开的一个页面，可以选"正常混战"或"1 打多"（1v2、1v3、1v4、1v5）。单独一方可以是你，也可以是任意一个 AI，默认 1 条命、不加任何补偿，开局前可以选 1–5 条命；丢一条命后 1.5 秒在离敌人最远的格子复活，复活后 2 秒无敌。多人一方（围攻方）之间互相看不见、打不到、也撞不到，所以原本为混战写的 AI 不用改，就会一起去打单独一方。1 打多的结果是另一种玩法，不和正常比赛混在一起统计。

URL 参数：`?mode=2&ai=2:gemini` 直接开一局；`&input=1:mouse` 指定操作方式；`&map=wide` 用 9×5 宽地图；`&maze=42` 指定迷宫编号；`&powerups=0` 关闭道具。

也可以直接用 GitHub Pages 发布：仓库根目录就是网页。

## 参赛 AI

| 文件 | 注册名 | 说明 |
|---|---|---|
| `ai/claude.js` | `claude` | 由大模型按 `prompts/PROMPT_template.md` 编写 |
| `ai/chatgpt.js` | `chatgpt` | 同上 |
| `ai/gemini.js` | `gemini` | 同上 |
| `ai/deepseek.js` | `deepseek` | 同上 |
| `ai/doubao.js` | `doubao` | 同上 |
| `ai/grok.js` | `grok` | 同上 |
| `ai/sonnet.js` | `sonnet5.5` | 同上 |
| `ai/qwen.js` | `qwen` | 同上 |
| `ai/fable.js` | `fable` | 同上 |
| `ai/fablev2.js` | `fablev2` | Fable 的改进版，保留旧版，可在 AI 下拉框选择 |
| `ai/chaser.js` | `chaser` | 示例 AI：追着最近的敌人开火 |

每个模型拿到的是完全相同的题目（[prompts/PROMPT_template.md](prompts/PROMPT_template.md)，`{{NAME}}` 换成各自的名字），交回一个 JS 文件。`prompts/` 里还有后续几轮改进时发给模型的补充说明。

**比赛结果只反映这些 AI 在本游戏里的表现，不代表大语言模型综合能力。** 同一个模型换一次提示、多给一轮修改机会，写出来的 AI 都可能差别很大。

### Fable v2 更新说明

Fable v2 保留旧版供对比，可在 AI 下拉框中选择。以下为作者提供的测试记录；六处改动按观察到的实际贡献从大到小排列，其中死亡射线未单独对照，追踪导弹样本较小。

| 改动 | v1 | v2 | 测到的效果 |
|---|---|---|---|
| 反弹射击搜索范围 | 最多 2 秒飞行、5 次反弹 | 最多 3.3 秒飞行、8 次反弹 | 对 v1 单挑胜率 48% → 73.5%，是最大的一项 |
| 压制射击 | 只打预判能命中的 | 贴着敌人 15px 内飞过的也打；在场子弹上限 30 → 60 | 叠加上一项后到 85% 左右 |
| 自弹限额 | 只查 4 秒内会不会直接打中自己 | 把子弹约 10 秒的寿命模拟完，会绕回身边 70px 内的同时最多 3 颗（混战人多时 2 颗，单挑 8 颗） | 混战里被自己子弹打死 25 → 7 次（192 局） |
| 躲避搜索 | 只在固定动作库里挑 | 动作库全被堵死时改用集束搜索（每 6 帧可换动作），找到后锁定执行 | 不开火只躲的存活时间 25.5 → 32.8 秒 |
| 死亡射线 | 无处理 | 自己发射前后不前进不转向；混战中是离持枪者最近的坦克时撤开 | 没有单独对照过 |
| 追踪导弹 | 发射时要求导弹落点离敌人比离我近 50px | 收紧到近 120px 且敌人在 220px 内；任何追踪导弹在飞时都保证别人比我近得多 | 样本太小，混战里仍被自己的导弹打死 4 次 |

最新更新还移除了混战前期的“守株待兔”逻辑，改为从开局主动接近目标。以下战绩来自此前六项改动版本的测试记录，未重新测量本次更新。

总体结果：

- **单挑对 v1**：600 局，v2 为 511 胜、75 负、14 平，按全部对局计算胜率 **85.2%**。
- **8 人混战**（v1、v2 同场，192 局）：v2 赢 **132 局**，v1 赢 **30 局**。

以上结果对应这些测试中的具体 AI 程序，不代表大语言模型综合能力。

## 拖入本地 AI

把使用 `TT.registerAI(name, { act(obs, state) { … } })` 接口的 `.js` 文件拖到游戏网页，或点击「导入本地 AI」（主菜单「1 打多模式」旁、对战设置页「START」上方，或 1 打多设置卡片内）选择文件，即可在对战设置中使用。支持一次导入多个文件，普通对战和 1 打多均可选择。

- 代码仅保存在当前浏览器的本站存储中，不上传服务器或 GitHub；刷新后自动恢复。同一站点的另一页面打开或刷新后也可使用。
- 同名文件再次导入会更新该本地算法；注册名与内置 AI 重复时自动添加「本地」后缀，保留内置版本。
- 普通对战设置中，也可展开导入面板为各座位选择 AI。正在进行的对局从下局使用更新后的算法。
- 「清除本地 AI」会删除本地保存的算法并返回菜单。浏览器存储不可用时会显示提示。
- 仅导入可信的 JavaScript 文件；导入代码会在游戏页面中执行。单个文件最多 2 MB。

## 写一个自己的 AI

```js
TT.registerAI('myai', {
  thinkEvery: 0,                       // 每帧都调用 act()
  init(info) { },                      // 每局开始：info.id 是自己的座位号
  act(obs, state) {                    // obs：迷宫、坦克、子弹、导弹、地雷、道具的快照
    state.debug = { path: [], note: '在想什么' };   // 可选：画在场上给观众看
    return { up: true, left: false, right: false, down: false, fire: false };
  },
});
```

`obs` 的完整字段、物理参数和规则都写在 [prompts/PROMPT_template.md](prompts/PROMPT_template.md) 里。把文件放进 `ai/`，再把名字加到 `ai-loader.js` 的共享加载列表里即可，普通对战和 1 打多页面都会加载。

## 工具（Node 18+）

```bash
node tools/test.js                          # 检查迷宫生成器、每个 AI、两种地图的 9 人混战、1 人模式的三种操作和所有画面
node tools/tournament.js                    # 1v1 循环赛 + 9 人混战，固定种子，可复现
node tools/tournament.js --rounds 40 --ffa 80 --only claude,gemini --seed 7
node tools/tournament.js --wide             # 在 9×5 宽地图上比
```

一局超过 120 秒算平局。

## 说明

游戏玩法属于经典的"迷宫坦克"类型。本项目与任何商业游戏无关，代码、图形、音效和迷宫都是本项目自己的实现或程序生成的。

## 📢 使用及二次创作建议

欢迎使用本项目进行学习、算法研究、改进及二次创作。

如果使用本项目制作视频、直播或其他公开内容，建议注明原始项目来源及 GitHub 仓库链接。

如涉及商业用途，希望提前与原作者沟通。

尊重原创，鼓励创新，感谢每一位支持本项目的创作者！

本项目的具体授权以 LICENSE 和 ADDITIONAL_TERMS.md 文件为准。

## 许可证

本项目采用 GPL-3.0 许可证，并附有依据
第 7(b) 条制定的署名保留要求。

二次开发、修改及分发时必须遵守：

- [LICENSE](LICENSE)
- [ADDITIONAL_TERMS.md](ADDITIONAL_TERMS.md)

---

**English.** A 2D maze tank game where every tank is driven by an AI that a large language model wrote from the same prompt. Up to 9 tanks, bouncing bullets, 8 powerups; in 1-player mode you take on one of the AIs with arrows, WASD or the mouse. No build step and no assets: shapes are drawn on a canvas, sounds are synthesised and mazes are generated from a seed. Serve the folder (`python3 -m http.server`) and open it. The match results only reflect how these particular programs play this game; they say nothing about the general ability of the models. Licensed under GPL-3.0 with additional attribution terms under Section 7(b); see [LICENSE](LICENSE) and [ADDITIONAL_TERMS.md](ADDITIONAL_TERMS.md).
