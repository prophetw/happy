import * as React from 'react';
import { Platform, Text } from 'react-native';
import { useUnistyles } from 'react-native-unistyles';
import { useAuth } from '@/auth/AuthContext';
import { apiSocket } from '@/sync/apiSocket';
import { getServerUrl } from '@/sync/serverConfig';
import { sync } from '@/sync/sync';
import { WorkspaceManagerError, workspaceManagerClient, workspaceManagerRpcClient } from '@/sync/workspaceManagement';
import { t } from '@/text';
import type { WorkspaceItem } from '@slopus/happy-wire';
import { WorkspaceReclaimNotice } from './WorkspaceReclaimNotice';

export function DotTaskReclaimNotice({ projectID, requestID, machineID, directory, released, state, reason, open, onReleased }: {
    projectID: string; requestID: string; machineID?: string; directory: string; released: boolean;
    state?: string; reason?: string; open: () => void; onReleased: () => void;
}) {
    const {credentials,isAuthenticated}=useAuth();
    const {theme}=useUnistyles();
    const server=getServerUrl(), token=credentials?.token, secret=credentials?.secret;
    const target=JSON.stringify([server,projectID,requestID,machineID,directory]);
    const current=React.useCallback(()=>!!token && isAuthenticated && server===getServerUrl()
        && token===sync.getCredentials()?.token && secret===sync.getCredentials()?.secret,[token,secret,isAuthenticated,server]);
    const client=React.useMemo(()=>machineID
        ? workspaceManagerRpcClient(machineID,current,(id,method,request)=>apiSocket.machineRPC(id,method,request))
        : Platform.OS==='web' ? workspaceManagerClient(token??'',current) : undefined,[machineID,current,token]);
    const [sending,setSending]=React.useState(false);
    const [feedback,setFeedback]=React.useState<{target:string;client:typeof client;error?:string;uncertain?:boolean}>();
    const [attempt,setAttempt]=React.useState(0);
    const [checked,save]=React.useState<{target:string;client:typeof client;attempt:number;item?:WorkspaceItem;machineID?:string}>();
    React.useEffect(()=>{
        let waiting=true;
        const read=async()=>{
            if(!client || !current()) return;
            const catalog=await client.catalog();
            if (!catalog.projects.some(project=>project.id===projectID) || (machineID && catalog.machineID!==machineID)) return;
            const scope={machineID:catalog.machineID,projectID,action:'delivery-inventory' as const,requestID,guidance:true,reclaim:true as const};
            for (const view of (released?['released']:['pending','released']) as ('pending'|'released')[]) {
                const page=await client.inventory({...scope,view,limit:2});
                const choices=page.items.filter(item=>item.directory===directory && item.tasks.some(task=>task.requestID===requestID));
                if (choices.length===1) return {item:choices[0],machineID:catalog.machineID};
                if (choices.length>1) return;
            }
        };
        const saveItem=(result?: {item:WorkspaceItem;machineID:string})=>{if(waiting)save({target,client,attempt,...result});};
        void read().then(saveItem,()=>saveItem());
        return ()=>{waiting=false;};
    },[client,current,projectID,requestID,machineID,directory,released,target,attempt]);
    const matching=checked?.target===target && checked.client===client ? checked : undefined;
    const checking=matching?.attempt!==attempt;
    const item=matching?.item;
    const confirmedRelease=item?.state==='retired' && item.delivery?.directory==='missing' && item.delivery.registration==='missing'
        && (item.reclaimRequest?.state==='released' || item.lastOperation?.state==='removed' && !!item.lastOperation.retainedRef);
    React.useEffect(()=>{
        if(confirmedRelease && current()) onReleased();
    },[confirmedRelease,current,onReleased]);
    const refresh=()=>setAttempt(value=>value+1);
    React.useEffect(()=>{
        const inProgress=item?.reclaimRequest && ['waiting','archiving','closing'].includes(item.reclaimRequest.state);
        if(checking || sending) return;
        if(!inProgress && (!matching || released || !item || item.state==='retired'
            || (state!=='waiting' && !item.reasons.some(value=>value.startsWith('automatic_reclaim:waiting:')))))return;
        const timer=setTimeout(refresh,10_000);
        return ()=>clearTimeout(timer);
    },[item,matching,released,state,checking,sending]);
    const reclaimMachine=matching?.machineID;
    const reclaim=item?.canRequestReclaim && reclaimMachine && client ? async()=>{
        if(sending||checking||!current())return;
        setSending(true);
        setFeedback(undefined);
        try {
            const progress=await client.reclaim({machineID:reclaimMachine,projectID,workspaceID:item.id});
            if(current()) save({target,client,attempt,machineID:reclaimMachine,item:{...item,reclaimRequest:progress,canRequestReclaim:false}});
        } catch (error) {
            if(current()) setFeedback(error instanceof WorkspaceManagerError && error.rejected
                ? {target,client,error:error.message} : {target,client,uncertain:true});
            refresh();
        } finally {setSending(false);}
    }:undefined;
    const fallback={state:released?'retired':'active',tasks:[],reasons:state?[['automatic_reclaim',state,reason??''].join(':')]:[]};
    const response=feedback?.target===target && feedback?.client===client && !item?.reclaimRequest ? feedback : undefined;
    return <>
        <WorkspaceReclaimNotice error={response?.error} item={matching?.item??fallback} open={open} reclaim={reclaim}
            recheck={released?undefined:refresh} busy={sending||!released && checking}/>
        {response?.uncertain && <Text accessibilityLiveRegion="polite" style={{color:theme.colors.textSecondary}}>
            {t('workspaces.guidance.requestUnknown')}
        </Text>}
        {!released && (!matching || !matching.item) && <Text accessibilityLiveRegion="polite" style={{color:theme.colors.textSecondary}}>
            {t(matching?'workspaces.guidance.unavailable':'workspaces.guidance.activeCheck')}
        </Text>}
    </>;
}
