import * as React from 'react';
import { Pressable, Text, TextInput, View } from 'react-native';
import AsyncStorage from '@react-native-async-storage/async-storage';
import { CryptoDigestAlgorithm, digestStringAsync, randomUUID } from 'expo-crypto';
import { useUnistyles } from 'react-native-unistyles';
import { workspaceCardActionSchema, workspaceKeepReceiptSchema, WORKSPACE_KEEP_CREATE_RPC, type WorkspaceCardAction } from '@slopus/happy-wire';
import { apiSocket } from '@/sync/apiSocket';
import { workspaceManagerRpcClient, WorkspaceManagerError } from '@/sync/workspaceManagement';
import { localMainStatus, localMainEvidence } from './workspaceLocalMainText';
import type { TestloopDotWork } from '@/sync/testloopDots';

const reasons:Record<string,string>={
    WORKSPACE_PROJECT_NOT_ENROLLED:'执行机 Owner 尚未登记此项目。',
    WORKSPACE_GRANT_NOT_ENROLLED:'这个派发授权尚未登记到项目。',
    WORKSPACE_GRANT_UNCONFIRMED:'原派发授权已变化或已失效，请项目 Owner 核实账号、机器、目录和授权。',
    WORKSPACE_AUTHORIZATION_CHANGED:'创建时的授权或项目策略已变化，请执行机 Owner 重新核对。',
    WORKSPACE_SCOPE_DENIED:'当前账号没有这个项目在目标机器上的 Owner 权限。',
    OWNER_AUTH_REQUIRED:'请使用执行机 Owner 的账号。',
    WORKSPACE_CREATION_BASE_UNCONFIRMED:'创建基线包含目标主干未确认的提交，请执行者核对并单独集成本单改动。',
    WORKSPACE_FOREIGN_HISTORY_UNCONFIRMED:'任务分支包含目标主干以外的合并历史，请执行者核实本单提交。',
    WORKSPACE_REPORT_FILES_RETAINED:'报告可能依赖本单的文件，请先把必要材料保存到工作区外。',
    WORKSPACE_DELIVERY_PERMISSION_DENIED:'此执行会话的只读权限未授权代码交付。',
    WORKSPACE_AUTOMATIC_DELIVERY_DISABLED:'项目 Owner 尚未配置自动交付的验收命令或合入授权。',
    WORKSPACE_RECLAIM_POLICY_REQUIRED:'执行机 Owner 需配置项目回收策略和占用检查服务。',
    WORKSPACE_OWNER_BACKGROUND_UNAVAILABLE:'执行机上的后台 Owner 暂时无法取得此项目的授权。',
    WORKSPACE_OWNER_OFFLINE:'执行机上的 Workspace Owner 离线。',
    WORKSPACE_RESULT_UNKNOWN:'执行机尚未确认操作结果。再次点同一操作可按原编号核对。',
    WORKSPACE_CONTROL_UNAVAILABLE:'执行机暂时无法向 Control 核实授权，请在连接恢复后重试原请求。',
    WORKSPACE_TASK_DISCARD_BINDING:'原创建、会话和唯一发送回执未能匹配，请原执行机 Owner 核实。',
    WORKSPACE_MANAGER_UNAVAILABLE:'执行机上的 Workspace Owner 未响应。',
    WORKSPACE_MACHINE_UNAVAILABLE:'已配对的执行机离线，或未提供此入口。',
    WORKSPACE_DELIVERY_TARGET_ADVANCED:'远端主干在交付期间变化。请 Owner 核对两侧提交后继续原交付。',
    WORKSPACE_DELIVERY_LOCAL_MAIN_BLOCKED:'本地主检出未满足交付条件，请核对下方回执。',
    WORKSPACE_DELIVERY_PUSH_REJECTED:'远端拒绝更新。请项目 Owner 核实目标分支推送或 PR 规则。',
    WORKSPACE_DELIVERY_TEST_FAILED:'集成验收失败，候选和原报告已保留。',
    WORKSPACE_INTEGRATION_CONFLICT:'候选和目标分支冲突，需执行者在原任务分支解决。',
    WORKSPACE_CREATION_EVIDENCE_REQUIRED:'缺少独立的原创建回执，请执行机 Owner 核实工作区登记。',
    WORKSPACE_REPORT_UNCONFIRMED:'工作区外尚未确认可读的原轮次报告。',
    WORKSPACE_UNSAVED_ARTIFACTS:'工作区含未提交内容，需执行者核对并只提交本单文件。',
};
function message(code:string) { return reasons[code] ?? code; }

export function DotWorkspaceCloseout({task,account,current,retryCreate,refresh,ownerReleased=false}:{
    task:TestloopDotWork;account:string;current:()=>boolean;retryCreate:()=>Promise<unknown>;refresh:()=>Promise<unknown>;ownerReleased?:boolean;
}) {
    const {theme:{colors}}=useUnistyles();
    const scope=task.workspaceCreation, target=task.workspaceCardTarget, execution=task.execution;
    const [feedback,setFeedback]=React.useState(''), [busy,setBusy]=React.useState(false);
    const [fullEvidence,setFullEvidence]=React.useState(false);
    const [projectForm,setProjectForm]=React.useState(false);
    const [project,setProject]=React.useState({root:'',remote:'origin',mainBranch:'main',remoteURL:''});
    const lock=React.useRef(false), alive=React.useRef(true), check=React.useRef(current);
    check.current=current;
    React.useEffect(()=>{alive.current=true;return ()=>{alive.current=false;};},[]);
    const active=()=>alive.current && check.current();
    const execute=async (work:()=>Promise<string>)=>{
        if (lock.current || !active()) return;
        lock.current=true;setBusy(true);setFeedback('');
        try {const text=await work();if(active()){setFeedback(text);await refresh();}}
        catch(error){if(active())setFeedback(message(error instanceof Error ? error.message : 'WORKSPACE_RESULT_UNKNOWN'));}
        finally {lock.current=false;if(active())setBusy(false);}
    };
    if (!scope && execution?.mode!=='worktree') return null;
    const label={color:colors.textSecondary,lineHeight:21};
    const button=(title:string,work:()=>Promise<string>)=><Pressable accessibilityRole="button" accessibilityLabel={title}
        disabled={busy} onPress={()=>void execute(work)} style={{minHeight:44,justifyContent:'center',alignSelf:'flex-start'}}>
        <Text style={{color:colors.textLink,fontWeight:'600'}}>{title}</Text></Pressable>;
    const wsID=async()=>digestStringAsync(CryptoDigestAlgorithm.SHA256,scope!.grantID+'\n'+scope!.createRequestID);
    const owner=()=>workspaceManagerRpcClient(scope!.machineID,active,(id,method,body)=>apiSocket.machineRPC(id,method,body));
    const uncreated=!!scope && !task.executionSessionId && !task.sendRequestID;
    const choice=task.requestedCloseout ?? execution?.closeoutChoice;
    const register=async()=>{
        if (!scope) throw Error('WORKSPACE_CREATION_EVIDENCE_REQUIRED');
        const receipt=await owner().admission({...scope,action:'register',choice:!projectForm && choice==='deliver'?'deliver':'reclaim',
            ...(projectForm ? {projectPolicy:project} : {})},await wsID()).catch(error=>{
                if(error instanceof Error && error.message==='WORKSPACE_PROJECT_NOT_ENROLLED' && active())setProjectForm(true);
                throw error;
            });
        if(projectForm && choice==='deliver') return '已登记安全回收。执行机 Owner 配置本项目的交付验收策略后可继续原创建，或选择创建并保留。';
        if(uncreated && active()) await retryCreate();
        return 'Owner 已登记 '+receipt.root+'，原创建请求可继续核对。';
    };
    const card=async(action:WorkspaceCardAction['action'])=>{
        if(!scope || !target) throw Error('WORKSPACE_CREATION_EVIDENCE_REQUIRED');
        if (action==='sync-local-main') {
            if (!execution?.deliveryOperationID) throw Error('WORKSPACE_DELIVERY_AUTHORIZATION_REQUIRED');
            await owner().closeout({...target,action,operationID:execution.deliveryOperationID},await wsID());
            return '已按原交付编号核对本地主干。';
        }
        const key='dot-workspace-action:'+JSON.stringify([account,scope,task.id]);
        const saved=await AsyncStorage.getItem(key);
        const input=saved ? workspaceCardActionSchema.parse(JSON.parse(saved)) : {...target,action,operationID:randomUUID()};
        if (JSON.stringify([input.machineID,input.grantID,input.projectID,input.createRequestID,input.task.queueID,input.directory,input.baseCommit])
            !== JSON.stringify([scope.machineID,scope.grantID,scope.projectID,scope.createRequestID,target.task.queueID,target.directory,target.baseCommit]))
            throw Error('WORKSPACE_SCOPE_CHANGED');
        if (!active()) throw Error('WORKSPACE_SCOPE_CHANGED');
        if(!saved)await AsyncStorage.setItem(key,JSON.stringify(input));
        try {await owner().closeout(input,await wsID());}
        catch(error){
            if(error instanceof WorkspaceManagerError && error.rejected) await AsyncStorage.removeItem(key);
            throw error;
        }
        await AsyncStorage.removeItem(key);
        return input.action==='retain-workspace' ? 'Owner 已确认保留工作区。' :
            input.action==='adopt-workspace' ? 'Owner 已按原创建和派发回执接管工作区。' : 'Owner 已受理，等待原收尾操作回执。';
    };
    const keepCreate=async()=>{
        const raw=await apiSocket.machineRPC(scope!.machineID,WORKSPACE_KEEP_CREATE_RPC,scope);
        if (raw && typeof raw==='object' && 'error' in raw) throw Error(String(raw.error));
        const held=workspaceKeepReceiptSchema.parse(raw);
        if (held.workspaceID!==await wsID() || held.grantID!==scope!.grantID || held.createRequestID!==scope!.createRequestID
            || held.machineID!==scope!.machineID || held.projectID!==scope!.projectID || !active()) throw Error('WORKSPACE_SCOPE_CHANGED');
        await retryCreate();
        return '执行机已保存创建并保留，正在核对原请求。';
    };
    const released=ownerReleased || !!(execution?.reclaimState==='released' && execution.reclaimOperationID);
    const confirmed=execution?.deliveryOperationID && ['merged','released'].includes(execution.deliveryPhase??'') && execution.mergedTarget;
    const registration=uncreated || !!target && !execution?.admissionPolicy;
    const missing=[!scope && '目标机器、项目或原 grant',!task.createRequestID && '原创建请求',
        !task.sendRequestID && '原发送回执',!task.queueID && '原队列身份',!task.executionSessionId && '原执行会话',
        !execution?.baseCommit && '创建基线'].filter(Boolean).join('、');
    return <View testID="dot-workspace-closeout" style={{gap:4}}>
        <Text selectable style={label}>交付 · {confirmed ? '已合入 '+execution.deliveryRemote+' '+execution.deliveryTarget+' '+execution.mergedTarget
            : execution?.releaseKind==='branch-retained' ? `已提交到本地分支（未合入主干 · 物理检出已释放${execution.retainedBranch ? ` · ${execution.retainedBranch}` : ''}）`
            : choice==='deliver' || execution?.deliveryPhase ? message(execution?.deliveryBlocker ?? execution?.reclaimReason ?? '等待项目验收及远端合入回执')
            : execution?.resultCommit && execution.baseCommit && execution.resultCommit !== execution.baseCommit && !execution.dirty ? '已提交到本地分支（未合入主干）'
            : choice==='reclaim' ? task.result ? '原执行报告可在本卡查看' : '等待原执行报告' : '未请求自动合入'}</Text>
        {(confirmed || execution?.localMain) && <Text selectable style={label}>本地主干 · {localMainStatus(execution?.localMain)}{localMainEvidence(execution?.localMain,fullEvidence)}</Text>}
        {(confirmed || execution?.localMain) && <View style={{flexDirection:'row',flexWrap:'wrap',columnGap:20}}>
            {confirmed && target && (!execution?.localMain || execution.localMain.state==='pending') && button('核对并同步本地主干',()=>card('sync-local-main'))}
            {execution?.localMain && <Pressable accessibilityRole="button" accessibilityState={{expanded:fullEvidence}} onPress={()=>setFullEvidence(v=>!v)}
                style={{minHeight:44,justifyContent:'center'}}><Text style={{color:colors.textLink}}>{fullEvidence?'收起 Git 回执':'查看完整 Git 回执'}</Text></Pressable>}
        </View>}
        {uncreated && <Text style={label}>工作区 · 等待原创建回执{task.reason || task.queueReason ? ' · '+message(task.reason??task.queueReason!) : ''}</Text>}
        {scope && !released && registration && (!uncreated || choice!=='keep') && <>
            {projectForm && <View style={{gap:4}}>
                <Text style={label}>执行机 Owner 可登记安全回收。请填写原派发授权中的仓库根和可信远端。</Text>
                {([['root','规范仓库根'],['remote','Git 远端名称'],['mainBranch','目标分支'],['remoteURL','可信远端 URL']] as const).map(([name,title])=>
                    <TextInput key={name} accessibilityLabel={title} placeholder={title} autoCapitalize="none" autoCorrect={false} value={project[name]}
                        onChangeText={v=>setProject(p=>({...p,[name]:v}))} style={{color:colors.text,minHeight:44,borderBottomWidth:1,borderColor:colors.divider}}/>)}
            </View>}
            {button(projectForm?'确认登记此项目':'登记此项目的派发授权',register)}
        </>}
        {uncreated && <>
            {button('核对并继续原创建',async()=>{await retryCreate();return '已按原创建请求核对。';})}
            {choice!=='keep' && button('创建并保留',keepCreate)}
        </>}
        {target && !released && <>
            {!execution?.admissionPolicy && button('按原派发回执接管',()=>card('adopt-workspace'))}
            {execution?.admissionPolicy && button('继续当前收尾步骤',()=>card('retry-closeout'))}
            {!execution?.closeoutHeld && (choice!=='keep' || !!execution?.admissionPolicy) && button('保留工作区',()=>card('retain-workspace'))}
        </>}
        {!uncreated && !target && !released && ['completed','failed','canceled'].includes(task.status) &&
            <Text style={label}>待核实 · {missing || '创建与发送回执的唯一绑定'}。请由原执行机 Owner 查证。</Text>}
        {!!feedback && <Text selectable accessibilityLiveRegion="polite" style={label}>{feedback}</Text>}
    </View>;
}
