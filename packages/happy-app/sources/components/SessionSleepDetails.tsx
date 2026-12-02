import React from 'react';
import { projectSessionSleep, type SessionSleep, type SessionSleepBlock } from '@slopus/happy-wire';
import { Item } from '@/components/Item';
import { ItemGroup } from '@/components/ItemGroup';
import { getCurrentLanguage } from '@/text';
import type { Session } from '@/sync/storageTypes';

const reasons: Record<SessionSleep['reason'], [string, string]> = {
    'background-session': ['Background session', '普通后台会话'],
    'managed-task': ['Managed task', '托管任务'],
    terminal: ['Interactive terminal', '交互终端'],
    'derived-session': ['Fork or side chat', '分叉会话或旁聊'],
    'managed-policy': ['Launch outside the idle sleep policy', '启动方式不适用'],
    'unsupported-host': ['Host process checks unavailable', '宿主机无法核验进程'],
    'unsupported-executor': ['Native resume unavailable for this mode', '此模式尚未支持原生续办'],
    'custom-launch': ['Session-specific launch environment', '使用会话专有启动环境'],
    disabled: ['Automatic sleep is disabled', '已关闭自动休眠'],
};

const blocks: Record<SessionSleepBlock, [string, string]> = {
    'awaiting-completed-turn': ['Waiting for a completed turn', '等待轮次完成'],
    'pending-input': ['Pending input', '还有待处理输入'],
    'pending-approval': ['Awaiting approval or an answer', '等待审批或回答'],
    'native-work': ['Executor activity', '执行器还有活动'],
    'unconfirmed-output': ['Waiting for saved output', '等待确认输出已保存'],
    'relay-checkpoint': ['Relay checkpoint unconfirmed', 'Relay 检查点待确认'],
    'native-session-unavailable': ['Native checkpoint unavailable', '原生检查点不可用'],
    'background-process': ['Background process is still present', '后台进程仍在'],
    'process-check-unavailable': ['Process check unavailable', '进程探测未能完成'],
    'handoff-declined': ['Daemon declined the handoff', 'daemon 拒绝交接'],
};

export function SessionSleepDetails({ session }: { session: Pick<Session, 'metadata' | 'active' | 'agentState'> }) {
    const language = getCurrentLanguage();
    const zh = language === 'zh-Hans' || language === 'zh-Hant';
    const label = (en: string, cn: string) => zh ? cn : en;
    const unknown = label('Unknown', '未知');
    const timestamp = (time: number | undefined) => time ? new Date(time).toLocaleString(language) : unknown;
    const summary = projectSessionSleep(session.metadata ?? {}, {
        active: session.active, waitingForPermission: Object.keys(session.agentState?.requests ?? {}).length > 0,
    });
    const phase = {
        unknown,
        inactive: label('Inactive', '已结束'),
        unavailable: label('Unavailable', '不适用'),
        handoff: label('Waiting for the old process to exit', '等待旧进程退出确认'),
        sleeping: label('Asleep', '已休眠'),
        awake: label('Resumed', '已唤醒'),
        monitoring: label('Monitoring', '监测中'),
    }[summary.phase];
    return (
        <ItemGroup title={label('Idle sleep', '空闲休眠')}>
            <Item title={label('State', '状态')} subtitle={phase} showChevron={false} />
            {'applicable' in summary && <>
                <Item title={label('Applicability', '适用性')} showChevron={false}
                    subtitle={label(...reasons[summary.reason])} />
                {summary.applicable && <>
                    <Item title={label('Idle threshold', '空闲阈值')} showChevron={false}
                        subtitle={summary.idleMs ? new Intl.NumberFormat(language, {
                            style: 'unit', unit: summary.idleMs % 60_000 === 0 ? 'minute' : 'second',
                        }).format(summary.idleMs / (summary.idleMs % 60_000 === 0 ? 60_000 : 1000)) : unknown} />
                    <Item title={label('Idle since', '空闲起算')} subtitle={timestamp(summary.idleSince)} showChevron={false} />
                    <Item title={label('Expected sleep', '预计休眠')} subtitle={timestamp(summary.dueAt)} showChevron={false} />
                    <Item title={label('Last check', '最近探测')} subtitle={timestamp(summary.probedAt)} showChevron={false} />
                    {summary.block && <Item title={label('Current blocker', '当前阻塞')}
                        subtitle={label(...blocks[summary.block])} showChevron={false} />}
                    <Item title={label('Last sleep', '最近休眠')} subtitle={timestamp(summary.sleepingAt)} showChevron={false} />
                    <Item title={label('Last wake', '最近唤醒')} subtitle={timestamp(summary.wokeAt)} showChevron={false} />
                </>}
            </>}
        </ItemGroup>
    );
}
