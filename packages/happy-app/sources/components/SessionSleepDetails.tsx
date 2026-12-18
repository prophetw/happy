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

type ProcessBlock = NonNullable<SessionSleep['processBlock']>;
const processReasons: Record<ProcessBlock['reason'], [string, string]> = {
    'runner-group': ['Another process is in the session group', '会话进程组中仍有其他进程'],
    'detached-task-process': ['A related process is running outside the group', '会话进程组外仍有关联进程'],
    'helper-active': ['A helper still has child processes', '辅助进程仍有子进程'],
    'transport-owner': ['Cannot verify backend ownership', '无法确认后端进程归属'],
    'app-server-owner': ['Cannot verify the app server or its helper', '无法确认执行器服务或辅助进程归属'],
    'app-server-changed': ['The app server changed during the check', '探测期间执行器服务发生变化'],
    'identity-changed': ['Process identity changed during the check', '探测期间进程身份发生变化'],
    'transport-missing': ['Expected backend was not found', '未找到预期的后端进程'],
    'process-read': ['Process information could not be read', '无法读取进程信息'],
    'process-limit': ['Could not verify the full process scan', '无法完成进程范围核验'],
    unsupported: ['Process checks are unavailable on this host', '当前主机不支持进程探测'],
    unverified: ['Process status could not be verified', '进程状态未能核实'],
};

function BlockedTime({ since, zh }: { since: number; zh: boolean }) {
    const [now, setNow] = React.useState(Date.now);
    React.useEffect(() => {
        const timer = setInterval(() => setNow(Date.now()), 1000);
        return () => clearInterval(timer);
    }, []);
    const seconds = Math.max(0, Math.floor((now - since) / 1000));
    const minutes = Math.floor(seconds / 60);
    return <Item title={zh ? '已阻塞' : 'Blocked for'} showChevron={false}
        subtitle={zh ? `${minutes} 分 ${seconds % 60} 秒` : `${minutes}m ${seconds % 60}s`} />;
}

export function SessionSleepDetails({ session }: { session: Pick<Session, 'metadata' | 'active' | 'agentState'> }) {
    const language = getCurrentLanguage();
    const zh = language === 'zh-Hans' || language === 'zh-Hant';
    const label = (en: string, cn: string) => zh ? cn : en;
    const unknown = label('Unknown', '未知');
    const timestamp = (time: number | undefined) => time ? new Date(time).toLocaleString(language) : unknown;
    const summary = projectSessionSleep(session.metadata ?? {}, {
        active: session.active, waitingForPermission: Object.keys(session.agentState?.requests ?? {}).length > 0,
    });
    const monitoring = summary.phase === 'awake' || summary.phase === 'monitoring';
    const block = monitoring && 'block' in summary ? summary.block : undefined;
    const processCheck = block === 'background-process' || block === 'process-check-unavailable';
    const detail = processCheck && 'processBlock' in summary ? summary.processBlock : undefined;
    const processInfo = detail?.process;
    const phase = {
        unknown,
        inactive: label('Inactive', '已结束'),
        unavailable: label('Unavailable', '不适用'),
        handoff: label('Waiting for the old process to exit', '等待旧进程退出确认'),
        sleeping: label('Asleep', '已休眠'),
        awake: label('Resumed', '已唤醒'),
        monitoring: label('Monitoring', '监测中'),
    }[summary.phase];
    const sleepMeta = session.metadata?.sleep;
    const releaseLabel = sleepMeta?.releaseState === 'released'
        ? label('Released', '已释放')
        : sleepMeta?.releaseState === 'releasing'
            ? label('Releasing (exit pending)', '释放中（等待进程退出）')
            : sleepMeta?.releaseState === 'pending-offline'
                ? label('Pending (host offline)', '宿主机离线，待上线释放')
                : sleepMeta?.releaseState === 'failed'
                    ? label('Unconfirmed (retry available)', '未确认（可重试释放）')
                    : undefined;
    const continuityLabel = sleepMeta?.nativeContinuity === 'fresh-context'
        ? label('Fresh native context on wake (history kept)', '唤醒时开启新原生上下文（保留聊天历史）')
        : sleepMeta?.nativeContinuity === 'native'
            ? label('Resume native thread', '原生线程续接')
            : undefined;
    return (
        <ItemGroup title={label('Idle sleep', '空闲休眠')}>
            <Item title={label('State', '状态')} subtitle={phase} showChevron={false} />
            {sleepMeta?.manual && (
                <Item title={label('Sleep mode', '休眠方式')} subtitle={label('Manual sleep', '手动休眠')} showChevron={false} />
            )}
            {releaseLabel && (
                <Item title={label('Process release', '资源释放进度')} subtitle={releaseLabel} showChevron={false} />
            )}
            {sleepMeta?.releaseError && (
                <Item title={label('Release note', '释放说明')} subtitle={sleepMeta.releaseError} showChevron={false} />
            )}
            {continuityLabel && (
                <Item title={label('Wake continuity', '唤醒续接方式')} subtitle={continuityLabel} showChevron={false} />
            )}
            {sleepMeta?.interrupted && (
                <Item title={label('Interruption', '中断记录')} subtitle={label('Previous active turn was interrupted by manual sleep', '手动休眠已中断上次执行，唤醒不会重放旧请求')} showChevron={false} />
            )}
            {'applicable' in summary && <>
                <Item title={label('Applicability', '适用性')} showChevron={false}
                    subtitle={label(...reasons[summary.reason])} />
                {summary.applicable && <>
                    <Item title={label('Idle threshold', '空闲阈值')} showChevron={false}
                        subtitle={summary.idleMs ? new Intl.NumberFormat(language, {
                            style: 'unit', unit: summary.idleMs % 60_000 === 0 ? 'minute' : 'second',
                        }).format(summary.idleMs / (summary.idleMs % 60_000 === 0 ? 60_000 : 1000)) : unknown} />
                    <Item title={label('Idle since', '空闲起算')} subtitle={timestamp(summary.idleSince)} showChevron={false} />
                    {monitoring && !block && <Item title={label('Expected sleep', '预计休眠')}
                        subtitle={timestamp(summary.dueAt)} showChevron={false} />}
                    {block && <>
                        <Item title={label('Current blocker', '当前阻塞')}
                            subtitle={detail ? label(...processReasons[detail.reason]) : label(...blocks[block])} showChevron={false} />
                        {processCheck && <Item title={label('Process at last check', '探测时的进程')} showChevron={false}
                            subtitle={processInfo
                                ? `${processInfo.name === 'other' ? label('Name unavailable', '名称未知') : processInfo.name} · PID ${processInfo.pid}`
                                : label('No verified process information', '未取得可核实的进程信息')} />}
                        <Item title={label('Blocked since', '阻塞开始')} subtitle={timestamp(summary.blockedSince)} showChevron={false} />
                        {summary.blockedSince && <BlockedTime since={summary.blockedSince} zh={zh} />}
                    </>}
                    <Item title={label('Last check', '最近探测')} subtitle={timestamp(summary.probedAt)} showChevron={false} />
                    {block && <Item title={label('Next retry', '下次重试')} showChevron={false}
                        subtitle={timestamp(summary.retryAt ?? (summary.idleSince && summary.probedAt ? summary.dueAt : undefined))} />}
                    <Item title={label('Last sleep', '最近休眠')} subtitle={timestamp(summary.sleepingAt)} showChevron={false} />
                    <Item title={label('Last wake', '最近唤醒')} subtitle={timestamp(summary.wokeAt)} showChevron={false} />
                </>}
            </>}
        </ItemGroup>
    );
}
