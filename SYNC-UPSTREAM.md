# 同步上游更新

本仓库是 [liguobao/ds-harness-remote](https://github.com/liguobao/ds-harness-remote) 的 fork，在其上增加了「跨端模型借出/借用」功能（见 [docs/model-sharing.md](docs/model-sharing.md)）。

本文件说明如何持续把上游的新提交合进来。

## 远程配置

```bash
git remote -v
# origin    https://github.com/<你的用户名>/ds-harness-remote.git   ← 你的 fork
# upstream  https://github.com/liguobao/ds-harness-remote.git        ← 原仓库
```

首次克隆后如果缺少 `upstream`：

```bash
git remote add upstream https://github.com/liguobao/ds-harness-remote.git
```

## 日常同步流程

```bash
# 1. 拉取上游最新提交与标签
git fetch upstream --tags

# 2. 确认当前在自己的功能分支上
git checkout feature/model-sharing

# 3. 合并上游 main
git merge upstream/main

# 4. 解决冲突（通常只在标记块内，见下）

# 5. 重新构建并验证
pnpm install --frozen-lockfile
pnpm --filter './packages/**' -r build
cd packages/plugin && pnpm exec tsc -p tsconfig.json --noEmit && cd ../..
node scripts/verify-dsh-plugin.mjs

# 6. 推送到自己的 fork
git push origin feature/model-sharing
```

## 冲突处理

自定义改动全部用成对标记包裹：

```ts
// [model-sharing] BEGIN
... 自定义代码 ...
// [model-sharing] END
```

上游更新触及同一文件时，冲突几乎都落在这些块内或其紧邻位置。处理原则：

1. **标记块内的冲突**：保留自定义逻辑，同时吸收上游的签名变化（例如某个函数多了参数，就把新参数补进调用）。
2. **标记块外的冲突**：以上游为准，不要把自己没标记的改动混进去。
3. **构造参数变化**：`RpcRouter` 与 `HostPluginRuntime` 的自定义参数都加在参数列表**末尾**，上游若也追加参数，注意保持顺序正确。

改完后务必跑上面第 5 步的构建与类型检查——上游若调整了 `@deepseek-ai/dsh-llm` 的接口（`LlmAdapter`、`StreamChunk`、`ImageRequestTarget` 等），这里最容易报错。

## 已改动文件清单

同步后可用下面命令查看自己相对上游的全部改动：

```bash
git diff upstream/main --stat
```

预期只有这些文件（外加 `packages/plugin/src/model-share/` 新目录与测试）：

```text
packages/plugin/src/cli.ts
packages/plugin/src/client-runtime.ts
packages/plugin/src/config.ts
packages/plugin/src/index.ts
packages/plugin/src/rpc-router.ts
packages/plugin/src/service.ts
packages/plugin/src/model-share/*          (新增)
packages/plugin/tests/model-share.test.ts  (新增)
docs/model-sharing.md                      (新增)
SYNC-UPSTREAM.md                           (新增)
packages/plugin/dist/index.js              (构建产物)
```

如果出现清单之外的文件，说明有改动漏了标记，建议先查清楚再推送。

## 注意

- `packages/plugin/dist/` 下的产物是提交进仓库的（上游约定），所以每次改动源码后都要重新构建并一起提交。
- 上游的 `README.md` 是原作者的，本仓库不覆盖它；自定义文档都放在 `docs/` 与根目录的独立文件名下。
- 上游的 `AGENTS.md` 描述的是原仓库的开发约定，本仓库沿用，不要删除。
