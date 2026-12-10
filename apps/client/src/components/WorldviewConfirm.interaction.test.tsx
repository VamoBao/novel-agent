import { expect, test } from "bun:test";
import { fileURLToPath } from "node:url";

/**
 * 世界观确认卡的渲染与交互：编号禁忌、修订轮的本轮改动与未采纳项，
 * 确认与调整都能提交（真 React/DOM，仅替换 Electron IPC）。
 */
test("确认卡展示编号禁忌、本轮改动与未采纳项，确认与调整均可提交", async () => {
  const script = `
    import {Window} from 'happy-dom';
    const dom=new Window();
    Object.assign(globalThis,{window:dom,document:dom.document,IS_REACT_ACT_ENVIRONMENT:true});
    const {act,createElement}=await import('react');
    const {createRoot}=await import('react-dom/client');
    const {CreationFlow}=await import('./src/components/CreationFlow');
    const box=dom.document.createElement('div');dom.document.body.append(box);
    const sent=[];let message;
    dom.agent={onMessage:cb=>{message=cb;return()=>{}},onExit:()=>()=>{},start:async()=>{},stop:async()=>{},respond:async(id,answer)=>{sent.push({id,answer})}};
    const root=createRoot(box);
    await act(async()=>root.render(createElement(CreationFlow,{onFinished:()=>{},onClose:()=>{}})));

    const revisionView={kind:'worldview',worldview:{background:{geography:'东海群岛'},taboos:['不可出现现代科技','凡人不得知晓修炼者']},
      changes:[
        {sources:[1],field:'geography',op:'set',before:'九州大陆',after:'东海群岛'},
        {sources:[2],field:'taboos',op:'add',after:'凡人不得知晓修炼者'},
        {sources:[2],field:'taboos',op:'remove',before:'不可复活'},
      ],
      ignored:[{index:3,text:'辛苦了',reason:'客套话，无需修改'}]};
    await act(async()=>{
      message({type:'stage',stage:'worldview'});
      message({type:'request',id:1,ask:{type:'confirm',prompt:'以上世界观是否确认？',default:true,view:revisionView}});
    });
    const firstText=box.textContent;
    const result={
      taboos:box.querySelectorAll('.worldview-taboos li').length,
      changes:box.querySelectorAll('.worldview-change').length,
      indexed:[...box.querySelectorAll('.worldview-taboos .taboo-index')].map((node)=>node.textContent),
      showsSource:firstText.includes('反馈第 1 句'),
      showsIgnored:firstText.includes('未采纳的反馈') && firstText.includes('客套话，无需修改'),
      showsUnset:firstText.includes('未设定'),
      unsetCount:(firstText.match(/未设定/g)??[]).length,
      adjustLabel:[...box.querySelectorAll('button')].find((b)=>b.textContent.includes('我想调整一下'))?.textContent??'',
    };
    const confirmButton=[...box.querySelectorAll('button')].find((b)=>b.textContent.includes('确认并继续'));
    if(confirmButton) await act(async()=>confirmButton.click());
    result.confirmAnswer=sent.at(-1)?.answer;
    result.answerCardKeepsChanges=!!box.querySelector('.answer-card .worldview-changes');

    // 第二轮：首轮视图（无改动）出卡时没有改动清单；点调整后提交多行反馈
    const plainView={kind:'worldview',worldview:{background:{geography:'九州大陆'},taboos:['不可出现现代科技']}};
    await act(async()=>message({type:'request',id:2,ask:{type:'confirm',prompt:'以上世界观是否确认？',default:true,view:plainView}}));
    result.plainHasChanges=!!box.querySelector('.creation-input-card .worldview-changes');
    result.plainTaboos=box.querySelectorAll('.creation-input-card .worldview-taboos li').length;
    const adjustButton=[...box.querySelectorAll('.creation-input-card button')].find((b)=>b.textContent.includes('我想调整一下'));
    if(adjustButton) await act(async()=>adjustButton.click());
    result.adjustAnswer=sent.at(-1)?.answer;

    await act(async()=>message({type:'request',id:3,ask:{type:'text',prompt:'请说明世界观需要调整的地方（可以一次写多处）> ',optional:false}}));
    const textarea=box.querySelector('.creation-input-card textarea');
    if(textarea) await act(async()=>{
      Object.getOwnPropertyDescriptor(dom.HTMLTextAreaElement.prototype,'value').set.call(textarea,'第一处修改\\n第二处修改');
      textarea.dispatchEvent(new dom.Event('input',{bubbles:true}));
    });
    const submit=[...box.querySelectorAll('.creation-input-card button')].find((b)=>b.textContent.trim()==='继续');
    if(submit) await act(async()=>submit.click());
    result.feedbackAnswer=sent.at(-1)?.answer;
    result.feedbackCards=sent.filter((item)=>item.id===3).length;

    // 第三轮：只标忽略、无改动的修订轮 —— 仍应使用修订标题
    const ignoredOnlyView={kind:'worldview',worldview:{background:{geography:'九州大陆'},taboos:['不可出现现代科技']},
      ignored:[{index:1,text:'辛苦了',reason:'客套话，无需修改'}]};
    await act(async()=>message({type:'request',id:4,ask:{type:'confirm',prompt:'以上世界观是否确认？',default:true,view:ignoredOnlyView}}));
    result.ignoredOnlyTitle=box.querySelector(".creation-input-card .viewcard h3")?.textContent??"";
    result.ignoredOnlyTitleKeepsIgnored=box.textContent.includes('未采纳的反馈');
    const ignoredConfirm=[...box.querySelectorAll('.creation-input-card button')].find((b)=>b.textContent.includes('确认并继续'));
    if(ignoredConfirm) await act(async()=>ignoredConfirm.click());

    // 兜底确认卡：未处理的反馈应可见
    const fallbackView={kind:'worldview',worldview:{background:{geography:'九州大陆'},taboos:['不可出现现代科技']},
      unaddressed:[{index:1,text:'把背景改到东海群岛'},{index:2,text:'再加一条禁忌'}]};
    await act(async()=>message({type:'request',id:5,ask:{type:'confirm',prompt:'以上世界观是否确认？（仍有 2 条反馈未处理）',default:true,view:fallbackView}}));
    result.showsUnaddressed=box.textContent.includes('仍未处理的反馈')&&box.textContent.includes('把背景改到东海群岛');


    await act(async()=>root.unmount());await dom.happyDOM.close();
    process.stdout.write(JSON.stringify(result));
  `;
  const proc = Bun.spawn([process.execPath, "--eval", script], {
    cwd: fileURLToPath(new URL("../..", import.meta.url)), stdout: "pipe", stderr: "pipe",
  });
  const [out, err, code] = await Promise.all([new Response(proc.stdout).text(), new Response(proc.stderr).text(), proc.exited]);
  expect(err).toBe("");
  expect(code).toBe(0);
  const result = JSON.parse(out);
  expect(result.taboos).toBe(2);
  expect(result.indexed).toEqual(["1", "2"]);
  expect(result.changes).toBe(3);
  expect(result.showsSource).toBe(true);
  expect(result.showsIgnored).toBe(true);
  expect(result.showsUnset).toBe(true);
  expect(result.unsetCount).toBe(2);
  expect(result.adjustLabel).toContain("我想调整一下");
  expect(result.confirmAnswer).toBe(true);
  expect(result.answerCardKeepsChanges).toBe(true);
  expect(result.plainHasChanges).toBe(false);
  expect(result.plainTaboos).toBe(1);
  expect(result.adjustAnswer).toBe(false);
  expect(result.feedbackAnswer).toBe("第一处修改\n第二处修改");
  expect(result.feedbackCards).toBe(1);
  expect(result.ignoredOnlyTitle).toContain("已核对你的反馈");
  expect(result.ignoredOnlyTitleKeepsIgnored).toBe(true);
  expect(result.showsUnaddressed).toBe(true);
});
