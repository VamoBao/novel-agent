import { expect, test } from "bun:test";
import { fileURLToPath } from "node:url";

// 真 React/DOM：剧情走向表单的校验、暂存、生成与提交动作
test("剧情走向表单：空表单阻止提交、暂存可保存草稿、生成与提交发送动作联合", async () => {
  const script = `
    import {Window} from 'happy-dom';
    const dom=new Window();
    Object.assign(globalThis,{window:dom,document:dom.document,IS_REACT_ACT_ENVIRONMENT:true});
    const {act,createElement}=await import('react');
    const {createRoot}=await import('react-dom/client');
    const {PlotDirectionForm}=await import('./src/components/creation/PlotDirectionForm');
    const box=dom.document.createElement('div');dom.document.body.append(box);
    const sent=[];
    const empty={opening:'',trajectory:'',ending:'',keyFrames:[''],constraints:[]};
    const full={opening:'开端',trajectory:'走向',ending:'结局',keyFrames:['帧一','帧二'],constraints:[{kind:'must_not',text:'父亲复活'}]};
    const clickText=(text)=>{const btn=[...box.querySelectorAll('button')].find(b=>b.textContent.includes(text));if(!btn)throw new Error('找不到按钮：'+text);return act(async()=>btn.click())};
    let root=createRoot(box);
    await act(async()=>root.render(createElement(PlotDirectionForm,{request:{id:1,ask:{type:'plot-direction',prompt:'填写剧情走向',mode:'manual',form:empty,description:'',original:null,actions:['saveDraft','switchMode','polish','submit'],notice:'已暂存'}},onAnswer:(id,value)=>sent.push({id,value})})));
    const noticeShown=box.textContent.includes('已暂存');
    await clickText('确认提交');
    const blocked=sent.length===0;
    const errorShown=document.body.textContent.includes('还不能提交');
    await clickText('暂存');
    const draft=sent.at(-1);
    await act(async()=>root.unmount());

    box.textContent='';
    const generateSent=[];
    root=createRoot(box);
    await act(async()=>root.render(createElement(PlotDirectionForm,{request:{id:2,ask:{type:'plot-direction',prompt:'填写剧情走向',mode:'generate',form:empty,description:'',original:null,actions:['saveDraft','switchMode','generate','polish','submit']}},onAnswer:(id,value)=>generateSent.push({id,value})})));
    await clickText('生成剧情走向');
    const generateBlocked=generateSent.length===0&&box.textContent.includes('请先写下想写的剧情走向');
    const description=box.querySelector('textarea');
    await act(async()=>{Object.getOwnPropertyDescriptor(dom.HTMLTextAreaElement.prototype,'value').set.call(description,'末班渡船停航前的真相。');description.dispatchEvent(new dom.Event('input',{bubbles:true}));});
    await clickText('生成剧情走向');
    const confirmOverwrite=box.querySelector('.plot-confirm .primary');
    const overwritePrompted=!!confirmOverwrite;
    if(confirmOverwrite) await act(async()=>confirmOverwrite.click());
    const generate=generateSent.at(-1);
    await act(async()=>root.unmount());

    root=createRoot(box);
    const ordered={...full,constraints:[...full.constraints,{kind:'must',text:'查明真相'}]};
    await act(async()=>root.render(createElement(PlotDirectionForm,{request:{id:3,ask:{type:'plot-direction',prompt:'填写剧情走向',mode:'generate',form:ordered,description:'原描述',original:null,actions:['saveDraft','switchMode','generate','polish','submit']}},onAnswer:(id,value)=>sent.push({id,value})})));
    const desc=box.querySelector('textarea');
    await act(async()=>{Object.getOwnPropertyDescriptor(dom.HTMLTextAreaElement.prototype,'value').set.call(desc,'新描述');desc.dispatchEvent(new dom.Event('input',{bubbles:true}));});
    const move=(name)=>box.querySelector('[aria-label="'+name+'"]');
    const edgesDisabled=move('上移约束 1').disabled&&move('下移约束 2').disabled;
    await act(async()=>move('下移约束 1').click());
    const firstAfterMove=move('约束 1 内容').value;
    await act(async()=>move('上移约束 2').click());
    await clickText('暂存');
    const saved=sent.at(-1).value;
    await act(async()=>root.unmount());

    box.textContent='';
    const submitSent=[];
    root=createRoot(box);
    await act(async()=>root.render(createElement(PlotDirectionForm,{request:{id:4,ask:{type:'plot-direction',prompt:'填写剧情走向',mode:'manual',form:full,description:'',original:null,actions:['saveDraft','switchMode','polish','submit']}},onAnswer:(id,value)=>submitSent.push({id,value})})));
    const frames=box.querySelectorAll('.plot-frame-row').length;
    const constraints=box.querySelectorAll('.plot-constraint-row').length;
    await clickText('确认提交');
    const submitted=submitSent.at(-1);
    // 提交锁：同一请求内重复点击不再发送第二次
    await clickText('确认提交');
    const doubleSubmit=submitSent.length;
    const result={noticeShown,blocked,errorShown,draft,generateBlocked,overwritePrompted,generate,frames,constraints,submitted,doubleSubmit,edgesDisabled,firstAfterMove,saved};
    await act(async()=>root.unmount());await dom.happyDOM.close();
    process.stdout.write(JSON.stringify(result));
  `;
  const proc = Bun.spawn([process.execPath, "--eval", script], {
    cwd: fileURLToPath(new URL("../../..", import.meta.url)),
    stdout: "pipe",
    stderr: "pipe",
  });
  const [out, err, code] = await Promise.all([
    new Response(proc.stdout).text(),
    new Response(proc.stderr).text(),
    proc.exited,
  ]);
  expect(err).toBe("");
  expect(code).toBe(0);
  const result = JSON.parse(out);
  expect(result.noticeShown).toBe(true);
  expect(result.blocked).toBe(true);
  expect(result.errorShown).toBe(true);
  expect(result.draft).toMatchObject({ id: 1, value: { action: "saveDraft" } });
  expect(result.generateBlocked).toBe(true);
  expect(result.edgesDisabled).toBe(true);
  expect(result.firstAfterMove).toBe("查明真相");
  expect(result.saved).toMatchObject({
    action: "saveDraft", description: "新描述",
    form: { constraints: [{ kind: "must_not", text: "父亲复活" }, { kind: "must", text: "查明真相" }] },
  });
  expect(result.overwritePrompted).toBe(true);
  expect(result.generate).toMatchObject({
    id: 2,
    value: { action: "generate", description: "末班渡船停航前的真相。" },
  });
  expect(result.frames).toBe(2);
  expect(result.constraints).toBe(1);
  expect(result.doubleSubmit).toBe(1);
  expect(result.submitted).toMatchObject({
    id: 4,
    value: {
      action: "submit",
      form: {
        opening: "开端",
        trajectory: "走向",
        ending: "结局",
        keyFrames: ["帧一", "帧二"],
        constraints: [{ kind: "must_not", text: "父亲复活" }],
      },
    },
  });
});
