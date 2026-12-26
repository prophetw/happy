# AGY 会话恢复

优先使用 `happy resume <Happy 会话 ID>`。Happy 从元数据读取
`agyAcpSessionId` 与已经确认的 `agyAcpPermissionMode`。普通 daemon
恢复先向 Relay 核对会话归属和最新权限。直接使用原生 ID 时，需通过
`happy agy --resume <ACP ID> --permission-mode <原权限>` 指明原权限。

`buildResumeLaunch` 生成 ACP 启动参数。运行器用 `session/load` 加载原生
会话，在新输入送达前重新应用权限、模型和可用的思考档位。加载期间的历史输出
不进入新轮次。只保留旧协议标识的会话不支持恢复，请新建会话。历史数据保留。

受管任务空闲时，Worker 与 daemon 核对输入序号、终态回执和进程归属。
已确认原生会话保存且工具、审批和输入均已处理完毕后，才允许自动休眠。
唤醒重新检查原任务绑定、原生 ID 和追加能力，沿用原 Happy 会话和投递游标。
手动休眠明确允许新上下文时，缺少检查点可以带提示重新开始。详见
[任务休眠](dot-parallel-tasks.md) 和 [AGY 协议](agy-engines.md)。
