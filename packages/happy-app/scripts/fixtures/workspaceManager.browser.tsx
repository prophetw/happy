import * as React from 'react';
import { createRoot } from 'react-dom/client';
import { DotTaskReclaimNotice } from '../../sources/components/dots/DotTaskReclaimNotice';
import { DotsWorkspacePanel } from '../../sources/components/dots/DotsWorkspaceHome';
const query=new URLSearchParams(window.location.search);
function TaskFixture({directory}:{directory:string}) {
    const [released,setReleased]=React.useState(false);
    return <div data-testid="fixture-task" data-owner-released={released}>
        <DotTaskReclaimNotice projectID="fixture-project" requestID="send-live" directory={directory}
            released={false} open={()=>{window.location.href='/';}} onReleased={()=>setReleased(true)}/>
    </div>;
}
const node=query.has('task')?<TaskFixture directory={query.get('task')!}/>:
    <DotsWorkspacePanel session={{id:'fixture-workspace-session'} as never} workspaceId="00000000-0000-4000-8000-000000000001" active/>;
createRoot(document.getElementById('root')!).render(node);
