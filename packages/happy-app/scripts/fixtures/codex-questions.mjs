// HAPPY_QUESTION_E2E=1 node packages/happy-app/scripts/codex-session-notifications.e2e.mjs
import assert from 'node:assert/strict';
import { join } from 'node:path';

export async function verifyQuestions({ page, sessionId, client, turn, emit, artifacts, webOrigin }) {
    const id = 'codex-input:fixture:' + turn + ':report:1';
    const questions = [
        { id: 'theme', header: '报告配色', question: '本次报告沿用蓝色主题，还是使用绿色主题？',
            options: [{ label: '蓝色', description: '与现有报告一致' }, { label: '绿色' }], allowCustom: true },
        { id: 'title', header: '报告标题', question: '请选择标题，或输入需要展示的完整标题。',
            options: [{ label: '验收摘要' }, { label: '执行记录' }], allowCustom: true },
    ];
    const card = { kind: 'form', turnId: turn, toolUseId: id, createdAt: Date.now(), isBlocking: true, form: { questions } };
    const received = [];
    client.rpcHandlerManager.registerHandler('communication', async value => {
        received.push(value);
        return { state: 'pending' };
    });
    await emit({ t: 'tool-call-start', name: 'request_user_input', call: id, title: '报告设置',
        description: 'Waiting for your answer', args: { questions, isBlocking: true } });
    const save = (pending, completed) => client.updateAgentState(state => ({ ...state,
        communications: pending ? { [id]: pending } : {}, completedCommunications: completed ? { [id]: completed } : {} }));
    await save(card);
    await page.goto(webOrigin + '/session/' + sessionId, { waitUntil: 'domcontentloaded' });
    const label = text => page.getByText(text, { exact: true }).last();
    await label('待答').waitFor();
    await page.getByText('报告配色', { exact: true }).first().click();
    await page.waitForURL('**/message/**');
    await label('待答').waitFor();
    await label(questions[1].question).waitFor();
    await page.screenshot({ path: join(artifacts, 'pending.png') });
    await label('蓝色').click();
    await page.getByPlaceholder('输入你的回答').last().fill('集成验收');
    await page.getByText(/提交答案|提交回答|发送回答|提交回复/).last().click();
    await label('待确认').waitFor();
    assert.equal(received.length, 1);
    assert.deepEqual(received[0], { id, kind: 'form', status: 'answered',
        answers: { theme: { options: ['蓝色'] }, title: { options: [], custom: '集成验收' } } });
    await emit({ t: 'tool-call-end', call: id });
    for (const [expected, extra] of [
        ['用户已答', { status: 'answered', answeredBy: 'user', answers: received[0].answers }],
        ['已取消', { status: 'cancelled' }],
        ['已过期', { status: 'cancelled', answerState: 'expired' }],
        ['无法发送你的回答', { status: 'cancelled', answerState: 'failed' }],
        ['Dot 已答', { status: 'answered', answeredBy: 'dot', answers: {
            theme: { options: ['蓝色'], source: 'reference', evidence: '沿用当前报告配色' },
            title: { options: [], custom: '集成验收', source: 'user', evidence: '用户指定的完整标题' },
        } }],
    ]) {
        await save(null, { ...card, ...extra, completedAt: Date.now() });
        await label(expected).waitFor();
        assert.equal(await page.getByText(/Waiting for your answer|工具已成功执行|没有输出|等待你的回答/).count(), 0);
    }
    await page.setViewportSize({ width: 390, height: 844 });
    await label('集成验收').waitFor();
    await page.screenshot({ path: join(artifacts, 'answered.png') });
}
