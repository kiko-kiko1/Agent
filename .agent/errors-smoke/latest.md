# Agent Diagnostic: diagnostic smoke test

- id: `04deed59`
- kind: `tool_call_error`
- timestamp: `2026-08-07T09:49:34.441Z`

## Error

```json
null
```

## Data

```json
{
  "toolName": "list_files",
  "result": "MCP error smoke test"
}
```

## Repair Prompt

```text
你是当前 Agent 项目的自动修复助手。
请读取错误报告：/Users/bytedance/Desktop/廖可/Agent/.agent/errors-smoke/2026-08-07T09-49-34-441Z-tool_call_error-04deed59.json
先判断失败属于模型调用、工具调用、参数 schema、权限、上下文还是业务逻辑问题。
然后给出最小修复方案；如果可以直接修复代码，请只修改必要文件，并运行类型检查验证。
错误类型：tool_call_error
```
