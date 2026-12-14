// Real Dot panel, snapshot parser and refresh hook. The only transport is synthetic.
import assert from 'node:assert/strict';
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
const app = fileURLToPath(new URL('../', import.meta.url));
const arg = name => process.argv.includes(name) ? process.argv[process.argv.indexOf(name) + 1] : undefined;
const workspaceId = '11111111-1111-4111-8111-111111111111', dotId = '22222222-2222-4222-8222-222222222222';
const taskId = '33333333-3333-4333-8333-333333333333';

async function fixturePage() {
    const { build } = await import('esbuild');
    const mocks = {
        '@react-navigation/native': `import { useEffect } from 'react'; export const useFocusEffect = cb => useEffect(cb, [cb]);`,
        'expo-crypto': `let id=0; export const randomUUID=()=>'55555555-5555-4555-8555-'+String(++id).padStart(12,'0');`,
        'expo-router': `export const useRouter=()=>({});`,
        'react-native-safe-area-context': `export {View as SafeAreaView} from 'react-native'; export const SafeAreaProvider=({children})=>children;`,
        'react-native-unistyles': `import { lightTheme } from '@/theme'; export const useUnistyles=()=>({theme:lightTheme});`,
        '@/sync/sync': `export const sync={ensureSessionReady:async()=>{},getCredentials:()=>({token:'fixture'}),encryption:{anonID:'fixture'}};`,
        '@/auth/AuthContext': `export const useAuth=()=>({credentials:{token:'fixture'},isAuthenticated:true});`,
        '@/sync/serverConfig': `export const getServerUrl=()=>'https://fixture.invalid';`,
        '@/hooks/useSessionVisibility': `export const useSessionVisibility=()=>{};`,
        '@/hooks/useNavigateToSession': `export const useNavigateToSession=()=>()=>{};`,
        '@/modal': `export const Modal={};`,
        '@/text': `export const t=key=>key;`,
        '@/sync/storage': `
            const sessions={workspace:{id:'workspace',active:true,metadata:{testloopDots:{schemaVersion:1,kind:'workspace',workspaceId:'${workspaceId}'}}}};
            export const storage={getState:()=>({sessions})}, useSessionMessages=()=>({messages:[],isLoaded:true}),
                useAppIsActive=()=>true, useRealtimeStatus=()=>'connected', useSocketStatus=()=>({status:'connected'}),
                useMachine=()=>null, useSession=()=>null;`,
        '@/sync/ops': `export const sessionArchiveTestloopDot=fail,sessionUpdateDotIdentity=fail;`,
        '@/sync/dotObservation': `export const observationError=fail;`,
        '@/sync/dotMemoryEdit': `export const dotMemoryEditError=fail,dotMemoryEditRejected=fail,dotMemoryValueBytes=fail,
            DOT_MEMORY_VALUE_MAX_BYTES=100,readDotMemoryTombstone=fail,requestDotMemoryEdit=fail;`,
        '@/sync/dotsWorkspaceCommand': `export const loadDotsWorkspaceCommandStates=async()=>[],loadReconciledDotArchives=async()=>[],
            loadAbandonedDotsCommandIds=async()=>new Set(),subscribeDotsWorkspaceCommand=()=>()=>{},
            discardDotsWorkspaceCommand=fail,isPreEnqueueDotsRejection=()=>false,saveReconciledDotArchive=fail,
            isTerminalDotsWorkspaceResult=fail,readDotsWorkspaceCommandReceipt=fail,requestDotsWorkspaceCommand=fail,
            requestDotWorkAction=fail,saveDotsWorkspaceCommand=fail,settleDotsWorkspaceCommand=fail;`,
        './DotWorkSupplement': `export const canSupplement=()=>false,DotWorkSupplement=()=>null;`,
        '@/components/markdown/MarkdownView': `export const MarkdownView=({markdown})=><p>{markdown}</p>;`,
        './apiSocket': `
            const fixture=window.fixture={stage:0,calls:[],violations:[]};
            export const apiSocket={sessionRPC: async (session,method,req)=>{
                const {stage,calls}=fixture;
                calls.push({stage,action:req.action,at:Date.now(),selection:req.workView?.taskId});
                if(session!=='workspace'||method!=='testloop-dots-read'||req.dotId!=='${dotId}'||req.workspaceId!=='${workspaceId}')fail();
                if(req.action==='work-report'){
                    if(stage<3||req.taskId!=='${taskId}'||req.dotSessionId!=='dot')fail();
                    return {...req,ok:true,report:{status:'ready',markdown:'原轮次完整报告',truncated:false}};
                }
                if(req.action!=='inspect'||(stage && req.workView?.taskId!=='${taskId}'))fail();
                const settled=stage>=3;
                const task={id:'${taskId}',title:'同批工作甲',kind:'delegate',status:settled?'completed':'running',
                    statusLabel:settled?'执行已结束，待验收':'执行中',workSection:settled?'history':'current',needsReview:settled,
                    instruction:'检查工作台刷新',projectID:null,goalPhase:null,steps:[],runId:null,businessVerification:'unverified',
                    sendRequestID:'original-send',turnID:'original-turn',executionSessionId:'original-session',executionOutcome:null,
                    timing:{admittedAt:0,resourceAt:720,startedAt:7790,endedAt:1224810,...(stage===4?{deliveredAt:1234810}:{})},
                    recovery:stage===1?'已记录执行终态，系统仍在收集原轮次的结果。':null,reason:settled?null:'CONTROL_TIMEOUT',
                    nextWakeAt:null,notificationRetryAt:stage===3?new Date().toISOString():null,
                    finishedAt:settled?new Date().toISOString():null,result:null,resultTruncated:false};
                const other={...task,id:'44444444-4444-4444-8444-444444444444',title:'同批工作乙',status:'completed',
                    turnID:'second-turn',sendRequestID:'second-send',executionSessionId:'second-session',
                    statusLabel:'已完成',recovery:null,reason:null,workSection:'history',notificationRetryAt:null};
                return {schemaVersion:1,workspaceId:req.workspaceId,requestId:req.requestId,revision:1,ok:true,
                    dots:[{id:req.dotId,name:'样例',instruction:'',sessionId:'dot',status:'active'}],
                    workbench:{schemaVersion:1,revision:1,recordRevision:[1,2,1,3,4][stage],asOf:new Date().toISOString(),
                        dots:[{id:req.dotId,available:true,taskTotal:2,tasks:[task,other]}],
                        detail:{dotId:req.dotId,taskTotal:2,tasks:settled?[]:[task],memory:null,
                            workView:{currentTotal:settled?0:1,attentionTotal:0,historyTotal:settled?2:1},
                            selectedTask:req.workView?.taskId?task:undefined}}};
            }};`,
    };
    for (const name of ['DotRecoveryNotice','DotAboutPanel','DotTaskReclaimNotice','DotWorkspaceCloseout','DotWorkDiscard',
        'DotsConnectionsPanel','DotMemoryToolHint','DotObservationPanel','DotTodoPanel']) mocks['./'+name]=`export const ${name}=()=>null;`;
    const bundle = await build({
        stdin: { resolveDir:app, loader:'tsx', contents:`
            import {createRoot} from 'react-dom/client';
            import {DotSessionContent} from './sources/components/dots/DotSessionContent';
            createRoot(document.getElementById('root')).render(<DotSessionContent session={{id:'dot',presence:'online'}} active
                metadata={{schemaVersion:1,kind:'dot',workspaceId:'${workspaceId}',workspaceSessionId:'workspace',dotId:'${dotId}'}}>
                {()=>null}</DotSessionContent>);` },
        bundle:true, write:false, platform:'browser', format:'iife', jsx:'automatic',
        define:{__DEV__:'false','process.env.NODE_ENV':'"production"'},
        alias:{'react-native':'react-native-web','@':path.join(app,'sources')},
        plugins:[{name:'isolate',setup(b){
            b.onResolve({filter:/.*/},({path})=>Object.hasOwn(mocks,path)?{path,namespace:'mock'}:undefined);
            b.onLoad({filter:/.*/,namespace:'mock'},({path})=>({loader:'tsx',resolveDir:app,contents:
                `function fail(){window.fixture.violations.push('unexpected_action');throw Error('unexpected_action')}\n`+mocks[path]}));
        }}],
    });
    return `<!doctype html><html><head><meta charset="utf-8"><title>Dot work refresh fixture</title>
        <style>body,#root{height:100vh;margin:0;display:flex;flex-direction:column}</style></head>
        <body><div id="root"></div><script>${bundle.outputFiles[0].text.replace(/<\/script/gi,'<\\/script')}</script></body></html>`;
}

const html = arg('--page') ? await readFile(arg('--page'),'utf8') : await fixturePage();
assert(html.includes('<title>Dot work refresh fixture</title>'));
if (arg('--export')) await writeFile(arg('--export'),html,{flag:'wx'});
if (arg('--export') || process.argv.includes('--check')) process.exit(0);
const { chromium } = await import('playwright');
const browser = process.env.CDP_URL ? await chromium.connectOverCDP(process.env.CDP_URL) : await chromium.launch({headless:true});
const errors = [];
try {
    const artifacts=path.resolve(app,'../../.e2e-artifacts/dot-work-refresh-'+Date.now());
    await mkdir(artifacts,{recursive:true});
    const context=await browser.newContext({viewport:{width:420,height:860},serviceWorkers:'block'});
    try {
        await context.route('**/*',route=>{errors.push('unexpected network');return route.abort()});
        const page=await context.newPage();
        page.on('pageerror',e=>errors.push(e.message));
        page.on('console',m=>{if(m.type()==='error')errors.push(m.text())});
        page.on('response',r=>{if(r.status()>=400)errors.push('HTTP '+r.status())});
        page.setDefaultTimeout(5000);
        await page.clock.install();
        await page.setContent(html);
        await page.getByRole('tab',{name:'工作',exact:true}).click();
        await page.getByTestId('dot-work-task-'+taskId).click();
        const visible = async label => page.getByText(label,{exact:false}).last().waitFor({state:'visible'});
        await visible('本轮结束后显示完整回报');
        const advance = async stage => {
            await page.evaluate(value=>{window.fixture.stage=value},stage);
            await page.clock.fastForward(5000);
        };
        await advance(1);
        await visible('执行已结束，等待收齐结果');
        await visible('回传至 Dot 未知');
        await advance(2);
        await visible('工作状态可能已过期');
        await visible('执行已结束，等待收齐结果');
        await page.screenshot({path:path.join(artifacts,'collecting.png')});
        await advance(3);
        await visible('尚未确认原 Dot 接收');
        await visible('原轮次完整报告');
        assert.equal(await page.getByText('工作状态可能已过期',{exact:false}).count(),0);
        await advance(4);
        await visible('回传至 Dot 10.00 秒');
        await page.screenshot({path:path.join(artifacts,'accepted.png')});
        await page.clock.fastForward(10000);
        const {calls,violations}=await page.evaluate(()=>window.fixture);
        assert.deepEqual(violations,[]);
        assert.deepEqual(calls.filter(c=>c.action==='inspect').map(c=>c.stage),[0,0,1,2,3,4]);
        assert.equal(calls.filter(c=>c.action==='work-report').length,1);
        assert.deepEqual(errors,[]);
        console.log(JSON.stringify({artifacts,simulatedStageOffsetsMs:calls.map(c=>[c.stage,c.action,c.at-calls[0].at])}));
    } catch(error) {
        console.error(errors);
        throw error;
    } finally {await context.close()}
} finally {await browser.close()}
