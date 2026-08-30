# dsh-cron-manager

定时任务管理插件，用于管理系统 cron 任务。

## 功能

- 列出所有 cron 任务
- 添加新的定时任务
- 删除/启用/禁用任务
- 查看执行日志
- Cron 表达式解析

## 安装

```bash
# 在 DSH 中安装
dsh plugin install dsh-cron-manager
```

## 使用

### 工具

- `cron_list` - 列出所有 cron 任务
- `cron_add` - 添加 cron 任务
- `cron_remove` - 删除 cron 任务
- `cron_enable` - 启用/禁用 cron 任务
- `cron_logs` - 查看执行日志

### 命令

```
/cron list          # 列出所有任务
/cron add <cron> <command>  # 添加任务
/cron remove <command>     # 删除任务
/cron enable <command>     # 启用任务
/cron disable <command>    # 禁用任务
```

## 配置

| 配置项 | 类型 | 默认值 | 说明 |
|--------|------|--------|------|
| enabled | boolean | true | 是否启用插件 |
| shell | string | /bin/bash | Shell 路径 |
| logFile | string | .cron-logs.json | 日志文件路径 |

## 示例

### 添加任务

```bash
# 每天凌晨 3 点执行备份
/cron add "0 3 * * *" "/path/to/backup.sh"

# 每 5 分钟执行清理
/cron add "*/5 * * * *" "/path/to/cleanup.sh"
```

### 查看任务

```bash
/cron list
```

## 注意事项

- 需要系统支持 crontab
- 某些操作可能需要 root 权限
- 日志文件默认保存在插件目录下